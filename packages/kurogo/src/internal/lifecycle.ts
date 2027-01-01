import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"

/**
 * Runs a scoped effect inside a forked child scope that is closed immediately
 * if the effect fails or is interrupted, without leaving partial finalizers on
 * the caller's scope.
 *
 * @internal
 */
export const isolateScope = <A, E, R>(
  effect: Effect.Effect<A, E, R | Scope.Scope>
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const childScope = yield* Scope.fork(yield* Scope.Scope)
      const exit = yield* Effect.exit(restore(effect.pipe(Effect.provideService(Scope.Scope, childScope))))
      if (Exit.isSuccess(exit)) return exit.value
      yield* Scope.close(childScope, exit)
      return yield* Effect.failCause(exit.cause)
    })
  )

/**
 * Acquires a remote browser resource in the current `Scope` while remaining
 * interruptible during the creation RPC.
 *
 * If the caller is interrupted before the remote end replies, the caller exits
 * immediately while the RPC fiber finishes under `ownerScope` and invokes
 * `release` as soon as the remote resource ID arrives.
 *
 * @internal
 */
export const acquireRemote = <A, E>(options: {
  readonly ownerScope: Scope.Scope
  readonly acquire: Effect.Effect<A, E>
  readonly release: (value: A) => Effect.Effect<void>
}): Effect.Effect<A, E, Scope.Scope> =>
  Effect.flatMap(Scope.Scope, (scope) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let abandoned = false
        let hasValue = false
        let acquiredValue: A | undefined = undefined

        const fiber = yield* options.acquire.pipe(
          Effect.tap((value) =>
            Effect.uninterruptible(
              Effect.suspend(() => {
                if (abandoned) {
                  return options.release(value)
                }
                acquiredValue = value
                hasValue = true
                return Effect.void
              })
            )
          ),
          Effect.forkIn(options.ownerScope, { startImmediately: true, uninterruptible: false })
        )

        const exit = yield* Effect.exit(restore(Fiber.join(fiber)))
        if (Exit.isSuccess(exit)) {
          yield* Scope.addFinalizer(scope, Effect.suspend(() => options.release(exit.value)))
          return exit.value
        }
        abandoned = true
        if (hasValue) {
          yield* options.release(acquiredValue as A)
        }
        return yield* Effect.failCause(exit.cause)
      })
    ))

/**
 * Default timeout applied to best-effort protocol teardown RPCs so closing a
 * page, context, or browser cannot hang indefinitely when the remote end stops
 * responding.
 *
 * @internal
 */
export const DEFAULT_CLEANUP_TIMEOUT: Duration.Input = "2 seconds"

/**
 * Runs a best-effort cleanup effect with a bounded timeout and ignores any
 * failure or timeout. Wrapping with `Effect.timeoutOption` preserves any
 * shorter client-level timeout (`cdpTimeout` / `bidiTimeout`) configured by the
 * caller.
 *
 * @internal
 */
export const bestEffortCleanup = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  timeout: Duration.Input = DEFAULT_CLEANUP_TIMEOUT
): Effect.Effect<void, never, R> =>
  effect.pipe(
    Effect.timeoutOption(timeout),
    Effect.ignore
  )

/**
 * Dispatches a paired press (`down`) and release (`up`) with an optional
 * interruptible `delay` between them, ensuring `up` is always sent if the
 * fiber is interrupted while waiting.
 *
 * @internal
 */
export const pressWithDelay = <E>(options: {
  readonly down: Effect.Effect<void, E>
  readonly up: Effect.Effect<void, E>
  readonly delay?: Duration.Input | undefined
}): Effect.Effect<void, E> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      yield* options.down
      if (options.delay !== undefined) {
        yield* restore(Effect.sleep(options.delay)).pipe(
          Effect.onError(() => bestEffortCleanup(options.up))
        )
      }
      yield* options.up
    })
  )
