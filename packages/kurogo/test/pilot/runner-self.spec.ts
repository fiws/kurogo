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
          specs: Spec.merge([makeConcurrentTest("c1"), makeConcurrentTest("c2"), makeConcurrentTest("c3")]).pipe(
            Spec.override(
              Harness.override(realDb, Layer.succeed(SharedTag, { buildId: 2 }), {
                capacity: { _tag: "Unbounded" }
              })
            )
          )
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

    Spec.test("supports Spec.override, Spec.matrix overrides, sequential branch teardown, and mixed-clock plans", () =>
      Effect.gen(function*() {
        // 1. Spec.matrix with HarnessOverride entries + tag filtering
        const seenEngines: Array<string> = []
        const defaultEngine = Harness.run("test/matrix-override/engine", Layer.succeed(Engine, { name: "default" }))
        const engineSpec = Spec.test("checks engine", () =>
          Effect.gen(function*() {
            const e = yield* Engine
            seenEngines.push(e.name)
            yield* Assert.isTrue(e.name === "alpha" || e.name === "beta")
          })).pipe(
            Spec.provide(defaultEngine),
            Spec.matrix(
              {
                alpha: Harness.override(defaultEngine, Layer.succeed(Engine, { name: "alpha" })),
                beta: Harness.override(defaultEngine, Layer.succeed(Engine, { name: "beta" }))
              },
              { tagPrefix: "engine" }
            )
          )

        const plan = Runner.plan({ specs: engineSpec })
        const fullReport = yield* Runner.run(plan).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(fullReport.passed, 2)
        yield* Assert.equal(seenEngines, ["alpha", "beta"])

        seenEngines.length = 0
        const filtered = yield* Runner.run(plan, { tag: "engine:beta" }).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(filtered.passed, 1)
        yield* Assert.equal(filtered.results[0]?.path, ["[beta]", "checks engine"])
        yield* Assert.equal(seenEngines, ["beta"])

        // 2. Sibling Spec.override isolation (overridden subtree does not poison un-overridden sibling)
        const baseDb = Harness.run("test/sibling-override/db", Layer.succeed(SharedTag, { buildId: 1 }))
        const repo = Harness.run(
          "test/sibling-override/repo",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId * 10 })))
        ).pipe(Harness.provide(baseDb))
        const readRepo = (expected: number) =>
          Spec.test(`reads ${expected}`, () =>
            Effect.flatMap(DependentTag, (d) => Assert.strictEqual(d.fromShared, expected))).pipe(Spec.provide(repo))

        const siblingPlan = Runner.plan({
          specs: [
            Spec.suite("real", [readRepo(10)]),
            Spec.suite("fake", [readRepo(990)]).pipe(
              Spec.override(Harness.override(baseDb, Layer.succeed(SharedTag, { buildId: 99 })))
            )
          ]
        })
        const siblingReport = yield* Runner.run(siblingPlan).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(siblingReport.passed, 2)

        // 3. Run-tier Spec.matrix runs sequentially by default, tearing down branch 1 before starting branch 2,
        //    while an outer run harness provided outside Spec.matrix stays open across both branches!
        const lifecycle: Array<string> = []
        const outerServer = Harness.run(
          "test/matrix-lifecycle/outer-server",
          Layer.effect(
            SharedTag,
            Effect.acquireRelease(
              Effect.sync(() => {
                lifecycle.push("outer:start")
                return { buildId: 1 }
              }),
              () =>
                Effect.sync(() => {
                  lifecycle.push("outer:stop")
                })
            )
          )
        )
        const makeBranchBrowser = (name: string) =>
          Harness.run(
            `test/matrix-lifecycle/${name}`,
            Layer.effect(
              Engine,
              Effect.acquireRelease(
                Effect.sync(() => {
                  lifecycle.push(`${name}:start`)
                  return { name }
                }),
                () =>
                  Effect.sync(() => {
                    lifecycle.push(`${name}:stop`)
                  })
              )
            )
          )

        const browserMatrix = Spec.suite("flow", [
          Spec.test("t1", () =>
            Effect.gen(function*() {
              yield* SharedTag
              const e = yield* Engine
              lifecycle.push(`${e.name}:t1`)
              yield* Assert.isTrue(true)
            })),
          Spec.test("t2", () =>
            Effect.gen(function*() {
              yield* SharedTag
              const e = yield* Engine
              lifecycle.push(`${e.name}:t2`)
              yield* Assert.isTrue(true)
            }))
        ]).pipe(
          Spec.matrix(
            {
              chrome: makeBranchBrowser("chrome"),
              firefox: makeBranchBrowser("firefox")
            },
            { tagPrefix: "browser" }
          ),
          Spec.provide(outerServer)
        )

        const lifecycleReport = yield* Runner.run(Runner.plan({ specs: browserMatrix })).pipe(
          Effect.provide(Reporter.silent)
        )
        yield* Assert.strictEqual(lifecycleReport.passed, 4)
        yield* Assert.strictEqual(lifecycle[0], "outer:start")
        yield* Assert.strictEqual(lifecycle[lifecycle.length - 1], "outer:stop")
        const chromeStopIdx = lifecycle.indexOf("chrome:stop")
        const firefoxStartIdx = lifecycle.indexOf("firefox:start")
        yield* Assert.gt(chromeStopIdx, -1)
        yield* Assert.gt(firefoxStartIdx, chromeStopIdx)

        // 4. Attempt-tier Spec.matrix runs branches in parallel by default
        let attemptActive = 0
        let attemptMaxActive = 0
        const makeViewport = (name: string) =>
          Harness.attempt(`test/matrix-attempt/${name}`, Layer.succeed(Engine, { name }))
        const viewportSpec = Spec.test("renders", () =>
          Effect.gen(function*() {
            yield* Engine
            attemptActive += 1
            if (attemptActive > attemptMaxActive) attemptMaxActive = attemptActive
            yield* Effect.sleep("40 millis")
            attemptActive -= 1
            yield* Assert.isTrue(true)
          })).pipe(
            Spec.matrix({ desktop: makeViewport("desktop"), mobile: makeViewport("mobile") })
          )
        const vpReport = yield* Runner.run(Runner.plan({ specs: viewportSpec }), { concurrency: 4 }).pipe(
          Effect.provide(Reporter.silent)
        )
        yield* Assert.strictEqual(vpReport.passed, 2)
        yield* Assert.gt(attemptMaxActive, 1)

        // 5. Mixed virtual TestClock spec + live spec in the same Runner.plan
        const virtualSpec = Spec.test("virtual timer", () =>
          Effect.gen(function*() {
            const waiter = yield* Effect.sleep("5 seconds").pipe(Effect.as("done"), Effect.forkChild)
            yield* TestClock.adjust("5 seconds")
            yield* Assert.strictEqual(yield* Fiber.join(waiter), "done")
          })).pipe(Spec.provide(Harness.testClock()))
        const liveSpec = Spec.test("live check", () =>
          Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "live"))).pipe(
            Spec.provide(Harness.run("test/mixed/live", Layer.succeed(Engine, { name: "live" }), { clock: "live" }))
          )
        const mixedReport = yield* Runner.run(Runner.plan({ specs: [virtualSpec, liveSpec] })).pipe(
          Effect.provide(Reporter.silent)
        )
        yield* Assert.strictEqual(mixedReport.passed, 2)
      })),

    Spec.test("supports parallel run-tier Spec.matrix and isolates harness build failures per matrix branch", () =>
      Effect.gen(function*() {
        // 1. Explicit { concurrency: "parallel" } lets run-tier matrix branches overlap
        let active = 0
        let maxActive = 0
        const makeRunBranch = (name: string) => Harness.run(`test/matrix-par/${name}`, Layer.succeed(Engine, { name }))
        const parSpec = Spec.test("parallel branch", () =>
          Effect.gen(function*() {
            yield* Engine
            active += 1
            if (active > maxActive) maxActive = active
            yield* Effect.sleep("40 millis")
            active -= 1
            yield* Assert.isTrue(true)
          })).pipe(
            Spec.matrix(
              { a: makeRunBranch("a"), b: makeRunBranch("b") },
              { concurrency: "parallel" }
            )
          )
        const parReport = yield* Runner.run(Runner.plan({ specs: parSpec }), { concurrency: 4 }).pipe(
          Effect.provide(Reporter.silent)
        )
        yield* Assert.strictEqual(parReport.passed, 2)
        yield* Assert.gt(maxActive, 1)

        // 2. A failing run-tier harness in branch 1 blocks branch 1 tests without blocking branch 2
        const brokenBranch = Harness.run(
          "test/matrix-iso/broken",
          Layer.effect(Engine, Effect.fail(new Error("browser launch crashed")))
        )
        const healthyBranch = Harness.run(
          "test/matrix-iso/healthy",
          Layer.succeed(Engine, { name: "ok" })
        )
        const isoSpec = Spec.suite("iso", [
          Spec.test("first", () => Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "ok"))),
          Spec.test("second", () => Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "ok")))
        ]).pipe(
          Spec.matrix({ broken: brokenBranch, healthy: healthyBranch }, { tagPrefix: "browser" })
        )
        const isoReport = yield* Runner.run(Runner.plan({ specs: isoSpec })).pipe(
          Effect.provide(Reporter.silent)
        )
        yield* Assert.strictEqual(isoReport.blocked, 2)
        yield* Assert.strictEqual(isoReport.passed, 2)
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
      })),

    Spec.test("marks test-tier build failures as failed (not blocked) and formats concise single-line BlockedByHarness for run/suite tiers", () =>
      Effect.gen(function*() {
        let suiteBuilds = 0
        let runBuilds = 0

        const brokenTestHarness = Harness.test(
          "test/broken-test-tier",
          Layer.effect(SharedTag, Effect.fail(new DomainFailure({ code: 418 })))
        )

        const brokenSuiteHarness = Harness.suite(
          "test/broken-suite-tier",
          Layer.effect(
            DependentTag,
            Effect.suspend(() => {
              suiteBuilds += 1
              return Effect.fail(new Error("suite init failed\nsecond detail line"))
            })
          )
        )

        const brokenRunHarness = Harness.run(
          "test/broken-run-tier",
          Layer.effect(
            Engine,
            Effect.suspend(() => {
              runBuilds += 1
              return Effect.fail(new Error("run init failed\nextra diagnostic line"))
            })
          )
        )

        const testTierSpec = Spec.test("test-tier failure", () =>
          Effect.flatMap(SharedTag, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)).pipe(
            Spec.provide(brokenTestHarness)
          )

        const suiteTierSpec = Spec.suite("suite-tier failure", [
          Spec.test("s1", () => Effect.flatMap(DependentTag, (d) => Assert.isDefined(d)).pipe(Effect.asVoid)),
          Spec.test("s2", () => Effect.flatMap(DependentTag, (d) => Assert.isDefined(d)).pipe(Effect.asVoid))
        ]).pipe(Spec.provide(brokenSuiteHarness), Spec.sequential)

        const runTierSpec = Spec.suite("run-tier failure", [
          Spec.test("r1", () => Effect.flatMap(Engine, (e) => Assert.isDefined(e)).pipe(Effect.asVoid)),
          Spec.test("r2", () => Effect.flatMap(Engine, (e) => Assert.isDefined(e)).pipe(Effect.asVoid))
        ]).pipe(Spec.provide(brokenRunHarness), Spec.sequential)

        const report = yield* runSubPlan([testTierSpec, suiteTierSpec, runTierSpec])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.blocked, 4)
        yield* Assert.strictEqual(suiteBuilds, 1)
        yield* Assert.strictEqual(runBuilds, 1)

        const testRes = report.results.find((r) => r.name === "test-tier failure")
        yield* Assert.strictEqual(testRes?.status, "failed")
        yield* Assert.strictEqual(testRes?.failure?._tag, "HarnessBuildFailure")
        if (testRes?.failure?._tag === "HarnessBuildFailure") {
          yield* Assert.strictEqual(testRes.failure.tier, "test")
        }

        const suiteFirst = report.results.find((r) => r.name === "s1")
        const suiteSecond = report.results.find((r) => r.name === "s2")
        yield* Assert.strictEqual(suiteFirst?.status, "blocked")
        yield* Assert.strictEqual(suiteFirst?.failure?._tag, "HarnessBuildFailure")
        yield* Assert.strictEqual(suiteSecond?.status, "blocked")
        yield* Assert.strictEqual(suiteSecond?.failure?._tag, "BlockedByHarness")
        const suiteBlockedMsg = suiteSecond?.failure?.message ?? ""
        yield* Assert.isFalse(suiteBlockedMsg.includes("\n"))
        yield* Assert.includes(suiteBlockedMsg, "suite init failed")
        yield* Assert.isFalse(suiteBlockedMsg.includes("second detail line"))

        const runFirst = report.results.find((r) => r.name === "r1")
        const runSecond = report.results.find((r) => r.name === "r2")
        yield* Assert.strictEqual(runFirst?.status, "blocked")
        yield* Assert.strictEqual(runFirst?.failure?._tag, "HarnessBuildFailure")
        yield* Assert.strictEqual(runSecond?.status, "blocked")
        yield* Assert.strictEqual(runSecond?.failure?._tag, "BlockedByHarness")
        const runBlockedMsg = runSecond?.failure?.message ?? ""
        yield* Assert.isFalse(runBlockedMsg.includes("\n"))
        yield* Assert.includes(runBlockedMsg, "run init failed")
        yield* Assert.isFalse(runBlockedMsg.includes("extra diagnostic line"))
      })),

    Spec.test("deduplicates explicit-id non-PlayPreset attempt-tier diamond harnesses once per attempt", () =>
      Effect.gen(function*() {
        let baseBuilds = 0
        const baseAttempt = Harness.attempt(
          "test/diamond/attempt-base",
          Layer.effect(
            SharedTag,
            Effect.sync(() => ({ buildId: ++baseBuilds }))
          )
        )
        const leftBranch = Harness.attempt(
          "test/diamond/left",
          Layer.effect(
            DependentTag,
            Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId }))
          )
        ).pipe(Harness.provide(baseAttempt))
        const rightBranch = Harness.attempt(
          "test/diamond/right",
          Layer.effect(
            Engine,
            Effect.map(SharedTag, (s) => Engine.of({ name: `build-${s.buildId}` }))
          )
        ).pipe(Harness.provide(baseAttempt))

        const seenPairs: Array<readonly [number, string]> = []
        let attemptCount = 0
        const diamondSpec = Spec.test("shares base across diamond branches within an attempt and rebuilds on retry", () =>
          Effect.gen(function*() {
            const left = yield* DependentTag
            const right = yield* Engine
            seenPairs.push([left.fromShared, right.name])
            attemptCount += 1
            yield* Assert.strictEqual(right.name, `build-${left.fromShared}`)
            if (attemptCount === 1) {
              return yield* Assert.fail("force attempt 2")
            }
          })).pipe(
            Spec.provide(leftBranch),
            Spec.provide(rightBranch),
            Spec.retry(1)
          )

        const report = yield* runSubPlan([diamondSpec])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.results[0]?.attempts, 2)
        yield* Assert.strictEqual(baseBuilds, 2)
        yield* Assert.equal(seenPairs, [
          [1, "build-1"],
          [2, "build-2"]
        ])
      })),

    Spec.test("overlaps independent Spec.sequential suites while keeping tests inside each suite serialized", () =>
      Effect.gen(function*() {
        const a1Started = yield* Deferred.make<void>()
        const b1Started = yield* Deferred.make<void>()
        let activeA = 0
        let maxActiveA = 0
        let activeB = 0
        let maxActiveB = 0
        const orderA: Array<string> = []
        const orderB: Array<string> = []

        const suiteA = Spec.suite("seq-a", [
          Spec.test("a1", () =>
            Effect.gen(function*() {
              activeA += 1
              if (activeA > maxActiveA) maxActiveA = activeA
              orderA.push("a1:start")
              yield* Deferred.succeed(a1Started, undefined)
              // Only succeeds if suiteB runs concurrently with suiteA
              yield* Deferred.await(b1Started).pipe(
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Assert.fail("independent sequential suites did not overlap")
                })
              )
              orderA.push("a1:end")
              activeA -= 1
              yield* Assert.strictEqual(maxActiveA, 1)
            })),
          Spec.suite("seq-a-nested", [
            Spec.test("a2", () =>
              Effect.gen(function*() {
                activeA += 1
                if (activeA > maxActiveA) maxActiveA = activeA
                orderA.push("a2:start")
                yield* Effect.sleep("15 millis")
                orderA.push("a2:end")
                activeA -= 1
                yield* Assert.strictEqual(maxActiveA, 1)
              }))
          ], { concurrency: "inherit" })
        ]).pipe(Spec.sequential)

        const suiteB = Spec.suite("seq-b", [
          Spec.test("b1", () =>
            Effect.gen(function*() {
              activeB += 1
              if (activeB > maxActiveB) maxActiveB = activeB
              orderB.push("b1:start")
              yield* Deferred.succeed(b1Started, undefined)
              yield* Deferred.await(a1Started).pipe(
                Effect.timeoutOrElse({
                  duration: "2 seconds",
                  orElse: () => Assert.fail("independent sequential suites did not overlap")
                })
              )
              orderB.push("b1:end")
              activeB -= 1
              yield* Assert.strictEqual(maxActiveB, 1)
            })),
          Spec.test("b2", () =>
            Effect.gen(function*() {
              activeB += 1
              if (activeB > maxActiveB) maxActiveB = activeB
              orderB.push("b2:start")
              yield* Effect.sleep("15 millis")
              orderB.push("b2:end")
              activeB -= 1
              yield* Assert.strictEqual(maxActiveB, 1)
            }))
        ], { concurrency: "sequential" })

        const report = yield* runSubPlan([suiteA, suiteB], { concurrency: 4 })
        yield* Assert.strictEqual(report.passed, 4)
        yield* Assert.strictEqual(maxActiveA, 1)
        yield* Assert.strictEqual(maxActiveB, 1)
        yield* Assert.equal(orderA, ["a1:start", "a1:end", "a2:start", "a2:end"])
        yield* Assert.equal(orderB, ["b1:start", "b1:end", "b2:start", "b2:end"])
      })),

    Spec.test("isolates nested same-id suite harnesses without overwriting outer suite instances", () =>
      Effect.gen(function*() {
        let outerBuilds = 0
        let innerBuilds = 0

        const outerSuiteHarness = Harness.suite(
          "test/shadow/same-id",
          Layer.effect(
            Engine,
            Effect.sync(() => {
              outerBuilds += 1
              return Engine.of({ name: `outer-${outerBuilds}` })
            })
          )
        )
        const innerSuiteHarness = Harness.suite(
          "test/shadow/same-id",
          Layer.effect(
            Engine,
            Effect.sync(() => {
              innerBuilds += 1
              return Engine.of({ name: `inner-${innerBuilds}` })
            })
          )
        )

        const nested = Spec.suite("outer-shadow", [
          Spec.test("outer-before", () => Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "outer-1"))),
          Spec.suite("inner-shadow", [
            Spec.test("inner-1", () => Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "inner-1"))),
            Spec.test("inner-2", () => Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "inner-1")))
          ]).pipe(Spec.provide(innerSuiteHarness)),
          Spec.test("outer-after", () => Effect.flatMap(Engine, (e) => Assert.strictEqual(e.name, "outer-1")))
        ]).pipe(Spec.provide(outerSuiteHarness), Spec.sequential)

        const report = yield* runSubPlan([nested])
        yield* Assert.strictEqual(report.passed, 4)
        yield* Assert.strictEqual(outerBuilds, 1)
        yield* Assert.strictEqual(innerBuilds, 1)
      })),

    Spec.test("falls back to test timeout for hung Spec.given and test-tier harnesses without explicit buildTimeout", () =>
      Effect.gen(function*() {
        const hungGiven = Spec.given("hung-attempt-given", Effect.never, [
          Spec.test("never reaches body", () => Assert.isTrue(true))
        ]).pipe(Spec.timeout("60 millis"))

        const hungTestHarness = Harness.test(
          "test/hung-default-timeout",
          Layer.effectDiscard(Effect.never)
        )
        const hungTestSpec = Spec.test("hung test harness", () => Assert.isTrue(true)).pipe(
          Spec.provide(hungTestHarness),
          Spec.timeout("60 millis")
        )

        const report = yield* runSubPlan([hungGiven, hungTestSpec])
        yield* Assert.strictEqual(report.failed, 2)
        yield* Assert.strictEqual(report.blocked, 0)

        const givenFail = report.results[0]?.failure
        yield* Assert.strictEqual(givenFail?._tag, "HarnessBuildFailure")
        if (givenFail?._tag === "HarnessBuildFailure") {
          yield* Assert.strictEqual(givenFail.tier, "attempt")
          yield* Assert.includes(givenFail.message, "timed out after 60ms")
        }

        const testFail = report.results[1]?.failure
        yield* Assert.strictEqual(testFail?._tag, "HarnessBuildFailure")
        if (testFail?._tag === "HarnessBuildFailure") {
          yield* Assert.strictEqual(testFail.tier, "test")
          yield* Assert.includes(testFail.message, "timed out after 60ms")
        }
      })),

    Spec.test("excludes concurrency queue wait from test durationMs", () =>
      Effect.gen(function*() {
        const exclusive = Harness.run(
          "test/duration-queue/exclusive",
          Layer.succeed(SharedTag, { buildId: 1 }),
          { capacity: { _tag: "Exclusive" } }
        )

        const specs = [1, 2, 3].map((i) =>
          Spec.test(`queued-${i}`, () =>
            Effect.gen(function*() {
              yield* SharedTag
              yield* Effect.sleep("120 millis")
              yield* Assert.isTrue(true)
            })).pipe(Spec.provide(exclusive))
        )

        const report = yield* runSubPlan(specs, { concurrency: 3 })
        yield* Assert.strictEqual(report.passed, 3)
        // 3 tests x 120ms under Exclusive = >= 300ms wall time.
        // If queue wait were billed, the 3rd test would report ~100% of report.durationMs
        // and the sum of test durations would be ~2x report.durationMs.
        yield* Assert.gte(report.durationMs, 300)
        let totalTestDurations = 0
        for (const res of report.results) {
          totalTestDurations += res.durationMs
          yield* Assert.lt(res.durationMs, report.durationMs * 0.75)
        }
        yield* Assert.lte(totalTestDurations, report.durationMs + 100)
      })),

    Spec.test("records secondary teardown failures in report.teardownFailures even when the test already failed", () =>
      Effect.gen(function*() {
        const failingAttemptHarness = Harness.attempt(
          "test/secondary-td/attempt",
          Layer.effect(
            SharedTag,
            Effect.acquireRelease(
              Effect.succeed({ buildId: 1 }),
              () => Effect.die(new Error("attempt teardown secondary boom"))
            )
          )
        )

        const failingTest = Spec.test("primary failure with failing body and attempt finalizers", () =>
          Effect.gen(function*() {
            yield* SharedTag
            yield* Effect.addFinalizer(() => Effect.die(new Error("body teardown secondary boom")))
            return yield* Assert.fail("primary assertion failure")
          })).pipe(Spec.provide(failingAttemptHarness))

        const report = yield* runSubPlan([failingTest])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "AssertionFailure")
        yield* Assert.includes(report.results[0]?.failure?.message ?? "", "primary assertion failure")
        yield* Assert.gte(report.teardownFailures.length, 2)
        const tdMessages = report.teardownFailures.map((f) => f.message).join("\n")
        yield* Assert.includes(tdMessages, "body teardown secondary boom")
        yield* Assert.includes(tdMessages, "attempt teardown secondary boom")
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

    Spec.test("scopes .only after --filter/--tag and skips", () =>
      Effect.gen(function*() {
        const alpha = Spec.test("alpha focused", () => Assert.isTrue(true)).pipe(Spec.only, Spec.tag("unit"))
        const beta = Spec.test("beta normal", () => Assert.isTrue(true)).pipe(Spec.tag("e2e"))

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
      })),

    Spec.test("supports --help/-h, --list, --bail/-x, --replay, multi-value flags, and strict CLI value parsing", () =>
      Effect.gen(function*() {
        // 1. parseArgs: --help / -h, --list, --bail / -x, --replay
        yield* Assert.equal(Runner.parseArgs(["--help"]), { json: false, errors: [], help: true })
        yield* Assert.equal(Runner.parseArgs(["-h"]), { json: false, errors: [], help: true })
        yield* Assert.equal(Runner.parseArgs(["--list"]), { json: false, errors: [], list: true })
        yield* Assert.equal(Runner.parseArgs(["--bail"]), { json: false, errors: [], bail: true })
        yield* Assert.equal(Runner.parseArgs(["-x"]), { json: false, errors: [], bail: true })
        yield* Assert.equal(Runner.parseArgs(["--replay", "tok-1"]), {
          json: false,
          errors: [],
          replay: "tok-1"
        })
        yield* Assert.equal(Runner.parseArgs(["--replay=tok-2"]), {
          json: false,
          errors: [],
          replay: "tok-2"
        })

        // 2. Single occurrence stays string; 2+ occurrences become ReadonlyArray<string>
        const singleMulti = Runner.parseArgs(["-f", "alpha", "-t", "unit"])
        yield* Assert.strictEqual(singleMulti.filter, "alpha")
        yield* Assert.strictEqual(singleMulti.tag, "unit")
        yield* Assert.equal(singleMulti.errors, [])

        const repeated = Runner.parseArgs([
          "-f",
          "alpha",
          "--filter=beta",
          "-t",
          "unit",
          "--tag=smoke"
        ])
        yield* Assert.equal(repeated.filter, ["alpha", "beta"])
        yield* Assert.equal(repeated.tag, ["unit", "smoke"])
        yield* Assert.equal(repeated.errors, [])

        // 3. Short flags are NOT swallowed as values; negative numeric --seed still parses
        const shortFlagNotSwallowed = Runner.parseArgs(["--filter", "-t", "smoke", "-f", "-x", "--seed", "-42"])
        yield* Assert.strictEqual(shortFlagNotSwallowed.errors.length, 2)
        yield* Assert.strictEqual(shortFlagNotSwallowed.tag, "smoke")
        yield* Assert.strictEqual(shortFlagNotSwallowed.bail, true)
        yield* Assert.strictEqual(shortFlagNotSwallowed.seed, -42)
        yield* Assert.isUndefined(shortFlagNotSwallowed.filter)

        // 4. Empty inline values fail validation cleanly
        const emptyInline = Runner.parseArgs([
          "--artifacts-dir=",
          "--filter=",
          "--tag=",
          "--replay="
        ])
        yield* Assert.strictEqual(emptyInline.errors.length, 4)
        yield* Assert.isUndefined(emptyInline.artifactsDir)
        yield* Assert.isUndefined(emptyInline.filter)
        yield* Assert.isUndefined(emptyInline.tag)
        yield* Assert.isUndefined(emptyInline.replay)

        // 5. Runner.list and runCli (--help, --list, --list --json) never build harnesses or run tests
        let listHarnessBuilds = 0
        const guardedHarness = Harness.run(
          "test/cli/never-build-on-list",
          Layer.effect(
            SharedTag,
            Effect.sync(() => {
              listHarnessBuilds += 1
              return { buildId: listHarnessBuilds }
            })
          )
        )
        const listSpec = Spec.merge([
          Spec.test("alpha unit", () => Effect.flatMap(SharedTag, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)).pipe(
            Spec.tag("unit")
          ),
          Spec.test("beta smoke", () => Effect.flatMap(SharedTag, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)).pipe(
            Spec.tag("smoke")
          ),
          Spec.test("gamma slow", () => Effect.flatMap(SharedTag, (s) => Assert.isDefined(s)).pipe(Effect.asVoid)).pipe(
            Spec.tag("slow"),
            Spec.skip("deferred")
          )
        ]).pipe(
          Spec.provide(guardedHarness),
          Spec.matrix(
            {
              p1: Harness.run("test/cli/p1", Layer.empty),
              p2: Harness.run("test/cli/p2", Layer.empty),
              p3: Harness.run("test/cli/p3", Layer.empty)
            },
            { tagPrefix: "env" }
          )
        )

        const listPlan = Runner.plan({ specs: listSpec })

        // Multi-value OR filtering via Runner.list
        const listedOr = Runner.list(listPlan, {
          filter: ["[p1] > alpha", "[p3] > gamma"],
          tag: ["unit", "slow"]
        })
        yield* Assert.strictEqual(listHarnessBuilds, 0)
        yield* Assert.strictEqual(listedOr.preRunFailures.length, 0)
        yield* Assert.strictEqual(listedOr.total, 2)
        yield* Assert.strictEqual(listedOr.skipped, 1)

        const runCliCaptured = Effect.fnUntraced(
          function*(argv: ReadonlyArray<string>) {
            yield* Runner.runCli(listPlan, { argv, setExitCode: false })
            const lines = yield* TestConsole.logLines
            return lines.map(String).join("\n")
          },
          Effect.provide(TestConsole.layer)
        )

        const helpLogs = yield* runCliCaptured(["-h"])
        const listLogs = yield* runCliCaptured(["--list", "-t", "env:p1", "-f", "alpha", "-f", "gamma"])
        const listJsonLogs = yield* runCliCaptured(["--list", "--json", "-f", "[p1]", "-t", "unit", "-t", "smoke"])
        const listNoMatchLogs = yield* runCliCaptured(["--list", "-f", "does-not-match"])

        yield* Assert.strictEqual(listHarnessBuilds, 0)
        yield* Assert.strictEqual(helpLogs, Runner.formatHelp())
        yield* Assert.includes(listLogs, "alpha unit")
        yield* Assert.includes(listLogs, "gamma slow")
        yield* Assert.includes(listLogs, "Listed 2 test(s) (1 skipped)")
        yield* Assert.strictEqual(listNoMatchLogs, "No tests matched.")

        const decodedList = yield* Assert.decodes(Schema.fromJsonString(Runner.ListReport), listJsonLogs)
        yield* Assert.strictEqual(decodedList.total, 2)
        yield* Assert.strictEqual(decodedList.skipped, 0)

        // 6. Runtime multi-value OR semantics on Runner.run
        const multiRunReport = yield* Runner.run(listPlan, {
          filter: ["alpha", "beta"],
          tag: ["env:p1", "env:p3"]
        }).pipe(Effect.provide(Reporter.silent))
        yield* Assert.strictEqual(multiRunReport.passed, 4)
        yield* Assert.equal(
          multiRunReport.results.map((r) => r.path.join(" > ")),
          ["[p1] > alpha unit", "[p1] > beta smoke", "[p3] > alpha unit", "[p3] > beta smoke"]
        )

        // 7. --bail / -x stops scheduling subsequent tests and matrix branches (without building branch 2's run harness)
        const bailExecuted: Array<string> = []
        let branch2Built = false
        const bailPlan = Runner.plan({
          specs: Spec.suite("bail-seq", [
            Spec.test("first fails", () =>
              Effect.sync(() => {
                bailExecuted.push("first")
              }).pipe(Effect.andThen(Assert.fail("stop now")))),
            Spec.test("second skipped by bail", () =>
              Effect.sync(() => {
                bailExecuted.push("second")
              }).pipe(Effect.andThen(Assert.isTrue(true)))),
            Spec.test("third skipped by bail", () =>
              Effect.sync(() => {
                bailExecuted.push("third")
              }).pipe(Effect.andThen(Assert.isTrue(true))))
          ]).pipe(
            Spec.sequential,
            Spec.matrix({
              b1: Harness.run("test/bail/b1", Layer.empty),
              b2: Harness.run(
                "test/bail/b2",
                Layer.effectDiscard(
                  Effect.sync(() => {
                    branch2Built = true
                  })
                )
              )
            })
          )
        })
        const bailReport = yield* Runner.runCli(bailPlan, {
          argv: ["-x"],
          reporter: Reporter.silent,
          setExitCode: false
        })
        yield* Assert.strictEqual(bailReport.failed, 1)
        yield* Assert.strictEqual(bailReport.passed, 0)
        yield* Assert.equal(bailExecuted, ["first"])
        yield* Assert.isFalse(branch2Built)

        // 8. --replay <token> reproduces a PropertyFalsified failure directly
        const BoundPair = Schema.Struct({
          a: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 }))),
          b: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 })))
        })
        const replayedInputs: Array<readonly [number, number]> = []
        const makePropPlan = () =>
          Runner.plan({
            specs: [
              Spec.prop(
                "bound check",
                [BoundPair],
                (pair) =>
                  Effect.sync(() => {
                    replayedInputs.push([pair.a, pair.b])
                  }).pipe(Effect.andThen(Assert.lte(pair.a + pair.b, 20))),
                { runs: 80, seed: 123 }
              )
            ]
          })

        const initialProp = yield* Runner.run(makePropPlan()).pipe(Effect.provide(Reporter.silent))
        const initFail = initialProp.results[0]?.failure
        yield* Assert.strictEqual(initFail?._tag, "PropertyFalsified")
        const replayToken = initFail?._tag === "PropertyFalsified" ? initFail.replay : undefined
        const token = yield* Assert.isDefined(replayToken)

        replayedInputs.length = 0
        const replayReport = yield* Runner.runCli(makePropPlan(), {
          argv: ["--replay", token],
          reporter: Reporter.silent,
          setExitCode: false
        })
        yield* Assert.strictEqual(replayReport.failed, 1)
        const replayFail = replayReport.results[0]?.failure
        yield* Assert.strictEqual(replayFail?._tag, "PropertyFalsified")
        if (replayFail?._tag === "PropertyFalsified") {
          yield* Assert.strictEqual(replayFail.replay, token)
          yield* Assert.strictEqual(replayFail.runs, 1)
        }
        yield* Assert.gt(replayedInputs.length, 0)
        yield* Assert.gt(replayedInputs[0][0] + replayedInputs[0][1], 20)
      })),

    Spec.test("formats -0 vs 0 in Assert.strictEqual and records Assert.all checks and [defect] tags", () =>
      Effect.gen(function*() {
        const negZeroErr = yield* Assert.strictEqual(-0, 0).pipe(
          Assert.effectFailsWithTag("AssertionFailure")
        )
        yield* Assert.strictEqual(negZeroErr.actual, "-0")
        yield* Assert.strictEqual(negZeroErr.expected, "0")
        yield* Assert.includes(negZeroErr.message, "Expected: 0")
        yield* Assert.includes(negZeroErr.message, "Actual:   -0")

        // Assert.all records a check even when child effects do not call Assert.* directly
        const nonVacuousAll = Spec.test("Assert.all satisfies anti-vacuity", () => Assert.all(Effect.void))
        const defectAll = Spec.test("Assert.all prefixes defects with [defect]", () =>
          Assert.all(
            Assert.isTrue(true),
            Effect.die(new Error("all-defect-boom"))
          ))

        const report = yield* runSubPlan([nonVacuousAll, defectAll])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.gte(report.results[0]?.assertionCount ?? 0, 1)

        const defectFail = report.results[1]?.failure
        yield* Assert.strictEqual(defectFail?._tag, "AssertionFailure")
        if (defectFail?._tag === "AssertionFailure") {
          yield* Assert.includes(defectFail.actual, "[defect]")
          yield* Assert.includes(defectFail.actual, "all-defect-boom")
        }
      })),

    Spec.test("applies SuiteOptions retrySchedule, allowZeroAssertionsReason, detectLeakedFibers, and dual Spec.tag", () =>
      Effect.gen(function*() {
        let retryCount = 0
        const retrySuite = Spec.suite(
          "suite-opts-retry",
          [
            Spec.test("recovers on second try", () =>
              Effect.gen(function*() {
                retryCount += 1
                if (retryCount === 1) return yield* Assert.fail("transient suite retry")
                yield* Assert.isTrue(true)
              }))
          ],
          { retrySchedule: Schedule.recurs(1) }
        )

        const zeroAssertSuite = Spec.suite(
          "suite-opts-zero",
          [Spec.test("smoke without assertions", () => Effect.void)],
          {
            allowZeroAssertions: true,
            allowZeroAssertionsReason: "suite-level smoke"
          }
        )

        const leakGate = yield* Deferred.make<void>()
        const noLeakSuite = Spec.suite(
          "suite-opts-leak",
          [
            Spec.test("allows detached fiber when disabled", () =>
              Effect.gen(function*() {
                yield* Effect.forkDetach(Deferred.await(leakGate))
                yield* Assert.isTrue(true)
              }))
          ],
          { detectLeakedFibers: false }
        )

        const taggedFirst = Spec.tag(Spec.test("data-first tag", () => Assert.isTrue(true)), "dual-first")
        const taggedLast = Spec.test("data-last tag", () => Assert.isTrue(true)).pipe(Spec.tag("dual-last"))

        const report = yield* runSubPlan([retrySuite, zeroAssertSuite, noLeakSuite, taggedFirst, taggedLast])
        yield* Deferred.succeed(leakGate, undefined)

        yield* Assert.strictEqual(report.passed, 5)
        yield* Assert.strictEqual(report.failed, 0)
        yield* Assert.strictEqual(report.results[0]?.attempts, 2)
        yield* Assert.strictEqual(report.results[1]?.zeroAssertionsReason, "suite-level smoke")
        yield* Assert.includes(report.results[3]?.tags ?? [], "dual-first")
        yield* Assert.includes(report.results[4]?.tags ?? [], "dual-last")
      })),

    Spec.test("renders HarnessBuilt, HarnessFailed, single-line BLCK, seed, and No tests matched in Reporter.terminal", () =>
      Effect.gen(function*() {
        const okRun = Harness.run("rep/ok-run", Layer.succeed(SharedTag, { buildId: 1 }))
        const badRun = Harness.run(
          "rep/bad-run",
          Layer.effect(DependentTag, Effect.fail(new Error("first boom line\nsecond detail line")))
        )

        const okSpec = Spec.test("uses ok run", () =>
          Effect.flatMap(SharedTag, (s) => Assert.strictEqual(s.buildId, 1))).pipe(Spec.provide(okRun))

        const badSpec = Spec.suite("uses bad run", [
          Spec.test("first blocked", () =>
            Effect.flatMap(DependentTag, (d) => Assert.isDefined(d)).pipe(Effect.asVoid)),
          Spec.test("second blocked", () =>
            Effect.flatMap(DependentTag, (d) => Assert.isDefined(d)).pipe(Effect.asVoid))
        ]).pipe(Spec.provide(badRun), Spec.sequential)

        const plan = Runner.plan({ specs: [okSpec, badSpec] })

        const { errText, logText } = yield* Effect.gen(function*() {
          yield* Runner.run(plan, { seed: 777 }).pipe(Effect.provide(Reporter.terminal))
          const logs = yield* TestConsole.logLines
          const errs = yield* TestConsole.errorLines
          return {
            logText: logs.map(String).join("\n"),
            errText: errs.map(String).join("\n")
          }
        }).pipe(Effect.provide(TestConsole.layer))

        const emptyLogText = yield* Effect.gen(function*() {
          yield* Runner.run(plan, { filter: "never-matches-anything-xyz" }).pipe(Effect.provide(Reporter.terminal))
          const emptyLogs = yield* TestConsole.logLines
          return emptyLogs.map(String).join("\n")
        }).pipe(Effect.provide(TestConsole.layer))

        yield* Assert.includes(logText, "READY rep/ok-run [run]")
        yield* Assert.includes(errText, "HARNESS FAIL rep/bad-run [run]")
        const blckLines = logText.split("\n").filter((line) => line.includes("BLCK "))
        yield* Assert.strictEqual(blckLines.length, 2)
        for (const line of blckLines) {
          yield* Assert.isFalse(line.includes("second detail line"))
        }
        yield* Assert.includes(errText, ", seed=777")
        yield* Assert.includes(emptyLogText, "No tests matched.")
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
          buildTimeout: "600 millis",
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
      })),

    Spec.test("short-circuits downstream harness build on AppServer crash with HarnessCrashed and captures failure-server-logs.txt on downstream failures", () =>
      Effect.gen(function*() {
        const crashingScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('crash-during-downstream'); process.exit(9); }, 80);",
          "});"
        ].join(" ")

        const crashServer = ServerHarness.command("test/downstream-crash-server", {
          command: process.execPath,
          args: ["-e", crashingScript],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const slowDownstream = Harness.attempt(
          "test/slow-downstream",
          Layer.effect(
            DependentTag,
            Effect.sleep("5 seconds").pipe(Effect.as(DependentTag.of({ fromShared: 1 })))
          )
        )

        const crashDuringBuildSpec = Spec.given("server", crashServer, [
          Spec.given("slow downstream", slowDownstream, [
            Spec.test("aborts downstream build immediately on crash", () =>
              Effect.flatMap(DependentTag, (d) => Assert.strictEqual(d.fromShared, 1)))
          ])
        ]).pipe(Spec.timeout("5 seconds"), Spec.artifacts("on-failure"))

        const healthyScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const healthyServer = ServerHarness.command("test/downstream-fail-logs-server", {
          command: process.execPath,
          args: ["-e", healthyScript],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const failingDownstream = Harness.attempt(
          "test/failing-downstream",
          Layer.effect(
            Engine,
            Effect.flatMap(ServerHarness.AppServer, () => Effect.fail(new DomainFailure({ code: 502 })))
          )
        )

        const downstreamFailSpec = Spec.given("healthy server", healthyServer, [
          Spec.given("failing downstream", failingDownstream, [
            Spec.test("captures server logs on downstream build failure", () =>
              Effect.flatMap(Engine, (e) => Assert.isDefined(e)).pipe(Effect.asVoid))
          ])
        ]).pipe(Spec.artifacts("on-failure"))

        const report = yield* runSubPlan([crashDuringBuildSpec, downstreamFailSpec])
        yield* Assert.strictEqual(report.failed, 2)
        yield* Assert.strictEqual(report.blocked, 0)

        const crashRes = report.results[0]
        yield* Assert.strictEqual(crashRes?.failure?._tag, "HarnessCrashed")
        yield* Assert.includes(crashRes?.failure?.message ?? "", "crash-during-downstream")
        yield* Assert.lt(crashRes?.durationMs ?? 9999, 2500)
        yield* Assert.includes((crashRes?.artifacts ?? []).map((a) => a.name), "failure-server-logs.txt")

        const failRes = report.results[1]
        yield* Assert.strictEqual(failRes?.failure?._tag, "HarnessBuildFailure")
        yield* Assert.includes((failRes?.artifacts ?? []).map((a) => a.name), "failure-server-logs.txt")
      }))
  ])
])
