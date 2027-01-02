/**
 * On-the-fly cached loader for workspace browser scripts.
 *
 * Used during development when running `kurogo` directly from TypeScript
 * sources (and by `docs-site` Vite dev/build) so edits under
 * `packages/kurogo/browser-scripts/` take effect automatically without running
 * a manual codegen step.
 *
 * On cache hits, Rolldown is never imported.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import type * as Bundler from "./Bundler.ts"

/**
 * Bundled browser script expressions required by `kurogo` at runtime.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface KurogoBrowserScripts {
  readonly DOM_WAIT_UNTIL_EXPR: string
  readonly LOCATOR_HELPER_EXPR: string
  readonly CLOCK_INSTALL_EXPR: string
  readonly CLOCK_INVOKE_EXPR: string
}

/**
 * Options for {@link loadCachedScripts}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LoadCachedScriptsOptions extends Bundler.BundleOptions {
  readonly entries: ReadonlyArray<Bundler.ScriptEntry>
  readonly cacheFile?: string | undefined
  readonly extraWatchFiles?: ReadonlyArray<string> | undefined
}

/**
 * Result returned by {@link loadCachedScripts}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LoadCachedScriptsResult {
  readonly scripts: ReadonlyArray<Bundler.BundledScript>
  readonly watchFiles: ReadonlyArray<string>
  readonly fromCache: boolean
}

const CACHE_VERSION = 1

const CacheFileStatSchema = Schema.Struct({
  path: Schema.String,
  mtimeMs: Schema.Number,
  size: Schema.String,
  ino: Schema.optional(Schema.String)
})

type CacheFileStat = typeof CacheFileStatSchema.Type

const CacheEntrySpecSchema = Schema.Struct({
  name: Schema.String,
  input: Schema.String
})

const CachePayloadSchema = Schema.Struct({
  version: Schema.Literal(CACHE_VERSION),
  tsconfig: Schema.optional(Schema.String),
  minify: Schema.Boolean,
  target: Schema.String,
  entries: Schema.Array(CacheEntrySpecSchema),
  files: Schema.Array(CacheFileStatSchema),
  scripts: Schema.Record(Schema.String, Schema.String)
})

type CachePayload = typeof CachePayloadSchema.Type

const CachePayloadJson = Schema.fromJsonString(CachePayloadSchema)
const decodeCachePayload = Schema.decodeUnknownOption(CachePayloadJson)
const encodeCachePayload = Schema.encodeSync(CachePayloadJson)

const statTrackedFile = (
  fs: FileSystem.FileSystem,
  filePath: string
): Effect.Effect<Option.Option<CacheFileStat>> =>
  fs.stat(filePath).pipe(
    Effect.map((info) =>
      Option.some<CacheFileStat>({
        path: filePath,
        mtimeMs: Option.isSome(info.mtime) ? info.mtime.value.getTime() : -1,
        size: String(info.size),
        ...(Option.isSome(info.ino) ? { ino: String(info.ino.value) } : {})
      })
    ),
    Effect.orElseSucceed(() => Option.none())
  )

const entriesMatch = (
  cached: ReadonlyArray<{ readonly name: string; readonly input: string }>,
  requested: ReadonlyArray<Bundler.ScriptEntry>
): boolean => {
  if (cached.length !== requested.length) return false
  for (let i = 0; i < requested.length; i++) {
    if (cached[i].name !== requested[i].name || cached[i].input !== requested[i].input) {
      return false
    }
  }
  return true
}

const isCacheFresh = Effect.fnUntraced(function*(
  fs: FileSystem.FileSystem,
  cached: CachePayload,
  options: {
    readonly entries: ReadonlyArray<Bundler.ScriptEntry>
    readonly tsconfig: string | undefined
    readonly minify: boolean
    readonly target: string
  }
): Effect.fn.Return<boolean> {
  if (cached.tsconfig !== options.tsconfig) return false
  if (cached.minify !== options.minify) return false
  if (cached.target !== options.target) return false
  if (!entriesMatch(cached.entries, options.entries)) return false

  for (const entry of options.entries) {
    if (!(entry.name in cached.scripts)) return false
  }

  const currentStats = yield* Effect.forEach(
    cached.files,
    (tracked) => statTrackedFile(fs, tracked.path),
    { concurrency: "unbounded" }
  )

  for (let i = 0; i < cached.files.length; i++) {
    const expected = cached.files[i]
    const actualOpt = currentStats[i]
    if (Option.isNone(actualOpt)) return false
    const actual = actualOpt.value
    if (
      actual.mtimeMs !== expected.mtimeMs ||
      actual.size !== expected.size ||
      actual.ino !== expected.ino
    ) {
      return false
    }
  }

  return true
})

const writeCacheAtomic = Effect.fnUntraced(function*(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  cacheFile: string,
  payload: CachePayload
) {
  const cacheDir = path.dirname(cacheFile)
  yield* fs.makeDirectory(cacheDir, { recursive: true })
  const tmpFile = yield* fs.makeTempFile({
    directory: cacheDir,
    prefix: "browser-scripts-",
    suffix: ".tmp"
  })
  const encoded = encodeCachePayload(payload)
  yield* fs.writeFileString(tmpFile, encoded).pipe(
    Effect.andThen(fs.rename(tmpFile, cacheFile)),
    Effect.onError(() => fs.remove(tmpFile, { force: true }).pipe(Effect.ignore))
  )
}, (effect) => Effect.ignore(effect))

const formatStaticEsm = (scripts: ReadonlyArray<Bundler.BundledScript>): string => {
  const lines: Array<string> = [
    "// AUTO-GENERATED by @kurogo/script-bundler — DO NOT EDIT.",
    ""
  ]
  for (const script of scripts) {
    lines.push(`export const ${script.name} = ${JSON.stringify(script.expression)}`)
    lines.push("")
  }
  return `${lines.join("\n")}`
}

/**
 * Resolves bundled scripts using an optional mtime/size-validated JSON cache on
 * disk, rebundling with Rolldown automatically whenever any input or transitive
 * dependency changes.
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const loadCachedScripts = Effect.fnUntraced(function*(
  options: LoadCachedScriptsOptions
): Effect.fn.Return<LoadCachedScriptsResult, Bundler.ScriptBundlerError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const minify = options.minify === true
  const target = options.target ?? "es2022"
  const tsconfig = options.tsconfig !== undefined ? path.resolve(options.tsconfig) : undefined
  const normalizedEntries = options.entries.map((entry) => ({
    name: entry.name,
    input: path.resolve(entry.input)
  }))

  if (options.cacheFile !== undefined) {
    const rawCacheOpt = yield* fs.readFileString(options.cacheFile).pipe(Effect.option)
    if (Option.isSome(rawCacheOpt)) {
      const parsedOpt = decodeCachePayload(rawCacheOpt.value)
      if (Option.isSome(parsedOpt)) {
        const cached = parsedOpt.value
        const fresh = yield* isCacheFresh(fs, cached, {
          entries: normalizedEntries,
          tsconfig,
          minify,
          target
        })
        if (fresh) {
          const watchFiles = cached.files.map((file) => file.path)
          return {
            scripts: normalizedEntries.map((entry) => ({
              name: entry.name,
              expression: cached.scripts[entry.name]
            })),
            watchFiles,
            fromCache: true
          }
        }
      }
    }
  }

  // Lazy-import Bundler (and Rolldown) only on cache miss so warm dev runs avoid
  // loading the native bundler binary altogether.
  const bundler = yield* Effect.promise(() => import("./Bundler.ts"))
  const bundled = yield* bundler.bundleEntries(normalizedEntries, {
    tsconfig,
    minify,
    target
  })

  const watchFileSet = new Set<string>()
  for (const script of bundled) {
    for (const file of script.watchFiles ?? []) {
      watchFileSet.add(path.resolve(file))
    }
  }
  if (tsconfig !== undefined) {
    watchFileSet.add(tsconfig)
  }
  for (const extra of options.extraWatchFiles ?? []) {
    watchFileSet.add(path.resolve(extra))
  }
  const watchFiles = Array.from(watchFileSet).sort()

  if (options.cacheFile !== undefined) {
    const stats = yield* Effect.forEach(
      watchFiles,
      (filePath) => statTrackedFile(fs, filePath),
      { concurrency: "unbounded" }
    )
    const allPresent = stats.every(Option.isSome)
    if (allPresent) {
      const scriptsRecord: Record<string, string> = {}
      for (const script of bundled) {
        scriptsRecord[script.name] = script.expression
      }
      const payload: CachePayload = {
        version: CACHE_VERSION,
        ...(tsconfig !== undefined ? { tsconfig } : {}),
        minify,
        target,
        entries: normalizedEntries,
        files: stats.map((stat) => (stat as Option.Some<CacheFileStat>).value),
        scripts: scriptsRecord
      }
      yield* writeCacheAtomic(fs, path, options.cacheFile, payload)
    }
  }

  return {
    scripts: bundled,
    watchFiles,
    fromCache: false
  }
})

const resolveDefaultRepoRoot = Effect.fnUntraced(function*(): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path
  const rootOpt = yield* path.fromFileUrl(new URL("../../../..", import.meta.url)).pipe(Effect.option)
  return Option.isSome(rootOpt) ? rootOpt.value : path.resolve(".")
})

const resolveBundlerSourcePath = Effect.fnUntraced(function*(): Effect.fn.Return<
  string | undefined,
  never,
  Path.Path
> {
  const path = yield* Path.Path
  const opt = yield* path.fromFileUrl(new URL("./Bundler.ts", import.meta.url)).pipe(Effect.option)
  return Option.isSome(opt) ? opt.value : undefined
})

const loadKurogoScriptsEffect = Effect.fnUntraced(function*(
  explicitRepoRoot?: string | undefined
): Effect.fn.Return<LoadCachedScriptsResult, Bundler.ScriptBundlerError, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path
  const repoRoot = explicitRepoRoot !== undefined ? path.resolve(explicitRepoRoot) : yield* resolveDefaultRepoRoot()
  const bundlerSource = yield* resolveBundlerSourcePath()
  const entries: ReadonlyArray<Bundler.ScriptEntry> = [
    {
      name: "DOM_WAIT_UNTIL_EXPR",
      input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/waitUntil.ts")
    },
    {
      name: "LOCATOR_HELPER_EXPR",
      input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/locatorHelper.ts")
    },
    {
      name: "CLOCK_INSTALL_EXPR",
      input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/clockInstall.ts")
    },
    {
      name: "CLOCK_INVOKE_EXPR",
      input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/clockInvoke.ts")
    }
  ]

  return yield* loadCachedScripts({
    entries,
    tsconfig: path.join(repoRoot, "packages/kurogo/browser-scripts/tsconfig.json"),
    cacheFile: path.join(repoRoot, "node_modules/.cache/kurogo/browser-scripts.json"),
    extraWatchFiles: bundlerSource !== undefined ? [bundlerSource] : undefined
  })
})

const toKurogoScriptsRecord = (scripts: ReadonlyArray<Bundler.BundledScript>): KurogoBrowserScripts => {
  const map = new Map<string, string>()
  for (const script of scripts) {
    map.set(script.name, script.expression)
  }
  const get = (name: keyof KurogoBrowserScripts): string => {
    const value = map.get(name)
    if (value === undefined) {
      throw new Error(`Missing bundled browser script "${name}".`)
    }
    return value
  }
  return {
    DOM_WAIT_UNTIL_EXPR: get("DOM_WAIT_UNTIL_EXPR"),
    LOCATOR_HELPER_EXPR: get("LOCATOR_HELPER_EXPR"),
    CLOCK_INSTALL_EXPR: get("CLOCK_INSTALL_EXPR"),
    CLOCK_INVOKE_EXPR: get("CLOCK_INVOKE_EXPR")
  }
}

/**
 * Loads the `kurogo` browser scripts on the fly (with mtime/size disk caching)
 * for direct execution from workspace TypeScript sources.
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const loadKurogoBrowserScripts = (
  repoRoot?: string | undefined
): Promise<KurogoBrowserScripts> =>
  Effect.runPromise(
    loadKurogoScriptsEffect(repoRoot).pipe(
      Effect.map((result) => toKurogoScriptsRecord(result.scripts)),
      Effect.provide(NodeServices.layer)
    )
  )

/**
 * Bundles the `kurogo` browser scripts into a static ES module string
 * along with its watched input file paths (for Vite plugins).
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const bundleKurogoRuntimeModule = (
  repoRoot?: string | undefined
): Promise<{
  readonly code: string
  readonly watchFiles: ReadonlyArray<string>
}> =>
  Effect.runPromise(
    loadKurogoScriptsEffect(repoRoot).pipe(
      Effect.map((result) => ({
        code: formatStaticEsm(result.scripts),
        watchFiles: result.watchFiles
      })),
      Effect.provide(NodeServices.layer)
    )
  )
