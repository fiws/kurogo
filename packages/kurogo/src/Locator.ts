/**
 * Pure, composable, unbound DOM locators and bound frame-scoped locator
 * handles.
 *
 * Unbound {@link Locator} values are immutable data descriptions of how to find
 * DOM elements, independent of any live `Page` or `Frame`. Define locators once
 * at module scope, refine and compose them with `Pipeable` combinators (`find`,
 * `inFrame`, `filter`, `and`, `or`, `first`, `last`, `nth`, `describe`), and
 * bind them to a live {@link Page.Page} or {@link Frame.Frame} via
 * `page.locator(loc)` / `frame.locator(loc)` to obtain a {@link BoundLocator}
 * with zero leaked service dependencies (`R = never`). Strict reads and actions
 * fail with `BrowserError.StrictModeError` when more than one element matches
 * unless narrowed via `first`, `last`, `nth`, or `filter`.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as Equal from "effect/Equal"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import type * as BrowserError from "./BrowserError.ts"
import type * as Frame from "./Frame.ts"
import * as InternalFiles from "./internal/files.ts"
import * as InternalLocator from "./internal/locator.ts"
import * as InternalServices from "./internal/services.ts"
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
 * Runtime type identifier for {@link BoundLocator} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const BoundLocatorTypeId = InternalServices.BoundLocatorTypeId

/**
 * Element lifecycle state accepted by {@link BoundLocator.waitFor}.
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
 * Single `<option>` selector accepted by {@link BoundLocator.selectOption}.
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
 * In-memory file payload accepted by {@link BoundLocator.setInputFiles} and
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
 * File input accepted by {@link BoundLocator.setInputFiles} and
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

type DomElement = typeof globalThis extends { readonly Element: abstract new(...args: Array<any>) => infer E } ? E
  : unknown

/**
 * A {@link Locator} bound to a live {@link Frame.Frame} (returned by
 * `page.locator(loc)` and `frame.locator(loc)`).
 *
 * **Details**
 *
 * Supports chained refinement (`find`, `inFrame`, `filter`, `and`, `or`, `nth`,
 * `first`, `last`, `describe`), queries, actions, screenshots, and
 * `Schema`-aware element evaluation with zero leaked service dependencies.
 * Implements `Pipeable` so it plugs directly into `Expect.*` assertions.
 *
 * **Example** (Binding a reusable locator to a page and interacting with it)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const emailInput = Locator.label("Email")
 * const passwordInput = Locator.label("Password")
 * const signInButton = Locator.role("button", { name: "Sign in" })
 *
 * const signIn = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.locator(emailInput).fill("ada@example.com")
 *   yield* page.locator(passwordInput).fill(Redacted.make("s3cr3t"))
 *   yield* page.locator(signInButton).click()
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BoundLocator extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [BoundLocatorTypeId]: typeof BoundLocatorTypeId
  /** The underlying pure {@link Locator}. */
  readonly locator: Locator
  /** The live {@link Frame.Frame} this locator is bound to. */
  readonly frame: Frame.Frame

  // --- Chained refinement ---

  /** Narrows to descendant elements matching `child` inside matched elements. */
  readonly find: (child: Locator) => BoundLocator
  /** Scopes inside the document of the same-origin `<iframe>` matched by `frame`. */
  readonly inFrame: (frame: Locator) => BoundLocator
  /** Filters matched elements by nested descendant locators or text predicates. */
  readonly filter: (options: {
    readonly has?: Locator | undefined
    readonly hasNot?: Locator | undefined
    readonly hasText?: string | RegExp | undefined
    readonly hasNotText?: string | RegExp | undefined
  }) => BoundLocator
  /** Intersects with `other`, matching only elements matched by both. */
  readonly and: (other: Locator) => BoundLocator
  /** Unions with `other`, matching elements matched by either. */
  readonly or: (other: Locator) => BoundLocator
  /** Narrows to the zero-based `index`-th match (negative indices count from the end). */
  readonly nth: (index: number) => BoundLocator
  /** Narrows to the first matching element (`nth(0)`). */
  readonly first: BoundLocator
  /** Narrows to the last matching element (`nth(-1)`). */
  readonly last: BoundLocator
  /** Attaches a human-readable diagnostic label to the bound locator. */
  readonly describe: (label: string) => BoundLocator

  // --- Queries & waiting ---

  /** Waits until the matched element reaches `state` (defaults to `"visible"`). */
  readonly waitFor: (state?: WaitState | undefined) => Effect.Effect<void, BrowserError.BrowserError>
  /** Counts currently matched elements without auto-waiting or strict-mode checks. */
  readonly count: Effect.Effect<number, BrowserError.BrowserError>
  /** Resolves individual `nth`-narrowed {@link BoundLocator} handles for each current match. */
  readonly all: Effect.Effect<ReadonlyArray<BoundLocator>, BrowserError.BrowserError>
  /** Checks immediately whether the first matched element is visible. */
  readonly isVisible: Effect.Effect<boolean, BrowserError.BrowserError>
  /** Checks immediately whether no elements match or the first match is hidden. */
  readonly isHidden: Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and checks whether it is enabled. */
  readonly isEnabled: Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and checks whether it is disabled. */
  readonly isDisabled: Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and checks whether it is checked. */
  readonly isChecked: Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its viewport bounding box. */
  readonly boundingBox: Effect.Effect<Option.Option<BoundingBox>, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its `textContent`. */
  readonly textContent: Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its `innerText`. */
  readonly innerText: Effect.Effect<string, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its `innerHTML`. */
  readonly innerHTML: Effect.Effect<string, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its input value. */
  readonly inputValue: Effect.Effect<string, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads the named HTML attribute. */
  readonly getAttribute: (name: string) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  /** Reads `textContent` immediately for every matched element. */
  readonly allTextContents: Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  /** Reads `innerText` immediately for every matched element. */
  readonly allInnerTexts: Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>

  // --- Actions ---

  /** Clicks the strict matched element after auto-waiting for visibility and enabledness. */
  readonly click: (options?: {
    readonly button?: MouseButton | undefined
    readonly clickCount?: number | undefined
    readonly delay?: Duration.Input | undefined
    readonly modifiers?: ReadonlyArray<Modifier> | undefined
    readonly position?: Point | undefined
    readonly force?: boolean | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>
  /** Double-clicks the strict matched element after auto-waiting for visibility and enabledness. */
  readonly dblclick: (options?: {
    readonly button?: MouseButton | undefined
    readonly delay?: Duration.Input | undefined
    readonly modifiers?: ReadonlyArray<Modifier> | undefined
    readonly position?: Point | undefined
    readonly force?: boolean | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>
  /** Hovers the pointer over the strict matched element. */
  readonly hover: (options?: {
    readonly modifiers?: ReadonlyArray<Modifier> | undefined
    readonly position?: Point | undefined
    readonly force?: boolean | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>
  /** Focuses the strict matched element. */
  readonly focus: Effect.Effect<void, BrowserError.BrowserError>
  /** Blurs the strict matched element. */
  readonly blur: Effect.Effect<void, BrowserError.BrowserError>
  /** Fills the strict editable element with `value`. */
  readonly fill: (
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Clears the strict editable element. */
  readonly clear: (options?: { readonly force?: boolean | undefined }) => Effect.Effect<void, BrowserError.BrowserError>
  /** Focuses the strict matched element and presses `key`. */
  readonly press: (
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Focuses the strict matched element and types `textValue` sequentially. */
  readonly pressSequentially: (
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Ensures the matched checkbox or radio is checked. */
  readonly check: (options?: { readonly force?: boolean | undefined }) => Effect.Effect<void, BrowserError.BrowserError>
  /** Ensures the matched checkbox is unchecked. */
  readonly uncheck: (
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Selects one or more options on a matched `<select>` element. */
  readonly selectOption: (
    values: SelectOption | ReadonlyArray<SelectOption>
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  /** Sets the selected files on a matched file `<input>`. */
  readonly setInputFiles: (files: FileInput) => Effect.Effect<void, BrowserError.BrowserError>
  /** Scrolls the strict matched element into view if needed. */
  readonly scrollIntoViewIfNeeded: Effect.Effect<void, BrowserError.BrowserError>
  /** Captures a screenshot of the strict matched element. */
  readonly screenshot: (options?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly omitBackground?: boolean | undefined
  }) => Effect.Effect<Uint8Array, BrowserError.BrowserError>

  // --- Evaluation ---

  /**
   * Evaluates a JavaScript function against the strict matched element,
   * optionally decoding the JSON result with `Schema.toCodecJson(schema)`.
   */
  readonly evaluate: {
    <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
      schema: S,
      fn: (element: DomElement, ...args: Types.NoInfer<Args>) => unknown,
      ...args: Args
    ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
    <Args extends ReadonlyArray<unknown>, R>(
      fn: (element: DomElement, ...args: Types.NoInfer<Args>) => R | Promise<R>,
      ...args: Args
    ): Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  }

  /**
   * Evaluates a JavaScript function against all matched elements, optionally
   * decoding the JSON result with `Schema.toCodecJson(schema)`.
   */
  readonly evaluateAll: {
    <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
      schema: S,
      fn: (elements: ReadonlyArray<DomElement>, ...args: Types.NoInfer<Args>) => unknown,
      ...args: Args
    ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
    <Args extends ReadonlyArray<unknown>, R>(
      fn: (elements: ReadonlyArray<DomElement>, ...args: Types.NoInfer<Args>) => R | Promise<R>,
      ...args: Args
    ): Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  }
}

/**
 * Returns whether a value is a {@link BoundLocator}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBoundLocator = (u: unknown): u is BoundLocator => Predicate.hasProperty(u, BoundLocatorTypeId)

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
 *   yield* page.locator(searchBox).fill("effect")
 *   yield* page.locator(submitButton).click()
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
 *   yield* page.locator(deleteAlice).click()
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
