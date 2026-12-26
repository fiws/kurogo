import { NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Layer, Logger, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { BrowserPool, Locator, Page } from "kurogo"
import { Assert, Dialogs, Harness, Play, PlayHarness, Reporter, Runner, ServerHarness, Spec } from "kurogo/testing"
import {
  makeCdpDialogMock,
  makeCdpFrameInfo,
  makeCdpNavigationHandler,
  makeControllableCdpBrowser,
  makeMockBrowser,
  okNum,
  okObj,
  okStr,
  probeBody,
  type SentCommand
} from "../fixtures.ts"

const TodoMessage = UiSchema.TaggedEnum({
  ClickedSave: {},
  CompletedSave: {}
})

class SaveTodo extends Command.Service<SaveTodo>()(
  "pilot/SaveTodo",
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

const TodoCases = Case.make(TodoItem, {
  saved: { props: { id: "t1" }, model: { saved: true }, layer: SaveTodo.toLayer(() => Effect.never) }
})

const makeMockPoolHarness = (id: string, onNavigate?: (url: string) => void) =>
  Harness.run(
    id,
    Layer.unwrap(
      Effect.map(
        makeMockBrowser(
          makeCdpNavigationHandler({
            handleSetContent: true,
            onNavigate: (url) => onNavigate?.(url),
            extra: (cmd) => {
              if (cmd.method !== "Runtime.callFunctionOn") return undefined
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const body = probeBody(decl)
              const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
              const selector = args[0]?.value?.selector
              if (decl.includes("return resolve(document, spec).length;")) {
                if (selector === "#root[data-workbench-ready]" || selector === ".status") return okNum(1)
                return okNum(0)
              }
              if (body.includes("anyVisible")) {
                return okObj({ count: 1, anyVisible: selector !== ".missing" })
              }
              if (body.includes("innerText") || body.includes("textContent")) {
                return okObj({ status: "ok", value: selector === ".status" ? "saved" : "Submit" })
              }
              if (decl.includes("doctype") || decl.includes("outerHTML")) {
                return okStr("<html><body><main>mock</main></body></html>")
              }
              return undefined
            }
          })
        ),
        (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
      )
    ),
    { clock: "live", capacity: { _tag: "Slots", permits: 4 } }
  )

const BasePlay = PlayHarness.open({
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

const StatusPagePlay = BasePlay.extend({
  url: "http://127.0.0.1:3000/status"
})

const loadStatusLabel = Effect.gen(function*() {
  const play = yield* Play.Play
  yield* play.expect(Locator.css(".status")).toBeVisible()
  return "saved" as const
})

const SharedMockPool = makeMockPoolHarness("pilot/SharedMockBrowserPool")

export const workbenchPilotSpec = Spec.suite("Play & Workbench pilot on kurogo/testing", [
  Spec.test("mounts Workbench case via workbenchFromServer and matrix/profile-injected BrowserPool", () =>
    Effect.gen(function*() {
      const seenUrls: Array<string> = []
      const pool = makeMockPoolHarness("pilot/WbMatrixPool", (url) => seenUrls.push(url))
      const fakeServer = ServerHarness.external("pilot/WbFakeServer", "http://127.0.0.1:5173")
      const wb = PlayHarness.workbenchFromServer(fakeServer, { id: "pilot/WbFromServer" })

      const inner = Spec.given(
        "Workbench TodoItem saved case",
        PlayHarness.workbench(TodoCases.saved, { failOnPageError: true }),
        [
          Spec.test("renders saved state", () =>
            Effect.gen(function*() {
              const play = yield* Play.Play
              yield* play.expect(Locator.css(".status")).toHaveText("saved")
            }))
        ]
      ).pipe(Spec.provide(wb))

      // Provide BrowserPool via Runner.profile (proves run-tier Workbench receives profile BrowserPool!)
      const report = yield* Runner.run(
        Runner.plan({
          specs: [inner],
          profiles: [Runner.profile("mock-chromium", { harness: pool })]
        })
      ).pipe(Effect.provide(Reporter.silent))

      yield* Assert.strictEqual(report.passed, 1)
      yield* Assert.isTrue(seenUrls.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
    })),

  Spec.test("resolves relative URLs via PlayHarness.withAppServer", () =>
    Effect.gen(function*() {
      const seenUrls: Array<string> = []
      const server = ServerHarness.external("pilot/AppBase", "http://127.0.0.1:4567")
      const pool = makeMockPoolHarness("pilot/AppBasePool", (url) => seenUrls.push(url)).pipe(
        PlayHarness.withAppServer(server)
      )

      const inner = Spec.given("relative page", PlayHarness.open({ url: "/dashboard" }), [
        Spec.test("loads relative url against AppServer", () =>
          Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toBeVisible()))
      ]).pipe(Spec.provide(pool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      yield* Assert.strictEqual(report.passed, 1)
      yield* Assert.isTrue(seenUrls.some((u) => u === "http://127.0.0.1:4567/dashboard"))
    })),

  Spec.given("Deep-merged PlayPreset + lexical Spec.given branching", StatusPagePlay, [
    Spec.given("after verifying status visible", loadStatusLabel, (LoadedLabel) => [
      Spec.test("passes play.expect.all without false UnawaitedOperation errors", () =>
        Effect.gen(function*() {
          const play = yield* Play.Play
          const expected = yield* LoadedLabel
          yield* play.expect.all(
            play.expect(Locator.css(".status")).toBeVisible(),
            play.expect(Locator.css(".status")).toHaveText(expected)
          )
        })),

      Spec.test("streams Play steps into Spec.step transcript via Runner.run", () =>
        Effect.gen(function*() {
          const inner = Spec.given("step-transcript", StatusPagePlay, [
            Spec.test("nested step", () =>
              Effect.gen(function*() {
                const play = yield* Play.Play
                yield* play.expect(Locator.css(".status")).toBeVisible().pipe(Spec.step("check status banner"))
              }))
          ]).pipe(Spec.provide(SharedMockPool))

          const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
          yield* Assert.strictEqual(report.passed, 1)
          const stepNode = report.results[0]?.steps.find((s) => s.kind === "step" && s.label === "check status banner")
          yield* Assert.isDefined(stepNode)
          yield* Assert.isTrue(
            (stepNode?.children ?? []).some((c) => c.kind === "play" && c.status === "passed")
          )
        }))
    ])
  ]).pipe(Spec.provide(SharedMockPool)),

  Spec.test("isolates Workbench across Spec.matrix browser branches without reusing Branch 1's BrowserPool", () =>
    Effect.gen(function*() {
      const poolAVisits: Array<string> = []
      const poolBVisits: Array<string> = []
      const poolA = makeMockPoolHarness("pilot/MatrixPoolA", (url) => poolAVisits.push(url))
      const poolB = makeMockPoolHarness("pilot/MatrixPoolB", (url) => poolBVisits.push(url))
      const fakeServer = ServerHarness.external("pilot/MatrixFakeServer", "http://127.0.0.1:5174")
      const wb = PlayHarness.workbenchFromServer(fakeServer, { id: "pilot/MatrixWbFromServer" })

      const inner = Spec.given(
        "Workbench branch",
        PlayHarness.workbench(TodoCases.saved),
        [
          Spec.test("renders saved", () =>
            Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toHaveText("saved")))
        ]
      ).pipe(
        Spec.provide(wb),
        Spec.matrix({ alpha: poolA, beta: poolB })
      )

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      yield* Assert.strictEqual(report.passed, 2)
      yield* Assert.isTrue(poolAVisits.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
      yield* Assert.isTrue(poolBVisits.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
    })),

  Spec.test("catches forgotten `yield*` on tabs.inTab(...) with UnawaitedOperation", () =>
    Effect.gen(function*() {
      const inner = Spec.given("unawaited-tab", StatusPagePlay, [
        Spec.test("forgets to yield inTab", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.withTabs((tabs) =>
              Effect.sync(() => {
                // Intentionally dropped without yield*
                void tabs.inTab("main", (tab) => tab.expect(Locator.css(".status")).toBeVisible())
              })
            )
            yield* Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      yield* Assert.strictEqual(report.failed, 1)
      yield* Assert.strictEqual(report.results[0]?.failure?._tag, "InvariantViolation")
      yield* Assert.includes(report.results[0]?.failure?.message ?? "", "inTab")
    })),

  Spec.test("preserves both outer and inner onFailure hooks when coalescing adjacent PlayPresets", () =>
    Effect.gen(function*() {
      const firedHooks: Array<string> = []
      const outer = PlayHarness.open({
        failOnPageError: true,
        onFailure: () =>
          Effect.sync(() => {
            firedHooks.push("outer")
          })
      })
      const innerPreset = PlayHarness.open({
        url: "http://127.0.0.1:3000/status",
        onFailure: () =>
          Effect.sync(() => {
            firedHooks.push("inner")
          })
      })

      const spec = Spec.given("outer", outer, [
        Spec.given("inner", innerPreset, [
          Spec.test("fails to trigger both hooks", () =>
            Effect.flatMap(
              Play.Play,
              (play) => play.expect(Locator.css(".missing")).toBeVisible({ timeout: "40 millis" })
            ))
        ])
      ]).pipe(Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [spec] })).pipe(Effect.provide(Reporter.silent))
      yield* Assert.strictEqual(report.failed, 1)
      yield* Assert.equal(firedHooks, ["outer", "inner"])
    })),

  Spec.test("catches forgotten `yield*` on play.expect(...) and play.given(...) with UnawaitedOperation", () =>
    Effect.gen(function*() {
      const inner = Spec.given("unawaited", StatusPagePlay, [
        Spec.test("forgets yield* on play.expect and play.given", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            void play.expect(Locator.css(".status")).toBeVisible()
            void play.given({ timeout: "1 second" })
            yield* Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      yield* Assert.strictEqual(report.failed, 1)
      const failure = report.results[0]?.failure
      yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
      if (failure?._tag === "InvariantViolation") {
        yield* Assert.strictEqual(failure.reasons[0]?._tag, "UnawaitedOperation")
        if (failure.reasons[0]?._tag === "UnawaitedOperation") {
          yield* Assert.strictEqual(failure.reasons[0].operations.length, 2)
        }
      }
    })),

  Spec.test("captures artifacts on failure AND on passing tests when ArtifactPolicy is 'always'", () =>
    Effect.gen(function*() {
      const failingSpec = Spec.given("failing play", StatusPagePlay, [
        Spec.test("fails visibility probe on missing element", () =>
          Effect.flatMap(
            Play.Play,
            (play) => play.expect(Locator.css(".missing")).toBeVisible({ timeout: "50 millis" })
          ))
      ]).pipe(Spec.provide(SharedMockPool), Spec.artifacts("on-failure"))

      const passingAlwaysSpec = Spec.given("passing play", StatusPagePlay, [
        Spec.test("passes and still captures artifacts under policy=always", () =>
          Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toBeVisible()))
      ]).pipe(Spec.provide(SharedMockPool), Spec.artifacts("always"))

      const report = yield* Runner.run(Runner.plan({ specs: [failingSpec, passingAlwaysSpec] })).pipe(
        Effect.provide(Reporter.silent)
      )
      yield* Assert.strictEqual(report.failed, 1)
      yield* Assert.strictEqual(report.passed, 1)
      const failNames = (report.results[0]?.artifacts ?? []).map((a) => a.name)
      yield* Assert.includes(failNames, "failure-screenshot.png")
      yield* Assert.includes(failNames, "failure-dom.html")
      yield* Assert.includes(failNames, "failure-diagnostics.json")

      const passNames = (report.results[1]?.artifacts ?? []).map((a) => a.name)
      yield* Assert.includes(passNames, "pass-screenshot.png")
      yield* Assert.includes(passNames, "pass-dom.html")
      yield* Assert.includes(passNames, "pass-diagnostics.json")
    })),

  Spec.test("flags unconsumed side-effecting Spec.given Dialogs.expect at Play scope end", () =>
    Effect.gen(function*() {
      const dialogMockHarness = Harness.run(
        "pilot/DialogMockPool",
        Layer.unwrap(
          Effect.map(
            makeCdpDialogMock(),
            (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
          )
        ),
        { clock: "live" }
      )

      const inner = Spec.given("dialog page", PlayHarness.open(), [
        Spec.given(
          "with confirm handler",
          Effect.flatMap(
            Play.Play,
            (play) => play.dialogs.expect({ match: { type: "confirm", message: "Proceed?" }, action: Dialogs.accept() })
          ),
          [
            Spec.test("exits without triggering expected dialog", () => Assert.isTrue(true))
          ]
        )
      ]).pipe(Spec.provide(dialogMockHarness))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      yield* Assert.strictEqual(report.failed, 1)
      yield* Assert.strictEqual(report.results[0]?.failure?._tag, "PlayStepFailure")
      yield* Assert.includes(report.results[0]?.failure?.message ?? "", "unconsumed")
    })),

  Spec.test("bounds hung diagnostic probes on timeout and still records activeSteps and DOM without TeardownFailure", () =>
    Effect.gen(function*() {
      const baseNav = makeCdpNavigationHandler({
        handleSetContent: true,
        extra: (cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          if (decl.includes("doctype") || decl.includes("outerHTML")) {
            return okStr("<html><body><main>Stuck</main></body></html>")
          }
          return undefined
        }
      })

      const hungScreenshotPool = Harness.run(
        "pilot/HungScreenshotPool",
        Layer.unwrap(
          Effect.map(
            makeControllableCdpBrowser((cmd, helpers) => {
              if (cmd.method === "Page.captureScreenshot") {
                helpers.hold()
                return true
              }
              const custom = baseNav(cmd, helpers.pushEvent)
              if (custom === undefined) return false
              if ("error" in custom) {
                helpers.error(custom.error)
              } else {
                helpers.reply(custom.result)
              }
              return true
            }),
            (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
          )
        ),
        { clock: "live" }
      )

      const inner = Spec.given("slow page", PlayHarness.open({ url: "http://127.0.0.1:3000/slow" }), [
        Spec.test("hangs inside a named step", () =>
          Spec.step(
            "waiting on stuck UI",
            Effect.sleep("5 seconds").pipe(Effect.andThen(Assert.isTrue(true)))
          ))
      ]).pipe(
        Spec.provide(hungScreenshotPool),
        Spec.timeout("80 millis"),
        Spec.teardownTimeout("1200 millis"),
        Spec.artifacts("on-failure")
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-diag-" })
          const report = yield* Runner.run(Runner.plan({ specs: [inner], artifactsDir: tmpDir })).pipe(
            Effect.provide(Reporter.silent)
          )
          yield* Assert.strictEqual(report.failed, 1)
          yield* Assert.strictEqual(report.teardownFailures.length, 0)
          yield* Assert.strictEqual(report.results[0]?.failure?._tag, "TimeoutFailure")

          const arts = report.results[0]?.artifacts ?? []
          const names = arts.map((a) => a.name)
          yield* Assert.includes(names, "failure-dom.html")
          yield* Assert.includes(names, "failure-diagnostics.json")

          const diagArt = arts.find((a) => a.name === "failure-diagnostics.json")
          yield* Assert.isDefined(diagArt?.path)
          const raw = yield* fs.readFileString(diagArt!.path!)
          const parsed = JSON.parse(raw) as {
            readonly screenshotTimedOut?: boolean
            readonly activeSteps?: ReadonlyArray<string>
          }
          yield* Assert.strictEqual(parsed.screenshotTimedOut, true)
          yield* Assert.equal(parsed.activeSteps, ["waiting on stuck UI"])
        })
      ).pipe(Effect.provide(NodeServices.layer))
    })),

  Spec.test("captures screenshot, DOM, and diagnostics for raw PlayHarness.page() on failure, timeout, and always", () =>
    Effect.gen(function*() {
      const failingPageSpec = Spec.given("raw page fail", PlayHarness.page(), [
        Spec.test("fails assertion on raw page", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/status")
            return yield* Assert.fail("raw page assertion failure")
          }))
      ]).pipe(Spec.provide(SharedMockPool), Spec.artifacts("on-failure"))

      const timeoutPageSpec = Spec.given("raw page timeout", PlayHarness.page(), [
        Spec.test("times out on raw page", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/status")
            yield* Effect.sleep("5 seconds")
            yield* Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(SharedMockPool), Spec.timeout("60 millis"), Spec.artifacts("on-failure"))

      const alwaysPageSpec = Spec.given("raw page always", PlayHarness.page(), [
        Spec.test("passes on raw page with always policy", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/status")
            yield* Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(SharedMockPool), Spec.artifacts("always"))

      const report = yield* Runner.run(Runner.plan({ specs: [failingPageSpec, timeoutPageSpec, alwaysPageSpec] })).pipe(
        Effect.provide(Reporter.silent)
      )
      yield* Assert.strictEqual(report.failed, 2)
      yield* Assert.strictEqual(report.passed, 1)

      for (const idx of [0, 1]) {
        const names = (report.results[idx]?.artifacts ?? []).map((a) => a.name)
        yield* Assert.includes(names, "failure-screenshot.png")
        yield* Assert.includes(names, "failure-dom.html")
        yield* Assert.includes(names, "failure-diagnostics.json")
      }

      const passNames = (report.results[2]?.artifacts ?? []).map((a) => a.name)
      yield* Assert.includes(passNames, "pass-screenshot.png")
      yield* Assert.includes(passNames, "pass-dom.html")
      yield* Assert.includes(passNames, "pass-diagnostics.json")
    })),

  Spec.test("deep-merges extraHeaders, accumulates initScripts in order before navigation, and preserves base waitUntil in PlayPreset.extend", () =>
    Effect.gen(function*() {
      const commands: Array<SentCommand> = []
      const dclOnlyPool = Harness.run(
        "pilot/PlayPresetExtendPool",
        Layer.unwrap(
          Effect.map(
            makeMockBrowser((cmd, pushEvent) => {
              commands.push(cmd)
              if (cmd.method === "Page.navigate") {
                const frameId = String(cmd.params?.frameId ?? "target-1")
                const url = String(cmd.params?.url ?? "about:blank")
                const loaderId = `loader-${cmd.id}`
                queueMicrotask(() => {
                  pushEvent(
                    "Page.frameNavigated",
                    { frame: makeCdpFrameInfo({ id: frameId, loaderId, url, name: "" }) },
                    cmd.sessionId
                  )
                  // Deliberately emit ONLY DOMContentLoaded (no "load" event) to verify base waitUntil preservation
                  pushEvent(
                    "Page.lifecycleEvent",
                    { frameId, loaderId, name: "DOMContentLoaded", timestamp: 2 },
                    cmd.sessionId
                  )
                })
                return { result: { frameId, loaderId } }
              }
              if (cmd.method === "Page.setDocumentContent") {
                const frameId = String(cmd.params?.frameId ?? "target-1")
                queueMicrotask(() => {
                  pushEvent(
                    "Page.lifecycleEvent",
                    { frameId, loaderId: "content", name: "DOMContentLoaded", timestamp: 1 },
                    cmd.sessionId
                  )
                })
                return { result: {} }
              }
              return undefined
            }),
            (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
          )
        ),
        { clock: "live" }
      )

      const basePreset = PlayHarness.open({
        url: "http://127.0.0.1:3000/base",
        extraHeaders: { "X-Base": "keep-base", "X-Shared": "base-value" },
        initScript: () => {
          void "init-base"
        },
        waitUntil: "domcontentloaded",
        timeout: "250 millis"
      })

      const urlPreset = basePreset
        .extend({
          extraHeaders: { "x-shared": "override-value", "X-Extra": "added-extra" },
          initScript: () => {
            void "init-mid"
          }
        })
        .extend({
          initScript: () => {
            void "init-leaf"
          },
          url: "http://127.0.0.1:3000/extended-url"
        })

      const htmlPreset = basePreset.extend({
        html: "<html><body><main>inline</main></body></html>"
      })

      const loadOverridePreset = basePreset.extend({
        url: "http://127.0.0.1:3000/needs-load",
        waitUntil: "load",
        timeout: "80 millis"
      })

      const urlSpec = Spec.given("extended url", urlPreset, [
        Spec.test("applies merged headers, ordered initScripts, and preserved waitUntil for url", () =>
          Effect.flatMap(Play.Play, (play) => Assert.isDefined(play)).pipe(Effect.asVoid))
      ]).pipe(Spec.provide(dclOnlyPool))

      const htmlSpec = Spec.given("extended html", htmlPreset, [
        Spec.test("preserves base waitUntil for html", () =>
          Effect.flatMap(Play.Play, (play) => Assert.isDefined(play)).pipe(Effect.asVoid))
      ]).pipe(Spec.provide(dclOnlyPool))

      const loadSpec = Spec.given("override waitUntil load", loadOverridePreset, [
        Spec.test("times out when waitUntil is overridden to load on DCL-only mock", () =>
          Effect.flatMap(Play.Play, (play) => Assert.isDefined(play)).pipe(Effect.asVoid))
      ]).pipe(Spec.provide(dclOnlyPool))

      const report = yield* Runner.run(
        Runner.plan({ specs: [Spec.suite("extend-suite", [urlSpec, htmlSpec, loadSpec]).pipe(Spec.sequential)] })
      ).pipe(Effect.provide(Reporter.silent))

      yield* Assert.strictEqual(report.passed, 2)
      yield* Assert.strictEqual(report.failed, 1)

      // Verify deep-merged extraHeaders on Network.setExtraHTTPHeaders
      const headerCmds = commands.filter((c) => c.method === "Network.setExtraHTTPHeaders")
      const mergedHeaders = headerCmds
        .map((c) => c.params?.headers as Record<string, string> | undefined)
        .find((h) => h !== undefined && "x-extra" in h)
      const resolvedHeaders = yield* Assert.isDefined(mergedHeaders)
      yield* Assert.strictEqual(resolvedHeaders["x-base"], "keep-base")
      yield* Assert.strictEqual(resolvedHeaders["x-shared"], "override-value")
      yield* Assert.strictEqual(resolvedHeaders["x-extra"], "added-extra")

      // Verify all 3 initScripts were registered in exact order BEFORE initial Page.navigate
      const navIdx = commands.findIndex(
        (c) => c.method === "Page.navigate" && c.params?.url === "http://127.0.0.1:3000/extended-url"
      )
      yield* Assert.gt(navIdx, -1)
      const scriptIdxBase = commands.findIndex(
        (c) =>
          c.method === "Page.addScriptToEvaluateOnNewDocument" &&
          String(c.params?.source ?? "").includes("init-base")
      )
      const scriptIdxMid = commands.findIndex(
        (c) =>
          c.method === "Page.addScriptToEvaluateOnNewDocument" &&
          String(c.params?.source ?? "").includes("init-mid")
      )
      const scriptIdxLeaf = commands.findIndex(
        (c) =>
          c.method === "Page.addScriptToEvaluateOnNewDocument" &&
          String(c.params?.source ?? "").includes("init-leaf")
      )
      yield* Assert.gt(scriptIdxBase, -1)
      yield* Assert.lt(scriptIdxBase, scriptIdxMid)
      yield* Assert.lt(scriptIdxMid, scriptIdxLeaf)
      yield* Assert.lt(scriptIdxLeaf, navIdx)
    })),

  Spec.test("logs a warning when a non-adjacent PlayPreset specifies context options on an already-open Play", () =>
    Effect.gen(function*() {
      const warnings: Array<string> = []
      const captureLogger = Logger.make((options) => {
        if (options.logLevel === "Warn") {
          const msg = Array.isArray(options.message)
            ? options.message.map(String).join(" ")
            : String(options.message)
          warnings.push(msg)
        }
      })

      const inner = Spec.given("outer play", PlayHarness.open({ url: "http://127.0.0.1:3000/outer" }), [
        Spec.given("non-adjacent barrier", Effect.succeed("gap"), () => [
          Spec.given(
            "inner play with ignored context",
            PlayHarness.open({ context: { locale: "de-DE", colorScheme: "dark" } }),
            [
              Spec.test("still runs against existing Play", () =>
                Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toBeVisible()))
            ]
          )
        ])
      ]).pipe(Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(
        Effect.provide(Reporter.silent),
        Effect.provide(Logger.layer([captureLogger]))
      )

      yield* Assert.strictEqual(report.passed, 1)
      const matchingWarn = warnings.find((w) => w.includes("PlayPreset context options"))
      const warnText = yield* Assert.isDefined(matchingWarn)
      yield* Assert.includes(warnText, "locale")
      yield* Assert.includes(warnText, "colorScheme")
      yield* Assert.includes(warnText, "already open")
    }))
])
