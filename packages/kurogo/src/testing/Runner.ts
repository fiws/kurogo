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
 * @since 0.4.0
 */
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import type * as Socket from "effect/socket/Socket"
import type * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import type * as Terminal from "effect/Terminal"
import type * as Types from "effect/Types"
import * as Ast from "./internal/ast.ts"
import * as Engine from "./internal/engine.ts"
import * as Planner from "./internal/planner.ts"
import * as Protocol from "./internal/protocol.ts"
import type * as PlayFixture from "./PlayFixture.ts"
import * as Reporter from "./Reporter.ts"
import type * as Spec from "./Spec.ts"

/**
 * Runtime type identifier for {@link RunPlan} values.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.4.0
 */
export const RunPlanTypeId = "~kurogo/testing/Runner/RunPlan" as const

/**
 * Compiled, type-checked test execution plan returned by {@link plan}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface RunPlan<out RPlatform = never> extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [RunPlanTypeId]: {
    readonly _RPlatform: Types.Covariant<RPlatform>
  }
}

/**
 * Runtime type identifier for {@link RunnerConfig} values created via
 * {@link defineConfig}.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.4.0
 */
export const RunnerConfigTypeId = "~kurogo/testing/Runner/RunnerConfig" as const

/**
 * Standard Effect platform services provided automatically by `kurogo test`
 * (`NodeServices.layer` + `Socket.layerWebSocketConstructorGlobal`).
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type DefaultCliPlatformServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | Stdio.Stdio
  | Terminal.Terminal
  | Socket.WebSocketConstructor

/**
 * Configuration for a deterministic generated spec manifest managed by
 * `kurogo test` (auto-updated in dev, verified in CI / `--check`).
 *
 * Every spec file matching `include` must default-export a {@link Spec.Spec}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface ManifestConfig {
  /** Output manifest path resolved relative to `kurogo.config.ts` (e.g. `"test/specs.gen.ts"`). */
  readonly out: string
  /** Glob pattern(s) matching spec files relative to `kurogo.config.ts` (e.g. `"test/**\/*.spec.ts"`). */
  readonly include: string | ReadonlyArray<string>
  /** Optional glob pattern(s) to exclude. `out`, `node_modules`, and `.git` are always excluded. */
  readonly exclude?: string | ReadonlyArray<string> | undefined
  /** Import specifier extension emitted in the generated manifest. Defaults to `"ts"`. */
  readonly importExtension?: "ts" | "js" | "none" | undefined
}

/**
 * Typed `kurogo.config.ts` configuration returned by {@link defineConfig}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface RunnerConfig<
  out RPlatform = never,
  out ELayer = never,
  out ERep = never
> {
  readonly [RunnerConfigTypeId]: {
    readonly _RPlatform: Types.Covariant<RPlatform>
    readonly _ELayer: Types.Covariant<ELayer>
    readonly _ERep: Types.Covariant<ERep>
  }
  readonly plan: RunPlan<RPlatform>
  readonly layer?: Layer.Layer<any, ELayer, DefaultCliPlatformServices> | undefined
  readonly reporter?: Layer.Layer<Reporter.TestReporter, ERep, any> | undefined
  readonly manifests?: ReadonlyArray<ManifestConfig> | undefined
  readonly checkFiles?: string | ReadonlyArray<string> | undefined
}

/**
 * Returns whether `u` is a {@link RunnerConfig} created by {@link defineConfig}.
 *
 * @stability experimental
 * @category guards
 * @since 0.4.0
 */
export const isRunnerConfig = (u: unknown): u is RunnerConfig<unknown, unknown, unknown> =>
  Predicate.hasProperty(u, RunnerConfigTypeId)

/**
 * Declares a type-checked `kurogo.config.ts` configuration for `kurogo test`.
 *
 * Any remaining platform services on `plan` (`RunPlan<RPlatform>`) must be
 * covered by {@link DefaultCliPlatformServices} (provided automatically by
 * `kurogo test`) plus the optional `layer`. Missing services are rejected at
 * compile time.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const defineConfig: {
  <
    RPlatform extends DefaultCliPlatformServices,
    ROut = never,
    ELayer = never,
    ERep = never
  >(config: {
    readonly plan: RunPlan<RPlatform>
    readonly layer?: Layer.Layer<ROut, ELayer, DefaultCliPlatformServices> | undefined
    readonly reporter?:
      | Layer.Layer<Reporter.TestReporter, ERep, DefaultCliPlatformServices | Types.NoInfer<ROut>>
      | undefined
    readonly manifests?: ReadonlyArray<ManifestConfig> | undefined
    readonly checkFiles?: string | ReadonlyArray<string> | undefined
  }): RunnerConfig<RPlatform, ELayer, ERep>
  <RPlatform, ELayer = never, ERep = never>(config: {
    readonly plan: RunPlan<RPlatform>
    readonly layer: Layer.Layer<
      Exclude<Types.NoInfer<RPlatform>, DefaultCliPlatformServices>,
      ELayer,
      DefaultCliPlatformServices
    >
    readonly reporter?:
      | Layer.Layer<Reporter.TestReporter, ERep, DefaultCliPlatformServices | Types.NoInfer<RPlatform>>
      | undefined
    readonly manifests?: ReadonlyArray<ManifestConfig> | undefined
    readonly checkFiles?: string | ReadonlyArray<string> | undefined
  }): RunnerConfig<RPlatform, ELayer, ERep>
} = (config: {
  readonly plan: RunPlan<unknown>
  readonly layer?: Layer.Layer<any, unknown, DefaultCliPlatformServices> | undefined
  readonly reporter?: Layer.Layer<Reporter.TestReporter, unknown, any> | undefined
  readonly manifests?: ReadonlyArray<ManifestConfig> | undefined
  readonly checkFiles?: string | ReadonlyArray<string> | undefined
}): RunnerConfig<unknown, unknown, unknown> => ({
  [RunnerConfigTypeId]: {
    _RPlatform: (_: never) => _,
    _ELayer: (_: never) => _,
    _ERep: (_: never) => _
  },
  plan: config.plan,
  ...(config.layer !== undefined ? { layer: config.layer } : {}),
  ...(config.reporter !== undefined ? { reporter: config.reporter } : {}),
  ...(config.manifests !== undefined ? { manifests: config.manifests } : {}),
  ...(config.checkFiles !== undefined ? { checkFiles: config.checkFiles } : {})
})

/**
 * Returns whether `u` is a {@link RunPlan}.
 *
 * @stability experimental
 * @category guards
 * @since 0.4.0
 */
export const isRunPlan = (u: unknown): u is RunPlan<unknown> => Predicate.hasProperty(u, RunPlanTypeId)

const RunPlanProto = {
  [RunPlanTypeId]: {
    _RPlatform: (_: never) => _
  },
  ...Inspectable.BaseProto,
  toJSON(this: RunPlan<unknown>) {
    const internal = Planner.getPlanInternal(this)
    return {
      _id: "kurogo/testing/Runner/RunPlan",
      specs: internal.specs.length
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

/**
 * Entrypoint descriptor used by multi-worker execution (`workers > 1`) to
 * spawn worker child processes.
 *
 * `kurogo test` and {@link runCli} populate this automatically. Provide it
 * explicitly when calling {@link run} or {@link stream} programmatically with
 * `workers > 1`.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type WorkerEntry =
  | {
    readonly _tag: "Config"
    readonly configPath: string
    readonly binPath: string
    readonly execPath: string
    readonly execArgv: ReadonlyArray<string>
  }
  | {
    readonly _tag: "Script"
    readonly scriptPath: string
    readonly execPath: string
    readonly execArgv: ReadonlyArray<string>
    readonly args?: ReadonlyArray<string> | undefined
  }

/**
 * Runtime options accepted by {@link run}, {@link stream}, {@link list}, and
 * {@link runCli}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface RunOptions {
  /** Case-insensitive substring filter(s) matched against `"Suite > Test"` (OR when multiple). */
  readonly filter?: string | ReadonlyArray<string> | undefined
  /** Only execute tests carrying this tag (OR when multiple). */
  readonly tag?: string | ReadonlyArray<string> | undefined
  /** Only execute tests defined in matching spec file path(s) or directory prefix(es) (OR when multiple). */
  readonly files?: string | ReadonlyArray<string> | undefined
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
  /** Maximum concurrent tests per worker (overrides plan default). */
  readonly concurrency?: number | undefined
  /** Number of worker processes (positive integer, overrides plan default). */
  readonly workers?: number | undefined
  /** Worker process entrypoint required when running with `workers > 1` programmatically. */
  readonly workerEntry?: WorkerEntry | undefined
}

/**
 * Parsed CLI flags returned by {@link parseArgs}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface CliOptions extends RunOptions {
  /** Emit machine-readable JSON output (`RunReport` or `ListReport`). */
  readonly json: boolean
  /** Show full passing suite trees, ready fixtures, and banner in terminal output. */
  readonly verbose?: boolean | undefined
  /** Optional output file or directory path for a self-contained HTML test report. */
  readonly html?: string | undefined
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
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type ListedTest = typeof ListedTest.Type

/**
 * Structured dry-run test inventory returned by {@link list} without building
 * fixtures or executing tests.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.0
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
 * @since 0.4.0
 */
export type ListReport = typeof ListReport.Type

/**
 * Accepted `specs` input for {@link plan}: either a single {@link Spec.Spec}
 * or an array of specs.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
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
 * @since 0.4.0
 */
export const plan = <const Specs extends PlanSpecsInput>(config: {
  readonly specs: Specs
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy?: PlayFixture.ArtifactPolicy | undefined
  /** Default live-clock timeout for each test body (and `attempt`/`test`-tier fixture setup). Defaults to `"10 seconds"`. */
  readonly defaultTimeout?: Duration.Input | undefined
  /** Default live-clock build timeout for shared (`suite`, `worker`, `global`) fixtures and `Spec.provideShared` / `Spec.beforeAll` setup. Defaults to `"30 seconds"`; pass `Duration.infinity` to disable. */
  readonly defaultBuildTimeout?: Duration.Input | undefined
  /** Default live-clock grace period for scope teardown finalizers. Defaults to `"15 seconds"`. */
  readonly defaultTeardownTimeout?: Duration.Input | undefined
  readonly concurrency?: number | undefined
  readonly workers?: number | undefined
}): RunPlan<PlanSpecsRequirements<Specs>> => {
  const specList: ReadonlyArray<Spec.Spec.Any> = Array.isArray(config.specs)
    ? config.specs
    : [config.specs as Spec.Spec.Any]
  const runPlan = Object.create(RunPlanProto) as RunPlan<PlanSpecsRequirements<Specs>>
  Planner.registerPlanInternal(runPlan, {
    specs: specList.map((s) => Ast.getSpecNode(s)),
    ...(config.artifactsDir !== undefined ? { artifactsDir: config.artifactsDir } : {}),
    defaultArtifactPolicy: config.defaultArtifactPolicy ?? "on-failure",
    defaultTimeout: config.defaultTimeout ?? "10 seconds",
    defaultBuildTimeout: config.defaultBuildTimeout ?? "30 seconds",
    defaultTeardownTimeout: config.defaultTeardownTimeout ?? "15 seconds",
    defaultConcurrency: config.concurrency ?? 8,
    defaultWorkers: config.workers ?? 1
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
 * @since 0.4.0
 */
export const formatHelp = (): string =>
  [
    "Usage: <runner> [options]",
    "",
    "Options:",
    "  -f, --filter <pattern>     Case-insensitive substring filter on test path (repeatable, OR)",
    "  -t, --tag <tag>            Run only tests with tag (repeatable, OR)",
    "      --file <path>          Run only tests from matching spec file or directory (repeatable, OR)",
    "  -w, --workers <n>          Number of worker processes (positive integer, default 1)",
    "  -c, --concurrency <n>      Maximum concurrent tests per worker (positive integer)",
    "      --seed <number>        Deterministic seed for Spec.prop property tests",
    "      --replay <token>       Replay token from a prior PropertyFalsified failure",
    "      --forbid-only          Fail before running if any Spec.only marker is present",
    "  -x, --bail                 Stop scheduling new tests after the first failure",
    "      --artifacts-dir <dir>  Directory where failure artifacts are written",
    "      --html <path>          Write a self-contained HTML report to this file or directory",
    "      --list                 List matched tests without building fixtures or running tests",
    "  -v, --verbose              Show full suite trees, fixtures, and progress banner",
    "      --json                 Emit machine-readable JSON output",
    "  -h, --help                 Show this help message and exit"
  ].join("\n")

/**
 * Parses standard CLI arguments (`--filter`/`-f`, `--tag`/`-t`, `--workers`/`-w`,
 * `--seed`, `--replay`, `--forbid-only`, `--bail`/`-x`, `--verbose`/`-v`,
 * `--json`, `--html`, `--list`, `--help`/`-h`, `--artifacts-dir`,
 * `--concurrency`/`-c`), recording any unknown or malformed flags in
 * {@link CliOptions.errors}.
 *
 * @stability experimental
 * @category cli
 * @since 0.4.0
 */
export const parseArgs = (argv: ReadonlyArray<string>): CliOptions => {
  const filters: Array<string> = []
  const tags: Array<string> = []
  const filesList: Array<string> = []
  let seed: number | undefined = undefined
  let replay: string | undefined = undefined
  let forbidOnly = false
  let bail = false
  let json = false
  let verbose = false
  let html: string | undefined = undefined
  let listMode = false
  let help = false
  let artifactsDir: string | undefined = undefined
  let concurrency: number | undefined = undefined
  let workers: number | undefined = undefined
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
      case "--file": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) filesList.push(val)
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
      case "--html": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) html = val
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
      case "--workers":
      case "-w": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) {
          const parsed = Number(val)
          if (val.trim().length > 0 && Number.isInteger(parsed) && parsed > 0) {
            workers = parsed
          } else {
            errors.push(`Invalid --workers value: "${val}" (expected positive integer)`)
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
      case "--verbose":
      case "-v":
        if (inline !== undefined) errors.push(`Flag "${flag}" does not accept a value`)
        verbose = true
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
  const files = collapseMulti(filesList)

  return {
    json,
    errors,
    ...(html !== undefined ? { html } : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(replay !== undefined ? { replay } : {}),
    ...(forbidOnly ? { forbidOnly: true } : {}),
    ...(bail ? { bail: true } : {}),
    ...(verbose ? { verbose: true } : {}),
    ...(help ? { help: true } : {}),
    ...(listMode ? { list: true } : {}),
    ...(artifactsDir !== undefined ? { artifactsDir } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(workers !== undefined ? { workers } : {})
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

const readRuntimeCwd = (): string | undefined => {
  try {
    const proc = (globalThis as { readonly process?: { readonly cwd?: () => string } }).process
    return proc?.cwd?.()
  } catch {
    return undefined
  }
}

const withDefaultCwd = (options: RunOptions | undefined): Planner.RunOptionsInternal => {
  const cwd = readRuntimeCwd()
  return {
    ...options,
    ...(cwd !== undefined ? { cwd } : {})
  }
}

/**
 * Evaluates test selection and pre-run validations for a {@link RunPlan}
 * without building any fixtures or executing any tests.
 *
 * @stability experimental
 * @category execution
 * @since 0.4.0
 */
export const list = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): ListReport => listPlanInternal(Planner.getPlanInternal(runPlan), withDefaultCwd(options))

/**
 * Executes a {@link RunPlan} and returns its structured {@link Reporter.RunReport},
 * streaming live events into the ambient {@link Reporter.TestReporter} service.
 *
 * @stability experimental
 * @category execution
 * @since 0.4.0
 */
export const run = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): Effect.Effect<Reporter.RunReport, never, RPlatform | Reporter.TestReporter> =>
  Effect.flatMap(Reporter.TestReporter, (reporter) =>
    Engine.executePlan<RPlatform>(
      Planner.getPlanInternal(runPlan),
      withDefaultCwd(options),
      (event) => reporter.onEvent(event),
      reporter.onArtifact
    ))

/**
 * Executes a {@link RunPlan} as a pull-based `Stream` of live
 * {@link Reporter.RunnerEvent}s backed by `Stream.callback` so early stream
 * cancellation cleanly interrupts the run and closes all scopes.
 *
 * @stability experimental
 * @category execution
 * @since 0.4.0
 */
export const stream = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): Stream.Stream<Reporter.RunnerEvent, never, RPlatform> =>
  Stream.callback<Reporter.RunnerEvent, never, RPlatform>(
    Effect.fnUntraced(function*(queue) {
      yield* Engine.executePlan<RPlatform>(
        Planner.getPlanInternal(runPlan),
        withDefaultCwd(options),
        (event) => Queue.offer(queue, event).pipe(Effect.asVoid)
      )
      yield* Queue.end(queue)
    })
  )

const encodeListReportJson = Schema.encodeEffect(Schema.fromJsonString(ListReport, { space: 2 }))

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

const clearWorkerEnv = (): void => {
  const proc = (globalThis as {
    readonly process?: { readonly env?: Record<string, string | undefined> | undefined }
  }).process
  const env = proc?.env
  if (env === undefined) return
  for (const key of Object.values(Protocol.WORKER_ENV)) {
    delete env[key]
  }
}

const isTestHarnessScript = (scriptPath: string): boolean =>
  /(?:^|[/\\])(?:vitest|tinypool|jest|mocha)[/\\]/.test(scriptPath)

const readDefaultScriptWorkerEntry = (
  forwardProcessArgs: boolean
): WorkerEntry | undefined => {
  const proc = (globalThis as {
    readonly process?: {
      readonly argv?: ReadonlyArray<string>
      readonly execPath?: string
      readonly execArgv?: ReadonlyArray<string>
    }
  }).process
  const scriptPath = proc?.argv?.[1]
  const execPath = proc?.execPath
  if (scriptPath === undefined || scriptPath.length === 0 || execPath === undefined || execPath.length === 0) {
    return undefined
  }
  if (isTestHarnessScript(scriptPath)) {
    return undefined
  }
  const args = forwardProcessArgs && proc?.argv !== undefined ? proc.argv.slice(2) : undefined
  return {
    _tag: "Script",
    scriptPath,
    execPath,
    execArgv: proc?.execArgv ?? [],
    ...(args !== undefined && args.length > 0 ? { args } : {})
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
 * When invoked inside a spawned multi-worker child process (`workers > 1`),
 * automatically runs the worker event loop instead of starting a coordinator.
 *
 * @stability experimental
 * @category cli
 * @since 0.4.0
 */
export const runCli = Effect.fnUntraced(function*<RPlatform, ERep = never, RRep = never>(
  runPlan: RunPlan<RPlatform>,
  options?: {
    readonly argv?: ReadonlyArray<string> | undefined
    readonly reporter?: Layer.Layer<Reporter.TestReporter, ERep, RRep> | undefined
    readonly setExitCode?: boolean | undefined
    readonly workerEntry?: WorkerEntry | undefined
  } | undefined
): Effect.fn.Return<Reporter.RunReport, ERep, RPlatform | RRep> {
  const workerEnv = Protocol.readWorkerEnv()
  if (workerEnv !== undefined) {
    // Clear worker env vars before running so any subsequent Runner.runCli call
    // in the same process does not try to reconnect to a finished coordinator.
    clearWorkerEnv()
    const WorkerRuntime = yield* Effect.promise(() => import("./internal/worker.ts"))
    yield* WorkerRuntime.runWorker<RPlatform>(Planner.getPlanInternal(runPlan), { env: workerEnv })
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
    const cwd = readRuntimeCwd()
    const listed = listPlanInternal(Planner.getPlanInternal(runPlan), {
      ...cli,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(cli.errors.length > 0 ? { preRunErrors: cli.errors } : {})
    })
    if (cli.json) {
      yield* Console.log(yield* encodeListReportJson(listed).pipe(Effect.orDie))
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

  const cwd = readRuntimeCwd()
  const isNarrowed = cli.filter !== undefined || cli.tag !== undefined || cli.files !== undefined
  const defaultTerminalLayer = Reporter.terminalWith({
    ...(cwd !== undefined ? { cwd } : {}),
    verbosity: cli.verbose === true ? "verbose" : "compact",
    showMatched: isNarrowed
  })
  const baseReporterLayer: Layer.Layer<Reporter.TestReporter, ERep, RRep> = options?.reporter ??
    ((cli.json ? Reporter.json : defaultTerminalLayer) as Layer.Layer<Reporter.TestReporter, ERep, RRep>)
  const workerEntry = options?.workerEntry ?? readDefaultScriptWorkerEntry(options?.argv === undefined)
  const preRunErrors: Array<string> = [...cli.errors]
  let htmlReporterLayer: Layer.Layer<Reporter.TestReporter> | undefined = undefined

  if (cli.html !== undefined) {
    const ambientContext = yield* Effect.context<RPlatform | RRep>()
    const fsOpt = Context.getOption(ambientContext as Context.Context<unknown>, FileSystem.FileSystem)
    const pathOpt = Context.getOption(ambientContext as Context.Context<unknown>, Path.Path)
    if (Option.isNone(fsOpt) || Option.isNone(pathOpt)) {
      preRunErrors.push(
        `Flag "--html" requires FileSystem and Path services (provide NodeServices.layer).`
      )
    } else {
      const HtmlReporter = yield* Effect.promise(() => import("./HtmlReporter.ts"))
      const templateCheck = yield* HtmlReporter.loadTemplateHtml().pipe(
        Effect.provideService(FileSystem.FileSystem, fsOpt.value),
        Effect.provideService(Path.Path, pathOpt.value),
        Effect.result
      )
      if (templateCheck._tag === "Failure") {
        preRunErrors.push(templateCheck.failure.reason)
      } else {
        htmlReporterLayer = HtmlReporter.layer({
          outputPath: cli.html,
          ...(cwd !== undefined ? { cwd } : {}),
          templateHtml: templateCheck.success,
          quiet: cli.json
        }).pipe(
          Layer.provide(
            Layer.merge(
              Layer.succeed(FileSystem.FileSystem, fsOpt.value),
              Layer.succeed(Path.Path, pathOpt.value)
            )
          ),
          Layer.orDie
        )
      }
    }
  }

  const reporterLayer: Layer.Layer<Reporter.TestReporter, ERep, RRep> = htmlReporterLayer !== undefined
    ? Reporter.composite(baseReporterLayer, htmlReporterLayer)
    : baseReporterLayer

  const runOpts: Planner.RunOptionsInternal = {
    ...cli,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(workerEntry !== undefined ? { workerEntry } : {}),
    ...(preRunErrors.length > 0 ? { preRunErrors } : {})
  }
  const report = yield* Effect.flatMap(Reporter.TestReporter, (reporter) =>
    Engine.executePlan<RPlatform>(
      Planner.getPlanInternal(runPlan),
      runOpts,
      (event) => reporter.onEvent(event),
      reporter.onArtifact
    )).pipe(
      // @effect-diagnostics-next-line strictEffectProvide:off Runner.run is the runner entry point wiring dynamic reporter layers
      Effect.provide(reporterLayer)
    )
  const hasFailure = report.failed > 0 ||
    report.blocked > 0 ||
    report.preRunFailures.length > 0 ||
    report.teardownFailures.length > 0
  if (options?.setExitCode !== false && hasFailure) {
    setRuntimeExitCode(1)
  }
  return report
})
