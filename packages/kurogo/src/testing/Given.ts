/**
 * Yieldable scoped precondition tokens for branching `Spec.given` trees in
 * `kurogo/testing`.
 *
 * A {@link Given} value is simultaneously a tiered {@link Harness.Harness}
 * (passed to `Spec.given` or `Spec.provide`) and a `Context.Service`
 * (`yield* MyGiven` inside `Effect.gen`), enabling typed prefix sharing across
 * branching test subtrees without boilerplate service classes.
 *
 * **Example** (Sharing scoped preconditions across a branching `Spec.given` tree)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Assert, Given, Spec } from "kurogo/testing"
 *
 * const Account = Given.suite(
 *   "Account",
 *   Effect.succeed({ id: "acc_1", role: "admin" as const })
 * )
 *
 * const Session = Given.attempt(
 *   "Session",
 *   Effect.gen(function*() {
 *     const account = yield* Account
 *     return { token: `tok_${account.id}` }
 *   })
 * )
 *
 * export const authSpec = Spec.given("with seeded account", Account, [
 *   Spec.given("with active session", Session, [
 *     Spec.test("derives token from account", () =>
 *       Effect.gen(function*() {
 *         const account = yield* Account
 *         const session = yield* Session
 *         yield* Assert.strictEqual(session.token, `tok_${account.id}`)
 *       }))
 *   ])
 * ])
 * ```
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
 * Type identifier for a {@link GivenTag}'s tier-qualified literal name.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const GivenTagId = "~kurogo/testing/Given/Tag" as const

/**
 * Type identifier carrying an invariant type witness for a {@link GivenTag}'s
 * yielded value type.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const GivenValueId = "~kurogo/testing/Given/Value" as const

/**
 * Nominal service identifier for a named, tier-qualified {@link Given}
 * precondition token. Encodes both tier `T` and name `Name`, and is invariant
 * in `A` so neither cross-tier collisions nor incompatible value types can
 * falsely satisfy each other in `Exclude`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface GivenTag<
  Name extends string,
  A,
  T extends Harness.Tier = Harness.Tier
> {
  readonly [GivenTagId]: `${T}/${Name}`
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
  T extends Harness.Tier = Harness.Tier,
  out C extends Harness.ClockMode = Harness.ClockMode
> extends Harness.Harness<GivenTag<Name, A, T>, E, In, T, C>, Context.Service<GivenTag<Name, A, T>, A> {}

let nextGivenId = 0

const makeGiven = <const Name extends string, A, E, R, T extends Harness.Tier, C extends Harness.ClockMode>(
  tier: T,
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, T, C> => {
  const serviceKey = `kurogo/testing/Given/${tier}/${name}#${++nextGivenId}`
  const tag = Context.Service<GivenTag<Name, A, T>, A>(serviceKey)
  const layer = Layer.effect(tag, acquire)
  const internal = Ast.makeTierHarnessInternal(tier, serviceKey, layer, options)

  return Object.assign(tag, {
    [Ast.HarnessTypeId]: Ast.HarnessVariance,
    [Ast.HarnessInternalSymbol]: internal,
    id: internal.id,
    tier: internal.tier,
    clock: internal.clock,
    capacity: internal.capacity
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
export const attempt: {
  <const Name extends string, A, E, R>(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<never> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "attempt", "any">
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options: Harness.HarnessOptions<C> & { readonly clock: C }
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "attempt", C>
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<C> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "attempt", C | "any">
} = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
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
export const test: {
  <const Name extends string, A, E, R>(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<never> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "test", "any">
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options: Harness.HarnessOptions<C> & { readonly clock: C }
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "test", C>
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<C> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "test", C | "any">
} = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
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
export const suite: {
  <const Name extends string, A, E, R>(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<never> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "suite", "any">
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options: Harness.HarnessOptions<C> & { readonly clock: C }
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "suite", C>
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<C> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "suite", C | "any">
} = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
  name: Name,
  acquire: Effect.Effect<A, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Given<Name, A, E, Exclude<R, Scope.Scope>, "suite", C> => makeGiven("suite", name, acquire, options)

/**
 * Declares a `"run"`-tier yieldable precondition shared across all specs in the
 * test run that provide the returned token.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const run: {
  <const Name extends string, A, E, R>(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<never> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "run", "any">
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options: Harness.HarnessOptions<C> & { readonly clock: C }
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "run", C>
  <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
    name: Name,
    acquire: Effect.Effect<A, E, R>,
    options?: Harness.HarnessOptions<C> | undefined
  ): Given<Name, A, E, Exclude<R, Scope.Scope>, "run", C | "any">
} = <const Name extends string, A, E, R, C extends Harness.ClockMode = "any">(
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
export const effect: {
  <E, R>(
    name: string,
    setup: Effect.Effect<void, E, R>,
    options?: Harness.HarnessOptions<never> | undefined
  ): Harness.Harness<never, E, Exclude<R, Scope.Scope>, "attempt", "any">
  <E, R, C extends Harness.ClockMode = "any">(
    name: string,
    setup: Effect.Effect<void, E, R>,
    options: Harness.HarnessOptions<C> & { readonly clock: C }
  ): Harness.Harness<never, E, Exclude<R, Scope.Scope>, "attempt", C>
  <E, R, C extends Harness.ClockMode = "any">(
    name: string,
    setup: Effect.Effect<void, E, R>,
    options?: Harness.HarnessOptions<C> | undefined
  ): Harness.Harness<never, E, Exclude<R, Scope.Scope>, "attempt", C | "any">
} = <E, R, C extends Harness.ClockMode = "any">(
  name: string,
  setup: Effect.Effect<void, E, R>,
  options?: Harness.HarnessOptions<C> | undefined
): Harness.Harness<never, E, Exclude<R, Scope.Scope>, "attempt", C> =>
  Ast.makeTierHarness("attempt", `kurogo/testing/Given/effect/${name}`, Layer.effectDiscard(setup), options)
