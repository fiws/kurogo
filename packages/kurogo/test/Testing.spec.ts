import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Inspectable,
  Layer,
  Option,
  Redacted,
  Schema,
  SchemaTransformation,
  Scope
} from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserError, BrowserPool, Dialog, Intercept, Locator, Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { CdpClient, CdpTransport } from "kurogo/cdp"
import { Dialogs, Expect, Fixture, Network, Play, PlayFixture, Spec } from "kurogo/testing"
import {
  decodeBase64Utf8,
  expectAssertionError,
  getLocatorOp,
  getLocatorSpec,
  makeCdpDialogMock,
  makeCdpFrameInfo,
  makeCdpFrameTree,
  makeCdpNavigationHandler,
  makeMockBrowser,
  type MockCdpHandler,
  okNum,
  okObj,
  okStr,
  probeBody
} from "./fixtures.ts"

class ApiToken extends Context.Service<ApiToken, string>()("test/PlayApiToken") {}
class DecoderConfig extends Context.Service<DecoderConfig, { readonly prefix: string }>()("test/DecoderConfig") {}
class DialogPolicy extends Context.Service<DialogPolicy, string>()("test/DialogPolicy") {}

const OrderPayload = Schema.Struct({
  coupon: Schema.String,
  quantity: Schema.Int
})

const BoardSchema = Schema.Struct({
  count: Schema.Int,
  status: Schema.String
})

const PrefixedString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transformEffect({
      decode: (s) => Effect.map(DecoderConfig, (cfg) => `${cfg.prefix}:${s}`),
      encode: (s) => Effect.succeed(s)
    })
  )
)

const ContextualPayload = Schema.Struct({
  code: PrefixedString
})

const makeNavAndContentHandler = (extra?: MockCdpHandler) => makeCdpNavigationHandler({ handleSetContent: true, extra })

// Verify Play.open with @effect/vitest layer(BrowserPool, { excludeTestServices: true })
const mockPoolLayer = Layer.unwrap(
  Effect.suspend(() => {
    const titleCallsBySession = new Map<string, number>()
    return Effect.map(
      makeMockBrowser(makeNavAndContentHandler((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.title")) {
            const key = cmd.sessionId ?? "root"
            const count = (titleCallsBySession.get(key) ?? 0) + 1
            titleCallsBySession.set(key, count)
            return okStr(count >= 2 ? "Pool Play" : "Loading...")
          }
        }
        return undefined
      })),
      (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
    )
  })
)

// Verify Play.make with @effect/vitest layer(Page.Page)
const mockPageOnlyLayer: Layer.Layer<Page.Page, BrowserError.BrowserError> = Layer.unwrap(
  Effect.map(
    makeMockBrowser((cmd) => {
      if (cmd.method === "Runtime.callFunctionOn") {
        const decl = String(cmd.params?.functionDeclaration ?? "")
        if (decl.includes("document.title")) return okStr("Page Layer Play")
        if (getLocatorOp(cmd.params) === "innerText" || probeBody(decl).includes("innerText")) {
          return okObj({ status: "ok", value: "Frame OK" })
        }
      }
      return undefined
    }),
    (mock) =>
      Page.layerIsolated().pipe(
        Layer.provide(mock.layer)
      )
  )
)

export default Spec.merge([
  Spec.suite("kurogo/testing", [
    Spec.suite("Expect", [
      Spec.test("covers visibility, presence, count, and element state assertions with atomic probes", () =>
        Effect.gen(function*() {
          let bannerVisCalls = 0
          let spinnerVisCalls = 0
          let detachCountCalls = 0
          let listCountCalls = 0
          let enabledCalls = 0
          let checkedCalls = 0
          let focusedCalls = 0

          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const body = probeBody(decl)
            const op = getLocatorOp(cmd.params)
            const selector = getLocatorSpec(cmd.params)?.selector

            // Atomic visibility probe (Expect.visible / Expect.hidden)
            if (body.includes("anyVisible")) {
              if (selector === ".banner") {
                bannerVisCalls++
                return okObj({ count: 1, anyVisible: bannerVisCalls >= 2 })
              }
              if (selector === ".spinner") {
                spinnerVisCalls++
                return okObj({ count: 1, anyVisible: spinnerVisCalls === 1 })
              }
              if (selector === ".missing") {
                return okObj({ count: 0, anyVisible: false })
              }
              if (selector === ".duplicate-vis") {
                return okObj({ count: 2, anyVisible: true })
              }
              if (selector === ".multi-hidden") {
                return okObj({ count: 3, anyVisible: false })
              }
              if (selector === ".always-vis") {
                return okObj({ count: 1, anyVisible: true })
              }
              return okObj({ count: 1, anyVisible: false })
            }

            // Locator.count (Expect.attached / Expect.detached / Expect.count)
            if (op === "count") {
              if (selector === ".single") return okNum(1)
              if (selector === ".many") return okNum(3)
              if (selector === ".none") return okNum(0)
              if (selector === ".detaching") {
                detachCountCalls++
                return okNum(detachCountCalls < 3 ? 1 : 0)
              }
              if (selector === ".growing") {
                listCountCalls++
                return okNum(listCountCalls < 2 ? 1 : 3)
              }
              return okNum(0)
            }

            // Atomic probeDisabled (Expect.enabled / Expect.disabled)
            if (body.includes("__h.isDisabled(els[0])")) {
              if (selector === ".missing") return okObj({ status: "none" })
              if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
              if (selector === ".enabling") {
                enabledCalls++
                return okObj({ status: "ok", value: enabledCalls < 2 })
              }
              if (selector === ".btn-disabled") return okObj({ status: "ok", value: true })
              return okObj({ status: "ok", value: false })
            }

            // Atomic probeChecked (Expect.checked / Expect.unchecked)
            if (body.includes("aria-checked")) {
              if (selector === ".missing") return okObj({ status: "none" })
              if (selector === ".duplicate") return okObj({ status: "multiple", count: 3 })
              if (selector === ".toggle") {
                checkedCalls++
                return okObj({ status: "ok", value: checkedCalls >= 2 })
              }
              if (selector === ".chk-off") return okObj({ status: "ok", value: false })
              return okObj({ status: "ok", value: true })
            }

            // Atomic probeFocused (Expect.focused)
            if (body.includes("activeElement")) {
              if (selector === ".missing") return okObj({ status: "none" })
              if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
              if (selector === ".focusing") {
                focusedCalls++
                return okObj({ status: "ok", value: focusedCalls >= 2 })
              }
              return okObj({ status: "ok", value: false })
            }

            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              // visible: polls until visible
              const visFiber = yield* Expect.visible(page, Locator.css(".banner")).pipe(Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(visFiber)
              Assert.strictEquals(bannerVisCalls, 2)

              // visible: 0 elements fails with Mismatch
              const vis0Fiber = yield* Expect.visible(page, Locator.css(".missing"), { timeout: "50 millis" })
                .pipe(
                  Effect.flip,
                  Effect.forkChild
                )
              yield* TestClock.adjust("60 millis")
              const vis0Err = expectAssertionError(yield* Fiber.join(vis0Fiber))
              Assert.strictEquals(vis0Err.actual, "hidden or not found")

              // visible: >1 elements fails with strict-mode violation
              const visDupFiber = yield* Expect.visible(page, Locator.css(".duplicate-vis"), {
                timeout: "50 millis"
              }).pipe(
                Effect.flip,
                Effect.forkChild
              )
              yield* TestClock.adjust("60 millis")
              const visDupErr = expectAssertionError(yield* Fiber.join(visDupFiber))
              Assert.includes(visDupErr.actual ?? "", "strict mode violation")

              // hidden: 0 elements passes, multiple all-hidden passes, polls visible -> hidden, timeout failure
              yield* page.pipe(Expect.hidden(Locator.css(".missing")))
              yield* Expect.hidden(page, Locator.css(".multi-hidden"))
              const hidFiber = yield* page.pipe(Expect.hidden(Locator.css(".spinner")), Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(hidFiber)
              Assert.strictEquals(spinnerVisCalls, 2)

              const hidFailFiber = yield* Expect.hidden(page, Locator.css(".always-vis"), {
                timeout: "50 millis"
              }).pipe(
                Effect.flip,
                Effect.forkChild
              )
              yield* TestClock.adjust("60 millis")
              const hidFailErr = expectAssertionError(yield* Fiber.join(hidFailFiber))
              Assert.strictEquals(hidFailErr.actual, "visible")

              // attached (1 & >1) and detached (0, polling 1 -> 0, timeout failure)
              yield* Expect.attached(page, Locator.css(".single"))
              yield* page.pipe(Expect.attached(Locator.css(".many")))
              yield* Expect.detached(page, Locator.css(".none"))

              const detachFiber = yield* page.pipe(Expect.detached(Locator.css(".detaching")), Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(detachFiber)
              Assert.strictEquals(detachCountCalls, 3)

              const detachFailFiber = yield* Expect.detached(page, Locator.css(".single"), {
                timeout: "50 millis"
              }).pipe(
                Effect.flip,
                Effect.forkChild
              )
              yield* TestClock.adjust("60 millis")
              const detachFailErr = expectAssertionError(yield* Fiber.join(detachFailFiber))
              Assert.strictEquals(detachFailErr.actual, "1 matching element")

              // count: exact number, predicate polling, predicate throw, and mismatch failure
              yield* Expect.count(page, Locator.css(".many"), 3)
              const countFiber = yield* page.pipe(
                Expect.count(Locator.css(".growing"), (n) => n >= 2),
                Effect.forkChild
              )
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(countFiber)
              Assert.strictEquals(listCountCalls, 2)

              const countThrowFiber = yield* Expect.count(
                page,
                Locator.css(".many"),
                () => {
                  throw new Error("bad predicate")
                },
                { timeout: "50 millis" }
              ).pipe(Effect.flip, Effect.forkChild)
              yield* TestClock.adjust("60 millis")
              const countThrowErr = expectAssertionError(yield* Fiber.join(countThrowFiber))
              Assert.includes(countThrowErr.actual ?? "", "bad predicate")
              Assert.instanceOf(countThrowErr.cause, Error)

              // enabled / disabled / checked / unchecked / focused
              const enFiber = yield* page.pipe(Expect.enabled(Locator.css(".enabling")), Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(enFiber)
              yield* page.pipe(Expect.disabled(Locator.css(".btn-disabled")))

              const chkFiber = yield* Expect.checked(page, Locator.css(".toggle")).pipe(Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(chkFiber)
              yield* page.pipe(Expect.unchecked(Locator.css(".chk-off")))

              const focFiber = yield* page.pipe(Expect.focused(Locator.css(".focusing")), Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(focFiber)

              // Strict mode failures (0 & >1) on state assertions
              for (
                const assertion of [
                  Expect.enabled(page, Locator.css(".missing"), { timeout: "0 millis" }),
                  Expect.checked(page, Locator.css(".duplicate"), { timeout: "0 millis" }),
                  Expect.focused(page, Locator.css(".missing"), { timeout: "0 millis" })
                ]
              ) {
                const err = yield* Effect.flip(assertion)
                Assert.isTrue(Expect.isAssertionError(err))
              }
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("covers text, containsText, texts, value, attribute, className, url, and title assertions", () =>
        Effect.gen(function*() {
          let textCalls = 0
          let urlValue = "https://app.test/loading"
          let titleValue = "  Checkout  "

          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const body = probeBody(decl)
            const op = getLocatorOp(cmd.params)
            const selector = getLocatorSpec(cmd.params)?.selector

            if (decl.includes("window.location.href")) {
              return okStr(urlValue)
            }
            if (decl.includes("document.title")) {
              return okStr(titleValue)
            }
            // Locator.allInnerTexts MUST be checked before probeInnerText
            if (op === "allInnerTexts") {
              if (selector === ".items") return okObj(["  Alpha ", "Beta 2"])
              if (selector === ".empty-list") return okObj([])
              return okObj(["OnlyOne"])
            }
            // probeInnerText
            if (body.includes("el.innerText ?? \"\"")) {
              if (selector === ".counter") {
                textCalls++
                return okObj({ status: "ok", value: textCalls < 3 ? "  Count: 1  " : "  Count: 42  " })
              }
              if (selector === ".duplicate") {
                return okObj({ status: "multiple", count: 2 })
              }
              return okObj({ status: "ok", value: "Hello World" })
            }
            // probeInputValue
            if (body.includes("el.value")) {
              if (selector === ".padded") return okObj({ status: "ok", value: " ada " })
              return okObj({ status: "ok", value: "ada@example.com" })
            }
            // probeAttribute
            if (body.includes("getAttribute(attrName)")) {
              const args = (cmd.params?.arguments as Array<{ value?: unknown }>) ?? []
              const attrName = String(args[1]?.value ?? "")
              if (attrName === "class") {
                if (selector === ".no-class") return okObj({ status: "ok", value: null })
                return okObj({ status: "ok", value: "btn active primary" })
              }
              if (attrName === "data-missing") return okObj({ status: "ok", value: null })
              if (attrName === "data-padded") return okObj({ status: "ok", value: " spaced " })
              return okObj({ status: "ok", value: "val-123" })
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              // text: trimmed string + RegExp with /g and /y flags across retries without mutating lastIndex
              const counter = Locator.css(".counter").pipe(Locator.describe("Counter"))
              const globalRe = /Count:\s*42/g
              globalRe.lastIndex = 5
              const textFiber = yield* Expect.text(page, counter, globalRe).pipe(Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(textFiber)
              Assert.strictEquals(textCalls, 3)
              Assert.strictEquals(globalRe.lastIndex, 5)
              yield* page.pipe(Expect.text(counter, "Count: 42"))

              const stickyMatchRe = /Hello/y
              stickyMatchRe.lastIndex = 3
              yield* Expect.text(page, Locator.css(".msg"), stickyMatchRe)
              Assert.strictEquals(stickyMatchRe.lastIndex, 3)

              const stickyNoMatchRe = /World/y
              stickyNoMatchRe.lastIndex = 6
              const stickyErr = yield* Expect.text(page, Locator.css(".msg"), stickyNoMatchRe, {
                timeout: "0 millis"
              }).pipe(
                Effect.flip
              )
              Assert.isTrue(Expect.isAssertionError(stickyErr))
              Assert.strictEquals(stickyNoMatchRe.lastIndex, 6)

              // text: strict mode >1 violation
              const dupErr = expectAssertionError(
                yield* Expect.text(page, Locator.css(".duplicate"), "x", { timeout: "0 millis" }).pipe(
                  Effect.flip
                )
              )
              Assert.includes(dupErr.actual ?? "", "strict mode violation")

              // containsText: substring, RegExp, mismatch
              yield* page.pipe(Expect.containsText(Locator.css(".msg"), "World"))
              yield* Expect.containsText(page, Locator.css(".msg"), /hello/i)
              const containsErr = yield* Expect.containsText(page, Locator.css(".msg"), "Missing", {
                timeout: "0 millis"
              }).pipe(
                Effect.flip
              )
              Assert.isTrue(Expect.isAssertionError(containsErr))

              // texts: ordered strings + RegExp, empty [], length mismatch, order mismatch
              yield* Expect.texts(page, Locator.css(".items"), ["Alpha", /^Beta \d+$/])
              yield* page.pipe(Expect.texts(Locator.css(".empty-list"), []))
              const lenErr = yield* Expect.texts(page, Locator.css(".items"), ["Alpha"], {
                timeout: "0 millis"
              }).pipe(
                Effect.flip
              )
              Assert.isTrue(Expect.isAssertionError(lenErr))
              const orderErr = yield* Expect.texts(page, Locator.css(".items"), ["Beta 2", "Alpha"], {
                timeout: "0 millis"
              }).pipe(Effect.flip)
              Assert.isTrue(Expect.isAssertionError(orderErr))

              // value: exact untrimmed equality & RegExp
              yield* page.pipe(Expect.value(Locator.css("input"), "ada@example.com"))
              yield* Expect.value(page, Locator.css("input"), /@example\.com$/)
              yield* Expect.value(page, Locator.css(".padded"), " ada ")
              const untrimmedValErr = yield* Expect.value(page, Locator.css(".padded"), "ada", {
                timeout: "0 millis"
              }).pipe(
                Effect.flip
              )
              Assert.isTrue(Expect.isAssertionError(untrimmedValErr))

              // attribute: string (untrimmed), RegExp, null (absent passes, present fails), missing against string
              yield* page.pipe(Expect.attribute(Locator.css(".btn"), "data-id", "val-123"))
              yield* Expect.attribute(page, Locator.css(".btn"), "data-id", /^val-\d+$/)
              yield* Expect.attribute(page, Locator.css(".btn"), "data-missing", null)
              yield* Expect.attribute(page, Locator.css(".btn"), "data-padded", " spaced ")
              const attrTrimErr = yield* Expect.attribute(page, Locator.css(".btn"), "data-padded", "spaced", {
                timeout: "0 millis"
              }).pipe(Effect.flip)
              Assert.isTrue(Expect.isAssertionError(attrTrimErr))

              const attrPresentErr = expectAssertionError(
                yield* Expect.attribute(page, Locator.css(".btn"), "data-id", null, {
                  timeout: "0 millis"
                }).pipe(Effect.flip)
              )
              Assert.strictEquals(attrPresentErr.actual, "\"val-123\"")

              const attrMissingErr = expectAssertionError(
                yield* Expect.attribute(page, Locator.css(".btn"), "data-missing", "yes", {
                  timeout: "0 millis"
                }).pipe(Effect.flip)
              )
              Assert.strictEquals(attrMissingErr.actual, "null")

              // className: exact token, partial non-match, RegExp, missing class attr
              yield* page.pipe(Expect.className(Locator.css(".btn"), "active"))
              yield* Expect.className(page, Locator.css(".btn"), /active\s+primary/)
              const partialClassErr = yield* Expect.className(page, Locator.css(".btn"), "act", {
                timeout: "0 millis"
              }).pipe(
                Effect.flip
              )
              Assert.isTrue(Expect.isAssertionError(partialClassErr))
              const noClassErr = yield* Expect.className(page, Locator.css(".no-class"), "btn", {
                timeout: "0 millis"
              }).pipe(
                Effect.flip
              )
              Assert.isTrue(Expect.isAssertionError(noClassErr))

              // title: trimmed string & RegExp
              yield* Expect.title(page, "Checkout")
              yield* Expect.title(page, /Check/)
              titleValue = "Other"
              const titleErr = yield* Expect.title(page, "Checkout", { timeout: "0 millis" }).pipe(Effect.flip)
              Assert.isTrue(Expect.isAssertionError(titleErr))

              // url: exact string, RegExp (polling), predicate, unparseable URL, thrown predicate error
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)
              const urlFiber = yield* Expect.url(page, /\/orders\/\d+/).pipe(Effect.forkChild)
              yield* Effect.yieldNow
              urlValue = "https://app.test/orders/42?tab=items"
              mock.pushEvent(
                "Page.frameNavigated",
                {
                  frame: makeCdpFrameInfo({
                    id: pageId,
                    loaderId: "loader-2",
                    url: urlValue,
                    domainAndRegistry: "app.test"
                  })
                },
                sessionId
              )
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(urlFiber)

              yield* Expect.url(page, "https://app.test/orders/42?tab=items")
              yield* Expect.url(page, (u) => u.pathname === "/orders/42" && u.searchParams.get("tab") === "items")

              const predThrowErr = expectAssertionError(
                yield* Expect.url(
                  page,
                  () => {
                    throw new Error("url predicate boom")
                  },
                  { timeout: "0 millis" }
                ).pipe(Effect.flip)
              )
              Assert.includes(predThrowErr.actual ?? "", "url predicate boom")
              Assert.instanceOf(predThrowErr.cause, Error)

              // Unparseable URL treated as mismatch rather than throwing
              urlValue = "not a valid url"
              mock.pushEvent(
                "Page.frameNavigated",
                { frame: makeCdpFrameInfo({ id: pageId, loaderId: "loader-3", url: urlValue, securityOrigin: "" }) },
                sessionId
              )
              const waitInvalidUrl = yield* Expect.url(page, "not a valid url").pipe(Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(waitInvalidUrl)
              const invalidUrlErr = expectAssertionError(
                yield* Expect.url(page, (u) => u.protocol === "https:", { timeout: "0 millis" }).pipe(Effect.flip)
              )
              Assert.strictEquals(invalidUrlErr.actual, "\"not a valid url\"")
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("verifies guards, AssertionError.message formatting, and Expect.not polling/timeout/strictness", () =>
        Effect.gen(function*() {
          let spinnerCalls = 0
          let detachedCalls = 0

          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const body = probeBody(String(cmd.params?.functionDeclaration ?? ""))
            const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
            const selector = args[0]?.value?.selector

            if (body.includes("anyVisible")) {
              if (selector === ".spinner") {
                spinnerCalls++
                return okObj({ count: 1, anyVisible: spinnerCalls === 1 })
              }
              if (selector === ".detached") {
                detachedCalls++
                return okObj({ count: 0, anyVisible: false })
              }
              return okObj({ count: 1, anyVisible: true })
            }
            if (body.includes("__h.isDisabled(els[0])")) {
              if (selector === ".missing") return okObj({ status: "none" })
              if (selector === ".duplicate") return okObj({ status: "multiple", count: 2 })
              return okObj({ status: "ok", value: false })
            }
            return undefined
          })

          // Guards & AssertionError.message formatting
          Assert.isFalse(Expect.isAssertion(Effect.void))
          Assert.isFalse(Expect.isAssertion(null))

          const errBoth = new Expect.AssertionError({
            assertion: "Expect.text",
            expected: "text \"ok\"",
            actual: "\"no\"",
            description: "Submit",
            selector: "button.submit",
            duration: "100ms"
          })
          Assert.isTrue(Expect.isAssertionError(errBoth))
          Assert.isFalse(Expect.isAssertionError(new Error("nope")))
          Assert.includes(errBoth.message, "Expect.text [Submit] (\"button.submit\") failed after 100ms")
          Assert.includes(errBoth.message, "Expected: text \"ok\"")
          Assert.includes(errBoth.message, "Received: \"no\"")

          const errDescOnly = new Expect.AssertionError({
            assertion: "Expect.visible",
            expected: "visible",
            description: "Hero"
          })
          Assert.includes(errDescOnly.message, "Expect.visible [Hero] failed")

          const errSelOnly = new Expect.AssertionError({
            assertion: "Expect.visible",
            expected: "visible",
            selector: ".hero"
          })
          Assert.includes(errSelOnly.message, "Expect.visible (\".hero\") failed")

          const errNeither = new Expect.AssertionError({ assertion: "Expect.url", expected: "URL" })
          Assert.strictEquals(errNeither.message, "Expect.url failed\n  Expected: URL")

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()

              Assert.isTrue(Expect.isAssertion(Expect.visible(page, Locator.css(".spinner"))))

              // Expect.not: polls until hidden, passes on detached element, data-first & data-last
              const notVisFiber = yield* Expect.not(Expect.visible(page, Locator.css(".spinner"))).pipe(
                Effect.forkChild
              )
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(notVisFiber)
              Assert.strictEquals(spinnerCalls, 2)

              yield* Expect.visible(page, Locator.css(".detached")).pipe(Expect.not())
              Assert.strictEquals(detachedCalls, 1)

              // Option merging: inner timeout preserved unless outer overrides
              const innerTimeoutFiber = yield* Expect.visible(page, Locator.css(".always"), {
                timeout: "100 millis"
              }).pipe(
                Expect.not(),
                Effect.flip,
                Effect.forkChild
              )
              yield* TestClock.adjust("110 millis")
              Assert.strictEquals(expectAssertionError(yield* Fiber.join(innerTimeoutFiber)).duration, "100ms")

              const overrideTimeoutFiber = yield* Expect.visible(page, Locator.css(".always"), {
                timeout: "5 seconds"
              }).pipe(
                Expect.not({ timeout: "60 millis" }),
                Effect.flip,
                Effect.forkChild
              )
              yield* TestClock.adjust("70 millis")
              Assert.strictEquals(expectAssertionError(yield* Fiber.join(overrideTimeoutFiber)).duration, "60ms")

              // Strict element present & mismatched passes under Expect.not; 0 or >1 still fails
              yield* Expect.not(Expect.disabled(page, Locator.css(".btn")))
              const missingNotErr = expectAssertionError(
                yield* Expect.not(
                  Expect.disabled(
                    page,
                    Locator.css(".missing").pipe(Locator.describe("Missing submit")),
                    { timeout: "0 millis" }
                  )
                ).pipe(Effect.flip)
              )
              Assert.includes(missingNotErr.message, "Missing submit")
              Assert.includes(missingNotErr.actual ?? "", "0 matching elements")

              const dupNotErr = expectAssertionError(
                yield* Expect.not(Expect.disabled(page, Locator.css(".duplicate"), { timeout: "0 millis" })).pipe(
                  Effect.flip
                )
              )
              Assert.includes(dupNotErr.actual ?? "", "strict mode violation")
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("handles Expect.poll query retryability, non-retryable fail-fast, and timeout boundaries (0ms, override, infinity)", () =>
        Effect.gen(function*() {
          // boolean timeout with custom label & explicit timeout overriding Browser.withDefaultTimeout
          const boolTimeoutFiber = yield* Expect.poll(
            Effect.succeed(0),
            (n) => n > 0,
            { timeout: "80 millis", label: "positive check" }
          ).pipe(Browser.withDefaultTimeout("10 seconds"), Effect.flip, Effect.forkChild)
          yield* TestClock.adjust("90 millis")
          const boolTimeoutErr = yield* Fiber.join(boolTimeoutFiber)
          Assert.isTrue(Expect.isAssertionError(boolTimeoutErr))
          Assert.strictEquals(boolTimeoutErr.assertion, "positive check")
          Assert.strictEquals(boolTimeoutErr.duration, "80ms")

          // Retryable errors in query: SchemaError, TimeoutError, StrictModeError, transient CDP & BiDi ProtocolError
          const retryableErrors: Array<unknown> = [
            Schema.decodeUnknownExit(Schema.Int)("not-an-int").pipe(
              Exit.match({ onFailure: (c) => Cause.squash(c), onSuccess: () => undefined })
            ),
            new BrowserError.BrowserError({
              reason: new BrowserError.TimeoutError({ operation: "op", duration: "10ms" })
            }),
            new BrowserError.BrowserError({
              reason: new BrowserError.StrictModeError({ selector: ".x", count: 2 })
            }),
            new BrowserError.BrowserError({
              reason: new BrowserError.ProtocolError({
                method: "Runtime.callFunctionOn",
                description: "Cannot find context with specified id"
              })
            }),
            new BrowserError.BrowserError({
              reason: new BrowserError.ProtocolError({
                method: "script.callFunction",
                code: "no such frame",
                description: "Browsing context has been discarded"
              })
            })
          ]
          let retryIdx = 0
          const retryFiber = yield* Expect.poll(
            Effect.suspend(() =>
              retryIdx < retryableErrors.length ? Effect.fail(retryableErrors[retryIdx++]) : Effect.succeed("recovered")
            ),
            (v) => v === "recovered",
            { interval: "10 millis", timeout: "1 second" }
          ).pipe(Effect.forkChild)
          for (let i = 0; i < retryableErrors.length; i++) {
            yield* TestClock.adjust("10 millis")
          }
          yield* Fiber.join(retryFiber)
          Assert.strictEquals(retryIdx, retryableErrors.length)

          // Non-retryable query error fails immediately without retrying
          let nonRetryAttempts = 0
          const closedErr = new BrowserError.BrowserError({ reason: new BrowserError.ClosedError({ target: "page" }) })
          const immediateClosed = yield* Expect.poll(
            Effect.suspend(() => {
              nonRetryAttempts++
              return Effect.fail(closedErr)
            }),
            () => true,
            { timeout: "5 seconds" }
          ).pipe(Effect.flip)
          Assert.strictEquals(immediateClosed, closedErr)
          Assert.strictEquals(nonRetryAttempts, 1)

          // timeout: "0 millis" runs exactly once without sleeping
          let zeroAttempts = 0
          const zeroErr = yield* Expect.poll(
            Effect.sync(() => ++zeroAttempts),
            () => false,
            { timeout: "0 millis" }
          ).pipe(Effect.flip)
          Assert.isTrue(Expect.isAssertionError(zeroErr))
          Assert.strictEquals(zeroAttempts, 1)
          Assert.strictEquals(zeroErr.duration, "0")

          // timeout: Duration.infinity polls indefinitely until match
          let infAttempts = 0
          const infFiber = yield* Expect.poll(
            Effect.sync(() => ++infAttempts),
            (n) => n === 4,
            { timeout: Duration.infinity, interval: "20 millis" }
          ).pipe(Effect.forkChild)
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* TestClock.adjust("20 millis")
          yield* Fiber.join(infFiber)
          Assert.strictEquals(infAttempts, 4)
        })).pipe(Spec.provide(Fixture.testClock()))
    ]),

    Spec.suite("Network", [
      Spec.test("preserves native pushdown in Fetch.enable for define(method/RegExp/resourceType/predicate) and implements Pipeable/Inspectable", () =>
        Effect.gen(function*() {
          const fetchEnableParams: Array<Record<string, unknown>> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Fetch.enable") {
              fetchEnableParams.push(cmd.params ?? {})
              return { result: {} }
            }
            return undefined
          })

          const CreateOrder = Network.define("CreateOrder", {
            method: "post",
            url: "https://app.test/api/orders*",
            resourceType: "fetch",
            predicate: (req) => req.url.includes("v2")
          })
          const regexWithTypeUrl = /\/api\/items\/\d+/g
          regexWithTypeUrl.lastIndex = 7
          const RegexWithType = Network.define("RegexWithType", {
            url: regexWithTypeUrl,
            resourceType: ["fetch", "xhr"]
          })

          Assert.isTrue(Network.isRequestDef(CreateOrder))
          Assert.isFalse(Network.isRequestDef({ name: "fake" }))
          Assert.strictEquals(CreateOrder.pipe((d) => d.name), "CreateOrder")
          Assert.equals(CreateOrder.toJSON(), {
            _id: "kurogo/testing/Network/RequestDef",
            name: "CreateOrder",
            method: "post"
          })
          Assert.includes(Inspectable.toStringUnknown(CreateOrder), "CreateOrder")

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)

              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [CreateOrder, RegexWithType] })
                  yield* play.run(
                    Effect.sync(() => {
                      // Wrong method -> should NOT be held by CreateOrder
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "wrong-method",
                          request: { url: "https://app.test/api/orders?v2=1", method: "GET", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                      // Fails predicate -> should NOT be held by CreateOrder
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "wrong-pred",
                          request: { url: "https://app.test/api/orders?v1=1", method: "POST", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                      // Matches CreateOrder (case-insensitive method + predicate)
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "ok-order",
                          request: { url: "https://app.test/api/orders?v2=1", method: "POST", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                      // Matches RegexWithType (RegExp + resourceType)
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "ok-item",
                          request: { url: "https://app.test/api/items/99", method: "GET", headers: {} },
                          frameId: pageId,
                          resourceType: "XHR"
                        },
                        sessionId
                      )
                    }),
                    "fire requests"
                  )
                  yield* play.network.expectExact([CreateOrder, RegexWithType])
                  yield* play.network.fulfillJson(CreateOrder, { id: 1 })
                  yield* play.network.fulfillJson(RegexWithType, { id: 99 })
                  yield* play.network.expectNone()
                })
              )
            })
          ).pipe(Effect.provide(mock.layer))

          // Verify caller-owned RegExp.lastIndex was never mutated
          Assert.strictEquals(regexWithTypeUrl.lastIndex, 7)

          // Verify Fetch.enable pushed down native urlPattern and resourceType (NOT bare wildcard {})
          Assert.greaterThan(fetchEnableParams.length, 0)
          const allPatterns = fetchEnableParams.flatMap(
            (p) => (p.patterns as Array<Record<string, unknown>> | undefined) ?? []
          )
          Assert.isTrue(
            allPatterns.some((pat) =>
              pat.urlPattern === "*://*/api/orders*" || String(pat.urlPattern ?? "").includes("/api/orders")
            ),
            `expected urlPattern pushdown in Fetch.enable, got: ${JSON.stringify(allPatterns)}`
          )
          Assert.isTrue(
            allPatterns.some((pat) => pat.resourceType === "Fetch" || pat.resourceType === "XHR"),
            `expected resourceType pushdown in Fetch.enable, got: ${JSON.stringify(allPatterns)}`
          )
        })),

      Spec.test("runs Play end-to-end with hold, expectExact (Schema body), fulfillJson, fluent expect, poll, and expectNone", () =>
        Effect.gen(function*() {
          let currentStatus = "idle"
          const fulfilledBodies: Array<string> = []
          const fulfilledDeferred = yield* Deferred.make<void>()

          const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd, pushEvent) => {
            if (cmd.method === "Fetch.fulfillRequest") {
              fulfilledBodies.push(decodeBase64Utf8(cmd.params?.body))
              currentStatus = "confirmed:ord_123"
              Deferred.doneUnsafe(fulfilledDeferred, Effect.void)
              return { result: {} }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const body = probeBody(decl)
              if (getLocatorOp(cmd.params) === "actionPoint") {
                return okObj({ status: "ok", point: { x: 10, y: 10 } })
              }
              if (body.includes("__h.isDisabled(els[0])")) {
                return okObj({ status: "ok", value: currentStatus === "submitting" })
              }
              if (body.includes("el.innerText ?? \"\"")) {
                return okObj({ status: "ok", value: currentStatus })
              }
              if (decl.includes("board-snapshot")) {
                return okObj({ count: 1, status: currentStatus })
              }
            }
            if (cmd.method === "Input.dispatchMouseEvent" && cmd.params?.type === "mouseReleased") {
              currentStatus = "submitting"
              const sessionId = cmd.sessionId
              queueMicrotask(() => {
                pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: "req-order-1",
                    request: {
                      url: "https://app.test/api/orders?dryRun=false",
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      postData: JSON.stringify({ coupon: "SAVE10", quantity: 2 })
                    },
                    frameId: "target-1",
                    resourceType: "Fetch"
                  },
                  sessionId
                )
              })
              return { result: {} }
            }
            return undefined
          }))

          const submitBtn = Locator.css("button.submit").pipe(Locator.describe("Submit button"))
          const statusText = Locator.css(".status").pipe(Locator.describe("Order status"))
          const CreateOrder = Network.define("CreateOrder", {
            method: "POST",
            url: "**/api/orders*",
            body: OrderPayload
          })

          const capturedCoupons: Array<string> = []

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const play = yield* Play.make(page, {
                url: "https://app.test/checkout",
                routes: Intercept.route(
                  "**/api/health",
                  () => Effect.map(ApiToken, (token) => Intercept.jsonUnsafe({ token }))
                ),
                hold: [CreateOrder],
                failOnPageError: true
              })
              Assert.isTrue(Play.isPlay(play))
              Assert.isFalse(Play.isPlay({}))

              yield* play.click(submitBtn)
              yield* play.expect(submitBtn).toBeDisabled()
              yield* play.network.expectExact(CreateOrder, (req) => {
                Assert.strictEquals(req.body.coupon, "SAVE10")
                Assert.strictEquals(req.body.quantity, 2)
                Assert.strictEquals(req.searchParams.get("dryRun"), "false")
                capturedCoupons.push(req.body.coupon)
              })
              yield* play.network.fulfillJson(CreateOrder, { orderId: "ord_123" })
              yield* play.expect(statusText).toHaveText("confirmed:ord_123")
              yield* play.expect.poll(
                play.page.evaluate(BoardSchema, () => ({ count: 0, status: "board-snapshot" })),
                (board) => {
                  Assert.strictEquals(board.count, 1)
                  Assert.strictEquals(board.status, "confirmed:ord_123")
                }
              )
              yield* play.network.expectNone()
              yield* play.expect.noPageErrors()
              yield* play.expect.noConsoleErrors()
              Assert.greaterThan(play.transcript.length, 0)
              Assert.equals(play.pageErrors, [])
              Assert.equals(play.consoleErrors, [])
            })
          ).pipe(
            Effect.provideService(ApiToken, "secret-token"),
            Effect.provide(mock.layer)
          )

          yield* Deferred.await(fulfilledDeferred)
          Assert.equals(capturedCoupons, ["SAVE10"])
          Assert.strictEquals(fulfilledBodies.length, 1)
          Assert.equals(JSON.parse(fulfilledBodies[0]), { orderId: "ord_123" })
        })),

      Spec.test("covers play.network.mock, expect (inspected skipping, effectful check, timeout), expectExact overloads, resolve, abort, proceed, and fulfillJson", () =>
        Effect.gen(function*() {
          const fetchActions: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (
              cmd.method === "Fetch.fulfillRequest" ||
              cmd.method === "Fetch.failRequest" ||
              cmd.method === "Fetch.continueRequest"
            ) {
              fetchActions.push({ method: cmd.method, params: cmd.params ?? {} })
              return { result: {} }
            }
            return undefined
          })

          const ReqA = Network.define("ReqA", { method: "POST", url: "**/api/a*" })
          const ReqB = Network.define("ReqB", { method: "GET", url: "**/api/b*" })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)
              const fire = (requestId: string, url: string, method = "POST", postData?: string) =>
                Effect.sync(() => {
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId,
                      request: { url, method, headers: {}, ...(postData !== undefined ? { postData } : {}) },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                })

              const seenA: Array<string> = []

              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.network.mock(
                    Intercept.route(
                      "**/api/mocked",
                      () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ token: t }))
                    )
                  )
                  yield* play.network.hold(ReqA, ReqB)
                  yield* play.run(
                    Effect.all([
                      fire("m-1", "https://app.test/api/mocked", "GET"),
                      fire("a-1", "https://app.test/api/a?n=1", "POST", "body-1"),
                      fire("b-1", "https://app.test/api/b", "GET"),
                      fire("a-2", "https://app.test/api/a?n=2", "POST", "body-2")
                    ], { discard: true }),
                    "fire mocked + A1 + B1 + A2"
                  )
                  yield* play.network.expect(ReqA, (req) =>
                    Effect.map(ApiToken, (tok) => {
                      Assert.strictEquals(tok, "tok-1")
                      Assert.strictEquals(Option.getOrUndefined(req.body), "body-1")
                      seenA.push(req.searchParams.get("n") ?? "")
                    }))
                  yield* play.network.expect(ReqA, (req) => {
                    Assert.strictEquals(Option.getOrUndefined(req.body), "body-2")
                    seenA.push(req.searchParams.get("n") ?? "")
                  })
                  yield* play.network.expectExact([ReqB, ReqA, ReqA])
                  yield* play.network.resolve(
                    ReqA,
                    (req) => Intercept.jsonUnsafe({ resolved: req.searchParams.get("n") })
                  )
                  yield* play.network.resolve(
                    ReqA,
                    (req) => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t, n: req.searchParams.get("n") }))
                  )
                  yield* play.network.resolve(ReqB, Intercept.jsonUnsafe({ b: true }))
                  yield* play.network.expectExact([])
                  yield* play.network.expectNone()

                  yield* play.run(
                    Effect.all([
                      fire("a-3", "https://app.test/api/a?n=3", "POST"),
                      fire("b-2", "https://app.test/api/b?x=1", "GET"),
                      fire("b-3", "https://app.test/api/b?x=2", "GET"),
                      fire("b-4", "https://app.test/api/b?x=3", "GET")
                    ], { discard: true }),
                    "fire 4 more"
                  )
                  yield* play.network.resolve(ReqA, Intercept.abort())
                  yield* play.network.resolve(ReqB, Intercept.abort("timed-out"))
                  yield* play.network.resolve(ReqB, Intercept.proceed())
                  yield* play.network.resolve(
                    ReqB,
                    Intercept.proceed({ url: "https://app.test/api/b-override", method: "PUT" })
                  )
                  yield* play.network.expectNone()

                  yield* play.run(fire("b-5", "https://app.test/api/b?single=1", "GET"), "fire single B")
                  yield* play.network.expectExact(ReqB, { timeout: "1 second" })
                  yield* play.network.fulfillJson(ReqB, { ok: true }, { status: 201 })
                })
              )

              Assert.equals(seenA, ["1", "2"])

              const fails = fetchActions.filter((a) => a.method === "Fetch.failRequest")
              Assert.strictEquals(fails.length, 2)
              Assert.strictEquals(fails[0].params.errorReason, "BlockedByClient")
              Assert.strictEquals(fails[1].params.errorReason, "TimedOut")

              const conts = fetchActions.filter((a) => a.method === "Fetch.continueRequest")
              Assert.strictEquals(conts.length, 2)
              Assert.strictEquals(conts[1].params.url, "https://app.test/api/b-override")
              Assert.strictEquals(conts[1].params.method, "PUT")

              // fulfillJson is lazy: circular object fails inside Effect with AssertionError, NOT sync throw
              const circular: Record<string, unknown> = {}
              circular.self = circular
              const circErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [ReqA] })
                  const lazyStep = play.network.fulfillJson(ReqA, circular)
                  return yield* lazyStep
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(circErr))
              Assert.isTrue(Expect.isAssertionError(circErr.cause))

              // resolve callback sync throw -> AssertionError (guarded, not defect)
              const resolveThrowErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [ReqA] })
                  yield* play.run(fire("a-throw", "https://app.test/api/a", "POST"), "fire")
                  return yield* play.network.resolve(ReqA, () => {
                    throw new Error("resolve callback crash")
                  })
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(resolveThrowErr))
              Assert.includes(expectAssertionError(resolveThrowErr.cause).actual ?? "", "resolve callback crash")

              // expectNone fails when held requests remain pending
              const expectNoneErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [ReqA] })
                  yield* play.run(fire("a-left", "https://app.test/api/a", "POST"), "fire")
                  yield* play.network.expect(ReqA)
                  return yield* play.network.expectNone()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(expectNoneErr))
              Assert.includes(expectAssertionError(expectNoneErr.cause).actual ?? "", "ReqA")

              // expect timeout includes pending queue; expectExact timeout includes duration
              const expectReady = yield* Deferred.make<void>()
              const expectTimeoutFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [ReqA, ReqB] })
                  yield* play.run(fire("b-only", "https://app.test/api/b", "GET"), "fire B only")
                  yield* play.network.expect(ReqB)
                  yield* play.run(Deferred.succeed(expectReady, undefined), "signal ready")
                  return yield* play.network.expect(ReqA, { timeout: "50 millis" })
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(expectReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("60 millis")
              const expectTimeoutErr = yield* Fiber.join(expectTimeoutFiber)
              Assert.isTrue(Play.isPlayError(expectTimeoutErr))
              Assert.includes(expectAssertionError(expectTimeoutErr.cause).actual ?? "", "ReqB")

              const exactReady = yield* Deferred.make<void>()
              const exactTimeoutFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [ReqA] })
                  yield* play.run(Deferred.succeed(exactReady, undefined), "signal ready")
                  return yield* play.network.expectExact(ReqA, { timeout: "50 millis" })
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(exactReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("60 millis")
              const exactTimeoutErr = yield* Fiber.join(exactTimeoutFiber)
              Assert.isTrue(Play.isPlayError(exactTimeoutErr))
              Assert.strictEquals(expectAssertionError(exactTimeoutErr.cause).duration, "50ms")
            })
          ).pipe(
            Effect.provideService(ApiToken, "tok-1"),
            Effect.provide(mock.layer)
          )
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("handles decodeMatchedRequest errors (empty, invalid JSON, schema mismatch) and DecodingServices", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser()
          const TypedReq = Network.define("TypedReq", {
            method: "POST",
            url: "**/api/typed",
            body: OrderPayload
          })
          const CtxReq = Network.define("CtxReq", {
            method: "POST",
            url: "**/api/ctx",
            body: ContextualPayload
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)
              const fire = (requestId: string, url: string, postData?: string) =>
                Effect.sync(() => {
                  mock.pushEvent(
                    "Fetch.requestPaused",
                    {
                      requestId,
                      request: { url, method: "POST", headers: {}, ...(postData !== undefined ? { postData } : {}) },
                      frameId: pageId,
                      resourceType: "Fetch"
                    },
                    sessionId
                  )
                })

              // 1. Empty body -> AssertionError
              const emptyErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [TypedReq] })
                  yield* play.run(fire("e1", "https://app.test/api/typed"), "fire empty")
                  return yield* play.network.expect(TypedReq)
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(emptyErr))
              Assert.includes(expectAssertionError(emptyErr.cause).actual ?? "", "empty request body")

              // 2. Invalid JSON -> AssertionError
              const badJsonErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [TypedReq] })
                  yield* play.run(fire("e2", "https://app.test/api/typed", "{not json"), "fire bad json")
                  return yield* play.network.expect(TypedReq)
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(badJsonErr))
              Assert.includes(expectAssertionError(badJsonErr.cause).expected, "valid JSON")

              // 3. Schema validation failure -> AssertionError
              const badSchemaErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [TypedReq] })
                  yield* play.run(
                    fire("e3", "https://app.test/api/typed", JSON.stringify({ coupon: 123 })),
                    "fire bad schema"
                  )
                  return yield* play.network.expect(TypedReq)
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(badSchemaErr))
              Assert.includes(expectAssertionError(badSchemaErr.cause).expected, "matching schema")

              // 4. Body schema with DecodingServices (RDef) works in expect, while static fulfillJson needs no RDef
              let decodedCode = ""
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [CtxReq] })
                  yield* play.run(fire("e4", "https://app.test/api/ctx", JSON.stringify({ code: "ABC" })), "fire ctx")
                  yield* play.network.expectExact(CtxReq, (req) => {
                    decodedCode = req.body.code
                  })
                  yield* play.network.fulfillJson(CtxReq, { ok: true })
                })
              ).pipe(Effect.provideService(DecoderConfig, { prefix: "PRE" }))
              Assert.strictEquals(decodedCode, "PRE:ABC")

              // Static fulfillJson on CtxReq does NOT require DecoderConfig
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { hold: [CtxReq] })
                  yield* play.run(fire("e5", "https://app.test/api/ctx"), "fire ctx static")
                  yield* play.network.fulfillJson(CtxReq, { ok: true })
                })
              )
            })
          ).pipe(Effect.provide(mock.layer))
        }))
    ]),

    Spec.suite("Dialogs", [
      Spec.test("matches queued play.dialogs.expect entries FIFO, handles mismatches/throws without deadlock, and reports unconsumed expectations", () =>
        Effect.gen(function*() {
          const mock = yield* makeCdpDialogMock()
          const { decisions } = mock

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const fireDialog = mock.makeFireDialog(mock.sessionForTarget(page.id))

              // FIFO, options-object (action-only without/with check, whitespace string & RegExp match), dynamic/effectful handler & check
              const seenMessages: Array<string> = []
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({ action: Dialogs.accept() })
                  yield* play.dialogs.expect({
                    action: Dialogs.accept(),
                    check: (d) => {
                      seenMessages.push(`action-only:${d.message}`)
                    }
                  })
                  yield* play.dialogs.expect({
                    match: { type: "prompt", message: "  Enter code  ", defaultValue: "init" },
                    action: (d) => Effect.map(DialogPolicy, (pol) => Dialogs.accept(`${pol}:${d.defaultValue}`)),
                    check: (d) =>
                      Effect.map(DialogPolicy, (pol) => {
                        seenMessages.push(`effectful:${pol}:${d.message}`)
                      })
                  })
                  yield* play.dialogs.expect({ match: { message: /done/i }, action: Dialogs.dismiss })
                  yield* play.run(fireDialog("alert", "Notice"), "trigger 0")
                  yield* play.run(fireDialog("alert", "First"), "trigger 1")
                  yield* play.run(fireDialog("prompt", "Enter code", "init"), "trigger 2")
                  yield* play.run(fireDialog("alert", "All Done"), "trigger 3")
                  yield* play.dialogs.expectAllConsumed()
                })
              ).pipe(Effect.provideService(DialogPolicy, "POL"))

              Assert.equals(seenMessages, ["action-only:First", "effectful:POL:Enter code"])
              Assert.strictEquals(decisions[0].accept, true)
              Assert.strictEquals(decisions[1].accept, true)
              Assert.strictEquals(decisions[2].accept, true)
              Assert.strictEquals(decisions[2].promptText, "POL:init")
              Assert.strictEquals(decisions[3].accept, false)

              // Mismatches (type, defaultValue, thrown action, multiple) still answer dialog without deadlock
              decisions.length = 0
              const typeMismatchErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({ match: { type: "confirm" }, action: Dialogs.accept() })
                  return yield* play.run(fireDialog("alert", "Wrong type"), "trigger alert")
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(typeMismatchErr))
              Assert.includes(typeMismatchErr.message, "expected dialog type \"confirm\", received \"alert\"")
              Assert.strictEquals(decisions.length, 1)
              Assert.strictEquals(decisions[0].accept, true)

              decisions.length = 0
              const defaultValErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({
                    match: { type: "prompt", defaultValue: "expected-def" },
                    action: Dialogs.accept("x")
                  })
                  return yield* play.run(fireDialog("prompt", "Name?", "wrong-def"), "trigger prompt")
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(defaultValErr))
              Assert.includes(defaultValErr.message, "defaultValue")
              Assert.strictEquals(decisions.length, 1)

              decisions.length = 0
              const thrownHandlerErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({
                    match: { type: "confirm" },
                    action: () => {
                      throw new Error("handler exploded")
                    }
                  })
                  return yield* play.run(fireDialog("confirm", "Boom?"), "trigger confirm")
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(thrownHandlerErr))
              Assert.includes(thrownHandlerErr.message, "handler exploded")
              Assert.strictEquals(decisions.length, 1)
              Assert.strictEquals(decisions[0].accept, false)

              decisions.length = 0
              const multiMismatchErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({ match: { type: "confirm" }, action: Dialogs.accept() })
                  yield* play.dialogs.expect({ match: { message: "Expected" }, action: Dialogs.accept() })
                  return yield* play.run(
                    fireDialog("alert", "A").pipe(Effect.andThen(fireDialog("alert", "B"))),
                    "trigger two mismatched"
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(multiMismatchErr))
              Assert.includes(multiMismatchErr.message, "1. expected dialog type")
              Assert.includes(multiMismatchErr.message, "2. expected dialog message")

              // Unconsumed expectations fail at expectAllConsumed AND at scope close (end-of-scope defect)
              const unconsumedErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({ match: { type: "alert", message: "Never" }, action: Dialogs.dismiss })
                  return yield* play.dialogs.expectAllConsumed()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(unconsumedErr))
              Assert.strictEquals(unconsumedErr.stepLabel, "Dialogs.expectAllConsumed()")
              Assert.strictEquals(expectAssertionError(unconsumedErr.cause).assertion, "Dialogs.expectAllConsumed")
              Assert.includes(unconsumedErr.message, "1 unconsumed")

              const unconsumedEndExit = yield* Effect.exit(
                Effect.scoped(
                  Effect.gen(function*() {
                    const play = yield* Play.make(page)
                    yield* play.dialogs.expect({ match: { type: "alert", message: "Never" }, action: Dialogs.dismiss })
                  })
                )
              )
              Assert.isTrue(Exit.isFailure(unconsumedEndExit))
              if (Exit.isFailure(unconsumedEndExit)) {
                const squashed = Cause.squash(unconsumedEndExit.cause)
                Assert.isTrue(Play.isPlayError(squashed))
                if (Play.isPlayError(squashed)) {
                  Assert.strictEquals(squashed.stepLabel, "play end-check (dialogs)")
                  Assert.includes(squashed.message, "1 unconsumed")
                }
              }
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("supports standalone Dialogs.during, global RegExp preservation, effectful check failures, and fallback modes", () =>
        Effect.gen(function*() {
          const mock = yield* makeCdpDialogMock()
          const { decisions } = mock

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const fireDialog = mock.makeFireDialog(mock.sessionForTarget(page.id))

              const standaloneRes = yield* Dialogs.during(
                page,
                fireDialog("prompt", "Name?", "def").pipe(Effect.as(42)),
                {
                  match: { type: "prompt", message: "Name?" },
                  action: (d) => Effect.map(DialogPolicy, (p) => Dialogs.accept(`${p}-${d.defaultValue}`)),
                  check: (d) => {
                    Assert.strictEquals(d.defaultValue, "def")
                  }
                }
              ).pipe(Effect.provideService(DialogPolicy, "OK"))
              Assert.strictEquals(standaloneRes, 42)
              Assert.strictEquals(decisions[0].promptText, "OK-def")

              decisions.length = 0
              const actionFirstRes = yield* Dialogs.during(
                page,
                fireDialog("alert", "Hi").pipe(Effect.as("done")),
                Dialogs.dismiss
              )
              Assert.strictEquals(actionFirstRes, "done")
              Assert.strictEquals(decisions[0].accept, false)

              const noDialogErr = expectAssertionError(
                yield* Dialogs.during(page, Effect.succeed("x"), Dialogs.accept()).pipe(Effect.flip)
              )
              Assert.strictEquals(noDialogErr.actual, "no dialog was opened")

              const duringMismatchErr = expectAssertionError(
                yield* Dialogs.during(
                  page,
                  fireDialog("alert", "Oops"),
                  { match: { type: "confirm" }, action: Dialogs.accept() }
                ).pipe(Effect.flip)
              )
              Assert.includes(duringMismatchErr.actual ?? "", "expected dialog type \"confirm\"")

              decisions.length = 0
              const duringThrowErr = expectAssertionError(
                yield* Dialogs.during(
                  page,
                  fireDialog("confirm", "Sure?"),
                  () => {
                    throw new Error("during handler fail")
                  }
                ).pipe(Effect.flip)
              )
              Assert.includes(duringThrowErr.actual ?? "", "during handler fail")
              Assert.instanceOf(duringThrowErr.cause, Error)
              Assert.strictEquals(decisions[0].accept, false)

              // Effectful check failure in during & expect; global RegExp matcher never mutates caller lastIndex
              decisions.length = 0
              const dialogGlobalRe = /Confirm\s+\d+/g
              dialogGlobalRe.lastIndex = 4
              const duringCheckFailErr = expectAssertionError(
                yield* Dialogs.during(
                  page,
                  fireDialog("confirm", "Confirm 42"),
                  {
                    match: { type: "confirm", message: dialogGlobalRe },
                    action: Dialogs.accept(),
                    check: () => Effect.fail("effectful during check failed")
                  }
                ).pipe(Effect.flip)
              )
              Assert.strictEquals(duringCheckFailErr.actual, "effectful during check failed")
              Assert.strictEquals(duringCheckFailErr.cause, "effectful during check failed")
              Assert.strictEquals(dialogGlobalRe.lastIndex, 4)
              Assert.strictEquals(decisions.length, 1)
              Assert.strictEquals(decisions[0].accept, true)

              decisions.length = 0
              const expectCheckFailErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({
                    match: { type: "confirm", message: dialogGlobalRe },
                    action: Dialogs.accept(),
                    check: () => Effect.fail("effectful expect check failed")
                  })
                  return yield* play.run(fireDialog("confirm", "Confirm 99"), "trigger confirm")
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(expectCheckFailErr))
              Assert.includes(expectCheckFailErr.message, "effectful expect check failed")
              Assert.strictEquals(dialogGlobalRe.lastIndex, 4)
              Assert.strictEquals(decisions.length, 1)
              Assert.strictEquals(decisions[0].accept, true)

              // dialogs: "accept" | "dismiss" | handler + precedence over fallback
              decisions.length = 0
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { dialogs: "accept" })
                  yield* play.dialogs.expect({ match: { type: "confirm" }, action: Dialogs.dismiss })
                  yield* play.run(fireDialog("confirm", "C1"), "expected confirm (dismiss beats fallback)")
                  yield* play.run(fireDialog("alert", "A1"), "fallback alert (accept)")
                })
              )
              Assert.strictEquals(decisions[0].accept, false)
              Assert.strictEquals(decisions[1].accept, true)

              decisions.length = 0
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { dialogs: "dismiss" })
                  yield* play.run(fireDialog("confirm", "C2"), "fallback dismiss")
                })
              )
              Assert.strictEquals(decisions[0].accept, false)

              decisions.length = 0
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    dialogs: (d) => Effect.map(DialogPolicy, (p) => Dialogs.accept(`${p}:${d.message}`))
                  })
                  yield* play.run(fireDialog("prompt", "Q"), "custom effectful fallback")
                })
              ).pipe(Effect.provideService(DialogPolicy, "CUSTOM"))
              Assert.strictEquals(decisions[0].accept, true)
              Assert.strictEquals(decisions[0].promptText, "CUSTOM:Q")
            })
          ).pipe(Effect.provide(mock.layer))
        }))
    ]),

    Spec.suite("Play", [
      Spec.test("aborts held requests via Fetch.failRequest (NOT continueRequest) BEFORE Fetch.disable on failure and exit", () =>
        Effect.gen(function*() {
          const events: Array<string> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Fetch.failRequest") {
              events.push(`fail:${cmd.params?.requestId}`)
              return { result: {} }
            }
            if (cmd.method === "Fetch.continueRequest") {
              events.push(`continue:${cmd.params?.requestId}`)
              return { result: {} }
            }
            if (cmd.method === "Fetch.disable") {
              events.push("disable")
              return { result: {} }
            }
            return undefined
          })

          const SaveOrder = Network.define("SaveOrder", { method: "POST", url: "**/api/orders" })
          const failureHooksCalled: Array<Play.FailureContext> = []

          const err = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)
              return yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    hold: [SaveOrder],
                    onFailure: (ctx) =>
                      Effect.sync(() => {
                        failureHooksCalled.push(ctx)
                      })
                  })
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "dup-1",
                          request: { url: "https://app.test/api/orders", method: "POST", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "dup-2",
                          request: { url: "https://app.test/api/orders", method: "POST", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                    }),
                    "trigger two duplicate POSTs"
                  )
                  return yield* play.network.expectExact(SaveOrder)
                })
              ).pipe(Effect.flip)
            })
          ).pipe(Effect.provide(mock.layer))

          Assert.isTrue(Play.isPlayError(err))
          Assert.strictEquals(err.stepLabel, "Network.expectExact(SaveOrder)")
          Assert.strictEquals(err.pendingRequests.length, 2)
          Assert.strictEquals(failureHooksCalled.length, 1)
          Assert.includes(err.message, "Pending held requests:")

          Assert.isFalse(
            events.some((e) => e.startsWith("continue:")),
            `unexpected continueRequest: ${events.join(", ")}`
          )
          const fail1Idx = events.indexOf("fail:dup-1")
          const fail2Idx = events.indexOf("fail:dup-2")
          const disableIdx = events.indexOf("disable")
          Assert.greaterThan(fail1Idx, -1)
          Assert.greaterThan(fail2Idx, -1)
          Assert.greaterThan(disableIdx, Math.max(fail1Idx, fail2Idx))
        })),

      Spec.test("wraps scoped combinator failures in PlayError, invokes onFailure, and supports dialogs inside inPopup/inTab", () =>
        Effect.gen(function*() {
          const dialogDecisions: Array<{ readonly sessionId?: string | undefined; readonly accept: unknown }> = []
          const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
            if (cmd.method === "Page.handleJavaScriptDialog") {
              dialogDecisions.push({ sessionId: cmd.sessionId, accept: cmd.params?.accept })
              return { result: {} }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const op = getLocatorOp(cmd.params)
              const selector = getLocatorSpec(cmd.params)?.selector
              if (selector === "div.not-iframe" && op === "count") {
                return okNum(1)
              }
              if (selector === "div.not-iframe" && decl.includes("__h.resolveSingle(spec)")) {
                return { result: { result: { type: "object", objectId: "not-iframe-obj" } } }
              }
            }
            if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "not-iframe-obj") {
              return {
                result: {
                  node: { nodeId: 1, backendNodeId: 1, nodeType: 1, nodeName: "DIV", localName: "div", nodeValue: "" }
                }
              }
            }
            return undefined
          }))

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const context = yield* browser.newContext()
              const page = yield* context.newPage

              // 1. withinFrame combinator failure wrapped in PlayError + triggers onFailure
              let hookedLabel: string | undefined = undefined
              const frameFailErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    onFailure: (ctx) =>
                      Effect.sync(() => {
                        hookedLabel = ctx.stepLabel
                      })
                  })
                  return yield* play.withinFrame(
                    Locator.css("div.not-iframe"),
                    (frame) => frame.run(Effect.void, "never")
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(frameFailErr))
              Assert.includes(frameFailErr.stepLabel, "withinFrame")
              Assert.strictEquals(hookedLabel, frameFailErr.stepLabel)

              // 2. inPopup combinator trigger failure wrapped in PlayError + triggers onFailure
              hookedLabel = undefined
              const popupFailErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    onFailure: (ctx) =>
                      Effect.sync(() => {
                        hookedLabel = ctx.stepLabel
                      })
                  })
                  return yield* play.inPopup(
                    Effect.fail("popup-trigger-boom"),
                    (popup) => popup.run(Effect.void, "never")
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(popupFailErr))
              Assert.strictEquals(popupFailErr.stepLabel, "inPopup")
              Assert.strictEquals(hookedLabel, "inPopup")

              // 3. play.dialogs.expect works on main page AND inside inPopup AND inside inTab!
              const ctxId = context.id
              const mainPageId = page.id
              const mainSessionId = mock.sessionForTarget(mainPageId)

              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.dialogs.expect({
                    match: { type: "alert", message: "main-alert" },
                    action: Dialogs.accept()
                  })
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Page.javascriptDialogOpening",
                        { url: "https://app.test", message: "main-alert", type: "alert", defaultPrompt: "" },
                        mainSessionId
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "fire main dialog"
                  )

                  yield* play.inPopup(
                    Effect.sync(() => {
                      mock.pushEvent("Target.targetCreated", {
                        targetInfo: {
                          targetId: "popup-dlg-1",
                          type: "page",
                          title: "Popup",
                          url: "https://app.test/popup",
                          attached: false,
                          openerId: mainPageId,
                          browserContextId: ctxId
                        }
                      })
                    }),
                    (popup) =>
                      Effect.gen(function*() {
                        yield* popup.dialogs.expect({
                          match: { type: "confirm", message: "popup-confirm" },
                          action: Dialogs.accept()
                        })
                        const popId = popup.page.id
                        const popSession = mock.sessionForTarget(popId)
                        yield* popup.run(
                          Effect.sync(() => {
                            mock.pushEvent(
                              "Page.javascriptDialogOpening",
                              {
                                url: "https://app.test/popup",
                                message: "popup-confirm",
                                type: "confirm",
                                defaultPrompt: ""
                              },
                              popSession
                            )
                          }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                          "fire popup dialog"
                        )
                      })
                  )

                  yield* play.withTabs((tabs) =>
                    tabs.inTab("secondary", (tab) =>
                      Effect.gen(function*() {
                        yield* tab.dialogs.expect({
                          match: { type: "prompt", message: "tab-prompt" },
                          action: Dialogs.accept("yes")
                        })
                        const tabId = tab.page.id
                        const tabSession = mock.sessionForTarget(tabId)
                        yield* tab.run(
                          Effect.sync(() => {
                            mock.pushEvent(
                              "Page.javascriptDialogOpening",
                              { url: "https://app.test/tab", message: "tab-prompt", type: "prompt", defaultPrompt: "" },
                              tabSession
                            )
                          }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                          "fire tab dialog"
                        )
                      }))
                  )

                  yield* play.dialogs.expectAllConsumed()
                })
              )

              Assert.strictEquals(dialogDecisions.length, 3)
              const uniqueSessions = new Set(dialogDecisions.map((d) => d.sessionId))
              Assert.strictEquals(uniqueSessions.size, 3)
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("supports withinFrame (single & nested), withTabs/inTab, asPersona, reusable piped helpers, and return values", () =>
        Effect.gen(function*() {
          let firstFrameSession: string | undefined = undefined
          const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
            if (cmd.method === "Page.getFrameTree") {
              if (firstFrameSession === undefined) {
                firstFrameSession = cmd.sessionId
              }
              if (cmd.sessionId !== firstFrameSession) {
                return undefined
              }
              return {
                result: makeCdpFrameTree(
                  { id: "frame-main", loaderId: "l-main", url: "https://app.test/main" },
                  [{
                    frame: {
                      id: "frame-outer",
                      parentId: "frame-main",
                      loaderId: "l-outer",
                      url: "https://app.test/outer"
                    },
                    childFrames: [{
                      frame: {
                        id: "frame-inner",
                        parentId: "frame-outer",
                        loaderId: "l-inner",
                        url: "https://app.test/inner"
                      }
                    }]
                  }]
                )
              }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const op = getLocatorOp(cmd.params)
              const selector = getLocatorSpec(cmd.params)?.selector
              if (selector === "iframe#outer" && op === "count") return okNum(1)
              if (selector === "iframe#outer" && decl.includes("__h.resolveSingle(spec)")) {
                return { result: { result: { type: "object", objectId: "outer-iframe-obj" } } }
              }
              if (selector === "iframe#inner" && op === "count") return okNum(1)
              if (selector === "iframe#inner" && decl.includes("__h.resolveSingle(spec)")) {
                return { result: { result: { type: "object", objectId: "inner-iframe-obj" } } }
              }
              if (
                cmd.params?.executionContextId === 101 && (op === "innerText" || probeBody(decl).includes("innerText"))
              ) {
                return okObj({ status: "ok", value: "Outer Frame Text" })
              }
              if (
                cmd.params?.executionContextId === 102 && (op === "innerText" || probeBody(decl).includes("innerText"))
              ) {
                return okObj({ status: "ok", value: "Inner Frame Text" })
              }
            }
            if (cmd.method === "DOM.describeNode") {
              if (cmd.params?.objectId === "outer-iframe-obj") {
                return {
                  result: {
                    node: {
                      nodeId: 10,
                      backendNodeId: 10,
                      nodeType: 1,
                      nodeName: "IFRAME",
                      localName: "iframe",
                      nodeValue: "",
                      frameId: "frame-outer"
                    }
                  }
                }
              }
              if (cmd.params?.objectId === "inner-iframe-obj") {
                return {
                  result: {
                    node: {
                      nodeId: 11,
                      backendNodeId: 11,
                      nodeType: 1,
                      nodeName: "IFRAME",
                      localName: "iframe",
                      nodeValue: "",
                      frameId: "frame-inner"
                    }
                  }
                }
              }
            }
            return undefined
          }))

          const observed: Array<string> = []
          const sharedHelper = (play: Play.Play) =>
            play.run(
              Effect.sync(() => {
                observed.push("helper")
                return "helper-result"
              }),
              "shared-helper"
            )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const sessions = yield* browser.makeSessions({
                alice: { userAgent: "Alice/1.0" },
                bob: { userAgent: "Bob/1.0" }
              })
              const context = yield* browser.newContext()
              const page = yield* context.newPage

              const sessionId = (yield* Chromium.cdpSession(page)).sessionId
              mock.pushEvent(
                "Runtime.executionContextCreated",
                {
                  context: {
                    id: 101,
                    origin: "https://app.test",
                    name: "",
                    auxData: { frameId: "frame-outer", isDefault: true }
                  }
                },
                sessionId
              )
              mock.pushEvent(
                "Runtime.executionContextCreated",
                {
                  context: {
                    id: 102,
                    origin: "https://app.test",
                    name: "",
                    auxData: { frameId: "frame-inner", isDefault: true }
                  }
                },
                sessionId
              )
              yield* Effect.yieldNow

              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)

                  // Pipeable reusable helper
                  const helperRes = yield* play.pipe(sharedHelper)
                  Assert.strictEquals(helperRes, "helper-result")

                  // Single & nested withinFrame returning values
                  const outerOk = yield* play.withinFrame(
                    Locator.css("iframe#outer"),
                    (frame) =>
                      Effect.gen(function*() {
                        yield* frame.expect(Locator.css(".label")).toHaveText("Outer Frame Text")
                        return "outer"
                      })
                  )
                  Assert.strictEquals(outerOk, "outer")

                  yield* play.withinFrame(
                    [Locator.css("iframe#outer"), Locator.css("iframe#inner")],
                    (frame) => frame.expect(Locator.css(".label")).toHaveText("Inner Frame Text")
                  )

                  // withTabs + inTab preserves tab identity & URL across switches and returns values naturally
                  const [tab1Id, tab2Id] = yield* play.withTabs((tabs) =>
                    Effect.gen(function*() {
                      const id1 = yield* tabs.inTab("search", (tab) =>
                        Effect.gen(function*() {
                          yield* tab.goto("https://app.test/search")
                          return tab.page.id
                        }))
                      const id2 = yield* tabs.inTab("cart", (tab) =>
                        Effect.gen(function*() {
                          yield* tab.goto("https://app.test/cart")
                          return tab.page.id
                        }))
                      yield* tabs.inTab("search", (tab) =>
                        Effect.gen(function*() {
                          Assert.strictEquals(tab.page.id, id1)
                          yield* tab.expect.url("https://app.test/search")
                        }))
                      return [id1, id2] as const
                    })
                  )
                  Assert.notStrictEquals(tab1Id, tab2Id)

                  // asPersona switches isolated persona pages and returns values naturally
                  const aliceId = yield* play.asPersona(sessions, "alice", (alice) =>
                    Effect.gen(function*() {
                      yield* alice.goto("https://app.test/alice")
                      return alice.page.id
                    }))
                  const bobId = yield* play.asPersona(sessions, "bob", (bob) =>
                    Effect.gen(function*() {
                      yield* bob.goto("https://app.test/bob")
                      return bob.page.id
                    }))
                  Assert.notStrictEquals(aliceId, bobId)

                  yield* play.asPersona(sessions, "alice", (alice) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(alice.page.id, aliceId)
                      yield* alice.expect.url("https://app.test/alice")
                    }))
                })
              )

              Assert.equals(observed, ["helper"])
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("applies Play.make/given options in safe pre-navigation order, routes in declaration order, and timeout precedence", () =>
        Effect.gen(function*() {
          const fulfilled: Array<string> = []
          const fulfilledDeferred = yield* Deferred.make<void>()
          const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
            if (cmd.method === "Page.navigate" && String(cmd.params?.url ?? "").includes("hang.test")) {
              return { result: { frameId: String(cmd.params?.frameId ?? "target-1"), loaderId: "hang-loader" } }
            }
            if (cmd.method === "Fetch.fulfillRequest") {
              fulfilled.push(decodeBase64Utf8(cmd.params?.body))
              Deferred.doneUnsafe(fulfilledDeferred, Effect.void)
              return { result: {} }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              if (getLocatorOp(cmd.params) === "count") {
                return okNum(0)
              }
            }
            return undefined
          }))

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)

              // 1. html with viewport, extraHeaders (Redacted), cookies, storageState, initScript (tuple), routes array
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    html: "<h1>Hello</h1>",
                    viewport: { width: 1024, height: 768 },
                    extraHeaders: { "x-secret": Redacted.make("header-val") },
                    cookies: [{ name: "sid", value: "c1", domain: "app.test", path: "/" }],
                    storageState: {
                      cookies: [{
                        name: "st",
                        value: "s1",
                        domain: "app.test",
                        path: "/",
                        httpOnly: false,
                        secure: false
                      }],
                      origins: [{ origin: "https://app.test", localStorage: [{ name: "k", value: "v" }] }]
                    },
                    initScript: [(tag: string) => {
                      void tag
                    }, "arg-1"],
                    routes: [
                      Intercept.route("**/api/items/*", () => Intercept.jsonUnsafe({ matched: "specific" })),
                      Intercept.route("**/api/**", () => Intercept.jsonUnsafe({ matched: "fallback" }))
                    ],
                    waitUntil: "domcontentloaded"
                  })
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "r-order-1",
                          request: { url: "https://app.test/api/items/1", method: "GET", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                    }).pipe(Effect.andThen(Deferred.await(fulfilledDeferred))),
                    "fire /api/items to verify declaration order"
                  )
                })
              )

              Assert.strictEquals(fulfilled.length, 1)
              Assert.equals(JSON.parse(fulfilled[0]), { matched: "specific" })

              const cmds = yield* mock.sentCommands
              const methods = cmds.map((c) => c.method)
              const setContentIdx = methods.indexOf("Page.setDocumentContent")
              Assert.greaterThan(setContentIdx, -1)
              Assert.lessThan(methods.indexOf("Emulation.setDeviceMetricsOverride"), setContentIdx)
              Assert.lessThan(methods.indexOf("Network.setExtraHTTPHeaders"), setContentIdx)
              Assert.lessThan(methods.indexOf("Storage.setCookies"), setContentIdx)
              Assert.lessThan(methods.indexOf("Page.addScriptToEvaluateOnNewDocument"), setContentIdx)
              Assert.lessThan(methods.indexOf("Fetch.enable"), setContentIdx)

              const headerCmd = cmds.find((c) => c.method === "Network.setExtraHTTPHeaders")
              Assert.equals(headerCmd?.params?.headers, { "x-secret": "header-val" })

              yield* Effect.scoped(
                Play.make(page, {
                  url: "https://app.test/next",
                  initScript: () => {},
                  referer: "https://app.test/ref",
                  waitUntil: "load"
                })
              )
              const cmds2 = yield* mock.sentCommands
              const navCmd = cmds2.find((c) => c.method === "Page.navigate")
              Assert.strictEquals(navCmd?.params?.referrer, "https://app.test/ref")

              // 2. Timeout precedence:
              // outer Browser.withDefaultTimeout("5 seconds") overridden by Play.make({ timeout: "80 millis" }),
              // while inner play.withTimeout("30 millis", ...) wins over Play.make({ timeout })!
              const givenReady = yield* Deferred.make<void>()
              const givenTimeoutFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { timeout: "80 millis" })
                  yield* play.run(Deferred.succeed(givenReady, undefined), "ready")
                  return yield* play.expect(Locator.css(".never")).toBeAttached()
                })
              ).pipe(Browser.withDefaultTimeout("5 seconds"), Effect.flip, Effect.forkChild)
              yield* Deferred.await(givenReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("90 millis")
              const givenTimeoutErr = yield* Fiber.join(givenTimeoutFiber)
              Assert.isTrue(Play.isPlayError(givenTimeoutErr))
              Assert.strictEquals(expectAssertionError(givenTimeoutErr.cause).duration, "80ms")

              const innerReady = yield* Deferred.make<void>()
              const innerOverrideFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { timeout: "5 seconds" })
                  yield* play.run(Deferred.succeed(innerReady, undefined), "ready")
                  return yield* play.withTimeout(
                    "30 millis",
                    (timed) => timed.expect(Locator.css(".never")).toBeAttached()
                  )
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(innerReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("40 millis")
              const innerOverrideErr = yield* Fiber.join(innerOverrideFiber)
              Assert.isTrue(Play.isPlayError(innerOverrideErr))
              Assert.strictEquals(expectAssertionError(innerOverrideErr.cause).duration, "30ms")

              // 3. Play.make({ url, timeout }) applies to the initial navigation itself and pins stack to Play.make
              const navTimeoutFiber = yield* Effect.scoped(
                Play.make(page, { url: "https://hang.test/slow", timeout: "60 millis" })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* TestClock.adjust("50 millis")
              yield* TestClock.adjust("20 millis")
              const navTimeoutErr = yield* Fiber.join(navTimeoutFiber)
              Assert.isTrue(Play.isPlayError(navTimeoutErr))
              Assert.includes(navTimeoutErr.stack ?? "", "Testing.spec.ts")
              if (!BrowserError.isBrowserError(navTimeoutErr.cause)) {
                return Assert.fail(`expected BrowserError, received: ${String(navTimeoutErr.cause)}`)
              }
              Assert.strictEquals(navTimeoutErr.cause.reason._tag, "TimeoutError")
              if (navTimeoutErr.cause.reason._tag === "TimeoutError") {
                Assert.strictEquals(navTimeoutErr.cause.reason.duration, "60ms")
              }
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("polls page.evaluate (plain, Schema, Expect.not, bad schema) and supports click string shorthand", () =>
        Effect.gen(function*() {
          let pollEvalCalls = 0
          const clickedSelectors: Array<string> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method !== "Runtime.callFunctionOn") return undefined
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as Array<{ value?: any }>) ?? []
            if (getLocatorOp(cmd.params) === "actionPoint") {
              clickedSelectors.push(JSON.stringify(getLocatorSpec(cmd.params) ?? {}))
              return okObj({ status: "ok", point: { x: 10, y: 10 } })
            }
            if (decl.includes("plain-poll")) {
              pollEvalCalls++
              return okObj({ n: pollEvalCalls, tag: args[0]?.value })
            }
            if (decl.includes("schema-poll")) return okObj({ count: 3, status: String(args[0]?.value ?? "ok") })
            if (decl.includes("bad-schema")) return okObj({ count: "not-an-int", status: "bad" })
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const plainPollFiber = yield* page.evaluate(
                (prefix: string) => ({ n: 0, tag: `${prefix}:plain-poll` }),
                "P"
              ).pipe(
                Expect.poll((res) => res.n >= 2 && res.tag === "P", { label: "plain-poll", interval: "25 millis" }),
                Effect.forkChild
              )
              yield* TestClock.adjust("25 millis")
              yield* Fiber.join(plainPollFiber)
              Assert.strictEquals(pollEvalCalls, 2)

              yield* page.evaluate(
                BoardSchema,
                (st: string) => ({ count: 0, status: `${st}:schema-poll` }),
                "ready"
              ).pipe(
                Expect.poll((board) => {
                  Assert.strictEquals(board.count, 3)
                  Assert.strictEquals(board.status, "ready")
                })
              )

              yield* Expect.not(
                page.evaluate(
                  BoardSchema,
                  (st: string) => ({ count: 0, status: `${st}:schema-poll` }),
                  "ready"
                ).pipe(Expect.poll((board) => board.count === 99))
              )

              const badSchemaPollFiber = yield* page.evaluate(BoardSchema, () => ({ bad: "bad-schema" })).pipe(
                Expect.poll(() => true, { timeout: "50 millis" }),
                Effect.flip,
                Effect.forkChild
              )
              yield* TestClock.adjust("60 millis")
              Assert.isTrue(Expect.isAssertionError(yield* Fiber.join(badSchemaPollFiber)))

              yield* Effect.scoped(Effect.flatMap(Play.make(page), (play) => play.click("Save")))
              Assert.strictEquals(clickedSelectors.length, 1)
              Assert.includes(clickedSelectors[0], "Save")
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("asserts noConsoleErrors and noPageErrors and races failOnConsoleError immediately", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser((cmd) =>
            cmd.method === "Runtime.callFunctionOn" &&
              getLocatorOp(cmd.params) === "count"
              ? okNum(0)
              : undefined
          )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const sessionId = mock.sessionForTarget(page.id)

              const consoleErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Runtime.consoleAPICalled",
                        { type: "log", args: [{ type: "string", value: "info" }], executionContextId: 1, timestamp: 1 },
                        sessionId
                      )
                      mock.pushEvent(
                        "Runtime.consoleAPICalled",
                        {
                          type: "warning",
                          args: [{ type: "string", value: "warn" }],
                          executionContextId: 1,
                          timestamp: 1
                        },
                        sessionId
                      )
                      mock.pushEvent(
                        "Runtime.consoleAPICalled",
                        {
                          type: "error",
                          args: [{ type: "string", value: "fatal console err" }],
                          executionContextId: 1,
                          timestamp: 1
                        },
                        sessionId
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "emit log, warn, error"
                  )
                  return yield* play.expect.noConsoleErrors()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(consoleErr))
              Assert.equals(consoleErr.consoleErrors, ["fatal console err"])
              Assert.includes(consoleErr.message, "Console errors:")
              Assert.includes(consoleErr.stack ?? "", "Testing.spec.ts")

              const consoleRaceReady = yield* Deferred.make<void>()
              const consoleRaceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnConsoleError: true })
                  yield* play.run(Deferred.succeed(consoleRaceReady, undefined), "ready")
                  return yield* play.expect(Locator.css(".never-exists")).toBeAttached({ timeout: "30 seconds" })
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(consoleRaceReady)
              yield* Effect.yieldNow
              mock.pushEvent(
                "Runtime.consoleAPICalled",
                {
                  type: "error",
                  args: [{ type: "string", value: "instant console crash" }],
                  executionContextId: 1,
                  timestamp: 1
                },
                sessionId
              )
              const consoleRaceErr = yield* Fiber.join(consoleRaceFiber)
              Assert.isTrue(Play.isPlayError(consoleRaceErr))
              Assert.equals(consoleRaceErr.consoleErrors, ["instant console crash"])

              const pageErrFail = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Runtime.exceptionThrown",
                        {
                          timestamp: 1,
                          exceptionDetails: {
                            exceptionId: 1,
                            text: "Uncaught",
                            lineNumber: 1,
                            columnNumber: 1,
                            exception: { type: "object", description: "TypeError: exploded" }
                          }
                        },
                        sessionId
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "emit pageError"
                  )
                  return yield* play.expect.noPageErrors()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(pageErrFail))
              Assert.strictEquals(pageErrFail.pageErrors.length, 1)
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("runs ordered onFailure hooks with Page/Frame/R, formats redacted TestClock transcripts, avoids double-wrapping, and propagates interruption cleanly", () =>
        Effect.gen(function*() {
          const abortedIds: Array<string> = []
          const continuedIds: Array<string> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Fetch.failRequest") {
              abortedIds.push(String(cmd.params?.requestId))
              return { result: {} }
            }
            if (cmd.method === "Fetch.continueRequest") {
              continuedIds.push(String(cmd.params?.requestId))
              return { result: {} }
            }
            if (
              cmd.method === "Runtime.callFunctionOn" &&
              getLocatorOp(cmd.params) === "fill"
            ) {
              return okObj({ status: "ok" })
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)

              const nestedErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  const inner = yield* Play.make(page)
                  return yield* play.run(inner.run(Effect.fail("inner-err"), "inner-boom"))
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(nestedErr))
              Assert.isFalse(Play.isPlayError(nestedErr.cause))
              Assert.strictEquals(nestedErr.stepLabel, "inner-boom")

              const hookLog: Array<string> = []
              const timedFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.onFailure((ctx) =>
                    Effect.gen(function*() {
                      const tok = yield* ApiToken
                      hookLog.push(`hook1:${ctx.page.id === ctx.frame.id}:${tok}:${ctx.stepLabel}`)
                      return yield* Effect.die("hook1-defect-swallowed")
                    })
                  )
                  yield* play.onFailure(() =>
                    Effect.sync(() => {
                      hookLog.push("hook2:ran")
                    })
                  )
                  // Queue an unconsumed dialog to verify end-check does NOT mask the primary failure
                  yield* play.dialogs.expect({ match: { type: "alert", message: "never" }, action: Dialogs.dismiss })
                  yield* play.run(Effect.sleep("150 millis"))
                  yield* play.run(
                    Effect.gen(function*() {
                      yield* play.page.keyboard.press("Enter")
                      yield* play.page.keyboard.press("Enter")
                      yield* play.frame.fill(
                        Locator.css("input[type=password]").pipe(Locator.describe("Password")),
                        Redacted.make("top-secret")
                      )
                    })
                  )
                  return yield* play.run(Effect.die("unexpected-defect"), "die-step")
                })
              ).pipe(Effect.provideService(ApiToken, "tok-fail"), Effect.flip, Effect.forkChild)
              yield* TestClock.adjust("150 millis")
              const timedErr = yield* Fiber.join(timedFiber)
              Assert.isTrue(Play.isPlayError(timedErr))
              Assert.isFalse(Play.isPlayError(new Error("x")))
              Assert.strictEquals(timedErr.stepLabel, "die-step")
              Assert.strictEquals(timedErr.transcript[1].label, "<effect>")
              Assert.strictEquals(timedErr.transcript[1].durationMs, 150)
              Assert.strictEquals(
                timedErr.transcript[2].label,
                "Keyboard.press \"Enter\" -> Locator.fill [Password] <redacted>"
              )
              Assert.notIncludes(timedErr.message, "top-secret")
              Assert.includes(timedErr.message, "unexpected-defect")
              Assert.includes(timedErr.stack ?? "", "Testing.spec.ts")
              Assert.equals(hookLog, ["hook1:true:tok-fail:die-step", "hook2:ran"])

              // Pure fiber interruption propagates unwrapped while aborting held requests without invoking onFailure
              let interruptHookRan = false
              const HeldReq = Network.define("HeldReq", { method: "POST", url: "**/api/hang" })
              const ready = yield* Deferred.make<void>()
              const interruptFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    hold: [HeldReq],
                    onFailure: () =>
                      Effect.sync(() => {
                        interruptHookRan = true
                      })
                  })
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "int-req-1",
                          request: { url: "https://app.test/api/hang", method: "POST", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                    }),
                    "fire"
                  )
                  yield* play.network.expect(HeldReq)
                  return yield* play.run(Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)), "block")
                })
              ).pipe(Effect.forkChild)

              yield* Deferred.await(ready)
              yield* Fiber.interrupt(interruptFiber)
              const exit = yield* Fiber.await(interruptFiber)
              if (!Exit.isFailure(exit)) return Assert.fail("expected interrupted failure exit")
              Assert.isTrue(Cause.hasInterruptsOnly(exit.cause))
              Assert.isFalse(interruptHookRan)
              Assert.equals(abortedIds, ["int-req-1"])
              Assert.equals(continuedIds, [])
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("tracks child-page errors in inPopup/inTab/asPersona and races failOnPageError immediately", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
            if (cmd.method === "Page.navigate" && String(cmd.params?.url ?? "").includes("hang-crash.test")) {
              return { result: { frameId: String(cmd.params?.frameId ?? "target-1"), loaderId: "hang-crash-loader" } }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              if (getLocatorOp(cmd.params) === "count") {
                return okNum(0)
              }
            }
            return undefined
          }))

          const pushPageError = (sessionId: string | undefined, description: string) =>
            mock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 1,
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 1,
                  columnNumber: 1,
                  exception: { type: "object", description }
                }
              },
              sessionId
            )

          const pushConsoleError = (sessionId: string | undefined, text: string) =>
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              {
                type: "error",
                args: [{ type: "string", value: text }],
                executionContextId: 1,
                timestamp: 1
              },
              sessionId
            )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const sessions = yield* browser.makeSessions({
                alice: { userAgent: "Alice/1.0" },
                bob: { userAgent: "Bob/1.0" }
              })
              const page = yield* browser.newPage()
              const mainPageId = page.id
              const mainSession = mock.sessionForTarget(mainPageId)
              const ctxId = page.context.id

              // 1. inPopup captures popup pageError & console.error
              const popupErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.inPopup(
                    Effect.sync(() => {
                      mock.pushEvent("Target.targetCreated", {
                        targetInfo: {
                          targetId: "popup-err-1",
                          type: "page",
                          title: "Popup",
                          url: "https://app.test/popup",
                          attached: false,
                          openerId: mainPageId,
                          browserContextId: ctxId
                        }
                      })
                    }),
                    (popup) =>
                      popup.run(
                        Effect.gen(function*() {
                          const popSession = mock.sessionForTarget(popup.page.id)
                          pushPageError(popSession, "ReferenceError: popup boom")
                          pushConsoleError(popSession, "popup console failure")
                          yield* Effect.yieldNow
                          yield* Effect.yieldNow
                        }),
                        "crash popup"
                      )
                  )
                  return yield* play.expect.noPageErrors()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(popupErr))
              Assert.equals(popupErr.pageErrors, ["ReferenceError: popup boom"])
              Assert.equals(popupErr.consoleErrors, ["popup console failure"])

              // 2. inTab captures tab errors without double-counting when re-entering the same tab
              const tabErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.withTabs((tabs) =>
                    Effect.gen(function*() {
                      yield* tabs.inTab("worker", (tab) => tab.goto("https://app.test/worker"))
                      yield* tabs.inTab("worker", (tab) =>
                        tab.run(
                          Effect.gen(function*() {
                            const tabSession = mock.sessionForTarget(tab.page.id)
                            pushConsoleError(tabSession, "tab console failure")
                            pushPageError(tabSession, "TypeError: tab boom")
                            yield* Effect.yieldNow
                            yield* Effect.yieldNow
                          }),
                          "crash worker tab"
                        ))
                    })
                  )
                  return yield* play.expect.noConsoleErrors()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(tabErr))
              Assert.equals(tabErr.consoleErrors, ["tab console failure"])
              Assert.equals(tabErr.pageErrors, ["TypeError: tab boom"])

              // 3. asPersona captures persona errors (including background errors on Alice while in Bob),
              //    and unsubscribes cleanly on scope exit so later plays start fresh
              let aliceSession: string | undefined = undefined
              const personaErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.asPersona(sessions, "alice", (alice) =>
                    alice.run(
                      Effect.gen(function*() {
                        aliceSession = mock.sessionForTarget(alice.page.id)
                      }),
                      "capture alice session"
                    ))
                  yield* play.asPersona(sessions, "bob", (bob) =>
                    bob.run(
                      Effect.gen(function*() {
                        pushPageError(aliceSession, "Error: alice background crash")
                        pushConsoleError(aliceSession, "alice background console err")
                        yield* Effect.yieldNow
                        yield* Effect.yieldNow
                      }),
                      "trigger background crash on alice"
                    ))
                  return yield* play.expect.noPageErrors()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(personaErr))
              Assert.equals(personaErr.pageErrors, ["Error: alice background crash"])
              Assert.equals(personaErr.consoleErrors, ["alice background console err"])

              // Subsequent play using the same persona sessions sees ZERO stale errors
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.asPersona(sessions, "alice", () => Effect.void)
                  yield* play.expect.noPageErrors()
                  yield* play.expect.noConsoleErrors()
                })
              )

              // 4. failOnPageError: true races active steps IMMEDIATELY without waiting out assertion timeout!
              let hookCalled = false
              const waitingStarted = yield* Deferred.make<void>()
              const raceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    failOnPageError: true,
                    onFailure: () =>
                      Effect.sync(() => {
                        hookCalled = true
                      })
                  })
                  yield* play.run(Deferred.succeed(waitingStarted, undefined), "signal waiting")
                  return yield* play.expect(Locator.css(".never-exists")).toBeAttached({ timeout: "30 seconds" })
                })
              ).pipe(Effect.flip, Effect.forkChild)

              yield* Deferred.await(waitingStarted)
              yield* Effect.yieldNow
              pushPageError(mainSession, "Error: instant main crash")
              const raceErr = yield* Fiber.join(raceFiber)
              Assert.isTrue(Play.isPlayError(raceErr))
              Assert.strictEquals(raceErr.stepLabel, "Expect.attached \".never-exists\"")
              Assert.equals(raceErr.pageErrors, ["Error: instant main crash"])
              Assert.isTrue(hookCalled)
              if (!BrowserError.isBrowserError(raceErr.cause) || raceErr.cause.reason._tag !== "EvaluationError") {
                return Assert.fail(`expected EvaluationError cause, received: ${String(raceErr.cause)}`)
              }
              Assert.includes(raceErr.cause.message, "instant main crash")

              // 5. failOnPageError: true also races immediately when a CHILD TAB crashes during an active step
              const childWaitReady = yield* Deferred.make<void>()
              let childTabSession: string | undefined = undefined
              const childRaceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: true })
                  return yield* play.withTabs((tabs) =>
                    tabs.inTab("child", (tab) =>
                      Effect.gen(function*() {
                        childTabSession = mock.sessionForTarget(tab.page.id)
                        yield* tab.run(Deferred.succeed(childWaitReady, undefined), "signal child wait")
                        return yield* tab.expect(Locator.css(".never-in-child")).toBeAttached({ timeout: "30 seconds" })
                      }))
                  )
                })
              ).pipe(Effect.flip, Effect.forkChild)

              yield* Deferred.await(childWaitReady)
              yield* Effect.yieldNow
              pushPageError(childTabSession, "Error: instant child tab crash")
              const childRaceErr = yield* Fiber.join(childRaceFiber)
              Assert.isTrue(Play.isPlayError(childRaceErr))
              Assert.strictEquals(
                childRaceErr.stepLabel,
                "withTabs > inTab(\"child\") > Expect.attached \".never-in-child\""
              )
              Assert.equals(childRaceErr.pageErrors, ["Error: instant child tab crash"])

              // 6. failOnPageError: true also races hanging Play.make({ url }) navigation
              const navRaceFiber = yield* Effect.scoped(
                Play.make(page, { url: "https://hang-crash.test/app", failOnPageError: true, timeout: "30 seconds" })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Effect.yieldNow
              yield* Effect.yieldNow
              pushPageError(mainSession, "Error: crash during navigation")
              const navRaceErr = yield* Fiber.join(navRaceFiber)
              Assert.isTrue(Play.isPlayError(navRaceErr))
              Assert.strictEquals(navRaceErr.stepLabel, "given.url \"https://hang-crash.test/app\"")
              Assert.equals(navRaceErr.pageErrors, ["Error: crash during navigation"])

              // 7. failOnPageError: false does NOT abort waiting steps
              const noRaceReady = yield* Deferred.make<void>()
              const noRaceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: false })
                  yield* play.run(Deferred.succeed(noRaceReady, undefined), "ready")
                  yield* play.run(Effect.sleep("50 millis"))
                })
              ).pipe(Effect.forkChild)
              yield* Deferred.await(noRaceReady)
              yield* Effect.yieldNow
              pushPageError(mainSession, "Error: ignored when failOnPageError=false")
              yield* Effect.yieldNow
              yield* TestClock.adjust("50 millis")
              yield* Fiber.join(noRaceFiber)
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("lexically scopes given({ timeout }) inside withTimeout without leaking and lazily parses withTimeout durations", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Runtime.callFunctionOn") {
              if (getLocatorOp(cmd.params) === "count") {
                return okNum(0)
              }
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()

              // 1. given({ timeout }) inside withTimeout applies to subsequent steps inside that block
              const innerReady = yield* Deferred.make<void>()
              const innerFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { timeout: "200 millis" })
                  return yield* play.withTimeout("100 millis", (timed) =>
                    Effect.gen(function*() {
                      yield* timed.given({ timeout: "40 millis" })
                      yield* timed.run(Deferred.succeed(innerReady, undefined), "ready")
                      return yield* timed.expect(Locator.css(".never")).toBeAttached()
                    }))
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(innerReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("50 millis")
              const innerErr = yield* Fiber.join(innerFiber)
              Assert.isTrue(Play.isPlayError(innerErr))
              Assert.strictEquals(expectAssertionError(innerErr.cause).duration, "40ms")

              // 2. After withTimeout exits, outer timeout is restored with zero leak
              const afterOuterReady = yield* Deferred.make<void>()
              const afterOuterFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { timeout: "200 millis" })
                  yield* play.withTimeout("100 millis", (timed) => timed.given({ timeout: "40 millis" }))
                  yield* play.run(Deferred.succeed(afterOuterReady, undefined), "ready")
                  return yield* play.expect(Locator.css(".never")).toBeAttached()
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(afterOuterReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("210 millis")
              const afterOuterErr = yield* Fiber.join(afterOuterFiber)
              Assert.isTrue(Play.isPlayError(afterOuterErr))
              Assert.strictEquals(expectAssertionError(afterOuterErr.cause).duration, "200ms")

              // 3. When root never set a timeout, exiting withTimeout restores ambient DefaultTimeout
              const afterAmbientReady = yield* Deferred.make<void>()
              const afterAmbientFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.withTimeout("100 millis", (timed) => timed.given({ timeout: "40 millis" }))
                  yield* play.run(Deferred.succeed(afterAmbientReady, undefined), "ready")
                  return yield* play.expect(Locator.css(".never")).toBeAttached()
                })
              ).pipe(Browser.withDefaultTimeout("160 millis"), Effect.flip, Effect.forkChild)
              yield* Deferred.await(afterAmbientReady)
              yield* Effect.yieldNow
              yield* TestClock.adjust("170 millis")
              const afterAmbientErr = yield* Fiber.join(afterAmbientFiber)
              Assert.isTrue(Play.isPlayError(afterAmbientErr))
              Assert.strictEquals(expectAssertionError(afterAmbientErr.cause).duration, "160ms")

              // 4. End-of-scope check (dialogs) runs onFailure under the root timeout cell, not an exited withTimeout cell
              let postCheckHookTimeout: Duration.Duration | undefined = undefined
              const postCheckExit = yield* Effect.exit(
                Effect.scoped(
                  Effect.gen(function*() {
                    const play = yield* Play.make(page, {
                      timeout: "75 millis",
                      onFailure: () =>
                        Effect.flatMap(Browser.DefaultTimeout, (t) =>
                          Effect.sync(() => {
                            postCheckHookTimeout = t
                          }))
                    })
                    yield* play.withTimeout("20 millis", (timed) => timed.given({ timeout: "10 millis" }))
                    yield* play.dialogs.expect({ match: { type: "alert", message: "never" }, action: Dialogs.dismiss })
                  })
                )
              )
              Assert.isTrue(Exit.isFailure(postCheckExit))
              if (Exit.isFailure(postCheckExit)) {
                const squashed = Cause.squash(postCheckExit.cause)
                Assert.isTrue(Play.isPlayError(squashed))
                if (Play.isPlayError(squashed)) {
                  Assert.strictEquals(squashed.stepLabel, "play end-check (dialogs)")
                }
              }
              Assert.defined(postCheckHookTimeout)
              Assert.strictEquals(Duration.format(postCheckHookTimeout!), "75ms")

              // 5. withTimeout defers invalid duration parsing (no sync throw at construction time)
              const invalidDurErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  return yield* play.withTimeout("not-a-valid-duration" as any, () => Effect.void)
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(invalidDurErr))
              Assert.strictEquals(invalidDurErr.stepLabel, "withTimeout(not-a-valid-duration)")
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("does not replay stale pageErrors when re-enabling failOnPageError and races pageErrors before entering inTab/asPersona/withClock", () =>
        Effect.gen(function*() {
          const baseMock = yield* makeMockBrowser()
          let blockMethod: string | undefined = undefined
          let blockedSignal: Deferred.Deferred<void> | undefined = undefined
          let heldFrame: string | undefined = undefined

          const gatedTransport = CdpTransport.make({
            send: (frame) => {
              const cmd = JSON.parse(frame) as { readonly method: string }
              if (blockMethod !== undefined && cmd.method === blockMethod) {
                heldFrame = frame
                const sig = blockedSignal
                return sig !== undefined ? Effect.asVoid(Deferred.succeed(sig, undefined)) : Effect.void
              }
              return baseMock.transport.send(frame)
            },
            messages: baseMock.transport.messages
          })

          const releaseHeldFrame = Effect.suspend(() => {
            const frame = heldFrame
            heldFrame = undefined
            return frame !== undefined ? baseMock.transport.send(frame) : Effect.void
          })

          const gatedLayer = Chromium.layerFromCdp().pipe(
            Layer.provide(CdpClient.layer()),
            Layer.provide(Layer.succeed(CdpTransport.CdpTransport, gatedTransport))
          )

          const pushPageError = (sessionId: string | undefined, description: string) =>
            baseMock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 1,
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 1,
                  columnNumber: 1,
                  exception: { type: "object", description }
                }
              },
              sessionId
            )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const sessions = yield* browser.makeSessions({
                alice: { userAgent: "Alice/1.0" }
              })
              const page = yield* browser.newPage()
              const mainPageId = page.id
              const mainSession = baseMock.sessionForTarget(mainPageId)

              // 1. Toggling failOnPageError false -> true does NOT replay stale pageErrors
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: false })
                  yield* play.run(
                    Effect.sync(() => {
                      pushPageError(mainSession, "Error: stale error while disabled")
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "emit stale error"
                  )
                  yield* play.given({ failOnPageError: true })
                  yield* play.run(Effect.void, "subsequent step succeeds without stale replay")
                })
              )

              // 2. Stale error is still recorded in pageErrors for expect.noPageErrors() and fresh errors fail immediately
              const staleExpectErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: false })
                  yield* play.run(
                    Effect.sync(() => {
                      pushPageError(mainSession, "Error: stale-recorded")
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "emit stale error"
                  )
                  yield* play.given({ failOnPageError: true })
                  return yield* play.expect.noPageErrors()
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(staleExpectErr))
              Assert.equals(staleExpectErr.pageErrors, ["Error: stale-recorded"])

              const freshErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: false })
                  yield* play.run(
                    Effect.sync(() => {
                      pushPageError(mainSession, "Error: stale-first")
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "emit stale"
                  )
                  yield* play.given({ failOnPageError: true })
                  return yield* play.run(
                    Effect.sync(() => {
                      pushPageError(mainSession, "Error: fresh-fatal")
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "emit fresh"
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(freshErr))
              Assert.equals(freshErr.pageErrors, ["Error: stale-first", "Error: fresh-fatal"])
              Assert.includes(String(freshErr.cause), "fresh-fatal")

              // 3. raceFatalErrorBeforeEnter on inTab aborts before entering inner callback
              let innerTabRan = false
              const tabBlocked = yield* Deferred.make<void>()
              blockMethod = "Target.createTarget"
              blockedSignal = tabBlocked
              const tabRaceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: true })
                  return yield* play.withTabs((tabs) =>
                    tabs.inTab("slow-tab", (tab) =>
                      tab.run(
                        Effect.sync(() => {
                          innerTabRan = true
                        }),
                        "never runs"
                      ))
                  )
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(tabBlocked)
              blockMethod = undefined
              blockedSignal = undefined
              pushPageError(mainSession, "Error: crash before inTab enters")
              yield* Effect.yieldNow
              yield* Effect.yieldNow
              yield* releaseHeldFrame
              const tabRaceErr = yield* Fiber.join(tabRaceFiber)
              Assert.isTrue(Play.isPlayError(tabRaceErr))
              Assert.strictEquals(tabRaceErr.stepLabel, "withTabs > inTab(\"slow-tab\")")
              Assert.includes(String(tabRaceErr.cause), "crash before inTab enters")
              Assert.isFalse(innerTabRan)

              // 4. raceFatalErrorBeforeEnter on asPersona aborts before entering inner callback
              let innerPersonaRan = false
              const personaBlocked = yield* Deferred.make<void>()
              blockMethod = "Target.createTarget"
              blockedSignal = personaBlocked
              const personaRaceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: true })
                  return yield* play.asPersona(sessions, "alice", (alice) =>
                    alice.run(
                      Effect.sync(() => {
                        innerPersonaRan = true
                      }),
                      "never runs"
                    ))
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(personaBlocked)
              blockMethod = undefined
              blockedSignal = undefined
              pushPageError(mainSession, "Error: crash before asPersona enters")
              yield* Effect.yieldNow
              yield* Effect.yieldNow
              yield* releaseHeldFrame
              const personaRaceErr = yield* Fiber.join(personaRaceFiber)
              Assert.isTrue(Play.isPlayError(personaRaceErr))
              Assert.strictEquals(personaRaceErr.stepLabel, "asPersona(\"alice\")")
              Assert.includes(String(personaRaceErr.cause), "crash before asPersona enters")
              Assert.isFalse(innerPersonaRan)

              // 5. raceFatalErrorBeforeEnter on withClock aborts before entering inner callback
              let innerClockRan = false
              const clockBlocked = yield* Deferred.make<void>()
              blockMethod = "Page.addScriptToEvaluateOnNewDocument"
              blockedSignal = clockBlocked
              const clockRaceFiber = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: true })
                  return yield* play.withClock("2026-01-01T00:00:00Z", (clocked) =>
                    clocked.run(
                      Effect.sync(() => {
                        innerClockRan = true
                      }),
                      "never runs"
                    ))
                })
              ).pipe(Effect.flip, Effect.forkChild)
              yield* Deferred.await(clockBlocked)
              blockMethod = undefined
              blockedSignal = undefined
              pushPageError(mainSession, "Error: crash before withClock enters")
              yield* Effect.yieldNow
              yield* Effect.yieldNow
              yield* releaseHeldFrame
              const clockRaceErr = yield* Fiber.join(clockRaceFiber)
              Assert.isTrue(Play.isPlayError(clockRaceErr))
              Assert.strictEquals(clockRaceErr.stepLabel, "withClock(2026-01-01T00:00:00Z)")
              Assert.includes(String(clockRaceErr.cause), "crash before withClock enters")
              Assert.isFalse(innerClockRan)
            })
          ).pipe(Effect.provide(gatedLayer))
        })),

      Spec.test("checks post-step invariants in priority order after inTab succeeds without incrementing stepIndex on clean exit", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser()
          const pushPageError = (sessionId: string | undefined, description: string) =>
            mock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 1,
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 1,
                  columnNumber: 1,
                  exception: { type: "object", description }
                }
              },
              sessionId
            )
          const pushConsoleError = (sessionId: string | undefined, message: string) =>
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              {
                type: "error",
                args: [{ type: "string", value: message }],
                executionContextId: 1,
                timestamp: 1
              },
              sessionId
            )
          const pushDialog = (sessionId: string | undefined, type: string, message: string) =>
            mock.pushEvent(
              "Page.javascriptDialogOpening",
              { url: "https://app.test", message, type, defaultPrompt: "" },
              sessionId
            )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const mainSession = mock.sessionForTarget(page.id)

              // 1. Clean inTab exit does not allocate a stepIndex
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.run(Effect.void, "before")
                  yield* play.withTabs((tabs) => tabs.inTab("clean", () => Effect.void))
                  yield* play.run(Effect.void, "after")
                  Assert.equals(
                    play.transcript.map((s) => [s.index, s.label]),
                    [[1, "before"], [2, "after"]]
                  )
                })
              )

              // 2. Dialog mismatch on parent page after inTab succeeds takes priority over fatal page/console errors
              const dialogErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: true, failOnConsoleError: true })
                  yield* play.dialogs.expect({
                    match: { type: "confirm", message: "expected-confirm" },
                    action: Dialogs.accept()
                  })
                  return yield* play.withTabs((tabs) =>
                    tabs.inTab("dialog-mismatch", () =>
                      Effect.sync(() => {
                        pushDialog(mainSession, "alert", "wrong-alert")
                        pushPageError(mainSession, "Error: lower-priority page error")
                        pushConsoleError(mainSession, "lower-priority console error")
                      }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)))
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(dialogErr))
              Assert.strictEquals(dialogErr.stepLabel, "withTabs > inTab(\"dialog-mismatch\")")
              Assert.strictEquals(dialogErr.stepIndex, 3)
              Assert.isTrue(Expect.isAssertionError(dialogErr.cause))
              Assert.strictEquals(dialogErr.cause.assertion, "Dialogs.expect")

              // 3. Fatal pageError on parent page after inTab succeeds takes priority over fatal consoleError
              const pageErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnPageError: true, failOnConsoleError: true })
                  return yield* play.withTabs((tabs) =>
                    tabs.inTab("page-err", () =>
                      Effect.sync(() => {
                        pushPageError(mainSession, "Error: parent crash after inTab")
                        pushConsoleError(mainSession, "lower-priority console after inTab")
                      }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)))
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(pageErr))
              Assert.strictEquals(pageErr.stepLabel, "withTabs > inTab(\"page-err\")")
              Assert.strictEquals(pageErr.stepIndex, 2)
              Assert.includes(String(pageErr.cause), "parent crash after inTab")

              // 4. Fatal consoleError on parent page after inTab succeeds fails the inTab step
              const consoleErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { failOnConsoleError: true })
                  return yield* play.withTabs((tabs) =>
                    tabs.inTab("console-err", () =>
                      Effect.sync(() => {
                        pushConsoleError(mainSession, "parent console error after inTab")
                      }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)))
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(consoleErr))
              Assert.strictEquals(consoleErr.stepLabel, "withTabs > inTab(\"console-err\")")
              Assert.strictEquals(consoleErr.stepIndex, 2)
              Assert.includes(String(consoleErr.cause), "parent console error after inTab")
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("auto-installs active dialogs on child pages without shadowing outer handlers and scopes child-page resources to child blocks", () =>
        Effect.gen(function*() {
          const dialogDecisions: Array<{
            readonly sessionId?: string | undefined
            readonly accept: unknown
            readonly promptText?: unknown
          }> = []
          const removedScripts: Array<{ readonly sessionId?: string | undefined; readonly id: string }> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Page.handleJavaScriptDialog") {
              dialogDecisions.push({
                sessionId: cmd.sessionId,
                accept: cmd.params?.accept,
                promptText: cmd.params?.promptText
              })
              return { result: {} }
            }
            if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
              removedScripts.push({
                sessionId: cmd.sessionId,
                id: String(cmd.params?.identifier ?? "")
              })
              return { result: {} }
            }
            return undefined
          })

          const fireDialogOn = (
            sessionId: string | undefined,
            type: "alert" | "confirm" | "prompt",
            message: string
          ) =>
            Effect.sync(() => {
              mock.pushEvent(
                "Page.javascriptDialogOpening",
                { url: "https://app.test", message, type, defaultPrompt: "" },
                sessionId
              )
            }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const context = yield* browser.newContext()
              const page = yield* context.newPage
              const ctxId = context.id
              const mainPageId = page.id
              const mainSession = mock.sessionForTarget(mainPageId)

              // 1. Inactive DialogController does NOT shadow an outer page.onDialog handler
              const outerHandled: Array<string> = []
              yield* Effect.scoped(
                Effect.gen(function*() {
                  yield* page.onDialog((d) =>
                    Effect.sync(() => {
                      outerHandled.push(d.message)
                      return Dialog.accept("from-outer")
                    })
                  )
                  yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page)
                      yield* play.run(fireDialogOn(mainSession, "prompt", "outer-prompt"), "fire outer dialog")
                    })
                  )
                })
              )
              Assert.equals(outerHandled, ["outer-prompt"])
              Assert.strictEquals(dialogDecisions.length, 1)
              Assert.strictEquals(dialogDecisions[0].promptText, "from-outer")

              // 2. Active dialog fallback on main page automatically handles dialogs in inPopup & inTab
              dialogDecisions.length = 0
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { dialogs: "accept" })
                  yield* play.inPopup(
                    Effect.sync(() => {
                      mock.pushEvent("Target.targetCreated", {
                        targetInfo: {
                          targetId: "popup-auto-dlg",
                          type: "page",
                          title: "Popup",
                          url: "https://app.test/popup",
                          attached: false,
                          openerId: mainPageId,
                          browserContextId: ctxId
                        }
                      })
                    }),
                    (popup) =>
                      popup.run(
                        fireDialogOn(mock.sessionForTarget(popup.page.id), "confirm", "popup-auto"),
                        "fire dialog on popup"
                      )
                  )
                  yield* play.withTabs((tabs) =>
                    tabs.inTab("t1", (tab) =>
                      tab.run(
                        fireDialogOn(mock.sessionForTarget(tab.page.id), "confirm", "tab-auto"),
                        "fire dialog on tab"
                      ))
                  )
                })
              )
              Assert.strictEquals(dialogDecisions.length, 2)
              Assert.strictEquals(dialogDecisions[0].accept, true)
              Assert.strictEquals(dialogDecisions[1].accept, true)
              Assert.notStrictEquals(dialogDecisions[0].sessionId, mainSession)
              Assert.notStrictEquals(dialogDecisions[1].sessionId, mainSession)

              // 3. Dialog fallback set inside a child tab stays scoped to that tab and does not leak to main page
              dialogDecisions.length = 0
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.withTabs((tabs) =>
                    tabs.inTab("child-first", (tab) =>
                      Effect.gen(function*() {
                        yield* tab.given({ dialogs: "accept" })
                        const tabId = tab.page.id
                        yield* tab.run(
                          fireDialogOn(mock.sessionForTarget(tabId), "confirm", "on-child"),
                          "fire on child"
                        )
                      }))
                  )
                  yield* play.run(fireDialogOn(mainSession, "confirm", "main-after-child"), "fire on main page")
                })
              )
              Assert.strictEquals(dialogDecisions.length, 2)
              Assert.notStrictEquals(dialogDecisions[0].sessionId, mainSession)
              Assert.strictEquals(dialogDecisions[0].accept, true)
              Assert.strictEquals(dialogDecisions[1].sessionId, mainSession)
              Assert.strictEquals(dialogDecisions[1].accept, false)

              // 4. Child-page scope attachment cleans up initScript & BrowserClock when inPopup / withTabs exits
              removedScripts.length = 0
              let popupSession: string | undefined = undefined
              let tabSession: string | undefined = undefined
              let popupRemovedBeforeExit = false
              let tabRemovedBeforeExit = false
              let tabClockInstalledOnReentry = false

              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.inPopup(
                    Effect.sync(() => {
                      mock.pushEvent("Target.targetCreated", {
                        targetInfo: {
                          targetId: "popup-scope-1",
                          type: "page",
                          title: "Popup",
                          url: "https://app.test/popup",
                          attached: false,
                          openerId: mainPageId,
                          browserContextId: ctxId
                        }
                      })
                    }),
                    (popup) =>
                      Effect.gen(function*() {
                        yield* popup.given({
                          initScript: () => {},
                          clock: "2026-01-01T00:00:00Z"
                        })
                        popupSession = mock.sessionForTarget(popup.page.id)
                        Assert.isTrue(yield* popup.clock.isInstalled())
                      })
                  )
                  popupRemovedBeforeExit = removedScripts.some((r) => r.sessionId === popupSession)

                  yield* play.withTabs((tabs) =>
                    Effect.gen(function*() {
                      yield* tabs.inTab("scoped-tab", (tab) =>
                        Effect.gen(function*() {
                          yield* tab.given({ clock: "2026-02-01T00:00:00Z" })
                          tabSession = mock.sessionForTarget(tab.page.id)
                        }))
                      yield* tabs.inTab("scoped-tab", (tab) =>
                        Effect.gen(function*() {
                          tabClockInstalledOnReentry = yield* tab.clock.isInstalled()
                        }))
                    })
                  )
                  tabRemovedBeforeExit = removedScripts.some((r) => r.sessionId === tabSession)
                })
              )
              Assert.isTrue(popupRemovedBeforeExit)
              Assert.isTrue(tabClockInstalledOnReentry)
              Assert.isTrue(tabRemovedBeforeExit)
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("releases held requests before onFailure hooks (preserving pendingRequests) and propagates or preserves onFailure timeouts", () =>
        Effect.gen(function*() {
          const events: Array<string> = []
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Fetch.failRequest") {
              events.push(`fail:${cmd.params?.requestId}`)
              return { result: {} }
            }
            if (cmd.method === "Fetch.disable") {
              events.push("disable")
              return { result: {} }
            }
            return undefined
          })

          const SaveReq = Network.define("SaveReq", { method: "POST", url: "**/api/save" })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)

              // 1. releaseAll runs BEFORE onFailure hooks (so page.screenshot() cannot deadlock),
              //    while PlayError.pendingRequests preserves the pending requests snapshot at failure time!
              let hookSawPendingAborted = false
              const err1 = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    hold: [SaveReq],
                    onFailure: () =>
                      Effect.sync(() => {
                        hookSawPendingAborted = events.includes("fail:held-before-hook")
                        events.push("onFailure:ran")
                      })
                  })
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "held-before-hook",
                          request: { url: "https://app.test/api/save", method: "POST", headers: {} },
                          frameId: pageId,
                          resourceType: "Fetch"
                        },
                        sessionId
                      )
                    }),
                    "fire held request"
                  )
                  yield* play.network.expect(SaveReq)
                  return yield* play.run(Effect.fail("step-failed"), "boom")
                })
              ).pipe(Effect.flip)

              Assert.isTrue(Play.isPlayError(err1))
              Assert.strictEquals(err1.pendingRequests.length, 1)
              Assert.includes(err1.pendingRequests[0], "SaveReq")
              Assert.isTrue(hookSawPendingAborted)
              Assert.lessThan(events.indexOf("fail:held-before-hook"), events.indexOf("onFailure:ran"))
              Assert.lessThan(events.indexOf("onFailure:ran"), events.indexOf("disable"))

              // 2. onFailure inherits active play timeout from Play.make({ timeout }) and play.withTimeout(...)
              let observedGivenTimeout: Duration.Duration | undefined = undefined
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    timeout: "55 millis",
                    onFailure: () =>
                      Effect.flatMap(Browser.DefaultTimeout, (t) =>
                        Effect.sync(() => {
                          observedGivenTimeout = t
                        }))
                  })
                  return yield* play.run(Effect.fail("boom"), "fail-given")
                })
              ).pipe(Effect.flip)
              Assert.defined(observedGivenTimeout)
              Assert.strictEquals(Duration.format(observedGivenTimeout!), "55ms")

              let observedWithTimeout: Duration.Duration | undefined = undefined
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    onFailure: () =>
                      Effect.flatMap(Browser.DefaultTimeout, (t) =>
                        Effect.sync(() => {
                          observedWithTimeout = t
                        }))
                  })
                  return yield* play.withTimeout(
                    "35 millis",
                    (timed) => timed.run(Effect.fail("boom"), "fail-withTimeout")
                  )
                })
              ).pipe(Effect.flip)
              Assert.defined(observedWithTimeout)
              Assert.strictEquals(Duration.format(observedWithTimeout!), "35ms")

              // 3. onFailure preserves explicit Browser.withDefaultTimeout(...) wrapped specifically around
              //    play.onFailure(...) when no active timeout override is present at the failure site
              let observedHookOwnTimeout: Duration.Duration | undefined = undefined
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.onFailure(() =>
                    Effect.flatMap(Browser.DefaultTimeout, (t) =>
                      Effect.sync(() => {
                        observedHookOwnTimeout = t
                      }))
                  ).pipe(Browser.withDefaultTimeout("65 millis"))
                  return yield* play.run(Effect.fail("boom"), "fail-no-active-timeout")
                })
              ).pipe(Effect.flip)
              Assert.defined(observedHookOwnTimeout)
              Assert.strictEquals(Duration.format(observedHookOwnTimeout!), "65ms")

              // 4. onFailure also fires when test fails outside a play step (e.g. plain Effect.fail in Effect.gen)
              let bodyFailLabel: string | undefined = undefined
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    onFailure: (ctx) =>
                      Effect.sync(() => {
                        bodyFailLabel = ctx.stepLabel
                      })
                  })
                  void play
                  return yield* Effect.fail("raw-body-error")
                })
              ).pipe(Effect.flip)
              Assert.strictEquals(bodyFailLabel, "test body")
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      (() => {
        const SaveReq = Network.define("SaveReq", { method: "POST", url: "**/api/save*" })
        const expectSingleContext = (ctxs: ReadonlyArray<Play.FailureContext>): Play.FailureContext => {
          Assert.strictEquals(ctxs.length, 1)
          return ctxs[0]
        }
        const makeSnapshotMock = (options?: {
          readonly failExtraTargets?: boolean
          readonly emitNoiseOnRelease?: boolean
        }) => {
          let nextExceptionId = 1
          let createdTargets = 0
          const pushPageErr = (
            pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void,
            sessionId: string | undefined,
            description: string,
            timestamp = 1
          ) =>
            pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp,
                exceptionDetails: {
                  exceptionId: nextExceptionId++,
                  text: "Uncaught",
                  lineNumber: 1,
                  columnNumber: 1,
                  exception: { type: "object", description }
                }
              },
              sessionId
            )
          const pushConsoleErr = (
            pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void,
            sessionId: string | undefined,
            value: string,
            timestamp = 1
          ) =>
            pushEvent(
              "Runtime.consoleAPICalled",
              { type: "error", args: [{ type: "string", value }], executionContextId: 1, timestamp },
              sessionId
            )

          return makeMockBrowser((cmd, pushEvent) => {
            if (cmd.method === "Fetch.failRequest") {
              if (options?.emitNoiseOnRelease) {
                pushPageErr(pushEvent, cmd.sessionId, "TypeError: post-release page noise", 2)
                pushConsoleErr(pushEvent, cmd.sessionId, "post-release console noise", 2)
              }
              return { result: {} }
            }
            if (cmd.method === "Target.createTarget" && options?.failExtraTargets && createdTargets++ > 0) {
              return { error: { code: -32000, message: "tab-open-failed" } }
            }
            if (cmd.method === "Page.navigate" && cmd.params?.url === "https://app.test/setup-fail") {
              queueMicrotask(() => pushPageErr(pushEvent, cmd.sessionId, "TypeError: setup page boom"))
              return { result: { frameId: String(cmd.params?.frameId ?? "target-1"), loaderId: "setup-loader" } }
            }
            return undefined
          }).pipe(
            Effect.map((mock) => ({
              ...mock,
              seed: Effect.fnUntraced(function*(
                play: Play.Play,
                tag: string,
                pageId: string,
                sessionId: string | undefined
              ) {
                mock.pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: `req-${tag}`,
                    request: { url: `https://app.test/api/save-${tag}`, method: "POST", headers: {} },
                    frameId: pageId,
                    resourceType: "Fetch"
                  },
                  sessionId
                )
                pushPageErr(mock.pushEvent, sessionId, `TypeError: ${tag} page boom`)
                pushConsoleErr(mock.pushEvent, sessionId, `${tag} console boom`)
                yield* play.network.expect(SaveReq)
                yield* Effect.yieldNow
                yield* Effect.yieldNow
                Assert.strictEquals(play.pageErrors.length, 1)
                Assert.strictEquals(play.consoleErrors.length, 1)
              })
            }))
          )
        }

        const assertSnapshot = (ctx: Play.FailureContext, tag: string, err?: Play.PlayError) => {
          Assert.equals(ctx.pendingRequests, [`SaveReq (POST https://app.test/api/save-${tag})`])
          Assert.equals(ctx.pageErrors, [`TypeError: ${tag} page boom`])
          Assert.equals(ctx.consoleErrors, [`${tag} console boom`])
          if (err !== undefined) {
            Assert.equals(ctx.pendingRequests, err.pendingRequests)
            Assert.equals(ctx.pageErrors, err.pageErrors)
            Assert.equals(ctx.consoleErrors, err.consoleErrors)
          }
        }

        return Spec.suite("onFailure FailureContext snapshots before releaseAll", [
          Spec.test("snapshots diagnostics for step failure and end-of-scope check failure", () =>
            Effect.gen(function*() {
              const mock = yield* makeSnapshotMock()
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  const page = yield* browser.newPage()
                  const pageId = page.id
                  const sessionId = mock.sessionForTarget(pageId)

                  const stepContexts: Array<Play.FailureContext> = []
                  let stepPendingInHook = -1
                  const stepErr = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page, { hold: [SaveReq] })
                      yield* play.onFailure((ctx) =>
                        Effect.sync(() => {
                          stepContexts.push(ctx)
                          stepPendingInHook = play.network.pending.length
                        })
                      )
                      yield* mock.seed(play, "step", pageId, sessionId)
                      return yield* play.run(Effect.fail("step-failed"), "boom")
                    })
                  ).pipe(Effect.flip)
                  Assert.isTrue(Play.isPlayError(stepErr))
                  Assert.strictEquals(stepPendingInHook, 0)
                  const stepCtx = expectSingleContext(stepContexts)
                  Assert.strictEquals(stepCtx.stepLabel, "boom")
                  Assert.strictEquals(stepCtx.error, "step-failed")
                  assertSnapshot(stepCtx, "step", stepErr)

                  const endContexts: Array<Play.FailureContext> = []
                  let endPendingInHook = -1
                  const endExit = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page, { hold: [SaveReq] })
                      yield* play.onFailure((ctx) =>
                        Effect.sync(() => {
                          endContexts.push(ctx)
                          endPendingInHook = play.network.pending.length
                        })
                      )
                      yield* mock.seed(play, "end", pageId, sessionId)
                    })
                  ).pipe(Effect.exit)
                  if (!Exit.isFailure(endExit)) return Assert.fail("expected end-of-scope check failure")
                  const endErr = Cause.squash(endExit.cause)
                  if (!Play.isPlayError(endErr)) return Assert.fail(`expected PlayError, received: ${String(endErr)}`)
                  Assert.strictEquals(endPendingInHook, 0)
                  const endCtx = expectSingleContext(endContexts)
                  Assert.strictEquals(endCtx.stepLabel, "play end-check (network)")
                  assertSnapshot(endCtx, "end", endErr)
                })
              ).pipe(Effect.provide(mock.layer))
            })),

          Spec.test("snapshots diagnostics before releaseAll on raw test-body Effect.fail, thrown defect, and manual PlayError", () =>
            Effect.gen(function*() {
              const mock = yield* makeSnapshotMock({ emitNoiseOnRelease: true })
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  const page = yield* browser.newPage()
                  const pageId = page.id
                  const sessionId = mock.sessionForTarget(pageId)

                  const bodyContexts: Array<Play.FailureContext> = []
                  let bodyPendingInHook = -1
                  const bodyErr = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page, { hold: [SaveReq] })
                      yield* play.onFailure((ctx) =>
                        Effect.sync(() => {
                          bodyContexts.push(ctx)
                          bodyPendingInHook = play.network.pending.length
                        })
                      )
                      yield* mock.seed(play, "body", pageId, sessionId)
                      return yield* Effect.fail("raw-body-error")
                    })
                  ).pipe(Effect.flip)
                  Assert.strictEquals(bodyErr, "raw-body-error")
                  Assert.strictEquals(bodyPendingInHook, 0)
                  const bodyCtx = expectSingleContext(bodyContexts)
                  Assert.strictEquals(bodyCtx.stepLabel, "test body")
                  Assert.strictEquals(bodyCtx.error, "raw-body-error")
                  assertSnapshot(bodyCtx, "body")

                  const throwContexts: Array<Play.FailureContext> = []
                  let throwPendingInHook = -1
                  const throwExit = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page, { hold: [SaveReq] })
                      yield* play.onFailure((ctx) =>
                        Effect.sync(() => {
                          throwContexts.push(ctx)
                          throwPendingInHook = play.network.pending.length
                        })
                      )
                      yield* mock.seed(play, "throw", pageId, sessionId)
                      throw new Error("sync-body-throw")
                    })
                  ).pipe(Effect.exit)
                  Assert.isTrue(Exit.isFailure(throwExit))
                  Assert.strictEquals(throwPendingInHook, 0)
                  const throwCtx = expectSingleContext(throwContexts)
                  Assert.strictEquals(throwCtx.stepLabel, "test body")
                  Assert.instanceOf(throwCtx.error, Error)
                  Assert.strictEquals((throwCtx.error as Error).message, "sync-body-throw")
                  assertSnapshot(throwCtx, "throw")

                  const manualErr = new Play.PlayError({
                    stepIndex: 99,
                    stepLabel: "manual",
                    transcript: [],
                    pendingRequests: [],
                    pageErrors: [],
                    consoleErrors: [],
                    cause: "manual-cause"
                  })
                  const manualContexts: Array<Play.FailureContext> = []
                  const caughtManual = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page, { hold: [SaveReq] })
                      yield* play.onFailure((ctx) =>
                        Effect.sync(() => {
                          manualContexts.push(ctx)
                        })
                      )
                      yield* mock.seed(play, "manual", pageId, sessionId)
                      return yield* Effect.fail(manualErr)
                    })
                  ).pipe(Effect.flip)
                  Assert.strictEquals(caughtManual, manualErr)
                  const manualCtx = expectSingleContext(manualContexts)
                  Assert.strictEquals(manualCtx.stepLabel, "test body")
                  Assert.strictEquals(manualCtx.error, manualErr)
                  assertSnapshot(manualCtx, "manual")
                })
              ).pipe(Effect.provide(mock.layer))
            })),

          Spec.test("snapshots diagnostics for inTab entry failure and Play.make setup failure", () =>
            Effect.gen(function*() {
              const mock = yield* makeSnapshotMock({ failExtraTargets: true })
              yield* Effect.scoped(
                Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  const page = yield* browser.newPage()
                  const pageId = page.id
                  const sessionId = mock.sessionForTarget(pageId)

                  const tabContexts: Array<Play.FailureContext> = []
                  let tabPendingInHook = -1
                  const tabErr = yield* Effect.scoped(
                    Effect.gen(function*() {
                      const play = yield* Play.make(page, { hold: [SaveReq] })
                      yield* play.onFailure((ctx) =>
                        Effect.sync(() => {
                          tabContexts.push(ctx)
                          tabPendingInHook = play.network.pending.length
                        })
                      )
                      yield* mock.seed(play, "tab", pageId, sessionId)
                      return yield* play.withTabs((tabs) =>
                        tabs.inTab("broken", (tab) => tab.run(Effect.void, "never"))
                      )
                    })
                  ).pipe(Effect.flip)
                  Assert.isTrue(Play.isPlayError(tabErr))
                  Assert.strictEquals(tabErr.stepLabel, "withTabs > inTab(\"broken\")")
                  Assert.strictEquals(tabPendingInHook, 0)
                  const tabCtx = expectSingleContext(tabContexts)
                  Assert.strictEquals(tabCtx.stepLabel, "withTabs > inTab(\"broken\")")
                  assertSnapshot(tabCtx, "tab", tabErr)

                  const setupContexts: Array<Play.FailureContext> = []
                  const setupErr = yield* Effect.scoped(
                    Play.make(page, {
                      url: "https://app.test/setup-fail",
                      failOnPageError: true,
                      onFailure: (ctx) =>
                        Effect.sync(() => {
                          setupContexts.push(ctx)
                        })
                    })
                  ).pipe(Effect.flip)
                  Assert.isTrue(Play.isPlayError(setupErr))
                  const setupCtx = expectSingleContext(setupContexts)
                  Assert.strictEquals(setupCtx.stepLabel, setupErr.stepLabel)
                  Assert.equals(setupCtx.pageErrors, ["TypeError: setup page boom"])
                  Assert.equals(setupCtx.pendingRequests, [])
                  Assert.equals(setupCtx.consoleErrors, [])
                })
              ).pipe(Effect.provide(mock.layer))
            }))
        ])
      })(),

      Spec.test("Play.open acquires an isolated page with context options from BrowserPool and closes it cleanly", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser()
          const poolLayer = BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))

          yield* Effect.gen(function*() {
            const pool = yield* BrowserPool.BrowserPool
            const pageId = yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.open(pool, {
                  context: { viewport: { width: 900, height: 600 } }
                })
                return yield* play.run(Effect.sync(() => play.page.id), "read page id")
              })
            )
            Assert.greaterThan(pageId.length, 0)
            const cmds = yield* mock.sentCommands
            Assert.isTrue(
              cmds.some(
                (c) =>
                  c.method === "Emulation.setDeviceMetricsOverride" &&
                  c.params?.width === 900 &&
                  c.params?.height === 600
              )
            )
          }).pipe(Effect.provide(Layer.merge(mock.layer, poolLayer)))
        })),

      Spec.test("Play.open folds top-level viewport into pool.newPage without duplicate RPCs, preserves sibling context options, and honors context viewport: null", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser()
          const poolLayer = BrowserPool.layerFromBrowser({
            defaultContext: { viewport: PlayFixture.defaultViewport }
          }).pipe(Layer.provide(mock.layer))

          yield* Effect.gen(function*() {
            const pool = yield* BrowserPool.BrowserPool

            // 1. Omitted viewport inherits pool default (1280x720)
            yield* Effect.scoped(Play.open(pool))
            // 2. Top-level viewport folds into pool.newPage (single Emulation.setDeviceMetricsOverride) while preserving sibling context options
            yield* Effect.scoped(
              Play.open(pool, {
                viewport: { width: 390, height: 844 },
                context: { userAgent: "MobileAgent/1.0" }
              })
            )
            // 3. context.viewport: null suppresses viewport emulation completely
            yield* Effect.scoped(Play.open(pool, { context: { viewport: null } }))

            const cmds = yield* mock.sentCommands
            const vpCmds = cmds.filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
            const uaCmds = cmds.filter((c) => c.method === "Emulation.setUserAgentOverride")
            Assert.strictEquals(vpCmds.length, 2)
            Assert.equals(
              vpCmds.map((c) => ({ width: c.params?.width, height: c.params?.height })),
              [
                { width: 1280, height: 720 },
                { width: 390, height: 844 }
              ]
            )
            Assert.strictEquals(uaCmds.length, 1)
            Assert.strictEquals(uaCmds[0]?.params?.userAgent, "MobileAgent/1.0")
          }).pipe(Effect.provide(Layer.merge(mock.layer, poolLayer)))
        })),

      Spec.test("cleans up failed Play.open / Play.make immediately without leaking pool slots or phantom end-check defects", () =>
        Effect.gen(function*() {
          let onFailureCalls = 0
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Page.navigate") {
              const targetUrl = String(cmd.params?.url ?? "")
              if (targetUrl.includes("crash-on-load")) {
                return { result: { frameId: "f", errorText: "net::ERR_CONNECTION_REFUSED" } }
              }
              return { result: { frameId: "f" } }
            }
            return undefined
          })
          const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 2 }).pipe(Layer.provide(mock.layer))

          // Inside one shared Scope, repeatedly fail Play.open (> maxPagesPerBrowser = 2) and catch with Effect.flip:
          // must neither deadlock the pool nor die with a phantom end-of-scope defect on scope close!
          yield* Effect.scoped(
            Effect.gen(function*() {
              const pool = yield* BrowserPool.BrowserPool
              for (let i = 0; i < 4; i++) {
                const err = yield* Play.open(pool, {
                  url: `https://crash-on-load.test/${i}`,
                  failOnPageError: true,
                  onFailure: () =>
                    Effect.sync(() => {
                      onFailureCalls += 1
                    })
                }).pipe(Effect.flip)
                Assert.isTrue(Play.isPlayError(err))
              }

              // A subsequent healthy Play.open still acquires a slot immediately
              const healthy = yield* Play.open(pool, { url: "https://healthy.test/" })
              Assert.isTrue(Play.isPlay(healthy))
            })
          ).pipe(Effect.provide(Layer.merge(mock.layer, poolLayer)))
          Assert.strictEquals(onFailureCalls, 4)

          // Same for failed Play.make inside a shared Page scope: no phantom end-check defect when outer scope exits cleanly
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const pageId = page.id
              const sessionId = mock.sessionForTarget(pageId)
              const err = yield* Play.make(page, {
                failOnPageError: true,
                url: "https://crash-on-load.test/make"
              }).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(err))
              // Even if a pageError was emitted before Play.make failed, no orphaned finalizer remains on outer Scope
              mock.pushEvent(
                "Runtime.exceptionThrown",
                {
                  timestamp: 1,
                  exceptionDetails: {
                    exceptionId: 1,
                    text: "Uncaught",
                    lineNumber: 1,
                    columnNumber: 1,
                    exception: { type: "object", description: "Error: late" }
                  }
                },
                sessionId
              )
              yield* Effect.yieldNow
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("binds child-cursor Frame and timeout in play.expect.all and aggregates noPageErrors/noConsoleErrors", () =>
        Effect.gen(function*() {
          const evalContextIds: Array<unknown> = []
          let activePageId = "target-1"
          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Page.getFrameTree") {
              return {
                result: makeCdpFrameTree(
                  { id: activePageId, loaderId: "l-main", url: "https://app.test/" },
                  [{
                    frame: {
                      id: "child-frame-1",
                      parentId: activePageId,
                      loaderId: "l-child",
                      url: "https://app.test/sub"
                    }
                  }]
                )
              }
            }
            if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "iframe-node-1") {
              return {
                result: {
                  node: {
                    nodeId: 20,
                    backendNodeId: 20,
                    nodeType: 1,
                    nodeName: "IFRAME",
                    localName: "iframe",
                    nodeValue: "",
                    frameId: "child-frame-1"
                  }
                }
              }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const ctxId = cmd.params?.executionContextId
              const op = getLocatorOp(cmd.params)
              const sel = String(getLocatorSpec(cmd.params)?.selector ?? "")
              if (decl.includes("document.title")) return okStr("Host Page")
              if (sel === "iframe.sub" && op === "count") return okNum(1)
              if (sel === "iframe.sub" && decl.includes("__h.resolveSingle(spec)")) {
                return { result: { result: { type: "object", objectId: "iframe-node-1" } } }
              }
              if (sel === ".inner-only") {
                evalContextIds.push(ctxId)
                return okObj({ count: 1, anyVisible: ctxId === 202 })
              }
              if (sel === ".never-visible") return okObj({ count: 1, anyVisible: false })
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              activePageId = page.id
              const sessionId = mock.sessionForTarget(activePageId)
              mock.pushEvent(
                "Runtime.executionContextCreated",
                {
                  context: {
                    id: 202,
                    origin: "https://app.test",
                    name: "",
                    auxData: { frameId: "child-frame-1", isDefault: true }
                  }
                },
                sessionId
              )
              yield* Effect.yieldNow

              yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  yield* play.withinFrame(Locator.css("iframe.sub"), (frame) =>
                    play.expect.all(
                      play.expect.title("Host Page"),
                      frame.expect(Locator.css(".inner-only")).toBeVisible({ timeout: "0 millis" }),
                      play.expect.noPageErrors(),
                      play.expect.noConsoleErrors()
                    ))
                  // No double recording from noPageErrors / noConsoleErrors inside expect.all: only 1 step recorded
                  Assert.strictEquals(play.transcript.length, 1)
                  Assert.contains(evalContextIds, 202)

                  const timedFailFiber = yield* play.withTimeout("40 millis", (timed) =>
                    play.expect.all(
                      timed.expect(Locator.css(".never-visible")).toBeVisible(),
                      play.expect.title("Host Page")
                    )).pipe(Effect.flip, Effect.forkChild)
                  yield* TestClock.adjust("50 millis")
                  const timedFail = yield* Fiber.join(timedFailFiber)
                  Assert.isTrue(Play.isPlayError(timedFail))
                  Assert.includes(timedFail.message, "40ms")

                  mock.pushEvent(
                    "Runtime.exceptionThrown",
                    {
                      timestamp: 1,
                      exceptionDetails: {
                        exceptionId: 1,
                        text: "Uncaught",
                        lineNumber: 1,
                        columnNumber: 1,
                        exception: { type: "object", description: "Error: page-boom" }
                      }
                    },
                    sessionId
                  )
                  mock.pushEvent(
                    "Runtime.consoleAPICalled",
                    {
                      type: "error",
                      args: [{ type: "string", value: "console-boom" }],
                      executionContextId: 1,
                      timestamp: 1
                    },
                    sessionId
                  )
                  yield* Effect.yieldNow
                  yield* Effect.yieldNow

                  const aggErr = yield* play.expect.all(
                    play.expect(Locator.css(".never-visible")).toBeVisible({ timeout: "0 millis" }),
                    play.expect.noPageErrors(),
                    play.expect.noConsoleErrors()
                  ).pipe(Effect.flip)
                  Assert.isTrue(Play.isPlayError(aggErr))
                  Assert.includes(aggErr.stepLabel, "Play.expect.noPageErrors()")
                  Assert.includes(aggErr.stepLabel, "Play.expect.noConsoleErrors()")
                  Assert.includes(aggErr.message, "3 of 3 failed:")
                  Assert.includes(aggErr.message, "page-boom")
                  Assert.includes(aggErr.message, "console-boom")
                })
              )
            })
          ).pipe(Effect.provide(mock.layer))
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("unblocks steps after catching fatal errors when play.given disables failOnPageError and failOnConsoleError", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser((cmd) =>
            cmd.method === "Runtime.callFunctionOn" &&
              String(cmd.params?.functionDeclaration ?? "").includes("document.title")
              ? okStr("Host Page")
              : undefined
          )
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const sessionId = mock.sessionForTarget(page.id)
              const play = yield* Play.make(page, { failOnPageError: true, failOnConsoleError: true })
              mock.pushEvent(
                "Runtime.exceptionThrown",
                {
                  timestamp: 1,
                  exceptionDetails: {
                    exceptionId: 1,
                    text: "Uncaught",
                    lineNumber: 1,
                    columnNumber: 1,
                    exception: { type: "object", description: "Error: expected-crash" }
                  }
                },
                sessionId
              )
              mock.pushEvent(
                "Runtime.consoleAPICalled",
                {
                  type: "error",
                  args: [{ type: "string", value: "expected-console-crash" }],
                  executionContextId: 1,
                  timestamp: 1
                },
                sessionId
              )
              yield* Effect.yieldNow
              yield* Effect.yieldNow

              Assert.isTrue(Exit.isFailure(yield* Effect.exit(play.expect.title("Host Page"))))
              yield* play.given({ failOnPageError: false, failOnConsoleError: false })
              yield* play.expect.title("Host Page")
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("keeps monotonic transcript step numbering across passing and failing play.dialogs.during", () =>
        Effect.gen(function*() {
          const mock = yield* makeCdpDialogMock((cmd) =>
            cmd.method === "Runtime.callFunctionOn" &&
              getLocatorOp(cmd.params) === "actionPoint"
              ? okObj({ status: "ok", point: { x: 10, y: 10 } })
              : undefined
          )
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const fireDialog = mock.makeFireDialog(mock.sessionForTarget(page.id))
              const play = yield* Play.make(page)
              yield* play.dialogs.during(
                play.click(Locator.css(".delete-btn")).pipe(Effect.tap(() => fireDialog("confirm", "Delete?"))),
                Dialogs.accept()
              )
              Assert.equals(play.transcript.map((s) => s.index), [1, 2])
              Assert.includes(play.transcript[0].label, "Locator.click")
              Assert.includes(play.transcript[1].label, "Dialogs.during")

              const missingDialogErr = yield* play.dialogs.during(
                play.click(Locator.css(".delete-btn")),
                Dialogs.accept()
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(missingDialogErr))
              Assert.strictEquals(missingDialogErr.stepIndex, 4)
              Assert.equals(missingDialogErr.transcript.map((s) => s.index), [1, 2, 3, 4])
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("returns void from navigation helpers, forwards ignoreCache, fails lazily on invalid timeout, defaults withClock, and preserves TabbedPlay prototype", () =>
        Effect.gen(function*() {
          const reloadParams: Array<Record<string, unknown>> = []
          let activePageId = "target-1"
          const emitLoad = (
            pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void,
            sessionId: string | undefined,
            loaderId: string,
            url: string
          ) => {
            const frameId = activePageId
            queueMicrotask(() => {
              pushEvent(
                "Page.frameNavigated",
                { frame: makeCdpFrameInfo({ id: frameId, loaderId, url, name: "" }) },
                sessionId
              )
              pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "DOMContentLoaded", timestamp: 1 }, sessionId)
              pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 2 }, sessionId)
            })
          }
          const mock = yield* makeMockBrowser(
            makeNavAndContentHandler((cmd, pushEvent) => {
              if (cmd.method === "Page.reload") {
                reloadParams.push((cmd.params as Record<string, unknown>) ?? {})
                emitLoad(pushEvent, cmd.sessionId, `reload-${cmd.id}`, "https://app.test/page")
                return { result: {} }
              }
              if (cmd.method === "Page.getNavigationHistory") {
                return {
                  result: {
                    currentIndex: 1,
                    entries: [
                      { id: 1, url: "https://app.test/prev", title: "Prev" },
                      { id: 2, url: "https://app.test/curr", title: "Curr" },
                      { id: 3, url: "https://app.test/next", title: "Next" }
                    ]
                  }
                }
              }
              if (cmd.method === "Page.navigateToHistoryEntry") {
                emitLoad(pushEvent, cmd.sessionId, `hist-${cmd.id}`, "https://app.test/hist")
                return { result: {} }
              }
              return undefined
            })
          )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              activePageId = page.id
              const play = yield* Play.make(page)
              Assert.strictEquals(yield* play.goto("https://app.test/page"), undefined)
              Assert.strictEquals(yield* play.reload({ ignoreCache: true }), undefined)
              Assert.strictEquals(yield* play.goBack(), undefined)
              Assert.strictEquals(yield* play.goForward(), undefined)
              Assert.strictEquals(reloadParams.at(-1)?.ignoreCache, true)

              const badTimeoutEffect = play.goto("https://app.test/bad-timeout", { timeout: "not-a-duration" as any })
              Assert.isTrue(Play.isPlayError(yield* badTimeoutEffect.pipe(Effect.flip)))

              yield* play.withClock((clocked) =>
                Effect.map(clocked.clock.isInstalled(), (installed) => Assert.isTrue(installed))
              )
              yield* play.withTabs((tabs) =>
                Effect.sync(() => {
                  Assert.strictEquals(String(tabs), "[object Object]")
                  Assert.isTrue(Object.prototype.hasOwnProperty.call(tabs, "inTab"))
                })
              )
            })
          ).pipe(Effect.provide(mock.layer))
        }))
    ])
  ]),

  Spec.suite("Play.open with @effect/vitest BrowserPool layer", [
    Spec.test("acquires isolated page from BrowserPool, polls on live clock, and supports withTabs", () =>
      Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        const play = yield* Play.open(pool, {
          timeout: "1 second",
          context: { viewport: { width: 1280, height: 720 } }
        })
        yield* play.expect.title("Pool Play", { interval: "10 millis" })
        yield* play.withTabs((tabs) =>
          tabs.inTab("second", (tab) =>
            Effect.gen(function*() {
              yield* tab.goto("https://app.test/tab-2")
              yield* tab.expect.url("https://app.test/tab-2")
            }))
        )
      })),

    Spec.test("times out cleanly on live clock when title never matches", () =>
      Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        const play = yield* Play.open(pool)
        const err = yield* play.expect.title("Never Matches", { timeout: "30 millis", interval: "10 millis" }).pipe(
          Effect.flip
        )
        Assert.isTrue(Play.isPlayError(err))
      }))
  ]).pipe(Spec.provideShared(mockPoolLayer)),

  Spec.suite("Play.make with @effect/vitest Page layer", [
    Spec.test("derives mainFrame from Page handle when layer supplies Page.Page", () =>
      Effect.gen(function*() {
        const page = yield* Page.Page
        const play = yield* Play.make(page)
        yield* play.expect.title("Page Layer Play")
        yield* play.expect(Locator.css(".status")).toHaveText("Frame OK")
      }))
  ]).pipe(Spec.provideShared(mockPageOnlyLayer)),

  (() => {
    const pushPopup = (
      pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void,
      targetId: string,
      openerId: string,
      browserContextId: string | undefined
    ) =>
      Effect.sync(() => {
        pushEvent("Target.targetCreated", {
          targetInfo: {
            targetId,
            type: "page",
            title: targetId,
            url: `https://app.test/${targetId}`,
            attached: false,
            openerId,
            browserContextId
          }
        })
      })

    return Spec.suite("Play cursor isolation and fatal-error consumption", [
      Spec.test("isolates popup timeout, failOnPageError, dialogs, and onFailure, clears consumed fatal errors, and unholds requests during onFailure", () =>
        Effect.gen(function*() {
          const Save = Network.define("Save", { method: "POST", url: "https://app.test/api/save" })
          const continued: Array<string> = []
          const hookLog: Array<string> = []

          const mock = yield* makeMockBrowser((cmd) => {
            if (cmd.method === "Fetch.continueRequest") {
              continued.push(String(cmd.params?.requestId ?? ""))
              return { result: {} }
            }
            if (cmd.method === "Runtime.callFunctionOn") {
              const op = getLocatorOp(cmd.params)
              if (op === "actionPoint") return okObj({ status: "ok", point: { x: 10, y: 10 } })
              if (op === "isChecked") return okObj({ status: "ok", value: true })
              return okObj({ status: "ok" })
            }
            return undefined
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext()
              const page = yield* ctx.newPage
              const ctxId = ctx.id
              const mainId = page.id
              const mainSession = mock.sessionForTarget(mainId)

              const err = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { timeout: "5 seconds", failOnPageError: true, hold: [Save] })

                  const loc = Locator.css("#btn")
                  yield* play.dblclick(loc)
                  yield* play.blur(loc)
                  yield* play.uncheck(loc)
                  yield* play.scrollIntoViewIfNeeded(loc)

                  // Consumed fatal pageError is NOT sticky when caught by caller
                  const caught = yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Runtime.exceptionThrown",
                        {
                          timestamp: 1,
                          exceptionDetails: { exceptionId: 1, text: "transient crash", lineNumber: 0, columnNumber: 0 }
                        },
                        mainSession
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "trigger crash"
                  ).pipe(Effect.flip)
                  Assert.isTrue(Play.isPlayError(caught))
                  yield* play.run(Effect.void, "after caught crash")

                  // Child popup cursor isolates timeout, failOnPageError, dialog queue, and scoped onFailure hook
                  yield* play.dialogs.expect({
                    match: { type: "alert", message: "main-only" },
                    action: Dialogs.accept()
                  })
                  yield* play.inPopup(
                    pushPopup(mock.pushEvent, "pop-iso", mainId, ctxId),
                    (popup) =>
                      Effect.gen(function*() {
                        yield* popup.given({
                          timeout: "250 millis",
                          failOnPageError: false,
                          onFailure: () =>
                            Effect.sync(() => {
                              hookLog.push("popup-hook")
                            })
                        })
                        const popSession = mock.sessionForTarget(popup.page.id)
                        yield* popup.run(
                          Effect.sync(() => {
                            mock.pushEvent(
                              "Runtime.exceptionThrown",
                              {
                                timestamp: 2,
                                exceptionDetails: {
                                  exceptionId: 2,
                                  text: "popup-ignored",
                                  lineNumber: 0,
                                  columnNumber: 0
                                }
                              },
                              popSession
                            )
                            mock.pushEvent(
                              "Page.javascriptDialogOpening",
                              {
                                url: "https://app.test/pop",
                                message: "popup-unexpected",
                                type: "alert",
                                defaultPrompt: ""
                              },
                              popSession
                            )
                          }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                          "popup error and dialog"
                        )
                      })
                  )

                  const rootTimeout = yield* play.run(Browser.DefaultTimeout, "read root timeout")
                  Assert.strictEquals(Duration.toMillis(rootTimeout!), 5000)

                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Page.javascriptDialogOpening",
                        { url: "https://app.test", message: "main-only", type: "alert", defaultPrompt: "" },
                        mainSession
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "fire main dialog"
                  )
                  yield* play.dialogs.expectAllConsumed()

                  // New requests triggered while onFailure runs bypass released hold routes instead of deadlocking
                  yield* play.onFailure(() =>
                    Effect.sync(() => {
                      hookLog.push("root-hook")
                      mock.pushEvent(
                        "Fetch.requestPaused",
                        {
                          requestId: "req-during-hook",
                          request: { url: "https://app.test/api/save", method: "POST", headers: {} }
                        },
                        mainSession
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
                  )

                  return yield* play.run(Effect.fail("final-boom"), "fail intentionally")
                })
              ).pipe(Effect.flip)

              Assert.isTrue(Play.isPlayError(err))
              Assert.equals(hookLog, ["root-hook"])
              Assert.contains(continued, "req-during-hook")
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("runs scoped popup onFailure only for active failures without leaking caught failures", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser()
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext()
              const page = yield* ctx.newPage
              const ctxId = ctx.id
              const mainId = page.id
              const scopedHooks: Array<string> = []

              const popupStepErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page)
                  const caughtPopup = yield* play.inPopup(
                    pushPopup(mock.pushEvent, "pop-caught", mainId, ctxId),
                    (popup) =>
                      Effect.gen(function*() {
                        yield* popup.onFailure(() =>
                          Effect.sync(() => {
                            scopedHooks.push("caught-popup-hook")
                          })
                        )
                        return yield* popup.run(Effect.fail("same-msg"), "caught failure")
                      })
                  ).pipe(Effect.flip)
                  Assert.isTrue(Play.isPlayError(caughtPopup))

                  return yield* play.inPopup(
                    pushPopup(mock.pushEvent, "pop-fail", mainId, ctxId),
                    (popup) =>
                      Effect.gen(function*() {
                        yield* popup.onFailure(() =>
                          Effect.sync(() => {
                            scopedHooks.push("active-popup-hook")
                          })
                        )
                        return yield* popup.run(Effect.fail("same-msg"), "active failure")
                      })
                  )
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(popupStepErr))
              Assert.equals(scopedHooks, ["active-popup-hook"])
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("does not swallow uncaught main-page errors occurring after entering inPopup", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser()
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext()
              const page = yield* ctx.newPage
              const ctxId = ctx.id
              const mainId = page.id
              const mainSession = mock.sessionForTarget(mainId)

              const innerPageErrExit = yield* Effect.exit(
                Effect.scoped(
                  Effect.gen(function*() {
                    const play = yield* Play.make(page, { failOnPageError: true })
                    yield* play.inPopup(
                      pushPopup(mock.pushEvent, "pop-err", mainId, ctxId),
                      () =>
                        Effect.sync(() => {
                          mock.pushEvent(
                            "Runtime.exceptionThrown",
                            {
                              timestamp: 3,
                              exceptionDetails: {
                                exceptionId: 3,
                                text: "must-not-be-swallowed",
                                lineNumber: 0,
                                columnNumber: 0
                              }
                            },
                            mainSession
                          )
                        }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow))
                    )
                  })
                )
              )
              Assert.isTrue(Exit.isFailure(innerPageErrExit))
              if (Exit.isFailure(innerPageErrExit)) {
                Assert.includes(String(Cause.squash(innerPageErrExit.cause)), "must-not-be-swallowed")
              }
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("includes current pageUrl in PlayError transcripts and FailureContext across step, popup, end-check, body, and closed-page failures", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser(makeNavAndContentHandler())
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext()
              const page = yield* ctx.newPage
              const ctxId = ctx.id
              const mainId = page.id
              const mainSession = mock.sessionForTarget(mainId)

              // 1. Step failure after an unexpected redirect reports the redirected URL
              const redirectHooks: Array<Option.Option<string>> = []
              const redirectErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    url: "http://127.0.0.1:54321/start",
                    onFailure: (fctx) =>
                      Effect.sync(() => {
                        redirectHooks.push(fctx.pageUrl)
                      })
                  })
                  yield* play.run(
                    Effect.sync(() => {
                      mock.pushEvent(
                        "Page.frameNavigated",
                        {
                          frame: {
                            id: mainId,
                            loaderId: "loader-redirect",
                            url: "http://127.0.0.1:3000/wrong-port"
                          }
                        },
                        mainSession
                      )
                    }).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow)),
                    "Locator.click \"Continue\""
                  )
                  return yield* play.run(Effect.fail("element-not-visible"), "Expect.visible \"role=main\"")
                })
              ).pipe(Effect.flip)

              Assert.isTrue(Play.isPlayError(redirectErr))
              Assert.equals(redirectErr.pageUrl, Option.some("http://127.0.0.1:3000/wrong-port"))
              const msgLines = redirectErr.message.split("\n")
              Assert.strictEquals(msgLines[0], "Play failed at step 3: Expect.visible \"role=main\"")
              Assert.strictEquals(msgLines[1], "Page URL: http://127.0.0.1:3000/wrong-port")
              Assert.includes(redirectErr.message, "✓ 1. given.url \"http://127.0.0.1:54321/start\"")
              Assert.includes(redirectErr.message, "✓ 2. Locator.click \"Continue\"")
              Assert.includes(redirectErr.message, "✗ 3. Expect.visible \"role=main\"")
              Assert.equals(redirectHooks, [Option.some("http://127.0.0.1:3000/wrong-port")])

              // 2. Popup failure reports the popup's page URL rather than the opener's URL
              const popupErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, { url: "https://app.test/opener" })
                  return yield* play.inPopup(
                    pushPopup(mock.pushEvent, "pop-url", mainId, ctxId),
                    (popup) =>
                      Effect.gen(function*() {
                        yield* popup.goto("https://app.test/popup-redirect")
                        return yield* popup.run(Effect.fail("popup-boom"), "popup step")
                      })
                  )
                })
              ).pipe(Effect.flip)

              Assert.isTrue(Play.isPlayError(popupErr))
              Assert.equals(popupErr.pageUrl, Option.some("https://app.test/popup-redirect"))
              Assert.includes(popupErr.message, "Page URL: https://app.test/popup-redirect")

              // 3. End-of-play check failure captures current page URL on PlayError and FailureContext
              const endCheckHooks: Array<Option.Option<string>> = []
              const endCheckExit = yield* Effect.exit(
                Effect.scoped(
                  Effect.gen(function*() {
                    const play = yield* Play.make(page, {
                      url: "https://app.test/checkout",
                      onFailure: (fctx) =>
                        Effect.sync(() => {
                          endCheckHooks.push(fctx.pageUrl)
                        })
                    })
                    yield* play.dialogs.expect({
                      match: { type: "alert", message: "confirm" },
                      action: Dialogs.accept()
                    })
                  })
                )
              )
              Assert.isTrue(Exit.isFailure(endCheckExit))
              if (Exit.isFailure(endCheckExit)) {
                const squashed = Cause.squash(endCheckExit.cause)
                Assert.isTrue(Play.isPlayError(squashed))
                if (Play.isPlayError(squashed)) {
                  Assert.equals(squashed.pageUrl, Option.some("https://app.test/checkout"))
                  Assert.includes(squashed.message, "Page URL: https://app.test/checkout")
                }
              }
              Assert.equals(endCheckHooks, [Option.some("https://app.test/checkout")])

              // 4. Direct test body failure captures current page URL in FailureContext
              const bodyHooks: Array<Option.Option<string>> = []
              yield* Effect.scoped(
                Effect.gen(function*() {
                  yield* Play.make(page, {
                    url: "https://app.test/body-fail",
                    onFailure: (fctx) =>
                      Effect.sync(() => {
                        bodyHooks.push(fctx.pageUrl)
                      })
                  })
                  return yield* Effect.fail("body-boom")
                })
              ).pipe(Effect.flip)
              Assert.equals(bodyHooks, [Option.some("https://app.test/body-fail")])

              // 5. Closed page omits pageUrl cleanly without masking the underlying failure
              const closedPageScope = yield* Scope.make()
              const closedPage = yield* ctx.newPage.pipe(Scope.provide(closedPageScope))
              const closedErr = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(closedPage, { url: "https://app.test/closing" })
                  yield* Scope.close(closedPageScope, Exit.void)
                  return yield* play.run(Effect.fail("after-close"), "step after close")
                })
              ).pipe(Effect.flip)
              Assert.isTrue(Play.isPlayError(closedErr))
              Assert.isTrue(Option.isNone(closedErr.pageUrl))
              Assert.notIncludes(closedErr.message, "Page URL:")
              Assert.includes(closedErr.message, "after-close")

              // 6. Manual PlayError without pageUrl or with empty pageUrl omits Page URL line
              const noUrlErr = new Play.PlayError({
                stepIndex: 1,
                stepLabel: "manual",
                transcript: [],
                pendingRequests: [],
                pageErrors: [],
                consoleErrors: [],
                cause: "manual-cause"
              })
              Assert.isTrue(Option.isNone(noUrlErr.pageUrl))
              Assert.notIncludes(noUrlErr.message, "Page URL:")

              const emptyUrlErr = new Play.PlayError({
                stepIndex: 1,
                stepLabel: "manual-empty",
                pageUrl: Option.some(""),
                transcript: [],
                pendingRequests: [],
                pageErrors: [],
                consoleErrors: [],
                cause: "manual-cause"
              })
              Assert.notIncludes(emptyUrlErr.message, "Page URL:")
              Assert.isTrue(Option.isNone(emptyUrlErr.artifacts))
              Assert.notIncludes(emptyUrlErr.message, "Artifacts:")
            })
          ).pipe(Effect.provide(mock.layer))
        })),

      Spec.test("captures PNG screenshots, HTML snapshots, and transcripts on failure via SetupOptions.artifacts and Play.layerArtifacts", () =>
        Effect.gen(function*() {
          const fakePngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
          const fakePngBase64 = Buffer.from(fakePngBytes).toString("base64")
          const fakeHtml = "<!DOCTYPE html><html><body><h1>Checkout Error</h1></body></html>"
          const makeArtifactMock = () =>
            makeMockBrowser(makeNavAndContentHandler((cmd) => {
              if (cmd.method === "Page.captureScreenshot") {
                return { result: { data: fakePngBase64 } }
              }
              if (cmd.method === "Runtime.callFunctionOn") {
                const decl = String(cmd.params?.functionDeclaration ?? "")
                if (decl.includes("outerHTML") || decl.includes("doctype")) {
                  return okStr(fakeHtml)
                }
              }
              return undefined
            }))

          const makeMemoryFs = () => {
            const files = new Map<string, Uint8Array>()
            const createdDirs: Array<string> = []
            const layer = FileSystem.layerNoop({
              makeDirectory: (dir) =>
                Effect.sync(() => {
                  createdDirs.push(dir)
                }),
              writeFile: (filePath, data) =>
                Effect.sync(() => {
                  files.set(filePath, data.slice())
                })
            })
            return { files, createdDirs, layer }
          }

          // 1. Step failure with screenshot + html + transcript ("only-on-failure") writes all 3 files
          //    and enriches PlayError.artifacts, PlayError.message, and FailureContext.artifacts
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const seenContexts: Array<Play.FailureContext> = []

            const err = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const play = yield* Play.make(page, {
                  url: "https://shop.test/checkout",
                  artifacts: {
                    directory: "/tmp/play-artifacts",
                    name: "checkout / order",
                    screenshot: "only-on-failure",
                    html: "only-on-failure",
                    transcript: "only-on-failure"
                  },
                  onFailure: (fctx) =>
                    Effect.sync(() => {
                      seenContexts.push(fctx)
                    })
                })
                return yield* play.run(Effect.fail("button-not-found"), "click \"Pay\"")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)), Effect.flip)

            Assert.isTrue(Play.isPlayError(err))
            Assert.isTrue(Option.isSome(err.artifacts))
            if (Option.isSome(err.artifacts)) {
              const saved = err.artifacts.value
              Assert.isTrue(saved.screenshot !== undefined)
              Assert.isTrue(saved.html !== undefined)
              Assert.isTrue(saved.transcript !== undefined)
              Assert.isTrue(saved.screenshot!.startsWith("/tmp/play-artifacts/checkout-order-step-2-"))
              Assert.isTrue(saved.screenshot!.endsWith(".png"))
              Assert.isTrue(saved.html!.endsWith(".html"))
              Assert.isTrue(saved.transcript!.endsWith(".txt"))

              const pngOnDisk = memFs.files.get(saved.screenshot!)
              const htmlOnDisk = memFs.files.get(saved.html!)
              const txtOnDisk = memFs.files.get(saved.transcript!)
              Assert.isTrue(pngOnDisk !== undefined)
              Assert.isTrue(htmlOnDisk !== undefined)
              Assert.isTrue(txtOnDisk !== undefined)
              Assert.equals(Array.from(pngOnDisk!), Array.from(fakePngBytes))
              Assert.strictEquals(new TextDecoder().decode(htmlOnDisk!), fakeHtml)
              const transcriptText = new TextDecoder().decode(txtOnDisk!)
              Assert.includes(transcriptText, "Play failed at step 2: click \"Pay\"")
              Assert.includes(transcriptText, "Page URL: https://shop.test/checkout")
              Assert.includes(transcriptText, "button-not-found")

              Assert.includes(err.message, "Page URL: https://shop.test/checkout")
              Assert.includes(err.message, "Artifacts:")
              Assert.includes(err.message, `  - screenshot: ${saved.screenshot}`)
              Assert.includes(err.message, `  - html: ${saved.html}`)
              Assert.includes(err.message, `  - transcript: ${saved.transcript}`)
            }
            Assert.strictEquals(seenContexts.length, 1)
            Assert.equals(seenContexts[0]!.artifacts, err.artifacts)
            Assert.equals(seenContexts[0]!.pageUrl, Option.some("https://shop.test/checkout"))
          }

          // 2. Passing test under "only-on-failure" writes zero files and does not create directory
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const play = yield* Play.make(page, {
                  url: "https://shop.test/ok",
                  artifacts: {
                    directory: "/tmp/no-files-dir",
                    screenshot: "only-on-failure",
                    html: "only-on-failure",
                    transcript: "only-on-failure"
                  }
                })
                yield* play.run(Effect.void, "verify ok")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)))

            Assert.strictEquals(memFs.files.size, 0)
            Assert.strictEquals(memFs.createdDirs.length, 0)
          }

          // 3. Passing test under "on" captures all enabled artifacts
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const play = yield* Play.make(page, {
                  url: "https://shop.test/always",
                  artifacts: {
                    directory: "/tmp/always-dir",
                    name: "always-case",
                    screenshot: "on",
                    html: "on",
                    transcript: "on"
                  }
                })
                yield* play.run(Effect.void, "step-pass")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)))

            Assert.strictEquals(memFs.files.size, 3)
            const paths = Array.from(memFs.files.keys())
            Assert.isTrue(paths.some((p) => p.includes("always-case-passed-") && p.endsWith(".png")))
            Assert.isTrue(paths.some((p) => p.includes("always-case-passed-") && p.endsWith(".html")))
            const txtPath = paths.find((p) => p.includes("always-case-passed-") && p.endsWith(".txt"))!
            const txt = new TextDecoder().decode(memFs.files.get(txtPath)!)
            Assert.includes(txt, "Play passed")
            Assert.includes(txt, "Page URL: https://shop.test/always")
            Assert.includes(txt, "step-pass")
          }

          // 4. Suite-wide Play.layerArtifacts captures FileSystem once, applies defaults to Play.open,
          //    and supports per-call overrides without exposing FileSystem to test bodies
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const suiteLayer = Layer.mergeAll(
              BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer)),
              Play.layerArtifacts({
                directory: "/tmp/suite-artifacts",
                screenshot: "only-on-failure",
                html: "only-on-failure"
              }).pipe(Layer.provide(memFs.layer))
            )

            // 4a. Default suite settings on failing Play.open (no FileSystem in test R!)
            const defaultErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const pool = yield* BrowserPool.BrowserPool
                const play = yield* Play.open(pool, { url: "https://suite.test/a" })
                return yield* play.run(Effect.fail("suite-fail"), "step-a")
              })
            ).pipe(Effect.provide(suiteLayer), Effect.flip)

            Assert.isTrue(Play.isPlayError(defaultErr))
            Assert.isTrue(Option.isSome(defaultErr.artifacts))
            if (Option.isSome(defaultErr.artifacts)) {
              Assert.isTrue(defaultErr.artifacts.value.screenshot !== undefined)
              Assert.isTrue(defaultErr.artifacts.value.html !== undefined)
              Assert.isUndefined(defaultErr.artifacts.value.transcript)
            }

            // 4b. Per-call override disables screenshot and enables transcript
            const overrideErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const pool = yield* BrowserPool.BrowserPool
                const play = yield* Play.open(pool, {
                  url: "https://suite.test/b",
                  artifacts: {
                    name: "override-case",
                    screenshot: "off",
                    transcript: "only-on-failure"
                  }
                })
                return yield* play.run(Effect.fail("override-fail"), "step-b")
              })
            ).pipe(Effect.provide(suiteLayer), Effect.flip)

            Assert.isTrue(Play.isPlayError(overrideErr))
            Assert.isTrue(Option.isSome(overrideErr.artifacts))
            if (Option.isSome(overrideErr.artifacts)) {
              Assert.isUndefined(overrideErr.artifacts.value.screenshot)
              Assert.isTrue(overrideErr.artifacts.value.html !== undefined)
              Assert.isTrue(overrideErr.artifacts.value.transcript !== undefined)
              Assert.isTrue(overrideErr.artifacts.value.html!.startsWith("/tmp/suite-artifacts/override-case-"))
            }
          }

          // 5. End-of-scope check failure and direct test-body failure both capture artifacts
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const endHooks: Array<Option.Option<Play.SavedArtifacts>> = []
            const endExit = yield* Effect.exit(
              Effect.scoped(
                Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  const page = yield* browser.newPage()
                  const play = yield* Play.make(page, {
                    url: "https://shop.test/end-check",
                    artifacts: {
                      directory: "/tmp/end-check",
                      screenshot: "only-on-failure",
                      html: "only-on-failure"
                    },
                    onFailure: (fctx) =>
                      Effect.sync(() => {
                        endHooks.push(fctx.artifacts)
                      })
                  })
                  yield* play.dialogs.expect({
                    match: { type: "alert", message: "missing" },
                    action: Dialogs.accept()
                  })
                })
              )
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)))

            Assert.isTrue(Exit.isFailure(endExit))
            if (Exit.isFailure(endExit)) {
              const squashed = Cause.squash(endExit.cause)
              Assert.isTrue(Play.isPlayError(squashed))
              if (Play.isPlayError(squashed)) {
                Assert.isTrue(Option.isSome(squashed.artifacts))
                Assert.includes(squashed.message, "Artifacts:")
                Assert.equals(endHooks, [squashed.artifacts])
              }
            }

            const bodyHooks: Array<Option.Option<Play.SavedArtifacts>> = []
            yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                yield* Play.make(page, {
                  url: "https://shop.test/body-err",
                  artifacts: {
                    directory: "/tmp/body-err",
                    html: "only-on-failure"
                  },
                  onFailure: (fctx) =>
                    Effect.sync(() => {
                      bodyHooks.push(fctx.artifacts)
                    })
                })
                return yield* Effect.fail("body-boom")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)), Effect.flip)

            Assert.strictEquals(bodyHooks.length, 1)
            Assert.isTrue(Option.isSome(bodyHooks[0]!))
            if (Option.isSome(bodyHooks[0]!)) {
              Assert.isTrue(bodyHooks[0]!.value.html !== undefined)
            }
          }

          // 6. Closed page before teardown logs warnings and surfaces original PlayError without teardown defect
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const closedPageScope = yield* Scope.make()
            const closedErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage().pipe(Scope.provide(closedPageScope))
                const play = yield* Play.make(page, {
                  url: "https://shop.test/closing",
                  artifacts: {
                    directory: "/tmp/closed-dir",
                    screenshot: "only-on-failure",
                    html: "only-on-failure"
                  }
                })
                yield* Scope.close(closedPageScope, Exit.void)
                return yield* play.run(Effect.fail("original-failure"), "step-after-close")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)), Effect.flip)

            Assert.isTrue(Play.isPlayError(closedErr))
            Assert.includes(closedErr.message, "original-failure")
            Assert.isTrue(Option.isNone(closedErr.artifacts))
          }

          // 7. Hung screenshot capture respects bounded timeout and still saves HTML + transcript
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const err = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const rawPage = yield* browser.newPage()
                const hungPage: Page.Page = {
                  ...rawPage,
                  screenshot: (() => Effect.never) as Page.Page["screenshot"]
                }
                const play = yield* Play.make(hungPage, {
                  url: "https://shop.test/hung",
                  artifacts: {
                    directory: "/tmp/hung-dir",
                    screenshot: "only-on-failure",
                    html: "only-on-failure",
                    transcript: "only-on-failure",
                    timeout: "50 millis"
                  }
                })
                return yield* play.run(Effect.fail("hung-step-fail"), "hung-step")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)), Effect.flip)

            Assert.isTrue(Play.isPlayError(err))
            Assert.includes(err.message, "hung-step-fail")
            Assert.isTrue(Option.isSome(err.artifacts))
            if (Option.isSome(err.artifacts)) {
              Assert.isUndefined(err.artifacts.value.screenshot)
              Assert.isTrue(err.artifacts.value.html !== undefined)
              Assert.isTrue(err.artifacts.value.transcript !== undefined)
            }
          }

          // 8. Parallel failing runs writing to the same directory produce unique non-colliding paths
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const poolLayer = BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
            const errors = yield* Effect.all(
              [0, 1, 2, 3].map(() =>
                Effect.scoped(
                  Effect.gen(function*() {
                    const pool = yield* BrowserPool.BrowserPool
                    const play = yield* Play.open(pool, {
                      url: "https://shop.test/parallel",
                      artifacts: {
                        directory: "/tmp/parallel-dir",
                        name: "same-name",
                        screenshot: "only-on-failure",
                        html: "only-on-failure"
                      }
                    })
                    return yield* play.run(Effect.fail("parallel-fail"), "same-step")
                  })
                ).pipe(Effect.flip)
              ),
              { concurrency: "unbounded" }
            ).pipe(Effect.provide(Layer.merge(poolLayer, memFs.layer)))

            const screenshotPaths = new Set<string>()
            const htmlPaths = new Set<string>()
            for (const err of errors) {
              Assert.isTrue(Play.isPlayError(err))
              if (Play.isPlayError(err) && Option.isSome(err.artifacts)) {
                screenshotPaths.add(err.artifacts.value.screenshot!)
                htmlPaths.add(err.artifacts.value.html!)
              }
            }
            Assert.strictEquals(screenshotPaths.size, 4)
            Assert.strictEquals(htmlPaths.size, 4)
            Assert.strictEquals(memFs.files.size, 8)
          }

          // 9. Missing FileSystem.FileSystem logs warning without masking the original PlayError
          {
            const mock = yield* makeArtifactMock()
            const err = yield* Effect.promise(() =>
              Effect.runPromise(
                Effect.scoped(
                  Effect.gen(function*() {
                    const browser = yield* Browser.Browser
                    const page = yield* browser.newPage()
                    const play = yield* Play.make(page, {
                      url: "https://shop.test/no-fs",
                      artifacts: {
                        directory: "/tmp/no-fs",
                        screenshot: "only-on-failure"
                      }
                    })
                    return yield* play.run(Effect.fail("no-fs-failure"), "no-fs-step")
                  })
                ).pipe(Effect.provide(mock.layer), Effect.flip)
              )
            )

            Assert.isTrue(Play.isPlayError(err))
            Assert.includes(err.message, "no-fs-failure")
            Assert.isTrue(Option.isNone(err.artifacts))
          }

          // 10. Direct Effect.provideService(Play.DefaultArtifacts, ...) + play.given({ artifacts }) override
          {
            const mock = yield* makeArtifactMock()
            const memFs = makeMemoryFs()
            const err = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const play = yield* Play.make(page, { url: "https://shop.test/ctx" })
                yield* play.given({
                  artifacts: {
                    name: "given-override",
                    transcript: "only-on-failure"
                  }
                })
                return yield* play.run(Effect.fail("ctx-fail"), "ctx-step")
              })
            ).pipe(
              Effect.provideService(Play.DefaultArtifacts, {
                directory: "/tmp/ctx-artifacts",
                screenshot: "only-on-failure"
              }),
              Effect.provide(Layer.merge(mock.layer, memFs.layer)),
              Effect.flip
            )

            Assert.isTrue(Play.isPlayError(err))
            Assert.isTrue(Option.isSome(err.artifacts))
            if (Option.isSome(err.artifacts)) {
              Assert.isTrue(err.artifacts.value.screenshot?.startsWith("/tmp/ctx-artifacts/given-override-"))
              Assert.isTrue(err.artifacts.value.transcript?.startsWith("/tmp/ctx-artifacts/given-override-"))
              Assert.isUndefined(err.artifacts.value.html)
            }
          }

          // 11. artifacts.aria writes .aria.txt concurrently, reports `- aria:` in PlayError.message,
          //     and saved transcript includes Failed HTTP/network requests
          {
            const fakeAria = "- main:\n  - heading \"Checkout Error\" [level=1]\n  - button \"Retry\""
            const mock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
              if (cmd.method === "Page.captureScreenshot") {
                return { result: { data: fakePngBase64 } }
              }
              if (cmd.method === "Runtime.callFunctionOn") {
                const decl = String(cmd.params?.functionDeclaration ?? "")
                if (decl.includes("ariaSnapshot")) {
                  return okStr(fakeAria)
                }
                if (decl.includes("outerHTML") || decl.includes("doctype")) {
                  return okStr(fakeHtml)
                }
              }
              return undefined
            }))
            const memFs = makeMemoryFs()
            const err = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const sessionId = mock.sessionForTarget(page.id)
                const play = yield* Play.make(page, {
                  url: "https://shop.test/aria-art",
                  artifacts: {
                    directory: "/tmp/aria-artifacts",
                    name: "aria-case",
                    screenshot: "only-on-failure",
                    aria: "only-on-failure",
                    html: "only-on-failure",
                    transcript: "only-on-failure"
                  }
                })
                yield* Effect.sync(() => {
                  mock.pushEvent(
                    "Network.requestWillBeSent",
                    {
                      requestId: "art-500",
                      loaderId: "l-1",
                      documentURL: "https://shop.test/aria-art",
                      request: { url: "https://shop.test/api/pay", method: "POST", headers: {} },
                      timestamp: 1,
                      wallTime: 1,
                      initiator: { type: "script" },
                      type: "Fetch",
                      frameId: page.id
                    },
                    sessionId
                  )
                  mock.pushEvent(
                    "Network.responseReceived",
                    {
                      requestId: "art-500",
                      loaderId: "l-1",
                      timestamp: 2,
                      type: "Fetch",
                      response: {
                        url: "https://shop.test/api/pay",
                        status: 500,
                        statusText: "Internal Server Error",
                        headers: {},
                        mimeType: "application/json",
                        connectionReused: false,
                        connectionId: 1,
                        encodedDataLength: 10
                      }
                    },
                    sessionId
                  )
                })
                for (let i = 0; i < 20 && play.failedRequests.length === 0; i++) {
                  yield* Effect.yieldNow
                }
                return yield* play.run(Effect.fail("aria-art-fail"), "click \"Pay\"")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, memFs.layer)), Effect.flip)

            Assert.isTrue(Play.isPlayError(err))
            Assert.isTrue(Option.isSome(err.artifacts))
            if (Option.isSome(err.artifacts)) {
              const saved = err.artifacts.value
              Assert.isTrue(saved.aria !== undefined && saved.aria.endsWith(".aria.txt"))
              Assert.strictEquals(new TextDecoder().decode(memFs.files.get(saved.aria!)!), fakeAria)
              Assert.includes(err.message, `  - aria: ${saved.aria}`)
              const transcriptText = new TextDecoder().decode(memFs.files.get(saved.transcript!)!)
              Assert.includes(transcriptText, "Failed HTTP/network requests:")
              Assert.includes(transcriptText, "POST https://shop.test/api/pay -> 500 Internal Server Error")
            }

            // 11b. Passing run with aria: "on" + transcript: "on" writes .aria.txt and logs failedRequests in transcript;
            //      empty ariaSnapshot omits .aria.txt cleanly
            const passFs = makeMemoryFs()
            yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const sessionId = mock.sessionForTarget(page.id)
                const play = yield* Play.make(page, {
                  url: "https://shop.test/aria-pass",
                  artifacts: {
                    directory: "/tmp/aria-pass",
                    name: "pass-case",
                    aria: "on",
                    transcript: "on"
                  }
                })
                yield* Effect.sync(() => {
                  mock.pushEvent(
                    "Network.requestWillBeSent",
                    {
                      requestId: "pass-404",
                      loaderId: "l-1",
                      documentURL: "https://shop.test/aria-pass",
                      request: { url: "https://shop.test/api/optional", method: "GET", headers: {} },
                      timestamp: 1,
                      wallTime: 1,
                      initiator: { type: "script" },
                      type: "Fetch",
                      frameId: page.id
                    },
                    sessionId
                  )
                  mock.pushEvent(
                    "Network.responseReceived",
                    {
                      requestId: "pass-404",
                      loaderId: "l-1",
                      timestamp: 2,
                      type: "Fetch",
                      response: {
                        url: "https://shop.test/api/optional",
                        status: 404,
                        statusText: "Not Found",
                        headers: {},
                        mimeType: "application/json",
                        connectionReused: false,
                        connectionId: 1,
                        encodedDataLength: 2
                      }
                    },
                    sessionId
                  )
                })
                for (let i = 0; i < 20 && play.failedRequests.length === 0; i++) {
                  yield* Effect.yieldNow
                }
                yield* play.run(Effect.void, "soft check")
              })
            ).pipe(Effect.provide(Layer.merge(mock.layer, passFs.layer)))

            const passPaths = Array.from(passFs.files.keys())
            const passAriaPath = passPaths.find((p) => p.endsWith(".aria.txt"))
            const passTxtPath = passPaths.find((p) => p.endsWith(".txt") && !p.endsWith(".aria.txt"))
            Assert.isTrue(passAriaPath !== undefined)
            Assert.isTrue(passTxtPath !== undefined)
            Assert.strictEquals(new TextDecoder().decode(passFs.files.get(passAriaPath!)!), fakeAria)
            const passTranscript = new TextDecoder().decode(passFs.files.get(passTxtPath!)!)
            Assert.includes(passTranscript, "Play passed")
            Assert.includes(passTranscript, "Failed HTTP/network requests:")
            Assert.includes(passTranscript, "GET https://shop.test/api/optional -> 404 Not Found")

            const emptyAriaMock = yield* makeMockBrowser(makeNavAndContentHandler((cmd) => {
              if (
                cmd.method === "Runtime.callFunctionOn" &&
                String(cmd.params?.functionDeclaration ?? "").includes("ariaSnapshot")
              ) {
                return okStr("   ")
              }
              return undefined
            }))
            const emptyFs = makeMemoryFs()
            const emptyErr = yield* Effect.scoped(
              Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* browser.newPage()
                const play = yield* Play.make(page, {
                  url: "https://shop.test/empty-aria",
                  artifacts: { directory: "/tmp/empty-aria", aria: "only-on-failure" }
                })
                return yield* play.run(Effect.fail("empty-aria-fail"), "step")
              })
            ).pipe(Effect.provide(Layer.merge(emptyAriaMock.layer, emptyFs.layer)), Effect.flip)
            Assert.isTrue(Play.isPlayError(emptyErr))
            Assert.isTrue(Option.isNone(emptyErr.artifacts))
            Assert.strictEquals(emptyFs.files.size, 0)
          }
        })),

      Spec.test("captures failed HTTP (>=400) and transport requests on Play, PlayError, and FailureContext while filtering favicon 404s and aborts", () =>
        Effect.gen(function*() {
          const mock = yield* makeMockBrowser(makeNavAndContentHandler())
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext()
              const page = yield* ctx.newPage
              const mainId = page.id
              const mainSession = mock.sessionForTarget(mainId)

              const seenHookFailed: Array<ReadonlyArray<string>> = []
              let liveFailed: ReadonlyArray<Play.FailedRequest> = []

              const err = yield* Effect.scoped(
                Effect.gen(function*() {
                  const play = yield* Play.make(page, {
                    url: "https://app.test/checkout",
                    onFailure: (fctx) =>
                      Effect.sync(() => {
                        seenHookFailed.push(fctx.failedRequests)
                      })
                  })

                  const emitReq = (requestId: string, method: string, url: string, type = "Fetch") =>
                    mock.pushEvent(
                      "Network.requestWillBeSent",
                      {
                        requestId,
                        loaderId: "l-1",
                        documentURL: "https://app.test/checkout",
                        request: { url, method, headers: {} },
                        timestamp: 1,
                        wallTime: 1,
                        initiator: { type: "script" },
                        type,
                        frameId: mainId
                      },
                      mainSession
                    )

                  const emitResp = (requestId: string, url: string, status: number, statusText: string) =>
                    mock.pushEvent(
                      "Network.responseReceived",
                      {
                        requestId,
                        loaderId: "l-1",
                        timestamp: 2,
                        type: "Fetch",
                        response: {
                          url,
                          status,
                          statusText,
                          headers: {},
                          mimeType: "application/json",
                          connectionReused: false,
                          connectionId: 1,
                          encodedDataLength: 12
                        }
                      },
                      mainSession
                    )

                  yield* Effect.sync(() => {
                    // 1. Healthy 200 (ignored)
                    emitReq("r-ok", "GET", "https://app.test/api/health")
                    emitResp("r-ok", "https://app.test/api/health", 200, "OK")

                    // 2. Benign GET /favicon.ico 404 (ignored)
                    emitReq("r-fav", "GET", "https://app.test/favicon.ico", "Other")
                    emitResp("r-fav", "https://app.test/favicon.ico", 404, "Not Found")

                    // 3. Real 500 API failure (captured)
                    emitReq("r-500", "POST", "https://app.test/api/orders")
                    emitResp("r-500", "https://app.test/api/orders", 500, "Internal Server Error")

                    // 4. Real 404 API failure (captured)
                    emitReq("r-404", "GET", "https://app.test/api/coupons/BAD")
                    emitResp("r-404", "https://app.test/api/coupons/BAD", 404, "Not Found")

                    // 5. Benign canceled / ERR_ABORTED transport failure (ignored)
                    emitReq("r-abort", "GET", "https://app.test/api/stale")
                    mock.pushEvent(
                      "Network.loadingFailed",
                      {
                        requestId: "r-abort",
                        timestamp: 3,
                        type: "Fetch",
                        errorText: "net::ERR_ABORTED",
                        canceled: true
                      },
                      mainSession
                    )

                    // 6. Real transport failure (captured)
                    emitReq("r-refused", "POST", "https://payments.test/charge")
                    mock.pushEvent(
                      "Network.loadingFailed",
                      {
                        requestId: "r-refused",
                        timestamp: 4,
                        type: "Fetch",
                        errorText: "net::ERR_CONNECTION_REFUSED",
                        canceled: false
                      },
                      mainSession
                    )
                  })

                  for (let i = 0; i < 20 && play.failedRequests.length < 3; i++) {
                    yield* Effect.yieldNow
                  }
                  liveFailed = play.failedRequests

                  return yield* play.run(Effect.fail("order-failed"), "Expect.visible \"#receipt\"")
                })
              ).pipe(Effect.flip)

              Assert.strictEquals(liveFailed.length, 3)
              Assert.strictEquals(liveFailed[0]?.method, "POST")
              Assert.strictEquals(liveFailed[0]?.url, "https://app.test/api/orders")
              Assert.strictEquals(liveFailed[0]?.status, 500)
              Assert.strictEquals(liveFailed[0]?.statusText, "Internal Server Error")
              Assert.strictEquals(liveFailed[1]?.status, 404)
              Assert.strictEquals(liveFailed[2]?.method, "POST")
              Assert.strictEquals(liveFailed[2]?.url, "https://payments.test/charge")
              Assert.strictEquals(liveFailed[2]?.errorText, "net::ERR_CONNECTION_REFUSED")

              Assert.isTrue(Play.isPlayError(err))
              const expectedFormatted = [
                "POST https://app.test/api/orders -> 500 Internal Server Error",
                "GET https://app.test/api/coupons/BAD -> 404 Not Found",
                "POST https://payments.test/charge -> net::ERR_CONNECTION_REFUSED"
              ]
              Assert.equals(err.failedRequests, expectedFormatted)
              Assert.equals(seenHookFailed, [expectedFormatted])
              Assert.includes(err.message, "Failed HTTP/network requests:")
              Assert.includes(err.message, "POST https://app.test/api/orders -> 500 Internal Server Error")
              Assert.includes(err.message, "POST https://payments.test/charge -> net::ERR_CONNECTION_REFUSED")

              // Manual PlayError without failedRequests defaults cleanly and omits the block
              const manualErr = new Play.PlayError({
                stepIndex: 1,
                stepLabel: "manual",
                transcript: [],
                pendingRequests: [],
                pageErrors: [],
                consoleErrors: [],
                cause: "manual"
              })
              Assert.equals(manualErr.failedRequests, [])
              Assert.notIncludes(manualErr.message, "Failed HTTP/network requests:")
            })
          ).pipe(Effect.provide(mock.layer))
        }))
    ])
  })()
])
