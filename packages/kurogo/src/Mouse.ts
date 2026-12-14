/**
 * Low-level mouse and wheel input controller exposed on {@link Page.Page.mouse}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as BrowserError from "./BrowserError.ts"
import type * as Locator from "./Locator.ts"
import type * as Page from "./Page.ts"

/**
 * Endpoint target accepted by {@link Mouse.drag}: CSS-pixel viewport
 * coordinates, an unbound {@link Locator.Locator} (resolved in the page's main
 * frame), or a {@link Locator.BoundLocator} (resolved in its bound frame).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type DragTarget = Locator.Point | Locator.Locator | Locator.BoundLocator

/**
 * Low-level mouse and wheel input controller bound to a {@link Page.Page}.
 *
 * **Example** (Drawing a stroke on a canvas and dragging between elements)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const card = Locator.text("Write docs")
 * const doneColumn = Locator.role("region", { name: "Done" })
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.mouse.move(100, 100)
 *   yield* Effect.gen(function*() {
 *     yield* page.mouse.move(250, 100, { steps: 10 })
 *     yield* page.mouse.move(250, 220, { steps: 10 })
 *   }).pipe(page.mouse.withButtonDown())
 *   yield* page.mouse.drag(card, doneColumn, { steps: 12 })
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Mouse {
  /** Moves the pointer to `(x, y)` in CSS pixels. */
  readonly move: (
    x: number,
    y: number,
    options?: { readonly steps?: number | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /** Moves the pointer to `(x, y)` and clicks. */
  readonly click: (
    x: number,
    y: number,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /** Presses a mouse button at the current pointer coordinates. */
  readonly down: (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>

  /** Releases a mouse button at the current pointer coordinates. */
  readonly up: (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>

  /** Dispatches a mouse wheel scroll event at the current pointer coordinates. */
  readonly wheel: (deltaX: number, deltaY: number) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Holds a mouse button down for the duration of `effect`, guaranteeing the
   * button is released even if `effect` fails or is interrupted.
   */
  readonly withButtonDown: {
    (options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
    }): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, R>
    <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      options?: {
        readonly button?: Locator.MouseButton | undefined
        readonly clickCount?: number | undefined
      }
    ): Effect.Effect<A, E | BrowserError.BrowserError, R>
  }

  /**
   * Performs an interrupt-safe mouse drag from `from` to `to`, accepting
   * CSS-pixel coordinates ({@link Locator.Point}), unbound
   * {@link Locator.Locator} values (resolved in the page's main frame), or
   * {@link Locator.BoundLocator} values (resolved in their bound frame).
   */
  readonly drag: (
    from: DragTarget,
    to: DragTarget,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly steps?: number | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
}
