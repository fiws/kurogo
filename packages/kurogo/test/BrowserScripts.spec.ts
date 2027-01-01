import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"
import { createFakeDate } from "../browser-scripts/clock/fakeDate.ts"
import { normalizeDelay, pickEarliestDue, type TimerEntry } from "../browser-scripts/clock/timers.ts"
import { createLocatorHelper } from "../browser-scripts/locator/helper.ts"
import { compileMatcher, cssStr, extractRegexNeedle, normalizeText } from "../browser-scripts/locator/text.ts"
import { waitUntil } from "../browser-scripts/shared/waitUntil.ts"

export default Spec.suite("kurogo/browser-scripts", [
  Spec.testSync("compiles string and regex text matchers directly from TypeScript modules", () => {
    Assert.strictEquals(normalizeText("  hello\n\tworld  "), "hello world")
    Assert.strictEquals(cssStr("a\"b\\c\nd"), "\"a\\\"b\\\\c\\a d\"")
    Assert.strictEquals(extractRegexNeedle("^Order\\s+#(\\d+)\\s+ready$", "i"), "order#ready")
    Assert.isNull(extractRegexNeedle("foo|bar", ""))
    Assert.isNull(extractRegexNeedle("foo", "v"))

    const sub = compileMatcher({ kind: "string", value: "Hello World" })
    Assert.isTrue(sub.test("  SAY hello   world!  "))
    Assert.isFalse(sub.test("goodbye"))

    const exact = compileMatcher({ kind: "string", value: "Hello World", exact: true })
    Assert.isTrue(exact.test("  Hello\nWorld "))
    Assert.isFalse(exact.test("hello world"))

    const sticky = compileMatcher({ kind: "regex", value: "abc", flags: "gy" })
    Assert.isTrue(sticky.test("abc"))
    Assert.isTrue(sticky.test("abc"))
  }),

  Spec.test("waitUntil resolves immediately when ready and polls asynchronously until ready", () =>
    Effect.promise(async () => {
      Assert.strictEquals(waitUntil(() => 42), 42)

      let attempts = 0
      const result = await waitUntil(
        () => {
          attempts += 1
          return attempts >= 3 ? "ready" : undefined
        },
        (v) => v !== undefined,
        500
      )
      Assert.strictEquals(result, "ready")
      Assert.greaterThanOrEqualTo(attempts, 3)
    })),

  Spec.testSync("exposes typed helper operations from createLocatorHelper", () => {
    const helper = createLocatorHelper()
    Assert.strictEquals(typeof helper.resolve, "function")
    Assert.strictEquals(typeof helper.resolveSingle, "function")
    Assert.strictEquals(typeof helper.call, "function")
    Assert.strictEquals(typeof helper.run, "function")
  }),

  Spec.testSync("supports FakeDate and deterministic timer ordering helpers", () => {
    let wall = 1_700_000_000_000
    const FakeDate = createFakeDate(Date, () => wall)
    Assert.strictEquals(FakeDate.now(), wall)
    Assert.strictEquals(new FakeDate().getTime(), wall)
    Assert.isTrue(new FakeDate() instanceof Date)

    wall += 5_000
    Assert.strictEquals(FakeDate.now(), 1_700_000_005_000)

    Assert.strictEquals(normalizeDelay(-10), 0)
    Assert.strictEquals(normalizeDelay(Number.NaN), 0)
    Assert.strictEquals(normalizeDelay("25"), 25)

    const t1: TimerEntry = {
      id: 1,
      seq: 2,
      kind: "timeout",
      callback: () => {},
      args: [],
      dueAt: 100,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    const t2: TimerEntry = {
      id: 2,
      seq: 1,
      kind: "raf",
      callback: () => {},
      args: [],
      dueAt: 100,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    const picked = pickEarliestDue(new Map([[1, t1]]), new Map([[2, t2]]), 100)
    Assert.strictEquals(picked?.id, 2)
  })
])
