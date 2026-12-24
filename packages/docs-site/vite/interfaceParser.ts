export type InterfaceMemberKind = "method" | "property" | "call" | "construct" | "index"

export interface ParsedInterfaceMember {
  readonly name: string
  readonly kind: InterfaceMemberKind
  readonly optional: boolean
  readonly readonly: boolean
  readonly deprecated: boolean
  readonly since: string | null
  readonly jsdoc: string | null
  /** Clean member signature for card rendering (e.g. `foo(a: string): void` or `readonly bar: number`). */
  readonly signature: string
  /** Dedented type expression for property members (e.g. `string | undefined`). */
  readonly typeSignature: string | null
  /** 0-based line offset of the member declaration relative to the interface declaration start. */
  readonly lineOffset: number
  /** True for computed symbol/brand properties like `[TypeId]`. */
  readonly isComputed: boolean
}

export interface ParsedInterface {
  readonly name: string
  /** Concise interface declaration header without the `{ ... }` body. */
  readonly header: string
  readonly members: ReadonlyArray<ParsedInterfaceMember>
  readonly hasMethods: boolean
  readonly hasDocumentedMembers: boolean
}

type TokenKind = "jsdoc" | "comment" | "string" | "arrow" | "ident" | "number" | "punct" | "newline"

interface Token {
  readonly kind: TokenKind
  readonly text: string
  readonly start: number
  readonly end: number
  readonly line: number
}

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch)
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch)
const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9"

const tokenizeTs = (source: string): Array<Token> => {
  const tokens: Array<Token> = []
  const len = source.length
  let i = 0
  let line = 0

  const step = (index: number, count = 1): number => {
    let next = index
    for (let k = 0; k < count; k++) {
      if (source[next] === "\n") line++
      next++
    }
    return next
  }

  while (i < len) {
    const ch = source[i]

    if (ch === "\n") {
      tokens.push({ kind: "newline", text: "\n", start: i, end: i + 1, line })
      i++
      line++
      continue
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      i++
      continue
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      const start = i
      const startLine = line
      i += 2
      while (i < len && source[i] !== "\n") i++
      tokens.push({ kind: "comment", text: source.slice(start, i), start, end: i, line: startLine })
      continue
    }

    // Block comment or JSDoc comment
    if (ch === "/" && source[i + 1] === "*") {
      const start = i
      const startLine = line
      const isJsDoc = source[i + 2] === "*" && source[i + 3] !== "/"
      i = step(i, 2)
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        i = step(i, 1)
      }
      if (i < len) i = step(i, 2)
      tokens.push({
        kind: isJsDoc ? "jsdoc" : "comment",
        text: source.slice(start, i),
        start,
        end: i,
        line: startLine
      })
      continue
    }

    // Single or double quoted string
    if (ch === "\"" || ch === "'") {
      const quote = ch
      const start = i
      const startLine = line
      i = step(i, 1)
      while (i < len && source[i] !== quote) {
        if (source[i] === "\\") {
          i = step(i, Math.min(2, len - i))
        } else {
          i = step(i, 1)
        }
      }
      if (i < len) i = step(i, 1)
      tokens.push({ kind: "string", text: source.slice(start, i), start, end: i, line: startLine })
      continue
    }

    // Template literal string (with nested ${...} support)
    if (ch === "`") {
      const start = i
      const startLine = line
      i = step(i, 1)
      let exprDepth = 0
      while (i < len) {
        if (source[i] === "\\") {
          i = step(i, Math.min(2, len - i))
          continue
        }
        if (exprDepth === 0) {
          if (source[i] === "`") {
            i = step(i, 1)
            break
          }
          if (source[i] === "$" && source[i + 1] === "{") {
            exprDepth = 1
            i = step(i, 2)
            continue
          }
          i = step(i, 1)
        } else {
          if (source[i] === "{") {
            exprDepth++
            i = step(i, 1)
          } else if (source[i] === "}") {
            exprDepth--
            i = step(i, 1)
          } else if (source[i] === "\"" || source[i] === "'") {
            const q = source[i]
            i = step(i, 1)
            while (i < len && source[i] !== q) {
              if (source[i] === "\\") i = step(i, Math.min(2, len - i))
              else i = step(i, 1)
            }
            if (i < len) i = step(i, 1)
          } else {
            i = step(i, 1)
          }
        }
      }
      tokens.push({ kind: "string", text: source.slice(start, i), start, end: i, line: startLine })
      continue
    }

    // Fat arrow
    if (ch === "=" && source[i + 1] === ">") {
      tokens.push({ kind: "arrow", text: "=>", start: i, end: i + 2, line })
      i += 2
      continue
    }

    // Spread/rest `...`
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      tokens.push({ kind: "punct", text: "...", start: i, end: i + 3, line })
      i += 3
      continue
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const start = i
      const startLine = line
      i++
      while (i < len && isIdentPart(source[i])) i++
      tokens.push({ kind: "ident", text: source.slice(start, i), start, end: i, line: startLine })
      continue
    }

    // Numeric literal
    if (isDigit(ch)) {
      const start = i
      const startLine = line
      i++
      while (i < len && /[0-9A-Za-z_.]/.test(source[i])) i++
      tokens.push({ kind: "number", text: source.slice(start, i), start, end: i, line: startLine })
      continue
    }

    // Single punctuation character
    tokens.push({ kind: "punct", text: ch, start: i, end: i + 1, line })
    i++
  }

  return tokens
}

const CONTINUATION_AFTER = new Set([
  ":",
  "=>",
  "|",
  "&",
  "?",
  ",",
  "=",
  ".",
  "extends",
  "keyof",
  "typeof",
  "readonly",
  "unique",
  "infer",
  "is",
  "asserts",
  "new"
])

const CONTINUATION_BEFORE = new Set([
  "|",
  "&",
  "?",
  ":",
  "=>",
  ".",
  "extends",
  "is"
])

const isTokenSignificant = (tok: Token): boolean =>
  tok.kind !== "newline" && tok.kind !== "comment" && tok.kind !== "jsdoc"

interface RawMemberChunk {
  readonly jsdoc: string | null
  readonly startIdx: number
  readonly lastSigIdx: number
}

const peekNextNonNewline = (tokens: ReadonlyArray<Token>, from: number, endIdx: number): Token | null => {
  for (let i = from; i < endIdx; i++) {
    if (tokens[i].kind !== "newline") return tokens[i]
  }
  return null
}

const splitTypeMembers = (
  tokens: ReadonlyArray<Token>,
  startIdx: number,
  endIdx: number
): Array<RawMemberChunk> => {
  const chunks: Array<RawMemberChunk> = []
  let pendingJsdoc: string | null = null
  let memberStartIdx: number | null = null
  let memberLastSigIdx: number | null = null
  let paren = 0
  let bracket = 0
  let brace = 0
  let angle = 0
  let seenColonAtZero = false
  let seenCloseParenAtZero = false

  const flush = (): void => {
    if (memberStartIdx !== null && memberLastSigIdx !== null) {
      chunks.push({
        jsdoc: pendingJsdoc,
        startIdx: memberStartIdx,
        lastSigIdx: memberLastSigIdx
      })
    }
    pendingJsdoc = null
    memberStartIdx = null
    memberLastSigIdx = null
    paren = 0
    bracket = 0
    brace = 0
    angle = 0
    seenColonAtZero = false
    seenCloseParenAtZero = false
  }

  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]
    const atZero = paren === 0 && bracket === 0 && brace === 0 && angle === 0

    if (atZero) {
      if (tok.kind === "jsdoc") {
        if (memberStartIdx !== null && (seenColonAtZero || seenCloseParenAtZero)) {
          flush()
        }
        if (memberStartIdx === null) {
          pendingJsdoc = tok.text
        }
        continue
      }

      if (tok.kind === "comment") {
        continue
      }

      if (tok.kind === "punct" && (tok.text === ";" || tok.text === ",")) {
        if (memberStartIdx !== null) {
          flush()
        } else {
          pendingJsdoc = null
        }
        continue
      }

      if (tok.kind === "newline") {
        if (memberStartIdx !== null && memberLastSigIdx !== null) {
          const prev = tokens[memberLastSigIdx]
          const next = peekNextNonNewline(tokens, i + 1, endIdx)
          if (!seenColonAtZero) {
            if (
              seenCloseParenAtZero &&
              (next === null || (next.text !== ":" && next.kind !== "arrow"))
            ) {
              flush()
            }
          } else {
            const prevContinues = CONTINUATION_AFTER.has(prev.text)
            const nextEndsImmediately = next === null || next.kind === "jsdoc" || next.kind === "comment"
            const nextContinues = !nextEndsImmediately && CONTINUATION_BEFORE.has(next.text)
            if (!prevContinues && !nextContinues) {
              flush()
            }
          }
        }
        continue
      }
    } else if (tok.kind === "newline" || tok.kind === "comment" || tok.kind === "jsdoc") {
      continue
    }

    if (memberStartIdx === null) {
      memberStartIdx = i
    }

    if (tok.kind === "punct") {
      switch (tok.text) {
        case "(":
          paren++
          break
        case ")":
          if (paren > 0) paren--
          if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
            seenCloseParenAtZero = true
          }
          break
        case "[":
          bracket++
          break
        case "]":
          if (bracket > 0) bracket--
          break
        case "{":
          brace++
          break
        case "}":
          if (brace > 0) brace--
          break
        case "<":
          angle++
          break
        case ">":
          if (angle > 0) angle--
          break
        case ":":
          if (atZero) seenColonAtZero = true
          break
      }
    }

    memberLastSigIdx = i
  }

  if (memberStartIdx !== null) {
    flush()
  }

  return chunks
}

const getLineIndent = (source: string, offset: number): number => {
  const lineStart = source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1
  let indent = 0
  while (lineStart + indent < offset && (source[lineStart + indent] === " " || source[lineStart + indent] === "\t")) {
    indent++
  }
  return indent
}

const dedentSnippet = (source: string, start: number, end: number): string => {
  const baseIndent = getLineIndent(source, start)
  const raw = source.slice(start, end)
  if (baseIndent === 0 || !raw.includes("\n")) {
    return raw.trim()
  }
  const lines = raw.split("\n")
  const dedented = lines.map((line, idx) => {
    if (idx === 0) return line.trimStart()
    if (line.trim() === "") return ""
    let strip = 0
    while (strip < baseIndent && strip < line.length && line[strip] === " ") {
      strip++
    }
    return line.slice(strip)
  })
  return dedented.join("\n").trimEnd()
}

const dedentTypeExpression = (source: string, typeStart: number, typeEnd: number, memberStart: number): string => {
  const raw = source.slice(typeStart, typeEnd).trim()
  if (!raw.includes("\n")) return raw

  const memberIndent = getLineIndent(source, memberStart)
  const firstLineHasNewlineBefore = source.slice(memberStart, typeStart).includes("\n")
  const lines = raw.split("\n")

  if (firstLineHasNewlineBefore) {
    // Type started on its own line below `prop:` (e.g. `| { ... }\n  | undefined`).
    // Strip the minimum indentation across all non-empty lines.
    const firstIndent = getLineIndent(source, typeStart)
    let minIndent = firstIndent
    for (let idx = 1; idx < lines.length; idx++) {
      const l = lines[idx]
      if (l.trim() === "") continue
      let lead = 0
      while (lead < l.length && l[lead] === " ") lead++
      if (lead < minIndent) minIndent = lead
    }
    return lines
      .map((l, idx) => {
        if (idx === 0) return l.trimStart()
        if (l.trim() === "") return ""
        return l.slice(Math.min(minIndent, l.length))
      })
      .join("\n")
      .trimEnd()
  }

  return lines
    .map((l, idx) => {
      if (idx === 0) return l.trimStart()
      if (l.trim() === "") return ""
      let strip = 0
      while (strip < memberIndent && strip < l.length && l[strip] === " ") strip++
      return l.slice(strip)
    })
    .join("\n")
    .trimEnd()
}

const significantIndices = (tokens: ReadonlyArray<Token>, startIdx: number, endIdx: number): Array<number> => {
  const out: Array<number> = []
  for (let i = startIdx; i <= endIdx; i++) {
    if (isTokenSignificant(tokens[i])) out.push(i)
  }
  return out
}

const findMatchingClose = (
  tokens: ReadonlyArray<Token>,
  sig: ReadonlyArray<number>,
  openPos: number,
  openChar: string,
  closeChar: string
): number => {
  let depth = 0
  for (let p = openPos; p < sig.length; p++) {
    const tok = tokens[sig[p]]
    if (tok.kind === "punct") {
      if (tok.text === openChar) depth++
      else if (tok.text === closeChar) {
        depth--
        if (depth === 0) return p
      }
    }
  }
  return -1
}

/**
 * Checks whether a property type token slice is a pure function type (optionally parenthesized),
 * e.g. `(a: string) => void` or `<T>(a: T) => Effect.Effect<T>`.
 * Returns the token index of the top-level `=>` and the unwrapped start/end token indices if so.
 */
const matchPureFunctionType = (
  tokens: ReadonlyArray<Token>,
  sig: ReadonlyArray<number>
): { readonly startPos: number; readonly endPos: number; readonly arrowPos: number } | null => {
  let startPos = 0
  let endPos = sig.length - 1

  // Strip balanced outer parentheses only when they wrap the ENTIRE type expression
  while (startPos < endPos) {
    const first = tokens[sig[startPos]]
    if (first.kind === "punct" && first.text === "(") {
      const close = findMatchingClose(tokens, sig, startPos, "(", ")")
      if (close === endPos) {
        startPos++
        endPos--
        continue
      }
    }
    break
  }

  let cursor = startPos
  if (cursor > endPos) return null

  // Optional leading type parameters `<...>`
  if (tokens[sig[cursor]].kind === "punct" && tokens[sig[cursor]].text === "<") {
    const closeAngle = findMatchingClose(tokens, sig, cursor, "<", ">")
    if (closeAngle === -1 || closeAngle >= endPos) return null
    cursor = closeAngle + 1
  }

  // Required parameter list `(...)`
  if (cursor > endPos || tokens[sig[cursor]].kind !== "punct" || tokens[sig[cursor]].text !== "(") {
    return null
  }
  const closeParen = findMatchingClose(tokens, sig, cursor, "(", ")")
  if (closeParen === -1 || closeParen >= endPos) return null

  const arrowPos = closeParen + 1
  if (arrowPos > endPos || tokens[sig[arrowPos]].kind !== "arrow") {
    return null
  }

  return { startPos, endPos, arrowPos }
}

const isCallSignatureStart = (tokens: ReadonlyArray<Token>, startIdx: number, lastSigIdx: number): boolean => {
  for (let i = startIdx; i <= lastSigIdx; i++) {
    const tok = tokens[i]
    if (!isTokenSignificant(tok)) continue
    return tok.kind === "punct" && (tok.text === "(" || tok.text === "<")
  }
  return false
}

const formatMethodFromArrowProperty = (
  source: string,
  name: string,
  memberStartOffset: number,
  tokens: ReadonlyArray<Token>,
  sig: ReadonlyArray<number>,
  match: { readonly startPos: number; readonly endPos: number; readonly arrowPos: number }
): string => {
  const fnStart = tokens[sig[match.startPos]].start
  const fnEnd = tokens[sig[match.endPos]].end
  const arrowTok = tokens[sig[match.arrowPos]]

  const beforeArrow = source.slice(fnStart, arrowTok.start).replace(/[ \t]+$/, "")
  const afterArrowRaw = source.slice(arrowTok.end, fnEnd)
  const afterArrow = afterArrowRaw.startsWith("\n") ? afterArrowRaw : afterArrowRaw.replace(/^[ \t]+/, "")
  const sep = afterArrow.startsWith("\n") ? ":" : ": "
  const combined = `${name}${beforeArrow}${sep}${afterArrow}`

  const memberIndent = getLineIndent(source, memberStartOffset)
  if (memberIndent === 0 || !combined.includes("\n")) {
    return combined
  }

  return combined
    .split("\n")
    .map((line, idx) => {
      if (idx === 0) return line
      if (line.trim() === "") return ""
      let strip = 0
      while (strip < memberIndent && strip < line.length && line[strip] === " ") strip++
      return line.slice(strip)
    })
    .join("\n")
    .trimEnd()
}

export interface ParsedJsDoc {
  readonly markdown: string
  readonly deprecated: boolean
  readonly since: string | null
}

/**
 * Strips `/** ... * /` delimiters and leading `*` prefixes from a JSDoc comment,
 * extracting `@deprecated` / `@since` metadata and returning clean Markdown text.
 */
export const parseMemberJsDoc = (rawJsDoc: string): ParsedJsDoc => {
  const inner = rawJsDoc.replace(/^\/\*\*/, "").replace(/\*\/$/, "")
  const rawLines = inner.split("\n")
  const cleanedLines = rawLines.map((line) => line.replace(/^\s*\*(?: ?)/, ""))

  while (cleanedLines.length > 0 && cleanedLines[0].trim() === "") cleanedLines.shift()
  while (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1].trim() === "") cleanedLines.pop()

  let deprecated = false
  let since: string | null = null
  const bodyLines: Array<string> = []
  const seeLines: Array<string> = []
  let inCodeFence = false

  for (const line of cleanedLines) {
    const trimmed = line.trim()
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence
      bodyLines.push(line)
      continue
    }

    if (!inCodeFence) {
      const deprecatedMatch = trimmed.match(/^@deprecated(?:\s+(.*))?$/)
      if (deprecatedMatch) {
        deprecated = true
        const reason = deprecatedMatch[1]?.trim()
        if (reason) {
          bodyLines.push("", `**Deprecated** — ${reason}`)
        }
        continue
      }

      const sinceMatch = trimmed.match(/^@since\s+(.+)$/)
      if (sinceMatch) {
        since = sinceMatch[1].trim()
        continue
      }

      const seeMatch = trimmed.match(/^@see\s+(.+)$/)
      if (seeMatch) {
        seeLines.push(seeMatch[1].trim())
        continue
      }

      const defaultMatch = trimmed.match(/^@(?:default|defaultValue)\s+(.+)$/)
      if (defaultMatch) {
        bodyLines.push("", `Default: ${defaultMatch[1].trim()}`)
        continue
      }
    }

    bodyLines.push(line)
  }

  if (seeLines.length > 0) {
    bodyLines.push("", "**See**", "", ...seeLines.map((item) => `- ${item}`))
  }

  return {
    markdown: bodyLines.join("\n").trim(),
    deprecated,
    since
  }
}

/**
 * Rewrites inline `{@link target}` / `{@link target | label}` / `{@link target label}` tags
 * outside fenced code blocks and inline code spans.
 */
export const resolveJsDocLinks = (
  markdown: string,
  resolveLink: (target: string, label: string) => string
): string => {
  const lines = markdown.split("\n")
  let inCodeFence = false
  const out = lines.map((line) => {
    if (line.trim().startsWith("```")) {
      inCodeFence = !inCodeFence
      return line
    }
    if (inCodeFence || !line.includes("{@link")) return line

    // Split by inline code spans so we don't rewrite `{@link ...}` inside backticks
    let result = ""
    let cursor = 0
    while (cursor < line.length) {
      if (line[cursor] === "`") {
        let ticks = 0
        while (cursor + ticks < line.length && line[cursor + ticks] === "`") ticks++
        const closeMarker = "`".repeat(ticks)
        const closeIdx = line.indexOf(closeMarker, cursor + ticks)
        if (closeIdx === -1) {
          result += line.slice(cursor)
          break
        }
        result += line.slice(cursor, closeIdx + ticks)
        cursor = closeIdx + ticks
        continue
      }

      const nextTick = line.indexOf("`", cursor)
      const segmentEnd = nextTick === -1 ? line.length : nextTick
      const segment = line.slice(cursor, segmentEnd)
      result += segment.replaceAll(/\{@link\s+([^}]+)\}/g, (_match, rawContent: string) => {
        const content = rawContent.trim()
        const pipeIdx = content.indexOf("|")
        if (pipeIdx !== -1) {
          const target = content.slice(0, pipeIdx).trim()
          const label = content.slice(pipeIdx + 1).trim() || target
          return resolveLink(target, label)
        }
        const spaceIdx = content.search(/\s/)
        if (spaceIdx !== -1) {
          const target = content.slice(0, spaceIdx).trim()
          const label = content.slice(spaceIdx + 1).trim() || target
          return resolveLink(target, label)
        }
        return resolveLink(content, content)
      })
      cursor = segmentEnd
    }
    return result
  })
  return out.join("\n")
}

const joinOverloadSignatures = (signatures: ReadonlyArray<string>): string => {
  const hasMultiline = signatures.some((sig) => sig.includes("\n"))
  return signatures.join(hasMultiline ? "\n\n" : "\n")
}

const parseRawMember = (
  source: string,
  interfaceName: string,
  tokens: ReadonlyArray<Token>,
  chunk: RawMemberChunk
): ParsedInterfaceMember | null => {
  const sig = significantIndices(tokens, chunk.startIdx, chunk.lastSigIdx)
  if (sig.length === 0) return null

  const firstTok = tokens[sig[0]]
  const lastTok = tokens[sig[sig.length - 1]]
  const lineOffset = firstTok.line
  const jsdocMeta = chunk.jsdoc !== null ? parseMemberJsDoc(chunk.jsdoc) : null
  const jsdoc = jsdocMeta && jsdocMeta.markdown !== "" ? jsdocMeta.markdown : null
  const deprecated = jsdocMeta?.deprecated ?? false
  const since = jsdocMeta?.since ?? null

  let pos = 0
  let isReadonly = false

  // Detect `readonly` modifier (only when followed by a member name or `[`)
  if (
    tokens[sig[pos]].kind === "ident" &&
    tokens[sig[pos]].text === "readonly" &&
    pos + 1 < sig.length &&
    tokens[sig[pos + 1]].text !== ":" &&
    tokens[sig[pos + 1]].text !== "?" &&
    tokens[sig[pos + 1]].text !== "(" &&
    tokens[sig[pos + 1]].text !== "<"
  ) {
    isReadonly = true
    pos++
  }

  const headTok = tokens[sig[pos]]

  // 1. Call signature: `(...): R` or `<T>(...): R`
  if (!isReadonly && headTok.kind === "punct" && (headTok.text === "(" || headTok.text === "<")) {
    return {
      name: `${interfaceName}(…)`,
      kind: "call",
      optional: false,
      readonly: false,
      deprecated,
      since,
      jsdoc,
      signature: dedentSnippet(source, firstTok.start, lastTok.end),
      typeSignature: null,
      lineOffset,
      isComputed: false
    }
  }

  // 2. Construct signature: `new (...): R` or `new <T>(...): R`
  if (
    !isReadonly &&
    headTok.kind === "ident" &&
    headTok.text === "new" &&
    pos + 1 < sig.length &&
    tokens[sig[pos + 1]].kind === "punct" &&
    (tokens[sig[pos + 1]].text === "(" || tokens[sig[pos + 1]].text === "<")
  ) {
    return {
      name: "new",
      kind: "construct",
      optional: false,
      readonly: false,
      deprecated,
      since,
      jsdoc,
      signature: dedentSnippet(source, firstTok.start, lastTok.end),
      typeSignature: null,
      lineOffset,
      isComputed: false
    }
  }

  // 3. Computed property or index signature: `[key: string]: T` or `[TypeId]: typeof TypeId`
  if (headTok.kind === "punct" && headTok.text === "[") {
    const closeBracket = findMatchingClose(tokens, sig, pos, "[", "]")
    if (closeBracket === -1) return null

    // Index signature contains a top-level `:` inside `[ ... ]`
    let isIndex = false
    let depth = 0
    for (let p = pos + 1; p < closeBracket; p++) {
      const t = tokens[sig[p]]
      if (t.kind === "punct") {
        if (t.text === "(" || t.text === "[" || t.text === "{" || t.text === "<") depth++
        else if (t.text === ")" || t.text === "]" || t.text === "}" || t.text === ">") depth--
        else if (t.text === ":" && depth === 0) {
          isIndex = true
          break
        }
      }
    }

    const bracketName = source.slice(headTok.start, tokens[sig[closeBracket]].end)
    if (isIndex) {
      return {
        name: bracketName,
        kind: "index",
        optional: false,
        readonly: isReadonly,
        deprecated,
        since,
        jsdoc,
        signature: dedentSnippet(source, firstTok.start, lastTok.end),
        typeSignature: null,
        lineOffset,
        isComputed: false
      }
    }

    const afterBracket = closeBracket + 1
    let optional = false
    let cur = afterBracket
    if (cur < sig.length && tokens[sig[cur]].kind === "punct" && tokens[sig[cur]].text === "?") {
      optional = true
      cur++
    }
    const isMethod = cur < sig.length && tokens[sig[cur]].kind === "punct" &&
      (tokens[sig[cur]].text === "(" || tokens[sig[cur]].text === "<")
    return {
      name: bracketName,
      kind: isMethod ? "method" : "property",
      optional,
      readonly: isReadonly,
      deprecated,
      since,
      jsdoc,
      signature: dedentSnippet(source, firstTok.start, lastTok.end),
      typeSignature: null,
      lineOffset,
      isComputed: true
    }
  }

  // 4. Named property or method
  if (headTok.kind !== "ident" && headTok.kind !== "string" && headTok.kind !== "number") {
    return null
  }

  const name = headTok.kind === "string" ? headTok.text.slice(1, -1) : headTok.text
  pos++

  let optional = false
  if (pos < sig.length && tokens[sig[pos]].kind === "punct" && tokens[sig[pos]].text === "?") {
    optional = true
    pos++
  }

  if (pos >= sig.length) return null

  const nextTok = tokens[sig[pos]]

  // 4a. Standard method signature: `foo<T>(...): R`
  if (nextTok.kind === "punct" && (nextTok.text === "(" || nextTok.text === "<")) {
    return {
      name,
      kind: "method",
      optional,
      readonly: isReadonly,
      deprecated,
      since,
      jsdoc,
      signature: dedentSnippet(source, firstTok.start, lastTok.end),
      typeSignature: null,
      lineOffset,
      isComputed: false
    }
  }

  // 4b. Property signature: `readonly foo?: Type`
  if (nextTok.kind === "punct" && nextTok.text === ":") {
    const typeSig = sig.slice(pos + 1)
    if (typeSig.length === 0) return null

    const typeStart = tokens[typeSig[0]].start
    const typeEnd = tokens[typeSig[typeSig.length - 1]].end

    if (!optional) {
      // Check for pure arrow function property: `readonly send: <M>(...) => ...`
      const fnMatch = matchPureFunctionType(tokens, typeSig)
      if (fnMatch !== null) {
        return {
          name,
          kind: "method",
          optional: false,
          readonly: isReadonly,
          deprecated,
          since,
          jsdoc,
          signature: formatMethodFromArrowProperty(source, name, firstTok.start, tokens, typeSig, fnMatch),
          typeSignature: null,
          lineOffset,
          isComputed: false
        }
      }

      // Check for pure overloaded callable object property: `readonly newPage: { (...): ...; (...): ... }`
      const firstTypeTok = tokens[typeSig[0]]
      if (firstTypeTok.kind === "punct" && firstTypeTok.text === "{") {
        const closeBracePos = findMatchingClose(tokens, typeSig, 0, "{", "}")
        if (closeBracePos === typeSig.length - 1) {
          const innerOpenIdx = typeSig[0] + 1
          const innerCloseIdx = typeSig[closeBracePos]
          const innerChunks = splitTypeMembers(tokens, innerOpenIdx, innerCloseIdx)
          if (
            innerChunks.length > 0 &&
            innerChunks.every((c) => isCallSignatureStart(tokens, c.startIdx, c.lastSigIdx))
          ) {
            const overloadSigs = innerChunks.map((c) => {
              const callStart = tokens[c.startIdx].start
              const callEnd = tokens[c.lastSigIdx].end
              const dedentedCall = dedentSnippet(source, callStart, callEnd)
              const prefix = c.jsdoc !== null ? `${c.jsdoc.replaceAll(/^\s+/gm, "")}\n` : ""
              return `${prefix}${name}${dedentedCall}`
            })
            return {
              name,
              kind: "method",
              optional: false,
              readonly: isReadonly,
              deprecated,
              since,
              jsdoc,
              signature: joinOverloadSignatures(overloadSigs),
              typeSignature: null,
              lineOffset,
              isComputed: false
            }
          }
        }
      }
    }

    return {
      name,
      kind: "property",
      optional,
      readonly: isReadonly,
      deprecated,
      since,
      jsdoc,
      signature: dedentSnippet(source, firstTok.start, lastTok.end),
      typeSignature: dedentTypeExpression(source, typeStart, typeEnd, firstTok.start),
      lineOffset,
      isComputed: false
    }
  }

  return null
}

/**
 * Parses a TypeScript `export interface ... { ... }` declaration into its concise header
 * and structured members (properties, methods, merged overloads, call signatures, and JSDocs).
 *
 * Returns `null` if the input is not an interface declaration.
 */
export const parseInterfaceSignature = (source: string): ParsedInterface | null => {
  const tokens = tokenizeTs(source)
  const sig: Array<number> = []
  for (let i = 0; i < tokens.length; i++) {
    if (isTokenSignificant(tokens[i])) sig.push(i)
  }
  if (sig.length < 4) return null

  let pos = 0
  if (tokens[sig[pos]].kind === "ident" && tokens[sig[pos]].text === "export") pos++
  if (pos < sig.length && tokens[sig[pos]].kind === "ident" && tokens[sig[pos]].text === "declare") pos++
  if (pos >= sig.length || tokens[sig[pos]].kind !== "ident" || tokens[sig[pos]].text !== "interface") {
    return null
  }
  const declStartOffset = tokens[sig[0]].start
  pos++

  if (pos >= sig.length || tokens[sig[pos]].kind !== "ident") return null
  const name = tokens[sig[pos]].text
  pos++

  // Find opening `{` of interface body at depth 0
  let angle = 0
  let paren = 0
  let bracket = 0
  let bodyOpenPos = -1
  for (let p = pos; p < sig.length; p++) {
    const tok = tokens[sig[p]]
    if (tok.kind === "punct") {
      if (tok.text === "<") angle++
      else if (tok.text === ">" && angle > 0) angle--
      else if (tok.text === "(") paren++
      else if (tok.text === ")" && paren > 0) paren--
      else if (tok.text === "[") bracket++
      else if (tok.text === "]" && bracket > 0) bracket--
      else if (tok.text === "{" && angle === 0 && paren === 0 && bracket === 0) {
        bodyOpenPos = p
        break
      }
    }
  }

  if (bodyOpenPos === -1) return null

  const bodyClosePos = findMatchingClose(tokens, sig, bodyOpenPos, "{", "}")
  if (bodyClosePos === -1) return null

  const header = source.slice(declStartOffset, tokens[sig[bodyOpenPos]].start).trim()
  const rawChunks = splitTypeMembers(tokens, sig[bodyOpenPos] + 1, sig[bodyClosePos])

  const parsedMembers: Array<ParsedInterfaceMember> = []
  for (const chunk of rawChunks) {
    const parsed = parseRawMember(source, name, tokens, chunk)
    if (parsed !== null) {
      parsedMembers.push(parsed)
    }
  }

  // Merge overloaded methods / call signatures sharing the same name & kind
  const merged: Array<ParsedInterfaceMember> = []
  const mergeIndexByKey = new Map<string, number>()

  for (const member of parsedMembers) {
    if (member.kind === "method" || member.kind === "call" || member.kind === "construct") {
      const key = `${member.kind}:${member.name}`
      const existingIdx = mergeIndexByKey.get(key)
      if (existingIdx !== undefined) {
        const existing = merged[existingIdx]
        const combinedJsdoc = existing.jsdoc && member.jsdoc && existing.jsdoc !== member.jsdoc
          ? `${existing.jsdoc}\n\n${member.jsdoc}`
          : existing.jsdoc ?? member.jsdoc
        merged[existingIdx] = {
          ...existing,
          deprecated: existing.deprecated || member.deprecated,
          since: existing.since ?? member.since,
          jsdoc: combinedJsdoc,
          signature: joinOverloadSignatures([existing.signature, member.signature])
        }
        continue
      }
      mergeIndexByKey.set(key, merged.length)
    }
    merged.push(member)
  }

  const publicMembers = merged.filter((m) => !m.isComputed)
  const hasMethods = publicMembers.some((m) => m.kind === "method" || m.kind === "call" || m.kind === "construct")
  const hasDocumentedMembers = publicMembers.some((m) => m.jsdoc !== null)

  return {
    name,
    header,
    members: merged,
    hasMethods,
    hasDocumentedMembers
  }
}
