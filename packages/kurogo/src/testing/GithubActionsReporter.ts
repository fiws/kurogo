/**
 * Zero-dependency, Effect-native GitHub Actions reporter for `kurogo/testing`.
 *
 * Emits inline workflow annotations (`::error` for failed tests, fixture build
 * failures, and pre-run/teardown errors; optional `::warning` for flaky tests)
 * anchored to repository-relative `file:line:col` locations so failures show
 * directly on pull request diffs, and appends a compact Markdown summary to
 * `GITHUB_STEP_SUMMARY` with optional deep links (`#test=…`, `#infra=…`,
 * `#overview`) into a hosted HTML report.
 *
 * **Example** (Composing terminal output with GitHub Actions annotations and Step Summary)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect } from "effect"
 * import * as Assert from "effect/testing/Assert"
 * import { GithubActionsReporter, Reporter, Runner, Spec } from "kurogo/testing"
 *
 * const plan = Runner.plan({
 *   specs: [Spec.testSync("passes", () => Assert.strictEquals(1 + 1, 2))]
 * })
 *
 * const program = Runner.run(plan).pipe(
 *   Effect.provide(
 *     Reporter.composite(
 *       Reporter.terminal,
 *       GithubActionsReporter.layer({
 *         reportUrl: "https://reports.example.com/pr-42/index.html"
 *       })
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
import * as Cause from "effect/Cause"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import type * as HtmlReporter from "./HtmlReporter.ts"
import * as TestingRuntime from "./internal/runtime.ts"
import * as Reporter from "./Reporter.ts"

/**
 * Default maximum number of `::error` annotations emitted per run (matching
 * GitHub Actions' per-step annotation cap).
 *
 * @stability experimental
 * @category constants
 * @since 0.4.2
 */
export const DEFAULT_MAX_ANNOTATIONS = 10

const DEFAULT_SUMMARY_TITLE = "Kurogo Test Report"
const MAX_SUMMARY_FAILURE_ROWS = 30
const CALL_SITE_PAREN_RE = /^(.*?)\s*\((.+?):(\d+)(?::(\d+))?\)$/
const CALL_SITE_BARE_RE = /^(.+?):(\d+)(?::(\d+))?$/

interface RuntimeProcess {
  readonly cwd?: (() => string) | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

const getRuntimeProcess = (): RuntimeProcess | undefined =>
  (globalThis as { readonly process?: RuntimeProcess | undefined }).process

/**
 * Returns `true` when running inside GitHub Actions (`GITHUB_ACTIONS === "true"`).
 *
 * @stability experimental
 * @category detection
 * @since 0.4.2
 */
export const isGithubActions = (
  env: Readonly<Record<string, string | undefined>> = getRuntimeProcess()?.env ?? {}
): boolean => env.GITHUB_ACTIONS === "true"

/**
 * Configuration options for {@link layer}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.2
 */
export interface GithubActionsReporterOptions {
  /**
   * Base working directory stripped from annotation file paths so GitHub
   * matches them against repository-relative PR diff paths.
   * Defaults to `process.cwd()`.
   */
  readonly cwd?: string | undefined
  /**
   * Maximum number of `::error` workflow annotations emitted per run.
   * Defaults to {@link DEFAULT_MAX_ANNOTATIONS} (`10`). Set to `0` to disable
   * error annotations.
   */
  readonly maxAnnotations?: number | undefined
  /**
   * Whether to emit `::warning` annotations for flaky tests (passed on retry).
   * Defaults to `true`.
   */
  readonly warnOnFlaky?: boolean | undefined
  /**
   * Whether to append a Markdown summary to `GITHUB_STEP_SUMMARY`.
   * Defaults to `true`.
   */
  readonly stepSummary?: boolean | undefined
  /**
   * Explicit file path for the Markdown step summary.
   * Defaults to `env.GITHUB_STEP_SUMMARY`.
   */
  readonly summaryPath?: string | undefined
  /**
   * Base URL where the generated HTML report is hosted (e.g. GitHub Pages or
   * a preview deployment). When set, failed tests and infrastructure issues in
   * the Step Summary link directly to `#test=…`, `#infra=…`, and `#overview`.
   * Defaults to `env.KUROGO_REPORT_URL`.
   */
  readonly reportUrl?: string | undefined
  /**
   * Heading displayed at the top of the Markdown Step Summary.
   * Defaults to `"Kurogo Test Report"`.
   */
  readonly title?: string | undefined
  /**
   * Custom sink receiving formatted workflow command lines (`::error …`,
   * `::warning …`). Defaults to `Console.log`.
   */
  readonly writeAnnotation?: ((line: string) => Effect.Effect<void>) | undefined
  /**
   * Custom sink receiving the rendered Markdown step summary instead of
   * appending to `summaryPath`.
   */
  readonly writeSummary?: ((markdown: string) => Effect.Effect<void>) | undefined
  /**
   * Environment map used for reading `GITHUB_STEP_SUMMARY` and
   * `KUROGO_REPORT_URL`. Defaults to `process.env`.
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

/**
 * Escapes a workflow command property value (`file`, `title`, etc.) per the
 * GitHub Actions workflow-command specification.
 *
 * @stability experimental
 * @category formatting
 * @since 0.4.2
 */
export const escapeCommandProperty = (value: string): string =>
  value
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C")

/**
 * Escapes a workflow command message body per the GitHub Actions
 * workflow-command specification.
 *
 * @stability experimental
 * @category formatting
 * @since 0.4.2
 */
export const escapeCommandData = (value: string): string =>
  value
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")

/**
 * Formats a single GitHub Actions workflow annotation command (`::error` or
 * `::warning`).
 *
 * @stability experimental
 * @category formatting
 * @since 0.4.2
 */
export const formatAnnotation = (
  kind: "error" | "warning",
  options: {
    readonly file?: string | undefined
    readonly line?: number | undefined
    readonly col?: number | undefined
    readonly title?: string | undefined
    readonly message: string
  }
): string => {
  const props: Array<string> = []
  if (options.file !== undefined && options.file.length > 0) {
    props.push(`file=${escapeCommandProperty(options.file)}`)
  }
  if (options.line !== undefined && Number.isInteger(options.line) && options.line > 0) {
    props.push(`line=${options.line}`)
  }
  if (options.col !== undefined && Number.isInteger(options.col) && options.col > 0) {
    props.push(`col=${options.col}`)
  }
  if (options.title !== undefined && options.title.length > 0) {
    props.push(`title=${escapeCommandProperty(options.title)}`)
  }
  const propPart = props.length > 0 ? ` ${props.join(",")}` : ""
  return `::${kind}${propPart}::${escapeCommandData(options.message)}`
}

interface ParsedAnnotationLocation {
  readonly file?: string | undefined
  readonly line?: number | undefined
  readonly col?: number | undefined
}

const parseAnnotationLocation = (
  raw: string | undefined,
  cwd: string | undefined
): ParsedAnnotationLocation => {
  if (raw === undefined) return {}
  const cleaned = raw.trim().replace(/^at\s+/, "")
  if (cleaned.length === 0 || cleaned === "<unknown>") return {}

  let rawPath: string | undefined = undefined
  let lineNum: number | undefined = undefined
  let colNum: number | undefined = undefined

  const paren = CALL_SITE_PAREN_RE.exec(cleaned)
  if (paren !== null) {
    rawPath = paren[2]!.trim()
    lineNum = Number.parseInt(paren[3]!, 10)
    colNum = paren[4] !== undefined ? Number.parseInt(paren[4], 10) : undefined
  } else {
    const bare = CALL_SITE_BARE_RE.exec(cleaned)
    if (bare !== null) {
      rawPath = bare[1]!.trim()
      lineNum = Number.parseInt(bare[2]!, 10)
      colNum = bare[3] !== undefined ? Number.parseInt(bare[3], 10) : undefined
    }
  }

  if (rawPath === undefined || rawPath.startsWith("node:") || rawPath === "<anonymous>") {
    return {}
  }

  let normalized = rawPath.startsWith("file://") ? rawPath.slice("file://".length) : rawPath
  if (/^\/[A-Za-z]:\//.test(normalized)) {
    normalized = normalized.slice(1)
  }
  normalized = TestingRuntime.normalizeSlashPath(normalized)

  if (cwd !== undefined && cwd.length > 0) {
    const normCwd = TestingRuntime.normalizeSlashPath(cwd)
    const prefix = normCwd.endsWith("/") ? normCwd : `${normCwd}/`
    if (normalized.startsWith(prefix)) {
      normalized = normalized.slice(prefix.length)
    }
  }

  // Strip leading "./" and drop paths that escape the workspace root
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2)
  }
  if (normalized.length === 0 || normalized.startsWith("../")) {
    return {}
  }

  return {
    file: normalized,
    ...(lineNum !== undefined && Number.isInteger(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
    ...(colNum !== undefined && Number.isInteger(colNum) && colNum > 0 ? { col: colNum } : {})
  }
}

const formatDurationShort = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) return "0ms"
  if (ms < 1) return "<1ms"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = ((ms % 60_000) / 1000).toFixed(1)
  return `${minutes}m ${seconds}s`
}

const firstSummaryLine = (message: string, maxLen = 180): string => {
  for (const rawLine of message.split("\n")) {
    const trimmed = rawLine.trim()
    if (trimmed.length > 0) {
      return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed
    }
  }
  return ""
}

const escapeMarkdownCell = (value: string): string =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ")

const normalizeBaseReportUrl = (rawUrl: string | undefined): string | undefined => {
  if (rawUrl === undefined) return undefined
  const trimmed = rawUrl.trim()
  if (!/^https?:\/\//i.test(trimmed)) return undefined
  const hashIdx = trimmed.indexOf("#")
  return hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
}

const linkToReport = (
  label: string,
  baseUrl: string | undefined,
  hash: string
): string => {
  const safeLabel = escapeMarkdownCell(label)
  if (baseUrl === undefined) return safeLabel
  return `[${safeLabel}](${baseUrl}${hash})`
}

const summarizeFailureMessage = (failure: Reporter.TestFailure | undefined): string => {
  if (failure === undefined) return "Test failed"
  switch (failure._tag) {
    case "AssertionFailure": {
      const head = failure.label !== undefined ? `${failure.label}: ${failure.message}` : failure.message
      return firstSummaryLine(head, 300) || `${failure.operator} failed`
    }
    case "PlayStepFailure": {
      const base = `Step #${failure.stepIndex} (${failure.stepLabel}): ${firstSummaryLine(failure.message, 240)}`
      const failedReqs = failure.failedRequests ?? []
      if (failedReqs.length === 0) return base
      const first = firstSummaryLine(failedReqs[0]!, 100)
      const more = failedReqs.length > 1 ? ` (+${failedReqs.length - 1} more)` : ""
      return `${base} [HTTP: ${first}${more}]`
    }
    case "TimeoutFailure":
      return failure.activeStep !== undefined
        ? `Timed out after ${formatDurationShort(failure.budgetMs)} during \`${failure.activeStep}\``
        : firstSummaryLine(failure.message, 300)
    case "BlockedByFixture":
      return `Blocked by fixture "${failure.fixtureId}": ${firstSummaryLine(failure.message, 240)}`
    case "FixtureBuildFailure":
      return `Fixture "${failure.fixtureId}" (${failure.tier}) build failed: ${firstSummaryLine(failure.message, 240)}`
    default:
      return firstSummaryLine(failure.message, 300) || failure._tag
  }
}

const formatAnnotationsSuffix = (
  annotations: Readonly<Record<string, string>> | undefined,
  maxLen = 160
): string => {
  if (annotations === undefined) return ""
  const entries = Object.entries(annotations)
  if (entries.length === 0) return ""
  const parts: Array<string> = []
  let used = 0
  for (let i = 0; i < entries.length; i++) {
    const [k, v] = entries[i]!
    const item = `${k}=${v}`
    if (parts.length > 0 && used + item.length + 2 > maxLen) {
      parts.push(`+${entries.length - i} more`)
      break
    }
    parts.push(item.length > maxLen ? `${item.slice(0, maxLen - 1)}…` : item)
    used += item.length + 2
  }
  return ` [${parts.join(", ")}]`
}

/**
 * Formats a GitHub-Flavored Markdown Job Step Summary for a completed
 * {@link Reporter.RunReport} and its recorded fixture lifecycle events.
 *
 * When `options.reportUrl` is set to an `http(s)` URL where the HTML report is
 * hosted, failed tests, infrastructure issues, and flaky tests link directly to
 * their deep-link hash (`#test=…`, `#infra=…`, `#overview`).
 *
 * @stability experimental
 * @category formatting
 * @since 0.4.2
 */
export const formatStepSummary = (
  report: Reporter.RunReport,
  fixtures: ReadonlyArray<HtmlReporter.FixtureRecord>,
  options?: {
    readonly title?: string | undefined
    readonly reportUrl?: string | undefined
  } | undefined
): string => {
  const title = options?.title ?? DEFAULT_SUMMARY_TITLE
  const baseUrl = normalizeBaseReportUrl(options?.reportUrl)
  const failedFixtures = fixtures
    .map((fixture, index) => ({ fixture, index }))
    .filter((entry) => entry.fixture.status === "failed" && entry.fixture.failure !== undefined)
  const infraCount = report.preRunFailures.length + failedFixtures.length + report.teardownFailures.length
  const hasFailures = report.failed > 0 || report.blocked > 0 || infraCount > 0
  const icon = hasFailures ? "❌" : "✅"

  const lines: Array<string> = []
  lines.push(`### ${icon} ${title}`)
  lines.push("")

  if (baseUrl !== undefined) {
    lines.push(`[Open full HTML report](${baseUrl}#overview)`)
    lines.push("")
  }

  const headers: Array<string> = ["Passed"]
  const values: Array<string> = [String(report.passed)]
  if (report.flaky > 0) {
    headers.push("Flaky")
    values.push(String(report.flaky))
  }
  headers.push("Failed")
  values.push(String(report.failed))
  if (report.blocked > 0) {
    headers.push("Blocked")
    values.push(String(report.blocked))
  }
  if (report.skipped > 0) {
    headers.push("Skipped")
    values.push(String(report.skipped))
  }
  headers.push("Total", "Duration")
  values.push(String(report.total), formatDurationShort(report.durationMs))

  lines.push(`| ${headers.join(" | ")} |`)
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`)
  lines.push(`| ${values.join(" | ")} |`)

  const failedTests = report.results.filter((r) => r.status === "failed" || r.status === "blocked")
  if (failedTests.length > 0) {
    lines.push("")
    lines.push(`#### Failed tests (${failedTests.length})`)
    lines.push("")
    lines.push("| Test | Status | Reason |")
    lines.push("| --- | --- | --- |")
    const shown = failedTests.slice(0, MAX_SUMMARY_FAILURE_ROWS)
    for (const res of shown) {
      const testLabel = res.path.join(" › ") || res.name
      const testCell = linkToReport(testLabel, baseUrl, `#test=${encodeURIComponent(res.id)}`)
      const statusTag = res.failure?._tag ?? res.status
      const summary = escapeMarkdownCell(
        `${summarizeFailureMessage(res.failure)}${formatAnnotationsSuffix(res.annotations)}`
      )
      lines.push(`| ${testCell} | \`${escapeMarkdownCell(statusTag)}\` | ${summary} |`)
    }
    if (failedTests.length > shown.length) {
      lines.push("")
      lines.push(`_…and ${failedTests.length - shown.length} more failed test(s)._`)
    }
  }

  if (infraCount > 0) {
    lines.push("")
    lines.push(`#### Setup & teardown failures (${infraCount})`)
    lines.push("")
    lines.push("| Item | Phase | Reason |")
    lines.push("| --- | --- | --- |")
    for (let i = 0; i < report.preRunFailures.length; i++) {
      const failure = report.preRunFailures[i]!
      const cell = linkToReport(failure._tag, baseUrl, `#infra=${encodeURIComponent(`pre-run-${i}`)}`)
      lines.push(`| ${cell} | \`pre-run\` | ${escapeMarkdownCell(summarizeFailureMessage(failure))} |`)
    }
    for (const { fixture, index } of failedFixtures) {
      const infraId = `fixture-${index}-${fixture.fixtureId}`
      const cell = linkToReport(fixture.fixtureId, baseUrl, `#infra=${encodeURIComponent(infraId)}`)
      const phase = `${fixture.tier} build`
      lines.push(
        `| ${cell} | \`${escapeMarkdownCell(phase)}\` | ${
          escapeMarkdownCell(summarizeFailureMessage(fixture.failure))
        } |`
      )
    }
    for (let i = 0; i < report.teardownFailures.length; i++) {
      const failure = report.teardownFailures[i]!
      const label = failure._tag === "TeardownFailure" && failure.fixtureId !== undefined
        ? failure.fixtureId
        : failure._tag
      const cell = linkToReport(label, baseUrl, `#infra=${encodeURIComponent(`teardown-${i}`)}`)
      lines.push(
        `| ${cell} | \`${escapeMarkdownCell(failure.phase)}\` | ${
          escapeMarkdownCell(summarizeFailureMessage(failure))
        } |`
      )
    }
  }

  const flakyTests = report.results.filter((r) => r.status === "passed" && r.flaky === true)
  if (flakyTests.length > 0) {
    lines.push("")
    lines.push(`#### Flaky tests (${flakyTests.length})`)
    lines.push("")
    for (const res of flakyTests.slice(0, MAX_SUMMARY_FAILURE_ROWS)) {
      const testLabel = res.path.join(" › ") || res.name
      const linked = linkToReport(testLabel, baseUrl, `#test=${encodeURIComponent(res.id)}`)
      lines.push(`- ${linked} (passed on attempt ${res.attempts})`)
    }
  }

  lines.push("")
  return lines.join("\n")
}

interface GithubReporterState {
  readonly fixtures: Array<HtmlReporter.FixtureRecord>
  errorAnnotationsEmitted: number
  warningAnnotationsEmitted: number
}

/**
 * Creates a {@link Reporter.TestReporter} layer emitting GitHub Actions
 * workflow annotations and appending a Markdown summary to
 * `GITHUB_STEP_SUMMARY`.
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.2
 */
export const layer = (
  options?: GithubActionsReporterOptions | undefined
): Layer.Layer<Reporter.TestReporter, never, FileSystem.FileSystem> =>
  Layer.effect(
    Reporter.TestReporter,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const env = options?.env ?? getRuntimeProcess()?.env ?? {}
      const cwd = options?.cwd ?? getRuntimeProcess()?.cwd?.()
      const maxAnnotations = Math.max(0, options?.maxAnnotations ?? DEFAULT_MAX_ANNOTATIONS)
      const warnOnFlaky = options?.warnOnFlaky ?? true
      const emitStepSummary = options?.stepSummary ?? true
      const summaryPath = options?.summaryPath ?? env.GITHUB_STEP_SUMMARY
      const reportUrl = options?.reportUrl ?? env.KUROGO_REPORT_URL
      const title = options?.title ?? DEFAULT_SUMMARY_TITLE
      const writeAnnotation = options?.writeAnnotation ?? ((line: string) => Console.log(line))

      const stateRef = yield* Ref.make<GithubReporterState>({
        fixtures: [],
        errorAnnotationsEmitted: 0,
        warningAnnotationsEmitted: 0
      })

      const tryEmitErrorAnnotation = Effect.fnUntraced(function*(
        annotation: {
          readonly file?: string | undefined
          readonly line?: number | undefined
          readonly col?: number | undefined
          readonly title?: string | undefined
          readonly message: string
        }
      ) {
        if (maxAnnotations <= 0) return
        const allowed = yield* Ref.modify(stateRef, (s) => {
          if (s.errorAnnotationsEmitted >= maxAnnotations) return [false, s] as const
          s.errorAnnotationsEmitted += 1
          return [true, s] as const
        })
        if (!allowed) return
        yield* writeAnnotation(formatAnnotation("error", annotation))
      })

      const tryEmitWarningAnnotation = Effect.fnUntraced(function*(
        annotation: {
          readonly file?: string | undefined
          readonly line?: number | undefined
          readonly col?: number | undefined
          readonly title?: string | undefined
          readonly message: string
        }
      ) {
        if (!warnOnFlaky || maxAnnotations <= 0) return
        const allowed = yield* Ref.modify(stateRef, (s) => {
          if (s.warningAnnotationsEmitted >= maxAnnotations) return [false, s] as const
          s.warningAnnotationsEmitted += 1
          return [true, s] as const
        })
        if (!allowed) return
        yield* writeAnnotation(formatAnnotation("warning", annotation))
      })

      const onEvent = Effect.fnUntraced(function*(event: Reporter.RunnerEvent) {
        switch (event._tag) {
          case "RunStarted": {
            yield* Ref.set(stateRef, {
              fixtures: [],
              errorAnnotationsEmitted: 0,
              warningAnnotationsEmitted: 0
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
            yield* tryEmitErrorAnnotation({
              title: `Fixture failed: ${event.fixtureId} (${tier})`,
              message: summarizeFailureMessage(event.failure)
            })
            return
          }
          case "TestFinished": {
            const r = event.result
            const testTitle = r.path.join(" › ") || r.name
            if (r.status === "failed") {
              const rawSite = r.failure?._tag === "AssertionFailure" && r.failure.callSite !== undefined
                ? r.failure.callSite
                : r.site
              const loc = parseAnnotationLocation(rawSite, cwd)
              yield* tryEmitErrorAnnotation({
                ...loc,
                title: testTitle,
                message: `${summarizeFailureMessage(r.failure)}${formatAnnotationsSuffix(r.annotations)}`
              })
            } else if (r.status === "passed" && r.flaky === true) {
              const loc = parseAnnotationLocation(r.site, cwd)
              const firstFailure = r.priorFailures?.[0]?.failure
              const detail = firstFailure !== undefined
                ? `Passed on attempt ${r.attempts} after: ${summarizeFailureMessage(firstFailure)}`
                : `Passed on attempt ${r.attempts}`
              yield* tryEmitWarningAnnotation({
                ...loc,
                title: `Flaky: ${testTitle}`,
                message: detail
              })
            }
            return
          }
          case "RunFinished": {
            for (const pre of event.report.preRunFailures) {
              yield* tryEmitErrorAnnotation({
                title: `Pre-run failure: ${pre._tag}`,
                message: summarizeFailureMessage(pre)
              })
            }
            for (const td of event.report.teardownFailures) {
              const tdTitle = td._tag === "TeardownFailure" && td.fixtureId !== undefined
                ? `Teardown failure: ${td.fixtureId}`
                : `Teardown failure: ${td._tag}`
              yield* tryEmitErrorAnnotation({
                title: tdTitle,
                message: summarizeFailureMessage(td)
              })
            }

            if (!emitStepSummary) return
            const state = yield* Ref.get(stateRef)
            const markdown = formatStepSummary(event.report, state.fixtures, {
              title,
              reportUrl
            })

            if (options?.writeSummary !== undefined) {
              yield* options.writeSummary(markdown)
            } else if (summaryPath !== undefined && summaryPath.trim().length > 0) {
              const writeExit = yield* Effect.exit(
                fs.writeFileString(summaryPath, markdown, { flag: "a" })
              )
              if (Exit.isFailure(writeExit)) {
                if (Cause.hasInterruptsOnly(writeExit.cause)) {
                  return yield* Effect.failCause(writeExit.cause as Cause.Cause<never>)
                }
                yield* Effect.logWarning(
                  `Failed to append GitHub Actions Step Summary to "${summaryPath}"`,
                  writeExit.cause
                )
              }
            }
            return
          }
          default:
            return
        }
      })

      return Reporter.TestReporter.of({ onEvent })
    })
  )
