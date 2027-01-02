import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Random from "effect/Random"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as TxRef from "effect/TxRef"
import * as Browser from "../../Browser.ts"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import type * as BrowserPool from "../../BrowserPool.ts"
import * as Dialog from "../../Dialog.ts"
import type * as Frame from "../../Frame.ts"
import * as Intercept from "../../Intercept.ts"
import * as InternalClock from "../../internal/clock.ts"
import * as InternalDrivers from "../../internal/drivers.ts"
import * as InternalErrors from "../../internal/errors.ts"
import * as InternalStepRecorder from "../../internal/stepRecorder.ts"
import * as Locator from "../../Locator.ts"
import type * as Page from "../../Page.ts"
import * as Expect from "../Expect.ts"
import type * as Play from "../Play.ts"
import { makeDialogController, makePlayDialogs } from "./dialogs.ts"
import { makePlayExpect } from "./expect.ts"
import { formatEntries, makeNetworkController, makePlayNetwork, type RunStep } from "./network.ts"
import * as Runtime from "./runtime.ts"

const MAX_RECORDED_LABELS = 16
const MAX_FAILED_REQUESTS = 50
const DEFAULT_ARTIFACT_CAPTURE_TIMEOUT = Duration.seconds(5)
const textEncoder = new TextEncoder()
let artifactSequence = 0

/** @internal */
export const DefaultArtifacts: Context.Reference<Play.ArtifactOptions | undefined> = Context.Reference<
  Play.ArtifactOptions | undefined
>("kurogo/testing/Play/DefaultArtifacts", {
  defaultValue: () => undefined
})

/** @internal */
export const ArtifactFileSystem: Context.Reference<FileSystem.FileSystem | undefined> = Context.Reference<
  FileSystem.FileSystem | undefined
>("kurogo/testing/Play/ArtifactFileSystem", {
  defaultValue: () => undefined
})

interface ArtifactOverrideCell {
  value: Play.ArtifactOptions | undefined
}

/** @internal */
export const mergeArtifactOptions = (
  base: Play.ArtifactOptions | undefined,
  override: Play.ArtifactOptions | undefined
): Play.ArtifactOptions | undefined => {
  if (override === undefined) return base
  if (base === undefined) return override
  return {
    ...(override.directory !== undefined
      ? { directory: override.directory }
      : base.directory !== undefined
      ? { directory: base.directory }
      : {}),
    ...(override.name !== undefined
      ? { name: override.name }
      : base.name !== undefined
      ? { name: base.name }
      : {}),
    ...(override.screenshot !== undefined
      ? { screenshot: override.screenshot }
      : base.screenshot !== undefined
      ? { screenshot: base.screenshot }
      : {}),
    ...(override.aria !== undefined
      ? { aria: override.aria }
      : base.aria !== undefined
      ? { aria: base.aria }
      : {}),
    ...(override.html !== undefined
      ? { html: override.html }
      : base.html !== undefined
      ? { html: base.html }
      : {}),
    ...(override.transcript !== undefined
      ? { transcript: override.transcript }
      : base.transcript !== undefined
      ? { transcript: base.transcript }
      : {}),
    ...(override.timeout !== undefined
      ? { timeout: override.timeout }
      : base.timeout !== undefined
      ? { timeout: base.timeout }
      : {})
  }
}

/** @internal */
export interface PlayErrorFactory {
  readonly playTypeId: typeof Play.PlayTypeId
  readonly make: (fields: {
    readonly stepIndex: number
    readonly stepLabel: string
    readonly pageUrl?: Option.Option<string>
    readonly transcript: ReadonlyArray<Runtime.StepRecord>
    readonly pendingRequests: ReadonlyArray<string>
    readonly failedRequests?: ReadonlyArray<string>
    readonly pageErrors: ReadonlyArray<string>
    readonly consoleErrors: ReadonlyArray<string>
    readonly artifacts?: Option.Option<Play.SavedArtifacts>
    readonly cause: unknown
  }) => Play.PlayError
  readonly is: (u: unknown) => u is Play.PlayError
}

const isFavicon404 = (method: string, url: string, status: number): boolean => {
  if (status !== 404 || method.toUpperCase() !== "GET") return false
  try {
    return new URL(url).pathname === "/favicon.ico"
  } catch {
    return url.endsWith("/favicon.ico")
  }
}

const toPageError = (event: Page.PageErrorEvent): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text: event.message,
      ...(event.stack !== undefined ? { stackTrace: event.stack } : {})
    })
  )

const toConsoleError = (msg: Page.ConsoleMessage): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text: msg.text
    })
  )

const readPageUrl = (page: Page.Page): Effect.Effect<Option.Option<string>> =>
  page.url.pipe(
    Effect.timeoutOption("1 second"),
    Effect.map(Option.filter((url) => url.length > 0)),
    Effect.orElseSucceed(Option.none),
    Effect.catchDefect(() => Effect.succeed(Option.none()))
  )

const snapshotDiagnostics = (rt: Runtime.PlayRuntime) => ({
  pendingRequests: rt.network.getPending().map(Runtime.formatHeldRequest),
  failedRequests: rt.getFailedRequests().map(Runtime.formatFailedRequest),
  pageErrors: rt.getPageErrors().map((e) => e.message),
  consoleErrors: rt.getConsoleErrors().map((e) => e.text)
})

const buildPlayError = (
  errorFactory: PlayErrorFactory,
  rt: Runtime.PlayRuntime,
  stepIndex: number,
  stepLabel: string,
  cause: unknown,
  pageUrl: Option.Option<string> = Option.none()
): Play.PlayError =>
  errorFactory.make({
    stepIndex,
    stepLabel,
    pageUrl,
    transcript: rt.getTranscript(),
    ...snapshotDiagnostics(rt),
    cause
  })

const toFailureHookContext = (playError: Play.PlayError): Runtime.FailureHookContext => ({
  stepIndex: playError.stepIndex,
  stepLabel: playError.stepLabel,
  pageUrl: playError.pageUrl,
  transcript: playError.transcript,
  pendingRequests: playError.pendingRequests,
  failedRequests: playError.failedRequests,
  pageErrors: playError.pageErrors,
  consoleErrors: playError.consoleErrors,
  artifacts: playError.artifacts,
  error: playError.cause
})

const shouldCapturePolicy = (policy: Play.ArtifactPolicy | undefined, isFailure: boolean): boolean =>
  policy === "on" || (policy === "only-on-failure" && isFailure)

const sanitizeArtifactSegment = (value: string, maxLength: number, fallback: string): string => {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, maxLength)
    .replace(/[-.]+$/, "")
  return cleaned.length > 0 ? cleaned : fallback
}

const joinArtifactPath = (directory: string, filename: string): string => {
  if (directory.endsWith("/") || directory.endsWith("\\")) {
    return `${directory}${filename}`
  }
  return `${directory}/${filename}`
}

const formatTranscriptArtifact = (
  rt: Runtime.PlayRuntime,
  isFailure: boolean,
  failureContext: Runtime.FailureHookContext | undefined,
  passedPageUrl: Option.Option<string>
): string => {
  if (isFailure && failureContext !== undefined) {
    const lines: Array<string> = [
      `Play failed at step ${failureContext.stepIndex}: ${failureContext.stepLabel}`
    ]
    if (Option.isSome(failureContext.pageUrl) && failureContext.pageUrl.value.length > 0) {
      lines.push(`Page URL: ${failureContext.pageUrl.value}`)
    }
    for (const entry of failureContext.transcript) {
      const icon = entry.status === "passed" ? "✓" : "✗"
      lines.push(`  ${icon} ${entry.index}. ${entry.label} (${Math.round(entry.durationMs)}ms)`)
    }
    const causeMessage = Runtime.formatUnknown(failureContext.error)
    if (causeMessage.length > 0) {
      lines.push("", causeMessage)
    }
    if (failureContext.pendingRequests.length > 0) {
      lines.push("", "Pending held requests:")
      for (const req of failureContext.pendingRequests) {
        lines.push(`  - ${req}`)
      }
    }
    if (failureContext.failedRequests.length > 0) {
      lines.push("", "Failed HTTP/network requests:")
      for (const req of failureContext.failedRequests) {
        lines.push(`  - ${req}`)
      }
    }
    if (failureContext.pageErrors.length > 0) {
      lines.push("", "Uncaught page errors:")
      for (const err of failureContext.pageErrors) {
        lines.push(`  - ${err}`)
      }
    }
    if (failureContext.consoleErrors.length > 0) {
      lines.push("", "Console errors:")
      for (const err of failureContext.consoleErrors) {
        lines.push(`  - ${err}`)
      }
    }
    return lines.join("\n")
  }

  const lines: Array<string> = ["Play passed"]
  if (Option.isSome(passedPageUrl) && passedPageUrl.value.length > 0) {
    lines.push(`Page URL: ${passedPageUrl.value}`)
  }
  for (const entry of rt.getTranscript()) {
    const icon = entry.status === "passed" ? "✓" : "✗"
    lines.push(`  ${icon} ${entry.index}. ${entry.label} (${Math.round(entry.durationMs)}ms)`)
  }
  const failedRequests = rt.getFailedRequests().map(Runtime.formatFailedRequest)
  if (failedRequests.length > 0) {
    lines.push("", "Failed HTTP/network requests:")
    for (const req of failedRequests) {
      lines.push(`  - ${req}`)
    }
  }
  const pageErrors = rt.getPageErrors().map((e) => e.message)
  if (pageErrors.length > 0) {
    lines.push("", "Uncaught page errors:")
    for (const err of pageErrors) {
      lines.push(`  - ${err}`)
    }
  }
  const consoleErrors = rt.getConsoleErrors().map((e) => e.text)
  if (consoleErrors.length > 0) {
    lines.push("", "Console errors:")
    for (const err of consoleErrors) {
      lines.push(`  - ${err}`)
    }
  }
  return lines.join("\n")
}

const attachArtifactsToPlayError = (
  playError: Play.PlayError,
  artifacts: Option.Option<Play.SavedArtifacts>,
  site: Error
): void => {
  if (Option.isNone(artifacts)) return
  Object.defineProperty(playError, "artifacts", {
    value: artifacts,
    writable: true,
    enumerable: true,
    configurable: true
  })
  Runtime.pinStack(playError, site)
}

const writeArtifactFile = Effect.fnUntraced(function*(
  fs: FileSystem.FileSystem,
  filePath: string,
  bytes: Uint8Array,
  kind: string
): Effect.fn.Return<string | undefined> {
  const writeExit = yield* Effect.exit(fs.writeFile(filePath, bytes))
  if (Exit.isFailure(writeExit)) {
    if (Cause.hasInterruptsOnly(writeExit.cause)) {
      return yield* Effect.failCause(writeExit.cause as Cause.Cause<never>)
    }
    yield* Effect.logWarning(`Play failed to write ${kind} artifact "${filePath}"`, writeExit.cause)
    return undefined
  }
  return filePath
})

const captureArtifacts = Effect.fnUntraced(function*(
  rt: Runtime.PlayRuntime,
  targetPage: Page.Page,
  targetFrame: Frame.Frame,
  isFailure: boolean,
  artifactsOverride: Play.ArtifactOptions | undefined,
  failureContext?: Runtime.FailureHookContext | undefined
): Effect.fn.Return<Option.Option<Play.SavedArtifacts>> {
  const config = mergeArtifactOptions(yield* DefaultArtifacts, artifactsOverride)
  if (config === undefined) return Option.none()

  const wantScreenshot = shouldCapturePolicy(config.screenshot, isFailure)
  const wantAria = shouldCapturePolicy(config.aria, isFailure)
  const wantHtml = shouldCapturePolicy(config.html, isFailure)
  const wantTranscript = shouldCapturePolicy(config.transcript, isFailure)
  if (!wantScreenshot && !wantAria && !wantHtml && !wantTranscript) return Option.none()

  const directory = config.directory?.trim()
  if (directory === undefined || directory.length === 0) {
    yield* Effect.logWarning("Play artifact capture skipped: artifacts.directory is not configured")
    return Option.none()
  }

  const fs = (yield* ArtifactFileSystem) ??
    Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem))
  if (fs === undefined) {
    yield* Effect.logWarning("Play artifact capture skipped: FileSystem.FileSystem service is not provided")
    return Option.none()
  }

  const mkExit = yield* Effect.exit(fs.makeDirectory(directory, { recursive: true }))
  if (Exit.isFailure(mkExit)) {
    if (Cause.hasInterruptsOnly(mkExit.cause)) {
      return yield* Effect.failCause(mkExit.cause as Cause.Cause<never>)
    }
    yield* Effect.logWarning(`Play failed to create artifact directory "${directory}"`, mkExit.cause)
    return Option.none()
  }

  let captureTimeout = DEFAULT_ARTIFACT_CAPTURE_TIMEOUT
  if (config.timeout !== undefined) {
    const parsedTimeout = Duration.fromInput(config.timeout)
    if (Option.isSome(parsedTimeout)) {
      captureTimeout = parsedTimeout.value
    } else {
      yield* Effect.logWarning("Play artifact capture timeout is invalid; using default 5 seconds")
    }
  }

  const prefix = sanitizeArtifactSegment(config.name ?? "play", 48, "play")
  const stepPart = isFailure && failureContext !== undefined
    ? `step-${failureContext.stepIndex}-${sanitizeArtifactSegment(failureContext.stepLabel, 48, "step")}`
    : "passed"
  const now = yield* Clock.currentTimeMillis
  const rand = yield* Random.nextIntBetween(0, 0x1000000)
  const uniqueId = `${now.toString(36)}-${++artifactSequence}-${rand.toString(16).padStart(6, "0")}`
  const stem = `${prefix}-${stepPart}-${uniqueId}`

  const [shotExit, ariaExit, htmlExit] = yield* Effect.all(
    [
      wantScreenshot
        ? Effect.exit(targetPage.screenshot({ format: "png" }).pipe(Effect.timeoutOption(captureTimeout)))
        : Effect.succeed(undefined),
      wantAria
        ? Effect.exit(targetFrame.ariaSnapshot().pipe(Effect.timeoutOption(captureTimeout)))
        : Effect.succeed(undefined),
      wantHtml
        ? Effect.exit(targetFrame.content.pipe(Effect.timeoutOption(captureTimeout)))
        : Effect.succeed(undefined)
    ],
    { concurrency: "unbounded" }
  )

  for (
    const exit of [shotExit, ariaExit, htmlExit] as ReadonlyArray<Exit.Exit<unknown, unknown> | undefined>
  ) {
    if (exit !== undefined && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
    }
  }

  let screenshotPath: string | undefined = undefined
  if (shotExit !== undefined) {
    if (Exit.isFailure(shotExit)) {
      yield* Effect.logWarning("Play screenshot artifact capture failed", shotExit.cause)
    } else if (Option.isNone(shotExit.value)) {
      yield* Effect.logWarning("Play screenshot artifact capture timed out")
    } else {
      screenshotPath = yield* writeArtifactFile(
        fs,
        joinArtifactPath(directory, `${stem}.png`),
        shotExit.value.value,
        "screenshot"
      )
    }
  }

  let ariaPath: string | undefined = undefined
  if (ariaExit !== undefined) {
    if (Exit.isFailure(ariaExit)) {
      yield* Effect.logWarning("Play ARIA snapshot artifact capture failed", ariaExit.cause)
    } else if (Option.isNone(ariaExit.value)) {
      yield* Effect.logWarning("Play ARIA snapshot artifact capture timed out")
    } else {
      const trimmed = ariaExit.value.value.trimEnd()
      if (trimmed.length > 0) {
        ariaPath = yield* writeArtifactFile(
          fs,
          joinArtifactPath(directory, `${stem}.aria.txt`),
          textEncoder.encode(trimmed),
          "ARIA snapshot"
        )
      }
    }
  }

  let htmlPath: string | undefined = undefined
  if (htmlExit !== undefined) {
    if (Exit.isFailure(htmlExit)) {
      yield* Effect.logWarning("Play HTML artifact capture failed", htmlExit.cause)
    } else if (Option.isNone(htmlExit.value)) {
      yield* Effect.logWarning("Play HTML artifact capture timed out")
    } else {
      htmlPath = yield* writeArtifactFile(
        fs,
        joinArtifactPath(directory, `${stem}.html`),
        textEncoder.encode(htmlExit.value.value),
        "HTML"
      )
    }
  }

  let transcriptPath: string | undefined = undefined
  if (wantTranscript) {
    const passedPageUrl = isFailure ? Option.none<string>() : yield* readPageUrl(targetPage)
    const transcriptText = formatTranscriptArtifact(rt, isFailure, failureContext, passedPageUrl)
    transcriptPath = yield* writeArtifactFile(
      fs,
      joinArtifactPath(directory, `${stem}.txt`),
      textEncoder.encode(transcriptText),
      "transcript"
    )
  }

  if (
    screenshotPath === undefined &&
    ariaPath === undefined &&
    htmlPath === undefined &&
    transcriptPath === undefined
  ) {
    return Option.none()
  }

  return Option.some({
    ...(screenshotPath !== undefined ? { screenshot: screenshotPath } : {}),
    ...(ariaPath !== undefined ? { aria: ariaPath } : {}),
    ...(htmlPath !== undefined ? { html: htmlPath } : {}),
    ...(transcriptPath !== undefined ? { transcript: transcriptPath } : {})
  })
})

const makeFatalErrorChannel = <E>(
  initialPage: Page.Page,
  toError: (event: E) => BrowserError.BrowserError
) => {
  let rootEnabled = false
  const overrides = new WeakMap<Page.Page, boolean>()
  const pending = new Map<Page.Page, E>()
  const revision = TxRef.makeUnsafe(0)
  const bump = TxRef.update(revision, (n) => n + 1)

  const isEnabled = (page?: Page.Page | undefined): boolean =>
    page !== undefined && overrides.has(page)
      ? overrides.get(page)!
      : rootEnabled

  const find = (page?: Page.Page | undefined): readonly [Page.Page, E] | undefined => {
    if (page !== undefined) {
      if (isEnabled(page)) {
        const own = pending.get(page)
        if (own !== undefined) return [page, own]
      }
      if (overrides.get(page) === false) return undefined
    }
    if (page === undefined || isEnabled(page)) {
      for (const [src, ev] of pending) {
        if (isEnabled(src)) return [src, ev]
      }
    }
    return undefined
  }

  const record = (sourcePage: Page.Page, event: E): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!isEnabled(sourcePage) || pending.has(sourcePage)) return Effect.void
      pending.set(sourcePage, event)
      return bump
    })

  const setEnabled = (enabled: boolean, page?: Page.Page | undefined): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (page === undefined || page === initialPage) {
        rootEnabled = enabled
        if (!enabled) {
          for (const src of Array.from(pending.keys())) {
            if (!isEnabled(src)) pending.delete(src)
          }
        }
      } else {
        overrides.set(page, enabled)
        if (!enabled) {
          pending.delete(page)
        }
      }
      return bump
    })

  const peek = (page?: Page.Page | undefined): E | undefined => find(page)?.[1]

  const consume = (page?: Page.Page | undefined): E | undefined => {
    const found = find(page)
    if (found === undefined) return undefined
    pending.delete(found[0])
    return found[1]
  }

  // Non-destructive waiter: notifies without clearing the slot so callers only consume when committing to fail.
  const awaitSignal = (page?: Page.Page | undefined): Effect.Effect<BrowserError.BrowserError> =>
    Effect.tx(
      Effect.flatMap(TxRef.get(revision), () => {
        if (!isEnabled(page)) return Effect.never
        const existing = peek(page)
        return existing !== undefined ? Effect.succeed(toError(existing)) : Effect.txRetry
      })
    )

  return { isEnabled, record, setEnabled, peek, consume, awaitSignal }
}

const consumePendingFatal = (
  rt: Runtime.PlayRuntime,
  page: Page.Page
): BrowserError.BrowserError | undefined => {
  const pe = rt.consumeFatalPageError(page)
  if (pe !== undefined) return toPageError(pe)
  const ce = rt.consumeFatalConsoleError(page)
  if (ce !== undefined) return toConsoleError(ce)
  return undefined
}

const raceFatalErrorBeforeEnter = <A, E, R>(
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  run: (enter: Effect.Effect<void, BrowserError.BrowserError>) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
  Effect.suspend(() => {
    let entered = false
    const enter: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() => {
      const pending = consumePendingFatal(rt, page)
      if (pending !== undefined) return Effect.fail(pending)
      entered = true
      return Effect.void
    })
    const eff = run(enter)
    if (!rt.getFailOnPageError(page) && !rt.getFailOnConsoleError(page)) {
      return eff
    }
    const existing = consumePendingFatal(rt, page)
    if (existing !== undefined) return Effect.fail(existing)
    return Effect.flatMap(
      Effect.raceFirst(
        Effect.map(eff, (value) => ({ _tag: "Effect" as const, value })),
        Effect.flatMap(rt.awaitFatalErrorFor(page), (peeked) =>
          entered ? Effect.never : Effect.succeed({ _tag: "Fatal" as const, peeked }))
      ),
      (winner) =>
        winner._tag === "Effect"
          ? Effect.succeed(winner.value)
          : Effect.fail(consumePendingFatal(rt, page) ?? winner.peeked)
    )
  })

const makePlayRuntime = Effect.fnUntraced(function*(
  resourceScope: Scope.Scope,
  initialPage: Page.Page
): Effect.fn.Return<Runtime.PlayRuntime, BrowserError.BrowserError> {
  const runnerHooks = yield* Runtime.RunnerHooksRef
  const pageScopes = new WeakMap<Page.Page, Scope.Scope>()
  pageScopes.set(initialPage, resourceScope)
  const getPageScope = (page: Page.Page): Scope.Scope => pageScopes.get(page) ?? resourceScope

  const network = makeNetworkController(getPageScope, InternalDrivers.getPageDriverOption(initialPage)?.defaultTimeout)
  const dialogs = makeDialogController(initialPage, getPageScope)
  const trackedPages = new WeakSet<Page.Page>()
  const closedPages = new WeakSet<Page.Page>()
  const pageErrors: Array<Page.PageErrorEvent> = []
  const consoleErrors: Array<Page.ConsoleMessage> = []
  const failedRequests: Array<Runtime.FailedRequestRecord> = []
  const transcript: Array<Runtime.StepRecord> = []
  interface FailureHookEntry {
    readonly hook: (
      ctx: Runtime.FailureHookContext,
      currentPage: Page.Page,
      activeTimeout: Duration.Duration | undefined
    ) => Effect.Effect<void, unknown>
    onlyForError?: unknown
    hasOnlyForError?: boolean
  }

  const failureHooks: Array<FailureHookEntry> = []
  const pageErrorChannel = makeFatalErrorChannel(initialPage, toPageError)
  const consoleErrorChannel = makeFatalErrorChannel(initialPage, toConsoleError)
  let stepCounter = 0
  let lastFailure: Runtime.LastFailure | undefined = undefined

  const pushFailedRequest = (entry: Runtime.FailedRequestRecord): void => {
    failedRequests.push(entry)
    if (failedRequests.length > MAX_FAILED_REQUESTS) {
      failedRequests.shift()
    }
  }

  const recordPageError = (sourcePage: Page.Page, event: Page.PageErrorEvent): Effect.Effect<void> =>
    Effect.suspend(() => {
      pageErrors.push(event)
      return pageErrorChannel.record(sourcePage, event)
    })

  const recordConsoleError = (sourcePage: Page.Page, msg: Page.ConsoleMessage): Effect.Effect<void> =>
    Effect.suspend(() => {
      consoleErrors.push(msg)
      return consoleErrorChannel.record(sourcePage, msg)
    })

  const trackPage = (
    page: Page.Page,
    scope: Scope.Scope = resourceScope
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        if (trackedPages.has(page)) return
        closedPages.delete(page)
        trackedPages.add(page)
        pageScopes.set(page, scope)
        const pageSubScope = yield* Scope.fork(scope)
        const attachExit = yield* Effect.exit(
          restore(
            Effect.gen(function*() {
              yield* Scope.addFinalizer(
                pageSubScope,
                Effect.sync(() => {
                  trackedPages.delete(page)
                  pageScopes.delete(page)
                  closedPages.add(page)
                })
              )
              const pageErrorStream = yield* page.subscribe("pageError").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(pageErrorStream, (event) => recordPageError(page, event)).pipe(
                Effect.ignore,
                Effect.forkIn(pageSubScope, { startImmediately: true })
              )

              const consoleStream = yield* page.subscribe("console").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(
                consoleStream,
                (msg) => msg.type === "error" ? recordConsoleError(page, msg) : Effect.void
              ).pipe(
                Effect.ignore,
                Effect.forkIn(pageSubScope, { startImmediately: true })
              )

              const responseStream = yield* page.subscribe("response").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(
                responseStream,
                (res) =>
                  Effect.sync(() => {
                    if (res.status < 400) return
                    const method = res.method !== undefined && res.method.length > 0 ? res.method : "GET"
                    if (isFavicon404(method, res.url, res.status)) return
                    pushFailedRequest({
                      method,
                      url: res.url,
                      status: res.status,
                      ...(res.statusText.length > 0 ? { statusText: res.statusText } : {}),
                      resourceType: res.resourceType ?? "other"
                    })
                  })
              ).pipe(
                Effect.ignore,
                Effect.forkIn(pageSubScope, { startImmediately: true })
              )

              const requestFailedStream = yield* page.subscribe("requestFailed").pipe(Scope.provide(pageSubScope))
              yield* Stream.runForEach(
                requestFailedStream,
                (ev) =>
                  Effect.sync(() => {
                    if (
                      ev.canceled ||
                      ev.errorText === "net::ERR_ABORTED" ||
                      ev.errorText === "NS_BINDING_ABORTED" ||
                      ev.errorText === "NS_ERROR_ABORT" ||
                      ev.url.length === 0
                    ) {
                      return
                    }
                    pushFailedRequest({
                      method: ev.method.length > 0 ? ev.method : "GET",
                      url: ev.url,
                      errorText: ev.errorText.length > 0 ? ev.errorText : "failed",
                      resourceType: ev.resourceType
                    })
                  })
              ).pipe(
                Effect.ignore,
                Effect.forkIn(pageSubScope, { startImmediately: true })
              )
            })
          )
        )
        if (Exit.isFailure(attachExit)) {
          yield* Scope.close(pageSubScope, attachExit)
          trackedPages.delete(page)
          pageScopes.delete(page)
          return yield* Effect.failCause(attachExit.cause)
        }
      })
    )

  yield* trackPage(initialPage, resourceScope)

  const consumeAnyFatalError = (page?: Page.Page | undefined): BrowserError.BrowserError | undefined => {
    const pe = pageErrorChannel.consume(page)
    if (pe !== undefined) return toPageError(pe)
    const ce = consoleErrorChannel.consume(page)
    if (ce !== undefined) return toConsoleError(ce)
    return undefined
  }

  const awaitFatalErrorFor = (page?: Page.Page | undefined): Effect.Effect<BrowserError.BrowserError> =>
    Effect.suspend(() => {
      const watchPage = pageErrorChannel.isEnabled(page)
      const watchConsole = consoleErrorChannel.isEnabled(page)
      if (!watchPage && !watchConsole) return Effect.never
      if (watchPage) {
        const existing = pageErrorChannel.peek(page)
        if (existing !== undefined) return Effect.succeed(toPageError(existing))
      }
      if (watchConsole) {
        const existing = consoleErrorChannel.peek(page)
        if (existing !== undefined) return Effect.succeed(toConsoleError(existing))
      }
      if (watchPage && watchConsole) {
        return Effect.raceFirst(pageErrorChannel.awaitSignal(page), consoleErrorChannel.awaitSignal(page))
      }
      return watchPage ? pageErrorChannel.awaitSignal(page) : consoleErrorChannel.awaitSignal(page)
    })

  const raceFatalError = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    page?: Page.Page | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.suspend(() => {
      if (!pageErrorChannel.isEnabled(page) && !consoleErrorChannel.isEnabled(page)) return effect
      const existing = consumeAnyFatalError(page)
      if (existing !== undefined) return Effect.fail(existing)
      return Effect.flatMap(
        Effect.raceFirst(
          Effect.map(effect, (value) => ({ _tag: "Effect" as const, value })),
          Effect.map(awaitFatalErrorFor(page), (peeked) => ({ _tag: "Fatal" as const, peeked }))
        ),
        (winner) =>
          winner._tag === "Effect"
            ? Effect.succeed(winner.value)
            : Effect.fail(consumeAnyFatalError(page) ?? winner.peeked)
      )
    })

  const runtime: Runtime.PlayRuntime = {
    scope: resourceScope,
    network,
    dialogs,
    getFailOnPageError: pageErrorChannel.isEnabled,
    setFailOnPageError: pageErrorChannel.setEnabled,
    getFailOnConsoleError: consoleErrorChannel.isEnabled,
    setFailOnConsoleError: consoleErrorChannel.setEnabled,
    getFatalPageError: pageErrorChannel.peek,
    consumeFatalPageError: pageErrorChannel.consume,
    getFatalConsoleError: consoleErrorChannel.peek,
    consumeFatalConsoleError: consoleErrorChannel.consume,
    getPageErrors: () => pageErrors.slice(),
    getConsoleErrors: () => consoleErrors.slice(),
    getFailedRequests: () => failedRequests.slice(),
    isPageClosed: (page) => closedPages.has(page),
    enterPage: Effect.fnUntraced(function*(
      page: Page.Page,
      scope?: Scope.Scope | undefined
    ): Effect.fn.Return<Runtime.PlayRuntime, BrowserError.BrowserError> {
      const effectiveScope = scope ?? pageScopes.get(page) ?? resourceScope
      if (scope !== undefined || !pageScopes.has(page)) {
        pageScopes.set(page, effectiveScope)
      }
      yield* trackPage(page, effectiveScope)
      if (dialogs.isActive()) {
        yield* dialogs.ensureInstalledOn(page, effectiveScope)
      }
      return effectiveScope === resourceScope ? runtime : { ...runtime, scope: effectiveScope }
    }),
    awaitFatalErrorFor,
    raceFatalError,
    addFailureHook: (hook, hookScope) =>
      Effect.suspend(() => {
        const entry: FailureHookEntry = { hook }
        failureHooks.push(entry)
        if (hookScope === undefined || hookScope === resourceScope) {
          return Effect.void
        }
        return Scope.addFinalizerExit(
          hookScope,
          (exit) =>
            Effect.sync(() => {
              if (Exit.isSuccess(exit)) {
                const idx = failureHooks.indexOf(entry)
                if (idx !== -1) failureHooks.splice(idx, 1)
              } else {
                entry.hasOnlyForError = true
                entry.onlyForError = Cause.squash(exit.cause)
              }
            })
        )
      }),
    runFailureHooks: (ctx, currentPage, activeTimeout, matchError = ctx.error) =>
      Effect.forEach(
        failureHooks.filter((entry) => !entry.hasOnlyForError || entry.onlyForError === matchError),
        (entry) =>
          Effect.suspend(() => entry.hook(ctx, currentPage, activeTimeout)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : Effect.logWarning("Play onFailure hook failed", cause)
            )
          ),
        { discard: true }
      ),
    recordStep: (record) => {
      transcript.push(record)
    },
    getTranscript: () => transcript.slice(),
    nextStepIndex: () => ++stepCounter,
    setLastFailure: (failure) => {
      lastFailure = failure
    },
    getLastFailure: () => lastFailure,
    runnerHooks
  }

  return runtime
})

const registerFailureHook = <R>(
  rt: Runtime.PlayRuntime,
  boundPage: Page.Page,
  boundFrame: Frame.Frame,
  handler: (context: Play.FailureContext) => Effect.Effect<void, unknown, R>,
  hookScope?: Scope.Scope | undefined
): Effect.Effect<void, never, R> =>
  Effect.flatMap(Effect.context<R>(), (services) =>
    rt.addFailureHook(
      (ctx, currentPage, activeTimeout) => {
        const useBound = boundPage === currentPage || !rt.isPageClosed(boundPage)
        const effectivePage = useBound ? boundPage : currentPage
        const effectiveFrame = useBound ? boundFrame : currentPage.mainFrame
        const fullContext: Play.FailureContext = {
          ...ctx,
          page: effectivePage,
          frame: effectiveFrame
        }
        const hookContext = activeTimeout !== undefined
          ? Context.add(services, InternalErrors.DefaultTimeout, activeTimeout)
          : services
        return Effect.provideContext(
          handler(fullContext),
          hookContext
        )
      },
      hookScope ?? rt.scope
    ))

const applySetupAndNavigate = Effect.fnUntraced(function*<RRoutes, RDialogs, RFailure>(
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame,
  timeoutCell: Runtime.TimeoutCell,
  artifactsCell: ArtifactOverrideCell,
  options: Play.PlayOptions<RRoutes, RDialogs, RFailure>
): Effect.fn.Return<void, BrowserError.BrowserError, RRoutes | RDialogs | RFailure> {
  if (options.artifacts !== undefined) {
    artifactsCell.value = mergeArtifactOptions(artifactsCell.value, options.artifacts)
  }

  if (options.onFailure !== undefined) {
    yield* registerFailureHook(rt, page, frame, options.onFailure)
  }

  let parsedTimeout: Duration.Duration | undefined = undefined
  if (options.timeout !== undefined) {
    parsedTimeout = Duration.fromInputUnsafe(options.timeout)
    timeoutCell.value = parsedTimeout
  }

  const runSetupAndNav = Effect.gen(function*() {
    if (options.viewport !== undefined) {
      yield* page.setViewport(options.viewport)
    }

    if (options.extraHeaders !== undefined) {
      yield* page.setExtraHeaders(options.extraHeaders)
    }

    if (options.cookies !== undefined && options.cookies.length > 0) {
      yield* page.context.setCookies(options.cookies)
    }

    if (options.storageState !== undefined) {
      yield* page.context.applyStorageState(options.storageState).pipe(
        Scope.provide(rt.scope)
      )
    }

    if (options.clock !== undefined && options.clock !== false) {
      yield* page.clock.install(InternalClock.normalizeClockOption(options.clock)).pipe(
        Scope.provide(rt.scope)
      )
    }

    if (options.initScript !== undefined) {
      if (Array.isArray(options.initScript)) {
        const [fn, ...args] = options.initScript
        yield* page.addInitScript(fn, ...args).pipe(Scope.provide(rt.scope))
      } else {
        yield* page.addInitScript(options.initScript as () => void).pipe(Scope.provide(rt.scope))
      }
    }

    if (options.routes !== undefined) {
      const route: Intercept.Route<RRoutes> | undefined = Intercept.isRoute(options.routes)
        ? options.routes
        : options.routes.length > 0
        ? Intercept.all(options.routes)
        : undefined
      if (route !== undefined) {
        yield* rt.network.mock(page, route)
      }
    }

    if (options.hold !== undefined && options.hold.length > 0) {
      // Register in reverse order so earlier defs take precedence over later defs
      // (matching `routes: [Specific, Broad]` declaration order under LIFO route evaluation).
      for (let i = options.hold.length - 1; i >= 0; i--) {
        const def = options.hold[i]
        yield* rt.network.hold(page, def, def.name, def.matcher)
      }
    }

    if (options.record !== undefined && options.record.length > 0) {
      for (const def of options.record) {
        yield* rt.network.record(page, def, def.name, def.matcher)
      }
    }

    if (options.dialogs !== undefined) {
      if (options.dialogs === "accept") {
        yield* rt.dialogs.setFallback<never>(page, () => Dialog.accept())
      } else if (options.dialogs === "dismiss") {
        yield* rt.dialogs.setFallback<never>(page, () => Dialog.dismiss)
      } else {
        yield* rt.dialogs.setFallback<RDialogs>(page, options.dialogs)
      }
    }

    if (options.failOnPageError !== undefined) {
      yield* rt.setFailOnPageError(options.failOnPageError, page)
    }

    if (options.failOnConsoleError !== undefined) {
      yield* rt.setFailOnConsoleError(options.failOnConsoleError, page)
    }

    if (options.url !== undefined) {
      const nav = page.goto(options.url, {
        waitUntil: options.waitUntil,
        referer: options.referer
      })
      yield* rt.raceFatalError(nav, page)
    } else if (options.html !== undefined) {
      const load = page.setContent(options.html, {
        waitUntil: options.waitUntil
      })
      yield* rt.raceFatalError(load, page)
    }
  })

  yield* parsedTimeout !== undefined
    ? Effect.provideService(runSetupAndNav, InternalErrors.DefaultTimeout, parsedTimeout)
    : runSetupAndNav
})

const setupLabel = (options: Play.PlayOptions<any, any, any>): string => {
  if (options.url !== undefined) return `given.url ${JSON.stringify(options.url)}`
  if (options.html !== undefined) return "given.html"
  return "given.page"
}

const hasSetupOptions = (
  options: Play.PlayOptions<any, any, any> | undefined
): options is Play.PlayOptions<any, any, any> =>
  options !== undefined && Object.values(options).some((v) => v !== undefined)

const checkEndOfPlay = Effect.fnUntraced(function*(
  errorFactory: PlayErrorFactory,
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  site: Error
): Effect.fn.Return<
  { readonly playError: Play.PlayError; readonly hookContext: Runtime.FailureHookContext } | undefined
> {
  const buildEndFailure = Effect.fnUntraced(function*(label: string, error: unknown) {
    const pageUrl = yield* readPageUrl(page)
    const stepIndex = rt.nextStepIndex()
    rt.recordStep({ index: stepIndex, label, durationMs: 0, status: "failed" })
    const playError = Runtime.pinStack(buildPlayError(errorFactory, rt, stepIndex, label, error, pageUrl), site)
    return {
      playError,
      hookContext: toFailureHookContext(playError)
    }
  })

  const mismatches = rt.dialogs.getMismatches()
  if (mismatches.length > 0) {
    rt.dialogs.clearMismatches()
    const formatted = Runtime.formatDialogMismatches(mismatches)
    return yield* buildEndFailure(
      "play end-check (dialogs)",
      new Expect.AssertionError({
        assertion: "Dialogs.expect",
        expected: "all expected dialogs to match",
        actual: formatted.actual,
        ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
      })
    )
  }

  const unconsumedDialogs = rt.dialogs.getRemaining()
  if (unconsumedDialogs.length > 0) {
    return yield* buildEndFailure(
      "play end-check (dialogs)",
      new Expect.AssertionError({
        assertion: "Dialogs.expect",
        expected: "all expected dialogs to be triggered before scope close",
        actual: `${unconsumedDialogs.length} unconsumed: ${unconsumedDialogs.map((d) => d.label).join(", ")}`
      })
    )
  }

  const unkeptPending = rt.network.getUnkeptPending()
  if (unkeptPending.length > 0) {
    return yield* buildEndFailure(
      "play end-check (network)",
      new Expect.AssertionError({
        assertion: "Network.hold",
        expected: "all held network requests to be resolved or marked keepPending before scope close",
        actual: `${unkeptPending.length} unresolved: ${formatEntries(unkeptPending)}`
      })
    )
  }

  const fatalPageError = rt.consumeFatalPageError()
  if (fatalPageError !== undefined) {
    return yield* buildEndFailure("play end-check (pageError)", toPageError(fatalPageError))
  }

  const fatalConsoleError = rt.consumeFatalConsoleError()
  if (fatalConsoleError !== undefined) {
    return yield* buildEndFailure("play end-check (consoleError)", toConsoleError(fatalConsoleError))
  }

  return undefined
})

const makePlayClock = (
  runStep: RunStep,
  rt: Runtime.PlayRuntime,
  page: Page.Page
): Play.PlayClock => {
  const clock: Play.PlayClock = {
    install: (options) => {
      const site = Runtime.callSite(clock.install)
      return runStep(page.clock.install(options).pipe(Scope.provide(rt.scope)), undefined, site)
    },
    adjust: (duration) => {
      const site = Runtime.callSite(clock.adjust)
      return runStep(page.clock.adjust(duration), undefined, site)
    },
    fastForward: (duration) => {
      const site = Runtime.callSite(clock.fastForward)
      return runStep(page.clock.fastForward(duration), undefined, site)
    },
    setTime: (time) => {
      const site = Runtime.callSite(clock.setTime)
      return runStep(page.clock.setTime(time), undefined, site)
    },
    pause: () => {
      const site = Runtime.callSite(clock.pause)
      return runStep(page.clock.pause, undefined, site)
    },
    pauseAt: (time) => {
      const site = Runtime.callSite(clock.pauseAt)
      return runStep(page.clock.pauseAt(time), undefined, site)
    },
    resume: () => {
      const site = Runtime.callSite(clock.resume)
      return runStep(page.clock.resume, undefined, site)
    },
    setSystemTime: (time) => {
      const site = Runtime.callSite(clock.setSystemTime)
      return runStep(page.clock.setSystemTime(time), undefined, site)
    },
    setFixedTime: (time) => {
      const site = Runtime.callSite(clock.setFixedTime)
      return runStep(page.clock.setFixedTime(time), undefined, site)
    },
    currentTimeMillis: () => {
      const site = Runtime.callSite(clock.currentTimeMillis)
      return runStep(page.clock.currentTimeMillis, "BrowserClock.currentTimeMillis", site)
    },
    state: () => {
      const site = Runtime.callSite(clock.state)
      return runStep(page.clock.state, "BrowserClock.state", site)
    },
    isInstalled: () => {
      const site = Runtime.callSite(clock.isInstalled)
      return runStep(page.clock.isInstalled, "BrowserClock.isInstalled", site)
    }
  }
  return clock
}

const makeCursor = (
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame,
  timeoutCell: Runtime.TimeoutCell,
  artifactsCell: ArtifactOverrideCell,
  prefix: string | undefined,
  errorFactory: PlayErrorFactory
): Play.Play => {
  const applyTimeout = <A, E, R>(eff: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() =>
      timeoutCell.value !== undefined
        ? Effect.provideService(eff, InternalErrors.DefaultTimeout, timeoutCell.value)
        : eff
    )

  const failStep = Effect.fnUntraced(function*(
    stepIndex: number,
    stepLabel: string,
    durationMs: number,
    error: unknown,
    site: Error,
    targetPage: Page.Page = page,
    stepHandle?: Runtime.ActivePlayStepHandle | undefined
  ): Effect.fn.Return<never, Play.PlayError> {
    const activeHooks = yield* Runtime.RunnerHooksRef
    const pageUrl = yield* readPageUrl(targetPage)
    const record: Runtime.StepRecord = { index: stepIndex, label: stepLabel, durationMs, status: "failed" }
    rt.recordStep(record)
    if (stepHandle !== undefined) {
      stepHandle.finish("failed", stepLabel, durationMs)
    } else {
      ;(activeHooks ?? rt.runnerHooks)?.onPlayStep(record, Runtime.formatCallSite(site))
    }
    const playError = Runtime.pinStack(
      buildPlayError(errorFactory, rt, stepIndex, stepLabel, error, pageUrl),
      site
    )
    rt.setLastFailure({
      playError,
      hookContext: toFailureHookContext(playError),
      activeTimeout: timeoutCell.value,
      page: targetPage,
      frame: targetPage === page ? frame : targetPage.mainFrame,
      site
    })
    return yield* Effect.fail(playError)
  })

  const checkPostStepInvariants = (
    stepIndex: number,
    stepLabel: string,
    durationMs: number,
    site: Error,
    stepHandle?: Runtime.ActivePlayStepHandle | undefined
  ): Effect.Effect<void, Play.PlayError> =>
    Effect.suspend(() => {
      const mismatches = rt.dialogs.getMismatches(page)
      if (mismatches.length > 0) {
        rt.dialogs.clearMismatches(page)
        const formatted = Runtime.formatDialogMismatches(mismatches)
        const err = new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: "dialog expectation to match",
          actual: formatted.actual,
          ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
        })
        return failStep(stepIndex, stepLabel, durationMs, err, site, page, stepHandle)
      }

      const fatalPageError = rt.consumeFatalPageError(page)
      if (fatalPageError !== undefined) {
        return failStep(stepIndex, stepLabel, durationMs, toPageError(fatalPageError), site, page, stepHandle)
      }

      const fatalConsoleError = rt.consumeFatalConsoleError(page)
      if (fatalConsoleError !== undefined) {
        return failStep(stepIndex, stepLabel, durationMs, toConsoleError(fatalConsoleError), site, page, stepHandle)
      }

      return Effect.void
    })

  const withOptionalTimeout = <A, E, R>(
    eff: Effect.Effect<A, E, R>,
    timeout: Duration.Input | undefined
  ): Effect.Effect<A, E, R> =>
    timeout !== undefined
      ? Effect.suspend(() => Browser.withDefaultTimeout(eff, timeout))
      : eff

  const bindAssertion = <E, R>(
    assertion: Effect.Effect<void, E, R>
  ): Effect.Effect<void, E, R> => {
    const bound = applyTimeout(assertion)
    const label = Runtime.getStepLabel(assertion)
    return label !== undefined ? Runtime.setStepLabel(bound, label) : bound
  }

  const runStep: RunStep = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    explicitLabel: string | undefined,
    site: Error
  ): Effect.Effect<A, Play.PlayError, R> => {
    const initialLabel = explicitLabel ?? Runtime.getStepLabel(effect)
    const callSiteStr = Runtime.formatCallSite(site)
    const trackedOpId = rt.runnerHooks !== undefined
      ? rt.runnerHooks.trackPendingOp("play-step", initialLabel ?? "<play-step>", callSiteStr)
      : undefined
    const settleOp = () => {
      if (trackedOpId !== undefined) {
        rt.runnerHooks?.settlePendingOp(trackedOpId)
      }
    }

    const stepped = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        settleOp()
        const activeHooks = (yield* Runtime.RunnerHooksRef) ?? rt.runnerHooks
        const knownLabel = explicitLabel ?? Runtime.getStepLabel(effect)
        const recordedLabels: Array<string> = []
        const formatLabel = (base: string): string => prefix !== undefined ? `${prefix} > ${base}` : base
        const currentLabel = (): string =>
          formatLabel(knownLabel ?? (recordedLabels.length > 0 ? recordedLabels.join(" -> ") : "<effect>"))

        const stepHandle = activeHooks?.beginPlayStep(currentLabel(), callSiteStr)

        return yield* restore(
          Effect.gen(function*() {
            const withRecorder = knownLabel !== undefined
              ? Effect.provideService(effect, InternalStepRecorder.StepRecorder, undefined)
              : Effect.provideService(effect, InternalStepRecorder.StepRecorder, {
                record: (label) => {
                  if (
                    recordedLabels[recordedLabels.length - 1] !== label &&
                    recordedLabels.length < MAX_RECORDED_LABELS
                  ) {
                    recordedLabels.push(label)
                    stepHandle?.setLabel(currentLabel())
                  }
                }
              })

            const [duration, exit] = yield* Effect.timed(
              Effect.exit(applyTimeout(rt.raceFatalError(withRecorder, page)))
            )
            const durationMs = Duration.toMillis(duration)
            const stepLabel = currentLabel()

            if (Exit.isFailure(exit)) {
              if (Cause.hasInterruptsOnly(exit.cause)) {
                stepHandle?.finish("interrupted", stepLabel)
                return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
              }
              const err = Cause.squash(exit.cause)
              if (errorFactory.is(err)) {
                stepHandle?.cancel()
                return yield* Effect.fail(err)
              }
              return yield* failStep(rt.nextStepIndex(), stepLabel, durationMs, err, site, page, stepHandle)
            }

            const stepIndex = rt.nextStepIndex()
            yield* checkPostStepInvariants(stepIndex, stepLabel, durationMs, site, stepHandle)
            const record: Runtime.StepRecord = { index: stepIndex, label: stepLabel, durationMs, status: "passed" }
            rt.recordStep(record)
            stepHandle?.finish("passed", stepLabel, durationMs)
            return exit.value
          })
        ).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (stepHandle === undefined) return
              if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                stepHandle.finish("interrupted", currentLabel())
              } else {
                stepHandle.cancel()
              }
            })
          )
        )
      })
    )

    return trackedOpId !== undefined ? Runtime.setPendingOpSettler(stepped, settleOp) : stepped
  }

  const runScopedBlock = <A, E, R>(
    blockLabel: string,
    site: Error,
    enter: (
      nestedPrefix: string,
      markEntered: Effect.Effect<void, BrowserError.BrowserError>
    ) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | Play.PlayError, R> => {
    const nestedPrefix = prefix !== undefined ? `${prefix} > ${blockLabel}` : blockLabel
    const callSiteStr = Runtime.formatCallSite(site)
    const trackedOpId = rt.runnerHooks !== undefined
      ? rt.runnerHooks.trackPendingOp("play-step", nestedPrefix, callSiteStr)
      : undefined
    const settleOp = () => {
      if (trackedOpId !== undefined) {
        rt.runnerHooks?.settlePendingOp(trackedOpId)
      }
    }
    const block = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        settleOp()
        const activeHooks = (yield* Runtime.RunnerHooksRef) ?? rt.runnerHooks
        const stepHandle = activeHooks?.beginPlayStep(nestedPrefix, callSiteStr)
        let entered = false
        return yield* restore(
          Effect.gen(function*() {
            const [duration, exit] = yield* Effect.timed(
              Effect.exit(
                applyTimeout(
                  raceFatalErrorBeforeEnter(rt, page, (markRaceEntered) =>
                    enter(
                      nestedPrefix,
                      Effect.tap(markRaceEntered, () =>
                        Effect.sync(() => {
                          entered = true
                          stepHandle?.cancel()
                        }))
                    ))
                )
              )
            )
            const durationMs = Duration.toMillis(duration)
            if (Exit.isFailure(exit)) {
              if (Cause.hasInterruptsOnly(exit.cause)) {
                if (!entered) {
                  stepHandle?.finish("interrupted", nestedPrefix)
                }
                return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
              }
              const err = Cause.squash(exit.cause)
              if (errorFactory.is(err)) {
                stepHandle?.cancel()
                return yield* Effect.fail(err)
              }
              if (!entered) {
                return yield* failStep(rt.nextStepIndex(), nestedPrefix, durationMs, err, site, page, stepHandle)
              }
              return yield* Effect.failCause(exit.cause as Cause.Cause<E>)
            }
            stepHandle?.cancel()
            if (
              rt.dialogs.getMismatches(page).length > 0 ||
              rt.getFatalPageError(page) !== undefined ||
              rt.getFatalConsoleError(page) !== undefined
            ) {
              yield* checkPostStepInvariants(rt.nextStepIndex(), nestedPrefix, durationMs, site)
            }
            return exit.value
          })
        ).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (stepHandle === undefined) return
              if (!entered && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                stepHandle.finish("interrupted", nestedPrefix)
              } else {
                stepHandle.cancel()
              }
            })
          )
        )
      })
    )
    return trackedOpId !== undefined ? Runtime.setPendingOpSettler(block, settleOp) : block
  }

  const network = makePlayNetwork(runStep, rt, page)
  const dialogs = makePlayDialogs(runStep, rt, page)
  const expect = makePlayExpect(runStep, bindAssertion, rt, page, frame)
  const clock = makePlayClock(runStep, rt, page)

  const step = <Args extends ReadonlyArray<any>, A, E, R>(
    fn: (...args: Args) => Effect.Effect<A, E, R>
  ) => {
    const wrapped = (...args: Args) => runStep(fn(...args), undefined, Runtime.callSite(wrapped))
    return wrapped
  }

  const checkScopedDialogs = (
    nestedPrefix: string,
    site: Error,
    scopeLabel: string,
    pages: Iterable<Page.Page>
  ): Effect.Effect<void, Play.PlayError> => {
    const mismatches: Array<Runtime.DialogMismatch> = []
    const unconsumed: Array<Runtime.QueuedDialogExpectation> = []
    let mismatchPage: Page.Page | undefined = undefined
    let unconsumedPage: Page.Page | undefined = undefined
    for (const p of pages) {
      const pageMismatches = rt.dialogs.getMismatches(p)
      if (pageMismatches.length > 0 && mismatchPage === undefined) mismatchPage = p
      mismatches.push(...pageMismatches)
      rt.dialogs.clearMismatches(p)
      const pageUnconsumed = rt.dialogs.getRemaining(p)
      if (pageUnconsumed.length > 0 && unconsumedPage === undefined) unconsumedPage = p
      unconsumed.push(...pageUnconsumed)
    }
    if (mismatches.length > 0) {
      const formatted = Runtime.formatDialogMismatches(mismatches)
      return failStep(
        rt.nextStepIndex(),
        `${nestedPrefix} end-check (dialogs)`,
        0,
        new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: `all expected dialogs on ${scopeLabel} to match`,
          actual: formatted.actual,
          ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
        }),
        site,
        mismatchPage ?? page
      )
    }
    if (unconsumed.length > 0) {
      return failStep(
        rt.nextStepIndex(),
        `${nestedPrefix} end-check (dialogs)`,
        0,
        new Expect.AssertionError({
          assertion: "Dialogs.expect",
          expected: `all expected dialogs on ${scopeLabel} to be triggered before exit`,
          actual: `${unconsumed.length} unconsumed: ${unconsumed.map((d) => d.label).join(", ")}`
        }),
        site,
        unconsumedPage ?? page
      )
    }
    return Effect.void
  }

  const checkScopedPending = (
    nestedPrefix: string,
    site: Error,
    scopeLabel: string,
    predicate: (entry: Runtime.HeldRequestEntry) => boolean
  ): Effect.Effect<void, Play.PlayError> => {
    const unkept = rt.network.getUnkeptPending(predicate)
    if (unkept.length === 0) return Effect.void
    return failStep(
      rt.nextStepIndex(),
      `${nestedPrefix} end-check (network)`,
      0,
      new Expect.AssertionError({
        assertion: "Network.hold",
        expected: `all held network requests on ${scopeLabel} to be resolved or marked keepPending before exit`,
        actual: `${unkept.length} unresolved: ${formatEntries(unkept)}`
      }),
      site,
      unkept[0].page
    )
  }

  const cursor: Play.Play = {
    [errorFactory.playTypeId]: errorFactory.playTypeId,
    pipe() {
      return Pipeable.pipeArguments(this, arguments)
    },
    page,
    frame,
    get transcript() {
      return rt.getTranscript()
    },
    get pageErrors() {
      return rt.getPageErrors()
    },
    get consoleErrors() {
      return rt.getConsoleErrors()
    },
    get failedRequests() {
      return rt.getFailedRequests()
    },
    network,
    dialogs,
    clock,
    expect,

    run(effect, label) {
      const site = Runtime.callSite(cursor.run)
      Runtime.settlePendingOpFor(effect)
      return runStep(effect, label, site)
    },

    onFailure(handler) {
      return registerFailureHook(rt, page, frame, handler)
    },

    given(options?: Play.PlayOptions<any, any, any>): any {
      const site = Runtime.callSite(cursor.given)
      if (options === undefined) {
        return runStep(Effect.void, "given.page", site)
      }
      const label = setupLabel(options)
      const trackedOpId = rt.runnerHooks !== undefined
        ? rt.runnerHooks.trackPendingOp("play-step", label, Runtime.formatCallSite(site))
        : undefined
      const settleOp = () => {
        if (trackedOpId !== undefined) {
          rt.runnerHooks?.settlePendingOp(trackedOpId)
        }
      }
      const eff = Effect.gen(function*() {
        settleOp()
        if (options.failOnPageError === false) {
          yield* rt.setFailOnPageError(false, page)
        }
        if (options.failOnConsoleError === false) {
          yield* rt.setFailOnConsoleError(false, page)
        }
        return yield* runStep(
          applySetupAndNavigate(rt, page, frame, timeoutCell, artifactsCell, options),
          label,
          site
        )
      })
      return trackedOpId !== undefined ? Runtime.setPendingOpSettler(eff, settleOp) : eff
    },

    goto(url, options) {
      const site = Runtime.callSite(cursor.goto)
      const nav = Effect.asVoid(page.goto(url, { waitUntil: options?.waitUntil, referer: options?.referer }))
      return runStep(withOptionalTimeout(nav, options?.timeout), undefined, site)
    },

    setContent(html, options) {
      const site = Runtime.callSite(cursor.setContent)
      const load = page.setContent(html, { waitUntil: options?.waitUntil })
      return runStep(withOptionalTimeout(load, options?.timeout), undefined, site)
    },

    reload(options) {
      const site = Runtime.callSite(cursor.reload)
      const eff = Effect.asVoid(
        page.reload({ ignoreCache: options?.ignoreCache, waitUntil: options?.waitUntil })
      )
      return runStep(withOptionalTimeout(eff, options?.timeout), undefined, site)
    },

    goBack(options) {
      const site = Runtime.callSite(cursor.goBack)
      const eff = Effect.asVoid(page.goBack({ waitUntil: options?.waitUntil }))
      return runStep(withOptionalTimeout(eff, options?.timeout), undefined, site)
    },

    goForward(options) {
      const site = Runtime.callSite(cursor.goForward)
      const eff = Effect.asVoid(page.goForward({ waitUntil: options?.waitUntil }))
      return runStep(withOptionalTimeout(eff, options?.timeout), undefined, site)
    },

    click(target, options) {
      const site = Runtime.callSite(cursor.click)
      const locator = typeof target === "string" ? Locator.text(target) : target
      return runStep(frame.click(locator, options), undefined, site)
    },

    dblclick: step((locator, options) => frame.dblclick(locator, options)),
    hover: step((locator, options) => frame.hover(locator, options)),
    focus: step((locator) => frame.focus(locator)),
    blur: step((locator) => frame.blur(locator)),
    fill: step((locator, value, options) => frame.fill(locator, value, options)),
    clear: step((locator, options) => frame.clear(locator, options)),
    press: step((locator, key, options) => frame.press(locator, key, options)),
    pressSequentially: step((locator, textValue, options) => frame.pressSequentially(locator, textValue, options)),
    check: step((locator, options) => frame.check(locator, options)),
    uncheck: step((locator, options) => frame.uncheck(locator, options)),
    selectOption: step((locator, values) => frame.selectOption(locator, values)),
    setInputFiles: step((locator, files) => frame.setInputFiles(locator, files)),
    scrollIntoViewIfNeeded: step((locator) => frame.scrollIntoViewIfNeeded(locator)),

    withinFrame(iframe, f) {
      const site = Runtime.callSite(cursor.withinFrame)
      const locators = Array.isArray(iframe)
        ? (iframe as readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>])
        : ([iframe] as readonly [Locator.Locator])
      const label = `withinFrame(${locators.map(InternalStepRecorder.formatLocator).join(" >> ")})`
      return runScopedBlock(
        label,
        site,
        (nestedPrefix, markEntered) =>
          Effect.flatMap(frame.frame(...locators), (childFrame) =>
            Effect.scopedWith((frameScope) =>
              Effect.andThen(
                markEntered,
                Effect.suspend(() => {
                  const scopedRt: Runtime.PlayRuntime = { ...rt, scope: frameScope }
                  const child = makeCursor(
                    scopedRt,
                    page,
                    childFrame,
                    { value: timeoutCell.value },
                    artifactsCell,
                    nestedPrefix,
                    errorFactory
                  )
                  return f(child)
                })
              )
            )) as any
      )
    },

    inPopup(trigger, f) {
      const site = Runtime.callSite(cursor.inPopup)
      Runtime.settlePendingOpFor(trigger)
      return runScopedBlock("inPopup", site, (nestedPrefix, markEntered) =>
        page.withPopup(
          trigger,
          (popupPage) =>
            Effect.scopedWith((popupScope) =>
              Effect.gen(function*() {
                const popupFrame = popupPage.mainFrame
                const scopedRt = yield* rt.enterPage(popupPage, popupScope)
                yield* markEntered
                const child = makeCursor(
                  scopedRt,
                  popupPage,
                  popupFrame,
                  { value: timeoutCell.value },
                  artifactsCell,
                  nestedPrefix,
                  errorFactory
                )
                const result = yield* f(child)
                yield* checkScopedDialogs(nestedPrefix, site, "popup page", [popupPage])
                yield* checkScopedPending(nestedPrefix, site, "popup page", (entry) => entry.page === popupPage)
                return result
              })
            )
        ) as any)
    },

    withTabs(f) {
      const site = Runtime.callSite(cursor.withTabs)
      return runScopedBlock("withTabs", site, (nestedPrefix, markEntered) =>
        Effect.scoped(
          Effect.gen(function*() {
            const tabs = yield* page.context.makeTabs
            return yield* Effect.scopedWith((tabsScope) =>
              Effect.gen(function*() {
                const openedTabPages = new Set<Page.Page>()
                yield* markEntered
                const tabbed = makeTabbedCursor(
                  { ...rt, scope: tabsScope },
                  page,
                  frame,
                  { value: timeoutCell.value },
                  artifactsCell,
                  nestedPrefix,
                  errorFactory,
                  { tabs, scope: tabsScope, openedTabPages }
                )
                const result = yield* f(tabbed)
                yield* checkScopedDialogs(nestedPrefix, site, "tabs", openedTabPages)
                yield* checkScopedPending(nestedPrefix, site, "tabs", (entry) => openedTabPages.has(entry.page))
                return result
              })
            )
          })
        ) as any)
    },

    withClock(optionsOrFn: any, maybeFn?: any): any {
      const site = Runtime.callSite(cursor.withClock)
      const f = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn
      const options = typeof optionsOrFn === "function" ? undefined : optionsOrFn
      const clockOptions = options !== undefined ? InternalClock.normalizeClockOption(options) : {}
      const label = clockOptions.time !== undefined
        ? `withClock(${InternalClock.formatTimeInput(clockOptions.time)})`
        : "withClock"
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        page.clock.withClock(
          Effect.scopedWith((clockScope) =>
            Effect.andThen(
              markEntered,
              Effect.suspend(() => {
                const child = makeCursor(
                  { ...rt, scope: clockScope },
                  page,
                  frame,
                  { value: timeoutCell.value },
                  artifactsCell,
                  nestedPrefix,
                  errorFactory
                )
                return f(child)
              })
            )
          ),
          clockOptions
        ) as any)
    },

    withTimeout(duration, f) {
      const site = Runtime.callSite(cursor.withTimeout)
      const label = `withTimeout(${InternalClock.formatDurationLabel(duration)})`
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        Effect.suspend(() => {
          const parsed = Duration.fromInputUnsafe(duration)
          const childTimeoutCell: Runtime.TimeoutCell = { value: parsed }
          return Effect.andThen(
            markEntered,
            Effect.suspend(() => {
              const child = makeCursor(rt, page, frame, childTimeoutCell, artifactsCell, nestedPrefix, errorFactory)
              return Effect.provideService(f(child), InternalErrors.DefaultTimeout, parsed)
            })
          )
        }) as any)
    },

    asPersona(sessions, name, f) {
      const site = Runtime.callSite(cursor.asPersona)
      const label = `asPersona(${JSON.stringify(name)})`
      return runScopedBlock(label, site, (nestedPrefix, markEntered) =>
        Effect.gen(function*() {
          const personaPage = yield* sessions.page(name)
          const personaFrame = personaPage.mainFrame
          const scopedRt = yield* rt.enterPage(personaPage, undefined)
          yield* markEntered
          const child = makeCursor(
            scopedRt,
            personaPage,
            personaFrame,
            { value: timeoutCell.value },
            artifactsCell,
            nestedPrefix,
            errorFactory
          )
          return yield* f(child)
        }) as any)
    }
  }

  return cursor
}

const makeTabbedCursor = (
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame,
  timeoutCell: Runtime.TimeoutCell,
  artifactsCell: ArtifactOverrideCell,
  prefix: string | undefined,
  errorFactory: PlayErrorFactory,
  tabsContext: {
    readonly tabs: Page.Tabs
    readonly scope: Scope.Scope
    readonly openedTabPages: Set<Page.Page>
  }
): Play.TabbedPlay => {
  const base = makeCursor(rt, page, frame, timeoutCell, artifactsCell, prefix, errorFactory)

  const failEntry = Effect.fnUntraced(function*(
    stepLabel: string,
    durationMs: number,
    error: unknown,
    site: Error,
    stepHandle?: Runtime.ActivePlayStepHandle | undefined
  ): Effect.fn.Return<never, Play.PlayError> {
    const activeHooks = yield* Runtime.RunnerHooksRef
    const pageUrl = yield* readPageUrl(page)
    const stepIndex = rt.nextStepIndex()
    const record: Runtime.StepRecord = { index: stepIndex, label: stepLabel, durationMs, status: "failed" }
    rt.recordStep(record)
    if (stepHandle !== undefined) {
      stepHandle.finish("failed", stepLabel, durationMs)
    } else {
      ;(activeHooks ?? rt.runnerHooks)?.onPlayStep(record, Runtime.formatCallSite(site))
    }
    const playError = Runtime.pinStack(buildPlayError(errorFactory, rt, stepIndex, stepLabel, error, pageUrl), site)
    rt.setLastFailure({
      playError,
      hookContext: toFailureHookContext(playError),
      activeTimeout: timeoutCell.value,
      page,
      frame,
      site
    })
    return yield* Effect.fail(playError)
  })

  const tabbed: Play.TabbedPlay = Object.defineProperties(
    {} as Play.TabbedPlay,
    {
      ...Object.getOwnPropertyDescriptors(base),
      inTab: {
        enumerable: true,
        value: function inTab<A, E, R>(
          name: string,
          f: (tab: Play.Play) => Effect.Effect<A, E, R>
        ): Effect.Effect<A, E | Play.PlayError, R> {
          const site = Runtime.callSite(inTab)
          const label = `inTab(${JSON.stringify(name)})`
          const nestedPrefix = prefix !== undefined ? `${prefix} > ${label}` : label
          const callSiteStr = Runtime.formatCallSite(site)
          const trackedOpId = rt.runnerHooks !== undefined
            ? rt.runnerHooks.trackPendingOp("play-step", nestedPrefix, callSiteStr)
            : undefined
          const settleOp = () => {
            if (trackedOpId !== undefined) {
              rt.runnerHooks?.settlePendingOp(trackedOpId)
            }
          }
          const tabEffect = Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              settleOp()
              const activeHooks = (yield* Runtime.RunnerHooksRef) ?? rt.runnerHooks
              const stepHandle = activeHooks?.beginPlayStep(nestedPrefix, callSiteStr)
              let entered = false
              return yield* restore(
                Effect.gen(function*() {
                  const raced = raceFatalErrorBeforeEnter(rt, page, (markEntered) =>
                    Effect.gen(function*() {
                      const tabPage = yield* tabsContext.tabs.get(name)
                      const tabFrame = tabPage.mainFrame
                      if (tabPage !== page) {
                        tabsContext.openedTabPages.add(tabPage)
                      }
                      const scopedRt = yield* rt.enterPage(tabPage, tabsContext.scope)
                      yield* markEntered
                      entered = true
                      stepHandle?.cancel()
                      const child = makeCursor(
                        scopedRt,
                        tabPage,
                        tabFrame,
                        { value: timeoutCell.value },
                        artifactsCell,
                        nestedPrefix,
                        errorFactory
                      )
                      return yield* f(child)
                    }).pipe(
                      (eff) =>
                        timeoutCell.value !== undefined
                          ? Effect.provideService(eff, InternalErrors.DefaultTimeout, timeoutCell.value)
                          : eff
                    ))

                  const [duration, exit] = yield* Effect.timed(Effect.exit(raced))
                  const durationMs = Duration.toMillis(duration)
                  if (Exit.isFailure(exit)) {
                    if (Cause.hasInterruptsOnly(exit.cause)) {
                      if (!entered) {
                        stepHandle?.finish("interrupted", nestedPrefix)
                      }
                      return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
                    }
                    const err = Cause.squash(exit.cause)
                    if (errorFactory.is(err)) {
                      stepHandle?.cancel()
                      return yield* Effect.fail(err)
                    }
                    if (!entered) {
                      return yield* failEntry(nestedPrefix, durationMs, err, site, stepHandle)
                    }
                    return yield* Effect.failCause(exit.cause as Cause.Cause<E>)
                  }

                  stepHandle?.cancel()
                  if (rt.dialogs.getMismatches(page).length > 0) {
                    const mismatches = rt.dialogs.getMismatches(page)
                    rt.dialogs.clearMismatches(page)
                    const formatted = Runtime.formatDialogMismatches(mismatches)
                    return yield* failEntry(
                      nestedPrefix,
                      durationMs,
                      new Expect.AssertionError({
                        assertion: "Dialogs.expect",
                        expected: "dialog expectation to match",
                        actual: formatted.actual,
                        ...(formatted.cause !== undefined ? { cause: formatted.cause } : {})
                      }),
                      site
                    )
                  }
                  const fatalPageError = rt.consumeFatalPageError(page)
                  if (fatalPageError !== undefined) {
                    return yield* failEntry(nestedPrefix, durationMs, toPageError(fatalPageError), site)
                  }
                  const fatalConsoleError = rt.consumeFatalConsoleError(page)
                  if (fatalConsoleError !== undefined) {
                    return yield* failEntry(nestedPrefix, durationMs, toConsoleError(fatalConsoleError), site)
                  }
                  return exit.value
                })
              ).pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if (stepHandle === undefined) return
                    if (!entered && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                      stepHandle.finish("interrupted", nestedPrefix)
                    } else {
                      stepHandle.cancel()
                    }
                  })
                )
              )
            })
          )
          return (trackedOpId !== undefined ? Runtime.setPendingOpSettler(tabEffect, settleOp) : tabEffect) as any
        }
      }
    }
  )

  return tabbed
}

const initPlayOnPage = <RRoutes, RDialogs, RFailure>(
  playScope: Scope.Scope,
  page: Page.Page,
  frame: Frame.Frame,
  site: Error,
  errorFactory: PlayErrorFactory,
  options?: Play.PlayOptions<RRoutes, RDialogs, RFailure> | undefined
): Effect.Effect<Play.Play, Play.PlayError, RRoutes | RDialogs | RFailure> =>
  Effect.gen(function*() {
    const resourceScope = yield* Scope.make()
    yield* Scope.addFinalizerExit(playScope, (exit) => Scope.close(resourceScope, exit))

    const rt = yield* makePlayRuntime(resourceScope, page).pipe(
      Effect.catch((err) =>
        Effect.flatMap(readPageUrl(page), (pageUrl) =>
          Effect.fail(
            Runtime.pinStack(
              errorFactory.make({
                stepIndex: 0,
                stepLabel: "play initialization",
                pageUrl,
                transcript: [],
                pendingRequests: [],
                pageErrors: [],
                consoleErrors: [],
                cause: err
              }),
              site
            )
          ))
      )
    )

    const rootTimeoutCell: Runtime.TimeoutCell = { value: undefined }
    const artifactsCell: ArtifactOverrideCell = { value: undefined }

    // Registered AFTER resourceScope close finalizer so in LIFO teardown this runs FIRST:
    // page & routes are still open for end-checks, releaseAll, and onFailure hooks!
    yield* Scope.addFinalizerExit(playScope, (exit) =>
      Effect.gen(function*() {
        const activeHooks = rt.runnerHooks ?? (yield* Runtime.RunnerHooksRef)
        if (Exit.isSuccess(exit)) {
          const endFailure = yield* checkEndOfPlay(errorFactory, rt, page, site)
          if (endFailure !== undefined) {
            yield* rt.network.releaseAll
            if (activeHooks !== undefined) {
              yield* activeHooks.onPlayFailure(endFailure.hookContext, page).pipe(
                Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
              )
            }
            const savedArtifacts = yield* captureArtifacts(
              rt,
              page,
              frame,
              true,
              artifactsCell.value,
              endFailure.hookContext
            )
            attachArtifactsToPlayError(endFailure.playError, savedArtifacts, site)
            const hookContext: Runtime.FailureHookContext = Option.isSome(savedArtifacts)
              ? { ...endFailure.hookContext, artifacts: savedArtifacts }
              : endFailure.hookContext
            yield* rt.runFailureHooks(hookContext, page, rootTimeoutCell.value, endFailure.playError)
            return yield* Effect.die(endFailure.playError)
          }
          yield* rt.network.releaseAll
          yield* captureArtifacts(rt, page, frame, false, artifactsCell.value)
          return
        }

        if (Cause.hasInterruptsOnly(exit.cause)) {
          yield* rt.network.releaseAll
          return
        }

        const squashed = Cause.squash(exit.cause)
        const last = rt.getLastFailure()
        const isLastFailure = last !== undefined && last.playError === squashed
        let hookContext: Runtime.FailureHookContext
        if (isLastFailure) {
          hookContext = last.hookContext
        } else {
          const pageUrl = yield* readPageUrl(page)
          hookContext = {
            stepIndex: rt.nextStepIndex(),
            stepLabel: "test body",
            pageUrl,
            transcript: rt.getTranscript(),
            ...snapshotDiagnostics(rt),
            artifacts: Option.none(),
            error: squashed
          }
        }
        const hookTimeout = isLastFailure ? last.activeTimeout : rootTimeoutCell.value

        yield* rt.network.releaseAll
        const useLastTarget = isLastFailure && !rt.isPageClosed(last.page)
        const capturePage = useLastTarget ? last.page : page
        const captureFrame = useLastTarget ? last.frame : frame
        if (activeHooks !== undefined) {
          yield* activeHooks.onPlayFailure(hookContext, capturePage).pipe(
            Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
          )
        }
        const savedArtifacts = yield* captureArtifacts(
          rt,
          capturePage,
          captureFrame,
          true,
          artifactsCell.value,
          hookContext
        )
        if (Option.isSome(savedArtifacts)) {
          if (isLastFailure && errorFactory.is(last.playError)) {
            attachArtifactsToPlayError(last.playError, savedArtifacts, last.site)
          }
          hookContext = { ...hookContext, artifacts: savedArtifacts }
        }
        yield* rt.runFailureHooks(hookContext, page, hookTimeout, squashed)
      }))

    const cursor = makeCursor(rt, page, frame, rootTimeoutCell, artifactsCell, undefined, errorFactory)

    if (hasSetupOptions(options)) {
      yield* cursor.given(options).pipe(
        Effect.mapError((err) => Runtime.pinStack(err, site))
      )
    }

    return cursor
  })

/** @internal */
export const makePlay = <RRoutes, RDialogs, RFailure>(
  page: Page.Page,
  caller: Function | Error,
  errorFactory: PlayErrorFactory,
  options?: Play.PlayOptions<RRoutes, RDialogs, RFailure> | undefined
): Effect.Effect<
  Play.Play,
  Play.PlayError,
  Scope.Scope | RRoutes | RDialogs | RFailure
> => {
  const site = caller instanceof Error ? caller : Runtime.callSite(caller)
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const playScope = yield* Scope.Scope
      const frame = page.mainFrame
      const childScope = yield* Scope.fork(playScope)
      const initExit = yield* Effect.exit(
        restore(initPlayOnPage(childScope, page, frame, site, errorFactory, options))
      )
      if (Exit.isFailure(initExit)) {
        yield* Scope.close(childScope, initExit)
        return yield* Effect.failCause(initExit.cause)
      }
      return initExit.value
    })
  )
}

/** @internal */
export const openPlay = <RRoutes, RDialogs, RFailure>(
  pool: BrowserPool.BrowserPool,
  caller: Function | Error,
  errorFactory: PlayErrorFactory,
  options?:
    | (Play.PlayOptions<RRoutes, RDialogs, RFailure> & { readonly context?: BrowserContext.ContextOptions | undefined })
    | undefined
): Effect.Effect<
  Play.Play,
  Play.PlayError,
  Scope.Scope | RRoutes | RDialogs | RFailure
> => {
  const site = caller instanceof Error ? caller : Runtime.callSite(caller)
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const playScope = yield* Scope.Scope
      const childScope = yield* Scope.fork(playScope)
      const setupExit = yield* Effect.exit(
        restore(
          Effect.gen(function*() {
            const openContext: BrowserContext.ContextOptions | undefined = options?.viewport !== undefined
              ? { ...options.context, viewport: options.viewport }
              : options?.context
            const page = yield* pool.newPage(openContext).pipe(
              Scope.provide(childScope),
              Effect.mapError((err) =>
                Runtime.pinStack(
                  errorFactory.make({
                    stepIndex: 0,
                    stepLabel: "play initialization",
                    transcript: [],
                    pendingRequests: [],
                    pageErrors: [],
                    consoleErrors: [],
                    cause: err
                  }),
                  site
                )
              )
            )
            const frame = page.mainFrame
            const setupOptions: Play.PlayOptions<RRoutes, RDialogs, RFailure> | undefined = options !== undefined
              ? (({ context: _context, viewport: _viewport, ...rest }) =>
                rest as Play.PlayOptions<RRoutes, RDialogs, RFailure>)(options)
              : undefined
            return yield* initPlayOnPage(childScope, page, frame, site, errorFactory, setupOptions)
          })
        )
      )
      if (Exit.isFailure(setupExit)) {
        yield* Scope.close(childScope, setupExit)
        return yield* Effect.failCause(setupExit.cause)
      }
      return setupExit.value
    })
  )
}
