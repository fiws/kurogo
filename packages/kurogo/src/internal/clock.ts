import * as Cause from "effect/Cause"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import type { BrowserClockCommand, BrowserClockConfig, BrowserClockSnapshot, ClockMode } from "./browserProtocol.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalErrors from "./errors.ts"
import * as BrowserScripts from "./generated/browserScripts.ts"

/** @internal */
export type { ClockMode }

/** @internal */
export type TimeInput = DateTime.DateTime.Input

/** @internal */
export interface ClockOptions {
  readonly time?: TimeInput | undefined
  readonly mode?: ClockMode | undefined
}

/** @internal */
export interface ClockState {
  readonly mode: ClockMode
  readonly currentTimeMillis: number
  readonly pendingTimerCount: number
}

const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000

const parseTimeInput = (input: TimeInput): Effect.Effect<number, BrowserError.BrowserError> => {
  const parsed = DateTime.make(input)
  if (Option.isNone(parsed)) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `Invalid browser clock time input: ${String(input)}`
        })
      )
    )
  }
  const ms = DateTime.toEpochMillis(parsed.value)
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_EPOCH_MS) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `Invalid browser clock time input: ${String(input)}`
        })
      )
    )
  }
  return Effect.succeed(ms)
}

const parseDurationMillis = (
  input: Duration.Input,
  operation: string
): Effect.Effect<number, BrowserError.BrowserError> => {
  const parsed = Duration.fromInput(input)
  if (Option.isNone(parsed)) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `Invalid duration passed to ${operation}: ${String(input)}`
        })
      )
    )
  }
  const ms = Duration.toMillis(parsed.value)
  if (!Number.isFinite(ms) || ms < 0) {
    return Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.EvaluationError({
          text: `${operation} requires a finite non-negative duration, received ${Duration.format(parsed.value)}`
        })
      )
    )
  }
  return Effect.succeed(ms)
}

/** @internal */
export const formatTimeInput = (input: TimeInput): string => {
  if (typeof input === "string") return input
  const parsed = DateTime.make(input)
  if (Option.isSome(parsed)) return DateTime.formatIso(parsed.value)
  return input instanceof Date ? "Invalid Date" : String(input)
}

/** @internal */
export const formatDurationLabel = (input: Duration.Input): string => {
  const parsed = Duration.fromInput(input)
  return Option.isSome(parsed) ? Duration.format(parsed.value) : String(input)
}

const DATE_TIME_OBJECT_KEYS: ReadonlyArray<string> = [
  "epochMilliseconds",
  "year",
  "month",
  "day",
  "hour",
  "minute",
  "second",
  "millisecond"
]

const isTimeInput = (value: unknown): value is TimeInput => {
  if (
    typeof value === "number" ||
    typeof value === "string" ||
    value instanceof Date ||
    DateTime.isDateTime(value)
  ) {
    return true
  }
  if (typeof value === "object" && value !== null && !("time" in value) && !("mode" in value)) {
    return DATE_TIME_OBJECT_KEYS.some((key) => key in value)
  }
  return false
}

/** @internal */
export const normalizeClockOption = (
  input: true | TimeInput | ClockOptions
): ClockOptions => {
  if (input === true) return {}
  if (isTimeInput(input)) return { time: input }
  return input
}

const isBrowserClockSnapshot = (value: unknown): value is BrowserClockSnapshot =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly wallTime?: unknown }).wallTime === "number" &&
  typeof (value as { readonly wallOffsetMs?: unknown }).wallOffsetMs === "number" &&
  typeof (value as { readonly monotonicTime?: unknown }).monotonicTime === "number" &&
  typeof (value as { readonly pendingTimerCount?: unknown }).pendingTimerCount === "number" &&
  ((value as { readonly mode?: unknown }).mode === "paused" ||
    (value as { readonly mode?: unknown }).mode === "running" ||
    (value as { readonly mode?: unknown }).mode === "fixed")

const CLOCK_INSTALL_DECLARATION = `function(config) { return (${BrowserScripts.CLOCK_INSTALL_EXPR})(config); }`

const CLOCK_INVOKE_DECLARATION = `function(command) { return (${BrowserScripts.CLOCK_INVOKE_EXPR})(command); }`

// ---------------------------------------------------------------------------
// Host-side per-Page clock controller
// ---------------------------------------------------------------------------

interface ClockInstallation {
  readonly id: number
  snapshot: BrowserClockSnapshot
  capturedAtHostMs: number
}

const extrapolateSnapshot = (entry: ClockInstallation): BrowserClockSnapshot => {
  const s = entry.snapshot
  if (s.mode === "paused") return s
  const nowHost = Date.now()
  const elapsed = Math.max(0, nowHost - entry.capturedAtHostMs)
  if (s.mode === "running") {
    return {
      ...s,
      wallTime: nowHost + s.wallOffsetMs,
      monotonicTime: s.monotonicTime + elapsed
    }
  }
  return {
    ...s,
    monotonicTime: s.monotonicTime + elapsed
  }
}

interface PageClockController {
  readonly isInstalled: () => boolean
  readonly install: (
    options?: ClockOptions | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly pause: Effect.Effect<void, BrowserError.BrowserError>
  readonly pauseAt: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly resume: Effect.Effect<void, BrowserError.BrowserError>
  readonly adjust: (duration: Duration.Input) => Effect.Effect<void, BrowserError.BrowserError>
  readonly fastForward: (duration: Duration.Input) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setSystemTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setFixedTime: (time: TimeInput) => Effect.Effect<void, BrowserError.BrowserError>
  readonly state: Effect.Effect<ClockState, BrowserError.BrowserError>
  readonly currentTimeMillis: Effect.Effect<number, BrowserError.BrowserError>
}

const pageClocks = new WeakMap<InternalDrivers.PageDriver, PageClockController>()

const notInstalledError = (): BrowserError.BrowserError =>
  InternalErrors.fromReason(
    new BrowserError.EvaluationError({
      text:
        "Browser clock is not installed on this page. Install it first with page.clock.install or page.clock.withClock."
    })
  )

const toInitConfig = (
  generation: number,
  snapshot: BrowserClockSnapshot,
  fromInitScript: boolean
): BrowserClockConfig => ({
  generation,
  mode: snapshot.mode,
  wallTime: snapshot.wallTime,
  wallOffsetMs: snapshot.wallOffsetMs,
  monotonicTime: snapshot.monotonicTime,
  fromInitScript
})

const formatClockInitScript = (config: BrowserClockConfig): string =>
  `;((${BrowserScripts.CLOCK_INSTALL_EXPR})(${JSON.stringify(config)}));`

const makePageClockController = (pageDriver: InternalDrivers.PageDriver): PageClockController => {
  const semaphore = Semaphore.makeUnsafe(1)
  const stack: Array<ClockInstallation> = []
  let generation = 0
  let nextInstallId = 1

  const activeTop = (): ClockInstallation | undefined => stack.length > 0 ? stack[stack.length - 1] : undefined

  const replaceInitScript = (
    config: BrowserClockConfig
  ): Effect.Effect<void, BrowserError.BrowserError> => pageDriver.setClockInitScript(formatClockInitScript(config))

  const closeActiveInitScript: Effect.Effect<void> = Effect.uninterruptible(
    Effect.suspend(() => pageDriver.setClockInitScript(undefined).pipe(Effect.ignore))
  )

  const readLiveMainSnapshot: Effect.Effect<BrowserClockSnapshot | undefined> = InternalDrivers.getFrameDriver(
    pageDriver.mainFrame
  ).callFunction<unknown>(CLOCK_INVOKE_DECLARATION, [{ _tag: "GetState" } satisfies BrowserClockCommand]).pipe(
    Effect.map((res) => isBrowserClockSnapshot(res) ? res : undefined),
    Effect.orElseSucceed(() => undefined)
  )

  const evaluateInstallOnAllFrames = Effect.fnUntraced(function*(
    config: BrowserClockConfig
  ): Effect.fn.Return<BrowserClockSnapshot | undefined, BrowserError.BrowserError> {
    const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
    const frames = yield* pageDriver.frames.pipe(Effect.orElseSucceed(() => [pageDriver.mainFrame]))
    const childFrameDrivers = frames
      .map(InternalDrivers.getFrameDriver)
      .filter((f) => f.id !== mainFrameDriver.id)

    const mainResult = yield* mainFrameDriver.callFunction<unknown>(CLOCK_INSTALL_DECLARATION, [config])
    if (childFrameDrivers.length > 0) {
      yield* Effect.forEach(
        childFrameDrivers,
        (frame) => frame.callFunction(CLOCK_INSTALL_DECLARATION, [config]).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true }
      )
    }
    return isBrowserClockSnapshot(mainResult) ? mainResult : undefined
  })

  const evaluateCommandOnAllFrames = Effect.fnUntraced(function*(
    command: BrowserClockCommand,
    fallbackInstallConfig?: BrowserClockConfig | undefined
  ): Effect.fn.Return<BrowserClockSnapshot | undefined, BrowserError.BrowserError> {
    const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
    const frames = yield* pageDriver.frames.pipe(Effect.orElseSucceed(() => [pageDriver.mainFrame]))
    const childFrameDrivers = frames
      .map(InternalDrivers.getFrameDriver)
      .filter((f) => f.id !== mainFrameDriver.id)

    const runOnFrame = (
      frameDriver: InternalDrivers.FrameDriver,
      isMain: boolean
    ): Effect.Effect<unknown, BrowserError.BrowserError> =>
      frameDriver.callFunction<unknown>(CLOCK_INVOKE_DECLARATION, [command]).pipe(
        Effect.flatMap((res) => {
          if (res === null && fallbackInstallConfig !== undefined && command._tag !== "Uninstall") {
            return frameDriver.callFunction<unknown>(CLOCK_INSTALL_DECLARATION, [fallbackInstallConfig]).pipe(
              Effect.andThen(frameDriver.callFunction<unknown>(CLOCK_INVOKE_DECLARATION, [command]))
            )
          }
          return Effect.succeed(res)
        }),
        (eff) => isMain ? eff : eff.pipe(Effect.orElseSucceed(() => null))
      )

    const [mainResult] = yield* Effect.all(
      [
        runOnFrame(mainFrameDriver, true),
        ...childFrameDrivers.map((f) => runOnFrame(f, false))
      ],
      { concurrency: "unbounded" }
    )
    return isBrowserClockSnapshot(mainResult) ? mainResult : undefined
  })

  const uninstallOnAllFrames: Effect.Effect<void> = Effect.gen(function*() {
    const frames = yield* pageDriver.frames.pipe(Effect.orElseSucceed(() => [pageDriver.mainFrame]))
    yield* Effect.forEach(
      frames,
      (frame) =>
        InternalDrivers.getFrameDriver(frame)
          .callFunction(CLOCK_INVOKE_DECLARATION, [{ _tag: "Uninstall" } satisfies BrowserClockCommand])
          .pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true }
    )
  })

  const releaseInstallation = (entry: ClockInstallation): Effect.Effect<void> =>
    semaphore.withPermits(1)(
      Effect.gen(function*() {
        const idx = stack.findIndex((item) => item.id === entry.id)
        if (idx === -1) return
        const wasTop = idx === stack.length - 1
        stack.splice(idx, 1)
        if (!wasTop) return

        const restored = activeTop()
        if (restored === undefined) {
          yield* closeActiveInitScript
          yield* uninstallOnAllFrames
        } else {
          const liveBeforeRestore = yield* readLiveMainSnapshot
          const continuousMonotonic = liveBeforeRestore !== undefined
            ? Math.max(liveBeforeRestore.monotonicTime, restored.snapshot.monotonicTime)
            : restored.snapshot.monotonicTime
          const restoredSnapshot: BrowserClockSnapshot = {
            ...restored.snapshot,
            monotonicTime: continuousMonotonic
          }
          const restoreGen = ++generation
          yield* replaceInitScript(toInitConfig(restoreGen, restoredSnapshot, true)).pipe(Effect.ignore)
          const observed = yield* evaluateInstallOnAllFrames(
            toInitConfig(restoreGen, restoredSnapshot, restoredSnapshot.mode === "running")
          ).pipe(Effect.orElseSucceed(() => undefined))
          restored.snapshot = observed ?? restoredSnapshot
          restored.capturedAtHostMs = Date.now()
        }
      })
    )

  /** Caller MUST hold `semaphore` permit! Returns newly pushed installation entry for `acquireRelease`. */
  const installLocked = Effect.fnUntraced(function*(
    options?: ClockOptions | undefined
  ): Effect.fn.Return<ClockInstallation, BrowserError.BrowserError> {
    const nowHost = Date.now()
    const initialWallTime = options?.time !== undefined
      ? yield* parseTimeInput(options.time)
      : nowHost
    const mode: ClockMode = options?.mode ?? "paused"

    const previousTop = activeTop()
    if (previousTop !== undefined) {
      const liveOuter = yield* readLiveMainSnapshot
      if (liveOuter !== undefined) {
        previousTop.snapshot = liveOuter
        previousTop.capturedAtHostMs = Date.now()
      }
    }

    const initialMonotonic = previousTop !== undefined ? extrapolateSnapshot(previousTop).monotonicTime : 0
    const snapshot: BrowserClockSnapshot = {
      mode,
      wallTime: initialWallTime,
      wallOffsetMs: initialWallTime - nowHost,
      monotonicTime: initialMonotonic,
      pendingTimerCount: 0
    }
    const nextGen = ++generation
    const initConfig = toInitConfig(nextGen, snapshot, true)
    const liveConfig = toInitConfig(nextGen, snapshot, false)

    yield* replaceInitScript(initConfig)
    const observed = yield* evaluateInstallOnAllFrames(liveConfig).pipe(
      Effect.onError(() => {
        if (previousTop !== undefined) {
          const rollbackGen = ++generation
          return replaceInitScript(toInitConfig(rollbackGen, extrapolateSnapshot(previousTop), true)).pipe(
            Effect.ignore
          )
        }
        return closeActiveInitScript
      })
    )

    const finalSnapshot = observed ?? snapshot
    if (
      mode === "running" &&
      observed !== undefined &&
      Math.abs(observed.wallOffsetMs - snapshot.wallOffsetMs) > 1
    ) {
      const skewGen = ++generation
      yield* replaceInitScript(toInitConfig(skewGen, finalSnapshot, true)).pipe(Effect.ignore)
    }

    const entry: ClockInstallation = {
      id: nextInstallId++,
      snapshot: finalSnapshot,
      capturedAtHostMs: Date.now()
    }
    stack.push(entry)
    return entry
  })

  const install = (
    options?: ClockOptions | undefined
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    Effect.acquireRelease(
      semaphore.withPermits(1)(installLocked(options)),
      releaseInstallation
    ).pipe(Effect.asVoid)

  type MutationBuilder = (
    current: BrowserClockSnapshot,
    nextGen: number
  ) => {
    readonly command: BrowserClockCommand
    readonly projected: BrowserClockSnapshot
  }

  /** Caller MUST hold `semaphore` permit! */
  const runMutationLocked = Effect.fnUntraced(function*(
    build: MutationBuilder
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const top = activeTop()
    if (top === undefined) {
      return yield* Effect.fail(notInstalledError())
    }
    const estimatedPrev = extrapolateSnapshot(top)
    const nextGen = ++generation
    const { command, projected } = build(estimatedPrev, nextGen)

    yield* replaceInitScript(toInitConfig(nextGen, projected, true))

    const isAdvancingCommand = command._tag === "Adjust" ||
      command._tag === "FastForward" ||
      command._tag === "SetTime" ||
      command._tag === "PauseAt"

    const observed = yield* evaluateCommandOnAllFrames(
      command,
      toInitConfig(nextGen - 1, estimatedPrev, estimatedPrev.mode === "running")
    ).pipe(
      Effect.onError((cause) =>
        Effect.gen(function*() {
          const error = Cause.findErrorOption(cause)
          const isTimeout = Option.isSome(error) && error.value.reason._tag === "TimeoutError"
          const isInterrupted = Cause.hasInterruptsOnly(cause)
          if (isAdvancingCommand && (isInterrupted || isTimeout)) {
            yield* evaluateCommandOnAllFrames({ _tag: "CancelAdvance" }).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.ignore
            )
          }
          const isTransient = Option.isSome(error) && InternalErrors.isTransientEvaluationError(error.value)
          if (isTransient) {
            const rollbackGen = ++generation
            yield* replaceInitScript(toInitConfig(rollbackGen, estimatedPrev, true)).pipe(Effect.ignore)
            return
          }
          const live = yield* readLiveMainSnapshot
          if (live !== undefined) {
            top.snapshot = live
            top.capturedAtHostMs = Date.now()
          }
          const recovered = live ?? estimatedPrev
          const rollbackGen = ++generation
          yield* replaceInitScript(toInitConfig(rollbackGen, recovered, true)).pipe(Effect.ignore)
        })
      )
    )

    const finalSnapshot = observed ?? projected
    top.snapshot = finalSnapshot
    top.capturedAtHostMs = Date.now()

    if (
      observed !== undefined &&
      (observed.mode !== projected.mode ||
        Math.abs(observed.wallTime - projected.wallTime) > (observed.mode === "running" ? 10 : 1) ||
        Math.abs(observed.monotonicTime - projected.monotonicTime) > (observed.mode === "paused" ? 1 : 10) ||
        (observed.mode === "running" && Math.abs(observed.wallOffsetMs - projected.wallOffsetMs) > 10))
    ) {
      const syncGen = ++generation
      yield* replaceInitScript(toInitConfig(syncGen, finalSnapshot, true)).pipe(
        Effect.catch((error) => error.reason._tag === "ClosedError" ? Effect.void : Effect.fail(error))
      )
    }
  })

  const runMutation = (build: MutationBuilder): Effect.Effect<void, BrowserError.BrowserError> =>
    semaphore.withPermits(1)(runMutationLocked(build))

  const buildPause: MutationBuilder = (current, nextGen) => ({
    command: { _tag: "Pause", generation: nextGen },
    projected: { ...current, mode: "paused" }
  })

  const buildPauseAt = (targetWallTime: number): MutationBuilder => (current, nextGen) => {
    const delta = Math.max(0, targetWallTime - current.wallTime)
    const nowHost = Date.now()
    return {
      command: { _tag: "PauseAt", targetWallTime, generation: nextGen },
      projected: {
        mode: "paused",
        wallTime: targetWallTime,
        wallOffsetMs: targetWallTime - nowHost,
        monotonicTime: current.monotonicTime + delta,
        pendingTimerCount: current.pendingTimerCount
      }
    }
  }

  const buildSetSystemTime = (targetWallTime: number): MutationBuilder => (current, nextGen) => ({
    command: { _tag: "SetSystemTime", targetWallTime, generation: nextGen },
    projected: {
      mode: current.mode === "fixed" ? "running" : current.mode,
      wallTime: targetWallTime,
      wallOffsetMs: targetWallTime - Date.now(),
      monotonicTime: current.monotonicTime,
      pendingTimerCount: current.pendingTimerCount
    }
  })

  const buildSetFixedTime = (targetWallTime: number): MutationBuilder => (current, nextGen) => ({
    command: { _tag: "SetFixedTime", targetWallTime, generation: nextGen },
    projected: {
      mode: "fixed",
      wallTime: targetWallTime,
      wallOffsetMs: targetWallTime - Date.now(),
      monotonicTime: current.monotonicTime,
      pendingTimerCount: current.pendingTimerCount
    }
  })

  const pause: Effect.Effect<void, BrowserError.BrowserError> = runMutation(buildPause)

  const pauseAt = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) => runMutation(buildPauseAt(targetWallTime)))

  const resume: Effect.Effect<void, BrowserError.BrowserError> = runMutation((current, nextGen) => ({
    command: { _tag: "Resume", generation: nextGen },
    projected: { ...current, mode: "running", wallOffsetMs: current.wallTime - Date.now() }
  }))

  const adjust = (duration: Duration.Input): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(
      parseDurationMillis(duration, "BrowserClock.adjust"),
      (deltaMs) =>
        runMutation((current, nextGen) => {
          const nextWall = current.mode === "fixed" ? current.wallTime : current.wallTime + deltaMs
          return {
            command: { _tag: "Adjust", deltaMs, generation: nextGen },
            projected: {
              mode: current.mode,
              wallTime: nextWall,
              wallOffsetMs: current.mode === "fixed" ? current.wallOffsetMs : current.wallOffsetMs + deltaMs,
              monotonicTime: current.monotonicTime + deltaMs,
              pendingTimerCount: current.pendingTimerCount
            }
          }
        })
    )

  const fastForward = (duration: Duration.Input): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(
      parseDurationMillis(duration, "BrowserClock.fastForward"),
      (deltaMs) =>
        runMutation((current, nextGen) => {
          const nextWall = current.mode === "fixed" ? current.wallTime : current.wallTime + deltaMs
          return {
            command: { _tag: "FastForward", deltaMs, generation: nextGen },
            projected: {
              mode: current.mode,
              wallTime: nextWall,
              wallOffsetMs: current.mode === "fixed" ? current.wallOffsetMs : current.wallOffsetMs + deltaMs,
              monotonicTime: current.monotonicTime + deltaMs,
              pendingTimerCount: current.pendingTimerCount
            }
          }
        })
    )

  const setTime = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) =>
      runMutation((current, nextGen) => {
        const delta = Math.max(0, targetWallTime - current.wallTime)
        const nowHost = Date.now()
        return {
          command: { _tag: "SetTime", targetWallTime, generation: nextGen },
          projected: {
            mode: current.mode,
            wallTime: targetWallTime,
            wallOffsetMs: targetWallTime - nowHost,
            monotonicTime: current.monotonicTime + delta,
            pendingTimerCount: current.pendingTimerCount
          }
        }
      }))

  const setSystemTime = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) => runMutation(buildSetSystemTime(targetWallTime)))

  const setFixedTime = (time: TimeInput): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.flatMap(parseTimeInput(time), (targetWallTime) => runMutation(buildSetFixedTime(targetWallTime)))

  const state: Effect.Effect<ClockState, BrowserError.BrowserError> = semaphore.withPermits(1)(
    Effect.gen(function*() {
      const top = activeTop()
      if (top === undefined) {
        return yield* Effect.fail(notInstalledError())
      }
      const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
      const res = yield* mainFrameDriver.callFunction<unknown>(
        CLOCK_INVOKE_DECLARATION,
        [{ _tag: "GetState" } satisfies BrowserClockCommand]
      )
      const snapshot = isBrowserClockSnapshot(res) ? res : extrapolateSnapshot(top)
      top.snapshot = snapshot
      top.capturedAtHostMs = Date.now()
      return {
        mode: snapshot.mode,
        currentTimeMillis: Math.floor(snapshot.wallTime),
        pendingTimerCount: snapshot.pendingTimerCount
      }
    })
  )

  const currentTimeMillis: Effect.Effect<number, BrowserError.BrowserError> = Effect.map(
    state,
    (s) => s.currentTimeMillis
  )

  return {
    isInstalled: () => stack.length > 0,
    install,
    pause,
    pauseAt,
    resume,
    adjust,
    fastForward,
    setTime,
    setSystemTime,
    setFixedTime,
    state,
    currentTimeMillis
  }
}

/** @internal */
export const getPageClock = (page: Page.Page): PageClockController => {
  const driver = InternalDrivers.getPageDriver(page)
  let controller = pageClocks.get(driver)
  if (controller === undefined) {
    controller = makePageClockController(driver)
    pageClocks.set(driver, controller)
  }
  return controller
}
