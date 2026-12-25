import { Effect, Layer, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { BrowserPool, Locator } from "kurogo"
import { Assert, Given, Harness, PlayHarness, Reporter, Runner, Spec } from "kurogo/test"
import { Dialogs, Play, Workbench } from "kurogo/testing"
import {
  makeCdpDialogMock,
  makeCdpNavigationHandler,
  makeMockBrowser,
  okNum,
  okObj,
  okStr,
  probeBody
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
  saved: { props: { id: "t1" }, model: { saved: true }, layer: SaveTodo.toLayer(() => Effect.never) },
  unsaved: { props: { id: "t2" }, model: { saved: false }, layer: SaveTodo.toLayer(() => Effect.never) }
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
              if (cmd.method === "DOM.getDocument") {
                return {
                  result: {
                    root: { nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: "#document", childNodeCount: 1 }
                  }
                }
              }
              if (cmd.method === "DOM.getOuterHTML") {
                return { result: { outerHTML: "<html><body><main>mock</main></body></html>" } }
              }
              if (cmd.method !== "Runtime.callFunctionOn") return undefined
              const decl = String(cmd.params?.functionDeclaration ?? "")
              const body = probeBody(decl)
              const args = (cmd.params?.arguments as Array<{ value?: { selector?: string } }>) ?? []
              const selector = args[0]?.value?.selector
              if (decl.includes("return resolve(document, spec).length;")) {
                if (selector === "#root[data-workbench-ready]") return okNum(1)
                if (selector === ".btn" || selector === ".status") return okNum(1)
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
              if (decl.includes("scrollIntoView") || decl.includes("getBoundingClientRect") || decl.includes("click")) {
                return okObj({ status: "ok", x: 10, y: 10, width: 40, height: 20 })
              }
              return undefined
            }
          })
        ),
        (mock) =>
          BrowserPool.layerFromBrowser().pipe(
            Layer.provide(mock.layer)
          )
      )
    ),
    { clock: "live", capacity: { _tag: "Slots", permits: 4 } }
  )

const navigatedUrls: Array<string> = []
const MockPool = makeMockPoolHarness("pilot/MockBrowserPool", (url) => navigatedUrls.push(url))
const MockWorkbench = PlayHarness.workbenchUrl("http://127.0.0.1:5173", { id: "pilot/MockWorkbench" }).pipe(
  Harness.provide(MockPool)
)

const BasePlay = PlayHarness.open({
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

const StatusPagePlay = BasePlay.extend({
  url: "http://127.0.0.1:3000/status"
})

const LoadedLabel = Given.attempt(
  "LoadedLabel",
  Effect.gen(function*() {
    const play = yield* Play.PlayService
    yield* play.expect(Locator.css(".status")).toBeVisible()
    return "saved" as const
  })
)

export const workbenchPilotSpec = Spec.suite("Play & Workbench pilot on kurogo/test", [
  Spec.given("Workbench TodoItem saved case", PlayHarness.workbench(TodoCases.saved, { failOnPageError: true }), [
    Spec.test("mounts Workbench case into PlayService and asserts visibility", () =>
      Effect.gen(function*() {
        const play = yield* Play.PlayService
        yield* play.expect(Locator.css(".status")).toHaveText("saved")
        yield* Assert.isTrue(navigatedUrls.some((u) => u.includes("/__workbench/TodoItem/saved?bare")))
      }))
  ]).pipe(Spec.provide(MockWorkbench)),

  Spec.given("Deep-merged PlayPreset + yieldable Given branching", StatusPagePlay, [
    Spec.given("after verifying status visible", LoadedLabel, [
      Spec.test("passes play.expect.all without false UnawaitedOperation errors", () =>
        Effect.gen(function*() {
          const play = yield* Play.PlayService
          const expected = yield* LoadedLabel
          yield* play.expect.all(
            play.expect(Locator.css(".status")).toBeVisible(),
            play.expect(Locator.css(".status")).toHaveText(expected)
          )
        })),

      Spec.test("streams Play steps into Spec.step transcript", () =>
        Effect.gen(function*() {
          const play = yield* Play.PlayService
          yield* Spec.step("check status banner", play.expect(Locator.css(".status")).toBeVisible())
        }))
    ])
  ]).pipe(Spec.provide(MockPool)),

  Spec.test("catches forgotten `yield*` on play.expect(...) with UnawaitedOperation and call-site", () =>
    Effect.gen(function*() {
      const inner = Spec.given("unawaited", StatusPagePlay, [
        Spec.test("forgets yield* on play.expect", () =>
          Effect.gen(function*() {
            const play = yield* Play.PlayService
            // Intentionally NOT yielded — PlayRuntime tracks this pending op!
            void play.expect(Locator.css(".status")).toBeVisible()
            yield* Assert.isTrue(true)
          }))
      ]).pipe(Spec.provide(MockPool))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(
        Effect.provide(Reporter.silent)
      )
      yield* Assert.strictEqual(report.failed, 1)
      const failure = report.results[0]?.failure
      yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
      if (failure?._tag === "InvariantViolation") {
        yield* Assert.strictEqual(failure.reasons[0]?._tag, "UnawaitedOperation")
        if (failure.reasons[0]?._tag === "UnawaitedOperation") {
          yield* Assert.gt(failure.reasons[0].operations.length, 0)
        }
      }
    })),

  Spec.test("captures failure screenshot, DOM snapshot, and diagnostics JSON on Play step failure", () =>
    Effect.gen(function*() {
      const inner = Spec.given("failing play", StatusPagePlay, [
        Spec.test("fails visibility probe on missing element", () =>
          Effect.gen(function*() {
            const play = yield* Play.PlayService
            yield* play.expect(Locator.css(".missing")).toBeVisible({ timeout: "50 millis" })
          }))
      ]).pipe(Spec.provide(MockPool), Spec.artifacts("on-failure"))

      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(
        Effect.provide(Reporter.silent)
      )
      yield* Assert.strictEqual(report.failed, 1)
      const res = report.results[0]
      yield* Assert.strictEqual(res?.failure?._tag, "PlayStepFailure")
      const artifactNames = (res?.artifacts ?? []).map((a) => a.name)
      yield* Assert.includes(artifactNames, "failure-screenshot.png")
      yield* Assert.includes(artifactNames, "failure-dom.html")
      yield* Assert.includes(artifactNames, "failure-diagnostics.json")
    })),

  Spec.test("integrates Dialogs.expect inside Given.effect setup", () =>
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

      const withConfirm = Given.effect(
        "expect confirm",
        Effect.flatMap(Play.PlayService, (play) =>
          play.dialogs.expect({ match: { type: "confirm", message: "Proceed?" }, action: Dialogs.accept() }))
      )

      const inner = Spec.given("dialog page", PlayHarness.open(), [
        Spec.given("with confirm handler", withConfirm, [
          Spec.test("registers dialog expectation cleanly", () =>
            Effect.gen(function*() {
              const play = yield* Play.PlayService
              // Triggering via page.evaluate isn't needed on static dialog mock — verify url formatting alongside
              yield* Assert.strictEqual(
                Workbench.url(TodoCases.saved, "http://127.0.0.1:5173"),
                "http://127.0.0.1:5173/__workbench/TodoItem/saved?bare"
              )
              void play
            }))
        ])
      ]).pipe(Spec.provide(dialogMockHarness))

      // Because the confirm dialog was enqueued and never triggered, Play end-check catches it cleanly!
      const report = yield* Runner.run(Runner.plan({ specs: [inner] })).pipe(
        Effect.provide(Reporter.silent)
      )
      yield* Assert.strictEqual(report.failed, 1)
      yield* Assert.strictEqual(report.results[0]?.failure?._tag, "PlayStepFailure")
      yield* Assert.includes(report.results[0]?.failure?.message ?? "", "unconsumed")
    }))
])
