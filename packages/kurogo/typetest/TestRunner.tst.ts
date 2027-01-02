import { Context, Duration, Effect, Layer, pipe, Schedule, Schema } from "effect"
import type * as HttpServer from "effect/http/HttpServer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { Rpc, type RpcClient, type RpcClientError, RpcGroup, RpcMiddleware } from "effect/rpc"
import type * as Stream from "effect/Stream"
import * as Assert from "effect/testing/Assert"
import type * as TestClock from "effect/testing/TestClock"
import type { Component, View } from "effect/ui"
import type { Case } from "effect/ui/testing"
import { BrowserPool, type Page } from "kurogo"
import {
  AppServer,
  Fixture,
  GithubActionsReporter,
  HtmlReporter,
  Play,
  PlayFixture,
  Reporter,
  Runner,
  Spec,
  type Workbench
} from "kurogo/testing"
import { describe, expect, it } from "tstyche"

class Db extends Context.Service<Db, { readonly query: () => Effect.Effect<string> }>()("typetest/Db") {}
class Cache extends Context.Service<Cache, { readonly get: () => Effect.Effect<string> }>()("typetest/Cache") {}
class FsDep extends Context.Service<FsDep, { readonly read: () => string }>()("typetest/FsDep") {}
class ForeignHost extends Context.Service<ForeignHost, { readonly kind: "foreign" }>()("typetest/ForeignHost") {}

interface ForeignElements extends View.Elements {
  readonly Host: ForeignHost
  readonly Elements: { readonly box: { readonly Props: {}; readonly Events: {} } }
}
declare const foreignCase: Case.Case<
  Component.Members<"Foreign", {}, boolean, never, never, never, ForeignElements, never>,
  never
>

declare const dbGlobalFixture: Fixture.Fixture<Db, never, never, "global", "any">
declare const dbGlobalNeedsFs: Fixture.Fixture<Db, never, FsDep, "global", "live">
declare const cacheGlobalNeedsDb: Fixture.Fixture<Cache, never, Db, "global", "any">
declare const dbWorkerFixture: Fixture.Fixture<Db, never, never, "worker", "any">
declare const cacheWorkerFixture: Fixture.Fixture<Cache, never, never, "worker", "any">
declare const dbAttemptFixture: Fixture.Fixture<Db, never, never, "attempt", "any">
declare const cacheSuiteNeedsDb: Fixture.Fixture<Cache, never, Db, "suite", "any">
declare const cacheWorkerNeedsDb: Fixture.Fixture<Cache, never, Db, "worker", "any">
declare const poolFixture: Fixture.Fixture<BrowserPool.BrowserPool, never, never, "worker", "live">
declare const appServerGlobalFixture: Fixture.Fixture<AppServer.AppServer, never, never, "global", "live">
declare const appServerWorkerFixture: Fixture.Fixture<AppServer.AppServer, never, never, "worker", "live">
declare const anyAppServerFixture: Fixture.Fixture<AppServer.AppServer, never, never, "global", "any">
declare const dbLayerNeedingFs: Layer.Layer<Db, never, FsDep>
declare const cacheOnlyLayer: Layer.Layer<Cache>
declare const cond: boolean

describe("kurogo/testing compile-time guarantees", () => {
  it("tracks Spec requirements and enforces Spec.runnable closed-world R = never", () => {
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        Assert.strictEquals(yield* db.query(), "ok")
      }))

    expect(needsDb).type.toBe<Spec.Spec<Db, "any">>()
    expect(Spec.runnable).type.not.toBeCallableWith(needsDb)

    const closed = needsDb.pipe(Spec.provide(dbWorkerFixture))
    expect(closed).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.runnable(closed)).type.toBe<Spec.Spec<never, "any">>()
  })

  it("rejects async/Promise, nested Effect, non-void, partial unions, and any in Spec.test, Spec.testSync, Spec.prop, and Spec.propSync", () => {
    Spec.test("ok", () => Effect.sync(() => Assert.isTrue(true)))
    Spec.testSync("ok sync", () => Assert.isTrue(true))
    Spec.testSync("ok sync never", () => Assert.fail("intentional"))
    Spec.prop("ok prop", [Schema.Int], (n) => Effect.sync(() => Assert.strictEquals(n, n)))
    Spec.propSync("ok prop sync", [Schema.Int], (n) => Assert.strictEquals(n, n))
    Spec.propSync("ok prop sync opts", [Schema.Int], (n) => Assert.strictEquals(n, n), { runs: 10 })

    expect(Spec.testSync("typed", () => Assert.isTrue(true))).type.toBe<Spec.Spec<never, "any">>()
    expect(Spec.propSync("typed prop", [Schema.Int], (n) => Assert.strictEquals(n, n))).type.toBe<
      Spec.Spec<never, "any">
    >()

    // Spec.test rejections
    expect(Spec.test).type.not.toBeCallableWith("async", async () => {})
    expect(Spec.test).type.not.toBeCallableWith("plain", () => undefined)
    expect(Spec.test).type.not.toBeCallableWith("number", () => Effect.succeed(42))
    expect(Spec.test).type.not.toBeCallableWith("nested", () => Effect.succeed(Effect.void))
    expect(Spec.test).type.not.toBeCallableWith("any", () => (undefined as any))
    expect(Spec.test).type.not.toBeCallableWith("partial undefined", () => {
      if (cond) return Effect.void
    })
    const unionEff = (cond ? Effect.fail("e1" as const) : Effect.succeed(42)) as
      | Effect.Effect<void, "e1">
      | Effect.Effect<number, "e2">
    expect(Spec.test).type.not.toBeCallableWith("partial non-void union", () => unionEff)

    // Spec.testSync rejections
    expect(Spec.testSync).type.not.toBeCallableWith("effect", () => Effect.void)
    expect(Spec.testSync).type.not.toBeCallableWith("async", async () => {})
    expect(Spec.testSync).type.not.toBeCallableWith("number", () => 42)
    expect(Spec.testSync).type.not.toBeCallableWith("boolean", () => true)
    expect(Spec.testSync).type.not.toBeCallableWith("any", () => (undefined as any))
    expect(Spec.testSync).type.not.toBeCallableWith("partial effect", () => {
      if (cond) return Effect.void
    })
    expect(Spec.testSync).type.not.toBeCallableWith("partial promise", () => {
      if (cond) return Promise.resolve()
    })

    // Spec.prop rejections (including `any`, non-void, and partial unions while preserving contextual typing)
    expect(Spec.prop).type.not.toBeCallableWith("any prop", [Schema.Int], (n: number) => (n as any))
    expect(Spec.prop).type.not.toBeCallableWith("non-void prop", [Schema.Int], (n: number) => Effect.succeed(n))
    expect(Spec.prop).type.not.toBeCallableWith(
      "union prop",
      [Schema.Int],
      (n: number) => n > 0 ? Effect.void : undefined
    )
    expect(Spec.prop).type.not.toBeCallableWith("promise prop", [Schema.Int], async () => {})

    // Spec.propSync rejections
    expect(Spec.propSync).type.not.toBeCallableWith("effect prop", [Schema.Int], () => Effect.void)
    expect(Spec.propSync).type.not.toBeCallableWith("async prop", [Schema.Int], async () => {})
    expect(Spec.propSync).type.not.toBeCallableWith("bool prop", [Schema.Int], (n: number) => n === n)
    expect(Spec.propSync).type.not.toBeCallableWith("any prop", [Schema.Int], (n: number) => (n as any))
    expect(Spec.propSync).type.not.toBeCallableWith(
      "partial effect prop",
      [Schema.Int],
      (n: number) => n > 0 ? Effect.void : undefined
    )
    // Unannotated callbacks returning Effect or boolean must also be rejected
    // @ts-expect-error Expected 4 arguments
    Spec.propSync("unannotated effect prop", [Schema.Int], (n) => Effect.succeed(n))
    // @ts-expect-error Expected 4 arguments
    Spec.propSync("unannotated bool prop", [Schema.Int], (n) => n === n)
  })

  it("enforces five-tier ordering on Fixture.provide, provideMerge, and union tiers", () => {
    const globalFromGlobal = cacheGlobalNeedsDb.pipe(Fixture.provide(dbGlobalFixture))
    expect(globalFromGlobal).type.toBe<Fixture.Fixture<Cache, never, never, "global", "any">>()

    const workerFromGlobal = cacheWorkerNeedsDb.pipe(Fixture.provide(dbGlobalFixture))
    expect(workerFromGlobal).type.toBe<Fixture.Fixture<Cache, never, never, "worker", "any">>()

    const valid = cacheSuiteNeedsDb.pipe(Fixture.provide(dbWorkerFixture))
    expect(valid).type.toBe<Fixture.Fixture<Cache, never, never, "suite", "any">>()

    const merged = cacheSuiteNeedsDb.pipe(Fixture.provideMerge(dbWorkerFixture))
    expect(merged).type.toBe<Fixture.Fixture<Db | Cache, never, never, "suite", "any">>()

    const mergedGlobalWorker = cacheWorkerNeedsDb.pipe(Fixture.provideMerge(dbGlobalFixture))
    expect(mergedGlobalWorker).type.toBe<Fixture.Fixture<Db | Cache, never, never, "worker", "any">>()

    // Global fixtures cannot depend on worker, suite, test, or attempt fixtures
    expect(Fixture.provide(dbWorkerFixture)).type.not.toBeCallableWith(cacheGlobalNeedsDb)
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(cacheGlobalNeedsDb)
    expect(Fixture.provideMerge(dbWorkerFixture)).type.not.toBeCallableWith(cacheGlobalNeedsDb)

    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(cacheWorkerNeedsDb)
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(cacheSuiteNeedsDb)
    expect(Fixture.provideMerge(dbAttemptFixture)).type.not.toBeCallableWith(cacheWorkerNeedsDb)

    // Union tiers must remain sound
    expect<Fixture.TierOrder<"global" | "worker", "global">>().type.not.toBeAssignableFrom<unknown>()
    expect<Fixture.TierOrder<"worker" | "attempt", "suite">>().type.not.toBeAssignableFrom<unknown>()
    expect<Fixture.MergeClock<"any" | "live", "virtual">>().type.toBe<never>()
    expect<Fixture.Fixture.Out<never>>().type.toBe<never>()
    expect<Fixture.Fixture.In<never>>().type.toBe<never>()
  })

  it("types Fixture.global, Fixture.globalSetup, Fixture.globalRpc, and Fixture.WorkerInfo", () => {
    // WorkerInfo is an ambient Context.Reference and adds zero service requirements
    const readsWorkerInfo = Spec.test("reads worker info", () =>
      Effect.gen(function*() {
        const info = yield* Fixture.WorkerInfo
        Assert.strictEquals(typeof info.index, "number")
        Assert.strictEquals(typeof info.count, "number")
      }))
    expect(readsWorkerInfo).type.toBe<Spec.Spec<never, "any">>()

    // Fixture.global infers data from schema, strips Scope, and propagates RSetup | RLayer | ESetup | ELayer
    const globalDb = Fixture.global("typetest/global-db", {
      schema: Schema.Struct({ url: Schema.String }),
      setup: Effect.acquireRelease(
        Effect.map(FsDep, (fs) => ({ url: fs.read() })),
        () => Effect.void
      ),
      layer: (data) => Layer.succeed(Db, { query: () => Effect.succeed(data.url) })
    })
    expect(globalDb).type.toBe<Fixture.Fixture<Db, Schema.SchemaError, FsDep, "global", "any">>()

    const globalWithLayerDep = Fixture.global("typetest/global-layer-dep", {
      schema: Schema.Struct({ url: Schema.String }),
      setup: Effect.succeed({ url: "http://127.0.0.1:5432" }).pipe(
        Effect.flatMap((v) => (cond ? Effect.succeed(v) : Effect.fail("setup-err" as const)))
      ),
      layer: (data) =>
        Layer.effect(
          Db,
          Effect.gen(function*() {
            const fs = yield* FsDep
            if (cond) return yield* Effect.fail("layer-err" as const)
            return { query: () => Effect.succeed(`${data.url}:${fs.read()}`) }
          })
        )
    })
    expect(globalWithLayerDep).type.toBe<
      Fixture.Fixture<Db, "setup-err" | "layer-err" | Schema.SchemaError, FsDep, "global", "any">
    >()

    const globalDbLive = Fixture.global(
      "typetest/global-db-live",
      {
        schema: Schema.Struct({ url: Schema.String }),
        setup: Effect.succeed({ url: "http://127.0.0.1:5432" }),
        layer: (data) => Layer.succeed(Db, { query: () => Effect.succeed(data.url) })
      },
      { clock: "live" }
    )
    expect(globalDbLive).type.toBe<Fixture.Fixture<Db, Schema.SchemaError, never, "global", "live">>()

    // Mismatched setup return type against schema is rejected
    expect(Fixture.global).type.not.toBeCallableWith("typetest/bad-schema", {
      schema: Schema.Struct({ url: Schema.String }),
      setup: Effect.succeed({ url: 123 }),
      layer: () => Layer.empty
    })

    // Fixture.globalSetup returns Out = never, strips Scope, preserves R, rejects capacity & worker upstreams
    const setupEffect = Effect.acquireRelease(
      Effect.map(FsDep, (fs) => fs.read()),
      () => Effect.void
    )
    const migrate = Fixture.globalSetup("typetest/migrate", setupEffect)
    expect(migrate).type.toBe<Fixture.Fixture<never, never, FsDep, "global", "any">>()
    expect(Fixture.provide(dbWorkerFixture)).type.not.toBeCallableWith(migrate)
    expect(Fixture.globalSetup).type.not.toBeCallableWith("typetest/migrate-cap", Effect.void, {
      capacity: { _tag: "Exclusive" }
    })

    const migrateLive = Fixture.globalSetup("typetest/migrate-live", Effect.void, { clock: "live" })
    expect(migrateLive).type.toBe<Fixture.Fixture<never, never, never, "global", "live">>()

    // Fixture.globalRpc is always "live", supports both `layer` and `service` shorthand,
    // and subtracts handlers-provided RpcMiddleware from In
    const PoolRpcs = RpcGroup.make(
      Rpc.make("checkout", { success: Schema.String })
    )
    class PoolClientService extends Context.Service<
      PoolClientService,
      RpcClient.FromGroup<typeof PoolRpcs, RpcClientError.RpcClientError>
    >()("typetest/PoolClientService") {}

    class BadPoolClientNoRpcError extends Context.Service<
      BadPoolClientNoRpcError,
      RpcClient.FromGroup<typeof PoolRpcs>
    >()("typetest/BadPoolClientNoRpcError") {}

    const poolHandlers = PoolRpcs.toLayer({
      checkout: () => Effect.map(FsDep, (fs) => fs.read())
    })

    const rpcViaLayer = Fixture.globalRpc("typetest/rpc-layer", {
      rpcs: PoolRpcs,
      handlers: poolHandlers,
      layer: (client) => Layer.succeed(Db, { query: () => client.checkout().pipe(Effect.orDie) })
    })
    expect(rpcViaLayer).type.toBe<Fixture.Fixture<Db, never, FsDep, "global", "live">>()

    // globalRpc is always "live" so combining directly with virtual TestClock fails at compile time
    const virtualTest = Spec.test("v", () => Effect.void).pipe(Spec.provide(Fixture.testClock()))
    expect(Spec.provide(rpcViaLayer)).type.not.toBeCallableWith(virtualTest)

    const rpcViaService = Fixture.globalRpc("typetest/rpc-service", {
      rpcs: PoolRpcs,
      handlers: poolHandlers,
      service: PoolClientService
    })
    expect(rpcViaService).type.toBe<Fixture.Fixture<PoolClientService, never, FsDep, "global", "live">>()

    // Bundling server RpcMiddleware inside handlers eliminates it from Fixture.In
    class AuditMiddleware extends RpcMiddleware.Service<AuditMiddleware>()("typetest/AuditMiddleware") {}
    const AuditedRpcs = PoolRpcs.middleware(AuditMiddleware)
    const auditLayer = Layer.succeed(
      AuditMiddleware,
      AuditMiddleware.of((effect) => effect)
    )
    const rpcWithBundledMiddleware = Fixture.globalRpc("typetest/rpc-mw", {
      rpcs: AuditedRpcs,
      handlers: Layer.merge(
        AuditedRpcs.toLayer({ checkout: () => Effect.succeed("ok") }),
        auditLayer
      ),
      layer: (client) => Layer.succeed(Db, { query: () => client.checkout().pipe(Effect.orDie) })
    })
    expect(rpcWithBundledMiddleware).type.toBe<Fixture.Fixture<Db, never, never, "global", "live">>()

    // Missing handlers, wrong service shape, or service omitting RpcClientError MUST be rejected
    expect(Fixture.globalRpc).type.not.toBeCallableWith("typetest/rpc-empty-handlers", {
      rpcs: PoolRpcs,
      handlers: Layer.empty,
      service: PoolClientService
    })
    expect(Fixture.globalRpc).type.not.toBeCallableWith("typetest/rpc-bad-service", {
      rpcs: PoolRpcs,
      handlers: poolHandlers,
      service: BadPoolClientNoRpcError
    })
    expect(Fixture.globalRpc).type.not.toBeCallableWith("typetest/rpc-wrong-service", {
      rpcs: PoolRpcs,
      handlers: poolHandlers,
      service: Cache
    })
  })

  it("anchors Fixture.override Out from target, supports Fixture replacements, and rejects raw Layers on global targets", () => {
    const validOverride = Fixture.override(dbWorkerFixture, dbLayerNeedingFs)
    expect(validOverride).type.toBe<Fixture.FixtureOverride<Db, never, FsDep, "worker", "any">>()

    // Overriding a global fixture requires a global Fixture (raw Layers, wrong Out, and narrower Fixtures are rejected)
    const validGlobalOverride = Fixture.override(dbGlobalFixture, dbGlobalNeedsFs)
    expect(validGlobalOverride).type.toBe<Fixture.FixtureOverride<Db, never, FsDep, "global", "live">>()

    expect(Fixture.override).type.not.toBeCallableWith(dbGlobalFixture, dbLayerNeedingFs)
    expect(Fixture.override).type.not.toBeCallableWith(dbGlobalFixture, cacheGlobalNeedsDb)
    expect(Fixture.override).type.not.toBeCallableWith(dbGlobalFixture, dbWorkerFixture)
    expect(Fixture.override).type.not.toBeCallableWith(dbGlobalFixture, dbAttemptFixture)

    // Overriding a worker fixture accepts a global or worker Fixture, rejecting narrower Fixtures
    const workerWithGlobal = Fixture.override(dbWorkerFixture, dbGlobalNeedsFs)
    expect(workerWithGlobal).type.toBe<Fixture.FixtureOverride<Db, never, FsDep, "global", "live">>()
    expect(Fixture.override).type.not.toBeCallableWith(dbWorkerFixture, dbAttemptFixture)

    // Empty or wrong-service layers MUST be rejected at compile time
    expect(Fixture.override).type.not.toBeCallableWith(dbWorkerFixture, Layer.empty)
    expect(Fixture.override).type.not.toBeCallableWith(dbWorkerFixture, cacheOnlyLayer)
  })

  it("forbids mixing virtual TestClock with live browser fixtures across provide, provideEach, provideShared, beforeAll, beforeEach, and matrix", () => {
    const virtualTest = Spec.test("virtual", () => Effect.void).pipe(
      Spec.provide(Fixture.testClock())
    )
    expect(virtualTest).type.toBe<Spec.Spec<never, "virtual">>()

    const livePlaySpec = Spec.suite("Play", [
      Spec.test("sees play", () =>
        Effect.gen(function*() {
          const play = yield* Play.Play
          Assert.defined(play)
        }))
    ]).pipe(Spec.provide(PlayFixture.open({ html: "<p>hi</p>" })))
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

    const liveViaProvideEach = Spec.test("x", () => Effect.void).pipe(
      Spec.provideEach(Layer.empty, { clock: "live" })
    )
    expect(liveViaProvideEach).type.toBe<Spec.Spec<never, "live">>()
    expect(Spec.provide(Fixture.testClock())).type.not.toBeCallableWith(liveViaProvideEach)

    // Spec.matrix supports multi-service provideMerge entries AND enforces ClockMode
    const multiEntry = Fixture.provideMerge(poolFixture, appServerGlobalFixture)
    const needsBoth = Spec.test("needs both", () =>
      Effect.gen(function*() {
        const p = yield* BrowserPool.BrowserPool
        const s = yield* AppServer.AppServer
        Assert.defined(p)
        Assert.defined(s)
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

  it("checks PlayFixture workbench HTML guard, withAppServer clock widening, Spec.override, Spec.matrix overrides, and Runner.plan RPlatform propagation", () => {
    // Non-HTML case rejected by PlayFixture.workbench
    expect(PlayFixture.workbench).type.not.toBeCallableWith(foreignCase)

    // Both "live" and "any" global/worker AppServer fixtures work with withAppServer & workbenchFromServer
    const withAny = poolFixture.pipe(PlayFixture.withAppServer(anyAppServerFixture))
    expect(withAny).type.toBe<Fixture.Fixture<BrowserPool.BrowserPool, never, never, "worker", "live">>()
    // Global AppServer narrows to "worker" tier in workbenchFromServer (avoiding tier inversion against BrowserPool)
    const wbAny = PlayFixture.workbenchFromServer(anyAppServerFixture)
    expect(wbAny).type.toBe<Fixture.Fixture<Workbench.Workbench, never, BrowserPool.BrowserPool, "worker", "live">>()
    const wbGlobal = PlayFixture.workbenchFromServer(appServerGlobalFixture)
    expect(wbGlobal).type.toBe<Fixture.Fixture<Workbench.Workbench, never, BrowserPool.BrowserPool, "worker", "live">>()
    const wbWorker = PlayFixture.workbenchFromServer(appServerWorkerFixture)
    expect(wbWorker).type.toBe<Fixture.Fixture<Workbench.Workbench, never, BrowserPool.BrowserPool, "worker", "live">>()

    const needsPool = Spec.suite("browser", [
      Spec.test("ok", () => Effect.void)
    ]).pipe(Spec.provide(PlayFixture.open({ html: "<div/>" })))

    // Nested inline PlayFixture.open / extend / workbench preserve exact R (never widening to unknown)
    const nestedInlinePlay = Spec.suite("outer", [
      Spec.suite("inner-context", [
        Spec.test("ok", () => Effect.map(Play.Play, (p) => Assert.defined(p)))
      ]).pipe(Spec.provide(PlayFixture.open({ context: { locale: "de-DE" } }))),
      Spec.suite("inner-onFailure", [
        Spec.test("ok", () => Effect.map(Play.Play, (p) => Assert.defined(p)))
      ]).pipe(
        Spec.provide(
          PlayFixture.open({ url: "/a" }).extend({
            onFailure: () => Effect.asVoid(Effect.flatMap(Db, (db) => db.query()))
          })
        )
      ),
      Spec.suite("inner-wb", [
        Spec.test("ok", () => Effect.map(Play.Play, (p) => Assert.defined(p)))
      ]).pipe(Spec.provide(PlayFixture.workbench("Todo/saved", { failOnPageError: true })))
    ])
    expect(nestedInlinePlay).type.toBe<Spec.Spec<BrowserPool.BrowserPool | Db | Workbench.Workbench, "live">>()

    // Runner.plan accepts either a single Spec or an array of Specs and propagates remaining R into RunPlan<RPlatform>
    const singlePlan = Runner.plan({ specs: needsPool.pipe(Spec.provide(poolFixture)) })
    expect(singlePlan).type.toBe<Runner.RunPlan<never>>()

    const unprovidedPlan = Runner.plan({ specs: [needsPool] })
    expect(unprovidedPlan).type.toBe<Runner.RunPlan<BrowserPool.BrowserPool>>()

    const planWithBuildTimeout = Runner.plan({
      specs: needsPool.pipe(Spec.provide(poolFixture)),
      defaultBuildTimeout: "45 seconds"
    })
    expect(planWithBuildTimeout).type.toBe<Runner.RunPlan<never>>()

    const planWithInfiniteBuildTimeout = Runner.plan({
      specs: needsPool.pipe(Spec.provide(poolFixture)),
      defaultBuildTimeout: Duration.infinity
    })
    expect(planWithInfiniteBuildTimeout).type.toBe<Runner.RunPlan<never>>()

    expect(Runner.plan).type.not.toBeCallableWith({
      specs: [needsPool],
      defaultBuildTimeout: true
    })

    // Spec.override introducing FsDep propagates into Spec and RunPlan<FsDep>
    const fsOverride = Fixture.override(dbWorkerFixture, dbLayerNeedingFs)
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
          real: Fixture.override(dbWorkerFixture, Layer.empty as unknown as Layer.Layer<Db>),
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
        Assert.strictEquals(yield* db.query(), "ok")
      }))
    const mixedMatrix = needsDb.pipe(
      Spec.matrix({
        provided: dbWorkerFixture,
        overridden: fsOverride
      })
    )
    expect(Spec.runnable).type.not.toBeCallableWith(mixedMatrix)

    // Mixed-clock top-level siblings (unit TestClock spec + live browser spec) are allowed in Runner.plan
    const virtualOnly = Spec.test("v", () => Effect.void).pipe(Spec.provide(Fixture.testClock()))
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

  it("checks Spec.step duals, Spec.matrix union/clock guards, Spec.each clocks, Spec.prop never, and FixtureOptions<C>", () => {
    // Spec.step preserves Effect type in both data-first and data-last forms
    const directStep = Spec.step("a", Effect.succeed(1))
    const pipedStep = Effect.succeed(1).pipe(Spec.step("b"))
    expect(directStep).type.toBe<Effect.Effect<number>>()
    expect(pipedStep).type.toBe<Effect.Effect<number>>()

    // Spec.matrix union fixture entry does not falsely eliminate services
    const eitherFixture = cond ? dbWorkerFixture : cacheWorkerFixture
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        Assert.strictEquals(yield* db.query(), "ok")
      }))
    const matrixWithUnion = needsDb.pipe(Spec.matrix({ branch: eitherFixture }))
    expect(Spec.runnable).type.not.toBeCallableWith(matrixWithUnion)

    // Data-first Spec.matrix rejects mixed clocks at the call site
    const virtualTest = Spec.test("v", () => Effect.void).pipe(Spec.provide(Fixture.testClock()))
    expect(Spec.matrix).type.not.toBeCallableWith(virtualTest, { chrome: poolFixture })

    // Spec.each rejects mixed live/virtual clocks at the call site
    const closedLive = Spec.test("l", () => Effect.void).pipe(Spec.provide(poolFixture))
    expect(Spec.each).type.not.toBeCallableWith(
      "mixed",
      { a: 1, b: 2 },
      (n: number) => (n === 1 ? virtualTest : closedLive)
    )

    // Spec.prop rejects synchronously throwing callbacks returning never
    expect(Spec.prop).type.not.toBeCallableWith("sync throw", [Schema.Int], (_n: number): never => {
      throw new Error("boom")
    })

    // Fixture.worker accepts exported FixtureOptions<C> values
    const opts: Fixture.FixtureOptions<"live"> = { clock: "live" }
    const fromOpts = Fixture.worker("db-opts", Layer.empty, opts)
    expect(fromOpts).type.toBe<Fixture.Fixture<never, never, never, "worker", "live" | "any">>()
  })

  it("checks Fixture.override unions & In, AppServer tier overloads, MergeClock unions, and PlayFixture.withAppServer any-clock pools", () => {
    // Fixture.override rejects Layer.empty and partial layers on union target
    const unionTarget = cond ? dbWorkerFixture : cacheWorkerFixture
    expect(Fixture.override).type.not.toBeCallableWith(unionTarget, Layer.empty)
    expect(Fixture.override).type.not.toBeCallableWith(unionTarget, cacheOnlyLayer)

    // Fixture.override rejects plain Layer AND narrower Fixture on union target that may be "global"
    const maybeGlobalTarget = cond ? dbGlobalFixture : dbWorkerFixture
    expect(Fixture.override).type.not.toBeCallableWith(maybeGlobalTarget, dbLayerNeedingFs)
    expect(Fixture.override).type.not.toBeCallableWith(maybeGlobalTarget, dbWorkerFixture)
    expect(Fixture.override).type.toBeCallableWith(maybeGlobalTarget, dbGlobalNeedsFs)

    // Fixture.override preserves replacement In2 even when target is widened in covariant In
    const widenedTarget: Fixture.Fixture<Db, unknown, unknown, "worker", "any"> = dbWorkerFixture
    const ov = Fixture.override(widenedTarget, dbLayerNeedingFs)
    const closedSpec = Spec.test("uses db", () => Effect.map(Db, (db) => Assert.defined(db)))
      .pipe(Spec.provide(dbWorkerFixture))
    const planWithWidenedOverride = Runner.plan({
      specs: closedSpec.pipe(Spec.override(ov))
    })
    expect(planWithWidenedOverride).type.toBe<Runner.RunPlan<FsDep>>()

    // AppServer.inProcess defaults to "worker" (opt-in "global") and command defaults to "global"
    const httpServerLayer = Layer.empty as unknown as Layer.Layer<HttpServer.HttpServer>
    const defaultInProcess = AppServer.inProcess("api-default", httpServerLayer)
    expect(defaultInProcess).type.toBe<
      Fixture.Fixture<AppServer.AppServer, AppServer.ServerStartupError, never, "worker", "live">
    >()
    const globalInProcess = AppServer.inProcess("api-global", httpServerLayer, { tier: "global" })
    expect(globalInProcess).type.toBe<
      Fixture.Fixture<AppServer.AppServer, AppServer.ServerStartupError, never, "global", "live">
    >()
    const maybeInProcess = AppServer.inProcess("api", httpServerLayer, {
      tier: cond ? "attempt" : undefined
    })
    expect(maybeInProcess).type.toBe<
      Fixture.Fixture<AppServer.AppServer, AppServer.ServerStartupError, never, "attempt" | "worker", "live">
    >()
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(maybeInProcess)

    const defaultCmd = AppServer.command("cmd-default", {
      command: "node",
      ready: { _tag: "Http", url: "http://127.0.0.1:3000" }
    })
    expect(defaultCmd).type.toBe<
      Fixture.Fixture<
        AppServer.AppServer,
        AppServer.ServerStartupError,
        ChildProcessSpawner.ChildProcessSpawner,
        "global",
        "live"
      >
    >()

    const logUrlProbe = AppServer.Ready.logUrl(/Local:\s+(https?:\/\/\S+)/)
    expect(logUrlProbe).type.toBe<Extract<AppServer.ReadinessProbe, { readonly _tag: "LogUrl" }>>()
    expect(logUrlProbe).type.toBeAssignableTo<AppServer.ReadinessProbe>()

    const logMatchProbe = AppServer.Ready.logMatch(/Server listening/, "http://127.0.0.1:3000")
    expect(logMatchProbe).type.toBe<Extract<AppServer.ReadinessProbe, { readonly _tag: "LogMatch" }>>()
    expect(logMatchProbe).type.toBeAssignableTo<AppServer.ReadinessProbe>()

    const httpProbe = AppServer.Ready.http("http://127.0.0.1:3000/health", {
      expectedStatus: (status) => status === 200,
      interval: "100 millis"
    })
    expect(httpProbe).type.toBe<Extract<AppServer.ReadinessProbe, { readonly _tag: "Http" }>>()
    expect(httpProbe).type.toBeAssignableTo<AppServer.ReadinessProbe>()

    const helperCmd = AppServer.command("cmd-ready-helper", {
      command: "node",
      ready: AppServer.Ready.logUrl(/Local:\s+(https?:\/\/\S+)/)
    })
    expect(helperCmd).type.toBe<
      Fixture.Fixture<
        AppServer.AppServer,
        AppServer.ServerStartupError,
        ChildProcessSpawner.ChildProcessSpawner,
        "global",
        "live"
      >
    >()

    const cmdOpts: AppServer.CommandServerOptions<never, "attempt"> = {
      command: "node",
      ready: AppServer.Ready.http("http://127.0.0.1:3000")
    }
    const maybeCmd = AppServer.command("cmd-api", cmdOpts)
    expect(maybeCmd).type.toBe<
      Fixture.Fixture<
        AppServer.AppServer,
        AppServer.ServerStartupError,
        ChildProcessSpawner.ChildProcessSpawner,
        "attempt" | "global",
        "live"
      >
    >()
    expect(Fixture.provide(dbAttemptFixture)).type.not.toBeCallableWith(maybeCmd)

    const extServer = AppServer.external("ext-api", "http://127.0.0.1:3000")
    expect(extServer).type.toBe<
      Fixture.Fixture<AppServer.AppServer, AppServer.ServerStartupError, never, "global", "live">
    >()

    // MergeClock preserves "any" on union pairs
    expect<Fixture.MergeClock<"any" | "virtual", "any" | "virtual">>().type.toBe<"any" | "virtual">()
    expect<Fixture.MergeClock<"any" | "live", "any" | "live">>().type.toBe<"any" | "live">()

    // PlayFixture.withAppServer accepts "any"-clock BrowserPool while still rejecting "virtual"
    const anyClockPool = Fixture.worker("any-pool", Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>)
    const virtualClockPool = Fixture.worker(
      "virt-pool",
      Layer.empty as unknown as Layer.Layer<BrowserPool.BrowserPool>,
      { clock: "virtual" }
    )
    const wiredAny = anyClockPool.pipe(PlayFixture.withAppServer(appServerGlobalFixture))
    expect(wiredAny).type.toBe<Fixture.Fixture<BrowserPool.BrowserPool, never, never, "worker", "live">>()
    expect(PlayFixture.withAppServer(appServerGlobalFixture)).type.not.toBeCallableWith(virtualClockPool)
    // Suite-tier AppServer cannot feed a worker-tier BrowserPool
    const suiteServer = AppServer.inProcess("suite-api", httpServerLayer, { tier: "suite" })
    expect(PlayFixture.withAppServer(suiteServer)).type.not.toBeCallableWith(anyClockPool)

    // Unbranded raw object literals cannot bypass Spec.override or Spec.matrix
    expect(Spec.override).type.not.toBeCallableWith({ targetId: dbWorkerFixture.id, replacement: cacheWorkerFixture })
    expect(Spec.override).type.not.toBeCallableWith(closedSpec, {
      targetId: dbWorkerFixture.id,
      replacement: cacheWorkerFixture
    })
    expect(Spec.matrix).type.not.toBeCallableWith({
      bad: { targetId: dbWorkerFixture.id, replacement: cacheWorkerFixture }
    })
  })

  it("supports Spec.provideShared, Spec.provideEach, Spec.beforeAll, Spec.beforeEach, and Spec.forEach", () => {
    const needsDbAndCache = Spec.test("uses db + cache", () =>
      Effect.gen(function*() {
        const db = yield* Db
        const cache = yield* Cache
        Assert.strictEquals(yield* db.query(), yield* cache.get())
      }))
    const needsDb = Spec.test("uses db", () =>
      Effect.gen(function*() {
        const db = yield* Db
        Assert.strictEquals(yield* db.query(), "ok")
      }))
    const liveSpec = Spec.test("live", () => Effect.void).pipe(Spec.provide(poolFixture))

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

    // Nested inside Spec.suite without clock option preserves exact clock instead of widening to ClockMode
    const nestedLifecycles = Spec.suite("outer", [
      Spec.suite("inner-shared", [needsDb]).pipe(Spec.provideShared(dbLayer)),
      Spec.suite("inner-each", [needsDb]).pipe(Spec.provideEach(dbLayer, { freshOnRetry: false })),
      Spec.suite("inner-beforeAll", [needsDb]).pipe(Spec.beforeAll(Effect.void, { label: "seed" })),
      Spec.suite("inner-beforeEach", [liveSpec]).pipe(Spec.beforeEach(Effect.void))
    ])
    expect(nestedLifecycles).type.toBe<Spec.Spec<Db, "live">>()

    // Conditional clock option produces "live" | "any" and still rejects virtual TestClock
    const virtualOnly = Spec.test("v", () => Effect.void).pipe(Spec.provide(Fixture.testClock()))
    const maybeLiveShared = needsDb.pipe(Spec.provideShared(dbLayer, { clock: cond ? "live" : undefined }))
    expect(maybeLiveShared).type.toBe<Spec.Spec<never, "live" | "any">>()
    expect(Spec.provideShared(dbLayer, { clock: cond ? "live" : undefined })).type.not.toBeCallableWith(virtualOnly)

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
    const simpleSpec = Spec.test("ok", () => Effect.void)
    const plan = Runner.plan({ specs: [simpleSpec], workers: 2, concurrency: 4 })

    const scriptEntry: Runner.WorkerEntry = {
      _tag: "Script",
      scriptPath: "test/runner.ts",
      execPath: "node",
      execArgv: [],
      args: ["--flag"]
    }
    const configEntry: Runner.WorkerEntry = {
      _tag: "Config",
      configPath: "kurogo.config.ts",
      binPath: "bin.ts",
      execPath: "node",
      execArgv: []
    }

    // RunOptions accepts both single strings and readonly arrays for filter/tag, plus bail/replay/workers/workerEntry
    const singleOpts: Runner.RunOptions = {
      filter: "ok",
      tag: "unit",
      seed: 42,
      replay: "42:0",
      forbidOnly: true,
      bail: true,
      artifactsDir: ".artifacts",
      concurrency: 4,
      workers: 2,
      workerEntry: scriptEntry
    }
    const multiOpts: Runner.RunOptions = {
      filter: ["ok", "math"],
      tag: ["unit", "smoke"],
      bail: false,
      workers: 4,
      workerEntry: configEntry
    }
    expect(singleOpts.filter).type.toBe<string | ReadonlyArray<string> | undefined>()
    expect(singleOpts.workers).type.toBe<number | undefined>()
    expect(singleOpts.workerEntry).type.toBe<Runner.WorkerEntry | undefined>()
    expect(multiOpts.tag).type.toBe<string | ReadonlyArray<string> | undefined>()

    // Runner.list returns Runner.ListReport (even for RunPlan<RPlatform> with platform requirements)
    const platformPlan = Runner.plan({
      specs: simpleSpec.pipe(Spec.override(Fixture.override(dbWorkerFixture, dbLayerNeedingFs)))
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
    const parsed = Runner.parseArgs([
      "--help",
      "--list",
      "-x",
      "-w",
      "4",
      "--replay",
      "42:0",
      "-f",
      "a",
      "-f",
      "b",
      "--file",
      "test/a.spec.ts"
    ])
    expect(parsed).type.toBe<Runner.CliOptions>()
    expect(parsed.help).type.toBe<boolean | undefined>()
    expect(parsed.list).type.toBe<boolean | undefined>()
    expect(parsed.bail).type.toBe<boolean | undefined>()
    expect(parsed.workers).type.toBe<number | undefined>()
    expect(parsed.replay).type.toBe<string | undefined>()
    expect(parsed.files).type.toBe<string | ReadonlyArray<string> | undefined>()

    const helpText = Runner.formatHelp()
    expect(helpText).type.toBe<string>()
  })

  it("checks Runner.defineConfig closed-world RPlatform verification against DefaultCliPlatformServices and custom layer", () => {
    const simpleSpec = Spec.test("ok", () => Effect.void)
    const closedPlan = Runner.plan({ specs: simpleSpec })

    // Closed plan (R = never) requires no layer
    const minimalCfg = Runner.defineConfig({
      plan: closedPlan,
      manifests: [{ out: "test/specs.gen.ts", include: ["test/**/*.spec.ts"] }],
      checkFiles: "test/**/*.spec.ts"
    })
    expect(minimalCfg).type.toBe<Runner.RunnerConfig<never, never, never>>()

    // Built-in browser + command AppServer fixtures are covered by DefaultCliPlatformServices (no layer required)
    const firefoxBrowserSpec = Spec.test("browser", () => Effect.void).pipe(
      Spec.provide(PlayFixture.open({ html: "<p>hi</p>" })),
      Spec.provide(PlayFixture.firefox()),
      Spec.provide(AppServer.command("app/Cmd", {
        command: "node",
        ready: { _tag: "Http", url: "http://127.0.0.1:3000" }
      }))
    )
    const defaultPlatformPlan = Runner.plan({ specs: firefoxBrowserSpec })
    const defaultPlatformCfg = Runner.defineConfig({ plan: defaultPlatformPlan })
    expect(defaultPlatformCfg).type.toBeAssignableTo<Runner.RunnerConfig<Runner.DefaultCliPlatformServices>>()

    // Unsatisfied custom service MUST require `layer` providing it
    const needsDbPlan = Runner.plan({
      specs: Spec.test("uses db", () => Effect.asVoid(Db))
    })
    const needsDbAndCachePlan = Runner.plan({
      specs: Spec.test("uses both", () =>
        Effect.gen(function*() {
          yield* Db
          yield* Cache
        }))
    })

    // Missing layer, Layer.empty, partial layer, and layer with unsatisfied In must all fail to compile
    expect(Runner.defineConfig).type.not.toBeCallableWith({ plan: needsDbPlan })
    expect(Runner.defineConfig).type.not.toBeCallableWith({ plan: needsDbPlan, layer: Layer.empty })
    expect(Runner.defineConfig).type.not.toBeCallableWith({ plan: needsDbPlan, layer: cacheOnlyLayer })
    expect(Runner.defineConfig).type.not.toBeCallableWith({ plan: needsDbPlan, layer: dbLayerNeedingFs })

    const dbLayer = Layer.empty as unknown as Layer.Layer<Db>
    const dbAndCacheLayer = Layer.empty as unknown as Layer.Layer<Db | Cache>
    expect(Runner.defineConfig).type.not.toBeCallableWith({ plan: needsDbAndCachePlan, layer: dbLayer })

    // Satisfying layer (exact or superset) compiles cleanly
    const dbCfg = Runner.defineConfig({ plan: needsDbPlan, layer: dbLayer })
    expect(dbCfg).type.toBe<Runner.RunnerConfig<Db, never, never>>()

    const supersetCfg = Runner.defineConfig({ plan: needsDbPlan, layer: dbAndCacheLayer })
    expect(supersetCfg).type.toBe<Runner.RunnerConfig<Db, never, never>>()

    // Reporter requiring unsatisfied FsDep is rejected; reporter requiring Db (satisfied by layer) is accepted
    const badReporter = Layer.empty as unknown as Layer.Layer<Reporter.TestReporter, never, FsDep>
    const dbReporter = Layer.empty as unknown as Layer.Layer<Reporter.TestReporter, never, Db>
    expect(Runner.defineConfig).type.not.toBeCallableWith({ plan: closedPlan, reporter: badReporter })
    expect(Runner.defineConfig).type.toBeCallableWith({ plan: needsDbPlan, layer: dbLayer, reporter: dbReporter })

    // HtmlReporter and Reporter.composite with HtmlReporter are satisfied by DefaultCliPlatformServices
    const htmlCfg = Runner.defineConfig({
      plan: closedPlan,
      reporter: HtmlReporter.layer({ outputPath: "kurogo-report.html" })
    })
    expect(htmlCfg).type.toBe<Runner.RunnerConfig<never, never, HtmlReporter.HtmlReportError>>()

    const compositeHtmlCfg = Runner.defineConfig({
      plan: closedPlan,
      reporter: Reporter.composite(Reporter.terminal, HtmlReporter.layer({ outputPath: "kurogo-report.html" }))
    })
    expect(compositeHtmlCfg).type.toBe<Runner.RunnerConfig<never, never, HtmlReporter.HtmlReportError>>()

    const ghCfg = Runner.defineConfig({
      plan: closedPlan,
      reporter: Reporter.composite(
        Reporter.terminal,
        GithubActionsReporter.layer(),
        HtmlReporter.layer({ outputPath: "kurogo-report.html" })
      )
    })
    expect(ghCfg).type.toBe<Runner.RunnerConfig<never, never, HtmlReporter.HtmlReportError>>()
  })

  it("checks PlayFixture.defaultViewport and viewport: null opt-out on pools, open, and page", () => {
    expect(PlayFixture.defaultViewport).type.toBe<Page.Viewport>()

    const nativeChromium = PlayFixture.chromium({ defaultContext: { viewport: null } })
    const nativeFirefox = PlayFixture.firefox({ defaultContext: { viewport: null } })
    const nativeTiny = PlayFixture.tinyBrowser({ defaultContext: { viewport: null } })
    const nativePlay = PlayFixture.open({ context: { viewport: null } })
    const nativePage = PlayFixture.page({ viewport: null })

    expect(nativeChromium).type.toBeAssignableTo<
      Fixture.Fixture<BrowserPool.BrowserPool, never, any, "worker", "live">
    >()
    expect(nativeFirefox).type.toBeAssignableTo<
      Fixture.Fixture<BrowserPool.BrowserPool, never, any, "worker", "live">
    >()
    expect(nativeTiny).type.toBeAssignableTo<
      Fixture.Fixture<BrowserPool.BrowserPool, never, any, "worker", "live">
    >()
    expect(nativePlay).type.toBe<PlayFixture.PlayPreset<never>>()
    expect(nativePage).type.toBeAssignableTo<
      Fixture.Fixture<Page.Page, any, BrowserPool.BrowserPool, "attempt", "live">
    >()
  })

  it("preserves Effect channels on Spec.annotate, Spec.withAnnotations, Spec.note, and Spec.attach", () => {
    expect(Spec.annotate("userId", 123)).type.toBe<Effect.Effect<void>>()
    expect(Spec.annotate({ userId: 123, role: "admin" })).type.toBe<Effect.Effect<void>>()
    expect(Spec.note("checkpoint")).type.toBe<Effect.Effect<void>>()
    expect(Spec.note("checkpoint", { count: 3 })).type.toBe<Effect.Effect<void>>()
    expect(Spec.attach("payload.json", { ok: true })).type.toBe<Effect.Effect<void>>()
    expect(Spec.attach("raw.bin", new Uint8Array(), { mediaType: "application/octet-stream" })).type.toBe<
      Effect.Effect<void>
    >()

    const typedEffect = null as unknown as Effect.Effect<number, "boom", Db>
    expect(typedEffect.pipe(Spec.withAnnotations("userId", 123))).type.toBe<Effect.Effect<number, "boom", Db>>()
    expect(typedEffect.pipe(Spec.withAnnotations({ userId: 123 }))).type.toBe<Effect.Effect<number, "boom", Db>>()
    expect(Spec.withAnnotations(typedEffect, "userId", 123)).type.toBe<Effect.Effect<number, "boom", Db>>()
    expect(Spec.withAnnotations(typedEffect, { userId: 123 })).type.toBe<Effect.Effect<number, "boom", Db>>()
  })
})
