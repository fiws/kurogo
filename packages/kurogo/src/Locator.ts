/**
 * Pure, composable, unbound DOM locators.
 *
 * {@link Locator} values are immutable data descriptions of how to find DOM
 * elements, independent of any live `Page` or `Frame`. Define locators once at
 * module scope, refine and compose them with `Pipeable` combinators (`find`,
 * `inFrame`, `filter`, `and`, `or`, `first`, `last`, `nth`, `describe`), and
 * pass them directly to methods on {@link Page.Page}, {@link Frame.Frame}, or
 * `Expect.*` with zero leaked service dependencies (`R = never`). Strict reads
 * and actions fail with `BrowserError.StrictModeError` when more than one
 * element matches unless narrowed via `first`, `last`, `nth`, or `filter`.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Equal from "effect/Equal"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Frame from "./Frame.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalLocator from "./internal/locator.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Locator} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalLocator.LocatorTypeId

/**
 * Element lifecycle state accepted by {@link Frame.FrameOps.waitFor}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type WaitState = "attached" | "detached" | "visible" | "hidden"

/**
 * Mouse button identifier for pointer actions.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type MouseButton = "left" | "right" | "middle"

/**
 * Keyboard modifier key held during pointer actions.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Modifier = "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift"

/**
 * Two-dimensional viewport or element-relative coordinates in CSS pixels.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Point {
  readonly x: number
  readonly y: number
}

/**
 * Element bounding box in CSS pixels relative to the viewport.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BoundingBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * WAI-ARIA role accepted by {@link role}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type AriaRole =
  | "alert"
  | "alertdialog"
  | "application"
  | "article"
  | "banner"
  | "blockquote"
  | "button"
  | "caption"
  | "cell"
  | "checkbox"
  | "code"
  | "columnheader"
  | "combobox"
  | "complementary"
  | "contentinfo"
  | "definition"
  | "deletion"
  | "dialog"
  | "document"
  | "emphasis"
  | "feed"
  | "figure"
  | "form"
  | "generic"
  | "graphics-document"
  | "graphics-object"
  | "graphics-symbol"
  | "grid"
  | "gridcell"
  | "group"
  | "heading"
  | "img"
  | "insertion"
  | "link"
  | "list"
  | "listbox"
  | "listitem"
  | "log"
  | "main"
  | "marquee"
  | "math"
  | "menu"
  | "menubar"
  | "menuitem"
  | "menuitemcheckbox"
  | "menuitemradio"
  | "meter"
  | "navigation"
  | "none"
  | "note"
  | "option"
  | "paragraph"
  | "presentation"
  | "progressbar"
  | "radio"
  | "radiogroup"
  | "region"
  | "row"
  | "rowgroup"
  | "rowheader"
  | "scrollbar"
  | "search"
  | "searchbox"
  | "separator"
  | "slider"
  | "spinbutton"
  | "status"
  | "strong"
  | "subscript"
  | "superscript"
  | "switch"
  | "tab"
  | "table"
  | "tablist"
  | "tabpanel"
  | "term"
  | "textbox"
  | "time"
  | "timer"
  | "toolbar"
  | "tooltip"
  | "tree"
  | "treegrid"
  | "treeitem"
  | (string & {})

/**
 * Single `<option>` selector accepted by {@link Frame.FrameOps.selectOption}.
 *
 * **Details**
 *
 * Accepts a plain option value string or an object specifying at least one of
 * `value`, `label`, or `index`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type SelectOption =
  | string
  | {
    readonly value: string
    readonly label?: string | undefined
    readonly index?: number | undefined
  }
  | {
    readonly value?: string | undefined
    readonly label: string
    readonly index?: number | undefined
  }
  | {
    readonly value?: string | undefined
    readonly label?: string | undefined
    readonly index: number
  }

/**
 * In-memory file payload accepted by {@link Frame.FrameOps.setInputFiles} and
 * `FileChooser.setFiles`.
 *
 * **Details**
 *
 * Useful for uploading dynamically generated content or running against remote
 * browsers without writing temporary files to disk. When `mimeType` is
 * omitted, the browser `File` is constructed with an empty MIME type (`""`).
 *
 * @see {@link FileInput} for all accepted file inputs
 * @see {@link isFilePayload} for narrowing unknown values
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FilePayload {
  readonly name: string
  readonly mimeType?: string | undefined
  readonly buffer: Uint8Array
}

/**
 * File input accepted by {@link Frame.FrameOps.setInputFiles} and
 * `FileChooser.setFiles`: a local file path, an array of local file paths (or
 * `[]` to clear), an in-memory {@link FilePayload}, or an array of
 * {@link FilePayload} values.
 *
 * **Gotchas**
 *
 * Mixing file paths (`string`) and in-memory {@link FilePayload} objects in a
 * single array is rejected at both compile time and runtime.
 *
 * @see {@link FilePayload} for in-memory file uploads
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FileInput =
  | string
  | ReadonlyArray<string>
  | FilePayload
  | ReadonlyArray<FilePayload>

/**
 * Returns whether a value is a {@link FilePayload}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFilePayload = (u: unknown): u is FilePayload => InternalFiles.isFilePayload(u)

/**
 * Pure, immutable, unbound DOM element locator supporting `Pipeable`,
 * `Inspectable`, and structural `Equal`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Locator extends Pipeable.Pipeable, Inspectable.Inspectable, Equal.Equal {
  readonly [TypeId]: typeof TypeId
  readonly selector: string
  readonly description?: string | undefined
}

/**
 * Returns whether a value is an unbound {@link Locator}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isLocator = (u: unknown): u is Locator => Predicate.hasProperty(u, TypeId)

/**
 * DOM `Element` type when DOM lib types are available in the consumer's
 * `tsconfig.json`, falling back to `unknown` otherwise.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type DomElement = typeof globalThis extends { readonly Element: abstract new(...args: Array<any>) => infer E }
  ? E
  : unknown

/**
 * Creates a {@link Locator} matching elements by CSS selector.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const css = (selector: string): Locator => InternalLocator.css(selector)

/**
 * Creates a {@link Locator} matching elements by WAI-ARIA role and accessible
 * attributes.
 *
 * **Example** (Defining reusable accessible locators)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const searchBox = Locator.role("searchbox", { name: "Search docs" })
 * const submitButton = Locator.role("button", { name: "Search" })
 *
 * const search = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.fill(searchBox, "effect")
 *   yield* page.click(submitButton)
 * })
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const role = (
  roleName: AriaRole,
  options?: {
    readonly name?: string | RegExp | undefined
    readonly exact?: boolean | undefined
    readonly checked?: boolean | undefined
    readonly disabled?: boolean | undefined
    readonly expanded?: boolean | undefined
    readonly pressed?: boolean | undefined
    readonly selected?: boolean | undefined
    readonly level?: number | undefined
    readonly includeHidden?: boolean | undefined
  } | undefined
): Locator => InternalLocator.role(roleName, options)

/**
 * Creates a {@link Locator} matching elements containing the given text.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const text = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator => InternalLocator.text(matcher, options)

/**
 * Creates a {@link Locator} matching form controls associated with the given
 * label text or `aria-label`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const label = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator => InternalLocator.label(matcher, options)

/**
 * Creates a {@link Locator} matching elements by their `placeholder` attribute.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const placeholder = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator => InternalLocator.placeholder(matcher, options)

/**
 * Creates a {@link Locator} matching elements by their `data-testid` attribute.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const testId = (id: string | RegExp): Locator => InternalLocator.testId(id)

/**
 * Narrows a {@link Locator} to descendant elements matching `child` inside
 * elements matched by `self`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const find: {
  (child: Locator): (self: Locator) => Locator
  (self: Locator, child: Locator): Locator
} = Function.dual(2, (self: Locator, child: Locator): Locator => InternalLocator.findLocator(self, child))

/**
 * Scopes a {@link Locator} inside the document of the same-origin `<iframe>`
 * matched by `frame`.
 *
 * **Details**
 *
 * Resolves elements through `iframe.contentDocument` in the parent frame's
 * execution context. Cross-origin out-of-process iframes (OOPIFs) do not expose
 * `contentDocument` and require targeting the child `Frame` via
 * {@link Page.Page.frame} or {@link Frame.Frame.frame}.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const inFrame: {
  (frame: Locator): (self: Locator) => Locator
  (self: Locator, frame: Locator): Locator
} = Function.dual(2, (self: Locator, frame: Locator): Locator => InternalLocator.inFrameLocator(self, frame))

/**
 * Filters elements matched by `self` according to nested descendant locators or
 * text predicates.
 *
 * **Example** (Narrowing a specific row before clicking its nested action button)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const deleteAlice = Locator.role("row").pipe(
 *   Locator.filter({ hasText: "Alice" }),
 *   Locator.find(Locator.role("button", { name: "Delete" })),
 *   Locator.describe("Delete button for Alice")
 * )
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.click(deleteAlice)
 * })
 * ```
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const filter: {
  (options: {
    readonly has?: Locator | undefined
    readonly hasNot?: Locator | undefined
    readonly hasText?: string | RegExp | undefined
    readonly hasNotText?: string | RegExp | undefined
  }): (self: Locator) => Locator
  (
    self: Locator,
    options: {
      readonly has?: Locator | undefined
      readonly hasNot?: Locator | undefined
      readonly hasText?: string | RegExp | undefined
      readonly hasNotText?: string | RegExp | undefined
    }
  ): Locator
} = Function.dual(
  2,
  (
    self: Locator,
    options: {
      readonly has?: Locator | undefined
      readonly hasNot?: Locator | undefined
      readonly hasText?: string | RegExp | undefined
      readonly hasNotText?: string | RegExp | undefined
    }
  ): Locator => InternalLocator.filterLocator(self, options)
)

/**
 * Intersects two {@link Locator}s, matching only elements matched by both
 * `self` and `other`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const and: {
  (other: Locator): (self: Locator) => Locator
  (self: Locator, other: Locator): Locator
} = Function.dual(2, (self: Locator, other: Locator): Locator => InternalLocator.combineLocator("And", self, other))

/**
 * Unions two {@link Locator}s, matching elements matched by either `self` or
 * `other`.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const or: {
  (other: Locator): (self: Locator) => Locator
  (self: Locator, other: Locator): Locator
} = Function.dual(2, (self: Locator, other: Locator): Locator => InternalLocator.combineLocator("Or", self, other))

/**
 * Narrows a {@link Locator} to the zero-based `index`-th matching element.
 * Negative indices count from the end (`-1` selects the last match).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const nth: {
  (index: number): (self: Locator) => Locator
  (self: Locator, index: number): Locator
} = Function.dual(2, (self: Locator, index: number): Locator => InternalLocator.nthLocator(self, index))

/**
 * Narrows a {@link Locator} to the first matching element (`nth(0)`).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const first = (self: Locator): Locator => InternalLocator.nthLocator(self, 0)

/**
 * Narrows a {@link Locator} to the last matching element (`nth(-1)`).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const last = (self: Locator): Locator => InternalLocator.nthLocator(self, -1)

/**
 * Attaches a human-readable diagnostic label to a {@link Locator}.
 *
 * **Details**
 *
 * The label is included in `StrictModeError`, `ActionabilityError`, and
 * `TimeoutError` messages produced when executing the locator, as well as in
 * `toJSON()` output and structural `Equal` / `Hash` checks.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const describe: {
  (label: string): (self: Locator) => Locator
  (self: Locator, label: string): Locator
} = Function.dual(2, (self: Locator, label: string): Locator => InternalLocator.describeLocator(self, label))
