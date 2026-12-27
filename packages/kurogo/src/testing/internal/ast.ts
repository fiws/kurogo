import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Inspectable from "effect/Inspectable"
import type * as Layer from "effect/Layer"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as Intercept from "../../Intercept.ts"
import * as InternalEncoding from "../../internal/encoding.ts"
import type * as Page from "../../Page.ts"
import type * as Harness from "../Harness.ts"
import type * as Network from "../Network.ts"
import type * as Play from "../Play.ts"
import type * as PlayHarness from "../PlayHarness.ts"
import type * as Reporter from "../Reporter.ts"
import type * as Spec from "../Spec.ts"

/** @internal */
export const HarnessTypeId = "~kurogo/testing/Harness" as const

/** @internal */
export const SpecTypeId = "~kurogo/testing/Spec" as const

/** @internal */
export const PlayPresetTypeId = "~kurogo/testing/PlayPreset" as const

/** @internal */
export const HarnessInternalSymbol = Symbol.for("kurogo/testing/HarnessInternal")

const SpecNodeSymbol = Symbol.for("kurogo/testing/SpecNode")

/** @internal */
export const TierRank: Readonly<Record<Harness.Tier, number>> = {
  run: 0,
  suite: 1,
  test: 2,
  attempt: 3
}

/** @internal */
export type PlayFailureHook = (context: Play.FailureContext) => Effect.Effect<void, unknown, unknown>

/** @internal */
export type PlayInitScript = NonNullable<Play.SetupOptions["initScript"]>

/** @internal */
export interface PlayPresetConfig {
  readonly options: Play.PlayOptions<unknown, unknown, unknown>
  readonly context?: BrowserContext.ContextOptions | undefined
  readonly onFailureHooks: ReadonlyArray<PlayFailureHook>
  readonly initScripts?: ReadonlyArray<PlayInitScript> | undefined
}

/** @internal */
export interface HarnessUpstreamEdge {
  readonly harness: HarnessInternal
  readonly merge: boolean
}

/** @internal */
export interface HarnessInternal {
  readonly id: string
  readonly explicitId: boolean
  readonly tier: Harness.Tier
  readonly clock: Harness.ClockMode
  readonly capacity: Harness.ResourceCapacity
  readonly buildTimeout?: Duration.Input | undefined
  readonly buildTimeoutGraceMs?: number | undefined
  readonly teardownTimeout?: Duration.Input | undefined
  readonly layer: Layer.Layer<never, unknown, unknown>
  readonly upstreams: ReadonlyArray<HarnessUpstreamEdge>
  readonly playPreset?: PlayPresetConfig | undefined
  readonly isTestClock?: boolean | undefined
}

/** @internal */
export interface HarnessOverrideInternal {
  readonly targetId: string
  readonly replacement: HarnessInternal
}

/** @internal */
export type TransformKind =
  | { readonly _tag: "Timeout"; readonly duration: Duration.Input }
  | { readonly _tag: "TeardownTimeout"; readonly duration: Duration.Input }
  | {
    readonly _tag: "Retry"
    readonly count?: number | undefined
    readonly schedule?: Schedule.Schedule<unknown, Reporter.TestFailure, unknown> | undefined
  }
  | { readonly _tag: "Tag"; readonly tags: ReadonlyArray<string> }
  | { readonly _tag: "Only" }
  | { readonly _tag: "Skip"; readonly reason: string }
  | { readonly _tag: "SkipForTag"; readonly tag: string; readonly reason: string }
  | { readonly _tag: "SkipIf"; readonly predicate: () => boolean; readonly reason: string }
  | { readonly _tag: "Concurrency"; readonly mode: number | "sequential" }
  | { readonly _tag: "Artifacts"; readonly policy: PlayHarness.ArtifactPolicy }
  | { readonly _tag: "AllowZeroAssertions"; readonly reason: string }
  | { readonly _tag: "DetectLeakedFibers"; readonly enabled: boolean }

/** @internal */
export type MatrixEntryInternal =
  | { readonly _tag: "Harness"; readonly harness: HarnessInternal }
  | { readonly _tag: "Override"; readonly override: HarnessOverrideInternal }

/** @internal */
export type SpecNode =
  | {
    readonly _tag: "Test"
    readonly name: string
    readonly site: string
    readonly run: () => Effect.Effect<unknown, unknown, unknown>
    readonly options?: Spec.TestOptions | undefined
  }
  | {
    readonly _tag: "Prop"
    readonly name: string
    readonly site: string
    readonly inputs: ReadonlyArray<Spec.PropInput>
    readonly run: (values: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>
    readonly options?: Spec.PropOptions | undefined
  }
  | {
    readonly _tag: "Suite"
    readonly name: string
    readonly children: ReadonlyArray<SpecNode>
    readonly options?: Spec.SuiteOptions | undefined
  }
  | {
    readonly _tag: "Provide"
    readonly harness: HarnessInternal
    readonly child: SpecNode
  }
  | {
    readonly _tag: "Override"
    readonly overrides: ReadonlyArray<HarnessOverrideInternal>
    readonly child: SpecNode
  }
  | {
    readonly _tag: "Matrix"
    readonly entries: ReadonlyArray<readonly [string, MatrixEntryInternal]>
    readonly tagPrefix: string
    readonly concurrency?: "sequential" | "parallel" | undefined
    readonly child: SpecNode
  }
  | {
    readonly _tag: "Transform"
    readonly transform: TransformKind
    readonly child: SpecNode
  }

const mergeClockModes = (a: Harness.ClockMode, b: Harness.ClockMode): Harness.ClockMode => {
  if (a === "any") return b
  if (b === "any") return a
  return a === b ? a : "live"
}

const narrowerTier = (a: Harness.Tier, b: Harness.Tier): Harness.Tier => TierRank[a] <= TierRank[b] ? b : a

const normalizeRoutes = (
  routes: Intercept.Route<unknown> | ReadonlyArray<Intercept.Route<unknown>> | undefined
): ReadonlyArray<Intercept.Route<unknown>> => {
  if (routes === undefined) return []
  return Intercept.isRoute(routes) ? [routes] : routes
}

const mergeHeadersInput = (
  base: Page.HeadersInput | undefined,
  override: Page.HeadersInput | undefined
): Page.HeadersInput | undefined => {
  if (base === undefined) return override
  if (override === undefined) return base
  return InternalEncoding.mergeHeaderEntries(
    InternalEncoding.rawHeaderEntriesFromInput(base),
    InternalEncoding.rawHeaderEntriesFromInput(override)
  )
}

/** @internal */
export const mergePlayPresetConfig = (
  base: PlayPresetConfig,
  override: {
    readonly options?: Play.PlayOptions<unknown, unknown, unknown> | undefined
    readonly context?: BrowserContext.ContextOptions | undefined
    readonly onFailureHooks?: ReadonlyArray<PlayFailureHook> | undefined
    readonly initScripts?: ReadonlyArray<PlayInitScript> | undefined
  }
): PlayPresetConfig => {
  const b = base.options
  const o = override.options ?? {}

  // Prepend override routes & holds so inner / extended rules win under first-match-wins evaluation;
  // deduplicate holds preserving override-first order so reverse LIFO registration honors override priority.
  const mergedRoutes = [...normalizeRoutes(o.routes), ...normalizeRoutes(b.routes)]
  const mergedHold: Array<Network.RequestDef<unknown, unknown, unknown, unknown>> = Array.from(
    new Set([...(o.hold ?? []), ...(b.hold ?? [])])
  )
  const mergedRecord: Array<Network.RequestDef<unknown, unknown, unknown, unknown>> = Array.from(
    new Set([...(b.record ?? []), ...(o.record ?? [])])
  )
  const mergedCookies = [...(b.cookies ?? []), ...(o.cookies ?? [])]
  const mergedExtraHeaders = mergeHeadersInput(b.extraHeaders, o.extraHeaders)
  const baseInitScripts: ReadonlyArray<PlayInitScript> = base.initScripts !== undefined && base.initScripts.length > 0
    ? base.initScripts
    : b.initScript !== undefined
    ? [b.initScript]
    : []
  const overrideInitScripts: ReadonlyArray<PlayInitScript> =
    override.initScripts !== undefined && override.initScripts.length > 0
      ? override.initScripts
      : o.initScript !== undefined
      ? [o.initScript]
      : []
  const mergedInitScripts: ReadonlyArray<PlayInitScript> = [
    ...baseInitScripts,
    ...overrideInitScripts
  ]
  const extraHooks: ReadonlyArray<PlayFailureHook> = [
    ...(override.onFailureHooks ?? []),
    ...(o.onFailure !== undefined ? [o.onFailure] : [])
  ]
  const mergedOnFailure: ReadonlyArray<PlayFailureHook> = extraHooks.length > 0
    ? [...base.onFailureHooks, ...extraHooks]
    : base.onFailureHooks

  const mergedWaitUntil = o.waitUntil ?? b.waitUntil
  const hasOverrideNav = o.url !== undefined || o.html !== undefined
  const navFields = hasOverrideNav
    ? o.url !== undefined
      ? {
        url: o.url,
        ...(mergedWaitUntil !== undefined ? { waitUntil: mergedWaitUntil } : {}),
        ...(o.referer !== undefined ? { referer: o.referer } : {})
      }
      : {
        html: o.html!,
        ...(mergedWaitUntil !== undefined ? { waitUntil: mergedWaitUntil } : {})
      }
    : b.url !== undefined
    ? {
      url: b.url,
      ...(mergedWaitUntil !== undefined ? { waitUntil: mergedWaitUntil } : {}),
      ...(b.referer !== undefined ? { referer: b.referer } : {})
    }
    : b.html !== undefined
    ? {
      html: b.html,
      ...(mergedWaitUntil !== undefined ? { waitUntil: mergedWaitUntil } : {})
    }
    : {}

  const mergedOptions: Play.PlayOptions<unknown, unknown, unknown> = {
    ...(o.viewport !== undefined ? { viewport: o.viewport } : b.viewport !== undefined ? { viewport: b.viewport } : {}),
    ...(mergedExtraHeaders !== undefined ? { extraHeaders: mergedExtraHeaders } : {}),
    ...(mergedCookies.length > 0 ? { cookies: mergedCookies } : {}),
    ...(o.storageState !== undefined
      ? { storageState: o.storageState }
      : b.storageState !== undefined
      ? { storageState: b.storageState }
      : {}),
    ...(o.clock !== undefined ? { clock: o.clock } : b.clock !== undefined ? { clock: b.clock } : {}),
    ...(mergedRoutes.length > 0 ? { routes: mergedRoutes } : {}),
    ...(mergedHold.length > 0 ? { hold: mergedHold } : {}),
    ...(mergedRecord.length > 0 ? { record: mergedRecord } : {}),
    ...(o.dialogs !== undefined ? { dialogs: o.dialogs } : b.dialogs !== undefined ? { dialogs: b.dialogs } : {}),
    ...(mergedInitScripts.length > 0 ? { initScript: mergedInitScripts[0] } : {}),
    ...(o.failOnPageError !== undefined
      ? { failOnPageError: o.failOnPageError }
      : b.failOnPageError !== undefined
      ? { failOnPageError: b.failOnPageError }
      : {}),
    ...(o.failOnConsoleError !== undefined
      ? { failOnConsoleError: o.failOnConsoleError }
      : b.failOnConsoleError !== undefined
      ? { failOnConsoleError: b.failOnConsoleError }
      : {}),
    ...(o.timeout !== undefined ? { timeout: o.timeout } : b.timeout !== undefined ? { timeout: b.timeout } : {}),
    ...navFields
  }

  const mergedContextExtraHeaders = mergeHeadersInput(base.context?.extraHeaders, override.context?.extraHeaders)
  const mergedContext: BrowserContext.ContextOptions | undefined =
    base.context !== undefined || override.context !== undefined
      ? {
        ...base.context,
        ...override.context,
        ...(mergedContextExtraHeaders !== undefined ? { extraHeaders: mergedContextExtraHeaders } : {})
      }
      : undefined

  return {
    options: mergedOptions,
    ...(mergedContext !== undefined ? { context: mergedContext } : {}),
    onFailureHooks: mergedOnFailure,
    ...(mergedInitScripts.length > 0 ? { initScripts: mergedInitScripts } : {})
  }
}

/** @internal */
export const HarnessVariance = {
  _Out: (_: unknown) => undefined,
  _E: (_: never) => _,
  _In: (_: never) => _,
  _Tier: (_: never) => _,
  _Clock: (_: never) => _
}

const SpecVariance = {
  _R: (_: never) => _,
  _C: (_: never) => _
}

const HarnessProto = {
  [HarnessTypeId]: HarnessVariance,
  ...Inspectable.BaseProto,
  toJSON(this: Harness.Harness.Any) {
    return {
      _id: "kurogo/testing/Harness",
      id: this.id,
      tier: this.tier,
      clock: this.clock
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const SpecProto = {
  [SpecTypeId]: SpecVariance,
  ...Inspectable.BaseProto,
  toJSON(this: Spec.Spec.Any) {
    return {
      _id: "kurogo/testing/Spec",
      name: this.name
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

/** @internal */
export const makeHarnessObject = <H>(internal: HarnessInternal): H => {
  const obj = Object.create(HarnessProto)
  obj[HarnessInternalSymbol] = internal
  obj.id = internal.id
  obj.tier = internal.tier
  obj.clock = internal.clock
  obj.capacity = internal.capacity
  return obj as H
}

/** @internal */
export const makeTierHarnessInternal = <
  Out,
  E,
  In,
  T extends Harness.Tier,
  C extends Harness.ClockMode
>(
  tier: T,
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: Harness.HarnessOptions<C> | undefined,
  extra?: {
    readonly explicitId?: boolean | undefined
    readonly isTestClock?: boolean | undefined
    readonly buildTimeoutGraceMs?: number | undefined
    readonly upstreams?: ReadonlyArray<HarnessUpstreamEdge> | undefined
    readonly playPreset?: PlayPresetConfig | undefined
  } | undefined
): HarnessInternal => ({
  id,
  explicitId: extra?.explicitId ?? true,
  tier,
  clock: (options?.clock ?? "any") as C,
  capacity: options?.capacity ?? { _tag: "Unbounded" },
  ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
  ...(extra?.buildTimeoutGraceMs !== undefined ? { buildTimeoutGraceMs: extra.buildTimeoutGraceMs } : {}),
  ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {}),
  layer,
  upstreams: extra?.upstreams ?? [],
  ...(extra?.playPreset !== undefined ? { playPreset: extra.playPreset } : {}),
  ...(extra?.isTestClock !== undefined ? { isTestClock: extra.isTestClock } : {})
})

/** @internal */
export const makeTierHarness = <
  Out,
  E,
  In,
  T extends Harness.Tier,
  C extends Harness.ClockMode
>(
  tier: T,
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: Harness.HarnessOptions<C> | undefined,
  extra?: {
    readonly explicitId?: boolean | undefined
    readonly isTestClock?: boolean | undefined
    readonly buildTimeoutGraceMs?: number | undefined
    readonly upstreams?: ReadonlyArray<HarnessUpstreamEdge> | undefined
    readonly playPreset?: PlayPresetConfig | undefined
  } | undefined
): Harness.Harness<Out, E, In, T, C> =>
  makeHarnessObject<Harness.Harness<Out, E, In, T, C>>(makeTierHarnessInternal(tier, id, layer, options, extra))

/** @internal */
export const getHarnessInternal = (harness: unknown): HarnessInternal => {
  if (Predicate.hasProperty(harness, HarnessInternalSymbol)) {
    return harness[HarnessInternalSymbol] as HarnessInternal
  }
  throw new TypeError("Expected a kurogo/testing Harness")
}

/** @internal */
export const makeSpecObject = <S>(name: string, node: SpecNode): S => {
  const obj = Object.create(SpecProto)
  obj[SpecNodeSymbol] = node
  obj.name = name
  return obj as S
}

/** @internal */
export const getSpecNode = (spec: unknown): SpecNode => {
  if (Predicate.hasProperty(spec, SpecNodeSymbol)) {
    return spec[SpecNodeSymbol] as SpecNode
  }
  throw new TypeError("Expected a kurogo/testing Spec")
}

/** @internal */
export const attachUpstream = (
  upstream: HarnessInternal,
  downstream: HarnessInternal,
  mergeUpstreams = false
): HarnessInternal => ({
  ...downstream,
  id: `${downstream.id}${mergeUpstreams ? "<+" : "<-"}${upstream.id}`,
  tier: mergeUpstreams ? narrowerTier(upstream.tier, downstream.tier) : downstream.tier,
  clock: mergeClockModes(upstream.clock, downstream.clock),
  // Prepend outer upstream so outer providers build before inner providers (matching Layer.provide)
  upstreams: [{ harness: upstream, merge: mergeUpstreams }, ...downstream.upstreams]
})
