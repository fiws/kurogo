/**
 * Declarative dialog models, actions, and handler helpers for blocking
 * JavaScript dialogs (`alert`, `confirm`, `prompt`, and `beforeunload`).
 *
 * Attach handlers to a live page via {@link Page.Page.onDialog}. Unhandled
 * dialogs are automatically dismissed so a page can never deadlock waiting on a
 * modal prompt. Handlers return a {@link DialogAction} value (synchronously or
 * inside an `Effect` with `E = never`) and unregister automatically when their
 * owning `Scope` closes.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link DialogAction} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const DialogActionTypeId = "~kurogo/Dialog/DialogAction" as const

/**
 * Blocking JavaScript dialog opened by a page (`alert`, `confirm`, `prompt`,
 * or `beforeunload`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Dialog {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload"
  readonly message: string
  readonly defaultValue: string
}

/**
 * Decision returned by a {@link Handler} for an open {@link Dialog}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type DialogAction =
  | {
    readonly [DialogActionTypeId]: typeof DialogActionTypeId
    readonly _tag: "Accept"
    readonly promptText?: string | Redacted.Redacted<string> | undefined
  }
  | {
    readonly [DialogActionTypeId]: typeof DialogActionTypeId
    readonly _tag: "Dismiss"
  }

/**
 * Callback invoked when a JavaScript {@link Dialog} opens on a page.
 *
 * **Details**
 *
 * Returning a {@link DialogAction} directly avoids wrapping pure decisions in
 * `Effect.succeed`. The error channel is constrained to `never` so callers
 * handle failures explicitly instead of leaving a modal dialog open.
 *
 * **Example** (Responding differently to confirm and prompt dialogs)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Dialog, Locator, Page } from "kurogo"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const page = yield* Page.Page
 *     yield* page.onDialog((dialog) =>
 *       dialog.type === "prompt"
 *         ? Dialog.accept("DELETE")
 *         : dialog.type === "confirm"
 *         ? Dialog.accept()
 *         : Dialog.dismiss
 *     )
 *     yield* page.locator(Locator.role("button", { name: "Delete item" })).click()
 *   })
 * )
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Handler<R = never> = (
  dialog: Dialog
) => DialogAction | Effect.Effect<DialogAction, never, R>

/**
 * Returns whether a value is a {@link DialogAction}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isDialogAction = (u: unknown): u is DialogAction => Predicate.hasProperty(u, DialogActionTypeId)

/**
 * Creates a {@link DialogAction} that accepts a JavaScript dialog, optionally
 * supplying prompt text.
 *
 * @see {@link dismiss} to dismiss a dialog instead
 * @see {@link autoAccept} for a reusable {@link Handler} accepting every dialog
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const accept = (promptText?: string | Redacted.Redacted<string> | undefined): DialogAction => ({
  [DialogActionTypeId]: DialogActionTypeId,
  _tag: "Accept",
  promptText
})

/**
 * {@link DialogAction} that dismisses a JavaScript dialog.
 *
 * @see {@link accept} to accept a dialog instead
 * @see {@link autoDismiss} for a reusable {@link Handler} dismissing every dialog
 *
 * @stability experimental
 * @category constants
 * @since 0.1.0
 */
export const dismiss: DialogAction = {
  [DialogActionTypeId]: DialogActionTypeId,
  _tag: "Dismiss"
}

/**
 * Creates a {@link Handler} that accepts every dialog, optionally supplying
 * prompt text. Pass to `page.onDialog(Dialog.autoAccept(...))`.
 *
 * @see {@link autoDismiss} to dismiss every dialog instead
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const autoAccept = (promptText?: string | Redacted.Redacted<string> | undefined): Handler => {
  const action = accept(promptText)
  return () => action
}

/**
 * {@link Handler} that dismisses every dialog. Pass to
 * `page.onDialog(Dialog.autoDismiss)`.
 *
 * @see {@link autoAccept} to accept every dialog instead
 *
 * @stability experimental
 * @category constants
 * @since 0.1.0
 */
export const autoDismiss: Handler = () => dismiss
