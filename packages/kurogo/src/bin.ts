#!/usr/bin/env node
import type * as NodeRuntimeModule from "@effect/platform-node/NodeRuntime"
import type * as NodeServicesModule from "@effect/platform-node/NodeServices"
import type * as EffectModule from "effect/Effect"
import type * as FetchHttpClientModule from "effect/http/FetchHttpClient"
import type * as LayerModule from "effect/Layer"
import type * as SocketModule from "effect/socket/Socket"
import type * as LastRunModule from "./internal/cli/lastRun.ts"
import type * as MainModule from "./internal/cli/main.ts"
import type * as CliRuntimeModule from "./internal/cli/runtime.ts"
import type * as FixtureModule from "./testing/Fixture.ts"
import type * as PlannerModule from "./testing/internal/planner.ts"
import type * as ProtocolModule from "./testing/internal/protocol.ts"
import type * as WorkerRuntimeModule from "./testing/internal/worker.ts"
import type * as RunnerModule from "./testing/Runner.ts"

const writeMissingPlatformNodeHint = (): void => {
  const proc = (globalThis as {
    readonly process?: {
      readonly stderr?: { readonly write?: (chunk: string) => unknown } | undefined
      exitCode?: number | undefined
    } | undefined
  }).process
  proc?.stderr?.write?.(
    "The `kurogo` CLI requires `@effect/platform-node`.\n" +
      "Install it as a devDependency: pnpm add -D @effect/platform-node\n"
  )
  if (proc !== undefined) {
    proc.exitCode = 1
  }
}

const enableNodeCompileCache = async (): Promise<void> => {
  try {
    const mod = await import("node:module") as {
      readonly enableCompileCache?: () => unknown
    }
    mod.enableCompileCache?.()
  } catch {
    // Ignore on runtimes or Node versions without module.enableCompileCache
  }
}

// Must stay in sync with `IMPORT_APPLIED_ENV` in `src/internal/cli/runtime.ts`.
const IMPORT_APPLIED_ENV = "KUROGO_IMPORT_APPLIED"

const OTHER_VALUE_FLAGS = new Set<string>([
  "--config",
  "--filter",
  "-f",
  "--tag",
  "-t",
  "--workers",
  "-w",
  "--concurrency",
  "-c",
  "--seed",
  "--replay",
  "--artifacts-dir",
  "--html",
  "--report-url",
  "--reporter",
  "--dir",
  "--browser",
  "--import-extension"
])

interface BinProcess {
  readonly argv?: ReadonlyArray<string>
  readonly execPath?: string
  readonly execArgv?: ReadonlyArray<string>
  readonly env?: Record<string, string | undefined>
  readonly stderr?: { readonly write?: (chunk: string) => unknown } | undefined
  exitCode?: number | undefined
  readonly cwd?: () => string
  readonly pid?: number
  readonly kill?: (pid: number, signal?: string | number) => boolean
  readonly on?: (event: string, listener: () => void) => unknown
  readonly off?: (event: string, listener: () => void) => unknown
}

const extractConfigArg = (argv: ReadonlyArray<string>): string | undefined => {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") break
    if (arg === "--config") {
      return argv[i + 1]
    }
    if (arg !== undefined && arg.startsWith("--config=")) {
      return arg.slice("--config=".length)
    }
  }
  return undefined
}

const extractImportArgs = (argv: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  const subcommand = argv[2]
  if (subcommand !== "test" && subcommand !== "init") return undefined

  const imports: Array<string> = []
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === undefined || arg === "--") break
    if (arg === "--help" || arg === "-h" || arg === "--version" || (arg === "-v" && subcommand !== "test")) {
      return undefined
    }
    if (arg === "--import") {
      const next = argv[i + 1]
      if (next === undefined || next.trim().length === 0 || next.startsWith("-")) {
        return undefined
      }
      imports.push(next)
      i += 1
      continue
    }
    if (arg.startsWith("--import=")) {
      const value = arg.slice("--import=".length)
      if (value.trim().length === 0) {
        return undefined
      }
      imports.push(value)
      continue
    }
    if (OTHER_VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        i += 1
      }
    }
  }
  return imports.length > 0 ? imports : undefined
}

const reexecWithImports = async (
  proc: BinProcess | undefined,
  imports: ReadonlyArray<string>
): Promise<void> => {
  const [childProcess, events, nodeUrl] = await Promise.all([
    import("node:child_process") as Promise<{
      readonly spawn: (
        command: string,
        args: ReadonlyArray<string>,
        options: {
          readonly stdio: "inherit"
          readonly env: Readonly<Record<string, string | undefined>>
        }
      ) => { readonly kill: (signal?: string) => boolean }
    }>,
    import("node:events") as Promise<{
      readonly once: (emitter: unknown, name: string) => Promise<ReadonlyArray<unknown>>
    }>,
    import("node:url")
  ])

  const binPath = nodeUrl.fileURLToPath(import.meta.url)
  const execPath = proc?.execPath ?? "node"
  const execArgv = proc?.execArgv ?? []
  const rawArgs = (proc?.argv ?? []).slice(2)
  const importExecArgs: Array<string> = []
  for (const specifier of imports) {
    importExecArgs.push("--import", specifier)
  }

  const child = childProcess.spawn(execPath, [...execArgv, ...importExecArgs, binPath, ...rawArgs], {
    stdio: "inherit",
    env: {
      ...proc?.env,
      [IMPORT_APPLIED_ENV]: "1"
    }
  })

  const ignoreSigint = (): void => {}
  const forwardSigterm = (): void => {
    child.kill("SIGTERM")
  }
  proc?.on?.("SIGINT", ignoreSigint)
  proc?.on?.("SIGTERM", forwardSigterm)
  try {
    const [rawCode, rawSignal] = await events.once(child, "exit")
    const code = typeof rawCode === "number" ? rawCode : null
    const signal = typeof rawSignal === "string" ? rawSignal : null
    proc?.off?.("SIGINT", ignoreSigint)
    proc?.off?.("SIGTERM", forwardSigterm)
    if (signal !== null) {
      if (proc?.pid !== undefined && proc.kill !== undefined) {
        proc.kill(proc.pid, signal)
      } else if (proc !== undefined) {
        proc.exitCode = 1
      }
    } else if (proc !== undefined) {
      proc.exitCode = code ?? 1
    }
  } finally {
    proc?.off?.("SIGINT", ignoreSigint)
    proc?.off?.("SIGTERM", forwardSigterm)
  }
}

const isMissingModuleError = (error: unknown): boolean => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND"
}

const runBin = async (): Promise<void> => {
  const proc = (globalThis as { readonly process?: BinProcess | undefined }).process
  const argv = proc?.argv ?? []
  const configArg = extractConfigArg(argv)

  // Clear the internal re-exec guard immediately so child processes (workers, AppServer)
  // never inherit it.
  const importApplied = proc?.env?.[IMPORT_APPLIED_ENV] === "1"
  if (importApplied && proc?.env !== undefined) {
    delete proc.env[IMPORT_APPLIED_ENV]
  }

  // Fast-path spawned worker processes: bypass effect/cli, init, manifest, and reporters,
  // and overlap loading the test config + specs with Effect/NodeServices imports.
  const rawPort = proc?.env?.KUROGO_WORKER_PORT
  const rawToken = proc?.env?.KUROGO_WORKER_TOKEN
  const parsedPort = rawPort !== undefined ? Number(rawPort) : Number.NaN
  const isWorkerProcess = argv[2] === "test" &&
    Number.isInteger(parsedPort) &&
    parsedPort > 0 &&
    rawToken !== undefined &&
    rawToken.length > 0 &&
    configArg !== undefined

  // Re-exec early before loading Effect/CLI when `--import` preload modules are requested,
  // so Node registers loaders via `execArgv` (propagating to workers & manifest re-execs
  // without mutating `NODE_OPTIONS` or leaking into `AppServer.command`).
  if (!isWorkerProcess && !importApplied) {
    const importArgs = extractImportArgs(argv)
    if (importArgs !== undefined) {
      await reexecWithImports(proc, importArgs)
      return
    }
  }

  // Enable V8 compile cache BEFORE importing CLI/Effect modules so their bytecode is cached.
  await enableNodeCompileCache()

  if (isWorkerProcess) {
    const [nodePath, nodeUrl] = await Promise.all([
      import("node:path"),
      import("node:url")
    ])
    const resolvedConfig = nodePath.resolve(proc?.cwd?.() ?? ".", configArg)
    const configUrl = nodeUrl.pathToFileURL(resolvedConfig).href

    let NodeRuntime: typeof NodeRuntimeModule
    let NodeServices: typeof NodeServicesModule
    let Effect: typeof EffectModule
    let FetchHttpClient: typeof FetchHttpClientModule
    let Layer: typeof LayerModule
    let Socket: typeof SocketModule
    let CliRuntime: typeof CliRuntimeModule
    let Fixture: typeof FixtureModule
    let Planner: typeof PlannerModule
    let Protocol: typeof ProtocolModule
    let Runner: typeof RunnerModule
    let WorkerRuntime: typeof WorkerRuntimeModule
    let configModResult: { readonly ok: true; readonly mod: Record<string, unknown> } | {
      readonly ok: false
      readonly error: unknown
    }

    try {
      ;[
        NodeRuntime,
        NodeServices,
        Effect,
        FetchHttpClient,
        Layer,
        Socket,
        CliRuntime,
        Fixture,
        Planner,
        Protocol,
        Runner,
        WorkerRuntime,
        configModResult
      ] = await Promise.all([
        import("@effect/platform-node/NodeRuntime"),
        import("@effect/platform-node/NodeServices"),
        import("effect/Effect"),
        import("effect/http/FetchHttpClient"),
        import("effect/Layer"),
        import("effect/socket/Socket"),
        import("./internal/cli/runtime.ts"),
        import("./testing/Fixture.ts"),
        import("./testing/internal/planner.ts"),
        import("./testing/internal/protocol.ts"),
        import("./testing/Runner.ts"),
        import("./testing/internal/worker.ts"),
        import(configUrl).then(
          (mod) => ({ ok: true as const, mod: mod as Record<string, unknown> }),
          (error: unknown) => ({ ok: false as const, error })
        )
      ])
    } catch (error) {
      if (isMissingModuleError(error)) {
        writeMissingPlatformNodeHint()
        return
      }
      throw error
    }

    const workerEnv = Protocol.readWorkerEnv(proc?.env)
    if (workerEnv !== undefined) {
      // Clear worker env vars before building config.layer or running tests so child
      // processes spawned during layer setup or test execution do not inherit them.
      Protocol.clearWorkerEnv(proc?.env)
      const platformLayer = Layer.mergeAll(
        NodeServices.layer,
        Socket.layerWebSocketConstructorGlobal,
        FetchHttpClient.layer
      )
      const workerProgram = Effect.gen(function*() {
        if (!configModResult.ok) {
          return yield* new CliRuntime.KurogoCliError({
            message: `Worker #${workerEnv.workerId} failed to load "${resolvedConfig}": ${
              configModResult.error instanceof Error ? configModResult.error.message : String(configModResult.error)
            }`
          })
        }
        const exported = configModResult.mod.default
        const config = Runner.isRunnerConfig(exported)
          ? exported
          : Runner.isRunPlan(exported)
          ? Runner.defineConfig({
            plan: exported as RunnerModule.RunPlan<RunnerModule.DefaultCliPlatformServices>
          }) as RunnerModule.RunnerConfig<unknown, unknown, unknown>
          : undefined
        if (config === undefined) {
          return yield* new CliRuntime.KurogoCliError({
            message: `"${resolvedConfig}" must default-export a RunnerConfig or RunPlan.`
          })
        }
        const workerEffect = WorkerRuntime.runWorker<unknown>(Planner.getPlanInternal(config.plan), { env: workerEnv })
        const providedWorker = (
          config.layer !== undefined ? workerEffect.pipe(Effect.provide(config.layer)) : workerEffect
        ).pipe(
          Effect.provideService(Fixture.WorkerInfo, {
            index: workerEnv.workerIndex,
            count: workerEnv.workerCount
          })
        )
        yield* (providedWorker as EffectModule.Effect<void, unknown, RunnerModule.DefaultCliPlatformServices>).pipe(
          Effect.mapError((error) =>
            error instanceof CliRuntime.KurogoCliError
              ? error
              : new CliRuntime.KurogoCliError({
                message: `Worker #${workerEnv.workerId} failed to build config layer: ${
                  error instanceof Error ? error.message : String(error)
                }`
              })
          )
        )
      }).pipe(
        Effect.catchTag("KurogoCliError", (error) =>
          Effect.sync(() => {
            if (!error.silent && error.message.length > 0) {
              proc?.stderr?.write?.(`${error.message}\n`)
            }
            if (proc !== undefined) {
              proc.exitCode = error.exitCode
            }
          })),
        Effect.provide(platformLayer)
      )

      NodeRuntime.runMain(workerProgram as EffectModule.Effect<void, unknown>)
      return
    }
  }

  let NodeRuntime: typeof NodeRuntimeModule
  let NodeServices: typeof NodeServicesModule
  let Effect: typeof EffectModule
  let FetchHttpClient: typeof FetchHttpClientModule
  let Layer: typeof LayerModule
  let Socket: typeof SocketModule
  let LastRun: typeof LastRunModule
  let Main: typeof MainModule
  let CliRuntime: typeof CliRuntimeModule
  try {
    ;[NodeRuntime, NodeServices, Effect, FetchHttpClient, Layer, Socket, LastRun, Main, CliRuntime] = await Promise.all(
      [
        import("@effect/platform-node/NodeRuntime"),
        import("@effect/platform-node/NodeServices"),
        import("effect/Effect"),
        import("effect/http/FetchHttpClient"),
        import("effect/Layer"),
        import("effect/socket/Socket"),
        import("./internal/cli/lastRun.ts"),
        import("./internal/cli/main.ts"),
        import("./internal/cli/runtime.ts")
      ]
    )
  } catch (error) {
    if (isMissingModuleError(error)) {
      writeMissingPlatformNodeHint()
      return
    }
    throw error
  }

  const binPath = CliRuntime.fileUrlToPath(import.meta.url)
  const appLayer = Layer.provideMerge(
    LastRun.LastRunStore.layer,
    Layer.mergeAll(
      NodeServices.layer,
      Socket.layerWebSocketConstructorGlobal,
      FetchHttpClient.layer
    )
  )

  Main.run.pipe(
    Effect.provide(appLayer),
    Effect.provideService(CliRuntime.CliRuntimeRef, CliRuntime.defaultCliRuntime(binPath)),
    NodeRuntime.runMain
  )
}

void runBin()
