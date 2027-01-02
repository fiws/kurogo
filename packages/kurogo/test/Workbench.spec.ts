import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { Browser, BrowserPool, type Page } from "kurogo"
import { Dialogs, Fixture, Play, Spec, Workbench } from "kurogo/testing"
import {
  expectAssertionError,
  getLocatorOp,
  getLocatorSpec,
  makeCdpNavigationHandler,
  makeMockBrowser,
  okNum,
  okStr
} from "./fixtures.ts"

const TodoMessage = UiSchema.TaggedEnum({
  ClickedSave: {},
  CompletedSave: {}
})

class SaveTodo extends Command.Service<SaveTodo>()(
  "test/SaveTodo",
  { args: { id: Schema.String }, success: TodoMessage }
) {}

const TodoItem = Html.component({
  name: "TodoItem",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({ saved: Schema.Boolean }),
  message: TodoMessage
}).make({
  init: () => ({ saved: false }),
  update: ($, message) =>
    TodoMessage.match(message, {
      ClickedSave: () => $.run(SaveTodo.make({ id: $.props.id })),
      CompletedSave: () => ({ saved: true })
    }),
  view: (h, model) =>
    h.button.on("click", TodoMessage.ClickedSave()).children(
      model.saved ? "saved" : "save"
    )
})

const SavePending = SaveTodo.toLayer(() => Effect.never)

const TodoCases = Case.make(TodoItem, {
  saved: { props: { id: "t1" }, model: { saved: true }, layer: SavePending },
  "a?b#1": { props: { id: "t2" }, model: { saved: true }, layer: SavePending },
  "with space/slash%": { props: { id: "t3" }, model: { saved: false }, layer: SavePending }
})

const isReadyProbe = (cmd: { readonly method: string; readonly params?: Record<string, unknown> | undefined }) => {
  if (cmd.method !== "Runtime.callFunctionOn") return false
  return getLocatorOp(cmd.params) === "count" &&
    getLocatorSpec(cmd.params)?.selector === "#root[data-workbench-ready]"
}

const makeWorkbenchMock = (options?: {
  readonly readyAfter?: number | undefined
  readonly neverReady?: boolean | undefined
  readonly isReady?: (() => boolean) | undefined
  readonly rootDiagnostic?: string | undefined
}) => {
  const readyAfter = options?.readyAfter ?? 1
  const navigated: Array<{ readonly url: string; readonly referrer?: string | undefined }> = []
  let readyProbes = 0
  const probeWaiters: Array<{ readonly target: number; readonly deferred: Deferred.Deferred<void> }> = []

  return makeMockBrowser(
    makeCdpNavigationHandler({
      onNavigate: (url, cmd) => {
        const referrer = typeof cmd.params?.referrer === "string" ? cmd.params.referrer : undefined
        navigated.push(referrer !== undefined ? { url, referrer } : { url })
      },
      extra: (cmd) => {
        if (cmd.method !== "Runtime.callFunctionOn") return undefined
        const decl = String(cmd.params?.functionDeclaration ?? "")
        if (options?.rootDiagnostic !== undefined && decl.includes("#root") && decl.includes("main > p")) {
          return okStr(options.rootDiagnostic)
        }
        if (isReadyProbe(cmd)) {
          readyProbes += 1
          for (let i = probeWaiters.length - 1; i >= 0; i--) {
            if (readyProbes >= probeWaiters[i].target) {
              const [waiter] = probeWaiters.splice(i, 1)
              Deferred.doneUnsafe(waiter.deferred, Effect.void)
            }
          }
          if (options?.isReady !== undefined) return okNum(options.isReady() ? 1 : 0)
          if (options?.neverReady === true) return okNum(0)
          return okNum(readyProbes >= readyAfter ? 1 : 0)
        }
        return undefined
      }
    })
  ).pipe(
    Effect.map((mock) => ({
      ...mock,
      navigated,
      getReadyProbes: () => readyProbes,
      awaitReadyProbes: (target: number) =>
        Effect.suspend(() => {
          if (readyProbes >= target) return Effect.void
          const entry = { target, deferred: Deferred.makeUnsafe<void>() }
          probeWaiters.push(entry)
          return Deferred.await(entry.deferred).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                const idx = probeWaiters.indexOf(entry)
                if (idx >= 0) probeWaiters.splice(idx, 1)
              })
            )
          )
        })
    }))
  )
}

const sharedSuiteLayer = Layer.unwrap(
  Effect.map(makeWorkbenchMock(), (mock) =>
    Workbench.layer("http://127.0.0.1:5173").pipe(
      Layer.provideMerge(BrowserPool.layerFromBrowser()),
      Layer.provide(mock.layer)
    ))
)

export default Spec.merge([
  Spec.suite("kurogo/testing Workbench", [
    Spec.suite("url", [
      Spec.testSync("formats Case values and string names with per-segment encoding", () => {
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173"),
          "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases["a?b#1"], "http://127.0.0.1:5173/"),
          "http://127.0.0.1:5173/__workbench/TodoItem/a%3Fb%231?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases["with space/slash%"], "http://127.0.0.1:5173"),
          "http://127.0.0.1:5173/__workbench/TodoItem/with%20space/slash%25?bare"
        )
        Assert.strictEquals(
          Workbench.url("TodoItem/saved", "http://127.0.0.1:5173"),
          "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url("", "http://127.0.0.1:5173"),
          "http://127.0.0.1:5173/__workbench/?bare"
        )
      }),

      Spec.testSync("normalizes Vite base subpaths, existing /__workbench suffixes, and query params", () => {
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app"),
          "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app/"),
          "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/__workbench"),
          "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app/__workbench/"),
          "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/my__workbench"),
          "http://127.0.0.1:5173/my__workbench/__workbench/TodoItem/saved?bare"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/app/?theme=dark#section"),
          "http://127.0.0.1:5173/app/__workbench/TodoItem/saved?theme=dark&bare#section"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/?bare"),
          "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
        )
      }),

      Spec.testSync("omits or strips bare when bare is false and rejects invalid URLs", () => {
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173", { bare: false }),
          "http://127.0.0.1:5173/__workbench/TodoItem/saved"
        )
        Assert.strictEquals(
          Workbench.url(TodoCases.saved, "http://127.0.0.1:5173/?theme=dark&bare", { bare: false }),
          "http://127.0.0.1:5173/__workbench/TodoItem/saved?theme=dark"
        )
        Assert.throws(() => Workbench.url(TodoCases.saved, "not-a-url"), TypeError)
      })
    ]),

    Spec.suite("layer, fromPool & guard", [
      Spec.test("provides Workbench config via fromPool and layer with string shorthand and option overrides", () =>
        Effect.gen(function*() {
          const mock = yield* makeWorkbenchMock()
          const poolLayer = BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))

          const fromString = yield* Workbench.Workbench.pipe(
            Effect.provide(Workbench.layer("http://127.0.0.1:5173")),
            Effect.provide(poolLayer)
          )
          Assert.isTrue(Workbench.isWorkbench(fromString))
          Assert.isFalse(Workbench.isWorkbench({ url: "http://127.0.0.1:5173" }))
          Assert.strictEquals(fromString.url, "http://127.0.0.1:5173")
          Assert.isTrue(fromString.bare)
          Assert.isTrue(fromString.waitForReady)

          const fromOptions = yield* Workbench.Workbench.pipe(
            Effect.provide(Workbench.layer({ url: "http://127.0.0.1:4000/app", bare: false, waitForReady: false })),
            Effect.provide(poolLayer)
          )
          Assert.strictEquals(fromOptions.url, "http://127.0.0.1:4000/app")
          Assert.isFalse(fromOptions.bare)
          Assert.isFalse(fromOptions.waitForReady)

          // Direct construction without a Layer via Workbench.fromPool
          yield* Effect.scoped(
            Effect.gen(function*() {
              const pool = yield* BrowserPool.BrowserPool
              const direct = Workbench.fromPool(pool, "http://127.0.0.1:5173")
              Assert.isTrue(Workbench.isWorkbench(direct))
              const play = yield* direct.open(TodoCases.saved)
              Assert.isTrue(Play.isPlay(play))
            })
          ).pipe(Effect.provide(poolLayer))
        }))
    ]),

    Spec.suite("make", [
      Spec.test("navigates to the case URL, polls readyLocator, and supports explicit options.url without Workbench layer", () =>
        Effect.gen(function*() {
          const mock = yield* makeWorkbenchMock({ readyAfter: 2 })
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const fiber = yield* Workbench.make(page, TodoCases["a?b#1"], {
                url: "http://127.0.0.1:5173/app/",
                referer: "http://127.0.0.1:5173/",
                viewport: { width: 1024, height: 768 }
              }).pipe(Effect.forkChild)
              yield* mock.awaitReadyProbes(1)
              for (let i = 0; i < 5 && mock.getReadyProbes() < 2; i++) {
                yield* Effect.yieldNow
                yield* TestClock.adjust("50 millis")
              }
              const play = yield* Fiber.join(fiber)
              Assert.isTrue(Play.isPlay(play))
              Assert.equals([...mock.navigated], [{
                url: "http://127.0.0.1:5173/app/__workbench/TodoItem/a%3Fb%231?bare",
                referrer: "http://127.0.0.1:5173/"
              }])
              Assert.strictEquals(mock.getReadyProbes(), 2)
              Assert.isTrue(play.transcript.some((entry) => entry.label.includes("#root[data-workbench-ready]")))
            })
          ).pipe(Effect.provide(mock.layer))

          const cmds = yield* mock.sentCommands
          Assert.isTrue(
            cmds.some(
              (c) =>
                c.method === "Emulation.setDeviceMetricsOverride" &&
                c.params?.width === 1024 &&
                c.params?.height === 768
            )
          )
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("reads defaults from Workbench.layer and lets per-call options override them", () =>
        Effect.gen(function*() {
          const mock = yield* makeWorkbenchMock({ neverReady: true })
          const env = Workbench.layer({ url: "http://127.0.0.1:5173", bare: false, waitForReady: false }).pipe(
            Layer.provideMerge(BrowserPool.layerFromBrowser()),
            Layer.provideMerge(mock.layer)
          )

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const wb = yield* Workbench.Workbench
              const page = yield* browser.newPage()
              Assert.strictEquals(wb.caseUrl(TodoCases.saved), "http://127.0.0.1:5173/__workbench/TodoItem/saved")
              Assert.strictEquals(
                wb.caseUrl(TodoCases.saved, { bare: true }),
                "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
              )

              yield* wb.make(page, TodoCases.saved)
              Assert.strictEquals(mock.navigated[0]?.url, "http://127.0.0.1:5173/__workbench/TodoItem/saved")
              Assert.strictEquals(mock.getReadyProbes(), 0)

              yield* wb.make(page, "TodoItem/saved", { bare: true })
              Assert.strictEquals(mock.navigated[1]?.url, "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare")
              Assert.strictEquals(mock.getReadyProbes(), 0)
            })
          ).pipe(Effect.provide(env))
        })),

      Spec.test("fails with a call-site-pinned PlayError when url is invalid instead of throwing synchronously", () =>
        Effect.gen(function*() {
          const mock = yield* makeWorkbenchMock()
          const invalidWorkbenchCall = (page: Page.Page) => Workbench.make(page, TodoCases.saved, { url: "://bad-url" })

          const err = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              return yield* invalidWorkbenchCall(page).pipe(Effect.flip)
            })
          ).pipe(Effect.provide(mock.layer))
          Assert.isTrue(Play.isPlayError(err))
          Assert.strictEquals(err.stepLabel, "workbench initialization")
          Assert.includes(err.stack ?? "", "invalidWorkbenchCall")
        })),

      Spec.test("pins ready timeout stack traces to caller, runs onFailure, and avoids phantom end-check defects", () =>
        Effect.gen(function*() {
          const mock = yield* makeWorkbenchMock({ neverReady: true })
          let onFailureCalls = 0
          const callTimedOutMake = (page: Page.Page) =>
            Workbench.make(page, TodoCases.saved, {
              url: "http://127.0.0.1:5173",
              timeout: "60 millis",
              onFailure: () =>
                Effect.sync(() => {
                  onFailureCalls += 1
                })
            })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const fiber = yield* callTimedOutMake(page).pipe(Effect.flip, Effect.forkChild)
              yield* mock.awaitReadyProbes(1)
              yield* TestClock.adjust("60 millis")
              const err = yield* Fiber.join(fiber)
              Assert.isTrue(Play.isPlayError(err))
              Assert.includes(err.stack ?? "", "callTimedOutMake")
            })
          ).pipe(Effect.provide(mock.layer))

          Assert.strictEquals(onFailureCalls, 1)
        })).pipe(Spec.provide(Fixture.testClock())),

      Spec.test("pins end-of-scope check defects to the Workbench.make call site", () =>
        Effect.gen(function*() {
          const mock = yield* makeWorkbenchMock()
          const openWithUnconsumedDialog = (page: Page.Page) =>
            Workbench.make(page, TodoCases.saved, {
              url: "http://127.0.0.1:5173",
              waitForReady: false
            })

          const exit = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              return yield* Effect.exit(
                Effect.scoped(
                  Effect.gen(function*() {
                    const play = yield* openWithUnconsumedDialog(page)
                    yield* play.dialogs.expect(Dialogs.accept())
                  })
                )
              )
            })
          ).pipe(Effect.provide(mock.layer))

          if (!Exit.isFailure(exit)) {
            return Assert.fail("expected Workbench.make scope close to fail with unconsumed dialog")
          }
          const defect = Cause.squash(exit.cause)
          if (!Play.isPlayError(defect)) {
            return Assert.fail(`expected PlayError, received: ${String(defect)}`)
          }
          Assert.includes(defect.stack ?? "", "openWithUnconsumedDialog")
        }))
    ]),

    Spec.suite("open", [
      Spec.test("acquires an isolated pooled page with context options and releases slots immediately when ready times out", () =>
        Effect.gen(function*() {
          let shouldBeReady = false
          let onFailureCalls = 0
          const mock = yield* makeWorkbenchMock({ isReady: () => shouldBeReady })

          const env = Workbench.layer("http://127.0.0.1:5173").pipe(
            Layer.provideMerge(BrowserPool.layerFromBrowser({ maxPages: 2 })),
            Layer.provideMerge(mock.layer)
          )

          const openTimedOutCase = (wb: Workbench.Workbench) =>
            wb.open(TodoCases.saved, {
              timeout: "50 millis",
              onFailure: () =>
                Effect.sync(() => {
                  onFailureCalls += 1
                })
            })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const wb = yield* Workbench.Workbench
              // Exceed maxPages (2) to prove failed readiness closes the pooled page immediately.
              for (let i = 0; i < 4; i++) {
                const before = mock.getReadyProbes()
                const fiber = yield* openTimedOutCase(wb).pipe(Effect.flip, Effect.forkChild)
                yield* mock.awaitReadyProbes(before + 1)
                yield* TestClock.adjust("50 millis")
                const err = yield* Fiber.join(fiber)
                Assert.isTrue(Play.isPlayError(err))
                Assert.includes(err.stack ?? "", "openTimedOutCase")
              }

              shouldBeReady = true
              const play = yield* wb.open(TodoCases.saved, {
                context: { viewport: { width: 800, height: 600 } }
              })
              Assert.isTrue(Play.isPlay(play))
            })
          ).pipe(Effect.provide(env))

          Assert.strictEquals(onFailureCalls, 4)
          Assert.strictEquals(mock.navigated.length, 5)
          Assert.strictEquals(mock.navigated[4]?.url, "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare")

          const cmds = yield* mock.sentCommands
          Assert.isTrue(
            cmds.some(
              (c) =>
                c.method === "Emulation.setDeviceMetricsOverride" &&
                c.params?.width === 800 &&
                c.params?.height === 600
            )
          )
        })).pipe(Spec.provide(Fixture.testClock()))
    ])
  ]),

  Spec.suite("Workbench.open with @effect/vitest shared layer", [
    Spec.test("opens a Case using the pool-bound Workbench layer", () =>
      Effect.gen(function*() {
        const wb = yield* Workbench.Workbench
        const play = yield* wb.open(TodoCases.saved)
        Assert.isTrue(Play.isPlay(play))
        yield* play.expect(Workbench.readyLocator).toBeAttached()
      })),

    Spec.test("opens a Case using standalone Workbench.open with explicit url", () =>
      Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        const play = yield* Workbench.open(pool, TodoCases.saved, { url: "http://127.0.0.1:5173" })
        Assert.isTrue(Play.isPlay(play))
        yield* play.expect(Workbench.readyLocator).toBeAttached()
      }))
  ]).pipe(Spec.provideShared(sharedSuiteLayer)),

  Spec.suite("Workbench readiness diagnostics", [
    Spec.test("surfaces #root diagnostics on readiness timeout without mutating transcript", () =>
      Effect.gen(function*() {
        const rendered = "Case \"TodoItem/missing\" not found."
        const mock = yield* makeWorkbenchMock({ neverReady: true, rootDiagnostic: rendered })

        const fiber = yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            return yield* Workbench.make(page, "TodoItem/missing", {
              url: "http://127.0.0.1:5173",
              timeout: "30 millis"
            })
          })
        ).pipe(Effect.provide(mock.layer), Effect.flip, Effect.forkChild)
        yield* mock.awaitReadyProbes(1)
        yield* TestClock.adjust("30 millis")
        const err = yield* Fiber.join(fiber)

        if (!Play.isPlayError(err)) {
          return Assert.fail(`expected PlayError, received: ${String(err)}`)
        }
        Assert.includes(err.message, rendered)
        // Diagnostic probe evaluates directly via FrameDriver and must not append an extra step to transcript.
        Assert.strictEquals(err.transcript.length, 2)
        const cause = expectAssertionError(err.cause)
        Assert.strictEquals(cause.assertion, "Workbench.ready")
        Assert.strictEquals(cause.actual, rendered)
      })),

    Spec.test("passes the enriched Workbench.ready step context to onFailure hooks", () =>
      Effect.gen(function*() {
        const rendered = "Case \"TodoItem/broken\" failed."
        const mock = yield* makeWorkbenchMock({ neverReady: true, rootDiagnostic: rendered })
        const hookContexts: Array<Play.FailureContext> = []

        const fiber = yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            return yield* Workbench.make(page, "TodoItem/broken", {
              url: "http://127.0.0.1:5173",
              timeout: "30 millis",
              onFailure: (ctx) =>
                Effect.sync(() => {
                  hookContexts.push(ctx)
                })
            })
          })
        ).pipe(Effect.provide(mock.layer), Effect.flip, Effect.forkChild)
        yield* mock.awaitReadyProbes(1)
        yield* TestClock.adjust("30 millis")
        const err = yield* Fiber.join(fiber)

        if (!Play.isPlayError(err)) {
          return Assert.fail(`expected PlayError, received: ${String(err)}`)
        }
        Assert.strictEquals(hookContexts.length, 1)
        const ctx = hookContexts[0]!
        Assert.strictEquals(ctx.stepIndex, err.stepIndex)
        Assert.strictEquals(ctx.stepLabel, err.stepLabel)
        Assert.strictEquals(ctx.stepLabel, `Expect.attached "#root[data-workbench-ready]"`)
        const cause = expectAssertionError(ctx.error)
        Assert.strictEquals(cause.assertion, "Workbench.ready")
        Assert.strictEquals(cause.actual, rendered)
      })),

    Spec.test("captures failure artifacts via Play.layerArtifacts and Workbench CaseOptions.artifacts", () =>
      Effect.gen(function*() {
        const fakePngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64")
        const fakeHtml = "<html><body><div id=\"root\">Broken Case</div></body></html>"
        const mock = yield* makeMockBrowser(
          makeCdpNavigationHandler({
            extra: (cmd) => {
              if (cmd.method === "Page.captureScreenshot") return { result: { data: fakePngBase64 } }
              if (cmd.method === "Runtime.callFunctionOn") {
                const decl = String(cmd.params?.functionDeclaration ?? "")
                if (decl.includes("outerHTML") || decl.includes("doctype")) return okStr(fakeHtml)
                if (isReadyProbe(cmd)) return okNum(1)
              }
              return undefined
            }
          })
        )
        const files = new Map<string, Uint8Array>()
        const memFsLayer = FileSystem.layerNoop({
          makeDirectory: () => Effect.void,
          writeFile: (filePath, data) =>
            Effect.sync(() => {
              files.set(filePath, data.slice())
            })
        })
        const suiteLayer = Layer.mergeAll(
          Workbench.layer("http://127.0.0.1:5173").pipe(
            Layer.provide(BrowserPool.layerFromBrowser()),
            Layer.provide(mock.layer)
          ),
          Play.layerArtifacts({
            directory: "/tmp/workbench-artifacts",
            screenshot: "only-on-failure",
            html: "only-on-failure"
          }).pipe(Layer.provide(memFsLayer))
        )

        const err = yield* Effect.scoped(
          Effect.gen(function*() {
            const wb = yield* Workbench.Workbench
            const play = yield* wb.open(TodoCases.saved, {
              artifacts: { name: "TodoItem-saved" }
            })
            return yield* play.run(Effect.fail("workbench-step-fail"), "assert button")
          })
        ).pipe(Effect.provide(suiteLayer), Effect.flip)

        Assert.isTrue(Play.isPlayError(err))
        Assert.isTrue(Option.isSome(err.artifacts))
        if (Option.isSome(err.artifacts)) {
          Assert.isTrue(err.artifacts.value.screenshot !== undefined)
          Assert.isTrue(err.artifacts.value.html !== undefined)
          Assert.isTrue(err.artifacts.value.screenshot!.startsWith("/tmp/workbench-artifacts/TodoItem-saved-"))
          Assert.isTrue(files.has(err.artifacts.value.screenshot!))
          Assert.isTrue(files.has(err.artifacts.value.html!))
        }
      }))
  ]).pipe(Spec.provide(Fixture.testClock()))
])
