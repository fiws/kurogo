import { Context, Effect } from "effect"
import { Browser, type BrowserError, type Frame, Locator, type Page } from "kurogo"
import { Expect, type Play } from "kurogo/testing"
import { describe, expect, it } from "tstyche"
import { ApiToken } from "./fixtures.ts"

class CheckDep extends Context.Service<CheckDep, number>()("typetest/ExpectCheckDep") {}

declare const page: Page.Page
declare const frame: Frame.Frame

describe("kurogo/testing/Expect types", () => {
  it("types Expect.not across wrapped assertions, double negation, generic wrappers, invalid target rejections, and non-assertion rejections", () => {
    const btn = Locator.role("button", { name: "Save" })
    type BrowserAssert = Expect.Assertion<BrowserError.BrowserError, never>

    // Element assertions accept Page or Frame (FrameOps) with R = never (data-first & pipeable data-last)
    expect(Expect.visible(page, btn)).type.toBe<BrowserAssert>()
    expect(Expect.visible(frame, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.visible(btn))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.visible(btn))).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.visible(btn, { timeout: "1 second" }))).type.toBe<BrowserAssert>()
    expect(Expect.visible(btn)).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()
    expect(Expect.visible(btn)(page)).type.toBe<BrowserAssert>()
    expect(Expect.visible(btn)(frame)).type.toBe<BrowserAssert>()

    expect(Expect.text(page, btn, "Save")).type.toBe<BrowserAssert>()
    expect(Expect.text(frame, btn, "Save")).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.text(btn, "Save"))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.text(btn, "Save"))).type.toBe<BrowserAssert>()
    expect(Expect.text(btn, "Save")).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()

    // Curried data-last Expect.visible(loc) is a function, not an Assertion, and invalid targets are rejected
    expect(Expect.visible(btn)).type.not.toBeAssignableTo<BrowserAssert>()
    expect(Expect.visible(btn)).type.not.toBeCallableWith(btn)
    expect(Expect.visible(btn)).type.not.toBeCallableWith("not-a-target")
    expect(Expect.visible).type.not.toBeCallableWith("not-a-target", btn)
    expect(Expect.visible).type.not.toBeCallableWith(btn, btn)
    expect(Expect.visible).type.not.toBeCallableWith(page, "not-a-locator")
    expect(Expect.text).type.not.toBeCallableWith("not-a-target", btn, "hi")
    expect(Expect.text(btn, "hi")).type.not.toBeCallableWith(btn)
    expect(Expect.not).type.not.toBeCallableWith(Expect.visible(btn))

    // Wrapped with Effect.withSpan, Effect.tap, Effect.suspend, Browser.withDefaultTimeout
    const withSpan = Expect.visible(page, btn).pipe(Effect.withSpan("check-vis"))
    expect(Expect.not(withSpan)).type.toBe<BrowserAssert>()
    expect(withSpan.pipe(Expect.not())).type.toBe<BrowserAssert>()
    expect(withSpan.pipe(Expect.not({ interval: "25 millis" }))).type.toBe<BrowserAssert>()

    const withTap = Expect.visible(page, btn).pipe(
      Effect.tap(() => Effect.flatMap(ApiToken, (t) => t.length > 0 ? Effect.void : Effect.fail("bad-token" as const)))
    )
    expect(Expect.not(withTap)).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "bad-token", ApiToken>
    >()
    expect(withTap.pipe(Expect.not({ timeout: "500 millis" }))).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "bad-token", ApiToken>
    >()

    const withSuspend = Effect.suspend(() => Expect.visible(page, btn))
    expect(Expect.not(withSuspend)).type.toBe<BrowserAssert>()
    expect(withSuspend.pipe(Expect.not())).type.toBe<BrowserAssert>()

    const withTimeout = Expect.visible(page, btn).pipe(Browser.withDefaultTimeout("2 seconds"))
    expect(Expect.not(withTimeout)).type.toBe<BrowserAssert>()

    // Double negation
    expect(Expect.not(Expect.not(Expect.visible(page, btn)))).type.toBe<BrowserAssert>()
    expect(Expect.not(Expect.not(withSpan))).type.toBe<BrowserAssert>()

    // Generic assertion wrapper preserves exact Assertion<E, R>
    const negateGeneric = <E, R>(a: Expect.Assertion<E, R>): Expect.Assertion<E, R> => Expect.not(a)
    expect(negateGeneric(Expect.visible(page, btn))).type.toBe<BrowserAssert>()

    // Rejections: non-assertion effects lacking AssertionError in E or non-void A are rejected
    expect(Expect.not).type.not.toBeCallableWith(Effect.void)
    expect(Expect.not).type.not.toBeCallableWith(page.title)
    const nonVoidAssert: Effect.Effect<string, Expect.AssertionError> = Effect.succeed("x")
    expect(Expect.not).type.not.toBeCallableWith(nonVoidAssert)
  })

  it("types Expect.css, Expect.inViewport, Expect.editable, Expect.textContent, Expect.url, and Expect.title with R = never", () => {
    const input = Locator.css("input[name=email]")
    type BrowserAssert = Expect.Assertion<BrowserError.BrowserError, never>

    // Expect.css
    expect(Expect.css(page, input, "color", "rgb(0, 0, 0)")).type.toBe<BrowserAssert>()
    expect(Expect.css(frame, input, "color", /^rgb\(/, { timeout: "1 second" })).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.css(input, "display", "block"))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.css(input, "--accent", /^#/, { interval: "20 millis" }))).type.toBe<BrowserAssert>()
    expect(Expect.css(input, "color", "red")).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()
    expect(Expect.css).type.not.toBeCallableWith("not-a-frame", input, "color", "red")
    expect(Expect.css).type.not.toBeCallableWith(page, input, "color", 123)
    expect(Expect.css).type.not.toBeCallableWith(page, input, 123, "red")
    expect(Expect.css(input, "color", "red")).type.not.toBeCallableWith(input)

    // Expect.inViewport
    expect(Expect.inViewport(page, input)).type.toBe<BrowserAssert>()
    expect(Expect.inViewport(frame, input, { ratio: 0.5, timeout: "1 second" })).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.inViewport(input))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.inViewport(input, { ratio: 1 }))).type.toBe<BrowserAssert>()
    expect(Expect.inViewport(input)).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()
    expect(Expect.inViewport).type.not.toBeCallableWith("not-a-frame", input)
    expect(Expect.inViewport).type.not.toBeCallableWith(page, input, { ratio: "half" })
    expect(Expect.inViewport(input)).type.not.toBeCallableWith(input)

    // Expect.editable
    expect(Expect.editable(page, input)).type.toBe<BrowserAssert>()
    expect(Expect.editable(frame, input, { timeout: "1 second" })).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.editable(input))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.editable(input, { interval: "25 millis" }))).type.toBe<BrowserAssert>()
    expect(Expect.editable(input)).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()
    expect(Expect.editable).type.not.toBeCallableWith("not-a-frame", input)
    expect(Expect.editable(input)).type.not.toBeCallableWith(input)

    // Expect.textContent
    expect(Expect.textContent(page, input, "hidden")).type.toBe<BrowserAssert>()
    expect(Expect.textContent(frame, input, /hidden/i, { timeout: "1 second" })).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.textContent(input, "hidden"))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.textContent(input, /hidden/, { interval: "25 millis" }))).type.toBe<BrowserAssert>()
    expect(Expect.textContent(input, "hidden")).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()
    expect(Expect.textContent).type.not.toBeCallableWith("not-a-frame", input, "hidden")
    expect(Expect.textContent).type.not.toBeCallableWith(page, input, 42)
    expect(Expect.textContent(input, "hidden")).type.not.toBeCallableWith(input)

    // Expect.attribute boolean support & Expect.attributes
    expect(Expect.attribute(page, input, "disabled", true)).type.toBe<BrowserAssert>()
    expect(Expect.attribute(frame, input, "disabled", false)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.attribute(input, "disabled", true))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.attribute(input, "disabled", null))).type.toBe<BrowserAssert>()
    expect(Expect.attributes(page, input, { "data-state": "open", disabled: false, required: true, name: /email/ }))
      .type.toBe<BrowserAssert>()
    expect(
      frame.pipe(Expect.attributes(input, { "data-state": "open", "data-missing": null }, { timeout: "1 second" }))
    ).type.toBe<BrowserAssert>()
    expect(Expect.attributes).type.not.toBeCallableWith("not-a-frame", input, { "data-x": "1" })
    expect(Expect.attributes).type.not.toBeCallableWith(page, input, { "data-x": 123 })
    expect(Expect.attributes(input, { "data-x": "1" })).type.not.toBeCallableWith(input)

    // Expect.url and Expect.title accept Page or Frame (FrameOps) — both data-first and via page.pipe / frame.pipe
    expect(Expect.url(page, "/orders/42")).type.toBe<BrowserAssert>()
    expect(Expect.url(frame, /\/orders/)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.url("/orders/42"))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.url(/\/orders/))).type.toBe<BrowserAssert>()
    expect(Expect.url("/orders/42")(page)).type.toBe<BrowserAssert>()
    expect(Expect.url("/orders/42")).type.toBe<(target: Frame.FrameOps) => BrowserAssert>()
    expect(Expect.title(page, "Orders")).type.toBe<BrowserAssert>()
    expect(Expect.title(frame, /Orders/)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.title("Orders"))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.title(/Orders/))).type.toBe<BrowserAssert>()
    expect(Expect.title("Orders")(frame)).type.toBe<BrowserAssert>()
    expect(Expect.url).type.not.toBeCallableWith(input, "/orders/42")
    expect(Expect.title).type.not.toBeCallableWith(input, "Orders")
  })

  it("types Expect.all error/context aggregation, Play compatibility, and rejections", () => {
    const el = Locator.css(".card")

    // Empty Expect.all()
    expect(Expect.all()).type.toBe<Expect.Assertion<never, never>>()

    // Combines locator, page, frame, and custom R and E accurately without leaking Page or Frame
    const customPoll = Expect.poll(
      Effect.flatMap(ApiToken, (t) => t.length > 0 ? Effect.succeed(1) : Effect.fail("no-token" as const)),
      (n) => n === 1
    )
    const combined = Expect.all(
      Expect.visible(page, el),
      Expect.css(page, el, "display", "flex"),
      Expect.url(page, "/cards"),
      Expect.title(frame, "Cards"),
      Expect.editable(frame, el).pipe(Effect.withSpan("editable-check")),
      customPoll
    )
    expect(combined).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "no-token", ApiToken>
    >()

    // Composes cleanly with Expect.not and Play.run
    expect(Expect.not(combined)).type.toBe<
      Expect.Assertion<BrowserError.BrowserError | "no-token", ApiToken>
    >()
    const checkPlayRun = (play: Play.Play) => {
      expect(play.run(combined)).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()
      expect(play.expect.all(combined, play.expect(el).toBeVisible())).type.toBe<
        Effect.Effect<void, Play.PlayError, ApiToken>
      >()
    }
    void checkPlayRun

    // Rejections: non-void effects, curried assertions, and non-effects rejected
    expect(Expect.all).type.not.toBeCallableWith(page.title)
    expect(Expect.all).type.not.toBeCallableWith(el)
    expect(Expect.all).type.not.toBeCallableWith(Expect.visible(el))
  })

  it("types Expect.poll for sync, effectful, union callbacks, BrowserError propagation, and Promise rejections", () => {
    const query: Effect.Effect<number, "query-err", ApiToken> = Effect.succeed(1)
    const btn = Locator.role("button", { name: "Save" })
    const flag = true as boolean

    // Sync boolean & void (data-first & data-last) preserve exact E and R without pollution
    expect(Expect.poll(query, (n) => {
      expect(n).type.toBe<number>()
      return n > 0
    })).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(query.pipe(Expect.poll((n) => {
      expect(n).type.toBe<number>()
      return n === 1
    }))).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(Expect.poll(query, (n) => {
      void n
    })).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(query.pipe(Expect.poll(() => undefined))).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(Expect.poll(query, () => {
      throw new Error("boom")
    })).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(Expect.poll(query, Boolean)).type.toBe<Expect.Assertion<"query-err", ApiToken>>()

    // Effectful boolean & void propagate RCheck and keep non-BrowserError failures out of E
    expect(
      Expect.poll(query, (n) => Effect.map(CheckDep, (min) => n >= min))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      query.pipe(Expect.poll((n) =>
        Effect.gen(function*() {
          const min = yield* CheckDep
          if (n < min) return yield* Effect.fail("too-small" as const)
        })
      ))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      Expect.poll(query, () => Effect.fail("always-retry" as const))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    expect(
      query.pipe(
        Expect.poll(
          Effect.fnUntraced(function*(n) {
            expect(n).type.toBe<number>()
            const min = yield* CheckDep
            return n >= min
          })
        )
      )
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()

    // Standalone unpiped data-last Expect.poll preserves types
    const unpiped = Expect.poll((n: number) => Effect.map(CheckDep, (min) => n >= min))
    expect(query.pipe(unpiped)).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()

    // Effectful BrowserError propagates in E with R = never for page/locator checks
    expect(
      Expect.poll(query, (n) => page.title.pipe(Effect.map((t) => t.length === n)))
    ).type.toBe<Expect.Assertion<"query-err" | BrowserError.BrowserError, ApiToken>>()
    expect(
      Expect.poll(page.title, () => Expect.visible(page, btn, { timeout: "0 millis" }))
    ).type.toBe<Expect.Assertion<BrowserError.BrowserError, never>>()

    // Conditional sync | Effect union callbacks and union of Effects
    expect(
      Expect.poll(query, (n) => n === 0 ? true : Effect.map(CheckDep, (min) => n >= min))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      query.pipe(
        Expect.poll((n) => {
          if (n === 0) return
          return Effect.asVoid(CheckDep)
        })
      )
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()
    expect(
      Expect.poll(query, (n) =>
        flag
          ? Effect.map(CheckDep, (min) => n >= min)
          : Expect.visible(page, btn, { timeout: "0 millis" }))
    ).type.toBe<Expect.Assertion<"query-err" | BrowserError.BrowserError, ApiToken | CheckDep>>()

    // Composes with Expect.not
    expect(
      Expect.not(Expect.poll(query, (n) => Effect.map(CheckDep, (min) => n >= min)))
    ).type.toBe<Expect.Assertion<"query-err", ApiToken | CheckDep>>()

    // Generic wrappers remain clean
    const wrapBool = <A, E, R>(eff: Effect.Effect<A, E, R>, pred: (a: A) => boolean) => Expect.poll(eff, pred)
    expect(wrapBool(query, (n) => n > 0)).type.toBe<Expect.Assertion<"query-err", ApiToken>>()
    const wrapVoid = <A, E, R>(eff: Effect.Effect<A, E, R>, check: (a: A) => boolean | void) => Expect.poll(eff, check)
    expect(wrapVoid(query, () => {})).type.toBe<Expect.Assertion<"query-err", ApiToken>>()

    // Rejections: Promise / async / PromiseLike (direct, union, and inside Effect) and invalid returns
    const promiseLike: PromiseLike<boolean> = Promise.resolve(true)
    expect(Expect.poll).type.not.toBeCallableWith(query, async (n: number) => n > 0)
    expect(Expect.poll).type.not.toBeCallableWith(query, async () => {})
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Promise.resolve(true))
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Promise.resolve())
    expect(Expect.poll).type.not.toBeCallableWith(query, () => promiseLike)
    expect(Expect.poll).type.not.toBeCallableWith(query, () => flag ? true : Promise.resolve(false))
    // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed(Promise.resolve(true)))
    // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed(Promise.resolve()))
    expect(Expect.poll).type.not.toBeCallableWith(
      query,
      // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
      () => ({ then: (resolve: (v: boolean) => void) => resolve(true) })
    )
    expect(Expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed("not-bool"))
    expect(Expect.poll).type.not.toBeCallableWith(query, () => page.title)
    expect(Expect.poll).type.not.toBeCallableWith(query, () => 123)
    expect(Expect.poll).type.not.toBeCallableWith(query, () => "str")
    // Data-last rejections
    expect(Expect.poll).type.not.toBeCallableWith(async (n: number) => n > 0)
    expect(Expect.poll).type.not.toBeCallableWith(() => Promise.resolve())
    // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
    expect(Expect.poll).type.not.toBeCallableWith(() => Effect.succeed(Promise.resolve(true)))
    expect(Expect.poll).type.not.toBeCallableWith(() => page.title)

    // play.expect.poll preserves custom services without leaking Page/Frame and rejects Promises
    const checkPlayPoll = (play: Play.Play) => {
      expect(play.expect.poll(query, (n) => {
        expect(n).type.toBe<number>()
        return n > 0
      })).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      expect(
        play.expect.poll(query, (n) => {
          void n
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      expect(
        play.expect.poll(Effect.succeed("ok"), (expected) =>
          Effect.gen(function*() {
            const title = yield* play.page.title
            const count = yield* play.frame.count(btn)
            return title === expected && count > 0
          }))
      ).type.toBe<Effect.Effect<void, Play.PlayError>>()

      expect(
        play.expect.poll(query, (n) =>
          Effect.gen(function*() {
            yield* play.page.title
            yield* play.frame.count(btn)
            const min = yield* CheckDep
            if (n < min) return yield* Effect.fail("too-small" as const)
          }))
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken | CheckDep>>()

      expect(
        play.expect.poll(Effect.succeed(1), (n) =>
          flag
            ? n > 0
            : Effect.all([play.page.title, CheckDep]).pipe(Effect.map(([t, min]) => t.length >= min)))
      ).type.toBe<Effect.Effect<void, Play.PlayError, CheckDep>>()

      expect(
        play.expect.poll(
          Effect.succeed(1),
          Effect.fnUntraced(function*(n) {
            yield* play.frame.count(btn)
            const min = yield* CheckDep
            return n >= min
          })
        )
      ).type.toBe<Effect.Effect<void, Play.PlayError, CheckDep>>()

      expect(play.expect.poll).type.not.toBeCallableWith(query, async (n: number) => n > 0)
      expect(play.expect.poll).type.not.toBeCallableWith(query, async () => {})
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Promise.resolve(true))
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => promiseLike)
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => flag ? true : Promise.resolve(false))
      // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing type-level Promise rejection
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed(Promise.resolve(true)))
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => Effect.succeed("not-bool"))
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => play.page.title)
      expect(play.expect.poll).type.not.toBeCallableWith(query, () => 123)
    }
    void checkPlayPoll
  })
})
