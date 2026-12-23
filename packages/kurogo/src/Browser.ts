/**
 * High-level, backend-agnostic browser service, configuration layer
 * transformers, timeout controls, and multi-persona session management.
 *
 * `Browser` defines the protocol-independent browser controller service so the
 * same automation code works across Chromium, Firefox, remote endpoints, or
 * in-memory test transports.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import type * as BrowserContext from "./BrowserContext.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalErrors from "./internal/errors.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Browser} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.BrowserTypeId

/**
 * Runtime type identifier for {@link Sessions} registries.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const SessionsTypeId = InternalServices.SessionsTypeId

/**
 * Optional ambient timeout applied to auto-waiting browser operations
 * (`waitFor`, `click`, `goto`, `expectEvent`, `withPopup`, etc.).
 *
 * **Details**
 *
 * Defaults to `undefined` so operations inherit any browser-level
 * `defaultTimeout`, or wait until completion or interruption when none is
 * configured. Providing `Duration.infinity` (for example via
 * {@link withDefaultTimeout} with `"Infinity"`) disables any browser-level
 * `defaultTimeout` for the wrapped effect.
 *
 * @see {@link withDefaultTimeout}
 *
 * @stability experimental
 * @category references
 * @since 0.1.0
 */
export const DefaultTimeout: Context.Reference<Duration.Duration | undefined> = InternalErrors.DefaultTimeout

/**
 * Overrides the ambient {@link DefaultTimeout} for auto-waiting browser
 * operations within `effect`.
 *
 * **Details**
 *
 * Accepts any `Duration.Input` (such as `"5 seconds"` or `Duration.millis(500)`).
 * Pass `"Infinity"` or `Duration.infinity` to disable a browser-level
 * `defaultTimeout` for the wrapped effect.
 *
 * **Example** (Applying a default timeout to a navigation workflow)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Browser, Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.goto("https://example.com")
 *   yield* page.click(Locator.role("link", { name: "More information" }))
 * }).pipe(Browser.withDefaultTimeout("10 seconds"))
 * ```
 *
 * @see {@link DefaultTimeout}
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withDefaultTimeout: {
  (duration: Duration.Input): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(effect: Effect.Effect<A, E, R>, duration: Duration.Input): Effect.Effect<A, E, R>
} = Function.dual(
  2,
  <A, E, R>(effect: Effect.Effect<A, E, R>, duration: Duration.Input): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, DefaultTimeout, Duration.fromInputUnsafe(duration))
)

/**
 * Browser version metadata reported by the active browser backend.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserVersion {
  readonly product: string
  readonly protocolVersion?: string | undefined
  readonly revision?: string | undefined
  readonly userAgent?: string | undefined
  readonly jsVersion?: string | undefined
}

/**
 * Keyed registry of isolated multi-persona browser sessions created via
 * {@link Browser.makeSessions}. Each persona gets its own incognito
 * {@link BrowserContext.BrowserContext} and primary {@link Page.Page}, kept
 * alive until invalidated or the owning `Scope` closes.
 *
 * **Example** (Interleaving two isolated user personas in one test)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Browser, Locator } from "kurogo"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const browser = yield* Browser.Browser
 *     const sessions = yield* browser.makeSessions({
 *       admin: { baseUrl: "http://localhost:3000" },
 *       viewer: { baseUrl: "http://localhost:3000" }
 *     })
 *
 *     const admin = yield* sessions.page("admin")
 *     const viewer = yield* sessions.page("viewer")
 *
 *     yield* admin.goto("/publish")
 *     yield* admin.click(Locator.role("button", { name: "Publish" }))
 *
 *     yield* viewer.goto("/feed")
 *     yield* viewer.waitFor(Locator.text("Published"))
 *   })
 * )
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Sessions<K extends string = string> extends Inspectable.Inspectable {
  readonly [SessionsTypeId]: typeof SessionsTypeId
  /** Lazily acquires (or returns the cached) isolated {@link BrowserContext.BrowserContext} for `name`. */
  readonly context: (name: K) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError>
  /** Lazily acquires (or returns the cached) primary {@link Page.Page} for `name`. */
  readonly page: (name: K) => Effect.Effect<Page.Page, BrowserError.BrowserError>
  /** Disposes the cached context and page for `name` so the next access creates a fresh session. */
  readonly invalidate: (name: K) => Effect.Effect<void>
}

/**
 * Returns whether a value is a {@link Sessions} registry.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isSessions = (u: unknown): u is Sessions<any> => Predicate.hasProperty(u, SessionsTypeId)

/**
 * Combined context and initial navigation options accepted by
 * {@link Browser.newPage} when passing a URL.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NavigatePageOptions extends BrowserContext.ContextOptions {
  readonly waitUntil?: Frame.WaitUntil | undefined
  readonly referer?: string | undefined
}

/**
 * High-level browser controller managing contexts, pages, sessions, and setup
 * hooks.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Browser extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /** Retrieves version metadata from the browser backend. */
  readonly version: Effect.Effect<BrowserVersion, BrowserError.BrowserError>
  /** The browser's default (non-incognito) {@link BrowserContext.BrowserContext}. */
  readonly defaultContext: BrowserContext.BrowserContext
  /** Lists immutable {@link BrowserContext.ContextInfo} snapshots for all active contexts. */
  readonly contexts: Effect.Effect<ReadonlyArray<BrowserContext.ContextInfo>, BrowserError.BrowserError>
  /** Creates a scoped isolated incognito {@link BrowserContext.BrowserContext}. */
  readonly newContext: (
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>
  /**
   * Creates an isolated incognito context and opens a scoped {@link Page.Page}
   * in it, optionally navigating to `url` after running context and page
   * setups.
   */
  readonly newPage: {
    (
      options?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    (
      url: string,
      options?: NavigatePageOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
  }
  /** Creates a scoped {@link Sessions} registry of isolated incognito personas. */
  readonly makeSessions: {
    <K extends string = string>(
      lookup?: ((name: K) => BrowserContext.ContextOptions | undefined) | undefined
    ): Effect.Effect<Sessions<K>, never, Scope.Scope>
    <const Configs extends Readonly<Record<string, BrowserContext.ContextOptions>>>(
      configs: Configs
    ): Effect.Effect<Sessions<Extract<keyof Configs, string>>, never, Scope.Scope>
  }
  /** Returns a derived {@link Browser} view merging `defaults` into newly created contexts. */
  readonly withDefaultContext: (defaults: BrowserContext.ContextOptions) => Browser
  /** Returns a derived {@link Browser} view running `setup` on every newly created incognito context. */
  readonly withContextSetup: (
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, Scope.Scope>
  ) => Browser
  /** Returns a derived {@link Browser} view running `setup` on every newly opened page. */
  readonly withPageSetup: (
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, Scope.Scope>
  ) => Browser
}

/**
 * Service tag for the active {@link Browser}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Browser: Context.Service<Browser, Browser> = InternalServices.Browser

/**
 * Returns whether a value is a {@link Browser}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowser = (u: unknown): u is Browser => Predicate.hasProperty(u, TypeId)

/**
 * Transforms a `Layer` providing {@link Browser} so every newly created
 * incognito context inherits `defaults` as its default
 * {@link BrowserContext.ContextOptions} (with per-call options taking
 * precedence).
 *
 * **Example** (Setting a default baseUrl and viewport on a browser layer)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { Browser } from "kurogo"
 * import { Chromium } from "kurogo/browsers"
 *
 * const AppBrowser = Chromium.layerLaunch().pipe(
 *   Browser.withDefaultContext({
 *     baseUrl: "http://localhost:3000",
 *     viewport: { width: 1280, height: 800 },
 *     colorScheme: "dark"
 *   }),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withContextSetup} for running scoped setup on every created context
 * @see {@link withPageSetup} for running scoped setup on every opened page
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withDefaultContext: {
  (
    defaults: BrowserContext.ContextOptions
  ): <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>
  ) => Layer.Layer<ROut | Browser, E, RIn | Exclude<Browser, ROut>>
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | Browser, E, RIn | Exclude<Browser, ROut>>
} = Function.dual(
  2,
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | Browser, E, RIn | Exclude<Browser, ROut>> =>
    Layer.effect(
      Browser,
      Effect.map(Browser, (browser) => browser.withDefaultContext(defaults))
    ).pipe(Layer.provideMerge(layer))
)

/**
 * Transforms a `Layer` providing {@link Browser} so every newly created
 * incognito context runs the scoped `setup` callback before pages are opened in
 * it.
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withPageSetup} for running scoped setup on every opened page
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withContextSetup: {
  <RSetup = never>(
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>
  ) => Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      Browser,
      layer,
      setup,
      (browser, bound) => browser.withContextSetup(bound)
    )
)

/**
 * Transforms a `Layer` providing {@link Browser} so every newly opened page
 * runs the scoped `setup` callback before being handed to callers.
 *
 * **Example** (Blocking images and auto-accepting dialogs on every page)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import { Browser, Dialog, Intercept } from "kurogo"
 * import { Chromium } from "kurogo/browsers"
 *
 * const AppBrowser = Chromium.layerLaunch().pipe(
 *   Browser.withPageSetup((page) =>
 *     Effect.gen(function*() {
 *       yield* page.addRoute(Intercept.block({ resourceType: "image" }))
 *       yield* page.onDialog(Dialog.autoAccept())
 *     })
 *   ),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withContextSetup} for running scoped setup on every created context
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withPageSetup: {
  <RSetup = never>(
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>
  ) => Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | Browser,
    E,
    RIn | Exclude<Browser, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      Browser,
      layer,
      setup,
      (browser, bound) => browser.withPageSetup(bound)
    )
)
