import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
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

const isTimeoutError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("reason" in error)) return false
  const reason = error.reason
  return typeof reason === "object" && reason !== null && "_tag" in reason && reason._tag === "TimeoutError"
}

/**
 * Resolves the per-RPC timeout used for best-effort browser teardown RPCs,
 * capping {@link DEFAULT_CLEANUP_TIMEOUT} to a finite `forceKillAfter` budget
 * when a launcher configures a tighter shutdown window.
 *
 * @internal
 */
export const resolveCleanupTimeout = (
  forceKillAfter?: Duration.Input | undefined
): Duration.Duration => {
  const defaultTimeout = Duration.fromInputUnsafe(DEFAULT_CLEANUP_TIMEOUT)
  if (forceKillAfter === undefined) return defaultTimeout
  const killBudget = Duration.fromInputUnsafe(forceKillAfter)
  if (!Duration.isFinite(killBudget)) return defaultTimeout
  return Duration.min(defaultTimeout, Duration.max(Duration.zero, killBudget))
}

/**
 * Per-browser coordinator for best-effort protocol teardown RPCs.
 *
 * Caps each cleanup RPC to {@link timeout} and short-circuits remaining
 * teardown RPCs once a root-level cleanup RPC times out so closing a frozen
 * browser does not stack `O(pages + contexts)` sequential timeouts before
 * process termination.
 *
 * @internal
 */
export interface CleanupRunner {
  readonly timeout: Duration.Duration
  readonly isTimedOut: () => boolean
  readonly reset: () => void
  readonly run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, never, R>
  readonly runSecondary: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<void, never, R>
}

/** @internal */
export const makeCleanupRunner = (
  timeout: Duration.Input = DEFAULT_CLEANUP_TIMEOUT
): CleanupRunner => {
  const resolvedTimeout = Duration.fromInputUnsafe(timeout)
  let timedOut = false
  return {
    timeout: resolvedTimeout,
    isTimedOut: () => timedOut,
    reset: () => {
      timedOut = false
    },
    run: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
      Effect.suspend(() => {
        if (timedOut) return Effect.void
        return effect.pipe(
          Effect.timeoutOption(resolvedTimeout),
          Effect.tap((opt) =>
            Option.isNone(opt)
              ? Effect.sync(() => {
                timedOut = true
              })
              : Effect.void
          ),
          Effect.tapError((error) =>
            isTimeoutError(error)
              ? Effect.sync(() => {
                timedOut = true
              })
              : Effect.void
          ),
          Effect.ignore
        )
      }),
    runSecondary: <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
      Effect.suspend(() => {
        if (timedOut) return Effect.void
        return bestEffortCleanup(effect, resolvedTimeout)
      })
  }
}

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
