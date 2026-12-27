import { Context, Effect, Exit, Layer, pipe, Schedule, Schema } from "effect"
import type * as HttpServer from "effect/http/HttpServer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Stream from "effect/Stream"
import type * as TestClock from "effect/testing/TestClock"
import type { Component, View } from "effect/ui"
import type { Case } from "effect/ui/testing"
import { BrowserPool } from "kurogo"
import {
  Assert,
  Harness,
  Play,
  PlayHarness,
  type Reporter,
  Runner,
  ServerHarness,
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

declare const dbRunHarness: Harness.Harness<Db, never, never, "run", "any">
declare const cacheRunHarness: Harness.Harness<Cache, never, never, "run", "any">
declare const dbAttemptHarness: Harness.Harness<Db, never, never, "attempt", "any">
declare const cacheSuiteNeedsDb: Harness.Harness<Cache, never, Db, "suite", "any">
declare const cacheRunNeedsDb: Harness.Harness<Cache, never, Db, "run", "any">
declare const poolHarness: Harness.Harness<BrowserPool.BrowserPool, never, never, "run", "live">
declare const appServerHarness: Harness.Harness<ServerHarness.AppServer, never, never, "run", "live">
declare const anyAppServerHarness: Harness.Harness<ServerHarness.AppServer, never, never, "run", "any">
declare const dbLayerNeedingFs: Layer.Layer<Db, never, FsDep>
declare const cacheOnlyLayer: Layer.Layer<Cache>
declare const outerAttemptFixture: Spec.Fixture<number, "attempt">
declare const outerSuiteFixture: Spec.Fixture<number, "suite">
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

    const closed = needsDb.pipe(Spec.provide(dbRunHarness))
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

  it("enforces four-tier monotonicity on Harness.provide, provideMerge, and union tiers", () => {
    const valid = cacheSuiteNeedsDb.pipe(Harness.provide(dbRunHarness))
    expect(valid).type.toBe<Harness.Harness<Cache, never, never, "suite", "any">>()

    const merged = cacheSuiteNeedsDb.pipe(Harness.provideMerge(dbRunHarness))
    expect(merged).type.toBe<Harness.Harness<Db | Cache, never, never, "suite", "any">>()

    expect(Harness.provide(dbAttemptHarness)).type.not.toBeCallableWith(cacheRunNeedsDb)
    expect(Harness.provide(dbAttemptHarness)).type.not.toBeCallableWith(cacheSuiteNeedsDb)
    expect(Harness.provideMerge(dbAttemptHarness)).type.not.toBeCallableWith(cacheRunNeedsDb)

    // Union tiers must remain sound
    expect<Harness.TierOrder<"run" | "attempt", "suite">>().type.not.toBeAssignableFrom<unknown>()
    expect<Harness.MergeClock<"any" | "live", "virtual">>().type.toBe<never>()
    expect<Harness.Harness.Out<never>>().type.toBe<never>()
    expect<Harness.Harness.In<never>>().type.toBe<never>()
  })

  it("anchors Harness.override Out from target and propagates replacement In requirements", () => {
    const validOverride = Harness.override(dbRunHarness, dbLayerNeedingFs)
    expect(validOverride).type.toBe<Harness.HarnessOverride<Db, never, FsDep, "run", "any">>()

    // Empty or wrong-service layers MUST be rejected at compile time
    expect(Harness.override).type.not.toBeCallableWith(dbRunHarness, Layer.empty)
    expect(Harness.override).type.not.toBeCallableWith(dbRunHarness, cacheOnlyLayer)
  })

  it("forbids mixing virtual TestClock with live browser harnesses across provide, provideAttempt, given, matrix, and plan", () => {
    const virtualTest = Spec.test("virtual", () => Assert.isTrue(true)).pipe(
      Spec.provide(Harness.testClock())
    )
    expect(virtualTest).type.toBe<Spec.Spec<never, "virtual">>()

    const livePlaySpec = Spec.given("Play", PlayHarness.open({ html: "<p>hi</p>" }), [
      Spec.test("sees play", () =>
        Effect.gen(function*() {
          const play = yield* Play.Play
          yield* Assert.isDefined(play)
        }))
    ])
    expect(livePlaySpec).type.toBe<Spec.Spec<BrowserPool.BrowserPool, "live">>()

    expect(Spec.provide(poolHarness)).type.not.toBeCallableWith(virtualTest)
    expect(Spec.provide(Harness.testClock())).type.not.toBeCallableWith(livePlaySpec)

    const closedLive = livePlaySpec.pipe(Spec.provide(poolHarness))
    expect(closedLive).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.provide(Harness.testClock())).type.not.toBeCallableWith(closedLive)

    // provideAttempt enforces ClockMode
    expect(Spec.provideAttempt(Layer.empty, { clock: "live" })).type.not.toBeCallableWith(virtualTest)
    const liveViaProvideAttempt = Spec.test("x", () => Assert.isTrue(true)).pipe(
      Spec.provideAttempt(Layer.empty, { clock: "live" })
    )
    expect(liveViaProvideAttempt).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.provide(Harness.testClock())).type.not.toBeCallableWith(liveViaProvideAttempt)

    // Spec.matrix supports multi-service provideMerge entries AND enforces ClockMode
    const multiEntry = Harness.provideMerge(poolHarness, appServerHarness)
    const needsBoth = Spec.test("needs both", () =>
      Effect.gen(function*() {
        const p = yield* BrowserPool.BrowserPool
        const s = yield* ServerHarness.AppServer
        yield* Assert.isDefined(p)
        yield* Assert.isDefined(s)
      }))
    expect(needsBoth).type.toBe<Spec.Spec<BrowserPool.BrowserPool | ServerHarness.AppServer, "any">>()
    const matrixSatisfied = needsBoth.pipe(Spec.matrix({ a: multiEntry }))
    expect(matrixSatisfied).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.matrix({ chrome: poolHarness })).type.not.toBeCallableWith(virtualTest)
    expect(Spec.matrix).type.not.toBeCallableWith({})

    // Spec.suite rejects mixed live + virtual children
    expect(Spec.suite).type.not.toBeCallableWith("mixed", [virtualTest, closedLive])

    // Explicit bridgeLiveClock escape hatch allows hybrid composition
    const bridged = Harness.bridgeLiveClock(Harness.testClock())
    expect(bridged).type.toBe<Harness.Harness<TestClock.TestClock, never, never, "attempt", "any">>()
    const hybrid = closedLive.pipe(Spec.provide(bridged))
    expect(hybrid).type.toBe<Spec.Spec<never, "live">>()
  })

  it("types lexical Spec.given fixtures, tier monotonicity, clock checks, and harness tuples", () => {
    // Default attempt-tier lexical fixture discharges FixtureTier<"attempt">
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
    expect(Spec.runnable(tieredTree.pipe(Spec.provide(dbRunHarness)))).type.toBe<Spec.Spec<never, "any">>()

    // Tier inversion rejected at compile time: suite fixture cannot depend on attempt fixture
    expect(Spec.given).type.not.toBeCallableWith(
      "bad suite",
      { tier: "suite", acquire: Effect.map(outerAttemptFixture, (n) => n + 1) },
      () => []
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "bad run",
      { tier: "run", acquire: Effect.map(outerSuiteFixture, (n) => n + 1) },
      []
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "bad test",
      { tier: "test", acquire: Effect.map(outerAttemptFixture, (n) => n + 1) },
      () => []
    )

    // Helper spec requiring FixtureTier<"suite"> cannot escape or be satisfied by an "attempt" fixture
    const dangling = Spec.test("reads suite fixture", () =>
      Effect.flatMap(outerSuiteFixture, (n) => Assert.strictEqual(n, 1)))
    expect(Spec.runnable).type.not.toBeCallableWith(dangling)
    expect(Spec.runnable).type.not.toBeCallableWith(
      Spec.given("wrong tier", Effect.succeed("x"), () => [dangling])
    )
    // Conditional tier ("suite" | "attempt") does NOT falsely satisfy FixtureTier<"suite">
    expect(Spec.runnable).type.not.toBeCallableWith(
      Spec.given(
        "maybe suite",
        { tier: cond ? "suite" : undefined, acquire: Effect.succeed("x") },
        () => [dangling]
      )
    )

    // Clock conflicts on FixtureOptions rejected at compile time
    const virtualChild = Spec.test("v", () => Assert.isTrue(true)).pipe(Spec.provide(Harness.testClock()))
    expect(Spec.given).type.not.toBeCallableWith(
      "live fixture",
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

    // Non-empty harness tuple wires outer-to-inner and checks clock conflicts
    const tupleSatisfied = Spec.given("db + cache", [dbRunHarness, cacheSuiteNeedsDb], [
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
      [poolHarness, Harness.testClock()],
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

  it("checks PlayHarness workbench HTML guard, withAppServer clock widening, Spec.override, Spec.matrix overrides, and Runner.plan RPlatform propagation", () => {
    // Non-HTML case rejected by PlayHarness.workbench
    expect(PlayHarness.workbench).type.not.toBeCallableWith(foreignCase)

    // Both "live" and "any" AppServer harnesses work with withAppServer & workbenchFromServer
    const withAny = poolHarness.pipe(PlayHarness.withAppServer(anyAppServerHarness))
    expect(withAny).type.toBe<Harness.Harness<BrowserPool.BrowserPool, never, never, "run", "live">>()
    const wbAny = PlayHarness.workbenchFromServer(anyAppServerHarness)
    expect(wbAny).type.toBe<Harness.Harness<Workbench.Workbench, never, BrowserPool.BrowserPool, "run", "live">>()

    const needsPool = Spec.given("browser", PlayHarness.open({ html: "<div/>" }), [
      Spec.test("ok", () => Assert.isTrue(true))
    ])

    // Runner.plan accepts either a single Spec or an array of Specs and propagates remaining R into RunPlan<RPlatform>
    const singlePlan = Runner.plan({ specs: needsPool.pipe(Spec.provide(poolHarness)) })
    expect(singlePlan).type.toBe<Runner.RunPlan<never>>()

    const unprovidedPlan = Runner.plan({ specs: [needsPool] })
    expect(unprovidedPlan).type.toBe<Runner.RunPlan<BrowserPool.BrowserPool>>()

    // Spec.override introducing FsDep propagates into Spec and RunPlan<FsDep>
    const fsOverride = Harness.override(dbRunHarness, dbLayerNeedingFs)
    const overriddenSpec = needsPool.pipe(Spec.provide(poolHarness), Spec.override(fsOverride))
    expect(overriddenSpec).type.toBe<Spec.Spec<FsDep, "live">>()
    const overriddenDirect = Spec.override(needsPool.pipe(Spec.provide(poolHarness)), fsOverride)
    expect(overriddenDirect).type.toBe<Spec.Spec<FsDep, "live">>()
    const planWithOverride = Runner.plan({ specs: overriddenSpec })
    expect(planWithOverride).type.toBe<Runner.RunPlan<FsDep>>()

    // Spec.matrix supports HarnessOverride entries, MatrixOptions concurrency, and propagates replacement In
    const matrixOverrideSpec = needsPool.pipe(
      Spec.provide(poolHarness),
      Spec.matrix(
        {
          real: Harness.override(dbRunHarness, Layer.empty as unknown as Layer.Layer<Db>),
          fs: fsOverride
        },
        { tagPrefix: "mode", concurrency: "sequential" }
      )
    )
    expect(matrixOverrideSpec).type.toBe<Spec.Spec<FsDep, "live">>()

    // Mixed Harness + HarnessOverride in Spec.matrix does NOT falsely eliminate R
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))
    const mixedMatrix = needsDb.pipe(
      Spec.matrix({
        provided: dbRunHarness,
        overridden: fsOverride
      })
    )
    expect(Spec.runnable).type.not.toBeCallableWith(mixedMatrix)

    // Mixed-clock top-level siblings (unit TestClock spec + live browser spec) are allowed in Runner.plan
    const virtualOnly = Spec.test("v", () => Assert.isTrue(true)).pipe(Spec.provide(Harness.testClock()))
    const mixedPlan = Runner.plan({
      specs: [virtualOnly, needsPool.pipe(Spec.provide(poolHarness))]
    })
    expect(mixedPlan).type.toBe<Runner.RunPlan<never>>()

    // Live override + virtual TestClock spec rejected by Spec.override and Spec.matrix
    const livePoolOverride = Harness.override(
      poolHarness,
      Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>
    )
    expect(Spec.override(livePoolOverride)).type.not.toBeCallableWith(virtualOnly)
    expect(Spec.override).type.not.toBeCallableWith(virtualOnly, livePoolOverride)
    expect(Spec.matrix({ live: livePoolOverride })).type.not.toBeCallableWith(virtualOnly)
  })

  it("checks Round 2 fixes: Spec.step duals, Spec.matrix union/clock guards, Spec.each clocks, Spec.prop never, Assert data-last tags, and HarnessOptions<C>", () => {
    // Spec.step preserves Effect type in both data-first and data-last forms
    const directStep = Spec.step("a", Assert.isTrue(true))
    const pipedStep = Assert.isTrue(true).pipe(Spec.step("b"))
    expect(directStep).type.toBe<Effect.Effect<void, Assert.AssertionFailure>>()
    expect(pipedStep).type.toBe<Effect.Effect<void, Assert.AssertionFailure>>()

    // Spec.matrix union harness entry does not falsely eliminate services
    const eitherHarness = cond ? dbRunHarness : cacheRunHarness
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))
    const matrixWithUnion = needsDb.pipe(Spec.matrix({ branch: eitherHarness }))
    expect(Spec.runnable).type.not.toBeCallableWith(matrixWithUnion)

    // Data-first Spec.matrix rejects mixed clocks at the call site
    const virtualTest = Spec.test("v", () => Assert.isTrue(true)).pipe(Spec.provide(Harness.testClock()))
    expect(Spec.matrix).type.not.toBeCallableWith(virtualTest, { chrome: poolHarness })

    // Spec.each rejects mixed live/virtual clocks at the call site
    const closedLive = Spec.test("l", () => Assert.isTrue(true)).pipe(Spec.provide(poolHarness))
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

    // Harness.run accepts exported HarnessOptions<C> values
    const opts: Harness.HarnessOptions<"live"> = { clock: "live" }
    const fromOpts = Harness.run("db-opts", Layer.empty, opts)
    expect(fromOpts).type.toBe<Harness.Harness<never, never, never, "run", "live" | "any">>()
  })

  it("checks Round 3 fixes: Harness.override unions & In, ServerHarness tier overloads, MergeClock unions, and PlayHarness.withAppServer any-clock pools", () => {
    // Harness.override rejects Layer.empty and partial layers on union target
    const unionTarget = cond ? dbRunHarness : cacheRunHarness
    expect(Harness.override).type.not.toBeCallableWith(unionTarget, Layer.empty)
    expect(Harness.override).type.not.toBeCallableWith(unionTarget, cacheOnlyLayer)

    // Harness.override preserves replacement In2 even when target is widened in covariant In
    const widenedTarget: Harness.Harness<Db, unknown, unknown, "run", "any"> = dbRunHarness
    const ov = Harness.override(widenedTarget, dbLayerNeedingFs)
    const closedSpec = Spec.test("uses db", () => Effect.flatMap(Db, (db) => Assert.isDefined(db)).pipe(Effect.asVoid))
      .pipe(Spec.provide(dbRunHarness))
    const planWithWidenedOverride = Runner.plan({
      specs: closedSpec.pipe(Spec.override(ov))
    })
    expect(planWithWidenedOverride).type.toBe<Runner.RunPlan<FsDep>>()

    // ServerHarness.inProcess & command optional/conditional tier produces T | "run" and rejects attempt upstreams
    const httpServerLayer = Layer.empty as unknown as Layer.Layer<HttpServer.HttpServer>
    const maybeInProcess = ServerHarness.inProcess("api", httpServerLayer, {
      tier: cond ? "attempt" : undefined
    })
    expect(maybeInProcess).type.toBe<
      Harness.Harness<ServerHarness.AppServer, ServerHarness.ServerStartupError, never, "attempt" | "run", "live">
    >()
    expect(Harness.provide(dbAttemptHarness)).type.not.toBeCallableWith(maybeInProcess)

    const cmdOpts: ServerHarness.CommandServerOptions<never, "attempt"> = {
      command: "node",
      ready: { _tag: "Http", url: "http://127.0.0.1:3000" }
    }
    const maybeCmd = ServerHarness.command("cmd-api", cmdOpts)
    expect(maybeCmd).type.toBe<
      Harness.Harness<
        ServerHarness.AppServer,
        ServerHarness.ServerStartupError,
        ChildProcessSpawner.ChildProcessSpawner,
        "attempt" | "run",
        "live"
      >
    >()
    expect(Harness.provide(dbAttemptHarness)).type.not.toBeCallableWith(maybeCmd)

    // MergeClock preserves "any" on union pairs
    expect<Harness.MergeClock<"any" | "virtual", "any" | "virtual">>().type.toBe<"any" | "virtual">()
    expect<Harness.MergeClock<"any" | "live", "any" | "live">>().type.toBe<"any" | "live">()

    // PlayHarness.withAppServer accepts "any"-clock BrowserPool while still rejecting "virtual"
    const anyClockPool = Harness.run("any-pool", Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>)
    const virtualClockPool = Harness.run(
      "virt-pool",
      Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>,
      { clock: "virtual" }
    )
    const wiredAny = anyClockPool.pipe(PlayHarness.withAppServer(appServerHarness))
    expect(wiredAny).type.toBe<Harness.Harness<BrowserPool.BrowserPool, never, never, "run", "live">>()
    expect(PlayHarness.withAppServer(appServerHarness)).type.not.toBeCallableWith(virtualClockPool)

    // Unbranded raw object literals cannot bypass Spec.override or Spec.matrix
    expect(Spec.override).type.not.toBeCallableWith({ targetId: dbRunHarness.id, replacement: cacheRunHarness })
    expect(Spec.override).type.not.toBeCallableWith(closedSpec, {
      targetId: dbRunHarness.id,
      replacement: cacheRunHarness
    })
    expect(Spec.matrix).type.not.toBeCallableWith({
      bad: { targetId: dbRunHarness.id, replacement: cacheRunHarness }
    })
  })

  it("enforces Spec.given harness-tuple tier monotonicity while permitting independent mixed-tier tuples", () => {
    const dbSuiteHarness = Harness.suite("db-suite", Layer.empty as unknown as Layer.Layer<Db>)
    const dbTestHarness = Harness.test("db-test", Layer.empty as unknown as Layer.Layer<Db>)
    const cacheSuiteHarness = Harness.suite("cache-suite", Layer.empty as unknown as Layer.Layer<Cache>)
    const fsRunHarness = Harness.run("fs-run", Layer.empty as unknown as Layer.Layer<FsDep>)
    const usesDbAndCache = Spec.test("uses db + cache", () =>
      Effect.gen(function*() {
        const db = yield* Db
        const cache = yield* Cache
        yield* Assert.strictEqual(yield* db.query(), yield* cache.get())
      }))
    const leaf = Spec.test("ok", () => Assert.isTrue(true))

    // Adjacent tier inversions: shorter-lived outer providing service required by longer-lived inner
    expect(Spec.given).type.not.toBeCallableWith("attempt -> suite", [dbAttemptHarness, cacheSuiteNeedsDb], [leaf])
    expect(Spec.given).type.not.toBeCallableWith("attempt -> run", [dbAttemptHarness, cacheRunNeedsDb], [leaf])
    expect(Spec.given).type.not.toBeCallableWith("suite -> run", [dbSuiteHarness, cacheRunNeedsDb], [leaf])
    expect(Spec.given).type.not.toBeCallableWith("test -> suite", [dbTestHarness, cacheSuiteNeedsDb], [leaf])

    // Non-adjacent tier inversions (intervening unrelated harness does not mask the violation)
    expect(Spec.given).type.not.toBeCallableWith(
      "attempt -> unrelated -> suite",
      [dbAttemptHarness, fsRunHarness, cacheSuiteNeedsDb],
      [leaf]
    )
    expect(Spec.given).type.not.toBeCallableWith(
      "suite -> unrelated -> run",
      [dbSuiteHarness, fsRunHarness, cacheRunNeedsDb],
      [leaf]
    )

    // Union outer harness containing a shorter-lived branch is also rejected
    const maybeAttemptDb = cond ? dbAttemptHarness : dbRunHarness
    expect(Spec.given).type.not.toBeCallableWith(
      "union outer -> suite",
      [maybeAttemptDb, cacheSuiteNeedsDb],
      [leaf]
    )

    // Shadowing by an intervening longer-lived harness makes inner dependency valid
    const shadowedValid = Spec.given(
      "shadowed db",
      [dbAttemptHarness, dbRunHarness, cacheSuiteNeedsDb],
      [usesDbAndCache]
    )
    expect(Spec.runnable(shadowedValid)).type.toBe<Spec.Spec<never, "any">>()

    // Independent mixed-tier tuples (shorter-lived outer + longer-lived inner with no dependency) are accepted
    const independentRun = Spec.given("attempt + independent run", [dbAttemptHarness, cacheRunHarness], [
      usesDbAndCache
    ])
    expect(independentRun).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.runnable(independentRun)).type.toBe<Spec.Spec<never, "any">>()

    const independentSuite = Spec.given("attempt + independent suite", [dbAttemptHarness, cacheSuiteHarness], [
      usesDbAndCache
    ])
    expect(independentSuite).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.runnable(independentSuite)).type.toBe<Spec.Spec<never, "any">>()
  })

  it("supports dual Spec.tag, new SuiteOptions fields, and Spec.provide* buildTimeout/teardownTimeout options", () => {
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        yield* Assert.strictEqual(yield* db.query(), "ok")
      }))
    const liveSpec = Spec.test("live", () => Assert.isTrue(true)).pipe(Spec.provide(poolHarness))

    // Dual Spec.tag: data-first and data-last (both .pipe and pipe())
    const taggedDataFirst = Spec.tag(needsDb, "unit", "fast")
    const taggedPipeFn = pipe(needsDb, Spec.tag("unit", "fast"))
    const taggedDotPipe = liveSpec.pipe(Spec.tag("browser"))
    expect(taggedDataFirst).type.toBe<Spec.Spec<Db, "any">>()
    expect(taggedPipeFn).type.toBe<Spec.Spec<Db, "any">>()
    expect(taggedDotPipe).type.toBe<Spec.Spec<never, "live">>()

    // SuiteOptions new optional fields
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

    // Spec.provideAttempt / provideTest / provideSuite / provideRun buildTimeout & teardownTimeout
    const dbLayer = Layer.empty as unknown as Layer.Layer<Db>
    const viaAttemptPipe = needsDb.pipe(
      Spec.provideAttempt(dbLayer, { buildTimeout: "5 seconds", teardownTimeout: "2 seconds" })
    )
    const viaAttemptDirect = Spec.provideAttempt(needsDb, dbLayer, {
      label: "db-attempt",
      clock: "live",
      buildTimeout: 5000,
      teardownTimeout: 2000
    })
    expect(viaAttemptPipe).type.toBe<Spec.Spec<never, "any">>()
    expect(viaAttemptDirect).type.toBe<Spec.Spec<never, "live">>()

    const viaTestPipe = needsDb.pipe(
      Spec.provideTest(dbLayer, { buildTimeout: "5 seconds", teardownTimeout: "2 seconds" })
    )
    const viaTestDirect = Spec.provideTest(needsDb, dbLayer, {
      buildTimeout: 5000,
      teardownTimeout: "3 seconds"
    })
    expect(viaTestPipe).type.toBe<Spec.Spec<never, "any">>()
    expect(viaTestDirect).type.toBe<Spec.Spec<never, "any">>()

    const viaSuitePipe = needsDb.pipe(
      Spec.provideSuite(dbLayer, { buildTimeout: "10 seconds", teardownTimeout: "5 seconds" })
    )
    const viaSuiteDirect = Spec.provideSuite(needsDb, dbLayer, {
      clock: "live",
      buildTimeout: "10 seconds",
      teardownTimeout: "5 seconds"
    })
    expect(viaSuitePipe).type.toBe<Spec.Spec<never, "any">>()
    expect(viaSuiteDirect).type.toBe<Spec.Spec<never, "live">>()

    const viaRunPipe = needsDb.pipe(
      Spec.provideRun("shared/db", dbLayer, { buildTimeout: "30 seconds", teardownTimeout: "15 seconds" })
    )
    const viaRunDirect = Spec.provideRun(needsDb, "shared/db", dbLayer, {
      clock: "live",
      buildTimeout: "30 seconds",
      teardownTimeout: "15 seconds"
    })
    expect(viaRunPipe).type.toBe<Spec.Spec<never, "any">>()
    expect(viaRunDirect).type.toBe<Spec.Spec<never, "live">>()

    // Non-Duration buildTimeout is rejected
    expect(Spec.provideAttempt).type.not.toBeCallableWith(dbLayer, { buildTimeout: true })
    expect(Spec.provideRun).type.not.toBeCallableWith("shared/db", dbLayer, { teardownTimeout: true })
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
      specs: simpleSpec.pipe(Spec.override(Harness.override(dbRunHarness, dbLayerNeedingFs)))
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
