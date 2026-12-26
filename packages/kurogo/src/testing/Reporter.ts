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
 * Result of executing a single test (including retry attempt count, steps, and
 * captured artifacts).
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
  durationMs: Schema.Number,
  assertionCount: Schema.Int,
  zeroAssertionsReason: Schema.optional(Schema.String),
  skipReason: Schema.optional(Schema.String),
  failure: Schema.optional(TestFailure),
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

const formatFailureBlock = (result: TestResult): string => {
  const lines: Array<string> = [
    `  FAIL ${formatPath(result.profile, result.path)} (${Math.round(result.durationMs)}ms)`
  ]
  if (result.failure !== undefined) {
    lines.push(`    [${result.failure._tag} @ ${result.failure.phase}]`)
    for (const line of result.failure.message.split("\n")) {
      lines.push(`    ${line}`)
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
        case "TestFinished": {
          const r = event.result
          if (r.status === "passed") {
            return Console.log(`  PASS ${formatPath(r.profile, r.path)} (${Math.round(r.durationMs)}ms)`)
          }
          if (r.status === "skipped") {
            return Console.log(
              `  SKIP ${formatPath(r.profile, r.path)}${r.skipReason !== undefined ? ` (${r.skipReason})` : ""}`
            )
          }
          if (r.status === "blocked") {
            return Console.log(
              `  BLCK ${formatPath(r.profile, r.path)}${r.failure !== undefined ? ` (${r.failure.message})` : ""}`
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
          lines.push(
            `Summary: ${rep.passed} passed, ${rep.failed} failed, ${rep.blocked} blocked, ${rep.skipped} skipped (${rep.total} total) in ${
              Math.round(rep.durationMs)
            }ms`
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
