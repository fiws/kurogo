import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Socket from "effect/socket/Socket"
import type * as SocketServer from "effect/socket/SocketServer"
import * as Reporter from "../Reporter.ts"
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
 * Computes a deterministic 64-bit hex fingerprint (pair of FNV-1a 32-bit hashes)
 * across planned tests so the coordinator detects non-deterministic spec modules
 * across worker processes immediately during handshake.
 *
 * @internal
 */
export const computePlanFingerprint = (plannedTests: ReadonlyArray<Planner.PlannedTest>): string => {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const feed = (str: string): void => {
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i)
      h1 ^= code
      h1 = Math.imul(h1, 0x01000193)
      h2 ^= code ^ ((i + 1) & 0xff)
      h2 = Math.imul(h2, 0x85ebca6b)
    }
  }
  feed(String(plannedTests.length))
  for (const t of plannedTests) {
    feed("\x1e")
    feed(t.id)
    feed("\x1f")
    feed(t.path.join("\0"))
    feed("\x1f")
    feed(stripQueryFromSite(t.site))
    feed("\x1f")
    feed(t.config.skipReason ?? "")
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
}

const StringOrArray = Schema.Union([Schema.String, Schema.Array(Schema.String)])

/** @internal */
export const SerializedRunOptions = Schema.Struct({
  filter: Schema.optional(StringOrArray),
  tag: Schema.optional(StringOrArray),
  files: Schema.optional(StringOrArray),
  cwd: Schema.optional(Schema.String),
  seed: Schema.optional(Schema.Number),
  replay: Schema.optional(Schema.String),
  forbidOnly: Schema.optional(Schema.Boolean),
  bail: Schema.optional(Schema.Boolean),
  artifactsDir: Schema.optional(Schema.String),
  concurrency: Schema.optional(Schema.Int)
})

/** @internal */
export type SerializedRunOptions = typeof SerializedRunOptions.Type

/** @internal */
export const serializeRunOptions = (options: Planner.RunOptionsInternal): SerializedRunOptions => ({
  ...(options.filter !== undefined ? { filter: options.filter } : {}),
  ...(options.tag !== undefined ? { tag: options.tag } : {}),
  ...(options.files !== undefined ? { files: options.files } : {}),
  ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  ...(options.seed !== undefined ? { seed: options.seed } : {}),
  ...(options.replay !== undefined ? { replay: options.replay } : {}),
  ...(options.forbidOnly !== undefined ? { forbidOnly: options.forbidOnly } : {}),
  ...(options.bail !== undefined ? { bail: options.bail } : {}),
  ...(options.artifactsDir !== undefined ? { artifactsDir: options.artifactsDir } : {}),
  ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {})
})

/** @internal */
export const GlobalAcquireOutcome = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("Value"),
    payload: Schema.Unknown
  }),
  Schema.Struct({
    _tag: Schema.tag("Setup")
  }),
  Schema.Struct({
    _tag: Schema.tag("Rpc"),
    endpointKey: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Failed"),
    failure: Reporter.TestFailure,
    blocked: Schema.Boolean
  })
])

/** @internal */
export type GlobalAcquireOutcome = typeof GlobalAcquireOutcome.Type

/** @internal */
export const WorkerToCoordinator = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("Auth"),
    token: Schema.String,
    workerId: Schema.Int,
    workerIndex: Schema.Int
  }),
  Schema.Struct({
    _tag: Schema.tag("Ready"),
    ok: Schema.Boolean,
    error: Schema.optional(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("RequestWork")
  }),
  Schema.Struct({
    _tag: Schema.tag("AcquireGlobal"),
    reqId: Schema.Int,
    fixtureKey: Schema.String,
    ambientGlobalKeys: Schema.Array(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("AcquirePermits"),
    reqId: Schema.Int,
    keys: Schema.Array(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("ReleasePermits"),
    reqId: Schema.Int,
    keys: Schema.Array(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("Event"),
    event: Reporter.RunnerEvent
  }),
  Schema.Struct({
    _tag: Schema.tag("Artifact"),
    testId: Schema.String,
    attempt: Schema.Int,
    artifact: Reporter.ArtifactRef,
    dataBase64: Schema.optional(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("UnitDone"),
    unitId: Schema.Int,
    teardownFailures: Schema.Array(Reporter.TestFailure)
  }),
  Schema.Struct({
    _tag: Schema.tag("MatrixReleased"),
    reqId: Schema.Int,
    matrixKey: Schema.String,
    teardownFailures: Schema.Array(Reporter.TestFailure)
  }),
  Schema.Struct({
    _tag: Schema.tag("SuiteReleased"),
    reqId: Schema.Int,
    suiteKey: Schema.String,
    teardownFailures: Schema.Array(Reporter.TestFailure)
  }),
  Schema.Struct({
    _tag: Schema.tag("RpcToServer"),
    endpointKey: Schema.String,
    clientId: Schema.Int,
    payload: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("ShutdownAck"),
    teardownFailures: Schema.Array(Reporter.TestFailure)
  })
])

/** @internal */
export type WorkerToCoordinator = typeof WorkerToCoordinator.Type

/** @internal */
export const CoordinatorToWorker = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("Init"),
    options: SerializedRunOptions,
    planFingerprint: Schema.String,
    totalTests: Schema.Int,
    crossWorkerPermitKeys: Schema.Array(Schema.String),
    captureArtifacts: Schema.optional(Schema.Boolean)
  }),
  Schema.Struct({
    _tag: Schema.tag("AssignUnit"),
    unitId: Schema.Int,
    testIds: Schema.Array(Schema.String),
    suiteKeysToClose: Schema.Array(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("GlobalResult"),
    reqId: Schema.Int,
    outcome: GlobalAcquireOutcome
  }),
  Schema.Struct({
    _tag: Schema.tag("PermitsGranted"),
    reqId: Schema.Int
  }),
  Schema.Struct({
    _tag: Schema.tag("ReleaseMatrix"),
    reqId: Schema.Int,
    matrixKey: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("ReleaseSuite"),
    reqId: Schema.Int,
    suiteKey: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Bail")
  }),
  Schema.Struct({
    _tag: Schema.tag("RpcToClient"),
    endpointKey: Schema.String,
    clientId: Schema.Int,
    payload: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Shutdown")
  })
])

/** @internal */
export type CoordinatorToWorker = typeof CoordinatorToWorker.Type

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
