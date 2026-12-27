/**
 * First-class immutable test specification AST (`Spec<R, C>`) and composable
 * scoping/branching combinators for `kurogo/testing`.
 *
 * Separates **tree structure** (`Spec.suite`, `Spec.given`, `Spec.each`,
 * `Spec.provide`, `Spec.matrix`, aspects) from **test execution** (standard
 * `Effect.gen` bodies + `Spec.step` grouping). Every `Spec` tracks its required
 * Effect services `R` and {@link Harness.ClockMode} `C` at compile time.
 *
 * **Example** (Composing suites, tables, property tests, steps, and aspects)
 *
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Assert, Spec } from "kurogo/testing"
 *
 * export const mathSpec = Spec.suite("math", [
 *   Spec.test("tracks hierarchical steps", () =>
 *     Effect.gen(function*() {
 *       const sum = yield* Spec.step("add", Effect.succeed(2 + 2))
 *       yield* Assert.strictEqual(sum, 4)
 *     })),
 *
 *   Spec.each("rounding", { floor: 3.9, ceil: 3.1 }, (input, label) =>
 *     Spec.test(label, () =>
 *       Assert.strictEqual(Math.round(input), label === "floor" ? 4 : 3))),
 *
 *   Spec.prop("addition commutes", [Schema.Int, Schema.Int], (a, b) =>
 *     Assert.strictEqual(a + b, b + a))
 * ]).pipe(
 *   Spec.timeout("5 seconds"),
 *   Spec.retry(1),
 *   Spec.tag("unit")
 * )
 * ```
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Arbitrary from "effect/Arbitrary"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Function from "effect/Function"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Types from "effect/Types"
import * as Harness from "./Harness.ts"
import * as Ast from "./internal/ast.ts"
import * as Runtime from "./internal/runtime.ts"
import type * as PlayHarness from "./PlayHarness.ts"
import type * as Reporter from "./Reporter.ts"

/**
 * Runtime type identifier for {@link Spec} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const SpecTypeId = Ast.SpecTypeId

/**
 * Type identifier for a lexically scoped {@link Fixture}'s tier marker.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const FixtureTierId = "~kurogo/testing/Spec/FixtureTier" as const

/**
 * Phantom service marker recording the lifecycle tier `T` of a lexically scoped
 * {@link Fixture} created by {@link given}.
 *
 * Never looked up at runtime (each fixture reads its own unique internal
 * `Context.Service`); exists solely in the `R` channel so enclosing
 * {@link given} blocks discharge their own tier and wider-tier fixtures reject
 * narrower-tier outer fixtures at compile time.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FixtureTier<T extends Harness.Tier = Harness.Tier> {
  readonly [FixtureTierId]: Types.Invariant<T>
}

/**
 * Yieldable accessor passed to the callback of a lexical {@link given} block.
 *
 * `yield* fixture` inside descendant `Effect.gen` tests or nested {@link given}
 * `acquire` effects to read the scoped value `A` built at lifecycle tier `T`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Fixture<A, T extends Harness.Tier = "attempt"> = Effect.Effect<A, never, FixtureTier<T>>

/**
 * Tiered fixture descriptor accepted by {@link given} when configuring a
 * lifecycle tier (`"run"`, `"suite"`, `"test"`, or `"attempt"`), clock domain,
 * resource capacity, or build/teardown timeouts for a local fixture.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface FixtureOptions<
  A = unknown,
  E = unknown,
  R = unknown,
  T extends Harness.Tier = Harness.Tier,
  C extends Harness.ClockMode = Harness.ClockMode
> extends Harness.HarnessOptions<C> {
  /** Scoped effect producing the fixture value (or performing setup). */
  readonly acquire: Effect.Effect<A, E, R>
  /** Lifecycle tier at which `acquire` runs. Defaults to `"attempt"`. */
  readonly tier?: T | undefined
}

type CheckEffectSuccess<A> = 0 extends 1 & A ? { readonly __bodyError: "Test Effect must not succeed with `any`" }
  : [A] extends [void] ? unknown
  : [Extract<A, Effect.Effect<unknown, unknown, unknown>>] extends [never]
    ? [Extract<A, PromiseLike<unknown>>] extends [never]
      ? { readonly __bodyError: "Test Effect must succeed with void (assert on value or call Effect.asVoid)" }
    : { readonly __bodyError: "Test Effect must not succeed with a Promise" }
  : { readonly __bodyError: "Test Effect returned a nested Effect — missing `yield*`?" }

/**
 * Non-distributive compile-time guard verifying that a test body returns
 * `Effect<void, E, R>`: rejects `any`, `never`, `PromiseLike`, partial union
 * returns (such as `Effect<void> | undefined`), nested `Effect<Effect<...>>`
 * (forgotten `yield*`), and stray non-`void` values.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type TestBodyGuard<Ret> = 0 extends 1 & Ret ? { readonly __bodyError: "Test body must not return `any`" }
  : [Ret] extends [never] ? { readonly __bodyError: "Test body must return an Effect<void, E, R>" }
  : [Extract<Ret, PromiseLike<unknown>>] extends [never]
    ? [Ret] extends [Effect.Effect<unknown, unknown, unknown>] ? CheckEffectSuccess<Effect.Success<Ret>>
    : { readonly __bodyError: "Test body must return an Effect<void, E, R>" }
  : { readonly __bodyError: "Test body must not be async or return a Promise; return Effect.gen" }

/**
 * Options for a leaf test created with {@link test}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface TestOptions {
  readonly timeout?: Duration.Input | undefined
  readonly teardownTimeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retrySchedule?: Schedule.Schedule<unknown, Reporter.TestFailure, unknown> | undefined
  readonly tags?: ReadonlyArray<string> | undefined
  readonly artifacts?: PlayHarness.ArtifactPolicy | undefined
  readonly allowZeroAssertions?: boolean | undefined
  readonly allowZeroAssertionsReason?: string | undefined
  readonly detectLeakedFibers?: boolean | undefined
  readonly skip?: string | undefined
  readonly only?: boolean | undefined
}

/**
 * Options for a suite created with {@link suite} or {@link given}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SuiteOptions {
  readonly timeout?: Duration.Input | undefined
  readonly teardownTimeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retrySchedule?: Schedule.Schedule<unknown, Reporter.TestFailure, unknown> | undefined
  readonly tags?: ReadonlyArray<string> | undefined
  readonly concurrency?: number | "sequential" | "inherit" | undefined
  readonly artifacts?: PlayHarness.ArtifactPolicy | undefined
  readonly allowZeroAssertions?: boolean | undefined
  readonly allowZeroAssertionsReason?: string | undefined
  readonly detectLeakedFibers?: boolean | undefined
  readonly skip?: string | undefined
  readonly only?: boolean | undefined
}

/**
 * Options for a property test created with {@link prop}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PropOptions extends TestOptions {
  readonly runs?: number | undefined
  readonly seed?: string | number | undefined
  readonly maxShrinks?: number | undefined
  readonly maxDiscards?: number | undefined
  readonly size?: number | undefined
  readonly replay?: Arbitrary.Replay | undefined
}

/**
 * Allowed input source for {@link prop}: an Effect v4 `Schema` or `Arbitrary`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type PropInput = Schema.Top | Arbitrary.Arbitrary<unknown>

/**
 * Extracts the generated runtime type from a {@link PropInput}.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type PropValue<I> = I extends Arbitrary.Arbitrary<infer A> ? A
  : I extends Schema.Top ? I["Type"]
  : never

/**
 * Immutable, first-class test specification requiring Effect services `R` and
 * operating in {@link Harness.ClockMode} `C`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Spec<out R = never, out C extends Harness.ClockMode = "any">
  extends Pipeable.Pipeable, Inspectable.Inspectable
{
  readonly [SpecTypeId]: {
    readonly _R: Types.Covariant<R>
    readonly _C: Types.Covariant<C>
  }
  readonly name: string
}

/**
 * Utility types for inspecting {@link Spec} type parameters.
 *
 * @stability experimental
 * @since 0.1.0
 */
export declare namespace Spec {
  /**
   * Any `Spec` regardless of service requirements or clock mode.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Any = Spec<unknown, Harness.ClockMode>

  /**
   * Required Effect services `R` of `S`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Requirements<S> = S extends Spec<infer R, Harness.ClockMode> ? R : never

  /**
   * Static clock mode `C` of `S`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type ClockOf<S> = S extends Spec<unknown, infer C> ? C : "any"
}

/**
 * Returns whether `u` is a {@link Spec}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isSpec = (u: unknown): u is Spec.Any => Predicate.hasProperty(u, SpecTypeId)

type CombineClockUnion<C extends Harness.ClockMode> = "live" extends C ? "virtual" extends C ? never : "live"
  : "virtual" extends C ? "virtual"
  : "any"

type CheckChildrenClock<C extends Harness.ClockMode> = [CombineClockUnion<C>] extends [never] ? {
    readonly __childrenClockError:
      "ClockModeConflict: cannot mix 'live' and 'virtual' TestClock specs in the same group"
  }
  : unknown

type CheckHarnessesClock<C extends Harness.ClockMode> = [CombineClockUnion<C>] extends [never] ? {
    readonly __harnessesClockError:
      "ClockModeConflict: cannot mix 'live' and 'virtual' harnesses in the same Spec.given"
  }
  : unknown

type GateClockCompat<ChildClock extends Harness.ClockMode, HarnessClock extends Harness.ClockMode> =
  [CombineClockUnion<ChildClock>] extends [never] ? unknown
    : [CombineClockUnion<HarnessClock>] extends [never] ? unknown
    : Harness.ClockCompat<CombineClockUnion<ChildClock>, CombineClockUnion<HarnessClock>>

type ProvideTupleR<
  Harnesses extends ReadonlyArray<Harness.Harness.Any>,
  R
> = Harnesses extends readonly [
  infer Head extends Harness.Harness.Any,
  ...infer Tail extends ReadonlyArray<Harness.Harness.Any>
] ? Exclude<ProvideTupleR<Tail, R>, Harness.Harness.Out<Head>> | Harness.Harness.In<Head>
  : R

type GuaranteedHarnessOut<H> = [H] extends [never] ? never
  : [H] extends [Harness.Harness<infer O, unknown, unknown, Harness.Tier, Harness.ClockMode>] ? O
  : never

type HarnessPairTierError<
  Up extends Harness.Harness.Any,
  Down extends Harness.Harness.Any,
  Shadowed
> = Up extends infer U extends Harness.Harness.Any
  ? Down extends infer D extends Harness.Harness.Any
    ? [Extract<Exclude<Harness.Harness.In<D>, Shadowed>, Harness.Harness.Out<U>>] extends [never] ? never
    : Harness.TierOrder<Harness.Harness.TierOf<U>, Harness.Harness.TierOf<D>> extends {
      readonly __tierError: infer Msg extends string
    } ? Msg
    : never
  : never
  : never

type HeadAgainstTailTierError<
  Head extends Harness.Harness.Any,
  Tail extends ReadonlyArray<Harness.Harness.Any>,
  Shadowed = never
> = Tail extends readonly [
  infer Next extends Harness.Harness.Any,
  ...infer Rest extends ReadonlyArray<Harness.Harness.Any>
] ?
    | HarnessPairTierError<Head, Next, Shadowed>
    | HeadAgainstTailTierError<Head, Rest, Shadowed | GuaranteedHarnessOut<Next>>
  : Tail extends readonly [] ? never
  : HarnessPairTierError<Head, Tail[number], Shadowed>

type HarnessesTierErrors<
  Harnesses extends ReadonlyArray<Harness.Harness.Any>
> = Harnesses extends readonly [
  infer Head extends Harness.Harness.Any,
  ...infer Tail extends ReadonlyArray<Harness.Harness.Any>
] ? HeadAgainstTailTierError<Head, Tail> | HarnessesTierErrors<Tail>
  : never

type CheckHarnessesTierOrder<
  Harnesses extends ReadonlyArray<Harness.Harness.Any>
> = [HarnessesTierErrors<Harnesses>] extends [never] ? unknown
  : { readonly __harnessesTierError: HarnessesTierErrors<Harnesses> }

type ExtractFixtureTier<R> = R extends FixtureTier<infer T> ? T : never

type CheckAcquireFixtureTiers<R, TDown extends Harness.Tier> = [ExtractFixtureTier<R>] extends [never] ? unknown
  : Harness.TierOrder<ExtractFixtureTier<R>, TDown>

type FixtureTierOf<Config> = "tier" extends keyof Config
  ? Config extends { readonly tier?: infer T } ? undefined extends T ? Exclude<T, undefined> | "attempt"
    : [T] extends [Harness.Tier] ? T
    : "attempt"
  : "attempt"
  : "attempt"

type FixtureClockOf<Config> = "clock" extends keyof Config
  ? Config extends { readonly clock?: infer C } ? undefined extends C ? Exclude<C, undefined> | "any"
    : [C] extends [Harness.ClockMode] ? C
    : "any"
  : "any"
  : "any"

/**
 * Allowed entry value for {@link matrix}: either a {@link Harness.Harness}
 * provided to that branch or a {@link Harness.HarnessOverride} swapping an
 * existing harness inside the spec.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type MatrixEntry = Harness.Harness.Any | Harness.HarnessOverride.Any

/**
 * Configuration options for {@link matrix}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface MatrixOptions {
  /** Prefix for branch tags (`${tagPrefix}:${key}`). Defaults to `"matrix"`. */
  readonly tagPrefix?: string | undefined
  /**
   * Whether matrix branches run one after another (`"sequential"`, tearing down
   * each branch's run-level resources before starting the next) or concurrently
   * (`"parallel"`). Defaults to `"sequential"` when any entry targets `"run"`
   * tier, and `"parallel"` otherwise.
   */
  readonly concurrency?: "sequential" | "parallel" | undefined
}

type MatrixEntryIn<E> = E extends Harness.Harness<never, unknown, infer In, Harness.Tier, Harness.ClockMode> ? In
  : E extends Harness.HarnessOverride<never, unknown, infer In, Harness.Tier, Harness.ClockMode> ? In
  : never

type MatrixEntryClock<E> = E extends Harness.Harness<never, unknown, unknown, Harness.Tier, infer C> ? C
  : E extends Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, infer C> ? C
  : "any"

type ExcludeMatrixEntryOut<R, E> = [E] extends [never] ? R
  : E extends Harness.Harness<infer O, unknown, unknown, Harness.Tier, Harness.ClockMode> ? Exclude<R, O>
  : R

type MatrixRemaining<R, Entries extends Readonly<Record<string, MatrixEntry>>> = [keyof Entries] extends [never] ? R
  : { readonly [K in keyof Entries]: ExcludeMatrixEntryOut<R, Entries[K]> }[keyof Entries]

type NonEmptyEntries<Entries extends Readonly<Record<string, MatrixEntry>>> = [keyof Entries] extends [never]
  ? { readonly __matrixError: "Spec.matrix requires at least one entry" }
  : unknown

/**
 * Defines a leaf Effect test. The callback must return `Effect<void, E, R>`
 * (`Scope.Scope` is supplied per attempt automatically).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const test = <Ret>(
  name: string,
  body: (() => Ret) & TestBodyGuard<Types.NoInfer<Ret>>,
  options?: TestOptions | undefined
): Spec<
  Exclude<Ret extends Effect.Effect<unknown, unknown, infer R> ? R : never, Scope.Scope>,
  "any"
> => {
  const site = Runtime.formatCallSite(Runtime.callSite(test))
  return Ast.makeSpecObject(name, {
    _tag: "Test",
    name,
    site,
    run: body as unknown as () => Effect.Effect<unknown, unknown, unknown>,
    ...(options !== undefined ? { options } : {})
  })
}

/**
 * Defines a `Schema` / `Arbitrary` property-based test powered natively by
 * Effect v4's `Arbitrary.checkEffect`, with deterministic shrinking and replay
 * seeds.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const prop = <
  const Inputs extends readonly [PropInput, ...ReadonlyArray<PropInput>],
  Ret extends Effect.Effect<void, unknown, unknown>
>(
  name: string,
  inputs: Inputs,
  body: (...values: { readonly [K in keyof Inputs]: PropValue<Inputs[K]> }) => Ret,
  ...rest: 0 extends 1 & Ret ? [error: { readonly __bodyError: "Test body must not return `any`" }]
    : [Ret] extends [never] ? [error: { readonly __bodyError: "Test body must return an Effect<void, E, R>" }]
    : [unknown] extends [CheckEffectSuccess<Effect.Success<Ret>>] ? [options?: PropOptions | undefined]
    : [error: CheckEffectSuccess<Effect.Success<Ret>>]
): Spec<
  Exclude<Effect.Services<Ret>, Scope.Scope>,
  "any"
> => {
  const options = rest[0] as PropOptions | undefined
  const site = Runtime.formatCallSite(Runtime.callSite(prop))
  return Ast.makeSpecObject(name, {
    _tag: "Prop",
    name,
    site,
    inputs,
    run: (values) =>
      (body as unknown as (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, unknown>)(...values),
    ...(options !== undefined ? { options } : {})
  })
}

/**
 * Groups child specs under a named suite, unioning their required services `R`.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const suite = <const Children extends ReadonlyArray<Spec.Any>>(
  name: string,
  children: Children & CheckChildrenClock<Spec.ClockOf<Children[number]>>,
  options?: SuiteOptions | undefined
): Spec<
  Spec.Requirements<Children[number]>,
  CombineClockUnion<Spec.ClockOf<Children[number]>>
> =>
  Ast.makeSpecObject(name, {
    _tag: "Suite",
    name,
    children: children.map((child) => Ast.getSpecNode(child)),
    ...(options !== undefined ? { options } : {})
  })

/**
 * Merges multiple specs without adding an extra suite name level.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const merge = <const Children extends ReadonlyArray<Spec.Any>>(
  children: Children & CheckChildrenClock<Spec.ClockOf<Children[number]>>
): Spec<
  Spec.Requirements<Children[number]>,
  CombineClockUnion<Spec.ClockOf<Children[number]>>
> =>
  Ast.makeSpecObject("", {
    _tag: "Suite",
    name: "",
    children: children.map((child) => Ast.getSpecNode(child))
  })

let nextFixtureId = 0

/**
 * Unified top-down tree scoping and branching combinator.
 *
 * Accepts:
 * - A {@link Harness.Harness} or {@link PlayHarness.PlayPreset} (or a non-empty
 *   tuple of harnesses applied outer-to-inner under one suite label) with a
 *   children array.
 * - An inline `Effect` (default `"attempt"` tier) or {@link FixtureOptions}
 *   object (`{ tier?, acquire, clock?, capacity?, buildTimeout?, teardownTimeout? }`)
 *   with either a callback `(fixture) => children` yielding a lexically scoped
 *   {@link Fixture} handle, or a plain children array for side-effecting setup.
 *
 * **Example** (Nested `Spec.given` fixtures across lifetimes)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Assert, Spec } from "kurogo/testing"
 *
 * export const authSpec = Spec.given(
 *   "with seeded account",
 *   { tier: "suite", acquire: Effect.succeed({ id: "acc_1", role: "admin" as const }) },
 *   (Account) => [
 *     Spec.given(
 *       "with active session",
 *       Effect.gen(function*() {
 *         const account = yield* Account
 *         return { token: `tok_${account.id}` }
 *       }),
 *       (Session) => [
 *         Spec.test("derives token from account", () =>
 *           Effect.gen(function*() {
 *             const account = yield* Account
 *             const session = yield* Session
 *             yield* Assert.strictEqual(session.token, `tok_${account.id}`)
 *           }))
 *       ]
 *     )
 *   ]
 * )
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const given: {
  <
    Out,
    E,
    In,
    T extends Harness.Tier,
    CH extends Harness.ClockMode,
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    harness: Harness.Harness<Out, E, In, T, CH>,
    children:
      & Children
      & CheckChildrenClock<Spec.ClockOf<Children[number]>>
      & GateClockCompat<Spec.ClockOf<Children[number]>, CH>,
    options?: SuiteOptions | undefined
  ): Spec<
    Exclude<Spec.Requirements<Children[number]>, Out> | In,
    Harness.MergeClock<CombineClockUnion<Spec.ClockOf<Children[number]>>, CH>
  >

  <
    const Harnesses extends readonly [Harness.Harness.Any, ...ReadonlyArray<Harness.Harness.Any>],
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    harnesses:
      & Harnesses
      & CheckHarnessesClock<Harness.Harness.ClockOf<Harnesses[number]>>
      & CheckHarnessesTierOrder<Harnesses>,
    children:
      & Children
      & CheckChildrenClock<Spec.ClockOf<Children[number]>>
      & GateClockCompat<
        Spec.ClockOf<Children[number]>,
        CombineClockUnion<Harness.Harness.ClockOf<Harnesses[number]>>
      >,
    options?: SuiteOptions | undefined
  ): Spec<
    ProvideTupleR<Harnesses, Spec.Requirements<Children[number]>>,
    Harness.MergeClock<
      CombineClockUnion<Spec.ClockOf<Children[number]>>,
      CombineClockUnion<Harness.Harness.ClockOf<Harnesses[number]>>
    >
  >

  <A, E, R, const Children extends ReadonlyArray<Spec.Any>>(
    label: string,
    acquire: Effect.Effect<A, E, R>,
    build: (
      fixture: Fixture<A, "attempt">
    ) => Children & CheckChildrenClock<Types.NoInfer<Spec.ClockOf<Children[number]>>>,
    options?: SuiteOptions | undefined
  ): Spec<
    Exclude<Spec.Requirements<Children[number]>, FixtureTier<"attempt">> | Exclude<R, Scope.Scope>,
    CombineClockUnion<Spec.ClockOf<Children[number]>>
  >

  <A, E, R, const Children extends ReadonlyArray<Spec.Any>>(
    label: string,
    setup: Effect.Effect<A, E, R>,
    children: Children & CheckChildrenClock<Spec.ClockOf<Children[number]>>,
    options?: SuiteOptions | undefined
  ): Spec<
    Spec.Requirements<Children[number]> | Exclude<R, Scope.Scope>,
    CombineClockUnion<Spec.ClockOf<Children[number]>>
  >

  <
    const Config extends FixtureOptions,
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    fixture: Config & CheckAcquireFixtureTiers<Effect.Services<Config["acquire"]>, FixtureTierOf<Config>>,
    build: (
      fixture: Fixture<Effect.Success<Config["acquire"]>, FixtureTierOf<Config>>
    ) =>
      & Children
      & CheckChildrenClock<Types.NoInfer<Spec.ClockOf<Children[number]>>>
      & GateClockCompat<Types.NoInfer<Spec.ClockOf<Children[number]>>, FixtureClockOf<Config>>,
    options?: SuiteOptions | undefined
  ): Spec<
    | Exclude<Spec.Requirements<Children[number]>, FixtureTier<FixtureTierOf<Config>>>
    | Exclude<Effect.Services<Config["acquire"]>, Scope.Scope>,
    Harness.MergeClock<CombineClockUnion<Spec.ClockOf<Children[number]>>, FixtureClockOf<Config>>
  >

  <
    const Config extends FixtureOptions,
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    fixture: Config & CheckAcquireFixtureTiers<Effect.Services<Config["acquire"]>, FixtureTierOf<Config>>,
    children:
      & Children
      & CheckChildrenClock<Spec.ClockOf<Children[number]>>
      & GateClockCompat<Spec.ClockOf<Children[number]>, FixtureClockOf<Config>>,
    options?: SuiteOptions | undefined
  ): Spec<
    Spec.Requirements<Children[number]> | Exclude<Effect.Services<Config["acquire"]>, Scope.Scope>,
    Harness.MergeClock<CombineClockUnion<Spec.ClockOf<Children[number]>>, FixtureClockOf<Config>>
  >
} = ((
  label: string,
  source:
    | Harness.Harness.Any
    | ReadonlyArray<Harness.Harness.Any>
    | Effect.Effect<unknown, unknown, unknown>
    | FixtureOptions,
  childrenOrBuild:
    | ReadonlyArray<Spec.Any>
    | ((fixture: Fixture<unknown, Harness.Tier>) => ReadonlyArray<Spec.Any>),
  options?: SuiteOptions | undefined
): Spec.Any => {
  if (Harness.isHarness(source)) {
    const suiteNode: Ast.SpecNode = {
      _tag: "Suite",
      name: label,
      children: (childrenOrBuild as ReadonlyArray<Spec.Any>).map((child) => Ast.getSpecNode(child)),
      ...(options !== undefined ? { options } : {})
    }
    return Ast.makeSpecObject(label, {
      _tag: "Provide",
      harness: Ast.getHarnessInternal(source),
      child: suiteNode
    })
  }

  if (Array.isArray(source)) {
    let node: Ast.SpecNode = {
      _tag: "Suite",
      name: label,
      children: (childrenOrBuild as ReadonlyArray<Spec.Any>).map((child) => Ast.getSpecNode(child)),
      ...(options !== undefined ? { options } : {})
    }
    for (let i = source.length - 1; i >= 0; i--) {
      node = {
        _tag: "Provide",
        harness: Ast.getHarnessInternal(source[i]),
        child: node
      }
    }
    return Ast.makeSpecObject(label, node)
  }

  const fixtureSource = source as Effect.Effect<unknown, unknown, unknown> | FixtureOptions
  const isDirectEffect = Effect.isEffect(fixtureSource)
  const tier: Harness.Tier = isDirectEffect ? "attempt" : (fixtureSource.tier ?? "attempt")
  const acquire = isDirectEffect ? fixtureSource : fixtureSource.acquire
  const harnessOptions: Harness.HarnessOptions<Harness.ClockMode> | undefined = isDirectEffect
    ? undefined
    : {
      ...(fixtureSource.clock !== undefined ? { clock: fixtureSource.clock } : {}),
      ...(fixtureSource.capacity !== undefined ? { capacity: fixtureSource.capacity } : {}),
      ...(fixtureSource.buildTimeout !== undefined ? { buildTimeout: fixtureSource.buildTimeout } : {}),
      ...(fixtureSource.teardownTimeout !== undefined ? { teardownTimeout: fixtureSource.teardownTimeout } : {})
    }

  const id = `kurogo/testing/Spec/fixture/${tier}/${label}#${++nextFixtureId}`
  let harness: Ast.HarnessInternal
  let children: ReadonlyArray<Spec.Any>

  if (typeof childrenOrBuild === "function") {
    const tag = Context.Service<FixtureTier<Harness.Tier>, unknown>(id)
    const layer = Layer.effect(tag, acquire)
    harness = Ast.makeTierHarnessInternal(tier, id, layer, harnessOptions)
    children = childrenOrBuild(tag as unknown as Fixture<unknown, Harness.Tier>)
  } else {
    const layer = Layer.effectDiscard(acquire)
    harness = Ast.makeTierHarnessInternal(tier, id, layer, harnessOptions)
    children = childrenOrBuild
  }

  const suiteNode: Ast.SpecNode = {
    _tag: "Suite",
    name: label,
    children: children.map((child) => Ast.getSpecNode(child)),
    ...(options !== undefined ? { options } : {})
  }
  return Ast.makeSpecObject(label, {
    _tag: "Provide",
    harness,
    child: suiteNode
  })
}) as typeof given

/**
 * Expands a named table of rows into child specs under `name`, preserving full
 * `R` and normalized {@link Harness.ClockMode} inference.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const each: {
  <const Row, R>(
    name: string,
    rows: Readonly<Record<string, Row>>,
    build: (row: Row, key: string) => Spec<R, "any">,
    options?: SuiteOptions | undefined
  ): Spec<R, "any">
  <const Row, R>(
    name: string,
    rows: Readonly<Record<string, Row>>,
    build: (row: Row, key: string) => Spec<R, "any" | "live">,
    options?: SuiteOptions | undefined
  ): Spec<R, "live">
  <const Row, R>(
    name: string,
    rows: Readonly<Record<string, Row>>,
    build: (row: Row, key: string) => Spec<R, "any" | "virtual">,
    options?: SuiteOptions | undefined
  ): Spec<R, "virtual">
} = (<const Row, R, C extends Harness.ClockMode>(
  name: string,
  rows: Readonly<Record<string, Row>>,
  build: (row: Row, key: string) => Spec<R, C>,
  options?: SuiteOptions | undefined
): Spec<R, Harness.ClockMode> => {
  const children = Object.entries(rows).map(([key, row]) => {
    const built = build(row, key)
    const node = Ast.getSpecNode(built)
    return node._tag === "Suite" && node.name === ""
      ? { ...node, name: key }
      : node
  })
  return Ast.makeSpecObject(name, {
    _tag: "Suite",
    name,
    children,
    ...(options !== undefined ? { options } : {})
  })
}) as typeof each

/**
 * Satisfies services `Out` in a `Spec` using a tiered {@link Harness.Harness}.
 *
 * The harness builds and tears down at its own declared tier (`run`, `suite`,
 * `test`, or `attempt`), and clock compatibility is checked statically.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provide: {
  <Out, E, In, T extends Harness.Tier, CH extends Harness.ClockMode>(
    harness: Harness.Harness<Out, E, In, T, CH>
  ): <R, CS extends Harness.ClockMode>(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
  <R, CS extends Harness.ClockMode, Out, E, In, T extends Harness.Tier, CH extends Harness.ClockMode>(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>,
    harness: Harness.Harness<Out, E, In, T, CH>
  ): Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
} = Function.dual(
  2,
  (self: Spec.Any, harness: Harness.Harness.Any): Spec.Any =>
    Ast.makeSpecObject(self.name, {
      _tag: "Provide",
      harness: Ast.getHarnessInternal(harness),
      child: Ast.getSpecNode(self)
    })
)

const wrapInlineLayer = (
  self: Spec.Any,
  tier: Harness.Tier,
  layer: Layer.Layer<never, unknown, unknown>,
  options?: {
    readonly id?: string | undefined
    readonly label?: string | undefined
    readonly clock?: Harness.ClockMode | undefined
    readonly buildTimeout?: Duration.Input | undefined
    readonly teardownTimeout?: Duration.Input | undefined
  } | undefined
): Spec.Any => {
  const explicitId = options?.id !== undefined
  const harness = Ast.makeTierHarnessInternal(
    tier,
    options?.id ?? options?.label ?? `inline/${tier}`,
    layer,
    {
      clock: options?.clock ?? "any",
      ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
      ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {})
    },
    { explicitId }
  )
  return Ast.makeSpecObject(self.name, {
    _tag: "Provide",
    harness,
    child: Ast.getSpecNode(self)
  })
}

/**
 * Shorthand providing a plain `Layer` at `"attempt"` tier (rebuilt on every
 * test execution and retry), checking {@link Harness.ClockMode} compatibility.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provideAttempt: {
  <Out, E, In, CH extends Harness.ClockMode = "any">(
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): <R, CS extends Harness.ClockMode>(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
  <R, CS extends Harness.ClockMode, Out, E, In, CH extends Harness.ClockMode = "any">(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>,
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    layer: Layer.Layer<never, unknown, unknown>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: Harness.ClockMode | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec.Any => wrapInlineLayer(self, "attempt", layer, options)
)

/**
 * Shorthand providing a plain `Layer` at `"test"` tier (rebuilt once per logical
 * test), checking {@link Harness.ClockMode} compatibility.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provideTest: {
  <Out, E, In, CH extends Harness.ClockMode = "any">(
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): <R, CS extends Harness.ClockMode>(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
  <R, CS extends Harness.ClockMode, Out, E, In, CH extends Harness.ClockMode = "any">(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>,
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    layer: Layer.Layer<never, unknown, unknown>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: Harness.ClockMode | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec.Any => wrapInlineLayer(self, "test", layer, options)
)

/**
 * Shorthand providing a plain `Layer` at `"suite"` tier (shared across tests in
 * this subtree), checking {@link Harness.ClockMode} compatibility.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provideSuite: {
  <Out, E, In, CH extends Harness.ClockMode = "any">(
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): <R, CS extends Harness.ClockMode>(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
  <R, CS extends Harness.ClockMode, Out, E, In, CH extends Harness.ClockMode = "any">(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>,
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    layer: Layer.Layer<never, unknown, unknown>,
    options?: {
      readonly label?: string | undefined
      readonly clock?: Harness.ClockMode | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec.Any => wrapInlineLayer(self, "suite", layer, options)
)

/**
 * Shorthand providing a plain `Layer` at `"run"` tier keyed by explicit `id`
 * (shared across all specs in the run), checking {@link Harness.ClockMode}
 * compatibility.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provideRun: {
  <Out, E, In, CH extends Harness.ClockMode = "any">(
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): <R, CS extends Harness.ClockMode>(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
  <R, CS extends Harness.ClockMode, Out, E, In, CH extends Harness.ClockMode = "any">(
    self: Spec<R, CS> & Harness.ClockCompat<CS, CH>,
    id: string,
    layer: Layer.Layer<Out, E, In>,
    options?: {
      readonly clock?: CH | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec<Exclude<R, Out> | In, Harness.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    id: string,
    layer: Layer.Layer<never, unknown, unknown>,
    options?: {
      readonly clock?: Harness.ClockMode | undefined
      readonly buildTimeout?: Duration.Input | undefined
      readonly teardownTimeout?: Duration.Input | undefined
    } | undefined
  ): Spec.Any =>
    wrapInlineLayer(self, "run", layer, {
      id,
      clock: options?.clock,
      buildTimeout: options?.buildTimeout,
      teardownTimeout: options?.teardownTimeout
    })
)

/**
 * Replaces one or more {@link Harness.Harness} nodes inside a `Spec` with typed
 * {@link Harness.HarnessOverride} replacements created via
 * {@link Harness.override}.
 *
 * Propagates any additional services required by the replacement layers into
 * `Spec`'s `R` channel and enforces {@link Harness.ClockMode} compatibility.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const override: {
  <
    const Overrides extends readonly [
      Harness.HarnessOverride.Any,
      ...ReadonlyArray<Harness.HarnessOverride.Any>
    ]
  >(
    ...overrides:
      & Overrides
      & CheckChildrenClock<Harness.HarnessOverride.ClockOf<Overrides[number]>>
  ): <R, CS extends Harness.ClockMode>(
    self:
      & Spec<R, CS>
      & GateClockCompat<Harness.HarnessOverride.ClockOf<Overrides[number]>, CS>
  ) => Spec<
    R | Harness.HarnessOverride.In<Overrides[number]>,
    Harness.MergeClock<CS, CombineClockUnion<Harness.HarnessOverride.ClockOf<Overrides[number]>>>
  >
  <
    R,
    CS extends Harness.ClockMode,
    const Overrides extends readonly [
      Harness.HarnessOverride.Any,
      ...ReadonlyArray<Harness.HarnessOverride.Any>
    ]
  >(
    self: Spec<R, CS>,
    ...overrides:
      & Overrides
      & CheckChildrenClock<Harness.HarnessOverride.ClockOf<Overrides[number]>>
      & GateClockCompat<Harness.HarnessOverride.ClockOf<Overrides[number]>, CS>
  ): Spec<
    R | Harness.HarnessOverride.In<Overrides[number]>,
    Harness.MergeClock<CS, CombineClockUnion<Harness.HarnessOverride.ClockOf<Overrides[number]>>>
  >
} = Function.dual(
  (args) => isSpec(args[0]),
  (self: Spec.Any, ...overrides: ReadonlyArray<Harness.HarnessOverride.Any>): Spec.Any =>
    Ast.makeSpecObject(self.name, {
      _tag: "Override",
      overrides: overrides.map((ov) => ({
        targetId: ov.targetId,
        replacement: Ast.getHarnessInternal(ov.replacement)
      })),
      child: Ast.getSpecNode(self)
    })
)

/**
 * Clones a `Spec` across a non-empty named matrix of harnesses or harness
 * overrides (such as Chromium and Firefox pools, viewport presets, or
 * `Harness.override` variants), tagging each branch with `${tagPrefix}:${key}`,
 * eliminating services provided by every entry, and enforcing
 * {@link Harness.ClockMode} compatibility statically.
 *
 * Branches with `"run"`-tier entries execute sequentially by default, closing
 * each branch's run-level resources before starting the next. Branches with
 * only `"suite"`, `"test"`, or `"attempt"` entries run in parallel by default.
 * Override via `{ concurrency: "sequential" | "parallel" }`.
 *
 * **Example** (Running a suite across Chromium and Firefox pools)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Play, PlayHarness, Spec } from "kurogo/testing"
 *
 * const smokeSpec = Spec.given("homepage", PlayHarness.open({ url: "http://127.0.0.1:3000" }), [
 *   Spec.test("loads title", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect.title("Shop")
 *     })).pipe(Spec.skipForTag("browser:firefox", "tracked upstream"))
 * ]).pipe(
 *   Spec.matrix(
 *     {
 *       chromium: PlayHarness.chromium(),
 *       firefox: PlayHarness.firefox()
 *     },
 *     { tagPrefix: "browser" }
 *   )
 * )
 *
 * void smokeSpec
 * ```
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const matrix: {
  <const Entries extends Readonly<Record<string, MatrixEntry>>>(
    entries:
      & Entries
      & NonEmptyEntries<Entries>
      & CheckChildrenClock<MatrixEntryClock<Entries[keyof Entries]>>,
    options?: MatrixOptions | undefined
  ): <R, CS extends Harness.ClockMode>(
    self:
      & Spec<R, CS>
      & GateClockCompat<MatrixEntryClock<Entries[keyof Entries]>, CS>
  ) => Spec<
    MatrixRemaining<R, Entries> | MatrixEntryIn<Entries[keyof Entries]>,
    Harness.MergeClock<CS, CombineClockUnion<MatrixEntryClock<Entries[keyof Entries]>>>
  >
  <R, CS extends Harness.ClockMode, const Entries extends Readonly<Record<string, MatrixEntry>>>(
    self: Spec<R, CS>,
    entries:
      & Entries
      & NonEmptyEntries<Entries>
      & CheckChildrenClock<MatrixEntryClock<Entries[keyof Entries]>>
      & GateClockCompat<MatrixEntryClock<Entries[keyof Entries]>, CS>,
    options?: MatrixOptions | undefined
  ): Spec<
    MatrixRemaining<R, Entries> | MatrixEntryIn<Entries[keyof Entries]>,
    Harness.MergeClock<CS, CombineClockUnion<MatrixEntryClock<Entries[keyof Entries]>>>
  >
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    entries: Readonly<Record<string, MatrixEntry>>,
    options?: MatrixOptions | undefined
  ): Spec.Any =>
    Ast.makeSpecObject(self.name, {
      _tag: "Matrix",
      entries: Object.entries(entries).map(([key, entry]) =>
        Harness.isHarnessOverride(entry)
          ? [
            key,
            {
              _tag: "Override" as const,
              override: {
                targetId: entry.targetId,
                replacement: Ast.getHarnessInternal(entry.replacement)
              }
            }
          ] as const
          : [
            key,
            {
              _tag: "Harness" as const,
              harness: Ast.getHarnessInternal(entry)
            }
          ] as const
      ),
      tagPrefix: options?.tagPrefix ?? "matrix",
      ...(options?.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      child: Ast.getSpecNode(self)
    })
)

const wrapTransform = <R, C extends Harness.ClockMode>(
  self: Spec<R, C>,
  transform: Ast.TransformKind
): Spec<R, C> =>
  Ast.makeSpecObject(self.name, {
    _tag: "Transform",
    transform,
    child: Ast.getSpecNode(self)
  })

/**
 * Sets the execution timeout for the test body only (measured on the runner's
 * live clock). Teardown finalizers run uninterruptibly under
 * {@link teardownTimeout}.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const timeout: {
  (duration: Duration.Input): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C> =>
    wrapTransform(self, { _tag: "Timeout", duration })
)

/**
 * Sets the uninterruptible teardown deadline for `Scope.close` finalizers.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const teardownTimeout: {
  (duration: Duration.Input): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C> =>
    wrapTransform(self, { _tag: "TeardownTimeout", duration })
)

/**
 * Retries failing test attempts cleanly (tearing down and rebuilding all
 * `"attempt"`-tier harnesses such as `Play` and `TestClock` between attempts),
 * supporting either a retry count or an Effect `Schedule` (executed on the
 * live clock).
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const retry: {
  (policy: number | Schedule.Schedule<unknown, Reporter.TestFailure, unknown>): <R, C extends Harness.ClockMode>(
    self: Spec<R, C>
  ) => Spec<R, C>
  <R, C extends Harness.ClockMode>(
    self: Spec<R, C>,
    policy: number | Schedule.Schedule<unknown, Reporter.TestFailure, unknown>
  ): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(
    self: Spec<R, C>,
    policy: number | Schedule.Schedule<unknown, Reporter.TestFailure, unknown>
  ): Spec<R, C> =>
    wrapTransform(
      self,
      Predicate.isNumber(policy) ? { _tag: "Retry", count: policy } : { _tag: "Retry", schedule: policy }
    )
)

/**
 * Attaches tags to all tests in this `Spec` for CLI `--tag` filtering and
 * {@link skipForTag}.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const tag: {
  (...tags: ReadonlyArray<string>): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, ...tags: ReadonlyArray<string>): Spec<R, C>
} = Function.dual(
  (args) => isSpec(args[0]),
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, ...tags: ReadonlyArray<string>): Spec<R, C> =>
    wrapTransform(self, { _tag: "Tag", tags })
)

/**
 * Marks tests in this `Spec` as focused (`--forbid-only` rejects runs
 * containing focused specs before building any harnesses).
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const only = <R, C extends Harness.ClockMode>(self: Spec<R, C>): Spec<R, C> =>
  wrapTransform(self, { _tag: "Only" })

/**
 * Unconditionally skips all tests in this `Spec` with a mandatory `reason`.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const skip: {
  (reason: string): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C> =>
    wrapTransform(self, { _tag: "Skip", reason })
)

/**
 * Skips tests when executed under a spec or matrix branch carrying `tagName`.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const skipForTag: {
  (tagName: string, reason: string): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, tagName: string, reason: string): Spec<R, C>
} = Function.dual(
  3,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, tagName: string, reason: string): Spec<R, C> =>
    wrapTransform(self, { _tag: "SkipForTag", tag: tagName, reason })
)

/**
 * Conditionally skips tests when `predicate()` returns `true`.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const skipIf: {
  (predicate: () => boolean, reason: string): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, predicate: () => boolean, reason: string): Spec<R, C>
} = Function.dual(
  3,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, predicate: () => boolean, reason: string): Spec<R, C> =>
    wrapTransform(self, { _tag: "SkipIf", predicate, reason })
)

/**
 * Forces tests in this `Spec` subtree to execute sequentially.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const sequential = <R, C extends Harness.ClockMode>(self: Spec<R, C>): Spec<R, C> =>
  wrapTransform(self, { _tag: "Concurrency", mode: "sequential" })

/**
 * Bounds concurrent test fibers within this `Spec` subtree via a per-subtree
 * semaphore.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const concurrency: {
  (limit: number): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, limit: number): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, limit: number): Spec<R, C> =>
    wrapTransform(self, { _tag: "Concurrency", mode: limit })
)

/**
 * Overrides the artifact capture policy for tests in this `Spec`.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const artifacts: {
  (policy: PlayHarness.ArtifactPolicy): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, policy: PlayHarness.ArtifactPolicy): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, policy: PlayHarness.ArtifactPolicy): Spec<R, C> =>
    wrapTransform(self, { _tag: "Artifacts", policy })
)

/**
 * Explicitly opts tests in this `Spec` out of the non-vacuity check with an
 * auditable `reason` recorded on `TestResult.zeroAssertionsReason`.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const allowZeroAssertions: {
  (reason: string): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C> =>
    wrapTransform(self, { _tag: "AllowZeroAssertions", reason })
)

/**
 * Configures whether surviving detached child fibers after attempt teardown
 * fail the test with a `LeakedFiber` invariant violation (defaults to `true`).
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const detectLeakedFibers: {
  (enabled: boolean): <R, C extends Harness.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, enabled: boolean): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Harness.ClockMode>(self: Spec<R, C>, enabled: boolean): Spec<R, C> =>
    wrapTransform(self, { _tag: "DetectLeakedFibers", enabled })
)

/**
 * Groups steps inside an `Effect.gen` test body into a hierarchical step node
 * streamed live to reporters without altering TypeScript control flow.
 *
 * Safe under concurrent fibers (`Effect.all`, `Effect.raceFirst`).
 *
 * @stability experimental
 * @category execution
 * @since 0.1.0
 */
export const step: {
  (label: string): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(label: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>
} = function stepImpl<A, E, R>(label: string, effect?: Effect.Effect<A, E, R>) {
  const site = Runtime.formatCallSite(Runtime.callSite(stepImpl))
  const wrap = <X, Y, Z>(eff: Effect.Effect<X, Y, Z>): Effect.Effect<X, Y, Z> =>
    Effect.flatMap(Runtime.RunnerHooksRef, (hooks) =>
      hooks !== undefined
        ? hooks.withStep({ kind: "step", label, callSite: site }, eff)
        : eff)
  return effect !== undefined ? wrap(effect) : wrap
} as {
  (label: string): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(label: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>
}

/**
 * Compile-time boundary helper asserting that a `Spec` has zero remaining
 * unsatisfied service requirements (`R = never`).
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const runnable = <C extends Harness.ClockMode>(spec: Spec<never, C>): Spec<never, C> => spec
