import { Cause, Effect, Fiber, Queue, Sink, Stream } from "effect"
import { Socket } from "effect/socket"
import * as Assert from "effect/testing/Assert"
import { Cdp, CdpClient, CdpTransport } from "kurogo/cdp"
import { Spec } from "kurogo/testing"
import { expectReason, wsServer } from "./fixtures.ts"

const encoder = new TextEncoder()

export default Spec.suite("CdpTransport", [
  Spec.test("makePipe frames NUL-delimited UTF-8 messages across arbitrary chunk boundaries", () =>
    Effect.gen(function*() {
      const written = yield* Queue.unbounded<Uint8Array>()
      const input = Sink.forEach((chunk: Uint8Array) => Queue.offer(written, chunk).pipe(Effect.asVoid))

      // Split a multi-byte UTF-8 emoji right across chunk boundaries, plus two frames in one chunk.
      const fullBytes = encoder.encode("{\"id\":1,\"text\":\"🚀\"}\0{\"id\":2}\0{\"id\":3}\0")
      const emojiSplit = fullBytes.indexOf(0xf0) + 2
      const chunks = [
        fullBytes.slice(0, emojiSplit),
        fullBytes.slice(emojiSplit, fullBytes.indexOf(0) + 5),
        fullBytes.slice(fullBytes.indexOf(0) + 5)
      ]

      const transport = yield* CdpTransport.makePipe({
        input,
        output: Stream.fromIterable(chunks)
      })

      const frames = yield* Stream.runCollect(transport.messages)
      Assert.equals(frames, [
        "{\"id\":1,\"text\":\"🚀\"}",
        "{\"id\":2}",
        "{\"id\":3}"
      ])

      yield* transport.send("{\"id\":1,\"method\":\"Browser.getVersion\"}")
      const sentBytes = yield* Queue.take(written)
      Assert.strictEquals(sentBytes[sentBytes.byteLength - 1], 0)
      Assert.strictEquals(
        new TextDecoder().decode(sentBytes.subarray(0, sentBytes.byteLength - 1)),
        "{\"id\":1,\"method\":\"Browser.getVersion\"}"
      )
    })),

  Spec.test("makePipe rejects frames exceeding maxMessageBytes with ProtocolError", () =>
    Effect.gen(function*() {
      const transport = yield* CdpTransport.makePipe({
        input: Sink.drain,
        output: Stream.make(encoder.encode("{\"payload\":\"0123456789\"}\0")),
        maxMessageBytes: 10
      })

      yield* expectReason("ProtocolError")(Stream.runCollect(transport.messages))
    })),

  Spec.test("makePipe fails with TransportError on incomplete trailing frame at EOF", () =>
    Effect.gen(function*() {
      const transport = yield* CdpTransport.makePipe({
        input: Sink.drain,
        output: Stream.make(encoder.encode("{\"id\":1}\0{\"truncated\":true"))
      })

      yield* expectReason("TransportError")(Stream.runCollect(transport.messages))
    })),

  Spec.test("CdpClient works end-to-end over makePipe", () =>
    Effect.gen(function*() {
      const browserInbound = yield* Queue.unbounded<Uint8Array, Cause.Done>()
      const browserOutbound = yield* Queue.unbounded<Uint8Array, Cause.Done>()

      const transport = yield* CdpTransport.makePipe({
        input: Sink.forEach((chunk: Uint8Array) => Queue.offer(browserInbound, chunk).pipe(Effect.asVoid)),
        output: Stream.fromQueue(browserOutbound)
      })

      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, transport))

      const GetVersion = Cdp.command<void, { readonly product: string }>()("Browser.getVersion")
      const fiber = yield* Effect.forkChild(client.send(GetVersion))

      const rawReq = yield* Queue.take(browserInbound)
      Assert.strictEquals(rawReq[rawReq.byteLength - 1], 0)
      const req = JSON.parse(new TextDecoder().decode(rawReq.subarray(0, rawReq.byteLength - 1)))
      Assert.strictEquals(req.method, "Browser.getVersion")

      yield* Queue.offer(
        browserOutbound,
        encoder.encode(JSON.stringify({ id: req.id, result: { product: "Chrome/130.0" } }) + "\0")
      )

      Assert.equals(yield* Fiber.join(fiber), { product: "Chrome/130.0" })
    })),

  Spec.test("makeSocket wraps Socket messages and maps SocketCloseError with closeCode", () =>
    Effect.gen(function*() {
      const inbound = yield* Queue.unbounded<string, Socket.SocketError>()
      const outbound = yield* Queue.unbounded<string>()

      const socket = Socket.make({
        reader: Effect.succeed({
          pull: Queue.take(inbound).pipe(Effect.map((frame) => [frame] as const)),
          upgrade: Socket.SocketUpgradeError.unsupported
        }),
        writer: Effect.succeed({
          write: (chunk) => typeof chunk === "string" ? Queue.offer(outbound, chunk).pipe(Effect.asVoid) : Effect.void,
          writeAll: (chunks) =>
            Effect.forEach(chunks, (chunk) =>
              typeof chunk === "string" ? Queue.offer(outbound, chunk).pipe(Effect.asVoid) : Effect.void, {
              discard: true
            })
        })
      })

      const transport = yield* CdpTransport.makeSocket(socket)
      yield* transport.send("{\"id\":1,\"method\":\"Page.enable\"}")
      Assert.strictEquals(yield* Queue.take(outbound), "{\"id\":1,\"method\":\"Page.enable\"}")

      yield* Queue.offer(inbound, "{\"id\":1,\"result\":{}}")
      yield* Queue.failCause(
        inbound,
        Cause.fail(
          new Socket.SocketError({
            reason: new Socket.SocketCloseError({ code: 1006, closeReason: "Going away" })
          })
        )
      )

      const received = yield* Queue.unbounded<string>()
      const reason = yield* expectReason("TransportError")(
        Stream.runForEach(transport.messages, (frame) =>
          Queue.offer(received, frame).pipe(Effect.asVoid))
      )
      Assert.strictEquals(yield* Queue.take(received), "{\"id\":1,\"result\":{}}")
      Assert.strictEquals(reason.closeCode, 1006)
    })),

  Spec.test("CdpClient.layerWebSocket exchanges commands over WebSocketConstructor and surfaces closeCode", () =>
    Effect.gen(function*() {
      const server = yield* wsServer
      const GetVersion = Cdp.command<void, { readonly product: string }>()("Browser.getVersion")

      const program = Effect.gen(function*() {
        const client = yield* CdpClient.CdpClient
        const connection = yield* Queue.take(server.connections)
        Assert.strictEquals(connection.url, "ws://127.0.0.1:9222/devtools/browser/abc")

        const versionFiber = yield* Effect.forkChild(client.send(GetVersion))
        const req = yield* Queue.take(connection.received)
        Assert.strictEquals(req.method, "Browser.getVersion")
        yield* connection.send({ id: req.id, result: { product: "Chrome/130.0" } })
        Assert.equals(yield* Fiber.join(versionFiber), { product: "Chrome/130.0" })

        // Remote WebSocket close fails in-flight command with TransportError carrying closeCode.
        const pending = yield* Effect.forkChild(expectReason("TransportError")(client.send(GetVersion)))
        yield* Queue.take(connection.received)
        yield* connection.close(1011, "Server crashed")
        const reason = yield* Fiber.join(pending)
        Assert.strictEquals(reason.closeCode, 1011)
      })

      yield* program.pipe(
        Effect.provide(CdpClient.layerWebSocket("ws://127.0.0.1:9222/devtools/browser/abc")),
        Effect.provide(server.layer)
      )
    }))
])
