#!/usr/bin/env node
import type * as NodeRuntimeModule from "@effect/platform-node/NodeRuntime"
import type * as NodeServicesModule from "@effect/platform-node/NodeServices"
import type * as EffectModule from "effect/Effect"
import type * as LayerModule from "effect/Layer"
import type * as SocketModule from "effect/socket/Socket"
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

const isMissingModuleError = (error: unknown): boolean => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND"
}

const runBin = async (): Promise<void> => {
  // Enable V8 compile cache BEFORE importing CLI/Effect modules so their bytecode is cached.
  await enableNodeCompileCache()

  const proc = (globalThis as {
    readonly process?: {
      readonly argv?: ReadonlyArray<string>
      readonly env?: Record<string, string | undefined>
      readonly stderr?: { readonly write?: (chunk: string) => unknown } | undefined
      exitCode?: number | undefined
      readonly cwd?: () => string
    } | undefined
  }).process
  const argv = proc?.argv ?? []
  const configArg = extractConfigArg(argv)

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
      const platformLayer = Layer.merge(NodeServices.layer, Socket.layerWebSocketConstructorGlobal)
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
  let Layer: typeof LayerModule
  let Socket: typeof SocketModule
  let Main: typeof MainModule
  let CliRuntime: typeof CliRuntimeModule
  try {
    ;[NodeRuntime, NodeServices, Effect, Layer, Socket, Main, CliRuntime] = await Promise.all([
      import("@effect/platform-node/NodeRuntime"),
      import("@effect/platform-node/NodeServices"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("effect/socket/Socket"),
      import("./internal/cli/main.ts"),
      import("./internal/cli/runtime.ts")
    ])
  } catch (error) {
    if (isMissingModuleError(error)) {
      writeMissingPlatformNodeHint()
      return
    }
    throw error
  }

  const binPath = CliRuntime.fileUrlToPath(import.meta.url)
  const platformLayer = Layer.merge(
    NodeServices.layer,
    Socket.layerWebSocketConstructorGlobal
  )

  Main.run.pipe(
    Effect.provide(platformLayer),
    Effect.provideService(CliRuntime.CliRuntimeRef, CliRuntime.defaultCliRuntime(binPath)),
    NodeRuntime.runMain
  )
}

void runBin()
