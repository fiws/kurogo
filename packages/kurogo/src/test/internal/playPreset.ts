import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserPool from "../../BrowserPool.ts"
import * as Play from "../../testing/Play.ts"
import * as ServerHarness from "../ServerHarness.ts"
import type * as Ast from "./ast.ts"

/** @internal */
export const buildPlayPresetLayer = (
  config: Ast.PlayPresetConfig
): Layer.Layer<Play.Play, Play.PlayError, BrowserPool.BrowserPool> =>
  Layer.effect(
    Play.Play,
    Effect.gen(function*() {
      const existingPlay = yield* Effect.serviceOption(Play.Play)
      const appServer = yield* Effect.serviceOption(ServerHarness.AppServer)

      const combinedOnFailure = config.onFailureHooks.length > 0
        ? (ctx: Play.FailureContext) =>
          Effect.forEach(
            config.onFailureHooks,
            (hook) =>
              hook(ctx).pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause as Cause.Cause<never>)
                    : Effect.logWarning("PlayPreset onFailure hook failed", cause)
                )
              ),
            { discard: true }
          )
        : undefined

      const playOptions: Play.PlayOptions<unknown, unknown, unknown> = {
        ...config.options,
        ...(combinedOnFailure !== undefined ? { onFailure: combinedOnFailure } : {})
      }

      if (Option.isSome(existingPlay)) {
        yield* existingPlay.value.given(playOptions)
        return existingPlay.value
      }

      const pool = yield* BrowserPool.BrowserPool
      const baseUrl = config.context?.baseUrl ?? (Option.isSome(appServer) ? appServer.value.url : undefined)
      const contextOptions: BrowserContext.ContextOptions | undefined =
        config.context !== undefined || baseUrl !== undefined
          ? {
            ...config.context,
            ...(baseUrl !== undefined ? { baseUrl } : {})
          }
          : undefined

      return yield* Play.open(pool, {
        ...playOptions,
        ...(contextOptions !== undefined ? { context: contextOptions } : {})
      })
    }) as Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool>
  )
