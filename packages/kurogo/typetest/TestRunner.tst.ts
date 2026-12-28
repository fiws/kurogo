import { Context, Effect, Exit, Layer, pipe, Schedule, Schema } from "effect"
import type * as HttpServer from "effect/http/HttpServer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Stream from "effect/Stream"
import type * as TestClock from "effect/testing/TestClock"
import type { Component, View } from "effect/ui"
import type { Case } from "effect/ui/testing"
import { BrowserPool } from "kurogo"
import {
  AppServer,
  Assert,
  Fixture,
  Play,
  PlayFixture,
  type Reporter,
  Runner,
  Spec,
  type Workbench
} from "kurogo/testing"
import { describe, expect, it } from "tstyche"

class Db extends Context.Service<Db, { readonly query: () => Effect.Effect<string> }>()("typetest/Db") {}
class Cache extends Context.Service<Cache, { readonly get: () => Effect.Effect<string> }>()("typetest/Cache") {}
class FsDep extends Context.Service<FsDep, { readonly read: () => string }>()("typetest/FsDep") {}
class ForeignHost extends Context.Service<ForeignHost, { readonly kind: "foreign" }>()("typetest/ForeignHost") {}
class DomainErr extends Schema.TaggedError<DomainErr>()("DomainErr", { code: Schema.Int }) {}
class OtherErr extends Schema.TaggedError<OtherErr>()("OtherErr", { reason: Schema.String }) {}

interface ForeignElements extends View.Elements {
  readonly Host: ForeignHost
  readonly Elements: { readonly box: { readonly Props: {}; readonly Events: {} } }
}
declare const foreignCase: Case.Case<
  Component.Members<"Foreign", {}, boolean, never, never, never, ForeignElements, never>,
  never
>

declare const dbRunFixture: Fixture.Fixture<Db, never, never, "run", "any">
declare const cacheRunFixture: Fixture.Fixture<Cache, never, never, "run", "any">
declare const dbAttemptFixture: Fixture.Fixture<Db, never, never, "attempt", "any">
declare const cacheSuiteNeedsDb: Fixture.Fixture<Cache, never, Db, "suite", "any">
declare const cacheRunNeedsDb: Fixture.Fixture<Cache, never, Db, "run", "any">
declare const poolFixture: Fixture.Fixture<BrowserPool.BrowserPool, never, never, "run", "live">
declare const appServerFixture: Fixture.Fixture<AppServer.AppServer, never, never, "run", "live">
declare const anyAppServerFixture: Fixture.Fixture<AppServer.AppServer, never, never, "run", "any">
declare const dbLayerNeedingFs: Layer.Layer<Db, never, FsDep>
declare const cacheOnlyLayer: Layer.Layer<Cache>
declare const outerAttemptHandle: Spec.Handle<number, "attempt">
declare const outerSuiteHandle: Spec.Handle<number, "suite">
declare const cond: boolean

describe("kurogo/testing compile-time guarantees", () => {
  it("tracks Spec requirements and enforces Spec.runnable closed-world R = never", () => {
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))

    expect(needsDb).type.toBe<Spec.Spec<Db, "any">>()
    expect(Spec.runnable).type.not.toBeCallableWith(needsDb)

    const closed = needsDb.pipe(Spec.provide(dbRunFixture))
    expect(closed).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.runnable(closed)).type.toBe<Spec.Spec<never, "any">>()
  })

  it("rejects async/Promise, nested Effect, non-void, partial unions, and any in Spec.test and Spec.prop", () => {
    Spec.test("ok", () => Assert.isTrue(true))
    Spec.prop("ok prop", [Schema.Int], (n) => Assert.strictEqual(n, n))

    // Spec.test rejections
    expect(Spec.test).type.not.toBeCallableWith("async", async () => {})
    expect(Spec.test).type.not.toBeCallableWith("plain", () => undefined)
    expect(Spec.test).type.not.toBeCallableWith("number", () => Effect.succeed(42))
    expect(Spec.test).type.not.toBeCallableWith("nested", () => Effect.succeed(Assert.isTrue(true)))
    expect(Spec.test).type.not.toBeCallableWith("any", () => (undefined as any))
    expect(Spec.test).type.not.toBeCallableWith("partial undefined", () => {
      if (cond) return Assert.isTrue(true)
    })
    const unionEff = (cond ? Effect.fail("e1" as const) : Effect.succeed(42)) as
      | Effect.Effect<void, "e1">
      | Effect.Effect<number, "e2">
    expect(Spec.test).type.not.toBeCallableWith("partial non-void union", () => unionEff)

    // Spec.prop rejections (including `any`, non-void, and partial unions while preserving contextual typing)
    expect(Spec.prop).type.not.toBeCallableWith("any prop", [Schema.Int], (n: number) => (n as any))
    expect(Spec.prop).type.not.toBeCallableWith("non-void prop", [Schema.Int], (n: number) => Effect.succeed(n))
    expect(Spec.prop).type.not.toBeCallableWith(
      "union prop",
      [Schema.Int],
      (n: number) => n > 0 ? Assert.isTrue(true) : undefined
    )
    expect(Spec.prop).type.not.toBeCallableWith("promise prop", [Schema.Int], async () => {})
  })

  it("enforces four-tier ordering on Fixture.provide, provideMerge, and union tiers", () => {
    const valid = cacheSuiteNeedsDb.pipe(Fixture.provide(dbRunFixture))
    expect(valid).type.toBe<Fixture.Fixture<Cache, never, never, "suite", "any">>()

    const merged = cacheSuiteNeedsDb.pipe(Fixture.provideMerge(dbRunFixture))
    expect(merged).type.toBe<Fixture.Fixture<Db | Cache, never, never, "suite", "any">>()

    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(cacheRunNeedsDb)
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(cacheSuiteNeedsDb)
    expect(Fixture.provideMerge(dbAttemptFixture)).type.not.toBeCallableWith(cacheRunNeedsDb)

    // Union tiers must remain sound
    expect<Fixture.TierOrder<"run" | "attempt", "suite">>().type.not.toBeAssignableFrom<unknown>()
    expect<Fixture.MergeClock<"any" | "live", "virtual">>().type.toBe<never>()
    expect<Fixture.Fixture.Out<never>>().type.toBe<never>()
    expect<Fixture.Fixture.In<never>>().type.toBe<never>()
  })

  it("anchors Fixture.override Out from target and propagates replacement In requirements", () => {
    const validOverride = Fixture.override(dbRunFixture, dbLayerNeedingFs)
    expect(validOverride).type.toBe<Fixture.FixtureOverride<Db, never, FsDep, "run", "any">>()

    // Empty or wrong-service layers MUST be rejected at compile time
    expect(Fixture.override).type.not.toBeCallableWith(dbRunFixture, Layer.empty)
    expect(Fixture.override).type.not.toBeCallableWith(dbRunFixture, cacheOnlyLayer)
  })

  it("forbids mixing virtual TestClock with live browser fixtures across provide, provideEach, provideShared, beforeAll, beforeEach, given, and matrix", () => {
    const virtualTest = Spec.test("virtual", () => Assert.isTrue(true)).pipe(
      Spec.provide(Fixture.testClock())
    )
    expect(virtualTest).type.toBe<Spec.Spec<never, "virtual">>()

    const livePlaySpec = Spec.given("Play", PlayFixture.open({ html: "<p>hi</p>" }), [
      Spec.test("sees play", () =>
        Effect.gen(function*() {
          const play = yield* Play.Play
          yield* Assert.isDefined(play)
        }))
    ])
    expect(livePlaySpec).type.toBe<Spec.Spec<BrowserPool.BrowserPool, "live">>()

    expect(Spec.provide(poolFixture)).type.not.toBeCallableWith(virtualTest)
    expect(Spec.provide(Fixture.testClock())).type.not.toBeCallableWith(livePlaySpec)

    const closedLive = livePlaySpec.pipe(Spec.provide(poolFixture))
    expect(closedLive).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.provide(Fixture.testClock())).type.not.toBeCallableWith(closedLive)

    // provideEach, provideShared, beforeAll, beforeEach enforce ClockMode
    expect(Spec.provideEach(Layer.empty, { clock: "live" })).type.not.toBeCallableWith(virtualTest)
    expect(Spec.provideShared(Layer.empty, { clock: "live" })).type.not.toBeCallableWith(virtualTest)
    expect(Spec.beforeAll(Effect.void, { clock: "live" })).type.not.toBeCallableWith(virtualTest)
    expect(Spec.beforeEach(Effect.void, { clock: "live" })).type.not.toBeCallableWith(virtualTest)

    const liveViaProvideEach = Spec.test("x", () => Assert.isTrue(true)).pipe(
      Spec.provideEach(Layer.empty, { clock: "live" })
    )
    expect(liveViaProvideEach).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.provide(Fixture.testClock())).type.not.toBeCallableWith(liveViaProvideEach)

    // Spec.matrix supports multi-service provideMerge entries AND enforces ClockMode
    const multiEntry = Fixture.provideMerge(poolFixture, appServerFixture)
    const needsBoth = Spec.test("needs both", () =>
      Effect.gen(function*() {
        const p = yield* BrowserPool.BrowserPool
        const s = yield* AppServer.AppServer
        yield* Assert.isDefined(p)
        yield* Assert.isDefined(s)
      }))
    expect(needsBoth).type.toBe<Spec.Spec<BrowserPool.BrowserPool | AppServer.AppServer, "any">>()
    const matrixSatisfied = needsBoth.pipe(Spec.matrix({ a: multiEntry }))
    expect(matrixSatisfied).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.matrix({ chrome: poolFixture })).type.not.toBeCallableWith(virtualTest)
    expect(Spec.matrix).type.not.toBeCallableWith({})

    // Spec.suite rejects mixed live + virtual children
    expect(Spec.suite).type.not.toBeCallableWith("mixed", [virtualTest, closedLive])

    // Explicit bridgeLiveClock escape hatch allows hybrid composition
    const bridged = Fixture.bridgeLiveClock(Fixture.testClock())
    expect(bridged).type.toBe<Fixture.Fixture<TestClock.TestClock, never, never, "attempt", "any">>()
    const hybrid = closedLive.pipe(Spec.provide(bridged))
    expect(hybrid).type.toBe<Spec.Spec<never, "live">>()
  })

  it("types lexical Spec.given handles, tier ordering, clock checks, and fixture tuples", () => {
    // Default attempt-tier lexical handle discharges HandleTier<"attempt">
    const attemptTree = Spec.given("with order", Effect.succeed("ord_1"), (OrderId) => [
      Spec.test("reads order id", () =>
        Effect.gen(function*() {
          const id = yield* OrderId
          expect(id).type.toBe<string>()
          yield* Assert.strictEqual(id, "ord_1")
        }))
    ])
    expect(Spec.runnable(attemptTree)).type.toBe<Spec.Spec<never, "any">>()

    // Valid wider -> narrower nesting (suite -> attempt) and acquire R propagation
    const tieredTree = Spec.given(
      "with db account",
      { tier: "suite", acquire: Effect.flatMap(Db, (db) => db.query()) },
      (Account) => [
        Spec.given("with session", Effect.map(Account, (a) => `tok_${a}`), (Session) => [
          Spec.test("reads both", () =>
            Effect.gen(function*() {
              const a = yield* Account
              const s = yield* Session
              expect(a).type.toBe<string>()
              expect(s).type.toBe<string>()
              yield* Assert.strictEqual(s, `tok_${a}`)
            }))
        ])
      ]
    )
    expect(tieredTree).type.toBe<Spec.Spec<Db, "any">>()
    expect(Spec.runnable(tieredTree.pipe(Spec.provide(dbRunFixture)))).type.toBe<Spec.Spec<never, "any">>()

    // Tier inversion rejected at compile time: suite handle cannot depend on attempt handle
    expect(Spec.given).type.not.toBeCallableWith(
      "bad suite",
      { tier: "suite", acquire: Effect.map(outerAttemptHandle, (n) => n + 1) },
      () => []
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "bad run",
      { tier: "run", acquire: Effect.map(outerSuiteHandle, (n) => n + 1) },
      []
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "bad test",
      { tier: "test", acquire: Effect.map(outerAttemptHandle, (n) => n + 1) },
      () => []
    )

    // Helper spec requiring HandleTier<"suite"> cannot escape or be satisfied by an "attempt" handle
    const dangling = Spec.test("reads suite handle", () =>
      Effect.flatMap(outerSuiteHandle, (n) => Assert.strictEqual(n, 1)))
    expect(Spec.runnable).type.not.toBeCallableWith(dangling)
    expect(Spec.runnable).type.not.toBeCallableWith(
      Spec.given("wrong tier", Effect.succeed("x"), () => [dangling])
    )
    // Conditional tier ("suite" | "attempt") does NOT falsely satisfy HandleTier<"suite">
    expect(Spec.runnable).type.not.toBeCallableWith(
      Spec.given(
        "maybe suite",
        { tier: cond ? "suite" : undefined, acquire: Effect.succeed("x") },
        () => [dangling]
      )
    )

    // Clock conflicts on GivenOptions rejected at compile time
    const virtualChild = Spec.test("v", () => Assert.isTrue(true)).pipe(Spec.provide(Fixture.testClock()))
    expect(Spec.given).type.not.toBeCallableWith(
      "live handle",
      { tier: "suite", clock: "live", acquire: Effect.succeed(1) },
      () => [virtualChild]
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "live side effect",
      { clock: "live", acquire: Effect.void },
      [virtualChild]
    )

    // Conditional clock option preserves "live" | "any"
    const maybeLiveSpec = Spec.given(
      "maybe live",
      { clock: cond ? "live" : undefined, acquire: Effect.succeed(1) },
      (N) => [Spec.test("ok", () => Effect.flatMap(N, (n) => Assert.strictEqual(n, 1)))]
    )
    expect(maybeLiveSpec).type.toBe<Spec.Spec<never, "live" | "any">>()

    // Side-effecting Spec.given propagates acquire R
    const sideEffectSpec = Spec.given(
      "logs with db",
      Effect.flatMap(Db, (db) => Effect.asVoid(db.query())),
      [Spec.test("ok", () => Assert.isTrue(true))]
    )
    expect(sideEffectSpec).type.toBe<Spec.Spec<Db, "any">>()

    // Non-empty fixture tuple wires outer-to-inner and checks clock conflicts
    const tupleSatisfied = Spec.given("db + cache", [dbRunFixture, cacheSuiteNeedsDb], [
      Spec.test("uses both", () =>
        Effect.gen(function*() {
          const db = yield* Db
          const cache = yield* Cache
          yield* Assert.strictEqual(yield* db.query(), yield* cache.get())
        }))
    ])
    expect(Spec.runnable(tupleSatisfied)).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.given).type.not.toBeCallableWith("empty", [], [Spec.test("ok", () => Assert.isTrue(true))])
    expect(Spec.given).type.not.toBeCallableWith(
      "mixed tuple clocks",
      [poolFixture, Fixture.testClock()],
      [Spec.test("ok", () => Assert.isTrue(true))]
    )
  })

  it("checks Assert NoInfer, mixed tagged unions, isDefined/isNotNull narrowing, and satisfies refinement", () => {
    expect(Assert.strictEqual).type.not.toBeCallableWith(42, "42")
    expect(Assert.equal).type.not.toBeCallableWith({ a: 1 }, { a: "1" })

    const mixedExit = Exit.fail(new DomainErr({ code: 400 })) as Exit.Exit<string, DomainErr | OtherErr | Error>
    expect(Assert.failsWithTag(mixedExit, "DomainErr")).type.toBe<Effect.Effect<DomainErr, Assert.AssertionFailure>>()
    expect(Assert.failsWithTag).type.not.toBeCallableWith(mixedExit, "NonExistentTag")

    const maybeStr: string | undefined = "hi"
    expect(Assert.isDefined(maybeStr)).type.toBe<Effect.Effect<string, Assert.AssertionFailure>>()
    expect(Assert.isDefined(undefined)).type.toBe<Effect.Effect<never, Assert.AssertionFailure>>()

    const nullableNum: number | null = 1
    expect(Assert.isNotNull(nullableNum)).type.toBe<Effect.Effect<number, Assert.AssertionFailure>>()
    expect(Assert.isNotNull(null)).type.toBe<Effect.Effect<never, Assert.AssertionFailure>>()

    const unknownVal: unknown = "abc"
    const isStr = (u: unknown): u is string => typeof u === "string"
    expect(Assert.satisfies(unknownVal, isStr, "string")).type.toBe<Effect.Effect<string, Assert.AssertionFailure>>()
  })

  it("checks PlayFixture workbench HTML guard, withAppServer clock widening, Spec.override, Spec.matrix overrides, and Runner.plan RPlatform propagation", () => {
    // Non-HTML case rejected by PlayFixture.workbench
    expect(PlayFixture.workbench).type.not.toBeCallableWith(foreignCase)

    // Both "live" and "any" AppServer fixtures work with withAppServer & workbenchFromServer
    const withAny = poolFixture.pipe(PlayFixture.withAppServer(anyAppServerFixture))
    expect(withAny).type.toBe<Fixture.Fixture<BrowserPool.BrowserPool, never, never, "run", "live">>()
    const wbAny = PlayFixture.workbenchFromServer(anyAppServerFixture)
    expect(wbAny).type.toBe<Fixture.Fixture<Workbench.Workbench, never, BrowserPool.BrowserPool, "run", "live">>()

    const needsPool = Spec.given("browser", PlayFixture.open({ html: "<div/>" }), [
      Spec.test("ok", () => Assert.isTrue(true))
    ])

    // Runner.plan accepts either a single Spec or an array of Specs and propagates remaining R into RunPlan<RPlatform>
    const singlePlan = Runner.plan({ specs: needsPool.pipe(Spec.provide(poolFixture)) })
    expect(singlePlan).type.toBe<Runner.RunPlan<never>>()

    const unprovidedPlan = Runner.plan({ specs: [needsPool] })
    expect(unprovidedPlan).type.toBe<Runner.RunPlan<BrowserPool.BrowserPool>>()

    // Spec.override introducing FsDep propagates into Spec and RunPlan<FsDep>
    const fsOverride = Fixture.override(dbRunFixture, dbLayerNeedingFs)
    const overriddenSpec = needsPool.pipe(Spec.provide(poolFixture), Spec.override(fsOverride))
    expect(overriddenSpec).type.toBe<Spec.Spec<FsDep, "live">>()
    const overriddenDirect = Spec.override(needsPool.pipe(Spec.provide(poolFixture)), fsOverride)
    expect(overriddenDirect).type.toBe<Spec.Spec<FsDep, "live">>()
    const planWithOverride = Runner.plan({ specs: overriddenSpec })
    expect(planWithOverride).type.toBe<Runner.RunPlan<FsDep>>()

    // Spec.matrix supports FixtureOverride entries, MatrixOptions concurrency, and propagates replacement In
    const matrixOverrideSpec = needsPool.pipe(
      Spec.provide(poolFixture),
      Spec.matrix(
        {
          real: Fixture.override(dbRunFixture, Layer.empty as unknown as Layer.Layer<Db>),
          fs: fsOverride
        },
        { tagPrefix: "mode", concurrency: "sequential" }
      )
    )
    expect(matrixOverrideSpec).type.toBe<Spec.Spec<FsDep, "live">>()

    // Mixed Fixture + FixtureOverride in Spec.matrix does NOT falsely eliminate R
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))
    const mixedMatrix = needsDb.pipe(
      Spec.matrix({
        provided: dbRunFixture,
        overridden: fsOverride
      })
    )
    expect(Spec.runnable).type.not.toBeCallableWith(mixedMatrix)

    // Mixed-clock top-level siblings (unit TestClock spec + live browser spec) are allowed in Runner.plan
    const virtualOnly = Spec.test("v", () => Assert.isTrue(true)).pipe(Spec.provide(Fixture.testClock()))
    const mixedPlan = Runner.plan({
      specs: [virtualOnly, needsPool.pipe(Spec.provide(poolFixture))]
    })
    expect(mixedPlan).type.toBe<Runner.RunPlan<never>>()

    // Live override + virtual TestClock spec rejected by Spec.override and Spec.matrix
    const livePoolOverride = Fixture.override(
      poolFixture,
      Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>
    )
    expect(Spec.override(livePoolOverride)).type.not.toBeCallableWith(virtualOnly)
    expect(Spec.override).type.not.toBeCallableWith(virtualOnly, livePoolOverride)
    expect(Spec.matrix({ live: livePoolOverride })).type.not.toBeCallableWith(virtualOnly)
  })

  it("checks Spec.step duals, Spec.matrix union/clock guards, Spec.each clocks, Spec.prop never, Assert data-last tags, and FixtureOptions<C>", () => {
    // Spec.step preserves Effect type in both data-first and data-last forms
    const directStep = Spec.step("a", Assert.isTrue(true))
    const pipedStep = Assert.isTrue(true).pipe(Spec.step("b"))
    expect(directStep).type.toBe<Effect.Effect<void, Assert.AssertionFailure>>()
    expect(pipedStep).type.toBe<Effect.Effect<void, Assert.AssertionFailure>>()

    // Spec.matrix union fixture entry does not falsely eliminate services
    const eitherFixture = cond ? dbRunFixture : cacheRunFixture
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))
    const matrixWithUnion = needsDb.pipe(Spec.matrix({ branch: eitherFixture }))
    expect(Spec.runnable).type.not.toBeCallableWith(matrixWithUnion)

    // Data-first Spec.matrix rejects mixed clocks at the call site
    const virtualTest = Spec.test("v", () => Assert.isTrue(true)).pipe(Spec.provide(Fixture.testClock()))
    expect(Spec.matrix).type.not.toBeCallableWith(virtualTest, { chrome: poolFixture })

    // Spec.each rejects mixed live/virtual clocks at the call site
    const closedLive = Spec.test("l", () => Assert.isTrue(true)).pipe(Spec.provide(poolFixture))
    expect(Spec.each).type.not.toBeCallableWith(
      "mixed",
      { a: 1, b: 2 },
      (n: number) => (n === 1 ? virtualTest : closedLive)
    )

    // Spec.prop rejects synchronously throwing callbacks returning never
    expect(Spec.prop).type.not.toBeCallableWith("sync throw", [Schema.Int], (_n: number): never => {
      throw new Error("boom")
    })

    // Assert.failsWithTag / effectFailsWithTag data-last validate against mixed error unions
    const mixedExit = Exit.fail(new DomainErr({ code: 400 })) as Exit.Exit<string, DomainErr | OtherErr | Error>
    const mixedEffect = Effect.fail(new DomainErr({ code: 400 })) as Effect.Effect<string, DomainErr | OtherErr | Error>
    expect(mixedExit.pipe(Assert.failsWithTag("DomainErr"))).type.toBe<
      Effect.Effect<DomainErr, Assert.AssertionFailure>
    >()
    expect(mixedEffect.pipe(Assert.effectFailsWithTag("DomainErr"))).type.toBe<
      Effect.Effect<DomainErr, Assert.AssertionFailure>
    >()
    expect(Assert.failsWithTag("NonExistentTag")).type.not.toBeCallableWith(mixedExit)
    expect(Assert.effectFailsWithTag("NonExistentTag")).type.not.toBeCallableWith(mixedEffect)
    expect(Assert.effectFailsWithTag("NonExistentTag")).type.not.toBeCallableWith(Effect.succeed(42))

    // Fixture.run accepts exported FixtureOptions<C> values
    const opts: Fixture.FixtureOptions<"live"> = { clock: "live" }
    const fromOpts = Fixture.run("db-opts", Layer.empty, opts)
    expect(fromOpts).type.toBe<Fixture.Fixture<never, never, never, "run", "live" | "any">>()
  })

  it("checks Fixture.override unions & In, AppServer tier overloads, MergeClock unions, and PlayFixture.withAppServer any-clock pools", () => {
    // Fixture.override rejects Layer.empty and partial layers on union target
    const unionTarget = cond ? dbRunFixture : cacheRunFixture
    expect(Fixture.override).type.not.toBeCallableWith(unionTarget, Layer.empty)
    expect(Fixture.override).type.not.toBeCallableWith(unionTarget, cacheOnlyLayer)

    // Fixture.override preserves replacement In2 even when target is widened in covariant In
    const widenedTarget: Fixture.Fixture<Db, unknown, unknown, "run", "any"> = dbRunFixture
    const ov = Fixture.override(widenedTarget, dbLayerNeedingFs)
    const closedSpec = Spec.test("uses db", () => Effect.flatMap(Db, (db) => Assert.isDefined(db)).pipe(Effect.asVoid))
      .pipe(Spec.provide(dbRunFixture))
    const planWithWidenedOverride = Runner.plan({
      specs: closedSpec.pipe(Spec.override(ov))
    })
    expect(planWithWidenedOverride).type.toBe<Runner.RunPlan<FsDep>>()

    // AppServer.inProcess & command optional/conditional tier produces T | "run" and rejects attempt upstreams
    const httpServerLayer = Layer.empty as unknown as Layer.Layer<HttpServer.HttpServer>
    const maybeInProcess = AppServer.inProcess("api", httpServerLayer, {
      tier: cond ? "attempt" : undefined
    })
    expect(maybeInProcess).type.toBe<
      Fixture.Fixture<AppServer.AppServer, AppServer.ServerStartupError, never, "attempt" | "run", "live">
    >()
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(maybeInProcess)

    const cmdOpts: AppServer.CommandServerOptions<never, "attempt"> = {
      command: "node",
      ready: { _tag: "Http", url: "http://127.0.0.1:3000" }
    }
    const maybeCmd = AppServer.command("cmd-api", cmdOpts)
    expect(maybeCmd).type.toBe<
      Fixture.Fixture<
        AppServer.AppServer,
        AppServer.ServerStartupError,
        ChildProcessSpawner.ChildProcessSpawner,
        "attempt" | "run",
        "live"
      >
    >()
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(maybeCmd)

    // MergeClock preserves "any" on union pairs
    expect<Fixture.MergeClock<"any" | "virtual", "any" | "virtual">>().type.toBe<"any" | "virtual">()
    expect<Fixture.MergeClock<"any" | "live", "any" | "live">>().type.toBe<"any" | "live">()

    // PlayFixture.withAppServer accepts "any"-clock BrowserPool while still rejecting "virtual"
    const anyClockPool = Fixture.run("any-pool", Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>)
    const virtualClockPool = Fixture.run(
      "virt-pool",
      Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>,
      { clock: "virtual" }
    )
    const wiredAny = anyClockPool.pipe(PlayFixture.withAppServer(appServerFixture))
    expect(wiredAny).type.toBe<Fixture.Fixture<BrowserPool.BrowserPool, never, never, "run", "live">>()
    expect(PlayFixture.withAppServer(appServerFixture)).type.not.toBeCallableWith(virtualClockPool)

    // Unbranded raw object literals cannot bypass Spec.override or Spec.matrix
    expect(Spec.override).type.not.toBeCallableWith({ targetId: dbRunFixture.id, replacement: cacheRunFixture })
    expect(Spec.override).type.not.toBeCallableWith(closedSpec, {
      targetId: dbRunFixture.id,
      replacement: cacheRunFixture
    })
    expect(Spec.matrix).type.not.toBeCallableWith({
      bad: { targetId: dbRunFixture.id, replacement: cacheRunFixture }
    })
  })

  it("enforces Spec.given fixture-tuple tier ordering while permitting independent mixed-tier tuples", () => {
    const dbSuiteFixture = Fixture.suite("db-suite", Layer.empty as unknown as Layer.Layer<Db>)
    const dbTestFixture = Fixture.test("db-test", Layer.empty as unknown as Layer.Layer<Db>)
    const cacheSuiteFixture = Fixture.suite("cache-suite", Layer.empty as unknown as Layer.Layer<Cache>)
    const fsRunFixture = Fixture.run("fs-run", Layer.empty as unknown as Layer.Layer<FsDep>)
    const usesDbAndCache = Spec.test("uses db + cache", () =>
      Effect.gen(function*() {
        const db = yield* Db
        const cache = yield* Cache
        yield* Assert.strictEqual(yield* db.query(), yield* cache.get())
      }))
    const leaf = Spec.test("ok", () => Assert.isTrue(true))

    // Adjacent tier inversions: shorter-lived outer providing service required by longer-lived inner
    expect(Spec.given).type.not.toBeCallableWith("attempt -> suite", [dbAttemptFixture, cacheSuiteNeedsDb], [leaf])
    expect(Spec.given).type.not.toBeCallableWith("attempt -> run", [dbAttemptFixture, cacheRunNeedsDb], [leaf])
    expect(Spec.given).type.not.toBeCallableWith("suite -> run", [dbSuiteFixture, cacheRunNeedsDb], [leaf])
    expect(Spec.given).type.not.toBeCallableWith("test -> suite", [dbTestFixture, cacheSuiteNeedsDb], [leaf])

    // Non-adjacent tier inversions (intervening unrelated fixture does not mask the violation)
    expect(Spec.given).type.not.toBeCallableWith(
      "attempt -> unrelated -> suite",
      [dbAttemptFixture, fsRunFixture, cacheSuiteNeedsDb],
      [leaf]
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "suite -> unrelated -> run",
      [dbSuiteFixture, fsRunFixture, cacheRunNeedsDb],
      [leaf]
    )

    // Union outer fixture containing a shorter-lived branch is also rejected
    const maybeAttemptDb = cond ? dbAttemptFixture : dbRunFixture
    expect(Spec.given).type.not.toBeCallableWith(
      "union outer -> suite",
      [maybeAttemptDb, cacheSuiteNeedsDb],
      [leaf]
    )

    // Shadowing by an intervening longer-lived fixture makes inner dependency valid
    const shadowedValid = Spec.given(
      "shadowed db",
      [dbAttemptFixture, dbRunFixture, cacheSuiteNeedsDb],
      [usesDbAndCache]
    )
    expect(Spec.runnable(shadowedValid)).type.toBe<Spec.Spec<never, "any">>()

    // Independent mixed-tier tuples (shorter-lived outer + longer-lived inner with no dependency) are accepted
    const independentRun = Spec.given("attempt + independent run", [dbAttemptFixture, cacheRunFixture], [
      usesDbAndCache
    ])
    expect(independentRun).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.runnable(independentRun)).type.toBe<Spec.Spec<never, "any">>()

    const independentSuite = Spec.given("attempt + independent suite", [dbAttemptFixture, cacheSuiteFixture], [
      usesDbAndCache
    ])
    expect(independentSuite).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.runnable(independentSuite)).type.toBe<Spec.Spec<never, "any">>()
  })

  it("supports Spec.provideShared, Spec.provideEach, Spec.beforeAll, Spec.beforeEach, and Spec.forEach", () => {
    const needsDbAndCache = Spec.test("uses db + cache", () =>
      Effect.gen(function*() {
        const db = yield* Db
        const cache = yield* Cache
        yield* Assert.strictEqual(yield* db.query(), yield* cache.get())
      }))
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))
    const liveSpec = Spec.test("live", () => Assert.isTrue(true)).pipe(Spec.provide(poolFixture))

    // Dual Spec.tag: data-first and data-last (both .pipe and pipe())
    const taggedDataFirst = Spec.tag(needsDb, "unit", "fast")
    const taggedPipeFn = pipe(needsDb, Spec.tag("unit", "fast"))
    const taggedDotPipe = liveSpec.pipe(Spec.tag("browser"))
    expect(taggedDataFirst).type.toBe<Spec.Spec<Db, "any">>()
    expect(taggedPipeFn).type.toBe<Spec.Spec<Db, "any">>()
    expect(taggedDotPipe).type.toBe<Spec.Spec<never, "live">>()

    // SuiteOptions optional fields
    const failureSchedule: Schedule.Schedule<number, Reporter.TestFailure> = Schedule.recurs(2)
    const suiteOpts: Spec.SuiteOptions = {
      retrySchedule: failureSchedule,
      allowZeroAssertions: true,
      allowZeroAssertionsReason: "smoke check",
      detectLeakedFibers: false,
      concurrency: "sequential"
    }
    const inheritedSuiteOpts: Spec.SuiteOptions = {
      concurrency: "inherit",
      retrySchedule: Schedule.recurs(1)
    }
    const configuredSuite = Spec.suite("configured", [needsDb], suiteOpts)
    const inheritedSuite = Spec.suite("inherited", [needsDb], inheritedSuiteOpts)
    expect(configuredSuite).type.toBe<Spec.Spec<Db, "any">>()
    expect(inheritedSuite).type.toBe<Spec.Spec<Db, "any">>()

    // Invalid retrySchedule input type is rejected on SuiteOptions
    const badSchedule: Schedule.Schedule<string, string> = Schedule.identity<string>()
    expect(Spec.suite).type.not.toBeCallableWith("bad schedule", [needsDb], {
      retrySchedule: badSchedule
    })

    // Spec.provideShared & Spec.provideEach (data-last and data-first, with freshOnRetry & capacity)
    const dbLayer = Layer.empty as unknown as Layer.Layer<Db>
    const viaSharedPipe = needsDb.pipe(
      Spec.provideShared(dbLayer, {
        label: "shared-db",
        capacity: { _tag: "Slots", permits: 4 },
        buildTimeout: "10 seconds",
        teardownTimeout: "5 seconds"
      })
    )
    const viaSharedDirect = Spec.provideShared(needsDb, dbLayerNeedingFs, {
      clock: "live",
      capacity: { _tag: "Exclusive" },
      buildTimeout: "10 seconds",
      teardownTimeout: "5 seconds"
    })
    expect(viaSharedPipe).type.toBe<Spec.Spec<never, "any">>()
    expect(viaSharedDirect).type.toBe<Spec.Spec<FsDep, "live">>()

    const viaEachPipe = needsDb.pipe(
      Spec.provideEach(dbLayer, {
        freshOnRetry: false,
        buildTimeout: "5 seconds",
        teardownTimeout: "2 seconds"
      })
    )
    const viaEachDirect = Spec.provideEach(needsDb, dbLayerNeedingFs, {
      label: "db-each",
      clock: "live",
      freshOnRetry: true,
      buildTimeout: 5000,
      teardownTimeout: 2000
    })
    expect(viaEachPipe).type.toBe<Spec.Spec<never, "any">>()
    expect(viaEachDirect).type.toBe<Spec.Spec<FsDep, "live">>()

    // Non-Duration buildTimeout is rejected
    expect(Spec.provideEach).type.not.toBeCallableWith(dbLayer, { buildTimeout: true })
    expect(Spec.provideShared).type.not.toBeCallableWith(dbLayer, { teardownTimeout: true })

    // Spec.beforeAll & Spec.beforeEach propagate R, strip Scope, and enforce ClockMode
    const scopedSetup = Effect.acquireRelease(
      Effect.flatMap(FsDep, (fs) => Effect.succeed(fs.read())),
      () => Effect.void
    )
    const withBeforeAll = needsDb.pipe(Spec.beforeAll(scopedSetup, { label: "seed" }))
    const withBeforeAllDirect = Spec.beforeAll(needsDb, scopedSetup, { clock: "live" })
    expect(withBeforeAll).type.toBe<Spec.Spec<Db | FsDep, "any">>()
    expect(withBeforeAllDirect).type.toBe<Spec.Spec<Db | FsDep, "live">>()

    const withBeforeEach = needsDb.pipe(Spec.beforeEach(scopedSetup, { freshOnRetry: false }))
    const withBeforeEachDirect = Spec.beforeEach(needsDb, scopedSetup, { clock: "live" })
    expect(withBeforeEach).type.toBe<Spec.Spec<Db | FsDep, "any">>()
    expect(withBeforeEachDirect).type.toBe<Spec.Spec<Db | FsDep, "live">>()

    // Spec.forEach wraps leaf test Effects with exact R elimination/propagation in data-last and data-first
    const forEachPipe = needsDbAndCache.pipe(
      Spec.forEach((test) => test.pipe(Effect.provide(Layer.fresh(dbLayerNeedingFs))))
    )
    expect(forEachPipe).type.toBe<Spec.Spec<Cache | FsDep, "any">>()

    const forEachDirect = Spec.forEach(
      needsDbAndCache,
      (test) => test.pipe(Effect.provide(Layer.fresh(dbLayerNeedingFs)))
    )
    expect(forEachDirect).type.toBe<Spec.Spec<Cache | FsDep, "any">>()

    const forEachScoped = liveSpec.pipe(
      Spec.forEach((test) =>
        Effect.gen(function*() {
          yield* Effect.acquireRelease(Effect.void, () => Effect.void)
          yield* test.pipe(Effect.withSpan("wrapped"))
        })
      )
    )
    expect(forEachScoped).type.toBe<Spec.Spec<never, "live">>()

    // Spec.forEach rejects non-void, Promise, and nested Effect returns
    expect(Spec.forEach((test) => Effect.as(test, 42))).type.not.toBeCallableWith(needsDb)
    expect(Spec.forEach).type.not.toBeCallableWith(
      needsDb,
      (test: Effect.Effect<void, unknown, Db>) => Effect.as(test, 42)
    )
    expect(Spec.forEach).type.not.toBeCallableWith(needsDb, async () => {})
    expect(Spec.forEach((test) => Effect.succeed(test))).type.not.toBeCallableWith(needsDb)
  })

  it("types multi-value RunOptions, Runner.parseArgs, Runner.list, and Runner.formatHelp", () => {
    const simpleSpec = Spec.test("ok", () => Assert.isTrue(true))
    const plan = Runner.plan({ specs: [simpleSpec] })

    // RunOptions accepts both single strings and readonly arrays for filter/tag, plus bail/replay
    const singleOpts: Runner.RunOptions = {
      filter: "ok",
      tag: "unit",
      seed: 42,
      replay: "42:0",
      forbidOnly: true,
      bail: true,
      artifactsDir: ".artifacts",
      concurrency: 4
    }
    const multiOpts: Runner.RunOptions = {
      filter: ["ok", "math"],
      tag: ["unit", "smoke"],
      bail: false
    }
    expect(singleOpts.filter).type.toBe<string | ReadonlyArray<string> | undefined>()
    expect(multiOpts.tag).type.toBe<string | ReadonlyArray<string> | undefined>()

    // Runner.list returns Runner.ListReport (even for RunPlan<RPlatform> with platform requirements)
    const platformPlan = Runner.plan({
      specs: simpleSpec.pipe(Spec.override(Fixture.override(dbRunFixture, dbLayerNeedingFs)))
    })
    const listedDefault = Runner.list(plan)
    const listedFiltered = Runner.list(plan, multiOpts)
    const listedPlatform = Runner.list(platformPlan, singleOpts)
    expect(listedDefault).type.toBe<Runner.ListReport>()
    expect(listedFiltered).type.toBe<Runner.ListReport>()
    expect(listedPlatform).type.toBe<Runner.ListReport>()
    expect(listedFiltered.total).type.toBe<number>()
    expect(listedFiltered.skipped).type.toBe<number>()
    expect(listedFiltered.preRunFailures).type.toBe<ReadonlyArray<Reporter.TestFailure>>()
    expect(listedFiltered.tests).type.toBe<ReadonlyArray<Runner.ListedTest>>()

    // Runner.run & Runner.stream accept multi-value RunOptions
    expect(Runner.run(plan, multiOpts)).type.toBe<
      Effect.Effect<Reporter.RunReport, never, Reporter.TestReporter>
    >()
    expect(Runner.stream(plan, singleOpts)).type.toBe<Stream.Stream<Reporter.RunnerEvent>>()

    // Runner.parseArgs and Runner.formatHelp return types
    const parsed = Runner.parseArgs(["--help", "--list", "-x", "--replay", "42:0", "-f", "a", "-f", "b"])
    expect(parsed).type.toBe<Runner.CliOptions>()
    expect(parsed.help).type.toBe<boolean | undefined>()
    expect(parsed.list).type.toBe<boolean | undefined>()
    expect(parsed.bail).type.toBe<boolean | undefined>()
    expect(parsed.replay).type.toBe<string | undefined>()

    const helpText = Runner.formatHelp()
    expect(helpText).type.toBe<string>()
  })
})
