/**
 * Managed browser, `Play`, and `Workbench` harnesses for `kurogo/testing`.
 *
 * Provides `"attempt"`-tier composable {@link PlayPreset}s (deep-merging routes,
 * held `Network.define` gates, cookies, `onFailure` hooks, and `AppServer` base
 * URLs into one isolated page checkout per attempt), `"attempt"`-tier
 * `Workbench` case openers, and `"run"`-tier browser pool harnesses with
 * automatically derived {@link Harness.ResourceCapacity} permits.
 *
 * **Example** (Composing a `PlayPreset`, `AppServer`, and `Workbench` harness)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator } from "kurogo"
 * import { Play, PlayHarness, ServerHarness, Spec } from "kurogo/testing"
 *
 * const BasePlay = PlayHarness.open({
 *   failOnPageError: true,
 *   viewport: { width: 1280, height: 800 }
 * })
 *
 * const CheckoutPlay = BasePlay.extend({ url: "/checkout" })
 *
 * const App = ServerHarness.external("app/Server", "http://127.0.0.1:3000")
 * const Wb = PlayHarness.workbenchFromServer(App)
 *
 * export const checkoutSpec = Spec.given("checkout page", CheckoutPlay, [
 *   Spec.test("renders submit button", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect(Locator.role("button", { name: "Pay" })).toBeVisible()
 *     }))
 * ]).pipe(
 *   Spec.provide(App),
 *   Spec.provide(PlayHarness.chromium({ max: 2, maxPagesPerBrowser: 4 }))
 * )
 *
 * export const componentSpec = Spec.given(
 *   "saved todo case",
 *   PlayHarness.workbench("TodoItem/saved", { failOnPageError: true }),
 *   [
 *     Spec.test("shows saved label", () =>
 *       Effect.gen(function*() {
 *         const play = yield* Play.Play
 *         yield* play.expect(Locator.role("button")).toHaveText("saved")
 *       }))
 *   ]
 * ).pipe(Spec.provide(Wb))
 * ```
 *
 * @stability experimental
 * @since 0.1.0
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
import * as Page from "../Page.ts"
import * as Harness from "./Harness.ts"
import * as Ast from "./internal/ast.ts"
import * as InternalPlayPreset from "./internal/playPreset.ts"
import * as Play from "./Play.ts"
import * as ServerHarness from "./ServerHarness.ts"
import * as Workbench from "./Workbench.ts"

const DEFAULT_MAX_PAGES_PER_BROWSER = 16

/**
 * Runtime type identifier for {@link PlayPreset} harnesses.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const PlayPresetTypeId = Ast.PlayPresetTypeId

/**
 * Artifact capture policy for diagnostics (screenshots, DOM snapshots,
 * Play transcripts, and server logs).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ArtifactPolicy = "off" | "on-failure" | "on-retry" | "always"

/**
 * Composable `"attempt"`-tier harness providing {@link Play.Play}.
 *
 * Calling {@link PlayPreset.extend} deep-merges `extraHeaders`, `hold`, `record`,
 * `routes`, `cookies`, `initScript`, `onFailure`, and `context` options so derived
 * presets still open a single isolated browser page per attempt.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PlayPreset<out R = never>
  extends Harness.Harness<Play.Play, Play.PlayError, BrowserPool.BrowserPool | R, "attempt", "live">
{
  readonly [PlayPresetTypeId]: typeof PlayPresetTypeId
  /** Deep-merges additional `Play` preconditions into a single page checkout. */
  readonly extend: <RRoutes = never, RDialogs = never, RFailure = never>(
    options: Play.PlayOptions<RRoutes, RDialogs, RFailure> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    }
  ) => PlayPreset<R | RRoutes | RDialogs | RFailure>
}

/**
 * Returns whether `u` is a {@link PlayPreset}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isPlayPreset = (u: unknown): u is PlayPreset<unknown> => Predicate.hasProperty(u, PlayPresetTypeId)

const makePlayPreset = <R>(config: Ast.PlayPresetConfig, id = "kurogo/testing/PlayPreset"): PlayPreset<R> => {
  const layer = InternalPlayPreset.buildPlayPresetLayer(config)
  const base = Ast.makeTierHarness<Play.Play, Play.PlayError, BrowserPool.BrowserPool | R, "attempt", "live">(
    "attempt",
    id,
    layer,
    { clock: "live" },
    { explicitId: false, playPreset: config }
  )
  return Object.assign(base, {
    [PlayPresetTypeId]: PlayPresetTypeId,
    extend<RRoutes = never, RDialogs = never, RFailure = never>(
      options: Play.PlayOptions<RRoutes, RDialogs, RFailure> & {
        readonly context?: BrowserContext.ContextOptions | undefined
      }
    ): PlayPreset<R | RRoutes | RDialogs | RFailure> {
      const { context, ...playOpts } = options
      const merged = Ast.mergePlayPresetConfig(config, {
        options: playOpts as Play.PlayOptions<unknown, unknown, unknown>,
        ...(context !== undefined ? { context } : {})
      })
      return makePlayPreset<R | RRoutes | RDialogs | RFailure>(merged, id)
    }
  }) as PlayPreset<R>
}

/**
 * Creates a composable `"attempt"`-tier {@link PlayPreset} providing
 * {@link Play.Play}.
 *
 * If an {@link ServerHarness.AppServer} is present in context and
 * `context.baseUrl` is not explicitly set, `AppServer.url` is automatically
 * injected as `baseUrl`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const open = <RRoutes = never, RDialogs = never, RFailure = never>(
  options?:
    | (Play.PlayOptions<RRoutes, RDialogs, RFailure> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    })
    | undefined
): PlayPreset<RRoutes | RDialogs | RFailure> => {
  const { context, ...playOpts } = options ?? {}
  const initialConfig = Ast.mergePlayPresetConfig(
    { options: {}, onFailureHooks: [] },
    {
      options: playOpts as Play.PlayOptions<unknown, unknown, unknown>,
      ...(context !== undefined ? { context } : {})
    }
  )
  return makePlayPreset<RRoutes | RDialogs | RFailure>(initialConfig)
}

/**
 * Creates an `"attempt"`-tier harness checking out an isolated raw
 * {@link Page.Page} from {@link BrowserPool.BrowserPool}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const page = (
  options?: BrowserContext.ContextOptions | undefined
): Harness.Harness<Page.Page, BrowserError.BrowserError, BrowserPool.BrowserPool, "attempt", "live"> =>
  Ast.makeTierHarness(
    "attempt",
    "kurogo/testing/Page",
    Layer.effect(
      Page.Page,
      Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        const appServer = yield* Effect.serviceOption(ServerHarness.AppServer)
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
 * Creates an `"attempt"`-tier harness mounting an `effect/ui` `Case` via
 * {@link Workbench.Workbench} and providing {@link Play.Play}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const workbench = <
  C extends Case.AnyComponent = Case.AnyComponent,
  RRoutes = never,
  RDialogs = never,
  RFailure = never
>(
  target: Workbench.CaseInput<C>,
  options?:
    | (Workbench.CaseOptions<RRoutes, RDialogs, RFailure> & {
      readonly context?: BrowserContext.ContextOptions | undefined
    })
    | undefined
): Harness.Harness<
  Play.Play,
  Play.PlayError,
  Workbench.Workbench | RRoutes | RDialogs | RFailure,
  "attempt",
  "live"
> => {
  const caseName = Predicate.isString(target) ? target : target.name
  return Ast.makeTierHarness(
    "attempt",
    `kurogo/testing/WorkbenchCase/${caseName}`,
    Layer.effect(
      Play.Play,
      Effect.flatMap(Workbench.Workbench, (wb) => wb.open(target, options))
    ),
    { clock: "live" },
    { explicitId: false }
  )
}

/**
 * Creates a shared `"run"`-tier {@link Workbench.Workbench} harness targeting
 * a static URL (leaving {@link BrowserPool.BrowserPool} open for matrix swapping).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const workbenchUrl = (
  url: string,
  options?: {
    readonly id?: string | undefined
    readonly bare?: boolean | undefined
    readonly waitForReady?: boolean | undefined
  } | undefined
): Harness.Harness<Workbench.Workbench, never, BrowserPool.BrowserPool, "run", "live"> =>
  Harness.run(
    options?.id ?? `kurogo/testing/Workbench(${url})`,
    Workbench.layer({
      url,
      ...(options?.bare !== undefined ? { bare: options.bare } : {}),
      ...(options?.waitForReady !== undefined ? { waitForReady: options.waitForReady } : {})
    }),
    { clock: "live" }
  )

/**
 * Derives a {@link Workbench.Workbench} harness directly from an
 * {@link ServerHarness.AppServer} harness, forwarding its dynamic URL into
 * `Workbench.layer(...)` while keeping {@link BrowserPool.BrowserPool} open for
 * cross-browser `Spec.matrix` branches.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const workbenchFromServer = <E, In, T extends "run" | "suite">(
  server: Harness.Harness<ServerHarness.AppServer, E, In, T, "any" | "live">,
  options?: {
    readonly id?: string | undefined
    readonly bare?: boolean | undefined
    readonly waitForReady?: boolean | undefined
  } | undefined
): Harness.Harness<Workbench.Workbench, E, BrowserPool.BrowserPool | In, T, "live"> => {
  const wbLayer = Layer.unwrap(
    Effect.map(ServerHarness.AppServer, (appServer) =>
      Workbench.layer({
        url: appServer.url,
        ...(options?.bare !== undefined ? { bare: options.bare } : {}),
        ...(options?.waitForReady !== undefined ? { waitForReady: options.waitForReady } : {})
      }))
  )
  const id = options?.id ?? `kurogo/testing/Workbench(${server.id})`
  return Ast.makeHarnessObject<Harness.Harness<Workbench.Workbench, E, BrowserPool.BrowserPool | In, T, "live">>({
    id,
    explicitId: true,
    tier: server.tier,
    clock: "live",
    capacity: { _tag: "Unbounded" },
    layer: wbLayer,
    upstreams: [{ harness: Ast.getHarnessInternal(server), merge: false }]
  })
}

const poolCapacity = (options?: BrowserPool.PoolOptions | undefined): Harness.ResourceCapacity => {
  const min = options?.min ?? 1
  const max = options?.max ?? Math.max(min, 1)
  const maxPages = options?.maxPagesPerBrowser ?? DEFAULT_MAX_PAGES_PER_BROWSER
  return { _tag: "Slots", permits: Math.max(1, max * maxPages) }
}

interface BrowserPoolHarnessOptions {
  readonly id?: string | undefined
  readonly buildTimeout?: Harness.HarnessOptions["buildTimeout"] | undefined
  readonly teardownTimeout?: Harness.HarnessOptions["teardownTimeout"] | undefined
}

const makeBrowserPoolHarness = <In>(
  defaultId: string,
  layer: Layer.Layer<BrowserPool.BrowserPool, never, In>,
  poolOpts: BrowserPool.PoolOptions,
  harnessOpts: BrowserPoolHarnessOptions
): Harness.Harness<BrowserPool.BrowserPool, never, In, "run", "live"> =>
  Harness.run(
    harnessOpts.id ?? defaultId,
    layer,
    {
      clock: "live",
      capacity: poolCapacity(poolOpts),
      buildTimeout: harnessOpts.buildTimeout ?? "30 seconds",
      teardownTimeout: harnessOpts.teardownTimeout ?? "15 seconds"
    }
  )

/**
 * Creates a `"run"`-tier Chromium {@link BrowserPool.BrowserPool} harness with
 * automatically derived {@link Harness.ResourceCapacity} permits.
 *
 * @stability experimental
 * @category browsers
 * @since 0.1.0
 */
export const chromium = (
  options?: (Chromium.LaunchOptions & BrowserPool.PoolOptions & BrowserPoolHarnessOptions) | undefined
): Harness.Harness<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem,
  "run",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...poolOpts } = options ?? {}
  return makeBrowserPoolHarness(
    "kurogo/testing/BrowserPool/Chromium",
    Chromium.layerPool(poolOpts),
    poolOpts,
    { id, buildTimeout, teardownTimeout }
  )
}

/**
 * Creates a `"run"`-tier Firefox {@link BrowserPool.BrowserPool} harness with
 * automatically derived {@link Harness.ResourceCapacity} permits.
 *
 * @stability experimental
 * @category browsers
 * @since 0.1.0
 */
export const firefox = (
  options?: (Firefox.LaunchOptions & BrowserPool.PoolOptions & BrowserPoolHarnessOptions) | undefined
): Harness.Harness<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor,
  "run",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...poolOpts } = options ?? {}
  return makeBrowserPoolHarness(
    "kurogo/testing/BrowserPool/Firefox",
    Firefox.layerPool(poolOpts),
    poolOpts,
    { id, buildTimeout, teardownTimeout }
  )
}

/**
 * Creates a `"run"`-tier TinyBrowser {@link BrowserPool.BrowserPool} harness
 * with automatically derived {@link Harness.ResourceCapacity} permits.
 *
 * @stability experimental
 * @category browsers
 * @since 0.1.0
 */
export const tinyBrowser = (
  options?: (TinyBrowser.LaunchOptions & BrowserPool.PoolOptions & BrowserPoolHarnessOptions) | undefined
): Harness.Harness<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor,
  "run",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...poolOpts } = options ?? {}
  return makeBrowserPoolHarness(
    "kurogo/testing/BrowserPool/TinyBrowser",
    TinyBrowser.layerPool(poolOpts),
    poolOpts,
    { id, buildTimeout, teardownTimeout }
  )
}

/**
 * Attaches an {@link ServerHarness.AppServer} harness's URL directly as
 * `defaultContext.baseUrl` on a {@link BrowserPool.BrowserPool} harness.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const withAppServer: {
  <E, In, T extends "run" | "suite">(
    server: Harness.Harness<ServerHarness.AppServer, E, In, T, "any" | "live">
  ): <EPool, InPool, TPool extends Harness.Tier>(
    pool:
      & Harness.Harness<BrowserPool.BrowserPool, EPool, InPool, TPool, "any" | "live">
      & Harness.TierOrder<T, TPool>
  ) => Harness.Harness<BrowserPool.BrowserPool, E | EPool, In | InPool, TPool, "live">
  <EPool, InPool, TPool extends Harness.Tier, E, In, T extends "run" | "suite">(
    pool:
      & Harness.Harness<BrowserPool.BrowserPool, EPool, InPool, TPool, "any" | "live">
      & Harness.TierOrder<T, TPool>,
    server: Harness.Harness<ServerHarness.AppServer, E, In, T, "any" | "live">
  ): Harness.Harness<BrowserPool.BrowserPool, E | EPool, In | InPool, TPool, "live">
} = Function.dual(
  2,
  (
    pool: Harness.Harness<BrowserPool.BrowserPool, unknown, unknown, Harness.Tier, "any" | "live">,
    server: Harness.Harness<ServerHarness.AppServer, unknown, unknown, "run" | "suite", "any" | "live">
  ) => {
    const poolInternal = Ast.getHarnessInternal(pool)
    const serverInternal = Ast.getHarnessInternal(server)
    const decoratedLayer = Layer.unwrap(
      Effect.map(
        ServerHarness.AppServer,
        (appServer) =>
          (poolInternal.layer as unknown as Layer.Layer<BrowserPool.BrowserPool, unknown, unknown>).pipe(
            BrowserPool.withDefaultContext({ baseUrl: appServer.url })
          )
      )
    )
    return Ast.makeHarnessObject({
      ...poolInternal,
      clock: "live",
      id: `${poolInternal.id}@${serverInternal.id}`,
      layer: decoratedLayer,
      upstreams: [{ harness: serverInternal, merge: false }, ...poolInternal.upstreams]
    })
  }
)
