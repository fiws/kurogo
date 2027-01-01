import { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserError, Locator } from "kurogo"
import { Expect, Fixture, Play, Spec } from "kurogo/testing"
import { createLocatorHelper } from "../browser-scripts/locator/helper.ts"
import {
  expectAssertionError,
  expectBrowserReason,
  makeCdpFrameTree,
  makeCdpNavigationHandler,
  makeMockBrowser,
  okNum,
  okObj,
  okStr,
  probeBody
} from "./fixtures.ts"

const makeFakeEditableEl = (opts: {
  readonly tagName: string
  readonly type?: string | undefined
  readonly disabled?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly isContentEditable?: boolean | undefined
  readonly matchesDisabled?: boolean | undefined
  readonly omitMatches?: boolean | undefined
  readonly attrs?: Record<string, string> | undefined
}) => ({
  tagName: opts.tagName,
  ...(opts.type !== undefined ? { type: opts.type } : {}),
  disabled: opts.disabled ?? false,
  readOnly: opts.readOnly ?? false,
  isContentEditable: opts.isContentEditable ?? false,
  getAttribute: (name: string) => opts.attrs?.[name] ?? null,
  ...(opts.omitMatches
    ? {}
    : { matches: (sel: string) => sel === ":disabled" && (opts.matchesDisabled ?? false) })
})

const trackUnhandledRejections = (expectedMessages: ReadonlySet<string>) =>
  Effect.suspend(() => {
    const unhandled: Array<unknown> = []
    return Effect.acquireRelease(
      Effect.sync(() => {
        const onUnhandled = (reason: unknown) => {
          if (reason instanceof Error && expectedMessages.has(reason.message)) {
            unhandled.push(reason)
          }
        }
        process.on("unhandledRejection", onUnhandled)
        return onUnhandled
      }),
      (onUnhandled) =>
        Effect.sync(() => {
          process.off("unhandledRejection", onUnhandled)
        })
    ).pipe(Effect.as(unhandled))
  })

const locatorHelper = createLocatorHelper()

/**
 * Extracts and executes the callback passed to `Locator.evaluateAll` inside a
 * CDP `Runtime.callFunctionOn` declaration against fake DOM elements, allowing
 * browser-side probe logic to be unit-tested deterministically.
 */
const runEvaluateAllProbe = (
  decl: string,
  elements: ReadonlyArray<unknown>,
  extraArgs: ReadonlyArray<unknown>
): unknown => {
  const marker = "return ("
  const start = decl.lastIndexOf(marker)
  const suffix = ")(els, ...extra);"
  const end = decl.lastIndexOf(suffix)
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Unexpected evaluateAll declaration: ${decl}`)
  }
  const fnSource = decl.slice(start + marker.length, end)
  const fn = new Function("__h", `return (${fnSource})`)(locatorHelper) as (
    els: ReadonlyArray<unknown>,
    ...args: ReadonlyArray<unknown>
  ) => unknown
  return fn(elements, ...extraArgs)
}

export default Spec.suite("kurogo/testing/Expect", [
  Spec.suite("Expect.not via Context.Reference", [
    Spec.test("preserves fast probe negation through Effect.withSpan, Effect.tap, Effect.suspend, and nested wrappers", () =>
      Effect.gen(function*() {
        let hiddenCalls = 0
        let spinnerCalls = 0
        let alwaysCalls = 0
        let pollCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".hidden-now") {
              hiddenCalls++
              return okObj({ count: 1, anyVisible: false })
            }
            if (selector === ".spinner") {
              spinnerCalls++
              return okObj({ count: 1, anyVisible: spinnerCalls === 1 })
            }
            if (selector === ".always-vis") {
              alwaysCalls++
              return okObj({ count: 1, anyVisible: true })
            }
            return okObj({ count: 1, anyVisible: true })
          }
          if (body.includes("__h.isDisabled(els[0])")) {
            if (selector === ".missing") return okObj({ status: "none" })
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            return okObj({ status: "ok", value: false })
          }
          if (body.includes("getPropertyValue")) {
            if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
            return okObj({ status: "ok", value: "rgb(0, 0, 0)" })
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // 1. Effect.withSpan: passes immediately at t=0 in 1 call even with inner 5s timeout (no slow fallback!)
            yield* Expect.visible(page, Locator.css(".hidden-now"), { timeout: "5 seconds" }).pipe(
              Effect.withSpan("check-hidden"),
              Expect.not()
            )
            Assert.strictEquals(hiddenCalls, 1)

            // 2. Effect.suspend: passes immediately at t=0 in 1 call without waiting out inner 5s timeout
            yield* Expect.not(
              Effect.suspend(() => Expect.visible(page, Locator.css(".hidden-now"), { timeout: "5 seconds" }))
            )
            Assert.strictEquals(hiddenCalls, 2)

            // 3. Effect.tap + Effect.withSpan: polls until hidden, runs tap ONCE on success,
            //    and does NOT accidentally negate an assertion inside tap!
            let tapRuns = 0
            const tappedWrapped = Expect.visible(page, Locator.css(".spinner"), { timeout: "5 seconds" }).pipe(
              Effect.withSpan("wait-spinner"),
              Effect.tap(() =>
                Effect.sync(() => {
                  tapRuns++
                }).pipe(
                  Effect.andThen(Expect.visible(page, Locator.css(".always-vis"), { timeout: "0 millis" }))
                )
              )
            )
            const spinFiber = yield* Expect.not(tappedWrapped).pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(spinFiber)
            Assert.strictEquals(spinnerCalls, 2)
            Assert.strictEquals(tapRuns, 1)
            Assert.strictEquals(alwaysCalls, 1)

            // 4. Failure through wrappers: tap does NOT run, inner timeout preserved, AssertionError clearly negated
            let failTapRuns = 0
            const failWrapped = Expect.visible(
              page,
              Locator.css(".always-vis").pipe(Locator.describe("Sticky Banner")),
              { timeout: "100 millis" }
            ).pipe(
              Effect.withSpan("banner-check"),
              Effect.tap(() =>
                Effect.sync(() => {
                  failTapRuns++
                })
              )
            )
            const failFiber = yield* Expect.not(failWrapped).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("110 millis")
            const failErr = expectAssertionError(yield* Fiber.join(failFiber))
            Assert.strictEquals(failTapRuns, 0)
            Assert.strictEquals(failErr.assertion, "Expect.not(Expect.visible)")
            Assert.strictEquals(failErr.expected, "element not to be visible")
            Assert.strictEquals(failErr.actual, "visible")
            Assert.strictEquals(failErr.selector, ".always-vis")
            Assert.strictEquals(failErr.description, "Sticky Banner")
            Assert.strictEquals(failErr.duration, "100ms")

            // 5. Outer Expect.not options override inner options & inner Browser.withDefaultTimeout
            const overrideWrapped = Expect.visible(page, Locator.css(".always-vis")).pipe(
              Browser.withDefaultTimeout("5 seconds"),
              Effect.withSpan("override-test")
            )
            const overrideFiber = yield* Expect.not(overrideWrapped, { timeout: "60 millis" }).pipe(
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("70 millis")
            const overrideErr = expectAssertionError(yield* Fiber.join(overrideFiber))
            Assert.strictEquals(overrideErr.assertion, "Expect.not(Expect.visible)")
            Assert.strictEquals(overrideErr.duration, "60ms")

            // 6. Inner Browser.withDefaultTimeout honored when outer Expect.not omits timeout
            const ambientWrapped = Expect.visible(page, Locator.css(".always-vis")).pipe(
              Browser.withDefaultTimeout("80 millis"),
              Effect.withSpan("ambient-inner")
            )
            const ambientFiber = yield* Expect.not(ambientWrapped).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("90 millis")
            const ambientErr = expectAssertionError(yield* Fiber.join(ambientFiber))
            Assert.strictEquals(ambientErr.duration, "80ms")

            // 7. Strict 0 / >1 Unavailable errors still fail under Expect.not through wrappers
            const missingErr = expectAssertionError(
              yield* Expect.not(
                Expect.enabled(page, Locator.css(".missing"), { timeout: "0 millis" }).pipe(
                  Effect.withSpan("strict-0")
                )
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(missingErr.assertion, "Expect.not(Expect.enabled)")
            Assert.strictEquals(missingErr.expected, "element not to be enabled")
            Assert.includes(missingErr.actual ?? "", "0 matching elements")

            const dupErr = expectAssertionError(
              yield* Expect.not(
                Expect.css(page, Locator.css(".duplicate"), "color", "rgb(0, 0, 0)", {
                  timeout: "0 millis"
                }).pipe(Effect.tap(() => Effect.void))
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(dupErr.assertion, "Expect.not(Expect.css)")
            Assert.includes(dupErr.actual ?? "", "strict mode violation")

            // 8. Reusability: executing the same negated assertion twice works cleanly
            const reusable = Expect.not(
              Expect.visible(page, Locator.css(".hidden-now"), { timeout: "5 seconds" })
            )
            yield* reusable
            yield* reusable
            Assert.strictEquals(hiddenCalls, 4)

            // 9. Expect.poll wrapped in Effect.withSpan uses fast probe negation
            const negatedPoll = Expect.poll(
              Effect.sync(() => {
                pollCalls++
                return pollCalls
              }),
              (n) => n === 1,
              { timeout: "5 seconds" }
            ).pipe(Effect.withSpan("poll-span"), Expect.not())
            const pollFiber = yield* negatedPoll.pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(pollFiber)
            Assert.strictEquals(pollCalls, 2)

            // 10. Play transcript labels negated Expect assertions cleanly
            const playErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make(page)
                return yield* play.expect(Locator.css(".always-vis")).not.toBeVisible({ timeout: "0 millis" })
              })
            ).pipe(Effect.flip)
            Assert.isTrue(Play.isPlayError(playErr))
            Assert.strictEquals(playErr.stepLabel, "Expect.not(Expect.visible \".always-vis\")")
            Assert.includes(playErr.message, "Expect.not(Expect.visible)")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("handles double/triple negation and non-probe fallback edge cases", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".hidden") return okObj({ count: 1, anyVisible: false })
            return okObj({ count: 1, anyVisible: true })
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Double negation restores positive semantics even across Effect.withSpan wrappers
            yield* Expect.not(
              Expect.not(
                Expect.visible(page, Locator.css(".vis"), { timeout: "5 seconds" }).pipe(
                  Effect.withSpan("inner")
                )
              ).pipe(Effect.withSpan("outer"))
            )

            // Double negation fails with positive AssertionError message and respects outer timeout override
            const dblFailFiber = yield* Expect.not(
              Expect.not(
                Expect.visible(page, Locator.css(".hidden"), { timeout: "5 seconds" }).pipe(
                  Effect.withSpan("inner")
                ),
                { timeout: "2 seconds" }
              ),
              { timeout: "75 millis" }
            ).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("80 millis")
            const dblFailErr = expectAssertionError(yield* Fiber.join(dblFailFiber))
            Assert.strictEquals(dblFailErr.assertion, "Expect.visible")
            Assert.strictEquals(dblFailErr.expected, "element to be visible")
            Assert.strictEquals(dblFailErr.duration, "75ms")

            // Triple negation restores negated semantics
            yield* Expect.not(
              Expect.not(Expect.not(Expect.visible(page, Locator.css(".hidden"), { timeout: "5 seconds" })))
            )
            const tripleFailErr = expectAssertionError(
              yield* Expect.not(
                Expect.not(Expect.not(Expect.visible(page, Locator.css(".vis"), { timeout: "0 millis" })))
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(tripleFailErr.assertion, "Expect.not(Expect.visible)")
            Assert.strictEquals(tripleFailErr.expected, "element not to be visible")

            // Non-probe fallback: retries until AssertionError occurs
            let customAttempts = 0
            const customEventuallyFails: Effect.Effect<void, Expect.AssertionError> = Effect.suspend(() => {
              customAttempts++
              return customAttempts < 3
                ? Effect.void
                : Effect.fail(new Expect.AssertionError({ assertion: "custom", expected: "x", actual: "y" }))
            })
            const customFiber = yield* Expect.not(customEventuallyFails, {
              timeout: "500 millis",
              interval: "50 millis"
            }).pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(customFiber)
            Assert.strictEquals(customAttempts, 3)

            // Non-probe fallback: times out cleanly when inner always succeeds
            const customAlwaysPass: Effect.Effect<void, Expect.AssertionError> = Effect.void
            const customTimeoutFiber = yield* Expect.not(customAlwaysPass, {
              timeout: "100 millis",
              interval: "50 millis"
            }).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("110 millis")
            const customTimeoutErr = expectAssertionError(yield* Fiber.join(customTimeoutFiber))
            Assert.strictEquals(customTimeoutErr.assertion, "Expect.not")
            Assert.strictEquals(customTimeoutErr.expected, "assertion not to succeed")
            Assert.strictEquals(customTimeoutErr.actual, "assertion succeeded")
            Assert.strictEquals(customTimeoutErr.duration, "100ms")

            // Non-probe fallback: hanging inner effect still respects timeout
            const customHanging: Effect.Effect<void, Expect.AssertionError> = Effect.never
            const hangFiber = yield* Expect.not(customHanging, { timeout: "60 millis" }).pipe(
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("70 millis")
            const hangErr = expectAssertionError(yield* Fiber.join(hangFiber))
            Assert.strictEquals(hangErr.assertion, "Expect.not")
            Assert.strictEquals(hangErr.duration, "60ms")

            // Non-probe fallback: non-AssertionError propagates immediately without waiting or inverting
            const customFatal: Effect.Effect<void, Expect.AssertionError | "fatal-err"> = Effect.fail(
              "fatal-err" as const
            )
            const fatalResult = yield* Expect.not(customFatal, { timeout: "5 seconds" }).pipe(Effect.flip)
            Assert.strictEquals(fatalResult, "fatal-err")

            // Non-probe fallback: defects are never inverted or swallowed
            const customDefect: Effect.Effect<void, Expect.AssertionError> = Effect.die("unexpected-bug")
            const defectExit = yield* Effect.exit(Expect.not(customDefect, { timeout: "1 second" }))
            Assert.isTrue(Exit.isFailure(defectExit))
            if (Exit.isFailure(defectExit)) {
              Assert.isTrue(Cause.hasDies(defectExit.cause))
            }

            // Double negation on non-probe assertions (including hanging inner timeout)
            yield* Expect.not(Expect.not(customAlwaysPass))
            const customAlwaysFail: Effect.Effect<void, Expect.AssertionError> = Effect.fail(
              new Expect.AssertionError({ assertion: "custom.check", expected: "truthy", actual: "falsy" })
            )
            const dblCustomErr = expectAssertionError(
              yield* Expect.not(Expect.not(customAlwaysFail, { timeout: "0 millis" })).pipe(Effect.flip)
            )
            Assert.strictEquals(dblCustomErr.assertion, "custom.check")
            Assert.strictEquals(dblCustomErr.expected, "truthy")
            Assert.strictEquals(dblCustomErr.actual, "falsy")

            // Regression (b): double negation of hanging non-probe must fail on inner guard timeout, not invert to pass
            const dblHangFiber = yield* Expect.not(
              Expect.not(customHanging, { timeout: "60 millis" })
            ).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("70 millis")
            const dblHangErr = expectAssertionError(yield* Fiber.join(dblHangFiber))
            Assert.strictEquals(dblHangErr.assertion, "Expect.not")
            Assert.strictEquals(dblHangErr.expected, "assertion to succeed")
            Assert.strictEquals(dblHangErr.duration, "60ms")

            // Regression (a): Expect.not inside Effect.tap after an already-claimed outer Expect.not stays negated
            yield* Expect.not(
              Expect.visible(page, Locator.css(".hidden"), { timeout: "5 seconds" }).pipe(
                Effect.tap(() => Expect.not(Expect.visible(page, Locator.css(".hidden"), { timeout: "5 seconds" })))
              )
            )
            const tapInnerNegFail = expectAssertionError(
              yield* Expect.not(
                Expect.visible(page, Locator.css(".hidden"), { timeout: "5 seconds" }).pipe(
                  Effect.tap(() => Expect.not(Expect.visible(page, Locator.css(".vis"), { timeout: "0 millis" })))
                )
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(tapInnerNegFail.assertion, "Expect.not(Expect.visible)")
            Assert.strictEquals(tapInnerNegFail.expected, "element not to be visible")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock()))
  ]),
  Spec.suite("Expect.url with BrowserContext baseUrl", [
    Spec.test("resolves relative string URLs against baseUrl while preserving absolute URLs, RegExp, predicates, and contexts without baseUrl", () =>
      Effect.gen(function*() {
        let currentUrl = "about:blank"

        const mock = yield* makeMockBrowser(
          makeCdpNavigationHandler({
            onNavigate: (url) => {
              currentUrl = url
            },
            extra: (cmd) => {
              if (cmd.method === "Runtime.callFunctionOn") {
                const decl = String(cmd.params?.functionDeclaration ?? "")
                if (decl.includes("window.location.href")) {
                  return okStr(currentUrl)
                }
              }
              return undefined
            }
          })
        )

        // 1. browser.newPage({ baseUrl }) with subpath base URL
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage({ baseUrl: "https://app.test/app/" })

            yield* page.goto("/orders/42?tab=items")
            yield* Expect.url(page, "/orders/42?tab=items")
            yield* page.pipe(Expect.url("/orders/42?tab=items"))
            yield* page.mainFrame.pipe(Expect.url(/\/orders\/42/))
            yield* Expect.url(page, "https://app.test/orders/42?tab=items")
            yield* Expect.url(page, /\/orders\/42/)
            yield* Expect.url(page, (u) => u.pathname === "/orders/42" && u.searchParams.get("tab") === "items")

            // Negated relative URL passes immediately when URL differs, fails with resolved URL when matching
            yield* Expect.not(Expect.url(page, "/login", { timeout: "5 seconds" }))
            const negMatchErr = expectAssertionError(
              yield* Expect.not(Expect.url(page, "/orders/42?tab=items", { timeout: "0 millis" })).pipe(Effect.flip)
            )
            Assert.strictEquals(negMatchErr.assertion, "Expect.not(Expect.url)")
            Assert.strictEquals(negMatchErr.expected, "URL not matching \"https://app.test/orders/42?tab=items\"")

            // Mismatch reports resolved URL in Expected
            const mismatchErr = expectAssertionError(
              yield* Expect.url(page, "/login", { timeout: "0 millis" }).pipe(Effect.flip)
            )
            Assert.strictEquals(mismatchErr.expected, "URL matching \"https://app.test/login\"")
            Assert.strictEquals(mismatchErr.actual, "\"https://app.test/orders/42?tab=items\"")

            // Dot-relative and bare-relative paths resolve against baseUrl directory
            yield* page.goto("rules/new")
            yield* Expect.url(page, "./rules/new")
            yield* Expect.url(page, "rules/new")
            yield* Expect.url(page, "/app/rules/new")

            yield* page.goto("../login")
            yield* Expect.url(page, "../login")
            yield* Expect.url(page, "/login")

            // Absolute URLs on different origins and special schemes are preserved verbatim
            yield* page.goto("https://other.example.com/status")
            yield* Expect.url(page, "https://other.example.com/status")
            yield* page.goto("about:blank")
            yield* Expect.url(page, "about:blank")

            // Works seamlessly with Play.make(page, { url })
            yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make(page, { url: "/checkout" })
                yield* play.expect.url("/checkout")
              })
            )
          })
        ).pipe(Effect.provide(mock.layer))

        // 2. Browser.withDefaultContext({ baseUrl }) propagates baseUrl into new contexts/pages
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext()
            const page = yield* ctx.newPage
            yield* page.goto("/dashboard")
            yield* Expect.url(page, "/dashboard")
          })
        ).pipe(
          Effect.provide(mock.layer.pipe(Browser.withDefaultContext({ baseUrl: "https://default.test" })))
        )

        // 3. Context without baseUrl keeps relative string un-resolved
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            yield* page.goto("https://app.test/orders")
            yield* Expect.url(page, "https://app.test/orders")
            const noBaseErr = expectAssertionError(
              yield* Expect.url(page, "/orders", { timeout: "0 millis" }).pipe(Effect.flip)
            )
            Assert.strictEquals(noBaseErr.expected, "URL matching \"/orders\"")
            Assert.strictEquals(noBaseErr.actual, "\"https://app.test/orders\"")
          })
        ).pipe(Effect.provide(mock.layer))
      }))
  ]),
  Spec.suite("Web-first assertions (css, inViewport, editable, textContent, all)", [
    Spec.test("covers Expect.css (dual, polling, RegExp, custom properties, strictness, Expect.not)", () =>
      Effect.gen(function*() {
        let colorCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("getPropertyValue")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = (args[0]?.value as { selector?: string } | undefined)?.selector
          const propName = String(args[1]?.value ?? "")

          if (selector === ".missing") {
            return okObj(runEvaluateAllProbe(decl, [], [propName]))
          }
          if (selector === ".duplicate") {
            return okObj(runEvaluateAllProbe(decl, [{}, {}], [propName]))
          }

          const computed: Record<string, string> = {
            color: selector === ".animating" && ++colorCalls < 2 ? "rgb(128, 128, 128)" : "rgb(255, 0, 0)",
            "background-color": "rgba(0, 0, 0, 0)",
            "--theme-accent": "  #00ff00  "
          }
          const fakeEl = {
            ownerDocument: {
              defaultView: {
                getComputedStyle: () => ({
                  getPropertyValue: (p: string) => computed[p] ?? ""
                })
              }
            }
          }
          return okObj(runEvaluateAllProbe(decl, [fakeEl], [propName]))
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Polling until CSS color updates + data-first
            const animFiber = yield* Expect.css(page, Locator.css(".animating"), "color", "rgb(255, 0, 0)")
              .pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(animFiber)
            Assert.strictEquals(colorCalls, 2)

            // Data-last + RegExp with /g flag preserving lastIndex
            const re = /rgb\(\d+,\s*0,\s*0\)/g
            re.lastIndex = 4
            yield* page.pipe(Expect.css(Locator.css(".box"), "color", re))
            Assert.strictEquals(re.lastIndex, 4)

            // Custom CSS property trims whitespace
            yield* page.pipe(Expect.css(Locator.css(".box"), "--theme-accent", "#00ff00"))

            // Mismatch error formatting
            const err = expectAssertionError(
              yield* Expect.css(
                page,
                Locator.css(".box").pipe(Locator.describe("Alert")),
                "color",
                "rgb(0, 0, 255)",
                { timeout: "0 millis" }
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(err.assertion, "Expect.css")
            Assert.strictEquals(err.expected, "CSS property \"color\" to be \"rgb(0, 0, 255)\"")
            Assert.strictEquals(err.actual, "\"rgb(255, 0, 0)\"")
            Assert.includes(err.message, "Expect.css [Alert] (\".box\")")

            // Expect.not fast negation
            yield* Expect.not(
              Expect.css(page, Locator.css(".box"), "color", "rgb(0, 0, 255)", { timeout: "5 seconds" })
            )

            // Strictness (0 and >1) fails even under Expect.not
            const zeroErr = expectAssertionError(
              yield* Expect.not(
                Expect.css(page, Locator.css(".missing"), "color", "red", { timeout: "0 millis" })
              ).pipe(Effect.flip)
            )
            Assert.includes(zeroErr.actual ?? "", "0 matching elements")

            const dupErr = expectAssertionError(
              yield* Expect.css(page, Locator.css(".duplicate"), "color", "red", { timeout: "0 millis" }).pipe(
                Effect.flip
              )
            )
            Assert.includes(dupErr.actual ?? "", "strict mode violation")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("covers Expect.inViewport (dual, polling, geometry/visibility branches, ratio, strictness, Expect.not)", () =>
      Effect.gen(function*() {
        let scrollCalls = 0

        const makeFakeEl = (opts: {
          readonly isConnected?: boolean
          readonly display?: string
          readonly visibility?: string
          readonly rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }
          readonly vw?: number
          readonly vh?: number
        }) => ({
          isConnected: opts.isConnected ?? true,
          getBoundingClientRect: () => opts.rect,
          ownerDocument: {
            documentElement: { clientWidth: opts.vw ?? 1000, clientHeight: opts.vh ?? 800 },
            defaultView: {
              innerWidth: opts.vw ?? 1000,
              innerHeight: opts.vh ?? 800,
              getComputedStyle: () => ({
                display: opts.display ?? "block",
                visibility: opts.visibility ?? "visible"
              })
            }
          }
        })

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("viewportWidth")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = (args[0]?.value as { selector?: string } | undefined)?.selector
          const minRatio = args[1]?.value ?? null

          if (selector === ".missing") return okObj(runEvaluateAllProbe(decl, [], [minRatio]))
          if (selector === ".duplicate") return okObj(runEvaluateAllProbe(decl, [{}, {}], [minRatio]))

          let el: unknown
          if (selector === ".scrolling") {
            scrollCalls++
            el = makeFakeEl({
              rect: scrollCalls < 2
                ? { left: 0, top: 900, right: 200, bottom: 1000, width: 200, height: 100 }
                : { left: 0, top: 100, right: 200, bottom: 200, width: 200, height: 100 }
            })
          } else if (selector === ".partial") {
            // 100x100 box, half inside viewport (top=750..850 in 800px viewport -> ratio 0.5)
            el = makeFakeEl({
              rect: { left: 10, top: 750, right: 110, bottom: 850, width: 100, height: 100 }
            })
          } else if (selector === ".edge-touching") {
            // Touches left edge at x=0 with zero overlap area
            el = makeFakeEl({
              rect: { left: -100, top: 10, right: 0, bottom: 110, width: 100, height: 100 }
            })
          } else if (selector === ".zero-size") {
            el = makeFakeEl({
              rect: { left: 10, top: 10, right: 10, bottom: 110, width: 0, height: 100 }
            })
          } else if (selector === ".display-none") {
            el = makeFakeEl({
              display: "none",
              rect: { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 }
            })
          } else if (selector === ".disconnected") {
            el = makeFakeEl({
              isConnected: false,
              rect: { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 }
            })
          } else {
            el = makeFakeEl({
              rect: { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 }
            })
          }

          return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Polling outside -> inside viewport
            const scrollFiber = yield* page.pipe(
              Expect.inViewport(Locator.css(".scrolling")),
              Effect.forkChild
            )
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(scrollFiber)
            Assert.strictEquals(scrollCalls, 2)

            // Data-last & data-first
            yield* page.pipe(Expect.inViewport(Locator.css(".hero")))
            yield* Expect.inViewport(page, Locator.css(".hero"))

            // Partial overlap: passes default and ratio: 0.5, fails ratio: 0.75
            yield* Expect.inViewport(page, Locator.css(".partial"))
            yield* page.pipe(Expect.inViewport(Locator.css(".partial"), { ratio: 0.5 }))
            const ratioErr = expectAssertionError(
              yield* Expect.inViewport(page, Locator.css(".partial"), {
                ratio: 0.75,
                timeout: "0 millis"
              }).pipe(Effect.flip)
            )
            Assert.strictEquals(ratioErr.assertion, "Expect.inViewport")
            Assert.strictEquals(ratioErr.expected, "element to be in viewport (ratio >= 0.75)")
            Assert.strictEquals(ratioErr.actual, "outside viewport")

            // Edge-touching, zero-size, display:none, disconnected are all outside viewport
            for (const sel of [".edge-touching", ".zero-size", ".display-none", ".disconnected"]) {
              const err = expectAssertionError(
                yield* Expect.inViewport(page, Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(err.actual, "outside viewport")
              yield* Expect.not(Expect.inViewport(page, Locator.css(sel), { timeout: "5 seconds" }))
            }

            // Strictness (0 and >1) fails even under Expect.not
            const zeroErr = expectAssertionError(
              yield* Expect.not(
                Expect.inViewport(page, Locator.css(".missing"), { timeout: "0 millis" })
              ).pipe(Effect.flip)
            )
            Assert.includes(zeroErr.actual ?? "", "0 matching elements")

            const dupErr = expectAssertionError(
              yield* Expect.inViewport(page, Locator.css(".duplicate"), { timeout: "0 millis" }).pipe(
                Effect.flip
              )
            )
            Assert.includes(dupErr.actual ?? "", "strict mode violation")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("covers Expect.editable (dual, polling, input/textarea/select/contenteditable/disabled/readonly/strictness)", () =>
      Effect.gen(function*() {
        let unlockingCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("isContentEditable")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (selector === ".missing") return okObj(runEvaluateAllProbe(decl, [], []))
          if (selector === ".duplicate") return okObj(runEvaluateAllProbe(decl, [{}, {}], []))

          const map: Record<string, unknown> = {
            ".input": makeFakeEditableEl({ tagName: "INPUT" }),
            ".textarea": makeFakeEditableEl({ tagName: "TEXTAREA" }),
            ".select": makeFakeEditableEl({ tagName: "SELECT" }),
            ".ce": makeFakeEditableEl({ tagName: "DIV", isContentEditable: true }),
            ".aria-box": makeFakeEditableEl({ tagName: "DIV", attrs: { role: "textbox" } }),
            ".disabled-prop": makeFakeEditableEl({ tagName: "INPUT", disabled: true }),
            ".disabled-fieldset": makeFakeEditableEl({ tagName: "INPUT", matchesDisabled: true }),
            ".aria-disabled": makeFakeEditableEl({ tagName: "INPUT", attrs: { "aria-disabled": "true" } }),
            ".readonly-prop": makeFakeEditableEl({ tagName: "INPUT", readOnly: true }),
            ".aria-readonly": makeFakeEditableEl({
              tagName: "DIV",
              isContentEditable: true,
              attrs: { "aria-readonly": "true" }
            }),
            ".plain-div": makeFakeEditableEl({ tagName: "DIV" })
          }

          if (selector === ".unlocking") {
            unlockingCalls++
            const el = makeFakeEditableEl({ tagName: "INPUT", readOnly: unlockingCalls < 2 })
            return okObj(runEvaluateAllProbe(decl, [el], []))
          }

          return okObj(runEvaluateAllProbe(decl, [map[selector ?? ""] ?? makeFakeEditableEl({ tagName: "DIV" })], []))
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Editable elements: input, textarea, select, contenteditable, aria role=textbox
            yield* Expect.editable(page, Locator.css(".input"))
            yield* page.pipe(Expect.editable(Locator.css(".textarea")))
            yield* page.mainFrame.pipe(Expect.editable(Locator.css(".select")))
            yield* Expect.editable(page, Locator.css(".ce"))
            yield* Expect.editable(page, Locator.css(".aria-box"))

            // Polling readonly -> editable
            const unlockFiber = yield* Expect.editable(page, Locator.css(".unlocking")).pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(unlockFiber)
            Assert.strictEquals(unlockingCalls, 2)

            // Disabled variants fail with actual: "disabled" and pass under Expect.not
            for (const sel of [".disabled-prop", ".disabled-fieldset", ".aria-disabled"]) {
              const err = expectAssertionError(
                yield* Expect.editable(page, Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(err.assertion, "Expect.editable")
              Assert.strictEquals(err.actual, "disabled")
              yield* Expect.not(Expect.editable(page, Locator.css(sel), { timeout: "5 seconds" }))
            }

            // Readonly variants fail with actual: "readonly"
            for (const sel of [".readonly-prop", ".aria-readonly"]) {
              const err = expectAssertionError(
                yield* Expect.editable(page, Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(err.actual, "readonly")
              yield* Expect.not(Expect.editable(page, Locator.css(sel), { timeout: "5 seconds" }))
            }

            // Non-editable element fails with actual: "not editable"
            const divErr = expectAssertionError(
              yield* Expect.editable(page, Locator.css(".plain-div"), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            Assert.strictEquals(divErr.actual, "not editable")

            // Strictness (0 and >1) fails even under Expect.not
            const zeroErr = expectAssertionError(
              yield* Expect.not(
                Expect.editable(page, Locator.css(".missing"), { timeout: "0 millis" })
              ).pipe(Effect.flip)
            )
            Assert.includes(zeroErr.actual ?? "", "0 matching elements")

            const dupErr = expectAssertionError(
              yield* Expect.editable(page, Locator.css(".duplicate"), { timeout: "0 millis" }).pipe(Effect.flip)
            )
            Assert.includes(dupErr.actual ?? "", "strict mode violation")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("covers Expect.textContent (dual, polling, hidden text, RegExp, strictness, Expect.not)", () =>
      Effect.gen(function*() {
        let hiddenTextCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("textContent")) return undefined

          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (selector === ".missing") return okObj(runEvaluateAllProbe(decl, [], []))
          if (selector === ".duplicate") return okObj(runEvaluateAllProbe(decl, [{}, {}], []))
          if (selector === ".updating") {
            hiddenTextCalls++
            return okObj(
              runEvaluateAllProbe(decl, [{ textContent: hiddenTextCalls < 2 ? "  loading  " : "  ready: 99  " }], [])
            )
          }
          if (selector === ".null-tc") {
            return okObj(runEvaluateAllProbe(decl, [{ textContent: null }], []))
          }
          return okObj(runEvaluateAllProbe(decl, [{ textContent: "  hidden payload  " }], []))
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Polling + RegExp with /g preserving lastIndex
            const re = /ready:\s*\d+/g
            re.lastIndex = 3
            const tcFiber = yield* Expect.textContent(page, Locator.css(".updating"), re).pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(tcFiber)
            Assert.strictEquals(hiddenTextCalls, 2)
            Assert.strictEquals(re.lastIndex, 3)

            // Trimmed string match (data-last) & null textContent -> ""
            yield* page.pipe(Expect.textContent(Locator.css(".sr-only"), "hidden payload"))
            yield* Expect.textContent(page, Locator.css(".null-tc"), "")

            // Mismatch error formatting
            const err = expectAssertionError(
              yield* Expect.textContent(page, Locator.css(".sr-only"), "other", { timeout: "0 millis" }).pipe(
                Effect.flip
              )
            )
            Assert.strictEquals(err.assertion, "Expect.textContent")
            Assert.strictEquals(err.expected, "textContent \"other\"")
            Assert.strictEquals(err.actual, "\"  hidden payload  \"")

            // Fast negation via Expect.not
            yield* Expect.not(
              Expect.textContent(page, Locator.css(".sr-only"), "other", { timeout: "5 seconds" })
            )

            // Strictness (0 and >1) fails even under Expect.not
            const zeroErr = expectAssertionError(
              yield* Expect.not(
                Expect.textContent(page, Locator.css(".missing"), "x", { timeout: "0 millis" })
              ).pipe(Effect.flip)
            )
            Assert.includes(zeroErr.actual ?? "", "0 matching elements")

            const dupErr = expectAssertionError(
              yield* Expect.textContent(page, Locator.css(".duplicate"), "x", { timeout: "0 millis" }).pipe(
                Effect.flip
              )
            )
            Assert.includes(dupErr.actual ?? "", "strict mode violation")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("covers Expect.all (concurrency, structured failure aggregation, fast non-assertion errors, Expect.not isolation, Play integration)", () =>
      Effect.gen(function*() {
        let aCalls = 0
        let bCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector

          if (body.includes("anyVisible")) {
            if (selector === ".a-ready") {
              aCalls++
              return okObj({ count: 1, anyVisible: aCalls >= 2 })
            }
            if (selector === ".b-ready") {
              bCalls++
              return okObj({ count: 1, anyVisible: bCalls >= 3 })
            }
            if (selector === ".always-vis") return okObj({ count: 1, anyVisible: true })
            return okObj({ count: 1, anyVisible: false })
          }
          if (body.includes("el.innerText ?? \"\"")) {
            return okObj({ status: "ok", value: "Actual Text" })
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Guard & empty Expect.all()
            const emptyAll = Expect.all()
            Assert.isTrue(Expect.isAssertion(emptyAll))
            yield* emptyAll

            // Concurrent polling: .a-ready passes at 50ms, .b-ready passes at 100ms -> total 100ms (not 150ms)
            const concurrentFiber = yield* Expect.all(
              Expect.visible(page, Locator.css(".a-ready")),
              Expect.visible(page, Locator.css(".b-ready"))
            ).pipe(Effect.forkChild)
            yield* TestClock.adjust("50 millis")
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(concurrentFiber)
            Assert.strictEquals(aCalls, 2)
            Assert.strictEquals(bCalls, 3)

            // Aggregates multiple failures concurrently with 1-based indices, full messages, and structured cause
            const multiFailFiber = yield* Expect.all(
              Expect.visible(page, Locator.css(".never-vis"), { timeout: "50 millis" }),
              Expect.visible(page, Locator.css(".always-vis"), { timeout: "50 millis" }),
              Expect.text(page, Locator.css(".label"), "Expected Text", { timeout: "100 millis" })
            ).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("100 millis")
            const multiErr = expectAssertionError(yield* Fiber.join(multiFailFiber))
            Assert.strictEquals(multiErr.assertion, "Expect.all")
            Assert.strictEquals(multiErr.expected, "all 3 assertions to pass")
            Assert.includes(multiErr.message, "2 of 3 failed:")
            Assert.includes(multiErr.message, "1. Expect.visible (\".never-vis\") failed after 50ms")
            Assert.includes(multiErr.message, "3. Expect.text (\".label\") failed after 100ms")
            Assert.isTrue(Array.isArray(multiErr.cause))
            Assert.strictEquals((multiErr.cause as ReadonlyArray<unknown>).length, 2)

            // Single failure attaches that single AssertionError as cause
            const singleFailErr = expectAssertionError(
              yield* Expect.all(
                Expect.visible(page, Locator.css(".always-vis"), { timeout: "0 millis" }),
                Expect.text(page, Locator.css(".label"), "Wrong", { timeout: "0 millis" })
              ).pipe(Effect.flip)
            )
            Assert.includes(singleFailErr.message, "1 of 2 failed:")
            Assert.isTrue(Expect.isAssertionError(singleFailErr.cause))

            // Non-AssertionError fails fast without waiting for slower sibling assertion
            const fatalErr = yield* Expect.all(
              Effect.fail(
                new BrowserError.BrowserError({
                  reason: new BrowserError.ClosedError({ target: "page" })
                })
              ),
              Expect.visible(page, Locator.css(".never-vis"), { timeout: "5 seconds" })
            ).pipe(Effect.flip)
            Assert.isTrue(BrowserError.isBrowserError(fatalErr))

            // Expect.not(Expect.all(a, b)) follows De Morgan's law (passes when any assertion fails, fails when all pass)
            yield* Expect.not(
              Expect.all(
                Expect.visible(page, Locator.css(".always-vis"), { timeout: "0 millis" }),
                Expect.visible(page, Locator.css(".never-vis"), { timeout: "0 millis" })
              )
            )
            const notAllPassErr = expectAssertionError(
              yield* Expect.not(
                Expect.all(
                  Expect.visible(page, Locator.css(".always-vis"), { timeout: "0 millis" }),
                  Expect.text(page, Locator.css(".label"), "Actual Text", { timeout: "0 millis" })
                ),
                { timeout: "0 millis" }
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(notAllPassErr.assertion, "Expect.not")
            Assert.strictEquals(notAllPassErr.actual, "assertion succeeded")

            // Composes directly with Play.expect.all (both raw Expect.* and fluent play.expect(loc).*)
            yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make(page)
                yield* play.expect.all(
                  play.expect(Locator.css(".always-vis")).toBeVisible(),
                  play.expect(Locator.css(".label")).toHaveText("Actual Text")
                )
              })
            )

            const playFail = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make(page)
                return yield* play.expect.all(
                  play.expect(Locator.css(".never-vis")).toBeVisible({ timeout: "0 millis" }),
                  play.expect(Locator.css(".label")).toHaveText("Nope", { timeout: "0 millis" })
                )
              })
            ).pipe(Effect.flip)
            Assert.isTrue(Play.isPlayError(playFail))
            Assert.strictEquals(
              playFail.stepLabel,
              "Expect.all(Expect.visible \".never-vis\", Expect.text \".label\" \"Nope\")"
            )
            Assert.includes(playFail.message, "2 of 2 failed:")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock()))
  ]),
  Spec.suite("Probe edge cases, iframe clipping, ratio validation, and default timeout", [
    Spec.test("checks :disabled in probeDisabled, non-editable input types in probeEditable, and null ownerDocument in probeFocused", () =>
      Effect.gen(function*() {
        const focusedEl: Record<string, unknown> = {}
        focusedEl.ownerDocument = { activeElement: focusedEl }
        const detachedDocEl = { ownerDocument: null }
        const undefDocEl = { ownerDocument: undefined }

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
          const selector = args[0]?.value?.selector ?? ""

          if (body.includes("isContentEditable")) {
            const nonEditableTypes = ["hidden", "button", "submit", "reset", "image", "checkbox", "radio", "file"]
            for (const t of nonEditableTypes) {
              if (selector === `.input-${t}`) {
                return okObj(runEvaluateAllProbe(decl, [makeFakeEditableEl({ tagName: "INPUT", type: t })], []))
              }
            }
            if (selector === ".input-attr-fallback") {
              return okObj(
                runEvaluateAllProbe(
                  decl,
                  [makeFakeEditableEl({ tagName: "INPUT", type: "", attrs: { type: " CHECKBOX " } })],
                  []
                )
              )
            }
            const editableTypes = ["text", "email", "date", "number", "color", "range", "custom-unknown"]
            for (const t of editableTypes) {
              if (selector === `.input-${t}`) {
                return okObj(runEvaluateAllProbe(decl, [makeFakeEditableEl({ tagName: "INPUT", type: t })], []))
              }
            }
            if (selector === ".input-default") {
              return okObj(runEvaluateAllProbe(decl, [makeFakeEditableEl({ tagName: "INPUT" })], []))
            }
            if (selector === ".aria-disabled-pseudo") {
              return okObj(
                runEvaluateAllProbe(
                  decl,
                  [makeFakeEditableEl({ tagName: "DIV", attrs: { role: "textbox" }, matchesDisabled: true })],
                  []
                )
              )
            }
            return undefined
          }

          if (body.includes("__h.isDisabled(els[0])")) {
            if (selector === ".fieldset-disabled") {
              return okObj(
                runEvaluateAllProbe(decl, [makeFakeEditableEl({ tagName: "BUTTON", matchesDisabled: true })], [])
              )
            }
            if (selector === ".no-matches-fn") {
              return okObj(
                runEvaluateAllProbe(decl, [makeFakeEditableEl({ tagName: "BUTTON", omitMatches: true })], [])
              )
            }
            return undefined
          }

          if (body.includes("activeElement")) {
            if (selector === ".null-doc") return okObj(runEvaluateAllProbe(decl, [detachedDocEl], []))
            if (selector === ".undef-doc") return okObj(runEvaluateAllProbe(decl, [undefDocEl], []))
            if (selector === ".is-focused") return okObj(runEvaluateAllProbe(decl, [focusedEl], []))
            return undefined
          }

          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Item 2: probeDisabled honors :disabled pseudo-class (e.g. inside <fieldset disabled>)
            yield* Expect.disabled(page, Locator.css(".fieldset-disabled"))
            yield* Expect.not(Expect.enabled(page, Locator.css(".fieldset-disabled"), { timeout: "5 seconds" }))
            const enabledErr = expectAssertionError(
              yield* Expect.enabled(page, Locator.css(".fieldset-disabled"), { timeout: "0 millis" }).pipe(
                Effect.flip
              )
            )
            Assert.strictEquals(enabledErr.actual, "disabled")
            yield* Expect.enabled(page, Locator.css(".no-matches-fn"))

            // Item 2: probeEditable excludes non-editable <input> types (including attribute fallback)
            for (
              const sel of [
                ".input-hidden",
                ".input-button",
                ".input-submit",
                ".input-reset",
                ".input-image",
                ".input-checkbox",
                ".input-radio",
                ".input-file",
                ".input-attr-fallback"
              ]
            ) {
              const err = expectAssertionError(
                yield* Expect.editable(page, Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(err.actual, "not editable", `expected ${sel} to be not editable`)
              yield* Expect.not(Expect.editable(page, Locator.css(sel), { timeout: "5 seconds" }))
            }

            // Item 2: probeEditable keeps editable <input> types and missing/unknown types
            for (
              const sel of [
                ".input-text",
                ".input-email",
                ".input-date",
                ".input-number",
                ".input-color",
                ".input-range",
                ".input-custom-unknown",
                ".input-default"
              ]
            ) {
              yield* Expect.editable(page, Locator.css(sel))
            }

            // Item 2: non-form editable role matching :disabled reports "disabled"
            const ariaDisErr = expectAssertionError(
              yield* Expect.editable(page, Locator.css(".aria-disabled-pseudo"), { timeout: "0 millis" }).pipe(
                Effect.flip
              )
            )
            Assert.strictEquals(ariaDisErr.actual, "disabled")

            // Item 17: probeFocused guards el.ownerDocument?.activeElement when ownerDocument is null/undefined
            yield* Expect.focused(page, Locator.css(".is-focused"))
            for (const sel of [".null-doc", ".undef-doc"]) {
              const focusErr = expectAssertionError(
                yield* Expect.focused(page, Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(focusErr.actual, "not focused")
              yield* Expect.not(Expect.focused(page, Locator.css(sel), { timeout: "5 seconds" }))
            }
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("clips Expect.inViewport through same-origin ancestor iframes and validates ratio lazily with EvaluationError", () =>
      Effect.gen(function*() {
        let probeInvocations = 0

        const makeWin = (
          vw: number,
          vh: number,
          frameElement: unknown,
          styleMap?: WeakMap<object, Record<string, string>>
        ) => {
          const doc = {
            documentElement: { clientWidth: vw, clientHeight: vh },
            defaultView: undefined as unknown
          }
          const win: Record<string, unknown> = {
            innerWidth: vw,
            innerHeight: vh,
            getComputedStyle: (el: object) =>
              styleMap?.get(el) ?? {
                display: "block",
                visibility: "visible",
                borderLeftWidth: "0px",
                borderTopWidth: "0px",
                borderRightWidth: "0px",
                borderBottomWidth: "0px",
                paddingLeft: "0px",
                paddingTop: "0px",
                paddingRight: "0px",
                paddingBottom: "0px"
              }
          }
          if (typeof frameElement === "function") {
            Object.defineProperty(win, "frameElement", { get: frameElement as () => unknown })
          } else {
            win.frameElement = frameElement
          }
          doc.defaultView = win
          return { doc, win }
        }

        const makeEl = (
          doc: unknown,
          rect: { left: number; top: number; right: number; bottom: number; width: number; height: number },
          isConnected = true
        ) => ({
          isConnected,
          getBoundingClientRect: () => rect,
          ownerDocument: doc
        })

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          if (!body.includes("viewportWidth")) return undefined
          probeInvocations++

          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = (args[0]?.value as { selector?: string } | undefined)?.selector ?? ""
          const minRatio = args[1]?.value ?? null

          const styles = new WeakMap<object, Record<string, string>>()

          if (selector === ".iframe-partial") {
            // Top viewport 1000x800; iframe at top=750..1250 with 10px border + 10px padding -> contentTop=770.
            // Element inside iframe at top=10..110 (100x100) -> top-level y=780..880 -> clipped to 780..800 => ratio 0.2.
            const top = makeWin(1000, 800, null, styles)
            const iframeEl = makeEl(top.doc, { left: 0, top: 750, right: 500, bottom: 1250, width: 500, height: 500 })
            styles.set(iframeEl, {
              display: "block",
              visibility: "visible",
              borderLeftWidth: "0px",
              borderTopWidth: "10px",
              borderRightWidth: "0px",
              borderBottomWidth: "0px",
              paddingLeft: "0px",
              paddingTop: "10px",
              paddingRight: "0px",
              paddingBottom: "0px"
            })
            const inner = makeWin(480, 480, iframeEl, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-below-fold") {
            const top = makeWin(1000, 800, null, styles)
            const iframeEl = makeEl(top.doc, { left: 0, top: 900, right: 500, bottom: 1300, width: 500, height: 400 })
            const inner = makeWin(500, 400, iframeEl, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-hidden" || selector === ".iframe-disconnected") {
            const top = makeWin(1000, 800, null, styles)
            const iframeEl = makeEl(
              top.doc,
              { left: 0, top: 0, right: 500, bottom: 500, width: 500, height: 500 },
              selector !== ".iframe-disconnected"
            )
            if (selector === ".iframe-hidden") {
              styles.set(iframeEl, { display: "block", visibility: "hidden" })
            }
            const inner = makeWin(500, 500, iframeEl, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-cross-origin") {
            const inner = makeWin(500, 500, () => {
              throw new Error("SecurityError: Blocked a frame with origin")
            }, styles)
            const el = makeEl(inner.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          if (selector === ".iframe-nested") {
            // Top 1000x800 -> outer iframe top=600..900 -> inner iframe top=150..350 (top-level 750..950)
            // Element inside inner iframe top=0..100 (100x100) -> top-level 750..850 -> clipped to 750..800 => ratio 0.5.
            const top = makeWin(1000, 800, null, styles)
            const outerFrame = makeEl(top.doc, { left: 0, top: 600, right: 500, bottom: 900, width: 500, height: 300 })
            const mid = makeWin(500, 300, outerFrame, styles)
            const innerFrame = makeEl(mid.doc, { left: 0, top: 150, right: 400, bottom: 350, width: 400, height: 200 })
            const leaf = makeWin(400, 200, innerFrame, styles)
            const el = makeEl(leaf.doc, { left: 10, top: 0, right: 110, bottom: 100, width: 100, height: 100 })
            return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
          }

          const top = makeWin(1000, 800, null, styles)
          const el = makeEl(top.doc, { left: 10, top: 10, right: 110, bottom: 110, width: 100, height: 100 })
          return okObj(runEvaluateAllProbe(decl, [el], [minRatio]))
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // Same-origin iframe clipping with border + padding (visible ratio = 0.2)
            yield* Expect.inViewport(page, Locator.css(".iframe-partial"))
            yield* Expect.inViewport(page, Locator.css(".iframe-partial"), { ratio: 0.2 })
            const partialErr = expectAssertionError(
              yield* Expect.inViewport(page, Locator.css(".iframe-partial"), {
                ratio: 0.3,
                timeout: "0 millis"
              }).pipe(Effect.flip)
            )
            Assert.strictEquals(partialErr.actual, "outside viewport")

            // Nested 2-level same-origin iframes (visible ratio = 0.5)
            yield* Expect.inViewport(page, Locator.css(".iframe-nested"), { ratio: 0.5 })
            const nestedErr = expectAssertionError(
              yield* Expect.inViewport(page, Locator.css(".iframe-nested"), {
                ratio: 0.6,
                timeout: "0 millis"
              }).pipe(Effect.flip)
            )
            Assert.strictEquals(nestedErr.actual, "outside viewport")

            // Below-fold, hidden, and disconnected ancestor iframes are outside viewport
            for (const sel of [".iframe-below-fold", ".iframe-hidden", ".iframe-disconnected"]) {
              const err = expectAssertionError(
                yield* Expect.inViewport(page, Locator.css(sel), { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(err.actual, "outside viewport")
            }

            // Cross-origin frameElement access throws SecurityError -> safely falls back to iframe's own viewport
            yield* Expect.inViewport(page, Locator.css(".iframe-cross-origin"), { ratio: 1 })

            // Valid boundary ratios 0 and 1 pass on fully visible element
            yield* Expect.inViewport(page, Locator.css(".ok"), { ratio: 0 })
            yield* Expect.inViewport(page, Locator.css(".ok"), { ratio: 1 })

            // Invalid ratios are validated lazily (no sync throw), fail immediately with EvaluationError
            // without invoking probes, and are NOT inverted by Expect.not
            const probesBeforeInvalid = probeInvocations
            for (const badRatio of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.1, 1.1]) {
              const lazyAssertion = Expect.inViewport(page, Locator.css(".ok"), { ratio: badRatio })
              Assert.isTrue(Expect.isAssertion(lazyAssertion))
              const err = yield* lazyAssertion.pipe(expectBrowserReason("EvaluationError"))
              Assert.includes(err.message, "ratio")
              const notErr = yield* Expect.not(lazyAssertion).pipe(expectBrowserReason("EvaluationError"))
              Assert.includes(notErr.message, "ratio")
            }
            Assert.strictEquals(probeInvocations, probesBeforeInvalid)
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("honors browser-level defaultTimeout in Expect.* and Expect.not, and keeps 0ms + ambient negation guards working cleanly", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(
          (cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector
            if (body.includes("anyVisible")) {
              if (selector === ".always") return okObj({ count: 1, anyVisible: true })
              return okObj({ count: 0, anyVisible: false })
            }
            return undefined
          },
          { defaultTimeout: "120 millis" }
        )

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()

            // 1. Expect.* falls back to browser-level defaultTimeout (120ms) when no explicit or ambient timeout is set
            const visFiber = yield* Expect.visible(page, Locator.css(".never")).pipe(
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("130 millis")
            const visErr = expectAssertionError(yield* Fiber.join(visFiber))
            Assert.strictEquals(visErr.duration, "120ms")

            // 2. Expect.not fast probe negation honors browser-level defaultTimeout (120ms)
            const notVisFiber = yield* Expect.not(Expect.visible(page, Locator.css(".always"))).pipe(
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("130 millis")
            const notVisErr = expectAssertionError(yield* Fiber.join(notVisFiber))
            Assert.strictEquals(notVisErr.duration, "120ms")

            // 2b. Expect.not(Expect.all(...)) propagates browser-level defaultTimeout (120ms) from inner assertions
            const notAllFiber = yield* Expect.not(
              Expect.all(Expect.visible(page, Locator.css(".always")))
            ).pipe(Effect.flip, Effect.forkChild)
            yield* TestClock.adjust("130 millis")
            const notAllErr = expectAssertionError(yield* Fiber.join(notAllFiber))
            Assert.strictEquals(notAllErr.duration, "120ms")

            // 3. Expect.not non-probe fallback honors ambient Browser.withDefaultTimeout (120ms) AND guards hanging custom assertions
            const hangingCustom = Object.defineProperty(
              Effect.never,
              Expect.AssertionTypeId,
              { value: Expect.AssertionTypeId, enumerable: false }
            ) as unknown as Expect.Assertion<never, never>
            const hangFiber = yield* Expect.not(hangingCustom).pipe(
              Browser.withDefaultTimeout("120 millis"),
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("130 millis")
            const hangErr = expectAssertionError(yield* Fiber.join(hangFiber))
            Assert.strictEquals(hangErr.assertion, "Expect.not")
            Assert.strictEquals(hangErr.duration, "120ms")

            // 4. Ambient Browser.withDefaultTimeout overrides browser-level defaultTimeout
            const ambientFiber = yield* Expect.visible(page, Locator.css(".never")).pipe(
              Browser.withDefaultTimeout("70 millis"),
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("80 millis")
            const ambientErr = expectAssertionError(yield* Fiber.join(ambientFiber))
            Assert.strictEquals(ambientErr.duration, "70ms")

            // 5. Explicit options.timeout overrides both ambient and browser-level defaultTimeout
            const explicitFiber = yield* Expect.visible(page, Locator.css(".never"), { timeout: "40 millis" })
              .pipe(
                Browser.withDefaultTimeout("70 millis"),
                Effect.flip,
                Effect.forkChild
              )
            yield* TestClock.adjust("50 millis")
            const explicitErr = expectAssertionError(yield* Fiber.join(explicitFiber))
            Assert.strictEquals(explicitErr.duration, "40ms")

            // 6. { timeout: "0 millis" } works cleanly on async probes without clobbering inner RPCs
            yield* Expect.visible(page, Locator.css(".always"), { timeout: "0 millis" })
            yield* Expect.poll(
              Effect.yieldNow.pipe(Effect.as("ready")),
              (v) => v === "ready",
              { timeout: Duration.zero }
            )
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("Expect.attributes and Expect.attribute cover real probe execution, booleans, __proto__, strictness, empty {}, and /g RegExp", () =>
      Effect.gen(function*() {
        const attrs = new Map<string, string>([
          ["data-state", "open"],
          ["aria-expanded", "true"],
          ["data-id", "item-42"],
          ["readonly", ""]
        ])
        const fakeEl = {
          getAttribute: (name: string) => attrs.has(name) ? attrs.get(name)! : null
        }
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.title")) {
            return { result: { result: { type: "string", value: "Panel Demo" } } }
          }
          const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
          const selector = String((args[0]?.value as { selector?: string } | undefined)?.selector ?? "")
          const extra = args.slice(1).map((a) => a.value)
          const els = selector === ".none"
            ? []
            : selector === ".multi"
            ? [fakeEl, fakeEl]
            : [fakeEl]
          const res = runEvaluateAllProbe(decl, els, extra)
          return okObj(res)
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const el = Locator.css(".panel")
            const globalRe = /^item-\d+$/g
            globalRe.lastIndex = 5

            // Positive matches including empty-string boolean attribute (`readonly=""`), `/g` RegExp, `__proto__` absence, and empty `{}`
            yield* Expect.attributes(page, el, {
              "data-state": "open",
              "aria-expanded": true,
              readonly: true,
              "data-id": globalRe,
              disabled: false,
              "data-missing": null,
              ...Object.defineProperty({}, "__proto__", { value: false, enumerable: true })
            })
            Assert.strictEquals(globalRe.lastIndex, 5)
            yield* Expect.attributes(page, el, {})
            yield* page.pipe(Expect.attributes(el, { "data-state": "open", disabled: false }))
            yield* Expect.not(Expect.attributes(page, el, { "data-state": "closed" }, { timeout: "0 millis" }))

            // Standalone Expect.attribute boolean support
            yield* Expect.attribute(page, el, "readonly", true)
            yield* Expect.attribute(page, el, "disabled", false)
            yield* Expect.not(Expect.attribute(page, el, "disabled", true, { timeout: "0 millis" }))

            // Empty `{}` formatting when negated fails cleanly without double space
            const emptyNegErr = expectAssertionError(
              yield* Expect.not(Expect.attributes(page, el, {}, { timeout: "0 millis" })).pipe(Effect.flip)
            )
            Assert.strictEquals(emptyNegErr.expected, "attributes not matching {}")

            // Strictness (0 and >1 elements fail both positive and negated)
            const noneErr = expectAssertionError(
              yield* Expect.attributes(
                page,
                Locator.css(".none"),
                { "data-state": "open" },
                { timeout: "0 millis" }
              ).pipe(Effect.flip)
            )
            Assert.includes(noneErr.actual ?? "", "0 matching elements")
            const multiNegErr = expectAssertionError(
              yield* Expect.not(
                Expect.attributes(
                  page,
                  Locator.css(".multi"),
                  { "data-state": "closed" },
                  { timeout: "0 millis" }
                )
              ).pipe(Effect.flip)
            )
            Assert.includes(multiNegErr.actual ?? "", "2")

            // Fluent play.expect(locator).toHaveAttribute / .toHaveAttributes / .not.*
            yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.make(page)
                yield* play.expect(el).toHaveAttribute("data-state")
                yield* play.expect(el).toHaveAttribute("readonly")
                yield* play.expect(el).toHaveAttribute("data-state", "open")
                yield* play.expect(el).toHaveAttribute("data-id", /^item-\d+$/)
                yield* play.expect(el).toHaveAttribute("disabled", false)
                yield* play.expect(el).toHaveAttribute("disabled", null)
                yield* play.expect(el).not.toHaveAttribute("disabled", true, { timeout: "0 millis" })
                yield* play.expect(el).not.toHaveAttribute("data-state", "closed", { timeout: "0 millis" })
                yield* play.expect(el).toHaveAttributes({
                  "data-state": "open",
                  "aria-expanded": true,
                  readonly: true,
                  disabled: false
                })
                yield* play.expect(el).not.toHaveAttributes({ "data-state": "closed" }, { timeout: "0 millis" })
                yield* play.expect.title("Panel Demo")
                yield* play.expect.not.url(/never-matches/, { timeout: "0 millis" })
                yield* play.expect.not.title("Never Matches", { timeout: "0 millis" })

                // Verify toHaveAttribute("disabled") consistently reports Expect.attribute (not Expect.attributes)
                const missingAttrFail = yield* play.expect(el).toHaveAttribute("disabled", undefined, {
                  timeout: "0 millis"
                }).pipe(Effect.flip)
                Assert.isTrue(Play.isPlayError(missingAttrFail))
                Assert.strictEquals(expectAssertionError(missingAttrFail.cause).assertion, "Expect.attribute")
              })
            )

            const failErr = expectAssertionError(
              yield* Expect.attributes(
                page,
                el,
                {
                  "data-state": "closed",
                  "aria-expanded": false,
                  disabled: true,
                  "data-id": /^other-/
                },
                { timeout: "0 millis" }
              ).pipe(Effect.flip)
            )
            Assert.strictEquals(failErr.assertion, "Expect.attributes")
            Assert.includes(failErr.actual ?? "", "data-state:")
            Assert.includes(failErr.actual ?? "", "aria-expanded:")
            Assert.includes(failErr.actual ?? "", "disabled:")
            Assert.includes(failErr.actual ?? "", "data-id:")
          })
        ).pipe(Effect.provide(mock.layer))
      }))
  ]),
  (() => {
    class ExpectedThreshold extends Context.Service<ExpectedThreshold, number>()("test/ExpectedThreshold") {}
    return Spec.suite("Expect.poll effectful checks and Promise rejection", [
      Spec.test("supports sync boolean/void, effectful boolean/void, service propagation, and sync|Effect union callbacks", () =>
        Effect.gen(function*() {
          // Sync boolean & void/throwing assert (data-first and data-last)
          let syncCount = 0
          const syncBoolFiber = yield* Expect.poll(
            Effect.sync(() => ++syncCount),
            (n) => n === 2,
            { interval: "25 millis", label: "sync-bool" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(syncBoolFiber)
          Assert.strictEquals(syncCount, 2)

          let syncAssertCount = 0
          const syncAssertFiber = yield* Effect.sync(() => ++syncAssertCount).pipe(
            Expect.poll((n) => {
              Assert.strictEquals(n, 2)
            }, { interval: "25 millis" }),
            Effect.forkChild
          )
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(syncAssertFiber)
          Assert.strictEquals(syncAssertCount, 2)

          const syncThrowErr = expectAssertionError(
            yield* Expect.poll(
              Effect.succeed(1),
              () => {
                throw new Error("sync assert failed")
              },
              { timeout: "0 millis" }
            ).pipe(Effect.flip)
          )
          Assert.strictEquals(syncThrowErr.actual, "sync assert failed")
          Assert.instanceOf(syncThrowErr.cause, Error)

          // Effectful boolean (retries false -> true; timeout omits cause)
          let effBoolCount = 0
          const effBoolFiber = yield* Expect.poll(
            Effect.sync(() => ++effBoolCount),
            (n) => Effect.map(ExpectedThreshold, (threshold) => n >= threshold),
            { interval: "25 millis", label: "eff-bool" }
          ).pipe(Effect.provideService(ExpectedThreshold, 3), Effect.forkChild)
          yield* TestClock.adjust("25 millis")
          yield* TestClock.adjust("25 millis")
          yield* Fiber.join(effBoolFiber)
          Assert.strictEquals(effBoolCount, 3)

          const effBoolTimeout = expectAssertionError(
            yield* Effect.succeed({ count: 1 }).pipe(
              Expect.poll(() => Effect.succeed(false), { timeout: "0 millis", label: "eff-false" }),
              Effect.flip
            )
          )
          Assert.strictEquals(effBoolTimeout.assertion, "eff-false")
          Assert.strictEquals(effBoolTimeout.actual, "{\"count\":1}")
          Assert.strictEquals(effBoolTimeout.cause, undefined)

          // Effectful void & data-last service propagation
          let voidChecked = false
          yield* Effect.succeed(7).pipe(
            Expect.poll((n) =>
              Effect.gen(function*() {
                const threshold = yield* ExpectedThreshold
                Assert.strictEquals(n, threshold)
                voidChecked = true
              })
            ),
            Effect.provideService(ExpectedThreshold, 7)
          )
          Assert.isTrue(voidChecked)

          // Conditional union sync | Effect callback across sync false, Effect.fail, Effect.succeed(true), and sync undefined
          let unionCount = 0
          const unionFiber = yield* Expect.poll(
            Effect.sync(() => ++unionCount),
            (n) => {
              if (n === 1) return false
              if (n === 2) return Effect.fail("not-ready-yet" as const)
              return Effect.map(ExpectedThreshold, (t) => n >= t)
            },
            { interval: "20 millis" }
          ).pipe(Effect.provideService(ExpectedThreshold, 3), Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(unionFiber)
          Assert.strictEquals(unionCount, 3)

          yield* Expect.poll(
            Effect.succeed(0),
            (n) => {
              if (n === 0) return
              return Effect.asVoid(ExpectedThreshold)
            }
          ).pipe(Effect.provideService(ExpectedThreshold, 1))
        })).pipe(Spec.provide(Fixture.testClock())),
      Spec.test("retries effectful typed failures and defects with cause, propagates interruption and BrowserError semantics", () =>
        Effect.gen(function*() {
          // Effect.fail retries until success
          let failCalls = 0
          const failRecoverFiber = yield* Expect.poll(
            Effect.sync(() => ++failCalls),
            (n) => n < 3 ? Effect.fail(`attempt-${n}`) : Effect.void,
            { interval: "20 millis" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(failRecoverFiber)
          Assert.strictEquals(failCalls, 3)

          // Effect.fail timeout preserves actual and cause
          const domainErr = new Error("order still pending")
          const failTimeoutFiber = yield* Expect.poll(
            Effect.succeed("pending"),
            () => Effect.fail(domainErr),
            { timeout: "60 millis", interval: "20 millis", label: "order-ready" }
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("70 millis")
          const failTimeoutErr = expectAssertionError(yield* Fiber.join(failTimeoutFiber))
          Assert.strictEquals(failTimeoutErr.assertion, "order-ready")
          Assert.strictEquals(failTimeoutErr.actual, "order still pending")
          Assert.strictEquals(failTimeoutErr.cause, domainErr)
          Assert.strictEquals(failTimeoutErr.duration, "60ms")

          // String typed failure preserves string in actual and cause
          const strFailErr = expectAssertionError(
            yield* Expect.poll(
              Effect.succeed(1),
              () => Effect.fail("still-loading" as const),
              { timeout: "0 millis" }
            ).pipe(Effect.flip)
          )
          Assert.strictEquals(strFailErr.actual, "still-loading")
          Assert.strictEquals(strFailErr.cause, "still-loading")

          // SchemaError in check is treated as a retryable Mismatch (and counts as Mismatch under Expect.not)
          const schemaErr = Schema.decodeUnknownExit(Schema.Int)("bad").pipe(
            Exit.match({ onFailure: (c) => Cause.squash(c), onSuccess: () => undefined })
          )
          const schemaMismatch = expectAssertionError(
            yield* Expect.poll(Effect.succeed("bad"), () => Effect.fail(schemaErr), { timeout: "0 millis" }).pipe(
              Effect.flip
            )
          )
          Assert.strictEquals(schemaMismatch.cause, schemaErr)
          yield* Expect.not(
            Expect.poll(Effect.succeed("bad"), () => Effect.fail(schemaErr), { timeout: "5 seconds" })
          )

          // Effectful defects (Effect.die and throw inside Effect.gen) retry until success and capture cause on timeout
          let defectCalls = 0
          const defectRecoverFiber = yield* Expect.poll(
            Effect.sync(() => ++defectCalls),
            (n) =>
              Effect.gen(function*() {
                Assert.strictEquals(n, 3)
              }),
            { interval: "20 millis" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(defectRecoverFiber)
          Assert.strictEquals(defectCalls, 3)

          const dieErr = new Error("effectful defect")
          const dieTimeoutErr = expectAssertionError(
            yield* Expect.poll(Effect.succeed(1), () => Effect.die(dieErr), { timeout: "0 millis" }).pipe(Effect.flip)
          )
          Assert.strictEquals(dieTimeoutErr.actual, "effectful defect")
          Assert.strictEquals(dieTimeoutErr.cause, dieErr)

          // Interruption inside check propagates immediately without retrying
          let interruptCalls = 0
          const interruptExit = yield* Effect.exit(
            Expect.poll(
              Effect.sync(() => ++interruptCalls),
              () => Effect.interrupt,
              { timeout: "5 seconds" }
            )
          )
          Assert.isTrue(Exit.isFailure(interruptExit))
          if (Exit.isFailure(interruptExit)) {
            Assert.isTrue(Cause.hasInterruptsOnly(interruptExit.cause))
          }
          Assert.strictEquals(interruptCalls, 1)

          // External fiber interruption while check is suspended propagates immediately without retrying
          let extInterruptCalls = 0
          const entered = yield* Deferred.make<void>()
          const extFiber = yield* Expect.poll(
            Effect.sync(() => ++extInterruptCalls),
            () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            { timeout: "5 seconds" }
          ).pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(extFiber)
          const extExit = yield* Fiber.await(extFiber)
          Assert.isTrue(Exit.isFailure(extExit))
          if (Exit.isFailure(extExit)) {
            Assert.isTrue(Cause.hasInterruptsOnly(extExit.cause))
          }
          Assert.strictEquals(extInterruptCalls, 1)

          // Hanging effectful check still honors poll timeout
          const hangFiber = yield* Expect.poll(
            Effect.succeed(1),
            () => Effect.never,
            { timeout: "60 millis", label: "hanging-check" }
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("70 millis")
          const hangErr = expectAssertionError(yield* Fiber.join(hangFiber))
          Assert.strictEquals(hangErr.assertion, "hanging-check")
          Assert.strictEquals(hangErr.duration, "60ms")

          // Non-retryable BrowserError in check fails fast immediately and is NOT inverted by Expect.not
          const closedErr = new BrowserError.BrowserError({
            reason: new BrowserError.ClosedError({ target: "page" })
          })
          let closedCalls = 0
          const closedResult = yield* Expect.poll(
            Effect.sync(() => ++closedCalls),
            () => Effect.fail(closedErr),
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          Assert.strictEquals(closedResult, closedErr)
          Assert.strictEquals(closedCalls, 1)

          let negClosedCalls = 0
          const negClosedResult = yield* Expect.not(
            Expect.poll(
              Effect.sync(() => ++negClosedCalls),
              () => Effect.fail(closedErr),
              { timeout: "5 seconds" }
            )
          ).pipe(Effect.flip)
          Assert.strictEquals(negClosedResult, closedErr)
          Assert.strictEquals(negClosedCalls, 1)

          // Retryable BrowserError in check retries in positive mode and does NOT falsely pass under Expect.not
          const transientErr = new BrowserError.BrowserError({
            reason: new BrowserError.ProtocolError({
              method: "Runtime.callFunctionOn",
              description: "Cannot find context with specified id"
            })
          })
          let transientCalls = 0
          const transientFiber = yield* Expect.poll(
            Effect.sync(() => ++transientCalls),
            (n) => n < 3 ? Effect.fail(transientErr) : Effect.succeed(true),
            { interval: "20 millis", timeout: "1 second" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(transientFiber)
          Assert.strictEquals(transientCalls, 3)

          const negTransientFiber = yield* Expect.not(
            Expect.poll(
              Effect.succeed(1),
              () => Effect.fail(transientErr),
              { interval: "20 millis", timeout: "50 millis" }
            )
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("60 millis")
          const negTransientErr = expectAssertionError(yield* Fiber.join(negTransientFiber))
          Assert.strictEquals(negTransientErr.assertion, "Expect.not(Expect.poll)")
          Assert.strictEquals(negTransientErr.cause, transientErr)

          // Multi-failure Causes inspect all Fail reasons (non-retryable BrowserError beats earlier mismatch/retryable/defect)
          let multiClosedCalls = 0
          const multiClosed = yield* Expect.poll(
            Effect.sync(() => ++multiClosedCalls),
            () => Effect.failCause(Cause.combine(Cause.fail("other" as const), Cause.fail(closedErr))),
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          Assert.strictEquals(multiClosed, closedErr)
          Assert.strictEquals(multiClosedCalls, 1)

          let multiNegClosedCalls = 0
          const multiNegClosed = yield* Expect.not(
            Expect.poll(
              Effect.sync(() => ++multiNegClosedCalls),
              () => Effect.failCause(Cause.combine(Cause.fail("other" as const), Cause.fail(closedErr))),
              { timeout: "5 seconds" }
            )
          ).pipe(Effect.flip)
          Assert.strictEquals(multiNegClosed, closedErr)
          Assert.strictEquals(multiNegClosedCalls, 1)

          let multiTransientThenClosedCalls = 0
          const multiTransientThenClosed = yield* Expect.poll(
            Effect.sync(() => ++multiTransientThenClosedCalls),
            () => Effect.failCause(Cause.combine(Cause.fail(transientErr), Cause.fail(closedErr))),
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          Assert.strictEquals(multiTransientThenClosed, closedErr)
          Assert.strictEquals(multiTransientThenClosedCalls, 1)

          let multiDieThenClosedCalls = 0
          const multiDieThenClosed = yield* Expect.poll(
            Effect.sync(() => ++multiDieThenClosedCalls),
            () => Effect.failCause(Cause.combine(Cause.die(new Error("defect")), Cause.fail(closedErr))),
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          Assert.strictEquals(multiDieThenClosed, closedErr)
          Assert.strictEquals(multiDieThenClosedCalls, 1)

          const multiNegTransientFiber = yield* Expect.not(
            Expect.poll(
              Effect.succeed(1),
              () => Effect.failCause(Cause.combine(Cause.fail("other" as const), Cause.fail(transientErr))),
              { interval: "20 millis", timeout: "50 millis" }
            )
          ).pipe(Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("60 millis")
          const multiNegTransientErr = expectAssertionError(yield* Fiber.join(multiNegTransientFiber))
          Assert.strictEquals(multiNegTransientErr.assertion, "Expect.not(Expect.poll)")
          Assert.strictEquals(multiNegTransientErr.cause, transientErr)
        })).pipe(Spec.provide(Fixture.testClock())),
      Spec.test("preserves Expect.not semantics and NegationRef isolation for effectful Expect.poll checks", () =>
        Effect.gen(function*() {
          let bannerChecks = 0
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector
            if (body.includes("anyVisible")) {
              if (selector === ".banner") {
                bannerChecks++
                return okObj({ count: 1, anyVisible: bannerChecks === 1 })
              }
              if (selector === ".always-hidden") {
                return okObj({ count: 1, anyVisible: false })
              }
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()

              // Effect.succeed(true) -> Effect.succeed(false)
              let boolCalls = 0
              const boolNegFiber = yield* Expect.not(
                Expect.poll(
                  Effect.sync(() => ++boolCalls),
                  (n) => Effect.succeed(n === 1),
                  { timeout: "5 seconds", interval: "25 millis" }
                )
              ).pipe(Effect.forkChild)
              yield* TestClock.adjust("25 millis")
              yield* Fiber.join(boolNegFiber)
              Assert.strictEquals(boolCalls, 2)

              // Effect.void -> Effect.fail passes under Expect.not
              let failCalls = 0
              const failNegFiber = yield* Expect.not(
                Expect.poll(
                  Effect.sync(() => ++failCalls),
                  (n) => n === 1 ? Effect.void : Effect.fail("no-longer-holds"),
                  { timeout: "5 seconds", interval: "25 millis" }
                )
              ).pipe(Effect.forkChild)
              yield* TestClock.adjust("25 millis")
              yield* Fiber.join(failNegFiber)
              Assert.strictEquals(failCalls, 2)

              // Effect.void -> Effect.die passes under Expect.not
              yield* Expect.not(
                Expect.poll(Effect.succeed(1), () => Effect.die(new Error("boom")), { timeout: "5 seconds" })
              )

              // NegationRef isolation: inner Expect.visible runs in positive mode (not double-negated!)
              const isolatedFiber = yield* Expect.not(
                Expect.poll(
                  Effect.succeed(".banner"),
                  (sel) => Expect.visible(page, Locator.css(sel), { timeout: "0 millis" }),
                  { timeout: "5 seconds", interval: "25 millis", label: "banner-visible" }
                )
              ).pipe(Effect.forkChild)
              yield* TestClock.adjust("25 millis")
              yield* Fiber.join(isolatedFiber)
              Assert.strictEquals(bannerChecks, 2)

              // Inner Expect.not inside effectful check remains negated
              const innerNegErr = expectAssertionError(
                yield* Expect.not(
                  Expect.poll(
                    Effect.succeed(".always-hidden"),
                    (sel) => Expect.not(Expect.visible(page, Locator.css(sel), { timeout: "0 millis" })),
                    { timeout: "0 millis", label: "hidden-check" }
                  )
                ).pipe(Effect.flip)
              )
              Assert.strictEquals(innerNegErr.assertion, "Expect.not(hidden-check)")
              Assert.strictEquals(innerNegErr.expected, "polled check not to pass")
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),
      Spec.test("fails fast on Promise/thenable returns without retrying, inverting, or unhandled rejections", () =>
        Effect.gen(function*() {
          const expectedMessages = new Set([
            "async boom",
            "direct reject",
            "thenable boom",
            "hostile then",
            "inner reject",
            "getter error"
          ])
          const unhandled = yield* trackUnhandledRejections(expectedMessages)

          const assertPromiseDefect = Effect.fnUntraced(function*(
            effect: Effect.Effect<void, unknown>,
            expectedAttempts: () => number
          ) {
            const exit = yield* Effect.exit(effect)
            Assert.isTrue(Exit.isFailure(exit))
            if (Exit.isFailure(exit)) {
              Assert.isTrue(Cause.hasDies(exit.cause))
              const defect = Cause.squash(exit.cause)
              Assert.instanceOf(defect, TypeError)
              Assert.includes(defect.message, "must not return a Promise")
            }
            Assert.strictEquals(expectedAttempts(), 1)
          })

          yield* Effect.gen(function*() {
            // 1. async returning resolved boolean
            let a1 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a1),
                (async () => true) as unknown as (n: number) => boolean,
                { timeout: "5 seconds" }
              ),
              () => a1
            )

            // 2. async throwing (rejected Promise)
            let a2 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a2),
                (async () => {
                  throw new Error("async boom")
                }) as unknown as (n: number) => void,
                { timeout: "5 seconds" }
              ),
              () => a2
            )

            // 3. Direct Promise.reject
            let a3 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a3),
                (() => Promise.reject(new Error("direct reject"))) as unknown as (n: number) => void,
                { timeout: "5 seconds" }
              ),
              () => a3
            )

            // 4. Custom thenable reads `.then` once and suppresses rejection
            let a4 = 0
            let thenGetterReads = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a4),
                (() => ({
                  // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
                  get then() {
                    thenGetterReads++
                    return (_onOk: unknown, onErr: (reason: unknown) => void) => {
                      onErr(new Error("thenable boom"))
                    }
                  }
                })) as unknown as (n: number) => void,
                { timeout: "5 seconds" }
              ),
              () => a4
            )
            Assert.strictEquals(thenGetterReads, 1)

            // 5. Hostile thenable whose `.then` throws synchronously
            let a5 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a5),
                (() => ({
                  // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
                  then() {
                    throw new Error("hostile then")
                  }
                })) as unknown as (n: number) => void,
                { timeout: "5 seconds" }
              ),
              () => a5
            )

            // 6. Callable function thenable
            let a6 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a6),
                // oxlint-disable-next-line unicorn/no-thenable -- testing thenable rejection
                (() => Object.assign(() => {}, { then: () => {} })) as unknown as (n: number) => void,
                { timeout: "5 seconds" }
              ),
              () => a6
            )

            // 7. Effect succeeding with resolved Promise
            let a7 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a7),
                // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing runtime Promise rejection
                (() => Effect.succeed(Promise.resolve(true))) as unknown as (n: number) => Effect.Effect<boolean>,
                { timeout: "5 seconds" }
              ),
              () => a7
            )

            // 8. Effect succeeding with rejected Promise
            let a8 = 0
            yield* assertPromiseDefect(
              Expect.poll(
                Effect.sync(() => ++a8),
                // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing runtime Promise rejection
                (() => Effect.succeed(Promise.reject(new Error("inner reject")))) as unknown as (
                  n: number
                ) => Effect.Effect<void>,
                { timeout: "5 seconds" }
              ),
              () => a8
            )

            // 9. Expect.not does NOT invert Promise defect into a pass
            let a9 = 0
            yield* assertPromiseDefect(
              Expect.not(
                Expect.poll(
                  Effect.sync(() => ++a9),
                  (async () => true) as unknown as (n: number) => boolean,
                  { timeout: "5 seconds" }
                )
              ),
              () => a9
            )

            // 10. Non-thenable `{ then: 123 }` and throwing `.then` getter do not raise unhandled errors
            // oxlint-disable-next-line unicorn/no-thenable -- testing non-callable then property
            yield* Expect.poll(Effect.succeed(1), (() => ({ then: 123 })) as unknown as (n: number) => void)
            yield* Expect.poll(
              Effect.succeed(1),
              (() => ({
                // oxlint-disable-next-line unicorn/no-thenable -- testing throwing then getter
                get then() {
                  throw new Error("getter error")
                }
              })) as unknown as (n: number) => void
            )

            // Flush microtasks/turn so any unhandledRejection would have fired
            yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
            Assert.equals([...unhandled], [])
          })
        })),
      Spec.test("supports effectful checks, Page/Frame elimination, and Promise rejection in play.expect.poll", () =>
        Effect.gen(function*() {
          let countCalls = 0
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("document.title")) {
              return okStr("Orders")
            }
            if (decl.includes("els.length")) {
              countCalls++
              return okNum(countCalls >= 2 ? 3 : 1)
            }
            return undefined
          })

          const expectedMessages = new Set(["play async boom", "play inner reject"])
          const unhandled = yield* trackUnhandledRejections(expectedMessages)

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const play = yield* Play.make(page)

              // Effectful check using page.title, page.count(...), and custom ExpectedThreshold service
              const fiber = yield* play.expect.poll(
                Effect.succeed("Orders"),
                (expectedTitle) =>
                  Effect.gen(function*() {
                    const title = yield* page.title
                    const items = yield* page.count(Locator.css(".row"))
                    const threshold = yield* ExpectedThreshold
                    return title === expectedTitle && items >= threshold
                  }),
                { interval: "25 millis", label: "orders-ready" }
              ).pipe(Effect.provideService(ExpectedThreshold, 3), Effect.forkChild)
              yield* TestClock.adjust("25 millis")
              yield* Fiber.join(fiber)
              Assert.strictEquals(countCalls, 2)

              // Union sync | Effect callback on play.expect.poll
              let unionStep = 0
              const unionFiber = yield* play.expect.poll(
                Effect.sync(() => ++unionStep),
                (n) => n === 1 ? false : page.title.pipe(Effect.map((t) => t === "Orders")),
                { interval: "20 millis" }
              ).pipe(Effect.forkChild)
              yield* TestClock.adjust("20 millis")
              yield* Fiber.join(unionFiber)
              Assert.strictEquals(unionStep, 2)

              // Effect.fail timeout wraps AssertionError + cause inside PlayError with step label
              const innerErr = new Error("still syncing")
              const failFiber = yield* play.expect.poll(
                Effect.succeed("sync"),
                () => Effect.fail(innerErr),
                { timeout: "40 millis", interval: "20 millis", label: "sync-done" }
              ).pipe(Effect.flip, Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              const playFail = yield* Fiber.join(failFiber)
              Assert.isTrue(Play.isPlayError(playFail))
              Assert.strictEquals(playFail.stepLabel, "sync-done")
              const assertionErr = expectAssertionError(playFail.cause)
              Assert.strictEquals(assertionErr.cause, innerErr)

              // Non-retryable BrowserError in check fails fast on attempt 1 wrapped in PlayError
              const closedErr = new BrowserError.BrowserError({
                reason: new BrowserError.ClosedError({ target: "page" })
              })
              let closedAttempts = 0
              const closedFail = yield* play.expect.poll(
                Effect.sync(() => ++closedAttempts),
                () => Effect.fail(closedErr),
                { timeout: "5 seconds" }
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(closedFail))
              Assert.strictEquals(closedFail.cause, closedErr)
              Assert.strictEquals(closedAttempts, 1)

              // Interruption propagates cleanly (not wrapped in PlayError)
              let intAttempts = 0
              const intExit = yield* Effect.exit(
                play.expect.poll(Effect.sync(() => ++intAttempts), () => Effect.interrupt, { timeout: "5 seconds" })
              )
              Assert.isTrue(Exit.isFailure(intExit))
              if (Exit.isFailure(intExit)) {
                Assert.isTrue(Cause.hasInterruptsOnly(intExit.cause))
              }
              Assert.strictEquals(intAttempts, 1)

              // Promise / Effect<Promise> fails fast on attempt 1 wrapped in PlayError with TypeError cause & no unhandled rejection
              let asyncAttempts = 0
              const asyncFail = yield* play.expect.poll(
                Effect.sync(() => ++asyncAttempts),
                (async () => {
                  throw new Error("play async boom")
                }) as unknown as (n: number) => void,
                { timeout: "5 seconds" }
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(asyncFail))
              Assert.instanceOf(asyncFail.cause, TypeError)
              Assert.includes(asyncFail.cause.message, "must not return a Promise")
              Assert.strictEquals(asyncAttempts, 1)

              let innerPromiseAttempts = 0
              const innerPromiseFail = yield* play.expect.poll(
                Effect.sync(() => ++innerPromiseAttempts),
                // @effect-diagnostics-next-line promiseInEffectSuccess:off intentionally testing runtime Promise rejection
                (() => Effect.succeed(Promise.reject(new Error("play inner reject")))) as unknown as (
                  n: number
                ) => Effect.Effect<void>,
                { timeout: "5 seconds" }
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(innerPromiseFail))
              Assert.instanceOf(innerPromiseFail.cause, TypeError)
              Assert.strictEquals(innerPromiseAttempts, 1)

              yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
              Assert.equals([...unhandled], [])
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),
      Spec.test("resolves Expect.not(Expect.all) single-shot, overrides shorter DefaultTimeout, and rejects throwing count/url predicates under Expect.not", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Runtime.callFunctionOn") {
              const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
              const sel = args[0]?.value?.selector
              if (sel === ".present") return okNum(1)
              if (sel === ".missing") return okNum(0)
            }
            if (cmd.method === "Page.getFrameTree") {
              return {
                result: makeCdpFrameTree({
                  id: "target-1",
                  loaderId: "l1",
                  url: "https://app.test/items",
                  domainAndRegistry: "app.test"
                })
              }
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()

              // 1. Expect.not(Expect.all(...)) passes immediately even when outer timeout < inner timeout
              yield* Expect.not(
                Expect.all(
                  Expect.attached(page, Locator.css(".present"), { timeout: "10 seconds" }),
                  Expect.attached(page, Locator.css(".missing"), { timeout: "10 seconds" })
                ),
                { timeout: "200 millis" }
              )

              // 2. Explicit { timeout } overrides a shorter ambient Browser.DefaultTimeout for inner probe
              let observedTimeout: Duration.Duration | undefined = undefined
              yield* Expect.poll(
                Effect.map(Browser.DefaultTimeout, (t) => {
                  observedTimeout = t
                  return true
                }),
                (ok) => ok,
                { timeout: "10 seconds" }
              ).pipe(Browser.withDefaultTimeout("1 second"))
              Assert.defined(observedTimeout)
              Assert.strictEquals(Duration.toMillis(observedTimeout!), 10_000)

              // 2b. Explicit { timeout: "0 millis" } preserves ambient DefaultTimeout so single-shot probe can complete
              let zeroObservedTimeout: Duration.Duration | undefined = undefined
              yield* Expect.poll(
                Effect.map(Browser.DefaultTimeout, (t) => {
                  zeroObservedTimeout = t
                  return true
                }),
                (ok) => ok,
                { timeout: "0 millis" }
              ).pipe(Browser.withDefaultTimeout("1 second"))
              Assert.defined(zeroObservedTimeout)
              Assert.strictEquals(Duration.toMillis(zeroObservedTimeout!), 1_000)

              // 3. Throwing predicates in Expect.count and Expect.url do NOT falsely pass under Expect.not
              const countErr = yield* Expect.not(
                Expect.count(page, Locator.css(".present"), () => {
                  throw new ReferenceError("count predicate bug")
                }),
                { timeout: "0 millis" }
              ).pipe(Effect.flip)
              Assert.isTrue(Expect.isAssertionError(countErr))
              if (Expect.isAssertionError(countErr)) {
                Assert.includes(countErr.actual ?? "", "count predicate bug")
              }

              const urlErr = yield* Expect.not(
                Expect.url(page, () => {
                  throw new ReferenceError("url predicate bug")
                }),
                { timeout: "0 millis" }
              ).pipe(Effect.flip)
              Assert.isTrue(Expect.isAssertionError(urlErr))
              if (Expect.isAssertionError(urlErr)) {
                Assert.includes(urlErr.actual ?? "", "url predicate bug")
              }
            })
          ).pipe(Effect.provide(mock.layer))
        })),
      Spec.test("probeDisabled and probeEditable delegate to locator isDisabled (case-insensitive, inert ancestor, throwing matches)", () =>
        Effect.gen(function*() {
          const upperAria = makeFakeEditableEl({ tagName: "INPUT", attrs: { "aria-disabled": "TRUE" } })
          const inertAncestor = {
            ...makeFakeEditableEl({ tagName: "INPUT" }),
            closest: (sel: string) => (sel.includes("[inert]") ? {} : null)
          }
          const throwingMatches = {
            ...makeFakeEditableEl({ tagName: "BUTTON" }),
            matches: () => {
              throw new Error("unsupported selector")
            }
          }
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector ?? ""
            if (selector === ".upper") return okObj(runEvaluateAllProbe(decl, [upperAria], []))
            if (selector === ".inert") return okObj(runEvaluateAllProbe(decl, [inertAncestor], []))
            if (selector === ".throw") return okObj(runEvaluateAllProbe(decl, [throwingMatches], []))
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              yield* Expect.disabled(page, Locator.css(".upper"), { timeout: "0 millis" })
              yield* Expect.not(Expect.editable(page, Locator.css(".upper")), { timeout: "0 millis" })
              yield* Expect.disabled(page, Locator.css(".inert"), { timeout: "0 millis" })
              yield* Expect.not(Expect.editable(page, Locator.css(".inert")), { timeout: "0 millis" })
              yield* Expect.enabled(page, Locator.css(".throw"), { timeout: "0 millis" })
            })
          ).pipe(Effect.provide(mock.layer))
        }))
    ])
  })()
])
