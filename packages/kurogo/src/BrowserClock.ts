/**
 * Deterministic, protocol-agnostic browser clock controller exposed on
 * {@link Page.Page.clock} for `Date`, `performance.now`, `setTimeout`,
 * `setInterval`, and `requestAnimationFrame`.
 *
 * Install a scoped fake clock on a page with `page.clock.install` or
 * `page.clock.withClock`, then drive browser time deterministically with
 * `adjust`, `fastForward`, `setTime`, `pause`, `pauseAt`, `resume`,
 * `setSystemTime`, and `setFixedTime`. Native browser timers and `Date` are
 * automatically restored when the owning `Scope` closes, and internal `kurogo`
 * waiting helpers keep using unpatched native timers so paused clocks never
 * deadlock automation.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as DateTime from "effect/DateTime"
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "./BrowserError.ts"
import type * as Page from "./Page.ts"

/**
 * Operating mode of an installed browser clock.
 *
 * **Details**
 *
 * - `"paused"` — freezes `Date`, `performance.now`, and all timers until driven
 *   manually or resumed.
 * - `"running"` — ticks `Date`, `performance.now`, and timers in real time
 *   starting from the configured timestamp while still supporting manual jumps.
 * - `"fixed"` — freezes `Date` at a fixed timestamp while leaving
 *   `performance.now` and timers ticking in real time.
 *
 * @see {@link ClockOptions} for configuring initial clock mode
 * @see {@link ClockState} for inspecting the active clock mode
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ClockMode = "paused" | "running" | "fixed"

/**
 * Timestamp input accepted by browser clock APIs — any `DateTime.DateTime.Input`
 * (including `DateTime.DateTime`, `Date`, epoch milliseconds, date strings,
 * `DateTime.Instant`, and `Partial<DateTime.Parts>`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type TimeInput = DateTime.DateTime.Input

/**
 * Initial configuration accepted by {@link BrowserClock.install} and
 * {@link BrowserClock.withClock}.
 *
 * @see {@link ClockMode} for available clock modes
 * @see {@link TimeInput} for supported timestamp formats
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ClockOptions {
  /** Initial wall-clock timestamp. Defaults to the current host time when installed. */
  readonly time?: TimeInput | undefined
  /** Initial operating mode (`"paused"`, `"running"`, or `"fixed"`). Defaults to `"paused"`. */
  readonly mode?: ClockMode | undefined
}

/**
 * Snapshot of an installed browser clock's current state returned by
 * {@link BrowserClock.state}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ClockState {
  readonly mode: ClockMode
  readonly currentTimeMillis: number
  readonly pendingTimerCount: number
}

/**
 * Deterministic browser clock controller bound to a {@link Page.Page}.
 *
 * **Example** (Testing a delayed toast deterministically)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* Effect.gen(function*() {
 *     yield* page.goto("http://localhost:3000/dashboard")
 *     yield* page.clock.adjust("5 minutes")
 *     yield* page.locator(Locator.text("Session expired")).waitFor()
 *   }).pipe(page.clock.withClock({ time: "2026-01-01T00:00:00Z" }))
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserClock {
  /**
   * Installs a controllable fake clock on the owning {@link Page.Page} for the
   * lifetime of the current `Scope`.
   *
   * **Details**
   *
   * Defaults to `mode: "paused"` at the current host wall-clock timestamp.
   * Nested installations shadow outer ones and restore the outer clock when the
   * inner `Scope` closes; closing the outermost `Scope` restores native browser
   * timers and `Date`.
   */
  readonly install: (options?: ClockOptions | undefined) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>

  /**
   * Installs a controllable fake clock for the duration of `effect`, restoring
   * native browser timers (or any outer clock installation) when `effect` exits.
   */
  readonly withClock: {
    (
      options?: ClockOptions | undefined
    ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, R>
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      options?: ClockOptions | undefined
    ): Effect.Effect<A, E | BrowserError.BrowserError, R>
  }

  /**
   * Advances browser virtual time by `duration`, firing every due `setTimeout`,
   * `setInterval`, and `requestAnimationFrame` callback in strict chronological
   * order.
   */
  readonly adjust: (duration: Duration.Input) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Jumps browser virtual time forward by `duration`, firing each pending due
   * timer at most once.
   */
  readonly fastForward: (duration: Duration.Input) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Sets browser virtual time to `time`, firing any timers scheduled on or
   * before `time` in chronological order when moving forward.
   */
  readonly setTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Pauses the installed browser clock at its current time so `Date`,
   * `performance.now`, and pending timers stop advancing until driven manually
   * or resumed.
   */
  readonly pause: Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Advances browser virtual time to `time` (firing due timers in chronological
   * order if `time` is in the future) and switches the clock to `"paused"` mode.
   */
  readonly pauseAt: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Resumes real-time ticking on the installed browser clock from its current
   * virtual time, re-arming all pending timers on native browser timers.
   */
  readonly resume: Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Sets browser `Date` wall-clock time to `time` without firing any timers or
   * changing `performance.now()`.
   */
  readonly setSystemTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Freezes browser `Date` at `time` (`mode: "fixed"`) while allowing
   * `performance.now()` and timers (`setTimeout`, `setInterval`,
   * `requestAnimationFrame`) to run in real time.
   */
  readonly setFixedTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>

  /** Retrieves the current epoch timestamp in milliseconds from the installed clock. */
  readonly currentTimeMillis: Effect.Effect<number, BrowserError.BrowserError>

  /** Retrieves the current {@link ClockState} of the installed browser clock. */
  readonly state: Effect.Effect<ClockState, BrowserError.BrowserError>

  /** Returns whether a controllable fake clock is currently installed on the page. */
  readonly isInstalled: Effect.Effect<boolean>
}
