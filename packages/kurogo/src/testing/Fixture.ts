/**
 * Runner-aware test fixtures with explicit lifetimes, resource capacity limits,
 * and clock domain checks for `kurogo/testing`.
 *
 * For everyday test setup, pass plain Effect `Layer`s and `Effect`s directly to
 * `Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`, `Spec.beforeEach`,
 * or `Spec.forEach`. Reach for {@link Fixture} when building reusable resources
 * that need runner-level metadata—such as browser pool concurrency slots
 * (`PlayFixture.chromium`), managed app servers (`AppServer.command`), virtual
 * clocks ({@link testClock}), or cross-file deduplication and {@link override}
 * targets.
 *
 * **Example** (Defining a reusable fixture with capacity limits and an override)
 *
 * ```ts
 * import { Context, Effect, Layer } from "effect"
 * import { Fixture } from "kurogo/testing"
 *
 * class Database extends Context.Service<Database, {
 *   readonly query: (sql: string) => Effect.Effect<ReadonlyArray<string>>
 * }>()("app/Database") {}
 *
 * class RequestTx extends Context.Service<RequestTx, {
 *   readonly db: Database["Service"]
 * }>()("app/RequestTx") {}
 *
 * // Shared across the entire run with an explicit concurrency cap
 * const DbFixture = Fixture.run(
 *   "app/Database",
 *   Layer.succeed(Database, { query: () => Effect.succeed(["row-1"]) }),
 *   { capacity: { _tag: "Slots", permits: 4 } }
 * )
 *
 * // Built fresh on every test attempt, wired to the run-level database
 * const TxFixture = Fixture.attempt(
 *   "app/RequestTx",
 *   Layer.effect(RequestTx, Effect.map(Database, (db) => ({ db })))
 * ).pipe(Fixture.provide(DbFixture))
 *
 * // Typed replacement for Spec.override or Spec.matrix
 * const MemoryDbOverride = Fixture.override(
 *   DbFixture,
 *   Layer.succeed(Database, { query: () => Effect.succeed(["fake-row"]) })
 * )
 *
 * void TxFixture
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
 * Runtime type identifier for {@link Fixture} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const FixtureTypeId = Ast.FixtureTypeId

/**
 * Explicit lifecycle tier for a {@link Fixture}, ordered from longest-lived
 * (`"run"`) to shortest-lived (`"attempt"`).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Tier = "run" | "suite" | "test" | "attempt"

/**
 * Upstream lifecycle tiers allowed to feed a downstream `T`-tier fixture.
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
    readonly __tierError: `TierInversion: '${Downstream}' fixture cannot depend on shorter-lived '${Upstream}' fixture`
  }

/**
 * Clock domain tracked statically across fixtures and specs.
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
      "ClockModeConflict: cannot mix virtual TestClock with live browser/IO fixtures (use play.clock for browser fake timers)"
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
 * Lifecycle, concurrency, and timeout options for constructing a {@link Fixture}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FixtureOptions<C extends ClockMode = "any"> {
  /** Clock domain required by this fixture. Defaults to `"any"`. */
  readonly clock?: C | undefined
  /** Scheduler concurrency permits acquired before an attempt's timeout starts. */
  readonly capacity?: ResourceCapacity | undefined
  /** Maximum live-clock duration allowed to build this fixture layer. */
  readonly buildTimeout?: Duration.Input | undefined
  /** Maximum live-clock grace period allowed for Scope teardown finalizers. */
  readonly teardownTimeout?: Duration.Input | undefined
}

/**
 * Typed, runner-managed `Layer` fixture deduplicated by explicit `id` inside
 * tier-scoped stores.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Fixture<
  in Out,
  out E = never,
  out In = never,
  out T extends Tier = Tier,
  out C extends ClockMode = ClockMode
> extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [FixtureTypeId]: {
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
 * Utility types for extracting components of a {@link Fixture}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace Fixture {
  /**
   * Any fixture regardless of service types.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Any = Fixture<never, unknown, unknown, Tier, ClockMode>

  /**
   * Services provided by `F` (distributive over unions, `never` on `never`).
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Out<F> = F extends Fixture<infer O, unknown, unknown, Tier, ClockMode> ? O : never

  /**
   * Typed layer construction errors of `F`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Error<F> = F extends Fixture<never, infer E, unknown, Tier, ClockMode> ? E : never

  /**
   * Services required by `F`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type In<F> = F extends Fixture<never, unknown, infer I, Tier, ClockMode> ? I : never

  /**
   * Lifecycle tier of `F`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type TierOf<F> = F extends Fixture<never, unknown, unknown, infer T, ClockMode> ? T : never

  /**
   * Clock domain of `F`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ClockOf<F> = F extends Fixture<never, unknown, unknown, Tier, infer C> ? C : never
}

/**
 * Runtime type identifier for {@link FixtureOverride} values created via
 * {@link override}.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const FixtureOverrideTypeId = "~kurogo/testing/FixtureOverride" as const

/**
 * Typed replacement binding for a specific {@link Fixture} node applied via
 * `Spec.override` or `Spec.matrix`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FixtureOverride<
  in Out,
  out E = never,
  out In = never,
  out T extends Tier = Tier,
  out C extends ClockMode = ClockMode
> {
  readonly [FixtureOverrideTypeId]: typeof FixtureOverrideTypeId
  readonly targetId: string
  readonly replacement: Fixture<Out, E, In, T, C>
}

/**
 * Utility types for extracting components of a {@link FixtureOverride}.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace FixtureOverride {
  /**
   * Any fixture override regardless of service types.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Any = FixtureOverride<never, unknown, unknown, Tier, ClockMode>

  /**
   * Services provided by the overridden target.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Out<O> = O extends FixtureOverride<infer Out, unknown, unknown, Tier, ClockMode> ? Out : never

  /**
   * Typed layer construction errors of the replacement.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Error<O> = O extends FixtureOverride<never, infer E, unknown, Tier, ClockMode> ? E : never

  /**
   * Services required by the replacement layer.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type In<O> = O extends FixtureOverride<never, unknown, infer In, Tier, ClockMode> ? In : never

  /**
   * Lifecycle tier of the overridden target.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type TierOf<O> = O extends FixtureOverride<never, unknown, unknown, infer T, ClockMode> ? T : never

  /**
   * Clock domain of the overridden target.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ClockOf<O> = O extends FixtureOverride<never, unknown, unknown, Tier, infer C> ? C : never
}

/**
 * Returns whether a value is a {@link Fixture}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFixture = (u: unknown): u is Fixture.Any => Predicate.hasProperty(u, FixtureTypeId)

/**
 * Returns whether a value is a {@link FixtureOverride}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isFixtureOverride = (u: unknown): u is FixtureOverride.Any =>
  Predicate.hasProperty(u, FixtureOverrideTypeId)

/**
 * Declares a `"run"`-tier fixture built once across the entire test run (or
 * once per `Spec.matrix` branch) and torn down when it completes.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const run: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<never> | undefined
  ): Fixture<Out, E, In, "run", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: FixtureOptions<C> & { readonly clock: C }
  ): Fixture<Out, E, In, "run", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<C> | undefined
  ): Fixture<Out, E, In, "run", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: FixtureOptions<C> | undefined
): Fixture<Out, E, In, "run", C> => Ast.makeTierFixture("run", id, layer, options)

/**
 * Declares a `"suite"`-tier fixture built once per enclosing spec subtree.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const suite: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<never> | undefined
  ): Fixture<Out, E, In, "suite", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: FixtureOptions<C> & { readonly clock: C }
  ): Fixture<Out, E, In, "suite", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<C> | undefined
  ): Fixture<Out, E, In, "suite", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: FixtureOptions<C> | undefined
): Fixture<Out, E, In, "suite", C> => Ast.makeTierFixture("suite", id, layer, options)

/**
 * Declares a `"test"`-tier fixture built once per logical test (preserved
 * across retries of the same test).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const test: {
  <Out, E = never, In = never>(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<never> | undefined
  ): Fixture<Out, E, In, "test", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: FixtureOptions<C> & { readonly clock: C }
  ): Fixture<Out, E, In, "test", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<C> | undefined
  ): Fixture<Out, E, In, "test", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: FixtureOptions<C> | undefined
): Fixture<Out, E, In, "test", C> => Ast.makeTierFixture("test", id, layer, options)

/**
 * Declares an `"attempt"`-tier fixture rebuilt cleanly on every test execution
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
    options?: FixtureOptions<never> | undefined
  ): Fixture<Out, E, In, "attempt", "any">
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options: FixtureOptions<C> & { readonly clock: C }
  ): Fixture<Out, E, In, "attempt", C>
  <Out, E = never, In = never, C extends ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: FixtureOptions<C> | undefined
  ): Fixture<Out, E, In, "attempt", C | "any">
} = <Out, E = never, In = never, C extends ClockMode = "any">(
  id: string,
  layer: Layer.Layer<Out, E, In>,
  options?: FixtureOptions<C> | undefined
): Fixture<Out, E, In, "attempt", C> => Ast.makeTierFixture("attempt", id, layer, options)

/**
 * Wires `upstream` into `downstream` while keeping each fixture at its own
 * lifecycle tier. Rejects tier inversions and `"live"`/`"virtual"` clock
 * conflicts at compile time.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const provide: {
  <OutUp, EUp, InUp, TUp extends Tier, CUp extends ClockMode>(
    upstream: Fixture<OutUp, EUp, InUp, TUp, CUp>
  ): <OutDown, EDown, InDown, TDown extends Tier, CDown extends ClockMode>(
    downstream:
      & Fixture<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>
  ) => Fixture<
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
      & Fixture<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>,
    upstream: Fixture<OutUp, EUp, InUp, TUp, CUp>
  ): Fixture<
    OutDown,
    EUp | EDown,
    InUp | Exclude<InDown, OutUp>,
    TDown,
    MergeClock<CUp, CDown>
  >
} = Function.dual(
  2,
  (downstream: Fixture.Any, upstream: Fixture.Any): Fixture.Any =>
    Ast.makeFixtureObject(
      Ast.attachUpstream(Ast.getFixtureInternal(upstream), Ast.getFixtureInternal(downstream), false)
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
    upstream: Fixture<OutUp, EUp, InUp, TUp, CUp>
  ): <OutDown, EDown, InDown, TDown extends Tier, CDown extends ClockMode>(
    downstream:
      & Fixture<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>
  ) => Fixture<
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
      & Fixture<OutDown, EDown, InDown, TDown, CDown>
      & TierOrder<TUp, TDown>
      & ClockCompat<CUp, CDown>,
    upstream: Fixture<OutUp, EUp, InUp, TUp, CUp>
  ): Fixture<
    OutUp | OutDown,
    EUp | EDown,
    InUp | Exclude<InDown, OutUp>,
    NarrowerTier<TUp, TDown>,
    MergeClock<CUp, CDown>
  >
} = Function.dual(
  2,
  (downstream: Fixture.Any, upstream: Fixture.Any): Fixture.Any =>
    Ast.makeFixtureObject(
      Ast.attachUpstream(Ast.getFixtureInternal(upstream), Ast.getFixtureInternal(downstream), true)
    )
)

/**
 * Declares a typed replacement for a specific {@link Fixture} node applied via
 * `Spec.override` or `Spec.matrix` while preserving downstream dependency edges.
 *
 * `Out` is anchored strictly from `target` via `Types.NoInfer<Out>`, rejecting
 * `Layer.empty` or mismatched service replacements at compile time.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const override = <F extends Fixture.Any, E2, In2>(
  target: F,
  replacement: Layer.Layer<Fixture.Out<Types.NoInfer<F>>, E2, In2>,
  options?: Pick<FixtureOptions<Fixture.ClockOf<F>>, "capacity" | "buildTimeout" | "teardownTimeout"> | undefined
): FixtureOverride<Fixture.Out<F>, E2, In2, Fixture.TierOf<F>, Fixture.ClockOf<F>> => {
  const targetInternal = Ast.getFixtureInternal(target)
  const replacementFixture = Ast.makeTierFixture<
    Fixture.Out<F>,
    E2,
    In2,
    Fixture.TierOf<F>,
    Fixture.ClockOf<F>
  >(
    target.tier as Fixture.TierOf<F>,
    target.id,
    replacement as unknown as Layer.Layer<Fixture.Out<F>, E2, In2>,
    {
      clock: target.clock as Fixture.ClockOf<F>,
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
    [FixtureOverrideTypeId]: FixtureOverrideTypeId,
    targetId: target.id,
    replacement: replacementFixture
  }
}

/**
 * Attempt-scoped deterministic `TestClock` fixture (`ClockMode = "virtual"`).
 *
 * Cannot be combined with `"live"` fixtures (such as browser pools or `Play`)
 * at compile time.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const testClock = (
  options?: TestClock.TestClock.Options | undefined
): Fixture<TestClock.TestClock, never, never, "attempt", "virtual"> =>
  Ast.makeTierFixture(
    "attempt",
    "kurogo/testing/TestClock",
    TestClock.layer(options),
    { clock: "virtual" },
    { isTestClock: true }
  )

/**
 * Attempt-scoped `TestConsole` fixture capturing `Console.*` output per attempt.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const testConsole = (): Fixture<TestConsole.TestConsole, never, never, "attempt", "any"> =>
  Ast.makeTierFixture("attempt", "kurogo/testing/TestConsole", TestConsole.layer, { clock: "any" })

const downgradeVirtualClock = (node: Ast.FixtureInternal): Ast.FixtureInternal => {
  const nextUpstreams = node.upstreams.map((edge) => {
    const nextFixture = downgradeVirtualClock(edge.fixture)
    return nextFixture === edge.fixture ? edge : { ...edge, fixture: nextFixture }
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
 * Explicit escape hatch permitting a `"virtual"`-clock fixture to be composed
 * alongside `"live"` fixtures (for hybrid tests driving a real browser against
 * an in-process server with isolated virtual time).
 *
 * **Example** (Bridging virtual `TestClock` alongside a live fixture)
 *
 * ```ts
 * import { Fixture } from "kurogo/testing"
 *
 * const BridgedClock = Fixture.bridgeLiveClock(Fixture.testClock())
 * void BridgedClock
 * ```
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const bridgeLiveClock = <Out, E, In, T extends Tier>(
  fixture: Fixture<Out, E, In, T, "virtual">
): Fixture<Out, E, In, T, "any"> => {
  const internal = Ast.getFixtureInternal(fixture)
  return Ast.makeFixtureObject<Fixture<Out, E, In, T, "any">>(downgradeVirtualClock(internal))
}
