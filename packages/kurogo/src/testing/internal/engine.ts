import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Pull from "effect/Pull"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Reporter from "../Reporter.ts"
import type * as Ast from "./ast.ts"
import * as Attempt from "./attempt.ts"
import * as Classify from "./classify.ts"
import * as Planner from "./planner.ts"
import * as Protocol from "./protocol.ts"
import * as Runtime from "./runtime.ts"
import * as Scheduler from "./scheduler.ts"
import * as Stores from "./stores.ts"
import * as TerminalReporter from "./terminalReporter.ts"

const BAIL_SIGNAL = Symbol.for("kurogo/testing/BailSignal")

const maxTeardownMs = (
  defaultMs: number,
  fixtures: ReadonlyArray<Ast.FixtureInternal>
): number => {
  let max = defaultMs
  for (const f of fixtures) {
    if (f.teardownTimeout !== undefined) {
      const ms = Duration.toMillis(Duration.fromInputUnsafe(f.teardownTimeout))
      if (ms > max) max = ms
    }
  }
  return max
}

/** @internal */
export const executePlan = Effect.fnUntraced(function*<RPlatform = never>(
  plan: Planner.RunPlanInternal,
  options: Planner.RunOptionsInternal,
  precomputedPlan?: Planner.PlannedRun | undefined
): Effect.fn.Return<Reporter.RunReport, never, RPlatform | Reporter.TestReporter> {
  const reporter = yield* Reporter.TestReporter
  const emit = (event: Reporter.RunnerEvent): Effect.Effect<void> => reporter.onEvent(event)
  const platformContext = (yield* Effect.context<RPlatform>()).pipe(
    Context.omit(
      Reporter.TestReporter,
      Planner.WorkerSpawnerRef,
      Protocol.WorkerTransportRef,
      Planner.PrestartedWorkerPoolRef
    )
  )
  const liveClock = yield* Runtime.getRunnerLiveClock
  const runStartMs = liveClock.currentTimeMillisUnsafe()
  const customSpawner = yield* Planner.WorkerSpawnerRef
  const prestartedWorkers = yield* Planner.PrestartedWorkerPoolRef

  const plannedRun = precomputedPlan ?? Planner.planTests(plan, options)
  const preRunFailures = [...plannedRun.preRunFailures]
  const teardownFailures: Array<Reporter.TestFailure> = []
  const effectiveWorkers = options.workers ?? plan.defaultWorkers
  if (!Number.isInteger(effectiveWorkers) || effectiveWorkers < 1) {
    preRunFailures.push({
      _tag: "PreRunViolation",
      phase: "pre-run",
      message: `Invalid workers count: ${String(effectiveWorkers)} (expected positive integer)`
    })
  }

  const tests = plannedRun.plannedTests
  const indexed = Scheduler.indexPlanFixtures(tests)

  if (preRunFailures.length === 0 && effectiveWorkers > 1) {
    const schedule = Scheduler.compileSchedule(plannedRun, indexed)
    const hasClockConflictBail = options.bail === true &&
      schedule.skippedOrInvalidTests.some((t) => t.config.skipReason === undefined)

    if (schedule.runnableTests.length > 0 && !hasClockConflictBail && customSpawner === undefined) {
      if (options.workerEntry === undefined) {
        preRunFailures.push({
          _tag: "PreRunViolation",
          phase: "pre-run",
          message:
            `Multi-worker execution (workers=${effectiveWorkers}) requires \`workerEntry\` when called programmatically via Runner.run/Runner.stream. Use \`kurogo test --workers ${effectiveWorkers}\`, \`Runner.runCli(plan)\`, or provide \`workerEntry\` in RunOptions.`
        })
      } else if (Option.isNone(yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner))) {
        preRunFailures.push({
          _tag: "PreRunViolation",
          phase: "pre-run",
          message:
            `Multi-worker execution (workers=${effectiveWorkers}) requires \`ChildProcessSpawner\` (e.g. \`NodeServices.layer\`) to spawn worker processes.`
        })
      }
    }

    // Spawn worker processes only when >= 2 parallel work units can actually run concurrently;
    // otherwise fast-path in-process (zero child-process startup or TCP overhead).
    if (
      preRunFailures.length === 0 &&
      schedule.runnableTests.length > 0 &&
      !hasClockConflictBail &&
      schedule.maxParallelUnits > 1
    ) {
      const Coordinator = yield* Effect.promise(() => import("./coordinator.ts"))
      return yield* Coordinator.executePlanMultiWorker<RPlatform>(
        plan,
        options,
        plannedRun,
        indexed,
        schedule
      ).pipe(Effect.provideService(Runtime.RunnerLiveClock, liveClock))
    }
  }

  // Dispose any prestarted multi-worker pool immediately when taking the single-worker
  // or pre-run failure path so idle worker processes do not linger during execution.
  if (prestartedWorkers !== undefined) {
    yield* prestartedWorkers.dispose
  }

  const suiteCounts = TerminalReporter.computeSuiteCounts(tests)

  if (preRunFailures.length > 0) {
    yield* emit({
      _tag: "RunStarted",
      totalTests: plannedRun.totalTests,
      ...(options.seed !== undefined ? { seed: options.seed } : {})
    })
    const report: Reporter.RunReport = {
      passed: 0,
      flaky: 0,
      failed: 0,
      skipped: 0,
      blocked: 0,
      total: plannedRun.totalTests,
      durationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - runStartMs),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      preRunFailures,
      teardownFailures: [],
      results: []
    }
    yield* emit({ _tag: "RunFinished", report })
    return report
  }

  yield* emit({
    _tag: "RunStarted",
    totalTests: plannedRun.totalTests,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(suiteCounts !== undefined ? { suiteCounts } : {})
  })

  const allResults: Array<Reporter.TestResult> = []
  const artifactsRoot = options.artifactsDir ?? plan.artifactsDir
  const defaultBuildTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultBuildTimeout))
  const defaultTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultTeardownTimeout))
  const effectiveConcurrency = options.concurrency ?? plan.defaultConcurrency
  const globalConcurrencySemaphore = Semaphore.makeUnsafe(Math.max(1, effectiveConcurrency))
  let bailed = false

  const inlineIds = indexed.inlineIds
  let inlineCounter = indexed.inlineCount
  const overrideIds = indexed.overrideIds
  let overrideCounter = indexed.overrideCount

  const getInlineSeq = (f: Ast.FixtureInternal): number => {
    let seq = inlineIds.get(f)
    if (seq === undefined) {
      seq = ++inlineCounter
      inlineIds.set(f, seq)
    }
    return seq
  }

  const getOverrideSeq = (f: Ast.FixtureInternal): number => {
    let seq = overrideIds.get(f)
    if (seq === undefined) {
      seq = ++overrideCounter
      overrideIds.set(f, seq)
    }
    return seq
  }

  const getCapacityKey = (
    f: Ast.FixtureInternal,
    overridesById: ReadonlyMap<string, Planner.ScopedOverride>
  ): string => {
    const ov = overridesById.get(f.id)
    if (ov !== undefined && ov.fixture === f) {
      return `cap:${f.id}~ov#${getOverrideSeq(f)}`
    }
    if (!f.explicitId) {
      return `cap:${f.id}#${getInlineSeq(f)}`
    }
    return `cap:${f.id}`
  }

  const globalFixtures: Array<Ast.FixtureInternal> = []
  const workerFixtures: Array<Ast.FixtureInternal> = []
  const matrixGlobalTeardownByKey = new Map<string, number>()
  const matrixWorkerTeardownByKey = new Map<string, number>()
  const matrixCounts = new Map<string, number>()
  const suiteStores = new Map<string, {
    readonly store: Stores.TierStore
    readonly fixtureId: string
    remaining: number
  }>()
  const sharedRegistryOrder: Array<
    | { readonly _tag: "Suite"; readonly key: string }
    | { readonly _tag: "MatrixBranch"; readonly key: string }
  > = []
  const registeredSharedKeys = new Set<string>()
  const semaphores = new Map<string, Semaphore.Semaphore>()

  for (const test of tests) {
    if (test.config.skipReason !== undefined) continue
    if (Planner.detectClockConflict(test.fixtures, test.overridesById) !== undefined) continue

    for (const entry of test.sharedOrder) {
      const regKey = `${entry._tag}:${entry.key}`
      if (!registeredSharedKeys.has(regKey)) {
        registeredSharedKeys.add(regKey)
        sharedRegistryOrder.push(
          entry._tag === "Suite"
            ? { _tag: "Suite", key: entry.key }
            : { _tag: "MatrixBranch", key: entry.key }
        )
      }
    }

    for (const mk of test.matrixBindings) {
      matrixCounts.set(mk, (matrixCounts.get(mk) ?? 0) + 1)
    }

    const walkFixtureForBudgets = (
      raw: Ast.FixtureInternal,
      matrixScopeKey: string,
      seen: Set<Ast.FixtureInternal>
    ): void => {
      const ov = test.overridesById.get(raw.id)
      const f = ov !== undefined ? ov.fixture : raw
      if (seen.has(f)) return
      seen.add(f)
      const effectiveMk = ov !== undefined && ov.matrixScopeKey.length > 0
        ? ov.matrixScopeKey
        : matrixScopeKey

      for (const up of f.upstreams) {
        const upResolved = test.overridesById.get(up.fixture.id)?.fixture ?? up.fixture
        const upMk = upResolved.tier === "global" && f.tier !== "global" ? "" : effectiveMk
        walkFixtureForBudgets(up.fixture, upMk, seen)
      }

      if (f.tier === "global" || f.tier === "worker") {
        if (effectiveMk.length > 0) {
          if (f.tier === "global") {
            const prev = matrixGlobalTeardownByKey.get(effectiveMk) ?? defaultTeardownMs
            matrixGlobalTeardownByKey.set(effectiveMk, maxTeardownMs(prev, [f]))
          } else {
            const prev = matrixWorkerTeardownByKey.get(effectiveMk) ?? defaultTeardownMs
            matrixWorkerTeardownByKey.set(effectiveMk, maxTeardownMs(prev, [f]))
          }
        } else if (f.tier === "global") {
          globalFixtures.push(f)
        } else {
          workerFixtures.push(f)
        }
      }
      if (f.capacity._tag !== "Unbounded") {
        const semKey = getCapacityKey(f, test.overridesById)
        if (!semaphores.has(semKey)) {
          const permits = f.capacity._tag === "Exclusive" ? 1 : Math.max(1, f.capacity.permits)
          semaphores.set(semKey, Semaphore.makeUnsafe(permits))
        }
      }
    }

    for (const sf of test.fixtures) {
      walkFixtureForBudgets(sf.fixture, sf.matrixScopeKey, new Set())
    }

    for (const sb of test.suiteBindings) {
      const existing = suiteStores.get(sb.key)
      if (existing !== undefined) {
        existing.remaining += 1
      } else {
        const tdMs = maxTeardownMs(defaultTeardownMs, [sb.fixture])
        suiteStores.set(sb.key, {
          store: Stores.makeTierStore(tdMs, true),
          fixtureId: sb.fixture.id,
          remaining: 1
        })
      }
    }

    for (const cb of test.concurrencyBindings) {
      if (!semaphores.has(cb.key)) {
        semaphores.set(cb.key, Semaphore.makeUnsafe(Math.max(1, cb.limit)))
      }
    }
  }

  const globalStore = Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, globalFixtures), true)
  const workerStore = Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, workerFixtures), true)
  const matrixStores = new Map<string, {
    readonly globalStore: Stores.TierStore
    readonly workerStore: Stores.TierStore
    remaining: number
  }>()
  for (const [mk, count] of matrixCounts) {
    matrixStores.set(mk, {
      globalStore: Stores.makeTierStore(matrixGlobalTeardownByKey.get(mk) ?? defaultTeardownMs, true),
      workerStore: Stores.makeTierStore(matrixWorkerTeardownByKey.get(mk) ?? defaultTeardownMs, true),
      remaining: count
    })
  }

  const resultById = new Map<string, Reporter.TestResult>()
  const recordAndEmitResult = (result: Reporter.TestResult): Effect.Effect<Reporter.TestResult> =>
    Effect.uninterruptible(
      Effect.sync(() => {
        resultById.set(result.id, result)
      }).pipe(
        Effect.andThen(emit({ _tag: "TestFinished", result })),
        Effect.as(result)
      )
    )

  const wrapSemaphores =
    (keys: ReadonlyArray<string>) => <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      let wrapped = eff
      for (let i = keys.length - 1; i >= 0; i--) {
        const sem = semaphores.get(keys[i])
        if (sem !== undefined) {
          wrapped = sem.withPermits(1)(wrapped)
        }
      }
      return wrapped
    }

  const runSingleTest = Effect.fnUntraced(
    function*(
      planned: Planner.PlannedTest
    ): Effect.fn.Return<Reporter.TestResult, typeof BAIL_SIGNAL, Reporter.TestReporter> {
      if (bailed) return yield* Effect.fail(BAIL_SIGNAL)

      if (planned.config.skipReason !== undefined) {
        const skippedResult: Reporter.TestResult = {
          id: planned.id,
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
        return yield* recordAndEmitResult(skippedResult)
      }

      const clockConflict = Planner.detectClockConflict(planned.fixtures, planned.overridesById)
      if (clockConflict !== undefined) {
        const conflictResult: Reporter.TestResult = {
          id: planned.id,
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
        return yield* recordAndEmitResult(conflictResult)
      }

      const suiteByKey = new Map<string, Stores.TierStore>()
      for (const sb of planned.suiteBindings) {
        const entry = suiteStores.get(sb.key)
        if (entry !== undefined) {
          suiteByKey.set(sb.key, entry.store)
        }
      }

      const matrixGlobalByKey = new Map<string, Stores.TierStore>()
      const matrixWorkerByKey = new Map<string, Stores.TierStore>()
      for (const mk of planned.matrixBindings) {
        const entry = matrixStores.get(mk)
        if (entry !== undefined) {
          matrixGlobalByKey.set(mk, entry.globalStore)
          matrixWorkerByKey.set(mk, entry.workerStore)
        }
      }

      const allTestFixtures = Planner.collectAllFixtures(
        Planner.unwrapScopedFixtures(planned.fixtures),
        planned.overridesById
      )
      const baseTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.teardownTimeout))
      const testTeardownMs = maxTeardownMs(
        baseTeardownMs,
        allTestFixtures.filter((f) => f.tier === "test")
      )
      const attemptTeardownMs = maxTeardownMs(
        baseTeardownMs,
        allTestFixtures.filter((f) => f.tier === "attempt")
      )
      const testTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.timeout))

      const testStore = Stores.makeTierStore(testTeardownMs, true)
      let testStartMs: number | undefined = undefined

      // Canonical three-level lock order prevents deadlocks and head-of-line blocking:
      // Level 1: subtree concurrency bindings (held across retries & testStore teardown so
      //          sequential suites preserve strict test-by-test ordering and LIFO teardown).
      // Level 2: fixture ResourceCapacity permits (acquired per attempt before TestStarted & timeout).
      // Level 3: global concurrency semaphore (innermost leaf lock bounding active test attempts).
      const subtreeSemaphoreKeys = Array.from(
        new Set(planned.concurrencyBindings.map((cb) => cb.key))
      ).sort()
      const capacitySemaphoreKeys = Array.from(
        new Set(
          allTestFixtures
            .filter((f) => f.capacity._tag !== "Unbounded")
            .map((f) => getCapacityKey(f, planned.overridesById))
        )
      ).sort()

      const withSubtreePermits = wrapSemaphores(subtreeSemaphoreKeys)
      const withCapacityPermits = wrapSemaphores(capacitySemaphoreKeys)

      const buildEnv: Omit<Stores.FixtureBuildEnv, "onAppServer"> = {
        overridesById: planned.overridesById,
        platformContext: platformContext as Context.Context<unknown>,
        defaultBuildTimeoutMs,
        defaultTeardownMs,
        defaultTestTimeoutMs: testTimeoutMs,
        inlineIds,
        nextInlineId: () => ++inlineCounter,
        overrideIds,
        nextOverrideId: () => ++overrideCounter
      }

      const collectOuterScopes = (): ReadonlyArray<Scope.Scope> => {
        const scopes: Array<Scope.Scope> = [
          ...globalStore.trackedScopes,
          ...workerStore.trackedScopes,
          ...testStore.trackedScopes
        ]
        for (const mk of planned.matrixBindings) {
          const entry = matrixStores.get(mk)
          if (entry !== undefined) {
            for (const s of entry.globalStore.trackedScopes) scopes.push(s)
            for (const s of entry.workerStore.trackedScopes) scopes.push(s)
          }
        }
        for (const sb of planned.suiteBindings) {
          const entry = suiteStores.get(sb.key)
          if (entry !== undefined) {
            for (const s of entry.store.trackedScopes) scopes.push(s)
          }
        }
        return scopes
      }

      let attemptNumber = 0
      let finalStatus: Reporter.TestResult["status"] = "failed"
      let finalFailure: Reporter.TestFailure | undefined = undefined
      let finalSteps: Array<Reporter.StepNode> = []
      let finalArtifacts: Array<Reporter.ArtifactRef> = []
      let finalAnnotations: Readonly<Record<string, string>> | undefined = undefined
      let finalNotes: ReadonlyArray<Reporter.TestNote> | undefined = undefined
      let finalAriaSnapshot: string | undefined = undefined
      let finalAssertions = 0
      const priorFailures: Array<Reporter.FailedAttempt> = []

      const retrySchedule = planned.config.retrySchedule ??
        (planned.config.retries > 0 ? Schedule.recurs(planned.config.retries) : undefined)

      const retryStep = retrySchedule !== undefined
        ? yield* Schedule.toStepWithSleep(retrySchedule).pipe(
          Effect.provideContext(platformContext as Context.Context<unknown>),
          Effect.provideService(Clock.Clock, liveClock)
        )
        : undefined

      const attemptLoop: Effect.Effect<void, typeof BAIL_SIGNAL, Reporter.TestReporter> = Effect.gen(function*() {
        while (true) {
          if (bailed) {
            if (attemptNumber === 0) return yield* Effect.fail(BAIL_SIGNAL)
            break
          }
          const nextAttempt = attemptNumber + 1
          const attemptStore = Stores.makeTierStore(attemptTeardownMs, false)
          const permitResult = yield* Effect.result(
            withCapacityPermits(
              globalConcurrencySemaphore.withPermits(1)(
                Effect.gen(function*() {
                  if (bailed) return yield* Effect.fail(BAIL_SIGNAL)
                  attemptNumber = nextAttempt
                  const attemptStartMs = liveClock.currentTimeMillisUnsafe()
                  if (testStartMs === undefined) {
                    testStartMs = attemptStartMs
                  }
                  yield* emit({
                    _tag: "TestStarted",
                    id: planned.id,
                    path: planned.path,
                    attempt: attemptNumber
                  })

                  const attemptOutcome = yield* Attempt.executeAttempt({
                    planned,
                    attemptNumber,
                    stores: {
                      global: globalStore,
                      matrixGlobalByKey,
                      worker: workerStore,
                      matrixWorkerByKey,
                      suiteByKey,
                      test: testStore,
                      attempt: attemptStore
                    },
                    getOuterScopes: collectOuterScopes,
                    buildEnv,
                    artifactsRoot,
                    cliSeed: options.seed,
                    cliReplay: options.replay,
                    teardownMs: attemptTeardownMs,
                    onSecondaryTeardownFailure: (td) => {
                      teardownFailures.push(td)
                    }
                  })
                  return {
                    outcome: attemptOutcome,
                    attemptDurationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - attemptStartMs)
                  }
                })
              )
            )
          )

          if (permitResult._tag === "Failure") {
            if (attemptNumber === 0) return yield* Effect.fail(BAIL_SIGNAL)
            break
          }

          const { attemptDurationMs, outcome } = permitResult.success
          finalStatus = outcome.status
          finalFailure = outcome.failure
          finalSteps = outcome.steps
          finalArtifacts = outcome.artifacts
          finalAnnotations = outcome.annotations
          finalNotes = outcome.notes
          finalAriaSnapshot = outcome.ariaSnapshot
          finalAssertions = outcome.assertionCount

          if (
            finalStatus === "passed" || finalStatus === "blocked" || retryStep === undefined ||
            finalFailure === undefined
          ) {
            break
          }

          const stepExit = yield* Effect.exit(
            retryStep(finalFailure).pipe(
              Effect.provideContext(platformContext as Context.Context<unknown>),
              Effect.provideService(Clock.Clock, liveClock)
            )
          )
          if (Exit.isFailure(stepExit)) {
            if (Pull.isDoneCause(stepExit.cause)) {
              break
            }
            if (Cause.hasInterruptsOnly(stepExit.cause)) {
              return yield* Effect.failCause(stepExit.cause as Cause.Cause<never>)
            }
            priorFailures.push({
              attempt: attemptNumber,
              durationMs: attemptDurationMs,
              failure: finalFailure,
              steps: finalSteps,
              artifacts: finalArtifacts,
              ...(finalAnnotations !== undefined ? { annotations: finalAnnotations } : {}),
              ...(finalNotes !== undefined && finalNotes.length > 0 ? { notes: finalNotes } : {}),
              ...(finalAriaSnapshot !== undefined ? { ariaSnapshot: finalAriaSnapshot } : {})
            })
            finalFailure = Classify.classifyCause(stepExit.cause, "execution")
            break
          }

          priorFailures.push({
            attempt: attemptNumber,
            durationMs: attemptDurationMs,
            failure: finalFailure,
            steps: finalSteps,
            artifacts: finalArtifacts,
            ...(finalAnnotations !== undefined ? { annotations: finalAnnotations } : {}),
            ...(finalNotes !== undefined && finalNotes.length > 0 ? { notes: finalNotes } : {}),
            ...(finalAriaSnapshot !== undefined ? { ariaSnapshot: finalAriaSnapshot } : {})
          })
        }
      })

      let sharedDecremented = false
      const decrementSharedStores = Effect.fnUntraced(function*(sharedScopeExit: Exit.Exit<unknown, unknown>) {
        if (sharedDecremented) return
        sharedDecremented = true
        // Close shared suite and matrix-run stores in exact reverse lexical order (innermost first)
        for (let i = planned.sharedOrder.length - 1; i >= 0; i--) {
          const item = planned.sharedOrder[i]
          if (item._tag === "Suite") {
            const entry = suiteStores.get(item.key)
            if (entry !== undefined) {
              entry.remaining -= 1
              if (entry.remaining === 0) {
                suiteStores.delete(item.key)
                const suiteTd = yield* Stores.closeScopeWithLiveTimeout(
                  entry.store.scope,
                  sharedScopeExit,
                  entry.store.teardownBudgetMs,
                  item.fixtureId
                )
                if (suiteTd !== undefined) {
                  teardownFailures.push(suiteTd)
                }
              }
            }
          } else {
            const entry = matrixStores.get(item.key)
            if (entry !== undefined) {
              entry.remaining -= 1
              if (entry.remaining === 0) {
                matrixStores.delete(item.key)
                // Close worker-tier matrix resources before global-tier matrix resources (strict LIFO)
                const matrixWorkerTd = yield* Stores.closeScopeWithLiveTimeout(
                  entry.workerStore.scope,
                  sharedScopeExit,
                  entry.workerStore.teardownBudgetMs,
                  `${item.key}:worker`
                )
                if (matrixWorkerTd !== undefined) {
                  teardownFailures.push(matrixWorkerTd)
                }
                const matrixGlobalTd = yield* Stores.closeScopeWithLiveTimeout(
                  entry.globalStore.scope,
                  sharedScopeExit,
                  entry.globalStore.teardownBudgetMs,
                  `${item.key}:global`
                )
                if (matrixGlobalTd !== undefined) {
                  teardownFailures.push(matrixGlobalTd)
                }
              }
            }
          }
        }
      })

      yield* withSubtreePermits(
        attemptLoop.pipe(
          Effect.onExit((exit) =>
            Effect.gen(function*() {
              const testScopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit)
                ? exit
                : finalFailure !== undefined
                ? Exit.fail(finalFailure)
                : Exit.void
              const testTdFailure = yield* Stores.closeScopeWithLiveTimeout(
                testStore.scope,
                testScopeExit,
                testStore.teardownBudgetMs
              )
              if (testTdFailure !== undefined) {
                if (Exit.isSuccess(exit) && finalFailure === undefined) {
                  finalStatus = "failed"
                  finalFailure = testTdFailure
                } else {
                  teardownFailures.push(testTdFailure)
                }
              }

              const sharedScopeExit: Exit.Exit<unknown, unknown> =
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? exit : Exit.void
              yield* decrementSharedStores(sharedScopeExit)
            })
          )
        )
      ).pipe(
        Effect.onExit((exit) =>
          decrementSharedStores(
            Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? exit : Exit.void
          )
        )
      )

      const isFlaky = (finalStatus as Reporter.TestResult["status"]) === "passed" && attemptNumber > 1
      const emittedAnnotations = finalAnnotations as Readonly<Record<string, string>> | undefined
      const emittedNotes = finalNotes as ReadonlyArray<Reporter.TestNote> | undefined
      const emittedAriaSnapshot = finalAriaSnapshot as string | undefined
      const result: Reporter.TestResult = {
        id: planned.id,
        path: [...planned.path],
        name: planned.name,
        tags: [...planned.config.tags],
        site: planned.site,
        status: finalStatus,
        attempts: attemptNumber,
        ...(isFlaky ? { flaky: true } : {}),
        durationMs: testStartMs !== undefined ? Math.max(0, liveClock.currentTimeMillisUnsafe() - testStartMs) : 0,
        assertionCount: finalAssertions,
        ...(finalAssertions === 0 && planned.config.allowZeroAssertionsReason !== undefined
          ? { zeroAssertionsReason: planned.config.allowZeroAssertionsReason }
          : {}),
        ...(finalFailure !== undefined ? { failure: finalFailure } : {}),
        ...(priorFailures.length > 0 ? { priorFailures } : {}),
        steps: finalSteps,
        artifacts: finalArtifacts,
        ...(emittedAnnotations !== undefined ? { annotations: emittedAnnotations } : {}),
        ...(emittedNotes !== undefined && emittedNotes.length > 0 ? { notes: emittedNotes } : {}),
        ...(emittedAriaSnapshot !== undefined ? { ariaSnapshot: emittedAriaSnapshot } : {})
      }

      return yield* recordAndEmitResult(result)
    }
  )

  const executionUnitPriority = (unit: Planner.ExecutionUnit): number => {
    switch (unit._tag) {
      case "Test":
        return unit.test.config.priority
      case "Sequential":
      case "Parallel": {
        let max = Number.NEGATIVE_INFINITY
        for (const item of unit.items) {
          const p = executionUnitPriority(item)
          if (p > max) max = p
        }
        return Number.isFinite(max) ? max : 0
      }
    }
  }

  const executeUnit = (unit: Planner.ExecutionUnit): Effect.Effect<void, typeof BAIL_SIGNAL, Reporter.TestReporter> => {
    switch (unit._tag) {
      case "Test":
        return Effect.gen(function*() {
          if (bailed) return yield* Effect.fail(BAIL_SIGNAL)
          const result = yield* runSingleTest(unit.test)
          if (options.bail === true && (result.status === "failed" || result.status === "blocked")) {
            bailed = true
            return yield* Effect.fail(BAIL_SIGNAL)
          }
        })
      case "Sequential":
        return Effect.forEach(unit.items, executeUnit, { concurrency: 1, discard: true })
      case "Parallel": {
        // Group sibling items sharing any `limit === 1` (Spec.sequential) concurrency binding
        // so priority sorting never reorders tests inside a sequential group.
        const itemCount = unit.items.length
        const parent = Array.from({ length: itemCount }, (_, i) => i)
        const find = (x: number): number => {
          let cur = x
          while (parent[cur] !== cur) cur = parent[cur]!
          let p = x
          while (p !== cur) {
            const next = parent[p]!
            parent[p] = cur
            p = next
          }
          return cur
        }
        const firstBySeqKey = new Map<string, number>()
        const collectSeqKeys = (u: Planner.ExecutionUnit, out: Set<string>): void => {
          if (u._tag === "Test") {
            for (const cb of u.test.concurrencyBindings) {
              if (cb.limit === 1) out.add(cb.key)
            }
          } else {
            for (const child of u.items) collectSeqKeys(child, out)
          }
        }
        for (let i = 0; i < itemCount; i++) {
          const keys = new Set<string>()
          collectSeqKeys(unit.items[i]!, keys)
          for (const key of keys) {
            const prev = firstBySeqKey.get(key)
            if (prev === undefined) {
              firstBySeqKey.set(key, i)
            } else {
              const ra = find(prev)
              const rb = find(i)
              if (ra !== rb) parent[rb] = ra
            }
          }
        }
        const buckets = new Map<number, { readonly items: Array<Planner.ExecutionUnit>; priority: number }>()
        for (let i = 0; i < itemCount; i++) {
          const root = find(i)
          const item = unit.items[i]!
          const p = executionUnitPriority(item)
          let bucket = buckets.get(root)
          if (bucket === undefined) {
            bucket = { items: [], priority: p }
            buckets.set(root, bucket)
          } else if (p > bucket.priority) {
            bucket.priority = p
          }
          bucket.items.push(item)
        }
        const orderedBuckets = Array.from(buckets.values()).sort((a, b) => b.priority - a.priority)
        const sorted: Array<Planner.ExecutionUnit> = []
        for (const b of orderedBuckets) {
          for (const item of b.items) sorted.push(item)
        }
        return Effect.forEach(sorted, executeUnit, { concurrency: "unbounded", discard: true })
      }
    }
  }

  const runBody = Effect.gen(function*() {
    yield* executeUnit(plannedRun.execution).pipe(
      Effect.catch(() => Effect.void)
    )

    for (const t of tests) {
      const r = resultById.get(t.id)
      if (r !== undefined) allResults.push(r)
    }
  })

  yield* runBody.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function*() {
        const scopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit) ? exit : Exit.void
        for (let i = sharedRegistryOrder.length - 1; i >= 0; i--) {
          const item = sharedRegistryOrder[i]
          if (item._tag === "Suite") {
            const entry = suiteStores.get(item.key)
            if (entry !== undefined) {
              suiteStores.delete(item.key)
              const td = yield* Stores.closeScopeWithLiveTimeout(
                entry.store.scope,
                scopeExit,
                entry.store.teardownBudgetMs,
                entry.fixtureId
              )
              if (td !== undefined) teardownFailures.push(td)
            }
          } else {
            const entry = matrixStores.get(item.key)
            if (entry !== undefined) {
              matrixStores.delete(item.key)
              const workerTd = yield* Stores.closeScopeWithLiveTimeout(
                entry.workerStore.scope,
                scopeExit,
                entry.workerStore.teardownBudgetMs,
                `${item.key}:worker`
              )
              if (workerTd !== undefined) teardownFailures.push(workerTd)
              const globalTd = yield* Stores.closeScopeWithLiveTimeout(
                entry.globalStore.scope,
                scopeExit,
                entry.globalStore.teardownBudgetMs,
                `${item.key}:global`
              )
              if (globalTd !== undefined) teardownFailures.push(globalTd)
            }
          }
        }

        const workerTd = yield* Stores.closeScopeWithLiveTimeout(
          workerStore.scope,
          scopeExit,
          workerStore.teardownBudgetMs,
          "worker"
        )
        if (workerTd !== undefined) teardownFailures.push(workerTd)

        const globalTd = yield* Stores.closeScopeWithLiveTimeout(
          globalStore.scope,
          scopeExit,
          globalStore.teardownBudgetMs,
          "global"
        )
        if (globalTd !== undefined) teardownFailures.push(globalTd)
      })
    ),
    Effect.provideService(Runtime.RunnerLiveClock, liveClock)
  )

  let passed = 0
  let flaky = 0
  let failed = 0
  let skipped = 0
  let blocked = 0
  for (const r of allResults) {
    if (r.status === "passed") {
      passed += 1
      if (r.flaky === true) flaky += 1
    } else if (r.status === "failed") failed += 1
    else if (r.status === "skipped") skipped += 1
    else blocked += 1
  }

  const report: Reporter.RunReport = {
    passed,
    flaky,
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
