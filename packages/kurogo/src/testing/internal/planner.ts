import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import type * as PlayFixture from "../PlayFixture.ts"
import type * as Reporter from "../Reporter.ts"
import type * as Spec from "../Spec.ts"
import * as Ast from "./ast.ts"
import * as InternalPlayPreset from "./playPreset.ts"

/** @internal */
export interface RunPlanInternal {
  readonly specs: ReadonlyArray<Ast.SpecNode>
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy: PlayFixture.ArtifactPolicy
  readonly defaultTimeout: Duration.Input
  readonly defaultTeardownTimeout: Duration.Input
  readonly defaultConcurrency: number
}

/** @internal */
export interface RunOptionsInternal {
  readonly filter?: string | ReadonlyArray<string> | undefined
  readonly tag?: string | ReadonlyArray<string> | undefined
  readonly seed?: number | undefined
  readonly replay?: string | undefined
  readonly forbidOnly?: boolean | undefined
  readonly bail?: boolean | undefined
  readonly artifactsDir?: string | undefined
  readonly concurrency?: number | undefined
  readonly preRunErrors?: ReadonlyArray<string> | undefined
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
  | { readonly _tag: "MatrixRun"; readonly key: string }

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
  readonly preRunFailures: ReadonlyArray<Reporter.TestFailure>
}

/** @internal */
export interface PlannedTest {
  readonly id: string
  readonly path: ReadonlyArray<string>
  readonly name: string
  readonly site: string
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
export const flattenSpecs = (
  nodes: ReadonlyArray<Ast.SpecNode>,
  baseConfig: EffectiveConfig
): {
  readonly tests: Array<PlannedTest>
  readonly execution: ExecutionUnit
  readonly hasOnly: boolean
} => {
  const tests: Array<PlannedTest> = []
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

  const visit = (
    node: Ast.SpecNode,
    path: ReadonlyArray<string>,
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
            detectLeakedFibers: opts.detectLeakedFibers ?? cfg.detectLeakedFibers
          }
        }
        const childUnits = node.children.map((child) =>
          visit(
            child,
            nextPath,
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
        return visit(
          node.child,
          path,
          matrixKey,
          matrixBindings,
          fixtures,
          wrappers,
          suiteBindings,
          sharedOrder,
          concurrencyBindings,
          nextOverrides,
          cfg
        )
      }
      case "ForEach": {
        return visit(
          node.child,
          path,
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
        const hasRunEntry = node.entries.some(([, entry]) => {
          if (entry._tag === "Fixture") {
            return collectAllFixtures([entry.fixture], overridesById).some((f) => f.tier === "run")
          }
          return entry.override.replacement.tier === "run" ||
            collectAllFixtures([entry.override.replacement], overridesById).some((f) => f.tier === "run")
        })
        const mode = node.concurrency ?? (hasRunEntry ? "sequential" : "parallel")

        const branchUnits: Array<ExecutionUnit> = []
        for (const [entryName, entry] of node.entries) {
          const branchTag = `${node.tagPrefix}:${entryName}`
          const branchPath = [...path, `[${entryName}]`]
          const nextMatrixKey = matrixKey.length > 0 ? `${matrixKey}|${branchTag}` : branchTag
          const nextMatrixBindings = [...matrixBindings, nextMatrixKey]
          const branchOrderWithMatrix: ReadonlyArray<SharedBinding> = [
            ...sharedOrder,
            { _tag: "MatrixRun", key: nextMatrixKey }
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
            branchUnits.push(
              visit(
                node.child,
                branchPath,
                nextMatrixKey,
                nextMatrixBindings,
                fixtures,
                wrappers,
                suiteBindings,
                branchOrderWithMatrix,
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
        }
        return visit(
          node.child,
          path,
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
          detectLeakedFibers: opts?.detectLeakedFibers ?? cfg.detectLeakedFibers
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
  const rootUnits = nodes.map((node) => visit(node, [], "", [], [], [], [], [], [], emptyOverrides, baseConfig))

  return {
    tests,
    execution: collapseUnits("Parallel", rootUnits),
    hasOnly: tests.some((t) => t.config.only)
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
    allowZeroAssertions: false,
    detectLeakedFibers: true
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

  const matched = flattened.tests.filter((t) =>
    matchesFilter(t, options.filter) &&
    matchesTag(t, options.tag)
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
    preRunFailures
  }
}
