import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fnv1a from "effect/encoding/Fnv1a"
import * as Predicate from "effect/Predicate"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Socket from "effect/socket/Socket"
import type * as SocketServer from "effect/socket/SocketServer"
import type * as Reporter from "../Reporter.ts"
import type * as Planner from "./planner.ts"

/** @internal */
export const WORKER_ENV = {
  PORT: "KUROGO_WORKER_PORT",
  TOKEN: "KUROGO_WORKER_TOKEN",
  ID: "KUROGO_WORKER_ID",
  INDEX: "KUROGO_WORKER_INDEX",
  COUNT: "KUROGO_WORKER_COUNT"
} as const

/** @internal */
export interface WorkerEnvConfig {
  readonly port: number
  readonly token: string
  readonly workerId: number
  readonly workerIndex: number
  readonly workerCount: number
}

const getRuntimeEnv = (): Readonly<Record<string, string | undefined>> => {
  const proc = (globalThis as {
    readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> | undefined } | undefined
  }).process
  return proc?.env ?? {}
}

/** @internal */
export const readWorkerEnv = (
  env: Readonly<Record<string, string | undefined>> = getRuntimeEnv()
): WorkerEnvConfig | undefined => {
  const rawPort = env[WORKER_ENV.PORT]
  const token = env[WORKER_ENV.TOKEN]
  const rawId = env[WORKER_ENV.ID]
  const rawIndex = env[WORKER_ENV.INDEX]
  const rawCount = env[WORKER_ENV.COUNT]
  if (rawPort === undefined || token === undefined || token.length === 0) return undefined
  const port = Number(rawPort)
  const workerId = Number(rawId ?? "0")
  const workerIndex = Number(rawIndex ?? "0")
  const workerCount = Number(rawCount ?? "1")
  if (!Number.isInteger(port) || port <= 0) return undefined
  if (!Number.isInteger(workerId) || workerId < 0) return undefined
  if (!Number.isInteger(workerIndex) || workerIndex < 0) return undefined
  if (!Number.isInteger(workerCount) || workerCount < 1) return undefined
  return { port, token, workerId, workerIndex, workerCount }
}

/** @internal */
export const clearWorkerEnv = (
  env?: Record<string, string | undefined> | undefined
): void => {
  const target = env ?? (globalThis as {
    readonly process?: { readonly env?: Record<string, string | undefined> | undefined } | undefined
  }).process?.env
  if (target === undefined) return
  delete target[WORKER_ENV.PORT]
  delete target[WORKER_ENV.TOKEN]
  delete target[WORKER_ENV.ID]
  delete target[WORKER_ENV.INDEX]
  delete target[WORKER_ENV.COUNT]
}

/** @internal */
export const generateAuthToken = (): string => {
  const bytes = new Uint8Array(24)
  const cryptoObj = (globalThis as {
    readonly crypto?: { readonly getRandomValues?: (arr: Uint8Array) => Uint8Array } | undefined
  }).crypto
  if (cryptoObj?.getRandomValues !== undefined) {
    cryptoObj.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      // @effect-diagnostics-next-line globalRandom:off
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  let hex = ""
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0")
  }
  return hex
}

const stripQueryFromSite = (site: string): string => site.replace(/\?[^:)\s]+/g, "")

/**
 * Computes a deterministic 64-bit FNV-1a hex fingerprint across planned tests
 * so the coordinator detects non-deterministic spec modules across worker
 * processes immediately during handshake.
 *
 * @internal
 */
export const computePlanFingerprint = (plannedTests: ReadonlyArray<Planner.PlannedTest>): string => {
  let h = Fnv1a.hash64(String(plannedTests.length))
  for (const t of plannedTests) {
    h = Fnv1a.hash64(
      `\x1e${t.id}\x1f${t.path.join("\0")}\x1f${stripQueryFromSite(t.site)}\x1f${t.config.skipReason ?? ""}`,
      h
    )
  }
  return h.toString(16).padStart(16, "0")
}

type StringOrArray = string | ReadonlyArray<string>

/** @internal */
export interface SerializedRunOptions {
  readonly filter?: StringOrArray | undefined
  readonly tag?: StringOrArray | undefined
  readonly files?: StringOrArray | undefined
  readonly testKeys?: ReadonlyArray<string> | undefined
  readonly cwd?: string | undefined
  readonly seed?: number | undefined
  readonly replay?: string | undefined
  readonly forbidOnly?: boolean | undefined
  readonly bail?: boolean | undefined
  readonly artifactsDir?: string | undefined
  readonly concurrency?: number | undefined
}

/** @internal */
export const serializeRunOptions = (options: Planner.RunOptionsInternal): SerializedRunOptions => ({
  ...(options.filter !== undefined ? { filter: options.filter } : {}),
  ...(options.tag !== undefined ? { tag: options.tag } : {}),
  ...(options.files !== undefined ? { files: options.files } : {}),
  ...(options.testKeys !== undefined ? { testKeys: options.testKeys } : {}),
  ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  ...(options.seed !== undefined ? { seed: options.seed } : {}),
  ...(options.replay !== undefined ? { replay: options.replay } : {}),
  ...(options.forbidOnly !== undefined ? { forbidOnly: options.forbidOnly } : {}),
  ...(options.bail !== undefined ? { bail: options.bail } : {}),
  ...(options.artifactsDir !== undefined ? { artifactsDir: options.artifactsDir } : {}),
  ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {})
})

/** @internal */
export type GlobalAcquireOutcome =
  | {
    readonly _tag: "Value"
    readonly payload: unknown
    readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
  }
  | {
    readonly _tag: "Setup"
    readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
  }
  | {
    readonly _tag: "Rpc"
    readonly endpointKey: string
    readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
  }
  | {
    readonly _tag: "Failed"
    readonly failure: Reporter.TestFailure
    readonly blocked: boolean
    readonly annotations?: ReadonlyArray<readonly [string, string]> | undefined
  }

/** @internal */
export type WorkerToCoordinator =
  | {
    readonly _tag: "Auth"
    readonly token: string
    readonly workerId: number
    readonly workerIndex: number
  }
  | {
    readonly _tag: "Ready"
    readonly ok: boolean
    readonly error?: string | undefined
  }
  | { readonly _tag: "RequestWork" }
  | {
    readonly _tag: "AcquireGlobal"
    readonly reqId: number
    readonly fixtureKey: string
    readonly ambientGlobalKeys: ReadonlyArray<string>
  }
  | {
    readonly _tag: "AcquirePermits"
    readonly reqId: number
    readonly keys: ReadonlyArray<string>
  }
  | {
    readonly _tag: "ReleasePermits"
    readonly reqId: number
    readonly keys: ReadonlyArray<string>
  }
  | {
    readonly _tag: "Event"
    readonly event: Reporter.RunnerEvent
  }
  | {
    readonly _tag: "Artifact"
    readonly testId: string
    readonly attempt: number
    readonly artifact: Reporter.ArtifactRef
    readonly dataBase64?: string | undefined
  }
  | {
    readonly _tag: "UnitDone"
    readonly unitId: number
    readonly teardownFailures: ReadonlyArray<Reporter.TestFailure>
  }
  | {
    readonly _tag: "MatrixReleased"
    readonly reqId: number
    readonly matrixKey: string
    readonly teardownFailures: ReadonlyArray<Reporter.TestFailure>
  }
  | {
    readonly _tag: "SuiteReleased"
    readonly reqId: number
    readonly suiteKey: string
    readonly teardownFailures: ReadonlyArray<Reporter.TestFailure>
  }
  | {
    readonly _tag: "RpcToServer"
    readonly endpointKey: string
    readonly clientId: number
    readonly payload: string
  }
  | {
    readonly _tag: "ShutdownAck"
    readonly teardownFailures: ReadonlyArray<Reporter.TestFailure>
  }

/** @internal */
export type CoordinatorToWorker =
  | {
    readonly _tag: "Init"
    readonly options: SerializedRunOptions
    readonly planFingerprint: string
    readonly totalTests: number
    readonly crossWorkerPermitKeys: ReadonlyArray<string>
    readonly captureArtifacts?: boolean | undefined
  }
  | {
    readonly _tag: "AssignUnit"
    readonly unitId: number
    readonly testIds: ReadonlyArray<string>
    readonly suiteKeysToClose: ReadonlyArray<string>
  }
  | {
    readonly _tag: "GlobalResult"
    readonly reqId: number
    readonly outcome: GlobalAcquireOutcome
  }
  | {
    readonly _tag: "PermitsGranted"
    readonly reqId: number
  }
  | {
    readonly _tag: "ReleaseMatrix"
    readonly reqId: number
    readonly matrixKey: string
  }
  | {
    readonly _tag: "ReleaseSuite"
    readonly reqId: number
    readonly suiteKey: string
  }
  | { readonly _tag: "Bail" }
  | {
    readonly _tag: "RpcToClient"
    readonly endpointKey: string
    readonly clientId: number
    readonly payload: string
  }
  | { readonly _tag: "Shutdown" }

const parseTaggedIpcMessage = <T extends { readonly _tag: string }>(line: string): T => {
  const parsed: unknown = JSON.parse(line)
  if (!Predicate.isObject(parsed) || !Predicate.isString(parsed._tag)) {
    throw new TypeError("Malformed worker IPC message: expected object with string _tag")
  }
  return parsed as unknown as T
}

/** @internal */
export const encodeWorkerMsg = (msg: WorkerToCoordinator): string => JSON.stringify(msg)
/** @internal */
export const decodeWorkerMsg = (line: string): WorkerToCoordinator => parseTaggedIpcMessage<WorkerToCoordinator>(line)
/** @internal */
export const encodeCoordinatorMsg = (msg: CoordinatorToWorker): string => JSON.stringify(msg)
/** @internal */
export const decodeCoordinatorMsg = (line: string): CoordinatorToWorker =>
  parseTaggedIpcMessage<CoordinatorToWorker>(line)

/** @internal */
export interface LineConnection<Send, Receive> {
  readonly send: (message: Send) => Effect.Effect<void, Socket.SocketError>
  readonly run: (onMessage: (message: Receive) => Effect.Effect<void>) => Effect.Effect<void, Socket.SocketError>
}

const makeSocketClosedError = (): Socket.SocketError =>
  new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code: 1006 })
  })

/**
 * Wraps a bidirectional Effect `Socket.Socket` in an NDJSON line-framed message
 * channel, handling arbitrary TCP chunk boundaries with a per-connection UTF-8
 * decoder and racing writes against reader closure so `NodeSocket.makeNet`'s
 * internal reconnect latch can never deadlock on `ECONNREFUSED` or disconnect.
 *
 * @internal
 */
export const makeLineConnection = <Send, Receive>(
  socket: Socket.Socket,
  encode: (msg: Send) => string,
  decode: (line: string) => Receive
): Effect.Effect<LineConnection<Send, Receive>, never, Scope.Scope> =>
  Effect.gen(function*() {
    const connScope = yield* Effect.scope
    const writer = yield* socket.writer
    const writeSem = Semaphore.makeUnsafe(1)
    let closed = false
    const closedDeferred = Deferred.makeUnsafe<void>()

    const markClosed: Effect.Effect<void> = Effect.sync(() => {
      closed = true
    }).pipe(Effect.andThen(Deferred.succeed(closedDeferred, undefined)), Effect.asVoid)

    yield* Scope.addFinalizer(connScope, markClosed)

    const send = (message: Send): Effect.Effect<void, Socket.SocketError> =>
      Effect.suspend(() => {
        if (closed) return Effect.fail(makeSocketClosedError())
        return writeSem.withPermits(1)(
          Effect.suspend(() => {
            if (closed) return Effect.fail(makeSocketClosedError())
            const line = `${encode(message)}\n`
            return Effect.raceFirst(
              writer.write(line),
              Deferred.await(closedDeferred).pipe(Effect.andThen(Effect.fail(makeSocketClosedError())))
            )
          })
        )
      })

    const run = (onMessage: (message: Receive) => Effect.Effect<void>): Effect.Effect<void, Socket.SocketError> =>
      Effect.scoped(
        Effect.gen(function*() {
          // Allocate a fresh streaming TextDecoder per connection so multi-byte UTF-8
          // trailing bytes never leak across concurrent worker connections.
          const decoder = new TextDecoder()
          const reader = yield* socket.reader
          let remainder = ""
          while (true) {
            const chunks = yield* reader.pull
            for (const chunk of chunks) {
              const text = Predicate.isString(chunk) ? chunk : decoder.decode(chunk, { stream: true })
              remainder += text
              let newlineIdx = remainder.indexOf("\n")
              while (newlineIdx !== -1) {
                const rawLine = remainder.slice(0, newlineIdx).replace(/\r$/, "")
                remainder = remainder.slice(newlineIdx + 1)
                if (rawLine.length > 0) {
                  let decoded: Receive
                  try {
                    decoded = decode(rawLine)
                  } catch (cause) {
                    return yield* Effect.fail(
                      new Socket.SocketError({
                        reason: new Socket.SocketReadError({ cause })
                      })
                    )
                  }
                  yield* onMessage(decoded)
                }
                newlineIdx = remainder.indexOf("\n")
              }
            }
          }
        })
      ).pipe(
        Effect.catchIf(
          (err) => err.reason._tag === "SocketCloseError" && err.reason.code === 1000,
          () => Effect.void
        ),
        Effect.ensuring(markClosed)
      )

    return { send, run } as const
  })

/** @internal */
export class WorkerTransportError extends Data.TaggedError("WorkerTransportError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/** @internal */
export interface WorkerTransport {
  readonly listen: Effect.Effect<
    {
      readonly port: number
      readonly server: SocketServer.SocketServer["Service"]
    },
    WorkerTransportError,
    Scope.Scope
  >
  readonly connect: (port: number) => Effect.Effect<Socket.Socket, WorkerTransportError, Scope.Scope>
}

/** @internal */
export const WorkerTransportRef: Context.Reference<WorkerTransport | undefined> = Context.Reference<
  WorkerTransport | undefined
>("kurogo/testing/internal/WorkerTransport", {
  defaultValue: () => undefined
})

interface NodeSocketServerModule {
  readonly make: (options: {
    readonly host: string
    readonly port: number
    readonly noDelay?: boolean | undefined
  }) => Effect.Effect<
    SocketServer.SocketServer["Service"],
    SocketServer.SocketServerError,
    Scope.Scope
  >
}

interface NodeSocketModule {
  readonly makeNet: (options: {
    readonly host: string
    readonly port: number
    readonly noDelay?: boolean | undefined
    readonly openTimeout?: string | undefined
  }) => Effect.Effect<Socket.Socket>
}

/**
 * Dynamically loads `@effect/platform-node`'s `NodeSocketServer` and `NodeSocket`
 * so `packages/kurogo/src/` retains zero static `node:*` or `@effect/platform-node`
 * imports.
 *
 * @internal
 */
export const loadNodeSocketTransport = (): WorkerTransport => {
  const loadModules = Effect.tryPromise({
    try: async () => {
      const [serverMod, socketMod] = await Promise.all([
        import("@effect/platform-node/NodeSocketServer") as unknown as Promise<NodeSocketServerModule>,
        import("@effect/platform-node/NodeSocket") as unknown as Promise<NodeSocketModule>
      ])
      return { serverMod, socketMod } as const
    },
    catch: (cause) =>
      new WorkerTransportError({
        message: `Multi-worker execution requires "@effect/platform-node" for TCP IPC (${
          cause instanceof Error ? cause.message : String(cause)
        }). Install it with: pnpm add -D @effect/platform-node`,
        cause
      })
  })

  return {
    listen: Effect.gen(function*() {
      const { serverMod } = yield* loadModules
      const server = yield* serverMod.make({ host: "127.0.0.1", port: 0, noDelay: true }).pipe(
        Effect.mapError((err) =>
          new WorkerTransportError({
            message: `Failed to start coordinator TCP socket server: ${err.message}`,
            cause: err
          })
        )
      )
      if (server.address._tag !== "InetAddressV4" && server.address._tag !== "InetAddressV6") {
        return yield* new WorkerTransportError({
          message: `Unexpected coordinator socket address type: ${server.address._tag}`
        })
      }
      return { port: server.address.port, server } as const
    }),
    connect: Effect.fnUntraced(function*(port: number) {
      const { socketMod } = yield* loadModules
      return yield* socketMod.makeNet({ host: "127.0.0.1", port, noDelay: true, openTimeout: "10 seconds" })
    })
  }
}
