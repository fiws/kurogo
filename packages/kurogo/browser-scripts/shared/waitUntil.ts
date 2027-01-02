import { CLOCK_NATIVE_KEY } from "./clockKeys.ts"

export interface NativeClockHandle {
  readonly Date: DateConstructor
  readonly dateNow: () => number
  readonly performanceNow: () => number
  readonly setTimeout: (...args: Array<any>) => any
  readonly clearTimeout: (id: any) => void
  readonly setInterval: (...args: Array<any>) => any
  readonly clearInterval: (id: any) => void
  readonly requestAnimationFrame: ((cb: (ts: number) => void) => any) | undefined
  readonly cancelAnimationFrame: ((id: any) => void) | undefined
}

export const getNativeClock = (): NativeClockHandle | undefined =>
  typeof globalThis !== "undefined"
    ? (globalThis as Record<symbol, NativeClockHandle | undefined>)[Symbol.for(CLOCK_NATIVE_KEY)]
    : undefined

export const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === "object" || typeof value === "function") &&
  typeof (value as { readonly then?: unknown }).then === "function"

export const thenOr = <A, B>(
  value: A | Promise<A>,
  fn: (a: A) => B | Promise<B>
): B | Promise<B> => isThenable(value) ? (value as Promise<A>).then(fn) : fn(value as A)

/**
 * Shared browser-side `MutationObserver` + exponential-backoff polling helper
 * used by both locator auto-waiting and `waitForFunction`.
 *
 * Uses unpatched native timers stored by `BrowserClock` when installed so
 * paused browser clocks never deadlock automation waits.
 */
export const waitUntil = <T>(
  checkFn: () => T | Promise<T>,
  isReady: (v: T) => boolean = (v) => v !== undefined,
  sliceMs = 500
): T | undefined | Promise<T | undefined> => {
  const startWait = (): Promise<T | undefined> =>
    new Promise<T | undefined>((resolvePromise, rejectPromise) => {
      const native = getNativeClock()
      const _setTimeout = native ? native.setTimeout : setTimeout
      const _clearTimeout = native ? native.clearTimeout : clearTimeout
      const _perfNow = typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now.bind(performance)
        : Date.now.bind(Date)
      const nowMs = native ? native.performanceNow : _perfNow

      let done = false
      let checking = false
      let queued = false
      let mutTimer: ReturnType<typeof setTimeout> | null = null
      let pollTimer: ReturnType<typeof setTimeout> | null = null
      let obs: MutationObserver | null = null
      let lastMutAt = 0
      let delay = 4
      const deadline = nowMs() + sliceMs

      const cleanup = (): void => {
        done = true
        if (obs) {
          try {
            obs.disconnect()
          } catch {
            // ignore
          }
          obs = null
        }
        if (mutTimer !== null) {
          _clearTimeout(mutTimer)
          mutTimer = null
        }
        if (pollTimer !== null) {
          _clearTimeout(pollTimer)
          pollTimer = null
        }
      }

      const finish = (v: T | undefined): void => {
        if (!done) {
          cleanup()
          resolvePromise(v)
        }
      }

      const fail = (e: unknown): void => {
        if (!done) {
          cleanup()
          rejectPromise(e)
        }
      }

      const onMut = (): void => {
        if (done || mutTimer !== null) return
        const now = nowMs()
        if (now - lastMutAt >= 4) {
          lastMutAt = now
          run()
        } else {
          mutTimer = _setTimeout(() => {
            mutTimer = null
            lastMutAt = nowMs()
            run()
          }, 4)
        }
      }

      const handleResult = (res: T): void => {
        checking = false
        if (done) return
        if (isReady(res)) {
          finish(res)
          return
        }
        if (nowMs() >= deadline) {
          finish(undefined)
          return
        }
        if (queued) {
          queued = false
          onMut()
        }
      }

      const run = (): void => {
        if (done) return
        if (checking) {
          queued = true
          return
        }
        checking = true
        let res: T | Promise<T>
        try {
          res = checkFn()
        } catch (e) {
          fail(e)
          return
        }
        if (isThenable(res)) {
          res.then(handleResult, fail)
        } else {
          handleResult(res)
        }
      }

      const schedulePoll = (): void => {
        if (done) return
        const rem = deadline - nowMs()
        if (rem <= 0) {
          finish(undefined)
          return
        }
        const wait = Math.min(delay, rem)
        delay = Math.min(delay * 2, 50)
        pollTimer = _setTimeout(() => {
          pollTimer = null
          run()
          if (!done) schedulePoll()
        }, wait)
      }

      try {
        if (typeof document !== "undefined" && typeof MutationObserver === "function") {
          obs = new MutationObserver(onMut)
          obs.observe(document, { attributes: true, childList: true, subtree: true, characterData: true })
        }
      } catch {
        // ignore
      }
      schedulePoll()
    })

  const first = checkFn()
  if (isThenable(first)) {
    return first.then((v) => isReady(v) ? v : startWait())
  }
  return isReady(first) ? first : startWait()
}
