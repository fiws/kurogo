import { Context, Effect, Exit, Schema } from "effect"
import type * as TestClock from "effect/testing/TestClock"
import type { BrowserPool } from "kurogo"
import { Assert, Given, Harness, PlayHarness, Runner, type ServerHarness, Spec } from "kurogo/test"
import { Play } from "kurogo/testing"
import { describe, expect, it } from "tstyche"

class Db extends Context.Service<Db, { readonly query: () => Effect.Effect<string> }>()("typetest/Db") {}
class Cache extends Context.Service<Cache, { readonly get: () => Effect.Effect<string> }>()("typetest/Cache") {}
class DomainErr extends Schema.TaggedError<DomainErr>()("DomainErr", { code: Schema.Int }) {}
class OtherErr extends Schema.TaggedError<OtherErr>()("OtherErr", { reason: Schema.String }) {}

declare const dbRunHarness: Harness.Harness<Db, never, never, "run", "any">
declare const dbAttemptHarness: Harness.Harness<Db, never, never, "attempt", "any">
declare const cacheSuiteNeedsDb: Harness.Harness<Cache, never, Db, "suite", "any">
declare const cacheRunNeedsDb: Harness.Harness<Cache, never, Db, "run", "any">
declare const poolHarness: Harness.Harness<BrowserPool.BrowserPool, never, never, "run", "live">
declare const appServerHarness: Harness.Harness<ServerHarness.AppServer, never, never, "run", "live">

describe("kurogo/test compile-time guarantees", () => {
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

  it("rejects async/Promise, nested Effect, non-void, and any in Spec.test", () => {
    // Valid Effect<void>
    Spec.test("ok", () => Assert.isTrue(true))

    // Promise / async rejected
    expect(Spec.test).type.not.toBeCallableWith("async", async () => {})

    // Plain void rejected
    expect(Spec.test).type.not.toBeCallableWith("plain", () => undefined)

    // Non-void Effect rejected
    expect(Spec.test).type.not.toBeCallableWith("number", () => Effect.succeed(42))

    // Nested Effect (forgotten yield*) rejected
    expect(Spec.test).type.not.toBeCallableWith("nested", () => Effect.succeed(Assert.isTrue(true)))

    // `any` rejected
    expect(Spec.test).type.not.toBeCallableWith("any", () => (undefined as any))
  })

  it("enforces five-tier monotonicity on Harness.provide", () => {
    // Allowed: run -> suite
    const valid = cacheSuiteNeedsDb.pipe(Harness.provide(dbRunHarness))
    expect(valid).type.toBe<Harness.Harness<Cache, never, never, "suite", "any">>()

    // Forbidden: attempt -> run (tier inversion!)
    expect(Harness.provide(dbAttemptHarness)).type.not.toBeCallableWith(cacheRunNeedsDb)

    // Forbidden: attempt -> suite (tier inversion!)
    expect(Harness.provide(dbAttemptHarness)).type.not.toBeCallableWith(cacheSuiteNeedsDb)
  })

  it("forbids mixing virtual TestClock with live browser harnesses at compile time", () => {
    const virtualTest = Spec.test("virtual", () => Assert.isTrue(true)).pipe(
      Spec.provide(Harness.testClock())
    )
    expect(virtualTest).type.toBe<Spec.Spec<never, "virtual">>()

    const livePlaySpec = Spec.given("Play", PlayHarness.open({ html: "<p>hi</p>" }), [
      Spec.test("sees play", () =>
        Effect.gen(function*() {
          const play = yield* Play.PlayService
          yield* Assert.isDefined(play)
        }))
    ])
    expect(livePlaySpec).type.toBe<Spec.Spec<BrowserPool.BrowserPool, "live">>()

    // Cannot provide live BrowserPool to virtual spec
    expect(Spec.provide(poolHarness)).type.not.toBeCallableWith(virtualTest)

    // Cannot provide virtual TestClock to live Play spec
    expect(Spec.provide(Harness.testClock())).type.not.toBeCallableWith(livePlaySpec)

    // Cannot even wrap virtual TestClock OUTSIDE after BrowserPool was already provided (no erasure!)
    const closedLive = livePlaySpec.pipe(Spec.provide(poolHarness))
    expect(closedLive).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.provide(Harness.testClock())).type.not.toBeCallableWith(closedLive)

    // Explicit bridgeLiveClock escape hatch allows hybrid composition
    const bridged = Harness.bridgeLiveClock(Harness.testClock())
    expect(bridged).type.toBe<Harness.Harness<TestClock.TestClock, never, never, "attempt", "any">>()
    const hybrid = closedLive.pipe(Spec.provide(bridged))
    expect(hybrid).type.toBe<Spec.Spec<never, "live">>()
  })

  it("types yieldable Given tokens with invariant value tags and compile-time scoping", () => {
    const OrderId = Given.attempt("OrderId", Effect.succeed("ord_1"))
    const OrderNum = Given.attempt("OrderId", Effect.succeed(123))

    const usesOrder = Spec.test("reads order id", () =>
      Effect.gen(function*() {
        const id = yield* OrderId
        expect(id).type.toBe<string>()
        yield* Assert.strictEqual(id, "ord_1")
      }))

    // Unprovided outside Spec.given -> not runnable
    expect(Spec.runnable).type.not.toBeCallableWith(usesOrder)

    // Same name but different value type does NOT satisfy OrderId (invariant A)
    const wrongType = Spec.given("wrong", OrderNum, [usesOrder])
    expect(Spec.runnable).type.not.toBeCallableWith(wrongType)

    // Matching Given satisfies R cleanly
    const satisfied = Spec.given("with order", OrderId, [usesOrder])
    expect(Spec.runnable(satisfied)).type.toBe<Spec.Spec<never, "any">>()
  })

  it("locks Assert operand types via NoInfer and constrains failsWithTag to E['_tag']", () => {
    expect(Assert.strictEqual).type.not.toBeCallableWith(42, "42")
    expect(Assert.equal).type.not.toBeCallableWith({ a: 1 }, { a: "1" })

    const exit = Exit.fail(new DomainErr({ code: 400 })) as Exit.Exit<string, DomainErr | OtherErr>
    const narrowed = Assert.failsWithTag(exit, "DomainErr")
    expect(narrowed).type.toBe<Effect.Effect<DomainErr, Assert.AssertionFailure>>()
    expect(Assert.failsWithTag).type.not.toBeCallableWith(exit, "NonExistentTag")
  })

  it("verifies every Runner.plan MatrixProfile satisfies all Spec requirements", () => {
    const needsPool = Spec.test("browser", () =>
      Effect.gen(function*() {
        const p = yield* (PlayHarness.open({ html: "<div/>" }).layer as unknown as Effect.Effect<
          unknown,
          never,
          BrowserPool.BrowserPool
        >)
        yield* Assert.isDefined(p)
      }))

    const validProfile = Runner.profile("chromium", { harness: poolHarness })
    const missingProfile = Runner.profile("incomplete", { harness: appServerHarness })

    const okPlan = Runner.plan({
      specs: [needsPool],
      profiles: [validProfile]
    })
    expect(okPlan).type.toBe<Runner.RunPlan<never>>()

    // Missing BrowserPool in profile is a compile-time error!
    expect(Runner.plan).type.not.toBeCallableWith({
      specs: [needsPool],
      profiles: [missingProfile]
    })
  })
})
