/**
 * Typed test manifest planner, matrix profile definitions, and Effect v4 runner
 * entrypoints for `kurogo/testing`.
 *
 * Compiles explicit test manifests (`Runner.plan({ specs, profiles })`) with
 * compile-time completeness and clock-compatibility verification so every
 * profile satisfies every spec's service requirements `R` and
 * {@link Harness.ClockMode}, then executes specs via {@link run},
 * {@link stream}, or {@link runCli}.
 *
 * **Example** (Explicit multi-browser manifest with `Runner.profile`, `Runner.plan`, and `Runner.runCli`)
 *
 * ```ts
 * import { NodeRuntime, NodeServices } from "@effect/platform-node"
 * import { Effect } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Play, PlayHarness, Runner, Spec } from "kurogo/testing"
 *
 * const homepageSpec = Spec.given("homepage", PlayHarness.open({ url: "http://127.0.0.1:3000" }), [
 *   Spec.test("shows title", () =>
 *     Effect.gen(function*() {
 *       const play = yield* Play.Play
 *       yield* play.expect.title("Shop")
 *     }))
 * ])
 *
 * const plan = Runner.plan({
 *   specs: [homepageSpec],
 *   profiles: [
 *     Runner.profile("chromium", { harness: PlayHarness.chromium() }),
 *     Runner.profile("firefox", { harness: PlayHarness.firefox() })
 *   ],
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
import type * as Harness from "./Harness.ts"
import * as Ast from "./internal/ast.ts"
import * as Engine from "./internal/engine.ts"
import * as Planner from "./internal/planner.ts"
import type * as PlayHarness from "./PlayHarness.ts"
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
 * Runtime type identifier for {@link MatrixProfile} values created via
 * {@link profile}.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const MatrixProfileTypeId = "~kurogo/testing/Runner/MatrixProfile" as const

const MatrixProfileVariance = {
  _Provided: (_: unknown) => undefined,
  _E: (_: never) => _,
  _In: (_: never) => _,
  _C: (_: never) => _
}

/**
 * Named execution profile providing shared `"run"` harnesses and optional
 * {@link Harness.HarnessOverride}s across all specs in a {@link RunPlan}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface MatrixProfile<
  in Provided = never,
  out E = never,
  out In = never,
  out C extends Harness.ClockMode = Harness.ClockMode
> {
  readonly [MatrixProfileTypeId]: {
    readonly _Provided: Types.Contravariant<Provided>
    readonly _E: Types.Covariant<E>
    readonly _In: Types.Covariant<In>
    readonly _C: Types.Covariant<C>
  }
  readonly name: string
  readonly tags: ReadonlyArray<string>
  readonly harness?: Harness.Harness<Provided, E, In, "run", C> | undefined
  readonly overrides: ReadonlyArray<
    Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>
  >
  readonly concurrency?: number | undefined
}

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
      specs: internal?.specs.length ?? 0,
      profiles: internal?.profiles.map((p) => p.name) ?? []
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
  /** Case-insensitive substring filter(s) matched against `"<profile> <Suite > Test>"` (OR when multiple). */
  readonly filter?: string | ReadonlyArray<string> | undefined
  /** Only execute tests carrying this tag (OR when multiple). */
  readonly tag?: string | ReadonlyArray<string> | undefined
  /** Only execute the named {@link MatrixProfile}(s) (OR when multiple). */
  readonly profile?: string | ReadonlyArray<string> | undefined
  /** Deterministic seed forwarded to `Spec.prop` property tests. */
  readonly seed?: number | undefined
  /** Replay token from a previous `PropertyFalsified` failure, forwarded to `Spec.prop`. */
  readonly replay?: string | undefined
  /** Reject runs containing `Spec.only` before building any harness (recommended in CI). */
  readonly forbidOnly?: boolean | undefined
  /** Stop scheduling new tests after the first failed or blocked test. */
  readonly bail?: boolean | undefined
  /** Directory path where failure screenshots, DOM snapshots, and diagnostics are written. */
  readonly artifactsDir?: string | undefined
  /** Maximum concurrent tests per profile (overrides plan default). */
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
  /** List matched tests without building harnesses or running tests. */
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
  profile: Schema.String,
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
 * harnesses or executing tests.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const ListReport = Schema.Struct({
  total: Schema.Int,
  skipped: Schema.Int,
  profiles: Schema.Array(Schema.String),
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

type OverrideIn<O> = O extends Harness.HarnessOverride<never, unknown, infer In, Harness.Tier, Harness.ClockMode> ? In
  : never
type OverrideError<O> = O extends Harness.HarnessOverride<never, infer E, unknown, Harness.Tier, Harness.ClockMode> ? E
  : never

/**
 * Declares a named {@link MatrixProfile} for {@link plan}, tracking both
 * `harness` and `overrides` service requirements and {@link Harness.ClockMode}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const profile: {
  <
    const Overrides extends ReadonlyArray<
      Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>
    > = readonly []
  >(
    name: string,
    config?: {
      readonly harness?: undefined
      readonly overrides?: Overrides | undefined
      readonly tags?: ReadonlyArray<string> | undefined
      readonly concurrency?: number | undefined
    } | undefined
  ): MatrixProfile<
    never,
    OverrideError<Overrides[number]>,
    OverrideIn<Overrides[number]>,
    "any"
  >
  <
    Provided,
    E = never,
    In = never,
    C extends Harness.ClockMode = "any",
    const Overrides extends ReadonlyArray<
      Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>
    > = readonly []
  >(
    name: string,
    config: {
      readonly harness: Harness.Harness<Provided, E, In, "run", C>
      readonly overrides?: Overrides | undefined
      readonly tags?: ReadonlyArray<string> | undefined
      readonly concurrency?: number | undefined
    }
  ): MatrixProfile<
    Provided,
    E | OverrideError<Overrides[number]>,
    In | Exclude<OverrideIn<Overrides[number]>, Provided>,
    C
  >
  <
    Provided = never,
    E = never,
    In = never,
    C extends Harness.ClockMode = "any",
    const Overrides extends ReadonlyArray<
      Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>
    > = readonly []
  >(
    name: string,
    config?: {
      readonly harness?: Harness.Harness<Provided, E, In, "run", C> | undefined
      readonly overrides?: Overrides | undefined
      readonly tags?: ReadonlyArray<string> | undefined
      readonly concurrency?: number | undefined
    } | undefined
  ): MatrixProfile<
    never,
    E | OverrideError<Overrides[number]>,
    In | OverrideIn<Overrides[number]>,
    C | "any"
  >
} = ((
  name: string,
  config?: {
    readonly harness?: Harness.Harness<never, unknown, unknown, "run", Harness.ClockMode> | undefined
    readonly overrides?:
      | ReadonlyArray<Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>>
      | undefined
    readonly tags?: ReadonlyArray<string> | undefined
    readonly concurrency?: number | undefined
  } | undefined
): MatrixProfile<never, unknown, unknown, Harness.ClockMode> => ({
  [MatrixProfileTypeId]: MatrixProfileVariance,
  name,
  tags: config?.tags ?? [],
  ...(config?.harness !== undefined ? { harness: config.harness } : {}),
  overrides: config?.overrides ?? [],
  ...(config?.concurrency !== undefined ? { concurrency: config.concurrency } : {})
})) as typeof profile

type ProfileIn<P> = P extends MatrixProfile<never, unknown, infer In, Harness.ClockMode> ? In : never

type ProfileErrorsAgainstSpecs<Prof, Req, SpecClock extends Harness.ClockMode> = Prof extends
  MatrixProfile<infer P, unknown, unknown, infer PC> ? (
      | ([Exclude<Req, P>] extends [never] ? never : {
        readonly __profileError: "MissingHarnessServiceError: Profile does not provide all services required by specs"
        readonly __missing: Exclude<Req, P>
      })
      | ([Harness.MergeClock<SpecClock, PC>] extends [never] ? {
          readonly __clockError:
            "ClockModeConflict: cannot mix virtual TestClock with live browser/IO harnesses (use play.clock for browser fake timers)"
        } :
        never)
    )
  : never

type CheckProfileAgainstSpecs<Prof, Req, SpecClock extends Harness.ClockMode> =
  [ProfileErrorsAgainstSpecs<Prof, Req, SpecClock>] extends [never] ? unknown
    : ProfileErrorsAgainstSpecs<Prof, Req, SpecClock>

/**
 * Compiles explicit `specs` and optional matrix `profiles` into a typed
 * {@link RunPlan}.
 *
 * **Details**
 *
 * - When `profiles` is omitted, every spec in `specs` must already satisfy
 *   `Spec<never, ClockMode>`.
 * - When `profiles` is provided, TypeScript verifies that **every** profile
 *   satisfies the union of all `Spec.Requirements<Specs[number]>` and is clock-
 *   compatible with every spec's {@link Harness.ClockMode}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const plan: {
  <const Specs extends ReadonlyArray<Spec.Spec<never, Harness.ClockMode>>>(config: {
    readonly specs: Specs
    readonly profiles?: undefined
    readonly artifactsDir?: string | undefined
    readonly defaultArtifactPolicy?: PlayHarness.ArtifactPolicy | undefined
    readonly defaultTimeout?: Duration.Input | undefined
    readonly defaultTeardownTimeout?: Duration.Input | undefined
    readonly concurrency?: number | undefined
  }): RunPlan<never>
  <
    const Specs extends ReadonlyArray<Spec.Spec.Any>,
    const Profiles extends readonly [
      MatrixProfile<never, unknown, unknown, Harness.ClockMode>,
      ...ReadonlyArray<MatrixProfile<never, unknown, unknown, Harness.ClockMode>>
    ]
  >(config: {
    readonly specs: Specs
    readonly profiles:
      & Profiles
      & {
        readonly [K in keyof Profiles]: CheckProfileAgainstSpecs<
          Profiles[K],
          Spec.Spec.Requirements<Specs[number]>,
          Spec.Spec.ClockOf<Specs[number]>
        >
      }
    readonly artifactsDir?: string | undefined
    readonly defaultArtifactPolicy?: PlayHarness.ArtifactPolicy | undefined
    readonly defaultTimeout?: Duration.Input | undefined
    readonly defaultTeardownTimeout?: Duration.Input | undefined
    readonly concurrency?: number | undefined
  }): RunPlan<ProfileIn<Profiles[number]>>
} = (config: {
  readonly specs: ReadonlyArray<Spec.Spec.Any>
  readonly profiles?: ReadonlyArray<MatrixProfile<never, unknown, unknown, Harness.ClockMode>> | undefined
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy?: PlayHarness.ArtifactPolicy | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly defaultTeardownTimeout?: Duration.Input | undefined
  readonly concurrency?: number | undefined
}): RunPlan<never> => {
  const profiles: ReadonlyArray<Planner.ProfileConfigInternal> =
    config.profiles !== undefined && config.profiles.length > 0
      ? config.profiles.map((p) => ({
        name: p.name,
        tags: p.tags,
        ...(p.harness !== undefined ? { harness: Ast.getHarnessInternal(p.harness) } : {}),
        overrides: p.overrides.map((o) => ({
          targetId: o.targetId,
          replacement: Ast.getHarnessInternal(o.replacement)
        })),
        ...(p.concurrency !== undefined ? { concurrency: p.concurrency } : {})
      }))
      : [{ name: "default", tags: [], overrides: [] }]

  const runPlan = Object.create(RunPlanProto) as RunPlan<never>
  RunPlanRegistry.set(runPlan, {
    specs: config.specs.map((s) => Ast.getSpecNode(s)),
    profiles,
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
    "  -p, --profile <name>       Run only tests in named profile (repeatable, OR)",
    "  -c, --concurrency <n>      Maximum concurrent tests per profile (positive integer)",
    "      --seed <number>        Deterministic seed for Spec.prop property tests",
    "      --replay <token>       Replay token from a prior PropertyFalsified failure",
    "      --forbid-only          Fail before running if any Spec.only marker is present",
    "  -x, --bail                 Stop scheduling new tests after the first failure",
    "      --artifacts-dir <dir>  Directory where failure artifacts are written",
    "      --list                 List matched tests without building harnesses or running tests",
    "      --json                 Emit machine-readable JSON output",
    "  -h, --help                 Show this help message and exit"
  ].join("\n")

/**
 * Parses standard CLI arguments (`--filter`/`-f`, `--tag`/`-t`,
 * `--profile`/`-p`, `--seed`, `--replay`, `--forbid-only`, `--bail`/`-x`,
 * `--json`, `--list`, `--help`/`-h`, `--artifacts-dir`, `--concurrency`/`-c`),
 * recording any unknown or malformed flags in {@link CliOptions.errors}.
 *
 * @stability experimental
 * @category cli
 * @since 0.1.0
 */
export const parseArgs = (argv: ReadonlyArray<string>): CliOptions => {
  const filters: Array<string> = []
  const tags: Array<string> = []
  const profiles: Array<string> = []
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
      case "--profile":
      case "-p": {
        const [val, next] = readValue(i, flag, inline)
        if (val !== undefined) profiles.push(val)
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
  const profileName = collapseMulti(profiles)

  return {
    json,
    errors,
    ...(filter !== undefined ? { filter } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(profileName !== undefined ? { profile: profileName } : {}),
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
      profiles: planned.profileNames,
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
    profiles: planned.profileNames,
    preRunFailures: [],
    tests: planned.tests
  }
}

/**
 * Evaluates test selection and pre-run validations for a {@link RunPlan}
 * without building any harnesses or executing any tests.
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
    const pathStr = t.profile === "default" ? t.path.join(" > ") : `[${t.profile}] ${t.path.join(" > ")}`
    const tagsPart = t.tags.length > 0 ? ` [${t.tags.join(", ")}]` : ""
    const skipPart = t.skipped ? ` (skipped${t.skipReason !== undefined ? `: ${t.skipReason}` : ""})` : ""
    lines.push(`  ${pathStr}${tagsPart}${skipPart}`)
  }
  const skippedPart = listed.skipped > 0 ? ` (${listed.skipped} skipped)` : ""
  lines.push(`Listed ${listed.total} test(s)${skippedPart} across [${listed.profiles.join(", ")}]`)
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
 * without building harnesses or running tests, reports unknown/invalid flags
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
