import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Pull from "effect/Pull"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as Reporter from "../Reporter.ts"
import type * as Ast from "./ast.ts"
import * as Attempt from "./attempt.ts"
import * as Classify from "./classify.ts"
import * as Planner from "./planner.ts"
import * as Stores from "./stores.ts"

const maxTeardownMs = (
  defaultMs: number,
  harnesses: ReadonlyArray<Ast.HarnessInternal>
): number => {
  let max = defaultMs
  for (const h of harnesses) {
    if (h.teardownTimeout !== undefined) {
      const ms = Duration.toMillis(Duration.fromInputUnsafe(h.teardownTimeout))
      if (ms > max) max = ms
    }
  }
  return max
}

/** @internal */
export const executePlan = Effect.fnUntraced(function*<RPlatform = never>(
  plan: Planner.RunPlanInternal,
  options: Planner.RunOptionsInternal,
  emit: (event: Reporter.RunnerEvent) => Effect.Effect<void>
): Effect.fn.Return<Reporter.RunReport, never, RPlatform> {
  const platformContext = yield* Effect.context<RPlatform>()
  const liveClock = yield* Clock.Clock
  const fsOption = Context.getOption(platformContext, FileSystem.FileSystem)
  const runStartMs = liveClock.currentTimeMillisUnsafe()

  const activeProfiles = options.profile !== undefined
    ? plan.profiles.filter((p) => p.name === options.profile)
    : plan.profiles

  const baseConfig: Planner.EffectiveConfig = {
    timeout: plan.defaultTimeout,
    teardownTimeout: plan.defaultTeardownTimeout,
    retries: 0,
    tags: [],
    only: false,
    skipForTags: [],
    sequential: false,
    artifacts: plan.defaultArtifactPolicy,
    allowZeroAssertions: false,
    detectLeakedFibers: true
  }

  const preRunFailures: Array<Reporter.TestFailure> = []
  const teardownFailures: Array<Reporter.TestFailure> = []

  if (options.preRunErrors !== undefined && options.preRunErrors.length > 0) {
    for (const msg of options.preRunErrors) {
      preRunFailures.push({
        _tag: "PreRunViolation",
        phase: "pre-run",
        message: msg
      })
    }
  }

  if (options.profile !== undefined && activeProfiles.length === 0) {
    preRunFailures.push({
      _tag: "PreRunViolation",
      phase: "pre-run",
      message: `Unknown profile "${options.profile}". Available profiles: ${
        plan.profiles.map((p) => p.name).join(", ")
      }`
    })
  }

  const allPlannedByProfile: Array<{
    readonly profile: Planner.ProfileConfigInternal
    readonly overridesById: ReadonlyMap<string, Ast.HarnessInternal>
    readonly tests: ReadonlyArray<Planner.PlannedTest>
  }> = []

  for (const profile of activeProfiles) {
    const overridesById = new Map<string, Ast.HarnessInternal>()
    for (const ov of profile.overrides) {
      overridesById.set(ov.targetId, ov.replacement)
    }
    const flattened = Planner.flattenSpecs(profile, plan.specs, baseConfig, overridesById)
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

  const matchedByProfile = allPlannedByProfile.map(({ overridesById, profile, tests }) => ({
    profile,
    overridesById,
    tests: tests.filter((t) =>
      Planner.matchesFilter(t, options.filter) &&
      Planner.matchesTag(t, options.tag)
    )
  }))

  const hasActiveOnly = matchedByProfile.some(({ tests }) =>
    tests.some((t) => t.config.only && t.config.skipReason === undefined)
  )

  const filteredByProfile = hasActiveOnly
    ? matchedByProfile.map(({ overridesById, profile, tests }) => ({
      profile,
      overridesById,
      tests: tests.filter((t) => t.config.only)
    }))
    : matchedByProfile

  const totalTests = filteredByProfile.reduce((sum, entry) => sum + entry.tests.length, 0)
  const profileNames = filteredByProfile.map((entry) => entry.profile.name)

  yield* emit({ _tag: "RunStarted", totalTests, profiles: profileNames })

  if (preRunFailures.length > 0) {
    const report: Reporter.RunReport = {
      passed: 0,
      flaky: 0,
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
  const defaultTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultTeardownTimeout))

  for (const { overridesById, profile, tests } of filteredByProfile) {
    const allRunHarnesses = tests.flatMap((t) =>
      Planner.collectAllHarnesses(Planner.unwrapScopedHarnesses(t.harnesses), overridesById).filter((h) =>
        h.tier === "run"
      )
    )
    const runStore = Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, allRunHarnesses), true)
    const suiteStores = new Map<string, { readonly store: Stores.TierStore; remaining: number }>()
    const semaphores = new Map<string, Semaphore.Semaphore>()
    const inlineIds = new WeakMap<Ast.HarnessInternal, number>()
    let inlineCounter = 0

    for (const test of tests) {
      if (test.config.skipReason !== undefined) continue
      if (Planner.detectClockConflict(test.harnesses, overridesById) !== undefined) continue

      for (const sb of test.suiteBindings) {
        const existing = suiteStores.get(sb.key)
        if (existing !== undefined) {
          existing.remaining += 1
        } else {
          const tdMs = maxTeardownMs(defaultTeardownMs, [sb.harness])
          suiteStores.set(sb.key, {
            store: Stores.makeTierStore(tdMs, true),
            remaining: 1
          })
        }
      }

      for (const h of Planner.collectAllHarnesses(Planner.unwrapScopedHarnesses(test.harnesses), overridesById)) {
        if (h.capacity._tag !== "Unbounded") {
          const semKey = `cap:${h.id}`
          if (!semaphores.has(semKey)) {
            const permits = h.capacity._tag === "Exclusive" ? 1 : Math.max(1, h.capacity.permits)
            semaphores.set(semKey, Semaphore.makeUnsafe(permits))
          }
        }
      }

      for (const cb of test.concurrencyBindings) {
        if (!semaphores.has(cb.key)) {
          semaphores.set(cb.key, Semaphore.makeUnsafe(Math.max(1, cb.limit)))
        }
      }
    }

    const runSingleTest = Effect.fnUntraced(
      function*(planned: Planner.PlannedTest): Effect.fn.Return<Reporter.TestResult> {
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

        const clockConflict = Planner.detectClockConflict(planned.harnesses, overridesById)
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

        const suiteByHarness = new Map<Ast.HarnessInternal, Stores.TierStore>()
        const suiteById = new Map<string, Stores.TierStore>()
        for (const sb of planned.suiteBindings) {
          const entry = suiteStores.get(sb.key)
          if (entry !== undefined) {
            suiteByHarness.set(sb.harness, entry.store)
            suiteById.set(sb.harness.id, entry.store)
          }
        }

        const allTestHarnesses = Planner.collectAllHarnesses(
          Planner.unwrapScopedHarnesses(planned.harnesses),
          overridesById
        )
        const baseTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.teardownTimeout))
        const testTeardownMs = maxTeardownMs(
          baseTeardownMs,
          allTestHarnesses.filter((h) => h.tier === "test")
        )
        const attemptTeardownMs = maxTeardownMs(
          baseTeardownMs,
          allTestHarnesses.filter((h) => h.tier === "attempt")
        )

        const testStore = Stores.makeTierStore(testTeardownMs, true)
        const testStartMs = liveClock.currentTimeMillisUnsafe()

        const requiredSemaphoreKeys = Array.from(
          new Set([
            ...allTestHarnesses
              .filter((h) => h.capacity._tag !== "Unbounded")
              .map((h) => `cap:${h.id}`),
            ...planned.concurrencyBindings.map((cb) => cb.key)
          ])
        ).sort()

        const withPermits = <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
          let wrapped = eff
          for (let i = requiredSemaphoreKeys.length - 1; i >= 0; i--) {
            const sem = semaphores.get(requiredSemaphoreKeys[i])
            if (sem !== undefined) {
              wrapped = sem.withPermits(1)(wrapped)
            }
          }
          return wrapped
        }

        const buildEnv: Omit<Stores.HarnessBuildEnv, "onAppServer"> = {
          profileName: profile.name,
          overridesById,
          platformContext: platformContext as Context.Context<unknown>,
          liveClock,
          defaultTeardownMs,
          inlineIds,
          nextInlineId: () => ++inlineCounter,
          emit
        }

        const collectOuterScopes = (): ReadonlyArray<Scope.Scope> => {
          const scopes: Array<Scope.Scope> = [...runStore.trackedScopes, ...testStore.trackedScopes]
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

        const attemptLoop = Effect.gen(function*() {
          while (true) {
            attemptNumber += 1
            const attemptStartMs = liveClock.currentTimeMillisUnsafe()
            yield* emit({
              _tag: "TestStarted",
              id: planned.id,
              profile: planned.profile,
              path: planned.path,
              attempt: attemptNumber
            })

            const attemptStore = Stores.makeTierStore(attemptTeardownMs, false)
            const outcome = yield* withPermits(
              Attempt.executeAttempt({
                planned,
                attemptNumber,
                stores: {
                  run: runStore,
                  suiteByHarness,
                  suiteById,
                  test: testStore,
                  attempt: attemptStore
                },
                getOuterScopes: collectOuterScopes,
                buildEnv,
                fsOption,
                artifactsRoot,
                cliSeed: options.seed,
                teardownMs: attemptTeardownMs
              })
            )

            const attemptDurationMs = Math.max(0, liveClock.currentTimeMillisUnsafe() - attemptStartMs)
            finalStatus = outcome.status
            finalFailure = outcome.failure
            finalSteps = outcome.steps
            finalArtifacts = outcome.artifacts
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
                artifacts: finalArtifacts
              })
              finalFailure = Classify.classifyCause(stepExit.cause, "execution")
              break
            }

            priorFailures.push({
              attempt: attemptNumber,
              durationMs: attemptDurationMs,
              failure: finalFailure,
              steps: finalSteps,
              artifacts: finalArtifacts
            })
          }
        })

        yield* attemptLoop.pipe(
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
                liveClock,
                testStore.teardownBudgetMs
              )
              if (testTdFailure !== undefined && finalFailure === undefined) {
                finalStatus = "failed"
                finalFailure = testTdFailure
              }

              const suiteScopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit) ? exit : Exit.void
              for (let i = planned.suiteBindings.length - 1; i >= 0; i--) {
                const sb = planned.suiteBindings[i]
                const entry = suiteStores.get(sb.key)
                if (entry !== undefined) {
                  entry.remaining -= 1
                  if (entry.remaining === 0) {
                    suiteStores.delete(sb.key)
                    const suiteTd = yield* Stores.closeScopeWithLiveTimeout(
                      entry.store.scope,
                      suiteScopeExit,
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
            })
          )
        )

        const isFlaky = (finalStatus as Reporter.TestResult["status"]) === "passed" && attemptNumber > 1
        const result: Reporter.TestResult = {
          id: planned.id,
          profile: planned.profile,
          path: [...planned.path],
          name: planned.name,
          tags: [...planned.config.tags],
          site: planned.site,
          status: finalStatus,
          attempts: attemptNumber,
          ...(isFlaky ? { flaky: true } : {}),
          durationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - testStartMs),
          assertionCount: finalAssertions,
          ...(finalAssertions === 0 && planned.config.allowZeroAssertionsReason !== undefined
            ? { zeroAssertionsReason: planned.config.allowZeroAssertionsReason }
            : {}),
          ...(finalFailure !== undefined ? { failure: finalFailure } : {}),
          ...(priorFailures.length > 0 ? { priorFailures } : {}),
          steps: finalSteps,
          artifacts: finalArtifacts
        }

        yield* emit({ _tag: "TestFinished", result })
        return result
      }
    )

    const effectiveConcurrency = options.concurrency ?? profile.concurrency ?? plan.defaultConcurrency

    const runProfileBody = Effect.gen(function*() {
      const sequentialTests = tests.filter((t) => t.config.sequential)
      const parallelTests = tests.filter((t) => !t.config.sequential)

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

      const resultById = new Map<string, Reporter.TestResult>()
      for (const r of parallelResults) resultById.set(r.id, r)
      for (const r of sequentialResults) resultById.set(r.id, r)
      for (const t of tests) {
        const r = resultById.get(t.id)
        if (r !== undefined) allResults.push(r)
      }
    })

    yield* runProfileBody.pipe(
      Effect.onExit((exit) =>
        Effect.gen(function*() {
          const scopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit) ? exit : Exit.void
          const remainingSuites = Array.from(suiteStores.entries()).reverse()
          suiteStores.clear()
          for (const [, entry] of remainingSuites) {
            const td = yield* Stores.closeScopeWithLiveTimeout(
              entry.store.scope,
              scopeExit,
              liveClock,
              entry.store.teardownBudgetMs
            )
            if (td !== undefined) teardownFailures.push(td)
          }

          const runTd = yield* Stores.closeScopeWithLiveTimeout(
            runStore.scope,
            scopeExit,
            liveClock,
            runStore.teardownBudgetMs,
            `${profile.name}:run`
          )
          if (runTd !== undefined) teardownFailures.push(runTd)
        })
      )
    )
  }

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
