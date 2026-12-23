import { Context, Effect, type Layer, Schema, type Scope } from "effect"
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Case } from "effect/ui/testing"
import { type BrowserPool, Dialog, Intercept, type Page } from "kurogo"
import { type Play, Workbench } from "kurogo/testing"
import { describe, expect, it } from "tstyche"

class RouteDep extends Context.Service<RouteDep, string>()("typetest/WorkbenchRouteDep") {}
class DialogDep extends Context.Service<DialogDep, string>()("typetest/WorkbenchDialogDep") {}
class FailureDep extends Context.Service<FailureDep, number>()("typetest/WorkbenchFailureDep") {}
class ForeignHost extends Context.Service<ForeignHost, { readonly kind: "foreign" }>()("typetest/ForeignHost") {}

const Msg = UiSchema.TaggedEnum({ Clicked: {}, Done: {} })

class SaveCmd extends Command.Service<SaveCmd>()(
  "typetest/SaveCmd",
  { args: {}, success: Msg }
) {}

class FocusCmd extends Command.Service<FocusCmd>()(
  "typetest/FocusCmd",
  { args: {}, success: Msg }
) {}

const HtmlComp = Html.component({
  name: "HtmlComp",
  model: Schema.Boolean,
  message: Msg
}).make({
  init: () => false,
  update: ($, m) =>
    Msg.match(m, {
      Clicked: () => $.run(SaveCmd.make({})),
      Done: () => true
    }),
  view: (h, saved) => h.button.on("click", Msg.Clicked()).children(saved ? "saved" : "save")
})

const HostOnlyComp = Html.component({
  name: "HostOnlyComp",
  model: Schema.Boolean,
  message: Msg
}).make({
  init: () => false,
  update: () => true,
  view: (h) => h.button.children("ok")
})

const GenericComp = Component.define({
  name: "GenericComp",
  model: Schema.Boolean,
  message: Msg
}).make({
  init: () => false,
  update: () => true,
  view: (h) => h.el("button").children("ok")
})

interface ForeignElements extends View.Elements {
  readonly Host: ForeignHost
  readonly Elements: { readonly box: { readonly Props: {}; readonly Events: {} } }
}

declare const foreignCase: Case.Case<
  Component.Members<"Foreign", {}, boolean, never, never, never, ForeignElements, never>,
  never
>

const htmlCases = Case.make(HtmlComp, {
  ready: { layer: SaveCmd.toLayer(() => Effect.succeed(Msg.Done())) },
  missingService: {}
})

const hostCases = Case.make(HostOnlyComp, {
  needsHtmlHost: { layer: FocusCmd.toLayer(() => Effect.map(Html.Host, () => Msg.Done())) }
})

const genericCases = Case.make(GenericComp, {
  ready: {}
})

declare const anyCase: Case.Case<Case.AnyComponent, never>
declare const maybeUrl: string | undefined
declare const page: Page.Page
declare const pool: BrowserPool.BrowserPool
declare const wb: Workbench.Workbench

describe("kurogo/testing Workbench types", () => {
  it("types Workbench handle methods, fromPool, pool-bound layer, and standalone make / open with zero leaked handles in R", () => {
    expect(Workbench.layer("http://127.0.0.1:5173")).type.toBe<
      Layer.Layer<Workbench.Workbench, never, BrowserPool.BrowserPool>
    >()
    expect(Workbench.layer({ url: "http://127.0.0.1:5173", bare: false, waitForReady: false })).type.toBe<
      Layer.Layer<Workbench.Workbench, never, BrowserPool.BrowserPool>
    >()
    expect(Workbench.fromPool(pool, "http://127.0.0.1:5173")).type.toBe<Workbench.Workbench>()
    expect(Workbench.fromPool(pool, { url: "http://127.0.0.1:5173", bare: false, waitForReady: false })).type.toBe<
      Workbench.Workbench
    >()

    const u: unknown = null
    if (Workbench.isWorkbench(u)) {
      expect(u).type.toBe<Workbench.Workbench>()
    }

    // Workbench handle methods require no Workbench, Page, or BrowserPool in R
    expect(wb.url).type.toBe<string>()
    expect(wb.bare).type.toBe<boolean>()
    expect(wb.waitForReady).type.toBe<boolean>()
    expect(wb.caseUrl(htmlCases.ready)).type.toBe<string>()
    expect(wb.caseUrl("HtmlComp/ready", { bare: false })).type.toBe<string>()

    expect(wb.make(page, htmlCases.ready)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.make(page, htmlCases.ready, { failOnPageError: true })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.make(page, htmlCases.ready, { url: undefined })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.make(page, htmlCases.ready, { url: maybeUrl })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.make(page, "HtmlComp/ready", { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()

    expect(wb.open(htmlCases.ready)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.open(htmlCases.ready, { url: maybeUrl })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(
      wb.open(htmlCases.ready, {
        context: { viewport: { width: 1280, height: 720 } }
      })
    ).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>>()

    // Standalone Workbench.make and Workbench.open require url: string and have R = Scope | RRoutes | RDialogs | RFailure
    expect(Workbench.make(page, htmlCases.ready, { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(Workbench.make(page, "HtmlComp/ready", { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(
      Workbench.open(pool, htmlCases.ready, {
        url: "http://127.0.0.1:5173",
        context: { viewport: { width: 1280, height: 720 } }
      })
    ).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>>()

    // Omitting url (or passing undefined / string | undefined) on standalone Workbench.make / Workbench.open raises a type error
    expect(Workbench.make).type.not.toBeCallableWith(page, htmlCases.ready)
    expect(Workbench.make).type.not.toBeCallableWith(page, htmlCases.ready, { failOnPageError: true })
    expect(Workbench.make).type.not.toBeCallableWith(page, htmlCases.ready, { url: undefined })
    expect(Workbench.make).type.not.toBeCallableWith(page, htmlCases.ready, { url: maybeUrl })
    expect(Workbench.open).type.not.toBeCallableWith(pool, htmlCases.ready)
    expect(Workbench.open).type.not.toBeCallableWith(pool, htmlCases.ready, { failOnPageError: true })
    expect(Workbench.open).type.not.toBeCallableWith(pool, htmlCases.ready, { url: undefined })
    expect(Workbench.open).type.not.toBeCallableWith(pool, htmlCases.ready, { url: maybeUrl })
    expect(wb.open).type.not.toBeCallableWith(pool, htmlCases.ready)
  })

  it("propagates setup option requirements (RRoutes | RDialogs | RFailure) without leaking handles", () => {
    const route = Intercept.route(
      "**/api/save",
      () => Effect.map(RouteDep, (token) => Intercept.fulfill({ body: token }))
    )
    const dialogHandler: Dialog.Handler<DialogDep> = () => Effect.map(DialogDep, (text) => Dialog.accept(text))

    expect(
      Workbench.open(pool, htmlCases.ready, {
        url: "http://127.0.0.1:5173",
        routes: route,
        dialogs: dialogHandler,
        onFailure: (ctx) => Effect.all([ctx.page.title, FailureDep], { discard: true })
      })
    ).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | RouteDep | DialogDep | FailureDep>
    >()

    expect(
      Workbench.make(page, htmlCases.ready, {
        url: "http://127.0.0.1:5173",
        routes: route,
        dialogs: dialogHandler,
        onFailure: () => Effect.asVoid(FailureDep)
      })
    ).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | RouteDep | DialogDep | FailureDep>
    >()

    expect(
      wb.open(htmlCases.ready, {
        routes: route,
        dialogs: dialogHandler,
        onFailure: (ctx) => Effect.all([ctx.page.title, FailureDep], { discard: true })
      })
    ).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | RouteDep | DialogDep | FailureDep>
    >()

    expect(
      wb.make(page, htmlCases.ready, {
        routes: route,
        dialogs: dialogHandler,
        onFailure: () => Effect.asVoid(FailureDep)
      })
    ).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | RouteDep | DialogDep | FailureDep>
    >()
  })

  it("accepts Html.Host, generic, and erased Case inputs and rejects unprovided services or foreign hosts", () => {
    expect(Workbench.url(htmlCases.ready, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url(hostCases.needsHtmlHost, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url(genericCases.ready, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url(anyCase, "http://127.0.0.1:5173")).type.toBe<string>()
    expect(Workbench.url("HtmlComp/ready", "http://127.0.0.1:5173")).type.toBe<string>()

    expect(Workbench.open(pool, hostCases.needsHtmlHost, { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(Workbench.open(pool, genericCases.ready, { url: "http://127.0.0.1:5173" })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.open(hostCases.needsHtmlHost)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(wb.make(page, genericCases.ready)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()

    expect(Workbench.url).type.not.toBeCallableWith(htmlCases.missingService, "http://127.0.0.1:5173")
    expect(Workbench.open).type.not.toBeCallableWith(pool, htmlCases.missingService, { url: "http://127.0.0.1:5173" })
    expect(Workbench.make).type.not.toBeCallableWith(page, htmlCases.missingService, { url: "http://127.0.0.1:5173" })
    expect(wb.open).type.not.toBeCallableWith(htmlCases.missingService)
    expect(wb.make).type.not.toBeCallableWith(page, htmlCases.missingService)

    expect(Workbench.url).type.not.toBeCallableWith(foreignCase, "http://127.0.0.1:5173")
    expect(Workbench.open).type.not.toBeCallableWith(pool, foreignCase, { url: "http://127.0.0.1:5173" })
    expect(Workbench.make).type.not.toBeCallableWith(page, foreignCase, { url: "http://127.0.0.1:5173" })
    expect(wb.open).type.not.toBeCallableWith(foreignCase)
    expect(wb.make).type.not.toBeCallableWith(page, foreignCase)
  })

  it("rejects raw html option on Workbench.open, Workbench.make, wb.open, and wb.make", () => {
    expect(Workbench.open).type.not.toBeCallableWith(pool, htmlCases.ready, {
      url: "http://127.0.0.1:5173",
      html: "<div/>"
    })
    expect(Workbench.make).type.not.toBeCallableWith(page, htmlCases.ready, {
      url: "http://127.0.0.1:5173",
      html: "<div/>"
    })
    expect(wb.open).type.not.toBeCallableWith(htmlCases.ready, { html: "<div/>" })
    expect(wb.make).type.not.toBeCallableWith(page, htmlCases.ready, { html: "<div/>" })
  })
})
