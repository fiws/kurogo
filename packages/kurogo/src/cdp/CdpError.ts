/**
 * Errors produced by `CdpClient`, `CdpTransport`, and `CdpDiscovery`.
 *
 * Every failure is a `CdpError` whose `reason` is one of the reason classes in
 * this module: transport, protocol, HTTP discovery, closed connection or
 * session, timeout, or schema validation errors.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

const TypeId = "~kurogo/cdp/CdpError" as const
const ReasonTypeId = "~kurogo/cdp/CdpError/Reason" as const

/**
 * The underlying CDP transport failed: a WebSocket, pipe, or HTTP connection
 * could not be opened, written to, or read from, or closed unexpectedly.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TransportError extends Schema.Error<TransportError>("kurogo/cdp/CdpError/TransportError")({
  _tag: Schema.tag("TransportError"),
  /** Human-readable description of the transport failure. */
  description: Schema.optional(Schema.String),
  /** WebSocket close status code, when the socket closed with a close frame. */
  closeCode: Schema.optional(Schema.Int),
  /** Underlying socket or pipe error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted error summary including `closeCode` when present. */
  override get message(): string {
    const base = this.description ?? "CDP transport failed"
    return this.closeCode === undefined ? base : `${base} (close code ${this.closeCode})`
  }
}

/**
 * The remote browser returned a CDP protocol error for a command, or sent a
 * frame that is not valid CDP JSON.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ProtocolError extends Schema.Error<ProtocolError>("kurogo/cdp/CdpError/ProtocolError")({
  _tag: Schema.tag("ProtocolError"),
  /** CDP command method name (e.g. `"Page.navigate"`), when known. */
  method: Schema.optional(Schema.String),
  /** Attached CDP target session ID, when scoped to a session. */
  sessionId: Schema.optional(Schema.String),
  /** Numeric JSON-RPC / CDP error code returned by the browser. */
  code: Schema.optional(Schema.Int),
  /** Optional raw error `data` payload returned by CDP. */
  data: Schema.optional(Schema.Unknown),
  /** Error message returned by CDP or the frame parser. */
  description: Schema.optional(Schema.String),
  /** Underlying parse or transport error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted error summary including `method` and `code` when present. */
  override get message(): string {
    const base = this.description ?? "CDP protocol error"
    const prefix = this.method === undefined ? "" : `${this.method}: `
    return this.code === undefined ? `${prefix}${base}` : `${prefix}${base} (code ${this.code})`
  }
}

/**
 * A CDP HTTP discovery endpoint answered with a non-success status code.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class HttpError extends Schema.Error<HttpError>("kurogo/cdp/CdpError/HttpError")({
  _tag: Schema.tag("HttpError"),
  /** HTTP status code returned by the CDP discovery endpoint. */
  status: Schema.Int,
  /** Discovery endpoint URL that returned the error status. */
  url: Schema.optional(Schema.String),
  /** Response body excerpt or diagnostic description. */
  description: Schema.optional(Schema.String),
  /** Underlying HTTP client error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted HTTP failure message including `status` and `url`. */
  override get message(): string {
    const base = this.url === undefined
      ? `CDP HTTP status ${this.status}`
      : `CDP HTTP status ${this.status} (${this.url})`
    return this.description === undefined ? base : `${base}: ${this.description}`
  }
}

/**
 * The CDP client, transport, or attached target session has closed or detached.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ClosedError extends Schema.Error<ClosedError>("kurogo/cdp/CdpError/ClosedError")({
  _tag: Schema.tag("ClosedError"),
  /** Detached CDP target session ID, when a session closed rather than the whole transport. */
  sessionId: Schema.optional(Schema.String),
  /** Additional detail about why the client or session closed. */
  description: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted close or detach message. */
  override get message(): string {
    if (this.description !== undefined) return this.description
    return this.sessionId === undefined ? "CDP connection closed" : `CDP session ${this.sessionId} detached`
  }
}

/**
 * A CDP command did not receive a response before its deadline elapsed.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class TimeoutError extends Schema.Error<TimeoutError>("kurogo/cdp/CdpError/TimeoutError")({
  _tag: Schema.tag("TimeoutError"),
  /** CDP command method name that exceeded its response deadline. */
  method: Schema.String,
  /** Attached CDP target session ID, when scoped to a session. */
  sessionId: Schema.optional(Schema.String)
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Formatted timeout message including `method` and `sessionId` when present. */
  override get message(): string {
    return this.sessionId === undefined
      ? `CDP command ${this.method} timed out`
      : `CDP command ${this.method} on session ${this.sessionId} timed out`
  }
}

/**
 * A command parameter, command result, event payload, or discovery response
 * failed schema validation.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ValidationError extends Schema.Error<ValidationError>("kurogo/cdp/CdpError/ValidationError")({
  _tag: Schema.tag("ValidationError"),
  /** Description of the schema validation or serialization failure. */
  description: Schema.String,
  /** Underlying `Schema` parse error, if available. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [ReasonTypeId] = ReasonTypeId

  /** Validation failure description. */
  override get message(): string {
    return this.description
  }
}

/**
 * Union of CDP client, transport, and discovery failure reasons.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type CdpErrorReason =
  | TransportError
  | ProtocolError
  | HttpError
  | ClosedError
  | TimeoutError
  | ValidationError

/**
 * Schema for the reasons carried by a {@link CdpError}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const CdpErrorReason: Schema.Union<[
  typeof TransportError,
  typeof ProtocolError,
  typeof HttpError,
  typeof ClosedError,
  typeof TimeoutError,
  typeof ValidationError
]> = Schema.Union([
  TransportError,
  ProtocolError,
  HttpError,
  ClosedError,
  TimeoutError,
  ValidationError
])

/**
 * Error wrapping a CDP failure reason.
 *
 * **Details**
 *
 * Use `Effect.catchReason` or `Effect.catchReasons` to recover from selected
 * reasons. The error's `message` and `cause` come from its reason.
 *
 * **Example** (Recovering from a protocol error)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { CdpError } from "kurogo/cdp"
 *
 * const operation = Effect.fail(new CdpError.CdpError({
 *   reason: new CdpError.TimeoutError({ method: "Page.navigate" })
 * }))
 * const recovered = operation.pipe(
 *   Effect.catchReason("CdpError", "TimeoutError", () => Effect.succeed("timed-out"))
 * )
 *
 * await Effect.runPromise(recovered) // => "timed-out"
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class CdpError extends Schema.Error<CdpError>("kurogo/cdp/CdpError/CdpError")({
  _tag: Schema.tag("CdpError"),
  /** Structured CDP failure reason carrying typed error details. */
  reason: CdpErrorReason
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
 * Returns whether a value is a {@link CdpError}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCdpError = (u: unknown): u is CdpError => Predicate.hasProperty(u, TypeId)

/**
 * Returns whether a value is one of the {@link CdpError} reasons.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isCdpErrorReason = (u: unknown): u is CdpErrorReason => Predicate.hasProperty(u, ReasonTypeId)
