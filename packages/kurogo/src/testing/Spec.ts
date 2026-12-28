/**
 * First-class immutable test specification AST (`Spec<R, C>`) and composable
 * lifecycle, scoping, and branching combinators for `kurogo/testing`.
 *
 * Separates **tree structure and setup lifecycles** (`Spec.suite`,
 * `Spec.merge`, `Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`,
 * `Spec.beforeEach`, `Spec.forEach`, `Spec.given`, `Spec.provide`,
 * `Spec.matrix`, aspects) from **test execution** (standard `Effect.gen` bodies
 * + `Spec.step` grouping). Every `Spec` tracks its required Effect services `R`
 * and {@link Fixture.ClockMode} `C` at compile time.
 *
 * **Example** (Composing suites, plain `Layer` setup, tables, property tests, and aspects)
 *
 * ```ts
 * import { Context, Effect, Layer, Schema } from "effect"
 * import { Assert, Spec } from "kurogo/testing"
 *
 * class Config extends Context.Service<Config, { readonly base: number }>()("example/Config") {}
 *
 * export const mathSpec = Spec.suite("math", [
 *   Spec.test("tracks hierarchical steps", () =>
 *     Effect.gen(function*() {
 *       const { base } = yield* Config
 *       const sum = yield* Spec.step("add", Effect.succeed(base + 2))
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
 *   Spec.provideShared(Layer.succeed(Config, { base: 2 })),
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
import * as Fixture from "./Fixture.ts"
import * as Ast from "./internal/ast.ts"
import * as Runtime from "./internal/runtime.ts"
import type * as PlayFixture from "./PlayFixture.ts"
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
 * Type identifier for a lexically scoped {@link Handle}'s tier marker.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const HandleTierId = "~kurogo/testing/Spec/HandleTier" as const

/**
 * Phantom service marker recording the lifecycle tier `T` of a lexically scoped
 * {@link Handle} created by {@link given}.
 *
 * Never looked up at runtime (each handle reads its own unique internal
 * `Context.Service`); exists solely in the `R` channel so enclosing
 * {@link given} blocks discharge their own tier and longer-lived handles reject
 * shorter-lived outer handles at compile time.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface HandleTier<T extends Fixture.Tier = Fixture.Tier> {
  readonly [HandleTierId]: Types.Invariant<T>
}

/**
 * Yieldable accessor passed to the callback of a lexical {@link given} block.
 *
 * `yield* handle` inside descendant `Effect.gen` tests or nested {@link given}
 * `acquire` effects to read the scoped value `A` built at lifecycle tier `T`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Handle<A, T extends Fixture.Tier = "attempt"> = Effect.Effect<A, never, HandleTier<T>>

/**
 * Tiered setup descriptor accepted by {@link given} when configuring a
 * lifecycle tier (`"run"`, `"suite"`, `"test"`, or `"attempt"`), clock domain,
 * resource capacity, or build/teardown timeouts for inline setup.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface GivenOptions<
  A = unknown,
  E = unknown,
  R = unknown,
  T extends Fixture.Tier = Fixture.Tier,
  C extends Fixture.ClockMode = Fixture.ClockMode
> extends Fixture.FixtureOptions<C> {
  /** Scoped effect producing the handle value (or performing setup). */
  readonly acquire: Effect.Effect<A, E, R>
  /** Lifecycle tier at which `acquire` runs. Defaults to `"attempt"`. */
  readonly tier?: T | undefined
}

/**
 * Options for {@link provideShared} and {@link beforeAll}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ProvideLayerOptions<CH extends Fixture.ClockMode = "any"> {
  /** Display label used in reporter output and failure messages. */
  readonly label?: string | undefined
  /** Clock domain required by this setup. Defaults to `"any"`. */
  readonly clock?: CH | undefined
  /** Scheduler concurrency permits acquired before an attempt's timeout starts. */
  readonly capacity?: Fixture.ResourceCapacity | undefined
  /** Maximum live-clock duration allowed to run setup. */
  readonly buildTimeout?: Duration.Input | undefined
  /** Maximum live-clock grace period allowed for Scope teardown finalizers. */
  readonly teardownTimeout?: Duration.Input | undefined
}

/**
 * Options for {@link provideEach} and {@link beforeEach}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ProvideEachOptions<CH extends Fixture.ClockMode = "any"> extends ProvideLayerOptions<CH> {
  /**
   * When `false`, setup runs once per logical test and stays alive across
   * retries instead of rebuilding on each attempt. Defaults to `true`.
   */
  readonly freshOnRetry?: boolean | undefined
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
  readonly artifacts?: PlayFixture.ArtifactPolicy | undefined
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
  readonly artifacts?: PlayFixture.ArtifactPolicy | undefined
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
 * operating in {@link Fixture.ClockMode} `C`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Spec<out R = never, out C extends Fixture.ClockMode = "any">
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
  export type Any = Spec<unknown, Fixture.ClockMode>

  /**
   * Required Effect services `R` of `S`.
   *
   * @category utility types
   * @since 0.1.0
   */
  export type Requirements<S> = S extends Spec<infer R, Fixture.ClockMode> ? R : never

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

type CombineClockUnion<C extends Fixture.ClockMode> = "live" extends C ? "virtual" extends C ? never : "live"
  : "virtual" extends C ? "virtual"
  : "any"

type CheckChildrenClock<C extends Fixture.ClockMode> = [CombineClockUnion<C>] extends [never] ? {
    readonly __childrenClockError:
      "ClockModeConflict: cannot mix 'live' and 'virtual' TestClock specs in the same group"
  }
  : unknown

type CheckFixturesClock<C extends Fixture.ClockMode> = [CombineClockUnion<C>] extends [never] ? {
    readonly __fixturesClockError: "ClockModeConflict: cannot mix 'live' and 'virtual' fixtures in the same Spec.given"
  }
  : unknown

type GateClockCompat<ChildClock extends Fixture.ClockMode, FixtureClock extends Fixture.ClockMode> =
  [CombineClockUnion<ChildClock>] extends [never] ? unknown
    : [CombineClockUnion<FixtureClock>] extends [never] ? unknown
    : Fixture.ClockCompat<CombineClockUnion<ChildClock>, CombineClockUnion<FixtureClock>>

type ProvideTupleR<
  Fixtures extends ReadonlyArray<Fixture.Fixture.Any>,
  R
> = Fixtures extends readonly [
  infer Head extends Fixture.Fixture.Any,
  ...infer Tail extends ReadonlyArray<Fixture.Fixture.Any>
] ? Exclude<ProvideTupleR<Tail, R>, Fixture.Fixture.Out<Head>> | Fixture.Fixture.In<Head>
  : R

type GuaranteedFixtureOut<F> = [F] extends [never] ? never
  : [F] extends [Fixture.Fixture<infer O, unknown, unknown, Fixture.Tier, Fixture.ClockMode>] ? O
  : never

type FixturePairTierError<
  Up extends Fixture.Fixture.Any,
  Down extends Fixture.Fixture.Any,
  Shadowed
> = Up extends infer U extends Fixture.Fixture.Any
  ? Down extends infer D extends Fixture.Fixture.Any
    ? [Extract<Exclude<Fixture.Fixture.In<D>, Shadowed>, Fixture.Fixture.Out<U>>] extends [never] ? never
    : Fixture.TierOrder<Fixture.Fixture.TierOf<U>, Fixture.Fixture.TierOf<D>> extends {
      readonly __tierError: infer Msg extends string
    } ? Msg
    : never
  : never
  : never

type HeadAgainstTailTierError<
  Head extends Fixture.Fixture.Any,
  Tail extends ReadonlyArray<Fixture.Fixture.Any>,
  Shadowed = never
> = Tail extends readonly [
  infer Next extends Fixture.Fixture.Any,
  ...infer Rest extends ReadonlyArray<Fixture.Fixture.Any>
] ?
    | FixturePairTierError<Head, Next, Shadowed>
    | HeadAgainstTailTierError<Head, Rest, Shadowed | GuaranteedFixtureOut<Next>>
  : Tail extends readonly [] ? never
  : FixturePairTierError<Head, Tail[number], Shadowed>

type FixturesTierErrors<
  Fixtures extends ReadonlyArray<Fixture.Fixture.Any>
> = Fixtures extends readonly [
  infer Head extends Fixture.Fixture.Any,
  ...infer Tail extends ReadonlyArray<Fixture.Fixture.Any>
] ? HeadAgainstTailTierError<Head, Tail> | FixturesTierErrors<Tail>
  : never

type CheckFixturesTierOrder<
  Fixtures extends ReadonlyArray<Fixture.Fixture.Any>
> = [FixturesTierErrors<Fixtures>] extends [never] ? unknown
  : { readonly __fixturesTierError: FixturesTierErrors<Fixtures> }

type ExtractHandleTier<R> = R extends HandleTier<infer T> ? T : never

type CheckAcquireHandleTiers<R, TDown extends Fixture.Tier> = [ExtractHandleTier<R>] extends [never] ? unknown
  : Fixture.TierOrder<ExtractHandleTier<R>, TDown>

type GivenTierOf<Config> = "tier" extends keyof Config
  ? Config extends { readonly tier?: infer T } ? undefined extends T ? Exclude<T, undefined> | "attempt"
    : [T] extends [Fixture.Tier] ? T
    : "attempt"
  : "attempt"
  : "attempt"

type GivenClockOf<Config> = "clock" extends keyof Config
  ? Config extends { readonly clock?: infer C } ? undefined extends C ? Exclude<C, undefined> | "any"
    : [C] extends [Fixture.ClockMode] ? C
    : "any"
  : "any"
  : "any"

/**
 * Allowed entry value for {@link matrix}: either a {@link Fixture.Fixture}
 * provided to that branch or a {@link Fixture.FixtureOverride} swapping an
 * existing fixture inside the spec.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type MatrixEntry = Fixture.Fixture.Any | Fixture.FixtureOverride.Any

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

type MatrixEntryIn<E> = E extends Fixture.Fixture<never, unknown, infer In, Fixture.Tier, Fixture.ClockMode> ? In
  : E extends Fixture.FixtureOverride<never, unknown, infer In, Fixture.Tier, Fixture.ClockMode> ? In
  : never

type MatrixEntryClock<E> = E extends Fixture.Fixture<never, unknown, unknown, Fixture.Tier, infer C> ? C
  : E extends Fixture.FixtureOverride<never, unknown, unknown, Fixture.Tier, infer C> ? C
  : "any"

type ExcludeMatrixEntryOut<R, E> = [E] extends [never] ? R
  : E extends Fixture.Fixture<infer O, unknown, unknown, Fixture.Tier, Fixture.ClockMode> ? Exclude<R, O>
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

let nextHandleId = 0

/**
 * Unified top-down tree scoping and branching combinator.
 *
 * Accepts:
 * - A {@link Fixture.Fixture} or {@link PlayFixture.PlayPreset} (or a non-empty
 *   tuple of fixtures applied outer-to-inner under one suite label) with a
 *   children array.
 * - An inline `Effect` (default `"attempt"` tier) or {@link GivenOptions}
 *   object (`{ tier?, acquire, clock?, capacity?, buildTimeout?, teardownTimeout? }`)
 *   with either a callback `(handle) => children` yielding a lexically scoped
 *   {@link Handle} value, or a plain children array for side-effecting setup.
 *
 * **Example** (Nested `Spec.given` handles across lifetimes)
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
    T extends Fixture.Tier,
    CH extends Fixture.ClockMode,
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    fixture: Fixture.Fixture<Out, E, In, T, CH>,
    children:
      & Children
      & CheckChildrenClock<Spec.ClockOf<Children[number]>>
      & GateClockCompat<Spec.ClockOf<Children[number]>, CH>,
    options?: SuiteOptions | undefined
  ): Spec<
    Exclude<Spec.Requirements<Children[number]>, Out> | In,
    Fixture.MergeClock<CombineClockUnion<Spec.ClockOf<Children[number]>>, CH>
  >

  <
    const Fixtures extends readonly [Fixture.Fixture.Any, ...ReadonlyArray<Fixture.Fixture.Any>],
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    fixtures:
      & Fixtures
      & CheckFixturesClock<Fixture.Fixture.ClockOf<Fixtures[number]>>
      & CheckFixturesTierOrder<Fixtures>,
    children:
      & Children
      & CheckChildrenClock<Spec.ClockOf<Children[number]>>
      & GateClockCompat<
        Spec.ClockOf<Children[number]>,
        CombineClockUnion<Fixture.Fixture.ClockOf<Fixtures[number]>>
      >,
    options?: SuiteOptions | undefined
  ): Spec<
    ProvideTupleR<Fixtures, Spec.Requirements<Children[number]>>,
    Fixture.MergeClock<
      CombineClockUnion<Spec.ClockOf<Children[number]>>,
      CombineClockUnion<Fixture.Fixture.ClockOf<Fixtures[number]>>
    >
  >

  <A, E, R, const Children extends ReadonlyArray<Spec.Any>>(
    label: string,
    acquire: Effect.Effect<A, E, R>,
    build: (
      handle: Handle<A, "attempt">
    ) => Children & CheckChildrenClock<Types.NoInfer<Spec.ClockOf<Children[number]>>>,
    options?: SuiteOptions | undefined
  ): Spec<
    Exclude<Spec.Requirements<Children[number]>, HandleTier<"attempt">> | Exclude<R, Scope.Scope>,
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
    const Config extends GivenOptions,
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    setup: Config & CheckAcquireHandleTiers<Effect.Services<Config["acquire"]>, GivenTierOf<Config>>,
    build: (
      handle: Handle<Effect.Success<Config["acquire"]>, GivenTierOf<Config>>
    ) =>
      & Children
      & CheckChildrenClock<Types.NoInfer<Spec.ClockOf<Children[number]>>>
      & GateClockCompat<Types.NoInfer<Spec.ClockOf<Children[number]>>, GivenClockOf<Config>>,
    options?: SuiteOptions | undefined
  ): Spec<
    | Exclude<Spec.Requirements<Children[number]>, HandleTier<GivenTierOf<Config>>>
    | Exclude<Effect.Services<Config["acquire"]>, Scope.Scope>,
    Fixture.MergeClock<CombineClockUnion<Spec.ClockOf<Children[number]>>, GivenClockOf<Config>>
  >

  <
    const Config extends GivenOptions,
    const Children extends ReadonlyArray<Spec.Any>
  >(
    label: string,
    setup: Config & CheckAcquireHandleTiers<Effect.Services<Config["acquire"]>, GivenTierOf<Config>>,
    children:
      & Children
      & CheckChildrenClock<Spec.ClockOf<Children[number]>>
      & GateClockCompat<Spec.ClockOf<Children[number]>, GivenClockOf<Config>>,
    options?: SuiteOptions | undefined
  ): Spec<
    Spec.Requirements<Children[number]> | Exclude<Effect.Services<Config["acquire"]>, Scope.Scope>,
    Fixture.MergeClock<CombineClockUnion<Spec.ClockOf<Children[number]>>, GivenClockOf<Config>>
  >
} = ((
  label: string,
  source:
    | Fixture.Fixture.Any
    | ReadonlyArray<Fixture.Fixture.Any>
    | Effect.Effect<unknown, unknown, unknown>
    | GivenOptions,
  childrenOrBuild:
    | ReadonlyArray<Spec.Any>
    | ((handle: Handle<unknown, Fixture.Tier>) => ReadonlyArray<Spec.Any>),
  options?: SuiteOptions | undefined
): Spec.Any => {
  if (Fixture.isFixture(source)) {
    const suiteNode: Ast.SpecNode = {
      _tag: "Suite",
      name: label,
      children: (childrenOrBuild as ReadonlyArray<Spec.Any>).map((child) => Ast.getSpecNode(child)),
      ...(options !== undefined ? { options } : {})
    }
    return Ast.makeSpecObject(label, {
      _tag: "Provide",
      fixture: Ast.getFixtureInternal(source),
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
        fixture: Ast.getFixtureInternal(source[i]),
        child: node
      }
    }
    return Ast.makeSpecObject(label, node)
  }

  const setupSource = source as Effect.Effect<unknown, unknown, unknown> | GivenOptions
  const isDirectEffect = Effect.isEffect(setupSource)
  const tier: Fixture.Tier = isDirectEffect ? "attempt" : (setupSource.tier ?? "attempt")
  const acquire = isDirectEffect ? setupSource : setupSource.acquire
  const fixtureOptions: Fixture.FixtureOptions<Fixture.ClockMode> | undefined = isDirectEffect
    ? undefined
    : {
      ...(setupSource.clock !== undefined ? { clock: setupSource.clock } : {}),
      ...(setupSource.capacity !== undefined ? { capacity: setupSource.capacity } : {}),
      ...(setupSource.buildTimeout !== undefined ? { buildTimeout: setupSource.buildTimeout } : {}),
      ...(setupSource.teardownTimeout !== undefined ? { teardownTimeout: setupSource.teardownTimeout } : {})
    }

  const id = `kurogo/testing/Spec/given/${tier}/${label}#${++nextHandleId}`
  let fixture: Ast.FixtureInternal
  let children: ReadonlyArray<Spec.Any>

  if (typeof childrenOrBuild === "function") {
    const tag = Context.Service<HandleTier<Fixture.Tier>, unknown>(id)
    const layer = Layer.effect(tag, acquire)
    fixture = Ast.makeTierFixtureInternal(tier, id, layer, fixtureOptions)
    children = childrenOrBuild(tag as unknown as Handle<unknown, Fixture.Tier>)
  } else {
    const layer = Layer.effectDiscard(acquire)
    fixture = Ast.makeTierFixtureInternal(tier, id, layer, fixtureOptions)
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
    fixture,
    child: suiteNode
  })
}) as typeof given

/**
 * Expands a named table of rows into child specs under `name`, preserving full
 * `R` and normalized {@link Fixture.ClockMode} inference.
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
} = (<const Row, R, C extends Fixture.ClockMode>(
  name: string,
  rows: Readonly<Record<string, Row>>,
  build: (row: Row, key: string) => Spec<R, C>,
  options?: SuiteOptions | undefined
): Spec<R, Fixture.ClockMode> => {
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
 * Satisfies services `Out` in a `Spec` using a runner-aware
 * {@link Fixture.Fixture} (such as `PlayFixture.chromium()`, `PlayFixture.open()`,
 * `AppServer.command()`, or `Fixture.testClock()`).
 *
 * The fixture builds and tears down at its own declared lifetime, and clock
 * compatibility is checked statically.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provide: {
  <Out, E, In, T extends Fixture.Tier, CH extends Fixture.ClockMode>(
    fixture: Fixture.Fixture<Out, E, In, T, CH>
  ): <R, CS extends Fixture.ClockMode>(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Fixture.MergeClock<CS, CH>>
  <R, CS extends Fixture.ClockMode, Out, E, In, T extends Fixture.Tier, CH extends Fixture.ClockMode>(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>,
    fixture: Fixture.Fixture<Out, E, In, T, CH>
  ): Spec<Exclude<R, Out> | In, Fixture.MergeClock<CS, CH>>
} = Function.dual(
  2,
  (self: Spec.Any, fixture: Fixture.Fixture.Any): Spec.Any =>
    Ast.makeSpecObject(self.name, {
      _tag: "Provide",
      fixture: Ast.getFixtureInternal(fixture),
      child: Ast.getSpecNode(self)
    })
)

const wrapInlineLayer = (
  self: Spec.Any,
  tier: Fixture.Tier,
  defaultLabel: string,
  layer: Layer.Layer<never, unknown, unknown>,
  options?: ProvideLayerOptions<Fixture.ClockMode> | undefined
): Spec.Any => {
  const fixture = Ast.makeTierFixtureInternal(
    tier,
    options?.label ?? defaultLabel,
    layer,
    {
      clock: options?.clock ?? "any",
      ...(options?.capacity !== undefined ? { capacity: options.capacity } : {}),
      ...(options?.buildTimeout !== undefined ? { buildTimeout: options.buildTimeout } : {}),
      ...(options?.teardownTimeout !== undefined ? { teardownTimeout: options.teardownTimeout } : {})
    },
    { explicitId: false }
  )
  return Ast.makeSpecObject(self.name, {
    _tag: "Provide",
    fixture,
    child: Ast.getSpecNode(self)
  })
}

/**
 * Provides a plain Effect `Layer` built **once** for this `Spec` subtree and
 * torn down cleanly when all tests inside it finish.
 *
 * Place it on the root `Spec.merge([...])` to share a resource across the whole
 * run, on a child `Spec.suite(...)` to share it across that suite, or inside a
 * `Spec.matrix` branch to share it per branch.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provideShared: {
  <Out, E, In, CH extends Fixture.ClockMode = "any">(
    layer: Layer.Layer<Out, E, In>,
    options?: ProvideLayerOptions<CH> | undefined
  ): <R, CS extends Fixture.ClockMode>(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Fixture.MergeClock<CS, CH>>
  <R, CS extends Fixture.ClockMode, Out, E, In, CH extends Fixture.ClockMode = "any">(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>,
    layer: Layer.Layer<Out, E, In>,
    options?: ProvideLayerOptions<CH> | undefined
  ): Spec<Exclude<R, Out> | In, Fixture.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    layer: Layer.Layer<never, unknown, unknown>,
    options?: ProvideLayerOptions<Fixture.ClockMode> | undefined
  ): Spec.Any => wrapInlineLayer(self, "suite", "provideShared", layer, options)
)

/**
 * Provides a plain Effect `Layer` built **fresh before every test attempt**
 * (including retries) and torn down right after failure artifacts are captured.
 *
 * Pass `{ freshOnRetry: false }` to build the layer once per test and keep it
 * alive across retries of that test.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const provideEach: {
  <Out, E, In, CH extends Fixture.ClockMode = "any">(
    layer: Layer.Layer<Out, E, In>,
    options?: ProvideEachOptions<CH> | undefined
  ): <R, CS extends Fixture.ClockMode>(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>
  ) => Spec<Exclude<R, Out> | In, Fixture.MergeClock<CS, CH>>
  <R, CS extends Fixture.ClockMode, Out, E, In, CH extends Fixture.ClockMode = "any">(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>,
    layer: Layer.Layer<Out, E, In>,
    options?: ProvideEachOptions<CH> | undefined
  ): Spec<Exclude<R, Out> | In, Fixture.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    layer: Layer.Layer<never, unknown, unknown>,
    options?: ProvideEachOptions<Fixture.ClockMode> | undefined
  ): Spec.Any =>
    wrapInlineLayer(
      self,
      options?.freshOnRetry === false ? "test" : "attempt",
      "provideEach",
      layer,
      options
    )
)

/**
 * Runs a plain scoped `Effect` **once** before any test in this `Spec` subtree.
 * Any `Effect.acquireRelease` or `Effect.addFinalizer` cleanups run
 * automatically when all tests in the subtree finish.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const beforeAll: {
  <A, E, REff, CH extends Fixture.ClockMode = "any">(
    effect: Effect.Effect<A, E, REff>,
    options?: ProvideLayerOptions<CH> | undefined
  ): <R, CS extends Fixture.ClockMode>(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>
  ) => Spec<R | Exclude<REff, Scope.Scope>, Fixture.MergeClock<CS, CH>>
  <R, CS extends Fixture.ClockMode, A, E, REff, CH extends Fixture.ClockMode = "any">(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>,
    effect: Effect.Effect<A, E, REff>,
    options?: ProvideLayerOptions<CH> | undefined
  ): Spec<R | Exclude<REff, Scope.Scope>, Fixture.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    effect: Effect.Effect<unknown, unknown, unknown>,
    options?: ProvideLayerOptions<Fixture.ClockMode> | undefined
  ): Spec.Any => wrapInlineLayer(self, "suite", "beforeAll", Layer.effectDiscard(effect), options)
)

/**
 * Runs a plain scoped `Effect` **before every test attempt** (including
 * retries). Any `Effect.acquireRelease` or `Effect.addFinalizer` cleanups run
 * automatically right after each attempt (after failure artifacts are
 * captured).
 *
 * Pass `{ freshOnRetry: false }` to run setup once per test and keep its
 * finalizers until retries finish.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const beforeEach: {
  <A, E, REff, CH extends Fixture.ClockMode = "any">(
    effect: Effect.Effect<A, E, REff>,
    options?: ProvideEachOptions<CH> | undefined
  ): <R, CS extends Fixture.ClockMode>(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>
  ) => Spec<R | Exclude<REff, Scope.Scope>, Fixture.MergeClock<CS, CH>>
  <R, CS extends Fixture.ClockMode, A, E, REff, CH extends Fixture.ClockMode = "any">(
    self: Spec<R, CS> & Fixture.ClockCompat<CS, CH>,
    effect: Effect.Effect<A, E, REff>,
    options?: ProvideEachOptions<CH> | undefined
  ): Spec<R | Exclude<REff, Scope.Scope>, Fixture.MergeClock<CS, CH>>
} = Function.dual(
  (args) => isSpec(args[0]),
  (
    self: Spec.Any,
    effect: Effect.Effect<unknown, unknown, unknown>,
    options?: ProvideEachOptions<Fixture.ClockMode> | undefined
  ): Spec.Any =>
    wrapInlineLayer(
      self,
      options?.freshOnRetry === false ? "test" : "attempt",
      "beforeEach",
      Layer.effectDiscard(effect),
      options
    )
)

/**
 * Low-level combinator that wraps every leaf test's `Effect` inside this
 * `Spec`.
 *
 * Ideal for Effect-to-Effect wrappers such as `Effect.withSpan`,
 * `Effect.annotateLogs`, `Logger.withMinimumLogLevel`, `Effect.provideService`,
 * or `Effect.tapError`. For providing `Layer`s, prefer {@link provideShared} or
 * {@link provideEach} so setup stays outside test timeouts, feeds inner setup
 * hooks, and tears down after failure screenshots are captured.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const forEach: {
  <R, A, E2, R2, C extends Fixture.ClockMode = "any">(
    wrap: (test: Effect.Effect<void, unknown, R>) => Effect.Effect<A, E2, R2>
  ): (self: Spec<R, C> & CheckEffectSuccess<A>) => Spec<Exclude<R2, Scope.Scope>, C>
  <R, C extends Fixture.ClockMode, Ret extends Effect.Effect<void, unknown, unknown>>(
    self: Spec<R, C>,
    wrap: (test: Effect.Effect<void, unknown, R>) => Ret,
    ...rest: 0 extends 1 & Ret ? [error: { readonly __bodyError: "Test body must not return `any`" }]
      : [Ret] extends [never] ? [error: { readonly __bodyError: "Test body must return an Effect<void, E, R>" }]
      : [unknown] extends [CheckEffectSuccess<Effect.Success<Ret>>] ? []
      : [error: CheckEffectSuccess<Effect.Success<Ret>>]
  ): Spec<Exclude<Effect.Services<Ret>, Scope.Scope>, C>
} = Function.dual(
  (args) => isSpec(args[0]),
  (self: Spec.Any, wrap: Ast.TestWrapper): Spec.Any =>
    Ast.makeSpecObject(self.name, {
      _tag: "ForEach",
      wrap,
      child: Ast.getSpecNode(self)
    })
)

/**
 * Replaces one or more {@link Fixture.Fixture} nodes inside a `Spec` with typed
 * {@link Fixture.FixtureOverride} replacements created via
 * {@link Fixture.override}.
 *
 * Propagates any additional services required by the replacement layers into
 * `Spec`'s `R` channel and enforces {@link Fixture.ClockMode} compatibility.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const override: {
  <
    const Overrides extends readonly [
      Fixture.FixtureOverride.Any,
      ...ReadonlyArray<Fixture.FixtureOverride.Any>
    ]
  >(
    ...overrides:
      & Overrides
      & CheckChildrenClock<Fixture.FixtureOverride.ClockOf<Overrides[number]>>
  ): <R, CS extends Fixture.ClockMode>(
    self:
      & Spec<R, CS>
      & GateClockCompat<Fixture.FixtureOverride.ClockOf<Overrides[number]>, CS>
  ) => Spec<
    R | Fixture.FixtureOverride.In<Overrides[number]>,
    Fixture.MergeClock<CS, CombineClockUnion<Fixture.FixtureOverride.ClockOf<Overrides[number]>>>
  >
  <
    R,
    CS extends Fixture.ClockMode,
    const Overrides extends readonly [
      Fixture.FixtureOverride.Any,
      ...ReadonlyArray<Fixture.FixtureOverride.Any>
    ]
  >(
    self: Spec<R, CS>,
    ...overrides:
      & Overrides
      & CheckChildrenClock<Fixture.FixtureOverride.ClockOf<Overrides[number]>>
      & GateClockCompat<Fixture.FixtureOverride.ClockOf<Overrides[number]>, CS>
  ): Spec<
    R | Fixture.FixtureOverride.In<Overrides[number]>,
    Fixture.MergeClock<CS, CombineClockUnion<Fixture.FixtureOverride.ClockOf<Overrides[number]>>>
  >
} = Function.dual(
  (args) => isSpec(args[0]),
  (self: Spec.Any, ...overrides: ReadonlyArray<Fixture.FixtureOverride.Any>): Spec.Any =>
    Ast.makeSpecObject(self.name, {
      _tag: "Override",
      overrides: overrides.map((ov) => ({
        targetId: ov.targetId,
        replacement: Ast.getFixtureInternal(ov.replacement)
      })),
      child: Ast.getSpecNode(self)
    })
)

/**
 * Clones a `Spec` across a non-empty named matrix of fixtures or fixture
 * overrides (such as Chromium and Firefox pools, viewport presets, or
 * `Fixture.override` variants), tagging each branch with `${tagPrefix}:${key}`,
 * eliminating services provided by every entry, and enforcing
 * {@link Fixture.ClockMode} compatibility statically.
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
 * import { Play, PlayFixture, Spec } from "kurogo/testing"
 *
 * const smokeSpec = Spec.given("homepage", PlayFixture.open({ url: "http://127.0.0.1:3000" }), [
 *   Spec.test("loads title", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect.title("Shop")
 *     })).pipe(Spec.skipForTag("browser:firefox", "tracked upstream"))
 * ]).pipe(
 *   Spec.matrix(
 *     {
 *       chromium: PlayFixture.chromium(),
 *       firefox: PlayFixture.firefox()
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
  ): <R, CS extends Fixture.ClockMode>(
    self:
      & Spec<R, CS>
      & GateClockCompat<MatrixEntryClock<Entries[keyof Entries]>, CS>
  ) => Spec<
    MatrixRemaining<R, Entries> | MatrixEntryIn<Entries[keyof Entries]>,
    Fixture.MergeClock<CS, CombineClockUnion<MatrixEntryClock<Entries[keyof Entries]>>>
  >
  <R, CS extends Fixture.ClockMode, const Entries extends Readonly<Record<string, MatrixEntry>>>(
    self: Spec<R, CS>,
    entries:
      & Entries
      & NonEmptyEntries<Entries>
      & CheckChildrenClock<MatrixEntryClock<Entries[keyof Entries]>>
      & GateClockCompat<MatrixEntryClock<Entries[keyof Entries]>, CS>,
    options?: MatrixOptions | undefined
  ): Spec<
    MatrixRemaining<R, Entries> | MatrixEntryIn<Entries[keyof Entries]>,
    Fixture.MergeClock<CS, CombineClockUnion<MatrixEntryClock<Entries[keyof Entries]>>>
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
        Fixture.isFixtureOverride(entry)
          ? [
            key,
            {
              _tag: "Override" as const,
              override: {
                targetId: entry.targetId,
                replacement: Ast.getFixtureInternal(entry.replacement)
              }
            }
          ] as const
          : [
            key,
            {
              _tag: "Fixture" as const,
              fixture: Ast.getFixtureInternal(entry)
            }
          ] as const
      ),
      tagPrefix: options?.tagPrefix ?? "matrix",
      ...(options?.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      child: Ast.getSpecNode(self)
    })
)

const wrapTransform = <R, C extends Fixture.ClockMode>(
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
  (duration: Duration.Input): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C> =>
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
  (duration: Duration.Input): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, duration: Duration.Input): Spec<R, C> =>
    wrapTransform(self, { _tag: "TeardownTimeout", duration })
)

/**
 * Retries failing test attempts cleanly (tearing down and rebuilding all
 * attempt-scoped setup such as `Play`, `Spec.provideEach`, and `TestClock`
 * between attempts), supporting either a retry count or an Effect `Schedule`
 * (executed on the live clock).
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const retry: {
  (policy: number | Schedule.Schedule<unknown, Reporter.TestFailure, unknown>): <R, C extends Fixture.ClockMode>(
    self: Spec<R, C>
  ) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(
    self: Spec<R, C>,
    policy: number | Schedule.Schedule<unknown, Reporter.TestFailure, unknown>
  ): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(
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
  (...tags: ReadonlyArray<string>): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, ...tags: ReadonlyArray<string>): Spec<R, C>
} = Function.dual(
  (args) => isSpec(args[0]),
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, ...tags: ReadonlyArray<string>): Spec<R, C> =>
    wrapTransform(self, { _tag: "Tag", tags })
)

/**
 * Marks tests in this `Spec` as focused (`--forbid-only` rejects runs
 * containing focused specs before building any fixtures).
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const only = <R, C extends Fixture.ClockMode>(self: Spec<R, C>): Spec<R, C> =>
  wrapTransform(self, { _tag: "Only" })

/**
 * Unconditionally skips all tests in this `Spec` with a mandatory `reason`.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const skip: {
  (reason: string): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C> =>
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
  (tagName: string, reason: string): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, tagName: string, reason: string): Spec<R, C>
} = Function.dual(
  3,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, tagName: string, reason: string): Spec<R, C> =>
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
  (predicate: () => boolean, reason: string): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, predicate: () => boolean, reason: string): Spec<R, C>
} = Function.dual(
  3,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, predicate: () => boolean, reason: string): Spec<R, C> =>
    wrapTransform(self, { _tag: "SkipIf", predicate, reason })
)

/**
 * Forces tests in this `Spec` subtree to execute sequentially.
 *
 * @stability experimental
 * @category aspects
 * @since 0.1.0
 */
export const sequential = <R, C extends Fixture.ClockMode>(self: Spec<R, C>): Spec<R, C> =>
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
  (limit: number): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, limit: number): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, limit: number): Spec<R, C> =>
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
  (policy: PlayFixture.ArtifactPolicy): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, policy: PlayFixture.ArtifactPolicy): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, policy: PlayFixture.ArtifactPolicy): Spec<R, C> =>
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
  (reason: string): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, reason: string): Spec<R, C> =>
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
  (enabled: boolean): <R, C extends Fixture.ClockMode>(self: Spec<R, C>) => Spec<R, C>
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, enabled: boolean): Spec<R, C>
} = Function.dual(
  2,
  <R, C extends Fixture.ClockMode>(self: Spec<R, C>, enabled: boolean): Spec<R, C> =>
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
export const runnable = <C extends Fixture.ClockMode>(spec: Spec<never, C>): Spec<never, C> => spec
