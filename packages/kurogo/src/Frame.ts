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
import type * as Effect from "effect/Effect"
import type * as Headers from "effect/http/Headers"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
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
 * Common document, navigation, evaluation, locator, and nested-frame
 * operations shared by both {@link Frame} and {@link Page.Page}.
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
 *     yield* target.locator(cardInput).fill(Redacted.make("4242424242424242"))
 *     yield* target.locator(payButton).click()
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
 * @since 0.1.0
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

  /**
   * Evaluates a JavaScript function inside this frame, optionally decoding the
   * JSON result with `Schema.toCodecJson(schema)`.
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
  }

  /** Polls until `fn` returns a truthy value inside this frame and resolves with that value. */
  readonly waitForFunction: <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
    // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
  ) => Effect.Effect<NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>, BrowserError.BrowserError>

  /** Binds a pure {@link Locator.Locator} to this frame. */
  readonly locator: (locator: Locator.Locator) => Locator.BoundLocator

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
