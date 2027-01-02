import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import type * as SocketServer from "effect/socket/SocketServer"
import type * as PlayFixture from "../PlayFixture.ts"
import type * as Reporter from "../Reporter.ts"
import type * as Runner from "../Runner.ts"
import type * as Spec from "../Spec.ts"
import * as Ast from "./ast.ts"
import * as InternalPlayPreset from "./playPreset.ts"
import type * as Protocol from "./protocol.ts"
import * as Runtime from "./runtime.ts"

const RunPlanRegistry = new WeakMap<object, RunPlanInternal>()

const normalizePriority = (weight: number): number => Number.isFinite(weight) ? weight : 0

/** @internal */
export const registerPlanInternal = (runPlan: object, internal: RunPlanInternal): void => {
  RunPlanRegistry.set(runPlan, internal)
}

/** @internal */
export const getPlanInternal = (runPlan: object): RunPlanInternal => {
  const internal = RunPlanRegistry.get(runPlan)
  if (internal === undefined) {
    throw new TypeError("Expected a RunPlan created by Runner.plan")
  }
  return internal
}

/** @internal */
export interface RunPlanInternal {
  readonly specs: ReadonlyArray<Ast.SpecNode>
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy: PlayFixture.ArtifactPolicy
  readonly defaultTimeout: Duration.Input
  readonly defaultBuildTimeout: Duration.Input
  readonly defaultTeardownTimeout: Duration.Input
  readonly defaultConcurrency: number
  readonly defaultWorkers: number
}

/** @internal */
export interface SpawnedWorkerHandle {
  readonly exitCode: Effect.Effect<number, unknown>
  readonly stderrTail: () => ReadonlyArray<string>
  readonly kill: Effect.Effect<void>
}

/** @internal */
export interface PrestartedWorkerPool {
  readonly workerCount: number
  readonly port: number
  readonly server: SocketServer.SocketServer["Service"]
  readonly serverScope: Scope.Closeable
  readonly workersProcScope: Scope.Closeable
  readonly authToken: string
  readonly handles: ReadonlyArray<SpawnedWorkerHandle>
  readonly dispose: Effect.Effect<void>
  claimed: boolean
}

/** @internal */
export type CustomWorkerSpawner = (
  env: Protocol.WorkerEnvConfig,
  transport: Protocol.WorkerTransport
) => Effect.Effect<SpawnedWorkerHandle, unknown, Scope.Scope>

/** @internal */
export interface RunOptionsInternal {
  readonly filter?: string | ReadonlyArray<string> | undefined
  readonly tag?: string | ReadonlyArray<string> | undefined
  readonly files?: string | ReadonlyArray<string> | undefined
  readonly testKeys?: ReadonlyArray<string> | undefined
  readonly cwd?: string | undefined
  readonly seed?: number | undefined
  readonly replay?: string | undefined
  readonly forbidOnly?: boolean | undefined
  readonly bail?: boolean | undefined
  readonly artifactsDir?: string | undefined
  readonly concurrency?: number | undefined
  readonly workers?: number | undefined
  readonly workerEntry?: Runner.WorkerEntry | undefined
  readonly preRunErrors?: ReadonlyArray<string> | undefined
  /** Internal test hook: custom transport (e.g. in-memory) for multi-worker protocol testing. */
  readonly _workerTransport?: Protocol.WorkerTransport | undefined
  /** Internal test hook: custom spawner (e.g. in-process fibers) for multi-worker protocol testing. */
  readonly _workerSpawner?: CustomWorkerSpawner | undefined
  /** Internal CLI hook: Effect-managed worker pool pre-started in parallel with config loading. */
  readonly _prestartedWorkers?: PrestartedWorkerPool | undefined
  /** Internal CLI hook: precomputed plan to avoid running `planTests` twice. */
  readonly _plannedRun?: PlannedRun | undefined
}

/** @internal */
export interface EffectiveConfig {
  readonly timeout: Duration.Input
  readonly teardownTimeout: Duration.Input
  readonly retries: number
  readonly retrySchedule?: Schedule.Schedule<unknown, Reporter.TestFailure, unknown> | undefined
  readonly tags: ReadonlyArray<string>
  readonly only: boolean
  readonly skipReason?: string | undefined
  readonly skipForTags: ReadonlyArray<{ readonly tag: string; readonly reason: string }>
  readonly artifacts: PlayFixture.ArtifactPolicy
  readonly allowZeroAssertions: boolean
  readonly allowZeroAssertionsReason?: string | undefined
  readonly detectLeakedFibers: boolean
  readonly priority: number
}

/** @internal */
export interface ScopedOverride {
  readonly fixture: Ast.FixtureInternal
  readonly matrixScopeKey: string
}

/** @internal */
export interface ScopedFixture {
  readonly fixture: Ast.FixtureInternal
  readonly matrixScopeKey: string
  readonly suiteBindingKey?: string | undefined
  readonly suiteBindingKeys?: ReadonlyMap<Ast.FixtureInternal, string> | undefined
}

/** @internal */
export interface SuiteBinding {
  readonly key: string
  readonly fixture: Ast.FixtureInternal
}

/** @internal */
export type SharedBinding =
  | { readonly _tag: "Suite"; readonly key: string; readonly fixtureId: string }
  | { readonly _tag: "MatrixBranch"; readonly key: string }

/** @internal */
export interface ConcurrencyBinding {
  readonly key: string
  readonly limit: number
}

/** @internal */
export interface ListedTest {
  readonly id: string
  readonly path: ReadonlyArray<string>
  readonly name: string
  readonly tags: ReadonlyArray<string>
  readonly site: string
  readonly skipped: boolean
  readonly skipReason?: string | undefined
}

/** @internal */
export type ExecutionUnit =
  | { readonly _tag: "Test"; readonly test: PlannedTest }
  | { readonly _tag: "Sequential"; readonly items: ReadonlyArray<ExecutionUnit> }
  | { readonly _tag: "Parallel"; readonly items: ReadonlyArray<ExecutionUnit> }

/** @internal */
export interface PlannedRun {
  readonly execution: ExecutionUnit
  readonly plannedTests: ReadonlyArray<PlannedTest>
  readonly tests: ReadonlyArray<ListedTest>
  readonly totalTests: number
  readonly hasActiveOnly: boolean
  readonly specFiles: ReadonlySet<string>
  readonly preRunFailures: ReadonlyArray<Reporter.TestFailure>
}

/** @internal */
export interface PlannedTest {
  readonly id: string
  readonly path: ReadonlyArray<string>
  readonly name: string
  readonly site: string
  readonly files: ReadonlyArray<string>
  readonly kind: "test" | "prop"
  readonly runTest?: (() => Effect.Effect<unknown, unknown, unknown>) | undefined
  readonly propInputs?: ReadonlyArray<Spec.PropInput> | undefined
  readonly propRun?: ((values: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>) | undefined
  readonly propOptions?: Spec.PropOptions | undefined
  readonly fixtures: ReadonlyArray<ScopedFixture>
  readonly wrappers: ReadonlyArray<Ast.TestWrapper>
  readonly matrixBindings: ReadonlyArray<string>
  readonly suiteBindings: ReadonlyArray<SuiteBinding>
  readonly sharedOrder: ReadonlyArray<SharedBinding>
  readonly concurrencyBindings: ReadonlyArray<ConcurrencyBinding>
  readonly overridesById: ReadonlyMap<string, ScopedOverride>
  readonly config: EffectiveConfig
}

/** @internal */
export const collectAllFixtures = (
  fixtures: ReadonlyArray<Ast.FixtureInternal>,
  overridesById?: ReadonlyMap<string, ScopedOverride> | undefined
): Array<Ast.FixtureInternal> => {
  const out: Array<Ast.FixtureInternal> = []
  const seen = new Set<Ast.FixtureInternal>()
  const walk = (raw: Ast.FixtureInternal) => {
    const f = overridesById?.get(raw.id)?.fixture ?? raw
    if (seen.has(f)) return
    seen.add(f)
    for (const up of f.upstreams) walk(up.fixture)
    out.push(f)
  }
  for (const f of fixtures) walk(f)
  return out
}

/** @internal */
export const unwrapScopedFixtures = (
  scoped: ReadonlyArray<ScopedFixture>
): ReadonlyArray<Ast.FixtureInternal> => scoped.map((entry) => entry.fixture)

/** @internal */
export const detectClockConflict = (
  scopedFixtures: ReadonlyArray<ScopedFixture>,
  overridesById: ReadonlyMap<string, ScopedOverride>
): string | undefined => {
  const all = collectAllFixtures(unwrapScopedFixtures(scopedFixtures), overridesById)
  const virtualF = all.find((f) => f.clock === "virtual")
  const liveF = all.find((f) => f.clock === "live")
  if (virtualF !== undefined && liveF !== undefined) {
    return `Clock conflict: virtual fixture "${virtualF.id}" cannot run with live fixture "${liveF.id}"`
  }
  return undefined
}

/** @internal */
export const getTestClockKind = (
  scopedFixtures: ReadonlyArray<ScopedFixture>,
  overridesById: ReadonlyMap<string, ScopedOverride>
): "none" | "strict-virtual" | "bridged" => {
  const all = collectAllFixtures(unwrapScopedFixtures(scopedFixtures), overridesById)
  const strict = all.find((f) => f.clock === "virtual")
  if (strict !== undefined) return "strict-virtual"
  const bridged = all.find((f) => f.isTestClock === true)
  return bridged !== undefined ? "bridged" : "none"
}

const coalesceAdjacentPlayPresets = (
  scopedFixtures: ReadonlyArray<ScopedFixture>
): ReadonlyArray<ScopedFixture> => {
  const result: Array<ScopedFixture> = []
  for (const entry of scopedFixtures) {
    const prev = result[result.length - 1]
    if (
      prev !== undefined &&
      prev.matrixScopeKey === entry.matrixScopeKey &&
      prev.fixture.playPreset !== undefined &&
      entry.fixture.playPreset !== undefined &&
      prev.fixture.upstreams.length === 0 &&
      entry.fixture.upstreams.length === 0
    ) {
      const mergedConfig = Ast.mergePlayPresetConfig(prev.fixture.playPreset, {
        options: entry.fixture.playPreset.options,
        context: entry.fixture.playPreset.context,
        onFailureHooks: entry.fixture.playPreset.onFailureHooks,
        initScripts: entry.fixture.playPreset.initScripts
      })
      result[result.length - 1] = {
        matrixScopeKey: prev.matrixScopeKey,
        fixture: {
          ...prev.fixture,
          layer: InternalPlayPreset.buildPlayPresetLayer(mergedConfig),
          playPreset: mergedConfig
        }
      }
    } else {
      result.push(entry)
    }
  }
  return result
}

const collapseUnits = (
  tag: "Parallel" | "Sequential",
  items: ReadonlyArray<ExecutionUnit>
): ExecutionUnit => {
  if (items.length === 1) return items[0]
  return { _tag: tag, items }
}

/** @internal */
export const collectPlanFiles = (plan: RunPlanInternal): ReadonlySet<string> => {
  const files = new Set<string>()
  const walk = (node: Ast.SpecNode): void => {
    switch (node._tag) {
      case "Suite": {
        const f = Runtime.extractCallSiteFile(node.site)
        if (f !== undefined) files.add(f)
        for (const child of node.children) walk(child)
        break
      }
      case "Test":
      case "Prop": {
        const f = Runtime.extractCallSiteFile(node.site)
        if (f !== undefined) files.add(f)
        break
      }
      case "Provide":
      case "Override":
      case "Matrix":
      case "ForEach":
      case "Transform":
        walk(node.child)
        break
    }
  }
  for (const spec of plan.specs) walk(spec)
  return files
}

/** @internal */
export const flattenSpecs = (
  nodes: ReadonlyArray<Ast.SpecNode>,
  baseConfig: EffectiveConfig
): {
  readonly tests: Array<PlannedTest>
  readonly execution: ExecutionUnit
  readonly hasOnly: boolean
  readonly specFiles: ReadonlySet<string>
} => {
  const tests: Array<PlannedTest> = []
  const specFiles = new Set<string>()
  let suiteProvideCounter = 0
  let concurrencyCounter = 0
  let testCounter = 0

  const appendSuiteBindings = (
    existing: ReadonlyArray<SuiteBinding>,
    existingOrder: ReadonlyArray<SharedBinding>,
    rawFixture: Ast.FixtureInternal,
    overridesById: ReadonlyMap<string, ScopedOverride>
  ): {
    readonly suiteBindings: ReadonlyArray<SuiteBinding>
    readonly sharedOrder: ReadonlyArray<SharedBinding>
    readonly suiteBindingKey?: string | undefined
    readonly suiteBindingKeys?: ReadonlyMap<Ast.FixtureInternal, string> | undefined
  } => {
    const resolvedRoot = overridesById.get(rawFixture.id)?.fixture ?? rawFixture
    const allSuiteFixtures = collectAllFixtures([rawFixture], overridesById).filter((f) => f.tier === "suite")
    if (allSuiteFixtures.length === 0) return { suiteBindings: existing, sharedOrder: existingOrder }
    const next = [...existing]
    const nextOrder = [...existingOrder]
    const keysMap = new Map<Ast.FixtureInternal, string>()
    let rootKey: string | undefined = undefined
    for (const sf of allSuiteFixtures) {
      if (sf !== resolvedRoot) {
        // Reuse the innermost enclosing SuiteBinding for an upstream suite fixture already bound
        let matchedKey: string | undefined = undefined
        for (let i = existing.length - 1; i >= 0; i--) {
          const b = existing[i]
          if (b.fixture === sf || (b.fixture.explicitId && sf.explicitId && b.fixture.id === sf.id)) {
            matchedKey = b.key
            break
          }
        }
        if (matchedKey !== undefined) {
          keysMap.set(sf, matchedKey)
          continue
        }
      }
      const key = `suite#${++suiteProvideCounter}:${sf.id}`
      next.push({ key, fixture: sf })
      nextOrder.push({ _tag: "Suite", key, fixtureId: sf.id })
      keysMap.set(sf, key)
      if (sf === resolvedRoot) {
        rootKey = key
      }
    }
    return {
      suiteBindings: next,
      sharedOrder: nextOrder,
      ...(rootKey !== undefined ? { suiteBindingKey: rootKey } : {}),
      suiteBindingKeys: keysMap
    }
  }

  const bindOverrideSuiteFixtures = (
    existingFixtures: ReadonlyArray<ScopedFixture>,
    existingSuiteBindings: ReadonlyArray<SuiteBinding>,
    existingSharedOrder: ReadonlyArray<SharedBinding>,
    newOverrides: ReadonlyArray<Ast.FixtureOverrideInternal>,
    nextOverrides: ReadonlyMap<string, ScopedOverride>
  ): {
    readonly fixtures: ReadonlyArray<ScopedFixture>
    readonly suiteBindings: ReadonlyArray<SuiteBinding>
    readonly sharedOrder: ReadonlyArray<SharedBinding>
  } => {
    let nextSuiteBindings = existingSuiteBindings
    let nextSharedOrder = existingSharedOrder
    const addedKeys = new Map<Ast.FixtureInternal, string>()

    for (const ov of newOverrides) {
      const bound = appendSuiteBindings(nextSuiteBindings, nextSharedOrder, ov.replacement, nextOverrides)
      nextSuiteBindings = bound.suiteBindings
      nextSharedOrder = bound.sharedOrder
      if (bound.suiteBindingKeys !== undefined) {
        for (const [f, key] of bound.suiteBindingKeys) {
          addedKeys.set(f, key)
        }
      }
    }

    if (addedKeys.size === 0) {
      return {
        fixtures: existingFixtures,
        suiteBindings: nextSuiteBindings,
        sharedOrder: nextSharedOrder
      }
    }

    const updatedFixtures = existingFixtures.map((sf) => {
      const merged = new Map(sf.suiteBindingKeys ?? [])
      for (const [f, key] of addedKeys) {
        merged.set(f, key)
      }
      return {
        ...sf,
        suiteBindingKeys: merged
      }
    })

    return {
      fixtures: updatedFixtures,
      suiteBindings: nextSuiteBindings,
      sharedOrder: nextSharedOrder
    }
  }

  const visit = (
    node: Ast.SpecNode,
    path: ReadonlyArray<string>,
    enclosingFiles: ReadonlyArray<string>,
    matrixKey: string,
    matrixBindings: ReadonlyArray<string>,
    fixtures: ReadonlyArray<ScopedFixture>,
    wrappers: ReadonlyArray<Ast.TestWrapper>,
    suiteBindings: ReadonlyArray<SuiteBinding>,
    sharedOrder: ReadonlyArray<SharedBinding>,
    concurrencyBindings: ReadonlyArray<ConcurrencyBinding>,
    overridesById: ReadonlyMap<string, ScopedOverride>,
    cfg: EffectiveConfig
  ): ExecutionUnit => {
    switch (node._tag) {
      case "Suite": {
        const suiteFile = Runtime.extractCallSiteFile(node.site)
        if (suiteFile !== undefined) specFiles.add(suiteFile)
        const nextFiles = suiteFile !== undefined && !enclosingFiles.includes(suiteFile)
          ? [...enclosingFiles, suiteFile]
          : enclosingFiles
        const nextPath = node.name.length > 0 ? [...path, node.name] : path
        const opts = node.options
        let nextCfg = cfg
        let nextConcurrencyBindings = concurrencyBindings
        if (opts !== undefined) {
          if (opts.concurrency === "sequential") {
            nextConcurrencyBindings = [
              ...concurrencyBindings,
              { key: `subtree-conc#${++concurrencyCounter}`, limit: 1 }
            ]
          } else if (Predicate.isNumber(opts.concurrency) && opts.concurrency > 0) {
            nextConcurrencyBindings = [
              ...concurrencyBindings,
              { key: `subtree-conc#${++concurrencyCounter}`, limit: opts.concurrency }
            ]
          }
          const retryOverride: Pick<EffectiveConfig, "retries" | "retrySchedule"> = opts.retrySchedule !== undefined
            ? { retries: opts.retries ?? cfg.retries, retrySchedule: opts.retrySchedule }
            : opts.retries !== undefined
            ? { retries: opts.retries, retrySchedule: undefined }
            : { retries: cfg.retries, ...(cfg.retrySchedule !== undefined ? { retrySchedule: cfg.retrySchedule } : {}) }
          const allowZeroAssertions = opts.allowZeroAssertions ?? cfg.allowZeroAssertions
          const allowZeroAssertionsReason = opts.allowZeroAssertions === false
            ? opts.allowZeroAssertionsReason
            : opts.allowZeroAssertionsReason ?? cfg.allowZeroAssertionsReason

          nextCfg = {
            ...cfg,
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
            ...(opts.teardownTimeout !== undefined ? { teardownTimeout: opts.teardownTimeout } : {}),
            ...retryOverride,
            ...(opts.tags !== undefined ? { tags: [...cfg.tags, ...opts.tags] } : {}),
            ...(opts.artifacts !== undefined ? { artifacts: opts.artifacts } : {}),
            ...(opts.skip !== undefined && cfg.skipReason === undefined ? { skipReason: opts.skip } : {}),
            only: cfg.only || opts.only === true,
            allowZeroAssertions,
            ...(allowZeroAssertionsReason !== undefined
              ? { allowZeroAssertionsReason }
              : { allowZeroAssertionsReason: undefined }),
            detectLeakedFibers: opts.detectLeakedFibers ?? cfg.detectLeakedFibers,
            priority: opts.priority !== undefined ? normalizePriority(opts.priority) : cfg.priority
          }
        }
        const childUnits = node.children.map((child) =>
          visit(
            child,
            nextPath,
            nextFiles,
            matrixKey,
            matrixBindings,
            fixtures,
            wrappers,
            suiteBindings,
            sharedOrder,
            nextConcurrencyBindings,
            overridesById,
            nextCfg
          )
        )
        return collapseUnits("Parallel", childUnits)
      }
      case "Provide": {
        const bound = appendSuiteBindings(suiteBindings, sharedOrder, node.fixture, overridesById)
        const nextFixtures: ReadonlyArray<ScopedFixture> = [
          ...fixtures,
          {
            fixture: node.fixture,
            matrixScopeKey: matrixKey,
            ...(bound.suiteBindingKey !== undefined ? { suiteBindingKey: bound.suiteBindingKey } : {}),
            ...(bound.suiteBindingKeys !== undefined ? { suiteBindingKeys: bound.suiteBindingKeys } : {})
          }
        ]
        return visit(
          node.child,
          path,
          enclosingFiles,
          matrixKey,
          matrixBindings,
          nextFixtures,
          wrappers,
          bound.suiteBindings,
          bound.sharedOrder,
          concurrencyBindings,
          overridesById,
          cfg
        )
      }
      case "Override": {
        const nextOverrides = new Map(overridesById)
        for (const ov of node.overrides) {
          nextOverrides.set(ov.targetId, { fixture: ov.replacement, matrixScopeKey: matrixKey })
        }
        const rebound = bindOverrideSuiteFixtures(fixtures, suiteBindings, sharedOrder, node.overrides, nextOverrides)
        return visit(
          node.child,
          path,
          enclosingFiles,
          matrixKey,
          matrixBindings,
          rebound.fixtures,
          wrappers,
          rebound.suiteBindings,
          rebound.sharedOrder,
          concurrencyBindings,
          nextOverrides,
          cfg
        )
      }
      case "ForEach": {
        return visit(
          node.child,
          path,
          enclosingFiles,
          matrixKey,
          matrixBindings,
          fixtures,
          [...wrappers, node.wrap],
          suiteBindings,
          sharedOrder,
          concurrencyBindings,
          overridesById,
          cfg
        )
      }
      case "Matrix": {
        const hasSharedRunEntry = node.entries.some(([, entry]) => {
          if (entry._tag === "Fixture") {
            return collectAllFixtures([entry.fixture], overridesById).some(
              (f) => f.tier === "global" || f.tier === "worker"
            )
          }
          return entry.override.replacement.tier === "global" ||
            entry.override.replacement.tier === "worker" ||
            collectAllFixtures([entry.override.replacement], overridesById).some(
              (f) => f.tier === "global" || f.tier === "worker"
            )
        })
        const mode = node.concurrency ?? (hasSharedRunEntry ? "sequential" : "parallel")

        const branchUnits: Array<ExecutionUnit> = []
        for (const [entryName, entry] of node.entries) {
          const branchTag = `${node.tagPrefix}:${entryName}`
          const branchPath = [...path, `[${entryName}]`]
          const nextMatrixKey = matrixKey.length > 0 ? `${matrixKey}|${branchTag}` : branchTag
          const nextMatrixBindings = [...matrixBindings, nextMatrixKey]
          const branchOrderWithMatrix: ReadonlyArray<SharedBinding> = [
            ...sharedOrder,
            { _tag: "MatrixBranch", key: nextMatrixKey }
          ]
          const branchCfg: EffectiveConfig = { ...cfg, tags: [...cfg.tags, branchTag] }

          if (entry._tag === "Fixture") {
            const bound = appendSuiteBindings(suiteBindings, branchOrderWithMatrix, entry.fixture, overridesById)
            const nextFixtures: ReadonlyArray<ScopedFixture> = [
              ...fixtures,
              {
                fixture: entry.fixture,
                matrixScopeKey: nextMatrixKey,
                ...(bound.suiteBindingKey !== undefined ? { suiteBindingKey: bound.suiteBindingKey } : {}),
                ...(bound.suiteBindingKeys !== undefined ? { suiteBindingKeys: bound.suiteBindingKeys } : {})
              }
            ]
            branchUnits.push(
              visit(
                node.child,
                branchPath,
                enclosingFiles,
                nextMatrixKey,
                nextMatrixBindings,
                nextFixtures,
                wrappers,
                bound.suiteBindings,
                bound.sharedOrder,
                concurrencyBindings,
                overridesById,
                branchCfg
              )
            )
          } else {
            const nextOverrides = new Map(overridesById)
            nextOverrides.set(entry.override.targetId, {
              fixture: entry.override.replacement,
              matrixScopeKey: nextMatrixKey
            })
            const rebound = bindOverrideSuiteFixtures(
              fixtures,
              suiteBindings,
              branchOrderWithMatrix,
              [entry.override],
              nextOverrides
            )
            branchUnits.push(
              visit(
                node.child,
                branchPath,
                enclosingFiles,
                nextMatrixKey,
                nextMatrixBindings,
                rebound.fixtures,
                wrappers,
                rebound.suiteBindings,
                rebound.sharedOrder,
                concurrencyBindings,
                nextOverrides,
                branchCfg
              )
            )
          }
        }
        return collapseUnits(mode === "sequential" ? "Sequential" : "Parallel", branchUnits)
      }
      case "Transform": {
        const t = node.transform
        let nextCfg = cfg
        let nextConcurrencyBindings = concurrencyBindings
        switch (t._tag) {
          case "Timeout":
            nextCfg = { ...cfg, timeout: t.duration }
            break
          case "TeardownTimeout":
            nextCfg = { ...cfg, teardownTimeout: t.duration }
            break
          case "Retry":
            nextCfg = t.schedule !== undefined
              ? { ...cfg, retrySchedule: t.schedule }
              : { ...cfg, retries: t.count ?? cfg.retries, retrySchedule: undefined }
            break
          case "Tag":
            nextCfg = { ...cfg, tags: [...cfg.tags, ...t.tags] }
            break
          case "Only":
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
            if (t.mode === "sequential") {
              nextConcurrencyBindings = [
                ...concurrencyBindings,
                { key: `subtree-conc#${++concurrencyCounter}`, limit: 1 }
              ]
            } else if (t.mode > 0) {
              nextConcurrencyBindings = [
                ...concurrencyBindings,
                { key: `subtree-conc#${++concurrencyCounter}`, limit: t.mode }
              ]
            }
            break
          case "Artifacts":
            nextCfg = { ...cfg, artifacts: t.policy }
            break
          case "AllowZeroAssertions":
            nextCfg = { ...cfg, allowZeroAssertions: true, allowZeroAssertionsReason: t.reason }
            break
          case "DetectLeakedFibers":
            nextCfg = { ...cfg, detectLeakedFibers: t.enabled }
            break
          case "Priority":
            nextCfg = { ...cfg, priority: normalizePriority(t.weight) }
            break
        }
        return visit(
          node.child,
          path,
          enclosingFiles,
          matrixKey,
          matrixBindings,
          fixtures,
          wrappers,
          suiteBindings,
          sharedOrder,
          nextConcurrencyBindings,
          overridesById,
          nextCfg
        )
      }
      case "Test":
      case "Prop": {
        const leafFile = Runtime.extractCallSiteFile(node.site)
        if (leafFile !== undefined) specFiles.add(leafFile)
        const testFiles = leafFile !== undefined && !enclosingFiles.includes(leafFile)
          ? [...enclosingFiles, leafFile]
          : enclosingFiles
        const opts = node.options
        const combinedTags = [...cfg.tags, ...(opts?.tags ?? [])]
        const tagSkip = cfg.skipForTags.find((entry) => combinedTags.includes(entry.tag))
        const skipReason = cfg.skipReason ?? opts?.skip ?? tagSkip?.reason
        const allowZeroAssertions = opts?.allowZeroAssertions ?? cfg.allowZeroAssertions
        const allowZeroAssertionsReason = opts?.allowZeroAssertions === false
          ? opts.allowZeroAssertionsReason
          : opts?.allowZeroAssertionsReason ?? cfg.allowZeroAssertionsReason
        const retryOverride: Pick<EffectiveConfig, "retries" | "retrySchedule"> = opts?.retrySchedule !== undefined
          ? { retries: opts.retries ?? cfg.retries, retrySchedule: opts.retrySchedule }
          : opts?.retries !== undefined
          ? { retries: opts.retries, retrySchedule: undefined }
          : { retries: cfg.retries, ...(cfg.retrySchedule !== undefined ? { retrySchedule: cfg.retrySchedule } : {}) }

        const effective: EffectiveConfig = {
          ...cfg,
          ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
          ...(opts?.teardownTimeout !== undefined ? { teardownTimeout: opts.teardownTimeout } : {}),
          ...retryOverride,
          tags: combinedTags,
          only: cfg.only || opts?.only === true,
          ...(skipReason !== undefined ? { skipReason } : {}),
          ...(opts?.artifacts !== undefined ? { artifacts: opts.artifacts } : {}),
          allowZeroAssertions,
          ...(allowZeroAssertionsReason !== undefined
            ? { allowZeroAssertionsReason }
            : { allowZeroAssertionsReason: undefined }),
          detectLeakedFibers: opts?.detectLeakedFibers ?? cfg.detectLeakedFibers,
          priority: opts?.priority !== undefined ? normalizePriority(opts.priority) : cfg.priority
        }

        const coalesced = coalesceAdjacentPlayPresets(fixtures)
        const testPath = [...path, node.name]
        const id = `t#${++testCounter}`

        const planned: PlannedTest = node._tag === "Test"
          ? {
            id,
            path: testPath,
            name: node.name,
            site: node.site,
            files: testFiles,
            kind: "test",
            runTest: node.run,
            fixtures: coalesced,
            wrappers,
            matrixBindings,
            suiteBindings,
            sharedOrder,
            concurrencyBindings,
            overridesById,
            config: effective
          }
          : {
            id,
            path: testPath,
            name: node.name,
            site: node.site,
            files: testFiles,
            kind: "prop",
            propInputs: node.inputs,
            propRun: node.run,
            propOptions: node.options,
            fixtures: coalesced,
            wrappers,
            matrixBindings,
            suiteBindings,
            sharedOrder,
            concurrencyBindings,
            overridesById,
            config: effective
          }

        tests.push(planned)
        return { _tag: "Test", test: planned }
      }
    }
  }

  const emptyOverrides: ReadonlyMap<string, ScopedOverride> = new Map()
  const rootUnits = nodes.map((node) => visit(node, [], [], "", [], [], [], [], [], [], emptyOverrides, baseConfig))

  return {
    tests,
    execution: collapseUnits("Parallel", rootUnits),
    hasOnly: tests.some((t) => t.config.only),
    specFiles
  }
}

const normalizeFilterValues = (
  value: string | ReadonlyArray<string> | undefined
): ReadonlyArray<string> => {
  if (value === undefined) return []
  const raw = Predicate.isString(value) ? [value] : value
  return raw.map((v) => v.trim()).filter((v) => v.length > 0)
}

/** @internal */
export const matchesFilter = (
  test: PlannedTest,
  filter: string | ReadonlyArray<string> | undefined
): boolean => {
  const filters = normalizeFilterValues(filter)
  if (filters.length === 0) return true
  const haystack = test.path.join(" > ").toLowerCase()
  return filters.some((f) => haystack.includes(f.toLowerCase()))
}

const isAbsoluteSlashPath = (p: string): boolean => p.startsWith("/") || /^[A-Za-z]:\//.test(p)

const normalizeResolvedPath = (raw: string): string => {
  const slash = Runtime.normalizeSlashPath(raw)
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(slash)
  const prefix = driveMatch !== null ? driveMatch[1]! : slash.startsWith("/") ? "/" : ""
  const rest = driveMatch !== null ? (driveMatch[2] ?? "") : slash
  const out: Array<string> = []
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop()
      } else if (prefix === "") {
        out.push("..")
      }
    } else {
      out.push(seg)
    }
  }
  if (prefix === "/") return `/${out.join("/")}`
  if (prefix.length > 0) return `${prefix}/${out.join("/")}`
  return out.join("/")
}

const resolveAgainstCwd = (target: string, cwd: string | undefined): string | undefined => {
  const slashTarget = Runtime.normalizeSlashPath(target)
  if (isAbsoluteSlashPath(slashTarget)) {
    return normalizeResolvedPath(slashTarget)
  }
  if (cwd === undefined || cwd.length === 0) return undefined
  return normalizeResolvedPath(`${Runtime.normalizeSlashPath(cwd)}/${slashTarget}`)
}

const matchesSingleFileFilter = (
  candidate: string,
  rawFilter: string,
  cwd: string | undefined
): boolean => {
  const normalizedCandidate = normalizeResolvedPath(candidate)
  const slashRaw = Runtime.normalizeSlashPath(rawFilter).replace(/\/+$/, "")
  if (slashRaw.length === 0) return true

  if (isAbsoluteSlashPath(slashRaw)) {
    const abs = normalizeResolvedPath(slashRaw)
    return normalizedCandidate === abs || normalizedCandidate.startsWith(`${abs}/`)
  }

  const resolved = resolveAgainstCwd(slashRaw, cwd)
  if (resolved !== undefined && (normalizedCandidate === resolved || normalizedCandidate.startsWith(`${resolved}/`))) {
    return true
  }

  // Explicit relative paths (`./foo`, `../foo`, or paths with `/`) only fall back when `cwd` is unavailable
  const hasExplicitRelative = slashRaw.startsWith("./") || slashRaw.startsWith("../") || slashRaw.includes("/")
  if (hasExplicitRelative && resolved !== undefined) {
    return false
  }

  const trimmed = slashRaw.replace(/^(?:\.\/)+/, "")
  if (trimmed.length === 0) return true
  return (
    normalizedCandidate === trimmed ||
    normalizedCandidate.endsWith(`/${trimmed}`) ||
    normalizedCandidate.includes(`/${trimmed}/`)
  )
}

/** @internal */
export const matchesFiles = (
  test: PlannedTest,
  files: string | ReadonlyArray<string> | undefined,
  cwd: string | undefined
): boolean => {
  const targets = normalizeFilterValues(files)
  if (targets.length === 0) return true
  if (test.files.length === 0) return false
  return targets.some((target) => test.files.some((candidate) => matchesSingleFileFilter(candidate, target, cwd)))
}

/** @internal */
export const matchesTag = (
  test: PlannedTest,
  tagFilter: string | ReadonlyArray<string> | undefined
): boolean => {
  const tags = normalizeFilterValues(tagFilter)
  if (tags.length === 0) return true
  return tags.some((tag) => test.config.tags.includes(tag))
}

const pruneExecution = (
  unit: ExecutionUnit,
  keepIds: ReadonlySet<string>
): ExecutionUnit | undefined => {
  if (unit._tag === "Test") {
    return keepIds.has(unit.test.id) ? unit : undefined
  }
  const kept: Array<ExecutionUnit> = []
  for (const item of unit.items) {
    const next = pruneExecution(item, keepIds)
    if (next !== undefined) kept.push(next)
  }
  if (kept.length === 0) return undefined
  if (kept.length === 1) return kept[0]
  return { _tag: unit._tag, items: kept }
}

/**
 * Resolves, validates, filters, and narrows a `RunPlanInternal` with `options`
 * without building any fixtures or executing tests. Shared by `executePlan`
 * and `Runner.list`.
 *
 * @internal
 */
export const planTests = (
  plan: RunPlanInternal,
  options: RunOptionsInternal = {}
): PlannedRun => {
  const preRunFailures: Array<Reporter.TestFailure> = []

  if (options.preRunErrors !== undefined && options.preRunErrors.length > 0) {
    for (const msg of options.preRunErrors) {
      preRunFailures.push({
        _tag: "PreRunViolation",
        phase: "pre-run",
        message: msg
      })
    }
  }

  const baseConfig: EffectiveConfig = {
    timeout: plan.defaultTimeout,
    teardownTimeout: plan.defaultTeardownTimeout,
    retries: 0,
    tags: [],
    only: false,
    skipForTags: [],
    artifacts: plan.defaultArtifactPolicy,
    allowZeroAssertions: true,
    detectLeakedFibers: true,
    priority: 0
  }

  const flattened = flattenSpecs(plan.specs, baseConfig)

  if (options.forbidOnly === true) {
    const focused = flattened.tests
      .filter((t) => t.config.only)
      .map((t) => `${t.path.join(" > ")} (${t.site})`)
    if (focused.length > 0) {
      preRunFailures.push({
        _tag: "PreRunViolation",
        phase: "pre-run",
        message: `--forbid-only rejected ${focused.length} focused test(s):\n${
          focused.map((f) => `  - ${f}`).join("\n")
        }`
      })
    }
  }

  const keySet = options.testKeys !== undefined ? new Set(options.testKeys) : undefined
  const matched = flattened.tests.filter((t) =>
    (keySet === undefined || keySet.has(Runtime.stableTestKey(t.path))) &&
    matchesFilter(t, options.filter) &&
    matchesTag(t, options.tag) &&
    matchesFiles(t, options.files, options.cwd)
  )

  const hasActiveOnly = matched.some((t) => t.config.only && t.config.skipReason === undefined)
  const filtered = hasActiveOnly ? matched.filter((t) => t.config.only) : matched
  const keepIds = new Set(filtered.map((t) => t.id))
  const execution = pruneExecution(flattened.execution, keepIds) ?? { _tag: "Parallel", items: [] }

  const listedTests: Array<ListedTest> = filtered.map((t) => ({
    id: t.id,
    path: [...t.path],
    name: t.name,
    tags: [...t.config.tags],
    site: t.site,
    skipped: t.config.skipReason !== undefined,
    ...(t.config.skipReason !== undefined ? { skipReason: t.config.skipReason } : {})
  }))

  return {
    execution,
    plannedTests: filtered,
    tests: listedTests,
    totalTests: listedTests.length,
    hasActiveOnly,
    specFiles: flattened.specFiles,
    preRunFailures
  }
}
