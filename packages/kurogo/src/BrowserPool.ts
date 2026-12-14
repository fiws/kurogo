/**
 * Managed pool of {@link Browser.Browser} instances providing isolated scoped
 * pages and contexts with bounded concurrency.
 *
 * Yield {@link BrowserPool} once (`const pool = yield* BrowserPool.BrowserPool`)
 * and acquire isolated pages via `pool.newPage(...)` / `pool.withPage(...)` or
 * isolated contexts via `pool.newContext(...)` / `pool.withContext(...)` while
 * browser processes, incognito contexts, setup hooks, and tab concurrency are
 * managed automatically.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import type * as Pool from "effect/Pool"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import type * as Browser from "./Browser.ts"
import type * as BrowserContext from "./BrowserContext.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalDrivers from "./internal/drivers.ts"
import * as InternalPool from "./internal/pool.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link BrowserPool} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.BrowserPoolTypeId

/**
 * Sizing, lifetime, and default context configuration shared by {@link make},
 * {@link layer}, `Chromium.layerPool`, `Firefox.layerPool`, and
 * `TinyBrowser.layerPool`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PoolOptions {
  /** Minimum number of browser instances kept warm in the pool. Defaults to `1`. */
  readonly min?: number | undefined
  /** Maximum number of browser instances managed by the pool. Defaults to `Math.max(min, 1)`. */
  readonly max?: number | undefined
  /** Maximum number of concurrent page or context checkouts per browser instance. Defaults to `16`. */
  readonly maxPagesPerBrowser?: number | undefined
  /** Duration before excess idle browser instances above `min` are closed, or before browsers are recycled when `timeToLiveStrategy` is `"creation"`. Defaults to `"60 seconds"` when `min < max`. */
  readonly timeToLive?: Duration.Input | undefined
  /** Strategy used for `timeToLive`: `"usage"` expires idle excess browsers; `"creation"` retires browsers by age. Defaults to `"usage"`. */
  readonly timeToLiveStrategy?: "creation" | "usage" | undefined
  /** Pool utilization threshold (`0.1` to `1`) at which new browser instances are acquired. Defaults to `1`. */
  readonly targetUtilization?: number | undefined
  /** Default incognito context options applied to every checkout and shallow-merged with per-call overrides. */
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
}

/**
 * Combined context and initial navigation options accepted by
 * {@link BrowserPool.newPage}, {@link BrowserPool.withPage}, and
 * {@link layerPage} when passing a URL.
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
 * Managed pool of browsers providing scoped isolated pages and contexts with
 * bounded concurrency.
 *
 * **Example** (Scraping multiple URLs concurrently with bounded pool checkouts)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserPool } from "kurogo"
 *
 * const scrapeTitles = (urls: ReadonlyArray<string>) =>
 *   Effect.gen(function*() {
 *     const pool = yield* BrowserPool.BrowserPool
 *     return yield* Effect.forEach(
 *       urls,
 *       (url) => pool.withPage(url, (page) => page.title),
 *       { concurrency: 4 }
 *     )
 *   })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserPool extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /** Retrieves current pool utilization statistics. */
  readonly stats: Effect.Effect<Pool.Stats>
  /** Borrows a pooled {@link Browser.Browser} slot directly for the current `Scope`. */
  readonly get: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope>
  /** Marks a pooled {@link Browser.Browser} unhealthy so it is closed and replaced instead of reused. */
  readonly invalidate: (browser: Browser.Browser) => Effect.Effect<void>

  /**
   * Acquires an isolated scoped {@link Page.Page} from the pool, optionally
   * navigating to `url` after running context and page setups.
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

  /** Acquires an isolated scoped {@link BrowserContext.BrowserContext} from the pool. */
  readonly newContext: (
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>

  /**
   * Acquires an isolated {@link Page.Page} (optionally navigating to `url`),
   * passes it to `use`, and releases the page, context, and pool slot when
   * `use` exits.
   */
  readonly withPage: {
    <A, E, R>(
      use: (page: Page.Page) => Effect.Effect<A, E, R>,
      options?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<A, E | BrowserError.BrowserError, R>
    <A, E, R>(
      url: string,
      use: (page: Page.Page) => Effect.Effect<A, E, R>,
      options?: NavigatePageOptions | undefined
    ): Effect.Effect<A, E | BrowserError.BrowserError, R>
  }

  /**
   * Acquires an isolated {@link BrowserContext.BrowserContext}, passes it to
   * `use`, and releases the context and pool slot when `use` exits.
   */
  readonly withContext: <A, E, R>(
    use: (context: BrowserContext.BrowserContext) => Effect.Effect<A, E, R>,
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<A, E | BrowserError.BrowserError, R>

  /** Returns a derived {@link BrowserPool} merging `defaults` into every checkout. */
  readonly withDefaultContext: (defaults: BrowserContext.ContextOptions) => BrowserPool
  /** Returns a derived {@link BrowserPool} running `setup` on every checked-out context. */
  readonly withContextSetup: (
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, Scope.Scope>
  ) => BrowserPool
  /** Returns a derived {@link BrowserPool} running `setup` on every checked-out page. */
  readonly withPageSetup: (
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, Scope.Scope>
  ) => BrowserPool
}

/**
 * Service tag for the active {@link BrowserPool}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const BrowserPool: Context.Service<BrowserPool, BrowserPool> = InternalServices.BrowserPool

/**
 * Returns whether a value is a {@link BrowserPool}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserPool = (u: unknown): u is BrowserPool => Predicate.hasProperty(u, TypeId)

/**
 * Creates a scoped {@link BrowserPool} backed by the given browser acquisition
 * effect.
 *
 * **Details**
 *
 * Defaults to `min: 1`, `max: Math.max(min, 1)`, and `maxPagesPerBrowser: 16`.
 * When creating a context or page fails because a pooled browser disconnected,
 * the unhealthy browser is invalidated and acquisition is retried up to
 * `Math.min(max, 8)` times.
 *
 * @see {@link layer} for the `Layer` variant
 * @see {@link fromBrowser} to wrap an already-constructed {@link Browser.Browser}
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const make = <R>(
  options: PoolOptions & {
    readonly acquire: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | R>
  }
): Effect.Effect<BrowserPool, never, Scope.Scope | R> => InternalPool.makeBrowserPool(options)

/**
 * Layer that creates a {@link BrowserPool} backed by the given browser
 * acquisition effect.
 *
 * @see {@link make} for the scoped `Effect` variant
 * @see {@link layerFromBrowser} to build a pool from an existing {@link Browser.Browser} service
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = <R>(
  options: PoolOptions & {
    readonly acquire: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | R>
  }
): Layer.Layer<BrowserPool, never, Exclude<R, Scope.Scope>> => Layer.effect(BrowserPool, make(options))

/**
 * Creates a scoped {@link BrowserPool} over an existing {@link Browser.Browser}
 * instance with bounded concurrent page checkouts.
 *
 * @see {@link layerFromBrowser} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fromBrowser = (
  browser: Browser.Browser,
  options?: {
    readonly maxPages?: number | undefined
    readonly defaultContext?: BrowserContext.ContextOptions | undefined
  }
): Effect.Effect<BrowserPool, never, Scope.Scope> => InternalPool.fromBrowser(browser, options)

/**
 * Layer that provides {@link BrowserPool} over the {@link Browser.Browser}
 * service in context.
 *
 * @see {@link fromBrowser} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerFromBrowser = (options?: {
  readonly maxPages?: number | undefined
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
}): Layer.Layer<BrowserPool, never, Browser.Browser> =>
  Layer.effect(
    BrowserPool,
    Effect.flatMap(InternalServices.Browser, (browser) => fromBrowser(browser, options))
  )

/**
 * Layer that acquires a scoped isolated {@link Page.Page} from the
 * {@link BrowserPool} service, optionally navigating to `url`.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerPage: {
  (
    options?: BrowserContext.ContextOptions | undefined
  ): Layer.Layer<Page.Page, BrowserError.BrowserError, BrowserPool>
  (
    url: string,
    options?: NavigatePageOptions | undefined
  ): Layer.Layer<Page.Page, BrowserError.BrowserError, BrowserPool>
} = ((
  urlOrOptions?: string | BrowserContext.ContextOptions | undefined,
  maybeOptions?: NavigatePageOptions | undefined
) =>
  Layer.effect(
    InternalServices.Page,
    Effect.flatMap(BrowserPool, (pool) =>
      typeof urlOrOptions === "string"
        ? pool.newPage(urlOrOptions, maybeOptions)
        : pool.newPage(urlOrOptions))
  )) as any

/**
 * Layer that acquires a scoped isolated {@link BrowserContext.BrowserContext}
 * from the {@link BrowserPool} service.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerContext = (
  options?: BrowserContext.ContextOptions | undefined
): Layer.Layer<BrowserContext.BrowserContext, BrowserError.BrowserError, BrowserPool> =>
  Layer.effect(
    InternalServices.BrowserContext,
    Effect.flatMap(BrowserPool, (pool) => pool.newContext(options))
  )

/**
 * Transforms a `Layer` providing {@link BrowserPool} so every checkout merges
 * `defaults` into its {@link BrowserContext.ContextOptions} (with per-call
 * options taking precedence).
 *
 * **Example** (Configuring default viewport and baseUrl on a browser pool)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { BrowserPool, Chromium } from "kurogo"
 *
 * const AppPool = Chromium.layerPool({ min: 1, max: 4, maxPagesPerBrowser: 8 }).pipe(
 *   BrowserPool.withDefaultContext({
 *     baseUrl: "http://localhost:3000",
 *     viewport: { width: 1280, height: 800 }
 *   }),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withContextSetup} for running scoped setup on every checked-out context
 * @see {@link withPageSetup} for running scoped setup on every checked-out page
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
  ) => Layer.Layer<ROut | BrowserPool, E, RIn | Exclude<BrowserPool, ROut>>
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | BrowserPool, E, RIn | Exclude<BrowserPool, ROut>>
} = Function.dual(
  2,
  <ROut, E, RIn>(
    layer: Layer.Layer<ROut, E, RIn>,
    defaults: BrowserContext.ContextOptions
  ): Layer.Layer<ROut | BrowserPool, E, RIn | Exclude<BrowserPool, ROut>> =>
    Layer.effect(
      BrowserPool,
      Effect.map(BrowserPool, (pool) => pool.withDefaultContext(defaults))
    ).pipe(Layer.provideMerge(layer))
)

/**
 * Transforms a `Layer` providing {@link BrowserPool} so every checked-out
 * context runs the scoped `setup` callback immediately after creation (before
 * any page is opened or navigated).
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withPageSetup} for running scoped setup on every checked-out page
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
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (context: BrowserContext.BrowserContext) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      BrowserPool,
      layer,
      setup,
      (pool, bound) => pool.withContextSetup(bound)
    )
)

/**
 * Transforms a `Layer` providing {@link BrowserPool} so every checked-out page
 * runs the scoped `setup` callback after the blank page opens and before any
 * optional `goto`.
 *
 * **Example** (Configuring dialog handling on every checked-out page)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { BrowserPool, Chromium, Dialog } from "kurogo"
 *
 * const AppPool = Chromium.layerPool({ min: 1, max: 4 }).pipe(
 *   BrowserPool.withPageSetup((page) => page.onDialog(Dialog.autoDismiss)),
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * @see {@link withDefaultContext} for configuring default context options
 * @see {@link withContextSetup} for running scoped setup on every checked-out context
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
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  >
} = Function.dual(
  2,
  <ROut, E, RIn, RSetup = never>(
    layer: Layer.Layer<ROut, E, RIn>,
    setup: (page: Page.Page) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>
  ): Layer.Layer<
    ROut | BrowserPool,
    E,
    RIn | Exclude<BrowserPool, ROut> | Exclude<RSetup, Scope.Scope | ROut>
  > =>
    InternalDrivers.transformLayerWithSetup(
      BrowserPool,
      layer,
      setup,
      (pool, bound) => pool.withPageSetup(bound)
    )
)
