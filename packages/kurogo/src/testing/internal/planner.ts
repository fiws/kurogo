import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import type * as PlayHarness from "../PlayHarness.ts"
import type * as Reporter from "../Reporter.ts"
import type * as Spec from "../Spec.ts"
import * as Ast from "./ast.ts"
import * as InternalPlayPreset from "./playPreset.ts"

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
  readonly defaultArtifactPolicy: PlayHarness.ArtifactPolicy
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
  readonly sequential: boolean
  readonly artifacts: PlayHarness.ArtifactPolicy
  readonly allowZeroAssertions: boolean
  readonly allowZeroAssertionsReason?: string | undefined
  readonly detectLeakedFibers: boolean
}

/** @internal */
export interface ScopedHarness {
  readonly harness: Ast.HarnessInternal
  readonly matrixScopeKey: string
}

/** @internal */
export interface SuiteBinding {
  readonly key: string
  readonly harness: Ast.HarnessInternal
}

/** @internal */
export interface ConcurrencyBinding {
  readonly key: string
  readonly limit: number
}

/** @internal */
export interface PlannedTest {
  readonly id: string
  readonly profile: string
  readonly path: ReadonlyArray<string>
  readonly name: string
  readonly site: string
  readonly kind: "test" | "prop"
  readonly runTest?: (() => Effect.Effect<unknown, unknown, unknown>) | undefined
  readonly propInputs?: ReadonlyArray<Spec.PropInput> | undefined
  readonly propRun?: ((values: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>) | undefined
  readonly propOptions?: Spec.PropOptions | undefined
  readonly harnesses: ReadonlyArray<ScopedHarness>
  readonly suiteBindings: ReadonlyArray<SuiteBinding>
  readonly concurrencyBindings: ReadonlyArray<ConcurrencyBinding>
  readonly config: EffectiveConfig
}

/** @internal */
export const collectAllHarnesses = (
  harnesses: ReadonlyArray<Ast.HarnessInternal>,
  overridesById?: ReadonlyMap<string, Ast.HarnessInternal> | undefined
): Array<Ast.HarnessInternal> => {
  const out: Array<Ast.HarnessInternal> = []
  const seen = new Set<Ast.HarnessInternal>()
  const walk = (raw: Ast.HarnessInternal) => {
    const h = overridesById?.get(raw.id) ?? raw
    if (seen.has(h)) return
    seen.add(h)
    for (const up of h.upstreams) walk(up.harness)
    out.push(h)
  }
  for (const h of harnesses) walk(h)
  return out
}

/** @internal */
export const unwrapScopedHarnesses = (
  scoped: ReadonlyArray<ScopedHarness>
): ReadonlyArray<Ast.HarnessInternal> => scoped.map((entry) => entry.harness)

/** @internal */
export const detectClockConflict = (
  scopedHarnesses: ReadonlyArray<ScopedHarness>,
  overridesById: ReadonlyMap<string, Ast.HarnessInternal>
): string | undefined => {
  const all = collectAllHarnesses(unwrapScopedHarnesses(scopedHarnesses), overridesById)
  const virtualH = all.find((h) => h.clock === "virtual")
  const liveH = all.find((h) => h.clock === "live")
  if (virtualH !== undefined && liveH !== undefined) {
    return `Clock conflict: virtual harness "${virtualH.id}" cannot run with live harness "${liveH.id}"`
  }
  return undefined
}

/** @internal */
export const getTestClockKind = (
  scopedHarnesses: ReadonlyArray<ScopedHarness>,
  overridesById: ReadonlyMap<string, Ast.HarnessInternal>
): "none" | "strict-virtual" | "bridged" => {
  const all = collectAllHarnesses(unwrapScopedHarnesses(scopedHarnesses), overridesById)
  const strict = all.find((h) => h.clock === "virtual")
  if (strict !== undefined) return "strict-virtual"
  const bridged = all.find((h) => h.isTestClock === true)
  return bridged !== undefined ? "bridged" : "none"
}

const coalesceAdjacentPlayPresets = (
  scopedHarnesses: ReadonlyArray<ScopedHarness>
): ReadonlyArray<ScopedHarness> => {
  const result: Array<ScopedHarness> = []
  for (const entry of scopedHarnesses) {
    const prev = result[result.length - 1]
    if (
      prev !== undefined &&
      prev.matrixScopeKey === entry.matrixScopeKey &&
      prev.harness.playPreset !== undefined &&
      entry.harness.playPreset !== undefined &&
      prev.harness.upstreams.length === 0 &&
      entry.harness.upstreams.length === 0
    ) {
      const mergedConfig = Ast.mergePlayPresetConfig(prev.harness.playPreset, {
        options: entry.harness.playPreset.options,
        context: entry.harness.playPreset.context,
        onFailureHooks: entry.harness.playPreset.onFailureHooks
      })
      result[result.length - 1] = {
        matrixScopeKey: prev.matrixScopeKey,
        harness: {
          ...prev.harness,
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

/** @internal */
export const flattenSpecs = (
  profile: ProfileConfigInternal,
  nodes: ReadonlyArray<Ast.SpecNode>,
  baseConfig: EffectiveConfig,
  overridesById: ReadonlyMap<string, Ast.HarnessInternal>
): { readonly tests: Array<PlannedTest>; readonly hasOnly: boolean } => {
  const tests: Array<PlannedTest> = []
  let hasOnly = false
  let suiteProvideCounter = 0
  let concurrencyCounter = 0
  let testCounter = 0

  const appendSuiteBindings = (
    existing: ReadonlyArray<SuiteBinding>,
    rawHarness: Ast.HarnessInternal
  ): ReadonlyArray<SuiteBinding> => {
    const resolvedRoot = overridesById.get(rawHarness.id) ?? rawHarness
    const allSuiteHarnesses = collectAllHarnesses([rawHarness], overridesById).filter((h) => h.tier === "suite")
    if (allSuiteHarnesses.length === 0) return existing
    const next = [...existing]
    for (const sh of allSuiteHarnesses) {
      // Do not duplicate an upstream suite harness already bound by an enclosing suite
      if (sh !== resolvedRoot && existing.some((b) => b.harness === sh || b.harness.id === sh.id)) {
        continue
      }
      next.push({
        key: `suite#${++suiteProvideCounter}:${sh.id}`,
        harness: sh
      })
    }
    return next
  }

  const visit = (
    node: Ast.SpecNode,
    path: ReadonlyArray<string>,
    matrixKey: string,
    harnesses: ReadonlyArray<ScopedHarness>,
    suiteBindings: ReadonlyArray<SuiteBinding>,
    concurrencyBindings: ReadonlyArray<ConcurrencyBinding>,
    cfg: EffectiveConfig
  ): void => {
    switch (node._tag) {
      case "Suite": {
        const nextPath = node.name.length > 0 ? [...path, node.name] : path
        const opts = node.options
        let nextCfg = cfg
        let nextConcurrencyBindings = concurrencyBindings
        if (opts !== undefined) {
          if (opts.only === true) hasOnly = true
          if (Predicate.isNumber(opts.concurrency) && opts.concurrency > 0) {
            nextConcurrencyBindings = [
              ...concurrencyBindings,
              { key: `subtree-conc#${++concurrencyCounter}`, limit: opts.concurrency }
            ]
          }
          nextCfg = {
            ...cfg,
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
            ...(opts.teardownTimeout !== undefined ? { teardownTimeout: opts.teardownTimeout } : {}),
            ...(opts.retries !== undefined ? { retries: opts.retries, retrySchedule: undefined } : {}),
            ...(opts.tags !== undefined ? { tags: [...cfg.tags, ...opts.tags] } : {}),
            sequential: cfg.sequential || opts.concurrency === "sequential",
            ...(opts.artifacts !== undefined ? { artifacts: opts.artifacts } : {}),
            ...(opts.skip !== undefined && cfg.skipReason === undefined ? { skipReason: opts.skip } : {}),
            only: cfg.only || opts.only === true
          }
        }
        for (const child of node.children) {
          visit(child, nextPath, matrixKey, harnesses, suiteBindings, nextConcurrencyBindings, nextCfg)
        }
        return
      }
      case "Provide": {
        const nextHarnesses: ReadonlyArray<ScopedHarness> = [
          ...harnesses,
          { harness: node.harness, matrixScopeKey: matrixKey }
        ]
        const nextSuiteBindings = appendSuiteBindings(suiteBindings, node.harness)
        visit(node.child, path, matrixKey, nextHarnesses, nextSuiteBindings, concurrencyBindings, cfg)
        return
      }
      case "Matrix": {
        for (const [entryName, entryHarness] of node.entries) {
          const branchTag = `${node.tagPrefix}:${entryName}`
          const branchPath = [...path, `[${entryName}]`]
          const nextMatrixKey = matrixKey.length > 0 ? `${matrixKey}|${branchTag}` : branchTag
          const nextHarnesses: ReadonlyArray<ScopedHarness> = [
            ...harnesses,
            { harness: entryHarness, matrixScopeKey: nextMatrixKey }
          ]
          const nextSuiteBindings = appendSuiteBindings(suiteBindings, entryHarness)
          visit(
            node.child,
            branchPath,
            nextMatrixKey,
            nextHarnesses,
            nextSuiteBindings,
            concurrencyBindings,
            { ...cfg, tags: [...cfg.tags, branchTag] }
          )
        }
        return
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
            if (t.mode === "sequential") {
              nextCfg = { ...cfg, sequential: true }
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
        visit(node.child, path, matrixKey, harnesses, suiteBindings, nextConcurrencyBindings, nextCfg)
        return
      }
      case "Test":
      case "Prop": {
        const opts = node.options
        if (opts?.only === true) hasOnly = true
        const combinedTags = [...cfg.tags, ...(opts?.tags ?? [])]
        const tagSkip = cfg.skipForTags.find((entry) => combinedTags.includes(entry.tag))
        const skipReason = cfg.skipReason ?? opts?.skip ?? tagSkip?.reason
        const allowZeroAssertions = cfg.allowZeroAssertions || opts?.allowZeroAssertions === true
        const allowZeroAssertionsReason = opts?.allowZeroAssertionsReason ?? cfg.allowZeroAssertionsReason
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
          ...(allowZeroAssertionsReason !== undefined ? { allowZeroAssertionsReason } : {}),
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
            concurrencyBindings,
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
            concurrencyBindings,
            config: effective
          })
        }
        return
      }
    }
  }

  const rootHarnesses: Array<ScopedHarness> = profile.harness !== undefined
    ? [{ harness: profile.harness, matrixScopeKey: "" }]
    : []
  const profileBaseConfig: EffectiveConfig = {
    ...baseConfig,
    tags: [...baseConfig.tags, ...profile.tags]
  }

  for (const node of nodes) {
    visit(node, [], "", rootHarnesses, [], [], profileBaseConfig)
  }

  return { tests, hasOnly }
}

/** @internal */
export const matchesFilter = (test: PlannedTest, filter: string | undefined): boolean => {
  if (filter === undefined || filter.trim().length === 0) return true
  const haystack = `${test.profile} ${test.path.join(" > ")}`.toLowerCase()
  return haystack.includes(filter.trim().toLowerCase())
}

/** @internal */
export const matchesTag = (test: PlannedTest, tagFilter: string | undefined): boolean => {
  if (tagFilter === undefined || tagFilter.trim().length === 0) return true
  return test.config.tags.includes(tagFilter.trim())
}
