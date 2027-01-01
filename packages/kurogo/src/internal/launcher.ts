import * as Config from "effect/Config"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Browser from "../Browser.ts"
import * as BrowserError from "../BrowserError.ts"
import * as BrowserPool from "../BrowserPool.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalFiles from "./files.ts"

const MAX_DIAGNOSTIC_PATHS = 10

/**
 * Default grace period after sending `SIGTERM` before escalating to `SIGKILL`
 * when shutting down a launched browser child process.
 *
 * @internal
 */
export const DEFAULT_FORCE_KILL_AFTER: Duration.Input = "2 seconds"

/**
 * Resolves a launcher's `forceKillAfter` option into the value passed to
 * `ChildProcess.make`. Defaults to {@link DEFAULT_FORCE_KILL_AFTER} when
 * omitted, and maps infinite durations (`Duration.infinity`) to `undefined` to
 * opt out of `SIGKILL` escalation.
 *
 * @internal
 */
export const resolveForceKillAfter = (
  forceKillAfter: Duration.Input | undefined
): Duration.Input | undefined => {
  if (forceKillAfter === undefined) return DEFAULT_FORCE_KILL_AFTER
  const duration = Duration.fromInputUnsafe(forceKillAfter)
  return Duration.isFinite(duration) ? duration : undefined
}

const SANDBOX_ERROR_RE =
  /no usable sandbox|without --no-sandbox|pass --no-sandbox|suid sandbox|landlock sandbox|sandbox not enforced|failed to move to new namespace|clone_newuser|unprivileged user namespaces?|sandbox_host_linux|zygote_host_impl_linux.*sandbox|sandbox.*(?:operation not permitted|eperm|permission denied)/i

const MISSING_SHARED_LIB_RE =
  /error while loading shared libraries|cannot open shared object file|xpcomglueload error|shared object ["']?[^"'\s]+\.so[^"'\s]*["']? not found/i

/** @internal */
export const formatMissingExecutableDescription = (options: {
  readonly browserName: string
  readonly defaultEnvKey: string
  readonly envKeys?: ReadonlyArray<string> | undefined
  readonly channels?: ReadonlyArray<string> | undefined
  readonly paths: Iterable<string>
  readonly maxPaths?: number | undefined
}): string => {
  const maxPaths = options.maxPaths ?? MAX_DIAGNOSTIC_PATHS
  const details: Array<string> = []
  if (options.envKeys !== undefined && options.envKeys.length > 0) {
    details.push(`env: ${options.envKeys.join(", ")}`)
  }
  if (options.channels !== undefined && options.channels.length > 0) {
    details.push(`channels: ${options.channels.join(", ")}`)
  }
  const allPaths = Array.from(options.paths)
  if (allPaths.length > 0) {
    const shown = allPaths.slice(0, maxPaths)
    const omitted = allPaths.length - shown.length
    const suffix = omitted > 0 ? ` (+${omitted} more)` : ""
    details.push(`paths: ${shown.join(", ")}${suffix}`)
  }
  const base =
    `Could not locate a ${options.browserName} executable; pass executablePath or set ${options.defaultEnvKey}`
  return details.length > 0 ? `${base}. Checked ${details.join("; ")}` : base
}

/** @internal */
export const formatStartupDiagnosticHint = (output: string): string | undefined => {
  if (output.length === 0) return undefined
  const hints: Array<string> = []
  if (SANDBOX_ERROR_RE.test(output)) {
    hints.push(
      "Hint: Linux container or CI environments often restrict browser sandboxing. Try launching with `sandbox: false` (or `args: [\"--no-sandbox\"]`) or enable unprivileged user namespaces."
    )
  }
  if (MISSING_SHARED_LIB_RE.test(output)) {
    hints.push(
      "Hint: Required Linux shared libraries appear to be missing. Install the browser's system dependencies (e.g. via your OS package manager or `npx playwright install-deps`)."
    )
  }
  return hints.length > 0 ? hints.join(" ") : undefined
}

/** @internal */
export const formatStartupErrorDescription = (baseMessage: string, output: string): string => {
  const withOutput = output.length > 0 ? `${baseMessage}: ${output}` : baseMessage
  const hint = formatStartupDiagnosticHint(output)
  return hint !== undefined ? `${withOutput}. ${hint}` : withOutput
}

/** @internal */
export const isWindowsPath = (p: string): boolean => p.includes("\\") || /^[A-Za-z]:[\\/]/.test(p)

/** @internal */
export const readConfigString = (key: string): Effect.Effect<string | undefined> =>
  Config.option(Config.String(key)).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map((opt) => (Option.isSome(opt) && opt.value.length > 0 ? opt.value : undefined))
  )

const expandPathCandidates = (
  rawPath: string | undefined,
  names: ReadonlyArray<string>
): ReadonlyArray<string> => {
  if (rawPath === undefined || names.length === 0) return []
  const out: Array<string> = []
  const win = rawPath.includes(";") || isWindowsPath(rawPath)
  for (const rawEntry of rawPath.split(win ? ";" : ":")) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1")
    if (dir.length === 0) continue
    for (const name of names) {
      if (win && !name.toLowerCase().endsWith(".exe")) {
        out.push(InternalFiles.joinPath(dir, `${name}.exe`))
      }
      out.push(InternalFiles.joinPath(dir, name))
    }
  }
  return out
}

/** @internal */
export const collectPathCandidates = (
  names: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.map(readConfigString("PATH"), (rawPath) => expandPathCandidates(rawPath, names))

/** @internal */
export const checkExecutable = (
  fs: FileSystem.FileSystem,
  candidate: string
): Effect.Effect<"ok" | "missing" | "not-executable"> =>
  Effect.gen(function*() {
    const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))
    if (!exists) return "missing"
    return yield* fs.stat(candidate).pipe(
      Effect.match({
        onSuccess: (info) => {
          if (info.type !== "File") return "not-executable" as const
          const platform = (globalThis as { readonly process?: { readonly platform?: string } }).process?.platform
          const isWindows = platform === "win32" || (platform === undefined && isWindowsPath(candidate))
          if (!isWindows && (info.mode & 0o111) === 0) {
            return "not-executable" as const
          }
          return "ok" as const
        },
        onFailure: (error) => error.reason._tag === "NotFound" ? ("missing" as const) : ("not-executable" as const)
      })
    )
  })

const envCandidatePaths = (keys: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const out: Array<string> = []
    for (const key of keys) {
      const value = yield* readConfigString(key)
      if (value !== undefined) {
        out.push(value)
      }
    }
    return out
  })

/** @internal */
export const resolveExecutable = <Channel extends string>(config: {
  readonly browserName: string
  readonly envKeys: ReadonlyArray<string>
  readonly defaultEnvKey: string
  readonly channelCandidates: Readonly<Record<Channel, ReadonlyArray<string>>>
  readonly channelExecutableNames?: Readonly<Record<Channel, ReadonlyArray<string>>> | undefined
  readonly defaultChannels: ReadonlyArray<Channel>
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem

    if (config.executablePath !== undefined) {
      const status = yield* checkExecutable(fs, config.executablePath)
      if (status !== "ok") {
        return yield* InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath: config.executablePath,
            description: status === "missing"
              ? `Configured ${config.browserName} executable path does not exist`
              : `Configured ${config.browserName} executable path is not an executable file`
          })
        )
      }
      return config.executablePath
    }

    if (config.channel !== undefined && !Object.hasOwn(config.channelCandidates, config.channel)) {
      return yield* InternalErrors.fromReason(
        new BrowserError.LaunchError({
          description: `Unknown ${config.browserName} channel: ${String(config.channel)}`
        })
      )
    }

    const candidates = new Set<string>()
    if (config.channel === undefined) {
      for (const path of yield* envCandidatePaths(config.envKeys)) {
        candidates.add(path)
      }
    }

    const channels = config.channel !== undefined ? [config.channel] : config.defaultChannels
    const rawPath = config.channelExecutableNames !== undefined ? yield* readConfigString("PATH") : undefined
    for (const channel of channels) {
      const names = config.channelExecutableNames?.[channel]
      if (names !== undefined && names.length > 0) {
        for (const path of expandPathCandidates(rawPath, names)) {
          candidates.add(path)
        }
      }
      for (const path of config.channelCandidates[channel]) {
        candidates.add(path)
      }
    }

    for (const candidate of candidates) {
      if ((yield* checkExecutable(fs, candidate)) === "ok") return candidate
    }

    return yield* InternalErrors.fromReason(
      new BrowserError.LaunchError({
        description: formatMissingExecutableDescription({
          browserName: config.browserName,
          defaultEnvKey: config.defaultEnvKey,
          envKeys: config.channel === undefined ? config.envKeys : undefined,
          channels,
          paths: candidates
        })
      })
    )
  })

/** @internal */
export const waitForProcessEndpoint = Effect.fnUntraced(function*(options: {
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  readonly executablePath: string
  readonly matchLine: (line: string, source: "stdout" | "stderr") => string | undefined
  readonly launchTimeout?: Duration.Input | undefined
  readonly exitMessage: string
  readonly timeoutMessage: string
}): Effect.fn.Return<string, BrowserError.BrowserError, Scope.Scope> {
  const endpointDeferred = yield* Deferred.make<string, BrowserError.BrowserError>()
  const streamsDone = yield* Deferred.make<void>()
  let endpointResolved = false
  const tails: Array<string> = []
  let tailLen = 0
  const stderrTails: Array<string> = []
  let stderrTailLen = 0

  const pushTail = (buf: Array<string>, len: number, line: string): number => {
    buf.push(line)
    let nextLen = len + line.length + 1
    while (nextLen > 2048 && buf.length > 1) {
      nextLen -= buf.shift()!.length + 1
    }
    return nextLen
  }

  const combinedTail = (): string => tails.join("\n").slice(-2048).trim()
  const stderrTail = (): string => stderrTails.join("\n").slice(-2048).trim()

  const linesFrom = (
    source: "stderr" | "stdout",
    stream: Stream.Stream<Uint8Array, unknown>
  ) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => ({ source, line })),
      Stream.catch(() => Stream.empty)
    )

  const failExited = (exitCode: number | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (endpointResolved) return Effect.void
      endpointResolved = true
      const tail = combinedTail()
      const stderr = stderrTail()
      return Deferred.fail(
        endpointDeferred,
        InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath: options.executablePath,
            exitCode,
            stderr: stderr.length > 0 ? stderr : undefined,
            description: formatStartupErrorDescription(options.exitMessage, tail)
          })
        )
      ).pipe(Effect.asVoid)
    })

  // Drain stdout and stderr concurrently with per-stream line splitting so chunk boundaries
  // and interleaving across streams cannot split or truncate the advertised endpoint line.
  yield* Stream.merge(linesFrom("stderr", options.handle.stderr), linesFrom("stdout", options.handle.stdout)).pipe(
    Stream.runForEach(({ line, source }) =>
      Effect.suspend(() => {
        if (endpointResolved) return Effect.void
        const trimmed = line.trim()
        if (trimmed.length > 0) {
          tailLen = pushTail(tails, tailLen, trimmed)
          if (source === "stderr") {
            stderrTailLen = pushTail(stderrTails, stderrTailLen, trimmed)
          }
        }
        const matched = options.matchLine(line, source)
        if (matched === undefined) return Effect.void
        endpointResolved = true
        tails.length = 0
        tailLen = 0
        stderrTails.length = 0
        stderrTailLen = 0
        return Deferred.succeed(endpointDeferred, matched).pipe(Effect.asVoid)
      })
    ),
    Effect.ensuring(Deferred.succeed(streamsDone, undefined)),
    Effect.andThen(
      Effect.gen(function*() {
        if (endpointResolved) return
        const exitCode = yield* options.handle.exitCode.pipe(
          Effect.timeoutOption("1 second"),
          Effect.orElseSucceed(() => Option.none()),
          Effect.map(Option.getOrUndefined)
        )
        yield* failExited(exitCode !== undefined ? Number(exitCode) : undefined)
      })
    ),
    Effect.forkScoped
  )

  // Also watch process exit directly so early crashes fail promptly even if a grandchild
  // inherits stdout/stderr pipe descriptors and prevents EOF.
  yield* options.handle.exitCode.pipe(
    Effect.flatMap((code) =>
      Effect.gen(function*() {
        if (endpointResolved) return
        const stillRunning = yield* options.handle.isRunning.pipe(Effect.orElseSucceed(() => false))
        if (stillRunning || endpointResolved) return
        yield* Deferred.await(streamsDone).pipe(Effect.timeoutOption("250 millis"))
        yield* failExited(Number(code))
      })
    ),
    Effect.ignore,
    Effect.forkScoped
  )

  return yield* Deferred.await(endpointDeferred).pipe(
    Effect.timeoutOrElse({
      duration: options.launchTimeout ?? "15 seconds",
      orElse: () => {
        endpointResolved = true
        const tail = combinedTail()
        const stderr = stderrTail()
        return Effect.fail(
          InternalErrors.fromReason(
            new BrowserError.LaunchError({
              executablePath: options.executablePath,
              stderr: stderr.length > 0 ? stderr : undefined,
              description: formatStartupErrorDescription(options.timeoutMessage, tail)
            })
          )
        )
      }
    })
  )
})

/** @internal */
export const makeTempDirScoped = (
  fs: FileSystem.FileSystem,
  options: {
    readonly prefix: string
    readonly description: string
    readonly executablePath?: string | undefined
  }
): Effect.Effect<string, BrowserError.BrowserError, Scope.Scope> =>
  fs.makeTempDirectoryScoped({ prefix: options.prefix }).pipe(
    Effect.mapError((cause) =>
      InternalErrors.fromReason(
        new BrowserError.LaunchError({
          executablePath: options.executablePath,
          description: options.description,
          cause
        })
      )
    )
  )

/** @internal */
export const layerPoolFor = <R>(
  acquire: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | R>,
  options?: BrowserPool.PoolOptions | undefined
): Layer.Layer<BrowserPool.BrowserPool, never, R> =>
  BrowserPool.layer({
    acquire,
    min: options?.min,
    max: options?.max,
    maxPagesPerBrowser: options?.maxPagesPerBrowser,
    timeToLive: options?.timeToLive,
    timeToLiveStrategy: options?.timeToLiveStrategy,
    targetUtilization: options?.targetUtilization,
    defaultContext: options?.defaultContext
  })
