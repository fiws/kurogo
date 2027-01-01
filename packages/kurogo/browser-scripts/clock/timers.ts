export const RAF_STEP_MS = 16
export const MAX_ZERO_DELTA_STEPS = 10_000
// Disjoint high ID range so pre-install native timer IDs never collide with fake IDs
export const FAKE_ID_BASE = 1_000_000_000

export interface TimerEntry {
  readonly id: number
  readonly seq: number
  readonly kind: "timeout" | "interval" | "raf"
  readonly callback: any
  readonly args: ReadonlyArray<any>
  dueAt: number
  readonly interval: number
  nativeHandle: any
  nativeIsRaf: boolean
}

export const normalizeDelay = (delay: unknown): number => {
  const n = Number(delay)
  return !Number.isFinite(n) || n < 0 ? 0 : n
}

export const pickEarliestDue = (
  timers: ReadonlyMap<number, TimerEntry>,
  rafTimers: ReadonlyMap<number, TimerEntry>,
  targetMonotonic: number
): TimerEntry | undefined => {
  let best: TimerEntry | undefined = undefined
  const consider = (entry: TimerEntry): void => {
    if (entry.dueAt > targetMonotonic) return
    if (
      best === undefined ||
      entry.dueAt < best.dueAt ||
      (entry.dueAt === best.dueAt && entry.seq < best.seq)
    ) {
      best = entry
    }
  }
  for (const entry of timers.values()) consider(entry)
  for (const entry of rafTimers.values()) consider(entry)
  return best
}

export interface MicrotaskFlusher {
  readonly flush: () => Promise<void>
  readonly close: () => void
}

/**
 * Macrotask microtask-drainer without 4ms HTML timer clamping.
 */
export const createMicrotaskFlusher = (isUninstalled: () => boolean): MicrotaskFlusher => {
  let flushChannel: MessageChannel | undefined = undefined
  const flushQueue: Array<() => void> = []

  if (typeof MessageChannel === "function") {
    flushChannel = new MessageChannel()
    flushChannel.port1.onmessage = () => {
      const resolve = flushQueue.shift()
      if (resolve !== undefined) resolve()
    }
    return {
      flush: () => {
        if (isUninstalled() || flushChannel === undefined) return Promise.resolve()
        return new Promise<void>((resolve) => {
          flushQueue.push(resolve)
          flushChannel!.port2.postMessage(undefined)
        })
      },
      close: () => {
        if (flushChannel !== undefined) {
          try {
            flushChannel.port1.close()
            flushChannel.port2.close()
          } catch {
            // ignore
          }
          flushChannel = undefined
        }
        while (flushQueue.length > 0) {
          flushQueue.shift()!()
        }
      }
    }
  }

  return {
    flush: () => Promise.resolve().then(() => Promise.resolve()),
    close: () => {}
  }
}
