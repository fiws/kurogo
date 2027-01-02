/**
 * Managed application server fixtures for `kurogo/testing`.
 *
 * All three server modes — in-process Effect `HttpServer` layers
 * ({@link inProcess}), spawned external CLI commands ({@link command}), and
 * already-running endpoints ({@link external}) — provide the exact same
 * {@link AppServer} service so browser tests never hardcode URLs or ports.
 *
 * **Example** (Spawning a managed Vite dev server or targeting an external URL)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as Assert from "effect/testing/Assert"
 * import { AppServer, Spec } from "kurogo/testing"
 *
 * const ViteServer = AppServer.command("app/Vite", {
 *   command: "pnpm",
 *   args: ["vite", "--port", "0"],
 *   ready: AppServer.readyLogUrl(/Local:\s+(https?:\/\/\S+)/),
 *   buildTimeout: "30 seconds"
 * })
 *
 * const StagingServer = AppServer.external("app/Staging", "http://127.0.0.1:3000", {
 *   healthPath: "/health"
 * })
 *
 * export const serverSpec = Spec.test("reads dynamic server URL", () =>
 *   Effect.gen(function*() {
 *     const server = yield* AppServer.AppServer
 *     Assert.match(server.url, /^https?:\/\//)
 *   })).pipe(Spec.provide(ViteServer))
 *
 * void StagingServer
 * ```
 *
 * @stability experimental
 * @since 0.4.0
 */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpServer from "effect/http/HttpServer"
import * as Layer from "effect/Layer"
import * as NetAddress from "effect/net/NetAddress"
import * as Predicate from "effect/Predicate"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import * as Rpc from "effect/rpc/Rpc"
import type * as RpcClient from "effect/rpc/RpcClient"
import type * as RpcClientError from "effect/rpc/RpcClientError"
import * as RpcGroup from "effect/rpc/RpcGroup"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type * as Fixture from "./Fixture.ts"
import * as Ast from "./internal/ast.ts"
import * as Runtime from "./internal/runtime.ts"

const MAX_LOG_LINES = 200
const DEFAULT_HTTP_PROBE_INTERVAL: Duration.Input = "100 millis"
const HTTP_PROBE_TIMEOUT: Duration.Input = "2 seconds"
const DRAIN_GRACE_TIMEOUT: Duration.Input = "250 millis"
const OUTER_BUILD_TIMEOUT_GRACE_MS = 250
const FORCE_KILL_REAP_HEADROOM_MS = 1250

/**
 * Runtime type identifier for {@link ServerStartupError} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.4.0
 */
export const ServerStartupErrorTypeId = "~kurogo/testing/AppServer/ServerStartupError" as const

/**
 * Service exposing a running application server's resolved base URL, bounded
 * recent log lines (attached automatically to failing test artifacts), and a
 * crash-notification channel for mid-run server failures.
 *
 * @stability experimental
 * @category services
 * @since 0.4.0
 */
export class AppServer extends Context.Service<AppServer, {
  /** Resolved base URL where the running application server is listening. */
  readonly url: string
  /** Reads the bounded buffer of recent stdout/stderr log lines captured from the server. */
  readonly recentLogs: Effect.Effect<ReadonlyArray<string>>
  /** Resolves with a {@link ServerStartupError} if the server crashes unexpectedly mid-run. */
  readonly awaitCrash: Effect.Effect<ServerStartupError>
}>()("kurogo/testing/AppServer") {}

/**
 * Structured error raised when an {@link AppServer} fixture fails to boot,
 * exits prematurely, or crashes mid-run.
 *
 * @stability experimental
 * @category errors
 * @since 0.4.0
 */
export class ServerStartupError extends Schema.TaggedError<ServerStartupError>(
  "kurogo/testing/AppServer/ServerStartupError"
)("ServerStartupError", {
  /** Identifier of the application server that failed. */
  id: Schema.String,
  /** Categorized startup or crash failure mode. */
  reason: Schema.Literals(["exited-early", "crashed", "timeout", "spawn-failed", "invalid-address"]),
  /** Process exit code if the server process terminated. */
  exitCode: Schema.optional(Schema.Int),
  /** Recent captured stdout/stderr log lines from the server process. */
  logs: Schema.Array(Schema.String),
  /** Underlying spawn, readiness, or process error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ServerStartupErrorTypeId] = ServerStartupErrorTypeId

  /** Formatted failure summary including failure `reason`, `exitCode`, `cause`, and recent log tail. */
  override get message(): string {
    const header = this.exitCode !== undefined
      ? `App server "${this.id}" failed (${this.reason}, exitCode=${this.exitCode})`
      : `App server "${this.id}" failed (${this.reason})`
    const parts = [header]
    if (this.cause !== undefined) {
      const formatted = Runtime.formatUnknown(this.cause)
      if (formatted.length > 0) parts.push(`  Cause: ${formatted}`)
    }
    if (this.logs.length > 0) {
      parts.push("  Recent logs:", ...this.logs.slice(-20).map((line) => `    ${line}`))
    }
    return parts.join("\n")
  }
}

/**
 * Returns whether `u` is a {@link ServerStartupError}.
 *
 * @stability experimental
 * @category guards
 * @since 0.4.0
 */
export const isServerStartupError = (u: unknown): u is ServerStartupError =>
  Predicate.hasProperty(u, ServerStartupErrorTypeId)

/**
 * Readiness strategy used by {@link command} to detect when a spawned server
 * is accepting traffic.
 *
 * Prefer constructing probes with {@link readyLogUrl}, {@link readyLogMatch},
 * or {@link readyHttp}, or pass a raw tagged object directly.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type ReadinessProbe =
  | {
    readonly _tag: "LogUrl"
    /** Regex whose first capture group yields the bound URL (ideal with `--port 0`). */
    readonly pattern: RegExp
  }
  | {
    readonly _tag: "LogMatch"
    readonly pattern: RegExp
    readonly url: string
  }
  | {
    readonly _tag: "Http"
    readonly url: string
    readonly expectedStatus?: number | ((status: number) => boolean) | undefined
    readonly interval?: Duration.Input | undefined
  }

/**
 * Constructs a `"LogUrl"` {@link ReadinessProbe} that waits for a stdout/stderr
 * line matching `pattern` and uses the first capture group as the server's
 * bound URL (ideal with `--port 0` so parallel runs never clash on ports).
 *
 * **Example** (Extracting a dynamically bound Vite URL from stdout)
 *
 * ```ts
 * import { AppServer } from "kurogo/testing"
 *
 * const ready = AppServer.readyLogUrl(/Local:\s+(https?:\/\/\S+)/)
 * void ready
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.3
 */
export const readyLogUrl = (
  pattern: RegExp
): Extract<ReadinessProbe, { readonly _tag: "LogUrl" }> => ({
  _tag: "LogUrl",
  pattern
})

/**
 * Constructs a `"LogMatch"` {@link ReadinessProbe} that waits for a
 * stdout/stderr line matching `pattern` and resolves to the static `url`.
 *
 * **Example** (Waiting for a startup log line on a fixed URL)
 *
 * ```ts
 * import { AppServer } from "kurogo/testing"
 *
 * const ready = AppServer.readyLogMatch(/Server listening/, "http://127.0.0.1:3000")
 * void ready
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.3
 */
export const readyLogMatch = (
  pattern: RegExp,
  url: string
): Extract<ReadinessProbe, { readonly _tag: "LogMatch" }> => ({
  _tag: "LogMatch",
  pattern,
  url
})

/**
 * Constructs an `"Http"` {@link ReadinessProbe} that polls `url` over HTTP
 * until it responds with an acceptable status (2xx–3xx by default, or matching
 * `options.expectedStatus`).
 *
 * **Example** (Polling an HTTP health endpoint)
 *
 * ```ts
 * import { AppServer } from "kurogo/testing"
 *
 * const ready = AppServer.readyHttp("http://127.0.0.1:3000/health", {
 *   expectedStatus: 200,
 *   interval: "200 millis"
 * })
 * void ready
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.3
 */
export const readyHttp = (
  url: string,
  options?: {
    readonly expectedStatus?: number | ((status: number) => boolean) | undefined
    readonly interval?: Duration.Input | undefined
  } | undefined
): Extract<ReadinessProbe, { readonly _tag: "Http" }> => ({
  _tag: "Http",
  url,
  ...(options?.expectedStatus !== undefined ? { expectedStatus: options.expectedStatus } : {}),
  ...(options?.interval !== undefined ? { interval: options.interval } : {})
})

const UrlPayloadSchema = Schema.Struct({
  url: Schema.String
})

const AppServerRpcs = RpcGroup.make(
  Rpc.make("url", { success: Schema.String }),
  Rpc.make("recentLogs", { success: Schema.Array(Schema.String) }),
  Rpc.make("awaitCrash", { success: ServerStartupError })
)

const hydrateAppServerFromRpc = (
  id: string,
  client: RpcClient.FromGroup<typeof AppServerRpcs, RpcClientError.RpcClientError>
): Layer.Layer<AppServer> =>
  Layer.effect(
    AppServer,
    Effect.gen(function*() {
      const url = yield* client.url().pipe(Effect.orDie)
      const crashDeferred = yield* Deferred.make<ServerStartupError>()
      yield* client.awaitCrash().pipe(
        Effect.flatMap((err) => Deferred.succeed(crashDeferred, err)),
        Effect.catch((rpcError) =>
          Deferred.succeed(
            crashDeferred,
            new ServerStartupError({
              id,
              reason: "crashed",
              logs: ["Lost coordinator RPC connection while watching AppServer"],
              cause: rpcError
            })
          )
        ),
        Effect.asVoid,
        Effect.forkScoped({ startImmediately: true })
      )
      return AppServer.of({
        url,
        recentLogs: client.recentLogs().pipe(
          Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>))
        ),
        awaitCrash: Deferred.await(crashDeferred)
      })
    })
  )

/**
 * Configuration for spawning an external server process via {@link command}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface CommandServerOptions<R = never, T extends Fixture.Tier = "global"> {
  readonly command: string
  readonly args?: ReadonlyArray<string> | undefined
  readonly cwd?: string | undefined
  readonly env?:
    | Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>
    | Effect.Effect<Readonly<Record<string, string | Redacted.Redacted<string> | undefined>>, never, R>
    | undefined
  readonly ready: ReadinessProbe
  /**
   * When `true` and `ready` specifies a static `url` (`Http` or `LogMatch`),
   * probes that URL first and reuses the existing server without spawning or
   * killing it on teardown.
   */
  readonly reuseExisting?: boolean | undefined
  readonly tier?: T | undefined
  readonly buildTimeout?: Duration.Input | undefined
  readonly teardownTimeout?: Duration.Input | undefined
}

interface FetchResponseLike {
  readonly status: number
  readonly body?: { readonly cancel?: () => unknown } | null | undefined
}

type FetchFn = (
  input: string,
  init?: { readonly signal?: AbortSignal | undefined }
) => Promise<FetchResponseLike>

const getGlobalFetch = (): FetchFn | undefined => {
  const g = globalThis as { readonly fetch?: unknown }
  return Predicate.isFunction(g.fetch) ? (g.fetch as FetchFn) : undefined
}

const probeHttpOnce = (
  url: string,
  expectedStatus?: number | ((status: number) => boolean) | undefined
): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    const fetchFn = getGlobalFetch()
    if (fetchFn === undefined) return Effect.succeed(false)
    return Effect.gen(function*() {
      const res = yield* Effect.tryPromise({
        try: (signal) => fetchFn(url, { signal }),
        catch: () => false
      })
      const ok = expectedStatus === undefined
        ? res.status >= 200 && res.status < 400
        : Predicate.isFunction(expectedStatus)
        ? expectedStatus(res.status)
        : res.status === expectedStatus
      yield* Effect.tryPromise({
        try: () => Promise.resolve(res.body?.cancel?.()),
        catch: () => undefined
      }).pipe(Effect.ignore)
      return ok
    }).pipe(
      Effect.catch(() => Effect.succeed(false)),
      Effect.timeoutOrElse({
        duration: HTTP_PROBE_TIMEOUT,
        orElse: () => Effect.succeed(false)
      })
    )
  })

const pollHttpUntilReady = (
  url: string,
  expectedStatus: number | ((status: number) => boolean) | undefined,
  interval: Duration.Input
): Effect.Effect<string> =>
  probeHttpOnce(url, expectedStatus).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(interval),
      until: (ready) => ready
    }),
    Effect.as(url)
  )

const pushLogLine = (ring: Array<string>, line: string): void => {
  const trimmed = line.trimEnd()
  if (trimmed.length === 0) return
  ring.push(trimmed)
  if (ring.length > MAX_LOG_LINES) {
    ring.splice(0, ring.length - MAX_LOG_LINES)
  }
}

const formatHttpAddress = (address: HttpServer.HttpServer["Service"]["address"]): string | undefined => {
  if (address._tag === "InetAddressV4" || address._tag === "InetAddressV6") {
    const formatted = NetAddress.formatSocketAddress(address)
    const normalized = formatted.startsWith("0.0.0.0:")
      ? `127.0.0.1:${formatted.slice("0.0.0.0:".length)}`
      : formatted.startsWith("[::]:")
      ? `127.0.0.1:${formatted.slice("[::]:".length)}`
      : formatted
    return `http://${normalized}`
  }
  return undefined
}

/**
 * Wraps an in-process Effect `HttpServer` layer (such as `HttpRouter.serve(...)`
 * backed by `NodeHttpServer.layer(createServer, { port: 0 })`) as a typed
 * {@link AppServer} fixture.
 *
 * **Details**
 *
 * Defaults to `"worker"` tier so each worker runs its own ephemeral `port: 0`
 * server with zero port conflicts and can share in-process fake backend
 * `Layer`s with tests. Pass `{ tier: "global" }` to run a single shared
 * in-process server in the coordinator across all workers.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const inProcess: {
  <E, R>(
    id: string,
    serverLayer: Layer.Layer<HttpServer.HttpServer, E, R>,
    options?: {
      readonly tier?: undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Fixture.Fixture<AppServer, E | ServerStartupError, R, "worker", "live">
  <E, R, T extends Fixture.Tier>(
    id: string,
    serverLayer: Layer.Layer<HttpServer.HttpServer, E, R>,
    options: {
      readonly tier: T
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    }
  ): Fixture.Fixture<AppServer, E | ServerStartupError, R, T, "live">
  <E, R, T extends Fixture.Tier = "worker">(
    id: string,
    serverLayer: Layer.Layer<HttpServer.HttpServer, E, R>,
    options?: {
      readonly tier?: T | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Fixture.Fixture<AppServer, E | ServerStartupError, R, T | "worker", "live">
} = (<E, R, T extends Fixture.Tier = "worker">(
  id: string,
  serverLayer: Layer.Layer<HttpServer.HttpServer, E, R>,
  options?: {
    readonly tier?: T | undefined
    readonly buildTimeout?: Duration.Input | undefined
    readonly teardownTimeout?: Duration.Input | undefined
  } | undefined
): Fixture.Fixture<AppServer, E | ServerStartupError, R, Fixture.Tier, "live"> => {
  const tier = (options?.tier ?? "worker") as T
  const fixtureOptions = {
    clock: "live" as const,
    ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
    ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {})
  }

  if (tier === "global") {
    const setup = Effect.gen(function*() {
      const ctx = yield* Layer.build(serverLayer)
      const server = Context.get(ctx, HttpServer.HttpServer)
      const url = formatHttpAddress(server.address)
      if (url === undefined) {
        return yield* new ServerStartupError({
          id,
          reason: "invalid-address",
          logs: [`Unsupported HttpServer address type: ${server.address._tag}`]
        })
      }
      return { url }
    })

    return Ast.makeGlobalFixture<AppServer, E | ServerStartupError, R, "live">(
      id,
      {
        _tag: "Value",
        schema: UrlPayloadSchema,
        setup: setup as Effect.Effect<unknown, unknown, unknown>,
        hydrate: ((data: { readonly url: string }) =>
          Layer.succeed(
            AppServer,
            AppServer.of({
              url: data.url,
              recentLogs: Effect.succeed([]),
              awaitCrash: Effect.never
            })
          )) as (data: unknown) => Layer.Layer<never, unknown, unknown>
      },
      fixtureOptions
    )
  }

  const builtLayer: Layer.Layer<AppServer, E | ServerStartupError, R> = Layer.effect(
    AppServer,
    Effect.gen(function*() {
      const server = yield* HttpServer.HttpServer
      const url = formatHttpAddress(server.address)
      if (url === undefined) {
        return yield* new ServerStartupError({
          id,
          reason: "invalid-address",
          logs: [`Unsupported HttpServer address type: ${server.address._tag}`]
        })
      }
      return AppServer.of({
        url,
        recentLogs: Effect.succeed([]),
        awaitCrash: Effect.never
      })
    })
  ).pipe(Layer.provide(serverLayer))

  return Ast.makeTierFixture(tier, id, builtLayer, fixtureOptions)
}) as typeof inProcess

/**
 * Spawns an external CLI server process (`vite`, `pnpm dev`, Go/Rust binary,
 * etc.) in a managed `Scope`, waits for {@link ReadinessProbe}, drains stdout
 * and stderr continuously into a bounded ring buffer, and terminates the
 * process cleanly (SIGTERM -> `teardownTimeout` -> SIGKILL) when the fixture
 * tier closes.
 *
 * Defaults to `"global"` tier (starting once in the coordinator and forwarding
 * `{ url }`, `recentLogs`, and mid-run `awaitCrash` signals to every worker).
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const command: {
  <R = never>(
    id: string,
    options: Omit<CommandServerOptions<R, "global">, "tier"> & { readonly tier?: undefined }
  ): Fixture.Fixture<AppServer, ServerStartupError, ChildProcessSpawner.ChildProcessSpawner | R, "global", "live">
  <R = never, T extends Fixture.Tier = "global">(
    id: string,
    options: CommandServerOptions<R, T> & { readonly tier: T }
  ): Fixture.Fixture<AppServer, ServerStartupError, ChildProcessSpawner.ChildProcessSpawner | R, T, "live">
  <R = never, T extends Fixture.Tier = "global">(
    id: string,
    options: CommandServerOptions<R, T>
  ): Fixture.Fixture<
    AppServer,
    ServerStartupError,
    ChildProcessSpawner.ChildProcessSpawner | R,
    T | "global",
    "live"
  >
} = (<R = never, T extends Fixture.Tier = "global">(
  id: string,
  options: CommandServerOptions<R, T>
): Fixture.Fixture<
  AppServer,
  ServerStartupError,
  ChildProcessSpawner.ChildProcessSpawner | R,
  Fixture.Tier,
  "live"
> => {
  const tier = (options.tier ?? "global") as T
  const buildTimeout = options.buildTimeout ?? "30 seconds"
  const teardownTimeout = options.teardownTimeout ?? "10 seconds"
  const teardownMs = Math.max(100, Duration.toMillis(Duration.fromInputUnsafe(teardownTimeout)))
  // Reserve headroom inside `teardownTimeout` for NodeChildProcessSpawner's SIGKILL escalation
  // and POSIX process-group reaping so SIGTERM-ignoring trees terminate before scope teardown times out.
  const forceKillAfter = Duration.millis(
    teardownMs > FORCE_KILL_REAP_HEADROOM_MS + 250
      ? teardownMs - FORCE_KILL_REAP_HEADROOM_MS
      : Math.max(50, Math.floor(teardownMs * 0.5))
  )

  const compiledPattern: RegExp | undefined = options.ready._tag === "LogUrl" || options.ready._tag === "LogMatch"
    ? new RegExp(options.ready.pattern.source, options.ready.pattern.flags.replace(/[gy]/g, ""))
    : undefined

  const matchLine = (line: string): string | undefined => {
    if (compiledPattern === undefined) return undefined
    if (options.ready._tag === "LogUrl") {
      const match = compiledPattern.exec(line)
      return match !== null && Predicate.isString(match[1]) && match[1].length > 0 ? match[1] : undefined
    }
    if (options.ready._tag === "LogMatch") {
      return compiledPattern.test(line) ? options.ready.url : undefined
    }
    return undefined
  }

  const layer: Layer.Layer<AppServer, ServerStartupError, ChildProcessSpawner.ChildProcessSpawner | R> = Layer.effect(
    AppServer,
    Effect.gen(function*() {
      const reuseUrl = options.reuseExisting === true
        ? options.ready._tag === "Http" || options.ready._tag === "LogMatch"
          ? options.ready.url
          : undefined
        : undefined

      if (reuseUrl !== undefined) {
        const expectedStatus = options.ready._tag === "Http" ? options.ready.expectedStatus : undefined
        const alreadyUp = yield* probeHttpOnce(reuseUrl, expectedStatus)
        if (alreadyUp) {
          return AppServer.of({
            url: reuseUrl,
            recentLogs: Effect.succeed([`Reused existing server at ${reuseUrl}`]),
            awaitCrash: Effect.never
          })
        }
      }

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const resolvedEnv: Record<string, string | Redacted.Redacted<string> | undefined> | undefined =
        options.env === undefined
          ? undefined
          : Effect.isEffect(options.env)
          ? { ...(yield* options.env) }
          : { ...options.env }

      const cmd = ChildProcess.make(options.command, options.args ?? [], {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(resolvedEnv !== undefined ? { env: resolvedEnv, extendEnv: true } : {}),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        killSignal: "SIGTERM",
        forceKillAfter
      })

      const handle = yield* spawner.spawn(cmd).pipe(
        Effect.mapError((cause) =>
          new ServerStartupError({
            id,
            reason: "spawn-failed",
            logs: [],
            cause
          })
        )
      )

      const logs: Array<string> = []
      const readyDeferred = yield* Deferred.make<string, ServerStartupError>()
      const crashDeferred = yield* Deferred.make<ServerStartupError>()

      const linesFrom = (stream: Stream.Stream<Uint8Array, unknown>) =>
        stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.catch(() => Stream.empty)
        )

      // Continuously drain stdout and stderr for the entire lifetime of the server
      // so OS pipe buffers never block and recent logs stay fresh for failure artifacts.
      const drainFiber = yield* Stream.merge(linesFrom(handle.stdout), linesFrom(handle.stderr)).pipe(
        Stream.runForEach((line) =>
          Effect.suspend(() => {
            pushLogLine(logs, line)
            const matchedUrl = matchLine(line)
            if (matchedUrl !== undefined) {
              return Deferred.succeed(readyDeferred, matchedUrl).pipe(Effect.asVoid)
            }
            return Effect.void
          })
        ),
        Effect.forkScoped
      )

      // Coordinate Http readiness atomically through `readyDeferred` so early exit
      // and HTTP readiness can never both win.
      if (options.ready._tag === "Http") {
        const httpReady = options.ready
        yield* pollHttpUntilReady(
          httpReady.url,
          httpReady.expectedStatus,
          httpReady.interval ?? DEFAULT_HTTP_PROBE_INTERVAL
        ).pipe(
          Effect.flatMap((url) => Deferred.succeed(readyDeferred, url)),
          Effect.asVoid,
          Effect.forkScoped
        )
      }

      // Monitor child process exit: ignore scope-teardown interruption, allow a brief
      // grace window for final stderr lines to flush, and fail readyDeferred or signal crashDeferred.
      yield* handle.exitCode.pipe(
        Effect.exit,
        Effect.flatMap((exit) => {
          if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
            return Effect.void
          }
          return Effect.gen(function*() {
            yield* Fiber.await(drainFiber).pipe(Effect.timeoutOption(DRAIN_GRACE_TIMEOUT))
            const exitCode = Exit.isSuccess(exit) ? Number(exit.value) : undefined
            const cause = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
            const earlyErr = new ServerStartupError({
              id,
              reason: "exited-early",
              ...(exitCode !== undefined ? { exitCode } : {}),
              ...(cause !== undefined ? { cause } : {}),
              logs: [...logs]
            })
            const wonEarly = yield* Deferred.fail(readyDeferred, earlyErr)
            if (!wonEarly) {
              yield* Deferred.succeed(
                crashDeferred,
                new ServerStartupError({
                  id,
                  reason: "crashed",
                  ...(exitCode !== undefined ? { exitCode } : {}),
                  ...(cause !== undefined ? { cause } : {}),
                  logs: [...logs]
                })
              )
            }
          })
        }),
        Effect.forkScoped
      )

      const resolvedUrl = yield* Deferred.await(readyDeferred).pipe(
        Effect.timeoutOrElse({
          duration: buildTimeout,
          orElse: () =>
            Effect.fail(
              new ServerStartupError({
                id,
                reason: "timeout",
                logs: [...logs]
              })
            )
        })
      )

      return AppServer.of({
        url: resolvedUrl,
        recentLogs: Effect.sync(() => [...logs]),
        awaitCrash: Deferred.await(crashDeferred)
      })
    })
  )

  if (tier === "global") {
    const rpcHandlers = AppServerRpcs.toLayer(
      Effect.map(AppServer, (server) => ({
        url: () => Effect.succeed(server.url),
        recentLogs: () => server.recentLogs,
        awaitCrash: () => server.awaitCrash
      }))
    ).pipe(Layer.provide(layer))

    return Ast.makeGlobalFixture(
      id,
      {
        _tag: "Rpc",
        rpcs: AppServerRpcs,
        handlers: rpcHandlers as unknown as Layer.Layer<never, unknown, unknown>,
        hydrate: ((client: RpcClient.FromGroup<typeof AppServerRpcs, RpcClientError.RpcClientError>) =>
          hydrateAppServerFromRpc(id, client)) as unknown as (client: unknown) => Layer.Layer<never, unknown, unknown>
      },
      { clock: "live", buildTimeout, teardownTimeout },
      { buildTimeoutGraceMs: OUTER_BUILD_TIMEOUT_GRACE_MS }
    )
  }

  return Ast.makeTierFixture(
    tier,
    id,
    layer,
    { clock: "live", buildTimeout, teardownTimeout },
    { buildTimeoutGraceMs: OUTER_BUILD_TIMEOUT_GRACE_MS }
  )
}) as typeof command

/**
 * Connects to an already-running server at `url`, optionally verifying a health
 * endpoint once in the coordinator (`"global"` tier) so a down target fails
 * fast once instead of timing out every worker and test.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const external = (
  id: string,
  url: string,
  options?: {
    readonly healthPath?: string | undefined
    readonly expectedStatus?: number | ((status: number) => boolean) | undefined
    readonly buildTimeout?: Duration.Input | undefined
  } | undefined
): Fixture.Fixture<AppServer, ServerStartupError, never, "global", "live"> => {
  const buildTimeout = options?.buildTimeout ?? "10 seconds"
  const setup = Effect.gen(function*() {
    if (options?.healthPath !== undefined) {
      const healthUrl = new URL(options.healthPath, url).toString()
      yield* pollHttpUntilReady(healthUrl, options.expectedStatus, DEFAULT_HTTP_PROBE_INTERVAL).pipe(
        Effect.timeoutOrElse({
          duration: buildTimeout,
          orElse: () =>
            Effect.fail(
              new ServerStartupError({
                id,
                reason: "timeout",
                logs: [`Health check failed for ${healthUrl}`]
              })
            )
        })
      )
    }
    return { url }
  })

  return Ast.makeGlobalFixture(
    id,
    {
      _tag: "Value",
      schema: UrlPayloadSchema,
      setup: setup as Effect.Effect<unknown, unknown, unknown>,
      hydrate: ((data: { readonly url: string }) =>
        Layer.succeed(
          AppServer,
          AppServer.of({
            url: data.url,
            recentLogs: Effect.succeed([]),
            awaitCrash: Effect.never
          })
        )) as (data: unknown) => Layer.Layer<never, unknown, unknown>
    },
    { clock: "live", buildTimeout },
    { buildTimeoutGraceMs: OUTER_BUILD_TIMEOUT_GRACE_MS }
  )
}
