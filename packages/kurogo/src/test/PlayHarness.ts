/**
 * Managed browser, `Play`, and `Workbench` harnesses for `kurogo/test`.
 *
 * Provides `"attempt"`-tier composable {@link PlayPreset}s (deep-merging routes,
 * held `Network.define` gates, cookies, `onFailure` hooks, and `AppServer` base
 * URLs into one isolated page checkout per attempt), `"attempt"`-tier
 * `Workbench` case openers, and `"run"`-tier browser pool harnesses with
 * automatically derived {@link Harness.ResourceCapacity} permits.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Socket from "effect/socket/Socket"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import * as BrowserPool from "../BrowserPool.ts"
import * as Chromium from "../browsers/Chromium.ts"
import * as Firefox from "../browsers/Firefox.ts"
import * as TinyBrowser from "../browsers/TinyBrowser.ts"
import * as Page from "../Page.ts"
import * as Play from "../testing/Play.ts"
import * as Workbench from "../testing/Workbench.ts"
import * as Harness from "./Harness.ts"
import * as Ast from "./internal/ast.ts"
import * as ServerHarness from "./ServerHarness.ts"

/**
 * Runtime type identifier for {@link PlayPreset} harnesses.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const PlayPresetTypeId = Ast.PlayPresetTypeId

/**
 * Artifact capture policy for failure diagnostics (screenshots, DOM snapshots,
 * Play transcripts, and server logs).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ArtifactPolicy = "off" | "on-failure" | "on-retry" | "always"

/**
 * Composable `"attempt"`-tier harness providing {@link Play.PlayService}.
 *
 * Calling {@link extend} deep-merges `hold`, `record`, `routes`, `cookies`,
 * `onFailure`, and `context` options so derived presets still open a single
 * isolated browser page per attempt.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PlayPreset<out R = never>
  extends Harness.Harness<Play.PlayService, Play.PlayError, BrowserPool.BrowserPool | R, "attempt", "live">
{
  readonly [PlayPresetTypeId]: typeof PlayPresetTypeId
  /** Deep-merges additional `Play` preconditions into a single page checkout. */
  readonly extend: <RRoutes = never, RDialogs = never, RFailure = never>(
    options: Play.PlayOptions<RRoutes, RDialogs, RFailure> & {
      readonly context?: BrowserContext.ContextOptions | undefined
      readonly artifacts?: ArtifactPolicy | undefined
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

let nextPresetId = 0

const buildPlayPresetLayer = (
  config: Ast.PlayPresetConfig
): Layer.Layer<Play.PlayService, Play.PlayError, BrowserPool.BrowserPool> =>
  Layer.effect(
    Play.PlayService,
    Effect.gen(function*() {
      const existingPlay = yield* Effect.serviceOption(Play.PlayService)
      const appServer = yield* Effect.serviceOption(ServerHarness.AppServer)

      const combinedOnFailure = config.onFailureHooks.length > 0
        ? (ctx: Play.FailureContext) =>
          Effect.forEach(
            config.onFailureHooks,
            (hook) => hook(ctx),
            { discard: true }
          )
        : undefined

      const playOptions: Play.PlayOptions<unknown, unknown, unknown> = {
        ...config.options,
        ...(combinedOnFailure !== undefined ? { onFailure: combinedOnFailure } : {})
      }

      if (Option.isSome(existingPlay)) {
        yield* existingPlay.value.given(playOptions)
        return existingPlay.value
      }

      const pool = yield* BrowserPool.BrowserPool
      const baseUrl = config.context?.baseUrl ?? (Option.isSome(appServer) ? appServer.value.url : undefined)
      const contextOptions: BrowserContext.ContextOptions | undefined =
        config.context !== undefined || baseUrl !== undefined
          ? {
            ...config.context,
            ...(baseUrl !== undefined ? { baseUrl } : {})
          }
          : undefined

      return yield* Play.open(pool, {
        ...playOptions,
        ...(contextOptions !== undefined ? { context: contextOptions } : {})
      })
    }) as Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool>
  )

const makePlayPreset = <R>(config: Ast.PlayPresetConfig, id?: string | undefined): PlayPreset<R> => {
  const presetId = id ?? `kurogo/test/PlayPreset#${++nextPresetId}`
  const layer = buildPlayPresetLayer(config)
  const internal: Ast.HarnessInternal = {
    id: presetId,
    tier: "attempt",
    clock: "live",
    capacity: { _tag: "Unbounded" },
    layer: layer as unknown as Layer.Layer<never, unknown, unknown>,
    upstreams: [],
    playPreset: config
  }

  const base = Ast.makeHarnessObject<PlayPreset<R>>(internal)
  return Object.assign(base, {
    [PlayPresetTypeId]: PlayPresetTypeId,
    extend<RRoutes = never, RDialogs = never, RFailure = never>(
      options: Play.PlayOptions<RRoutes, RDialogs, RFailure> & {
        readonly context?: BrowserContext.ContextOptions | undefined
        readonly artifacts?: ArtifactPolicy | undefined
      }
    ): PlayPreset<R | RRoutes | RDialogs | RFailure> {
      const { artifacts, context, ...playOpts } = options
      const merged = Ast.mergePlayPresetConfig(config, {
        options: playOpts as Play.PlayOptions<unknown, unknown, unknown>,
        ...(context !== undefined ? { context } : {}),
        ...(artifacts !== undefined ? { artifacts } : {})
      })
      return makePlayPreset<R | RRoutes | RDialogs | RFailure>(merged)
    }
  })
}

/**
 * Creates a composable `"attempt"`-tier {@link PlayPreset} providing
 * {@link Play.PlayService}.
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
      readonly artifacts?: ArtifactPolicy | undefined
    })
    | undefined
): PlayPreset<RRoutes | RDialogs | RFailure> => {
  const { artifacts, context, ...playOpts } = options ?? {}
  const initialConfig = Ast.mergePlayPresetConfig(
    { options: {}, onFailureHooks: [] },
    {
      options: playOpts as Play.PlayOptions<unknown, unknown, unknown>,
      ...(context !== undefined ? { context } : {}),
      ...(artifacts !== undefined ? { artifacts } : {})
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
  Harness.attempt(
    `kurogo/test/Page#${++nextPresetId}`,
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
    { clock: "live" }
  )

/**
 * Creates an `"attempt"`-tier harness mounting an `effect/ui` `Case` via
 * {@link Workbench.Workbench} and providing {@link Play.PlayService}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const workbench = <
  C extends Workbench.CaseInput<any>,
  RRoutes = never,
  RDialogs = never,
  RFailure = never
>(
  target: C,
  options?:
    | (Workbench.CaseOptions<RRoutes, RDialogs, RFailure> & {
      readonly context?: BrowserContext.ContextOptions | undefined
      readonly artifacts?: ArtifactPolicy | undefined
    })
    | undefined
): Harness.Harness<
  Play.PlayService,
  Play.PlayError,
  Workbench.Workbench | RRoutes | RDialogs | RFailure,
  "attempt",
  "live"
> => {
  const { artifacts: _artifacts, ...wbOptions } = options ?? {}
  const caseName = typeof target === "string" ? target : target.name
  return Harness.attempt(
    `kurogo/test/WorkbenchCase/${caseName}#${++nextPresetId}`,
    Layer.effect(
      Play.PlayService,
      Effect.flatMap(
        Workbench.Workbench,
        (wb) => wb.open(target, wbOptions as Workbench.CaseOptions<RRoutes, RDialogs, RFailure>)
      )
    ),
    { clock: "live" }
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
    options?.id ?? `kurogo/test/Workbench(${url})`,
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
 * cross-browser matrix profiles.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const workbenchFromServer = <E, In, T extends "run" | "worker" | "suite">(
  server: Harness.Harness<ServerHarness.AppServer, E, In, T, "live">,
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
  const id = options?.id ?? `kurogo/test/Workbench(${server.id})`
  const serverInternal = Ast.getHarnessInternal(server)
  return Ast.makeHarnessObject<Harness.Harness<Workbench.Workbench, E, BrowserPool.BrowserPool | In, T, "live">>({
    id,
    tier: server.tier,
    clock: "live",
    capacity: { _tag: "Unbounded" },
    layer: wbLayer as unknown as Layer.Layer<never, unknown, unknown>,
    upstreams: [serverInternal]
  })
}

const poolCapacity = (options?: BrowserPool.PoolOptions | undefined): Harness.ResourceCapacity => {
  const min = options?.min ?? 1
  const max = options?.max ?? Math.max(min, 1)
  const maxPages = options?.maxPagesPerBrowser ?? 16
  return { _tag: "Slots", permits: Math.max(1, max * maxPages) }
}

/**
 * Creates a `"run"`-tier Chromium {@link BrowserPool.BrowserPool} harness with
 * automatically derived {@link Harness.ResourceCapacity} permits.
 *
 * @stability experimental
 * @category browsers
 * @since 0.1.0
 */
export const chromium = (
  options?:
    | (Chromium.LaunchOptions & BrowserPool.PoolOptions & {
      readonly id?: string | undefined
      readonly buildTimeout?: Harness.HarnessOptions["buildTimeout"] | undefined
      readonly teardownTimeout?: Harness.HarnessOptions["teardownTimeout"] | undefined
    })
    | undefined
): Harness.Harness<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem,
  "run",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...poolOpts } = options ?? {}
  return Harness.run(
    id ?? "kurogo/test/BrowserPool/Chromium",
    Chromium.layerPool(poolOpts),
    {
      clock: "live",
      capacity: poolCapacity(poolOpts),
      buildTimeout: buildTimeout ?? "30 seconds",
      teardownTimeout: teardownTimeout ?? "15 seconds"
    }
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
  options?:
    | (Firefox.LaunchOptions & BrowserPool.PoolOptions & {
      readonly id?: string | undefined
      readonly buildTimeout?: Harness.HarnessOptions["buildTimeout"] | undefined
      readonly teardownTimeout?: Harness.HarnessOptions["teardownTimeout"] | undefined
    })
    | undefined
): Harness.Harness<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor,
  "run",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...poolOpts } = options ?? {}
  return Harness.run(
    id ?? "kurogo/test/BrowserPool/Firefox",
    Firefox.layerPool(poolOpts),
    {
      clock: "live",
      capacity: poolCapacity(poolOpts),
      buildTimeout: buildTimeout ?? "30 seconds",
      teardownTimeout: teardownTimeout ?? "15 seconds"
    }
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
  options?:
    | (TinyBrowser.LaunchOptions & BrowserPool.PoolOptions & {
      readonly id?: string | undefined
      readonly buildTimeout?: Harness.HarnessOptions["buildTimeout"] | undefined
      readonly teardownTimeout?: Harness.HarnessOptions["teardownTimeout"] | undefined
    })
    | undefined
): Harness.Harness<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor,
  "run",
  "live"
> => {
  const { buildTimeout, id, teardownTimeout, ...poolOpts } = options ?? {}
  return Harness.run(
    id ?? "kurogo/test/BrowserPool/TinyBrowser",
    TinyBrowser.layerPool(poolOpts),
    {
      clock: "live",
      capacity: poolCapacity(poolOpts),
      buildTimeout: buildTimeout ?? "30 seconds",
      teardownTimeout: teardownTimeout ?? "15 seconds"
    }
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
export const withAppServer = <E, In, T extends "run" | "worker" | "suite">(
  server: Harness.Harness<ServerHarness.AppServer, E, In, T, "live">
) =>
<EPool, InPool, TPool extends Harness.Tier>(
  pool:
    & Harness.Harness<BrowserPool.BrowserPool, EPool, InPool, TPool, "live">
    & Harness.TierOrder<T, TPool>
): Harness.Harness<BrowserPool.BrowserPool, E | EPool, In | InPool, TPool, "live"> => {
  const poolInternal = Ast.getHarnessInternal(pool)
  const serverInternal = Ast.getHarnessInternal(server)
  const decoratedLayer = Layer.unwrap(
    Effect.map(
      ServerHarness.AppServer,
      (appServer) =>
        (poolInternal.layer as unknown as Layer.Layer<BrowserPool.BrowserPool, EPool, InPool>).pipe(
          BrowserPool.withDefaultContext({ baseUrl: appServer.url })
        )
    )
  )
  return Ast.makeHarnessObject<Harness.Harness<BrowserPool.BrowserPool, E | EPool, In | InPool, TPool, "live">>({
    ...poolInternal,
    id: `${poolInternal.id}@${serverInternal.id}`,
    layer: decoratedLayer as unknown as Layer.Layer<never, unknown, unknown>,
    upstreams: [...poolInternal.upstreams, serverInternal]
  })
}
