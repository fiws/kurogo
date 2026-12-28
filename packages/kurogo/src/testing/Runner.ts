/**
 * Typed test planner and Effect v4 runner entrypoints for `kurogo/testing`.
 *
 * Compiles explicit specs (`Runner.plan({ specs })`) into a typed
 * {@link RunPlan} whose remaining platform requirements (such as
 * `NodeServices.layer` or `Socket.layerWebSocketConstructorGlobal`) flow
 * directly into {@link run}, {@link stream}, and {@link runCli}.
 *
 * **Example** (Multi-browser plan with `Spec.matrix`, `Runner.plan`, and `Runner.runCli`)
 *
 * ```ts
 * import { NodeRuntime, NodeServices } from "@effect/platform-node"
 * import { Effect } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Play, PlayFixture, Runner, Spec } from "kurogo/testing"
 *
 * const homepageSpec = Spec.suite("homepage", [
 *   Spec.test("shows title", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect.title("Shop")
 *     }))
 * ]).pipe(
 *   Spec.provide(PlayFixture.open({ url: "http://127.0.0.1:3000" })),
 *   Spec.matrix(
 *     {
 *       chromium: PlayFixture.chromium(),
 *       firefox: PlayFixture.firefox()
 *     },
 *     { tagPrefix: "browser" }
 *   )
 * )
 *
 * const plan = Runner.plan({
 *   specs: homepageSpec,
 *   defaultTimeout: "15 seconds"
 * })
 *
 * const main = Runner.runCli(plan).pipe(
 *   Effect.provide(NodeServices.layer),
 *   Effect.provide(Socket.layerWebSocketConstructorGlobal),
 *   Effect.asVoid
 * )
 *
 * void NodeRuntime
 * void main
 * ```
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Console from "effect/Console"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Inspectable from "effect/Inspectable"
import type * as Layer from "effect/Layer"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type * as Types from "effect/Types"
import * as Ast from "./internal/ast.ts"
import * as Engine from "./internal/engine.ts"
import * as Planner from "./internal/planner.ts"
import type * as PlayFixture from "./PlayFixture.ts"
import * as Reporter from "./Reporter.ts"
import type * as Spec from "./Spec.ts"

/**
 * Runtime type identifier for {@link RunPlan} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const RunPlanTypeId = "~kurogo/testing/Runner/RunPlan" as const

/**
 * Compiled, type-checked test execution plan returned by {@link plan}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RunPlan<out RPlatform = never> extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [RunPlanTypeId]: {
    readonly _RPlatform: Types.Covariant<RPlatform>
  }
}

/**
 * Returns whether `u` is a {@link RunPlan}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isRunPlan = (u: unknown): u is RunPlan<unknown> => Predicate.hasProperty(u, RunPlanTypeId)

const RunPlanRegistry = new WeakMap<RunPlan<unknown>, Planner.RunPlanInternal>()

const RunPlanProto = {
  [RunPlanTypeId]: {
    _RPlatform: (_: never) => _
  },
  ...Inspectable.BaseProto,
  toJSON(this: RunPlan<unknown>) {
    const internal = RunPlanRegistry.get(this)
    return {
      _id: "kurogo/testing/Runner/RunPlan",
      specs: internal?.specs.length ?? 0
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const getPlanInternal = (runPlan: RunPlan<unknown>): Planner.RunPlanInternal => {
  const internal = RunPlanRegistry.get(runPlan)
  if (internal === undefined) {
    throw new TypeError("Expected a RunPlan created by Runner.plan")
  }
  return internal
}

/**
 * Runtime options accepted by {@link run}, {@link stream}, {@link list}, and
 * {@link runCli}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RunOptions {
  /** Case-insensitive substring filter(s) matched against `"Suite > Test"` (OR when multiple). */
  readonly filter?: string | ReadonlyArray<string> | undefined
  /** Only execute tests carrying this tag (OR when multiple). */
  readonly tag?: string | ReadonlyArray<string> | undefined
  /** Deterministic seed forwarded to `Spec.prop` property tests. */
  readonly seed?: number | undefined
  /** Replay token from a previous `PropertyFalsified` failure, forwarded to `Spec.prop`. */
  readonly replay?: string | undefined
  /** Reject runs containing `Spec.only` before building any fixture (recommended in CI). */
  readonly forbidOnly?: boolean | undefined
  /** Stop scheduling new tests after the first failed or blocked test. */
  readonly bail?: boolean | undefined
  /** Directory path where failure screenshots, DOM snapshots, and diagnostics are written. */
  readonly artifactsDir?: string | undefined
  /** Maximum concurrent tests (overrides plan default). */
  readonly concurrency?: number | undefined
}

/**
 * Parsed CLI flags returned by {@link parseArgs}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CliOptions extends RunOptions {
  /** Emit machine-readable JSON output (`RunReport` or `ListReport`). */
  readonly json: boolean
  /** Print CLI usage help and exit without running tests. */
  readonly help?: boolean | undefined
  /** List matched tests without building fixtures or running tests. */
  readonly list?: boolean | undefined
  /** Unknown or malformed CLI arguments (surfaced as `PreRunViolation` by {@link runCli}). */
  readonly errors: ReadonlyArray<string>
}

/**
 * Metadata for a single matched test returned by {@link list}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ListedTest = Schema.Struct({
  id: Schema.String,
  path: Schema.Array(Schema.String),
  name: Schema.String,
  tags: Schema.Array(Schema.String),
  site: Schema.String,
  skipped: Schema.Boolean,
  skipReason: Schema.optional(Schema.String)
})

/**
 * Type of {@link ListedTest}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ListedTest = typeof ListedTest.Type

/**
 * Structured dry-run test inventory returned by {@link list} without building
 * fixtures or executing tests.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ListReport = Schema.Struct({
  total: Schema.Int,
  skipped: Schema.Int,
  preRunFailures: Schema.Array(Reporter.TestFailure),
  tests: Schema.Array(ListedTest)
})

/**
 * Type of {@link ListReport}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ListReport = typeof ListReport.Type

/**
 * Accepted `specs` input for {@link plan}: either a single {@link Spec.Spec}
 * or an array of specs.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type PlanSpecsInput = Spec.Spec.Any | ReadonlyArray<Spec.Spec.Any>

type PlanSpecsRequirements<S extends PlanSpecsInput> = S extends ReadonlyArray<Spec.Spec.Any>
  ? Spec.Spec.Requirements<S[number]>
  : S extends Spec.Spec.Any ? Spec.Spec.Requirements<S>
  : never

/**
 * Compiles one or more {@link Spec.Spec}s into a typed {@link RunPlan}.
 *
 * Any remaining Effect service requirements `R` on `specs` (such as
 * `NodeServices` or `Socket.WebSocketConstructor` required by browser or server
 * fixtures) are preserved in `RunPlan<RPlatform>` and provided once when
 * running via {@link run}, {@link stream}, or {@link runCli}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const plan = <const Specs extends PlanSpecsInput>(config: {
  readonly specs: Specs
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy?: PlayFixture.ArtifactPolicy | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly defaultTeardownTimeout?: Duration.Input | undefined
  readonly concurrency?: number | undefined
}): RunPlan<PlanSpecsRequirements<Specs>> => {
  const specList: ReadonlyArray<Spec.Spec.Any> = Array.isArray(config.specs)
    ? config.specs
    : [config.specs as Spec.Spec.Any]
  const runPlan = Object.create(RunPlanProto) as RunPlan<PlanSpecsRequirements<Specs>>
  RunPlanRegistry.set(runPlan, {
    specs: specList.map((s) => Ast.getSpecNode(s)),
    ...(config.artifactsDir !== undefined ? { artifactsDir: config.artifactsDir } : {}),
    defaultArtifactPolicy: config.defaultArtifactPolicy ?? "on-failure",
    defaultTimeout: config.defaultTimeout ?? "10 seconds",
    defaultTeardownTimeout: config.defaultTeardownTimeout ?? "15 seconds",
    defaultConcurrency: config.concurrency ?? 8
  })
  return runPlan
}

const isFlagToken = (token: string): boolean => token.startsWith("--") || /^-[A-Za-z?]/.test(token)

const collapseMulti = (values: ReadonlyArray<string>): string | ReadonlyArray<string> | undefined =>
  values.length === 0 ? undefined : values.length === 1 ? values[0] : values

/**
 * Formats CLI usage help covering all flags supported by {@link parseArgs} and
 * {@link runCli}.
 *
 * @stability experimental
 * @category cli
 * @since 0.1.0
 */
export const formatHelp = (): string =>
  [
    "Usage: <runner> [options]",
    "",
    "Options:",
    "  -f, --filter <pattern>     Case-insensitive substring filter on test path (repeatable, OR)",
    "  -t, --tag <tag>            Run only tests with tag (repeatable, OR)",
    "  -c, --concurrency <n>      Maximum concurrent tests (positive integer)",
    "      --seed <number>        Deterministic seed for Spec.prop property tests",
    "      --replay <token>       Replay token from a prior PropertyFalsified failure",
    "      --forbid-only          Fail before running if any Spec.only marker is present",
    "  -x, --bail                 Stop scheduling new tests after the first failure",
    "      --artifacts-dir <dir>  Directory where failure artifacts are written",
    "      --list                 List matched tests without building fixtures or running tests",
    "      --json                 Emit machine-readable JSON output",
    "  -h, --help                 Show this help message and exit"
  ].join("\n")

/**
 * Parses standard CLI arguments (`--filter`/`-f`, `--tag`/`-t`, `--seed`,
 * `--replay`, `--forbid-only`, `--bail`/`-x`, `--json`, `--list`,
 * `--help`/`-h`, `--artifacts-dir`, `--concurrency`/`-c`), recording any
 * unknown or malformed flags in {@link CliOptions.errors}.
 *
 * @stability experimental
 * @category cli
 * @since 0.1.0
 */
export const parseArgs = (argv: ReadonlyArray<string>): CliOptions => {
  const filters: Array<string> = []
  const tags: Array<string> = []
  let seed: number | undefined = undefined
  let replay: string | undefined = undefined
  let forbidOnly = false
  let bail = false
  let json = false
  let listMode = false
  let help = false
  let artifactsDir: string | undefined = undefined
  let concurrency: number | undefined = undefined
  const errors: Array<string> = []

  const readValue = (
    index: number,
    flag: string,
    inline: string | undefined
  ): readonly [string | undefined, number] => {
    if (inline !== undefined) {
      if (inline.trim().length === 0) {
        errors.push(`Missing value for CLI flag "${flag}"`)
        return [undefined, index]
      }
      return [inline, index]
    }
    const next = argv[index + 1]
    if (next !== undefined && !isFlagToken(next)) {
      if (next.trim().length === 0) {
        errors.push(`Missing value for CLI flag "${flag}"`)
        return [undefined, index + 1]
      }
      return [next, index + 1]
    }
    errors.push(`Missing value for CLI flag "${flag}"`)
    return [undefined, index]
  }

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    const eqIdx = raw.indexOf("=")
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw
    const inline = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined

    switch (flag) {
      case "--filter":
      case "-f": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) filters.push(val)
        i = next
        break
      }
      case "--tag":
      case "-t": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) tags.push(val)
        i = next
        break
      }
      case "--seed": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) {
          const parsed = Number(val)
          if (val.trim().length > 0 && Number.isFinite(parsed)) {
            seed = parsed
          } else {
            errors.push(`Invalid --seed value: "${val}" (expected finite number)`)
          }
        }
        i = next
        break
      }
      case "--replay": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) replay = val
        i = next
        break
      }
      case "--artifacts-dir": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) artifactsDir = val
        i = next
        break
      }
      case "--concurrency":
      case "-c": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) {
          const parsed = Number(val)
          if (val.trim().length > 0 && Number.isInteger(parsed) && parsed > 0) {
            concurrency = parsed
          } else {
            errors.push(`Invalid --concurrency value: "${val}" (expected positive integer)`)
          }
        }
        i = next
        break
      }
      case "--forbid-only":
        if (inline !== undefined) errors.push(`Flag "${flag}" does not accept a value`)
        forbidOnly = true
        break
      case "--bail":
      case "-x":
        if (inline !== undefined) errors.push(`Flag "${flag}" does not accept a value`)
        bail = true
        break
      case "--json":
        if (inline !== undefined) errors.push(`Flag "${flag}" does not accept a value`)
        json = true
        break
      case "--list":
        if (inline !== undefined) errors.push(`Flag "${flag}" does not accept a value`)
        listMode = true
        break
      case "--help":
      case "-h":
        if (inline !== undefined) errors.push(`Flag "${flag}" does not accept a value`)
        help = true
        break
      default:
        errors.push(`Unknown CLI argument: "${raw}"`)
        break
    }
  }

  const filter = collapseMulti(filters)
  const tag = collapseMulti(tags)

  return {
    json,
    errors,
    ...(filter !== undefined ? { filter } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(replay !== undefined ? { replay } : {}),
    ...(forbidOnly ? { forbidOnly: true } : {}),
    ...(bail ? { bail: true } : {}),
    ...(help ? { help: true } : {}),
    ...(listMode ? { list: true } : {}),
    ...(artifactsDir !== undefined ? { artifactsDir } : {}),
    ...(concurrency !== undefined ? { concurrency } : {})
  }
}

const listPlanInternal = (
  plan: Planner.RunPlanInternal,
  options: Planner.RunOptionsInternal
): ListReport => {
  const planned = Planner.planTests(plan, options)
  if (planned.preRunFailures.length > 0) {
    return {
      total: 0,
      skipped: 0,
      preRunFailures: planned.preRunFailures,
      tests: []
    }
  }
  let skipped = 0
  for (const t of planned.tests) {
    if (t.skipped) skipped += 1
  }
  return {
    total: planned.tests.length,
    skipped,
    preRunFailures: [],
    tests: planned.tests
  }
}

/**
 * Evaluates test selection and pre-run validations for a {@link RunPlan}
 * without building any fixtures or executing any tests.
 *
 * @stability experimental
 * @category execution
 * @since 0.1.0
 */
export const list = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): ListReport => listPlanInternal(getPlanInternal(runPlan), options ?? {})

/**
 * Executes a {@link RunPlan} and returns its structured {@link Reporter.RunReport},
 * streaming live events into the ambient {@link Reporter.TestReporter} service.
 *
 * @stability experimental
 * @category execution
 * @since 0.1.0
 */
export const run = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): Effect.Effect<Reporter.RunReport, never, RPlatform | Reporter.TestReporter> =>
  Effect.flatMap(Reporter.TestReporter, (reporter) =>
    Engine.executePlan<RPlatform>(
      getPlanInternal(runPlan),
      options ?? {},
      (event) => reporter.onEvent(event)
    ))

/**
 * Executes a {@link RunPlan} as a pull-based `Stream` of live
 * {@link Reporter.RunnerEvent}s backed by `Stream.callback` so early stream
 * cancellation cleanly interrupts the run and closes all scopes.
 *
 * @stability experimental
 * @category execution
 * @since 0.1.0
 */
export const stream = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): Stream.Stream<Reporter.RunnerEvent, never, RPlatform> =>
  Stream.callback<Reporter.RunnerEvent, never, RPlatform>(
    Effect.fnUntraced(function*(queue) {
      yield* Engine.executePlan<RPlatform>(
        getPlanInternal(runPlan),
        options ?? {},
        (event) => Queue.offer(queue, event).pipe(Effect.asVoid)
      )
      yield* Queue.end(queue)
    })
  )

const encodeListReportJson = Schema.encodeSync(Schema.fromJsonString(ListReport, { space: 2 }))

const formatListTerminal = (listed: ListReport): string => {
  if (listed.tests.length === 0) {
    return "No tests matched."
  }
  const lines: Array<string> = []
  for (const t of listed.tests) {
    const pathStr = t.path.join(" > ")
    const tagsPart = t.tags.length > 0 ? ` [${t.tags.join(", ")}]` : ""
    const skipPart = t.skipped ? ` (skipped${t.skipReason !== undefined ? `: ${t.skipReason}` : ""})` : ""
    lines.push(`  ${pathStr}${tagsPart}${skipPart}`)
  }
  const skippedPart = listed.skipped > 0 ? ` (${listed.skipped} skipped)` : ""
  lines.push(`Listed ${listed.total} test(s)${skippedPart}`)
  return lines.join("\n")
}

const readRuntimeArgv = (): ReadonlyArray<string> => {
  const proc = (globalThis as { readonly process?: { readonly argv?: ReadonlyArray<string> } }).process
  return proc?.argv !== undefined ? proc.argv.slice(2) : []
}

const setRuntimeExitCode = (code: number): void => {
  const proc = (globalThis as { readonly process?: { exitCode?: number } }).process
  if (proc !== undefined) {
    proc.exitCode = code
  }
}

/**
 * Executes a {@link RunPlan} as a one-shot CLI entrypoint: parses CLI flags
 * (defaults to `process.argv.slice(2)`), handles `--help`/`-h` and `--list`
 * without building fixtures or running tests, reports unknown/invalid flags
 * as `PreRunViolation`, selects {@link Reporter.json} or
 * {@link Reporter.terminal}, and sets `process.exitCode = 1` if any test
 * failed, was blocked, or triggered pre-run / teardown failures.
 *
 * @stability experimental
 * @category cli
 * @since 0.1.0
 */
export const runCli = Effect.fnUntraced(function*<RPlatform, ERep = never, RRep = never>(
  runPlan: RunPlan<RPlatform>,
  options?: {
    readonly argv?: ReadonlyArray<string> | undefined
    readonly reporter?: Layer.Layer<Reporter.TestReporter, ERep, RRep> | undefined
    readonly setExitCode?: boolean | undefined
  } | undefined
): Effect.fn.Return<Reporter.RunReport, ERep, RPlatform | RRep> {
  const cli = parseArgs(options?.argv ?? readRuntimeArgv())

  if (cli.help === true && cli.errors.length === 0) {
    yield* Console.log(formatHelp())
    return {
      passed: 0,
      flaky: 0,
      failed: 0,
      skipped: 0,
      blocked: 0,
      total: 0,
      durationMs: 0,
      preRunFailures: [],
      teardownFailures: [],
      results: []
    }
  }

  if (cli.list === true) {
    const listed = listPlanInternal(getPlanInternal(runPlan), {
      ...cli,
      ...(cli.errors.length > 0 ? { preRunErrors: cli.errors } : {})
    })
    if (cli.json) {
      yield* Console.log(encodeListReportJson(listed))
    } else if (listed.preRunFailures.length > 0) {
      yield* Console.error(
        listed.preRunFailures.map((pre) => `PRE-RUN ERROR [${pre._tag}]: ${pre.message}`).join("\n")
      )
    } else {
      yield* Console.log(formatListTerminal(listed))
    }
    if (options?.setExitCode !== false && listed.preRunFailures.length > 0) {
      setRuntimeExitCode(1)
    }
    return {
      passed: 0,
      flaky: 0,
      failed: 0,
      skipped: listed.skipped,
      blocked: 0,
      total: listed.total,
      durationMs: 0,
      ...(cli.seed !== undefined ? { seed: cli.seed } : {}),
      preRunFailures: listed.preRunFailures,
      teardownFailures: [],
      results: []
    }
  }

  const reporterLayer: Layer.Layer<Reporter.TestReporter, ERep, RRep> = options?.reporter ??
    ((cli.json ? Reporter.json : Reporter.terminal) as Layer.Layer<Reporter.TestReporter, ERep, RRep>)
  const runOpts: Planner.RunOptionsInternal = {
    ...cli,
    ...(cli.errors.length > 0 ? { preRunErrors: cli.errors } : {})
  }
  const report = yield* Effect.flatMap(Reporter.TestReporter, (reporter) =>
    Engine.executePlan<RPlatform>(
      getPlanInternal(runPlan),
      runOpts,
      (event) => reporter.onEvent(event)
    )).pipe(Effect.provide(reporterLayer))
  const hasFailure = report.failed > 0 ||
    report.blocked > 0 ||
    report.preRunFailures.length > 0 ||
    report.teardownFailures.length > 0
  if (options?.setExitCode !== false && hasFailure) {
    setRuntimeExitCode(1)
  }
  return report
})
