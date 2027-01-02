/**
 * Zero-dependency, Effect-native reporter for the Tern terminal using the
 * **Tern Surface Protocol (TSP) v1** over in-band APC escape sequences.
 *
 * Emits a live-updating `flow` surface with `listen: false`, so it requires no
 * raw-mode stdin handling, works over SSH, and remains in Tern's scrollback
 * after the test run finishes.
 *
 * Built to Tern's native design language (`font: "sans"`): a measure-capped
 * layout with a crisp header row (accent mark, run metadata, status badge,
 * orbiting activity indicator, and elapsed timer), a balanced 4-tile headline
 * `stats` strip, a slim stacked `meter` bar (with hatched flaky segments), a
 * live shimmering active-test strip driven by `TestStarted`, a separated
 * fixtures disclosure group, a column-aligned suite table of collapsible
 * `section`s with status icons, clickable spec file links, compact glass
 * `hovercard`s with clickable `file:line` source links, pass ratios, and
 * slow-aware right-aligned tabular
 * durations, and tailored failure `card`s featuring clickable source links,
 * native word-highlighted `diff`s, folded `stacktrace`s, `trace` step rails,
 * and clickable `attachment` artifact chips.
 *
 * @see https://docs.stencil.so/tern/protocol/sdks.html
 * @stability experimental
 * @since 0.4.0
 */
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Reporter from "./Reporter.ts"

const ESC = "\u001b"
const ST = "\u001b\\"
const DEFAULT_APC_LIMIT = 65_536
const DEFAULT_SLOW_THRESHOLD_MS = 1_000
const PARAM_SEGMENT_RE = /^[A-Za-z0-9_-]+=[\x21-\x3a\x3c-\x7e]+;/

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/**
 * TSP wire message verb.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export type TspVerb = "q" | "o" | "f" | "b" | "s" | "x"

/**
 * Options for encoding a TSP message into one or more APC frames.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface EncodeFrameOptions {
  readonly apcLimit?: number | undefined
  readonly chunkId?: string | undefined
  readonly params?: Readonly<Record<string, string>> | undefined
}

/**
 * Configuration options for {@link layer} and {@link auto}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface TernReporterOptions {
  /**
   * Sink that receives raw TSP APC frames.
   * Defaults to writing directly to `process.stdout`.
   */
  readonly write?: ((chunk: string) => Effect.Effect<void>) | undefined
  /**
   * Surface id used in `o`, `f`, and `x` messages.
   * Defaults to a unique id per run (`kurogo-test-<n>`).
   */
  readonly surfaceId?: string | undefined
  /**
   * Surface title shown in the header row and pane title.
   * Defaults to `"kurogo/testing"`.
   */
  readonly title?: string | undefined
  /**
   * Surface font (`"sans"` or `"mono"`).
   * Defaults to `"sans"`.
   */
  readonly font?: "sans" | "mono" | undefined
  /**
   * Maximum UTF-8 byte length per APC message body before chunking.
   * Defaults to `65536`.
   */
  readonly apcLimit?: number | undefined
  /**
   * Whether to keep the closed `flow` surface in scrollback (`keep: true`).
   * Defaults to `true`.
   */
  readonly keep?: boolean | undefined
  /**
   * Whether to emit compact passing/skipped rows inside suite sections.
   * Defaults to `true`.
   */
  readonly showPassed?: boolean | undefined
  /**
   * Duration threshold (in ms) above which test timings are subtly emphasized.
   * Defaults to `1000`.
   */
  readonly slowThresholdMs?: number | undefined
  /**
   * Whether to emit OSC 7501 Program Status escape sequences alongside TSP
   * frames (`working` with progress, `done`, `error`, `idle`).
   * Defaults to `true`.
   */
  readonly programStatus?: boolean | undefined
  /**
   * Fallback reporter used by {@link auto} when not running inside Tern.
   * Defaults to {@link Reporter.terminal}.
   */
  readonly fallback?: Layer.Layer<Reporter.TestReporter> | undefined
}

interface TspSpan {
  readonly t: string
  readonly s?: string | undefined
  readonly href?: string | undefined
  readonly title?: string | undefined
  readonly fx?: "shimmer" | "pulse" | "none" | undefined
}

type TspSpans = string | ReadonlyArray<TspSpan | string>

interface TspKvItem {
  readonly k: TspSpans
  readonly v: TspSpans
}

type TspTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "error"
  | "pending"
  | "muted"
  | "user"

interface TspHoverNode {
  readonly k: string
  readonly p?: Readonly<Record<string, unknown>> | undefined
  readonly c?: ReadonlyArray<TspHoverNode> | undefined
}

interface TspNode {
  readonly id: string
  readonly k: string
  readonly p?: Readonly<Record<string, unknown>> | undefined
  readonly c?: ReadonlyArray<TspNode> | undefined
}

type TspOp =
  | readonly ["add", string, string, string | null, TspNode]
  | readonly ["set", string, Readonly<Record<string, unknown>>]
  | readonly ["text", string, "append" | "replace", string]
  | readonly ["del", string]
  | readonly ["settle", string]

const splitUtf8Safe = (body: string, limit: number): ReadonlyArray<string> => {
  const bytes = textEncoder.encode(body)
  if (bytes.length <= limit) return [body]
  const chunks: Array<string> = []
  let offset = 0
  while (offset < bytes.length) {
    let end = Math.min(offset + limit, bytes.length)
    // Walk back off UTF-8 continuation bytes so each chunk decodes cleanly.
    if (end < bytes.length) {
      while (end > offset && (bytes[end]! & 0b1100_0000) === 0b1000_0000) {
        end -= 1
      }
      if (end === offset) {
        end = Math.min(offset + limit, bytes.length)
      }
      // Avoid starting the next chunk with a parameter-shaped segment (`key=value;`).
      const tailPreview = textDecoder.decode(bytes.subarray(end, Math.min(end + 64, bytes.length)))
      if (PARAM_SEGMENT_RE.test(tailPreview)) {
        end = Math.max(offset + 1, end - 1)
        while (end > offset && (bytes[end]! & 0b1100_0000) === 0b1000_0000) {
          end -= 1
        }
      }
    }
    chunks.push(textDecoder.decode(bytes.subarray(offset, end)))
    offset = end
  }
  return chunks
}

const formatParams = (params?: Readonly<Record<string, string>>): string => {
  if (params === undefined) return ""
  let out = ""
  for (const [k, v] of Object.entries(params)) {
    out += `;${k}=${v}`
  }
  return out
}

/**
 * Encodes a TSP v1 message into one or more 7-bit ST-terminated APC strings,
 * chunking automatically when the UTF-8 body exceeds `apcLimit` (default 64 KiB).
 *
 * @stability experimental
 * @category encoding
 * @since 0.4.0
 */
export const encodeMessage = (
  verb: TspVerb,
  body: string,
  options?: EncodeFrameOptions | undefined
): ReadonlyArray<string> => {
  const limit = Math.max(64, options?.apcLimit ?? DEFAULT_APC_LIMIT)
  const baseParams = formatParams(options?.params)
  const parts = splitUtf8Safe(body, limit)
  if (parts.length === 1) {
    return [`${ESC}_tsp;${verb}${baseParams};${parts[0]!}${ST}`]
  }
  const chunkId = options?.chunkId ?? "c1"
  return parts.map((part, idx) => {
    const more = idx < parts.length - 1 ? ";m=1" : ""
    const extra = idx === 0 ? baseParams : ""
    return `${ESC}_tsp;${verb}${extra};c=${chunkId}${more};${part}${ST}`
  })
}

/**
 * Encodes a TSP `o` (open surface) message.
 *
 * @stability experimental
 * @category encoding
 * @since 0.4.0
 */
export const encodeOpen = (payload: {
  readonly id: string
  readonly mode?: "inline" | "screen" | "flow" | undefined
  readonly title?: string | undefined
  readonly role?: string | undefined
  readonly listen?: boolean | undefined
  readonly closable?: boolean | undefined
  readonly font?: "sans" | "mono" | undefined
}, options?: EncodeFrameOptions | undefined): ReadonlyArray<string> =>
  encodeMessage("o", JSON.stringify(payload), options)

/**
 * Encodes a TSP `s` (stylesheet) message scoped to a surface.
 *
 * @stability experimental
 * @category encoding
 * @since 0.4.0
 */
export const encodeStylesheet = (
  sf: string,
  name: string,
  css: string,
  options?: EncodeFrameOptions | undefined
): ReadonlyArray<string> => encodeMessage("s", JSON.stringify({ sf, name, css }), options)

const DEFAULT_SURFACE_CSS = [
  ".kurogo-root { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px 14px; max-width: 1000px; width: 100%; box-sizing: border-box; }",
  "[data-role='kurogo.hdr'] { padding-bottom: 10px; box-shadow: inset 0 -1px 0 var(--l2); }",
  "[data-role='kurogo.bar'] { margin-top: -2px; padding-bottom: 2px; }",
  "[data-role='kurogo.live'] { padding: 6px 10px; border-radius: var(--r-ctl); background: var(--sf-shade); box-shadow: inset 0 0 0 1px var(--l1); }",
  "[data-role='kurogo.fixtures'] { padding-bottom: 8px; box-shadow: inset 0 -1px 0 var(--l2); }",
  "[data-role='kurogo.thead'] { padding: 2px 8px 6px 22px; font-size: 11.5px; font-weight: 500; color: var(--t3); box-shadow: inset 0 -1px 0 var(--l2); }",
  ".kurogo-root .sf-section { margin-left: 0; }",
  "[data-role='kurogo.suite'] { box-shadow: inset 0 -1px 0 var(--l1); padding: 2px 0; }",
  "[data-role='kurogo.suite']:last-child { box-shadow: none; }",
  "[data-role='kurogo.suite'][data-tone='error'] { box-shadow: inset 2px 0 0 var(--bad), inset 0 -1px 0 var(--l1); padding-left: 6px; background: rgb(from var(--bad) r g b / 4%); }",
  "[data-role='kurogo.suite'][data-tone='error']:last-child { box-shadow: inset 2px 0 0 var(--bad); }",
  "[data-role='kurogo.suite'][data-tone='warning'] { box-shadow: inset 2px 0 0 var(--warn), inset 0 -1px 0 var(--l1); padding-left: 6px; }",
  "[data-role='kurogo.suite'][data-tone='warning']:last-child { box-shadow: inset 2px 0 0 var(--warn); }",
  ".kurogo-root .sf-section-head { padding-top: 3px; padding-bottom: 3px; padding-right: 8px; border-radius: var(--r-chip); }",
  ".kurogo-root .sf-section-head > .sf-head { flex: 1; min-width: 0; }",
  ".kurogo-root .sf-section-body { gap: 2px; padding-top: 3px; padding-bottom: 6px; }",
  ".kurogo-root .sf-section-body > .sf-card { margin: 4px 0; }",
  "[data-role='kurogo.row'] { padding: 2px 8px 2px 4px; min-height: calc(var(--sf-lh) + 4px); border-radius: var(--r-chip); }",
  "[data-role='kurogo.row']:hover { background: var(--l1); }",
  "[data-role='kurogo.row'][data-tone='warning'] { padding-left: 8px; box-shadow: inset 2px 0 0 var(--warn); }",
  "[data-role='kurogo.testname'] { color: var(--t2); }",
  "[data-role='kurogo.row'] .sf-link { color: inherit; }",
  "[data-role='kurogo.row'] .sf-link:hover { color: var(--t1); }",
  "[data-role='kurogo.file'] { max-width: 24ch; text-align: right; flex-shrink: 0; }",
  "[data-role='kurogo.file'] .sf-link { color: var(--t3); }",
  "[data-role='kurogo.file'] .sf-link:hover { color: var(--accent-ink); }",
  "[data-role='kurogo.counts'] { min-width: 7ch; text-align: right; flex-shrink: 0; }",
  "[data-role='kurogo.dur'] { min-width: 8ch; text-align: right; flex-shrink: 0; }",
  "[data-role='kurogo.foot'] { margin-top: 2px; padding-top: 8px; box-shadow: inset 0 1px 0 var(--l2); }",
  "@media (max-width: 720px) { [data-role='kurogo.file'] { display: none; } }"
].join(" ")

/**
 * Encodes a TSP `f` (frame) message with an atomic batch of ops.
 *
 * @stability experimental
 * @category encoding
 * @since 0.4.0
 */
export const encodeFrame = (
  sf: string,
  seq: number,
  ops: ReadonlyArray<TspOp>,
  options?: EncodeFrameOptions | undefined
): ReadonlyArray<string> => encodeMessage("f", JSON.stringify({ sf, s: seq, ops }), options)

/**
 * Encodes a TSP `x` (close surface) message.
 *
 * @stability experimental
 * @category encoding
 * @since 0.4.0
 */
export const encodeClose = (
  id: string,
  keep = true,
  options?: EncodeFrameOptions | undefined
): ReadonlyArray<string> => encodeMessage("x", JSON.stringify({ id, keep }), options)

interface RuntimeProcess {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly stdout?: {
    readonly isTTY?: boolean | undefined
    readonly write?: ((chunk: string) => unknown) | undefined
  } | undefined
  readonly cwd?: (() => string) | undefined
}

const getRuntimeProcess = (): RuntimeProcess | undefined =>
  (globalThis as { readonly process?: RuntimeProcess | undefined }).process

const getCwd = (): string | undefined => {
  try {
    return getRuntimeProcess()?.cwd?.()
  } catch {
    return undefined
  }
}

/**
 * Checks whether the current environment looks like an interactive Tern pane
 * where TSP APC strings are safe to emit without blocking on a handshake.
 *
 * Returns `false` when stdout is not a TTY, when `TERN_TSP=0` or `TERM=dumb`,
 * inside GNU Screen (`STY`) or Zellij (`ZELLIJ`), or when `TERM_PROGRAM` is
 * not `"tern"`.
 *
 * @stability experimental
 * @category detection
 * @since 0.4.0
 */
export const isAvailable = (
  env: Readonly<Record<string, string | undefined>> = getRuntimeProcess()?.env ?? {},
  isTTY: boolean = getRuntimeProcess()?.stdout?.isTTY === true
): boolean => {
  if (!isTTY) return false
  if (env.TERN_TSP === "0") return false
  if (env.TERM === "dumb") return false
  if (env.STY !== undefined && env.STY.length > 0) return false
  if (env.ZELLIJ !== undefined && env.ZELLIJ.length > 0) return false
  return env.TERM_PROGRAM === "tern"
}

const defaultWrite = (chunk: string): Effect.Effect<void> =>
  Effect.sync(() => {
    const stdout = getRuntimeProcess()?.stdout
    if (stdout?.write !== undefined) {
      stdout.write(chunk)
    }
  })

let nextRunCounter = 0

const MAX_STEP_LINES = 24
const MAX_LIST_ITEMS = 10
const MAX_TAGS_PER_ROW = 2

const firstLineOf = (text: string): string => text.split(/\r?\n/, 1)[0]?.trim() ?? ""

const formatDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms"
  if (ms < 1) return "<1 ms"
  if (ms < 1_000) return `${Math.round(ms)} ms`
  if (ms < 10_000) return `${(ms / 1_000).toFixed(2)} s`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`
  const totalSeconds = Math.floor(ms / 1_000)
  const mins = Math.floor(totalSeconds / 60)
  const secs = totalSeconds % 60
  return `${mins}m ${secs}s`
}

const durationSpanStyle = (ms: number, slowThresholdMs: number, failed = false): string => {
  if (failed && ms >= slowThresholdMs) return "error mono"
  if (ms >= slowThresholdMs * 3) return "strong warning mono"
  if (ms >= slowThresholdMs) return "warning mono"
  return "dim mono"
}

const plural = (n: number, singular: string, pluralForm = `${singular}s`): string =>
  `${n} ${n === 1 ? singular : pluralForm}`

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

const testLeafNameOf = (result: Reporter.TestResult): string => result.path[result.path.length - 1] ?? result.name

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
      line === "Console errors:" ||
      line === "Artifacts:"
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

interface ParsedLocation {
  readonly display: string
  readonly rawPath?: string | undefined
  readonly displayPath?: string | undefined
  readonly fileName?: string | undefined
  readonly line?: string | undefined
  readonly href?: string | undefined
  readonly fn?: string | undefined
}

const stripFileScheme = (raw: string): string => {
  if (!raw.startsWith("file://")) return raw
  try {
    return decodeURIComponent(new URL(raw).pathname)
  } catch {
    return raw.slice("file://".length)
  }
}

const relativizePath = (filePath: string, cwd: string | undefined): string => {
  if (cwd === undefined || cwd.length === 0) return filePath
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath
}

const baseNameOf = (filePath: string): string => {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))
  return idx >= 0 ? filePath.slice(idx + 1) : filePath
}

const CALL_SITE_PAREN_RE = /^(.*?)\s*\((.+?):(\d+)(?::(\d+))?\)$/
const CALL_SITE_BARE_RE = /^(.+?):(\d+)(?::(\d+))?$/

const parseLocation = (raw: string, cwd: string | undefined): ParsedLocation => {
  const cleaned = raw.trim().replace(/^at\s+/, "")
  if (cleaned.length === 0 || cleaned === "<unknown>") {
    return { display: cleaned }
  }
  const paren = CALL_SITE_PAREN_RE.exec(cleaned)
  if (paren !== null) {
    const fn = paren[1]!.trim()
    const rawPath = stripFileScheme(paren[2]!.trim())
    const line = paren[3]!
    const displayPath = relativizePath(rawPath, cwd)
    const isFile = !rawPath.startsWith("node:") && rawPath !== "<anonymous>"
    return {
      display: `${displayPath}:${line}`,
      ...(isFile ? { rawPath, displayPath, fileName: baseNameOf(rawPath), line, href: `${rawPath}:${line}` } : {}),
      ...(fn.length > 0 ? { fn } : {})
    }
  }
  const bare = CALL_SITE_BARE_RE.exec(cleaned)
  if (bare !== null) {
    const rawPath = stripFileScheme(bare[1]!.trim())
    const line = bare[2]!
    const displayPath = relativizePath(rawPath, cwd)
    const isFile = !rawPath.startsWith("node:") && rawPath !== "<anonymous>"
    return {
      display: `${displayPath}:${line}`,
      ...(isFile ? { rawPath, displayPath, fileName: baseNameOf(rawPath), line, href: `${rawPath}:${line}` } : {})
    }
  }
  return { display: relativizePath(stripFileScheme(cleaned), cwd) }
}

const makeLocationSpan = (raw: string, cwd: string | undefined): TspSpan => {
  const parsed = parseLocation(raw, cwd)
  return {
    t: parsed.display,
    s: "path",
    ...(parsed.href !== undefined ? { href: parsed.href } : {})
  }
}

interface ParsedStackFrame {
  readonly fn: string
  readonly file: string
  readonly line?: number | undefined
  readonly col?: number | undefined
  readonly app: boolean
}

interface ParsedStackTrace {
  readonly type: string
  readonly message: string
  readonly frames: ReadonlyArray<ParsedStackFrame>
}

const STACK_FRAME_RE = /^\s*at\s+(?:(.*?)\s+\((.+?)(?::(\d+))?(?::(\d+))?\)|(.+?)(?::(\d+))?(?::(\d+))?)\s*$/

const isLibraryFile = (file: string): boolean =>
  file.startsWith("node:") ||
  file.includes("/node_modules/") ||
  file.startsWith("node_modules/") ||
  file === "<anonymous>" ||
  file.startsWith("internal/")

const parseStackTrace = (
  raw: string,
  fallbackType: string,
  cwd: string | undefined
): ParsedStackTrace | undefined => {
  const lines = raw.split(/\r?\n/)
  const firstFrameIdx = lines.findIndex((line) => STACK_FRAME_RE.test(line))
  if (firstFrameIdx === -1) return undefined

  const frames: Array<ParsedStackFrame> = []
  for (let i = firstFrameIdx; i < lines.length; i++) {
    const m = STACK_FRAME_RE.exec(lines[i]!)
    if (m === null) continue
    const fn = (m[1] ?? "").trim()
    const rawFile = stripFileScheme((m[2] ?? m[5] ?? "").trim())
    if (rawFile.length === 0) continue
    const lineStr = m[3] ?? m[6]
    const colStr = m[4] ?? m[7]
    const lineNum = lineStr !== undefined ? Number.parseInt(lineStr, 10) : undefined
    const colNum = colStr !== undefined ? Number.parseInt(colStr, 10) : undefined
    frames.push({
      fn,
      file: relativizePath(rawFile, cwd),
      ...(lineNum !== undefined && Number.isFinite(lineNum) ? { line: lineNum } : {}),
      ...(colNum !== undefined && Number.isFinite(colNum) ? { col: colNum } : {}),
      app: !isLibraryFile(rawFile)
    })
  }
  if (frames.length === 0) return undefined

  const headerLines = lines.slice(0, firstFrameIdx).filter((l) => l.trim().length > 0)
  const firstHeader = headerLines[0] ?? ""
  const colonIdx = firstHeader.indexOf(":")
  let type = fallbackType
  let message = headerLines.join("\n").trim()
  if (colonIdx > 0 && colonIdx < 48 && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(firstHeader.slice(0, colonIdx).trim())) {
    type = firstHeader.slice(0, colonIdx).trim()
    const restFirst = firstHeader.slice(colonIdx + 1).trim()
    const remaining = headerLines.slice(1)
    message = [restFirst, ...remaining].filter((s) => s.length > 0).join("\n")
  }
  return { type, message, frames }
}

const isLineDiff = (diff: string): boolean =>
  diff.includes("\n") && (diff.startsWith("--- ") || /^(?:[-+]) /m.test(diff))

const normalizeAssertDiff = (diff: string): string => {
  const lines = diff.split(/\r?\n/)
  const out: Array<string> = []
  for (const line of lines) {
    if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@ ")) {
      out.push(line)
    } else if (line.startsWith("- ")) {
      out.push(`-${line.slice(2)}`)
    } else if (line.startsWith("+ ")) {
      out.push(`+${line.slice(2)}`)
    } else if (line.startsWith("  ")) {
      out.push(` ${line.slice(2)}`)
    } else if (line.startsWith("-") || line.startsWith("+") || line.startsWith(" ")) {
      out.push(line)
    } else {
      out.push(` ${line}`)
    }
  }
  return out.join("\n")
}

const guessDiffLang = (diff: string): string | undefined => {
  for (const line of diff.split(/\r?\n/)) {
    const trimmed = line.replace(/^[+-]?\s*/, "")
    if (trimmed.startsWith("{") || trimmed.startsWith("[") || /^"[^"]+":/.test(trimmed)) {
      return "json"
    }
  }
  return undefined
}

const failureIconOf = (failure: Reporter.TestFailure | undefined): string => {
  if (failure === undefined) return "x-circle"
  switch (failure._tag) {
    case "AssertionFailure":
      return "x-circle"
    case "PlayStepFailure":
      return "globe"
    case "TimeoutFailure":
      return "timer"
    case "PropertyFalsified":
      return "sliders"
    case "InvariantViolation":
      return "shield-alert"
    case "FixtureBuildFailure":
    case "FixtureCrashed":
    case "BlockedByFixture":
      return "plug"
    case "TeardownFailure":
      return "wrench"
    case "DefectFailure":
    case "UnexpectedDomainError":
      return "bug"
    case "PreRunViolation":
      return "warn"
  }
}

interface TraceLine {
  readonly id: string
  readonly icon?: string | undefined
  readonly title: string
  readonly target?: string | ReadonlyArray<TspSpan> | undefined
  readonly detail?: string | undefined
  readonly status: "pending" | "running" | "done" | "error"
  readonly took?: number | undefined
}

interface FlatTraceLine {
  readonly depth: number
  readonly line: Omit<TraceLine, "id">
}

const collectAllStepTraceLines = (
  steps: ReadonlyArray<Reporter.StepNode>,
  depth: number,
  cwd: string | undefined,
  out: Array<FlatTraceLine>
): void => {
  for (const step of steps) {
    const prefix = depth > 0 ? `${"› ".repeat(Math.min(depth, 3))}` : ""
    const status = step.status === "passed" ? "done" : step.status === "failed" ? "error" : "pending"
    const locSpan = step.status !== "passed" && step.callSite !== undefined
      ? makeLocationSpan(step.callSite, cwd)
      : undefined
    out.push({
      depth,
      line: {
        ...(step.kind === "play" ? { icon: "globe" } : {}),
        title: `${prefix}${step.label}`,
        ...(locSpan !== undefined && locSpan.t.length > 0 ? { target: [locSpan] } : {}),
        status,
        took: Math.max(0, Math.round(step.durationMs))
      }
    })
    if (step.children.length > 0) {
      collectAllStepTraceLines(step.children, depth + 1, cwd, out)
    }
  }
}

const findOpenTraceAncestors = (
  flat: ReadonlyArray<FlatTraceLine>,
  index: number
): Array<FlatTraceLine> => {
  const ancestors: Array<FlatTraceLine> = []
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

const collectStepTraceLines = (
  steps: ReadonlyArray<Reporter.StepNode>,
  depth: number,
  cwd: string | undefined,
  out: Array<TraceLine>
): void => {
  const all: Array<FlatTraceLine> = []
  collectAllStepTraceLines(steps, depth, cwd, all)
  let visible: ReadonlyArray<FlatTraceLine> = all
  if (all.length > MAX_STEP_LINES) {
    let tailStart = all.length - MAX_STEP_LINES
    let ancestors = findOpenTraceAncestors(all, tailStart)
    while (tailStart < all.length - 1 && ancestors.length + (all.length - tailStart) > MAX_STEP_LINES) {
      tailStart += 1
      ancestors = findOpenTraceAncestors(all, tailStart)
    }
    visible = [...ancestors, ...all.slice(tailStart)]
  }
  for (const item of visible) {
    out.push({ id: `s${out.length}`, ...item.line })
  }
}

interface Counts {
  readonly passed: number
  readonly flaky: number
  readonly failed: number
  readonly blocked: number
  readonly skipped: number
}

interface StatsContext {
  readonly counts: Counts
  readonly total: number
  readonly plannedSuites: number
  readonly suiteCount: number
  readonly failedSuites: number
  readonly activeCount: number
  readonly workers: number
  readonly assertions: number
  readonly runnerErrors: number
  readonly finished: boolean
  readonly durationMs: number
}

const makeStatsItems = (ctx: StatsContext) => {
  const { counts } = ctx
  const done = counts.passed + counts.failed + counts.blocked + counts.skipped
  const denom = Math.max(ctx.total, done)
  const passPct = done > 0 ? Math.round((counts.passed / done) * 100) : 0

  const passedSubParts: Array<string> = []
  if (done > 0) {
    passedSubParts.push(`${passPct}%`)
  } else if (ctx.total > 0) {
    passedSubParts.push(`0 of ${ctx.total}`)
  }
  if (counts.flaky > 0) {
    passedSubParts.push(`${counts.flaky} flaky`)
  }

  const failedSubParts: Array<string> = []
  if (ctx.failedSuites > 0) {
    failedSubParts.push(plural(ctx.failedSuites, "suite"))
  }
  if (ctx.runnerErrors > 0) {
    failedSubParts.push(plural(ctx.runnerErrors, "runner error"))
  }
  if (failedSubParts.length === 0 && done > 0 && counts.failed === 0) {
    failedSubParts.push("clean")
  }

  const showingSuitesTile = counts.blocked === 0 && counts.skipped === 0
  const displaySuites = Math.max(ctx.suiteCount, ctx.plannedSuites)
  const thirdTile = counts.blocked > 0
    ? {
      label: "Blocked",
      value: String(counts.blocked),
      tone: "warning" as TspTone,
      sub: counts.skipped > 0 ? `${counts.skipped} skipped` : "fixture failure"
    }
    : counts.skipped > 0
    ? {
      label: "Skipped",
      value: String(counts.skipped),
      tone: "muted" as TspTone,
      sub: counts.flaky > 0 ? `${counts.flaky} flaky` : "excluded"
    }
    : {
      label: "Suites",
      value: String(displaySuites),
      ...(ctx.assertions > 0
        ? { sub: plural(ctx.assertions, "assertion") }
        : done > 0
        ? { sub: "all clean" }
        : ctx.total > 0
        ? { sub: plural(ctx.total, "test") }
        : {})
    }

  const durationSubParts: Array<string> = []
  if (ctx.finished) {
    if (!showingSuitesTile) {
      if (ctx.assertions > 0) durationSubParts.push(plural(ctx.assertions, "assertion"))
      if (ctx.suiteCount > 0) durationSubParts.push(plural(ctx.suiteCount, "suite"))
    } else {
      if (done > 0 && ctx.durationMs > 0) {
        durationSubParts.push(`avg ${formatDuration(ctx.durationMs / done)}`)
      }
      if (ctx.workers > 1) {
        durationSubParts.push(plural(ctx.workers, "worker"))
      } else if (durationSubParts.length === 0 && done > 0) {
        durationSubParts.push(plural(done, "test"))
      }
    }
  }

  const fourthTile = ctx.finished
    ? {
      label: "Duration",
      value: formatDuration(ctx.durationMs),
      ...(durationSubParts.length > 0 ? { sub: durationSubParts.join(" · ") } : {})
    }
    : {
      label: "Progress",
      value: denom > 0 ? `${Math.round((done / denom) * 100)}%` : String(done),
      ...(ctx.activeCount > 0 ? { tone: "accent" as TspTone } : {}),
      sub: ctx.activeCount > 0
        ? `${ctx.activeCount} running${ctx.workers > 1 ? ` · ${plural(ctx.workers, "worker")}` : ""}`
        : denom > 0
        ? `${done} of ${denom} done`
        : "starting"
    }

  return [
    {
      label: "Passed",
      value: String(counts.passed),
      ...(passedSubParts.length > 0 ? { sub: passedSubParts.join(" · ") } : {}),
      ...(counts.passed > 0 ? { tone: "success" as TspTone } : {})
    },
    {
      label: "Failed",
      value: String(counts.failed),
      ...(failedSubParts.length > 0 ? { sub: failedSubParts.join(" · ") } : {}),
      ...(counts.failed > 0 || ctx.runnerErrors > 0 ? { tone: "error" as TspTone } : {})
    },
    thirdTile,
    fourthTile
  ]
}

const makeMeterParts = (counts: Counts, denom: number) => {
  const cleanPassed = Math.max(0, counts.passed - counts.flaky)
  const parts: Array<
    { readonly value: number; readonly token: string; readonly label: string; readonly hatch?: boolean | undefined }
  > = []
  if (cleanPassed > 0) {
    parts.push({ value: cleanPassed / denom, token: "success", label: `${cleanPassed} passed` })
  }
  if (counts.flaky > 0) {
    parts.push({ value: counts.flaky / denom, token: "warning", hatch: true, label: `${counts.flaky} flaky` })
  }
  if (counts.failed > 0) {
    parts.push({ value: counts.failed / denom, token: "error", label: `${counts.failed} failed` })
  }
  if (counts.blocked > 0) {
    parts.push({ value: counts.blocked / denom, token: "warning", label: `${counts.blocked} blocked` })
  }
  if (counts.skipped > 0) {
    parts.push({ value: counts.skipped / denom, token: "muted", label: `${counts.skipped} skipped` })
  }
  return parts
}

const makeMeterProps = (counts: Counts, total: number) => {
  const done = counts.passed + counts.failed + counts.blocked + counts.skipped
  const denom = Math.max(total, done, 1)
  const pct = done > 0 ? Math.round((done / denom) * 100) : 0
  return {
    style: "bar",
    size: "sm",
    parts: makeMeterParts(counts, denom),
    label: `${pct}%`,
    total: `${done} / ${Math.max(total, done)}`
  }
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

interface SuiteFileInfo {
  readonly fileName: string
  readonly displayPath: string
  readonly href: string
}

interface SuiteState {
  readonly id: string
  readonly branch?: string | undefined
  readonly segments: ReadonlyArray<string>
  readonly label: string
  readonly file?: SuiteFileInfo | undefined
  readonly passed: number
  readonly flaky: number
  readonly failed: number
  readonly blocked: number
  readonly skipped: number
  readonly assertions: number
  readonly durationMs: number
  readonly maxTestDurationMs: number
  readonly slowest?: { readonly name: string; readonly durationMs: number } | undefined
  readonly intervals: ReadonlyArray<readonly [number, number]>
  readonly expanded: boolean
}

const makeSuiteFileSpans = (file: SuiteFileInfo | undefined): ReadonlyArray<TspSpan> =>
  file !== undefined
    ? [{ t: file.fileName, s: "muted", href: file.href }]
    : []

const countSteps = (steps: ReadonlyArray<Reporter.StepNode>): { readonly total: number; readonly failed: number } => {
  let total = 0
  let failed = 0
  for (const step of steps) {
    total += 1
    if (step.status === "failed") failed += 1
    if (step.children.length > 0) {
      const sub = countSteps(step.children)
      total += sub.total
      failed += sub.failed
    }
  }
  return { total, failed }
}

const makeSuiteHovercard = (suite: SuiteState): TspHoverNode => {
  const total = suite.passed + suite.failed + suite.blocked + suite.skipped
  const kvItems: Array<TspKvItem> = []
  if (suite.file !== undefined) {
    kvItems.push({
      k: "File",
      v: [{ t: suite.file.displayPath, s: "path" }]
    })
  }
  if (suite.assertions > 0) {
    kvItems.push({ k: "Assertions", v: [{ t: String(suite.assertions), s: "mono" }] })
  }
  if (suite.slowest !== undefined && total > 1) {
    kvItems.push({
      k: "Slowest",
      v: [
        { t: suite.slowest.name },
        { t: ` (${formatDuration(suite.slowest.durationMs)})`, s: "muted mono" }
      ]
    })
  }
  return {
    k: "col",
    p: { gap: "sm" },
    c: [
      { k: "text", p: { spans: makeSuiteNameSpans(suite) } },
      ...(kvItems.length > 0 ? [{ k: "kv", p: { layout: "grid", items: kvItems } }] : [])
    ]
  }
}

const makeTestHovercard = (
  result: Reporter.TestResult,
  parsedSite: ParsedLocation,
  reason?: string | undefined
): TspHoverNode => {
  const kvItems: Array<TspKvItem> = []
  if (parsedSite.display.length > 0 && parsedSite.display !== "<unknown>") {
    kvItems.push({
      k: "Source",
      v: [{ t: parsedSite.display, s: "path" }]
    })
  }
  if (result.assertionCount > 0) {
    kvItems.push({ k: "Assertions", v: [{ t: String(result.assertionCount), s: "mono" }] })
  }
  if (result.steps.length > 0) {
    const stepCounts = countSteps(result.steps)
    const stepSpans: Array<TspSpan> = [{ t: plural(stepCounts.total, "step"), s: "mono" }]
    if (stepCounts.failed > 0) {
      stepSpans.push({ t: " · ", s: "dim" }, { t: `${stepCounts.failed} failed`, s: "warning mono" })
    }
    kvItems.push({ k: "Steps", v: stepSpans })
  }
  if (result.attempts > 1) {
    kvItems.push({ k: "Attempts", v: [{ t: String(result.attempts), s: "warning mono" }] })
  }
  if (result.workerId !== undefined) {
    kvItems.push({ k: "Worker", v: [{ t: `w${result.workerId}`, s: "mono" }] })
  }
  if (result.tags.length > 0) {
    kvItems.push({ k: "Tags", v: [{ t: result.tags.join(", "), s: "muted mono" }] })
  }
  if (reason !== undefined && reason.length > 0) {
    kvItems.push({ k: "Reason", v: [{ t: reason, s: "muted" }] })
  }

  return {
    k: "col",
    p: { gap: "sm" },
    c: [
      { k: "text", p: { spans: [{ t: result.path.join(" › "), s: "strong" }] } },
      ...(kvItems.length > 0 ? [{ k: "kv", p: { layout: "grid", items: kvItems } }] : [])
    ]
  }
}

const makeFixtureHovercard = (
  event: Extract<Reporter.RunnerEvent, { readonly _tag: "FixtureBuilt" }>
): TspHoverNode => {
  const kvItems: Array<TspKvItem> = [
    { k: "Tier", v: [{ t: event.tier, s: "mono" }] }
  ]
  if (event.workerId !== undefined) {
    kvItems.push({ k: "Worker", v: [{ t: `w${event.workerId}`, s: "mono" }] })
  }
  if (event.branch !== undefined) {
    kvItems.push({ k: "Branch", v: [{ t: event.branch, s: "info" }] })
  }
  if (event.services !== undefined && event.services.length > 0) {
    kvItems.push({ k: "Services", v: [{ t: event.services.join(", "), s: "muted mono" }] })
  }
  return {
    k: "col",
    p: { gap: "sm" },
    c: [
      { k: "text", p: { spans: [{ t: event.fixtureId, s: "strong" }] } },
      { k: "kv", p: { layout: "grid", items: kvItems } }
    ]
  }
}

const makeSuiteIconProps = (suite: SuiteState): { readonly name: string; readonly tone: TspTone } => {
  if (suite.failed > 0) return { name: "x-circle", tone: "error" }
  if (suite.blocked > 0) return { name: "warn", tone: "warning" }
  if (suite.flaky > 0) return { name: "repeat", tone: "warning" }
  if (suite.passed > 0) return { name: "check", tone: "success" }
  return { name: "minus", tone: "muted" }
}

const makeSuiteTone = (suite: SuiteState): TspTone | undefined => {
  if (suite.failed > 0) return "error"
  if (suite.blocked > 0 || suite.flaky > 0) return "warning"
  return undefined
}

const makeSuiteNameSpans = (suite: SuiteState): ReadonlyArray<TspSpan> => {
  const leafStyle = suite.failed > 0
    ? "strong error"
    : suite.blocked > 0
    ? "strong warning"
    : "strong"
  const spans: Array<TspSpan> = []
  if (suite.branch !== undefined) {
    spans.push({ t: suite.branch, s: "info" }, { t: " › ", s: "dim" })
  }
  if (suite.segments.length <= 1) {
    spans.push({ t: suite.segments[0] ?? suite.label, s: leafStyle })
    return spans
  }
  const ancestors = suite.segments.slice(0, -1).join(" › ")
  const leaf = suite.segments[suite.segments.length - 1]!
  spans.push(
    { t: `${ancestors} › `, s: "dim" },
    { t: leaf, s: leafStyle }
  )
  return spans
}

const makeSuiteCountSpans = (suite: SuiteState): ReadonlyArray<TspSpan> => {
  const total = suite.passed + suite.failed + suite.blocked + suite.skipped
  if (total === 0) return []
  const allCleanPass = suite.failed === 0 && suite.blocked === 0 && suite.skipped === 0 && suite.flaky === 0
  if (allCleanPass) {
    return [{ t: `${suite.passed}/${total}`, s: "success mono" }]
  }
  if (suite.skipped === total) {
    return [{ t: `${suite.skipped} skipped`, s: "muted mono" }]
  }
  const spans: Array<TspSpan> = []
  const push = (t: string, s: string) => {
    if (spans.length > 0) spans.push({ t: " · ", s: "dim" })
    spans.push({ t, s })
  }
  if (suite.failed > 0) push(`${suite.failed} failed`, "error mono")
  if (suite.flaky > 0) push(`${suite.flaky} flaky`, "warning mono")
  if (suite.blocked > 0) push(`${suite.blocked} blocked`, "warning mono")
  if (suite.skipped > 0) push(`${suite.skipped} skipped`, "muted mono")
  push(`${suite.passed}/${total}`, "muted mono")
  return spans
}

const makeFixtureCountSpans = (built: number, failed: number): ReadonlyArray<TspSpan> => {
  const spans: Array<TspSpan> = []
  if (built > 0) spans.push({ t: `${built} ready`, s: "info mono" })
  if (failed > 0) {
    if (spans.length > 0) spans.push({ t: " · ", s: "dim" })
    spans.push({ t: `${failed} failed`, s: "error mono" })
  }
  return spans
}

const makeHeaderTitleSpans = (
  title: string,
  meta: string | undefined,
  markTone: "accent" | "success" | "error" | "muted" = "accent"
): ReadonlyArray<TspSpan> => {
  const spans: Array<TspSpan> = [
    { t: "◆ ", s: markTone },
    { t: title, s: "title" }
  ]
  if (meta !== undefined && meta.length > 0) {
    spans.push({ t: `   ${meta}`, s: "muted" })
  }
  return spans
}

const formatInvariantReason = (
  reason: Reporter.InvariantReason,
  cwd: string | undefined
): { readonly k: string; readonly v: ReadonlyArray<TspSpan> } => {
  switch (reason._tag) {
    case "VacuousTest":
      return {
        k: "vacuous",
        v: [{ t: `No assertions recorded in ${reason.testName}`, s: "warning" }]
      }
    case "UnawaitedOperation": {
      const first = reason.operations[0]
      const extra = reason.operations.length > 1 ? ` (+${reason.operations.length - 1} more)` : ""
      return {
        k: "unawaited",
        v: first !== undefined
          ? [
            { t: `${first.label} `, s: "error" },
            makeLocationSpan(first.callSite, cwd),
            ...(extra.length > 0 ? [{ t: extra, s: "muted" }] : [])
          ]
          : [{ t: plural(reason.operations.length, "operation"), s: "error" }]
      }
    }
    case "LeakedFiber":
      return {
        k: "leaked fibers",
        v: [
          {
            t: reason.fibers
              .slice(0, MAX_LIST_ITEMS)
              .map((f) => `#${f.fiberId} (${f.blockedOn})`)
              .join(", "),
            s: "mono"
          }
        ]
      }
    case "ClockDeadlock":
      return {
        k: "clock deadlock",
        v: [
          {
            t: `${plural(reason.blockedFibers.length, "fiber")} blocked · pending sleeps: ${
              reason.pendingSleepsMs.slice(0, 6).map(formatDuration).join(", ")
            }`,
            s: "mono"
          }
        ]
      }
    case "LiveWaitInVirtualClock":
      return {
        k: "virtual clock",
        v: [{ t: `Live wait detected on fiber #${reason.fiberId}`, s: "mono" }]
      }
  }
}

const buildFailureCard = (
  id: string,
  title: string,
  failure: Reporter.TestFailure | undefined,
  cwd: string | undefined,
  extras?: {
    readonly site?: string | undefined
    readonly durationMs?: number | undefined
    readonly attempts?: number | undefined
    readonly tags?: ReadonlyArray<string> | undefined
    readonly steps?: ReadonlyArray<Reporter.StepNode> | undefined
    readonly priorFailures?: ReadonlyArray<Reporter.FailedAttempt> | undefined
    readonly artifacts?: ReadonlyArray<Reporter.ArtifactRef> | undefined
    readonly annotations?: Readonly<Record<string, string>> | undefined
    readonly notes?: ReadonlyArray<Reporter.TestNote> | undefined
    readonly ariaSnapshot?: string | undefined
  }
): TspNode => {
  const children: Array<TspNode> = []

  // Optional right-hand badge in card header for retried or non-execution failures.
  let endId: string | undefined = undefined
  if (extras?.attempts !== undefined && extras.attempts > 1) {
    endId = `${id}.end`
    children.push({
      id: endId,
      k: "badge",
      p: { text: `${extras.attempts} attempts`, tone: "warning" }
    })
  } else if (failure !== undefined && failure.phase !== "execution") {
    endId = `${id}.end`
    children.push({
      id: endId,
      k: "badge",
      p: { text: failure.phase, tone: "error" }
    })
  }

  // Inline metadata row with clickable file location.
  const metaItems: Array<TspKvItem> = []
  if (failure !== undefined) {
    metaItems.push({ k: "failure", v: [{ t: failure._tag, s: "error mono" }] })
    if (failure.phase !== "execution") {
      metaItems.push({ k: "phase", v: [{ t: failure.phase, s: "mono" }] })
    }
    if (failure._tag === "UnexpectedDomainError" && failure.tag !== undefined && failure.tag.length > 0) {
      metaItems.push({ k: "error", v: [{ t: failure.tag, s: "error mono" }] })
    }
    if (
      (failure._tag === "FixtureBuildFailure" ||
        failure._tag === "FixtureCrashed" ||
        failure._tag === "BlockedByFixture") &&
      failure.fixtureId.length > 0
    ) {
      metaItems.push({ k: "fixture", v: [{ t: failure.fixtureId, s: "strong" }] })
    }
    if (failure._tag === "TeardownFailure") {
      if (failure.fixtureId !== undefined && failure.fixtureId.length > 0) {
        metaItems.push({ k: "fixture", v: [{ t: failure.fixtureId, s: "strong" }] })
      }
      if (failure.timedOut) {
        metaItems.push({ k: "status", v: [{ t: "timed out", s: "warning mono" }] })
      }
    }
  }
  if (extras?.durationMs !== undefined) {
    metaItems.push({ k: "time", v: [{ t: formatDuration(extras.durationMs), s: "mono" }] })
  }
  const locationRaw = failure !== undefined && failure._tag === "AssertionFailure" && failure.callSite !== undefined
    ? failure.callSite
    : extras?.site !== undefined && extras.site.length > 0 && extras.site !== "<unknown>"
    ? extras.site
    : undefined
  if (locationRaw !== undefined) {
    metaItems.push({ k: "at", v: [makeLocationSpan(locationRaw, cwd)] })
  }
  if (extras?.tags !== undefined && extras.tags.length > 0) {
    metaItems.push({ k: "tags", v: [{ t: extras.tags.join(", "), s: "muted mono" }] })
  }
  if (metaItems.length > 0) {
    children.push({
      id: `${id}.meta`,
      k: "kv",
      p: { layout: "inline", items: metaItems }
    })
  }

  // Failure-specific rich diagnostics.
  if (failure !== undefined) {
    switch (failure._tag) {
      case "AssertionFailure": {
        if (failure.operator === "Assert.fail") {
          const reason = failure.label ?? failure.actual
          children.push(
            reason.includes("\n")
              ? { id: `${id}.msg`, k: "code", p: { lang: "text", text: reason, preview: { lines: 14 } } }
              : { id: `${id}.msg`, k: "text", p: { spans: [{ t: reason, s: "strong" }] } }
          )
          break
        }
        const headline = failure.label !== undefined
          ? `Assertion ${failure.operator} failed (${failure.label})`
          : `Assertion ${failure.operator} failed`
        children.push({
          id: `${id}.msg`,
          k: "text",
          p: { spans: [{ t: headline, s: "strong" }] }
        })

        if (failure.diff !== undefined && failure.diff.length > 0 && isLineDiff(failure.diff)) {
          const normalized = normalizeAssertDiff(failure.diff)
          const lang = guessDiffLang(normalized)
          children.push({
            id: `${id}.diff`,
            k: "diff",
            p: {
              text: normalized,
              mode: "auto",
              ...(lang !== undefined ? { lang } : {})
            }
          })
        } else {
          if (failure.diff !== undefined && failure.diff.length > 0) {
            children.push({
              id: `${id}.note`,
              k: "text",
              p: { spans: [{ t: failure.diff, s: "warning" }] }
            })
          }
          const multiline = failure.expected.includes("\n") || failure.actual.includes("\n")
          if (multiline) {
            const syntheticDiff = [
              "--- expected",
              "+++ actual",
              ...failure.expected.split(/\r?\n/).map((l) => `-${l}`),
              ...failure.actual.split(/\r?\n/).map((l) => `+${l}`)
            ].join("\n")
            const lang = guessDiffLang(syntheticDiff)
            children.push({
              id: `${id}.diff`,
              k: "diff",
              p: {
                text: syntheticDiff,
                mode: "auto",
                ...(lang !== undefined ? { lang } : {})
              }
            })
          } else {
            children.push({
              id: `${id}.cmp`,
              k: "kv",
              p: {
                layout: "grid",
                items: [
                  { k: "Expected", v: [{ t: failure.expected, s: "ins code" }] },
                  { k: "Actual", v: [{ t: failure.actual, s: "del code" }] }
                ]
              }
            })
          }
        }
        break
      }
      case "PlayStepFailure": {
        const { cause, pageUrl } = extractPlayDetails(failure)
        const playMetaItems: Array<TspKvItem> = [
          { k: "step", v: [{ t: `#${failure.stepIndex + 1}`, s: "mono" }] },
          { k: "action", v: [{ t: failure.stepLabel, s: "strong" }] }
        ]
        if (pageUrl !== undefined && pageUrl.length > 0) {
          const isOpenableUrl = pageUrl.startsWith("http://") ||
            pageUrl.startsWith("https://") ||
            pageUrl.startsWith("file://")
          playMetaItems.push({
            k: "url",
            v: [{ t: pageUrl, s: "info mono", ...(isOpenableUrl ? { href: pageUrl } : {}) }]
          })
        }
        children.push({
          id: `${id}.playmeta`,
          k: "kv",
          p: { layout: "inline", items: playMetaItems }
        })
        if (cause.includes("\n")) {
          children.push({
            id: `${id}.msg`,
            k: "code",
            p: { lang: "text", text: cause, preview: { lines: 14 } }
          })
        } else {
          children.push({
            id: `${id}.msg`,
            k: "text",
            p: { spans: [{ t: cause, s: "strong" }] }
          })
        }
        const diagItems: Array<TspKvItem> = []
        if (failure.pendingRequests.length > 0) {
          const shown = failure.pendingRequests.slice(0, MAX_LIST_ITEMS).join("\n")
          const more = failure.pendingRequests.length > MAX_LIST_ITEMS
            ? `\n… (+${failure.pendingRequests.length - MAX_LIST_ITEMS} more)`
            : ""
          diagItems.push({
            k: `Pending (${failure.pendingRequests.length})`,
            v: [{ t: `${shown}${more}`, s: "warning mono" }]
          })
        }
        const failedReqs = failure.failedRequests ?? []
        if (failedReqs.length > 0) {
          const shown = failedReqs.slice(0, MAX_LIST_ITEMS).join("\n")
          const more = failedReqs.length > MAX_LIST_ITEMS
            ? `\n… (+${failedReqs.length - MAX_LIST_ITEMS} more)`
            : ""
          diagItems.push({
            k: `Failed HTTP (${failedReqs.length})`,
            v: [{ t: `${shown}${more}`, s: "error mono" }]
          })
        }
        if (failure.pageErrors.length > 0) {
          const shown = failure.pageErrors.slice(0, MAX_LIST_ITEMS).join("\n")
          const more = failure.pageErrors.length > MAX_LIST_ITEMS
            ? `\n… (+${failure.pageErrors.length - MAX_LIST_ITEMS} more)`
            : ""
          diagItems.push({
            k: `Page errors (${failure.pageErrors.length})`,
            v: [{ t: `${shown}${more}`, s: "error mono" }]
          })
        }
        if (failure.consoleErrors.length > 0) {
          const shown = failure.consoleErrors.slice(0, MAX_LIST_ITEMS).join("\n")
          const more = failure.consoleErrors.length > MAX_LIST_ITEMS
            ? `\n… (+${failure.consoleErrors.length - MAX_LIST_ITEMS} more)`
            : ""
          diagItems.push({
            k: `Console (${failure.consoleErrors.length})`,
            v: [{ t: `${shown}${more}`, s: "error mono" }]
          })
        }
        if (diagItems.length > 0) {
          children.push({
            id: `${id}.diag`,
            k: "kv",
            p: { layout: "grid", items: diagItems }
          })
        }
        if ((extras?.steps === undefined || extras.steps.length === 0) && failure.transcript.length > 0) {
          const lines: Array<TraceLine> = failure.transcript.slice(0, MAX_STEP_LINES).map((rec, i) => ({
            id: `p${i}`,
            icon: "globe",
            title: rec.label,
            status: rec.status === "passed" ? "done" : "error",
            took: Math.max(0, Math.round(rec.durationMs))
          }))
          children.push({
            id: `${id}.transcript`,
            k: "trace",
            p: { variant: "rail", title: "Play transcript", status: "error", lines }
          })
        }
        break
      }
      case "PropertyFalsified": {
        children.push({
          id: `${id}.prop`,
          k: "kv",
          p: {
            layout: "inline",
            items: [
              { k: "runs", v: [{ t: String(failure.runs), s: "mono" }] },
              { k: "shrinks", v: [{ t: String(failure.shrinks), s: "mono" }] },
              ...(failure.replay !== undefined
                ? [{ k: "replay", v: [{ t: `kurogo test --replay ${failure.replay}`, s: "code" }] }]
                : [])
            ]
          }
        })
        children.push(
          failure.message.includes("\n")
            ? { id: `${id}.msg`, k: "code", p: { lang: "text", text: failure.message, preview: { lines: 14 } } }
            : { id: `${id}.msg`, k: "text", p: { text: failure.message } }
        )
        break
      }
      case "TimeoutFailure": {
        const items: Array<TspKvItem> = [
          { k: "budget", v: [{ t: formatDuration(failure.budgetMs), s: "warning mono" }] }
        ]
        if (failure.activeStep !== undefined) {
          items.push({ k: "active step", v: [{ t: failure.activeStep, s: "strong" }] })
        }
        if (failure.liveFibers.length > 0) {
          const shown = failure.liveFibers.slice(0, MAX_LIST_ITEMS).map((f) => `#${f}`).join(", ")
          const more = failure.liveFibers.length > MAX_LIST_ITEMS
            ? ` (+${failure.liveFibers.length - MAX_LIST_ITEMS} more)`
            : ""
          items.push({ k: `live fibers (${failure.liveFibers.length})`, v: [{ t: `${shown}${more}`, s: "mono" }] })
        }
        children.push({
          id: `${id}.timeout`,
          k: "kv",
          p: { layout: "grid", items }
        })
        if (failure.message.length > 0) {
          children.push({
            id: `${id}.msg`,
            k: "text",
            p: { spans: [{ t: firstLineOf(failure.message), s: "muted" }] }
          })
        }
        break
      }
      case "InvariantViolation": {
        if (failure.reasons.length > 0) {
          children.push({
            id: `${id}.inv`,
            k: "kv",
            p: {
              layout: "grid",
              items: failure.reasons.map((r) => formatInvariantReason(r, cwd))
            }
          })
        } else {
          children.push({
            id: `${id}.msg`,
            k: "text",
            p: { text: failure.message }
          })
        }
        break
      }
      default: {
        const parsedStack = parseStackTrace(failure.message, failure._tag, cwd)
        if (parsedStack !== undefined) {
          children.push({
            id: `${id}.stack`,
            k: "stacktrace",
            p: {
              variant: "frames",
              error: { type: parsedStack.type, message: parsedStack.message },
              frames: parsedStack.frames
            }
          })
        } else if (failure.message.includes("\n")) {
          children.push({
            id: `${id}.msg`,
            k: "code",
            p: { lang: "text", text: failure.message, preview: { lines: 16 } }
          })
        } else {
          children.push({
            id: `${id}.msg`,
            k: "text",
            p: { text: failure.message }
          })
        }
        break
      }
    }
  }

  // Test context annotations as a native Tern kv grid.
  const annotationEntries = extras?.annotations !== undefined ? Object.entries(extras.annotations) : []
  if (annotationEntries.length > 0) {
    children.push({
      id: `${id}.context`,
      k: "kv",
      p: {
        layout: "grid",
        items: annotationEntries.map(([k, v]): TspKvItem => ({ k, v: [{ t: v, s: "mono" }] }))
      }
    })
  }

  // Chronological breadcrumb notes as a native Tern rail trace.
  if (extras?.notes !== undefined && extras.notes.length > 0) {
    const noteLines: Array<TraceLine> = extras.notes.map((n, idx) => ({
      id: `n${idx}`,
      title: n.message,
      ...(n.data !== undefined ? { detail: n.data } : {}),
      status: "done",
      took: Math.max(0, Math.round(n.atMs))
    }))
    children.push({
      id: `${id}.notes`,
      k: "trace",
      p: {
        variant: "rail",
        title: "Notes",
        status: "done",
        lines: noteLines
      }
    })
  }

  // Bounded accessibility tree snapshot inside a compact section.
  if (extras?.ariaSnapshot !== undefined && extras.ariaSnapshot.length > 0) {
    const ariaLines = extras.ariaSnapshot.split(/\r?\n/)
    children.push({
      id: `${id}.aria`,
      k: "section",
      p: {
        key: `${id}.aria`,
        head: [
          { t: "ARIA snapshot", s: "muted" },
          { t: `  ${plural(ariaLines.length, "line")}`, s: "dim mono" }
        ],
        collapsible: true,
        collapsed: false
      },
      c: [
        {
          id: `${id}.aria.code`,
          k: "code",
          p: { lang: "yaml", text: extras.ariaSnapshot, preview: { lines: 14 } }
        }
      ]
    })
  }

  // Execution steps as a native Tern rail trace.
  if (extras?.steps !== undefined && extras.steps.length > 0) {
    const traceLines: Array<TraceLine> = []
    collectStepTraceLines(extras.steps, 0, cwd, traceLines)
    if (traceLines.length > 0) {
      children.push({
        id: `${id}.steps`,
        k: "trace",
        p: {
          variant: "rail",
          title: "Steps",
          status: "error",
          lines: traceLines
        }
      })
    }
  }

  // Prior retry attempts inside a compact collapsible section.
  if (extras?.priorFailures !== undefined && extras.priorFailures.length > 0) {
    const attemptLines: Array<TraceLine> = extras.priorFailures.map((pf, idx) => ({
      id: `a${idx}`,
      title: `Attempt ${pf.attempt}`,
      target: pf.failure._tag,
      detail: firstLineOf(pf.failure.message) || pf.failure._tag,
      status: "error",
      took: Math.max(0, Math.round(pf.durationMs))
    }))
    children.push({
      id: `${id}.prior`,
      k: "section",
      p: {
        key: `${id}.prior`,
        head: [
          { t: "Prior attempts", s: "muted" },
          { t: `  ${plural(extras.priorFailures.length, "failure")}`, s: "dim mono" }
        ],
        collapsible: true,
        collapsed: true
      },
      c: [
        {
          id: `${id}.prior.trace`,
          k: "trace",
          p: { variant: "rail", status: "error", lines: attemptLines }
        }
      ]
    })
  }

  // Captured artifacts as clickable Tern attachment chips.
  if (extras?.artifacts !== undefined && extras.artifacts.length > 0) {
    children.push({
      id: `${id}.artifacts`,
      k: "row",
      p: { gap: "sm", wrap: true },
      c: extras.artifacts.map((art, idx) => ({
        id: `${id}.art.${idx}`,
        k: "attachment",
        p: {
          variant: "chip",
          name: art.name,
          mime: art.mediaType,
          size: art.bytes,
          ...(art.path !== undefined ? { path: art.path } : {})
        }
      }))
    })
  }

  const headMetaParts: Array<string> = []
  if (failure !== undefined) {
    headMetaParts.push(failure._tag === "AssertionFailure" ? failure.operator : failure._tag)
  }
  if (extras?.durationMs !== undefined) {
    headMetaParts.push(formatDuration(extras.durationMs))
  }

  const cardHref = locationRaw !== undefined ? parseLocation(locationRaw, cwd).href : undefined
  return {
    id,
    k: "card",
    p: {
      icon: failureIconOf(failure),
      head: title,
      ...(headMetaParts.length > 0 ? { meta: headMetaParts.join(" · ") } : {}),
      ...(endId !== undefined ? { end: endId } : {}),
      ...(cardHref !== undefined ? { href: cardHref } : {}),
      tone: "error",
      status: "error",
      collapsible: true,
      collapsed: false
    },
    c: children
  }
}

interface ActiveTest {
  readonly id: string
  readonly path: ReadonlyArray<string>
  readonly attempt: number
}

interface ReporterState {
  readonly opened: boolean
  readonly seq: number
  readonly chunkSeq: number
  readonly total: number
  readonly workers: number
  readonly seed?: number | undefined
  readonly plannedSuites: number
  readonly resultsHeaderCreated: boolean
  readonly passed: number
  readonly flaky: number
  readonly failed: number
  readonly blocked: number
  readonly skipped: number
  readonly assertions: number
  readonly itemSeq: number
  readonly liveCreated: boolean
  readonly activeTests: ReadonlyMap<string, ActiveTest>
  readonly testStartMs: ReadonlyMap<string, number>
  readonly fixturesCreated: boolean
  readonly fixturesBuilt: number
  readonly fixturesFailed: number
  readonly fixturesDurationMs: number
  readonly suites: ReadonlyMap<string, SuiteState>
  readonly slowest?: { readonly name: string; readonly durationMs: number } | undefined
}

const makeLiveBannerContent = (
  activeTests: ReadonlyMap<string, ActiveTest>
): { readonly label: string; readonly attempt: number; readonly extraCount: number } => {
  const entries = Array.from(activeTests.values())
  const latest = entries[entries.length - 1]!
  const label = latest.path.join(" › ")
  return {
    label,
    attempt: latest.attempt,
    extraCount: Math.max(0, entries.length - 1)
  }
}

/**
 * Creates a {@link Reporter.TestReporter} layer that renders live test progress
 * and suite-grouped results to a Tern `flow` surface using TSP v1 (`listen: false`).
 *
 * Always emits TSP frames regardless of `TERM_PROGRAM`, which is useful over
 * SSH or when capturing output in tests. Use {@link auto} to fall back to
 * {@link Reporter.terminal} outside Tern.
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.0
 */
export const layer = (
  options?: TernReporterOptions | undefined
): Layer.Layer<Reporter.TestReporter> => {
  const write = options?.write ?? defaultWrite
  const title = options?.title ?? "kurogo/testing"
  const tspLayer = Layer.effect(
    Reporter.TestReporter,
    Effect.gen(function*() {
      const surfaceId = options?.surfaceId ?? `kurogo-test-${++nextRunCounter}`
      const font = options?.font ?? "sans"
      const apcLimit = options?.apcLimit ?? DEFAULT_APC_LIMIT
      const keep = options?.keep ?? true
      const showPassed = options?.showPassed ?? true
      const slowThresholdMs = options?.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS
      const liveClock = yield* Clock.Clock
      const cwd = getCwd()

      const stateRef = yield* Ref.make<ReporterState>({
        opened: false,
        seq: 0,
        chunkSeq: 0,
        total: 0,
        workers: 1,
        seed: undefined,
        plannedSuites: 0,
        resultsHeaderCreated: false,
        passed: 0,
        flaky: 0,
        failed: 0,
        blocked: 0,
        skipped: 0,
        assertions: 0,
        itemSeq: 0,
        liveCreated: false,
        activeTests: new Map(),
        testStartMs: new Map(),
        fixturesCreated: false,
        fixturesBuilt: 0,
        fixturesFailed: 0,
        fixturesDurationMs: 0,
        suites: new Map()
      })

      const writeMessages = (messages: ReadonlyArray<string>): Effect.Effect<void> =>
        Effect.forEach(messages, write, { discard: true })

      const sendFrame = Effect.fnUntraced(function*(ops: ReadonlyArray<TspOp>) {
        if (ops.length === 0) return
        const { chunkId, seq } = yield* Ref.modify(stateRef, (s) => {
          const nextSeq = s.seq + 1
          const nextChunk = s.chunkSeq + 1
          return [
            { seq: nextSeq, chunkId: `f${nextChunk}` },
            { ...s, seq: nextSeq, chunkSeq: nextChunk }
          ] as const
        })
        yield* writeMessages(encodeFrame(surfaceId, seq, ops, { apcLimit, chunkId }))
      })

      const ensureOpened = Effect.fnUntraced(function*(
        totalTests: number,
        workers?: number | undefined,
        seed?: number | undefined,
        plannedSuites?: number | undefined
      ) {
        const effectiveWorkers = workers ?? 1
        const effectivePlannedSuites = plannedSuites ?? 0
        const shouldOpen = yield* Ref.modify(stateRef, (s) =>
          s.opened
            ? [false, s] as const
            : [
              true,
              {
                ...s,
                opened: true,
                total: totalTests,
                workers: effectiveWorkers,
                seed,
                plannedSuites: effectivePlannedSuites
              }
            ] as const)
        if (!shouldOpen) return

        yield* writeMessages(
          encodeOpen(
            {
              id: surfaceId,
              mode: "flow",
              title,
              role: "kurogo.testing",
              listen: false,
              font
            },
            { apcLimit, chunkId: "open" }
          )
        )

        yield* writeMessages(
          encodeStylesheet(surfaceId, "main", DEFAULT_SURFACE_CSS, { apcLimit, chunkId: "css" })
        )

        const initialCounts: Counts = { passed: 0, flaky: 0, failed: 0, blocked: 0, skipped: 0 }
        const headerMetaParts: Array<string> = []
        if (totalTests > 0) headerMetaParts.push(plural(totalTests, "test"))
        if (effectiveWorkers > 1) headerMetaParts.push(plural(effectiveWorkers, "worker"))
        if (seed !== undefined) headerMetaParts.push(`seed ${seed}`)
        const headerMeta = headerMetaParts.length > 0 ? headerMetaParts.join(" · ") : undefined

        const root: TspNode = {
          id: "main",
          k: "col",
          c: [
            {
              id: "root",
              k: "el",
              p: { tag: "div", class: "kurogo-root" },
              c: [
                {
                  id: "hdr",
                  k: "row",
                  p: { justify: "between", align: "center", gap: "md", role: "kurogo.hdr" },
                  c: [
                    {
                      id: "hdr.title",
                      k: "text",
                      p: { spans: makeHeaderTitleSpans(title, headerMeta, "accent") }
                    },
                    {
                      id: "hdr.end",
                      k: "row",
                      p: { gap: "sm", align: "center", shrink: 0 },
                      c: [
                        {
                          id: "hdr.spin",
                          k: "spinner",
                          p: { style: "orbit", tone: "accent" }
                        },
                        {
                          id: "hdr.status",
                          k: "badge",
                          p: { text: "running", tone: "accent" }
                        },
                        {
                          id: "hdr.time",
                          k: "elapsed",
                          p: { age: 0, format: "short" }
                        }
                      ]
                    }
                  ]
                },
                {
                  id: "stats",
                  k: "stats",
                  p: {
                    items: makeStatsItems({
                      counts: initialCounts,
                      total: totalTests,
                      plannedSuites: effectivePlannedSuites,
                      suiteCount: 0,
                      failedSuites: 0,
                      activeCount: 0,
                      workers: effectiveWorkers,
                      assertions: 0,
                      runnerErrors: 0,
                      finished: false,
                      durationMs: 0
                    })
                  }
                },
                {
                  id: "bar",
                  k: "meter",
                  p: {
                    ...makeMeterProps(initialCounts, totalTests),
                    role: "kurogo.bar"
                  }
                },
                {
                  id: "live.slot",
                  k: "col"
                },
                {
                  id: "fixtures",
                  k: "col",
                  p: { role: "kurogo.fixtures" }
                },
                {
                  id: "results",
                  k: "col",
                  p: { gap: "none", role: "kurogo.results" }
                },
                {
                  id: "errors",
                  k: "col",
                  p: { gap: "sm" }
                }
              ]
            }
          ]
        }

        yield* sendFrame([["add", "main", surfaceId, null, root]])
      })

      const nextId = (prefix: string): Effect.Effect<string> =>
        Ref.modify(stateRef, (s) => {
          const n = s.itemSeq + 1
          return [`${prefix}.${n}`, { ...s, itemSeq: n }] as const
        })

      const countFailedSuites = (suites: ReadonlyMap<string, SuiteState>): number => {
        let count = 0
        for (const s of suites.values()) {
          if (s.failed > 0 || s.blocked > 0) count += 1
        }
        return count
      }

      const onEvent = Effect.fnUntraced(function*(event: Reporter.RunnerEvent) {
        switch (event._tag) {
          case "RunStarted": {
            const plannedSuites = event.suiteCounts !== undefined ? Object.keys(event.suiteCounts).length : 0
            yield* ensureOpened(event.totalTests, event.workers, event.seed, plannedSuites)
            return
          }
          case "TestStarted": {
            const nowMs = liveClock.currentTimeMillisUnsafe()
            yield* ensureOpened(0)
            const snap = yield* Ref.modify(stateRef, (s) => {
              const nextActive = new Map(s.activeTests)
              nextActive.set(event.id, { id: event.id, path: event.path, attempt: event.attempt })
              const nextTestStartMs = new Map(s.testStartMs)
              if (!nextTestStartMs.has(event.id)) {
                nextTestStartMs.set(event.id, nowMs)
              }
              const createLive = !s.liveCreated
              const nextState: ReporterState = {
                ...s,
                liveCreated: true,
                activeTests: nextActive,
                testStartMs: nextTestStartMs
              }
              return [
                {
                  createLive,
                  activeTests: nextActive,
                  state: nextState
                },
                nextState
              ] as const
            })

            const banner = makeLiveBannerContent(snap.activeTests)
            const metaText = banner.attempt > 1
              ? `retry #${banner.attempt}${banner.extraCount > 0 ? ` · +${banner.extraCount} more` : ""}`
              : banner.extraCount > 0
              ? `+${banner.extraCount} more`
              : ""

            const ops: Array<TspOp> = []
            if (snap.createLive) {
              ops.push([
                "add",
                "live",
                "live.slot",
                null,
                {
                  id: "live",
                  k: "row",
                  p: { justify: "between", align: "center", gap: "sm", role: "kurogo.live" },
                  c: [
                    {
                      id: "live.left",
                      k: "row",
                      p: { gap: "sm", align: "center", grow: 1 },
                      c: [
                        { id: "live.spin", k: "spinner", p: { style: "dots", tone: "accent" } },
                        {
                          id: "live.name",
                          k: "shimmer",
                          p: {
                            text: banner.label,
                            palette: { low: "muted", mid: "info", high: "accent" }
                          }
                        }
                      ]
                    },
                    {
                      id: "live.meta",
                      k: "text",
                      p: {
                        spans: metaText.length > 0
                          ? [{ t: metaText, s: banner.attempt > 1 ? "warning mono" : "muted mono" }]
                          : [],
                        shrink: 0
                      }
                    }
                  ]
                }
              ])
            } else {
              ops.push(
                ["set", "live", { hidden: false }],
                ["set", "live.name", { text: banner.label }],
                [
                  "set",
                  "live.meta",
                  {
                    spans: metaText.length > 0
                      ? [{ t: metaText, s: banner.attempt > 1 ? "warning mono" : "muted mono" }]
                      : []
                  }
                ]
              )
            }

            ops.push([
              "set",
              "stats",
              {
                items: makeStatsItems({
                  counts: snap.state,
                  total: snap.state.total,
                  plannedSuites: snap.state.plannedSuites,
                  suiteCount: snap.state.suites.size,
                  failedSuites: countFailedSuites(snap.state.suites),
                  activeCount: snap.activeTests.size,
                  workers: snap.state.workers,
                  assertions: snap.state.assertions,
                  runnerErrors: 0,
                  finished: false,
                  durationMs: 0
                })
              }
            ])

            yield* sendFrame(ops)
            return
          }
          case "FixtureBuilt": {
            if (event.tier !== "global" && event.tier !== "worker" && event.tier !== "suite") return
            yield* ensureOpened(0)
            const info = yield* Ref.modify(stateRef, (s) => {
              const nextItem = s.itemSeq + 1
              const nextBuilt = s.fixturesBuilt + 1
              const nextDur = s.fixturesDurationMs + event.durationMs
              return [
                {
                  id: `fx.${nextItem}`,
                  createSection: !s.fixturesCreated,
                  built: nextBuilt,
                  failed: s.fixturesFailed,
                  durationMs: nextDur
                },
                {
                  ...s,
                  itemSeq: nextItem,
                  fixturesCreated: true,
                  fixturesBuilt: nextBuilt,
                  fixturesDurationMs: nextDur
                }
              ] as const
            })

            const labelSpans: Array<TspSpan> = event.branch !== undefined
              ? [{ t: event.branch, s: "info" }, { t: " › ", s: "dim" }, { t: event.fixtureId }]
              : [{ t: event.fixtureId }]
            if (event.services !== undefined && event.services.length > 0) {
              labelSpans.push({ t: ` (${event.services.join(", ")})`, s: "muted" })
            }

            const row: TspNode = {
              id: info.id,
              k: "row",
              p: {
                justify: "between",
                align: "center",
                gap: "sm",
                role: "kurogo.row",
                hovercard: makeFixtureHovercard(event)
              },
              c: [
                {
                  id: `${info.id}.l`,
                  k: "row",
                  p: { gap: "sm", align: "center", grow: 1 },
                  c: [
                    { id: `${info.id}.i`, k: "icon", p: { name: "check", tone: "info" } },
                    {
                      id: `${info.id}.n`,
                      k: "text",
                      p: { role: "kurogo.testname", spans: labelSpans, truncate: "middle" }
                    }
                  ]
                },
                {
                  id: `${info.id}.r`,
                  k: "row",
                  p: { gap: "md", align: "center", shrink: 0 },
                  c: [
                    {
                      id: `${info.id}.t`,
                      k: "badge",
                      p: {
                        text: event.workerId !== undefined ? `${event.tier} · w${event.workerId}` : event.tier,
                        tone: "neutral"
                      }
                    },
                    {
                      id: `${info.id}.d`,
                      k: "text",
                      p: {
                        role: "kurogo.dur",
                        spans: [{
                          t: formatDuration(event.durationMs),
                          s: durationSpanStyle(event.durationMs, slowThresholdMs)
                        }]
                      }
                    }
                  ]
                }
              ]
            }

            const ops: Array<TspOp> = []
            if (info.createSection) {
              ops.push([
                "add",
                "fx.sec",
                "fixtures",
                null,
                {
                  id: "fx.sec",
                  k: "section",
                  p: {
                    key: "fixtures",
                    head: "fx.sec.head",
                    collapsible: true,
                    collapsed: true
                  },
                  c: [
                    {
                      id: "fx.sec.head",
                      k: "row",
                      p: { justify: "between", align: "center", gap: "md" },
                      c: [
                        {
                          id: "fx.sec.left",
                          k: "row",
                          p: { gap: "sm", align: "center", grow: 1 },
                          c: [
                            { id: "fx.sec.ic", k: "icon", p: { name: "plug", tone: "info" } },
                            { id: "fx.sec.title", k: "text", p: { spans: [{ t: "Fixtures", s: "strong" }] } }
                          ]
                        },
                        {
                          id: "fx.sec.right",
                          k: "row",
                          p: { gap: "md", align: "center", shrink: 0 },
                          c: [
                            {
                              id: "fx.sec.counts",
                              k: "text",
                              p: { role: "kurogo.counts", spans: makeFixtureCountSpans(info.built, info.failed) }
                            },
                            {
                              id: "fx.sec.dur",
                              k: "text",
                              p: {
                                role: "kurogo.dur",
                                spans: [{
                                  t: formatDuration(info.durationMs),
                                  s: durationSpanStyle(info.durationMs, slowThresholdMs)
                                }]
                              }
                            }
                          ]
                        }
                      ]
                    },
                    row
                  ]
                }
              ])
            } else {
              ops.push(
                ["set", "fx.sec.counts", { spans: makeFixtureCountSpans(info.built, info.failed) }],
                ["set", "fx.sec.dur", {
                  spans: [{
                    t: formatDuration(info.durationMs),
                    s: durationSpanStyle(info.durationMs, slowThresholdMs)
                  }]
                }],
                ["add", info.id, "fx.sec", null, row]
              )
            }
            yield* sendFrame(ops)
            return
          }
          case "FixtureFailed": {
            yield* ensureOpened(0)
            const info = yield* Ref.modify(stateRef, (s) => {
              const nextItem = s.itemSeq + 1
              const nextFailed = s.fixturesFailed + 1
              return [
                {
                  id: `fxerr.${nextItem}`,
                  createSection: !s.fixturesCreated,
                  built: s.fixturesBuilt,
                  failed: nextFailed,
                  durationMs: s.fixturesDurationMs
                },
                {
                  ...s,
                  itemSeq: nextItem,
                  fixturesCreated: true,
                  fixturesFailed: nextFailed
                }
              ] as const
            })
            const prefix = event.branch !== undefined ? `${event.branch} › ` : ""
            const workerSuffix = event.workerId !== undefined ? ` [w${event.workerId}]` : ""
            const card = buildFailureCard(
              info.id,
              `Fixture failed: ${prefix}${event.fixtureId}${workerSuffix}`,
              event.failure,
              cwd
            )
            const ops: Array<TspOp> = []
            if (info.createSection) {
              ops.push([
                "add",
                "fx.sec",
                "fixtures",
                null,
                {
                  id: "fx.sec",
                  k: "section",
                  p: {
                    key: "fixtures",
                    head: "fx.sec.head",
                    collapsible: true,
                    collapsed: false
                  },
                  c: [
                    {
                      id: "fx.sec.head",
                      k: "row",
                      p: { justify: "between", align: "center", gap: "md" },
                      c: [
                        {
                          id: "fx.sec.left",
                          k: "row",
                          p: { gap: "sm", align: "center", grow: 1 },
                          c: [
                            { id: "fx.sec.ic", k: "icon", p: { name: "plug", tone: "error" } },
                            { id: "fx.sec.title", k: "text", p: { spans: [{ t: "Fixtures", s: "strong error" }] } }
                          ]
                        },
                        {
                          id: "fx.sec.right",
                          k: "row",
                          p: { gap: "md", align: "center", shrink: 0 },
                          c: [
                            {
                              id: "fx.sec.counts",
                              k: "text",
                              p: { role: "kurogo.counts", spans: makeFixtureCountSpans(info.built, info.failed) }
                            },
                            {
                              id: "fx.sec.dur",
                              k: "text",
                              p: {
                                role: "kurogo.dur",
                                spans: info.durationMs > 0
                                  ? [{
                                    t: formatDuration(info.durationMs),
                                    s: durationSpanStyle(info.durationMs, slowThresholdMs)
                                  }]
                                  : []
                              }
                            }
                          ]
                        }
                      ]
                    },
                    card
                  ]
                }
              ])
            } else {
              ops.push(
                ["set", "fx.sec.ic", { tone: "error" }],
                ["set", "fx.sec.title", { spans: [{ t: "Fixtures", s: "strong error" }] }],
                ["set", "fx.sec.counts", { spans: makeFixtureCountSpans(info.built, info.failed) }],
                ["set", "fx.sec", { collapsed: false }],
                ["add", info.id, "fx.sec", null, card]
              )
            }
            yield* sendFrame(ops)
            return
          }
          case "TestFinished": {
            const nowMs = liveClock.currentTimeMillisUnsafe()
            yield* ensureOpened(0)
            const r = event.result
            const { branch, suites } = splitMatrixPath(r.path)
            const segments = suites.length > 0 ? suites : ["Tests"]
            const key = branch !== undefined ? `[${branch}] › ${segments.join(" › ")}` : segments.join(" › ")
            const leafName = testLeafNameOf(r)
            const parsedSite = parseLocation(r.site, cwd)
            const candidateSuiteFile: SuiteFileInfo | undefined = parsedSite.rawPath !== undefined &&
                parsedSite.fileName !== undefined
              ? {
                fileName: parsedSite.fileName,
                displayPath: parsedSite.displayPath ?? parsedSite.fileName,
                href: parsedSite.rawPath
              }
              : undefined

            const info = yield* Ref.modify(stateRef, (s) => {
              const nextItem = s.itemSeq + 1
              const nextPassed = s.passed + (r.status === "passed" ? 1 : 0)
              const nextFlaky = s.flaky + (r.flaky === true ? 1 : 0)
              const nextFailed = s.failed + (r.status === "failed" ? 1 : 0)
              const nextBlocked = s.blocked + (r.status === "blocked" ? 1 : 0)
              const nextSkipped = s.skipped + (r.status === "skipped" ? 1 : 0)
              const nextAssertions = s.assertions + r.assertionCount

              const nextActive = new Map(s.activeTests)
              nextActive.delete(r.id)
              const nextTestStartMs = new Map(s.testStartMs)
              const startMs = nextTestStartMs.get(r.id)
              nextTestStartMs.delete(r.id)

              const prevSuite = s.suites.get(key)
              const isNewSuite = prevSuite === undefined
              const createResultsHeader = !s.resultsHeaderCreated
              const needsExpand = r.status === "failed" || r.status === "blocked"
              const suiteId = prevSuite?.id ?? `suite.${nextItem}`
              const nextIntervals = startMs !== undefined
                ? [
                  ...(prevSuite?.intervals ?? []),
                  [startMs, Math.max(nowMs, startMs + Math.max(0, r.durationMs))] as const
                ]
                : (prevSuite?.intervals ?? [])
              const nextMaxTestDurationMs = Math.max(prevSuite?.maxTestDurationMs ?? 0, r.durationMs)
              const suiteDurationMs = nextIntervals.length > 0
                ? Math.max(mergedIntervalsMs(nextIntervals), nextMaxTestDurationMs)
                : nextMaxTestDurationMs
              const suiteFile = prevSuite?.file ?? candidateSuiteFile
              const nextSuiteSlowest = r.status !== "skipped" &&
                  (prevSuite?.slowest === undefined || r.durationMs > prevSuite.slowest.durationMs)
                ? { name: leafName, durationMs: r.durationMs }
                : prevSuite?.slowest
              const nextSuite: SuiteState = {
                id: suiteId,
                ...(branch !== undefined ? { branch } : {}),
                segments,
                label: key,
                ...(suiteFile !== undefined ? { file: suiteFile } : {}),
                passed: (prevSuite?.passed ?? 0) + (r.status === "passed" ? 1 : 0),
                flaky: (prevSuite?.flaky ?? 0) + (r.flaky === true ? 1 : 0),
                failed: (prevSuite?.failed ?? 0) + (r.status === "failed" ? 1 : 0),
                blocked: (prevSuite?.blocked ?? 0) + (r.status === "blocked" ? 1 : 0),
                skipped: (prevSuite?.skipped ?? 0) + (r.status === "skipped" ? 1 : 0),
                assertions: (prevSuite?.assertions ?? 0) + r.assertionCount,
                durationMs: suiteDurationMs,
                maxTestDurationMs: nextMaxTestDurationMs,
                ...(nextSuiteSlowest !== undefined ? { slowest: nextSuiteSlowest } : {}),
                intervals: nextIntervals,
                expanded: (prevSuite?.expanded ?? false) || needsExpand
              }
              const nextSuites = new Map(s.suites)
              nextSuites.set(key, nextSuite)

              const nextSlowest = r.status !== "skipped" &&
                  (s.slowest === undefined || r.durationMs > s.slowest.durationMs)
                ? { name: leafName, durationMs: r.durationMs }
                : s.slowest

              const counts: Counts = {
                passed: nextPassed,
                flaky: nextFlaky,
                failed: nextFailed,
                blocked: nextBlocked,
                skipped: nextSkipped
              }

              return [
                {
                  rowId: `res.${nextItem}`,
                  isNewSuite,
                  createResultsHeader,
                  suite: nextSuite,
                  prevTone: prevSuite !== undefined ? makeSuiteTone(prevSuite) : undefined,
                  fileAddedNow: prevSuite?.file === undefined && suiteFile !== undefined,
                  expandNow: !(prevSuite?.expanded ?? false) && needsExpand,
                  counts,
                  total: s.total,
                  plannedSuites: s.plannedSuites,
                  workers: s.workers,
                  suiteCount: nextSuites.size,
                  failedSuites: countFailedSuites(nextSuites),
                  assertions: nextAssertions,
                  liveCreated: s.liveCreated,
                  activeTests: nextActive
                },
                {
                  ...s,
                  itemSeq: nextItem,
                  resultsHeaderCreated: true,
                  passed: nextPassed,
                  flaky: nextFlaky,
                  failed: nextFailed,
                  blocked: nextBlocked,
                  skipped: nextSkipped,
                  assertions: nextAssertions,
                  activeTests: nextActive,
                  testStartMs: nextTestStartMs,
                  suites: nextSuites,
                  slowest: nextSlowest
                }
              ] as const
            })

            const ops: Array<TspOp> = [
              [
                "set",
                "stats",
                {
                  items: makeStatsItems({
                    counts: info.counts,
                    total: info.total,
                    plannedSuites: info.plannedSuites,
                    suiteCount: info.suiteCount,
                    failedSuites: info.failedSuites,
                    activeCount: info.activeTests.size,
                    workers: info.workers,
                    assertions: info.assertions,
                    runnerErrors: 0,
                    finished: false,
                    durationMs: 0
                  })
                }
              ],
              ["set", "bar", makeMeterProps(info.counts, info.total)]
            ]

            if (info.liveCreated) {
              if (info.activeTests.size > 0) {
                const banner = makeLiveBannerContent(info.activeTests)
                const metaText = banner.attempt > 1
                  ? `retry #${banner.attempt}${banner.extraCount > 0 ? ` · +${banner.extraCount} more` : ""}`
                  : banner.extraCount > 0
                  ? `+${banner.extraCount} more`
                  : ""
                ops.push(
                  ["set", "live", { hidden: false }],
                  ["set", "live.name", { text: banner.label }],
                  [
                    "set",
                    "live.meta",
                    {
                      spans: metaText.length > 0
                        ? [{ t: metaText, s: banner.attempt > 1 ? "warning mono" : "muted mono" }]
                        : []
                    }
                  ]
                )
              } else {
                ops.push(["set", "live", { hidden: true }])
              }
            }

            let childNode: TspNode | undefined = undefined
            if (r.status === "passed") {
              if (r.flaky === true) {
                const flakyChildren: Array<TspNode> = [
                  { id: `${info.rowId}.end`, k: "badge", p: { text: "flaky", tone: "warning" } }
                ]
                if (r.site.length > 0 && r.site !== "<unknown>") {
                  flakyChildren.push({
                    id: `${info.rowId}.meta`,
                    k: "kv",
                    p: {
                      layout: "inline",
                      items: [
                        { k: "attempts", v: [{ t: String(r.attempts), s: "warning mono" }] },
                        { k: "at", v: [makeLocationSpan(r.site, cwd)] }
                      ]
                    }
                  })
                }
                const priorFailures = r.priorFailures ?? []
                if (priorFailures.length > 0) {
                  const traceLines: Array<TraceLine> = priorFailures.map((pf, idx) => ({
                    id: `f${idx}`,
                    title: `Attempt ${pf.attempt}`,
                    target: pf.failure._tag,
                    detail: firstLineOf(pf.failure.message) || pf.failure._tag,
                    status: "error",
                    took: Math.max(0, Math.round(pf.durationMs))
                  }))
                  flakyChildren.push({
                    id: `${info.rowId}.prior`,
                    k: "trace",
                    p: { variant: "rail", status: "error", lines: traceLines }
                  })
                }
                childNode = {
                  id: info.rowId,
                  k: "card",
                  p: {
                    icon: "repeat",
                    head: leafName,
                    meta: `passed on attempt ${r.attempts} · ${formatDuration(r.durationMs)}`,
                    end: `${info.rowId}.end`,
                    ...(parsedSite.href !== undefined ? { href: parsedSite.href } : {}),
                    tone: "warning",
                    status: "done",
                    collapsible: true,
                    collapsed: true
                  },
                  c: flakyChildren
                }
              } else if (showPassed) {
                const rightChildren: Array<TspNode> = []
                const visibleTags = r.tags.slice(0, MAX_TAGS_PER_ROW)
                for (let i = 0; i < visibleTags.length; i++) {
                  rightChildren.push({
                    id: `${info.rowId}.tag.${i}`,
                    k: "badge",
                    p: { text: visibleTags[i]!, tone: "neutral" }
                  })
                }
                rightChildren.push({
                  id: `${info.rowId}.d`,
                  k: "text",
                  p: {
                    role: "kurogo.dur",
                    spans: [{ t: formatDuration(r.durationMs), s: durationSpanStyle(r.durationMs, slowThresholdMs) }]
                  }
                })
                childNode = {
                  id: info.rowId,
                  k: "row",
                  p: {
                    justify: "between",
                    align: "center",
                    gap: "sm",
                    role: "kurogo.row",
                    ...(parsedSite.href !== undefined ? { href: parsedSite.href } : {}),
                    ...(parsedSite.display.length > 0 && parsedSite.display !== "<unknown>"
                      ? { title: parsedSite.display }
                      : {}),
                    hovercard: makeTestHovercard(r, parsedSite)
                  },
                  c: [
                    {
                      id: `${info.rowId}.l`,
                      k: "row",
                      p: { gap: "sm", align: "center", grow: 1 },
                      c: [
                        { id: `${info.rowId}.i`, k: "icon", p: { name: "check", tone: "success" } },
                        {
                          id: `${info.rowId}.n`,
                          k: "text",
                          p: {
                            role: "kurogo.testname",
                            ...(parsedSite.href !== undefined
                              ? { spans: [{ t: leafName, href: parsedSite.href }] }
                              : { text: leafName }),
                            truncate: "end"
                          }
                        }
                      ]
                    },
                    {
                      id: `${info.rowId}.r`,
                      k: "row",
                      p: { gap: "md", align: "center", shrink: 0 },
                      c: rightChildren
                    }
                  ]
                }
              }
            } else if (r.status === "skipped") {
              if (showPassed) {
                const labelSpans: Array<TspSpan> = [
                  { t: leafName, s: "muted", ...(parsedSite.href !== undefined ? { href: parsedSite.href } : {}) }
                ]
                if (r.skipReason !== undefined && r.skipReason.length > 0) {
                  labelSpans.push({ t: `  — ${r.skipReason}`, s: "dim" })
                }
                childNode = {
                  id: info.rowId,
                  k: "row",
                  p: {
                    justify: "between",
                    align: "center",
                    gap: "sm",
                    role: "kurogo.row",
                    ...(parsedSite.href !== undefined ? { href: parsedSite.href } : {}),
                    ...(parsedSite.display.length > 0 && parsedSite.display !== "<unknown>"
                      ? { title: parsedSite.display }
                      : {}),
                    hovercard: makeTestHovercard(r, parsedSite, r.skipReason)
                  },
                  c: [
                    {
                      id: `${info.rowId}.l`,
                      k: "row",
                      p: { gap: "sm", align: "center", grow: 1 },
                      c: [
                        { id: `${info.rowId}.i`, k: "icon", p: { name: "minus", tone: "muted" } },
                        { id: `${info.rowId}.n`, k: "text", p: { spans: labelSpans, truncate: "end" } }
                      ]
                    },
                    { id: `${info.rowId}.b`, k: "badge", p: { text: "skipped", tone: "muted" } }
                  ]
                }
              }
            } else if (r.status === "blocked") {
              const fxId =
                r.failure !== undefined && "fixtureId" in r.failure && typeof r.failure.fixtureId === "string"
                  ? r.failure.fixtureId
                  : undefined
              const reason = fxId !== undefined
                ? `fixture "${fxId}"`
                : r.failure !== undefined
                ? firstLineOf(r.failure.message)
                : ""
              const labelSpans: Array<TspSpan> = [
                { t: leafName, ...(parsedSite.href !== undefined ? { href: parsedSite.href } : {}) }
              ]
              if (reason.length > 0) {
                labelSpans.push({ t: `  — ${reason}`, s: "muted" })
              }
              childNode = {
                id: info.rowId,
                k: "row",
                p: {
                  justify: "between",
                  align: "center",
                  gap: "sm",
                  role: "kurogo.row",
                  tone: "warning",
                  ...(parsedSite.href !== undefined ? { href: parsedSite.href } : {}),
                  ...(parsedSite.display.length > 0 && parsedSite.display !== "<unknown>"
                    ? { title: parsedSite.display }
                    : {}),
                  hovercard: makeTestHovercard(r, parsedSite, reason)
                },
                c: [
                  {
                    id: `${info.rowId}.l`,
                    k: "row",
                    p: { gap: "sm", align: "center", grow: 1 },
                    c: [
                      { id: `${info.rowId}.i`, k: "icon", p: { name: "warn", tone: "warning" } },
                      { id: `${info.rowId}.n`, k: "text", p: { spans: labelSpans, truncate: "end" } }
                    ]
                  },
                  { id: `${info.rowId}.b`, k: "badge", p: { text: "blocked", tone: "warning" } }
                ]
              }
            } else {
              childNode = buildFailureCard(info.rowId, leafName, r.failure, cwd, {
                site: r.site,
                durationMs: r.durationMs,
                attempts: r.attempts,
                tags: r.tags,
                steps: r.steps,
                priorFailures: r.priorFailures,
                artifacts: r.artifacts,
                annotations: r.annotations,
                notes: r.notes,
                ariaSnapshot: r.ariaSnapshot
              })
            }

            if (info.createResultsHeader) {
              ops.push([
                "add",
                "results.hdr",
                "results",
                null,
                {
                  id: "results.hdr",
                  k: "row",
                  p: { justify: "between", align: "center", gap: "md", role: "kurogo.thead" },
                  c: [
                    { id: "results.hdr.suite", k: "text", p: { text: "Suite" } },
                    {
                      id: "results.hdr.r",
                      k: "row",
                      p: { gap: "md", align: "center", shrink: 0 },
                      c: [
                        { id: "results.hdr.tests", k: "text", p: { role: "kurogo.counts", text: "Tests" } },
                        { id: "results.hdr.dur", k: "text", p: { role: "kurogo.dur", text: "Duration" } }
                      ]
                    }
                  ]
                }
              ])
            }

            if (info.isNewSuite) {
              const sid = info.suite.id
              const suiteTone = makeSuiteTone(info.suite)
              const suiteHead: TspNode = {
                id: `${sid}.head`,
                k: "row",
                p: {
                  justify: "between",
                  align: "center",
                  gap: "md",
                  ...(info.suite.file !== undefined
                    ? { href: info.suite.file.href, title: info.suite.file.displayPath }
                    : {}),
                  hovercard: makeSuiteHovercard(info.suite)
                },
                c: [
                  {
                    id: `${sid}.left`,
                    k: "row",
                    p: { gap: "sm", align: "center", grow: 1 },
                    c: [
                      { id: `${sid}.ic`, k: "icon", p: { ...makeSuiteIconProps(info.suite), shrink: 0 } },
                      {
                        id: `${sid}.name`,
                        k: "text",
                        p: { spans: makeSuiteNameSpans(info.suite), truncate: "middle" }
                      }
                    ]
                  },
                  {
                    id: `${sid}.right`,
                    k: "row",
                    p: { gap: "md", align: "center", shrink: 0 },
                    c: [
                      {
                        id: `${sid}.file`,
                        k: "text",
                        p: {
                          role: "kurogo.file",
                          truncate: "middle",
                          spans: makeSuiteFileSpans(info.suite.file)
                        }
                      },
                      {
                        id: `${sid}.counts`,
                        k: "text",
                        p: { role: "kurogo.counts", spans: makeSuiteCountSpans(info.suite) }
                      },
                      {
                        id: `${sid}.dur`,
                        k: "text",
                        p: {
                          role: "kurogo.dur",
                          spans: info.suite.durationMs > 0
                            ? [{
                              t: formatDuration(info.suite.durationMs),
                              s: durationSpanStyle(info.suite.durationMs, slowThresholdMs, info.suite.failed > 0)
                            }]
                            : []
                        }
                      }
                    ]
                  }
                ]
              }
              ops.push([
                "add",
                sid,
                "results",
                null,
                {
                  id: sid,
                  k: "section",
                  p: {
                    key: sid,
                    role: "kurogo.suite",
                    ...(suiteTone !== undefined ? { tone: suiteTone } : {}),
                    head: `${sid}.head`,
                    collapsible: true,
                    collapsed: !info.suite.expanded
                  },
                  c: childNode !== undefined ? [suiteHead, childNode] : [suiteHead]
                }
              ])
            } else {
              const sid = info.suite.id
              const nextTone = makeSuiteTone(info.suite)
              ops.push(
                [
                  "set",
                  `${sid}.head`,
                  {
                    ...(info.fileAddedNow && info.suite.file !== undefined
                      ? { href: info.suite.file.href, title: info.suite.file.displayPath }
                      : {}),
                    hovercard: makeSuiteHovercard(info.suite)
                  }
                ],
                ["set", `${sid}.ic`, makeSuiteIconProps(info.suite)],
                ["set", `${sid}.name`, { spans: makeSuiteNameSpans(info.suite) }],
                ...(info.fileAddedNow
                  ? [["set", `${sid}.file`, { spans: makeSuiteFileSpans(info.suite.file) }] as TspOp]
                  : []),
                ["set", `${sid}.counts`, { spans: makeSuiteCountSpans(info.suite) }],
                [
                  "set",
                  `${sid}.dur`,
                  {
                    spans: info.suite.durationMs > 0
                      ? [{
                        t: formatDuration(info.suite.durationMs),
                        s: durationSpanStyle(info.suite.durationMs, slowThresholdMs, info.suite.failed > 0)
                      }]
                      : []
                  }
                ]
              )
              if (nextTone !== info.prevTone && nextTone !== undefined) {
                ops.push(["set", sid, { tone: nextTone }])
              }
              if (info.expandNow) {
                ops.push(["set", sid, { collapsed: false }])
              }
              if (childNode !== undefined) {
                ops.push(["add", info.rowId, sid, null, childNode])
              }
            }

            yield* sendFrame(ops)
            return
          }
          case "RunFinished": {
            const rep = event.report
            yield* ensureOpened(rep.total)
            const snap = yield* Ref.get(stateRef)
            const runnerErrors = rep.preRunFailures.length + rep.teardownFailures.length
            const hasErrors = rep.failed + rep.blocked + runnerErrors > 0
            const suiteCount = snap.suites.size
            const failedSuites = countFailedSuites(snap.suites)
            const totalAssertions = rep.results.reduce((acc, r) => acc + r.assertionCount, 0)

            const metaParts: Array<string> = []
            if (rep.total > 0) metaParts.push(plural(rep.total, "test"))
            if (suiteCount > 0) metaParts.push(plural(suiteCount, "suite"))
            if (snap.workers > 1) metaParts.push(plural(snap.workers, "worker"))
            const finalSeed = rep.seed ?? snap.seed
            if (finalSeed !== undefined) metaParts.push(`seed ${finalSeed}`)

            const markTone = hasErrors ? "error" : rep.total === 0 ? "muted" : "success"
            const ops: Array<TspOp> = [
              ["del", "hdr.spin"],
              ["set", "hdr.title", { spans: makeHeaderTitleSpans(title, metaParts.join(" · "), markTone) }],
              [
                "set",
                "hdr.status",
                {
                  text: hasErrors ? "failed" : rep.total === 0 ? "empty" : "passed",
                  tone: hasErrors ? "error" : rep.total === 0 ? "muted" : "success"
                }
              ],
              ["del", "hdr.time"],
              ...(rep.flaky > 0 && !hasErrors
                ? [[
                  "add",
                  "hdr.flaky",
                  "hdr.end",
                  null,
                  { id: "hdr.flaky", k: "badge", p: { text: `${rep.flaky} flaky`, tone: "warning" } }
                ] as TspOp]
                : []),
              [
                "add",
                "hdr.time",
                "hdr.end",
                null,
                {
                  id: "hdr.time",
                  k: "text",
                  p: {
                    spans: [{ t: formatDuration(rep.durationMs), s: "strong mono" }]
                  }
                }
              ],
              [
                "set",
                "stats",
                {
                  items: makeStatsItems({
                    counts: rep,
                    total: rep.total,
                    plannedSuites: snap.plannedSuites,
                    suiteCount,
                    failedSuites,
                    activeCount: 0,
                    workers: snap.workers,
                    assertions: totalAssertions,
                    runnerErrors,
                    finished: true,
                    durationMs: rep.durationMs
                  })
                }
              ],
              ["set", "bar", makeMeterProps(rep, rep.total)]
            ]

            if (snap.liveCreated) {
              ops.push(["del", "live"])
            }

            for (const pre of rep.preRunFailures) {
              const id = yield* nextId("pre")
              ops.push(["add", id, "errors", null, buildFailureCard(id, `Pre-run error: ${pre._tag}`, pre, cwd)])
            }
            for (const td of rep.teardownFailures) {
              const id = yield* nextId("td")
              ops.push(["add", id, "errors", null, buildFailureCard(id, `Teardown error: ${td._tag}`, td, cwd)])
            }
            if (rep.total === 0 && rep.preRunFailures.length === 0) {
              const id = yield* nextId("empty")
              ops.push([
                "add",
                id,
                "results",
                null,
                {
                  id,
                  k: "empty",
                  p: {
                    variant: "inline",
                    frame: true,
                    icon: "search",
                    title: "No tests matched",
                    text: "Adjust your filter or tags and run again."
                  }
                }
              ])
            }

            // Quiet footer summary rule anchoring the flow surface.
            if (rep.total > 0 || runnerErrors > 0) {
              const footSpans: Array<TspSpan> = []
              const pushFoot = (t: string, s: string) => {
                if (footSpans.length > 0) footSpans.push({ t: " · ", s: "dim" })
                footSpans.push({ t, s })
              }
              if (rep.passed > 0) pushFoot(`${rep.passed} passed`, "success mono")
              if (rep.flaky > 0) pushFoot(`${rep.flaky} flaky`, "warning mono")
              if (rep.failed > 0) pushFoot(`${rep.failed} failed`, "error mono")
              if (rep.blocked > 0) pushFoot(`${rep.blocked} blocked`, "warning mono")
              if (rep.skipped > 0) pushFoot(`${rep.skipped} skipped`, "muted mono")
              if (runnerErrors > 0) pushFoot(plural(runnerErrors, "runner error"), "error mono")
              if (totalAssertions > 0) pushFoot(plural(totalAssertions, "assertion"), "dim mono")
              if (
                snap.slowest !== undefined &&
                rep.total > 1 &&
                snap.slowest.durationMs >= Math.min(250, slowThresholdMs)
              ) {
                pushFoot(
                  `slowest: ${snap.slowest.name} (${formatDuration(snap.slowest.durationMs)})`,
                  "dim"
                )
              }

              ops.push([
                "add",
                "foot",
                "root",
                null,
                {
                  id: "foot",
                  k: "rule",
                  p: {
                    variant: "note",
                    role: "kurogo.foot",
                    icon: hasErrors ? "x-circle" : "check",
                    tone: hasErrors ? "error" : rep.flaky > 0 ? "warning" : "success",
                    label: footSpans,
                    time: formatDuration(rep.durationMs)
                  }
                }
              ])
            }

            // Mark top-level suite sections settled so Tern can manage retention cleanly.
            for (const suite of snap.suites.values()) {
              ops.push(["settle", suite.id])
            }

            yield* sendFrame(ops)
            yield* writeMessages(encodeClose(surfaceId, keep, { apcLimit, chunkId: "close" }))
            return
          }
          default:
            return
        }
      })

      return Reporter.TestReporter.of({ onEvent })
    })
  )

  return options?.programStatus === false
    ? tspLayer
    : Reporter.composite(tspLayer, Reporter.programStatus({ app: title, write }))
}

/**
 * Uses {@link layer} when running inside a Tern pane (according to
 * {@link isAvailable}), and otherwise falls back to `options.fallback`
 * (defaulting to {@link Reporter.terminal}).
 *
 * @stability experimental
 * @category reporters
 * @since 0.4.0
 */
export const auto = (
  options?: TernReporterOptions | undefined
): Layer.Layer<Reporter.TestReporter> =>
  Layer.unwrap(
    Effect.sync(() =>
      isAvailable()
        ? layer(options)
        : (options?.fallback ?? Reporter.terminal)
    )
  )
