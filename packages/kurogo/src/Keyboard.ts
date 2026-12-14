/**
 * Low-level keyboard input controller exposed on {@link Page.Page.keyboard}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import type * as BrowserError from "./BrowserError.ts"
import type * as Page from "./Page.ts"

/**
 * Low-level keyboard input controller bound to a {@link Page.Page}.
 *
 * **Example** (Range-selecting rows and opening a command palette)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const rows = Locator.role("row")
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   const boundRows = page.locator(rows)
 *   yield* boundRows.nth(0).click()
 *   yield* boundRows.nth(3).click().pipe(page.keyboard.withHeld("Shift"))
 *   yield* page.keyboard.shortcut("Control", "KeyK")
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Keyboard {
  /** Presses and releases `key`, optionally holding it for `delay`. */
  readonly press: (
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /** Dispatches individual key events for each character of `text`. */
  readonly type: (
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Inserts `text` directly into the focused element without dispatching
   * per-character key events when supported by the backend.
   *
   * **Gotchas**
   *
   * On CDP (`Chromium`), this uses `Input.insertText` and does not dispatch
   * `keydown` / `keyup` events. WebDriver BiDi (`Firefox`) falls back to a
   * batched `input.performActions` key sequence that dispatches key events.
   */
  readonly insertText: (text: string | Redacted.Redacted<string>) => Effect.Effect<void, BrowserError.BrowserError>

  /** Dispatches a `keyDown` event for `key`. */
  readonly down: (key: string) => Effect.Effect<void, BrowserError.BrowserError>

  /** Dispatches a `keyUp` event for `key`. */
  readonly up: (key: string) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Holds `key` down for the duration of `effect`, guaranteeing `keyUp` is
   * dispatched even if `effect` fails or is interrupted.
   */
  readonly withHeld: {
    (key: string): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | BrowserError.BrowserError, R>
    <A, E, R>(effect: Effect.Effect<A, E, R>, key: string): Effect.Effect<A, E | BrowserError.BrowserError, R>
  }

  /**
   * Presses a keyboard chord (such as `page.keyboard.shortcut("Control", "Shift", "KeyA")`),
   * holding all leading modifier keys, pressing the final key, and releasing
   * every held key in reverse order even on failure or interruption.
   */
  readonly shortcut: (
    ...keys: readonly [string, ...ReadonlyArray<string>]
  ) => Effect.Effect<void, BrowserError.BrowserError>
}
