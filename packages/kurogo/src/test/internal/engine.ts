import * as Arbitrary from "effect/Arbitrary"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as Supervisor from "effect/Supervisor"
import type * as TestClock from "effect/testing/TestClock"
import type * as Frame from "../../Frame.ts"
import type * as Page from "../../Page.ts"
import * as Expect from "../../testing/Expect.ts"
import * as Runtime from "../../testing/internal/runtime.ts"
import * as Play from "../../testing/Play.ts"
import * as Assert from "../Assert.ts"
import * as PlayHarness from "../PlayHarness.ts"
import type * as Reporter from "../Reporter.ts"
import * as ServerHarness from "../ServerHarness.ts"
import * as Ast from "./ast.ts"

/** @internal */
export interface ProfileConfigInternal {
  readonly name: string
  readonly tags: ReadonlyArray<string>
  readonly harness?: Ast.HarnessInternal | undefined
  readonly overrides: ReadonlyArray<Ast.HarnessOverrideInternal>
  readonly concurrency?: number | undefined
}

/** @internal */
export interface RunPlanInternal {
  readonly specs: ReadonlyArray<Ast.SpecNode>
  readonly profiles: ReadonlyArray<ProfileConfigInternal>
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy: Ast.ArtifactPolicy
  readonly defaultTimeout: Duration.Input
  readonly defaultTeardownTimeout: Duration.Input
  readonly defaultConcurrency: number
}

/** @internal */
export interface RunOptionsInternal {
  readonly filter?: string | undefined
  readonly tag?: string | undefined
  readonly profile?: string | undefined
  readonly seed?: number | undefined
  readonly forbidOnly?: boolean | undefined
  readonly artifactsDir?: string | undefined
  readonly concurrency?: number | undefined
}

interface EffectiveConfig {
  readonly timeout: Duration.Input
  readonly teardownTimeout: Duration.Input
  readonly retries: number
  readonly retrySchedule?: Schedule.Schedule<unknown, unknown, unknown> | undefined
  readonly tags: ReadonlyArray<string>
  readonly only: boolean
  readonly skipReason?: string | undefined
  readonly skipForTags: ReadonlyArray<{ readonly tag: string; readonly reason: string }>
  readonly concurrency?: number | "sequential" | undefined
  readonly artifacts: Ast.ArtifactPolicy
  readonly allowZeroAssertions: boolean
  readonly detectLeakedFibers: boolean
}

interface SuiteBinding {
  readonly key: string
  readonly harness: Ast.HarnessInternal
}

interface PlannedTest {
  readonly id: string
  readonly profile: string
  readonly path: ReadonlyArray<string>
  readonly name: string
  readonly site: string
  readonly kind: "test" | "prop"
  readonly runTest?: (() => Effect.Effect<unknown, unknown, unknown>) | undefined
  readonly propInputs?: ReadonlyArray<Ast.PropInputValue> | undefined
  readonly propRun?: ((values: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>) | undefined
  readonly propOptions?: Ast.PropNodeOptions | undefined
  readonly harnesses: ReadonlyArray<Ast.HarnessInternal>
  readonly suiteBindings: ReadonlyArray<SuiteBinding>
  readonly config: EffectiveConfig
}

const sanitizePathSegment = (value: string): string =>
  value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "item"

const joinFsPath = (...parts: ReadonlyArray<string>): string =>
  parts.filter((p) => p.length > 0).join("/").replace(/\/+/g, "/")

const formatBlockedOn = (blockedOn: unknown): string => {
  if (blockedOn === undefined) return "external-wait"
  if (blockedOn === Effect.never) return "Effect.never"
  if (Array.isArray(blockedOn)) return `Collection(${blockedOn.length})`
  if (blockedOn instanceof Set) return `FiberSet(${blockedOn.size})`
  if (typeof blockedOn === "object" && blockedOn !== null) {
    const ctorName = (blockedOn as { readonly constructor?: { readonly name?: string } }).constructor?.name
    if (ctorName !== undefined && ctorName.length > 0 && ctorName !== "Object") return ctorName
  }
  return "EffectPrimitive"
}

const coalesceAdjacentPlayPresets = (
  harnesses: ReadonlyArray<Ast.HarnessInternal>
): ReadonlyArray<Ast.HarnessInternal> => {
  const result: Array<Ast.HarnessInternal> = []
  for (const h of harnesses) {
    const prev = result[result.length - 1]
    if (
      prev !== undefined &&
      prev.playPreset !== undefined &&
      h.playPreset !== undefined &&
      prev.upstreams.length === 0 &&
      h.upstreams.length === 0
    ) {
      const mergedConfig = Ast.mergePlayPresetConfig(prev.playPreset, {
        options: h.playPreset.options,
        context: h.playPreset.context,
        artifacts: h.playPreset.artifacts
      })
      const mergedPreset = PlayHarness.open({
        ...mergedConfig.options,
        ...(mergedConfig.context !== undefined ? { context: mergedConfig.context } : {}),
        ...(mergedConfig.artifacts !== undefined ? { artifacts: mergedConfig.artifacts } : {})
      })
      const mergedInternal = Ast.getHarnessInternal(mergedPreset)
      result[result.length - 1] = {
        ...mergedInternal,
        playPreset: mergedConfig
      }
    } else {
      result.push(h)
    }
  }
  return result
}

const flattenSpecs = (
  profile: ProfileConfigInternal,
  nodes: ReadonlyArray<Ast.SpecNode>,
  baseConfig: EffectiveConfig
): { readonly tests: Array<PlannedTest>; readonly hasOnly: boolean } => {
  const tests: Array<PlannedTest> = []
  let hasOnly = false
  let suiteProvideCounter = 0
  let testCounter = 0

  const visit = (
    node: Ast.SpecNode,
    path: ReadonlyArray<string>,
    harnesses: ReadonlyArray<Ast.HarnessInternal>,
    suiteBindings: ReadonlyArray<SuiteBinding>,
    cfg: EffectiveConfig
  ): void => {
    switch (node._tag) {
      case "Suite": {
        const nextPath = node.name.length > 0 ? [...path, node.name] : path
        const opts = node.options
        let nextCfg = cfg
        if (opts !== undefined) {
          if (opts.only === true) hasOnly = true
          nextCfg = {
            ...cfg,
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
            ...(opts.teardownTimeout !== undefined ? { teardownTimeout: opts.teardownTimeout } : {}),
            ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
            ...(opts.tags !== undefined ? { tags: [...cfg.tags, ...opts.tags] } : {}),
            ...(opts.concurrency !== undefined && opts.concurrency !== "inherit"
              ? { concurrency: opts.concurrency }
              : {}),
            ...(opts.artifacts !== undefined ? { artifacts: opts.artifacts } : {}),
            ...(opts.skip !== undefined && cfg.skipReason === undefined ? { skipReason: opts.skip } : {}),
            only: cfg.only || opts.only === true
          }
        }
        for (const child of node.children) {
          visit(child, nextPath, harnesses, suiteBindings, nextCfg)
        }
        return
      }
      case "Provide": {
        const nextHarnesses = [...harnesses, node.harness]
        const nextSuiteBindings = node.harness.tier === "suite"
          ? [...suiteBindings, { key: `suite#${++suiteProvideCounter}:${node.harness.id}`, harness: node.harness }]
          : suiteBindings
        visit(node.child, path, nextHarnesses, nextSuiteBindings, cfg)
        return
      }
      case "Matrix": {
        for (const [entryName, entryHarness] of node.entries) {
          const branchTag = `${node.tagPrefix}:${entryName}`
          const branchPath = [...path, `[${entryName}]`]
          const nextHarnesses = [...harnesses, entryHarness]
          const nextSuiteBindings = entryHarness.tier === "suite"
            ? [...suiteBindings, { key: `suite#${++suiteProvideCounter}:${entryHarness.id}`, harness: entryHarness }]
            : suiteBindings
          visit(
            node.child,
            branchPath,
            nextHarnesses,
            nextSuiteBindings,
            { ...cfg, tags: [...cfg.tags, branchTag] }
          )
        }
        return
      }
      case "Transform": {
        const t = node.transform
        let nextCfg = cfg
        switch (t._tag) {
          case "Timeout":
            nextCfg = { ...cfg, timeout: t.duration }
            break
          case "TeardownTimeout":
            nextCfg = { ...cfg, teardownTimeout: t.duration }
            break
          case "Retry":
            nextCfg = {
              ...cfg,
              ...(t.count !== undefined ? { retries: t.count } : {}),
              ...(t.schedule !== undefined ? { retrySchedule: t.schedule } : {})
            }
            break
          case "Tag":
            nextCfg = { ...cfg, tags: [...cfg.tags, ...t.tags] }
            break
          case "Only":
            hasOnly = true
            nextCfg = { ...cfg, only: true }
            break
          case "Skip":
            nextCfg = cfg.skipReason === undefined ? { ...cfg, skipReason: t.reason } : cfg
            break
          case "SkipForTag":
            nextCfg = { ...cfg, skipForTags: [...cfg.skipForTags, { tag: t.tag, reason: t.reason }] }
            break
          case "SkipIf":
            if (cfg.skipReason === undefined && t.predicate()) {
              nextCfg = { ...cfg, skipReason: t.reason }
            }
            break
          case "Concurrency":
            nextCfg = { ...cfg, concurrency: t.mode }
            break
          case "Artifacts":
            nextCfg = { ...cfg, artifacts: t.policy }
            break
          case "AllowZeroAssertions":
            nextCfg = { ...cfg, allowZeroAssertions: true }
            break
          case "DetectLeakedFibers":
            nextCfg = { ...cfg, detectLeakedFibers: t.enabled }
            break
        }
        visit(node.child, path, harnesses, suiteBindings, nextCfg)
        return
      }
      case "Test":
      case "Prop": {
        const opts = node.options
        if (opts?.only === true) hasOnly = true
        const combinedTags = [...cfg.tags, ...(opts?.tags ?? [])]
        const tagSkip = cfg.skipForTags.find((entry) => combinedTags.includes(entry.tag))
        const skipReason = cfg.skipReason ?? opts?.skip ?? tagSkip?.reason
        const effective: EffectiveConfig = {
          ...cfg,
          ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
          ...(opts?.teardownTimeout !== undefined ? { teardownTimeout: opts.teardownTimeout } : {}),
          ...(opts?.retries !== undefined ? { retries: opts.retries } : {}),
          ...(opts?.retrySchedule !== undefined ? { retrySchedule: opts.retrySchedule } : {}),
          tags: combinedTags,
          only: cfg.only || opts?.only === true,
          ...(skipReason !== undefined ? { skipReason } : {}),
          ...(opts?.artifacts !== undefined ? { artifacts: opts.artifacts } : {}),
          allowZeroAssertions: cfg.allowZeroAssertions || opts?.allowZeroAssertions === true,
          detectLeakedFibers: opts?.detectLeakedFibers ?? cfg.detectLeakedFibers
        }

        const coalesced = coalesceAdjacentPlayPresets(harnesses)
        const testPath = [...path, node.name]
        const id = `${profile.name}#${++testCounter}`

        if (node._tag === "Test") {
          tests.push({
            id,
            profile: profile.name,
            path: testPath,
            name: node.name,
            site: node.site,
            kind: "test",
            runTest: node.run,
            harnesses: coalesced,
            suiteBindings,
            config: effective
          })
        } else {
          tests.push({
            id,
            profile: profile.name,
            path: testPath,
            name: node.name,
            site: node.site,
            kind: "prop",
            propInputs: node.inputs,
            propRun: node.run,
            propOptions: node.options,
            harnesses: coalesced,
            suiteBindings,
            config: effective
          })
        }
        return
      }
    }
  }

  const rootHarnesses: Array<Ast.HarnessInternal> = profile.harness !== undefined ? [profile.harness] : []
  const profileBaseConfig: EffectiveConfig = {
    ...baseConfig,
    tags: [...baseConfig.tags, ...profile.tags],
    ...(profile.concurrency !== undefined ? { concurrency: profile.concurrency } : {})
  }

  for (const node of nodes) {
    visit(node, [], rootHarnesses, [], profileBaseConfig)
  }

  return { tests, hasOnly }
}

const collectAllHarnesses = (harnesses: ReadonlyArray<Ast.HarnessInternal>): Array<Ast.HarnessInternal> => {
  const out: Array<Ast.HarnessInternal> = []
  const seen = new Set<Ast.HarnessInternal>()
  const walk = (h: Ast.HarnessInternal) => {
    if (seen.has(h)) return
    seen.add(h)
    for (const up of h.upstreams) walk(up)
    out.push(h)
  }
  for (const h of harnesses) walk(h)
  return out
}

const detectClockConflict = (harnesses: ReadonlyArray<Ast.HarnessInternal>): string | undefined => {
  const all = collectAllHarnesses(harnesses)
  const virtualH = all.find((h) => h.clock === "virtual")
  const liveH = all.find((h) => h.clock === "live")
  if (virtualH !== undefined && liveH !== undefined) {
    return `Clock conflict: virtual harness "${virtualH.id}" cannot run with live harness "${liveH.id}"`
  }
  return undefined
}

const hasVirtualClockHarness = (harnesses: ReadonlyArray<Ast.HarnessInternal>): boolean =>
  collectAllHarnesses(harnesses).some((h) => h.isTestClock === true || h.clock === "virtual")

const classifyCause = (
  cause: Cause.Cause<unknown>,
  phase: Reporter.FailurePhase
): Reporter.TestFailure => {
  const failOpt = Cause.findErrorOption(cause)
  if (Option.isSome(failOpt)) {
    const err = failOpt.value
    if (Assert.isAssertionFailure(err)) {
      return {
        _tag: "AssertionFailure",
        phase,
        operator: err.operator,
        ...(err.label !== undefined ? { label: err.label } : {}),
        expected: err.expected,
        actual: err.actual,
        ...(err.diff !== undefined ? { diff: err.diff } : {}),
        ...(err.callSite !== undefined ? { callSite: err.callSite } : {}),
        message: err.message
      }
    }
    if (Play.isPlayError(err)) {
      return {
        _tag: "PlayStepFailure",
        phase,
        stepIndex: err.stepIndex,
        stepLabel: err.stepLabel,
        transcript: [...err.transcript],
        pendingRequests: [...err.pendingRequests],
        pageErrors: [...err.pageErrors],
        consoleErrors: [...err.consoleErrors],
        message: err.message
      }
    }
    if (Expect.isAssertionError(err)) {
      return {
        _tag: "AssertionFailure",
        phase,
        operator: err.assertion,
        ...(err.description !== undefined ? { label: err.description } : {}),
        expected: err.expected,
        actual: err.actual ?? "<unavailable>",
        message: err.message
      }
    }
    if (err instanceof ServerHarness.ServerStartupError) {
      return {
        _tag: "HarnessCrashed",
        phase: "execution",
        harnessId: err.id,
        message: err.message
      }
    }
    const tag = Predicate.hasProperty(err, "_tag") && typeof err._tag === "string" ? err._tag : undefined
    return {
      _tag: "UnexpectedDomainError",
      phase,
      ...(tag !== undefined ? { tag } : {}),
      message: Runtime.formatUnknown(err)
    }
  }

  const squashed = Cause.squash(cause)
  if (Play.isPlayError(squashed)) {
    return {
      _tag: "PlayStepFailure",
      phase,
      stepIndex: squashed.stepIndex,
      stepLabel: squashed.stepLabel,
      transcript: [...squashed.transcript],
      pendingRequests: [...squashed.pendingRequests],
      pageErrors: [...squashed.pageErrors],
      consoleErrors: [...squashed.consoleErrors],
      message: squashed.message
    }
  }
  return {
    _tag: "DefectFailure",
    phase,
    message: Cause.pretty(cause)
  }
}

interface TierBuildRecord {
  readonly context?: Context.Context<never> | undefined
  readonly failure?: Reporter.TestFailure | undefined
  readonly reportedAsPrimary: boolean
}

interface TierStore {
  readonly tier: Ast.Tier
  readonly scope: Scope.Closeable
  readonly memoMap: Layer.MemoMap
  readonly entries: Map<string, Deferred.Deferred<TierBuildRecord>>
  readonly teardownBudgetMs: number
}

const makeTierStore = (
  tier: Ast.Tier,
  parentMemoMap: Layer.MemoMap | undefined,
  teardownBudgetMs: number
): TierStore => ({
  tier,
  scope: Scope.makeUnsafe(),
  memoMap: parentMemoMap !== undefined
    ? Layer.forkMemoMapUnsafe(parentMemoMap)
    : Effect.runSync(Layer.makeMemoMap),
  entries: new Map(),
  teardownBudgetMs
})

const closeScopeWithLiveTimeout = (
  scope: Scope.Closeable,
  exit: Exit.Exit<unknown, unknown>,
  liveClock: Clock.Clock,
  teardownMs: number,
  harnessId?: string | undefined
): Effect.Effect<Reporter.TestFailure | undefined> =>
  Effect.uninterruptible(
    Effect.gen(function*() {
      const closeFiber = yield* Effect.forkDetach(Effect.exit(Scope.close(scope, exit)))
      const raceResult = yield* Effect.raceFirst(
        Effect.map(Fiber.join(closeFiber), (closeExit) => ({ _tag: "Closed" as const, closeExit })),
        Effect.map(liveClock.sleep(Duration.millis(teardownMs)), () => ({ _tag: "TimedOut" as const }))
      )
      if (raceResult._tag === "TimedOut") {
        yield* Fiber.interrupt(closeFiber).pipe(Effect.forkDetach)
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
          return classifyCause(raceResult.closeExit.cause, "invariant-check")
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
    })
  )

interface HarnessContextResult {
  readonly context: Context.Context<never>
  readonly failure?: Reporter.TestFailure | undefined
  readonly blocked?: boolean | undefined
}

class PropertyFalsifiedSentinel {
  readonly runs: number
  readonly shrinks: number
  readonly replay?: string | undefined
  readonly message: string
  constructor(fields: {
    readonly runs: number
    readonly shrinks: number
    readonly replay?: string | undefined
    readonly message: string
  }) {
    this.runs = fields.runs
    this.shrinks = fields.shrinks
    this.replay = fields.replay
    this.message = fields.message
  }
}

const matchesFilter = (test: PlannedTest, filter: string | undefined): boolean => {
  if (filter === undefined || filter.trim().length === 0) return true
  const haystack = `${test.profile} ${test.path.join(" > ")}`.toLowerCase()
  return haystack.includes(filter.trim().toLowerCase())
}

const matchesTag = (test: PlannedTest, tagFilter: string | undefined): boolean => {
  if (tagFilter === undefined || tagFilter.trim().length === 0) return true
  return test.config.tags.includes(tagFilter.trim())
}

const compileArbitraryInput = (input: Ast.PropInputValue): Arbitrary.Arbitrary<unknown> =>
  Arbitrary.isArbitrary(input) ? input : Arbitrary.schema(input)

/** @internal */
export const executePlan = Effect.fnUntraced(function*(
  plan: RunPlanInternal,
  options: RunOptionsInternal,
  emit: (event: Reporter.RunnerEvent) => Effect.Effect<void>
): Effect.fn.Return<Reporter.RunReport, never, unknown> {
  const platformContext = yield* Effect.context<unknown>()
  const liveClock = yield* Clock.Clock
  const fsOption = Context.getOption(platformContext, FileSystem.FileSystem)
  const runStartMs = liveClock.currentTimeMillisUnsafe()

  const activeProfiles = options.profile !== undefined
    ? plan.profiles.filter((p) => p.name === options.profile)
    : plan.profiles

  const baseConfig: EffectiveConfig = {
    timeout: plan.defaultTimeout,
    teardownTimeout: plan.defaultTeardownTimeout,
    retries: 0,
    tags: [],
    only: false,
    skipForTags: [],
    artifacts: plan.defaultArtifactPolicy,
    allowZeroAssertions: false,
    detectLeakedFibers: true
  }

  const preRunFailures: Array<Reporter.TestFailure> = []
  const teardownFailures: Array<Reporter.TestFailure> = []
  const allPlannedByProfile: Array<{
    readonly profile: ProfileConfigInternal
    readonly tests: ReadonlyArray<PlannedTest>
  }> = []

  let anyOnly = false
  for (const profile of activeProfiles) {
    const flattened = flattenSpecs(profile, plan.specs, baseConfig)
    if (flattened.hasOnly) anyOnly = true
    allPlannedByProfile.push({ profile, tests: flattened.tests })
  }

  if (options.forbidOnly === true && anyOnly) {
    const focused = allPlannedByProfile.flatMap((entry) =>
      entry.tests.filter((t) => t.config.only).map((t) => `${t.profile}: ${t.path.join(" > ")} (${t.site})`)
    )
    preRunFailures.push({
      _tag: "PreRunViolation",
      phase: "pre-run",
      message: `--forbid-only rejected ${focused.length} focused test(s):\n${focused.map((f) => `  - ${f}`).join("\n")}`
    })
  }

  const filteredByProfile = allPlannedByProfile.map(({ profile, tests }) => ({
    profile,
    tests: tests.filter((t) => {
      if (anyOnly && !t.config.only) return false
      if (!matchesFilter(t, options.filter)) return false
      if (!matchesTag(t, options.tag)) return false
      return true
    })
  }))

  const totalTests = filteredByProfile.reduce((sum, entry) => sum + entry.tests.length, 0)
  const profileNames = filteredByProfile.map((entry) => entry.profile.name)

  yield* emit({ _tag: "RunStarted", totalTests, profiles: profileNames })

  if (preRunFailures.length > 0) {
    const report: Reporter.RunReport = {
      passed: 0,
      failed: 0,
      skipped: 0,
      blocked: 0,
      total: totalTests,
      durationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - runStartMs),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      preRunFailures,
      teardownFailures: [],
      results: []
    }
    yield* emit({ _tag: "RunFinished", report })
    return report
  }

  const allResults: Array<Reporter.TestResult> = []
  const artifactsRoot = options.artifactsDir ?? plan.artifactsDir

  for (const { profile, tests } of filteredByProfile) {
    const overridesById = new Map<string, Ast.HarnessInternal>()
    for (const ov of profile.overrides) {
      overridesById.set(ov.targetId, ov.replacement)
    }

    const defaultTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultTeardownTimeout))
    const runStore = makeTierStore("run", undefined, defaultTeardownMs)
    const workerStore = makeTierStore("worker", runStore.memoMap, defaultTeardownMs)
    const suiteStores = new Map<string, { readonly store: TierStore; remaining: number }>()
    const semaphores = new Map<string, Semaphore.Semaphore>()

    // Initialize reference-counted suite stores & bounded resource semaphores
    for (const test of tests) {
      if (test.config.skipReason !== undefined) continue
      for (const sb of test.suiteBindings) {
        const existing = suiteStores.get(sb.key)
        if (existing !== undefined) {
          existing.remaining += 1
        } else {
          const tdMs = sb.harness.teardownTimeout !== undefined
            ? Duration.toMillis(Duration.fromInputUnsafe(sb.harness.teardownTimeout))
            : defaultTeardownMs
          suiteStores.set(sb.key, {
            store: makeTierStore("suite", workerStore.memoMap, tdMs),
            remaining: 1
          })
        }
      }
      for (const h of collectAllHarnesses(test.harnesses)) {
        const resolved = overridesById.get(h.id) ?? h
        if (resolved.capacity._tag !== "Unbounded" && !semaphores.has(resolved.id)) {
          const permits = resolved.capacity._tag === "Exclusive" ? 1 : Math.max(1, resolved.capacity.permits)
          semaphores.set(resolved.id, Semaphore.makeUnsafe(permits))
        }
      }
    }

    const buildHarnessInStores = (
      rawHarness: Ast.HarnessInternal,
      stores: {
        readonly run: TierStore
        readonly worker: TierStore
        readonly suiteById: ReadonlyMap<string, TierStore>
        readonly test: TierStore
        readonly attempt: TierStore
      },
      extraContext: Context.Context<never>
    ): Effect.Effect<HarnessContextResult> =>
      Effect.suspend(() => {
        const harness = overridesById.get(rawHarness.id) ?? rawHarness
        const store: TierStore = harness.tier === "run"
          ? stores.run
          : harness.tier === "worker"
          ? stores.worker
          : harness.tier === "suite"
          ? stores.suiteById.get(harness.id) ?? stores.worker
          : harness.tier === "test"
          ? stores.test
          : stores.attempt

        return Effect.gen(function*() {
          // For run/worker/suite/test tiers, single-flight cache by harness.id
          const canCache = harness.tier !== "attempt"
          let deferred: Deferred.Deferred<TierBuildRecord> | undefined = undefined

          if (canCache) {
            const existing = store.entries.get(harness.id)
            if (existing !== undefined) {
              const record = yield* Deferred.await(existing)
              if (record.failure !== undefined) {
                return {
                  context: Context.empty(),
                  failure: {
                    _tag: "BlockedByHarness",
                    phase: "harness-build",
                    harnessId: harness.id,
                    message: `Blocked by failed ${harness.tier} harness "${harness.id}": ${record.failure.message}`
                  },
                  blocked: true
                } satisfies HarnessContextResult
              }
              return { context: record.context ?? Context.empty() } satisfies HarnessContextResult
            }
            deferred = Deferred.makeUnsafe<TierBuildRecord>()
            store.entries.set(harness.id, deferred)
          }

          // Keep declared upstream outputs strictly separate from per-attempt extraContext
          // so run/worker/suite/test tier caches never capture an earlier attempt's RunnerHooksRef.
          let declaredUpstreamsContext = Context.empty()
          let buildInputContext = canCache ? Context.empty() : extraContext

          for (const up of harness.upstreams) {
            const upResult = yield* buildHarnessInStores(up, stores, buildInputContext)
            if (upResult.failure !== undefined) {
              if (deferred !== undefined) {
                yield* Deferred.succeed(deferred, { failure: upResult.failure, reportedAsPrimary: true })
              }
              return upResult
            }
            declaredUpstreamsContext = Context.merge(declaredUpstreamsContext, upResult.context)
            buildInputContext = Context.merge(buildInputContext, upResult.context)
          }

          const buildStartMs = liveClock.currentTimeMillisUnsafe()
          const buildTimeoutMs = harness.buildTimeout !== undefined
            ? Duration.toMillis(Duration.fromInputUnsafe(harness.buildTimeout))
            : undefined

          const buildEffect = Layer.buildWithMemoMap(harness.layer, store.memoMap, store.scope).pipe(
            Effect.provideContext(
              Context.merge(platformContext as Context.Context<never>, buildInputContext) as unknown as Context.Context<
                unknown
              >
            ),
            Effect.provideService(Runtime.LiveClockRef, liveClock)
          )

          const buildExit = yield* (
            buildTimeoutMs !== undefined
              ? Effect.gen(function*() {
                const buildFiber = yield* Effect.forkDetach(Effect.exit(buildEffect))
                const race = yield* Effect.raceFirst(
                  Effect.map(Fiber.join(buildFiber), (ex) => ({ _tag: "Done" as const, exit: ex })),
                  Effect.map(liveClock.sleep(Duration.millis(buildTimeoutMs)), () => ({ _tag: "Timeout" as const }))
                )
                if (race._tag === "Timeout") {
                  yield* Fiber.interrupt(buildFiber)
                  return Exit.fail(new Error(`Harness "${harness.id}" build timed out after ${buildTimeoutMs}ms`))
                }
                return race.exit
              })
              : Effect.exit(buildEffect)
          )

          const buildDurationMs = Math.max(0, liveClock.currentTimeMillisUnsafe() - buildStartMs)

          if (Exit.isFailure(buildExit)) {
            const failure: Reporter.TestFailure = {
              _tag: "HarnessBuildFailure",
              phase: "harness-build",
              harnessId: harness.id,
              tier: harness.tier,
              message: Cause.pretty(buildExit.cause)
            }
            yield* emit({ _tag: "HarnessFailed", profile: profile.name, harnessId: harness.id, failure })
            if (deferred !== undefined) {
              yield* Deferred.succeed(deferred, { failure, reportedAsPrimary: true })
            }
            return { context: Context.empty(), failure, blocked: harness.tier !== "attempt" }
          }

          const ownOutput = Context.merge(declaredUpstreamsContext, buildExit.value)
          if (harness.tier === "run" || harness.tier === "worker" || harness.tier === "suite") {
            yield* emit({
              _tag: "HarnessBuilt",
              profile: profile.name,
              harnessId: harness.id,
              tier: harness.tier,
              durationMs: buildDurationMs
            })
          }
          if (deferred !== undefined) {
            yield* Deferred.succeed(deferred, { context: ownOutput, reportedAsPrimary: false })
          }
          return { context: ownOutput }
        })
      })

    const runSingleTest = Effect.fnUntraced(function*(planned: PlannedTest): Effect.fn.Return<Reporter.TestResult> {
      if (planned.config.skipReason !== undefined) {
        const skippedResult: Reporter.TestResult = {
          id: planned.id,
          profile: planned.profile,
          path: [...planned.path],
          name: planned.name,
          tags: [...planned.config.tags],
          site: planned.site,
          status: "skipped",
          attempts: 0,
          durationMs: 0,
          assertionCount: 0,
          skipReason: planned.config.skipReason,
          steps: [],
          artifacts: []
        }
        yield* emit({ _tag: "TestFinished", result: skippedResult })
        return skippedResult
      }

      const clockConflict = detectClockConflict(planned.harnesses)
      if (clockConflict !== undefined) {
        const conflictResult: Reporter.TestResult = {
          id: planned.id,
          profile: planned.profile,
          path: [...planned.path],
          name: planned.name,
          tags: [...planned.config.tags],
          site: planned.site,
          status: "failed",
          attempts: 0,
          durationMs: 0,
          assertionCount: 0,
          failure: {
            _tag: "PreRunViolation",
            phase: "pre-run",
            message: clockConflict
          },
          steps: [],
          artifacts: []
        }
        yield* emit({ _tag: "TestFinished", result: conflictResult })
        return conflictResult
      }

      const suiteById = new Map<string, TierStore>()
      for (const sb of planned.suiteBindings) {
        const entry = suiteStores.get(sb.key)
        if (entry !== undefined) {
          suiteById.set(sb.harness.id, entry.store)
        }
      }

      const testTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.teardownTimeout))
      const testStore = makeTierStore("test", workerStore.memoMap, testTeardownMs)
      const testStartMs = liveClock.currentTimeMillisUnsafe()

      // Canonical sorted semaphore keys to acquire bounded pool permits deadlock-free
      const requiredSemaphoreIds = Array.from(
        new Set(
          collectAllHarnesses(planned.harnesses)
            .map((h) => (overridesById.get(h.id) ?? h))
            .filter((h) => h.capacity._tag !== "Unbounded")
            .map((h) => h.id)
        )
      ).sort()

      const withPoolPermits = <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
        let wrapped = eff
        for (let i = requiredSemaphoreIds.length - 1; i >= 0; i--) {
          const sem = semaphores.get(requiredSemaphoreIds[i])
          if (sem !== undefined) {
            wrapped = sem.withPermits(1)(wrapped)
          }
        }
        return wrapped
      }

      const maxAttempts = Math.max(1, planned.config.retries + 1)
      let attemptNumber = 0
      let finalStatus: Reporter.TestResult["status"] = "failed"
      let finalFailure: Reporter.TestFailure | undefined = undefined
      let finalSteps: Array<Reporter.StepNode> = []
      let finalArtifacts: Array<Reporter.ArtifactRef> = []
      let finalAssertions = 0

      try {
        while (attemptNumber < maxAttempts) {
          attemptNumber += 1
          yield* emit({
            _tag: "TestStarted",
            id: planned.id,
            profile: planned.profile,
            path: planned.path,
            attempt: attemptNumber
          })

          const attemptResult = yield* withPoolPermits(
            Effect.gen(function*() {
              const attemptStore = makeTierStore("attempt", testStore.memoMap, testTeardownMs)
              const rootSteps: Array<Reporter.StepNode> = []
              const stepStack: Array<Array<Reporter.StepNode>> = [rootSteps]
              const artifacts: Array<Reporter.ArtifactRef> = []
              let assertionCount = 0
              let nextOpId = 0
              const pendingOps = new Map<
                number,
                { readonly kind: "play-step"; readonly label: string; readonly callSite: string }
              >()
              let activeStepLabel: string | undefined = undefined

              const writeArtifact = (
                name: string,
                mediaType: string,
                data: Uint8Array | string
              ): Effect.Effect<void> =>
                Effect.gen(function*() {
                  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data
                  let writtenPath: string | undefined = undefined
                  if (artifactsRoot !== undefined && Option.isSome(fsOption)) {
                    const fs = fsOption.value
                    const dir = joinFsPath(
                      artifactsRoot,
                      sanitizePathSegment(planned.profile),
                      ...planned.path.map(sanitizePathSegment),
                      `attempt-${attemptNumber}`
                    )
                    const filePath = joinFsPath(dir, sanitizePathSegment(name))
                    yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.catchCause(() => Effect.void))
                    yield* fs.writeFile(filePath, bytes).pipe(Effect.catchCause(() => Effect.void))
                    writtenPath = filePath
                  }
                  artifacts.push({
                    name,
                    mediaType,
                    ...(writtenPath !== undefined ? { path: writtenPath } : {}),
                    bytes: bytes.byteLength
                  })
                })

              let appServerForArtifacts: ServerHarness.AppServer["Service"] | undefined = undefined

              const hooks: Runtime.RunnerHooks = {
                withStep: <A, E, R>(
                  meta: {
                    readonly kind: Runtime.RunnerStepKind
                    readonly label: string
                    readonly callSite?: string | undefined
                  },
                  effect: Effect.Effect<A, E, R>
                ): Effect.Effect<A, E, R> =>
                  Effect.suspend(() => {
                    const children: Array<Reporter.StepNode> = []
                    const parentBucket = stepStack[stepStack.length - 1]
                    const prevLabel = activeStepLabel
                    activeStepLabel = meta.label
                    stepStack.push(children)
                    const start = liveClock.currentTimeMillisUnsafe()
                    return Effect.exit(effect).pipe(
                      Effect.flatMap((exit) => {
                        stepStack.pop()
                        activeStepLabel = prevLabel
                        const durationMs = Math.max(0, liveClock.currentTimeMillisUnsafe() - start)
                        const status: Reporter.StepNode["status"] = Exit.isSuccess(exit)
                          ? "passed"
                          : Cause.hasInterruptsOnly(exit.cause)
                          ? "interrupted"
                          : "failed"
                        parentBucket.push({
                          kind: meta.kind,
                          label: meta.label,
                          status,
                          durationMs,
                          ...(meta.callSite !== undefined ? { callSite: meta.callSite } : {}),
                          children
                        })
                        return exit
                      })
                    )
                  }),
                onPlayStep: (record, callSite) => {
                  const bucket = stepStack[stepStack.length - 1]
                  bucket.push({
                    kind: "play",
                    label: record.label,
                    status: record.status,
                    durationMs: record.durationMs,
                    ...(callSite !== undefined ? { callSite } : {}),
                    children: []
                  })
                },
                trackPendingOp: (kind, label, callSite) => {
                  const id = ++nextOpId
                  pendingOps.set(id, { kind, label, callSite })
                  return id
                },
                settlePendingOp: (id) => {
                  pendingOps.delete(id)
                },
                recordCheck: () => {
                  assertionCount += 1
                },
                onPlayFailure: Effect.fnUntraced(function*(ctx, page: Page.Page, _frame: Frame.Frame) {
                  const policy = planned.config.artifacts
                  const shouldCapture = policy === "always" ||
                    policy === "on-failure" ||
                    (policy === "on-retry" && attemptNumber > 1)
                  if (!shouldCapture) return

                  const shotExit = yield* Effect.exit(page.screenshot())
                  if (Exit.isSuccess(shotExit) && shotExit.value instanceof Uint8Array) {
                    yield* writeArtifact("failure-screenshot.png", "image/png", shotExit.value)
                  }

                  const domExit = yield* Effect.exit(page.content)
                  if (Exit.isSuccess(domExit) && typeof domExit.value === "string") {
                    yield* writeArtifact("failure-dom.html", "text/html", domExit.value)
                  }

                  const serverLogs = appServerForArtifacts !== undefined
                    ? yield* appServerForArtifacts.recentLogs.pipe(Effect.catchCause(() => Effect.succeed([])))
                    : []

                  const diagnostics = {
                    stepIndex: ctx.stepIndex,
                    stepLabel: ctx.stepLabel,
                    transcript: ctx.transcript,
                    pendingRequests: ctx.pendingRequests,
                    pageErrors: ctx.pageErrors,
                    consoleErrors: ctx.consoleErrors,
                    ...(serverLogs.length > 0 ? { serverLogs } : {})
                  }
                  yield* writeArtifact(
                    "failure-diagnostics.json",
                    "application/json",
                    JSON.stringify(diagnostics, null, 2)
                  )
                }),
                attachArtifact: writeArtifact
              }

              // Inject RunnerHooksRef before building attempt harnesses (so Play.open sees hooks!)
              let attemptContext = Context.make(Runtime.RunnerHooksRef, hooks).pipe(
                Context.add(Runtime.LiveClockRef, liveClock)
              ) as Context.Context<never>

              let buildFailure: Reporter.TestFailure | undefined = undefined
              let isBlocked = false

              for (const h of planned.harnesses) {
                const res = yield* buildHarnessInStores(
                  h,
                  {
                    run: runStore,
                    worker: workerStore,
                    suiteById,
                    test: testStore,
                    attempt: attemptStore
                  },
                  attemptContext
                )
                if (res.failure !== undefined) {
                  buildFailure = res.failure
                  isBlocked = res.blocked === true
                  break
                }
                attemptContext = Context.merge(attemptContext, res.context)
              }

              if (buildFailure !== undefined) {
                yield* closeScopeWithLiveTimeout(attemptStore.scope, Exit.void, liveClock, testTeardownMs)
                return {
                  status: (isBlocked ? "blocked" : "failed") as Reporter.TestResult["status"],
                  failure: buildFailure,
                  steps: rootSteps,
                  artifacts,
                  assertionCount
                }
              }

              const appServerOpt = Context.getOption(attemptContext, ServerHarness.AppServer)
              if (Option.isSome(appServerOpt)) {
                appServerForArtifacts = appServerOpt.value
              }

              const isVirtual = hasVirtualClockHarness(planned.harnesses)
              const activeClock = Context.get(attemptContext, Clock.Clock)
              const activeTestClock: TestClock.TestClock | undefined = isVirtual &&
                  Predicate.hasProperty(activeClock, "stateUnsafe") &&
                  typeof (activeClock as { readonly stateUnsafe?: unknown }).stateUnsafe === "function"
                ? (activeClock as TestClock.TestClock)
                : undefined

              // Per-attempt Supervisor: tracks live fibers, detects leaked fibers,
              // detects TestClock deadlocks and untracked live waits in virtual mode.
              const liveFibers = new Set<Fiber.Fiber<unknown, unknown>>()
              const blockedMap = new Map<Fiber.Fiber<unknown, unknown>, unknown>()
              let liveWaitFiberId: string | undefined = undefined

              const supervisor: Supervisor.Supervisor = {
                onStart: (fiber) => {
                  liveFibers.add(fiber)
                },
                onEnd: (fiber) => {
                  liveFibers.delete(fiber)
                  blockedMap.delete(fiber)
                },
                onBlock: (fiber, blockedOn) => {
                  blockedMap.set(fiber, blockedOn)
                  if (
                    activeTestClock !== undefined &&
                    blockedOn === undefined &&
                    liveWaitFiberId === undefined &&
                    fiber.getRef(Clock.Clock) === activeTestClock
                  ) {
                    liveWaitFiberId = String(fiber.id)
                  }
                },
                onUnblock: (fiber) => {
                  blockedMap.delete(fiber)
                }
              }

              const bodyScope = Scope.makeUnsafe()
              const fullContext = Context.merge(
                platformContext as Context.Context<never>,
                attemptContext.pipe(
                  Context.add(Runtime.RunnerHooksRef, hooks),
                  Context.add(Runtime.LiveClockRef, liveClock),
                  Context.add(Scope.Scope, bodyScope)
                )
              )

              const runBodyEffect: Effect.Effect<unknown, unknown, unknown> = planned.kind === "test"
                ? Effect.suspend(() => planned.runTest!())
                : Effect.gen(function*() {
                  const compiled = (planned.propInputs ?? []).map(compileArbitraryInput)
                  const combined = Arbitrary.all(compiled)
                  const propOpts = planned.propOptions
                  const checkOptions: Arbitrary.CheckOptions = {
                    ...(propOpts?.runs !== undefined ? { runs: propOpts.runs } : {}),
                    ...(propOpts?.seed !== undefined
                      ? { seed: propOpts.seed }
                      : options.seed !== undefined
                      ? { seed: options.seed }
                      : {}),
                    ...(propOpts?.maxShrinks !== undefined ? { maxShrinks: propOpts.maxShrinks } : {}),
                    ...(propOpts?.maxDiscards !== undefined ? { maxDiscards: propOpts.maxDiscards } : {}),
                    ...(propOpts?.size !== undefined ? { size: propOpts.size } : {}),
                    ...(propOpts?.replay !== undefined ? { replay: propOpts.replay } : {})
                  }

                  const result = yield* Arbitrary.checkEffect(
                    combined,
                    (values) =>
                      Effect.scoped(planned.propRun!(values)).pipe(
                        Effect.as(true),
                        Effect.catchCause((cause) =>
                          Cause.hasInterruptsOnly(cause)
                            ? Effect.failCause(cause)
                            : Effect.fail(cause)
                        )
                      ),
                    checkOptions
                  )

                  if (result._tag === "Falsified") {
                    const formatted = Arbitrary.formatCheckFailure(result) ?? "Property falsified"
                    return yield* Effect.fail(
                      new PropertyFalsifiedSentinel({
                        runs: result.runs,
                        shrinks: result.shrinks,
                        replay: result.replay,
                        message: formatted
                      })
                    )
                  }
                  if (result._tag === "Exhausted") {
                    return yield* Effect.fail(
                      new PropertyFalsifiedSentinel({
                        runs: result.runs,
                        shrinks: 0,
                        message: Arbitrary.formatCheckFailure(result) ?? "Property exhausted max discards"
                      })
                    )
                  }
                  if (result._tag === "ReplayMismatch") {
                    return yield* Effect.fail(
                      new PropertyFalsifiedSentinel({
                        runs: 0,
                        shrinks: 0,
                        message: Arbitrary.formatCheckFailure(result) ?? "Property replay mismatch"
                      })
                    )
                  }
                })

              const supervisedBody = Effect.provideContext(
                Effect.withSupervisor(runBodyEffect, supervisor),
                fullContext as unknown as Context.Context<unknown>
              )

              const timeoutMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.timeout))
              const bodyFiber = yield* Effect.forkDetach(Effect.exit(supervisedBody))

              // Optional mid-run AppServer crash race
              const crashRace: Effect.Effect<
                { readonly _tag: "Crash"; readonly error: ServerHarness.ServerStartupError }
              > = Option.isSome(appServerOpt)
                ? Effect.map(appServerOpt.value.awaitCrash, (error) => ({ _tag: "Crash" as const, error }))
                : Effect.never

              // Optional TestClock deadlock watcher on outer LiveClock
              const deadlockRace: Effect.Effect<
                {
                  readonly _tag: "Deadlock"
                  readonly sleeps: ReadonlyArray<number>
                  readonly fibers: ReadonlyArray<string>
                }
              > = activeTestClock !== undefined
                ? Effect.gen(function*() {
                  while (true) {
                    yield* liveClock.sleep(Duration.millis(40))
                    if (liveFibers.size > 0 && blockedMap.size >= liveFibers.size) {
                      const state = activeTestClock.stateUnsafe()
                      if (state.sleeps.length > 0) {
                        const sleepLatches = new Set<unknown>(state.sleeps.map(([_, latch]) => latch))
                        const allBlocked = Array.from(liveFibers).every((f) => blockedMap.has(f))
                        const waitingOnSleep = Array.from(blockedMap.values()).some((b) => sleepLatches.has(b))
                        if (allBlocked && waitingOnSleep) {
                          // Re-confirm after one more short tick so concurrent adjusts aren't falsely flagged
                          yield* liveClock.sleep(Duration.millis(30))
                          const state2 = activeTestClock.stateUnsafe()
                          const latches2 = new Set<unknown>(state2.sleeps.map(([_, latch]) => latch))
                          const stillAllBlocked = liveFibers.size > 0 &&
                            Array.from(liveFibers).every((f) => blockedMap.has(f))
                          const stillWaiting = Array.from(blockedMap.values()).some((b) => latches2.has(b))
                          if (stillAllBlocked && stillWaiting) {
                            return {
                              _tag: "Deadlock" as const,
                              sleeps: state2.sleeps.map(([t]) => t),
                              fibers: Array.from(liveFibers).map((f) => String(f.id))
                            }
                          }
                        }
                      }
                    }
                  }
                })
                : Effect.never

              const outcome = yield* Effect.raceFirst(
                Effect.map(Fiber.join(bodyFiber), (exit) => ({ _tag: "Done" as const, exit })),
                Effect.raceFirst(
                  Effect.map(liveClock.sleep(Duration.millis(timeoutMs)), () => ({ _tag: "Timeout" as const })),
                  Effect.raceFirst(crashRace, deadlockRace)
                )
              )

              let attemptFailure: Reporter.TestFailure | undefined = undefined
              let closeExit: Exit.Exit<unknown, unknown> = Exit.void

              if (outcome._tag === "Timeout") {
                const liveIds = Array.from(liveFibers).map((f) => String(f.id))
                yield* Fiber.interrupt(bodyFiber)
                attemptFailure = {
                  _tag: "TimeoutFailure",
                  phase: "execution",
                  budgetMs: timeoutMs,
                  ...(activeStepLabel !== undefined ? { activeStep: activeStepLabel } : {}),
                  liveFibers: liveIds,
                  message: `Test timed out after ${timeoutMs}ms${
                    activeStepLabel !== undefined ? ` during "${activeStepLabel}"` : ""
                  }`
                }
                closeExit = Exit.fail(attemptFailure)
              } else if (outcome._tag === "Crash") {
                yield* Fiber.interrupt(bodyFiber)
                attemptFailure = {
                  _tag: "HarnessCrashed",
                  phase: "execution",
                  harnessId: outcome.error.id,
                  message: outcome.error.message
                }
                closeExit = Exit.fail(attemptFailure)
              } else if (outcome._tag === "Deadlock") {
                yield* Fiber.interrupt(bodyFiber)
                attemptFailure = {
                  _tag: "InvariantViolation",
                  phase: "invariant-check",
                  reasons: [{
                    _tag: "ClockDeadlock",
                    pendingSleepsMs: [...outcome.sleeps],
                    blockedFibers: [...outcome.fibers]
                  }],
                  message: `TestClock deadlock: all ${outcome.fibers.length} fiber(s) blocked on TestClock sleeps (${
                    outcome.sleeps.join(", ")
                  }ms) with nothing advancing virtual time`
                }
                closeExit = Exit.fail(attemptFailure)
              } else if (Exit.isFailure(outcome.exit)) {
                closeExit = outcome.exit
                const errOpt = Cause.findErrorOption(outcome.exit.cause)
                if (Option.isSome(errOpt) && errOpt.value instanceof PropertyFalsifiedSentinel) {
                  const pf = errOpt.value
                  attemptFailure = {
                    _tag: "PropertyFalsified",
                    phase: "execution",
                    runs: pf.runs,
                    shrinks: pf.shrinks,
                    ...(pf.replay !== undefined ? { replay: pf.replay } : {}),
                    message: pf.message
                  }
                } else {
                  attemptFailure = classifyCause(outcome.exit.cause, "execution")
                }
              }

              // Close bodyScope FIRST, then attemptStore.scope (runs Play end-checks & onFailure artifact capture!)
              const bodyTeardownFailure = yield* closeScopeWithLiveTimeout(
                bodyScope,
                closeExit,
                liveClock,
                testTeardownMs
              )
              const attemptTeardownFailure = yield* closeScopeWithLiveTimeout(
                attemptStore.scope,
                closeExit,
                liveClock,
                testTeardownMs
              )

              if (attemptFailure === undefined && bodyTeardownFailure !== undefined) {
                attemptFailure = bodyTeardownFailure
              }
              if (attemptFailure === undefined && attemptTeardownFailure !== undefined) {
                attemptFailure = attemptTeardownFailure
              }

              // Post-attempt invariant checks (only when test body/teardown did not already fail)
              const violations: Array<Reporter.InvariantReason> = []

              if (attemptFailure === undefined) {
                if (pendingOps.size > 0) {
                  violations.push({
                    _tag: "UnawaitedOperation",
                    operations: Array.from(pendingOps.values())
                  })
                }
                if (liveWaitFiberId !== undefined) {
                  violations.push({
                    _tag: "LiveWaitInVirtualClock",
                    fiberId: liveWaitFiberId
                  })
                }
                if (assertionCount === 0 && !planned.config.allowZeroAssertions) {
                  violations.push({
                    _tag: "VacuousTest",
                    testName: planned.name
                  })
                }
              }

              // Always inspect & clean up leaked fibers (even if test failed, still interrupt them)
              const leaked = Array.from(liveFibers).filter((f) => f !== bodyFiber)
              if (leaked.length > 0) {
                if (attemptFailure === undefined && planned.config.detectLeakedFibers) {
                  violations.push({
                    _tag: "LeakedFiber",
                    fibers: leaked.map((f) => ({
                      fiberId: String(f.id),
                      blockedOn: formatBlockedOn(blockedMap.get(f))
                    }))
                  })
                }
                yield* Effect.forEach(leaked, (f) => Fiber.interrupt(f), { discard: true }).pipe(
                  Effect.catchCause(() => Effect.void)
                )
              }

              if (attemptFailure === undefined && violations.length > 0) {
                const summary = violations.map((v) => {
                  switch (v._tag) {
                    case "VacuousTest":
                      return `VacuousTest: "${v.testName}" executed 0 assertions (add an assertion, Assert.witnessed(reason), or Spec.allowZeroAssertions(reason))`
                    case "UnawaitedOperation":
                      return `UnawaitedOperation: ${v.operations.length} un-yielded Play step(s):\n${
                        v.operations.map((op) => `  - ${op.label} at ${op.callSite}`).join("\n")
                      }`
                    case "LeakedFiber":
                      return `LeakedFiber: ${v.fibers.length} fiber(s) survived attempt teardown (${
                        v.fibers.map((f) => `#${f.fiberId} (${f.blockedOn})`).join(", ")
                      })`
                    case "ClockDeadlock":
                      return `ClockDeadlock: fibers blocked on TestClock sleeps (${v.pendingSleepsMs.join(", ")}ms)`
                    case "LiveWaitInVirtualClock":
                      return `LiveWaitInVirtualClock: fiber #${v.fiberId} blocked on an untracked external wait inside a virtual-clock test`
                  }
                }).join("\n")
                attemptFailure = {
                  _tag: "InvariantViolation",
                  phase: "invariant-check",
                  reasons: violations,
                  message: summary
                }
              }

              return {
                status: (attemptFailure === undefined ? "passed" : "failed") as Reporter.TestResult["status"],
                failure: attemptFailure,
                steps: rootSteps,
                artifacts,
                assertionCount
              }
            })
          )

          finalStatus = attemptResult.status
          finalFailure = attemptResult.failure
          finalSteps = attemptResult.steps
          finalArtifacts = attemptResult.artifacts
          finalAssertions = attemptResult.assertionCount

          if (finalStatus === "passed" || finalStatus === "blocked") {
            break
          }
        }
      } finally {
        const testTdFailure = yield* closeScopeWithLiveTimeout(testStore.scope, Exit.void, liveClock, testTeardownMs)
        if (testTdFailure !== undefined && finalFailure === undefined) {
          finalStatus = "failed"
          finalFailure = testTdFailure
        }

        // Release ref-counted suite stores immediately when the last test in each suite finishes
        for (const sb of planned.suiteBindings) {
          const entry = suiteStores.get(sb.key)
          if (entry !== undefined) {
            entry.remaining -= 1
            if (entry.remaining === 0) {
              suiteStores.delete(sb.key)
              const suiteTd = yield* closeScopeWithLiveTimeout(
                entry.store.scope,
                Exit.void,
                liveClock,
                entry.store.teardownBudgetMs,
                sb.harness.id
              )
              if (suiteTd !== undefined) {
                teardownFailures.push(suiteTd)
              }
            }
          }
        }
      }

      const result: Reporter.TestResult = {
        id: planned.id,
        profile: planned.profile,
        path: [...planned.path],
        name: planned.name,
        tags: [...planned.config.tags],
        site: planned.site,
        status: finalStatus,
        attempts: attemptNumber,
        durationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - testStartMs),
        assertionCount: finalAssertions,
        ...(finalFailure !== undefined ? { failure: finalFailure } : {}),
        steps: finalSteps,
        artifacts: finalArtifacts
      }

      yield* emit({ _tag: "TestFinished", result })
      return result
    })

    const effectiveConcurrency = options.concurrency ?? profile.concurrency ?? plan.defaultConcurrency

    // Respect per-test sequential flags by running sequential tests in order and parallel tests bounded
    const sequentialTests = tests.filter((t) => t.config.concurrency === "sequential")
    const parallelTests = tests.filter((t) => t.config.concurrency !== "sequential")

    const parallelResults = yield* Effect.forEach(
      parallelTests,
      (t) => runSingleTest(t),
      { concurrency: Math.max(1, effectiveConcurrency) }
    )
    const sequentialResults = yield* Effect.forEach(
      sequentialTests,
      (t) => runSingleTest(t),
      { concurrency: 1 }
    )

    // Restore planned test ordering in final report
    const resultById = new Map<string, Reporter.TestResult>()
    for (const r of parallelResults) resultById.set(r.id, r)
    for (const r of sequentialResults) resultById.set(r.id, r)
    for (const t of tests) {
      const r = resultById.get(t.id)
      if (r !== undefined) allResults.push(r)
    }

    // Tear down any remaining suite stores, then worker store, then run store (strict LIFO)
    for (const [, entry] of suiteStores) {
      const td = yield* closeScopeWithLiveTimeout(
        entry.store.scope,
        Exit.void,
        liveClock,
        entry.store.teardownBudgetMs
      )
      if (td !== undefined) teardownFailures.push(td)
    }

    const workerTd = yield* closeScopeWithLiveTimeout(
      workerStore.scope,
      Exit.void,
      liveClock,
      workerStore.teardownBudgetMs,
      `${profile.name}:worker`
    )
    if (workerTd !== undefined) teardownFailures.push(workerTd)

    const runTd = yield* closeScopeWithLiveTimeout(
      runStore.scope,
      Exit.void,
      liveClock,
      runStore.teardownBudgetMs,
      `${profile.name}:run`
    )
    if (runTd !== undefined) teardownFailures.push(runTd)
  }

  let passed = 0
  let failed = 0
  let skipped = 0
  let blocked = 0
  for (const r of allResults) {
    if (r.status === "passed") passed += 1
    else if (r.status === "failed") failed += 1
    else if (r.status === "skipped") skipped += 1
    else blocked += 1
  }

  const report: Reporter.RunReport = {
    passed,
    failed,
    skipped,
    blocked,
    total: allResults.length,
    durationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - runStartMs),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    preRunFailures,
    teardownFailures,
    results: allResults
  }

  yield* emit({ _tag: "RunFinished", report })
  return report
})
