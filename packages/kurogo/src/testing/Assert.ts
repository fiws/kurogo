/**
 * Strictly typed, Effect-native assertions for `kurogo/testing`.
 *
 * Every assertion returns an `Effect` failing with a structured
 * {@link AssertionFailure} (never throwing synchronously), pins call-site
 * location metadata, uses `Types.NoInfer` to prevent cross-type mismatches,
 * preserves fiber interruption, and registers itself with the runner's
 * anti-vacuity tracker.
 *
 * **Example** (Asserting values, schemas, typed Effect errors, and aggregates)
 *
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Assert, Spec } from "kurogo/testing"
 *
 * class NotFound extends Schema.TaggedError<NotFound>("app/NotFound")("NotFound", {
 *   id: Schema.String
 * }) {}
 *
 * const User = Schema.Struct({ id: Schema.String, active: Schema.Boolean })
 *
 * export const assertSpec = Spec.test("verifies values and failures", () =>
 *   Effect.gen(function*() {
 *     const user = yield* Assert.decodes(User, { id: "u1", active: true })
 *     yield* Assert.all(
 *       Assert.strictEqual(user.id, "u1"),
 *       Assert.isTrue(user.active)
 *     )
 *
 *     const err = yield* Effect.fail(new NotFound({ id: "u2" })).pipe(
 *       Assert.effectFailsWithTag("NotFound")
 *     )
 *     yield* Assert.strictEqual(err.id, "u2")
 *   }))
 * ```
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
import * as Runtime from "./internal/runtime.ts"

/**
 * Runtime type identifier for {@link AssertionFailure} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const AssertionFailureTypeId = "~kurogo/testing/Assert/AssertionFailure" as const

/**
 * Structured error produced when an assertion in `Assert` fails.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class AssertionFailure extends Schema.TaggedError<AssertionFailure>(
  "kurogo/testing/Assert/AssertionFailure"
)("AssertionFailure", {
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
      if (this.diff.includes("\n")) {
        lines.push("  Diff:")
        for (const line of this.diff.split("\n")) {
          lines.push(`    ${line}`)
        }
      } else {
        lines.push(`  Diff:     ${this.diff}`)
      }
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

const MAX_DIFF_LINES = 150
const DIFF_CONTEXT_LINES = 2

const formatValue = (value: unknown): string => {
  if (Predicate.isString(value)) return JSON.stringify(value)
  if (Predicate.isNumber(value)) {
    return Object.is(value, -0) ? "-0" : String(value)
  }
  if (Predicate.isBoolean(value) || value === null || value === undefined) {
    return String(value)
  }
  return Inspectable.toStringUnknown(value, 2)
}

const formatLineDiff = (
  expectedLines: ReadonlyArray<string>,
  actualLines: ReadonlyArray<string>
): string | undefined => {
  const truncated = expectedLines.length > MAX_DIFF_LINES || actualLines.length > MAX_DIFF_LINES
  const left = truncated ? expectedLines.slice(0, MAX_DIFF_LINES) : expectedLines
  const right = truncated ? actualLines.slice(0, MAX_DIFF_LINES) : actualLines
  const m = left.length
  const n = right.length
  const stride = n + 1
  const table = new Uint16Array((m + 1) * stride)

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * stride
    const nextRowOffset = (i + 1) * stride
    for (let j = n - 1; j >= 0; j--) {
      if (left[i] === right[j]) {
        table[rowOffset + j] = table[nextRowOffset + j + 1] + 1
      } else {
        const down = table[nextRowOffset + j]
        const across = table[rowOffset + j + 1]
        table[rowOffset + j] = down >= across ? down : across
      }
    }
  }

  const ops: Array<{ readonly kind: "same" | "del" | "add"; readonly line: string }> = []
  let i = 0
  let j = 0
  let hasChange = false
  while (i < m && j < n) {
    if (left[i] === right[j]) {
      ops.push({ kind: "same", line: left[i] })
      i += 1
      j += 1
    } else if (table[(i + 1) * stride + j] >= table[i * stride + j + 1]) {
      ops.push({ kind: "del", line: left[i] })
      hasChange = true
      i += 1
    } else {
      ops.push({ kind: "add", line: right[j] })
      hasChange = true
      j += 1
    }
  }
  while (i < m) {
    ops.push({ kind: "del", line: left[i] })
    hasChange = true
    i += 1
  }
  while (j < n) {
    ops.push({ kind: "add", line: right[j] })
    hasChange = true
    j += 1
  }

  if (!hasChange) return truncated ? "... (diff truncated beyond first 150 lines)" : undefined

  const keep = new Uint8Array(ops.length)
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "same") {
      const start = Math.max(0, idx - DIFF_CONTEXT_LINES)
      const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES)
      for (let k = start; k <= end; k++) keep[k] = 1
    }
  }

  const out: Array<string> = ["--- expected", "+++ actual"]
  let skipping = false
  for (let idx = 0; idx < ops.length; idx++) {
    if (keep[idx] === 0) {
      if (!skipping) {
        out.push("  ...")
        skipping = true
      }
      continue
    }
    skipping = false
    const op = ops[idx]
    const prefix = op.kind === "del" ? "- " : op.kind === "add" ? "+ " : "  "
    out.push(`${prefix}${op.line}`)
  }
  if (truncated) {
    out.push("... (diff truncated)")
  }
  return out.join("\n")
}

const computeValueDiff = (
  expected: unknown,
  actual: unknown,
  strict = false
): string | undefined => {
  if (strict && Equal.equals(actual, expected)) {
    return "Values are structurally equal (different references); use Assert.equal for deep equality"
  }
  if (Predicate.isString(expected) && Predicate.isString(actual)) {
    if (!expected.includes("\n") && !actual.includes("\n")) return undefined
    return formatLineDiff(expected.split("\n"), actual.split("\n"))
  }
  const expText = formatValue(expected)
  const actText = formatValue(actual)
  if (expText === actText) return undefined
  if (!expText.includes("\n") && !actText.includes("\n")) return undefined
  return formatLineDiff(expText.split("\n"), actText.split("\n"))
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

const runCheck = <A, R = never>(
  operator: string,
  label: string | undefined,
  fn: () => Effect.Effect<A, AssertionFailure, R>
): Effect.Effect<A, AssertionFailure, R> =>
  Effect.flatMap(
    Runtime.recordCheckEffect(label !== undefined ? `${operator}(${label})` : operator),
    fn
  )

const checkBool = (
  fn: globalThis.Function,
  operator: string,
  ok: boolean,
  label: string | undefined,
  expected: () => string,
  actual: () => string,
  diff?: () => string | undefined
): Effect.Effect<void, AssertionFailure> => {
  const site = Runtime.callSite(fn)
  return runCheck(operator, label, () => {
    if (ok) return Effect.void
    const computedDiff = diff?.()
    return Effect.fail(
      makeFailure(site, {
        operator,
        label,
        expected: expected(),
        actual: actual(),
        ...(computedDiff !== undefined ? { diff: computedDiff } : {})
      })
    )
  })
}

const assertExitFails = <A, E>(
  site: Error,
  operator: string,
  exit: Exit.Exit<A, E>,
  label: string | undefined
): Effect.Effect<E, AssertionFailure> => {
  if (Exit.isSuccess(exit)) {
    return Effect.fail(
      makeFailure(site, {
        operator,
        label,
        expected: "typed Failure",
        actual: `Success(${formatValue(exit.value)})`
      })
    )
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return Effect.failCause(exit.cause as Cause.Cause<never>)
  }
  const failOpt = Cause.findErrorOption(exit.cause)
  if (Option.isNone(failOpt)) {
    return Effect.fail(
      makeFailure(site, {
        operator,
        label,
        expected: "typed Failure",
        actual: `non-typed Cause: ${Cause.pretty(exit.cause)}`
      })
    )
  }
  return Effect.succeed(failOpt.value)
}

const assertExitFailsWithTag = <A, E, const Tag extends Types.Tags<E>>(
  site: Error,
  operator: string,
  exit: Exit.Exit<A, E>,
  tag: Tag,
  label: string | undefined
): Effect.Effect<Types.ExtractTag<E, Tag>, AssertionFailure> => {
  if (Exit.isSuccess(exit)) {
    return Effect.fail(
      makeFailure(site, {
        operator,
        label,
        expected: `Failure(${tag})`,
        actual: `Success(${formatValue(exit.value)})`
      })
    )
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return Effect.failCause(exit.cause as Cause.Cause<never>)
  }
  const failOpt = Cause.findErrorOption(exit.cause)
  if (Option.isNone(failOpt)) {
    return Effect.fail(
      makeFailure(site, {
        operator,
        label,
        expected: `Failure(${tag})`,
        actual: `non-typed Cause: ${Cause.pretty(exit.cause)}`
      })
    )
  }
  const err = failOpt.value
  if (!Predicate.hasProperty(err, "_tag") || err._tag !== tag) {
    const actualTag = Predicate.hasProperty(err, "_tag") && Predicate.isString(err._tag)
      ? `Failure(${err._tag})`
      : "untagged Failure"
    return Effect.fail(
      makeFailure(site, {
        operator,
        label,
        expected: `Failure(${tag})`,
        actual: `${actualTag}: ${formatValue(err)}`
      })
    )
  }
  return Effect.succeed(err as Types.ExtractTag<E, Tag>)
}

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(
    strictEqual,
    "Assert.strictEqual",
    Object.is(actual, expected),
    label,
    () => formatValue(expected),
    () => formatValue(actual),
    () => computeValueDiff(expected, actual, true)
  )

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(
    equal,
    "Assert.equal",
    Equal.equals(actual, expected),
    label,
    () => formatValue(expected),
    () => formatValue(actual),
    () => computeValueDiff(expected, actual, false)
  )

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(
    notEqual,
    "Assert.notEqual",
    !Equal.equals(actual, unexpected),
    label,
    () => `not equal to ${formatValue(unexpected)}`,
    () => formatValue(actual)
  )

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
    if (eq(actual, expected)) return Effect.void
    const computedDiff = computeValueDiff(expected, actual, false)
    return Effect.fail(
      makeFailure(site, {
        operator: "Assert.schemaEqual",
        label,
        expected: formatValue(expected),
        actual: formatValue(actual),
        ...(computedDiff !== undefined ? { diff: computedDiff } : {})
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
  return runCheck("Assert.decodes", label, () =>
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
    ))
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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(isTrue, "Assert.isTrue", value === true, label, () => "true", () => String(value))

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(isFalse, "Assert.isFalse", value === false, label, () => "false", () => String(value))

/**
 * Asserts `value !== undefined` and narrows its return type.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isDefined = <A>(
  value: A,
  label?: string | undefined
): Effect.Effect<Exclude<A, undefined>, AssertionFailure> => {
  const site = Runtime.callSite(isDefined)
  return runCheck("Assert.isDefined", label, () =>
    value !== undefined
      ? Effect.succeed(value as Exclude<A, undefined>)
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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(isUndefined, "Assert.isUndefined", value === undefined, label, () => "undefined", () => formatValue(value))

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(isNull, "Assert.isNull", value === null, label, () => "null", () => formatValue(value))

/**
 * Asserts `value !== null` and narrows its return type.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isNotNull = <A>(
  value: A,
  label?: string | undefined
): Effect.Effect<Exclude<A, null>, AssertionFailure> => {
  const site = Runtime.callSite(isNotNull)
  return runCheck("Assert.isNotNull", label, () =>
    value !== null
      ? Effect.succeed(value as Exclude<A, null>)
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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(gt, "Assert.gt", actual > threshold, label, () => `> ${threshold}`, () => String(actual))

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(gte, "Assert.gte", actual >= threshold, label, () => `>= ${threshold}`, () => String(actual))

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(lt, "Assert.lt", actual < threshold, label, () => `< ${threshold}`, () => String(actual))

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(lte, "Assert.lte", actual <= threshold, label, () => `<= ${threshold}`, () => String(actual))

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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(
    includes,
    "Assert.includes",
    Predicate.isString(haystack)
      ? haystack.includes(String(needle))
      : haystack.some((item) => Equal.equals(item, needle)),
    label,
    () => `to include ${formatValue(needle)}`,
    () => formatValue(haystack)
  )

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
  const safe = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""))
  return checkBool(
    matches,
    "Assert.matches",
    safe.test(actual),
    label,
    () => `string matching ${String(pattern)}`,
    () => formatValue(actual)
  )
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
): Effect.Effect<void, AssertionFailure> =>
  checkBool(
    isNone,
    "Assert.isNone",
    Option.isNone(option),
    label,
    () => "None",
    () => (Option.isSome(option) ? `Some(${formatValue(option.value)})` : "None")
  )

const dualWithCallSite = <Fn>(
  isDataFirst: (args: IArguments) => boolean,
  body: (site: Error, ...args: ReadonlyArray<any>) => any
): Fn =>
  function dualFn(): unknown {
    const site = Runtime.callSite(dualFn)
    if (isDataFirst(arguments)) {
      return body(site, ...Array.prototype.slice.call(arguments))
    }
    const rest = Array.prototype.slice.call(arguments)
    return (self: unknown) => body(site, self, ...rest)
  } as unknown as Fn

/**
 * Asserts an `Exit` succeeded and returns its value.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const succeeds: {
  (label?: string | undefined): <A, E>(exit: Exit.Exit<A, E>) => Effect.Effect<A, AssertionFailure>
  <A, E>(exit: Exit.Exit<A, E>, label?: string | undefined): Effect.Effect<A, AssertionFailure>
} = dualWithCallSite(
  (args) => Exit.isExit(args[0]),
  <A, E>(site: Error, exit: Exit.Exit<A, E>, label?: string | undefined): Effect.Effect<A, AssertionFailure> =>
    runCheck("Assert.succeeds", label, () =>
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
)

/**
 * Asserts an `Exit` failed with a typed error (rejecting successes and defects,
 * preserving interruption) and returns `E`.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const fails: {
  (label?: string | undefined): <A, E>(exit: Exit.Exit<A, E>) => Effect.Effect<E, AssertionFailure>
  <A, E>(exit: Exit.Exit<A, E>, label?: string | undefined): Effect.Effect<E, AssertionFailure>
} = dualWithCallSite(
  (args) => Exit.isExit(args[0]),
  <A, E>(site: Error, exit: Exit.Exit<A, E>, label?: string | undefined): Effect.Effect<E, AssertionFailure> =>
    runCheck("Assert.fails", label, () => assertExitFails(site, "Assert.fails", exit, label))
)

/**
 * Asserts an `Exit` failed with a tagged error matching `tag` (supporting mixed
 * tagged/untagged error unions) and narrows the returned error type.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const failsWithTag: {
  <const Tag extends string>(
    tag: Tag,
    label?: string | undefined
  ): <A, E>(
    exit:
      & Exit.Exit<A, E>
      & ([Tag] extends [Types.Tags<Types.NoInfer<E>>] ? unknown
        : { readonly __tagError: `Tag '${Tag}' is not present in error union` })
  ) => Effect.Effect<Types.ExtractTag<E, Tag>, AssertionFailure>
  <A, E, const Tag extends Types.Tags<E>>(
    exit: Exit.Exit<A, E>,
    tag: Tag,
    label?: string | undefined
  ): Effect.Effect<Types.ExtractTag<E, Tag>, AssertionFailure>
} = dualWithCallSite(
  (args) => Exit.isExit(args[0]),
  (
    site: Error,
    exit: Exit.Exit<unknown, unknown>,
    tag: string,
    label?: string | undefined
  ): Effect.Effect<unknown, AssertionFailure> =>
    runCheck(
      "Assert.failsWithTag",
      label,
      () => assertExitFailsWithTag(site, "Assert.failsWithTag", exit, tag as never, label)
    )
)

/**
 * Runs `effect`, asserting that it fails in the typed error channel `E` (rejecting
 * successes and defects, preserving interruption), and returns `E`.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const effectFails: {
  (label?: string | undefined): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<E, AssertionFailure, R>
  <A, E, R>(effect: Effect.Effect<A, E, R>, label?: string | undefined): Effect.Effect<E, AssertionFailure, R>
} = dualWithCallSite(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    site: Error,
    effect: Effect.Effect<A, E, R>,
    label?: string | undefined
  ): Effect.Effect<E, AssertionFailure, R> =>
    Effect.flatMap(
      Effect.exit(effect),
      (exit) => runCheck("Assert.effectFails", label, () => assertExitFails(site, "Assert.effectFails", exit, label))
    )
)

/**
 * Runs `effect`, asserting that it fails with a tagged error matching `tag`
 * (supporting mixed tagged/untagged error unions, preserving interruption),
 * and returns the narrowed error.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const effectFailsWithTag: {
  <const Tag extends string>(
    tag: Tag,
    label?: string | undefined
  ): <A, E, R>(
    effect:
      & Effect.Effect<A, E, R>
      & ([Tag] extends [Types.Tags<Types.NoInfer<E>>] ? unknown
        : { readonly __tagError: `Tag '${Tag}' is not present in error union` })
  ) => Effect.Effect<Types.ExtractTag<E, Tag>, AssertionFailure, R>
  <A, E, R, const Tag extends Types.Tags<E>>(
    effect: Effect.Effect<A, E, R>,
    tag: Tag,
    label?: string | undefined
  ): Effect.Effect<Types.ExtractTag<E, Tag>, AssertionFailure, R>
} = dualWithCallSite(
  (args) => Effect.isEffect(args[0]),
  (
    site: Error,
    effect: Effect.Effect<unknown, unknown, unknown>,
    tag: string,
    label?: string | undefined
  ): Effect.Effect<unknown, AssertionFailure, unknown> =>
    Effect.flatMap(
      Effect.exit(effect),
      (exit) =>
        runCheck(
          "Assert.effectFailsWithTag",
          label ?? tag,
          () => assertExitFailsWithTag(site, "Assert.effectFailsWithTag", exit, tag as never, label)
        )
    )
)

/**
 * Runs `effect`, asserting that it terminates with a defect (`Cause.Die`) rather
 * than succeeding, failing in `E`, or being interrupted.
 *
 * @stability experimental
 * @category effect
 * @since 0.1.0
 */
export const dies: {
  (label?: string | undefined): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<unknown, AssertionFailure, R>
  <A, E, R>(effect: Effect.Effect<A, E, R>, label?: string | undefined): Effect.Effect<unknown, AssertionFailure, R>
} = dualWithCallSite(
  (args) => Effect.isEffect(args[0]),
  <A, E, R>(
    site: Error,
    effect: Effect.Effect<A, E, R>,
    label?: string | undefined
  ): Effect.Effect<unknown, AssertionFailure, R> =>
    Effect.flatMap(Effect.exit(effect), (exit) =>
      runCheck("Assert.dies", label, () => {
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
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.failCause(exit.cause as Cause.Cause<never>)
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
      }))
)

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
    yield* Runtime.recordCheckEffect("Assert.all")
    const failures: Array<string> = []
    for (let i = 0; i < effects.length; i++) {
      const exit = yield* Effect.exit(effects[i])
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return yield* Effect.failCause(exit.cause as Cause.Cause<never>)
        }
        const failOpt = Cause.findErrorOption(exit.cause)
        if (Option.isSome(failOpt)) {
          const err = failOpt.value
          failures.push(isAssertionFailure(err) ? err.message : Runtime.formatUnknown(err))
        } else {
          const defect = Cause.findDefect(exit.cause)
          const detail = Result.isSuccess(defect)
            ? Runtime.formatUnknown(defect.success)
            : Cause.pretty(exit.cause)
          failures.push(`[defect] ${detail}`)
        }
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
