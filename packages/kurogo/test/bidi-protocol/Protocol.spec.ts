import { type Cause, Effect, Fiber, Queue, Stream } from "effect"
import * as Assert from "effect/testing/Assert"
import { BidiClient, BidiTransport } from "kurogo/bidi"
import type { BidiError } from "kurogo/bidi"
import * as Protocol from "kurogo/bidi-protocol"
import * as BrowsingContext from "kurogo/bidi-protocol/BrowsingContext"
import * as Permissions from "kurogo/bidi-protocol/Permissions"
import * as Script from "kurogo/bidi-protocol/Script"
import * as Session from "kurogo/bidi-protocol/Session"
import { Spec } from "kurogo/testing"

export default Spec.suite("kurogo/bidi-protocol", [
  Spec.testSync("exports all W3C WebDriver BiDi and Permissions modules from the barrel", () => {
    Assert.strictEquals(Protocol.Session.status.method, "session.status")
    Assert.strictEquals(Protocol.Session.new$.method, "session.new")
    Assert.strictEquals(Protocol.Browser.createUserContext.method, "browser.createUserContext")
    Assert.strictEquals(Protocol.BrowsingContext.navigate.method, "browsingContext.navigate")
    Assert.strictEquals(Protocol.Emulation.setGeolocationOverride.method, "emulation.setGeolocationOverride")
    Assert.strictEquals(Protocol.Input.performActions.method, "input.performActions")
    Assert.strictEquals(Protocol.Log.entryAdded.method, "log.entryAdded")
    Assert.strictEquals(Protocol.Network.addIntercept.method, "network.addIntercept")
    Assert.strictEquals(Protocol.Permissions.setPermission.method, "permissions.setPermission")
    Assert.strictEquals(Protocol.Script.evaluate.method, "script.evaluate")
    Assert.strictEquals(Protocol.Storage.getCookies.method, "storage.getCookies")
    Assert.strictEquals(Protocol.WebExtension.install.method, "webExtension.install")
  }),

  Spec.test("drives BidiClient with generated Session, BrowsingContext, Script, and Permissions modules", () =>
    Effect.gen(function*() {
      const incoming = yield* Queue.unbounded<string, Cause.Done | BidiError.BidiError>()
      const sent = yield* Queue.unbounded<{
        readonly id: number
        readonly method: string
        readonly params: Record<string, unknown>
      }>()

      const transport = BidiTransport.make({
        send: (frame) => Queue.offer(sent, JSON.parse(frame)).pipe(Effect.asVoid),
        messages: Stream.fromQueue(incoming)
      })

      const client = yield* BidiClient.make().pipe(Effect.provideService(BidiTransport.BidiTransport, transport))

      // Session.new$
      const newFiber = yield* Effect.forkChild(
        client.send(Session.new$, { capabilities: { alwaysMatch: { browserName: "firefox" } } })
      )
      const newReq = yield* Queue.take(sent)
      Assert.strictEquals(newReq.method, "session.new")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "success",
          id: newReq.id,
          result: {
            sessionId: "S1",
            capabilities: {
              acceptInsecureCerts: false,
              browserName: "firefox",
              browserVersion: "135.0",
              platformName: "linux",
              setWindowRect: true,
              userAgent: "Mozilla/5.0"
            }
          }
        })
      )
      const sessionInfo = yield* Fiber.join(newFiber)
      Assert.strictEquals(sessionInfo.sessionId, "S1")
      Assert.strictEquals(sessionInfo.capabilities.browserName, "firefox")

      // BrowsingContext.load event + BrowsingContext.navigate
      const loads = yield* client.subscribe(BrowsingContext.load)
      const navFiber = yield* Effect.forkChild(
        client.send(BrowsingContext.navigate, {
          context: "ctx-1",
          url: "https://effect.website",
          wait: "complete"
        })
      )
      const navReq = yield* Queue.take(sent)
      Assert.strictEquals(navReq.method, "browsingContext.navigate")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "event",
          method: "browsingContext.load",
          params: {
            context: "ctx-1",
            navigation: "nav-1",
            timestamp: 1234,
            url: "https://effect.website"
          }
        })
      )
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "success",
          id: navReq.id,
          result: {
            navigation: "nav-1",
            url: "https://effect.website"
          }
        })
      )
      const navResult = yield* Fiber.join(navFiber)
      Assert.strictEquals(navResult.navigation, "nav-1")
      const loadEvents = yield* Stream.runCollect(Stream.take(loads, 1))
      Assert.strictEquals(loadEvents[0].url, "https://effect.website")

      // Script.evaluate
      const evalFiber = yield* Effect.forkChild(
        client.send(Script.evaluate, {
          expression: "1 + 1",
          target: { context: "ctx-1" },
          awaitPromise: true
        })
      )
      const evalReq = yield* Queue.take(sent)
      Assert.strictEquals(evalReq.method, "script.evaluate")
      yield* Queue.offer(
        incoming,
        JSON.stringify({
          type: "success",
          id: evalReq.id,
          result: {
            type: "success",
            realm: "realm-1",
            result: { type: "number", value: 2 }
          }
        })
      )
      const evalResult = yield* Fiber.join(evalFiber)
      Assert.strictEquals(evalResult.type, "success")
      if (evalResult.type !== "success") return Assert.fail("expected success evalResult")
      Assert.strictEquals(evalResult.result.type, "number")
      if (evalResult.result.type !== "number") return Assert.fail("expected number remote value")
      Assert.strictEquals(evalResult.result.value, 2)

      // Permissions.setPermission (void result)
      const permFiber = yield* Effect.forkChild(
        client.send(Permissions.setPermission, {
          descriptor: { name: "notifications" },
          state: "granted",
          origin: "https://effect.website"
        })
      )
      const permReq = yield* Queue.take(sent)
      Assert.strictEquals(permReq.method, "permissions.setPermission")
      yield* Queue.offer(incoming, JSON.stringify({ type: "success", id: permReq.id, result: {} }))
      yield* Fiber.join(permFiber)
    }))
])
