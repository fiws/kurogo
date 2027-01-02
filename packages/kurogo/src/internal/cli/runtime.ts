import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Runtime from "effect/Runtime"
import * as TestingRuntime from "../../testing/internal/runtime.ts"

/**
 * Internal environment guard set by `bin.ts` and manifest auto-sync re-execs
 * to indicate CLI `--import` flags have already been applied to `execArgv`.
 * Cleared immediately on child process startup so downstream processes (such as
 * `AppServer.command`) never inherit it.
 *
 * Must stay in sync with `IMPORT_APPLIED_ENV` in `src/bin.ts`.
 *
 * @internal
 */
export const IMPORT_APPLIED_ENV = "KUROGO_IMPORT_APPLIED"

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
export interface CliRuntimeService {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly binPath: string | undefined
  readonly execPath: string
  readonly execArgv: ReadonlyArray<string>
}

/** @internal */
export interface RawImportFailure {
  readonly code: string | undefined
  readonly message: string
}

/** @internal */
export const toRawImportFailure = (error: unknown): RawImportFailure => ({
  code: Predicate.isObject(error) && Predicate.isString(error.code) ? error.code : undefined,
  message: error instanceof Error ? error.message : String(error)
})

const NODE_LOADER_FLAG_RE =
  /(?:^|\s)(?:--import(?:=|\s)|--loader(?:=|\s)|--experimental-loader(?:=|\s)|--require(?:=|\s)|-r\s)/

/**
 * Returns `true` when Node was started with a preload/loader flag via
 * `execArgv` or `NODE_OPTIONS` (e.g. `--import tsx`).
 *
 * @internal
 */
export const hasNodeLoader = (
  execArgv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>
): boolean => {
  for (const arg of execArgv) {
    if (
      arg === "--import" ||
      arg.startsWith("--import=") ||
      arg === "--loader" ||
      arg.startsWith("--loader=") ||
      arg === "--experimental-loader" ||
      arg.startsWith("--experimental-loader=") ||
      arg === "--require" ||
      arg.startsWith("--require=") ||
      arg === "-r"
    ) {
      return true
    }
  }
  const nodeOptions = env.NODE_OPTIONS
  return nodeOptions !== undefined && NODE_LOADER_FLAG_RE.test(nodeOptions)
}

const LOADER_HINT_ERROR_CODES = new Set<string>([
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
  "ERR_UNKNOWN_FILE_EXTENSION"
])

/**
 * Returns an actionable hint pointing users to `--import tsx` when a module
 * load fails under Node's built-in TypeScript loader without a custom loader.
 *
 * @internal
 */
export const formatNodeLoaderHint = (
  error: RawImportFailure,
  hasLoader: boolean
): string | undefined => {
  if (hasLoader || error.code === undefined || !LOADER_HINT_ERROR_CODES.has(error.code)) {
    return undefined
  }
  return "Hint: Node's built-in TypeScript loader requires explicit .ts extensions and does not resolve tsconfig paths, JSX, or non-erasable TypeScript syntax. Pass `--import tsx` (e.g. `kurogo test --import tsx`) to use a TypeScript loader."
}

/** @internal */
export const quoteCliArg = (value: string): string => /^[\w./:@=+-]+$/.test(value) ? value : JSON.stringify(value)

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

const readProcessCliRuntime = (binPath?: string | undefined): CliRuntimeService => {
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
export class CliRuntime extends Context.Service<CliRuntime, CliRuntimeService>()(
  "kurogo/internal/cli/CliRuntime"
) {
  static readonly layer = (binPath?: string | undefined): Layer.Layer<CliRuntime> =>
    Layer.sync(CliRuntime, () => readProcessCliRuntime(binPath))
}
