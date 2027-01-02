import { Context, DateTime, Effect, type Option, Schema, type Scope } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import {
  type Browser,
  type BrowserClock,
  type BrowserContext,
  type BrowserError,
  type BrowserPool,
  type Dialog,
  type Frame,
  Intercept,
  Locator,
  type Page
} from "kurogo"
import { Dialogs, Expect, Network, Play } from "kurogo/testing"
import { describe, expect, it } from "tstyche"
import { ApiToken, CheckDep, ContextualBody, type DecoderDep, DialogDep, OtherService } from "./fixtures.ts"

const OrderBody = Schema.Struct({
  coupon: Schema.String,
  total: Schema.Number
})

class BoardModel extends Schema.Class<BoardModel>("BoardModel")({
  count: Schema.Int
}) {}

declare const page: Page.Page
declare const frame: Frame.Frame
declare const pool: BrowserPool.BrowserPool

describe("kurogo/testing types", () => {
  it("types all Expect assertions (data-first & data-last), guards, variance, Expect.not, Expect.poll, and rejections", () => {
    const btn = Locator.role("button", { name: "Save" })
    type BrowserAssert = Expect.Assertion<BrowserError.BrowserError, never>

    // Data-first and data-last (with & without options) have R = never
    expect(Expect.visible(page, btn)).type.toBe<BrowserAssert>()
    expect(Expect.visible(frame, btn)).type.toBe<BrowserAssert>()
    expect(Expect.visible(page, btn, { timeout: "1 second" })).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.visible(btn))).type.toBe<BrowserAssert>()
    expect(frame.pipe(Expect.visible(btn))).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.visible(btn, { interval: "20 millis" }))).type.toBe<BrowserAssert>()

    expect(Expect.hidden(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.hidden(btn))).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.hidden(btn, { timeout: "1 second" }))).type.toBe<BrowserAssert>()

    expect(Expect.attached(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.attached(btn))).type.toBe<BrowserAssert>()
    expect(Expect.detached(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.detached(btn, { timeout: "500 millis" }))).type.toBe<BrowserAssert>()

    expect(Expect.count(page, btn, 2)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.count(btn, (n) => {
      expect(n).type.toBe<number>()
      return n > 0
    }))).type.toBe<BrowserAssert>()

    expect(Expect.enabled(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.enabled(btn))).type.toBe<BrowserAssert>()
    expect(Expect.disabled(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.disabled(btn))).type.toBe<BrowserAssert>()
    expect(Expect.checked(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.checked(btn))).type.toBe<BrowserAssert>()
    expect(Expect.unchecked(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.unchecked(btn))).type.toBe<BrowserAssert>()
    expect(Expect.focused(page, btn)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.focused(btn))).type.toBe<BrowserAssert>()

    expect(Expect.text(page, btn, "Save")).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.text(btn, /Save/))).type.toBe<BrowserAssert>()
    expect(Expect.containsText(page, btn, "Sav")).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.containsText(btn, /Sav/))).type.toBe<BrowserAssert>()
    expect(Expect.texts(page, btn, ["A", /B/])).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.texts(btn, ["A"]))).type.toBe<BrowserAssert>()

    expect(Expect.value(page, btn, "v")).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.value(btn, /v/))).type.toBe<BrowserAssert>()
    expect(Expect.attribute(page, btn, "aria-disabled", null)).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.attribute(btn, "data-id", /^id-/))).type.toBe<BrowserAssert>()
    expect(Expect.className(page, btn, "active")).type.toBe<BrowserAssert>()
    expect(page.pipe(Expect.className(btn, /active/))).type.toBe<BrowserAssert>()

    expect(Expect.url(page, "https://app.test")).type.toBe<BrowserAssert>()
    expect(Expect.url(frame, /\/orders/)).type.toBe<BrowserAssert>()
    expect(
      Expect.url(page, (u) => {
        expect(u).type.toBe<URL>()
        return u.pathname === "/orders"
      })
    ).type.toBe<BrowserAssert>()
    expect(Expect.title(page, "Shop")).type.toBe<BrowserAssert>()
    expect(Expect.title(frame, "Shop")).type.toBe<BrowserAssert>()

    // Expect.not (data-first & data-last) preserves E and R
    expect(Expect.not(Expect.visible(page, btn))).type.toBe<BrowserAssert>()
    expect(Expect.visible(page, btn).pipe(Expect.not())).type.toBe<BrowserAssert>()
    expect(Expect.visible(page, btn).pipe(Expect.not({ timeout: "2 seconds" }))).type.toBe<BrowserAssert>()

    // Expect.poll (data-first & data-last) preserves E and R
    const customQuery: Effect.Effect<number, "custom-err", ApiToken> = Effect.succeed(1)
    expect(Expect.poll(customQuery, (n) => {
      expect(n).type.toBe<number>()
      return n > 0
    })).type.toBe<Expect.Assertion<"custom-err", ApiToken>>()
    expect(
      customQuery.pipe(Expect.poll((n) => n === 1, { label: "check" }))
    ).type.toBe<Expect.Assertion<"custom-err", ApiToken>>()

    // Covariance & assignability to Effect
    expect<Expect.Assertion<never, never>>().type.toBeAssignableTo<
      Expect.Assertion<BrowserError.BrowserError, ApiToken>
    >()
    expect<BrowserAssert>().type.toBeAssignableTo<
      Effect.Effect<void, Expect.AssertionError | BrowserError.BrowserError>
    >()

    // Type guards narrow unknown
    const unknownVal: unknown = null
    if (Expect.isAssertion(unknownVal)) {
      expect(unknownVal).type.toBe<Expect.Assertion<unknown, unknown>>()
    }
    if (Expect.isAssertionError(unknownVal)) {
      expect(unknownVal).type.toBe<Expect.AssertionError>()
    }

    // Rejections
    expect(Expect.not).type.not.toBeCallableWith(page.click(btn))
    expect(Expect.visible).type.not.toBeCallableWith(page, "button")
    expect(Expect.count).type.not.toBeCallableWith(page, btn, "not-a-number")
    expect(Expect.attribute).type.not.toBeCallableWith(page, btn, "data-x", 123)
  })

  it("types Network.RequestDef variance/utility types and PlayNetwork methods", () => {
    const RawReq = Network.define("RawReq", { method: "GET", url: "**/api/items" })
    const TypedReq = Network.define("TypedReq", {
      method: "POST",
      url: "**/api/orders",
      body: OrderBody
    })
    const CtxReq = Network.define("CtxReq", {
      method: "POST",
      url: "**/api/ctx",
      body: ContextualBody
    })

    expect(RawReq).type.toBe<Network.RequestDef<Option.Option<string>, never>>()
    expect(TypedReq).type.toBe<Network.RequestDef<typeof OrderBody.Type, never>>()
    expect(CtxReq).type.toBe<Network.RequestDef<typeof ContextualBody.Type, DecoderDep>>()

    // RequestDef utility types, covariance, Pipeable, Inspectable, guard
    expect<Network.RequestDef.Body<typeof TypedReq>>().type.toBe<{ readonly coupon: string; readonly total: number }>()
    expect<Network.RequestDef.Context<typeof CtxReq>>().type.toBe<DecoderDep>()
    expect<Network.RequestDef<never, never>>().type.toBeAssignableTo<Network.RequestDef<unknown, ApiToken>>()
    expect<typeof RawReq>().type.toHaveProperty("pipe")
    expect<typeof RawReq>().type.toHaveProperty("toJSON")

    const u: unknown = null
    if (Network.isRequestDef(u)) {
      expect(u).type.toBe<Network.RequestDef<any, any, any, any>>()
    }

    const checkPlayNetwork = (play: Play.Play) => {
      // hold variadic & rejects 0 args
      expect(play.network.hold(RawReq, TypedReq)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.hold).type.not.toBeCallableWith()

      // pending inspection
      expect(play.network.pending).type.toBe<ReadonlyArray<Play.PendingRequest>>()

      // mock propagates route R
      expect(
        play.network.mock(Intercept.route("**/me", () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t }))))
      ).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()

      // expect: raw vs schema, sync vs effectful check, returns HeldRequest<Body> and propagates RDef
      expect(
        play.network.expect(RawReq, (req) => {
          expect(req.body).type.toBe<Option.Option<string>>()
        })
      ).type.toBe<Effect.Effect<Network.HeldRequest<Option.Option<string>>, Play.PlayError>>()

      expect(
        play.network.expect(CtxReq, (req) => {
          expect(req.body).type.toBe<{ readonly code: string }>()
          return Effect.flatMap(CheckDep, (ok) => ok ? Effect.void : Effect.fail("check-err" as const))
        })
      ).type.toBe<
        Effect.Effect<Network.HeldRequest<{ readonly code: string }>, Play.PlayError, DecoderDep | CheckDep>
      >()

      // expectExact: single with options returns HeldRequest<Body>, array multiset returns void (no RDef)
      expect(play.network.expectExact(CtxReq, { timeout: "1 second" })).type.toBe<
        Effect.Effect<Network.HeldRequest<{ readonly code: string }>, Play.PlayError, DecoderDep>
      >()
      expect(play.network.expectExact([RawReq, CtxReq], { timeout: "1 second" })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.expectExact).type.not.toBeCallableWith([RawReq], () => {})

      // Static resolve and fulfillJson DROP RDef
      expect(play.network.resolve(CtxReq, Intercept.jsonUnsafe({ ok: true }))).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.fulfillJson(CtxReq, { ok: true })).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.network.resolve(CtxReq, Intercept.abort("timed-out"))).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.network.resolve(CtxReq, Intercept.proceed())).type.toBe<Effect.Effect<void, Play.PlayError>>()

      // Callback resolve propagates RDef | RAction
      expect(
        play.network.resolve(CtxReq, (req) => {
          expect(req.body.code).type.toBe<string>()
          return Effect.flatMap(ApiToken, (t) => Intercept.json({ t, code: req.body.code }))
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep | ApiToken>>()

      expect(play.network.expectNone()).type.toBe<Effect.Effect<void, Play.PlayError>>()
    }
    void checkPlayNetwork
  })

  it("types Play.make, Play.open, guards, fluent assertions, actions, clock, and scoped sub-cursors", () => {
    const btn = Locator.css("button")
    const dt = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

    const u: unknown = null
    if (Play.isPlay(u)) {
      expect(u).type.toBe<Play.Play>()
    }
    if (Play.isPlayError(u)) {
      expect(u).type.toBe<Play.PlayError>()
    }

    // Play.make(page, opts?) has R = Scope | RRoutes | RDialogs | RFailure (NO Page.Page)
    expect(Play.make(page)).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>>()
    expect(Play.make(page, { url: "/app", waitUntil: "load", referer: "https://ref.test", clock: true })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(Play.make(page, { html: "<p>hi</p>", waitUntil: "domcontentloaded", clock: dt })).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
    >()
    expect(
      Play.make(page, {
        url: "/app",
        routes: Intercept.route("**/me", () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t }))),
        dialogs: () => Effect.map(DialogDep, (ans) => Dialogs.accept(ans)),
        onFailure: (ctx) => Effect.all([ctx.page.title, ctx.frame.count(btn), OtherService], { discard: true })
      })
    ).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | ApiToken | DialogDep | OtherService>>()

    // Play.open(pool, opts?) has R = Scope | RRoutes | RDialogs | RFailure (NO BrowserPool)
    expect(Play.open(pool)).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>>()
    expect(
      Play.open(pool, {
        context: { viewport: { width: 1280, height: 720 } },
        url: "/app",
        clock: { time: 0, mode: "fixed" },
        routes: Intercept.route("**/me", () => Effect.map(ApiToken, (t) => Intercept.jsonUnsafe({ t }))),
        dialogs: () => Effect.map(DialogDep, (ans) => Dialogs.accept(ans)),
        onFailure: (ctx) => Effect.all([ctx.page.title, ctx.frame.count(btn), OtherService], { discard: true })
      })
    ).type.toBe<Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | ApiToken | DialogDep | OtherService>>()

    // Optional PlayOptions<CustomR> | undefined is accepted by make, open, and given
    const maybeOpts = undefined as Play.PlayOptions<ApiToken> | undefined
    expect(Play.make(page, maybeOpts)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | ApiToken>
    >()
    expect(Play.open(pool, maybeOpts)).type.toBe<
      Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | ApiToken>
    >()

    // Rejects omitting handle and navigation option mutual exclusions
    expect(Play.make).type.not.toBeCallableWith()
    expect(Play.make).type.not.toBeCallableWith({ url: "/app" })
    expect(Play.open).type.not.toBeCallableWith()
    expect(Play.open).type.not.toBeCallableWith({ url: "/app" })
    expect(Play.make).type.not.toBeCallableWith(page, { referer: "https://ref.test" })
    expect(Play.make).type.not.toBeCallableWith(page, { waitUntil: "load" })
    expect(Play.make).type.not.toBeCallableWith(page, { html: "<p>hi</p>", referer: "https://ref.test" })
    expect(Play.make).type.not.toBeCallableWith(page, { url: "/app", html: "<p>hi</p>" })
    expect(Play.make).type.not.toBeCallableWith(page, { url: "/app", clock: { mode: "bad" } })
    expect(Play.make).type.not.toBeCallableWith(page, { context: { viewport: { width: 800, height: 600 } } })

    // Expect.poll + page.evaluate (standalone)
    expect(
      page.evaluate(BoardModel, () => ({ count: 1 })).pipe(
        Expect.poll((b) => {
          expect(b).type.toBe<BoardModel>()
        })
      )
    ).type.toBe<Expect.Assertion<BrowserError.BrowserError | Schema.SchemaError>>()

    expect(
      page.evaluate(ContextualBody, (prefix: string) => ({ code: prefix }), "X").pipe(
        Expect.poll((b) => {
          expect(b.code).type.toBe<string>()
        })
      )
    ).type.toBe<Expect.Assertion<BrowserError.BrowserError | Schema.SchemaError, DecoderDep>>()

    const checkCursor = (play: Play.Play, sessions: Browser.Sessions<"admin" | "guest">) => {
      // Pipeable cursor exposing page and frame handles
      expect(play).type.toHaveProperty("pipe")
      expect(play.page).type.toBe<Page.Page>()
      expect(play.frame).type.toBe<Frame.Frame>()

      // String shorthand on click (only click accepts string; others require Locator)
      expect(play.click("Save")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.click(btn)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.fill).type.not.toBeCallableWith("input", "text")

      // Escape hatch play.run preserves A and R faithfully
      const customStep: Effect.Effect<string, "custom", ApiToken> = Effect.succeed("ok")
      expect(play.run(customStep, "custom")).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()

      // Fluent assertions
      expect(play.expect(btn).toBeVisible()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).not.toBeVisible()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).toHaveAttribute("disabled")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).toHaveAttribute("disabled", false)).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect(btn).toHaveAttributes({ "data-state": "open", disabled: false })).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(play.expect.url("/orders")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.not.title("Bad")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.noPageErrors()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.noConsoleErrors()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.expect.all).type.not.toBeCallableWith(play.page.title)
      expect(play.reload({ ignoreCache: true, waitUntil: "load" })).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.given(maybeOpts)).type.toBe<Effect.Effect<void, Play.PlayError, ApiToken>>()
      expect(play.withClock((clocked) => clocked.clock.adjust("1 second"))).type.toBe<
        Effect.Effect<void, Play.PlayError>
      >()
      expect(
        play.expect.poll(
          play.page.evaluate(ContextualBody, (prefix: string) => ({ code: prefix }), "X"),
          (b) => {
            expect(b.code).type.toBe<string>()
          }
        )
      ).type.toBe<Effect.Effect<void, Play.PlayError, DecoderDep>>()

      // FailureContext exposes page & frame handles plus snapshots; onFailure preserves R faithfully
      expect<Play.PlayError["pageUrl"]>().type.toBe<Option.Option<string>>()
      expect<Play.FailureContext["page"]>().type.toBe<Page.Page>()
      expect<Play.FailureContext["frame"]>().type.toBe<Frame.Frame>()
      expect<Play.FailureContext["pageUrl"]>().type.toBe<Play.PlayError["pageUrl"]>()
      expect<Play.FailureContext["pendingRequests"]>().type.toBe<Play.PlayError["pendingRequests"]>()
      expect<Play.FailureContext["pageErrors"]>().type.toBe<Play.PlayError["pageErrors"]>()
      expect<Play.FailureContext["consoleErrors"]>().type.toBe<Play.PlayError["consoleErrors"]>()
      expect(
        play.onFailure((ctx) => {
          expect(ctx).type.toBe<Play.FailureContext>()
          expect(ctx.page).type.toBe<Page.Page>()
          expect(ctx.frame).type.toBe<Frame.Frame>()
          expect(ctx.stepIndex).type.toBe<number>()
          expect(ctx.stepLabel).type.toBe<string>()
          expect(ctx.pageUrl).type.toBe<Option.Option<string>>()
          expect(ctx.transcript).type.toBe<ReadonlyArray<Play.StepRecord>>()
          expect(ctx.pendingRequests).type.toBe<ReadonlyArray<string>>()
          expect(ctx.pageErrors).type.toBe<ReadonlyArray<string>>()
          expect(ctx.consoleErrors).type.toBe<ReadonlyArray<string>>()
          expect(ctx.error).type.toBe<unknown>()
          return Effect.gen(function*() {
            yield* ctx.page.title
            yield* ctx.frame.count(btn)
            yield* ApiToken
          })
        })
      ).type.toBe<Effect.Effect<void, never, ApiToken>>()

      // Clock sub-controller
      expect(play.clock.adjust("5 minutes")).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.clock.pause()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.clock.resume()).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.clock.currentTimeMillis()).type.toBe<Effect.Effect<number, Play.PlayError>>()
      expect(play.clock.state()).type.toBe<Effect.Effect<BrowserClock.ClockState, Play.PlayError>>()
      expect(play.clock.isInstalled()).type.toBe<Effect.Effect<boolean, Play.PlayError>>()

      // Scoped child cursors preserve return value A, error union E | PlayError, and R faithfully
      expect(
        play.withinFrame(Locator.css("iframe"), (nested) =>
          Effect.gen(function*() {
            yield* nested.click(btn)
            return yield* ApiToken
          }))
      ).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()

      expect(
        play.withinFrame(
          [Locator.css("iframe#a"), Locator.css("iframe#b")],
          (nested) => nested.expect(btn).toBeVisible()
        )
      ).type.toBe<Effect.Effect<void, Play.PlayError>>()
      expect(play.withinFrame).type.not.toBeCallableWith([], () => Effect.void)

      expect(
        play.inPopup(Effect.asVoid(OtherService), (popup) =>
          Effect.gen(function*() {
            yield* popup.expect.title("Popup")
            return yield* Effect.flatMap(
              ApiToken,
              (t) => t.length > 0 ? Effect.succeed(42) : Effect.fail("e1" as const)
            )
          }))
      ).type.toBe<Effect.Effect<number, Play.PlayError | "e1", OtherService | ApiToken>>()

      // withTabs exposes TabbedPlay with inTab; base Play does NOT have inTab
      expect(play).type.not.toHaveProperty("inTab")
      expect(
        play.withTabs((tabs) =>
          tabs.inTab("checkout", (tab) =>
            Effect.gen(function*() {
              yield* tab.expect.title("Checkout")
              return yield* ApiToken
            }))
        )
      ).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()

      expect(
        play.withClock(dt, (clocked) =>
          Effect.gen(function*() {
            yield* clocked.clock.adjust("1 second")
            yield* ApiToken
            return yield* clocked.clock.currentTimeMillis()
          }))
      ).type.toBe<Effect.Effect<number, Play.PlayError, ApiToken>>()
      expect(play.withClock).type.not.toBeCallableWith({ mode: "bad" }, () => Effect.void)

      expect(
        play.withTimeout("2 seconds", (timed) =>
          Effect.gen(function*() {
            yield* timed.expect(btn).toBeVisible()
            yield* ApiToken
            return "ok" as const
          }))
      ).type.toBe<Effect.Effect<"ok", Play.PlayError, ApiToken>>()

      expect(
        play.asPersona(sessions, "admin", (admin) =>
          Effect.gen(function*() {
            yield* admin.run(admin.page.context.cookies())
            yield* admin.expect.title("Admin")
            return yield* ApiToken
          }))
      ).type.toBe<Effect.Effect<string, Play.PlayError, ApiToken>>()
      expect(play.asPersona).type.not.toBeCallableWith(sessions, "unknown", () => Effect.void)

      // Dialogs
      expect(
        play.dialogs.expect({
          match: { type: "prompt" },
          action: (d) => {
            expect(d).type.toBe<Dialog.Dialog>()
            return Effect.map(DialogDep, (ans) => Dialogs.accept(ans))
          }
        })
      ).type.toBe<Effect.Effect<void, Play.PlayError, DialogDep>>()

      // Play.request and Play.withHttpClient
      expect(play.request).type.toBe<
        HttpClient.HttpClient.With<HttpClientError.HttpClientError, HttpClient.HttpClient>
      >()
      expect(
        play.withHttpClient(
          Effect.gen(function*() {
            const client = yield* HttpClient.HttpClient
            yield* ApiToken
            return client
          })
        )
      ).type.toBe<Effect.Effect<HttpClient.HttpClient, never, ApiToken | HttpClient.HttpClient>>()

      // Effectful & Context.Service storageState in Play.open, Play.make, and play.given
      class AdminSession
        extends Context.Service<AdminSession, BrowserContext.StorageState>()("typetest/AdminSession")
      {}
      const staticState: BrowserContext.StorageState = { cookies: [], origins: [] }
      expect(Play.open(pool, { storageState: staticState })).type.toBe<
        Effect.Effect<Play.Play, Play.PlayError, Scope.Scope>
      >()
      expect(Play.open(pool, { storageState: AdminSession })).type.toBe<
        Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | AdminSession>
      >()
      expect(Play.make(page, { storageState: Effect.as(ApiToken, staticState) })).type.toBe<
        Effect.Effect<Play.Play, Play.PlayError, Scope.Scope | ApiToken>
      >()
      expect(play.given({ storageState: AdminSession })).type.toBe<
        Effect.Effect<void, Play.PlayError, AdminSession>
      >()
    }
    void checkCursor
  })
})
