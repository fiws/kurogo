import {
  Context,
  DateTime,
  Effect,
  type FileSystem,
  Layer,
  type Option,
  type Pool,
  type Predicate,
  Redacted,
  Schema,
  type Scope,
  type Stream
} from "effect"
import type * as Cookies from "effect/http/Cookies"
import type * as HttpBody from "effect/http/HttpBody"
import type * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Socket from "effect/socket/Socket"
import type { Html } from "effect/ui/html"
import {
  Browser,
  type BrowserClock,
  BrowserContext,
  BrowserError,
  BrowserPool,
  Dialog,
  Download,
  FileChooser,
  Frame,
  Intercept,
  type Keyboard,
  Locator,
  type Mouse,
  Page
} from "kurogo"
import type { BidiClient } from "kurogo/bidi"
import type * as BidiBrowsingContext from "kurogo/bidi-protocol/BrowsingContext"
import * as BidiSession from "kurogo/bidi-protocol/Session"
import { BloodBrowser, Chromium, Firefox, TinyBrowser } from "kurogo/browsers"
import type { CdpClient } from "kurogo/cdp"
import * as CdpPage from "kurogo/cdp-protocol/Page"
import { describe, expect, it } from "tstyche"
import { ContextualBody, type DecoderDep } from "./fixtures.ts"

class LoggerTag extends Context.Service<LoggerTag, string>()("test/LoggerTag") {}
class AuthTag extends Context.Service<AuthTag, string>()("test/AuthTag") {}

const Article = Schema.Struct({
  title: Schema.String,
  publishedAt: Schema.Date
})

class UserModel extends Schema.Class<UserModel>("UserModel")({
  name: Schema.String,
  age: Schema.Number
}) {}

declare const browserHandle: Browser.Browser
declare const contextHandle: BrowserContext.BrowserContext
declare const pageHandle: Page.Page
declare const frameHandle: Frame.Frame
declare const poolHandle: BrowserPool.BrowserPool
declare const tabsHandle: Page.Tabs
declare const sessionsHandle: Browser.Sessions<"admin" | "guest">
declare const downloadHandle: Download.Download
declare const fileChooserHandle: FileChooser.FileChooser
declare const cdpClient: CdpClient.CdpClient
declare const bidiClient: BidiClient.BidiClient
declare const unknownValue: unknown
declare const browserEffect: Effect.Effect<void, BrowserError.BrowserError>

describe("kurogo types", () => {
  it("exposes rich method-bearing handles with zero leaked service deps and removes module service accessors", () => {
    const loc = Locator.role("button", { name: "Save" })
    const route = Intercept.route("**/api/*", () => Effect.map(LoggerTag, () => Intercept.proceed()))

    // Inspectable & Pipeable contracts
    expect<Browser.Browser>().type.toHaveProperty("toJSON")
    expect<Browser.Browser>().type.not.toHaveProperty("pipe")
    expect<BrowserContext.BrowserContext>().type.toHaveProperty("toJSON")
    expect<BrowserContext.BrowserContext>().type.not.toHaveProperty("pipe")
    expect<Frame.FrameOps>().type.toHaveProperty("pipe")
    expect<Page.Page>().type.toHaveProperty("toJSON")
    expect<Page.Page>().type.toHaveProperty("pipe")
    expect<Frame.Frame>().type.toHaveProperty("toJSON")
    expect<Frame.Frame>().type.toHaveProperty("pipe")
    expect<BrowserPool.BrowserPool>().type.toHaveProperty("toJSON")
    expect<BrowserPool.BrowserPool>().type.not.toHaveProperty("pipe")
    expect<Page.Tabs>().type.toHaveProperty("toJSON")
    expect<Browser.Sessions>().type.toHaveProperty("toJSON")

    // Value handles: Pipeable + Inspectable; unbound Locator remains pure/method-free; BoundLocator is removed
    expect<Locator.Locator>().type.toHaveProperty("pipe")
    expect<Locator.Locator>().type.toHaveProperty("toJSON")
    expect<Locator.Locator>().type.not.toHaveProperty("click")
    expect<typeof Locator>().type.not.toHaveProperty("BoundLocator")
    expect<typeof Locator>().type.not.toHaveProperty("BoundLocatorTypeId")
    expect<typeof Locator>().type.not.toHaveProperty("isBoundLocator")
    expect<Page.Page>().type.not.toHaveProperty("locator")
    expect<Frame.Frame>().type.not.toHaveProperty("locator")
    expect<Frame.FrameOps>().type.not.toHaveProperty("locator")
    expect<Download.Download>().type.toHaveProperty("pipe")
    expect<Download.Download>().type.toHaveProperty("toJSON")
    expect<FileChooser.FileChooser>().type.toHaveProperty("pipe")
    expect<FileChooser.FileChooser>().type.toHaveProperty("toJSON")

    // Browser handle methods
    expect(browserHandle.version).type.toBe<Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError>>()
    expect(browserHandle.defaultContext).type.toBe<BrowserContext.BrowserContext>()
    expect(browserHandle.contexts).type.toBe<
      Effect.Effect<ReadonlyArray<BrowserContext.ContextInfo>, BrowserError.BrowserError>
    >()
    expect(browserHandle.newContext()).type.toBe<
      Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(browserHandle.newPage()).type.toBe<Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>>()
    expect(browserHandle.newPage({ viewport: { width: 1280, height: 800 } })).type.toBe<
      Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(browserHandle.newPage("https://example.com")).type.toBe<
      Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    >()
    const navPageOptions: Browser.NavigatePageOptions = {
      waitUntil: "domcontentloaded",
      referer: "https://referrer.test",
      viewport: { width: 1280, height: 800 },
      locale: "en-US"
    }
    expect(browserHandle.newPage("https://example.com", navPageOptions)).type.toBe<
      Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    >()
    expect<BrowserPool.NavigatePageOptions>().type.toBe<Browser.NavigatePageOptions>()
    expect(browserHandle.newPage).type.not.toBeCallableWith({ waitUntil: "load" })
    expect(browserHandle.newPage).type.not.toBeCallableWith("https://example.com", { waitUntil: "invalid" })
    expect(browserHandle.withDefaultContext({ locale: "en-US" })).type.toBe<Browser.Browser>()
    expect(browserHandle.withContextSetup((c) => c.clearPermissions)).type.toBe<Browser.Browser>()
    expect(browserHandle.withPageSetup((p) => p.bringToFront)).type.toBe<Browser.Browser>()

    // BrowserContext handle methods
    expect(contextHandle.id).type.toBe<BrowserContext.ContextId | undefined>()
    expect(contextHandle.isDefault).type.toBe<boolean>()
    expect(contextHandle.browser).type.toBe<Browser.Browser>()
    expect(contextHandle.pages).type.toBe<Effect.Effect<ReadonlyArray<Page.PageInfo>, BrowserError.BrowserError>>()
    expect(contextHandle.newPage).type.toBe<Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>>()
    expect(contextHandle.makeTabs).type.toBe<Effect.Effect<Page.Tabs, never, Scope.Scope>>()
    expect(contextHandle.addRoute(route)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag>
    >()
    expect(contextHandle.cookies()).type.toBe<
      Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError>
    >()
    expect(contextHandle.storageState).type.toBe<
      Effect.Effect<BrowserContext.StorageState, BrowserError.BrowserError>
    >()

    // Page & Frame handle methods (R = never except scoped registrations)
    expect(pageHandle.id).type.toBe<Frame.FrameId>()
    expect(pageHandle.pipe((p) => p.id)).type.toBe<Frame.FrameId>()
    expect(frameHandle.pipe((f) => f.id)).type.toBe<Frame.FrameId>()
    expect(pageHandle.context).type.toBe<BrowserContext.BrowserContext>()
    expect(pageHandle.mainFrame).type.toBe<Frame.Frame>()
    expect(pageHandle.keyboard).type.toBe<Keyboard.Keyboard>()
    expect(pageHandle.mouse).type.toBe<Mouse.Mouse>()
    expect(pageHandle.clock).type.toBe<BrowserClock.BrowserClock>()
    expect(pageHandle.url).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(pageHandle.title).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(pageHandle.goto("https://example.com")).type.toBe<
      Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>
    >()
    expect(pageHandle.click(loc)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.all(loc)).type.toBe<Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError>>()
    expect(pageHandle.count(loc)).type.toBe<Effect.Effect<number, BrowserError.BrowserError>>()
    expect(pageHandle.addRoute(route)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag>
    >()
    expect(pageHandle.onDialog(Dialog.autoDismiss)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(frameHandle.parent).type.toBe<Option.Option<Frame.Frame>>()
    expect(frameHandle.name).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(frameHandle.children).type.toBe<Effect.Effect<ReadonlyArray<Frame.FrameInfo>, BrowserError.BrowserError>>()
    expect(frameHandle.innerText(loc)).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(frameHandle.fill(loc, "hello")).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(frameHandle.all(loc)).type.toBe<Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError>>()

    // Page and Frame are both assignable to Frame.FrameOps
    expect<Page.Page>().type.toBeAssignableTo<Frame.FrameOps>()
    expect<Frame.Frame>().type.toBeAssignableTo<Frame.FrameOps>()
    const readTitle = (target: Frame.FrameOps) => target.title
    expect(readTitle(pageHandle)).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(readTitle(frameHandle)).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()

    // Pure Locator is pipeable and chains cleanly via Locator.* combinators
    const chained = loc.pipe(
      Locator.filter({ hasText: "Save" }),
      Locator.find(Locator.css("span")),
      Locator.inFrame(Locator.css("iframe")),
      Locator.and(Locator.text("Save")),
      Locator.or(Locator.testId("save")),
      Locator.nth(0),
      Locator.first,
      Locator.last,
      Locator.describe("Save label")
    )
    expect(chained).type.toBe<Locator.Locator>()
    expect(pageHandle.all(chained)).type.toBe<
      Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError>
    >()
    expect(pageHandle.pipe((p) => p.count(chained))).type.toBe<Effect.Effect<number, BrowserError.BrowserError>>()

    // BrowserPool, Tabs, Sessions, Download, FileChooser handles
    expect(poolHandle.stats).type.toBe<Effect.Effect<Pool.Stats>>()
    expect(poolHandle.get).type.toBe<Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope>>()
    expect(poolHandle.invalidate(browserHandle)).type.toBe<Effect.Effect<void>>()
    expect(poolHandle.newPage()).type.toBe<Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>>()
    expect(poolHandle.newPage("https://example.com", navPageOptions)).type.toBe<
      Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(poolHandle.newContext()).type.toBe<
      Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>
    >()
    expect<BrowserPool.BrowserPool>().type.not.toHaveProperty("withPage")
    expect<BrowserPool.BrowserPool>().type.not.toHaveProperty("withContext")

    expect(tabsHandle.get("main")).type.toBe<Effect.Effect<Page.Page, BrowserError.BrowserError>>()
    expect(tabsHandle.invalidate("main")).type.toBe<Effect.Effect<void>>()
    expect(sessionsHandle.page("admin")).type.toBe<Effect.Effect<Page.Page, BrowserError.BrowserError>>()
    expect(sessionsHandle.context("guest")).type.toBe<
      Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError>
    >()
    expect(sessionsHandle.invalidate("admin")).type.toBe<Effect.Effect<void>>()

    expect(downloadHandle.path).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(downloadHandle.bytes).type.toBe<
      Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(fileChooserHandle.setFiles("/tmp/a.txt")).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()

    // Service accessors are NOT exported on modules
    expect<typeof Page>().type.not.toHaveProperty("goto")
    expect<typeof Page>().type.not.toHaveProperty("title")
    expect<typeof Page>().type.not.toHaveProperty("url")
    expect<typeof Page>().type.not.toHaveProperty("withNew")
    expect<typeof Page>().type.not.toHaveProperty("withIsolated")
    expect<typeof Page>().type.not.toHaveProperty("withPage")
    expect<typeof Page>().type.not.toHaveProperty("Tabs")
    expect<typeof Page>().type.not.toHaveProperty("makeTabs")
    expect<typeof Page>().type.not.toHaveProperty("layerTabs")
    expect<typeof Page>().type.not.toHaveProperty("inTab")
    expect<typeof Page>().type.not.toHaveProperty("withTabs")
    expect<typeof Page>().type.not.toHaveProperty("layerConsoleLogger")

    expect<typeof Locator>().type.not.toHaveProperty("click")
    expect<typeof Locator>().type.not.toHaveProperty("fill")
    expect<typeof Locator>().type.not.toHaveProperty("innerText")
    expect<typeof Locator>().type.not.toHaveProperty("evaluate")
    expect<typeof Locator>().type.not.toHaveProperty("evaluateAll")
    expect<typeof Locator>().type.not.toHaveProperty("setInputFiles")
    expect<typeof Locator>().type.not.toHaveProperty("selectOption")

    expect<typeof Frame>().type.not.toHaveProperty("Frame")
    expect<typeof Frame>().type.not.toHaveProperty("title")
    expect<typeof Frame>().type.not.toHaveProperty("url")
    expect<typeof Frame>().type.not.toHaveProperty("goto")
    expect<typeof Frame>().type.not.toHaveProperty("evaluate")
    expect<typeof Frame>().type.not.toHaveProperty("within")
    expect<typeof Frame>().type.not.toHaveProperty("layerWithin")
    expect<typeof Frame>().type.not.toHaveProperty("withFrame")

    expect<typeof Browser>().type.not.toHaveProperty("version")
    expect<typeof Browser>().type.not.toHaveProperty("newPage")
    expect<typeof Browser>().type.not.toHaveProperty("newContext")
    expect<typeof Browser>().type.not.toHaveProperty("withBrowser")
    expect<typeof Browser>().type.not.toHaveProperty("makeSessions")

    expect<typeof BrowserContext>().type.not.toHaveProperty("cookies")
    expect<typeof BrowserContext>().type.not.toHaveProperty("setCookies")
    expect<typeof BrowserContext>().type.not.toHaveProperty("grantPermissions")
    expect<typeof BrowserContext>().type.not.toHaveProperty("withNew")
    expect<typeof BrowserContext>().type.not.toHaveProperty("withContext")

    expect<typeof BrowserPool>().type.not.toHaveProperty("withPage")
    expect<typeof BrowserPool>().type.not.toHaveProperty("withContext")
    expect<typeof BrowserPool>().type.not.toHaveProperty("newPage")
    expect<typeof BrowserPool>().type.not.toHaveProperty("newContext")
    expect<typeof BrowserPool>().type.not.toHaveProperty("stats")

    expect<typeof Intercept>().type.not.toHaveProperty("layer")
    expect<typeof Intercept>().type.not.toHaveProperty("layerContext")
    expect<typeof Intercept>().type.not.toHaveProperty("withRoute")
    expect<typeof Intercept>().type.not.toHaveProperty("withContextRoute")

    expect<typeof Dialog>().type.not.toHaveProperty("layer")
    expect<typeof Dialog>().type.not.toHaveProperty("layerAutoDismiss")
    expect<typeof Dialog>().type.not.toHaveProperty("withHandler")
    expect<typeof Dialog>().type.not.toHaveProperty("withAutoAccept")

    expect<typeof Keyboard>().type.not.toHaveProperty("press")
    expect<typeof Keyboard>().type.not.toHaveProperty("shortcut")
    expect<typeof Keyboard>().type.not.toHaveProperty("withHeld")

    expect<typeof Mouse>().type.not.toHaveProperty("move")
    expect<typeof Mouse>().type.not.toHaveProperty("drag")
    expect<typeof Mouse>().type.not.toHaveProperty("withButtonDown")

    expect<typeof BrowserClock>().type.not.toHaveProperty("install")
    expect<typeof BrowserClock>().type.not.toHaveProperty("withClock")
    expect<typeof BrowserClock>().type.not.toHaveProperty("adjust")
    expect<typeof BrowserClock>().type.not.toHaveProperty("layer")

    expect<typeof Download>().type.not.toHaveProperty("path")
    expect<typeof Download>().type.not.toHaveProperty("bytes")
    expect<typeof Download>().type.not.toHaveProperty("saveAs")
    expect<typeof Download>().type.not.toHaveProperty("withDownload")

    expect<typeof FileChooser>().type.not.toHaveProperty("setFiles")
    expect<typeof FileChooser>().type.not.toHaveProperty("withFileChooser")
  })

  it("provides only Page.Page on page layers and preserves R across tabs, sessions, and pool handles", () => {
    // Page layers provide ONLY Page.Page (no Frame.Frame)
    expect(Page.layer).type.toBe<
      Layer.Layer<Page.Page, BrowserError.BrowserError, BrowserContext.BrowserContext>
    >()
    expect(Page.layerIsolated({ viewport: { width: 1280, height: 800 } })).type.toBe<
      Layer.Layer<Page.Page, BrowserError.BrowserError, Browser.Browser>
    >()
    expect(Page.layerGoto("https://example.com", { waitUntil: "load" })).type.toBe<
      Layer.Layer<Page.Page, BrowserError.BrowserError, BrowserContext.BrowserContext>
    >()
    expect(BrowserContext.layer({ viewport: { width: 1280, height: 800 } })).type.toBe<
      Layer.Layer<BrowserContext.BrowserContext, BrowserError.BrowserError, Browser.Browser>
    >()
    expect(BrowserContext.layerDefault).type.toBe<
      Layer.Layer<BrowserContext.BrowserContext, never, Browser.Browser>
    >()
    expect(BrowserPool.layerPage()).type.toBe<
      Layer.Layer<Page.Page, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(BrowserPool.layerPage("https://example.com", { waitUntil: "load" })).type.toBe<
      Layer.Layer<Page.Page, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(BrowserPool.layerContext({ locale: "en-US" })).type.toBe<
      Layer.Layer<BrowserContext.BrowserContext, BrowserError.BrowserError, BrowserPool.BrowserPool>
    >()
    expect(BrowserPool.fromBrowser(browserHandle)).type.toBe<
      Effect.Effect<BrowserPool.BrowserPool, never, Scope.Scope>
    >()
    expect(BrowserPool.layerFromBrowser()).type.toBe<
      Layer.Layer<BrowserPool.BrowserPool, never, Browser.Browser>
    >()
    expect(BrowserPool.make({ acquire: Chromium.launch() })).type.toBe<
      Effect.Effect<
        BrowserPool.BrowserPool,
        never,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(BrowserPool.layer({ acquire: Chromium.launch() })).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    const readPageSummary = Effect.fnUntraced(function*(page: Page.Page) {
      const title = yield* page.title
      const heading = yield* page.innerText(Locator.css("h1"))
      return `${title}:${heading}`
    })

    // Multi-tab workflow via context.makeTabs
    const tabsWorkflow = Effect.gen(function*() {
      const tabs = yield* contextHandle.makeTabs
      const checkout = yield* tabs.get("checkout")
      return yield* readPageSummary(checkout)
    })
    expect(tabsWorkflow).type.toBe<Effect.Effect<string, BrowserError.BrowserError, Scope.Scope>>()

    // Multi-persona sessions via browser.makeSessions
    const sessionsWorkflow = Effect.gen(function*() {
      const sessions = yield* browserHandle.makeSessions({
        admin: { locale: "en-US" },
        guest: { locale: "de-DE" }
      })
      const adminPage = yield* sessions.page("admin")
      const guestCtx = yield* sessions.context("guest")
      const a = yield* readPageSummary(adminPage)
      const c = yield* guestCtx.cookies()
      const ac = yield* adminPage.context.cookies()
      expect(ac).type.toBe<ReadonlyArray<BrowserContext.Cookie>>()
      expect(sessions.page).type.not.toBeCallableWith("unknown-persona")
      expect(sessions.context).type.not.toBeCallableWith("unknown-persona")
      expect(sessions.invalidate).type.not.toBeCallableWith("unknown-persona")
      return { a, c }
    })
    expect(sessionsWorkflow).type.toBe<
      Effect.Effect<
        { a: string; c: ReadonlyArray<BrowserContext.Cookie> },
        BrowserError.BrowserError,
        Scope.Scope
      >
    >()

    // Scoped BrowserPool.newPage and newContext preserve custom R when wrapped in Effect.scoped
    const loggedSummary = (page: Page.Page) => Effect.flatMap(LoggerTag, () => readPageSummary(page))
    expect(
      Effect.scoped(
        Effect.flatMap(
          poolHandle.newPage("https://example.com", { waitUntil: "domcontentloaded" }),
          loggedSummary
        )
      )
    ).type.toBe<Effect.Effect<string, BrowserError.BrowserError, LoggerTag>>()
    expect(
      Effect.scoped(
        Effect.flatMap(poolHandle.newPage("https://example.com"), loggedSummary)
      )
    ).type.toBe<Effect.Effect<string, BrowserError.BrowserError, LoggerTag>>()
    expect(
      Effect.scoped(
        Effect.flatMap(poolHandle.newPage({ viewport: { width: 800, height: 600 } }), readPageSummary)
      )
    ).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(
      Effect.scoped(
        Effect.flatMap(poolHandle.newPage(), readPageSummary)
      )
    ).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(
      Effect.scoped(
        Effect.flatMap(poolHandle.newContext({ locale: "en-US" }), (ctx) => ctx.cookies())
      )
    ).type.toBe<Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError>>()
  })

  it("infers Schema-aware Page/Frame evaluate (document & element overloads) and evaluateAll with Types.NoInfer<Args>", () => {
    const card = Locator.css("div.card")

    // Page.evaluate (plain, async, Schema.Struct, Schema.Class, contextual Schema, unannotated params)
    const pageSync = pageHandle.evaluate((a, b) => ({ a, b }), "hello", 42)
    expect(pageSync).type.toBe<Effect.Effect<{ a: string; b: number }, BrowserError.BrowserError>>()

    const pageAsync = pageHandle.evaluate(async (x) => x * 2, 21)
    expect(pageAsync).type.toBe<Effect.Effect<number, BrowserError.BrowserError>>()

    const pageStruct = pageHandle.evaluate(Article, (sel) => ({ sel }), "h1")
    expect(pageStruct).type.toBe<
      Effect.Effect<typeof Article.Type, BrowserError.BrowserError | Schema.SchemaError>
    >()

    const pageClass = pageHandle.evaluate(UserModel, (name) => ({ name, age: 1 }), "Ada")
    expect(pageClass).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError>
    >()

    const pageCtxSchema = pageHandle.evaluate(ContextualBody, (code) => ({ code }), "ok")
    expect(pageCtxSchema).type.toBe<
      Effect.Effect<typeof ContextualBody.Type, BrowserError.BrowserError | Schema.SchemaError, DecoderDep>
    >()

    // Frame.evaluate (document overloads)
    const frameClass = frameHandle.evaluate(UserModel, (name) => ({ name, age: 1 }), "Grace")
    expect(frameClass).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError>
    >()
    const framePlain = frameHandle.evaluate((n) => n + 1, 10)
    expect(framePlain).type.toBe<Effect.Effect<number, BrowserError.BrowserError>>()

    // Page/Frame element evaluate overloads (plain, async, Schema.Struct, Schema.Class, contextual Schema)
    const locPlain = pageHandle.evaluate(card, (el, prefix) => `${prefix}:${el.tagName}`, "tag")
    expect(locPlain).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()

    const locAsync = pageHandle.evaluate(card, async (el, x, y) => el.clientWidth + x + y, 1, 2)
    expect(locAsync).type.toBe<Effect.Effect<number, BrowserError.BrowserError>>()

    const locStruct = pageHandle.evaluate(card, Article, (el, tag) => ({ title: tag, el }), "h1")
    expect(locStruct).type.toBe<
      Effect.Effect<typeof Article.Type, BrowserError.BrowserError | Schema.SchemaError>
    >()

    const locClass = frameHandle.evaluate(card, UserModel, (el, age) => ({ name: el.tagName, age }), 30)
    expect(locClass).type.toBe<
      Effect.Effect<UserModel, BrowserError.BrowserError | Schema.SchemaError>
    >()

    const locCtxSchema = pageHandle.evaluate(card, ContextualBody, (el) => ({ code: el.tagName }))
    expect(locCtxSchema).type.toBe<
      Effect.Effect<typeof ContextualBody.Type, BrowserError.BrowserError | Schema.SchemaError, DecoderDep>
    >()

    // Page/Frame evaluateAll
    const Users = Schema.Array(UserModel)
    const allClass = pageHandle.evaluateAll(card, Users, (els, n) => els.map((e) => ({ name: e.tagName, age: n })), 5)
    expect(allClass).type.toBe<
      Effect.Effect<ReadonlyArray<UserModel>, BrowserError.BrowserError | Schema.SchemaError>
    >()

    const allPlain = frameHandle.evaluateAll(card, (els, offset) => els.length + offset, 1)
    expect(allPlain).type.toBe<Effect.Effect<number, BrowserError.BrowserError>>()

    // Negative arg-type & missing-arg rejections
    expect(pageHandle.evaluate).type.not.toBeCallableWith((n: number) => n, "not-a-number")
    expect(frameHandle.evaluate).type.not.toBeCallableWith((n: number) => n, "not-a-number")
    expect(pageHandle.evaluate).type.not.toBeCallableWith(card, (_el: Element, n: number) => n, "not-a-number")
    expect(pageHandle.evaluate).type.not.toBeCallableWith(card, (_el: Element, n: number) => n)
    expect(pageHandle.evaluate).type.not.toBeCallableWith(
      card,
      UserModel,
      (_el: Element, n: number) => n,
      "not-a-number"
    )
    expect(pageHandle.evaluateAll).type.not.toBeCallableWith(
      card,
      (_els: ReadonlyArray<Element>, n: number) => n,
      "bad"
    )
  })

  it("supports pure Locator combinators, direct Page/Frame actions (R = never), and variadic frame traversal", () => {
    const btn = Locator.role("button", { name: "Save" }).pipe(
      Locator.filter({ hasText: "Save" }),
      Locator.describe("Save button"),
      Locator.first
    )

    // Locator.AriaRole reuses Html.AriaRole while keeping open string extension
    expect<Html.AriaRole>().type.toBeAssignableTo<Locator.AriaRole>()
    expect<Locator.AriaRole>().type.toBe<Html.AriaRole | (string & {})>()
    expect(Locator.role("banner")).type.toBe<Locator.Locator>()
    expect(Locator.role("complementary")).type.toBe<Locator.Locator>()
    expect(Locator.role("custom-role")).type.toBe<Locator.Locator>()

    // Direct Page/Frame actions and overloaded screenshot have R = never
    expect(pageHandle.click(btn)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.click(btn, { force: true })).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.click(btn, { button: "right" })).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(frameHandle.click(btn)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.screenshot()).type.toBe<Effect.Effect<Uint8Array, BrowserError.BrowserError>>()
    expect(pageHandle.screenshot({ fullPage: true })).type.toBe<Effect.Effect<Uint8Array, BrowserError.BrowserError>>()
    expect(pageHandle.screenshot(btn)).type.toBe<Effect.Effect<Uint8Array, BrowserError.BrowserError>>()
    expect(pageHandle.screenshot(btn, { format: "webp", omitBackground: true })).type.toBe<
      Effect.Effect<Uint8Array, BrowserError.BrowserError>
    >()
    expect(frameHandle.screenshot(btn)).type.toBe<Effect.Effect<Uint8Array, BrowserError.BrowserError>>()
    expect(frameHandle.screenshot(btn, { format: "webp", omitBackground: true })).type.toBe<
      Effect.Effect<Uint8Array, BrowserError.BrowserError>
    >()
    expect(frameHandle.screenshot).type.not.toBeCallableWith()

    const secret = Redacted.make("s3cr3t")
    expect(pageHandle.fill(btn, secret)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(frameHandle.fill(btn, secret)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.pressSequentially(btn, secret)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()

    // Variadic page.frame / frame.frame and childFrame
    const outer = Locator.css("iframe#outer")
    const inner = Locator.css("iframe#inner")
    expect(pageHandle.frame(outer)).type.toBe<Effect.Effect<Frame.Frame, BrowserError.BrowserError>>()
    expect(pageHandle.frame(outer, inner)).type.toBe<Effect.Effect<Frame.Frame, BrowserError.BrowserError>>()
    expect(frameHandle.frame(outer, inner)).type.toBe<Effect.Effect<Frame.Frame, BrowserError.BrowserError>>()
    expect(pageHandle.frame).type.not.toBeCallableWith()
    expect(frameHandle.frame).type.not.toBeCallableWith()
    expect(pageHandle.childFrame("payment")).type.toBe<Effect.Effect<Frame.Frame, BrowserError.BrowserError>>()
    expect(frameHandle.childFrame(0)).type.toBe<Effect.Effect<Frame.Frame, BrowserError.BrowserError>>()
    expect(frameHandle.childFrame((info) => info.name === "payment")).type.toBe<
      Effect.Effect<Frame.Frame, BrowserError.BrowserError>
    >()
  })

  it("types race-free Page events, Refinement expectEvent, failOnPageError, and withPopup", () => {
    expect(pageHandle.events("console")).type.toBe<
      Stream.Stream<Page.ConsoleMessage, BrowserError.BrowserError>
    >()
    expect(pageHandle.subscribe("response")).type.toBe<
      Effect.Effect<
        Stream.Stream<Page.NetworkResponse, BrowserError.BrowserError>,
        BrowserError.BrowserError,
        Scope.Scope
      >
    >()
    expect(pageHandle.onEvent("console", () => Effect.map(LoggerTag, () => undefined))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag>
    >()
    expect(pageHandle.onEvent("console", Page.consoleLogger)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
    >()

    // page.expectEvent with Predicate.Refinement narrows result type
    interface ErrorConsoleMessage extends Page.ConsoleMessage {
      readonly type: "error"
    }
    const isErrorConsole: Predicate.Refinement<Page.ConsoleMessage, ErrorConsoleMessage> = (
      m
    ): m is ErrorConsoleMessage => m.type === "error"

    const trigger = pageHandle.click(Locator.css("button"))
    expect(pageHandle.expectEvent(trigger, "console", isErrorConsole)).type.toBe<
      Effect.Effect<ErrorConsoleMessage, BrowserError.BrowserError>
    >()
    expect(pageHandle.expectEvent(trigger, "response", (r) => r.ok)).type.toBe<
      Effect.Effect<Page.NetworkResponse, BrowserError.BrowserError>
    >()
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("console", isErrorConsole)
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("response", (r: Page.NetworkResponse) => r.ok)
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("console")

    // page.failOnPageError (data-first only; default BrowserError vs custom E2)
    expect(pageHandle.failOnPageError(pageHandle.title)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError>
    >()
    expect(
      pageHandle.failOnPageError(
        pageHandle.title,
        (ev) => ({ _tag: "CustomPageCrash" as const, msg: ev.message })
      )
    ).type.toBe<
      Effect.Effect<
        string,
        BrowserError.BrowserError | { _tag: "CustomPageCrash"; msg: string }
      >
    >()
    expect(pageHandle.failOnPageError).type.not.toBeCallableWith()
    expect(pageHandle.failOnPageError).type.not.toBeCallableWith(
      (ev: Page.PageErrorEvent) => ({ _tag: "CustomPageCrash" as const, msg: ev.message })
    )

    // page.withPopup (data-first only; preserves trigger R and handler R, zero Page/Frame leaked)
    const popupHandler = Effect.fnUntraced(function*(popup: Page.Page) {
      const log = yield* LoggerTag
      const title = yield* popup.title
      const heading = yield* popup.innerText(Locator.css("h1"))
      return `${log}:${title}:${heading}`
    })
    const loggedTrigger = Effect.flatMap(AuthTag, () => trigger)
    expect(pageHandle.withPopup(loggedTrigger, popupHandler, { timeout: "5 seconds" })).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, AuthTag | LoggerTag>
    >()
    expect(pageHandle.withPopup(loggedTrigger, popupHandler)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, AuthTag | LoggerTag>
    >()
    expect(pageHandle.withPopup).type.not.toBeCallableWith(popupHandler)
    expect(pageHandle.withPopup).type.not.toBeCallableWith(popupHandler, { timeout: "5 seconds" })
    expect(pageHandle.onPopup(() => Effect.asVoid(LoggerTag))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag>
    >()
  })

  it("types declarative Intercept.Route<R>, Pipeable Action modifiers, and Dialog", () => {
    // Pipeable Action builders & modifiers preserve narrowed action subtypes
    const fulfilled = Intercept.jsonUnsafe({ ok: true }).pipe(
      Intercept.setStatus(201, "Created"),
      Intercept.setHeader("x-token", Redacted.make("secret")),
      Intercept.removeHeader("x-old")
    )
    expect(fulfilled).type.toBe<Intercept.FulfillAction>()
    expect(Intercept.json({ ok: true })).type.toBe<Effect.Effect<Intercept.FulfillAction, HttpBody.HttpBodyError>>()

    const proceeded = Intercept.proceed().pipe(
      Intercept.setUrl("https://api.example/v2"),
      Intercept.setMethod("POST"),
      Intercept.setPostData("{}"),
      Intercept.setHeader("x-api", "1")
    )
    expect(proceeded).type.toBe<Intercept.ProceedAction>()

    const fallen = Intercept.fallback().pipe(
      Intercept.setUrl("https://api.example/v3"),
      Intercept.setHeader("x-trace", "abc")
    )
    expect(fallen).type.toBe<Intercept.FallbackAction>()

    // Modifier type safety
    expect(Intercept.setStatus).type.not.toBeCallableWith(proceeded, 200)
    expect(Intercept.setUrl).type.not.toBeCallableWith(fulfilled, "https://example.com")
    expect(Intercept.abort).type.not.toBeCallableWith("BlockedByClient")

    // Composable Route<R> unioning R across tuple in Intercept.all
    const r1 = Intercept.route("**/api/*", () => Effect.map(LoggerTag, () => Intercept.proceed()))
    const r2 = Intercept.mockJson("**/me", () => Effect.map(AuthTag, (token) => ({ token })))
    const r3 = Intercept.delay("**/api/*", "50 millis")
    const r4 = Intercept.block({ resourceType: ["image", "font"] })
    const combined = Intercept.all([r1, r2, r3, r4])
    expect(combined).type.toBe<Intercept.Route<LoggerTag | AuthTag>>()

    // Scoped registration on Page and BrowserContext handles
    expect(pageHandle.addRoute(combined)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag | AuthTag>
    >()
    expect(contextHandle.addRoute(combined)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag | AuthTag>
    >()

    // E = never enforced on Intercept.route and Intercept.mockJson
    expect(Intercept.route).type.not.toBeCallableWith("*", () => Effect.fail("unhandled"))
    expect(Intercept.mockJson).type.not.toBeCallableWith("*", () => Effect.fail("unhandled"))
    expect(Intercept.mockJson).type.not.toBeCallableWith("*", Effect.fail("unhandled"))

    // Intercept.middleware data-last & data-first soundness and pipeable inference
    const mwPipeGen = r1.pipe(
      Intercept.middleware((_req, next) =>
        Effect.gen(function*() {
          const auth = yield* AuthTag
          const action = yield* next
          return action._tag === "Fulfill" ? Intercept.setHeader(action, "x-auth", auth) : action
        })
      )
    )
    expect(mwPipeGen).type.toBe<Intercept.Route<LoggerTag | AuthTag>>()

    const mwPipeMap = r1.pipe(
      Intercept.middleware((_req, next) =>
        Effect.map(next, (action) => action._tag === "Proceed" ? Intercept.removeHeader(action, "x-drop") : action)
      )
    )
    expect(mwPipeMap).type.toBe<Intercept.Route<LoggerTag>>()

    const reusableMw = Intercept.middleware((_req, next) =>
      Effect.gen(function*() {
        const auth = yield* AuthTag
        const action = yield* next
        return action._tag === "Proceed" ? Intercept.setHeader(action, "x-auth", auth) : action
      })
    )
    expect(reusableMw(r1)).type.toBe<Intercept.Route<LoggerTag | AuthTag>>()
    expect(reusableMw(r4)).type.toBe<Intercept.Route<AuthTag>>()

    // Data-last middleware next cannot be run without inner route services
    Intercept.middleware((_req, next) => {
      expect(Effect.runSync).type.not.toBeCallableWith(next)
      expect(Effect.runPromise).type.not.toBeCallableWith(next)
      return next
    })

    // Data-first middleware exposes exact R on next and reflects locally provided services
    const mwDataFirst = Intercept.middleware(r1, (_req, next) => {
      expect(next).type.toBe<Effect.Effect<Intercept.Action, never, LoggerTag>>()
      return Effect.provideService(next, LoggerTag, "local")
    })
    expect(mwDataFirst).type.toBe<Intercept.Route<never>>()

    // Dialog module: R propagation, autoAccept/autoDismiss handlers, and E = never enforcement
    expect(Dialog.autoAccept("yes")).type.toBe<Dialog.Handler>()
    expect(Dialog.autoDismiss).type.toBe<Dialog.Handler>()
    expect(pageHandle.onDialog(() => Effect.map(LoggerTag, (s) => Dialog.accept(s)))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag>
    >()
    expect(pageHandle.onDialog(Dialog.autoAccept("yes"))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(pageHandle.onDialog).type.not.toBeCallableWith(() => Effect.fail("unhandled"))
  })

  it("types Keyboard/Mouse handles, Layer setup transformers, BrowserError narrowing, and CDP/BiDi escape hatches", () => {
    const loggedTitle = Effect.flatMap(LoggerTag, () => pageHandle.title)
    expect(pageHandle.keyboard.withHeld(loggedTitle, "Shift")).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.keyboard.withHeld(pageHandle.title, "Shift")).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError>
    >()
    expect(pageHandle.keyboard.withHeld).type.not.toBeCallableWith("Shift")
    expect(pageHandle.keyboard.shortcut("Control", "KeyA")).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.keyboard.shortcut).type.not.toBeCallableWith()

    expect(pageHandle.mouse.withButtonDown(pageHandle.mouse.move(10, 20), { button: "left" })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.mouse.withButtonDown(loggedTitle)).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.mouse.withButtonDown).type.not.toBeCallableWith()
    expect(pageHandle.mouse.withButtonDown).type.not.toBeCallableWith({ button: "left" })
    // Mouse.DragTarget is Point | Locator; mouse.drag accepts Point and Locator with R = never
    expect<Mouse.DragTarget>().type.toBe<Locator.Point | Locator.Locator>()
    expect(pageHandle.mouse.drag({ x: 0, y: 0 }, { x: 100, y: 100 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.mouse.drag(Locator.css("#src"), { x: 100, y: 100 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.mouse.drag(Locator.css("#src"), Locator.css("#dst"))).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()

    // Browser & BrowserPool Layer transformers
    const configuredBrowserLayer = Chromium.layerLaunch().pipe(
      Browser.withDefaultContext({ viewport: { width: 1280, height: 800 } }),
      Browser.withContextSetup((ctx) => ctx.grantPermissions(["geolocation"])),
      Browser.withPageSetup((page) => page.onDialog(Dialog.autoDismiss))
    )
    expect(configuredBrowserLayer).type.toBe<
      Layer.Layer<
        Browser.Browser,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    const configuredPoolLayer = Chromium.layerPool().pipe(
      BrowserPool.withDefaultContext({ locale: "en-US" }),
      BrowserPool.withContextSetup((ctx) => ctx.addRoute(Intercept.block({ resourceType: "image" }))),
      BrowserPool.withPageSetup((page) => page.onEvent("console", Page.consoleLogger))
    )
    expect(configuredPoolLayer).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    // withContextSetup / withPageSetup exclude ROut provided by the underlying layer and propagate external deps
    const browserWithAuth = Layer.merge(Chromium.layerLaunch(), Layer.succeed(AuthTag, "tok")).pipe(
      Browser.withContextSetup((ctx) =>
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* ctx.setCookies([{ name: "auth", value: token, url: "https://example.com" }])
        })
      ),
      Browser.withPageSetup((page) =>
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* page.setExtraHeaders({ authorization: token })
        })
      )
    )
    expect(browserWithAuth).type.toBe<
      Layer.Layer<
        Browser.Browser | AuthTag,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()

    const poolWithAuthAndLogger = Layer.merge(Chromium.layerPool(), Layer.succeed(AuthTag, "tok")).pipe(
      BrowserPool.withContextSetup((ctx) =>
        Effect.gen(function*() {
          const token = yield* AuthTag
          yield* ctx.setCookies([{ name: "auth", value: token, url: "https://example.com" }])
        })
      ),
      BrowserPool.withPageSetup((page) =>
        Effect.gen(function*() {
          const token = yield* AuthTag
          const log = yield* LoggerTag
          yield* page.setExtraHeaders({ authorization: `${token}:${log}` })
        })
      )
    )
    expect(poolWithAuthAndLogger).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool | AuthTag,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | LoggerTag
      >
    >()

    // Chromium CDP escape hatches & fromCdp
    expect(Chromium.cdp(browserHandle)).type.toBe<Effect.Effect<CdpClient.CdpClient, BrowserError.BrowserError>>()
    expect(Chromium.cdpSession(pageHandle)).type.toBe<Effect.Effect<CdpClient.CdpSession, BrowserError.BrowserError>>()
    expect(Chromium.cdpSession(frameHandle)).type.toBe<Effect.Effect<CdpClient.CdpSession, BrowserError.BrowserError>>()
    expect(Chromium.fromCdp(cdpClient)).type.toBe<
      Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(Chromium.layerFromCdp()).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, CdpClient.CdpClient>
    >()
    expect(Chromium.send(pageHandle, CdpPage.bringToFront)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(Chromium.send(frameHandle, CdpPage.navigate, { url: "https://example.com" })).type.toBe<
      Effect.Effect<CdpPage.NavigateResult, BrowserError.BrowserError>
    >()
    expect(Chromium.send).type.not.toBeCallableWith(pageHandle, CdpPage.navigate)

    // Firefox BiDi escape hatches & fromBidi
    expect(Firefox.bidi(browserHandle)).type.toBe<Effect.Effect<BidiClient.BidiClient, BrowserError.BrowserError>>()
    expect(Firefox.bidiContext(pageHandle)).type.toBe<
      Effect.Effect<BidiBrowsingContext.BrowsingContext, BrowserError.BrowserError>
    >()
    expect(Firefox.bidiContext(frameHandle)).type.toBe<
      Effect.Effect<BidiBrowsingContext.BrowsingContext, BrowserError.BrowserError>
    >()
    expect(Firefox.fromBidi(bidiClient)).type.toBe<
      Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(Firefox.layerFromBidi()).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, BidiClient.BidiClient>
    >()
    expect(Firefox.send(pageHandle, BidiSession.status)).type.toBe<
      Effect.Effect<BidiSession.StatusResult, BrowserError.BrowserError>
    >()
    expect(Firefox.send(frameHandle, BidiSession.status)).type.toBe<
      Effect.Effect<BidiSession.StatusResult, BrowserError.BrowserError>
    >()

    // BrowserError.isReason dual narrowing & Effect.catchReason
    if (BrowserError.isReason(unknownValue, "TimeoutError")) {
      expect(unknownValue.reason).type.toBe<BrowserError.TimeoutError>()
    }
    if (BrowserError.isReason("StrictModeError")(unknownValue)) {
      expect(unknownValue.reason).type.toBe<BrowserError.StrictModeError>()
    }

    const handled = browserEffect.pipe(
      Effect.catchReason("BrowserError", "ProtocolError", (err) => {
        expect(err.code).type.toBe<string | number | undefined>()
        return Effect.void
      }),
      Effect.catchReason("BrowserError", "UnsupportedError", (err) => {
        expect(err.feature).type.toBe<string>()
        return Effect.void
      })
    )
    expect(handled).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
  })

  it("types data-first page.clock.withClock, Scope preservation, pool composition, and input rejections", () => {
    const dt = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
    const body: Effect.Effect<number, "custom-err", LoggerTag> = Effect.succeed(1)
    expect(pageHandle.clock.install()).type.toBe<Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>>()
    expect(pageHandle.clock.withClock(body)).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.clock.withClock(body, { time: dt, mode: "paused" })).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.clock.withClock(body, { time: new Date(), mode: "fixed" })).type.toBe<
      Effect.Effect<number, "custom-err" | BrowserError.BrowserError, LoggerTag>
    >()

    // Preserves outer Scope.Scope on inner effect
    const outerScoped: Effect.Effect<void, never, Scope.Scope | LoggerTag> = Effect.void
    expect(pageHandle.clock.withClock(outerScoped)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | LoggerTag>
    >()

    // Composes with BrowserPool.withPageSetup
    expect(BrowserPool.layerFromBrowser().pipe(BrowserPool.withPageSetup((page) => page.clock.install()))).type.toBe<
      Layer.Layer<BrowserPool.BrowserPool, never, Browser.Browser>
    >()

    // BrowserClock.TimeInput reuses DateTime.DateTime.Input
    expect<BrowserClock.TimeInput>().type.toBe<DateTime.DateTime.Input>()
    expect(pageHandle.clock.setTime({ year: 2026, month: 1, day: 15 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.clock.setTime({ epochMilliseconds: 1_700_000_000_000 })).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.clock.isInstalled).type.toBe<Effect.Effect<boolean>>()
    expect(pageHandle.clock.state).type.toBe<Effect.Effect<BrowserClock.ClockState, BrowserError.BrowserError>>()

    // Rejections (including data-last rejection for withClock)
    expect(pageHandle.clock.install).type.not.toBeCallableWith({ mode: "invalid" })
    expect(pageHandle.clock.withClock).type.not.toBeCallableWith()
    expect(pageHandle.clock.withClock).type.not.toBeCallableWith({ time: new Date(), mode: "fixed" })
    expect(pageHandle.clock.withClock).type.not.toBeCallableWith(body, { mode: "invalid" })
    expect(pageHandle.clock.setTime).type.not.toBeCallableWith(true)
    expect(pageHandle.clock.setTime).type.not.toBeCallableWith({ bad: true })
    expect(pageHandle.clock.adjust).type.not.toBeCallableWith({ bad: true })
    expect(pageHandle.clock.fastForward).type.not.toBeCallableWith({ bad: true })
  })

  it("types Downloads, FileChoosers, FileInput/FilePayload, and pure vs FileSystem-requiring operations", () => {
    // FileInput accepts string, ReadonlyArray<string>, FilePayload, ReadonlyArray<FilePayload>, [], and rejects mixed arrays
    const payload: Locator.FilePayload = {
      name: "report.csv",
      mimeType: "text/csv",
      buffer: new Uint8Array([1, 2, 3])
    }
    const input = Locator.css("input[type='file']")
    expect(pageHandle.setInputFiles(input, "/tmp/a.txt")).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.setInputFiles(input, ["/tmp/a.txt", "/tmp/b.txt"])).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()
    expect(pageHandle.setInputFiles(input, payload)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.setInputFiles(input, [payload])).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.setInputFiles(input, [])).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(pageHandle.setInputFiles).type.not.toBeCallableWith(input, ["/tmp/a.txt", payload])

    // page.expectEvent for download and fileChooser (data-first only)
    const trigger: Effect.Effect<void, "trigger-err", LoggerTag> = Effect.void
    expect(pageHandle.expectEvent(trigger, "download")).type.toBe<
      Effect.Effect<Download.Download, "trigger-err" | BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.expectEvent(trigger, "fileChooser")).type.toBe<
      Effect.Effect<FileChooser.FileChooser, "trigger-err" | BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("download")
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("fileChooser")

    // page.withDownload data-first inference + E and R propagation
    const dlHandler = (dl: Download.Download): Effect.Effect<string, "handler-err", AuthTag> =>
      Effect.as(AuthTag, dl.suggestedFilename)
    expect(pageHandle.withDownload(trigger, dlHandler)).type.toBe<
      Effect.Effect<string, "trigger-err" | "handler-err" | BrowserError.BrowserError, LoggerTag | AuthTag>
    >()
    expect(pageHandle.withDownload(trigger, dlHandler, { timeout: "5 seconds" })).type.toBe<
      Effect.Effect<string, "trigger-err" | "handler-err" | BrowserError.BrowserError, LoggerTag | AuthTag>
    >()
    expect(pageHandle.withDownload).type.not.toBeCallableWith(dlHandler)
    expect(pageHandle.withDownload).type.not.toBeCallableWith(dlHandler, { timeout: "5 seconds" })

    // page.withFileChooser data-first inference: FileInput shorthand -> void vs handler -> B
    expect(pageHandle.withFileChooser(trigger, payload)).type.toBe<
      Effect.Effect<void, "trigger-err" | BrowserError.BrowserError, LoggerTag>
    >()
    expect(pageHandle.withFileChooser(trigger, ["/tmp/a.txt"], { timeout: "2 seconds" })).type.toBe<
      Effect.Effect<void, "trigger-err" | BrowserError.BrowserError, LoggerTag>
    >()
    const fcHandler = (fc: FileChooser.FileChooser): Effect.Effect<boolean, "fc-err", AuthTag> =>
      Effect.as(AuthTag, fc.isMultiple)
    expect(pageHandle.withFileChooser(trigger, fcHandler)).type.toBe<
      Effect.Effect<boolean, "trigger-err" | "fc-err" | BrowserError.BrowserError, LoggerTag | AuthTag>
    >()
    expect(pageHandle.withFileChooser(trigger, fcHandler, { timeout: "2 seconds" })).type.toBe<
      Effect.Effect<boolean, "trigger-err" | "fc-err" | BrowserError.BrowserError, LoggerTag | AuthTag>
    >()
    expect(pageHandle.withFileChooser).type.not.toBeCallableWith(["/tmp/a.txt"], { timeout: "2 seconds" })
    expect(pageHandle.withFileChooser).type.not.toBeCallableWith(fcHandler)
    expect(pageHandle.withFileChooser).type.not.toBeCallableWith(trigger, ["/tmp/a.txt", payload])

    // Pure ops (R = never) vs disk-I/O ops (R = FileSystem.FileSystem)
    expect(downloadHandle.path).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()
    expect(downloadHandle.failure).type.toBe<
      Effect.Effect<Option.Option<BrowserError.DownloadError>, BrowserError.BrowserError>
    >()
    expect(downloadHandle.cancel).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(fileChooserHandle.setFiles(payload)).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(fileChooserHandle.setFiles(["/tmp/a.txt"])).type.toBe<Effect.Effect<void, BrowserError.BrowserError>>()
    expect(fileChooserHandle.setFiles).type.not.toBeCallableWith(["/tmp/a.txt", payload])

    expect(downloadHandle.bytes).type.toBe<
      Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(downloadHandle.text).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(downloadHandle.stream).type.toBe<
      Stream.Stream<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(downloadHandle.saveAs("/tmp/out.csv")).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
    >()
    expect(downloadHandle.remove).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
    >()

    // BrowserError.isReason("DownloadError") narrowing
    if (BrowserError.isReason(unknownValue, "DownloadError")) {
      expect(unknownValue.reason).type.toBe<BrowserError.DownloadError>()
    }
    if (BrowserError.isReason("DownloadError")(unknownValue)) {
      expect(unknownValue.reason).type.toBe<BrowserError.DownloadError>()
    }
  })

  it("types BloodBrowser, TinyBrowser, Firefox, and Chromium symmetry and API contract refinements", () => {
    expect(BloodBrowser.launch({ processPerPage: true, env: { SECRET: Redacted.make("value") } })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(BloodBrowser.launchCdp({ env: { SECRET: Redacted.make("value") } })).type.toBe<
      Effect.Effect<
        CdpClient.CdpClient,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(BloodBrowser.connect("http://127.0.0.1:9222", { token: Redacted.make("s3cret") })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
      >
    >()
    expect(BloodBrowser.makeWebSocket("ws://127.0.0.1:9222", { token: "s3cret" })).type.toBe<
      Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor>
    >()
    expect(BloodBrowser.fromCdp(cdpClient)).type.toBe<
      Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope>
    >()
    expect(BloodBrowser.layerFromCdp()).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, CdpClient.CdpClient>
    >()
    expect(BloodBrowser.layerLaunch({ env: { SECRET: Redacted.make("value") } })).type.toBe<
      Layer.Layer<
        Browser.Browser,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(BloodBrowser.layerLaunchCdp()).type.toBe<
      Layer.Layer<
        CdpClient.CdpClient,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(BloodBrowser.layerConnect("http://127.0.0.1:9222", { token: Redacted.make("s3cret") })).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, HttpClient.HttpClient | Socket.WebSocketConstructor>
    >()
    expect(BloodBrowser.layerWebSocket("ws://127.0.0.1:9222", { token: "s3cret" })).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    expect(BloodBrowser.layerPool({ max: 2, processPerPage: true })).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(BloodBrowser.cdp).type.toBe<typeof Chromium.cdp>()
    expect(BloodBrowser.cdpSession).type.toBe<typeof Chromium.cdpSession>()
    expect(BloodBrowser.send).type.toBe<typeof Chromium.send>()
    expect(BloodBrowser.cdp(browserHandle)).type.toBe<
      Effect.Effect<CdpClient.CdpClient, BrowserError.BrowserError>
    >()
    expect(BloodBrowser.cdpSession(pageHandle)).type.toBe<
      Effect.Effect<CdpClient.CdpSession, BrowserError.BrowserError>
    >()
    expect(BloodBrowser.send(pageHandle, CdpPage.bringToFront)).type.toBe<
      Effect.Effect<void, BrowserError.BrowserError>
    >()

    expect(TinyBrowser.launch({ env: { SECRET: Redacted.make("value") } })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()
    expect(TinyBrowser.connect("http://127.0.0.1:41234", { headers: [["x-key", Redacted.make("k")]] })).type.toBe<
      Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor>
    >()
    expect(TinyBrowser.makeWebSocket("ws://127.0.0.1:41234/session")).type.toBe<
      Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor>
    >()
    expect(TinyBrowser.layerLaunch({ env: { SECRET: Redacted.make("value") } })).type.toBe<
      Layer.Layer<
        Browser.Browser,
        BrowserError.BrowserError,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()
    expect(TinyBrowser.layerConnect("http://127.0.0.1:41234", { headers: [["x-key", Redacted.make("k")]] })).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    expect(TinyBrowser.layerWebSocket("ws://127.0.0.1:41234/session")).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    expect(TinyBrowser.layerPool({ max: 2 })).type.toBe<
      Layer.Layer<
        BrowserPool.BrowserPool,
        never,
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()
    expect(TinyBrowser.bidi).type.toBe<typeof Firefox.bidi>()
    expect(TinyBrowser.bidiContext).type.toBe<typeof Firefox.bidiContext>()
    expect(TinyBrowser.send).type.toBe<typeof Firefox.send>()
    expect(TinyBrowser.bidi(browserHandle)).type.toBe<
      Effect.Effect<BidiClient.BidiClient, BrowserError.BrowserError>
    >()
    expect(TinyBrowser.bidiContext(pageHandle)).type.toBe<
      Effect.Effect<BidiBrowsingContext.BrowsingContext, BrowserError.BrowserError>
    >()
    expect(TinyBrowser.send(pageHandle, BidiSession.status)).type.toBe<
      Effect.Effect<BidiSession.StatusResult, BrowserError.BrowserError>
    >()

    const ffConnectOpts: Firefox.ConnectOptions = { headers: [["authorization", Redacted.make("Bearer t")]] }
    expect(Firefox.layerConnect(Effect.succeed("http://127.0.0.1:9222"), ffConnectOpts)).type.toBe<
      Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor>
    >()
    const chrConnectOpts: Chromium.ConnectOptions = {
      headers: [["authorization", Redacted.make("Bearer t")]],
      protocols: ["cdp"]
    }
    expect(Chromium.connect(Effect.succeed("http://127.0.0.1:9222"), chrConnectOpts)).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
      >
    >()
    expect(Chromium.launch({ env: { SECRET: Redacted.make("s") }, forceKillAfter: "5 seconds" })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(Firefox.launch({ env: { SECRET: Redacted.make("s") }, forceKillAfter: "5 seconds" })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()
    expect(BloodBrowser.launch({ forceKillAfter: "5 seconds" })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
      >
    >()
    expect(TinyBrowser.launch({ forceKillAfter: "5 seconds" })).type.toBe<
      Effect.Effect<
        Browser.Browser,
        BrowserError.BrowserError,
        Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
      >
    >()

    // Guards
    const unknownVal: unknown = null
    if (Browser.isBrowser(unknownVal)) {
      expect(unknownVal).type.toBe<Browser.Browser>()
    }
    if (Browser.isSessions(unknownVal)) {
      expect(unknownVal).type.toBe<Browser.Sessions<any>>()
    }
    if (BrowserContext.isBrowserContext(unknownVal)) {
      expect(unknownVal).type.toBe<BrowserContext.BrowserContext>()
    }
    if (Page.isPage(unknownVal)) {
      expect(unknownVal).type.toBe<Page.Page>()
    }
    if (Page.isTabs(unknownVal)) {
      expect(unknownVal).type.toBe<Page.Tabs>()
    }
    if (Frame.isFrame(unknownVal)) {
      expect(unknownVal).type.toBe<Frame.Frame>()
    }
    if (Locator.isLocator(unknownVal)) {
      expect(unknownVal).type.toBe<Locator.Locator>()
    }
    if (Download.isDownload(unknownVal)) {
      expect(unknownVal).type.toBe<Download.Download>()
    }
    if (FileChooser.isFileChooser(unknownVal)) {
      expect(unknownVal).type.toBe<FileChooser.FileChooser>()
    }

    // page.selectOption accepts arrays of objects/strings and rejects empty {}
    const select = Locator.css("select")
    expect(pageHandle.selectOption(select, [{ label: "One" }, { index: 1 }, "two"])).type.toBe<
      Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
    >()
    expect(pageHandle.selectOption).type.not.toBeCallableWith(select, {})
    expect(pageHandle.selectOption).type.not.toBeCallableWith(select, [{}])

    // page.evaluate(locator, fn) preserves Element inference when DOM lib is present
    expect(
      pageHandle.evaluate(select, (el) => {
        expect(el).type.toBe<Element>()
        return el.tagName
      })
    ).type.toBe<Effect.Effect<string, BrowserError.BrowserError>>()

    // waitForFunction narrows out falsy primitives with R = never
    expect(pageHandle.waitForFunction(() => Math.random() > 0.5)).type.toBe<
      Effect.Effect<true, BrowserError.BrowserError>
    >()
    expect(frameHandle.waitForFunction((): "" | "ready" | false | 0 | 0n | null | undefined => "ready")).type.toBe<
      Effect.Effect<"ready", BrowserError.BrowserError>
    >()
    expect(pageHandle.waitForFunction((): string | false => "ok")).type.toBe<
      Effect.Effect<string, BrowserError.BrowserError>
    >()
    expect(pageHandle.waitForFunction((): unknown => 1)).type.toBe<
      Effect.Effect<{}, BrowserError.BrowserError>
    >()

    // ignoreHttpsErrors casing
    const ctxOpts: BrowserContext.ContextOptions = { ignoreHttpsErrors: true }
    void ctxOpts
    expect(BrowserContext.layer).type.not.toBeCallableWith({ ignoreHTTPSErrors: true })

    // page.expectEvent supports { timeout }, optional options variable, and refinements (data-first only)
    const maybeTimeoutOpts: { readonly timeout?: "1 second" | undefined } | undefined = undefined
    expect(pageHandle.expectEvent(Effect.void, "console", { timeout: "2 seconds" })).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError>
    >()
    expect(pageHandle.expectEvent(Effect.void, "console", maybeTimeoutOpts)).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError>
    >()
    expect(pageHandle.expectEvent(Effect.void, "console", undefined, { timeout: "2 seconds" })).type.toBe<
      Effect.Effect<Page.ConsoleMessage, BrowserError.BrowserError>
    >()
    expect(
      pageHandle.expectEvent(
        Effect.void,
        "console",
        (m): m is Page.ConsoleMessage & { readonly type: "error" } => m.type === "error",
        { timeout: "2 seconds" }
      )
    ).type.toBe<
      Effect.Effect<Page.ConsoleMessage & { readonly type: "error" }, BrowserError.BrowserError>
    >()
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("console", { timeout: "2 seconds" })
    expect(pageHandle.expectEvent).type.not.toBeCallableWith("console", maybeTimeoutOpts)
  })

  it("types BrowserContext cookie interop and context-synced HttpClient helpers", () => {
    const check = (
      ctx: BrowserContext.BrowserContext,
      client: HttpClient.HttpClient,
      cookies: ReadonlyArray<BrowserContext.Cookie>,
      effectCookies: Cookies.Cookies
    ) => {
      expect(ctx.baseUrl).type.toBe<string | undefined>()
      expect(ctx.request).type.toBe<
        HttpClient.HttpClient.With<HttpClientError.HttpClientError, HttpClient.HttpClient>
      >()

      expect(BrowserContext.cookiesToEffect(cookies)).type.toBe<ReadonlyArray<Cookies.Cookie>>()
      expect(BrowserContext.cookiesFromEffect(effectCookies, { url: "https://example.com" })).type.toBe<
        ReadonlyArray<BrowserContext.SetCookieInput>
      >()
      expect(BrowserContext.storageStateFromCookies(effectCookies)).type.toBe<BrowserContext.StorageState>()
      expect(BrowserContext.cookieHeader(ctx, "https://example.com")).type.toBe<
        Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
      >()

      // wrapHttpClient data-first & data-last
      expect(BrowserContext.wrapHttpClient(client, ctx)).type.toBe<HttpClient.HttpClient>()
      expect(client.pipe(BrowserContext.wrapHttpClient(ctx, { maxRedirects: 5, syncCookies: false }))).type.toBe<
        HttpClient.HttpClient
      >()

      // httpClient & layerHttpClient overloads (explicit context vs ambient BrowserContext)
      expect(BrowserContext.httpClient(ctx)).type.toBe<
        Effect.Effect<HttpClient.HttpClient, never, HttpClient.HttpClient>
      >()
      expect(BrowserContext.httpClient()).type.toBe<
        Effect.Effect<HttpClient.HttpClient, never, BrowserContext.BrowserContext | HttpClient.HttpClient>
      >()
      expect(BrowserContext.layerHttpClient(ctx)).type.toBe<
        Layer.Layer<HttpClient.HttpClient, never, HttpClient.HttpClient>
      >()
      expect(BrowserContext.layerHttpClient()).type.toBe<
        Layer.Layer<HttpClient.HttpClient, never, BrowserContext.BrowserContext | HttpClient.HttpClient>
      >()

      // captureStorageState preserves custom error & service requirements alongside HttpClient
      expect(
        BrowserContext.captureStorageState(
          (c) =>
            Effect.gen(function*() {
              yield* LoggerTag
              return yield* c.post("/login")
            }),
          { baseUrl: "https://example.com" }
        )
      ).type.toBe<
        Effect.Effect<BrowserContext.StorageState, HttpClientError.HttpClientError, LoggerTag | HttpClient.HttpClient>
      >()
    }
    void check
  })
})
