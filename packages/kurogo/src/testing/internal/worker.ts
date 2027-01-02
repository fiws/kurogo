import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Predicate from "effect/Predicate"
import * as Pull from "effect/Pull"
import * as Queue from "effect/Queue"
import type * as RpcGroup from "effect/rpc/RpcGroup"
import type * as RpcMessage from "effect/rpc/RpcMessage"
import type * as RpcSerialization from "effect/rpc/RpcSerialization"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Fixture from "../Fixture.ts"
import type * as Reporter from "../Reporter.ts"
import type * as Ast from "./ast.ts"
import * as Attempt from "./attempt.ts"
import * as Classify from "./classify.ts"
import * as Planner from "./planner.ts"
import * as Protocol from "./protocol.ts"
import * as Scheduler from "./scheduler.ts"
import * as Stores from "./stores.ts"

const BAIL_SIGNAL = Symbol.for("kurogo/testing/BailSignal")
const rpcTextDecoder = new TextDecoder()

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

const setWorkerExitCode = (code: number): void => {
  const proc = (globalThis as { readonly process?: { exitCode?: number } }).process
  if (proc !== undefined) {
    proc.exitCode = code
  }
}

/** @internal */
export interface RunWorkerOptions {
  readonly env?: Protocol.WorkerEnvConfig | undefined
  readonly transport?: Protocol.WorkerTransport | undefined
}

/**
 * Executes a worker loop connected to the coordinator over TCP (or an
 * in-memory test transport), pulling dynamic work units, hydrating global
 * fixtures, forwarding live events, and closing all worker-local stores in
 * strict LIFO order before acknowledging `Shutdown`.
 *
 * @internal
 */
export const runWorker = Effect.fnUntraced(function*<RPlatform = never>(
  plan: Planner.RunPlanInternal,
  options?: RunWorkerOptions | undefined
): Effect.fn.Return<void, never, RPlatform> {
  const workerEnv = options?.env ?? Protocol.readWorkerEnv()
  if (workerEnv === undefined) return

  // Clear worker env vars in real OS worker processes so nested Runner.runCli calls
  // or child kurogo invocations inside tests do not reconnect to this worker's coordinator.
  if (options?.transport === undefined) {
    Protocol.clearWorkerEnv()
  }

  const basePlatformContext = yield* Effect.context<RPlatform>()
  const liveClock = yield* Clock.Clock
  const platformContext = Context.add(basePlatformContext, Fixture.WorkerInfo, {
    index: workerEnv.workerIndex,
    count: workerEnv.workerCount
  }) as Context.Context<unknown>
  const fsOption = Context.getOption(platformContext, FileSystem.FileSystem)
  const transport = options?.transport ?? Protocol.loadNodeSocketTransport()

  yield* Effect.scoped(
    Effect.gen(function*() {
      const workerScope = yield* Effect.scope
      const socketResult = yield* Effect.result(transport.connect(workerEnv.port))
      if (socketResult._tag === "Failure") {
        yield* Console.error(
          `Worker #${workerEnv.workerId} failed to connect to coordinator on port ${workerEnv.port}: ${socketResult.failure.message}`
        ).pipe(Effect.ignore)
        if (options?.transport === undefined) {
          setWorkerExitCode(1)
        }
        return
      }
      const conn = yield* Protocol.makeLineConnection(
        socketResult.success,
        Protocol.encodeWorkerMsg,
        Protocol.decodeCoordinatorMsg
      )

      type InitMessage = Extract<Protocol.CoordinatorToWorker, { readonly _tag: "Init" }>
      type AssignUnitMessage = Extract<Protocol.CoordinatorToWorker, { readonly _tag: "AssignUnit" }>
      type WorkQueueItem = AssignUnitMessage | { readonly _tag: "Shutdown" }

      const initDeferred = Deferred.makeUnsafe<InitMessage | undefined>()
      const shutdownDeferred = Deferred.makeUnsafe<void>()
      const workQueue = yield* Queue.unbounded<WorkQueueItem>()

      let reqCounter = 0
      const pendingGlobals = new Map<number, Deferred.Deferred<Protocol.GlobalAcquireOutcome>>()
      const pendingPermits = new Map<number, Deferred.Deferred<boolean>>()
      let nextRpcChannelId = 0

      interface RpcChannelEntry {
        readonly parser: RpcSerialization.Parser
        readonly writeResponse: (clientId: number, msg: RpcMessage.FromServerEncoded) => Effect.Effect<void>
        localClientId: number | undefined
      }
      const rpcChannels = new Map<string, Map<number, RpcChannelEntry>>()

      let bailed = false
      let shuttingDown = false
      let disconnected = false

      const sendSafe = (msg: Protocol.WorkerToCoordinator): Effect.Effect<boolean> =>
        Effect.suspend(() => {
          if (disconnected) return Effect.succeed(false)
          return conn.send(msg).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false))
          )
        })

      let onReleaseMatrix: ((reqId: number, matrixKey: string) => Effect.Effect<void>) | undefined = undefined
      let onReleaseSuite: ((reqId: number, suiteKey: string) => Effect.Effect<void>) | undefined = undefined

      const onDisconnect = Effect.gen(function*() {
        disconnected = true
        shuttingDown = true
        bailed = true
        yield* Deferred.succeed(initDeferred, undefined)
        yield* Deferred.succeed(shutdownDeferred, undefined)
        yield* Queue.offer(workQueue, { _tag: "Shutdown" }).pipe(Effect.ignore)
        for (const [, d] of pendingGlobals) {
          yield* Deferred.succeed(d, {
            _tag: "Failed",
            failure: {
              _tag: "DefectFailure",
              phase: "fixture-build",
              message: `Worker #${workerEnv.workerId} lost coordinator connection while acquiring global fixture`
            },
            blocked: true
          })
        }
        pendingGlobals.clear()
        for (const [, d] of pendingPermits) {
          yield* Deferred.succeed(d, false)
        }
        pendingPermits.clear()
      })

      const onMessage = Effect.fnUntraced(function*(msg: Protocol.CoordinatorToWorker) {
        switch (msg._tag) {
          case "Init":
            yield* Deferred.succeed(initDeferred, msg)
            break
          case "AssignUnit":
            yield* Queue.offer(workQueue, msg)
            break
          case "GlobalResult": {
            const d = pendingGlobals.get(msg.reqId)
            if (d !== undefined) {
              pendingGlobals.delete(msg.reqId)
              yield* Deferred.succeed(d, msg.outcome)
            }
            break
          }
          case "PermitsGranted": {
            const d = pendingPermits.get(msg.reqId)
            if (d !== undefined) {
              pendingPermits.delete(msg.reqId)
              yield* Deferred.succeed(d, true)
            }
            break
          }
          case "ReleaseMatrix": {
            if (onReleaseMatrix !== undefined) {
              yield* Effect.forkIn(onReleaseMatrix(msg.reqId, msg.matrixKey), workerScope, {
                startImmediately: true
              })
            } else {
              yield* sendSafe({
                _tag: "MatrixReleased",
                reqId: msg.reqId,
                matrixKey: msg.matrixKey,
                teardownFailures: []
              })
            }
            break
          }
          case "ReleaseSuite": {
            if (onReleaseSuite !== undefined) {
              yield* Effect.forkIn(onReleaseSuite(msg.reqId, msg.suiteKey), workerScope, {
                startImmediately: true
              })
            } else {
              yield* sendSafe({
                _tag: "SuiteReleased",
                reqId: msg.reqId,
                suiteKey: msg.suiteKey,
                teardownFailures: []
              })
            }
            break
          }
          case "Bail":
            bailed = true
            break
          case "RpcToClient": {
            const endpointMap = rpcChannels.get(msg.endpointKey)
            if (endpointMap !== undefined) {
              const entry = endpointMap.get(msg.clientId)
              if (entry !== undefined) {
                let decoded: ReadonlyArray<RpcMessage.FromServerEncoded>
                try {
                  decoded = entry.parser.decode(msg.payload) as ReadonlyArray<RpcMessage.FromServerEncoded>
                } catch {
                  break
                }
                const targetLocalClientId = entry.localClientId ?? 0
                for (const frame of decoded) {
                  yield* entry.writeResponse(targetLocalClientId, frame)
                }
              }
            }
            break
          }
          case "Shutdown":
            shuttingDown = true
            yield* Deferred.succeed(shutdownDeferred, undefined)
            yield* Queue.offer(workQueue, { _tag: "Shutdown" }).pipe(Effect.ignore)
            break
        }
      })

      const readerFiber = yield* Effect.forkIn(
        conn.run(onMessage).pipe(
          Effect.catch(() => Effect.void),
          Effect.ensuring(onDisconnect)
        ),
        workerScope,
        { startImmediately: true }
      )

      const authSent = yield* sendSafe({
        _tag: "Auth",
        token: workerEnv.token,
        workerId: workerEnv.workerId,
        workerIndex: workerEnv.workerIndex
      })
      if (!authSent) {
        yield* Fiber.interrupt(readerFiber)
        return
      }

      const init = yield* Deferred.await(initDeferred)
      if (init === undefined) {
        yield* Fiber.interrupt(readerFiber)
        return
      }

      const plannedRun = Planner.planTests(plan, init.options)
      const localFingerprint = Protocol.computePlanFingerprint(plannedRun.plannedTests)
      if (localFingerprint !== init.planFingerprint) {
        yield* sendSafe({
          _tag: "Ready",
          ok: false,
          error:
            `Non-deterministic test plan across worker processes: worker #${workerEnv.workerId} computed plan fingerprint "${localFingerprint}" != coordinator "${init.planFingerprint}". Ensure spec files construct tests deterministically without depending on PID, time, or random state at module load.`
        })
        yield* Effect.raceFirst(
          Fiber.await(readerFiber).pipe(Effect.asVoid),
          liveClock.sleep(Duration.millis(100))
        )
        yield* Fiber.interrupt(readerFiber)
        return
      }

      const indexed = Scheduler.indexPlanFixtures(plannedRun.plannedTests)
      const inlineIds = indexed.inlineIds
      let inlineCounter = indexed.inlineCount
      const overrideIds = indexed.overrideIds
      let overrideCounter = indexed.overrideCount

      const getInlineSeq = (f: Ast.FixtureInternal): number => {
        let seq = inlineIds.get(f)
        if (seq === undefined) {
          seq = ++inlineCounter
          inlineIds.set(f, seq)
        }
        return seq
      }

      const getOverrideSeq = (f: Ast.FixtureInternal): number => {
        let seq = overrideIds.get(f)
        if (seq === undefined) {
          seq = ++overrideCounter
          overrideIds.set(f, seq)
        }
        return seq
      }

      const getCapacityKey = (
        f: Ast.FixtureInternal,
        overridesById: ReadonlyMap<string, Planner.ScopedOverride>
      ): string => {
        const ov = overridesById.get(f.id)
        if (ov !== undefined && ov.fixture === f) {
          return `cap:${f.id}~ov#${getOverrideSeq(f)}`
        }
        if (!f.explicitId) {
          return `cap:${f.id}#${getInlineSeq(f)}`
        }
        return `cap:${f.id}`
      }

      const artifactsRoot = init.options.artifactsDir ?? plan.artifactsDir
      const defaultBuildTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultBuildTimeout))
      const defaultTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(plan.defaultTeardownTimeout))
      const effectiveConcurrency = init.options.concurrency ?? plan.defaultConcurrency
      const finiteConcurrency = Number.isFinite(effectiveConcurrency)
        ? Math.max(1, Math.floor(effectiveConcurrency))
        : Number.MAX_SAFE_INTEGER
      const workerConcurrencySemaphore = Semaphore.makeUnsafe(finiteConcurrency)
      const crossWorkerPermitSet = new Set(init.crossWorkerPermitKeys)

      const testById = new Map<string, Planner.PlannedTest>()
      const globalFixtures: Array<Ast.FixtureInternal> = []
      const workerFixtures: Array<Ast.FixtureInternal> = []
      const matrixGlobalTeardownByKey = new Map<string, number>()
      const matrixWorkerTeardownByKey = new Map<string, number>()
      const matrixKeySet = new Set<string>()
      const suiteStores = new Map<string, { readonly store: Stores.TierStore; readonly fixtureId: string }>()
      const sharedRegistryOrder: Array<
        | { readonly _tag: "Suite"; readonly key: string }
        | { readonly _tag: "MatrixBranch"; readonly key: string }
      > = []
      const registeredSharedKeys = new Set<string>()
      const localSemaphores = new Map<string, Semaphore.Semaphore>()

      for (const test of plannedRun.plannedTests) {
        testById.set(test.id, test)
        if (test.config.skipReason !== undefined) continue
        if (Planner.detectClockConflict(test.fixtures, test.overridesById) !== undefined) continue

        for (const entry of test.sharedOrder) {
          const regKey = `${entry._tag}:${entry.key}`
          if (!registeredSharedKeys.has(regKey)) {
            registeredSharedKeys.add(regKey)
            sharedRegistryOrder.push(
              entry._tag === "Suite"
                ? { _tag: "Suite", key: entry.key }
                : { _tag: "MatrixBranch", key: entry.key }
            )
          }
        }

        for (const mk of test.matrixBindings) {
          matrixKeySet.add(mk)
        }

        const walkBudgets = (
          raw: Ast.FixtureInternal,
          matrixScopeKey: string,
          seen: Set<Ast.FixtureInternal>
        ): void => {
          const ov = test.overridesById.get(raw.id)
          const f = ov !== undefined ? ov.fixture : raw
          if (seen.has(f)) return
          seen.add(f)
          const effectiveMk = ov !== undefined && ov.matrixScopeKey.length > 0
            ? ov.matrixScopeKey
            : matrixScopeKey

          for (const up of f.upstreams) {
            const upResolved = test.overridesById.get(up.fixture.id)?.fixture ?? up.fixture
            const upMk = upResolved.tier === "global" && f.tier !== "global" ? "" : effectiveMk
            walkBudgets(up.fixture, upMk, seen)
          }

          if (f.tier === "global" || f.tier === "worker") {
            if (effectiveMk.length > 0) {
              if (f.tier === "global") {
                const prev = matrixGlobalTeardownByKey.get(effectiveMk) ?? defaultTeardownMs
                matrixGlobalTeardownByKey.set(effectiveMk, maxTeardownMs(prev, [f]))
              } else {
                const prev = matrixWorkerTeardownByKey.get(effectiveMk) ?? defaultTeardownMs
                matrixWorkerTeardownByKey.set(effectiveMk, maxTeardownMs(prev, [f]))
              }
            } else if (f.tier === "global") {
              globalFixtures.push(f)
            } else {
              workerFixtures.push(f)
            }
          }

          if (f.capacity._tag !== "Unbounded") {
            const semKey = getCapacityKey(f, test.overridesById)
            if (!crossWorkerPermitSet.has(semKey) && !localSemaphores.has(semKey)) {
              const permits = f.capacity._tag === "Exclusive" ? 1 : Math.max(1, f.capacity.permits)
              localSemaphores.set(semKey, Semaphore.makeUnsafe(permits))
            }
          }
        }

        for (const sf of test.fixtures) {
          walkBudgets(sf.fixture, sf.matrixScopeKey, new Set())
        }

        for (const sb of test.suiteBindings) {
          if (!suiteStores.has(sb.key)) {
            suiteStores.set(sb.key, {
              store: Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, [sb.fixture]), true),
              fixtureId: sb.fixture.id
            })
          }
        }

        for (const cb of test.concurrencyBindings) {
          if (!crossWorkerPermitSet.has(cb.key) && !localSemaphores.has(cb.key)) {
            localSemaphores.set(cb.key, Semaphore.makeUnsafe(Math.max(1, cb.limit)))
          }
        }
      }

      const globalStore = Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, globalFixtures), true)
      const workerStore = Stores.makeTierStore(maxTeardownMs(defaultTeardownMs, workerFixtures), true)
      const matrixStores = new Map<string, {
        readonly globalStore: Stores.TierStore
        readonly workerStore: Stores.TierStore
      }>()
      for (const mk of matrixKeySet) {
        matrixStores.set(mk, {
          globalStore: Stores.makeTierStore(matrixGlobalTeardownByKey.get(mk) ?? defaultTeardownMs, true),
          workerStore: Stores.makeTierStore(matrixWorkerTeardownByKey.get(mk) ?? defaultTeardownMs, true)
        })
      }

      const closeMatrixEntry = Effect.fnUntraced(function*(
        matrixKey: string,
        scopeExit: Exit.Exit<unknown, unknown>
      ): Effect.fn.Return<ReadonlyArray<Reporter.TestFailure>> {
        const entry = matrixStores.get(matrixKey)
        if (entry === undefined) return []
        matrixStores.delete(matrixKey)
        const failures: Array<Reporter.TestFailure> = []
        // Strict LIFO: worker-tier matrix resources close before global-tier worker hydrations
        const workerTd = yield* Stores.closeScopeWithLiveTimeout(
          entry.workerStore.scope,
          scopeExit,
          liveClock,
          entry.workerStore.teardownBudgetMs,
          `${matrixKey}:worker`
        )
        if (workerTd !== undefined) failures.push(workerTd)
        const globalTd = yield* Stores.closeScopeWithLiveTimeout(
          entry.globalStore.scope,
          scopeExit,
          liveClock,
          entry.globalStore.teardownBudgetMs,
          `${matrixKey}:global`
        )
        if (globalTd !== undefined) failures.push(globalTd)
        return failures
      })

      const closeSuiteEntry = Effect.fnUntraced(function*(
        suiteKey: string,
        scopeExit: Exit.Exit<unknown, unknown>
      ): Effect.fn.Return<Reporter.TestFailure | undefined> {
        const entry = suiteStores.get(suiteKey)
        if (entry === undefined) return undefined
        suiteStores.delete(suiteKey)
        return yield* Stores.closeScopeWithLiveTimeout(
          entry.store.scope,
          scopeExit,
          liveClock,
          entry.store.teardownBudgetMs,
          entry.fixtureId
        )
      })

      const activeSharedReleases = new Set<Deferred.Deferred<void>>()

      onReleaseMatrix = (reqId: number, matrixKey: string) =>
        Effect.suspend(() => {
          const done = Deferred.makeUnsafe<void>()
          activeSharedReleases.add(done)
          return Effect.gen(function*() {
            const tdFailures = yield* closeMatrixEntry(matrixKey, Exit.void)
            yield* sendSafe({
              _tag: "MatrixReleased",
              reqId,
              matrixKey,
              teardownFailures: tdFailures
            })
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                activeSharedReleases.delete(done)
              }).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
            )
          )
        })

      onReleaseSuite = (reqId: number, suiteKey: string) =>
        Effect.suspend(() => {
          const done = Deferred.makeUnsafe<void>()
          activeSharedReleases.add(done)
          return Effect.gen(function*() {
            const td = yield* closeSuiteEntry(suiteKey, Exit.void)
            yield* sendSafe({
              _tag: "SuiteReleased",
              reqId,
              suiteKey,
              teardownFailures: td !== undefined ? [td] : []
            })
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                activeSharedReleases.delete(done)
              }).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
            )
          )
        })

      const remoteGlobal: Stores.RemoteGlobalBridge = {
        acquire: (fixtureKey, ambientGlobalKeys) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              if (disconnected) {
                return {
                  _tag: "Failed",
                  failure: {
                    _tag: "DefectFailure",
                    phase: "fixture-build",
                    message: `Worker #${workerEnv.workerId} disconnected before acquiring global fixture`
                  },
                  blocked: true
                } satisfies Protocol.GlobalAcquireOutcome
              }
              const reqId = ++reqCounter
              const d = Deferred.makeUnsafe<Protocol.GlobalAcquireOutcome>()
              pendingGlobals.set(reqId, d)
              const sent = yield* sendSafe({
                _tag: "AcquireGlobal",
                reqId,
                fixtureKey,
                ambientGlobalKeys
              })
              if (!sent) {
                pendingGlobals.delete(reqId)
                return {
                  _tag: "Failed",
                  failure: {
                    _tag: "DefectFailure",
                    phase: "fixture-build",
                    message: `Worker #${workerEnv.workerId} failed to send AcquireGlobal request`
                  },
                  blocked: true
                } satisfies Protocol.GlobalAcquireOutcome
              }
              return yield* restore(Deferred.await(d)).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    pendingGlobals.delete(reqId)
                  })
                )
              )
            })
          ),
        makeRpcClient: Effect.fnUntraced(function*(
          endpointKey: string,
          rpcs: RpcGroup.RpcGroup<any>,
          scope: Scope.Scope,
          effectiveServices: Context.Context<unknown>
        ) {
          // Lazy-load effect/rpc modules only when Fixture.globalRpc is used.
          const [RpcClient, RpcClientError, RpcSerialization] = yield* Effect.promise(() =>
            Promise.all([
              import("effect/rpc/RpcClient"),
              import("effect/rpc/RpcClientError"),
              import("effect/rpc/RpcSerialization")
            ])
          )
          const channelId = ++nextRpcChannelId
          const serialization = RpcSerialization.ndjson
          const sendParser = serialization.makeUnsafe()
          const recvParser = serialization.makeUnsafe()

          let endpointMap = rpcChannels.get(endpointKey)
          if (endpointMap === undefined) {
            endpointMap = new Map()
            rpcChannels.set(endpointKey, endpointMap)
          }

          const clientProtocol = yield* RpcClient.Protocol.make(
            Effect.fnUntraced(function*(writeResponse) {
              const channelEntry: RpcChannelEntry = {
                parser: recvParser,
                writeResponse,
                localClientId: undefined
              }
              endpointMap!.set(channelId, channelEntry)
              yield* Scope.addFinalizer(
                scope,
                Effect.sync(() => {
                  endpointMap!.delete(channelId)
                  if (endpointMap!.size === 0) {
                    rpcChannels.delete(endpointKey)
                  }
                })
              )

              return {
                send: (localClientId, request) =>
                  Effect.suspend(() => {
                    if (disconnected) {
                      return Effect.fail(
                        new RpcClientError.RpcClientError({
                          reason: new RpcClientError.RpcClientDefect({
                            message: `Worker #${workerEnv.workerId} disconnected from coordinator`,
                            cause: new Error("Disconnected")
                          })
                        })
                      )
                    }
                    channelEntry.localClientId = localClientId
                    const encoded = sendParser.encode(request)
                    if (encoded === undefined) return Effect.void
                    const text = Predicate.isString(encoded) ? encoded : rpcTextDecoder.decode(encoded)
                    return conn.send({
                      _tag: "RpcToServer",
                      endpointKey,
                      clientId: channelId,
                      payload: text
                    }).pipe(
                      Effect.mapError((cause) =>
                        new RpcClientError.RpcClientError({
                          reason: new RpcClientError.RpcClientDefect({
                            message: `RPC transport write failed on worker #${workerEnv.workerId}`,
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
          ).pipe(Effect.provideService(Scope.Scope, scope))

          return yield* RpcClient.make(rpcs).pipe(
            Effect.provideContext(
              Context.add(
                Context.add(effectiveServices, RpcClient.Protocol, clientProtocol),
                Scope.Scope,
                scope
              )
            )
          )
        })
      }

      const emitEvent = (event: Reporter.RunnerEvent): Effect.Effect<void> =>
        sendSafe({ _tag: "Event", event }).pipe(Effect.asVoid)

      const withLocalSemaphores =
        (keys: ReadonlyArray<string>) => <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
          let wrapped = eff
          for (let i = keys.length - 1; i >= 0; i--) {
            const sem = localSemaphores.get(keys[i]!)
            if (sem !== undefined) {
              wrapped = sem.withPermits(1)(wrapped)
            }
          }
          return wrapped
        }

      const withRemotePermits =
        (keys: ReadonlyArray<string>) =>
        <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E | typeof BAIL_SIGNAL, R> => {
          if (keys.length === 0) return eff
          return Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              if (disconnected || shuttingDown) return yield* Effect.fail(BAIL_SIGNAL)
              const reqId = ++reqCounter
              const d = Deferred.makeUnsafe<boolean>()
              pendingPermits.set(reqId, d)
              const sent = yield* sendSafe({
                _tag: "AcquirePermits",
                reqId,
                keys
              })
              if (!sent) {
                pendingPermits.delete(reqId)
                return yield* Effect.fail(BAIL_SIGNAL)
              }
              const granted = yield* restore(Deferred.await(d)).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    pendingPermits.delete(reqId)
                  }).pipe(
                    Effect.andThen(sendSafe({ _tag: "ReleasePermits", reqId, keys }))
                  )
                )
              )
              if (!granted) {
                return yield* Effect.fail(BAIL_SIGNAL)
              }
              return yield* restore(eff).pipe(
                Effect.ensuring(sendSafe({ _tag: "ReleasePermits", reqId, keys }))
              )
            })
          )
        }

      const runSingleTest = Effect.fnUntraced(
        function*(
          planned: Planner.PlannedTest,
          unitTeardownFailures: Array<Reporter.TestFailure>
        ): Effect.fn.Return<void, typeof BAIL_SIGNAL> {
          if (bailed || shuttingDown) return yield* Effect.fail(BAIL_SIGNAL)

          const suiteByKey = new Map<string, Stores.TierStore>()
          for (const sb of planned.suiteBindings) {
            const entry = suiteStores.get(sb.key)
            if (entry !== undefined) {
              suiteByKey.set(sb.key, entry.store)
            }
          }

          const matrixGlobalByKey = new Map<string, Stores.TierStore>()
          const matrixWorkerByKey = new Map<string, Stores.TierStore>()
          for (const mk of planned.matrixBindings) {
            const entry = matrixStores.get(mk)
            if (entry !== undefined) {
              matrixGlobalByKey.set(mk, entry.globalStore)
              matrixWorkerByKey.set(mk, entry.workerStore)
            }
          }

          const allTestFixtures = Planner.collectAllFixtures(
            Planner.unwrapScopedFixtures(planned.fixtures),
            planned.overridesById
          )
          const baseTeardownMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.teardownTimeout))
          const testTeardownMs = maxTeardownMs(
            baseTeardownMs,
            allTestFixtures.filter((f) => f.tier === "test")
          )
          const attemptTeardownMs = maxTeardownMs(
            baseTeardownMs,
            allTestFixtures.filter((f) => f.tier === "attempt")
          )
          const testTimeoutMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.timeout))
          const testStore = Stores.makeTierStore(testTeardownMs, true)
          let testStartMs: number | undefined = undefined

          const allSubtreeKeys = Array.from(new Set(planned.concurrencyBindings.map((cb) => cb.key))).sort()
          const localSubtreeKeys = allSubtreeKeys.filter((k) => !crossWorkerPermitSet.has(k))
          const remoteSubtreeKeys = allSubtreeKeys.filter((k) => crossWorkerPermitSet.has(k))

          const allCapacityKeys = Array.from(
            new Set(
              allTestFixtures
                .filter((f) => f.capacity._tag !== "Unbounded")
                .map((f) => getCapacityKey(f, planned.overridesById))
            )
          ).sort()
          const localCapacityKeys = allCapacityKeys.filter((k) => !crossWorkerPermitSet.has(k))
          const remoteCapacityKeys = allCapacityKeys.filter((k) => crossWorkerPermitSet.has(k))

          const buildEnv: Omit<Stores.FixtureBuildEnv, "onAppServer"> = {
            overridesById: planned.overridesById,
            platformContext,
            liveClock,
            defaultBuildTimeoutMs,
            defaultTeardownMs,
            defaultTestTimeoutMs: testTimeoutMs,
            inlineIds,
            nextInlineId: () => ++inlineCounter,
            overrideIds,
            nextOverrideId: () => ++overrideCounter,
            emit: emitEvent,
            remoteGlobal,
            workerId: workerEnv.workerId
          }

          const collectOuterScopes = (): ReadonlyArray<Scope.Scope> => {
            const scopes: Array<Scope.Scope> = [
              ...globalStore.trackedScopes,
              ...workerStore.trackedScopes,
              ...testStore.trackedScopes
            ]
            for (const mk of planned.matrixBindings) {
              const entry = matrixStores.get(mk)
              if (entry !== undefined) {
                for (const s of entry.globalStore.trackedScopes) scopes.push(s)
                for (const s of entry.workerStore.trackedScopes) scopes.push(s)
              }
            }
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
          let finalAnnotations: Readonly<Record<string, string>> | undefined = undefined
          let finalNotes: ReadonlyArray<Reporter.TestNote> | undefined = undefined
          let finalAriaSnapshot: string | undefined = undefined
          let finalAssertions = 0
          const priorFailures: Array<Reporter.FailedAttempt> = []

          const retrySchedule = planned.config.retrySchedule ??
            (planned.config.retries > 0 ? Schedule.recurs(planned.config.retries) : undefined)

          const retryStep = retrySchedule !== undefined
            ? yield* Schedule.toStepWithSleep(retrySchedule).pipe(
              Effect.provideContext(platformContext),
              Effect.provideService(Clock.Clock, liveClock)
            )
            : undefined

          const attemptLoop: Effect.Effect<void, typeof BAIL_SIGNAL> = Effect.gen(function*() {
            while (true) {
              if (bailed || shuttingDown) {
                if (attemptNumber === 0) return yield* Effect.fail(BAIL_SIGNAL)
                // Preserve prior attempt failure so TestStarted is always paired with TestFinished
                break
              }
              const nextAttempt = attemptNumber + 1
              const attemptStore = Stores.makeTierStore(attemptTeardownMs, false)
              const permitResult = yield* Effect.result(
                withLocalSemaphores(localCapacityKeys)(
                  withRemotePermits(remoteCapacityKeys)(
                    workerConcurrencySemaphore.withPermits(1)(
                      Effect.gen(function*() {
                        if (bailed || shuttingDown) return yield* Effect.fail(BAIL_SIGNAL)
                        attemptNumber = nextAttempt
                        const attemptStartMs = liveClock.currentTimeMillisUnsafe()
                        if (testStartMs === undefined) {
                          testStartMs = attemptStartMs
                        }
                        yield* emitEvent({
                          _tag: "TestStarted",
                          id: planned.id,
                          path: planned.path,
                          attempt: attemptNumber,
                          workerId: workerEnv.workerId
                        })

                        const attemptOutcome = yield* Attempt.executeAttempt({
                          planned,
                          attemptNumber,
                          stores: {
                            global: globalStore,
                            matrixGlobalByKey,
                            worker: workerStore,
                            matrixWorkerByKey,
                            suiteByKey,
                            test: testStore,
                            attempt: attemptStore
                          },
                          getOuterScopes: collectOuterScopes,
                          buildEnv,
                          fsOption,
                          artifactsRoot,
                          cliSeed: init.options.seed,
                          cliReplay: init.options.replay,
                          teardownMs: attemptTeardownMs,
                          onSecondaryTeardownFailure: (td) => {
                            unitTeardownFailures.push(td)
                          },
                          ...(init.captureArtifacts === true
                            ? {
                              onArtifact: (captured: Reporter.CapturedArtifact) =>
                                sendSafe({
                                  _tag: "Artifact",
                                  testId: captured.testId,
                                  attempt: captured.attempt,
                                  artifact: captured.artifact,
                                  ...(captured.artifact.path === undefined
                                    ? { dataBase64: Base64.encode(captured.data) }
                                    : {})
                                }).pipe(Effect.asVoid)
                            }
                            : {})
                        })
                        return {
                          outcome: attemptOutcome,
                          attemptDurationMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - attemptStartMs)
                        }
                      })
                    )
                  )
                )
              )

              if (permitResult._tag === "Failure") {
                if (attemptNumber === 0) return yield* Effect.fail(BAIL_SIGNAL)
                break
              }

              const { attemptDurationMs, outcome } = permitResult.success
              finalStatus = outcome.status
              finalFailure = outcome.failure
              finalSteps = outcome.steps
              finalArtifacts = outcome.artifacts
              finalAnnotations = outcome.annotations
              finalNotes = outcome.notes
              finalAriaSnapshot = outcome.ariaSnapshot
              finalAssertions = outcome.assertionCount

              if (
                finalStatus === "passed" || finalStatus === "blocked" || retryStep === undefined ||
                finalFailure === undefined
              ) {
                break
              }

              const stepExit = yield* Effect.exit(
                retryStep(finalFailure).pipe(
                  Effect.provideContext(platformContext),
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
                  artifacts: finalArtifacts,
                  ...(finalAnnotations !== undefined ? { annotations: finalAnnotations } : {}),
                  ...(finalNotes !== undefined && finalNotes.length > 0 ? { notes: finalNotes } : {}),
                  ...(finalAriaSnapshot !== undefined ? { ariaSnapshot: finalAriaSnapshot } : {})
                })
                finalFailure = Classify.classifyCause(stepExit.cause, "execution")
                break
              }

              priorFailures.push({
                attempt: attemptNumber,
                durationMs: attemptDurationMs,
                failure: finalFailure,
                steps: finalSteps,
                artifacts: finalArtifacts,
                ...(finalAnnotations !== undefined ? { annotations: finalAnnotations } : {}),
                ...(finalNotes !== undefined && finalNotes.length > 0 ? { notes: finalNotes } : {}),
                ...(finalAriaSnapshot !== undefined ? { ariaSnapshot: finalAriaSnapshot } : {})
              })
            }
          })

          yield* withLocalSemaphores(localSubtreeKeys)(
            withRemotePermits(remoteSubtreeKeys)(
              attemptLoop.pipe(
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
                    if (testTdFailure !== undefined) {
                      if (Exit.isSuccess(exit) && finalFailure === undefined) {
                        finalStatus = "failed"
                        finalFailure = testTdFailure
                      } else {
                        unitTeardownFailures.push(testTdFailure)
                      }
                    }
                  })
                )
              )
            )
          )

          const isFlaky = (finalStatus as Reporter.TestResult["status"]) === "passed" && attemptNumber > 1
          const emittedAnnotations = finalAnnotations as Readonly<Record<string, string>> | undefined
          const emittedNotes = finalNotes as ReadonlyArray<Reporter.TestNote> | undefined
          const emittedAriaSnapshot = finalAriaSnapshot as string | undefined
          const result: Reporter.TestResult = {
            id: planned.id,
            path: [...planned.path],
            name: planned.name,
            tags: [...planned.config.tags],
            site: planned.site,
            status: finalStatus,
            attempts: attemptNumber,
            ...(isFlaky ? { flaky: true } : {}),
            durationMs: testStartMs !== undefined ? Math.max(0, liveClock.currentTimeMillisUnsafe() - testStartMs) : 0,
            assertionCount: finalAssertions,
            ...(finalAssertions === 0 && planned.config.allowZeroAssertionsReason !== undefined
              ? { zeroAssertionsReason: planned.config.allowZeroAssertionsReason }
              : {}),
            ...(finalFailure !== undefined ? { failure: finalFailure } : {}),
            ...(priorFailures.length > 0 ? { priorFailures } : {}),
            steps: finalSteps,
            artifacts: finalArtifacts,
            ...(emittedAnnotations !== undefined ? { annotations: emittedAnnotations } : {}),
            ...(emittedNotes !== undefined && emittedNotes.length > 0 ? { notes: emittedNotes } : {}),
            ...(emittedAriaSnapshot !== undefined ? { ariaSnapshot: emittedAriaSnapshot } : {}),
            workerId: workerEnv.workerId
          }

          yield* emitEvent({
            _tag: "TestFinished",
            result,
            workerId: workerEnv.workerId
          })

          if (init.options.bail === true && (result.status === "failed" || result.status === "blocked")) {
            bailed = true
          }
        }
      )

      const shutdownTeardownFailures: Array<Reporter.TestFailure> = []

      const computeUnitTeardownBudgetMs = (unit: AssignUnitMessage): number => {
        let maxTestTd = defaultTeardownMs
        for (const id of unit.testIds) {
          const t = testById.get(id)
          if (t === undefined) continue
          const base = Duration.toMillis(Duration.fromInputUnsafe(t.config.teardownTimeout))
          if (base > maxTestTd) maxTestTd = base
          for (const f of Planner.collectAllFixtures(Planner.unwrapScopedFixtures(t.fixtures), t.overridesById)) {
            if ((f.tier === "test" || f.tier === "attempt") && f.teardownTimeout !== undefined) {
              const ms = Duration.toMillis(Duration.fromInputUnsafe(f.teardownTimeout))
              if (ms > maxTestTd) maxTestTd = ms
            }
          }
        }
        let suiteSum = 0
        for (const sk of unit.suiteKeysToClose) {
          const entry = suiteStores.get(sk)
          if (entry !== undefined) {
            suiteSum += entry.store.teardownBudgetMs
          }
        }
        return Math.max(defaultTeardownMs, maxTestTd * 2 + suiteSum + 1_000)
      }

      const executeWorkUnit = Effect.fnUntraced(function*(unit: AssignUnitMessage) {
        const unitTeardownFailures: Array<Reporter.TestFailure> = []
        const unitTests: Array<Planner.PlannedTest> = []
        for (const id of unit.testIds) {
          const t = testById.get(id)
          if (t !== undefined) unitTests.push(t)
        }

        // Preserve strict declaration order when all tests in the unit share a sequential lock
        const isFullySequential = unitTests.length > 1 &&
          unitTests[0]!.concurrencyBindings.some((cb) =>
            cb.limit === 1 &&
            unitTests.every((t) => t.concurrencyBindings.some((c) => c.key === cb.key))
          )

        const runUnitTests = Effect.forEach(
          unitTests,
          (t) =>
            runSingleTest(t, unitTeardownFailures).pipe(
              Effect.catch(() => Effect.void)
            ),
          { concurrency: isFullySequential ? 1 : "unbounded", discard: true }
        )

        yield* runUnitTests.pipe(
          Effect.onExit((exit) =>
            Effect.gen(function*() {
              const scopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit) ? exit : Exit.void
              for (let i = unit.suiteKeysToClose.length - 1; i >= 0; i--) {
                const suiteKey = unit.suiteKeysToClose[i]!
                const td = yield* closeSuiteEntry(suiteKey, scopeExit)
                if (td !== undefined) unitTeardownFailures.push(td)
              }
              if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                for (const td of unitTeardownFailures) shutdownTeardownFailures.push(td)
              }
            })
          )
        )

        const sent = !shuttingDown && !disconnected
          ? yield* sendSafe({
            _tag: "UnitDone",
            unitId: unit.unitId,
            teardownFailures: unitTeardownFailures
          })
          : false
        if (!sent) {
          for (const td of unitTeardownFailures) shutdownTeardownFailures.push(td)
        }
      })

      // Main pull-based work loop: cap unit prefetch depth at 2 so I/O-bound single-test
      // units stay pipelined without draining the coordinator queue upfront (multi-test
      // suites still run inner tests concurrently up to workerConcurrencySemaphore).
      const maxInFlight = Math.min(2, finiteConcurrency)

      // Send initial RequestWork permits BEFORE Ready so that when the coordinator observes
      // all workers Ready, every worker is already registered in readyWorkers and receives
      // top-priority work fairly without starving the last-ready worker.
      for (let i = 0; i < maxInFlight; i++) {
        const requested = yield* sendSafe({ _tag: "RequestWork" })
        if (!requested) {
          yield* Fiber.interrupt(readerFiber)
          return
        }
      }
      const readySent = yield* sendSafe({ _tag: "Ready", ok: true })
      if (!readySent) {
        yield* Fiber.interrupt(readerFiber)
        return
      }

      const pullSlotLoop = Effect.gen(function*() {
        let needRequest = false
        while (true) {
          if (shuttingDown || disconnected) break
          if (needRequest) {
            const requested = yield* sendSafe({ _tag: "RequestWork" })
            if (!requested) break
          }
          needRequest = true
          const next = yield* Effect.raceFirst(
            Queue.take(workQueue),
            Effect.as(Deferred.await(shutdownDeferred), { _tag: "Shutdown" as const })
          )
          if (next._tag === "Shutdown") break

          const unitTeardownBudgetMs = computeUnitTeardownBudgetMs(next)
          const unitFiber = yield* Effect.forkDetach(executeWorkUnit(next))
          const unitRace = yield* Effect.raceFirst(
            Effect.as(Fiber.join(unitFiber), "Done" as const),
            Effect.as(Deferred.await(shutdownDeferred), "Shutdown" as const)
          )
          if (unitRace === "Shutdown") {
            yield* Stores.interruptWithLiveTimeout(unitFiber, liveClock, unitTeardownBudgetMs)
            break
          }
        }
      })

      if (maxInFlight === 1) {
        yield* pullSlotLoop
      } else {
        yield* Effect.forEach(
          Array.from({ length: maxInFlight }, (_, idx) => idx),
          () => pullSlotLoop,
          { concurrency: "unbounded", discard: true }
        )
      }

      // Strict LIFO shutdown of all remaining worker stores BEFORE acknowledging Shutdown
      for (const done of Array.from(activeSharedReleases)) {
        yield* Deferred.await(done)
      }

      for (let i = sharedRegistryOrder.length - 1; i >= 0; i--) {
        const item = sharedRegistryOrder[i]!
        if (item._tag === "Suite") {
          const td = yield* closeSuiteEntry(item.key, Exit.void)
          if (td !== undefined) shutdownTeardownFailures.push(td)
        } else {
          const tds = yield* closeMatrixEntry(item.key, Exit.void)
          for (const td of tds) shutdownTeardownFailures.push(td)
        }
      }

      const workerTd = yield* Stores.closeScopeWithLiveTimeout(
        workerStore.scope,
        Exit.void,
        liveClock,
        workerStore.teardownBudgetMs,
        `worker#${workerEnv.workerId}`
      )
      if (workerTd !== undefined) shutdownTeardownFailures.push(workerTd)

      const globalTd = yield* Stores.closeScopeWithLiveTimeout(
        globalStore.scope,
        Exit.void,
        liveClock,
        globalStore.teardownBudgetMs,
        `worker#${workerEnv.workerId}:global`
      )
      if (globalTd !== undefined) shutdownTeardownFailures.push(globalTd)

      if (!disconnected) {
        yield* sendSafe({
          _tag: "ShutdownAck",
          teardownFailures: shutdownTeardownFailures
        })
        yield* Effect.raceFirst(
          Fiber.await(readerFiber).pipe(Effect.asVoid),
          liveClock.sleep(Duration.millis(100))
        )
      }

      yield* Fiber.interrupt(readerFiber)
    })
  )
})
