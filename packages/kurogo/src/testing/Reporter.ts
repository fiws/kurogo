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
 * import * as Assert from "effect/testing/Assert"
 * import { Reporter, Runner, Spec } from "kurogo/testing"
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
 *   specs: [Spec.testSync("passes", () => Assert.strictEquals(1 + 1, 2))]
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
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type * as Fixture from "./Fixture.ts"
import * as Play from "./Play.ts"

/**
 * Schema for {@link Fixture.Tier} values.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const FixtureTier = Schema.Literals(["global", "worker", "suite", "test", "attempt"])

/**
 * Type of {@link FixtureTier}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type FixtureTier = Fixture.Tier

/**
 * Execution phase in which a failure occurred.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const FailurePhase = Schema.Literals([
  "pre-run",
  "fixture-build",
  "execution",
  "invariant-check",
  "teardown",
  "fixture-teardown"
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
    _tag: Schema.tag("FixtureBuildFailure"),
    phase: Schema.Literal("fixture-build"),
    fixtureId: Schema.String,
    tier: FixtureTier,
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("BlockedByFixture"),
    phase: Schema.Literal("fixture-build"),
    fixtureId: Schema.String,
    message: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("FixtureCrashed"),
    phase: Schema.Literal("execution"),
    fixtureId: Schema.String,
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
    phase: Schema.Literals(["teardown", "fixture-teardown"]),
    fixtureId: Schema.optional(Schema.String),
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
  artifacts: Schema.Array(ArtifactRef),
  workerId: Schema.optional(Schema.Int)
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
 * Schema for live events emitted during a test run (available via
 * `Runner.stream`, {@link TestReporter}, and cross-worker IPC).
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const RunnerEvent = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("RunStarted"),
    totalTests: Schema.Int,
    workers: Schema.optional(Schema.Int)
  }),
  Schema.Struct({
    _tag: Schema.tag("FixtureBuilt"),
    fixtureId: Schema.String,
    tier: FixtureTier,
    durationMs: Schema.Number,
    branch: Schema.optional(Schema.String),
    workerId: Schema.optional(Schema.Int)
  }),
  Schema.Struct({
    _tag: Schema.tag("FixtureFailed"),
    fixtureId: Schema.String,
    failure: TestFailure,
    branch: Schema.optional(Schema.String),
    workerId: Schema.optional(Schema.Int)
  }),
  Schema.Struct({
    _tag: Schema.tag("TestStarted"),
    id: Schema.String,
    path: Schema.Array(Schema.String),
    attempt: Schema.Int,
    workerId: Schema.optional(Schema.Int)
  }),
  Schema.Struct({
    _tag: Schema.tag("TestFinished"),
    result: TestResult,
    workerId: Schema.optional(Schema.Int)
  }),
  Schema.Struct({
    _tag: Schema.tag("RunFinished"),
    report: RunReport
  })
])

/**
 * Live event emitted during a test run (available via `Runner.stream` and
 * {@link TestReporter}).
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type RunnerEvent = typeof RunnerEvent.Type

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

const formatPath = (path: ReadonlyArray<string>): string => path.join(" > ")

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
    `  FAIL ${formatPath(result.path)} (${Math.round(result.durationMs)}ms${attemptsSuffix})`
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

const formatFixtureFailureBlock = (
  fixtureId: string,
  failure: TestFailure,
  branch?: string | undefined,
  workerId?: number | undefined
): string => {
  const prefix = branch !== undefined ? `[${branch}] ` : ""
  const tierPart = failure._tag === "FixtureBuildFailure" ? ` [${failure.tier}]` : ""
  const workerPart = workerId !== undefined ? ` [w${workerId}]` : ""
  const lines: Array<string> = [
    `  FIXTURE FAIL ${prefix}${fixtureId}${tierPart}${workerPart}`,
    `    [${failure._tag} @ ${failure.phase}]`
  ]
  for (const line of failure.message.split(/\r?\n/)) {
    lines.push(`    ${line}`)
  }
  return lines.join("\n")
}

const ESC = "\u001b"
const ST = "\u001b\\"
const OSC_7501_VALUE_RE = /[^A-Za-z0-9_.,+/-]+/g

/**
 * Execution state reported via the OSC 7501 Program Status Protocol.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ProgramStatusState = "idle" | "working" | "blocked" | "done" | "error" | "clear"

/**
 * Payload fields encoded into an OSC 7501 Program Status escape sequence.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ProgramStatusPayload {
  /** Current execution state of the program. */
  readonly state: ProgramStatusState
  /** Stable machine-readable application identifier (e.g. `"kurogo/testing"`). */
  readonly app?: string | undefined
  /** Completion percentage (`0`–`100`) while `working` or `blocked`. */
  readonly progress?: number | undefined
  /** Reason the program is waiting on user input when `state` is `"blocked"`. */
  readonly kind?: "permission" | "question" | "auth" | undefined
  /** Short human-readable status message (encoded as Base64 UTF-8 on the wire). */
  readonly msg?: string | undefined
  /** Short human-readable title (encoded as Base64 UTF-8 on the wire). */
  readonly title?: string | undefined
  /** Optional hierarchical record identifier (e.g. `"build/test"`). */
  readonly id?: string | undefined
}

/**
 * Configuration options for {@link programStatus}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ProgramStatusOptions {
  /**
   * Application identifier reported in `app=...`.
   * Defaults to `"kurogo/testing"`.
   */
  readonly app?: string | undefined
  /**
   * Sink that receives raw OSC 7501 escape sequences.
   * Defaults to writing to `process.stdout` only when attached to an
   * interactive TTY (`isTTY === true`, `TERM !== "dumb"`, `NO_OSC_7501 !== "1"`).
   */
  readonly write?: ((chunk: string) => Effect.Effect<void>) | undefined
}

const sanitizeOscValue = (value: string): string => value.trim().replace(OSC_7501_VALUE_RE, "-").replace(/^-+|-+$/g, "")

/**
 * Encodes a {@link ProgramStatusPayload} into a 7-bit ST-terminated OSC 7501
 * Program Status Protocol escape sequence.
 *
 * Human-readable `msg` and `title` fields are Base64-encoded UTF-8 per the
 * protocol specification.
 *
 * @stability experimental
 * @category encoding
 * @since 0.1.0
 */
export const encodeProgramStatus = (payload: ProgramStatusPayload): string => {
  const parts: Array<string> = [`state=${payload.state}`]
  if (payload.kind !== undefined) {
    parts.push(`kind=${payload.kind}`)
  }
  if (payload.app !== undefined) {
    const app = sanitizeOscValue(payload.app)
    if (app.length > 0) parts.push(`app=${app}`)
  }
  if (payload.id !== undefined) {
    const id = sanitizeOscValue(payload.id)
    if (id.length > 0) parts.push(`id=${id}`)
  }
  if (payload.progress !== undefined && Number.isFinite(payload.progress)) {
    const clamped = Math.max(0, Math.min(100, Math.round(payload.progress)))
    parts.push(`progress=${clamped}`)
  }
  if (payload.title !== undefined && payload.title.length > 0) {
    parts.push(`title=${Base64.encode(payload.title)}`)
  }
  if (payload.msg !== undefined && payload.msg.length > 0) {
    parts.push(`msg=${Base64.encode(payload.msg)}`)
  }
  return `${ESC}]7501;${parts.join(":")}${ST}`
}

interface RuntimeProcess {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly stdout?: {
    readonly isTTY?: boolean | undefined
    readonly write?: ((chunk: string) => unknown) | undefined
  } | undefined
}

const getRuntimeProcess = (): RuntimeProcess | undefined =>
  (globalThis as { readonly process?: RuntimeProcess | undefined }).process

const defaultTtyStatusWrite = (chunk: string): Effect.Effect<void> =>
  Effect.sync(() => {
    const proc = getRuntimeProcess()
    const env = proc?.env
    if (proc?.stdout?.isTTY !== true) return
    if (env?.NO_OSC_7501 === "1" || env?.TERM === "dumb") return
    proc.stdout.write?.(chunk)
  })

const formatOscDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms"
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const secs = Math.floor(ms / 1_000)
  return `${Math.floor(secs / 60)}m ${secs % 60}s`
}

interface ProgramStatusStateRef {
  readonly started: boolean
  readonly finished: boolean
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly blocked: number
  readonly skipped: number
  readonly lastPct: number
  readonly lastFailed: number
}

/**
 * Reporter layer emitting **OSC 7501 (Program Status Protocol)** escape
 * sequences (`working` with progress, `done`, `error`, and `idle` on
 * interruption) so compatible terminals such as Rex, Tern, and Ghostty can
 * show live tab/pane status indicators without screen scraping.
 *
 * When `options.write` is omitted, sequences are only emitted when
 * `process.stdout` is an interactive TTY (and neither `NO_OSC_7501=1` nor
 * `TERM=dumb` is set).
 *
 * @stability experimental
 * @category reporters
 * @since 0.1.0
 */
export const programStatus = (
  options?: ProgramStatusOptions | undefined
): Layer.Layer<TestReporter> =>
  Layer.effect(
    TestReporter,
    Effect.gen(function*() {
      const app = options?.app ?? "kurogo/testing"
      const write = options?.write ?? defaultTtyStatusWrite

      const stateRef = yield* Ref.make<ProgramStatusStateRef>({
        started: false,
        finished: false,
        total: 0,
        passed: 0,
        failed: 0,
        blocked: 0,
        skipped: 0,
        lastPct: -1,
        lastFailed: -1
      })

      const emit = (payload: ProgramStatusPayload): Effect.Effect<void> => write(encodeProgramStatus(payload))

      yield* Effect.addFinalizer(() =>
        Effect.flatMap(Ref.get(stateRef), (s) =>
          s.started && !s.finished
            ? emit({ state: "idle", app })
            : Effect.void)
      )

      const onEvent = Effect.fnUntraced(function*(event: RunnerEvent) {
        switch (event._tag) {
          case "RunStarted": {
            yield* Ref.set(stateRef, {
              started: true,
              finished: false,
              total: event.totalTests,
              passed: 0,
              failed: 0,
              blocked: 0,
              skipped: 0,
              lastPct: 0,
              lastFailed: 0
            })
            yield* emit({
              state: "working",
              app,
              progress: 0,
              msg: event.totalTests > 0
                ? `Running ${event.totalTests} test${event.totalTests === 1 ? "" : "s"}`
                : "Running tests"
            })
            return
          }
          case "TestStarted": {
            const shouldStart = yield* Ref.modify(stateRef, (s) =>
              s.started
                ? [false, s] as const
                : [true, { ...s, started: true, lastPct: 0, lastFailed: 0 }] as const)
            if (shouldStart) {
              yield* emit({
                state: "working",
                app,
                progress: 0,
                msg: "Running tests"
              })
            }
            return
          }
          case "TestFinished": {
            const r = event.result
            const update = yield* Ref.modify(stateRef, (s) => {
              const passed = s.passed + (r.status === "passed" ? 1 : 0)
              const failed = s.failed + (r.status === "failed" ? 1 : 0)
              const blocked = s.blocked + (r.status === "blocked" ? 1 : 0)
              const skipped = s.skipped + (r.status === "skipped" ? 1 : 0)
              const done = passed + failed + blocked + skipped
              const denom = Math.max(s.total, done, 1)
              const pct = Math.round((done / denom) * 100)
              const changed = !s.started || pct !== s.lastPct || failed !== s.lastFailed
              return [
                changed ? { done, denom, pct, passed, failed, blocked } : undefined,
                {
                  ...s,
                  started: true,
                  passed,
                  failed,
                  blocked,
                  skipped,
                  lastPct: pct,
                  lastFailed: failed
                }
              ] as const
            })
            if (update !== undefined) {
              const failPart = update.failed > 0 ? `, ${update.failed} failed` : ""
              const blockedPart = update.blocked > 0 ? `, ${update.blocked} blocked` : ""
              yield* emit({
                state: "working",
                app,
                progress: update.pct,
                msg: `${update.done}/${update.denom} · ${update.passed} passed${failPart}${blockedPart}`
              })
            }
            return
          }
          case "RunFinished": {
            const rep = event.report
            yield* Ref.update(stateRef, (s) => ({ ...s, started: true, finished: true }))
            const runnerErrors = rep.preRunFailures.length + rep.teardownFailures.length
            const hasErrors = rep.failed + rep.blocked + runnerErrors > 0
            const dur = formatOscDuration(rep.durationMs)
            let msg: string
            if (rep.total === 0 && runnerErrors === 0) {
              msg = "No tests matched"
            } else if (hasErrors) {
              const parts: Array<string> = []
              if (rep.failed > 0) parts.push(`${rep.failed} failed`)
              if (rep.blocked > 0) parts.push(`${rep.blocked} blocked`)
              if (runnerErrors > 0) parts.push(`${runnerErrors} runner error${runnerErrors === 1 ? "" : "s"}`)
              if (rep.passed > 0) parts.push(`${rep.passed} passed`)
              msg = `${parts.join(", ")} (${dur})`
            } else {
              const flakyPart = rep.flaky > 0 ? ` (${rep.flaky} flaky)` : ""
              msg = `${rep.passed} passed${flakyPart} (${dur})`
            }
            yield* emit({
              state: hasErrors ? "error" : "done",
              app,
              msg
            })
            return
          }
          default:
            return
        }
      })

      return TestReporter.of({ onEvent })
    })
  )

const terminalConsole: Layer.Layer<TestReporter> = Layer.succeed(
  TestReporter,
  TestReporter.of({
    onEvent: (event) => {
      switch (event._tag) {
        case "RunStarted": {
          const workerPart = event.workers !== undefined && event.workers > 1
            ? ` across ${event.workers} workers`
            : ""
          return Console.log(`kurogo/testing: running ${event.totalTests} test(s)${workerPart}`)
        }
        case "FixtureBuilt": {
          if (event.tier !== "global" && event.tier !== "worker" && event.tier !== "suite") {
            return Effect.void
          }
          const prefix = event.branch !== undefined ? `[${event.branch}] ` : ""
          const workerPart = event.workerId !== undefined ? ` [w${event.workerId}]` : ""
          return Console.log(
            `  READY ${prefix}${event.fixtureId} [${event.tier}]${workerPart} (${Math.round(event.durationMs)}ms)`
          )
        }
        case "FixtureFailed":
          return Console.error(
            formatFixtureFailureBlock(event.fixtureId, event.failure, event.branch, event.workerId)
          )
        case "TestFinished": {
          const r = event.result
          if (r.status === "passed") {
            if (r.flaky === true) {
              const lines = [
                `  PASS ${formatPath(r.path)} (${Math.round(r.durationMs)}ms) [flaky: passed on attempt ${r.attempts}]`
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
            return Console.log(`  PASS ${formatPath(r.path)} (${Math.round(r.durationMs)}ms)`)
          }
          if (r.status === "skipped") {
            return Console.log(
              `  SKIP ${formatPath(r.path)}${r.skipReason !== undefined ? ` (${r.skipReason})` : ""}`
            )
          }
          if (r.status === "blocked") {
            const reason = r.failure !== undefined ? firstLineOf(r.failure.message) : ""
            return Console.log(
              `  BLCK ${formatPath(r.path)}${reason.length > 0 ? ` (${reason})` : ""}`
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

/**
 * Human-readable terminal reporter printing test progress, failure details,
 * captured artifacts, and a final summary via Effect `Console`, alongside
 * TTY-gated OSC 7501 Program Status sequences for terminals such as Rex,
 * Tern, and Ghostty.
 *
 * @stability experimental
 * @category reporters
 * @since 0.1.0
 */
export const terminal: Layer.Layer<TestReporter> = Layer.effect(
  TestReporter,
  Effect.gen(function*() {
    const consoleCtx = yield* Layer.build(terminalConsole)
    const statusCtx = yield* Layer.build(programStatus())
    const consoleRep = Context.get(consoleCtx, TestReporter)
    const statusRep = Context.get(statusCtx, TestReporter)
    return TestReporter.of({
      onEvent: (event) => Effect.andThen(consoleRep.onEvent(event), statusRep.onEvent(event))
    })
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
