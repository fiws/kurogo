/**
 * Browser document frame handles, shared {@link FrameOps} interface, and
 * navigation / evaluation models.
 *
 * `Frame` represents a top-level document frame or an embedded `<iframe>`.
 * Obtain child frames from a {@link Page.Page} or parent {@link Frame} via
 * `page.frame(...)` / `frame.frame(...)` or `page.childFrame(...)` /
 * `frame.childFrame(...)`. Reusable helpers that operate on either a `Page` or
 * an iframe can accept {@link FrameOps}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as Headers from "effect/http/Headers"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import type * as BrowserError from "./BrowserError.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Locator from "./Locator.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Frame} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.FrameTypeId

/**
 * Backend-assigned string identifier for a {@link Frame}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FrameId = string

/**
 * Lifecycle milestone waited for by navigation operations.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type WaitUntil = "commit" | "domcontentloaded" | "load" | "networkidle"

/**
 * Document response metadata returned by {@link FrameOps.goto} and history
 * navigation operations.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NavigationResponse {
  readonly url: string
  readonly status: number
  readonly statusText: string
  readonly ok: boolean
  readonly headers: Headers.Headers
  readonly fromCache: boolean
}

/**
 * Immutable snapshot describing a {@link Frame} in the frame tree.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FrameInfo {
  readonly id: FrameId
  readonly parentId: FrameId | undefined
  readonly name: string
  readonly url: string
}

/**
 * Selector accepted by {@link FrameOps.childFrame} to pick a direct child frame
 * by index, name/URL substring, regular expression, or predicate on
 * {@link FrameInfo}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ChildFrameSelector =
  | number
  | string
  | RegExp
  | ((info: FrameInfo) => boolean)

/**
 * Options controlling bounded accessibility tree capture in
 * {@link FrameOps.ariaSnapshot}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.4
 */
export interface AriaSnapshotOptions {
  /** Maximum number of accessibility tree lines emitted before truncating. Defaults to `150`. */
  readonly maxNodes?: number | undefined
  /** Maximum nesting depth traversed in the accessibility tree. Defaults to `16`. */
  readonly maxDepth?: number | undefined
  /** Maximum character length for individual accessible names, values, and text leaves. Defaults to `160`. */
  readonly maxTextLength?: number | undefined
  /** Maximum total character budget for the serialized snapshot. Defaults to `16384`. */
  readonly maxChars?: number | undefined
}

/**
 * Common document, navigation, element interaction, query, evaluation, and
 * nested-frame operations shared by both {@link Frame} and {@link Page.Page}.
 *
 * **When to use**
 *
 * Accept `Frame.FrameOps` in reusable automation helpers so callers can pass
 * either a top-level `Page` or an embedded `Frame`.
 *
 * **Example** (Reusable helper that works on both a `Page` and an iframe)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { type Frame, Locator, Page } from "kurogo"
 *
 * const cardInput = Locator.label("Card number")
 * const payButton = Locator.role("button", { name: "Pay" })
 *
 * const enterCard = (target: Frame.FrameOps) =>
 *   Effect.gen(function*() {
 *     yield* target.fill(cardInput, Redacted.make("4242424242424242"))
 *     yield* target.click(payButton)
 *   })
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   const paymentFrame = yield* page.frame(Locator.css("iframe[title='Card input']"))
 *   yield* enterCard(paymentFrame)
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.2.0
 */
export interface FrameOps extends Pipeable.Pipeable {
  /** Backend identifier of this frame (or the page's main frame). */
  readonly id: FrameId
  /** Top-level main {@link Frame} owning this frame or page. */
  readonly mainFrame: Frame
  /** Retrieves the current URL of this frame. */
  readonly url: Effect.Effect<string, BrowserError.BrowserError>
  /** Retrieves the document title of this frame. */
  readonly title: Effect.Effect<string, BrowserError.BrowserError>
  /** Retrieves the serialized HTML document content of this frame. */
  readonly content: Effect.Effect<string, BrowserError.BrowserError>
  /**
   * Captures a compact, Locator-aligned accessibility (ARIA) tree snapshot of
   * this frame (or of the strict element matched by `locator`), omitting hidden
   * and decorative DOM nodes and never exposing password input values.
   */
  readonly ariaSnapshot: {
    (options?: AriaSnapshotOptions | undefined): Effect.Effect<string, BrowserError.BrowserError>
    (
      locator: Locator.Locator,
      options?: AriaSnapshotOptions | undefined
    ): Effect.Effect<string, BrowserError.BrowserError>
  }

  // --- Navigation ---

  /**
   * Navigates this frame to `url`.
   *
   * Succeeds with `Option.some(response)` for HTTP document responses
   * (including 4xx/5xx) or `Option.none()` when no HTTP document response
   * occurred (such as `about:blank`, `data:`, or same-document hash
   * navigations).
   */
  readonly goto: (
    url: string,
    options?: {
      readonly waitUntil?: WaitUntil | undefined
      readonly referer?: string | undefined
    }
  ) => Effect.Effect<Option.Option<NavigationResponse>, BrowserError.BrowserError>

  /** Replaces the HTML document content of this frame. */
  readonly setContent: (
    html: string,
    options?: {
      readonly waitUntil?: WaitUntil | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /** Waits until this frame reaches the given load state. */
  readonly waitForLoadState: (state?: WaitUntil | undefined) => Effect.Effect<void, BrowserError.BrowserError>

  /** Waits until the URL of this frame matches `matcher`. */
  readonly waitForUrl: (
    matcher: string | RegExp | ((url: URL) => boolean),
    options?: {
      readonly waitUntil?: WaitUntil | undefined
    }
  ) => Effect.Effect<string, BrowserError.BrowserError>

  // --- Element queries & waiting ---

  /** Waits until the element matched by `locator` reaches `state` (defaults to `"visible"`). */
  readonly waitFor: (
    locator: Locator.Locator,
    state?: Locator.WaitState | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Counts currently matched elements without auto-waiting or strict-mode checks. */
  readonly count: (locator: Locator.Locator) => Effect.Effect<number, BrowserError.BrowserError>
  /** Resolves individual `nth`-narrowed {@link Locator.Locator} values for each current match. */
  readonly all: (locator: Locator.Locator) => Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError>
  /** Checks immediately whether the first matched element is visible. */
  readonly isVisible: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  /** Checks immediately whether no elements match or the first match is hidden. */
  readonly isHidden: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and checks whether it is enabled. */
  readonly isEnabled: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and checks whether it is disabled. */
  readonly isDisabled: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and checks whether it is checked. */
  readonly isChecked: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its viewport bounding box. */
  readonly boundingBox: (
    locator: Locator.Locator
  ) => Effect.Effect<Option.Option<Locator.BoundingBox>, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its `textContent`. */
  readonly textContent: (locator: Locator.Locator) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its `innerText`. */
  readonly innerText: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its `innerHTML`. */
  readonly innerHTML: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads its input value. */
  readonly inputValue: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  /** Auto-waits for a strict match and reads the named HTML attribute. */
  readonly getAttribute: (
    locator: Locator.Locator,
    name: string
  ) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  /** Reads `textContent` immediately for every matched element. */
  readonly allTextContents: (
    locator: Locator.Locator
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  /** Reads `innerText` immediately for every matched element. */
  readonly allInnerTexts: (locator: Locator.Locator) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>

  // --- Element actions ---

  /** Clicks the strict element matched by `locator` after auto-waiting for visibility, stability, and enabledness. */
  readonly click: (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Double-clicks the strict element matched by `locator` after auto-waiting for visibility, stability, and enabledness. */
  readonly dblclick: (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Hovers the pointer over the strict element matched by `locator`. */
  readonly hover: (
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Focuses the strict element matched by `locator`. */
  readonly focus: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  /** Blurs the strict element matched by `locator`. */
  readonly blur: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  /** Fills the strict editable element matched by `locator` with `value`. */
  readonly fill: (
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Clears the strict editable element matched by `locator`. */
  readonly clear: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Focuses the strict element matched by `locator` and presses `key`. */
  readonly press: (
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Focuses the strict element matched by `locator` and types `textValue` sequentially. */
  readonly pressSequentially: (
    locator: Locator.Locator,
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Ensures the checkbox or radio matched by `locator` is checked. */
  readonly check: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Ensures the checkbox matched by `locator` is unchecked. */
  readonly uncheck: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Selects one or more options on a `<select>` matched by `locator`. */
  readonly selectOption: (
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  /** Sets the selected files on a file `<input>` matched by `locator`. */
  readonly setInputFiles: (
    locator: Locator.Locator,
    files: Locator.FileInput
  ) => Effect.Effect<void, BrowserError.BrowserError>
  /** Scrolls the strict element matched by `locator` into view if needed. */
  readonly scrollIntoViewIfNeeded: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  /** Captures a screenshot of the strict element matched by `locator`. */
  readonly screenshot: (
    locator: Locator.Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ) => Effect.Effect<Uint8Array, BrowserError.BrowserError>

  // --- Evaluation ---

  /**
   * Evaluates a JavaScript function inside this frame or against the strict
   * element matched by `locator`, optionally decoding the JSON result with
   * `Schema.toCodecJson(schema)`.
   */
  readonly evaluate: {
    <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
      schema: S,
      fn: (...args: Types.NoInfer<Args>) => unknown,
      ...args: Args
    ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
    <Args extends ReadonlyArray<unknown>, R>(
      fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
      ...args: Args
    ): Effect.Effect<Awaited<R>, BrowserError.BrowserError>
    <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
      locator: Locator.Locator,
      schema: S,
      fn: (element: Locator.DomElement, ...args: Types.NoInfer<Args>) => unknown,
      ...args: Args
    ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
    <Args extends ReadonlyArray<unknown>, R>(
      locator: Locator.Locator,
      fn: (element: Locator.DomElement, ...args: Types.NoInfer<Args>) => R | Promise<R>,
      ...args: Args
    ): Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  }

  /**
   * Evaluates a JavaScript function against all elements matched by `locator`,
   * optionally decoding the JSON result with `Schema.toCodecJson(schema)`.
   */
  readonly evaluateAll: {
    <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
      locator: Locator.Locator,
      schema: S,
      fn: (elements: ReadonlyArray<Locator.DomElement>, ...args: Types.NoInfer<Args>) => unknown,
      ...args: Args
    ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
    <Args extends ReadonlyArray<unknown>, R>(
      locator: Locator.Locator,
      fn: (elements: ReadonlyArray<Locator.DomElement>, ...args: Types.NoInfer<Args>) => R | Promise<R>,
      ...args: Args
    ): Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  }

  /** Polls until `fn` returns a truthy value inside this frame and resolves with that value. */
  readonly waitForFunction: <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
    // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
  ) => Effect.Effect<NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>, BrowserError.BrowserError>

  // --- Nested frames ---

  /**
   * Resolves one or more nested `<iframe>` elements from outer to inner
   * starting from this frame and returns the innermost child {@link Frame}.
   */
  readonly frame: (
    ...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]
  ) => Effect.Effect<Frame, BrowserError.BrowserError>

  /**
   * Selects a direct child frame matching `selector`, failing with
   * {@link BrowserError.ActionabilityError} when no direct child matches.
   */
  readonly childFrame: (selector: ChildFrameSelector) => Effect.Effect<Frame, BrowserError.BrowserError>
}

/**
 * Handle for a browser document frame (top-level main frame or embedded
 * `<iframe>`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Frame extends FrameOps, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /** Parent frame, or `Option.none()` when this frame is the main frame. */
  readonly parent: Option.Option<Frame>
  /** Retrieves the `name` attribute of this frame. */
  readonly name: Effect.Effect<string, BrowserError.BrowserError>
  /** Lists immutable {@link FrameInfo} snapshots for direct child frames. */
  readonly children: Effect.Effect<ReadonlyArray<FrameInfo>, BrowserError.BrowserError>
}

/**
 * Returns whether a value is a {@link Frame}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFrame = (u: unknown): u is Frame => Predicate.hasProperty(u, TypeId)
