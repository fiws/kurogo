import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Runtime from "effect/Runtime"
import * as TestingRuntime from "../../testing/internal/runtime.ts"

/**
 * CLI execution error with explicit exit code (`1` by default).
 *
 * When `silent` is `true`, the failure was already reported via structured
 * output (e.g. a test reporter or `--json` check output) so the top-level CLI
 * runner does not print a duplicate error line.
 *
 * @internal
 */
export class KurogoCliError extends Data.TaggedError("KurogoCliError")<{
  readonly message: string
  readonly exitCode?: number | undefined
  readonly silent?: boolean | undefined
}> {
  override get [Runtime.errorExitCode](): number {
    return this.exitCode ?? 1
  }
  override readonly [Runtime.errorReported] = false
}

/** @internal */
export interface CliRuntime {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly binPath: string | undefined
  readonly execPath: string
  readonly execArgv: ReadonlyArray<string>
}

interface NodeLikeProcess {
  readonly cwd?: (() => string) | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly execPath?: string | undefined
  readonly execArgv?: ReadonlyArray<string> | undefined
  readonly argv?: ReadonlyArray<string> | undefined
}

const getNodeLikeProcess = (): NodeLikeProcess | undefined =>
  (globalThis as { readonly process?: NodeLikeProcess | undefined }).process

/** @internal */
export const fileUrlToPath = (url: string): string => {
  if (!url.startsWith("file://")) return TestingRuntime.normalizeSlashPath(url)
  try {
    const parsed = new URL(url)
    let pathname = decodeURIComponent(parsed.pathname)
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1)
    }
    return pathname
  } catch {
    return TestingRuntime.normalizeSlashPath(url.slice("file://".length))
  }
}

/** @internal */
export const pathToFileUrl = (absPath: string, query?: string | undefined): string => {
  const slash = TestingRuntime.normalizeSlashPath(absPath)
  const prefixed = slash.startsWith("/") ? slash : `/${slash}`
  const encoded = prefixed
    .split("/")
    .map((segment, index) => (index === 1 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join("/")
  return query !== undefined && query.length > 0 ? `file://${encoded}?${query}` : `file://${encoded}`
}

/** @internal */
export const isCiEnv = (env: Readonly<Record<string, string | undefined>>): boolean => {
  const ci = env.CI
  return ci !== undefined && ci !== "" && ci !== "0" && ci.toLowerCase() !== "false"
}

/** @internal */
export const defaultCliRuntime = (binPath?: string | undefined): CliRuntime => {
  const proc = getNodeLikeProcess()
  let cwd = "."
  try {
    cwd = proc?.cwd?.() ?? "."
  } catch {
    cwd = "."
  }
  return {
    cwd,
    env: proc?.env ?? {},
    binPath: binPath ?? proc?.argv?.[1],
    execPath: proc?.execPath ?? "node",
    execArgv: proc?.execArgv ?? []
  }
}

/** @internal */
export const CliRuntimeRef: Context.Reference<CliRuntime> = Context.Reference<CliRuntime>(
  "kurogo/internal/cli/CliRuntime",
  {
    defaultValue: () => defaultCliRuntime()
  }
)
