import * as Arbitrary from "effect/Arbitrary"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as References from "effect/References"
import * as Scope from "effect/Scope"
import type * as Supervisor from "effect/Supervisor"
import * as EffectAssert from "effect/testing/Assert"
import type * as TestClock from "effect/testing/TestClock"
import * as Page from "../../Page.ts"
import type * as AppServer from "../AppServer.ts"
import * as Play from "../Play.ts"
import * as Reporter from "../Reporter.ts"
import type * as Spec from "../Spec.ts"
import * as Classify from "./classify.ts"
import * as Planner from "./planner.ts"
import * as Runtime from "./runtime.ts"
import * as Stores from "./stores.ts"

const DEADLOCK_POLL_INTERVAL_MS = 40
const DEADLOCK_CONFIRM_DELAY_MS = 60
const DIAGNOSTIC_PROBE_MAX_MS = 2000
const textEncoder = new TextEncoder()

const sanitizePathSegment = (value: string): string => {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64)
  if (cleaned.length === 0 || cleaned === "." || cleaned === ".." || /^\.+$/.test(cleaned)) {
    return "item"
  }
  return cleaned
}

const joinFsPath = (...parts: ReadonlyArray<string>): string =>
  parts.filter((p) => p.length > 0).join("/").replace(/\/+/g, "/")

const compileArbitraryInput = (input: Spec.PropInput): Arbitrary.Arbitrary<unknown> =>
  Arbitrary.isArbitrary(input) ? input : Arbitrary.schema(input)

/** @internal */
export interface AttemptOutcome {
  readonly status: Reporter.TestResult["status"]
  readonly failure?: Reporter.TestFailure | undefined
  readonly steps: Array<Reporter.StepNode>
  readonly artifacts: Array<Reporter.ArtifactRef>
  readonly annotations?: Readonly<Record<string, string>> | undefined
  readonly notes?: ReadonlyArray<Reporter.TestNote> | undefined
  readonly ariaSnapshot?: string | undefined
  readonly assertionCount: number
}

/** @internal */
export interface ExecuteAttemptParams {
  readonly planned: Planner.PlannedTest
  readonly attemptNumber: number
  readonly stores: Stores.TierStoreBundle
  readonly getOuterScopes: () => ReadonlyArray<Scope.Scope>
  readonly buildEnv: Omit<Stores.FixtureBuildEnv, "onAppServer">
  readonly artifactsRoot: string | undefined
  readonly cliSeed: number | undefined
  readonly cliReplay: string | undefined
  readonly teardownMs: number
  readonly onSecondaryTeardownFailure: (failure: Reporter.TestFailure) => void
}

const appendDedupSuffix = (name: string, index: number): string => {
  const dot = name.lastIndexOf(".")
  if (dot > 0 && dot < name.length - 1) {
    return `${name.slice(0, dot)}-${index}${name.slice(dot)}`
  }
  return `${name}-${index}`
}

const makeWriteArtifact = (
  artifactsRoot: string | undefined,
  planned: Planner.PlannedTest,
  attemptNumber: number,
  artifacts: Array<Reporter.ArtifactRef>
) => {
  const usedDiskNames = new Set<string>()
  const usedRefNames = new Set<string>()

  const allocateArtifactNames = (
    rawName: string
  ): { readonly refName: string; readonly diskName: string } => {
    const trimmed = rawName.trim()
    const baseRef = trimmed.length > 0 ? trimmed : "attachment"
    const baseDisk = sanitizePathSegment(baseRef)
    let refName = baseRef
    let diskName = baseDisk
    let suffix = 2
    while (usedDiskNames.has(diskName) || usedRefNames.has(refName)) {
      refName = appendDedupSuffix(baseRef, suffix)
      diskName = sanitizePathSegment(appendDedupSuffix(baseDisk, suffix))
      suffix += 1
    }
    usedDiskNames.add(diskName)
    usedRefNames.add(refName)
    return { refName, diskName }
  }

  return Effect.fnUntraced(function*(
    name: string,
    mediaType: string,
    data: Uint8Array | string
  ): Effect.fn.Return<void, never, Reporter.TestReporter> {
    const { diskName, refName } = allocateArtifactNames(name)
    const bytes = Predicate.isString(data) ? textEncoder.encode(data) : data
    const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem)
    const reporter = yield* Reporter.TestReporter
    let writtenPath: string | undefined = undefined
    if (artifactsRoot !== undefined && Option.isSome(fsOption)) {
      const fs = fsOption.value
      const dir = joinFsPath(
        artifactsRoot,
        ...planned.path.map(sanitizePathSegment),
        sanitizePathSegment(planned.id),
        `attempt-${attemptNumber}`
      )
      const filePath = joinFsPath(dir, diskName)
      const mkExit = yield* Effect.exit(fs.makeDirectory(dir, { recursive: true }))
      if (Exit.isFailure(mkExit)) {
        if (Cause.hasInterruptsOnly(mkExit.cause)) {
          return yield* Effect.failCause(mkExit.cause as Cause.Cause<never>)
        }
        yield* Effect.logWarning(`Failed to create artifact directory "${dir}"`, mkExit.cause)
      } else {
        const writeExit = yield* Effect.exit(fs.writeFile(filePath, bytes))
        if (Exit.isFailure(writeExit)) {
          if (Cause.hasInterruptsOnly(writeExit.cause)) {
            return yield* Effect.failCause(writeExit.cause as Cause.Cause<never>)
          }
          yield* Effect.logWarning(`Failed to write artifact "${filePath}"`, writeExit.cause)
        } else {
          writtenPath = filePath
        }
      }
    }
    const ref: Reporter.ArtifactRef = {
      name: refName,
      mediaType,
      ...(writtenPath !== undefined ? { path: writtenPath } : {}),
      bytes: bytes.byteLength
    }
    artifacts.push(ref)
    if (reporter.onArtifact !== undefined) {
      const onArtifact = reporter.onArtifact
      yield* Effect.suspend(() =>
        onArtifact({
          testId: planned.id,
          attempt: attemptNumber,
          artifact: ref,
          data: bytes
        })
      ).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning(`Reporter onArtifact hook failed for "${refName}"`, cause)
        )
      )
    }
  })
}

const collectServerLogs = Effect.fnUntraced(function*(
  appServers: ReadonlyArray<AppServer.AppServer["Service"]>
): Effect.fn.Return<Array<string>> {
  const serverLogs: Array<string> = []
  for (const srv of appServers) {
    const logs = yield* srv.recentLogs.pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () => Effect.succeed([] as ReadonlyArray<string>)
      )
    )
    for (const line of logs) serverLogs.push(line)
  }
  return serverLogs
})

const captureServerLogsArtifact = Effect.fnUntraced(function*(
  prefix: string,
  appServers: ReadonlyArray<AppServer.AppServer["Service"]>,
  writeArtifact: (
    name: string,
    mediaType: string,
    data: Uint8Array | string
  ) => Effect.Effect<void, never, Reporter.TestReporter>
) {
  if (appServers.length === 0) return
  const serverLogs = yield* collectServerLogs(appServers)
  if (serverLogs.length > 0) {
    yield* writeArtifact(`${prefix}-server-logs.txt`, "text/plain", serverLogs.join("\n"))
  }
})

const capturePageDiagnostics = Effect.fnUntraced(function*(
  page: Page.Page,
  prefix: string,
  diagnosticsPayload: Record<string, unknown>,
  appServers: ReadonlyArray<AppServer.AppServer["Service"]>,
  probeBudgetMs: number,
  writeArtifact: (
    name: string,
    mediaType: string,
    data: Uint8Array | string
  ) => Effect.Effect<void, never, Reporter.TestReporter>
): Effect.fn.Return<string | undefined, never, Reporter.TestReporter> {
  const liveClock = yield* Runtime.getRunnerLiveClock
  const boundedBudget = Duration.millis(Math.max(50, probeBudgetMs))
  const runProbe = <A, E>(probe: Effect.Effect<A, E>) =>
    Effect.exit(
      Effect.raceFirst(
        Effect.map(probe, Option.some),
        Effect.as(liveClock.sleep(boundedBudget), Option.none<A>())
      )
    )

  const [shotExit, domExit, ariaExit] = yield* Effect.all(
    [
      runProbe(page.screenshot()),
      runProbe(page.content),
      runProbe(page.ariaSnapshot())
    ],
    { concurrency: "unbounded" }
  )

  for (const exit of [shotExit, domExit, ariaExit] as ReadonlyArray<Exit.Exit<unknown, unknown>>) {
    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
    }
  }

  let screenshotTimedOut = false
  if (Exit.isSuccess(shotExit)) {
    if (Option.isSome(shotExit.value) && shotExit.value.value instanceof Uint8Array) {
      yield* writeArtifact(`${prefix}-screenshot.png`, "image/png", shotExit.value.value)
    } else if (Option.isNone(shotExit.value)) {
      screenshotTimedOut = true
    }
  }

  let domTimedOut = false
  if (Exit.isSuccess(domExit)) {
    if (Option.isSome(domExit.value) && Predicate.isString(domExit.value.value)) {
      yield* writeArtifact(`${prefix}-dom.html`, "text/html", domExit.value.value)
    } else if (Option.isNone(domExit.value)) {
      domTimedOut = true
    }
  }

  let ariaTimedOut = false
  let ariaSnapshot: string | undefined = undefined
  if (Exit.isSuccess(ariaExit)) {
    if (Option.isSome(ariaExit.value) && Predicate.isString(ariaExit.value.value)) {
      const trimmed = ariaExit.value.value.trimEnd()
      if (trimmed.length > 0) {
        ariaSnapshot = trimmed
        yield* writeArtifact(`${prefix}-aria.txt`, "text/plain", trimmed)
      }
    } else if (Option.isNone(ariaExit.value)) {
      ariaTimedOut = true
    }
  }

  const serverLogs = yield* collectServerLogs(appServers)
  const payload = {
    ...diagnosticsPayload,
    ...(ariaSnapshot !== undefined ? { ariaSnapshot } : {}),
    ...(screenshotTimedOut ? { screenshotTimedOut: true } : {}),
    ...(domTimedOut ? { domTimedOut: true } : {}),
    ...(ariaTimedOut ? { ariaSnapshotTimedOut: true } : {}),
    ...(serverLogs.length > 0 ? { serverLogs } : {})
  }
  yield* writeArtifact(`${prefix}-diagnostics.json`, "application/json", JSON.stringify(payload, null, 2))
  return ariaSnapshot
})

interface AnnotationScope {
  readonly parent: AnnotationScope | undefined
  readonly entries: Map<string, string>
  overflowCount: number
  finished: boolean
}

interface PendingAttachment {
  readonly name: string
  readonly mediaType: string
  readonly data: Uint8Array | string
}

interface FailureContextSnapshot {
  readonly scope: AnnotationScope | undefined
  readonly entries: Map<string, string>
  readonly overflowCount: number
  readonly logAnnotations: Map<string, string>
}

interface ContextBucket {
  readonly baseAnnotations: Map<string, string>
  baseOverflowCount: number
  readonly capturedLogAnnotations: Map<string, string>
  readonly notes: Array<Reporter.TestNote>
  readonly pendingAttachments: Array<PendingAttachment>
  readonly inFlightScopes: Set<AnnotationScope>
  failureSnapshot: FailureContextSnapshot | undefined
}

const makeContextBucket = (): ContextBucket => ({
  baseAnnotations: new Map(),
  baseOverflowCount: 0,
  capturedLogAnnotations: new Map(),
  notes: [],
  pendingAttachments: [],
  inFlightScopes: new Set(),
  failureSnapshot: undefined
})

const isScopeDescendant = (
  candidate: AnnotationScope | undefined,
  ancestor: AnnotationScope
): boolean => {
  let cursor = candidate
  while (cursor !== undefined) {
    if (cursor === ancestor) return true
    cursor = cursor.parent
  }
  return false
}

const flattenAnnotationChain = (
  scope: AnnotationScope
): { readonly entries: Map<string, string>; readonly overflowCount: number } => {
  const chain: Array<AnnotationScope> = []
  let cursor: AnnotationScope | undefined = scope
  while (cursor !== undefined) {
    chain.push(cursor)
    cursor = cursor.parent
  }
  const entries = new Map<string, string>()
  let overflowCount = 0
  for (let i = chain.length - 1; i >= 0; i--) {
    const item = chain[i]!
    overflowCount += item.overflowCount
    for (const [k, v] of item.entries) {
      if (entries.has(k) || entries.size < Runtime.MAX_ANNOTATIONS) {
        entries.set(k, v)
      } else {
        overflowCount += 1
      }
    }
  }
  return { entries, overflowCount }
}

const runPropertyBody = Effect.fnUntraced(function*(
  planned: Planner.PlannedTest,
  cliSeed: number | undefined,
  cliReplay: string | undefined,
  createIterationContext: () => {
    readonly bucket: ContextBucket
    readonly hooks: Runtime.RunnerHooks
  },
  onActiveIteration: (bucket: ContextBucket | undefined) => void,
  onFalsifiedIteration: (bucket: ContextBucket) => void
): Effect.fn.Return<void, unknown, unknown> {
  const compiled = (planned.propInputs ?? []).map(compileArbitraryInput)
  const combined = Arbitrary.all(compiled)
  const propOpts = planned.propOptions
  const replay = cliReplay ?? propOpts?.replay
  const checkOptions: Arbitrary.CheckOptions = {
    ...(propOpts?.runs !== undefined ? { runs: propOpts.runs } : {}),
    ...(propOpts?.seed !== undefined
      ? { seed: propOpts.seed }
      : cliSeed !== undefined
      ? { seed: cliSeed }
      : {}),
    ...(propOpts?.maxShrinks !== undefined ? { maxShrinks: propOpts.maxShrinks } : {}),
    ...(propOpts?.maxDiscards !== undefined ? { maxDiscards: propOpts.maxDiscards } : {}),
    ...(propOpts?.size !== undefined ? { size: propOpts.size } : {}),
    ...(replay !== undefined ? { replay } : {})
  }

  let lastFailingBucket: ContextBucket | undefined = undefined

  const result = yield* Arbitrary.checkEffect(
    combined,
    (values) =>
      Effect.suspend(() => {
        const iter = createIterationContext()
        onActiveIteration(iter.bucket)
        return Effect.scoped(
          Effect.suspend(() => planned.propRun!(values)).pipe(
            Effect.onExit(() =>
              Effect.withFiber<void>((fiber) => {
                const logAnns = fiber.getRef(References.CurrentLogAnnotations)
                const entries = Object.entries(logAnns)
                if (entries.length > 0) {
                  Runtime.writeFormattedAnnotations(iter.bucket.capturedLogAnnotations, entries)
                }
                return Effect.void
              })
            )
          )
        ).pipe(
          Effect.provideService(Runtime.RunnerHooksRef, iter.hooks),
          Effect.catchDefect((defect) =>
            defect instanceof EffectAssert.AssertionError
              ? Effect.fail(defect)
              : Effect.die(defect)
          ),
          Effect.tapCause((cause) => {
            if (!Cause.hasInterruptsOnly(cause)) {
              lastFailingBucket = iter.bucket
            }
            return Effect.void
          }),
          Effect.ensuring(Effect.sync(() => onActiveIteration(undefined))),
          Effect.as(true)
        )
      }),
    checkOptions
  )

  if (result._tag === "Falsified") {
    if (lastFailingBucket !== undefined) {
      onFalsifiedIteration(lastFailingBucket)
    }
    return yield* new Classify.PropertyFalsifiedError({
      runs: result.runs,
      shrinks: result.shrinks,
      replay: result.replay,
      message: Arbitrary.formatCheckFailure(result) ?? "Property falsified"
    })
  }
  if (result._tag === "Exhausted") {
    return yield* new Classify.PropertyFalsifiedError({
      runs: result.runs,
      shrinks: 0,
      message: Arbitrary.formatCheckFailure(result) ?? "Property exhausted max discards"
    })
  }
  if (result._tag === "ReplayMismatch") {
    return yield* new Classify.PropertyFalsifiedError({
      runs: 0,
      shrinks: 0,
      message: Arbitrary.formatCheckFailure(result) ?? "Property replay mismatch"
    })
  }
})

/** @internal */
export const executeAttempt = Effect.fnUntraced(function*(
  params: ExecuteAttemptParams
): Effect.fn.Return<AttemptOutcome, never, Reporter.TestReporter> {
  const {
    artifactsRoot,
    attemptNumber,
    buildEnv: baseBuildEnv,
    cliReplay,
    cliSeed,
    getOuterScopes,
    onSecondaryTeardownFailure,
    planned,
    stores,
    teardownMs
  } = params
  const liveClock = yield* Runtime.getRunnerLiveClock
  const runnerContext = yield* Effect.context<Reporter.TestReporter>()
  const diagnosticsContext = runnerContext.pipe(
    Context.add(Clock.Clock, liveClock),
    Context.add(Runtime.RunnerLiveClock, liveClock)
  )

  const attemptStartMs = liveClock.currentTimeMillisUnsafe()
  const rootSteps: Array<Reporter.StepNode> = []
  const artifacts: Array<Reporter.ArtifactRef> = []
  const fixtureAnnotations = new Map<string, string>()
  const appliedFixtureAnnotationKeys = new Set<string>()
  let fixtureOverflowCount = 0
  const attemptCtx = makeContextBucket()

  const captureLogAnnotationsRecord = (
    target: Map<string, string>,
    record: Readonly<Record<string, unknown>>
  ): void => {
    const entries = Object.entries(record)
    if (entries.length === 0) return
    Runtime.writeFormattedAnnotations(target, entries)
  }

  const captureInFlightAnnotationScopes = (ctx: ContextBucket): void => {
    if (ctx.inFlightScopes.size === 0) return
    const merged = new Map<string, string>()
    let overflowCount = 0
    for (const scope of ctx.inFlightScopes) {
      if (scope.finished) continue
      const flat = flattenAnnotationChain(scope)
      overflowCount += flat.overflowCount
      for (const [k, v] of flat.entries) {
        if (merged.has(k) || merged.size < Runtime.MAX_ANNOTATIONS) {
          merged.set(k, v)
        } else {
          overflowCount += 1
        }
      }
    }
    if (merged.size > 0 || overflowCount > 0) {
      ctx.failureSnapshot = {
        scope: undefined,
        entries: merged,
        overflowCount,
        logAnnotations: new Map()
      }
    }
  }

  const commitPropertyBucket = (iter: ContextBucket): void => {
    attemptCtx.baseOverflowCount += iter.baseOverflowCount
    for (const [k, v] of iter.capturedLogAnnotations) {
      if (
        attemptCtx.capturedLogAnnotations.has(k) || attemptCtx.capturedLogAnnotations.size < Runtime.MAX_ANNOTATIONS
      ) {
        attemptCtx.capturedLogAnnotations.set(k, v)
      }
    }
    for (const [k, v] of iter.baseAnnotations) {
      if (attemptCtx.baseAnnotations.has(k) || attemptCtx.baseAnnotations.size < Runtime.MAX_ANNOTATIONS) {
        attemptCtx.baseAnnotations.set(k, v)
      } else {
        attemptCtx.baseOverflowCount += 1
      }
    }
    if (iter.failureSnapshot !== undefined) {
      attemptCtx.failureSnapshot = iter.failureSnapshot
    }
    for (const note of iter.notes) {
      attemptCtx.notes.push(note)
      if (attemptCtx.notes.length > Runtime.MAX_NOTES) {
        attemptCtx.notes.shift()
      }
    }
    for (const att of iter.pendingAttachments) {
      if (attemptCtx.pendingAttachments.length >= Runtime.MAX_PENDING_ATTACHMENTS) break
      attemptCtx.pendingAttachments.push(att)
    }
  }

  const buildFinalAnnotations = (failed: boolean): Readonly<Record<string, string>> | undefined => {
    const merged = new Map<string, string>()
    let extraOverflow = fixtureOverflowCount + attemptCtx.baseOverflowCount
    const mergeMap = (src: ReadonlyMap<string, string>): void => {
      for (const [k, v] of src) {
        if (merged.has(k) || merged.size < Runtime.MAX_ANNOTATIONS) {
          merged.set(k, v)
        } else {
          extraOverflow += 1
        }
      }
    }
    mergeMap(fixtureAnnotations)
    mergeMap(attemptCtx.capturedLogAnnotations)
    if (failed && attemptCtx.failureSnapshot !== undefined) {
      mergeMap(attemptCtx.failureSnapshot.logAnnotations)
    }
    mergeMap(attemptCtx.baseAnnotations)
    if (failed) {
      if (attemptCtx.failureSnapshot !== undefined) {
        extraOverflow += attemptCtx.failureSnapshot.overflowCount
        mergeMap(attemptCtx.failureSnapshot.entries)
      } else if (attemptCtx.inFlightScopes.size > 0) {
        for (const scope of attemptCtx.inFlightScopes) {
          if (scope.finished) continue
          const flat = flattenAnnotationChain(scope)
          extraOverflow += flat.overflowCount
          mergeMap(flat.entries)
        }
      }
    }
    if (merged.size === 0) return undefined
    const out = Runtime.toSafeRecord(merged)
    if (extraOverflow > 0) {
      Object.defineProperty(out, "…", {
        value: `${extraOverflow} more annotation${extraOverflow === 1 ? "" : "s"} omitted`,
        writable: true,
        enumerable: true,
        configurable: true
      })
    }
    return out
  }

  let assertionCount = 0
  let nextOpId = 0
  const pendingOps = new Map<
    number,
    { readonly kind: "play-step"; readonly label: string; readonly callSite: string }
  >()
  interface InFlightStep {
    readonly kind: Runtime.RunnerStepKind
    label: string
    readonly startMs: number
    readonly callSite: string | undefined
    readonly bucket: Array<Reporter.StepNode>
    readonly children: Array<Reporter.StepNode>
    finished: boolean
  }
  const inFlightSteps = new Set<InFlightStep>()
  const collectActiveStepLabels = (): ReadonlyArray<string> | undefined => {
    if (inFlightSteps.size === 0) return undefined
    const seen = new Set<string>()
    const labels: Array<string> = []
    for (const entry of inFlightSteps) {
      if (!seen.has(entry.label)) {
        seen.add(entry.label)
        labels.push(entry.label)
      }
    }
    return labels.length > 0 ? labels : undefined
  }
  const flushRemainingInFlightSteps = (atMs: number): void => {
    if (inFlightSteps.size === 0) return
    const remaining = Array.from(inFlightSteps)
    for (const entry of remaining) {
      if (entry.finished) continue
      entry.finished = true
      inFlightSteps.delete(entry)
      entry.bucket.push({
        kind: entry.kind,
        label: entry.label,
        status: "interrupted",
        durationMs: Math.max(0, atMs - entry.startMs),
        ...(entry.callSite !== undefined ? { callSite: entry.callSite } : {}),
        children: entry.children
      })
    }
  }
  const appServerSet = new Set<AppServer.AppServer["Service"]>()
  const serverCrashDeferred = Deferred.makeUnsafe<AppServer.ServerStartupError>()
  const crashWatchScope = Scope.makeUnsafe()

  const buildEnv: Stores.FixtureBuildEnv = {
    ...baseBuildEnv,
    onAppServer: (server) =>
      Effect.suspend(() => {
        if (appServerSet.has(server)) return Effect.void
        appServerSet.add(server)
        return Effect.interruptible(
          Effect.raceFirst(
            Effect.map(server.awaitCrash, (err) => ({ _tag: "Crash" as const, err })),
            Effect.yieldNow.pipe(Effect.as({ _tag: "Alive" as const }))
          )
        ).pipe(
          Effect.flatMap((check) =>
            check._tag === "Crash"
              ? Deferred.succeed(serverCrashDeferred, check.err).pipe(Effect.andThen(Effect.yieldNow))
              : Effect.interruptible(server.awaitCrash).pipe(
                Effect.flatMap((err) => Deferred.succeed(serverCrashDeferred, err)),
                Effect.asVoid,
                Effect.forkIn(crashWatchScope),
                Effect.asVoid
              )
          )
        )
      })
  }

  const writeArtifact = makeWriteArtifact(artifactsRoot, planned, attemptNumber, artifacts)
  const flushPendingAttachments = Effect.fnUntraced(function*(failed: boolean) {
    if (attemptCtx.pendingAttachments.length === 0) return
    if (failed ? !shouldCaptureOnFailure() : planned.config.artifacts !== "always") return
    const items = attemptCtx.pendingAttachments.splice(0)
    for (const item of items) {
      yield* writeArtifact(item.name, item.mediaType, item.data)
    }
  })
  const probeBudgetMs = Math.min(
    DIAGNOSTIC_PROBE_MAX_MS,
    Math.max(Math.min(250, Math.floor(teardownMs / 2)), Math.floor(teardownMs / 3))
  )
  let diagnosticsCaptured = false
  let capturedAriaSnapshot: string | undefined = undefined
  let abortedActiveSteps: ReadonlyArray<string> | undefined = undefined

  const shouldCaptureOnFailure = (): boolean => {
    const policy = planned.config.artifacts
    return policy === "always" ||
      policy === "on-failure" ||
      (policy === "on-retry" && attemptNumber > 1)
  }

  // Fiber-local scoped RunnerHooks: every concurrent `Spec.step` and `Spec.withAnnotations`
  // receives its own bucket / annotation overlay via `Effect.provideService(RunnerHooksRef, ...)`
  // with zero shared mutable stack.
  const makeScopedHooks = (
    bucket: Array<Reporter.StepNode>,
    ctxBucket: ContextBucket,
    annotationScope?: AnnotationScope | undefined
  ): Runtime.RunnerHooks => {
    const recordFailureSnapshot = (
      scope: AnnotationScope | undefined,
      logRecord: Readonly<Record<string, unknown>>
    ): void => {
      if (
        scope !== undefined &&
        ctxBucket.failureSnapshot !== undefined &&
        isScopeDescendant(ctxBucket.failureSnapshot.scope, scope)
      ) {
        return
      }
      const flat = scope !== undefined
        ? flattenAnnotationChain(scope)
        : { entries: new Map<string, string>(), overflowCount: 0 }
      const logAnns = new Map<string, string>()
      captureLogAnnotationsRecord(logAnns, logRecord)
      if (flat.entries.size === 0 && flat.overflowCount === 0 && logAnns.size === 0) {
        return
      }
      ctxBucket.failureSnapshot = {
        scope,
        entries: flat.entries,
        overflowCount: flat.overflowCount,
        logAnnotations: logAnns
      }
    }

    const hooks: Runtime.RunnerHooks = {
      withStep: <A, E, R>(
        meta: { readonly kind: Runtime.RunnerStepKind; readonly label: string; readonly callSite?: string | undefined },
        effect: Effect.Effect<A, E, R>
      ): Effect.Effect<A, E, R> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            const children: Array<Reporter.StepNode> = []
            const childHooks = makeScopedHooks(children, ctxBucket, annotationScope)
            const entry: InFlightStep = {
              kind: meta.kind,
              label: meta.label,
              startMs: liveClock.currentTimeMillisUnsafe(),
              callSite: meta.callSite,
              bucket,
              children,
              finished: false
            }
            inFlightSteps.add(entry)
            return Effect.provideService(restore(effect), Runtime.RunnerHooksRef, childHooks).pipe(
              Effect.onExit((exit) =>
                Effect.withFiber<void>((fiber) => {
                  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                    recordFailureSnapshot(annotationScope, fiber.getRef(References.CurrentLogAnnotations))
                  }
                  if (entry.finished) return Effect.void
                  entry.finished = true
                  inFlightSteps.delete(entry)
                  const durationMs = Math.max(0, liveClock.currentTimeMillisUnsafe() - entry.startMs)
                  const status: Reporter.StepNode["status"] = Exit.isSuccess(exit)
                    ? "passed"
                    : Cause.hasInterruptsOnly(exit.cause)
                    ? "interrupted"
                    : "failed"
                  bucket.push({
                    kind: entry.kind,
                    label: entry.label,
                    status,
                    durationMs,
                    ...(entry.callSite !== undefined ? { callSite: entry.callSite } : {}),
                    children
                  })
                  return Effect.void
                })
              )
            )
          })
        ),
      beginPlayStep: (label, callSite) => {
        const entry: InFlightStep = {
          kind: "play",
          label,
          startMs: liveClock.currentTimeMillisUnsafe(),
          callSite,
          bucket,
          children: [],
          finished: false
        }
        inFlightSteps.add(entry)
        return {
          setLabel: (nextLabel) => {
            if (!entry.finished) {
              entry.label = nextLabel
            }
          },
          finish: (status, finalLabel, durationMs) => {
            if (entry.finished) return
            entry.finished = true
            inFlightSteps.delete(entry)
            const resolvedLabel = finalLabel ?? entry.label
            const resolvedDurationMs = durationMs !== undefined
              ? Math.max(0, durationMs)
              : Math.max(0, liveClock.currentTimeMillisUnsafe() - entry.startMs)
            bucket.push({
              kind: "play",
              label: resolvedLabel,
              status,
              durationMs: resolvedDurationMs,
              ...(entry.callSite !== undefined ? { callSite: entry.callSite } : {}),
              children: []
            })
          },
          cancel: () => {
            if (entry.finished) return
            entry.finished = true
            inFlightSteps.delete(entry)
          }
        }
      },
      onPlayStep: (record, callSite) => {
        bucket.push({
          kind: "play",
          label: record.label,
          status: record.status,
          durationMs: record.durationMs,
          ...(callSite !== undefined ? { callSite } : {}),
          children: []
        })
      },
      trackPendingOp: (kind, label, callSite) => {
        const id = ++nextOpId
        pendingOps.set(id, { kind, label, callSite })
        return id
      },
      settlePendingOp: (id) => {
        pendingOps.delete(id)
      },
      recordCheck: () => {
        assertionCount += 1
      },
      annotate: (entries) => {
        if (annotationScope !== undefined) {
          Runtime.writeFormattedAnnotations(annotationScope.entries, entries, () => {
            annotationScope.overflowCount += 1
          })
        } else {
          Runtime.writeFormattedAnnotations(ctxBucket.baseAnnotations, entries, () => {
            ctxBucket.baseOverflowCount += 1
          })
        }
      },
      withAnnotations: <A, E, R>(
        entries: ReadonlyArray<readonly [key: string, value: unknown]>,
        effect: Effect.Effect<A, E, R>
      ): Effect.Effect<A, E, R> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.suspend(() => {
            const childScope: AnnotationScope = {
              parent: annotationScope,
              entries: new Map(),
              overflowCount: 0,
              finished: false
            }
            Runtime.writeFormattedAnnotations(childScope.entries, entries, () => {
              childScope.overflowCount += 1
            })
            const rawRecord = Runtime.toSafeRecord(entries)
            const childHooks = makeScopedHooks(bucket, ctxBucket, childScope)
            ctxBucket.inFlightScopes.add(childScope)
            return Effect.provideService(
              Effect.annotateLogs(restore(effect), rawRecord),
              Runtime.RunnerHooksRef,
              childHooks
            ).pipe(
              Effect.onExit((exit) =>
                Effect.withFiber<void>((fiber) => {
                  childScope.finished = true
                  ctxBucket.inFlightScopes.delete(childScope)
                  if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                    recordFailureSnapshot(childScope, fiber.getRef(References.CurrentLogAnnotations))
                  }
                  return Effect.void
                })
              )
            )
          })
        ),
      commitActiveScope: () => {
        if (annotationScope === undefined) return
        const flat = flattenAnnotationChain(annotationScope)
        ctxBucket.baseOverflowCount += flat.overflowCount
        for (const [k, v] of flat.entries) {
          if (ctxBucket.baseAnnotations.has(k) || ctxBucket.baseAnnotations.size < Runtime.MAX_ANNOTATIONS) {
            ctxBucket.baseAnnotations.set(k, v)
          } else {
            ctxBucket.baseOverflowCount += 1
          }
        }
      },
      note: (message, data, hasData) => {
        const sanitized = Runtime.sanitizeNoteMessage(message)
        const formattedData = hasData ? Runtime.formatDiagnosticValue(data) : undefined
        const entry: Reporter.TestNote = {
          atMs: Math.max(0, liveClock.currentTimeMillisUnsafe() - attemptStartMs),
          message: sanitized,
          ...(formattedData !== undefined ? { data: formattedData } : {})
        }
        ctxBucket.notes.push(entry)
        if (ctxBucket.notes.length > Runtime.MAX_NOTES) {
          ctxBucket.notes.shift()
        }
      },
      attach: (name, data, mediaType) => {
        if (
          planned.config.artifacts === "off" ||
          ctxBucket.pendingAttachments.length >= Runtime.MAX_PENDING_ATTACHMENTS
        ) {
          return
        }
        const formatted = Runtime.formatAttachmentPayload(data, mediaType)
        ctxBucket.pendingAttachments.push({
          name,
          mediaType: formatted.mediaType,
          data: formatted.payload
        })
      },
      onPlayFailure: Effect.fnUntraced(function*(ctx, page: Page.Page) {
        if (!shouldCaptureOnFailure() || diagnosticsCaptured) return
        diagnosticsCaptured = true
        const activeSteps = collectActiveStepLabels() ?? abortedActiveSteps
        const currentAnnotations = buildFinalAnnotations(true)
        const aria = yield* capturePageDiagnostics(
          page,
          "failure",
          {
            stepIndex: ctx.stepIndex,
            stepLabel: ctx.stepLabel,
            ...(activeSteps !== undefined && activeSteps.length > 0 ? { activeSteps } : {}),
            ...(currentAnnotations !== undefined ? { annotations: currentAnnotations } : {}),
            ...(attemptCtx.notes.length > 0 ? { notes: [...attemptCtx.notes] } : {}),
            transcript: ctx.transcript,
            pendingRequests: ctx.pendingRequests,
            ...(ctx.failedRequests.length > 0 ? { failedRequests: ctx.failedRequests } : {}),
            pageErrors: ctx.pageErrors,
            consoleErrors: ctx.consoleErrors
          },
          Array.from(appServerSet),
          probeBudgetMs,
          writeArtifact
        ).pipe(
          // Replace context completely so test Clock, mock FileSystem, or test Supervisor never leak into diagnostics
          Effect.updateContext((_: Context.Context<never>) => diagnosticsContext)
        )
        if (aria !== undefined) {
          capturedAriaSnapshot = aria
        }
      })
    }
    return hooks
  }

  const rootHooks = makeScopedHooks(rootSteps, attemptCtx)
  const bodyScope = Scope.makeUnsafe()

  let tierContexts = Stores.emptyTierContexts
  let buildFailure: Reporter.TestFailure | undefined = undefined
  let isBlocked = false
  let bodyScopeClosed = false
  let attemptScopeClosed = false
  let bodyFiberRef: Fiber.Fiber<Exit.Exit<unknown, unknown>, never> | undefined = undefined

  const closeBodyScopeOnce = (exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      if (bodyScopeClosed) return Effect.succeed(undefined)
      bodyScopeClosed = true
      return Stores.closeScopeWithLiveTimeout(bodyScope, exit, teardownMs).pipe(
        Effect.provideService(Runtime.RunnerHooksRef, rootHooks)
      )
    })

  const closeAttemptScopeOnce = (exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      if (attemptScopeClosed) return Effect.succeed(undefined)
      attemptScopeClosed = true
      return Stores.closeScopeWithLiveTimeout(stores.attempt.scope, exit, teardownMs).pipe(
        Effect.provideService(Runtime.RunnerHooksRef, rootHooks)
      )
    })

  const toCrashFailure = (error: AppServer.ServerStartupError): Reporter.TestFailure => ({
    _tag: "FixtureCrashed",
    phase: "execution",
    fixtureId: error.id,
    message: error.message
  })

  const pollCrashedServer: Effect.Effect<Option.Option<AppServer.ServerStartupError>> = Effect.flatMap(
    Deferred.poll(serverCrashDeferred),
    (opt) => Option.isSome(opt) ? Effect.map(opt.value, Option.some) : Effect.succeed(Option.none())
  )

  const attemptWork = Effect.gen(function*() {
    // Build fixtures in lexical outer-to-inner order while partitioning outputs into
    // TierContexts: outer cross-tier provideMerge services remain visible to inner
    // wider-tier consumers, while narrower-tier services never leak into wider tiers.
    for (const entry of planned.fixtures) {
      const preCrash = yield* pollCrashedServer
      if (Option.isSome(preCrash)) {
        buildFailure = toCrashFailure(preCrash.value)
        isBlocked = false
        break
      }
      const buildRace = yield* Effect.raceFirst(
        Effect.map(
          Stores.buildFixtureInStores(
            entry.fixture,
            entry.matrixScopeKey,
            stores,
            tierContexts,
            buildEnv,
            entry.suiteBindingKey,
            entry.suiteBindingKeys
          ).pipe(Effect.provideService(Runtime.RunnerHooksRef, rootHooks)),
          (result) => ({ _tag: "Built" as const, result })
        ),
        Effect.map(
          Deferred.await(serverCrashDeferred),
          (error) => ({ _tag: "Crash" as const, error })
        )
      )
      if (buildRace._tag === "Crash") {
        buildFailure = toCrashFailure(buildRace.error)
        isBlocked = false
        break
      }
      const res = buildRace.result
      if (res.annotations !== undefined) {
        for (const group of res.annotations) {
          if (appliedFixtureAnnotationKeys.has(group.key)) continue
          appliedFixtureAnnotationKeys.add(group.key)
          for (const [k, v] of group.entries) {
            if (fixtureAnnotations.has(k) || fixtureAnnotations.size < Runtime.MAX_ANNOTATIONS) {
              fixtureAnnotations.set(k, v)
            } else {
              fixtureOverflowCount += 1
            }
          }
        }
      }
      if (res.failure !== undefined) {
        buildFailure = res.failure
        isBlocked = res.blocked === true
        break
      }
      tierContexts = Stores.mergeTierContexts(tierContexts, res.tierContexts)
    }

    if (buildFailure === undefined) {
      const postBuildCrash = yield* pollCrashedServer
      if (Option.isSome(postBuildCrash)) {
        buildFailure = toCrashFailure(postBuildCrash.value)
        isBlocked = false
      }
    }

    const serviceContext = Stores.mergeTierContextsUpTo(tierContexts, "attempt")

    if (buildFailure !== undefined) {
      const bodyTd = yield* closeBodyScopeOnce(Exit.fail(buildFailure))
      if (bodyTd !== undefined) onSecondaryTeardownFailure(bodyTd)
      const attemptTd = yield* closeAttemptScopeOnce(Exit.fail(buildFailure))
      if (attemptTd !== undefined) onSecondaryTeardownFailure(attemptTd)
      const allServers = Array.from(appServerSet)
      yield* flushPendingAttachments(true)
      if (
        shouldCaptureOnFailure() &&
        !diagnosticsCaptured &&
        allServers.length > 0 &&
        buildFailure._tag !== "BlockedByFixture"
      ) {
        diagnosticsCaptured = true
        yield* captureServerLogsArtifact("failure", allServers, writeArtifact).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
        )
      }
      const finalAnnotations = buildFinalAnnotations(true)
      return {
        status: (isBlocked ? "blocked" : "failed") as Reporter.TestResult["status"],
        failure: buildFailure,
        steps: rootSteps,
        artifacts,
        ...(finalAnnotations !== undefined ? { annotations: finalAnnotations } : {}),
        ...(attemptCtx.notes.length > 0 ? { notes: [...attemptCtx.notes] } : {}),
        ...(capturedAriaSnapshot !== undefined && capturedAriaSnapshot.length > 0
          ? { ariaSnapshot: capturedAriaSnapshot }
          : {}),
        assertionCount
      }
    }

    const testClockKind = Planner.getTestClockKind(planned.fixtures, buildEnv.overridesById)
    const activeClock = Context.get(serviceContext, Clock.Clock)
    const activeTestClock: TestClock.TestClock | undefined = testClockKind !== "none" &&
        Predicate.hasProperty(activeClock, "stateUnsafe") &&
        Predicate.isFunction(activeClock.stateUnsafe)
      ? (activeClock as TestClock.TestClock)
      : undefined

    const liveFibers = new Set<Fiber.Fiber<unknown, unknown>>()
    const blockedMap = new Map<Fiber.Fiber<unknown, unknown>, unknown>()
    let supervisedRootFiber: Fiber.Fiber<unknown, unknown> | undefined = undefined
    let liveWaitFiberId: string | undefined = undefined
    let fiberActivitySeq = 0

    const supervisor: Supervisor.Supervisor = {
      onStart: (fiber) => {
        fiberActivitySeq += 1
        if (supervisedRootFiber === undefined) {
          supervisedRootFiber = fiber
        }
        liveFibers.add(fiber)
      },
      onEnd: (fiber) => {
        fiberActivitySeq += 1
        liveFibers.delete(fiber)
        blockedMap.delete(fiber)
      },
      onBlock: (fiber, blockedOn) => {
        fiberActivitySeq += 1
        blockedMap.set(fiber, blockedOn)
        if (
          testClockKind === "strict-virtual" &&
          activeTestClock !== undefined &&
          blockedOn === undefined &&
          liveWaitFiberId === undefined &&
          fiber.getRef(Clock.Clock) === activeTestClock
        ) {
          liveWaitFiberId = String(fiber.id)
        }
      },
      onUnblock: (fiber) => {
        fiberActivitySeq += 1
        blockedMap.delete(fiber)
      }
    }

    const fullContext = Context.merge(
      buildEnv.platformContext,
      serviceContext.pipe(
        Context.add(Runtime.RunnerHooksRef, rootHooks),
        Context.add(Scope.Scope, bodyScope)
      )
    )

    let activePropBucket: ContextBucket | undefined = undefined
    let falsifiedPropBucket: ContextBucket | undefined = undefined

    let runBodyEffect: Effect.Effect<unknown, unknown, unknown> = (
      planned.kind === "test"
        ? Effect.suspend(() => planned.runTest!())
        : runPropertyBody(
          planned,
          cliSeed,
          cliReplay,
          () => {
            const bucket = makeContextBucket()
            const hooks = makeScopedHooks(rootSteps, bucket)
            return { bucket, hooks }
          },
          (bucket) => {
            activePropBucket = bucket
          },
          (bucket) => {
            falsifiedPropBucket = bucket
          }
        )
    ).pipe(
      Effect.onExit(() =>
        Effect.withFiber<void>((fiber) => {
          captureLogAnnotationsRecord(
            attemptCtx.capturedLogAnnotations,
            fiber.getRef(References.CurrentLogAnnotations)
          )
          const activeHooks = fiber.getRef(Runtime.RunnerHooksRef)
          if (activeHooks !== undefined) {
            activeHooks.commitActiveScope()
          }
          if (falsifiedPropBucket !== undefined) {
            commitPropertyBucket(falsifiedPropBucket)
            falsifiedPropBucket = undefined
          }
          return Effect.void
        })
      )
    )

    // Fold Spec.forEach wrappers from innermost to outermost so outer wrappers enclose inner ones
    for (let i = planned.wrappers.length - 1; i >= 0; i--) {
      const wrap = planned.wrappers[i]
      const inner = runBodyEffect
      runBodyEffect = Effect.suspend(() => wrap(inner))
    }

    const supervisedBody = Effect.withSupervisor(runBodyEffect, supervisor).pipe(
      // Replace context completely so runner-internal TestReporter, WorkerTransportRef,
      // WorkerSpawnerRef, and PrestartedWorkerPoolRef never leak into user tests.
      Effect.updateContext((_: Context.Context<never>) => fullContext)
    )

    const timeoutMs = Duration.toMillis(Duration.fromInputUnsafe(planned.config.timeout))
    // Fork detached atomically under uninterruptible so an uninterruptible test hang
    // never deadlocks parent's fiberInterruptChildren, while Effect.onExit still bounds cleanup.
    const bodyFiber = yield* Effect.uninterruptible(
      Effect.tap(Effect.forkDetach(Effect.exit(supervisedBody)), (f) =>
        Effect.sync(() => {
          bodyFiberRef = f
        }))
    )

    const allServers = Array.from(appServerSet)
    const hasCrashWatch = allServers.length > 0
    const hasDeadlockWatch = testClockKind === "strict-virtual" && activeTestClock !== undefined

    type BodyRaceOutcome =
      | { readonly _tag: "Done"; readonly exit: Exit.Exit<unknown, unknown> }
      | { readonly _tag: "Timeout" }
      | { readonly _tag: "Crash"; readonly error: AppServer.ServerStartupError }
      | { readonly _tag: "Deadlock"; readonly sleeps: ReadonlyArray<number>; readonly fibers: ReadonlyArray<string> }

    let abortRace: Effect.Effect<BodyRaceOutcome> = Effect.map(
      liveClock.sleep(Duration.millis(timeoutMs)),
      (): BodyRaceOutcome => ({ _tag: "Timeout" })
    )
    if (hasCrashWatch) {
      const crashArm = Effect.map(
        Deferred.await(serverCrashDeferred),
        (error): BodyRaceOutcome => ({ _tag: "Crash", error })
      )
      abortRace = Effect.raceFirst(abortRace, crashArm)
    }
    if (hasDeadlockWatch) {
      // Gate deadlock detection strictly on non-bridged virtual-clock tests,
      // and never treat external waits (`blockedOn === undefined`) or liveClock fibers as deadlocked.
      const deadlockArm: Effect.Effect<BodyRaceOutcome> = Effect.gen(function*() {
        const isDeadlockedNow = (): ReadonlyArray<number> | undefined => {
          if (liveFibers.size === 0 || blockedMap.size < liveFibers.size) return undefined
          const state = activeTestClock.stateUnsafe()
          if (state.sleeps.length === 0) return undefined
          const sleepLatches = new Set<unknown>(state.sleeps.map(([_, latch]) => latch))
          for (const f of liveFibers) {
            if (!blockedMap.has(f) || blockedMap.get(f) === undefined) return undefined
            if (f.getRef(Clock.Clock) !== activeTestClock) return undefined
          }
          const waitingOnSleep = Array.from(blockedMap.values()).some((b) => sleepLatches.has(b))
          return waitingOnSleep ? state.sleeps.map(([t]) => t) : undefined
        }

        while (true) {
          yield* liveClock.sleep(Duration.millis(DEADLOCK_POLL_INTERVAL_MS))
          if (isDeadlockedNow() !== undefined) {
            const seqBefore = fiberActivitySeq
            const clockBefore = activeTestClock.currentTimeMillisUnsafe()
            yield* liveClock.sleep(Duration.millis(DEADLOCK_CONFIRM_DELAY_MS))
            if (
              fiberActivitySeq === seqBefore &&
              activeTestClock.currentTimeMillisUnsafe() === clockBefore
            ) {
              const confirmedSleeps = isDeadlockedNow()
              if (confirmedSleeps !== undefined) {
                return {
                  _tag: "Deadlock" as const,
                  sleeps: confirmedSleeps,
                  fibers: Array.from(liveFibers).map((f) => String(f.id))
                }
              }
            }
          }
        }
      })
      abortRace = Effect.raceFirst(abortRace, deadlockArm)
    }

    const outcome = yield* Effect.raceFirst(
      Effect.map(Fiber.join(bodyFiber), (exit): BodyRaceOutcome => ({ _tag: "Done", exit })),
      abortRace
    )

    let attemptFailure: Reporter.TestFailure | undefined = undefined
    let closeExit: Exit.Exit<unknown, unknown> = Exit.void
    let bodyTimedOutOrAborted = false

    const snapshotLiveContextBeforeAbort = (): void => {
      for (const f of liveFibers) {
        captureLogAnnotationsRecord(
          attemptCtx.capturedLogAnnotations,
          f.getRef(References.CurrentLogAnnotations)
        )
      }
      if (activePropBucket !== undefined) {
        captureInFlightAnnotationScopes(activePropBucket)
        commitPropertyBucket(activePropBucket)
      }
      captureInFlightAnnotationScopes(attemptCtx)
    }

    if (outcome._tag === "Timeout") {
      bodyTimedOutOrAborted = true
      const abortAtMs = liveClock.currentTimeMillisUnsafe()
      const liveIds = Array.from(liveFibers).map((f) => String(f.id))
      abortedActiveSteps = collectActiveStepLabels()
      snapshotLiveContextBeforeAbort()
      const activeStep = abortedActiveSteps !== undefined ? abortedActiveSteps.join(", ") : undefined
      yield* Stores.interruptWithLiveTimeout(bodyFiber, teardownMs)
      flushRemainingInFlightSteps(abortAtMs)
      bodyFiberRef = undefined
      attemptFailure = {
        _tag: "TimeoutFailure",
        phase: "execution",
        budgetMs: timeoutMs,
        ...(activeStep !== undefined ? { activeStep } : {}),
        liveFibers: liveIds,
        message: `Test timed out after ${timeoutMs}ms${activeStep !== undefined ? ` during \`${activeStep}\`` : ""}`
      }
      closeExit = Exit.fail(attemptFailure)
    } else if (outcome._tag === "Crash") {
      bodyTimedOutOrAborted = true
      const abortAtMs = liveClock.currentTimeMillisUnsafe()
      abortedActiveSteps = collectActiveStepLabels()
      snapshotLiveContextBeforeAbort()
      yield* Stores.interruptWithLiveTimeout(bodyFiber, teardownMs)
      flushRemainingInFlightSteps(abortAtMs)
      bodyFiberRef = undefined
      attemptFailure = toCrashFailure(outcome.error)
      closeExit = Exit.fail(attemptFailure)
    } else if (outcome._tag === "Deadlock") {
      bodyTimedOutOrAborted = true
      const abortAtMs = liveClock.currentTimeMillisUnsafe()
      abortedActiveSteps = collectActiveStepLabels()
      snapshotLiveContextBeforeAbort()
      yield* Stores.interruptWithLiveTimeout(bodyFiber, teardownMs)
      flushRemainingInFlightSteps(abortAtMs)
      bodyFiberRef = undefined
      const reasons: ReadonlyArray<Reporter.InvariantReason> = [{
        _tag: "ClockDeadlock",
        pendingSleepsMs: [...outcome.sleeps],
        blockedFibers: [...outcome.fibers]
      }]
      attemptFailure = {
        _tag: "InvariantViolation",
        phase: "invariant-check",
        reasons: [...reasons],
        message: Classify.formatInvariantViolations(reasons)
      }
      closeExit = Exit.fail(attemptFailure)
    } else {
      bodyFiberRef = undefined
      if (Exit.isFailure(outcome.exit)) {
        closeExit = outcome.exit
        attemptFailure = Classify.classifyCause(outcome.exit.cause, "execution")
      }
    }

    const playOpt = Context.getOption(serviceContext, Play.Play)
    const pageOpt = Context.getOption(serviceContext, Page.Page)

    // When a test fails without Play.Play in attempt scope (e.g. raw PlayFixture.page(),
    // Play.open scoped inside the body, or AppServer-only tests), capture diagnostics before teardown.
    if (attemptFailure !== undefined && shouldCaptureOnFailure() && !diagnosticsCaptured && Option.isNone(playOpt)) {
      if (Option.isSome(pageOpt)) {
        diagnosticsCaptured = true
        const currentAnnotations = buildFinalAnnotations(true)
        const aria = yield* capturePageDiagnostics(
          pageOpt.value,
          "failure",
          {
            failureTag: attemptFailure._tag,
            phase: attemptFailure.phase,
            message: attemptFailure.message,
            ...(abortedActiveSteps !== undefined && abortedActiveSteps.length > 0
              ? { activeSteps: abortedActiveSteps }
              : {}),
            ...(currentAnnotations !== undefined ? { annotations: currentAnnotations } : {}),
            ...(attemptCtx.notes.length > 0 ? { notes: [...attemptCtx.notes] } : {})
          },
          allServers,
          probeBudgetMs,
          writeArtifact
        ).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.succeed(undefined))
        )
        if (aria !== undefined) {
          capturedAriaSnapshot = aria
        }
      } else if (allServers.length > 0) {
        diagnosticsCaptured = true
        yield* captureServerLogsArtifact("failure", allServers, writeArtifact).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
        )
      }
    }

    // When ArtifactPolicy is `"always"` and the test succeeded, capture artifacts before teardown
    if (attemptFailure === undefined && planned.config.artifacts === "always") {
      if (Option.isSome(playOpt)) {
        const play = playOpt.value
        const failedRequests = play.failedRequests.map(Runtime.formatFailedRequest)
        yield* capturePageDiagnostics(
          play.page,
          "pass",
          {
            transcript: play.transcript,
            ...(failedRequests.length > 0 ? { failedRequests } : {}),
            pageErrors: play.pageErrors.map((e) => e.message),
            consoleErrors: play.consoleErrors.map((e) => e.text)
          },
          allServers,
          probeBudgetMs,
          writeArtifact
        ).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
        )
      } else if (Option.isSome(pageOpt)) {
        yield* capturePageDiagnostics(
          pageOpt.value,
          "pass",
          {},
          allServers,
          probeBudgetMs,
          writeArtifact
        ).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
        )
      } else if (allServers.length > 0) {
        yield* captureServerLogsArtifact("pass", allServers, writeArtifact).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
        )
      }
    }

    const bodyTeardownFailure = yield* closeBodyScopeOnce(closeExit)
    const attemptCloseExit = bodyTeardownFailure !== undefined && Exit.isSuccess(closeExit)
      ? Exit.fail(bodyTeardownFailure)
      : closeExit
    const attemptTeardownFailure = yield* closeAttemptScopeOnce(attemptCloseExit)

    // Fallback: if Play.Play was in scope and failed/aborted, yet Play's teardown finalizer
    // did not capture diagnostics (e.g. teardown failure), still save recent AppServer logs.
    if (attemptFailure !== undefined && shouldCaptureOnFailure() && !diagnosticsCaptured && allServers.length > 0) {
      diagnosticsCaptured = true
      yield* captureServerLogsArtifact("failure", allServers, writeArtifact).pipe(
        Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
      )
    }

    if (bodyTeardownFailure !== undefined) {
      if (attemptFailure === undefined) {
        attemptFailure = bodyTeardownFailure
      } else {
        onSecondaryTeardownFailure(bodyTeardownFailure)
      }
    }
    if (attemptTeardownFailure !== undefined) {
      if (attemptFailure === undefined) {
        attemptFailure = attemptTeardownFailure
      } else {
        onSecondaryTeardownFailure(attemptTeardownFailure)
      }
    }

    // Post-attempt invariant checks
    const violations: Array<Reporter.InvariantReason> = []

    if (attemptFailure === undefined) {
      if (pendingOps.size > 0) {
        violations.push({
          _tag: "UnawaitedOperation",
          operations: Array.from(pendingOps.values())
        })
      }
      if (liveWaitFiberId !== undefined) {
        violations.push({
          _tag: "LiveWaitInVirtualClock",
          fiberId: liveWaitFiberId
        })
      }
      if (assertionCount === 0 && !planned.config.allowZeroAssertions) {
        violations.push({
          _tag: "VacuousTest",
          testName: planned.name
        })
      }
    }

    if (planned.config.detectLeakedFibers) {
      const outerScopes = getOuterScopes()
      const leaked = Array.from(liveFibers).filter((f) => {
        if (bodyTimedOutOrAborted && f === supervisedRootFiber) return false
        return !Stores.isOwnedByOuterScope(f, outerScopes)
      })
      if (leaked.length > 0) {
        if (attemptFailure === undefined) {
          violations.push({
            _tag: "LeakedFiber",
            fibers: leaked.map((f) => ({
              fiberId: String(f.id),
              blockedOn: Classify.formatBlockedOn(blockedMap.get(f))
            }))
          })
        }
        yield* Effect.forEach(
          leaked,
          (f) => Stores.interruptWithLiveTimeout(f, teardownMs),
          { concurrency: "unbounded", discard: true }
        ).pipe(
          Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void)
        )
      }
    }

    if (attemptFailure === undefined && violations.length > 0) {
      attemptFailure = {
        _tag: "InvariantViolation",
        phase: "invariant-check",
        reasons: violations,
        message: Classify.formatInvariantViolations(violations)
      }
    }

    yield* flushPendingAttachments(attemptFailure !== undefined)

    const finalAnnotations = buildFinalAnnotations(attemptFailure !== undefined)
    return {
      status: (attemptFailure === undefined ? "passed" : "failed") as Reporter.TestResult["status"],
      failure: attemptFailure,
      steps: rootSteps,
      artifacts,
      ...(finalAnnotations !== undefined ? { annotations: finalAnnotations } : {}),
      ...(attemptCtx.notes.length > 0 ? { notes: [...attemptCtx.notes] } : {}),
      ...(attemptFailure !== undefined && capturedAriaSnapshot !== undefined && capturedAriaSnapshot.length > 0
        ? { ariaSnapshot: capturedAriaSnapshot }
        : {}),
      assertionCount
    } satisfies AttemptOutcome
  })

  // Guarantee cleanup with actual Exit (preserving interruption/failure semantics for Play
  // and acquireRelease finalizers when the outer runner fiber is cancelled).
  return yield* attemptWork.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function*() {
        yield* Scope.close(crashWatchScope, Exit.void)
        if (bodyFiberRef !== undefined && bodyFiberRef.pollUnsafe() === undefined) {
          const fiberToStop = bodyFiberRef
          bodyFiberRef = undefined
          yield* Stores.interruptWithLiveTimeout(fiberToStop, teardownMs)
        }
        const scopeExit: Exit.Exit<unknown, unknown> = Exit.isFailure(exit) ? exit : Exit.void
        const bodyTd = yield* closeBodyScopeOnce(scopeExit)
        if (bodyTd !== undefined) onSecondaryTeardownFailure(bodyTd)
        const attemptTd = yield* closeAttemptScopeOnce(scopeExit)
        if (attemptTd !== undefined) onSecondaryTeardownFailure(attemptTd)
      })
    )
  )
})
