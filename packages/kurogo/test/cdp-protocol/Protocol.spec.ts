import { Effect, Fiber, Stream } from "effect"
import * as Assert from "effect/testing/Assert"
import { CdpClient, CdpTransport } from "kurogo/cdp"
import * as Page from "kurogo/cdp-protocol/Page"
import * as Runtime from "kurogo/cdp-protocol/Runtime"
import * as Target from "kurogo/cdp-protocol/Target"
import { Spec } from "kurogo/testing"
import { makeTransportHarness } from "../cdp/fixtures.ts"

export default Spec.suite("kurogo/cdp-protocol", [
  Spec.test("drives CdpClient with generated Page, Runtime, and Target domain modules", () =>
    Effect.gen(function*() {
      const harness = yield* makeTransportHarness
      const client = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, harness.transport))

      // Target.getTargets
      const targetsFiber = yield* Effect.forkChild(client.send(Target.getTargets))
      const targetsReq = yield* harness.nextSent
      Assert.strictEquals(targetsReq.method, "Target.getTargets")
      yield* harness.push({
        id: targetsReq.id,
        result: {
          targetInfos: [{
            targetId: "T1",
            type: "page",
            title: "Home",
            url: "about:blank",
            attached: false,
            canAccessOpener: false
          }]
        }
      })
      const { targetInfos } = yield* Fiber.join(targetsFiber)
      Assert.strictEquals(targetInfos[0].targetId, "T1")

      // Attach to target and use Page.navigate + Page.loadEventFired + Runtime.evaluate
      const attachFiber = yield* Effect.forkChild(client.attach(targetInfos[0].targetId))
      const attachReq = yield* harness.nextSent
      yield* harness.push({ id: attachReq.id, result: { sessionId: "S1" } })
      const session = yield* Fiber.join(attachFiber)

      const loads = yield* session.subscribe(Page.loadEventFired)
      const navFiber = yield* Effect.forkChild(session.send(Page.navigate, { url: "https://effect.website" }))
      const navReq = yield* harness.nextSent
      Assert.strictEquals(navReq.method, "Page.navigate")
      Assert.strictEquals(navReq.sessionId, "S1")
      yield* harness.push({ method: "Page.loadEventFired", sessionId: "S1", params: { timestamp: 42 } })
      yield* harness.push({ id: navReq.id, sessionId: "S1", result: { frameId: "F1" } })

      const navResult = yield* Fiber.join(navFiber)
      Assert.strictEquals(navResult.frameId, "F1")
      Assert.equals(yield* Stream.runCollect(Stream.take(loads, 1)), [{ timestamp: 42 }])

      const evalFiber = yield* Effect.forkChild(session.send(Runtime.evaluate, { expression: "1 + 1" }))
      const evalReq = yield* harness.nextSent
      Assert.strictEquals(evalReq.method, "Runtime.evaluate")
      yield* harness.push({
        id: evalReq.id,
        sessionId: "S1",
        result: { result: { type: "number", value: 2 } }
      })
      const evalResult = yield* Fiber.join(evalFiber)
      Assert.strictEquals(evalResult.result.type, "number")
      Assert.strictEquals(evalResult.result.value, 2)
    }))
])
