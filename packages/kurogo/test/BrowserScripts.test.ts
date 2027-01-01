import { assert, describe, it } from "@effect/vitest"
import { createFakeDate } from "../browser-scripts/clock/fakeDate.ts"
import { normalizeDelay, pickEarliestDue, type TimerEntry } from "../browser-scripts/clock/timers.ts"
import { createLocatorHelper } from "../browser-scripts/locator/helper.ts"
import { compileMatcher, cssStr, extractRegexNeedle, normalizeText } from "../browser-scripts/locator/text.ts"
import { waitUntil } from "../browser-scripts/shared/waitUntil.ts"

describe("kurogo/browser-scripts", () => {
  it("compiles string and regex text matchers directly from TypeScript modules", () => {
    assert.strictEqual(normalizeText("  hello\n\tworld  "), "hello world")
    assert.strictEqual(cssStr("a\"b\\c\nd"), "\"a\\\"b\\\\c\\a d\"")
    assert.strictEqual(extractRegexNeedle("^Order\\s+#(\\d+)\\s+ready$", "i"), "order#ready")
    assert.isNull(extractRegexNeedle("foo|bar", ""))
    assert.isNull(extractRegexNeedle("foo", "v"))

    const sub = compileMatcher({ kind: "string", value: "Hello World" })
    assert.isTrue(sub.test("  SAY hello   world!  "))
    assert.isFalse(sub.test("goodbye"))

    const exact = compileMatcher({ kind: "string", value: "Hello World", exact: true })
    assert.isTrue(exact.test("  Hello\nWorld "))
    assert.isFalse(exact.test("hello world"))

    const sticky = compileMatcher({ kind: "regex", value: "abc", flags: "gy" })
    assert.isTrue(sticky.test("abc"))
    assert.isTrue(sticky.test("abc"))
  })

  it("waitUntil resolves immediately when ready and polls asynchronously until ready", async () => {
    assert.strictEqual(waitUntil(() => 42), 42)

    let attempts = 0
    const result = await waitUntil(
      () => {
        attempts += 1
        return attempts >= 3 ? "ready" : undefined
      },
      (v) => v !== undefined,
      500
    )
    assert.strictEqual(result, "ready")
    assert.isAtLeast(attempts, 3)
  })

  it("exposes typed helper operations from createLocatorHelper", () => {
    const helper = createLocatorHelper()
    assert.strictEqual(typeof helper.resolve, "function")
    assert.strictEqual(typeof helper.resolveSingle, "function")
    assert.strictEqual(typeof helper.call, "function")
    assert.strictEqual(typeof helper.run, "function")
  })

  it("supports FakeDate and deterministic timer ordering helpers", () => {
    let wall = 1_700_000_000_000
    const FakeDate = createFakeDate(Date, () => wall)
    assert.strictEqual(FakeDate.now(), wall)
    assert.strictEqual(new FakeDate().getTime(), wall)
    assert.isTrue(new FakeDate() instanceof Date)

    wall += 5_000
    assert.strictEqual(FakeDate.now(), 1_700_000_005_000)

    assert.strictEqual(normalizeDelay(-10), 0)
    assert.strictEqual(normalizeDelay(Number.NaN), 0)
    assert.strictEqual(normalizeDelay("25"), 25)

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
    assert.strictEqual(picked?.id, 2)
  })
})
