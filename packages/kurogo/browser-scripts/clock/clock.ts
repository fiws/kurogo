import type {
  BrowserClockCommand,
  BrowserClockConfig,
  BrowserClockSnapshot,
  ClockMode
} from "../../src/internal/browserProtocol.ts"
import { CLOCK_CONTROLLER_KEY, CLOCK_NATIVE_KEY } from "../shared/clockKeys.ts"
import type { NativeClockHandle } from "../shared/waitUntil.ts"
import { createFakeDate } from "./fakeDate.ts"
import {
  createMicrotaskFlusher,
  FAKE_ID_BASE,
  MAX_ZERO_DELTA_STEPS,
  normalizeDelay,
  pickEarliestDue,
  RAF_STEP_MS,
  type TimerEntry
} from "./timers.ts"

export interface BrowserClockController {
  readonly generation: number
  readonly getState: () => BrowserClockSnapshot
  readonly sync: (next: BrowserClockConfig) => BrowserClockSnapshot
  readonly pause: (nextGen: number) => BrowserClockSnapshot
  readonly pauseAt: (targetWallTime: number, nextGen: number) => Promise<BrowserClockSnapshot>
  readonly resume: (nextGen: number) => BrowserClockSnapshot
  readonly adjust: (deltaMs: number, nextGen: number) => Promise<BrowserClockSnapshot>
  readonly fastForward: (deltaMs: number, nextGen: number) => Promise<BrowserClockSnapshot>
  readonly setTime: (targetWallTime: number, nextGen: number) => Promise<BrowserClockSnapshot>
  readonly setSystemTime: (targetWallTime: number, nextGen: number) => BrowserClockSnapshot
  readonly setFixedTime: (targetWallTime: number, nextGen: number) => BrowserClockSnapshot
  readonly cancelAdvance: () => BrowserClockSnapshot
  readonly uninstall: () => void
}

/**
 * Installs or updates the controllable fake clock inside a browser frame realm.
 */
export const browserClockInstall = (config: BrowserClockConfig): BrowserClockSnapshot => {
  const g = globalThis as any
  const NATIVE_KEY = Symbol.for(CLOCK_NATIVE_KEY)
  const CONTROLLER_KEY = Symbol.for(CLOCK_CONTROLLER_KEY)

  const existing: BrowserClockController | undefined = g[CONTROLLER_KEY]
  if (existing !== undefined) {
    if (existing.generation < config.generation) {
      return existing.sync(config)
    }
    return existing.getState()
  }

  const OriginalDate: DateConstructor = g.Date
  const nativeDateNow: () => number = OriginalDate.now.bind(OriginalDate)
  const nativePerf = typeof g.performance !== "undefined" ? g.performance : undefined
  const nativePerfNow: () => number = nativePerf && typeof nativePerf.now === "function"
    ? nativePerf.now.bind(nativePerf)
    : () => nativeDateNow()
  const nativeSetTimeout: (...args: Array<any>) => any = g.setTimeout.bind(g)
  const nativeClearTimeout: (id: any) => void = g.clearTimeout.bind(g)
  const nativeSetInterval: (...args: Array<any>) => any = g.setInterval.bind(g)
  const nativeClearInterval: (id: any) => void = g.clearInterval.bind(g)
  const hasRaf = typeof g.requestAnimationFrame === "function"
  const hasCancelRaf = typeof g.cancelAnimationFrame === "function"
  const nativeRaf: ((cb: (ts: number) => void) => any) | undefined = hasRaf
    ? g.requestAnimationFrame.bind(g)
    : undefined
  const nativeCancelRaf: ((id: any) => void) | undefined = hasCancelRaf
    ? g.cancelAnimationFrame.bind(g)
    : undefined

  // Save original property descriptors so uninstall restores globals faithfully
  const savedGlobalDescs: Record<string, PropertyDescriptor | undefined> = {
    Date: Object.getOwnPropertyDescriptor(g, "Date"),
    setTimeout: Object.getOwnPropertyDescriptor(g, "setTimeout"),
    clearTimeout: Object.getOwnPropertyDescriptor(g, "clearTimeout"),
    setInterval: Object.getOwnPropertyDescriptor(g, "setInterval"),
    clearInterval: Object.getOwnPropertyDescriptor(g, "clearInterval"),
    requestAnimationFrame: hasRaf ? Object.getOwnPropertyDescriptor(g, "requestAnimationFrame") : undefined,
    cancelAnimationFrame: hasCancelRaf ? Object.getOwnPropertyDescriptor(g, "cancelAnimationFrame") : undefined
  }
  const dateProtoCtorDesc = Object.getOwnPropertyDescriptor(OriginalDate.prototype, "constructor")
  const perfNowOwnDesc = nativePerf ? Object.getOwnPropertyDescriptor(nativePerf, "now") : undefined
  const perfOriginOwnDesc = nativePerf ? Object.getOwnPropertyDescriptor(nativePerf, "timeOrigin") : undefined

  const nativeHandle: NativeClockHandle = {
    Date: OriginalDate,
    dateNow: nativeDateNow,
    performanceNow: nativePerfNow,
    setTimeout: nativeSetTimeout,
    clearTimeout: nativeClearTimeout,
    setInterval: nativeSetInterval,
    clearInterval: nativeClearInterval,
    requestAnimationFrame: nativeRaf,
    cancelAnimationFrame: nativeCancelRaf
  }
  Object.defineProperty(g, NATIVE_KEY, {
    value: nativeHandle,
    configurable: true,
    enumerable: false,
    writable: true
  })

  let uninstalled = false
  let advanceToken = 0
  let cancelCount = 0
  const flusher = createMicrotaskFlusher(() => uninstalled)

  let generation = config.generation
  let mode: ClockMode = config.mode
  let baseRealPerf = nativePerfNow()
  let baseMonotonic = config.monotonicTime
  let baseWallTime = config.fromInitScript && config.mode === "running"
    ? nativeDateNow() + config.wallOffsetMs
    : config.wallTime
  let fixedWallTime = config.wallTime
  let perfOrigin = baseWallTime - baseMonotonic
  let advancing = false
  let nextTimerId = FAKE_ID_BASE
  let nextRafId = FAKE_ID_BASE
  let nextSeq = 1

  const timers = new Map<number, TimerEntry>()
  const rafTimers = new Map<number, TimerEntry>()

  const getMonotonicNow = (): number => {
    if (mode === "paused" || advancing) return baseMonotonic
    return baseMonotonic + Math.max(0, nativePerfNow() - baseRealPerf)
  }

  const getWallTime = (): number => {
    if (mode === "fixed") return fixedWallTime
    if (mode === "paused" || advancing) return baseWallTime
    return baseWallTime + Math.max(0, nativePerfNow() - baseRealPerf)
  }

  const snapshotClock = (): void => {
    const nowMono = getMonotonicNow()
    const nowWall = getWallTime()
    baseMonotonic = nowMono
    baseWallTime = nowWall
    baseRealPerf = nativePerfNow()
  }

  const clearEntryNative = (entry: TimerEntry): void => {
    if (entry.nativeHandle === undefined) return
    const h = entry.nativeHandle
    entry.nativeHandle = undefined
    if (entry.nativeIsRaf && nativeCancelRaf !== undefined) {
      nativeCancelRaf(h)
    } else {
      nativeClearTimeout(h)
    }
  }

  const disarmAllNative = (): void => {
    for (const entry of timers.values()) clearEntryNative(entry)
    for (const entry of rafTimers.values()) clearEntryNative(entry)
  }

  const reportCallbackError = (err: unknown): void => {
    if (typeof g.reportError === "function") {
      g.reportError(err)
    } else {
      nativeSetTimeout(() => {
        throw err
      }, 0)
    }
  }

  const invokeTimerCallback = (entry: TimerEntry): void => {
    try {
      if (entry.kind === "raf") {
        if (typeof entry.callback === "function") {
          const cb = entry.callback
          cb(getMonotonicNow())
        }
      } else if (typeof entry.callback === "function") {
        entry.callback.apply(g, entry.args)
      } else if (typeof entry.callback === "string" && typeof g.eval === "function") {
        g.eval(entry.callback)
      }
    } catch (err) {
      reportCallbackError(err)
    }
  }

  const armEntryNative = (entry: TimerEntry): void => {
    if (uninstalled || mode === "paused" || advancing) return
    clearEntryNative(entry)
    const remaining = Math.max(0, entry.dueAt - getMonotonicNow())
    if (entry.kind === "raf" && nativeRaf !== undefined && remaining <= RAF_STEP_MS) {
      entry.nativeIsRaf = true
      entry.nativeHandle = nativeRaf(() => {
        entry.nativeHandle = undefined
        if (uninstalled || mode === "paused" || advancing) return
        if (rafTimers.get(entry.id) !== entry) return
        rafTimers.delete(entry.id)
        invokeTimerCallback(entry)
      })
    } else {
      entry.nativeIsRaf = false
      // Clamp native setTimeout delay to signed 32-bit int max so long timers do not fire immediately in browsers
      const clampedDelay = Math.min(remaining, 2_147_483_647)
      entry.nativeHandle = nativeSetTimeout(() => {
        entry.nativeHandle = undefined
        if (uninstalled || mode === "paused" || advancing) return
        const map = entry.kind === "raf" ? rafTimers : timers
        if (map.get(entry.id) !== entry) return
        if (entry.dueAt > getMonotonicNow() + 1) {
          armEntryNative(entry)
          return
        }
        if (entry.kind === "interval") {
          entry.dueAt = getMonotonicNow() + entry.interval
          armEntryNative(entry)
        } else {
          map.delete(entry.id)
        }
        invokeTimerCallback(entry)
      }, clampedDelay)
    }
  }

  const armAllNative = (): void => {
    if (uninstalled || mode === "paused" || advancing) return
    for (const entry of timers.values()) armEntryNative(entry)
    for (const entry of rafTimers.values()) armEntryNative(entry)
  }

  const getState = (): BrowserClockSnapshot => {
    const nowWall = getWallTime()
    const nowMono = getMonotonicNow()
    return {
      mode,
      wallTime: nowWall,
      wallOffsetMs: nowWall - nativeDateNow(),
      monotonicTime: nowMono,
      pendingTimerCount: timers.size + rafTimers.size
    }
  }

  const advanceOrdered = async (deltaMs: number, updateWall: boolean): Promise<void> => {
    const token = ++advanceToken
    snapshotClock()
    const startMono = baseMonotonic
    const targetMono = startMono + deltaMs
    const startWall = baseWallTime
    let zeroDeltaCount = 0
    let lastFiredAt = -1

    advancing = true
    disarmAllNative()
    try {
      while (true) {
        if (uninstalled || advanceToken !== token) return
        const next = pickEarliestDue(timers, rafTimers, targetMono)
        if (next === undefined) break

        const fireAt = Math.max(baseMonotonic, next.dueAt)
        if (fireAt === lastFiredAt) {
          zeroDeltaCount += 1
          if (zeroDeltaCount > MAX_ZERO_DELTA_STEPS) {
            throw new Error(
              "Browser clock exceeded maximum consecutive zero-delay timer executions (possible infinite timer loop)"
            )
          }
        } else {
          lastFiredAt = fireAt
          zeroDeltaCount = 1
        }

        const stepDelta = fireAt - startMono
        baseMonotonic = fireAt
        if (updateWall) {
          baseWallTime = startWall + stepDelta
        }

        const map = next.kind === "raf" ? rafTimers : timers
        if (next.kind === "interval") {
          next.dueAt = fireAt + next.interval
        } else {
          map.delete(next.id)
        }

        invokeTimerCallback(next)
        await flusher.flush()
      }

      if (uninstalled || advanceToken !== token) return

      baseMonotonic = targetMono
      if (updateWall) {
        baseWallTime = startWall + deltaMs
      }
      if (mode !== "fixed") {
        perfOrigin = baseWallTime - baseMonotonic
      }
    } finally {
      if (!uninstalled && advanceToken === token) {
        advancing = false
        baseRealPerf = nativePerfNow()
        if (mode !== "paused") {
          armAllNative()
        }
      }
    }
  }

  const advanceFastForward = async (deltaMs: number, updateWall: boolean): Promise<void> => {
    const token = ++advanceToken
    snapshotClock()
    const targetMono = baseMonotonic + deltaMs
    const targetWall = updateWall ? baseWallTime + deltaMs : baseWallTime

    advancing = true
    disarmAllNative()
    try {
      baseMonotonic = targetMono
      if (updateWall) {
        baseWallTime = targetWall
      }
      if (mode !== "fixed") {
        perfOrigin = baseWallTime - baseMonotonic
      }

      const due: Array<TimerEntry> = []
      for (const entry of timers.values()) {
        if (entry.dueAt <= targetMono) due.push(entry)
      }
      for (const entry of rafTimers.values()) {
        if (entry.dueAt <= targetMono) due.push(entry)
      }
      due.sort((a, b) => a.dueAt !== b.dueAt ? a.dueAt - b.dueAt : a.seq - b.seq)

      for (const entry of due) {
        if (uninstalled || advanceToken !== token) return
        const map = entry.kind === "raf" ? rafTimers : timers
        if (map.get(entry.id) !== entry) continue
        if (entry.kind === "interval") {
          entry.dueAt = targetMono + entry.interval
        } else {
          map.delete(entry.id)
        }
        invokeTimerCallback(entry)
        await flusher.flush()
      }
    } finally {
      if (!uninstalled && advanceToken === token) {
        advancing = false
        baseRealPerf = nativePerfNow()
        if (mode !== "paused") {
          armAllNative()
        }
      }
    }
  }

  const FakeDate = createFakeDate(OriginalDate, getWallTime)

  const fakeSetTimeout = (callback: any, delay?: any, ...args: Array<any>): number => {
    const id = nextTimerId++
    const d = normalizeDelay(delay)
    const entry: TimerEntry = {
      id,
      seq: nextSeq++,
      kind: "timeout",
      callback,
      args,
      dueAt: getMonotonicNow() + d,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    timers.set(id, entry)
    armEntryNative(entry)
    return id
  }

  const fakeClearTimeout = (id?: any): void => {
    const numId = Number(id)
    const entry = timers.get(numId)
    if (entry !== undefined) {
      clearEntryNative(entry)
      timers.delete(numId)
    } else if (Number.isFinite(numId) && numId > 0 && numId < FAKE_ID_BASE) {
      nativeClearTimeout(numId)
    }
  }

  const fakeSetInterval = (callback: any, delay?: any, ...args: Array<any>): number => {
    const id = nextTimerId++
    const d = Math.max(normalizeDelay(delay), 1)
    const entry: TimerEntry = {
      id,
      seq: nextSeq++,
      kind: "interval",
      callback,
      args,
      dueAt: getMonotonicNow() + d,
      interval: d,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    timers.set(id, entry)
    armEntryNative(entry)
    return id
  }

  const fakeClearInterval = (id?: any): void => {
    fakeClearTimeout(id)
  }

  const fakeRequestAnimationFrame = (callback: any): number => {
    const id = nextRafId++
    const entry: TimerEntry = {
      id,
      seq: nextSeq++,
      kind: "raf",
      callback,
      args: [],
      dueAt: getMonotonicNow() + RAF_STEP_MS,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    rafTimers.set(id, entry)
    armEntryNative(entry)
    return id
  }

  const fakeCancelAnimationFrame = (id?: any): void => {
    const numId = Number(id)
    const entry = rafTimers.get(numId)
    if (entry !== undefined) {
      clearEntryNative(entry)
      rafTimers.delete(numId)
    } else if (nativeCancelRaf !== undefined && Number.isFinite(numId) && numId > 0 && numId < FAKE_ID_BASE) {
      nativeCancelRaf(numId)
    }
  }

  const assignGlobal = (key: string, value: unknown): void => {
    Object.defineProperty(g, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: savedGlobalDescs[key]?.enumerable ?? (key !== "Date")
    })
  }

  assignGlobal("Date", FakeDate)
  assignGlobal("setTimeout", fakeSetTimeout)
  assignGlobal("clearTimeout", fakeClearTimeout)
  assignGlobal("setInterval", fakeSetInterval)
  assignGlobal("clearInterval", fakeClearInterval)
  if (hasRaf) assignGlobal("requestAnimationFrame", fakeRequestAnimationFrame)
  if (hasCancelRaf) assignGlobal("cancelAnimationFrame", fakeCancelAnimationFrame)

  if (nativePerf !== undefined) {
    try {
      Object.defineProperty(nativePerf, "now", {
        value: () => getMonotonicNow(),
        configurable: true,
        writable: true
      })
    } catch {
      // ignore non-configurable performance.now
    }
    try {
      Object.defineProperty(nativePerf, "timeOrigin", {
        get: () => perfOrigin,
        configurable: true
      })
    } catch {
      // ignore non-configurable performance.timeOrigin
    }
  }

  const controller: BrowserClockController = {
    get generation() {
      return generation
    },
    getState,
    sync(next: BrowserClockConfig): BrowserClockSnapshot {
      if (generation >= next.generation) return getState()
      const currentMono = getMonotonicNow()
      advanceToken += 1
      advancing = false
      generation = next.generation
      mode = next.mode
      baseRealPerf = nativePerfNow()
      baseMonotonic = Math.max(currentMono, next.monotonicTime)
      baseWallTime = next.fromInitScript && next.mode === "running"
        ? nativeDateNow() + next.wallOffsetMs
        : next.wallTime
      fixedWallTime = next.wallTime
      perfOrigin = baseWallTime - baseMonotonic
      if (mode === "paused") {
        disarmAllNative()
      } else {
        armAllNative()
      }
      return getState()
    },
    pause(nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      mode = "paused"
      disarmAllNative()
      return getState()
    },
    async pauseAt(targetWallTime: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      snapshotClock()
      const prevGen = generation
      const prevMode = mode
      const prevBaseMonotonic = baseMonotonic
      const prevBaseWallTime = baseWallTime
      const prevFixedWallTime = fixedWallTime
      const prevPerfOrigin = perfOrigin
      advanceToken += 1
      advancing = false
      generation = nextGen
      const currentWall = baseWallTime
      mode = "paused"
      if (targetWallTime > currentWall) {
        try {
          await advanceOrdered(targetWallTime - currentWall, true)
        } catch (err) {
          generation = prevGen
          mode = prevMode
          baseMonotonic = prevBaseMonotonic
          baseWallTime = prevBaseWallTime
          fixedWallTime = prevFixedWallTime
          perfOrigin = prevPerfOrigin
          baseRealPerf = nativePerfNow()
          if (prevMode !== "paused") {
            armAllNative()
          }
          throw err
        }
      } else {
        baseWallTime = targetWallTime
        fixedWallTime = targetWallTime
        perfOrigin = baseWallTime - baseMonotonic
        disarmAllNative()
      }
      return getState()
    },
    resume(nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      mode = "running"
      perfOrigin = baseWallTime - baseMonotonic
      armAllNative()
      return getState()
    },
    async adjust(deltaMs: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      generation = nextGen
      await advanceOrdered(deltaMs, mode !== "fixed")
      return getState()
    },
    async fastForward(deltaMs: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      generation = nextGen
      await advanceFastForward(deltaMs, mode !== "fixed")
      return getState()
    },
    async setTime(targetWallTime: number, nextGen: number): Promise<BrowserClockSnapshot> {
      if (generation >= nextGen) return getState()
      generation = nextGen
      const currentWall = getWallTime()
      if (targetWallTime >= currentWall) {
        if (mode === "fixed") {
          const startCancel = cancelCount
          await advanceOrdered(targetWallTime - currentWall, false)
          if (!uninstalled && generation === nextGen && cancelCount === startCancel) {
            baseWallTime = targetWallTime
            fixedWallTime = targetWallTime
            perfOrigin = baseWallTime - baseMonotonic
          }
        } else {
          await advanceOrdered(targetWallTime - currentWall, true)
        }
      } else {
        const wasAdvancing = advancing
        snapshotClock()
        advanceToken += 1
        advancing = false
        baseWallTime = targetWallTime
        fixedWallTime = targetWallTime
        perfOrigin = baseWallTime - baseMonotonic
        if (mode !== "paused" && wasAdvancing) {
          armAllNative()
        }
      }
      return getState()
    },
    setSystemTime(targetWallTime: number, nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      const wasAdvancing = advancing
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      baseWallTime = targetWallTime
      fixedWallTime = targetWallTime
      if (mode === "fixed") {
        mode = "running"
      }
      perfOrigin = baseWallTime - baseMonotonic
      if (mode !== "paused" && wasAdvancing) {
        armAllNative()
      }
      return getState()
    },
    setFixedTime(targetWallTime: number, nextGen: number): BrowserClockSnapshot {
      if (generation >= nextGen) return getState()
      const wasPaused = mode === "paused"
      const wasAdvancing = advancing
      snapshotClock()
      advanceToken += 1
      advancing = false
      generation = nextGen
      mode = "fixed"
      baseWallTime = targetWallTime
      fixedWallTime = targetWallTime
      perfOrigin = baseWallTime - baseMonotonic
      if (wasPaused || wasAdvancing) {
        armAllNative()
      }
      return getState()
    },
    cancelAdvance(): BrowserClockSnapshot {
      advanceToken += 1
      cancelCount += 1
      if (advancing) {
        advancing = false
        baseRealPerf = nativePerfNow()
        if (mode !== "paused") {
          armAllNative()
        }
      }
      return getState()
    },
    uninstall(): void {
      uninstalled = true
      advanceToken += 1
      advancing = false
      disarmAllNative()
      timers.clear()
      rafTimers.clear()
      flusher.close()

      const restoreGlobal = (key: string, desc: PropertyDescriptor | undefined): void => {
        if (desc !== undefined) {
          Object.defineProperty(g, key, desc)
        } else {
          delete g[key]
        }
      }
      restoreGlobal("Date", savedGlobalDescs.Date)
      restoreGlobal("setTimeout", savedGlobalDescs.setTimeout)
      restoreGlobal("clearTimeout", savedGlobalDescs.clearTimeout)
      restoreGlobal("setInterval", savedGlobalDescs.setInterval)
      restoreGlobal("clearInterval", savedGlobalDescs.clearInterval)
      if (hasRaf) restoreGlobal("requestAnimationFrame", savedGlobalDescs.requestAnimationFrame)
      if (hasCancelRaf) restoreGlobal("cancelAnimationFrame", savedGlobalDescs.cancelAnimationFrame)

      try {
        if (dateProtoCtorDesc !== undefined) {
          Object.defineProperty(OriginalDate.prototype, "constructor", dateProtoCtorDesc)
        } else {
          delete (OriginalDate.prototype as any).constructor
        }
      } catch {
        // ignore
      }

      if (nativePerf !== undefined) {
        try {
          if (perfNowOwnDesc !== undefined) {
            Object.defineProperty(nativePerf, "now", perfNowOwnDesc)
          } else {
            delete nativePerf.now
          }
        } catch {
          // ignore
        }
        try {
          if (perfOriginOwnDesc !== undefined) {
            Object.defineProperty(nativePerf, "timeOrigin", perfOriginOwnDesc)
          } else {
            delete nativePerf.timeOrigin
          }
        } catch {
          // ignore
        }
      }

      delete g[CONTROLLER_KEY]
      delete g[NATIVE_KEY]
    }
  }

  Object.defineProperty(g, CONTROLLER_KEY, {
    value: controller,
    configurable: true,
    enumerable: false,
    writable: true
  })

  return getState()
}

/**
 * Dispatches a clock command inside a browser frame realm.
 */
export const browserClockInvoke = (
  command: BrowserClockCommand
): BrowserClockSnapshot | null | Promise<BrowserClockSnapshot | null> => {
  const g = globalThis as any
  const controller: BrowserClockController | undefined = g[Symbol.for(CLOCK_CONTROLLER_KEY)]
  if (controller === undefined) return null
  switch (command._tag) {
    case "GetState":
      return controller.getState()
    case "Pause":
      return controller.pause(command.generation)
    case "PauseAt":
      return controller.pauseAt(command.targetWallTime, command.generation)
    case "Resume":
      return controller.resume(command.generation)
    case "Adjust":
      return controller.adjust(command.deltaMs, command.generation)
    case "FastForward":
      return controller.fastForward(command.deltaMs, command.generation)
    case "SetTime":
      return controller.setTime(command.targetWallTime, command.generation)
    case "SetSystemTime":
      return controller.setSystemTime(command.targetWallTime, command.generation)
    case "SetFixedTime":
      return controller.setFixedTime(command.targetWallTime, command.generation)
    case "CancelAdvance":
      return controller.cancelAdvance()
    case "Uninstall":
      controller.uninstall()
      return null
  }
}
