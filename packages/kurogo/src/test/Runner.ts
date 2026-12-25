/**
 * Typed test manifest planner, matrix profile definitions, and Effect v4 runner
 * entrypoints for `kurogo/test`.
 *
 * Compiles explicit test manifests (`Runner.plan({ specs, profiles })`) with
 * compile-time completeness checking so every profile satisfies every spec's
 * service requirements `R`, then executes specs via {@link run}, {@link stream},
 * or {@link runCli}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import type * as Types from "effect/Types"
import type * as Harness from "./Harness.ts"
import * as Ast from "./internal/ast.ts"
import * as Engine from "./internal/engine.ts"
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
export const RunPlanTypeId = "~kurogo/test/Runner/RunPlan" as const

/**
 * Named execution profile providing shared `"run"`/`"worker"` harnesses and
 * optional {@link Harness.HarnessOverride}s across all specs in a {@link RunPlan}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface MatrixProfile<in Provided = never, out E = never, out In = never> {
  readonly name: string
  readonly tags: ReadonlyArray<string>
  readonly harness?: Harness.Harness<Provided, E, In, "run" | "worker", Harness.ClockMode> | undefined
  readonly overrides: ReadonlyArray<Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>>
  readonly concurrency?: number | undefined
}

/**
 * Compile-time verification ensuring a profile provides every service required
 * by all specs in a {@link RunPlan}.
 *
 * @stability experimental
 * @category utility types
 * @since 0.1.0
 */
export type VerifyProfileSatisfies<Required, Provided> = [Exclude<Required, Provided>] extends [never] ? unknown
  : {
    readonly __error: "MissingHarnessServiceError: Profile does not provide all services required by specs"
    readonly __missing: Exclude<Required, Provided>
  }

/**
 * Compiled, type-checked test execution plan returned by {@link plan}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RunPlan<out RPlatform = never> {
  readonly [RunPlanTypeId]: {
    readonly _RPlatform: Types.Covariant<RPlatform>
  }
}

const RunPlanRegistry = new WeakMap<RunPlan<unknown>, Engine.RunPlanInternal>()

const getPlanInternal = (runPlan: RunPlan<unknown>): Engine.RunPlanInternal => {
  const internal = RunPlanRegistry.get(runPlan)
  if (internal === undefined) {
    throw new TypeError("Expected a RunPlan created by Runner.plan")
  }
  return internal
}

/**
 * Runtime options accepted by {@link run}, {@link stream}, and {@link runCli}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface RunOptions {
  /** Case-insensitive substring filter matched against `"<profile> <Suite > Test>"`. */
  readonly filter?: string | undefined
  /** Only execute tests carrying this tag. */
  readonly tag?: string | undefined
  /** Only execute a single named {@link MatrixProfile}. */
  readonly profile?: string | undefined
  /** Deterministic seed forwarded to `Spec.prop` property tests. */
  readonly seed?: number | undefined
  /** Reject runs containing `Spec.only` before building any harness (recommended in CI). */
  readonly forbidOnly?: boolean | undefined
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
  /** Emit machine-readable JSON `RunReport` via {@link Reporter.json}. */
  readonly json: boolean
}

/**
 * Declares a named {@link MatrixProfile} for {@link plan}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const profile = <Provided = never, E = never, In = never>(
  name: string,
  config?: {
    readonly harness?: Harness.Harness<Provided, E, In, "run" | "worker", Harness.ClockMode> | undefined
    readonly overrides?:
      | ReadonlyArray<Harness.HarnessOverride<never, unknown, unknown, Harness.Tier, Harness.ClockMode>>
      | undefined
    readonly tags?: ReadonlyArray<string> | undefined
    readonly concurrency?: number | undefined
  } | undefined
): MatrixProfile<Provided, E, In> => ({
  name,
  tags: config?.tags ?? [],
  ...(config?.harness !== undefined ? { harness: config.harness } : {}),
  overrides: config?.overrides ?? [],
  ...(config?.concurrency !== undefined ? { concurrency: config.concurrency } : {})
})

type ProfileIn<P> = P extends MatrixProfile<never, unknown, infer In> ? In : never

/**
 * Compiles explicit `specs` and optional matrix `profiles` into a typed
 * {@link RunPlan}.
 *
 * **Details**
 *
 * - When `profiles` is omitted, every spec in `specs` must already satisfy
 *   `Spec<never, ClockMode>`.
 * - When `profiles` is provided, TypeScript verifies that **every** profile
 *   satisfies the union of all `Spec.Requirements<Specs[number]>`.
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
      MatrixProfile<never, unknown, unknown>,
      ...ReadonlyArray<MatrixProfile<never, unknown, unknown>>
    ]
  >(config: {
    readonly specs: Specs
    readonly profiles:
      & Profiles
      & {
        readonly [K in keyof Profiles]: Profiles[K] extends MatrixProfile<infer P, unknown, unknown>
          ? VerifyProfileSatisfies<Spec.Spec.Requirements<Specs[number]>, P>
          : never
      }
    readonly artifactsDir?: string | undefined
    readonly defaultArtifactPolicy?: PlayHarness.ArtifactPolicy | undefined
    readonly defaultTimeout?: Duration.Input | undefined
    readonly defaultTeardownTimeout?: Duration.Input | undefined
    readonly concurrency?: number | undefined
  }): RunPlan<ProfileIn<Profiles[number]>>
} = (config: {
  readonly specs: ReadonlyArray<Spec.Spec.Any>
  readonly profiles?: ReadonlyArray<MatrixProfile<never, unknown, unknown>> | undefined
  readonly artifactsDir?: string | undefined
  readonly defaultArtifactPolicy?: PlayHarness.ArtifactPolicy | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly defaultTeardownTimeout?: Duration.Input | undefined
  readonly concurrency?: number | undefined
}): RunPlan<never> => {
  const profiles: ReadonlyArray<Engine.ProfileConfigInternal> =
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

  const runPlan: RunPlan<never> = {
    [RunPlanTypeId]: {
      _RPlatform: (_: never) => _
    }
  }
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

/**
 * Parses standard CLI arguments (`--filter`, `--tag`, `--profile`, `--seed`,
 * `--forbid-only`, `--json`, `--artifacts-dir`, `--concurrency`).
 *
 * @stability experimental
 * @category cli
 * @since 0.1.0
 */
export const parseArgs = (argv: ReadonlyArray<string>): CliOptions => {
  let filter: string | undefined = undefined
  let tag: string | undefined = undefined
  let profileName: string | undefined = undefined
  let seed: number | undefined = undefined
  let forbidOnly = false
  let json = false
  let artifactsDir: string | undefined = undefined
  let concurrency: number | undefined = undefined

  const readValue = (index: number, inline: string | undefined): readonly [string | undefined, number] => {
    if (inline !== undefined) return [inline, index]
    const next = argv[index + 1]
    return next !== undefined && !next.startsWith("--") ? [next, index + 1] : [undefined, index]
  }

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    const eqIdx = raw.indexOf("=")
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw
    const inline = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined

    switch (flag) {
      case "--filter":
      case "-f": {
        const [val, next] = readValue(i, inline)
        filter = val
        i = next
        break
      }
      case "--tag":
      case "-t": {
        const [val, next] = readValue(i, inline)
        tag = val
        i = next
        break
      }
      case "--profile":
      case "-p": {
        const [val, next] = readValue(i, inline)
        profileName = val
        i = next
        break
      }
      case "--seed": {
        const [val, next] = readValue(i, inline)
        if (val !== undefined && Number.isFinite(Number(val))) {
          seed = Number(val)
        }
        i = next
        break
      }
      case "--artifacts-dir": {
        const [val, next] = readValue(i, inline)
        artifactsDir = val
        i = next
        break
      }
      case "--concurrency":
      case "-c": {
        const [val, next] = readValue(i, inline)
        if (val !== undefined && Number.isInteger(Number(val)) && Number(val) > 0) {
          concurrency = Number(val)
        }
        i = next
        break
      }
      case "--forbid-only":
        forbidOnly = true
        break
      case "--json":
        json = true
        break
      default:
        break
    }
  }

  return {
    json,
    ...(filter !== undefined ? { filter } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(profileName !== undefined ? { profile: profileName } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(forbidOnly ? { forbidOnly: true } : {}),
    ...(artifactsDir !== undefined ? { artifactsDir } : {}),
    ...(concurrency !== undefined ? { concurrency } : {})
  }
}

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
    Engine.executePlan(
      getPlanInternal(runPlan),
      options ?? {},
      (event) => reporter.onEvent(event)
    ) as Effect.Effect<Reporter.RunReport, never, RPlatform>)

/**
 * Executes a {@link RunPlan} as a pull-based `Stream` of live
 * {@link Reporter.RunnerEvent}s.
 *
 * @stability experimental
 * @category execution
 * @since 0.1.0
 */
export const stream = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: RunOptions | undefined
): Stream.Stream<Reporter.RunnerEvent, never, RPlatform> =>
  Stream.unwrap(
    Effect.gen(function*() {
      const queue = yield* Queue.unbounded<Reporter.RunnerEvent | null>()
      const fiber = yield* Effect.forkDetach(
        Engine.executePlan(
          getPlanInternal(runPlan),
          options ?? {},
          (event) => Queue.offer(queue, event).pipe(Effect.asVoid)
        ).pipe(
          Effect.ensuring(Queue.offer(queue, null).pipe(Effect.asVoid))
        )
      )
      return Stream.fromQueue(queue).pipe(
        Stream.takeUntil((item) => item === null),
        Stream.filter((item): item is Reporter.RunnerEvent => item !== null),
        Stream.ensuring(Fiber.interrupt(fiber))
      )
    }) as Effect.Effect<Stream.Stream<Reporter.RunnerEvent, never, RPlatform>, never, RPlatform>
  )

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
 * (defaults to `process.argv.slice(2)`), selects {@link Reporter.json} or
 * {@link Reporter.terminal}, and sets `process.exitCode = 1` if any test
 * failed, was blocked, or triggered pre-run / teardown failures.
 *
 * @stability experimental
 * @category cli
 * @since 0.1.0
 */
export const runCli = <RPlatform>(
  runPlan: RunPlan<RPlatform>,
  options?: {
    readonly argv?: ReadonlyArray<string> | undefined
    readonly reporter?: Layer.Layer<Reporter.TestReporter> | undefined
    readonly setExitCode?: boolean | undefined
  } | undefined
): Effect.Effect<Reporter.RunReport, never, RPlatform> =>
  Effect.gen(function*() {
    const cli = parseArgs(options?.argv ?? readRuntimeArgv())
    const reporterLayer = options?.reporter ?? (cli.json ? Reporter.json : Reporter.terminal)
    const report = yield* run(runPlan, cli).pipe(Effect.provide(reporterLayer))
    const hasFailure = report.failed > 0 ||
      report.blocked > 0 ||
      report.preRunFailures.length > 0 ||
      report.teardownFailures.length > 0
    if (options?.setExitCode !== false && hasFailure) {
      setRuntimeExitCode(1)
    }
    return report
  })
