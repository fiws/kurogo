import { Effect, Equal, Equivalence, Fiber, Hash, HashSet, Layer, Option, Redacted, Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserError, Locator, Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { Fixture, Spec } from "kurogo/testing"
import * as InternalLocator from "../src/internal/locator.ts"
import {
  expectBrowserReason,
  getLocatorOp,
  getLocatorOpArgs,
  getLocatorSpec,
  makeCdpFrameTree,
  makeControllableCdpBrowser,
  makeMockBrowser,
  okNum,
  okObj,
  okStr
} from "./fixtures.ts"

declare const __name: <T>(target: T, name: string) => T

const Article = Schema.Struct({
  title: Schema.String,
  publishedAt: Schema.Date,
  links: Schema.Array(Schema.String)
})

class UserCard extends Schema.Class<UserCard>("UserCard")({
  name: Schema.String,
  age: Schema.Number
}) {}

export default Spec.suite("Locator & Evaluate", [
  Spec.testSync(
    "constructs pure unbound pipeable Locators with structural Equal, Hash, Inspectable, and describe",
    () => {
      const a = Locator.css("article").pipe(Locator.find(Locator.css("h1")), Locator.first)
      const b = Locator.first(Locator.find(Locator.css("article"), Locator.css("h1")))
      const c = Locator.css("article").pipe(Locator.find(Locator.css("h1")), Locator.last)

      Assert.isTrue(Locator.isLocator(a))
      Assert.strictEquals(a.selector, "article >> h1 >> nth=0")
      Assert.strictEquals(c.selector, "article >> h1 >> nth=-1")
      Assert.strictEquals(a.description, undefined)
      Assert.isTrue(Equal.equals(a, b))
      Assert.strictEquals(Hash.hash(a), Hash.hash(b))
      Assert.isFalse(Equal.equals(a, c))
      Assert.equals(a.toJSON(), {
        _id: "kurogo/Locator",
        selector: "article >> h1 >> nth=0"
      })
      Assert.notContains(Object.keys(a), "_spec")
      Assert.notContains(Object.keys(a), "description")

      // Locator.describe (data-last and data-first)
      const describedA = a.pipe(Locator.describe("Article headline"))
      const describedA2 = Locator.describe(a, "Article headline")
      const describedOther = a.pipe(Locator.describe("Other headline"))

      Assert.strictEquals(describedA.selector, "article >> h1 >> nth=0")
      Assert.strictEquals(describedA.description, "Article headline")
      Assert.isTrue(Equal.equals(describedA, describedA2))
      Assert.strictEquals(Hash.hash(describedA), Hash.hash(describedA2))
      Assert.isFalse(Equal.equals(describedA, a))
      Assert.isFalse(Equal.equals(describedA, describedOther))
      Assert.equals(describedA.toJSON(), {
        _id: "kurogo/Locator",
        selector: "article >> h1 >> nth=0",
        description: "Article headline"
      })

      // Description propagation across combinators
      Assert.strictEquals(describedA.pipe(Locator.first).description, "Article headline")
      Assert.strictEquals(describedA.pipe(Locator.filter({ hasText: "News" })).description, "Article headline")
      Assert.strictEquals(describedA.pipe(Locator.inFrame(Locator.css("iframe#main"))).description, "Article headline")
      Assert.strictEquals(describedA.pipe(Locator.find(Locator.css("span"))).description, undefined)
      Assert.strictEquals(Locator.css("section").pipe(Locator.find(describedA)).description, "Article headline")
      Assert.strictEquals(describedA.pipe(Locator.or(Locator.css("h2"))).description, undefined)

      const inIframe = Locator.role("button", { name: "Save" }).pipe(
        Locator.inFrame(Locator.css("iframe#main"))
      )
      Assert.strictEquals(inIframe.selector, "iframe#main >> role=button[name=\"Save\"]")
    }
  ),

  Spec.testSync("maintains structural Equal and Hash consistency across all Locator variants", () => {
    const assertEq = (a: Locator.Locator, b: Locator.Locator) => {
      Assert.isTrue(Equal.equals(a, b))
      Assert.strictEquals(Hash.hash(a), Hash.hash(b))
    }

    // Role with options (including RegExp, booleans, level, NaN)
    const roleA = Locator.role("heading", { name: /^Title$/i, level: 2, disabled: false, includeHidden: true })
    const roleB = Locator.role("heading", { name: /^Title$/i, level: 2, disabled: false, includeHidden: true })
    const roleDiff = Locator.role("heading", { name: /^Title$/, level: 2, disabled: false, includeHidden: true })
    assertEq(roleA, roleB)
    Assert.isFalse(Equal.equals(roleA, roleDiff))
    assertEq(Locator.role("heading", { level: Number.NaN }), Locator.role("heading", { level: Number.NaN }))

    // Text, Label, Placeholder, TestId (exact / RegExp flags)
    assertEq(Locator.text("Hello", { exact: true }), Locator.text("Hello", { exact: true }))
    Assert.isFalse(Equal.equals(Locator.text("Hello", { exact: true }), Locator.text("Hello", { exact: false })))
    assertEq(Locator.label(/email/i), Locator.label(/email/i))
    assertEq(Locator.placeholder("Search..."), Locator.placeholder("Search..."))
    assertEq(Locator.testId("submit-btn"), Locator.testId("submit-btn"))

    // Filter, And, Or, InFrame, Nth (-0/+0), and invalidReason
    const filterA = Locator.css("li").pipe(
      Locator.filter({
        has: Locator.css(".badge"),
        hasNot: Locator.css(".muted"),
        hasText: "Active",
        hasNotText: /off/i
      })
    )
    const filterB = Locator.css("li").pipe(
      Locator.filter({
        has: Locator.css(".badge"),
        hasNot: Locator.css(".muted"),
        hasText: "Active",
        hasNotText: /off/i
      })
    )
    assertEq(filterA, filterB)
    Assert.strictEquals(
      filterA.selector,
      "li >> filter(has=.badge, hasNot=.muted, hasText=\"Active\", hasNotText=/off/i)"
    )
    Assert.isFalse(Equal.equals(filterA, Locator.css("li").pipe(Locator.filter({ hasText: "Active" }))))

    assertEq(
      Locator.css("button").pipe(Locator.and(Locator.text("Save"))),
      Locator.css("button").pipe(Locator.and(Locator.text("Save")))
    )
    assertEq(
      Locator.css("a").pipe(Locator.or(Locator.css("button"))),
      Locator.css("a").pipe(Locator.or(Locator.css("button")))
    )

    const nestedA = Locator.css("button").pipe(
      Locator.inFrame(Locator.css("iframe#inner")),
      Locator.inFrame(Locator.css("iframe#outer"))
    )
    const nestedB = Locator.css("button").pipe(
      Locator.inFrame(Locator.css("iframe#inner")),
      Locator.inFrame(Locator.css("iframe#outer"))
    )
    const nestedSwapped = Locator.css("button").pipe(
      Locator.inFrame(Locator.css("iframe#outer")),
      Locator.inFrame(Locator.css("iframe#inner"))
    )
    assertEq(nestedA, nestedB)
    Assert.isFalse(Equal.equals(nestedA, nestedSwapped))

    assertEq(Locator.css("li").pipe(Locator.nth(-0)), Locator.css("li").pipe(Locator.nth(0)))

    const invalidA = Locator.css("a").pipe(
      Locator.inFrame(Locator.css("iframe#a")),
      Locator.and(Locator.css("b").pipe(Locator.inFrame(Locator.css("iframe#b"))))
    )
    const invalidB = Locator.css("a").pipe(
      Locator.inFrame(Locator.css("iframe#a")),
      Locator.and(Locator.css("b").pipe(Locator.inFrame(Locator.css("iframe#b"))))
    )
    assertEq(invalidA, invalidB)

    // HashSet deduplication
    const set = HashSet.fromIterable([roleA, roleB, filterA, filterB, nestedA, nestedB])
    Assert.strictEquals(HashSet.size(set), 3)
    Assert.isTrue(HashSet.has(set, roleB))
    Assert.isTrue(HashSet.has(set, filterB))
    Assert.isFalse(HashSet.has(set, nestedSwapped))
  }),

  Spec.test("evaluates variadic functions, decodes Schema.Struct and Schema.Class across Page, Frame, and Locator", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = (cmd.params?.arguments as Array<{ value?: unknown; unserializableValue?: string }>) ?? []
          if (decl.includes("throw new Error")) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 12,
                  exception: { type: "object", description: "Error: boom" }
                }
              }
            }
          }
          if (getLocatorOp(cmd.params) === "count") {
            return okNum(1)
          }
          if (decl.includes("__h.resolveSingle(spec)")) {
            return { result: { result: { type: "object", objectId: "el-card-1" } } }
          }
          if (decl.includes("publishedAt")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: {
                    title: `Title for ${String(args[0]?.value)}`,
                    publishedAt: "2026-11-23T12:00:00.000Z",
                    links: ["https://effect.website"]
                  }
                }
              }
            }
          }
          if (decl.includes("user-card-all")) {
            const suffix = String(args[1]?.value ?? "")
            return {
              result: {
                result: {
                  type: "object",
                  value: [{ name: `Ada-${suffix}`, age: 36 }]
                }
              }
            }
          }
          if (decl.includes("user-card-one")) {
            if (decl.includes("__h.strictEval(")) {
              const suffix = String(args[1]?.value ?? "")
              return {
                result: {
                  result: {
                    type: "object",
                    value: { status: "ok", value: { name: `Grace-${suffix}`, age: 42 } }
                  }
                }
              }
            }
            const suffix = String(args[0]?.value ?? "")
            return {
              result: {
                result: {
                  type: "object",
                  value: { name: `Grace-${suffix}`, age: 42 }
                }
              }
            }
          }
          if (decl.includes("invalid-schema")) {
            return { result: { result: { type: "object", value: { title: 123 } } } }
          }
          if (decl.includes("plain-all")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: [`all:${String(args[1]?.value ?? "")}`]
                }
              }
            }
          }
          if (decl.includes("__h.strictEval(")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: { status: "ok", value: `el:${String(args[1]?.value ?? "")}` }
                }
              }
            }
          }
          return {
            result: {
              result: {
                type: "object",
                value: {
                  first: args[0]?.value,
                  second: args[1]?.unserializableValue
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        const evalRes = yield* page.evaluate(
          (selector, n) => ({ first: selector, second: String(n) }),
          "article h1",
          Number.NaN
        )
        Assert.equals(evalRes, { first: "article h1", second: "NaN" })

        // Unified page.evaluate with Schema.Struct (Schema.toCodecJson decodes Date)
        const article = yield* page.evaluate(
          Article,
          (sel) => ({ title: sel, publishedAt: "", links: [] }),
          "article h1"
        )
        Assert.strictEquals(article.title, "Title for article h1")
        Assert.instanceOf(article.publishedAt, Date)
        Assert.equals(article.links, ["https://effect.website"])

        // Unified page.evaluate & frame.evaluate with Schema.Class (typeof === "function")
        const pageUser = yield* page.evaluate(
          UserCard,
          (tag) => ({ name: `user-card-one:${tag}`, age: 0 }),
          "page"
        )
        Assert.instanceOf(pageUser, UserCard)
        Assert.strictEquals(pageUser.name, "Grace-page")
        Assert.strictEquals(pageUser.age, 42)

        const frameUser = yield* page.mainFrame.evaluate(
          UserCard,
          (tag) => ({ name: `user-card-one:${tag}`, age: 0 }),
          "frame"
        )
        Assert.instanceOf(frameUser, UserCard)
        Assert.strictEquals(frameUser.name, "Grace-frame")

        // Element evaluate (Schema.Class & plain)
        const card = Locator.css("div.card")
        const locUser = yield* page.evaluate(
          card,
          UserCard,
          (_el, tag) => ({ name: `user-card-one:${tag}`, age: 0 }),
          "schema"
        )
        Assert.instanceOf(locUser, UserCard)
        Assert.strictEquals(locUser.name, "Grace-schema")

        const locPlain = yield* page.evaluate(card, (el, prefix) => `${prefix}:${el.tagName}`, "p1")
        Assert.strictEquals(locPlain, "el:p1")

        // Element evaluateAll (Schema & plain)
        const Users = Schema.Array(UserCard)
        const allUsers = yield* page.evaluateAll(
          card,
          Users,
          (_els, tag) => [{ name: `user-card-all:${tag}`, age: 0 }],
          "a1"
        )
        Assert.strictEquals(allUsers.length, 1)
        Assert.instanceOf(allUsers[0], UserCard)
        Assert.strictEquals(allUsers[0].name, "Ada-a1")

        const allPlain = yield* page.evaluateAll(card, (els, tag) => els.map(() => `plain-all:${tag}`), "b1")
        Assert.equals(allPlain, ["all:b1"])

        // Schema mismatch fails with SchemaError
        const schemaErr = yield* page.evaluate(Article, () => "invalid-schema").pipe(Effect.flip)
        Assert.strictEquals(schemaErr._tag, "SchemaError")

        // Remote JS exception fails with BrowserError(EvaluationError)
        const evalErr = yield* page.evaluate(() => {
          throw new Error("boom")
        }).pipe(expectBrowserReason("EvaluationError"))
        Assert.strictEquals(evalErr.exceptionDescription, "Error: boom")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test("retries transient navigation errors in waitFor, enforces strict mode, respects DefaultTimeout, and enriches errors with Locator.describe", () =>
    Effect.gen(function*() {
      let readyCalls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const op = getLocatorOp(cmd.params)
          const spec = getLocatorSpec(cmd.params)
          if (spec?.selector === "article h1") {
            readyCalls++
            if (readyCalls === 1) {
              return { error: { code: -32000, message: "Execution context was destroyed." } }
            }
            if (readyCalls === 2) {
              return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
            }
            return { result: { result: { type: "object", value: { count: 1, visible: true } } } }
          }
          if (spec?.selector === ".paywall-banner") {
            return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
          }
          if (spec?.selector === ".duplicate") {
            return { result: { result: { type: "object", value: { count: 3, visible: true } } } }
          }
          if (spec?.selector === ".never-appears") {
            return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
          }
          if (spec?.selector === "div#readonly" && op === "fill") {
            return { result: { result: { type: "object", value: { status: "not-editable" } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // Race two locators while one hits a transient context-destroyed error before becoming visible
        const raceFiber = yield* Effect.raceFirst(
          page.waitFor(Locator.css("article h1")).pipe(Effect.as("ready" as const)),
          page.waitFor(Locator.css(".paywall-banner")).pipe(Effect.as("paywalled" as const))
        ).pipe(Effect.forkChild)

        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        const outcome = yield* Fiber.join(raceFiber)
        Assert.strictEquals(outcome, "ready")

        // Strict mode failure when >1 element matches, with Locator.describe label threaded into message
        const dup = Locator.css(".duplicate").pipe(Locator.describe("Checkout submit button"))
        const strictErr = yield* page.waitFor(dup).pipe(expectBrowserReason("StrictModeError"))
        Assert.strictEquals(strictErr.count, 3)
        Assert.strictEquals(strictErr.selector, ".duplicate")
        Assert.includes(strictErr.message, "Checkout submit button")
        Assert.includes(strictErr.message, ".duplicate")

        // ActionabilityError enriched with Locator.describe label
        const readonlyDiv = Locator.css("div#readonly").pipe(Locator.describe("Coupon input"))
        const actErr = yield* page.fill(readonlyDiv, "SAVE10").pipe(expectBrowserReason("ActionabilityError"))
        Assert.strictEquals(actErr.action, "fill")
        Assert.strictEquals(actErr.selector, "div#readonly")
        Assert.includes(actErr.description, "Coupon input")
        Assert.includes(actErr.message, "Coupon input")

        // Ambient Browser.withDefaultTimeout produces BrowserError(TimeoutError) enriched with Locator.describe
        const missing = Locator.css(".never-appears").pipe(Locator.describe("Order confirmation banner"))
        const timeoutFiber = yield* page.waitFor(missing, "visible").pipe(
          Browser.withDefaultTimeout("120 millis"),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("150 millis")
        const timeoutErr = yield* Fiber.join(timeoutFiber)
        Assert.strictEquals(timeoutErr.operation, "waitFor")
        Assert.strictEquals(timeoutErr.selector, ".never-appears")
        Assert.includes(timeoutErr.message, "Order confirmation banner")
        Assert.includes(timeoutErr.message, ".never-appears")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("Browser.withDefaultTimeout('Infinity') disables a browser-level defaultTimeout", () =>
    Effect.gen(function*() {
      let polls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          polls++
          if (polls < 4) {
            return { result: { result: { type: "object", value: { count: 0, visible: false } } } }
          }
          return { result: { result: { type: "object", value: { count: 1, visible: true } } } }
        }
        return undefined
      })

      const browserLayer = Chromium.layerFromCdp({ defaultTimeout: "80 millis" }).pipe(Layer.provide(mock.cdpLayer))

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        // Without override, 80ms timeout expires before the 4th poll (150ms)
        const fiber = yield* page.waitFor(Locator.css(".slow")).pipe(
          Browser.withDefaultTimeout("Infinity"),
          Effect.forkChild
        )
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(fiber)
        Assert.greaterThanOrEqualTo(polls, 4)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(browserLayer))
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("dispatches click, fill (including Redacted), selectOption, setInputFiles, and reads over CDP", () =>
    Effect.gen(function*() {
      const fillValues: Array<unknown> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const op = getLocatorOp(cmd.params)
          const spec = getLocatorSpec(cmd.params)
          if (op === "actionPoint") {
            return { result: { result: { type: "object", value: { status: "ok", point: { x: 40, y: 20 } } } } }
          }
          if (op === "fill") {
            fillValues.push(getLocatorOpArgs(cmd.params)[0])
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (op === "selectOption") {
            return {
              result: {
                result: { type: "object", value: { status: "ok", selected: ["de"] } }
              }
            }
          }
          if (op === "count") {
            return okNum(spec?.selector === "li" ? 2 : 1)
          }
          if (op === "innerText") {
            return { result: { result: { type: "object", value: { status: "ok", value: "Hello" } } } }
          }
          if (op === "focus") {
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
          if (decl.includes("__h.resolveSingle(spec")) {
            return { result: { result: { type: "object", objectId: "el-obj-1" } } }
          }
          if (decl.includes("__h.strictEval(")) {
            return { result: { result: { type: "object", value: { status: "ok", value: "DIV" } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const submit = Locator.css("button.submit")
        yield* page.click(submit)
        yield* page.click(submit, {})
        yield* page.click(submit, { force: true })
        yield* page.mainFrame.click(submit)

        yield* page.fill(Locator.css("input[name=password]"), Redacted.make("s3cr3t"))
        yield* page.fill(Locator.css("input[name=confirm]"), Redacted.make("s3cr3t-2"))
        Assert.equals(fillValues, ["s3cr3t", "s3cr3t-2"])

        yield* page.pressSequentially(Locator.css("input[name=pin]"), Redacted.make("42"))
        yield* page.keyboard.insertText(Redacted.make("otp"))

        Assert.strictEquals(yield* page.count(Locator.css("li")), 2)
        Assert.strictEquals(yield* page.innerText(Locator.css("h1")), "Hello")

        const selected = yield* page.selectOption(Locator.css("select#country"), "de")
        Assert.equals(selected, ["de"])

        yield* page.setInputFiles(Locator.css("input[type=file]"), "/tmp/report.pdf")
        const tagName = yield* page.evaluate(Locator.css("div.card"), (el) => el.tagName)
        Assert.strictEquals(tagName, "DIV")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      Assert.strictEquals(
        cmds.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed").length,
        4
      )
      Assert.defined(cmds.find((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased"))
      const keyEvents = cmds
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => [c.params?.type, c.params?.key])
      Assert.equals(keyEvents, [
        ["keyDown", "4"],
        ["keyUp", "4"],
        ["keyDown", "2"],
        ["keyUp", "2"]
      ])
      Assert.defined(cmds.find((c) => c.method === "Input.insertText" && c.params?.text === "otp"))
      Assert.defined(cmds.find((c) => c.method === "DOM.setFileInputFiles" && c.params?.objectId === "el-obj-1"))
      Assert.defined(cmds.find((c) => c.method === "Runtime.releaseObject" && c.params?.objectId === "el-obj-1"))
    })),

  Spec.test("recovers from stale cached executionContextId by falling back to globalThis", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          if (cmd.params?.executionContextId === 1) {
            return { error: { code: -32000, message: "Cannot find context with specified id" } }
          }
          if (cmd.params?.objectId === "global-1") {
            return { result: { result: { type: "string", value: "Recovered Title" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const frameId = page.mainFrame.id

        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 1,
              origin: "about:blank",
              name: "",
              auxData: { frameId, isDefault: true }
            }
          },
          mock.sessionForTarget(pageId)
        )
        // Allow the background subscriber fiber to record executionContextId = 1
        yield* Effect.yieldNow

        const title = yield* page.title
        Assert.strictEquals(title, "Recovered Title")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test("fill auto-waits for visibility and enabledness and fails on non-editable elements", () =>
    Effect.gen(function*() {
      let attempts = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const spec = getLocatorSpec(cmd.params)
          if (spec?.selector === "input#delayed") {
            attempts++
            if (attempts === 1) return { result: { result: { type: "object", value: { status: "none" } } } }
            if (attempts === 2) return { result: { result: { type: "object", value: { status: "not-visible" } } } }
            if (attempts === 3) return { result: { result: { type: "object", value: { status: "disabled" } } } }
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (spec?.selector === "div#readonly") {
            return { result: { result: { type: "object", value: { status: "not-editable" } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const fillFiber = yield* page.fill(Locator.css("input#delayed"), "hello").pipe(Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(fillFiber)
        Assert.strictEquals(attempts, 4)

        const err = yield* page.fill(Locator.css("div#readonly"), "hello").pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(err.action, "fill")
        Assert.includes(err.description, "contenteditable")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("element page.screenshot honors omitBackground and injects bundler __name guard in evaluate", () =>
    Effect.gen(function*() {
      const evalDecls: Array<string> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const op = getLocatorOp(cmd.params)
          if (op === "scrollIntoView") {
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
          if (op === "boundingBox") {
            return {
              result: {
                result: {
                  type: "object",
                  value: { status: "ok", value: { x: 10, y: 20, width: 100, height: 50 } }
                }
              }
            }
          }
          if (op === "count") {
            return okNum(1)
          }
          if (decl.includes("__h.strictEval(")) {
            evalDecls.push(decl)
            return { result: { result: { type: "object", value: { status: "ok", value: 42 } } } }
          }
          evalDecls.push(decl)
          return { result: { result: { type: "number", value: 42 } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const badge = Locator.css(".badge")
        const bytes = yield* page.screenshot(badge, { omitBackground: true })
        Assert.greaterThan(bytes.byteLength, 0)

        yield* page.evaluate(() => __name(() => 42, "pageHelper")())
        yield* page.evaluate(badge, () => __name(() => 42, "elHelper")())
        yield* page.evaluateAll(badge, () => __name(() => 42, "allHelper")())
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const bgOverrides = cmds.filter((c) => c.method === "Emulation.setDefaultBackgroundColorOverride")
      Assert.strictEquals(bgOverrides.length, 2)
      Assert.equals(bgOverrides[0].params?.color, { r: 0, g: 0, b: 0, a: 0 })
      Assert.equals(bgOverrides[1].params, {})

      const capture = cmds.find((c) => c.method === "Page.captureScreenshot")
      Assert.equals(capture?.params?.clip, { x: 10, y: 20, width: 100, height: 50, scale: 1 })

      // Execute all 3 evaluate declarations in a realm without a global __name helper
      Assert.strictEquals(evalDecls.length, 3)
      const pageFn = new Function(`return (${evalDecls[0]})`)() as () => number
      Assert.strictEquals(pageFn(), 42)
      const mockDoc = { nodeType: 9, querySelectorAll: () => [{ tagName: "DIV" }] }
      const elRealm: Record<PropertyKey, unknown> = {}
      const elFn = new Function("document", "globalThis", `return (${evalDecls[1]})`)(mockDoc, elRealm) as (
        spec: unknown
      ) => { value?: { status?: string; value?: unknown } }
      const elRes = elFn({ _tag: "Css", selector: ".badge" })
      Assert.strictEquals(elRes?.value?.status, "ok")
      Assert.strictEquals(elRes?.value?.value, 42)
      const allFn = new Function("document", "globalThis", `return (${evalDecls[2]})`)(mockDoc, {}) as (
        spec: unknown
      ) => number
      Assert.strictEquals(allFn({ _tag: "Css", selector: ".badge" }), 42)
    })),

  Spec.test("handles clear error reporting, readonly auto-wait, native value setter, selectOption auto-wait, and strict InFrame", () =>
    Effect.gen(function*() {
      let readonlyAttempts = 0
      let selectAttempts = 0
      let fillDecl = ""
      let clickDecl = ""

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const op = getLocatorOp(cmd.params)
          const spec = getLocatorSpec(cmd.params)

          if (spec?._tag === "InFrame") {
            return {
              result: {
                result: {
                  type: "object",
                  value: { __kurogo_locator_envelope__: true, ok: false, strictModeCount: 2 }
                }
              }
            }
          }

          if (op === "fill") {
            fillDecl = decl
            if (spec?.selector === "input#ro") {
              readonlyAttempts++
              return readonlyAttempts < 3
                ? { result: { result: { type: "object", value: { status: "readonly" } } } }
                : { result: { result: { type: "object", value: { status: "ok" } } } }
            }
            if (spec?.selector === "div#not-input") {
              return { result: { result: { type: "object", value: { status: "not-editable" } } } }
            }
          }

          if (op === "actionPoint") {
            clickDecl = decl
            return { result: { result: { type: "object", value: { status: "ok", point: { x: 1, y: 1 } } } } }
          }

          if (op === "selectOption") {
            if (spec?.selector === "select#async") {
              selectAttempts++
              return selectAttempts < 3
                ? { result: { result: { type: "object", value: { status: "option-not-found" } } } }
                : { result: { result: { type: "object", value: { status: "ok", selected: ["us"] } } } }
            }
            if (spec?.selector === "div#not-select") {
              return { result: { result: { type: "object", value: { status: "not-select" } } } }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        // fill auto-waits while readonly
        const fillFiber = yield* page.fill(Locator.css("input#ro"), "abc").pipe(Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(fillFiber)
        Assert.strictEquals(readonlyAttempts, 3)

        yield* page.click(Locator.css("button#ok"))

        // Behaviorally execute captured fill & click helpers against mock DOM elements:
        // - disabled elements fail BEFORE scrollIntoView
        // - enabled inputs use native HTMLInputElement.prototype.value setter and scrollIntoView
        let nativeSetterCalls: Array<string> = []
        class MockHTMLInputElement {
          get value(): string {
            return ""
          }
          set value(v: string) {
            nativeSetterCalls.push(v)
          }
        }
        const mockWin = {
          HTMLInputElement: MockHTMLInputElement,
          Event: class MockEvent {
            readonly type: string
            constructor(type: string) {
              this.type = type
            }
          },
          getComputedStyle: () => ({ visibility: "visible", display: "block" })
        }
        const makeEl = (tagName: string, disabled: boolean) => {
          const state = { scrolled: false }
          const el = tagName === "INPUT" ? new MockHTMLInputElement() : {}
          Object.assign(el, {
            tagName,
            isConnected: true,
            disabled,
            readOnly: false,
            ownerDocument: { defaultView: mockWin },
            getAttribute: () => null,
            hasAttribute: () => false,
            getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 40, height: 20 }),
            scrollIntoView: () => {
              state.scrolled = true
            },
            dispatchEvent: () => true
          })
          return { el, state }
        }
        const disabledInput = makeEl("INPUT", true)
        const enabledInput = makeEl("INPUT", false)
        const disabledBtn = makeEl("BUTTON", true)
        const enabledBtn = makeEl("BUTTON", false)
        const domDoc = {
          nodeType: 9,
          defaultView: mockWin,
          querySelectorAll: (sel: string) => {
            if (sel === "input#disabled") return [disabledInput.el]
            if (sel === "input#enabled") return [enabledInput.el]
            if (sel === "button#disabled") return [disabledBtn.el]
            if (sel === "button#enabled") return [enabledBtn.el]
            return []
          }
        }
        let fakeNow = 0
        const realmGlobal: Record<PropertyKey, unknown> = {
          [Symbol.for("kurogo/clock/native")]: {
            performanceNow: () => fakeNow,
            setTimeout: (cb: () => void, ms = 0) => {
              fakeNow += ms
              queueMicrotask(cb)
              return 1
            },
            clearTimeout: () => {}
          }
        }
        const runFill = new Function("document", "window", "globalThis", `return (${fillDecl})`)(
          domDoc,
          mockWin,
          realmGlobal
        ) as (
          op: string,
          spec: unknown,
          args: ReadonlyArray<unknown>
        ) =>
          | { readonly value: { readonly status: string } }
          | Promise<{ readonly value: { readonly status: string } }>
        const disabledFillRes = yield* Effect.promise(() =>
          Promise.resolve(runFill("fill", { _tag: "Css", selector: "input#disabled" }, ["x", false]))
        )
        Assert.strictEquals(disabledFillRes.value.status, "disabled")
        Assert.isFalse(disabledInput.state.scrolled)
        const enabledFillRes = runFill("fill", { _tag: "Css", selector: "input#enabled" }, ["hello", false])
        Assert.isFalse("then" in enabledFillRes)
        Assert.strictEquals(
          (enabledFillRes as { readonly value: { readonly status: string } }).value.status,
          "ok"
        )
        Assert.isTrue(enabledInput.state.scrolled)
        Assert.equals(nativeSetterCalls, ["hello"])

        const runClick = new Function("document", "window", "globalThis", `return (${clickDecl})`)(
          domDoc,
          mockWin,
          realmGlobal
        ) as (
          op: string,
          spec: unknown,
          args: ReadonlyArray<unknown>
        ) =>
          | {
            readonly value: { readonly status: string; readonly point?: { readonly x: number; readonly y: number } }
          }
          | Promise<{
            readonly value: { readonly status: string; readonly point?: { readonly x: number; readonly y: number } }
          }>
        const disabledClickRes = yield* Effect.promise(() =>
          Promise.resolve(
            runClick("actionPoint", { _tag: "Css", selector: "button#disabled" }, [false, true, null, true])
          )
        )
        Assert.strictEquals(disabledClickRes.value.status, "disabled")
        Assert.isFalse(disabledBtn.state.scrolled)
        const enabledClickRes = runClick(
          "actionPoint",
          { _tag: "Css", selector: "button#enabled" },
          [false, true, null, true]
        )
        Assert.isFalse("then" in enabledClickRes)
        const clickOk = (enabledClickRes as {
          readonly value: { readonly status: string; readonly point?: { readonly x: number; readonly y: number } }
        }).value
        Assert.strictEquals(clickOk.status, "ok")
        Assert.isTrue(enabledBtn.state.scrolled)
        Assert.equals(clickOk.point, { x: 30, y: 30 })

        // clear reports action: "clear" (not "fill")
        const clearErr = yield* page.clear(Locator.css("div#not-input")).pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(clearErr.action, "clear")

        // selectOption auto-waits for missing options without wiping existing selection
        const selectFiber = yield* page.selectOption(Locator.css("select#async"), "us").pipe(Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        const selected = yield* Fiber.join(selectFiber)
        Assert.equals(selected, ["us"])
        Assert.strictEquals(selectAttempts, 3)

        const notSelectErr = yield* page.selectOption(Locator.css("div#not-select"), "x").pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(notSelectErr.action, "selectOption")

        // Ambiguous inFrame locator enforces strict mode
        const frameStrictErr = yield* page.click(
          Locator.css("button").pipe(Locator.inFrame(Locator.css("iframe")))
        ).pipe(
          expectBrowserReason("StrictModeError")
        )
        Assert.strictEquals(frameStrictErr.count, 2)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),

  Spec.test("preserves parent locator and frameChain in chained inFrame, rejects cross-frame combinations, and excludes hidden inputs from textbox role", () =>
    Effect.gen(function*() {
      const capturedSpecs: Array<unknown> = []
      let capturedHelperDecl = ""

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          if (capturedHelperDecl === "") {
            capturedHelperDecl = String(cmd.params?.functionDeclaration ?? "")
          }
          capturedSpecs.push(getLocatorSpec(cmd.params))
          return { result: { result: { type: "number", value: 1 } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // 1. Chained inFrame preserves parent locator
        const sidebarFrame = Locator.css("#sidebar").pipe(Locator.find(Locator.css("iframe.panel")))
        Assert.strictEquals(sidebarFrame.selector, "#sidebar >> iframe.panel")
        const sidebarBtn = Locator.css("button.save").pipe(Locator.inFrame(sidebarFrame))
        Assert.strictEquals(sidebarBtn.selector, "#sidebar >> iframe.panel >> button.save")
        yield* page.count(sidebarBtn)

        // 2. Nested inFrame -> find -> inFrame preserves full chain
        const outerFrame = Locator.css("iframe#outer")
        const innerFrame = Locator.css("div.wrap").pipe(
          Locator.find(Locator.css("iframe#inner")),
          Locator.inFrame(outerFrame)
        )
        Assert.strictEquals(innerFrame.selector, "iframe#outer >> div.wrap >> iframe#inner")
        const nestedBtn = Locator.css("button.go").pipe(Locator.inFrame(innerFrame))
        Assert.strictEquals(nestedBtn.selector, "iframe#outer >> frame >> div.wrap >> iframe#inner >> button.go")
        yield* page.count(nestedBtn)

        // 3. InFrame filter({ has }), and/or lift shared frameChain properly
        const inFrameFiltered = Locator.css(".card").pipe(
          Locator.inFrame(outerFrame),
          Locator.filter({ has: Locator.css("button").pipe(Locator.inFrame(outerFrame)) })
        )
        yield* page.count(inFrameFiltered)

        const inFrameCombined = Locator.css("span").pipe(
          Locator.inFrame(
            Locator.css(".a").pipe(
              Locator.inFrame(outerFrame),
              Locator.or(Locator.css(".b").pipe(Locator.inFrame(outerFrame))),
              Locator.find(Locator.css("iframe#inner"))
            )
          )
        )
        yield* page.count(inFrameCombined)

        // 4. Cross-frame combinations across different inFrame chains fail cleanly
        const frameA = Locator.css("iframe#a")
        const frameB = Locator.css("iframe#b")

        const diffFrameAnd = Locator.css("button").pipe(
          Locator.inFrame(frameA),
          Locator.and(Locator.css("button").pipe(Locator.inFrame(frameB)))
        )
        const diffFrameLocatorsErr = yield* page.count(diffFrameAnd).pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.includes(diffFrameLocatorsErr.description, "different frames")

        const rhsInvalidErr = yield* page.evaluate(
          Locator.css("div").pipe(Locator.or(diffFrameAnd)),
          (el) => el.tagName
        ).pipe(expectBrowserReason("ActionabilityError"))
        Assert.includes(rhsInvalidErr.description, "different frames")

        const diffFrameFilterErr = yield* page.count(
          Locator.css(".card").pipe(
            Locator.inFrame(frameA),
            Locator.filter({ has: Locator.css("button").pipe(Locator.inFrame(frameB)) })
          )
        ).pipe(expectBrowserReason("ActionabilityError"))
        Assert.includes(diffFrameFilterErr.description, "different frames")

        // Propagates through further chaining and inFrame
        const derivedErr = yield* page.count(
          Locator.css("span").pipe(
            Locator.inFrame(diffFrameAnd.pipe(Locator.first, Locator.find(Locator.css("iframe"))))
          )
        ).pipe(expectBrowserReason("ActionabilityError"))
        Assert.includes(derivedErr.description, "different frames")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      Assert.equals(capturedSpecs[0], {
        _tag: "InFrame",
        frameChain: [
          {
            _tag: "Chain",
            parent: { _tag: "Css", selector: "#sidebar" },
            child: { _tag: "Css", selector: "iframe.panel" }
          }
        ],
        inner: { _tag: "Css", selector: "button.save" }
      })

      Assert.equals(capturedSpecs[1], {
        _tag: "InFrame",
        frameChain: [
          { _tag: "Css", selector: "iframe#outer" },
          {
            _tag: "Chain",
            parent: { _tag: "Css", selector: "div.wrap" },
            child: { _tag: "Css", selector: "iframe#inner" }
          }
        ],
        inner: { _tag: "Css", selector: "button.go" }
      })

      Assert.equals(capturedSpecs[2], {
        _tag: "InFrame",
        frameChain: [{ _tag: "Css", selector: "iframe#outer" }],
        inner: {
          _tag: "Filter",
          base: { _tag: "Css", selector: ".card" },
          has: { _tag: "Css", selector: "button" }
        }
      })

      Assert.equals(capturedSpecs[3], {
        _tag: "InFrame",
        frameChain: [
          { _tag: "Css", selector: "iframe#outer" },
          {
            _tag: "Chain",
            parent: {
              _tag: "Or",
              left: { _tag: "Css", selector: ".a" },
              right: { _tag: "Css", selector: ".b" }
            },
            child: { _tag: "Css", selector: "iframe#inner" }
          }
        ],
        inner: { _tag: "Css", selector: "span" }
      })

      const mockWindow = {
        getComputedStyle: () => ({ visibility: "visible", display: "inline-block" })
      }
      const makeMockInput = (type: string) => ({
        tagName: "INPUT",
        isConnected: true,
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        getAttribute: (name: string) => name === "type" ? type : null,
        hasAttribute: (name: string) => name === "type"
      })
      const mockDoc = {
        nodeType: 9,
        querySelectorAll: (sel: string) => sel.includes("input") ? [makeMockInput("hidden"), makeMockInput("text")] : []
      }
      const realmGlobal: Record<PropertyKey, unknown> = {}
      const countInDoc = new Function("document", "globalThis", `return (${capturedHelperDecl})`)(
        mockDoc,
        realmGlobal
      ) as (
        op: string,
        spec: unknown,
        args: ReadonlyArray<unknown>
      ) => number
      Assert.strictEquals(countInDoc("count", { _tag: "Role", role: "textbox" }, []), 1)
      Assert.strictEquals(
        countInDoc("count", { _tag: "Role", role: "textbox", options: { includeHidden: true } }, []),
        1
      )
    })),

  Spec.test("navigates nested iframes via page.frame, frame.frame, page.childFrame, frame.parent, frame.mainFrame, and frame.children", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              {
                id: "target-1",
                loaderId: "loader-main",
                url: "https://app.example/",
                name: "",
                domainAndRegistry: "app.example"
              },
              [
                {
                  frame: {
                    id: "frame-outer",
                    parentId: "target-1",
                    loaderId: "loader-outer",
                    url: "https://app.example/outer",
                    name: "outer-frame",
                    domainAndRegistry: "app.example"
                  },
                  childFrames: [{
                    frame: {
                      id: "frame-inner",
                      parentId: "frame-outer",
                      loaderId: "loader-inner",
                      url: "https://app.example/inner",
                      name: "inner-frame",
                      domainAndRegistry: "app.example"
                    }
                  }]
                },
                {
                  frame: {
                    id: "frame-side",
                    parentId: "target-1",
                    loaderId: "loader-side",
                    url: "https://app.example/sidebar",
                    name: "sidebar",
                    domainAndRegistry: "app.example"
                  }
                }
              ]
            )
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const execCtx = cmd.params?.executionContextId
          const op = getLocatorOp(cmd.params)
          const selector = getLocatorSpec(cmd.params)?.selector

          if (op === "count") {
            return okNum(1)
          }
          if (decl.includes("__h.resolveSingle(spec)")) {
            if (selector === "iframe#outer") {
              return { result: { result: { type: "object", objectId: "obj-iframe-outer" } } }
            }
            if (selector === "iframe#inner" && execCtx === 10) {
              return { result: { result: { type: "object", objectId: "obj-iframe-inner" } } }
            }
          }
          if (op === "innerText") {
            const label = execCtx === 20 ? "inner-text" : execCtx === 10 ? "outer-text" : "main-text"
            return { result: { result: { type: "object", value: { status: "ok", value: label } } } }
          }
          return { result: { result: { type: "string", value: `ctx-${String(execCtx ?? "main")}` } } }
        }
        if (cmd.method === "DOM.describeNode") {
          if (cmd.params?.objectId === "obj-iframe-outer") {
            return { result: { node: { nodeId: 1, nodeName: "IFRAME", localName: "iframe", frameId: "frame-outer" } } }
          }
          if (cmd.params?.objectId === "obj-iframe-inner") {
            return { result: { node: { nodeId: 2, nodeName: "IFRAME", localName: "iframe", frameId: "frame-inner" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)

        // Provide execution contexts for child frames
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 10,
              origin: "https://app.example",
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
              id: 20,
              origin: "https://app.example",
              name: "",
              auxData: { frameId: "frame-inner", isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        // frame.children returns immutable FrameInfo snapshots
        const topChildren = yield* page.mainFrame.children
        Assert.equals(topChildren, [
          {
            id: "frame-outer",
            parentId: "target-1",
            name: "outer-frame",
            url: "https://app.example/outer"
          },
          {
            id: "frame-side",
            parentId: "target-1",
            name: "sidebar",
            url: "https://app.example/sidebar"
          }
        ])

        // page.frame single iframe — page.url still reads top-level tab URL!
        const outerFrame = yield* page.frame(Locator.css("iframe#outer"))
        const outerResult = {
          fId: outerFrame.id,
          fUrl: yield* outerFrame.url,
          tabUrl: yield* page.url,
          heading: yield* outerFrame.innerText(Locator.css("h1"))
        }

        Assert.equals(outerResult, {
          fId: "frame-outer",
          fUrl: "https://app.example/outer",
          tabUrl: "https://app.example/",
          heading: "outer-text"
        })

        // page.frame variadic outer-to-inner, frame.parent, and frame.mainFrame
        const innerFrame = yield* page.frame(Locator.css("iframe#outer"), Locator.css("iframe#inner"))
        Assert.isTrue(Option.isSome(innerFrame.parent))
        Assert.equals(
          {
            innerId: innerFrame.id,
            innerText: yield* innerFrame.innerText(Locator.css("h1")),
            parentId: Option.getOrThrow(innerFrame.parent).id,
            mainId: innerFrame.mainFrame.id
          },
          {
            innerId: "frame-inner",
            innerText: "inner-text",
            parentId: "frame-outer",
            mainId: "target-1"
          }
        )

        // Nested frame.frame resolves child iframe relative to outerFrame
        const innerFromOuter = yield* outerFrame.frame(Locator.css("iframe#inner"))
        Assert.strictEquals(innerFromOuter.id, "frame-inner")
        Assert.strictEquals(yield* innerFromOuter.innerText(Locator.css("h1")), "inner-text")

        // page.childFrame by index, name/URL string, RegExp (without mutating lastIndex), and predicate
        Assert.strictEquals((yield* page.childFrame(1)).id, "frame-side")
        Assert.strictEquals((yield* page.childFrame("sidebar")).id, "frame-side")
        const statefulRe = /outer/g
        statefulRe.lastIndex = 99
        Assert.strictEquals((yield* page.childFrame(statefulRe)).id, "frame-outer")
        Assert.strictEquals(statefulRe.lastIndex, 99)
        Assert.strictEquals(
          (yield* page.childFrame((info) => info.url.endsWith("/sidebar"))).id,
          "frame-side"
        )

        // page.childFrame fails with ActionabilityError when no child matches
        const missingChildErr = yield* page.childFrame("does-not-exist").pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(missingChildErr.action, "childFrame")

        // Main frame parent is Option.none()
        Assert.isTrue(Option.isNone(page.mainFrame.parent))
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test("evaluateAll wraps return values in a tagged envelope so user { __strictMode: true } never collides", () =>
    Effect.gen(function*() {
      const mockDoc = {
        nodeType: 9,
        querySelectorAll: (sel: string) =>
          sel === "iframe"
            ? [{ contentDocument: null }, { contentDocument: null }]
            : [{ tagName: "DIV" }]
      }
      const asyncEnvelopes: Array<Promise<unknown>> = []
      const realmGlobal: Record<PropertyKey, unknown> = {}
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const args = ((cmd.params?.arguments as Array<{ value?: unknown }>) ?? []).map((a) => a.value)
          try {
            const fn = new Function("document", "globalThis", `return (${decl})`)
            const evaluated = fn(mockDoc, realmGlobal)(...args)
            if (evaluated && typeof evaluated.then === "function") {
              asyncEnvelopes.push(evaluated)
              return {
                result: {
                  result: {
                    type: "object",
                    value: {
                      __kurogo_locator_envelope__: true,
                      ok: true,
                      value: { __strictMode: true, count: 3 }
                    }
                  }
                }
              }
            }
            if (typeof evaluated === "number" && Number.isNaN(evaluated)) {
              return { result: { result: { type: "number", unserializableValue: "NaN" } } }
            }
            if (typeof evaluated === "bigint") {
              return { result: { result: { type: "bigint", unserializableValue: `${evaluated.toString()}n` } } }
            }
            return { result: { result: { type: typeof evaluated, value: evaluated } } }
          } catch (err) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", description: String(err) }
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const div = Locator.css("div")

        const syncResult = yield* page.evaluateAll(div, () => ({ __strictMode: true, count: 2 }))
        Assert.equals(syncResult, { __strictMode: true, count: 2 })

        // Adversarial object matching the internal envelope shape still round-trips safely
        const spoofedEnvelope = yield* page.evaluateAll(div, () => ({
          __kurogo_locator_envelope__: true,
          ok: false,
          strictModeCount: 99
        }))
        Assert.equals(spoofedEnvelope, {
          __kurogo_locator_envelope__: true,
          ok: false,
          strictModeCount: 99
        })

        // Top-level unserializable primitives pass through unwrapped so CDP unserializableValue works
        const nanResult = yield* page.evaluateAll(div, () => Number.NaN)
        Assert.isTrue(Number.isNaN(nanResult))

        const bigintResult = yield* page.evaluateAll(div, () => 42n)
        Assert.strictEquals(bigintResult, 42n)

        const asyncResult = yield* page.evaluateAll(div, async () => ({ __strictMode: true, count: 3 }))
        Assert.equals(asyncResult, { __strictMode: true, count: 3 })
        Assert.strictEquals(asyncEnvelopes.length, 1)
        Assert.equals(yield* Effect.promise(() => asyncEnvelopes[0]), {
          __kurogo_locator_envelope__: true,
          ok: true,
          value: { __strictMode: true, count: 3 }
        })

        // User-thrown { __strictMode: true } must surface as EvaluationError, not StrictModeError
        yield* page.evaluateAll(div, () => {
          throw { __strictMode: true, count: 9 }
        }).pipe(expectBrowserReason("EvaluationError"))

        // Genuine ambiguous InFrame still fails with StrictModeError
        const strictErr = yield* page.count(Locator.css("button").pipe(Locator.inFrame(Locator.css("iframe")))).pipe(
          expectBrowserReason("StrictModeError")
        )
        Assert.strictEquals(strictErr.count, 2)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test("caches locator helper per execution context, recovers on cache miss, and handles page.waitForFunction retries & errors", () =>
    Effect.gen(function*() {
      const seenDecls: Array<string> = []
      let waitCalls = 0
      let simulateCacheMiss = false
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          seenDecls.push(decl)
          if (decl.includes("wait-fn-ok")) {
            waitCalls++
            if (waitCalls === 1) {
              return { error: { code: -32000, message: "Execution context was destroyed." } }
            }
            if (waitCalls === 2) {
              return { result: { result: { type: "undefined" } } }
            }
            return { result: { result: { type: "string", value: "ready!" } } }
          }
          if (decl.includes("wait-fn-throw")) {
            return {
              result: {
                result: { type: "object", subtype: "error" },
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", description: "Error: wait boom" }
                }
              }
            }
          }
          if (simulateCacheMiss && decl.includes("miss: true")) {
            simulateCacheMiss = false
            return {
              result: {
                result: {
                  type: "object",
                  value: { __kurogo_locator_envelope__: true, miss: true }
                }
              }
            }
          }
          return {
            result: {
              result: {
                type: "object",
                value: {
                  __kurogo_locator_envelope__: true,
                  ok: true,
                  value: { status: "ok", value: "ok" }
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const frameId = page.mainFrame.id
        const sessionId = mock.sessionForTarget(pageId)

        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: { id: 100, origin: "https://example.com", name: "", auxData: { frameId, isDefault: true } }
          },
          sessionId
        )
        yield* Effect.yieldNow

        // Call 1 sends full installer helper; Call 2 in same executionContextId uses compact cached invoker
        yield* page.innerText(Locator.css(".item"))
        yield* page.innerText(Locator.css(".item"))
        Assert.greaterThan(seenDecls[0]!.length, 2000)
        Assert.lessThan(seenDecls[1]!.length, seenDecls[0]!.length / 5)

        // Verify behaviorally that Call 2 misses on a cold realm and hits once Call 1 primes the realm
        const itemDoc = {
          nodeType: 9,
          querySelectorAll: (sel: string) => sel === ".item" ? [{ innerText: "Hello" }] : []
        }
        const coldRes = (new Function("document", "globalThis", `return (${seenDecls[1]})`)(itemDoc, {}) as (
          op: string,
          spec: unknown,
          args: ReadonlyArray<unknown>
        ) => { readonly miss?: boolean })("innerText", { _tag: "Css", selector: ".item" }, [])
        Assert.isTrue(coldRes.miss)
        const primedGlobal: Record<PropertyKey, unknown> = {}
        const firstRes = (new Function("document", "globalThis", `return (${seenDecls[0]})`)(itemDoc, primedGlobal) as (
          op: string,
          spec: unknown,
          args: ReadonlyArray<unknown>
        ) => { readonly ok?: boolean; readonly value?: { readonly status: string; readonly value: string } })(
          "innerText",
          {
            _tag: "Css",
            selector: ".item"
          },
          []
        )
        Assert.isTrue(firstRes.ok)
        Assert.equals(firstRes.value, { status: "ok", value: "Hello" })
        const cachedRes =
          (new Function("document", "globalThis", `return (${seenDecls[1]})`)(itemDoc, primedGlobal) as (
            op: string,
            spec: unknown,
            args: ReadonlyArray<unknown>
          ) => { readonly ok?: boolean; readonly value?: { readonly status: string; readonly value: string } })(
            "innerText",
            {
              _tag: "Css",
              selector: ".item"
            },
            []
          )
        Assert.isTrue(cachedRes.ok)
        Assert.equals(cachedRes.value, { status: "ok", value: "Hello" })

        // Cache miss triggers transparent fallback to full installer
        simulateCacheMiss = true
        yield* page.innerText(Locator.css(".item"))
        Assert.lessThan(seenDecls[2]!.length, seenDecls[0]!.length / 5)
        Assert.greaterThan(seenDecls[3]!.length, 2000)

        // New executionContextId invalidates cache immediately without a miss roundtrip
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: { id: 101, origin: "https://example.com", name: "", auxData: { frameId, isDefault: true } }
          },
          sessionId
        )
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        yield* page.innerText(Locator.css(".item"))
        Assert.greaterThan(seenDecls[4]!.length, 2000)

        // page.waitForFunction retries transient errors + falsy slices using fast adaptive schedule
        const waitFiber = yield* page.waitForFunction(() => "wait-fn-ok").pipe(Effect.forkChild)
        yield* TestClock.adjust("10 millis")
        Assert.strictEquals(yield* Fiber.join(waitFiber), "ready!")
        Assert.strictEquals(waitCalls, 3)

        // page.waitForFunction propagates evaluation exceptions immediately
        const waitErr = yield* page.waitForFunction(() => "wait-fn-throw").pipe(
          expectBrowserReason("EvaluationError")
        )
        Assert.strictEquals(waitErr.exceptionDescription, "Error: wait boom")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("translates single & nested offset iframe coordinates with borders/padding for page.frame and Locator.inFrame with zero extra RPCs on main & same-origin frames", () =>
    Effect.gen(function*() {
      // Build a real nested mock DOM (topWin -> outerIframe -> outerWin -> innerIframe -> innerWin -> #btn)
      const makeMockStyle = (bl: number, bt: number, pl: number, pt: number) => ({
        visibility: "visible",
        display: "block",
        borderLeftWidth: `${bl}px`,
        borderTopWidth: `${bt}px`,
        paddingLeft: `${pl}px`,
        paddingTop: `${pt}px`
      })
      const styleMap = new Map<object, ReturnType<typeof makeMockStyle>>()

      const topWin: Record<string, unknown> = {
        scrollX: 0,
        scrollY: 300,
        frameElement: null,
        getComputedStyle: (el: object) => styleMap.get(el) ?? makeMockStyle(0, 0, 0, 0)
      }
      topWin.top = topWin

      const outerWin: Record<string, unknown> = {
        scrollX: 0,
        scrollY: 0,
        top: topWin,
        getComputedStyle: (el: object) => styleMap.get(el) ?? makeMockStyle(0, 0, 0, 0)
      }

      const innerWin: Record<string, unknown> = {
        scrollX: 0,
        scrollY: 0,
        top: topWin,
        getComputedStyle: (el: object) => styleMap.get(el) ?? makeMockStyle(0, 0, 0, 0)
      }

      const mainBtn = {
        isConnected: true,
        disabled: false,
        tagName: "BUTTON",
        getAttribute: () => null,
        scrollIntoView: () => {},
        getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 80, height: 30 })
      }
      const leafBtn = {
        isConnected: true,
        disabled: false,
        tagName: "BUTTON",
        getAttribute: () => null,
        scrollIntoView: () => {},
        getBoundingClientRect: () => ({ x: 15, y: 25, left: 15, top: 25, width: 100, height: 40 })
      }

      const innerDoc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: innerWin,
        querySelectorAll: (sel: string) => sel === "#btn" ? [leafBtn] : []
      }
      ;(leafBtn as Record<string, unknown>).ownerDocument = innerDoc

      const innerIframe: Record<string, unknown> = {
        isConnected: true,
        tagName: "IFRAME",
        contentDocument: innerDoc,
        getBoundingClientRect: () => ({ x: 20, y: 30, left: 20, top: 30, width: 220, height: 160 })
      }
      styleMap.set(innerIframe, makeMockStyle(5, 4, 7, 3))
      innerWin.frameElement = innerIframe

      const outerDoc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: outerWin,
        querySelectorAll: (sel: string) => sel === "#inner" ? [innerIframe] : []
      }
      innerIframe.ownerDocument = outerDoc

      const outerIframe: Record<string, unknown> = {
        isConnected: true,
        tagName: "IFRAME",
        contentDocument: outerDoc,
        getBoundingClientRect: () => ({ x: 40, y: 60, left: 40, top: 60, width: 320, height: 240 })
      }
      styleMap.set(outerIframe, makeMockStyle(10, 8, 12, 6))
      outerWin.frameElement = outerIframe

      const topDoc: Record<string, unknown> = {
        nodeType: 9,
        defaultView: topWin,
        querySelectorAll: (sel: string) => sel === "#outer" ? [outerIframe] : sel === "#main-btn" ? [mainBtn] : []
      }
      ;(mainBtn as Record<string, unknown>).ownerDocument = topDoc
      outerIframe.ownerDocument = topDoc

      // Per-context global caches so helper caching mirrors real browser realms
      const realmGlobals: Record<string, Record<PropertyKey, unknown>> = {
        main: {},
        outer: {},
        inner: {}
      }

      const evalInRealm = (
        realm: "main" | "outer" | "inner",
        decl: string,
        args: ReadonlyArray<unknown>
      ): unknown => {
        const doc = realm === "inner" ? innerDoc : realm === "outer" ? outerDoc : topDoc
        const win = realm === "inner" ? innerWin : realm === "outer" ? outerWin : topWin
        const fn = new Function("document", "window", "globalThis", `return (${decl})`)
        return fn(doc, win, realmGlobals[realm])(...args)
      }

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              { id: "target-1", loaderId: "l-main", url: "https://app.test/" },
              [{
                frame: { id: "frame-outer", parentId: "target-1", loaderId: "l-outer", url: "https://app.test/outer" },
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
        if (cmd.method === "DOM.describeNode") {
          if (cmd.params?.objectId === "obj-outer") {
            return { result: { node: { nodeId: 1, nodeName: "IFRAME", localName: "iframe", frameId: "frame-outer" } } }
          }
          if (cmd.params?.objectId === "obj-inner") {
            return { result: { node: { nodeId: 2, nodeName: "IFRAME", localName: "iframe", frameId: "frame-inner" } } }
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const execCtx = cmd.params?.executionContextId
          const args = ((cmd.params?.arguments as Array<{ value?: unknown }>) ?? []).map((a) => a.value)
          const realm = execCtx === 20 ? "inner" : execCtx === 10 ? "outer" : "main"

          if (decl.includes("__h.resolveSingle(spec)")) {
            const spec = args[0] as { readonly selector?: string } | undefined
            if (spec?.selector === "#outer") return { result: { result: { type: "object", objectId: "obj-outer" } } }
            if (spec?.selector === "#inner") return { result: { result: { type: "object", objectId: "obj-inner" } } }
          }

          const value = evalInRealm(realm, decl, args)
          return { result: { result: { type: typeof value, value } } }
        }
        return undefined
      })

      // Expected nested offset:
      // outer content box: (40 + 10 + 12, 60 + 8 + 6) = (62, 74)
      // inner content box: (20 + 5 + 7, 30 + 4 + 3) = (32, 37)
      // leafBtn local rect: (15, 25, 100, 40) -> top-level viewport: (109, 136, 100, 40), center: (159, 156)
      // topWin.scrollY = 300 -> CDP screenshot clip y = 136 + 300 = 436
      const expectedBox = { x: 109, y: 136, width: 100, height: 40 }

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 10,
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
              id: 20,
              origin: "https://app.test",
              name: "",
              auxData: { frameId: "frame-inner", isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        // 1. Main frame fast path
        const mainBtnLoc = Locator.css("#main-btn")
        const mainBox = yield* page.boundingBox(mainBtnLoc)
        Assert.equals(Option.getOrUndefined(mainBox), { x: 10, y: 20, width: 80, height: 30 })
        yield* page.click(mainBtnLoc)
        yield* page.hover(mainBtnLoc)
        yield* page.screenshot(mainBtnLoc)

        // 2. Nested Locator.inFrame (runs on main frame)
        const nestedInFrame = Locator.css("#btn").pipe(
          Locator.inFrame(Locator.css("#inner")),
          Locator.inFrame(Locator.css("#outer"))
        )
        Assert.equals(Option.getOrUndefined(yield* page.boundingBox(nestedInFrame)), expectedBox)
        yield* page.click(nestedInFrame)
        yield* page.hover(nestedInFrame)
        yield* page.screenshot(nestedInFrame)

        // 3. Nested page.frame (runs in inner frame execution context)
        const innerFrame = yield* page.frame(Locator.css("#outer"), Locator.css("#inner"))
        const innerBtn = Locator.css("#btn")
        Assert.equals(Option.getOrUndefined(yield* innerFrame.boundingBox(innerBtn)), expectedBox)
        yield* innerFrame.click(innerBtn)
        yield* innerFrame.hover(innerBtn)
        yield* innerFrame.screenshot(innerBtn)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const pressed = cmds.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed")
      Assert.strictEquals(pressed.length, 3)
      // Main frame click at (10 + 40, 20 + 15) = (50, 35)
      Assert.strictEquals(pressed[0]?.params?.x, 50)
      Assert.strictEquals(pressed[0]?.params?.y, 35)
      // Nested Locator.inFrame click at (159, 156)
      Assert.strictEquals(pressed[1]?.params?.x, 159)
      Assert.strictEquals(pressed[1]?.params?.y, 156)
      // Nested page.frame click at (159, 156)
      Assert.strictEquals(pressed[2]?.params?.x, 159)
      Assert.strictEquals(pressed[2]?.params?.y, 156)

      const shots = cmds.filter((c) => c.method === "Page.captureScreenshot")
      Assert.strictEquals(shots.length, 3)
      Assert.equals(shots[0]?.params?.clip, { x: 10, y: 320, width: 80, height: 30, scale: 1 })
      Assert.equals(shots[1]?.params?.clip, { x: 109, y: 436, width: 100, height: 40, scale: 1 })
      Assert.equals(shots[2]?.params?.clip, { x: 109, y: 436, width: 100, height: 40, scale: 1 })

      // Zero extra CDP RPCs on main frame and same-origin iframes!
      Assert.strictEquals(cmds.filter((c) => c.method === "DOM.getFrameOwner").length, 0)
      Assert.strictEquals(cmds.filter((c) => c.method === "DOM.getBoxModel").length, 0)
      Assert.strictEquals(cmds.filter((c) => c.method === "Page.getLayoutMetrics").length, 0)
    })),

  Spec.test("does not misclassify user EvaluationError mentioning execution context as transient", () =>
    Effect.gen(function*() {
      let calls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          calls += 1
          return {
            result: {
              result: { type: "object", subtype: "error" },
              exceptionDetails: {
                exceptionId: calls,
                text: "Uncaught",
                lineNumber: 0,
                columnNumber: 0,
                exception: {
                  type: "object",
                  description: calls === 1
                    ? "Error: Invalid execution context"
                    : "Error: Cannot find context in registry"
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const err1 = yield* page.waitForFunction(() => true).pipe(
          expectBrowserReason("EvaluationError")
        )
        Assert.includes(err1.exceptionDescription ?? "", "Invalid execution context")
        Assert.strictEquals(calls, 1)

        const err2 = yield* page.waitForFunction(() => true).pipe(
          expectBrowserReason("EvaluationError")
        )
        Assert.includes(err2.exceptionDescription ?? "", "Cannot find context in registry")
        Assert.strictEquals(calls, 2)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test("primes locator helper cache on primitive results, enforces selectOption multi-criteria && / empty criteria, and handles DOM role/name/realm events", () =>
    Effect.gen(function*() {
      const decls: Array<string> = []
      let fillDecl = ""
      let selectDecl = ""
      const selectArgs: Array<unknown> = []

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const op = getLocatorOp(cmd.params)
          decls.push(decl)
          if (op === "fill") {
            fillDecl = decl
            return { result: { result: { type: "object", value: { status: "ok" } } } }
          }
          if (op === "selectOption") {
            selectDecl = decl
            selectArgs.push(getLocatorOpArgs(cmd.params)[0])
            return { result: { result: { type: "object", value: { status: "ok", selected: ["de"] } } } }
          }
          return { result: { result: { type: "number", value: 3 } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)
        mock.pushEvent(
          "Runtime.executionContextCreated",
          { context: { id: 7, origin: "https://app.test", name: "", auxData: { frameId: pageId, isDefault: true } } },
          sessionId
        )
        yield* Effect.yieldNow

        // 1. Primitive return (count -> number) primes the helper cache for subsequent calls
        Assert.strictEquals(yield* page.count(Locator.css(".a")), 3)
        Assert.strictEquals(yield* page.count(Locator.css(".b")), 3)
        Assert.greaterThan(decls[0]!.length, 2000)
        Assert.lessThan(decls[1]!.length, 600)

        // Empty object, array containing empty object, and non-object items fail with ActionabilityError
        for (const invalid of [{}, [{}], [null]] as ReadonlyArray<unknown>) {
          const callsBeforeEmpty = decls.length
          const emptyErr = yield* page.selectOption(
            Locator.css("select#country"),
            invalid as Locator.SelectOption
          ).pipe(
            expectBrowserReason("ActionabilityError")
          )
          Assert.strictEquals(emptyErr.action, "selectOption")
          Assert.strictEquals(decls.length, callsBeforeEmpty)
        }

        // Capture fill and selectOption declarations (executed with helper primed via runCount)
        yield* page.fill(Locator.css("input#name"), "Ada")
        yield* page.selectOption(Locator.css("select#country"), { value: "de", label: "Germany" })
        yield* page.selectOption(Locator.css("select#country"), [
          { label: "Germany" },
          { index: 0 },
          "us"
        ])
        Assert.equals(
          selectArgs[1],
          [{ label: "Germany" }, { index: 0 }, { value: "us" }]
        )
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      // 3. Execute captured DOM helpers against mock DOM elements
      class ChildRealmEvent {
        readonly type: string
        readonly init: Record<string, unknown> | undefined
        constructor(type: string, init?: Record<string, unknown>) {
          this.type = type
          this.init = init
        }
      }
      const mockWindow = {
        Event: ChildRealmEvent,
        getComputedStyle: () => ({ visibility: "visible", display: "block" })
      }
      const makeBox = () => ({ width: 80, height: 24 })

      const dispatchedFill: Array<ChildRealmEvent> = []
      const fillInput = {
        tagName: "INPUT",
        isConnected: true,
        readOnly: false,
        value: "",
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        dispatchEvent: (ev: ChildRealmEvent) => {
          dispatchedFill.push(ev)
        }
      }

      const dispatchedSelect: Array<ChildRealmEvent> = []
      const optDe = { value: "de", label: "Germany", textContent: "Germany", selected: false }
      const optFr = { value: "fr", label: "France", textContent: "France", selected: false }
      const selectEl = {
        tagName: "SELECT",
        isConnected: true,
        multiple: false,
        options: [optDe, optFr],
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        dispatchEvent: (ev: ChildRealmEvent) => {
          dispatchedSelect.push(ev)
        }
      }

      const uppercaseRoleBtn = {
        tagName: "DIV",
        isConnected: true,
        innerText: "Save",
        textContent: "Save",
        firstElementChild: null,
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        getAttribute: (name: string) => name === "role" ? "BUTTON" : null,
        hasAttribute: (name: string) => name === "role"
      }
      const hiddenTextBtn = {
        tagName: "BUTTON",
        isConnected: true,
        innerText: "",
        textContent: "HiddenOnly",
        firstElementChild: {},
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: makeBox,
        getAttribute: () => null,
        hasAttribute: () => false
      }

      const mockDoc = {
        nodeType: 9,
        getElementsByTagName: () => [],
        querySelectorAll: (sel: string) => {
          if (sel === "input#name") return [fillInput]
          if (sel === "select#country") return [selectEl]
          if (sel.includes("button") || sel.includes("[role]")) return [uppercaseRoleBtn, hiddenTextBtn]
          return []
        }
      }

      const realmGlobal: Record<PropertyKey, unknown> = {}
      const runCount = new Function("document", "globalThis", `return (${decls[0]})`)(mockDoc, realmGlobal) as (
        op: string,
        spec: unknown,
        args: ReadonlyArray<unknown>
      ) => number
      // Case-insensitive explicit role="BUTTON" matches role("button")
      Assert.strictEquals(
        runCount("count", { _tag: "Role", role: "button", options: { name: { kind: "string", value: "Save" } } }, []),
        1
      )
      // innerText === "" does NOT fall back to textContent ("HiddenOnly")
      Assert.strictEquals(
        runCount(
          "count",
          { _tag: "Role", role: "button", options: { name: { kind: "string", value: "HiddenOnly" } } },
          []
        ),
        0
      )

      const runFill = new Function("document", "globalThis", `return (${fillDecl})`)(mockDoc, realmGlobal) as (
        op: string,
        spec: unknown,
        args: ReadonlyArray<unknown>
      ) => { readonly value: { readonly status: string } }
      Assert.strictEquals(
        runFill("fill", { _tag: "Css", selector: "input#name" }, ["Ada", false]).value.status,
        "ok"
      )
      Assert.strictEquals(dispatchedFill.length, 2)
      Assert.instanceOf(dispatchedFill[0], ChildRealmEvent)
      Assert.strictEquals(dispatchedFill[0]?.type, "input")
      Assert.equals(dispatchedFill[0]?.init, { bubbles: true, composed: true })
      Assert.strictEquals(dispatchedFill[1]?.type, "change")

      const runSelect = new Function("document", "globalThis", `return (${selectDecl})`)(mockDoc, realmGlobal) as (
        op: string,
        spec: unknown,
        args: ReadonlyArray<unknown>
      ) =>
        | { readonly value: { readonly status: string; readonly selected?: ReadonlyArray<string> } }
        | Promise<{ readonly value: { readonly status: string; readonly selected?: ReadonlyArray<string> } }>
      // Multi-criteria uses && (mismatched label must NOT match)
      const missingSel = yield* Effect.promise(() =>
        Promise.resolve(
          runSelect("selectOption", { _tag: "Css", selector: "select#country" }, [[{ value: "de", label: "France" }]])
        )
      )
      Assert.strictEquals(missingSel.value.status, "option-not-found")
      // Multi-criteria matching all fields succeeds synchronously and uses win.Event with composed: true on input
      const okSel = runSelect("selectOption", { _tag: "Css", selector: "select#country" }, [[{
        value: "de",
        label: "Germany",
        index: 0
      }]])
      Assert.isFalse("then" in okSel)
      Assert.equals(
        (okSel as { readonly value: { readonly status: string; readonly selected?: ReadonlyArray<string> } }).value,
        { status: "ok", selected: ["de"] }
      )
      Assert.strictEquals(dispatchedSelect.length, 2)
      Assert.instanceOf(dispatchedSelect[0], ChildRealmEvent)
      Assert.strictEquals(dispatchedSelect[0]?.type, "input")
      Assert.equals(dispatchedSelect[0]?.init, { bubbles: true, composed: true })
    })),

  Spec.test("resolves non-textbox input roles, select[size>1] listbox, scoped Label with aria-labelledby, and exact TestId whitespace", () =>
    Effect.gen(function*() {
      const decls: Array<string> = []
      const helperMock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          decls.push(String(cmd.params?.functionDeclaration ?? ""))
          return okNum(0)
        }
        return undefined
      })
      yield* Effect.flatMap(Page.Page, (page) => page.count(Locator.css(".seed"))).pipe(
        Effect.provide(Page.layerIsolated()),
        Effect.provide(helperMock.layer)
      )

      const realmGlobal: Record<PropertyKey, unknown> = {}
      const mockWindow = {
        getComputedStyle: () => ({ visibility: "visible", display: "block" })
      }
      const visibleBase = {
        isConnected: true,
        ownerDocument: { defaultView: mockWindow },
        getBoundingClientRect: () => ({ width: 100, height: 24 })
      }
      const inputs = ["text", "email", "file", "date", "color", "password"].map((type) => ({
        ...visibleBase,
        tagName: "INPUT",
        getAttribute: (name: string) => name === "type" ? type : null,
        hasAttribute: (name: string) => name === "type"
      }))
      const selectSingle = {
        ...visibleBase,
        tagName: "SELECT",
        multiple: false,
        size: 1,
        getAttribute: () => null,
        hasAttribute: () => false
      }
      const selectSized = {
        ...visibleBase,
        tagName: "SELECT",
        multiple: false,
        size: 4,
        getAttribute: () => null,
        hasAttribute: () => false
      }

      const insideInput: Record<string, unknown> = {
        tagName: "INPUT",
        id: "inside-in",
        getAttribute: () => null,
        hasAttribute: () => false
      }
      const outsideInput: Record<string, unknown> = {
        tagName: "INPUT",
        id: "outside-in",
        getAttribute: () => null,
        hasAttribute: () => false
      }
      const labelHeading = { textContent: "Account Email" }
      const ariaLabelledInput = {
        tagName: "INPUT",
        getAttribute: (name: string) => name === "aria-labelledby" ? "lbl-head" : null,
        hasAttribute: (name: string) => name === "aria-labelledby",
        getRootNode: () => mockDoc
      }
      const extLabel = {
        tagName: "LABEL",
        textContent: "External Label",
        control: insideInput,
        getAttribute: () => null
      }
      const secondExtLabel = {
        tagName: "LABEL",
        textContent: "Secondary Label",
        control: insideInput,
        getAttribute: () => null
      }
      insideInput.labels = [extLabel, secondExtLabel]
      const outLabel = {
        tagName: "LABEL",
        textContent: "Outside Target",
        control: outsideInput,
        getAttribute: () => null
      }

      const container = {
        nodeType: 1,
        contains: (el: unknown) => el === insideInput || el === ariaLabelledInput,
        querySelectorAll: (sel: string) => {
          if (sel.includes("input")) return [outLabel, insideInput, ariaLabelledInput]
          return []
        }
      }
      const exactTestIdEl = {
        tagName: "DIV",
        getAttribute: (name: string) => name === "data-testid" ? "my-id" : null
      }
      const paddedTestIdEl = {
        tagName: "DIV",
        getAttribute: (name: string) => name === "data-testid" ? " my-id " : null
      }

      const mockDoc = {
        nodeType: 9,
        getElementById: (id: string) => id === "lbl-head" ? labelHeading : null,
        querySelectorAll: (sel: string) => {
          if (sel === "input,textarea,[role]") return inputs
          if (sel.includes("select")) return [selectSingle, selectSized]
          if (sel === ".scope") return [container]
          if (sel === "[data-testid=\"my-id\"]") return [exactTestIdEl]
          if (sel === "[data-testid]") return [exactTestIdEl, paddedTestIdEl]
          if (sel === "label,[aria-label],[aria-labelledby]") return [ariaLabelledInput]
          return []
        }
      }

      const runOp = new Function("document", "globalThis", `return (${decls[0]})`)(mockDoc, realmGlobal) as (
        op: string,
        spec: unknown,
        args: ReadonlyArray<unknown>
      ) => number
      const runCount = (spec: unknown): number => runOp("count", spec, [])

      // Only text and email are textbox; file/date/color/password must NOT match textbox
      Assert.strictEquals(runCount({ _tag: "Role", role: "textbox" }), 2)
      // <select size="4"> maps to listbox, <select size="1"> maps to combobox
      Assert.strictEquals(runCount({ _tag: "Role", role: "listbox" }), 1)
      Assert.strictEquals(runCount({ _tag: "Role", role: "combobox" }), 1)
      // aria-labelledby resolves in Label locator
      Assert.strictEquals(
        runCount({ _tag: "Label", matcher: { kind: "string", value: "Account Email", exact: true } }),
        1
      )
      // Parent-scoped Label excludes target outside container (outLabel -> outsideInput)
      Assert.strictEquals(
        runCount({
          _tag: "Chain",
          parent: { _tag: "Css", selector: ".scope" },
          child: { _tag: "Label", matcher: { kind: "string", value: "Outside Target", exact: true } }
        }),
        0
      )
      // Parent-scoped Label matches insideInput by individual label or combined labels when multiple labels exist
      Assert.strictEquals(
        runCount({
          _tag: "Chain",
          parent: { _tag: "Css", selector: ".scope" },
          child: { _tag: "Label", matcher: { kind: "string", value: "External Label", exact: true } }
        }),
        1
      )
      Assert.strictEquals(
        runCount({
          _tag: "Chain",
          parent: { _tag: "Css", selector: ".scope" },
          child: { _tag: "Label", matcher: { kind: "string", value: "Secondary Label", exact: true } }
        }),
        1
      )
      // TestId exact match matches strictly ("my-id" only, NOT " my-id ")
      Assert.strictEquals(
        runCount({ _tag: "TestId", matcher: { kind: "string", value: "my-id", exact: true } }),
        1
      )
    })),

  Spec.test("reports per-operation TimeoutError.operation and enforces 1x timeout budget on composite Locator actions", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          return okObj({ status: "not-found" })
        }
        return undefined
      }, { defaultTimeout: "100 millis" })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const missing = Locator.css("#missing")
        const cases: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
          ["press", page.press(missing, "Enter")],
          ["pressSequentially", page.pressSequentially(missing, "hi")],
          ["check", page.check(missing)],
          ["screenshot", page.screenshot(missing)]
        ]
        for (const [operation, action] of cases) {
          const fiber = yield* action.pipe(expectBrowserReason("TimeoutError"), Effect.forkChild)
          yield* TestClock.adjust("100 millis")
          Assert.strictEquals((yield* Fiber.join(fiber)).operation, operation)
        }
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("supports Locator.isFilePayload and query/action helpers", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          switch (getLocatorOp(cmd.params)) {
            case "actionPoint":
              return okObj({ status: "ok", point: { x: 12, y: 18 } })
            case "blur":
            case "scrollIntoView":
              return okObj({ status: "ok" })
            case "innerHTML":
              return okObj({ status: "ok", value: "<b>hi</b>" })
            case "inputValue":
              return okObj({ status: "ok", value: "typed" })
            case "isChecked":
              return okObj({ status: "ok", value: true })
            case "isEnabled":
              return okObj({ status: "ok", value: true })
            case "isDisabled":
              return okObj({ status: "ok", value: false })
            case "allTextContents":
              return okObj(["one", "two"])
            case "isVisible":
              return { result: { result: { type: "boolean", value: true } } }
            default:
              return okNum(1)
          }
        }
        return undefined
      })

      Assert.isTrue(Locator.isFilePayload({ name: "a.txt", buffer: new Uint8Array([1]) }))
      Assert.isFalse(Locator.isFilePayload("a.txt"))

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const loc = Locator.css("#item")
        Assert.isTrue(yield* page.isVisible(loc))
        Assert.isFalse(yield* page.isHidden(loc))
        Assert.isTrue(yield* page.isEnabled(loc))
        Assert.isFalse(yield* page.isDisabled(loc))
        Assert.isTrue(yield* page.isChecked(loc))
        Assert.strictEquals(yield* page.innerHTML(loc), "<b>hi</b>")
        Assert.strictEquals(yield* page.inputValue(loc), "typed")
        Assert.equals(yield* page.allTextContents(loc), ["one", "two"])
        const allItems = yield* page.all(loc)
        Assert.strictEquals(allItems.length, 1)
        Assert.isTrue(Locator.isLocator(allItems[0]))
        Assert.isTrue(Equal.equals(allItems[0], Locator.nth(loc, 0)))
        Assert.strictEquals(yield* page.innerHTML(allItems[0]), "<b>hi</b>")
        yield* page.dblclick(loc)
        yield* page.blur(loc)
        yield* page.uncheck(loc)
        yield* page.scrollIntoViewIfNeeded(loc)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test("evaluates AccName precedence, Text script exclusion, Shadow DOM piercing, /v regex, fillability, and hit-test occlusion", () =>
    Effect.gen(function*() {
      let fullDecl: string | undefined = undefined
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (fullDecl === undefined && getLocatorOp(cmd.params) === "count" && !decl.includes("miss: true")) {
            fullDecl = decl
          }
          return okNum(0)
        }
        return undefined
      })
      yield* Effect.flatMap(Page.Page, (page) => page.count(Locator.css("#seed"))).pipe(
        Effect.provide(Page.layerIsolated()),
        Effect.provide(mock.layer)
      )
      Assert.defined(fullDecl)
      const fakeGlobal: Record<symbol, any> = {}
      const initFn = new Function("document", "globalThis", `return (${fullDecl})`)(
        { querySelectorAll: () => [] },
        fakeGlobal
      ) as (op: string, spec: unknown, args: ReadonlyArray<unknown>) => unknown
      initFn("count", { _tag: "Css", selector: "x" }, [])
      const helperSym = Object.getOwnPropertySymbols(fakeGlobal)[0]
      const helper = helperSym !== undefined ? fakeGlobal[helperSym] : undefined
      Assert.defined(helper)

      const makeEl = (
        tag: string,
        opts: {
          readonly attrs?: Record<string, string>
          readonly text?: string
          readonly visible?: boolean
          readonly children?: Array<any>
          readonly shadowChildren?: Array<any>
          readonly closestMatch?: ReadonlySet<string>
          readonly matchesSet?: ReadonlySet<string>
          readonly value?: string
        } = {}
      ) => {
        const attrs = opts.attrs ?? {}
        const visible = opts.visible ?? true
        const el: any = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          isConnected: true,
          textContent: opts.text ?? "",
          innerText: opts.text ?? "",
          value: opts.value ?? "",
          children: opts.children ?? [],
          firstElementChild: (opts.children ?? [])[0] ?? null,
          nextElementSibling: null,
          parentNode: null,
          getAttribute: (name: string) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
          hasAttribute: (name: string) => Object.hasOwn(attrs, name),
          getBoundingClientRect: () =>
            visible ? { left: 0, top: 0, width: 100, height: 30 } : { left: 0, top: 0, width: 0, height: 0 },
          closest: (sel: string) => {
            if (opts.closestMatch?.has(sel)) return el
            for (const part of sel.split(",")) {
              if (opts.closestMatch?.has(part.trim())) return el
            }
            return null
          },
          matches: (sel: string) => opts.matchesSet?.has(sel) ?? false,
          getRootNode: () => el._rootNode ?? el.ownerDocument,
          querySelectorAll: () => []
        }
        for (let i = 0; i < el.children.length; i++) {
          el.children[i].parentNode = el
          el.children[i].nextElementSibling = el.children[i + 1] ?? null
        }
        if (opts.shadowChildren !== undefined) {
          const sr: any = {
            nodeType: 11,
            host: el,
            children: opts.shadowChildren,
            querySelectorAll: (sel: string) =>
              opts.shadowChildren!.filter((c) => sel === "*" || c.tagName.toLowerCase() === sel || c.matches(sel))
          }
          for (const sc of opts.shadowChildren) sc._rootNode = sr
          el.shadowRoot = sr
        }
        return el
      }

      const fakeWin = {
        getComputedStyle: (el: any) => ({
          display: el.getBoundingClientRect().width > 0 ? "block" : "none",
          visibility: "visible"
        })
      }
      const lblRef = makeEl("span", { text: "From LabelledBy" })
      const labelledBtn = makeEl("button", {
        attrs: { "aria-labelledby": "lbl-1", "aria-label": "From AriaLabel", title: "Tooltip" },
        text: "Inner"
      })
      const titledBtn = makeEl("button", { attrs: { title: "Submit form" }, text: "Save" })
      const blankAriaBtn = makeEl("button", { attrs: { "aria-label": "   " }, text: "Fallback" })
      const hiddenAriaBtn = makeEl("button", { attrs: { "aria-hidden": "true" }, text: "Secret" })
      const expandedFalseBtn = makeEl("button", { attrs: { "aria-expanded": "false" }, text: "Collapsed" })
      const noExpandedBtn = makeEl("button", { text: "Plain" })
      const plainTable = makeEl("table")
      const gridTable = makeEl("table", { attrs: { role: "grid" } })
      const plainTd = makeEl("td", { text: "cell-val" })
      const nestedPlainTd = makeEl("td", { text: "nested-cell" })
      nestedPlainTd.closest = (sel: string) => (sel.includes("table") ? plainTable : null)
      const gridTd = makeEl("td", { text: "grid-val" })
      gridTd.closest = (sel: string) => (sel.includes("grid") ? gridTable : null)
      const decorativeImg = makeEl("img", { attrs: { alt: "" } })
      const scriptEl = makeEl("script", { text: "const x = \"Submit\";", visible: false })
      const hiddenKid = makeEl("span", { text: "Submit", visible: false })
      const visibleParent = makeEl("div", { text: "Submit", children: [hiddenKid] })
      const hiddenStandalone = makeEl("div", { text: "Hidden Banner", visible: false })
      const shadowBtn = makeEl("button", { text: "Shadow Click", matchesSet: new Set(["button", "#sbtn"]) })
      const shadowSlot = makeEl("slot")
      const shadowSlotBtn = makeEl("button", { children: [shadowSlot] })
      const slottedSpan = makeEl("span", { text: "Slotted" })
      slottedSpan.assignedSlot = shadowSlot
      const shadowHost = makeEl("div", { shadowChildren: [shadowBtn, shadowSlotBtn] })
      const fieldsetDisabledInput = makeEl("input", { matchesSet: new Set([":disabled"]) })
      const fileInput = makeEl("input", { attrs: { type: "file" } })
      const checkboxInput = makeEl("input", { attrs: { type: "checkbox" } })
      const checkboxLabel = makeEl("label", { closestMatch: new Set(["label"]) })
      checkboxLabel.control = checkboxInput
      const textInput = makeEl("input", { attrs: { type: "email" } })
      const overlay = makeEl("div")
      const allLight = [
        labelledBtn,
        titledBtn,
        blankAriaBtn,
        hiddenAriaBtn,
        expandedFalseBtn,
        noExpandedBtn,
        plainTd,
        nestedPlainTd,
        gridTd,
        decorativeImg,
        scriptEl,
        visibleParent,
        hiddenStandalone,
        shadowHost
      ]
      const docEl = makeEl("html", { children: allLight })
      const rootDoc: any = {
        nodeType: 9,
        defaultView: fakeWin,
        documentElement: docEl,
        getElementById: (id: string) => (id === "lbl-1" ? lblRef : null),
        getElementsByTagName: () => [],
        elementFromPoint: (x: number) =>
          x === 5
            ? overlay
            : x === 30
            ? slottedSpan
            : x === 40
            ? checkboxLabel
            : x === 50
            ? null
            : titledBtn,
        querySelectorAll: (sel: string) => {
          if (sel === "*") return [...allLight, hiddenKid]
          if (sel.includes("button")) {
            return [labelledBtn, titledBtn, blankAriaBtn, hiddenAriaBtn, expandedFalseBtn, noExpandedBtn]
          }
          if (sel.includes("td")) return [plainTd, nestedPlainTd, gridTd]
          if (sel.includes("img")) return [decorativeImg]
          if (sel.includes("aria-labelledby")) return [labelledBtn]
          return []
        }
      }
      for (
        const el of [
          docEl,
          ...allLight,
          hiddenKid,
          lblRef,
          shadowBtn,
          shadowSlot,
          shadowSlotBtn,
          slottedSpan,
          fieldsetDisabledInput,
          fileInput,
          checkboxInput,
          checkboxLabel,
          textInput,
          overlay
        ]
      ) {
        el.ownerDocument = rootDoc
      }

      // AccName precedence: aria-labelledby > aria-label > innerText > title; whitespace aria-label falls through
      const sameNodes = { equivalence: Equivalence.Array(Equivalence.strictEqual<unknown>()) }
      Assert.equals(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "From LabelledBy", exact: true } }
        }),
        [labelledBtn],
        sameNodes
      )
      Assert.equals(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "Save", exact: true } }
        }),
        [titledBtn],
        sameNodes
      )
      Assert.equals(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "Fallback", exact: true } }
        }),
        [blankAriaBtn],
        sameNodes
      )
      // aria-hidden excluded unless includeHidden: true
      Assert.equals(
        helper.resolve(rootDoc, {
          _tag: "Role",
          role: "button",
          options: { name: { kind: "string", value: "Secret", exact: true } }
        }),
        [],
        sameNodes
      )
      // expanded: false only matches elements with explicit aria-expanded="false"
      Assert.equals(
        helper.resolve(rootDoc, { _tag: "Role", role: "button", options: { expanded: false } }),
        [expandedFalseBtn],
        sameNodes
      )
      // td -> cell (including plain table nested in grid) vs gridcell; img[alt=""] -> presentation
      Assert.equals(helper.resolve(rootDoc, { _tag: "Role", role: "cell" }), [plainTd, nestedPlainTd], sameNodes)
      Assert.equals(helper.resolve(rootDoc, { _tag: "Role", role: "gridcell" }), [gridTd], sameNodes)
      Assert.equals(helper.resolve(rootDoc, { _tag: "Role", role: "img" }), [], sameNodes)
      // Label precedence: non-empty aria-labelledby supersedes aria-label (does not fall through)
      Assert.equals(
        helper.resolve(rootDoc, { _tag: "Label", matcher: { kind: "string", value: "From AriaLabel", exact: true } }),
        [],
        sameNodes
      )
      // Text skips <script>, avoids hidden child suppressing visible parent AND avoids strict-mode duplicate hidden child
      Assert.equals(
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "string", value: "Submit", exact: true } }),
        [visibleParent],
        sameNodes
      )
      // Standalone hidden elements still resolve for Expect.hidden / Locator.count
      Assert.equals(
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "string", value: "Hidden Banner", exact: true } }),
        [hiddenStandalone],
        sameNodes
      )
      // ES2024 /v nested character class regex matches without false-negative needle pruning
      Assert.equals(
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "regex", value: "[[a-z]&&[sS]]ubmit", flags: "vi" } }),
        [visibleParent],
        sameNodes
      )
      // Open Shadow DOM piercing
      Assert.equals(helper.resolve(rootDoc, { _tag: "Css", selector: "#sbtn" }), [shadowBtn], sameNodes)
      // isDisabled checks :disabled (<fieldset disabled>), isFillableControl rejects non-text inputs, hit test checks overlay/slot/label/null
      Assert.isTrue(helper.isDisabled(fieldsetDisabledInput))
      Assert.isFalse(helper.isFillableControl(fileInput))
      Assert.isFalse(helper.isFillableControl(checkboxInput))
      Assert.isTrue(helper.isFillableControl(textInput))
      Assert.isFalse(helper.isHitUnobscured(titledBtn, 5, 5))
      Assert.isTrue(helper.isHitUnobscured(titledBtn, 20, 5))
      Assert.isTrue(helper.isHitUnobscured(shadowSlotBtn, 30, 5))
      Assert.isTrue(helper.isHitUnobscured(checkboxInput, 40, 5))
      Assert.isFalse(helper.isHitUnobscured(titledBtn, 50, 5))
    })),

  Spec.test("waits for stable animation frames before pointer actions, settles static elements in one frame, and respects force, BrowserClock native timers, and hidden tabs", () =>
    Effect.gen(function*() {
      let unstablePolls = 0
      let capturedClickDecl: string | undefined = undefined
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const op = getLocatorOp(cmd.params)
          const spec = getLocatorSpec(cmd.params)
          if (op === "actionPoint" && capturedClickDecl === undefined && !decl.includes("miss: true")) {
            capturedClickDecl = decl
          }
          if (spec?.selector === "#moving") {
            unstablePolls += 1
            return unstablePolls < 3
              ? okObj({ status: "unstable" })
              : okObj({ status: "ok", point: { x: 70, y: 30 } })
          }
          if (spec?.selector === "#forever") {
            return okObj({ status: "unstable" })
          }
        }
        return undefined
      }, { defaultTimeout: "100 millis" })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // 1. Outer pollOption retries while helper reports "unstable" and clicks once stable
        const moveFiber = yield* page.click(Locator.css("#moving")).pipe(Effect.forkChild)
        yield* TestClock.adjust("50 millis")
        yield* TestClock.adjust("50 millis")
        yield* Fiber.join(moveFiber)
        Assert.strictEquals(unstablePolls, 3)

        // 2. Continuously unstable element times out with TimeoutError instead of clicking blindly
        const foreverFiber = yield* page.click(Locator.css("#forever")).pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        const timeoutErr = yield* Fiber.join(foreverFiber)
        Assert.strictEquals(timeoutErr.operation, "click")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      Assert.defined(capturedClickDecl)

      // Helper to execute the real captured click helper against a controlled fake frame scheduler
      const createHarness = (options: {
        readonly rects: ReadonlyArray<
          { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
        >
        readonly frameRects?: ReadonlyArray<
          { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
        >
        readonly hidden?: boolean
        readonly useNativeClock?: boolean
        readonly stalledRaf?: boolean
        readonly frameStepMs?: number
        readonly onScrollIntoView?: (win: { scrollX: number; scrollY: number }, state: {
          connected: boolean
          disabled: boolean
          obscured: boolean
          matchCount: number
          visibility: string
          collapsed: boolean
        }) => void
        readonly onFrame?: (frameIndex: number, state: {
          connected: boolean
          disabled: boolean
          obscured: boolean
          matchCount: number
          visibility: string
          collapsed: boolean
        }) => void
      }) => {
        let now = 0
        let frameIndex = 0
        let rafCalls = 0
        let cancelledRafs = 0
        let timeoutCalls: Array<number> = []
        let patchedRafCalls = 0
        let rectCalls = 0
        let frameRectCalls = 0
        const state = {
          connected: true,
          disabled: false,
          obscured: false,
          matchCount: 1,
          visibility: "visible",
          collapsed: false
        }

        const currentRect = () =>
          state.collapsed
            ? { left: 0, top: 0, width: 0, height: 0 }
            : options.rects[Math.min(frameIndex, options.rects.length - 1)]!
        const currentFrameRect = () =>
          options.frameRects !== undefined
            ? options.frameRects[Math.min(frameIndex, options.frameRects.length - 1)]!
            : undefined

        const pendingRafs = new Map<number, () => void>()
        const pendingTimers = new Map<number, { readonly delay: number; readonly cb: () => void }>()
        let nextId = 1

        const scheduleRaf = (cb: () => void): number => {
          rafCalls += 1
          const id = nextId++
          pendingRafs.set(id, cb)
          return id
        }
        const cancelRaf = (id: number): void => {
          if (pendingRafs.delete(id)) cancelledRafs += 1
        }
        const scheduleTimeout = (cb: () => void, delay = 0): number => {
          timeoutCalls.push(delay)
          const id = nextId++
          pendingTimers.set(id, { delay, cb })
          return id
        }
        const clearScheduledTimeout = (id: number): void => {
          pendingTimers.delete(id)
        }

        const nativeHandle = {
          requestAnimationFrame: scheduleRaf,
          cancelAnimationFrame: cancelRaf,
          setTimeout: scheduleTimeout,
          clearTimeout: clearScheduledTimeout,
          performanceNow: () => now
        }

        const topWin: Record<string, unknown> = {
          frameElement: null,
          scrollX: 0,
          scrollY: 0,
          getComputedStyle: () => ({
            visibility: state.visibility,
            display: "block",
            borderLeftWidth: "0px",
            borderTopWidth: "0px",
            paddingLeft: "0px",
            paddingTop: "0px"
          }),
          requestAnimationFrame: options.useNativeClock
            ? () => {
              patchedRafCalls += 1
              return 999
            }
            : scheduleRaf,
          cancelAnimationFrame: cancelRaf
        }
        topWin.top = topWin

        const el: Record<string, unknown> = {
          tagName: "BUTTON",
          get isConnected() {
            return state.connected
          },
          get disabled() {
            return state.disabled
          },
          getAttribute: () => null,
          hasAttribute: () => false,
          scrollIntoView: () => {
            options.onScrollIntoView?.(topWin as { scrollX: number; scrollY: number }, state)
          },
          getBoundingClientRect: () => {
            rectCalls += 1
            return currentRect()
          }
        }
        const otherEl = { ...el }
        const blocker = { tagName: "DIV" }

        let targetDoc: Record<string, unknown>
        if (options.frameRects !== undefined) {
          const childWin: Record<string, unknown> = {
            top: topWin,
            getComputedStyle: topWin.getComputedStyle
          }
          const childDoc: Record<string, unknown> = {
            nodeType: 9,
            hidden: options.hidden === true,
            defaultView: childWin,
            elementFromPoint: () => (state.obscured ? blocker : el),
            querySelectorAll: () => (state.matchCount === 0 ? [] : state.matchCount === 1 ? [el] : [el, otherEl])
          }
          el.ownerDocument = childDoc
          const iframeEl: Record<string, unknown> = {
            isConnected: true,
            tagName: "IFRAME",
            contentDocument: childDoc,
            getBoundingClientRect: () => {
              frameRectCalls += 1
              return currentFrameRect()
            }
          }
          childWin.frameElement = iframeEl
          targetDoc = {
            nodeType: 9,
            hidden: options.hidden === true,
            defaultView: topWin,
            querySelectorAll: (sel: string) => (sel === "iframe" ? [iframeEl] : [])
          }
          iframeEl.ownerDocument = targetDoc
        } else {
          targetDoc = {
            nodeType: 9,
            hidden: options.hidden === true,
            defaultView: topWin,
            elementFromPoint: () => (state.obscured ? blocker : el),
            querySelectorAll: () => (state.matchCount === 0 ? [] : state.matchCount === 1 ? [el] : [el, otherEl])
          }
          el.ownerDocument = targetDoc
        }

        const realmGlobal: Record<PropertyKey, unknown> = {
          [Symbol.for("kurogo/clock/native")]: nativeHandle
        }

        const rawInvoke = new Function("document", "window", "globalThis", `return (${capturedClickDecl})`)(
          targetDoc,
          topWin,
          realmGlobal
        ) as (
          op: string,
          spec: unknown,
          args: ReadonlyArray<unknown>
        ) =>
          | Promise<
            {
              readonly value: {
                readonly status: string
                readonly count?: number
                readonly point?: { readonly x: number; readonly y: number }
              }
            }
          >
          | {
            readonly value: {
              readonly status: string
              readonly count?: number
              readonly point?: { readonly x: number; readonly y: number }
            }
          }
        const invoke = (
          spec: unknown,
          force: boolean,
          requireEnabled: boolean,
          pos: null,
          toTop: boolean
        ) => rawInvoke("actionPoint", spec, [force, requireEnabled, pos, toTop])

        const flushAll = async () => {
          for (let guard = 0; guard < 100 && (pendingRafs.size > 0 || pendingTimers.size > 0); guard++) {
            if (!options.stalledRaf && pendingRafs.size > 0) {
              const [[id, cb]] = Array.from(pendingRafs.entries())
              pendingRafs.delete(id)
              frameIndex += 1
              now += options.frameStepMs ?? 16
              options.onFrame?.(frameIndex, state)
              cb()
            } else if (pendingTimers.size > 0) {
              const [[id, entry]] = Array.from(pendingTimers.entries())
              pendingTimers.delete(id)
              frameIndex += 1
              now += entry.delay
              options.onFrame?.(frameIndex, state)
              entry.cb()
            }
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
          }
        }

        return {
          invoke,
          flushAll,
          stats: () => ({
            rafCalls,
            cancelledRafs,
            timeoutCalls,
            patchedRafCalls,
            frameIndex,
            rectCalls,
            frameRectCalls
          })
        }
      }

      // 3. Finite slide-in animation: moves across frames 1..2, settles on frames 2 & 3
      const slide = createHarness({
        rects: [
          { left: 400, top: 20, width: 40, height: 20 },
          { left: 200, top: 20, width: 40, height: 20 },
          { left: 50, top: 20, width: 40, height: 20 },
          { left: 50, top: 20, width: 40, height: 20 }
        ]
      })
      const slidePromise = slide.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => slide.flushAll())
      const slideRes = yield* Effect.promise(() => Promise.resolve(slidePromise))
      Assert.strictEquals(slideRes.value.status, "ok")
      Assert.equals(slideRes.value.point, { x: 70, y: 30 })
      Assert.strictEquals(slide.stats().rafCalls, 3)

      // 4. Resizing element (left/top constant, width growing) waits until size stabilizes
      const resize = createHarness({
        rects: [
          { left: 10, top: 20, width: 20, height: 20 },
          { left: 10, top: 20, width: 60, height: 20 },
          { left: 10, top: 20, width: 100, height: 20 },
          { left: 10, top: 20, width: 100, height: 20 }
        ]
      })
      const resizePromise = resize.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => resize.flushAll())
      const resizeRes = yield* Effect.promise(() => Promise.resolve(resizePromise))
      Assert.strictEquals(resizeRes.value.status, "ok")
      Assert.equals(resizeRes.value.point, { x: 60, y: 30 })
      Assert.strictEquals(resize.stats().rafCalls, 3)

      // 5. Same-origin iframe animating while inner element rect is constant
      const movingFrame = createHarness({
        rects: [{ left: 10, top: 10, width: 20, height: 20 }],
        frameRects: [
          { left: 300, top: 40, width: 200, height: 100 },
          { left: 100, top: 40, width: 200, height: 100 },
          { left: 100, top: 40, width: 200, height: 100 }
        ]
      })
      const framePromise = movingFrame.invoke(
        { _tag: "InFrame", frameChain: [{ _tag: "Css", selector: "iframe" }], inner: { _tag: "Css", selector: "#b" } },
        false,
        true,
        null,
        true
      )
      yield* Effect.promise(() => movingFrame.flushAll())
      const frameRes = yield* Effect.promise(() => Promise.resolve(framePromise))
      Assert.strictEquals(frameRes.value.status, "ok")
      Assert.equals(frameRes.value.point, { x: 120, y: 60 })
      Assert.strictEquals(movingFrame.stats().rafCalls, 2)

      // 6. Continuously moving element returns "unstable" after the 500ms slice
      const endless = createHarness({
        rects: Array.from({ length: 40 }, (_, i) => ({ left: i * 10, top: 20, width: 20, height: 20 }))
      })
      const endlessPromise = endless.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => endless.flushAll())
      const endlessRes = yield* Effect.promise(() => Promise.resolve(endlessPromise))
      Assert.strictEquals(endlessRes.value.status, "unstable")

      // 7. force: true skips stability wait completely (synchronous, 0 rAFs)
      const forced = createHarness({
        rects: Array.from({ length: 10 }, (_, i) => ({ left: i * 50, top: 20, width: 20, height: 20 }))
      })
      const forcedRes = forced.invoke({ _tag: "Css", selector: "#b" }, true, true, null, true)
      Assert.isFalse("then" in forcedRes)
      Assert.strictEquals((forcedRes as { readonly value: { readonly status: string } }).value.status, "ok")
      Assert.strictEquals(forced.stats().rafCalls, 0)

      // 8. Paused BrowserClock: uses unpatched native rAF instead of patched window.requestAnimationFrame
      const pausedClock = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        useNativeClock: true
      })
      const pausedPromise = pausedClock.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => pausedClock.flushAll())
      const pausedRes = yield* Effect.promise(() => Promise.resolve(pausedPromise))
      Assert.strictEquals(pausedRes.value.status, "ok")
      Assert.strictEquals(pausedClock.stats().patchedRafCalls, 0)
      Assert.strictEquals(pausedClock.stats().rafCalls, 1)

      // 9. Hidden background tab uses 16ms native setTimeout instead of throttled/suspended rAF
      const hiddenTab = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        hidden: true
      })
      const hiddenPromise = hiddenTab.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => hiddenTab.flushAll())
      const hiddenRes = yield* Effect.promise(() => Promise.resolve(hiddenPromise))
      Assert.strictEquals(hiddenRes.value.status, "ok")
      Assert.strictEquals(hiddenTab.stats().rafCalls, 0)
      Assert.equals(hiddenTab.stats().timeoutCalls, [16])

      // 9b. Slow first frame (>500ms slice) still compares against baseline instead of livelocking
      const slowFrame = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        frameStepMs: 1000
      })
      const slowPromise = slowFrame.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => slowFrame.flushAll())
      const slowRes = yield* Effect.promise(() => Promise.resolve(slowPromise))
      Assert.strictEquals(slowRes.value.status, "ok")
      Assert.strictEquals(slowFrame.stats().rafCalls, 1)

      // 10. Stalled rAF (e.g. tab hidden mid-wait) recovers via 100ms fallback timer and cancels pending rAF
      const stalled = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        stalledRaf: true
      })
      const stalledPromise = stalled.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => stalled.flushAll())
      const stalledRes = yield* Effect.promise(() => Promise.resolve(stalledPromise))
      Assert.strictEquals(stalledRes.value.status, "ok")
      Assert.strictEquals(stalled.stats().cancelledRafs, 1)

      // 11. State changes during stability wait: detached, obscured, disabled, hidden style, and strict-mode violation
      const detached = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        onFrame: (i, s) => {
          if (i === 1) s.connected = false
        }
      })
      const detachedPromise = detached.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => detached.flushAll())
      Assert.strictEquals((yield* Effect.promise(() => Promise.resolve(detachedPromise))).value.status, "none")
      Assert.strictEquals(detached.stats().rafCalls, 1)

      const obscuredAfterMove = createHarness({
        rects: [
          { left: 200, top: 20, width: 40, height: 20 },
          { left: 50, top: 20, width: 40, height: 20 },
          { left: 50, top: 20, width: 40, height: 20 }
        ],
        onFrame: (i, s) => {
          if (i >= 2) s.obscured = true
        }
      })
      const obsPromise = obscuredAfterMove.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => obscuredAfterMove.flushAll())
      Assert.strictEquals((yield* Effect.promise(() => Promise.resolve(obsPromise))).value.status, "obscured")

      const disabledAfterMove = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        onFrame: (i, s) => {
          if (i === 1) s.disabled = true
        }
      })
      const disPromise = disabledAfterMove.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => disabledAfterMove.flushAll())
      Assert.strictEquals((yield* Effect.promise(() => Promise.resolve(disPromise))).value.status, "disabled")

      const hiddenStyleAfterWait = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        onFrame: (i, s) => {
          if (i === 1) s.visibility = "hidden"
        }
      })
      const hiddenStylePromise = hiddenStyleAfterWait.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => hiddenStyleAfterWait.flushAll())
      Assert.strictEquals(
        (yield* Effect.promise(() => Promise.resolve(hiddenStylePromise))).value.status,
        "not-visible"
      )
      Assert.strictEquals(hiddenStyleAfterWait.stats().rafCalls, 1)

      const multiAfterMove = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        onFrame: (i, s) => {
          if (i === 1) s.matchCount = 2
        }
      })
      const multiPromise = multiAfterMove.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => multiAfterMove.flushAll())
      const multiRes = yield* Effect.promise(() => Promise.resolve(multiPromise))
      Assert.strictEquals(multiRes.value.status, "multiple")
      Assert.strictEquals(multiRes.value.count, 2)

      // 12. Static visible element settles in 1 rAF without redundant getBoundingClientRect or viewportOffset calls
      const staticEl = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }]
      })
      const staticPromise = staticEl.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      yield* Effect.promise(() => staticEl.flushAll())
      const staticRes = yield* Effect.promise(() => Promise.resolve(staticPromise))
      Assert.strictEquals(staticRes.value.status, "ok")
      Assert.equals(staticRes.value.point, { x: 30, y: 30 })
      Assert.strictEquals(staticEl.stats().rafCalls, 1)
      // 1 pre-wait isVisible + 1 sync baseline measureBox + 1 Frame 1 measureBox (0 after stability resolves)
      Assert.strictEquals(staticEl.stats().rectCalls, 3)

      const staticInFrame = createHarness({
        rects: [{ left: 10, top: 10, width: 20, height: 20 }],
        frameRects: [{ left: 100, top: 40, width: 200, height: 100 }]
      })
      const staticFramePromise = staticInFrame.invoke(
        { _tag: "InFrame", frameChain: [{ _tag: "Css", selector: "iframe" }], inner: { _tag: "Css", selector: "#b" } },
        false,
        true,
        null,
        true
      )
      yield* Effect.promise(() => staticInFrame.flushAll())
      const staticFrameRes = yield* Effect.promise(() => Promise.resolve(staticFramePromise))
      Assert.strictEquals(staticFrameRes.value.status, "ok")
      Assert.equals(staticFrameRes.value.point, { x: 120, y: 60 })
      Assert.strictEquals(staticInFrame.stats().rafCalls, 1)
      Assert.strictEquals(staticInFrame.stats().rectCalls, 3)
      // 1 sync baseline viewportOffset + 1 Frame 1 viewportOffset (0 redundant viewportOffset after stability resolves)
      Assert.strictEquals(staticInFrame.stats().frameRectCalls, 2)

      // 13. scrollIntoView changing scroll position re-checks visibility before scheduling a frame
      const hiddenOnScroll = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        onScrollIntoView: (win, s) => {
          win.scrollY = 200
          s.visibility = "hidden"
        }
      })
      const hiddenScrollPromise = hiddenOnScroll.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      Assert.strictEquals(hiddenOnScroll.stats().rafCalls, 0)
      yield* Effect.promise(() => hiddenOnScroll.flushAll())
      const hiddenScrollRes = yield* Effect.promise(() => Promise.resolve(hiddenScrollPromise))
      Assert.strictEquals(hiddenScrollRes.value.status, "not-visible")
      Assert.strictEquals(hiddenOnScroll.stats().rafCalls, 0)

      // 14. Synchronous zero-size box on waitForStable entry returns "not-visible" immediately without scheduling a frame
      const collapsedOnWait = createHarness({
        rects: [{ left: 10, top: 20, width: 40, height: 20 }],
        onScrollIntoView: (_win, s) => {
          s.collapsed = true
        }
      })
      const collapsedPromise = collapsedOnWait.invoke({ _tag: "Css", selector: "#b" }, false, true, null, true)
      Assert.strictEquals(collapsedOnWait.stats().rafCalls, 0)
      // 1 pre-wait isVisible + 1 synchronous measureBox() in waitForStable
      Assert.strictEquals(collapsedOnWait.stats().rectCalls, 2)
      yield* Effect.promise(() => collapsedOnWait.flushAll())
      const collapsedRes = yield* Effect.promise(() => Promise.resolve(collapsedPromise))
      Assert.strictEquals(collapsedRes.value.status, "not-visible")
      Assert.strictEquals(collapsedOnWait.stats().rafCalls, 0)
    })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),

  Spec.test("resolves innermost Text matches across display:contents, visibility:hidden, zero-box, and slotted wrappers", () =>
    Effect.gen(function*() {
      let fullDecl: string | undefined = undefined
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (fullDecl === undefined && getLocatorOp(cmd.params) === "count" && !decl.includes("miss: true")) {
            fullDecl = decl
          }
          return okNum(0)
        }
        return undefined
      })
      yield* Effect.flatMap(Page.Page, (page) => page.count(Locator.css("#seed"))).pipe(
        Effect.provide(Page.layerIsolated()),
        Effect.provide(mock.layer)
      )
      Assert.defined(fullDecl)
      const fakeGlobal: Record<symbol, any> = {}
      const initFn = new Function("document", "globalThis", `return (${fullDecl})`)(
        { querySelectorAll: () => [] },
        fakeGlobal
      ) as (op: string, spec: unknown, args: ReadonlyArray<unknown>) => unknown
      initFn("count", { _tag: "Css", selector: "x" }, [])
      const helperSym = Object.getOwnPropertySymbols(fakeGlobal)[0]
      const helper = helperSym !== undefined ? fakeGlobal[helperSym] : undefined
      Assert.defined(helper)

      type FakeNode = {
        nodeType: number
        tagName: string
        id: string
        isConnected: boolean
        textContent: string
        innerText: string
        children: Array<FakeNode>
        firstElementChild: FakeNode | null
        nextElementSibling: FakeNode | null
        parentNode: FakeNode | { nodeType: number; host: FakeNode; children: Array<FakeNode> } | null
        assignedSlot: FakeNode | null
        shadowRoot?: {
          nodeType: number
          host: FakeNode
          children: Array<FakeNode>
          querySelectorAll: (sel: string) => Array<FakeNode>
        }
        ownerDocument?: any
        _style: { readonly display: string; readonly visibility: string }
        _rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }
        getAttribute: (name: string) => string | null
        hasAttribute: (name: string) => boolean
        getBoundingClientRect: () => {
          readonly left: number
          readonly top: number
          readonly width: number
          readonly height: number
        }
        closest: () => null
        matches: (sel: string) => boolean
        getRootNode: () => any
        querySelectorAll: (sel: string) => Array<FakeNode>
      }

      const collectDescendants = (root: { children?: Array<FakeNode> }, sel: string): Array<FakeNode> => {
        const out: Array<FakeNode> = []
        const walk = (kids: Array<FakeNode> | undefined) => {
          if (!kids) return
          for (const kid of kids) {
            if (sel === "*" || kid.matches(sel)) out.push(kid)
            walk(kid.children)
          }
        }
        walk(root.children)
        return out
      }

      const makeEl = (
        tag: string,
        opts: {
          readonly id?: string
          readonly text?: string
          readonly innerText?: string
          readonly display?: string
          readonly visibility?: string
          readonly hasBox?: boolean
          readonly children?: Array<FakeNode>
          readonly shadowChildren?: Array<FakeNode>
        } = {}
      ): FakeNode => {
        const display = opts.display ?? "block"
        const visibility = opts.visibility ?? "visible"
        const hasBox = opts.hasBox ?? (display !== "none" && display !== "contents")
        const id = opts.id ?? ""
        const el: FakeNode = {
          nodeType: 1,
          tagName: tag.toUpperCase(),
          id,
          isConnected: true,
          textContent: opts.text ?? "",
          innerText: opts.innerText ?? opts.text ?? "",
          children: opts.children ?? [],
          firstElementChild: (opts.children ?? [])[0] ?? null,
          nextElementSibling: null,
          parentNode: null,
          assignedSlot: null,
          _style: { display, visibility },
          _rect: hasBox
            ? { left: 0, top: 0, width: 100, height: 20 }
            : { left: 0, top: 0, width: 0, height: 0 },
          getAttribute: (name: string) => (name === "id" && id !== "" ? id : null),
          hasAttribute: (name: string) => name === "id" && id !== "",
          getBoundingClientRect: () => el._rect,
          closest: () => null,
          matches: (sel: string) =>
            sel === "*" || (id !== "" && sel === `#${id}`) || sel.toLowerCase() === tag.toLowerCase(),
          getRootNode: () => el.ownerDocument,
          querySelectorAll: (sel: string) => collectDescendants(el, sel)
        }
        for (let i = 0; i < el.children.length; i++) {
          el.children[i].parentNode = el
          el.children[i].nextElementSibling = el.children[i + 1] ?? null
        }
        if (opts.shadowChildren !== undefined) {
          const shadowChildren = opts.shadowChildren
          const sr = {
            nodeType: 11,
            host: el,
            children: shadowChildren,
            querySelectorAll: (sel: string) => collectDescendants({ children: shadowChildren }, sel)
          }
          for (let i = 0; i < shadowChildren.length; i++) {
            shadowChildren[i].parentNode = sr
            shadowChildren[i].nextElementSibling = shadowChildren[i + 1] ?? null
          }
          el.shadowRoot = sr
        }
        return el
      }

      // 1. Single display:contents wrapper (<div id="outer"><div style="display:contents"><p>Hello</p></div></div>)
      const dcLeaf = makeEl("p", { id: "dc-p", text: "Hello" })
      const dcWrap = makeEl("div", { id: "dc-wrap", text: "Hello", display: "contents", children: [dcLeaf] })
      const dcOuter = makeEl("div", { id: "dc-outer", text: "Hello", children: [dcWrap] })

      // 2. Nested display:contents wrappers
      const nestedLeaf = makeEl("p", { id: "nested-p", text: "Nested" })
      const nestedInner = makeEl("div", {
        id: "nested-dc2",
        text: "Nested",
        display: "contents",
        children: [nestedLeaf]
      })
      const nestedOuterDc = makeEl("div", {
        id: "nested-dc1",
        text: "Nested",
        display: "contents",
        children: [nestedInner]
      })
      const nestedOuter = makeEl("div", { id: "nested-outer", text: "Nested", children: [nestedOuterDc] })

      // 3. display:contents directly holding text with no child element -> resolves to visible parent
      const directDc = makeEl("div", { id: "direct-dc", text: "DirectText", display: "contents" })
      const directOuter = makeEl("div", { id: "direct-outer", text: "DirectText", children: [directDc] })

      // 4. visibility:hidden wrapper with visibility:visible child
      const visChild = makeEl("p", { id: "vis-child", text: "Revealed", visibility: "visible" })
      const hiddenWrap = makeEl("div", {
        id: "vis-hidden-wrap",
        text: "Revealed",
        visibility: "hidden",
        children: [visChild]
      })
      const visOuter = makeEl("div", { id: "vis-outer", text: "Revealed", children: [hiddenWrap] })

      // 5. 0x0 wrapper with visible overflowing/positioned child
      const zeroBoxChild = makeEl("p", { id: "zero-child", text: "Overflowing" })
      const zeroBoxWrap = makeEl("div", {
        id: "zero-wrap",
        text: "Overflowing",
        hasBox: false,
        children: [zeroBoxChild]
      })
      const zeroBoxOuter = makeEl("div", { id: "zero-outer", text: "Overflowing", children: [zeroBoxWrap] })

      // 6. Hidden subtree with display:contents returning empty innerText (as Chromium does under display:none)
      const hiddenDcLeaf = makeEl("p", { id: "hid-dc-p", text: "HiddenDC", hasBox: false })
      const hiddenDcWrap = makeEl("div", {
        id: "hid-dc-wrap",
        text: "HiddenDC",
        innerText: "",
        display: "contents",
        children: [hiddenDcLeaf]
      })
      const hiddenDcOuter = makeEl("div", {
        id: "hid-dc-outer",
        text: "HiddenDC",
        display: "none",
        children: [hiddenDcWrap]
      })

      // 7. Shadow DOM with display:contents wrapper inside shadow root
      const shadowDcLeaf = makeEl("p", { id: "shadow-dc-p", text: "ShadowDC" })
      const shadowDcWrap = makeEl("div", {
        id: "shadow-dc-wrap",
        text: "ShadowDC",
        display: "contents",
        children: [shadowDcLeaf]
      })
      const shadowDcHost = makeEl("div", { id: "shadow-dc-host", text: "ShadowDC", shadowChildren: [shadowDcWrap] })

      // 8. Slotted light-DOM element inside a <slot> (display:contents by default)
      const slotEl = makeEl("slot", { id: "slot-el", text: "SlottedText", display: "contents" })
      const slotShadowWrap = makeEl("div", { id: "slot-shadow-wrap", text: "SlottedText", children: [slotEl] })
      const slottedLeaf = makeEl("p", { id: "slotted-p", text: "SlottedText" })
      slottedLeaf.assignedSlot = slotEl
      const slotHost = makeEl("div", {
        id: "slot-host",
        text: "SlottedText",
        children: [slottedLeaf],
        shadowChildren: [slotShadowWrap]
      })

      // 9. Multiple visible siblings inside a display:contents wrapper
      const sibA = makeEl("p", { id: "sib-a", text: "Repeated" })
      const sibB = makeEl("p", { id: "sib-b", text: "Repeated" })
      const sibDc = makeEl("div", {
        id: "sib-dc",
        text: "Repeated Repeated",
        display: "contents",
        children: [sibA, sibB]
      })
      const sibOuter = makeEl("div", { id: "sib-outer", text: "Repeated Repeated", children: [sibDc] })

      // 10. Visible parent with nested hidden descendant having the same text
      const deepHidLeaf = makeEl("span", { id: "deep-hid-leaf", text: "DupText", hasBox: false })
      const deepHidWrap = makeEl("div", {
        id: "deep-hid-wrap",
        text: "DupText",
        display: "none",
        children: [deepHidLeaf]
      })
      const deepVisParent = makeEl("div", { id: "deep-vis-parent", text: "DupText", children: [deepHidWrap] })

      const bodyEl = makeEl("body", {
        text: "Hello Nested DirectText Revealed Overflowing ShadowDC SlottedText Repeated DupText",
        children: [
          dcOuter,
          nestedOuter,
          directOuter,
          visOuter,
          zeroBoxOuter,
          hiddenDcOuter,
          shadowDcHost,
          slotHost,
          sibOuter,
          deepVisParent
        ]
      })
      const htmlEl = makeEl("html", { text: bodyEl.textContent, children: [bodyEl] })
      const rootDoc: any = {
        nodeType: 9,
        defaultView: { getComputedStyle: (el: FakeNode) => el._style },
        documentElement: htmlEl,
        getElementsByTagName: () => [],
        querySelectorAll: (sel: string) => {
          const all: Array<FakeNode> = []
          if (sel === "*" || htmlEl.matches(sel)) all.push(htmlEl)
          all.push(...collectDescendants(htmlEl, sel))
          return all
        }
      }
      htmlEl.parentNode = rootDoc

      const assignDoc = (node: FakeNode) => {
        node.ownerDocument = rootDoc
        for (const kid of node.children) assignDoc(kid)
        if (node.shadowRoot) {
          for (const sk of node.shadowRoot.children) assignDoc(sk)
        }
      }
      assignDoc(htmlEl)

      const resolveText = (value: string, exact?: boolean) =>
        helper.resolve(rootDoc, { _tag: "Text", matcher: { kind: "string", value, exact } })

      const sameNodes = { equivalence: Equivalence.Array(Equivalence.strictEqual<unknown>()) }
      Assert.equals(resolveText("Hello"), [dcLeaf], sameNodes)
      Assert.equals(resolveText("Hello", true), [dcLeaf], sameNodes)
      Assert.equals(resolveText("Nested"), [nestedLeaf], sameNodes)
      Assert.equals(resolveText("DirectText"), [directOuter], sameNodes)
      Assert.equals(resolveText("Revealed"), [visChild], sameNodes)
      Assert.equals(resolveText("Overflowing"), [zeroBoxChild], sameNodes)
      Assert.equals(resolveText("HiddenDC"), [hiddenDcLeaf], sameNodes)
      Assert.equals(resolveText("ShadowDC"), [shadowDcLeaf], sameNodes)
      Assert.equals(resolveText("SlottedText"), [slottedLeaf], sameNodes)
      Assert.equals(resolveText("Repeated"), [sibA, sibB], sameNodes)
      Assert.equals(resolveText("DupText"), [deepVisParent], sameNodes)

      // Scoped Chain under #dc-outer also resolves only the inner <p>
      Assert.equals(
        helper.resolve(rootDoc, {
          _tag: "Chain",
          parent: { _tag: "Css", selector: "#dc-outer" },
          child: { _tag: "Text", matcher: { kind: "string", value: "Hello" } }
        }),
        [dcLeaf],
        sameNodes
      )
    })),

  Spec.test(
    "surfaces actionability diagnostics on TimeoutError for missing, hidden, disabled, readonly, missing-option, unstable, and obscured elements",
    () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.callFunctionOn") {
            const op = getLocatorOp(cmd.params)
            const spec = getLocatorSpec(cmd.params) as { selector?: string } | undefined
            if (op === "actionPoint") {
              if (spec?.selector === "#missing-btn") {
                return okObj({ status: "none" })
              }
              if (spec?.selector === "#hidden-btn") {
                return okObj({ status: "not-visible", preview: "<button id=\"hidden-btn\" hidden>Submit</button>" })
              }
              if (spec?.selector === "#disabled-btn") {
                return okObj({ status: "disabled", preview: "<button id=\"disabled-btn\" disabled>Save</button>" })
              }
              if (spec?.selector === "#obscured-btn") {
                return okObj({
                  status: "obscured",
                  preview: "<button id=\"obscured-btn\">Pay now</button>",
                  blocker: "<div class=\"modal-backdrop\">Loading...</div>"
                })
              }
              if (spec?.selector === "#offscreen-btn") {
                return okObj({
                  status: "obscured",
                  preview: "<button id=\"offscreen-btn\">Offscreen</button>"
                })
              }
              if (spec?.selector === "#moving-btn") {
                return okObj({
                  status: "unstable",
                  preview: "<button id=\"moving-btn\">Moving</button>"
                })
              }
              if (spec?.selector === "#disabled-checkbox") {
                return okObj({
                  status: "disabled",
                  preview: "<input id=\"disabled-checkbox\" type=\"checkbox\" disabled>"
                })
              }
            }
            if (op === "isChecked" && spec?.selector === "#disabled-checkbox") {
              return okObj({ status: "ok", value: false })
            }
            if (op === "focus" && spec?.selector === "#missing-btn") {
              return okObj({ status: "none" })
            }
            if (op === "fill") {
              if (spec?.selector === "#readonly-input") {
                return okObj({
                  status: "readonly",
                  preview: "<input id=\"readonly-input\" type=\"text\" readonly>"
                })
              }
              if (spec?.selector === "#disabled-input") {
                return okObj({
                  status: "disabled",
                  preview: "<input id=\"disabled-input\" type=\"text\" disabled>"
                })
              }
            }
            if (op === "selectOption") {
              if (spec?.selector === "#country-select") {
                return okObj({
                  status: "option-not-found",
                  preview: "<select id=\"country-select\"></select>"
                })
              }
            }
            if (op === "waitFor") {
              if (spec?.selector === "#hidden-banner") {
                return okObj({
                  count: 1,
                  visible: false,
                  preview: "<div id=\"hidden-banner\" hidden>Promo</div>"
                })
              }
              if (spec?.selector === "#missing-banner") {
                return okObj({ count: 0, visible: false })
              }
              if (spec?.selector === ".toast-one-visible") {
                return okObj({
                  count: 3,
                  visible: true,
                  visibleCount: 1,
                  preview: "<div class=\"toast-one-visible\">Active</div>"
                })
              }
              if (spec?.selector === ".toast-two-visible") {
                return okObj({
                  count: 3,
                  visible: true,
                  visibleCount: 2
                })
              }
            }
            if (op === "textContent") {
              return okObj({ status: "none" })
            }
          }
          return undefined
        })

        const runTimedOut = Effect.fnUntraced(function*<A>(effect: Effect.Effect<A, BrowserError.BrowserError>) {
          const fiber = yield* effect.pipe(
            Browser.withDefaultTimeout("120 millis"),
            expectBrowserReason("TimeoutError"),
            Effect.forkChild
          )
          yield* TestClock.adjust("150 millis")
          return yield* Fiber.join(fiber)
        })

        yield* Effect.gen(function*() {
          const page = yield* Page.Page

          // Missing element on click
          const missingErr = yield* runTimedOut(page.click(Locator.css("#missing-btn")))
          Assert.strictEquals(missingErr.operation, "click")
          Assert.strictEquals(missingErr.selector, "#missing-btn")
          Assert.includes(missingErr.message, "no matching element found")

          // Hidden element on click
          const hiddenErr = yield* runTimedOut(page.click(Locator.css("#hidden-btn")))
          Assert.includes(hiddenErr.message, "<button id=\"hidden-btn\" hidden>Submit</button>")
          Assert.includes(hiddenErr.message, "is not visible")

          // Disabled element on click with Locator.describe
          const disabledErr = yield* runTimedOut(
            page.click(Locator.css("#disabled-btn").pipe(Locator.describe("Save button")))
          )
          Assert.includes(disabledErr.message, "Save button")
          Assert.includes(disabledErr.message, "#disabled-btn")
          Assert.includes(disabledErr.message, "<button id=\"disabled-btn\" disabled>Save</button>")
          Assert.includes(disabledErr.message, "is disabled")

          // Obscured element with intercepting blocker preview
          const obscuredErr = yield* runTimedOut(page.click(Locator.css("#obscured-btn")))
          Assert.includes(obscuredErr.message, "<button id=\"obscured-btn\">Pay now</button>")
          Assert.includes(obscuredErr.message, "is obscured by <div class=\"modal-backdrop\">Loading...</div>")

          // Obscured element outside viewport (null hit)
          const offscreenErr = yield* runTimedOut(page.click(Locator.css("#offscreen-btn")))
          Assert.includes(offscreenErr.message, "<button id=\"offscreen-btn\">Offscreen</button>")
          Assert.includes(offscreenErr.message, "is obscured or outside the viewport")

          // Unstable element on click
          const unstableErr = yield* runTimedOut(page.click(Locator.css("#moving-btn")))
          Assert.includes(unstableErr.message, "<button id=\"moving-btn\">Moving</button>")
          Assert.includes(unstableErr.message, "is not stable")

          // Readonly input on fill & disabled input on clear
          const readonlyErr = yield* runTimedOut(page.fill(Locator.css("#readonly-input"), "hello"))
          Assert.includes(readonlyErr.message, "<input id=\"readonly-input\" type=\"text\" readonly>")
          Assert.includes(readonlyErr.message, "is readonly")

          const disabledFillErr = yield* runTimedOut(page.clear(Locator.css("#disabled-input")))
          Assert.includes(disabledFillErr.message, "<input id=\"disabled-input\" type=\"text\" disabled>")
          Assert.includes(disabledFillErr.message, "is disabled")

          // Missing option on selectOption
          const missingOptErr = yield* runTimedOut(page.selectOption(Locator.css("#country-select"), "jp"))
          Assert.includes(missingOptErr.message, "<select id=\"country-select\"></select>")
          Assert.includes(missingOptErr.message, "does not have a matching option")

          // waitFor visible when element is attached but hidden vs missing
          const waitHiddenErr = yield* runTimedOut(page.waitFor(Locator.css("#hidden-banner"), "visible"))
          Assert.includes(waitHiddenErr.message, "<div id=\"hidden-banner\" hidden>Promo</div>")
          Assert.includes(waitHiddenErr.message, "is not visible")

          const waitMissingErr = yield* runTimedOut(page.waitFor(Locator.css("#missing-banner"), "visible"))
          Assert.includes(waitMissingErr.message, "no matching element found")

          // waitFor hidden reports accurate visible count when only a subset of matches are visible
          const waitOneVisibleErr = yield* runTimedOut(page.waitFor(Locator.css(".toast-one-visible"), "hidden"))
          Assert.includes(
            waitOneVisibleErr.message,
            "element <div class=\"toast-one-visible\">Active</div> is still visible"
          )
          Assert.notIncludes(waitOneVisibleErr.message, "3 matching elements")

          const waitTwoVisibleErr = yield* runTimedOut(page.waitFor(Locator.css(".toast-two-visible"), "hidden"))
          Assert.includes(waitTwoVisibleErr.message, "2 matching elements are still visible")

          // Composite operations propagate diagnostics across untimed steps
          const checkDisabledErr = yield* runTimedOut(page.check(Locator.css("#disabled-checkbox")))
          Assert.strictEquals(checkDisabledErr.operation, "check")
          Assert.includes(checkDisabledErr.message, "<input id=\"disabled-checkbox\" type=\"checkbox\" disabled>")
          Assert.includes(checkDisabledErr.message, "is disabled")

          const pressMissingErr = yield* runTimedOut(page.press(Locator.css("#missing-btn"), "Enter"))
          Assert.strictEquals(pressMissingErr.operation, "press")
          Assert.includes(pressMissingErr.message, "no matching element found")

          // Strict read timeout preserves missing diagnostic
          const readMissingErr = yield* runTimedOut(page.textContent(Locator.css("#missing-text")))
          Assert.includes(readMissingErr.message, "no matching element found")

          // Concurrent timed operations keep diagnostics isolated per fiber
          const fiberA = yield* page.click(Locator.css("#hidden-btn")).pipe(
            Browser.withDefaultTimeout("120 millis"),
            expectBrowserReason("TimeoutError"),
            Effect.forkChild
          )
          const fiberB = yield* page.click(Locator.css("#disabled-btn")).pipe(
            Browser.withDefaultTimeout("120 millis"),
            expectBrowserReason("TimeoutError"),
            Effect.forkChild
          )
          yield* TestClock.adjust("150 millis")
          const [errA, errB] = yield* Effect.all([Fiber.join(fiberA), Fiber.join(fiberB)])
          Assert.includes(errA.message, "is not visible")
          Assert.notIncludes(errA.message, "is disabled")
          Assert.includes(errB.message, "is disabled")
          Assert.notIncludes(errB.message, "is not visible")
        }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
      })
  ).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("attaches bounded element previews to StrictModeError with and without Locator.describe", () =>
    Effect.gen(function*() {
      const sevenMatches = [
        "<button id=\"b1\">One</button>",
        "<button id=\"b2\">Two</button>",
        "<button id=\"b3\">Three</button>",
        "<button id=\"b4\">Four</button>",
        "<button id=\"b5\">Five</button>",
        "<button id=\"b6\">Six</button>",
        "<button id=\"b7\">Seven</button>"
      ]

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const op = getLocatorOp(cmd.params)
          const spec = getLocatorSpec(cmd.params) as { selector?: string } | undefined
          if (op === "actionPoint" && spec?.selector === "button.dup") {
            return okObj({
              status: "multiple",
              count: 2,
              matches: ["<button id=\"save\">Save</button>", "<button id=\"save-draft\">Save draft</button>"]
            })
          }
          if (op === "waitFor" && spec?.selector === "button.many") {
            return okObj({
              count: 7,
              visible: true,
              matches: sevenMatches
            })
          }
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("__h.strictEval(") && spec?.selector === "button.handle-dup") {
            return okObj({
              status: "multiple",
              count: 2,
              matches: ["<button id=\"h1\">First</button>", "<button id=\"h2\">Second</button>"]
            })
          }
          if (decl.includes("__h.resolveSingle(spec") && spec?.selector === "button.handle-dup") {
            return {
              result: {
                result: {
                  type: "string",
                  value: JSON.stringify({
                    __kurogo_resolve_handle__: "multiple",
                    count: 2,
                    matches: ["<button id=\"h1\">First</button>", "<button id=\"h2\">Second</button>"]
                  })
                }
              }
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // Without Locator.describe
        const err1 = yield* page.click(Locator.css("button.dup")).pipe(expectBrowserReason("StrictModeError"))
        Assert.strictEquals(err1.count, 2)
        Assert.equals(err1.matches, [
          "<button id=\"save\">Save</button>",
          "<button id=\"save-draft\">Save draft</button>"
        ])
        Assert.includes(err1.message, "Strict mode violation: locator \"button.dup\" resolved to 2 elements:")
        Assert.includes(err1.message, "1) <button id=\"save\">Save</button>")
        Assert.includes(err1.message, "2) <button id=\"save-draft\">Save draft</button>")

        // With Locator.describe and >5 matches (bounded to 5 + "... and 2 more")
        const described = Locator.css("button.many").pipe(Locator.describe("Action buttons"))
        const err2 = yield* page.waitFor(described).pipe(expectBrowserReason("StrictModeError"))
        Assert.strictEquals(err2.count, 7)
        Assert.strictEquals(err2.matches?.length, 5)
        Assert.includes(err2.message, "Action buttons")
        Assert.includes(err2.message, "(button.many)")
        Assert.includes(err2.message, "1) <button id=\"b1\">One</button>")
        Assert.includes(err2.message, "5) <button id=\"b5\">Five</button>")
        Assert.notIncludes(err2.message, "<button id=\"b6\">")
        Assert.includes(err2.message, "... and 2 more")

        // Direct StrictModeError with both description and matches renders both
        const directStrict = new BrowserError.StrictModeError({
          selector: "button",
          count: 3,
          description: "Custom strict description",
          matches: ["<button>A</button>", "<button>B</button>"]
        })
        Assert.strictEquals(
          directStrict.message,
          "Custom strict description:\n  1) <button>A</button>\n  2) <button>B</button>\n  ... and 1 more"
        )

        // Single-shot evaluateElement and withStrictHandle (setInputFiles) both collect previews when count > 1
        const err3 = yield* page.evaluate(Locator.css("button.handle-dup"), (el) => el.tagName).pipe(
          expectBrowserReason("StrictModeError")
        )
        Assert.strictEquals(err3.count, 2)
        Assert.equals(err3.matches, [
          "<button id=\"h1\">First</button>",
          "<button id=\"h2\">Second</button>"
        ])
        Assert.includes(err3.message, "1) <button id=\"h1\">First</button>")

        const err4 = yield* page.setInputFiles(Locator.css("button.handle-dup"), "/tmp/a.txt").pipe(
          expectBrowserReason("StrictModeError")
        )
        Assert.strictEquals(err4.count, 2)
        Assert.equals(err4.matches, [
          "<button id=\"h1\">First</button>",
          "<button id=\"h2\">Second</button>"
        ])
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),

  Spec.test(
    "browser-script formatElementPreview, checkHitTarget, and waitForOp handle edge cases and happy-path cost",
    () =>
      Effect.gen(function*() {
        let capturedHelperDecl = ""
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.callFunctionOn") {
            if (capturedHelperDecl === "") {
              capturedHelperDecl = String(cmd.params?.functionDeclaration ?? "")
            }
            return okNum(0)
          }
          return undefined
        })
        yield* Effect.flatMap(Page.Page, (page) => page.count(Locator.css(".seed"))).pipe(
          Effect.provide(Page.layerIsolated()),
          Effect.provide(mock.layer)
        )

        const helperKey = Symbol.for("__kurogo_locator_v4")
        const mockWindow = {
          getComputedStyle: () => ({ visibility: "visible", display: "block" })
        }
        const makeBox = () => ({ left: 10, top: 10, width: 100, height: 30 })

        const targetBtn: any = {
          tagName: "BUTTON",
          isConnected: true,
          textContent: "  Submit   order  ",
          ownerDocument: null,
          getBoundingClientRect: makeBox,
          getAttribute: (name: string) =>
            name === "id" ? "submit-btn" : name === "data-testid" ? "checkout-submit" : null,
          hasAttribute: () => false,
          contains: (other: unknown) => other === targetBtn
        }

        let happyPreviewReads = 0
        const happyVisibleBtn: any = {
          tagName: "BUTTON",
          isConnected: true,
          ownerDocument: null,
          getBoundingClientRect: makeBox,
          get textContent() {
            happyPreviewReads++
            return "Ready"
          },
          getAttribute: () => {
            happyPreviewReads++
            return null
          },
          hasAttribute: () => {
            happyPreviewReads++
            return false
          }
        }

        const shadowInnerOverlay: any = {
          tagName: "DIV",
          isConnected: true,
          textContent: "Please wait",
          getAttribute: (name: string) => name === "class" ? "spinner-overlay" : null,
          hasAttribute: () => false
        }
        const shadowHost: any = {
          tagName: "MY-MODAL",
          isConnected: true,
          textContent: "",
          getAttribute: (name: string) => name === "id" ? "modal-host" : null,
          hasAttribute: () => false,
          shadowRoot: {
            elementFromPoint: () => shadowInnerOverlay
          }
        }

        let hitMode: "shadow" | "null" = "shadow"
        const iframeA: any = {
          tagName: "IFRAME",
          contentDocument: null,
          getAttribute: (name: string) => name === "id" ? "frame-a" : null,
          hasAttribute: () => false
        }
        const iframeB: any = {
          tagName: "IFRAME",
          contentDocument: null,
          getAttribute: (name: string) => name === "id" ? "frame-b" : null,
          hasAttribute: () => false
        }

        const mockDoc: any = {
          nodeType: 9,
          defaultView: mockWindow,
          elementFromPoint: () => hitMode === "shadow" ? shadowHost : null,
          querySelectorAll: (sel: string) => {
            if (sel === "#submit-btn") return [targetBtn]
            if (sel === "#happy-btn") return [happyVisibleBtn]
            if (sel === "iframe") return [iframeA, iframeB]
            return []
          }
        }
        targetBtn.ownerDocument = mockDoc
        happyVisibleBtn.ownerDocument = mockDoc

        const realmGlobal: Record<PropertyKey, any> = {}
        const callOpInDoc = new Function("document", "globalThis", `return (${capturedHelperDecl})`)(
          mockDoc,
          realmGlobal
        ) as (
          op: string,
          spec: unknown,
          args: ReadonlyArray<unknown>
        ) => any

        // waitForOp happy path does not format element previews
        const readyRes = callOpInDoc("waitFor", { _tag: "Css", selector: "#happy-btn" }, ["visible"])
        Assert.strictEquals(readyRes.ok, true)
        Assert.strictEquals(readyRes.value.count, 1)
        Assert.strictEquals(readyRes.value.visible, true)
        Assert.strictEquals(happyPreviewReads, 0)

        // Trigger helper install via actionPoint with shadow DOM blocker
        hitMode = "shadow"
        const obscuredRes = yield* Effect.promise(() =>
          Promise.resolve(
            callOpInDoc("actionPoint", { _tag: "Css", selector: "#submit-btn" }, [
              false,
              true,
              null,
              true
            ])
          )
        )
        Assert.strictEquals(obscuredRes.ok, true)
        Assert.strictEquals(obscuredRes.value.status, "obscured")
        Assert.strictEquals(
          obscuredRes.value.preview,
          "<button id=\"submit-btn\" data-testid=\"checkout-submit\">Submit order</button>"
        )
        Assert.strictEquals(obscuredRes.value.blocker, "<div class=\"spinner-overlay\">Please wait</div>")

        // Null hit (outside viewport) returns obscured without throwing and without blocker
        hitMode = "null"
        const nullHitRes = yield* Effect.promise(() =>
          Promise.resolve(
            callOpInDoc("actionPoint", { _tag: "Css", selector: "#submit-btn" }, [
              false,
              true,
              null,
              true
            ])
          )
        )
        Assert.strictEquals(nullHitRes.value.status, "obscured")
        Assert.strictEquals(nullHitRes.value.blocker, undefined)

        // InFrame strict mode includes matched iframe previews in envelope
        const inFrameRes = callOpInDoc(
          "count",
          {
            _tag: "InFrame",
            frameChain: [{ _tag: "Css", selector: "iframe" }],
            inner: { _tag: "Css", selector: "button" }
          },
          []
        )
        Assert.strictEquals(inFrameRes.ok, false)
        Assert.strictEquals(inFrameRes.strictModeCount, 2)
        Assert.equals(inFrameRes.strictModeMatches, [
          "<iframe id=\"frame-a\"></iframe>",
          "<iframe id=\"frame-b\"></iframe>"
        ])

        // Direct formatElementPreview edge cases: null, missing getAttribute, detached, and >160 char truncation
        const helper = realmGlobal[helperKey]
        Assert.strictEquals(helper.formatElementPreview(null), "")
        Assert.strictEquals(helper.formatElementPreview({ tagName: "SPAN", textContent: "ok" }), "<span>ok</span>")
        const detached = {
          tagName: "INPUT",
          isConnected: false,
          getAttribute: (name: string) => name === "type" ? "password" : name === "value" ? "super-secret" : null,
          hasAttribute: (name: string) => name === "readonly"
        }
        const detachedPreview = helper.formatElementPreview(detached)
        Assert.strictEquals(detachedPreview, "<input type=\"password\" readonly>")
        Assert.notIncludes(detachedPreview, "super-secret")

        // Skips textContent on select, textarea, and contenteditable elements
        Assert.strictEquals(
          helper.formatElementPreview({
            tagName: "SELECT",
            textContent: "Option 1 Option 2 Option 3",
            getAttribute: (name: string) => name === "id" ? "country" : null,
            hasAttribute: () => false
          }),
          "<select id=\"country\"></select>"
        )
        Assert.strictEquals(
          helper.formatElementPreview({
            tagName: "TEXTAREA",
            textContent: "private draft",
            getAttribute: (name: string) => name === "name" ? "bio" : null,
            hasAttribute: (name: string) => name === "readonly"
          }),
          "<textarea name=\"bio\" readonly></textarea>"
        )
        Assert.strictEquals(
          helper.formatElementPreview({
            tagName: "DIV",
            isContentEditable: true,
            textContent: "secret note",
            getAttribute: (name: string) => name === "role" ? "textbox" : null,
            hasAttribute: () => false
          }),
          "<div role=\"textbox\"></div>"
        )

        // Preserves boolean state attrs and complete closing tag even with many long value attributes
        const attrHeavyPreview = helper.formatElementPreview({
          tagName: "BUTTON",
          textContent: "Save",
          getAttribute: (name: string) =>
            name === "id"
              ? "very-long-identifier-for-checkout-button"
              : name === "aria-label"
              ? "Submit checkout order with express shipping"
              : name === "href"
              ? "https://example.com/very/long/checkout/url"
              : name === "title"
              ? "Click to submit your checkout form now"
              : name === "class"
              ? "flex items-center justify-between px-4 py-2 bg-blue-600 text-white"
              : null,
          hasAttribute: (name: string) => name === "disabled"
        })
        Assert.isTrue(attrHeavyPreview.length <= 160)
        Assert.includes(attrHeavyPreview, " disabled>")
        Assert.isTrue(attrHeavyPreview.endsWith("</button>"))

        const longPreview = helper.formatElementPreview({
          tagName: "P",
          textContent: "a".repeat(300),
          getAttribute: () => null,
          hasAttribute: () => false
        })
        Assert.isTrue(longPreview.length <= 160)
        Assert.includes(longPreview, "...")
        Assert.isTrue(longPreview.endsWith("</p>"))
      })
  ),

  Spec.test(
    "waits in-page via waitUntil across all five migrated locator primitives with <= 2 callFunction RPCs on 300ms delayed insertion",
    () =>
      Effect.gen(function*() {
        class MockEvent {
          readonly type: string
          readonly init: unknown
          constructor(type: string, init?: unknown) {
            this.type = type
            this.init = init
          }
        }

        const elementsBySelector = new Map<string, Array<Record<string, any>>>()
        let activeHitTarget: Record<string, any> | null = null
        let obscuredTarget: Record<string, any> | null = null
        const blockerEl = {
          tagName: "DIV",
          textContent: "Overlay",
          getAttribute: (name: string) => name === "class" ? "modal-overlay" : null,
          hasAttribute: () => false
        }

        const mockWin: Record<string, any> = {
          scrollX: 0,
          scrollY: 0,
          Event: MockEvent,
          getComputedStyle: () => ({
            visibility: "visible",
            display: "block",
            borderLeftWidth: "0px",
            borderTopWidth: "0px",
            paddingLeft: "0px",
            paddingTop: "0px"
          })
        }
        mockWin.top = mockWin

        const mockDoc: Record<string, any> = {
          nodeType: 9,
          hidden: false,
          defaultView: mockWin,
          querySelectorAll: (sel: string) => elementsBySelector.get(sel) ?? [],
          elementFromPoint: () => (obscuredTarget !== null ? blockerEl : activeHitTarget)
        }

        const makeEl = (
          tagName: string,
          extra: Record<string, any> = {}
        ): Record<string, any> => {
          const events: Array<string> = []
          const el: Record<string, any> = {
            tagName,
            isConnected: true,
            disabled: false,
            readOnly: false,
            scrollCalls: 0,
            focusCalls: 0,
            events,
            ownerDocument: mockDoc,
            getAttribute: () => null,
            hasAttribute: () => false,
            getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 40, height: 20 }),
            scrollIntoView: () => {
              el.scrollCalls += 1
            },
            focus: () => {
              el.focusCalls += 1
            },
            dispatchEvent: (ev: MockEvent) => {
              events.push(ev.type)
              return true
            },
            ...extra
          }
          return el
        }

        const realmGlobal: Record<PropertyKey, unknown> = {}
        let callFunctionCount = 0
        let resolveHandleCount = 0
        const clickedPoints: Array<Locator.Point> = []

        const driver: InternalLocator.LocatorDriver = {
          ensureOpen: Effect.void,
          isTransientError: () => false,
          callFunction: <R>(functionDeclaration: string, args: ReadonlyArray<unknown>) =>
            Effect.promise(async () => {
              callFunctionCount += 1
              const fn = new Function(
                "document",
                "window",
                "globalThis",
                `return (${functionDeclaration})`
              )(mockDoc, mockWin, realmGlobal) as (...callArgs: ReadonlyArray<unknown>) => unknown
              return (await fn(...args)) as R
            }),
          resolveElementHandle: (functionDeclaration: string, args: ReadonlyArray<unknown>) =>
            Effect.promise(async (): Promise<InternalLocator.ResolveElementHandleResult> => {
              resolveHandleCount += 1
              const fn = new Function(
                "document",
                "window",
                "globalThis",
                `return (${functionDeclaration})`
              )(mockDoc, mockWin, realmGlobal) as (...callArgs: ReadonlyArray<unknown>) => unknown
              const resolved = await fn(...args)
              if (typeof resolved === "string") {
                return InternalLocator.decodeResolveHandleSentinel(resolved) ?? { _tag: "None" }
              }
              if (resolved === null || resolved === undefined) return { _tag: "None" }
              return {
                _tag: "Found",
                handle: {
                  evaluate: <Args extends ReadonlyArray<unknown>, R>(
                    evalFn: (element: Element, ...evalArgs: Args) => R | Promise<R>,
                    evalArgs: Args
                  ) =>
                    Effect.promise(
                      () => Promise.resolve(evalFn(resolved as Element, ...evalArgs)) as Promise<Awaited<R>>
                    ),
                  setInputFiles: () => Effect.void,
                  release: Effect.void
                }
              }
            }),
          dispatchClick: (point) =>
            Effect.sync(() => {
              clickedPoints.push(point)
            }),
          dispatchHover: () => Effect.void,
          keyboard: {
            press: () => Effect.void,
            type: () => Effect.void
          },
          captureScreenshot: () => Effect.succeed(new Uint8Array())
        }

        const ops = InternalLocator.makeFrameLocatorOps(driver)

        const scheduleInsert = (selector: string, el: Record<string, any>, delayMs: number): void => {
          setTimeout(() => {
            elementsBySelector.set(selector, [el])
          }, delayMs)
        }

        // 1. waitForStrictReadUntimed (textContent)
        callFunctionCount = 0
        scheduleInsert("#delayed-text", makeEl("SPAN", { textContent: "Loaded!" }), 300)
        const textRes = yield* ops.textContent(Locator.css("#delayed-text"))
        Assert.equals(textRes, Option.some("Loaded!"))
        Assert.lessThanOrEqualTo(callFunctionCount, 2)

        // 2. waitForActionPointUntimed (click)
        callFunctionCount = 0
        const delayedBtn = makeEl("BUTTON", { textContent: "Submit" })
        activeHitTarget = delayedBtn
        scheduleInsert("#delayed-btn", delayedBtn, 300)
        yield* ops.click(Locator.css("#delayed-btn"))
        Assert.lessThanOrEqualTo(callFunctionCount, 2)
        Assert.strictEquals(clickedPoints.length, 1)
        Assert.equals(clickedPoints[0], { x: 30, y: 30 })

        // 3. fillAction (fill)
        callFunctionCount = 0
        const delayedInput = makeEl("INPUT", { value: "" })
        scheduleInsert("#delayed-input", delayedInput, 300)
        yield* ops.fill(Locator.css("#delayed-input"), "hello")
        Assert.lessThanOrEqualTo(callFunctionCount, 2)
        Assert.strictEquals(delayedInput.value, "hello")
        Assert.equals(delayedInput.events, ["input", "change"])

        // 4. selectOption
        callFunctionCount = 0
        const optUs = { value: "us", label: "US", textContent: "US", selected: true }
        const optUk = { value: "uk", label: "UK", textContent: "UK", selected: false }
        const delayedSelect = makeEl("SELECT", { multiple: false, options: [optUs, optUk] })
        scheduleInsert("#delayed-select", delayedSelect, 300)
        const selected = yield* ops.selectOption(Locator.css("#delayed-select"), "uk")
        Assert.lessThanOrEqualTo(callFunctionCount, 2)
        Assert.equals(selected, ["uk"])
        Assert.isTrue(optUk.selected)
        Assert.isFalse(optUs.selected)
        Assert.equals(delayedSelect.events, ["input", "change"])

        // 5. evaluateElement (single-shot) and withStrictHandle (delayed handle resolution)
        callFunctionCount = 0
        resolveHandleCount = 0
        scheduleInsert("#delayed-el", makeEl("DIV", { textContent: "Ready" }), 300)
        const tag = yield* ops.evaluateElement(Locator.css("#delayed-el"), (el) => el.tagName)
        Assert.strictEquals(tag, "DIV")
        Assert.lessThanOrEqualTo(callFunctionCount, 2)
        Assert.strictEquals(resolveHandleCount, 0)

        callFunctionCount = 0
        resolveHandleCount = 0
        scheduleInsert("#delayed-handle-el", makeEl("SECTION", { textContent: "Handle" }), 300)
        const handleTag = yield* ops.withStrictHandle(
          Locator.css("#delayed-handle-el"),
          "testHandle",
          (handle) => handle.evaluate((el) => el.tagName, [])
        )
        Assert.strictEquals(handleTag, "SECTION")
        Assert.strictEquals(callFunctionCount, 0)
        Assert.lessThanOrEqualTo(resolveHandleCount, 2)

        // 6. Repeated scrollIntoView guard: obscured element scrolls at most once per slice
        callFunctionCount = 0
        const obscuredBtn = makeEl("BUTTON", { textContent: "Behind modal" })
        activeHitTarget = obscuredBtn
        elementsBySelector.set("#obscured-btn", [obscuredBtn])
        obscuredTarget = obscuredBtn
        setTimeout(() => {
          obscuredTarget = null
        }, 150)
        yield* ops.click(Locator.css("#obscured-btn"))
        Assert.lessThanOrEqualTo(callFunctionCount, 2)
        Assert.strictEquals(obscuredBtn.scrollCalls, 1)

        // 7. Immediate non-retryable errors fail without waiting for the 500ms slice
        elementsBySelector.set("#not-editable", [makeEl("DIV", { textContent: "plain" })])
        elementsBySelector.set("#dup", [makeEl("SPAN"), makeEl("SPAN")])

        callFunctionCount = 0
        const t0 = Date.now()
        yield* ops.fill(Locator.css("#not-editable"), "x").pipe(expectBrowserReason("ActionabilityError"))
        yield* ops.selectOption(Locator.css("#not-editable"), "a").pipe(expectBrowserReason("ActionabilityError"))
        yield* ops.textContent(Locator.css("#dup")).pipe(expectBrowserReason("StrictModeError"))
        Assert.strictEquals(callFunctionCount, 3)
        Assert.isTrue(Date.now() - t0 < 250)
      })
  ),

  Spec.test(
    "enforces target awaited RPC counts on ready elements and non-blocking handle release over CDP",
    () =>
      Effect.gen(function*() {
        let releaseCalls = 0
        const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
          // Hold Runtime.releaseObject for element handles indefinitely to prove callers do not await it
          if (cmd.method === "Runtime.releaseObject" && cmd.params?.objectId === "el-ready-handle") {
            releaseCalls += 1
            hold()
            return true
          }
          if (cmd.method === "DOM.setFileInputFiles") {
            reply({})
            return true
          }
          if (cmd.method === "DOM.describeNode") {
            reply({
              node: {
                nodeId: 1,
                backendNodeId: 1,
                nodeType: 1,
                nodeName: "IFRAME",
                localName: "iframe",
                frameId: "child-frame-1"
              }
            })
            return true
          }
          if (cmd.method === "Page.getFrameTree") {
            reply(
              makeCdpFrameTree(
                {
                  id: "frame-1",
                  url: "https://example.com"
                },
                [
                  {
                    frame: {
                      id: "child-frame-1",
                      parentId: "frame-1",
                      url: "https://example.com/child"
                    }
                  }
                ]
              )
            )
            return true
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const op = getLocatorOp(cmd.params)
            const spec = getLocatorSpec(cmd.params) as { readonly selector?: string } | undefined
            if (decl.includes("__h.strictEval(")) {
              reply({ result: { type: "object", value: { status: "ok", value: "DIV" } } })
              return true
            }
            if (op === "injectFilePayloads") {
              reply({ result: { type: "object", value: { status: "ok", value: { status: "ok" } } } })
              return true
            }
            if (op === "actionPoint") {
              if (spec?.selector === "#cb-checked") {
                reply({ result: { type: "object", value: { status: "already-satisfied" } } })
                return true
              }
              reply({ result: { type: "object", value: { status: "ok", point: { x: 25, y: 25 }, atTop: true } } })
              return true
            }
            if (op === "boundingBox") {
              reply({
                result: {
                  type: "object",
                  value: {
                    status: "ok",
                    value: { x: 10, y: 20, width: 100, height: 50, atTop: true, scrollX: 0, scrollY: 0 }
                  }
                }
              })
              return true
            }
            if (decl.includes("__h.resolveSingle(spec")) {
              reply({ result: { type: "object", objectId: "el-ready-handle" } })
              return true
            }
          }
        })

        yield* Effect.gen(function*() {
          const page = yield* Page.Page
          const cdp = yield* Chromium.cdpSession(page)
          mock.pushEvent(
            "Runtime.executionContextCreated",
            {
              context: {
                id: 1,
                origin: "https://example.com",
                name: "",
                auxData: { isDefault: true, frameId: page.mainFrame.id }
              }
            },
            cdp.sessionId
          )
          yield* Effect.yieldNow

          let awaitedMethods: Array<string> = []
          let tracking = false
          const origSend = cdp.send.bind(cdp) as (
            method: unknown,
            params?: unknown
          ) => Effect.Effect<unknown, unknown>
          ;(cdp as { send: unknown }).send = (method: unknown, params?: unknown) =>
            Effect.suspend(() =>
              Effect.tap(
                origSend(method, params),
                () =>
                  Effect.sync(() => {
                    if (tracking) {
                      awaitedMethods.push(
                        typeof method === "string"
                          ? method
                          : (method as { readonly method: string }).method
                      )
                    }
                  })
              )
            )

          const measureAwaited = Effect.fnUntraced(function*<A, E>(eff: Effect.Effect<A, E>) {
            awaitedMethods = []
            tracking = true
            const value = yield* eff
            tracking = false
            return { value, awaited: awaitedMethods.length, methods: awaitedMethods }
          })

          // Warm helper cache once
          yield* page.evaluate(Locator.css("#target"), (el) => el.tagName)

          const evalRes = yield* measureAwaited(page.evaluate(Locator.css("#target"), (el) => el.tagName))
          Assert.strictEquals(evalRes.value, "DIV")
          Assert.equals(evalRes.methods, ["Runtime.callFunctionOn"])

          const bufRes = yield* measureAwaited(
            page.setInputFiles(Locator.css("#file-buf"), {
              name: "a.txt",
              mimeType: "text/plain",
              buffer: new TextEncoder().encode("hi")
            })
          )
          Assert.equals(bufRes.methods, ["Runtime.callFunctionOn"])

          const pathRes = yield* measureAwaited(page.setInputFiles(Locator.css("#file-path"), "/tmp/a.txt"))
          Assert.equals(pathRes.methods, ["Runtime.callFunctionOn", "DOM.setFileInputFiles"])

          const checkedAlreadyRes = yield* measureAwaited(page.check(Locator.css("#cb-checked")))
          Assert.equals(checkedAlreadyRes.methods, ["Runtime.callFunctionOn"])

          const checkToggleRes = yield* measureAwaited(page.check(Locator.css("#cb-unchecked")))
          Assert.equals(checkToggleRes.methods, [
            "Runtime.callFunctionOn",
            "Input.dispatchMouseEvent",
            "Input.dispatchMouseEvent",
            "Input.dispatchMouseEvent"
          ])

          const clickRes = yield* measureAwaited(page.click(Locator.css("#btn")))
          Assert.equals(clickRes.methods, [
            "Runtime.callFunctionOn",
            "Input.dispatchMouseEvent",
            "Input.dispatchMouseEvent",
            "Input.dispatchMouseEvent"
          ])

          const shotRes = yield* measureAwaited(page.screenshot(Locator.css("#box")))
          Assert.equals(shotRes.methods, ["Runtime.callFunctionOn", "Page.captureScreenshot"])

          const frameRes = yield* measureAwaited(page.frame(Locator.css("iframe#child")))
          Assert.equals(frameRes.methods, ["Runtime.callFunctionOn", "DOM.describeNode"])

          // Both handle-based calls (path setInputFiles + frame) dispatched background release without blocking
          Assert.strictEquals(releaseCalls, 2)
        }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
      })
  ),

  Spec.test(
    "executes bundled single-shot evaluateElement, buffer setInputFiles, setChecked, screenshot, and resolveSingle with cache-miss recovery and defect-safe release",
    () =>
      Effect.gen(function*() {
        class MockHTMLInputElement {
          readonly tagName = "INPUT"
          readonly type: string
          readonly multiple: boolean
          checked: boolean
          disabled: boolean
          files: unknown = null
          readonly events: Array<string> = []
          scrollCalls = 0
          isConnected = true
          ownerDocument: any
          constructor(opts: { type: string; multiple?: boolean; checked?: boolean; disabled?: boolean }) {
            this.type = opts.type
            this.multiple = opts.multiple ?? false
            this.checked = opts.checked ?? false
            this.disabled = opts.disabled ?? false
          }
          getAttribute(name: string) {
            return name === "disabled" && this.disabled ? "" : null
          }
          getBoundingClientRect() {
            return { x: 10, y: 20, left: 10, top: 20, right: 50, bottom: 40, width: 40, height: 20 }
          }
          scrollIntoView() {
            this.scrollCalls += 1
          }
          dispatchEvent(ev: { type: string }) {
            this.events.push(ev.type)
            return true
          }
          contains(other: unknown) {
            return other === this
          }
        }
        class MockFile {
          readonly parts: ReadonlyArray<unknown>
          readonly name: string
          readonly type: string
          constructor(parts: ReadonlyArray<unknown>, name: string, opts?: { type?: string }) {
            this.parts = parts
            this.name = name
            this.type = opts?.type ?? ""
          }
        }
        class MockDataTransfer {
          readonly files: Array<MockFile> = []
          readonly items = { add: (file: MockFile) => void this.files.push(file) }
        }
        class MockEvent {
          readonly type: string
          constructor(type: string) {
            this.type = type
          }
        }

        const elementsBySelector = new Map<string, Array<any>>()
        let activeHitTarget: any = null
        const mockWin: any = {
          HTMLInputElement: MockHTMLInputElement,
          DataTransfer: MockDataTransfer,
          File: MockFile,
          Event: MockEvent,
          Uint8Array,
          atob: (s: string) => Buffer.from(s, "base64").toString("binary"),
          scrollX: 0,
          scrollY: 0,
          getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
          requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 1)
        }
        mockWin.window = mockWin
        mockWin.top = mockWin
        const mockDoc: any = {
          nodeType: 9,
          defaultView: mockWin,
          querySelectorAll: (sel: string) => elementsBySelector.get(sel) ?? [],
          elementFromPoint: () => activeHitTarget
        }
        const makeInput = (opts: { type: string; multiple?: boolean; checked?: boolean; disabled?: boolean }) =>
          Object.assign(new MockHTMLInputElement(opts), { ownerDocument: mockDoc })

        const fileSingle = makeInput({ type: "file" })
        const fileMulti = makeInput({ type: "file", multiple: true })
        const cbCheckedDisabled = makeInput({ type: "checkbox", checked: true, disabled: true })
        const cbUnchecked = makeInput({ type: "checkbox" })
        const plainDiv: any = {
          tagName: "DIV",
          isConnected: true,
          ownerDocument: mockDoc,
          scrollCalls: 0,
          getAttribute: () => null,
          getBoundingClientRect: () => ({
            x: 5,
            y: 15,
            left: 5,
            top: 15,
            right: 105,
            bottom: 65,
            width: 100,
            height: 50
          }),
          scrollIntoView() {
            this.scrollCalls += 1
          },
          contains(other: unknown) {
            return other === this
          }
        }
        const zeroBoxDiv: any = {
          ...plainDiv,
          getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 })
        }

        elementsBySelector.set("#file-single", [fileSingle])
        elementsBySelector.set("#file-multi", [fileMulti])
        elementsBySelector.set("#cb-checked-disabled", [cbCheckedDisabled])
        elementsBySelector.set("#cb-unchecked", [cbUnchecked])
        elementsBySelector.set("#box", [plainDiv])
        elementsBySelector.set("#zero-box", [zeroBoxDiv])
        elementsBySelector.set("#dup", [plainDiv, plainDiv])

        // Isolated per-test realmGlobal avoids cross-worker globalThis pollution
        const realmGlobal: Record<PropertyKey, unknown> = {}
        const evalInRealm = (decl: string, args: ReadonlyArray<unknown>) =>
          (new Function("document", "window", "globalThis", `return (${decl})`)(
            mockDoc,
            mockWin,
            realmGlobal
          ) as (...callArgs: ReadonlyArray<unknown>) => unknown)(...args)

        let callCount = 0
        let resolveCount = 0
        let releaseDefectCount = 0
        const clickedPoints: Array<Locator.Point> = []
        const setInputFilePaths: Array<ReadonlyArray<string>> = []

        const driver: InternalLocator.LocatorDriver = {
          ensureOpen: Effect.void,
          isTransientError: () => false,
          callFunction: <R>(decl: string, args: ReadonlyArray<unknown>) =>
            Effect.promise(async () => {
              callCount += 1
              return (await evalInRealm(decl, args)) as R
            }),
          resolveElementHandle: (decl: string, args: ReadonlyArray<unknown>) =>
            Effect.promise(async (): Promise<InternalLocator.ResolveElementHandleResult> => {
              resolveCount += 1
              const resolved = await evalInRealm(decl, args)
              if (typeof resolved === "string") {
                return InternalLocator.decodeResolveHandleSentinel(resolved) ?? { _tag: "None" }
              }
              if (resolved === null || resolved === undefined) return { _tag: "None" }
              return {
                _tag: "Found",
                handle: {
                  evaluate: () => Effect.succeed(undefined as never),
                  setInputFiles: (paths) => Effect.sync(() => void setInputFilePaths.push(paths)),
                  // Deliberately die to verify background release suppresses defects without unhandled errors
                  release: Effect.suspend(() => {
                    releaseDefectCount += 1
                    return Effect.die("simulated closed session defect")
                  })
                }
              }
            }),
          dispatchClick: (point) => Effect.sync(() => void clickedPoints.push(point)),
          dispatchHover: () => Effect.void,
          keyboard: { press: () => Effect.void, type: () => Effect.void },
          captureScreenshot: () => Effect.succeed(new Uint8Array([1, 2, 3]))
        }

        const ops = InternalLocator.makeFrameLocatorOps(driver)

        // 1. evaluateElement: sync, async promise, strict mode in 1 RPC each
        callCount = 0
        const syncVal = yield* ops.evaluateElement(Locator.css("#box"), (el, n: number) => `${el.tagName}:${n}`, 7)
        Assert.strictEquals(syncVal, "DIV:7")
        Assert.strictEquals(callCount, 1)

        callCount = 0
        const asyncVal = yield* ops.evaluateElement(
          Locator.css("#box"),
          async (el) => await Promise.resolve(`async:${el.tagName}`)
        )
        Assert.strictEquals(asyncVal, "async:DIV")
        Assert.strictEquals(callCount, 1)

        callCount = 0
        const dupEvalErr = yield* ops.evaluateElement(Locator.css("#dup"), (el) => el.tagName).pipe(
          expectBrowserReason("StrictModeError")
        )
        Assert.strictEquals(dupEvalErr.count, 2)
        Assert.strictEquals(callCount, 1)

        // 2. setInputFiles (buffer): 1 RPC, realm-isolated DataTransfer/File/Event, validation errors
        callCount = 0
        yield* ops.setInputFiles(Locator.css("#file-multi"), [
          { name: "a.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("hello") },
          { name: "b.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("world") }
        ])
        Assert.strictEquals(callCount, 1)
        Assert.strictEquals((fileMulti.files as Array<MockFile>).length, 2)
        Assert.equals(fileMulti.events, ["input", "change"])

        callCount = 0
        yield* ops.setInputFiles(Locator.css("#file-single"), [
          { name: "a.txt", buffer: new Uint8Array([1]) },
          { name: "b.txt", buffer: new Uint8Array([2]) }
        ]).pipe(expectBrowserReason("ActionabilityError"))
        Assert.strictEquals(callCount, 1)

        callCount = 0
        yield* ops.setInputFiles(Locator.css("#box"), { name: "a.txt", buffer: new Uint8Array([1]) }).pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(callCount, 1)

        // 3. setChecked: already-checked (even disabled) returns in 1 RPC without clicking; toggling scrolls + clicks in 1 RPC
        callCount = 0
        yield* ops.check(Locator.css("#cb-checked-disabled"))
        Assert.strictEquals(callCount, 1)
        Assert.strictEquals(clickedPoints.length, 0)

        callCount = 0
        activeHitTarget = cbUnchecked
        yield* ops.check(Locator.css("#cb-unchecked"))
        Assert.strictEquals(callCount, 1)
        Assert.strictEquals(clickedPoints.length, 1)
        Assert.equals(clickedPoints[0], { x: 30, y: 30 })

        // 4. screenshot: scrollIntoView + boundingBox in 1 callFunction RPC; zero-box fails with ActionabilityError
        callCount = 0
        plainDiv.scrollCalls = 0
        const shot = yield* ops.screenshot(Locator.css("#box"))
        Assert.strictEquals(shot.byteLength, 3)
        Assert.strictEquals(callCount, 1)
        Assert.strictEquals(plainDiv.scrollCalls, 1)

        callCount = 0
        yield* ops.screenshot(Locator.css("#zero-box")).pipe(expectBrowserReason("ActionabilityError"))
        Assert.strictEquals(callCount, 1)

        // 5. setInputFiles (path): folded file-input validation + cache-miss recovery + defect-safe background release
        // Clear realmGlobal to force CacheMiss on cached resolveSingle and verify automatic fallback
        for (const sym of Object.getOwnPropertySymbols(realmGlobal)) {
          delete realmGlobal[sym]
        }
        resolveCount = 0
        yield* ops.setInputFiles(Locator.css("#file-single"), "/tmp/a.txt")
        Assert.strictEquals(resolveCount, 2) // 1 CacheMiss + 1 full re-prime
        Assert.equals(setInputFilePaths, [["/tmp/a.txt"]])
        Assert.strictEquals(releaseDefectCount, 1)

        // Subsequent path upload hits primed cache in 1 resolveElementHandle RPC
        resolveCount = 0
        yield* ops.setInputFiles(Locator.css("#file-single"), "/tmp/b.txt")
        Assert.strictEquals(resolveCount, 1)

        // Folded validation errors fail immediately in 1 resolveElementHandle RPC
        resolveCount = 0
        yield* ops.setInputFiles(Locator.css("#file-single"), ["/tmp/a.txt", "/tmp/b.txt"]).pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(resolveCount, 1)

        resolveCount = 0
        yield* ops.setInputFiles(Locator.css("#box"), "/tmp/a.txt").pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.strictEquals(resolveCount, 1)
      })
  ),

  Spec.test("page.ariaSnapshot captures document or strict locator subtree and forwards options", () =>
    Effect.gen(function*() {
      const seenOptions: Array<unknown> = []
      let docAriaCalls = 0
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method !== "Runtime.callFunctionOn") return undefined
        const decl = String(cmd.params?.functionDeclaration ?? "")
        const args = (cmd.params?.arguments ?? []) as ReadonlyArray<{ readonly value?: unknown }>
        if (decl.includes("ariaSnapshot") && args.length <= 1) {
          docAriaCalls += 1
          if (docAriaCalls === 2 && decl.includes("miss: true")) {
            return okObj({ __kurogo_locator_envelope__: true, miss: true })
          }
          seenOptions.push(args[0]?.value ?? null)
          return okStr("- main:\n  - heading \"Checkout\" [level=1]\n  - button \"Pay now\"")
        }
        const op = getLocatorOp(cmd.params)
        const spec = getLocatorSpec(cmd.params)
        if (op === "ariaSnapshot") {
          const opArgs = (args[2]?.value ?? []) as ReadonlyArray<unknown>
          seenOptions.push(opArgs[0] ?? null)
          if (spec?.selector === "#cart") {
            return okObj({ status: "ok", value: "- region \"Cart\":\n  - text \"2 items\"" })
          }
          if (spec?.selector === ".dup") {
            return okObj({
              status: "multiple",
              count: 2,
              matches: ["<div class=\"dup\">A</div>", "<div class=\"dup\">B</div>"]
            })
          }
          if (spec?.selector === ".missing") {
            return okObj({ status: "missing" })
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const sessionId = mock.sessionForTarget(page.id)
        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 200,
              origin: "https://example.com",
              name: "",
              auxData: { frameId: page.mainFrame.id, isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        const docSnap = yield* page.ariaSnapshot({ maxNodes: 80, maxChars: 4096 })
        Assert.strictEquals(docSnap, "- main:\n  - heading \"Checkout\" [level=1]\n  - button \"Pay now\"")

        // Second call uses cached decl -> hits miss sentinel -> retries full decl once
        const docSnapRetry = yield* page.ariaSnapshot({ maxNodes: 80, maxChars: 4096 })
        Assert.strictEquals(docSnapRetry, docSnap)
        Assert.strictEquals(docAriaCalls, 3)

        const subSnap = yield* page.ariaSnapshot(Locator.css("#cart"), { maxDepth: 4 })
        Assert.strictEquals(subSnap, "- region \"Cart\":\n  - text \"2 items\"")

        const strictErr = yield* page.ariaSnapshot(Locator.css(".dup")).pipe(expectBrowserReason("StrictModeError"))
        Assert.strictEquals(strictErr.count, 2)

        const missingFiber = yield* page.ariaSnapshot(Locator.css(".missing")).pipe(
          Browser.withDefaultTimeout("50 millis"),
          Effect.forkChild
        )
        yield* TestClock.adjust("60 millis")
        const missingErr = yield* Fiber.join(missingFiber).pipe(expectBrowserReason("TimeoutError"))
        Assert.includes(missingErr.operation, "ariaSnapshot")

        Assert.equals(seenOptions.slice(0, 4), [
          { maxNodes: 80, maxChars: 4096 },
          { maxNodes: 80, maxChars: 4096 },
          { maxDepth: 4 },
          null
        ])
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock()))
])
