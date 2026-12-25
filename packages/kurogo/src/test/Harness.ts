/**
 * Five-tier monotonic `Layer` harness definitions for `kurogo/test`.
 *
 * Every piece of test infrastructure is declared as a typed {@link Harness} at
 * an explicit lifecycle tier (`run` ≺ `worker` ≺ `suite` ≺ `test` ≺ `attempt`)
 * and clock domain (`"any" | "live" | "virtual"`). The runner executes each
 * tier inside its own Effect `Scope` and `Layer.MemoMap`, enforcing compile-time
 * tier monotonicity and clock compatibility across composed graphs.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Function from "effect/Function"
import type * as Layer from "effect/Layer"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"
import type * as Types from "effect/Types"
import * as Ast from "./internal/ast.ts"

/**
 * Runtime type identifier for {@link Harness} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const HarnessTypeId = Ast.HarnessTypeId

/**
 * Explicit lifecycle tier for a {@link Harness}, ordered from longest-lived
 * (`"run"`) to shortest-lived (`"attempt"`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Tier = "run" | "worker" | "suite" | "test" | "attempt"

/**
 * Upstream lifecycle tiers allowed to feed a downstream `T`-tier harness.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type AllowedUpstream<T extends Tier> = T extends "run" ? "run"
  : T extends "worker" ? "run" | "worker"
  : T extends "suite" ? "run" | "worker" | "suite"
  : T extends "test" ? "run" | "worker" | "suite" | "test"
  : Tier

/**
 * Shorter-lived of two lifecycle tiers.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type NarrowerTier<A extends Tier, B extends Tier> = A extends AllowedUpstream<B> ? B : A

/**
 * Compile-time guard rejecting dependencies on shorter-lived tiers.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type TierOrder<Upstream extends Tier, Downstream extends Tier> = Upstream extends AllowedUpstream<Downstream>
  ? unknown
  : { readonly __error: `TierInversion: '${Downstream}' harness cannot depend on shorter-lived '${Upstream}' harness` }

/**
 * Clock domain tracked statically across harnesses and specs.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ClockMode = "any" | "live" | "virtual"

/**
 * Combines two {@link ClockMode}s; mixing `"live"` and `"virtual"` produces `never`.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type MergeClock<A extends ClockMode, B extends ClockMode> = A extends "any" ? B
  : B extends "any" ? A
  : A extends B ? A
  : never

/**
 * Compile-time guard rejecting `"live"` + `"virtual"` clock mixing.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type ClockCompat<A extends ClockMode, B extends ClockMode> = [MergeClock<A, B>] extends [never] ? {
    readonly __error:
      "ClockModeConflict: cannot mix virtual TestClock with live browser/IO harnesses (use play.clock for browser fake timers)"
  }
  : unknown

/**
 * Concurrency permit budget enforced by the runner scheduler before test
 * execution timeouts start.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ResourceCapacity =
  | { readonly _tag: "Unbounded" }
  | { readonly _tag: "Slots"; readonly permits: number }
  | { readonly _tag: "Exclusive" }

/**
 * Lifecycle, concurrency, and timeout options for constructing a {@link Harness}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface HarnessOptions<C extends ClockMode = "any"> {
  /** Clock domain required by this harness. Defaults to `"any"`. */
  readonly clock?: C | undefined
  /** Scheduler concurrency permits acquired before an attempt's timeout starts. */
  readonly capacity?: ResourceCapacity | undefined
  /** Maximum live-clock duration allowed to build this harness layer. */
  readonly buildTimeout?: Duration.Input | undefined
  /** Maximum live-clock grace period allowed for Scope teardown finalizers. */
  readonly teardownTimeout?: Duration.Input | undefined
}

/**
 * Typed, tiered `Layer` harness deduplicated by explicit `id` inside
 * tier-scoped `Layer.MemoMap`s.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Harness<
  in Out,
  out E = never,
  out In = never,
  out T extends Tier = Tier,
  out C extends ClockMode = ClockMode
> extends Pipeable.Pipeable {
  readonly [HarnessTypeId]: {
    readonly _Out: Types.Contravariant<Out>
    readonly _E: Types.Covariant<E>
    readonly _In: Types.Covariant<In>
    readonly _Tier: Types.Covariant<T>
    readonly _Clock: Types.Covariant<C>
  }
  readonly id: string
  readonly tier: T
  readonly clock: C
  readonly capacity: ResourceCapacity
  readonly layer: Layer.Layer<Out, E, In>
}

/**
 * Utility types for extracting components of a {@link Harness}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace Harness {
  /**
   * Any harness regardless of service types.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Any = Harness<never, unknown, unknown, Tier, ClockMode>

  /**
   * Services provided by `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Out<H> = [H] extends [Harness<infer O, unknown, unknown, Tier, ClockMode>] ? O : never

  /**
   * Typed layer construction errors of `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Error<H> = [H] extends [Harness<never, infer E, unknown, Tier, ClockMode>] ? E : never

  /**
   * Services required by `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type In<H> = [H] extends [Harness<never, unknown, infer I, Tier, ClockMode>] ? I : never

  /**
   * Lifecycle tier of `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type TierOf<H> = [H] extends [Harness<never, unknown, unknown, infer T, ClockMode>] ? T : never

  /**
   * Clock domain of `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ClockOf<H> = [H] extends [Harness<never, unknown, unknown, Tier, infer C>] ? C : never
}

/**
 * Typed replacement binding for a specific {@link Harness} node inside a matrix
 * profile.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface HarnessOverride<
  in Out,
  out E = never,
  out In = never,
  out T extends Tier = Tier,
  out C extends ClockMode = ClockMode
> {
  readonly targetId: string
  readonly replacement: Harness<Out, E, In, T, C>
}

/**
 * Returns whether a value is a {@link Harness}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isHarness = (u: unknown): u is Harness.Any => Predicate.hasProperty(u, HarnessTypeId)

const buildTierHarness = <Out, E, In, T extends Tier, C extends ClockMode>(
  tier: T,
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined,
  extra?: { readonly isTestClock?: boolean | undefined } | undefined
): Harness<Out, E, In, T, C> =>
  Ast.makeHarnessObject<Harness<Out, E, In, T, C>>({
    id,
    tier,
    clock: (options?.clock ?? "any") as C,
    capacity: options?.capacity ?? { _tag: "Unbounded" },
    ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
    ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {}),
    layer: layer as unknown as Layer.Layer<never, unknown, unknown>,
    upstreams: [],
    ...(extra?.isTestClock !== undefined ? { isTestClock: extra.isTestClock } : {})
  })

/**
 * Declares a `"run"`-tier harness built once across the entire test run and
 * torn down LIFO when the run completes.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const run = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "run", C> => buildTierHarness("run", id, layer, options)

/**
 * Declares a `"worker"`-tier harness scoped to the current worker lifecycle.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const worker = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "worker", C> => buildTierHarness("worker", id, layer, options)

/**
 * Declares a `"suite"`-tier harness built once per enclosing suite subtree.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const suite = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "suite", C> => buildTierHarness("suite", id, layer, options)

/**
 * Declares a `"test"`-tier harness built once per logical test (preserved across
 * retries of the same test unless rebuilt at `"attempt"` tier).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const test = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "test", C> => buildTierHarness("test", id, layer, options)

/**
 * Declares an `"attempt"`-tier harness rebuilt cleanly on every test execution
 * and every retry attempt.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const attempt = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "attempt", C> => buildTierHarness("attempt", id, layer, options)

/**
 * Wires `upstream` into `downstream` while keeping each harness at its own
 * lifecycle tier inside the `Layer.MemoMap` graph. Rejects tier inversions and
 * `"live"`/`"virtual"` clock conflicts at compile time.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const provide: {
  <OutUp, EUp, InUp, TUp extends Tier, CUp extends ClockMode>(
    upstream: Harness<OutUp, EUp, InUp, TUp, CUp>
  ): <OutDown, EDown, InDown, TDown extends Tier, CDown extends ClockMode>(
    downstream:
      & Harness<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>
  ) => Harness<
    OutDown,
    EUp | EDown,
    InUp | Exclude<InDown, OutUp>,
    TDown,
    MergeClock<CUp, CDown>
  >
  <
    OutDown,
    EDown,
    InDown,
    TDown extends Tier,
    CDown extends ClockMode,
    OutUp,
    EUp,
    InUp,
    TUp extends Tier,
    CUp extends ClockMode
  >(
    downstream:
      & Harness<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>,
    upstream: Harness<OutUp, EUp, InUp, TUp, CUp>
  ): Harness<
    OutDown,
    EUp | EDown,
    InUp | Exclude<InDown, OutUp>,
    TDown,
    MergeClock<CUp, CDown>
  >
} = Function.dual(
  2,
  (downstream: Harness.Any, upstream: Harness.Any): Harness.Any =>
    Ast.makeHarnessObject(
      Ast.attachUpstream(Ast.getHarnessInternal(upstream), Ast.getHarnessInternal(downstream))
    )
)

/**
 * Wires `upstream` into `downstream` and exposes both sets of provided services.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const provideMerge: {
  <OutUp, EUp, InUp, TUp extends Tier, CUp extends ClockMode>(
    upstream: Harness<OutUp, EUp, InUp, TUp, CUp>
  ): <OutDown, EDown, InDown, TDown extends Tier, CDown extends ClockMode>(
    downstream:
      & Harness<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>
  ) => Harness<
    OutUp | OutDown,
    EUp | EDown,
    InUp | Exclude<InDown, OutUp>,
    NarrowerTier<TUp, TDown>,
    MergeClock<CUp, CDown>
  >
  <
    OutDown,
    EDown,
    InDown,
    TDown extends Tier,
    CDown extends ClockMode,
    OutUp,
    EUp,
    InUp,
    TUp extends Tier,
    CUp extends ClockMode
  >(
    downstream:
      & Harness<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>,
    upstream: Harness<OutUp, EUp, InUp, TUp, CUp>
  ): Harness<
    OutUp | OutDown,
    EUp | EDown,
    InUp | Exclude<InDown, OutUp>,
    NarrowerTier<TUp, TDown>,
    MergeClock<CUp, CDown>
  >
} = Function.dual(
  2,
  (downstream: Harness.Any, upstream: Harness.Any): Harness.Any =>
    Ast.makeHarnessObject(
      Ast.mergeHarnesses(Ast.getHarnessInternal(upstream), Ast.getHarnessInternal(downstream))
    )
)

/**
 * Declares a typed replacement for a specific {@link Harness} node inside a
 * matrix profile while preserving downstream dependency edges.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const override = <Out, E, In, T extends Tier, C extends ClockMode, E2, In2>(
  target: Harness<Out, E, In, T, C>,
  replacement: Layer.Layer<Out, E2, In2>,
  options?: Pick<HarnessOptions<C>, "capacity" | "buildTimeout" | "teardownTimeout"> | undefined
): HarnessOverride<Out, E2, In2, T, C> => {
  const targetInternal = Ast.getHarnessInternal(target)
  return {
    targetId: target.id,
    replacement: Ast.makeHarnessObject<Harness<Out, E2, In2, T, C>>({
      id: target.id,
      tier: target.tier,
      clock: target.clock,
      capacity: options?.capacity ?? targetInternal.capacity,
      ...(options?.buildTimeout !== undefined
        ? { buildTimeout: options.buildTimeout }
        : targetInternal.buildTimeout !== undefined
        ? { buildTimeout: targetInternal.buildTimeout }
        : {}),
      ...(options?.teardownTimeout !== undefined
        ? { teardownTimeout: options.teardownTimeout }
        : targetInternal.teardownTimeout !== undefined
        ? { teardownTimeout: targetInternal.teardownTimeout }
        : {}),
      layer: replacement as unknown as Layer.Layer<never, unknown, unknown>,
      upstreams: []
    })
  }
}

/**
 * Attempt-scoped deterministic `TestClock` harness (`ClockMode = "virtual"`).
 *
 * Cannot be combined with `"live"` harnesses (such as browser pools or `Play`)
 * at compile time.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const testClock = (
  options?: TestClock.TestClock.Options | undefined
): Harness<TestClock.TestClock, never, never, "attempt", "virtual"> =>
  buildTierHarness(
    "attempt",
    "kurogo/test/TestClock",
    TestClock.layer(options),
    { clock: "virtual" },
    { isTestClock: true }
  )

/**
 * Attempt-scoped `TestConsole` harness capturing `Console.*` output per attempt.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const testConsole = (): Harness<TestConsole.TestConsole, never, never, "attempt", "any"> =>
  buildTierHarness("attempt", "kurogo/test/TestConsole", TestConsole.layer, { clock: "any" })

/**
 * Explicit escape hatch permitting a `"virtual"`-clock harness to be composed
 * alongside `"live"` harnesses (for hybrid tests driving a real browser against
 * an in-process server with isolated virtual time).
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const bridgeLiveClock = <Out, E, In, T extends Tier>(
  harness: Harness<Out, E, In, T, "virtual">
): Harness<Out, E, In, T, "any"> => {
  const internal = Ast.getHarnessInternal(harness)
  return Ast.makeHarnessObject<Harness<Out, E, In, T, "any">>({
    ...internal,
    clock: "any"
  })
}
