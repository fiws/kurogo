type InterfaceMemberKind = "method" | "property" | "call" | "construct" | "index"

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

interface ParsedJsDoc {
  readonly markdown: string
  readonly deprecated: boolean
  readonly since: string | null
}

/**
 * Strips `/** ... * /` delimiters and leading `*` prefixes from a JSDoc comment,
 * extracting `@deprecated` / `@since` metadata and returning clean Markdown text.
 */
const parseMemberJsDoc = (rawJsDoc: string): ParsedJsDoc => {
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

const SCHEMA_PRIMITIVE_TYPES: Readonly<Record<string, string>> = {
  String: "string",
  NonEmptyString: "string",
  Trim: "string",
  Number: "number",
  Int: "number",
  Finite: "number",
  NonNegativeInt: "number",
  Positive: "number",
  Boolean: "boolean",
  BigInt: "bigint",
  Symbol: "symbol",
  Void: "void",
  Undefined: "undefined",
  Null: "null",
  Never: "never",
  Unknown: "unknown",
  Any: "any",
  Defect: "unknown",
  Object: "object",
  Uint8Array: "Uint8Array",
  Date: "Date",
  DateValid: "Date",
  Duration: "Duration.Duration"
}

const splitCommaRanges = (
  tokens: ReadonlyArray<Token>,
  sig: ReadonlyArray<number>,
  startPos: number,
  endPos: number,
  trackAngles = false
): Array<readonly [start: number, end: number]> => {
  const ranges: Array<readonly [start: number, end: number]> = []
  let curStart = startPos
  let paren = 0
  let bracket = 0
  let brace = 0
  let angle = 0

  for (let p = startPos; p <= endPos; p++) {
    const tok = tokens[sig[p]]
    if (tok.kind === "punct") {
      if (tok.text === "(") paren++
      else if (tok.text === ")" && paren > 0) paren--
      else if (tok.text === "[") bracket++
      else if (tok.text === "]" && bracket > 0) bracket--
      else if (tok.text === "{") brace++
      else if (tok.text === "}" && brace > 0) brace--
      else if (trackAngles && tok.text === "<") angle++
      else if (trackAngles && tok.text === ">" && angle > 0) angle--
      else if (tok.text === "," && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
        if (curStart <= p - 1) {
          ranges.push([curStart, p - 1])
        }
        curStart = p + 1
      }
    }
  }
  if (curStart <= endPos) {
    ranges.push([curStart, endPos])
  }
  return ranges
}

interface RawObjectField {
  readonly name: string
  readonly jsdoc: string | null
  readonly lineOffset: number
  readonly valueStartIdx: number
  readonly valueEndIdx: number
}

const splitObjectLiteralFields = (
  tokens: ReadonlyArray<Token>,
  openBraceIdx: number,
  closeBraceIdx: number
): Array<RawObjectField> => {
  const fields: Array<RawObjectField> = []
  let pendingJsdoc: string | null = null
  let entryStart: number | null = null
  let entryLastSig: number | null = null
  let paren = 0
  let bracket = 0
  let brace = 0

  const flush = (): void => {
    if (entryStart !== null && entryLastSig !== null) {
      const sig = significantIndices(tokens, entryStart, entryLastSig)
      if (sig.length >= 3) {
        const keyTok = tokens[sig[0]]
        const colonTok = tokens[sig[1]]
        if (
          (keyTok.kind === "ident" || keyTok.kind === "string" || keyTok.kind === "number") &&
          colonTok.kind === "punct" &&
          colonTok.text === ":"
        ) {
          const name = keyTok.kind === "string" ? keyTok.text.slice(1, -1) : keyTok.text
          fields.push({
            name,
            jsdoc: pendingJsdoc,
            lineOffset: keyTok.line,
            valueStartIdx: sig[2],
            valueEndIdx: sig[sig.length - 1]
          })
        }
      }
    }
    pendingJsdoc = null
    entryStart = null
    entryLastSig = null
    paren = 0
    bracket = 0
    brace = 0
  }

  for (let i = openBraceIdx + 1; i < closeBraceIdx; i++) {
    const tok = tokens[i]
    const atZero = paren === 0 && bracket === 0 && brace === 0

    if (atZero) {
      if (tok.kind === "jsdoc") {
        if (entryStart === null) {
          pendingJsdoc = tok.text
        }
        continue
      }
      if (tok.kind === "comment" || tok.kind === "newline") {
        continue
      }
      if (tok.kind === "punct" && tok.text === ",") {
        flush()
        continue
      }
    } else if (tok.kind === "jsdoc" || tok.kind === "comment" || tok.kind === "newline") {
      continue
    }

    if (entryStart === null) entryStart = i

    if (tok.kind === "punct") {
      if (tok.text === "(") paren++
      else if (tok.text === ")" && paren > 0) paren--
      else if (tok.text === "[") bracket++
      else if (tok.text === "]" && bracket > 0) bracket--
      else if (tok.text === "{") brace++
      else if (tok.text === "}" && brace > 0) brace--
    }

    entryLastSig = i
  }

  if (entryStart !== null) flush()
  return fields
}

interface ParsedSchemaType {
  readonly type: string
  readonly optional: boolean
}

const stripBalancedParens = (
  tokens: ReadonlyArray<Token>,
  sig: ReadonlyArray<number>,
  startPos: number,
  endPos: number
): readonly [number, number] => {
  let s = startPos
  let e = endPos
  while (s < e) {
    const first = tokens[sig[s]]
    if (first.kind === "punct" && first.text === "(") {
      const close = findMatchingClose(tokens, sig, s, "(", ")")
      if (close === e) {
        s++
        e--
        continue
      }
    }
    break
  }
  return [s, e]
}

const parseSchemaExpr = (
  source: string,
  tokens: ReadonlyArray<Token>,
  sig: ReadonlyArray<number>,
  rawStartPos: number,
  rawEndPos: number
): ParsedSchemaType => {
  const [startPos, endPos] = stripBalancedParens(tokens, sig, rawStartPos, rawEndPos)
  if (startPos > endPos) return { type: "unknown", optional: false }

  // Strip top-level `.pipe(...)` chains, e.g. `Schema.OptionFromOptional(Schema.String).pipe(...)`
  let effectiveEnd = endPos
  while (effectiveEnd > startPos) {
    if (tokens[sig[effectiveEnd]].kind === "punct" && tokens[sig[effectiveEnd]].text === ")") {
      // Find matching `(` walking backwards
      let depth = 0
      let openParenPos = -1
      for (let p = effectiveEnd; p >= startPos; p--) {
        const t = tokens[sig[p]]
        if (t.kind === "punct") {
          if (t.text === ")") depth++
          else if (t.text === "(") {
            depth--
            if (depth === 0) {
              openParenPos = p
              break
            }
          }
        }
      }
      if (
        openParenPos >= startPos + 2 &&
        tokens[sig[openParenPos - 1]].kind === "ident" &&
        tokens[sig[openParenPos - 1]].text === "pipe" &&
        tokens[sig[openParenPos - 2]].kind === "punct" &&
        tokens[sig[openParenPos - 2]].text === "."
      ) {
        effectiveEnd = openParenPos - 3
        continue
      }
    }
    break
  }

  const [s, e] = stripBalancedParens(tokens, sig, startPos, effectiveEnd)
  if (s > e) return { type: "unknown", optional: false }

  // Check for `Schema.<Member>` or `Schema.<Member>(...)`
  if (
    s + 2 <= e &&
    tokens[sig[s]].kind === "ident" &&
    tokens[sig[s]].text === "Schema" &&
    tokens[sig[s + 1]].kind === "punct" &&
    tokens[sig[s + 1]].text === "." &&
    tokens[sig[s + 2]].kind === "ident"
  ) {
    const memberName = tokens[sig[s + 2]].text

    // Constant schema: `Schema.String`, `Schema.Int`, etc.
    if (s + 2 === e) {
      const prim = SCHEMA_PRIMITIVE_TYPES[memberName]
      if (prim !== undefined) {
        return { type: prim, optional: false }
      }
    }

    // Call schema: `Schema.<fn>(...)` (allowing optional `<...>` type arguments before `(`)
    let callOpenPos = s + 3
    if (
      callOpenPos <= e &&
      tokens[sig[callOpenPos]].kind === "punct" &&
      tokens[sig[callOpenPos]].text === "<"
    ) {
      const closeAngle = findMatchingClose(tokens, sig, callOpenPos, "<", ">")
      if (closeAngle !== -1) callOpenPos = closeAngle + 1
    }

    if (
      callOpenPos <= e &&
      tokens[sig[callOpenPos]].kind === "punct" &&
      tokens[sig[callOpenPos]].text === "(" &&
      findMatchingClose(tokens, sig, callOpenPos, "(", ")") === e
    ) {
      const args = splitCommaRanges(tokens, sig, callOpenPos + 1, e - 1)

      if (memberName === "Defect") {
        return { type: "unknown", optional: false }
      }

      if ((memberName === "optional" || memberName === "optionalKey") && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        return { type: inner.type, optional: true }
      }

      if (memberName === "optionalWith" && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        const optsSlice = args.length >= 2
          ? source.slice(tokens[sig[args[1][0]]].start, tokens[sig[args[1][1]]].end)
          : ""
        if (/\bas\s*:\s*["']Option["']/.test(optsSlice)) {
          return { type: `Option.Option<${inner.type}>`, optional: false }
        }
        return { type: inner.type, optional: true }
      }

      if (
        (memberName === "OptionFromOptional" ||
          memberName === "OptionFromOptionalKey" ||
          memberName === "Option") &&
        args.length >= 1
      ) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        return { type: `Option.Option<${inner.type}>`, optional: false }
      }

      if (memberName === "NullOr" && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        return { type: `${inner.type} | null`, optional: false }
      }

      if (memberName === "UndefinedOr" && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        return { type: `${inner.type} | undefined`, optional: false }
      }

      if (memberName === "NullishOr" && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        return { type: `${inner.type} | null | undefined`, optional: false }
      }

      if (memberName === "tag" && args.length === 1) {
        return {
          type: source.slice(tokens[sig[args[0][0]]].start, tokens[sig[args[0][1]]].end).trim(),
          optional: false
        }
      }

      if (memberName === "Literal" && args.length >= 1) {
        const parts = args.map(([as, ae]) => source.slice(tokens[sig[as]].start, tokens[sig[ae]].end).trim())
        return { type: parts.join(" | "), optional: false }
      }

      if (memberName === "Literals" && args.length === 1) {
        const [as, ae] = args[0]
        if (
          tokens[sig[as]].kind === "punct" &&
          tokens[sig[as]].text === "[" &&
          findMatchingClose(tokens, sig, as, "[", "]") === ae
        ) {
          const items = splitCommaRanges(tokens, sig, as + 1, ae - 1)
          const parts = items.map(([is, ie]) => source.slice(tokens[sig[is]].start, tokens[sig[ie]].end).trim())
          return { type: parts.join(" | "), optional: false }
        }
      }

      if (memberName === "Union" && args.length >= 1) {
        const items = args.length === 1 &&
            tokens[sig[args[0][0]]].kind === "punct" &&
            tokens[sig[args[0][0]]].text === "[" &&
            findMatchingClose(tokens, sig, args[0][0], "[", "]") === args[0][1]
          ? splitCommaRanges(tokens, sig, args[0][0] + 1, args[0][1] - 1)
          : args
        const parts = items.map(([is, ie]) => parseSchemaExpr(source, tokens, sig, is, ie).type)
        return { type: parts.join(" | "), optional: false }
      }

      if ((memberName === "Array" || memberName === "NonEmptyArray") && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        return { type: `ReadonlyArray<${inner.type}>`, optional: false }
      }

      if (memberName === "Mutable" && args.length >= 1) {
        const inner = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1])
        if (inner.type.startsWith("ReadonlyArray<") && inner.type.endsWith(">")) {
          return { type: `Array<${inner.type.slice("ReadonlyArray<".length)}`, optional: false }
        }
        return inner
      }

      if (memberName === "Tuple" && args.length >= 1) {
        const items = args.length === 1 &&
            tokens[sig[args[0][0]]].kind === "punct" &&
            tokens[sig[args[0][0]]].text === "[" &&
            findMatchingClose(tokens, sig, args[0][0], "[", "]") === args[0][1]
          ? splitCommaRanges(tokens, sig, args[0][0] + 1, args[0][1] - 1)
          : args
        const parts = items.map(([is, ie]) => parseSchemaExpr(source, tokens, sig, is, ie).type)
        return { type: `readonly [${parts.join(", ")}]`, optional: false }
      }

      if (memberName === "Record" && args.length === 2) {
        const k = parseSchemaExpr(source, tokens, sig, args[0][0], args[0][1]).type
        const v = parseSchemaExpr(source, tokens, sig, args[1][0], args[1][1]).type
        return { type: `Record<${k}, ${v}>`, optional: false }
      }

      if (memberName === "Struct" && args.length === 1) {
        const [as, ae] = args[0]
        if (
          tokens[sig[as]].kind === "punct" &&
          tokens[sig[as]].text === "{" &&
          findMatchingClose(tokens, sig, as, "{", "}") === ae
        ) {
          const nested = splitObjectLiteralFields(tokens, sig[as], sig[ae])
          const rendered = nested.map((f) => {
            const valSig = significantIndices(tokens, f.valueStartIdx, f.valueEndIdx)
            const parsed = parseSchemaExpr(source, tokens, valSig, 0, valSig.length - 1)
            return `readonly ${f.name}${parsed.optional ? "?" : ""}: ${parsed.type}`
          })
          return { type: `{ ${rendered.join("; ")} }`, optional: false }
        }
      }
    }
  }

  return {
    type: dedentSnippet(source, tokens[sig[s]].start, tokens[sig[e]].end),
    optional: false
  }
}

const CLASS_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "override",
  "readonly",
  "static",
  "abstract",
  "declare",
  "async"
])

const findMatchingCloseRaw = (
  tokens: ReadonlyArray<Token>,
  openIdx: number,
  endIdx: number,
  openChar: string,
  closeChar: string
): number => {
  let depth = 0
  for (let i = openIdx; i <= endIdx; i++) {
    const tok = tokens[i]
    if (tok.kind === "punct") {
      if (tok.text === openChar) depth++
      else if (tok.text === closeChar) {
        depth--
        if (depth === 0) return i
      }
    }
  }
  return -1
}

const skipClassFieldTail = (tokens: ReadonlyArray<Token>, startIdx: number, endIdx: number): number => {
  let paren = 0
  let bracket = 0
  let brace = 0
  let angle = 0

  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]
    const atZero = paren === 0 && bracket === 0 && brace === 0 && angle === 0
    if (atZero) {
      if (tok.kind === "punct" && tok.text === ";") return i + 1
      if (tok.kind === "newline") {
        const next = peekNextNonNewline(tokens, i + 1, endIdx)
        if (next === null || next.kind === "jsdoc" || next.kind === "comment") {
          return i + 1
        }
        const prev = i > startIdx ? tokens[i - 1] : null
        const prevContinues = prev !== null && CONTINUATION_AFTER.has(prev.text)
        const nextContinues = CONTINUATION_BEFORE.has(next.text)
        if (!prevContinues && !nextContinues) {
          return i + 1
        }
      }
    }
    if (tok.kind === "punct") {
      if (tok.text === "(") paren++
      else if (tok.text === ")" && paren > 0) paren--
      else if (tok.text === "[") bracket++
      else if (tok.text === "]" && bracket > 0) bracket--
      else if (tok.text === "{") brace++
      else if (tok.text === "}" && brace > 0) brace--
      else if (tok.text === "<") angle++
      else if (tok.text === ">" && angle > 0) angle--
    }
  }
  return endIdx
}

const parseClassBodyMembers = (
  source: string,
  tokens: ReadonlyArray<Token>,
  openBraceIdx: number,
  closeBraceIdx: number,
  baseFieldTypes: ReadonlyMap<string, string>
): Array<ParsedInterfaceMember> => {
  const members: Array<ParsedInterfaceMember> = []
  let i = openBraceIdx + 1
  let pendingJsdoc: string | null = null

  while (i < closeBraceIdx) {
    const tok = tokens[i]
    if (tok.kind === "newline" || tok.kind === "comment") {
      i++
      continue
    }
    if (tok.kind === "jsdoc") {
      pendingJsdoc = tok.text
      i++
      continue
    }
    if (tok.kind === "punct" && tok.text === ";") {
      pendingJsdoc = null
      i++
      continue
    }

    const memberStartIdx = i
    const memberLine = tok.line
    const rawJsdoc = pendingJsdoc
    pendingJsdoc = null

    let isPrivate = false
    let isStatic = false
    let isReadonly = false

    while (i < closeBraceIdx && tokens[i].kind === "ident" && CLASS_MODIFIERS.has(tokens[i].text)) {
      const mod = tokens[i].text
      // Stop if this identifier is actually the member name (followed by `:`, `?`, `(`, `=`, `;`)
      const next = peekNextNonNewline(tokens, i + 1, closeBraceIdx)
      if (
        next === null ||
        (next.kind === "punct" &&
          (next.text === ":" || next.text === "?" || next.text === "(" || next.text === "=" || next.text === ";"))
      ) {
        break
      }
      if (mod === "private" || mod === "protected") isPrivate = true
      if (mod === "static") isStatic = true
      if (mod === "readonly") isReadonly = true
      i++
      while (i < closeBraceIdx && (tokens[i].kind === "newline" || tokens[i].kind === "comment")) i++
    }

    if (i >= closeBraceIdx) break

    let accessorKind: "get" | "set" | null = null
    if (tokens[i].kind === "ident" && (tokens[i].text === "get" || tokens[i].text === "set")) {
      const next = peekNextNonNewline(tokens, i + 1, closeBraceIdx)
      if (next !== null && (next.kind === "ident" || next.kind === "string" || next.text === "[")) {
        accessorKind = tokens[i].text as "get" | "set"
        i++
        while (i < closeBraceIdx && (tokens[i].kind === "newline" || tokens[i].kind === "comment")) i++
      }
    }

    if (i >= closeBraceIdx) break

    // Computed property/method `[Symbol]` — skip cleanly
    if (tokens[i].kind === "punct" && tokens[i].text === "[") {
      const closeBracket = findMatchingCloseRaw(tokens, i, closeBraceIdx - 1, "[", "]")
      if (closeBracket === -1) break
      let cursor = closeBracket + 1
      while (cursor < closeBraceIdx && (tokens[cursor].kind === "newline" || tokens[cursor].kind === "comment")) {
        cursor++
      }
      if (cursor < closeBraceIdx && tokens[cursor].kind === "punct" && tokens[cursor].text === "(") {
        const closeParen = findMatchingCloseRaw(tokens, cursor, closeBraceIdx - 1, "(", ")")
        if (closeParen !== -1) {
          let bodyIdx = closeParen + 1
          while (bodyIdx < closeBraceIdx && !(tokens[bodyIdx].kind === "punct" && tokens[bodyIdx].text === "{")) {
            bodyIdx++
          }
          if (bodyIdx < closeBraceIdx) {
            const closeBody = findMatchingCloseRaw(tokens, bodyIdx, closeBraceIdx - 1, "{", "}")
            i = closeBody !== -1 ? closeBody + 1 : closeBraceIdx
            continue
          }
        }
      }
      i = skipClassFieldTail(tokens, cursor, closeBraceIdx)
      continue
    }

    const nameTok = tokens[i]
    if (nameTok.kind !== "ident" && nameTok.kind !== "string") {
      i++
      continue
    }
    const name = nameTok.kind === "string" ? nameTok.text.slice(1, -1) : nameTok.text
    i++
    while (i < closeBraceIdx && (tokens[i].kind === "newline" || tokens[i].kind === "comment")) i++

    if (name === "constructor" || name.startsWith("#")) {
      isPrivate = true
    }

    const jsdocMeta = rawJsdoc !== null ? parseMemberJsDoc(rawJsdoc) : null
    const jsdoc = jsdocMeta && jsdocMeta.markdown !== "" ? jsdocMeta.markdown : null
    const deprecated = jsdocMeta?.deprecated ?? false
    const since = jsdocMeta?.since ?? null

    // Optional `?` or definite `!`
    let optional = false
    if (i < closeBraceIdx && tokens[i].kind === "punct" && (tokens[i].text === "?" || tokens[i].text === "!")) {
      if (tokens[i].text === "?") optional = true
      i++
      while (i < closeBraceIdx && (tokens[i].kind === "newline" || tokens[i].kind === "comment")) i++
    }

    // Getter / Setter / Method: `get foo(): Type { ... }` or `foo<T>(...): R { ... }`
    if (
      i < closeBraceIdx &&
      tokens[i].kind === "punct" &&
      (tokens[i].text === "(" || tokens[i].text === "<")
    ) {
      let cur = i
      if (tokens[cur].text === "<") {
        const closeAngle = findMatchingCloseRaw(tokens, cur, closeBraceIdx - 1, "<", ">")
        if (closeAngle === -1) break
        cur = closeAngle + 1
        while (cur < closeBraceIdx && (tokens[cur].kind === "newline" || tokens[cur].kind === "comment")) cur++
      }
      if (cur >= closeBraceIdx || tokens[cur].text !== "(") {
        i = skipClassFieldTail(tokens, cur, closeBraceIdx)
        continue
      }
      const closeParen = findMatchingCloseRaw(tokens, cur, closeBraceIdx - 1, "(", ")")
      if (closeParen === -1) break

      // Find return type (up to `{` or `;` at depth 0)
      let retColonIdx = -1
      let bodyOpenIdx = -1
      let scan = closeParen + 1
      let pDepth = 0
      let bDepth = 0
      let brDepth = 0
      let aDepth = 0
      while (scan < closeBraceIdx) {
        const st = tokens[scan]
        const zero = pDepth === 0 && bDepth === 0 && brDepth === 0 && aDepth === 0
        if (zero && st.kind === "punct" && st.text === ":" && retColonIdx === -1) {
          retColonIdx = scan
        } else if (zero && st.kind === "punct" && st.text === "{") {
          bodyOpenIdx = scan
          break
        } else if (zero && st.kind === "punct" && st.text === ";") {
          break
        } else if (st.kind === "punct") {
          if (st.text === "(") pDepth++
          else if (st.text === ")" && pDepth > 0) pDepth--
          else if (st.text === "[") bDepth++
          else if (st.text === "]" && bDepth > 0) bDepth--
          else if (st.text === "{") brDepth++
          else if (st.text === "}" && brDepth > 0) brDepth--
          else if (st.text === "<") aDepth++
          else if (st.text === ">" && aDepth > 0) aDepth--
        }
        scan++
      }

      if (!isPrivate && !isStatic && accessorKind !== "set") {
        if (accessorKind === "get" && retColonIdx !== -1) {
          const retSig = significantIndices(tokens, retColonIdx + 1, scan - 1)
          if (retSig.length > 0) {
            const retType = dedentTypeExpression(
              source,
              tokens[retSig[0]].start,
              tokens[retSig[retSig.length - 1]].end,
              tokens[memberStartIdx].start
            )
            members.push({
              name,
              kind: "property",
              optional: false,
              readonly: true,
              deprecated,
              since,
              jsdoc,
              signature: `readonly ${name}: ${retType}`,
              typeSignature: retType,
              lineOffset: memberLine,
              isComputed: false
            })
          }
        } else if (accessorKind === null) {
          const sigTokens = significantIndices(tokens, i, scan - 1)
          if (sigTokens.length > 0) {
            const methodRest = dedentSnippet(
              source,
              tokens[sigTokens[0]].start,
              tokens[sigTokens[sigTokens.length - 1]].end
            )
            members.push({
              name,
              kind: "method",
              optional,
              readonly: false,
              deprecated,
              since,
              jsdoc,
              signature: `${name}${optional ? "?" : ""}${methodRest}`,
              typeSignature: null,
              lineOffset: memberLine,
              isComputed: false
            })
          }
        }
      }

      if (bodyOpenIdx !== -1) {
        const closeBody = findMatchingCloseRaw(tokens, bodyOpenIdx, closeBraceIdx - 1, "{", "}")
        i = closeBody !== -1 ? closeBody + 1 : closeBraceIdx
      } else {
        i = scan + 1
      }
      continue
    }

    // Class field: `readonly cause: Type = expr` or `override readonly cause = this.reason`
    const fieldEnd = skipClassFieldTail(tokens, i, closeBraceIdx)
    if (!isPrivate && !isStatic) {
      let typeExpr: string | null = null
      const tailSig = significantIndices(tokens, i, fieldEnd - 1)
      if (tailSig.length >= 2 && tokens[tailSig[0]].kind === "punct" && tokens[tailSig[0]].text === ":") {
        // Explicit type annotation up to `=` or end of field
        let eqPos = tailSig.length
        let d = 0
        for (let p = 1; p < tailSig.length; p++) {
          const t = tokens[tailSig[p]]
          if (t.kind === "punct") {
            if (t.text === "(" || t.text === "[" || t.text === "{" || t.text === "<") d++
            else if ((t.text === ")" || t.text === "]" || t.text === "}" || t.text === ">") && d > 0) d--
            else if (t.text === "=" && d === 0) {
              eqPos = p
              break
            }
          }
        }
        if (eqPos > 1) {
          typeExpr = dedentTypeExpression(
            source,
            tokens[tailSig[1]].start,
            tokens[tailSig[eqPos - 1]].end,
            tokens[memberStartIdx].start
          )
        }
      } else if (
        tailSig.length >= 4 &&
        tokens[tailSig[0]].kind === "punct" &&
        tokens[tailSig[0]].text === "=" &&
        tokens[tailSig[1]].kind === "ident" &&
        tokens[tailSig[1]].text === "this" &&
        tokens[tailSig[2]].kind === "punct" &&
        tokens[tailSig[2]].text === "." &&
        tokens[tailSig[3]].kind === "ident"
      ) {
        // Infer type from `= this.<knownBaseField>` (e.g. `override readonly cause = this.reason`)
        const refField = tokens[tailSig[3]].text
        typeExpr = baseFieldTypes.get(refField) ?? null
      }

      if (typeExpr !== null) {
        members.push({
          name,
          kind: "property",
          optional,
          readonly: isReadonly,
          deprecated,
          since,
          jsdoc,
          signature: `${isReadonly ? "readonly " : ""}${name}${optional ? "?" : ""}: ${typeExpr}`,
          typeSignature: typeExpr,
          lineOffset: memberLine,
          isComputed: false
        })
      }
    }
    i = fieldEnd
  }

  return members
}

/**
 * Parses a TypeScript `export class ... extends Schema.Error / Schema.TaggedError /
 * Data.TaggedError / Context.Service` declaration from source into structured members
 * (schema fields, service shape properties/methods, public getters, and overridden fields).
 *
 * Returns `null` if the input is not a recognized class declaration.
 */
export const parseClassSignature = (source: string): ParsedInterface | null => {
  const tokens = tokenizeTs(source)
  const sig: Array<number> = []
  for (let i = 0; i < tokens.length; i++) {
    if (isTokenSignificant(tokens[i])) sig.push(i)
  }
  if (sig.length < 5) return null

  let pos = 0
  if (tokens[sig[pos]].kind === "ident" && tokens[sig[pos]].text === "export") pos++
  if (pos < sig.length && tokens[sig[pos]].kind === "ident" && tokens[sig[pos]].text === "declare") pos++
  if (pos < sig.length && tokens[sig[pos]].kind === "ident" && tokens[sig[pos]].text === "abstract") pos++
  if (pos >= sig.length || tokens[sig[pos]].kind !== "ident" || tokens[sig[pos]].text !== "class") {
    return null
  }
  pos++

  if (pos >= sig.length || tokens[sig[pos]].kind !== "ident") return null
  const name = tokens[sig[pos]].text
  pos++

  // Skip optional class type parameters `<...>`
  if (pos < sig.length && tokens[sig[pos]].kind === "punct" && tokens[sig[pos]].text === "<") {
    const closeAngle = findMatchingClose(tokens, sig, pos, "<", ">")
    if (closeAngle === -1) return null
    pos = closeAngle + 1
  }

  // Must have `extends` clause
  if (pos >= sig.length || tokens[sig[pos]].kind !== "ident" || tokens[sig[pos]].text !== "extends") {
    return null
  }
  pos++

  // Locate the opening `{` of the class body at depth 0
  let angle = 0
  let paren = 0
  let bracket = 0
  let brace = 0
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
      else if (tok.text === "{") {
        if (angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
          bodyOpenPos = p
          break
        }
        brace++
      } else if (tok.text === "}" && brace > 0) brace--
    }
  }
  if (bodyOpenPos === -1) return null
  const bodyClosePos = findMatchingClose(tokens, sig, bodyOpenPos, "{", "}")
  if (bodyClosePos === -1) return null

  const baseMembers: Array<ParsedInterfaceMember> = []

  // Recognize `Namespace.Helper` at `pos`
  if (
    pos + 2 < bodyOpenPos &&
    tokens[sig[pos]].kind === "ident" &&
    tokens[sig[pos + 1]].kind === "punct" &&
    tokens[sig[pos + 1]].text === "." &&
    tokens[sig[pos + 2]].kind === "ident"
  ) {
    const ns = tokens[sig[pos]].text
    const helper = tokens[sig[pos + 2]].text
    let cur = pos + 3

    // 1. `Schema.Error<Self>(id)({ ... })` / `Schema.Class<Self>(id)({ ... })`
    //    `Schema.TaggedError<Self>(id)("Tag", { ... })` / `Schema.TaggedClass<Self>(id)("Tag", { ... })`
    if (
      ns === "Schema" &&
      (helper === "Error" || helper === "TaggedError" || helper === "Class" || helper === "TaggedClass")
    ) {
      if (cur < bodyOpenPos && tokens[sig[cur]].text === "<") {
        const closeA = findMatchingClose(tokens, sig, cur, "<", ">")
        if (closeA !== -1) cur = closeA + 1
      }
      // First call `(identifier)`
      if (cur < bodyOpenPos && tokens[sig[cur]].text === "(") {
        const closeFirstCall = findMatchingClose(tokens, sig, cur, "(", ")")
        if (closeFirstCall !== -1) {
          cur = closeFirstCall + 1
          // Second call `({ ... })` or `("Tag", { ... })`
          if (cur < bodyOpenPos && tokens[sig[cur]].text === "(") {
            const closeSecondCall = findMatchingClose(tokens, sig, cur, "(", ")")
            if (closeSecondCall !== -1) {
              const args = splitCommaRanges(tokens, sig, cur + 1, closeSecondCall - 1)
              const isTagged = helper === "TaggedError" || helper === "TaggedClass"
              let fieldsArg: readonly [number, number] | undefined

              if (isTagged && args.length >= 2) {
                const tagTok = tokens[sig[args[0][0]]]
                const tagLiteral = source
                  .slice(tagTok.start, tokens[sig[args[0][1]]].end)
                  .trim()
                baseMembers.push({
                  name: "_tag",
                  kind: "property",
                  optional: false,
                  readonly: true,
                  deprecated: false,
                  since: null,
                  jsdoc: null,
                  signature: `readonly _tag: ${tagLiteral}`,
                  typeSignature: tagLiteral,
                  lineOffset: tagTok.line,
                  isComputed: false
                })
                fieldsArg = args[1]
              } else if (!isTagged && args.length >= 1) {
                fieldsArg = args[0]
              }

              if (
                fieldsArg !== undefined &&
                tokens[sig[fieldsArg[0]]].kind === "punct" &&
                tokens[sig[fieldsArg[0]]].text === "{" &&
                findMatchingClose(tokens, sig, fieldsArg[0], "{", "}") === fieldsArg[1]
              ) {
                const rawFields = splitObjectLiteralFields(tokens, sig[fieldsArg[0]], sig[fieldsArg[1]])
                for (const field of rawFields) {
                  const valSig = significantIndices(tokens, field.valueStartIdx, field.valueEndIdx)
                  const parsedType = parseSchemaExpr(source, tokens, valSig, 0, valSig.length - 1)
                  const jsdocMeta = field.jsdoc !== null ? parseMemberJsDoc(field.jsdoc) : null
                  const jsdoc = jsdocMeta && jsdocMeta.markdown !== "" ? jsdocMeta.markdown : null
                  baseMembers.push({
                    name: field.name,
                    kind: "property",
                    optional: parsedType.optional,
                    readonly: true,
                    deprecated: jsdocMeta?.deprecated ?? false,
                    since: jsdocMeta?.since ?? null,
                    jsdoc,
                    signature: `readonly ${field.name}${parsedType.optional ? "?" : ""}: ${parsedType.type}`,
                    typeSignature: parsedType.type,
                    lineOffset: field.lineOffset,
                    isComputed: false
                  })
                }
              }
            }
          }
        }
      }
    }

    // 2. `Data.TaggedError("Tag")<{ ... }>` / `Data.TaggedClass("Tag")<{ ... }>`
    if (ns === "Data" && (helper === "TaggedError" || helper === "TaggedClass")) {
      if (cur < bodyOpenPos && tokens[sig[cur]].text === "(") {
        const closeTagCall = findMatchingClose(tokens, sig, cur, "(", ")")
        if (closeTagCall !== -1) {
          const tagArgs = splitCommaRanges(tokens, sig, cur + 1, closeTagCall - 1)
          if (tagArgs.length >= 1) {
            const tagTok = tokens[sig[tagArgs[0][0]]]
            const tagLiteral = source
              .slice(tagTok.start, tokens[sig[tagArgs[0][1]]].end)
              .trim()
            baseMembers.push({
              name: "_tag",
              kind: "property",
              optional: false,
              readonly: true,
              deprecated: false,
              since: null,
              jsdoc: null,
              signature: `readonly _tag: ${tagLiteral}`,
              typeSignature: tagLiteral,
              lineOffset: tagTok.line,
              isComputed: false
            })
          }
          cur = closeTagCall + 1
          if (cur < bodyOpenPos && tokens[sig[cur]].text === "<") {
            const closeAngle = findMatchingClose(tokens, sig, cur, "<", ">")
            if (
              closeAngle !== -1 &&
              cur + 1 < closeAngle &&
              tokens[sig[cur + 1]].text === "{" &&
              findMatchingClose(tokens, sig, cur + 1, "{", "}") === closeAngle - 1
            ) {
              const chunks = splitTypeMembers(tokens, sig[cur + 1] + 1, sig[closeAngle - 1])
              for (const chunk of chunks) {
                const parsed = parseRawMember(source, name, tokens, chunk)
                if (parsed !== null) baseMembers.push(parsed)
              }
            }
          }
        }
      }
    }

    // 3. `Context.Service<Self, { ... }>()(id)`
    if (ns === "Context" && helper === "Service") {
      if (cur < bodyOpenPos && tokens[sig[cur]].text === "<") {
        const closeAngle = findMatchingClose(tokens, sig, cur, "<", ">")
        if (closeAngle !== -1) {
          const typeArgs = splitCommaRanges(tokens, sig, cur + 1, closeAngle - 1, true)
          if (typeArgs.length >= 2) {
            const [shapeStart, shapeEnd] = typeArgs[1]
            if (
              tokens[sig[shapeStart]].kind === "punct" &&
              tokens[sig[shapeStart]].text === "{" &&
              findMatchingClose(tokens, sig, shapeStart, "{", "}") === shapeEnd
            ) {
              const chunks = splitTypeMembers(tokens, sig[shapeStart] + 1, sig[shapeEnd])
              for (const chunk of chunks) {
                const parsed = parseRawMember(source, name, tokens, chunk)
                if (parsed !== null) baseMembers.push(parsed)
              }
            }
          }
        }
      }
    }
  }

  if (baseMembers.length === 0) return null

  const baseFieldTypes = new Map<string, string>()
  for (const m of baseMembers) {
    if (m.typeSignature !== null) {
      baseFieldTypes.set(m.name, m.typeSignature)
    }
  }

  const bodyMembers = parseClassBodyMembers(
    source,
    tokens,
    sig[bodyOpenPos],
    sig[bodyClosePos],
    baseFieldTypes
  )

  const merged: Array<ParsedInterfaceMember> = [...baseMembers]
  const indexByName = new Map<string, number>()
  for (let idx = 0; idx < merged.length; idx++) {
    indexByName.set(merged[idx].name, idx)
  }
  for (const member of bodyMembers) {
    const existingIdx = indexByName.get(member.name)
    if (existingIdx !== undefined) {
      const existing = merged[existingIdx]
      merged[existingIdx] = {
        ...member,
        jsdoc: member.jsdoc ?? existing.jsdoc
      }
    } else {
      indexByName.set(member.name, merged.length)
      merged.push(member)
    }
  }

  const publicMembers = merged.filter((m) => !m.isComputed)
  const hasMethods = publicMembers.some((m) => m.kind === "method" || m.kind === "call" || m.kind === "construct")
  const hasDocumentedMembers = publicMembers.some((m) => m.jsdoc !== null)

  return {
    name,
    header: `declare class ${name}`,
    members: merged,
    hasMethods,
    hasDocumentedMembers
  }
}
