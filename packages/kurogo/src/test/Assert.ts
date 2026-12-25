/**
 * Strictly typed, Effect-native assertions for `kurogo/test`.
 *
 * Every assertion returns an `Effect` failing with a structured
 * {@link AssertionFailure} (never throwing synchronously), pins call-site
 * location metadata, uses `Types.NoInfer` to prevent cross-type mismatches,
 * and registers itself with the runner's anti-vacuity tracker.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type * as Types from "effect/Types"
import * as Runtime from "../testing/internal/runtime.ts"

/**
 * Runtime type identifier for {@link AssertionFailure} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const AssertionFailureTypeId = "~kurogo/test/Assert/AssertionFailure" as const

/**
 * Structured error produced when an assertion in `Assert` fails.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class AssertionFailure extends Schema.TaggedError<AssertionFailure>()("AssertionFailure", {
  operator: Schema.String,
  label: Schema.optional(Schema.String),
  expected: Schema.String,
  actual: Schema.String,
  diff: Schema.optional(Schema.String),
  callSite: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [AssertionFailureTypeId] = AssertionFailureTypeId

  override get message(): string {
    const header = this.label !== undefined
      ? `Assertion ${this.operator} failed (${this.label})`
      : `Assertion ${this.operator} failed`
    const lines = [
      header,
      `  Expected: ${this.expected}`,
      `  Actual:   ${this.actual}`
    ]
    if (this.diff !== undefined && this.diff.length > 0) {
      lines.push(`  Diff:     ${this.diff}`)
    }
    if (this.callSite !== undefined) {
      lines.push(`  At:       ${this.callSite}`)
    }
    return lines.join("\n")
  }
}

/**
 * Returns whether `u` is an {@link AssertionFailure}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isAssertionFailure = (u: unknown): u is AssertionFailure =>
  Predicate.hasProperty(u, AssertionFailureTypeId)

const formatValue = (value: unknown): string => {
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value)
  }
  return Inspectable.toStringUnknown(value, 2)
}

const makeFailure = (
  site: Error,
  fields: {
    readonly operator: string
    readonly label?: string | undefined
    readonly expected: string
    readonly actual: string
    readonly diff?: string | undefined
    readonly cause?: unknown
  }
): AssertionFailure =>
  Runtime.pinStack(
    new AssertionFailure({
      operator: fields.operator,
      ...(fields.label !== undefined ? { label: fields.label } : {}),
      expected: fields.expected,
      actual: fields.actual,
      ...(fields.diff !== undefined ? { diff: fields.diff } : {}),
      callSite: Runtime.formatCallSite(site),
      ...(fields.cause !== undefined ? { cause: fields.cause } : {})
    }),
    site
  )

const runCheck = <A>(
  operator: string,
  label: string | undefined,
  fn: () => Effect.Effect<A, AssertionFailure>
): Effect.Effect<A, AssertionFailure> =>
  Effect.flatMap(
    Runtime.recordCheckEffect(label !== undefined ? `${operator}(${label})` : operator),
    fn
  )

/**
 * Asserts strict identity (`Object.is`), anchoring `expected`'s type to `actual`.
 *
 * @stability experimental
 * @category equality
 * @since 0.1.0
 */
export const strictEqual = <A>(
  actual: A,
  expected: Types.NoInfer<A>,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(strictEqual)
  return runCheck("Assert.strictEqual", label, () =>
    Object.is(actual, expected)
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.strictEqual",
          label,
          expected: formatValue(expected),
          actual: formatValue(actual)
        })
      ))
}

/**
 * Asserts structural equality via Effect's `Equal.equals` (supports primitives,
 * arrays, plain objects, Maps, Sets, Dates, RegExps, and `Equal` implementors).
 *
 * @stability experimental
 * @category equality
 * @since 0.1.0
 */
export const equal = <A>(
  actual: A,
  expected: Types.NoInfer<A>,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(equal)
  return runCheck("Assert.equal", label, () =>
    Equal.equals(actual, expected)
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.equal",
          label,
          expected: formatValue(expected),
          actual: formatValue(actual)
        })
      ))
}

/**
 * Asserts that `actual` is not structurally equal to `unexpected`.
 *
 * @stability experimental
 * @category equality
 * @since 0.1.0
 */
export const notEqual = <A>(
  actual: A,
  unexpected: Types.NoInfer<A>,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(notEqual)
  return runCheck("Assert.notEqual", label, () =>
    !Equal.equals(actual, unexpected)
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.notEqual",
          label,
          expected: `not equal to ${formatValue(unexpected)}`,
          actual: formatValue(actual)
        })
      ))
}

/**
 * Asserts equality using a `Schema`-derived equivalence (`Schema.toEquivalence`).
 *
 * @stability experimental
 * @category schema
 * @since 0.1.0
 */
export const schemaEqual = <S extends Schema.Top>(
  schema: S,
  actual: S["Type"],
  expected: S["Type"],
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(schemaEqual)
  return runCheck("Assert.schemaEqual", label, () => {
    const eq = Schema.toEquivalence(schema)
    return eq(actual, expected)
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.schemaEqual",
          label,
          expected: formatValue(expected),
          actual: formatValue(actual)
        })
      )
  })
}

/**
 * Decodes `input` through `schema`, returning the typed value or failing with
 * a structured {@link AssertionFailure}.
 *
 * @stability experimental
 * @category schema
 * @since 0.1.0
 */
export const decodes = <S extends Schema.Top>(
  schema: S,
  input: unknown,
  label?: string | undefined
): Effect.Effect<S["Type"], AssertionFailure, S["DecodingServices"]> => {
  const site = Runtime.callSite(decodes)
  return Effect.flatMap(
    Runtime.recordCheckEffect(label !== undefined ? `Assert.decodes(${label})` : "Assert.decodes"),
    () =>
      Schema.decodeUnknownEffect(schema)(input).pipe(
        Effect.mapError((err) =>
          makeFailure(site, {
            operator: "Assert.decodes",
            label,
            expected: "value matching schema",
            actual: formatValue(input),
            diff: err.message,
            cause: err
          })
        )
      )
  )
}

/**
 * Asserts `value === true`.
 *
 * @stability experimental
 * @category boolean
 * @since 0.1.0
 */
export const isTrue = (
  value: boolean,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(isTrue)
  return runCheck("Assert.isTrue", label, () =>
    value === true
      ? Effect.void
      : Effect.fail(makeFailure(site, { operator: "Assert.isTrue", label, expected: "true", actual: String(value) })))
}

/**
 * Asserts `value === false`.
 *
 * @stability experimental
 * @category boolean
 * @since 0.1.0
 */
export const isFalse = (
  value: boolean,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(isFalse)
  return runCheck("Assert.isFalse", label, () =>
    value === false
      ? Effect.void
      : Effect.fail(
        makeFailure(site, { operator: "Assert.isFalse", label, expected: "false", actual: String(value) })
      ))
}

/**
 * Asserts `value !== undefined` and narrows its return type.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isDefined = <A>(
  value: A | undefined,
  label?: string | undefined
): Effect.Effect<A, AssertionFailure> => {
  const site = Runtime.callSite(isDefined)
  return runCheck("Assert.isDefined", label, () =>
    value !== undefined
      ? Effect.succeed(value)
      : Effect.fail(
        makeFailure(site, { operator: "Assert.isDefined", label, expected: "defined value", actual: "undefined" })
      ))
}

/**
 * Asserts `value === undefined`.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isUndefined = (
  value: unknown,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(isUndefined)
  return runCheck("Assert.isUndefined", label, () =>
    value === undefined
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.isUndefined",
          label,
          expected: "undefined",
          actual: formatValue(value)
        })
      ))
}

/**
 * Asserts `value === null`.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isNull = (
  value: unknown,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(isNull)
  return runCheck("Assert.isNull", label, () =>
    value === null
      ? Effect.void
      : Effect.fail(
        makeFailure(site, { operator: "Assert.isNull", label, expected: "null", actual: formatValue(value) })
      ))
}

/**
 * Asserts `value !== null` and narrows its return type.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isNotNull = <A>(
  value: A | null,
  label?: string | undefined
): Effect.Effect<A, AssertionFailure> => {
  const site = Runtime.callSite(isNotNull)
  return runCheck("Assert.isNotNull", label, () =>
    value !== null
      ? Effect.succeed(value)
      : Effect.fail(makeFailure(site, { operator: "Assert.isNotNull", label, expected: "non-null", actual: "null" })))
}

/**
 * Asserts `actual > threshold`.
 *
 * @stability experimental
 * @category numeric
 * @since 0.1.0
 */
export const gt = (
  actual: number,
  threshold: number,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(gt)
  return runCheck("Assert.gt", label, () =>
    actual > threshold
      ? Effect.void
      : Effect.fail(
        makeFailure(site, { operator: "Assert.gt", label, expected: `> ${threshold}`, actual: String(actual) })
      ))
}

/**
 * Asserts `actual >= threshold`.
 *
 * @stability experimental
 * @category numeric
 * @since 0.1.0
 */
export const gte = (
  actual: number,
  threshold: number,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(gte)
  return runCheck("Assert.gte", label, () =>
    actual >= threshold
      ? Effect.void
      : Effect.fail(
        makeFailure(site, { operator: "Assert.gte", label, expected: `>= ${threshold}`, actual: String(actual) })
      ))
}

/**
 * Asserts `actual < threshold`.
 *
 * @stability experimental
 * @category numeric
 * @since 0.1.0
 */
export const lt = (
  actual: number,
  threshold: number,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(lt)
  return runCheck("Assert.lt", label, () =>
    actual < threshold
      ? Effect.void
      : Effect.fail(
        makeFailure(site, { operator: "Assert.lt", label, expected: `< ${threshold}`, actual: String(actual) })
      ))
}

/**
 * Asserts `actual <= threshold`.
 *
 * @stability experimental
 * @category numeric
 * @since 0.1.0
 */
export const lte = (
  actual: number,
  threshold: number,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(lte)
  return runCheck("Assert.lte", label, () =>
    actual <= threshold
      ? Effect.void
      : Effect.fail(
        makeFailure(site, { operator: "Assert.lte", label, expected: `<= ${threshold}`, actual: String(actual) })
      ))
}

/**
 * Asserts that `haystack` (string or array) includes `needle`.
 *
 * @stability experimental
 * @category collections
 * @since 0.1.0
 */
export const includes: {
  (haystack: string, needle: string, label?: string | undefined): Effect.Effect<void, AssertionFailure>
  <A>(
    haystack: ReadonlyArray<A>,
    needle: Types.NoInfer<A>,
    label?: string | undefined
  ): Effect.Effect<void, AssertionFailure>
} = (
  haystack: string | ReadonlyArray<unknown>,
  needle: unknown,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(includes)
  return runCheck("Assert.includes", label, () => {
    const found = typeof haystack === "string"
      ? haystack.includes(String(needle))
      : haystack.some((item) => Equal.equals(item, needle))
    return found
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.includes",
          label,
          expected: `to include ${formatValue(needle)}`,
          actual: formatValue(haystack)
        })
      )
  })
}

/**
 * Asserts that `actual` matches `pattern`.
 *
 * @stability experimental
 * @category strings
 * @since 0.1.0
 */
export const matches = (
  actual: string,
  pattern: RegExp,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(matches)
  return runCheck("Assert.matches", label, () => {
    const safe = new RegExp(pattern.source, pattern.flags.replace("g", ""))
    return safe.test(actual)
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.matches",
          label,
          expected: `string matching ${String(pattern)}`,
          actual: formatValue(actual)
        })
      )
  })
}

/**
 * Asserts that `value` satisfies a `Predicate` or `Refinement`, returning the
 * narrowed type `B`.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const satisfies: {
  <A, B extends A>(
    value: A,
    refinement: Predicate.Refinement<A, B>,
    label: string
  ): Effect.Effect<B, AssertionFailure>
  <A>(
    value: A,
    predicate: Predicate.Predicate<A>,
    label: string
  ): Effect.Effect<A, AssertionFailure>
} = <A>(
  value: A,
  predicate: Predicate.Predicate<A>,
  label: string
): Effect.Effect<A, AssertionFailure> => {
  const site = Runtime.callSite(satisfies)
  return runCheck("Assert.satisfies", label, () =>
    predicate(value)
      ? Effect.succeed(value)
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.satisfies",
          label,
          expected: `value satisfying ${label}`,
          actual: formatValue(value)
        })
      ))
}

/**
 * Asserts an `Option` is `Some` and returns its inner value.
 *
 * @stability experimental
 * @category option
 * @since 0.1.0
 */
export const isSome = <A>(
  option: Option.Option<A>,
  label?: string | undefined
): Effect.Effect<A, AssertionFailure> => {
  const site = Runtime.callSite(isSome)
  return runCheck("Assert.isSome", label, () =>
    Option.isSome(option)
      ? Effect.succeed(option.value)
      : Effect.fail(makeFailure(site, { operator: "Assert.isSome", label, expected: "Some(_)", actual: "None" })))
}

/**
 * Asserts an `Option` is `None`.
 *
 * @stability experimental
 * @category option
 * @since 0.1.0
 */
export const isNone = (
  option: Option.Option<unknown>,
  label?: string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(isNone)
  return runCheck("Assert.isNone", label, () =>
    Option.isNone(option)
      ? Effect.void
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.isNone",
          label,
          expected: "None",
          actual: `Some(${formatValue(option.value)})`
        })
      ))
}

/**
 * Asserts an `Exit` succeeded and returns its value.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const succeeds = <A, E>(
  exit: Exit.Exit<A, E>,
  label?: string | undefined
): Effect.Effect<A, AssertionFailure> => {
  const site = Runtime.callSite(succeeds)
  return runCheck("Assert.succeeds", label, () =>
    Exit.isSuccess(exit)
      ? Effect.succeed(exit.value)
      : Effect.fail(
        makeFailure(site, {
          operator: "Assert.succeeds",
          label,
          expected: "Success",
          actual: Cause.pretty(exit.cause)
        })
      ))
}

/**
 * Asserts an `Exit` failed with a typed error (rejecting successes and defects)
 * and returns `E`.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const fails = <A, E>(
  exit: Exit.Exit<A, E>,
  label?: string | undefined
): Effect.Effect<E, AssertionFailure> => {
  const site = Runtime.callSite(fails)
  return runCheck("Assert.fails", label, () => {
    if (Exit.isSuccess(exit)) {
      return Effect.fail(
        makeFailure(site, {
          operator: "Assert.fails",
          label,
          expected: "typed Failure",
          actual: `Success(${formatValue(exit.value)})`
        })
      )
    }
    const failOpt = Cause.findErrorOption(exit.cause)
    if (Option.isNone(failOpt)) {
      return Effect.fail(
        makeFailure(site, {
          operator: "Assert.fails",
          label,
          expected: "typed Failure",
          actual: `non-typed Cause: ${Cause.pretty(exit.cause)}`
        })
      )
    }
    return Effect.succeed(failOpt.value)
  })
}

/**
 * Asserts an `Exit` failed with a tagged error matching `tag` and narrows the
 * returned error type.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const failsWithTag = <
  A,
  E extends { readonly _tag: string },
  const Tag extends E["_tag"]
>(
  exit: Exit.Exit<A, E>,
  tag: Tag,
  label?: string | undefined
): Effect.Effect<Extract<E, { readonly _tag: Tag }>, AssertionFailure> => {
  const site = Runtime.callSite(failsWithTag)
  return runCheck("Assert.failsWithTag", label, () => {
    if (Exit.isSuccess(exit)) {
      return Effect.fail(
        makeFailure(site, {
          operator: "Assert.failsWithTag",
          label,
          expected: `Failure(${tag})`,
          actual: `Success(${formatValue(exit.value)})`
        })
      )
    }
    const failOpt = Cause.findErrorOption(exit.cause)
    if (Option.isNone(failOpt)) {
      return Effect.fail(
        makeFailure(site, {
          operator: "Assert.failsWithTag",
          label,
          expected: `Failure(${tag})`,
          actual: `non-typed Cause: ${Cause.pretty(exit.cause)}`
        })
      )
    }
    const err = failOpt.value
    if (err._tag !== tag) {
      return Effect.fail(
        makeFailure(site, {
          operator: "Assert.failsWithTag",
          label,
          expected: `Failure(${tag})`,
          actual: `Failure(${err._tag}): ${formatValue(err)}`
        })
      )
    }
    return Effect.succeed(err as Extract<E, { readonly _tag: Tag }>)
  })
}

/**
 * Runs `effect`, asserting that it fails in the typed error channel `E` (rejecting
 * successes and defects), and returns `E`.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const effectFails = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  label?: string | undefined
): Effect.Effect<E, AssertionFailure, R> => {
  const site = Runtime.callSite(effectFails)
  return Effect.flatMap(Effect.exit(effect), (exit) =>
    Effect.flatMap(
      Runtime.recordCheckEffect(label !== undefined ? `Assert.effectFails(${label})` : "Assert.effectFails"),
      () => {
        if (Exit.isSuccess(exit)) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.effectFails",
              label,
              expected: "typed Failure",
              actual: `Success(${formatValue(exit.value)})`
            })
          )
        }
        const failOpt = Cause.findErrorOption(exit.cause)
        if (Option.isNone(failOpt)) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.effectFails",
              label,
              expected: "typed Failure",
              actual: `non-typed Cause: ${Cause.pretty(exit.cause)}`
            })
          )
        }
        return Effect.succeed(failOpt.value)
      }
    ))
}

/**
 * Runs `effect`, asserting that it fails with a tagged error matching `tag`,
 * and returns the narrowed error.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const effectFailsWithTag = <
  A,
  E extends { readonly _tag: string },
  R,
  const Tag extends E["_tag"]
>(
  effect: Effect.Effect<A, E, R>,
  tag: Tag,
  label?: string | undefined
): Effect.Effect<Extract<E, { readonly _tag: Tag }>, AssertionFailure, R> => {
  const site = Runtime.callSite(effectFailsWithTag)
  return Effect.flatMap(Effect.exit(effect), (exit) =>
    Effect.flatMap(
      Runtime.recordCheckEffect(
        label !== undefined ? `Assert.effectFailsWithTag(${label})` : `Assert.effectFailsWithTag(${tag})`
      ),
      () => {
        if (Exit.isSuccess(exit)) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.effectFailsWithTag",
              label,
              expected: `Failure(${tag})`,
              actual: `Success(${formatValue(exit.value)})`
            })
          )
        }
        const failOpt = Cause.findErrorOption(exit.cause)
        if (Option.isNone(failOpt)) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.effectFailsWithTag",
              label,
              expected: `Failure(${tag})`,
              actual: `non-typed Cause: ${Cause.pretty(exit.cause)}`
            })
          )
        }
        const err = failOpt.value
        if (err._tag !== tag) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.effectFailsWithTag",
              label,
              expected: `Failure(${tag})`,
              actual: `Failure(${err._tag}): ${formatValue(err)}`
            })
          )
        }
        return Effect.succeed(err as Extract<E, { readonly _tag: Tag }>)
      }
    ))
}

/**
 * Runs `effect`, asserting that it terminates with a defect (`Cause.Die`) rather
 * than succeeding or failing in the typed error channel.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const dies = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  label?: string | undefined
): Effect.Effect<unknown, AssertionFailure, R> => {
  const site = Runtime.callSite(dies)
  return Effect.flatMap(Effect.exit(effect), (exit) =>
    Effect.flatMap(
      Runtime.recordCheckEffect(label !== undefined ? `Assert.dies(${label})` : "Assert.dies"),
      () => {
        if (Exit.isSuccess(exit)) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.dies",
              label,
              expected: "Defect (Cause.Die)",
              actual: `Success(${formatValue(exit.value)})`
            })
          )
        }
        const defectResult = Cause.findDefect(exit.cause)
        if (Result.isFailure(defectResult)) {
          return Effect.fail(
            makeFailure(site, {
              operator: "Assert.dies",
              label,
              expected: "Defect (Cause.Die)",
              actual: `non-defect Cause: ${Cause.pretty(exit.cause)}`
            })
          )
        }
        return Effect.succeed(defectResult.success)
      }
    ))
}

/**
 * Runs every assertion effect sequentially, collecting ALL failures instead of
 * short-circuiting on the first failure.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const all = <
  const Effects extends readonly [
    Effect.Effect<unknown, unknown, unknown>,
    ...ReadonlyArray<Effect.Effect<unknown, unknown, unknown>>
  ]
>(
  ...effects: Effects
): Effect.Effect<void, AssertionFailure, Effect.Services<Effects[number]>> => {
  const site = Runtime.callSite(all)
  return Effect.gen(function*() {
    const failures: Array<string> = []
    for (let i = 0; i < effects.length; i++) {
      const exit = yield* Effect.exit(effects[i])
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
        }
        const err = Cause.squash(exit.cause)
        failures.push(isAssertionFailure(err) ? err.message : Runtime.formatUnknown(err))
      }
    }
    if (failures.length > 0) {
      return yield* makeFailure(site, {
        operator: "Assert.all",
        expected: `all ${effects.length} assertions to pass`,
        actual: `${failures.length} of ${effects.length} failed:\n${
          failures.map((f, i) => `  [${i + 1}] ${f}`).join("\n")
        }`
      })
    }
  }) as Effect.Effect<void, AssertionFailure, Effect.Services<Effects[number]>>
}

/**
 * Explicit auditable escape hatch satisfying the runner's non-vacuity check
 * when a test verifies an invariant without a value assertion.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const witnessed = (reason: string): Effect.Effect<void> =>
  Runtime.recordCheckEffect(`Assert.witnessed(${reason})`)

/**
 * Unconditionally fails with an {@link AssertionFailure}.
 *
 * @stability experimental
 * @category combinators
 * @since 0.1.0
 */
export const fail = (message: string): Effect.Effect<never, AssertionFailure> => {
  const site = Runtime.callSite(fail)
  return runCheck(
    "Assert.fail",
    message,
    () => Effect.fail(makeFailure(site, { operator: "Assert.fail", label: message, expected: "pass", actual: message }))
  )
}
