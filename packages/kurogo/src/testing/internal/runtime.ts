import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import type * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Formatter from "effect/Formatter"
import * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import type * as BrowserError from "../../BrowserError.ts"
import * as Dialog from "../../Dialog.ts"
import type * as Frame from "../../Frame.ts"
import type * as Intercept from "../../Intercept.ts"
import * as InternalJs from "../../internal/js.ts"
import type * as Page from "../../Page.ts"
import type * as Play from "../Play.ts"

/** @internal */
export const MatcherResolverSymbol = Symbol.for("kurogo/testing/Network/matcherResolver")

/** @internal */
export const stableTestKey = (path: ReadonlyArray<string>): string => path.join("\0")

/** @internal */
export const MAX_ANNOTATIONS = 64

const MAX_ANNOTATION_KEY_LENGTH = 128

const MAX_ANNOTATION_VALUE_LENGTH = 512

/** @internal */
export const MAX_NOTES = 50

const MAX_NOTE_MESSAGE_LENGTH = 512

/** @internal */
export const MAX_PENDING_ATTACHMENTS = 20

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

const sanitizeControlChars = (value: string): string => {
  if (!hasControlChars(value)) return value
  let out = ""
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0x0a) {
      out += "\\n"
    } else if (code === 0x0d) {
      out += "\\r"
    } else if (code === 0x09) {
      out += "\\t"
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`
    } else {
      out += value[i]
    }
  }
  return out
}

const truncateDiagnosticText = (text: string, maxLength: number): string =>
  text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1))}…` : text

const normalizeAnnotationKey = (key: string): string | undefined => {
  const trimmed = sanitizeControlChars(key.trim())
  if (trimmed.length === 0) return undefined
  return truncateDiagnosticText(trimmed, MAX_ANNOTATION_KEY_LENGTH)
}

/** @internal */
export const sanitizeNoteMessage = (message: string): string =>
  truncateDiagnosticText(sanitizeControlChars(message), MAX_NOTE_MESSAGE_LENGTH)

/** @internal */
export const formatDiagnosticValue = (value: unknown, maxLength: number = MAX_ANNOTATION_VALUE_LENGTH): string => {
  if (Predicate.isString(value)) {
    if (value.length === 0) return "\"\""
    const raw = hasControlChars(value) || value.trim() !== value ? JSON.stringify(value) : value
    return truncateDiagnosticText(raw, maxLength)
  }
  const formatted = Formatter.formatDiagnostic(value, {
    maxDepth: 4,
    maxValues: 40,
    maxLength
  })
  return truncateDiagnosticText(sanitizeControlChars(formatted), maxLength)
}

/** @internal */
export const toSafeRecord = <V>(
  entries: Iterable<readonly [key: string, value: V]>
): Record<string, V> => {
  const out: Record<string, V> = {}
  for (const [k, v] of entries) {
    Object.defineProperty(out, k, {
      value: v,
      writable: true,
      enumerable: true,
      configurable: true
    })
  }
  return out
}

/** @internal */
export const writeFormattedAnnotations = (
  target: Map<string, string>,
  entries: ReadonlyArray<readonly [key: string, value: unknown]>,
  onOverflow?: () => void
): void => {
  for (const [rawKey, value] of entries) {
    const key = normalizeAnnotationKey(rawKey)
    if (key === undefined) continue
    if (!target.has(key) && target.size >= MAX_ANNOTATIONS) {
      onOverflow?.()
      continue
    }
    target.set(key, formatDiagnosticValue(value))
  }
}

/** @internal */
export const formatAttachmentPayload = (
  data: unknown,
  mediaType?: string | undefined
): { readonly payload: Uint8Array | string; readonly mediaType: string } => {
  if (data instanceof Uint8Array) {
    return { payload: data.slice(), mediaType: mediaType ?? "application/octet-stream" }
  }
  if (Predicate.isString(data)) {
    return { payload: data, mediaType: mediaType ?? "text/plain" }
  }
  try {
    return {
      payload: Formatter.formatJson(data, { space: 2 }),
      mediaType: mediaType ?? "application/json"
    }
  } catch {
    return {
      payload: Formatter.format(data, { space: 2 }),
      mediaType: mediaType ?? "text/plain"
    }
  }
}

const StepLabelRegistry = new WeakMap<object, string>()

/** @internal */
export const setStepLabel = <T extends object>(value: T, label: string): T => {
  StepLabelRegistry.set(value, label)
  return value
}

/** @internal */
export const getStepLabel = (value: unknown): string | undefined =>
  typeof value === "object" && value !== null ? StepLabelRegistry.get(value) : undefined

const RawAssertionRegistry = new WeakMap<object, Effect.Effect<void, any, any>>()

/** @internal */
export const setRawAssertion = <T extends object>(value: T, assertion: Effect.Effect<void, any, any>): T => {
  RawAssertionRegistry.set(value, assertion)
  return value
}

/** @internal */
export const getRawAssertion = (value: unknown): Effect.Effect<void, any, any> | undefined =>
  typeof value === "object" && value !== null ? RawAssertionRegistry.get(value) : undefined

const PendingOpSettleRegistry = new WeakMap<object, () => void>()

/** @internal */
export const setPendingOpSettler = <T extends object>(value: T, settle: () => void): T => {
  PendingOpSettleRegistry.set(value, settle)
  return value
}

/** @internal */
export const settlePendingOpFor = (value: unknown): void => {
  if (typeof value === "object" && value !== null) {
    const settle = PendingOpSettleRegistry.get(value)
    if (settle !== undefined) {
      PendingOpSettleRegistry.delete(value)
      settle()
    }
  }
}

/** @internal */
export const formatCallSite = (site: Error): string => {
  const line = site.stack?.split("\n")[1]?.trim()
  if (line === undefined || line.length === 0) return "<unknown>"
  return line.startsWith("at ") ? line.slice(3).trim() : line
}

const CALL_SITE_PAREN_RE = /^(.*?)\s*\((.+?):(\d+)(?::(\d+))?\)$/
const CALL_SITE_BARE_RE = /^(.+?):(\d+)(?::(\d+))?$/

/** @internal */
export const normalizeSlashPath = (filePath: string): string => filePath.replace(/\\/g, "/")

const normalizeRawFilePath = (rawPath: string): string => {
  let filePath = rawPath
  if (filePath.startsWith("file://")) {
    try {
      const url = new URL(filePath)
      let pathname = decodeURIComponent(url.pathname)
      if (/^\/[A-Za-z]:\//.test(pathname)) {
        pathname = pathname.slice(1)
      }
      filePath = pathname
    } catch {
      filePath = filePath.slice("file://".length)
      if (/^\/[A-Za-z]:\//.test(filePath)) {
        filePath = filePath.slice(1)
      }
    }
  }
  return normalizeSlashPath(filePath)
}

const stripCwdPrefix = (filePath: string, cwd: string | undefined): string => {
  let result = filePath
  if (cwd !== undefined && cwd.length > 0) {
    const normCwd = normalizeSlashPath(cwd)
    const prefix = normCwd.endsWith("/") ? normCwd : `${normCwd}/`
    if (result.startsWith(prefix)) {
      result = result.slice(prefix.length)
    }
  }
  if (result.startsWith("./")) {
    result = result.slice(2)
  }
  return result
}

/** @internal */
export const extractCallSiteFile = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const cleaned = raw.trim().replace(/^at\s+/, "")
  if (cleaned.length === 0 || cleaned === "<unknown>") return undefined
  const paren = CALL_SITE_PAREN_RE.exec(cleaned)
  const filePath = paren !== null ? paren[2]!.trim() : CALL_SITE_BARE_RE.exec(cleaned)?.[1]?.trim()
  if (filePath === undefined || filePath.length === 0) return undefined
  if (filePath.startsWith("node:") || filePath === "<anonymous>") return undefined
  return normalizeRawFilePath(filePath)
}

/** @internal */
export const relativizeCallSite = (raw: string, cwd: string | undefined): string => {
  const cleaned = raw.trim().replace(/^at\s+/, "")
  if (cleaned.length === 0 || cleaned === "<unknown>") return raw
  const paren = CALL_SITE_PAREN_RE.exec(cleaned)
  if (paren !== null) {
    const fn = paren[1]!.trim()
    const rawPath = paren[2]!.trim()
    const line = paren[3]!
    const col = paren[4]
    if (rawPath.startsWith("node:") || rawPath === "<anonymous>") return cleaned
    const displayPath = stripCwdPrefix(normalizeRawFilePath(rawPath), cwd)
    const loc = col !== undefined ? `${displayPath}:${line}:${col}` : `${displayPath}:${line}`
    return fn.length > 0 ? `${fn} (${loc})` : loc
  }
  const bare = CALL_SITE_BARE_RE.exec(cleaned)
  if (bare !== null) {
    const rawPath = bare[1]!.trim()
    const line = bare[2]!
    const col = bare[3]
    if (rawPath.startsWith("node:") || rawPath === "<anonymous>") return cleaned
    const displayPath = stripCwdPrefix(normalizeRawFilePath(rawPath), cwd)
    return col !== undefined ? `${displayPath}:${line}:${col}` : `${displayPath}:${line}`
  }
  if (cleaned.startsWith("node:") || cleaned === "<anonymous>") return cleaned
  return stripCwdPrefix(normalizeRawFilePath(cleaned), cwd)
}

/** @internal */
export type RunnerStepKind = "step" | "play"

/** @internal */
export interface ActivePlayStepHandle {
  readonly setLabel: (label: string) => void
  readonly finish: (
    status: "passed" | "failed" | "interrupted",
    label?: string | undefined,
    durationMs?: number | undefined
  ) => void
  readonly cancel: () => void
}

/** @internal */
export interface RunnerHooks {
  readonly withStep: <A, E, R>(
    meta: {
      readonly kind: RunnerStepKind
      readonly label: string
      readonly callSite?: string | undefined
    },
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
  readonly beginPlayStep: (label: string, callSite: string | undefined) => ActivePlayStepHandle
  readonly onPlayStep: (record: StepRecord, callSite: string | undefined) => void
  readonly trackPendingOp: (kind: "play-step", label: string, callSite: string) => number
  readonly settlePendingOp: (id: number) => void
  readonly recordCheck: (label: string) => void
  readonly annotate: (entries: ReadonlyArray<readonly [key: string, value: unknown]>) => void
  readonly withAnnotations: <A, E, R>(
    entries: ReadonlyArray<readonly [key: string, value: unknown]>,
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
  readonly commitActiveScope: () => void
  readonly note: (message: string, data: unknown, hasData: boolean) => void
  readonly attach: (name: string, data: unknown, mediaType: string | undefined) => void
  readonly onPlayFailure: (
    ctx: FailureHookContext,
    page: Page.Page
  ) => Effect.Effect<void>
}

const noopPlayStepHandle: ActivePlayStepHandle = {
  setLabel: () => {},
  finish: () => {},
  cancel: () => {}
}

/**
 * Lightweight {@link RunnerHooks} used during shared/test fixture builds so
 * `Spec.annotate` and `Spec.withAnnotations` work inside `Fixture.global`,
 * `Fixture.worker`, `Fixture.suite`, `Fixture.test`, `Spec.provideShared`, and
 * `Spec.beforeAll`, propagating collected annotations into every dependent test.
 *
 * @internal
 */
export const makeFixtureAnnotationHooks = (target: Map<string, string>): RunnerHooks => {
  const makeForMap = (current: Map<string, string>): RunnerHooks => ({
    withStep: (_meta, effect) => effect,
    beginPlayStep: () => noopPlayStepHandle,
    onPlayStep: () => {},
    trackPendingOp: () => 0,
    settlePendingOp: () => {},
    recordCheck: () => {},
    annotate: (entries) => {
      writeFormattedAnnotations(current, entries)
    },
    withAnnotations: (entries, effect) => {
      const rawRecord = toSafeRecord(entries)
      const scoped = new Map<string, string>()
      writeFormattedAnnotations(scoped, entries)
      const childHooks = makeForMap(scoped)
      return Effect.provideService(Effect.annotateLogs(effect, rawRecord), RunnerHooksRef, childHooks).pipe(
        Effect.tapCause((cause) => {
          if (!Cause.hasInterruptsOnly(cause)) {
            for (const [k, v] of scoped) {
              if (current.has(k) || current.size < MAX_ANNOTATIONS) {
                current.set(k, v)
              }
            }
          }
          return Effect.void
        })
      )
    },
    commitActiveScope: () => {},
    note: () => {},
    attach: () => {},
    onPlayFailure: () => Effect.void
  })
  return makeForMap(target)
}

/** @internal */
export const RunnerHooksRef: Context.Reference<RunnerHooks | undefined> = Context.Reference<
  RunnerHooks | undefined
>("kurogo/testing/internal/RunnerHooks", {
  defaultValue: () => undefined
})

/** @internal */
export const RunnerLiveClock: Context.Reference<Clock.Clock | undefined> = Context.Reference<
  Clock.Clock | undefined
>("kurogo/testing/internal/RunnerLiveClock", {
  defaultValue: () => undefined
})

/** @internal */
export const getRunnerLiveClock: Effect.Effect<Clock.Clock> = Effect.flatMap(
  RunnerLiveClock,
  (live) => live !== undefined ? Effect.succeed(live) : Clock.Clock
)

/** @internal */
export const recordCheckEffect = (label: string): Effect.Effect<void> =>
  Effect.flatMap(RunnerHooksRef, (hooks) => {
    if (hooks !== undefined) {
      hooks.recordCheck(label)
    }
    return Effect.void
  })

/** @internal */
export const callSite = (fn: Function): Error => {
  const site = new Error()
  ;(Error as { captureStackTrace?: (target: object, fn: Function) => void })
    .captureStackTrace?.(site, fn)
  return site
}

/** @internal */
export const pinStack = <E>(error: E, site: Error): E => {
  if (error instanceof Error && site.stack !== undefined) {
    const frames = site.stack.split("\n").slice(1).join("\n")
    if (frames.length > 0) {
      error.stack = `${error.name}: ${error.message}\n${frames}`
    }
  }
  return error
}

/** @internal */
export interface StepRecord {
  readonly index: number
  readonly label: string
  readonly durationMs: number
  readonly status: "passed" | "failed"
}

/** @internal */
export type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

/** @internal */
export interface HeldRequestEntry {
  readonly defName: string
  readonly defKey: object
  readonly page: Page.Page
  readonly request: Intercept.InterceptedRequest
  readonly decision: Deferred.Deferred<Intercept.Action>
  readonly released: Deferred.Deferred<void>
  readonly handlerFiber: Fiber.Fiber<any, any> | undefined
  inspected: boolean
  inspecting: boolean
  resolving: boolean
  kept: boolean
}

/** @internal */
export interface DialogMatcherLike {
  readonly type?: Dialog.Dialog["type"] | undefined
  readonly message?: string | RegExp | undefined
  readonly defaultValue?: string | RegExp | undefined
}

/** @internal */
export interface DialogActionResult {
  readonly action: Dialog.DialogAction
  readonly mismatch?: DialogMismatch | undefined
}

/** @internal */
export interface QueuedDialogExpectation {
  readonly label: string
  readonly matcher?: DialogMatcherLike | undefined
  readonly action: (dialog: Dialog.Dialog) => Effect.Effect<DialogActionResult>
  readonly check?: ((dialog: Dialog.Dialog) => Effect.Effect<DialogMismatch | undefined>) | undefined
}

/** @internal */
export interface DialogMismatch {
  readonly message: string
  readonly cause?: unknown
}

/** @internal */
export interface PendingWaitResult {
  readonly pending: ReadonlyArray<HeldRequestEntry>
  readonly timedOut: Option.Option<Duration.Duration>
}

/** @internal */
export interface RecordedRequestEntry {
  readonly defKey: object
  readonly defName: string
  readonly page: Page.Page
  readonly request: Intercept.InterceptedRequest
  inspected: boolean
  inspecting: boolean
}

/** @internal */
export type RecordedWaitResult =
  | { readonly _tag: "Found"; readonly entry: RecordedRequestEntry }
  | { readonly _tag: "NotRecorded" }
  | {
    readonly _tag: "TimedOut"
    readonly duration: Duration.Duration
    readonly recorded: ReadonlyArray<RecordedRequestEntry>
  }

/** @internal */
export type KeepPendingTarget =
  | { readonly _tag: "Def"; readonly defKey: object; readonly defName: string }
  | { readonly _tag: "Entry"; readonly entry: HeldRequestEntry }

/** @internal */
export interface NetworkController {
  readonly hold: (
    page: Page.Page,
    defKey: object,
    defName: string,
    matcher: Intercept.Matcher
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly record: (
    page: Page.Page,
    defKey: object,
    defName: string,
    matcher: Intercept.Matcher
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly mock: <R>(page: Page.Page, route: Intercept.Route<R>) => Effect.Effect<void, BrowserError.BrowserError, R>
  readonly keepPending: (
    targets: ReadonlyArray<KeepPendingTarget>,
    page: Page.Page
  ) => { readonly expected: string; readonly actual: string } | undefined
  readonly claimEntry: (entry: HeldRequestEntry) => "claimed" | "resolving" | "settled"
  readonly getUnkeptPending: (
    predicate?: ((entry: HeldRequestEntry) => boolean) | undefined
  ) => ReadonlyArray<HeldRequestEntry>
  readonly waitForNext: (
    defKey: object,
    defName: string,
    options?: {
      readonly page?: Page.Page | undefined
      readonly timeout?: Duration.Input | undefined
      readonly includeInspected?: boolean | undefined
      readonly claim?: "inspect" | "resolve" | undefined
      readonly restore?: Restore | undefined
    }
  ) => Effect.Effect<HeldRequestEntry, BrowserError.BrowserError>
  readonly waitForNextRecorded: (
    defKey: object,
    page: Page.Page,
    timeout?: Duration.Input | undefined,
    restore?: Restore | undefined
  ) => Effect.Effect<RecordedWaitResult>
  readonly getRecorded: (
    defKey?: object | undefined,
    page?: Page.Page | undefined
  ) => ReadonlyArray<RecordedRequestEntry>
  readonly waitForPending: (
    predicate: (pending: ReadonlyArray<HeldRequestEntry>) => boolean,
    timeout?: Duration.Input | undefined,
    restore?: Restore | undefined,
    page?: Page.Page | undefined
  ) => Effect.Effect<PendingWaitResult>
  readonly getPending: (page?: Page.Page | undefined) => ReadonlyArray<HeldRequestEntry>
  readonly notifyWaiters: () => Effect.Effect<void>
  readonly removeAndResolve: (
    entry: HeldRequestEntry,
    action: Intercept.Action
  ) => Effect.Effect<boolean>
  readonly releaseAll: Effect.Effect<void>
}

/** @internal */
export interface DialogController {
  readonly isActive: () => boolean
  readonly ensureInstalledOn: (
    page: Page.Page,
    scope: Scope.Scope
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setFallback: <R>(
    page: Page.Page,
    handler: Dialog.Handler<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, R>
  readonly enqueue: <RAction = never, RCheck = never>(
    page: Page.Page,
    expectation: {
      readonly label: string
      readonly matcher?: DialogMatcherLike | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<RAction>
      readonly check?: ((dialog: Dialog.Dialog) => void | Effect.Effect<void, unknown, RCheck>) | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError, RAction | RCheck>
  readonly getRemaining: (page?: Page.Page | undefined) => ReadonlyArray<QueuedDialogExpectation>
  readonly getMismatches: (page?: Page.Page | undefined) => ReadonlyArray<DialogMismatch>
  readonly clearMismatches: (page?: Page.Page | undefined) => void
}

/** @internal */
export interface FailedRequestRecord {
  readonly method: string
  readonly url: string
  readonly status?: number | undefined
  readonly statusText?: string | undefined
  readonly errorText?: string | undefined
  readonly resourceType: Intercept.ResourceType
}

const sanitizeFailedRequestPart = (value: string): string =>
  value
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .trim()

/** @internal */
export const formatFailedRequest = (entry: FailedRequestRecord): string => {
  const rawMethod = sanitizeFailedRequestPart(entry.method)
  const method = rawMethod.length > 0 ? `${rawMethod} ` : ""
  const url = sanitizeFailedRequestPart(entry.url)
  if (entry.status !== undefined) {
    const rawStatusText = entry.statusText !== undefined ? sanitizeFailedRequestPart(entry.statusText) : ""
    const statusText = rawStatusText.length > 0 ? ` ${rawStatusText}` : ""
    return `${method}${url} -> ${entry.status}${statusText}`
  }
  const errorText = entry.errorText !== undefined ? sanitizeFailedRequestPart(entry.errorText) : ""
  return `${method}${url} -> ${errorText.length > 0 ? errorText : "failed"}`
}

/** @internal */
export interface FailureHookContext {
  readonly stepIndex: number
  readonly stepLabel: string
  readonly pageUrl: Option.Option<string>
  readonly transcript: ReadonlyArray<StepRecord>
  readonly pendingRequests: ReadonlyArray<string>
  readonly failedRequests: ReadonlyArray<string>
  readonly pageErrors: ReadonlyArray<string>
  readonly consoleErrors: ReadonlyArray<string>
  readonly artifacts: Option.Option<Play.SavedArtifacts>
  readonly error: unknown
}

/** @internal */
export interface LastFailure {
  readonly playError: unknown
  readonly hookContext: FailureHookContext
  readonly activeTimeout: Duration.Duration | undefined
  readonly page: Page.Page
  readonly frame: Frame.Frame
  readonly site: Error
}

/** @internal */
export interface TimeoutCell {
  value: Duration.Duration | undefined
}

/** @internal */
export interface PlayRuntime {
  readonly scope: Scope.Scope
  readonly network: NetworkController
  readonly dialogs: DialogController
  readonly getFailOnPageError: (page?: Page.Page | undefined) => boolean
  readonly setFailOnPageError: (enabled: boolean, page?: Page.Page | undefined) => Effect.Effect<void>
  readonly getFailOnConsoleError: (page?: Page.Page | undefined) => boolean
  readonly setFailOnConsoleError: (enabled: boolean, page?: Page.Page | undefined) => Effect.Effect<void>
  readonly getFatalPageError: (page?: Page.Page | undefined) => Page.PageErrorEvent | undefined
  readonly consumeFatalPageError: (page?: Page.Page | undefined) => Page.PageErrorEvent | undefined
  readonly getFatalConsoleError: (page?: Page.Page | undefined) => Page.ConsoleMessage | undefined
  readonly consumeFatalConsoleError: (page?: Page.Page | undefined) => Page.ConsoleMessage | undefined
  readonly getPageErrors: () => ReadonlyArray<Page.PageErrorEvent>
  readonly getConsoleErrors: () => ReadonlyArray<Page.ConsoleMessage>
  readonly getFailedRequests: () => ReadonlyArray<FailedRequestRecord>
  readonly enterPage: (
    page: Page.Page,
    scope?: Scope.Scope | undefined
  ) => Effect.Effect<PlayRuntime, BrowserError.BrowserError>
  readonly isPageClosed: (page: Page.Page) => boolean
  readonly awaitFatalErrorFor: (page?: Page.Page | undefined) => Effect.Effect<BrowserError.BrowserError>
  readonly raceFatalError: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    page?: Page.Page | undefined
  ) => Effect.Effect<A, E | BrowserError.BrowserError, R>
  readonly addFailureHook: (
    hook: (
      ctx: FailureHookContext,
      currentPage: Page.Page,
      activeTimeout: Duration.Duration | undefined
    ) => Effect.Effect<void, unknown>,
    scope?: Scope.Scope | undefined
  ) => Effect.Effect<void>
  readonly runFailureHooks: (
    ctx: FailureHookContext,
    currentPage: Page.Page,
    activeTimeout: Duration.Duration | undefined,
    matchError?: unknown
  ) => Effect.Effect<void>
  readonly recordStep: (record: StepRecord) => void
  readonly getTranscript: () => ReadonlyArray<StepRecord>
  readonly nextStepIndex: () => number
  readonly setLastFailure: (failure: LastFailure | undefined) => void
  readonly getLastFailure: () => LastFailure | undefined
}

/** @internal */
export const formatHeldRequest = (entry: {
  readonly defName: string
  readonly request: Intercept.InterceptedRequest
}): string => `${entry.defName} (${entry.request.method} ${entry.request.url})`

/** @internal */
export const formatMatcher = (matcher: string | RegExp): string =>
  typeof matcher === "string" ? JSON.stringify(matcher) : String(matcher)

/** @internal */
export const matchesText = (actual: string, expected: string | RegExp, mode: "exact" | "contains"): boolean => {
  if (expected instanceof RegExp) {
    return InternalJs.testRegExp(expected, actual)
  }
  return mode === "exact" ? actual.trim() === expected.trim() : actual.includes(expected)
}

/** @internal */
export const formatUnknown = (value: unknown): string => {
  if (value instanceof Error) return value.message
  if (typeof value === "string") return value
  if (value === undefined) return "undefined"
  if (
    typeof value === "object" &&
    value !== null &&
    "message" in value &&
    typeof (value as { readonly message?: unknown }).message === "string"
  ) {
    return (value as { readonly message: string }).message
  }
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return Inspectable.toStringUnknown(value, undefined)
  }
}

/** @internal */
export const formatDialogMatcher = (matcher?: DialogMatcherLike | undefined): string => {
  if (matcher === undefined) return "any dialog"
  const parts: Array<string> = []
  if (matcher.type !== undefined) parts.push(`type=${matcher.type}`)
  if (matcher.message !== undefined) parts.push(`message=${formatMatcher(matcher.message)}`)
  if (matcher.defaultValue !== undefined) parts.push(`defaultValue=${formatMatcher(matcher.defaultValue)}`)
  return parts.length === 0 ? "any dialog" : parts.join(", ")
}

/** @internal */
export const validateDialog = (
  dialog: Dialog.Dialog,
  matcher?: DialogMatcherLike | undefined
): DialogMismatch | undefined => {
  if (matcher === undefined) return undefined
  if (matcher.type !== undefined && dialog.type !== matcher.type) {
    return { message: `expected dialog type "${matcher.type}", received "${dialog.type}"` }
  }
  if (matcher.message !== undefined && !matchesText(dialog.message, matcher.message, "exact")) {
    return {
      message: `expected dialog message ${formatMatcher(matcher.message)}, received ${JSON.stringify(dialog.message)}`
    }
  }
  if (
    matcher.defaultValue !== undefined &&
    !matchesText(dialog.defaultValue, matcher.defaultValue, "exact")
  ) {
    return {
      message: `expected dialog defaultValue ${formatMatcher(matcher.defaultValue)}, received ${
        JSON.stringify(dialog.defaultValue)
      }`
    }
  }
  return undefined
}

/** @internal */
export const formatDialogMismatches = (
  mismatches: ReadonlyArray<DialogMismatch>
): { readonly actual: string; readonly cause?: unknown } => {
  const actual = mismatches.length === 1
    ? mismatches[0].message
    : mismatches.map((m, i) => `${i + 1}. ${m.message}`).join("; ")
  const cause = mismatches.find((m) => m.cause !== undefined)?.cause
  return cause !== undefined ? { actual, cause } : { actual }
}

const toDialogMismatch = (cause: Cause.Cause<unknown>): DialogMismatch => {
  const error = Cause.squash(cause)
  return { message: formatUnknown(error), cause: error }
}

/** @internal */
export const rejectThenable = (value: unknown, message: string): Effect.Effect<never> | undefined => {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") {
    return undefined
  }
  let then: unknown
  try {
    then = (value as { readonly then?: unknown }).then
  } catch {
    return undefined
  }
  if (typeof then !== "function") return undefined
  try {
    Reflect.apply(then, value, [() => {}, () => {}])
  } catch {
    // Ignore errors from custom `.then` implementations while suppressing unhandled rejections.
  }
  return Effect.die(new TypeError(message))
}

const PROMISE_DIALOG_CHECK_ERROR = "Dialog check callback must not return a Promise; return void or an Effect instead"

/** @internal */
export const runDialogCheck = <R>(
  dialog: Dialog.Dialog,
  check: (dialog: Dialog.Dialog) => unknown
): Effect.Effect<DialogMismatch | undefined, never, R> =>
  Effect.flatMap(
    Effect.exit(
      Effect.suspend(() => {
        const result = check(dialog)
        const directRejected = rejectThenable(result, PROMISE_DIALOG_CHECK_ERROR)
        if (directRejected !== undefined) return directRejected
        if (Effect.isEffect(result)) {
          return Effect.flatMap(result as Effect.Effect<unknown, unknown, R>, (value) => {
            const yieldedRejected = rejectThenable(value, PROMISE_DIALOG_CHECK_ERROR)
            return yieldedRejected !== undefined ? yieldedRejected : Effect.void
          })
        }
        return Effect.void
      })
    ),
    (exit) => {
      if (Exit.isSuccess(exit)) return Effect.succeed(undefined)
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return Effect.failCause(exit.cause as Cause.Cause<never>)
      }
      return Effect.succeed(toDialogMismatch(exit.cause))
    }
  )

/** @internal */
export const runDialogAction = <R>(
  dialog: Dialog.Dialog,
  action: Dialog.DialogAction | Dialog.Handler<R>
): Effect.Effect<DialogActionResult, never, R> => {
  if (Dialog.isDialogAction(action)) {
    return Effect.succeed({ action })
  }
  return Effect.flatMap(
    Effect.exit(
      Effect.suspend(() => {
        const result = action(dialog)
        return Dialog.isDialogAction(result) ? Effect.succeed(result) : result
      })
    ),
    (exit) => {
      if (Exit.isSuccess(exit)) return Effect.succeed({ action: exit.value })
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return Effect.failCause(exit.cause as Cause.Cause<never>)
      }
      return Effect.succeed({ action: Dialog.dismiss, mismatch: toDialogMismatch(exit.cause) })
    }
  )
}

/** @internal */
export const parseDialogExpectation = (
  actionOrOptions:
    | {
      readonly match?: DialogMatcherLike | undefined
      readonly action: Dialog.DialogAction | Dialog.Handler<any>
      readonly check?: ((dialog: Dialog.Dialog) => any) | undefined
    }
    | Dialog.DialogAction
    | Dialog.Handler<any>
): {
  readonly matcher: DialogMatcherLike | undefined
  readonly action: Dialog.DialogAction | Dialog.Handler<any>
  readonly check: ((dialog: Dialog.Dialog) => any) | undefined
} =>
  Dialog.isDialogAction(actionOrOptions) || typeof actionOrOptions === "function"
    ? { matcher: undefined, action: actionOrOptions, check: undefined }
    : { matcher: actionOrOptions.match, action: actionOrOptions.action, check: actionOrOptions.check }
