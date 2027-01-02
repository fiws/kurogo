import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import {
  Cause,
  Console,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Stream
} from "effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { Rpc, type RpcClient, type RpcClientError, RpcGroup } from "effect/rpc"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"
import { AppServer, Fixture, Reporter, Runner, Spec } from "kurogo/testing"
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
  specs: ReadonlyArray<Spec.Spec<never, Fixture.ClockMode>>,
  options?: Runner.RunOptions
): Effect.Effect<Reporter.RunReport> =>
  Runner.run(Runner.plan({ specs }), options).pipe(
    Effect.provide(Reporter.silent)
  )

const runNodeSubPlan = (
  specs: ReadonlyArray<Spec.Spec<NodeServices.NodeServices, Fixture.ClockMode>>,
  options?: Runner.RunOptions
): Effect.Effect<Reporter.RunReport> =>
  Runner.run(Runner.plan({ specs }), options).pipe(
    Effect.provide(Reporter.silent),
    Effect.provide(NodeServices.layer)
  )

export const runnerSelfSpec = Spec.suite("kurogo/testing runner kernel", [
  Spec.suite("five-tier Fixture lifecycles, MemoMap sharing & retry isolation", [
    Spec.test("shares run/suite fixtures, preserves test across retries, rebuilds attempt on retry, and tears down LIFO", () =>
      Effect.gen(function*() {
        let runBuilds = 0
        let suiteBuilds = 0
        let testBuilds = 0
        let attemptBuilds = 0
        const closeOrder: Array<string> = []

        class SuiteToken extends Context.Service<SuiteToken, number>()("pilot/lifecycle/SuiteToken") {}
        class TestToken extends Context.Service<TestToken, number>()("pilot/lifecycle/TestToken") {}
        class AttemptToken extends Context.Service<AttemptToken, number>()("pilot/lifecycle/AttemptToken") {}

        const runHarness = Fixture.worker(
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
        const inner = Spec.suite("suite-a", [
          Spec.test("retries via Schedule with fresh attempt fixture and preserved test fixture", () =>
            Effect.gen(function*() {
              const shared = yield* SharedTag
              const s = yield* SuiteToken
              const t = yield* TestToken
              const a = yield* AttemptToken
              flakyRuns += 1
              Assert.strictEquals(shared.buildId, 1)
              Assert.strictEquals(s, 1)
              Assert.strictEquals(t, 1)
              if (flakyRuns === 1) {
                Assert.strictEquals(a, 1)
                return Assert.fail("transient failure on attempt 1")
              }
              Assert.strictEquals(a, 2)
            })).pipe(Spec.retry(Schedule.spaced("10 millis").pipe(Schedule.upTo({ times: 1 })))),

          Spec.test("shares run & suite fixtures with sibling test", () =>
            Effect.gen(function*() {
              const shared = yield* SharedTag
              const s = yield* SuiteToken
              Assert.strictEquals(shared.buildId, 1)
              Assert.strictEquals(s, 1)
            }))
        ]).pipe(
          Spec.provideEach(
            Layer.effect(
              AttemptToken,
              Effect.acquireRelease(
                Effect.sync(() => ++attemptBuilds),
                (n) =>
                  Effect.sync(() => {
                    closeOrder.push(`attempt:${n}`)
                  })
              )
            )
          ),
          Spec.provideEach(
            Layer.effect(
              TestToken,
              Effect.acquireRelease(
                Effect.sync(() => ++testBuilds),
                (n) =>
                  Effect.sync(() => {
                    closeOrder.push(`test:${n}`)
                  })
              )
            ),
            { freshOnRetry: false }
          ),
          Spec.provideShared(
            Layer.effect(
              SuiteToken,
              Effect.acquireRelease(
                Effect.sync(() => ++suiteBuilds),
                (n) =>
                  Effect.sync(() => {
                    closeOrder.push(`suite:${n}`)
                  })
              )
            )
          ),
          Spec.provide(runHarness),
          Spec.sequential
        )

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 2)
        Assert.strictEquals(report.failed, 0)
        Assert.strictEquals(report.results[0]?.attempts, 2)
        Assert.strictEquals(runBuilds, 1)
        Assert.strictEquals(suiteBuilds, 1)
        Assert.strictEquals(testBuilds, 2)
        Assert.strictEquals(attemptBuilds, 3)
        Assert.equals(closeOrder, [
          "attempt:1",
          "attempt:2",
          "test:1",
          "attempt:3",
          "test:2",
          "suite:1",
          "run:1"
        ])
      })),

    Spec.test("supports Fixture.provideMerge across run -> suite tiers and dependent suite-tier Spec.provideShared", () =>
      Effect.gen(function*() {
        class DerivedSuite extends Context.Service<DerivedSuite, number>()("pilot/merge/DerivedSuite") {}

        const runShared = Fixture.worker("test/merge/run", Layer.succeed(SharedTag, { buildId: 77 }))
        const suiteDependent = Fixture.suite(
          "test/merge/suite",
          Layer.effect(
            DependentTag,
            Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId * 2 }))
          )
        )
        const merged = suiteDependent.pipe(Fixture.provideMerge(runShared))

        const inner = Spec.test("reads both upstream and downstream from provideMerge", () =>
          Effect.gen(function*() {
            const s = yield* SharedTag
            const d = yield* DependentTag
            Assert.strictEquals(s.buildId, 77)
            Assert.strictEquals(d.fromShared, 154)
          })).pipe(Spec.provide(merged))

        const nested = Spec.suite("outer-run", [
          Spec.suite("inner-suite", [
            Spec.test("dependent suite-tier fixture receives outer run service", () =>
              Effect.gen(function*() {
                Assert.strictEquals(yield* DerivedSuite, 78)
              }))
          ]).pipe(
            Spec.provideShared(Layer.effect(DerivedSuite, Effect.map(SharedTag, (s) => s.buildId + 1)))
          )
        ]).pipe(Spec.provide(runShared))

        const report = yield* runSubPlan([inner, nested])
        Assert.strictEquals(report.passed, 2)
        Assert.strictEquals(report.failed, 0)
      })),

    Spec.test("supports nested Spec.provideEach branching, side-effect setup, and stacked Spec.provide", () =>
      Effect.gen(function*() {
        let suiteEffectRuns = 0
        let attemptEffectRuns = 0

        class BaseValue extends Context.Service<BaseValue, number>()("pilot/branch/BaseValue") {}
        class Doubled extends Context.Service<Doubled, number>()("pilot/branch/Doubled") {}
        class Tripled extends Context.Service<Tripled, number>()("pilot/branch/Tripled") {}

        const tree = Spec.suite("base 10", [
          Spec.suite("doubled branch", [
            Spec.test("yields 20", () =>
              Effect.gen(function*() {
                Assert.strictEquals(yield* BaseValue, 10)
                Assert.strictEquals(yield* Doubled, 20)
              }))
          ]).pipe(Spec.provideEach(Layer.effect(Doubled, Effect.map(BaseValue, (n) => n * 2)))),
          Spec.suite("tripled branch", [
            Spec.test("yields 30", () =>
              Effect.gen(function*() {
                Assert.strictEquals(yield* BaseValue, 10)
                Assert.strictEquals(yield* Tripled, 30)
              }))
          ]).pipe(Spec.provideEach(Layer.effect(Tripled, Effect.map(BaseValue, (n) => n * 3))))
        ]).pipe(Spec.provideEach(Layer.succeed(BaseValue, 10)))

        const sideEffectTree = Spec.suite("suite side-effect", [
          Spec.suite("attempt side-effect", [
            Spec.testSync("t1", () => Assert.strictEquals(suiteEffectRuns, 1)),
            Spec.testSync("t2", () => Assert.strictEquals(suiteEffectRuns, 1))
          ]).pipe(
            Spec.beforeEach(
              Effect.sync(() => {
                attemptEffectRuns += 1
              })
            )
          )
        ]).pipe(
          Spec.beforeAll(
            Effect.sync(() => {
              suiteEffectRuns += 1
            })
          ),
          Spec.sequential
        )

        const runShared = Fixture.worker("test/tuple/run", Layer.succeed(SharedTag, { buildId: 12 }))
        const suiteDep = Fixture.suite(
          "test/tuple/suite",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => ({ fromShared: s.buildId * 3 })))
        )
        const tupleTree = Spec.suite("combined", [
          Spec.test("wires outer-to-inner under one suite path segment", () =>
            Effect.gen(function*() {
              const s = yield* SharedTag
              const d = yield* DependentTag
              Assert.strictEquals(s.buildId, 12)
              Assert.strictEquals(d.fromShared, 36)
            }))
        ]).pipe(Spec.provide(suiteDep), Spec.provide(runShared))

        const report = yield* runSubPlan([tree, sideEffectTree, tupleTree])
        Assert.strictEquals(report.passed, 5)
        Assert.strictEquals(suiteEffectRuns, 1)
        Assert.strictEquals(attemptEffectRuns, 2)
        const tupleResult = report.results.find((r) => r.name === "wires outer-to-inner under one suite path segment")
        Assert.equals(tupleResult?.path, ["combined", "wires outer-to-inner under one suite path segment"])
      })),

    Spec.test("preserves typed FixtureBuildFailure, enforces buildTimeout, and marks dependents BlockedByFixture", () =>
      Effect.gen(function*() {
        let buildAttempts = 0
        const brokenRun = Fixture.worker(
          "test/broken-run",
          Layer.effect(
            SharedTag,
            Effect.suspend(() => {
              buildAttempts += 1
              return Effect.fail(new DomainFailure({ code: 503 }))
            })
          )
        )

        const slowBuild = Fixture.worker(
          "test/slow-build",
          Layer.effect(
            DependentTag,
            Effect.sleep("5 seconds").pipe(Effect.as({ fromShared: 1 }))
          ),
          { buildTimeout: "60 millis" }
        )

        const brokenSpec = Spec.suite("depends on broken run", [
          Spec.test("t1", () => Effect.map(SharedTag, (s) => Assert.defined(s))),
          Spec.test("t2", () => Effect.map(SharedTag, (s) => Assert.defined(s)))
        ]).pipe(Spec.provide(brokenRun), Spec.sequential)

        const slowSpec = Spec.test("slow harness", () => Effect.map(DependentTag, (d) => Assert.defined(d))).pipe(
          Spec.provide(slowBuild)
        )

        const report = yield* runSubPlan([brokenSpec, slowSpec])
        Assert.strictEquals(buildAttempts, 1)
        Assert.strictEquals(report.blocked, 3)
        Assert.strictEquals(report.results[0]?.failure?._tag, "FixtureBuildFailure")
        Assert.strictEquals(report.results[1]?.failure?._tag, "BlockedByFixture")
        Assert.strictEquals(report.results[2]?.failure?._tag, "FixtureBuildFailure")
        Assert.includes(report.results[2]?.failure?.message ?? "", "timed out")
      })),

    Spec.test("enforces ResourceCapacity permits and subtree Spec.concurrency without burning test body timeouts", () =>
      Effect.gen(function*() {
        let activePool = 0
        let maxPool = 0

        // 4 tests x 60ms with 1 permit = 240ms total wall time > 120ms body timeout!
        // Only passes if timeout starts AFTER permit acquisition.
        const bounded = Fixture.worker(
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
                Assert.lessThanOrEqualTo(maxPool, 1)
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
                Assert.lessThanOrEqualTo(maxSubtree, 2)
              }))
          )
        ).pipe(Spec.concurrency(2))

        const report = yield* runSubPlan([poolSpec, subtreeSpec], { concurrency: 8 })
        Assert.strictEquals(report.passed, 8)
        Assert.strictEquals(maxPool, 1)
        Assert.strictEquals(maxSubtree, 2)
      })),

    Spec.test("closes run-tier scopes cleanly with interrupt Exit when Runner.stream is interrupted early", () =>
      Effect.gen(function*() {
        let runBuilt = false
        let closeExitInterrupted = false
        const closedDeferred = yield* Deferred.make<void>()

        const runHarness = Fixture.worker(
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
              Spec.test("t1", () => Effect.map(SharedTag, (s) => Assert.strictEquals(s.buildId, 1))),
              Spec.test("t2", () => Effect.sleep("5 seconds"))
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
          orElse: () => Effect.sync(() => Assert.fail("runHarness finalizer did not run on stream cancellation"))
        }))
        Assert.isTrue(runBuilt)
        Assert.isTrue(closeExitInterrupted)
      })),

    Spec.test("isolates distinct inline Spec.provideShared fixtures with identical tier, label, and value type", () =>
      Effect.gen(function*() {
        class First extends Context.Service<First, string>()("pilot/same-label/First") {}
        class Second extends Context.Service<Second, string>()("pilot/same-label/Second") {}

        const inner = Spec.suite("SameName", [
          Spec.suite("SameName", [
            Spec.test("reads both distinct values cleanly", () =>
              Effect.gen(function*() {
                const a = yield* First
                const b = yield* Second
                Assert.strictEquals(a, "first")
                Assert.strictEquals(b, "second")
              }))
          ]).pipe(Spec.provideShared(Layer.succeed(Second, "second"), { label: "SameName" }))
        ]).pipe(Spec.provideShared(Layer.succeed(First, "first"), { label: "SameName" }))

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
      })),

    Spec.test("downgrades upstream TestClock in Fixture.bridgeLiveClock and prevents narrower-tier leaks into wider upstreams", () =>
      Effect.gen(function*() {
        let seenLiveClockInRunUpstream = false
        const runUpstream = Fixture.worker(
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

        const attemptConsumer = Fixture.attempt(
          "test/attempt-with-run-upstream",
          Layer.effect(
            DependentTag,
            Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId }))
          )
        ).pipe(Fixture.provide(runUpstream))

        // Composite harness wrapping TestClock upstream, then bridged via Fixture.bridgeLiveClock
        const compositeClock = Fixture.attempt(
          "test/composite-virtual",
          Layer.succeed(Engine, { name: "virtual-svc" })
        ).pipe(Fixture.provideMerge(Fixture.testClock()))
        const bridgedComposite = Fixture.bridgeLiveClock(compositeClock)

        const inner = Spec.test("composite bridged clock + wider upstream", () =>
          Effect.gen(function*() {
            const dep = yield* DependentTag
            const eng = yield* Engine
            Assert.strictEquals(dep.fromShared, 101)
            Assert.strictEquals(eng.name, "virtual-svc")
          })).pipe(
            Spec.provide(attemptConsumer),
            Spec.provide(bridgedComposite)
          )

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
        Assert.isTrue(seenLiveClockInRunUpstream)
      })),

    Spec.test("isolates reused Layer objects across tiers and across outside/inside Spec.matrix", () =>
      Effect.gen(function*() {
        let builds = 0
        const sharedLayer = Layer.effect(
          SharedTag,
          Effect.sync(() => ({ buildId: ++builds }))
        )
        const runH = Fixture.worker("test/reuse-layer/run", sharedLayer)
        const attemptH = Fixture.attempt("test/reuse-layer/attempt", sharedLayer)

        const derivedLayer = Layer.effect(
          DependentTag,
          Effect.map(Engine, (e) => DependentTag.of({ fromShared: e.name.length }))
        )
        const derivedH = Fixture.worker("test/reuse-layer/derived", derivedLayer)
        const engDefault = Fixture.worker("test/reuse-layer/eng-default", Layer.succeed(Engine, { name: "x" }))
        const engAlpha = Fixture.worker("test/reuse-layer/eng-alpha", Layer.succeed(Engine, { name: "alpha" }))
        const engBeta = Fixture.worker("test/reuse-layer/eng-beta", Layer.succeed(Engine, { name: "beta-two" }))

        const seenDerived: Array<number> = []
        const t1 = Spec.test("run build", () => Effect.map(SharedTag, (s) => Assert.strictEquals(s.buildId, 1)))
          .pipe(Spec.provide(runH))
        const t2 = Spec.test("attempt rebuilds same Layer", () =>
          Effect.map(SharedTag, (s) => Assert.greaterThan(s.buildId, 1))).pipe(Spec.provide(attemptH))
        const t3 = Spec.test("outside matrix", () =>
          Effect.map(DependentTag, (d) => {
            seenDerived.push(d.fromShared)
            Assert.strictEquals(d.fromShared, 1)
          })).pipe(
            Spec.provide(derivedH),
            Spec.provide(engDefault)
          )
        const t4 = Spec.test("inside matrix", () =>
          Effect.map(DependentTag, (d) => {
            seenDerived.push(d.fromShared)
            Assert.greaterThan(d.fromShared, 1)
          })).pipe(
            Spec.provide(derivedH),
            Spec.matrix({ a: engAlpha, b: engBeta })
          )

        const report = yield* runSubPlan([Spec.suite("layer-iso", [t1, t2, t3, t4]).pipe(Spec.sequential)])
        Assert.strictEquals(report.passed, 5)
        Assert.equals(seenDerived, [1, 5, 8])
      })),

    Spec.test("preserves callSite in AssertionFailure and respects Fixture.override capacity", () =>
      Effect.gen(function*() {
        const failReport = yield* runSubPlan([
          Spec.testSync("fails with call site", () => Assert.strictEquals(1, 2))
        ])
        const failure = failReport.results[0]?.failure
        Assert.hasTag(failure, "AssertionFailure")
        Assert.defined(failure.callSite)
        Assert.includes(failure.callSite, "runner-self.spec.ts")

        // Verify Fixture.override capacity removes upstream Exclusive throttling
        const realDb = Fixture.worker("test/cap-override/db", Layer.succeed(SharedTag, { buildId: 1 }), {
          capacity: { _tag: "Exclusive" }
        })
        const repo = Fixture.attempt(
          "test/cap-override/repo",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId })))
        ).pipe(Fixture.provide(realDb))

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
              Assert.isTrue(true)
            })).pipe(Spec.provide(repo))

        const plan = Runner.plan({
          specs: Spec.merge([makeConcurrentTest("c1"), makeConcurrentTest("c2"), makeConcurrentTest("c3")]).pipe(
            Spec.override(
              Fixture.override(realDb, Layer.succeed(SharedTag, { buildId: 2 }), {
                capacity: { _tag: "Unbounded" }
              })
            )
          )
        })
        const report = yield* Runner.run(plan, { concurrency: 3 }).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(report.passed, 3)
        Assert.greaterThan(maxActive, 1)
      })),

    Spec.test("builds chained Fixture.provide outer-first, avoids leaking non-merged upstreams, and preserves cross-tier provideMerge buckets", () =>
      Effect.gen(function*() {
        const db = Fixture.worker("test/chain/db", Layer.succeed(SharedTag, { buildId: 11 }))
        const cache = Fixture.suite(
          "test/chain/cache",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId * 3 })))
        )
        const app = Fixture.attempt(
          "test/chain/app",
          Layer.effect(Engine, Effect.map(DependentTag, (d) => ({ name: `dep-${d.fromShared}` })))
        )
        // Outer `db` must build BEFORE inner `cache`, matching Layer.provide order!
        const chained = app.pipe(Fixture.provide(cache), Fixture.provide(db))

        // Cross-tier provideMerge: outer attempt harness re-exporting run-tier `db`,
        // followed by inner suite-tier `cache` consuming `SharedTag` at suite tier!
        const attemptHelper = Fixture.attempt("test/chain/helper", Layer.succeed(Engine, { name: "helper" }))
        const mergedOuter = attemptHelper.pipe(Fixture.provideMerge(db))

        const t1 = Spec.test("chained provide order without leaking non-merged upstreams", () =>
          Effect.gen(function*() {
            const eng = yield* Engine
            Assert.strictEquals(eng.name, "dep-33")
            Assert.isNone(yield* Effect.serviceOption(SharedTag))
            Assert.isNone(yield* Effect.serviceOption(DependentTag))
          })).pipe(Spec.provide(chained))

        const t2 = Spec.suite("merged-outer", [
          Spec.suite("inner-suite-cache", [
            Spec.test("inner suite consumes run-tier service merged by outer attempt fixture", () =>
              Effect.gen(function*() {
                const dep = yield* DependentTag
                const eng = yield* Engine
                Assert.strictEquals(dep.fromShared, 33)
                Assert.strictEquals(eng.name, "helper")
              }))
          ]).pipe(Spec.provide(cache))
        ]).pipe(Spec.provide(mergedOuter))

        const report = yield* runSubPlan([t1, t2])
        Assert.strictEquals(report.passed, 2)
      })),

    Spec.test("separates provide vs provideMerge cache keys, distinct-upstream MemoMaps, and cross-tier lexical shadowing", () =>
      Effect.gen(function*() {
        const db1 = Fixture.worker("test/iso/db1", Layer.succeed(SharedTag, { buildId: 10 }))
        const db2 = Fixture.worker("test/iso/db2", Layer.succeed(SharedTag, { buildId: 20 }))
        const cache = Fixture.worker(
          "test/iso/cache",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId + 1 })))
        )

        const cacheOnly = cache.pipe(Fixture.provide(db1))
        const cacheAndDb = cache.pipe(Fixture.provideMerge(db1))
        const cacheWithDb2 = cache.pipe(Fixture.provide(db2))

        const t1 = Spec.test("provide does not leak db1", () =>
          Effect.gen(function*() {
            const dep = yield* DependentTag
            Assert.strictEquals(dep.fromShared, 11)
            Assert.isNone(yield* Effect.serviceOption(SharedTag))
          })).pipe(Spec.provide(cacheOnly))

        const t2 = Spec.test("provideMerge receives both cache and db1 without colliding with provide cache key", () =>
          Effect.gen(function*() {
            const dep = yield* DependentTag
            const db = yield* SharedTag
            Assert.strictEquals(dep.fromShared, 11)
            Assert.strictEquals(db.buildId, 10)
          })).pipe(Spec.provide(cacheAndDb))

        const t3 = Spec.test("same Fixture wired to different upstream db2 does not return stale MemoMap entry", () =>
          Effect.map(DependentTag, (dep) => Assert.strictEquals(dep.fromShared, 21))).pipe(
            Spec.provide(cacheWithDb2)
          )

        // Outer test-tier fixture shadowed lexically by inner run-tier fixture providing same service
        const outerTest = Fixture.test("test/iso/outer-test", Layer.succeed(Engine, { name: "outer-test" }))
        const innerRun = Fixture.worker("test/iso/inner-run", Layer.succeed(Engine, { name: "inner-run" }))
        const t4 = Spec.suite("outer-test", [
          Spec.suite("inner-run", [
            Spec.test("inner run-tier fixture shadows outer test-tier fixture lexically", () =>
              Effect.map(Engine, (e) => Assert.strictEquals(e.name, "inner-run")))
          ]).pipe(Spec.provide(innerRun))
        ]).pipe(Spec.provide(outerTest))

        const report = yield* runSubPlan([Spec.suite("cache-and-lexical", [t1, t2, t3, t4]).pipe(Spec.sequential)])
        Assert.strictEquals(report.passed, 4)
      })),

    Spec.test("supports Spec.override, Spec.matrix overrides, sequential branch teardown, and mixed-clock plans", () =>
      Effect.gen(function*() {
        // 1. Spec.matrix with HarnessOverride entries + tag filtering
        const seenEngines: Array<string> = []
        const defaultEngine = Fixture.worker("test/matrix-override/engine", Layer.succeed(Engine, { name: "default" }))
        const engineSpec = Spec.test("checks engine", () =>
          Effect.gen(function*() {
            const e = yield* Engine
            seenEngines.push(e.name)
            Assert.isTrue(e.name === "alpha" || e.name === "beta")
          })).pipe(
            Spec.provide(defaultEngine),
            Spec.matrix(
              {
                alpha: Fixture.override(defaultEngine, Layer.succeed(Engine, { name: "alpha" })),
                beta: Fixture.override(defaultEngine, Layer.succeed(Engine, { name: "beta" }))
              },
              { tagPrefix: "engine" }
            )
          )

        const plan = Runner.plan({ specs: engineSpec })
        const fullReport = yield* Runner.run(plan).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(fullReport.passed, 2)
        Assert.equals(seenEngines, ["alpha", "beta"])

        seenEngines.length = 0
        const filtered = yield* Runner.run(plan, { tag: "engine:beta" }).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(filtered.passed, 1)
        Assert.equals(filtered.results[0]?.path, ["[beta]", "checks engine"])
        Assert.equals(seenEngines, ["beta"])

        // 2. Sibling Spec.override isolation (overridden subtree does not poison un-overridden sibling)
        const baseDb = Fixture.worker("test/sibling-override/db", Layer.succeed(SharedTag, { buildId: 1 }))
        const repo = Fixture.worker(
          "test/sibling-override/repo",
          Layer.effect(DependentTag, Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId * 10 })))
        ).pipe(Fixture.provide(baseDb))
        const readRepo = (expected: number) =>
          Spec.test(`reads ${expected}`, () =>
            Effect.map(DependentTag, (d) => Assert.strictEquals(d.fromShared, expected))).pipe(Spec.provide(repo))

        const siblingPlan = Runner.plan({
          specs: [
            Spec.suite("real", [readRepo(10)]),
            Spec.suite("fake", [readRepo(990)]).pipe(
              Spec.override(Fixture.override(baseDb, Layer.succeed(SharedTag, { buildId: 99 })))
            )
          ]
        })
        const siblingReport = yield* Runner.run(siblingPlan).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(siblingReport.passed, 2)

        // 3. Run-tier Spec.matrix runs sequentially by default, tearing down branch 1 before starting branch 2,
        //    while an outer run harness provided outside Spec.matrix stays open across both branches!
        const lifecycle: Array<string> = []
        const outerServer = Fixture.worker(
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
          Fixture.worker(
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
              Assert.isTrue(true)
            })),
          Spec.test("t2", () =>
            Effect.gen(function*() {
              yield* SharedTag
              const e = yield* Engine
              lifecycle.push(`${e.name}:t2`)
              Assert.isTrue(true)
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
        Assert.strictEquals(lifecycleReport.passed, 4)
        Assert.strictEquals(lifecycle[0], "outer:start")
        Assert.strictEquals(lifecycle[lifecycle.length - 1], "outer:stop")
        const chromeStopIdx = lifecycle.indexOf("chrome:stop")
        const firefoxStartIdx = lifecycle.indexOf("firefox:start")
        Assert.greaterThan(chromeStopIdx, -1)
        Assert.greaterThan(firefoxStartIdx, chromeStopIdx)

        // 4. Attempt-tier Spec.matrix runs branches in parallel by default
        let attemptActive = 0
        let attemptMaxActive = 0
        const makeViewport = (name: string) =>
          Fixture.attempt(`test/matrix-attempt/${name}`, Layer.succeed(Engine, { name }))
        const viewportSpec = Spec.test("renders", () =>
          Effect.gen(function*() {
            yield* Engine
            attemptActive += 1
            if (attemptActive > attemptMaxActive) attemptMaxActive = attemptActive
            yield* Effect.sleep("40 millis")
            attemptActive -= 1
            Assert.isTrue(true)
          })).pipe(
            Spec.matrix({ desktop: makeViewport("desktop"), mobile: makeViewport("mobile") })
          )
        const vpReport = yield* Runner.run(Runner.plan({ specs: viewportSpec }), { concurrency: 4 }).pipe(
          Effect.provide(Reporter.silent)
        )
        Assert.strictEquals(vpReport.passed, 2)
        Assert.greaterThan(attemptMaxActive, 1)

        // 5. Mixed virtual TestClock spec + live spec in the same Runner.plan
        const virtualSpec = Spec.test("virtual timer", () =>
          Effect.gen(function*() {
            const waiter = yield* Effect.sleep("5 seconds").pipe(Effect.as("done"), Effect.forkChild)
            yield* TestClock.adjust("5 seconds")
            Assert.strictEquals(yield* Fiber.join(waiter), "done")
          })).pipe(Spec.provide(Fixture.testClock()))
        const liveSpec = Spec.test("live check", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "live")))
          .pipe(
            Spec.provide(Fixture.worker("test/mixed/live", Layer.succeed(Engine, { name: "live" }), { clock: "live" }))
          )
        const mixedReport = yield* Runner.run(Runner.plan({ specs: [virtualSpec, liveSpec] })).pipe(
          Effect.provide(Reporter.silent)
        )
        Assert.strictEquals(mixedReport.passed, 2)
      })),

    Spec.test("supports parallel run-tier Spec.matrix and isolates harness build failures per matrix branch", () =>
      Effect.gen(function*() {
        // 1. Explicit { concurrency: "parallel" } lets run-tier matrix branches overlap
        let active = 0
        let maxActive = 0
        const makeRunBranch = (name: string) =>
          Fixture.worker(`test/matrix-par/${name}`, Layer.succeed(Engine, { name }))
        const parSpec = Spec.test("parallel branch", () =>
          Effect.gen(function*() {
            yield* Engine
            active += 1
            if (active > maxActive) maxActive = active
            yield* Effect.sleep("40 millis")
            active -= 1
            Assert.isTrue(true)
          })).pipe(
            Spec.matrix(
              { a: makeRunBranch("a"), b: makeRunBranch("b") },
              { concurrency: "parallel" }
            )
          )
        const parReport = yield* Runner.run(Runner.plan({ specs: parSpec }), { concurrency: 4 }).pipe(
          Effect.provide(Reporter.silent)
        )
        Assert.strictEquals(parReport.passed, 2)
        Assert.greaterThan(maxActive, 1)

        // 2. A failing run-tier harness in branch 1 blocks branch 1 tests without blocking branch 2
        const brokenBranch = Fixture.worker(
          "test/matrix-iso/broken",
          Layer.effect(Engine, Effect.fail(new Error("browser launch crashed")))
        )
        const healthyBranch = Fixture.worker(
          "test/matrix-iso/healthy",
          Layer.succeed(Engine, { name: "ok" })
        )
        const isoSpec = Spec.suite("iso", [
          Spec.test("first", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "ok"))),
          Spec.test("second", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "ok")))
        ]).pipe(
          Spec.matrix({ broken: brokenBranch, healthy: healthyBranch }, { tagPrefix: "browser" })
        )
        const isoReport = yield* Runner.run(Runner.plan({ specs: isoSpec })).pipe(
          Effect.provide(Reporter.silent)
        )
        Assert.strictEquals(isoReport.blocked, 2)
        Assert.strictEquals(isoReport.passed, 2)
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

        const hangingHarness = Fixture.worker(
          "test/uninterruptible-build",
          Layer.effectDiscard(Effect.uninterruptible(Deferred.await(buildGate))),
          { buildTimeout: "40 millis", teardownTimeout: "40 millis" }
        )
        const uninterruptibleBuild = Spec.test("uninterruptible build hang", () => Effect.void).pipe(
          Spec.provide(hangingHarness),
          Spec.teardownTimeout("40 millis")
        )

        // If bodyFiber or buildFiber used forkChild, runSubPlan would deadlock forever waiting
        // on the gates that are only released below after runSubPlan returns.
        const report = yield* runSubPlan([uninterruptibleBody, uninterruptibleBuild])
        yield* Deferred.succeed(bodyGate, undefined)
        yield* Deferred.succeed(buildGate, undefined)
        yield* Effect.sleep("20 millis")

        Assert.strictEquals(report.failed, 1)
        Assert.strictEquals(report.blocked, 1)
        Assert.strictEquals(report.results[0]?.failure?._tag, "TimeoutFailure")
        Assert.strictEquals(report.results[1]?.failure?._tag, "FixtureBuildFailure")
      })),

    Spec.test("inner numeric Spec.retry(0) overrides an inherited suite retrySchedule", () =>
      Effect.gen(function*() {
        let attempts = 0
        const inner = Spec.suite("outer-retry", [
          Spec.test("no retry", () =>
            Effect.gen(function*() {
              attempts += 1
              return Assert.fail("fail once")
            })).pipe(Spec.retry(0))
        ]).pipe(Spec.retry(Schedule.recurs(3)))

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.failed, 1)
        Assert.strictEquals(attempts, 1)
        Assert.strictEquals(report.results[0]?.attempts, 1)
      })),

    Spec.test("allows live I/O waits alongside sleeping TestClock fibers in Fixture.bridgeLiveClock tests", () =>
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
            Assert.isTrue(ticked)
          })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock())))

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
      })),

    Spec.test("marks test-tier build failures as failed (not blocked) and formats concise single-line BlockedByFixture for run/suite tiers", () =>
      Effect.gen(function*() {
        let suiteBuilds = 0
        let runBuilds = 0

        const brokenTestHarness = Fixture.test(
          "test/broken-test-tier",
          Layer.effect(SharedTag, Effect.fail(new DomainFailure({ code: 418 })))
        )

        const brokenSuiteHarness = Fixture.suite(
          "test/broken-suite-tier",
          Layer.effect(
            DependentTag,
            Effect.suspend(() => {
              suiteBuilds += 1
              return Effect.fail(new Error("suite init failed\nsecond detail line"))
            })
          )
        )

        const brokenRunHarness = Fixture.worker(
          "test/broken-run-tier",
          Layer.effect(
            Engine,
            Effect.suspend(() => {
              runBuilds += 1
              return Effect.fail(new Error("run init failed\nextra diagnostic line"))
            })
          )
        )

        const testTierSpec = Spec.test("test-tier failure", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
          Spec.provide(brokenTestHarness)
        )

        const suiteTierSpec = Spec.suite("suite-tier failure", [
          Spec.test("s1", () => Effect.map(DependentTag, (d) => Assert.defined(d))),
          Spec.test("s2", () => Effect.map(DependentTag, (d) => Assert.defined(d)))
        ]).pipe(Spec.provide(brokenSuiteHarness), Spec.sequential)

        const runTierSpec = Spec.suite("run-tier failure", [
          Spec.test("r1", () => Effect.map(Engine, (e) => Assert.defined(e))),
          Spec.test("r2", () => Effect.map(Engine, (e) => Assert.defined(e)))
        ]).pipe(Spec.provide(brokenRunHarness), Spec.sequential)

        const report = yield* runSubPlan([testTierSpec, suiteTierSpec, runTierSpec])
        Assert.strictEquals(report.failed, 1)
        Assert.strictEquals(report.blocked, 4)
        Assert.strictEquals(suiteBuilds, 1)
        Assert.strictEquals(runBuilds, 1)

        const testRes = report.results.find((r) => r.name === "test-tier failure")
        Assert.strictEquals(testRes?.status, "failed")
        Assert.strictEquals(testRes?.failure?._tag, "FixtureBuildFailure")
        if (testRes?.failure?._tag === "FixtureBuildFailure") {
          Assert.strictEquals(testRes.failure.tier, "test")
        }

        const suiteFirst = report.results.find((r) => r.name === "s1")
        const suiteSecond = report.results.find((r) => r.name === "s2")
        Assert.strictEquals(suiteFirst?.status, "blocked")
        Assert.strictEquals(suiteFirst?.failure?._tag, "FixtureBuildFailure")
        Assert.strictEquals(suiteSecond?.status, "blocked")
        Assert.strictEquals(suiteSecond?.failure?._tag, "BlockedByFixture")
        const suiteBlockedMsg = suiteSecond?.failure?.message ?? ""
        Assert.isFalse(suiteBlockedMsg.includes("\n"))
        Assert.includes(suiteBlockedMsg, "suite init failed")
        Assert.isFalse(suiteBlockedMsg.includes("second detail line"))

        const runFirst = report.results.find((r) => r.name === "r1")
        const runSecond = report.results.find((r) => r.name === "r2")
        Assert.strictEquals(runFirst?.status, "blocked")
        Assert.strictEquals(runFirst?.failure?._tag, "FixtureBuildFailure")
        Assert.strictEquals(runSecond?.status, "blocked")
        Assert.strictEquals(runSecond?.failure?._tag, "BlockedByFixture")
        const runBlockedMsg = runSecond?.failure?.message ?? ""
        Assert.isFalse(runBlockedMsg.includes("\n"))
        Assert.includes(runBlockedMsg, "run init failed")
        Assert.isFalse(runBlockedMsg.includes("extra diagnostic line"))
      })),

    Spec.test("deduplicates explicit-id non-PlayPreset attempt-tier diamond harnesses once per attempt", () =>
      Effect.gen(function*() {
        let baseBuilds = 0
        const baseAttempt = Fixture.attempt(
          "test/diamond/attempt-base",
          Layer.effect(
            SharedTag,
            Effect.sync(() => ({ buildId: ++baseBuilds }))
          )
        )
        const leftBranch = Fixture.attempt(
          "test/diamond/left",
          Layer.effect(
            DependentTag,
            Effect.map(SharedTag, (s) => DependentTag.of({ fromShared: s.buildId }))
          )
        ).pipe(Fixture.provide(baseAttempt))
        const rightBranch = Fixture.attempt(
          "test/diamond/right",
          Layer.effect(
            Engine,
            Effect.map(SharedTag, (s) => Engine.of({ name: `build-${s.buildId}` }))
          )
        ).pipe(Fixture.provide(baseAttempt))

        const seenPairs: Array<readonly [number, string]> = []
        let attemptCount = 0
        const diamondSpec = Spec.test("shares base across diamond branches within an attempt and rebuilds on retry", () =>
          Effect.gen(function*() {
            const left = yield* DependentTag
            const right = yield* Engine
            seenPairs.push([left.fromShared, right.name])
            attemptCount += 1
            Assert.strictEquals(right.name, `build-${left.fromShared}`)
            if (attemptCount === 1) {
              return Assert.fail("force attempt 2")
            }
          })).pipe(
            Spec.provide(leftBranch),
            Spec.provide(rightBranch),
            Spec.retry(1)
          )

        const report = yield* runSubPlan([diamondSpec])
        Assert.strictEquals(report.passed, 1)
        Assert.strictEquals(report.results[0]?.attempts, 2)
        Assert.strictEquals(baseBuilds, 2)
        Assert.equals(seenPairs, [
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
                  orElse: () => Effect.sync(() => Assert.fail("independent sequential suites did not overlap"))
                })
              )
              orderA.push("a1:end")
              activeA -= 1
              Assert.strictEquals(maxActiveA, 1)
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
                Assert.strictEquals(maxActiveA, 1)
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
                  orElse: () => Effect.sync(() => Assert.fail("independent sequential suites did not overlap"))
                })
              )
              orderB.push("b1:end")
              activeB -= 1
              Assert.strictEquals(maxActiveB, 1)
            })),
          Spec.test("b2", () =>
            Effect.gen(function*() {
              activeB += 1
              if (activeB > maxActiveB) maxActiveB = activeB
              orderB.push("b2:start")
              yield* Effect.sleep("15 millis")
              orderB.push("b2:end")
              activeB -= 1
              Assert.strictEquals(maxActiveB, 1)
            }))
        ], { concurrency: "sequential" })

        const report = yield* runSubPlan([suiteA, suiteB], { concurrency: 4 })
        Assert.strictEquals(report.passed, 4)
        Assert.strictEquals(maxActiveA, 1)
        Assert.strictEquals(maxActiveB, 1)
        Assert.equals(orderA, ["a1:start", "a1:end", "a2:start", "a2:end"])
        Assert.equals(orderB, ["b1:start", "b1:end", "b2:start", "b2:end"])
      })),

    Spec.test("isolates nested same-id suite harnesses without overwriting outer suite instances", () =>
      Effect.gen(function*() {
        let outerBuilds = 0
        let innerBuilds = 0

        const outerSuiteHarness = Fixture.suite(
          "test/shadow/same-id",
          Layer.effect(
            Engine,
            Effect.sync(() => {
              outerBuilds += 1
              return Engine.of({ name: `outer-${outerBuilds}` })
            })
          )
        )
        const innerSuiteHarness = Fixture.suite(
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
          Spec.test("outer-before", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "outer-1"))),
          Spec.suite("inner-shadow", [
            Spec.test("inner-1", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "inner-1"))),
            Spec.test("inner-2", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "inner-1")))
          ]).pipe(Spec.provide(innerSuiteHarness)),
          Spec.test("outer-after", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "outer-1")))
        ]).pipe(Spec.provide(outerSuiteHarness), Spec.sequential)

        const report = yield* runSubPlan([nested])
        Assert.strictEquals(report.passed, 4)
        Assert.strictEquals(outerBuilds, 1)
        Assert.strictEquals(innerBuilds, 1)
      })),

    Spec.test("falls back to test timeout for hung Spec.beforeEach and test-tier fixtures without explicit buildTimeout", () =>
      Effect.gen(function*() {
        const hungBeforeEach = Spec.suite("hung-attempt-beforeEach", [
          Spec.test("never reaches body", () => Effect.void)
        ]).pipe(Spec.beforeEach(Effect.never), Spec.timeout("60 millis"))

        const hungTestFixture = Fixture.test(
          "test/hung-default-timeout",
          Layer.effectDiscard(Effect.never)
        )
        const hungTestSpec = Spec.test("hung test fixture", () => Effect.void).pipe(
          Spec.provide(hungTestFixture),
          Spec.timeout("60 millis")
        )

        const report = yield* runSubPlan([hungBeforeEach, hungTestSpec])
        Assert.strictEquals(report.failed, 2)
        Assert.strictEquals(report.blocked, 0)

        const beforeEachFail = report.results[0]?.failure
        Assert.strictEquals(beforeEachFail?._tag, "FixtureBuildFailure")
        if (beforeEachFail?._tag === "FixtureBuildFailure") {
          Assert.strictEquals(beforeEachFail.tier, "attempt")
          Assert.includes(beforeEachFail.message, "timed out after 60ms")
        }

        const testFail = report.results[1]?.failure
        Assert.strictEquals(testFail?._tag, "FixtureBuildFailure")
        if (testFail?._tag === "FixtureBuildFailure") {
          Assert.strictEquals(testFail.tier, "test")
          Assert.includes(testFail.message, "timed out after 60ms")
        }
      })),

    Spec.test("applies plan defaultBuildTimeout to shared tiers while preserving explicit overrides, Duration.infinity opt-out, and per-test fallback", () =>
      Effect.gen(function*() {
        const hungProvideShared = Spec.suite("hung-provideShared", [
          Spec.test("t1", () => Effect.void),
          Spec.test("t2", () => Effect.void)
        ]).pipe(Spec.provideShared(Layer.effectDiscard(Effect.never)), Spec.sequential)

        const hungBeforeAll = Spec.suite("hung-beforeAll", [
          Spec.test("t1", () => Effect.void)
        ]).pipe(Spec.beforeAll(Effect.never))

        const hungSuite = Spec.test("hung-suite", () => Effect.void).pipe(
          Spec.provide(Fixture.suite("test/hung-default-suite", Layer.effectDiscard(Effect.never)))
        )

        const hungWorker = Spec.test("hung-worker", () => Effect.void).pipe(
          Spec.provide(Fixture.worker("test/hung-default-worker", Layer.effectDiscard(Effect.never)))
        )

        const hungGlobal = Spec.test("hung-global", () => Effect.void).pipe(
          Spec.provide(Fixture.globalSetup("test/hung-default-global", Effect.never))
        )

        const timeoutReport = yield* Runner.run(
          Runner.plan({
            specs: [hungProvideShared, hungBeforeAll, hungSuite, hungWorker, hungGlobal],
            defaultBuildTimeout: "60 millis"
          })
        ).pipe(Effect.provide(Reporter.silent))

        Assert.strictEquals(timeoutReport.blocked, 6)
        Assert.strictEquals(timeoutReport.failed, 0)

        const [shared1, shared2, beforeAllRes, suiteRes, workerRes, globalRes] = timeoutReport.results
        Assert.strictEquals(shared1?.failure?._tag, "FixtureBuildFailure")
        if (shared1?.failure?._tag === "FixtureBuildFailure") {
          Assert.strictEquals(shared1.failure.tier, "suite")
          Assert.includes(shared1.failure.message, "timed out after 60ms")
        }
        Assert.strictEquals(shared2?.failure?._tag, "BlockedByFixture")

        for (
          const [res, expectedTier] of [
            [beforeAllRes, "suite"],
            [suiteRes, "suite"],
            [workerRes, "worker"],
            [globalRes, "global"]
          ] as const
        ) {
          Assert.strictEquals(res?.failure?._tag, "FixtureBuildFailure")
          if (res?.failure?._tag === "FixtureBuildFailure") {
            Assert.strictEquals(res.failure.tier, expectedTier)
            Assert.includes(res.failure.message, "timed out after 60ms")
          }
        }

        // Explicit buildTimeout, Duration.infinity opt-out, and attempt/test tier fallback to test timeout
        const overrideSpecs = [
          Spec.test("explicit buildTimeout overrides defaultBuildTimeout", () => Effect.void).pipe(
            Spec.provideShared(Layer.effectDiscard(Effect.sleep("90 millis")), { buildTimeout: "500 millis" })
          ),
          Spec.test("Duration.infinity disables defaultBuildTimeout per fixture", () => Effect.void).pipe(
            Spec.provideShared(Layer.effectDiscard(Effect.sleep("90 millis")), { buildTimeout: Duration.infinity })
          ),
          Spec.test("attempt-tier provideEach falls back to test timeout, not defaultBuildTimeout", () => Effect.void)
            .pipe(
              Spec.provideEach(Layer.effectDiscard(Effect.sleep("90 millis"))),
              Spec.timeout("500 millis")
            ),
          Spec.test("test-tier fixture falls back to test timeout, not defaultBuildTimeout", () => Effect.void).pipe(
            Spec.provide(Fixture.test("test/slow-test-tier", Layer.effectDiscard(Effect.sleep("90 millis")))),
            Spec.timeout("500 millis")
          )
        ]

        const overrideReport = yield* Runner.run(
          Runner.plan({
            specs: overrideSpecs,
            defaultBuildTimeout: "40 millis"
          })
        ).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(overrideReport.passed, 4)
        Assert.strictEquals(overrideReport.failed, 0)
        Assert.strictEquals(overrideReport.blocked, 0)

        // Plan-level defaultBuildTimeout: Duration.infinity disables shared build timeouts
        const unboundedReport = yield* Runner.run(
          Runner.plan({
            specs: [
              Spec.test("unbounded shared setup", () => Effect.void).pipe(
                Spec.provideShared(Layer.effectDiscard(Effect.sleep("90 millis")))
              )
            ],
            defaultBuildTimeout: Duration.infinity
          })
        ).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(unboundedReport.passed, 1)
        Assert.strictEquals(unboundedReport.failed, 0)
      })),

    Spec.test("excludes concurrency queue wait from test durationMs", () =>
      Effect.gen(function*() {
        const exclusive = Fixture.worker(
          "test/duration-queue/exclusive",
          Layer.succeed(SharedTag, { buildId: 1 }),
          { capacity: { _tag: "Exclusive" } }
        )

        const specs = [1, 2, 3].map((i) =>
          Spec.test(`queued-${i}`, () =>
            Effect.gen(function*() {
              yield* SharedTag
              yield* Effect.sleep("120 millis")
              Assert.isTrue(true)
            })).pipe(Spec.provide(exclusive))
        )

        const report = yield* runSubPlan(specs, { concurrency: 3 })
        Assert.strictEquals(report.passed, 3)
        // 3 tests x 120ms under Exclusive = >= 300ms wall time.
        // If queue wait were billed, the 3rd test would report ~100% of report.durationMs
        // and the sum of test durations would be ~2x report.durationMs.
        Assert.greaterThanOrEqualTo(report.durationMs, 300)
        let totalTestDurations = 0
        for (const res of report.results) {
          totalTestDurations += res.durationMs
          Assert.lessThan(res.durationMs, report.durationMs * 0.75)
        }
        Assert.lessThanOrEqualTo(totalTestDurations, report.durationMs + 100)
      })),

    Spec.test("records secondary teardown failures in report.teardownFailures even when the test already failed", () =>
      Effect.gen(function*() {
        const failingAttemptHarness = Fixture.attempt(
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
            return Assert.fail("primary assertion failure")
          })).pipe(Spec.provide(failingAttemptHarness))

        const report = yield* runSubPlan([failingTest])
        Assert.strictEquals(report.failed, 1)
        Assert.strictEquals(report.results[0]?.failure?._tag, "AssertionFailure")
        Assert.includes(report.results[0]?.failure?.message ?? "", "primary assertion failure")
        Assert.greaterThanOrEqualTo(report.teardownFailures.length, 2)
        const tdMessages = report.teardownFailures.map((f) => f.message).join("\n")
        Assert.includes(tdMessages, "body teardown secondary boom")
        Assert.includes(tdMessages, "attempt teardown secondary boom")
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
            Assert.isFalse(done)

            yield* TestClock.adjust("10 seconds")
            yield* Fiber.join(fiber)
            Assert.isTrue(done)
            const lines = yield* TestConsole.logLines
            Assert.equals(lines, ["woke-up"])
          })).pipe(
            Spec.provide(Fixture.testClock()),
            Spec.provide(Fixture.testConsole())
          )

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
      })),

    Spec.test("detects TestClock deadlocks immediately and LiveWaitInVirtualClock unless bridged", () =>
      Effect.gen(function*() {
        const deadlocked = Spec.test("deadlocked sleep", () =>
          Effect.gen(function*() {
            yield* Effect.sleep("5 minutes")
            Assert.isTrue(true)
          })).pipe(Spec.provide(Fixture.testClock()), Spec.timeout("5 seconds"))

        const strayPromise = Spec.test("stray promise wait", () =>
          Effect.gen(function*() {
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 15)))
            Assert.isTrue(true)
          })).pipe(Spec.provide(Fixture.testClock()))

        const bridgedPromise = Spec.test("bridged promise wait", () =>
          Effect.gen(function*() {
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 15)))
            Assert.isTrue(true)
          })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock())))

        const report = yield* runSubPlan([deadlocked, strayPromise, bridgedPromise])
        Assert.strictEquals(report.passed, 1)
        Assert.strictEquals(report.failed, 2)
        const f0 = report.results[0]?.failure
        const f1 = report.results[1]?.failure
        Assert.strictEquals(f0?._tag, "InvariantViolation")
        if (f0?._tag === "InvariantViolation") {
          Assert.strictEquals(f0.reasons[0]?._tag, "ClockDeadlock")
        }
        Assert.lessThan(report.results[0]?.durationMs ?? 9999, 2000)
        Assert.strictEquals(f1?._tag, "InvariantViolation")
        if (f1?._tag === "InvariantViolation") {
          Assert.strictEquals(f1.reasons[0]?._tag, "LiveWaitInVirtualClock")
        }
      })),

    Spec.test("detects opt-in VacuousTest and records allowZeroAssertionsReason on TestResult", () =>
      Effect.gen(function*() {
        const defaultEmpty = Spec.test("default allows sync assertions", () => Effect.void)
        const vacuous = Spec.test("does nothing", () => Effect.void, { allowZeroAssertions: false })
        const allowed = Spec.suite("strict suite", [
          Spec.test("allowed", () => Effect.void).pipe(Spec.allowZeroAssertions("smoke check"))
        ], { allowZeroAssertions: false })

        const report = yield* runSubPlan([defaultEmpty, vacuous, allowed])
        Assert.strictEquals(report.passed, 2)
        Assert.strictEquals(report.failed, 1)
        const failure = report.results[1]?.failure
        Assert.hasTag(failure, "InvariantViolation")
        Assert.strictEquals(failure.reasons[0]?._tag, "VacuousTest")
        Assert.strictEquals(report.results[2]?.zeroAssertionsReason, "smoke check")
      })),

    Spec.test("detects leaked detached fibers while ignoring forkScoped and outer-tier forkIn fibers", () =>
      Effect.gen(function*() {
        let outerFiberInterrupted = false
        const outerService = Fixture.worker(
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
            Assert.isTrue(true)
          }))

        const scoped = Spec.test("closes scoped fiber cleanly", () =>
          Effect.gen(function*() {
            yield* Effect.forkScoped(Effect.never)
            Assert.isTrue(true)
          }))

        const outerFork = Spec.suite("outer forkIn", [
          Spec.test("first spawns run-scoped background fiber", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              Assert.strictEquals(yield* c.inc, 1)
            })),
          Spec.testSync(
            "second observes run-scoped fiber stayed alive until run end",
            () => Assert.isFalse(outerFiberInterrupted)
          )
        ]).pipe(Spec.provide(outerService), Spec.sequential)

        const report = yield* runSubPlan([leaked, scoped, outerFork])
        Assert.strictEquals(report.passed, 3)
        Assert.strictEquals(report.failed, 1)
        const failure = report.results[0]?.failure
        Assert.strictEquals(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          Assert.strictEquals(failure.reasons[0]?._tag, "LeakedFiber")
        }
        // After run completes, runStore.scope closed and interrupted the run-scoped fiber!
        Assert.isTrue(outerFiberInterrupted)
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
            Assert.isTrue(true)
          })).pipe(Spec.teardownTimeout("50 millis"))

        const report = yield* runSubPlan([timedOutClean, hungTeardown])
        // Wait for background uninterruptible 180ms finalizer from inner runner to settle cleanly
        yield* Effect.sleep("200 millis")
        Assert.strictEquals(report.failed, 2)
        Assert.strictEquals(report.results[0]?.failure?._tag, "TimeoutFailure")
        Assert.isTrue(finalized)
        const tdFail = report.results[1]?.failure
        Assert.strictEquals(tdFail?._tag, "TeardownFailure")
        if (tdFail?._tag === "TeardownFailure") {
          Assert.isTrue(tdFail.timedOut)
        }
      }))
  ]),

  Spec.suite("Assert, Spec.prop, Spec.matrix, Spec.each, concurrent Spec.step & CLI", [
    Spec.test("integrates effect/testing/Assert with Schema decoding, Exit/Cause checks, and AssertionFailure classification", () =>
      Effect.gen(function*() {
        const User = Schema.Struct({ name: Schema.String, age: Schema.Int })
        const decoded = yield* Schema.decodeUnknownEffect(User)({ name: "Ada", age: 36 })
        Assert.equals(decoded, { name: "Ada", age: 36 }, { equivalence: Schema.toEquivalence(User) })

        const failErr = yield* Effect.flip(Effect.fail(new DomainFailure({ code: 404 })))
        Assert.hasTag(failErr, "DomainFailure")
        Assert.strictEquals(failErr.code, 404)

        const interruptedFiber = yield* Effect.never.pipe(Effect.forkChild)
        yield* Effect.yieldNow
        const interruptExit = yield* Fiber.interrupt(interruptedFiber).pipe(
          Effect.andThen(Fiber.await(interruptedFiber))
        )
        Assert.hasInterruptsOnly(interruptExit)

        const failReport = yield* runSubPlan([
          Spec.testSync("throws effect/testing AssertionError", () => Assert.strictEquals(1, 2, "mismatch"))
        ])
        Assert.strictEquals(failReport.failed, 1)
        const classified = failReport.results[0]?.failure
        Assert.hasTag(classified, "AssertionFailure")
        Assert.strictEquals(classified.operator, "Assert.strictEquals")
        Assert.strictEquals(classified.label, "mismatch")
        Assert.strictEquals(classified.expected, "2")
        Assert.strictEquals(classified.actual, "1")
      })),

    Spec.test("runs Schema-driven Spec.prop verifying shrinking, replay token, and DefectFailure propagation", () =>
      Effect.gen(function*() {
        const Pair = Schema.Struct({
          a: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 }))),
          b: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 })))
        })

        const passing = Spec.propSync(
          "addition commutes",
          [Pair],
          (pair) => Assert.strictEquals(pair.a + pair.b, pair.b + pair.a),
          { runs: 40, seed: 123 }
        )

        const failing = Spec.propSync(
          "falsifies broken bound",
          [Pair],
          (pair) => Assert.lessThanOrEqualTo(pair.a + pair.b, 20),
          {
            runs: 80,
            seed: 123
          }
        )

        const crashing = Spec.prop(
          "propagates defects cleanly",
          [Pair],
          () => Effect.die(new Error("unexpected crash")),
          { runs: 10, seed: 123 }
        )

        const report = yield* runSubPlan([passing, failing, crashing])
        Assert.strictEquals(report.passed, 1)
        Assert.strictEquals(report.failed, 2)
        const propFail = report.results[1]?.failure
        Assert.strictEquals(propFail?._tag, "PropertyFalsified")
        if (propFail?._tag === "PropertyFalsified") {
          Assert.greaterThan(propFail.shrinks, 0)
          Assert.defined(propFail.replay)
        }
        Assert.strictEquals(report.results[2]?.failure?._tag, "DefectFailure")
      })),

    Spec.test("expands Spec.matrix, Spec.each, Spec.skip/skipIf/skipForTag, and validates CLI flags", () =>
      Effect.gen(function*() {
        const matrixSpec = Spec.suite("engine", [
          Spec.test("runs everywhere", () =>
            Effect.gen(function*() {
              const e = yield* Engine
              Assert.isTrue(e.name.length > 0)
            })),
          Spec.test("alpha only", () =>
            Effect.gen(function*() {
              const e = yield* Engine
              Assert.strictEquals(e.name, "alpha")
            })).pipe(Spec.skipForTag("engine:beta", "alpha-only"))
        ]).pipe(
          Spec.matrix(
            {
              alpha: Fixture.worker("engine/alpha", Layer.succeed(Engine, { name: "alpha" })),
              beta: Fixture.worker("engine/beta", Layer.succeed(Engine, { name: "beta" }))
            },
            { tagPrefix: "engine" }
          )
        )

        const tableSpec = Spec.each(
          "math",
          { one: 1, two: 2 },
          (n, key) => Spec.testSync(`doubles ${key}`, () => Assert.strictEquals(n * 2, n + n))
        )

        const skippedSpec = Spec.suite("skips", [
          Spec.testSync("always skipped", () => Assert.fail("must not run")).pipe(Spec.skip("wip")),
          Spec.testSync("conditionally skipped", () => Assert.fail("must not run")).pipe(
            Spec.skipIf(() => true, "cond")
          )
        ])

        const report = yield* runSubPlan([matrixSpec, tableSpec, skippedSpec])
        Assert.strictEquals(report.passed, 5)
        Assert.strictEquals(report.skipped, 3)

        const onlySpec = Spec.test("focused", () => Effect.void).pipe(Spec.only)
        const forbidReport = yield* runSubPlan([onlySpec], { forbidOnly: true })
        Assert.strictEquals(forbidReport.preRunFailures.length, 1)
        Assert.strictEquals(forbidReport.preRunFailures[0]?._tag, "PreRunViolation")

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
        Assert.equals(parsed, {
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
        Assert.strictEquals(cliBadReport.preRunFailures.length, 2)
      })),

    Spec.test("scopes .only after --filter/--tag and skips", () =>
      Effect.gen(function*() {
        const alpha = Spec.test("alpha focused", () => Effect.void).pipe(Spec.only, Spec.tag("unit"))
        const beta = Spec.test("beta normal", () => Effect.void).pipe(Spec.tag("e2e"))

        // Without filters, active .only focuses exclusively on alpha
        const onlyReport = yield* runSubPlan([alpha, beta])
        Assert.strictEquals(onlyReport.total, 1)
        Assert.strictEquals(onlyReport.passed, 1)
        Assert.strictEquals(onlyReport.results[0]?.name, "alpha focused")

        // Explicit --filter or --tag excluding alpha still runs matching beta
        const filteredReport = yield* runSubPlan([alpha, beta], { filter: "beta" })
        Assert.strictEquals(filteredReport.total, 1)
        Assert.strictEquals(filteredReport.passed, 1)
        Assert.strictEquals(filteredReport.results[0]?.name, "beta normal")

        const taggedReport = yield* runSubPlan([alpha, beta], { tag: "e2e" })
        Assert.strictEquals(taggedReport.total, 1)
        Assert.strictEquals(taggedReport.passed, 1)
        Assert.strictEquals(taggedReport.results[0]?.name, "beta normal")

        // A skipped suite with leftover .only or an empty .only suite does not drop sibling tests,
        // while --forbid-only still rejects skipped .only markers in CI
        const skippedOnlySuite = Spec.suite("wip", [
          Spec.testSync("leftover focused", () => Assert.fail("must not run")).pipe(Spec.only)
        ]).pipe(Spec.skip("wip"))
        const emptyOnlySuite = Spec.suite("empty", []).pipe(Spec.only)

        const skippedOnlyReport = yield* runSubPlan([skippedOnlySuite, emptyOnlySuite, beta])
        Assert.strictEquals(skippedOnlyReport.passed, 1)
        Assert.strictEquals(skippedOnlyReport.skipped, 1)
        Assert.strictEquals(skippedOnlyReport.total, 2)

        const forbidSkippedOnly = yield* runSubPlan([skippedOnlySuite, beta], { forbidOnly: true })
        Assert.strictEquals(forbidSkippedOnly.preRunFailures.length, 1)
        Assert.strictEquals(forbidSkippedOnly.preRunFailures[0]?._tag, "PreRunViolation")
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
                    Effect.andThen(Spec.step("child-A", Effect.sync(() => Assert.strictEquals(1, 1))))
                  )
                ),
                Spec.step(
                  "branch-B",
                  Effect.sleep("5 millis").pipe(
                    Effect.andThen(Spec.step("child-B", Effect.sync(() => Assert.strictEquals(2, 2))))
                  )
                )
              ],
              { concurrency: "unbounded" }
            )
          }))

        const plan = Runner.plan({ specs: [inner] })
        const streamed = yield* Stream.runCollect(Runner.stream(plan))
        const events = streamed.map((ev) => ev._tag)
        Assert.contains(events, "RunStarted")
        Assert.contains(events, "TestStarted")
        Assert.contains(events, "TestFinished")
        Assert.contains(events, "RunFinished")
        const finished = streamed.find((e) => e._tag === "TestFinished")
        Assert.defined(finished)
        if (finished?._tag === "TestFinished") {
          const stepA = finished.result.steps.find((s) => s.label === "branch-A")
          const stepB = finished.result.steps.find((s) => s.label === "branch-B")
          Assert.defined(stepA)
          Assert.defined(stepB)
          Assert.equals(stepA?.children.map((c) => c.label), ["child-A"])
          Assert.equals(stepB?.children.map((c) => c.label), ["child-B"])
        }
      })),

    Spec.test("provides plain Layers via Spec.provideShared, Spec.provideEach, and preserves LIFO teardown around Spec.matrix", () =>
      Effect.gen(function*() {
        // 1. Spec.provideEach rebuilds fresh on every test & retry by default, and stays alive with freshOnRetry: false
        let freshAttemptRetries = 0
        const eachFreshSpec = Spec.suite("each-fresh", [
          Spec.test("a1", () => Effect.flatMap(Counter, (c) => Effect.map(c.inc, (n) => Assert.strictEquals(n, 1)))),
          Spec.test("a2", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              const n = yield* c.inc
              freshAttemptRetries += 1
              if (freshAttemptRetries === 1) Assert.fail("retry fresh")
              Assert.strictEquals(n, 1)
            })).pipe(Spec.retry(1))
        ]).pipe(Spec.provideEach(makeCounterLayer()))

        let preservedRetries = 0
        const eachPreservedSpec = Spec.test("preserved-on-retry", () =>
          Effect.gen(function*() {
            const c = yield* Counter
            const n = yield* c.inc
            preservedRetries += 1
            if (preservedRetries === 1) Assert.fail("retry preserved")
            Assert.strictEquals(n, 2)
          })).pipe(Spec.retry(1), Spec.provideEach(makeCounterLayer(), { freshOnRetry: false }))

        // 2. Spec.provideShared shares one layer across multiple specs under Spec.merge
        const sharedMergeSpec = Spec.merge([
          Spec.suite("s1", [
            Spec.test("first", () =>
              Effect.flatMap(Counter, (c) => Effect.map(c.inc, (n) => Assert.strictEquals(n, 1))))
          ]),
          Spec.suite("s2", [
            Spec.test("second", () =>
              Effect.flatMap(Counter, (c) => Effect.map(c.inc, (n) => Assert.strictEquals(n, 2))))
          ])
        ]).pipe(Spec.provideShared(makeCounterLayer()), Spec.sequential)

        // 3. Outer Spec.provideShared around Spec.matrix stays open across branches and tears down AFTER last branch (LIFO)
        const lifecycleLog: Array<string> = []
        const outerSharedLayer = Layer.effect(
          SharedTag,
          Effect.acquireRelease(
            Effect.sync(() => {
              lifecycleLog.push("start:outer-shared")
              return { buildId: 42 }
            }),
            () =>
              Effect.sync(() => {
                lifecycleLog.push("stop:outer-shared")
              })
          )
        )
        const makeBranch = (name: string) =>
          Fixture.worker(
            `pilot/lifo-branch/${name}`,
            Layer.effect(
              Engine,
              Effect.acquireRelease(
                Effect.sync(() => {
                  lifecycleLog.push(`start:${name}`)
                  return { name }
                }),
                () =>
                  Effect.sync(() => {
                    lifecycleLog.push(`stop:${name}`)
                  })
              )
            )
          )
        const matrixWithOuterShared = Spec.test("checks outer shared + branch", () =>
          Effect.gen(function*() {
            const shared = yield* SharedTag
            const eng = yield* Engine
            lifecycleLog.push(`run:${eng.name}:${shared.buildId}`)
            Assert.strictEquals(shared.buildId, 42)
          })).pipe(
            Spec.matrix({ first: makeBranch("first"), second: makeBranch("second") }),
            Spec.provideShared(outerSharedLayer, { label: "outer-shared" })
          )

        // 4. Two separate inline Spec.provideShared({ capacity: Exclusive }) calls get isolated semaphores
        let activeA = 0
        let activeB = 0
        let sawOverlapAcrossDistinctSpecs = false
        const makeExclusiveSpec = (label: string, side: "a" | "b") =>
          Spec.test(label, () =>
            Effect.gen(function*() {
              if (side === "a") activeA += 1
              else activeB += 1
              if (activeA > 0 && activeB > 0) sawOverlapAcrossDistinctSpecs = true
              yield* Effect.sleep("40 millis")
              if (side === "a") activeA -= 1
              else activeB -= 1
              Assert.isTrue(true)
            })).pipe(Spec.provideShared(Layer.empty, { capacity: { _tag: "Exclusive" } }))

        const report = yield* runSubPlan([
          eachFreshSpec,
          eachPreservedSpec,
          sharedMergeSpec,
          matrixWithOuterShared,
          makeExclusiveSpec("iso-a", "a"),
          makeExclusiveSpec("iso-b", "b")
        ])
        Assert.strictEquals(report.passed, 9)
        Assert.strictEquals(report.failed, 0)
        Assert.isTrue(sawOverlapAcrossDistinctSpecs)
        Assert.equals(lifecycleLog, [
          "start:outer-shared",
          "start:first",
          "run:first:42",
          "stop:first",
          "start:second",
          "run:second:42",
          "stop:second",
          "stop:outer-shared"
        ])
      })),

    Spec.test("runs scoped Spec.beforeAll and Spec.beforeEach hooks with acquireRelease cleanup and retry control", () =>
      Effect.gen(function*() {
        const events: Array<string> = []
        let eachAttemptCount = 0
        let preservedEachCount = 0
        let flakyRuns = 0

        const hookSpec = Spec.suite("hooks", [
          Spec.test("t1 retries with fresh beforeEach and preserved beforeEach", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              flakyRuns += 1
              events.push(`t1:${flakyRuns}:${yield* c.get}`)
              if (flakyRuns === 1) Assert.fail("transient")
              Assert.strictEquals(eachAttemptCount, 2)
              Assert.strictEquals(preservedEachCount, 1)
            })).pipe(Spec.retry(1)),
          Spec.test("t2 runs after t1 cleanup", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              events.push(`t2:${yield* c.get}`)
              Assert.strictEquals(eachAttemptCount, 3)
              Assert.strictEquals(preservedEachCount, 2)
            }))
        ]).pipe(
          Spec.beforeEach(
            Effect.acquireRelease(
              Effect.sync(() => {
                eachAttemptCount += 1
                events.push(`beforeEach:${eachAttemptCount}`)
                return eachAttemptCount
              }),
              (n) =>
                Effect.sync(() => {
                  events.push(`afterEach:${n}`)
                })
            )
          ),
          Spec.beforeEach(
            Effect.acquireRelease(
              Effect.sync(() => {
                preservedEachCount += 1
                events.push(`beforeTest:${preservedEachCount}`)
                return preservedEachCount
              }),
              (n) =>
                Effect.sync(() => {
                  events.push(`afterTest:${n}`)
                })
            ),
            { freshOnRetry: false }
          ),
          Spec.beforeAll(
            Effect.flatMap(Counter, (c) =>
              Effect.acquireRelease(
                Effect.tap(c.inc, (n) =>
                  Effect.sync(() => {
                    events.push(`beforeAll:${n}`)
                  })),
                (n) =>
                  Effect.sync(() => {
                    events.push(`afterAll:${n}`)
                  })
              ))
          ),
          Spec.provideShared(makeCounterLayer()),
          Spec.sequential
        )

        // Failing beforeAll blocks remaining tests in that subtree
        const failingBeforeAll = Spec.suite("broken-beforeAll", [
          Spec.test("b1", () => Effect.void),
          Spec.test("b2", () => Effect.void)
        ]).pipe(
          Spec.beforeAll(Effect.fail(new DomainFailure({ code: 503 })), { label: "seed-db" }),
          Spec.sequential
        )

        const report = yield* runSubPlan([hookSpec, failingBeforeAll])
        Assert.strictEquals(report.passed, 2)
        Assert.strictEquals(report.blocked, 2)
        Assert.equals(events, [
          "beforeAll:1",
          "beforeTest:1",
          "beforeEach:1",
          "t1:1:1",
          "afterEach:1",
          "beforeEach:2",
          "t1:2:1",
          "afterEach:2",
          "afterTest:1",
          "beforeTest:2",
          "beforeEach:3",
          "t2:1",
          "afterEach:3",
          "afterTest:2",
          "afterAll:1"
        ])
      })),

    Spec.test("wraps leaf Spec.test and Spec.prop Effects via Spec.forEach in outer-to-inner order", () =>
      Effect.gen(function*() {
        const order: Array<string> = []
        const wrappedSpec = Spec.suite("forEach", [
          Spec.test("reads fresh Layer.fresh service per test", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              order.push("body:t1")
              Assert.strictEquals(yield* c.inc, 1)
            })),
          Spec.test("second test gets a fresh Layer.fresh instance too", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              order.push("body:t2")
              Assert.strictEquals(yield* c.inc, 1)
            })),
          Spec.prop("property test also receives Spec.forEach wrapper", [Schema.Int], (n) =>
            Effect.gen(function*() {
              const c = yield* Counter
              Assert.isTrue(Number.isInteger(n))
              Assert.greaterThanOrEqualTo(yield* c.inc, 1)
            }), { runs: 5 })
        ]).pipe(
          Spec.forEach((test) =>
            Effect.gen(function*() {
              order.push("inner:before")
              yield* Effect.acquireRelease(
                Effect.void,
                () =>
                  Effect.sync(() => {
                    order.push("inner:cleanup")
                  })
              )
              yield* test.pipe(Effect.provide(Layer.fresh(makeCounterLayer())))
              order.push("inner:after")
            })
          ),
          Spec.forEach((test) =>
            Effect.gen(function*() {
              order.push("outer:before")
              yield* test
              order.push("outer:after")
            })
          ),
          Spec.sequential
        )

        const report = yield* runSubPlan([wrappedSpec])
        Assert.strictEquals(report.passed, 3)
        Assert.strictEquals(report.failed, 0)
        // Verify outer wraps inner around first test body, and Scope finalizer runs after body
        Assert.equals(order.slice(0, 6), [
          "outer:before",
          "inner:before",
          "body:t1",
          "inner:after",
          "outer:after",
          "inner:cleanup"
        ])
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

        const plan = Runner.plan({ specs: [Spec.test("ok", () => Effect.void)] })
        yield* Runner.run(plan).pipe(Effect.provide(Reporter.composite(repA, repB)))
        Assert.greaterThan(countA, 0)
        Assert.strictEquals(countA, countB)

        const { jsonReport, lines } = yield* Effect.gen(function*() {
          const r = yield* Runner.run(plan).pipe(Effect.provide(Reporter.json))
          const l = yield* TestConsole.logLines
          return { jsonReport: r, lines: l }
        }).pipe(Effect.provide(TestConsole.layer))

        Assert.strictEquals(jsonReport.passed, 1)
        Assert.strictEquals(lines.length, 1)
        const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reporter.RunReport))(String(lines[0]))
        Assert.strictEquals(decoded.passed, 1)
        Assert.strictEquals(decoded.total, 1)
      })),

    Spec.test("supports both data-first Spec.step(label, eff) and piped eff.pipe(Spec.step(label))", () =>
      Effect.gen(function*() {
        const inner = Spec.test("dual step forms", () =>
          Effect.gen(function*() {
            const direct = yield* Spec.step("direct-step", Effect.succeed(10))
            const piped = yield* Effect.succeed(20).pipe(Spec.step("piped-step"))
            Assert.strictEquals(direct + piped, 30)
          }))

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
        const stepLabels = report.results[0]?.steps.map((s) => s.label) ?? []
        Assert.equals(stepLabels, ["direct-step", "piped-step"])
      })),

    Spec.test("populates structural and reference-identity diffs on Assert equality failures", () =>
      Effect.gen(function*() {
        const User = Schema.Struct({ id: Schema.Int, active: Schema.Boolean })
        const report = yield* runSubPlan([
          Spec.testSync("object diff", () =>
            Assert.equals(
              { user: { name: "Bob", role: "viewer" }, count: 2 },
              { user: { name: "Alice", role: "viewer" }, count: 2 }
            )),
          Spec.testSync(
            "multiline string diff",
            () => Assert.equals("line-1\nactual-2\nline-3", "line-1\nexpected-2\nline-3")
          ),
          Spec.testSync("reference identity diff", () => Assert.strictEquals({ id: 1 }, { id: 1 })),
          Spec.testSync("schema equivalence diff", () =>
            Assert.equals(
              { id: 1, active: false },
              { id: 1, active: true },
              { equivalence: Schema.toEquivalence(User) }
            )),
          Spec.testSync("primitive diff", () => Assert.strictEquals(1, 2))
        ])

        const objErr = report.results[0]?.failure
        Assert.hasTag(objErr, "AssertionFailure")
        Assert.defined(objErr.diff)
        Assert.includes(objErr.diff, "--- expected")
        Assert.includes(objErr.diff, "+++ actual")
        Assert.includes(objErr.diff, "-     \"name\": \"Alice\"")
        Assert.includes(objErr.diff, "+     \"name\": \"Bob\"")

        const multilineErr = report.results[1]?.failure
        Assert.hasTag(multilineErr, "AssertionFailure")
        Assert.defined(multilineErr.diff)
        Assert.includes(multilineErr.diff, "- expected-2")
        Assert.includes(multilineErr.diff, "+ actual-2")

        const refErr = report.results[2]?.failure
        Assert.hasTag(refErr, "AssertionFailure")
        Assert.defined(refErr.diff)
        Assert.includes(refErr.diff, "Assert.equals")

        const schemaErr = report.results[3]?.failure
        Assert.hasTag(schemaErr, "AssertionFailure")
        Assert.defined(schemaErr.diff)
        Assert.includes(schemaErr.diff, "-   \"active\": true")
        Assert.includes(schemaErr.diff, "+   \"active\": false")

        const primitiveErr = report.results[4]?.failure
        Assert.hasTag(primitiveErr, "AssertionFailure")
        Assert.isUndefined(primitiveErr.diff)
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
                  return Assert.strictEquals(flakyCount, 2, "first try fails")
                }
                Assert.strictEquals(flakyCount, 2)
              })
            )
          })).pipe(Spec.retry(2))

        let permCount = 0
        const permFailSpec = Spec.test("exhausts all retries", () =>
          Effect.gen(function*() {
            permCount += 1
            return Assert.fail(`boom #${permCount}`)
          })).pipe(Spec.retry(2))

        const plan = Runner.plan({ specs: [flakySpec, permFailSpec] })
        const { lines, report } = yield* Effect.gen(function*() {
          const r = yield* Runner.run(plan).pipe(Effect.provide(Reporter.json))
          const l = yield* TestConsole.logLines
          return { report: r, lines: l }
        }).pipe(Effect.provide(TestConsole.layer))

        Assert.strictEquals(report.passed, 1)
        Assert.strictEquals(report.flaky, 1)
        Assert.strictEquals(report.failed, 1)

        const flakyResult = report.results[0]
        Assert.strictEquals(flakyResult?.flaky, true)
        Assert.strictEquals(flakyResult?.attempts, 2)
        Assert.strictEquals(flakyResult?.priorFailures?.length, 1)
        Assert.strictEquals(flakyResult?.priorFailures?.[0]?.attempt, 1)
        Assert.strictEquals(flakyResult?.priorFailures?.[0]?.failure._tag, "AssertionFailure")
        Assert.equals(
          flakyResult?.priorFailures?.[0]?.steps.map((s) => s.label),
          ["attempt-1"]
        )

        const permResult = report.results[1]
        Assert.isUndefined(permResult?.flaky)
        Assert.strictEquals(permResult?.attempts, 3)
        Assert.strictEquals(permResult?.priorFailures?.length, 2)
        Assert.strictEquals(permResult?.priorFailures?.[0]?.attempt, 1)
        Assert.strictEquals(permResult?.priorFailures?.[1]?.attempt, 2)
        Assert.includes(permResult?.failure?.message ?? "", "boom #3")

        const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Reporter.RunReport))(String(lines[0]))
        Assert.strictEquals(decoded.flaky, 1)
        Assert.strictEquals(decoded.results[0]?.flaky, true)
        Assert.strictEquals(decoded.results[0]?.priorFailures?.length, 1)
      })),

    Spec.test("renders diffs, step trees, live fibers, property info, and flaky history in Reporter.terminal", () =>
      Effect.gen(function*() {
        let flakyTry = 0
        const flakySpec = Spec.test("flaky pass", () =>
          Effect.gen(function*() {
            flakyTry += 1
            if (flakyTry === 1) Assert.fail("transient glitch")
            Assert.isTrue(true)
          })).pipe(Spec.retry(1))

        const diffSpec = Spec.test("nested step diff failure", () =>
          Spec.step(
            "compare payload",
            Effect.sync(() => Assert.equals({ status: "error", code: 500 }, { status: "ok", code: 200 }))
          ))

        const timeoutSpec = Spec.test("timed out with step", () =>
          Spec.step(
            "await backend",
            Effect.sleep("5 seconds")
          )).pipe(Spec.timeout("40 millis"))

        const propSpec = Spec.propSync(
          "always positive",
          [Schema.Int],
          (n) => Assert.greaterThan(n, 0),
          { runs: 25, seed: 42 }
        )

        let retriedTry = 0
        const retriedFailSpec = Spec.test("retried permanent failure", () =>
          Effect.gen(function*() {
            retriedTry += 1
            return Assert.fail(`failed attempt ${retriedTry}`)
          })).pipe(Spec.retry(1))

        const plan = Runner.plan({
          specs: [flakySpec, diffSpec, timeoutSpec, propSpec, retriedFailSpec]
        })

        const ansiRe = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
        const stripAnsi = (s: string): string => s.replace(ansiRe, "")

        const { errText, logText } = yield* Effect.gen(function*() {
          yield* Runner.run(plan).pipe(Effect.provide(Reporter.terminal))
          const logs = yield* TestConsole.logLines
          const errs = yield* TestConsole.errorLines
          return {
            logText: stripAnsi(logs.map(String).join("\n")),
            errText: stripAnsi(errs.map(String).join("\n"))
          }
        }).pipe(Effect.provide(TestConsole.layer))

        // Flaky pass + prior failure summary in logs; summary includes flaky count in error stream
        Assert.includes(logText, "flaky (attempt 2)")
        Assert.includes(logText, "#1 failed (")
        Assert.includes(logText, "transient glitch")
        Assert.includes(errText, "1 passed (1 flaky)")

        // Diff + step tree
        Assert.includes(errText, "diff (- expected, + actual):")
        Assert.includes(errText, "steps:")
        Assert.includes(errText, "compare payload")

        // Timeout live fibers + active step
        Assert.includes(errText, "live fibers (")
        Assert.includes(errText, "await backend")

        // Property runs/shrinks
        Assert.includes(errText, "Falsified after")

        // Prior attempts on permanently failing retried test
        Assert.includes(errText, "prior attempts:")
        Assert.includes(errText, "failed attempt 1")
      })),

    Spec.test("supports --help/-h, --list, --bail/-x, --replay, multi-value flags, and strict CLI value parsing", () =>
      Effect.gen(function*() {
        // 1. parseArgs: --help / -h, --list, --bail / -x, --replay
        Assert.equals(Runner.parseArgs(["--help"]), { json: false, errors: [], help: true })
        Assert.equals(Runner.parseArgs(["-h"]), { json: false, errors: [], help: true })
        Assert.equals(Runner.parseArgs(["--list"]), { json: false, errors: [], list: true })
        Assert.equals(Runner.parseArgs(["--bail"]), { json: false, errors: [], bail: true })
        Assert.equals(Runner.parseArgs(["-x"]), { json: false, errors: [], bail: true })
        Assert.equals(Runner.parseArgs(["--verbose"]), { json: false, errors: [], verbose: true })
        Assert.equals(Runner.parseArgs(["-v"]), { json: false, errors: [], verbose: true })
        Assert.equals(Runner.parseArgs(["--replay", "tok-1"]), {
          json: false,
          errors: [],
          replay: "tok-1"
        })
        Assert.equals(Runner.parseArgs(["--replay=tok-2"]), {
          json: false,
          errors: [],
          replay: "tok-2"
        })

        // 2. Single occurrence stays string; 2+ occurrences become ReadonlyArray<string>
        const singleMulti = Runner.parseArgs(["-f", "alpha", "-t", "unit"])
        Assert.strictEquals(singleMulti.filter, "alpha")
        Assert.strictEquals(singleMulti.tag, "unit")
        Assert.equals(singleMulti.errors, [])

        const repeated = Runner.parseArgs([
          "-f",
          "alpha",
          "--filter=beta",
          "-t",
          "unit",
          "--tag=smoke"
        ])
        Assert.equals(repeated.filter, ["alpha", "beta"])
        Assert.equals(repeated.tag, ["unit", "smoke"])
        Assert.equals(repeated.errors, [])

        // 3. Short flags are NOT swallowed as values; negative numeric --seed still parses
        const shortFlagNotSwallowed = Runner.parseArgs(["--filter", "-t", "smoke", "-f", "-x", "--seed", "-42"])
        Assert.strictEquals(shortFlagNotSwallowed.errors.length, 2)
        Assert.strictEquals(shortFlagNotSwallowed.tag, "smoke")
        Assert.strictEquals(shortFlagNotSwallowed.bail, true)
        Assert.strictEquals(shortFlagNotSwallowed.seed, -42)
        Assert.isUndefined(shortFlagNotSwallowed.filter)

        // 4. Empty inline values fail validation cleanly
        const emptyInline = Runner.parseArgs([
          "--artifacts-dir=",
          "--filter=",
          "--tag=",
          "--replay="
        ])
        Assert.strictEquals(emptyInline.errors.length, 4)
        Assert.isUndefined(emptyInline.artifactsDir)
        Assert.isUndefined(emptyInline.filter)
        Assert.isUndefined(emptyInline.tag)
        Assert.isUndefined(emptyInline.replay)

        // 5. Runner.list and runCli (--help, --list, --list --json) never build harnesses or run tests
        let listHarnessBuilds = 0
        const guardedHarness = Fixture.worker(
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
          Spec.test("alpha unit", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
            Spec.tag("unit")
          ),
          Spec.test("beta smoke", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
            Spec.tag("smoke")
          ),
          Spec.test("gamma slow", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
            Spec.tag("slow"),
            Spec.skip("deferred")
          )
        ]).pipe(
          Spec.provide(guardedHarness),
          Spec.matrix(
            {
              p1: Fixture.worker("test/cli/p1", Layer.empty),
              p2: Fixture.worker("test/cli/p2", Layer.empty),
              p3: Fixture.worker("test/cli/p3", Layer.empty)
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
        Assert.strictEquals(listHarnessBuilds, 0)
        Assert.strictEquals(listedOr.preRunFailures.length, 0)
        Assert.strictEquals(listedOr.total, 2)
        Assert.strictEquals(listedOr.skipped, 1)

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

        Assert.strictEquals(listHarnessBuilds, 0)
        Assert.strictEquals(helpLogs, Runner.formatHelp())
        Assert.includes(listLogs, "alpha unit")
        Assert.includes(listLogs, "gamma slow")
        Assert.includes(listLogs, "Listed 2 test(s) (1 skipped)")
        Assert.strictEquals(listNoMatchLogs, "No tests matched.")

        const decodedList = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Runner.ListReport))(listJsonLogs)
        Assert.strictEquals(decodedList.total, 2)
        Assert.strictEquals(decodedList.skipped, 0)

        // 5b. Runner.runCli defaults to compact output, shows matched rows on -f, and prints full trees on -v/--verbose
        const compactPlan = Runner.plan({
          specs: Spec.suite("cli-density", [
            Spec.testSync("first", () => Assert.strictEquals(1, 1)),
            Spec.testSync("second", () => Assert.strictEquals(2, 2))
          ])
        })
        const ansiRe = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
        const runCompactCli = Effect.fnUntraced(
          function*(argv: ReadonlyArray<string>) {
            yield* Runner.runCli(compactPlan, { argv, setExitCode: false })
            const lines = yield* TestConsole.logLines
            return lines.map(String).join("\n").replace(ansiRe, "")
          },
          Effect.provide(TestConsole.layer)
        )
        const defaultLogs = yield* runCompactCli([])
        Assert.includes(defaultLogs, "PASS  2 passed")
        Assert.strictEquals(defaultLogs.includes("◆ kurogo test"), false)
        Assert.strictEquals(defaultLogs.includes("passed ("), false)

        const filteredLogs = yield* runCompactCli(["-f", "first"])
        Assert.includes(filteredLogs, "passed (1)")
        Assert.includes(filteredLogs, "cli-density › first")

        const verboseLogs = yield* runCompactCli(["-v"])
        Assert.includes(verboseLogs, "◆ kurogo test")
        Assert.includes(verboseLogs, "✓ first")

        // 6. Runtime multi-value OR semantics on Runner.run
        const multiRunReport = yield* Runner.run(listPlan, {
          filter: ["alpha", "beta"],
          tag: ["env:p1", "env:p3"]
        }).pipe(Effect.provide(Reporter.silent))
        Assert.strictEquals(multiRunReport.passed, 4)
        Assert.equals(
          multiRunReport.results.map((r) => r.path.join(" > ")),
          ["[p1] > alpha unit", "[p1] > beta smoke", "[p3] > alpha unit", "[p3] > beta smoke"]
        )

        // 7. --bail / -x stops scheduling subsequent tests and matrix branches (without building branch 2's run harness)
        const bailExecuted: Array<string> = []
        let branch2Built = false
        const bailPlan = Runner.plan({
          specs: Spec.suite("bail-seq", [
            Spec.testSync("first fails", () => {
              bailExecuted.push("first")
              Assert.fail("stop now")
            }),
            Spec.testSync("second skipped by bail", () => {
              bailExecuted.push("second")
            }),
            Spec.testSync("third skipped by bail", () => {
              bailExecuted.push("third")
            })
          ]).pipe(
            Spec.sequential,
            Spec.matrix({
              b1: Fixture.worker("test/bail/b1", Layer.empty),
              b2: Fixture.worker(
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
        Assert.strictEquals(bailReport.failed, 1)
        Assert.strictEquals(bailReport.passed, 0)
        Assert.equals(bailExecuted, ["first"])
        Assert.isFalse(branch2Built)

        // 8. --replay <token> reproduces a PropertyFalsified failure directly
        const BoundPair = Schema.Struct({
          a: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 }))),
          b: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 })))
        })
        const replayedInputs: Array<readonly [number, number]> = []
        const makePropPlan = () =>
          Runner.plan({
            specs: [
              Spec.propSync(
                "bound check",
                [BoundPair],
                (pair) => {
                  replayedInputs.push([pair.a, pair.b])
                  Assert.lessThanOrEqualTo(pair.a + pair.b, 20)
                },
                { runs: 80, seed: 123 }
              )
            ]
          })

        const initialProp = yield* Runner.run(makePropPlan()).pipe(Effect.provide(Reporter.silent))
        const initFail = initialProp.results[0]?.failure
        Assert.hasTag(initFail, "PropertyFalsified")
        const token = initFail.replay
        Assert.defined(token)

        replayedInputs.length = 0
        const replayReport = yield* Runner.runCli(makePropPlan(), {
          argv: ["--replay", token],
          reporter: Reporter.silent,
          setExitCode: false
        })
        Assert.strictEquals(replayReport.failed, 1)
        const replayFail = replayReport.results[0]?.failure
        Assert.strictEquals(replayFail?._tag, "PropertyFalsified")
        if (replayFail?._tag === "PropertyFalsified") {
          Assert.strictEquals(replayFail.replay, token)
          Assert.strictEquals(replayFail.runs, 1)
        }
        Assert.greaterThan(replayedInputs.length, 0)
        Assert.greaterThan(replayedInputs[0][0] + replayedInputs[0][1], 20)
      })),

    Spec.test("formats -0 vs 0 in Assert.strictEquals and keeps non-assertion defects as DefectFailure", () =>
      Effect.gen(function*() {
        const negZeroSpec = Spec.testSync("neg zero", () => Assert.strictEquals(-0, 0))
        const defectSpec = Spec.test("real defect", () => Effect.die(new Error("all-defect-boom")))

        const report = yield* runSubPlan([negZeroSpec, defectSpec])
        Assert.strictEquals(report.failed, 2)

        const negZeroErr = report.results[0]?.failure
        Assert.hasTag(negZeroErr, "AssertionFailure")
        Assert.strictEquals(negZeroErr.actual, "-0")
        Assert.strictEquals(negZeroErr.expected, "0")
        Assert.defined(negZeroErr.diff)
        Assert.includes(negZeroErr.diff, "-0 and 0")

        const defectFail = report.results[1]?.failure
        Assert.hasTag(defectFail, "DefectFailure")
        Assert.includes(defectFail.message, "all-defect-boom")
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
                if (retryCount === 1) Assert.fail("transient suite retry")
                Assert.isTrue(true)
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
                Assert.isTrue(true)
              }))
          ],
          { detectLeakedFibers: false }
        )

        const taggedFirst = Spec.tag(Spec.test("data-first tag", () => Effect.void), "dual-first")
        const taggedLast = Spec.test("data-last tag", () => Effect.void).pipe(Spec.tag("dual-last"))

        const report = yield* runSubPlan([retrySuite, zeroAssertSuite, noLeakSuite, taggedFirst, taggedLast])
        yield* Deferred.succeed(leakGate, undefined)

        Assert.strictEquals(report.passed, 5)
        Assert.strictEquals(report.failed, 0)
        Assert.strictEquals(report.results[0]?.attempts, 2)
        Assert.strictEquals(report.results[1]?.zeroAssertionsReason, "suite-level smoke")
        Assert.contains(report.results[3]?.tags ?? [], "dual-first")
        Assert.contains(report.results[4]?.tags ?? [], "dual-last")
      })),

    Spec.test("renders FixtureBuilt, FixtureFailed, single-line BLCK, seed, and No tests matched in Reporter.terminal", () =>
      Effect.gen(function*() {
        const okRun = Fixture.worker("rep/ok-run", Layer.succeed(SharedTag, { buildId: 1 }))
        const badRun = Fixture.worker(
          "rep/bad-run",
          Layer.effect(DependentTag, Effect.fail(new Error("first boom line\nsecond detail line")))
        )

        const okSpec = Spec.test("uses ok run", () => Effect.map(SharedTag, (s) => Assert.strictEquals(s.buildId, 1)))
          .pipe(Spec.provide(okRun))

        const badSpec = Spec.suite("uses bad run", [
          Spec.test("first blocked", () => Effect.map(DependentTag, (d) => Assert.defined(d))),
          Spec.test("second blocked", () => Effect.map(DependentTag, (d) => Assert.defined(d)))
        ]).pipe(Spec.provide(badRun), Spec.sequential)

        const plan = Runner.plan({ specs: [okSpec, badSpec] })

        const ansiRe = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
        const stripAnsi = (s: string): string => s.replace(ansiRe, "")

        const compact = yield* Effect.gen(function*() {
          yield* Runner.run(plan, { seed: 777 }).pipe(Effect.provide(Reporter.terminal))
          const logs = yield* TestConsole.logLines
          const errs = yield* TestConsole.errorLines
          return {
            logText: stripAnsi(logs.map(String).join("\n")),
            errText: stripAnsi(errs.map(String).join("\n"))
          }
        }).pipe(Effect.provide(Layer.fresh(TestConsole.layer)))

        const verbose = yield* Effect.gen(function*() {
          yield* Runner.run(plan, { seed: 777 }).pipe(
            Effect.provide(Reporter.terminalWith({ verbosity: "verbose", programStatus: false }))
          )
          const logs = yield* TestConsole.logLines
          const errs = yield* TestConsole.errorLines
          return {
            logText: stripAnsi(logs.map(String).join("\n")),
            errText: stripAnsi(errs.map(String).join("\n"))
          }
        }).pipe(Effect.provide(Layer.fresh(TestConsole.layer)))

        const emptyLogText = yield* Effect.gen(function*() {
          yield* Runner.run(plan, { filter: "never-matches-anything-xyz" }).pipe(Effect.provide(Reporter.terminal))
          const emptyLogs = yield* TestConsole.logLines
          return stripAnsi(emptyLogs.map(String).join("\n"))
        }).pipe(Effect.provide(Layer.fresh(TestConsole.layer)))

        // Compact default omits ready fixtures and individual blocked rows while preserving fixture failure + impact
        Assert.isFalse(compact.logText.includes("rep/ok-run"))
        Assert.includes(compact.errText, "FIXTURE  rep/bad-run")
        Assert.includes(compact.errText, "blocked 2 tests in uses bad run")
        Assert.includes(compact.errText, "seed 777")
        Assert.includes(emptyLogText, "No tests matched.")

        // Verbose opt-in renders ready fixtures, boxed fixture failure, and single-line blocked rows
        Assert.includes(verbose.logText, "● rep/ok-run")
        Assert.includes(verbose.logText, "✕ rep/bad-run")
        Assert.includes(verbose.errText, "╭─ FIXTURE  rep/bad-run")
        Assert.includes(verbose.errText, "blocked 2 tests in uses bad run")
        const blckLines = verbose.logText.split("\n").filter((line) => line.includes("⊘ "))
        Assert.strictEquals(blckLines.length, 2)
        for (const line of blckLines) {
          Assert.isFalse(line.includes("second detail line"))
        }
        Assert.includes(verbose.logText, "seed 777")
      }))
  ]),

  Spec.suite("AppServer (inProcess, command, external)", [
    Spec.test("boots an in-process Effect HttpServer on ephemeral port 0 and validates AppServer.external", () =>
      Effect.gen(function*() {
        const routes = HttpRouter.add("GET", "/ping", HttpServerResponse.text("pong"))
        const httpLayer = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }))
        )
        const appHarness = AppServer.inProcess("test/in-process-api", httpLayer, { tier: "worker" })

        const inner = Spec.test("fetches live response and exercises external health check", () =>
          Effect.gen(function*() {
            const app = yield* AppServer.AppServer
            const text = yield* Effect.tryPromise(() => fetch(`${app.url}/ping`).then((r) => r.text()))
            Assert.strictEquals(text, "pong")

            // Verify AppServer.external succeeds against healthy endpoint and fails fast on unreachable endpoint
            const healthyExt = AppServer.external("test/ext-ok", app.url, {
              healthPath: "/ping",
              buildTimeout: "2 seconds"
            })
            const extOk = yield* runSubPlan([
              Spec.test("ext", () => Effect.map(AppServer.AppServer, (s) => Assert.strictEquals(s.url, app.url)))
                .pipe(
                  Spec.provide(healthyExt)
                )
            ])
            Assert.strictEquals(extOk.passed, 1)

            const downExt = AppServer.external("test/ext-down", "http://127.0.0.1:1", {
              healthPath: "/health",
              buildTimeout: "150 millis"
            })
            const extDown = yield* runSubPlan([
              Spec.test("down", () => Effect.map(AppServer.AppServer, (s) => Assert.defined(s))).pipe(
                Spec.provide(downExt)
              )
            ])
            Assert.strictEquals(extDown.blocked, 1)
            Assert.strictEquals(extDown.results[0]?.failure?._tag, "FixtureBuildFailure")
            Assert.includes(extDown.results[0]?.failure?.message ?? "", "Health check failed")
          })).pipe(Spec.provide(appHarness))

        const report = yield* runSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
      })),

    Spec.test("spawns external CLI server with LogUrl port 0 extraction and preserves logs on startup timeout", () =>
      Effect.gen(function*() {
        const okScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('hello-from-cmd:' + req.url); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const cmdServer = AppServer.command("test/cmd-server", {
          command: process.execPath,
          args: ["-e", okScript],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        })

        const timeoutServer = AppServer.command("test/timeout-server", {
          command: process.execPath,
          args: ["-e", "console.error('booting-slowly'); setTimeout(() => {}, 5000);"],
          ready: { _tag: "LogUrl", pattern: /NEVER_MATCHES\s+(\S+)/ },
          buildTimeout: "600 millis",
          teardownTimeout: "2 seconds"
        })

        const okInner = Spec.test("reaches spawned command server and reads logs", () =>
          Effect.gen(function*() {
            const app = yield* AppServer.AppServer
            const body = yield* Effect.tryPromise(() => fetch(`${app.url}/ok`).then((r) => r.text()))
            Assert.strictEquals(body, "hello-from-cmd:/ok")
            const logs = yield* app.recentLogs
            Assert.isTrue(logs.some((line) => line.includes("READY http://127.0.0.1:")))
          })).pipe(Spec.provide(cmdServer))

        const timeoutInner = Spec.test("times out with captured stderr logs", () =>
          Effect.map(AppServer.AppServer, (s) => Assert.defined(s))).pipe(
            Spec.provide(timeoutServer)
          )

        const report = yield* runNodeSubPlan([okInner, timeoutInner])
        Assert.strictEquals(report.passed, 1)
        Assert.strictEquals(report.blocked, 1)
        Assert.includes(report.results[1]?.failure?.message ?? "", "booting-slowly")
      })),

    Spec.test("fails fast with FixtureCrashed if a spawned command server crashes mid-test", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('fatal boom'); process.exit(42); }, 80);",
          "});"
        ].join(" ")

        const crashServer = AppServer.command("test/crash-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        })

        const inner = Spec.test("aborts immediately when server crashes", () =>
          Effect.gen(function*() {
            yield* AppServer.AppServer
            yield* Effect.sleep("5 seconds")
            Assert.isTrue(true)
          })).pipe(Spec.provide(crashServer), Spec.timeout("5 seconds"))

        const report = yield* runNodeSubPlan([inner])
        Assert.strictEquals(report.failed, 1)
        Assert.strictEquals(report.results[0]?.failure?._tag, "FixtureCrashed")
        Assert.includes(report.results[0]?.failure?.message ?? "", "fatal boom")
      })),

    Spec.test("detects FixtureCrashed even when AppServer is wired as a non-merged upstream", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('upstream fatal'); process.exit(7); }, 80);",
          "});"
        ].join(" ")

        const crashServer = AppServer.command("test/upstream-crash-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        })

        const downstream = Fixture.worker(
          "test/upstream-consumer",
          Layer.effect(
            DependentTag,
            Effect.map(AppServer.AppServer, () => DependentTag.of({ fromShared: 1 }))
          )
        ).pipe(Fixture.provide(crashServer))

        const inner = Spec.test("aborts on upstream crash", () =>
          Effect.gen(function*() {
            yield* DependentTag
            yield* Effect.sleep("5 seconds")
            Assert.isTrue(true)
          })).pipe(Spec.provide(downstream), Spec.timeout("5 seconds"))

        const report = yield* runNodeSubPlan([inner])
        Assert.strictEquals(report.failed, 1)
        Assert.strictEquals(report.results[0]?.failure?._tag, "FixtureCrashed")
        Assert.includes(report.results[0]?.failure?.message ?? "", "upstream fatal")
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
        const stubbornServer = AppServer.command("test/stubborn-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "900 millis"
        })

        const inner = Spec.test("records grandchild pid before teardown", () =>
          Effect.gen(function*() {
            const app = yield* AppServer.AppServer
            const logs = yield* app.recentLogs
            const match = logs.map((l) => /GRANDCHILD\s+(\d+)/.exec(l)).find((m) => m !== null)
            grandchildPid = match !== undefined && match !== null ? Number(match[1]) : undefined
            Assert.defined(grandchildPid)
          })).pipe(Spec.provide(stubbornServer))

        const report = yield* runNodeSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
        Assert.strictEquals(report.failed, 0)
        Assert.strictEquals(report.teardownFailures.length, 0)

        if (process.platform !== "win32" && grandchildPid !== undefined) {
          let alive = true
          try {
            process.kill(grandchildPid, 0)
          } catch {
            alive = false
          }
          Assert.isFalse(alive)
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

        const appServer = AppServer.command("test/logs-only-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        })

        const inner = Spec.test("fails after hitting server", () =>
          Effect.gen(function*() {
            const app = yield* AppServer.AppServer
            yield* Effect.tryPromise(() => fetch(`${app.url}/boom`).then((r) => r.text()))
            return Assert.fail("expected failure")
          })).pipe(Spec.provide(appServer), Spec.artifacts("on-failure"))

        const report = yield* runNodeSubPlan([inner])
        Assert.strictEquals(report.failed, 1)
        const artNames = (report.results[0]?.artifacts ?? []).map((a) => a.name)
        Assert.contains(artNames, "failure-server-logs.txt")
      })),

    Spec.test("short-circuits downstream harness build on AppServer crash with FixtureCrashed and captures failure-server-logs.txt on downstream failures", () =>
      Effect.gen(function*() {
        const crashingScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('crash-during-downstream'); process.exit(9); }, 80);",
          "});"
        ].join(" ")

        const crashServer = AppServer.command("test/downstream-crash-server", {
          command: process.execPath,
          args: ["-e", crashingScript],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        })

        const slowDownstream = Fixture.attempt(
          "test/slow-downstream",
          Layer.effect(
            DependentTag,
            Effect.sleep("5 seconds").pipe(Effect.as(DependentTag.of({ fromShared: 1 })))
          )
        )

        const crashDuringBuildSpec = Spec.suite("server", [
          Spec.suite("slow downstream", [
            Spec.test("aborts downstream build immediately on crash", () =>
              Effect.map(DependentTag, (d) => Assert.strictEquals(d.fromShared, 1)))
          ]).pipe(Spec.provide(slowDownstream))
        ]).pipe(Spec.provide(crashServer), Spec.timeout("5 seconds"), Spec.artifacts("on-failure"))

        const healthyScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const healthyServer = AppServer.command("test/downstream-fail-logs-server", {
          command: process.execPath,
          args: ["-e", healthyScript],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        })

        const failingDownstream = Fixture.attempt(
          "test/failing-downstream",
          Layer.effect(
            Engine,
            Effect.flatMap(AppServer.AppServer, () => Effect.fail(new DomainFailure({ code: 502 })))
          )
        )

        const downstreamFailSpec = Spec.suite("healthy server", [
          Spec.suite("failing downstream", [
            Spec.test("captures server logs on downstream build failure", () =>
              Effect.map(Engine, (e) => Assert.defined(e)))
          ]).pipe(Spec.provide(failingDownstream))
        ]).pipe(Spec.provide(healthyServer), Spec.artifacts("on-failure"))

        const report = yield* runNodeSubPlan([crashDuringBuildSpec, downstreamFailSpec])
        Assert.strictEquals(report.failed, 2)
        Assert.strictEquals(report.blocked, 0)

        const crashRes = report.results[0]
        Assert.strictEquals(crashRes?.failure?._tag, "FixtureCrashed")
        Assert.includes(crashRes?.failure?.message ?? "", "crash-during-downstream")
        Assert.lessThan(crashRes?.durationMs ?? 9999, 2500)
        Assert.contains((crashRes?.artifacts ?? []).map((a) => a.name), "failure-server-logs.txt")

        const failRes = report.results[1]
        Assert.strictEquals(failRes?.failure?._tag, "FixtureBuildFailure")
        Assert.contains((failRes?.artifacts ?? []).map((a) => a.name), "failure-server-logs.txt")
      })),

    Spec.test("builds ReadinessProbe values with AppServer.Ready helpers and starts command servers", () =>
      Effect.gen(function*() {
        const logUrlPattern = /READY\s+(http:\/\/127\.0\.0\.1:\d+)/
        const logMatchPattern = /LISTENING/
        const statusPredicate = (status: number) => status === 204

        Assert.equals(AppServer.Ready.logUrl(logUrlPattern), {
          _tag: "LogUrl",
          pattern: logUrlPattern
        })
        Assert.equals(AppServer.Ready.logMatch(logMatchPattern, "http://127.0.0.1:3000"), {
          _tag: "LogMatch",
          pattern: logMatchPattern,
          url: "http://127.0.0.1:3000"
        })
        Assert.equals(AppServer.Ready.http("http://127.0.0.1:3000/health"), {
          _tag: "Http",
          url: "http://127.0.0.1:3000/health"
        })
        Assert.equals(
          AppServer.Ready.http("http://127.0.0.1:3000/health", {
            expectedStatus: statusPredicate,
            interval: "50 millis"
          }),
          {
            _tag: "Http",
            url: "http://127.0.0.1:3000/health",
            expectedStatus: statusPredicate,
            interval: "50 millis"
          }
        )
        // Optional undefined properties are omitted cleanly
        Assert.equals(
          Object.keys(
            AppServer.Ready.http("http://127.0.0.1:3000/health", {
              expectedStatus: undefined,
              interval: undefined
            })
          ),
          ["_tag", "url"]
        )

        const okScript = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ready-helper:' + req.url); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const cmdServer = AppServer.command("test/ready-helper-server", {
          command: process.execPath,
          args: ["-e", okScript],
          ready: AppServer.Ready.logUrl(logUrlPattern),
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        })

        const inner = Spec.test("connects via AppServer.Ready.logUrl", () =>
          Effect.gen(function*() {
            const app = yield* AppServer.AppServer
            const body = yield* Effect.tryPromise(() => fetch(`${app.url}/ping`).then((r) => r.text()))
            Assert.strictEquals(body, "ready-helper:/ping")
          })).pipe(Spec.provide(cmdServer))

        const report = yield* runNodeSubPlan([inner])
        Assert.strictEquals(report.passed, 1)
      }))
  ]),

  Spec.suite("global fixtures (Fixture.global, globalSetup, globalRpc, WorkerInfo & overrides)", [
    Spec.test("validates five-tier LIFO teardown, Schema JSON round-trip in Fixture.global, and Fixture.WorkerInfo", () =>
      Effect.gen(function*() {
        let setupCount = 0
        let hydrateCount = 0
        const events: Array<string> = []

        class GlobalHandle extends Context.Service<GlobalHandle, {
          readonly url: string
          readonly startedAt: Date
        }>()("pilot/global/Handle") {}

        const globalDb = Fixture.global("test/global/db", {
          schema: Schema.Struct({
            url: Schema.String,
            startedAt: Schema.Date
          }),
          setup: Effect.acquireRelease(
            Effect.sync(() => {
              setupCount += 1
              events.push("global:setup")
              return { url: "postgres://127.0.0.1:5432/app", startedAt: new Date("2026-01-01T00:00:00.000Z") }
            }),
            () =>
              Effect.sync(() => {
                events.push("global:setup:release")
              })
          ),
          layer: (data) =>
            Layer.effect(
              GlobalHandle,
              Effect.acquireRelease(
                Effect.sync(() => {
                  hydrateCount += 1
                  events.push("global:hydrate")
                  return GlobalHandle.of(data)
                }),
                () =>
                  Effect.sync(() => {
                    events.push("global:hydrate:release")
                  })
              )
            )
        })

        const workerFixture = Fixture.worker(
          "test/global/worker",
          Layer.effect(
            DependentTag,
            Effect.gen(function*() {
              const handle = yield* GlobalHandle
              const workerInfo = yield* Fixture.WorkerInfo
              return yield* Effect.acquireRelease(
                Effect.sync(() => {
                  events.push(`worker:acquire:${workerInfo.index}/${workerInfo.count}`)
                  return DependentTag.of({ fromShared: handle.url.length })
                }),
                () =>
                  Effect.sync(() => {
                    events.push("worker:release")
                  })
              )
            })
          )
        ).pipe(Fixture.provide(globalDb))

        const suiteFixture = Fixture.suite(
          "test/global/suite",
          Layer.effect(
            Engine,
            Effect.acquireRelease(
              Effect.sync(() => {
                events.push("suite:acquire")
                return Engine.of({ name: "suite" })
              }),
              () =>
                Effect.sync(() => {
                  events.push("suite:release")
                })
            )
          )
        )

        const inner = Spec.suite("five-tier", [
          Spec.test("t1 reads round-tripped Date and default WorkerInfo", () =>
            Effect.gen(function*() {
              const handle = yield* GlobalHandle
              const dep = yield* DependentTag
              const eng = yield* Engine
              const info = yield* Fixture.WorkerInfo
              Assert.isTrue(handle.startedAt instanceof Date)
              Assert.strictEquals(handle.startedAt.toISOString(), "2026-01-01T00:00:00.000Z")
              Assert.strictEquals(dep.fromShared, handle.url.length)
              Assert.strictEquals(eng.name, "suite")
              Assert.strictEquals(info.index, 0)
              Assert.strictEquals(info.count, 1)
            })),
          Spec.test("t2 shares the same global and worker fixture builds", () =>
            Effect.gen(function*() {
              const handle = yield* GlobalHandle
              Assert.strictEquals(handle.url, "postgres://127.0.0.1:5432/app")
            }))
        ]).pipe(
          Spec.provide(suiteFixture),
          Spec.provide(workerFixture),
          Spec.provide(globalDb),
          Spec.sequential
        )

        const report = yield* runSubPlan([inner]).pipe(
          Effect.provideService(Fixture.WorkerInfo, { index: 0, count: 1 })
        )
        Assert.strictEquals(report.passed, 2)
        Assert.strictEquals(setupCount, 1)
        Assert.strictEquals(hydrateCount, 1)
        Assert.equals(events, [
          "global:setup",
          "global:hydrate",
          "worker:acquire:0/1",
          "suite:acquire",
          "suite:release",
          "worker:release",
          "global:hydrate:release",
          "global:setup:release"
        ])

        // Verify Schema decode/encode failure surfaces as FixtureBuildFailure with tier "global"
        const badSchemaGlobal = Fixture.global("test/global/bad-schema", {
          schema: Schema.Struct({ count: Schema.Int }),
          setup: Effect.succeed({ count: 3.14 }),
          layer: () => Layer.succeed(SharedTag, { buildId: 0 })
        })
        const badReport = yield* runSubPlan([
          Spec.test("bad schema", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
            Spec.provide(badSchemaGlobal)
          )
        ])
        Assert.strictEquals(badReport.blocked, 1)
        Assert.strictEquals(badReport.results[0]?.failure?._tag, "FixtureBuildFailure")
        if (badReport.results[0]?.failure?._tag === "FixtureBuildFailure") {
          Assert.strictEquals(badReport.results[0].failure.tier, "global")
        }

        // Verify custom Fixture.WorkerInfo: coordinator setup sees default (0/1),
        // while worker hydration, worker fixtures, and test bodies see the worker's WorkerInfo (2/4)
        let setupWorkerSeen = ""
        let hydratedWorker = ""
        let workerFixtureSeen = ""
        let testSeen = ""
        const workerAwareGlobal = Fixture.global("test/global/worker-info", {
          schema: Schema.Struct({ prefix: Schema.String }),
          setup: Effect.map(Fixture.WorkerInfo, (info) => {
            setupWorkerSeen = `${info.index}/${info.count}`
            return { prefix: "db" }
          }),
          layer: ({ prefix }) =>
            Layer.effect(
              Engine,
              Effect.map(Fixture.WorkerInfo, (info) => {
                hydratedWorker = `${prefix}_${info.index}/${info.count}`
                return Engine.of({ name: hydratedWorker })
              })
            )
        })
        const workerAwareLocal = Fixture.worker(
          "test/worker/worker-info",
          Layer.effect(
            SharedTag,
            Effect.map(Fixture.WorkerInfo, (info) => {
              workerFixtureSeen = `${info.index}/${info.count}`
              return SharedTag.of({ buildId: info.index })
            })
          )
        )
        const customWorkerReport = yield* Runner.run(
          Runner.plan({
            specs: Spec.test("sees custom worker info", () =>
              Effect.gen(function*() {
                const eng = yield* Engine
                const shared = yield* SharedTag
                const info = yield* Fixture.WorkerInfo
                testSeen = `${eng.name}:${shared.buildId}:${info.index}/${info.count}`
                Assert.strictEquals(info.index, 2)
                Assert.strictEquals(info.count, 4)
              })).pipe(Spec.provide(workerAwareLocal), Spec.provide(workerAwareGlobal))
          })
        ).pipe(
          Effect.provide(Reporter.silent),
          Effect.provideService(Fixture.WorkerInfo, { index: 2, count: 4 })
        )
        Assert.strictEquals(customWorkerReport.passed, 1)
        Assert.strictEquals(setupWorkerSeen, "0/1")
        Assert.strictEquals(hydratedWorker, "db_2/4")
        Assert.strictEquals(workerFixtureSeen, "2/4")
        Assert.strictEquals(testSeen, "db_2/4:2:2/4")
      })),

    Spec.test("runs Fixture.globalSetup once with global-to-global dependencies and blocks dependents on failure", () =>
      Effect.gen(function*() {
        let migrateRuns = 0
        const lifecycle: Array<string> = []

        const globalDb = Fixture.global("test/gsetup/db", {
          schema: Schema.Struct({ dsn: Schema.String }),
          setup: Effect.acquireRelease(
            Effect.sync(() => {
              lifecycle.push("db:setup")
              return { dsn: "sqlite://mem" }
            }),
            () => Effect.sync(() => void lifecycle.push("db:setup:close"))
          ),
          layer: ({ dsn }) =>
            Layer.effect(
              Engine,
              Effect.acquireRelease(
                Effect.sync(() => {
                  lifecycle.push(`db:hydrate:${dsn}`)
                  return Engine.of({ name: dsn })
                }),
                () => Effect.sync(() => void lifecycle.push("db:hydrate:close"))
              )
            )
        })

        const migrate = Fixture.globalSetup(
          "test/gsetup/migrate",
          Effect.gen(function*() {
            const db = yield* Engine
            migrateRuns += 1
            yield* Effect.acquireRelease(
              Effect.sync(() => void lifecycle.push(`migrate:up:${db.name}`)),
              () => Effect.sync(() => void lifecycle.push("migrate:down"))
            )
          })
        ).pipe(Fixture.provide(globalDb))

        const okSpec = Spec.suite("migrated", [
          Spec.test("a", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "sqlite://mem"))),
          Spec.test("b", () => Effect.map(Engine, (e) => Assert.strictEquals(e.name, "sqlite://mem")))
        ]).pipe(Spec.provide(migrate), Spec.provide(globalDb))

        const okReport = yield* runSubPlan([okSpec])
        Assert.strictEquals(okReport.passed, 2)
        Assert.strictEquals(migrateRuns, 1)
        Assert.equals(lifecycle, [
          "db:setup",
          "db:hydrate:sqlite://mem",
          "migrate:up:sqlite://mem",
          "migrate:down",
          "db:hydrate:close",
          "db:setup:close"
        ])

        // Failing globalSetup marks first test FixtureBuildFailure (tier "global") and second BlockedByFixture
        let failCount = 0
        const failingSetup = Fixture.globalSetup(
          "test/gsetup/broken",
          Effect.suspend(() => {
            failCount += 1
            return Effect.fail(new Error("migration failed\ndetail line"))
          })
        )
        const failReport = yield* runSubPlan([
          Spec.suite("broken-migrate", [
            Spec.test("m1", () => Effect.sync(() => Assert.isTrue(true))),
            Spec.test("m2", () => Effect.sync(() => Assert.isTrue(true)))
          ]).pipe(Spec.provide(failingSetup), Spec.sequential)
        ])
        Assert.strictEquals(failCount, 1)
        Assert.strictEquals(failReport.blocked, 2)
        Assert.strictEquals(failReport.results[0]?.failure?._tag, "FixtureBuildFailure")
        if (failReport.results[0]?.failure?._tag === "FixtureBuildFailure") {
          Assert.strictEquals(failReport.results[0].failure.tier, "global")
        }
        Assert.strictEquals(failReport.results[1]?.failure?._tag, "BlockedByFixture")
      })),

    Spec.test("executes Fixture.globalRpc (layer and service shorthand) with shared state, typed errors, defect isolation, streams, and clean teardown", () =>
      Effect.gen(function*() {
        let handlerClosed = false
        let layerClosed = false

        class PoolExhausted extends Schema.TaggedError<PoolExhausted>()("PoolExhausted", {
          reason: Schema.String
        }) {}

        const AccountRpcs = RpcGroup.make(
          Rpc.make("checkout", { success: Schema.String, error: PoolExhausted }),
          Rpc.make("explode", { success: Schema.String }),
          Rpc.make("echoDate", {
            payload: { at: Schema.Date },
            success: Schema.Date
          }),
          Rpc.make("numbers", {
            payload: { count: Schema.Int },
            success: Schema.Int,
            stream: true
          })
        )

        class AccountRpcService extends Context.Service<
          AccountRpcService,
          RpcClient.FromGroup<typeof AccountRpcs, RpcClientError.RpcClientError>
        >()("pilot/rpc/AccountRpcService") {}

        class AccountDomain extends Context.Service<AccountDomain, {
          readonly checkout: Effect.Effect<string, PoolExhausted>
          readonly explode: Effect.Effect<string>
          readonly echoDate: (at: Date) => Effect.Effect<Date>
          readonly numbers: (count: number) => Effect.Effect<ReadonlyArray<number>>
        }>()("pilot/rpc/AccountDomain") {}

        const makeHandlersLayer = () =>
          AccountRpcs.toLayer(
            Effect.gen(function*() {
              const items = yield* Effect.acquireRelease(
                Ref.make(["acct-1", "acct-2"]),
                () =>
                  Effect.sync(() => {
                    handlerClosed = true
                  })
              )
              return {
                checkout: () =>
                  Ref.modify(items, (list) =>
                    list.length > 0
                      ? [list[0]!, list.slice(1)] as const
                      : [undefined, list] as const).pipe(
                      Effect.flatMap((next) =>
                        next !== undefined
                          ? Effect.succeed(next)
                          : Effect.fail(new PoolExhausted({ reason: "empty" }))
                      )
                    ),
                explode: () => Effect.die(new Error("handler defect")),
                echoDate: ({ at }) => Effect.succeed(new Date(at.getTime() + 1000)),
                numbers: ({ count }) => Stream.range(1, count)
              }
            })
          )

        // 1. `layer` form wrapping client into a domain service
        const domainRpcFixture = Fixture.globalRpc("test/rpc/domain", {
          rpcs: AccountRpcs,
          handlers: makeHandlersLayer(),
          layer: (client) =>
            Layer.effect(
              AccountDomain,
              Effect.acquireRelease(
                Effect.succeed(
                  AccountDomain.of({
                    checkout: client.checkout().pipe(Effect.catchTag("RpcClientError", (e) => Effect.die(e))),
                    explode: client.explode().pipe(Effect.orDie),
                    echoDate: (at) => client.echoDate({ at }).pipe(Effect.orDie),
                    numbers: (count) =>
                      client.numbers({ count }).pipe(
                        Stream.runCollect,
                        Effect.orDie
                      )
                  })
                ),
                () =>
                  Effect.sync(() => {
                    layerClosed = true
                  })
              )
            )
        })

        // 2. `service` shorthand binding client directly to Context.Service
        const directRpcFixture = Fixture.globalRpc("test/rpc/direct", {
          rpcs: AccountRpcs,
          handlers: AccountRpcs.toLayer({
            checkout: () => Effect.succeed("direct-1"),
            explode: () => Effect.succeed("ok"),
            echoDate: ({ at }) => Effect.succeed(at),
            numbers: ({ count }) => Stream.range(1, count)
          }),
          service: AccountRpcService
        })

        const checkedOut: Array<string> = []
        const spec = Spec.suite("rpc", [
          Spec.test("checks out first account, round-trips Schema.Date over NDJSON, and reads stream", () =>
            Effect.gen(function*() {
              const svc = yield* AccountDomain
              checkedOut.push(yield* svc.checkout)
              const echoed = yield* svc.echoDate(new Date("2026-01-01T00:00:00.000Z"))
              Assert.isTrue(echoed instanceof Date)
              Assert.strictEquals(echoed.toISOString(), "2026-01-01T00:00:01.000Z")
              const nums = yield* svc.numbers(3)
              Assert.equals(nums, [1, 2, 3])
            })),
          Spec.test("isolates handler defects without killing sibling RPC calls", () =>
            Effect.gen(function*() {
              const svc = yield* AccountDomain
              const defectExit = yield* Effect.exit(svc.explode)
              Assert.isTrue(Exit.isFailure(defectExit))
              // Subsequent call on the same client still succeeds!
              checkedOut.push(yield* svc.checkout)
            })),
          Spec.test("propagates typed RPC domain errors", () =>
            Effect.gen(function*() {
              const svc = yield* AccountDomain
              const err = yield* Effect.flip(svc.checkout)
              Assert.strictEquals(err._tag, "PoolExhausted")
              Assert.strictEquals(err.reason, "empty")
            })),
          Spec.test("supports service shorthand", () =>
            Effect.gen(function*() {
              const client = yield* AccountRpcService
              const id = yield* client.checkout()
              Assert.strictEquals(id, "direct-1")
            }))
        ]).pipe(
          Spec.provide(domainRpcFixture),
          Spec.provide(directRpcFixture),
          Spec.sequential
        )

        const report = yield* runSubPlan([spec])
        Assert.strictEquals(report.passed, 4)
        Assert.strictEquals(report.failed, 0)
        Assert.strictEquals(report.teardownFailures.length, 0)
        Assert.equals(checkedOut, ["acct-1", "acct-2"])
        Assert.isTrue(layerClosed)
        Assert.isTrue(handlerClosed)
      })),

    Spec.test("supports Fixture.override with Fixture replacements for global/worker targets and sequential Spec.matrix global isolation", () =>
      Effect.gen(function*() {
        const trace: Array<string> = []

        const makeGlobalEngine = (id: string, label: string) =>
          Fixture.global(id, {
            schema: Schema.Struct({ label: Schema.String }),
            setup: Effect.acquireRelease(
              Effect.sync(() => {
                trace.push(`open:${label}`)
                return { label }
              }),
              () => Effect.sync(() => void trace.push(`close:${label}`))
            ),
            layer: ({ label: l }) => Layer.succeed(Engine, { name: l })
          })

        const outerGlobal = Fixture.global("test/matrix-global/outer", {
          schema: Schema.Struct({ id: Schema.Int }),
          setup: Effect.acquireRelease(
            Effect.sync(() => {
              trace.push("open:outer")
              return { id: 42 }
            }),
            () => Effect.sync(() => void trace.push("close:outer"))
          ),
          layer: ({ id }) => Layer.succeed(SharedTag, { buildId: id })
        })

        const defaultGlobal = makeGlobalEngine("test/matrix-global/engine", "default")
        const branchA = makeGlobalEngine("test/matrix-global/a", "alpha")
        const branchB = makeGlobalEngine("test/matrix-global/b", "beta")

        const seen: Array<string> = []
        const spec = Spec.test("reads global engine and outer global", () =>
          Effect.gen(function*() {
            const eng = yield* Engine
            const shared = yield* SharedTag
            seen.push(`${eng.name}:${shared.buildId}`)
            Assert.strictEquals(shared.buildId, 42)
          })).pipe(
            Spec.provide(defaultGlobal),
            Spec.matrix(
              {
                a: Fixture.override(defaultGlobal, branchA),
                b: Fixture.override(defaultGlobal, branchB)
              },
              { tagPrefix: "env" }
            ),
            Spec.provide(outerGlobal)
          )

        const report = yield* runSubPlan([spec])
        Assert.strictEquals(report.passed, 2)
        Assert.equals(seen, ["alpha:42", "beta:42"])
        // Sequential matrix closes branch A's global BEFORE opening branch B's global,
        // while outerGlobal stays alive across both and closes LAST.
        Assert.equals(trace, [
          "open:outer",
          "open:alpha",
          "close:alpha",
          "open:beta",
          "close:beta",
          "close:outer"
        ])

        // Also verify overriding a worker-tier fixture with a global-tier Fixture
        const workerEngine = Fixture.worker("test/override/worker-eng", Layer.succeed(Engine, { name: "local" }))
        const globalReplacement = makeGlobalEngine("test/override/global-eng", "promoted-global")
        let promotedName = ""
        const promotedReport = yield* runSubPlan([
          Spec.test("reads promoted global override", () =>
            Effect.map(Engine, (e) => {
              promotedName = e.name
              Assert.strictEquals(e.name, "promoted-global")
            })).pipe(
              Spec.provide(workerEngine),
              Spec.override(Fixture.override(workerEngine, globalReplacement))
            )
        ])
        Assert.strictEquals(promotedReport.passed, 1)
        Assert.strictEquals(promotedName, "promoted-global")
      })),

    Spec.test("supports AppServer.inProcess at default worker tier and opt-in global tier, and round-trips Reporter.RunnerEvent Schema", () =>
      Effect.gen(function*() {
        const routes = HttpRouter.add("GET", "/tier", HttpServerResponse.text("ok"))
        const httpLayer = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }))
        )

        const globalServer = AppServer.inProcess("test/in-process-global", httpLayer, { tier: "global" })
        Assert.strictEquals(globalServer.tier, "global")

        const defaultWorkerServer = AppServer.inProcess("test/in-process-worker", httpLayer)
        Assert.strictEquals(defaultWorkerServer.tier, "worker")

        const report = yield* runSubPlan([
          Spec.test("hits global inProcess server", () =>
            Effect.gen(function*() {
              const app = yield* AppServer.AppServer
              const text = yield* Effect.tryPromise(() => fetch(`${app.url}/tier`).then((r) => r.text()))
              Assert.strictEquals(text, "ok")
            })).pipe(Spec.provide(globalServer))
        ])
        Assert.strictEquals(report.passed, 1)

        // Verify Reporter.RunnerEvent Schema round-trip including global/worker tiers, workers & workerId
        const codec = Schema.fromJsonString(Reporter.RunnerEvent)
        const encode = Schema.encodeSync(codec)
        const decode = Schema.decodeUnknownSync(codec)
        const sampleResult: Reporter.TestResult = {
          id: "t#1",
          path: ["suite", "t1"],
          name: "t1",
          tags: ["unit"],
          site: "test.spec.ts:1:1",
          status: "passed",
          attempts: 1,
          durationMs: 5,
          assertionCount: 1,
          steps: [],
          artifacts: [],
          workerId: 2
        }
        const sampleEvents: ReadonlyArray<Reporter.RunnerEvent> = [
          { _tag: "RunStarted", totalTests: 1, workers: 4, seed: 42, suiteCounts: { suite: 1 } },
          { _tag: "FixtureBuilt", fixtureId: "app/db", tier: "global", durationMs: 12 },
          { _tag: "FixtureBuilt", fixtureId: "app/browser", tier: "worker", durationMs: 45, workerId: 2 },
          { _tag: "TestStarted", id: "t#1", path: ["suite", "t1"], attempt: 1, workerId: 2 },
          {
            _tag: "FixtureFailed",
            fixtureId: "app/db",
            failure: {
              _tag: "FixtureBuildFailure",
              phase: "fixture-build",
              fixtureId: "app/db",
              tier: "global",
              message: "boom"
            },
            workerId: 2
          },
          { _tag: "TestFinished", result: sampleResult, workerId: 2 },
          {
            _tag: "RunFinished",
            report: {
              passed: 1,
              flaky: 0,
              failed: 0,
              skipped: 0,
              blocked: 0,
              total: 1,
              durationMs: 10,
              preRunFailures: [],
              teardownFailures: [],
              results: [sampleResult]
            }
          }
        ]
        for (const ev of sampleEvents) {
          const decoded = decode(encode(ev))
          Assert.equals(decoded, ev)
        }
      })),

    Spec.test("isolates Fixture.globalRpc handler Context from test services/TestClock and cleans up partial global build failures immediately", () =>
      Effect.gen(function*() {
        // 1. Context isolation: test's Spec.provideEach service & bridged TestClock must NOT leak into globalRpc handlers
        const IsoRpcs = RpcGroup.make(
          Rpc.make("readEngineAfterSleep", { success: Schema.String })
        )
        class IsoClient extends Context.Service<
          IsoClient,
          RpcClient.FromGroup<typeof IsoRpcs, RpcClientError.RpcClientError>
        >()("pilot/rpc/IsoClient") {}

        const globalEngine = Fixture.global("test/rpc-iso/engine", {
          schema: Schema.Struct({ name: Schema.String }),
          setup: Effect.succeed({ name: "coordinator-engine" }),
          layer: ({ name }) => Layer.succeed(Engine, { name })
        })

        const isoRpc = Fixture.globalRpc("test/rpc-iso/rpc", {
          rpcs: IsoRpcs,
          handlers: IsoRpcs.toLayer({
            readEngineAfterSleep: Effect.fnUntraced(function*() {
              // Uses live Clock — must NOT freeze even when calling test uses bridged TestClock!
              yield* Effect.sleep("10 millis")
              const eng = yield* Engine
              return eng.name
            })
          }),
          service: IsoClient
        }).pipe(Fixture.provide(globalEngine))

        const isoSpec = Spec.test("caller services and bridged TestClock do not leak into globalRpc handler", () =>
          Effect.gen(function*() {
            const localEng = yield* Engine
            Assert.strictEquals(localEng.name, "test-local-engine")
            const client = yield* IsoClient
            const handlerEng = yield* client.readEngineAfterSleep()
            Assert.strictEquals(handlerEng, "coordinator-engine")
          })).pipe(
            Spec.provideEach(Layer.succeed(Engine, { name: "test-local-engine" })),
            Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock())),
            Spec.provide(isoRpc),
            Spec.timeout("2 seconds")
          )

        const isoReport = yield* runSubPlan([isoSpec])
        Assert.strictEquals(isoReport.passed, 1)
        Assert.strictEquals(isoReport.failed, 0)

        // 2. Partial build failures release already-acquired global resources IMMEDIATELY (not deferred until run end)
        const releases: Array<string> = []
        let globalReleasedBeforeTestB = false

        const failingHydrateGlobal = Fixture.global("test/partial/global-value", {
          schema: Schema.Struct({ ok: Schema.Boolean }),
          setup: Effect.acquireRelease(
            Effect.succeed({ ok: true }),
            () => Effect.sync(() => void releases.push("value:setup"))
          ),
          layer: () => Layer.effect(Engine, Effect.fail(new Error("hydrate failed")))
        })

        const failingPartialSetup = Fixture.globalSetup(
          "test/partial/global-setup",
          Effect.gen(function*() {
            yield* Effect.acquireRelease(
              Effect.void,
              () => Effect.sync(() => void releases.push("setup:step1"))
            )
            return yield* Effect.fail(new Error("step2 failed"))
          })
        )

        const PartialRpcs = RpcGroup.make(Rpc.make("ping", { success: Schema.String }))
        const failingRpcHydrate = Fixture.globalRpc("test/partial/global-rpc", {
          rpcs: PartialRpcs,
          handlers: PartialRpcs.toLayer(
            Effect.acquireRelease(
              Effect.succeed({ ping: () => Effect.succeed("pong") }),
              () => Effect.sync(() => void releases.push("rpc:handlers"))
            )
          ),
          layer: () => Layer.effect(SharedTag, Effect.fail(new Error("rpc hydrate failed")))
        })

        const partialSpec = Spec.suite("partial-cleanup", [
          Spec.test("fails value hydrate", () => Effect.map(Engine, (e) => Assert.defined(e))).pipe(
            Spec.provide(failingHydrateGlobal)
          ),
          Spec.test("fails globalSetup step2", () => Effect.sync(() => Assert.isTrue(true))).pipe(
            Spec.provide(failingPartialSetup)
          ),
          Spec.test("fails rpc hydrate", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
            Spec.provide(failingRpcHydrate)
          ),
          Spec.test("observes immediate release before run end", () =>
            Effect.sync(() => {
              globalReleasedBeforeTestB = releases.includes("value:setup") &&
                releases.includes("setup:step1") &&
                releases.includes("rpc:handlers")
              Assert.isTrue(globalReleasedBeforeTestB)
            }))
        ]).pipe(Spec.sequential)

        const partialReport = yield* runSubPlan([partialSpec])
        Assert.strictEquals(partialReport.blocked, 3)
        Assert.strictEquals(partialReport.passed, 1)
        Assert.isTrue(globalReleasedBeforeTestB)
      })),

    Spec.test("detects circular Fixture.override cycles, promotes attempt->suite overrides, shares global upstreams across worker matrix branches, and guards untyped overrides", () =>
      Effect.gen(function*() {
        // 1. Self-referencing override cycle fails fast with FixtureBuildFailure instead of deadlocking
        const baseDb = Fixture.worker("test/cycle/base", Layer.succeed(SharedTag, { buildId: 1 }))
        const wrappingDb = Fixture.worker(
          "test/cycle/wrap",
          Layer.effect(SharedTag, Effect.map(SharedTag, (s) => ({ buildId: s.buildId + 1 })))
        ).pipe(Fixture.provide(baseDb))

        const cycleReport = yield* runSubPlan([
          Spec.test("fails on cycle", () => Effect.map(SharedTag, (s) => Assert.defined(s))).pipe(
            Spec.provide(baseDb),
            Spec.override(Fixture.override(baseDb, wrappingDb))
          )
        ])
        Assert.strictEquals(cycleReport.blocked, 1)
        Assert.strictEquals(cycleReport.results[0]?.failure?._tag, "FixtureBuildFailure")
        Assert.includes(cycleReport.results[0]?.failure?.message ?? "", "Circular fixture dependency")

        // 2. Promoting an outer attempt fixture to suite tier via Fixture.override builds ONCE for the overridden suite
        let suiteOverrideBuilds = 0
        const outerAttempt = Fixture.attempt("test/promote/target", Layer.succeed(SharedTag, { buildId: 0 }))
        const suiteReplacement = Fixture.suite(
          "test/promote/suite-rep",
          Layer.effect(SharedTag, Effect.sync(() => ({ buildId: ++suiteOverrideBuilds })))
        )

        const promoteSeen: Array<number> = []
        const promoteSpec = Spec.suite("outer", [
          Spec.suite("inner-promoted", [
            Spec.test("p1", () => Effect.map(SharedTag, (s) => void promoteSeen.push(s.buildId))),
            Spec.test("p2", () => Effect.map(SharedTag, (s) => void promoteSeen.push(s.buildId)))
          ]).pipe(Spec.override(Fixture.override(outerAttempt, suiteReplacement)), Spec.sequential)
        ]).pipe(Spec.provide(outerAttempt))

        const promoteReport = yield* runSubPlan([promoteSpec])
        Assert.strictEquals(promoteReport.passed, 2)
        Assert.strictEquals(suiteOverrideBuilds, 1)
        Assert.equals(promoteSeen, [1, 1])

        // 3. Shared "global" upstream attached to "worker" matrix branches builds ONCE across both branches
        let sharedGlobalBuilds = 0
        const sharedGlobal = Fixture.global("test/matrix-up/global", {
          schema: Schema.Struct({ token: Schema.String }),
          setup: Effect.sync(() => {
            sharedGlobalBuilds += 1
            return { token: `tok-${sharedGlobalBuilds}` }
          }),
          layer: ({ token }) => Layer.succeed(SharedTag, { buildId: token.length })
        })
        const makeBranchWorker = (name: string) =>
          Fixture.worker(
            `test/matrix-up/${name}`,
            Layer.effect(Engine, Effect.map(SharedTag, (s) => Engine.of({ name: `${name}:${s.buildId}` })))
          ).pipe(Fixture.provide(sharedGlobal))

        const branchResults: Array<string> = []
        const matrixUpSpec = Spec.test("reads worker derived from shared global", () =>
          Effect.map(Engine, (e) => {
            branchResults.push(e.name)
            Assert.includes(e.name, ":5")
          })).pipe(
            Spec.matrix({
              chrome: makeBranchWorker("chrome"),
              firefox: makeBranchWorker("firefox")
            })
          )
        const matrixUpReport = yield* runSubPlan([matrixUpSpec])
        Assert.strictEquals(matrixUpReport.passed, 2)
        Assert.strictEquals(sharedGlobalBuilds, 1)
        Assert.equals(branchResults, ["chrome:5", "firefox:5"])

        // 4. Runtime TypeError guards reject untyped raw Layer on global target and narrower Fixture overrides
        let threwRawLayer = false
        try {
          ;(Fixture.override as unknown as (a: unknown, b: unknown) => unknown)(
            sharedGlobal,
            Layer.succeed(SharedTag, { buildId: 99 })
          )
        } catch (err) {
          threwRawLayer = err instanceof TypeError
        }
        Assert.isTrue(threwRawLayer)

        let threwNarrower = false
        try {
          ;(Fixture.override as unknown as (a: unknown, b: unknown) => unknown)(
            sharedGlobal,
            baseDb
          )
        } catch (err) {
          threwNarrower = err instanceof TypeError
        }
        Assert.isTrue(threwNarrower)
      })),

    Spec.test(
      "captures Spec.annotate, Spec.withAnnotations, Spec.note, Spec.attach, Effect log annotations, and fixture annotations",
      () =>
        Effect.gen(function*() {
          // 1. Outside a test run (fresh Effect runtime with no RunnerHooksRef), context helpers are safe no-ops
          yield* Effect.promise(() =>
            Effect.runPromise(
              Effect.all([
                Spec.annotate("outside", 1),
                Spec.withAnnotations(Effect.void, "outsideKey", "v"),
                Spec.note("outside note", { ignored: true }),
                Spec.attach("outside.txt", "ignored")
              ])
            )
          )

          // 2. Shared suite fixture, test-tier fixture, attempt-tier beforeEach, overwrite in loop,
          //    Redacted + circular value safety, Effect.annotateLogsScoped + Spec.forEach(Effect.annotateLogs),
          //    chronological notes, and failure-gated attachments
          const sharedFx = Fixture.suite(
            "test/ctx/shared",
            Layer.effectDiscard(Spec.annotate({ suiteHost: "http://127.0.0.1:4000", sharedOverride: "from-suite" }))
          )
          const perTestFx = Fixture.test(
            "test/ctx/per-test",
            Layer.effectDiscard(Spec.annotate("testFixture", "ready"))
          )

          let flakyAttempt = 0
          const capturedArtifacts: Array<Reporter.CapturedArtifact> = []
          const ctxSuite = Spec.suite("ctx", [
            Spec.test("fails with merged annotations, notes, and attachments", () =>
              Effect.gen(function*() {
                yield* Effect.annotateLogsScoped({ fromLogScoped: "yes", logVsExplicit: "log" })
                for (let i = 0; i < 3; i++) {
                  yield* Spec.annotate("rowIndex", i)
                }
                const circular: Record<string, unknown> = { name: "loop" }
                circular.self = circular
                yield* Spec.annotate({
                  sharedOverride: "from-test",
                  logVsExplicit: "explicit",
                  secret: Redacted.make("super-secret-token"),
                  circular
                })
                yield* Spec.note("seeded cart", { items: 3 })
                yield* Spec.note("calling checkout")
                yield* Spec.attach("payload.json", { status: 402, ok: false })
                yield* Spec.attach("raw.bin", new Uint8Array([1, 2, 3]))
                Assert.strictEquals(402, 200)
              })),

            Spec.test("passing test discards default on-failure attachments", () =>
              Effect.gen(function*() {
                yield* Spec.annotate("userId", 77)
                yield* Spec.attach("unused.txt", "should not flush")
                Assert.strictEquals(1, 1)
              })),

            Spec.test("artifacts: always flushes Spec.attach on pass", () =>
              Effect.gen(function*() {
                yield* Spec.attach("always.json", { ok: true })
                Assert.strictEquals(1, 1)
              })).pipe(Spec.artifacts("always")),

            Spec.test("artifacts: off suppresses Spec.attach on failure", () =>
              Effect.gen(function*() {
                yield* Spec.attach("suppressed.txt", "nope")
                Assert.fail("no artifacts")
              })).pipe(Spec.artifacts("off")),

            Spec.test("isolates Spec.withAnnotations across concurrent fibers and pops on success", () =>
              Effect.gen(function*() {
                yield* Spec.annotate("base", "root")
                yield* Effect.sync(() => 1).pipe(Spec.withAnnotations("transient", "should-pop"))
                yield* Effect.all([
                  Effect.gen(function*() {
                    yield* Spec.annotate("branch", "winner-sleep")
                    yield* Effect.sleep("80 millis")
                  }).pipe(Spec.withAnnotations({ tenant: "acme" })),
                  Effect.gen(function*() {
                    yield* Spec.annotate("branch", "failing-branch")
                    yield* Effect.sleep("10 millis")
                    Assert.fail("branch boom")
                  }).pipe(Spec.withAnnotations({ tenant: "globex", userId: 202 }))
                ], { concurrency: "unbounded" })
              })),

            Spec.test("captures in-flight Spec.withAnnotations and log annotations on TimeoutFailure", () =>
              Effect.gen(function*() {
                yield* Effect.annotateLogsScoped("timeoutLog", "active")
                return yield* Effect.never.pipe(Spec.withAnnotations("inflightTenant", "hang-corp"))
              })).pipe(Spec.timeout("40 millis")),

            Spec.test("records per-attempt annotations on priorFailures across retries", () =>
              Effect.gen(function*() {
                flakyAttempt += 1
                yield* Spec.annotate("attemptTag", `try-${flakyAttempt}`)
                yield* Spec.note(`attempt ${flakyAttempt} ran`)
                Assert.isTrue(flakyAttempt >= 2)
              })).pipe(Spec.retry(1)),

            Spec.test("caps annotations at 64 entries and notes at 50 tail entries", () =>
              Effect.gen(function*() {
                for (let i = 0; i < 70; i++) {
                  yield* Spec.annotate(`k${i}`, i)
                }
                for (let i = 0; i < 60; i++) {
                  yield* Spec.note(`note-${i}`)
                }
                Assert.fail("cap check")
              }))
          ]).pipe(
            Spec.beforeEach(Spec.annotate("beforeEachRan", true)),
            Spec.forEach(Effect.annotateLogs({ forEachEnv: "staging" })),
            Spec.provide(perTestFx),
            Spec.provide(sharedFx)
          )

          const report = yield* Runner.run(Runner.plan({ specs: [ctxSuite] })).pipe(
            Effect.provide(
              Layer.succeed(
                Reporter.TestReporter,
                Reporter.TestReporter.of({
                  onEvent: () => Effect.void,
                  onArtifact: (art) =>
                    Effect.sync(() => {
                      capturedArtifacts.push(art)
                    })
                })
              )
            )
          )

          const byName = new Map(report.results.map((r) => [r.name, r]))

          const failMerged = byName.get("fails with merged annotations, notes, and attachments")!
          Assert.strictEquals(failMerged.status, "failed")
          Assert.strictEquals(failMerged.annotations?.suiteHost, "http://127.0.0.1:4000")
          Assert.strictEquals(failMerged.annotations?.testFixture, "ready")
          Assert.strictEquals(failMerged.annotations?.beforeEachRan, "true")
          Assert.strictEquals(failMerged.annotations?.forEachEnv, "staging")
          Assert.strictEquals(failMerged.annotations?.fromLogScoped, "yes")
          Assert.strictEquals(failMerged.annotations?.sharedOverride, "from-test")
          Assert.strictEquals(failMerged.annotations?.logVsExplicit, "explicit")
          Assert.strictEquals(failMerged.annotations?.rowIndex, "2")
          Assert.strictEquals(failMerged.annotations?.secret, "<redacted>")
          Assert.includes(failMerged.annotations?.circular ?? "", "[Circular]")
          Assert.strictEquals(failMerged.notes?.length, 2)
          Assert.strictEquals(failMerged.notes?.[0]?.message, "seeded cart")
          Assert.strictEquals(failMerged.notes?.[0]?.data, "{\"items\":3}")
          Assert.strictEquals(failMerged.notes?.[1]?.message, "calling checkout")
          Assert.isUndefined(failMerged.notes?.[1]?.data)
          Assert.equals(
            failMerged.artifacts.map((a) => `${a.name}:${a.mediaType}`),
            ["payload.json:application/json", "raw.bin:application/octet-stream"]
          )
          Assert.isTrue(capturedArtifacts.some((a) => a.artifact.name === "payload.json"))

          const passDiscard = byName.get("passing test discards default on-failure attachments")!
          Assert.strictEquals(passDiscard.status, "passed")
          Assert.strictEquals(passDiscard.annotations?.suiteHost, "http://127.0.0.1:4000")
          Assert.strictEquals(passDiscard.annotations?.userId, "77")
          Assert.strictEquals(passDiscard.artifacts.length, 0)

          const alwaysPass = byName.get("artifacts: always flushes Spec.attach on pass")!
          Assert.strictEquals(alwaysPass.status, "passed")
          Assert.equals(alwaysPass.artifacts.map((a) => a.name), ["always.json"])

          const offFail = byName.get("artifacts: off suppresses Spec.attach on failure")!
          Assert.strictEquals(offFail.status, "failed")
          Assert.strictEquals(offFail.artifacts.length, 0)

          const concurrentFail = byName.get(
            "isolates Spec.withAnnotations across concurrent fibers and pops on success"
          )!
          Assert.strictEquals(concurrentFail.status, "failed")
          Assert.strictEquals(concurrentFail.annotations?.base, "root")
          Assert.strictEquals(concurrentFail.annotations?.tenant, "globex")
          Assert.strictEquals(concurrentFail.annotations?.userId, "202")
          Assert.strictEquals(concurrentFail.annotations?.branch, "failing-branch")
          Assert.isUndefined(concurrentFail.annotations?.transient)

          const timeoutRes = byName.get(
            "captures in-flight Spec.withAnnotations and log annotations on TimeoutFailure"
          )!
          Assert.strictEquals(timeoutRes.status, "failed")
          Assert.strictEquals(timeoutRes.failure?._tag, "TimeoutFailure")
          Assert.strictEquals(timeoutRes.annotations?.timeoutLog, "active")
          Assert.strictEquals(timeoutRes.annotations?.inflightTenant, "hang-corp")

          const flakyRes = byName.get("records per-attempt annotations on priorFailures across retries")!
          Assert.strictEquals(flakyRes.status, "passed")
          Assert.strictEquals(flakyRes.flaky, true)
          Assert.strictEquals(flakyRes.annotations?.attemptTag, "try-2")
          Assert.strictEquals(flakyRes.priorFailures?.[0]?.annotations?.attemptTag, "try-1")
          Assert.strictEquals(flakyRes.priorFailures?.[0]?.notes?.[0]?.message, "attempt 1 ran")

          const cappedRes = byName.get("caps annotations at 64 entries and notes at 50 tail entries")!
          Assert.strictEquals(cappedRes.status, "failed")
          Assert.defined(cappedRes.annotations?.["…"])
          Assert.strictEquals(cappedRes.notes?.length, 50)
          Assert.strictEquals(cappedRes.notes?.[0]?.message, "note-10")
          Assert.strictEquals(cappedRes.notes?.[49]?.message, "note-59")

          // 3. Edge cases: Spec.prop shrinking isolation, caught Spec.withAnnotations,
          //    Spec.forEach(Spec.withAnnotations), ArtifactPolicy="on-retry", popped overflow isolation,
          //    cached failed fixture annotations, and control-char/multiline sanitization
          let onRetryAttempt = 0
          const failingSharedFx = Fixture.suite(
            "test/ctx/failing-shared",
            Layer.effectDiscard(
              Effect.gen(function*() {
                yield* Spec.annotate("brokenHost", "http://bad.local")
                return yield* Effect.fail(new Error("boom-shared"))
              })
            )
          )

          const edgeSuite = Spec.suite("ctx-edges", [
            Spec.prop("prop isolates shrinking annotations, notes, logs, and attachments", [Schema.Int], (n) =>
              Effect.gen(function*() {
                yield* Spec.annotate("candidate", n)
                yield* Effect.annotateLogsScoped("scopedN", n)
                yield* Spec.note(`probed ${n}`)
                yield* Spec.attach("probe.json", { n })
                yield* Effect.sync(() => {
                  Assert.isTrue(n < 5)
                }).pipe(Spec.withAnnotations("branchVal", n))
              }), { runs: 40, seed: 42 }),

            Spec.test("caught withAnnotations and step failures do not leak onto pass", () =>
              Effect.gen(function*() {
                yield* Effect.exit(
                  Spec.step(
                    "caught step",
                    Effect.fail("expected-404")
                  ).pipe(Spec.withAnnotations({ probe: "caught" }))
                )
                Assert.strictEquals(1, 1)
              })),

            Spec.test("caught withAnnotations does not mask a later real failure", () =>
              Effect.gen(function*() {
                yield* Effect.option(Effect.fail("miss").pipe(Spec.withAnnotations({ tenant: "stale" })))
                return yield* Effect.sync(() =>
                  Assert.fail("real boom")
                ).pipe(
                  Spec.withAnnotations({ tenant: "real", orderId: "ord_9" })
                )
              })),

            Spec.test("succeeded overflowing withAnnotations does not leak overflow marker", () =>
              Effect.gen(function*() {
                yield* Spec.annotate("kept", "yes")
                const huge: Record<string, number> = {}
                for (let i = 0; i < 70; i++) {
                  huge[`over_${i}`] = i
                }
                yield* Effect.void.pipe(Spec.withAnnotations(huge))
                Assert.strictEquals(1, 1)
              })),

            Spec.test("on-retry skips Spec.attach on attempt 1 and flushes on attempt 2 failure", () =>
              Effect.gen(function*() {
                onRetryAttempt += 1
                yield* Spec.attach(`try-${onRetryAttempt}.txt`, `attempt ${onRetryAttempt}`)
                Assert.fail(`fail ${onRetryAttempt}`)
              })).pipe(Spec.retry(1), Spec.artifacts("on-retry")),

            Spec.test("sanitizes newlines and ANSI in keys, Error values, and notes", () =>
              Effect.gen(function*() {
                yield* Spec.annotate("bad\nkey\u001b[31m", new Error("line1\nline2\u001b[31m"))
                yield* Spec.note("note1\nnote2\u001b[31m")
                Assert.fail("sanitize check")
              })),

            Spec.suite("forEach-withAnnotations", [
              Spec.test("keeps in-body Spec.annotate on pass", () =>
                Effect.gen(function*() {
                  yield* Spec.annotate("userId", 555)
                  Assert.strictEquals(1, 1)
                })),
              Spec.test(
                "keeps in-body Spec.annotate on post-body VacuousTest failure",
                () =>
                  Effect.gen(function*() {
                    yield* Spec.annotate("userId", 666)
                  }),
                { allowZeroAssertions: false }
              )
            ]).pipe(Spec.forEach(Spec.withAnnotations({ service: "billing" }))),

            Spec.suite("cached-failed-fx", [
              Spec.test("first blocked", () =>
                Effect.sync(() =>
                  Assert.isTrue(true)
                )),
              Spec.test("second blocked", () => Effect.sync(() => Assert.isTrue(true)))
            ]).pipe(Spec.provide(failingSharedFx))
          ])

          const edgeReport = yield* runSubPlan([edgeSuite])
          const edgeByName = new Map(edgeReport.results.map((r) => [r.name, r]))

          const propRes = edgeByName.get("prop isolates shrinking annotations, notes, logs, and attachments")!
          Assert.strictEquals(propRes.status, "failed")
          Assert.strictEquals(propRes.annotations?.candidate, "5")
          Assert.strictEquals(propRes.annotations?.scopedN, "5")
          Assert.strictEquals(propRes.annotations?.branchVal, "5")
          Assert.strictEquals(propRes.notes?.length, 1)
          Assert.strictEquals(propRes.notes?.[0]?.message, "probed 5")
          Assert.strictEquals(propRes.artifacts.length, 1)
          Assert.strictEquals(propRes.artifacts[0]?.name, "probe.json")

          const caughtPass = edgeByName.get("caught withAnnotations and step failures do not leak onto pass")!
          Assert.strictEquals(caughtPass.status, "passed")
          Assert.isUndefined(caughtPass.annotations)

          const caughtThenFail = edgeByName.get("caught withAnnotations does not mask a later real failure")!
          Assert.strictEquals(caughtThenFail.status, "failed")
          Assert.strictEquals(caughtThenFail.annotations?.tenant, "real")
          Assert.strictEquals(caughtThenFail.annotations?.orderId, "ord_9")

          const overflowPass = edgeByName.get("succeeded overflowing withAnnotations does not leak overflow marker")!
          Assert.strictEquals(overflowPass.status, "passed")
          Assert.strictEquals(overflowPass.annotations?.kept, "yes")
          Assert.isUndefined(overflowPass.annotations?.["…"])

          const onRetryRes = edgeByName.get("on-retry skips Spec.attach on attempt 1 and flushes on attempt 2 failure")!
          Assert.strictEquals(onRetryRes.status, "failed")
          Assert.strictEquals(onRetryRes.priorFailures?.[0]?.artifacts.length, 0)
          Assert.equals(onRetryRes.artifacts.map((a) => a.name), ["try-2.txt"])

          const sanitizedRes = edgeByName.get("sanitizes newlines and ANSI in keys, Error values, and notes")!
          Assert.strictEquals(sanitizedRes.status, "failed")
          const sanitizedEntries = Object.entries(sanitizedRes.annotations ?? {})
          Assert.strictEquals(sanitizedEntries.length, 1)
          Assert.strictEquals(sanitizedEntries[0]![0].includes("\n"), false)
          Assert.strictEquals(sanitizedEntries[0]![0].includes("\u001b"), false)
          Assert.strictEquals(sanitizedEntries[0]![1].includes("\n"), false)
          Assert.strictEquals(sanitizedEntries[0]![1].includes("\u001b"), false)
          Assert.strictEquals((sanitizedRes.notes?.[0]?.message ?? "").includes("\n"), false)
          Assert.strictEquals((sanitizedRes.notes?.[0]?.message ?? "").includes("\u001b"), false)

          const forEachPass = edgeByName.get("keeps in-body Spec.annotate on pass")!
          Assert.strictEquals(forEachPass.status, "passed")
          Assert.strictEquals(forEachPass.annotations?.service, "billing")
          Assert.strictEquals(forEachPass.annotations?.userId, "555")

          const forEachPostFail = edgeByName.get("keeps in-body Spec.annotate on post-body VacuousTest failure")!
          Assert.strictEquals(forEachPostFail.status, "failed")
          Assert.strictEquals(forEachPostFail.annotations?.service, "billing")
          Assert.strictEquals(forEachPostFail.annotations?.userId, "666")

          const blocked1 = edgeByName.get("first blocked")!
          const blocked2 = edgeByName.get("second blocked")!
          Assert.strictEquals(blocked1.annotations?.brokenHost, "http://bad.local")
          Assert.strictEquals(blocked2.annotations?.brokenHost, "http://bad.local")
        })
    )
  ])
])

export default runnerSelfSpec
