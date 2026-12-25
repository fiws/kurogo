/**
 * Managed application server harnesses for `kurogo/test`.
 *
 * All three server modes — in-process Effect `HttpServer` layers
 * ({@link inProcess}), spawned external CLI commands ({@link command}), and
 * already-running endpoints ({@link external}) — provide the exact same
 * {@link AppServer} service so browser tests never hardcode URLs or ports.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServer from "effect/http/HttpServer"
import * as Layer from "effect/Layer"
import * as NetAddress from "effect/net/NetAddress"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Runtime from "../testing/internal/runtime.ts"
import * as Harness from "./Harness.ts"

const MAX_LOG_LINES = 200

/**
 * Service exposing a running application server's resolved base URL, bounded
 * recent log lines (attached automatically to failing test artifacts), and a
 * crash-notification channel for mid-run server failures.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export class AppServer extends Context.Service<AppServer, {
  readonly url: string
  readonly recentLogs: Effect.Effect<ReadonlyArray<string>>
  readonly awaitCrash: Effect.Effect<ServerStartupError>
}>()("kurogo/test/AppServer") {}

/**
 * Structured error raised when a {@link ServerHarness} fails to boot, exits
 * prematurely, or crashes mid-run.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class ServerStartupError extends Schema.TaggedError<ServerStartupError>()("ServerStartupError", {
  id: Schema.String,
  reason: Schema.Literals(["exited-early", "crashed", "timeout", "probe-failed", "spawn-failed", "invalid-address"]),
  exitCode: Schema.optional(Schema.Int),
  logs: Schema.Array(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    const header = this.exitCode !== undefined
      ? `Server harness "${this.id}" failed (${this.reason}, exitCode=${this.exitCode})`
      : `Server harness "${this.id}" failed (${this.reason})`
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
 * Readiness strategy used by {@link command} to detect when a spawned server
 * is accepting traffic.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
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
 * Configuration for spawning an external server process via {@link command}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CommandServerOptions<R = never, T extends Harness.Tier = "run"> {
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
  readonly ok: boolean
}

type FetchFn = (
  input: string,
  init?: { readonly signal?: AbortSignal | undefined }
) => Promise<FetchResponseLike>

const getGlobalFetch = (): FetchFn | undefined => {
  const g = globalThis as { readonly fetch?: unknown }
  return typeof g.fetch === "function" ? (g.fetch as FetchFn) : undefined
}

const probeHttpOnce = (
  url: string,
  expectedStatus?: number | ((status: number) => boolean) | undefined
): Effect.Effect<boolean> =>
  Effect.suspend(() => {
    const fetchFn = getGlobalFetch()
    if (fetchFn === undefined) return Effect.succeed(false)
    return Effect.tryPromise({
      try: async (signal) => {
        const res = await fetchFn(url, { signal })
        if (expectedStatus === undefined) return res.status >= 200 && res.status < 400
        return typeof expectedStatus === "function" ? expectedStatus(res.status) : res.status === expectedStatus
      },
      catch: () => false
    }).pipe(Effect.catch(() => Effect.succeed(false)))
  })

const pollHttpUntilReady = (
  id: string,
  url: string,
  expectedStatus: number | ((status: number) => boolean) | undefined,
  interval: Duration.Input,
  getLogs: () => ReadonlyArray<string>
): Effect.Effect<string, ServerStartupError> =>
  probeHttpOnce(url, expectedStatus).pipe(
    Effect.repeat({
      schedule: Schedule.spaced(interval),
      until: (ready) => ready
    }),
    Effect.as(url),
    Effect.catchCause((cause) =>
      Effect.fail(
        new ServerStartupError({
          id,
          reason: "probe-failed",
          logs: [...getLogs()],
          cause
        })
      )
    )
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

const buildTierHarness = <Out, E, In, T extends Harness.Tier>(
  tier: T,
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: {
    readonly buildTimeout?: Duration.Input | undefined
    readonly teardownTimeout?: Duration.Input | undefined
  }
): Harness.Harness<Out, E, In, T, "live"> => {
  const harnessOptions: Harness.HarnessOptions<"live"> = {
    clock: "live",
    ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
    ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {})
  }
  switch (tier) {
    case "run":
      return Harness.run(id, layer, harnessOptions) as unknown as Harness.Harness<Out, E, In, T, "live">
    case "worker":
      return Harness.worker(id, layer, harnessOptions) as unknown as Harness.Harness<Out, E, In, T, "live">
    case "suite":
      return Harness.suite(id, layer, harnessOptions) as unknown as Harness.Harness<Out, E, In, T, "live">
    case "test":
      return Harness.test(id, layer, harnessOptions) as unknown as Harness.Harness<Out, E, In, T, "live">
    case "attempt":
      return Harness.attempt(id, layer, harnessOptions) as unknown as Harness.Harness<Out, E, In, T, "live">
  }
}

/**
 * Wraps an in-process Effect `HttpServer` layer (such as `HttpRouter.serve(...)`
 * backed by `NodeHttpServer.layer(createServer, { port: 0 })`) as a typed
 * {@link AppServer} harness.
 *
 * **Details**
 *
 * Runs directly in the test process on an OS-assigned ephemeral port with zero
 * child-process overhead and lets you inject fake backend `Layer`s while driving
 * real browsers against `AppServer.url`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const inProcess = <E, R, T extends Harness.Tier = "run">(
  id: string,
  serverLayer: Layer.Layer<HttpServer.HttpServer, E, R>,
  options?: {
    readonly tier?: T | undefined
    readonly buildTimeout?: Duration.Input | undefined
    readonly teardownTimeout?: Duration.Input | undefined
  } | undefined
): Harness.Harness<AppServer, E | ServerStartupError, R, T, "live"> => {
  const tier = (options?.tier ?? "run") as T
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

  return buildTierHarness(tier, id, builtLayer, options)
}

/**
 * Spawns an external CLI server process (`vite`, `pnpm dev`, Go/Rust binary,
 * etc.) in a managed `Scope`, waits for {@link ReadinessProbe}, drains stdout
 * and stderr continuously into a bounded ring buffer, and terminates the
 * process cleanly (SIGTERM -> `teardownTimeout` -> SIGKILL) when the harness
 * tier closes.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const command = <R = never, T extends Harness.Tier = "run">(
  id: string,
  options: CommandServerOptions<R, T>
): Harness.Harness<AppServer, ServerStartupError, ChildProcessSpawner.ChildProcessSpawner | R, T, "live"> => {
  const tier = (options.tier ?? "run") as T
  const buildTimeout = options.buildTimeout ?? "30 seconds"
  const teardownTimeout = options.teardownTimeout ?? "10 seconds"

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
        forceKillAfter: teardownTimeout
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
      let isReady = false

      const matchLine = (line: string): string | undefined => {
        if (options.ready._tag === "LogUrl") {
          const safe = new RegExp(options.ready.pattern.source, options.ready.pattern.flags.replace("g", ""))
          const match = safe.exec(line)
          return match !== null && typeof match[1] === "string" && match[1].length > 0 ? match[1] : undefined
        }
        if (options.ready._tag === "LogMatch") {
          const safe = new RegExp(options.ready.pattern.source, options.ready.pattern.flags.replace("g", ""))
          return safe.test(line) ? options.ready.url : undefined
        }
        return undefined
      }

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
            if (!isReady) {
              const matchedUrl = matchLine(line)
              if (matchedUrl !== undefined) {
                isReady = true
                return Deferred.succeed(readyDeferred, matchedUrl).pipe(Effect.asVoid)
              }
            }
            return Effect.void
          })
        ),
        Effect.forkScoped
      )

      // Monitor child process exit both during startup (fail readyDeferred fast)
      // and after startup (signal crashDeferred for mid-run crash supervision).
      const exitFiber = yield* handle.exitCode.pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.suspend(() => {
            const exitCode = exit._tag === "Success" ? Number(exit.value) : undefined
            const err = new ServerStartupError({
              id,
              reason: isReady ? "crashed" : "exited-early",
              ...(exitCode !== undefined ? { exitCode } : {}),
              logs: [...logs]
            })
            if (!isReady) {
              return Deferred.fail(readyDeferred, err).pipe(Effect.asVoid)
            }
            return Deferred.succeed(crashDeferred, err).pipe(Effect.asVoid)
          })
        ),
        Effect.forkScoped
      )

      const waitForReady: Effect.Effect<string, ServerStartupError> = options.ready._tag === "Http"
        ? Effect.raceFirst(
          pollHttpUntilReady(
            id,
            options.ready.url,
            options.ready.expectedStatus,
            options.ready.interval ?? "100 millis",
            () => logs
          ).pipe(
            Effect.tap((url) =>
              Effect.sync(() => {
                isReady = true
                void url
              })
            )
          ),
          Deferred.await(readyDeferred)
        )
        : Deferred.await(readyDeferred)

      const resolvedUrl = yield* waitForReady.pipe(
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
        }),
        Effect.onError(() => Effect.all([Fiber.interrupt(drainFiber), Fiber.interrupt(exitFiber)], { discard: true }))
      )

      return AppServer.of({
        url: resolvedUrl,
        recentLogs: Effect.sync(() => [...logs]),
        awaitCrash: Deferred.await(crashDeferred)
      })
    })
  )

  return buildTierHarness(tier, id, layer, {
    buildTimeout,
    teardownTimeout
  })
}

/**
 * Connects to an already-running server at `url`, optionally verifying a health
 * endpoint once during harness build so a down target fails fast once instead of
 * timing out every test.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const external = (
  id: string,
  url: string,
  options?: {
    readonly healthPath?: string | undefined
    readonly expectedStatus?: number | ((status: number) => boolean) | undefined
    readonly buildTimeout?: Duration.Input | undefined
  } | undefined
): Harness.Harness<AppServer, ServerStartupError, never, "run", "live"> => {
  const buildTimeout = options?.buildTimeout ?? "10 seconds"
  const layer = Layer.effect(
    AppServer,
    Effect.gen(function*() {
      if (options?.healthPath !== undefined) {
        const healthUrl = new URL(options.healthPath, url).toString()
        yield* pollHttpUntilReady(id, healthUrl, options.expectedStatus, "150 millis", () => []).pipe(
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
      return AppServer.of({
        url,
        recentLogs: Effect.succeed([]),
        awaitCrash: Effect.never
      })
    })
  )

  return Harness.run(id, layer, {
    clock: "live",
    buildTimeout
  })
}
