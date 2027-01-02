import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Runtime from "effect/Runtime"
import type * as Runner from "../../testing/Runner.ts"
import { initCommand } from "./init.ts"
import type * as LastRun from "./lastRun.ts"
import type * as CliRuntime from "./runtime.ts"
import { testCommand } from "./test.ts"

/** @internal */
export const CLI_VERSION = "0.4.3"

/**
 * Root `kurogo` CLI command composing `init` and `test` (extensible for future
 * subcommands such as `install`).
 *
 * @internal
 */
export const root = Command.make("kurogo").pipe(
  Command.withDescription("Kurogo CLI for bootstrapping and running typed Effect browser test suites."),
  Command.withSubcommands([initCommand, testCommand])
)

/**
 * Executes the `kurogo` CLI program.
 *
 * Invalid CLI usage exits with code `2`; test, config, manifest, or init
 * failures exit with code `1`.
 *
 * @internal
 */
export const run: Effect.Effect<
  void,
  CliError.CliError | CliRuntime.KurogoCliError,
  Command.Environment | Runner.DefaultCliPlatformServices | LastRun.LastRunStore | CliRuntime.CliRuntime
> = Command.run(root, { version: CLI_VERSION }).pipe(
  Effect.mapError((error) =>
    CliError.isCliError(error) && Runtime.getErrorExitCode(error) !== 0
      ? Object.assign(error, { [Runtime.errorExitCode]: 2 })
      : error
  ),
  Effect.tapError((error) => {
    if (CliError.isCliError(error)) return Effect.void
    if (error.silent === true || error.message.length === 0) return Effect.void
    return Console.error(error.message)
  })
)
