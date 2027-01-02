import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Hash from "effect/Hash"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import * as BrowserError from "../BrowserError.ts"
import type * as Locator from "../Locator.ts"
import {
  type AriaSnapshotOptions,
  HELPER_GLOBAL_KEY,
  type LocatorEnvelope,
  type LocatorOpMap,
  type LocatorOpName,
  type LocatorSpec,
  RESOLVE_HANDLE_SENTINEL_KEY,
  type SerializedRoleOptions,
  type SerializedTextMatcher,
  STRICT_MODE_ENVELOPE_TAG,
  type StrictReadResult
} from "./browserProtocol.ts"
import * as InternalEncoding from "./encoding.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalFiles from "./files.ts"
import * as BrowserScripts from "./generated/browserScripts.ts"
import * as InternalJs from "./js.ts"

/** @internal */
export const LocatorTypeId = "~kurogo/Locator" as const

const SpecSymbol = Symbol.for("kurogo/Locator/spec")
const InvalidReasonSymbol = Symbol.for("kurogo/Locator/invalidReason")
const DescriptionSymbol = Symbol.for("kurogo/Locator/description")

const TimeoutDiagnostic: Context.Reference<((detail: string) => void) | undefined> = Context.Reference<
  ((detail: string) => void) | undefined
>("kurogo/internal/TimeoutDiagnostic", {
  defaultValue: () => undefined
})

const recordTimeoutDiagnostic = (detail: string): Effect.Effect<void> =>
  Effect.flatMap(TimeoutDiagnostic, (record) => {
    record?.(detail)
    return Effect.void
  })

const normalizeStrictModeMatches = (matches: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(matches)) return undefined
  const filtered = matches.filter((item): item is string => Predicate.isString(item) && item.length > 0).slice(0, 5)
  return filtered.length > 0 ? filtered : undefined
}

const formatElementSubject = (preview?: string | undefined): string =>
  preview !== undefined && preview.length > 0 ? `element ${preview}` : "element"

const formatStatusDiagnostic = (res: {
  readonly status: string
  readonly preview?: string | undefined
  readonly blocker?: string | undefined
}): string | undefined => {
  switch (res.status) {
    case "none":
      return "no matching element found"
    case "not-visible":
      return `${formatElementSubject(res.preview)} is not visible`
    case "disabled":
      return `${formatElementSubject(res.preview)} is disabled`
    case "readonly":
      return `${formatElementSubject(res.preview)} is readonly`
    case "unstable":
      return `${formatElementSubject(res.preview)} is not stable`
    case "option-not-found":
      return `${formatElementSubject(res.preview)} does not have a matching option`
    case "obscured":
      return res.blocker !== undefined && res.blocker.length > 0
        ? `${formatElementSubject(res.preview)} is obscured by ${res.blocker}`
        : `${formatElementSubject(res.preview)} is obscured or outside the viewport`
    default:
      return undefined
  }
}

const recordStatusDiagnostic = (res: {
  readonly status: string
  readonly preview?: string | undefined
  readonly blocker?: string | undefined
}): Effect.Effect<void> => {
  const detail = formatStatusDiagnostic(res)
  return detail !== undefined ? recordTimeoutDiagnostic(detail) : Effect.void
}

const serializeTextMatcher = (
  input: string | RegExp,
  exact?: boolean | undefined
): SerializedTextMatcher =>
  input instanceof RegExp
    ? { kind: "regex", value: input.source, flags: input.flags }
    : { kind: "string", value: input, exact }

interface RoleInputOptions {
  readonly name?: string | RegExp | undefined
  readonly exact?: boolean | undefined
  readonly checked?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly expanded?: boolean | undefined
  readonly pressed?: boolean | undefined
  readonly selected?: boolean | undefined
  readonly level?: number | undefined
  readonly includeHidden?: boolean | undefined
}

const serializeRoleOptions = (
  options?: RoleInputOptions | undefined
): SerializedRoleOptions | undefined => {
  if (options === undefined) return undefined
  return {
    name: options.name !== undefined ? serializeTextMatcher(options.name, options.exact) : undefined,
    checked: options.checked,
    disabled: options.disabled,
    expanded: options.expanded,
    pressed: options.pressed,
    selected: options.selected,
    level: options.level,
    includeHidden: options.includeHidden
  }
}

const formatTextMatcher = (m: SerializedTextMatcher): string =>
  m.kind === "regex" ? `/${m.value}/${m.flags ?? ""}` : JSON.stringify(m.value)

const formatLocatorSpec = (spec: LocatorSpec): string => {
  switch (spec._tag) {
    case "Css":
      return spec.selector
    case "Role": {
      const name = spec.options?.name !== undefined ? `[name=${formatTextMatcher(spec.options.name)}]` : ""
      return `role=${spec.role}${name}`
    }
    case "Text":
      return `text=${formatTextMatcher(spec.matcher)}`
    case "Label":
      return `label=${formatTextMatcher(spec.matcher)}`
    case "Placeholder":
      return `placeholder=${formatTextMatcher(spec.matcher)}`
    case "TestId":
      return `testid=${formatTextMatcher(spec.matcher)}`
    case "Chain":
      return `${formatLocatorSpec(spec.parent)} >> ${formatLocatorSpec(spec.child)}`
    case "Filter": {
      const parts: Array<string> = []
      if (spec.has !== undefined) parts.push(`has=${formatLocatorSpec(spec.has)}`)
      if (spec.hasNot !== undefined) parts.push(`hasNot=${formatLocatorSpec(spec.hasNot)}`)
      if (spec.hasText !== undefined) parts.push(`hasText=${formatTextMatcher(spec.hasText)}`)
      if (spec.hasNotText !== undefined) parts.push(`hasNotText=${formatTextMatcher(spec.hasNotText)}`)
      return `${formatLocatorSpec(spec.base)} >> filter(${parts.join(", ")})`
    }
    case "And":
      return `${formatLocatorSpec(spec.left)} && ${formatLocatorSpec(spec.right)}`
    case "Or":
      return `${formatLocatorSpec(spec.left)} || ${formatLocatorSpec(spec.right)}`
    case "Nth":
      return `${formatLocatorSpec(spec.base)} >> nth=${spec.index}`
    case "InFrame":
      return `${spec.frameChain.map(formatLocatorSpec).join(" >> frame >> ")} >> ${formatLocatorSpec(spec.inner)}`
  }
}

interface InternalLocatorShape {
  readonly [SpecSymbol]: LocatorSpec
  readonly [InvalidReasonSymbol]: string | undefined
  readonly [DescriptionSymbol]: string | undefined
}

const getSpec = (locator: Locator.Locator): LocatorSpec => (locator as unknown as InternalLocatorShape)[SpecSymbol]

const getInvalidReason = (locator: Locator.Locator): string | undefined =>
  (locator as unknown as InternalLocatorShape)[InvalidReasonSymbol]

const getDescription = (locator: Locator.Locator): string | undefined =>
  (locator as unknown as InternalLocatorShape)[DescriptionSymbol]

const wrapSpec = (frameChain: ReadonlyArray<LocatorSpec>, spec: LocatorSpec): LocatorSpec =>
  frameChain.length === 0 ? spec : { _tag: "InFrame", frameChain, inner: spec }

const splitFrameChain = (
  spec: LocatorSpec
): { readonly frameChain: ReadonlyArray<LocatorSpec>; readonly inner: LocatorSpec } =>
  spec._tag === "InFrame"
    ? { frameChain: spec.frameChain, inner: spec.inner }
    : { frameChain: [], inner: spec }

const textMatcherEqual = (
  a: SerializedTextMatcher | undefined,
  b: SerializedTextMatcher | undefined
): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.kind === b.kind && a.value === b.value && a.flags === b.flags && a.exact === b.exact
}

const hashTextMatcher = (m: SerializedTextMatcher | undefined): number => {
  if (m === undefined) return 0
  let h = Hash.string(m.kind)
  h = Hash.combine(h, Hash.string(m.value))
  h = Hash.combine(h, Hash.hash(m.flags))
  return Hash.combine(h, Hash.hash(m.exact))
}

const roleOptionsEqual = (
  a: SerializedRoleOptions | undefined,
  b: SerializedRoleOptions | undefined
): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    textMatcherEqual(a.name, b.name) &&
    a.checked === b.checked &&
    a.disabled === b.disabled &&
    a.expanded === b.expanded &&
    a.pressed === b.pressed &&
    a.selected === b.selected &&
    Equal.equals(a.level, b.level) &&
    a.includeHidden === b.includeHidden
  )
}

const hashRoleOptions = (o: SerializedRoleOptions | undefined): number => {
  if (o === undefined) return 0
  let h = hashTextMatcher(o.name)
  h = Hash.combine(h, Hash.hash(o.checked))
  h = Hash.combine(h, Hash.hash(o.disabled))
  h = Hash.combine(h, Hash.hash(o.expanded))
  h = Hash.combine(h, Hash.hash(o.pressed))
  h = Hash.combine(h, Hash.hash(o.selected))
  h = Hash.combine(h, Hash.hash(o.level))
  return Hash.combine(h, Hash.hash(o.includeHidden))
}

const specsEqual = (a: LocatorSpec | undefined, b: LocatorSpec | undefined): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined || a._tag !== b._tag) return false
  switch (a._tag) {
    case "Css":
      return a.selector === (b as typeof a).selector
    case "Role":
      return a.role === (b as typeof a).role && roleOptionsEqual(a.options, (b as typeof a).options)
    case "Text":
    case "Label":
    case "Placeholder":
    case "TestId":
      return textMatcherEqual(a.matcher, (b as typeof a).matcher)
    case "Chain":
      return specsEqual(a.parent, (b as typeof a).parent) && specsEqual(a.child, (b as typeof a).child)
    case "Filter": {
      const other = b as typeof a
      return (
        specsEqual(a.base, other.base) &&
        specsEqual(a.has, other.has) &&
        specsEqual(a.hasNot, other.hasNot) &&
        textMatcherEqual(a.hasText, other.hasText) &&
        textMatcherEqual(a.hasNotText, other.hasNotText)
      )
    }
    case "And":
    case "Or":
      return specsEqual(a.left, (b as typeof a).left) && specsEqual(a.right, (b as typeof a).right)
    case "Nth":
      return Equal.equals(a.index, (b as typeof a).index) && specsEqual(a.base, (b as typeof a).base)
    case "InFrame":
      return frameChainsEqual(a.frameChain, (b as typeof a).frameChain) && specsEqual(a.inner, (b as typeof a).inner)
  }
}

const hashSpec = (spec: LocatorSpec | undefined): number => {
  if (spec === undefined) return 0
  let h = Hash.string(spec._tag)
  switch (spec._tag) {
    case "Css":
      return Hash.combine(h, Hash.string(spec.selector))
    case "Role":
      h = Hash.combine(h, Hash.string(spec.role))
      return Hash.combine(h, hashRoleOptions(spec.options))
    case "Text":
    case "Label":
    case "Placeholder":
    case "TestId":
      return Hash.combine(h, hashTextMatcher(spec.matcher))
    case "Chain":
      h = Hash.combine(h, hashSpec(spec.parent))
      return Hash.combine(h, hashSpec(spec.child))
    case "Filter":
      h = Hash.combine(h, hashSpec(spec.base))
      h = Hash.combine(h, hashSpec(spec.has))
      h = Hash.combine(h, hashSpec(spec.hasNot))
      h = Hash.combine(h, hashTextMatcher(spec.hasText))
      return Hash.combine(h, hashTextMatcher(spec.hasNotText))
    case "And":
    case "Or":
      h = Hash.combine(h, hashSpec(spec.left))
      return Hash.combine(h, hashSpec(spec.right))
    case "Nth":
      h = Hash.combine(h, Hash.number(spec.index))
      return Hash.combine(h, hashSpec(spec.base))
    case "InFrame": {
      for (const frame of spec.frameChain) {
        h = Hash.combine(h, hashSpec(frame))
      }
      return Hash.combine(h, hashSpec(spec.inner))
    }
  }
}

const frameChainsEqual = (
  a: ReadonlyArray<LocatorSpec>,
  b: ReadonlyArray<LocatorSpec>
): boolean => a.length === b.length && a.every((item, i) => specsEqual(item, b[i]))

const chainSpec = (parent: LocatorSpec, child: LocatorSpec): LocatorSpec =>
  parent._tag === "InFrame"
    ? { _tag: "InFrame", frameChain: parent.frameChain, inner: { _tag: "Chain", parent: parent.inner, child } }
    : { _tag: "Chain", parent, child }

const filterSpec = (
  base: LocatorSpec,
  options: {
    readonly has?: LocatorSpec | undefined
    readonly hasNot?: LocatorSpec | undefined
    readonly hasText?: SerializedTextMatcher | undefined
    readonly hasNotText?: SerializedTextMatcher | undefined
  }
): LocatorSpec =>
  base._tag === "InFrame"
    ? { _tag: "InFrame", frameChain: base.frameChain, inner: { _tag: "Filter", base: base.inner, ...options } }
    : { _tag: "Filter", base, ...options }

const nthSpec = (base: LocatorSpec, index: number): LocatorSpec =>
  base._tag === "InFrame"
    ? { _tag: "InFrame", frameChain: base.frameChain, inner: { _tag: "Nth", base: base.inner, index } }
    : { _tag: "Nth", base, index }

const LocatorProto = {
  [LocatorTypeId]: LocatorTypeId,
  ...Inspectable.BaseProto,
  toJSON(this: Locator.Locator): unknown {
    const description = getDescription(this)
    return description === undefined
      ? {
        _id: "kurogo/Locator",
        selector: this.selector
      }
      : {
        _id: "kurogo/Locator",
        selector: this.selector,
        description
      }
  },
  [Equal.symbol](this: Locator.Locator, that: unknown): boolean {
    if (!Predicate.hasProperty(that, LocatorTypeId)) return false
    const other = that as Locator.Locator
    return (
      getInvalidReason(this) === getInvalidReason(other) &&
      getDescription(this) === getDescription(other) &&
      specsEqual(getSpec(this), getSpec(other))
    )
  },
  [Hash.symbol](this: Locator.Locator): number {
    let h = Hash.string("kurogo/Locator")
    h = Hash.combine(h, Hash.hash(getInvalidReason(this)))
    h = Hash.combine(h, Hash.hash(getDescription(this)))
    h = Hash.combine(h, hashSpec(getSpec(this)))
    return Hash.optimize(h)
  },
  pipe(this: Locator.Locator) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const makePureLocator = (
  spec: LocatorSpec,
  invalidReason?: string | undefined,
  description?: string | undefined
): Locator.Locator => {
  const self = Object.create(LocatorProto)
  self.selector = formatLocatorSpec(spec)
  if (description !== undefined) {
    self.description = description
  }
  self[SpecSymbol] = spec
  self[InvalidReasonSymbol] = invalidReason
  self[DescriptionSymbol] = description
  return self
}

/** @internal */
export const describeLocator = (base: Locator.Locator, label: string): Locator.Locator =>
  makePureLocator(getSpec(base), getInvalidReason(base), label)

/** @internal */
export const css = (selector: string): Locator.Locator => makePureLocator({ _tag: "Css", selector })

/** @internal */
export const role = (roleName: Locator.AriaRole, options?: RoleInputOptions | undefined): Locator.Locator =>
  makePureLocator({ _tag: "Role", role: roleName, options: serializeRoleOptions(options) })

/** @internal */
export const text = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator.Locator => makePureLocator({ _tag: "Text", matcher: serializeTextMatcher(matcher, options?.exact) })

/** @internal */
export const label = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator.Locator => makePureLocator({ _tag: "Label", matcher: serializeTextMatcher(matcher, options?.exact) })

/** @internal */
export const placeholder = (
  matcher: string | RegExp,
  options?: { readonly exact?: boolean | undefined } | undefined
): Locator.Locator => makePureLocator({ _tag: "Placeholder", matcher: serializeTextMatcher(matcher, options?.exact) })

/** @internal */
export const testId = (id: string | RegExp): Locator.Locator =>
  makePureLocator({ _tag: "TestId", matcher: serializeTextMatcher(id, true) })

/** @internal */
export const findLocator = (parent: Locator.Locator, child: Locator.Locator): Locator.Locator => {
  const invalid = getInvalidReason(parent) ?? getInvalidReason(child)
  const description = getDescription(child)
  const pSpec = getSpec(parent)
  const cSpec = getSpec(child)
  if (cSpec._tag === "InFrame") {
    const [firstFrame, ...restFrames] = cSpec.frameChain
    if (pSpec._tag === "InFrame") {
      return makePureLocator(
        {
          _tag: "InFrame",
          frameChain: [...pSpec.frameChain, { _tag: "Chain", parent: pSpec.inner, child: firstFrame }, ...restFrames],
          inner: cSpec.inner
        },
        invalid,
        description
      )
    }
    return makePureLocator(
      {
        _tag: "InFrame",
        frameChain: [{ _tag: "Chain", parent: pSpec, child: firstFrame }, ...restFrames],
        inner: cSpec.inner
      },
      invalid,
      description
    )
  }
  return makePureLocator(chainSpec(pSpec, cSpec), invalid, description)
}

/** @internal */
export const inFrameLocator = (target: Locator.Locator, frame: Locator.Locator): Locator.Locator => {
  const invalid = getInvalidReason(target) ?? getInvalidReason(frame)
  const frameParts = splitFrameChain(getSpec(frame))
  const targetParts = splitFrameChain(getSpec(target))
  return makePureLocator(
    {
      _tag: "InFrame",
      frameChain: [...frameParts.frameChain, frameParts.inner, ...targetParts.frameChain],
      inner: targetParts.inner
    },
    invalid,
    getDescription(target)
  )
}

/** @internal */
export const filterLocator = (
  base: Locator.Locator,
  options: {
    readonly has?: Locator.Locator | undefined
    readonly hasNot?: Locator.Locator | undefined
    readonly hasText?: string | RegExp | undefined
    readonly hasNotText?: string | RegExp | undefined
  }
): Locator.Locator => {
  const spec = getSpec(base)
  const invalidReason = getInvalidReason(base)
  const baseChain = splitFrameChain(spec).frameChain

  const resolveSub = (
    other: Locator.Locator
  ): { readonly spec: LocatorSpec; readonly invalid?: string | undefined } => {
    const otherSpec = getSpec(other)
    const otherInvalid = getInvalidReason(other)
    if (otherInvalid !== undefined) return { spec: otherSpec, invalid: otherInvalid }
    const sub = splitFrameChain(otherSpec)
    if (sub.frameChain.length === 0) {
      return { spec: sub.inner }
    }
    if (
      baseChain.length <= sub.frameChain.length &&
      baseChain.every((fc, i) => specsEqual(fc, sub.frameChain[i]))
    ) {
      return { spec: wrapSpec(sub.frameChain.slice(baseChain.length), sub.inner) }
    }
    return { spec: otherSpec, invalid: "Cannot combine locators belonging to different frames" }
  }

  const resolvedHas = options.has !== undefined ? resolveSub(options.has) : undefined
  const resolvedHasNot = options.hasNot !== undefined ? resolveSub(options.hasNot) : undefined
  const nextInvalid = invalidReason ?? resolvedHas?.invalid ?? resolvedHasNot?.invalid
  return makePureLocator(
    filterSpec(spec, {
      has: resolvedHas?.spec,
      hasNot: resolvedHasNot?.spec,
      hasText: options.hasText !== undefined ? serializeTextMatcher(options.hasText) : undefined,
      hasNotText: options.hasNotText !== undefined ? serializeTextMatcher(options.hasNotText) : undefined
    }),
    nextInvalid,
    getDescription(base)
  )
}

/** @internal */
export const combineLocator = (
  tag: "And" | "Or",
  left: Locator.Locator,
  right: Locator.Locator
): Locator.Locator => {
  const leftSpec = getSpec(left)
  const rightSpec = getSpec(right)
  const invalid = getInvalidReason(left) ?? getInvalidReason(right)
  const leftParts = splitFrameChain(leftSpec)
  const rightParts = splitFrameChain(rightSpec)
  if (invalid !== undefined) {
    return makePureLocator({ _tag: tag, left: leftSpec, right: rightSpec }, invalid)
  }
  if (!frameChainsEqual(leftParts.frameChain, rightParts.frameChain)) {
    return makePureLocator(
      { _tag: tag, left: leftSpec, right: rightSpec },
      "Cannot combine locators belonging to different frames"
    )
  }
  return makePureLocator(
    wrapSpec(leftParts.frameChain, { _tag: tag, left: leftParts.inner, right: rightParts.inner }),
    undefined
  )
}

/** @internal */
export const nthLocator = (base: Locator.Locator, index: number): Locator.Locator =>
  makePureLocator(nthSpec(getSpec(base), index), getInvalidReason(base), getDescription(base))

const CALL_OP_FULL_DECL =
  `function(op, spec, args) { const __h = (${BrowserScripts.LOCATOR_HELPER_EXPR})(); return __h.call(op, spec, args); }`

const CALL_OP_CACHED_DECL =
  `function(op, spec, args) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; return __h ? __h.call(op, spec, args) : { ${STRICT_MODE_ENVELOPE_TAG}: true, miss: true }; }`

const ARIA_SNAPSHOT_FULL_DECL =
  `function(opts) { const __h = (${BrowserScripts.LOCATOR_HELPER_EXPR})(); return __h.ariaSnapshot(opts); }`

const ARIA_SNAPSHOT_CACHED_DECL =
  `function(opts) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; return __h ? __h.ariaSnapshot(opts) : { ${STRICT_MODE_ENVELOPE_TAG}: true, miss: true }; }`

const RESOLVE_HANDLE_CACHE_MISS_SENTINEL = JSON.stringify({ [RESOLVE_HANDLE_SENTINEL_KEY]: "miss" })

const makeResolveHandleDecl = (useCache: boolean, withFileCount: boolean): string => {
  const params = withFileCount ? "spec, fileCount" : "spec"
  return useCache
    ? `function(${params}) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; return __h ? __h.resolveSingle(${params}) : ${
      JSON.stringify(RESOLVE_HANDLE_CACHE_MISS_SENTINEL)
    }; }`
    : `function(${params}) { const __h = (${BrowserScripts.LOCATOR_HELPER_EXPR})(); return __h.resolveSingle(${params}); }`
}

const RESOLVE_HANDLE_FULL_DECL = makeResolveHandleDecl(false, false)
const RESOLVE_HANDLE_CACHED_DECL = makeResolveHandleDecl(true, false)
const RESOLVE_HANDLE_FILE_FULL_DECL = makeResolveHandleDecl(false, true)
const RESOLVE_HANDLE_FILE_CACHED_DECL = makeResolveHandleDecl(true, true)

const buildEvaluateElementFullDecl = (fn: (...args: Array<any>) => unknown): string =>
  `function(spec, ...extra) { const __h = (${BrowserScripts.LOCATOR_HELPER_EXPR})(); ${InternalJs.BUNDLER_NAME_GUARD} return __h.run(() => __h.strictEval(spec, (el) => (${fn.toString()})(el, ...extra))); }`

const buildEvaluateElementCachedDecl = (fn: (...args: Array<any>) => unknown): string =>
  `function(spec, ...extra) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; if (!__h) return { ${STRICT_MODE_ENVELOPE_TAG}: true, miss: true }; ${InternalJs.BUNDLER_NAME_GUARD} return __h.run(() => __h.strictEval(spec, (el) => (${fn.toString()})(el, ...extra))); }`

const buildEvaluateAllFullDecl = (fn: (...args: Array<any>) => unknown): string =>
  `function(spec, ...extra) { const __h = (${BrowserScripts.LOCATOR_HELPER_EXPR})(); ${InternalJs.BUNDLER_NAME_GUARD} return __h.run(() => { const els = __h.resolve(document, spec); return (${fn.toString()})(els, ...extra); }); }`

const buildEvaluateAllCachedDecl = (fn: (...args: Array<any>) => unknown): string =>
  `function(spec, ...extra) { const __h = typeof globalThis !== "undefined" ? globalThis[Symbol.for("${HELPER_GLOBAL_KEY}")] : undefined; if (!__h) return { ${STRICT_MODE_ENVELOPE_TAG}: true, miss: true }; ${InternalJs.BUNDLER_NAME_GUARD} return __h.run(() => { const els = __h.resolve(document, spec); return (${fn.toString()})(els, ...extra); }); }`

/** @internal */
export type ResolveElementHandleResult<Handle extends ElementHandle = ElementHandle> =
  | { readonly _tag: "Found"; readonly handle: Handle }
  | { readonly _tag: "None" }
  | { readonly _tag: "Multiple"; readonly count: number; readonly matches?: ReadonlyArray<string> | undefined }
  | { readonly _tag: "CacheMiss" }
  | { readonly _tag: "Invalid"; readonly status: string }

/** @internal */
export const decodeResolveHandleSentinel = (
  value: unknown
): ResolveElementHandleResult<never> | undefined => {
  if (typeof value !== "string" || !value.includes(RESOLVE_HANDLE_SENTINEL_KEY)) return undefined
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    const kind = parsed[RESOLVE_HANDLE_SENTINEL_KEY]
    if (kind === "miss") return { _tag: "CacheMiss" }
    if (kind === "multiple") {
      const matches = normalizeStrictModeMatches(parsed.matches)
      return {
        _tag: "Multiple",
        count: Number(parsed.count ?? 2),
        ...(matches !== undefined ? { matches } : {})
      }
    }
    if (kind === "invalid" && typeof parsed.status === "string") {
      return { _tag: "Invalid", status: parsed.status }
    }
  } catch {
    // ignore non-sentinel strings
  }
  return undefined
}

/** @internal */
export interface ElementHandle {
  readonly evaluate: <Args extends ReadonlyArray<unknown>, R>(
    fn: (element: Element, ...args: Args) => R | Promise<R>,
    args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  readonly setInputFiles: (files: ReadonlyArray<string>) => Effect.Effect<void, BrowserError.BrowserError>
  readonly release: Effect.Effect<void>
}

/** @internal */
export interface LocatorDriver<Handle extends ElementHandle = ElementHandle> {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly isTransientError: (error: BrowserError.BrowserError) => boolean
  readonly getContextKey?: (() => unknown) | undefined
  readonly pointerCoordinateSpace?: "top-viewport" | "frame-viewport" | undefined
  readonly getFrameViewportOffset?:
    | ((options?: {
      readonly skipParents?: number | undefined
      readonly syncHitTest?: boolean | undefined
    }) => Effect.Effect<Locator.Point, BrowserError.BrowserError>)
    | undefined
  readonly callFunction: <R>(
    functionDeclaration: string,
    args: ReadonlyArray<unknown>
  ) => Effect.Effect<R, BrowserError.BrowserError>
  readonly resolveElementHandle: (
    functionDeclaration: string,
    args: ReadonlyArray<unknown>
  ) => Effect.Effect<ResolveElementHandleResult<Handle>, BrowserError.BrowserError>
  readonly dispatchClick: (
    point: Locator.Point,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly dispatchHover: (
    point: Locator.Point,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly keyboard: {
    readonly press: (
      key: string,
      options?: { readonly delay?: Duration.Input | undefined }
    ) => Effect.Effect<void, BrowserError.BrowserError>
    readonly type: (
      text: string | Redacted.Redacted<string>,
      options?: { readonly delay?: Duration.Input | undefined }
    ) => Effect.Effect<void, BrowserError.BrowserError>
  }
  readonly captureScreenshot: (options?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly clip?: Locator.BoundingBox | undefined
    readonly clipScrollOffset?: Locator.Point | undefined
    readonly omitBackground?: boolean | undefined
  }) => Effect.Effect<Uint8Array, BrowserError.BrowserError>
}

const MAX_TRANSIENT_RETRIES = 20

/** @internal */
export interface FrameLocatorOps<Handle extends ElementHandle = ElementHandle> {
  readonly withStrictHandle: <A>(
    locator: Locator.Locator,
    operation: string,
    use: (handle: Handle) => Effect.Effect<A, BrowserError.BrowserError>
  ) => Effect.Effect<A, BrowserError.BrowserError>
  readonly waitFor: (
    locator: Locator.Locator,
    state?: Locator.WaitState | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly count: (locator: Locator.Locator) => Effect.Effect<number, BrowserError.BrowserError>
  readonly all: (locator: Locator.Locator) => Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError>
  readonly isVisible: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isHidden: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isEnabled: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isDisabled: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly isChecked: (locator: Locator.Locator) => Effect.Effect<boolean, BrowserError.BrowserError>
  readonly boundingBox: (
    locator: Locator.Locator
  ) => Effect.Effect<Option.Option<Locator.BoundingBox>, BrowserError.BrowserError>
  readonly textContent: (
    locator: Locator.Locator
  ) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  readonly innerText: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  readonly innerHTML: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  readonly inputValue: (locator: Locator.Locator) => Effect.Effect<string, BrowserError.BrowserError>
  readonly getAttribute: (
    locator: Locator.Locator,
    name: string
  ) => Effect.Effect<Option.Option<string>, BrowserError.BrowserError>
  readonly allTextContents: (
    locator: Locator.Locator
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  readonly allInnerTexts: (
    locator: Locator.Locator
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  readonly click: (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly dblclick: (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly hover: (
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly focus: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  readonly blur: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  readonly fill: (
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly clear: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly press: (
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly pressSequentially: (
    locator: Locator.Locator,
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly check: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly uncheck: (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly selectOption: (
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ) => Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError>
  readonly setInputFiles: (
    locator: Locator.Locator,
    files: Locator.FileInput
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly scrollIntoViewIfNeeded: (locator: Locator.Locator) => Effect.Effect<void, BrowserError.BrowserError>
  readonly screenshot: (
    locator: Locator.Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ) => Effect.Effect<Uint8Array, BrowserError.BrowserError>
  readonly evaluateElement: <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (element: Element, ...args: Args) => R | Promise<R>,
    ...args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  readonly evaluateElementSchema: <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (element: Element, ...args: Args) => unknown,
    ...args: Args
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
  readonly evaluateAll: <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => R | Promise<R>,
    ...args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>
  readonly evaluateAllSchema: <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => unknown,
    ...args: Args
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>
  readonly ariaSnapshot: {
    (options?: AriaSnapshotOptions | undefined): Effect.Effect<string, BrowserError.BrowserError>
    (
      locator: Locator.Locator,
      options?: AriaSnapshotOptions | undefined
    ): Effect.Effect<string, BrowserError.BrowserError>
  }
}

/** @internal */
export const makeFrameLocatorOps = <Handle extends ElementHandle = ElementHandle>(
  driver: LocatorDriver<Handle>
): FrameLocatorOps<Handle> => {
  const retryTransient = <A>(
    effect: Effect.Effect<A, BrowserError.BrowserError>
  ): Effect.Effect<A, BrowserError.BrowserError> =>
    Effect.retry(effect, {
      times: MAX_TRANSIENT_RETRIES,
      schedule: InternalJs.pollSchedule,
      while: driver.isTransientError
    })

  const makeStrictModeError = (
    locator: Locator.Locator,
    count: number,
    matches?: unknown
  ): BrowserError.BrowserError => {
    const label = getDescription(locator)
    const boundedMatches = normalizeStrictModeMatches(matches)
    return InternalErrors.fromReason(
      new BrowserError.StrictModeError({
        selector: locator.selector,
        count,
        ...(boundedMatches !== undefined ? { matches: boundedMatches } : {}),
        ...(label !== undefined
          ? {
            description: `Strict mode violation: locator "${label}" (${locator.selector}) resolved to ${count} elements`
          }
          : {})
      })
    )
  }

  const makeActionabilityError = (
    locator: Locator.Locator,
    action: string,
    detail: string
  ): BrowserError.BrowserError => {
    const label = getDescription(locator)
    return InternalErrors.fromReason(
      new BrowserError.ActionabilityError({
        selector: locator.selector,
        action,
        description: label !== undefined ? `[${label}] ${detail}` : detail
      })
    )
  }

  const withLocatorTimeout = (
    locator: Locator.Locator,
    operation: string
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.suspend(() => {
      let lastDiagnostic: string | undefined = undefined
      const label = getDescription(locator)
      const timed = effect.pipe(
        Effect.provideService(TimeoutDiagnostic, (detail) => {
          lastDiagnostic = detail
        }),
        InternalErrors.withDefaultTimeout(operation, locator.selector, driver.defaultTimeout)
      )
      return Effect.mapError(timed, (error) => {
        if (
          BrowserError.isBrowserError(error) &&
          error.reason._tag === "TimeoutError" &&
          error.reason.description === undefined
        ) {
          if (label === undefined && lastDiagnostic === undefined) return error
          const base = label !== undefined
            ? `${error.reason.operation}("${label}" [${locator.selector}]) timed out${
              error.reason.duration !== undefined ? ` after ${error.reason.duration}` : ""
            }`
            : error.reason.message
          const description = lastDiagnostic !== undefined ? `${base}: ${lastDiagnostic}` : base
          return InternalErrors.fromReason(
            new BrowserError.TimeoutError({
              operation: error.reason.operation,
              ...(error.reason.selector !== undefined ? { selector: error.reason.selector } : {}),
              ...(error.reason.duration !== undefined ? { duration: error.reason.duration } : {}),
              ...(error.reason.cause !== undefined ? { cause: error.reason.cause } : {}),
              description
            })
          )
        }
        return error
      })
    })

  const checkValid = (locator: Locator.Locator, action: string): Effect.Effect<void, BrowserError.BrowserError> => {
    const invalidReason = getInvalidReason(locator)
    return invalidReason !== undefined
      ? Effect.fail(makeActionabilityError(locator, action, invalidReason))
      : Effect.void
  }

  let helperPrimed = false
  let primedContextKey: unknown = undefined

  const isHelperPrimed = (): boolean => {
    if (!helperPrimed) return false
    if (driver.getContextKey !== undefined) {
      const key = driver.getContextKey()
      if (key === undefined || key !== primedContextKey) {
        helperPrimed = false
        primedContextKey = undefined
        return false
      }
    }
    return true
  }

  const markHelperPrimed = (contextKey: unknown): void => {
    if (driver.getContextKey === undefined || contextKey !== undefined) {
      helperPrimed = true
      primedContextKey = contextKey
    }
  }

  const invokeHelper = <R>(
    locator: Locator.Locator,
    getDecl: (useCache: boolean) => string,
    callArgs: ReadonlyArray<unknown>
  ): Effect.Effect<R, BrowserError.BrowserError> => {
    const invoke = (useCache: boolean): Effect.Effect<R, BrowserError.BrowserError> => {
      const contextKey = driver.getContextKey?.()
      return driver.callFunction<unknown>(getDecl(useCache), callArgs).pipe(
        Effect.flatMap((decoded) => {
          if (!useCache) {
            markHelperPrimed(contextKey)
          }
          if (
            typeof decoded === "object" &&
            decoded !== null &&
            STRICT_MODE_ENVELOPE_TAG in decoded &&
            (decoded as { readonly [STRICT_MODE_ENVELOPE_TAG]?: unknown })[STRICT_MODE_ENVELOPE_TAG] === true
          ) {
            const envelope = decoded as LocatorEnvelope<R>
            if (useCache && "miss" in envelope && envelope.miss === true) {
              helperPrimed = false
              primedContextKey = undefined
              return invoke(false)
            }
            if ("ok" in envelope && envelope.ok === false) {
              return Effect.fail(
                makeStrictModeError(locator, Number(envelope.strictModeCount ?? 2), envelope.strictModeMatches)
              )
            }
            if ("value" in envelope) {
              return Effect.succeed(envelope.value)
            }
          }
          return Effect.succeed(decoded as R)
        })
      )
    }
    return checkValid(locator, "resolve").pipe(
      Effect.andThen(driver.ensureOpen),
      Effect.andThen(Effect.suspend(() => invoke(isHelperPrimed())))
    )
  }

  const callOp = <K extends LocatorOpName>(
    locator: Locator.Locator,
    op: K,
    args: LocatorOpMap[K]["args"]
  ): Effect.Effect<LocatorOpMap[K]["result"], BrowserError.BrowserError> =>
    invokeHelper<LocatorOpMap[K]["result"]>(
      locator,
      (useCache) => useCache ? CALL_OP_CACHED_DECL : CALL_OP_FULL_DECL,
      [op, getSpec(locator), args]
    )

  const pollOp = <K extends LocatorOpName, A>(
    locator: Locator.Locator,
    op: K,
    args: LocatorOpMap[K]["args"],
    handle: (
      result: LocatorOpMap[K]["result"]
    ) => Effect.Effect<Option.Option<A>, BrowserError.BrowserError>
  ): Effect.Effect<A, BrowserError.BrowserError> =>
    InternalJs.pollOption(
      Effect.flatMap(retryTransient(callOp(locator, op, args)), handle)
    )

  type StrictReadOpName = {
    readonly [K in LocatorOpName]: LocatorOpMap[K]["result"] extends StrictReadResult<any> ? K : never
  }[LocatorOpName]

  type StrictReadValue<K extends StrictReadOpName> = LocatorOpMap[K]["result"] extends StrictReadResult<infer T> ? T
    : never

  const withStrictHandle = <A>(
    locator: Locator.Locator,
    operation: string,
    use: (handle: Handle) => Effect.Effect<A, BrowserError.BrowserError>,
    validateFileInputCount?: number | undefined
  ): Effect.Effect<A, BrowserError.BrowserError> => {
    const spec = getSpec(locator)
    const label = getDescription(locator)
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let acquired: Handle | undefined = undefined

        const resolveOnce = (
          useCache: boolean
        ): Effect.Effect<ResolveElementHandleResult<Handle>, BrowserError.BrowserError> => {
          const contextKey = driver.getContextKey?.()
          const decl = validateFileInputCount !== undefined
            ? (useCache ? RESOLVE_HANDLE_FILE_CACHED_DECL : RESOLVE_HANDLE_FILE_FULL_DECL)
            : (useCache ? RESOLVE_HANDLE_CACHED_DECL : RESOLVE_HANDLE_FULL_DECL)
          const callArgs = validateFileInputCount !== undefined ? [spec, validateFileInputCount] : [spec]
          return driver.resolveElementHandle(decl, callArgs).pipe(
            Effect.tap((res) =>
              Effect.sync(() => {
                if (!useCache && res._tag !== "CacheMiss") {
                  markHelperPrimed(contextKey)
                }
                if (res._tag === "Found") {
                  acquired = res.handle
                }
              })
            ),
            Effect.flatMap((res) => {
              if (useCache && res._tag === "CacheMiss") {
                helperPrimed = false
                primedContextKey = undefined
                return resolveOnce(false)
              }
              return Effect.succeed(res)
            }),
            Effect.catch((error) =>
              driver.isTransientError(error)
                ? Effect.succeed<ResolveElementHandleResult<Handle>>({ _tag: "None" })
                : Effect.fail(error)
            )
          )
        }

        return yield* restore(
          checkValid(locator, operation).pipe(
            Effect.andThen(driver.ensureOpen),
            Effect.andThen(
              InternalJs.pollOption(
                Effect.flatMap(
                  Effect.suspend(() => resolveOnce(isHelperPrimed())),
                  (res) => {
                    switch (res._tag) {
                      case "Found":
                        return Effect.succeed(Option.some(res.handle))
                      case "Multiple":
                        return Effect.fail(makeStrictModeError(locator, res.count, res.matches))
                      case "Invalid":
                        return InternalFiles.interpretInjectResult(
                          { status: res.status },
                          locator.selector,
                          operation,
                          label
                        ).pipe(Effect.as(Option.none<Handle>()))
                      case "None":
                      case "CacheMiss":
                        return recordTimeoutDiagnostic("no matching element found").pipe(
                          Effect.as(Option.none<Handle>())
                        )
                    }
                  }
                )
              )
            ),
            withLocatorTimeout(locator, operation),
            Effect.flatMap(use)
          )
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              acquired !== undefined
                ? Effect.forkDetach(acquired.release.pipe(Effect.ignoreCause), { startImmediately: true }).pipe(
                  Effect.asVoid
                )
                : Effect.void
            )
          )
        )
      })
    )
  }

  const waitFor = (
    locator: Locator.Locator,
    state: Locator.WaitState = "visible"
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    pollOp(locator, "waitFor", [state], (status) =>
      Effect.gen(function*() {
        if ((state === "attached" || state === "visible") && status.count > 1) {
          return yield* makeStrictModeError(locator, status.count, status.matches)
        }

        const satisfied = state === "attached"
          ? status.count === 1
          : state === "detached"
          ? status.count === 0
          : state === "visible"
          ? status.count === 1 && status.visible
          : status.count === 0 || !status.visible

        if (satisfied) return Option.some(undefined)

        const visibleCount = status.visibleCount ?? status.count
        const detail = state === "attached"
          ? "no matching element found"
          : state === "visible"
          ? (status.count === 0
            ? "no matching element found"
            : `${formatElementSubject(status.preview)} is not visible`)
          : state === "detached"
          ? (status.count > 1
            ? `${status.count} matching elements are still attached`
            : `${formatElementSubject(status.preview)} is still attached`)
          : visibleCount > 1
          ? `${visibleCount} matching elements are still visible`
          : `${formatElementSubject(status.preview)} is still visible`
        yield* recordTimeoutDiagnostic(detail)
        return Option.none<void>()
      })).pipe(withLocatorTimeout(locator, "waitFor"))

  const handleStrictReadResult = <T>(
    locator: Locator.Locator,
    result: StrictReadResult<T>
  ): Effect.Effect<Option.Option<T>, BrowserError.BrowserError> => {
    if (result.status === "multiple") {
      return Effect.fail(makeStrictModeError(locator, result.count ?? 2, result.matches))
    }
    if (result.status === "ok") {
      return Effect.succeed(Option.some(result.value as T))
    }
    return recordTimeoutDiagnostic("no matching element found").pipe(Effect.as(Option.none<T>()))
  }

  const waitForStrictReadUntimed = <K extends StrictReadOpName>(
    locator: Locator.Locator,
    op: K,
    args: LocatorOpMap[K]["args"]
  ): Effect.Effect<StrictReadValue<K>, BrowserError.BrowserError> =>
    pollOp(
      locator,
      op,
      args,
      (result) => handleStrictReadResult(locator, result as StrictReadResult<StrictReadValue<K>>)
    )

  const waitForStrictRead = <K extends StrictReadOpName>(
    locator: Locator.Locator,
    operation: string,
    op: K,
    args: LocatorOpMap[K]["args"]
  ): Effect.Effect<StrictReadValue<K>, BrowserError.BrowserError> =>
    waitForStrictReadUntimed(locator, op, args).pipe(withLocatorTimeout(locator, operation))

  const pollActionPoint = (
    locator: Locator.Locator,
    options?: {
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
      readonly requireEnabled?: boolean | undefined
      readonly targetChecked?: boolean | undefined
    }
  ): Effect.Effect<Locator.Point | undefined, BrowserError.BrowserError> => {
    const force = options?.force === true
    const requireEnabled = options?.requireEnabled === true
    const pos = options?.position ?? null
    const toTop = driver.pointerCoordinateSpace !== "frame-viewport"
    const args: LocatorOpMap["actionPoint"]["args"] = options?.targetChecked !== undefined
      ? [force, requireEnabled, pos, toTop, options.targetChecked]
      : [force, requireEnabled, pos, toTop]
    return pollOp(locator, "actionPoint", args, (res) =>
      Effect.gen(function*() {
        if (res.status === "multiple") {
          return yield* makeStrictModeError(locator, res.count ?? 2, res.matches)
        }
        if (res.status === "already-satisfied") {
          return Option.some<Locator.Point | undefined>(undefined)
        }
        if (res.status === "ok" && res.point !== undefined) {
          if (toTop && res.atTop === false && driver.getFrameViewportOffset !== undefined) {
            const frameOff = yield* driver.getFrameViewportOffset({
              skipParents: res.hopsAboveWindow,
              syncHitTest: true
            })
            return Option.some<Locator.Point | undefined>({
              x: res.point.x + frameOff.x,
              y: res.point.y + frameOff.y
            })
          }
          return Option.some<Locator.Point | undefined>(res.point)
        }
        yield* recordStatusDiagnostic(res)
        return Option.none<Locator.Point | undefined>()
      }))
  }

  const waitForActionPoint = (
    locator: Locator.Locator,
    action: string,
    options?: {
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
      readonly requireEnabled?: boolean | undefined
    }
  ): Effect.Effect<Locator.Point, BrowserError.BrowserError> =>
    pollActionPoint(locator, options).pipe(
      withLocatorTimeout(locator, action),
      Effect.map((point) => point!)
    )

  const count = (locator: Locator.Locator): Effect.Effect<number, BrowserError.BrowserError> =>
    retryTransient(callOp(locator, "count", []))

  const all = (locator: Locator.Locator): Effect.Effect<ReadonlyArray<Locator.Locator>, BrowserError.BrowserError> =>
    Effect.map(count(locator), (n) => Array.from({ length: n }, (_, index) => nthLocator(locator, index)))

  const isVisible = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    retryTransient(callOp(locator, "isVisible", []))

  const isHidden = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    Effect.map(isVisible(locator), (v) => !v)

  const isEnabled = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "isEnabled", "isEnabled", [])

  const isDisabled = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "isDisabled", "isDisabled", [])

  const isCheckedUntimed = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    waitForStrictReadUntimed(locator, "isChecked", [])

  const isChecked = (locator: Locator.Locator): Effect.Effect<boolean, BrowserError.BrowserError> =>
    isCheckedUntimed(locator).pipe(withLocatorTimeout(locator, "isChecked"))

  const readBoundingBoxUntimed = (
    locator: Locator.Locator,
    scroll?: boolean | undefined
  ): Effect.Effect<
    Option.Option<{ readonly box: Locator.BoundingBox; readonly scrollOffset?: Locator.Point | undefined }>,
    BrowserError.BrowserError
  > =>
    Effect.flatMap(
      waitForStrictReadUntimed(locator, "boundingBox", scroll === true ? [true] : []),
      (
        raw
      ): Effect.Effect<
        Option.Option<{ readonly box: Locator.BoundingBox; readonly scrollOffset?: Locator.Point | undefined }>,
        BrowserError.BrowserError
      > => {
        if (raw === null || raw === undefined) return Effect.succeed(Option.none())
        if (raw.atTop === false && driver.getFrameViewportOffset !== undefined) {
          return Effect.map(
            driver.getFrameViewportOffset({ skipParents: raw.hopsAboveWindow }),
            (frameOff) =>
              Option.some({
                box: {
                  x: raw.x + frameOff.x,
                  y: raw.y + frameOff.y,
                  width: raw.width,
                  height: raw.height
                }
              })
          )
        }
        const scrollOffset = raw.scrollX !== undefined && raw.scrollY !== undefined
          ? { x: raw.scrollX, y: raw.scrollY }
          : undefined
        return Effect.succeed(
          Option.some({
            box: { x: raw.x, y: raw.y, width: raw.width, height: raw.height },
            scrollOffset
          })
        )
      }
    )

  const boundingBox = (
    locator: Locator.Locator
  ): Effect.Effect<Option.Option<Locator.BoundingBox>, BrowserError.BrowserError> =>
    readBoundingBoxUntimed(locator).pipe(
      withLocatorTimeout(locator, "boundingBox"),
      Effect.map(Option.map((entry) => entry.box))
    )

  const textContent = (
    locator: Locator.Locator
  ): Effect.Effect<Option.Option<string>, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "textContent", "textContent", []).pipe(Effect.map(Option.fromNullishOr))

  const innerText = (locator: Locator.Locator): Effect.Effect<string, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "innerText", "innerText", [])

  const innerHTML = (locator: Locator.Locator): Effect.Effect<string, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "innerHTML", "innerHTML", [])

  const inputValue = (locator: Locator.Locator): Effect.Effect<string, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "inputValue", "inputValue", [])

  const getAttribute = (
    locator: Locator.Locator,
    name: string
  ): Effect.Effect<Option.Option<string>, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "getAttribute", "getAttribute", [name]).pipe(
      Effect.map(Option.fromNullishOr)
    )

  const allTextContents = (
    locator: Locator.Locator
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError> =>
    retryTransient(callOp(locator, "allTextContents", []))

  const allInnerTexts = (
    locator: Locator.Locator
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError> =>
    retryTransient(callOp(locator, "allInnerTexts", []))

  const dispatchClick = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    action: string,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const point = yield* waitForActionPoint(locator, action, {
      position: options?.position,
      force: options?.force,
      requireEnabled: true
    })
    yield* driver.dispatchClick(point, {
      button: options?.button,
      clickCount: options?.clickCount,
      delay: options?.delay,
      modifiers: options?.modifiers
    })
  })

  const hover = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const point = yield* waitForActionPoint(locator, "hover", {
      position: options?.position,
      force: options?.force
    })
    yield* driver.dispatchHover(point, { modifiers: options?.modifiers })
  })

  const focusUntimed = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForStrictReadUntimed(locator, "focus", []).pipe(Effect.asVoid)

  const focus = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    focusUntimed(locator).pipe(withLocatorTimeout(locator, "focus"))

  const blur = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForStrictRead(locator, "blur", "blur", []).pipe(Effect.asVoid)

  const fillAction = (
    locator: Locator.Locator,
    action: "fill" | "clear",
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => {
    const raw = InternalEncoding.revealSecret(value)
    const force = options?.force === true
    return pollOp(locator, "fill", [raw, force], (res) =>
      Effect.gen(function*() {
        if (res.status === "multiple") {
          return yield* makeStrictModeError(locator, res.count ?? 2, res.matches)
        }
        if (res.status === "not-editable") {
          return yield* makeActionabilityError(
            locator,
            action,
            "element is not a fillable input, textarea, or contenteditable element"
          )
        }
        if (res.status === "ok") return Option.some(undefined)
        yield* recordStatusDiagnostic(res)
        return Option.none<void>()
      })).pipe(withLocatorTimeout(locator, action))
  }

  const fill = (
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => fillAction(locator, "fill", value, options)

  const clear = (
    locator: Locator.Locator,
    options?: { readonly force?: boolean | undefined }
  ): Effect.Effect<void, BrowserError.BrowserError> => fillAction(locator, "clear", "", options)

  const press = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* focusUntimed(locator).pipe(withLocatorTimeout(locator, "press"))
    yield* driver.keyboard.press(key, options)
  })

  const pressSequentially = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    yield* focusUntimed(locator).pipe(withLocatorTimeout(locator, "pressSequentially"))
    yield* driver.keyboard.type(textValue, options)
  })

  const setChecked = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    targetState: boolean,
    action: string,
    options?: { readonly force?: boolean | undefined }
  ): Effect.fn.Return<void, BrowserError.BrowserError> {
    const point = yield* pollActionPoint(locator, {
      force: options?.force,
      requireEnabled: true,
      targetChecked: targetState
    }).pipe(withLocatorTimeout(locator, action))
    if (point !== undefined) {
      yield* driver.dispatchClick(point)
    }
  })

  const selectOption = (
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ): Effect.Effect<ReadonlyArray<string>, BrowserError.BrowserError> => {
    const normalized: ReadonlyArray<{
      readonly value?: string | undefined
      readonly label?: string | undefined
      readonly index?: number | undefined
    }> = typeof values === "string"
      ? [{ value: values }]
      : Array.isArray(values)
      ? values.map((item) => typeof item === "string" ? { value: item } : item)
      : [
        values as {
          readonly value?: string | undefined
          readonly label?: string | undefined
          readonly index?: number | undefined
        }
      ]

    if (
      normalized.some(
        (c) =>
          c === null || typeof c !== "object" ||
          (c.value === undefined && c.label === undefined && c.index === undefined)
      )
    ) {
      return checkValid(locator, "selectOption").pipe(
        Effect.andThen(driver.ensureOpen),
        Effect.andThen(
          Effect.fail(
            makeActionabilityError(
              locator,
              "selectOption",
              "option selector must specify at least one of value, label, or index"
            )
          )
        )
      )
    }

    return pollOp(locator, "selectOption", [normalized], (res) =>
      Effect.gen(function*() {
        if (res.status === "multiple") {
          return yield* makeStrictModeError(locator, res.count ?? 2, res.matches)
        }
        if (res.status === "not-select") {
          return yield* makeActionabilityError(locator, "selectOption", "element is not a <select>")
        }
        if (res.status === "ok") {
          return Option.some(res.selected ?? [])
        }
        yield* recordStatusDiagnostic(res)
        return Option.none<ReadonlyArray<string>>()
      })).pipe(withLocatorTimeout(locator, "selectOption"))
  }

  const setInputFiles = (
    locator: Locator.Locator,
    files: Locator.FileInput
  ): Effect.Effect<void, BrowserError.BrowserError> => {
    const label = getDescription(locator)
    return Effect.flatMap(
      InternalFiles.normalizeFileInput(files, locator.selector, "setInputFiles", label),
      (normalized) => {
        if (normalized._tag === "Payloads") {
          const serialized = InternalFiles.serializeFilePayloads(normalized.payloads)
          return waitForStrictRead(locator, "setInputFiles", "injectFilePayloads", [serialized]).pipe(
            Effect.flatMap((result) =>
              InternalFiles.interpretInjectResult(result, locator.selector, "setInputFiles", label)
            )
          )
        }
        return withStrictHandle(
          locator,
          "setInputFiles",
          (handle) => handle.setInputFiles(normalized.paths),
          normalized.paths.length
        )
      }
    )
  }

  const scrollIntoViewIfNeededUntimed = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    waitForStrictReadUntimed(locator, "scrollIntoView", []).pipe(Effect.asVoid)

  const scrollIntoViewIfNeeded = (locator: Locator.Locator): Effect.Effect<void, BrowserError.BrowserError> =>
    scrollIntoViewIfNeededUntimed(locator).pipe(withLocatorTimeout(locator, "scrollIntoViewIfNeeded"))

  const screenshot = Effect.fnUntraced(function*(
    locator: Locator.Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ): Effect.fn.Return<Uint8Array, BrowserError.BrowserError> {
    const resolved = yield* readBoundingBoxUntimed(locator, true).pipe(
      withLocatorTimeout(locator, "screenshot")
    )
    if (Option.isNone(resolved)) {
      return yield* makeActionabilityError(locator, "screenshot", "element has zero bounding box")
    }
    return yield* driver.captureScreenshot({
      format: options?.format,
      quality: options?.quality,
      clip: resolved.value.box,
      clipScrollOffset: resolved.value.scrollOffset,
      omitBackground: options?.omitBackground
    })
  })

  const evaluateElement = <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (element: Element, ...args: Args) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
    InternalJs.pollOption(
      Effect.flatMap(
        retryTransient(
          invokeHelper<StrictReadResult<Awaited<R>>>(
            locator,
            (useCache) => useCache ? buildEvaluateElementCachedDecl(fn) : buildEvaluateElementFullDecl(fn),
            [getSpec(locator), ...args]
          )
        ),
        (result) => handleStrictReadResult(locator, result)
      )
    ).pipe(withLocatorTimeout(locator, "evaluateElement"))

  const evaluateElementSchema = <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (element: Element, ...args: Args) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]> =>
    Effect.flatMap(evaluateElement(locator, fn, ...args), InternalJs.decodeWithJsonSchema(schema))

  const evaluateAll = <Args extends ReadonlyArray<unknown>, R>(
    locator: Locator.Locator,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => R | Promise<R>,
    ...args: Args
  ): Effect.Effect<Awaited<R>, BrowserError.BrowserError> =>
    retryTransient(
      invokeHelper<Awaited<R>>(
        locator,
        (useCache) => useCache ? buildEvaluateAllCachedDecl(fn) : buildEvaluateAllFullDecl(fn),
        [getSpec(locator), ...args]
      )
    )

  const evaluateAllSchema = <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    locator: Locator.Locator,
    schema: S,
    fn: (elements: ReadonlyArray<Element>, ...args: Args) => unknown,
    ...args: Args
  ): Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]> =>
    Effect.flatMap(evaluateAll(locator, fn, ...args), InternalJs.decodeWithJsonSchema(schema))

  const captureDocumentAriaSnapshot = (
    options?: AriaSnapshotOptions | undefined
  ): Effect.Effect<string, BrowserError.BrowserError> => {
    const invoke = (useCache: boolean): Effect.Effect<string, BrowserError.BrowserError> => {
      const contextKey = driver.getContextKey?.()
      return driver.callFunction<unknown>(
        useCache ? ARIA_SNAPSHOT_CACHED_DECL : ARIA_SNAPSHOT_FULL_DECL,
        [options ?? null]
      ).pipe(
        Effect.flatMap((decoded) => {
          if (!useCache) {
            markHelperPrimed(contextKey)
          }
          if (
            useCache &&
            typeof decoded === "object" &&
            decoded !== null &&
            STRICT_MODE_ENVELOPE_TAG in decoded &&
            (decoded as { readonly [STRICT_MODE_ENVELOPE_TAG]?: unknown })[STRICT_MODE_ENVELOPE_TAG] === true &&
            "miss" in decoded &&
            (decoded as { readonly miss?: unknown }).miss === true
          ) {
            helperPrimed = false
            primedContextKey = undefined
            return invoke(false)
          }
          return Effect.succeed(Predicate.isString(decoded) ? decoded : "")
        })
      )
    }
    return driver.ensureOpen.pipe(
      Effect.andThen(retryTransient(Effect.suspend(() => invoke(isHelperPrimed()))))
    )
  }

  const ariaSnapshot: FrameLocatorOps<Handle>["ariaSnapshot"] = (
    first?: Locator.Locator | AriaSnapshotOptions | undefined,
    second?: AriaSnapshotOptions | undefined
  ): Effect.Effect<string, BrowserError.BrowserError> =>
    first !== undefined && Predicate.hasProperty(first, LocatorTypeId)
      ? waitForStrictRead(first as Locator.Locator, "ariaSnapshot", "ariaSnapshot", [second ?? null])
      : captureDocumentAriaSnapshot(first as AriaSnapshotOptions | undefined)

  return {
    withStrictHandle,
    waitFor,
    count,
    all,
    isVisible,
    isHidden,
    isEnabled,
    isDisabled,
    isChecked,
    boundingBox,
    textContent,
    innerText,
    innerHTML,
    inputValue,
    getAttribute,
    allTextContents,
    allInnerTexts,
    click: (locator, options) => dispatchClick(locator, "click", options),
    dblclick: (locator, options) => dispatchClick(locator, "dblclick", { ...options, clickCount: 2 }),
    hover,
    focus,
    blur,
    fill,
    clear,
    press,
    pressSequentially,
    check: (locator, options) => setChecked(locator, true, "check", options),
    uncheck: (locator, options) => setChecked(locator, false, "uncheck", options),
    selectOption,
    setInputFiles,
    scrollIntoViewIfNeeded,
    screenshot,
    evaluateElement,
    evaluateElementSchema,
    evaluateAll,
    evaluateAllSchema,
    ariaSnapshot
  }
}

/** @internal */
export type ChildFrameProbe<Id> =
  | { readonly _tag: "Found"; readonly id: Id }
  | { readonly _tag: "NotFrame"; readonly tagName: string }
  | { readonly _tag: "Retry" }

/** @internal */
export const makeResolveChildFrame = <Handle extends ElementHandle, Id, F>(options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly withStrictHandle: FrameLocatorOps<Handle>["withStrictHandle"]
  readonly probeHandle: (handle: Handle) => Effect.Effect<ChildFrameProbe<Id>, BrowserError.BrowserError>
  readonly resolveById: (id: Id) => Effect.Effect<F, BrowserError.BrowserError>
}) =>
(iframeLocator: Locator.Locator): Effect.Effect<F, BrowserError.BrowserError> => {
  const label = getDescription(iframeLocator)
  return options.ensureOpen.pipe(
    Effect.andThen(
      InternalJs.pollOption(
        options.withStrictHandle(
          iframeLocator,
          "resolveChildFrame",
          (handle) =>
            options.probeHandle(handle).pipe(
              Effect.flatMap((probe) => {
                if (probe._tag === "Found") return Effect.succeed(Option.some(probe.id))
                if (probe._tag === "Retry") return Effect.succeed(Option.none<Id>())
                const detail = `element <${probe.tagName}> is not an <iframe> or <frame>`
                return Effect.fail(
                  InternalErrors.fromReason(
                    new BrowserError.ActionabilityError({
                      selector: iframeLocator.selector,
                      action: "resolveChildFrame",
                      description: label !== undefined ? `[${label}] ${detail}` : detail
                    })
                  )
                )
              }),
              Effect.catch((error) =>
                InternalErrors.isTransientEvaluationError(error)
                  ? Effect.succeed(Option.none<Id>())
                  : Effect.fail(error)
              )
            )
        )
      ).pipe(InternalErrors.withDefaultTimeout("resolveChildFrame", iframeLocator.selector, options.defaultTimeout))
    ),
    Effect.flatMap(options.resolveById)
  )
}
