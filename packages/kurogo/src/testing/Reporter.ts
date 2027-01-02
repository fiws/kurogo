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
 * @since 0.4.0
 */
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type * as Fixture from "./Fixture.ts"
import * as TestingRuntime from "./internal/runtime.ts"
import * as TerminalReporter from "./internal/terminalReporter.ts"
import * as Play from "./Play.ts"

/**
 * Schema for {@link Fixture.Tier} values.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
 */
export const FixtureTier = Schema.Literals(["global", "worker", "suite", "test", "attempt"])

/**
 * Type of {@link FixtureTier}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type FixtureTier = Fixture.Tier

/**
 * Execution phase in which a failure occurred.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type FailurePhase = typeof FailurePhase.Type

/**
 * Structured artifact reference recorded on a test attempt.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type ArtifactRef = typeof ArtifactRef.Type

/**
 * Hierarchical step entry streamed from `Spec.step` and `Play`.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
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
 * @since 0.4.0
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
 * Chronological diagnostic breadcrumb recorded via `Spec.note`.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.3
 */
export const TestNote = Schema.Struct({
  atMs: Schema.Number,
  message: Schema.String,
  data: Schema.optional(Schema.String)
})

/**
 * Type of {@link TestNote}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.3
 */
export type TestNote = typeof TestNote.Type

/**
 * Disjoint runtime invariant violation reasons enforced by the runner kernel.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type InvariantReason = typeof InvariantReason.Type

/**
 * Disjoint, machine-readable test failure classification.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type TestFailure = typeof TestFailure.Type

/**
 * Recorded summary of an earlier failed attempt before a retry.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
 */
export const FailedAttempt = Schema.Struct({
  attempt: Schema.Int,
  durationMs: Schema.Number,
  failure: TestFailure,
  steps: Schema.Array(StepNode),
  artifacts: Schema.Array(ArtifactRef),
  annotations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  notes: Schema.optional(Schema.Array(TestNote))
})

/**
 * Type of {@link FailedAttempt}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type FailedAttempt = typeof FailedAttempt.Type

/**
 * Result of executing a single test (including retry attempt count, flake
 * status, prior failed attempts, steps, and captured artifacts).
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
  annotations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  notes: Schema.optional(Schema.Array(TestNote)),
  workerId: Schema.optional(Schema.Int)
})

/**
 * Type of {@link TestResult}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type TestResult = typeof TestResult.Type

/**
 * Final structured report produced by `Runner.run` and `Runner.runCli`.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type RunReport = typeof RunReport.Type

/**
 * Schema for live events emitted during a test run (available via
 * `Runner.stream`, {@link TestReporter}, and cross-worker IPC).
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
 */
export const RunnerEvent = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("RunStarted"),
    totalTests: Schema.Int,
    workers: Schema.optional(Schema.Int),
    seed: Schema.optional(Schema.Number),
    suiteCounts: Schema.optional(Schema.Record(Schema.String, Schema.Int))
  }),
  Schema.Struct({
    _tag: Schema.tag("FixtureBuilt"),
    fixtureId: Schema.String,
    tier: FixtureTier,
    durationMs: Schema.Number,
    branch: Schema.optional(Schema.String),
    workerId: Schema.optional(Schema.Int),
    services: Schema.optional(Schema.Array(Schema.String))
  }),
  Schema.Struct({
    _tag: Schema.tag("FixtureFailed"),
    fixtureId: Schema.String,
    tier: Schema.optional(FixtureTier),
    durationMs: Schema.optional(Schema.Number),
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
 * @since 0.4.0
 */
export type RunnerEvent = typeof RunnerEvent.Type

/**
 * Raw artifact payload captured during a test attempt and delivered to
 * reporters that implement {@link TestReporter}'s optional `onArtifact` hook
 * (such as `HtmlReporter`).
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export interface CapturedArtifact {
  readonly testId: string
  readonly attempt: number
  readonly artifact: ArtifactRef
  readonly data: Uint8Array
}

/**
 * Pluggable reporter service receiving live {@link RunnerEvent}s and
 * optionally raw {@link CapturedArtifact} payloads.
 *
 * @stability experimental
 * @category services
 * @since 0.4.0
 */
export class TestReporter extends Context.Service<TestReporter, {
  /** Handles a live {@link RunnerEvent} emitted during a test run. */
  readonly onEvent: (event: RunnerEvent) => Effect.Effect<void>
  /**
   * Optional hook invoked whenever an attempt captures an artifact payload.
   * Only called when defined on the active reporter, avoiding unnecessary
   * copies or cross-worker IPC serialization for reporters that do not
   * consume raw artifact bytes.
   */
  readonly onArtifact?: ((artifact: CapturedArtifact) => Effect.Effect<void>) | undefined
}>()("kurogo/testing/TestReporter") {}

const ESC = "\u001b"
const ST = "\u001b\\"
const OSC_7501_VALUE_RE = /[^A-Za-z0-9_.,+/-]+/g

/**
 * Execution state reported via the OSC 7501 Program Status Protocol.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type ProgramStatusState = "idle" | "working" | "blocked" | "done" | "error" | "clear"

/**
 * Payload fields encoded into an OSC 7501 Program Status escape sequence.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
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
 * @since 0.4.0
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
 * @since 0.4.0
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
 * @since 0.4.0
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

/**
 * Output density mode for {@link terminalWith}.
 *
 * - `"compact"` (default): minimizes token/line volume by omitting unchanged
 *   passing suites and ready fixtures while surfacing failures, flaky tests,
 *   outcome deltas against `previousRun`, and a concise summary.
 * - `"verbose"`: emits the full progressive suite tree, ready fixtures,
 *   banner, box-framed diagnostics, and proportional meter bar.
 *
 * @stability experimental
 * @category models
 * @since 0.4.3
 */
export type TerminalVerbosity = "compact" | "verbose"

/**
 * Minimal outcome snapshot of a test from a previous run, used by
 * {@link terminalWith} in `"compact"` mode to highlight fixed, newly added,
 * regressed, and status-changed tests.
 *
 * @stability experimental
 * @category models
 * @since 0.4.3
 */
export interface PreviousTestOutcome {
  readonly status: TestResult["status"]
  readonly flaky?: boolean | undefined
  readonly failureTag?: string | undefined
  readonly assertionCount?: number | undefined
}

/**
 * Computes a stable lookup key for a test's hierarchical {@link TestResult.path}
 * across filtered, reordered, and incremental runs.
 *
 * @stability experimental
 * @category utilities
 * @since 0.4.3
 */
export const stableTestKey: (path: ReadonlyArray<string>) => string = TestingRuntime.stableTestKey

/**
 * Configuration options for {@link terminalWith}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface TerminalOptions {
  /**
   * Enable or disable ANSI colors.
   * Defaults to auto-detection (`NO_COLOR`, `FORCE_COLOR`, `TERM`, TTY/CI).
   */
  readonly color?: boolean | undefined
  /**
   * Target column width for right-aligned durations, diagnostic boxes, and the
   * summary meter bar in `"verbose"` mode. Defaults to `process.stdout.columns`
   * clamped to `76..100` (or `92` when unavailable).
   */
  readonly width?: number | undefined
  /**
   * Base working directory stripped from displayed file paths.
   * Defaults to `process.cwd()`.
   */
  readonly cwd?: string | undefined
  /**
   * Whether to emit TTY-gated OSC 7501 Program Status sequences alongside
   * terminal output. Defaults to `true`.
   */
  readonly programStatus?: boolean | undefined
  /**
   * Output density mode. Defaults to `"compact"`.
   */
  readonly verbosity?: TerminalVerbosity | undefined
  /**
   * Previous run outcomes keyed by {@link stableTestKey}, used in `"compact"`
   * mode to surface fixed, newly added, regressed, and changed tests.
   */
  readonly previousRun?:
    | ReadonlyMap<string, PreviousTestOutcome>
    | Readonly<Record<string, PreviousTestOutcome>>
    | undefined
  /**
   * When `true` in `"compact"` mode (such as explicitly filtered or file-scoped
   * runs), lists compact rows for executed passing and skipped tests not
   * already shown in delta sections. Defaults to `false`.
   */
  readonly showMatched?: boolean | undefined
}

/**
 * Configurable static terminal reporter printing compact failure-first output
 * by default (with optional outcome deltas against a previous run) or full
 * suite-grouped progress trees when `verbosity: "verbose"`, alongside optional
 * TTY-gated OSC 7501 Program Status sequences.
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.0
 */
export const terminalWith = (
  options?: TerminalOptions | undefined
): Layer.Layer<TestReporter> =>
  Layer.effect(
    TestReporter,
    Effect.gen(function*() {
      const consoleRep = yield* TerminalReporter.makeTerminalConsole(options)
      if (options?.programStatus === false) {
        return TestReporter.of(consoleRep)
      }
      const statusCtx = yield* Layer.build(programStatus())
      const statusRep = Context.get(statusCtx, TestReporter)
      return TestReporter.of({
        onEvent: (event) => Effect.andThen(consoleRep.onEvent(event), statusRep.onEvent(event))
      })
    })
  )

/**
 * Compact static terminal reporter printing failures, flaky tests, and a
 * concise summary by default (use {@link terminalWith} with
 * `verbosity: "verbose"` for full suite trees), alongside TTY-gated
 * OSC 7501 Program Status sequences for terminals such as Rex, Tern, and Ghostty.
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.0
 */
export const terminal: Layer.Layer<TestReporter> = terminalWith()

const encodeReportJson = Schema.encodeEffect(Schema.fromJsonString(RunReport))

/**
 * Machine-readable JSON reporter emitting the `Schema`-encoded {@link RunReport}
 * to stdout once the run finishes (ideal for coding agents and CI pipelines).
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.0
 */
export const json: Layer.Layer<TestReporter> = Layer.succeed(
  TestReporter,
  TestReporter.of({
    onEvent: (event) =>
      event._tag === "RunFinished"
        ? encodeReportJson(event.report).pipe(
          Effect.flatMap((encoded) => Console.log(encoded)),
          Effect.orDie
        )
        : Effect.void
  })
)

/**
 * No-op reporter useful for programmatic execution and testing the runner itself.
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.0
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
 * @since 0.4.0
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
  // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off narrows loop-built variadic Reporters tuple back to Layer.Error/Layer.Services
  Layer.effect(
    TestReporter,
    Effect.gen(function*() {
      const built: Array<TestReporter["Service"]> = []
      for (const layer of reporters) {
        const ctx = yield* Layer.build(layer)
        built.push(Context.get(ctx, TestReporter))
      }
      const artifactHandlers = built.flatMap((r) => r.onArtifact !== undefined ? [r.onArtifact] : [])
      return TestReporter.of({
        onEvent: (event) => Effect.forEach(built, (r) => r.onEvent(event), { discard: true }),
        ...(artifactHandlers.length > 0
          ? {
            onArtifact: (artifact) =>
              Effect.forEach(artifactHandlers, (handler) => handler(artifact), { discard: true })
          }
          : {})
      })
    })
  ) as Layer.Layer<
    TestReporter,
    Layer.Error<Reporters[number]>,
    Layer.Services<Reporters[number]>
  >
