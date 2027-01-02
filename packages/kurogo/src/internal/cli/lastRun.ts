import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as TestingRuntime from "../../testing/internal/runtime.ts"
import type * as Reporter from "../../testing/Reporter.ts"

/** @internal */
export const LastRunTestEntry = Schema.Struct({
  status: Schema.Literals(["passed", "failed", "skipped", "blocked"]),
  flaky: Schema.optional(Schema.Boolean),
  failureTag: Schema.optional(Schema.String),
  assertionCount: Schema.Int,
  durationMs: Schema.Number,
  site: Schema.String
})

/** @internal */
export type LastRunTestEntry = typeof LastRunTestEntry.Type

/** @internal */
export const LastRunState = Schema.Struct({
  version: Schema.Literal(1),
  updatedAt: Schema.Number,
  tests: Schema.Record(Schema.String, LastRunTestEntry)
})

/** @internal */
export type LastRunState = typeof LastRunState.Type

const LastRunStateJson = Schema.fromJsonString(LastRunState)
const decodeLastRunJson = Schema.decodeUnknownOption(LastRunStateJson)
const encodeLastRunJson = Schema.encodeSync(LastRunStateJson)

let tmpFileCounter = 0

const getProcessPid = (): number => {
  if (!("process" in globalThis)) return 0
  const proc: unknown = Reflect.get(globalThis, "process")
  if (!Predicate.isObject(proc) || !("pid" in proc)) return 0
  return Predicate.isNumber(proc.pid) ? proc.pid : 0
}

/**
 * Deterministic 64-bit FNV-1a pair hex hash for isolating per-config cache files.
 *
 * @internal
 */
export const hashConfigPath = (configPath: string): string => {
  const normalized = TestingRuntime.normalizeSlashPath(configPath)
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code ^ ((i + 1) & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
}

/**
 * Resolves the uncommitted cache file path under the nearest ancestor
 * `node_modules/.cache/kurogo/`. Returns `undefined` when no `node_modules`
 * directory exists in the ancestry so untracked files are never created inside
 * a project root.
 *
 * @internal
 */
export const resolveCachePath = Effect.fnUntraced(function*(
  configPath: string
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const resolvedConfig = pathSvc.resolve(configPath)
  let dir = pathSvc.dirname(resolvedConfig)

  while (true) {
    const nm = pathSvc.join(dir, "node_modules")
    const statOpt = yield* fs.stat(nm).pipe(Effect.option)
    if (Option.isSome(statOpt) && statOpt.value.type === "Directory") {
      return pathSvc.join(nm, ".cache", "kurogo", `last-run-${hashConfigPath(resolvedConfig)}.json`)
    }
    const parent = pathSvc.dirname(dir)
    if (parent === dir) {
      return undefined
    }
    dir = parent
  }
})

/**
 * Loads and validates the previous run snapshot, failing open (`undefined`)
 * when absent, unreadable, or corrupt.
 *
 * @internal
 */
export const loadLastRun = Effect.fnUntraced(function*(
  cachePath: string | undefined
): Effect.fn.Return<LastRunState | undefined, never, FileSystem.FileSystem> {
  if (cachePath === undefined) return undefined
  const fs = yield* FileSystem.FileSystem
  const rawOpt = yield* fs.readFileString(cachePath).pipe(Effect.option)
  if (Option.isNone(rawOpt)) return undefined
  return Option.getOrUndefined(decodeLastRunJson(rawOpt.value))
})

/**
 * Converts a saved {@link LastRunState} into the lookup map consumed by
 * `Reporter.terminalWith({ previousRun })`.
 *
 * @internal
 */
export const toPreviousRunMap = (
  state: LastRunState
): ReadonlyMap<string, Reporter.PreviousTestOutcome> => {
  const map = new Map<string, Reporter.PreviousTestOutcome>()
  for (const [key, entry] of Object.entries(state.tests)) {
    map.set(key, {
      status: entry.status,
      ...(entry.flaky === true ? { flaky: true } : {}),
      ...(entry.failureTag !== undefined ? { failureTag: entry.failureTag } : {}),
      assertionCount: entry.assertionCount
    })
  }
  return map
}

/**
 * Extracts stable test keys for all failed or blocked tests from a previous run.
 *
 * @internal
 */
export const extractFailedTestKeys = (state: LastRunState): ReadonlyArray<string> => {
  const failed: Array<string> = []
  for (const [key, entry] of Object.entries(state.tests)) {
    if (entry.status === "failed" || entry.status === "blocked") {
      failed.push(key)
    }
  }
  return failed
}

const outcomeSeverity = (entry: LastRunTestEntry): number => {
  if (entry.status === "failed") return 4
  if (entry.status === "blocked") return 3
  if (entry.status === "passed") return entry.flaky === true ? 2 : 1
  return 0
}

/**
 * Merges a completed {@link Reporter.RunReport} into the prior {@link LastRunState}.
 *
 * Full unfiltered runs replace the table (pruning deleted or renamed tests).
 * Partial runs (filtered, `--failed`, `--bail`, or `Spec.only`) upsert executed
 * tests while preserving prior entries for unexecuted tests.
 *
 * @internal
 */
export const mergeLastRunState = (
  previous: LastRunState | undefined,
  report: Reporter.RunReport,
  options: {
    readonly isFullRun: boolean
    readonly updatedAt: number
  }
): LastRunState => {
  const tests: Record<string, LastRunTestEntry> = options.isFullRun || previous === undefined
    ? {}
    : { ...previous.tests }
  const writtenInRun = new Set<string>()

  for (const r of report.results) {
    const key = TestingRuntime.stableTestKey(r.path)
    const nextEntry: LastRunTestEntry = {
      status: r.status,
      ...(r.flaky === true ? { flaky: true } : {}),
      ...(r.failure !== undefined ? { failureTag: r.failure._tag } : {}),
      assertionCount: r.assertionCount,
      durationMs: r.durationMs,
      site: r.site
    }
    if (writtenInRun.has(key)) {
      const existing = tests[key]
      if (existing !== undefined && outcomeSeverity(existing) > outcomeSeverity(nextEntry)) {
        continue
      }
    } else {
      writtenInRun.add(key)
    }
    tests[key] = nextEntry
  }

  return {
    version: 1,
    updatedAt: options.updatedAt,
    tests
  }
}

/**
 * Atomically persists a {@link LastRunState} snapshot to disk, ignoring I/O
 * failures so cache errors never fail a test run.
 *
 * @internal
 */
export const saveLastRun = Effect.fnUntraced(function*(
  cachePath: string | undefined,
  previous: LastRunState | undefined,
  report: Reporter.RunReport,
  isFullRun: boolean
): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  if (cachePath === undefined) return
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const updatedAt = yield* Clock.currentTimeMillis
  const dir = pathSvc.dirname(cachePath)
  const tmpPath = `${cachePath}.${getProcessPid()}.${++tmpFileCounter}.tmp`
  let wroteTmp = false

  yield* Effect.gen(function*() {
    const nextState = mergeLastRunState(previous, report, { isFullRun, updatedAt })
    const serialized = encodeLastRunJson(nextState)
    yield* fs.makeDirectory(dir, { recursive: true })
    wroteTmp = true
    yield* fs.writeFileString(tmpPath, serialized)
    yield* fs.rename(tmpPath, cachePath)
    wroteTmp = false
  }).pipe(
    Effect.catchCause((cause) => {
      const cleanup = wroteTmp
        ? Effect.uninterruptible(fs.remove(tmpPath, { force: true }).pipe(Effect.ignore))
        : Effect.void
      return Cause.hasInterruptsOnly(cause)
        ? Effect.andThen(cleanup, Effect.failCause(cause as Cause.Cause<never>))
        : cleanup
    })
  )
})
