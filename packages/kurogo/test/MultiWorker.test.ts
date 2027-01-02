import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream
} from "effect"
import * as NetAddress from "effect/net/NetAddress"
import { ChildProcess } from "effect/process"
import { Rpc, type RpcClient, type RpcClientError, RpcGroup } from "effect/rpc"
import * as Socket from "effect/socket/Socket"
import * as SocketServer from "effect/socket/SocketServer"
import * as Assert from "effect/testing/Assert"
import { AppServer, Fixture, HtmlReporter, Reporter, Runner, Spec } from "kurogo/testing"
import * as Engine from "kurogo/testing/internal/engine"
import * as Planner from "kurogo/testing/internal/planner"
import * as Protocol from "kurogo/testing/internal/protocol"
import * as WorkerRuntime from "kurogo/testing/internal/worker"
import { fileURLToPath } from "node:url"

const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const kurogoPkgDir = fileURLToPath(new URL("..", import.meta.url))

const makeQueueSocket = (
  inbound: Queue.Queue<Uint8Array | string>,
  outbound: Queue.Queue<Uint8Array | string>,
  closedRef: { closed: boolean }
): Socket.Socket => {
  const closeErr = (code: number) =>
    new Socket.SocketError({
      reason: new Socket.SocketCloseError({ code })
    })

  const reader: Socket.Socket["reader"] = Effect.gen(function*() {
    const scope = yield* Effect.scope
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        closedRef.closed = true
      }).pipe(Effect.andThen(Queue.shutdown(inbound)), Effect.andThen(Queue.shutdown(outbound)))
    )
    const pull: Socket.Reader["pull"] = Queue.take(inbound).pipe(
      Effect.map((chunk) => [chunk] as const),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.fail(closeErr(1000))
      )
    )
    const upgrade: Socket.Reader["upgrade"] = () =>
      Effect.fail(
        new Socket.SocketError({
          reason: new Socket.SocketUpgradeError({ cause: new Error("TLS upgrade unsupported on in-memory socket") })
        })
      )
    return { pull, upgrade }
  })

  const writer: Socket.Socket["writer"] = Effect.acquireRelease(
    Effect.succeed({
      write: (chunk: Uint8Array | string | Socket.CloseEvent) => {
        if (Socket.isCloseEvent(chunk)) {
          closedRef.closed = true
          return Queue.shutdown(outbound).pipe(Effect.asVoid)
        }
        if (closedRef.closed) {
          return Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketWriteError({ cause: new Error("Socket closed") })
            })
          )
        }
        return Queue.offer(outbound, chunk).pipe(
          Effect.flatMap((ok) =>
            ok
              ? Effect.void
              : Effect.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketWriteError({ cause: new Error("Socket queue closed") })
                })
              )
          )
        )
      },
      writeAll: (chunks: readonly [Uint8Array | string, ...ReadonlyArray<Uint8Array | string>]) =>
        Effect.forEach(
          chunks,
          (c) =>
            Queue.offer(outbound, c).pipe(
              Effect.flatMap((ok) =>
                ok
                  ? Effect.void
                  : Effect.fail(
                    new Socket.SocketError({
                      reason: new Socket.SocketWriteError({ cause: new Error("Socket queue closed") })
                    })
                  )
              )
            ),
          { discard: true }
        )
    }),
    () =>
      Effect.sync(() => {
        closedRef.closed = true
      }).pipe(Effect.andThen(Queue.shutdown(outbound)))
  )

  return Socket.make({ reader, writer })
}

const makeInMemoryTransport = (): Protocol.WorkerTransport => {
  let nextPort = 40_000
  const listeners = new Map<
    number,
    {
      readonly incoming: Queue.Queue<Socket.Socket>
      readonly closed: Deferred.Deferred<void>
    }
  >()

  return {
    listen: Effect.gen(function*() {
      const port = ++nextPort
      const incoming = yield* Queue.unbounded<Socket.Socket>()
      const closed = yield* Deferred.make<void>()
      listeners.set(port, { incoming, closed })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          listeners.delete(port)
        }).pipe(
          Effect.andThen(Deferred.succeed(closed, undefined)),
          Effect.andThen(Queue.shutdown(incoming))
        )
      )

      const server: SocketServer.SocketServer["Service"] = SocketServer.SocketServer.of({
        address: NetAddress.inetAddressFromIpString("127.0.0.1", port)._tag === "Success"
          ? (NetAddress.inetAddressFromIpString("127.0.0.1", port) as { readonly success: NetAddress.SocketAddress })
            .success
          : NetAddress.unixPathAddress(`in-memory://${port}`),
        run: <R, E, _>(handler: (socket: Socket.Socket) => Effect.Effect<_, E, R>) =>
          Effect.scoped(
            Effect.gen(function*() {
              const scope = yield* Effect.scope
              while (true) {
                const sock = yield* Queue.take(incoming)
                yield* Effect.forkIn(
                  handler(sock).pipe(
                    Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
                  ),
                  scope,
                  { startImmediately: true }
                )
              }
            })
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.never
            )
          ) as Effect.Effect<never, SocketServer.SocketServerError, R>
      })

      return { port, server } as const
    }),
    connect: Effect.fnUntraced(function*(port: number) {
      const entry = listeners.get(port)
      if (entry === undefined) {
        return yield* new Protocol.WorkerTransportError({
          message: `No in-memory coordinator listening on port ${port}`
        })
      }
      const c2s = yield* Queue.unbounded<Uint8Array | string>()
      const s2c = yield* Queue.unbounded<Uint8Array | string>()
      const clientClosed = { closed: false }
      const serverClosed = { closed: false }
      const clientSocket = makeQueueSocket(s2c, c2s, clientClosed)
      const serverSocket = makeQueueSocket(c2s, s2c, serverClosed)
      yield* Queue.offer(entry.incoming, serverSocket)
      return clientSocket
    })
  }
}

/**
 * Helper to execute a `RunPlan` across multiple in-process worker fibers over
 * `Protocol.makeInMemoryTransport()`, exercising 100% of the real NDJSON wire
 * protocol, work-stealing scheduler, global fixture hydration, multiplexed RPC,
 * cross-worker permits, matrix barriers, and strict LIFO shutdown deterministically.
 */
const runInMemoryMultiWorker = Effect.fnUntraced(function*<RPlatform>(
  runPlan: Runner.RunPlan<RPlatform>,
  options: Planner.RunOptionsInternal & {
    readonly workers: number
    readonly workerPlanOverride?: ((env: Protocol.WorkerEnvConfig) => Planner.RunPlanInternal) | undefined
    readonly customSpawner?: Planner.CustomWorkerSpawner | undefined
    readonly reporter?: Reporter.TestReporter["Service"] | undefined
  }
) {
  const platformContext = yield* Effect.context<RPlatform>()
  const planInternal = Planner.getPlanInternal(runPlan)
  const transport = makeInMemoryTransport()
  const events: Array<Reporter.RunnerEvent> = []

  const defaultSpawner: Planner.CustomWorkerSpawner = Effect.fnUntraced(function*(env, tr) {
    const targetPlan = options.workerPlanOverride !== undefined
      ? options.workerPlanOverride(env)
      : planInternal
    const exitDeferred = Deferred.makeUnsafe<number>()
    const fiber = yield* Effect.forkScoped(
      WorkerRuntime.runWorker<RPlatform>(targetPlan, { env }).pipe(
        Effect.provideService(Protocol.WorkerTransportRef, tr),
        Effect.provideContext(platformContext),
        Effect.ensuring(Deferred.succeed(exitDeferred, 0))
      ),
      { startImmediately: true }
    )
    return {
      exitCode: Deferred.await(exitDeferred),
      stderrTail: () => [],
      kill: Fiber.interrupt(fiber).pipe(Effect.asVoid)
    } satisfies Planner.SpawnedWorkerHandle
  })

  const report = yield* Engine.executePlan<RPlatform>(planInternal, options).pipe(
    Effect.provideService(Protocol.WorkerTransportRef, transport),
    Effect.provideService(Planner.WorkerSpawnerRef, options.customSpawner ?? defaultSpawner),
    Effect.provideService(
      Reporter.TestReporter,
      Reporter.TestReporter.of({
        onEvent: (ev) => {
          events.push(ev)
          return options.reporter !== undefined ? options.reporter.onEvent(ev) : Effect.void
        },
        ...(options.reporter?.onArtifact !== undefined ? { onArtifact: options.reporter.onArtifact } : {})
      })
    )
  )

  return { report, events } as const
})

const makeTempProject = Effect.fnUntraced(function*(prefix = "kurogo-mw-") {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix })
  const nm = pathSvc.join(dir, "node_modules")
  yield* fs.makeDirectory(nm, { recursive: true })
  yield* fs.symlink(kurogoPkgDir, pathSvc.join(nm, "kurogo"))
  yield* fs.symlink(pathSvc.join(repoRoot, "node_modules/effect"), pathSvc.join(nm, "effect"))
  yield* fs.symlink(pathSvc.join(repoRoot, "node_modules/@effect"), pathSvc.join(nm, "@effect"))
  yield* fs.writeFileString(
    pathSvc.join(dir, "package.json"),
    JSON.stringify({ name: "tmp-kurogo-mw", private: true, type: "module" }, null, 2) + "\n"
  )
  return dir
})

const runBin = Effect.fnUntraced(function*(
  cwd: string,
  args: ReadonlyArray<string>,
  envOverrides?: Readonly<Record<string, string | undefined>> | undefined
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CI: undefined,
    GITHUB_ACTIONS: undefined,
    GITHUB_STEP_SUMMARY: undefined,
    TERN_TSP: "0",
    ...envOverrides
  }
  const handle = yield* ChildProcess.make(process.execPath, [binPath, ...args], {
    cwd,
    env
  })
  return yield* Effect.all(
    {
      exitCode: handle.exitCode,
      stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
      stderr: Stream.mkString(Stream.decodeText(handle.stderr))
    },
    { concurrency: "unbounded" }
  )
})

describe("Multi-worker protocol & scheduler (in-memory deterministic)", () => {
  it.live("distributes tests across workers, injects WorkerInfo, and preserves deterministic report order", () =>
    Effect.gen(function*() {
      const seenWorkers = new Set<number>()
      const seenIndices = new Set<number>()

      const tests = Array.from({ length: 6 }, (_, i) =>
        Spec.test(`job-${i}`, () =>
          Effect.gen(function*() {
            const info = yield* Fixture.WorkerInfo
            seenIndices.add(info.index)
            Assert.strictEquals(info.count, 3)
            yield* Effect.sleep("25 millis")
            Assert.isTrue(info.index >= 0 && info.index < 3)
          })))

      const plan = Runner.plan({ specs: Spec.suite("pool", tests), concurrency: 1 })
      const { events, report } = yield* runInMemoryMultiWorker(plan, { workers: 3, concurrency: 1 })

      assert.strictEqual(report.passed, 6)
      assert.strictEqual(report.failed, 0)
      assert.deepStrictEqual(
        report.results.map((r) => r.name),
        ["job-0", "job-1", "job-2", "job-3", "job-4", "job-5"]
      )
      for (const r of report.results) {
        assert.isDefined(r.workerId)
        seenWorkers.add(r.workerId!)
      }
      assert.isAtLeast(seenWorkers.size, 2)
      assert.isAtLeast(seenIndices.size, 2)

      const runStarted = events.find((e) => e._tag === "RunStarted")
      assert.isDefined(runStarted)
      assert.strictEqual(runStarted._tag === "RunStarted" ? runStarted.workers : undefined, 3)
    }))

  it.live("runs Fixture.global setup once in coordinator, hydrates per worker with Schema.Date & WorkerInfo, and lazily hydrates coordinator for global-to-global dependencies", () =>
    Effect.gen(function*() {
      const log: Array<string> = []
      let setupCalls = 0
      let independentCoordHydrateCalls = 0

      class GlobalAuth extends Context.Service<GlobalAuth, {
        readonly token: string
        readonly issuedAt: Date
        readonly workerIndex: number
      }>()("mw/GlobalAuth") {}

      class GlobalDerived extends Context.Service<GlobalDerived, {
        readonly derived: string
      }>()("mw/GlobalDerived") {}

      class GlobalIndependent extends Context.Service<GlobalIndependent, {
        readonly label: string
      }>()("mw/GlobalIndependent") {}

      const authFixture = Fixture.global("mw/auth", {
        schema: Schema.Struct({ token: Schema.String, issuedAt: Schema.Date }),
        setup: Effect.acquireRelease(
          Effect.gen(function*() {
            setupCalls += 1
            const info = yield* Fixture.WorkerInfo
            log.push(`auth-setup:idx=${info.index}/cnt=${info.count}`)
            return { token: "secret-42", issuedAt: new Date("2026-01-15T12:00:00.000Z") }
          }),
          () => Effect.sync(() => void log.push("auth-setup-release"))
        ),
        layer: (data) =>
          Layer.effect(
            GlobalAuth,
            Effect.acquireRelease(
              Effect.gen(function*() {
                const info = yield* Fixture.WorkerInfo
                log.push(`auth-hydrate:idx=${info.index}/cnt=${info.count}`)
                return { token: data.token, issuedAt: data.issuedAt, workerIndex: info.index }
              }),
              () => Effect.sync(() => void log.push("auth-hydrate-release"))
            )
          )
      })

      const derivedFixture = Fixture.global("mw/derived", {
        schema: Schema.Struct({ derived: Schema.String }),
        setup: Effect.gen(function*() {
          const auth = yield* GlobalAuth
          log.push(`derived-setup:saw=${auth.token}:date=${auth.issuedAt instanceof Date}`)
          return { derived: `derived(${auth.token})` }
        }),
        layer: (data) => Layer.succeed(GlobalDerived, { derived: data.derived })
      }).pipe(Fixture.provide(authFixture))

      const independentFixture = Fixture.global("mw/independent", {
        schema: Schema.Struct({ label: Schema.String }),
        setup: Effect.succeed({ label: "indep" }),
        layer: (data) =>
          Layer.effect(
            GlobalIndependent,
            Effect.gen(function*() {
              const info = yield* Fixture.WorkerInfo
              if (info.count === 1) independentCoordHydrateCalls += 1
              return { label: `${data.label}:w${info.index}` }
            })
          )
      })

      const setupLifecycle = Fixture.globalSetup(
        "mw/global-setup",
        Effect.acquireRelease(
          Effect.sync(() => void log.push("globalSetup-acquire")),
          () => Effect.sync(() => void log.push("globalSetup-release"))
        )
      )

      const workerFixture = Fixture.worker(
        "mw/worker-tag",
        Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.sync(() => void log.push("worker-acquire")),
            () => Effect.sync(() => void log.push("worker-release"))
          )
        )
      )

      const suite = Spec.suite("globals", [
        Spec.test("t1", () =>
          Effect.gen(function*() {
            const auth = yield* GlobalAuth
            const derived = yield* GlobalDerived
            const indep = yield* GlobalIndependent
            yield* Effect.sleep("25 millis")
            Assert.strictEquals(auth.token, "secret-42")
            Assert.isTrue(auth.issuedAt instanceof Date)
            Assert.strictEquals(auth.issuedAt.toISOString(), "2026-01-15T12:00:00.000Z")
            Assert.strictEquals(derived.derived, "derived(secret-42)")
            Assert.isTrue(indep.label.startsWith("indep:w"))
          })),
        Spec.test("t2", () =>
          Effect.gen(function*() {
            const auth = yield* GlobalAuth
            const derived = yield* GlobalDerived
            const indep = yield* GlobalIndependent
            yield* Effect.sleep("25 millis")
            Assert.strictEquals(auth.token, "secret-42")
            Assert.strictEquals(derived.derived, "derived(secret-42)")
            Assert.isTrue(indep.label.startsWith("indep:w"))
          }))
      ]).pipe(
        Spec.provide(workerFixture),
        Spec.provide(independentFixture),
        Spec.provide(derivedFixture),
        Spec.provide(authFixture),
        Spec.provide(setupLifecycle)
      )

      const plan = Runner.plan({ specs: suite, concurrency: 1 })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 2, concurrency: 1 })

      assert.strictEqual(
        report.passed,
        2,
        JSON.stringify(report.results.map((r) => ({ name: r.name, status: r.status, failure: r.failure })))
      )
      assert.strictEqual(report.failed, 0)
      assert.strictEqual(report.teardownFailures.length, 0)
      assert.strictEqual(setupCalls, 1)
      // Independent global fixture is never needed by another global, so coordinator never hydrates it
      assert.strictEqual(independentCoordHydrateCalls, 0)
      assert.include(log, "auth-setup:idx=0/cnt=1")
      assert.include(log, "derived-setup:saw=secret-42:date=true")
      assert.include(log, "globalSetup-acquire")

      // Strict LIFO: every worker-side release completes BEFORE coordinator global setup releases
      const lastWorkerReleaseIdx = Math.max(
        log.lastIndexOf("worker-release"),
        log.lastIndexOf("auth-hydrate-release")
      )
      const firstCoordGlobalReleaseIdx = Math.min(
        log.indexOf("auth-setup-release"),
        log.indexOf("globalSetup-release")
      )
      assert.isTrue(lastWorkerReleaseIdx >= 0, `Missing worker release in ${JSON.stringify(log)}`)
      assert.isTrue(firstCoordGlobalReleaseIdx > lastWorkerReleaseIdx, `LIFO violated: ${JSON.stringify(log)}`)
    }))

  it.live("multiplexes Fixture.globalRpc across workers with shared Ref, typed errors, defect isolation, and streams", () =>
    Effect.gen(function*() {
      class CounterLimitError extends Schema.TaggedError<CounterLimitError>(
        "mw/CounterLimitError"
      )("CounterLimitError", {
        reason: Schema.String
      }) {}

      const CounterRpcs = RpcGroup.make(
        Rpc.make("next", { success: Schema.Int }),
        Rpc.make("failTyped", { error: CounterLimitError }),
        Rpc.make("defectOnce", { success: Schema.String }),
        Rpc.make("range", {
          payload: { count: Schema.Int },
          success: Schema.Int,
          stream: true
        })
      )

      class CounterClient extends Context.Service<
        CounterClient,
        RpcClient.FromGroup<typeof CounterRpcs, RpcClientError.RpcClientError>
      >()("mw/CounterClient") {}

      const counterHandlers = CounterRpcs.toLayer(
        Effect.gen(function*() {
          const ref = yield* Ref.make(0)
          return {
            next: () => Ref.updateAndGet(ref, (n) => n + 1),
            failTyped: () => Effect.fail(new CounterLimitError({ reason: "quota" })),
            defectOnce: () => Effect.die(new Error("handler-boom")),
            range: ({ count }) => Stream.fromIterable(Array.from({ length: count }, (_, i) => i + 1))
          }
        })
      )

      const counterFixture = Fixture.globalRpc("mw/counter-rpc", {
        rpcs: CounterRpcs,
        handlers: counterHandlers,
        service: CounterClient
      })

      const observedIds: Array<number> = []

      const suite = Spec.suite("rpc-cluster", [
        ...Array.from({ length: 6 }, (_, i) =>
          Spec.test(`inc-${i}`, () =>
            Effect.gen(function*() {
              const client = yield* CounterClient
              yield* Effect.sleep("15 millis")
              const id = yield* client.next().pipe(Effect.orDie)
              observedIds.push(id)
              Assert.isTrue(id >= 1 && id <= 6)
            }))),
        Spec.test("typed error & defect isolation & stream", () =>
          Effect.gen(function*() {
            const client = yield* CounterClient
            const typedErr = yield* Effect.flip(client.failTyped())
            Assert.strictEquals(typedErr._tag, "CounterLimitError")
            const defectExit = yield* Effect.exit(client.defectOnce())
            Assert.isTrue(Exit.isFailure(defectExit))
            // Coordinator RPC server remains healthy after handler defect
            const streamValues = yield* Stream.runCollect(client.range({ count: 4 })).pipe(Effect.orDie)
            Assert.equals(Array.from(streamValues), [1, 2, 3, 4])
          }))
      ]).pipe(Spec.provide(counterFixture))

      const plan = Runner.plan({ specs: suite, concurrency: 2 })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 3, concurrency: 2 })

      assert.strictEqual(
        report.passed,
        7,
        JSON.stringify(report.results.map((r) => ({ name: r.name, status: r.status, failure: r.failure })))
      )
      assert.strictEqual(report.failed, 0)
      assert.deepStrictEqual([...observedIds].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6])
    }))

  it.live("emits FixtureFailed once and marks first test FixtureBuildFailure and remaining tests BlockedByFixture across workers", () =>
    Effect.gen(function*() {
      let setupAttempts = 0
      class BrokenGlobal extends Context.Service<BrokenGlobal, string>()("mw/BrokenGlobal") {}
      const brokenFixture = Fixture.global("mw/broken", {
        schema: Schema.String,
        setup: Effect.suspend(() => {
          setupAttempts += 1
          return Effect.fail("db boot refused")
        }),
        layer: (s) => Layer.succeed(BrokenGlobal, s)
      })

      const suite = Spec.suite("broken-global", [
        Spec.test("a", () => Effect.asVoid(BrokenGlobal)),
        Spec.test("b", () => Effect.asVoid(BrokenGlobal)),
        Spec.test("c", () => Effect.asVoid(BrokenGlobal)),
        Spec.test("d", () => Effect.asVoid(BrokenGlobal))
      ]).pipe(Spec.provide(brokenFixture))

      const plan = Runner.plan({ specs: suite })
      const { events, report } = yield* runInMemoryMultiWorker(plan, { workers: 2 })

      assert.strictEqual(setupAttempts, 1)
      assert.strictEqual(report.blocked, 4)
      assert.strictEqual(report.passed, 0)
      const fixtureFailedEvents = events.filter((e) => e._tag === "FixtureFailed")
      assert.strictEqual(fixtureFailedEvents.length, 1)

      const buildFailures = report.results.filter((r) => r.failure?._tag === "FixtureBuildFailure")
      const blockedFailures = report.results.filter((r) => r.failure?._tag === "BlockedByFixture")
      assert.strictEqual(buildFailures.length, 1)
      assert.strictEqual(blockedFailures.length, 3)
    }))

  it.live("enforces cross-worker Exclusive capacity, Spec.concurrency(2), and Spec.sequential ordering", () =>
    Effect.gen(function*() {
      let activeExclusive = 0
      let maxActiveExclusive = 0
      class ExclusiveRes extends Context.Service<ExclusiveRes, string>()("mw/ExclusiveRes") {}
      const exclusiveGlobal = Fixture.global(
        "mw/exclusive-global",
        {
          schema: Schema.String,
          setup: Effect.succeed("locked"),
          layer: (s) => Layer.succeed(ExclusiveRes, s)
        },
        { capacity: { _tag: "Exclusive" } }
      )

      const exclusiveSuite = Spec.suite(
        "exclusive",
        Array.from({ length: 4 }, (_, i) =>
          Spec.test(`ex-${i}`, () =>
            Effect.gen(function*() {
              yield* ExclusiveRes
              activeExclusive += 1
              if (activeExclusive > maxActiveExclusive) maxActiveExclusive = activeExclusive
              yield* Effect.sleep("25 millis")
              activeExclusive -= 1
              Assert.isTrue(true)
            })))
      ).pipe(Spec.provide(exclusiveGlobal))

      let activeConc2 = 0
      let maxActiveConc2 = 0
      const conc2Suite = Spec.suite(
        "conc2",
        Array.from({ length: 5 }, (_, i) =>
          Spec.test(`c2-${i}`, () =>
            Effect.gen(function*() {
              activeConc2 += 1
              if (activeConc2 > maxActiveConc2) maxActiveConc2 = activeConc2
              yield* Effect.sleep("25 millis")
              activeConc2 -= 1
              Assert.isTrue(true)
            })))
      ).pipe(Spec.concurrency(2))

      const seqOrder: Array<number> = []
      const seqSuite = Spec.suite("seq", [
        Spec.test("s1", () =>
          Effect.sleep("20 millis").pipe(Effect.andThen(Effect.sync(() => {
            seqOrder.push(1)
            Assert.isTrue(true)
          })))),
        Spec.test("s2", () =>
          Effect.sleep("10 millis").pipe(Effect.andThen(Effect.sync(() => {
            seqOrder.push(2)
            Assert.isTrue(true)
          })))),
        Spec.test("s3", () =>
          Effect.sync(() => {
            seqOrder.push(3)
            Assert.isTrue(true)
          }))
      ]).pipe(Spec.sequential)

      const plan = Runner.plan({ specs: [exclusiveSuite, conc2Suite, seqSuite], concurrency: 4 })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 3, concurrency: 4 })

      assert.strictEqual(report.passed, 12)
      assert.strictEqual(report.failed, 0)
      assert.strictEqual(maxActiveExclusive, 1)
      assert.isAtMost(maxActiveConc2, 2)
      assert.deepStrictEqual(seqOrder, [1, 2, 3])
    }))

  it.live("keeps suite-tier fixtures atomic on one worker and closes them immediately when the suite finishes", () =>
    Effect.gen(function*() {
      const eventsLog: Array<string> = []
      let suiteBuildCount = 0

      class SuiteSeed extends Context.Service<SuiteSeed, string>()("mw/SuiteSeed") {}
      const fastSuite = Spec.suite("fast-shared", [
        Spec.test("f1", () => Effect.map(SuiteSeed, (s) => Assert.strictEquals(s, "seed"))),
        Spec.test("f2", () => Effect.map(SuiteSeed, (s) => Assert.strictEquals(s, "seed")))
      ]).pipe(
        Spec.provideShared(
          Layer.effect(
            SuiteSeed,
            Effect.acquireRelease(
              Effect.sync(() => {
                suiteBuildCount += 1
                eventsLog.push("fast-suite-acquire")
                return "seed"
              }),
              () => Effect.sync(() => void eventsLog.push("fast-suite-release"))
            )
          )
        )
      )

      const slowSibling = Spec.suite("slow-sibling", [
        Spec.test("slow", () =>
          Effect.gen(function*() {
            yield* Effect.sleep("120 millis")
            eventsLog.push("slow-done")
            Assert.isTrue(true)
          }))
      ])

      const plan = Runner.plan({ specs: [fastSuite, slowSibling] })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 2 })

      assert.strictEqual(report.passed, 3)
      assert.strictEqual(suiteBuildCount, 1)
      // Fast suite closed its suite fixture immediately BEFORE the slow sibling finished on the other worker
      assert.isBelow(eventsLog.indexOf("fast-suite-release"), eventsLog.indexOf("slow-done"))
    }))

  it.live("enforces sequential Spec.matrix barriers across workers while preserving outer global fixtures", () =>
    Effect.gen(function*() {
      const timeline: Array<string> = []
      class OuterGlobal extends Context.Service<OuterGlobal, string>()("mw/OuterGlobal") {}
      class BranchGlobal extends Context.Service<BranchGlobal, string>()("mw/BranchGlobal") {}

      const outerGlobal = Fixture.global("mw/outer-global", {
        schema: Schema.String,
        setup: Effect.acquireRelease(
          Effect.sync(() => {
            timeline.push("outer-setup")
            return "outer"
          }),
          () => Effect.sync(() => void timeline.push("outer-release"))
        ),
        layer: (s) => Layer.succeed(OuterGlobal, s)
      })

      const makeBranch = (name: string) =>
        Fixture.global(`mw/branch-${name}`, {
          schema: Schema.String,
          setup: Effect.acquireRelease(
            Effect.sync(() => {
              timeline.push(`${name}-global-setup`)
              return name
            }),
            () => Effect.sync(() => void timeline.push(`${name}-global-release`))
          ),
          layer: (s) =>
            Layer.effect(
              BranchGlobal,
              Effect.acquireRelease(
                Effect.sync(() => {
                  timeline.push(`${name}-worker-hydrate`)
                  return s
                }),
                () => Effect.sync(() => void timeline.push(`${name}-worker-release`))
              )
            )
        })

      const spec = Spec.suite("matrix-body", [
        Spec.test("m1", () =>
          Effect.gen(function*() {
            const o = yield* OuterGlobal
            const b = yield* BranchGlobal
            yield* Effect.sleep("20 millis")
            Assert.strictEquals(o, "outer")
            Assert.isTrue(b === "alpha" || b === "beta")
          })),
        Spec.test("m2", () =>
          Effect.gen(function*() {
            const o = yield* OuterGlobal
            const b = yield* BranchGlobal
            yield* Effect.sleep("20 millis")
            Assert.strictEquals(o, "outer")
            Assert.isTrue(b === "alpha" || b === "beta")
          }))
      ]).pipe(
        Spec.matrix({ alpha: makeBranch("alpha"), beta: makeBranch("beta") }, { tagPrefix: "env" }),
        Spec.provide(outerGlobal)
      )

      const plan = Runner.plan({ specs: spec, concurrency: 1 })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 2, concurrency: 1 })

      assert.strictEqual(report.passed, 4)
      assert.strictEqual(report.failed, 0)
      assert.strictEqual(timeline.filter((e) => e === "outer-setup").length, 1)

      const alphaWorkerRelease = timeline.lastIndexOf("alpha-worker-release")
      const alphaGlobalRelease = timeline.indexOf("alpha-global-release")
      const betaGlobalSetup = timeline.indexOf("beta-global-setup")
      const betaGlobalRelease = timeline.indexOf("beta-global-release")
      const outerRelease = timeline.indexOf("outer-release")

      assert.isBelow(alphaWorkerRelease, alphaGlobalRelease)
      assert.isBelow(alphaGlobalRelease, betaGlobalSetup)
      assert.isBelow(betaGlobalRelease, outerRelease)
    }))

  it.live("propagates global --bail across workers and stops scheduling remaining units", () =>
    Effect.gen(function*() {
      let executed = 0
      const tests = [
        Spec.test("fails-fast", () =>
          Effect.sync(() => {
            executed += 1
            Assert.fail("boom")
          })),
        ...Array.from({ length: 7 }, (_, i) =>
          Spec.test(`after-${i}`, () =>
            Effect.gen(function*() {
              yield* Effect.sleep("40 millis")
              executed += 1
              Assert.isTrue(true)
            })))
      ]

      const plan = Runner.plan({ specs: Spec.suite("bail-suite", tests), concurrency: 1 })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 2, concurrency: 1, bail: true })

      assert.isAtLeast(report.failed, 1)
      assert.isBelow(executed, 8)
      assert.isBelow(report.total, 8)
    }))

  it.live("handles early interruption cleanly with strict LIFO shutdown (workers before coordinator global)", () =>
    Effect.gen(function*() {
      const log: Array<string> = []
      const firstStarted = Deferred.makeUnsafe<void>()

      const globalTeardown = Fixture.globalSetup(
        "mw/cancel-global",
        Effect.acquireRelease(
          Effect.sync(() => void log.push("global-acquire")),
          () => Effect.sync(() => void log.push("global-release"))
        )
      )
      const workerTeardown = Fixture.worker(
        "mw/cancel-worker",
        Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.sync(() => void log.push("worker-acquire")),
            () => Effect.sync(() => void log.push("worker-release"))
          )
        )
      )

      const spec = Spec.suite("cancel", [
        Spec.test("t1", () =>
          Effect.gen(function*() {
            yield* Deferred.succeed(firstStarted, undefined)
            yield* Effect.sleep("5 seconds")
            Assert.isTrue(true)
          })),
        Spec.test("t2", () => Effect.sleep("5 seconds").pipe(Effect.asVoid))
      ]).pipe(Spec.provide(workerTeardown), Spec.provide(globalTeardown))

      const plan = Runner.plan({ specs: spec })
      const runFiber = yield* Effect.forkChild(runInMemoryMultiWorker(plan, { workers: 2 }))
      yield* Deferred.await(firstStarted)
      yield* Effect.sleep("20 millis")
      yield* Fiber.interrupt(runFiber)

      assert.include(log, "worker-release")
      assert.include(log, "global-release")
      assert.isBelow(log.lastIndexOf("worker-release"), log.indexOf("global-release"))
    }))

  it.live("detects plan fingerprint mismatch, missing programmatic workerEntry, invalid workers, and parses -w/--workers", () =>
    Effect.gen(function*() {
      // 1. Plan fingerprint mismatch during handshake -> PreRunViolation
      const coordPlan = Runner.plan({
        specs: Spec.suite("fp", [
          Spec.testSync("a", () => Assert.isTrue(true)),
          Spec.testSync("b", () => Assert.isTrue(true))
        ])
      })
      const driftedWorkerPlan = Planner.getPlanInternal(
        Runner.plan({
          specs: Spec.suite("fp", [
            Spec.testSync("a", () => Assert.isTrue(true)),
            Spec.testSync("different-name", () => Assert.isTrue(true))
          ])
        })
      )
      const fpRes = yield* runInMemoryMultiWorker(coordPlan, {
        workers: 2,
        workerPlanOverride: () => driftedWorkerPlan
      })
      assert.isAtLeast(fpRes.report.preRunFailures.length, 1)
      assert.strictEqual(fpRes.report.preRunFailures[0]?._tag, "PreRunViolation")
      assert.include(fpRes.report.preRunFailures[0]?.message ?? "", "Non-deterministic test plan")

      // 2. Programmatic Runner.run with workers > 1 and no workerEntry -> PreRunViolation
      const missingEntry = yield* Runner.run(coordPlan, { workers: 2 }).pipe(
        Effect.provide(Reporter.silent)
      )
      assert.strictEqual(missingEntry.preRunFailures.length, 1)
      assert.strictEqual(missingEntry.preRunFailures[0]?._tag, "PreRunViolation")
      assert.include(missingEntry.preRunFailures[0]?.message ?? "", "workerEntry")

      // 3. Invalid workers: 0 -> PreRunViolation
      const badWorkers = yield* Runner.run(coordPlan, { workers: 0 }).pipe(
        Effect.provide(Reporter.silent)
      )
      assert.strictEqual(badWorkers.preRunFailures.length, 1)
      assert.strictEqual(badWorkers.preRunFailures[0]?._tag, "PreRunViolation")
      assert.include(badWorkers.preRunFailures[0]?.message ?? "", "Invalid workers count")

      // 4. Runner.parseArgs parses -w / --workers and flags invalid values
      const parsedOk = Runner.parseArgs(["-w", "4", "--concurrency=2"])
      assert.strictEqual(parsedOk.workers, 4)
      assert.strictEqual(parsedOk.concurrency, 2)
      assert.deepStrictEqual(parsedOk.errors, [])

      const parsedBad = Runner.parseArgs(["--workers", "0", "-w", "abc"])
      assert.strictEqual(parsedBad.errors.length, 2)
      assert.include(Runner.formatHelp(), "--workers")
    }))

  it.live("recovers from mid-test worker crash, releases held Exclusive permits, and finishes remaining tests on healthy/respawned workers", () =>
    Effect.gen(function*() {
      const crashTrigger = Deferred.makeUnsafe<void>()
      let crashedOnce = false

      class ExLock extends Context.Service<ExLock, string>()("mw/CrashExLock") {}
      const exLock = Fixture.global(
        "mw/crash-ex-lock",
        {
          schema: Schema.String,
          setup: Effect.succeed("ok"),
          layer: (s) => Layer.succeed(ExLock, s)
        },
        { capacity: { _tag: "Exclusive" } }
      )

      const spec = Spec.suite("crash-recovery", [
        Spec.test("crashes-worker", () =>
          Effect.gen(function*() {
            yield* ExLock
            if (!crashedOnce) {
              crashedOnce = true
              yield* Deferred.succeed(crashTrigger, undefined)
              // Block forever until our simulated crash kills this worker fiber while holding ExLock
              return yield* Effect.never
            }
            Assert.isTrue(true)
          })),
        Spec.test("survives-1", () =>
          Effect.gen(function*() {
            const v = yield* ExLock
            yield* Effect.sleep("20 millis")
            Assert.strictEquals(v, "ok")
          })),
        Spec.test("survives-2", () =>
          Effect.gen(function*() {
            const v = yield* ExLock
            yield* Effect.sleep("20 millis")
            Assert.strictEquals(v, "ok")
          }))
      ]).pipe(Spec.provide(exLock))

      const plan = Runner.plan({ specs: spec, concurrency: 1 })
      const planInternal = Planner.getPlanInternal(plan)

      const customSpawner: Planner.CustomWorkerSpawner = Effect.fnUntraced(function*(env, transport) {
        const exitDeferred = Deferred.makeUnsafe<number>()
        const tail: Array<string> = []
        const fiber = yield* Effect.forkScoped(
          WorkerRuntime.runWorker(planInternal, { env }).pipe(
            Effect.provideService(Protocol.WorkerTransportRef, transport),
            Effect.ensuring(Deferred.succeed(exitDeferred, 0))
          ),
          { startImmediately: true }
        )

        if (env.workerId === 1) {
          yield* Effect.forkScoped(
            Effect.gen(function*() {
              yield* Deferred.await(crashTrigger)
              tail.push("simulated fatal worker crash")
              yield* Fiber.interrupt(fiber)
              yield* Deferred.succeed(exitDeferred, 99)
            }),
            { startImmediately: true }
          )
        }

        return {
          exitCode: Deferred.await(exitDeferred),
          stderrTail: () => [...tail],
          kill: Fiber.interrupt(fiber).pipe(Effect.asVoid)
        } satisfies Planner.SpawnedWorkerHandle
      })

      const { report } = yield* runInMemoryMultiWorker(plan, {
        workers: 2,
        concurrency: 1,
        customSpawner
      })

      const crashed = report.results.find((r) => r.name === "crashes-worker")
      const s1 = report.results.find((r) => r.name === "survives-1")
      const s2 = report.results.find((r) => r.name === "survives-2")
      assert.strictEqual(crashed?.status, "failed")
      assert.strictEqual(crashed?.failure?._tag, "DefectFailure")
      assert.include(crashed?.failure?.message ?? "", "exited unexpectedly")
      assert.include(crashed?.failure?.message ?? "", "simulated fatal worker crash")
      assert.strictEqual(s1?.status, "passed")
      assert.strictEqual(s2?.status, "passed")
    }))

  it.live("hydrates ambient global-to-global and global-RPC-to-global dependencies lazily in coordinator", () =>
    Effect.gen(function*() {
      const RpcSeed = RpcGroup.make(Rpc.make("getPrefix", { success: Schema.String }))
      class RpcSeedSvc extends Context.Service<
        RpcSeedSvc,
        RpcClient.FromGroup<typeof RpcSeed, RpcClientError.RpcClientError>
      >()("mw/RpcSeedSvc") {}

      const rpcSeedFixture = Fixture.globalRpc("mw/rpc-seed", {
        rpcs: RpcSeed,
        handlers: RpcSeed.toLayer({ getPrefix: () => Effect.succeed("rpc-prefix") }),
        service: RpcSeedSvc
      })

      class AmbientOut extends Context.Service<AmbientOut, string>()("mw/AmbientOut") {}
      const ambientDerived = Fixture.global("mw/ambient-derived", {
        schema: Schema.String,
        setup: Effect.gen(function*() {
          const seed = yield* RpcSeedSvc
          const prefix = yield* seed.getPrefix().pipe(Effect.orDie)
          return `${prefix}:derived`
        }),
        layer: (s) => Layer.succeed(AmbientOut, s)
      })

      const spec = Spec.suite("ambient-global-chain", [
        Spec.test("t1", () => Effect.map(AmbientOut, (v) => Assert.strictEquals(v, "rpc-prefix:derived"))),
        Spec.test("t2", () => Effect.map(AmbientOut, (v) => Assert.strictEquals(v, "rpc-prefix:derived")))
      ]).pipe(
        Spec.provide(ambientDerived),
        Spec.provide(rpcSeedFixture)
      )

      const plan = Runner.plan({ specs: spec })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 2 })
      assert.strictEqual(
        report.passed,
        2,
        JSON.stringify(report.results.map((r) => ({ name: r.name, failure: r.failure })))
      )
    }))

  it.live("does not spawn workers when all tests are skipped and handles bounded respawn exhaustion without hanging", () =>
    Effect.gen(function*() {
      // 1. All skipped -> zero workers spawned
      let spawnedForSkipped = 0
      const skippedPlan = Runner.plan({
        specs: Spec.suite("all-skip", [
          Spec.testSync("s1", () => Assert.isTrue(true), { skip: "not needed" }),
          Spec.testSync("s2", () => Assert.isTrue(true), { skip: "not needed" })
        ])
      })
      const skipRes = yield* runInMemoryMultiWorker(skippedPlan, {
        workers: 3,
        customSpawner: () =>
          Effect.sync(() => {
            spawnedForSkipped += 1
            return {
              exitCode: Effect.succeed(0),
              stderrTail: () => [],
              kill: Effect.void
            }
          })
      })
      assert.strictEqual(spawnedForSkipped, 0)
      assert.strictEqual(skipRes.report.skipped, 2)
      assert.strictEqual(skipRes.report.passed, 0)

      // 2. Repeated worker crashes exhaust maxRespawns and fail remaining tests cleanly without hanging
      const executionStarted = Deferred.makeUnsafe<void>()
      const hangAfterStart = () => Deferred.succeed(executionStarted, undefined).pipe(Effect.andThen(Effect.never))
      const crashPlan = Runner.plan({
        specs: Spec.suite("always-crashes", [
          Spec.test("c1", hangAfterStart),
          Spec.test("c2", hangAfterStart),
          Spec.test("c3", hangAfterStart)
        ]),
        concurrency: 1
      })
      const crashPlanInternal = Planner.getPlanInternal(crashPlan)
      const crashAllSpawner: Planner.CustomWorkerSpawner = Effect.fnUntraced(function*(env, transport) {
        const exitDeferred = Deferred.makeUnsafe<number>()
        const fiber = yield* Effect.forkScoped(
          WorkerRuntime.runWorker(crashPlanInternal, { env }).pipe(
            Effect.provideService(Protocol.WorkerTransportRef, transport),
            Effect.ensuring(Deferred.succeed(exitDeferred, 0))
          ),
          { startImmediately: true }
        )
        // Kill every worker shortly after initial workers complete handshake and start running
        yield* Effect.forkScoped(
          Deferred.await(executionStarted).pipe(
            Effect.andThen(Effect.sleep("40 millis")),
            Effect.andThen(Deferred.succeed(exitDeferred, 137)),
            Effect.andThen(Fiber.interrupt(fiber))
          ),
          { startImmediately: true }
        )
        return {
          exitCode: Deferred.await(exitDeferred),
          stderrTail: () => ["oom killed"],
          kill: Fiber.interrupt(fiber).pipe(Effect.asVoid)
        } satisfies Planner.SpawnedWorkerHandle
      })

      const exhausted = yield* runInMemoryMultiWorker(crashPlan, {
        workers: 2,
        concurrency: 1,
        customSpawner: crashAllSpawner
      })
      assert.strictEqual(exhausted.report.failed, 3)
      assert.strictEqual(exhausted.report.passed, 0)
      for (const r of exhausted.report.results) {
        assert.strictEqual(r.failure?._tag, "DefectFailure")
      }
    }))

  it.live("survives Worker 1 crashing mid-Fixture.global build so Worker 2 completes without deadlock (C2)", () =>
    Effect.gen(function*() {
      const setupStarted = Deferred.makeUnsafe<void>()
      let setupCalls = 0
      class SlowGlobal extends Context.Service<SlowGlobal, string>()("mw/SlowGlobal") {}
      const slowGlobal = Fixture.global("mw/slow-global", {
        schema: Schema.String,
        setup: Effect.gen(function*() {
          setupCalls += 1
          yield* Deferred.succeed(setupStarted, undefined)
          yield* Effect.sleep("120 millis")
          return "ready-value"
        }),
        layer: (s) => Layer.succeed(SlowGlobal, s)
      })

      const spec = Spec.suite("c2", [
        Spec.test("t1", () => Effect.map(SlowGlobal, (v) => Assert.strictEquals(v, "ready-value"))),
        Spec.test("t2", () => Effect.map(SlowGlobal, (v) => Assert.strictEquals(v, "ready-value")))
      ]).pipe(Spec.provide(slowGlobal))

      const plan = Runner.plan({ specs: spec, concurrency: 1 })
      const planInternal = Planner.getPlanInternal(plan)
      const spawner: Planner.CustomWorkerSpawner = Effect.fnUntraced(function*(env, transport) {
        const exitDeferred = Deferred.makeUnsafe<number>()
        const fiber = yield* Effect.forkScoped(
          WorkerRuntime.runWorker(planInternal, { env }).pipe(
            Effect.provideService(Protocol.WorkerTransportRef, transport),
            Effect.ensuring(Deferred.succeed(exitDeferred, 0))
          ),
          { startImmediately: true }
        )
        if (env.workerId === 1) {
          yield* Effect.forkScoped(
            Effect.gen(function*() {
              yield* Deferred.await(setupStarted)
              yield* Effect.sleep("25 millis")
              yield* Fiber.interrupt(fiber)
              yield* Deferred.succeed(exitDeferred, 99)
            }),
            { startImmediately: true }
          )
        }
        return {
          exitCode: Deferred.await(exitDeferred),
          stderrTail: () => env.workerId === 1 ? ["w1 crashed during global build"] : [],
          kill: Fiber.interrupt(fiber).pipe(Effect.asVoid)
        } satisfies Planner.SpawnedWorkerHandle
      })

      const { report } = yield* runInMemoryMultiWorker(plan, {
        workers: 2,
        concurrency: 1,
        customSpawner: spawner
      })
      assert.strictEqual(setupCalls, 1)
      assert.strictEqual(report.passed, 1)
      assert.strictEqual(report.failed, 1)
    }))

  it.live("runs parallel specs alongside Spec.matrix concurrently without clamping workers to 1 (H1)", () =>
    Effect.gen(function*() {
      const parallelWorkers = new Set<number>()
      const parallelSpec = Spec.suite(
        "parallel-sibling",
        Array.from({ length: 4 }, (_, i) =>
          Spec.test(`p-${i}`, () =>
            Effect.gen(function*() {
              const info = yield* Fixture.WorkerInfo
              parallelWorkers.add(info.index)
              yield* Effect.sleep("40 millis")
              Assert.isTrue(info.count >= 2)
            })))
      )

      class MatVal extends Context.Service<MatVal, string>()("mw/H1MatVal") {}
      const matrixSpec = Spec.test("m-test", () =>
        Effect.gen(function*() {
          const v = yield* MatVal
          yield* Effect.sleep("30 millis")
          Assert.isTrue(v === "a" || v === "b")
        })).pipe(
          Spec.matrix({
            a: Fixture.worker("mw/h1-a", Layer.succeed(MatVal, "a")),
            b: Fixture.worker("mw/h1-b", Layer.succeed(MatVal, "b"))
          })
        )

      const plan = Runner.plan({ specs: [parallelSpec, matrixSpec], concurrency: 1 })
      const { events, report } = yield* runInMemoryMultiWorker(plan, { workers: 3, concurrency: 1 })

      assert.strictEqual(report.passed, 6)
      assert.strictEqual(report.failed, 0)
      const started = events.find((e) => e._tag === "RunStarted")
      assert.strictEqual(started?._tag === "RunStarted" ? started.workers : undefined, 3)
      assert.isAtLeast(parallelWorkers.size, 2)
    }))

  it.live("preserves single build and strict LIFO when Spec.provideShared encloses sequential or parallel Spec.matrix (H2)", () =>
    Effect.gen(function*() {
      // 1. Sequential matrix inside Spec.provideShared
      const seqLog: Array<string> = []
      let seqSuiteBuilds = 0
      class OuterS extends Context.Service<OuterS, string>()("mw/H2OuterSeq") {}
      class BranchS extends Context.Service<BranchS, string>()("mw/H2BranchSeq") {}

      const makeBranch = (name: string) =>
        Fixture.global(`mw/h2-seq-${name}`, {
          schema: Schema.String,
          setup: Effect.acquireRelease(
            Effect.sync(() => {
              seqLog.push(`${name}-setup`)
              return name
            }),
            () => Effect.sync(() => void seqLog.push(`${name}-release`))
          ),
          layer: (s) => Layer.succeed(BranchS, s)
        })

      const seqMatrixInSuite = Spec.suite("wrapped-seq", [
        Spec.test("t1", () =>
          Effect.gen(function*() {
            const o = yield* OuterS
            const b = yield* BranchS
            Assert.strictEquals(o, "outer")
            Assert.isTrue(b === "a" || b === "b")
          }))
      ]).pipe(
        Spec.matrix({ a: makeBranch("a"), b: makeBranch("b") }),
        Spec.provideShared(
          Layer.effect(
            OuterS,
            Effect.acquireRelease(
              Effect.sync(() => {
                seqSuiteBuilds += 1
                seqLog.push("outer-suite-acquire")
                return "outer"
              }),
              () => Effect.sync(() => void seqLog.push("outer-suite-release"))
            )
          )
        )
      )

      const seqSibling = Spec.testSync("sibling", () => Assert.isTrue(true))
      const seqRes = yield* runInMemoryMultiWorker(Runner.plan({ specs: [seqMatrixInSuite, seqSibling] }), {
        workers: 2
      })
      assert.strictEqual(seqRes.report.passed, 3)
      assert.strictEqual(seqSuiteBuilds, 1, `Expected 1 suite build, log=${JSON.stringify(seqLog)}`)
      assert.isBelow(seqLog.indexOf("a-release"), seqLog.indexOf("b-setup"))
      assert.isBelow(seqLog.indexOf("b-release"), seqLog.indexOf("outer-suite-release"))

      // 2. Parallel matrix inside Spec.provideShared
      const parLog: Array<string> = []
      let parSuiteBuilds = 0
      class OuterP extends Context.Service<OuterP, string>()("mw/H2OuterPar") {}
      class BranchP extends Context.Service<BranchP, string>()("mw/H2BranchPar") {}

      const makeParBranch = (name: string) =>
        Fixture.global(`mw/h2-par-${name}`, {
          schema: Schema.String,
          setup: Effect.acquireRelease(
            Effect.sync(() => {
              parLog.push(`${name}-setup`)
              return name
            }),
            () => Effect.sleep("25 millis").pipe(Effect.andThen(Effect.sync(() => void parLog.push(`${name}-release`))))
          ),
          layer: (s) => Layer.succeed(BranchP, s)
        })

      const parMatrixInSuite = Spec.suite("wrapped-par", [
        Spec.test("p1", () =>
          Effect.gen(function*() {
            const o = yield* OuterP
            const b = yield* BranchP
            Assert.strictEquals(o, "outer-p")
            Assert.isTrue(b === "x" || b === "y")
          }))
      ]).pipe(
        Spec.matrix({ x: makeParBranch("x"), y: makeParBranch("y") }, { concurrency: "parallel" }),
        Spec.provideShared(
          Layer.effect(
            OuterP,
            Effect.acquireRelease(
              Effect.sync(() => {
                parSuiteBuilds += 1
                parLog.push("outer-p-acquire")
                return "outer-p"
              }),
              () => Effect.sync(() => void parLog.push("outer-p-release"))
            )
          )
        )
      )

      const parSibling = Spec.testSync("par-sibling", () => Assert.isTrue(true))
      const parRes = yield* runInMemoryMultiWorker(Runner.plan({ specs: [parMatrixInSuite, parSibling] }), {
        workers: 2
      })
      assert.strictEqual(parRes.report.passed, 3)
      assert.strictEqual(parSuiteBuilds, 1)
      assert.isBelow(parLog.indexOf("x-release"), parLog.indexOf("outer-p-release"))
      assert.isBelow(parLog.indexOf("y-release"), parLog.indexOf("outer-p-release"))
    }))

  it.live("tears down nested Spec.matrix strictly innermost-before-outermost even when inner teardown is slower (H3)", () =>
    Effect.gen(function*() {
      const timeline: Array<string> = []
      class OuterM extends Context.Service<OuterM, string>()("mw/H3OuterM") {}
      class InnerM extends Context.Service<InnerM, string>()("mw/H3InnerM") {}

      const outerMat = Fixture.global("mw/h3-outer", {
        schema: Schema.String,
        setup: Effect.acquireRelease(
          Effect.sync(() => {
            timeline.push("outer-setup")
            return "o"
          }),
          () => Effect.sync(() => void timeline.push("outer-release"))
        ),
        layer: (s) => Layer.succeed(OuterM, s)
      })
      const innerMat = Fixture.global("mw/h3-inner", {
        schema: Schema.String,
        setup: Effect.acquireRelease(
          Effect.sync(() => {
            timeline.push("inner-setup")
            return "i"
          }),
          () =>
            Effect.sleep("50 millis").pipe(
              Effect.andThen(Effect.sync(() => void timeline.push("inner-release")))
            )
        ),
        layer: (s) => Layer.succeed(InnerM, s)
      })

      const spec = Spec.suite("nested-body", [
        Spec.test("nested-1", () =>
          Effect.gen(function*() {
            Assert.strictEquals(yield* OuterM, "o")
            Assert.strictEquals(yield* InnerM, "i")
          })),
        Spec.test("nested-2", () =>
          Effect.gen(function*() {
            Assert.strictEquals(yield* OuterM, "o")
            Assert.strictEquals(yield* InnerM, "i")
          }))
      ]).pipe(
        Spec.matrix({ i1: innerMat }, { tagPrefix: "inner" }),
        Spec.matrix({ o1: outerMat }, { tagPrefix: "outer" })
      )

      const { report } = yield* runInMemoryMultiWorker(Runner.plan({ specs: spec }), { workers: 2 })
      assert.strictEqual(report.passed, 2)
      assert.isBelow(
        timeline.indexOf("inner-release"),
        timeline.indexOf("outer-release"),
        `Expected inner-release before outer-release, got: ${JSON.stringify(timeline)}`
      )
    }))

  it.live("fast-paths single-unit runs in-process without spawning workers while preserving workerEntry validation and upstream BlockedByFixture.fixtureId", () =>
    Effect.gen(function*() {
      // 1. Filtered single-test run with workers: 4 fast-paths in-process (0 workers spawned)
      let spawned = 0
      const plan = Runner.plan({
        workers: 4,
        specs: Spec.suite("fast-path", [
          Spec.testSync("only-one", () => Assert.isTrue(true)),
          Spec.testSync("other-1", () => Assert.isTrue(true)),
          Spec.testSync("other-2", () => Assert.isTrue(true))
        ])
      })
      const fastRes = yield* runInMemoryMultiWorker(plan, {
        workers: 4,
        filter: "only-one",
        customSpawner: () =>
          Effect.sync(() => {
            spawned += 1
            return { exitCode: Effect.succeed(0), stderrTail: () => [], kill: Effect.void }
          })
      })
      assert.strictEqual(spawned, 0)
      assert.strictEqual(fastRes.report.passed, 1)
      assert.strictEqual(fastRes.report.failed, 0)

      // 2. Missing programmatic workerEntry still fails fast even on a 1-test plan
      const singlePlan = Runner.plan({
        specs: Spec.testSync("solo", () => Assert.isTrue(true))
      })
      const missingRes = yield* Runner.run(singlePlan, { workers: 2 }).pipe(
        Effect.provide(Reporter.silent)
      )
      assert.strictEqual(missingRes.preRunFailures.length, 1)
      assert.strictEqual(missingRes.preRunFailures[0]?._tag, "PreRunViolation")
      assert.include(missingRes.preRunFailures[0]?.message ?? "", "workerEntry")

      // 3. Downstream global blocked by failed upstream global reports the root upstream fixtureId
      class RootGlobal extends Context.Service<RootGlobal, string>()("mw/RootGlobalFail") {}
      class ChildGlobal extends Context.Service<ChildGlobal, string>()("mw/ChildGlobalFail") {}
      const rootFail = Fixture.global("mw/root-fail", {
        schema: Schema.String,
        setup: Effect.fail("root boom"),
        layer: (s) => Layer.succeed(RootGlobal, s)
      })
      const childBlocked = Fixture.global("mw/child-blocked", {
        schema: Schema.String,
        setup: Effect.map(RootGlobal, (r) => `${r}:child`),
        layer: (s) => Layer.succeed(ChildGlobal, s)
      }).pipe(Fixture.provide(rootFail))

      const chainPlan = Runner.plan({
        specs: Spec.suite("dep-fail", [
          Spec.test("d1", () => Effect.asVoid(ChildGlobal)),
          Spec.test("d2", () => Effect.asVoid(ChildGlobal))
        ]).pipe(Spec.provide(childBlocked))
      })
      const chainRes = yield* runInMemoryMultiWorker(chainPlan, { workers: 2 })
      assert.strictEqual(chainRes.report.blocked, 2)
      const blocked = chainRes.report.results.find((r) => r.failure?._tag === "BlockedByFixture")
      assert.isDefined(blocked)
      assert.strictEqual(
        blocked.failure?._tag === "BlockedByFixture" ? blocked.failure.fixtureId : undefined,
        "mw/root-fail"
      )
    }))

  it.live("honors --bail on clock conflicts without spawning workers (M2) and never leaks cancelled cross-worker permits (C4)", () =>
    Effect.gen(function*() {
      // M2: Clock conflict + bail skips spawning workers (bypass compile-time clock check to exercise runtime defense-in-depth)
      let spawned = 0
      const liveFix = Fixture.worker("mw/m2-live", Layer.empty, { clock: "live" }) as unknown as Fixture.Fixture<
        never,
        never,
        never,
        "worker",
        "any"
      >
      const conflictPlan = Runner.plan({
        specs: [
          Spec.test("conflict", () => Effect.void).pipe(
            Spec.provide(Fixture.testClock()),
            Spec.provide(liveFix)
          ),
          Spec.testSync("should-not-run", () => Assert.isTrue(true))
        ]
      })
      const m2Res = yield* runInMemoryMultiWorker(conflictPlan, {
        workers: 2,
        bail: true,
        customSpawner: () =>
          Effect.sync(() => {
            spawned += 1
            return { exitCode: Effect.succeed(0), stderrTail: () => [], kill: Effect.void }
          })
      })
      assert.strictEqual(spawned, 0)
      assert.strictEqual(m2Res.report.failed, 1)
      assert.strictEqual(m2Res.report.passed, 0)

      // C4: Interrupting a worker waiting on an Exclusive permit cancels the pending acquire without leaking
      const holderEntered = Deferred.makeUnsafe<void>()
      class Gate extends Context.Service<Gate, string>()("mw/C4Gate") {}
      const gateFixture = Fixture.global(
        "mw/c4-gate",
        {
          schema: Schema.String,
          setup: Effect.succeed("ok"),
          layer: (s) => Layer.succeed(Gate, s)
        },
        { capacity: { _tag: "Exclusive" } }
      )

      const c4Plan = Runner.plan({
        specs: Spec.suite("c4", [
          Spec.test("holder", () =>
            Effect.gen(function*() {
              yield* Gate
              yield* Deferred.succeed(holderEntered, undefined)
              yield* Effect.sleep("120 millis")
              Assert.isTrue(true)
            })),
          Spec.test("waiter-cancelled", () =>
            Effect.gen(function*() {
              yield* Gate
              Assert.isTrue(true)
            })),
          Spec.test("after-release", () =>
            Effect.gen(function*() {
              yield* Gate
              Assert.isTrue(true)
            }))
        ]).pipe(Spec.provide(gateFixture)),
        concurrency: 1
      })
      const c4Internal = Planner.getPlanInternal(c4Plan)
      const c4Spawner: Planner.CustomWorkerSpawner = Effect.fnUntraced(function*(env, transport) {
        const exitDeferred = Deferred.makeUnsafe<number>()
        const fiber = yield* Effect.forkScoped(
          WorkerRuntime.runWorker(c4Internal, { env }).pipe(
            Effect.provideService(Protocol.WorkerTransportRef, transport),
            Effect.ensuring(Deferred.succeed(exitDeferred, 0))
          ),
          { startImmediately: true }
        )
        // Wait until Worker 1 holds the lock and Worker 2 is queued on AcquirePermits, then kill Worker 2
        if (env.workerId === 2) {
          yield* Effect.forkScoped(
            Effect.gen(function*() {
              yield* Deferred.await(holderEntered)
              yield* Effect.sleep("30 millis")
              yield* Fiber.interrupt(fiber)
              yield* Deferred.succeed(exitDeferred, 130)
            }),
            { startImmediately: true }
          )
        }
        return {
          exitCode: Deferred.await(exitDeferred),
          stderrTail: () => [],
          kill: Fiber.interrupt(fiber).pipe(Effect.asVoid)
        } satisfies Planner.SpawnedWorkerHandle
      })

      const c4Res = yield* runInMemoryMultiWorker(c4Plan, {
        workers: 2,
        concurrency: 1,
        customSpawner: c4Spawner
      })
      assert.strictEqual(c4Res.report.passed + c4Res.report.failed, 3)
      assert.isAtLeast(c4Res.report.passed, 2)
    }))
})

describe("Multi-worker real OS processes over loopback TCP", () => {
  it.live(
    "runs kurogo test --workers 2 across distinct OS PIDs with Fixture.global, globalSetup LIFO, globalRpc, AppServer.command, and config.layer",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-mw-e2e-")
        const logFile = pathSvc.join(projectDir, "lifecycle.log")

        // Tiny real HTTP server script spawned once by AppServer.command in coordinator
        const serverScript = pathSvc.join(projectDir, "server.mjs")
        yield* fs.writeFileString(
          serverScript,
          [
            `import { createServer } from "node:http"`,
            `const srv = createServer((req, res) => {`,
            `  res.writeHead(200, { "content-type": "application/json" })`,
            `  res.end(JSON.stringify({ ok: true, serverPid: process.pid, url: req.url }))`,
            `})`,
            `srv.listen(0, "127.0.0.1", () => {`,
            `  const addr = srv.address()`,
            `  console.log("READY http://127.0.0.1:" + addr.port)`,
            `})`,
            `process.on("SIGTERM", () => srv.close(() => process.exit(0)))`,
            ""
          ].join("\n")
        )

        yield* fs.writeFileString(
          pathSvc.join(projectDir, "kurogo.config.ts"),
          [
            `import { appendFileSync } from "node:fs"`,
            `import { Context, Effect, Layer, Ref, Schema } from "effect"`,
            `import { Rpc, RpcGroup } from "effect/rpc"`,
            `import * as Assert from "effect/testing/Assert"`,
            `import { AppServer, Fixture, Runner, Spec } from "kurogo/testing"`,
            ``,
            `const LOG_FILE = ${JSON.stringify(logFile)}`,
            `const append = (line: string) => appendFileSync(LOG_FILE, line + "\\n")`,
            ``,
            `class ConfigGreeting extends Context.Service<ConfigGreeting, string>()("e2e/ConfigGreeting") {}`,
            `class GlobalState extends Context.Service<GlobalState, { readonly coordPid: number; readonly workerPid: number; readonly workerIndex: number }>()("e2e/GlobalState") {}`,
            ``,
            `const SeqRpcs = RpcGroup.make(Rpc.make("next", { success: Schema.Int }))`,
            `class SeqClient extends Context.Service<SeqClient, any>()("e2e/SeqClient") {}`,
            ``,
            `const globalStateFixture = Fixture.global("e2e/global-state", {`,
            `  schema: Schema.Struct({ coordPid: Schema.Int }),`,
            `  setup: Effect.acquireRelease(`,
            `    Effect.sync(() => { append("global-setup:" + process.pid); return { coordPid: process.pid } }),`,
            `    () => Effect.sync(() => append("global-release:" + process.pid))`,
            `  ),`,
            `  layer: (data) => Layer.effect(`,
            `    GlobalState,`,
            `    Effect.acquireRelease(`,
            `      Effect.map(Fixture.WorkerInfo, (info) => {`,
            `        append("worker-hydrate:" + process.pid + ":" + info.index)`,
            `        return { coordPid: data.coordPid, workerPid: process.pid, workerIndex: info.index }`,
            `      }),`,
            `      () => Effect.sync(() => append("worker-release:" + process.pid))`,
            `    )`,
            `  )`,
            `})`,
            ``,
            `const seqRpcFixture = Fixture.globalRpc("e2e/seq-rpc", {`,
            `  rpcs: SeqRpcs,`,
            `  handlers: SeqRpcs.toLayer(Effect.map(Ref.make(0), (ref) => ({ next: () => Ref.updateAndGet(ref, (n) => n + 1) }))),`,
            `  service: SeqClient`,
            `})`,
            ``,
            `const appServer = AppServer.command("e2e/http", {`,
            `  command: process.execPath,`,
            `  args: [${JSON.stringify(serverScript)}],`,
            `  ready: { _tag: "LogUrl", pattern: /READY\\s+(https?:\\/\\/\\S+)/ }`,
            `})`,
            ``,
            `const makeTest = (name: string) =>`,
            `  Spec.test(name, () =>`,
            `    Effect.gen(function*() {`,
            `      const gs = yield* GlobalState`,
            `      const greeting = yield* ConfigGreeting`,
            `      const seq = yield* SeqClient`,
            `      const srv = yield* AppServer.AppServer`,
            `      yield* Effect.sleep("80 millis")`,
            `      const id = yield* seq.next().pipe(Effect.orDie)`,
            `      const res = yield* Effect.tryPromise(() => fetch(srv.url + "/" + name).then((r) => r.json() as Promise<{ ok: boolean; serverPid: number }>))`,
            `      append("test:" + name + ":pid=" + process.pid + ":coord=" + gs.coordPid + ":srv=" + res.serverPid + ":seq=" + id)`,
            `      Assert.strictEquals(greeting, "hello-from-config-layer")`,
            `      Assert.isTrue(res.ok)`,
            `      Assert.isTrue(gs.workerPid !== gs.coordPid)`,
            `    }))`,
            ``,
            `const spec = Spec.suite("multi-proc", [`,
            `  makeTest("t1"),`,
            `  makeTest("t2"),`,
            `  makeTest("t3"),`,
            `  makeTest("t4")`,
            `]).pipe(`,
            `  Spec.provide(appServer),`,
            `  Spec.provide(seqRpcFixture),`,
            `  Spec.provide(globalStateFixture)`,
            `)`,
            ``,
            `export default Runner.defineConfig({`,
            `  plan: Runner.plan({ specs: spec, concurrency: 1 }),`,
            `  layer: Layer.succeed(ConfigGreeting, "hello-from-config-layer")`,
            `})`,
            ""
          ].join("\n")
        )

        const res = yield* runBin(projectDir, ["test", "--workers", "2", "--json"])
        assert.strictEqual(res.exitCode, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`)

        const report = JSON.parse(res.stdout) as Reporter.RunReport
        assert.strictEqual(report.passed, 4)
        assert.strictEqual(report.failed, 0)
        assert.strictEqual(report.teardownFailures.length, 0)

        const lines = (yield* fs.readFileString(logFile)).trim().split("\n")
        const globalSetups = lines.filter((l) => l.startsWith("global-setup:"))
        assert.strictEqual(globalSetups.length, 1, `Expected 1 global setup, got: ${JSON.stringify(lines)}`)

        const testLines = lines.filter((l) => l.startsWith("test:"))
        assert.strictEqual(testLines.length, 4)
        const workerPids = new Set(testLines.map((l) => /pid=(\d+)/.exec(l)?.[1]))
        const serverPids = new Set(testLines.map((l) => /srv=(\d+)/.exec(l)?.[1]))
        const seqNums = testLines.map((l) => Number(/seq=(\d+)/.exec(l)?.[1])).sort((a, b) => a - b)

        assert.strictEqual(workerPids.size, 2, `Expected 2 distinct worker PIDs, got: ${JSON.stringify(testLines)}`)
        assert.strictEqual(serverPids.size, 1, `Expected 1 shared AppServer PID, got: ${JSON.stringify(testLines)}`)
        assert.deepStrictEqual(seqNums, [1, 2, 3, 4])

        // Strict LIFO across real OS processes: all worker releases precede coordinator global release
        let lastWorkerRel = -1
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i]!.startsWith("worker-release:")) {
            lastWorkerRel = i
            break
          }
        }
        const globalRel = lines.findIndex((l) => l.startsWith("global-release:"))
        assert.isTrue(lastWorkerRel >= 0 && globalRel > lastWorkerRel, `LIFO violated: ${JSON.stringify(lines)}`)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "propagates mid-run AppServer.command crash with recentLogs to worker processes as FixtureCrashed",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-mw-appcrash-")

        const crashServer = pathSvc.join(projectDir, "crash-server.mjs")
        yield* fs.writeFileString(
          crashServer,
          [
            `import { createServer } from "node:http"`,
            `const srv = createServer((req, res) => {`,
            `  if (req.url === "/crash") {`,
            `    res.writeHead(200); res.end("bye")`,
            `    console.error("server-dying-marker")`,
            `    setTimeout(() => process.exit(42), 20)`,
            `    return`,
            `  }`,
            `  res.writeHead(200); res.end("ok")`,
            `})`,
            `srv.listen(0, "127.0.0.1", () => {`,
            `  const addr = srv.address()`,
            `  console.log("READY http://127.0.0.1:" + addr.port)`,
            `})`,
            ""
          ].join("\n")
        )

        yield* fs.writeFileString(
          pathSvc.join(projectDir, "kurogo.config.ts"),
          [
            `import { Effect } from "effect"`,
            `import { AppServer, Runner, Spec } from "kurogo/testing"`,
            `const server = AppServer.command("e2e/crash-srv", {`,
            `  command: process.execPath,`,
            `  args: [${JSON.stringify(crashServer)}],`,
            `  ready: { _tag: "LogUrl", pattern: /READY\\s+(https?:\\/\\/\\S+)/ }`,
            `})`,
            `const spec = Spec.suite("srv-crash", [`,
            `  Spec.test("triggers crash", () => Effect.gen(function*() {`,
            `    const srv = yield* AppServer.AppServer`,
            `    yield* Effect.tryPromise(() => fetch(srv.url + "/crash"))`,
            `    yield* Effect.sleep("5 seconds")`,
            `  })),`,
            `  Spec.test("also sees crash", () => Effect.gen(function*() {`,
            `    yield* AppServer.AppServer`,
            `    yield* Effect.sleep("5 seconds")`,
            `  }))`,
            `]).pipe(Spec.provide(server))`,
            `export default Runner.defineConfig({ plan: Runner.plan({ specs: spec }) })`,
            ""
          ].join("\n")
        )

        const res = yield* runBin(projectDir, ["test", "--workers", "2", "--json"])
        assert.strictEqual(res.exitCode, 1)
        const report = JSON.parse(res.stdout) as Reporter.RunReport
        assert.strictEqual(report.failed, 2)
        for (const r of report.results) {
          assert.strictEqual(r.failure?._tag, "FixtureCrashed")
          assert.include(r.failure?.message ?? "", "server-dying-marker")
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("supports standalone Runner.runCli(plan) script self-re-exec with --workers 2", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const projectDir = yield* makeTempProject("kurogo-mw-script-")
      const pidFile = pathSvc.join(projectDir, "pids.log")
      const runnerScript = pathSvc.join(projectDir, "run.ts")

      yield* fs.writeFileString(
        runnerScript,
        [
          `import { appendFileSync } from "node:fs"`,
          `import { NodeRuntime, NodeServices } from "@effect/platform-node"`,
          `import { Effect } from "effect"`,
          `import * as Assert from "effect/testing/Assert"`,
          `import { Runner, Spec } from "kurogo/testing"`,
          `const PID_FILE = ${JSON.stringify(pidFile)}`,
          `const plan = Runner.plan({`,
          `  concurrency: 1,`,
          `  specs: Spec.suite("standalone", [`,
          `    Spec.test("a", () => Effect.sleep("60 millis").pipe(Effect.andThen(Effect.sync(() => { appendFileSync(PID_FILE, process.pid + "\\n"); Assert.isTrue(true) })))),`,
          `    Spec.test("b", () => Effect.sleep("60 millis").pipe(Effect.andThen(Effect.sync(() => { appendFileSync(PID_FILE, process.pid + "\\n"); Assert.isTrue(true) })))),`,
          `    Spec.test("c", () => Effect.sleep("60 millis").pipe(Effect.andThen(Effect.sync(() => { appendFileSync(PID_FILE, process.pid + "\\n"); Assert.isTrue(true) })))),`,
          `    Spec.test("d", () => Effect.sleep("60 millis").pipe(Effect.andThen(Effect.sync(() => { appendFileSync(PID_FILE, process.pid + "\\n"); Assert.isTrue(true) }))))`,
          `  ])`,
          `})`,
          `NodeRuntime.runMain(Runner.runCli(plan).pipe(Effect.provide(NodeServices.layer), Effect.asVoid))`,
          ""
        ].join("\n")
      )

      const handle = yield* ChildProcess.make(process.execPath, [runnerScript, "--workers", "2", "--json"], {
        cwd: projectDir,
        env: { ...process.env, TERN_TSP: "0" }
      })
      const out = yield* Effect.all(
        {
          exitCode: handle.exitCode,
          stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
          stderr: Stream.mkString(Stream.decodeText(handle.stderr))
        },
        { concurrency: "unbounded" }
      )
      assert.strictEqual(out.exitCode, 0, `stderr:\n${out.stderr}\nstdout:\n${out.stdout}`)
      const report = JSON.parse(out.stdout) as Reporter.RunReport
      assert.strictEqual(report.passed, 4)
      assert.strictEqual(report.failed, 0)

      const pids = new Set((yield* fs.readFileString(pidFile)).trim().split("\n"))
      assert.strictEqual(pids.size, 2)
    }).pipe(Effect.provide(NodeServices.layer)), 30_000)

  it.live(
    "survives a real OS worker process.exit(77) crash and reports stderr tail without hanging",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-mw-exitcrash-")

        yield* fs.writeFileString(
          pathSvc.join(projectDir, "kurogo.config.ts"),
          [
            `import { Effect } from "effect"`,
            `import * as Assert from "effect/testing/Assert"`,
            `import { Runner, Spec } from "kurogo/testing"`,
            `const spec = Spec.suite("os-crash", [`,
            `  Spec.test("hard-exit", () => Effect.sync(() => {`,
            `    console.error("worker-kaboom-stderr")`,
            `    process.exit(77)`,
            `  })),`,
            `  Spec.test("ok-1", () => Effect.sleep("40 millis").pipe(Effect.andThen(Effect.sync(() => Assert.isTrue(true))))),`,
            `  Spec.test("ok-2", () => Effect.sleep("40 millis").pipe(Effect.andThen(Effect.sync(() => Assert.isTrue(true))))),`,
            `  Spec.test("ok-3", () => Effect.sleep("40 millis").pipe(Effect.andThen(Effect.sync(() => Assert.isTrue(true)))))`,
            `])`,
            `export default Runner.defineConfig({ plan: Runner.plan({ specs: spec, concurrency: 1 }) })`,
            ""
          ].join("\n")
        )

        const res = yield* runBin(projectDir, ["test", "--workers", "2", "--json"])
        assert.strictEqual(res.exitCode, 1)
        const report = JSON.parse(res.stdout) as Reporter.RunReport
        assert.strictEqual(report.passed, 3)
        assert.strictEqual(report.failed, 1)
        const crashed = report.results.find((r) => r.name === "hard-exit")
        assert.strictEqual(crashed?.failure?._tag, "DefectFailure")
        assert.include(crashed?.failure?.message ?? "", "exitCode=77")
        assert.include(crashed?.failure?.message ?? "", "worker-kaboom-stderr")
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live(
    "exits promptly on ECONNREFUSED over real NodeSocket.makeNet (C1) and preserves multi-byte UTF-8 + WorkerInfo in config.layer + auto-sync --workers 2 (H5/M6)",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path

        // C1: Worker connecting to an unbound/closed real TCP port must exit cleanly without hanging on reconnect latch
        const emptyPlan = Planner.getPlanInternal(
          Runner.plan({ specs: Spec.testSync("noop", () => Assert.isTrue(true)) })
        )
        const startMs = Date.now()
        yield* WorkerRuntime.runWorker(emptyPlan, {
          env: {
            port: 1,
            token: "dead-token",
            workerId: 99,
            workerIndex: 0,
            workerCount: 1
          }
        })
        assert.isBelow(Date.now() - startMs, 5_000)

        // H5 + M6.4 + manifest auto-sync re-exec with --workers 2
        const projectDir = yield* makeTempProject("kurogo-mw-utf8-sync-")
        yield* fs.makeDirectory(pathSvc.join(projectDir, "test"), { recursive: true })
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/worker-svc.ts"),
          [
            `import { Context } from "effect"`,
            `export class WorkerTag extends Context.Service<WorkerTag, string>()("e2e/WorkerTag") {}`,
            ""
          ].join("\n")
        )
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/unicode.spec.ts"),
          [
            `import { Effect } from "effect"`,
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `import { WorkerTag } from "./worker-svc.ts"`,
            `const payload = "✓ 日本語 🚀 café › " + "é".repeat(120)`,
            `export default Spec.suite("unicode-日本語", [`,
            `  Spec.test("u1 🚀", () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.map(WorkerTag, (tag) => { Assert.isTrue(tag.startsWith("w:")); Assert.strictEquals(payload.includes("🚀"), true) })))),`,
            `  Spec.test("u2 café", () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.map(WorkerTag, (tag) => { Assert.isTrue(tag.startsWith("w:")); Assert.strictEquals(payload.includes("café"), true) })))),`,
            `  Spec.test("u3 日本語", () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.map(WorkerTag, (tag) => { Assert.isTrue(tag.startsWith("w:")); Assert.strictEquals(payload.includes("日本語"), true) })))),`,
            `  Spec.test("u4 ✓", () => Effect.sleep("50 millis").pipe(Effect.andThen(Effect.map(WorkerTag, (tag) => { Assert.isTrue(tag.startsWith("w:")); Assert.strictEquals(payload.includes("✓"), true) }))))`,
            `])`,
            ""
          ].join("\n")
        )
        // Write a deliberately empty/stale manifest so `kurogo test --workers 2` must auto-sync and re-exec!
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/specs.gen.ts"),
          `// Generated by \`kurogo test\`. Do not edit manually.\n\nexport const specs = [] as const\n`
        )
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "kurogo.config.ts"),
          [
            `import { Effect, Layer } from "effect"`,
            `import { Fixture, Runner, Spec } from "kurogo/testing"`,
            `import { specs } from "./test/specs.gen.ts"`,
            `import { WorkerTag } from "./test/worker-svc.ts"`,
            `export default Runner.defineConfig({`,
            `  plan: Runner.plan({ specs: Spec.merge(specs), concurrency: 1 }),`,
            `  layer: Layer.effect(WorkerTag, Effect.map(Fixture.WorkerInfo, (info) => "w:" + info.index + "/" + info.count)),`,
            `  manifests: [{ out: "test/specs.gen.ts", include: ["test/**/*.spec.ts"] }]`,
            `})`,
            ""
          ].join("\n")
        )

        const res = yield* runBin(projectDir, ["test", "--workers", "2", "--json"])
        assert.strictEqual(res.exitCode, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`)
        const report = JSON.parse(res.stdout) as Reporter.RunReport
        assert.strictEqual(report.passed, 4)
        assert.strictEqual(report.failed, 0)
        assert.deepStrictEqual(
          report.results.map((r) => r.name),
          ["u1 🚀", "u2 café", "u3 日本語", "u4 ✓"]
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("streams worker artifacts over IPC without artifactsDir into HtmlReporter and populates FixtureFailed tier/durationMs", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-mw-html-" })
      const outFile = pathSvc.join(tmpDir, "mw-report.html")

      const serverFixture = Fixture.worker(
        "web/mw",
        Layer.succeed(
          AppServer.AppServer,
          AppServer.AppServer.of({
            url: "http://127.0.0.1:4101",
            recentLogs: Effect.succeed(["ERROR worker crash trace"]),
            awaitCrash: Deferred.await(Deferred.makeUnsafe<AppServer.ServerStartupError>())
          })
        )
      )
      const brokenGlobal = Fixture.globalSetup("db/broken", Effect.fail(new Error("db init failed")))

      const spec = Spec.suite("mw-html", [
        Spec.test("worker-a fails", () =>
          Effect.gen(function*() {
            yield* AppServer.AppServer
            Assert.fail("worker a boom")
          })).pipe(Spec.provide(serverFixture)),
        Spec.test("worker-b fails", () =>
          Effect.gen(function*() {
            yield* AppServer.AppServer
            Assert.fail("worker b boom")
          })).pipe(Spec.provide(serverFixture)),
        Spec.suite("blocked", [
          Spec.test("blocked test", () => Effect.sync(() => Assert.isTrue(true)))
        ]).pipe(Spec.provide(brokenGlobal))
      ])

      const plan = Runner.plan({ specs: spec })
      const reporterCtx = yield* Layer.build(
        Reporter.composite(
          Reporter.silent,
          HtmlReporter.layer({
            outputPath: outFile,
            cwd: tmpDir,
            templateHtml:
              "<!doctype html><html><head><title>MW</title></head><body><div id=\"app\"></div><!-- kurogo-report-data --></body></html>",
            quiet: true
          })
        )
      )
      const reporter = Context.get(reporterCtx, Reporter.TestReporter)

      const { events, report } = yield* runInMemoryMultiWorker(plan, {
        workers: 2,
        concurrency: 1,
        reporter
      })

      assert.strictEqual(report.failed, 2)
      assert.strictEqual(report.blocked, 1)

      const fixtureFailed = events.find((e) => e._tag === "FixtureFailed" && e.fixtureId === "db/broken")
      assert.isDefined(fixtureFailed)
      if (fixtureFailed?._tag === "FixtureFailed") {
        assert.strictEqual(fixtureFailed.tier, "global")
        assert.isNumber(fixtureFailed.durationMs)
      }

      const html = yield* fs.readFileString(outFile)
      const match = /<script\s+id="kurogo-report"\s+type="application\/json">([\s\S]*?)<\/script>/.exec(html)
      assert.isNotNull(match)
      const bundle = Schema.decodeUnknownSync(Schema.fromJsonString(HtmlReporter.ReportBundle))(match![1]!)
      const failedGlobal = bundle.fixtures.find((f) => f.fixtureId === "db/broken")
      assert.isDefined(failedGlobal)
      assert.strictEqual(failedGlobal?.status, "failed")
      assert.strictEqual(failedGlobal?.tier, "global")
      assert.isNumber(failedGlobal?.durationMs)

      for (const name of ["worker-a fails", "worker-b fails"]) {
        const res = bundle.report.results.find((r) => r.name === name)
        assert.isDefined(res)
        assert.strictEqual(res?.artifacts.length, 1)
        const key = HtmlReporter.artifactLookupKey(res!.id, res!.attempts, res!.artifacts[0]!)
        const art = bundle.artifacts?.[key]
        assert.strictEqual(art?._tag, "Text")
        if (art?._tag === "Text") {
          assert.include(art.text, "ERROR worker crash trace")
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.live(
    "coordinator resolves relative artifactsDir against options.cwd when delivering worker onArtifact",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-mw-rel-art-")

        yield* fs.writeFileString(
          pathSvc.join(projectDir, "rel-art.config.ts"),
          [
            `import { Deferred, Effect, Layer } from "effect"`,
            `import * as Assert from "effect/testing/Assert"`,
            `import { AppServer, Fixture, HtmlReporter, Runner, Spec } from "kurogo/testing"`,
            `const srv = Fixture.worker("web/rel", Layer.succeed(AppServer.AppServer, AppServer.AppServer.of({`,
            `  url: "http://127.0.0.1:4103",`,
            `  recentLogs: Effect.succeed(["ERROR relative cwd artifact"]),`,
            `  awaitCrash: Deferred.await(Deferred.makeUnsafe())`,
            `})))`,
            `const spec = Spec.suite("rel", [`,
            `  Spec.test("t1", () => Effect.gen(function*() { yield* AppServer.AppServer; Assert.fail("f1") })).pipe(Spec.provide(srv)),`,
            `  Spec.test("t2", () => Effect.gen(function*() { yield* AppServer.AppServer; Assert.fail("f2") })).pipe(Spec.provide(srv))`,
            `])`,
            `export default Runner.defineConfig({`,
            `  plan: Runner.plan({ specs: spec, concurrency: 1 }),`,
            `  reporter: HtmlReporter.layer({ outputPath: "reports/mw.html", quiet: true })`,
            `})`,
            ""
          ].join("\n")
        )

        const res = yield* runBin(projectDir, [
          "test",
          "--config",
          "rel-art.config.ts",
          "--workers",
          "2",
          "--artifacts-dir",
          "rel-artifacts"
        ])
        assert.strictEqual(res.exitCode, 1)
        const html = yield* fs.readFileString(pathSvc.join(projectDir, "reports/mw.html"))
        const match = /<script\s+id="kurogo-report"\s+type="application\/json">([\s\S]*?)<\/script>/.exec(html)
        assert.isNotNull(match)
        const bundle = Schema.decodeUnknownSync(Schema.fromJsonString(HtmlReporter.ReportBundle))(match![1]!)
        assert.strictEqual(bundle.report.failed, 2)
        for (const r of bundle.report.results) {
          const ref = r.artifacts[0]!
          assert.isTrue(ref.path?.startsWith("../rel-artifacts/"), `Expected relative path, got: ${ref.path}`)
          const art = bundle.artifacts?.[ref.path!]
          assert.strictEqual(art?._tag, "Text")
          if (art?._tag === "Text") {
            assert.include(art.text, "ERROR relative cwd artifact")
          }
        }

        // Also verify coordinator resolves relative artifactsDir against options.cwd when options.cwd !== process.cwd()
        const configPath = pathSvc.join(projectDir, "rel-art.config.ts")
        const distinctScript = pathSvc.join(projectDir, "distinct-cwd.mjs")
        yield* fs.writeFileString(
          distinctScript,
          [
            `import * as NodeServices from "@effect/platform-node/NodeServices"`,
            `import { Effect } from "effect"`,
            `import * as Engine from ${JSON.stringify(pathSvc.join(kurogoPkgDir, "src/testing/internal/engine.ts"))}`,
            `import * as Planner from ${JSON.stringify(pathSvc.join(kurogoPkgDir, "src/testing/internal/planner.ts"))}`,
            `import * as Reporter from ${JSON.stringify(pathSvc.join(kurogoPkgDir, "src/testing/Reporter.ts"))}`,
            `import config from "./rel-art.config.ts"`,
            `const received = []`,
            `await Effect.runPromise(`,
            `  Engine.executePlan(`,
            `    Planner.getPlanInternal(config.plan),`,
            `    {`,
            `      workers: 2,`,
            `      concurrency: 1,`,
            `      cwd: ${JSON.stringify(projectDir)},`,
            `      artifactsDir: "rel-spy-artifacts",`,
            `      workerEntry: {`,
            `        _tag: "Config",`,
            `        configPath: ${JSON.stringify(configPath)},`,
            `        binPath: ${JSON.stringify(binPath)},`,
            `        execPath: process.execPath,`,
            `        execArgv: []`,
            `      }`,
            `    }`,
            `  ).pipe(`,
            `    Effect.provideService(Reporter.TestReporter, Reporter.TestReporter.of({`,
            `      onEvent: () => Effect.void,`,
            `      onArtifact: (captured) => Effect.sync(() => {`,
            `        received.push({ path: captured.artifact.path, text: new TextDecoder().decode(captured.data) })`,
            `      })`,
            `    })),`,
            `    Effect.provide(NodeServices.layer)`,
            `  )`,
            `)`,
            `console.log(JSON.stringify(received))`,
            ""
          ].join("\n")
        )

        const spyProc = yield* ChildProcess.make(process.execPath, [distinctScript], {
          cwd: repoRoot,
          env: { ...process.env, CI: undefined, TERN_TSP: "0" }
        })
        const spyOut = yield* Effect.all({
          exitCode: spyProc.exitCode,
          stdout: Stream.mkString(Stream.decodeText(spyProc.stdout)),
          stderr: Stream.mkString(Stream.decodeText(spyProc.stderr))
        }, { concurrency: "unbounded" })
        assert.strictEqual(spyOut.exitCode, 0, spyOut.stderr)
        const received = JSON.parse(spyOut.stdout) as ReadonlyArray<{
          readonly path: string | undefined
          readonly text: string
        }>
        assert.strictEqual(received.length, 2)
        for (const item of received) {
          assert.isTrue(item.path?.startsWith("rel-spy-artifacts/"), `Unexpected path: ${item.path}`)
          assert.include(item.text, "ERROR relative cwd artifact")
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it.live("schedules higher Spec.priority tests earlier in parallel while preserving Spec.sequential and report order", () =>
    Effect.gen(function*() {
      const singleOrder: Array<string> = []
      const singleSpec = Spec.merge([
        Spec.test("low-1", () =>
          Effect.sync(() => {
            singleOrder.push("low-1")
          })),
        Spec.suite("seq-group", [
          Spec.test("seq-first", () =>
            Effect.sync(() => {
              singleOrder.push("seq-first")
            }), { priority: 1 }),
          Spec.test("seq-second", () =>
            Effect.sync(() => {
              singleOrder.push("seq-second")
            }), { priority: 100 })
        ]).pipe(Spec.sequential, Spec.priority(50)),
        Spec.test("high", () =>
          Effect.sync(() => {
            singleOrder.push("high")
          })).pipe(Spec.priority(200)),
        Spec.test("low-2", () =>
          Effect.sync(() => {
            singleOrder.push("low-2")
          }), { priority: Number.NaN }),
        Spec.test("inf-normalized", () =>
          Effect.sync(() => {
            singleOrder.push("inf-normalized")
          })).pipe(Spec.priority(Number.POSITIVE_INFINITY))
      ])

      const singleReport = yield* Runner.run(Runner.plan({ specs: singleSpec, concurrency: 1 })).pipe(
        Effect.provide(Reporter.silent)
      )
      assert.strictEqual(singleReport.passed, 6)
      assert.strictEqual(singleOrder[0], "high")
      assert.isBelow(singleOrder.indexOf("seq-first"), singleOrder.indexOf("seq-second"))
      assert.isBelow(singleOrder.indexOf("seq-first"), singleOrder.indexOf("low-1"))
      assert.isBelow(singleOrder.indexOf("low-1"), singleOrder.indexOf("low-2"))
      assert.isBelow(singleOrder.indexOf("low-2"), singleOrder.indexOf("inf-normalized"))
      assert.deepStrictEqual(singleReport.results.map((r) => r.name), [
        "low-1",
        "seq-first",
        "seq-second",
        "high",
        "low-2",
        "inf-normalized"
      ])

      // Synchronize c-high and b-medium with a shared Deferred barrier so the test
      // deterministically proves both higher-priority tests are dispatched concurrently
      // to the 2 workers before a-default is assigned.
      const mwOrder: Array<string> = []
      const bothHighStarted = Deferred.makeUnsafe<void>()
      let highStartedCount = 0
      const enterHigh = Effect.fnUntraced(function*(name: string) {
        mwOrder.push(name)
        highStartedCount += 1
        if (highStartedCount === 2) {
          yield* Deferred.succeed(bothHighStarted, undefined)
        }
        yield* Deferred.await(bothHighStarted)
      })
      const mwSpec = Spec.suite("mw-priority", [
        Spec.test("a-default", () =>
          Effect.sync(() => {
            mwOrder.push("a-default")
          })),
        Spec.test("b-medium", () => enterHigh("b-medium"), { priority: 10 }),
        Spec.test("c-high", () => enterHigh("c-high")).pipe(Spec.priority(100))
      ])
      const mwRes = yield* runInMemoryMultiWorker(Runner.plan({ specs: mwSpec, concurrency: 1 }), {
        workers: 2,
        concurrency: 1
      })
      assert.strictEqual(mwRes.report.passed, 3)
      assert.strictEqual(mwOrder[2], "a-default")
      assert.deepStrictEqual(mwOrder.slice(0, 2).sort(), ["b-medium", "c-high"])
      assert.deepStrictEqual(mwRes.report.results.map((r) => r.name), ["a-default", "b-medium", "c-high"])
    }))

  it.live("defaults Runner.plan defaultBuildTimeout to 30 seconds and enforces it in coordinator global fixture builds", () =>
    Effect.gen(function*() {
      const defaultPlan = Runner.plan({ specs: [] })
      assert.strictEqual(Planner.getPlanInternal(defaultPlan).defaultBuildTimeout, "30 seconds")

      const hungGlobal = Fixture.globalSetup("mw/hung-default-global", Effect.never)
      const optOutGlobal = Fixture.globalSetup(
        "mw/opt-out-global",
        Effect.sleep("90 millis"),
        { buildTimeout: Duration.infinity }
      )

      const hungSpec = Spec.suite("mw-hung-global", [
        Spec.test("t1", () => Effect.void),
        Spec.test("t2", () => Effect.void)
      ]).pipe(Spec.provide(hungGlobal))

      const optOutSpec = Spec.test("mw-opt-out-global", () => Effect.void).pipe(
        Spec.provide(optOutGlobal)
      )

      const plan = Runner.plan({
        specs: [hungSpec, optOutSpec],
        defaultBuildTimeout: "40 millis"
      })
      const { report } = yield* runInMemoryMultiWorker(plan, { workers: 2, concurrency: 2 })

      assert.strictEqual(report.passed, 1)
      assert.strictEqual(report.failed, 0)
      assert.strictEqual(report.blocked, 2)

      const hungResults = report.results.filter((r) => r.path[0] === "mw-hung-global")
      assert.strictEqual(hungResults.length, 2)
      for (const res of hungResults) {
        assert.strictEqual(res.status, "blocked")
        assert.isTrue(
          res.failure?._tag === "FixtureBuildFailure" || res.failure?._tag === "BlockedByFixture"
        )
        assert.include(res.failure?.message ?? "", "timed out after 40ms")
      }
    }))

  it.live("propagates Fixture.global annotations, Spec.annotate, Spec.note, and Spec.attach across multi-worker IPC", () =>
    Effect.gen(function*() {
      const globalSeed = Fixture.globalSetup(
        "mw/annotated-global",
        Spec.annotate({ clusterEnv: "mw-test", dbSchema: "s_42" })
      )

      const mwCtxSuite = Spec.suite("mw-ctx", [
        Spec.test("fails with global + local context and attachment", () =>
          Effect.gen(function*() {
            yield* Spec.annotate("userId", 909)
            yield* Spec.note("worker breadcrumb", { step: "verify" })
            yield* Spec.attach("worker-state.json", { userId: 909, ok: false })
            Assert.strictEquals(1, 2)
          })),
        Spec.test("passes with inherited global annotations", () =>
          Effect.gen(function*() {
            yield* Spec.annotate("userId", 101)
            Assert.strictEquals(1, 1)
          }))
      ]).pipe(Spec.provide(globalSeed))

      const artifacts: Array<Reporter.CapturedArtifact> = []
      const { report } = yield* runInMemoryMultiWorker(Runner.plan({ specs: [mwCtxSuite] }), {
        workers: 2,
        concurrency: 2,
        reporter: {
          onEvent: () => Effect.void,
          onArtifact: (art) =>
            Effect.sync(() => {
              artifacts.push(art)
            })
        }
      })

      assert.strictEqual(report.passed, 1)
      assert.strictEqual(report.failed, 1)

      const failed = report.results.find((r) => r.status === "failed")!
      assert.strictEqual(failed.annotations?.clusterEnv, "mw-test")
      assert.strictEqual(failed.annotations?.dbSchema, "s_42")
      assert.strictEqual(failed.annotations?.userId, "909")
      assert.strictEqual(failed.notes?.length, 1)
      assert.strictEqual(failed.notes?.[0]?.message, "worker breadcrumb")
      assert.strictEqual(failed.notes?.[0]?.data, "{\"step\":\"verify\"}")
      assert.strictEqual(failed.artifacts.length, 1)
      assert.strictEqual(failed.artifacts[0]?.name, "worker-state.json")
      assert.isTrue(artifacts.some((a) => a.artifact.name === "worker-state.json"))

      const passed = report.results.find((r) => r.status === "passed")!
      assert.strictEqual(passed.annotations?.clusterEnv, "mw-test")
      assert.strictEqual(passed.annotations?.userId, "101")

      // Verify multi-worker global annotation precedence: worker fixture overrides earlier ambient global,
      // hydrate overrides setup, and failed global build annotations propagate to blocked tests.
      class GlobalValTag extends Context.Service<GlobalValTag, { readonly url: string }>()("mw/GlobalValTag") {}
      const globalA = Fixture.global("mw/global-a", {
        schema: Schema.Struct({ url: Schema.String }),
        setup: Effect.gen(function*() {
          yield* Spec.annotate({ env: "global-a", urlSource: "setup" })
          return { url: "http://a.local" }
        }),
        layer: ({ url }) =>
          Layer.effect(
            GlobalValTag,
            Effect.gen(function*() {
              yield* Spec.annotate("urlSource", "hydrated")
              return { url }
            })
          )
      })
      const midWorker = Fixture.worker("mw/mid-worker", Layer.effectDiscard(Spec.annotate("env", "worker")))
      const globalB = Fixture.globalSetup("mw/global-b", Spec.annotate("svc", "b")).pipe(
        Fixture.provide(globalA)
      )
      const brokenGlobal = Fixture.globalSetup(
        "mw/broken-global",
        Effect.gen(function*() {
          yield* Spec.annotate("brokenGlobalKey", "seen-before-fail")
          return yield* Effect.fail(new Error("global kaboom"))
        })
      )

      const precSuite = Spec.merge([
        Spec.suite("mw-prec", [
          Spec.test("keeps worker override and hydrated global annotation", () =>
            Effect.map(GlobalValTag, (g) => {
              Assert.strictEquals(g.url, "http://a.local")
            }))
        ]).pipe(Spec.provide(globalB), Spec.provide(midWorker), Spec.provide(globalA)),
        Spec.suite("mw-broken-global", [
          Spec.test("blocked a", () => Effect.sync(() => Assert.isTrue(true))),
          Spec.test("blocked b", () => Effect.sync(() => Assert.isTrue(true)))
        ]).pipe(Spec.provide(brokenGlobal))
      ])

      const { report: precReport } = yield* runInMemoryMultiWorker(Runner.plan({ specs: [precSuite] }), {
        workers: 2,
        concurrency: 2
      })
      const precPass = precReport.results.find((r) =>
        r.name === "keeps worker override and hydrated global annotation"
      )!
      assert.strictEqual(precPass.status, "passed")
      assert.strictEqual(precPass.annotations?.env, "worker")
      assert.strictEqual(precPass.annotations?.urlSource, "hydrated")
      assert.strictEqual(precPass.annotations?.svc, "b")

      const blockedA = precReport.results.find((r) => r.name === "blocked a")!
      const blockedB = precReport.results.find((r) => r.name === "blocked b")!
      assert.strictEqual(blockedA.annotations?.brokenGlobalKey, "seen-before-fail")
      assert.strictEqual(blockedB.annotations?.brokenGlobalKey, "seen-before-fail")
    }))

  it.live("isolates internal runner DI refs and TestReporter from user test Context and disposes unused PrestartedWorkerPoolRef", () =>
    Effect.gen(function*() {
      // 1. Multi-worker tests do not observe outer WorkerTransportRef, WorkerSpawnerRef, PrestartedWorkerPoolRef, or TestReporter
      const leakSpec = Spec.suite("context-isolation", [
        Spec.test("worker test sees clean Context", () =>
          Effect.gen(function*() {
            const reporterOpt = yield* Effect.serviceOption(Reporter.TestReporter)
            const spawner = yield* Planner.WorkerSpawnerRef
            const transport = yield* Protocol.WorkerTransportRef
            const prestarted = yield* Planner.PrestartedWorkerPoolRef
            Assert.isTrue(Option.isNone(reporterOpt))
            Assert.isUndefined(spawner)
            Assert.isUndefined(transport)
            Assert.isUndefined(prestarted)
          })),
        Spec.test("second worker test sees clean Context", () =>
          Effect.gen(function*() {
            const reporterOpt = yield* Effect.serviceOption(Reporter.TestReporter)
            const spawner = yield* Planner.WorkerSpawnerRef
            const transport = yield* Protocol.WorkerTransportRef
            Assert.isTrue(Option.isNone(reporterOpt))
            Assert.isUndefined(spawner)
            Assert.isUndefined(transport)
          }))
      ])

      const mw = yield* runInMemoryMultiWorker(Runner.plan({ specs: [leakSpec] }), {
        workers: 2,
        concurrency: 2
      })
      assert.strictEqual(mw.report.passed, 2)
      assert.strictEqual(mw.report.failed, 0)

      // 2. Single-worker engine also omits TestReporter & PrestartedWorkerPoolRef and disposes unused prestarted pools
      let disposeCount = 0
      let claimed = false
      const dummyPool: Planner.PrestartedWorkerPool = {
        workerCount: 2,
        port: 0,
        server: undefined as unknown as SocketServer.SocketServer["Service"],
        serverScope: Scope.makeUnsafe(),
        workersProcScope: Scope.makeUnsafe(),
        authToken: "dummy",
        handles: [],
        dispose: Effect.sync(() => {
          if (claimed) return
          claimed = true
          disposeCount += 1
        }),
        tryClaim: (expected) => {
          if (claimed || expected !== 2) return false
          claimed = true
          return true
        }
      }

      const singleSpec = Spec.test("single-worker test sees clean Context", () =>
        Effect.gen(function*() {
          const reporterOpt = yield* Effect.serviceOption(Reporter.TestReporter)
          const prestarted = yield* Planner.PrestartedWorkerPoolRef
          Assert.isTrue(Option.isNone(reporterOpt))
          Assert.isUndefined(prestarted)
        }))

      const singleReport = yield* Engine.executePlan(
        Planner.getPlanInternal(Runner.plan({ specs: [singleSpec] })),
        { workers: 1 }
      ).pipe(
        Effect.provideService(Planner.PrestartedWorkerPoolRef, dummyPool),
        Effect.provide(Reporter.silent)
      )
      assert.strictEqual(singleReport.passed, 1)
      assert.strictEqual(disposeCount, 1)
      // Once disposed, tryClaim returns false and repeated dispose is a no-op
      assert.isFalse(dummyPool.tryClaim(2))
      yield* dummyPool.dispose
      assert.strictEqual(disposeCount, 1)
    }))
})
