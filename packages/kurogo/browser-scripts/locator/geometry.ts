import type { ActionPointResult } from "../../src/internal/browserProtocol.ts"
import { getNativeClock } from "../shared/waitUntil.ts"
import { formatElementPreview } from "./dom.ts"

export interface ViewportOffset {
  readonly x: number
  readonly y: number
  readonly atTop: boolean
  readonly hopsAboveWindow: number
  readonly scrollX: number | undefined
  readonly scrollY: number | undefined
}

export const viewportOffset = (el: Element, toTop: boolean): ViewportOffset => {
  let x = 0
  let y = 0
  let hopsAboveWindow = 0
  let win: Window | null = el.ownerDocument && el.ownerDocument.defaultView
  const selfWin = typeof window !== "undefined" ? window : null
  let reachedSelf = win === selfWin
  let atTop = true
  while (win) {
    if (!toTop && reachedSelf) break
    if (toTop) {
      let isTop = false
      try {
        isTop = win === win.top
      } catch {
        // cross-origin access throws
      }
      if (isTop) break
    }
    let frameEl: Element | null = null
    try {
      frameEl = win.frameElement
    } catch {
      // cross-origin access throws
    }
    if (!frameEl) {
      if (toTop) atTop = false
      break
    }
    const r = frameEl.getBoundingClientRect()
    const pWin = frameEl.ownerDocument && frameEl.ownerDocument.defaultView
    const cs = pWin && typeof pWin.getComputedStyle === "function" ? pWin.getComputedStyle(frameEl) : null
    const bl = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0
    const bt = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0
    const pl = cs ? (parseFloat(cs.paddingLeft) || 0) : 0
    const pt = cs ? (parseFloat(cs.paddingTop) || 0) : 0
    x += r.left + bl + pl
    y += r.top + bt + pt
    if (reachedSelf) hopsAboveWindow++
    win = pWin
    if (win === selfWin) reachedSelf = true
  }
  const scrollX = toTop && atTop && win ? (win.scrollX || 0) : undefined
  const scrollY = toTop && atTop && win ? (win.scrollY || 0) : undefined
  return { x, y, atTop, hopsAboveWindow, scrollX, scrollY }
}

interface MeasuredBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export const waitForStable = (
  el: Element,
  toTop: boolean,
  onStable: (didWait: boolean) => ActionPointResult,
  sliceMs = 500
): ActionPointResult | Promise<ActionPointResult> => {
  const native = getNativeClock()
  const doc = el.ownerDocument || (typeof document !== "undefined" ? document : null)
  const win = (doc && doc.defaultView) || (typeof window !== "undefined" ? window : null)
  const raf = (native && native.requestAnimationFrame) ||
    (typeof requestAnimationFrame === "function" ? requestAnimationFrame : undefined) ||
    (win && typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame.bind(win) : undefined)
  if (typeof raf !== "function") {
    return onStable(false)
  }
  const cancelRaf = (native && native.cancelAnimationFrame) ||
    (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined) ||
    (win && typeof win.cancelAnimationFrame === "function" ? win.cancelAnimationFrame.bind(win) : undefined)
  const _setTimeout = (native && native.setTimeout) ||
    (typeof setTimeout === "function" ? setTimeout : undefined)
  const _clearTimeout = (native && native.clearTimeout) ||
    (typeof clearTimeout === "function" ? clearTimeout : undefined)
  const nowMs = (native && native.performanceNow) ||
    (typeof performance !== "undefined" && typeof performance.now === "function"
      ? () => performance.now()
      : () => Date.now())
  const isHiddenDoc = (): boolean =>
    Boolean((doc && doc.hidden === true) || (typeof document !== "undefined" && document.hidden === true))

  const scheduleFrame = (fn: () => void): void => {
    let fired = false
    let rafId: any = null
    let timerId: any = null
    const onFire = (): void => {
      if (fired) return
      fired = true
      if (rafId !== null && cancelRaf) {
        try {
          cancelRaf(rafId)
        } catch {
          // ignore
        }
      }
      if (timerId !== null && _clearTimeout) {
        try {
          _clearTimeout(timerId)
        } catch {
          // ignore
        }
      }
      fn()
    }
    if (isHiddenDoc() && _setTimeout) {
      timerId = _setTimeout(onFire, 16)
    } else {
      rafId = raf(onFire)
      if (_setTimeout) {
        timerId = _setTimeout(onFire, 100)
      }
    }
  }

  return new Promise<ActionPointResult>((resolvePromise, rejectPromise) => {
    const deadline = nowMs() + sliceMs
    const measureBox = (): MeasuredBox | null => {
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return null
      const off = viewportOffset(el, toTop)
      return { x: r.left + off.x, y: r.top + off.y, width: r.width, height: r.height }
    }
    let lastBox: MeasuredBox | null = isHiddenDoc() ? measureBox() : null
    const step = (): void => {
      try {
        if (!el.isConnected) {
          resolvePromise({ status: "none" })
          return
        }
        const box = measureBox()
        if (!box) {
          resolvePromise({ status: "not-visible", preview: formatElementPreview(el) })
          return
        }
        if (
          lastBox !== null &&
          lastBox.x === box.x &&
          lastBox.y === box.y &&
          lastBox.width === box.width &&
          lastBox.height === box.height
        ) {
          resolvePromise(onStable(true))
          return
        }
        if (lastBox !== null && nowMs() >= deadline) {
          resolvePromise({ status: "unstable", preview: formatElementPreview(el) })
          return
        }
        lastBox = box
        scheduleFrame(step)
      } catch (err) {
        rejectPromise(err)
      }
    }
    scheduleFrame(step)
  })
}
