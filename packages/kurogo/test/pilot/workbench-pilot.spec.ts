import { NodeServices } from "@effect/platform-node"
import { Context, Deferred, Effect, FileSystem, Layer, Logger, Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestConsole from "effect/testing/TestConsole"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { BrowserPool, Locator, Page } from "kurogo"
import { AppServer, Dialogs, Fixture, Play, PlayFixture, Reporter, Runner, Spec } from "kurogo/testing"
import {
  getLocatorOp,
  getLocatorSpec,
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

const makeMockPoolFixture = (id: string, onNavigate?: (url: string) => void) =>
  Fixture.worker(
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
              const op = getLocatorOp(cmd.params)
              const selector = getLocatorSpec(cmd.params)?.selector
              if (op === "count") {
                if (selector === "#root[data-workbench-ready]" || selector === ".status") return okNum(1)
                return okNum(0)
              }
              if (body.includes("anyVisible")) {
                return okObj({ count: 1, anyVisible: selector !== ".missing" })
              }
              if (body.includes("innerText") || body.includes("textContent")) {
                return okObj({ status: "ok", value: selector === ".status" ? "saved" : "Submit" })
              }
              if (decl.includes("ariaSnapshot")) {
                return okStr("- main:\n  - heading \"Status\" [level=1]\n  - button \"Retry\"")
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

const BasePlay = PlayFixture.open({
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

const StatusPagePlay = BasePlay.extend({
  url: "http://127.0.0.1:3000/status"
})

class LoadedLabel extends Context.Service<LoadedLabel, "saved">()("pilot/LoadedLabel") {}

const loadStatusLabel = Effect.gen(function*() {
  const play = yield* Play.Play
  yield* play.expect(Locator.css(".status")).toBeVisible()
  return "saved" as const
})

const SharedMockPool = makeMockPoolFixture("pilot/SharedMockBrowserPool")

export const workbenchPilotSpec = Spec.suite("Play & Workbench pilot on kurogo/testing", [
  Spec.test("mounts Workbench case via workbenchFromServer and outer BrowserPool", () =>
    Effect.gen(function*() {
      const seenUrls: Array<string> = []
      const pool = makeMockPoolFixture("pilot/WbMatrixPool", (url) => seenUrls.push(url))
      const fakeServer = AppServer.external("pilot/WbFakeServer", "http://127.0.0.1:5173")
      const wb = PlayFixture.workbenchFromServer(fakeServer, { id: "pilot/WbFromServer" })

      const inner = Spec.suite("Workbench TodoItem saved case", [
        Spec.test("renders saved state", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.expect(Locator.css(".status")).toHaveText("saved")
          }))
      ]).pipe(
        Spec.provide(PlayFixture.workbench(TodoCases.saved, { failOnPageError: true })),
        Spec.provide(wb),
        Spec.provide(pool)
      )

      // Provide BrowserPool outside Workbench (proves worker-tier Workbench receives outer BrowserPool while clamping global AppServer!)
      Assert.strictEquals(fakeServer.tier, "global")
      Assert.strictEquals(wb.tier, "worker")
      const report = yield* Runner.run(Runner.plan({ specs: inner })).pipe(Effect.provide(Reporter.silent))

      Assert.strictEquals(report.passed, 1)
      Assert.isTrue(seenUrls.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
    })),

  Spec.test("resolves relative URLs via PlayFixture.withAppServer", () =>
    Effect.gen(function*() {
      const seenUrls: Array<string> = []
      const server = AppServer.external("pilot/AppBase", "http://127.0.0.1:4567")
      const pool = makeMockPoolFixture("pilot/AppBasePool", (url) => seenUrls.push(url)).pipe(
        PlayFixture.withAppServer(server)
      )

      const inner = Spec.suite("relative page", [
        Spec.test("loads relative url against AppServer", () =>
          Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toBeVisible()))
      ]).pipe(Spec.provide(PlayFixture.open({ url: "/dashboard" })), Spec.provide(pool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      Assert.strictEquals(report.passed, 1)
      Assert.isTrue(seenUrls.some((u) => u === "http://127.0.0.1:4567/dashboard"))
    })),

  Spec.suite("Deep-merged PlayPreset + nested Spec.provideEach branching", [
    Spec.suite("after verifying status visible", [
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
          const inner = Spec.suite("step-transcript", [
            Spec.test("nested step", () =>
              Effect.gen(function*() {
                const play = yield* Play.Play
                yield* play.expect(Locator.css(".status")).toBeVisible().pipe(Spec.step("check status banner"))
              }))
          ]).pipe(Spec.provide(StatusPagePlay), Spec.provide(SharedMockPool))

          const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
          Assert.strictEquals(report.passed, 1)
          const stepNode = report.results[0]?.steps.find((s) => s.kind === "step" && s.label === "check status banner")
          Assert.defined(stepNode)
          Assert.isTrue(
            stepNode.children.some((c) => c.kind === "play" && c.status === "passed")
          )
        }))
    ]).pipe(Spec.provideEach(Layer.effect(LoadedLabel, loadStatusLabel)))
  ]).pipe(Spec.provide(StatusPagePlay), Spec.provide(SharedMockPool)),

  Spec.test("isolates Workbench across Spec.matrix browser branches without reusing Branch 1's BrowserPool", () =>
    Effect.gen(function*() {
      const poolAVisits: Array<string> = []
      const poolBVisits: Array<string> = []
      const poolA = makeMockPoolFixture("pilot/MatrixPoolA", (url) => poolAVisits.push(url))
      const poolB = makeMockPoolFixture("pilot/MatrixPoolB", (url) => poolBVisits.push(url))
      const fakeServer = AppServer.external("pilot/MatrixFakeServer", "http://127.0.0.1:5174")
      const wb = PlayFixture.workbenchFromServer(fakeServer, { id: "pilot/MatrixWbFromServer" })

      const inner = Spec.suite("Workbench branch", [
        Spec.test("renders saved", () =>
          Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toHaveText("saved")))
      ]).pipe(
        Spec.provide(PlayFixture.workbench(TodoCases.saved)),
        Spec.provide(wb),
        Spec.matrix({ alpha: poolA, beta: poolB })
      )

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      Assert.strictEquals(report.passed, 2)
      Assert.isTrue(poolAVisits.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
      Assert.isTrue(poolBVisits.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
    })),

  Spec.test("catches forgotten `yield*` on tabs.inTab(...) with UnawaitedOperation", () =>
    Effect.gen(function*() {
      const inner = Spec.suite("unawaited-tab", [
        Spec.test("forgets to yield inTab", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.withTabs((tabs) =>
              Effect.sync(() => {
                // Intentionally dropped without yield*
                void tabs.inTab("main", (tab) => tab.expect(Locator.css(".status")).toBeVisible())
              })
            )
            Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(StatusPagePlay), Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      Assert.strictEquals(report.failed, 1)
      Assert.strictEquals(report.results[0]?.failure?._tag, "InvariantViolation")
      Assert.includes(report.results[0]?.failure?.message ?? "", "inTab")
    })),

  Spec.test("preserves both outer and inner onFailure hooks when coalescing adjacent PlayPresets", () =>
    Effect.gen(function*() {
      const firedHooks: Array<string> = []
      const outer = PlayFixture.open({
        failOnPageError: true,
        onFailure: () =>
          Effect.sync(() => {
            firedHooks.push("outer")
          })
      })
      const innerPreset = PlayFixture.open({
        url: "http://127.0.0.1:3000/status",
        onFailure: () =>
          Effect.sync(() => {
            firedHooks.push("inner")
          })
      })

      const spec = Spec.suite("outer", [
        Spec.suite("inner", [
          Spec.test("fails to trigger both hooks", () =>
            Effect.flatMap(
              Play.Play,
              (play) => play.expect(Locator.css(".missing")).toBeVisible({ timeout: "40 millis" })
            ))
        ]).pipe(Spec.provide(innerPreset))
      ]).pipe(Spec.provide(outer), Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [spec] })).pipe(Effect.provide(Reporter.silent))
      Assert.strictEquals(report.failed, 1)
      Assert.equals(firedHooks, ["outer", "inner"])
    })),

  Spec.test("catches forgotten `yield*` on play.expect(...) and play.given(...) with UnawaitedOperation", () =>
    Effect.gen(function*() {
      const inner = Spec.suite("unawaited", [
        Spec.test("forgets yield* on play.expect and play.given", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            void play.expect(Locator.css(".status")).toBeVisible()
            void play.given({ timeout: "1 second" })
            Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(StatusPagePlay), Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      Assert.strictEquals(report.failed, 1)
      const failure = report.results[0]?.failure
      Assert.hasTag(failure, "InvariantViolation")
      Assert.hasTag(failure.reasons[0], "UnawaitedOperation")
      Assert.strictEquals(failure.reasons[0].operations.length, 2)
    })),

  Spec.test("captures artifacts on failure AND on passing tests when ArtifactPolicy is 'always'", () =>
    Effect.gen(function*() {
      const failingSpec = Spec.suite("failing play", [
        Spec.test("fails visibility probe on missing element", () =>
          Effect.flatMap(
            Play.Play,
            (play) => play.expect(Locator.css(".missing")).toBeVisible({ timeout: "50 millis" })
          ))
      ]).pipe(Spec.provide(StatusPagePlay), Spec.provide(SharedMockPool), Spec.artifacts("on-failure"))

      const passingAlwaysSpec = Spec.suite("passing play", [
        Spec.test("passes and still captures artifacts under policy=always", () =>
          Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toBeVisible()))
      ]).pipe(Spec.provide(StatusPagePlay), Spec.provide(SharedMockPool), Spec.artifacts("always"))

      const report = yield* Runner.run(Runner.plan({ specs: [failingSpec, passingAlwaysSpec] })).pipe(
        Effect.provide(Reporter.silent)
      )
      Assert.strictEquals(report.failed, 1)
      Assert.strictEquals(report.passed, 1)
      const failNames = (report.results[0]?.artifacts ?? []).map((a) => a.name)
      Assert.contains(failNames, "failure-screenshot.png")
      Assert.contains(failNames, "failure-dom.html")
      Assert.contains(failNames, "failure-diagnostics.json")

      const passNames = (report.results[1]?.artifacts ?? []).map((a) => a.name)
      Assert.contains(passNames, "pass-screenshot.png")
      Assert.contains(passNames, "pass-dom.html")
      Assert.contains(passNames, "pass-diagnostics.json")
    })),

  Spec.test("flags unconsumed side-effecting Spec.beforeEach Dialogs.expect at Play scope end", () =>
    Effect.gen(function*() {
      const dialogMockFixture = Fixture.worker(
        "pilot/DialogMockPool",
        Layer.unwrap(
          Effect.map(
            makeCdpDialogMock(),
            (mock) => BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
          )
        ),
        { clock: "live" }
      )

      const inner = Spec.suite("dialog page", [
        Spec.suite("with confirm handler", [
          Spec.test("exits without triggering expected dialog", () => Effect.void)
        ]).pipe(
          Spec.beforeEach(
            Effect.flatMap(
              Play.Play,
              (play) =>
                play.dialogs.expect({ match: { type: "confirm", message: "Proceed?" }, action: Dialogs.accept() })
            )
          )
        )
      ]).pipe(Spec.provide(PlayFixture.open()), Spec.provide(dialogMockFixture))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(Effect.provide(Reporter.silent))
      Assert.strictEquals(report.failed, 1)
      Assert.strictEquals(report.results[0]?.failure?._tag, "PlayStepFailure")
      Assert.includes(report.results[0]?.failure?.message ?? "", "unconsumed")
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

      const hungScreenshotPool = Fixture.worker(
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

      const inner = Spec.suite("slow page", [
        Spec.test("hangs inside a named step", () =>
          Spec.step(
            "waiting on stuck UI",
            Effect.sleep("5 seconds")
          ))
      ]).pipe(
        Spec.provide(PlayFixture.open({ url: "http://127.0.0.1:3000/slow" })),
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
          Assert.strictEquals(report.failed, 1)
          Assert.strictEquals(report.teardownFailures.length, 0)
          Assert.strictEquals(report.results[0]?.failure?._tag, "TimeoutFailure")

          const arts = report.results[0]?.artifacts ?? []
          const names = arts.map((a) => a.name)
          Assert.contains(names, "failure-dom.html")
          Assert.contains(names, "failure-diagnostics.json")

          const diagArt = arts.find((a) => a.name === "failure-diagnostics.json")
          Assert.defined(diagArt?.path)
          const raw = yield* fs.readFileString(diagArt.path)
          const parsed = JSON.parse(raw) as {
            readonly screenshotTimedOut?: boolean
            readonly activeSteps?: ReadonlyArray<string>
          }
          Assert.strictEquals(parsed.screenshotTimedOut, true)
          Assert.equals(parsed.activeSteps, ["waiting on stuck UI"])
        })
      ).pipe(Effect.provide(NodeServices.layer))
    })),

  Spec.test("captures screenshot, DOM, and diagnostics for raw PlayFixture.page() on failure, timeout, and always", () =>
    Effect.gen(function*() {
      const failingPageSpec = Spec.suite("raw page fail", [
        Spec.test("fails assertion on raw page", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/status")
            Assert.fail("raw page assertion failure")
          }))
      ]).pipe(Spec.provide(PlayFixture.page()), Spec.provide(SharedMockPool), Spec.artifacts("on-failure"))

      const timeoutPageSpec = Spec.suite("raw page timeout", [
        Spec.test("times out on raw page", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/status")
            yield* Effect.sleep("5 seconds")
          }))
      ]).pipe(
        Spec.provide(PlayFixture.page()),
        Spec.provide(SharedMockPool),
        Spec.timeout("60 millis"),
        Spec.artifacts("on-failure")
      )

      const alwaysPageSpec = Spec.suite("raw page always", [
        Spec.test("passes on raw page with always policy", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/status")
          }))
      ]).pipe(Spec.provide(PlayFixture.page()), Spec.provide(SharedMockPool), Spec.artifacts("always"))

      const report = yield* Runner.run(Runner.plan({ specs: [failingPageSpec, timeoutPageSpec, alwaysPageSpec] })).pipe(
        Effect.provide(Reporter.silent)
      )
      Assert.strictEquals(report.failed, 2)
      Assert.strictEquals(report.passed, 1)

      for (const idx of [0, 1]) {
        const names = (report.results[idx]?.artifacts ?? []).map((a) => a.name)
        Assert.contains(names, "failure-screenshot.png")
        Assert.contains(names, "failure-dom.html")
        Assert.contains(names, "failure-diagnostics.json")
      }

      const passNames = (report.results[2]?.artifacts ?? []).map((a) => a.name)
      Assert.contains(passNames, "pass-screenshot.png")
      Assert.contains(passNames, "pass-dom.html")
      Assert.contains(passNames, "pass-diagnostics.json")
    })),

  Spec.test("deep-merges extraHeaders, accumulates initScripts in order before navigation, and preserves base waitUntil in PlayPreset.extend", () =>
    Effect.gen(function*() {
      const commands: Array<SentCommand> = []
      const dclOnlyPool = Fixture.worker(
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

      const basePreset = PlayFixture.open({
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

      const urlSpec = Spec.suite("extended url", [
        Spec.test("applies merged headers, ordered initScripts, and preserved waitUntil for url", () =>
          Effect.map(Play.Play, (play) => Assert.defined(play)))
      ]).pipe(Spec.provide(urlPreset), Spec.provide(dclOnlyPool))

      const htmlSpec = Spec.suite("extended html", [
        Spec.test("preserves base waitUntil for html", () => Effect.map(Play.Play, (play) => Assert.defined(play)))
      ]).pipe(Spec.provide(htmlPreset), Spec.provide(dclOnlyPool))

      const loadSpec = Spec.suite("override waitUntil load", [
        Spec.test("times out when waitUntil is overridden to load on DCL-only mock", () =>
          Effect.map(Play.Play, (play) => Assert.defined(play)))
      ]).pipe(Spec.provide(loadOverridePreset), Spec.provide(dclOnlyPool))

      const report = yield* Runner.run(
        Runner.plan({ specs: [Spec.suite("extend-suite", [urlSpec, htmlSpec, loadSpec]).pipe(Spec.sequential)] })
      ).pipe(Effect.provide(Reporter.silent))

      Assert.strictEquals(report.passed, 2)
      Assert.strictEquals(report.failed, 1)

      // Verify deep-merged extraHeaders on Network.setExtraHTTPHeaders
      const headerCmds = commands.filter((c) => c.method === "Network.setExtraHTTPHeaders")
      const mergedHeaders = headerCmds
        .map((c) => c.params?.headers as Record<string, string> | undefined)
        .find((h) => h !== undefined && "x-extra" in h)
      Assert.defined(mergedHeaders)
      Assert.strictEquals(mergedHeaders["x-base"], "keep-base")
      Assert.strictEquals(mergedHeaders["x-shared"], "override-value")
      Assert.strictEquals(mergedHeaders["x-extra"], "added-extra")

      // Verify all 3 initScripts were registered in exact order BEFORE initial Page.navigate
      const navIdx = commands.findIndex(
        (c) => c.method === "Page.navigate" && c.params?.url === "http://127.0.0.1:3000/extended-url"
      )
      Assert.greaterThan(navIdx, -1)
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
      Assert.greaterThan(scriptIdxBase, -1)
      Assert.lessThan(scriptIdxBase, scriptIdxMid)
      Assert.lessThan(scriptIdxMid, scriptIdxLeaf)
      Assert.lessThan(scriptIdxLeaf, navIdx)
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

      const inner = Spec.suite("outer play", [
        Spec.suite("non-adjacent barrier", [
          Spec.suite("inner play with ignored context", [
            Spec.test("still runs against existing Play", () =>
              Effect.flatMap(Play.Play, (play) => play.expect(Locator.css(".status")).toBeVisible()))
          ]).pipe(Spec.provide(PlayFixture.open({ context: { locale: "de-DE", colorScheme: "dark" } })))
        ]).pipe(Spec.beforeEach(Effect.succeed("gap")))
      ]).pipe(Spec.provide(PlayFixture.open({ url: "http://127.0.0.1:3000/outer" })), Spec.provide(SharedMockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(
        Effect.provide(Reporter.silent),
        Effect.provide(Logger.layer([captureLogger]))
      )

      Assert.strictEquals(report.passed, 1)
      const matchingWarn = warnings.find((w) => w.includes("PlayPreset context options"))
      Assert.defined(matchingWarn)
      Assert.includes(matchingWarn, "locale")
      Assert.includes(matchingWarn, "colorScheme")
      Assert.includes(matchingWarn, "already open")
    })),

  Spec.test("PlayPreset.extend and adjacent coalescing honor context.viewport null, overrides, and undefined preservation alongside withAppServer", () =>
    Effect.gen(function*() {
      const commands: Array<SentCommand> = []
      const pool = Fixture.worker(
        "pilot/ViewportMergePool",
        Layer.unwrap(
          Effect.map(
            makeMockBrowser(
              makeCdpNavigationHandler({
                handleSetContent: true,
                extra: (cmd) => {
                  commands.push(cmd)
                  return undefined
                }
              })
            ),
            (mock) =>
              BrowserPool.layerFromBrowser({
                defaultContext: { viewport: PlayFixture.defaultViewport, userAgent: "PoolAgent/1.0" }
              }).pipe(Layer.provide(mock.layer))
          )
        ),
        { clock: "live" }
      ).pipe(PlayFixture.withAppServer(AppServer.external("pilot/ViewportServer", "http://127.0.0.1:4568")))

      const basePreset = PlayFixture.open({
        url: "/app",
        viewport: { width: 1280, height: 800 }
      })

      const runOne = Effect.fnUntraced(function*(label: string, spec: Spec.Spec<BrowserPool.BrowserPool, "live">) {
        const startIdx = commands.length
        const report = yield* Runner.run(
          Runner.plan({ specs: [spec.pipe(Spec.provide(pool))] })
        ).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(report.passed, 1, label)
        const slice = commands.slice(startIdx)
        return {
          viewports: slice
            .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
            .map((c) => ({ width: c.params?.width, height: c.params?.height })),
          userAgents: slice
            .filter((c) => c.method === "Emulation.setUserAgentOverride")
            .map((c) => c.params?.userAgent),
          navUrls: slice
            .filter((c) => c.method === "Page.navigate")
            .map((c) => c.params?.url)
        }
      })

      // 1. Base preset extended with context.viewport: null clears base top-level viewport AND pool default
      const extendedNull = yield* runOne(
        "extend context viewport null",
        Spec.test("ok", () => Effect.asVoid(Play.Play)).pipe(
          Spec.provide(basePreset.extend({ context: { viewport: null } }))
        )
      )
      Assert.equals(extendedNull.viewports, [])
      Assert.equals(extendedNull.userAgents, ["PoolAgent/1.0"])
      Assert.equals(extendedNull.navUrls, ["http://127.0.0.1:4568/app"])

      // 2. Base preset extended with context.viewport: { ... } overrides base top-level viewport in a single RPC
      const extendedContextVp = yield* runOne(
        "extend context viewport override",
        Spec.test("ok", () => Effect.asVoid(Play.Play)).pipe(
          Spec.provide(basePreset.extend({ context: { viewport: { width: 390, height: 844 } } }))
        )
      )
      Assert.equals(extendedContextVp.viewports, [{ width: 390, height: 844 }])

      // 3. Base preset extended with context.viewport: undefined preserves base viewport and merges sibling context fields
      const extendedUndefinedVp = yield* runOne(
        "extend context viewport undefined",
        Spec.test("ok", () => Effect.asVoid(Play.Play)).pipe(
          Spec.provide(basePreset.extend({ context: { viewport: undefined, userAgent: "Extended/1.0" } }))
        )
      )
      Assert.equals(extendedUndefinedVp.viewports, [{ width: 1280, height: 800 }])
      Assert.equals(extendedUndefinedVp.userAgents, ["Extended/1.0"])

      // 4. Adjacent coalesced PlayPreset with context.viewport: null clears outer basePreset viewport
      const coalescedNull = yield* runOne(
        "coalesced context viewport null",
        Spec.test("ok", () => Effect.asVoid(Play.Play)).pipe(
          Spec.provide(PlayFixture.open({ context: { viewport: null } })),
          Spec.provide(basePreset)
        )
      )
      Assert.equals(coalescedNull.viewports, [])
    })),

  Spec.test("records and prints in-flight Play step labels and elapsed times on TimeoutFailure", () =>
    Effect.gen(function*() {
      const baseNav = makeCdpNavigationHandler({
        handleSetContent: true,
        extra: (cmd) => {
          if (cmd.method !== "Runtime.callFunctionOn") return undefined
          const decl = String(cmd.params?.functionDeclaration ?? "")
          const body = probeBody(decl)
          const op = getLocatorOp(cmd.params)
          if (op === "count") return okNum(0)
          if (body.includes("anyVisible")) return okObj({ count: 0, anyVisible: false })
          if (decl.includes("doctype") || decl.includes("outerHTML")) {
            return okStr("<html><body><main>Reloading</main></body></html>")
          }
          return undefined
        }
      })

      const makeHungNavPool = (id: string) =>
        Fixture.worker(
          id,
          Layer.unwrap(
            Effect.map(
              makeControllableCdpBrowser((cmd, helpers) => {
                if (cmd.method === "Page.navigate" && String(cmd.params?.url ?? "").includes("/hang")) {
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

      const ansiRe = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
      const stripAnsi = (s: string): string => s.replace(ansiRe, "")

      // 1. Direct play.goto(..., { waitUntil: "networkidle" }) hang + TerminalReporter + failure diagnostics
      const gotoHangSpec = Spec.suite("goto hang", [
        Spec.test("times out while play.goto is pending", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.given()
            yield* play.goto("http://127.0.0.1:3000/hang", { waitUntil: "networkidle" })
          }))
      ]).pipe(
        Spec.provide(PlayFixture.open()),
        Spec.provide(makeHungNavPool("pilot/HungGotoPool")),
        Spec.timeout("70 millis"),
        Spec.teardownTimeout("1000 millis"),
        Spec.artifacts("on-failure")
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-play-timeout-" })
          const { errText, report } = yield* Effect.gen(function*() {
            const rep = yield* Runner.run(Runner.plan({ specs: [gotoHangSpec], artifactsDir: tmpDir })).pipe(
              Effect.provide(Reporter.terminal)
            )
            const errs = yield* TestConsole.errorLines
            return { report: rep, errText: stripAnsi(errs.map(String).join("\n")) }
          }).pipe(Effect.provide(TestConsole.layer))

          Assert.strictEquals(report.failed, 1)
          const res = report.results[0]
          Assert.defined(res)
          Assert.strictEquals(res.failure?._tag, "TimeoutFailure")
          if (res.failure?._tag !== "TimeoutFailure") return

          const expectedLabel = "Page.goto \"http://127.0.0.1:3000/hang\""
          Assert.strictEquals(res.failure.activeStep, expectedLabel)
          Assert.includes(res.failure.message, `during \`${expectedLabel}\``)

          Assert.strictEquals(res.steps.length, 2)
          Assert.strictEquals(res.steps[0]?.kind, "play")
          Assert.strictEquals(res.steps[0]?.label, "given.page")
          Assert.strictEquals(res.steps[0]?.status, "passed")
          Assert.strictEquals(res.steps[1]?.kind, "play")
          Assert.strictEquals(res.steps[1]?.label, expectedLabel)
          Assert.strictEquals(res.steps[1]?.status, "interrupted")
          Assert.greaterThan(res.steps[1]?.durationMs ?? 0, 20)
          Assert.defined(res.steps[1]?.callSite)

          // TerminalReporter output includes active step and interrupted Play step with elapsed time
          Assert.includes(errText, `active step: ${expectedLabel}`)
          Assert.includes(errText, "steps:")
          Assert.includes(errText, "✓ given.page")
          Assert.includes(errText, `⊘ ${expectedLabel}`)

          // Diagnostics artifact also captures the in-flight Play step label
          const diagArt = res.artifacts.find((a) => a.name === "failure-diagnostics.json")
          Assert.defined(diagArt?.path)
          const parsed = JSON.parse(yield* fs.readFileString(diagArt.path)) as {
            readonly activeSteps?: ReadonlyArray<string>
          }
          Assert.equals(parsed.activeSteps, [expectedLabel])
        })
      ).pipe(Effect.provide(NodeServices.layer))

      // 2. Nested inside Spec.step, concurrent in-flight Play steps, scoped inPopup entry hang,
      //    uninterruptible play.run hang, and >24 step tail preservation with open ancestor in TerminalReporter
      const releaseUninterruptible = yield* Deferred.make<void>()
      const multiScenarioSpec = Spec.suite("in-flight play timeout scenarios", [
        Spec.test("nested play.goto inside Spec.step", () =>
          Spec.step(
            "load dashboard",
            Effect.gen(function*() {
              const play = yield* Play.Play
              yield* play.given()
              yield* play.goto("http://127.0.0.1:3000/hang/dashboard", { waitUntil: "networkidle" })
            })
          )),
        Spec.test("concurrent in-flight Play steps", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* Effect.all([
              play.goto("http://127.0.0.1:3000/hang/a", { waitUntil: "networkidle" }),
              play.expect(Locator.css(".missing")).toBeVisible({ timeout: "5 seconds" })
            ], { concurrency: "unbounded" })
          })),
        Spec.test("inPopup waiting for popup that never opens", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.inPopup(play.run(Effect.void, "trigger popup"), () => Effect.void)
          })),
        Spec.test("uninterruptible play.run flushes interrupted step", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.run(Effect.uninterruptible(Deferred.await(releaseUninterruptible)), "uninterruptible play work")
          })).pipe(Spec.teardownTimeout("60 millis")),
        Spec.test("preserves open parent Spec.step and trailing timed-out Play step past 24 earlier steps", () =>
          Spec.step(
            "long checkout flow",
            Effect.gen(function*() {
              const play = yield* Play.Play
              for (let i = 1; i <= 26; i++) {
                yield* play.run(Effect.void, `completed step ${i}`)
              }
              yield* play.goto("http://127.0.0.1:3000/hang/tail", { waitUntil: "networkidle" })
            })
          ))
      ]).pipe(
        Spec.sequential,
        Spec.provide(PlayFixture.open()),
        Spec.provide(makeHungNavPool("pilot/HungMultiPool")),
        Spec.timeout("70 millis"),
        Spec.teardownTimeout("1000 millis")
      )

      const { errText: multiErrText, report: multiReport } = yield* Effect.gen(function*() {
        const rep = yield* Runner.run(Runner.plan({ specs: [multiScenarioSpec] })).pipe(
          Effect.provide(Reporter.terminal),
          Effect.ensuring(Deferred.succeed(releaseUninterruptible, undefined))
        )
        const errs = yield* TestConsole.errorLines
        return { report: rep, errText: stripAnsi(errs.map(String).join("\n")) }
      }).pipe(Effect.provide(TestConsole.layer))

      Assert.strictEquals(multiReport.failed, 5)

      // 2a. Nested Spec.step -> child Play step
      const nestedRes = multiReport.results.find((r) => r.name.includes("nested play.goto"))
      Assert.defined(nestedRes)
      Assert.strictEquals(nestedRes.failure?._tag, "TimeoutFailure")
      if (nestedRes.failure?._tag === "TimeoutFailure") {
        Assert.includes(nestedRes.failure.activeStep ?? "", "load dashboard")
        Assert.includes(nestedRes.failure.activeStep ?? "", "Page.goto \"http://127.0.0.1:3000/hang/dashboard\"")
      }
      const outerStep = nestedRes.steps.find((s) => s.kind === "step" && s.label === "load dashboard")
      Assert.defined(outerStep)
      Assert.strictEquals(outerStep.status, "interrupted")
      const innerGoto = outerStep.children.find((s) =>
        s.kind === "play" && s.label === "Page.goto \"http://127.0.0.1:3000/hang/dashboard\""
      )
      Assert.defined(innerGoto)
      Assert.strictEquals(innerGoto.status, "interrupted")
      Assert.greaterThan(innerGoto.durationMs, 20)

      // 2b. Concurrent in-flight Play steps
      const concRes = multiReport.results.find((r) => r.name.includes("concurrent in-flight"))
      Assert.defined(concRes)
      Assert.strictEquals(concRes.failure?._tag, "TimeoutFailure")
      if (concRes.failure?._tag === "TimeoutFailure") {
        Assert.includes(concRes.failure.activeStep ?? "", "Page.goto \"http://127.0.0.1:3000/hang/a\"")
        Assert.includes(concRes.failure.activeStep ?? "", "Expect.visible \".missing\"")
      }
      const interruptedConc = concRes.steps.filter((s) => s.status === "interrupted")
      Assert.strictEquals(interruptedConc.length, 2)
      Assert.isTrue(interruptedConc.some((s) => s.label === "Page.goto \"http://127.0.0.1:3000/hang/a\""))
      Assert.isTrue(interruptedConc.some((s) => s.label === "Expect.visible \".missing\""))

      // 2c. Scoped inPopup hang
      const popupRes = multiReport.results.find((r) => r.name.includes("inPopup waiting"))
      Assert.defined(popupRes)
      Assert.strictEquals(popupRes.failure?._tag, "TimeoutFailure")
      if (popupRes.failure?._tag === "TimeoutFailure") {
        Assert.strictEquals(popupRes.failure.activeStep, "inPopup")
      }
      Assert.isTrue(popupRes.steps.some((s) => s.label === "trigger popup" && s.status === "passed"))
      const interruptedPopup = popupRes.steps.find((s) => s.label === "inPopup" && s.status === "interrupted")
      Assert.defined(interruptedPopup)
      Assert.greaterThan(interruptedPopup.durationMs, 20)

      // 2d. Uninterruptible play.run hang still flushed into steps with elapsed time
      const unintRes = multiReport.results.find((r) => r.name.includes("uninterruptible play.run"))
      Assert.defined(unintRes)
      Assert.strictEquals(unintRes.failure?._tag, "TimeoutFailure")
      if (unintRes.failure?._tag === "TimeoutFailure") {
        Assert.strictEquals(unintRes.failure.activeStep, "uninterruptible play work")
      }
      const flushedStep = unintRes.steps.find((s) =>
        s.kind === "play" && s.label === "uninterruptible play work" && s.status === "interrupted"
      )
      Assert.defined(flushedStep)
      Assert.greaterThan(flushedStep.durationMs, 20)

      // 2e. Ancestor + tail preservation in TerminalReporter past 24 steps
      Assert.includes(multiErrText, "⊘ long checkout flow")
      Assert.includes(multiErrText, "  ⋯ 4 earlier steps")
      Assert.includes(multiErrText, "  ⊘ Page.goto \"http://127.0.0.1:3000/hang/tail\"")
    })),

  Spec.test("captures ARIA snapshot and failed HTTP/network diagnostics on failure, retries, raw pages, and hung probes", () =>
    Effect.gen(function*() {
      const ariaText = "- main:\n  - heading \"Checkout\" [level=1]\n  - button \"Pay now\""
      let diagMockRef:
        | {
          readonly pushEvent: (method: string, params?: Record<string, unknown>, sessionId?: string) => void
          readonly sessionForTarget: (targetId: string) => string | undefined
        }
        | undefined

      const makeDiagPool = (id: string, holdAria = false) =>
        Fixture.worker(
          id,
          Layer.unwrap(
            Effect.map(
              makeControllableCdpBrowser((cmd, helpers) => {
                const baseNav = makeCdpNavigationHandler({
                  handleSetContent: true,
                  extra: (innerCmd) => {
                    if (innerCmd.method !== "Runtime.callFunctionOn") return undefined
                    const decl = String(innerCmd.params?.functionDeclaration ?? "")
                    if (decl.includes("ariaSnapshot")) {
                      return holdAria ? undefined : okStr(ariaText)
                    }
                    if (decl.includes("doctype") || decl.includes("outerHTML")) {
                      return okStr("<html><body><main><h1>Checkout</h1></main></body></html>")
                    }
                    return undefined
                  }
                })
                if (
                  holdAria &&
                  (cmd.method === "Page.captureScreenshot" ||
                    (cmd.method === "Runtime.callFunctionOn" &&
                      (String(cmd.params?.functionDeclaration ?? "").includes("ariaSnapshot") ||
                        String(cmd.params?.functionDeclaration ?? "").includes("outerHTML"))))
                ) {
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
              (mock) => {
                if (!holdAria) diagMockRef = mock
                return BrowserPool.layerFromBrowser().pipe(Layer.provide(mock.layer))
              }
            )
          ),
          { clock: "live" }
        )

      const diagPool = makeDiagPool("pilot/AriaDiagPool", false)
      const hungAriaPool = makeDiagPool("pilot/HungAriaPool", true)

      let attemptCount = 0
      const suite = Spec.suite("aria & http diagnostics", [
        Spec.test("flaky retry preserves failure ARIA snapshot and failed HTTP requests", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            attemptCount += 1
            yield* Effect.sync(() => {
              const sid = diagMockRef?.sessionForTarget(play.page.id)
              diagMockRef?.pushEvent("Network.requestWillBeSent", {
                requestId: `req-${attemptCount}`,
                loaderId: "l-1",
                documentURL: "http://127.0.0.1:3000/checkout",
                request: { url: "http://127.0.0.1:3000/api/pay", method: "POST", headers: {} },
                timestamp: 1,
                wallTime: 1,
                initiator: { type: "script" },
                type: "Fetch",
                frameId: play.page.id
              }, sid)
              diagMockRef?.pushEvent("Network.responseReceived", {
                requestId: `req-${attemptCount}`,
                loaderId: "l-1",
                timestamp: 2,
                type: "Fetch",
                response: {
                  url: "http://127.0.0.1:3000/api/pay",
                  status: 500,
                  statusText: "Internal Server Error",
                  headers: {},
                  mimeType: "application/json",
                  connectionReused: false,
                  connectionId: 1,
                  encodedDataLength: 10
                }
              }, sid)
            })
            for (let i = 0; i < 20 && play.failedRequests.length === 0; i++) {
              yield* Effect.yieldNow
            }
            return yield* play.run(Effect.fail("pay-step-failed"), "click Pay now")
          })).pipe(Spec.retry(1)),

        Spec.test("passing test with policy=always omits inline TestResult.ariaSnapshot", () =>
          Effect.flatMap(Play.Play, (play) => play.run(Effect.void, "noop"))).pipe(Spec.artifacts("always"))
      ]).pipe(
        Spec.provide(PlayFixture.open({ url: "http://127.0.0.1:3000/checkout" })),
        Spec.provide(diagPool),
        Spec.artifacts("on-failure")
      )

      const rawPageFail = Spec.suite("raw page aria", [
        Spec.test("captures ariaSnapshot on raw Page failure", () =>
          Effect.gen(function*() {
            const page = yield* Page.Page
            yield* page.goto("http://127.0.0.1:3000/checkout")
            Assert.fail("raw boom")
          }))
      ]).pipe(Spec.provide(PlayFixture.page()), Spec.provide(diagPool), Spec.artifacts("on-failure"))

      const hungAriaSpec = Spec.suite("hung aria", [
        Spec.test("records ariaSnapshotTimedOut without TeardownFailure", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            return yield* play.run(Effect.fail("boom"), "fail step")
          }))
      ]).pipe(
        Spec.provide(PlayFixture.open({ url: "http://127.0.0.1:3000/checkout" })),
        Spec.provide(hungAriaPool),
        Spec.teardownTimeout("1200 millis"),
        Spec.artifacts("on-failure")
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-aria-diag-" })
          const report = yield* Runner.run(
            Runner.plan({ specs: [suite, rawPageFail, hungAriaSpec], artifactsDir: tmpDir })
          ).pipe(Effect.provide(Reporter.silent))

          Assert.strictEquals(report.teardownFailures.length, 0)
          const byName = new Map(report.results.map((r) => [r.name, r]))

          const retryRes = byName.get("flaky retry preserves failure ARIA snapshot and failed HTTP requests")!
          Assert.strictEquals(retryRes.status, "failed")
          Assert.strictEquals(retryRes.ariaSnapshot, ariaText)
          Assert.strictEquals(retryRes.priorFailures?.[0]?.ariaSnapshot, ariaText)
          Assert.strictEquals(retryRes.failure?._tag, "PlayStepFailure")
          if (retryRes.failure?._tag === "PlayStepFailure") {
            Assert.equals(retryRes.failure.failedRequests, [
              "POST http://127.0.0.1:3000/api/pay -> 500 Internal Server Error"
            ])
          }
          const retryArtNames = retryRes.artifacts.map((a) => a.name)
          Assert.contains(retryArtNames, "failure-aria.txt")
          const ariaArt = retryRes.artifacts.find((a) => a.name === "failure-aria.txt")!
          Assert.strictEquals(yield* fs.readFileString(ariaArt.path!), ariaText)
          const diagArt = retryRes.artifacts.find((a) => a.name === "failure-diagnostics.json")!
          const diagJson = JSON.parse(yield* fs.readFileString(diagArt.path!)) as {
            readonly ariaSnapshot?: string
            readonly failedRequests?: ReadonlyArray<string>
          }
          Assert.strictEquals(diagJson.ariaSnapshot, ariaText)
          Assert.equals(diagJson.failedRequests, [
            "POST http://127.0.0.1:3000/api/pay -> 500 Internal Server Error"
          ])

          const passRes = byName.get("passing test with policy=always omits inline TestResult.ariaSnapshot")!
          Assert.strictEquals(passRes.status, "passed")
          Assert.isUndefined(passRes.ariaSnapshot)
          Assert.contains(passRes.artifacts.map((a) => a.name), "pass-aria.txt")

          const rawRes = byName.get("captures ariaSnapshot on raw Page failure")!
          Assert.strictEquals(rawRes.status, "failed")
          Assert.strictEquals(rawRes.ariaSnapshot, ariaText)
          Assert.contains(rawRes.artifacts.map((a) => a.name), "failure-aria.txt")

          const hungRes = byName.get("records ariaSnapshotTimedOut without TeardownFailure")!
          Assert.strictEquals(hungRes.status, "failed")
          const hungDiagArt = hungRes.artifacts.find((a) => a.name === "failure-diagnostics.json")!
          const hungDiag = JSON.parse(yield* fs.readFileString(hungDiagArt.path!)) as {
            readonly screenshotTimedOut?: boolean
            readonly domTimedOut?: boolean
            readonly ariaSnapshotTimedOut?: boolean
          }
          Assert.strictEquals(hungDiag.screenshotTimedOut, true)
          Assert.strictEquals(hungDiag.domTimedOut, true)
          Assert.strictEquals(hungDiag.ariaSnapshotTimedOut, true)
        })
      ).pipe(Effect.provide(NodeServices.layer))
    })),

  Spec.test("resolves live RunnerHooksRef when Play is created in a test-tier fixture and isolates onPlayFailure from TestClock/mock FileSystem", () =>
    Effect.gen(function*() {
      // 1. Play created at test-tier still records steps and detects un-yielded steps via live RunnerHooksRef
      const TestTierPlay = Fixture.test(
        "pilot/test-tier-play",
        Layer.effect(
          Play.Play,
          Effect.flatMap(BrowserPool.BrowserPool, (pool) => Play.open(pool, { url: "http://127.0.0.1:3000/status" }))
        )
      )

      const unawaitedSpec = Spec.suite("test-tier-play-hooks", [
        Spec.test("detects un-yielded step on test-tier Play", () =>
          Effect.gen(function*() {
            const play = yield* Play.Play
            yield* play.expect(Locator.css(".status")).toBeVisible()
            void play.click(Locator.css(".status"))
          }))
      ]).pipe(Spec.provide(TestTierPlay), Spec.provide(SharedMockPool))

      const unawaitedReport = yield* Runner.run(Runner.plan({ specs: [unawaitedSpec] })).pipe(
        Effect.provide(Reporter.silent)
      )
      Assert.strictEquals(unawaitedReport.failed, 1)
      const unawaitedRes = unawaitedReport.results[0]
      Assert.defined(unawaitedRes)
      Assert.hasTag(unawaitedRes.failure, "InvariantViolation")
      Assert.hasTag(unawaitedRes.failure.reasons[0], "UnawaitedOperation")
      Assert.isTrue(unawaitedRes.steps.some((s) => s.kind === "play" && s.status === "passed"))

      // 2. Play failing inside inner Effect.scoped under TestClock + mock FileSystem does not hang or write to mock FS
      let mockFsWrites = 0
      const mockFs = FileSystem.makeNoop({
        makeDirectory: () =>
          Effect.sync(() => {
            mockFsWrites += 1
          }),
        writeFile: () =>
          Effect.sync(() => {
            mockFsWrites += 1
          })
      })
      const MockFsFixture = Fixture.test("pilot/mock-fs", Layer.succeed(FileSystem.FileSystem, mockFs))
      const capturedArtifacts: Array<Reporter.CapturedArtifact> = []

      const scopedFailSpec = Spec.suite("scoped-play-testclock", [
        Spec.test("captures diagnostics via runner context when inner Play.open fails", () =>
          Effect.gen(function*() {
            const pool = yield* BrowserPool.BrowserPool
            return yield* Effect.scoped(
              Effect.gen(function*() {
                const play = yield* Play.open(pool, { url: "http://127.0.0.1:3000/status" })
                return yield* play.run(Effect.fail("boom"), "failing step")
              })
            )
          }))
      ]).pipe(
        Spec.provide(MockFsFixture),
        Spec.provide(SharedMockPool),
        Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock())),
        Spec.artifacts("on-failure")
      )

      const scopedReport = yield* Runner.run(
        Runner.plan({ specs: [scopedFailSpec], artifactsDir: "/tmp/should-not-hit-mock-fs" })
      ).pipe(
        Effect.provideService(
          Reporter.TestReporter,
          Reporter.TestReporter.of({
            onEvent: () => Effect.void,
            onArtifact: (captured) =>
              Effect.sync(() => {
                capturedArtifacts.push(captured)
              })
          })
        )
      )
      Assert.strictEquals(scopedReport.failed, 1)
      Assert.strictEquals(mockFsWrites, 0)
      Assert.isTrue(capturedArtifacts.some((a) => a.artifact.name === "failure-diagnostics.json"))
    }))
])

export default workbenchPilotSpec
