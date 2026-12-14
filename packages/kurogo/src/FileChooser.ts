/**
 * Intercepted native file chooser handle interface and guards.
 *
 * Intercepts native OS file picker dialogs triggered by DOM, off-DOM, or iframe
 * `<input type="file">` elements via {@link Page.Page.withFileChooser} or
 * {@link Page.Page.expectEvent} (`"fileChooser"`), so automation can supply
 * local file paths or in-memory {@link Locator.FilePayload} values without
 * blocking or opening a system dialog.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import type * as Inspectable from "effect/Inspectable"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Locator from "./Locator.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link FileChooser} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.FileChooserTypeId

/**
 * Handle representing an intercepted browser file chooser dialog.
 *
 * **Example** (Uploading an in-memory file via an intercepted chooser)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.withFileChooser(
 *     page.locator(Locator.role("button", { name: "Upload report" })).click(),
 *     (chooser) =>
 *       chooser.setFiles({
 *         name: "report.csv",
 *         mimeType: "text/csv",
 *         buffer: new TextEncoder().encode("id,total\n1,42\n")
 *       })
 *   )
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FileChooser extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly isMultiple: boolean
  readonly page: Page.Page
  readonly frame: Frame.Frame

  /**
   * Sets the selected files on the `<input type="file">` element backing this
   * chooser.
   *
   * **Gotchas**
   *
   * - Fails with {@link BrowserError.ActionabilityError} if more than one file
   *   is supplied when `isMultiple` is `false`, or if file paths and
   *   {@link Locator.FilePayload} objects are mixed in a single array.
   * - Fails with {@link BrowserError.UnsupportedError} if the chooser has no
   *   backing `<input type="file">` element (such as `window.showOpenFilePicker()`).
   */
  readonly setFiles: (files: Locator.FileInput) => Effect.Effect<void, BrowserError.BrowserError>
}

/**
 * Returns whether a value is a {@link FileChooser}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFileChooser = (u: unknown): u is FileChooser => Predicate.hasProperty(u, TypeId)
