import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Fixture from "../../testing/Fixture.ts"
import * as Engine from "../../testing/internal/engine.ts"
import * as Planner from "../../testing/internal/planner.ts"
import * as Protocol from "../../testing/internal/protocol.ts"
import * as Reporter from "../../testing/Reporter.ts"
import * as Runner from "../../testing/Runner.ts"
import * as LastRun from "./lastRun.ts"
import * as Manifest from "./manifest.ts"
import * as CliRuntime from "./runtime.ts"

const DEFAULT_CONFIG_CANDIDATES: ReadonlyArray<string> = [
  "kurogo.config.ts",
  "kurogo.config.mts",
  "test/kurogo.config.ts"
]

const filesArg = Argument.String("files").pipe(
  Argument.withDescription("Optional spec file path(s) or directory prefix(es) to run"),
  Argument.variadic()
)

const configFlag = Flag.String("config").pipe(
  Flag.withDescription("Path to kurogo.config.ts (auto-discovered when omitted)"),
  Flag.optional
)

const filterFlag = Flag.String("filter").pipe(
  Flag.withAlias("f"),
  Flag.withDescription("Case-insensitive substring filter on test path (repeatable, OR)"),
  Flag.between(0, 64)
)

const tagFlag = Flag.String("tag").pipe(
  Flag.withAlias("t"),
  Flag.withDescription("Run only tests carrying this tag (repeatable, OR)"),
  Flag.between(0, 64)
)

const workersFlag = Flag.Int("workers").pipe(
  Flag.withAlias("w"),
  Flag.withDescription("Number of worker processes (positive integer)"),
  Flag.filter((n) => n > 0, () => "Expected a positive integer for --workers"),
  Flag.optional
)

const concurrencyFlag = Flag.Int("concurrency").pipe(
  Flag.withAlias("c"),
  Flag.withDescription("Maximum concurrent tests per worker (positive integer)"),
  Flag.filter((n) => n > 0, () => "Expected a positive integer for --concurrency"),
  Flag.optional
)

const seedFlag = Flag.Finite("seed").pipe(
  Flag.withDescription("Deterministic seed for Spec.prop property tests"),
  Flag.optional
)

const replayFlag = Flag.String("replay").pipe(
  Flag.withDescription("Replay token from a prior PropertyFalsified failure"),
  Flag.optional
)

const artifactsDirFlag = Flag.String("artifacts-dir").pipe(
  Flag.withDescription("Directory where failure artifacts are written"),
  Flag.optional
)

const htmlFlag = Flag.String("html").pipe(
  Flag.withDescription("Write a self-contained HTML test report to this file or directory"),
  Flag.optional
)

const reportUrlFlag = Flag.String("report-url").pipe(
  Flag.withDescription("Hosted HTML report URL for deep links in GitHub Actions Step Summaries"),
  Flag.optional
)

type CliReporterChoice = "auto" | "tern" | "terminal" | "github" | "html" | "json" | "silent"

const reporterFlag = Flag.Literals("reporter", [
  "auto",
  "tern",
  "terminal",
  "github",
  "html",
  "json",
  "silent"
]).pipe(
  Flag.withDescription("Reporter override"),
  Flag.optional
)

const forbidOnlyFlag = Flag.Boolean("forbid-only").pipe(
  Flag.withDescription("Fail before running if any Spec.only marker is present"),
  Flag.withDefault(false)
)

const bailFlag = Flag.Boolean("bail").pipe(
  Flag.withAlias("x"),
  Flag.withDescription("Stop scheduling new tests after the first failure"),
  Flag.withDefault(false)
)

const listFlag = Flag.Boolean("list").pipe(
  Flag.withDescription("List matched tests without building fixtures or running tests"),
  Flag.withDefault(false)
)

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output"),
  Flag.withDefault(false)
)

const verboseFlag = Flag.Boolean("verbose").pipe(
  Flag.withAlias("v"),
  Flag.withDescription("Show full suite trees, ready fixtures, and banner in terminal output"),
  Flag.withDefault(false)
)

const failedFlag = Flag.Boolean("failed").pipe(
  Flag.withDescription("Run only tests that failed or were blocked in the previous run"),
  Flag.withDefault(false)
)

const syncFlag = Flag.Boolean("sync").pipe(
  Flag.withDescription("Sync generated manifests before running (default: true locally, false in CI)"),
  Flag.optional
)

const checkFlag = Flag.Boolean("check").pipe(
  Flag.withDescription("Verify manifests and unimported spec files without running tests"),
  Flag.withDefault(false)
)

const syncOnlyFlag = Flag.Boolean("sync-only").pipe(
  Flag.withDescription("Regenerate configured manifests and exit without running tests"),
  Flag.withDefault(false)
)

const importFlag = Flag.String("import").pipe(
  Flag.withDescription("Node preload module or loader (e.g. tsx; repeatable)"),
  Flag.filter((value) => value.trim().length > 0, () => "Expected a non-empty module specifier for --import"),
  Flag.between(0, 64)
)

interface LoadedConfig {
  readonly configPath: string
  readonly configDir: string
  readonly config: Runner.RunnerConfig<unknown, unknown, unknown>
  readonly recoveredManifests: ReadonlyMap<string, string>
  readonly freshLoad: boolean
}

const encodeListReportJson = Schema.encodeEffect(Schema.fromJsonString(Runner.ListReport, { space: 2 }))
const encodeCheckReportJson = Schema.encodeEffect(Schema.fromJsonString(Manifest.CheckReport, { space: 2 }))
const encodeRunReportJson = Schema.encodeEffect(Schema.fromJsonString(Reporter.RunReport))

const formatListTerminal = (listed: Runner.ListReport): string => {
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

const resolveConfigPath = Effect.fnUntraced(function*(
  explicitConfig: Option.Option<string>,
  cwd: string
): Effect.fn.Return<string, CliRuntime.KurogoCliError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  if (Option.isSome(explicitConfig)) {
    const resolved = pathSvc.resolve(cwd, explicitConfig.value)
    const exists = yield* fs.exists(resolved).pipe(
      Effect.mapError((error) =>
        new CliRuntime.KurogoCliError({ message: `Failed to check config "${resolved}": ${error.message}` })
      )
    )
    if (!exists) {
      return yield* new CliRuntime.KurogoCliError({
        message: `Config file not found: "${explicitConfig.value}".`
      })
    }
    return resolved
  }

  for (const candidate of DEFAULT_CONFIG_CANDIDATES) {
    const resolved = pathSvc.resolve(cwd, candidate)
    const exists = yield* fs.exists(resolved).pipe(
      Effect.catch(() => Effect.succeed(false))
    )
    if (exists) return resolved
  }

  return yield* new CliRuntime.KurogoCliError({
    message: `No kurogo.config.ts found in "${cwd}". Run \`kurogo init\` to create one, or pass \`--config <path>\`.`
  })
})

const parseBrokenManifestImport = (
  error: CliRuntime.RawImportFailure
): { readonly missing: string; readonly importer: string } | undefined => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") return undefined
  const match = /Cannot find module ['"]([^'"]+)['"] imported from (.+?)(?:\r?\n|$)/.exec(error.message)
  if (match === null) return undefined
  const missing = match[1]!
  const importer = match[2]!.trim().replace(/^['"]|['"]$/g, "")
  return { missing, importer }
}

const hasTypeScriptSourceSibling = Effect.fnUntraced(function*(
  broken: { readonly missing: string; readonly importer: string }
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const target = pathSvc.resolve(pathSvc.dirname(broken.importer), broken.missing)
  if (/\.[cm]?tsx?$/.test(target)) return false

  const candidates: Array<string> = []
  const jsMatch = /\.([cm]?)js(x?)$/.exec(target)
  if (jsMatch !== null) {
    const prefix = jsMatch[1] ?? ""
    const jsx = jsMatch[2] ?? ""
    candidates.push(target.replace(/\.([cm]?)js(x?)$/, `.${prefix}ts${jsx}`))
    if (prefix === "" && jsx === "") {
      candidates.push(target.replace(/\.js$/, ".tsx"))
    }
  } else {
    candidates.push(`${target}.ts`, `${target}.tsx`, `${target}.mts`, `${target}.cts`)
  }

  for (const candidate of candidates) {
    const exists = yield* fs.exists(candidate).pipe(Effect.catch(() => Effect.succeed(false)))
    if (exists) return true
  }
  return false
})

const formatConfigImportError = (
  configPath: string,
  error: CliRuntime.RawImportFailure,
  hasLoader: boolean,
  hasTsSibling = false
): string => {
  const broken = parseBrokenManifestImport(error)
  if (broken !== undefined && !hasTsSibling) {
    if (/\.gen\.[cm]?[tj]s$/.test(broken.missing)) {
      return [
        `Failed to load "${configPath}": missing generated manifest "${broken.missing}".`,
        `Hint: restore "${broken.missing}" from git, run \`kurogo init --force\`, or create a temporary stub (\`export const specs = [] as const\`) and re-run \`kurogo test\`.`
      ].join("\n")
    }
    if (/\.gen\.[cm]?[tj]s$/.test(broken.importer)) {
      return [
        `Failed to load "${configPath}": generated manifest "${broken.importer}" imports a deleted or moved spec file ("${broken.missing}").`,
        `Hint: run \`kurogo test --sync-only\` (or \`kurogo test\` locally) to regenerate "${broken.importer}" and commit the updated manifest.`
      ].join("\n")
    }
  }
  const loaderHint = CliRuntime.formatNodeLoaderHint(error, hasLoader)
  return loaderHint !== undefined
    ? `Failed to load "${configPath}": ${error.message}\n${loaderHint}`
    : `Failed to load "${configPath}": ${error.message}`
}

let configLoadCounter = 0
const loadedConfigPaths = new Set<string>()

const restoreRecoveredManifests = Effect.fnUntraced(function*(
  recovered: ReadonlyMap<string, string>
): Effect.fn.Return<void, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  for (const [filePath, previous] of recovered) {
    yield* fs.writeFileString(filePath, previous).pipe(Effect.ignore)
  }
})

const loadConfig = Effect.fnUntraced(function*(
  configPath: string,
  allowManifestRecovery: boolean,
  stableImportUrl = false,
  hasLoader = false
): Effect.fn.Return<LoadedConfig, CliRuntime.KurogoCliError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const recoveredManifests = new Map<string, string>()
  const isFirstLoadInProcess = !loadedConfigPaths.has(configPath)
  loadedConfigPaths.add(configPath)

  const attemptImport = Effect.fnUntraced(function*(attempt: number) {
    let url: string
    if ((stableImportUrl || isFirstLoadInProcess) && attempt === 0) {
      url = CliRuntime.pathToFileUrl(configPath)
    } else {
      const statOpt = yield* fs.stat(configPath).pipe(Effect.option)
      const mtimeMs = Option.isSome(statOpt) && Option.isSome(statOpt.value.mtime)
        ? statOpt.value.mtime.value.getTime()
        : ++configLoadCounter
      url = CliRuntime.pathToFileUrl(configPath, `kurogo-config=${mtimeMs}-${++configLoadCounter}`)
    }
    return yield* Effect.tryPromise({
      try: () => import(url) as Promise<Record<string, unknown>>,
      catch: CliRuntime.toRawImportFailure
    }).pipe(Effect.result)
  })

  let loadedMod: Record<string, unknown> | undefined = undefined
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = yield* attemptImport(attempt)
    if (res._tag === "Success") {
      loadedMod = res.success
      break
    }

    const broken = parseBrokenManifestImport(res.failure)
    const hasTsSibling = broken !== undefined ? yield* hasTypeScriptSourceSibling(broken) : false

    if (allowManifestRecovery && broken !== undefined && !hasTsSibling) {
      const importerAbs = pathSvc.resolve(broken.importer)
      if (!recoveredManifests.has(importerAbs)) {
        const contentOpt = yield* fs.readFileString(importerAbs).pipe(Effect.option)
        if (Option.isSome(contentOpt) && Manifest.isGeneratedManifestContent(contentOpt.value)) {
          recoveredManifests.set(importerAbs, contentOpt.value)
          yield* fs.writeFileString(importerAbs, Manifest.EMPTY_MANIFEST_CONTENT).pipe(
            Effect.mapError((error) =>
              new CliRuntime.KurogoCliError({
                message: `Failed to reset stale manifest "${importerAbs}": ${error.message}`
              })
            )
          )
          continue
        }
      }
    }

    yield* restoreRecoveredManifests(recoveredManifests)
    return yield* new CliRuntime.KurogoCliError({
      message: formatConfigImportError(configPath, res.failure, hasLoader, hasTsSibling)
    })
  }

  if (loadedMod === undefined) {
    yield* restoreRecoveredManifests(recoveredManifests)
    return yield* new CliRuntime.KurogoCliError({
      message: `Failed to load "${configPath}": too many broken generated manifests encountered.`
    })
  }

  const exported = loadedMod.default
  const configDir = pathSvc.dirname(configPath)

  const freshLoad = isFirstLoadInProcess && recoveredManifests.size === 0
  if (Runner.isRunnerConfig(exported)) {
    return { configPath, configDir, config: exported, recoveredManifests, freshLoad }
  }
  if (Runner.isRunPlan(exported)) {
    return {
      configPath,
      configDir,
      config: Runner.defineConfig({
        plan: exported as Runner.RunPlan<Runner.DefaultCliPlatformServices>
      }) as Runner.RunnerConfig<unknown, unknown, unknown>,
      recoveredManifests,
      freshLoad
    }
  }

  yield* restoreRecoveredManifests(recoveredManifests)
  return yield* new CliRuntime.KurogoCliError({
    message:
      `"${configPath}" must default-export a RunnerConfig from \`Runner.defineConfig(...)\` or a RunPlan from \`Runner.plan(...)\`.`
  })
})

const formatManifestDiffSummary = (evaluation: Manifest.ManifestEvaluation): string => {
  const parts: Array<string> = []
  if (evaluation.added.length > 0) parts.push(`+${evaluation.added.length} added`)
  if (evaluation.removed.length > 0) parts.push(`-${evaluation.removed.length} removed`)
  return parts.length > 0 ? ` (${parts.join(", ")})` : ""
}

const formatStaleManifestErrors = (evaluations: ReadonlyArray<Manifest.ManifestEvaluation>): ReadonlyArray<string> => {
  const lines: Array<string> = []
  for (const ev of evaluations) {
    if (ev.status === "invalid") {
      for (const issue of ev.issues) {
        lines.push(issue.message)
      }
    } else if (ev.status === "missing" || ev.status === "stale") {
      const detailParts: Array<string> = []
      if (ev.added.length > 0) detailParts.push(`added: ${ev.added.join(", ")}`)
      if (ev.removed.length > 0) detailParts.push(`removed: ${ev.removed.join(", ")}`)
      const suffix = detailParts.length > 0 ? ` (${detailParts.join("; ")})` : ""
      lines.push(
        `Manifest "${ev.outRel}" is ${ev.status}${suffix}. Run \`kurogo test --sync-only\` (or \`kurogo test\` locally) and commit the updated manifest.`
      )
    }
  }
  return lines
}

const collapseList = (values: ReadonlyArray<string>): string | ReadonlyArray<string> | undefined =>
  values.length === 0 ? undefined : values.length === 1 ? values[0] : values

const buildReexecArgs = (
  configPath: string,
  flags: {
    readonly files: ReadonlyArray<string>
    readonly filter: ReadonlyArray<string>
    readonly tag: ReadonlyArray<string>
    readonly workers: Option.Option<number>
    readonly concurrency: Option.Option<number>
    readonly seed: Option.Option<number>
    readonly replay: Option.Option<string>
    readonly artifactsDir: Option.Option<string>
    readonly html: Option.Option<string>
    readonly reportUrl: Option.Option<string>
    readonly reporter: Option.Option<CliReporterChoice>
    readonly forbidOnly: boolean
    readonly bail: boolean
    readonly list: boolean
    readonly json: boolean
    readonly verbose: boolean
    readonly failed: boolean
    readonly import: ReadonlyArray<string>
  }
): ReadonlyArray<string> => {
  const args: Array<string> = ["test", "--config", configPath, "--no-sync"]
  for (const mod of flags.import) args.push("--import", mod)
  for (const f of flags.filter) args.push("--filter", f)
  for (const t of flags.tag) args.push("--tag", t)
  if (Option.isSome(flags.workers)) args.push("--workers", String(flags.workers.value))
  if (Option.isSome(flags.concurrency)) args.push("--concurrency", String(flags.concurrency.value))
  if (Option.isSome(flags.seed)) args.push("--seed", String(flags.seed.value))
  if (Option.isSome(flags.replay)) args.push("--replay", flags.replay.value)
  if (Option.isSome(flags.artifactsDir)) args.push("--artifacts-dir", flags.artifactsDir.value)
  if (Option.isSome(flags.html)) args.push("--html", flags.html.value)
  if (Option.isSome(flags.reportUrl)) args.push("--report-url", flags.reportUrl.value)
  if (Option.isSome(flags.reporter)) args.push("--reporter", flags.reporter.value)
  if (flags.forbidOnly) args.push("--forbid-only")
  if (flags.bail) args.push("--bail")
  if (flags.list) args.push("--list")
  if (flags.json) args.push("--json")
  if (flags.verbose) args.push("--verbose")
  if (flags.failed) args.push("--failed")
  for (const file of flags.files) args.push(file)
  return args
}

const formatDisplayCommand = (flags: {
  readonly files: ReadonlyArray<string>
  readonly filter: ReadonlyArray<string>
  readonly tag: ReadonlyArray<string>
  readonly workers: Option.Option<number>
  readonly concurrency: Option.Option<number>
  readonly seed: Option.Option<number>
  readonly replay: Option.Option<string>
  readonly artifactsDir: Option.Option<string>
  readonly html: Option.Option<string>
  readonly reportUrl: Option.Option<string>
  readonly reporter: Option.Option<CliReporterChoice>
  readonly forbidOnly: boolean
  readonly bail: boolean
  readonly json: boolean
  readonly verbose: boolean
  readonly failed: boolean
  readonly import: ReadonlyArray<string>
}): string => {
  const parts: Array<string> = ["kurogo", "test"]
  for (const mod of flags.import) parts.push("--import", CliRuntime.quoteCliArg(mod))
  for (const f of flags.filter) parts.push("--filter", CliRuntime.quoteCliArg(f))
  for (const t of flags.tag) parts.push("--tag", CliRuntime.quoteCliArg(t))
  if (Option.isSome(flags.workers)) parts.push("--workers", String(flags.workers.value))
  if (Option.isSome(flags.concurrency)) parts.push("--concurrency", String(flags.concurrency.value))
  if (Option.isSome(flags.seed)) parts.push("--seed", String(flags.seed.value))
  if (Option.isSome(flags.replay)) parts.push("--replay", CliRuntime.quoteCliArg(flags.replay.value))
  if (Option.isSome(flags.artifactsDir)) parts.push("--artifacts-dir", CliRuntime.quoteCliArg(flags.artifactsDir.value))
  if (Option.isSome(flags.html)) parts.push("--html", CliRuntime.quoteCliArg(flags.html.value))
  if (Option.isSome(flags.reportUrl)) parts.push("--report-url", CliRuntime.quoteCliArg(flags.reportUrl.value))
  if (Option.isSome(flags.reporter)) parts.push("--reporter", flags.reporter.value)
  if (flags.forbidOnly) parts.push("--forbid-only")
  if (flags.bail) parts.push("--bail")
  if (flags.json) parts.push("--json")
  if (flags.verbose) parts.push("--verbose")
  if (flags.failed) parts.push("--failed")
  for (const file of flags.files) parts.push(CliRuntime.quoteCliArg(file))
  return parts.join(" ")
}

const resolveReporterLayer = Effect.fnUntraced(function*(
  reporterOpt: Option.Option<CliReporterChoice>,
  json: boolean,
  htmlOpt: Option.Option<string>,
  reportUrlOpt: Option.Option<string>,
  cwd: string,
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  configReporter: Layer.Layer<Reporter.TestReporter, unknown, any> | undefined,
  terminalOptions: Reporter.TerminalOptions
): Effect.fn.Return<Layer.Layer<Reporter.TestReporter, unknown, any>> {
  const layers: Array<Layer.Layer<Reporter.TestReporter, unknown, any>> = []

  const isHtmlOnly = Option.isSome(reporterOpt) && reporterOpt.value === "html"
  const isGithubOnly = Option.isSome(reporterOpt) && reporterOpt.value === "github"
  const isQuietOutput = json ||
    (Option.isSome(reporterOpt) && (reporterOpt.value === "json" || reporterOpt.value === "silent"))

  const loadHtml = () => Effect.promise(() => import("../../testing/HtmlReporter.ts"))
  const loadGithub = () => Effect.promise(() => import("../../testing/GithubActionsReporter.ts"))
  const loadTern = () => Effect.promise(() => import("../../testing/TernReporter.ts"))
  const terminalLayer = Reporter.terminalWith(terminalOptions)

  if (isHtmlOnly) {
    const HtmlReporter = yield* loadHtml()
    layers.push(
      HtmlReporter.layer({
        outputPath: Option.getOrUndefined(htmlOpt),
        cwd,
        command
      })
    )
  } else if (isGithubOnly) {
    const GithubActionsReporter = yield* loadGithub()
    layers.push(
      GithubActionsReporter.layer({
        cwd,
        env,
        ...(Option.isSome(reportUrlOpt) ? { reportUrl: reportUrlOpt.value } : {})
      })
    )
    if (Option.isSome(htmlOpt)) {
      const HtmlReporter = yield* loadHtml()
      layers.push(
        HtmlReporter.layer({
          outputPath: htmlOpt.value,
          cwd,
          command
        })
      )
    }
  } else {
    let base: Layer.Layer<Reporter.TestReporter, unknown, any>
    if (Option.isSome(reporterOpt)) {
      if (reporterOpt.value === "auto") {
        const TernReporter = yield* loadTern()
        base = TernReporter.auto({ fallback: terminalLayer })
      } else if (reporterOpt.value === "tern") {
        const TernReporter = yield* loadTern()
        base = TernReporter.layer()
      } else if (reporterOpt.value === "terminal") {
        base = terminalLayer
      } else if (reporterOpt.value === "json") {
        base = Reporter.json
      } else {
        base = Reporter.silent
      }
    } else if (json) {
      base = Reporter.json
    } else if (configReporter !== undefined) {
      base = configReporter
    } else {
      const TernReporter = yield* loadTern()
      base = TernReporter.auto({ fallback: terminalLayer })
    }

    layers.push(base)

    const shouldAutoGithub = !isQuietOutput &&
      (Option.isNone(reporterOpt) || reporterOpt.value === "auto") &&
      configReporter === undefined &&
      env.GITHUB_ACTIONS === "true" &&
      env.KUROGO_GITHUB_ANNOTATIONS !== "0"
    if (shouldAutoGithub) {
      const GithubActionsReporter = yield* loadGithub()
      if (GithubActionsReporter.isGithubActions(env)) {
        layers.push(
          GithubActionsReporter.layer({
            cwd,
            env,
            ...(Option.isSome(reportUrlOpt) ? { reportUrl: reportUrlOpt.value } : {})
          })
        )
      }
    }

    if (Option.isSome(htmlOpt)) {
      const HtmlReporter = yield* loadHtml()
      layers.push(
        HtmlReporter.layer({
          outputPath: htmlOpt.value,
          cwd,
          command,
          quiet: isQuietOutput
        })
      )
    }
  }

  return layers.length === 1 ? layers[0]! : Reporter.composite(...layers)
})

const collectUnimportedErrors = (
  unimported: ReadonlyArray<string>,
  configPath: string
): ReadonlyArray<string> =>
  unimported.length === 0
    ? []
    : [
      `Unimported spec ${unimported.length === 1 ? "file" : "files"} not included in "${configPath}":\n${
        unimported.map((file) => `  - ${file}`).join("\n")
      }\nImport ${unimported.length === 1 ? "it" : "them"} in your plan or exclude from \`checkFiles\`.`
    ]

/** @internal */
export const testCommand = Command.make("test", {
  files: filesArg,
  config: configFlag,
  filter: filterFlag,
  tag: tagFlag,
  workers: workersFlag,
  concurrency: concurrencyFlag,
  seed: seedFlag,
  replay: replayFlag,
  artifactsDir: artifactsDirFlag,
  html: htmlFlag,
  reportUrl: reportUrlFlag,
  reporter: reporterFlag,
  forbidOnly: forbidOnlyFlag,
  bail: bailFlag,
  list: listFlag,
  json: jsonFlag,
  verbose: verboseFlag,
  failed: failedFlag,
  sync: syncFlag,
  check: checkFlag,
  syncOnly: syncOnlyFlag,
  import: importFlag
}).pipe(
  Command.withDescription("Sync or verify test manifests and execute your typed kurogo/testing plan."),
  Command.withHandler(Effect.fnUntraced(function*(flags) {
    const runtime = yield* CliRuntime.CliRuntimeRef
    const configPath = yield* resolveConfigPath(flags.config, runtime.cwd)
    const hasLoader = flags.import.length > 0 || CliRuntime.hasNodeLoader(runtime.execArgv, runtime.env)

    // Worker process entrypoint: skip manifests, checkFiles, and reporter; inherit config.layer + WorkerInfo
    const workerEnv = Protocol.readWorkerEnv(runtime.env)
    if (workerEnv !== undefined) {
      Protocol.clearWorkerEnv()
      const workerLoaded = yield* loadConfig(configPath, false, true, hasLoader)
      const WorkerRuntime = yield* Effect.promise(() => import("../../testing/internal/worker.ts"))
      const workerPlanInternal = Planner.getPlanInternal(workerLoaded.config.plan)
      const workerEffect = WorkerRuntime.runWorker<unknown>(workerPlanInternal, { env: workerEnv })
      const providedWorker = (
        workerLoaded.config.layer !== undefined
          // @effect-diagnostics-next-line strictEffectProvide:off CLI entry point applying dynamic user config.layer
          ? workerEffect.pipe(Effect.provide(workerLoaded.config.layer))
          : workerEffect
      ).pipe(
        Effect.provideService(Fixture.WorkerInfo, {
          index: workerEnv.workerIndex,
          count: workerEnv.workerCount
        })
      )
      // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off dynamic user config.layer requirements are erased to DefaultCliPlatformServices
      yield* (providedWorker as Effect.Effect<void, unknown, Runner.DefaultCliPlatformServices>).pipe(
        Effect.mapError((error) =>
          new CliRuntime.KurogoCliError({
            message: `Worker #${workerEnv.workerId} failed to build config layer: ${
              error instanceof Error ? error.message : String(error)
            }`
          })
        )
      )
      return
    }

    const isCi = CliRuntime.isCiEnv(runtime.env)
    const shouldSync = Option.getOrElse(flags.sync, () => !isCi)
    const allowRecovery = !flags.check && (flags.syncOnly || shouldSync)

    const lastRunStore = yield* LastRun.LastRunStore
    const needLastRun = !flags.check && !flags.syncOnly && (!isCi || flags.failed)
    const lastRun = needLastRun ? yield* lastRunStore.load(configPath) : undefined
    const failedKeys = flags.failed && lastRun !== undefined
      ? LastRun.extractFailedTestKeys(lastRun)
      : undefined
    const skipForZeroFailed = flags.failed && failedKeys !== undefined && failedKeys.length === 0

    const workerEntry: Runner.WorkerEntry | undefined = runtime.binPath !== undefined
      ? {
        _tag: "Config",
        configPath,
        binPath: runtime.binPath,
        execPath: runtime.execPath,
        execArgv: runtime.execArgv
      }
      : undefined

    const shouldPrestartWorkers = Option.isSome(flags.workers) &&
      flags.workers.value > 1 &&
      !flags.list &&
      !flags.check &&
      !flags.syncOnly &&
      !skipForZeroFailed &&
      workerEntry !== undefined

    yield* Effect.scoped(
      Effect.gen(function*() {
        const prestartWorkerCount = shouldPrestartWorkers && workerEntry !== undefined && Option.isSome(flags.workers)
          ? flags.workers.value
          : undefined
        const prestartEffect: Effect.Effect<
          Planner.PrestartedWorkerPool | undefined,
          never,
          ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
        > = prestartWorkerCount !== undefined && workerEntry !== undefined
          ? Effect.flatMap(
            Effect.promise(() => import("../../testing/internal/coordinator.ts")),
            (Coordinator) =>
              Coordinator.prestartWorkerPool({
                workerEntry,
                cwd: runtime.cwd,
                workerCount: prestartWorkerCount
              })
          )
          : Effect.succeed(undefined)

        // Spawn worker OS processes BEFORE loadConfig synchronously strips/evaluates spec TS files
        // so worker boot truly overlaps with coordinator config loading across CPU cores.
        const prestartedWorkers = yield* prestartEffect
        const loaded = yield* loadConfig(configPath, allowRecovery, false, hasLoader)
        const { config, configDir, freshLoad, recoveredManifests } = loaded
        const manifests = config.manifests ?? []
        const manifestOuts = manifests.map((m) => m.out)

        const evaluations: Array<Manifest.ManifestEvaluation> = []
        for (const manifest of manifests) {
          evaluations.push(
            yield* Manifest.evaluateManifest(configDir, manifest, { reuseLoadedModules: freshLoad, hasLoader })
          )
        }

        const invalidEvals = evaluations.filter((ev) => ev.status === "invalid")

        // --check: never writes files; verifies manifests + checkFiles and exits
        if (flags.check) {
          const unimported = config.checkFiles !== undefined
            ? yield* Manifest.checkUnimportedFiles(configDir, config.checkFiles, config.plan, manifestOuts)
            : []
          const errors = [
            ...formatStaleManifestErrors(evaluations),
            ...collectUnimportedErrors(unimported, configPath)
          ]
          const ok = errors.length === 0
          const report: Manifest.CheckReport = {
            ok,
            manifests: evaluations.map(Manifest.toCheckSummary),
            unimportedFiles: [...unimported],
            errors
          }
          if (flags.json) {
            yield* Console.log(yield* encodeCheckReportJson(report).pipe(Effect.orDie))
            if (!ok) {
              return yield* new CliRuntime.KurogoCliError({ message: "", silent: true })
            }
            return
          }
          if (!ok) {
            return yield* new CliRuntime.KurogoCliError({ message: errors.join("\n") })
          }
          const summary = evaluations.length === 0
            ? "All checks passed."
            : `All checks passed (${evaluations.length} ${
              evaluations.length === 1 ? "manifest" : "manifests"
            } up to date).`
          yield* Console.log(summary)
          return
        }

        // Fail fast on any invalid default exports before writing or running
        if (invalidEvals.length > 0) {
          yield* restoreRecoveredManifests(recoveredManifests)
          const messages = formatStaleManifestErrors(invalidEvals)
          return yield* new CliRuntime.KurogoCliError({ message: messages.join("\n") })
        }

        const staleEvals = evaluations.filter((ev) =>
          ev.status === "missing" || ev.status === "stale" || recoveredManifests.has(ev.outAbs)
        )

        // --sync-only: write stale manifests and exit without running tests
        if (flags.syncOnly) {
          for (const ev of staleEvals) {
            yield* Manifest.writeManifest(ev)
            const action = ev.status === "missing" ? "created" : "updated"
            yield* Console.log(`${action} ${ev.outRel}${formatManifestDiffSummary(ev)}`)
          }
          if (staleEvals.length === 0) {
            yield* Console.log(
              `Manifests already up to date (${evaluations.length} ${
                evaluations.length === 1 ? "manifest" : "manifests"
              }).`
            )
          }
          return
        }

        if (staleEvals.length > 0) {
          if (!shouldSync) {
            return yield* new CliRuntime.KurogoCliError({
              message: formatStaleManifestErrors(staleEvals).join("\n")
            })
          }

          for (const ev of staleEvals) {
            yield* Manifest.writeManifest(ev)
            if (!flags.json) {
              const action = ev.status === "missing" ? "created" : "updated"
              yield* Console.error(`${action} ${ev.outRel}${formatManifestDiffSummary(ev)}`)
            }
          }

          if (runtime.binPath === undefined) {
            return yield* new CliRuntime.KurogoCliError({
              message:
                `Updated manifests on disk, but could not determine CLI binary path to re-exec. Re-run \`kurogo test\`.`
            })
          }

          // Dispose any prestarted worker pool before spawning the re-exec child so
          // stale worker processes and the parent TCP server do not stay alive during re-exec.
          if (prestartedWorkers !== undefined) {
            yield* prestartedWorkers.dispose
          }

          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const reexecArgs = buildReexecArgs(configPath, flags)
          const exitCode = yield* spawner.exitCode(
            ChildProcess.make(runtime.execPath, [...runtime.execArgv, runtime.binPath, ...reexecArgs], {
              cwd: runtime.cwd,
              ...(flags.import.length > 0
                ? { env: { [CliRuntime.IMPORT_APPLIED_ENV]: "1" }, extendEnv: true }
                : {}),
              stdin: "inherit",
              stdout: "inherit",
              stderr: "inherit"
            })
          ).pipe(
            Effect.mapError((error) =>
              new CliRuntime.KurogoCliError({
                message: `Failed to re-exec kurogo test after updating manifests: ${error.message}`
              })
            )
          )

          if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
            return yield* new CliRuntime.KurogoCliError({
              message: "",
              exitCode: Number(exitCode),
              silent: true
            })
          }
          return
        }

        const unimported = config.checkFiles !== undefined
          ? yield* Manifest.checkUnimportedFiles(configDir, config.checkFiles, config.plan, manifestOuts)
          : []
        const preRunErrors = collectUnimportedErrors(unimported, configPath)

        const filter = collapseList(flags.filter)
        const tag = collapseList(flags.tag)
        const files = collapseList(flags.files)
        const isNarrowed = flags.files.length > 0 ||
          flags.filter.length > 0 ||
          flags.tag.length > 0 ||
          failedKeys !== undefined

        const runOpts: Planner.RunOptionsInternal = {
          cwd: runtime.cwd,
          ...(filter !== undefined ? { filter } : {}),
          ...(tag !== undefined ? { tag } : {}),
          ...(files !== undefined ? { files } : {}),
          ...(failedKeys !== undefined ? { testKeys: failedKeys } : {}),
          ...(Option.isSome(flags.seed) ? { seed: flags.seed.value } : {}),
          ...(Option.isSome(flags.replay) ? { replay: flags.replay.value } : {}),
          ...(flags.forbidOnly ? { forbidOnly: true } : {}),
          ...(flags.bail ? { bail: true } : {}),
          ...(Option.isSome(flags.artifactsDir) ? { artifactsDir: flags.artifactsDir.value } : {}),
          ...(Option.isSome(flags.workers) ? { workers: flags.workers.value } : {}),
          ...(Option.isSome(flags.concurrency) ? { concurrency: flags.concurrency.value } : {}),
          ...(workerEntry !== undefined ? { workerEntry } : {}),
          ...(prestartedWorkers !== undefined ? { _prestartedWorkers: prestartedWorkers } : {}),
          ...(preRunErrors.length > 0 ? { preRunErrors } : {})
        }

        const planInternal = Planner.getPlanInternal(config.plan)

        if (flags.list) {
          if (flags.failed && lastRun === undefined && !flags.json) {
            yield* Console.error("No previous run cached; listing all matched tests.")
          }
          const planned = Planner.planTests(planInternal, runOpts)
          const listed: Runner.ListReport = planned.preRunFailures.length > 0
            ? {
              total: 0,
              skipped: 0,
              preRunFailures: planned.preRunFailures,
              tests: []
            }
            : {
              total: planned.tests.length,
              skipped: planned.tests.filter((t) => t.skipped).length,
              preRunFailures: [],
              tests: planned.tests
            }

          if (flags.json) {
            yield* Console.log(yield* encodeListReportJson(listed).pipe(Effect.orDie))
          } else if (listed.preRunFailures.length > 0) {
            yield* Console.error(
              listed.preRunFailures.map((pre) => `PRE-RUN ERROR [${pre._tag}]: ${pre.message}`).join("\n")
            )
          } else {
            yield* Console.log(formatListTerminal(listed))
          }

          if (listed.preRunFailures.length > 0) {
            return yield* new CliRuntime.KurogoCliError({ message: "", silent: true })
          }
          return
        }

        const isJsonOut = flags.json || (Option.isSome(flags.reporter) && flags.reporter.value === "json")
        const isSilentOut = Option.isSome(flags.reporter) && flags.reporter.value === "silent"

        let precomputedPlan: Planner.PlannedRun | undefined = undefined
        if (skipForZeroFailed && preRunErrors.length === 0) {
          if (flags.forbidOnly) {
            precomputedPlan = Planner.planTests(planInternal, runOpts)
          }
          if (precomputedPlan === undefined || precomputedPlan.preRunFailures.length === 0) {
            if (isJsonOut && Option.isNone(flags.html)) {
              yield* Console.log(
                yield* encodeRunReportJson({
                  passed: 0,
                  flaky: 0,
                  failed: 0,
                  skipped: 0,
                  blocked: 0,
                  total: 0,
                  durationMs: 0,
                  ...(Option.isSome(flags.seed) ? { seed: flags.seed.value } : {}),
                  preRunFailures: [],
                  teardownFailures: [],
                  results: []
                }).pipe(Effect.orDie)
              )
              return
            }
            if (isSilentOut && Option.isNone(flags.html)) {
              return
            }
            if (
              Option.isNone(flags.html) &&
              config.reporter === undefined &&
              (Option.isNone(flags.reporter) ||
                flags.reporter.value === "auto" ||
                flags.reporter.value === "terminal")
            ) {
              yield* Console.log("No previously failed tests to run.")
              return
            }
          }
        }

        if (flags.failed && lastRun === undefined && !isJsonOut && !isSilentOut) {
          yield* Console.error("No previous run cached; running all matched tests.")
        }

        const plannedRun = precomputedPlan ?? Planner.planTests(planInternal, runOpts)
        const execOpts: Planner.RunOptionsInternal = { ...runOpts, _plannedRun: plannedRun }

        const previousRun = lastRun !== undefined ? LastRun.toPreviousRunMap(lastRun) : undefined
        const terminalOptions: Reporter.TerminalOptions = {
          cwd: runtime.cwd,
          verbosity: flags.verbose ? "verbose" : "compact",
          ...(previousRun !== undefined ? { previousRun } : {}),
          showMatched: isNarrowed
        }

        const command = formatDisplayCommand(flags)
        const reporterLayer = yield* resolveReporterLayer(
          flags.reporter,
          flags.json,
          flags.html,
          flags.reportUrl,
          runtime.cwd,
          command,
          runtime.env,
          config.reporter,
          terminalOptions
        )

        const executeEffect = Effect.flatMap(Reporter.TestReporter, (reporter) =>
          Engine.executePlan<unknown>(
            planInternal,
            execOpts,
            (event) => reporter.onEvent(event),
            reporter.onArtifact
          )).pipe(
            // @effect-diagnostics-next-line strictEffectProvide:off CLI entry point applying dynamic reporterLayer
            Effect.provide(reporterLayer)
          )

        const providedEffect = config.layer !== undefined
          // @effect-diagnostics-next-line strictEffectProvide:off CLI entry point applying dynamic user config.layer
          ? executeEffect.pipe(Effect.provide(config.layer))
          : executeEffect

        const report = yield* (providedEffect as Effect.Effect<
          Reporter.RunReport,
          unknown,
          Runner.DefaultCliPlatformServices
        >).pipe(
          Effect.mapError((error) =>
            new CliRuntime.KurogoCliError({
              message: `Failed to build config layer or reporter: ${
                error instanceof Error && error.message.length > 0 ? error.message : String(error)
              }`
            })
          )
        )

        if (!isCi && report.preRunFailures.length === 0 && !skipForZeroFailed) {
          const isFullRun = !isNarrowed &&
            !(flags.bail && (report.failed > 0 || report.blocked > 0)) &&
            !plannedRun.hasActiveOnly &&
            report.total >= plannedRun.totalTests
          yield* lastRunStore.save(configPath, lastRun, report, isFullRun)
        }

        const hasFailure = report.failed > 0 ||
          report.blocked > 0 ||
          report.preRunFailures.length > 0 ||
          report.teardownFailures.length > 0

        if (hasFailure) {
          return yield* new CliRuntime.KurogoCliError({ message: "", silent: true })
        }
      })
    )
  }))
)
