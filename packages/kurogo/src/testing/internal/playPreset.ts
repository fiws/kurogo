import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserPool from "../../BrowserPool.ts"
import * as AppServer from "../AppServer.ts"
import * as Play from "../Play.ts"
import type * as Ast from "./ast.ts"

const splitNavigationOptions = (
  options: Play.PlayOptions<unknown, unknown, unknown>
): {
  readonly setupOptions: Play.PlayOptions<unknown, unknown, unknown>
  readonly navOptions: Play.PlayOptions<unknown, unknown, unknown> | undefined
} => {
  const { html, referer, url, waitUntil, ...rest } = options
  const setupOptions = rest as Play.PlayOptions<unknown, unknown, unknown>
  if (url !== undefined) {
    return {
      setupOptions,
      navOptions: {
        url,
        ...(waitUntil !== undefined ? { waitUntil } : {}),
        ...(referer !== undefined ? { referer } : {})
      }
    }
  }
  if (html !== undefined) {
    return {
      setupOptions,
      navOptions: {
        html,
        ...(waitUntil !== undefined ? { waitUntil } : {})
      }
    }
  }
  return { setupOptions, navOptions: undefined }
}

/** @internal */
export const buildPlayPresetLayer = (
  config: Ast.PlayPresetConfig
): Layer.Layer<Play.Play, Play.PlayError, BrowserPool.BrowserPool> =>
  Layer.effect(
    Play.Play,
    // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off preset options erase user E/R channels to BrowserPool
    Effect.gen(function*() {
      const existingPlay = yield* Effect.serviceOption(Play.Play)
      const appServer = yield* Effect.serviceOption(AppServer.AppServer)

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

      const initScripts: ReadonlyArray<Ast.PlayInitScript> =
        config.initScripts !== undefined && config.initScripts.length > 0
          ? config.initScripts
          : config.options.initScript !== undefined
          ? [config.options.initScript]
          : []

      const playOptions: Play.PlayOptions<unknown, unknown, unknown> = {
        ...config.options,
        ...(initScripts.length > 0 ? { initScript: initScripts[0] } : {}),
        ...(combinedOnFailure !== undefined ? { onFailure: combinedOnFailure } : {})
      }

      if (Option.isSome(existingPlay)) {
        if (config.context !== undefined) {
          const ignoredKeys = Object.keys(config.context).filter(
            (key) => (config.context as Readonly<Record<string, unknown>>)[key] !== undefined
          )
          if (ignoredKeys.length > 0) {
            yield* Effect.logWarning(
              `PlayPreset context options (${
                ignoredKeys.join(", ")
              }) ignored because a Play is already open; combine adjacent PlayPresets with .extend() or place context options on the outermost PlayPreset`
            )
          }
        }
        if (initScripts.length > 1) {
          const { navOptions, setupOptions } = splitNavigationOptions(playOptions)
          yield* existingPlay.value.given(setupOptions)
          for (let i = 1; i < initScripts.length; i++) {
            yield* existingPlay.value.given({ initScript: initScripts[i] })
          }
          if (navOptions !== undefined) {
            yield* existingPlay.value.given(navOptions)
          }
        } else {
          yield* existingPlay.value.given(playOptions)
        }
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

      if (initScripts.length > 1) {
        const { navOptions, setupOptions } = splitNavigationOptions(playOptions)
        const play = yield* Play.open(pool, {
          ...setupOptions,
          ...(contextOptions !== undefined ? { context: contextOptions } : {})
        })
        for (let i = 1; i < initScripts.length; i++) {
          yield* play.given({ initScript: initScripts[i] })
        }
        if (navOptions !== undefined) {
          yield* play.given(navOptions)
        }
        return play
      }

      return yield* Play.open(pool, {
        ...playOptions,
        ...(contextOptions !== undefined ? { context: contextOptions } : {})
      })
    }) as Effect.Effect<Play.Play, Play.PlayError, BrowserPool.BrowserPool>
  )
