/**
 * Shared wire constants and types exchanged between Node-side kurogo drivers
 * and the Rolldown-bundled browser scripts under `packages/kurogo/browser-scripts/`.
 *
 * Must remain pure TypeScript with zero Node or Effect runtime imports so both
 * Node and browser TypeScript projects can import from it cleanly.
 */

/** @internal */
export const STRICT_MODE_ENVELOPE_TAG = "__kurogo_locator_envelope__" as const

/** @internal */
export const RESOLVE_HANDLE_SENTINEL_KEY = "__kurogo_resolve_handle__" as const

/** @internal */
export const HELPER_GLOBAL_KEY = "__kurogo_locator_v4" as const

/** @internal */
export interface SerializedFilePayload {
  readonly name: string
  readonly mimeType: string
  readonly base64: string
}

/** @internal */
export type InjectFilePayloadsResult =
  | { readonly status: "ok" }
  | { readonly status: "not-file-input" }
  | { readonly status: "not-multiple" }
  | { readonly status: "unsupported"; readonly description: string }

/**
 * Self-contained browser-side function that validates and injects serialized
 * file payloads into `<input type="file">` using the element's own realm.
 *
 * Must remain self-contained (no external helper references) because
 * `files.ts` serializes it via `Function.prototype.toString` for standalone
 * `FileChooser.setFiles` calls as well as bundling it into locator scripts.
 *
 * @internal
 */
export const injectFilePayloadsOnElement = function(
  el: Element,
  payloads: ReadonlyArray<SerializedFilePayload>
): InjectFilePayloadsResult {
  const win: any = (el && el.ownerDocument && el.ownerDocument.defaultView) || globalThis
  const HTMLInput = win.HTMLInputElement || (globalThis as any).HTMLInputElement
  if (
    typeof HTMLInput !== "function" ||
    !(el instanceof HTMLInput) ||
    String((el as HTMLInputElement).type || "").toLowerCase() !== "file"
  ) {
    return { status: "not-file-input" }
  }
  if (payloads.length > 1 && !(el as HTMLInputElement).multiple) {
    return { status: "not-multiple" }
  }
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

/** @internal */
export interface SerializedTextMatcher {
  readonly kind: "string" | "regex"
  readonly value: string
  readonly flags?: string | undefined
  readonly exact?: boolean | undefined
}

/** @internal */
export interface SerializedRoleOptions {
  readonly name?: SerializedTextMatcher | undefined
  readonly checked?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly expanded?: boolean | undefined
  readonly pressed?: boolean | undefined
  readonly selected?: boolean | undefined
  readonly level?: number | undefined
  readonly includeHidden?: boolean | undefined
}

/** @internal */
export type LocatorSpec =
  | { readonly _tag: "Css"; readonly selector: string }
  | { readonly _tag: "Role"; readonly role: string; readonly options?: SerializedRoleOptions | undefined }
  | { readonly _tag: "Text"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "Label"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "Placeholder"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "TestId"; readonly matcher: SerializedTextMatcher }
  | { readonly _tag: "Chain"; readonly parent: LocatorSpec; readonly child: LocatorSpec }
  | {
    readonly _tag: "Filter"
    readonly base: LocatorSpec
    readonly has?: LocatorSpec | undefined
    readonly hasNot?: LocatorSpec | undefined
    readonly hasText?: SerializedTextMatcher | undefined
    readonly hasNotText?: SerializedTextMatcher | undefined
  }
  | { readonly _tag: "And"; readonly left: LocatorSpec; readonly right: LocatorSpec }
  | { readonly _tag: "Or"; readonly left: LocatorSpec; readonly right: LocatorSpec }
  | { readonly _tag: "Nth"; readonly base: LocatorSpec; readonly index: number }
  | { readonly _tag: "InFrame"; readonly frameChain: ReadonlyArray<LocatorSpec>; readonly inner: LocatorSpec }

/** @internal */
export type LocatorWaitState = "attached" | "detached" | "visible" | "hidden"

/** @internal */
export interface BrowserPoint {
  readonly x: number
  readonly y: number
}

interface BrowserBoundingBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** @internal */
export interface BoundingBoxReadValue extends BrowserBoundingBox {
  readonly atTop?: boolean | undefined
  readonly hopsAboveWindow?: number | undefined
  readonly scrollX?: number | undefined
  readonly scrollY?: number | undefined
}

/** @internal */
export interface StrictReadResult<T> {
  readonly status: "none" | "multiple" | "ok"
  readonly count?: number | undefined
  readonly matches?: ReadonlyArray<string> | undefined
  readonly value?: T | undefined
}

/** @internal */
export interface WaitForResult {
  readonly count: number
  readonly visible: boolean
  readonly visibleCount?: number | undefined
  readonly matches?: ReadonlyArray<string> | undefined
  readonly preview?: string | undefined
}

/** @internal */
export interface ActionPointResult {
  readonly status:
    | "none"
    | "multiple"
    | "not-visible"
    | "disabled"
    | "obscured"
    | "unstable"
    | "already-satisfied"
    | "ok"
  readonly count?: number | undefined
  readonly matches?: ReadonlyArray<string> | undefined
  readonly preview?: string | undefined
  readonly blocker?: string | undefined
  readonly point?: BrowserPoint | undefined
  readonly atTop?: boolean | undefined
  readonly hopsAboveWindow?: number | undefined
}

/** @internal */
export interface FillActionResult {
  readonly status: "none" | "multiple" | "not-visible" | "disabled" | "readonly" | "not-editable" | "ok"
  readonly count?: number | undefined
  readonly matches?: ReadonlyArray<string> | undefined
  readonly preview?: string | undefined
}

/** @internal */
export interface SelectOptionCriterion {
  readonly value?: string | undefined
  readonly label?: string | undefined
  readonly index?: number | undefined
}

/** @internal */
export interface SelectOptionResult {
  readonly status:
    | "none"
    | "multiple"
    | "not-visible"
    | "disabled"
    | "not-select"
    | "option-not-found"
    | "ok"
  readonly count?: number | undefined
  readonly matches?: ReadonlyArray<string> | undefined
  readonly preview?: string | undefined
  readonly selected?: ReadonlyArray<string> | undefined
}

/** @internal */
export interface LocatorOpMap {
  readonly count: {
    readonly args: readonly [wait?: true]
    readonly result: number
  }
  readonly previews: {
    readonly args: readonly []
    readonly result: ReadonlyArray<string>
  }
  readonly isVisible: {
    readonly args: readonly []
    readonly result: boolean
  }
  readonly allTextContents: {
    readonly args: readonly []
    readonly result: ReadonlyArray<string>
  }
  readonly allInnerTexts: {
    readonly args: readonly []
    readonly result: ReadonlyArray<string>
  }
  readonly waitFor: {
    readonly args: readonly [targetState: LocatorWaitState]
    readonly result: WaitForResult
  }
  readonly actionPoint: {
    readonly args: readonly [
      force: boolean,
      requireEnabled: boolean,
      pos: BrowserPoint | null,
      toTop: boolean,
      targetChecked?: boolean | undefined
    ]
    readonly result: ActionPointResult
  }
  readonly fill: {
    readonly args: readonly [value: string, force: boolean]
    readonly result: FillActionResult
  }
  readonly selectOption: {
    readonly args: readonly [criteria: ReadonlyArray<SelectOptionCriterion>]
    readonly result: SelectOptionResult
  }
  readonly isEnabled: {
    readonly args: readonly []
    readonly result: StrictReadResult<boolean>
  }
  readonly isDisabled: {
    readonly args: readonly []
    readonly result: StrictReadResult<boolean>
  }
  readonly isChecked: {
    readonly args: readonly []
    readonly result: StrictReadResult<boolean>
  }
  readonly boundingBox: {
    readonly args: readonly [scroll?: true]
    readonly result: StrictReadResult<BoundingBoxReadValue | null>
  }
  readonly textContent: {
    readonly args: readonly []
    readonly result: StrictReadResult<string | null>
  }
  readonly innerText: {
    readonly args: readonly []
    readonly result: StrictReadResult<string>
  }
  readonly innerHTML: {
    readonly args: readonly []
    readonly result: StrictReadResult<string>
  }
  readonly inputValue: {
    readonly args: readonly []
    readonly result: StrictReadResult<string>
  }
  readonly getAttribute: {
    readonly args: readonly [name: string]
    readonly result: StrictReadResult<string | null>
  }
  readonly focus: {
    readonly args: readonly []
    readonly result: StrictReadResult<undefined>
  }
  readonly blur: {
    readonly args: readonly []
    readonly result: StrictReadResult<undefined>
  }
  readonly scrollIntoView: {
    readonly args: readonly []
    readonly result: StrictReadResult<undefined>
  }
  readonly injectFilePayloads: {
    readonly args: readonly [payloads: ReadonlyArray<SerializedFilePayload>]
    readonly result: StrictReadResult<InjectFilePayloadsResult>
  }
  readonly ariaSnapshot: {
    readonly args: readonly [options: AriaSnapshotOptions | null]
    readonly result: StrictReadResult<string>
  }
}

/** @internal */
export interface AriaSnapshotOptions {
  readonly maxNodes?: number | undefined
  readonly maxDepth?: number | undefined
  readonly maxTextLength?: number | undefined
  readonly maxChars?: number | undefined
}

/** @internal */
export type LocatorOpName = keyof LocatorOpMap

/** @internal */
export type LocatorEnvelope<R> =
  | { readonly [STRICT_MODE_ENVELOPE_TAG]: true; readonly miss: true }
  | { readonly [STRICT_MODE_ENVELOPE_TAG]: true; readonly ok: true; readonly value: R }
  | {
    readonly [STRICT_MODE_ENVELOPE_TAG]: true
    readonly ok: false
    readonly strictModeCount?: unknown
    readonly strictModeMatches?: ReadonlyArray<string> | undefined
  }

/** @internal */
export type ClockMode = "paused" | "running" | "fixed"

/** @internal */
export interface BrowserClockConfig {
  readonly generation: number
  readonly mode: ClockMode
  readonly wallTime: number
  readonly wallOffsetMs: number
  readonly monotonicTime: number
  readonly fromInitScript: boolean
}

/** @internal */
export interface BrowserClockSnapshot {
  readonly mode: ClockMode
  readonly wallTime: number
  readonly wallOffsetMs: number
  readonly monotonicTime: number
  readonly pendingTimerCount: number
}

/** @internal */
export type BrowserClockCommand =
  | { readonly _tag: "GetState" }
  | { readonly _tag: "Pause"; readonly generation: number }
  | { readonly _tag: "PauseAt"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "Resume"; readonly generation: number }
  | { readonly _tag: "Adjust"; readonly deltaMs: number; readonly generation: number }
  | { readonly _tag: "FastForward"; readonly deltaMs: number; readonly generation: number }
  | { readonly _tag: "SetTime"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "SetSystemTime"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "SetFixedTime"; readonly targetWallTime: number; readonly generation: number }
  | { readonly _tag: "CancelAdvance" }
  | { readonly _tag: "Uninstall" }
