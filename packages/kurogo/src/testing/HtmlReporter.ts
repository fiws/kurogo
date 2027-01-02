/**
 * Self-contained HTML report generator and {@link Reporter.TestReporter} layer
 * for `kurogo/testing`.
 *
 * Streams live {@link Reporter.RunnerEvent}s and captured
 * {@link Reporter.CapturedArtifact} payloads during a test run, assembles a
 * `Schema`-validated {@link ReportBundle}, and embeds it into the standalone
 * `@kurogo/report-ui` single-file HTML shell so the resulting file opens
 * offline (including over `file://`) with zero external asset requests.
 *
 * **Example** (Composing terminal output with a self-contained HTML report)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect } from "effect"
 * import * as Assert from "effect/testing/Assert"
 * import { HtmlReporter, Reporter, Runner, Spec } from "kurogo/testing"
 *
 * const plan = Runner.plan({
 *   specs: [Spec.testSync("passes", () => Assert.strictEquals(1 + 1, 2))]
 * })
 *
 * const program = Runner.run(plan).pipe(
 *   Effect.provide(
 *     Reporter.composite(
 *       Reporter.terminal,
 *       HtmlReporter.layer({ outputPath: "kurogo-report.html" })
 *     )
 *   ),
 *   Effect.provide(NodeServices.layer)
 * )
 *
 * void program
 * ```
 *
 * @stability experimental
 * @since 0.4.2
 */
import * as ByteSize from "effect/ByteSize"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as TestingRuntime from "./internal/runtime.ts"
import * as Reporter from "./Reporter.ts"

/**
 * Default destination file path used by {@link layer} when `outputPath` is
 * omitted.
 *
 * @stability experimental
 * @category constants
 * @since 0.4.2
 */
export const DEFAULT_OUTPUT_PATH = "kurogo-report.html"

/**
 * Default per-artifact inline size ceiling (10 MiB) used by {@link layer}.
 *
 * @stability experimental
 * @category constants
 * @since 0.4.2
 */
export const DEFAULT_MAX_INLINE_ARTIFACT_BYTES = 10 * 1024 * 1024

const REPORT_DATA_MARKER = "<!-- kurogo-report-data -->"
const DEFAULT_TITLE = "kurogo — Test Report"
const textDecoder = new TextDecoder()

/**
 * Recorded lifecycle entry for a built or failed fixture included in a
 * {@link ReportBundle}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.2
 */
export const FixtureRecord = Schema.Struct({
  fixtureId: Schema.String,
  tier: Reporter.FixtureTier,
  status: Schema.Literals(["built", "failed"]),
  durationMs: Schema.optional(Schema.Number),
  branch: Schema.optional(Schema.String),
  workerId: Schema.optional(Schema.Int),
  failure: Schema.optional(Reporter.TestFailure)
})

/**
 * Type of {@link FixtureRecord}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export type FixtureRecord = typeof FixtureRecord.Type

/**
 * Run-level metadata displayed in the HTML report overview header.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.2
 */
export const ReportMeta = Schema.Struct({
  title: Schema.String,
  generatedAt: Schema.String,
  kurogoVersion: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  runUrl: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String)
})

/**
 * Type of {@link ReportMeta}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export type ReportMeta = typeof ReportMeta.Type

/**
 * Serialized artifact payload embedded in a {@link ReportBundle}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.2
 */
export const ArtifactContent = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("Image"),
    mediaType: Schema.String,
    src: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Html"),
    mediaType: Schema.String,
    html: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Json"),
    mediaType: Schema.String,
    text: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Text"),
    mediaType: Schema.String,
    text: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Unavailable"),
    mediaType: Schema.String,
    reason: Schema.String
  })
])

/**
 * Type of {@link ArtifactContent}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export type ArtifactContent = typeof ArtifactContent.Type

/**
 * Complete `Schema`-validated JSON payload embedded in `<script id="kurogo-report">`
 * by {@link renderHtml} and decoded by `@kurogo/report-ui`.
 *
 * @stability experimental
 * @category schemas
 * @since 0.4.2
 */
export const ReportBundle = Schema.Struct({
  meta: ReportMeta,
  report: Reporter.RunReport,
  fixtures: Schema.Array(FixtureRecord),
  artifacts: Schema.optional(Schema.Record(Schema.String, ArtifactContent))
})

/**
 * Type of {@link ReportBundle}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export type ReportBundle = typeof ReportBundle.Type

/**
 * Typed error raised when loading the HTML report template fails.
 *
 * @stability experimental
 * @category errors
 * @since 0.4.2
 */
export class HtmlReportError extends Schema.TaggedError<HtmlReportError>()("HtmlReportError", {
  reason: Schema.String
}) {
  override get message(): string {
    return this.reason
  }
}

/**
 * Configuration options for {@link layer}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export interface HtmlReporterOptions {
  /**
   * Destination file or directory path for the generated HTML report.
   * Paths ending in `.html` or `.htm` are written directly; directory paths
   * write `<dir>/index.html`.
   * Defaults to {@link DEFAULT_OUTPUT_PATH} (`"kurogo-report.html"`).
   */
  readonly outputPath?: string | undefined
  /**
   * Report title shown in `<title>` and the overview header.
   * Defaults to `"kurogo — Test Report"`.
   */
  readonly title?: string | undefined
  /** Optional CLI command string displayed in the overview header. */
  readonly command?: string | undefined
  /** Optional git branch displayed in the overview header (auto-detected when omitted). */
  readonly branch?: string | undefined
  /** Optional short git commit SHA displayed in the overview header (auto-detected when omitted). */
  readonly commit?: string | undefined
  /** Optional CI run URL linked from the overview header (auto-detected in GitHub Actions when omitted). */
  readonly runUrl?: string | undefined
  /** Optional CI job name displayed in the overview header (auto-detected in GitHub Actions when omitted). */
  readonly job?: string | undefined
  /** Optional kurogo version displayed in the overview header (auto-detected when omitted). */
  readonly kurogoVersion?: string | undefined
  /**
   * Base working directory used to resolve `outputPath`, disk artifact paths,
   * and `.git` metadata. Defaults to `process.cwd()`.
   */
  readonly cwd?: string | undefined
  /**
   * Inline captured artifacts directly into the HTML file so the report works
   * offline as a single file (including under `file://`).
   * Defaults to `true`.
   */
  readonly inlineArtifacts?: boolean | undefined
  /**
   * Maximum byte size of a single artifact to inline when `inlineArtifacts` is
   * `true`. Defaults to {@link DEFAULT_MAX_INLINE_ARTIFACT_BYTES} (10 MiB).
   */
  readonly maxInlineArtifactBytes?: number | undefined
  /**
   * Explicit HTML shell template string. When omitted, {@link loadTemplateHtml}
   * loads the bundled single-file `@kurogo/report-ui` template.
   */
  readonly templateHtml?: string | undefined
  /** Optional filesystem path to a custom HTML shell template. */
  readonly templatePath?: string | undefined
  /**
   * Suppress printing the generated report path to stdout after `RunFinished`.
   * Defaults to `false`.
   */
  readonly quiet?: boolean | undefined
  /**
   * Optional callback invoked with the rendered HTML and assembled
   * {@link ReportBundle} once the run finishes.
   */
  readonly onHtml?: ((html: string, bundle: ReportBundle) => Effect.Effect<void>) | undefined
}

// @effect-diagnostics-next-line schemaSync:off renderHtml is a synchronous public API
const encodeReportBundleJson = Schema.encodeSync(Schema.fromJsonString(ReportBundle))

const escapeJsonForScriptTag = (json: string): string =>
  json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")

const normalizeSteps = (
  steps: ReadonlyArray<Reporter.StepNode>,
  cwd: string
): ReadonlyArray<Reporter.StepNode> =>
  steps.map((step) => ({
    ...step,
    ...(step.callSite !== undefined ? { callSite: TestingRuntime.relativizeCallSite(step.callSite, cwd) } : {}),
    children: step.children.length > 0 ? normalizeSteps(step.children, cwd) : step.children
  }))

const normalizeFailure = (
  failure: Reporter.TestFailure,
  cwd: string
): Reporter.TestFailure => {
  switch (failure._tag) {
    case "AssertionFailure":
      return failure.callSite !== undefined
        ? { ...failure, callSite: TestingRuntime.relativizeCallSite(failure.callSite, cwd) }
        : failure
    case "InvariantViolation":
      return {
        ...failure,
        reasons: failure.reasons.map((reason) =>
          reason._tag === "UnawaitedOperation"
            ? {
              ...reason,
              operations: reason.operations.map((op) => ({
                ...op,
                callSite: TestingRuntime.relativizeCallSite(op.callSite, cwd)
              }))
            }
            : reason
        )
      }
    default:
      return failure
  }
}

const escapeHtmlText = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

const sanitizePathSegment = (segment: string): string => {
  const cleaned = segment
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.+/g, ".")
    .replace(/^-+|-+$/g, "")
    .replace(/^\.+|\.+$/g, "")
  return cleaned.length === 0 ? "artifact" : cleaned.slice(0, 80)
}

const formatByteSize = (bytes: number): string =>
  ByteSize.format(ByteSize.bytes(Math.max(0, Math.round(bytes))), { system: "binary", precision: 1 })

const readConfigString = (key: string): Effect.Effect<string | undefined> =>
  Config.option(Config.String(key)).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map((opt) => (Option.isSome(opt) && opt.value.length > 0 ? opt.value : undefined))
  )

const readFirstConfigString = Effect.fnUntraced(function*(
  keys: ReadonlyArray<string>
): Effect.fn.Return<string | undefined> {
  for (const key of keys) {
    const value = yield* readConfigString(key)
    if (value !== undefined) return value
  }
  return undefined
})

const readDefaultCwd = (): string => {
  const proc = (globalThis as { readonly process?: { readonly cwd?: (() => string) | undefined } | undefined }).process
  return proc?.cwd?.() ?? "."
}

/**
 * Computes the canonical lookup key used by both {@link ReportBundle.artifacts}
 * and `@kurogo/report-ui` for a test attempt's artifact.
 *
 * @stability experimental
 * @category helpers
 * @since 0.4.2
 */
export const artifactLookupKey = (
  testId: string,
  attemptNumber: number,
  artifact: Pick<Reporter.ArtifactRef, "name" | "path">
): string => artifact.path ?? `${testId}/attempt-${attemptNumber}/${artifact.name}`

/**
 * Converts raw artifact bytes and media type into a serializable
 * {@link ArtifactContent} payload for embedding in a {@link ReportBundle}.
 *
 * @stability experimental
 * @category helpers
 * @since 0.4.2
 */
export const artifactToContent = (
  mediaType: string,
  data: Uint8Array,
  options?: {
    readonly maxInlineBytes?: number | undefined
    readonly relativePath?: string | undefined
  } | undefined
): ArtifactContent => {
  const maxBytes = options?.maxInlineBytes ?? DEFAULT_MAX_INLINE_ARTIFACT_BYTES
  if (data.byteLength > maxBytes) {
    const pathPart = options?.relativePath !== undefined ? ` (stored at "${options.relativePath}")` : ""
    return {
      _tag: "Unavailable",
      mediaType,
      reason: `Artifact size (${formatByteSize(data.byteLength)}) exceeds inline limit (${
        formatByteSize(maxBytes)
      })${pathPart}.`
    }
  }
  const lower = mediaType.toLowerCase()
  if (lower.startsWith("image/")) {
    return {
      _tag: "Image",
      mediaType,
      src: `data:${mediaType};base64,${Base64.encode(data)}`
    }
  }
  if (lower.includes("html")) {
    return {
      _tag: "Html",
      mediaType,
      html: textDecoder.decode(data)
    }
  }
  if (lower.includes("json")) {
    return {
      _tag: "Json",
      mediaType,
      text: textDecoder.decode(data)
    }
  }
  if (
    lower.startsWith("text/") ||
    lower.includes("xml") ||
    lower.includes("javascript") ||
    lower.includes("ecmascript") ||
    lower.includes("yaml")
  ) {
    return {
      _tag: "Text",
      mediaType,
      text: textDecoder.decode(data)
    }
  }
  return {
    _tag: "Unavailable",
    mediaType,
    reason: `Binary artifact (${mediaType}, ${formatByteSize(data.byteLength)}) cannot be previewed inline.`
  }
}

/**
 * Embeds a {@link ReportBundle} into an HTML shell template, safely escaping
 * JSON payloads against `</script>` breakouts and updating `<title>`.
 *
 * @stability experimental
 * @category rendering
 * @since 0.4.2
 */
export const renderHtml = (bundle: ReportBundle, templateHtml: string): string => {
  const encoded = encodeReportBundleJson(bundle)
  const scriptTag = `<script id="kurogo-report" type="application/json">${escapeJsonForScriptTag(encoded)}</script>`

  let html = templateHtml
  if (html.includes("<title>")) {
    html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtmlText(bundle.meta.title)}</title>`)
  }

  if (html.includes(REPORT_DATA_MARKER)) {
    return html.replace(REPORT_DATA_MARKER, () => scriptTag)
  }

  const moduleScriptIdx = html.lastIndexOf("<script type=\"module\"")
  if (moduleScriptIdx >= 0) {
    return `${html.slice(0, moduleScriptIdx)}${scriptTag}\n    ${html.slice(moduleScriptIdx)}`
  }

  const bodyCloseIdx = html.lastIndexOf("</body>")
  if (bodyCloseIdx >= 0) {
    return `${html.slice(0, bodyCloseIdx)}    ${scriptTag}\n  ${html.slice(bodyCloseIdx)}`
  }

  return `${html}\n${scriptTag}\n`
}

const decodePackageVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
)

/**
 * Loads the standalone HTML report shell template from an inline string,
 * explicit file path, or the bundled `@kurogo/report-ui` single-file template.
 *
 * @stability experimental
 * @category rendering
 * @since 0.4.2
 */
export const loadTemplateHtml = Effect.fnUntraced(function*(
  options?: {
    readonly templateHtml?: string | undefined
    readonly templatePath?: string | undefined
  } | undefined
): Effect.fn.Return<string, HtmlReportError, FileSystem.FileSystem | Path.Path> {
  if (options?.templateHtml !== undefined) {
    return options.templateHtml
  }
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  if (options?.templatePath !== undefined) {
    return yield* fs.readFileString(options.templatePath).pipe(
      Effect.mapError((err) =>
        new HtmlReportError({
          reason: `Failed to read HTML report template "${options.templatePath}": ${err.message}`
        })
      )
    )
  }
  const distTemplateRel = "../../dist/report-template.html"
  const devTemplateRel = "../../../report-ui/dist/index.html"
  const candidateUrls = [
    new URL(/* @vite-ignore */ distTemplateRel, import.meta.url),
    new URL(/* @vite-ignore */ devTemplateRel, import.meta.url)
  ]
  const checkedPaths: Array<string> = []
  for (const candidateUrl of candidateUrls) {
    const pathOpt = yield* pathSvc.fromFileUrl(candidateUrl).pipe(Effect.option)
    if (Option.isNone(pathOpt)) continue
    checkedPaths.push(pathOpt.value)
    const contentOpt = yield* fs.readFileString(pathOpt.value).pipe(Effect.option)
    if (Option.isSome(contentOpt)) {
      return contentOpt.value
    }
  }
  return yield* new HtmlReportError({
    reason: `Bundled HTML report template not found (checked ${checkedPaths.join(", ")}). ` +
      `If running from a workspace checkout, run \`pnpm report-ui:build\` first.`
  })
})

const readKurogoVersion = Effect.fnUntraced(function*(): Effect.fn.Return<
  string | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const pkgJsonRel = "../../package.json"
  const pkgPathOpt = yield* pathSvc.fromFileUrl(new URL(/* @vite-ignore */ pkgJsonRel, import.meta.url)).pipe(
    Effect.option
  )
  if (Option.isNone(pkgPathOpt)) return undefined
  const contentOpt = yield* fs.readFileString(pkgPathOpt.value).pipe(Effect.option)
  if (Option.isNone(contentOpt)) return undefined
  const parsed = decodePackageVersion(contentOpt.value)
  return Option.isSome(parsed) && parsed.value.version.length > 0 ? parsed.value.version : undefined
})

const findGitDir = Effect.fnUntraced(function*(
  startDir: string
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  let current = pathSvc.resolve(startDir)
  for (let depth = 0; depth < 16; depth++) {
    const candidate = pathSvc.join(current, ".git")
    const statOpt = yield* fs.stat(candidate).pipe(Effect.option)
    if (Option.isSome(statOpt)) {
      if (statOpt.value.type === "Directory") return candidate
      if (statOpt.value.type === "File") {
        const textOpt = yield* fs.readFileString(candidate).pipe(Effect.option)
        if (Option.isSome(textOpt)) {
          const match = /^gitdir:\s*(.+)$/m.exec(textOpt.value)
          if (match !== null) {
            return pathSvc.resolve(current, match[1]!.trim())
          }
        }
      }
    }
    const parent = pathSvc.dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
})

const readGitMetadata = Effect.fnUntraced(function*(
  cwd: string
): Effect.fn.Return<
  { readonly branch?: string | undefined; readonly commit?: string | undefined },
  never,
  FileSystem.FileSystem | Path.Path
> {
  let branch = yield* readFirstConfigString([
    "GITHUB_HEAD_REF",
    "GITHUB_REF_NAME",
    "CI_COMMIT_REF_NAME",
    "BUILDKITE_BRANCH",
    "BRANCH_NAME"
  ])
  let commit = yield* readFirstConfigString([
    "GITHUB_SHA",
    "CI_COMMIT_SHA",
    "BUILDKITE_COMMIT",
    "GIT_COMMIT"
  ])

  if (branch === undefined || commit === undefined) {
    const gitDir = yield* findGitDir(cwd)
    if (gitDir !== undefined) {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const headOpt = yield* fs.readFileString(pathSvc.join(gitDir, "HEAD")).pipe(Effect.option)
      if (Option.isSome(headOpt)) {
        const headText = headOpt.value.trim()
        if (headText.startsWith("ref:")) {
          const refPath = headText.slice("ref:".length).trim()
          if (branch === undefined && refPath.startsWith("refs/heads/")) {
            branch = refPath.slice("refs/heads/".length)
          }
          if (commit === undefined) {
            const commonDirOpt = yield* fs.readFileString(pathSvc.join(gitDir, "commondir")).pipe(Effect.option)
            const refDir = Option.isSome(commonDirOpt) && commonDirOpt.value.trim().length > 0
              ? pathSvc.resolve(gitDir, commonDirOpt.value.trim())
              : gitDir
            const looseOpt = yield* fs.readFileString(pathSvc.join(refDir, refPath)).pipe(Effect.option)
            if (Option.isSome(looseOpt)) {
              commit = looseOpt.value.trim()
            } else {
              const packedOpt = yield* fs.readFileString(pathSvc.join(refDir, "packed-refs")).pipe(Effect.option)
              if (Option.isSome(packedOpt)) {
                for (const line of packedOpt.value.split("\n")) {
                  if (line.startsWith("#") || line.startsWith("^")) continue
                  const parts = line.trim().split(/\s+/)
                  if (parts.length >= 2 && parts[1] === refPath) {
                    commit = parts[0]
                    break
                  }
                }
              }
            }
          }
        } else if (commit === undefined && /^[0-9a-f]{7,40}$/i.test(headText)) {
          commit = headText
        }
      }
    }
  }

  const shortCommit = commit !== undefined && /^[0-9a-f]{8,40}$/i.test(commit) ? commit.slice(0, 7) : commit
  return {
    ...(branch !== undefined && branch.length > 0 ? { branch } : {}),
    ...(shortCommit !== undefined && shortCommit.length > 0 ? { commit: shortCommit } : {})
  }
})

const resolveOutputFilePath = (
  pathSvc: Path.Path,
  cwd: string,
  rawOutputPath: string
): string => {
  const resolved = pathSvc.resolve(cwd, rawOutputPath)
  return /\.html?$/i.test(resolved) ? resolved : pathSvc.join(resolved, "index.html")
}

interface HtmlReporterState {
  readonly fixtures: Array<FixtureRecord>
  readonly capturedByKey: Map<string, Uint8Array>
}

/**
 * Creates a {@link Reporter.TestReporter} layer that accumulates fixture
 * lifecycle events and captured artifact bytes, then renders and writes a
 * self-contained HTML report when the run finishes.
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.2
 */
export const layer = (
  options?: HtmlReporterOptions | undefined
): Layer.Layer<Reporter.TestReporter, HtmlReportError, FileSystem.FileSystem | Path.Path> =>
  Layer.effect(
    Reporter.TestReporter,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const templateHtml = yield* loadTemplateHtml({
        ...(options?.templateHtml !== undefined ? { templateHtml: options.templateHtml } : {}),
        ...(options?.templatePath !== undefined ? { templatePath: options.templatePath } : {})
      })

      const cwd = options?.cwd ?? readDefaultCwd()
      const rawOutputPath = options?.outputPath ?? DEFAULT_OUTPUT_PATH
      const resolvedOutputPath = resolveOutputFilePath(pathSvc, cwd, rawOutputPath)
      const outputDir = pathSvc.dirname(resolvedOutputPath)
      const inlineArtifacts = options?.inlineArtifacts ?? true
      const maxInlineBytes = options?.maxInlineArtifactBytes ?? DEFAULT_MAX_INLINE_ARTIFACT_BYTES
      const title = options?.title ?? DEFAULT_TITLE
      const quiet = options?.quiet ?? false

      const detectedVersion = options?.kurogoVersion ?? (yield* readKurogoVersion())
      const detectedGit = options?.branch !== undefined && options?.commit !== undefined
        ? { branch: options.branch, commit: options.commit }
        : yield* readGitMetadata(cwd)
      const branch = options?.branch ?? detectedGit.branch
      const commit = options?.commit ?? detectedGit.commit
      const serverUrl = yield* readConfigString("GITHUB_SERVER_URL")
      const repository = yield* readConfigString("GITHUB_REPOSITORY")
      const runId = yield* readConfigString("GITHUB_RUN_ID")
      const detectedRunUrl = serverUrl !== undefined && repository !== undefined && runId !== undefined
        ? `${serverUrl.replace(/\/+$/, "")}/${repository}/actions/runs/${runId}`
        : undefined
      const rawRunUrl = options?.runUrl ?? detectedRunUrl
      const runUrl = rawRunUrl !== undefined && /^https?:\/\//i.test(rawRunUrl) ? rawRunUrl : undefined
      const job = options?.job ?? (yield* readConfigString("GITHUB_JOB"))

      const stateRef = yield* Ref.make<HtmlReporterState>({
        fixtures: [],
        capturedByKey: new Map()
      })

      const onArtifact = Effect.fnUntraced(function*(captured: Reporter.CapturedArtifact) {
        if (!inlineArtifacts && captured.artifact.path !== undefined) return
        const key = artifactLookupKey(captured.testId, captured.attempt, captured.artifact)
        yield* Ref.update(stateRef, (s) => {
          s.capturedByKey.set(key, captured.data)
          return s
        })
      })

      const processArtifactList = Effect.fnUntraced(function*(
        testId: string,
        attemptNumber: number,
        refs: ReadonlyArray<Reporter.ArtifactRef>,
        capturedByKey: ReadonlyMap<string, Uint8Array>,
        bundleArtifacts: Record<string, ArtifactContent>
      ): Effect.fn.Return<Array<Reporter.ArtifactRef>> {
        const rewritten: Array<Reporter.ArtifactRef> = []
        for (const ref of refs) {
          const rawKey = artifactLookupKey(testId, attemptNumber, ref)
          let bytes = capturedByKey.get(rawKey)
          if (bytes === undefined && inlineArtifacts && ref.path !== undefined) {
            const absDiskPath = pathSvc.resolve(cwd, ref.path)
            const readOpt = yield* fs.readFile(absDiskPath).pipe(Effect.option)
            if (Option.isSome(readOpt)) {
              bytes = readOpt.value
            }
          }

          let normalizedPath: string | undefined = undefined
          if (ref.path !== undefined) {
            const absDiskPath = pathSvc.resolve(cwd, ref.path)
            normalizedPath = TestingRuntime.normalizeSlashPath(pathSvc.relative(outputDir, absDiskPath))
          } else if (!inlineArtifacts && bytes !== undefined) {
            const relFile = `artifacts/${sanitizePathSegment(testId)}/attempt-${attemptNumber}/${
              sanitizePathSegment(ref.name)
            }`
            const absFile = pathSvc.join(outputDir, relFile)
            yield* fs.makeDirectory(pathSvc.dirname(absFile), { recursive: true }).pipe(
              Effect.andThen(fs.writeFile(absFile, bytes)),
              Effect.andThen(Effect.sync(() => {
                normalizedPath = relFile
              })),
              Effect.ignore({
                log: "Warn",
                message: `Failed to write external HTML report artifact "${absFile}"`
              })
            )
          }

          const updatedRef: Reporter.ArtifactRef = {
            name: ref.name,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            ...(normalizedPath !== undefined ? { path: normalizedPath } : {})
          }
          rewritten.push(updatedRef)

          if (inlineArtifacts && bytes !== undefined) {
            const bundleKey = artifactLookupKey(testId, attemptNumber, updatedRef)
            if (bytes.byteLength <= maxInlineBytes) {
              bundleArtifacts[bundleKey] = artifactToContent(ref.mediaType, bytes, { maxInlineBytes })
            } else if (normalizedPath === undefined) {
              bundleArtifacts[bundleKey] = artifactToContent(ref.mediaType, bytes, { maxInlineBytes })
            }
          }
        }
        return rewritten
      })

      const onEvent = Effect.fnUntraced(function*(event: Reporter.RunnerEvent) {
        switch (event._tag) {
          case "RunStarted": {
            yield* Ref.set(stateRef, {
              fixtures: [],
              capturedByKey: new Map()
            })
            return
          }
          case "FixtureBuilt": {
            yield* Ref.update(stateRef, (s) => {
              s.fixtures.push({
                fixtureId: event.fixtureId,
                tier: event.tier,
                status: "built",
                durationMs: event.durationMs,
                ...(event.branch !== undefined ? { branch: event.branch } : {}),
                ...(event.workerId !== undefined ? { workerId: event.workerId } : {})
              })
              return s
            })
            return
          }
          case "FixtureFailed": {
            const tier: Reporter.FixtureTier = event.tier ??
              (event.failure._tag === "FixtureBuildFailure" ? event.failure.tier : "global")
            yield* Ref.update(stateRef, (s) => {
              s.fixtures.push({
                fixtureId: event.fixtureId,
                tier,
                status: "failed",
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
                ...(event.branch !== undefined ? { branch: event.branch } : {}),
                ...(event.workerId !== undefined ? { workerId: event.workerId } : {}),
                failure: event.failure
              })
              return s
            })
            return
          }
          case "RunFinished": {
            const state = yield* Ref.get(stateRef)
            const bundleArtifacts: Record<string, ArtifactContent> = {}
            const rewrittenResults: Array<Reporter.TestResult> = []

            for (const result of event.report.results) {
              let rewrittenPrior: Array<Reporter.FailedAttempt> | undefined = undefined
              if (result.priorFailures !== undefined && result.priorFailures.length > 0) {
                rewrittenPrior = []
                for (const pf of result.priorFailures) {
                  const pfArtifacts = yield* processArtifactList(
                    result.id,
                    pf.attempt,
                    pf.artifacts,
                    state.capturedByKey,
                    bundleArtifacts
                  )
                  rewrittenPrior.push({
                    ...pf,
                    failure: normalizeFailure(pf.failure, cwd),
                    steps: normalizeSteps(pf.steps, cwd),
                    artifacts: pfArtifacts
                  })
                }
              }

              const finalAttemptNumber = result.attempts > 0
                ? result.attempts
                : (result.priorFailures?.length ?? 0) + 1
              const finalArtifacts = yield* processArtifactList(
                result.id,
                finalAttemptNumber,
                result.artifacts,
                state.capturedByKey,
                bundleArtifacts
              )

              rewrittenResults.push({
                ...result,
                site: TestingRuntime.relativizeCallSite(result.site, cwd),
                ...(result.failure !== undefined ? { failure: normalizeFailure(result.failure, cwd) } : {}),
                steps: normalizeSteps(result.steps, cwd),
                artifacts: finalArtifacts,
                ...(rewrittenPrior !== undefined ? { priorFailures: rewrittenPrior } : {})
              })
            }

            const now = yield* DateTime.now
            const meta: ReportMeta = {
              title,
              generatedAt: DateTime.formatIso(now),
              ...(detectedVersion !== undefined ? { kurogoVersion: detectedVersion } : {}),
              ...(options?.command !== undefined ? { command: options.command } : {}),
              ...(branch !== undefined ? { branch } : {}),
              ...(commit !== undefined ? { commit } : {}),
              ...(runUrl !== undefined ? { runUrl } : {}),
              ...(job !== undefined ? { job } : {})
            }

            const bundle: ReportBundle = {
              meta,
              report: {
                ...event.report,
                results: rewrittenResults,
                preRunFailures: event.report.preRunFailures.map((f) => normalizeFailure(f, cwd)),
                teardownFailures: event.report.teardownFailures.map((f) => normalizeFailure(f, cwd))
              },
              fixtures: state.fixtures.map((fixture) =>
                fixture.failure !== undefined
                  ? { ...fixture, failure: normalizeFailure(fixture.failure, cwd) }
                  : fixture
              ),
              ...(Object.keys(bundleArtifacts).length > 0 ? { artifacts: bundleArtifacts } : {})
            }

            // Release raw artifact buffers once encoded into the bundle
            state.capturedByKey.clear()

            const html = renderHtml(bundle, templateHtml)

            yield* fs.makeDirectory(outputDir, { recursive: true }).pipe(
              Effect.andThen(fs.writeFileString(resolvedOutputPath, html)),
              Effect.andThen(() => {
                if (quiet) return Effect.void
                const displayPath = TestingRuntime.normalizeSlashPath(pathSvc.relative(cwd, resolvedOutputPath)) ||
                  rawOutputPath
                return Console.log(`HTML report: ${displayPath}`)
              }),
              Effect.ignore({
                log: "Error",
                message: `Failed to write HTML report to "${resolvedOutputPath}"`
              })
            )

            if (options?.onHtml !== undefined) {
              yield* options.onHtml(html, bundle)
            }
            return
          }
          default:
            return
        }
      })

      return Reporter.TestReporter.of({
        onEvent,
        onArtifact
      })
    })
  )
