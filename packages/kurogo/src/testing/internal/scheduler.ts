import type * as Ast from "./ast.ts"
import * as Planner from "./planner.ts"

/** @internal */
export interface GlobalFixtureDescriptor {
  readonly key: string
  readonly fixture: Ast.FixtureInternal
  readonly matrixScopeKey: string
  readonly overridesById: ReadonlyMap<string, Planner.ScopedOverride>
  readonly upstreamKeys: ReadonlyArray<{ readonly key: string; readonly merge: boolean }>
}

/** @internal */
export interface IndexedPlanFixtures {
  readonly inlineIds: WeakMap<Ast.FixtureInternal, number>
  readonly overrideIds: WeakMap<Ast.FixtureInternal, number>
  readonly inlineCount: number
  readonly overrideCount: number
  readonly globalFixturesByKey: ReadonlyMap<string, GlobalFixtureDescriptor>
  readonly globalCapacityKeys: ReadonlySet<string>
  readonly explicitTestAttemptCapacityKeys: ReadonlySet<string>
  readonly capacityLimitByKey: ReadonlyMap<string, number>
  readonly capacityKeysByTestId: ReadonlyMap<string, ReadonlySet<string>>
}

const assignSeq = (
  map: WeakMap<Ast.FixtureInternal, number>,
  fixture: Ast.FixtureInternal,
  counter: { value: number }
): number => {
  let seq = map.get(fixture)
  if (seq === undefined) {
    seq = ++counter.value
    map.set(fixture, seq)
  }
  return seq
}

/** @internal */
export const computeCapacityKey = (
  fixture: Ast.FixtureInternal,
  overridesById: ReadonlyMap<string, Planner.ScopedOverride>,
  inlineIds: WeakMap<Ast.FixtureInternal, number>,
  overrideIds: WeakMap<Ast.FixtureInternal, number>,
  inlineCounter: { value: number },
  overrideCounter: { value: number }
): string => {
  const ov = overridesById.get(fixture.id)
  if (ov !== undefined && ov.fixture === fixture) {
    return `cap:${fixture.id}~ov#${assignSeq(overrideIds, fixture, overrideCounter)}`
  }
  if (!fixture.explicitId) {
    return `cap:${fixture.id}#${assignSeq(inlineIds, fixture, inlineCounter)}`
  }
  return `cap:${fixture.id}`
}

const computeUpstreamKey = (
  rawFixture: Ast.FixtureInternal,
  overridesById: ReadonlyMap<string, Planner.ScopedOverride>,
  overrideIds: WeakMap<Ast.FixtureInternal, number>,
  overrideCounter: { value: number },
  seen: Set<Ast.FixtureInternal> = new Set()
): string => {
  const ov = overridesById.get(rawFixture.id)
  const fixture = ov !== undefined ? ov.fixture : rawFixture
  const selfTag = ov !== undefined
    ? `${fixture.id}~ov#${assignSeq(overrideIds, fixture, overrideCounter)}`
    : fixture.id
  if (seen.has(fixture) || fixture.upstreams.length === 0) return selfTag
  seen.add(fixture)
  const ups = fixture.upstreams.map(
    (up) => `${computeUpstreamKey(up.fixture, overridesById, overrideIds, overrideCounter, seen)}${up.merge ? "+" : ""}`
  )
  seen.delete(fixture)
  return `${selfTag}(${ups.join(",")})`
}

const computeCacheKey = (
  fixture: Ast.FixtureInternal,
  isOverridden: boolean,
  effectiveMatrixKey: string,
  overridesById: ReadonlyMap<string, Planner.ScopedOverride>,
  inlineIds: WeakMap<Ast.FixtureInternal, number>,
  overrideIds: WeakMap<Ast.FixtureInternal, number>,
  inlineCounter: { value: number },
  overrideCounter: { value: number }
): string => {
  const upstreamKeys = fixture.upstreams.map(
    (up) => `${computeUpstreamKey(up.fixture, overridesById, overrideIds, overrideCounter)}${up.merge ? "+" : ""}`
  )
  let baseKey: string
  if (isOverridden) {
    baseKey = `${fixture.id}~ov#${assignSeq(overrideIds, fixture, overrideCounter)}`
  } else if (fixture.explicitId) {
    baseKey = fixture.id
  } else {
    baseKey = `${fixture.id}#${assignSeq(inlineIds, fixture, inlineCounter)}`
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

/**
 * Deterministically assigns inline/override sequence IDs and indexes all
 * `"global"` fixtures across `plannedTests` in exact plan order so coordinator
 * and worker processes always derive identical fixture cache keys and capacity
 * permit keys regardless of execution order.
 *
 * @internal
 */
export const indexPlanFixtures = (plannedTests: ReadonlyArray<Planner.PlannedTest>): IndexedPlanFixtures => {
  const inlineIds = new WeakMap<Ast.FixtureInternal, number>()
  const overrideIds = new WeakMap<Ast.FixtureInternal, number>()
  const inlineCounter = { value: 0 }
  const overrideCounter = { value: 0 }
  const globalFixturesByKey = new Map<string, GlobalFixtureDescriptor>()
  const globalCapacityKeys = new Set<string>()
  const explicitTestAttemptCapacityKeys = new Set<string>()
  const capacityLimitByKey = new Map<string, number>()
  const capacityKeysByTestId = new Map<string, Set<string>>()

  for (const test of plannedTests) {
    const testCapKeys = new Set<string>()
    capacityKeysByTestId.set(test.id, testCapKeys)

    const walk = (
      raw: Ast.FixtureInternal,
      matrixScopeKey: string,
      seen: Set<Ast.FixtureInternal>
    ): string => {
      const ov = test.overridesById.get(raw.id)
      const f = ov !== undefined ? ov.fixture : raw
      const isOverridden = ov !== undefined
      const effectiveMk = ov !== undefined && ov.matrixScopeKey.length > 0
        ? ov.matrixScopeKey
        : matrixScopeKey

      // Compute cache key in exact same order as buildFixtureInStores
      const key = computeCacheKey(
        f,
        isOverridden,
        effectiveMk,
        test.overridesById,
        inlineIds,
        overrideIds,
        inlineCounter,
        overrideCounter
      )

      if (seen.has(f)) return key
      seen.add(f)

      const upstreamKeys: Array<{ readonly key: string; readonly merge: boolean }> = []
      for (const up of f.upstreams) {
        const upResolved = test.overridesById.get(up.fixture.id)?.fixture ?? up.fixture
        const upMk = upResolved.tier === "global" && f.tier !== "global" ? "" : effectiveMk
        const upKey = walk(up.fixture, upMk, seen)
        if (upResolved.tier === "global") {
          upstreamKeys.push({ key: upKey, merge: up.merge })
        }
      }

      if (f.tier === "global" && !globalFixturesByKey.has(key)) {
        globalFixturesByKey.set(key, {
          key,
          fixture: f,
          matrixScopeKey: effectiveMk,
          overridesById: test.overridesById,
          upstreamKeys
        })
      }

      if (f.capacity._tag !== "Unbounded") {
        const capKey = computeCapacityKey(
          f,
          test.overridesById,
          inlineIds,
          overrideIds,
          inlineCounter,
          overrideCounter
        )
        const limit = f.capacity._tag === "Exclusive" ? 1 : Math.max(1, f.capacity.permits)
        if (!capacityLimitByKey.has(capKey)) {
          capacityLimitByKey.set(capKey, limit)
        }
        testCapKeys.add(capKey)
        if (f.tier === "global") {
          globalCapacityKeys.add(capKey)
        } else if ((f.tier === "test" || f.tier === "attempt") && f.explicitId) {
          explicitTestAttemptCapacityKeys.add(capKey)
        }
      }
      return key
    }

    for (const sf of test.fixtures) {
      walk(sf.fixture, sf.matrixScopeKey, new Set())
    }
  }

  return {
    inlineIds,
    overrideIds,
    inlineCount: inlineCounter.value,
    overrideCount: overrideCounter.value,
    globalFixturesByKey,
    globalCapacityKeys,
    explicitTestAttemptCapacityKeys,
    capacityLimitByKey,
    capacityKeysByTestId
  }
}

/** @internal */
export interface WorkUnit {
  readonly unitId: number
  readonly testIds: ReadonlyArray<string>
  /** Suite keys closed immediately on the worker upon unit completion. */
  readonly suiteKeysToClose: ReadonlyArray<string>
  /** Coordinator-coordinated shared scopes (MatrixBranch + outer Suite enclosing a matrix) in outer-to-inner lexical order. */
  readonly coordinatedSharedOrder: ReadonlyArray<Planner.SharedBinding>
  /** When set, all units carrying the same key are pinned to the same worker process so enclosing suite stores stay single-build. */
  readonly pinnedGroupKey?: string | undefined
}

/** @internal */
export type ScheduleNode =
  | {
    readonly _tag: "ParallelBatch"
    readonly units: ReadonlyArray<WorkUnit>
  }
  | {
    readonly _tag: "SequentialPhases"
    readonly phases: ReadonlyArray<ScheduleNode>
  }
  | {
    readonly _tag: "ParallelPhases"
    readonly branches: ReadonlyArray<ScheduleNode>
  }

/** @internal */
export interface CompiledSchedule {
  readonly root: ScheduleNode
  readonly allUnits: ReadonlyArray<WorkUnit>
  readonly skippedOrInvalidTests: ReadonlyArray<Planner.PlannedTest>
  readonly runnableTests: ReadonlyArray<Planner.PlannedTest>
  readonly crossWorkerPermitKeys: ReadonlyMap<string, number>
  readonly maxParallelUnits: number
}

const isRunnableTest = (test: Planner.PlannedTest): boolean =>
  test.config.skipReason === undefined &&
  Planner.detectClockConflict(test.fixtures, test.overridesById) === undefined

const collectUnitTests = (unit: Planner.ExecutionUnit, out: Array<Planner.PlannedTest>): void => {
  if (unit._tag === "Test") {
    out.push(unit.test)
    return
  }
  for (const item of unit.items) {
    collectUnitTests(item, out)
  }
}

/**
 * Compiles a `PlannedRun`'s `ExecutionUnit` tree into AST-aware dynamic
 * work-stealing units, sequential matrix barriers, and parallel branches:
 *
 * - Sequential `Spec.matrix` branches become `SequentialPhases` barriers while
 *   unrelated parallel sibling specs run concurrently alongside them inside
 *   `ParallelPhases` (never collapsing the whole run to sequential).
 * - Within a parallel batch, `Spec.sequential` subtrees (`limit === 1`) and
 *   `suite`-fixture scopes (`Fixture.suite`, `Spec.provideShared`,
 *   `Spec.beforeAll`) are grouped into atomic `WorkUnit`s.
 * - Any `suite` fixture that encloses a `Spec.matrix` (either sequential or
 *   parallel) is pinned to a single worker via `pinnedGroupKey` and coordinated
 *   by the coordinator in exact reverse `sharedOrder` so inner matrix branches
 *   always tear down before the outer suite fixture (strict LIFO, single build).
 * - Cross-worker permit budgets (global fixture `capacity`, explicit-ID
 *   `test`/`attempt` capacities spanning multiple units, and any
 *   `Spec.concurrency(n)` / `Spec.sequential` binding spanning multiple units)
 *   are collected for coordinator-level enforcement.
 *
 * @internal
 */
export const compileSchedule = (
  plannedRun: Planner.PlannedRun,
  indexed: IndexedPlanFixtures
): CompiledSchedule => {
  const skippedOrInvalidTests: Array<Planner.PlannedTest> = []
  const runnableTests: Array<Planner.PlannedTest> = []

  for (const t of plannedRun.plannedTests) {
    if (isRunnableTest(t)) {
      runnableTests.push(t)
    } else {
      skippedOrInvalidTests.push(t)
    }
  }

  // Detect any suite binding that lexically encloses a MatrixBranch in any test's sharedOrder
  const suitesEnclosingMatrix = new Set<string>()
  for (const t of runnableTests) {
    let sawMatrixAfterSuite = false
    for (let i = t.sharedOrder.length - 1; i >= 0; i--) {
      const item = t.sharedOrder[i]!
      if (item._tag === "MatrixBranch") {
        sawMatrixAfterSuite = true
      } else if (sawMatrixAfterSuite) {
        suitesEnclosingMatrix.add(item.key)
      }
    }
  }

  interface RawWorkUnit {
    readonly unitId: number
    readonly tests: ReadonlyArray<Planner.PlannedTest>
  }

  let nextUnitId = 0
  const rawUnits: Array<RawWorkUnit> = []

  const groupParallelTestsIntoRawUnits = (tests: ReadonlyArray<Planner.PlannedTest>): ReadonlyArray<RawWorkUnit> => {
    const runnable = tests.filter(isRunnableTest)
    if (runnable.length === 0) return []

    // Union-Find groups tests that share any `limit === 1` concurrencyBinding OR any suiteBinding
    const parent = new Map<string, string>()
    const find = (x: string): string => {
      let cur = x
      while (parent.get(cur) !== cur) {
        cur = parent.get(cur)!
      }
      let p = x
      while (p !== cur) {
        const next = parent.get(p)!
        parent.set(p, cur)
        p = next
      }
      return cur
    }
    const union = (a: string, b: string): void => {
      const ra = find(a)
      const rb = find(b)
      if (ra !== rb) parent.set(rb, ra)
    }

    for (const t of runnable) {
      parent.set(t.id, t.id)
    }

    const firstByGroupKey = new Map<string, string>()
    const bindGroup = (groupKey: string, testId: string): void => {
      const prev = firstByGroupKey.get(groupKey)
      if (prev === undefined) {
        firstByGroupKey.set(groupKey, testId)
      } else {
        union(prev, testId)
      }
    }

    for (const t of runnable) {
      for (const cb of t.concurrencyBindings) {
        if (cb.limit === 1) {
          bindGroup(`seq:${cb.key}`, t.id)
        }
      }
      for (const sb of t.suiteBindings) {
        bindGroup(`suite:${sb.key}`, t.id)
      }
    }

    const grouped = new Map<string, Array<Planner.PlannedTest>>()
    for (const t of runnable) {
      const root = find(t.id)
      let bucket = grouped.get(root)
      if (bucket === undefined) {
        bucket = []
        grouped.set(root, bucket)
      }
      bucket.push(t)
    }

    const out: Array<RawWorkUnit> = []
    for (const bucket of grouped.values()) {
      const unit: RawWorkUnit = {
        unitId: ++nextUnitId,
        tests: bucket
      }
      out.push(unit)
      rawUnits.push(unit)
    }
    return out
  }

  type RawScheduleNode =
    | { readonly _tag: "ParallelBatch"; readonly units: ReadonlyArray<RawWorkUnit> }
    | { readonly _tag: "SequentialPhases"; readonly phases: ReadonlyArray<RawScheduleNode> }
    | { readonly _tag: "ParallelPhases"; readonly branches: ReadonlyArray<RawScheduleNode> }

  const containsSequential = (unit: Planner.ExecutionUnit): boolean =>
    unit._tag === "Sequential" || (unit._tag === "Parallel" && unit.items.some(containsSequential))

  const buildRawNode = (unit: Planner.ExecutionUnit): RawScheduleNode => {
    if (unit._tag === "Sequential") {
      return {
        _tag: "SequentialPhases",
        phases: unit.items.map(buildRawNode)
      }
    }
    if (unit._tag === "Test") {
      return {
        _tag: "ParallelBatch",
        units: groupParallelTestsIntoRawUnits([unit.test])
      }
    }
    // Parallel: if pure parallel, flatten into one work-stealing batch.
    // If some siblings contain Sequential nodes (e.g. Spec.matrix), batch all
    // non-sequential siblings together and run them concurrently alongside the
    // sequential branches inside ParallelPhases!
    if (!containsSequential(unit)) {
      const flatTests: Array<Planner.PlannedTest> = []
      collectUnitTests(unit, flatTests)
      return {
        _tag: "ParallelBatch",
        units: groupParallelTestsIntoRawUnits(flatTests)
      }
    }
    const nonSeqTests: Array<Planner.PlannedTest> = []
    const seqBranches: Array<RawScheduleNode> = []
    for (const item of unit.items) {
      if (containsSequential(item)) {
        seqBranches.push(buildRawNode(item))
      } else {
        collectUnitTests(item, nonSeqTests)
      }
    }
    const branches: Array<RawScheduleNode> = []
    if (nonSeqTests.length > 0) {
      const grouped = groupParallelTestsIntoRawUnits(nonSeqTests)
      if (grouped.length > 0) {
        branches.push({ _tag: "ParallelBatch", units: grouped })
      }
    }
    for (const sb of seqBranches) {
      branches.push(sb)
    }
    if (branches.length === 1) return branches[0]!
    return {
      _tag: "ParallelPhases",
      branches
    }
  }

  const rawRoot = buildRawNode(plannedRun.execution)

  // Determine which SuiteBindings must be coordinator-coordinated (and worker-pinned):
  // 1. Any suite binding enclosing a MatrixBranch (for strict reverse sharedOrder LIFO), OR
  // 2. Any suite binding spanning >1 WorkUnit (e.g., enclosing a sequential Spec.matrix).
  const unitsPerSuiteKey = new Map<string, Set<number>>()
  for (const ru of rawUnits) {
    for (const t of ru.tests) {
      for (const sb of t.suiteBindings) {
        let set = unitsPerSuiteKey.get(sb.key)
        if (set === undefined) {
          set = new Set()
          unitsPerSuiteKey.set(sb.key, set)
        }
        set.add(ru.unitId)
      }
    }
  }

  const coordinatedSuiteKeys = new Set<string>(suitesEnclosingMatrix)
  for (const [suiteKey, unitSet] of unitsPerSuiteKey) {
    if (unitSet.size > 1) {
      coordinatedSuiteKeys.add(suiteKey)
    }
  }

  // Union-Find over units sharing any coordinatedSuiteKey to derive a canonical pinnedGroupKey
  const pinParent = new Map<number, number>()
  const findPin = (x: number): number => {
    let cur = x
    while (pinParent.get(cur) !== cur) {
      cur = pinParent.get(cur)!
    }
    let p = x
    while (p !== cur) {
      const next = pinParent.get(p)!
      pinParent.set(p, cur)
      p = next
    }
    return cur
  }
  const unionPin = (a: number, b: number): void => {
    const ra = findPin(a)
    const rb = findPin(b)
    if (ra !== rb) pinParent.set(rb, ra)
  }
  for (const ru of rawUnits) pinParent.set(ru.unitId, ru.unitId)
  const pinnedUnitIds = new Set<number>()
  for (const suiteKey of coordinatedSuiteKeys) {
    const unitSet = unitsPerSuiteKey.get(suiteKey)
    if (unitSet === undefined) continue
    let first: number | undefined = undefined
    for (const uid of unitSet) {
      pinnedUnitIds.add(uid)
      if (first === undefined) first = uid
      else unionPin(first, uid)
    }
  }

  const finalizedById = new Map<number, WorkUnit>()
  const allUnits: Array<WorkUnit> = []

  for (const ru of rawUnits) {
    const localSuiteKeys: Array<string> = []
    const localSuiteSeen = new Set<string>()
    const coordinatedShared: Array<Planner.SharedBinding> = []
    const coordinatedSeen = new Set<string>()

    for (const t of ru.tests) {
      for (const item of t.sharedOrder) {
        if (item._tag === "MatrixBranch") {
          const id = `MatrixBranch:${item.key}`
          if (!coordinatedSeen.has(id)) {
            coordinatedSeen.add(id)
            coordinatedShared.push(item)
          }
        } else if (coordinatedSuiteKeys.has(item.key)) {
          const id = `Suite:${item.key}`
          if (!coordinatedSeen.has(id)) {
            coordinatedSeen.add(id)
            coordinatedShared.push(item)
          }
        } else if (!localSuiteSeen.has(item.key)) {
          localSuiteSeen.add(item.key)
          localSuiteKeys.push(item.key)
        }
      }
    }

    const pinnedGroupKey = pinnedUnitIds.has(ru.unitId) ? `pin#${findPin(ru.unitId)}` : undefined
    const unit: WorkUnit = {
      unitId: ru.unitId,
      testIds: ru.tests.map((t) => t.id),
      suiteKeysToClose: localSuiteKeys,
      coordinatedSharedOrder: coordinatedShared,
      ...(pinnedGroupKey !== undefined ? { pinnedGroupKey } : {})
    }
    finalizedById.set(ru.unitId, unit)
    allUnits.push(unit)
  }

  const unitPriorityById = new Map<number, number>()
  for (const ru of rawUnits) {
    let maxPriority = Number.NEGATIVE_INFINITY
    for (const t of ru.tests) {
      if (t.config.priority > maxPriority) maxPriority = t.config.priority
    }
    unitPriorityById.set(ru.unitId, Number.isFinite(maxPriority) ? maxPriority : 0)
  }

  const finalizeNode = (node: RawScheduleNode): ScheduleNode => {
    switch (node._tag) {
      case "ParallelBatch": {
        const units = node.units.map((u) => finalizedById.get(u.unitId)!)
        // Stable longest-first scheduling within parallel batches (higher priority starts first)
        units.sort((a, b) => (unitPriorityById.get(b.unitId) ?? 0) - (unitPriorityById.get(a.unitId) ?? 0))
        return {
          _tag: "ParallelBatch",
          units
        }
      }
      case "SequentialPhases":
        return {
          _tag: "SequentialPhases",
          phases: node.phases.map(finalizeNode)
        }
      case "ParallelPhases":
        return {
          _tag: "ParallelPhases",
          branches: node.branches.map(finalizeNode)
        }
    }
  }

  const root = finalizeNode(rawRoot)

  // Compute cross-worker permit budgets:
  // 1. All "global" fixtures with capacity !== Unbounded
  // 2. Any explicit-ID "test"/"attempt" capacity referenced by > 1 work unit
  // 3. Any concurrencyBinding (Spec.concurrency(n) / Spec.sequential) referenced by > 1 work unit
  const crossWorkerPermitKeys = new Map<string, number>()
  for (const key of indexed.globalCapacityKeys) {
    const limit = indexed.capacityLimitByKey.get(key)
    if (limit !== undefined) {
      crossWorkerPermitKeys.set(key, limit)
    }
  }

  const unitByTestId = new Map<string, number>()
  for (const u of allUnits) {
    for (const id of u.testIds) {
      unitByTestId.set(id, u.unitId)
    }
  }

  const unitsPerExplicitCapKey = new Map<string, Set<number>>()
  const unitsPerConcKey = new Map<string, Set<number>>()
  const concLimitByKey = new Map<string, number>()

  for (const t of runnableTests) {
    const uid = unitByTestId.get(t.id)
    if (uid === undefined) continue

    const testCaps = indexed.capacityKeysByTestId.get(t.id)
    if (testCaps !== undefined) {
      for (const capKey of testCaps) {
        if (indexed.explicitTestAttemptCapacityKeys.has(capKey)) {
          let set = unitsPerExplicitCapKey.get(capKey)
          if (set === undefined) {
            set = new Set()
            unitsPerExplicitCapKey.set(capKey, set)
          }
          set.add(uid)
        }
      }
    }

    for (const cb of t.concurrencyBindings) {
      concLimitByKey.set(cb.key, cb.limit)
      let set = unitsPerConcKey.get(cb.key)
      if (set === undefined) {
        set = new Set()
        unitsPerConcKey.set(cb.key, set)
      }
      set.add(uid)
    }
  }

  for (const [capKey, unitSet] of unitsPerExplicitCapKey) {
    if (unitSet.size > 1) {
      const limit = indexed.capacityLimitByKey.get(capKey)
      if (limit !== undefined) {
        crossWorkerPermitKeys.set(capKey, limit)
      }
    }
  }

  for (const [key, unitSet] of unitsPerConcKey) {
    if (unitSet.size > 1) {
      crossWorkerPermitKeys.set(key, Math.max(1, concLimitByKey.get(key) ?? 1))
    }
  }

  const maxBatchSize = (node: ScheduleNode): number => {
    switch (node._tag) {
      case "ParallelBatch":
        return node.units.length
      case "SequentialPhases": {
        let max = 0
        for (const p of node.phases) {
          const n = maxBatchSize(p)
          if (n > max) max = n
        }
        return max
      }
      case "ParallelPhases": {
        let sum = 0
        for (const b of node.branches) {
          sum += maxBatchSize(b)
        }
        return sum
      }
    }
  }

  return {
    root,
    allUnits,
    skippedOrInvalidTests,
    runnableTests,
    crossWorkerPermitKeys,
    maxParallelUnits: maxBatchSize(root)
  }
}
