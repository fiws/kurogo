/**
 * Structured, `Schema`-backed failure taxonomy, run reports, and pluggable
 * reporters for `kurogo/testing`.
 *
 * Every runner event, step tree, artifact reference, failure classification,
 * and final {@link RunReport} is validated by Effect `Schema` so both humans
 * ({@link terminal}) and coding agents ({@link json}) consume identical
 * structured telemetry.
 *
 * **Example** (Composing terminal output with a custom event reporter)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { Assert, Reporter, Runner, Spec } from "kurogo/testing"
 *
 * const auditReporter = Layer.succeed(
 *   Reporter.TestReporter,
 *   Reporter.TestReporter.of({
 *     onEvent: (event) =>
 *       event._tag === "TestFinished" && event.result.status === "failed"
 *         ? Effect.logWarning(`Failed: ${event.result.name}`)
 *         : Effect.void
 *   })
 * )
 *
 * const plan = Runner.plan({
 *   specs: [Spec.test("passes", () => Assert.strictEqual(1 + 1, 2))]
 * })
 *
 * const program = Runner.run(plan).pipe(
 *   Effect.provide(Reporter.composite(Reporter.terminal, auditReporter))
 * )
 *
 * void program
 * ```
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type * as Harness from "./Harness.ts"
import * as Play from "./Play.ts"

/**
 * Execution phase in which a failure occurred.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const FailurePhase = Schema.Literals([
  "pre-run",
  "harness-build",
  "execution",
  "invariant-check",
  "teardown",
  "harness-teardown"
])

/**
 * Type of {@link FailurePhase}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FailurePhase = typeof FailurePhase.Type

/**
 * Structured artifact reference recorded on a test attempt.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ArtifactRef = Schema.Struct({
  name: Schema.String,
  mediaType: Schema.String,
  path: Schema.optional(Schema.String),
  bytes: Schema.Int
})

/**
 * Type of {@link ArtifactRef}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ArtifactRef = typeof ArtifactRef.Type

/**
 * Hierarchical step entry streamed from `Spec.step` and `Play`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface StepNode {
  readonly kind: "step" | "play"
  readonly label: string
  readonly status: "passed" | "failed" | "interrupted"
  readonly durationMs: number
  readonly callSite?: string | undefined
  readonly children: ReadonlyArray<StepNode>
}

/**
 * Schema for {@link StepNode}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const StepNode: Schema.Codec<StepNode> = Schema.Struct({
  kind: Schema.Literals(["step", "play"]),
  label: Schema.String,
  status: Schema.Literals(["passed", "failed", "interrupted"]),
  durationMs: Schema.Number,
  callSite: Schema.optional(Schema.String),
  children: Schema.Array(Schema.suspend((): Schema.Codec<StepNode> => StepNode))
})

/**
 * Disjoint runtime invariant violation reasons enforced by the runner kernel.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const InvariantReason = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("VacuousTest"),
    testName: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("UnawaitedOperation"),
    operations: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["play-step"]),
        label: Schema.String,
        callSite: Schema.String
      })
    )
  }),
  Schema.Struct({
    _tag: Schema.tag("LeakedFiber"),
    fibers: Schema.Array(
      Schema.Struct({
        fiberId: Schema.String,
        blockedOn: Schema.String
      })
    )
  }),
  Schema.Struct({
    _tag: Schema.tag("ClockDeadlock"),
    pendingSleepsMs: Schema.Array(Schema.Number),
    blockedFibers: Schema.Array(Schema.String)
  }),
  Schema.Struct({
    _tag: Schema.tag("LiveWaitInVirtualClock"),
    fiberId: Schema.String
  })
])

/**
 * Type of {@link InvariantReason}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type InvariantReason = typeof InvariantReason.Type

/**
 * Disjoint, machine-readable test failure classification.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const TestFailure = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("PreRunViolation"),
    phase: Schema.Literal("pre-run"),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("HarnessBuildFailure"),
    phase: Schema.Literal("harness-build"),
    harnessId: Schema.String,
    tier: Schema.Literals(["run", "suite", "test", "attempt"]),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("BlockedByHarness"),
    phase: Schema.Literal("harness-build"),
    harnessId: Schema.String,
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("HarnessCrashed"),
    phase: Schema.Literal("execution"),
    harnessId: Schema.String,
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("AssertionFailure"),
    phase: FailurePhase,
    operator: Schema.String,
    label: Schema.optional(Schema.String),
    expected: Schema.String,
    actual: Schema.String,
    diff: Schema.optional(Schema.String),
    callSite: Schema.optional(Schema.String),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("PlayStepFailure"),
    phase: FailurePhase,
    stepIndex: Schema.Int,
    stepLabel: Schema.String,
    transcript: Schema.Array(Play.StepRecord),
    pendingRequests: Schema.Array(Schema.String),
    pageErrors: Schema.Array(Schema.String),
    consoleErrors: Schema.Array(Schema.String),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("PropertyFalsified"),
    phase: Schema.Literal("execution"),
    runs: Schema.Int,
    shrinks: Schema.Int,
    replay: Schema.optional(Schema.String),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("UnexpectedDomainError"),
    phase: FailurePhase,
    tag: Schema.optional(Schema.String),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("DefectFailure"),
    phase: FailurePhase,
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("TimeoutFailure"),
    phase: FailurePhase,
    budgetMs: Schema.Number,
    activeStep: Schema.optional(Schema.String),
    liveFibers: Schema.Array(Schema.String),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("InvariantViolation"),
    phase: Schema.Literal("invariant-check"),
    reasons: Schema.Array(InvariantReason),
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("TeardownFailure"),
    phase: Schema.Literals(["teardown", "harness-teardown"]),
    harnessId: Schema.optional(Schema.String),
    timedOut: Schema.Boolean,
    message: Schema.String
  })
])

/**
 * Type of {@link TestFailure}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type TestFailure = typeof TestFailure.Type

/**
 * Recorded summary of an earlier failed attempt before a retry.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const FailedAttempt = Schema.Struct({
  attempt: Schema.Int,
  durationMs: Schema.Number,
  failure: TestFailure,
  steps: Schema.Array(StepNode),
  artifacts: Schema.Array(ArtifactRef)
})

/**
 * Type of {@link FailedAttempt}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FailedAttempt = typeof FailedAttempt.Type

/**
 * Result of executing a single test (including retry attempt count, flake
 * status, prior failed attempts, steps, and captured artifacts).
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const TestResult = Schema.Struct({
  id: Schema.String,
  profile: Schema.String,
  path: Schema.Array(Schema.String),
  name: Schema.String,
  tags: Schema.Array(Schema.String),
  site: Schema.String,
  status: Schema.Literals(["passed", "failed", "skipped", "blocked"]),
  attempts: Schema.Int,
  flaky: Schema.optional(Schema.Boolean),
  durationMs: Schema.Number,
  assertionCount: Schema.Int,
  zeroAssertionsReason: Schema.optional(Schema.String),
  skipReason: Schema.optional(Schema.String),
  failure: Schema.optional(TestFailure),
  priorFailures: Schema.optional(Schema.Array(FailedAttempt)),
  steps: Schema.Array(StepNode),
  artifacts: Schema.Array(ArtifactRef)
})

/**
 * Type of {@link TestResult}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type TestResult = typeof TestResult.Type

/**
 * Final structured report produced by `Runner.run` and `Runner.runCli`.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const RunReport = Schema.Struct({
  passed: Schema.Int,
  flaky: Schema.Int,
  failed: Schema.Int,
  skipped: Schema.Int,
  blocked: Schema.Int,
  total: Schema.Int,
  durationMs: Schema.Number,
  seed: Schema.optional(Schema.Number),
  preRunFailures: Schema.Array(TestFailure),
  teardownFailures: Schema.Array(TestFailure),
  results: Schema.Array(TestResult)
})

/**
 * Type of {@link RunReport}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type RunReport = typeof RunReport.Type

/**
 * Live event emitted during a test run (available via `Runner.stream` and
 * {@link TestReporter}).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type RunnerEvent =
  | { readonly _tag: "RunStarted"; readonly totalTests: number; readonly profiles: ReadonlyArray<string> }
  | {
    readonly _tag: "HarnessBuilt"
    readonly profile: string
    readonly harnessId: string
    readonly tier: Harness.Tier
    readonly durationMs: number
  }
  | {
    readonly _tag: "HarnessFailed"
    readonly profile: string
    readonly harnessId: string
    readonly failure: TestFailure
  }
  | {
    readonly _tag: "TestStarted"
    readonly id: string
    readonly profile: string
    readonly path: ReadonlyArray<string>
    readonly attempt: number
  }
  | { readonly _tag: "TestFinished"; readonly result: TestResult }
  | { readonly _tag: "RunFinished"; readonly report: RunReport }

/**
 * Pluggable reporter service receiving live {@link RunnerEvent}s.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export class TestReporter extends Context.Service<TestReporter, {
  readonly onEvent: (event: RunnerEvent) => Effect.Effect<void>
}>()("kurogo/testing/TestReporter") {}

const formatPath = (profile: string, path: ReadonlyArray<string>): string =>
  profile === "default" ? path.join(" > ") : `[${profile}] ${path.join(" > ")}`

const MAX_STEP_LINES = 24
const MAX_LIST_ITEMS = 10

const appendStepTree = (
  steps: ReadonlyArray<StepNode>,
  depth: number,
  out: Array<string>
): void => {
  for (const step of steps) {
    if (out.length >= MAX_STEP_LINES) return
    const icon = step.status === "passed" ? "✓" : step.status === "interrupted" ? "⊘" : "✗"
    const indent = "  ".repeat(depth)
    const loc = step.status !== "passed" && step.callSite !== undefined ? ` @ ${step.callSite}` : ""
    out.push(`${indent}${icon} ${step.label} (${Math.round(step.durationMs)}ms)${loc}`)
    if (step.children.length > 0) {
      appendStepTree(step.children, depth + 1, out)
    }
  }
}

const appendCappedList = (
  lines: Array<string>,
  heading: string,
  items: ReadonlyArray<string>
): void => {
  lines.push(`    ${heading} (${items.length}):`)
  const visible = items.slice(0, MAX_LIST_ITEMS)
  for (const item of visible) {
    lines.push(`      - ${item}`)
  }
  if (items.length > MAX_LIST_ITEMS) {
    lines.push(`      ... (+${items.length - MAX_LIST_ITEMS} more)`)
  }
}

const formatFailureBlock = (result: TestResult): string => {
  const attemptsSuffix = result.attempts > 1 ? `, ${result.attempts} attempts` : ""
  const lines: Array<string> = [
    `  FAIL ${formatPath(result.profile, result.path)} (${Math.round(result.durationMs)}ms${attemptsSuffix})`
  ]
  const failure = result.failure
  if (failure !== undefined) {
    lines.push(`    [${failure._tag} @ ${failure.phase}]`)
    if (
      failure._tag === "AssertionFailure" &&
      failure.callSite !== undefined &&
      !failure.message.includes(failure.callSite)
    ) {
      lines.push(`    At: ${failure.callSite}`)
    } else if (result.site.length > 0 && !failure.message.includes(result.site)) {
      lines.push(`    Test: ${result.site}`)
    }
    for (const line of failure.message.split("\n")) {
      lines.push(`    ${line}`)
    }

    switch (failure._tag) {
      case "AssertionFailure": {
        if (failure.diff !== undefined && failure.diff.length > 0 && !failure.message.includes(failure.diff)) {
          lines.push("    Diff:")
          for (const line of failure.diff.split("\n")) {
            lines.push(`      ${line}`)
          }
        }
        break
      }
      case "PlayStepFailure": {
        if (failure.pendingRequests.length > 0 && !failure.message.includes("Pending held requests:")) {
          appendCappedList(lines, "Pending requests", failure.pendingRequests)
        }
        if (failure.pageErrors.length > 0 && !failure.message.includes("Uncaught page errors:")) {
          appendCappedList(lines, "Page errors", failure.pageErrors)
        }
        if (failure.consoleErrors.length > 0 && !failure.message.includes("Console errors:")) {
          appendCappedList(lines, "Console errors", failure.consoleErrors)
        }
        break
      }
      case "PropertyFalsified": {
        lines.push(`    Property: ${failure.runs} run(s), ${failure.shrinks} shrink(s)`)
        if (failure.replay !== undefined && !failure.message.includes(failure.replay)) {
          lines.push(`    Replay: ${failure.replay}`)
        }
        break
      }
      case "TimeoutFailure": {
        if (failure.activeStep !== undefined && !failure.message.includes(failure.activeStep)) {
          lines.push(`    Active step: ${failure.activeStep}`)
        }
        if (failure.liveFibers.length > 0) {
          const shown = failure.liveFibers.slice(0, MAX_LIST_ITEMS).map((id) => `#${id}`).join(", ")
          const extra = failure.liveFibers.length > MAX_LIST_ITEMS
            ? ` (+${failure.liveFibers.length - MAX_LIST_ITEMS} more)`
            : ""
          lines.push(`    Live fibers (${failure.liveFibers.length}): ${shown}${extra}`)
        }
        break
      }
    }
  }

  if (result.steps.length > 0) {
    const stepLines: Array<string> = []
    appendStepTree(result.steps, 0, stepLines)
    lines.push("    Steps:")
    for (const sl of stepLines) {
      lines.push(`      ${sl}`)
    }
  }

  if (result.priorFailures !== undefined && result.priorFailures.length > 0) {
    lines.push("    Prior attempts:")
    for (const pf of result.priorFailures) {
      const firstLine = pf.failure.message.split("\n")[0] ?? pf.failure._tag
      lines.push(`      - attempt ${pf.attempt} (${Math.round(pf.durationMs)}ms): [${pf.failure._tag}] ${firstLine}`)
    }
  }

  if (result.artifacts.length > 0) {
    lines.push("    Artifacts:")
    for (const art of result.artifacts) {
      lines.push(
        `      - ${art.name} (${art.mediaType}, ${art.bytes}B)${art.path !== undefined ? `: ${art.path}` : ""}`
      )
    }
  }
  return lines.join("\n")
}

const firstLineOf = (text: string): string => text.split(/\r?\n/, 1)[0]?.trim() ?? ""

const formatHarnessFailureBlock = (
  profile: string,
  harnessId: string,
  failure: TestFailure
): string => {
  const prefix = profile === "default" ? "" : `[${profile}] `
  const tierPart = failure._tag === "HarnessBuildFailure" ? ` [${failure.tier}]` : ""
  const lines: Array<string> = [
    `  HARNESS FAIL ${prefix}${harnessId}${tierPart}`,
    `    [${failure._tag} @ ${failure.phase}]`
  ]
  for (const line of failure.message.split(/\r?\n/)) {
    lines.push(`    ${line}`)
  }
  return lines.join("\n")
}

/**
 * Human-readable terminal reporter printing test progress, failure details,
 * captured artifacts, and a final summary via Effect `Console`.
 *
 * @stability experimental
 * @category reporters
 * @since 0.1.0
 */
export const terminal: Layer.Layer<TestReporter> = Layer.succeed(
  TestReporter,
  TestReporter.of({
    onEvent: (event) => {
      switch (event._tag) {
        case "RunStarted":
          return Console.log(
            `kurogo/testing: running ${event.totalTests} test(s) across [${event.profiles.join(", ")}]`
          )
        case "HarnessBuilt": {
          if (event.tier !== "run" && event.tier !== "suite") {
            return Effect.void
          }
          const prefix = event.profile === "default" ? "" : `[${event.profile}] `
          return Console.log(
            `  READY ${prefix}${event.harnessId} [${event.tier}] (${Math.round(event.durationMs)}ms)`
          )
        }
        case "HarnessFailed":
          return Console.error(formatHarnessFailureBlock(event.profile, event.harnessId, event.failure))
        case "TestFinished": {
          const r = event.result
          if (r.status === "passed") {
            if (r.flaky === true) {
              const lines = [
                `  PASS ${formatPath(r.profile, r.path)} (${
                  Math.round(r.durationMs)
                }ms) [flaky: passed on attempt ${r.attempts}]`
              ]
              for (const pf of r.priorFailures ?? []) {
                const firstLine = firstLineOf(pf.failure.message) || pf.failure._tag
                lines.push(
                  `    Prior failure (attempt ${pf.attempt}, ${
                    Math.round(pf.durationMs)
                  }ms): [${pf.failure._tag}] ${firstLine}`
                )
              }
              return Console.log(lines.join("\n"))
            }
            return Console.log(`  PASS ${formatPath(r.profile, r.path)} (${Math.round(r.durationMs)}ms)`)
          }
          if (r.status === "skipped") {
            return Console.log(
              `  SKIP ${formatPath(r.profile, r.path)}${r.skipReason !== undefined ? ` (${r.skipReason})` : ""}`
            )
          }
          if (r.status === "blocked") {
            const reason = r.failure !== undefined ? firstLineOf(r.failure.message) : ""
            return Console.log(
              `  BLCK ${formatPath(r.profile, r.path)}${reason.length > 0 ? ` (${reason})` : ""}`
            )
          }
          return Console.error(formatFailureBlock(r))
        }
        case "RunFinished": {
          const rep = event.report
          const lines: Array<string> = []
          for (const pre of rep.preRunFailures) {
            lines.push(`PRE-RUN ERROR [${pre._tag}]: ${pre.message}`)
          }
          for (const td of rep.teardownFailures) {
            lines.push(`TEARDOWN ERROR [${td._tag}]: ${td.message}`)
          }
          if (rep.total === 0 && rep.preRunFailures.length === 0) {
            lines.push("No tests matched.")
          }
          const flakyPart = rep.flaky > 0 ? ` (${rep.flaky} flaky)` : ""
          const seedPart = rep.seed !== undefined ? `, seed=${rep.seed}` : ""
          lines.push(
            `Summary: ${rep.passed} passed${flakyPart}, ${rep.failed} failed, ${rep.blocked} blocked, ${rep.skipped} skipped (${rep.total} total) in ${
              Math.round(rep.durationMs)
            }ms${seedPart}`
          )
          return rep.failed + rep.blocked + rep.preRunFailures.length + rep.teardownFailures.length > 0
            ? Console.error(lines.join("\n"))
            : Console.log(lines.join("\n"))
        }
        default:
          return Effect.void
      }
    }
  })
)

const encodeReportJson = Schema.encodeSync(Schema.fromJsonString(RunReport, { space: 2 }))

/**
 * Machine-readable JSON reporter emitting the `Schema`-encoded {@link RunReport}
 * to stdout once the run finishes (ideal for coding agents and CI pipelines).
 *
 * @stability experimental
 * @category reporters
 * @since 0.1.0
 */
export const json: Layer.Layer<TestReporter> = Layer.succeed(
  TestReporter,
  TestReporter.of({
    onEvent: (event) =>
      event._tag === "RunFinished"
        ? Console.log(encodeReportJson(event.report))
        : Effect.void
  })
)

/**
 * No-op reporter useful for programmatic execution and testing the runner itself.
 *
 * @stability experimental
 * @category reporters
 * @since 0.1.0
 */
export const silent: Layer.Layer<TestReporter> = Layer.succeed(
  TestReporter,
  TestReporter.of({
    onEvent: () => Effect.void
  })
)

/**
 * Combines multiple {@link TestReporter} layers into a single fan-out reporter,
 * preserving any error `E` or service requirements `R` of the constituent
 * reporters.
 *
 * @stability experimental
 * @category reporters
 * @since 0.1.0
 */
export const composite = <
  const Reporters extends ReadonlyArray<Layer.Layer<TestReporter, unknown, unknown>>
>(
  ...reporters: Reporters
): Layer.Layer<
  TestReporter,
  Layer.Error<Reporters[number]>,
  Layer.Services<Reporters[number]>
> =>
  Layer.effect(
    TestReporter,
    Effect.gen(function*() {
      const built: Array<TestReporter["Service"]> = []
      for (const layer of reporters) {
        const ctx = yield* Layer.build(layer)
        built.push(Context.get(ctx, TestReporter))
      }
      return TestReporter.of({
        onEvent: (event) => Effect.forEach(built, (r) => r.onEvent(event), { discard: true })
      })
    })
  ) as Layer.Layer<
    TestReporter,
    Layer.Error<Reporters[number]>,
    Layer.Services<Reporters[number]>
  >
