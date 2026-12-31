#!/usr/bin/env node
import type * as NodeRuntimeModule from "@effect/platform-node/NodeRuntime"
import type * as NodeServicesModule from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Socket from "effect/socket/Socket"
import * as Main from "./internal/cli/main.ts"
import * as CliRuntime from "./internal/cli/runtime.ts"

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

const runBin = async (): Promise<void> => {
  await enableNodeCompileCache()

  let NodeRuntime: typeof NodeRuntimeModule
  let NodeServices: typeof NodeServicesModule
  try {
    ;[NodeRuntime, NodeServices] = await Promise.all([
      import("@effect/platform-node/NodeRuntime"),
      import("@effect/platform-node/NodeServices")
    ])
  } catch (error) {
    const code = Predicate.isObject(error) && Predicate.isString(error.code) ? error.code : undefined
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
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
