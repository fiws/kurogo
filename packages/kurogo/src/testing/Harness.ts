/**
 * Reusable test setup harnesses with explicit lifetimes for `kurogo/testing`.
 *
 * A {@link Harness} wraps an Effect `Layer` with a lifecycle (`"run"`,
 * `"suite"`, `"test"`, or `"attempt"`) and clock mode (`"any" | "live" | "virtual"`).
 * The runner builds and cleans up each harness automatically at the right boundary,
 * and TypeScript prevents longer-lived harnesses from depending on shorter-lived
 * ones or mixing virtual and live clocks.
 *
 * **Example** (Composing harnesses across lifetimes and overriding in a spec)
 *
 * ```ts
 * import { Context, Effect, Layer } from "effect"
 * import { Harness } from "kurogo/testing"
 *
 * class Database extends Context.Service<Database, {
 *   readonly query: (sql: string) => Effect.Effect<ReadonlyArray<string>>
 * }>()("app/Database") {}
 *
 * class RequestTx extends Context.Service<RequestTx, {
 *   readonly db: Database["Service"]
 * }>()("app/RequestTx") {}
 *
 * // Built once for the entire run
 * const DbHarness = Harness.run(
 *   "app/Database",
 *   Layer.succeed(Database, { query: () => Effect.succeed(["row-1"]) })
 * )
 *
 * // Built fresh on every test attempt, using the run-level database
 * const TxHarness = Harness.attempt(
 *   "app/RequestTx",
 *   Layer.effect(RequestTx, Effect.map(Database, (db) => ({ db })))
 * ).pipe(Harness.provide(DbHarness))
 *
 * // Typed replacement for Spec.override or Spec.matrix
 * const MemoryDbOverride = Harness.override(
 *   DbHarness,
 *   Layer.succeed(Database, { query: () => Effect.succeed(["fake-row"]) })
 * )
 *
 * void TxHarness
 * void MemoryDbOverride
 * ```
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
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
export type Tier = "run" | "suite" | "test" | "attempt"

/**
 * Upstream lifecycle tiers allowed to feed a downstream `T`-tier harness.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type AllowedUpstream<T extends Tier> = T extends "run" ? "run"
  : T extends "suite" ? "run" | "suite"
  : T extends "test" ? "run" | "suite" | "test"
  : Tier

/**
 * Shorter-lived of two lifecycle tiers.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type NarrowerTier<A extends Tier, B extends Tier> = A extends infer TA extends Tier
  ? B extends infer TB extends Tier ? [TA] extends [AllowedUpstream<TB>] ? TB : TA
  : never
  : never

/**
 * Compile-time guard rejecting dependencies on shorter-lived tiers (sound even
 * for union tiers).
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type TierOrder<Upstream extends Tier, Downstream extends Tier> = [
  Downstream extends infer D extends Tier ? [Upstream] extends [AllowedUpstream<D>] ? never : D
    : never
] extends [never] ? unknown
  : {
    readonly __tierError: `TierInversion: '${Downstream}' harness cannot depend on shorter-lived '${Upstream}' harness`
  }

/**
 * Clock domain tracked statically across harnesses and specs.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ClockMode = "any" | "live" | "virtual"

/**
 * Combines two {@link ClockMode}s (sound even on union clock modes); mixing
 * `"live"` and `"virtual"` produces `never`.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type MergeClock<A extends ClockMode, B extends ClockMode> =
  ("virtual" extends B ? ("live" extends A ? true : false) : false) extends true ? never
    : ("live" extends B ? ("virtual" extends A ? true : false) : false) extends true ? never
    : [A] extends ["any"] ? B
    : [B] extends ["any"] ? A
    : A extends infer CA extends ClockMode
      ? B extends infer CB extends ClockMode ? CA extends "any" ? CB : CB extends "any" ? CA : CA
      : never
    : never

/**
 * Compile-time guard rejecting `"live"` + `"virtual"` clock mixing.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type ClockCompat<A extends ClockMode, B extends ClockMode> = [MergeClock<A, B>] extends [never] ? {
    readonly __clockError:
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
> extends Pipeable.Pipeable, Inspectable.Inspectable {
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
   * Services provided by `H` (distributive over unions, `never` on `never`).
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Out<H> = H extends Harness<infer O, unknown, unknown, Tier, ClockMode> ? O : never

  /**
   * Typed layer construction errors of `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Error<H> = H extends Harness<never, infer E, unknown, Tier, ClockMode> ? E : never

  /**
   * Services required by `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type In<H> = H extends Harness<never, unknown, infer I, Tier, ClockMode> ? I : never

  /**
   * Lifecycle tier of `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type TierOf<H> = H extends Harness<never, unknown, unknown, infer T, ClockMode> ? T : never

  /**
   * Clock domain of `H`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ClockOf<H> = H extends Harness<never, unknown, unknown, Tier, infer C> ? C : never
}

/**
 * Runtime type identifier for {@link HarnessOverride} values created via
 * {@link override}.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const HarnessOverrideTypeId = "~kurogo/testing/HarnessOverride" as const

/**
 * Typed replacement binding for a specific {@link Harness} node applied via
 * `Spec.override` or `Spec.matrix`.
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
  readonly [HarnessOverrideTypeId]: typeof HarnessOverrideTypeId
  readonly targetId: string
  readonly replacement: Harness<Out, E, In, T, C>
}

/**
 * Utility types for extracting components of a {@link HarnessOverride}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace HarnessOverride {
  /**
   * Any harness override regardless of service types.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Any = HarnessOverride<never, unknown, unknown, Tier, ClockMode>

  /**
   * Services provided by the overridden target.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Out<O> = O extends HarnessOverride<infer Out, unknown, unknown, Tier, ClockMode> ? Out : never

  /**
   * Typed layer construction errors of the replacement.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Error<O> = O extends HarnessOverride<never, infer E, unknown, Tier, ClockMode> ? E : never

  /**
   * Services required by the replacement layer.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type In<O> = O extends HarnessOverride<never, unknown, infer In, Tier, ClockMode> ? In : never

  /**
   * Lifecycle tier of the overridden target.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type TierOf<O> = O extends HarnessOverride<never, unknown, unknown, infer T, ClockMode> ? T : never

  /**
   * Clock domain of the overridden target.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ClockOf<O> = O extends HarnessOverride<never, unknown, unknown, Tier, infer C> ? C : never
}

/**
 * Returns whether a value is a {@link Harness}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isHarness = (u: unknown): u is Harness.Any => Predicate.hasProperty(u, HarnessTypeId)

/**
 * Returns whether a value is a {@link HarnessOverride}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isHarnessOverride = (u: unknown): u is HarnessOverride.Any =>
  Predicate.hasProperty(u, HarnessOverrideTypeId)

/**
 * Declares a `"run"`-tier harness built once across the entire test run and
 * torn down LIFO when the run completes.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const run: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<never> | undefined
  ): Harness<Out, E, In, "run", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: HarnessOptions<C> & { readonly clock: C }
  ): Harness<Out, E, In, "run", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<C> | undefined
  ): Harness<Out, E, In, "run", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "run", C> => Ast.makeTierHarness("run", id, layer, options)

/**
 * Declares a `"suite"`-tier harness built once per enclosing suite subtree.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const suite: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<never> | undefined
  ): Harness<Out, E, In, "suite", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: HarnessOptions<C> & { readonly clock: C }
  ): Harness<Out, E, In, "suite", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<C> | undefined
  ): Harness<Out, E, In, "suite", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "suite", C> => Ast.makeTierHarness("suite", id, layer, options)

/**
 * Declares a `"test"`-tier harness built once per logical test (preserved across
 * retries of the same test unless rebuilt at `"attempt"` tier).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const test: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<never> | undefined
  ): Harness<Out, E, In, "test", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: HarnessOptions<C> & { readonly clock: C }
  ): Harness<Out, E, In, "test", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<C> | undefined
  ): Harness<Out, E, In, "test", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "test", C> => Ast.makeTierHarness("test", id, layer, options)

/**
 * Declares an `"attempt"`-tier harness rebuilt cleanly on every test execution
 * and every retry attempt.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const attempt: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<never> | undefined
  ): Harness<Out, E, In, "attempt", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: HarnessOptions<C> & { readonly clock: C }
  ): Harness<Out, E, In, "attempt", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: HarnessOptions<C> | undefined
  ): Harness<Out, E, In, "attempt", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: HarnessOptions<C> | undefined
): Harness<Out, E, In, "attempt", C> => Ast.makeTierHarness("attempt", id, layer, options)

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
      Ast.attachUpstream(Ast.getHarnessInternal(upstream), Ast.getHarnessInternal(downstream), false)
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
      Ast.attachUpstream(Ast.getHarnessInternal(upstream), Ast.getHarnessInternal(downstream), true)
    )
)

/**
 * Declares a typed replacement for a specific {@link Harness} node applied via
 * `Spec.override` or `Spec.matrix` while preserving downstream dependency edges.
 *
 * `Out` is anchored strictly from `target` via `Types.NoInfer<Out>`, rejecting
 * `Layer.empty` or mismatched service replacements at compile time.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const override = <H extends Harness.Any, E2, In2>(
  target: H,
  replacement: Layer.Layer<Harness.Out<Types.NoInfer<H>>, E2, In2>,
  options?: Pick<HarnessOptions<Harness.ClockOf<H>>, "capacity" | "buildTimeout" | "teardownTimeout"> | undefined
): HarnessOverride<Harness.Out<H>, E2, In2, Harness.TierOf<H>, Harness.ClockOf<H>> => {
  const targetInternal = Ast.getHarnessInternal(target)
  const replacementHarness = Ast.makeTierHarness<
    Harness.Out<H>,
    E2,
    In2,
    Harness.TierOf<H>,
    Harness.ClockOf<H>
  >(
    target.tier as Harness.TierOf<H>,
    target.id,
    replacement as unknown as Layer.Layer<Harness.Out<H>, E2, In2>,
    {
      clock: target.clock as Harness.ClockOf<H>,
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
        : {})
    }
  )
  return {
    [HarnessOverrideTypeId]: HarnessOverrideTypeId,
    targetId: target.id,
    replacement: replacementHarness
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
  Ast.makeTierHarness(
    "attempt",
    "kurogo/testing/TestClock",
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
  Ast.makeTierHarness("attempt", "kurogo/testing/TestConsole", TestConsole.layer, { clock: "any" })

const downgradeVirtualClock = (node: Ast.HarnessInternal): Ast.HarnessInternal => {
  const nextUpstreams = node.upstreams.map((edge) => {
    const nextHarness = downgradeVirtualClock(edge.harness)
    return nextHarness === edge.harness ? edge : { ...edge, harness: nextHarness }
  })
  const upstreamsChanged = nextUpstreams.some((u, i) => u !== node.upstreams[i])
  if (node.clock !== "virtual" && !upstreamsChanged) return node
  return {
    ...node,
    clock: node.clock === "virtual" ? "any" : node.clock,
    upstreams: nextUpstreams
  }
}

/**
 * Explicit escape hatch permitting a `"virtual"`-clock harness to be composed
 * alongside `"live"` harnesses (for hybrid tests driving a real browser against
 * an in-process server with isolated virtual time).
 *
 * **Example** (Bridging virtual `TestClock` alongside a live harness)
 *
 * ```ts
 * import { Harness } from "kurogo/testing"
 *
 * const BridgedClock = Harness.bridgeLiveClock(Harness.testClock())
 * void BridgedClock
 * ```
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const bridgeLiveClock = <Out, E, In, T extends Tier>(
  harness: Harness<Out, E, In, T, "virtual">
): Harness<Out, E, In, T, "any"> => {
  const internal = Ast.getHarnessInternal(harness)
  return Ast.makeHarnessObject<Harness<Out, E, In, T, "any">>(downgradeVirtualClock(internal))
}
