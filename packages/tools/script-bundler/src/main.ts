/**
 * The `scriptgen` command-line program.
 *
 * Bundles browser-side TypeScript entrypoints via {@link Bundler.generateModule}
 * and writes a generated TypeScript module to `--out` (or verifies freshness
 * with `--check`).
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Runtime from "effect/Runtime"
import * as Bundler from "./Bundler.ts"

/**
 * Bundling, filesystem, or `--check` failure. Exits with code `1`.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class ScriptBundlerCliError extends Data.TaggedError("ScriptBundlerCliError")<{
  readonly message: string
}> {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const entryFlag = Flag.String("entry").pipe(
  Flag.withAlias("e"),
  Flag.withDescription("Entrypoint mapping in NAME=PATH format (repeatable)"),
  Flag.between(1, 64)
)

const outFlag = Flag.String("out").pipe(
  Flag.withAlias("o"),
  Flag.withDescription("Output file path for the generated TypeScript module")
)

const tsconfigFlag = Flag.String("tsconfig").pipe(
  Flag.withDescription("Path to the tsconfig.json used when bundling browser scripts"),
  Flag.optional
)

const minifyFlag = Flag.Boolean("minify").pipe(
  Flag.withDescription("Minify bundled browser script expressions"),
  Flag.withDefault(false)
)

const formatFlag = Flag.Literals("format", ["ts", "esm"]).pipe(
  Flag.withDescription("Output module format: ts (default) or esm"),
  Flag.withDefault("ts")
)

const checkFlag = Flag.Boolean("check").pipe(
  Flag.withDescription("Write nothing; exit 1 if the generated file is missing or out of date"),
  Flag.withDefault(false)
)

const parseEntrySpec = (
  raw: string,
  path: Path.Path
): Effect.Effect<Bundler.ScriptEntry, CliError.UserError> => {
  const sep = raw.indexOf("=")
  const name = sep > 0 ? raw.slice(0, sep).trim() : ""
  const rawPath = sep > 0 ? raw.slice(sep + 1).trim() : ""
  if (sep <= 0 || name.length === 0 || rawPath.length === 0) {
    return Effect.fail(
      new CliError.UserError({
        cause: `Invalid --entry "${raw}". Expected NAME=PATH format.`
      })
    )
  }
  const input = path.resolve(rawPath)
  return Effect.succeed({ name, input })
}

const readOptionalFile = (
  fs: FileSystem.FileSystem,
  target: string
): Effect.Effect<string | undefined, ScriptBundlerCliError> =>
  fs.readFileString(target).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(undefined)
        : Effect.fail(new ScriptBundlerCliError({ message: `Failed to read "${target}": ${error.message}` }))
    )
  )

const root = Command.make("scriptgen", {
  entry: entryFlag,
  out: outFlag,
  tsconfig: tsconfigFlag,
  minify: minifyFlag,
  format: formatFlag,
  check: checkFlag
}).pipe(
  Command.withDescription("Bundle browser-side TypeScript scripts with Rolldown into a generated module."),
  Command.withHandler(Effect.fnUntraced(function*(flags) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const entries: Array<Bundler.ScriptEntry> = []
    for (const raw of flags.entry) {
      entries.push(yield* parseEntrySpec(raw, path))
    }

    const tsconfig = Option.isSome(flags.tsconfig) ? path.resolve(flags.tsconfig.value) : undefined
    const generate = flags.format === "esm"
      ? Bundler.generateEsmModule(entries, { tsconfig, minify: flags.minify })
      : Bundler.generateModule(entries, { tsconfig, minify: flags.minify })
    const generated = yield* generate.pipe(
      Effect.mapError((error) => new ScriptBundlerCliError({ message: error.message }))
    )

    const outFile = path.resolve(flags.out)

    if (flags.check) {
      const existing = yield* readOptionalFile(fs, outFile)
      if (existing !== generated) {
        yield* Console.log(`out of date ${flags.out}`)
        return yield* new ScriptBundlerCliError({
          message: `Generated browser scripts file "${flags.out}" is out of date.`
        })
      }
      return
    }

    const outDir = path.dirname(outFile)
    yield* fs.makeDirectory(outDir, { recursive: true }).pipe(
      Effect.mapError((error) =>
        new ScriptBundlerCliError({ message: `Failed to create output directory "${outDir}": ${error.message}` })
      )
    )

    if (flags.format === "esm" && outFile.endsWith(".js")) {
      yield* fs.remove(`${outFile}.map`, { force: true }).pipe(Effect.ignore)
    }

    const existing = yield* readOptionalFile(fs, outFile)
    if (existing === generated) return

    yield* fs.writeFileString(outFile, generated).pipe(
      Effect.mapError((error) =>
        new ScriptBundlerCliError({ message: `Failed to write "${outFile}": ${error.message}` })
      )
    )
    yield* Console.log(`${existing === undefined ? "created" : "updated"} ${flags.out}`)
  }))
)

/**
 * Runs the `scriptgen` command-line program.
 *
 * **Details**
 *
 * Invalid CLI usage exits with code `2`; bundling, filesystem, or `--check`
 * failures exit with code `1`.
 *
 * @stability experimental
 * @category running
 * @since 0.1.0
 */
export const run: Effect.Effect<
  void,
  CliError.CliError | ScriptBundlerCliError,
  Command.Environment
> = Command.run(root, { version: "0.0.0" }).pipe(
  Effect.mapError((error) =>
    CliError.isCliError(error) && Runtime.getErrorExitCode(error) !== 0
      ? Object.assign(error, { [Runtime.errorExitCode]: 2 })
      : error
  ),
  Effect.tapError((error) => CliError.isCliError(error) ? Effect.void : Console.error(error.message))
)
