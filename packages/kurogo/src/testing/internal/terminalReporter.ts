import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Ref from "effect/Ref"
import type * as Reporter from "../Reporter.ts"
import * as TestingRuntime from "./runtime.ts"

const ESC = String.fromCharCode(27)
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g")
// eslint-disable-next-line no-control-regex
const UNTRUSTED_ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g
const sanitizeTerminalLine = (value: string): string =>
  value.replace(UNTRUSTED_ANSI_RE, "").replace(/[\r\n]+/g, " ").replace(CONTROL_CHAR_RE, "")
const MAX_STEP_LINES = 24
const MAX_ARIA_SNAPSHOT_LINES = 24
const MAX_LIST_ITEMS = 10
const MAX_COMPACT_ITEMS = 20
const DEFAULT_WIDTH = 92
const MIN_WIDTH = 76
const MAX_WIDTH = 100

/** @internal */
export interface TerminalFormatterOptions {
  readonly color?: boolean | undefined
  readonly width?: number | undefined
  readonly cwd?: string | undefined
  readonly verbosity?: Reporter.TerminalVerbosity | undefined
  readonly previousRun?:
    | ReadonlyMap<string, Reporter.PreviousTestOutcome>
    | Readonly<Record<string, Reporter.PreviousTestOutcome>>
    | undefined
  readonly showMatched?: boolean | undefined
}

const isPreviousRunMap = (
  prev: ReadonlyMap<string, Reporter.PreviousTestOutcome> | Readonly<Record<string, Reporter.PreviousTestOutcome>>
): prev is ReadonlyMap<string, Reporter.PreviousTestOutcome> =>
  typeof prev.get === "function" && typeof prev.has === "function"

const normalizePreviousRun = (
  prev: TerminalFormatterOptions["previousRun"]
): ReadonlyMap<string, Reporter.PreviousTestOutcome> | undefined => {
  if (prev === undefined) return undefined
  if (isPreviousRunMap(prev)) return prev
  return new Map(Object.entries(prev))
}

interface RuntimeProcess {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly stdout?: {
    readonly isTTY?: boolean | undefined
    readonly columns?: number | undefined
  } | undefined
  readonly cwd?: (() => string) | undefined
}

const getRuntimeProcess = (): RuntimeProcess | undefined =>
  (globalThis as { readonly process?: RuntimeProcess | undefined }).process

const detectColor = (): boolean => {
  const proc = getRuntimeProcess()
  const env = proc?.env
  if (env?.NO_COLOR !== undefined && env.NO_COLOR.length > 0) return false
  if (env?.FORCE_COLOR !== undefined && env.FORCE_COLOR.length > 0) {
    return env.FORCE_COLOR !== "0"
  }
  if (env?.TERM === "dumb") return false
  if (proc?.stdout?.isTTY === true) return true
  if (
    env?.CI !== undefined &&
    env.CI.length > 0 &&
    (env.GITHUB_ACTIONS !== undefined ||
      env.GITLAB_CI !== undefined ||
      env.CIRCLECI !== undefined ||
      env.BUILDKITE !== undefined)
  ) {
    return true
  }
  return false
}

const detectWidth = (explicit?: number | undefined): number => {
  if (explicit !== undefined && Number.isFinite(explicit)) {
    return Math.max(60, Math.floor(explicit))
  }
  const cols = getRuntimeProcess()?.stdout?.columns
  if (cols !== undefined && Number.isFinite(cols) && cols >= 60) {
    return Math.max(MIN_WIDTH, Math.min(Math.floor(cols), MAX_WIDTH))
  }
  return DEFAULT_WIDTH
}

const detectCwd = (explicit?: string | undefined): string | undefined => {
  if (explicit !== undefined) return explicit
  try {
    return getRuntimeProcess()?.cwd?.()
  } catch {
    return undefined
  }
}

const stripAnsi = (s: string): string => s.replace(ANSI_RE, "")
const visLen = (s: string): number => stripAnsi(s).length

interface Palette {
  readonly bold: (text: string) => string
  readonly dim: (text: string) => string
  readonly gray: (text: string) => string
  readonly red: (text: string) => string
  readonly boldRed: (text: string) => string
  readonly green: (text: string) => string
  readonly boldGreen: (text: string) => string
  readonly yellow: (text: string) => string
  readonly boldYellow: (text: string) => string
  readonly magenta: (text: string) => string
  readonly boldMagenta: (text: string) => string
  readonly cyan: (text: string) => string
  readonly boldCyan: (text: string) => string
  readonly pillFail: (text: string) => string
  readonly pillPass: (text: string) => string
  readonly pillFixture: (text: string) => string
}

const makePalette = (useColor: boolean): Palette => {
  const sgr = (...codes: ReadonlyArray<number>) => (text: string): string =>
    useColor ? `\u001b[${codes.join(";")}m${text}\u001b[0m` : text
  return {
    bold: sgr(1),
    dim: sgr(2),
    gray: sgr(90),
    red: sgr(31),
    boldRed: sgr(1, 31),
    green: sgr(32),
    boldGreen: sgr(1, 32),
    yellow: sgr(33),
    boldYellow: sgr(1, 33),
    magenta: sgr(35),
    boldMagenta: sgr(1, 35),
    cyan: sgr(36),
    boldCyan: sgr(1, 36),
    pillFail: sgr(41, 97, 1),
    pillPass: sgr(42, 30, 1),
    pillFixture: sgr(45, 97, 1)
  }
}

const suiteKeyOf = (path: ReadonlyArray<string>): string => path.length > 1 ? path.slice(0, -1).join(" › ") : "Tests"

/** @internal */
export const computeSuiteCounts = (
  tests: ReadonlyArray<{ readonly path: ReadonlyArray<string> }>
): Readonly<Record<string, number>> | undefined => {
  if (tests.length === 0) return undefined
  const counts: Record<string, number> = {}
  for (const t of tests) {
    const key = suiteKeyOf(t.path)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

const stripFileScheme = (raw: string): string => raw.startsWith("file://") ? raw.slice("file://".length) : raw

const relPath = (raw: string, cwd: string | undefined): string => {
  if (raw.length === 0) return ""
  const clean = stripFileScheme(raw.trim())
  if (cwd === undefined || cwd.length === 0) return clean
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean
}

const CALL_SITE_PAREN_RE = /^(.*?)\s*\((.+?):(\d+)(?::(\d+))?\)$/
const CALL_SITE_BARE_RE = /^(.+?):(\d+)(?::(\d+))?$/

const formatLocation = (raw: string, cwd: string | undefined): string => {
  const cleaned = raw.trim().replace(/^at\s+/, "")
  if (cleaned.length === 0 || cleaned === "<unknown>") return ""
  const paren = CALL_SITE_PAREN_RE.exec(cleaned)
  if (paren !== null) {
    const file = relPath(paren[2]!, cwd)
    const line = paren[3]!
    const col = paren[4]
    return col !== undefined ? `${file}:${line}:${col}` : `${file}:${line}`
  }
  const bare = CALL_SITE_BARE_RE.exec(cleaned)
  if (bare !== null) {
    const file = relPath(bare[1]!, cwd)
    const line = bare[2]!
    const col = bare[3]
    return col !== undefined ? `${file}:${line}:${col}` : `${file}:${line}`
  }
  return relPath(cleaned, cwd)
}

const fmtMs = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms"
  if (ms < 1) return "<1ms"
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 10_000) return `${(ms / 1_000).toFixed(2)}s`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const secs = Math.floor(ms / 1_000)
  return `${Math.floor(secs / 60)}m ${secs % 60}s`
}

const fmtBytes = (bytes: number): string => {
  if (bytes < 1_024) return `${bytes} B`
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`
}

const truncatePlain = (str: string, maxLen: number): string => {
  if (maxLen <= 0) return ""
  if (str.length <= maxLen) return str
  if (maxLen === 1) return "…"
  return `${str.slice(0, maxLen - 1)}…`
}

const padRightVis = (str: string, target: number): string => {
  const len = visLen(str)
  return len >= target ? str : str + " ".repeat(target - len)
}

const padLeftVis = (str: string, target: number): string => {
  const len = visLen(str)
  return len >= target ? str : " ".repeat(target - len) + str
}

const spread = (left: string, right: string, width: number, minGap = 2): string => {
  const gap = Math.max(minGap, width - visLen(left) - visLen(right))
  return `${left}${" ".repeat(gap)}${right}`
}

const wrapPlain = (text: string, maxWidth: number): ReadonlyArray<string> => {
  const width = Math.max(20, maxWidth)
  const out: Array<string> = []
  for (const para of text.split(/\r?\n/)) {
    if (para.length <= width) {
      out.push(para)
      continue
    }
    let rem = para
    while (rem.length > width) {
      const slice = rem.slice(0, width)
      const sp = slice.lastIndexOf(" ")
      const cut = sp > Math.floor(width * 0.4) ? sp : width
      out.push(rem.slice(0, cut))
      rem = rem.slice(cut).trimStart()
    }
    if (rem.length > 0) out.push(rem)
  }
  return out
}

const firstLineOf = (text: string): string => text.split(/\r?\n/, 1)[0]?.trim() ?? ""

const splitMatrixPath = (
  path: ReadonlyArray<string>
): { readonly branch: string | undefined; readonly suites: ReadonlyArray<string>; readonly leaf: string } => {
  if (path.length === 0) {
    return { branch: undefined, suites: [], leaf: "" }
  }
  if (path.length >= 2 && path[0]!.startsWith("[") && path[0]!.endsWith("]")) {
    return {
      branch: path[0]!.slice(1, -1),
      suites: path.slice(1, -1),
      leaf: path[path.length - 1]!
    }
  }
  return {
    branch: undefined,
    suites: path.slice(0, -1),
    leaf: path[path.length - 1]!
  }
}

const extractPlayDetails = (
  failure: Extract<Reporter.TestFailure, { readonly _tag: "PlayStepFailure" }>
): { readonly pageUrl: string | undefined; readonly cause: string } => {
  const lines = failure.message.split(/\r?\n/)
  let pageUrl: string | undefined = undefined
  const causeLines: Array<string> = []
  let inBoilerplate = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (i === 0 && line.startsWith("Play failed at step ")) continue
    if (line.startsWith("Page URL: ")) {
      pageUrl = line.slice("Page URL: ".length).trim()
      continue
    }
    if (/^\s+[✓✗]\s+\d+\.\s+/.test(line)) continue
    if (
      line === "Pending held requests:" ||
      line === "Failed HTTP/network requests:" ||
      line === "Uncaught page errors:" ||
      line === "Console errors:"
    ) {
      inBoilerplate = true
      continue
    }
    if (inBoilerplate) {
      if (line.trim() === "" || line.startsWith("  - ")) continue
      inBoilerplate = false
    }
    if (line.trim().length > 0 || causeLines.length > 0) {
      causeLines.push(line)
    }
  }
  while (causeLines.length > 0 && causeLines[causeLines.length - 1]!.trim() === "") {
    causeLines.pop()
  }
  return { pageUrl, cause: causeLines.join("\n") || failure.message }
}

const STACK_FRAME_RE = /^\s*at\s+(?:(.*?)\s+\((.+?)(?::(\d+))?(?::(\d+))?\)|(.+?)(?::(\d+))?(?::(\d+))?)\s*$/

const isLibraryFile = (file: string): boolean =>
  file.startsWith("node:") ||
  file.includes("/node_modules/") ||
  file.startsWith("node_modules/") ||
  file === "<anonymous>" ||
  file.startsWith("internal/")

interface ParsedStack {
  readonly header: string
  readonly frames: ReadonlyArray<{ readonly fn: string; readonly loc: string; readonly app: boolean }>
}

const parseStackTrace = (message: string, cwd: string | undefined): ParsedStack | undefined => {
  const lines = message.split(/\r?\n/)
  const firstFrameIdx = lines.findIndex((l) => STACK_FRAME_RE.test(l))
  if (firstFrameIdx === -1) return undefined
  const header = lines.slice(0, firstFrameIdx).filter((l) => l.trim().length > 0).join("\n")
  const frames: Array<{ readonly fn: string; readonly loc: string; readonly app: boolean }> = []
  for (let i = firstFrameIdx; i < lines.length; i++) {
    const m = STACK_FRAME_RE.exec(lines[i]!)
    if (m === null) continue
    const fn = (m[1] ?? "").trim()
    const rawFile = stripFileScheme((m[2] ?? m[5] ?? "").trim())
    if (rawFile.length === 0) continue
    const line = m[3] ?? m[6]
    const col = m[4] ?? m[7]
    const loc = `${relPath(rawFile, cwd)}${line !== undefined ? `:${line}` : ""}${col !== undefined ? `:${col}` : ""}`
    frames.push({ fn, loc, app: !isLibraryFile(rawFile) })
  }
  return frames.length > 0 ? { header, frames } : undefined
}

const isLineDiff = (diff: string): boolean =>
  diff.includes("\n") && (diff.startsWith("--- ") || /^(?:[-+]) /m.test(diff))

interface FlatStep {
  readonly step: Reporter.StepNode
  readonly depth: number
}

const flattenSteps = (
  steps: ReadonlyArray<Reporter.StepNode>,
  depth: number,
  out: Array<FlatStep>
): void => {
  for (const step of steps) {
    out.push({ step, depth })
    if (step.children.length > 0) {
      flattenSteps(step.children, depth + 1, out)
    }
  }
}

const findOpenAncestors = <T extends { readonly depth: number }>(
  flat: ReadonlyArray<T>,
  index: number
): Array<T> => {
  const ancestors: Array<T> = []
  let neededDepth = flat[index]!.depth - 1
  for (let i = index - 1; i >= 0 && neededDepth >= 0; i--) {
    const item = flat[i]!
    if (item.depth === neededDepth) {
      ancestors.push(item)
      neededDepth -= 1
    }
  }
  ancestors.reverse()
  return ancestors
}

const selectTrailingSteps = <T extends { readonly depth: number }>(
  flat: ReadonlyArray<T>,
  maxLines: number
): {
  readonly ancestors: ReadonlyArray<T>
  readonly omitted: number
  readonly tail: ReadonlyArray<T>
} => {
  if (flat.length <= maxLines) {
    return { ancestors: [], omitted: 0, tail: flat }
  }
  let tailStart = flat.length - maxLines
  let ancestors = findOpenAncestors(flat, tailStart)
  while (tailStart < flat.length - 1 && ancestors.length + (flat.length - tailStart) > maxLines) {
    tailStart += 1
    ancestors = findOpenAncestors(flat, tailStart)
  }
  return {
    ancestors,
    omitted: Math.max(0, tailStart - ancestors.length),
    tail: flat.slice(tailStart)
  }
}

type PendingFixture =
  | {
    readonly kind: "ready"
    readonly fixtureId: string
    readonly tier: Reporter.FixtureTier
    readonly branch?: string | undefined
    readonly workerId?: number | undefined
    readonly durationMs: number
    readonly services?: ReadonlyArray<string> | undefined
  }
  | {
    readonly kind: "failed"
    readonly fixtureId: string
    readonly tier: Reporter.FixtureTier | undefined
    readonly branch?: string | undefined
    readonly workerId?: number | undefined
    readonly failure: Reporter.TestFailure
  }

const mergedIntervalsMs = (intervals: ReadonlyArray<readonly [number, number]>): number => {
  if (intervals.length === 0) return 0
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0])
  let [curStart, curEnd] = sorted[0]!
  let total = 0
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]!
    if (start <= curEnd) {
      if (end > curEnd) curEnd = end
    } else {
      total += curEnd - curStart
      curStart = start
      curEnd = end
    }
  }
  return total + (curEnd - curStart)
}

interface TerminalState {
  readonly width: number
  readonly cwd: string | undefined
  readonly palette: Palette
  readonly verbosity: Reporter.TerminalVerbosity
  readonly previousRun: ReadonlyMap<string, Reporter.PreviousTestOutcome> | undefined
  readonly showMatched: boolean
  readonly workers: number
  readonly seed: number | undefined
  readonly suiteCounts: ReadonlyMap<string, number> | undefined
  readonly pendingFixtures: Array<PendingFixture>
  readonly failedFixtures: Array<Extract<PendingFixture, { readonly kind: "failed" }>>
  readonly blockedCountByFixture: Map<string, number>
  readonly blockedSuitesByFixture: Map<string, Set<string>>
  readonly testStartMs: Map<string, number>
  readonly suiteIntervals: Map<string, Array<readonly [number, number]>>
  readonly bufferedSuites: Map<string, Array<Reporter.TestResult>>
  readonly seenSuites: Set<string>
  readonly completedResults: Array<Reporter.TestResult>
  readonly flushedFailures: Array<Reporter.TestResult>
  readonly flushedSuiteCount: number
}

const makeInitialState = (options?: TerminalFormatterOptions | undefined): TerminalState => ({
  width: detectWidth(options?.width),
  cwd: detectCwd(options?.cwd),
  palette: makePalette(options?.color ?? detectColor()),
  verbosity: options?.verbosity ?? "compact",
  previousRun: normalizePreviousRun(options?.previousRun),
  showMatched: options?.showMatched === true,
  workers: 1,
  seed: undefined,
  suiteCounts: undefined,
  pendingFixtures: [],
  failedFixtures: [],
  blockedCountByFixture: new Map(),
  blockedSuitesByFixture: new Map(),
  testStartMs: new Map(),
  suiteIntervals: new Map(),
  bufferedSuites: new Map(),
  seenSuites: new Set(),
  completedResults: [],
  flushedFailures: [],
  flushedSuiteCount: 0
})

const styleDur = (c: Palette, ms: number, failed = false): string => {
  const txt = fmtMs(ms)
  if (failed && ms >= 1_000) return c.red(txt)
  if (ms >= 3_000) return c.boldYellow(txt)
  if (ms >= 1_000) return c.yellow(txt)
  return c.dim(txt)
}

const colorDiffLine = (c: Palette, line: string): string => {
  if (line.startsWith("- ")) return c.green(line)
  if (line.startsWith("+ ")) return c.red(line)
  return c.dim(line)
}

const renderMeterBar = (c: Palette, rep: Reporter.RunReport, totalWidth: number): string => {
  const total = Math.max(1, rep.total)
  const pctNum = rep.total === 0 ? 0 : Math.round((rep.passed / total) * 100)
  const pctLabel = `${pctNum}%`.padStart(4)
  const barWidth = Math.max(20, totalWidth - 2 - pctLabel.length)
  const cleanPass = Math.max(0, rep.passed - rep.flaky)
  const segs = [
    { n: cleanPass, color: c.green },
    { n: rep.flaky, color: c.yellow },
    { n: rep.failed, color: c.red },
    { n: rep.blocked, color: c.magenta },
    { n: rep.skipped, color: c.gray }
  ].filter((s) => s.n > 0)

  if (segs.length === 0) {
    return `${c.dim("─".repeat(barWidth))}  ${c.dim(pctLabel)}`
  }

  let remaining = barWidth
  const parts = segs.map((s, i) => {
    const cells = i === segs.length - 1
      ? Math.max(1, remaining)
      : Math.max(1, Math.round((s.n / total) * barWidth))
    const clamped = Math.min(cells, remaining)
    remaining -= clamped
    return s.color("━".repeat(clamped))
  })
  if (remaining > 0) parts.push(c.dim("─".repeat(remaining)))
  const hasErr = rep.failed + rep.blocked + rep.preRunFailures.length + rep.teardownFailures.length > 0
  const pctStyled = hasErr ? c.dim(pctLabel) : c.green(pctLabel)
  return `${parts.join("")}  ${pctStyled}`
}

const renderFixturesBlock = (state: TerminalState, out: Array<string>): void => {
  if (state.pendingFixtures.length === 0) return
  const batch = state.pendingFixtures.splice(0, state.pendingFixtures.length)
  const c = state.palette
  const w = state.width

  const nFail = batch.filter((f) => f.kind === "failed").length
  const nReady = batch.length - nFail
  const tallyParts: Array<string> = []
  if (nReady > 0) tallyParts.push(c.green(`${nReady} ready`))
  if (nFail > 0) tallyParts.push(c.red(`${nFail} failed`))

  out.push(spread(c.bold("fixtures"), tallyParts.join(c.dim(" · ")), w))

  batch.forEach((fx, i) => {
    const joint = c.dim(i === batch.length - 1 ? "└─ " : "├─ ")
    const scopeParts: Array<string> = []
    if (fx.tier !== undefined) scopeParts.push(fx.tier)
    if (fx.workerId !== undefined) scopeParts.push(`w${fx.workerId}`)
    const scope = scopeParts.length > 0 ? `  ${c.dim(scopeParts.join(" · "))}` : ""
    const branch = fx.branch !== undefined ? `${c.cyan(fx.branch)}${c.dim(" › ")}` : ""

    if (fx.kind === "ready") {
      const dur = styleDur(c, fx.durationMs)
      const prefix = `${joint}${c.cyan("●")} ${branch}${fx.fixtureId}`
      let servicesSuffix = ""
      if (fx.services !== undefined && fx.services.length > 0) {
        const joined = fx.services.join(", ")
        const maxInner = w - visLen(prefix) - visLen(scope) - visLen(dur) - 5
        if (maxInner >= 2) {
          servicesSuffix = ` ${c.dim(`(${truncatePlain(joined, maxInner)})`)}`
        }
      }
      const left = `${prefix}${servicesSuffix}${scope}`
      out.push(spread(left, dur, w))
    } else {
      const right = c.dim("—")
      const head = `${joint}${c.red("✕")} ${branch}${c.boldRed(fx.fixtureId)}${scope}  `
      const maxMsg = Math.max(16, w - visLen(head) - visLen(right) - 2)
      const msg = c.red(truncatePlain(firstLineOf(fx.failure.message), maxMsg))
      out.push(spread(`${head}${msg}`, right, w))
    }
  })
  out.push("")
}

const renderSuiteBlock = (
  state: TerminalState,
  items: ReadonlyArray<Reporter.TestResult>,
  out: Array<string>
): number => {
  if (items.length === 0) return state.flushedSuiteCount
  renderFixturesBlock(state, out)

  const c = state.palette
  const w = state.width
  const { branch, suites } = splitMatrixPath(items[0]!.path)

  const sPass = items.filter((r) => r.status === "passed").length
  const sFlaky = items.filter((r) => r.status === "passed" && r.flaky === true).length
  const sFail = items.filter((r) => r.status === "failed").length
  const sBlock = items.filter((r) => r.status === "blocked").length
  const sSkip = items.filter((r) => r.status === "skipped").length
  const key = suiteKeyOf(items[0]!.path)
  const intervals = state.suiteIntervals.get(key)
  state.suiteIntervals.delete(key)
  const maxDur = items.reduce((acc, r) => Math.max(acc, r.durationMs), 0)
  const sDur = intervals !== undefined && intervals.length > 0
    ? Math.max(mergedIntervalsMs(intervals), maxDur)
    : maxDur

  const suiteText = suites.length > 0 ? suites.join(" › ") : "Tests"
  const tallyParts: Array<string> = []
  if (sFail > 0) tallyParts.push(c.red(`${sFail} failed`))
  if (sFlaky > 0) tallyParts.push(c.yellow(`${sFlaky} flaky`))
  if (sBlock > 0) tallyParts.push(c.magenta(`${sBlock} blocked`))
  if (sSkip > 0) tallyParts.push(c.dim(`${sSkip} skipped`))

  const ratio = sFail === 0 && sBlock === 0 && sSkip === 0 && sFlaky === 0
    ? c.green(`${sPass}/${items.length}`)
    : c.dim(`${sPass}/${items.length}`)
  const tally = tallyParts.length > 0 ? `${ratio} ${c.dim("·")} ${tallyParts.join(c.dim(" · "))}` : ratio
  const durRight = sDur > 0 ? styleDur(c, sDur, sFail > 0) : c.dim("—")
  const rightHeader = `${tally}  ${durRight}`

  const branchPrefix = branch !== undefined ? `${c.cyan(branch)}${c.dim(" › ")}` : ""
  const maxSuiteLen = Math.max(16, w - visLen(branchPrefix) - visLen(rightHeader) - 2)
  const truncatedSuite = truncatePlain(suiteText, maxSuiteLen)
  const styledSuite = sFail > 0
    ? c.boldRed(truncatedSuite)
    : sBlock > 0
    ? c.boldMagenta(truncatedSuite)
    : c.bold(truncatedSuite)
  const suiteTitle = `${branchPrefix}${styledSuite}`

  out.push(spread(suiteTitle, rightHeader, w))

  items.forEach((r, i) => {
    const last = i === items.length - 1
    const joint = c.dim(last ? "└─ " : "├─ ")
    const rail = c.dim(last ? "   " : "│  ")
    const leaf = r.path[r.path.length - 1] ?? r.name

    if (r.status === "passed") {
      if (r.flaky === true) {
        const right = styleDur(c, r.durationMs)
        const suffix = `  ${c.yellow("flaky")} ${c.dim(`(attempt ${r.attempts})`)}`
        const maxLeaf = Math.max(18, w - 5 - visLen(suffix) - visLen(right) - 2)
        const left = `${joint}${c.yellow("↻")} ${c.bold(truncatePlain(leaf, maxLeaf))}${suffix}`
        out.push(spread(left, right, w))
        const priorFailures = r.priorFailures ?? []
        priorFailures.forEach((pf, pi) => {
          const subJoint = c.dim(pi === priorFailures.length - 1 ? "└─" : "├─")
          const pfx = `${rail}${subJoint} ${c.dim(`#${pf.attempt} failed (${fmtMs(pf.durationMs)}):`)} `
          const rawMsg = firstLineOf(pf.failure.message) || pf.failure._tag
          const msg = truncatePlain(rawMsg, Math.max(16, w - visLen(pfx)))
          out.push(`${pfx}${c.dim(msg)}`)
        })
      } else {
        const right = styleDur(c, r.durationMs)
        const maxLeaf = Math.max(18, w - 5 - visLen(right) - 2)
        out.push(spread(`${joint}${c.green("✓")} ${truncatePlain(leaf, maxLeaf)}`, right, w))
      }
    } else if (r.status === "failed") {
      state.flushedFailures.push(r)
      const num = state.flushedFailures.length
      const right = styleDur(c, r.durationMs, true)
      const ref = `  ${c.boldRed(`[${num}]`)}${r.attempts > 1 ? ` ${c.dim(`(${r.attempts} attempts)`)}` : ""}`
      const maxLeaf = Math.max(18, w - 5 - visLen(ref) - visLen(right) - 2)
      out.push(spread(`${joint}${c.red("✕")} ${c.boldRed(truncatePlain(leaf, maxLeaf))}${ref}`, right, w))
    } else if (r.status === "skipped") {
      const right = c.dim("skip")
      const base = `${joint}${c.dim("○")} ${c.dim(leaf)}`
      const rem = w - visLen(base) - visLen(right) - 5
      const reason = r.skipReason !== undefined && r.skipReason.length > 0 && rem >= 12
        ? ` ${c.dim(`— ${truncatePlain(r.skipReason, rem)}`)}`
        : ""
      out.push(spread(`${base}${reason}`, right, w))
    } else {
      const right = c.magenta("blck")
      const fxId = r.failure !== undefined && "fixtureId" in r.failure && Predicate.isString(r.failure.fixtureId)
        ? r.failure.fixtureId
        : undefined
      const fallbackReason = r.failure !== undefined ? firstLineOf(r.failure.message) : ""
      const note = fxId !== undefined
        ? ` ${c.dim(`— fixture "${fxId}"`)}`
        : fallbackReason.length > 0
        ? ` ${c.dim(`— ${truncatePlain(fallbackReason, 36)}`)}`
        : ""
      const maxLeaf = Math.max(18, w - 5 - visLen(note) - visLen(right) - 2)
      out.push(spread(`${joint}${c.magenta("⊘")} ${c.magenta(truncatePlain(leaf, maxLeaf))}${note}`, right, w))
    }
  })

  out.push("")
  return state.flushedSuiteCount + 1
}

const renderFixtureBox = (
  state: TerminalState,
  fx: Extract<PendingFixture, { readonly kind: "failed" }>,
  out: Array<string>
): void => {
  const c = state.palette
  const w = state.width
  const border = c.magenta("│")
  const count = state.blockedCountByFixture.get(fx.fixtureId) ?? 0
  const suites = Array.from(state.blockedSuitesByFixture.get(fx.fixtureId) ?? [])

  const meta = [
    c.red(fx.failure._tag),
    fx.tier !== undefined ? c.dim(fx.tier) : undefined,
    fx.branch !== undefined ? c.cyan(fx.branch) : undefined,
    fx.workerId !== undefined ? c.dim(`w${fx.workerId}`) : undefined
  ].filter((x): x is string => x !== undefined)

  out.push(`${c.magenta("╭─")}${c.pillFixture(" FIXTURE ")} ${c.bold(fx.fixtureId)}`)
  out.push(`${border}  ${meta.join(c.dim(" · "))}`)
  out.push(border)
  for (const line of wrapPlain(fx.failure.message, w - 4)) {
    out.push(`${border}  ${c.boldRed(line)}`)
  }
  if (count > 0) {
    const suiteList = suites.length > 0 ? ` in ${suites.join(", ")}` : ""
    out.push(border)
    out.push(`${c.magenta("├─")} ${c.dim("impact")}`)
    out.push(`${border}  ${c.magenta(`blocked ${count} test${count === 1 ? "" : "s"}${suiteList}`)}`)
  }
  out.push(c.magenta(`╰${"─".repeat(w - 1)}`))
  out.push("")
}

const renderSystemFailureBox = (
  state: TerminalState,
  badge: string,
  failure: Reporter.TestFailure,
  out: Array<string>
): void => {
  const c = state.palette
  const w = state.width
  const border = c.red("│")

  const titleDetail = failure._tag === "TeardownFailure" && failure.fixtureId !== undefined
    ? `${failure.fixtureId}${failure.timedOut ? " (timed out)" : ""}`
    : failure._tag
  const meta = [
    c.red(failure._tag),
    c.dim(`@${failure.phase}`),
    failure._tag === "TeardownFailure" && failure.timedOut ? c.yellow("timed out") : undefined
  ].filter((x): x is string => x !== undefined)

  out.push(`${c.red("╭─")}${c.pillFail(` ${badge} `)} ${c.bold(titleDetail)}`)
  out.push(`${border}  ${meta.join(c.dim(" · "))}`)
  out.push(border)
  for (const line of wrapPlain(failure.message, w - 4)) {
    out.push(`${border}  ${line}`)
  }
  out.push(c.red(`╰${"─".repeat(w - 1)}`))
  out.push("")
}

const appendStackOrMessage = (
  border: string,
  tee: (title: string) => string,
  c: Palette,
  w: number,
  cwd: string | undefined,
  message: string,
  out: Array<string>
): void => {
  const parsed = parseStackTrace(message, cwd)
  if (parsed !== undefined) {
    for (const line of wrapPlain(parsed.header, w - 4)) {
      out.push(`${border}  ${c.bold(line)}`)
    }
    out.push(border)
    out.push(tee("stacktrace"))
    let hidden = 0
    for (const fr of parsed.frames) {
      if (fr.app) {
        if (hidden > 0) {
          out.push(`${border}  ${c.dim(`⋯ ${hidden} library frame${hidden === 1 ? "" : "s"}`)}`)
          hidden = 0
        }
        out.push(`${border}  ${c.red("❯")} ${fr.fn.length > 0 ? `${c.bold(fr.fn)}  ` : ""}${c.cyan(fr.loc)}`)
      } else {
        hidden += 1
      }
    }
    if (hidden > 0) {
      out.push(`${border}  ${c.dim(`⋯ ${hidden} library frame${hidden === 1 ? "" : "s"}`)}`)
    }
  } else {
    for (const line of wrapPlain(message, w - 4)) {
      out.push(`${border}  ${line}`)
    }
  }
}

const renderFailureBox = (
  state: TerminalState,
  index: number,
  total: number,
  r: Reporter.TestResult,
  out: Array<string>
): void => {
  const c = state.palette
  const w = state.width
  const f = r.failure
  const { branch, suites, leaf } = splitMatrixPath(r.path)
  const pathLabel = `${branch !== undefined ? `${c.cyan(branch)}${c.dim(" › ")}` : ""}${
    suites.length > 0 ? `${c.dim(suites.join(" › "))}${c.dim(" › ")}` : ""
  }${c.bold(leaf)}`

  const rawSite = f !== undefined && f._tag === "AssertionFailure" && f.callSite !== undefined
    ? f.callSite
    : r.site
  const site = formatLocation(rawSite, state.cwd)

  const border = c.red("│")
  const tee = (title: string): string => `${c.red("├─")} ${c.dim(title)}`

  out.push(`${c.red("╭─")}${c.boldRed(`[${index}/${total}]`)} ${c.pillFail(" FAIL ")} ${pathLabel}`)
  const meta = [
    site.length > 0 ? c.cyan(site) : undefined,
    f !== undefined ? c.red(f._tag) : undefined,
    f !== undefined && f.phase !== "execution" ? c.dim(`@${f.phase}`) : undefined,
    c.dim(fmtMs(r.durationMs)),
    r.attempts > 1 ? c.yellow(`${r.attempts} attempts`) : undefined,
    r.workerId !== undefined ? c.dim(`w${r.workerId}`) : undefined
  ].filter((x): x is string => x !== undefined)
  if (meta.length > 0) {
    out.push(`${border}  ${meta.join(c.dim(" · "))}`)
  }
  out.push(border)

  if (f !== undefined) {
    switch (f._tag) {
      case "PlayStepFailure": {
        const { cause, pageUrl } = extractPlayDetails(f)
        for (const line of wrapPlain(cause, w - 4)) {
          out.push(`${border}  ${c.bold(line)}`)
        }
        if (pageUrl !== undefined && pageUrl.length > 0) {
          out.push(`${border}  ${c.dim("url:")} ${c.cyan(pageUrl)}`)
        }

        if (r.steps.length === 0 && f.transcript.length > 0) {
          out.push(border)
          out.push(tee("play transcript"))
          const innerW = w - 11
          for (const step of f.transcript.slice(0, MAX_STEP_LINES)) {
            const icon = step.status === "passed" ? c.green("✓") : c.red("✕")
            const durCol = padLeftVis(styleDur(c, step.durationMs, step.status === "failed"), 6)
            const rawText = truncatePlain(`${step.index + 1}. ${step.label}`, innerW - 2)
            const styledText = step.status === "passed" ? c.dim(rawText) : rawText
            const gap = Math.max(2, innerW - rawText.length)
            out.push(`${border}  ${icon} ${styledText}${" ".repeat(gap)}${durCol}`)
          }
        }

        const failedReqs = f.failedRequests ?? []
        if (
          f.pendingRequests.length > 0 ||
          failedReqs.length > 0 ||
          f.pageErrors.length > 0 ||
          f.consoleErrors.length > 0
        ) {
          out.push(border)
          out.push(tee("browser diagnostics"))
          const appendDiag = (label: string, items: ReadonlyArray<string>, colorFn: (s: string) => string) => {
            for (const item of items.slice(0, MAX_LIST_ITEMS)) {
              out.push(`${border}  ${colorFn(padRightVis(label, 9))} ${colorFn(sanitizeTerminalLine(item))}`)
            }
            if (items.length > MAX_LIST_ITEMS) {
              out.push(`${border}  ${padRightVis("", 9)} ${c.dim(`… (+${items.length - MAX_LIST_ITEMS} more)`)}`)
            }
          }
          appendDiag("pending", f.pendingRequests, c.yellow)
          appendDiag("http", failedReqs, c.red)
          appendDiag("page err", f.pageErrors, c.red)
          appendDiag("console", f.consoleErrors, (s) => s)
        }
        break
      }

      case "AssertionFailure": {
        if (f.operator === "Assert.fail") {
          const reason = f.label ?? f.actual
          for (const line of wrapPlain(reason, w - 4)) {
            out.push(`${border}  ${c.bold(line)}`)
          }
          break
        }
        const heading = f.label !== undefined ? `${f.operator} — ${f.label}` : f.operator
        for (const line of wrapPlain(heading, w - 4)) {
          out.push(`${border}  ${c.bold(line)}`)
        }
        if (f.diff !== undefined && f.diff.length > 0 && isLineDiff(f.diff)) {
          out.push(border)
          out.push(tee(`diff  (${c.green("- expected")}  ${c.red("+ actual")})`))
          for (const line of f.diff.split(/\r?\n/)) {
            if (line.startsWith("--- ") || line.startsWith("+++ ")) continue
            out.push(`${border}  ${colorDiffLine(c, line)}`)
          }
        } else {
          if (f.diff !== undefined && f.diff.length > 0) {
            for (const line of wrapPlain(f.diff, w - 4)) {
              out.push(`${border}  ${c.yellow(line)}`)
            }
          }
          out.push(`${border}  ${c.green("expected:")} ${f.expected}`)
          out.push(`${border}  ${c.red("actual:  ")} ${f.actual}`)
        }
        break
      }

      case "PropertyFalsified": {
        out.push(
          `${border}  ${
            c.bold(
              `Falsified after ${f.runs} run${f.runs === 1 ? "" : "s"} (${f.shrinks} shrink${
                f.shrinks === 1 ? "" : "s"
              })`
            )
          }`
        )
        for (const line of wrapPlain(f.message, w - 4)) {
          out.push(`${border}  ${line}`)
        }
        if (f.replay !== undefined && f.replay.length > 0) {
          out.push(border)
          out.push(tee("reproduce"))
          out.push(`${border}  ${c.cyan(`kurogo test --replay ${f.replay}`)}`)
        }
        break
      }

      case "TimeoutFailure": {
        for (const line of wrapPlain(f.message, w - 4)) {
          out.push(`${border}  ${c.bold(line)}`)
        }
        out.push(`${border}  ${c.dim("budget:")} ${c.yellow(fmtMs(f.budgetMs))}`)
        if (f.activeStep !== undefined && f.activeStep.length > 0) {
          out.push(`${border}  ${c.dim("active step:")} ${f.activeStep}`)
        }
        if (f.liveFibers.length > 0) {
          const shown = f.liveFibers.slice(0, MAX_LIST_ITEMS).map((id) => `#${id}`).join(", ")
          const more = f.liveFibers.length > MAX_LIST_ITEMS
            ? ` (+${f.liveFibers.length - MAX_LIST_ITEMS} more)`
            : ""
          out.push(border)
          out.push(tee(`live fibers (${f.liveFibers.length})`))
          out.push(`${border}  ${c.dim(`${shown}${more}`)}`)
        }
        break
      }

      case "InvariantViolation": {
        if (f.reasons.length > 0) {
          for (const reason of f.reasons) {
            switch (reason._tag) {
              case "VacuousTest":
                out.push(`${border}  ${c.yellow("vacuous")}  No assertions recorded in "${reason.testName}"`)
                break
              case "UnawaitedOperation":
                out.push(
                  `${border}  ${c.boldRed("unawaited")}  ${reason.operations.length} un-yielded Play step(s)`
                )
                for (const op of reason.operations.slice(0, MAX_LIST_ITEMS)) {
                  const loc = formatLocation(op.callSite, state.cwd)
                  out.push(`${border}    ${c.dim("•")} ${op.label}${loc.length > 0 ? `  ${c.cyan(loc)}` : ""}`)
                }
                break
              case "LeakedFiber": {
                const summary = reason.fibers
                  .slice(0, MAX_LIST_ITEMS)
                  .map((fib) => `#${fib.fiberId} (${fib.blockedOn})`)
                  .join(", ")
                out.push(`${border}  ${c.boldRed("leaked fibers")}  ${summary}`)
                break
              }
              case "ClockDeadlock":
                out.push(
                  `${border}  ${
                    c.boldRed("clock deadlock")
                  }  ${reason.blockedFibers.length} fiber(s) blocked on sleeps (${
                    reason.pendingSleepsMs.slice(0, 6).map(fmtMs).join(", ")
                  })`
                )
                break
              case "LiveWaitInVirtualClock":
                out.push(
                  `${border}  ${c.boldRed("virtual clock")}  Live wait detected on fiber #${reason.fiberId}`
                )
                break
            }
          }
        } else {
          for (const line of wrapPlain(f.message, w - 4)) {
            out.push(`${border}  ${line}`)
          }
        }
        break
      }

      case "UnexpectedDomainError": {
        if (f.tag !== undefined && f.tag.length > 0) {
          out.push(`${border}  ${c.dim("error:")} ${c.boldRed(f.tag)}`)
        }
        appendStackOrMessage(border, tee, c, w, state.cwd, f.message, out)
        break
      }

      case "FixtureCrashed":
      case "FixtureBuildFailure":
      case "BlockedByFixture": {
        out.push(`${border}  ${c.dim("fixture:")} ${c.bold(f.fixtureId)}`)
        appendStackOrMessage(border, tee, c, w, state.cwd, f.message, out)
        break
      }

      case "TeardownFailure": {
        if (f.fixtureId !== undefined) {
          out.push(
            `${border}  ${c.dim("fixture:")} ${c.bold(f.fixtureId)}${f.timedOut ? ` ${c.yellow("(timed out)")}` : ""}`
          )
        }
        appendStackOrMessage(border, tee, c, w, state.cwd, f.message, out)
        break
      }

      case "DefectFailure":
      case "PreRunViolation": {
        appendStackOrMessage(border, tee, c, w, state.cwd, f.message, out)
        break
      }
    }
  }

  const annotationEntries = r.annotations !== undefined ? Object.entries(r.annotations) : []
  if (annotationEntries.length > 0) {
    out.push(border)
    out.push(tee("context"))
    const maxKeyLen = Math.min(24, Math.max(...annotationEntries.map(([k]) => visLen(k))))
    for (const [k, v] of annotationEntries) {
      out.push(`${border}  ${c.dim(padRightVis(`${k}:`, maxKeyLen + 1))} ${v}`)
    }
  }

  if (r.notes !== undefined && r.notes.length > 0) {
    out.push(border)
    out.push(tee("notes"))
    for (const note of r.notes) {
      const dataPart = note.data !== undefined ? `  ${c.dim(note.data)}` : ""
      out.push(`${border}  ${c.dim(`+${fmtMs(note.atMs)}`)} ${note.message}${dataPart}`)
    }
  }

  if (r.ariaSnapshot !== undefined && r.ariaSnapshot.length > 0) {
    const ariaLines = r.ariaSnapshot.split(/\r?\n/)
    out.push(border)
    out.push(tee("aria snapshot"))
    for (const line of ariaLines.slice(0, MAX_ARIA_SNAPSHOT_LINES)) {
      out.push(`${border}  ${sanitizeTerminalLine(line)}`)
    }
    if (ariaLines.length > MAX_ARIA_SNAPSHOT_LINES) {
      const remaining = ariaLines.length - MAX_ARIA_SNAPSHOT_LINES
      const ariaArtifactPath = r.artifacts.find((a) => a.name === "failure-aria.txt")?.path ??
        r.artifacts.find((a) => a.name.endsWith("-aria.txt"))?.path
      const seeMore = ariaArtifactPath !== undefined ? `; see ${ariaArtifactPath}` : ""
      out.push(`${border}  ${c.dim(`… (+${remaining} more line${remaining === 1 ? "" : "s"}${seeMore})`)}`)
    }
  }

  if (r.steps.length > 0) {
    const flat: Array<FlatStep> = []
    flattenSteps(r.steps, 0, flat)
    out.push(border)
    out.push(tee("steps"))
    const { ancestors, omitted, tail } = selectTrailingSteps(flat, MAX_STEP_LINES)
    const renderStepLine = ({ depth, step }: FlatStep) => {
      const icon = step.status === "passed" ? c.green("✓") : step.status === "interrupted" ? c.yellow("⊘") : c.red("✕")
      const indent = "  ".repeat(depth)
      const text = step.status === "passed" ? c.dim(step.label) : step.label
      const loc = step.status !== "passed" && step.callSite !== undefined
        ? formatLocation(step.callSite, state.cwd)
        : ""
      const locPart = loc.length > 0 ? `  ${c.cyan(loc)}` : ""
      out.push(`${border}  ${indent}${icon} ${text}  ${c.dim(fmtMs(step.durationMs))}${locPart}`)
    }
    for (const item of ancestors) {
      renderStepLine(item)
    }
    if (omitted > 0) {
      const omitIndent = "  ".repeat(ancestors.length)
      out.push(`${border}  ${omitIndent}${c.dim(`⋯ ${omitted} earlier step${omitted === 1 ? "" : "s"}`)}`)
    }
    for (const item of tail) {
      renderStepLine(item)
    }
  }

  if (r.priorFailures !== undefined && r.priorFailures.length > 0) {
    out.push(border)
    out.push(tee("prior attempts"))
    for (const pf of r.priorFailures) {
      const msg = firstLineOf(pf.failure.message) || pf.failure._tag
      const ctx = formatInlineAnnotations(pf.annotations)
      out.push(
        `${border}  ${c.dim(`#${pf.attempt}`)} ${c.dim(`(${fmtMs(pf.durationMs)})`)} ${c.red(pf.failure._tag)}  ${msg}${
          ctx.length > 0 ? c.dim(ctx) : ""
        }`
      )
    }
  }

  if (r.artifacts.length > 0) {
    out.push(border)
    out.push(tee("artifacts"))
    for (const art of r.artifacts) {
      const location = art.path !== undefined ? c.cyan(art.path) : art.name
      out.push(
        `${border}  ${c.dim(padRightVis(art.mediaType, 11))} ${c.dim(padLeftVis(fmtBytes(art.bytes), 7))}  ${location}`
      )
    }
  }

  out.push(c.red(`╰${"─".repeat(w - 1)}`))
  out.push("")
}

const formatCompactPath = (c: Palette, path: ReadonlyArray<string>, boldLeaf = false): string => {
  const { branch, leaf, suites } = splitMatrixPath(path)
  const parts: Array<string> = []
  if (branch !== undefined) parts.push(c.cyan(branch))
  if (suites.length > 0) parts.push(c.dim(suites.join(" › ")))
  const styledLeaf = boldLeaf ? c.bold(leaf) : leaf
  return parts.length > 0 ? `${parts.join(c.dim(" › "))}${c.dim(" › ")}${styledLeaf}` : styledLeaf
}

const appendCompactStackOrMessage = (
  c: Palette,
  cwd: string | undefined,
  message: string,
  out: Array<string>
): void => {
  const parsed = parseStackTrace(message, cwd)
  if (parsed !== undefined) {
    for (const line of parsed.header.split(/\r?\n/)) {
      out.push(`  ${c.bold(line)}`)
    }
    out.push(`  ${c.dim("stacktrace:")}`)
    let hidden = 0
    for (const fr of parsed.frames) {
      if (fr.app) {
        if (hidden > 0) {
          out.push(`    ${c.dim(`⋯ ${hidden} library frame${hidden === 1 ? "" : "s"}`)}`)
          hidden = 0
        }
        out.push(`    ${c.red("❯")} ${fr.fn.length > 0 ? `${c.bold(fr.fn)}  ` : ""}${c.cyan(fr.loc)}`)
      } else {
        hidden += 1
      }
    }
    if (hidden > 0) {
      out.push(`    ${c.dim(`⋯ ${hidden} library frame${hidden === 1 ? "" : "s"}`)}`)
    }
  } else {
    for (const line of message.split(/\r?\n/)) {
      out.push(`  ${line}`)
    }
  }
}

const renderCompactSystemFailure = (
  state: TerminalState,
  badge: string,
  failure: Reporter.TestFailure,
  out: Array<string>
): void => {
  const c = state.palette
  const titleDetail = failure._tag === "TeardownFailure" && failure.fixtureId !== undefined
    ? `${failure.fixtureId}${failure.timedOut ? " (timed out)" : ""}`
    : failure._tag
  out.push(`${c.boldRed(badge)}  ${c.bold(titleDetail)} ${c.dim(`(@${failure.phase})`)}`)
  for (const line of failure.message.split(/\r?\n/)) {
    out.push(`  ${line}`)
  }
  out.push("")
}

const renderCompactFixtureFailure = (
  state: TerminalState,
  fx: Extract<PendingFixture, { readonly kind: "failed" }>,
  out: Array<string>
): void => {
  const c = state.palette
  const count = state.blockedCountByFixture.get(fx.fixtureId) ?? 0
  const suites = Array.from(state.blockedSuitesByFixture.get(fx.fixtureId) ?? [])
  const meta = [
    c.red(fx.failure._tag),
    fx.tier !== undefined ? c.dim(fx.tier) : undefined,
    fx.branch !== undefined ? c.cyan(fx.branch) : undefined,
    fx.workerId !== undefined ? c.dim(`w${fx.workerId}`) : undefined
  ].filter((x): x is string => x !== undefined)

  out.push(`${c.boldMagenta("FIXTURE")}  ${c.bold(fx.fixtureId)}  ${meta.join(c.dim(" · "))}`)
  for (const line of fx.failure.message.split(/\r?\n/)) {
    out.push(`  ${c.boldRed(line)}`)
  }
  if (count > 0) {
    const suiteList = suites.length > 0 ? ` in ${suites.join(", ")}` : ""
    out.push(`  ${c.magenta(`blocked ${count} test${count === 1 ? "" : "s"}${suiteList}`)}`)
  }
  out.push("")
}

type FailureDeltaTag = "regression" | "new" | undefined

const renderCompactFailure = (
  state: TerminalState,
  index: number,
  total: number,
  r: Reporter.TestResult,
  deltaTag: FailureDeltaTag,
  out: Array<string>
): void => {
  const c = state.palette
  const f = r.failure
  const pathLabel = formatCompactPath(c, r.path, true)
  const rawSite = f !== undefined && f._tag === "AssertionFailure" && f.callSite !== undefined
    ? f.callSite
    : r.site
  const site = formatLocation(rawSite, state.cwd)

  const deltaSuffix = deltaTag === "regression"
    ? ` ${c.boldYellow("[regression]")}`
    : deltaTag === "new"
    ? ` ${c.cyan("[new]")}`
    : ""

  out.push(`${c.boldRed("FAIL")} ${c.boldRed(`[${index}/${total}]`)} ${pathLabel}${deltaSuffix}`)
  const meta = [
    site.length > 0 ? c.cyan(site) : undefined,
    f !== undefined ? c.red(f._tag) : undefined,
    f !== undefined && f.phase !== "execution" ? c.dim(`@${f.phase}`) : undefined,
    c.dim(fmtMs(r.durationMs)),
    r.attempts > 1 ? c.yellow(`${r.attempts} attempts`) : undefined,
    r.workerId !== undefined ? c.dim(`w${r.workerId}`) : undefined
  ].filter((x): x is string => x !== undefined)
  if (meta.length > 0) {
    out.push(`  ${meta.join(c.dim(" · "))}`)
  }

  if (f !== undefined) {
    switch (f._tag) {
      case "PlayStepFailure": {
        const { cause, pageUrl } = extractPlayDetails(f)
        for (const line of cause.split(/\r?\n/)) {
          out.push(`  ${c.bold(line)}`)
        }
        if (pageUrl !== undefined && pageUrl.length > 0) {
          out.push(`  ${c.dim("url:")} ${c.cyan(pageUrl)}`)
        }

        if (r.steps.length === 0 && f.transcript.length > 0) {
          out.push(`  ${c.dim("play transcript:")}`)
          for (const step of f.transcript.slice(0, MAX_STEP_LINES)) {
            const icon = step.status === "passed" ? c.green("✓") : c.red("✕")
            const label = `${step.index + 1}. ${step.label}`
            const styled = step.status === "passed" ? c.dim(label) : label
            out.push(`    ${icon} ${styled} ${c.dim(`(${fmtMs(step.durationMs)})`)}`)
          }
        }

        const failedReqs = f.failedRequests ?? []
        if (
          f.pendingRequests.length > 0 ||
          failedReqs.length > 0 ||
          f.pageErrors.length > 0 ||
          f.consoleErrors.length > 0
        ) {
          out.push(`  ${c.dim("browser diagnostics:")}`)
          const appendDiag = (label: string, items: ReadonlyArray<string>, colorFn: (s: string) => string) => {
            for (const item of items.slice(0, MAX_LIST_ITEMS)) {
              out.push(`    ${colorFn(`${label}:`)} ${colorFn(sanitizeTerminalLine(item))}`)
            }
            if (items.length > MAX_LIST_ITEMS) {
              out.push(`    ${c.dim(`… (+${items.length - MAX_LIST_ITEMS} more ${label})`)}`)
            }
          }
          appendDiag("pending", f.pendingRequests, c.yellow)
          appendDiag("http", failedReqs, c.red)
          appendDiag("page err", f.pageErrors, c.red)
          appendDiag("console", f.consoleErrors, (s) => s)
        }
        break
      }

      case "AssertionFailure": {
        if (f.operator === "Assert.fail") {
          const reason = f.label ?? f.actual
          for (const line of reason.split(/\r?\n/)) {
            out.push(`  ${c.bold(line)}`)
          }
          break
        }
        const heading = f.label !== undefined ? `${f.operator} — ${f.label}` : f.operator
        for (const line of heading.split(/\r?\n/)) {
          out.push(`  ${c.bold(line)}`)
        }
        if (f.diff !== undefined && f.diff.length > 0 && isLineDiff(f.diff)) {
          out.push(`  ${c.dim("diff")} (${c.green("- expected")}, ${c.red("+ actual")}):`)
          for (const line of f.diff.split(/\r?\n/)) {
            if (line.startsWith("--- ") || line.startsWith("+++ ")) continue
            out.push(`    ${colorDiffLine(c, line)}`)
          }
        } else {
          if (f.diff !== undefined && f.diff.length > 0) {
            for (const line of f.diff.split(/\r?\n/)) {
              out.push(`  ${c.yellow(line)}`)
            }
          }
          out.push(`  ${c.green("expected:")} ${f.expected}`)
          out.push(`  ${c.red("actual:")} ${f.actual}`)
        }
        break
      }

      case "PropertyFalsified": {
        out.push(
          `  ${
            c.bold(
              `Falsified after ${f.runs} run${f.runs === 1 ? "" : "s"} (${f.shrinks} shrink${
                f.shrinks === 1 ? "" : "s"
              })`
            )
          }`
        )
        for (const line of f.message.split(/\r?\n/)) {
          out.push(`  ${line}`)
        }
        if (f.replay !== undefined && f.replay.length > 0) {
          out.push(`  ${c.dim("reproduce:")} ${c.cyan(`kurogo test --replay ${f.replay}`)}`)
        }
        break
      }

      case "TimeoutFailure": {
        for (const line of f.message.split(/\r?\n/)) {
          out.push(`  ${c.bold(line)}`)
        }
        out.push(`  ${c.dim("budget:")} ${c.yellow(fmtMs(f.budgetMs))}`)
        if (f.activeStep !== undefined && f.activeStep.length > 0) {
          out.push(`  ${c.dim("active step:")} ${f.activeStep}`)
        }
        if (f.liveFibers.length > 0) {
          const shown = f.liveFibers.slice(0, MAX_LIST_ITEMS).map((id) => `#${id}`).join(", ")
          const more = f.liveFibers.length > MAX_LIST_ITEMS
            ? ` (+${f.liveFibers.length - MAX_LIST_ITEMS} more)`
            : ""
          out.push(`  ${c.dim(`live fibers (${f.liveFibers.length}):`)} ${c.dim(`${shown}${more}`)}`)
        }
        break
      }

      case "InvariantViolation": {
        if (f.reasons.length > 0) {
          for (const reason of f.reasons) {
            switch (reason._tag) {
              case "VacuousTest":
                out.push(`  ${c.yellow("vacuous:")} No assertions recorded in "${reason.testName}"`)
                break
              case "UnawaitedOperation":
                out.push(`  ${c.boldRed("unawaited:")} ${reason.operations.length} un-yielded Play step(s)`)
                for (const op of reason.operations.slice(0, MAX_LIST_ITEMS)) {
                  const loc = formatLocation(op.callSite, state.cwd)
                  out.push(`    ${c.dim("•")} ${op.label}${loc.length > 0 ? `  ${c.cyan(loc)}` : ""}`)
                }
                break
              case "LeakedFiber": {
                const summary = reason.fibers
                  .slice(0, MAX_LIST_ITEMS)
                  .map((fib) => `#${fib.fiberId} (${fib.blockedOn})`)
                  .join(", ")
                out.push(`  ${c.boldRed("leaked fibers:")} ${summary}`)
                break
              }
              case "ClockDeadlock":
                out.push(
                  `  ${c.boldRed("clock deadlock:")} ${reason.blockedFibers.length} fiber(s) blocked on sleeps (${
                    reason.pendingSleepsMs.slice(0, 6).map(fmtMs).join(", ")
                  })`
                )
                break
              case "LiveWaitInVirtualClock":
                out.push(`  ${c.boldRed("virtual clock:")} Live wait detected on fiber #${reason.fiberId}`)
                break
            }
          }
        } else {
          for (const line of f.message.split(/\r?\n/)) {
            out.push(`  ${line}`)
          }
        }
        break
      }

      case "UnexpectedDomainError": {
        if (f.tag !== undefined && f.tag.length > 0) {
          out.push(`  ${c.dim("error:")} ${c.boldRed(f.tag)}`)
        }
        appendCompactStackOrMessage(c, state.cwd, f.message, out)
        break
      }

      case "FixtureCrashed":
      case "FixtureBuildFailure":
      case "BlockedByFixture": {
        out.push(`  ${c.dim("fixture:")} ${c.bold(f.fixtureId)}`)
        appendCompactStackOrMessage(c, state.cwd, f.message, out)
        break
      }

      case "TeardownFailure": {
        if (f.fixtureId !== undefined) {
          out.push(
            `  ${c.dim("fixture:")} ${c.bold(f.fixtureId)}${f.timedOut ? ` ${c.yellow("(timed out)")}` : ""}`
          )
        }
        appendCompactStackOrMessage(c, state.cwd, f.message, out)
        break
      }

      case "DefectFailure":
      case "PreRunViolation": {
        appendCompactStackOrMessage(c, state.cwd, f.message, out)
        break
      }
    }
  }

  const annotationEntries = r.annotations !== undefined ? Object.entries(r.annotations) : []
  if (annotationEntries.length > 0) {
    out.push(`  ${c.dim("context:")}`)
    for (const [k, v] of annotationEntries) {
      out.push(`    ${c.dim(`${k}:`)} ${v}`)
    }
  }

  if (r.notes !== undefined && r.notes.length > 0) {
    out.push(`  ${c.dim("notes:")}`)
    for (const note of r.notes) {
      const dataPart = note.data !== undefined ? `  ${c.dim(note.data)}` : ""
      out.push(`    ${c.dim(`+${fmtMs(note.atMs)}`)} ${note.message}${dataPart}`)
    }
  }

  if (r.ariaSnapshot !== undefined && r.ariaSnapshot.length > 0) {
    const ariaLines = r.ariaSnapshot.split(/\r?\n/)
    out.push(`  ${c.dim("aria snapshot:")}`)
    for (const line of ariaLines.slice(0, MAX_ARIA_SNAPSHOT_LINES)) {
      out.push(`    ${sanitizeTerminalLine(line)}`)
    }
    if (ariaLines.length > MAX_ARIA_SNAPSHOT_LINES) {
      const remaining = ariaLines.length - MAX_ARIA_SNAPSHOT_LINES
      const ariaArtifactPath = r.artifacts.find((a) => a.name === "failure-aria.txt")?.path ??
        r.artifacts.find((a) => a.name.endsWith("-aria.txt"))?.path
      const seeMore = ariaArtifactPath !== undefined ? `; see ${ariaArtifactPath}` : ""
      out.push(`    ${c.dim(`… (+${remaining} more line${remaining === 1 ? "" : "s"}${seeMore})`)}`)
    }
  }

  if (r.steps.length > 0) {
    const flat: Array<FlatStep> = []
    flattenSteps(r.steps, 0, flat)
    out.push(`  ${c.dim("steps:")}`)
    const { ancestors, omitted, tail } = selectTrailingSteps(flat, MAX_STEP_LINES)
    const renderStepLine = ({ depth, step }: FlatStep) => {
      const icon = step.status === "passed" ? c.green("✓") : step.status === "interrupted" ? c.yellow("⊘") : c.red("✕")
      const indent = "  ".repeat(depth)
      const text = step.status === "passed" ? c.dim(step.label) : step.label
      const loc = step.status !== "passed" && step.callSite !== undefined
        ? formatLocation(step.callSite, state.cwd)
        : ""
      const locPart = loc.length > 0 ? `  ${c.cyan(loc)}` : ""
      out.push(`    ${indent}${icon} ${text} ${c.dim(`(${fmtMs(step.durationMs)})`)}${locPart}`)
    }
    for (const item of ancestors) {
      renderStepLine(item)
    }
    if (omitted > 0) {
      const omitIndent = "  ".repeat(ancestors.length)
      out.push(`    ${omitIndent}${c.dim(`⋯ ${omitted} earlier step${omitted === 1 ? "" : "s"}`)}`)
    }
    for (const item of tail) {
      renderStepLine(item)
    }
  }

  if (r.priorFailures !== undefined && r.priorFailures.length > 0) {
    out.push(`  ${c.dim("prior attempts:")}`)
    for (const pf of r.priorFailures) {
      const msg = firstLineOf(pf.failure.message) || pf.failure._tag
      const ctx = formatInlineAnnotations(pf.annotations)
      out.push(
        `    ${c.dim(`#${pf.attempt} (${fmtMs(pf.durationMs)})`)} ${c.red(pf.failure._tag)}: ${msg}${
          ctx.length > 0 ? c.dim(ctx) : ""
        }`
      )
    }
  }

  if (r.artifacts.length > 0) {
    out.push(`  ${c.dim("artifacts:")}`)
    for (const art of r.artifacts) {
      const location = art.path !== undefined ? c.cyan(art.path) : art.name
      out.push(`    ${c.dim(art.mediaType)} ${c.dim(fmtBytes(art.bytes))} ${location}`)
    }
  }

  out.push("")
}

const pushCompactSection = <T>(
  c: Palette,
  heading: string,
  items: ReadonlyArray<T>,
  renderItem: (item: T, out: Array<string>) => void,
  out: Array<string>
): void => {
  if (items.length === 0) return
  out.push(heading)
  const shown = items.slice(0, MAX_COMPACT_ITEMS)
  for (const item of shown) {
    renderItem(item, out)
  }
  if (items.length > MAX_COMPACT_ITEMS) {
    out.push(`  ${c.dim(`… (+${items.length - MAX_COMPACT_ITEMS} more)`)}`)
  }
  out.push("")
}

const formatInlineAnnotations = (annotations: Readonly<Record<string, string>> | undefined): string => {
  if (annotations === undefined) return ""
  const entries = Object.entries(annotations)
  if (entries.length === 0) return ""
  const shown = entries.slice(0, 4).map(([k, v]) => `${k}=${v}`)
  const more = entries.length > 4 ? `, +${entries.length - 4} more` : ""
  return ` [${shown.join(", ")}${more}]`
}

const renderCompactPriorFailures = (c: Palette, r: Reporter.TestResult, out: Array<string>): void => {
  for (const pf of r.priorFailures ?? []) {
    const rawMsg = firstLineOf(pf.failure.message) || pf.failure._tag
    const ctx = formatInlineAnnotations(pf.annotations)
    out.push(`    ${c.dim(`#${pf.attempt} failed (${fmtMs(pf.durationMs)}): ${rawMsg}${ctx}`)}`)
  }
}

const renderCompactFinished = (
  s: TerminalState,
  rep: Reporter.RunReport
): { readonly logLines: Array<string>; readonly errLines: Array<string> } => {
  const c = s.palette
  const logs: Array<string> = []
  const errs: Array<string> = []
  const results = rep.results.length > 0 ? rep.results : s.completedResults
  const failures = results.filter((r) => r.status === "failed")
  const prevMap = s.previousRun
  const shown = new Set<Reporter.TestResult>()

  if (prevMap !== undefined) {
    const fixed: Array<{ readonly result: Reporter.TestResult; readonly prev: Reporter.PreviousTestOutcome }> = []
    for (const r of results) {
      if (r.status !== "passed") continue
      const prev = prevMap.get(TestingRuntime.stableTestKey(r.path))
      if (prev !== undefined && (prev.status === "failed" || prev.status === "blocked")) {
        fixed.push({ result: r, prev })
        shown.add(r)
      }
    }
    pushCompactSection(
      c,
      c.boldGreen(`fixed (${fixed.length})`),
      fixed,
      ({ prev, result: r }, out) => {
        const was = prev.failureTag ?? prev.status
        const flakyNote = r.flaky === true ? ` ${c.dim("·")} ${c.yellow(`flaky (attempt ${r.attempts})`)}` : ""
        const assertionsNote = r.assertionCount > 0
          ? ` ${c.dim("·")} ${c.dim(`${r.assertionCount} assertion${r.assertionCount === 1 ? "" : "s"}`)}`
          : ""
        out.push(
          `  ${c.green("✓")} ${formatCompactPath(c, r.path)}  ${styleDur(c, r.durationMs)}${assertionsNote} ${
            c.dim(`(was ${was})`)
          }${flakyNote}`
        )
        if (r.flaky === true) renderCompactPriorFailures(c, r, out)
      },
      logs
    )
  }

  const flakyItems = results.filter((r) => !shown.has(r) && r.status === "passed" && r.flaky === true)
  for (const r of flakyItems) shown.add(r)
  pushCompactSection(
    c,
    c.boldYellow(`flaky (${flakyItems.length})`),
    flakyItems,
    (r, out) => {
      out.push(
        `  ${c.yellow("↻")} ${formatCompactPath(c, r.path)}  ${c.yellow(`flaky (attempt ${r.attempts})`)}  ${
          styleDur(c, r.durationMs)
        }`
      )
      renderCompactPriorFailures(c, r, out)
    },
    logs
  )

  if (prevMap !== undefined) {
    const newItems: Array<Reporter.TestResult> = []
    const changedItems: Array<{ readonly result: Reporter.TestResult; readonly note: string }> = []
    for (const r of results) {
      if (shown.has(r) || (r.status !== "passed" && r.status !== "skipped")) continue
      const prev = prevMap.get(TestingRuntime.stableTestKey(r.path))
      if (prev === undefined) {
        newItems.push(r)
        shown.add(r)
      } else if (prev.status === "skipped" && r.status === "passed") {
        changedItems.push({ result: r, note: "was skipped" })
        shown.add(r)
      } else if (prev.status !== "skipped" && r.status === "skipped") {
        changedItems.push({ result: r, note: `was ${prev.failureTag ?? prev.status}` })
        shown.add(r)
      } else if (
        prev.status === "passed" &&
        r.status === "passed" &&
        prev.assertionCount !== undefined &&
        prev.assertionCount !== r.assertionCount
      ) {
        changedItems.push({ result: r, note: `${prev.assertionCount} → ${r.assertionCount} assertions` })
        shown.add(r)
      }
    }

    pushCompactSection(
      c,
      c.boldCyan(`new (${newItems.length})`),
      newItems,
      (r, out) => {
        if (r.status === "skipped") {
          const reason = r.skipReason !== undefined && r.skipReason.length > 0 ? ` — ${r.skipReason}` : ""
          out.push(`  ${c.dim("○")} ${formatCompactPath(c, r.path)}  ${c.dim(`skip${reason}`)}`)
        } else {
          const assertionsNote = r.assertionCount > 0
            ? ` ${c.dim("·")} ${c.dim(`${r.assertionCount} assertion${r.assertionCount === 1 ? "" : "s"}`)}`
            : ""
          out.push(
            `  ${c.green("✓")} ${formatCompactPath(c, r.path)}  ${styleDur(c, r.durationMs)}${assertionsNote}`
          )
        }
      },
      logs
    )

    pushCompactSection(
      c,
      c.dim(`changed (${changedItems.length})`),
      changedItems,
      ({ note, result: r }, out) => {
        if (r.status === "skipped") {
          const reason = r.skipReason !== undefined && r.skipReason.length > 0 ? ` — ${r.skipReason}` : ""
          out.push(`  ${c.dim("○")} ${formatCompactPath(c, r.path)}  ${c.dim(`skip${reason}`)} ${c.dim(`(${note})`)}`)
        } else {
          out.push(
            `  ${c.green("✓")} ${formatCompactPath(c, r.path)}  ${styleDur(c, r.durationMs)} ${c.dim(`(${note})`)}`
          )
        }
      },
      logs
    )
  }

  if (s.showMatched) {
    const matchedPassed = results.filter((r) => !shown.has(r) && r.status === "passed")
    for (const r of matchedPassed) shown.add(r)
    pushCompactSection(
      c,
      c.dim(`passed (${matchedPassed.length})`),
      matchedPassed,
      (r, out) => {
        out.push(`  ${c.green("✓")} ${formatCompactPath(c, r.path)}  ${styleDur(c, r.durationMs)}`)
      },
      logs
    )

    const matchedSkipped = results.filter((r) => !shown.has(r) && r.status === "skipped")
    for (const r of matchedSkipped) shown.add(r)
    pushCompactSection(
      c,
      c.dim(`skipped (${matchedSkipped.length})`),
      matchedSkipped,
      (r, out) => {
        const reason = r.skipReason !== undefined && r.skipReason.length > 0 ? ` — ${r.skipReason}` : ""
        out.push(`  ${c.dim("○")} ${formatCompactPath(c, r.path)}  ${c.dim(`skip${reason}`)}`)
      },
      logs
    )
  }

  if (rep.total === 0 && rep.preRunFailures.length === 0) {
    logs.push(c.dim("No tests matched."))
  }

  for (const pre of rep.preRunFailures) {
    renderCompactSystemFailure(s, "PRE-RUN", pre, errs)
  }
  for (const fx of s.failedFixtures) {
    renderCompactFixtureFailure(s, fx, errs)
  }

  const failedFixtureIds = new Set(s.failedFixtures.map((fx) => fx.fixtureId))
  const orphanBlocked = results.filter((r) => {
    if (r.status !== "blocked") return false
    const fxId = r.failure !== undefined && "fixtureId" in r.failure && Predicate.isString(r.failure.fixtureId)
      ? r.failure.fixtureId
      : undefined
    return fxId === undefined || !failedFixtureIds.has(fxId)
  })
  pushCompactSection(
    c,
    c.boldMagenta(`BLOCKED (${orphanBlocked.length})`),
    orphanBlocked,
    (r, out) => {
      const reason = r.failure !== undefined ? firstLineOf(r.failure.message) : ""
      const note = reason.length > 0 ? ` ${c.dim(`— ${reason}`)}` : ""
      out.push(`  ${c.magenta("⊘")} ${formatCompactPath(c, r.path)}${note}`)
    },
    errs
  )

  const taggedFailures: Array<
    { readonly result: Reporter.TestResult; readonly deltaTag: FailureDeltaTag; readonly rank: number }
  > = failures.map((r) => {
    if (prevMap === undefined) return { result: r, deltaTag: undefined, rank: 2 }
    const prev = prevMap.get(TestingRuntime.stableTestKey(r.path))
    if (prev === undefined) return { result: r, deltaTag: "new", rank: 1 }
    if (prev.status === "passed") return { result: r, deltaTag: "regression", rank: 0 }
    return { result: r, deltaTag: undefined, rank: 2 }
  })
  if (prevMap !== undefined) {
    taggedFailures.sort((a, b) => a.rank - b.rank)
  }
  for (let i = 0; i < taggedFailures.length; i++) {
    const item = taggedFailures[i]!
    renderCompactFailure(s, i + 1, taggedFailures.length, item.result, item.deltaTag, errs)
  }

  for (const td of rep.teardownFailures) {
    renderCompactSystemFailure(s, "TEARDOWN", td, errs)
  }

  const runnerErrors = rep.preRunFailures.length + rep.teardownFailures.length
  const hasErr = rep.failed + rep.blocked + runnerErrors > 0
  const assertions = results.reduce((n, r) => n + r.assertionCount, 0)
  const suiteCount = s.seenSuites.size > 0
    ? s.seenSuites.size
    : new Set(results.map((r) => suiteKeyOf(r.path))).size
  const seed = rep.seed ?? s.seed

  const summaryParts: Array<string> = []
  if (rep.passed > 0) {
    const flk = rep.flaky > 0 ? ` ${c.yellow(`(${rep.flaky} flaky)`)}` : ""
    summaryParts.push(`${c.green(`${rep.passed} passed`)}${flk}`)
  }
  if (rep.failed > 0) summaryParts.push(c.boldRed(`${rep.failed} failed`))
  if (rep.blocked > 0) summaryParts.push(c.magenta(`${rep.blocked} blocked`))
  if (rep.skipped > 0) summaryParts.push(c.dim(`${rep.skipped} skipped`))
  if (runnerErrors > 0) {
    summaryParts.push(c.boldRed(`${runnerErrors} runner error${runnerErrors === 1 ? "" : "s"}`))
  }
  if (!hasErr) {
    if (rep.total === 0) {
      summaryParts.push(c.dim("0 tests"))
    } else {
      if (assertions > 0) summaryParts.push(c.dim(`${assertions} assertion${assertions === 1 ? "" : "s"}`))
      if (suiteCount > 0) summaryParts.push(c.dim(`${suiteCount} suite${suiteCount === 1 ? "" : "s"}`))
    }
  }
  if (seed !== undefined) {
    summaryParts.push(c.dim(`seed ${seed}`))
  }

  const summaryLine = `${hasErr ? c.boldRed("FAIL") : c.boldGreen("PASS")}  ${summaryParts.join(c.dim(" · "))}  ${
    c.dim("in")
  } ${c.bold(fmtMs(rep.durationMs))}`

  if (hasErr) {
    errs.push(summaryLine)
  } else {
    logs.push(summaryLine)
  }

  return { logLines: logs, errLines: errs }
}

/** @internal */
export const makeTerminalConsole = (
  options?: TerminalFormatterOptions | undefined
): Effect.Effect<Reporter.TestReporter["Service"]> =>
  Effect.gen(function*() {
    const liveClock = yield* Clock.Clock
    const stateRef = yield* Ref.make<TerminalState>(makeInitialState(options))

    const onEvent = Effect.fnUntraced(function*(event: Reporter.RunnerEvent) {
      switch (event._tag) {
        case "RunStarted": {
          const fresh = makeInitialState(options)
          const workers = event.workers ?? 1
          const suiteCounts = event.suiteCounts !== undefined
            ? new Map(Object.entries(event.suiteCounts))
            : undefined
          const nextState: TerminalState = {
            ...fresh,
            workers,
            seed: event.seed,
            suiteCounts
          }
          yield* Ref.set(stateRef, nextState)

          if (nextState.verbosity === "verbose") {
            const c = nextState.palette
            const leftHead = `${c.boldCyan("◆")} ${c.bold("kurogo test")}`
            const metaParts: Array<string> = [
              `${event.totalTests} test${event.totalTests === 1 ? "" : "s"}`
            ]
            if (workers > 1) metaParts.push(`${workers} workers`)
            if (event.seed !== undefined) metaParts.push(`seed ${event.seed}`)
            const rightHead = metaParts.map((m) => c.dim(m)).join(` ${c.dim("│")} `)
            yield* Console.log(
              ["", spread(leftHead, rightHead, nextState.width), c.dim("━".repeat(nextState.width))].join("\n")
            )
          }
          return
        }

        case "FixtureBuilt": {
          if (event.tier !== "global" && event.tier !== "worker" && event.tier !== "suite") return
          yield* Ref.update(stateRef, (s) => {
            if (s.verbosity !== "verbose") return s
            s.pendingFixtures.push({
              kind: "ready",
              fixtureId: event.fixtureId,
              tier: event.tier,
              branch: event.branch,
              workerId: event.workerId,
              durationMs: event.durationMs,
              ...(event.services !== undefined && event.services.length > 0 ? { services: event.services } : {})
            })
            return s
          })
          return
        }

        case "FixtureFailed": {
          yield* Ref.update(stateRef, (s) => {
            const entry: Extract<PendingFixture, { readonly kind: "failed" }> = {
              kind: "failed",
              fixtureId: event.fixtureId,
              tier: event.tier ?? (event.failure._tag === "FixtureBuildFailure" ? event.failure.tier : undefined),
              branch: event.branch,
              workerId: event.workerId,
              failure: event.failure
            }
            if (s.verbosity === "verbose") {
              s.pendingFixtures.push(entry)
            }
            s.failedFixtures.push(entry)
            return s
          })
          return
        }

        case "TestStarted": {
          const nowMs = liveClock.currentTimeMillisUnsafe()
          yield* Ref.update(stateRef, (s) => {
            if (s.verbosity === "verbose" && !s.testStartMs.has(event.id)) {
              s.testStartMs.set(event.id, nowMs)
            }
            return s
          })
          return
        }

        case "TestFinished": {
          const nowMs = liveClock.currentTimeMillisUnsafe()
          const r = event.result
          const linesToFlush = yield* Ref.modify(stateRef, (s) => {
            if (
              r.status === "blocked" &&
              r.failure !== undefined &&
              "fixtureId" in r.failure &&
              Predicate.isString(r.failure.fixtureId)
            ) {
              const fxId = r.failure.fixtureId
              s.blockedCountByFixture.set(fxId, (s.blockedCountByFixture.get(fxId) ?? 0) + 1)
              let suites = s.blockedSuitesByFixture.get(fxId)
              if (suites === undefined) {
                suites = new Set()
                s.blockedSuitesByFixture.set(fxId, suites)
              }
              const { branch, suites: segs } = splitMatrixPath(r.path)
              const label = `${branch !== undefined ? `${branch} › ` : ""}${
                segs.length > 0 ? segs.join(" › ") : "Tests"
              }`
              suites.add(label)
            }

            const key = suiteKeyOf(r.path)
            s.seenSuites.add(key)

            if (s.verbosity !== "verbose") {
              s.completedResults.push(r)
              if (r.status === "failed") {
                s.flushedFailures.push(r)
              }
              return [undefined, s] as const
            }

            const startMs = s.testStartMs.get(r.id)
            if (startMs !== undefined) {
              s.testStartMs.delete(r.id)
              let intervals = s.suiteIntervals.get(key)
              if (intervals === undefined) {
                intervals = []
                s.suiteIntervals.set(key, intervals)
              }
              const endMs = Math.max(nowMs, startMs + Math.max(0, r.durationMs))
              intervals.push([startMs, endMs])
            }
            let list = s.bufferedSuites.get(key)
            if (list === undefined) {
              list = []
              s.bufferedSuites.set(key, list)
            }
            list.push(r)

            const expected = s.suiteCounts?.get(key)
            if (expected !== undefined && list.length >= expected) {
              s.bufferedSuites.delete(key)
              const out: Array<string> = []
              const nextCount = renderSuiteBlock(s, list, out)
              return [out, { ...s, flushedSuiteCount: nextCount }] as const
            }
            return [undefined, s] as const
          })

          if (linesToFlush !== undefined && linesToFlush.length > 0) {
            yield* Console.log(linesToFlush.join("\n"))
          }
          return
        }

        case "RunFinished": {
          const rep = event.report
          const { errLines, logLines } = yield* Ref.modify(stateRef, (s) => {
            if (s.verbosity !== "verbose") {
              return [renderCompactFinished(s, rep), s] as const
            }

            const logs: Array<string> = []
            const errs: Array<string> = []
            let flushedSuiteCount = s.flushedSuiteCount

            for (const list of s.bufferedSuites.values()) {
              flushedSuiteCount = renderSuiteBlock({ ...s, flushedSuiteCount }, list, logs)
            }
            s.bufferedSuites.clear()
            renderFixturesBlock(s, logs)

            if (rep.total === 0 && rep.preRunFailures.length === 0) {
              logs.push(s.palette.dim("No tests matched."))
              logs.push("")
            }

            for (const pre of rep.preRunFailures) {
              renderSystemFailureBox(s, "PRE-RUN", pre, errs)
            }
            for (const fx of s.failedFixtures) {
              renderFixtureBox(s, fx, errs)
            }
            for (let i = 0; i < s.flushedFailures.length; i++) {
              renderFailureBox(s, i + 1, s.flushedFailures.length, s.flushedFailures[i]!, errs)
            }
            for (const td of rep.teardownFailures) {
              renderSystemFailureBox(s, "TEARDOWN", td, errs)
            }

            const c = s.palette
            const runnerErrors = rep.preRunFailures.length + rep.teardownFailures.length
            const hasErr = rep.failed + rep.blocked + runnerErrors > 0
            const assertions = rep.results.reduce((n, r) => n + r.assertionCount, 0)

            const summaryParts: Array<string> = []
            if (rep.passed > 0) {
              const flk = rep.flaky > 0 ? ` ${c.yellow(`(${rep.flaky} flaky)`)}` : ""
              summaryParts.push(`${c.green(`${rep.passed} passed`)}${flk}`)
            }
            if (rep.failed > 0) summaryParts.push(c.boldRed(`${rep.failed} failed`))
            if (rep.blocked > 0) summaryParts.push(c.magenta(`${rep.blocked} blocked`))
            if (rep.skipped > 0) summaryParts.push(c.dim(`${rep.skipped} skipped`))
            if (runnerErrors > 0) {
              summaryParts.push(c.boldRed(`${runnerErrors} runner error${runnerErrors === 1 ? "" : "s"}`))
            }
            if (!hasErr) {
              if (rep.total === 0) {
                summaryParts.push(c.dim("0 tests"))
              } else {
                if (assertions > 0) summaryParts.push(c.dim(`${assertions} assertion${assertions === 1 ? "" : "s"}`))
                if (flushedSuiteCount > 0) {
                  summaryParts.push(c.dim(`${flushedSuiteCount} suite${flushedSuiteCount === 1 ? "" : "s"}`))
                }
              }
            }
            if (rep.seed !== undefined && s.seed === undefined) {
              summaryParts.push(c.dim(`seed ${rep.seed}`))
            }

            const summaryBlock = [
              renderMeterBar(c, rep, s.width),
              `${hasErr ? c.pillFail(" FAIL ") : c.pillPass(" PASS ")}  ${summaryParts.join(c.dim(" · "))}  ${
                c.dim("in")
              } ${c.bold(fmtMs(rep.durationMs))}`,
              ""
            ]

            if (hasErr) {
              errs.push(...summaryBlock)
            } else {
              logs.push(...summaryBlock)
            }

            return [
              { logLines: logs, errLines: errs },
              { ...s, flushedSuiteCount }
            ] as const
          })

          if (logLines.length > 0) {
            yield* Console.log(logLines.join("\n"))
          }
          if (errLines.length > 0) {
            yield* Console.error(errLines.join("\n"))
          }
          return
        }

        default:
          return
      }
    })

    return { onEvent }
  })
