import { Context, Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Socket from "effect/socket/Socket"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserContext, BrowserError, Dialog, Frame, Intercept, Locator, Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import * as Emulation from "kurogo/cdp-protocol/Emulation"
import * as CdpClient from "kurogo/cdp/CdpClient"
import * as CdpError from "kurogo/cdp/CdpError"
import * as CdpTransport from "kurogo/cdp/CdpTransport"
import { Fixture, Spec } from "kurogo/testing"
import {
  expectBrowserReason,
  type HeldCdpReply,
  makeCdpFrameTree,
  makeCdpNavigationHandler,
  makeControllableBidiBrowser,
  makeControllableCdpBrowser,
  makeMockBrowser,
  makeMockWebSocketLayer
} from "./fixtures.ts"

const makeNavigationHandler = (
  onNavigate?: (url: string, cmd: { readonly params?: Record<string, unknown> | undefined }) => void
) => makeCdpNavigationHandler(onNavigate !== undefined ? { onNavigate } : undefined)

const getBrowserVersion = Effect.flatMap(Browser.Browser, (browser) => browser.version)

export default Spec.suite("Browser & BrowserContext", [
  Spec.test("manages scoped incognito context, page defaults, explicit CDP escape hatches, and LIFO cleanup", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.title")) {
            return { result: { result: { type: "string", value: "Mock Title" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        Assert.isTrue(Browser.isBrowser(browser))

        const ver = yield* browser.version
        Assert.strictEquals(ver.product, "Chrome/132.0.0.0")

        yield* Effect.scoped(
          Effect.gen(function*() {
            const ctx = yield* browser.newContext({
              viewport: { width: 1280, height: 800, deviceScaleFactor: 2 },
              userAgent: "CustomAgent/1.0",
              locale: "de-DE",
              timezoneId: "Europe/Berlin",
              colorScheme: "dark",
              extraHeaders: { "X-Test": "1" },
              proxy: { server: "http://proxy.internal:8080", bypass: ["localhost", "*.internal"] },
              ignoreHttpsErrors: true,
              offline: true,
              permissions: ["camera", "accelerometer", "gyroscope"]
            })
            Assert.isTrue(BrowserContext.isBrowserContext(ctx))
            Assert.strictEquals(ctx.id, "ctx-1")

            yield* Effect.scoped(
              Effect.gen(function*() {
                const page = yield* ctx.newPage
                const frame = page.mainFrame
                Assert.isTrue(Page.isPage(page))
                Assert.isTrue(Frame.isFrame(frame))
                Assert.strictEquals(page.id, frame.id)

                // Explicit CDP escape hatches via Chromium.cdp, Chromium.cdpSession, and Chromium.send
                const rootCdp = yield* Chromium.cdp(browser)
                Assert.isUndefined(rootCdp.sessionId)
                const frameCdp = yield* Chromium.cdpSession(page)
                Assert.defined(frameCdp.sessionId)
                yield* Chromium.send(page, Emulation.setTimezoneOverride, { timezoneId: "UTC" })

                const pageInfos = yield* ctx.pages
                Assert.strictEquals(pageInfos.length, 1)
                Assert.strictEquals(pageInfos[0]?.id, page.id)
                Assert.strictEquals(pageInfos[0]?.title, "Mock Title")
              })
            )

            const defaultCtxInfo = yield* Effect.gen(function*() {
              const defaultCtx = yield* BrowserContext.BrowserContext
              Assert.isUndefined(defaultCtx.id)
              Assert.isTrue(defaultCtx.isDefault)
              Assert.strictEquals(defaultCtx.browser, browser)
              return yield* browser.contexts
            }).pipe(Effect.provide(BrowserContext.layerDefault))

            Assert.strictEquals(defaultCtxInfo.length, 2)
            Assert.isTrue(defaultCtxInfo.some((c) => c.isDefault && c.id === undefined))
            Assert.isTrue(defaultCtxInfo.some((c) => !c.isDefault && c.id === "ctx-1"))
          })
        )
      }).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const methods = cmds.map((c) => c.method)

      Assert.contains(methods, "Target.createBrowserContext")
      Assert.contains(methods, "Browser.grantPermissions")
      const createCtxCmd = cmds.find((c) => c.method === "Target.createBrowserContext")
      Assert.strictEquals(createCtxCmd?.params?.proxyServer, "http://proxy.internal:8080")
      Assert.strictEquals(createCtxCmd?.params?.proxyBypassList, "localhost;*.internal")
      const initGrantCmd = cmds.find((c) => c.method === "Browser.grantPermissions")
      Assert.equals(initGrantCmd?.params?.permissions, ["videoCapture", "sensors"])
      Assert.contains(methods, "Emulation.setDeviceMetricsOverride")
      Assert.contains(methods, "Emulation.setUserAgentOverride")
      Assert.contains(methods, "Emulation.setTimezoneOverride")
      Assert.contains(methods, "Emulation.setEmulatedMedia")
      Assert.contains(methods, "Network.setExtraHTTPHeaders")
      Assert.contains(methods, "Security.setIgnoreCertificateErrors")
      Assert.contains(methods, "Network.emulateNetworkConditions")

      // Cleanup order: page closed before browser context disposed
      const closeTargetIdx = methods.lastIndexOf("Target.closeTarget")
      const disposeCtxIdx = methods.lastIndexOf("Target.disposeBrowserContext")
      Assert.greaterThan(closeTargetIdx, -1)
      Assert.greaterThan(disposeCtxIdx, closeTargetIdx)

      // Escape hatch call used page's sessionId
      const utcOverride = cmds.find(
        (c) => c.method === "Emulation.setTimezoneOverride" && c.params?.timezoneId === "UTC"
      )
      Assert.defined(utcOverride?.sessionId)
    })),

  Spec.test("browser.newPage creates a scoped isolated context + page and unwraps Redacted headers", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* browser.newPage({
            viewport: { width: 1024, height: 768 },
            extraHeaders: { authorization: Redacted.make("Bearer ctx-secret") }
          })
          const frame = page.mainFrame
          Assert.isTrue(Page.isPage(page))
          Assert.isTrue(Frame.isFrame(frame))
          Assert.strictEquals(page.context.id, "ctx-1")

          yield* page.setExtraHeaders({ "x-api-key": Redacted.make("page-secret") })
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const methods = cmds.map((c) => c.method)

      Assert.contains(methods, "Target.createBrowserContext")
      Assert.contains(methods, "Target.createTarget")
      const headerCmds = cmds.filter((c) => c.method === "Network.setExtraHTTPHeaders")
      Assert.strictEquals(headerCmds.length, 2)
      Assert.equals(headerCmds[0].params?.headers, { authorization: "Bearer ctx-secret" })
      Assert.equals(headerCmds[1].params?.headers, { "x-api-key": "page-secret" })

      const closeTargetIdx = methods.lastIndexOf("Target.closeTarget")
      const disposeCtxIdx = methods.lastIndexOf("Target.disposeBrowserContext")
      Assert.greaterThan(closeTargetIdx, -1)
      Assert.greaterThan(disposeCtxIdx, closeTargetIdx)
    })),

  Spec.test("reads, filters, sets, and selectively clears cookies and permissions on BrowserContext", () =>
    Effect.gen(function*() {
      let storedCookies: Array<Record<string, unknown>> = [
        {
          name: "session",
          value: "abc",
          domain: ".example.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true
        },
        {
          name: "prefs",
          value: "dark",
          domain: "other.test",
          path: "/app",
          expires: 1893456000,
          httpOnly: false,
          secure: false
        }
      ]

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Storage.getCookies") {
          return { result: { cookies: storedCookies } }
        }
        if (cmd.method === "Storage.clearCookies") {
          storedCookies = []
          return { result: {} }
        }
        if (cmd.method === "Storage.setCookies") {
          const incoming = (cmd.params?.cookies as Array<Record<string, unknown>>) ?? []
          storedCookies = [...storedCookies, ...incoming]
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          const all = yield* ctx.cookies()
          Assert.strictEquals(all.length, 2)
          Assert.isUndefined(all[0].expires)
          Assert.strictEquals(all[1].expires, 1893456000)

          const filtered = yield* ctx.cookies(["https://sub.example.com/page"])
          Assert.equals(filtered.map((c) => c.name), ["session"])

          yield* ctx.clearCookies({ domain: "other.test" })
          const afterClear = yield* ctx.cookies()
          Assert.equals(afterClear.map((c) => c.name), ["session"])

          yield* ctx.setCookies([
            { name: "token", value: Redacted.make("redacted-cookie-val"), domain: ".example.com", path: "/" }
          ])
          const withSecret = yield* ctx.cookies()
          const secretCookie = withSecret.find((c) => c.name === "token")
          Assert.strictEquals(secretCookie?.value, "redacted-cookie-val")

          yield* ctx.grantPermissions(
            ["clipboard-read", "clipboard-write", "accelerometer", "gyroscope", "toString"],
            { origin: "https://example.com" }
          )
          yield* ctx.clearPermissions
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const grantCmd = cmds.find((c) => c.method === "Browser.grantPermissions")
      Assert.equals(grantCmd?.params?.permissions, [
        "clipboardReadWrite",
        "clipboardSanitizedWrite",
        "sensors",
        "toString"
      ])
      Assert.defined(cmds.find((c) => c.method === "Browser.resetPermissions"))
    })),

  Spec.test("normalizes CdpError and supports BrowserError.isTransient and BrowserError.isReason", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Browser.getVersion") {
          return { error: { code: -32601, message: "Browser.getVersion unavailable" } }
        }
        return undefined
      })

      const reason = yield* getBrowserVersion.pipe(
        Effect.provide(mock.layer),
        expectBrowserReason("ProtocolError")
      )
      Assert.strictEquals(reason.method, "Browser.getVersion")
      Assert.strictEquals(reason.code, -32601)
      Assert.isTrue(CdpError.isCdpError(reason.cause))

      const recoveredCatchReason = yield* getBrowserVersion.pipe(
        Effect.provide(mock.layer),
        Effect.catchReason("BrowserError", "ProtocolError", (err) => Effect.succeed(err.code))
      )
      Assert.strictEquals(recoveredCatchReason, -32601)

      // BrowserError.isReason works with Effect.catchIf and narrows error.reason
      const recoveredIsReason = yield* getBrowserVersion.pipe(
        Effect.provide(mock.layer),
        Effect.catchIf(BrowserError.isReason("ProtocolError"), (err) => Effect.succeed(err.reason.method))
      )
      Assert.strictEquals(recoveredIsReason, "Browser.getVersion")

      // BrowserError.isTransient and direct data-first BrowserError.isReason
      const timeoutErr = new BrowserError.BrowserError({
        reason: new BrowserError.TimeoutError({ operation: "click" })
      })
      const transportErr = new BrowserError.BrowserError({
        reason: new BrowserError.TransportError({ description: "socket closed" })
      })
      const navErr = new BrowserError.BrowserError({
        reason: new BrowserError.NavigationError({ url: "https://example.com" })
      })
      const strictErr = new BrowserError.BrowserError({
        reason: new BrowserError.StrictModeError({ selector: "button", count: 2 })
      })
      const closedErr = new BrowserError.BrowserError({
        reason: new BrowserError.ClosedError({ target: "page" })
      })
      const evalErr = new BrowserError.BrowserError({
        reason: new BrowserError.EvaluationError({ text: "ReferenceError" })
      })

      Assert.isTrue(BrowserError.isTransient(timeoutErr))
      Assert.isTrue(BrowserError.isTransient(transportErr))
      Assert.isTrue(BrowserError.isTransient(navErr))
      Assert.isFalse(BrowserError.isTransient(strictErr))
      Assert.isFalse(BrowserError.isTransient(closedErr))
      Assert.isFalse(BrowserError.isTransient(evalErr))
      Assert.isFalse(BrowserError.isTransient(new Error("not a browser error")))

      Assert.isTrue(BrowserError.isReason(timeoutErr, "TimeoutError"))
      Assert.isFalse(BrowserError.isReason(timeoutErr, "TransportError"))
      Assert.isFalse(BrowserError.isReason("not an error", "TimeoutError"))
    })),

  Spec.test("normalizes TransportError, HttpError, ValidationError, ClosedError, and TimeoutError from CDP", () =>
    Effect.gen(function*() {
      // 1. TransportError (with closeCode)
      const failingMock = yield* makeControllableCdpBrowser((cmd, { fail }) => {
        if (cmd.method === "Browser.getVersion") {
          fail(
            new CdpError.CdpError({
              reason: new CdpError.TransportError({ description: "socket dropped", closeCode: 1006 })
            })
          )
        }
      })
      const transportErr = yield* getBrowserVersion.pipe(
        Effect.provide(failingMock.layer),
        expectBrowserReason("TransportError")
      )
      Assert.strictEquals(transportErr.closeCode, 1006)
      Assert.isTrue(CdpError.isCdpError(transportErr.cause))

      // 2. HttpError -> TransportError, and ValidationError -> ProtocolError via Chromium.layerConnect
      const noopWsLayer = Layer.succeed(Socket.WebSocketConstructor, () => {
        throw new Error("should not connect")
      })
      const http404Client = HttpClient.make((req) =>
        Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Not Found", { status: 404 })))
      )
      const httpErr = yield* getBrowserVersion.pipe(
        Effect.provide(
          Chromium.layerConnect("http://127.0.0.1:9222").pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, http404Client)),
            Layer.provide(noopWsLayer)
          )
        ),
        expectBrowserReason("TransportError")
      )
      Assert.isTrue(CdpError.isCdpError(httpErr.cause))

      const invalidJsonClient = HttpClient.make((req) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response(JSON.stringify({ Browser: 123 }), {
              status: 200,
              headers: { "content-type": "application/json" }
            })
          )
        )
      )
      const validationErr = yield* getBrowserVersion.pipe(
        Effect.provide(
          Chromium.layerConnect("http://127.0.0.1:9222").pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, invalidJsonClient)),
            Layer.provide(noopWsLayer)
          )
        ),
        expectBrowserReason("ProtocolError")
      )
      Assert.isTrue(CdpError.isCdpError(validationErr.cause))

      // 3. ClosedError (browser-level and page/session-level)
      const closedMock = yield* makeControllableCdpBrowser((cmd, { fail }) => {
        if (cmd.method === "Browser.getVersion") {
          fail(new CdpError.CdpError({ reason: new CdpError.ClosedError({ description: "gone" }) }))
        } else if (cmd.method === "Page.bringToFront") {
          fail(
            new CdpError.CdpError({
              reason: new CdpError.ClosedError({ sessionId: cmd.sessionId ?? "session-1", description: "detached" })
            })
          )
        }
      })
      yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const browserClosed = yield* browser.version.pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(browserClosed.target, "browser")
        Assert.isTrue(CdpError.isCdpError(browserClosed.cause))

        const pageClosed = yield* Effect.scoped(
          Effect.gen(function*() {
            const page = yield* browser.newPage()
            return yield* page.bringToFront
          })
        ).pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(pageClosed.target, "page")
        Assert.isTrue(CdpError.isCdpError(pageClosed.cause))
      }).pipe(Effect.provide(closedMock.layer))

      // 4. TimeoutError from CdpClient timeout
      const hangingMock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
        if (cmd.method === "Browser.getVersion") {
          hold()
        }
      })
      const timeoutFiber = yield* getBrowserVersion.pipe(
        Effect.provide(
          Chromium.layerFromCdp().pipe(
            Layer.provide(CdpClient.layer({ timeout: "25 millis" })),
            Layer.provide(Layer.succeed(CdpTransport.CdpTransport, hangingMock.transport))
          )
        ),
        expectBrowserReason("TimeoutError"),
        Effect.forkChild
      )
      yield* TestClock.adjust("50 millis")
      const timeoutReason = yield* Fiber.join(timeoutFiber)
      Assert.strictEquals(timeoutReason.operation, "Browser.getVersion")
      Assert.isTrue(CdpError.isCdpError(timeoutReason.cause))
    })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),

  Spec.test("connects via Chromium.layerConnect using HTTP /json/version discovery", () =>
    Effect.gen(function*() {
      let requestedHttpUrl = ""
      let connectedWsUrl = ""

      const httpClient = HttpClient.make((req) => {
        requestedHttpUrl = req.url
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response(
              JSON.stringify({
                Browser: "Chrome/132.0.0.0",
                "Protocol-Version": "1.3",
                webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc"
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          )
        )
      })

      const wsLayer = makeMockWebSocketLayer(
        (data, { sendMessage }) => {
          const cmd = JSON.parse(data) as { id: number; method: string }
          const result = cmd.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/Remote",
              revision: "@999",
              userAgent: "Remote",
              jsVersion: "13"
            }
            : {}
          sendMessage({ id: cmd.id, result })
        },
        {
          onConnect: (url) => {
            connectedWsUrl = url
          }
        }
      )

      const ver = yield* getBrowserVersion.pipe(
        Effect.provide(
          Chromium.layerConnect("http://127.0.0.1:9222").pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
            Layer.provide(wsLayer)
          )
        )
      )

      Assert.strictEquals(requestedHttpUrl, "http://127.0.0.1:9222/json/version")
      Assert.strictEquals(connectedWsUrl, "ws://127.0.0.1:9222/devtools/browser/abc")
      Assert.strictEquals(ver.product, "Chrome/Remote")

      // Also verify LaunchError when discovery omits webSocketDebuggerUrl
      const missingWsClient = HttpClient.make((req) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response(JSON.stringify({ Browser: "Chrome", "Protocol-Version": "1.3" }), { status: 200 })
          )
        )
      )
      const err = yield* getBrowserVersion.pipe(
        Effect.provide(
          Chromium.layerConnect("http://127.0.0.1:9222").pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, missingWsClient)),
            Layer.provide(wsLayer)
          )
        ),
        expectBrowserReason("LaunchError")
      )
      Assert.includes(err.description, "webSocketDebuggerUrl")
    })),

  Spec.test("cleans up partially acquired browser contexts and targets immediately on failure", () =>
    Effect.gen(function*() {
      let failPermissions = true
      let failAttach = true
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Browser.grantPermissions" && failPermissions) {
          return { error: { code: -32000, message: "grantPermissions failed" } }
        }
        if (cmd.method === "Target.attachToTarget" && failAttach) {
          return { error: { code: -32000, message: "attachToTarget failed" } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        // 1. browser.newContext fails after Target.createBrowserContext succeeds -> disposes immediately
        const ctxErr = yield* Effect.scoped(browser.newContext({ permissions: ["geolocation"] })).pipe(
          expectBrowserReason("ProtocolError")
        )
        Assert.strictEquals(ctxErr.code, -32000)

        const cmdsAfterCtxFail = yield* mock.sentCommands
        Assert.defined(
          cmdsAfterCtxFail.find((c) =>
            c.method === "Target.disposeBrowserContext" && c.params?.browserContextId === "ctx-1"
          )
        )

        // 2. ctx.newPage fails during attach -> closes target immediately and only once
        failPermissions = false
        yield* Effect.scoped(
          Effect.gen(function*() {
            const ctx = yield* browser.newContext()
            const pageErr = yield* Effect.scoped(ctx.newPage).pipe(expectBrowserReason("ProtocolError"))
            Assert.strictEquals(pageErr.code, -32000)

            const cmdsAfterPageFail = yield* mock.sentCommands
            const closeCmdsBeforeExit = cmdsAfterPageFail.filter(
              (c) => c.method === "Target.closeTarget" && c.params?.targetId === "target-1"
            )
            Assert.strictEquals(closeCmdsBeforeExit.length, 1)
            failAttach = false
          })
        )
      }).pipe(Effect.provide(mock.layer))

      const allCmds = yield* mock.sentCommands
      const target1Closes = allCmds.filter(
        (c) => c.method === "Target.closeTarget" && c.params?.targetId === "target-1"
      )
      Assert.strictEquals(target1Closes.length, 1)
    })),

  Spec.test("fails with ClosedError when reusing captured handles after page, context, browser, or frame closes", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      let leakedBrowser!: Browser.Browser
      yield* Effect.gen(function*() {
        leakedBrowser = yield* Browser.Browser

        // Capture a child frame, then detach it -> target: "frame"
        let leakedPage!: Page.Page
        yield* Effect.scoped(
          Effect.gen(function*() {
            leakedPage = yield* leakedBrowser.newPage()
            const mainFrame = leakedPage.mainFrame
            const mainId = mainFrame.id
            const sessionId = mock.sessionForTarget(mainId)
            mock.pushEvent(
              "Page.frameAttached",
              { frameId: "child-frame-1", parentFrameId: mainId },
              sessionId
            )
            let childInfos = yield* mainFrame.children
            while (childInfos.length === 0) {
              yield* Effect.yieldNow
              childInfos = yield* mainFrame.children
            }
            Assert.strictEquals(childInfos[0]?.id, "child-frame-1")

            const childFrame = yield* leakedPage.childFrame(0)
            const parentSession = yield* Chromium.cdpSession(leakedPage)
            const childSession = yield* Chromium.cdpSession(childFrame)
            Assert.strictEquals(childSession, parentSession)

            // Detach child frame -> target: "frame"
            mock.pushEvent("Page.frameDetached", { frameId: "child-frame-1", reason: "remove" }, sessionId)
            while ((yield* mainFrame.children).length > 0) {
              yield* Effect.yieldNow
            }
            const frameErr = yield* childFrame.evaluate(() => 1).pipe(
              expectBrowserReason("ClosedError")
            )
            Assert.strictEquals(frameErr.target, "frame")
          })
        )

        // Reusing captured page after scope exited -> target: "page"
        const pageTitleErr = yield* leakedPage.title.pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(pageTitleErr.target, "page")
        const pageLocErr = yield* leakedPage.count(Locator.css("a")).pipe(
          expectBrowserReason("ClosedError")
        )
        Assert.strictEquals(pageLocErr.target, "page")
        const pageKeyErr = yield* leakedPage.keyboard.press("Enter").pipe(
          expectBrowserReason("ClosedError")
        )
        Assert.strictEquals(pageKeyErr.target, "page")

        // Capture context + page inside scoped newContext, then reuse after it closes
        let leakedCtx!: BrowserContext.BrowserContext
        let leakedCtxPage!: Page.Page
        yield* Effect.scoped(
          Effect.gen(function*() {
            leakedCtx = yield* leakedBrowser.newContext()
            leakedCtxPage = yield* leakedCtx.newPage
          })
        )

        const ctxErr = yield* leakedCtx.cookies().pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(ctxErr.target, "context")
        const ctxPageErr = yield* leakedCtxPage.bringToFront.pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(ctxPageErr.target, "page")
      }).pipe(Effect.provide(mock.layer))

      // Reusing captured browser after mock.layer closed -> target: "browser"
      const browserErr = yield* leakedBrowser.version.pipe(expectBrowserReason("ClosedError"))
      Assert.strictEquals(browserErr.target, "browser")
      const defaultCtxErr = yield* leakedBrowser.defaultContext.cookies().pipe(
        expectBrowserReason("ClosedError")
      )
      Assert.strictEquals(defaultCtxErr.target, "browser")
    })),

  Spec.test("provides Page (with mainFrame) across Page.layer, Layer.fresh(Page.layer), layerIsolated, layerGoto, ctx.newPage, and browser.newPage", () =>
    Effect.gen(function*() {
      const navigated: Array<string> = []
      const navHandler = makeNavigationHandler((url) => navigated.push(url))
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        const nav = navHandler(cmd, pushEvent)
        if (nav !== undefined) return nav
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.title")) {
            return { result: { result: { type: "string", value: "Ambient Title" } } }
          }
        }
        return undefined
      })

      // 1. browser.newPage provides Page with mainFrame
      const isolatedResult = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* browser.newPage({ viewport: { width: 1024, height: 768 } })
          const pageTitle = yield* page.title
          const frameTitle = yield* page.mainFrame.title
          Assert.strictEquals(page.id, page.mainFrame.id)
          return { pageTitle, frameTitle }
        })
      ).pipe(Effect.provide(mock.layer))
      Assert.equals(isolatedResult, { pageTitle: "Ambient Title", frameTitle: "Ambient Title" })

      // 2. Page.layer (blank about:blank), Layer.fresh(Page.layer) (distinct tabs), Page.layerGoto(url), Page.layerIsolated
      yield* Effect.gen(function*() {
        // Page.layer opens blank about:blank without calling Page.navigate
        const blankUrl = yield* Effect.flatMap(Page.Page, (p) => p.url).pipe(Effect.provide(Page.layer))
        Assert.strictEquals(blankUrl, "about:blank")

        // Layer.fresh(Page.layer) opens two distinct tabs when provided separately
        const freshIds = yield* Effect.gen(function*() {
          const freshPage = Layer.fresh(Page.layer)
          const p1 = yield* Effect.map(Page.Page, (p) => p.id).pipe(Effect.provide(freshPage))
          const p2 = yield* Effect.map(Page.Page, (p) => p.id).pipe(Effect.provide(freshPage))
          return [p1, p2] as const
        })
        Assert.notStrictEquals(freshIds[0], freshIds[1])

        // Page.layerGoto navigates to target URL
        const gotoResult = yield* Effect.gen(function*() {
          const page = yield* Page.Page
          return { pageUrl: yield* page.url, frameUrl: yield* page.mainFrame.url }
        }).pipe(Effect.provide(Page.layerGoto("https://example.test/start")))
        Assert.strictEquals(gotoResult.pageUrl, "https://example.test/start")
        Assert.strictEquals(gotoResult.frameUrl, "https://example.test/start")
      }).pipe(
        Effect.provide(BrowserContext.layer()),
        Effect.provide(mock.layer)
      )

      const isolatedLayerIds = yield* Effect.gen(function*() {
        const page = yield* Page.Page
        return [page.id, page.mainFrame.id] as const
      }).pipe(
        Effect.provide(Page.layerIsolated()),
        Effect.provide(mock.layer)
      )
      Assert.strictEquals(isolatedLayerIds[0], isolatedLayerIds[1])
      Assert.equals(navigated, ["https://example.test/start"])
    })),

  Spec.test("supports ctx.makeTabs and browser.makeSessions keyed registries", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(makeNavigationHandler())

      // 1. ctx.makeTabs: reuses named tabs, separates distinct names, supports invalidate, closes all on exit
      const tabResult = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          const tabs = yield* ctx.makeTabs
          Assert.isTrue(Page.isTabs(tabs))
          Assert.equals(tabs.toJSON(), { _id: "kurogo/Page/Tabs" })

          const search1 = yield* tabs.get("search")
          yield* search1.goto("https://app.test/search")
          const searchId1 = search1.id

          const cart = yield* tabs.get("cart")
          yield* cart.goto("https://app.test/cart")
          const cartId = cart.id

          // Re-entering "search" reuses the exact same tab and preserves its URL!
          const search2 = yield* tabs.get("search")
          const searchId2 = search2.id
          const searchUrl = yield* search2.url
          const openPages = yield* ctx.pages

          // Invalidate "work" tab -> next access opens a fresh tab
          const work1 = yield* tabs.get("work")
          Assert.strictEquals((yield* tabs.get("work")).id, work1.id)
          yield* tabs.invalidate("work")
          const work2 = yield* tabs.get("work")
          Assert.notStrictEquals(work2.id, work1.id)

          return { searchId1, searchId2, cartId, searchUrl, openCount: openPages.length }
        })
      ).pipe(Effect.provide(mock.layer))

      Assert.strictEquals(tabResult.searchId1, tabResult.searchId2)
      Assert.notStrictEquals(tabResult.searchId1, tabResult.cartId)
      Assert.strictEquals(tabResult.searchUrl, "https://app.test/search")
      Assert.strictEquals(tabResult.openCount, 2)

      // 2. browser.makeSessions: isolated multi-persona contexts & pages with per-persona options + invalidate
      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const sessions = yield* browser.makeSessions({
            alice: { userAgent: "AliceAgent/1.0" },
            bob: { userAgent: "BobAgent/1.0" }
          })

          const aliceCtx1 = yield* sessions.context("alice")
          const bobCtx = yield* sessions.context("bob")
          Assert.notStrictEquals(aliceCtx1.id, bobCtx.id)
          Assert.isTrue(Browser.isSessions(sessions))
          Assert.equals(sessions.toJSON(), { _id: "kurogo/Browser/Sessions" })

          // sessions.page("alice") uses the persona's own BrowserContext
          const alicePage1 = yield* sessions.page("alice")
          yield* alicePage1.goto("https://chat.test/alice")
          Assert.strictEquals(alicePage1.context.id, aliceCtx1.id)
          const alicePage2 = yield* sessions.page("alice")
          const aliceUrl = yield* alicePage2.url
          Assert.strictEquals(alicePage1.id, alicePage2.id)
          Assert.strictEquals(aliceUrl, "https://chat.test/alice")

          // Prototype keys must not leak Object.prototype properties as ContextOptions
          const widened: Browser.Sessions<string> = sessions as unknown as Browser.Sessions<string>
          const protoCtx = yield* widened.context("toString")
          Assert.defined(protoCtx.id)

          // Invalidate alice -> next access creates a fresh context & page
          yield* sessions.invalidate("alice")
          const aliceCtx2 = yield* sessions.context("alice")
          Assert.notStrictEquals(aliceCtx2.id, aliceCtx1.id)
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const uaOverrides = cmds
        .filter((c) => c.method === "Emulation.setUserAgentOverride")
        .map((c) => c.params?.userAgent)
      Assert.contains(uaOverrides, "AliceAgent/1.0")
      Assert.greaterThanOrEqualTo(cmds.filter((c) => c.method === "Target.closeTarget").length, 3)
    })),

  Spec.test("supports Inspectable handles and Browser Layer transformers (withDefaultContext, withContextSetup, withPageSetup)", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const setupEvents: Array<string> = []
      class SetupToken extends Context.Service<SetupToken, string>()("test/SetupToken") {}

      const configuredBrowserLayer = Layer.merge(mock.layer, Layer.succeed(SetupToken, "tok-from-layer")).pipe(
        Browser.withDefaultContext({
          viewport: { width: 1440, height: 900 },
          userAgent: "DefaultAgent/1.0"
        }),
        Browser.withContextSetup((ctx) => ctx.addRoute(Intercept.block({ resourceType: "image" }))),
        Browser.withContextSetup((ctx) =>
          Effect.gen(function*() {
            const tok = yield* SetupToken
            setupEvents.push(`ctx:${ctx.id}:${tok}`)
          })
        ),
        Browser.withPageSetup((page) => page.onDialog(Dialog.autoDismiss)),
        Browser.withPageSetup((page) =>
          Effect.gen(function*() {
            const tok = yield* SetupToken
            Assert.strictEquals(page.id, page.mainFrame.id)
            setupEvents.push(`page:${page.id}:${tok}`)
          })
        )
      )

      yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        Assert.equals(browser.toJSON(), { _id: "kurogo/Browser" })

        // CDP escape hatch is preserved through Browser Layer transformers
        const rootCdp = yield* Chromium.cdp(browser)
        Assert.isUndefined(rootCdp.sessionId)

        yield* Effect.scoped(
          Effect.gen(function*() {
            const page = yield* browser.newPage({ userAgent: "OverrideAgent/2.0" })
            const frame = page.mainFrame
            const ctx = page.context
            Assert.equals(page.toJSON(), { _id: "kurogo/Page", id: page.id })
            Assert.equals(frame.toJSON(), { _id: "kurogo/Frame", id: page.id })
            Assert.equals(ctx.toJSON(), { _id: "kurogo/BrowserContext", id: ctx.id })
          })
        )

        yield* Effect.scoped(
          Effect.gen(function*() {
            const ctx = yield* browser.newContext()
            yield* ctx.newPage
          })
        )
      }).pipe(Effect.provide(configuredBrowserLayer))

      Assert.equals(setupEvents, [
        "ctx:ctx-1:tok-from-layer",
        "page:target-1:tok-from-layer",
        "ctx:ctx-2:tok-from-layer",
        "page:target-2:tok-from-layer"
      ])

      const cmds = yield* mock.sentCommands
      const uaOverrides = cmds.filter((c) => c.method === "Emulation.setUserAgentOverride")
      Assert.equals(
        uaOverrides.map((c) => c.params?.userAgent),
        ["OverrideAgent/2.0", "DefaultAgent/1.0"]
      )
      const viewports = cmds.filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
      Assert.strictEquals(viewports.length, 2)
      Assert.strictEquals(viewports[0]?.params?.width, 1440)
      Assert.greaterThanOrEqualTo(cmds.filter((c) => c.method === "Fetch.enable").length, 2)
    })),

  Spec.test("closes scoped browser.newPage, browser.newContext, and ctx.newPage in LIFO order with Scope finalizers", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const events: Array<string> = []

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page1 = yield* browser.newPage()
          Assert.strictEquals(page1.mainFrame.id, page1.id)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("isolated-outer-finalizer")
            })
          )
          // Outer scope has not closed yet, so finalizers must NOT have run.
          Assert.equals([...events], [])

          const ctx = yield* browser.newContext()
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("ctx-outer-finalizer")
            })
          )
          const page2 = yield* ctx.newPage
          Assert.strictEquals(page2.mainFrame.id, page2.id)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("page-outer-finalizer")
            })
          )

          Assert.equals([...events], [])
        })
      ).pipe(Effect.provide(mock.layer))

      Assert.equals([...events], [
        "page-outer-finalizer",
        "ctx-outer-finalizer",
        "isolated-outer-finalizer"
      ])
    })),

  Spec.test("hydrates and snapshots StorageState (Playwright JSON schema, expires:-1 normalization, one-shot localStorage cleanup, and live snapshot)", () =>
    Effect.gen(function*() {
      const playwrightJson = JSON.stringify({
        cookies: [
          {
            name: "__session",
            value: "tok-123",
            domain: "app.example.com",
            path: "/",
            expires: -1,
            httpOnly: true,
            secure: true,
            sameSite: "Lax"
          },
          {
            name: "prefs",
            value: "v1",
            domain: "app.example.com",
            path: "/",
            expires: 1900000000,
            httpOnly: false,
            secure: false,
            sameSite: "Strict"
          }
        ],
        origins: [
          {
            origin: "https://app.example.com/",
            localStorage: [
              { name: "theme", value: "dark" },
              { name: "clerk_env", value: "prod" }
            ]
          },
          {
            origin: "https://unvisited.example.com",
            localStorage: [{ name: "pending", value: "yes" }]
          }
        ]
      })

      const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BrowserContext.StorageState))(
        playwrightJson
      )
      Assert.strictEquals(decoded.cookies.length, 2)
      Assert.strictEquals(decoded.origins.length, 2)

      const storedCookies: Array<Record<string, unknown>> = []
      const liveStorage: Record<string, Array<{ readonly name: string; readonly value: string }>> = {
        "https://app.example.com": [
          { name: "theme", value: "light" },
          { name: "clerk_env", value: "prod" }
        ]
      }
      const addedScripts: Array<{ readonly id: string; readonly source: string }> = []
      const removedScriptIds: Array<string> = []
      let nextScript = 1
      let liveWriteResult = true
      let liveEvaluateWrites = 0

      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Storage.setCookies") {
          const cookies = (cmd.params?.cookies ?? []) as Array<Record<string, unknown>>
          for (const c of cookies) {
            storedCookies.push(c)
          }
          return { result: {} }
        }
        if (cmd.method === "Storage.getCookies") {
          return {
            result: {
              cookies: storedCookies.map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain ?? "app.example.com",
                path: c.path ?? "/",
                expires: c.expires ?? -1,
                size: 10,
                httpOnly: c.httpOnly ?? false,
                secure: c.secure ?? false,
                session: c.expires === undefined,
                sameSite: c.sameSite
              }))
            }
          }
        }
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          const id = `script-${nextScript++}`
          addedScripts.push({ id, source: String(cmd.params?.source ?? "") })
          return { result: { identifier: id } }
        }
        if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
          removedScriptIds.push(String(cmd.params?.identifier ?? ""))
          return { result: {} }
        }
        if (cmd.method === "Page.navigate") {
          return makeCdpNavigationHandler()(cmd, pushEvent)
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const fnDecl = String(cmd.params?.functionDeclaration ?? "")
          if (fnDecl.includes("window.localStorage.key")) {
            return {
              result: {
                result: {
                  type: "object",
                  value: {
                    origin: "https://app.example.com",
                    localStorage: liveStorage["https://app.example.com"] ?? []
                  }
                }
              }
            }
          }
          if (fnDecl.includes("window.localStorage.setItem")) {
            liveEvaluateWrites++
            return { result: { result: { type: "boolean", value: liveWriteResult } } }
          }
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext({ storageState: decoded })

          // Negative expires (-1) must be normalized to undefined (session cookie)
          Assert.strictEquals(storedCookies.length, 2)
          Assert.isUndefined(storedCookies[0]?.expires)
          Assert.strictEquals(storedCookies[1]?.expires, 1900000000)

          // Before any page opens, snapshot preserves cookies + pending unvisited origins
          // and omits undefined optional keys so Schema.toCodecJson never encodes null
          const beforeVisit = yield* ctx.storageState
          Assert.strictEquals(beforeVisit.cookies.length, 2)
          Assert.isFalse("expires" in beforeVisit.cookies[0]!)
          const encodedJson = yield* Schema.encodeEffect(Schema.toCodecJson(BrowserContext.StorageState))(beforeVisit)
          Assert.isFalse("expires" in (encodedJson as { cookies: Array<Record<string, unknown>> }).cookies[0]!)
          Assert.equals(beforeVisit.origins, [
            {
              origin: "https://app.example.com",
              localStorage: [
                { name: "theme", value: "dark" },
                { name: "clerk_env", value: "prod" }
              ]
            },
            {
              origin: "https://unvisited.example.com",
              localStorage: [{ name: "pending", value: "yes" }]
            }
          ])

          const page = yield* ctx.newPage
          // Both pending origins are coalesced into a single shared init script on the new page
          Assert.strictEquals(addedScripts.length, 1)
          Assert.isTrue(addedScripts.some((s) => s.source.includes("https://app.example.com")))
          Assert.isTrue(addedScripts.some((s) => s.source.includes("https://unvisited.example.com")))

          // Navigating to https://app.example.com removes it from pendingOrigins while keeping the shared script for unvisited.example.com
          yield* page.goto("https://app.example.com/alerts")
          Assert.strictEquals(removedScriptIds.length, 0)

          // Snapshot now reflects live mutated localStorage for app.example.com while retaining unvisited origin
          const afterVisit = yield* ctx.storageState
          Assert.equals(afterVisit.origins, [
            {
              origin: "https://app.example.com",
              localStorage: [
                { name: "theme", value: "light" },
                { name: "clerk_env", value: "prod" }
              ]
            },
            {
              origin: "https://unvisited.example.com",
              localStorage: [{ name: "pending", value: "yes" }]
            }
          ])

          // Clearing localStorage on live origin omits it from snapshot
          liveStorage["https://app.example.com"] = []
          const afterClear = yield* ctx.storageState
          Assert.equals(afterClear.origins, [
            {
              origin: "https://unvisited.example.com",
              localStorage: [{ name: "pending", value: "yes" }]
            }
          ])

          // Applying applyStorageState while page is already on https://app.example.com hydrates live immediately
          const scriptsBeforeLive = addedScripts.length
          yield* Effect.scoped(
            ctx.applyStorageState({
              cookies: [],
              origins: [
                { origin: "https://app.example.com", localStorage: [{ name: "live", value: "1" }] },
                // Opaque / malformed origins are ignored rather than leaking permanent init scripts
                { origin: "about:blank", localStorage: [{ name: "bad", value: "x" }] },
                { origin: "not-a-url", localStorage: [{ name: "bad", value: "y" }] }
              ]
            })
          )
          Assert.strictEquals(liveEvaluateWrites, 1)
          Assert.strictEquals(addedScripts.length, scriptsBeforeLive)

          // If live evaluation returns false (e.g. SecurityError / navigated away), falls back to one-shot init script
          liveWriteResult = false
          yield* Effect.scoped(
            ctx.applyStorageState({
              cookies: [],
              origins: [{ origin: "https://app.example.com", localStorage: [{ name: "fallback", value: "2" }] }]
            })
          )
          Assert.strictEquals(liveEvaluateWrites, 2)
          Assert.strictEquals(addedScripts.length, scriptsBeforeLive + 1)
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("filters cookies with RFC 6265 path boundary matching (/app does not match /apple)", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Storage.getCookies") {
          return {
            result: {
              cookies: [
                {
                  name: "app",
                  value: "1",
                  domain: "example.com",
                  path: "/app",
                  expires: -1,
                  size: 4,
                  httpOnly: false,
                  secure: false,
                  session: true
                },
                {
                  name: "app-slash",
                  value: "2",
                  domain: "example.com",
                  path: "/app/",
                  expires: -1,
                  size: 10,
                  httpOnly: false,
                  secure: false,
                  session: true
                },
                {
                  name: "root",
                  value: "3",
                  domain: "example.com",
                  path: "/",
                  expires: -1,
                  size: 5,
                  httpOnly: false,
                  secure: false,
                  session: true
                }
              ]
            }
          }
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          const atApp = yield* ctx.cookies(["https://example.com/app"])
          Assert.equals(atApp.map((c) => c.name), ["app", "root"])

          const atAppChild = yield* ctx.cookies(["https://example.com/app/foo"])
          Assert.equals(atAppChild.map((c) => c.name), ["app", "app-slash", "root"])

          const atApple = yield* ctx.cookies(["https://example.com/apple"])
          Assert.equals(atApple.map((c) => c.name), ["root"])
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("preserves CDP cookie metadata in filtered clearCookies, skips no-op clear, and propagates fatal errors in StorageState", () =>
    Effect.gen(function*() {
      const setCookiesPayloads: Array<ReadonlyArray<Record<string, unknown>>> = []
      let failInitScript = false

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Storage.getCookies") {
          return {
            result: {
              cookies: [
                {
                  name: "keep-me",
                  value: "v1",
                  domain: "example.com",
                  path: "/",
                  expires: 1_900_000_000,
                  size: 9,
                  httpOnly: true,
                  secure: true,
                  session: false,
                  sameSite: "Lax",
                  priority: "High",
                  sourceScheme: "Secure",
                  sourcePort: 443,
                  partitionKey: { topLevelSite: "https://example.com", hasCrossSiteAncestor: false }
                },
                {
                  name: "drop-me",
                  value: "v2",
                  domain: "example.com",
                  path: "/temp",
                  expires: -1,
                  size: 9,
                  httpOnly: false,
                  secure: false,
                  session: true
                }
              ]
            }
          }
        }
        if (cmd.method === "Storage.setCookies") {
          setCookiesPayloads.push((cmd.params?.cookies ?? []) as ReadonlyArray<Record<string, unknown>>)
          return { result: {} }
        }
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument" && failInitScript) {
          return { error: { code: -32000, message: "script install failed" } }
        }
        return undefined
      })

      // 1 & 2. Fallback clearCookies (when no page is open) skips no-op clear, preserves CDP-only metadata,
      // and restores host-only cookies via `url` instead of `domain`
      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          yield* ctx.clearCookies({ name: "non-existent" })
          const cmdsAfterNoop = yield* mock.sentCommands
          Assert.strictEquals(cmdsAfterNoop.filter((c) => c.method === "Storage.clearCookies").length, 0)

          yield* ctx.clearCookies({ name: "drop-me" })
          Assert.strictEquals(setCookiesPayloads.length, 1)
          const restored = setCookiesPayloads[0]?.[0]
          Assert.strictEquals(restored?.name, "keep-me")
          Assert.strictEquals(restored?.url, "https://example.com/")
          Assert.isUndefined(restored?.domain)
          Assert.strictEquals(restored?.priority, "High")
          Assert.strictEquals(restored?.sourceScheme, "Secure")
          Assert.strictEquals(restored?.sourcePort, 443)
          Assert.equals(restored?.partitionKey, {
            topLevelSite: "https://example.com",
            hasCrossSiteAncestor: false
          })
        })
      ).pipe(Effect.provide(mock.layer))

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          yield* ctx.newPage

          // 2b. With an open page, filtered clearCookies uses targeted Network.deleteCookies without wiping all cookies
          const clearCountBefore = (yield* mock.sentCommands).filter((c) => c.method === "Storage.clearCookies").length
          yield* ctx.clearCookies({ name: "drop-me" })
          const cmds = yield* mock.sentCommands
          Assert.strictEquals(cmds.filter((c) => c.method === "Storage.clearCookies").length, clearCountBefore)
          const deleted = cmds.filter((c) => c.method === "Network.deleteCookies")
          Assert.strictEquals(deleted.length, 1)
          Assert.strictEquals(deleted[0]?.params?.name, "drop-me")
          Assert.strictEquals(deleted[0]?.params?.domain, "example.com")
          Assert.strictEquals(deleted[0]?.params?.path, "/temp")

          // 3. applyStorageState preserves existing pending origin init script if replacing it fails
          yield* ctx.applyStorageState({
            cookies: [],
            origins: [{ origin: "https://pending.test", localStorage: [{ name: "k", value: "v1" }] }]
          })
          const removedBefore = (yield* mock.sentCommands).filter(
            (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument"
          ).length
          failInitScript = true
          const applyErr = yield* ctx.applyStorageState({
            cookies: [],
            origins: [{ origin: "https://pending.test", localStorage: [{ name: "k", value: "v2" }] }]
          }).pipe(expectBrowserReason("ProtocolError"))
          Assert.strictEquals(applyErr.code, -32000)
          // Old pending script must NOT have been removed when the replacement failed
          const removedAfter = (yield* mock.sentCommands).filter(
            (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument"
          ).length
          Assert.strictEquals(removedAfter, removedBefore)
        })
      ).pipe(Effect.provide(mock.layer))

      // 4. storageState snapshot propagates TransportError from page evaluation instead of swallowing it
      const transportFailMock = yield* makeControllableCdpBrowser((cmd, { fail, reply }) => {
        if (cmd.method === "Runtime.callFunctionOn" || cmd.method === "Runtime.evaluate") {
          fail(
            new CdpError.CdpError({
              reason: new CdpError.TransportError({ description: "socket dropped during storage snapshot" })
            })
          )
          return true
        }
        if (cmd.method === "Page.getFrameTree") {
          reply(makeCdpFrameTree({ id: "t1", loaderId: "l1", url: "https://app.test/", domainAndRegistry: "app.test" }))
          return true
        }
      })
      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          yield* ctx.newPage
          const snapErr = yield* ctx.storageState.pipe(expectBrowserReason("TransportError"))
          Assert.includes(snapErr.description ?? "", "socket dropped")
        })
      ).pipe(Effect.provide(transportFailMock.layer))
    })),

  Spec.test("Browser.withDefaultContext preserves defaults when overrides specify undefined keys", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const configuredLayer = mock.layer.pipe(
        Browser.withDefaultContext({
          viewport: { width: 1280, height: 720 },
          userAgent: "DefaultAgent/1.0"
        })
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* browser.newPage({ userAgent: undefined, viewport: undefined })
        })
      ).pipe(Effect.provide(configuredLayer))

      const cmds = yield* mock.sentCommands
      const uaCmd = cmds.find((c) => c.method === "Emulation.setUserAgentOverride")
      const vpCmd = cmds.find((c) => c.method === "Emulation.setDeviceMetricsOverride")
      Assert.strictEquals(uaCmd?.params?.userAgent, "DefaultAgent/1.0")
      Assert.strictEquals(vpCmd?.params?.width, 1280)
      Assert.strictEquals(vpCmd?.params?.height, 720)
    })),

  Spec.test("Browser.withDefaultContext allows disabling viewport emulation with null", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const configuredLayer = mock.layer.pipe(
        Browser.withDefaultContext({
          viewport: { width: 1280, height: 720 },
          userAgent: "DefaultAgent/1.0"
        })
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* browser.newPage({ viewport: null })
        })
      ).pipe(Effect.provide(configuredLayer))

      const cmds = yield* mock.sentCommands
      const uaCmd = cmds.find((c) => c.method === "Emulation.setUserAgentOverride")
      const vpCmd = cmds.find((c) => c.method === "Emulation.setDeviceMetricsOverride")
      Assert.strictEquals(uaCmd?.params?.userAgent, "DefaultAgent/1.0")
      Assert.strictEquals(vpCmd, undefined)
    })),

  Spec.test("serializes __proto__, Map, Set, URL, Uint8Array, and Error safely in init scripts and rejects WeakMap", () =>
    Effect.gen(function*() {
      const sources: Array<string> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          sources.push(String(cmd.params?.source ?? ""))
          return { result: { identifier: `s-${cmd.id}` } }
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* browser.newPage()
          const objWithProto = JSON.parse("{\"__proto__\":{\"polluted\":true},\"ok\":1}") as Record<string, unknown>
          yield* page.addInitScript(
            (
              p: Record<string, unknown>,
              m: Map<string, number>,
              s: Set<string>,
              u: URL,
              b: Uint8Array,
              e: Error
            ) => {
              ;(globalThis as Record<string, unknown>).__captured = { p, m, s, u, b, e }
            },
            objWithProto,
            new Map([["a", 1]]),
            new Set(["x"]),
            new URL("https://example.com/path"),
            new Uint8Array([1, 2, 3]),
            new TypeError("bad input")
          )
          const src = sources[sources.length - 1]
          Assert.defined(src)
          Assert.includes(src, "[\"__proto__\"]:")
          const sandbox: Record<string, any> = {}
          new Function("globalThis", src!)(sandbox)
          Assert.isTrue(Object.hasOwn(sandbox.__captured.p, "__proto__"))
          Assert.strictEquals(Object.getPrototypeOf(sandbox.__captured.p), Object.prototype)
          Assert.strictEquals(sandbox.__captured.m.get("a"), 1)
          Assert.isTrue(sandbox.__captured.s.has("x"))
          Assert.strictEquals(sandbox.__captured.u.href, "https://example.com/path")
          Assert.equals(Array.from(sandbox.__captured.b), [1, 2, 3])
          Assert.instanceOf(sandbox.__captured.e, TypeError)
          Assert.strictEquals(sandbox.__captured.e.name, "TypeError")
          Assert.strictEquals(sandbox.__captured.e.message, "bad input")

          // Unsupported exotic objects fail with EvaluationError instead of silently emitting {}
          yield* page.addInitScript((_w: WeakMap<object, number>) => {}, new WeakMap()).pipe(
            expectBrowserReason("EvaluationError")
          )
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("removes storageState one-shot init script while scope is still open when hydration races with addInitScript", () =>
    Effect.gen(function*() {
      let removeCount = 0
      const addSeen = yield* Deferred.make<string | undefined>()
      let heldAdd: HeldCdpReply | undefined = undefined
      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Page.getFrameTree") {
          reply(makeCdpFrameTree({ id: "t1", loaderId: "l1", url: "about:blank", domainAndRegistry: "" }))
          return true
        }
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          heldAdd = hold()
          Deferred.doneUnsafe(addSeen, Effect.succeed(cmd.sessionId))
          return true
        }
        if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
          removeCount += 1
          reply({})
          return true
        }
        return false
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          yield* ctx.newPage
          const applyFiber = yield* Effect.scoped(
            Effect.gen(function*() {
              yield* ctx.applyStorageState({
                cookies: [],
                origins: [{ origin: "https://race.test", localStorage: [{ name: "k", value: "v" }] }]
              })
              // Must already be removed BEFORE applyStorageState scope closes because DOMContentLoaded raced during install.
              Assert.strictEquals(removeCount, 1)
            })
          ).pipe(Effect.forkChild)

          const sessionId = yield* Deferred.await(addSeen)
          // Simulate snapshot during in-flight install: must NOT expose uncommitted pending origin.
          const midSnapshot = yield* ctx.storageState
          Assert.equals(midSnapshot.origins, [])

          // Simulate navigation to https://race.test completing BEFORE addScriptToEvaluateOnNewDocument replies.
          mock.pushEvent("Page.frameNavigated", {
            frame: { id: "t1", loaderId: "l2", url: "https://race.test/app", name: "" }
          }, sessionId)
          mock.pushEvent("Page.lifecycleEvent", {
            frameId: "t1",
            loaderId: "l2",
            name: "DOMContentLoaded",
            timestamp: 1
          }, sessionId)
          yield* Effect.yieldNow
          yield* Effect.yieldNow

          heldAdd!.respond({ identifier: "race-script-1" })
          yield* Fiber.join(applyFiber)
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("coalesces pending origins into one init script and closes shared batch scope on full hydration or scope exit", () =>
    Effect.gen(function*() {
      const addedSources: Array<string> = []
      let removeCount = 0
      let scriptSeq = 0
      const handleNavigate = makeCdpNavigationHandler()
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          addedSources.push(String(cmd.params?.source ?? ""))
          scriptSeq += 1
          return { result: { identifier: `batch-script-${scriptSeq}` } }
        }
        if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
          removeCount += 1
          return { result: {} }
        }
        if (cmd.method === "Page.navigate") {
          return handleNavigate(cmd, pushEvent)
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          const firstPage = yield* ctx.newPage
          for (let i = 1; i < 5; i++) {
            yield* ctx.newPage
          }

          const tenOrigins = Array.from({ length: 10 }, (_, i) => ({
            origin: `https://pending-${i}.test`,
            localStorage: [{ name: `k${i}`, value: `v${i}` }]
          }))

          // 1. Applying 10 pending origins across 5 open pages registers 1 shared script (5 page sync RPCs, not 50)
          yield* Effect.scoped(
            Effect.gen(function*() {
              yield* ctx.applyStorageState({ cookies: [], origins: tenOrigins })
              Assert.strictEquals(addedSources.length, 5)
              Assert.strictEquals(removeCount, 0)

              // Partial hydration removes only the visited origin from pending snapshot, keeping the shared script installed
              yield* firstPage.goto("https://pending-0.test/home")
              Assert.strictEquals(removeCount, 0)
              const afterOne = yield* ctx.storageState
              Assert.strictEquals(afterOne.origins.some((o) => o.origin === "https://pending-0.test"), false)
              Assert.strictEquals(afterOne.origins.length, 9)

              // Hydrating origins 1..8 still keeps the shared script installed for origin 9
              for (let i = 1; i < 9; i++) {
                yield* firstPage.goto(`https://pending-${i}.test/home`)
              }
              Assert.strictEquals(removeCount, 0)

              // Hydrating the final origin closes the shared batch scope immediately across all 5 pages
              yield* firstPage.goto("https://pending-9.test/home")
              Assert.strictEquals(removeCount, 5)
            })
          )

          // 2. Closing the caller scope removes a partially hydrated shared batch script
          const addedBeforeScopeTest = addedSources.length
          const removedBeforeScopeTest = removeCount
          yield* Effect.scoped(
            Effect.gen(function*() {
              yield* ctx.applyStorageState({
                cookies: [],
                origins: [
                  { origin: "https://partial-a.test", localStorage: [{ name: "a", value: "1" }] },
                  { origin: "https://partial-b.test", localStorage: [{ name: "b", value: "2" }] }
                ]
              })
              Assert.strictEquals(addedSources.length, addedBeforeScopeTest + 5)
              yield* firstPage.goto("https://partial-a.test/")
              Assert.strictEquals(removeCount, removedBeforeScopeTest)
            })
          )
          Assert.strictEquals(removeCount, removedBeforeScopeTest + 5)
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("rolls back all pending origins intact when a multi-origin replacement addInitScript fails", () =>
    Effect.gen(function*() {
      let failAdd = false
      let removeCount = 0
      const handleNavigate = makeCdpNavigationHandler()
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          if (failAdd) {
            return { error: { code: -32000, message: "batch init script failed" } }
          }
          return { result: { identifier: `rb-${cmd.id}` } }
        }
        if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
          removeCount += 1
          return { result: {} }
        }
        if (cmd.method === "Page.navigate") {
          return handleNavigate(cmd, pushEvent)
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          const page = yield* ctx.newPage

          yield* ctx.applyStorageState({
            cookies: [],
            origins: [
              { origin: "https://keep-a.test", localStorage: [{ name: "k", value: "v1" }] },
              { origin: "https://keep-b.test", localStorage: [{ name: "k", value: "v1" }] }
            ]
          })
          const removedBefore = removeCount

          failAdd = true
          const err = yield* ctx.applyStorageState({
            cookies: [],
            origins: [
              { origin: "https://keep-a.test", localStorage: [{ name: "k", value: "v2" }] },
              { origin: "https://keep-b.test", localStorage: [{ name: "k", value: "v2" }] },
              { origin: "https://new-c.test", localStorage: [{ name: "k", value: "v2" }] }
            ]
          }).pipe(expectBrowserReason("ProtocolError"))
          Assert.strictEquals(err.code, -32000)

          // Existing batch script must NOT be removed and prior origins must be restored intact
          Assert.strictEquals(removeCount, removedBefore)
          const snap = yield* ctx.storageState
          Assert.equals(snap.origins, [
            { origin: "https://keep-a.test", localStorage: [{ name: "k", value: "v1" }] },
            { origin: "https://keep-b.test", localStorage: [{ name: "k", value: "v1" }] }
          ])

          // Existing batch still cleans up once both restored origins hydrate
          yield* page.goto("https://keep-a.test/")
          Assert.strictEquals(removeCount, removedBefore)
          yield* page.goto("https://keep-b.test/")
          Assert.strictEquals(removeCount, removedBefore + 1)
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("runs storageState snapshot and live applyStorageState RPCs with bounded concurrency and deterministic ordering", () =>
    Effect.gen(function*() {
      const pageCount = 10
      let holdRpc = false
      let inFlight = 0
      let maxInFlight = 0
      const heldQueue: Array<
        {
          readonly cmd: {
            readonly method: string
            readonly sessionId?: string | undefined
            readonly params?: Record<string, unknown> | undefined
          }
          readonly held: HeldCdpReply
        }
      > = []
      const sessionToIndex = new Map<string, number>()
      let nextSessionIndex = 0

      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Target.attachToTarget") {
          return false
        }
        if (cmd.method === "Page.getFrameTree" && holdRpc) {
          const idx = sessionToIndex.get(cmd.sessionId ?? "") ?? 0
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          heldQueue.push({ cmd, held: hold() })
          void idx
          return true
        }
        if (cmd.method === "Runtime.callFunctionOn" && holdRpc) {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          heldQueue.push({ cmd, held: hold() })
          return true
        }
        if (cmd.method === "Page.getFrameTree") {
          const sid = cmd.sessionId ?? ""
          let idx = sessionToIndex.get(sid)
          if (idx === undefined) {
            idx = nextSessionIndex++
            sessionToIndex.set(sid, idx)
          }
          reply(makeCdpFrameTree({
            id: `frame-${idx}`,
            loaderId: `loader-${idx}`,
            url: `https://origin-${idx}.test/`,
            domainAndRegistry: `origin-${idx}.test`
          }))
          return true
        }
        return false
      })

      const drainReverse = Effect.gen(function*() {
        while (true) {
          yield* Effect.yieldNow
          if (heldQueue.length === 0) break
          const batch = heldQueue.splice(0, heldQueue.length).reverse()
          for (const { cmd, held } of batch) {
            inFlight -= 1
            const idx = sessionToIndex.get(cmd.sessionId ?? "") ?? 0
            if (cmd.method === "Page.getFrameTree") {
              held.respond(makeCdpFrameTree({
                id: `frame-${idx}`,
                loaderId: `loader-${idx}`,
                url: `https://origin-${idx}.test/`,
                domainAndRegistry: `origin-${idx}.test`
              }))
            } else {
              const fnDecl = String(cmd.params?.functionDeclaration ?? "")
              if (fnDecl.includes("window.localStorage.setItem")) {
                held.respond({ result: { type: "boolean", value: true } })
              } else {
                held.respond({
                  result: {
                    type: "object",
                    value: {
                      origin: `https://origin-${idx}.test`,
                      localStorage: [{ name: `k${idx}`, value: `v${idx}` }]
                    }
                  }
                })
              }
            }
          }
        }
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          for (let i = 0; i < pageCount; i++) {
            const page = yield* ctx.newPage
            // Trigger frame tree lookup once to map sessionId -> index before enabling holdRpc
            yield* page.url
          }

          // 1. Snapshot runs frame RPCs concurrently (> 1) and within bound (<= 8), with deterministic sorted output
          holdRpc = true
          inFlight = 0
          maxInFlight = 0
          const snapFiber = yield* ctx.storageState.pipe(Effect.forkChild)
          for (let tick = 0; tick < 50; tick++) {
            yield* drainReverse
            if (snapFiber.pollUnsafe() !== undefined) break
          }
          const snap = yield* Fiber.join(snapFiber)
          Assert.greaterThan(maxInFlight, 1)
          Assert.lessThanOrEqualTo(maxInFlight, 8)
          Assert.strictEquals(snap.origins.length, pageCount)
          Assert.strictEquals(snap.origins[0]?.origin, "https://origin-0.test")
          Assert.strictEquals(snap.origins[9]?.origin, "https://origin-9.test")

          // 2. Live applyStorageState hydrates origins concurrently (> 1) and within bound (<= 8)
          inFlight = 0
          maxInFlight = 0
          const applyFiber = yield* Effect.scoped(
            ctx.applyStorageState({
              cookies: [],
              origins: Array.from({ length: pageCount }, (_, i) => ({
                origin: `https://origin-${i}.test`,
                localStorage: [{ name: `hydrated${i}`, value: `v${i}` }]
              }))
            })
          ).pipe(Effect.forkChild)
          for (let tick = 0; tick < 50; tick++) {
            yield* drainReverse
            if (applyFiber.pollUnsafe() !== undefined) break
          }
          yield* Fiber.join(applyFiber)
          Assert.greaterThan(maxInFlight, 1)
          Assert.lessThanOrEqualTo(maxInFlight, 8)
          holdRpc = false
        })
      ).pipe(Effect.provide(mock.layer))
    })),

  Spec.test("supports browser.newPage(url, options?) with strict setup ordering and cleans up context on navigation failure", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const navigations: Array<{ readonly url: unknown; readonly referrer: unknown }> = []
      let failNav = false

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.navigate") {
          events.push("goto")
          navigations.push({ url: cmd.params?.url, referrer: cmd.params?.referrer })
          if (failNav) {
            return { result: { frameId: "f1", errorText: "net::ERR_CONNECTION_REFUSED" } }
          }
          return { result: { frameId: "f1", loaderId: "l1" } }
        }
        return undefined
      })

      const configuredLayer = mock.layer.pipe(
        Browser.withDefaultContext({ baseUrl: "https://app.example.com" }),
        Browser.withContextSetup(() =>
          Effect.sync(() => {
            events.push("contextSetup")
          })
        ),
        Browser.withPageSetup(() =>
          Effect.sync(() => {
            events.push("pageSetup")
          })
        )
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* browser.newPage("/dashboard", {
            waitUntil: "commit",
            referer: "https://ref.example.com/",
            viewport: { width: 1024, height: 600 }
          })
          Assert.isTrue(Page.isPage(page))
        })
      ).pipe(Effect.provide(configuredLayer))

      Assert.equals(events, ["contextSetup", "pageSetup", "goto"])
      Assert.equals(navigations, [
        { url: "https://app.example.com/dashboard", referrer: "https://ref.example.com/" }
      ])

      const cmds = yield* mock.sentCommands
      Assert.isTrue(
        cmds.some(
          (c) =>
            c.method === "Emulation.setDeviceMetricsOverride" &&
            c.params?.width === 1024 &&
            c.params?.height === 600
        )
      )

      // When initial navigation fails, the isolated context is disposed immediately
      failNav = true
      const beforeDisposes = cmds.filter((c) => c.method === "Target.disposeBrowserContext").length
      const err = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          return yield* browser.newPage("/broken", { waitUntil: "commit" })
        })
      ).pipe(Effect.provide(configuredLayer), Effect.flip)
      Assert.strictEquals(err.reason._tag, "NavigationError")
      const afterDisposes = (yield* mock.sentCommands).filter((c) => c.method === "Target.disposeBrowserContext").length
      Assert.strictEquals(afterDisposes, beforeDisposes + 1)
    })),

  Spec.test("CDP: bounds best-effort teardown RPCs when the browser stops responding and honors shorter cdpTimeout", () =>
    Effect.gen(function*() {
      const heldMethods = new Set([
        "Target.closeTarget",
        "Target.disposeBrowserContext",
        "Fetch.disable",
        "Page.removeScriptToEvaluateOnNewDocument"
      ])
      const mock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
        if (heldMethods.has(cmd.method)) {
          hold()
          return true
        }
        return false
      })

      // Without cdpTimeout, each unresponsive teardown command is capped at 2 seconds
      const fiber = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* browser.newPage()
          yield* page.addInitScript(() => {})
          yield* page.addRoute(Intercept.route("https://example.com/**", () => Effect.succeed(Intercept.proceed())))
        })
      ).pipe(
        Effect.provide(mock.layer),
        Effect.forkChild
      )

      // Advance TestClock across the sequential finalizers (removeInitScript, Fetch.disable, closeTarget, disposeBrowserContext)
      for (let i = 0; i < 6; i++) {
        yield* TestClock.adjust("2 seconds")
        const exit = fiber.pollUnsafe()
        if (exit !== undefined) {
          Assert.isTrue(Exit.isSuccess(exit))
          break
        }
      }
      const defaultExit = fiber.pollUnsafe()
      Assert.defined(defaultExit)
      Assert.isTrue(Exit.isSuccess(defaultExit))

      // When a shorter cdpTimeout is configured, it takes precedence over the 2s cleanup cap
      const shortMock = yield* makeControllableCdpBrowser((cmd, { hold }) => {
        if (cmd.method === "Target.closeTarget" || cmd.method === "Target.disposeBrowserContext") {
          hold()
          return true
        }
        return false
      })
      const shortLayer = Chromium.layerFromCdp().pipe(
        Layer.provide(
          CdpClient.layer({ timeout: "500 millis" }).pipe(
            Layer.provide(Layer.succeed(CdpTransport.CdpTransport, shortMock.transport))
          )
        )
      )

      const shortFiber = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          yield* browser.newPage()
        })
      ).pipe(
        Effect.provide(shortLayer),
        Effect.forkChild
      )

      // 2 sequential RPCs (closeTarget + disposeBrowserContext) × 500ms = 1s (< 2s cleanup cap)
      yield* TestClock.adjust("500 millis")
      yield* TestClock.adjust("500 millis")
      const shortExit = shortFiber.pollUnsafe()
      Assert.defined(shortExit)
      Assert.isTrue(Exit.isSuccess(shortExit))
    })).pipe(Spec.provide(Fixture.testClock())),

  Spec.test("BiDi: bounds best-effort teardown RPCs when the remote end stops responding", () =>
    Effect.gen(function*() {
      const heldMethods = new Set([
        "browsingContext.close",
        "browser.removeUserContext",
        "session.end",
        "script.removePreloadScript",
        "network.removeIntercept"
      ])
      const mock = yield* makeControllableBidiBrowser((cmd, { hold }) => {
        if (heldMethods.has(cmd.method)) {
          hold()
          return true
        }
        return false
      })

      const fiber = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* browser.newPage()
          yield* page.addInitScript(() => {})
          yield* page.addRoute(Intercept.route("https://example.com/**", () => Effect.succeed(Intercept.proceed())))
        })
      ).pipe(
        Effect.provide(mock.layer),
        Effect.forkChild
      )

      for (let i = 0; i < 8; i++) {
        yield* TestClock.adjust("2 seconds")
        const exit = fiber.pollUnsafe()
        if (exit !== undefined) {
          Assert.isTrue(Exit.isSuccess(exit))
          break
        }
      }
      const exit = fiber.pollUnsafe()
      Assert.defined(exit)
      Assert.isTrue(Exit.isSuccess(exit))
    })).pipe(Spec.provide(Fixture.testClock()))
])
