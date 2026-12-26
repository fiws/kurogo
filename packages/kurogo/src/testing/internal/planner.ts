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
  readonly filter?: string | ReadonlyArray<string> | undefined
  readonly tag?: string | ReadonlyArray<string> | undefined
  readonly profile?: string | ReadonlyArray<string> | undefined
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
  readonly artifacts: PlayHarness.ArtifactPolicy
  readonly allowZeroAssertions: boolean
  readonly allowZeroAssertionsReason?: string | undefined
  readonly detectLeakedFibers: boolean
}

/** @internal */
export interface ScopedHarness {
  readonly harness: Ast.HarnessInternal
  readonly matrixScopeKey: string
  readonly suiteBindingKey?: string | undefined
  readonly suiteBindingKeys?: ReadonlyMap<Ast.HarnessInternal, string> | undefined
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
export interface ListedTest {
  readonly id: string
  readonly profile: string
  readonly path: ReadonlyArray<string>
  readonly name: string
  readonly tags: ReadonlyArray<string>
  readonly site: string
  readonly skipped: boolean
  readonly skipReason?: string | undefined
}

/** @internal */
export interface PlannedProfileEntry {
  readonly profile: ProfileConfigInternal
  readonly overridesById: ReadonlyMap<string, Ast.HarnessInternal>
  readonly tests: ReadonlyArray<PlannedTest>
}

/** @internal */
export interface PlannedRun {
  readonly profiles: ReadonlyArray<PlannedProfileEntry>
  readonly tests: ReadonlyArray<ListedTest>
  readonly totalTests: number
  readonly profileNames: ReadonlyArray<string>
  readonly preRunFailures: ReadonlyArray<Reporter.TestFailure>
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
        onFailureHooks: entry.harness.playPreset.onFailureHooks,
        initScripts: entry.harness.playPreset.initScripts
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
  let suiteProvideCounter = 0
  let concurrencyCounter = 0
  let testCounter = 0

  const appendSuiteBindings = (
    existing: ReadonlyArray<SuiteBinding>,
    rawHarness: Ast.HarnessInternal
  ): {
    readonly suiteBindings: ReadonlyArray<SuiteBinding>
    readonly suiteBindingKey?: string | undefined
    readonly suiteBindingKeys?: ReadonlyMap<Ast.HarnessInternal, string> | undefined
  } => {
    const resolvedRoot = overridesById.get(rawHarness.id) ?? rawHarness
    const allSuiteHarnesses = collectAllHarnesses([rawHarness], overridesById).filter((h) => h.tier === "suite")
    if (allSuiteHarnesses.length === 0) return { suiteBindings: existing }
    const next = [...existing]
    const keysMap = new Map<Ast.HarnessInternal, string>()
    let rootKey: string | undefined = undefined
    for (const sh of allSuiteHarnesses) {
      if (sh !== resolvedRoot) {
        // Reuse the innermost enclosing SuiteBinding for an upstream suite harness already bound
        let matchedKey: string | undefined = undefined
        for (let i = existing.length - 1; i >= 0; i--) {
          const b = existing[i]
          if (b.harness === sh || b.harness.id === sh.id) {
            matchedKey = b.key
            break
          }
        }
        if (matchedKey !== undefined) {
          keysMap.set(sh, matchedKey)
          continue
        }
      }
      const key = `suite#${++suiteProvideCounter}:${sh.id}`
      next.push({ key, harness: sh })
      keysMap.set(sh, key)
      if (sh === resolvedRoot) {
        rootKey = key
      }
    }
    return {
      suiteBindings: next,
      ...(rootKey !== undefined ? { suiteBindingKey: rootKey } : {}),
      suiteBindingKeys: keysMap
    }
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
        for (const child of node.children) {
          visit(child, nextPath, matrixKey, harnesses, suiteBindings, nextConcurrencyBindings, nextCfg)
        }
        return
      }
      case "Provide": {
        const bound = appendSuiteBindings(suiteBindings, node.harness)
        const nextHarnesses: ReadonlyArray<ScopedHarness> = [
          ...harnesses,
          {
            harness: node.harness,
            matrixScopeKey: matrixKey,
            ...(bound.suiteBindingKey !== undefined ? { suiteBindingKey: bound.suiteBindingKey } : {}),
            ...(bound.suiteBindingKeys !== undefined ? { suiteBindingKeys: bound.suiteBindingKeys } : {})
          }
        ]
        visit(node.child, path, matrixKey, nextHarnesses, bound.suiteBindings, concurrencyBindings, cfg)
        return
      }
      case "Matrix": {
        for (const [entryName, entryHarness] of node.entries) {
          const branchTag = `${node.tagPrefix}:${entryName}`
          const branchPath = [...path, `[${entryName}]`]
          const nextMatrixKey = matrixKey.length > 0 ? `${matrixKey}|${branchTag}` : branchTag
          const bound = appendSuiteBindings(suiteBindings, entryHarness)
          const nextHarnesses: ReadonlyArray<ScopedHarness> = [
            ...harnesses,
            {
              harness: entryHarness,
              matrixScopeKey: nextMatrixKey,
              ...(bound.suiteBindingKey !== undefined ? { suiteBindingKey: bound.suiteBindingKey } : {}),
              ...(bound.suiteBindingKeys !== undefined ? { suiteBindingKeys: bound.suiteBindingKeys } : {})
            }
          ]
          visit(
            node.child,
            branchPath,
            nextMatrixKey,
            nextHarnesses,
            bound.suiteBindings,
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
        visit(node.child, path, matrixKey, harnesses, suiteBindings, nextConcurrencyBindings, nextCfg)
        return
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

  let rootSuiteBindings: ReadonlyArray<SuiteBinding> = []
  let rootHarnesses: ReadonlyArray<ScopedHarness> = []
  if (profile.harness !== undefined) {
    const bound = appendSuiteBindings([], profile.harness)
    rootSuiteBindings = bound.suiteBindings
    rootHarnesses = [{
      harness: profile.harness,
      matrixScopeKey: "",
      ...(bound.suiteBindingKey !== undefined ? { suiteBindingKey: bound.suiteBindingKey } : {}),
      ...(bound.suiteBindingKeys !== undefined ? { suiteBindingKeys: bound.suiteBindingKeys } : {})
    }]
  }
  const profileBaseConfig: EffectiveConfig = {
    ...baseConfig,
    tags: [...baseConfig.tags, ...profile.tags]
  }

  for (const node of nodes) {
    visit(node, [], "", rootHarnesses, rootSuiteBindings, [], profileBaseConfig)
  }

  return { tests, hasOnly: tests.some((t) => t.config.only) }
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
  const haystack = `${test.profile} ${test.path.join(" > ")}`.toLowerCase()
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

/**
 * Resolves, validates, filters, and narrows a `RunPlanInternal` with `options`
 * without building any harnesses or executing tests. Shared by `executePlan`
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

  const seenProfileNames = new Set<string>()
  const duplicateProfileNames: Array<string> = []
  const duplicateSeen = new Set<string>()
  for (const p of plan.profiles) {
    if (seenProfileNames.has(p.name)) {
      if (!duplicateSeen.has(p.name)) {
        duplicateSeen.add(p.name)
        duplicateProfileNames.push(p.name)
      }
    } else {
      seenProfileNames.add(p.name)
    }
  }
  if (duplicateProfileNames.length > 0) {
    preRunFailures.push({
      _tag: "PreRunViolation",
      phase: "pre-run",
      message: `Duplicate profile name(s) in Runner.plan: ${duplicateProfileNames.join(", ")}`
    })
  }

  let activeProfiles: ReadonlyArray<ProfileConfigInternal> = plan.profiles
  if (options.profile !== undefined) {
    const rawRequested = Predicate.isString(options.profile) ? [options.profile] : options.profile
    if (rawRequested.length > 0) {
      const requestedSet = new Set<string>()
      const unknownProfiles: Array<string> = []
      const unknownSeen = new Set<string>()
      for (const raw of rawRequested) {
        const name = raw.trim()
        requestedSet.add(name)
        if (!seenProfileNames.has(name) && !unknownSeen.has(name)) {
          unknownSeen.add(name)
          unknownProfiles.push(name)
        }
      }
      if (unknownProfiles.length > 0) {
        const available = plan.profiles.map((p) => p.name).join(", ")
        const label = unknownProfiles.length === 1
          ? `Unknown profile "${unknownProfiles[0]}"`
          : `Unknown profiles ${unknownProfiles.map((u) => `"${u}"`).join(", ")}`
        preRunFailures.push({
          _tag: "PreRunViolation",
          phase: "pre-run",
          message: `${label}. Available profiles: ${available}`
        })
      }
      activeProfiles = plan.profiles.filter((p) => requestedSet.has(p.name))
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

  const allPlannedByProfile: Array<PlannedProfileEntry> = []
  for (const profile of activeProfiles) {
    const overridesById = new Map<string, Ast.HarnessInternal>()
    for (const ov of profile.overrides) {
      overridesById.set(ov.targetId, ov.replacement)
    }
    const flattened = flattenSpecs(profile, plan.specs, baseConfig, overridesById)
    allPlannedByProfile.push({ profile, overridesById, tests: flattened.tests })
  }

  if (options.forbidOnly === true) {
    const focused = allPlannedByProfile.flatMap((entry) =>
      entry.tests.filter((t) => t.config.only).map((t) => `${t.profile}: ${t.path.join(" > ")} (${t.site})`)
    )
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

  const matchedByProfile: ReadonlyArray<PlannedProfileEntry> = allPlannedByProfile.map(
    ({ overridesById, profile, tests }) => ({
      profile,
      overridesById,
      tests: tests.filter((t) =>
        matchesFilter(t, options.filter) &&
        matchesTag(t, options.tag)
      )
    })
  )

  const hasActiveOnly = matchedByProfile.some(({ tests }) =>
    tests.some((t) => t.config.only && t.config.skipReason === undefined)
  )

  const filteredByProfile: ReadonlyArray<PlannedProfileEntry> = hasActiveOnly
    ? matchedByProfile.map(({ overridesById, profile, tests }) => ({
      profile,
      overridesById,
      tests: tests.filter((t) => t.config.only)
    }))
    : matchedByProfile

  const listedTests: Array<ListedTest> = []
  for (const entry of filteredByProfile) {
    for (const t of entry.tests) {
      listedTests.push({
        id: t.id,
        profile: t.profile,
        path: [...t.path],
        name: t.name,
        tags: [...t.config.tags],
        site: t.site,
        skipped: t.config.skipReason !== undefined,
        ...(t.config.skipReason !== undefined ? { skipReason: t.config.skipReason } : {})
      })
    }
  }

  return {
    profiles: filteredByProfile,
    tests: listedTests,
    totalTests: listedTests.length,
    profileNames: filteredByProfile.map((entry) => entry.profile.name),
    preRunFailures
  }
}
