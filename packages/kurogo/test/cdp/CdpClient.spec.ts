import { Deferred, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Assert from "effect/testing/Assert"
import { Cdp, CdpClient, CdpTransport } from "kurogo/cdp"
import { Fixture, Spec } from "kurogo/testing"
import { performance } from "node:perf_hooks"
import { expectReason, makeTransportHarness } from "./fixtures.ts"

const PageEnable = Cdp.command("Page.enable")
const PageReload = Cdp.command<{ readonly ignoreCache?: boolean | undefined }, void>()("Page.reload")
const PageNavigate = Cdp.command<
  { readonly url: string },
  { readonly frameId: string; readonly loaderId?: string | undefined }
>()("Page.navigate")
const PageLoadEventFired = Cdp.event<{ readonly timestamp: number }>()("Page.loadEventFired")

export default Spec.suite("CdpClient", [
  Spec.test("correlates concurrent out-of-order command responses by id", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const f1 = yield* Effect.forkChild(client.send(PageNavigate, { url: "https://one.test" }))
      const f2 = yield* Effect.forkChild(client.send(PageEnable))
      const f3 = yield* Effect.forkChild(client.send(PageReload))

      const m1 = yield* harness.nextSent
      const m2 = yield* harness.nextSent
      const m3 = yield* harness.nextSent

      Assert.strictEquals(m1.method, "Page.navigate")
      Assert.equals(m1.params, { url: "https://one.test" })
      Assert.strictEquals(m2.method, "Page.enable")
      Assert.strictEquals(m2.params, undefined)
      Assert.strictEquals(m3.method, "Page.reload")
      Assert.strictEquals(m3.params, undefined)

      // Reply out of order: 3, then 1, then 2.
      yield* harness.push({ id: m3.id, result: {} })
      yield* harness.push({ id: m1.id, result: { frameId: "F1" } })
      yield* harness.push({ id: m2.id, result: {} })

      Assert.equals(yield* Fiber.join(f1), { frameId: "F1" })
      yield* Fiber.join(f2)
      yield* Fiber.join(f3)
    })),

  Spec.test("maps protocol error responses to CdpError(ProtocolError)", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const fiber = yield* Effect.forkChild(
        expectReason("ProtocolError")(client.send(PageNavigate, { url: "bad://url" }))
      )
      const msg = yield* harness.nextSent
      yield* harness.push({
        id: msg.id,
        error: { code: -32602, message: "Invalid parameters", data: { field: "url" } }
      })

      const reason = yield* Fiber.join(fiber)
      Assert.strictEquals(reason.method, "Page.navigate")
      Assert.strictEquals(reason.code, -32602)
      Assert.equals(reason.data, { field: "url" })
      Assert.strictEquals(reason.message, "Page.navigate: Invalid parameters (code -32602)")
    })),

  Spec.test("validates commandSchema and eventSchema payloads and supports lenient enumLiterals", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const ResourceType = Cdp.enumLiterals(["Document", "Script"])
      const GetResource = Cdp.commandSchema("Network.getResource", {
        params: Schema.Struct({ requestId: Schema.String }),
        result: Schema.Struct({ type: ResourceType, size: Schema.Int })
      })
      const OptionalReload = Cdp.commandSchema("Page.reload", {
        params: Schema.Struct({ ignoreCache: Schema.optional(Schema.Boolean) })
      })
      const ResourceEvent = Cdp.eventSchema(
        "Network.resourceLoaded",
        Schema.Struct({ type: ResourceType })
      )

      // All-optional schema command can omit params cleanly.
      const reloadFiber = yield* Effect.forkChild(client.send(OptionalReload))
      const reloadReq = yield* harness.nextSent
      Assert.equals(reloadReq.params, {})
      yield* harness.push({ id: reloadReq.id, result: {} })
      yield* Fiber.join(reloadFiber)

      // Valid response including a newer browser enum value succeeds.
      const getFiber = yield* Effect.forkChild(client.send(GetResource, { requestId: "r1" }))
      const getReq = yield* harness.nextSent
      yield* harness.push({ id: getReq.id, result: { type: "WebTransport", size: 42 } })
      Assert.equals(yield* Fiber.join(getFiber), { type: "WebTransport", size: 42 })

      // Invalid response fails with ValidationError.
      const badResultFiber = yield* Effect.forkChild(
        expectReason("ValidationError")(client.send(GetResource, { requestId: "r2" }))
      )
      const badReq = yield* harness.nextSent
      yield* harness.push({ id: badReq.id, result: { type: "Document", size: "not-a-number" } })
      yield* Fiber.join(badResultFiber)

      // Event schema decodes valid events and fails stream on malformed payloads.
      // Pushing both before reading also verifies subscribe() pulls one event at a time without draining buffered events.
      const sub = yield* client.subscribe(ResourceEvent)
      yield* harness.push({ method: "Network.resourceLoaded", params: { type: "FutureType" } })
      yield* harness.push({ method: "Network.resourceLoaded", params: { type: 123 } })

      const collected = yield* Stream.runCollect(Stream.take(sub, 1))
      Assert.equals(collected, [{ type: "FutureType" }])

      yield* expectReason("ValidationError")(Stream.runCollect(Stream.take(sub, 1)))
    })),

  Spec.test("subscribes eagerly without racing a command that triggers an event", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const loads = yield* client.subscribe(PageLoadEventFired)

      const navFiber = yield* Effect.forkChild(client.send(PageNavigate, { url: "https://example.com" }))
      const navReq = yield* harness.nextSent
      // Event arrives even before the command response and before the caller pulls `loads`.
      yield* harness.push({ method: "Page.loadEventFired", params: { timestamp: 123.45 } })
      yield* harness.push({ id: navReq.id, result: { frameId: "F1" } })

      yield* Fiber.join(navFiber)
      const received = yield* Stream.runCollect(Stream.take(loads, 1))
      Assert.equals(received, [{ timestamp: 123.45 }])
    })),

  Spec.test("multiplexes flattened sessions, isolates events, and detaches on scope exit", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const rootEvents = yield* client.subscribeRaw()
      const allEvents = yield* client.subscribeRaw(undefined, { allSessions: true })

      const sessionScope = yield* Scope.make()
      const attachFiber = yield* Effect.forkChild(
        client.attach("TARGET-1").pipe(Scope.provide(sessionScope))
      )
      const attachReq = yield* harness.nextSent
      Assert.strictEquals(attachReq.method, "Target.attachToTarget")
      Assert.equals(attachReq.params, { targetId: "TARGET-1", flatten: true })
      Assert.strictEquals(attachReq.sessionId, undefined)
      yield* harness.push({ id: attachReq.id, result: { sessionId: "SESSION-1" } })

      const session = yield* Fiber.join(attachFiber)
      Assert.isTrue(CdpClient.isCdpSession(session))
      Assert.strictEquals(session.sessionId, "SESSION-1")
      Assert.strictEquals(session.targetId, "TARGET-1")

      const sessionLoads = yield* session.subscribe(PageLoadEventFired).pipe(Scope.provide(sessionScope))

      // Outgoing session command carries sessionId.
      const navFiber = yield* Effect.forkChild(session.send(PageNavigate, { url: "https://tab.test" }))
      const navReq = yield* harness.nextSent
      Assert.strictEquals(navReq.sessionId, "SESSION-1")
      Assert.strictEquals(navReq.method, "Page.navigate")
      yield* harness.push({ id: navReq.id, sessionId: "SESSION-1", result: { frameId: "TAB-F1" } })
      Assert.equals(yield* Fiber.join(navFiber), { frameId: "TAB-F1" })

      // Events from another session or root do not leak into SESSION-1.
      yield* harness.push({ method: "Page.loadEventFired", sessionId: "SESSION-OTHER", params: { timestamp: 1 } })
      yield* harness.push({ method: "Page.loadEventFired", params: { timestamp: 2 } })
      yield* harness.push({ method: "Page.loadEventFired", sessionId: "SESSION-1", params: { timestamp: 3 } })

      // Start an in-flight command on SESSION-1, then close the session scope.
      const pendingFiber = yield* Effect.forkChild(expectReason("ClosedError")(session.send(PageEnable)))
      const pendingReq = yield* harness.nextSent
      Assert.strictEquals(pendingReq.sessionId, "SESSION-1")

      yield* Scope.close(sessionScope, Exit.void)

      // In-flight command fails immediately with ClosedError.
      const closed = yield* Fiber.join(pendingFiber)
      Assert.strictEquals(closed.sessionId, "SESSION-1")

      // Scope exit sends Target.detachFromTarget without hanging on a reply.
      const detachReq = yield* harness.nextSent
      Assert.strictEquals(detachReq.method, "Target.detachFromTarget")
      Assert.equals(detachReq.params, { sessionId: "SESSION-1" })

      // Session event stream ended with only SESSION-1's event.
      Assert.equals(yield* Stream.runCollect(sessionLoads), [{ timestamp: 3 }])

      // Root stream only saw root-level event; allSessions saw all 3.
      Assert.equals(yield* Stream.runCollect(Stream.take(rootEvents, 1)), [
        { method: "Page.loadEventFired", params: { timestamp: 2 } }
      ])
      Assert.strictEquals((yield* Stream.runCollect(Stream.take(allEvents, 3))).length, 3)
    })),

  Spec.test("fails in-flight session commands and ends session streams on Target.detachedFromTarget", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const rootDetached = yield* client.subscribe(Cdp.Target.detachedFromTarget)
      const sessionScope = yield* Scope.make()
      const attachFiber = yield* Effect.forkChild(
        client.attach("TARGET-2").pipe(Scope.provide(sessionScope))
      )
      const attachReq = yield* harness.nextSent
      yield* harness.push({ id: attachReq.id, result: { sessionId: "SESSION-2" } })
      const session = yield* Fiber.join(attachFiber)

      const sessionEvents = yield* session.subscribe(PageLoadEventFired)
      const inFlight = yield* Effect.forkChild(
        expectReason("ClosedError")(session.send(PageNavigate, { url: "https://crash.test" }))
      )
      yield* harness.nextSent

      // Browser emits Target.detachedFromTarget.
      yield* harness.push({
        method: "Target.detachedFromTarget",
        params: { sessionId: "SESSION-2", targetId: "TARGET-2" }
      })

      // Root subscribers receive the detachedFromTarget event.
      Assert.equals(yield* Stream.runCollect(Stream.take(rootDetached, 1)), [
        { sessionId: "SESSION-2", targetId: "TARGET-2" }
      ])

      // In-flight command fails with ClosedError.
      const closed = yield* Fiber.join(inFlight)
      Assert.strictEquals(closed.sessionId, "SESSION-2")

      // Session event stream terminates cleanly.
      Assert.equals(yield* Stream.runCollect(sessionEvents), [])

      // Subsequent commands on detached session fail immediately without sending.
      const sentBefore = (yield* harness.sentFrames).length
      yield* expectReason("ClosedError")(session.send(PageEnable))
      Assert.strictEquals((yield* harness.sentFrames).length, sentBefore)

      // Closing sessionScope does not send a redundant Target.detachFromTarget.
      yield* Scope.close(sessionScope, Exit.void)
      Assert.strictEquals((yield* harness.sentFrames).length, sentBefore)
    })),

  Spec.test("enforces default and per-call command timeouts and ignores late responses", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make({ timeout: "5 seconds" }).pipe(
        Effect.provideService(CdpTransport.CdpTransport, harness.transport)
      )

      const timedOut = yield* Effect.forkChild(
        expectReason("TimeoutError")(client.send(PageNavigate, { url: "https://slow.test" }, { timeout: "1 second" }))
      )
      const req = yield* harness.nextSent
      yield* TestClock.adjust("1 second")

      const reason = yield* Fiber.join(timedOut)
      Assert.strictEquals(reason.method, "Page.navigate")

      // Late response for timed-out id does not crash the client; later commands still succeed.
      yield* harness.push({ id: req.id, result: { frameId: "LATE" } })
      const okFiber = yield* Effect.forkChild(client.send(PageEnable))
      const okReq = yield* harness.nextSent
      yield* harness.push({ id: okReq.id, result: {} })
      yield* Fiber.join(okFiber)
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("fails pending commands and event streams when transport emits invalid JSON", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const sub = yield* client.subscribe(PageLoadEventFired)
      const inFlight = yield* Effect.forkChild(expectReason("ProtocolError")(client.send(PageEnable)))
      yield* harness.nextSent

      yield* harness.push("{not valid json")

      yield* Fiber.join(inFlight)
      yield* expectReason("ProtocolError")(Stream.runCollect(sub))

      // Subsequent subscriptions also observe the terminal protocol error.
      const lateSub = yield* client.subscribe(PageLoadEventFired)
      yield* expectReason("ProtocolError")(Stream.runCollect(lateSub))
    })),

  Spec.test("fails pending commands and closes event streams cleanly on normal transport EOF", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const sub = yield* client.subscribe(PageLoadEventFired)
      const inFlight = yield* Effect.forkChild(expectReason("ClosedError")(client.send(PageEnable)))
      yield* harness.nextSent

      yield* harness.push({ method: "Page.loadEventFired", params: { timestamp: 9 } })
      yield* harness.close()

      yield* Fiber.join(inFlight)
      Assert.equals(yield* Stream.runCollect(sub), [{ timestamp: 9 }])
    })),

  Spec.test("supports client.session(sessionId) for auto-attached sessions without calling attach/detach", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const autoSession = client.session("AUTO-1", "T-AUTO")
      const fiber = yield* Effect.forkChild(autoSession.sendRaw("Runtime.enable"))
      const req = yield* harness.nextSent
      Assert.strictEquals(req.method, "Runtime.enable")
      Assert.strictEquals(req.sessionId, "AUTO-1")
      yield* harness.push({ id: req.id, sessionId: "AUTO-1", result: {} })
      Assert.equals(yield* Fiber.join(fiber), {})
    })),

  Spec.test("cleans up pending entry when a command fiber is interrupted", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const started = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        Deferred.succeed(started, undefined).pipe(Effect.andThen(client.send(PageEnable)))
      )
      yield* Deferred.await(started)
      const req = yield* harness.nextSent
      yield* Fiber.interrupt(fiber)

      // Responding after interruption is ignored safely.
      yield* harness.push({ id: req.id, result: {} })
      const next = yield* Effect.forkChild(client.send(PageNavigate, { url: "https://after.test" }))
      const req2 = yield* harness.nextSent
      Assert.notStrictEquals(req2.id, req.id)
      yield* harness.push({ id: req2.id, result: { frameId: "F2" } })
      Assert.equals(yield* Fiber.join(next), { frameId: "F2" })
    })),

  Spec.test("evicts oldest detached session IDs past the 4096-entry bound while keeping open attach() scopes detached", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      // Open an attach() scope, detach it, then churn >4096 other session detaches
      const attachedScope = yield* Scope.make()
      const attachFiber = yield* Effect.forkChild(client.attach("TARGET-OLD").pipe(Scope.provide(attachedScope)))
      const attachReq = yield* harness.nextSent
      yield* harness.push({ id: attachReq.id, result: { sessionId: "ATTACHED-OLD" } })
      const attachedSession = yield* Fiber.join(attachFiber)
      yield* harness.push({ method: "Target.detachedFromTarget", params: { sessionId: "ATTACHED-OLD" } })

      for (let i = 0; i < 4097; i++) {
        yield* harness.push({ method: "Target.detachedFromTarget", params: { sessionId: `S-${i}` } })
      }
      // Wait for reader fiber to process the last detach event via a round-trip command
      const syncFiber = yield* Effect.forkChild(client.send(PageEnable))
      const syncReq = yield* harness.nextSent
      yield* harness.push({ id: syncReq.id, result: {} })
      yield* Fiber.join(syncFiber)

      // Open attach() handle stays detached locally, ends subscribe immediately, and skips detachFromTarget
      const sentBefore = (yield* harness.sentFrames).length
      yield* expectReason("ClosedError")(attachedSession.send(PageEnable))
      const lateEvents = yield* attachedSession.subscribe(PageLoadEventFired)
      Assert.equals(yield* Stream.runCollect(lateEvents), [])
      yield* Scope.close(attachedScope, Exit.void)
      Assert.strictEquals((yield* harness.sentFrames).length, sentBefore)

      // Boundary check: S-1 and S-4096 are still retained, while S-0 was evicted
      yield* expectReason("ClosedError")(client.session("S-1").send(PageEnable))
      yield* expectReason("ClosedError")(client.session("S-4096").send(PageEnable))
      Assert.strictEquals((yield* harness.sentFrames).length, sentBefore)

      const evictedFiber = yield* Effect.forkChild(client.session("S-0").send(PageEnable))
      const evictedReq = yield* harness.nextSent
      Assert.strictEquals(evictedReq.sessionId, "S-0")
      yield* harness.push({ id: evictedReq.id, sessionId: "S-0", result: {} })
      yield* Fiber.join(evictedFiber)
    })),

  Spec.test("routes events across root, session, allSessions, specific method, and wildcard buckets and cleans up on unsubscribe", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const s1 = client.session("S1")
      const s2 = client.session("S2")

      const rootMethodScope = yield* Scope.make()
      const rootWildcardScope = yield* Scope.make()
      const allMethodScope = yield* Scope.make()
      const allWildcardScope = yield* Scope.make()
      const s1MethodScope = yield* Scope.make()
      const s1WildcardScope = yield* Scope.make()
      const s2MethodScope = yield* Scope.make()
      const s2WildcardScope = yield* Scope.make()

      const rootMethod = yield* client.subscribeRaw("A").pipe(Scope.provide(rootMethodScope))
      const rootWildcard = yield* client.subscribeRaw().pipe(Scope.provide(rootWildcardScope))
      const allMethod = yield* client.subscribeRaw("A", { allSessions: true }).pipe(Scope.provide(allMethodScope))
      const allWildcard = yield* client.subscribeRaw(undefined, { allSessions: true }).pipe(
        Scope.provide(allWildcardScope)
      )
      const s1Method = yield* s1.subscribeRaw("A").pipe(Scope.provide(s1MethodScope))
      const s1Wildcard = yield* s1.subscribeRaw().pipe(Scope.provide(s1WildcardScope))
      const s2Method = yield* s2.subscribeRaw("A").pipe(Scope.provide(s2MethodScope))
      const s2Wildcard = yield* s2.subscribeRaw().pipe(Scope.provide(s2WildcardScope))

      yield* harness.push({ method: "A", params: { n: 1 } })
      yield* harness.push({ method: "B", params: { n: 2 } })
      yield* harness.push({ method: "A", sessionId: "S1", params: { n: 3 } })
      yield* harness.push({ method: "B", sessionId: "S1", params: { n: 4 } })
      yield* harness.push({ method: "A", sessionId: "S2", params: { n: 5 } })
      yield* harness.push({ method: "B", sessionId: "S2", params: { n: 6 } })

      const takeNs = (stream: Stream.Stream<CdpClient.RawEvent, unknown>, count: number) =>
        Stream.runCollect(Stream.take(stream, count)).pipe(
          Effect.map((events) => events.map((e) => e.params.n))
        )

      Assert.equals(yield* takeNs(rootMethod, 1), [1])
      Assert.equals(yield* takeNs(rootWildcard, 2), [1, 2])
      Assert.equals(yield* takeNs(allMethod, 3), [1, 3, 5])
      Assert.equals(yield* takeNs(allWildcard, 6), [1, 2, 3, 4, 5, 6])
      Assert.equals(yield* takeNs(s1Method, 1), [3])
      Assert.equals(yield* takeNs(s1Wildcard, 2), [3, 4])
      Assert.equals(yield* takeNs(s2Method, 1), [5])
      Assert.equals(yield* takeNs(s2Wildcard, 2), [5, 6])

      // Unsubscribe S1 completely (empties session bucket), root method "A", and allSessions method "A".
      yield* Scope.close(s1MethodScope, Exit.void)
      yield* Scope.close(s1WildcardScope, Exit.void)
      yield* Scope.close(rootMethodScope, Exit.void)
      yield* Scope.close(allMethodScope, Exit.void)

      yield* harness.push({ method: "A", params: { n: 7 } })
      yield* harness.push({ method: "A", sessionId: "S1", params: { n: 8 } })
      yield* harness.push({ method: "A", sessionId: "S2", params: { n: 9 } })

      Assert.equals(yield* Stream.runCollect(s1Method), [])
      Assert.equals(yield* Stream.runCollect(s1Wildcard), [])
      Assert.equals(yield* Stream.runCollect(rootMethod), [])
      Assert.equals(yield* Stream.runCollect(allMethod), [])
      Assert.equals(yield* takeNs(rootWildcard, 1), [7])
      Assert.equals(yield* takeNs(allWildcard, 3), [7, 8, 9])
      Assert.equals(yield* takeNs(s2Method, 1), [9])
      Assert.equals(yield* takeNs(s2Wildcard, 1), [9])

      // Re-subscribing to S1 after its bucket was cleaned up delivers new events normally.
      const s1Resub = yield* s1.subscribeRaw("A")
      yield* harness.push({ method: "A", sessionId: "S1", params: { n: 10 } })
      Assert.equals(yield* takeNs(s1Resub, 1), [10])

      yield* Scope.close(rootWildcardScope, Exit.void)
      yield* Scope.close(allWildcardScope, Exit.void)
      yield* Scope.close(s2MethodScope, Exit.void)
      yield* Scope.close(s2WildcardScope, Exit.void)
    })),

  Spec.test("isolates session detach pending failures and subscriber endings to only the detached session", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      const s1 = client.session("S1")
      const s2 = client.session("S2")

      // Complete one command on S1 before detach to verify pendingBySession stays in sync.
      const settledS1 = yield* Effect.forkChild(s1.send(PageEnable))
      const settledReq = yield* harness.nextSent
      yield* harness.push({ id: settledReq.id, sessionId: "S1", result: {} })
      yield* Fiber.join(settledS1)

      // Start concurrent pending commands on root, S1 (two), and S2.
      const rootPending = yield* Effect.forkChild(client.send(PageEnable))
      const rootReq = yield* harness.nextSent
      const s1PendingA = yield* Effect.forkChild(expectReason("ClosedError")(s1.send(PageEnable)))
      yield* harness.nextSent
      const s1PendingB = yield* Effect.forkChild(expectReason("ClosedError")(s1.send(PageReload)))
      yield* harness.nextSent
      const s2Pending = yield* Effect.forkChild(s2.send(PageNavigate, { url: "https://s2.test" }))
      const s2Req = yield* harness.nextSent

      // Register subscribers across all three routing groups (method + wildcard).
      const rootSub = yield* client.subscribeRaw("Page.loadEventFired")
      const allSub = yield* client.subscribeRaw(undefined, { allSessions: true })
      const s1MethodSub = yield* s1.subscribeRaw("Page.loadEventFired")
      const s1WildcardSub = yield* s1.subscribeRaw()
      const s2MethodSub = yield* s2.subscribeRaw("Page.loadEventFired")
      const s2WildcardSub = yield* s2.subscribeRaw()

      // Detach S1.
      yield* harness.push({ method: "Target.detachedFromTarget", params: { sessionId: "S1" } })

      // Only S1's pending commands fail and only S1's subscribers end.
      Assert.strictEquals((yield* Fiber.join(s1PendingA)).sessionId, "S1")
      Assert.strictEquals((yield* Fiber.join(s1PendingB)).sessionId, "S1")
      Assert.equals(yield* Stream.runCollect(s1MethodSub), [])
      Assert.equals(yield* Stream.runCollect(s1WildcardSub), [])

      // Root and S2 pending commands resolve cleanly.
      yield* harness.push({ id: rootReq.id, result: {} })
      yield* harness.push({ id: s2Req.id, sessionId: "S2", result: { frameId: "F-S2" } })
      yield* Fiber.join(rootPending)
      Assert.equals(yield* Fiber.join(s2Pending), { frameId: "F-S2" })

      // Root, allSessions, and S2 subscribers continue receiving events.
      yield* harness.push({ method: "Page.loadEventFired", params: { timestamp: 1 } })
      yield* harness.push({ method: "Page.loadEventFired", sessionId: "S2", params: { timestamp: 2 } })

      Assert.strictEquals((yield* Stream.runCollect(Stream.take(rootSub, 1)))[0].params.timestamp, 1)
      Assert.strictEquals((yield* Stream.runCollect(Stream.take(s2MethodSub, 1)))[0].params.timestamp, 2)
      Assert.strictEquals((yield* Stream.runCollect(Stream.take(s2WildcardSub, 1)))[0].params.timestamp, 2)
      // allSub received Target.detachedFromTarget + root event + S2 event.
      Assert.strictEquals((yield* Stream.runCollect(Stream.take(allSub, 3))).length, 3)

      // Transport protocol error fails remaining subscribers across all three routing groups.
      yield* harness.push("{invalid")
      yield* expectReason("ProtocolError")(Stream.runCollect(rootSub))
      yield* expectReason("ProtocolError")(Stream.runCollect(allSub))
      yield* expectReason("ProtocolError")(Stream.runCollect(s2MethodSub))
      yield* expectReason("ProtocolError")(Stream.runCollect(s2WildcardSub))
    })),

  Spec.test("dispatches events without linear scaling across 3000 unrelated session subscribers", () =>
    Effect.gen(function*() {
      const eventCount = 5_000
      const frames = Array.from(
        { length: eventCount },
        (_, i) => JSON.stringify({ method: "Page.loadEventFired", sessionId: "S-0", params: { timestamp: i } })
      )

      const measureMin = (subscriberCount: number) =>
        Effect.scoped(
          Effect.gen(function*() {
            const incoming = yield* Queue.unbounded<string, never>()
            const transport = CdpTransport.make({
              send: () => Effect.void,
              messages: Stream.fromQueue(incoming)
            })
            const client = yield* CdpClient.make().pipe(
              Effect.provideService(CdpTransport.CdpTransport, transport)
            )
            let targetStream!: Stream.Stream<CdpClient.RawEvent, unknown>
            for (let i = 0; i < subscriberCount; i++) {
              const stream = yield* client.session(`S-${i}`).subscribeRaw("Page.loadEventFired")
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
        `Expected O(1) CDP event dispatch at 3000 vs 10 subscribers, got ${ratio.toFixed(2)}x (${
          scaledMs.toFixed(1)
        }ms vs ${baseMs.toFixed(1)}ms)`
      )
    }))
])
