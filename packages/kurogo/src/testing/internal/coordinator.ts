import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import type * as RpcMessage from "effect/rpc/RpcMessage"
import type * as RpcSerialization from "effect/rpc/RpcSerialization"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as Socket from "effect/socket/Socket"
import type * as SocketServer from "effect/socket/SocketServer"
import * as Stream from "effect/Stream"
import * as Fixture from "../Fixture.ts"
import * as Reporter from "../Reporter.ts"
import type * as Runner from "../Runner.ts"
import type * as Ast from "./ast.ts"
import * as Planner from "./planner.ts"
import * as Protocol from "./protocol.ts"
import * as Runtime from "./runtime.ts"
import * as Scheduler from "./scheduler.ts"
import * as Stores from "./stores.ts"
import * as TerminalReporter from "./terminalReporter.ts"

const MAX_WORKER_STDERR_LINES = 50
const WORKER_BOOT_TIMEOUT_MS = 30_000
const WORKER_CRASH_EXIT_GRACE_MS = 300
const defaultCoordinatorWorkerInfo: Fixture.WorkerInfo = { index: 0, count: 1 }
const rpcTextDecoder = new TextDecoder()

// Lazy-load effect/rpc modules only when Fixture.globalRpc is actually used.
const loadCoordinatorRpcModules = () =>
  Effect.promise(() =>
    Promise.all([
      import("effect/rpc/RpcClient"),
      import("effect/rpc/RpcClientError"),
      import("effect/rpc/RpcSerialization"),
      import("effect/rpc/RpcServer")
    ]).then(([RpcClient, RpcClientError, RpcSerialization, RpcServer]) => ({
      RpcClient,
      RpcClientError,
      RpcSerialization,
      RpcServer
    }))
  )

const firstLineOf = (message: string): string => {
  for (const line of message.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return message
}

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

const pushTailLine = (ring: Array<string>, line: string): void => {
  const trimmed = line.trimEnd()
  if (trimmed.length === 0) return
  ring.push(trimmed)
  if (ring.length > MAX_WORKER_STDERR_LINES) {
    ring.splice(0, ring.length - MAX_WORKER_STDERR_LINES)
  }
}

const prepareWorkerCompileCache: Effect.Effect<string | undefined> = Effect.tryPromise({
  try: async () => {
    const proc = (globalThis as {
      readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> | undefined } | undefined
    }).process
    const env = proc?.env
    if (env?.NODE_DISABLE_COMPILE_CACHE !== undefined && env.NODE_DISABLE_COMPILE_CACHE.length > 0) {
      return undefined
    }
    const mod = await import("node:module") as {
      readonly enableCompileCache?: () => { readonly status: number; readonly directory?: string | undefined }
      readonly flushCompileCache?: () => void
    }
    const result = mod.enableCompileCache?.()
    if (result !== undefined && (result.status === 1 || result.status === 2)) {
      mod.flushCompileCache?.()
      const existing = env?.NODE_COMPILE_CACHE
      if (existing !== undefined && existing.length > 0) return existing
      if (Predicate.isString(result.directory) && result.directory.length > 0) {
        return result.directory
      }
    }
    return env?.NODE_COMPILE_CACHE !== undefined && env.NODE_COMPILE_CACHE.length > 0
      ? env.NODE_COMPILE_CACHE
      : undefined
  },
  catch: () => undefined
}).pipe(Effect.catch(() => Effect.succeed(undefined)))

const makeRealWorkerSpawner = (
  workerEntry: Runner.WorkerEntry,
  cwd: string | undefined,
  compileCacheDir: string | undefined
): Planner.CustomWorkerSpawner =>
(env) =>
  Effect.gen(function*() {
    const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
    if (Option.isNone(spawnerOpt)) {
      return yield* Effect.fail(new Error("ChildProcessSpawner service is required to spawn worker processes"))
    }
    const spawner = spawnerOpt.value
    const parentScope = yield* Effect.scope
    const procScope = Scope.forkUnsafe(parentScope, "parallel")
    const envVars: Record<string, string> = {
      [Protocol.WORKER_ENV.PORT]: String(env.port),
      [Protocol.WORKER_ENV.TOKEN]: env.token,
      [Protocol.WORKER_ENV.ID]: String(env.workerId),
      [Protocol.WORKER_ENV.INDEX]: String(env.workerIndex),
      [Protocol.WORKER_ENV.COUNT]: String(env.workerCount),
      ...(compileCacheDir !== undefined ? { NODE_COMPILE_CACHE: compileCacheDir } : {})
    }

    const cmd = workerEntry._tag === "Config"
      ? ChildProcess.make(
        workerEntry.execPath,
        [...workerEntry.execArgv, workerEntry.binPath, "test", "--config", workerEntry.configPath, "--no-sync"],
        {
          ...(cwd !== undefined ? { cwd } : {}),
          env: envVars,
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: "2 seconds"
        }
      )
      : ChildProcess.make(
        workerEntry.execPath,
        [...workerEntry.execArgv, workerEntry.scriptPath, ...(workerEntry.args ?? [])],
        {
          ...(cwd !== undefined ? { cwd } : {}),
          env: envVars,
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: "2 seconds"
        }
      )

    const handle = yield* spawner.spawn(cmd).pipe(Effect.provideService(Scope.Scope, procScope))
    const ring: Array<string> = []

    const drainStream = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.catch(() => Stream.empty),
        Stream.runForEach((line) =>
          Effect.sync(() => {
            pushTailLine(ring, line)
          })
        ),
        Effect.forkIn(procScope, { startImmediately: true })
      )

    yield* drainStream(handle.stdout)
    yield* drainStream(handle.stderr)

    const exitDeferred = Deferred.makeUnsafe<Exit.Exit<number, unknown>>()
    yield* handle.exitCode.pipe(
      Effect.map(Number),
      Effect.exit,
      Effect.flatMap((ex) => Deferred.succeed(exitDeferred, ex)),
      Effect.asVoid,
      Effect.forkIn(procScope, { startImmediately: true })
    )

    return {
      exitCode: Deferred.await(exitDeferred).pipe(Effect.flatMap((ex) => ex)),
      stderrTail: () => [...ring],
      kill: Scope.close(procScope, Exit.void).pipe(Effect.ignore)
    } satisfies Planner.SpawnedWorkerHandle
  })

/**
 * Pure-Effect helper that opens the coordinator loopback TCP listener and
 * spawns worker processes inside Effect `Scope`s so CLI config/spec loading
 * overlaps with worker startup. Unclaimed pools are closed automatically when
 * the caller's `Scope` exits.
 *
 * @internal
 */
export const prestartWorkerPool = Effect.fnUntraced(function*(options: {
  readonly workerEntry: Runner.WorkerEntry
  readonly cwd: string | undefined
  readonly workerCount: number
}): Effect.fn.Return<
  Planner.PrestartedWorkerPool | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const callerScope = yield* Effect.scope
  yield* ChildProcessSpawner.ChildProcessSpawner
  const transport = Protocol.loadNodeSocketTransport()
  const serverScope = Scope.makeUnsafe()
  const workersProcScope = Scope.makeUnsafe()

  const listenResult = yield* Effect.result(
    transport.listen.pipe(Effect.provideService(Scope.Scope, serverScope))
  )
  if (listenResult._tag === "Failure") {
    yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore)
    yield* Scope.close(workersProcScope, Exit.void).pipe(Effect.ignore)
    return undefined
  }

  const { port, server } = listenResult.success
  const authToken = Protocol.generateAuthToken()
  const compileCacheDir = yield* prepareWorkerCompileCache
  const workerSpawner = makeRealWorkerSpawner(options.workerEntry, options.cwd, compileCacheDir)

  const spawnResults = yield* Effect.forEach(
    Array.from({ length: options.workerCount }, (_, idx) => idx),
    (idx) =>
      Effect.result(
        workerSpawner(
          {
            port,
            token: authToken,
            workerId: idx + 1,
            workerIndex: idx,
            workerCount: options.workerCount
          },
          transport
        ).pipe(Effect.provideService(Scope.Scope, workersProcScope))
      ),
    { concurrency: "unbounded" }
  )

  const handles: Array<Planner.SpawnedWorkerHandle> = []
  for (const res of spawnResults) {
    if (res._tag === "Failure") {
      yield* Scope.close(workersProcScope, Exit.void).pipe(Effect.ignore)
      yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore)
      return undefined
    }
    handles.push(res.success)
  }

  let claimed = false
  const dispose: Effect.Effect<void> = Effect.suspend(() => {
    if (claimed) return Effect.void
    claimed = true
    return Scope.close(workersProcScope, Exit.void).pipe(
      Effect.andThen(Scope.close(serverScope, Exit.void)),
      Effect.ignore
    )
  })
  const tryClaim = (expectedWorkerCount: number): boolean => {
    if (claimed || options.workerCount !== expectedWorkerCount) return false
    claimed = true
    return true
  }

  const pool: Planner.PrestartedWorkerPool = {
    workerCount: options.workerCount,
    port,
    server,
    serverScope,
    workersProcScope,
    authToken,
    handles,
    dispose,
    tryClaim
  }

  yield* Scope.addFinalizer(callerScope, dispose)

  return pool
})

/**
 * Runs a compiled `PlannedRun` across multiple worker processes (or in-memory
 * test workers) orchestrated by a single coordinator over loopback TCP.
 *
 * @internal
 */
export const executePlanMultiWorker = Effect.fnUntraced(function*<RPlatform = never>(
  plan: Planner.RunPlanInternal,
  options: Planner.RunOptionsInternal,
  plannedRun: Planner.PlannedRun,
  preIndexed?: Scheduler.IndexedPlanFixtures | undefined,
  preCompiled?: Scheduler.CompiledSchedule | undefined
): Effect.fn.Return<Reporter.RunReport, never, RPlatform | Reporter.TestReporter> {
  const reporter = yield* Reporter.TestReporter
  const emit = (event: Reporter.RunnerEvent): Effect.Effect<void> => reporter.onEvent(event)
  const onArtifact = reporter.onArtifact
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
  const preRunFailures: Array<Reporter.TestFailure> = [...plannedRun.preRunFailures]
  const teardownFailures: Array<Reporter.TestFailure> = []

  const indexed = preIndexed ?? Scheduler.indexPlanFixtures(plannedRun.plannedTests)
  const schedule = preCompiled ?? Scheduler.compileSchedule(plannedRun, indexed)
  const effectiveWorkers = Math.max(1, options.workers ?? plan.defaultWorkers)
  const actualWorkers = schedule.runnableTests.length === 0
    ? 1
    : Math.max(1, Math.min(effectiveWorkers, Math.max(1, schedule.maxParallelUnits)))

  const resultById = new Map<string, Reporter.TestResult>()
  const testById = new Map<string, Planner.PlannedTest>()
  for (const t of plannedRun.plannedTests) {
    testById.set(t.id, t)
  }

  const recordAndEmitResult = (
    result: Reporter.TestResult,
    workerId?: number | undefined
  ): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        if (resultById.has(result.id)) return Effect.void
        resultById.set(result.id, result)
        return emit({
          _tag: "TestFinished",
          result,
          ...(workerId !== undefined ? { workerId } : {})
        })
      })
    )

  const assembleReport = (): Reporter.RunReport => {
    const allResults: Array<Reporter.TestResult> = []
    for (const t of plannedRun.plannedTests) {
      const r = resultById.get(t.id)
      if (r !== undefined) allResults.push(r)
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
    return {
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
  }

  const emitSkippedOrConflict = (planned: Planner.PlannedTest): Effect.Effect<boolean> => {
    if (planned.config.skipReason !== undefined) {
      return recordAndEmitResult({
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
      }).pipe(Effect.as(false))
    }
    const clockConflict = Planner.detectClockConflict(planned.fixtures, planned.overridesById) ??
      "Clock conflict detected"
    return recordAndEmitResult({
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
    }).pipe(Effect.as(true))
  }

  const hasClockConflictBail = options.bail === true &&
    schedule.skippedOrInvalidTests.some((t) => t.config.skipReason === undefined)

  const suiteCounts = TerminalReporter.computeSuiteCounts(plannedRun.plannedTests)
  const seedMeta = options.seed !== undefined ? { seed: options.seed } : {}

  const customSpawner = yield* Planner.WorkerSpawnerRef
  const customTransport = yield* Protocol.WorkerTransportRef
  const prestartedWorkers = yield* Planner.PrestartedWorkerPoolRef

  // If no runnable tests exist or --bail immediately stops on a clock conflict, skip spawning workers
  if (schedule.runnableTests.length === 0 || hasClockConflictBail) {
    if (prestartedWorkers !== undefined) {
      yield* prestartedWorkers.dispose
    }
    yield* emit({
      _tag: "RunStarted",
      totalTests: plannedRun.totalTests,
      workers: 1,
      ...seedMeta,
      ...(suiteCounts !== undefined ? { suiteCounts } : {})
    })
    for (const planned of schedule.skippedOrInvalidTests) {
      const failedConflict = yield* emitSkippedOrConflict(planned)
      if (failedConflict && options.bail === true) break
    }
    const report = assembleReport()
    yield* emit({ _tag: "RunFinished", report })
    return report
  }

  // Validate worker spawner & TCP listener BEFORE emitting RunStarted / TestFinished
  let workerSpawner: Planner.CustomWorkerSpawner
  if (customSpawner !== undefined) {
    workerSpawner = customSpawner
  } else {
    if (options.workerEntry === undefined) {
      if (prestartedWorkers !== undefined) {
        yield* prestartedWorkers.dispose
      }
      preRunFailures.push({
        _tag: "PreRunViolation",
        phase: "pre-run",
        message:
          `Multi-worker execution (workers=${effectiveWorkers}) requires \`workerEntry\` when called programmatically via Runner.run/Runner.stream. Use \`kurogo test --workers ${effectiveWorkers}\`, \`Runner.runCli(plan)\`, or provide \`workerEntry\` in RunOptions.`
      })
      yield* emit({ _tag: "RunStarted", totalTests: plannedRun.totalTests, ...seedMeta })
      const report = assembleReport()
      yield* emit({ _tag: "RunFinished", report })
      return report
    }
    if (Option.isNone(yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner))) {
      if (prestartedWorkers !== undefined) {
        yield* prestartedWorkers.dispose
      }
      preRunFailures.push({
        _tag: "PreRunViolation",
        phase: "pre-run",
        message:
          `Multi-worker execution (workers=${effectiveWorkers}) requires \`ChildProcessSpawner\` (e.g. \`NodeServices.layer\`) to spawn worker processes.`
      })
      yield* emit({ _tag: "RunStarted", totalTests: plannedRun.totalTests, ...seedMeta })
      const report = assembleReport()
      yield* emit({ _tag: "RunFinished", report })
      return report
    }
    const compileCacheDir = yield* prepareWorkerCompileCache
    workerSpawner = makeRealWorkerSpawner(options.workerEntry, options.cwd, compileCacheDir)
  }

  const prestartedCandidate = customTransport === undefined && customSpawner === undefined
    ? prestartedWorkers
    : undefined
  const prestartedPool = prestartedCandidate !== undefined && prestartedCandidate.tryClaim(actualWorkers)
    ? prestartedCandidate
    : undefined
  if (prestartedPool === undefined && prestartedWorkers !== undefined) {
    yield* prestartedWorkers.dispose
  }

  const transport = customTransport ?? Protocol.loadNodeSocketTransport()
  const serverScope = prestartedPool !== undefined ? prestartedPool.serverScope : Scope.makeUnsafe()
  let port: number
  let server: SocketServer.SocketServer["Service"]
  if (prestartedPool !== undefined) {
    port = prestartedPool.port
    server = prestartedPool.server
  } else {
    const listenResult = yield* Effect.result(
      transport.listen.pipe(Effect.provideService(Scope.Scope, serverScope))
    )
    if (listenResult._tag === "Failure") {
      yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore)
      preRunFailures.push({
        _tag: "PreRunViolation",
        phase: "pre-run",
        message: listenResult.failure.message
      })
      yield* emit({ _tag: "RunStarted", totalTests: plannedRun.totalTests, ...seedMeta })
      const report = assembleReport()
      yield* emit({ _tag: "RunFinished", report })
      return report
    }
    port = listenResult.success.port
    server = listenResult.success.server
  }

  yield* emit({
    _tag: "RunStarted",
    totalTests: plannedRun.totalTests,
    workers: actualWorkers,
    ...seedMeta,
    ...(suiteCounts !== undefined ? { suiteCounts } : {})
  })

  for (const planned of schedule.skippedOrInvalidTests) {
    yield* emitSkippedOrConflict(planned)
  }
  const authToken = prestartedPool !== undefined ? prestartedPool.authToken : Protocol.generateAuthToken()
  const planFingerprint = Protocol.computePlanFingerprint(plannedRun.plannedTests)
  const serializedOptions = Protocol.serializeRunOptions(options)

  // Compute coordinator global & multi-tier worker teardown budgets
  const defaultBuildTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultBuildTimeout))
  const defaultTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultTeardownTimeout))
  const rootGlobalFixtures: Array<Ast.FixtureInternal> = []
  const matrixGlobalTeardownByKey = new Map<string, number>()
  const matrixOrder: Array<string> = []
  const seenMatrices = new Set<string>()
  let maxAttemptOrTestTeardownMs = defaultTeardownMs
  let maxSuiteTeardownMs = 0
  let maxMatrixWorkerTeardownMs = 0
  let maxWorkerTeardownMs = 0

  for (const t of schedule.runnableTests) {
    const testTd = Duration.toMillis(Duration.fromInputUnsafe(t.config.teardownTimeout))
    if (testTd > maxAttemptOrTestTeardownMs) maxAttemptOrTestTeardownMs = testTd
    for (const mk of t.matrixBindings) {
      if (!seenMatrices.has(mk)) {
        seenMatrices.add(mk)
        matrixOrder.push(mk)
      }
    }
    for (const f of Planner.collectAllFixtures(Planner.unwrapScopedFixtures(t.fixtures), t.overridesById)) {
      if (f.teardownTimeout !== undefined) {
        const ms = Duration.toMillis(Duration.fromInputUnsafe(f.teardownTimeout))
        if (f.tier === "attempt" || f.tier === "test") {
          if (ms > maxAttemptOrTestTeardownMs) maxAttemptOrTestTeardownMs = ms
        } else if (f.tier === "suite") {
          if (ms > maxSuiteTeardownMs) maxSuiteTeardownMs = ms
        } else if (f.tier === "worker") {
          if (t.matrixBindings.length > 0 && ms > maxMatrixWorkerTeardownMs) maxMatrixWorkerTeardownMs = ms
          if (ms > maxWorkerTeardownMs) maxWorkerTeardownMs = ms
        }
      }
    }
  }

  for (const desc of indexed.globalFixturesByKey.values()) {
    if (desc.matrixScopeKey.length > 0) {
      const prev = matrixGlobalTeardownByKey.get(desc.matrixScopeKey) ?? defaultTeardownMs
      matrixGlobalTeardownByKey.set(desc.matrixScopeKey, maxTeardownMs(prev, [desc.fixture]))
    } else {
      rootGlobalFixtures.push(desc.fixture)
    }
  }

  const globalStore = Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, rootGlobalFixtures), true)
  const matrixGlobalStores = new Map<string, Stores.TierStore>()
  for (const mk of matrixOrder) {
    matrixGlobalStores.set(
      mk,
      Stores.makeTierStore(matrixGlobalTeardownByKey.get(mk) ?? defaultTeardownMs, true)
    )
  }
  // Budget for sequential multi-tier LIFO worker shutdown (attempt/test -> suite -> matrixWorker -> worker -> global)
  const workerShutdownBudgetMs = Math.max(
    10_000,
    maxAttemptOrTestTeardownMs + maxSuiteTeardownMs + maxMatrixWorkerTeardownMs + maxWorkerTeardownMs + 5_000
  )

  // Worker session registry & dedicated coordinator lifecycle scopes
  interface WorkerSession {
    readonly workerId: number
    readonly workerIndex: number
    readonly conn: Protocol.LineConnection<Protocol.CoordinatorToWorker, Protocol.WorkerToCoordinator>
    readonly sendSafe: (msg: Protocol.CoordinatorToWorker) => Effect.Effect<boolean>
    readonly handle: Planner.SpawnedWorkerHandle
    readonly shutdownAckDeferred: Deferred.Deferred<void>
    pendingWorkRequests: number
    shutdownAcked: boolean
    alive: boolean
  }

  interface PendingWorkerSpawn {
    readonly workerId: number
    readonly workerIndex: number
    readonly handle: Planner.SpawnedWorkerHandle
    readonly readyDeferred: Deferred.Deferred<{ readonly ok: boolean; readonly error?: string | undefined }>
    connected: boolean
  }

  const workersProcScope = prestartedPool !== undefined ? prestartedPool.workersProcScope : Scope.makeUnsafe()
  const globalBuildScope = Scope.makeUnsafe()
  const lifecycleScope = Scope.makeUnsafe()
  const pendingSpawns = new Map<number, PendingWorkerSpawn>()
  const workersById = new Map<number, WorkerSession>()
  let nextWorkerId = 0
  let shuttingDown = false
  let bailed = false
  let fatalWorkerFailure = false
  let fatalWorkerMessage = "All workers terminated unexpectedly"
  let respawnCount = 0
  const maxRespawns = Math.max(4, actualWorkers * 2)

  // Multiplexed coordinator RPC endpoints with collision-free opaque monotonic serverClientId routing
  type RpcRoute =
    | { readonly _tag: "Local"; readonly localChannelId: number }
    | { readonly _tag: "Remote"; readonly workerId: number; readonly workerChannelId: number }

  interface LocalRpcReceiver {
    readonly parser: RpcSerialization.Parser
    readonly writeResponse: (localClientId: number, msg: RpcMessage.FromServerEncoded) => Effect.Effect<void>
    localClientId: number | undefined
  }

  interface CoordinatorRpcEndpoint {
    readonly writeRequest: (serverClientId: number, msg: RpcMessage.FromClientEncoded) => Effect.Effect<void>
    readonly disconnects: Queue.Queue<number>
    readonly routes: Map<number, RpcRoute>
    readonly remoteKeyToServerClientId: Map<string, number>
    readonly localChannelToServerClientId: Map<number, number>
    readonly activeServerClientsByWorker: Map<number, Set<number>>
    readonly parsersByServerClient: Map<number, RpcSerialization.Parser>
    readonly localReceivers: Map<number, LocalRpcReceiver>
    readonly makeParser: () => RpcSerialization.Parser
  }

  const rpcEndpoints = new Map<string, CoordinatorRpcEndpoint>()
  let nextRpcEndpointCounter = 0
  let nextLocalRpcChannelId = 0
  let nextServerClientId = 0

  const disconnectWorkerRpcClients = Effect.fnUntraced(function*(workerId: number) {
    for (const endpoint of rpcEndpoints.values()) {
      const clients = endpoint.activeServerClientsByWorker.get(workerId)
      if (clients !== undefined) {
        endpoint.activeServerClientsByWorker.delete(workerId)
        for (const serverClientId of clients) {
          const route = endpoint.routes.get(serverClientId)
          if (route !== undefined && route._tag === "Remote") {
            endpoint.remoteKeyToServerClientId.delete(`${route.workerId}:${route.workerChannelId}`)
          }
          endpoint.routes.delete(serverClientId)
          endpoint.parsersByServerClient.delete(serverClientId)
          yield* Queue.offer(endpoint.disconnects, serverClientId).pipe(Effect.ignore)
        }
      }
    }
  })

  // Coordinator global fixture manager (single-flight in globalBuildScope + lazy coordinator hydration)
  type CoordinatorGlobalBuilt =
    | {
      readonly _tag: "Value"
      readonly wirePayload: unknown
      readonly fixtureScope: Scope.Closeable
      readonly descriptor: Scheduler.GlobalFixtureDescriptor
      readonly store: Stores.TierStore
      readonly baseCoordinatorServices: Context.Context<unknown>
      readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
    }
    | {
      readonly _tag: "Setup"
      readonly fixtureScope: Scope.Closeable
      readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
    }
    | {
      readonly _tag: "Rpc"
      readonly endpointKey: string
      readonly fixtureScope: Scope.Closeable
      readonly descriptor: Scheduler.GlobalFixtureDescriptor
      readonly store: Stores.TierStore
      readonly baseCoordinatorServices: Context.Context<unknown>
      readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
    }
    | {
      readonly _tag: "Failed"
      readonly failure: Reporter.TestFailure
      readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
    }

  interface CoordinatorGlobalEntry {
    readonly deferred: Deferred.Deferred<CoordinatorGlobalBuilt>
    firstFailureClaimed: boolean
    hydratedDeferred?: Deferred.Deferred<Exit.Exit<Context.Context<never>, unknown>> | undefined
  }

  const globalEntries = new Map<string, CoordinatorGlobalEntry>()

  const ensureCoordinatorHydrated = (
    entry: CoordinatorGlobalEntry,
    built: Exclude<CoordinatorGlobalBuilt, { readonly _tag: "Failed" }>
  ): Effect.Effect<Context.Context<never>, unknown> =>
    Effect.suspend(() => {
      if (built._tag === "Setup") return Effect.succeed(Context.empty())
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          if (entry.hydratedDeferred !== undefined) {
            const cachedExit = yield* restore(Deferred.await(entry.hydratedDeferred))
            return yield* cachedExit
          }
          const d = Deferred.makeUnsafe<Exit.Exit<Context.Context<never>, unknown>>()
          entry.hydratedDeferred = d

          const hydrateEffect: Effect.Effect<Context.Context<never>, unknown> = (() => {
            const globalKind = built.descriptor.fixture.globalKind!
            if (built._tag === "Value" && globalKind._tag === "Value") {
              return Effect.gen(function*() {
                const jsonCodec = Schema.toCodecJson(globalKind.schema)
                const decoded = yield* Schema.decodeUnknownEffect(jsonCodec)(built.wirePayload).pipe(
                  Effect.provideContext(built.baseCoordinatorServices)
                )
                const hydratedLayer = globalKind.hydrate(decoded)
                return yield* Layer.buildWithMemoMap(
                  hydratedLayer,
                  Stores.makeBuildMemoMapForStore(built.store),
                  built.fixtureScope
                ).pipe(Effect.provideContext(built.baseCoordinatorServices))
              })
            }
            if (built._tag === "Rpc" && globalKind._tag === "Rpc") {
              return Effect.gen(function*() {
                const { RpcClient, RpcClientError, RpcSerialization } = yield* loadCoordinatorRpcModules()
                const endpoint = rpcEndpoints.get(built.endpointKey)
                if (endpoint === undefined) {
                  return yield* Effect.fail(new Error(`Coordinator RPC endpoint "${built.endpointKey}" not found`))
                }
                const localChannelId = ++nextLocalRpcChannelId
                const serialization = RpcSerialization.ndjson
                const sendParser = serialization.makeUnsafe()
                const recvParser = serialization.makeUnsafe()

                const localProtocol = yield* RpcClient.Protocol.make(
                  Effect.fnUntraced(function*(writeResponse) {
                    const receiver: LocalRpcReceiver = {
                      parser: recvParser,
                      writeResponse,
                      localClientId: undefined
                    }
                    endpoint.localReceivers.set(localChannelId, receiver)
                    yield* Scope.addFinalizer(
                      built.fixtureScope,
                      Effect.sync(() => {
                        endpoint.localReceivers.delete(localChannelId)
                        const sid = endpoint.localChannelToServerClientId.get(localChannelId)
                        if (sid !== undefined) {
                          endpoint.localChannelToServerClientId.delete(localChannelId)
                          endpoint.routes.delete(sid)
                          endpoint.parsersByServerClient.delete(sid)
                        }
                      })
                    )
                    return {
                      send: (localClientId, request) =>
                        Effect.suspend(() => {
                          receiver.localClientId = localClientId
                          const encoded = sendParser.encode(request)
                          if (encoded === undefined) return Effect.void
                          const text = Predicate.isString(encoded) ? encoded : rpcTextDecoder.decode(encoded)
                          let serverClientId = endpoint.localChannelToServerClientId.get(localChannelId)
                          if (serverClientId === undefined) {
                            serverClientId = ++nextServerClientId
                            endpoint.localChannelToServerClientId.set(localChannelId, serverClientId)
                            endpoint.routes.set(serverClientId, { _tag: "Local", localChannelId })
                          }
                          let parser = endpoint.parsersByServerClient.get(serverClientId)
                          if (parser === undefined) {
                            parser = serialization.makeUnsafe()
                            endpoint.parsersByServerClient.set(serverClientId, parser)
                          }
                          let decoded: ReadonlyArray<RpcMessage.FromClientEncoded>
                          try {
                            decoded = parser.decode(text) as ReadonlyArray<RpcMessage.FromClientEncoded>
                          } catch (cause) {
                            return Effect.fail(
                              new RpcClientError.RpcClientError({
                                reason: new RpcClientError.RpcClientDefect({
                                  message: "Coordinator local RPC frame decode failed",
                                  cause
                                })
                              })
                            )
                          }
                          return Effect.forEach(
                            decoded,
                            (frame) => endpoint.writeRequest(serverClientId, frame),
                            { discard: true }
                          ).pipe(
                            Effect.mapError((cause) =>
                              new RpcClientError.RpcClientError({
                                reason: new RpcClientError.RpcClientDefect({
                                  message: "Coordinator local RPC dispatch failed",
                                  cause
                                })
                              })
                            )
                          )
                        }),
                      supportsAck: true,
                      supportsTransferables: false,
                      codecFor: serialization.codecFor
                    }
                  })
                ).pipe(Effect.provideService(Scope.Scope, built.fixtureScope))

                const client = yield* RpcClient.make(globalKind.rpcs).pipe(
                  Effect.provideContext(
                    Context.add(
                      Context.add(built.baseCoordinatorServices, RpcClient.Protocol, localProtocol),
                      Scope.Scope,
                      built.fixtureScope
                    )
                  )
                )
                const hydratedLayer = globalKind.hydrate(client)
                return yield* Layer.buildWithMemoMap(
                  hydratedLayer,
                  Stores.makeBuildMemoMapForStore(built.store),
                  built.fixtureScope
                ).pipe(Effect.provideContext(built.baseCoordinatorServices))
              })
            }
            return Effect.succeed(Context.empty())
          })()

          const exit = yield* Effect.exit(restore(hydrateEffect))
          if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
            if (entry.hydratedDeferred === d) {
              entry.hydratedDeferred = undefined
            }
            yield* Deferred.failCause(d, exit.cause as Cause.Cause<never>)
          } else {
            yield* Deferred.succeed(d, exit)
          }
          return yield* exit
        })
      )
    })

  const buildGlobalOnCoordinator = (
    fixtureKey: string,
    ambientGlobalKeys: ReadonlyArray<string>,
    activeKeys: ReadonlySet<string> = new Set()
  ): Effect.Effect<{ readonly entry: CoordinatorGlobalEntry; readonly built: CoordinatorGlobalBuilt }> =>
    Effect.suspend(() => {
      const descriptor = indexed.globalFixturesByKey.get(fixtureKey)
      if (descriptor === undefined || descriptor.fixture.globalKind === undefined) {
        const failure: Reporter.TestFailure = {
          _tag: "FixtureBuildFailure",
          phase: "fixture-build",
          fixtureId: fixtureKey,
          tier: "global",
          message: `Unknown global fixture key "${fixtureKey}" requested by worker`
        }
        const d = Deferred.makeUnsafe<CoordinatorGlobalBuilt>()
        const built: CoordinatorGlobalBuilt = { _tag: "Failed", failure }
        Deferred.doneUnsafe(d, Exit.succeed(built))
        const entry: CoordinatorGlobalEntry = { deferred: d, firstFailureClaimed: true }
        return Effect.succeed({ entry, built })
      }

      const fixture = descriptor.fixture
      const globalKind = fixture.globalKind!
      const branchMeta = descriptor.matrixScopeKey.length > 0 ? { branch: descriptor.matrixScopeKey } : {}

      if (activeKeys.has(fixtureKey)) {
        const failure: Reporter.TestFailure = {
          _tag: "FixtureBuildFailure",
          phase: "fixture-build",
          fixtureId: fixture.id,
          tier: "global",
          message: `Circular global fixture dependency detected involving "${fixture.id}"`
        }
        const d = Deferred.makeUnsafe<CoordinatorGlobalBuilt>()
        const built: CoordinatorGlobalBuilt = { _tag: "Failed", failure }
        Deferred.doneUnsafe(d, Exit.succeed(built))
        const entry: CoordinatorGlobalEntry = { deferred: d, firstFailureClaimed: false }
        return emit({
          _tag: "FixtureFailed",
          fixtureId: fixture.id,
          tier: "global",
          durationMs: 0,
          failure,
          ...branchMeta
        }).pipe(
          Effect.as({ entry, built })
        )
      }

      const nextActive = new Set(activeKeys)
      nextActive.add(fixtureKey)

      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const existing = globalEntries.get(fixtureKey)
          if (existing !== undefined) {
            const built = yield* restore(Deferred.await(existing.deferred))
            return { entry: existing, built }
          }

          const deferred = Deferred.makeUnsafe<CoordinatorGlobalBuilt>()
          const entry: CoordinatorGlobalEntry = {
            deferred,
            firstFailureClaimed: false
          }
          globalEntries.set(fixtureKey, entry)

          const store = descriptor.matrixScopeKey.length > 0
            ? matrixGlobalStores.get(descriptor.matrixScopeKey) ?? globalStore
            : globalStore

          const buildWork = Effect.gen(function*() {
            // Resolve ambient globals first (preserving lexical shadowing), then declared upstreams
            // on top (matching stores.ts:757 where declared upstreams win over ambient services).
            let ambientContext = Context.empty()
            let upstreamContext = Context.empty()

            const resolveAndHydrateDep = Effect.fnUntraced(function*(
              depKey: string,
              depAmbient: ReadonlyArray<string>
            ): Effect.fn.Return<
              | { readonly _tag: "Ok"; readonly context: Context.Context<never> }
              | { readonly _tag: "Failed"; readonly failure: Reporter.TestFailure }
            > {
              const depRes = yield* buildGlobalOnCoordinator(depKey, depAmbient, nextActive)
              if (depRes.built._tag === "Failed") {
                if (depRes.built.failure._tag === "BlockedByFixture") {
                  return {
                    _tag: "Failed" as const,
                    failure: depRes.built.failure
                  }
                }
                const depFixtureId = indexed.globalFixturesByKey.get(depKey)?.fixture.id ?? depKey
                return {
                  _tag: "Failed" as const,
                  failure: {
                    _tag: "BlockedByFixture",
                    phase: "fixture-build",
                    fixtureId: depFixtureId,
                    message: `Blocked by failed global fixture "${depFixtureId}": ${
                      firstLineOf(depRes.built.failure.message)
                    }`
                  } satisfies Reporter.TestFailure
                }
              }
              const hydratedExit = yield* Effect.exit(ensureCoordinatorHydrated(depRes.entry, depRes.built))
              if (Exit.isFailure(hydratedExit)) {
                if (Cause.hasInterruptsOnly(hydratedExit.cause)) {
                  return yield* Effect.failCause(hydratedExit.cause as Cause.Cause<never>)
                }
                const failure: Reporter.TestFailure = {
                  _tag: "FixtureBuildFailure",
                  phase: "fixture-build",
                  fixtureId: fixture.id,
                  tier: "global",
                  message: Cause.pretty(hydratedExit.cause)
                }
                yield* emit({
                  _tag: "FixtureFailed",
                  fixtureId: fixture.id,
                  tier: "global",
                  durationMs: 0,
                  failure,
                  ...branchMeta
                })
                return { _tag: "Failed" as const, failure }
              }
              return { _tag: "Ok" as const, context: hydratedExit.value }
            })

            for (let i = 0; i < ambientGlobalKeys.length; i++) {
              const depKey = ambientGlobalKeys[i]!
              const depRes = yield* resolveAndHydrateDep(depKey, ambientGlobalKeys.slice(0, i))
              if (depRes._tag === "Failed") return depRes
              ambientContext = Context.merge(ambientContext, depRes.context)
            }

            for (const up of descriptor.upstreamKeys) {
              const depRes = yield* resolveAndHydrateDep(up.key, ambientGlobalKeys)
              if (depRes._tag === "Failed") return depRes
              upstreamContext = Context.merge(upstreamContext, depRes.context)
            }

            const depContext = Context.merge(ambientContext, upstreamContext)
            const globalAnnotations = new Map<string, string>()
            const baseCoordinatorServices = Context.add(
              Context.add(
                Context.merge(platformContext as Context.Context<unknown>, depContext),
                Fixture.WorkerInfo,
                defaultCoordinatorWorkerInfo
              ),
              Runtime.RunnerHooksRef,
              Runtime.makeFixtureAnnotationHooks(globalAnnotations)
            )
            const getCollectedAnnotations = (): ReadonlyArray<readonly [string, string]> | undefined =>
              globalAnnotations.size > 0 ? Array.from(globalAnnotations.entries()) : undefined

            const fixtureScope = Scope.forkUnsafe(store.scope, "sequential")
            const buildStartMs = liveClock.currentTimeMillisUnsafe()
            const { buildTimeoutMs, rawBuildTimeoutMs } = Stores.resolveBuildTimeoutMs(
              fixture,
              defaultBuildTimeoutMs
            )
            const buildTeardownMs = fixture.teardownTimeout !== undefined
              ? Duration.toMillis(Duration.fromInputUnsafe(fixture.teardownTimeout))
              : store.teardownBudgetMs

            const stageEffect: Effect.Effect<
              Exclude<CoordinatorGlobalBuilt, { readonly _tag: "Failed" }>,
              unknown
            > = (() => {
              switch (globalKind._tag) {
                case "Setup":
                  return globalKind.effect.pipe(
                    Effect.provideContext(Context.add(baseCoordinatorServices, Scope.Scope, fixtureScope)),
                    Effect.map(() => {
                      const annotations = getCollectedAnnotations()
                      return {
                        _tag: "Setup" as const,
                        fixtureScope,
                        ...(annotations !== undefined ? { annotations } : {})
                      }
                    })
                  )
                case "Value":
                  return Effect.gen(function*() {
                    const rawData = yield* globalKind.setup.pipe(
                      Effect.provideContext(Context.add(baseCoordinatorServices, Scope.Scope, fixtureScope))
                    )
                    const jsonCodec = Schema.toCodecJson(globalKind.schema)
                    const encoded = yield* Schema.encodeEffect(jsonCodec)(rawData).pipe(
                      Effect.provideContext(baseCoordinatorServices)
                    )
                    const wirePayload = encoded === undefined ? undefined : JSON.parse(JSON.stringify(encoded))
                    const annotations = getCollectedAnnotations()
                    return {
                      _tag: "Value" as const,
                      wirePayload,
                      fixtureScope,
                      descriptor,
                      store,
                      baseCoordinatorServices,
                      ...(annotations !== undefined ? { annotations } : {})
                    }
                  })
                case "Rpc":
                  return Effect.gen(function*() {
                    const { RpcSerialization, RpcServer } = yield* loadCoordinatorRpcModules()
                    const handlersCtx = yield* Layer.buildWithMemoMap(
                      globalKind.handlers,
                      Stores.makeBuildMemoMapForStore(store),
                      fixtureScope
                    ).pipe(Effect.provideContext(baseCoordinatorServices))

                    const coordinatorRpcEnv = Context.merge(baseCoordinatorServices, handlersCtx)
                    const endpointKey = `rpc#${++nextRpcEndpointCounter}:${fixture.id}`
                    const serialization = RpcSerialization.ndjson
                    const encodeParser = serialization.makeUnsafe()
                    const disconnects = yield* Queue.unbounded<number>()
                    const routes = new Map<number, RpcRoute>()
                    const remoteKeyToServerClientId = new Map<string, number>()
                    const localChannelToServerClientId = new Map<number, number>()
                    const activeServerClientsByWorker = new Map<number, Set<number>>()
                    const parsersByServerClient = new Map<number, RpcSerialization.Parser>()
                    const localReceivers = new Map<number, LocalRpcReceiver>()

                    yield* Scope.addFinalizer(
                      fixtureScope,
                      Effect.sync(() => {
                        rpcEndpoints.delete(endpointKey)
                        routes.clear()
                        remoteKeyToServerClientId.clear()
                        localChannelToServerClientId.clear()
                        parsersByServerClient.clear()
                        localReceivers.clear()
                      }).pipe(Effect.andThen(Queue.shutdown(disconnects)))
                    )

                    const serverProtocol = yield* RpcServer.Protocol.make(
                      Effect.fnUntraced(function*(writeRequest) {
                        rpcEndpoints.set(endpointKey, {
                          writeRequest,
                          disconnects,
                          routes,
                          remoteKeyToServerClientId,
                          localChannelToServerClientId,
                          activeServerClientsByWorker,
                          parsersByServerClient,
                          localReceivers,
                          makeParser: () => serialization.makeUnsafe()
                        })

                        return {
                          disconnects,
                          send: (serverClientId, response) =>
                            Effect.suspend(() => {
                              const route = routes.get(serverClientId)
                              if (route === undefined) return Effect.void
                              const encoded = encodeParser.encode(response)
                              if (encoded === undefined) return Effect.void
                              const text = Predicate.isString(encoded) ? encoded : rpcTextDecoder.decode(encoded)
                              if (route._tag === "Local") {
                                const receiver = localReceivers.get(route.localChannelId)
                                if (receiver === undefined) return Effect.void
                                let decoded: ReadonlyArray<RpcMessage.FromServerEncoded>
                                try {
                                  decoded = receiver.parser.decode(text) as ReadonlyArray<
                                    RpcMessage.FromServerEncoded
                                  >
                                } catch {
                                  return Effect.void
                                }
                                const targetLocalClientId = receiver.localClientId ?? 0
                                return Effect.forEach(
                                  decoded,
                                  (frame) => receiver.writeResponse(targetLocalClientId, frame),
                                  { discard: true }
                                )
                              }
                              const session = workersById.get(route.workerId)
                              if (session === undefined || !session.alive) return Effect.void
                              return session.sendSafe({
                                _tag: "RpcToClient",
                                endpointKey,
                                clientId: route.workerChannelId,
                                payload: text
                              }).pipe(Effect.asVoid)
                            }),
                          end: () => Effect.void,
                          clientIds: Effect.sync(() => new Set(routes.keys())),
                          initialMessage: Effect.succeedNone,
                          supportsAck: true,
                          supportsTransferables: false,
                          supportsSpanPropagation: false,
                          supportsNotifications: true,
                          codecFor: serialization.codecFor
                        }
                      })
                    ).pipe(Effect.provideService(Scope.Scope, fixtureScope))

                    const serverEnv = Context.add(coordinatorRpcEnv, RpcServer.Protocol, serverProtocol)
                    yield* RpcServer.make(globalKind.rpcs, { disableFatalDefects: true }).pipe(
                      Effect.updateContext((_: Context.Context<never>) => serverEnv),
                      Effect.forkIn(fixtureScope, { startImmediately: true })
                    )

                    const annotations = getCollectedAnnotations()
                    return {
                      _tag: "Rpc" as const,
                      endpointKey,
                      fixtureScope,
                      descriptor,
                      store,
                      baseCoordinatorServices,
                      ...(annotations !== undefined ? { annotations } : {})
                    }
                  })
              }
            })()

            let timedOut = false
            const buildExit = yield* (
              buildTimeoutMs !== undefined
                ? Effect.uninterruptibleMask((restoreBuild) =>
                  Effect.gen(function*() {
                    const buildFiber = yield* Effect.forkDetach(Effect.exit(stageEffect))
                    const race = yield* restoreBuild(
                      Effect.raceFirst(
                        Effect.map(Fiber.join(buildFiber), (ex) => ({ _tag: "Done" as const, exit: ex })),
                        Effect.map(
                          liveClock.sleep(Duration.millis(buildTimeoutMs)),
                          () => ({ _tag: "Timeout" as const })
                        )
                      )
                    ).pipe(
                      Effect.onInterrupt(() =>
                        Stores.interruptWithLiveTimeout(buildFiber, buildTeardownMs).pipe(
                          Effect.andThen(
                            Stores.closeScopeWithLiveTimeout(
                              fixtureScope,
                              Exit.interrupt(0),
                              buildTeardownMs
                            ).pipe(Effect.asVoid)
                          )
                        )
                      )
                    )
                    if (race._tag === "Timeout") {
                      timedOut = true
                      yield* Stores.interruptWithLiveTimeout(buildFiber, buildTeardownMs)
                      return Exit.fail(undefined)
                    }
                    return race.exit
                  })
                )
                : Effect.exit(stageEffect)
            )

            const buildDurationMs = Math.max(0, liveClock.currentTimeMillisUnsafe() - buildStartMs)

            if (timedOut) {
              yield* Stores.closeScopeWithLiveTimeout(fixtureScope, Exit.fail("timeout"), buildTeardownMs)
              const failure: Reporter.TestFailure = {
                _tag: "FixtureBuildFailure",
                phase: "fixture-build",
                fixtureId: fixture.id,
                tier: "global",
                message: `Fixture "${fixture.id}" build timed out after ${rawBuildTimeoutMs}ms`
              }
              yield* emit({
                _tag: "FixtureFailed",
                fixtureId: fixture.id,
                tier: "global",
                durationMs: buildDurationMs,
                failure,
                ...branchMeta
              })
              const annotations = getCollectedAnnotations()
              return {
                _tag: "Failed" as const,
                failure,
                ...(annotations !== undefined ? { annotations } : {})
              }
            }

            if (Exit.isFailure(buildExit)) {
              yield* Stores.closeScopeWithLiveTimeout(fixtureScope, buildExit, buildTeardownMs)
              if (Cause.hasInterruptsOnly(buildExit.cause)) {
                return yield* Effect.failCause(buildExit.cause as Cause.Cause<never>)
              }
              const failure: Reporter.TestFailure = {
                _tag: "FixtureBuildFailure",
                phase: "fixture-build",
                fixtureId: fixture.id,
                tier: "global",
                message: Cause.pretty(buildExit.cause)
              }
              yield* emit({
                _tag: "FixtureFailed",
                fixtureId: fixture.id,
                tier: "global",
                durationMs: buildDurationMs,
                failure,
                ...branchMeta
              })
              const annotations = getCollectedAnnotations()
              return {
                _tag: "Failed" as const,
                failure,
                ...(annotations !== undefined ? { annotations } : {})
              }
            }

            yield* emit({
              _tag: "FixtureBuilt",
              fixtureId: fixture.id,
              tier: "global",
              durationMs: buildDurationMs,
              ...branchMeta
            })

            return buildExit.value
          })

          // Run single-flight build in coordinator's globalBuildScope (independent of any worker's
          // connScope) so a worker crash never aborts a shared global build awaited by other workers.
          yield* Effect.forkIn(
            Effect.exit(buildWork).pipe(
              Effect.flatMap((workExit) => {
                if (Exit.isFailure(workExit)) {
                  if (Cause.hasInterruptsOnly(workExit.cause)) {
                    globalEntries.delete(fixtureKey)
                    return Deferred.failCause(deferred, workExit.cause).pipe(Effect.asVoid)
                  }
                  const failure: Reporter.TestFailure = {
                    _tag: "FixtureBuildFailure",
                    phase: "fixture-build",
                    fixtureId: fixture.id,
                    tier: "global",
                    message: Cause.pretty(workExit.cause)
                  }
                  return Deferred.succeed(deferred, { _tag: "Failed", failure }).pipe(Effect.asVoid)
                }
                return Deferred.succeed(deferred, workExit.value).pipe(Effect.asVoid)
              })
            ),
            globalBuildScope,
            { startImmediately: true }
          )

          const built = yield* restore(Deferred.await(deferred))
          return { entry, built }
        })
      )
    })

  const acquireGlobalForWorker = Effect.fnUntraced(function*(
    fixtureKey: string,
    ambientGlobalKeys: ReadonlyArray<string>
  ): Effect.fn.Return<Protocol.GlobalAcquireOutcome> {
    const exit = yield* Effect.exit(buildGlobalOnCoordinator(fixtureKey, ambientGlobalKeys))
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
      }
      const desc = indexed.globalFixturesByKey.get(fixtureKey)
      return {
        _tag: "Failed",
        failure: {
          _tag: "FixtureBuildFailure",
          phase: "fixture-build",
          fixtureId: desc?.fixture.id ?? fixtureKey,
          tier: "global",
          message: Cause.pretty(exit.cause)
        },
        blocked: true
      }
    }
    const { built, entry } = exit.value
    switch (built._tag) {
      case "Value":
        return {
          _tag: "Value",
          payload: built.wirePayload,
          ...(built.annotations !== undefined ? { annotations: built.annotations } : {})
        }
      case "Setup":
        return {
          _tag: "Setup",
          ...(built.annotations !== undefined ? { annotations: built.annotations } : {})
        }
      case "Rpc":
        return {
          _tag: "Rpc",
          endpointKey: built.endpointKey,
          ...(built.annotations !== undefined ? { annotations: built.annotations } : {})
        }
      case "Failed": {
        const failedAnns = built.annotations !== undefined ? { annotations: built.annotations } : {}
        if (!entry.firstFailureClaimed) {
          entry.firstFailureClaimed = true
          return { _tag: "Failed", failure: built.failure, blocked: true, ...failedAnns }
        }
        if (built.failure._tag === "BlockedByFixture") {
          return { _tag: "Failed", failure: built.failure, blocked: true, ...failedAnns }
        }
        const desc = indexed.globalFixturesByKey.get(fixtureKey)
        const fixtureId = desc?.fixture.id ?? fixtureKey
        return {
          _tag: "Failed",
          failure: {
            _tag: "BlockedByFixture",
            phase: "fixture-build",
            fixtureId,
            message: `Blocked by failed global fixture "${fixtureId}": ${firstLineOf(built.failure.message)}`
          },
          blocked: true,
          ...failedAnns
        }
      }
    }
  })

  // Cross-worker permit manager with cancellation tracking for pending acquires
  const permitSemaphores = new Map<string, Semaphore.Semaphore>()
  for (const [key, limit] of schedule.crossWorkerPermitKeys) {
    permitSemaphores.set(key, Semaphore.makeUnsafe(Math.max(1, limit)))
  }
  interface PendingPermitAcquire {
    cancelled: boolean
    fiber?: Fiber.Fiber<void, never> | undefined
  }
  const heldPermitsByWorker = new Map<number, Map<number, ReadonlyArray<string>>>()
  const pendingPermitAcquires = new Map<number, Map<number, PendingPermitAcquire>>()

  const releaseKeys = Effect.fnUntraced(function*(keys: ReadonlyArray<string>) {
    for (let i = keys.length - 1; i >= 0; i--) {
      const sem = permitSemaphores.get(keys[i]!)
      if (sem !== undefined) {
        yield* sem.release(1)
      }
    }
  })

  const releasePermitsForWorker = Effect.fnUntraced(function*(workerId: number, reqId: number) {
    const pendingMap = pendingPermitAcquires.get(workerId)
    const pendingEntry = pendingMap?.get(reqId)
    if (pendingEntry !== undefined) {
      pendingEntry.cancelled = true
      pendingMap!.delete(reqId)
      if (pendingMap!.size === 0) pendingPermitAcquires.delete(workerId)
      if (pendingEntry.fiber !== undefined) {
        yield* Fiber.interrupt(pendingEntry.fiber).pipe(Effect.ignore)
      }
    }
    const workerMap = heldPermitsByWorker.get(workerId)
    if (workerMap === undefined) return
    const keys = workerMap.get(reqId)
    if (keys === undefined) return
    workerMap.delete(reqId)
    if (workerMap.size === 0) heldPermitsByWorker.delete(workerId)
    yield* releaseKeys(keys)
  })

  const releaseAllPermitsForWorker = Effect.fnUntraced(function*(workerId: number) {
    const pendingMap = pendingPermitAcquires.get(workerId)
    if (pendingMap !== undefined) {
      pendingPermitAcquires.delete(workerId)
      for (const entry of pendingMap.values()) {
        entry.cancelled = true
        if (entry.fiber !== undefined) {
          yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore)
        }
      }
    }
    const workerMap = heldPermitsByWorker.get(workerId)
    if (workerMap === undefined) return
    heldPermitsByWorker.delete(workerId)
    for (const keys of workerMap.values()) {
      yield* releaseKeys(keys)
    }
  })

  const acquirePermitsForWorker = Effect.fnUntraced(function*(
    session: WorkerSession,
    reqId: number,
    rawKeys: ReadonlyArray<string>,
    pendingEntry: PendingPermitAcquire
  ) {
    const sortedKeys = Array.from(new Set(rawKeys)).filter((k) => permitSemaphores.has(k)).sort()
    const acquired: Array<string> = []
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        for (const key of sortedKeys) {
          const sem = permitSemaphores.get(key)!
          yield* restore(sem.take(1)).pipe(
            Effect.onInterrupt(() => {
              const toRelease = acquired.splice(0, acquired.length)
              return releaseKeys(toRelease)
            })
          )
          acquired.push(key)
        }
        const pendingMap = pendingPermitAcquires.get(session.workerId)
        if (pendingMap !== undefined) {
          pendingMap.delete(reqId)
          if (pendingMap.size === 0) pendingPermitAcquires.delete(session.workerId)
        }
        if (pendingEntry.cancelled || !session.alive || shuttingDown) {
          yield* releaseKeys(acquired)
          return
        }
        let workerMap = heldPermitsByWorker.get(session.workerId)
        if (workerMap === undefined) {
          workerMap = new Map()
          heldPermitsByWorker.set(session.workerId, workerMap)
        }
        workerMap.set(reqId, sortedKeys)
        const sent = yield* session.sendSafe({ _tag: "PermitsGranted", reqId })
        if (!sent) {
          yield* releasePermitsForWorker(session.workerId, reqId)
        }
      })
    )
  })

  // Shared scope (MatrixBranch + outer Suite enclosing a matrix) refcounting & strict sequential LIFO release barriers
  const sharedBindingId = (item: Planner.SharedBinding): string => `${item._tag}:${item.key}`
  const sharedRemainingUnits = new Map<string, number>()
  for (const unit of schedule.allUnits) {
    for (const item of unit.coordinatedSharedOrder) {
      const id = sharedBindingId(item)
      sharedRemainingUnits.set(id, (sharedRemainingUnits.get(id) ?? 0) + 1)
    }
  }
  const releasedSharedIds = new Set<string>()
  let sharedReleaseReqCounter = 0

  interface SharedReleaseBarrier {
    readonly pendingWorkerIds: Set<number>
    readonly done: Deferred.Deferred<void>
  }
  const activeSharedBarriers = new Map<number, SharedReleaseBarrier>()
  const activeSharedReleaseTasks = new Set<Deferred.Deferred<void>>()

  const completeWorkerOnSharedBarriers = (workerId: number): Effect.Effect<void> =>
    Effect.forEach(
      Array.from(activeSharedBarriers.values()),
      (barrier) => {
        barrier.pendingWorkerIds.delete(workerId)
        return barrier.pendingWorkerIds.size === 0
          ? Deferred.succeed(barrier.done, undefined).pipe(Effect.asVoid)
          : Effect.void
      },
      { discard: true }
    )

  const broadcastAndAwaitBarrier = Effect.fnUntraced(function*(
    label: string,
    makeMsg: (reqId: number) => Protocol.CoordinatorToWorker
  ) {
    const reqId = ++sharedReleaseReqCounter
    const pendingWorkerIds = new Set<number>()
    const liveSessions = Array.from(workersById.values()).filter((w) => w.alive)
    for (const w of liveSessions) pendingWorkerIds.add(w.workerId)
    if (pendingWorkerIds.size === 0) return

    const done = Deferred.makeUnsafe<void>()
    activeSharedBarriers.set(reqId, { pendingWorkerIds, done })
    for (const w of liveSessions) {
      const sent = yield* w.sendSafe(makeMsg(reqId))
      if (!sent) {
        pendingWorkerIds.delete(w.workerId)
      }
    }
    if (pendingWorkerIds.size > 0) {
      const completed = yield* Effect.raceFirst(
        Effect.as(Deferred.await(done), true),
        Effect.as(liveClock.sleep(Duration.millis(workerShutdownBudgetMs)), false)
      )
      if (!completed) {
        teardownFailures.push({
          _tag: "TeardownFailure",
          phase: "fixture-teardown",
          fixtureId: label,
          timedOut: true,
          message: `Timed out after ${workerShutdownBudgetMs}ms waiting for workers to release "${label}"`
        })
      }
    }
    activeSharedBarriers.delete(reqId)
  })

  const releaseSharedChain = Effect.fnUntraced(function*(
    items: ReadonlyArray<Planner.SharedBinding>
  ) {
    for (const item of items) {
      if (item._tag === "MatrixBranch") {
        const matrixKey = item.key
        yield* broadcastAndAwaitBarrier(`${matrixKey}:worker`, (reqId) => ({
          _tag: "ReleaseMatrix",
          reqId,
          matrixKey
        }))
        // Close coordinator matrix global store strictly AFTER all live workers released theirs
        const store = matrixGlobalStores.get(matrixKey)
        if (store !== undefined) {
          matrixGlobalStores.delete(matrixKey)
          const td = yield* Stores.closeScopeWithLiveTimeout(
            store.scope,
            Exit.void,
            store.teardownBudgetMs,
            `${matrixKey}:global`
          )
          if (td !== undefined) teardownFailures.push(td)
        }
      } else {
        const suiteKey = item.key
        yield* broadcastAndAwaitBarrier(item.fixtureId, (reqId) => ({
          _tag: "ReleaseSuite",
          reqId,
          suiteKey
        }))
      }
    }
  })

  // Per-batch work-stealing state (supports concurrent ParallelPhases & pinned worker affinity)
  interface BatchTracker {
    remainingUnits: number
    readonly doneDeferred: Deferred.Deferred<void>
    readonly releaseTasks: Set<Deferred.Deferred<void>>
  }

  interface QueuedWorkItem {
    readonly unit: Scheduler.WorkUnit
    readonly batch: BatchTracker
  }

  interface InFlightUnit {
    readonly unit: Scheduler.WorkUnit
    readonly batch: BatchTracker
    readonly startedTests: Set<string>
  }

  let nextReplacementUnitId = schedule.allUnits.length + 1000
  const pendingUnits: Array<QueuedWorkItem> = []
  const readyWorkers: Array<WorkerSession> = []
  const inFlightUnitsByWorker = new Map<number, Map<number, InFlightUnit>>()
  const pinnedWorkerByGroup = new Map<string, number>()
  const unitPreStartCrashCounts = new Map<string, number>()

  const totalInFlightUnits = (): number => {
    let count = 0
    for (const m of inFlightUnitsByWorker.values()) count += m.size
    return count
  }

  const resolveBatchIfDone = (batch: BatchTracker): Effect.Effect<void> =>
    batch.remainingUnits <= 0
      ? Deferred.succeed(batch.doneDeferred, undefined).pipe(Effect.asVoid)
      : Effect.void

  const decrementSharedForUnit = Effect.fnUntraced(function*(
    unit: Scheduler.WorkUnit,
    batch: BatchTracker
  ) {
    // Collect all shared scopes reaching 0 in exact reverse lexical order (innermost -> outermost)
    // and execute them sequentially in ONE chain so nested matrices & enclosing suites preserve strict LIFO.
    const toRelease: Array<Planner.SharedBinding> = []
    for (let i = unit.coordinatedSharedOrder.length - 1; i >= 0; i--) {
      const item = unit.coordinatedSharedOrder[i]!
      const id = sharedBindingId(item)
      const nextCount = (sharedRemainingUnits.get(id) ?? 1) - 1
      sharedRemainingUnits.set(id, nextCount)
      if (nextCount <= 0 && !releasedSharedIds.has(id)) {
        releasedSharedIds.add(id)
        toRelease.push(item)
      }
    }
    if (toRelease.length === 0) return

    const taskDone = Deferred.makeUnsafe<void>()
    activeSharedReleaseTasks.add(taskDone)
    batch.releaseTasks.add(taskDone)
    yield* Effect.forkIn(
      releaseSharedChain(toRelease).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeSharedReleaseTasks.delete(taskDone)
          }).pipe(Effect.andThen(Deferred.succeed(taskDone, undefined)))
        )
      ),
      lifecycleScope,
      { startImmediately: true }
    )
  })

  const synthesizeCrashResult = (
    testId: string,
    message: string,
    workerId?: number | undefined
  ): Effect.Effect<void> => {
    const planned = testById.get(testId)
    if (planned === undefined) return Effect.void
    return recordAndEmitResult(
      {
        id: planned.id,
        path: [...planned.path],
        name: planned.name,
        tags: [...planned.config.tags],
        site: planned.site,
        status: "failed",
        attempts: 1,
        durationMs: 0,
        assertionCount: 0,
        failure: {
          _tag: "DefectFailure",
          phase: "execution",
          message
        },
        steps: [],
        artifacts: [],
        ...(workerId !== undefined ? { workerId } : {})
      },
      workerId
    )
  }

  const triggerGlobalBail = Effect.fnUntraced(function*() {
    if (bailed) return
    bailed = true
    for (const w of workersById.values()) {
      if (w.alive) {
        yield* w.sendSafe({ _tag: "Bail" })
      }
    }
    const dropped = pendingUnits.splice(0, pendingUnits.length)
    for (const item of dropped) {
      item.batch.remainingUnits = Math.max(0, item.batch.remainingUnits - 1)
      yield* decrementSharedForUnit(item.unit, item.batch)
      yield* resolveBatchIfDone(item.batch)
    }
  })

  const hasLiveOrPendingWorkers = (): boolean => {
    for (const w of workersById.values()) {
      if (w.alive) return true
    }
    return pendingSpawns.size > 0
  }

  const failPendingUnitsOnFatalLoss = Effect.fnUntraced(function*(message: string) {
    fatalWorkerFailure = true
    fatalWorkerMessage = message
    const dropped = pendingUnits.splice(0, pendingUnits.length)
    for (const item of dropped) {
      for (const testId of item.unit.testIds) {
        yield* synthesizeCrashResult(testId, message)
      }
      item.batch.remainingUnits = Math.max(0, item.batch.remainingUnits - 1)
      yield* decrementSharedForUnit(item.unit, item.batch)
      yield* resolveBatchIfDone(item.batch)
    }
  })

  const findNextUnitIndexForWorker = (workerId: number): number => {
    for (let i = 0; i < pendingUnits.length; i++) {
      const pinKey = pendingUnits[i]!.unit.pinnedGroupKey
      if (pinKey === undefined) return i
      const ownerId = pinnedWorkerByGroup.get(pinKey)
      if (ownerId === undefined || ownerId === workerId) return i
      // Clear stale pin if previous owner is no longer alive
      if (!workersById.has(ownerId)) {
        pinnedWorkerByGroup.delete(pinKey)
        return i
      }
    }
    return -1
  }

  const dispatchWork = Effect.fnUntraced(function*() {
    while (readyWorkers.length > 0 && pendingUnits.length > 0) {
      if (shuttingDown || bailed) break
      // Drop dead or satisfied worker entries first
      for (let i = readyWorkers.length - 1; i >= 0; i--) {
        const s = readyWorkers[i]!
        if (!s.alive || s.pendingWorkRequests <= 0) {
          readyWorkers.splice(i, 1)
        }
      }
      // Prefer the eligible ready worker with the fewest currently in-flight units
      // (breaking ties by queue order) so top-priority units fan out across all workers
      // before any worker receives a second pipelined unit.
      let chosenIdx = -1
      let chosenUnitIdx = -1
      let chosenInFlight = Number.POSITIVE_INFINITY
      for (let i = 0; i < readyWorkers.length; i++) {
        const candidate = readyWorkers[i]!
        const inFlight = inFlightUnitsByWorker.get(candidate.workerId)?.size ?? 0
        if (inFlight >= chosenInFlight) continue
        const uIdx = findNextUnitIndexForWorker(candidate.workerId)
        if (uIdx !== -1) {
          chosenIdx = i
          chosenUnitIdx = uIdx
          chosenInFlight = inFlight
          if (inFlight === 0) break
        }
      }
      if (chosenIdx === -1) break
      const session = readyWorkers.splice(chosenIdx, 1)[0]!
      const unitIdx = chosenUnitIdx
      session.pendingWorkRequests -= 1
      if (session.pendingWorkRequests > 0) {
        // Rotate to the back for round-robin tie-breaking among equal in-flight counts
        readyWorkers.push(session)
      }
      const queued = pendingUnits.splice(unitIdx, 1)[0]!
      if (queued.unit.pinnedGroupKey !== undefined) {
        pinnedWorkerByGroup.set(queued.unit.pinnedGroupKey, session.workerId)
      }
      let workerUnits = inFlightUnitsByWorker.get(session.workerId)
      if (workerUnits === undefined) {
        workerUnits = new Map()
        inFlightUnitsByWorker.set(session.workerId, workerUnits)
      }
      workerUnits.set(queued.unit.unitId, {
        unit: queued.unit,
        batch: queued.batch,
        startedTests: new Set()
      })
      const sent = yield* session.sendSafe({
        _tag: "AssignUnit",
        unitId: queued.unit.unitId,
        testIds: queued.unit.testIds,
        suiteKeysToClose: queued.unit.suiteKeysToClose
      })
      if (!sent) {
        // Guard against double-requeue: only restore if handleWorkerCrash has not already handled this unit
        const map = inFlightUnitsByWorker.get(session.workerId)
        const currentInFlight = map?.get(queued.unit.unitId)
        if (currentInFlight !== undefined && currentInFlight.unit === queued.unit) {
          map!.delete(queued.unit.unitId)
          if (map!.size === 0) inFlightUnitsByWorker.delete(session.workerId)
          pendingUnits.unshift(queued)
        }
        if (!hasLiveOrPendingWorkers() && pendingUnits.length > 0) {
          yield* failPendingUnitsOnFatalLoss(fatalWorkerMessage)
        }
      }
    }
  })

  const spawnWorker = (workerIndex: number, isRespawn = false): Effect.Effect<PendingWorkerSpawn, Error> =>
    Effect.gen(function*() {
      const preClaimed = !isRespawn && prestartedPool !== undefined
        ? prestartedPool.handles[workerIndex]
        : undefined
      const workerId = preClaimed !== undefined
        ? (nextWorkerId = Math.max(nextWorkerId, workerIndex + 1), workerIndex + 1)
        : ++nextWorkerId
      const readyDeferred = Deferred.makeUnsafe<{ readonly ok: boolean; readonly error?: string | undefined }>()
      const env: Protocol.WorkerEnvConfig = {
        port,
        token: authToken,
        workerId,
        workerIndex,
        workerCount: actualWorkers
      }

      const handle = preClaimed !== undefined
        ? preClaimed
        : yield* workerSpawner(env, transport).pipe(
          Effect.provideService(Scope.Scope, workersProcScope),
          Effect.mapError((cause) =>
            new Error(
              `Failed to spawn worker #${workerId}: ${cause instanceof Error ? cause.message : String(cause)}`
            )
          )
        )

      const pending: PendingWorkerSpawn = {
        workerId,
        workerIndex,
        handle,
        readyDeferred,
        connected: false
      }
      pendingSpawns.set(workerId, pending)

      // Watch for worker exiting before ever completing TCP handshake
      yield* handle.exitCode.pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.gen(function*() {
            if (pending.connected || shuttingDown) return
            pendingSpawns.delete(workerId)
            const code = Exit.isSuccess(exit) ? exit.value : undefined
            const tail = handle.stderrTail()
            const tailPart = tail.length > 0 ? `\nStderr:\n${tail.map((l) => `  ${l}`).join("\n")}` : ""
            const errMsg = `Worker #${workerId} exited before connecting${
              code !== undefined ? ` (exitCode=${code})` : ""
            }${tailPart}`
            yield* Deferred.succeed(readyDeferred, { ok: false, error: errMsg })
            if (!hasLiveOrPendingWorkers() && pendingUnits.length > 0) {
              yield* failPendingUnitsOnFatalLoss(errMsg)
            }
          })
        ),
        Effect.forkIn(serverScope, { startImmediately: true })
      )

      // Monitor respawned workers with a boot timeout and Ready { ok: false } handling
      if (isRespawn) {
        yield* Effect.forkIn(
          Effect.gen(function*() {
            const res = yield* Effect.raceFirst(
              Deferred.await(readyDeferred),
              liveClock.sleep(Duration.millis(WORKER_BOOT_TIMEOUT_MS)).pipe(
                Effect.as({
                  ok: false,
                  error:
                    `Respawned worker #${workerId} timed out after ${WORKER_BOOT_TIMEOUT_MS}ms waiting for handshake`
                })
              )
            )
            if (shuttingDown || res.ok) return
            pendingSpawns.delete(workerId)
            const session = workersById.get(workerId)
            if (session !== undefined) {
              session.alive = false
              workersById.delete(workerId)
            }
            yield* handle.kill
            const errMsg = res.error ?? `Respawned worker #${workerId} failed handshake`
            if (!shuttingDown && !bailed && pendingUnits.length > 0) {
              if (respawnCount < maxRespawns) {
                respawnCount += 1
                const retryRes = yield* Effect.result(spawnWorker(workerIndex, true))
                if (retryRes._tag === "Failure" && !hasLiveOrPendingWorkers()) {
                  yield* failPendingUnitsOnFatalLoss(`${errMsg}\nRespawn failed: ${retryRes.failure.message}`)
                }
              } else if (!hasLiveOrPendingWorkers()) {
                yield* failPendingUnitsOnFatalLoss(errMsg)
              }
            }
          }),
          serverScope,
          { startImmediately: true }
        )
      }

      return pending
    })

  const handleWorkerCrash = Effect.fnUntraced(function*(session: WorkerSession) {
    if (!session.alive) return
    session.alive = false
    workersById.delete(session.workerId)
    session.pendingWorkRequests = 0
    const readyIdx = readyWorkers.indexOf(session)
    if (readyIdx >= 0) readyWorkers.splice(readyIdx, 1)

    for (const [pinKey, ownerId] of pinnedWorkerByGroup) {
      if (ownerId === session.workerId) {
        pinnedWorkerByGroup.delete(pinKey)
      }
    }

    yield* releaseAllPermitsForWorker(session.workerId)
    yield* disconnectWorkerRpcClients(session.workerId)
    yield* completeWorkerOnSharedBarriers(session.workerId)

    if (shuttingDown) {
      if (!session.shutdownAcked) {
        const exitOpt = yield* Effect.raceFirst(
          session.handle.exitCode.pipe(
            Effect.map((code) => Option.some(code)),
            Effect.catch(() => Effect.succeed(Option.none<number>()))
          ),
          liveClock.sleep(Duration.millis(WORKER_CRASH_EXIT_GRACE_MS)).pipe(Effect.as(Option.none<number>()))
        )
        const exitCode = Option.getOrUndefined(exitOpt)
        const tail = session.handle.stderrTail()
        const tailPart = tail.length > 0 ? `\nStderr:\n${tail.map((l) => `  ${l}`).join("\n")}` : ""
        teardownFailures.push({
          _tag: "TeardownFailure",
          phase: "teardown",
          timedOut: false,
          message: `Worker #${session.workerId} terminated unexpectedly during shutdown${
            exitCode !== undefined ? ` (exitCode=${exitCode})` : ""
          }${tailPart}`
        })
        yield* session.handle.kill
      }
      yield* Deferred.succeed(session.shutdownAckDeferred, undefined)
      return
    }

    // Brief grace wait so OS exit code and final stderr lines settle before reporting crash
    const exitOpt = yield* Effect.raceFirst(
      session.handle.exitCode.pipe(
        Effect.map((code) => Option.some(code)),
        Effect.catch(() => Effect.succeed(Option.none<number>()))
      ),
      liveClock.sleep(Duration.millis(WORKER_CRASH_EXIT_GRACE_MS)).pipe(Effect.as(Option.none<number>()))
    )
    // Kill the disconnected worker process so a rogue process never overlaps with its replacement
    yield* session.handle.kill

    if (shuttingDown) {
      yield* Deferred.succeed(session.shutdownAckDeferred, undefined)
      return
    }

    const exitCode = Option.getOrUndefined(exitOpt)
    const tail = session.handle.stderrTail()
    const tailPart = tail.length > 0 ? `\nStderr:\n${tail.map((l) => `  ${l}`).join("\n")}` : ""
    const crashMsg = `Worker #${session.workerId} exited unexpectedly${
      exitCode !== undefined ? ` (exitCode=${exitCode})` : ""
    }${tailPart}`

    const workerInFlightMap = inFlightUnitsByWorker.get(session.workerId)
    inFlightUnitsByWorker.delete(session.workerId)

    let needsReplacement = false
    if (workerInFlightMap !== undefined) {
      for (const inFlight of workerInFlightMap.values()) {
        const unstartedIds: Array<string> = []
        let hitFailure = false
        for (const testId of inFlight.unit.testIds) {
          if (resultById.has(testId)) continue
          if (inFlight.startedTests.has(testId)) {
            yield* synthesizeCrashResult(testId, crashMsg, session.workerId)
            hitFailure = true
          } else {
            unstartedIds.push(testId)
          }
        }

        if (hitFailure && options.bail === true) {
          yield* triggerGlobalBail()
        }

        if (unstartedIds.length > 0 && !bailed) {
          const firstUnstarted = unstartedIds[0]!
          const priorPreStartCrashes = inFlight.startedTests.size === 0
            ? (unitPreStartCrashCounts.get(firstUnstarted) ?? 0)
            : 0
          const canRequeue = (inFlight.startedTests.size > 0 || priorPreStartCrashes < 1) &&
            (hasLiveOrPendingWorkers() || respawnCount < maxRespawns)

          if (canRequeue) {
            if (inFlight.startedTests.size === 0) {
              unitPreStartCrashCounts.set(firstUnstarted, priorPreStartCrashes + 1)
            }
            pendingUnits.unshift({
              unit: {
                unitId: ++nextReplacementUnitId,
                testIds: unstartedIds,
                suiteKeysToClose: inFlight.unit.suiteKeysToClose,
                coordinatedSharedOrder: inFlight.unit.coordinatedSharedOrder,
                ...(inFlight.unit.pinnedGroupKey !== undefined
                  ? { pinnedGroupKey: inFlight.unit.pinnedGroupKey }
                  : {})
              },
              batch: inFlight.batch
            })
            needsReplacement = true
          } else {
            for (const testId of unstartedIds) {
              yield* synthesizeCrashResult(testId, crashMsg, session.workerId)
            }
            if (options.bail === true) {
              yield* triggerGlobalBail()
            }
            inFlight.batch.remainingUnits = Math.max(0, inFlight.batch.remainingUnits - 1)
            yield* decrementSharedForUnit(inFlight.unit, inFlight.batch)
            yield* resolveBatchIfDone(inFlight.batch)
          }
        } else {
          inFlight.batch.remainingUnits = Math.max(0, inFlight.batch.remainingUnits - 1)
          yield* decrementSharedForUnit(inFlight.unit, inFlight.batch)
          yield* resolveBatchIfDone(inFlight.batch)
        }
      }
    }

    if (
      !shuttingDown && !bailed && respawnCount < maxRespawns &&
      (needsReplacement || pendingUnits.length > 0 || totalInFlightUnits() > 0)
    ) {
      respawnCount += 1
      const respawnRes = yield* Effect.result(spawnWorker(session.workerIndex, true))
      if (respawnRes._tag === "Failure" && !hasLiveOrPendingWorkers()) {
        yield* failPendingUnitsOnFatalLoss(`${crashMsg}\nRespawn failed: ${respawnRes.failure.message}`)
      }
    } else if (!hasLiveOrPendingWorkers() && pendingUnits.length > 0) {
      yield* failPendingUnitsOnFatalLoss(crashMsg)
    }

    yield* dispatchWork()
  })

  // SocketServer connection handler
  const handleConnection = (socket: Socket.Socket): Effect.Effect<void> =>
    Effect.scoped(
      Effect.gen(function*() {
        const connScope = yield* Effect.scope
        const conn = yield* Protocol.makeLineConnection(
          socket,
          Protocol.encodeCoordinatorMsg,
          Protocol.decodeWorkerMsg
        )
        const sendSafe = (msg: Protocol.CoordinatorToWorker): Effect.Effect<boolean> =>
          conn.send(msg).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false))
          )

        let authedSession: WorkerSession | undefined = undefined
        let pendingSpawn: PendingWorkerSpawn | undefined = undefined
        const rejectDeferred = Deferred.makeUnsafe<void>()

        const onMessage = Effect.fnUntraced(function*(msg: Protocol.WorkerToCoordinator) {
          if (authedSession === undefined) {
            if (shuttingDown || msg._tag !== "Auth" || msg.token !== authToken) {
              yield* Deferred.succeed(rejectDeferred, undefined)
              return
            }
            pendingSpawn = pendingSpawns.get(msg.workerId)
            if (pendingSpawn === undefined) {
              yield* Deferred.succeed(rejectDeferred, undefined)
              return
            }
            pendingSpawn.connected = true
            pendingSpawns.delete(msg.workerId)

            const session: WorkerSession = {
              workerId: msg.workerId,
              workerIndex: msg.workerIndex,
              conn,
              sendSafe,
              handle: pendingSpawn.handle,
              shutdownAckDeferred: Deferred.makeUnsafe<void>(),
              pendingWorkRequests: 0,
              shutdownAcked: false,
              alive: true
            }
            authedSession = session
            workersById.set(msg.workerId, session)

            yield* sendSafe({
              _tag: "Init",
              options: serializedOptions,
              planFingerprint,
              totalTests: plannedRun.totalTests,
              crossWorkerPermitKeys: Array.from(schedule.crossWorkerPermitKeys.keys()),
              ...(onArtifact !== undefined ? { captureArtifacts: true } : {})
            })
            return
          }

          const session = authedSession
          switch (msg._tag) {
            case "Auth":
              break
            case "Ready": {
              if (pendingSpawn !== undefined) {
                yield* Deferred.succeed(pendingSpawn.readyDeferred, {
                  ok: msg.ok,
                  ...(msg.error !== undefined ? { error: msg.error } : {})
                })
                pendingSpawn = undefined
              }
              break
            }
            case "RequestWork": {
              if (!shuttingDown && !bailed) {
                session.pendingWorkRequests += 1
                if (!readyWorkers.includes(session)) {
                  readyWorkers.push(session)
                }
                yield* dispatchWork()
              }
              break
            }
            case "AcquireGlobal": {
              // Fork waiter in connScope while the underlying single-flight build runs in globalBuildScope
              yield* Effect.forkIn(
                Effect.gen(function*() {
                  const outcome = yield* acquireGlobalForWorker(msg.fixtureKey, msg.ambientGlobalKeys)
                  if (session.alive && !shuttingDown) {
                    yield* session.sendSafe({
                      _tag: "GlobalResult",
                      reqId: msg.reqId,
                      outcome
                    })
                  }
                }),
                connScope,
                { startImmediately: true }
              )
              break
            }
            case "AcquirePermits": {
              let pendingMap = pendingPermitAcquires.get(session.workerId)
              if (pendingMap === undefined) {
                pendingMap = new Map()
                pendingPermitAcquires.set(session.workerId, pendingMap)
              }
              const pendingEntry: PendingPermitAcquire = { cancelled: false }
              pendingMap.set(msg.reqId, pendingEntry)
              pendingEntry.fiber = yield* Effect.forkIn(
                acquirePermitsForWorker(session, msg.reqId, msg.keys, pendingEntry),
                connScope,
                { startImmediately: true }
              )
              break
            }
            case "ReleasePermits": {
              yield* releasePermitsForWorker(session.workerId, msg.reqId)
              break
            }
            case "Event": {
              const ev = msg.event
              if (ev._tag === "TestStarted") {
                const workerUnits = inFlightUnitsByWorker.get(session.workerId)
                if (workerUnits !== undefined) {
                  for (const inFlight of workerUnits.values()) {
                    if (inFlight.unit.testIds.includes(ev.id)) {
                      inFlight.startedTests.add(ev.id)
                      break
                    }
                  }
                }
                yield* emit(ev)
              } else if (ev._tag === "TestFinished") {
                if (!resultById.has(ev.result.id)) {
                  resultById.set(ev.result.id, ev.result)
                  yield* emit(ev)
                  if (options.bail === true && (ev.result.status === "failed" || ev.result.status === "blocked")) {
                    yield* triggerGlobalBail()
                  }
                }
              } else {
                yield* emit(ev)
              }
              break
            }
            case "Artifact": {
              if (onArtifact !== undefined) {
                let data: Uint8Array | undefined = undefined
                if (msg.dataBase64 !== undefined) {
                  const decoded = Base64.decode(msg.dataBase64)
                  if (decoded._tag === "Success") {
                    data = decoded.success
                  }
                } else if (msg.artifact.path !== undefined) {
                  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem)
                  if (Option.isSome(fsOption)) {
                    const pathOption = yield* Effect.serviceOption(Path.Path)
                    const artifactDiskPath = options.cwd !== undefined && Option.isSome(pathOption)
                      ? pathOption.value.resolve(options.cwd, msg.artifact.path)
                      : msg.artifact.path
                    const readOpt = yield* fsOption.value.readFile(artifactDiskPath).pipe(Effect.option)
                    if (Option.isSome(readOpt)) {
                      data = readOpt.value
                    }
                  }
                }
                if (data !== undefined) {
                  const artifactBytes = data
                  yield* Effect.suspend(() =>
                    onArtifact({
                      testId: msg.testId,
                      attempt: msg.attempt,
                      artifact: msg.artifact,
                      data: artifactBytes
                    })
                  ).pipe(
                    Effect.catchCauseIf(
                      (cause) => !Cause.hasInterruptsOnly(cause),
                      (cause) =>
                        Effect.logWarning(
                          `Reporter onArtifact hook failed for "${msg.artifact.name}"`,
                          cause
                        )
                    )
                  )
                }
              }
              break
            }
            case "UnitDone": {
              for (const td of msg.teardownFailures) teardownFailures.push(td)
              const workerUnits = inFlightUnitsByWorker.get(session.workerId)
              const inFlight = workerUnits?.get(msg.unitId)
              if (inFlight !== undefined) {
                workerUnits!.delete(msg.unitId)
                if (workerUnits!.size === 0) inFlightUnitsByWorker.delete(session.workerId)
                inFlight.batch.remainingUnits = Math.max(0, inFlight.batch.remainingUnits - 1)
                yield* decrementSharedForUnit(inFlight.unit, inFlight.batch)
                yield* resolveBatchIfDone(inFlight.batch)
              }
              break
            }
            case "MatrixReleased":
            case "SuiteReleased": {
              for (const td of msg.teardownFailures) teardownFailures.push(td)
              const barrier = activeSharedBarriers.get(msg.reqId)
              if (barrier !== undefined) {
                barrier.pendingWorkerIds.delete(session.workerId)
                if (barrier.pendingWorkerIds.size === 0) {
                  yield* Deferred.succeed(barrier.done, undefined)
                }
              }
              break
            }
            case "RpcToServer": {
              const endpoint = rpcEndpoints.get(msg.endpointKey)
              if (endpoint !== undefined) {
                const remoteKey = `${session.workerId}:${msg.clientId}`
                let serverClientId = endpoint.remoteKeyToServerClientId.get(remoteKey)
                if (serverClientId === undefined) {
                  serverClientId = ++nextServerClientId
                  endpoint.remoteKeyToServerClientId.set(remoteKey, serverClientId)
                  endpoint.routes.set(serverClientId, {
                    _tag: "Remote",
                    workerId: session.workerId,
                    workerChannelId: msg.clientId
                  })
                  let clientSet = endpoint.activeServerClientsByWorker.get(session.workerId)
                  if (clientSet === undefined) {
                    clientSet = new Set()
                    endpoint.activeServerClientsByWorker.set(session.workerId, clientSet)
                  }
                  clientSet.add(serverClientId)
                }
                let parser = endpoint.parsersByServerClient.get(serverClientId)
                if (parser === undefined) {
                  parser = endpoint.makeParser()
                  endpoint.parsersByServerClient.set(serverClientId, parser)
                }
                let decoded: ReadonlyArray<RpcMessage.FromClientEncoded>
                try {
                  decoded = parser.decode(msg.payload) as ReadonlyArray<RpcMessage.FromClientEncoded>
                } catch {
                  break
                }
                for (const frame of decoded) {
                  yield* endpoint.writeRequest(serverClientId, frame)
                }
              }
              break
            }
            case "ShutdownAck": {
              for (const td of msg.teardownFailures) teardownFailures.push(td)
              session.shutdownAcked = true
              session.alive = false
              workersById.delete(session.workerId)
              yield* completeWorkerOnSharedBarriers(session.workerId)
              yield* Deferred.succeed(session.shutdownAckDeferred, undefined)
              // Close the TCP socket immediately so the worker's readerFiber sees EOF without sleeping.
              yield* Deferred.succeed(rejectDeferred, undefined)
              break
            }
          }
        })

        yield* Effect.raceFirst(
          conn.run((msg) => onMessage(msg).pipe(Effect.catch(() => Effect.void))).pipe(
            Effect.catch(() => Effect.void)
          ),
          Deferred.await(rejectDeferred)
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              if (pendingSpawn !== undefined) {
                const p = pendingSpawn
                pendingSpawn = undefined
                return Deferred.succeed(p.readyDeferred, {
                  ok: false,
                  error: `Worker #${p.workerId} disconnected during handshake`
                }).pipe(
                  Effect.andThen(
                    authedSession !== undefined ? handleWorkerCrash(authedSession) : Effect.void
                  )
                )
              }
              return authedSession !== undefined ? handleWorkerCrash(authedSession) : Effect.void
            })
          )
        )
      })
    )

  let serverFiber: Fiber.Fiber<void, never> | undefined = undefined

  const executeScheduleNode = (node: Scheduler.ScheduleNode): Effect.Effect<void> =>
    Effect.gen(function*() {
      if (bailed || shuttingDown) return
      if (node._tag === "SequentialPhases") {
        for (const phase of node.phases) {
          if (bailed || shuttingDown) break
          yield* executeScheduleNode(phase)
        }
        return
      }
      if (node._tag === "ParallelPhases") {
        yield* Effect.forEach(node.branches, executeScheduleNode, {
          concurrency: "unbounded",
          discard: true
        })
        return
      }
      // ParallelBatch
      if (node.units.length === 0) return
      if (fatalWorkerFailure) {
        for (const unit of node.units) {
          for (const testId of unit.testIds) {
            yield* synthesizeCrashResult(testId, fatalWorkerMessage)
          }
        }
        return
      }

      const batch: BatchTracker = {
        remainingUnits: node.units.length,
        doneDeferred: Deferred.makeUnsafe<void>(),
        releaseTasks: new Set()
      }
      for (const unit of node.units) {
        pendingUnits.push({ unit, batch })
      }

      yield* dispatchWork()
      yield* Deferred.await(batch.doneDeferred)

      // Wait for all matrix & outer suite release barriers triggered by this batch before advancing
      for (const done of Array.from(batch.releaseTasks)) {
        yield* Deferred.await(done)
      }
    })

  const runBody = Effect.gen(function*() {
    const spawnResults = yield* Effect.forEach(
      Array.from({ length: actualWorkers }, (_, idx) => idx),
      (idx) => Effect.result(spawnWorker(idx, false)),
      { concurrency: "unbounded" }
    )
    const initialSpawns: Array<PendingWorkerSpawn> = []
    for (const spawnRes of spawnResults) {
      if (spawnRes._tag === "Failure") {
        preRunFailures.push({
          _tag: "PreRunViolation",
          phase: "pre-run",
          message: spawnRes.failure.message
        })
        return
      }
      initialSpawns.push(spawnRes.success)
    }

    // Start accepting connections AFTER pendingSpawns is populated so pre-started workers
    // that already connected during config load never race Auth against pendingSpawns.
    serverFiber = yield* Effect.forkIn(
      server.run(handleConnection).pipe(Effect.asVoid, Effect.catch(() => Effect.void)),
      serverScope,
      { startImmediately: true }
    )

    const readyResults = yield* Effect.forEach(
      initialSpawns,
      (p) =>
        Effect.raceFirst(
          Deferred.await(p.readyDeferred),
          liveClock.sleep(Duration.millis(WORKER_BOOT_TIMEOUT_MS)).pipe(
            Effect.as({
              ok: false,
              error: `Worker #${p.workerId} timed out after ${WORKER_BOOT_TIMEOUT_MS}ms waiting for handshake`
            })
          )
        ),
      { concurrency: "unbounded" }
    )

    let bootFailed = false
    for (const r of readyResults) {
      if (!r.ok) {
        bootFailed = true
        preRunFailures.push({
          _tag: "PreRunViolation",
          phase: "pre-run",
          message: r.error ?? "Worker failed handshake"
        })
      }
    }
    if (bootFailed) return

    yield* executeScheduleNode(schedule.root)
  })

  // Strict LIFO shutdown:
  // 1. Shutdown all workers (await ShutdownAck + process exit, force-kill on timeout)
  // 2. Close workersProcScope, stop globalBuildScope & serverFiber (no new/in-flight AcquireGlobal)
  // 3. Await any in-flight matrix/suite release tasks
  // 4. Close remaining coordinator matrixGlobalStores (innermost first), then globalStore
  // 5. Close lifecycleScope & serverScope
  yield* runBody.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function*() {
        shuttingDown = true
        const scopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit) ? exit : Exit.void

        const liveSessions = Array.from(workersById.values())
        for (const s of liveSessions) {
          yield* s.sendSafe({ _tag: "Shutdown" })
        }

        const awaitWorkerShutdown = Effect.forEach(
          liveSessions,
          (s) =>
            Effect.gen(function*() {
              const acked = yield* Effect.raceFirst(
                Effect.as(Deferred.await(s.shutdownAckDeferred), true),
                Effect.as(liveClock.sleep(Duration.millis(workerShutdownBudgetMs)), false)
              )
              if (!acked) {
                teardownFailures.push({
                  _tag: "TeardownFailure",
                  phase: "teardown",
                  timedOut: true,
                  message: `Worker #${s.workerId} shutdown exceeded ${workerShutdownBudgetMs}ms`
                })
                yield* s.handle.kill
              } else {
                // Allow brief window for process to flush & exit cleanly before scope force-kill
                const exited = yield* Effect.raceFirst(
                  s.handle.exitCode.pipe(Effect.as(true), Effect.catch(() => Effect.succeed(true))),
                  liveClock.sleep(Duration.millis(1_500)).pipe(Effect.as(false))
                )
                if (!exited) {
                  yield* s.handle.kill
                }
              }
            }),
          { concurrency: "unbounded", discard: true }
        )

        yield* awaitWorkerShutdown

        // Also kill any spawned workers that never completed auth
        for (const pending of pendingSpawns.values()) {
          yield* pending.handle.kill
        }
        pendingSpawns.clear()

        // All workers have exited or been killed; unblock any remaining worker release barriers immediately
        for (const barrier of Array.from(activeSharedBarriers.values())) {
          barrier.pendingWorkerIds.clear()
          yield* Deferred.succeed(barrier.done, undefined)
        }
        activeSharedBarriers.clear()

        // Close spawned child process scopes, stop server & in-flight global builds BEFORE closing global scopes
        yield* Scope.close(workersProcScope, scopeExit).pipe(Effect.ignore)
        yield* Scope.close(globalBuildScope, scopeExit).pipe(Effect.ignore)
        if (serverFiber !== undefined) {
          yield* Fiber.interrupt(serverFiber).pipe(Effect.ignore)
        }

        // Drain any in-flight matrix/suite release tasks before closing remaining global scopes
        for (const done of Array.from(activeSharedReleaseTasks)) {
          yield* Deferred.await(done)
        }

        // Strict LIFO: close remaining coordinator matrixGlobalStores (innermost first), then globalStore
        for (let i = matrixOrder.length - 1; i >= 0; i--) {
          const mk = matrixOrder[i]!
          const store = matrixGlobalStores.get(mk)
          if (store !== undefined) {
            matrixGlobalStores.delete(mk)
            const td = yield* Stores.closeScopeWithLiveTimeout(
              store.scope,
              scopeExit,
              store.teardownBudgetMs,
              `${mk}:global`
            )
            if (td !== undefined) teardownFailures.push(td)
          }
        }

        const globalTd = yield* Stores.closeScopeWithLiveTimeout(
          globalStore.scope,
          scopeExit,
          globalStore.teardownBudgetMs,
          "global"
        )
        if (globalTd !== undefined) teardownFailures.push(globalTd)

        yield* Scope.close(lifecycleScope, scopeExit).pipe(Effect.ignore)
        yield* Scope.close(serverScope, scopeExit).pipe(Effect.ignore)
      })
    ),
    Effect.provideService(Runtime.RunnerLiveClock, liveClock)
  )

  const report = assembleReport()
  yield* emit({ _tag: "RunFinished", report })
  return report
})
