import {
  HELPER_GLOBAL_KEY,
  type LocatorEnvelope,
  type LocatorOpMap,
  type LocatorOpName,
  type LocatorSpec,
  RESOLVE_HANDLE_SENTINEL_KEY,
  STRICT_MODE_ENVELOPE_TAG
} from "../../src/internal/browserProtocol.ts"
import { waitUntil } from "../shared/waitUntil.ts"
import {
  checkHitTarget,
  formatElementPreview,
  formatElementPreviews,
  isDisabled,
  isFillableControl,
  isHitUnobscured,
  isVisible
} from "./dom.ts"
import { viewportOffset, waitForStable } from "./geometry.ts"
import { locatorOps, strictEval, validateFileInput } from "./ops.ts"
import { isStrictModeFrameError, resolve, strictModeErr } from "./resolve.ts"

const wrapValue = <T>(value: T): T | LocatorEnvelope<T> =>
  value !== null && typeof value === "object"
    ? { [STRICT_MODE_ENVELOPE_TAG]: true, ok: true, value }
    : value

const handleStrictError = (err: unknown): LocatorEnvelope<never> => {
  if (isStrictModeFrameError(err)) {
    return {
      [STRICT_MODE_ENVELOPE_TAG]: true,
      ok: false,
      strictModeCount: err.count,
      ...(err.matches !== undefined ? { strictModeMatches: err.matches } : {})
    }
  }
  throw err
}

const run = <T>(fn: () => T | Promise<T>): T | LocatorEnvelope<T> | Promise<T | LocatorEnvelope<T>> => {
  try {
    const res = fn()
    if (
      res !== null &&
      (typeof res === "object" || typeof res === "function") &&
      typeof (res as PromiseLike<T>).then === "function"
    ) {
      return (res as Promise<T>).then(wrapValue, handleStrictError)
    }
    return wrapValue(res as T)
  } catch (err) {
    return handleStrictError(err)
  }
}

export interface LocatorHelper {
  readonly resolve: typeof resolve
  readonly isVisible: typeof isVisible
  readonly isDisabled: typeof isDisabled
  readonly isFillableControl: typeof isFillableControl
  readonly isHitUnobscured: typeof isHitUnobscured
  readonly checkHitTarget: typeof checkHitTarget
  readonly formatElementPreview: typeof formatElementPreview
  readonly waitUntil: typeof waitUntil
  readonly viewportOffset: typeof viewportOffset
  readonly waitForStable: typeof waitForStable
  readonly run: typeof run
  readonly strictErr: typeof strictModeErr
  readonly strictEval: typeof strictEval
  readonly resolveSingle: (
    spec: LocatorSpec,
    fileCount?: number | undefined
  ) => Element | string | null | Promise<Element | string | null>
  readonly call: <K extends LocatorOpName>(
    op: K,
    spec: LocatorSpec,
    args: LocatorOpMap[K]["args"]
  ) => unknown
}

export const createLocatorHelper = (): LocatorHelper => {
  const resolveSingle = (
    spec: LocatorSpec,
    fileCount?: number | undefined
  ): Element | string | null | Promise<Element | string | null> => {
    const encodeMultiple = (count: number, matches?: ReadonlyArray<string> | undefined): string =>
      JSON.stringify({
        [RESOLVE_HANDLE_SENTINEL_KEY]: "multiple",
        count,
        ...(matches !== undefined ? { matches } : {})
      })

    const probe = (): Element | string | undefined => {
      try {
        const els = resolve(document, spec)
        if (els.length === 0) return undefined
        if (els.length > 1) return encodeMultiple(els.length, formatElementPreviews(els))
        const el = els[0]
        if (fileCount !== undefined) {
          const validation = validateFileInput(el, fileCount)
          if (validation.status !== "ok") {
            return JSON.stringify({
              [RESOLVE_HANDLE_SENTINEL_KEY]: "invalid",
              status: validation.status
            })
          }
        }
        return el
      } catch (err) {
        if (isStrictModeFrameError(err)) return encodeMultiple(err.count, err.matches)
        throw err
      }
    }

    const res = waitUntil(probe)
    if (
      res !== null &&
      (typeof res === "object" || typeof res === "function") &&
      typeof (res as PromiseLike<Element | string | undefined>).then === "function"
    ) {
      return (res as Promise<Element | string | undefined>).then((v) => v !== undefined ? v : null)
    }
    return res !== undefined ? (res as Element | string) : null
  }

  const call = <K extends LocatorOpName>(
    op: K,
    spec: LocatorSpec,
    args: LocatorOpMap[K]["args"]
  ): unknown => {
    const handler = locatorOps[op] as (spec: LocatorSpec, ...rest: ReadonlyArray<unknown>) => unknown
    return run(() => handler(spec, ...args))
  }

  return {
    resolve,
    isVisible,
    isDisabled,
    isFillableControl,
    isHitUnobscured,
    checkHitTarget,
    formatElementPreview,
    waitUntil,
    viewportOffset,
    waitForStable,
    run,
    strictErr: strictModeErr,
    strictEval,
    resolveSingle,
    call
  }
}

export const getOrInstallLocatorHelper = (): LocatorHelper => {
  const key = Symbol.for(HELPER_GLOBAL_KEY)
  if (typeof globalThis !== "undefined") {
    const existing = (globalThis as Record<symbol, LocatorHelper | undefined>)[key]
    if (existing !== undefined) return existing
  }
  const helper = createLocatorHelper()
  if (typeof globalThis !== "undefined") {
    try {
      ;(globalThis as Record<symbol, LocatorHelper>)[key] = helper
    } catch {
      // ignore read-only globalThis
    }
  }
  return helper
}
