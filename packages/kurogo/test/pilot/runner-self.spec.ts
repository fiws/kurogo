import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Cause, Console, Context, Deferred, Effect, Exit, Fiber, Layer, Ref, Schedule, Schema, Stream } from "effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"
import { Assert, Harness, Reporter, Runner, ServerHarness, Spec } from "kurogo/testing"
import * as NodeHttp from "node:http"

class DomainFailure extends Schema.TaggedError<DomainFailure>()("DomainFailure", {
  code: Schema.Int
}) {}

class Counter extends Context.Service<Counter, {
  readonly inc: Effect.Effect<number>
  readonly get: Effect.Effect<number>
}>()("pilot/Counter") {}

class SharedTag extends Context.Service<SharedTag, {
  readonly buildId: number
}>()("pilot/SharedTag") {}

class DependentTag extends Context.Service<DependentTag, {
  readonly fromShared: number
}>()("pilot/DependentTag") {}

class Engine extends Context.Service<Engine, { readonly name: string }>()("pilot/Engine") {}

const makeCounterLayer = () =>
  Layer.effect(
    Counter,
    Effect.map(Ref.make(0), (ref) =>
      Counter.of({
        inc: Ref.updateAndGet(ref, (n) => n + 1),
        get: Ref.get(ref)
      }))
  )

const runSubPlan = (
  specs: ReadonlyArray<Spec.Spec<never, Harness.ClockMode>>,
  options?: Runner.RunOptions
): Effect.Effect<Reporter.RunReport> =>
  Runner.run(Runner.plan({ specs }), options).pipe(
    Effect.provide(Reporter.silent)
  )

export const runnerSelfSpec = Spec.suite("kurogo/testing runner kernel", [
  Spec.suite("four-tier Harness lifecycles, MemoMap sharing & retry isolation", [
    Spec.test("shares run/suite harnesses, preserves test across retries, rebuilds attempt on retry, and tears down LIFO", () =>
      Effect.gen(function*() {
        let runBuilds = 0
        let suiteBuilds = 0
        let testBuilds = 0
        let attemptBuilds = 0
        const closeOrder: Array<string> = []

        const runHarness = Harness.run(
          "test/lifecycle/run",
          Layer.effect(
            SharedTag,
            Effect.acquireRelease(
              Effect.sync(() => ({ buildId: ++runBuilds })),
              (val) =>
                Effect.sync(() => {
                  closeOrder.push(`run:${val.buildId}`)
                })
            )
          )
        )

        let flakyRuns = 0
        const inner = Spec.given(
          "suite-a",
          {
            tier: "suite",
            acquire: Effect.acquireRelease(
              Effect.sync(() => ++suiteBuilds),
              (n) =>
                Effect.sync(() => {
                  closeOrder.push(`suite:${n}`)
                })
            )
          },
          (SuiteToken) => [
            Spec.given(
              "per-test",
              {
                tier: "test",
                acquire: Effect.acquireRelease(
                  Effect.sync(() => ++testBuilds),
                  (n) =>
                    Effect.sync(() => {
                      closeOrder.push(`test:${n}`)
                    })
                )
              },
              (TestToken) => [
                Spec.given(
                  "per-attempt",
                  Effect.acquireRelease(
                    Effect.sync(() => ++attemptBuilds),
                    (n) =>
                      Effect.sync(() => {
                        closeOrder.push(`attempt:${n}`)
                      })
                  ),
                  (AttemptToken) => [
                    Spec.test("retries via Schedule with fresh attempt harness and preserved test harness", () =>
                      Effect.gen(function*() {
                        const shared = yield* SharedTag
                        const s = yield* SuiteToken
                        const t = yield* TestToken
                        const a = yield* AttemptToken
                        flakyRuns += 1
                        yield* Assert.strictEqual(shared.buildId, 1)
                        yield* Assert.strictEqual(s, 1)
                        yield* Assert.strictEqual(t, 1)
                        if (flakyRuns === 1) {
                          yield* Assert.strictEqual(a, 1)
                          return yield* Assert.fail("transient failure on attempt 1")
                        }
                        yield* Assert.strictEqual(a, 2)
                      })).pipe(Spec.retry(Schedule.spaced("10 millis").pipe(Schedule.upTo({ times: 1 })))),

                    Spec.test("shares run & suite harnesses with sibling test", () =>
                      Effect.gen(function*() {
                        const shared = yield* SharedTag
                        const s = yield* SuiteToken
                        yield* Assert.strictEqual(shared.buildId, 1)
                        yield* Assert.strictEqual(s, 1)
                      }))
                  ]
                )
              ]
            )
          ]
        ).pipe(Spec.provide(runHarness), Spec.sequential)

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 2)
        yield* Assert.strictEqual(report.failed, 0)
        yield* Assert.strictEqual(report.results[0]?.attempts, 2)
        yield* Assert.strictEqual(runBuilds, 1)
        yield* Assert.strictEqual(suiteBuilds, 1)
        yield* Assert.strictEqual(testBuilds, 2)
        yield* Assert.strictEqual(attemptBuilds, 3)
        yield* Assert.equal(closeOrder, [
          "attempt:1",
          "attempt:2",
          "test:1",
          "attempt:3",
          "test:2",
          "suite:1",
          "run:1"
        ])
      })),

    Spec.test("supports Harness.provideMerge across run -> suite tiers and dependent suite-tier Spec.given", () =>
      Effect.gen(function*() {
        const runShared = Harness.run("test/merge/run", Layer.succeed(SharedTag, { buildId: 77 }))
        const suiteDependent = Harness.suite(
          "test/merge/suite",
          Layer.effect(
            DependentTag,
            Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId * 2 }))
          )
        )
        const merged = suiteDependent.pipe(Harness.provideMerge(runShared))

        const inner = Spec.test("reads both upstream and downstream from provideMerge", () =>
          Effect.gen(function*() {
            const s = yield* SharedTag
            const d = yield* DependentTag
            yield* Assert.strictEqual(s.buildId, 77)
            yield* Assert.strictEqual(d.fromShared, 154)
          })).pipe(Spec.provide(merged))

        const nested = Spec.given("outer-run", runShared, [
          Spec.given(
            "inner-suite",
            { tier: "suite", acquire: Effect.map(SharedTag, (s) => s.buildId + 1) },
            (DerivedSuite) => [
              Spec.test("dependent suite-tier fixture receives outer run service", () =>
                Effect.gen(function*() {
                  yield* Assert.strictEqual(yield* DerivedSuite, 78)
                }))
            ]
          )
        ])

        const report = yield* runSubPlan([inner, nested])
        yield* Assert.strictEqual(report.passed, 2)
        yield* Assert.strictEqual(report.failed, 0)
      })),

    Spec.test("supports recursive lexical Spec.given branching, side-effect setup, and harness tuples", () =>
      Effect.gen(function*() {
        let suiteEffectRuns = 0
        let attemptEffectRuns = 0

        const tree = Spec.given("base 10", Effect.succeed(10), (BaseValue) => [
          Spec.given("doubled branch", Effect.map(BaseValue, (n) => n * 2), (Doubled) => [
            Spec.test("yields 20", () =>
              Effect.gen(function*() {
                yield* Assert.strictEqual(yield* BaseValue, 10)
                yield* Assert.strictEqual(yield* Doubled, 20)
              }))
          ]),
          Spec.given("tripled branch", Effect.map(BaseValue, (n) => n * 3), (Tripled) => [
            Spec.test("yields 30", () =>
              Effect.gen(function*() {
                yield* Assert.strictEqual(yield* BaseValue, 10)
                yield* Assert.strictEqual(yield* Tripled, 30)
              }))
          ])
        ])

        const sideEffectTree = Spec.given(
          "suite side-effect",
          {
            tier: "suite",
            acquire: Effect.sync(() => {
              suiteEffectRuns += 1
            })
          },
          [
            Spec.given(
              "attempt side-effect",
              Effect.sync(() => {
                attemptEffectRuns += 1
              }),
              [
                Spec.test("t1", () => Assert.strictEqual(suiteEffectRuns, 1)),
                Spec.test("t2", () => Assert.strictEqual(suiteEffectRuns, 1))
              ]
            )
          ]
        ).pipe(Spec.sequential)

        const runShared = Harness.run("test/tuple/run", Layer.succeed(SharedTag, { buildId: 12 }))
        const suiteDep = Harness.suite(
          "test/tuple/suite",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => ({ fromShared: s.buildId * 3 })))
        )
        const tupleTree = Spec.given("combined", [runShared, suiteDep], [
          Spec.test("wires outer-to-inner under one suite path segment", () =>
            Effect.gen(function*() {
              const s = yield* SharedTag
              const d = yield* DependentTag
              yield* Assert.strictEqual(s.buildId, 12)
              yield* Assert.strictEqual(d.fromShared, 36)
            }))
        ])

        const report = yield* runSubPlan([tree, sideEffectTree, tupleTree])
        yield* Assert.strictEqual(report.passed, 5)
        yield* Assert.strictEqual(suiteEffectRuns, 1)
        yield* Assert.strictEqual(attemptEffectRuns, 2)
        const tupleResult = report.results.find((r) => r.name === "wires outer-to-inner under one suite path segment")
        yield* Assert.equal(tupleResult?.path, ["combined", "wires outer-to-inner under one suite path segment"])
      })),

    Spec.test("preserves typed HarnessBuildFailure, enforces buildTimeout, and marks dependents BlockedByHarness", () =>
      Effect.gen(function*() {
        let buildAttempts = 0
        const brokenRun = Harness.run(
          "test/broken-run",
          Layer.effect(
            SharedTag,
            Effect.suspend(() => {
              buildAttempts += 1
              return Effect.fail(new DomainFailure({ code: 503 }))
            })
          )
        )

        const slowBuild = Harness.run(
          "test/slow-build",
          Layer.effect(
            DependentTag,
            Effect.sleep("5 seconds").pipe(Effect.as({ fromShared: 1 }))
          ),
          { buildTimeout: "60 millis" }
        )

        const brokenSpec = Spec.suite("depends on broken run", [
          Spec.test("t1", () => Effect.flatMap(SharedTag, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)),
          Spec.test("t2", () => Effect.flatMap(SharedTag, (s) => Assert.isDefined(s)).pipe(Effect.asVoid))
        ]).pipe(Spec.provide(brokenRun), Spec.sequential)

        const slowSpec = Spec.test("slow harness", () =>
          Effect.flatMap(DependentTag, (d) => Assert.isDefined(d)).pipe(Effect.asVoid)).pipe(Spec.provide(slowBuild))

        const report = yield* runSubPlan([brokenSpec, slowSpec])
        yield* Assert.strictEqual(buildAttempts, 1)
        yield* Assert.strictEqual(report.blocked, 3)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "HarnessBuildFailure")
        yield* Assert.strictEqual(report.results[1]?.failure?._tag, "BlockedByHarness")
        yield* Assert.strictEqual(report.results[2]?.failure?._tag, "HarnessBuildFailure")
        yield* Assert.includes(report.results[2]?.failure?.message ?? "", "timed out")
      })),

    Spec.test("enforces ResourceCapacity permits and subtree Spec.concurrency without burning test body timeouts", () =>
      Effect.gen(function*() {
        let activePool = 0
        let maxPool = 0

        // 4 tests x 60ms with 1 permit = 240ms total wall time > 120ms body timeout!
        // Only passes if timeout starts AFTER permit acquisition.
        const bounded = Harness.run(
          "test/bounded-pool",
          Layer.succeed(SharedTag, { buildId: 1 }),
          { capacity: { _tag: "Slots", permits: 1 } }
        )

        const poolSpec = Spec.suite(
          "bounded",
          [1, 2, 3, 4].map((i) =>
            Spec.test(`work-${i}`, () =>
              Effect.gen(function*() {
                yield* SharedTag
                activePool += 1
                if (activePool > maxPool) maxPool = activePool
                yield* Effect.sleep("60 millis")
                activePool -= 1
                yield* Assert.lte(maxPool, 1)
              })).pipe(Spec.timeout("120 millis"))
          )
        ).pipe(Spec.provide(bounded))

        let activeSubtree = 0
        let maxSubtree = 0
        const subtreeSpec = Spec.suite(
          "subtree-cap",
          [1, 2, 3, 4].map((i) =>
            Spec.test(`sub-${i}`, () =>
              Effect.gen(function*() {
                activeSubtree += 1
                if (activeSubtree > maxSubtree) maxSubtree = activeSubtree
                yield* Effect.sleep("40 millis")
                activeSubtree -= 1
                yield* Assert.lte(maxSubtree, 2)
              }))
          )
        ).pipe(Spec.concurrency(2))

        const report = yield* runSubPlan([poolSpec, subtreeSpec], { concurrency: 8 })
        yield* Assert.strictEqual(report.passed, 8)
        yield* Assert.strictEqual(maxPool, 1)
        yield* Assert.strictEqual(maxSubtree, 2)
      })),

    Spec.test("closes run-tier scopes cleanly with interrupt Exit when Runner.stream is interrupted early", () =>
      Effect.gen(function*() {
        let runBuilt = false
        let closeExitInterrupted = false
        const closedDeferred = yield* Deferred.make<void>()

        const runHarness = Harness.run(
          "test/stream-cancel-run",
          Layer.effect(
            SharedTag,
            Effect.acquireRelease(
              Effect.sync(() => {
                runBuilt = true
                return { buildId: 1 }
              }),
              (_val, exit) =>
                Effect.sync(() => {
                  closeExitInterrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                }).pipe(Effect.andThen(Deferred.succeed(closedDeferred, undefined)))
            )
          )
        )

        const plan = Runner.plan({
          specs: [
            Spec.suite("cancel", [
              Spec.test("t1", () => Effect.flatMap(SharedTag, (s) => Assert.strictEqual(s.buildId, 1))),
              Spec.test("t2", () => Effect.sleep("5 seconds").pipe(Effect.andThen(Assert.isTrue(true))))
            ]).pipe(Spec.provide(runHarness), Spec.sequential)
          ]
        })

        // Consume until t1 finishes (guaranteeing runHarness was built), then cancel during t2
        yield* Runner.stream(plan).pipe(
          Stream.takeUntil((ev) => ev._tag === "TestFinished"),
          Stream.runDrain
        )
        yield* Deferred.await(closedDeferred).pipe(Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Assert.fail("runHarness finalizer did not run on stream cancellation")
        }))
        yield* Assert.isTrue(runBuilt)
        yield* Assert.isTrue(closeExitInterrupted)
      })),

    Spec.test("isolates distinct lexical Spec.given fixtures with identical tier, label, and value type", () =>
      Effect.gen(function*() {
        const inner = Spec.given("SameName", { tier: "suite", acquire: Effect.succeed("first") }, (First) => [
          Spec.given("SameName", { tier: "suite", acquire: Effect.succeed("second") }, (Second) => [
            Spec.test("reads both distinct values cleanly", () =>
              Effect.gen(function*() {
                const a = yield* First
                const b = yield* Second
                yield* Assert.strictEqual(a, "first")
                yield* Assert.strictEqual(b, "second")
              }))
          ])
        ])

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      })),

    Spec.test("downgrades upstream TestClock in Harness.bridgeLiveClock and prevents narrower-tier leaks into wider upstreams", () =>
      Effect.gen(function*() {
        let seenLiveClockInRunUpstream = false
        const runUpstream = Harness.run(
          "test/wider-upstream-clock",
          Layer.effect(
            SharedTag,
            Effect.gen(function*() {
              // If attempt-tier TestClock leaked into this run-tier upstream, Effect.sleep("5 millis") would freeze!
              yield* Effect.sleep("5 millis")
              seenLiveClockInRunUpstream = true
              return { buildId: 101 }
            })
          ),
          { clock: "live", buildTimeout: "2 seconds" }
        )

        const attemptConsumer = Harness.attempt(
          "test/attempt-with-run-upstream",
          Layer.effect(
            DependentTag,
            Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId }))
          )
        ).pipe(Harness.provide(runUpstream))

        // Composite harness wrapping TestClock upstream, then bridged via Harness.bridgeLiveClock
        const compositeClock = Harness.attempt(
          "test/composite-virtual",
          Layer.succeed(Engine, { name: "virtual-svc" })
        ).pipe(Harness.provideMerge(Harness.testClock()))
        const bridgedComposite = Harness.bridgeLiveClock(compositeClock)

        const inner = Spec.test("composite bridged clock + wider upstream", () =>
          Effect.gen(function*() {
            const dep = yield* DependentTag
            const eng = yield* Engine
            yield* Assert.strictEqual(dep.fromShared, 101)
            yield* Assert.strictEqual(eng.name, "virtual-svc")
          })).pipe(
            Spec.provide(attemptConsumer),
            Spec.provide(bridgedComposite)
          )

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.isTrue(seenLiveClockInRunUpstream)
      })),

    Spec.test("isolates reused Layer objects across tiers and across outside/inside Spec.matrix", () =>
      Effect.gen(function*() {
        let builds = 0
        const sharedLayer = Layer.effect(
          SharedTag,
          Effect.sync(() => ({ buildId: ++builds }))
        )
        const runH = Harness.run("test/reuse-layer/run", sharedLayer)
        const attemptH = Harness.attempt("test/reuse-layer/attempt", sharedLayer)

        const derivedLayer = Layer.effect(
          DependentTag,
          Effect.map(Engine, (e) => DependentTag.of({ fromShared: e.name.length }))
        )
        const derivedH = Harness.run("test/reuse-layer/derived", derivedLayer)
        const engDefault = Harness.run("test/reuse-layer/eng-default", Layer.succeed(Engine, { name: "x" }))
        const engAlpha = Harness.run("test/reuse-layer/eng-alpha", Layer.succeed(Engine, { name: "alpha" }))
        const engBeta = Harness.run("test/reuse-layer/eng-beta", Layer.succeed(Engine, { name: "beta-two" }))

        const seenDerived: Array<number> = []
        const t1 = Spec.test("run build", () => Effect.flatMap(SharedTag, (s) => Assert.strictEqual(s.buildId, 1)))
          .pipe(Spec.provide(runH))
        const t2 = Spec.test("attempt rebuilds same Layer", () =>
          Effect.flatMap(SharedTag, (s) => Assert.gt(s.buildId, 1))).pipe(Spec.provide(attemptH))
        const t3 = Spec.test("outside matrix", () =>
          Effect.flatMap(DependentTag, (d) =>
            Effect.sync(() => {
              seenDerived.push(d.fromShared)
            }).pipe(Effect.andThen(Assert.strictEqual(d.fromShared, 1))))).pipe(
            Spec.provide(derivedH),
            Spec.provide(engDefault)
          )
        const t4 = Spec.test("inside matrix", () =>
          Effect.flatMap(DependentTag, (d) =>
            Effect.sync(() => {
              seenDerived.push(d.fromShared)
            }).pipe(Effect.andThen(Assert.gt(d.fromShared, 1))))).pipe(
            Spec.provide(derivedH),
            Spec.matrix({ a: engAlpha, b: engBeta })
          )

        const report = yield* runSubPlan([Spec.suite("layer-iso", [t1, t2, t3, t4]).pipe(Spec.sequential)])
        yield* Assert.strictEqual(report.passed, 5)
        yield* Assert.equal(seenDerived, [1, 5, 8])
      })),

    Spec.test("preserves callSite in piped Assert duals and respects Harness.override capacity", () =>
      Effect.gen(function*() {
        const failExit = yield* Effect.exit(Effect.succeed(1).pipe(Assert.effectFails()))
        const failure = yield* Assert.failsWithTag(failExit, "AssertionFailure")
        const site = yield* Assert.isDefined(failure.callSite)
        yield* Assert.includes(site, "runner-self.spec.ts")

        // Verify Harness.override capacity removes upstream Exclusive throttling
        const realDb = Harness.run("test/cap-override/db", Layer.succeed(SharedTag, { buildId: 1 }), {
          capacity: { _tag: "Exclusive" }
        })
        const repo = Harness.attempt(
          "test/cap-override/repo",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId })))
        ).pipe(Harness.provide(realDb))

        let active = 0
        let maxActive = 0
        const makeConcurrentTest = (label: string) =>
          Spec.test(label, () =>
            Effect.gen(function*() {
              yield* DependentTag
              active += 1
              if (active > maxActive) maxActive = active
              yield* Effect.sleep("40 millis")
              active -= 1
              yield* Assert.isTrue(true)
            })).pipe(Spec.provide(repo))

        const plan = Runner.plan({
          specs: [makeConcurrentTest("c1"), makeConcurrentTest("c2"), makeConcurrentTest("c3")],
          profiles: [
            Runner.profile("parallel-mock", {
              overrides: [
                Harness.override(realDb, Layer.succeed(SharedTag, { buildId: 2 }), {
                  capacity: { _tag: "Unbounded" }
                })
              ]
            })
          ]
        })
        const report = yield* Runner.run(plan, { concurrency: 3 }).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(report.passed, 3)
        yield* Assert.gt(maxActive, 1)
      })),

    Spec.test("builds chained Harness.provide outer-first, avoids leaking non-merged upstreams, and preserves cross-tier provideMerge buckets", () =>
      Effect.gen(function*() {
        const db = Harness.run("test/chain/db", Layer.succeed(SharedTag, { buildId: 11 }))
        const cache = Harness.suite(
          "test/chain/cache",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId * 3 })))
        )
        const app = Harness.attempt(
          "test/chain/app",
          Layer.effect(Engine, Effect.map(DependentTag, (d) => ({ name: `dep-${d.fromShared}` })))
        )
        // Outer `db` must build BEFORE inner `cache`, matching Layer.provide order!
        const chained = app.pipe(Harness.provide(cache), Harness.provide(db))

        // Cross-tier provideMerge: outer attempt harness re-exporting run-tier `db`,
        // followed by inner suite-tier `cache` consuming `SharedTag` at suite tier!
        const attemptHelper = Harness.attempt("test/chain/helper", Layer.succeed(Engine, { name: "helper" }))
        const mergedOuter = attemptHelper.pipe(Harness.provideMerge(db))

        const t1 = Spec.test("chained provide order without leaking non-merged upstreams", () =>
          Effect.gen(function*() {
            const eng = yield* Engine
            yield* Assert.strictEqual(eng.name, "dep-33")
            yield* Assert.isNone(yield* Effect.serviceOption(SharedTag))
            yield* Assert.isNone(yield* Effect.serviceOption(DependentTag))
          })).pipe(Spec.provide(chained))

        const t2 = Spec.given("merged-outer", mergedOuter, [
          Spec.given("inner-suite-cache", cache, [
            Spec.test("inner suite consumes run-tier service merged by outer attempt harness", () =>
              Effect.gen(function*() {
                const dep = yield* DependentTag
                const eng = yield* Engine
                yield* Assert.strictEqual(dep.fromShared, 33)
                yield* Assert.strictEqual(eng.name, "helper")
              }))
          ])
        ])

        const report = yield* runSubPlan([t1, t2])
        yield* Assert.strictEqual(report.passed, 2)
      })),

    Spec.test("separates provide vs provideMerge cache keys, distinct-upstream MemoMaps, and cross-tier lexical shadowing", () =>
      Effect.gen(function*() {
        const db1 = Harness.run("test/iso/db1", Layer.succeed(SharedTag, { buildId: 10 }))
        const db2 = Harness.run("test/iso/db2", Layer.succeed(SharedTag, { buildId: 20 }))
        const cache = Harness.run(
          "test/iso/cache",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId + 1 })))
        )

        const cacheOnly = cache.pipe(Harness.provide(db1))
        const cacheAndDb = cache.pipe(Harness.provideMerge(db1))
        const cacheWithDb2 = cache.pipe(Harness.provide(db2))

        const t1 = Spec.test("provide does not leak db1", () =>
          Effect.gen(function*() {
            const dep = yield* DependentTag
            yield* Assert.strictEqual(dep.fromShared, 11)
            yield* Assert.isNone(yield* Effect.serviceOption(SharedTag))
          })).pipe(Spec.provide(cacheOnly))

        const t2 = Spec.test("provideMerge receives both cache and db1 without colliding with provide cache key", () =>
          Effect.gen(function*() {
            const dep = yield* DependentTag
            const db = yield* SharedTag
            yield* Assert.strictEqual(dep.fromShared, 11)
            yield* Assert.strictEqual(db.buildId, 10)
          })).pipe(Spec.provide(cacheAndDb))

        const t3 = Spec.test("same Harness wired to different upstream db2 does not return stale MemoMap entry", () =>
          Effect.flatMap(DependentTag, (dep) => Assert.strictEqual(dep.fromShared, 21))).pipe(
            Spec.provide(cacheWithDb2)
          )

        // Outer test-tier harness shadowed lexically by inner run-tier harness providing same service
        const outerTest = Harness.test("test/iso/outer-test", Layer.succeed(Engine, { name: "outer-test" }))
        const innerRun = Harness.run("test/iso/inner-run", Layer.succeed(Engine, { name: "inner-run" }))
        const t4 = Spec.given("outer-test", outerTest, [
          Spec.given("inner-run", innerRun, [
            Spec.test("inner run-tier harness shadows outer test-tier harness lexically", () =>
              Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "inner-run")))
          ])
        ])

        const report = yield* runSubPlan([Spec.suite("cache-and-lexical", [t1, t2, t3, t4]).pipe(Spec.sequential)])
        yield* Assert.strictEqual(report.passed, 4)
      })),

    Spec.test("supports Runner.profile with Harness.override across multiple profiles and profile filtering", () =>
      Effect.gen(function*() {
        const seenEngines: Array<string> = []
        const defaultEngine = Harness.run("test/profile/engine", Layer.succeed(Engine, { name: "default" }))
        const spec = Spec.test("checks engine", () =>
          Effect.gen(function*() {
            const e = yield* Engine
            seenEngines.push(e.name)
            yield* Assert.isTrue(e.name === "alpha" || e.name === "beta")
          })).pipe(Spec.provide(defaultEngine))

        const plan = Runner.plan({
          specs: [spec],
          profiles: [
            Runner.profile("alpha", {
              overrides: [Harness.override(defaultEngine, Layer.succeed(Engine, { name: "alpha" }))]
            }),
            Runner.profile("beta", {
              overrides: [Harness.override(defaultEngine, Layer.succeed(Engine, { name: "beta" }))]
            })
          ]
        })

        const fullReport = yield* Runner.run(plan).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(fullReport.passed, 2)
        yield* Assert.equal(seenEngines, ["alpha", "beta"])

        seenEngines.length = 0
        const filtered = yield* Runner.run(plan, { profile: "beta" }).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(filtered.passed, 1)
        yield* Assert.strictEqual(filtered.results[0]?.profile, "beta")
        yield* Assert.equal(seenEngines, ["beta"])
      })),

    Spec.test("bounds uninterruptible test body and harness build hangs cleanly without deadlocking the runner", () =>
      Effect.gen(function*() {
        const bodyGate = yield* Deferred.make<void>()
        const buildGate = yield* Deferred.make<void>()

        const uninterruptibleBody = Spec.test(
          "uninterruptible body hang",
          () => Effect.uninterruptible(Deferred.await(bodyGate)),
          { timeout: "40 millis", teardownTimeout: "40 millis" }
        )

        const hangingHarness = Harness.run(
          "test/uninterruptible-build",
          Layer.effectDiscard(Effect.uninterruptible(Deferred.await(buildGate))),
          { buildTimeout: "40 millis", teardownTimeout: "40 millis" }
        )
        const uninterruptibleBuild = Spec.test("uninterruptible build hang", () => Assert.isTrue(true)).pipe(
          Spec.provide(hangingHarness),
          Spec.teardownTimeout("40 millis")
        )

        // If bodyFiber or buildFiber used forkChild, runSubPlan would deadlock forever waiting
        // on the gates that are only released below after runSubPlan returns.
        const report = yield* runSubPlan([uninterruptibleBody, uninterruptibleBuild])
        yield* Deferred.succeed(bodyGate, undefined)
        yield* Deferred.succeed(buildGate, undefined)
        yield* Effect.sleep("20 millis")

        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.blocked, 1)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "TimeoutFailure")
        yield* Assert.strictEqual(report.results[1]?.failure?._tag, "HarnessBuildFailure")
      })),

    Spec.test("inner numeric Spec.retry(0) overrides an inherited suite retrySchedule", () =>
      Effect.gen(function*() {
        let attempts = 0
        const inner = Spec.suite("outer-retry", [
          Spec.test("no retry", () =>
            Effect.gen(function*() {
              attempts += 1
              return yield* Assert.fail("fail once")
            })).pipe(Spec.retry(0))
        ]).pipe(Spec.retry(Schedule.recurs(3)))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(attempts, 1)
        yield* Assert.strictEqual(report.results[0]?.attempts, 1)
      })),

    Spec.test("allows live I/O waits alongside sleeping TestClock fibers in Harness.bridgeLiveClock tests", () =>
      Effect.gen(function*() {
        const inner = Spec.test("bridged hybrid I/O", () =>
          Effect.gen(function*() {
            let ticked = false
            const f = yield* Effect.sleep("1 minute").pipe(
              Effect.andThen(Effect.sync(() => {
                ticked = true
              })),
              Effect.forkChild
            )
            // Live external wait > 70ms must NOT trigger ClockDeadlock in bridged mode
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 110)))
            yield* TestClock.adjust("1 minute")
            yield* Fiber.join(f)
            yield* Assert.isTrue(ticked)
          })).pipe(Spec.provide(Harness.bridgeLiveClock(Harness.testClock())))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      }))
  ]),

  Spec.suite("TestClock determinism, hybrid bridges & Supervisor invariants", [
    Spec.test("drives TestClock and TestConsole deterministically and allows TestClock.withLive without false deadlock", () =>
      Effect.gen(function*() {
        const inner = Spec.test("virtual sleep + withLive + console", () =>
          Effect.gen(function*() {
            let done = false
            const fiber = yield* Effect.gen(function*() {
              yield* Effect.sleep("10 seconds")
              yield* Console.log("woke-up")
              done = true
            }).pipe(Effect.forkChild)

            // Wait > 70ms on live clock while fiber sleeps on TestClock — MUST NOT trigger false ClockDeadlock!
            yield* TestClock.withLive(Effect.sleep("90 millis"))
            yield* Assert.isFalse(done)

            yield* TestClock.adjust("10 seconds")
            yield* Fiber.join(fiber)
            yield* Assert.isTrue(done)
            const lines = yield* TestConsole.logLines
            yield* Assert.equal(lines, ["woke-up"])
          })).pipe(
            Spec.provide(Harness.testClock()),
            Spec.provide(Harness.testConsole())
          )

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      })),

    Spec.test("detects TestClock deadlocks immediately and LiveWaitInVirtualClock unless bridged", () =>
      Effect.gen(function*() {
        const deadlocked = Spec.test("deadlocked sleep", () =>
          Effect.gen(function*() {
            yield* Effect.sleep("5 minutes")
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(Harness.testClock()), Spec.timeout("5 seconds"))

        const strayPromise = Spec.test("stray promise wait", () =>
          Effect.gen(function*() {
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 15)))
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(Harness.testClock()))

        const bridgedPromise = Spec.test("bridged promise wait", () =>
          Effect.gen(function*() {
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 15)))
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(Harness.bridgeLiveClock(Harness.testClock())))

        const report = yield* runSubPlan([deadlocked, strayPromise, bridgedPromise])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.failed, 2)
        const f0 = report.results[0]?.failure
        const f1 = report.results[1]?.failure
        yield* Assert.strictEqual(f0?._tag, "InvariantViolation")
        if (f0?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(f0.reasons[0]?._tag, "ClockDeadlock")
        }
        yield* Assert.lt(report.results[0]?.durationMs ?? 9999, 2000)
        yield* Assert.strictEqual(f1?._tag, "InvariantViolation")
        if (f1?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(f1.reasons[0]?._tag, "LiveWaitInVirtualClock")
        }
      })),

    Spec.test("detects VacuousTest and records allowZeroAssertionsReason on TestResult", () =>
      Effect.gen(function*() {
        const vacuous = Spec.test("does nothing", () => Effect.void)
        const witnessed = Spec.test("witnessed", () => Assert.witnessed("verified side-effect"))
        const allowed = Spec.test("allowed", () => Effect.void).pipe(
          Spec.allowZeroAssertions("smoke check")
        )

        const report = yield* runSubPlan([vacuous, witnessed, allowed])
        yield* Assert.strictEqual(report.passed, 2)
        yield* Assert.strictEqual(report.failed, 1)
        const failure = report.results[0]?.failure
        yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(failure.reasons[0]?._tag, "VacuousTest")
        }
        yield* Assert.strictEqual(report.results[2]?.zeroAssertionsReason, "smoke check")
      })),

    Spec.test("detects leaked detached fibers while ignoring forkScoped and outer-tier forkIn fibers", () =>
      Effect.gen(function*() {
        let outerFiberInterrupted = false
        const outerService = Harness.run(
          "test/outer-fork-in",
          Layer.effect(
            Counter,
            Effect.gen(function*() {
              const runScope = yield* Effect.scope
              return Counter.of({
                inc: Effect.gen(function*() {
                  // Fork a background fiber owned by the run-tier scope (like Pool.get resizing)
                  yield* Effect.never.pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => {
                        outerFiberInterrupted = true
                      })
                    ),
                    Effect.forkIn(runScope)
                  )
                  return 1
                }),
                get: Effect.succeed(1)
              })
            })
          )
        )

        const leaked = Spec.test("leaks detached fiber", () =>
          Effect.gen(function*() {
            yield* Effect.forkDetach(Effect.never)
            yield* Assert.isTrue(true)
          }))

        const scoped = Spec.test("closes scoped fiber cleanly", () =>
          Effect.gen(function*() {
            yield* Effect.forkScoped(Effect.never)
            yield* Assert.isTrue(true)
          }))

        const outerFork = Spec.suite("outer forkIn", [
          Spec.test("first spawns run-scoped background fiber", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              yield* Assert.strictEqual(yield* c.inc, 1)
            })),
          Spec.test("second observes run-scoped fiber stayed alive until run end", () =>
            Assert.isFalse(outerFiberInterrupted))
        ]).pipe(Spec.provide(outerService), Spec.sequential)

        const report = yield* runSubPlan([leaked, scoped, outerFork])
        yield* Assert.strictEqual(report.passed, 3)
        yield* Assert.strictEqual(report.failed, 1)
        const failure = report.results[0]?.failure
        yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(failure.reasons[0]?._tag, "LeakedFiber")
        }
        // After run completes, runStore.scope closed and interrupted the run-scoped fiber!
        yield* Assert.isTrue(outerFiberInterrupted)
      })),

    Spec.test("runs Scope finalizers uninterruptibly after body timeout and reports TeardownFailure on teardownTimeout expiry", () =>
      Effect.gen(function*() {
        let finalized = false
        const timedOutClean = Spec.test("hangs until timeout", () =>
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() =>
              Effect.sleep("20 millis").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    finalized = true
                  })
                )
              )
            )
            return yield* Effect.never
          })).pipe(Spec.timeout("50 millis"), Spec.teardownTimeout("2 seconds"))

        const hungTeardown = Spec.test("hanging finalizer", () =>
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() => Effect.sleep("180 millis"))
            yield* Assert.isTrue(true)
          })).pipe(Spec.teardownTimeout("50 millis"))

        const report = yield* runSubPlan([timedOutClean, hungTeardown])
        // Wait for background uninterruptible 180ms finalizer from inner runner to settle cleanly
        yield* Effect.sleep("200 millis")
        yield* Assert.strictEqual(report.failed, 2)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "TimeoutFailure")
        yield* Assert.isTrue(finalized)
        const tdFail = report.results[1]?.failure
        yield* Assert.strictEqual(tdFail?._tag, "TeardownFailure")
        if (tdFail?._tag === "TeardownFailure") {
          yield* Assert.isTrue(tdFail.timedOut)
        }
      }))
  ]),

  Spec.suite("Assert, Spec.prop, Spec.matrix, Spec.each, concurrent Spec.step & CLI", [
    Spec.test("covers Assert.all, Assert.decodes, duals, and interruption preservation in Assert.effectFails", () =>
      Effect.gen(function*() {
        const User = Schema.Struct({ name: Schema.String, age: Schema.Int })
        const decoded = yield* Assert.decodes(User, { name: "Ada", age: 36 })
        yield* Assert.schemaEqual(User, decoded, { name: "Ada", age: 36 })

        const failErr = yield* Effect.fail(new DomainFailure({ code: 404 })).pipe(
          Assert.effectFailsWithTag("DomainFailure")
        )
        yield* Assert.strictEqual(failErr.code, 404)

        // Assert.effectFails must NOT swallow fiber interruption into AssertionFailure
        const interruptedFiber = yield* Assert.effectFails(Effect.never).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        const interruptExit = yield* Fiber.interrupt(interruptedFiber).pipe(
          Effect.andThen(Fiber.await(interruptedFiber))
        )
        yield* Assert.isTrue(Exit.isFailure(interruptExit) && Cause.hasInterruptsOnly(interruptExit.cause))

        const exit = yield* Effect.exit(
          Assert.all(
            Assert.strictEqual(1, 2, "first"),
            Assert.strictEqual("a", "b", "second")
          )
        )
        const combined = yield* exit.pipe(Assert.failsWithTag("AssertionFailure"))
        yield* Assert.includes(combined.actual, "2 of 2 failed")
        yield* Assert.includes(combined.actual, "first")
        yield* Assert.includes(combined.actual, "second")
      })),

    Spec.test("runs Schema-driven Spec.prop verifying shrinking, replay token, and DefectFailure propagation", () =>
      Effect.gen(function*() {
        const Pair = Schema.Struct({
          a: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 }))),
          b: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 })))
        })

        const passing = Spec.prop(
          "addition commutes",
          [Pair],
          (pair) => Assert.strictEqual(pair.a + pair.b, pair.b + pair.a),
          { runs: 40, seed: 123 }
        )

        const failing = Spec.prop("falsifies broken bound", [Pair], (pair) => Assert.lte(pair.a + pair.b, 20), {
          runs: 80,
          seed: 123
        })

        const crashing = Spec.prop(
          "propagates defects cleanly",
          [Pair],
          () => Effect.die(new Error("unexpected crash")),
          { runs: 10, seed: 123 }
        )

        const report = yield* runSubPlan([passing, failing, crashing])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.failed, 2)
        const propFail = report.results[1]?.failure
        yield* Assert.strictEqual(propFail?._tag, "PropertyFalsified")
        if (propFail?._tag === "PropertyFalsified") {
          yield* Assert.gt(propFail.shrinks, 0)
          yield* Assert.isDefined(propFail.replay)
        }
        yield* Assert.strictEqual(report.results[2]?.failure?._tag, "DefectFailure")
      })),

    Spec.test("expands Spec.matrix, Spec.each, Spec.skip/skipIf/skipForTag, and validates CLI flags", () =>
      Effect.gen(function*() {
        const matrixSpec = Spec.suite("engine", [
          Spec.test("runs everywhere", () =>
            Effect.gen(function*() {
              const e = yield* Engine
              yield* Assert.isTrue(e.name.length > 0)
            })),
          Spec.test("alpha only", () =>
            Effect.gen(function*() {
              const e = yield* Engine
              yield* Assert.strictEqual(e.name, "alpha")
            })).pipe(Spec.skipForTag("engine:beta", "alpha-only"))
        ]).pipe(
          Spec.matrix(
            {
              alpha: Harness.run("engine/alpha", Layer.succeed(Engine, { name: "alpha" })),
              beta: Harness.run("engine/beta", Layer.succeed(Engine, { name: "beta" }))
            },
            { tagPrefix: "engine" }
          )
        )

        const tableSpec = Spec.each(
          "math",
          { one: 1, two: 2 },
          (n, key) => Spec.test(`doubles ${key}`, () => Assert.strictEqual(n * 2, n + n))
        )

        const skippedSpec = Spec.suite("skips", [
          Spec.test("always skipped", () => Assert.fail("must not run")).pipe(Spec.skip("wip")),
          Spec.test("conditionally skipped", () => Assert.fail("must not run")).pipe(
            Spec.skipIf(() => true, "cond")
          )
        ])

        const report = yield* runSubPlan([matrixSpec, tableSpec, skippedSpec])
        yield* Assert.strictEqual(report.passed, 5)
        yield* Assert.strictEqual(report.skipped, 3)

        const onlySpec = Spec.test("focused", () => Assert.isTrue(true)).pipe(Spec.only)
        const forbidReport = yield* runSubPlan([onlySpec], { forbidOnly: true })
        yield* Assert.strictEqual(forbidReport.preRunFailures.length, 1)
        yield* Assert.strictEqual(forbidReport.preRunFailures[0]?._tag, "PreRunViolation")

        const parsed = Runner.parseArgs([
          "--filter",
          "checkout",
          "--tag=e2e",
          "--profile",
          "chromium",
          "--seed",
          "99",
          "--forbid-only",
          "--json",
          "--concurrency",
          "4"
        ])
        yield* Assert.equal(parsed, {
          json: true,
          errors: [],
          filter: "checkout",
          tag: "e2e",
          profile: "chromium",
          seed: 99,
          forbidOnly: true,
          concurrency: 4
        })

        // Unknown / invalid flags surface as PreRunViolation via runCli
        const cliBadReport = yield* Runner.runCli(Runner.plan({ specs: [tableSpec] }), {
          argv: ["--unknown-flag", "--seed=notanumber"],
          reporter: Reporter.silent,
          setExitCode: false
        })
        yield* Assert.strictEqual(cliBadReport.preRunFailures.length, 2)
      })),

    Spec.test("reports unknown --profile as PreRunViolation and scopes .only after --filter/--tag and skips", () =>
      Effect.gen(function*() {
        const alpha = Spec.test("alpha focused", () => Assert.isTrue(true)).pipe(Spec.only, Spec.tag("unit"))
        const beta = Spec.test("beta normal", () => Assert.isTrue(true)).pipe(Spec.tag("e2e"))

        // Unknown --profile fails fast as PreRunViolation instead of silently running 0 tests
        const badProfilePlan = Runner.plan({
          specs: [beta],
          profiles: [Runner.profile("chromium"), Runner.profile("firefox")]
        })
        const badProfileReport = yield* Runner.run(badProfilePlan, { profile: "safari" }).pipe(
          Effect.provide(Reporter.silent)
        )
        yield* Assert.strictEqual(badProfileReport.preRunFailures.length, 1)
        yield* Assert.strictEqual(badProfileReport.preRunFailures[0]?._tag, "PreRunViolation")
        yield* Assert.includes(badProfileReport.preRunFailures[0]?.message ?? "", "safari")
        yield* Assert.includes(badProfileReport.preRunFailures[0]?.message ?? "", "chromium, firefox")

        // Without filters, active .only focuses exclusively on alpha
        const onlyReport = yield* runSubPlan([alpha, beta])
        yield* Assert.strictEqual(onlyReport.total, 1)
        yield* Assert.strictEqual(onlyReport.passed, 1)
        yield* Assert.strictEqual(onlyReport.results[0]?.name, "alpha focused")

        // Explicit --filter or --tag excluding alpha still runs matching beta
        const filteredReport = yield* runSubPlan([alpha, beta], { filter: "beta" })
        yield* Assert.strictEqual(filteredReport.total, 1)
        yield* Assert.strictEqual(filteredReport.passed, 1)
        yield* Assert.strictEqual(filteredReport.results[0]?.name, "beta normal")

        const taggedReport = yield* runSubPlan([alpha, beta], { tag: "e2e" })
        yield* Assert.strictEqual(taggedReport.total, 1)
        yield* Assert.strictEqual(taggedReport.passed, 1)
        yield* Assert.strictEqual(taggedReport.results[0]?.name, "beta normal")

        // A skipped suite with leftover .only or an empty .only suite does not drop sibling tests,
        // while --forbid-only still rejects skipped .only markers in CI
        const skippedOnlySuite = Spec.suite("wip", [
          Spec.test("leftover focused", () => Assert.fail("must not run")).pipe(Spec.only)
        ]).pipe(Spec.skip("wip"))
        const emptyOnlySuite = Spec.suite("empty", []).pipe(Spec.only)

        const skippedOnlyReport = yield* runSubPlan([skippedOnlySuite, emptyOnlySuite, beta])
        yield* Assert.strictEqual(skippedOnlyReport.passed, 1)
        yield* Assert.strictEqual(skippedOnlyReport.skipped, 1)
        yield* Assert.strictEqual(skippedOnlyReport.total, 2)

        const forbidSkippedOnly = yield* runSubPlan([skippedOnlySuite, beta], { forbidOnly: true })
        yield* Assert.strictEqual(forbidSkippedOnly.preRunFailures.length, 1)
        yield* Assert.strictEqual(forbidSkippedOnly.preRunFailures[0]?._tag, "PreRunViolation")
      })),

    Spec.test("isolates concurrent Spec.step trees without corruption and streams Runner.stream events", () =>
      Effect.gen(function*() {
        const inner = Spec.test("concurrent steps", () =>
          Effect.gen(function*() {
            yield* Effect.all(
              [
                Spec.step(
                  "branch-A",
                  Effect.sleep("15 millis").pipe(
                    Effect.andThen(Spec.step("child-A", Assert.strictEqual(1, 1)))
                  )
                ),
                Spec.step(
                  "branch-B",
                  Effect.sleep("5 millis").pipe(
                    Effect.andThen(Spec.step("child-B", Assert.strictEqual(2, 2)))
                  )
                )
              ],
              { concurrency: "unbounded" }
            )
          }))

        const plan = Runner.plan({ specs: [inner] })
        const streamed = yield* Stream.runCollect(Runner.stream(plan))
        const events = streamed.map((ev) => ev._tag)
        yield* Assert.includes(events, "RunStarted")
        yield* Assert.includes(events, "TestStarted")
        yield* Assert.includes(events, "TestFinished")
        yield* Assert.includes(events, "RunFinished")
        const finished = streamed.find((e) => e._tag === "TestFinished")
        yield* Assert.isDefined(finished)
        if (finished?._tag === "TestFinished") {
          const stepA = finished.result.steps.find((s) => s.label === "branch-A")
          const stepB = finished.result.steps.find((s) => s.label === "branch-B")
          yield* Assert.isDefined(stepA)
          yield* Assert.isDefined(stepB)
          yield* Assert.equal(stepA?.children.map((c) => c.label), ["child-A"])
          yield* Assert.equal(stepB?.children.map((c) => c.label), ["child-B"])
        }
      })),

    Spec.test("provides plain Layers via Spec.provideAttempt, provideTest, provideSuite, and provideRun", () =>
      Effect.gen(function*() {
        const attemptSpec = Spec.suite("attempt", [
          Spec.test("a1", () => Effect.flatMap(Counter, (c) => Effect.flatMap(c.inc, (n) => Assert.strictEqual(n, 1)))),
          Spec.test("a2", () => Effect.flatMap(Counter, (c) => Effect.flatMap(c.inc, (n) => Assert.strictEqual(n, 1))))
        ]).pipe(Spec.provideAttempt(makeCounterLayer()))

        const suiteSpec = Spec.suite("suite", [
          Spec.test("s1", () => Effect.flatMap(Counter, (c) => Effect.flatMap(c.inc, (n) => Assert.strictEqual(n, 1)))),
          Spec.test("s2", () => Effect.flatMap(Counter, (c) => Effect.flatMap(c.inc, (n) => Assert.strictEqual(n, 2))))
        ]).pipe(Spec.provideSuite(makeCounterLayer()), Spec.sequential)

        const runSpec = Spec.suite("run", [
          Spec.test("r1", () => Effect.flatMap(Counter, (c) => Effect.flatMap(c.inc, (n) => Assert.strictEqual(n, 1)))),
          Spec.test("r2", () => Effect.flatMap(Counter, (c) => Effect.flatMap(c.inc, (n) => Assert.strictEqual(n, 2))))
        ]).pipe(Spec.provideRun("pilot/shared-counter", makeCounterLayer()), Spec.sequential)

        let testRetries = 0
        const testSpec = Spec.test("t1", () =>
          Effect.gen(function*() {
            const c = yield* Counter
            const n = yield* c.inc
            testRetries += 1
            if (testRetries === 1) return yield* Assert.fail("retry once")
            yield* Assert.strictEqual(n, 2)
          })).pipe(Spec.retry(1), Spec.provideTest(makeCounterLayer()))

        const report = yield* runSubPlan([attemptSpec, suiteSpec, runSpec, testSpec])
        yield* Assert.strictEqual(report.passed, 7)
      })),

    Spec.test("fans out events with Reporter.composite and encodes valid RunReport JSON with Reporter.json", () =>
      Effect.gen(function*() {
        let countA = 0
        let countB = 0
        const repA = Layer.succeed(
          Reporter.TestReporter,
          Reporter.TestReporter.of({
            onEvent: () =>
              Effect.sync(() => {
                countA += 1
              })
          })
        )
        const repB = Layer.succeed(
          Reporter.TestReporter,
          Reporter.TestReporter.of({
            onEvent: () =>
              Effect.sync(() => {
                countB += 1
              })
          })
        )

        const plan = Runner.plan({ specs: [Spec.test("ok", () => Assert.isTrue(true))] })
        yield* Runner.run(plan).pipe(Effect.provide(Reporter.composite(repA, repB)))
        yield* Assert.gt(countA, 0)
        yield* Assert.strictEqual(countA, countB)

        const { jsonReport, lines } = yield* Effect.gen(function*() {
          const r = yield* Runner.run(plan).pipe(Effect.provide(Reporter.json))
          const l = yield* TestConsole.logLines
          return { jsonReport: r, lines: l }
        }).pipe(Effect.provide(TestConsole.layer))

        yield* Assert.strictEqual(jsonReport.passed, 1)
        yield* Assert.strictEqual(lines.length, 1)
        const decoded = yield* Assert.decodes(Schema.fromJsonString(Reporter.RunReport), String(lines[0]))
        yield* Assert.strictEqual(decoded.passed, 1)
        yield* Assert.strictEqual(decoded.total, 1)
      })),

    Spec.test("supports both data-first Spec.step(label, eff) and piped eff.pipe(Spec.step(label))", () =>
      Effect.gen(function*() {
        const inner = Spec.test("dual step forms", () =>
          Effect.gen(function*() {
            const direct = yield* Spec.step("direct-step", Effect.succeed(10))
            const piped = yield* Effect.succeed(20).pipe(Spec.step("piped-step"))
            yield* Assert.strictEqual(direct + piped, 30)
          }))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
        const stepLabels = report.results[0]?.steps.map((s) => s.label) ?? []
        yield* Assert.equal(stepLabels, ["direct-step", "piped-step"])
      })),

    Spec.test("populates structural and reference-identity diffs on Assert equality failures", () =>
      Effect.gen(function*() {
        const objErr = yield* Assert.equal(
          { user: { name: "Bob", role: "viewer" }, count: 2 },
          { user: { name: "Alice", role: "viewer" }, count: 2 }
        ).pipe(Assert.effectFailsWithTag("AssertionFailure"))
        yield* Assert.isDefined(objErr.diff)
        yield* Assert.includes(objErr.diff!, "--- expected")
        yield* Assert.includes(objErr.diff!, "+++ actual")
        yield* Assert.includes(objErr.diff!, "-     \"name\": \"Alice\"")
        yield* Assert.includes(objErr.diff!, "+     \"name\": \"Bob\"")
        yield* Assert.includes(objErr.message, "  Diff:\n    --- expected")

        const multilineErr = yield* Assert.equal("line-1\nactual-2\nline-3", "line-1\nexpected-2\nline-3").pipe(
          Assert.effectFailsWithTag("AssertionFailure")
        )
        yield* Assert.isDefined(multilineErr.diff)
        yield* Assert.includes(multilineErr.diff!, "- expected-2")
        yield* Assert.includes(multilineErr.diff!, "+ actual-2")

        const refErr = yield* Assert.strictEqual({ id: 1 }, { id: 1 }).pipe(
          Assert.effectFailsWithTag("AssertionFailure")
        )
        yield* Assert.isDefined(refErr.diff)
        yield* Assert.includes(refErr.diff!, "Assert.equal")

        const User = Schema.Struct({ id: Schema.Int, active: Schema.Boolean })
        const schemaErr = yield* Assert.schemaEqual(User, { id: 1, active: false }, { id: 1, active: true }).pipe(
          Assert.effectFailsWithTag("AssertionFailure")
        )
        yield* Assert.isDefined(schemaErr.diff)
        yield* Assert.includes(schemaErr.diff!, "-   \"active\": true")
        yield* Assert.includes(schemaErr.diff!, "+   \"active\": false")

        const primitiveErr = yield* Assert.strictEqual(1, 2).pipe(
          Assert.effectFailsWithTag("AssertionFailure")
        )
        yield* Assert.isUndefined(primitiveErr.diff)
      })),

    Spec.test("preserves priorFailures and flaky status across retries and JSON round-trips", () =>
      Effect.gen(function*() {
        let flakyCount = 0
        const flakySpec = Spec.test("passes on second try", () =>
          Effect.gen(function*() {
            flakyCount += 1
            yield* Spec.step(
              `attempt-${flakyCount}`,
              Effect.gen(function*() {
                if (flakyCount === 1) {
                  return yield* Assert.strictEqual(flakyCount, 2, "first try fails")
                }
                yield* Assert.strictEqual(flakyCount, 2)
              })
            )
          })).pipe(Spec.retry(2))

        let permCount = 0
        const permFailSpec = Spec.test("exhausts all retries", () =>
          Effect.gen(function*() {
            permCount += 1
            return yield* Assert.fail(`boom #${permCount}`)
          })).pipe(Spec.retry(2))

        const plan = Runner.plan({ specs: [flakySpec, permFailSpec] })
        const { lines, report } = yield* Effect.gen(function*() {
          const r = yield* Runner.run(plan).pipe(Effect.provide(Reporter.json))
          const l = yield* TestConsole.logLines
          return { report: r, lines: l }
        }).pipe(Effect.provide(TestConsole.layer))

        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.flaky, 1)
        yield* Assert.strictEqual(report.failed, 1)

        const flakyResult = report.results[0]
        yield* Assert.strictEqual(flakyResult?.flaky, true)
        yield* Assert.strictEqual(flakyResult?.attempts, 2)
        yield* Assert.strictEqual(flakyResult?.priorFailures?.length, 1)
        yield* Assert.strictEqual(flakyResult?.priorFailures?.[0]?.attempt, 1)
        yield* Assert.strictEqual(flakyResult?.priorFailures?.[0]?.failure._tag, "AssertionFailure")
        yield* Assert.equal(
          flakyResult?.priorFailures?.[0]?.steps.map((s) => s.label),
          ["attempt-1"]
        )

        const permResult = report.results[1]
        yield* Assert.isUndefined(permResult?.flaky)
        yield* Assert.strictEqual(permResult?.attempts, 3)
        yield* Assert.strictEqual(permResult?.priorFailures?.length, 2)
        yield* Assert.strictEqual(permResult?.priorFailures?.[0]?.attempt, 1)
        yield* Assert.strictEqual(permResult?.priorFailures?.[1]?.attempt, 2)
        yield* Assert.includes(permResult?.failure?.message ?? "", "boom #3")

        const decoded = yield* Assert.decodes(Schema.fromJsonString(Reporter.RunReport), String(lines[0]))
        yield* Assert.strictEqual(decoded.flaky, 1)
        yield* Assert.strictEqual(decoded.results[0]?.flaky, true)
        yield* Assert.strictEqual(decoded.results[0]?.priorFailures?.length, 1)
      })),

    Spec.test("renders diffs, step trees, live fibers, property info, and flaky history in Reporter.terminal", () =>
      Effect.gen(function*() {
        let flakyTry = 0
        const flakySpec = Spec.test("flaky pass", () =>
          Effect.gen(function*() {
            flakyTry += 1
            if (flakyTry === 1) return yield* Assert.fail("transient glitch")
            yield* Assert.isTrue(true)
          })).pipe(Spec.retry(1))

        const diffSpec = Spec.test("nested step diff failure", () =>
          Spec.step(
            "compare payload",
            Assert.equal({ status: "error", code: 500 }, { status: "ok", code: 200 })
          ))

        const timeoutSpec = Spec.test("timed out with step", () =>
          Spec.step(
            "await backend",
            Effect.sleep("5 seconds").pipe(Effect.andThen(Assert.isTrue(true)))
          )).pipe(Spec.timeout("40 millis"))

        const propSpec = Spec.prop(
          "always positive",
          [Schema.Int],
          (n) => Assert.gt(n, 0),
          { runs: 25, seed: 42 }
        )

        let retriedTry = 0
        const retriedFailSpec = Spec.test("retried permanent failure", () =>
          Effect.gen(function*() {
            retriedTry += 1
            return yield* Assert.fail(`failed attempt ${retriedTry}`)
          })).pipe(Spec.retry(1))

        const plan = Runner.plan({
          specs: [flakySpec, diffSpec, timeoutSpec, propSpec, retriedFailSpec]
        })

        const { errText, logText } = yield* Effect.gen(function*() {
          yield* Runner.run(plan).pipe(Effect.provide(Reporter.terminal))
          const logs = yield* TestConsole.logLines
          const errs = yield* TestConsole.errorLines
          return {
            logText: logs.map(String).join("\n"),
            errText: errs.map(String).join("\n")
          }
        }).pipe(Effect.provide(TestConsole.layer))

        // Flaky pass + prior failure summary in logs; summary includes flaky count in error stream
        yield* Assert.includes(logText, "[flaky: passed on attempt 2]")
        yield* Assert.includes(logText, "Prior failure (attempt 1")
        yield* Assert.includes(logText, "transient glitch")
        yield* Assert.includes(errText, "1 passed (1 flaky)")

        // Diff + step tree
        yield* Assert.includes(errText, "--- expected")
        yield* Assert.includes(errText, "+++ actual")
        yield* Assert.includes(errText, "Steps:")
        yield* Assert.includes(errText, "compare payload")

        // Timeout live fibers + active step
        yield* Assert.includes(errText, "Live fibers (")
        yield* Assert.includes(errText, "await backend")

        // Property runs/shrinks
        yield* Assert.includes(errText, "Property:")

        // Prior attempts on permanently failing retried test
        yield* Assert.includes(errText, "Prior attempts:")
        yield* Assert.includes(errText, "failed attempt 1")
      }))
  ]),

  Spec.suite("ServerHarness (inProcess, command, external)", [
    Spec.test("boots an in-process Effect HttpServer on ephemeral port 0 and validates ServerHarness.external", () =>
      Effect.gen(function*() {
        const routes = HttpRouter.add("GET", "/ping", HttpServerResponse.text("pong"))
        const httpLayer = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }))
        )
        const appHarness = ServerHarness.inProcess("test/in-process-api", httpLayer, { tier: "run" })

        const inner = Spec.test("fetches live response and exercises external health check", () =>
          Effect.gen(function*() {
            const app = yield* ServerHarness.AppServer
            const text = yield* Effect.tryPromise(() => fetch(`${app.url}/ping`).then((r) => r.text()))
            yield* Assert.strictEqual(text, "pong")

            // Verify ServerHarness.external succeeds against healthy endpoint and fails fast on unreachable endpoint
            const healthyExt = ServerHarness.external("test/ext-ok", app.url, {
              healthPath: "/ping",
              buildTimeout: "2 seconds"
            })
            const extOk = yield* runSubPlan([
              Spec.test("ext", () => Effect.flatMap(ServerHarness.AppServer, (s) => Assert.strictEqual(s.url, app.url)))
                .pipe(
                  Spec.provide(healthyExt)
                )
            ])
            yield* Assert.strictEqual(extOk.passed, 1)

            const downExt = ServerHarness.external("test/ext-down", "http://127.0.0.1:1", {
              healthPath: "/health",
              buildTimeout: "150 millis"
            })
            const extDown = yield* runSubPlan([
              Spec.test("down", () =>
                Effect.flatMap(ServerHarness.AppServer, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)).pipe(
                  Spec.provide(downExt)
                )
            ])
            yield* Assert.strictEqual(extDown.blocked, 1)
            yield* Assert.strictEqual(extDown.results[0]?.failure?._tag, "HarnessBuildFailure")
            yield* Assert.includes(extDown.results[0]?.failure?.message ?? "", "Health check failed")
          })).pipe(Spec.provide(appHarness))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      })),

    Spec.test("spawns external CLI server with LogUrl port 0 extraction and preserves logs on startup timeout", () =>
      Effect.gen(function*() {
        const okScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('hello-from-cmd:' + req.url); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const cmdServer = ServerHarness.command("test/cmd-server", {
          command: process.execPath,
          args: ["-e", okScript],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const timeoutServer = ServerHarness.command("test/timeout-server", {
          command: process.execPath,
          args: ["-e", "console.error('booting-slowly'); setTimeout(() => {}, 5000);"],
          ready: { _tag: "LogUrl", pattern: /NEVER_MATCHES\s+(\S+)/ },
          buildTimeout: "150 millis",
          teardownTimeout: "2 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const okInner = Spec.test("reaches spawned command server and reads logs", () =>
          Effect.gen(function*() {
            const app = yield* ServerHarness.AppServer
            const body = yield* Effect.tryPromise(() => fetch(`${app.url}/ok`).then((r) => r.text()))
            yield* Assert.strictEqual(body, "hello-from-cmd:/ok")
            const logs = yield* app.recentLogs
            yield* Assert.isTrue(logs.some((line) => line.includes("READY http://127.0.0.1:")))
          })).pipe(Spec.provide(cmdServer))

        const timeoutInner = Spec.test("times out with captured stderr logs", () =>
          Effect.flatMap(ServerHarness.AppServer, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)).pipe(
            Spec.provide(timeoutServer)
          )

        const report = yield* runSubPlan([okInner, timeoutInner])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.blocked, 1)
        yield* Assert.includes(report.results[1]?.failure?.message ?? "", "booting-slowly")
      })),

    Spec.test("fails fast with HarnessCrashed if a spawned command server crashes mid-test", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('fatal boom'); process.exit(42); }, 80);",
          "});"
        ].join(" ")

        const crashServer = ServerHarness.command("test/crash-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const inner = Spec.test("aborts immediately when server crashes", () =>
          Effect.gen(function*() {
            yield* ServerHarness.AppServer
            yield* Effect.sleep("5 seconds")
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(crashServer), Spec.timeout("5 seconds"))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "HarnessCrashed")
        yield* Assert.includes(report.results[0]?.failure?.message ?? "", "fatal boom")
      })),

    Spec.test("detects HarnessCrashed even when AppServer is wired as a non-merged upstream", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('upstream fatal'); process.exit(7); }, 80);",
          "});"
        ].join(" ")

        const crashServer = ServerHarness.command("test/upstream-crash-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const downstream = Harness.run(
          "test/upstream-consumer",
          Layer.effect(
            DependentTag,
            Effect.map(ServerHarness.AppServer, () => DependentTag.of({ fromShared: 1 }))
          )
        ).pipe(Harness.provide(crashServer))

        const inner = Spec.test("aborts on upstream crash", () =>
          Effect.gen(function*() {
            yield* DependentTag
            yield* Effect.sleep("5 seconds")
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(downstream), Spec.timeout("5 seconds"))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "HarnessCrashed")
        yield* Assert.includes(report.results[0]?.failure?.message ?? "", "upstream fatal")
      })),

    Spec.test("escalates to SIGKILL for SIGTERM-ignoring command servers and cleans up grandchild processes", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const cp = require('node:child_process');",
          "process.on('SIGTERM', () => {});",
          "const child = cp.spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000);\"], { stdio: 'ignore' });",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('GRANDCHILD ' + child.pid);",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "});"
        ].join(" ")

        let grandchildPid: number | undefined = undefined
        const stubbornServer = ServerHarness.command("test/stubborn-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "900 millis"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const inner = Spec.test("records grandchild pid before teardown", () =>
          Effect.gen(function*() {
            const app = yield* ServerHarness.AppServer
            const logs = yield* app.recentLogs
            const match = logs.map((l) => /GRANDCHILD\s+(\d+)/.exec(l)).find((m) => m !== null)
            grandchildPid = match !== undefined && match !== null ? Number(match[1]) : undefined
            yield* Assert.isDefined(grandchildPid)
          })).pipe(Spec.provide(stubbornServer))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.failed, 0)
        yield* Assert.strictEqual(report.teardownFailures.length, 0)

        if (process.platform !== "win32" && grandchildPid !== undefined) {
          let alive = true
          try {
            process.kill(grandchildPid, 0)
          } catch {
            alive = false
          }
          yield* Assert.isFalse(alive)
        }
      })),

    Spec.test("attaches failure-server-logs.txt on AppServer-only failures without Play in scope", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { console.log('REQ ' + req.url); res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const appServer = ServerHarness.command("test/logs-only-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const inner = Spec.test("fails after hitting server", () =>
          Effect.gen(function*() {
            const app = yield* ServerHarness.AppServer
            yield* Effect.tryPromise(() => fetch(`${app.url}/boom`).then((r) => r.text()))
            return yield* Assert.fail("expected failure")
          })).pipe(Spec.provide(appServer), Spec.artifacts("on-failure"))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        const artNames = (report.results[0]?.artifacts ?? []).map((a) => a.name)
        yield* Assert.includes(artNames, "failure-server-logs.txt")
      }))
  ])
])
