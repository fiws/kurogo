import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Queue from "effect/Queue"
import type * as RpcGroup from "effect/rpc/RpcGroup"
import type * as RpcMessage from "effect/rpc/RpcMessage"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as AppServer from "../AppServer.ts"
import * as Fixture from "../Fixture.ts"
import * as Play from "../Play.ts"
import * as Reporter from "../Reporter.ts"
import * as Ast from "./ast.ts"
import * as Classify from "./classify.ts"
import type * as Protocol from "./protocol.ts"
import * as Runtime from "./runtime.ts"

const defaultCoordinatorWorkerInfo: Fixture.WorkerInfo = { index: 0, count: 1 }
const rpcTextDecoder = new TextDecoder()

const extractProvidedServices = (ctx: Context.Context<never>): ReadonlyArray<string> => {
  const keys: Array<string> = []
  for (const key of ctx.mapUnsafe.keys()) {
    if (key !== Layer.CurrentMemoMap.key) {
      keys.push(key)
    }
  }
  return keys
}

// Lazy-load effect/rpc modules only when Fixture.globalRpc is used (~130ms saved on startup otherwise).
const loadRpcModules = () =>
  Effect.promise(() =>
    Promise.all([
      import("effect/rpc/RpcClient"),
      import("effect/rpc/RpcServer"),
      import("effect/rpc/RpcSerialization")
    ]).then(([RpcClient, RpcServer, RpcSerialization]) => ({ RpcClient, RpcServer, RpcSerialization }))
  )

interface FixtureAnnotationGroup {
  readonly key: string
  readonly entries: ReadonlyArray<readonly [string, string]>
}

interface TierBuildRecord {
  readonly tierContexts?: TierContexts | undefined
  readonly appServers?: ReadonlyArray<AppServer.AppServer["Service"]> | undefined
  readonly annotations?: ReadonlyArray<FixtureAnnotationGroup> | undefined
  readonly failure?: Reporter.TestFailure | undefined
}

/** @internal */
export interface TierStore {
  readonly scope: Scope.Closeable
  readonly trackOuterScopes: boolean
  readonly entries: Map<string, Deferred.Deferred<TierBuildRecord>>
  readonly teardownBudgetMs: number
  readonly trackedScopes: Set<Scope.Scope>
}

/**
 * Ordered sequence of tier-tagged context outputs preserving both lexical
 * outer-to-inner precedence (so inner wider-tier fixtures still shadow outer
 * narrower-tier fixtures) and narrower-to-wider tier isolation.
 *
 * @internal
 */
export type TierContexts = ReadonlyArray<{
  readonly tier: Fixture.Tier
  readonly context: Context.Context<never>
  readonly globalKey?: string | undefined
}>

/** @internal */
export const emptyTierContexts: TierContexts = []

const addToTierContexts = (
  contexts: TierContexts,
  tier: Fixture.Tier,
  added: Context.Context<never>,
  globalKey?: string | undefined
): TierContexts => [...contexts, { tier, context: added, ...(globalKey !== undefined ? { globalKey } : {}) }]

/** @internal */
export const mergeTierContexts = (a: TierContexts, b: TierContexts): TierContexts => [...a, ...b]

/**
 * Merges accumulated ambient contexts in lexical insertion order for all entries
 * with rank `<= TierRank[maxTier]`, ensuring narrower-tier services can never
 * leak into wider-tier fixture builds while preserving inner-wins shadowing.
 *
 * @internal
 */
export const mergeTierContextsUpTo = (
  contexts: TierContexts,
  maxTier: Fixture.Tier
): Context.Context<never> => {
  const maxRank = Ast.TierRank[maxTier]
  let acc = Context.empty()
  for (const entry of contexts) {
    if (Ast.TierRank[entry.tier] <= maxRank) {
      acc = Context.merge(acc, entry.context)
    }
  }
  return acc
}

const wrapTrackedMemoMap = (
  inner: Layer.MemoMap,
  trackedScopes: Set<Scope.Scope>
): Layer.MemoMap => {
  const wrapped = Object.create(inner) as Layer.MemoMap
  Object.defineProperties(wrapped, {
    get: {
      value: (layer: Layer.Layer<never, unknown, unknown>, scope: Scope.Scope) => inner.get(layer, scope)
    },
    getOrElseMemoize: {
      value: <RIn, E, ROut>(
        layer: Layer.Layer<ROut, E, RIn>,
        scope: Scope.Scope,
        build: (memoMap: Layer.MemoMap, scope: Scope.Scope) => Effect.Effect<Context.Context<ROut>, E, RIn>
      ) =>
        inner.getOrElseMemoize(layer, scope, (memo, entryScope) => {
          trackedScopes.add(entryScope)
          return build(memo === inner ? wrapped : wrapTrackedMemoMap(memo, trackedScopes), entryScope)
        })
    }
  })
  return wrapped
}

/**
 * Creates a `TierStore` managing single-flight deduplication via `store.entries`.
 * Each cache-miss fixture build receives a fresh unparented `Layer.MemoMap` so
 * internal layer diamonds still deduplicate within that build while reusing the
 * same `Layer` object across distinct upstreams, tiers, or matrix branches never
 * returns stale cached instances.
 *
 * @internal
 */
export const makeTierStore = (
  teardownBudgetMs: number,
  trackOuterScopes: boolean
): TierStore => {
  const scope = Scope.makeUnsafe()
  const trackedScopes = new Set<Scope.Scope>()
  if (trackOuterScopes) {
    trackedScopes.add(scope)
  }
  return {
    scope,
    trackOuterScopes,
    entries: new Map(),
    teardownBudgetMs,
    trackedScopes
  }
}

const makeBuildMemoMap = (store: TierStore): Layer.MemoMap => {
  const raw = Layer.makeMemoMapUnsafe()
  return store.trackOuterScopes ? wrapTrackedMemoMap(raw, store.trackedScopes) : raw
}

const isScopeObject = (u: unknown): u is Scope.Scope =>
  Predicate.hasProperty(u, "~effect/Scope") && Predicate.hasProperty(u, "state")

/**
 * Checks whether `fiber` is owned by an open outer-tier `Scope` (such as a
 * `"worker"`-tier `BrowserPool` or `"global"`-tier `AppServer` calling
 * `Effect.forkIn(poolScope)` on demand), recursively inspecting nested
 * `Scope.fork` child scopes.
 *
 * @internal
 */
export const isOwnedByOuterScope = (
  fiber: Fiber.Fiber<unknown, unknown>,
  outerScopes: Iterable<Scope.Scope>
): boolean => {
  const visited = new Set<Scope.Scope>()
  const check = (scope: Scope.Scope): boolean => {
    if (visited.has(scope)) return false
    visited.add(scope)
    const state = scope.state
    if (state._tag !== "Open") return false
    if (state.finalizerKey === fiber) return true
    if (state.finalizerKey !== undefined && isScopeObject(state.finalizerKey) && check(state.finalizerKey)) {
      return true
    }
    if (state.finalizers !== undefined) {
      if (state.finalizers.has(fiber)) return true
      for (const key of state.finalizers.keys()) {
        if (isScopeObject(key) && check(key)) return true
      }
    }
    return false
  }
  for (const scope of outerScopes) {
    if (check(scope)) return true
  }
  return false
}

/**
 * Interrupts `fiber` with a bounded live-clock grace period so uninterruptible
 * effects can never hang the runner indefinitely.
 *
 * @internal
 */
export const interruptWithLiveTimeout = Effect.fnUntraced(
  function*(
    fiber: Fiber.Fiber<unknown, unknown>,
    budgetMs: number
  ): Effect.fn.Return<boolean> {
    const liveClock = yield* Runtime.getRunnerLiveClock
    const interruptFiber = yield* Effect.forkDetach(Fiber.interrupt(fiber))
    const race = yield* Effect.raceFirst(
      Effect.as(Fiber.join(interruptFiber), true),
      Effect.as(liveClock.sleep(Duration.millis(Math.max(1, budgetMs))), false)
    )
    return race
  }
)

/** @internal */
export const closeScopeWithLiveTimeout = Effect.fnUntraced(
  function*(
    scope: Scope.Closeable,
    exit: Exit.Exit<unknown, unknown>,
    teardownMs: number,
    fixtureId?: string | undefined
  ): Effect.fn.Return<Reporter.TestFailure | undefined> {
    // Fast-path already-closed or empty scopes without forking a fiber or scheduling a live timeout timer.
    const state = scope.state
    if (state._tag === "Closed") {
      return undefined
    }
    if (
      state._tag === "Empty" ||
      (state.finalizerKey === undefined && (state.finalizers === undefined || state.finalizers.size === 0))
    ) {
      yield* Scope.close(scope, exit)
      return undefined
    }
    const liveClock = yield* Runtime.getRunnerLiveClock
    const closeFiber = yield* Effect.forkDetach(Effect.exit(Scope.close(scope, exit)))
    const raceResult = yield* Effect.raceFirst(
      Effect.map(Fiber.join(closeFiber), (closeExit) => ({ _tag: "Closed" as const, closeExit })),
      Effect.map(liveClock.sleep(Duration.millis(teardownMs)), () => ({ _tag: "TimedOut" as const }))
    )
    if (raceResult._tag === "TimedOut") {
      yield* Effect.forkDetach(Fiber.interrupt(closeFiber))
      return {
        _tag: "TeardownFailure",
        phase: fixtureId !== undefined ? "fixture-teardown" : "teardown",
        ...(fixtureId !== undefined ? { fixtureId } : {}),
        timedOut: true,
        message: `Scope teardown exceeded ${teardownMs}ms${fixtureId !== undefined ? ` (${fixtureId})` : ""}`
      } satisfies Reporter.TestFailure
    }
    if (Exit.isFailure(raceResult.closeExit)) {
      const squashed = Cause.squash(raceResult.closeExit.cause)
      if (Play.isPlayError(squashed)) {
        return Classify.toPlayStepFailure(squashed, "invariant-check")
      }
      return {
        _tag: "TeardownFailure",
        phase: fixtureId !== undefined ? "fixture-teardown" : "teardown",
        ...(fixtureId !== undefined ? { fixtureId } : {}),
        timedOut: false,
        message: Cause.pretty(raceResult.closeExit.cause)
      } satisfies Reporter.TestFailure
    }
    return undefined
  },
  Effect.uninterruptible
)

/** @internal */
export interface FixtureContextResult {
  readonly tierContexts: TierContexts
  readonly appServers: ReadonlyArray<AppServer.AppServer["Service"]>
  readonly annotations?: ReadonlyArray<FixtureAnnotationGroup> | undefined
  readonly failure?: Reporter.TestFailure | undefined
  readonly blocked?: boolean | undefined
}

/** @internal */
export interface TierStoreBundle {
  readonly global: TierStore
  readonly matrixGlobalByKey: ReadonlyMap<string, TierStore>
  readonly worker: TierStore
  readonly matrixWorkerByKey: ReadonlyMap<string, TierStore>
  readonly suiteByKey: ReadonlyMap<string, TierStore>
  readonly test: TierStore
  readonly attempt: TierStore
}

/** @internal */
export interface RemoteGlobalBridge {
  readonly acquire: (
    fixtureKey: string,
    ambientGlobalKeys: ReadonlyArray<string>
  ) => Effect.Effect<Protocol.GlobalAcquireOutcome>
  readonly makeRpcClient: (
    endpointKey: string,
    rpcs: RpcGroup.RpcGroup<any>,
    scope: Scope.Scope,
    effectiveServices: Context.Context<unknown>
  ) => Effect.Effect<unknown, unknown>
}

/** @internal */
export interface FixtureBuildEnv {
  readonly overridesById: ReadonlyMap<
    string,
    { readonly fixture: Ast.FixtureInternal; readonly matrixScopeKey: string }
  >
  readonly platformContext: Context.Context<unknown>
  readonly defaultBuildTimeoutMs: number
  readonly defaultTeardownMs: number
  readonly defaultTestTimeoutMs: number
  readonly inlineIds: WeakMap<Ast.FixtureInternal, number>
  readonly nextInlineId: () => number
  readonly overrideIds: WeakMap<Ast.FixtureInternal, number>
  readonly nextOverrideId: () => number
  readonly onAppServer: (server: AppServer.AppServer["Service"]) => Effect.Effect<void>
  readonly remoteGlobal?: RemoteGlobalBridge | undefined
  readonly workerId?: number | undefined
}

const firstLineOf = (message: string): string => {
  for (const line of message.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return message
}

const getOverrideSeq = (
  fixture: Ast.FixtureInternal,
  overrideIds: WeakMap<Ast.FixtureInternal, number>,
  nextOverrideId: () => number
): number => {
  let seq = overrideIds.get(fixture)
  if (seq === undefined) {
    seq = nextOverrideId()
    overrideIds.set(fixture, seq)
  }
  return seq
}

const getEffectiveUpstreamKey = (
  rawFixture: Ast.FixtureInternal,
  env: FixtureBuildEnv,
  seen: Set<Ast.FixtureInternal> = new Set()
): string => {
  const ov = env.overridesById.get(rawFixture.id)
  const fixture = ov !== undefined ? ov.fixture : rawFixture
  const selfTag = ov !== undefined
    ? `${fixture.id}~ov#${getOverrideSeq(fixture, env.overrideIds, env.nextOverrideId)}`
    : fixture.id
  if (seen.has(fixture) || fixture.upstreams.length === 0) return selfTag
  seen.add(fixture)
  const ups = fixture.upstreams.map((up) => `${getEffectiveUpstreamKey(up.fixture, env, seen)}${up.merge ? "+" : ""}`)
  seen.delete(fixture)
  return `${selfTag}(${ups.join(",")})`
}

const getCacheKey = (
  fixture: Ast.FixtureInternal,
  isOverridden: boolean,
  effectiveMatrixKey: string,
  env: FixtureBuildEnv,
  upstreamKeys: ReadonlyArray<string>
): string => {
  let baseKey: string
  if (isOverridden) {
    baseKey = `${fixture.id}~ov#${getOverrideSeq(fixture, env.overrideIds, env.nextOverrideId)}`
  } else if (fixture.explicitId) {
    baseKey = fixture.id
  } else {
    let seq = env.inlineIds.get(fixture)
    if (seq === undefined) {
      seq = env.nextInlineId()
      env.inlineIds.set(fixture, seq)
    }
    baseKey = `${fixture.id}#${seq}`
  }
  const parts = [baseKey]
  if ((fixture.tier === "global" || fixture.tier === "worker") && effectiveMatrixKey.length > 0) {
    parts.push(`@${effectiveMatrixKey}`)
  }
  if (upstreamKeys.length > 0) {
    parts.push(`(${upstreamKeys.join(",")})`)
  }
  return parts.join("")
}

const makeInMemoryJsonRpcPair = Effect.fnUntraced(function*(
  scope: Scope.Scope,
  coordinatorContext: Context.Context<unknown>
) {
  const { RpcClient, RpcSerialization, RpcServer } = yield* loadRpcModules()
  const c2s = yield* Queue.unbounded<readonly [clientId: number, payload: string]>()
  const s2c = yield* Queue.unbounded<readonly [clientId: number, payload: string]>()
  const disconnects = yield* Queue.unbounded<number>()
  const activeClientIds = new Set<number>()
  const serialization = RpcSerialization.ndjson
  const serverParser = serialization.makeUnsafe()
  const clientParser = serialization.makeUnsafe()

  // Register queue shutdown BEFORE reader/server fibers so LIFO closes server & readers first
  yield* Scope.addFinalizer(
    scope,
    Effect.all([Queue.shutdown(c2s), Queue.shutdown(s2c), Queue.shutdown(disconnects)], { discard: true })
  )

  const serverProtocol = yield* RpcServer.Protocol.make(Effect.fnUntraced(function*(writeRequest) {
    yield* Effect.forever(
      Effect.flatMap(Queue.take(c2s), ([clientId, payload]) => {
        activeClientIds.add(clientId)
        const decoded = serverParser.decode(payload) as ReadonlyArray<RpcMessage.FromClientEncoded>
        return Effect.forEach(decoded, (msg) => writeRequest(clientId, msg), { discard: true })
      })
    ).pipe(
      Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void),
      // Replace context completely so test Supervisor, TestClock, RunnerHooksRef, and local services never leak into handlers
      Effect.updateContext((_: Context.Context<never>) => coordinatorContext),
      Effect.forkIn(scope, { startImmediately: true })
    )

    return {
      disconnects,
      send: (clientId, response) =>
        Effect.suspend(() => {
          const encoded = serverParser.encode(response)
          if (encoded === undefined) return Effect.void
          const text = Predicate.isString(encoded) ? encoded : rpcTextDecoder.decode(encoded)
          return Queue.offer(s2c, [clientId, text] as const).pipe(Effect.asVoid)
        }),
      end: () => Effect.void,
      clientIds: Effect.sync(() => new Set(activeClientIds)),
      initialMessage: Effect.succeedNone,
      supportsAck: true,
      supportsTransferables: false,
      supportsSpanPropagation: false,
      supportsNotifications: true,
      codecFor: serialization.codecFor
    }
  }))

  const clientProtocol = yield* RpcClient.Protocol.make(Effect.fnUntraced(function*(writeResponse) {
    yield* Effect.forever(
      Effect.flatMap(Queue.take(s2c), ([clientId, payload]) => {
        const decoded = clientParser.decode(payload) as ReadonlyArray<RpcMessage.FromServerEncoded>
        return Effect.forEach(decoded, (msg) => writeResponse(clientId, msg), { discard: true })
      })
    ).pipe(
      Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void),
      Effect.forkIn(scope, { startImmediately: true })
    )

    return {
      send: (clientId, request) =>
        Effect.suspend(() => {
          const encoded = clientParser.encode(request)
          if (encoded === undefined) return Effect.void
          const text = Predicate.isString(encoded) ? encoded : rpcTextDecoder.decode(encoded)
          return Queue.offer(c2s, [clientId, text] as const).pipe(Effect.asVoid)
        }),
      supportsAck: true,
      supportsTransferables: false,
      codecFor: serialization.codecFor
    }
  }))

  return { serverProtocol, clientProtocol } as const
})

const buildGlobalFixtureEffect = (
  globalKind: Ast.GlobalFixtureKind,
  store: TierStore,
  effectiveServices: Context.Context<unknown>
): Effect.Effect<Context.Context<never>, unknown> =>
  Effect.suspend(() => {
    // Fork a per-fixture child scope so partial build failures, buildTimeout, or interruption
    // immediately release acquired resources instead of leaking them until run end.
    const fixtureScope = Scope.forkUnsafe(store.scope, "sequential")
    // Coordinator-side stages always see default WorkerInfo (0/1), while worker hydration keeps the worker's WorkerInfo.
    const coordinatorServices = Context.add(effectiveServices, Fixture.WorkerInfo, defaultCoordinatorWorkerInfo)

    const work: Effect.Effect<Context.Context<never>, unknown> = (() => {
      switch (globalKind._tag) {
        case "Setup":
          return globalKind.effect.pipe(
            Effect.provideContext(Context.add(coordinatorServices, Scope.Scope, fixtureScope)),
            Effect.as(Context.empty())
          )
        case "Value":
          return Effect.gen(function*() {
            const rawData = yield* globalKind.setup.pipe(
              Effect.provideContext(Context.add(coordinatorServices, Scope.Scope, fixtureScope))
            )
            const jsonCodec = Schema.toCodecJson(globalKind.schema)
            const encoded = yield* Schema.encodeEffect(jsonCodec)(rawData).pipe(
              Effect.provideContext(coordinatorServices)
            )
            // Round-trip through JSON to verify wire serializability even in single-process mode
            const wirePayload = encoded === undefined ? undefined : JSON.parse(JSON.stringify(encoded))
            const decoded = yield* Schema.decodeUnknownEffect(jsonCodec)(wirePayload).pipe(
              Effect.provideContext(effectiveServices)
            )
            const hydratedLayer = globalKind.hydrate(decoded)
            return yield* Layer.buildWithMemoMap(hydratedLayer, makeBuildMemoMap(store), fixtureScope).pipe(
              Effect.provideContext(effectiveServices)
            )
          })
        case "Rpc":
          return Effect.gen(function*() {
            const handlersCtx = yield* Layer.buildWithMemoMap(
              globalKind.handlers,
              makeBuildMemoMap(store),
              fixtureScope
            ).pipe(Effect.provideContext(coordinatorServices))

            const { RpcClient, RpcServer } = yield* loadRpcModules()
            const coordinatorRpcEnv = Context.merge(coordinatorServices, handlersCtx)
            const { clientProtocol, serverProtocol } = yield* makeInMemoryJsonRpcPair(
              fixtureScope,
              coordinatorRpcEnv
            )

            const serverEnv = Context.add(coordinatorRpcEnv, RpcServer.Protocol, serverProtocol)
            yield* RpcServer.make(globalKind.rpcs, { disableFatalDefects: true }).pipe(
              Effect.updateContext((_: Context.Context<never>) => serverEnv),
              Effect.forkIn(fixtureScope, { startImmediately: true })
            )

            const client = yield* RpcClient.make(globalKind.rpcs).pipe(
              Effect.provideContext(
                Context.add(
                  Context.add(effectiveServices, RpcClient.Protocol, clientProtocol),
                  Scope.Scope,
                  fixtureScope
                )
              )
            )

            const hydratedLayer = globalKind.hydrate(client)
            return yield* Layer.buildWithMemoMap(hydratedLayer, makeBuildMemoMap(store), fixtureScope).pipe(
              Effect.provideContext(effectiveServices)
            )
          })
      }
    })()

    return work.pipe(
      Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(fixtureScope, exit) : Effect.void)
    )
  })

const hydrateRemoteGlobalFixtureEffect = (
  globalKind: Ast.GlobalFixtureKind,
  outcome: Exclude<Protocol.GlobalAcquireOutcome, { readonly _tag: "Failed" }>,
  remoteGlobal: RemoteGlobalBridge,
  store: TierStore,
  effectiveServices: Context.Context<unknown>
): Effect.Effect<Context.Context<never>, unknown> =>
  Effect.suspend(() => {
    const fixtureScope = Scope.forkUnsafe(store.scope, "sequential")
    const work: Effect.Effect<Context.Context<never>, unknown> = (() => {
      if (outcome._tag === "Setup" || globalKind._tag === "Setup") {
        return Effect.succeed(Context.empty())
      }
      if (outcome._tag === "Value" && globalKind._tag === "Value") {
        return Effect.gen(function*() {
          const jsonCodec = Schema.toCodecJson(globalKind.schema)
          const decoded = yield* Schema.decodeUnknownEffect(jsonCodec)(outcome.payload).pipe(
            Effect.provideContext(effectiveServices)
          )
          const hydratedLayer = globalKind.hydrate(decoded)
          return yield* Layer.buildWithMemoMap(hydratedLayer, makeBuildMemoMap(store), fixtureScope).pipe(
            Effect.provideContext(effectiveServices)
          )
        })
      }
      if (outcome._tag === "Rpc" && globalKind._tag === "Rpc") {
        return Effect.gen(function*() {
          const client = yield* remoteGlobal.makeRpcClient(
            outcome.endpointKey,
            globalKind.rpcs,
            fixtureScope,
            effectiveServices
          )
          const hydratedLayer = globalKind.hydrate(client)
          return yield* Layer.buildWithMemoMap(hydratedLayer, makeBuildMemoMap(store), fixtureScope).pipe(
            Effect.provideContext(effectiveServices)
          )
        })
      }
      return Effect.fail(
        new Error(`Global fixture kind mismatch between coordinator (${outcome._tag}) and worker (${globalKind._tag})`)
      )
    })()

    return work.pipe(
      Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(fixtureScope, exit) : Effect.void)
    )
  })

/** @internal */
export const makeBuildMemoMapForStore = makeBuildMemoMap

/** @internal */
export const resolveBuildTimeoutMs = (
  fixture: Ast.FixtureInternal,
  defaultBuildTimeoutMs: number,
  defaultTestTimeoutMs?: number | undefined
): { readonly rawBuildTimeoutMs: number | undefined; readonly buildTimeoutMs: number | undefined } => {
  const candidateMs = fixture.buildTimeout !== undefined
    ? Duration.toMillis(Duration.fromInputUnsafe(fixture.buildTimeout))
    : fixture.tier === "attempt" || fixture.tier === "test"
    ? defaultTestTimeoutMs
    : defaultBuildTimeoutMs
  const rawBuildTimeoutMs = candidateMs !== undefined && Number.isFinite(candidateMs)
    ? candidateMs
    : undefined
  const buildTimeoutMs = rawBuildTimeoutMs !== undefined
    ? rawBuildTimeoutMs + (fixture.buildTimeoutGraceMs ?? 0)
    : undefined
  return { rawBuildTimeoutMs, buildTimeoutMs }
}

/**
 * Builds `rawFixture` at its declared lifecycle tier inside `stores`, keeping
 * ambient services partitioned by tier (so narrower-tier services never leak
 * into wider-tier builds or wider-tier upstreams), isolating matrix-scoped
 * `"global"` and `"worker"` fixtures in per-branch stores, and guarding
 * single-flight cache construction with `Effect.uninterruptibleMask`.
 *
 * @internal
 */
export const buildFixtureInStores = (
  rawFixture: Ast.FixtureInternal,
  matrixScopeKey: string,
  stores: TierStoreBundle,
  tierContexts: TierContexts,
  env: FixtureBuildEnv,
  suiteBindingKey?: string | undefined,
  suiteBindingKeys?: ReadonlyMap<Ast.FixtureInternal, string> | undefined,
  activeKeys: ReadonlySet<string> = new Set()
): Effect.Effect<FixtureContextResult, never, Reporter.TestReporter> =>
  Effect.suspend(() => {
    const ov = env.overridesById.get(rawFixture.id)
    const fixture = ov !== undefined ? ov.fixture : rawFixture
    const isOverridden = ov !== undefined
    const effectiveMatrixKey = ov !== undefined && ov.matrixScopeKey.length > 0
      ? ov.matrixScopeKey
      : matrixScopeKey
    const resolvedSuiteKey = suiteBindingKey ?? suiteBindingKeys?.get(fixture)
    const store: TierStore = fixture.tier === "global"
      ? (effectiveMatrixKey.length > 0
        ? stores.matrixGlobalByKey.get(effectiveMatrixKey) ?? stores.global
        : stores.global)
      : fixture.tier === "worker"
      ? (effectiveMatrixKey.length > 0
        ? stores.matrixWorkerByKey.get(effectiveMatrixKey) ?? stores.worker
        : stores.worker)
      : fixture.tier === "suite"
      ? (resolvedSuiteKey !== undefined ? stores.suiteByKey.get(resolvedSuiteKey) : undefined) ?? stores.test
      : fixture.tier === "test"
      ? stores.test
      : stores.attempt

    const isSharedTier = fixture.tier === "global" || fixture.tier === "worker" || fixture.tier === "suite"
    const shouldDedupe = fixture.tier !== "attempt" || (fixture.explicitId && fixture.playPreset === undefined)
    const upstreamKeyList = fixture.upstreams.map((up) =>
      `${getEffectiveUpstreamKey(up.fixture, env)}${up.merge ? "+" : ""}`
    )
    const cacheKey = getCacheKey(fixture, isOverridden, effectiveMatrixKey, env, upstreamKeyList)

    if (activeKeys.has(cacheKey)) {
      const failure: Reporter.TestFailure = {
        _tag: "FixtureBuildFailure",
        phase: "fixture-build",
        fixtureId: fixture.id,
        tier: fixture.tier,
        message: `Circular fixture dependency or override cycle detected involving "${fixture.id}"`
      }
      const branchMeta = effectiveMatrixKey.length > 0 ? { branch: effectiveMatrixKey } : {}
      const workerMeta = env.workerId !== undefined ? { workerId: env.workerId } : {}
      return Effect.flatMap(Reporter.TestReporter, (reporter) =>
        reporter.onEvent({
          _tag: "FixtureFailed",
          fixtureId: fixture.id,
          tier: fixture.tier,
          durationMs: 0,
          failure,
          ...branchMeta,
          ...workerMeta
        })).pipe(
          Effect.as(
            {
              tierContexts: emptyTierContexts,
              appServers: [],
              failure,
              blocked: isSharedTier
            } satisfies FixtureContextResult
          )
        )
    }

    const nextActiveKeys = new Set(activeKeys)
    nextActiveKeys.add(cacheKey)

    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let deferred: Deferred.Deferred<TierBuildRecord> | undefined = undefined

        if (shouldDedupe) {
          const existing = store.entries.get(cacheKey)
          if (existing !== undefined) {
            const record = yield* restore(Deferred.await(existing))
            if (record.failure !== undefined) {
              const cachedAnns = record.annotations !== undefined && record.annotations.length > 0
                ? { annotations: record.annotations }
                : {}
              if (isSharedTier) {
                const rootFixtureId = "fixtureId" in record.failure && record.failure.fixtureId !== undefined
                  ? record.failure.fixtureId
                  : fixture.id
                const blockedFailure: Reporter.TestFailure = record.failure._tag === "BlockedByFixture"
                  ? record.failure
                  : {
                    _tag: "BlockedByFixture",
                    phase: "fixture-build",
                    fixtureId: rootFixtureId,
                    message: `Blocked by failed ${fixture.tier} fixture "${rootFixtureId}": ${
                      firstLineOf(record.failure.message)
                    }`
                  }
                return {
                  tierContexts: emptyTierContexts,
                  appServers: [],
                  ...cachedAnns,
                  failure: blockedFailure,
                  blocked: true
                } satisfies FixtureContextResult
              }
              return {
                tierContexts: emptyTierContexts,
                appServers: [],
                ...cachedAnns,
                failure: record.failure,
                blocked: false
              } satisfies FixtureContextResult
            }
            const cachedServers = record.appServers ?? []
            for (const srv of cachedServers) {
              yield* restore(env.onAppServer(srv))
            }
            return {
              tierContexts: record.tierContexts ?? emptyTierContexts,
              appServers: cachedServers,
              ...(record.annotations !== undefined && record.annotations.length > 0
                ? { annotations: record.annotations }
                : {})
            } satisfies FixtureContextResult
          }
          deferred = Deferred.makeUnsafe<TierBuildRecord>()
          store.entries.set(cacheKey, deferred)
        }

        let newlyBuiltAppServer: AppServer.AppServer["Service"] | undefined = undefined

        const buildWork = Effect.gen(function*() {
          let mergedUpstreamTierContexts = emptyTierContexts
          let declaredUpstreamsContext = Context.empty()
          let buildTierContexts = tierContexts
          const collectedServers: Array<AppServer.AppServer["Service"]> = []
          const upstreamAnnotationGroups: Array<FixtureAnnotationGroup> = []
          const ownAnnotations = new Map<string, string>()

          const buildAnnotationGroups = (): ReadonlyArray<FixtureAnnotationGroup> | undefined => {
            if (upstreamAnnotationGroups.length === 0 && ownAnnotations.size === 0) return undefined
            const groups = [...upstreamAnnotationGroups]
            if (ownAnnotations.size > 0) {
              groups.push({ key: cacheKey, entries: Array.from(ownAnnotations.entries()) })
            }
            return groups
          }

          for (const up of fixture.upstreams) {
            const upResolved = env.overridesById.get(up.fixture.id)?.fixture ?? up.fixture
            // Shared "global" upstreams referenced by narrower matrix entries (e.g. AppServer inside
            // PlayFixture.withAppServer across browser matrix branches) live in stores.global unless
            // explicitly overridden inside the matrix branch.
            const upMatrixKey = upResolved.tier === "global" && fixture.tier !== "global" ? "" : effectiveMatrixKey
            const upResult = yield* buildFixtureInStores(
              up.fixture,
              upMatrixKey,
              stores,
              buildTierContexts,
              env,
              undefined,
              suiteBindingKeys,
              nextActiveKeys
            )
            if (upResult.failure !== undefined) {
              return upResult
            }
            const upFlat = mergeTierContextsUpTo(upResult.tierContexts, "attempt")
            declaredUpstreamsContext = Context.merge(declaredUpstreamsContext, upFlat)
            buildTierContexts = mergeTierContexts(buildTierContexts, upResult.tierContexts)
            if (up.merge) {
              mergedUpstreamTierContexts = mergeTierContexts(mergedUpstreamTierContexts, upResult.tierContexts)
            }
            for (const srv of upResult.appServers) collectedServers.push(srv)
            if (upResult.annotations !== undefined) {
              for (const group of upResult.annotations) upstreamAnnotationGroups.push(group)
            }
          }

          const reporter = yield* Reporter.TestReporter
          const liveClock = yield* Runtime.getRunnerLiveClock
          const attemptHooks = yield* Runtime.RunnerHooksRef
          const buildStartMs = liveClock.currentTimeMillisUnsafe()
          const { buildTimeoutMs, rawBuildTimeoutMs } = resolveBuildTimeoutMs(
            fixture,
            env.defaultBuildTimeoutMs,
            env.defaultTestTimeoutMs
          )
          const buildTeardownMs = fixture.teardownTimeout !== undefined
            ? Duration.toMillis(Duration.fromInputUnsafe(fixture.teardownTimeout))
            : store.teardownBudgetMs

          // Ambient context includes ONLY tiers <= fixture.tier plus declared upstream outputs,
          // so narrower-tier services can never leak into wider-tier builds.
          const ambientForTier = Context.merge(
            mergeTierContextsUpTo(buildTierContexts, fixture.tier),
            declaredUpstreamsContext
          )

          // Attempt-tier layers receive full per-attempt RunnerHooksRef; wider/test tiers
          // receive an annotation-collecting RunnerHooksRef cached on TierBuildRecord.
          const effectiveServices = fixture.tier === "attempt"
            ? attemptHooks !== undefined
              ? Context.add(Context.merge(env.platformContext, ambientForTier), Runtime.RunnerHooksRef, attemptHooks)
              : Context.merge(env.platformContext, ambientForTier)
            : Context.add(
              Context.merge(env.platformContext, ambientForTier),
              Runtime.RunnerHooksRef,
              Runtime.makeFixtureAnnotationHooks(ownAnnotations)
            )

          const isRemoteGlobal = fixture.globalKind !== undefined && env.remoteGlobal !== undefined
          let remoteAcquireOutcome: Protocol.GlobalAcquireOutcome | undefined = undefined
          if (isRemoteGlobal) {
            const ambientGlobalKeys: Array<string> = []
            for (const entry of buildTierContexts) {
              if (entry.tier === "global" && entry.globalKey !== undefined) {
                ambientGlobalKeys.push(entry.globalKey)
              }
            }
            remoteAcquireOutcome = yield* env.remoteGlobal!.acquire(cacheKey, ambientGlobalKeys)
            if (remoteAcquireOutcome._tag === "Failed") {
              if (remoteAcquireOutcome.annotations !== undefined) {
                for (const [k, v] of remoteAcquireOutcome.annotations) {
                  if (ownAnnotations.has(k) || ownAnnotations.size < Runtime.MAX_ANNOTATIONS) {
                    ownAnnotations.set(k, v)
                  }
                }
              }
              const annotations = buildAnnotationGroups()
              // Coordinator already emitted FixtureFailed for this global build failure
              return {
                tierContexts: emptyTierContexts,
                appServers: collectedServers,
                ...(annotations !== undefined ? { annotations } : {}),
                failure: remoteAcquireOutcome.failure,
                blocked: remoteAcquireOutcome.blocked
              } satisfies FixtureContextResult
            }
            if (remoteAcquireOutcome.annotations !== undefined) {
              for (const [k, v] of remoteAcquireOutcome.annotations) {
                if (ownAnnotations.has(k) || ownAnnotations.size < Runtime.MAX_ANNOTATIONS) {
                  ownAnnotations.set(k, v)
                }
              }
            }
          }

          const buildEffect = isRemoteGlobal
            ? hydrateRemoteGlobalFixtureEffect(
              fixture.globalKind!,
              remoteAcquireOutcome as Exclude<Protocol.GlobalAcquireOutcome, { readonly _tag: "Failed" }>,
              env.remoteGlobal!,
              store,
              effectiveServices
            )
            : fixture.globalKind !== undefined
            ? buildGlobalFixtureEffect(fixture.globalKind, store, effectiveServices)
            : Layer.buildWithMemoMap(fixture.layer, makeBuildMemoMap(store), store.scope).pipe(
              Effect.updateContext((_: Context.Context<never>) => effectiveServices)
            )

          let timedOut = false
          const buildExit = yield* (
            buildTimeoutMs !== undefined
              ? Effect.uninterruptibleMask((restoreBuild) =>
                Effect.gen(function*() {
                  // Fork detached so an uninterruptible hang inside acquire never deadlocks
                  // parent fiber's fiberInterruptChildren after interruptWithLiveTimeout returns.
                  const buildFiber = yield* Effect.forkDetach(Effect.exit(buildEffect))
                  const race = yield* restoreBuild(
                    Effect.raceFirst(
                      Effect.map(Fiber.join(buildFiber), (ex) => ({ _tag: "Done" as const, exit: ex })),
                      Effect.map(
                        liveClock.sleep(Duration.millis(buildTimeoutMs)),
                        () => ({ _tag: "Timeout" as const })
                      )
                    )
                  ).pipe(
                    Effect.onInterrupt(() => interruptWithLiveTimeout(buildFiber, buildTeardownMs))
                  )
                  if (race._tag === "Timeout") {
                    timedOut = true
                    yield* interruptWithLiveTimeout(buildFiber, buildTeardownMs)
                    return Exit.fail(undefined)
                  }
                  return race.exit
                })
              )
              : Effect.exit(buildEffect)
          )

          const buildDurationMs = Math.max(0, liveClock.currentTimeMillisUnsafe() - buildStartMs)
          const branchMeta = effectiveMatrixKey.length > 0 ? { branch: effectiveMatrixKey } : {}
          const workerMeta = env.workerId !== undefined ? { workerId: env.workerId } : {}

          if (timedOut) {
            const failure: Reporter.TestFailure = {
              _tag: "FixtureBuildFailure",
              phase: "fixture-build",
              fixtureId: fixture.id,
              tier: fixture.tier,
              message: `Fixture "${fixture.id}" build timed out after ${rawBuildTimeoutMs}ms`
            }
            yield* reporter.onEvent({
              _tag: "FixtureFailed",
              fixtureId: fixture.id,
              tier: fixture.tier,
              durationMs: buildDurationMs,
              failure,
              ...branchMeta,
              ...workerMeta
            })
            const annotations = buildAnnotationGroups()
            return {
              tierContexts: emptyTierContexts,
              appServers: collectedServers,
              ...(annotations !== undefined ? { annotations } : {}),
              failure,
              blocked: isSharedTier
            } satisfies FixtureContextResult
          }

          if (Exit.isFailure(buildExit)) {
            if (Cause.hasInterruptsOnly(buildExit.cause)) {
              return yield* Effect.failCause(buildExit.cause as Cause.Cause<never>)
            }
            const failure: Reporter.TestFailure = {
              _tag: "FixtureBuildFailure",
              phase: "fixture-build",
              fixtureId: fixture.id,
              tier: fixture.tier,
              message: Cause.pretty(buildExit.cause)
            }
            yield* reporter.onEvent({
              _tag: "FixtureFailed",
              fixtureId: fixture.id,
              tier: fixture.tier,
              durationMs: buildDurationMs,
              failure,
              ...branchMeta,
              ...workerMeta
            })
            const annotations = buildAnnotationGroups()
            return {
              tierContexts: emptyTierContexts,
              appServers: collectedServers,
              ...(annotations !== undefined ? { annotations } : {}),
              failure,
              blocked: isSharedTier
            } satisfies FixtureContextResult
          }

          const ownAppServer = Context.getOption(buildExit.value, AppServer.AppServer)
          if (Option.isSome(ownAppServer)) {
            collectedServers.push(ownAppServer.value)
            newlyBuiltAppServer = ownAppServer.value
          }

          const resultTierContexts = addToTierContexts(
            mergedUpstreamTierContexts,
            fixture.tier,
            buildExit.value,
            fixture.tier === "global" ? cacheKey : undefined
          )

          if (isSharedTier && !isRemoteGlobal) {
            const services = fixture.unlabeled === true ? extractProvidedServices(buildExit.value) : []
            yield* reporter.onEvent({
              _tag: "FixtureBuilt",
              fixtureId: fixture.id,
              tier: fixture.tier,
              durationMs: buildDurationMs,
              ...branchMeta,
              ...workerMeta,
              ...(services.length > 0 ? { services } : {})
            })
          }
          const annotations = buildAnnotationGroups()
          return {
            tierContexts: resultTierContexts,
            appServers: collectedServers,
            ...(annotations !== undefined ? { annotations } : {})
          } satisfies FixtureContextResult
        })

        const workExit = yield* Effect.exit(restore(buildWork))

        if (Exit.isFailure(workExit)) {
          if (deferred !== undefined) {
            if (Cause.hasInterruptsOnly(workExit.cause)) {
              store.entries.delete(cacheKey)
              yield* Deferred.failCause(deferred, workExit.cause)
            } else {
              const defectFailure: Reporter.TestFailure = {
                _tag: "FixtureBuildFailure",
                phase: "fixture-build",
                fixtureId: fixture.id,
                tier: fixture.tier,
                message: Cause.pretty(workExit.cause)
              }
              yield* Deferred.succeed(deferred, { failure: defectFailure })
            }
          }
          return yield* Effect.failCause(workExit.cause)
        }

        const result = workExit.value
        if (deferred !== undefined) {
          const cachedAnns = result.annotations !== undefined && result.annotations.length > 0
            ? { annotations: result.annotations }
            : {}
          yield* Deferred.succeed(
            deferred,
            result.failure !== undefined
              ? { failure: result.failure, ...cachedAnns }
              : {
                tierContexts: result.tierContexts,
                appServers: result.appServers,
                ...cachedAnns
              }
          )
        }
        if (newlyBuiltAppServer !== undefined) {
          yield* restore(env.onAppServer(newlyBuiltAppServer))
        }
        return result
      })
    )
  })
