import type {
  ActionPointResult,
  BoundingBoxReadValue,
  BrowserPoint,
  FillActionResult,
  InjectFilePayloadsResult,
  LocatorOpMap,
  LocatorOpName,
  LocatorSpec,
  LocatorWaitState,
  SelectOptionCriterion,
  SelectOptionResult,
  SerializedFilePayload,
  StrictReadResult,
  WaitForResult
} from "../../src/internal/browserProtocol.ts"
import { waitUntil } from "../shared/waitUntil.ts"
import {
  checkHitTarget,
  formatElementPreview,
  formatElementPreviews,
  hasVisibleStyle,
  isDisabled,
  isFillableControl,
  isVisible
} from "./dom.ts"
import { type StableGeometry, viewportOffset, waitForStable } from "./geometry.ts"
import { resolve } from "./resolve.ts"

const waitForProbe = <T>(
  probe: () => T | Promise<T | undefined> | undefined,
  fallback: () => T
): T | Promise<T> => {
  const res = waitUntil(probe)
  if (
    res !== null &&
    (typeof res === "object" || typeof res === "function") &&
    typeof (res as PromiseLike<T | undefined>).then === "function"
  ) {
    return (res as Promise<T | undefined>).then((v) => v !== undefined ? v : fallback())
  }
  return res !== undefined ? (res as T) : fallback()
}

const strictRead = <T>(
  spec: LocatorSpec,
  read: (el: Element) => T
): StrictReadResult<T> | Promise<StrictReadResult<T>> =>
  waitForProbe<StrictReadResult<T>>(
    () => {
      const els = resolve(document, spec)
      if (els.length === 0) return undefined
      if (els.length > 1) return { status: "multiple", count: els.length, matches: formatElementPreviews(els) }
      return { status: "ok", value: read(els[0]) }
    },
    () => ({ status: "none" })
  )

type StrictWaitResult =
  | { readonly status: "ok"; readonly element: Element }
  | { readonly status: "multiple"; readonly count: number; readonly matches: ReadonlyArray<string> }
  | { readonly status: "none" }

export const strictEval = <T>(
  spec: LocatorSpec,
  fn: (el: Element) => T | Promise<T>
): StrictReadResult<T> | Promise<StrictReadResult<T>> => {
  const invoke = (found: StrictWaitResult): StrictReadResult<T> | Promise<StrictReadResult<T>> => {
    if (found.status !== "ok") return found
    const res = fn(found.element)
    if (
      res !== null &&
      (typeof res === "object" || typeof res === "function") &&
      typeof (res as PromiseLike<T>).then === "function"
    ) {
      return (res as Promise<T>).then((value) => ({ status: "ok", value }))
    }
    return { status: "ok", value: res as T }
  }
  const waited = waitForProbe<StrictWaitResult>(
    () => {
      const els = resolve(document, spec)
      if (els.length === 0) return undefined
      if (els.length > 1) return { status: "multiple", count: els.length, matches: formatElementPreviews(els) }
      return { status: "ok", element: els[0] }
    },
    () => ({ status: "none" })
  )
  if (
    waited !== null &&
    (typeof waited === "object" || typeof waited === "function") &&
    typeof (waited as PromiseLike<StrictWaitResult>).then === "function"
  ) {
    return (waited as Promise<StrictWaitResult>).then(invoke)
  }
  return invoke(waited as StrictWaitResult)
}

export const validateFileInput = (el: Element, fileCount: number): InjectFilePayloadsResult => {
  const win: any = (el && el.ownerDocument && el.ownerDocument.defaultView) || globalThis
  const HTMLInput = win.HTMLInputElement || (globalThis as any).HTMLInputElement
  if (
    typeof HTMLInput !== "function" ||
    !(el instanceof HTMLInput) ||
    String((el as HTMLInputElement).type || "").toLowerCase() !== "file"
  ) {
    return { status: "not-file-input" }
  }
  if (fileCount > 1 && !(el as HTMLInputElement).multiple) {
    return { status: "not-multiple" }
  }
  return { status: "ok" }
}

const injectFilePayloadsOnElement = (
  el: Element,
  payloads: ReadonlyArray<SerializedFilePayload>
): InjectFilePayloadsResult => {
  const validation = validateFileInput(el, payloads.length)
  if (validation.status !== "ok") return validation
  const win: any = (el && el.ownerDocument && el.ownerDocument.defaultView) || globalThis
  const DataTransferCtor = win.DataTransfer || (globalThis as any).DataTransfer
  const FileCtor = win.File || (globalThis as any).File
  const EventCtor = win.Event || (globalThis as any).Event
  const Uint8ArrayCtor = win.Uint8Array || (globalThis as any).Uint8Array
  if (typeof DataTransferCtor !== "function" || typeof FileCtor !== "function") {
    return {
      status: "unsupported",
      description: "DataTransfer or File constructor is unavailable in this browsing context"
    }
  }
  const dt = new DataTransferCtor()
  const decode = typeof win.atob === "function" ? win.atob.bind(win) : globalThis.atob
  for (let i = 0; i < payloads.length; i++) {
    const item = payloads[i]
    const bin = decode(item.base64)
    const bytes = new Uint8ArrayCtor(bin.length)
    for (let j = 0; j < bin.length; j++) {
      bytes[j] = bin.charCodeAt(j)
    }
    dt.items.add(new FileCtor([bytes], item.name, { type: item.mimeType || "" }))
  }
  ;(el as HTMLInputElement).files = dt.files
  el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }))
  el.dispatchEvent(new EventCtor("change", { bubbles: true }))
  return { status: "ok" }
}

const isElementChecked = (el: Element): boolean =>
  Boolean((el as HTMLInputElement).checked || el.getAttribute("aria-checked") === "true")

const waitForOp = (spec: LocatorSpec, targetState: LocatorWaitState): WaitForResult | Promise<WaitForResult> => {
  let lastCount = targetState === "detached" || targetState === "hidden" ? 1 : 0
  let lastVisible = targetState === "hidden"
  let lastVisibleCount = targetState === "hidden" ? 1 : 0
  let lastEl: Element | undefined = undefined
  const probe = (): WaitForResult | undefined => {
    const els = resolve(document, spec)
    const count = els.length
    let visibleCount = 0
    let firstVisible: Element | undefined = undefined
    for (let i = 0; i < count; i++) {
      if (isVisible(els[i])) {
        visibleCount++
        if (firstVisible === undefined) firstVisible = els[i]
      }
    }
    const visible = visibleCount > 0
    if ((targetState === "attached" || targetState === "visible") && count > 1) {
      return { count, visible, matches: formatElementPreviews(els) }
    }
    const ok = targetState === "attached"
      ? count === 1
      : targetState === "detached"
      ? count === 0
      : targetState === "visible"
      ? (count === 1 && visible)
      : (count === 0 || !visible)
    if (ok) return { count, visible }
    lastCount = count
    lastVisible = visible
    lastVisibleCount = visibleCount
    lastEl = targetState === "hidden" ? (firstVisible ?? els[0]) : els[0]
    return undefined
  }
  const fallback = (): WaitForResult => {
    const needsPreview = lastEl !== undefined &&
      !(targetState === "detached" && lastCount > 1) &&
      !(targetState === "hidden" && lastVisibleCount > 1)
    const preview = needsPreview ? formatElementPreview(lastEl) : ""
    return {
      count: lastCount,
      visible: lastVisible,
      ...(targetState === "hidden" ? { visibleCount: lastVisibleCount } : {}),
      ...(preview.length > 0 ? { preview } : {})
    }
  }
  return waitForProbe(probe, fallback)
}

const actionPointOp = (
  spec: LocatorSpec,
  force: boolean,
  requireEnabled: boolean,
  pos: BrowserPoint | null,
  toTop: boolean,
  targetChecked?: boolean | undefined
): ActionPointResult | Promise<ActionPointResult> => {
  let lastFailure: ActionPointResult = { status: "none" }
  let scrolledEl: Element | null = null

  const record = (res: ActionPointResult): undefined => {
    lastFailure = res
    return undefined
  }

  const probe = (): ActionPointResult | Promise<ActionPointResult | undefined> | undefined => {
    const els = resolve(document, spec)
    if (els.length === 0) return record({ status: "none" })
    if (els.length > 1) return { status: "multiple", count: els.length, matches: formatElementPreviews(els) }
    const el = els[0]
    if (!el.isConnected) return record({ status: "none" })
    if (targetChecked !== undefined && isElementChecked(el) === targetChecked) {
      return { status: "already-satisfied" }
    }
    const fail = (status: "not-visible" | "disabled"): ActionPointResult => ({
      status,
      preview: formatElementPreview(el)
    })
    if (!force && !isVisible(el)) return record(fail("not-visible"))
    if (!force && requireEnabled && isDisabled(el)) return record(fail("disabled"))
    let didScroll = false
    if (scrolledEl !== el) {
      scrolledEl = el
      if (typeof el.scrollIntoView === "function") {
        const win = el.ownerDocument && el.ownerDocument.defaultView
        const beforeX = win ? win.scrollX : undefined
        const beforeY = win ? win.scrollY : undefined
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        if (win && (win.scrollX !== beforeX || win.scrollY !== beforeY)) {
          didScroll = true
        }
      }
    }
    if (!force && didScroll && !isVisible(el)) return record(fail("not-visible"))

    const finish = (didWait: boolean, measured?: StableGeometry): ActionPointResult => {
      if (didWait && !force) {
        const curEls = resolve(document, spec)
        if (curEls.length === 0) return { status: "none" }
        if (curEls.length > 1) {
          return { status: "multiple", count: curEls.length, matches: formatElementPreviews(curEls) }
        }
        if (curEls[0] !== el) return { status: "none" }
        if (targetChecked !== undefined && isElementChecked(el) === targetChecked) {
          return { status: "already-satisfied" }
        }
        if (measured ? !hasVisibleStyle(el) : !isVisible(el)) return fail("not-visible")
        if (requireEnabled && isDisabled(el)) return fail("disabled")
      }
      const rect = measured ? measured.rect : el.getBoundingClientRect()
      if (!force && !(rect.width > 0 && rect.height > 0)) {
        return fail("not-visible")
      }
      const localX = pos ? rect.left + pos.x : rect.left + rect.width / 2
      const localY = pos ? rect.top + pos.y : rect.top + rect.height / 2
      if (!force) {
        const hit = checkHitTarget(el, localX, localY)
        if (!hit.ok) {
          return {
            status: "obscured",
            preview: formatElementPreview(el),
            ...(hit.blocker !== undefined ? { blocker: hit.blocker } : {})
          }
        }
      }
      const off = measured ? measured.offset : viewportOffset(el, toTop)
      return {
        status: "ok",
        point: { x: off.x + localX, y: off.y + localY },
        atTop: off.atTop,
        hopsAboveWindow: off.hopsAboveWindow
      }
    }

    if (force) return finish(false)

    const handleStableResult = (res: ActionPointResult): ActionPointResult | undefined => {
      if (
        res.status === "ok" ||
        res.status === "already-satisfied" ||
        res.status === "multiple" ||
        res.status === "unstable"
      ) {
        return res
      }
      return record(res)
    }

    const stable = waitForStable(el, toTop, finish)
    if (
      stable !== null &&
      (typeof stable === "object" || typeof stable === "function") &&
      typeof (stable as PromiseLike<ActionPointResult>).then === "function"
    ) {
      return (stable as Promise<ActionPointResult>).then(handleStableResult)
    }
    return handleStableResult(stable as ActionPointResult)
  }

  return waitForProbe(probe, () => lastFailure)
}

const fillOp = (
  spec: LocatorSpec,
  value: string,
  force: boolean
): FillActionResult | Promise<FillActionResult> => {
  let lastFailure: FillActionResult = { status: "none" }
  const record = (res: FillActionResult): undefined => {
    lastFailure = res
    return undefined
  }
  const probe = (): FillActionResult | undefined => {
    const els = resolve(document, spec)
    if (els.length === 0) return record({ status: "none" })
    if (els.length > 1) return { status: "multiple", count: els.length, matches: formatElementPreviews(els) }
    const el = els[0] as HTMLElement & { value?: string; readOnly?: boolean }
    if (!force && !isVisible(el)) return record({ status: "not-visible", preview: formatElementPreview(el) })
    if (!force && isDisabled(el)) return record({ status: "disabled", preview: formatElementPreview(el) })
    const tag = (el.tagName || "").toLowerCase()
    const isTextControl = isFillableControl(el)
    if (!isTextControl && !el.isContentEditable) {
      return { status: "not-editable" }
    }
    if (!force && isTextControl && el.readOnly === true) {
      return record({ status: "readonly", preview: formatElementPreview(el) })
    }
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
    }
    if (typeof el.focus === "function") el.focus()
    const win = (el.ownerDocument && el.ownerDocument.defaultView) as any
    if (isTextControl) {
      const proto = tag === "textarea"
        ? win && win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype
        : win && win.HTMLInputElement && win.HTMLInputElement.prototype
      const desc = proto && Object.getOwnPropertyDescriptor(proto, "value")
      if (desc && desc.set) {
        desc.set.call(el, value)
      } else {
        el.value = value
      }
    } else {
      el.textContent = value
    }
    const EventCtor = (win && win.Event) || Event
    el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }))
    el.dispatchEvent(new EventCtor("change", { bubbles: true }))
    return { status: "ok" }
  }
  return waitForProbe(probe, () => lastFailure)
}

const selectOptionOp = (
  spec: LocatorSpec,
  criteria: ReadonlyArray<SelectOptionCriterion>
): SelectOptionResult | Promise<SelectOptionResult> => {
  let lastFailure: SelectOptionResult = { status: "none" }
  const record = (res: SelectOptionResult): undefined => {
    lastFailure = res
    return undefined
  }
  const probe = (): SelectOptionResult | undefined => {
    const els = resolve(document, spec)
    if (els.length === 0) return record({ status: "none" })
    if (els.length > 1) return { status: "multiple", count: els.length, matches: formatElementPreviews(els) }
    const el = els[0] as HTMLSelectElement
    if ((el.tagName || "").toLowerCase() !== "select") {
      return { status: "not-select" }
    }
    if (!isVisible(el)) return record({ status: "not-visible", preview: formatElementPreview(el) })
    if (isDisabled(el)) return record({ status: "disabled", preview: formatElementPreview(el) })
    const options = Array.from(el.options || [])
    const matched: Array<HTMLOptionElement> = []
    for (const c of criteria) {
      const match = options.find((opt, i) =>
        (c.value === undefined || opt.value === c.value) &&
        (c.label === undefined || opt.label === c.label || opt.textContent?.trim() === c.label) &&
        (c.index === undefined || i === c.index)
      )
      if (!match) return record({ status: "option-not-found", preview: formatElementPreview(el) })
      matched.push(match)
      if (!el.multiple) break
    }
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
    }
    for (const opt of options) opt.selected = false
    const selected: Array<string> = []
    for (const match of matched) {
      match.selected = true
      selected.push(match.value)
    }
    const win = (el.ownerDocument && el.ownerDocument.defaultView) as any
    const EventCtor = (win && win.Event) || Event
    el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }))
    el.dispatchEvent(new EventCtor("change", { bubbles: true }))
    return { status: "ok", selected }
  }
  return waitForProbe(probe, () => lastFailure)
}

const readBoundingBox = (el: Element): BoundingBoxReadValue | null => {
  const r = el.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return null
  const off = viewportOffset(el, true)
  return {
    x: r.x + off.x,
    y: r.y + off.y,
    width: r.width,
    height: r.height,
    atTop: off.atTop,
    hopsAboveWindow: off.hopsAboveWindow,
    scrollX: off.scrollX,
    scrollY: off.scrollY
  }
}

type OpHandlers = {
  readonly [K in LocatorOpName]: (
    spec: LocatorSpec,
    ...args: LocatorOpMap[K]["args"]
  ) => LocatorOpMap[K]["result"] | Promise<LocatorOpMap[K]["result"]>
}

export const locatorOps: OpHandlers = {
  count: (spec, wait) =>
    wait === true
      ? waitForProbe(
        () => {
          const n = resolve(document, spec).length
          return n >= 1 ? n : undefined
        },
        () => 0
      )
      : resolve(document, spec).length,
  previews: (spec) => formatElementPreviews(resolve(document, spec)),
  isVisible: (spec) => {
    const els = resolve(document, spec)
    return els.length > 0 && isVisible(els[0])
  },
  allTextContents: (spec) => resolve(document, spec).map((el) => el.textContent ?? ""),
  allInnerTexts: (spec) => resolve(document, spec).map((el) => (el as HTMLElement).innerText ?? ""),
  waitFor: waitForOp,
  actionPoint: actionPointOp,
  fill: fillOp,
  selectOption: selectOptionOp,
  isEnabled: (spec) => strictRead(spec, (el) => !isDisabled(el)),
  isDisabled: (spec) => strictRead(spec, (el) => isDisabled(el)),
  isChecked: (spec) => strictRead(spec, isElementChecked),
  boundingBox: (spec, scroll) =>
    strictRead(spec, (el) => {
      if (scroll === true && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
      }
      return readBoundingBox(el)
    }),
  textContent: (spec) => strictRead(spec, (el) => el.textContent),
  innerText: (spec) => strictRead(spec, (el) => (el as HTMLElement).innerText ?? ""),
  innerHTML: (spec) => strictRead(spec, (el) => el.innerHTML),
  inputValue: (spec) => strictRead(spec, (el) => String((el as HTMLInputElement).value ?? "")),
  getAttribute: (spec, name) => strictRead(spec, (el) => el.getAttribute(name)),
  focus: (spec) =>
    strictRead(spec, (el) => {
      const htmlEl = el as HTMLElement
      if (typeof htmlEl.focus === "function") htmlEl.focus()
      return undefined
    }),
  blur: (spec) =>
    strictRead(spec, (el) => {
      const htmlEl = el as HTMLElement
      if (typeof htmlEl.blur === "function") htmlEl.blur()
      return undefined
    }),
  scrollIntoView: (spec) =>
    strictRead(spec, (el) => {
      if (typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
      }
      return undefined
    }),
  injectFilePayloads: (spec, payloads) => strictRead(spec, (el) => injectFilePayloadsOnElement(el, payloads))
}
