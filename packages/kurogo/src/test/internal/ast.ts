import type * as Arbitrary from "effect/Arbitrary"
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as Intercept from "../../Intercept.ts"
import type * as Network from "../../testing/Network.ts"
import type * as Play from "../../testing/Play.ts"

/** @internal */
export const HarnessTypeId = "~kurogo/test/Harness" as const

/** @internal */
export const SpecTypeId = "~kurogo/test/Spec" as const

/** @internal */
export const PlayPresetTypeId = "~kurogo/test/PlayPreset" as const

/** @internal */
export const HarnessInternalSymbol = Symbol.for("kurogo/test/HarnessInternal")

/** @internal */
export const SpecNodeSymbol = Symbol.for("kurogo/test/SpecNode")

/** @internal */
export type Tier = "run" | "worker" | "suite" | "test" | "attempt"

/** @internal */
export type ClockMode = "any" | "live" | "virtual"

/** @internal */
export type ArtifactPolicy = "off" | "on-failure" | "on-retry" | "always"

/** @internal */
export type ResourceCapacity =
  | { readonly _tag: "Unbounded" }
  | { readonly _tag: "Slots"; readonly permits: number }
  | { readonly _tag: "Exclusive" }

/** @internal */
export const TierRank: Readonly<Record<Tier, number>> = {
  run: 0,
  worker: 1,
  suite: 2,
  test: 3,
  attempt: 4
}

/** @internal */
export interface PlayPresetConfig {
  readonly options: Play.PlayOptions<unknown, unknown, unknown>
  readonly context?: BrowserContext.ContextOptions | undefined
  readonly artifacts?: ArtifactPolicy | undefined
  readonly onFailureHooks: ReadonlyArray<(context: Play.FailureContext) => Effect.Effect<void, unknown, unknown>>
}

/** @internal */
export interface HarnessInternal {
  readonly id: string
  readonly tier: Tier
  readonly clock: ClockMode
  readonly capacity: ResourceCapacity
  readonly buildTimeout?: Duration.Input | undefined
  readonly teardownTimeout?: Duration.Input | undefined
  readonly layer: Layer.Layer<never, unknown, unknown>
  readonly upstreams: ReadonlyArray<HarnessInternal>
  readonly playPreset?: PlayPresetConfig | undefined
  readonly isTestClock?: boolean | undefined
}

/** @internal */
export interface HarnessOverrideInternal {
  readonly targetId: string
  readonly replacement: HarnessInternal
}

/** @internal */
export interface TestNodeOptions {
  readonly timeout?: Duration.Input | undefined
  readonly setupTimeout?: Duration.Input | undefined
  readonly teardownTimeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retrySchedule?: Schedule.Schedule<unknown, unknown, unknown> | undefined
  readonly tags?: ReadonlyArray<string> | undefined
  readonly artifacts?: ArtifactPolicy | undefined
  readonly allowZeroAssertions?: boolean | undefined
  readonly allowZeroAssertionsReason?: string | undefined
  readonly detectLeakedFibers?: boolean | undefined
  readonly skip?: string | undefined
  readonly only?: boolean | undefined
}

/** @internal */
export interface SuiteNodeOptions {
  readonly timeout?: Duration.Input | undefined
  readonly teardownTimeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly tags?: ReadonlyArray<string> | undefined
  readonly concurrency?: number | "sequential" | "inherit" | undefined
  readonly artifacts?: ArtifactPolicy | undefined
  readonly skip?: string | undefined
  readonly only?: boolean | undefined
}

/** @internal */
export interface PropNodeOptions extends TestNodeOptions {
  readonly runs?: number | undefined
  readonly seed?: string | number | undefined
  readonly maxShrinks?: number | undefined
  readonly maxDiscards?: number | undefined
  readonly size?: number | undefined
  readonly replay?: Arbitrary.Replay | undefined
}

/** @internal */
export type TransformKind =
  | { readonly _tag: "Timeout"; readonly duration: Duration.Input }
  | { readonly _tag: "TeardownTimeout"; readonly duration: Duration.Input }
  | {
    readonly _tag: "Retry"
    readonly count?: number | undefined
    readonly schedule?: Schedule.Schedule<unknown, unknown, unknown> | undefined
  }
  | { readonly _tag: "Tag"; readonly tags: ReadonlyArray<string> }
  | { readonly _tag: "Only" }
  | { readonly _tag: "Skip"; readonly reason: string }
  | { readonly _tag: "SkipForTag"; readonly tag: string; readonly reason: string }
  | { readonly _tag: "SkipIf"; readonly predicate: () => boolean; readonly reason: string }
  | { readonly _tag: "Concurrency"; readonly mode: number | "sequential" }
  | { readonly _tag: "Artifacts"; readonly policy: ArtifactPolicy }
  | { readonly _tag: "AllowZeroAssertions"; readonly reason: string }
  | { readonly _tag: "DetectLeakedFibers"; readonly enabled: boolean }

/** @internal */
export type PropInputValue = Schema.Top | Arbitrary.Arbitrary<unknown>

/** @internal */
export type SpecNode =
  | {
    readonly _tag: "Test"
    readonly name: string
    readonly site: string
    readonly run: () => Effect.Effect<unknown, unknown, unknown>
    readonly options?: TestNodeOptions | undefined
  }
  | {
    readonly _tag: "Prop"
    readonly name: string
    readonly site: string
    readonly inputs: ReadonlyArray<PropInputValue>
    readonly run: (values: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>
    readonly options?: PropNodeOptions | undefined
  }
  | {
    readonly _tag: "Suite"
    readonly name: string
    readonly children: ReadonlyArray<SpecNode>
    readonly options?: SuiteNodeOptions | undefined
  }
  | {
    readonly _tag: "Provide"
    readonly harness: HarnessInternal
    readonly child: SpecNode
  }
  | {
    readonly _tag: "Matrix"
    readonly entries: ReadonlyArray<readonly [string, HarnessInternal]>
    readonly tagPrefix: string
    readonly child: SpecNode
  }
  | {
    readonly _tag: "Transform"
    readonly transform: TransformKind
    readonly child: SpecNode
  }

/** @internal */
export const mergeClockModes = (a: ClockMode, b: ClockMode): ClockMode => {
  if (a === "any") return b
  if (b === "any") return a
  return a === b ? a : "live"
}

/** @internal */
export const narrowerTier = (a: Tier, b: Tier): Tier => TierRank[a] <= TierRank[b] ? b : a

const normalizeRoutes = (
  routes: Intercept.Route<unknown> | ReadonlyArray<Intercept.Route<unknown>> | undefined
): ReadonlyArray<Intercept.Route<unknown>> => {
  if (routes === undefined) return []
  return Intercept.isRoute(routes) ? [routes] : routes
}

/** @internal */
export const mergePlayPresetConfig = (
  base: PlayPresetConfig,
  override: {
    readonly options?: Play.PlayOptions<unknown, unknown, unknown> | undefined
    readonly context?: BrowserContext.ContextOptions | undefined
    readonly artifacts?: ArtifactPolicy | undefined
  }
): PlayPresetConfig => {
  const b = base.options
  const o = override.options ?? {}

  const mergedRoutes = [...normalizeRoutes(b.routes), ...normalizeRoutes(o.routes)]
  const mergedHold: Array<Network.RequestDef<unknown, unknown, unknown, unknown>> = [
    ...(b.hold ?? []),
    ...(o.hold ?? [])
  ]
  const mergedRecord: Array<Network.RequestDef<unknown, unknown, unknown, unknown>> = [
    ...(b.record ?? []),
    ...(o.record ?? [])
  ]
  const mergedCookies = [...(b.cookies ?? []), ...(o.cookies ?? [])]
  const mergedOnFailure = o.onFailure !== undefined
    ? [...base.onFailureHooks, o.onFailure]
    : base.onFailureHooks

  const hasOverrideNav = o.url !== undefined || o.html !== undefined
  const navFields = hasOverrideNav
    ? o.url !== undefined
      ? {
        url: o.url,
        ...(o.waitUntil !== undefined ? { waitUntil: o.waitUntil } : {}),
        ...(o.referer !== undefined ? { referer: o.referer } : {})
      }
      : {
        html: o.html!,
        ...(o.waitUntil !== undefined ? { waitUntil: o.waitUntil } : {})
      }
    : b.url !== undefined
    ? {
      url: b.url,
      ...(b.waitUntil !== undefined ? { waitUntil: b.waitUntil } : {}),
      ...(b.referer !== undefined ? { referer: b.referer } : {})
    }
    : b.html !== undefined
    ? {
      html: b.html,
      ...(b.waitUntil !== undefined ? { waitUntil: b.waitUntil } : {})
    }
    : {}

  const mergedOptions: Play.PlayOptions<unknown, unknown, unknown> = {
    ...(o.viewport !== undefined ? { viewport: o.viewport } : b.viewport !== undefined ? { viewport: b.viewport } : {}),
    ...(o.extraHeaders !== undefined
      ? { extraHeaders: o.extraHeaders }
      : b.extraHeaders !== undefined
      ? { extraHeaders: b.extraHeaders }
      : {}),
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
    ...(o.initScript !== undefined
      ? { initScript: o.initScript }
      : b.initScript !== undefined
      ? { initScript: b.initScript }
      : {}),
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

  const mergedContext: BrowserContext.ContextOptions | undefined =
    base.context !== undefined || override.context !== undefined
      ? { ...base.context, ...override.context }
      : undefined

  return {
    options: mergedOptions,
    ...(mergedContext !== undefined ? { context: mergedContext } : {}),
    ...(override.artifacts !== undefined
      ? { artifacts: override.artifacts }
      : base.artifacts !== undefined
      ? { artifacts: base.artifacts }
      : {}),
    onFailureHooks: mergedOnFailure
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

/** @internal */
export const SpecVariance = {
  _R: (_: never) => _,
  _C: (_: never) => _
}

/** @internal */
export const makeHarnessObject = <H>(internal: HarnessInternal): H =>
  ({
    [HarnessTypeId]: HarnessVariance,
    [HarnessInternalSymbol]: internal,
    id: internal.id,
    tier: internal.tier,
    clock: internal.clock,
    capacity: internal.capacity,
    layer: internal.layer,
    pipe() {
      return Pipeable.pipeArguments(this, arguments)
    }
  }) as unknown as H

/** @internal */
export const getHarnessInternal = (harness: unknown): HarnessInternal => {
  if (Predicate.hasProperty(harness, HarnessInternalSymbol)) {
    return harness[HarnessInternalSymbol] as HarnessInternal
  }
  throw new TypeError("Expected a kurogo/test Harness")
}

/** @internal */
export const makeSpecObject = <S>(name: string, node: SpecNode): S =>
  ({
    [SpecTypeId]: SpecVariance,
    [SpecNodeSymbol]: node,
    name,
    pipe() {
      return Pipeable.pipeArguments(this, arguments)
    }
  }) as unknown as S

/** @internal */
export const getSpecNode = (spec: unknown): SpecNode => {
  if (Predicate.hasProperty(spec, SpecNodeSymbol)) {
    return spec[SpecNodeSymbol] as SpecNode
  }
  throw new TypeError("Expected a kurogo/test Spec")
}

/** @internal */
export const attachUpstream = (
  upstream: HarnessInternal,
  downstream: HarnessInternal
): HarnessInternal => ({
  ...downstream,
  clock: mergeClockModes(upstream.clock, downstream.clock),
  upstreams: [...downstream.upstreams, upstream]
})

/** @internal */
export const mergeHarnesses = (
  upstream: HarnessInternal,
  downstream: HarnessInternal
): HarnessInternal => ({
  id: `${upstream.id}+${downstream.id}`,
  tier: narrowerTier(upstream.tier, downstream.tier),
  clock: mergeClockModes(upstream.clock, downstream.clock),
  capacity: downstream.capacity._tag !== "Unbounded" ? downstream.capacity : upstream.capacity,
  ...(downstream.buildTimeout !== undefined ? { buildTimeout: downstream.buildTimeout } : {}),
  ...(downstream.teardownTimeout !== undefined ? { teardownTimeout: downstream.teardownTimeout } : {}),
  layer: Layer.empty,
  upstreams: [upstream, downstream],
  ...(downstream.playPreset !== undefined
    ? { playPreset: downstream.playPreset }
    : upstream.playPreset !== undefined
    ? { playPreset: upstream.playPreset }
    : {})
})
