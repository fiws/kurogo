import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Logger,
  Option,
  Redacted,
  References,
  Scope,
  Stream
} from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserContext, Dialog, Intercept, Locator, Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { CdpError } from "kurogo/cdp"
import { Fixture, Spec } from "kurogo/testing"
import {
  expectBrowserReason,
  getLocatorOp,
  getLocatorSpec,
  type HeldCdpReply,
  makeCdpFrameInfo,
  makeCdpFrameTree,
  makeCdpNavigationHandler,
  makeControllableCdpBrowser,
  makeMockBrowser
} from "./fixtures.ts"

class PromptAnswer extends Context.Service<PromptAnswer, string>()("test/PromptAnswer") {}

export default Spec.suite("Navigation, Capture, Dialogs, Events & Input", [
  Spec.test("goto returns Option<NavigationResponse> (including 404 and None for non-HTTP) and fails with NavigationError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.navigate") {
          const url = String(cmd.params?.url)
          if (url.includes("dns-fail")) {
            return { result: { frameId: String(cmd.params?.frameId), errorText: "net::ERR_NAME_NOT_RESOLVED" } }
          }
          if (url === "about:blank") {
            return { result: { frameId: String(cmd.params?.frameId) } }
          }
          const status = url.includes("missing") ? 404 : 200
          const loaderId = `loader-${status}`
          const frameId = String(cmd.params?.frameId)
          queueMicrotask(() => {
            pushEvent(
              "Network.responseReceived",
              {
                requestId: "req-doc",
                loaderId,
                timestamp: 1,
                type: "Document",
                frameId,
                response: {
                  url,
                  status,
                  statusText: status === 404 ? "Not Found" : "OK",
                  headers: { "content-type": "text/html" },
                  mimeType: "text/html",
                  connectionReused: false,
                  connectionId: 1,
                  encodedDataLength: 100
                }
              },
              cmd.sessionId
            )
            pushEvent(
              "Page.lifecycleEvent",
              { frameId, loaderId, name: "DOMContentLoaded", timestamp: 2 },
              cmd.sessionId
            )
            pushEvent("Page.lifecycleEvent", { frameId, loaderId, name: "load", timestamp: 3 }, cmd.sessionId)
          })
          return { result: { frameId, loaderId } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        const ok = yield* page.goto("https://example.com/article", { waitUntil: "domcontentloaded" })
        if (Option.isNone(ok)) return Assert.fail("expected HTTP response")
        Assert.strictEquals(ok.value.status, 200)
        Assert.isTrue(ok.value.ok)
        Assert.strictEquals(ok.value.headers["content-type"], "text/html")

        const notFound = yield* page.goto("https://example.com/missing", { waitUntil: "load" })
        if (Option.isNone(notFound)) return Assert.fail("expected 404 HTTP response")
        Assert.strictEquals(notFound.value.status, 404)
        Assert.isFalse(notFound.value.ok)

        const blank = yield* page.goto("about:blank")
        Assert.isTrue(Option.isNone(blank))

        const navErr = yield* page.goto("https://dns-fail.invalid").pipe(expectBrowserReason("NavigationError"))
        Assert.strictEquals(navErr.errorText, "net::ERR_NAME_NOT_RESOLVED")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("page.onDialog, Dialog.autoAccept, and Dialog.autoDismiss manage dialogs cleanly", () =>
    Effect.gen(function*() {
      const decisions: Array<Record<string, unknown>> = []
      let waitTarget = 0
      let waitDeferred = yield* Deferred.make<void>()

      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.handleJavaScriptDialog") {
          decisions.push(cmd.params ?? {})
          if (decisions.length >= waitTarget) {
            Deferred.doneUnsafe(waitDeferred, Effect.void)
          }
          return { result: {} }
        }
        return undefined
      })

      const triggerDialog = Effect.fnUntraced(function*(
        sessionId: string | undefined,
        type: "alert" | "confirm" | "prompt",
        message: string
      ) {
        waitTarget = decisions.length + 1
        waitDeferred = yield* Deferred.make<void>()
        mock.pushEvent(
          "Page.javascriptDialogOpening",
          { url: "https://example.com", message, type, defaultPrompt: "" },
          sessionId
        )
        yield* Deferred.await(waitDeferred)
      })

      Assert.isTrue(Dialog.isDialogAction(Dialog.dismiss))
      Assert.isTrue(Dialog.isDialogAction(Dialog.accept()))
      Assert.isTrue(Dialog.isDialogAction(Dialog.accept(Redacted.make("secret"))))

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)

        // 1. page.onDialog with ambient R service
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog((dialog) =>
              dialog.type === "prompt"
                ? Effect.map(PromptAnswer, (ans) => Dialog.accept(Redacted.make(ans)))
                : Dialog.dismiss
            )
            yield* triggerDialog(sessionId, "prompt", "Who?")
          })
        )

        // 2. Dialog.autoAccept(promptText?)
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog(Dialog.autoAccept("layer-accepted"))
            yield* triggerDialog(sessionId, "prompt", "Auto?")
          })
        )

        // 3. Dialog.autoDismiss overriding outer Dialog.autoAccept
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog(Dialog.autoAccept("outer"))
            yield* Effect.scoped(
              Effect.gen(function*() {
                yield* page.onDialog(Dialog.autoDismiss)
                yield* triggerDialog(sessionId, "confirm", "Cancel?")
              })
            )
          })
        )

        // 4. page.onDialog survives handler defects by dismissing and handling subsequent dialogs
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog((dialog) => {
              if (dialog.message === "boom") {
                throw new Error("buggy handler")
              }
              return Dialog.accept("recovered")
            })
            yield* triggerDialog(sessionId, "alert", "boom")
            yield* triggerDialog(sessionId, "prompt", "after-boom")
          })
        )

        // 5. Dialog.autoAccept with/without prompt text and nested Dialog.autoDismiss
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog(Dialog.autoAccept("with-answer"))
            yield* triggerDialog(sessionId, "prompt", "Accept1")
          })
        )
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog(Dialog.autoAccept())
            yield* triggerDialog(sessionId, "confirm", "Accept2")
          })
        )
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onDialog(Dialog.autoAccept("outer-ignored"))
            yield* Effect.scoped(
              Effect.gen(function*() {
                yield* page.onDialog(Dialog.autoDismiss)
                yield* triggerDialog(sessionId, "confirm", "Dismiss1")
              })
            )
          })
        )

        // 6. Outside all handlers, dialogs auto-dismiss
        yield* triggerDialog(sessionId, "alert", "Unhandled")

        Assert.equals(decisions, [
          { accept: true, promptText: "effect" },
          { accept: true, promptText: "layer-accepted" },
          { accept: false },
          { accept: false },
          { accept: true, promptText: "recovered" },
          { accept: true, promptText: "with-answer" },
          { accept: true },
          { accept: false },
          { accept: false }
        ])
      }).pipe(
        Effect.provide(Page.layerIsolated()),
        Effect.provideService(PromptAnswer, "effect"),
        Effect.provide(mock.layer)
      )
    })),
  Spec.test("streams console, pageError, request, response with lazy body, and popup via page.subscribe(kind)", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Network.getResponseBody") {
          return { result: { body: "{\"hello\":\"world\"}", base64Encoded: false } }
        }
        return undefined
      })

      yield* Effect.scoped(
        Effect.gen(function*() {
          const ctx = yield* BrowserContext.BrowserContext
          const page = yield* ctx.newPage
          const ctxId = ctx.id
          const pageId = page.id
          const sessionId = mock.sessionForTarget(pageId)

          const consoleStream = yield* page.subscribe("console")
          const errorStream = yield* page.subscribe("pageError")
          const requestStream = yield* page.subscribe("request")
          const responseStream = yield* page.subscribe("response")
          const requestFailedStream = yield* page.subscribe("requestFailed")
          const popupStream = yield* page.subscribe("popup")

          mock.pushEvent(
            "Network.requestWillBeSent",
            {
              requestId: "r-1",
              loaderId: "l-1",
              documentURL: "https://example.com",
              request: { url: "https://api.example.com/data", method: "GET", headers: {} },
              timestamp: 9,
              wallTime: 9,
              initiator: { type: "script" },
              type: "XHR",
              frameId: pageId
            },
            sessionId
          )
          mock.pushEvent(
            "Network.requestWillBeSent",
            {
              requestId: "r-fail",
              loaderId: "l-1",
              documentURL: "https://example.com",
              request: { url: "https://api.example.com/down", method: "POST", headers: {} },
              timestamp: 9.5,
              wallTime: 9.5,
              initiator: { type: "script" },
              type: "Fetch",
              frameId: pageId
            },
            sessionId
          )
          mock.pushEvent(
            "Network.loadingFailed",
            {
              requestId: "r-fail",
              timestamp: 9.6,
              type: "Fetch",
              errorText: "net::ERR_CONNECTION_REFUSED",
              canceled: false
            },
            sessionId
          )

          mock.pushEvent(
            "Runtime.consoleAPICalled",
            {
              type: "log",
              args: [{ type: "string", value: "hi" }, { type: "number", value: 42 }],
              executionContextId: 1,
              timestamp: 10
            },
            sessionId
          )
          mock.pushEvent(
            "Runtime.exceptionThrown",
            {
              timestamp: 11,
              exceptionDetails: {
                exceptionId: 1,
                text: "Uncaught",
                lineNumber: 1,
                columnNumber: 2,
                exception: { type: "object", description: "TypeError: boom" }
              }
            },
            sessionId
          )
          mock.pushEvent(
            "Network.responseReceived",
            {
              requestId: "r-1",
              loaderId: "l-1",
              timestamp: 12,
              type: "Fetch",
              response: {
                url: "https://api.example.com/data",
                status: 200,
                statusText: "OK",
                headers: { "content-type": "application/json" },
                mimeType: "application/json",
                connectionReused: false,
                connectionId: 1,
                encodedDataLength: 17
              }
            },
            sessionId
          )
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-target-1",
              type: "page",
              title: "Popup",
              url: "https://example.com/popup",
              attached: false,
              openerId: pageId,
              browserContextId: ctxId
            }
          })

          const logMsg = yield* Stream.runHead(consoleStream)
          if (Option.isNone(logMsg)) return Assert.fail("expected console message")
          Assert.strictEquals(logMsg.value.text, "hi 42")

          const errMsg = yield* Stream.runHead(errorStream)
          if (Option.isNone(errMsg)) return Assert.fail("expected page error")
          Assert.strictEquals(errMsg.value.message, "TypeError: boom")

          const req = yield* Stream.runHead(requestStream)
          if (Option.isNone(req)) return Assert.fail("expected request")
          Assert.strictEquals(req.value.resourceType, "xhr")

          const resp = yield* Stream.runHead(responseStream)
          if (Option.isNone(resp)) return Assert.fail("expected response")
          const bodyBytes = yield* resp.value.body
          Assert.strictEquals(new TextDecoder().decode(bodyBytes), "{\"hello\":\"world\"}")

          const failedReq = yield* Stream.runHead(requestFailedStream)
          if (Option.isNone(failedReq)) return Assert.fail("expected requestFailed")
          Assert.strictEquals(failedReq.value.requestId, "r-fail")
          Assert.strictEquals(failedReq.value.url, "https://api.example.com/down")
          Assert.strictEquals(failedReq.value.method, "POST")
          Assert.strictEquals(failedReq.value.resourceType, "fetch")
          Assert.strictEquals(failedReq.value.errorText, "net::ERR_CONNECTION_REFUSED")
          Assert.strictEquals(failedReq.value.canceled, false)
          Assert.strictEquals(failedReq.value.frameId, pageId)

          const popup = yield* Stream.runHead(popupStream)
          if (Option.isNone(popup)) return Assert.fail("expected popup")
          Assert.strictEquals(popup.value.id, "popup-target-1")
        })
      ).pipe(Effect.provide(BrowserContext.layer()), Effect.provide(mock.layer))
    })),
  Spec.test("page.expectEvent subscribes eagerly, filters via predicate/refinement, respects DefaultTimeout, and propagates trigger failure", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)

        // 1. Eager subscription + Predicate.Refinement narrowing
        const isWarn = (
          msg: Page.ConsoleMessage
        ): msg is Page.ConsoleMessage & { readonly type: "warning" } => msg.type === "warning"

        const matched = yield* page.expectEvent(
          Effect.sync(() => {
            // Emitted synchronously inside trigger to prove subscription happened before trigger ran
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              { type: "log", args: [{ type: "string", value: "ignored" }], executionContextId: 1, timestamp: 1 },
              sessionId
            )
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              {
                type: "warning",
                args: [{ type: "string", value: "matched-warn" }],
                executionContextId: 1,
                timestamp: 2
              },
              sessionId
            )
          }),
          "console",
          isWarn
        )

        Assert.strictEquals(matched.type, "warning")
        Assert.strictEquals(matched.text, "matched-warn")

        // 2. Trigger failure cancels subscription and propagates typed trigger error
        const triggerErr = yield* page.expectEvent(Effect.fail("trigger-failed" as const), "console").pipe(
          Effect.flip
        )
        Assert.strictEquals(triggerErr, "trigger-failed")

        // 3. Respects Browser.DefaultTimeout
        const timeoutFiber = yield* page.expectEvent(Effect.void, "console").pipe(
          Browser.withDefaultTimeout("50 millis"),
          Effect.forkChild
        )
        yield* TestClock.adjust("60 millis")
        const timeoutReason = yield* Fiber.join(timeoutFiber).pipe(expectBrowserReason("TimeoutError"))
        Assert.includes(timeoutReason.operation, "expectEvent")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),
  Spec.test("page.failOnPageError races uncaught exceptions with default EvaluationError or custom onError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)

        // Clean execution succeeds normally
        const ok = yield* page.failOnPageError(Effect.succeed("clean"))
        Assert.strictEquals(ok, "clean")

        // Uncaught pageError interrupts in-flight effect and fails with EvaluationError
        const evalReason = yield* page.failOnPageError(
          Effect.gen(function*() {
            mock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 1,
                exceptionDetails: {
                  exceptionId: 1,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", description: "ReferenceError: nope" }
                }
              },
              sessionId
            )
            return yield* Effect.never
          })
        ).pipe(expectBrowserReason("EvaluationError"))
        Assert.strictEquals(evalReason.text, "ReferenceError: nope")

        // Custom onError maps PageErrorEvent to custom error type
        const customErr = yield* page.failOnPageError(
          Effect.gen(function*() {
            mock.pushEvent(
              "Runtime.exceptionThrown",
              {
                timestamp: 2,
                exceptionDetails: {
                  exceptionId: 2,
                  text: "Uncaught",
                  lineNumber: 0,
                  columnNumber: 0,
                  exception: { type: "object", description: "SyntaxError: bad" }
                }
              },
              sessionId
            )
            return yield* Effect.never
          }),
          (ev) => ({ _tag: "CustomPageCrash" as const, msg: ev.message })
        ).pipe(Effect.flip)
        Assert.equals(customErr, { _tag: "CustomPageCrash", msg: "SyntaxError: bad" })
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("page.onEvent and Page.consoleLogger handle console events and stop on scope close", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      const capturedEvents: Array<string> = []
      const loggedEntries: Array<{ readonly level: string; readonly message: unknown }> = []
      const twoEvents = yield* Deferred.make<void>()
      const fourLogs = yield* Deferred.make<void>()

      const testLogger = Logger.make<unknown, void>((opts) => {
        const text = Array.isArray(opts.message) ? opts.message.join(" ") : String(opts.message)
        if (text.startsWith("console-")) {
          loggedEntries.push({ level: opts.logLevel, message: text })
          if (loggedEntries.length >= 4) Deferred.doneUnsafe(fourLogs, Effect.void)
        }
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)

        // page.onEvent
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onEvent("console", (msg) =>
              Effect.sync(() => {
                capturedEvents.push(msg.text)
                if (capturedEvents.length >= 2) Deferred.doneUnsafe(twoEvents, Effect.void)
              }))
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              { type: "log", args: [{ type: "string", value: "ev-1" }], executionContextId: 1, timestamp: 1 },
              sessionId
            )
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              { type: "log", args: [{ type: "string", value: "ev-2" }], executionContextId: 1, timestamp: 2 },
              sessionId
            )
            yield* Deferred.await(twoEvents)
          })
        )

        // Event after onEvent scope closed is not collected
        mock.pushEvent(
          "Runtime.consoleAPICalled",
          { type: "log", args: [{ type: "string", value: "ev-after" }], executionContextId: 1, timestamp: 3 },
          sessionId
        )
        yield* Effect.yieldNow
        Assert.equals(capturedEvents, ["ev-1", "ev-2"])

        // Page.consoleLogger forwards error, warning, debug, and info levels
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.onEvent("console", Page.consoleLogger)
            for (
              const [type, msg] of [["error", "console-err"], ["warning", "console-warn"], ["debug", "console-dbg"], [
                "log",
                "console-info"
              ]] as const
            ) {
              mock.pushEvent(
                "Runtime.consoleAPICalled",
                { type, args: [{ type: "string", value: msg }], executionContextId: 1, timestamp: 4 },
                sessionId
              )
            }
            yield* Deferred.await(fourLogs)
          })
        ).pipe(
          Effect.provide(Logger.layer([testLogger])),
          Effect.provideService(References.MinimumLogLevel, "Debug")
        )

        Assert.equals(loggedEntries, [
          { level: "Error", message: "console-err" },
          { level: "Warn", message: "console-warn" },
          { level: "Debug", message: "console-dbg" },
          { level: "Info", message: "console-info" }
        ])
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("page.withPopup and page.onPopup deliver popup Page handles and close popups cleanly", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.scoped(
        Effect.gen(function*() {
          const ctx = yield* BrowserContext.BrowserContext
          const page = yield* ctx.newPage
          const ctxId = ctx.id
          const pageId = page.id

          // 1. page.withPopup eagerly subscribes, passes popup Page handle, and closes popup on exit
          const popupInfo = yield* page.withPopup(
            Effect.sync(() => {
              mock.pushEvent("Target.targetCreated", {
                targetInfo: {
                  targetId: "popup-with-1",
                  type: "page",
                  title: "Popup 1",
                  url: "https://example.com/popup-1",
                  attached: false,
                  openerId: pageId,
                  browserContextId: ctxId
                }
              })
            }),
            (popup) => Effect.succeed({ pId: popup.id, fId: popup.mainFrame.id })
          )

          Assert.equals(popupInfo, { pId: "popup-with-1", fId: "popup-with-1" })
          const closeCmd = (yield* mock.sentCommands).find(
            (c) => c.method === "Target.closeTarget" && c.params?.targetId === "popup-with-1"
          )
          Assert.defined(closeCmd)

          // 2. page.onPopup handles background popups with popup Page handle
          const seenPopup = yield* Deferred.make<{ readonly pId: string; readonly fId: string }>()
          yield* Effect.scoped(
            Effect.gen(function*() {
              yield* page.onPopup((popup) =>
                Deferred.succeed(seenPopup, { pId: popup.id, fId: popup.mainFrame.id }).pipe(Effect.asVoid)
              )
              mock.pushEvent("Target.targetCreated", {
                targetInfo: {
                  targetId: "popup-layer-2",
                  type: "page",
                  title: "Popup 2",
                  url: "https://example.com/popup-2",
                  attached: false,
                  openerId: pageId,
                  browserContextId: ctxId
                }
              })
              const result = yield* Deferred.await(seenPopup)
              Assert.equals(result, { pId: "popup-layer-2", fId: "popup-layer-2" })
            })
          )
        })
      ).pipe(Effect.provide(BrowserContext.layer()), Effect.provide(mock.layer))
    })),
  Spec.test("captures screenshot/pdf and removes scoped init scripts via page.addInitScript", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* page.addInitScript((flag: boolean) => {
              void flag
            }, true)
            const png = yield* page.screenshot({ omitBackground: true })
            Assert.greaterThan(png.byteLength, 0)

            const pdf = yield* page.pdf({ printBackground: true })
            Assert.greaterThan(pdf.byteLength, 0)
          })
        )

        // Verify addInitScript removed its script on exit
        Assert.strictEquals(
          (yield* mock.sentCommands).filter((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument").length,
          1
        )

        // Second scoped addInitScript removes its script on scope exit
        yield* Effect.scoped(
          page.addInitScript((n: number) => {
            void n
          }, 7)
        )
        Assert.strictEquals(
          (yield* mock.sentCommands).filter((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument").length,
          2
        )
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      Assert.strictEquals(cmds.filter((c) => c.method === "Page.addScriptToEvaluateOnNewDocument").length, 2)
      const bgOverrides = cmds.filter((c) => c.method === "Emulation.setDefaultBackgroundColorOverride")
      Assert.strictEquals(bgOverrides.length, 2)
    })),
  Spec.test("serializes concurrent omitBackground screenshots so background overrides never interleave", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.flatMap(Page.Page, (page) =>
        Effect.all(
          [
            page.screenshot({ omitBackground: true }),
            page.screenshot({ omitBackground: true })
          ],
          { concurrency: "unbounded" }
        )).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const relevant = cmds
        .filter((c) =>
          c.method === "Emulation.setDefaultBackgroundColorOverride" || c.method === "Page.captureScreenshot"
        )
        .map((c) =>
          c.method === "Page.captureScreenshot"
            ? "capture"
            : c.params?.color !== undefined
            ? "override"
            : "reset"
        )
      Assert.equals(relevant, ["override", "capture", "reset", "override", "capture", "reset"])
    })),
  Spec.test("reload and history navigation subscribe eagerly before sending CDP commands", () =>
    Effect.gen(function*() {
      let activeFrameId = ""
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.getNavigationHistory") {
          return {
            result: {
              currentIndex: 1,
              entries: [
                {
                  id: 10,
                  url: "https://example.com/prev",
                  userTypedURL: "https://example.com/prev",
                  title: "Prev",
                  transitionType: "link"
                },
                {
                  id: 11,
                  url: "https://example.com/cur",
                  userTypedURL: "https://example.com/cur",
                  title: "Cur",
                  transitionType: "link"
                },
                {
                  id: 12,
                  url: "https://example.com/next",
                  userTypedURL: "https://example.com/next",
                  title: "Next",
                  transitionType: "link"
                }
              ]
            }
          }
        }
        if (cmd.method === "Page.reload" || cmd.method === "Page.navigateToHistoryEntry") {
          const url = cmd.method === "Page.reload"
            ? "https://example.com/cur"
            : cmd.params?.entryId === 10
            ? "https://example.com/prev"
            : "https://example.com/next"
          pushEvent(
            "Network.responseReceived",
            {
              requestId: "req-nav",
              loaderId: "loader-nav",
              timestamp: 1,
              type: "Document",
              frameId: activeFrameId,
              response: {
                url,
                status: 200,
                statusText: "OK",
                headers: { "content-type": "text/html" },
                mimeType: "text/html",
                connectionReused: false,
                connectionId: 1,
                encodedDataLength: 50
              }
            },
            cmd.sessionId
          )
          pushEvent(
            "Page.lifecycleEvent",
            { frameId: activeFrameId, loaderId: "loader-nav", name: "load", timestamp: 2 },
            cmd.sessionId
          )
          return { result: {} }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        activeFrameId = page.id

        const reloaded = yield* page.reload()
        if (Option.isNone(reloaded)) return Assert.fail("expected reload response")
        Assert.strictEquals(reloaded.value.url, "https://example.com/cur")

        const back = yield* page.goBack()
        if (Option.isNone(back)) return Assert.fail("expected goBack response")
        Assert.strictEquals(back.value.url, "https://example.com/prev")

        const forward = yield* page.goForward()
        if (Option.isNone(forward)) return Assert.fail("expected goForward response")
        Assert.strictEquals(forward.value.url, "https://example.com/next")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("addInitScript safely serializes special JS values, includes __name guard, and rejects circular args", () =>
    Effect.gen(function*() {
      const addedSources: Array<string> = []
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
          addedSources.push(String(cmd.params?.source ?? ""))
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        yield* Effect.scoped(
          page.addInitScript(
            (a: undefined, b: number, c: number, d: number, e: bigint) => {
              void a
              void b
              void c
              void d
              void e
            },
            undefined,
            Number.NaN,
            Infinity,
            -0,
            42n
          )
        )

        Assert.strictEquals(addedSources.length, 1)
        Assert.includes(addedSources[0], "const __name = (target) => target;")
        Assert.includes(addedSources[0], "(undefined,NaN,Infinity,-0,42n)")

        const circular: Record<string, unknown> = {}
        circular.self = circular
        const err = yield* Effect.scoped(
          page.addInitScript((val: unknown) => {
            void val
          }, circular)
        ).pipe(expectBrowserReason("EvaluationError"))
        Assert.includes(err.message, "circular")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("surfaces malformed base64 payloads from screenshot and pdf as typed BrowserError", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.captureScreenshot" || cmd.method === "Page.printToPDF") {
          return { result: { data: "not!valid!base64" } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        const ssErr = yield* page.screenshot().pipe(expectBrowserReason("ProtocolError"))
        Assert.strictEquals(ssErr.method, "Page.captureScreenshot")
        Assert.includes(ssErr.message, "Page.captureScreenshot")

        const pdfErr = yield* page.pdf().pipe(expectBrowserReason("ProtocolError"))
        Assert.strictEquals(pdfErr.method, "Page.printToPDF")
        Assert.includes(pdfErr.message, "Page.printToPDF")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("populates pre-existing childFrames from getFrameTree, supports page.childFrame, and ignores unfiltered loadEventFired on child frames", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              {
                id: "frame-main",
                loaderId: "loader-1",
                url: "https://example.com",
                name: "",
                domainAndRegistry: "example.com"
              },
              [{
                frame: {
                  id: "frame-child",
                  parentId: "frame-main",
                  loaderId: "loader-2",
                  url: "https://example.com/embed",
                  name: "embed",
                  domainAndRegistry: "example.com"
                }
              }]
            )
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        const allFrames = yield* page.frames
        Assert.equals(allFrames.map((f) => f.id), ["frame-main", "frame-child"])

        const children = yield* page.mainFrame.children
        Assert.strictEquals(children.length, 1)
        Assert.strictEquals(children[0].url, "https://example.com/embed")
        Assert.strictEquals(children[0].name, "embed")

        const sessionId = (yield* Chromium.cdpSession(page)).sessionId

        // page.childFrame("embed") ignores main-frame loadEventFired and waits for child's lifecycleEvent
        const embedFrame = yield* page.childFrame("embed")
        const loadFiber = yield* embedFrame.waitForLoadState("load").pipe(Effect.forkChild)
        yield* Effect.yieldNow
        mock.pushEvent("Page.loadEventFired", { timestamp: 1 }, sessionId)
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "frame-main", loaderId: "loader-1", name: "load", timestamp: 2 },
          sessionId
        )
        yield* Effect.yieldNow
        Assert.isUndefined(loadFiber.pollUnsafe())

        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "frame-child", loaderId: "loader-2", name: "load", timestamp: 3 },
          sessionId
        )
        yield* Fiber.join(loadFiber)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("CDP page.subscribe('popup') preserves multiple buffered popups across sequential Stream.runHead reads", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.scoped(
        Effect.gen(function*() {
          const ctx = yield* BrowserContext.BrowserContext
          const page = yield* ctx.newPage
          const ctxId = ctx.id
          const pageId = page.id
          const popupStream = yield* page.subscribe("popup")

          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-a",
              type: "page",
              title: "A",
              url: "https://example.com/a",
              attached: false,
              openerId: pageId,
              browserContextId: ctxId
            }
          })
          mock.pushEvent("Target.targetCreated", {
            targetInfo: {
              targetId: "popup-b",
              type: "page",
              title: "B",
              url: "https://example.com/b",
              attached: false,
              openerId: pageId,
              browserContextId: ctxId
            }
          })

          yield* Effect.yieldNow
          yield* Effect.yieldNow

          const first = yield* Stream.runHead(popupStream)
          const second = yield* Stream.runHead(popupStream)
          Assert.isTrue(Option.isSome(first))
          Assert.isTrue(Option.isSome(second))
          if (Option.isSome(first) && Option.isSome(second)) {
            Assert.strictEquals(first.value.id, "popup-a")
            Assert.strictEquals(second.value.id, "popup-b")
          }
        })
      ).pipe(Effect.provide(BrowserContext.layer()), Effect.provide(mock.layer))
    })),
  Spec.test("CDP waitForLoadState checks readyState accurately and does not fall back to main frame for child frames", () =>
    Effect.gen(function*() {
      let mainReadyState = "complete"
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          return {
            result: makeCdpFrameTree(
              { id: "target-1", loaderId: "loader-init", url: "https://example.com" },
              [{
                frame: {
                  id: "child-frame-1",
                  parentId: "target-1",
                  loaderId: "loader-child",
                  url: "https://example.com/embed"
                }
              }]
            )
          }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("document.readyState")) {
            if (cmd.params?.executionContextId === 42) {
              return { error: { code: -32000, message: "Cannot find context with specified id" } }
            }
            return { result: { result: { type: "string", value: mainReadyState } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)

        yield* page.waitForLoadState("load")
        yield* page.waitForLoadState("domcontentloaded")

        mock.pushEvent(
          "Runtime.executionContextCreated",
          {
            context: {
              id: 42,
              origin: "https://example.com",
              name: "",
              auxData: { frameId: "child-frame-1", isDefault: true }
            }
          },
          sessionId
        )
        yield* Effect.yieldNow

        const child = yield* page.childFrame(0)
        const childLoadFiber = yield* child.waitForLoadState("load").pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        Assert.isUndefined(childLoadFiber.pollUnsafe())
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "child-frame-1", loaderId: "loader-child", name: "load", timestamp: 1 },
          sessionId
        )
        yield* Fiber.join(childLoadFiber)

        // Second waitForLoadState on child must not reuse the evicted stale executionContextId 42
        const childSecondFiber = yield* child.waitForLoadState("load").pipe(Effect.forkChild)
        yield* Effect.yieldNow
        Assert.isUndefined(childSecondFiber.pollUnsafe())
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: "child-frame-1", loaderId: "loader-child", name: "load", timestamp: 2 },
          sessionId
        )
        yield* Fiber.join(childSecondFiber)

        const cmds = yield* mock.sentCommands
        const staleCtxCalls = cmds.filter(
          (c) => c.method === "Runtime.callFunctionOn" && c.params?.executionContextId === 42
        )
        Assert.strictEquals(staleCtxCalls.length, 1)

        // "interactive" satisfies domcontentloaded immediately, but waits for "load"
        mainReadyState = "interactive"
        yield* page.waitForLoadState("domcontentloaded")
        const loadFiber = yield* page.waitForLoadState("load").pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        Assert.isUndefined(loadFiber.pollUnsafe())
        mock.pushEvent(
          "Page.lifecycleEvent",
          { frameId: pageId, loaderId: "loader-init", name: "load", timestamp: 3 },
          sessionId
        )
        yield* Fiber.join(loadFiber)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("keyboard.withHeld and keyboard.shortcut guarantee modifier release in reverse order even on failure", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // keyboard.withHeld releases Shift even when body fails
        const failExit = yield* Effect.exit(
          page.keyboard.withHeld(Effect.fail("body-err" as const), "Shift")
        )
        Assert.isTrue(Exit.isFailure(failExit))

        // keyboard.shortcut presses Control down, Shift down, a down+up, Shift up, Control up
        yield* page.keyboard.shortcut("Control", "Shift", "a")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const keyEvents = (yield* mock.sentCommands)
        .filter((c) => c.method === "Input.dispatchKeyEvent")
        .map((c) => `${c.params?.type}:${c.params?.key}`)

      Assert.equals(keyEvents, [
        "rawKeyDown:Shift",
        "keyUp:Shift",
        "rawKeyDown:Control",
        "rawKeyDown:Shift",
        "keyDown:A",
        "keyUp:A",
        "keyUp:Shift",
        "keyUp:Control"
      ])
    })),
  Spec.test("mouse.down/up/wheel read coordinates lazily, mouse.withButtonDown releases on failure, and mouse.drag supports Point and Locator endpoints", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const op = getLocatorOp(cmd.params)
          const spec = getLocatorSpec(cmd.params)
          if (op === "boundingBox") {
            const box = spec?.selector === "#source"
              ? { x: 10, y: 20, width: 40, height: 20 } // center: (30, 30)
              : { x: 200, y: 100, width: 60, height: 40 } // center: (230, 120)
            return { result: { result: { type: "object", value: { status: "ok", value: box } } } }
          }
          if (op === "scrollIntoView") {
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        const lazyMouseSeq = page.mouse.move(120, 240).pipe(
          Effect.andThen(page.mouse.down()),
          Effect.andThen(page.mouse.up()),
          Effect.andThen(page.mouse.wheel(0, 80))
        )
        yield* lazyMouseSeq

        // mouse.withButtonDown releases button even when body fails
        const failExit = yield* Effect.exit(
          page.mouse.withButtonDown(
            page.mouse.move(150, 260).pipe(Effect.andThen(Effect.fail("drag-abort" as const))),
            { button: "right" }
          )
        )
        Assert.isTrue(Exit.isFailure(failExit))

        // mouse.drag with Point -> Point
        yield* page.mouse.drag({ x: 10, y: 15 }, { x: 50, y: 55 }, { steps: 2 })

        // mouse.drag with Locator -> Locator (resolves element centers via Frame)
        yield* page.mouse.drag(Locator.css("#source"), Locator.css("#target"))
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const mouseEvents = (yield* mock.sentCommands)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => ({
          type: c.params?.type,
          x: c.params?.x,
          y: c.params?.y,
          button: c.params?.button
        }))

      // 1. Lazy coordinates
      Assert.equals(mouseEvents.slice(0, 4), [
        { type: "mouseMoved", x: 120, y: 240, button: undefined },
        { type: "mousePressed", x: 120, y: 240, button: "left" },
        { type: "mouseReleased", x: 120, y: 240, button: "left" },
        { type: "mouseWheel", x: 120, y: 240, button: undefined }
      ])

      // 2. withButtonDown({ button: "right" }) pressed at (120,240), moved to (150,260), released at (150,260)
      Assert.equals(mouseEvents.slice(4, 7), [
        { type: "mousePressed", x: 120, y: 240, button: "right" },
        { type: "mouseMoved", x: 150, y: 260, button: undefined },
        { type: "mouseReleased", x: 150, y: 260, button: "right" }
      ])

      // 3. Point -> Point drag with 2 steps
      Assert.equals(mouseEvents.slice(7, 12), [
        { type: "mouseMoved", x: 10, y: 15, button: undefined },
        { type: "mousePressed", x: 10, y: 15, button: "left" },
        { type: "mouseMoved", x: 30, y: 35, button: undefined },
        { type: "mouseMoved", x: 50, y: 55, button: undefined },
        { type: "mouseReleased", x: 50, y: 55, button: "left" }
      ])

      // 4. Locator -> Locator drag from #source center (30, 30) to #target center (230, 120)
      Assert.equals(mouseEvents.slice(12), [
        { type: "mouseMoved", x: 30, y: 30, button: undefined },
        { type: "mousePressed", x: 30, y: 30, button: "left" },
        { type: "mouseMoved", x: 230, y: 120, button: undefined },
        { type: "mouseReleased", x: 230, y: 120, button: "left" }
      ])
    })),
  Spec.test("resolves relative URLs against ContextOptions.baseUrl in goto and waitForUrl", () =>
    Effect.gen(function*() {
      const navigatedUrls: Array<string> = []
      const mock = yield* makeMockBrowser(
        makeCdpNavigationHandler({
          onNavigate: (url) => {
            navigatedUrls.push(url)
          }
        })
      )

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        yield* page.goto("/alerts?tab=1")
        Assert.strictEquals(yield* page.waitForUrl("/alerts"), "http://localhost:3000/alerts?tab=1")
        Assert.strictEquals(yield* page.waitForUrl("alerts"), "http://localhost:3000/alerts?tab=1")
        // Root-relative "/" must NOT falsely match "/alerts?tab=1" via substring "/"
        const rootWait = yield* page.waitForUrl("/").pipe(
          Browser.withDefaultTimeout("50 millis"),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("100 millis")
        yield* Fiber.join(rootWait)

        yield* page.goto("rules/new")
        Assert.strictEquals(yield* page.waitForUrl("./rules/new"), "http://localhost:3000/app/rules/new")

        yield* page.goto("https://other.example.com/status")
        yield* page.goto("about:blank")
      }).pipe(
        Effect.provide(Page.layerIsolated({ baseUrl: "http://localhost:3000/app/" })),
        Effect.provide(mock.layer)
      )

      Assert.equals(navigatedUrls, [
        "http://localhost:3000/alerts?tab=1",
        "http://localhost:3000/app/rules/new",
        "https://other.example.com/status",
        "about:blank"
      ])
    })).pipe(Spec.provide(Fixture.testClock())),
  Spec.test("page.expectEvent, failOnPageError, and withPopup preserve outer Scope and withPopup respects defaultTimeout and trigger failure", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(undefined, { defaultTimeout: "50 millis" })
      const finalized: Array<string> = []

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const ctxId = page.context.id
        const sessionId = mock.sessionForTarget(pageId)
        const outerScope = yield* Scope.make()

        // 1. expectEvent preserves caller's Scope
        const consoleEv = yield* page.expectEvent(
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() => Effect.sync(() => finalized.push("expectEvent")))
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              { type: "log", args: [{ type: "string", value: "scoped-log" }], executionContextId: 1, timestamp: 1 },
              sessionId
            )
          }),
          "console"
        ).pipe(Scope.provide(outerScope))
        Assert.strictEquals(consoleEv.text, "scoped-log")
        Assert.equals([...finalized], [])

        // 2. failOnPageError preserves caller's Scope
        const res = yield* page.failOnPageError(
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() => Effect.sync(() => finalized.push("failOnPageError")))
            return "ok"
          })
        ).pipe(Scope.provide(outerScope))
        Assert.strictEquals(res, "ok")
        Assert.equals([...finalized], [])

        // 3. withPopup preserves caller's Scope on trigger
        const popupId = yield* page.withPopup(
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() => Effect.sync(() => finalized.push("withPopup")))
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "popup-scoped-1",
                type: "page",
                title: "Popup",
                url: "https://popup.test",
                attached: false,
                openerId: pageId,
                canAccessOpener: true,
                browserContextId: ctxId
              }
            })
          }),
          (popup) => Effect.succeed(popup.id)
        ).pipe(Scope.provide(outerScope))
        Assert.strictEquals(popupId, "popup-scoped-1")
        Assert.equals([...finalized], [])

        yield* Scope.close(outerScope, Exit.void)
        Assert.equals([...finalized], ["withPopup", "failOnPageError", "expectEvent"])

        // 4. withPopup respects pageDriver.defaultTimeout
        const timeoutFiber = yield* page.withPopup(Effect.void, (popup) => Effect.succeed(popup.id)).pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("60 millis")
        const timeoutErr = yield* Fiber.join(timeoutFiber)
        Assert.strictEquals(timeoutErr.operation, "withPopup")

        // 5. withPopup eagerly interrupts listener, closes any popup opened before trigger fails, and fails immediately
        const triggerFail = yield* page.withPopup(
          Effect.gen(function*() {
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "popup-trigger-fail",
                type: "page",
                title: "Popup Fail",
                url: "https://popup.test/fail",
                attached: false,
                openerId: pageId,
                canAccessOpener: true,
                browserContextId: ctxId
              }
            })
            // Allow the popup target to attach and enqueue on the popup channel before trigger fails
            let openIds = (yield* page.context.pages).map((p) => p.id)
            while (!openIds.includes("popup-trigger-fail")) {
              yield* Effect.yieldNow
              openIds = (yield* page.context.pages).map((p) => p.id)
            }
            return yield* Effect.fail("trigger-boom" as const)
          }),
          (popup) => Effect.succeed(popup.id)
        ).pipe(Effect.flip)
        Assert.strictEquals(triggerFail, "trigger-boom")
        const closedPopupCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Target.closeTarget" && c.params?.targetId === "popup-trigger-fail"
        )
        Assert.defined(closedPopupCmd)

        // 6. Predicate defect in page.expectEvent propagates immediately as a defect instead of hanging until timeout
        const defectExit = yield* page.expectEvent(
          Effect.sync(() => {
            mock.pushEvent(
              "Runtime.consoleAPICalled",
              { type: "log", args: [{ type: "string", value: "boom" }], executionContextId: 1, timestamp: 2 },
              sessionId
            )
          }),
          "console",
          () => {
            throw new Error("predicate-defect")
          }
        ).pipe(Effect.exit)
        Assert.isTrue(Exit.isFailure(defectExit))
        Assert.includes(String(defectExit), "predicate-defect")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),
  Spec.test("updates page.url and frame.url on CDP Page.navigatedWithinDocument (main frame and OOPIF) and closes OOPIFs on Page close", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId !== undefined && cmd.sessionId === mock.sessionForTarget("oopif-1")) {
            return {
              result: makeCdpFrameTree({
                id: "oopif-1",
                loaderId: "loader-oopif",
                url: "https://embed.test/start",
                name: "embed",
                domainAndRegistry: "embed.test"
              })
            }
          }
          if (cmd.sessionId !== undefined && cmd.sessionId === mock.sessionForTarget("popup-oopif-host")) {
            return {
              result: makeCdpFrameTree(
                {
                  id: "popup-oopif-host",
                  loaderId: "loader-popup",
                  url: "https://spa.test/popup",
                  name: "",
                  domainAndRegistry: "spa.test"
                },
                [{
                  frame: {
                    id: "oopif-1",
                    parentId: "popup-oopif-host",
                    loaderId: "loader-oopif",
                    url: "https://embed.test/start",
                    name: "embed",
                    domainAndRegistry: "embed.test"
                  }
                }]
              )
            }
          }
          return {
            result: makeCdpFrameTree({
              id: "target-1",
              loaderId: "loader-main",
              url: "https://spa.test/home",
              name: "",
              domainAndRegistry: "spa.test"
            })
          }
        }
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: [{
                targetId: "oopif-1",
                type: "iframe",
                title: "Embed",
                url: "https://embed.test/start",
                attached: false,
                canAccessOpener: false
              }]
            }
          }
        }
        if (cmd.method === "DOM.describeNode") {
          return { result: { node: { frameId: "oopif-1", localName: "iframe", nodeName: "IFRAME" } } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (getLocatorOp(cmd.params) === "count") {
            return { result: { result: { type: "number", value: 1 } } }
          }
          if (decl.includes("__h.resolveSingle(spec)")) {
            return { result: { result: { type: "object", objectId: "iframe-obj-1" } } }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const ctxId = page.context.id
        const sessionId = mock.sessionForTarget(pageId)
        Assert.strictEquals(yield* page.url, "https://spa.test/home")

        // 1. Main frame same-document navigation updates page.url & waitForUrl
        const mainWait = yield* page.waitForUrl("#profile").pipe(Effect.forkChild)
        mock.pushEvent(
          "Page.navigatedWithinDocument",
          { frameId: pageId, url: "https://spa.test/settings#profile", navigationType: "historyApi" },
          sessionId
        )
        yield* TestClock.adjust("10 millis")
        Assert.strictEquals(yield* Fiber.join(mainWait), "https://spa.test/settings#profile")
        Assert.strictEquals(yield* page.url, "https://spa.test/settings#profile")

        // 2. Open a popup containing an OOPIF, verify navigatedWithinDocument on OOPIF,
        //    and verify page.withPopup's PageDriver.close detaches the OOPIF session immediately
        //    even while the outer context scope stays open
        let oopifSessionId: string | undefined = undefined
        yield* page.withPopup(
          Effect.sync(() => {
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "popup-oopif-host",
                type: "page",
                title: "Popup",
                url: "https://spa.test/popup",
                attached: false,
                openerId: pageId,
                canAccessOpener: true,
                browserContextId: ctxId
              }
            })
          }),
          (popup) =>
            Effect.gen(function*() {
              const embed = yield* popup.frame(Locator.css("iframe#embed"))
              Assert.strictEquals(yield* embed.url, "https://embed.test/start")
              oopifSessionId = mock.sessionForTarget("oopif-1")
              const oopifWait = yield* embed.waitForUrl("#step2").pipe(Effect.forkChild)
              mock.pushEvent(
                "Page.navigatedWithinDocument",
                { frameId: "oopif-1", url: "https://embed.test/start#step2", navigationType: "fragment" },
                oopifSessionId
              )
              yield* TestClock.adjust("10 millis")
              Assert.strictEquals(yield* Fiber.join(oopifWait), "https://embed.test/start#step2")
              Assert.strictEquals(yield* embed.url, "https://embed.test/start#step2")
            })
        )

        Assert.defined(oopifSessionId)
        const detachCmd = (yield* mock.sentCommands).find(
          (c) => c.method === "Target.detachFromTarget" && c.params?.sessionId === oopifSessionId
        )
        Assert.defined(detachCmd)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),
  Spec.test("tracks CDP held keyboard modifiers, DOM codes, punctuation VK codes, standard keys, and mouse drag buttons bitmask", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()

      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        // 1. DOM key code & character shortcuts track held modifiers bitmask and shiftKey consistently
        yield* page.keyboard.shortcut("Control", "Shift", "KeyA")
        yield* page.keyboard.shortcut("Shift", "a")
        yield* page.keyboard.shortcut("Shift", ".")
        // 2. Punctuation VK codes & standard keys (F1, F12, Insert, Pause, Return, ShiftLeft, Digit1)
        yield* page.keyboard.press(".")
        yield* page.keyboard.press("-")
        yield* page.keyboard.press("F12")
        yield* page.keyboard.press("Insert")
        yield* page.keyboard.press("Pause")
        yield* page.keyboard.press("Return")
        yield* page.keyboard.withHeld(page.keyboard.press("Digit1"), "Alt")
        yield* page.keyboard.withHeld(page.keyboard.press("F1"), "ShiftLeft")

        // 3. mouse.drag passes held buttons bitmask (1) on mouseMoved and restores 0 after release
        yield* page.mouse.drag({ x: 10, y: 20 }, { x: 110, y: 120 }, { steps: 2 })
        yield* page.mouse.move(200, 200)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      const cmds = yield* mock.sentCommands
      const keyEvents = cmds.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params ?? {})

      // Shortcut: Control down (mod 2), Shift down (mod 10), KeyA down (mod 10, vk 65, no text, unmodifiedText 'A'),
      // KeyA up (mod 10), Shift up (mod 2), Control up (mod 0)
      const shortcutDownA = keyEvents.find((e) => e.code === "KeyA" && e.type === "keyDown" && e.modifiers === 10)
      Assert.defined(shortcutDownA)
      Assert.strictEquals(shortcutDownA?.key, "A")
      Assert.strictEquals(shortcutDownA?.windowsVirtualKeyCode, 65)
      Assert.strictEquals(shortcutDownA?.modifiers, 10)
      Assert.strictEquals(shortcutDownA?.text, undefined)
      Assert.strictEquals(shortcutDownA?.unmodifiedText, "A")

      // Shift + "a" shifts to "A" with text "A" (matching Shift + "KeyA"), and Shift + "." shifts to ">"
      const shiftCharA = keyEvents.find((e) => e.code === "KeyA" && e.type === "keyDown" && e.modifiers === 8)
      Assert.strictEquals(shiftCharA?.key, "A")
      Assert.strictEquals(shiftCharA?.text, "A")
      Assert.strictEquals(shiftCharA?.windowsVirtualKeyCode, 65)
      const shiftPeriod = keyEvents.find((e) => e.code === "Period" && e.type === "keyDown" && e.modifiers === 8)
      Assert.strictEquals(shiftPeriod?.key, ">")
      Assert.strictEquals(shiftPeriod?.text, ">")
      Assert.strictEquals(shiftPeriod?.windowsVirtualKeyCode, 190)

      const periodDown = keyEvents.find((e) => e.key === "." && e.type === "keyDown")
      Assert.strictEquals(periodDown?.code, "Period")
      Assert.strictEquals(periodDown?.windowsVirtualKeyCode, 190)

      const minusDown = keyEvents.find((e) => e.key === "-" && e.type === "keyDown")
      Assert.strictEquals(minusDown?.code, "Minus")
      Assert.strictEquals(minusDown?.windowsVirtualKeyCode, 189)

      Assert.strictEquals(keyEvents.find((e) => e.key === "F12" && e.type === "rawKeyDown")?.windowsVirtualKeyCode, 123)
      Assert.strictEquals(
        keyEvents.find((e) => e.key === "Insert" && e.type === "rawKeyDown")?.windowsVirtualKeyCode,
        45
      )
      Assert.strictEquals(
        keyEvents.find((e) => e.key === "Pause" && e.type === "rawKeyDown")?.windowsVirtualKeyCode,
        19
      )
      const returnDown = keyEvents.find((e) => e.code === "Enter" && e.type === "keyDown")
      Assert.strictEquals(returnDown?.key, "Enter")
      Assert.strictEquals(returnDown?.windowsVirtualKeyCode, 13)

      const altDigit1 = keyEvents.find((e) => e.code === "Digit1" && e.type === "keyDown")
      Assert.strictEquals(altDigit1?.key, "1")
      Assert.strictEquals(altDigit1?.modifiers, 1)
      Assert.strictEquals(altDigit1?.windowsVirtualKeyCode, 49)
      Assert.strictEquals(altDigit1?.text, undefined)

      const shiftF1 = keyEvents.find((e) => e.key === "F1" && e.type === "rawKeyDown")
      Assert.strictEquals(shiftF1?.modifiers, 8)
      Assert.strictEquals(shiftF1?.windowsVirtualKeyCode, 112)

      const mouseMoves = cmds
        .filter((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseMoved")
        .map((c) => c.params ?? {})
      // Move to start (buttons 0), 2 drag steps (buttons 1), final move after release (buttons 0)
      Assert.equals(mouseMoves.map((m) => m.buttons), [0, 1, 1, 0])
    })),
  Spec.test("handles CDP commit response capture, pre-reply legacy load events, same-doc history navigation, and stream-end waiter settlement", () =>
    Effect.gen(function*() {
      let legacyMode = false
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Page.setLifecycleEventsEnabled" && legacyMode) {
          return { error: { code: -32601, message: "not supported" } }
        }
        if (cmd.method === "Page.navigate") {
          const url = String(cmd.params?.url)
          const loaderId = `loader-${cmd.id}`
          if (url.includes("commit-resp")) {
            // Push response immediately BEFORE Page.navigate reply
            pushEvent(
              "Network.responseReceived",
              {
                requestId: "req-commit",
                loaderId,
                timestamp: 1,
                type: "Document",
                frameId: String(cmd.params?.frameId),
                response: {
                  url,
                  status: 201,
                  statusText: "Created",
                  headers: { "content-type": "text/html" },
                  mimeType: "text/html",
                  fromDiskCache: false,
                  fromServiceWorker: false
                }
              },
              cmd.sessionId
            )
            return { result: { frameId: String(cmd.params?.frameId), loaderId } }
          }
          if (url.includes("legacy-early")) {
            // Fire legacy loadEventFired BEFORE Page.navigate reply
            pushEvent("Page.loadEventFired", { timestamp: 2 }, cmd.sessionId)
            return { result: { frameId: String(cmd.params?.frameId), loaderId } }
          }
          return { result: { frameId: String(cmd.params?.frameId), loaderId } }
        }
        if (cmd.method === "Page.getNavigationHistory") {
          return {
            result: {
              currentIndex: 1,
              entries: [
                {
                  id: 10,
                  url: "https://spa.test/#one",
                  userTypedURL: "https://spa.test/#one",
                  title: "",
                  transitionType: "typed"
                },
                {
                  id: 11,
                  url: "https://spa.test/#two",
                  userTypedURL: "https://spa.test/#two",
                  title: "",
                  transitionType: "typed"
                }
              ]
            }
          }
        }
        if (cmd.method === "Page.navigateToHistoryEntry") {
          queueMicrotask(() => {
            pushEvent(
              "Page.navigatedWithinDocument",
              { frameId: "target-1", url: "https://spa.test/#one", navigationType: "historyApi" },
              cmd.sessionId
            )
          })
          return { result: {} }
        }
        return undefined
      })

      // 1. commit response capture & same-document goBack
      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const res = yield* page.goto("https://app.test/commit-resp", { waitUntil: "commit" })
        Assert.isTrue(Option.isSome(res))
        Assert.strictEquals(Option.getOrThrow(res).status, 201)

        const backRes = yield* page.goBack()
        Assert.isTrue(Option.isNone(backRes))
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))

      // 2. Legacy loadEventFired arriving before Page.navigate reply settles instead of hanging
      legacyMode = true
      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        yield* page.goto("https://app.test/legacy-early", { waitUntil: "load" })

        // 3. waitForLoadState settles with ClosedError when CDP session detaches
        const pageId = page.id
        const sessionId = mock.sessionForTarget(pageId)
        const waitFiber = yield* page.waitForLoadState("load").pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        mock.pushEvent("Target.detachedFromTarget", { sessionId, targetId: pageId })
        const closedErr = yield* Fiber.join(waitFiber)
        Assert.strictEquals(closedErr.target, "page")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  (() => {
    const makeOopifMock = Effect.fnUntraced(function*() {
      let oopifAttached = false
      let oopifTargetAlive = true
      const dialogHandled = yield* Deferred.make<
        { readonly sessionId?: string | undefined; readonly accept: boolean }
      >()
      const interceptedOopif = yield* Deferred.make<
        { readonly sessionId?: string | undefined; readonly requestId: string }
      >()

      let getSessionForTarget: (targetId: string) => string | undefined = () => undefined
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: oopifTargetAlive
                ? [{
                  targetId: "oopif-child",
                  type: "iframe",
                  title: "",
                  url: "https://oopif.test/",
                  attached: oopifAttached
                }]
                : []
            }
          }
        }
        if (cmd.method === "Target.attachToTarget" && cmd.params?.targetId === "oopif-child") {
          oopifAttached = true
        }
        if (cmd.method === "Page.getFrameTree") {
          const oopifChildFrame = {
            id: "oopif-child",
            parentId: "target-1",
            loaderId: "loader-oopif",
            url: "https://oopif.test/",
            name: "oopif",
            domainAndRegistry: "oopif.test"
          }
          if (cmd.sessionId !== undefined && cmd.sessionId === getSessionForTarget("oopif-child")) {
            return {
              result: makeCdpFrameTree(oopifChildFrame, [{
                frame: {
                  id: "oopif-grandchild",
                  parentId: "oopif-child",
                  loaderId: "loader-gc",
                  url: "https://oopif.test/inner",
                  name: "gc",
                  domainAndRegistry: "oopif.test"
                }
              }])
            }
          }
          if (cmd.sessionId === getSessionForTarget("target-1")) {
            return {
              result: makeCdpFrameTree(
                {
                  id: "target-1",
                  loaderId: "loader-main",
                  url: "https://main.test/",
                  name: "",
                  domainAndRegistry: "main.test"
                },
                [{ frame: oopifChildFrame }]
              )
            }
          }
        }
        if (cmd.method === "Page.handleJavaScriptDialog") {
          Deferred.doneUnsafe(
            dialogHandled,
            Effect.succeed({ sessionId: cmd.sessionId, accept: Boolean(cmd.params?.accept) })
          )
          return { result: {} }
        }
        if (cmd.method === "Fetch.fulfillRequest") {
          Deferred.doneUnsafe(
            interceptedOopif,
            Effect.succeed({ sessionId: cmd.sessionId, requestId: String(cmd.params?.requestId) })
          )
          return { result: {} }
        }
        if (cmd.method === "Network.getResponseBody") {
          return { result: { body: `from-${cmd.sessionId}`, base64Encoded: false } }
        }
        if (cmd.method === "Runtime.callFunctionOn") {
          return { result: { result: { type: "object", value: { status: "ok" } } } }
        }
        return undefined
      })
      getSessionForTarget = mock.sessionForTarget

      return {
        mock,
        dialogHandled,
        interceptedOopif,
        setOopifTargetAlive: (alive: boolean) => {
          oopifTargetAlive = alive
        }
      }
    })
    return Spec.suite("CDP OOPIF sessions", [
      Spec.test("discovers OOPIF grandchildren, replicates init scripts, and routes keyboard input", () =>
        Effect.gen(function*() {
          const { mock } = yield* makeOopifMock()
          yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* Page.Page
              const mainSession = mock.sessionForTarget(page.id)

              yield* page.addInitScript(() => {
                ;(globalThis as Record<string, unknown>).__boot = 1
              })

              const allFrames = yield* page.frames
              const oopifSession = mock.sessionForTarget("oopif-child")
              Assert.defined(oopifSession)
              Assert.notStrictEquals(oopifSession, mainSession)
              Assert.equals(allFrames.map((f) => f.id), ["target-1", "oopif-child", "oopif-grandchild"])

              const cmdsAfterFrames = yield* mock.sentCommands
              Assert.defined(
                cmdsAfterFrames.find(
                  (c) => c.method === "Page.addScriptToEvaluateOnNewDocument" && c.sessionId === oopifSession
                )
              )

              mock.pushEvent(
                "Runtime.executionContextCreated",
                {
                  context: {
                    id: 501,
                    origin: "https://oopif.test",
                    name: "",
                    auxData: { frameId: "oopif-grandchild", isDefault: true }
                  }
                },
                oopifSession
              )
              yield* Effect.yieldNow
              const child = yield* page.childFrame(0)
              const grandchild = yield* child.childFrame(0)
              yield* grandchild.press(Locator.css("input"), "Enter")
              const oopifKeyCmd = (yield* mock.sentCommands).find(
                (c) => c.method === "Input.dispatchKeyEvent" && c.sessionId === oopifSession
              )
              Assert.defined(oopifKeyCmd)
            })
          ).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
        })),
      Spec.test("routes OOPIF dialogs, popups (surviving malformed root events), response bodies, and request interception on the OOPIF session", () =>
        Effect.gen(function*() {
          const { dialogHandled, interceptedOopif, mock } = yield* makeOopifMock()
          yield* Effect.gen(function*() {
            const page = yield* Page.Page
            const ctxId = page.context.id
            yield* page.frames
            const oopifSession = mock.sessionForTarget("oopif-child")
            Assert.defined(oopifSession)

            yield* Effect.scoped(
              Effect.gen(function*() {
                yield* page.onDialog(() => Dialog.accept())
                mock.pushEvent(
                  "Page.javascriptDialogOpening",
                  { url: "https://oopif.test/", message: "from oopif", type: "alert" },
                  oopifSession
                )
                const handled = yield* Deferred.await(dialogHandled)
                Assert.strictEquals(handled.sessionId, oopifSession)
                Assert.isTrue(handled.accept)
              })
            )

            const popupId = yield* page.withPopup(
              Effect.sync(() => {
                mock.pushEvent("Target.targetCreated", { targetInfo: null as any })
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "orphan-popup",
                    type: "page",
                    title: "Orphan",
                    url: "https://orphan.test",
                    attached: false,
                    openerId: "oopif-child",
                    canAccessOpener: true,
                    browserContextId: "unknown-external-ctx"
                  }
                })
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "oopif-popup-1",
                    type: "page",
                    title: "Popup",
                    url: "https://popup.test",
                    attached: false,
                    openerId: "oopif-child",
                    canAccessOpener: true,
                    browserContextId: ctxId
                  }
                })
              }),
              (popup) => Effect.succeed(popup.id)
            )
            Assert.strictEquals(popupId, "oopif-popup-1")

            const oopifResp = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent(
                  "Network.responseReceived",
                  {
                    requestId: "req-oopif-1",
                    loaderId: "loader-oopif",
                    timestamp: 1,
                    type: "Fetch",
                    frameId: "oopif-child",
                    response: {
                      url: "https://oopif.test/api",
                      status: 200,
                      statusText: "OK",
                      headers: {},
                      mimeType: "text/plain",
                      fromDiskCache: false,
                      fromServiceWorker: false
                    }
                  },
                  oopifSession
                )
              }),
              "response"
            )
            Assert.strictEquals(oopifResp.url, "https://oopif.test/api")
            Assert.strictEquals(new TextDecoder().decode(yield* oopifResp.body), `from-${oopifSession}`)

            yield* Effect.scoped(
              Effect.gen(function*() {
                yield* page.addRoute(Intercept.route("**/data", () => Intercept.text("ok")))
                mock.pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: "paused-oopif-1",
                    request: { url: "https://oopif.test/data", method: "GET", headers: {} },
                    frameId: "oopif-child",
                    resourceType: "Fetch"
                  },
                  oopifSession
                )
                const settled = yield* Deferred.await(interceptedOopif)
                Assert.strictEquals(settled.sessionId, oopifSession)
                Assert.strictEquals(settled.requestId, "paused-oopif-1")
              })
            )
          }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
        })),
      Spec.test("survives malformed frameNavigated, clears stale OOPIF routing on same-origin swap, and closes grandchildren on recursive frame detach", () =>
        Effect.gen(function*() {
          const { mock, setOopifTargetAlive } = yield* makeOopifMock()
          yield* Effect.gen(function*() {
            const page = yield* Page.Page
            const mainSession = mock.sessionForTarget(page.id)
            yield* page.frames
            const oopifSession = mock.sessionForTarget("oopif-child")
            const child = yield* page.childFrame(0)
            const grandchild = yield* child.childFrame(0)

            setOopifTargetAlive(false)
            mock.pushEvent("Target.detachedFromTarget", { sessionId: oopifSession, targetId: "oopif-child" })
            mock.pushEvent("Page.frameNavigated", { frame: null as any }, mainSession)
            mock.pushEvent(
              "Page.frameNavigated",
              {
                frame: makeCdpFrameInfo({
                  id: "oopif-child",
                  parentId: "target-1",
                  loaderId: "loader-back-main",
                  url: "https://main.test/same-origin-again",
                  name: "oopif",
                  domainAndRegistry: "main.test"
                })
              },
              mainSession
            )
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            const swappedChild = yield* page.childFrame(0)
            const swappedSessionId = (yield* Chromium.cdpSession(swappedChild)).sessionId
            Assert.strictEquals(swappedSessionId, mainSession)

            mock.pushEvent("Page.frameDetached", { frameId: "oopif-child", reason: "remove" }, mainSession)
            while ((yield* page.mainFrame.children).length > 0) {
              yield* Effect.yieldNow
            }
            const gcClosed = yield* grandchild.url.pipe(expectBrowserReason("ClosedError"))
            Assert.strictEquals(gcClosed.target, "frame")
          }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
        }))
    ])
  })(),
  Spec.test("CDP defaultContext routes popups with non-empty browserContextId and ignores external contexts", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const openerId = page.id
        const popupId = yield* page.withPopup(
          Effect.sync(() => {
            // External incognito context (not created by this browser) must be ignored
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "external-popup",
                type: "page",
                title: "",
                url: "https://external.test/",
                attached: false,
                openerId: "external-opener",
                browserContextId: "EXTERNAL_CTX_ID",
                canAccessOpener: true
              }
            })
            // Default context popup carrying Chromium's real hex browserContextId
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "default-popup-1",
                type: "page",
                title: "",
                url: "https://app.test/popup",
                attached: false,
                openerId,
                browserContextId: "DEFAULT_HEX_CTX_ID",
                canAccessOpener: true
              }
            })
          }),
          (popup) => Effect.succeed(popup.id)
        )
        Assert.strictEquals(popupId, "default-popup-1")
      }).pipe(Effect.provide(Page.layer), Effect.provide(BrowserContext.layerDefault), Effect.provide(mock.layer))
    })),
  Spec.test("CDP cross-process frame swap clears stale execContexts and preserves new owner on late swap detach", () =>
    Effect.gen(function*() {
      let oopifTargetAlive = true
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId === "session-2") {
            return { result: makeCdpFrameTree({ id: "child-1", parentId: "target-1", url: "https://b.test/" }) }
          }
          return {
            result: makeCdpFrameTree({ id: "target-1", url: "https://a.test/" }, [
              { frame: { id: "child-1", parentId: "target-1", url: "https://b.test/" } }
            ])
          }
        }
        if (cmd.method === "Target.getTargets") {
          return {
            result: {
              targetInfos: oopifTargetAlive
                ? [
                  {
                    targetId: "child-1",
                    type: "iframe",
                    title: "",
                    url: "https://b.test/",
                    attached: false,
                    canAccessOpener: false
                  }
                ]
                : []
            }
          }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const mainSession = (yield* Chromium.cdpSession(page)).sessionId
        // Attach child-1 as OOPIF (session-2) with executionContextId = 1 (same numeric ID as main frame)
        const frames = yield* page.frames
        Assert.strictEquals(frames.length, 2)
        const oopifSession = mock.sessionForTarget("child-1")!
        mock.pushEvent("Runtime.executionContextCreated", {
          context: { id: 1, origin: "https://b.test", name: "", auxData: { frameId: "child-1", isDefault: true } }
        }, oopifSession)
        // Late swap detach from mainSession while oopifSession owns child-1 must NOT wipe context 1
        mock.pushEvent("Page.frameDetached", { frameId: "child-1", reason: "swap" }, mainSession)
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        yield* Effect.flatMap(page.childFrame(0), (child) => child.evaluate(() => 42))
        const oopifEval = (yield* mock.sentCommands).find(
          (c) => c.method === "Runtime.callFunctionOn" && c.sessionId === oopifSession
        )
        Assert.strictEquals(oopifEval?.params?.executionContextId, 1)

        // Swap child-1 back to mainSession: stale executionContextId=1 from oopifSession must be cleared
        oopifTargetAlive = false
        mock.pushEvent("Page.frameNavigated", {
          frame: makeCdpFrameInfo({
            id: "child-1",
            parentId: "target-1",
            loaderId: "l-main-2",
            url: "https://a.test/back",
            domainAndRegistry: "a.test"
          })
        }, mainSession)
        while ((yield* Effect.flatMap(page.childFrame(0), (child) => child.url)) !== "https://a.test/back") {
          yield* Effect.yieldNow
        }

        // Before mainSession emits child-1's new executionContextCreated, evaluating must fail (NOT run in context 1)
        yield* Effect.flatMap(page.childFrame(0), (child) => child.evaluate(() => 42)).pipe(
          expectBrowserReason("ProtocolError")
        )
        Assert.isUndefined(
          (yield* mock.sentCommands).find(
            (c) =>
              c.method === "Runtime.callFunctionOn" &&
              c.sessionId === mainSession &&
              c.params?.executionContextId === 1
          )
        )

        // Once mainSession creates context 7 for child-1, late evaluation routes to context 7 on mainSession
        mock.pushEvent("Runtime.executionContextCreated", {
          context: { id: 7, origin: "https://a.test", name: "", auxData: { frameId: "child-1", isDefault: true } }
        }, mainSession)
        yield* Effect.yieldNow
        yield* Effect.yieldNow

        yield* Effect.flatMap(page.childFrame(0), (child) => child.evaluate(() => 42))
        const evalCmds = (yield* mock.sentCommands).filter(
          (c) => c.method === "Runtime.callFunctionOn" && c.sessionId === mainSession
        )
        Assert.strictEquals(evalCmds[evalCmds.length - 1]?.params?.executionContextId, 7)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("CDP OOPIF Fetch.enable race disables Fetch when routes close mid-attach and continues orphan paused requests", () =>
    Effect.gen(function*() {
      let oopifFetchHold: HeldCdpReply | undefined = undefined
      const oopifFetchStarted = yield* Deferred.make<void>()
      const orphanContinued = yield* Deferred.make<void>()
      const mock = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
        if (cmd.method === "Page.getFrameTree") {
          if (cmd.sessionId === "session-2") {
            reply(makeCdpFrameTree({ id: "oopif-1", parentId: "target-1", url: "https://b.test/" }))
            return true
          }
          reply(makeCdpFrameTree({ id: "target-1", url: "https://a.test/" }, [
            { frame: { id: "oopif-1", parentId: "target-1", url: "https://b.test/" } }
          ]))
          return true
        }
        if (cmd.method === "Target.getTargets") {
          reply({
            targetInfos: [
              {
                targetId: "oopif-1",
                type: "iframe",
                title: "",
                url: "https://b.test/",
                attached: false,
                canAccessOpener: false
              }
            ]
          })
          return true
        }
        if (cmd.method === "Fetch.enable" && cmd.sessionId === "session-2") {
          oopifFetchHold = hold()
          Deferred.doneUnsafe(oopifFetchStarted, Exit.void)
          return true
        }
        if (
          cmd.method === "Fetch.continueRequest" &&
          cmd.sessionId === "session-2" &&
          cmd.params?.requestId === "orphan-1"
        ) {
          reply({})
          Deferred.doneUnsafe(orphanContinued, Exit.void)
          return true
        }
        return false
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const routeScope = yield* Scope.make()
        yield* page.addRoute(Intercept.route("https://b.test/*", () => Intercept.text("ok"))).pipe(
          Scope.provide(routeScope)
        )
        const framesFiber = yield* page.frames.pipe(Effect.forkChild)
        yield* Deferred.await(oopifFetchStarted)

        // Close last route while OOPIF Fetch.enable is still in flight
        yield* Scope.close(routeScope, Exit.void)
        const disablesBefore = (yield* mock.sentCommands).filter(
          (c) => c.method === "Fetch.disable" && c.sessionId === "session-2"
        ).length
        oopifFetchHold!.respond({})
        yield* Fiber.join(framesFiber)

        const disablesAfter = (yield* mock.sentCommands).filter(
          (c) => c.method === "Fetch.disable" && c.sessionId === "session-2"
        ).length
        Assert.strictEquals(disablesAfter, disablesBefore + 1)

        // Orphan Fetch.requestPaused with no subscriber must still be continued cleanly
        mock.pushEvent("Fetch.requestPaused", {
          requestId: "orphan-1",
          request: { url: "https://b.test/img.png", method: "GET", headers: {} },
          frameId: "oopif-1",
          resourceType: "Image"
        }, "session-2")
        yield* Deferred.await(orphanContinued)
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("ends pending CDP downloads and popup waiters when the transport drops", () =>
    Effect.gen(function*() {
      const mock = yield* makeControllableCdpBrowser(undefined, { downloadsPath: "/tmp/cdp-dl" })
      const downloadStarted = yield* Deferred.make<void>()
      const popupReady = yield* Deferred.make<void>()
      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        const pageId = page.id
        const dlFiber = yield* page.withDownload(
          Effect.sync(() => {
            mock.pushEvent("Browser.downloadWillBegin", {
              frameId: pageId,
              guid: "guid-1",
              url: "https://app.test/file.bin",
              suggestedFilename: "file.bin"
            })
          }),
          (dl) => Deferred.succeed(downloadStarted, undefined).pipe(Effect.andThen(dl.path))
        ).pipe(Effect.forkChild)
        const popupFiber = yield* page.expectEvent(Deferred.succeed(popupReady, undefined), "popup").pipe(
          Effect.forkChild
        )
        yield* Deferred.await(downloadStarted)
        yield* Deferred.await(popupReady)

        mock.failTransport(
          new CdpError.CdpError({ reason: new CdpError.TransportError({ description: "pipe closed" }) })
        )

        const dlErr = yield* Fiber.join(dlFiber).pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(dlErr.target, "browser")
        yield* Fiber.join(popupFiber).pipe(expectBrowserReason("ClosedError"))
        const afterErr = yield* page.url.pipe(expectBrowserReason("ClosedError"))
        Assert.strictEquals(afterErr.target, "browser")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("mouse.drag presses on source before scrolling target into view and releases if target fails", () =>
    Effect.gen(function*() {
      const trace: Array<string> = []
      let targetZero = false
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Runtime.callFunctionOn") {
          const op = getLocatorOp(cmd.params)
          const sel = getLocatorSpec(cmd.params)?.selector
          if (op === "scrollIntoView") {
            trace.push(`scroll:${sel}`)
            return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
          }
          if (op === "boundingBox") {
            trace.push(`box:${sel}`)
            if (sel === "#target" && targetZero) {
              return { result: { result: { type: "object", value: { status: "ok", value: null } } } }
            }
            const box = sel === "#source"
              ? { x: 10, y: 20, width: 20, height: 20 }
              : { x: 100, y: 200, width: 20, height: 20 }
            return { result: { result: { type: "object", value: { status: "ok", value: box } } } }
          }
        }
        if (cmd.method === "Input.dispatchMouseEvent") {
          trace.push(`${String(cmd.params?.type)}:${String(cmd.params?.x)},${String(cmd.params?.y)}`)
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        yield* page.mouse.drag(Locator.css("#source"), Locator.css("#target"))
        Assert.equals(trace, [
          "scroll:#source",
          "box:#source",
          "mouseMoved:20,30",
          "mousePressed:20,30",
          "scroll:#target",
          "box:#target",
          "mouseMoved:110,210",
          "mouseReleased:110,210"
        ])

        trace.length = 0
        targetZero = true
        yield* page.mouse.drag(Locator.css("#source"), Locator.css("#target")).pipe(
          expectBrowserReason("ActionabilityError")
        )
        Assert.equals(trace.slice(-1), ["mouseReleased:20,30"])
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })),
  Spec.test("page.expectEvent supports { timeout } and unified trigger+wait timeout matches page.withPopup", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser()
      yield* Effect.gen(function*() {
        const page = yield* Page.Page

        const eventFiber = yield* page.expectEvent(Effect.never, "console", { timeout: "40 millis" }).pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("40 millis")
        const eventErr = yield* Fiber.join(eventFiber)
        Assert.strictEquals(eventErr.operation, "expectEvent(\"console\")")

        const predFiber = yield* page.expectEvent(
          Effect.void,
          "console",
          (m) => m.type === "error",
          { timeout: "25 millis" }
        ).pipe(expectBrowserReason("TimeoutError"), Effect.forkChild)
        yield* TestClock.adjust("25 millis")
        Assert.strictEquals((yield* Fiber.join(predFiber)).operation, "expectEvent(\"console\")")

        // Explicit undefined predicate still honors options.timeout
        const undefPredFiber = yield* page.expectEvent(
          Effect.void,
          "console",
          undefined,
          { timeout: "30 millis" }
        ).pipe(expectBrowserReason("TimeoutError"), Effect.forkChild)
        yield* TestClock.adjust("30 millis")
        Assert.strictEquals((yield* Fiber.join(undefPredFiber)).operation, "expectEvent(\"console\")")

        // Explicit { timeout: Duration.infinity } disables ambient Browser.DefaultTimeout
        const infFiber = yield* page.expectEvent(Effect.void, "console", { timeout: Duration.infinity }).pipe(
          Browser.withDefaultTimeout("10 millis"),
          Effect.forkChild
        )
        yield* TestClock.adjust("50 millis")
        Assert.isUndefined(infFiber.pollUnsafe())
        yield* Fiber.interrupt(infFiber)

        // Explicit options.timeout does not override ambient Browser.DefaultTimeout seen by trigger
        let seenTriggerTimeout: Duration.Duration | undefined = undefined
        const triggerFiber = yield* page.expectEvent(
          Effect.flatMap(Browser.DefaultTimeout, (ambient) => {
            seenTriggerTimeout = ambient
            return Effect.never
          }),
          "console",
          { timeout: "20 millis" }
        ).pipe(
          Browser.withDefaultTimeout("5 seconds"),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("20 millis")
        yield* Fiber.join(triggerFiber)
        Assert.defined(seenTriggerTimeout)
        Assert.strictEquals(Duration.toMillis(seenTriggerTimeout!), 5_000)

        // Hanging trigger is also bounded by page.withPopup's { timeout }
        const popupFiber = yield* page.withPopup(
          Effect.never,
          (popup) => Effect.succeed(popup.id),
          { timeout: "35 millis" }
        ).pipe(
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("35 millis")
        Assert.strictEquals((yield* Fiber.join(popupFiber)).operation, "withPopup")
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    })).pipe(Spec.provide(Fixture.testClock())),
  Spec.test("setContent completes via document.readyState when Page.setDocumentContent emits no lifecycle events", () =>
    Effect.gen(function*() {
      let readyState = "complete"
      const mock = yield* makeMockBrowser((cmd) => {
        if (cmd.method === "Page.setDocumentContent") {
          return { result: {} }
        }
        if (
          cmd.method === "Runtime.callFunctionOn" &&
          String(cmd.params?.functionDeclaration ?? "").includes("readyState")
        ) {
          return { result: { result: { type: "string", value: readyState } } }
        }
        return undefined
      })

      yield* Effect.gen(function*() {
        const page = yield* Page.Page
        yield* page.setContent("<title>Sync</title><h1>Hi</h1>")

        readyState = "interactive"
        yield* page.setContent("<title>Interactive</title>", { waitUntil: "domcontentloaded" })
      }).pipe(Effect.provide(Page.layerIsolated()), Effect.provide(mock.layer))
    }))
])
