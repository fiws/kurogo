import { Cause, Effect, Exit, Fiber, Queue, Redacted, Stream } from "effect"
import * as Assert from "effect/testing/Assert"
import { BrowserError } from "kurogo"
import { CdpClient, type CdpError, CdpTransport } from "kurogo/cdp"
import { Spec } from "kurogo/testing"
import * as CdpInput from "../../src/internal/cdp/input.ts"
import type { SentFrame } from "./fixtures.ts"

const makePipelinedHarness = Effect.fnUntraced(function*(options?: {
  readonly failAtIndex?: number | undefined
}) {
  const incoming = yield* Queue.unbounded<string, Cause.Done | CdpError.CdpError>()
  const sent: Array<SentFrame> = []
  let inFlight = 0
  let maxInFlight = 0
  let ensureOpenCalls = 0

  const transport = CdpTransport.make({
    send: (frame: string) =>
      Effect.sync(() => {
        const parsed = JSON.parse(frame) as SentFrame
        const index = sent.length
        sent.push(parsed)
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight

        setTimeout(() => {
          inFlight--
          const sessionField = parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}
          if (options?.failAtIndex === index) {
            Queue.offerUnsafe(
              incoming,
              JSON.stringify({
                id: parsed.id,
                ...sessionField,
                error: { code: -32000, message: `Injected failure at index ${index}` }
              })
            )
          } else {
            Queue.offerUnsafe(incoming, JSON.stringify({ id: parsed.id, ...sessionField, result: {} }))
          }
        }, 0)
      }),
    messages: Stream.fromQueue(incoming)
  })

  const client = yield* CdpClient.make().pipe(
    Effect.provideService(CdpTransport.CdpTransport, transport)
  )
  const cdp = client.session("test-session")

  const ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.sync(() => {
    ensureOpenCalls++
  })

  return {
    cdp,
    ensureOpen,
    sent,
    getMaxInFlight: () => maxInFlight,
    getEnsureOpenCalls: () => ensureOpenCalls,
    resetMetrics: () => {
      sent.length = 0
      maxInFlight = 0
      ensureOpenCalls = 0
    }
  }
})

export default Spec.suite("CdpInput", [
  Spec.test("pipelines zero-delay keyboard.press in FIFO order with one ensureOpen check", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness()
      const keyboard = CdpInput.makeKeyboard(h.cdp, h.ensureOpen)

      yield* keyboard.press("a")

      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 2)
      Assert.strictEquals(h.getMaxInFlight(), 2)
      Assert.strictEquals(h.sent[0].method, "Input.dispatchKeyEvent")
      Assert.strictEquals(h.sent[0].params?.type, "keyDown")
      Assert.strictEquals(h.sent[0].params?.key, "a")
      Assert.strictEquals(h.sent[0].params?.code, "KeyA")
      Assert.strictEquals(h.sent[0].params?.text, "a")
      Assert.strictEquals(h.sent[1].method, "Input.dispatchKeyEvent")
      Assert.strictEquals(h.sent[1].params?.type, "keyUp")
      Assert.strictEquals(h.sent[1].params?.key, "a")
      Assert.strictEquals(h.sent[1].params?.code, "KeyA")
    })),

  Spec.test("pipelines zero-delay keyboard.type in bounded chunks (maxInFlight > 1, <= 64)", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness()
      const keyboard = CdpInput.makeKeyboard(h.cdp, h.ensureOpen)
      const text = "abcdefghij".repeat(10)

      yield* keyboard.type(text)

      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 200)
      Assert.greaterThan(h.getMaxInFlight(), 1)
      Assert.strictEquals(h.getMaxInFlight(), 64)

      for (let i = 0; i < text.length; i++) {
        const down = h.sent[i * 2]
        const up = h.sent[i * 2 + 1]
        Assert.strictEquals(down.params?.type, "keyDown")
        Assert.strictEquals(down.params?.key, text[i])
        Assert.strictEquals(up.params?.type, "keyUp")
        Assert.strictEquals(up.params?.key, text[i])
      }
    })),

  Spec.test("handles empty input and Redacted secrets in keyboard.type", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness()
      const keyboard = CdpInput.makeKeyboard(h.cdp, h.ensureOpen)

      yield* keyboard.type("")
      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 0)

      h.resetMetrics()
      yield* keyboard.type(Redacted.make("pw"))
      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 4)
      Assert.strictEquals(h.getMaxInFlight(), 4)
      Assert.strictEquals(h.sent[0].params?.key, "p")
      Assert.strictEquals(h.sent[2].params?.key, "w")
    })),

  Spec.test("keeps keyboard.press and keyboard.type sequential when delay is set and releases on interruption", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness()
      const keyboard = CdpInput.makeKeyboard(h.cdp, h.ensureOpen)

      yield* keyboard.press("a", { delay: 1 })
      Assert.strictEquals(h.sent.length, 2)
      Assert.strictEquals(h.getMaxInFlight(), 1)

      h.resetMetrics()
      yield* keyboard.type("abc", { delay: 1 })
      Assert.strictEquals(h.sent.length, 6)
      Assert.strictEquals(h.getMaxInFlight(), 1)

      // Interruption during delay still dispatches keyUp via pressWithDelay.
      h.resetMetrics()
      const fiber = yield* Effect.forkChild(keyboard.press("x", { delay: "10 seconds" }))
      yield* Effect.sleep("20 millis")
      yield* Fiber.interrupt(fiber)
      Assert.strictEquals(h.sent.length, 2)
      Assert.strictEquals(h.sent[0].params?.type, "keyDown")
      Assert.strictEquals(h.sent[0].params?.key, "x")
      Assert.strictEquals(h.sent[1].params?.type, "keyUp")
      Assert.strictEquals(h.sent[1].params?.key, "x")
    })),

  Spec.test("preserves modifier bitmasks, heldModifierCodes state, and multi-byte Unicode code points", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness()
      const keyboard = CdpInput.makeKeyboard(h.cdp, h.ensureOpen)

      // Pressing modifier keys pipelines rawKeyDown (bit set) + keyUp (bit cleared)
      // and leaves heldModifierCodes clean.
      for (
        const [key, bit] of [
          ["Shift", 8],
          ["Control", 2],
          ["Alt", 1],
          ["Meta", 4]
        ] as const
      ) {
        h.resetMetrics()
        yield* keyboard.press(key)
        Assert.strictEquals(h.getMaxInFlight(), 2)
        Assert.strictEquals(h.sent[0].params?.type, "rawKeyDown")
        Assert.strictEquals(h.sent[0].params?.modifiers, bit)
        Assert.strictEquals(h.sent[1].params?.type, "keyUp")
        Assert.strictEquals(h.sent[1].params?.modifiers, 0)
      }

      // Next press should have modifiers === 0.
      h.resetMetrics()
      yield* keyboard.press("a")
      Assert.strictEquals(h.sent[0].params?.modifiers, 0)
      Assert.strictEquals(h.sent[0].params?.key, "a")

      // Typing while Shift is held produces shifted keys and modifiers === 8.
      h.resetMetrics()
      yield* keyboard.down("Shift")
      h.resetMetrics()
      yield* keyboard.type("a1;")
      Assert.strictEquals(h.sent.length, 6)
      Assert.strictEquals(h.getMaxInFlight(), 6)
      Assert.strictEquals(h.sent[0].params?.modifiers, 8)
      Assert.strictEquals(h.sent[0].params?.key, "A")
      Assert.strictEquals(h.sent[0].params?.text, "A")
      Assert.strictEquals(h.sent[2].params?.modifiers, 8)
      Assert.strictEquals(h.sent[2].params?.key, "!")
      Assert.strictEquals(h.sent[4].params?.modifiers, 8)
      Assert.strictEquals(h.sent[4].params?.key, ":")
      yield* keyboard.up("Shift")

      // Multi-byte Unicode code points (surrogate pair + accented char) iterate by code point.
      h.resetMetrics()
      yield* keyboard.type("🚀é")
      Assert.strictEquals(h.sent.length, 4)
      Assert.strictEquals(h.getMaxInFlight(), 4)
      Assert.strictEquals(h.sent[0].params?.key, "🚀")
      Assert.strictEquals(h.sent[0].params?.text, "🚀")
      Assert.strictEquals(h.sent[1].params?.key, "🚀")
      Assert.strictEquals(h.sent[2].params?.key, "é")
      Assert.strictEquals(h.sent[2].params?.text, "é")
      Assert.strictEquals(h.sent[3].params?.key, "é")
    })),

  Spec.test("sends single direct RPC for mouse.move(steps=1) and pipelines multi-step mouse.move in bounded chunks", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness()
      const mouse = CdpInput.makeMouse(h.cdp, h.ensureOpen)

      // steps === 1: direct RPC without fiber pipelining overhead.
      yield* mouse.move(10, 20)
      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 1)
      Assert.strictEquals(h.getMaxInFlight(), 1)
      Assert.strictEquals(h.sent[0].method, "Input.dispatchMouseEvent")
      Assert.strictEquals(h.sent[0].params?.type, "mouseMoved")
      Assert.strictEquals(h.sent[0].params?.x, 10)
      Assert.strictEquals(h.sent[0].params?.y, 20)
      Assert.strictEquals(h.sent[0].params?.buttons, 0)

      // Hold left button and move 50 steps -> pipelined with buttons === 1.
      yield* mouse.down({ button: "left" })
      h.resetMetrics()
      yield* mouse.move(510, 320, { steps: 50 })
      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 50)
      Assert.strictEquals(h.getMaxInFlight(), 50)
      Assert.strictEquals(h.sent[0].params?.x, 20)
      Assert.strictEquals(h.sent[0].params?.y, 26)
      Assert.strictEquals(h.sent[0].params?.buttons, 1)
      Assert.strictEquals(h.sent[49].params?.x, 510)
      Assert.strictEquals(h.sent[49].params?.y, 320)
      Assert.strictEquals(h.sent[49].params?.buttons, 1)

      // Verify currentX/currentY updated to final (510, 320).
      h.resetMetrics()
      yield* mouse.up({ button: "left" })
      Assert.strictEquals(h.sent[0].params?.x, 510)
      Assert.strictEquals(h.sent[0].params?.y, 320)

      // steps > 64 -> bounded chunks of 64.
      h.resetMetrics()
      yield* mouse.move(610, 420, { steps: 100 })
      Assert.strictEquals(h.getEnsureOpenCalls(), 1)
      Assert.strictEquals(h.sent.length, 100)
      Assert.strictEquals(h.getMaxInFlight(), 64)
      Assert.strictEquals(h.sent[99].params?.x, 610)
      Assert.strictEquals(h.sent[99].params?.y, 420)
    })),

  Spec.test("preserves error mapping and last completed currentX/currentY on partial multi-step mouse.move failure", () =>
    Effect.gen(function*() {
      const h = yield* makePipelinedHarness({ failAtIndex: 2 })
      const mouse = CdpInput.makeMouse(h.cdp, h.ensureOpen)

      const exit = yield* Effect.exit(mouse.move(40, 80, { steps: 3 }))
      Assert.isTrue(Exit.isFailure(exit))
      const failure = Cause.squash(exit.cause)
      Assert.instanceOf(failure, BrowserError.BrowserError)

      // Steps 0 (1/3) and 1 (2/3) succeeded; step 2 (3/3) failed, so currentX/currentY reflects step 1.
      h.resetMetrics()
      yield* mouse.down({ button: "left" })
      Assert.strictEquals(h.sent[0].params?.x, (40 * 2) / 3)
      Assert.strictEquals(h.sent[0].params?.y, (80 * 2) / 3)
    }))
])
