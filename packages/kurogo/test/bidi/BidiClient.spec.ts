import { type Cause, Effect, Exit, Fiber, Layer, Queue, Schema, Scope, Stream } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Bidi, BidiClient, BidiError, BidiTransport } from "kurogo/bidi"
import { Fixture, Spec } from "kurogo/testing"
import { performance } from "node:perf_hooks"
import { makeMockWebSocketLayer } from "../fixtures.ts"

const makeMockTransport = Effect.fnUntraced(function*(
  handler?: (
    cmd: { readonly id: number; readonly method: string; readonly params: Record<string, unknown> },
    push: (msg: unknown) => void
  ) => void
) {
  const incoming = yield* Queue.unbounded<string, Cause.Done | BidiError.BidiError>()
  const sent: Array<{ readonly id: number; readonly method: string; readonly params: Record<string, unknown> }> = []

  const push = (msg: unknown) => {
    Queue.offerUnsafe(incoming, typeof msg === "string" ? msg : JSON.stringify(msg))
  }

  const transport = BidiTransport.make({
    send: (frame) =>
      Effect.sync(() => {
        const parsed = JSON.parse(frame) as {
          readonly id: number
          readonly method: string
          readonly params: Record<string, unknown>
        }
        sent.push(parsed)
        handler?.(parsed, push)
      }),
    messages: Stream.fromQueue(incoming)
  })

  return { transport, sent, push, incoming }
})

export default Spec.suite("BidiClient & Bidi", [
  Spec.test("sends commands with required params object, correlates success/error responses, and streams events", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport((cmd, push) => {
        if (cmd.method === "session.status") {
          push({ type: "success", id: cmd.id, result: { ready: true, message: "ready" } })
          return
        }
        if (cmd.method === "browsingContext.navigate") {
          if (cmd.params.url === "https://fail.test") {
            push({
              type: "error",
              id: cmd.id,
              error: "no such frame",
              message: "Context not found",
              stacktrace: "at frame"
            })
            return
          }
          push({ type: "success", id: cmd.id, result: { navigation: "nav-1", url: cmd.params.url } })
        }
      })

      const navigate = Bidi.command<
        { readonly context: string; readonly url: string },
        { readonly navigation: string | null; readonly url: string }
      >()("browsingContext.navigate")

      const loadEvent = Bidi.event<{ readonly context: string; readonly url: string }>()("browsingContext.load")

      const clientLayer = BidiClient.layer().pipe(
        Layer.provide(Layer.succeed(BidiTransport.BidiTransport, mock.transport))
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.BidiClient
          Assert.isTrue(BidiClient.isBidiClient(client))
          Assert.isTrue(Bidi.isCommand(navigate))
          Assert.isTrue(Bidi.isEvent(loadEvent))

          const status = yield* client.send(Bidi.Session.status)
          Assert.equals(status, { ready: true, message: "ready" })
          // BiDi requires params object even for void commands
          Assert.equals(mock.sent[0].params, {})

          const navRes = yield* client.send(navigate, { context: "ctx-1", url: "https://example.com" })
          Assert.strictEquals(navRes.navigation, "nav-1")

          const err = yield* client.send(navigate, { context: "missing", url: "https://fail.test" }).pipe(Effect.flip)
          Assert.isTrue(BidiError.isBidiError(err))
          Assert.isTrue(BidiError.isBidiErrorReason(err.reason))
          Assert.strictEquals(err.reason._tag, "ProtocolError")
          if (err.reason._tag === "ProtocolError") {
            Assert.strictEquals(err.reason.method, "browsingContext.navigate")
            Assert.strictEquals(err.reason.error, "no such frame")
            Assert.strictEquals(err.reason.stacktrace, "at frame")
          }

          const stream = yield* client.subscribe(loadEvent)
          mock.push({
            type: "event",
            method: "browsingContext.domContentLoaded",
            params: { context: "ctx-1", url: "https://example.com" }
          })
          mock.push({
            type: "event",
            method: "browsingContext.load",
            params: { context: "ctx-1", url: "https://example.com/1" }
          })
          mock.push({
            type: "event",
            method: "browsingContext.load",
            params: { context: "ctx-1", url: "https://example.com/2" }
          })

          // Sequential partial reads on a scoped subscription must not drop buffered events
          const first = yield* Stream.runCollect(Stream.take(stream, 1))
          const second = yield* Stream.runCollect(Stream.take(stream, 1))
          Assert.equals(first, [{ context: "ctx-1", url: "https://example.com/1" }])
          Assert.equals(second, [{ context: "ctx-1", url: "https://example.com/2" }])
        })
      ).pipe(Effect.provide(clientLayer))
    })),

  Spec.test("correlates out-of-order concurrent commands, isolates id:null errors, and cleans up interrupted calls", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport()
      const echo = Bidi.command<{ readonly n: number }, { readonly n: number }>()("custom.echo")

      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.make().pipe(
            Effect.provideService(BidiTransport.BidiTransport, mock.transport)
          )

          const f1 = yield* Effect.forkChild(client.send(echo, { n: 1 }))
          const f2 = yield* Effect.forkChild(client.send(echo, { n: 2 }))
          const f3 = yield* Effect.forkChild(client.send(echo, { n: 3 }))
          yield* Effect.yieldNow

          Assert.strictEquals(mock.sent.length, 3)

          // Unattributed error (`id: null`) must not poison unrelated in-flight commands
          mock.push({ type: "error", id: null, error: "invalid argument", message: "bad frame" })

          // Interrupt f2 and resolve f3 before f1 (out-of-order)
          yield* Fiber.interrupt(f2)
          mock.push({ type: "success", id: mock.sent[2].id, result: { n: 3 } })
          mock.push({ type: "success", id: mock.sent[1].id, result: { n: 2 } })
          mock.push({ type: "success", id: mock.sent[0].id, result: { n: 1 } })

          Assert.equals(yield* Fiber.join(f3), { n: 3 })
          Assert.equals(yield* Fiber.join(f1), { n: 1 })
        })
      )
    })),

  Spec.test("handles malformed frames and transport EOF cleanly", () =>
    Effect.gen(function*() {
      const hang = Bidi.command("custom.hang")

      // Malformed success frame missing numeric id fails pending commands with ProtocolError
      const badMock = yield* makeMockTransport()
      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.make().pipe(
            Effect.provideService(BidiTransport.BidiTransport, badMock.transport)
          )
          const pending = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
          yield* Effect.yieldNow
          badMock.push({ type: "success", result: {} })
          const err = yield* Fiber.join(pending)
          Assert.strictEquals(err.reason._tag, "ProtocolError")
          Assert.includes(err.reason.message, "numeric id")
        })
      )

      // Transport EOF ends event streams cleanly and fails pending commands with ClosedError
      const eofMock = yield* makeMockTransport()
      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.make().pipe(
            Effect.provideService(BidiTransport.BidiTransport, eofMock.transport)
          )
          const events = yield* client.subscribeRaw()
          const pending = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
          yield* Effect.yieldNow
          Queue.endUnsafe(eofMock.incoming)
          const err = yield* Fiber.join(pending)
          Assert.strictEquals(err.reason._tag, "ClosedError")
          const remaining = yield* Stream.runCollect(events)
          Assert.equals(remaining, [])
        })
      )
    })),

  Spec.test("supports commandSchema, eventSchema, timeouts, and scope close cleanup", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport((cmd, push) => {
        if (cmd.method === "custom.echo") {
          push({ type: "success", id: cmd.id, result: { echoed: cmd.params.text } })
        }
        // custom.hang intentionally never replies
      })

      const echo = Bidi.commandSchema("custom.echo", {
        params: Schema.Struct({ text: Schema.String }),
        result: Schema.Struct({ echoed: Schema.String })
      })
      const hang = Bidi.command("custom.hang")
      const customEv = Bidi.eventSchema("custom.ev", Schema.Struct({ count: Schema.Number }))

      const clientLayer = BidiClient.layer({ timeout: "30 millis" }).pipe(
        Layer.provide(Layer.succeed(BidiTransport.BidiTransport, mock.transport))
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const client = yield* BidiClient.BidiClient

          const res = yield* client.send(echo, { text: "hi" })
          Assert.equals(res, { echoed: "hi" })

          const timeoutFiber = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("50 millis")
          const timeoutErr = yield* Fiber.join(timeoutFiber)
          Assert.strictEquals(timeoutErr.reason._tag, "TimeoutError")

          const evStream = yield* client.subscribe(customEv)
          mock.push({ type: "event", method: "custom.ev", params: { count: "bad" } })
          const decodeErr = yield* Stream.runHead(evStream).pipe(Effect.flip)
          Assert.strictEquals(decodeErr.reason._tag, "ValidationError")
        })
      ).pipe(Effect.provide(clientLayer))

      // Closing scope fails pending commands with ClosedError
      const pendingMock = yield* makeMockTransport()
      const scope = yield* Scope.make()
      const client = yield* BidiClient.make().pipe(
        Effect.provideService(BidiTransport.BidiTransport, pendingMock.transport),
        Scope.provide(scope)
      )
      const pendingFiber = yield* client.send(hang).pipe(Effect.flip, Effect.forkChild)
      yield* Effect.yieldNow
      yield* Scope.close(scope, Exit.void)
      const closedErr = yield* Fiber.join(pendingFiber)
      Assert.strictEquals(closedErr.reason._tag, "ClosedError")
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("connects over WebSocket via BidiClient.layerWebSocket", () =>
    Effect.gen(function*() {
      const wsLayer = makeMockWebSocketLayer((data, { sendMessage }) => {
        const cmd = JSON.parse(data) as { id: number; method: string }
        sendMessage({ type: "success", id: cmd.id, result: { ready: true, message: "ws-ok" } })
      })

      const status = yield* Effect.flatMap(BidiClient.BidiClient, (c) => c.send(Bidi.Session.status)).pipe(
        Effect.provide(BidiClient.layerWebSocket("ws://127.0.0.1:9222/session").pipe(Layer.provide(wsLayer)))
      )
      Assert.equals(status, { ready: true, message: "ws-ok" })
    })),

  Spec.testSync("formats BidiError reason messages", () => {
    const proto = new BidiError.BidiError({
      reason: new BidiError.ProtocolError({
        method: "browsingContext.navigate",
        error: "no such frame",
        description: "Frame missing"
      })
    })
    Assert.includes(proto.message, "browsingContext.navigate")
    Assert.includes(proto.message, "no such frame")

    const timeout = new BidiError.BidiError({
      reason: new BidiError.TimeoutError({ method: "session.status" })
    })
    Assert.includes(timeout.message, "session.status")

    const transport = new BidiError.BidiError({
      reason: new BidiError.TransportError({ closeCode: 1006, description: "Socket dropped" })
    })
    Assert.includes(transport.message, "Socket dropped")
  }),

  Spec.test("routes events across method-specific and wildcard subscribers, cleans up on unsubscribe, and handles shutdown", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockTransport()
      const client = yield* BidiClient.make().pipe(
        Effect.provideService(BidiTransport.BidiTransport, mock.transport)
      )

      const subA1Scope = yield* Scope.make()
      const subA2Scope = yield* Scope.make()
      const subBScope = yield* Scope.make()
      const subAllScope = yield* Scope.make()

      const subA1 = yield* client.subscribeRaw("custom.a").pipe(Scope.provide(subA1Scope))
      const subA2 = yield* client.subscribeRaw("custom.a").pipe(Scope.provide(subA2Scope))
      const subB = yield* client.subscribeRaw("custom.b").pipe(Scope.provide(subBScope))
      const subAll = yield* client.subscribeRaw().pipe(Scope.provide(subAllScope))

      mock.push({ type: "event", method: "custom.a", params: { n: 1 } })
      mock.push({ type: "event", method: "custom.b", params: { n: 2 } })
      mock.push({ type: "event", method: "custom.c", params: { n: 3 } })
      mock.push({ type: "event", method: "custom.a", params: { n: 4 } })

      const takeNs = (stream: Stream.Stream<BidiClient.RawEvent, unknown>, count: number) =>
        Stream.runCollect(Stream.take(stream, count)).pipe(
          Effect.map((events) => events.map((e) => e.params.n))
        )

      Assert.equals(yield* takeNs(subA1, 2), [1, 4])
      Assert.equals(yield* takeNs(subA2, 2), [1, 4])
      Assert.equals(yield* takeNs(subB, 1), [2])
      Assert.equals(yield* takeNs(subAll, 4), [1, 2, 3, 4])

      // Partial unsubscribe from shared method bucket keeps remaining subscriber active.
      yield* Scope.close(subA1Scope, Exit.void)
      mock.push({ type: "event", method: "custom.a", params: { n: 5 } })
      Assert.equals(yield* Stream.runCollect(subA1), [])
      Assert.equals(yield* takeNs(subA2, 1), [5])
      Assert.equals(yield* takeNs(subAll, 1), [5])

      // Emptying method bucket and wildcard set cleans up cleanly while leaving other methods intact.
      yield* Scope.close(subA2Scope, Exit.void)
      yield* Scope.close(subAllScope, Exit.void)
      mock.push({ type: "event", method: "custom.a", params: { n: 6 } })
      mock.push({ type: "event", method: "custom.b", params: { n: 7 } })
      Assert.equals(yield* Stream.runCollect(subA2), [])
      Assert.equals(yield* Stream.runCollect(subAll), [])
      Assert.equals(yield* takeNs(subB, 1), [7])

      // Re-subscribing after empty-bucket cleanup works normally.
      const subA3 = yield* client.subscribeRaw("custom.a")
      const subAll2 = yield* client.subscribeRaw()
      mock.push({ type: "event", method: "custom.a", params: { n: 8 } })
      Assert.equals(yield* takeNs(subA3, 1), [8])
      Assert.equals(yield* takeNs(subAll2, 1), [8])

      // Protocol error fails both method-specific and wildcard subscribers.
      mock.push("{not valid json")
      const errA = yield* Stream.runCollect(subA3).pipe(Effect.flip)
      const errB = yield* Stream.runCollect(subB).pipe(Effect.flip)
      const errAll = yield* Stream.runCollect(subAll2).pipe(Effect.flip)
      Assert.strictEquals(errA.reason._tag, "ProtocolError")
      Assert.strictEquals(errB.reason._tag, "ProtocolError")
      Assert.strictEquals(errAll.reason._tag, "ProtocolError")

      yield* Scope.close(subBScope, Exit.void)
    })),

  Spec.test("dispatches events without linear scaling across 3000 unrelated method subscribers", () =>
    Effect.gen(function*() {
      const eventCount = 5_000
      const frames = Array.from(
        { length: eventCount },
        (_, i) => JSON.stringify({ type: "event", method: "custom.event.0", params: { index: i } })
      )

      const measureMin = (subscriberCount: number) =>
        Effect.scoped(
          Effect.gen(function*() {
            const incoming = yield* Queue.unbounded<string, never>()
            const transport = BidiTransport.make({
              send: () => Effect.void,
              messages: Stream.fromQueue(incoming)
            })
            const client = yield* BidiClient.make().pipe(
              Effect.provideService(BidiTransport.BidiTransport, transport)
            )
            let targetStream!: Stream.Stream<BidiClient.RawEvent, unknown>
            for (let i = 0; i < subscriberCount; i++) {
              const stream = yield* client.subscribeRaw(`custom.event.${i}`)
              if (i === 0) targetStream = stream
            }

            const runBatch = Effect.gen(function*() {
              const cpuStart = process.cpuUsage()
              const wallStart = performance.now()
              for (let i = 0; i < eventCount; i++) {
                Queue.offerUnsafe(incoming, frames[i])
              }
              yield* Stream.runDrain(Stream.take(targetStream, eventCount))
              const cpu = process.cpuUsage(cpuStart)
              return {
                cpuMs: (cpu.user + cpu.system) / 1_000,
                wallMs: performance.now() - wallStart
              }
            })

            // Warm up steady-state dispatch within this scope before timing.
            yield* runBatch

            let minCpuMs = Number.POSITIVE_INFINITY
            let minWallMs = Number.POSITIVE_INFINITY
            for (let r = 0; r < 5; r++) {
              const sample = yield* runBatch
              if (sample.cpuMs < minCpuMs) minCpuMs = sample.cpuMs
              if (sample.wallMs < minWallMs) minWallMs = sample.wallMs
            }
            return { cpuMs: minCpuMs, wallMs: minWallMs }
          })
        )

      // Warm up V8 tiers once before comparing baseline vs large fan-out.
      yield* measureMin(10)

      const baseline = yield* measureMin(10)
      const scaled = yield* measureMin(3_000)
      const useCpu = baseline.cpuMs >= 1 && scaled.cpuMs >= 1
      const baseMs = useCpu ? baseline.cpuMs : baseline.wallMs
      const scaledMs = useCpu ? scaled.cpuMs : scaled.wallMs
      const ratio = scaledMs / baseMs
      Assert.lessThan(
        ratio,
        3.0,
        `Expected O(1) BiDi event dispatch at 3000 vs 10 subscribers, got ${ratio.toFixed(2)}x (${
          scaledMs.toFixed(1)
        }ms vs ${baseMs.toFixed(1)}ms)`
      )
    }))
])
