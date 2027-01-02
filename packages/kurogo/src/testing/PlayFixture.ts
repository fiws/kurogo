/**
 * Managed browser, `Play`, and `Workbench` fixtures for `kurogo/testing`.
 *
 * Provides `"attempt"`-tier composable {@link PlayPreset}s (deep-merging routes,
 * held `Network.define` gates, cookies, `onFailure` hooks, and `AppServer` base
 * URLs into one isolated page checkout per attempt), `"attempt"`-tier
 * `Workbench` case openers, and `"worker"`-tier browser pool fixtures with
 * automatically derived {@link Fixture.ResourceCapacity} permits.
 *
 * **Example** (Composing a `PlayPreset`, `AppServer`, and `Workbench` fixture)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator } from "kurogo"
 * import { AppServer, Play, PlayFixture, Spec } from "kurogo/testing"
 *
 * const BasePlay = PlayFixture.open({
 *   failOnPageError: true,
 *   viewport: { width: 1280, height: 800 }
 * })
 *
 * const CheckoutPlay = BasePlay.extend({ url: "/checkout" })
 *
 * const App = AppServer.external("app/Server", "http://127.0.0.1:3000")
 * const Wb = PlayFixture.workbenchFromServer(App)
 *
 * export const checkoutSpec = Spec.suite("checkout page", [
 *   Spec.test("renders submit button", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect(Locator.role("button", { name: "Pay" })).toBeVisible()
 *     }))
 * ]).pipe(
 *   Spec.provide(CheckoutPlay),
 *   Spec.provide(App),
 *   Spec.provide(PlayFixture.chromium({ max: 2, maxPagesPerBrowser: 4 }))
 * )
 *
 * export const componentSpec = Spec.suite("saved todo case", [
 *   Spec.test("shows saved label", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect(Locator.role("button")).toHaveText("saved")
 *     }))
 * ]).pipe(
 *   Spec.provide(PlayFixture.workbench("TodoItem/saved", { failOnPageError: true })),
 *   Spec.provide(Wb)
 * )
 * ```
 *
 * @stability experimental
 * @since 0.4.0
 */
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Function from "effect/Function"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Socket from "effect/socket/Socket"
import type { Case } from "effect/ui/testing"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import * as BrowserPool from "../BrowserPool.ts"
import * as Chromium from "../browsers/Chromium.ts"
import * as Firefox from "../browsers/Firefox.ts"
import * as TinyBrowser from "../browsers/TinyBrowser.ts"
import type * as Dialog from "../Dialog.ts"
import type * as Intercept from "../Intercept.ts"
import * as Page from "../Page.ts"
import * as AppServer from "./AppServer.ts"
import * as Fixture from "./Fixture.ts"
import * as Ast from "./internal/ast.ts"
import * as InternalPlayPreset from "./internal/playPreset.ts"
import * as Play from "./Play.ts"
import * as Workbench from "./Workbench.ts"

const DEFAULT_MAX_PAGES_PER_BROWSER = 16

/**
 * Default desktop viewport (`1280×720`) applied by {@link chromium},
 * {@link firefox}, and {@link tinyBrowser} browser pool fixtures when
 * `defaultContext.viewport` is omitted.
 *
 * Override per pool via `defaultContext: { viewport }`, per preset via
 * `PlayFixture.open({ viewport })`, or pass `defaultContext: { viewport: null }`
 * to disable viewport emulation and use the browser's native window size.
 *
 * @stability experimental
 * @category constants
 * @since 0.4.3
 */
export const defaultViewport: Page.Viewport = Object.freeze({ width: 1280, height: 720 })

type ExtractRoutesR<O> = "routes" extends keyof O
  ? Exclude<O["routes"], undefined> extends infer U
    ? U extends ReadonlyArray<infer Elem> ? Elem extends Intercept.Route<infer R> ? R : never
    : U extends Intercept.Route<infer R> ? R
    : never
  : never
  : never

type ExtractDialogsR<O> = "dialogs" extends keyof O
  ? Extract<O["dialogs"], Dialog.Handler<unknown>> extends infer U ? U extends Dialog.Handler<infer R> ? R
    : never
  : never
  : never

type ExtractFailureR<O> = "onFailure" extends keyof O
  ? Exclude<O["onFailure"], undefined> extends infer U
    ? U extends (context: Play.FailureContext) => Effect.Effect<void, unknown, infer R> ? R
    : never
  : never
  : never

type ExtractStorageR<O> = "storageState" extends keyof O
  ? Exclude<O["storageState"], undefined> extends infer U
    ? U extends Effect.Effect<BrowserContext.StorageState, unknown, infer R> ? R
    : never
  : never
  : never

type PlayOptionsR<O> = O extends unknown
  ? ExtractRoutesR<O> | ExtractDialogsR<O> | ExtractFailureR<O> | ExtractStorageR<O>
  : never

/**
 * Runtime type identifier for {@link PlayPreset} fixtures.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.4.0
 */
export const PlayPresetTypeId = Ast.PlayPresetTypeId

/**
 * Artifact capture policy for diagnostics (screenshots, DOM snapshots,
 * Play transcripts, and server logs).
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type ArtifactPolicy = "off" | "on-failure" | "on-retry" | "always"

/**
 * Composable `"attempt"`-tier fixture providing {@link Play.Play}.
 *
 * Calling {@link PlayPreset.extend} deep-merges `extraHeaders`, `hold`, `record`,
 * `routes`, `cookies`, `initScript`, `onFailure`, and `context` options so derived
 * presets still open a single isolated browser page per attempt.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface PlayPreset<out R = never>
  extends Fixture.Fixture<Play.Play, Play.PlayError, BrowserPool.BrowserPool | R, "attempt", "live">
{
  readonly [PlayPresetTypeId]: typeof PlayPresetTypeId
  /** Deep-merges additional `Play` preconditions into a single page checkout. Service requirements from base options (such as `storageState` or `dialogs`) remain unioned in `R` even when overridden at runtime. */
  readonly extend: <
    const Opts extends Play.PlayOptions<unknown, unknown, unknown, unknown> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    }
  >(options: Opts) => PlayPreset<R | PlayOptionsR<Opts>>
}

/**
 * Returns whether `u` is a {@link PlayPreset}.
 *
 * @stability experimental
 * @category guards
 * @since 0.4.0
 */
export const isPlayPreset = (u: unknown): u is PlayPreset<unknown> => Predicate.hasProperty(u, PlayPresetTypeId)

const makePlayPreset = <R>(config: Ast.PlayPresetConfig, id = "kurogo/testing/PlayPreset"): PlayPreset<R> => {
  const layer = InternalPlayPreset.buildPlayPresetLayer(config)
  const base = Ast.makeTierFixture<Play.Play, Play.PlayError, BrowserPool.BrowserPool | R, "attempt", "live">(
    "attempt",
    id,
    layer,
    { clock: "live" },
    { explicitId: false, playPreset: config }
  )
  return Object.assign(base, {
    [PlayPresetTypeId]: PlayPresetTypeId,
    extend<
      const Opts extends Play.PlayOptions<unknown, unknown, unknown, unknown> & {
        readonly context?: BrowserContext.ContextOptions | undefined
      }
    >(options: Opts): PlayPreset<R | PlayOptionsR<Opts>> {
      const { context, ...playOpts } = options
      const merged = Ast.mergePlayPresetConfig(config, {
        options: playOpts as Play.PlayOptions<unknown, unknown, unknown, unknown>,
        ...(context !== undefined ? { context } : {})
      })
      return makePlayPreset<R | PlayOptionsR<Opts>>(merged, id)
    }
  }) as PlayPreset<R>
}

/**
 * Creates a composable `"attempt"`-tier {@link PlayPreset} providing
 * {@link Play.Play}.
 *
 * If an {@link AppServer.AppServer} is present in context and
 * `context.baseUrl` is not explicitly set, `AppServer.url` is automatically
 * injected as `baseUrl`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const open: {
  (): PlayPreset<never>
  <
    const Opts extends
      | (Play.PlayOptions<unknown, unknown, unknown, unknown> & {
        readonly context?: BrowserContext.ContextOptions | undefined
      })
      | undefined
  >(options: Opts): PlayPreset<PlayOptionsR<Opts>>
} = (
  options?:
    | (Play.PlayOptions<unknown, unknown, unknown, unknown> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    })
    | undefined
): PlayPreset<never> => {
  const { context, ...playOpts } = options ?? {}
  const initialConfig = Ast.mergePlayPresetConfig(
    { options: {}, onFailureHooks: [] },
    {
      options: playOpts as Play.PlayOptions<unknown, unknown, unknown, unknown>,
      ...(context !== undefined ? { context } : {})
    }
  )
  return makePlayPreset(initialConfig)
}

/**
 * Creates an `"attempt"`-tier fixture checking out an isolated raw
 * {@link Page.Page} from {@link BrowserPool.BrowserPool}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const page = (
  options?: BrowserContext.ContextOptions | undefined
): Fixture.Fixture<Page.Page, BrowserError.BrowserError, BrowserPool.BrowserPool, "attempt", "live"> =>
  Ast.makeTierFixture(
    "attempt",
    "kurogo/testing/Page",
    Layer.effect(
      Page.Page,
      Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        const appServer = yield* Effect.serviceOption(AppServer.AppServer)
        const baseUrl = options?.baseUrl ?? (Option.isSome(appServer) ? appServer.value.url : undefined)
        const merged: BrowserContext.ContextOptions | undefined = options !== undefined || baseUrl !== undefined
          ? {
            ...options,
            ...(baseUrl !== undefined ? { baseUrl } : {})
          }
          : undefined
        return yield* pool.newPage(merged)
      })
    ),
    { clock: "live" },
    { explicitId: false }
  )

/**
 * Creates an `"attempt"`-tier fixture mounting an `effect/ui` `Case` via
 * {@link Workbench.Workbench} and providing {@link Play.Play}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const workbench: {
  <C extends Case.AnyComponent = Case.AnyComponent>(
    target: Workbench.CaseInput<C>
  ): Fixture.Fixture<Play.Play, Play.PlayError, Workbench.Workbench, "attempt", "live">
  <
    C extends Case.AnyComponent = Case.AnyComponent,
    const Opts extends
      | (Workbench.CaseOptions<unknown, unknown, unknown, unknown> & {
        readonly context?: BrowserContext.ContextOptions | undefined
      })
      | undefined = undefined
  >(
    target: Workbench.CaseInput<C>,
    options: Opts
  ): Fixture.Fixture<
    Play.Play,
    Play.PlayError,
    Workbench.Workbench | PlayOptionsR<Opts>,
    "attempt",
    "live"
  >
} = <C extends Case.AnyComponent = Case.AnyComponent>(
  target: Workbench.CaseInput<C>,
  options?:
    | (Workbench.CaseOptions<unknown, unknown, unknown, unknown> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    })
    | undefined
): Fixture.Fixture<Play.Play, Play.PlayError, Workbench.Workbench, "attempt", "live"> => {
  const caseName = Predicate.isString(target) ? target : target.name
  return Ast.makeTierFixture(
    "attempt",
    `kurogo/testing/WorkbenchCase/${caseName}`,
    Layer.effect(
      Play.Play,
      Effect.flatMap(
        Workbench.Workbench,
        (wb) => wb.open(target, options as Workbench.CaseOptions<never, never, never, never> | undefined)
      )
    ),
    { clock: "live" },
    { explicitId: false }
  )
}

/**
 * Creates a shared `"worker"`-tier {@link Workbench.Workbench} fixture targeting
 * a static URL (leaving {@link BrowserPool.BrowserPool} open for matrix swapping).
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const workbenchUrl = (
  url: string,
  options?: {
    readonly id?: string | undefined
    readonly bare?: boolean | undefined
    readonly waitForReady?: boolean | undefined
  } | undefined
): Fixture.Fixture<Workbench.Workbench, never, BrowserPool.BrowserPool, "worker", "live"> =>
  Fixture.worker(
    options?.id ?? `kurogo/testing/Workbench(${url})`,
    Workbench.layer({
      url,
      ...(options?.bare !== undefined ? { bare: options.bare } : {}),
      ...(options?.waitForReady !== undefined ? { waitForReady: options.waitForReady } : {})
    }),
    { clock: "live" }
  )

/**
 * Derives a {@link Workbench.Workbench} fixture directly from an
 * {@link AppServer.AppServer} fixture, forwarding its dynamic URL into
 * `Workbench.layer(...)` while keeping {@link BrowserPool.BrowserPool} open for
 * cross-browser `Spec.matrix` branches.
 *
 * `"global"` servers narrow to `"worker"` tier so the derived workbench can
 * safely consume worker-scoped `BrowserPool` fixtures without tier inversion.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const workbenchFromServer = <E, In, T extends "global" | "worker" | "suite">(
  server: Fixture.Fixture<AppServer.AppServer, E, In, T, "any" | "live">,
  options?: {
    readonly id?: string | undefined
    readonly bare?: boolean | undefined
    readonly waitForReady?: boolean | undefined
  } | undefined
): Fixture.Fixture<
  Workbench.Workbench,
  E,
  BrowserPool.BrowserPool | In,
  T extends "global" ? "worker" : T,
  "live"
> => {
  const wbLayer = Layer.unwrap(
    Effect.map(AppServer.AppServer, (appServer) =>
      Workbench.layer({
        url: appServer.url,
        ...(options?.bare !== undefined ? { bare: options.bare } : {}),
        ...(options?.waitForReady !== undefined ? { waitForReady: options.waitForReady } : {})
      }))
  )
  const id = options?.id ?? `kurogo/testing/Workbench(${server.id})`
  const resolvedTier: Fixture.Tier = server.tier === "global" ? "worker" : server.tier
  return Ast.makeFixtureObject<
    Fixture.Fixture<
      Workbench.Workbench,
      E,
      BrowserPool.BrowserPool | In,
      T extends "global" ? "worker" : T,
      "live"
    >
  >({
    id,
    explicitId: true,
    tier: resolvedTier,
    clock: "live",
    capacity: { _tag: "Unbounded" },
    layer: wbLayer,
    upstreams: [{ fixture: Ast.getFixtureInternal(server), merge: false }]
  })
}

const poolCapacity = (options?: BrowserPool.PoolOptions | undefined): Fixture.ResourceCapacity => {
  const min = options?.min ?? 1
  const max = options?.max ?? Math.max(min, 1)
  const maxPages = options?.maxPagesPerBrowser ?? DEFAULT_MAX_PAGES_PER_BROWSER
  return { _tag: "Slots", permits: Math.max(1, max * maxPages) }
}

interface BrowserPoolFixtureOptions {
  readonly id?: string | undefined
  readonly buildTimeout?: Fixture.FixtureOptions["buildTimeout"] | undefined
  readonly teardownTimeout?: Fixture.FixtureOptions["teardownTimeout"] | undefined
}

const withDefaultViewport = <O extends BrowserPool.PoolOptions>(poolOpts: O): O =>
  poolOpts.defaultContext?.viewport !== undefined
    ? poolOpts
    : {
      ...poolOpts,
      defaultContext: {
        ...poolOpts.defaultContext,
        viewport: defaultViewport
      }
    }

const makeBrowserPoolFixture = <In>(
  defaultId: string,
  layer: Layer.Layer<BrowserPool.BrowserPool, never, In>,
  poolOpts: BrowserPool.PoolOptions,
  fixtureOpts: BrowserPoolFixtureOptions
): Fixture.Fixture<BrowserPool.BrowserPool, never, In, "worker", "live"> =>
  Fixture.worker(
    fixtureOpts.id ?? defaultId,
    layer,
    {
      clock: "live",
      capacity: poolCapacity(poolOpts),
      buildTimeout: fixtureOpts.buildTimeout ?? "30 seconds",
      teardownTimeout: fixtureOpts.teardownTimeout ?? "15 seconds"
    }
  )

/**
 * Creates a `"worker"`-tier Chromium {@link BrowserPool.BrowserPool} fixture
 * with automatically derived {@link Fixture.ResourceCapacity} permits.
 *
 * Defaults `defaultContext.viewport` to {@link defaultViewport} (`1280×720`)
 * when omitted so responsive desktop layouts behave consistently across
 * headless Chromium and other browsers. Override via
 * `defaultContext: { viewport }`, per preset via `PlayFixture.open({ viewport })`,
 * or pass `defaultContext: { viewport: null }` to use the browser's native
 * window size.
 *
 * @stability experimental
 * @category browsers
 * @since 0.4.0
 */
export const chromium = (
  options?: (Chromium.LaunchOptions & BrowserPool.PoolOptions & BrowserPoolFixtureOptions) | undefined
): Fixture.Fixture<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem,
  "worker",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...rawPoolOpts } = options ?? {}
  const poolOpts = withDefaultViewport(rawPoolOpts)
  return makeBrowserPoolFixture(
    "kurogo/testing/BrowserPool/Chromium",
    Chromium.layerPool(poolOpts),
    poolOpts,
    { id, buildTimeout, teardownTimeout }
  )
}

/**
 * Creates a `"worker"`-tier Firefox {@link BrowserPool.BrowserPool} fixture
 * with automatically derived {@link Fixture.ResourceCapacity} permits.
 *
 * Defaults `defaultContext.viewport` to {@link defaultViewport} (`1280×720`)
 * when omitted. Override via `defaultContext: { viewport }`, per preset via
 * `PlayFixture.open({ viewport })`, or pass
 * `defaultContext: { viewport: null }` to use the browser's native window size.
 *
 * @stability experimental
 * @category browsers
 * @since 0.4.0
 */
export const firefox = (
  options?: (Firefox.LaunchOptions & BrowserPool.PoolOptions & BrowserPoolFixtureOptions) | undefined
): Fixture.Fixture<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor,
  "worker",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...rawPoolOpts } = options ?? {}
  const poolOpts = withDefaultViewport(rawPoolOpts)
  return makeBrowserPoolFixture(
    "kurogo/testing/BrowserPool/Firefox",
    Firefox.layerPool(poolOpts),
    poolOpts,
    { id, buildTimeout, teardownTimeout }
  )
}

/**
 * Creates a `"worker"`-tier TinyBrowser {@link BrowserPool.BrowserPool} fixture
 * with automatically derived {@link Fixture.ResourceCapacity} permits.
 *
 * Defaults `defaultContext.viewport` to {@link defaultViewport} (`1280×720`)
 * when omitted. Override via `defaultContext: { viewport }`, per preset via
 * `PlayFixture.open({ viewport })`, or pass
 * `defaultContext: { viewport: null }` to use the browser's native window size.
 *
 * @stability experimental
 * @category browsers
 * @since 0.4.0
 */
export const tinyBrowser = (
  options?: (TinyBrowser.LaunchOptions & BrowserPool.PoolOptions & BrowserPoolFixtureOptions) | undefined
): Fixture.Fixture<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor,
  "worker",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...rawPoolOpts } = options ?? {}
  const poolOpts = withDefaultViewport(rawPoolOpts)
  return makeBrowserPoolFixture(
    "kurogo/testing/BrowserPool/TinyBrowser",
    TinyBrowser.layerPool(poolOpts),
    poolOpts,
    { id, buildTimeout, teardownTimeout }
  )
}

/**
 * Attaches an {@link AppServer.AppServer} fixture's URL directly as
 * `defaultContext.baseUrl` on a {@link BrowserPool.BrowserPool} fixture.
 *
 * **Details**
 *
 * `withAppServer` only wires `server.url` into the browser pool's
 * `defaultContext.baseUrl` (so relative URLs work even when calling
 * `pool.newPage("/...")` directly); it does **not** expose
 * {@link AppServer.AppServer} to test bodies or setup layers
 * (`Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`).
 *
 * If your test bodies or layers also `yield* AppServer.AppServer` (for example
 * to make direct HTTP/API requests alongside browser steps), provide the server
 * via `Spec.provide(server)` instead — {@link open} and {@link page} already
 * read `AppServer.AppServer` automatically for `baseUrl` when it is in context.
 * When both `withAppServer(server)` and `Spec.provide(server)` are used
 * together, the runner deduplicates the server by fixture ID and starts it only
 * once.
 *
 * @stability experimental
 * @category combinators
 * @since 0.4.0
 */
export const withAppServer: {
  <E, In, T extends "global" | "worker" | "suite">(
    server: Fixture.Fixture<AppServer.AppServer, E, In, T, "any" | "live">
  ): <EPool, InPool, TPool extends Fixture.Tier>(
    pool:
      & Fixture.Fixture<BrowserPool.BrowserPool, EPool, InPool, TPool, "any" | "live">
      & Fixture.TierOrder<T, TPool>
  ) => Fixture.Fixture<BrowserPool.BrowserPool, E | EPool, In | InPool, TPool, "live">
  <EPool, InPool, TPool extends Fixture.Tier, E, In, T extends "global" | "worker" | "suite">(
    pool:
      & Fixture.Fixture<BrowserPool.BrowserPool, EPool, InPool, TPool, "any" | "live">
      & Fixture.TierOrder<T, TPool>,
    server: Fixture.Fixture<AppServer.AppServer, E, In, T, "any" | "live">
  ): Fixture.Fixture<BrowserPool.BrowserPool, E | EPool, In | InPool, TPool, "live">
} = Function.dual(
  2,
  (
    pool: Fixture.Fixture<BrowserPool.BrowserPool, unknown, unknown, Fixture.Tier, "any" | "live">,
    server: Fixture.Fixture<AppServer.AppServer, unknown, unknown, "global" | "worker" | "suite", "any" | "live">
  ) => {
    const poolInternal = Ast.getFixtureInternal(pool)
    const serverInternal = Ast.getFixtureInternal(server)
    const decoratedLayer = Layer.unwrap(
      Effect.map(
        AppServer.AppServer,
        (appServer) =>
          (poolInternal.layer as unknown as Layer.Layer<BrowserPool.BrowserPool, unknown, unknown>).pipe(
            BrowserPool.withDefaultContext({ baseUrl: appServer.url })
          )
      )
    )
    return Ast.makeFixtureObject({
      ...poolInternal,
      clock: "live",
      id: `${poolInternal.id}@${serverInternal.id}`,
      layer: decoratedLayer,
      globalKind: undefined,
      upstreams: [{ fixture: serverInternal, merge: false }, ...poolInternal.upstreams]
    })
  }
)
