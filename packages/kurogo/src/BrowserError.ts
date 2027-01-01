/**
 * Errors produced by `kurogo`.
 *
 * Every high-level browser failure is represented as a {@link BrowserError}
 * carrying a structured `reason`. Backend protocol and transport failures are
 * normalized into protocol-agnostic reasons ({@link TransportError},
 * {@link ProtocolError}, {@link ClosedError}, {@link TimeoutError}) while
 * retaining the underlying error in `cause`, so callers can recover selectively
 * with `Effect.catchReason` across any browser backend.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Function from "effect/Function"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

/**
 * Runtime type identifier for {@link BrowserError} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = "~kurogo/BrowserError" as const

/**
 * Runtime type identifier for {@link BrowserErrorReason} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const ReasonTypeId = "~kurogo/BrowserError/Reason" as const

/**
 * The underlying browser transport failed: a WebSocket, pipe, or HTTP
 * connection could not be opened, written to, or read from, or closed
 * unexpectedly.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TransportError extends Schema.Error<TransportError>("kurogo/BrowserError/TransportError")({
  _tag: Schema.tag("TransportError"),
  /** Human-readable description of the transport failure. */
  description: Schema.optional(Schema.String),
  /** WebSocket close status code, when the connection closed with a close frame. */
  closeCode: Schema.optional(Schema.Int),
  /** Underlying transport or protocol error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted error summary including `closeCode` when present. */
  override get message(): string {
    const base = this.description ?? "Browser transport failed"
    return this.closeCode === undefined ? base : `${base} (close code ${this.closeCode})`
  }
}

/**
 * The browser backend returned a protocol error for a command or sent a
 * malformed payload.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ProtocolError extends Schema.Error<ProtocolError>("kurogo/BrowserError/ProtocolError")({
  _tag: Schema.tag("ProtocolError"),
  /** Protocol command or method name that failed, when known. */
  method: Schema.optional(Schema.String),
  /** Protocol-specific error code (numeric CDP code or BiDi error string). */
  code: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
  /** Error description returned by the browser backend or payload validator. */
  description: Schema.optional(Schema.String),
  /** Underlying backend protocol error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted error summary including `method` and `code` when present. */
  override get message(): string {
    const base = this.description ?? "Browser protocol error"
    const prefix = this.method === undefined ? "" : `${this.method}: `
    return this.code === undefined ? `${prefix}${base}` : `${prefix}${base} (code ${this.code})`
  }
}

/**
 * The requested capability or escape hatch is not supported by the active
 * browser backend.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class UnsupportedError extends Schema.Error<UnsupportedError>("kurogo/BrowserError/UnsupportedError")({
  _tag: Schema.tag("UnsupportedError"),
  /** Name of the unsupported capability or API. */
  feature: Schema.String,
  /** Additional explanation of why the feature is unavailable on the active backend. */
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted error summary for the unsupported feature. */
  override get message(): string {
    return this.description ?? `Browser backend does not support ${this.feature}`
  }
}

/**
 * Failed to resolve, launch, or establish an initial connection to a browser
 * process.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class LaunchError extends Schema.Error<LaunchError>("kurogo/BrowserError/LaunchError")({
  _tag: Schema.tag("LaunchError"),
  /** Path to the browser executable that failed to launch, when resolved. */
  executablePath: Schema.optional(Schema.String),
  /** Process exit code if the browser terminated during startup. */
  exitCode: Schema.optional(Schema.Int),
  /** Captured standard error output from the browser process. */
  stderr: Schema.optional(Schema.String),
  /** Human-readable description of why launching or connecting failed. */
  description: Schema.String,
  /** Underlying process spawn or connection error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted launch failure summary including `executablePath` and `exitCode` when present. */
  override get message(): string {
    const prefix = this.executablePath === undefined ? "" : `${this.executablePath}: `
    const suffix = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`
    return `${prefix}${this.description}${suffix}`
  }
}

/**
 * A frame or page navigation failed at the network or document level.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class NavigationError extends Schema.Error<NavigationError>("kurogo/BrowserError/NavigationError")({
  _tag: Schema.tag("NavigationError"),
  /** Target URL whose navigation failed. */
  url: Schema.String,
  /** Browser-reported network or document error string (e.g. `net::ERR_NAME_NOT_RESOLVED`). */
  errorText: Schema.optional(Schema.String),
  /** Additional diagnostic description of the navigation failure. */
  description: Schema.optional(Schema.String),
  /** Underlying backend error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted navigation failure summary including `url` and error details. */
  override get message(): string {
    const detail = this.errorText ?? this.description ?? "navigation failed"
    return `Navigation to ${this.url} failed: ${detail}`
  }
}

/**
 * JavaScript evaluated in a frame threw an exception or returned an
 * unserializable value.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class EvaluationError extends Schema.Error<EvaluationError>("kurogo/BrowserError/EvaluationError")({
  _tag: Schema.tag("EvaluationError"),
  /** Exception summary text reported by the JavaScript runtime. */
  text: Schema.String,
  /** 0-based line number where the exception occurred, when available. */
  lineNumber: Schema.optional(Schema.Int),
  /** 0-based column number where the exception occurred, when available. */
  columnNumber: Schema.optional(Schema.Int),
  /** Formatted JavaScript stack trace from the page execution context. */
  stackTrace: Schema.optional(Schema.String),
  /** Remote exception description (e.g. `TypeError: Cannot read properties of null`). */
  exceptionDescription: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Exception message (`exceptionDescription` when available, otherwise `text`). */
  override get message(): string {
    return this.exceptionDescription ?? this.text
  }
}

/**
 * A strict locator matched more than one element.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class StrictModeError extends Schema.Error<StrictModeError>("kurogo/BrowserError/StrictModeError")({
  _tag: Schema.tag("StrictModeError"),
  /** Locator description or selector expression that resolved to multiple elements. */
  selector: Schema.String,
  /** Number of DOM elements matched by the locator. */
  count: Schema.Int,
  /** Truncated outer HTML previews of matched elements (up to 5), when available. */
  matches: Schema.optional(Schema.Array(Schema.String)),
  /** Optional custom description of the strict-mode violation. */
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted strict-mode violation message including `selector`, `count`, and matched element previews when present. */
  override get message(): string {
    if (this.description !== undefined) return this.description
    const base = `Strict mode violation: locator "${this.selector}" resolved to ${this.count} elements`
    if (this.matches === undefined || this.matches.length === 0) return base
    const lines = this.matches.map((match, index) => `  ${index + 1}) ${match}`)
    if (this.count > this.matches.length) {
      lines.push(`  ... and ${this.count - this.matches.length} more`)
    }
    return `${base}:\n${lines.join("\n")}`
  }
}

/**
 * An element could not satisfy an actionability requirement such as being
 * visible, enabled, or editable.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ActionabilityError extends Schema.Error<ActionabilityError>(
  "kurogo/BrowserError/ActionabilityError"
)({
  _tag: Schema.tag("ActionabilityError"),
  /** Locator description or selector targeted by the action. */
  selector: Schema.String,
  /** Action that could not be performed (e.g. `"click"`, `"fill"`, `"check"`). */
  action: Schema.String,
  /** Reason the target element failed actionability checks (e.g. disabled, hidden, or not editable). */
  description: Schema.String
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted actionability failure message including `action`, `selector`, and `description`. */
  override get message(): string {
    return `Cannot ${this.action} locator "${this.selector}": ${this.description}`
  }
}

/**
 * An operation exceeded the configured `Browser.DefaultTimeout` or a backend
 * command deadline.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TimeoutError extends Schema.Error<TimeoutError>("kurogo/BrowserError/TimeoutError")({
  _tag: Schema.tag("TimeoutError"),
  /** Operation or protocol command that timed out (e.g. `"click"`, `"waitFor"`). */
  operation: Schema.String,
  /** Locator selector targeted by the operation, when applicable. */
  selector: Schema.optional(Schema.String),
  /** Formatted timeout duration that elapsed (e.g. `"5s"`). */
  duration: Schema.optional(Schema.String),
  /** Additional diagnostic description of the timeout. */
  description: Schema.optional(Schema.String),
  /** Underlying backend timeout error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted timeout message including `operation`, `selector`, and `duration` when present. */
  override get message(): string {
    if (this.description !== undefined) return this.description
    const target = this.selector === undefined ? this.operation : `${this.operation}("${this.selector}")`
    return this.duration === undefined ? `${target} timed out` : `${target} timed out after ${this.duration}`
  }
}

/**
 * The browser, context, page, or frame closed before the operation completed.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ClosedError extends Schema.Error<ClosedError>("kurogo/BrowserError/ClosedError")({
  _tag: Schema.tag("ClosedError"),
  /** Browser resource that closed before the operation completed. */
  target: Schema.Literals(["browser", "context", "page", "frame"]),
  /** Additional detail about why the target closed. */
  description: Schema.optional(Schema.String),
  /** Underlying close or detach error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted close failure message. */
  override get message(): string {
    return this.description ?? `Browser ${this.target} closed`
  }
}

/**
 * A file download was canceled, failed, or could not be read or saved.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class DownloadError extends Schema.Error<DownloadError>("kurogo/BrowserError/DownloadError")({
  _tag: Schema.tag("DownloadError"),
  /** Source URL of the download that failed or was canceled. */
  url: Schema.String,
  /** Suggested filename reported by the browser, when available. */
  suggestedFilename: Schema.optional(Schema.String),
  /** Terminal download state reported by the browser, if known. */
  status: Schema.optional(Schema.Literals(["canceled", "failed"])),
  /** Additional description of why the download failed or could not be saved. */
  description: Schema.optional(Schema.String),
  /** Underlying I/O or backend error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted download failure message including `suggestedFilename` and `url`. */
  override get message(): string {
    if (this.description !== undefined) return this.description
    const target = this.suggestedFilename !== undefined && this.suggestedFilename.length > 0
      ? `"${this.suggestedFilename}" (${this.url})`
      : this.url
    return this.status === "canceled"
      ? `Download of ${target} was canceled`
      : `Download of ${target} failed`
  }
}

/**
 * Union of all failure reasons carried by {@link BrowserError}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type BrowserErrorReason =
  | TransportError
  | ProtocolError
  | UnsupportedError
  | LaunchError
  | NavigationError
  | EvaluationError
  | StrictModeError
  | ActionabilityError
  | TimeoutError
  | ClosedError
  | DownloadError

/**
 * Schema for {@link BrowserErrorReason}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const BrowserErrorReason: Schema.Union<[
  typeof TransportError,
  typeof ProtocolError,
  typeof UnsupportedError,
  typeof LaunchError,
  typeof NavigationError,
  typeof EvaluationError,
  typeof StrictModeError,
  typeof ActionabilityError,
  typeof TimeoutError,
  typeof ClosedError,
  typeof DownloadError
]> = Schema.Union([
  TransportError,
  ProtocolError,
  UnsupportedError,
  LaunchError,
  NavigationError,
  EvaluationError,
  StrictModeError,
  ActionabilityError,
  TimeoutError,
  ClosedError,
  DownloadError
])

/**
 * Error wrapping a structured {@link BrowserErrorReason}.
 *
 * **Details**
 *
 * Use `Effect.catchReason` or `Effect.catchReasons` to recover from selected
 * reasons. The error's `message` and `cause` delegate to its `reason`.
 *
 * **Example** (Recovering from specific browser error reasons)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const banner = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   return yield* page.textContent(Locator.css(".promo-banner")).pipe(
 *     Effect.catchReason("BrowserError", "TimeoutError", () => Effect.succeed(null))
 *   )
 * })
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class BrowserError extends Schema.Error<BrowserError>("kurogo/BrowserError/BrowserError")({
  _tag: Schema.tag("BrowserError"),
  /** Structured failure reason carrying typed error details. */
  reason: BrowserErrorReason
}) {
  readonly [TypeId] = TypeId

  /** Underlying error cause, delegating to `reason`. */
  override readonly cause = this.reason

  /** Human-readable error message, delegating to `reason.message`. */
  override get message(): string {
    return this.reason.message
  }
}

/**
 * Returns whether a value is a {@link BrowserError}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserError = (u: unknown): u is BrowserError => Predicate.hasProperty(u, TypeId)

/**
 * Returns whether a value is a {@link BrowserErrorReason}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserErrorReason = (u: unknown): u is BrowserErrorReason => Predicate.hasProperty(u, ReasonTypeId)

/**
 * Returns whether an error is a transient {@link BrowserError} that may
 * succeed on retry.
 *
 * **When to use**
 *
 * Use with `Effect.retry({ while: BrowserError.isTransient })` to retry
 * operations that failed due to transient network, transport, or deadline
 * issues without retrying deterministic errors such as
 * {@link StrictModeError} or {@link EvaluationError}.
 *
 * **Details**
 *
 * Matches {@link BrowserError} values whose `reason` is a
 * {@link TimeoutError}, {@link TransportError}, or {@link NavigationError}.
 *
 * **Example** (Retrying transient navigation failures)
 *
 * ```ts
 * import { Effect, Schedule } from "effect"
 * import { BrowserError, Page } from "kurogo"
 *
 * const resilientGoto = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   return yield* page.goto("https://example.com").pipe(
 *     Effect.retry({
 *       while: BrowserError.isTransient,
 *       schedule: Schedule.recurs(2)
 *     })
 *   )
 * })
 * ```
 *
 * @see {@link isReason} for matching a specific {@link BrowserErrorReason} tag
 *
 * @stability experimental
 * @category predicates
 * @since 0.1.0
 */
export const isTransient = (error: unknown): boolean =>
  isBrowserError(error) && (
    error.reason._tag === "TimeoutError" ||
    error.reason._tag === "TransportError" ||
    error.reason._tag === "NavigationError"
  )

/**
 * Returns whether a value is a {@link BrowserError} carrying a
 * {@link BrowserErrorReason} with the given `_tag`.
 *
 * **When to use**
 *
 * Use with `Effect.catchIf` or `Effect.retry` to narrow and handle a specific
 * failure reason across any browser backend.
 *
 * **Example** (Narrowing a strict-mode error with `Effect.catchIf`)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserError, Locator, Page } from "kurogo"
 *
 * const safeClick = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.click(Locator.role("button")).pipe(
 *     Effect.catchIf(
 *       BrowserError.isReason("StrictModeError"),
 *       (err) => Effect.logWarning(`Matched ${err.reason.count} buttons for ${err.reason.selector}`)
 *     )
 *   )
 * })
 * ```
 *
 * @see {@link isTransient} for matching common retryable failures
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isReason: {
  <Tag extends BrowserErrorReason["_tag"]>(
    tag: Tag
  ): (u: unknown) => u is BrowserError & { readonly reason: Extract<BrowserErrorReason, { readonly _tag: Tag }> }
  <Tag extends BrowserErrorReason["_tag"]>(
    u: unknown,
    tag: Tag
  ): u is BrowserError & { readonly reason: Extract<BrowserErrorReason, { readonly _tag: Tag }> }
} = Function.dual(
  2,
  <Tag extends BrowserErrorReason["_tag"]>(
    u: unknown,
    tag: Tag
  ): u is BrowserError & { readonly reason: Extract<BrowserErrorReason, { readonly _tag: Tag }> } =>
    isBrowserError(u) && u.reason._tag === tag
)
