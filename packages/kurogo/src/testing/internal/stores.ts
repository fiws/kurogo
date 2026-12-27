import * as Cause from "effect/Cause"
import type * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Scope from "effect/Scope"
import type * as Harness from "../Harness.ts"
import * as Play from "../Play.ts"
import type * as Reporter from "../Reporter.ts"
import * as ServerHarness from "../ServerHarness.ts"
import * as Ast from "./ast.ts"
import * as Classify from "./classify.ts"

/** @internal */
export interface TierBuildRecord {
  readonly tierContexts?: TierContexts | undefined
  readonly appServers?: ReadonlyArray<ServerHarness.AppServer["Service"]> | undefined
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
 * outer-to-inner precedence (so inner wider-tier harnesses still shadow outer
 * narrower-tier harnesses) and narrower-to-wider tier isolation.
 *
 * @internal
 */
export type TierContexts = ReadonlyArray<{
  readonly tier: Harness.Tier
  readonly context: Context.Context<never>
}>

/** @internal */
export const emptyTierContexts: TierContexts = []

/** @internal */
export const addToTierContexts = (
  contexts: TierContexts,
  tier: Harness.Tier,
  added: Context.Context<never>
): TierContexts => [...contexts, { tier, context: added }]

/** @internal */
export const mergeTierContexts = (a: TierContexts, b: TierContexts): TierContexts => [...a, ...b]

/**
 * Merges accumulated ambient contexts in lexical insertion order for all entries
 * with rank `<= TierRank[maxTier]`, ensuring narrower-tier services can never
 * leak into wider-tier harness builds while preserving inner-wins shadowing.
 *
 * @internal
 */
export const mergeTierContextsUpTo = (
  contexts: TierContexts,
  maxTier: Harness.Tier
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
 * Each cache-miss harness build receives a fresh unparented `Layer.MemoMap` so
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
 * `"run"`-tier `BrowserPool` calling `Effect.forkIn(poolScope)` on demand),
 * recursively inspecting nested `Scope.fork` child scopes.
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
    liveClock: Clock.Clock,
    budgetMs: number
  ): Effect.fn.Return<boolean> {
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
    liveClock: Clock.Clock,
    teardownMs: number,
    harnessId?: string | undefined
  ): Effect.fn.Return<Reporter.TestFailure | undefined> {
    const closeFiber = yield* Effect.forkDetach(Effect.exit(Scope.close(scope, exit)))
    const raceResult = yield* Effect.raceFirst(
      Effect.map(Fiber.join(closeFiber), (closeExit) => ({ _tag: "Closed" as const, closeExit })),
      Effect.map(liveClock.sleep(Duration.millis(teardownMs)), () => ({ _tag: "TimedOut" as const }))
    )
    if (raceResult._tag === "TimedOut") {
      yield* Effect.forkDetach(Fiber.interrupt(closeFiber))
      return {
        _tag: "TeardownFailure",
        phase: harnessId !== undefined ? "harness-teardown" : "teardown",
        ...(harnessId !== undefined ? { harnessId } : {}),
        timedOut: true,
        message: `Scope teardown exceeded ${teardownMs}ms${harnessId !== undefined ? ` (${harnessId})` : ""}`
      } satisfies Reporter.TestFailure
    }
    if (Exit.isFailure(raceResult.closeExit)) {
      const squashed = Cause.squash(raceResult.closeExit.cause)
      if (Play.isPlayError(squashed)) {
        return Classify.toPlayStepFailure(squashed, "invariant-check")
      }
      return {
        _tag: "TeardownFailure",
        phase: harnessId !== undefined ? "harness-teardown" : "teardown",
        ...(harnessId !== undefined ? { harnessId } : {}),
        timedOut: false,
        message: Cause.pretty(raceResult.closeExit.cause)
      } satisfies Reporter.TestFailure
    }
    return undefined
  },
  Effect.uninterruptible
)

/** @internal */
export interface HarnessContextResult {
  readonly tierContexts: TierContexts
  readonly appServers: ReadonlyArray<ServerHarness.AppServer["Service"]>
  readonly failure?: Reporter.TestFailure | undefined
  readonly blocked?: boolean | undefined
}

/** @internal */
export interface TierStoreBundle {
  readonly run: TierStore
  readonly matrixRunByKey: ReadonlyMap<string, TierStore>
  readonly suiteByKey: ReadonlyMap<string, TierStore>
  readonly test: TierStore
  readonly attempt: TierStore
}

/** @internal */
export interface HarnessBuildEnv {
  readonly overridesById: ReadonlyMap<
    string,
    { readonly harness: Ast.HarnessInternal; readonly matrixScopeKey: string }
  >
  readonly platformContext: Context.Context<unknown>
  readonly liveClock: Clock.Clock
  readonly defaultTeardownMs: number
  readonly defaultTestTimeoutMs: number
  readonly inlineIds: WeakMap<Ast.HarnessInternal, number>
  readonly nextInlineId: () => number
  readonly overrideIds: WeakMap<Ast.HarnessInternal, number>
  readonly nextOverrideId: () => number
  readonly emit: (event: Reporter.RunnerEvent) => Effect.Effect<void>
  readonly onAppServer: (server: ServerHarness.AppServer["Service"]) => Effect.Effect<void>
}

const firstLineOf = (message: string): string => {
  for (const line of message.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return message
}

const getOverrideSeq = (
  harness: Ast.HarnessInternal,
  overrideIds: WeakMap<Ast.HarnessInternal, number>,
  nextOverrideId: () => number
): number => {
  let seq = overrideIds.get(harness)
  if (seq === undefined) {
    seq = nextOverrideId()
    overrideIds.set(harness, seq)
  }
  return seq
}

const getEffectiveUpstreamKey = (
  rawHarness: Ast.HarnessInternal,
  env: HarnessBuildEnv,
  seen: Set<Ast.HarnessInternal> = new Set()
): string => {
  const ov = env.overridesById.get(rawHarness.id)
  const harness = ov !== undefined ? ov.harness : rawHarness
  const selfTag = ov !== undefined
    ? `${harness.id}~ov#${getOverrideSeq(harness, env.overrideIds, env.nextOverrideId)}`
    : harness.id
  if (seen.has(harness) || harness.upstreams.length === 0) return selfTag
  seen.add(harness)
  const ups = harness.upstreams.map((up) => `${getEffectiveUpstreamKey(up.harness, env, seen)}${up.merge ? "+" : ""}`)
  seen.delete(harness)
  return `${selfTag}(${ups.join(",")})`
}

const getCacheKey = (
  harness: Ast.HarnessInternal,
  isOverridden: boolean,
  effectiveMatrixKey: string,
  env: HarnessBuildEnv,
  upstreamKeys: ReadonlyArray<string>
): string => {
  let baseKey: string
  if (isOverridden) {
    baseKey = `${harness.id}~ov#${getOverrideSeq(harness, env.overrideIds, env.nextOverrideId)}`
  } else if (harness.explicitId) {
    baseKey = harness.id
  } else {
    let seq = env.inlineIds.get(harness)
    if (seq === undefined) {
      seq = env.nextInlineId()
      env.inlineIds.set(harness, seq)
    }
    baseKey = `${harness.id}#${seq}`
  }
  const parts = [baseKey]
  if (harness.tier === "run" && effectiveMatrixKey.length > 0) {
    parts.push(`@${effectiveMatrixKey}`)
  }
  if (upstreamKeys.length > 0) {
    parts.push(`(${upstreamKeys.join(",")})`)
  }
  return parts.join("")
}

/**
 * Builds `rawHarness` at its declared lifecycle tier inside `stores`, keeping
 * ambient services partitioned by tier (so narrower-tier services never leak
 * into wider-tier builds or wider-tier upstreams), isolating matrix-scoped
 * `"run"` harnesses in per-branch stores, and guarding single-flight cache
 * construction with `Effect.uninterruptibleMask`.
 *
 * @internal
 */
export const buildHarnessInStores = (
  rawHarness: Ast.HarnessInternal,
  matrixScopeKey: string,
  stores: TierStoreBundle,
  tierContexts: TierContexts,
  attemptHooksContext: Context.Context<never>,
  env: HarnessBuildEnv,
  suiteBindingKey?: string | undefined,
  suiteBindingKeys?: ReadonlyMap<Ast.HarnessInternal, string> | undefined
): Effect.Effect<HarnessContextResult> =>
  Effect.suspend(() => {
    const ov = env.overridesById.get(rawHarness.id)
    const harness = ov !== undefined ? ov.harness : rawHarness
    const isOverridden = ov !== undefined
    const effectiveMatrixKey = ov !== undefined && ov.matrixScopeKey.length > 0
      ? ov.matrixScopeKey
      : matrixScopeKey
    const resolvedSuiteKey = suiteBindingKey ?? suiteBindingKeys?.get(harness)
    const store: TierStore = harness.tier === "run"
      ? (effectiveMatrixKey.length > 0 ? stores.matrixRunByKey.get(effectiveMatrixKey) ?? stores.run : stores.run)
      : harness.tier === "suite"
      ? (resolvedSuiteKey !== undefined ? stores.suiteByKey.get(resolvedSuiteKey) : undefined) ?? stores.test
      : harness.tier === "test"
      ? stores.test
      : stores.attempt

    const isSharedTier = harness.tier === "run" || harness.tier === "suite"
    const shouldDedupe = harness.tier !== "attempt" || (harness.explicitId && harness.playPreset === undefined)
    const upstreamKeyList = harness.upstreams.map((up) =>
      `${getEffectiveUpstreamKey(up.harness, env)}${up.merge ? "+" : ""}`
    )
    const cacheKey = getCacheKey(harness, isOverridden, effectiveMatrixKey, env, upstreamKeyList)

    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let deferred: Deferred.Deferred<TierBuildRecord> | undefined = undefined

        if (shouldDedupe) {
          const existing = store.entries.get(cacheKey)
          if (existing !== undefined) {
            const record = yield* restore(Deferred.await(existing))
            if (record.failure !== undefined) {
              if (isSharedTier) {
                return {
                  tierContexts: emptyTierContexts,
                  appServers: [],
                  failure: {
                    _tag: "BlockedByHarness",
                    phase: "harness-build",
                    harnessId: harness.id,
                    message: `Blocked by failed ${harness.tier} harness "${harness.id}": ${
                      firstLineOf(record.failure.message)
                    }`
                  },
                  blocked: true
                } satisfies HarnessContextResult
              }
              return {
                tierContexts: emptyTierContexts,
                appServers: [],
                failure: record.failure,
                blocked: false
              } satisfies HarnessContextResult
            }
            const cachedServers = record.appServers ?? []
            for (const srv of cachedServers) {
              yield* restore(env.onAppServer(srv))
            }
            return {
              tierContexts: record.tierContexts ?? emptyTierContexts,
              appServers: cachedServers
            } satisfies HarnessContextResult
          }
          deferred = Deferred.makeUnsafe<TierBuildRecord>()
          store.entries.set(cacheKey, deferred)
        }

        let newlyBuiltAppServer: ServerHarness.AppServer["Service"] | undefined = undefined

        const buildWork = Effect.gen(function*() {
          let mergedUpstreamTierContexts = emptyTierContexts
          let declaredUpstreamsContext = Context.empty()
          let buildTierContexts = tierContexts
          const collectedServers: Array<ServerHarness.AppServer["Service"]> = []

          for (const up of harness.upstreams) {
            const upResult = yield* buildHarnessInStores(
              up.harness,
              effectiveMatrixKey,
              stores,
              buildTierContexts,
              attemptHooksContext,
              env,
              undefined,
              suiteBindingKeys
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
          }

          const buildStartMs = env.liveClock.currentTimeMillisUnsafe()
          const rawBuildTimeoutMs = harness.buildTimeout !== undefined
            ? Duration.toMillis(Duration.fromInputUnsafe(harness.buildTimeout))
            : harness.tier === "attempt" || harness.tier === "test"
            ? env.defaultTestTimeoutMs
            : undefined
          const buildTimeoutMs = rawBuildTimeoutMs !== undefined
            ? rawBuildTimeoutMs + (harness.buildTimeoutGraceMs ?? 0)
            : undefined
          const buildTeardownMs = harness.teardownTimeout !== undefined
            ? Duration.toMillis(Duration.fromInputUnsafe(harness.teardownTimeout))
            : store.teardownBudgetMs

          // Ambient context includes ONLY tiers <= harness.tier plus declared upstream outputs,
          // so narrower-tier services can never leak into wider-tier builds.
          const ambientForTier = Context.merge(
            mergeTierContextsUpTo(buildTierContexts, harness.tier),
            declaredUpstreamsContext
          )

          // Only attempt-tier layers receive per-attempt RunnerHooksRef.
          const effectiveServices = harness.tier === "attempt"
            ? Context.merge(env.platformContext, Context.merge(attemptHooksContext, ambientForTier))
            : Context.merge(env.platformContext, ambientForTier)

          const buildEffect = Layer.buildWithMemoMap(harness.layer, makeBuildMemoMap(store), store.scope).pipe(
            Effect.provideContext(effectiveServices)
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
                        env.liveClock.sleep(Duration.millis(buildTimeoutMs)),
                        () => ({ _tag: "Timeout" as const })
                      )
                    )
                  ).pipe(
                    Effect.onInterrupt(() => interruptWithLiveTimeout(buildFiber, env.liveClock, buildTeardownMs))
                  )
                  if (race._tag === "Timeout") {
                    timedOut = true
                    yield* interruptWithLiveTimeout(buildFiber, env.liveClock, buildTeardownMs)
                    return Exit.fail(undefined)
                  }
                  return race.exit
                })
              )
              : Effect.exit(buildEffect)
          )

          const buildDurationMs = Math.max(0, env.liveClock.currentTimeMillisUnsafe() - buildStartMs)
          const branchMeta = effectiveMatrixKey.length > 0 ? { branch: effectiveMatrixKey } : {}

          if (timedOut) {
            const failure: Reporter.TestFailure = {
              _tag: "HarnessBuildFailure",
              phase: "harness-build",
              harnessId: harness.id,
              tier: harness.tier,
              message: `Harness "${harness.id}" build timed out after ${rawBuildTimeoutMs}ms`
            }
            yield* env.emit({ _tag: "HarnessFailed", harnessId: harness.id, failure, ...branchMeta })
            return {
              tierContexts: emptyTierContexts,
              appServers: collectedServers,
              failure,
              blocked: isSharedTier
            } satisfies HarnessContextResult
          }

          if (Exit.isFailure(buildExit)) {
            if (Cause.hasInterruptsOnly(buildExit.cause)) {
              return yield* Effect.failCause(buildExit.cause as Cause.Cause<never>)
            }
            const failure: Reporter.TestFailure = {
              _tag: "HarnessBuildFailure",
              phase: "harness-build",
              harnessId: harness.id,
              tier: harness.tier,
              message: Cause.pretty(buildExit.cause)
            }
            yield* env.emit({ _tag: "HarnessFailed", harnessId: harness.id, failure, ...branchMeta })
            return {
              tierContexts: emptyTierContexts,
              appServers: collectedServers,
              failure,
              blocked: isSharedTier
            } satisfies HarnessContextResult
          }

          const ownAppServer = Context.getOption(buildExit.value, ServerHarness.AppServer)
          if (Option.isSome(ownAppServer)) {
            collectedServers.push(ownAppServer.value)
            newlyBuiltAppServer = ownAppServer.value
          }

          const resultTierContexts = addToTierContexts(
            mergedUpstreamTierContexts,
            harness.tier,
            buildExit.value
          )

          if (isSharedTier) {
            yield* env.emit({
              _tag: "HarnessBuilt",
              harnessId: harness.id,
              tier: harness.tier,
              durationMs: buildDurationMs,
              ...branchMeta
            })
          }
          return {
            tierContexts: resultTierContexts,
            appServers: collectedServers
          } satisfies HarnessContextResult
        })

        const workExit = yield* Effect.exit(restore(buildWork))

        if (Exit.isFailure(workExit)) {
          if (deferred !== undefined) {
            if (Cause.hasInterruptsOnly(workExit.cause)) {
              store.entries.delete(cacheKey)
              yield* Deferred.failCause(deferred, workExit.cause)
            } else {
              const defectFailure: Reporter.TestFailure = {
                _tag: "HarnessBuildFailure",
                phase: "harness-build",
                harnessId: harness.id,
                tier: harness.tier,
                message: Cause.pretty(workExit.cause)
              }
              yield* Deferred.succeed(deferred, { failure: defectFailure })
            }
          }
          return yield* Effect.failCause(workExit.cause)
        }

        const result = workExit.value
        if (deferred !== undefined) {
          yield* Deferred.succeed(
            deferred,
            result.failure !== undefined
              ? { failure: result.failure }
              : { tierContexts: result.tierContexts, appServers: result.appServers }
          )
        }
        if (newlyBuiltAppServer !== undefined) {
          yield* restore(env.onAppServer(newlyBuiltAppServer))
        }
        return result
      })
    )
  })
