import { assert, describe, it } from "@effect/vitest"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Redacted, Schema } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Socket from "effect/socket/Socket"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserContext, BrowserError, Dialog, Frame, Intercept, Locator, Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import * as Emulation from "kurogo/cdp-protocol/Emulation"
import * as CdpClient from "kurogo/cdp/CdpClient"
import * as CdpError from "kurogo/cdp/CdpError"
import * as CdpTransport from "kurogo/cdp/CdpTransport"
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

describe("Browser & BrowserContext", () => {
  it.effect("manages scoped incognito context, page defaults, explicit CDP escape hatches, and LIFO cleanup", () =>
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
        assert.isTrue(Browser.isBrowser(browser))

        const ver = yield* browser.version
        assert.strictEqual(ver.product, "Chrome/132.0.0.0")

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
            assert.isTrue(BrowserContext.isBrowserContext(ctx))
            assert.strictEqual(ctx.id, "ctx-1")

            yield* Effect.scoped(
              Effect.gen(function*() {
                const page = yield* ctx.newPage
                const frame = page.mainFrame
                assert.isTrue(Page.isPage(page))
                assert.isTrue(Frame.isFrame(frame))
                assert.strictEqual(page.id, frame.id)

                // Explicit CDP escape hatches via Chromium.cdp, Chromium.cdpSession, and Chromium.send
                const rootCdp = yield* Chromium.cdp(browser)
                assert.isUndefined(rootCdp.sessionId)
                const frameCdp = yield* Chromium.cdpSession(page)
                assert.isDefined(frameCdp.sessionId)
                yield* Chromium.send(page, Emulation.setTimezoneOverride, { timezoneId: "UTC" })

                const pageInfos = yield* ctx.pages
                assert.strictEqual(pageInfos.length, 1)
                assert.strictEqual(pageInfos[0]?.id, page.id)
                assert.strictEqual(pageInfos[0]?.title, "Mock Title")
              })
            )

            const defaultCtxInfo = yield* Effect.gen(function*() {
              const defaultCtx = yield* BrowserContext.BrowserContext
              assert.isUndefined(defaultCtx.id)
              assert.isTrue(defaultCtx.isDefault)
              assert.strictEqual(defaultCtx.browser, browser)
              return yield* browser.contexts
            }).pipe(Effect.provide(BrowserContext.layerDefault))

            assert.strictEqual(defaultCtxInfo.length, 2)
            assert.isTrue(defaultCtxInfo.some((c) => c.isDefault && c.id === undefined))
            assert.isTrue(defaultCtxInfo.some((c) => !c.isDefault && c.id === "ctx-1"))
          })
        )
      }).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const methods = cmds.map((c) => c.method)

      assert.include(methods, "Target.createBrowserContext")
      assert.include(methods, "Browser.grantPermissions")
      const createCtxCmd = cmds.find((c) => c.method === "Target.createBrowserContext")
      assert.strictEqual(createCtxCmd?.params?.proxyServer, "http://proxy.internal:8080")
      assert.strictEqual(createCtxCmd?.params?.proxyBypassList, "localhost;*.internal")
      const initGrantCmd = cmds.find((c) => c.method === "Browser.grantPermissions")
      assert.deepStrictEqual(initGrantCmd?.params?.permissions, ["videoCapture", "sensors"])
      assert.include(methods, "Emulation.setDeviceMetricsOverride")
      assert.include(methods, "Emulation.setUserAgentOverride")
      assert.include(methods, "Emulation.setTimezoneOverride")
      assert.include(methods, "Emulation.setEmulatedMedia")
      assert.include(methods, "Network.setExtraHTTPHeaders")
      assert.include(methods, "Security.setIgnoreCertificateErrors")
      assert.include(methods, "Network.emulateNetworkConditions")

      // Cleanup order: page closed before browser context disposed
      const closeTargetIdx = methods.lastIndexOf("Target.closeTarget")
      const disposeCtxIdx = methods.lastIndexOf("Target.disposeBrowserContext")
      assert.isAbove(closeTargetIdx, -1)
      assert.isAbove(disposeCtxIdx, closeTargetIdx)

      // Escape hatch call used page's sessionId
      const utcOverride = cmds.find(
        (c) => c.method === "Emulation.setTimezoneOverride" && c.params?.timezoneId === "UTC"
      )
      assert.isDefined(utcOverride?.sessionId)
    }))

  it.effect("browser.newPage creates a scoped isolated context + page and unwraps Redacted headers", () =>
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
          assert.isTrue(Page.isPage(page))
          assert.isTrue(Frame.isFrame(frame))
          assert.strictEqual(page.context.id, "ctx-1")

          yield* page.setExtraHeaders({ "x-api-key": Redacted.make("page-secret") })
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const methods = cmds.map((c) => c.method)

      assert.include(methods, "Target.createBrowserContext")
      assert.include(methods, "Target.createTarget")
      const headerCmds = cmds.filter((c) => c.method === "Network.setExtraHTTPHeaders")
      assert.strictEqual(headerCmds.length, 2)
      assert.deepStrictEqual(headerCmds[0].params?.headers, { authorization: "Bearer ctx-secret" })
      assert.deepStrictEqual(headerCmds[1].params?.headers, { "x-api-key": "page-secret" })

      const closeTargetIdx = methods.lastIndexOf("Target.closeTarget")
      const disposeCtxIdx = methods.lastIndexOf("Target.disposeBrowserContext")
      assert.isAbove(closeTargetIdx, -1)
      assert.isAbove(disposeCtxIdx, closeTargetIdx)
    }))

  it.effect("reads, filters, sets, and selectively clears cookies and permissions on BrowserContext", () =>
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
          assert.strictEqual(all.length, 2)
          assert.isUndefined(all[0].expires)
          assert.strictEqual(all[1].expires, 1893456000)

          const filtered = yield* ctx.cookies(["https://sub.example.com/page"])
          assert.deepStrictEqual(filtered.map((c) => c.name), ["session"])

          yield* ctx.clearCookies({ domain: "other.test" })
          const afterClear = yield* ctx.cookies()
          assert.deepStrictEqual(afterClear.map((c) => c.name), ["session"])

          yield* ctx.setCookies([
            { name: "token", value: Redacted.make("redacted-cookie-val"), domain: ".example.com", path: "/" }
          ])
          const withSecret = yield* ctx.cookies()
          const secretCookie = withSecret.find((c) => c.name === "token")
          assert.strictEqual(secretCookie?.value, "redacted-cookie-val")

          yield* ctx.grantPermissions(
            ["clipboard-read", "clipboard-write", "accelerometer", "gyroscope", "toString"],
            { origin: "https://example.com" }
          )
          yield* ctx.clearPermissions
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const grantCmd = cmds.find((c) => c.method === "Browser.grantPermissions")
      assert.deepStrictEqual(grantCmd?.params?.permissions, [
        "clipboardReadWrite",
        "clipboardSanitizedWrite",
        "sensors",
        "toString"
      ])
      assert.isDefined(cmds.find((c) => c.method === "Browser.resetPermissions"))
    }))

  it.effect("normalizes CdpError and supports BrowserError.isTransient and BrowserError.isReason", () =>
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
      assert.strictEqual(reason.method, "Browser.getVersion")
      assert.strictEqual(reason.code, -32601)
      assert.isTrue(CdpError.isCdpError(reason.cause))

      const recoveredCatchReason = yield* getBrowserVersion.pipe(
        Effect.provide(mock.layer),
        Effect.catchReason("BrowserError", "ProtocolError", (err) => Effect.succeed(err.code))
      )
      assert.strictEqual(recoveredCatchReason, -32601)

      // BrowserError.isReason works with Effect.catchIf and narrows error.reason
      const recoveredIsReason = yield* getBrowserVersion.pipe(
        Effect.provide(mock.layer),
        Effect.catchIf(BrowserError.isReason("ProtocolError"), (err) => Effect.succeed(err.reason.method))
      )
      assert.strictEqual(recoveredIsReason, "Browser.getVersion")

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

      assert.isTrue(BrowserError.isTransient(timeoutErr))
      assert.isTrue(BrowserError.isTransient(transportErr))
      assert.isTrue(BrowserError.isTransient(navErr))
      assert.isFalse(BrowserError.isTransient(strictErr))
      assert.isFalse(BrowserError.isTransient(closedErr))
      assert.isFalse(BrowserError.isTransient(evalErr))
      assert.isFalse(BrowserError.isTransient(new Error("not a browser error")))

      assert.isTrue(BrowserError.isReason(timeoutErr, "TimeoutError"))
      assert.isFalse(BrowserError.isReason(timeoutErr, "TransportError"))
      assert.isFalse(BrowserError.isReason("not an error", "TimeoutError"))
    }))

  it.effect("normalizes TransportError, HttpError, ValidationError, ClosedError, and TimeoutError from CDP", () =>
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
      assert.strictEqual(transportErr.closeCode, 1006)
      assert.isTrue(CdpError.isCdpError(transportErr.cause))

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
      assert.isTrue(CdpError.isCdpError(httpErr.cause))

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
      assert.isTrue(CdpError.isCdpError(validationErr.cause))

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
        assert.strictEqual(browserClosed.target, "browser")
        assert.isTrue(CdpError.isCdpError(browserClosed.cause))

        const pageClosed = yield* Effect.scoped(
          Effect.gen(function*() {
            const page = yield* browser.newPage()
            return yield* page.bringToFront
          })
        ).pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(pageClosed.target, "page")
        assert.isTrue(CdpError.isCdpError(pageClosed.cause))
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
      assert.strictEqual(timeoutReason.operation, "Browser.getVersion")
      assert.isTrue(CdpError.isCdpError(timeoutReason.cause))
    }))

  it.effect("connects via Chromium.layerConnect using HTTP /json/version discovery", () =>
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

      assert.strictEqual(requestedHttpUrl, "http://127.0.0.1:9222/json/version")
      assert.strictEqual(connectedWsUrl, "ws://127.0.0.1:9222/devtools/browser/abc")
      assert.strictEqual(ver.product, "Chrome/Remote")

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
      assert.include(err.description, "webSocketDebuggerUrl")
    }))

  it.effect("cleans up partially acquired browser contexts and targets immediately on failure", () =>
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
        assert.strictEqual(ctxErr.code, -32000)

        const cmdsAfterCtxFail = yield* mock.sentCommands
        assert.isDefined(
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
            assert.strictEqual(pageErr.code, -32000)

            const cmdsAfterPageFail = yield* mock.sentCommands
            const closeCmdsBeforeExit = cmdsAfterPageFail.filter(
              (c) => c.method === "Target.closeTarget" && c.params?.targetId === "target-1"
            )
            assert.strictEqual(closeCmdsBeforeExit.length, 1)
            failAttach = false
          })
        )
      }).pipe(Effect.provide(mock.layer))

      const allCmds = yield* mock.sentCommands
      const target1Closes = allCmds.filter(
        (c) => c.method === "Target.closeTarget" && c.params?.targetId === "target-1"
      )
      assert.strictEqual(target1Closes.length, 1)
    }))

  it.effect("fails with ClosedError when reusing captured handles after page, context, browser, or frame closes", () =>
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
            assert.strictEqual(childInfos[0]?.id, "child-frame-1")

            const childFrame = yield* leakedPage.childFrame(0)
            const parentSession = yield* Chromium.cdpSession(leakedPage)
            const childSession = yield* Chromium.cdpSession(childFrame)
            assert.strictEqual(childSession, parentSession)

            // Detach child frame -> target: "frame"
            mock.pushEvent("Page.frameDetached", { frameId: "child-frame-1", reason: "remove" }, sessionId)
            while ((yield* mainFrame.children).length > 0) {
              yield* Effect.yieldNow
            }
            const frameErr = yield* childFrame.evaluate(() => 1).pipe(
              expectBrowserReason("ClosedError")
            )
            assert.strictEqual(frameErr.target, "frame")
          })
        )

        // Reusing captured page after scope exited -> target: "page"
        const pageTitleErr = yield* leakedPage.title.pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(pageTitleErr.target, "page")
        const pageLocErr = yield* leakedPage.count(Locator.css("a")).pipe(
          expectBrowserReason("ClosedError")
        )
        assert.strictEqual(pageLocErr.target, "page")
        const pageKeyErr = yield* leakedPage.keyboard.press("Enter").pipe(
          expectBrowserReason("ClosedError")
        )
        assert.strictEqual(pageKeyErr.target, "page")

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
        assert.strictEqual(ctxErr.target, "context")
        const ctxPageErr = yield* leakedCtxPage.bringToFront.pipe(expectBrowserReason("ClosedError"))
        assert.strictEqual(ctxPageErr.target, "page")
      }).pipe(Effect.provide(mock.layer))

      // Reusing captured browser after mock.layer closed -> target: "browser"
      const browserErr = yield* leakedBrowser.version.pipe(expectBrowserReason("ClosedError"))
      assert.strictEqual(browserErr.target, "browser")
      const defaultCtxErr = yield* leakedBrowser.defaultContext.cookies().pipe(
        expectBrowserReason("ClosedError")
      )
      assert.strictEqual(defaultCtxErr.target, "browser")
    }))

  it.effect("provides Page (with mainFrame) across Page.layer, Layer.fresh(Page.layer), layerIsolated, layerGoto, ctx.newPage, and browser.newPage", () =>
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
          assert.strictEqual(page.id, page.mainFrame.id)
          return { pageTitle, frameTitle }
        })
      ).pipe(Effect.provide(mock.layer))
      assert.deepStrictEqual(isolatedResult, { pageTitle: "Ambient Title", frameTitle: "Ambient Title" })

      // 2. Page.layer (blank about:blank), Layer.fresh(Page.layer) (distinct tabs), Page.layerGoto(url), Page.layerIsolated
      yield* Effect.gen(function*() {
        // Page.layer opens blank about:blank without calling Page.navigate
        const blankUrl = yield* Effect.flatMap(Page.Page, (p) => p.url).pipe(Effect.provide(Page.layer))
        assert.strictEqual(blankUrl, "about:blank")

        // Layer.fresh(Page.layer) opens two distinct tabs when provided separately
        const freshIds = yield* Effect.gen(function*() {
          const freshPage = Layer.fresh(Page.layer)
          const p1 = yield* Effect.map(Page.Page, (p) => p.id).pipe(Effect.provide(freshPage))
          const p2 = yield* Effect.map(Page.Page, (p) => p.id).pipe(Effect.provide(freshPage))
          return [p1, p2] as const
        })
        assert.notStrictEqual(freshIds[0], freshIds[1])

        // Page.layerGoto navigates to target URL
        const gotoResult = yield* Effect.gen(function*() {
          const page = yield* Page.Page
          return { pageUrl: yield* page.url, frameUrl: yield* page.mainFrame.url }
        }).pipe(Effect.provide(Page.layerGoto("https://example.test/start")))
        assert.strictEqual(gotoResult.pageUrl, "https://example.test/start")
        assert.strictEqual(gotoResult.frameUrl, "https://example.test/start")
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
      assert.strictEqual(isolatedLayerIds[0], isolatedLayerIds[1])
      assert.deepStrictEqual(navigated, ["https://example.test/start"])
    }))

  it.effect("supports ctx.makeTabs and browser.makeSessions keyed registries", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(makeNavigationHandler())

      // 1. ctx.makeTabs: reuses named tabs, separates distinct names, supports invalidate, closes all on exit
      const tabResult = yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext()
          const tabs = yield* ctx.makeTabs
          assert.isTrue(Page.isTabs(tabs))
          assert.deepStrictEqual(tabs.toJSON(), { _id: "kurogo/Page/Tabs" })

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
          assert.strictEqual((yield* tabs.get("work")).id, work1.id)
          yield* tabs.invalidate("work")
          const work2 = yield* tabs.get("work")
          assert.notStrictEqual(work2.id, work1.id)

          return { searchId1, searchId2, cartId, searchUrl, openCount: openPages.length }
        })
      ).pipe(Effect.provide(mock.layer))

      assert.strictEqual(tabResult.searchId1, tabResult.searchId2)
      assert.notStrictEqual(tabResult.searchId1, tabResult.cartId)
      assert.strictEqual(tabResult.searchUrl, "https://app.test/search")
      assert.strictEqual(tabResult.openCount, 2)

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
          assert.notStrictEqual(aliceCtx1.id, bobCtx.id)
          assert.isTrue(Browser.isSessions(sessions))
          assert.deepStrictEqual(sessions.toJSON(), { _id: "kurogo/Browser/Sessions" })

          // sessions.page("alice") uses the persona's own BrowserContext
          const alicePage1 = yield* sessions.page("alice")
          yield* alicePage1.goto("https://chat.test/alice")
          assert.strictEqual(alicePage1.context.id, aliceCtx1.id)
          const alicePage2 = yield* sessions.page("alice")
          const aliceUrl = yield* alicePage2.url
          assert.strictEqual(alicePage1.id, alicePage2.id)
          assert.strictEqual(aliceUrl, "https://chat.test/alice")

          // Prototype keys must not leak Object.prototype properties as ContextOptions
          const widened: Browser.Sessions<string> = sessions as unknown as Browser.Sessions<string>
          const protoCtx = yield* widened.context("toString")
          assert.isDefined(protoCtx.id)

          // Invalidate alice -> next access creates a fresh context & page
          yield* sessions.invalidate("alice")
          const aliceCtx2 = yield* sessions.context("alice")
          assert.notStrictEqual(aliceCtx2.id, aliceCtx1.id)
        })
      ).pipe(Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const uaOverrides = cmds
        .filter((c) => c.method === "Emulation.setUserAgentOverride")
        .map((c) => c.params?.userAgent)
      assert.include(uaOverrides, "AliceAgent/1.0")
      assert.isAtLeast(cmds.filter((c) => c.method === "Target.closeTarget").length, 3)
    }))

  it.effect("supports Inspectable handles and Browser Layer transformers (withDefaultContext, withContextSetup, withPageSetup)", () =>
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
            assert.strictEqual(page.id, page.mainFrame.id)
            setupEvents.push(`page:${page.id}:${tok}`)
          })
        )
      )

      yield* Effect.gen(function*() {
        const browser = yield* Browser.Browser
        assert.deepStrictEqual(browser.toJSON(), { _id: "kurogo/Browser" })

        // CDP escape hatch is preserved through Browser Layer transformers
        const rootCdp = yield* Chromium.cdp(browser)
        assert.isUndefined(rootCdp.sessionId)

        yield* Effect.scoped(
          Effect.gen(function*() {
            const page = yield* browser.newPage({ userAgent: "OverrideAgent/2.0" })
            const frame = page.mainFrame
            const ctx = page.context
            assert.deepStrictEqual(page.toJSON(), { _id: "kurogo/Page", id: page.id })
            assert.deepStrictEqual(frame.toJSON(), { _id: "kurogo/Frame", id: page.id })
            assert.deepStrictEqual(ctx.toJSON(), { _id: "kurogo/BrowserContext", id: ctx.id })
          })
        )

        yield* Effect.scoped(
          Effect.gen(function*() {
            const ctx = yield* browser.newContext()
            yield* ctx.newPage
          })
        )
      }).pipe(Effect.provide(configuredBrowserLayer))

      assert.deepStrictEqual(setupEvents, [
        "ctx:ctx-1:tok-from-layer",
        "page:target-1:tok-from-layer",
        "ctx:ctx-2:tok-from-layer",
        "page:target-2:tok-from-layer"
      ])

      const cmds = yield* mock.sentCommands
      const uaOverrides = cmds.filter((c) => c.method === "Emulation.setUserAgentOverride")
      assert.deepStrictEqual(
        uaOverrides.map((c) => c.params?.userAgent),
        ["OverrideAgent/2.0", "DefaultAgent/1.0"]
      )
      const viewports = cmds.filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
      assert.strictEqual(viewports.length, 2)
      assert.strictEqual(viewports[0]?.params?.width, 1440)
      assert.isAtLeast(cmds.filter((c) => c.method === "Fetch.enable").length, 2)
    }))

  it.effect("closes scoped browser.newPage, browser.newContext, and ctx.newPage in LIFO order with Scope finalizers", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const events: Array<string> = []

      yield* Effect.scoped(
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page1 = yield* browser.newPage()
          assert.strictEqual(page1.mainFrame.id, page1.id)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("isolated-outer-finalizer")
            })
          )
          // Outer scope has not closed yet, so finalizers must NOT have run.
          assert.deepStrictEqual(events, [])

          const ctx = yield* browser.newContext()
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("ctx-outer-finalizer")
            })
          )
          const page2 = yield* ctx.newPage
          assert.strictEqual(page2.mainFrame.id, page2.id)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("page-outer-finalizer")
            })
          )

          assert.deepStrictEqual(events, [])
        })
      ).pipe(Effect.provide(mock.layer))

      assert.deepStrictEqual(events, [
        "page-outer-finalizer",
        "ctx-outer-finalizer",
        "isolated-outer-finalizer"
      ])
    }))

  it.effect("hydrates and snapshots StorageState (Playwright JSON schema, expires:-1 normalization, one-shot localStorage cleanup, and live snapshot)", () =>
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
      assert.strictEqual(decoded.cookies.length, 2)
      assert.strictEqual(decoded.origins.length, 2)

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
          assert.strictEqual(storedCookies.length, 2)
          assert.isUndefined(storedCookies[0]?.expires)
          assert.strictEqual(storedCookies[1]?.expires, 1900000000)

          // Before any page opens, snapshot preserves cookies + pending unvisited origins
          // and omits undefined optional keys so Schema.toCodecJson never encodes null
          const beforeVisit = yield* ctx.storageState
          assert.strictEqual(beforeVisit.cookies.length, 2)
          assert.isFalse("expires" in beforeVisit.cookies[0]!)
          const encodedJson = yield* Schema.encodeEffect(Schema.toCodecJson(BrowserContext.StorageState))(beforeVisit)
          assert.isFalse("expires" in (encodedJson as { cookies: Array<Record<string, unknown>> }).cookies[0]!)
          assert.deepStrictEqual(beforeVisit.origins, [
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
          // Both pending origin scripts are installed on the new page
          assert.strictEqual(addedScripts.length, 2)
          assert.isTrue(addedScripts.some((s) => s.source.includes("https://app.example.com")))
          assert.isTrue(addedScripts.some((s) => s.source.includes("https://unvisited.example.com")))

          // Navigating to https://app.example.com removes one-shot script synchronously before goto returns
          yield* page.goto("https://app.example.com/alerts")
          assert.strictEqual(removedScriptIds.length, 1)

          // Snapshot now reflects live mutated localStorage for app.example.com while retaining unvisited origin
          const afterVisit = yield* ctx.storageState
          assert.deepStrictEqual(afterVisit.origins, [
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
          assert.deepStrictEqual(afterClear.origins, [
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
          assert.strictEqual(liveEvaluateWrites, 1)
          assert.strictEqual(addedScripts.length, scriptsBeforeLive)

          // If live evaluation returns false (e.g. SecurityError / navigated away), falls back to one-shot init script
          liveWriteResult = false
          yield* Effect.scoped(
            ctx.applyStorageState({
              cookies: [],
              origins: [{ origin: "https://app.example.com", localStorage: [{ name: "fallback", value: "2" }] }]
            })
          )
          assert.strictEqual(liveEvaluateWrites, 2)
          assert.strictEqual(addedScripts.length, scriptsBeforeLive + 1)
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("filters cookies with RFC 6265 path boundary matching (/app does not match /apple)", () =>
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
          assert.deepStrictEqual(atApp.map((c) => c.name), ["app", "root"])

          const atAppChild = yield* ctx.cookies(["https://example.com/app/foo"])
          assert.deepStrictEqual(atAppChild.map((c) => c.name), ["app", "app-slash", "root"])

          const atApple = yield* ctx.cookies(["https://example.com/apple"])
          assert.deepStrictEqual(atApple.map((c) => c.name), ["root"])
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("preserves CDP cookie metadata in filtered clearCookies, skips no-op clear, and propagates fatal errors in StorageState", () =>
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
          assert.strictEqual(cmdsAfterNoop.filter((c) => c.method === "Storage.clearCookies").length, 0)

          yield* ctx.clearCookies({ name: "drop-me" })
          assert.strictEqual(setCookiesPayloads.length, 1)
          const restored = setCookiesPayloads[0]?.[0]
          assert.strictEqual(restored?.name, "keep-me")
          assert.strictEqual(restored?.url, "https://example.com/")
          assert.isUndefined(restored?.domain)
          assert.strictEqual(restored?.priority, "High")
          assert.strictEqual(restored?.sourceScheme, "Secure")
          assert.strictEqual(restored?.sourcePort, 443)
          assert.deepStrictEqual(restored?.partitionKey, {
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
          assert.strictEqual(cmds.filter((c) => c.method === "Storage.clearCookies").length, clearCountBefore)
          const deleted = cmds.filter((c) => c.method === "Network.deleteCookies")
          assert.strictEqual(deleted.length, 1)
          assert.strictEqual(deleted[0]?.params?.name, "drop-me")
          assert.strictEqual(deleted[0]?.params?.domain, "example.com")
          assert.strictEqual(deleted[0]?.params?.path, "/temp")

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
          assert.strictEqual(applyErr.code, -32000)
          // Old pending script must NOT have been removed when the replacement failed
          const removedAfter = (yield* mock.sentCommands).filter(
            (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument"
          ).length
          assert.strictEqual(removedAfter, removedBefore)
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
          assert.include(snapErr.description, "socket dropped")
        })
      ).pipe(Effect.provide(transportFailMock.layer))
    }))

  it.effect("Browser.withDefaultContext preserves defaults when overrides specify undefined keys", () =>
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
      assert.strictEqual(uaCmd?.params?.userAgent, "DefaultAgent/1.0")
      assert.strictEqual(vpCmd?.params?.width, 1280)
      assert.strictEqual(vpCmd?.params?.height, 720)
    }))

  it.effect("serializes __proto__, Map, Set, URL, Uint8Array, and Error safely in init scripts and rejects WeakMap", () =>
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
          assert.isDefined(src)
          assert.include(src, "[\"__proto__\"]:")
          const sandbox: Record<string, any> = {}
          new Function("globalThis", src!)(sandbox)
          assert.isTrue(Object.hasOwn(sandbox.__captured.p, "__proto__"))
          assert.strictEqual(Object.getPrototypeOf(sandbox.__captured.p), Object.prototype)
          assert.strictEqual(sandbox.__captured.m.get("a"), 1)
          assert.isTrue(sandbox.__captured.s.has("x"))
          assert.strictEqual(sandbox.__captured.u.href, "https://example.com/path")
          assert.deepStrictEqual(Array.from(sandbox.__captured.b), [1, 2, 3])
          assert.instanceOf(sandbox.__captured.e, TypeError)
          assert.strictEqual(sandbox.__captured.e.name, "TypeError")
          assert.strictEqual(sandbox.__captured.e.message, "bad input")

          // Unsupported exotic objects fail with EvaluationError instead of silently emitting {}
          yield* page.addInitScript((_w: WeakMap<object, number>) => {}, new WeakMap()).pipe(
            expectBrowserReason("EvaluationError")
          )
        })
      ).pipe(Effect.provide(mock.layer))
    }))

  it.effect("removes storageState one-shot init script while scope is still open when hydration races with addInitScript", () =>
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
              assert.strictEqual(removeCount, 1)
            })
          ).pipe(Effect.forkChild)

          const sessionId = yield* Deferred.await(addSeen)
          // Simulate snapshot during in-flight install: must NOT expose uncommitted pending origin.
          const midSnapshot = yield* ctx.storageState
          assert.deepStrictEqual(midSnapshot.origins, [])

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
    }))

  it.effect("supports browser.newPage(url, options?) with strict setup ordering and cleans up context on navigation failure", () =>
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
          assert.isTrue(Page.isPage(page))
        })
      ).pipe(Effect.provide(configuredLayer))

      assert.deepStrictEqual(events, ["contextSetup", "pageSetup", "goto"])
      assert.deepStrictEqual(navigations, [
        { url: "https://app.example.com/dashboard", referrer: "https://ref.example.com/" }
      ])

      const cmds = yield* mock.sentCommands
      assert.isTrue(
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
      assert.strictEqual(err.reason._tag, "NavigationError")
      const afterDisposes = (yield* mock.sentCommands).filter((c) => c.method === "Target.disposeBrowserContext").length
      assert.strictEqual(afterDisposes, beforeDisposes + 1)
    }))

  it.effect("CDP: bounds best-effort teardown RPCs when the browser stops responding and honors shorter cdpTimeout", () =>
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
          assert.isTrue(Exit.isSuccess(exit))
          break
        }
      }
      const defaultExit = fiber.pollUnsafe()
      assert.isDefined(defaultExit)
      assert.isTrue(Exit.isSuccess(defaultExit))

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
      assert.isDefined(shortExit)
      assert.isTrue(Exit.isSuccess(shortExit))
    }))

  it.effect("BiDi: bounds best-effort teardown RPCs when the remote end stops responding", () =>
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
          assert.isTrue(Exit.isSuccess(exit))
          break
        }
      }
      const exit = fiber.pollUnsafe()
      assert.isDefined(exit)
      assert.isTrue(Exit.isSuccess(exit))
    }))
})
