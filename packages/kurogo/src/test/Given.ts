/**
 * Yieldable scoped precondition tokens for branching `Spec.given` trees in
 * `kurogo/test`.
 *
 * A {@link Given} value is simultaneously a tiered {@link Harness.Harness}
 * (passed to `Spec.given` or `Spec.provide`) and a `Context.Service`
 * (`yield* MyGiven` inside `Effect.gen`), enabling typed prefix sharing across
 * branching test subtrees without boilerplate service classes.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import type * as Types from "effect/Types"
import type * as Harness from "./Harness.ts"
import * as Ast from "./internal/ast.ts"

/**
 * Runtime symbol identifying a {@link GivenTag}'s literal name.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const GivenTagId = "~kurogo/test/Given/Tag" as const

/**
 * Runtime symbol carrying an invariant type witness for a {@link GivenTag}'s
 * yielded value type.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const GivenValueId = "~kurogo/test/Given/Value" as const

/**
 * Nominal service identifier for a named {@link Given} precondition token.
 * Invariant in `A` so accidental name collisions with incompatible types cannot
 * unify in `Exclude`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface GivenTag<Name extends string, A> {
  readonly [GivenTagId]: Name
  readonly [GivenValueId]: Types.Invariant<A>
}

/**
 * Dual-purpose precondition token: pass to `Spec.given(label, token, children)`
 * to scope its acquisition over a subtree, and `yield* token` inside descendant
 * `Effect.gen` tests (or nested `Given` definitions) to read its value `A`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Given<
  Name extends string,
  A,
  out E = never,
  out In = never,
  out T extends Harness.Tier = Harness.Tier,
  out C extends Harness.ClockMode = Harness.ClockMode
> extends Harness.Harness<GivenTag<Name, A>, E, In, T, C>, Context.Service<GivenTag<Name, A>, A> {}

const makeGiven = <const Name extends string, A, E, R, T extends Harness.Tier, C extends Harness.ClockMode>(
  tier: T,
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, T, C> => {
  const serviceKey = `kurogo/test/Given/${tier}/${name}`
  const tag = Context.Service<GivenTag<Name, A>, A>(serviceKey)
  const layer = Layer.effect(tag, acquire)
  const internal: Ast.HarnessInternal = {
    id: serviceKey,
    tier,
    clock: options?.clock ?? "any",
    capacity: options?.capacity ?? { _tag: "Unbounded" },
    ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
    ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {}),
    layer: layer as unknown as Layer.Layer<never, unknown, unknown>,
    upstreams: []
  }

  return Object.assign(tag, {
    [Ast.HarnessTypeId]: Ast.HarnessVariance,
    [Ast.HarnessInternalSymbol]: internal,
    id: internal.id,
    tier: internal.tier,
    clock: internal.clock,
    capacity: internal.capacity,
    layer
  }) as unknown as Given<Name, A, E, Exclude<R, Scope.Scope>, T, C>
}

/**
 * Declares an `"attempt"`-tier yieldable precondition acquired fresh for every
 * test attempt (and rebuilt on retry).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const attempt = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, "attempt", C> => makeGiven("attempt", name, acquire, options)

/**
 * Declares a `"test"`-tier yieldable precondition acquired once per test.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const test = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, "test", C> => makeGiven("test", name, acquire, options)

/**
 * Declares a `"suite"`-tier yieldable precondition acquired once per enclosing
 * `Spec.given` subtree.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const suite = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, "suite", C> => makeGiven("suite", name, acquire, options)

/**
 * Declares a `"run"`-tier yieldable precondition shared across all specs in the
 * test run under the given `name`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const run = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, "run", C> => makeGiven("run", name, acquire, options)

/**
 * Declares a side-effecting `"attempt"`-tier setup harness (produces no yielded
 * value; runs inside each attempt's `Scope` before descendant test bodies).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const effect = <E, R, C extends Harness.ClockMode = "any">(
  name: string,
  setup: Effect.Effect<void, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Harness.Harness<never, E, Exclude<R, Scope.Scope>, "attempt", C> =>
  Ast.makeHarnessObject<Harness.Harness<never, E, Exclude<R, Scope.Scope>, "attempt", C>>({
    id: `kurogo/test/Given/effect/${name}`,
    tier: "attempt",
    clock: (options?.clock ?? "any") as C,
    capacity: options?.capacity ?? { _tag: "Unbounded" },
    ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
    ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {}),
    layer: Layer.effectDiscard(setup) as unknown as Layer.Layer<never, unknown, unknown>,
    upstreams: []
  })
