import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fnv1a from "effect/encoding/Fnv1a"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Ref from "effect/Ref"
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
const encodeLastRunJson = Schema.encodeEffect(LastRunStateJson)

const hashConfigPath = (configPath: string): string =>
  Fnv1a.hash64(TestingRuntime.normalizeSlashPath(configPath)).toString(16).padStart(16, "0")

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
 * Internal CLI service for loading and persisting uncommitted per-config
 * last-run test outcome snapshots.
 *
 * @internal
 */
export class LastRunStore extends Context.Service<LastRunStore, {
  readonly load: (configPath: string) => Effect.Effect<LastRunState | undefined>
  readonly save: (
    configPath: string,
    previous: LastRunState | undefined,
    report: Reporter.RunReport,
    isFullRun: boolean
  ) => Effect.Effect<void>
}>()("kurogo/internal/cli/LastRunStore") {
  /**
   * Filesystem-backed store writing atomic snapshots under the nearest ancestor
   * `node_modules/.cache/kurogo/`. Fails open on missing, corrupt, or
   * unwritable cache paths so cache errors never fail a test run.
   */
  static readonly layer: Layer.Layer<LastRunStore, never, FileSystem.FileSystem | Path.Path> = Layer.effect(
    LastRunStore,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const resolvedPaths = new Map<string, string>()

      const resolveCachePath = Effect.fnUntraced(function*(configPath: string) {
        const resolvedConfig = pathSvc.resolve(configPath)
        const cached = resolvedPaths.get(resolvedConfig)
        if (cached !== undefined) return cached

        let dir = pathSvc.dirname(resolvedConfig)
        while (true) {
          const nm = pathSvc.join(dir, "node_modules")
          const statOpt = yield* fs.stat(nm).pipe(Effect.option)
          if (Option.isSome(statOpt) && statOpt.value.type === "Directory") {
            const cachePath = pathSvc.join(nm, ".cache", "kurogo", `last-run-${hashConfigPath(resolvedConfig)}.json`)
            resolvedPaths.set(resolvedConfig, cachePath)
            return cachePath
          }
          const parent = pathSvc.dirname(dir)
          if (parent === dir) return undefined
          dir = parent
        }
      })

      const load = Effect.fnUntraced(function*(configPath: string) {
        const cachePath = yield* resolveCachePath(configPath)
        if (cachePath === undefined) return undefined
        const rawOpt = yield* fs.readFileString(cachePath).pipe(Effect.option)
        if (Option.isNone(rawOpt)) return undefined
        return Option.getOrUndefined(decodeLastRunJson(rawOpt.value))
      })

      const save = Effect.fnUntraced(function*(
        configPath: string,
        previous: LastRunState | undefined,
        report: Reporter.RunReport,
        isFullRun: boolean
      ) {
        const cachePath = yield* resolveCachePath(configPath)
        if (cachePath === undefined) return
        const updatedAt = yield* Clock.currentTimeMillis
        const dir = pathSvc.dirname(cachePath)

        yield* Effect.scoped(
          Effect.gen(function*() {
            const nextState = mergeLastRunState(previous, report, { isFullRun, updatedAt })
            const serialized = yield* encodeLastRunJson(nextState)
            yield* fs.makeDirectory(dir, { recursive: true })
            const tmpPath = yield* fs.makeTempFileScoped({
              directory: dir,
              prefix: "last-run-",
              suffix: ".tmp"
            })
            yield* fs.writeFileString(tmpPath, serialized)
            yield* fs.rename(tmpPath, cachePath)
          })
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.void
          )
        )
      })

      return LastRunStore.of({ load, save })
    })
  )

  /**
   * In-memory store for isolated CLI tests without touching the filesystem.
   */
  static readonly layerMemory = (
    initial?: Readonly<Record<string, LastRunState>> | undefined
  ): Layer.Layer<LastRunStore> =>
    Layer.effect(
      LastRunStore,
      Effect.gen(function*() {
        const entries = new Map<string, LastRunState>()
        if (initial !== undefined) {
          for (const [key, value] of Object.entries(initial)) {
            entries.set(TestingRuntime.normalizeSlashPath(key), value)
          }
        }
        const stateRef = yield* Ref.make(entries)

        const load = Effect.fnUntraced(function*(configPath: string) {
          const map = yield* Ref.get(stateRef)
          return map.get(TestingRuntime.normalizeSlashPath(configPath))
        })

        const save = Effect.fnUntraced(function*(
          configPath: string,
          previous: LastRunState | undefined,
          report: Reporter.RunReport,
          isFullRun: boolean
        ) {
          const updatedAt = yield* Clock.currentTimeMillis
          const nextState = mergeLastRunState(previous, report, { isFullRun, updatedAt })
          yield* Ref.update(stateRef, (prev) => {
            const next = new Map(prev)
            next.set(TestingRuntime.normalizeSlashPath(configPath), nextState)
            return next
          })
        })

        return LastRunStore.of({ load, save })
      })
    )
}
