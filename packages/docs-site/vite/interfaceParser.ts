import {
  type CallExpression,
  type Class,
  type Comment,
  type Expression,
  type MemberExpression,
  type ObjectExpression,
  parseSync,
  type Program,
  type TSFunctionType,
  type TSInterfaceDeclaration,
  type TSSignature,
  type TSType
} from "oxc-parser"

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
  /** 0-based line offset of the member declaration relative to the interface/class declaration start. */
  readonly lineOffset: number
  /** True for computed symbol/brand properties like `[TypeId]`. */
  readonly isComputed: boolean
}

export interface ParsedInterface {
  readonly name: string
  /** Concise declaration header without the `{ ... }` body. */
  readonly header: string
  readonly members: ReadonlyArray<ParsedInterfaceMember>
  readonly hasMethods: boolean
  readonly hasDocumentedMembers: boolean
}

// ── Line & Formatting Helpers ────────────────────────────────────────────

const computeLineOffsets = (source: string): Array<number> => {
  const offsets: Array<number> = [0]
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) offsets.push(i + 1)
  }
  return offsets
}

const offsetToLine = (lineOffsets: ReadonlyArray<number>, offset: number): number => {
  let lo = 0
  let hi = lineOffsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineOffsets[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

const getLineIndent = (source: string, offset: number): number => {
  const lineStart = source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1
  let indent = 0
  while (lineStart + indent < offset && (source[lineStart + indent] === " " || source[lineStart + indent] === "\t")) {
    indent++
  }
  return indent
}

const dedentLines = (text: string, stripCount: number): string => {
  if (stripCount === 0 || !text.includes("\n")) return text.trimEnd()
  return text
    .split("\n")
    .map((line, idx) => {
      if (idx === 0) return line
      if (line.trim() === "") return ""
      let strip = 0
      while (strip < stripCount && strip < line.length && line[strip] === " ") strip++
      return line.slice(strip)
    })
    .join("\n")
    .trimEnd()
}

const dedentSnippet = (source: string, start: number, end: number): string => {
  const baseIndent = getLineIndent(source, start)
  const raw = source.slice(start, end).trimEnd()
  if (baseIndent === 0 || !raw.includes("\n")) return raw.trim()
  return dedentLines(raw.trimStart(), baseIndent)
}

const dedentTypeExpression = (source: string, typeStart: number, typeEnd: number, memberStart: number): string => {
  const raw = source.slice(typeStart, typeEnd).trim()
  if (!raw.includes("\n")) return raw

  const memberIndent = getLineIndent(source, memberStart)
  const firstLineHasNewlineBefore = source.slice(memberStart, typeStart).includes("\n")
  if (!firstLineHasNewlineBefore) {
    return dedentLines(raw, memberIndent)
  }

  const lines = raw.split("\n")
  let minIndent = getLineIndent(source, typeStart)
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

const stripTrailingPunct = (raw: string): string => raw.replace(/[;,]\s*$/, "").trimEnd()

const joinOverloadSignatures = (signatures: ReadonlyArray<string>): string => {
  const hasMultiline = signatures.some((sig) => sig.includes("\n"))
  return signatures.join(hasMultiline ? "\n\n" : "\n")
}

// ── JSDoc Helpers ────────────────────────────────────────────────────────

interface ParsedJsDoc {
  readonly markdown: string
  readonly deprecated: boolean
  readonly since: string | null
}

const parseMemberJsDoc = (rawJsDoc: string): ParsedJsDoc => {
  const inner = rawJsDoc.replace(/^\/\*\*/, "").replace(/\*\/$/, "")
  const cleanedLines = inner.split("\n").map((line) => line.replace(/^\s*\*(?: ?)/, ""))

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
        if (reason) bodyLines.push("", `**Deprecated** — ${reason}`)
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

const isJsDocComment = (comment: Comment): boolean =>
  comment.type === "Block" && comment.value.startsWith("*") && comment.value !== "*"

/**
 * Finds the immediately preceding JSDoc comment for a node at `nodeStart`
 * (allowing only whitespace and non-JSDoc comments between the JSDoc and the node).
 */
const findLeadingJsDoc = (
  source: string,
  comments: ReadonlyArray<Comment>,
  nodeStart: number,
  prevNodeEnd: number
): string | null => {
  let candidate: Comment | null = null
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]
    if (c.end > nodeStart) continue
    if (c.start < prevNodeEnd) break
    if (isJsDocComment(c)) {
      candidate = c
      break
    }
  }
  if (candidate === null) return null
  // Ensure there is no code (only whitespace or other comments) between candidate.end and nodeStart
  let cursor = candidate.end
  for (const c of comments) {
    if (c.start < cursor) continue
    if (c.end > nodeStart) break
    if (source.slice(cursor, c.start).trim() !== "") return null
    cursor = c.end
  }
  if (source.slice(cursor, nodeStart).trim() !== "") return null
  return source.slice(candidate.start, candidate.end)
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

// ── AST Helpers ──────────────────────────────────────────────────────────

const parseTsProgram = (source: string): { readonly program: Program; readonly comments: ReadonlyArray<Comment> } => {
  const result = parseSync("snippet.ts", source, { lang: "ts" })
  return { program: result.program, comments: result.comments }
}

const getFirstDeclaration = (program: Program) => {
  const first = program.body[0]
  if (!first) return null
  if (first.type === "ExportNamedDeclaration" && first.declaration) {
    return { stmtStart: first.start, decl: first.declaration }
  }
  return { stmtStart: first.start, decl: first }
}

const getPropertyKeyName = (
  source: string,
  key: Expression | {
    readonly type: string
    readonly name?: string
    readonly value?: unknown
    readonly start: number
    readonly end: number
  },
  computed: boolean
): string | null => {
  if (computed) return `[${source.slice(key.start, key.end)}]`
  if (key.type === "Identifier" && "name" in key && typeof key.name === "string") return key.name
  if (key.type === "Literal" && "value" in key && (typeof key.value === "string" || typeof key.value === "number")) {
    return String(key.value)
  }
  return null
}

const unwrapParenType = (node: TSType): TSType => {
  let cur = node
  while (cur.type === "TSParenthesizedType") {
    cur = cur.typeAnnotation
  }
  return cur
}

const formatMethodFromArrowType = (
  source: string,
  name: string,
  memberStart: number,
  fnType: TSFunctionType
): string => {
  const beforeArrow = source.slice(fnType.start, fnType.returnType.start).replace(/[ \t]+$/, "")
  const retNode = fnType.returnType.typeAnnotation
  const betweenArrowAndRet = source.slice(fnType.returnType.start + 2, retNode.start)
  const sep = betweenArrowAndRet.includes("\n") ? ":\n" : ": "
  const retText = source.slice(retNode.start, retNode.end)
  const combined = `${name}${beforeArrow}${sep}${retText}`
  return dedentLines(combined, getLineIndent(source, memberStart))
}

const parseTypeElements = (
  source: string,
  ownerName: string,
  elements: ReadonlyArray<TSSignature>,
  comments: ReadonlyArray<Comment>,
  lineOffsets: ReadonlyArray<number>,
  containerOpenOffset: number
): Array<ParsedInterfaceMember> => {
  const parsed: Array<ParsedInterfaceMember> = []
  let prevEnd = containerOpenOffset

  for (const el of elements) {
    const rawJsdoc = findLeadingJsDoc(source, comments, el.start, prevEnd)
    prevEnd = el.end
    const jsdocMeta = rawJsdoc !== null ? parseMemberJsDoc(rawJsdoc) : null
    const jsdoc = jsdocMeta && jsdocMeta.markdown !== "" ? jsdocMeta.markdown : null
    const deprecated = jsdocMeta?.deprecated ?? false
    const since = jsdocMeta?.since ?? null
    const lineOffset = offsetToLine(lineOffsets, el.start)

    if (el.type === "TSCallSignatureDeclaration") {
      parsed.push({
        name: `${ownerName}(…)`,
        kind: "call",
        optional: false,
        readonly: false,
        deprecated,
        since,
        jsdoc,
        signature: stripTrailingPunct(dedentSnippet(source, el.start, el.end)),
        typeSignature: null,
        lineOffset,
        isComputed: false
      })
      continue
    }

    if (el.type === "TSConstructSignatureDeclaration") {
      parsed.push({
        name: "new",
        kind: "construct",
        optional: false,
        readonly: false,
        deprecated,
        since,
        jsdoc,
        signature: stripTrailingPunct(dedentSnippet(source, el.start, el.end)),
        typeSignature: null,
        lineOffset,
        isComputed: false
      })
      continue
    }

    if (el.type === "TSIndexSignature") {
      const param = el.parameters[0]
      const bracketName = param ? `[${source.slice(param.start, param.end)}]` : "[index]"
      parsed.push({
        name: bracketName,
        kind: "index",
        optional: false,
        readonly: el.readonly,
        deprecated,
        since,
        jsdoc,
        signature: stripTrailingPunct(dedentSnippet(source, el.start, el.end)),
        typeSignature: null,
        lineOffset,
        isComputed: false
      })
      continue
    }

    if (el.type === "TSMethodSignature") {
      const name = getPropertyKeyName(source, el.key, el.computed)
      if (name === null) continue
      parsed.push({
        name,
        kind: "method",
        optional: el.optional,
        readonly: el.readonly,
        deprecated,
        since,
        jsdoc,
        signature: stripTrailingPunct(dedentSnippet(source, el.start, el.end)),
        typeSignature: null,
        lineOffset,
        isComputed: el.computed
      })
      continue
    }

    if (el.type === "TSPropertySignature") {
      const name = getPropertyKeyName(source, el.key, el.computed)
      if (name === null) continue
      if (el.computed) {
        parsed.push({
          name,
          kind: "property",
          optional: el.optional === true,
          readonly: el.readonly === true,
          deprecated,
          since,
          jsdoc,
          signature: stripTrailingPunct(dedentSnippet(source, el.start, el.end)),
          typeSignature: null,
          lineOffset,
          isComputed: true
        })
        continue
      }

      const typeNode = el.typeAnnotation?.typeAnnotation
      if (!typeNode) continue

      if (!el.optional) {
        const unwrapped = unwrapParenType(typeNode)

        // Pure arrow function property: `readonly send: <M>(...) => ...`
        if (unwrapped.type === "TSFunctionType") {
          parsed.push({
            name,
            kind: "method",
            optional: false,
            readonly: el.readonly,
            deprecated,
            since,
            jsdoc,
            signature: formatMethodFromArrowType(source, name, el.start, unwrapped),
            typeSignature: null,
            lineOffset,
            isComputed: false
          })
          continue
        }

        // Pure overloaded callable object property: `readonly newPage: { (...): ...; (...): ... }`
        if (
          unwrapped.type === "TSTypeLiteral" &&
          unwrapped.members.length > 0 &&
          unwrapped.members.every((m) => m.type === "TSCallSignatureDeclaration")
        ) {
          let innerPrevEnd = unwrapped.start + 1
          const overloadSigs = unwrapped.members.map((callMember) => {
            const callJsdoc = findLeadingJsDoc(source, comments, callMember.start, innerPrevEnd)
            innerPrevEnd = callMember.end
            const dedentedCall = stripTrailingPunct(dedentSnippet(source, callMember.start, callMember.end))
            const prefix = callJsdoc !== null ? `${callJsdoc.replaceAll(/^\s+/gm, "")}\n` : ""
            return `${prefix}${name}${dedentedCall}`
          })
          parsed.push({
            name,
            kind: "method",
            optional: false,
            readonly: el.readonly,
            deprecated,
            since,
            jsdoc,
            signature: joinOverloadSignatures(overloadSigs),
            typeSignature: null,
            lineOffset,
            isComputed: false
          })
          continue
        }
      }

      parsed.push({
        name,
        kind: "property",
        optional: el.optional,
        readonly: el.readonly,
        deprecated,
        since,
        jsdoc,
        signature: stripTrailingPunct(dedentSnippet(source, el.start, el.end)),
        typeSignature: dedentTypeExpression(source, typeNode.start, typeNode.end, el.start),
        lineOffset,
        isComputed: false
      })
    }
  }

  return parsed
}

const finalizeMembers = (
  name: string,
  header: string,
  members: ReadonlyArray<ParsedInterfaceMember>
): ParsedInterface => {
  const merged: Array<ParsedInterfaceMember> = []
  const mergeIndexByKey = new Map<string, number>()

  for (const member of members) {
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

/**
 * Parses a TypeScript `export interface ... { ... }` declaration into its concise header
 * and structured members (properties, methods, merged overloads, call signatures, and JSDocs).
 *
 * Returns `null` if the input is not an interface declaration.
 */
export const parseInterfaceSignature = (source: string): ParsedInterface | null => {
  const { program, comments } = parseTsProgram(source)
  const first = getFirstDeclaration(program)
  if (first === null || first.decl.type !== "TSInterfaceDeclaration") return null

  const decl: TSInterfaceDeclaration = first.decl
  const name = decl.id.name
  const header = source.slice(first.stmtStart, decl.body.start).trim()
  const lineOffsets = computeLineOffsets(source)
  const members = parseTypeElements(source, name, decl.body.body, comments, lineOffsets, decl.body.start + 1)

  return finalizeMembers(name, header, members)
}

// ── Schema & Class Parser ────────────────────────────────────────────────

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

interface ParsedSchemaType {
  readonly type: string
  readonly optional: boolean
}

const isMemberOf = (
  expr: Expression,
  objectName: string
): MemberExpression & { readonly property: { readonly type: "Identifier"; readonly name: string } } | null => {
  if (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    expr.object.type === "Identifier" &&
    expr.object.name === objectName &&
    expr.property.type === "Identifier"
  ) {
    return expr as MemberExpression & { readonly property: { readonly type: "Identifier"; readonly name: string } }
  }
  return null
}

const unwrapSchemaPipe = (expr: Expression): Expression => {
  let cur = expr
  while (
    cur.type === "CallExpression" &&
    cur.callee.type === "MemberExpression" &&
    !cur.callee.computed &&
    cur.callee.property.type === "Identifier" &&
    cur.callee.property.name === "pipe"
  ) {
    cur = cur.callee.object
  }
  return cur
}

const exprArg = (arg: CallExpression["arguments"][number] | undefined): Expression | null =>
  arg !== undefined && arg.type !== "SpreadElement" ? arg : null

const parseSchemaExpression = (source: string, rawExpr: Expression): ParsedSchemaType => {
  const expr = unwrapSchemaPipe(rawExpr)

  // `Schema.String`, `Schema.Int`, ...
  const directMember = isMemberOf(expr, "Schema")
  if (directMember !== null) {
    const prim = SCHEMA_PRIMITIVE_TYPES[directMember.property.name]
    if (prim !== undefined) return { type: prim, optional: false }
  }

  // `Schema.<combinator>(...)`
  if (expr.type === "CallExpression") {
    const callee = isMemberOf(expr.callee, "Schema")
    if (callee !== null) {
      const fn = callee.property.name
      const firstArg = exprArg(expr.arguments[0])

      if (fn === "Defect") return { type: "unknown", optional: false }

      if ((fn === "optional" || fn === "optionalKey") && firstArg !== null) {
        return { type: parseSchemaExpression(source, firstArg).type, optional: true }
      }

      if (fn === "optionalWith" && firstArg !== null) {
        const inner = parseSchemaExpression(source, firstArg)
        const optsArg = exprArg(expr.arguments[1])
        const optsSlice = optsArg !== null ? source.slice(optsArg.start, optsArg.end) : ""
        if (/\bas\s*:\s*["']Option["']/.test(optsSlice)) {
          return { type: `Option.Option<${inner.type}>`, optional: false }
        }
        return { type: inner.type, optional: true }
      }

      if (
        (fn === "OptionFromOptional" || fn === "OptionFromOptionalKey" || fn === "Option") &&
        firstArg !== null
      ) {
        return { type: `Option.Option<${parseSchemaExpression(source, firstArg).type}>`, optional: false }
      }

      if (fn === "NullOr" && firstArg !== null) {
        return { type: `${parseSchemaExpression(source, firstArg).type} | null`, optional: false }
      }

      if (fn === "UndefinedOr" && firstArg !== null) {
        return { type: `${parseSchemaExpression(source, firstArg).type} | undefined`, optional: false }
      }

      if (fn === "NullishOr" && firstArg !== null) {
        return { type: `${parseSchemaExpression(source, firstArg).type} | null | undefined`, optional: false }
      }

      if (fn === "tag" && firstArg !== null) {
        return { type: source.slice(firstArg.start, firstArg.end).trim(), optional: false }
      }

      if (fn === "Literal" && expr.arguments.length >= 1) {
        const parts = expr.arguments
          .map(exprArg)
          .filter((a): a is Expression => a !== null)
          .map((a) => source.slice(a.start, a.end).trim())
        return { type: parts.join(" | "), optional: false }
      }

      if (fn === "Literals" && firstArg !== null && firstArg.type === "ArrayExpression") {
        const parts = firstArg.elements
          .filter((el): el is Expression => el !== null && el.type !== "SpreadElement")
          .map((el) => source.slice(el.start, el.end).trim())
        return { type: parts.join(" | "), optional: false }
      }

      if (fn === "Union" && expr.arguments.length >= 1) {
        const items = expr.arguments.length === 1 && firstArg !== null && firstArg.type === "ArrayExpression"
          ? firstArg.elements.filter((el): el is Expression => el !== null && el.type !== "SpreadElement")
          : expr.arguments.map(exprArg).filter((a): a is Expression => a !== null)
        return { type: items.map((item) => parseSchemaExpression(source, item).type).join(" | "), optional: false }
      }

      if ((fn === "Array" || fn === "NonEmptyArray") && firstArg !== null) {
        return { type: `ReadonlyArray<${parseSchemaExpression(source, firstArg).type}>`, optional: false }
      }

      if (fn === "Mutable" && firstArg !== null) {
        const inner = parseSchemaExpression(source, firstArg)
        if (inner.type.startsWith("ReadonlyArray<") && inner.type.endsWith(">")) {
          return { type: `Array<${inner.type.slice("ReadonlyArray<".length)}`, optional: false }
        }
        return inner
      }

      if (fn === "Tuple" && expr.arguments.length >= 1) {
        const items = expr.arguments.length === 1 && firstArg !== null && firstArg.type === "ArrayExpression"
          ? firstArg.elements.filter((el): el is Expression => el !== null && el.type !== "SpreadElement")
          : expr.arguments.map(exprArg).filter((a): a is Expression => a !== null)
        return {
          type: `readonly [${items.map((item) => parseSchemaExpression(source, item).type).join(", ")}]`,
          optional: false
        }
      }

      if (fn === "Record" && expr.arguments.length === 2) {
        const kArg = exprArg(expr.arguments[0])
        const vArg = exprArg(expr.arguments[1])
        if (kArg !== null && vArg !== null) {
          return {
            type: `Record<${parseSchemaExpression(source, kArg).type}, ${parseSchemaExpression(source, vArg).type}>`,
            optional: false
          }
        }
      }

      if (fn === "Struct" && firstArg !== null && firstArg.type === "ObjectExpression") {
        const rendered: Array<string> = []
        for (const prop of firstArg.properties) {
          if (prop.type !== "Property" || prop.computed) continue
          const keyName = getPropertyKeyName(source, prop.key, false)
          if (keyName === null) continue
          const parsedField = parseSchemaExpression(source, prop.value)
          rendered.push(`readonly ${keyName}${parsedField.optional ? "?" : ""}: ${parsedField.type}`)
        }
        return { type: `{ ${rendered.join("; ")} }`, optional: false }
      }
    }
  }

  return { type: dedentSnippet(source, expr.start, expr.end), optional: false }
}

const parseSchemaObjectFields = (
  source: string,
  obj: ObjectExpression,
  comments: ReadonlyArray<Comment>,
  lineOffsets: ReadonlyArray<number>
): Array<ParsedInterfaceMember> => {
  const members: Array<ParsedInterfaceMember> = []
  let prevEnd = obj.start + 1

  for (const prop of obj.properties) {
    const rawJsdoc = findLeadingJsDoc(source, comments, prop.start, prevEnd)
    prevEnd = prop.end
    if (prop.type !== "Property" || prop.computed) continue
    const keyName = getPropertyKeyName(source, prop.key, false)
    if (keyName === null) continue

    const parsedType = parseSchemaExpression(source, prop.value)
    const jsdocMeta = rawJsdoc !== null ? parseMemberJsDoc(rawJsdoc) : null
    const jsdoc = jsdocMeta && jsdocMeta.markdown !== "" ? jsdocMeta.markdown : null

    members.push({
      name: keyName,
      kind: "property",
      optional: parsedType.optional,
      readonly: true,
      deprecated: jsdocMeta?.deprecated ?? false,
      since: jsdocMeta?.since ?? null,
      jsdoc,
      signature: `readonly ${keyName}${parsedType.optional ? "?" : ""}: ${parsedType.type}`,
      typeSignature: parsedType.type,
      lineOffset: offsetToLine(lineOffsets, prop.key.start),
      isComputed: false
    })
  }

  return members
}

const makeSyntheticTagMember = (
  source: string,
  tagExpr: Expression,
  lineOffsets: ReadonlyArray<number>
): ParsedInterfaceMember => {
  const tagLiteral = source.slice(tagExpr.start, tagExpr.end).trim()
  return {
    name: "_tag",
    kind: "property",
    optional: false,
    readonly: true,
    deprecated: false,
    since: null,
    jsdoc: null,
    signature: `readonly _tag: ${tagLiteral}`,
    typeSignature: tagLiteral,
    lineOffset: offsetToLine(lineOffsets, tagExpr.start),
    isComputed: false
  }
}

const parseClassBaseMembers = (
  source: string,
  decl: Class,
  name: string,
  comments: ReadonlyArray<Comment>,
  lineOffsets: ReadonlyArray<number>
): Array<ParsedInterfaceMember> => {
  const superClass = decl.superClass
  if (!superClass || superClass.type !== "CallExpression") return []

  // Case 1: `Data.TaggedError("Tag")<{ ... }>` / `Data.TaggedClass("Tag")<{ ... }>`
  const dataCallee = isMemberOf(superClass.callee, "Data")
  if (
    dataCallee !== null && (dataCallee.property.name === "TaggedError" || dataCallee.property.name === "TaggedClass")
  ) {
    const members: Array<ParsedInterfaceMember> = []
    const tagArg = exprArg(superClass.arguments[0])
    if (tagArg !== null) members.push(makeSyntheticTagMember(source, tagArg, lineOffsets))

    const shape = decl.superTypeArguments?.params[0]
    if (shape && shape.type === "TSTypeLiteral") {
      members.push(...parseTypeElements(source, name, shape.members, comments, lineOffsets, shape.start + 1))
    }
    return members
  }

  // Case 2 & 3: curried calls `Schema.Error<Self>(id)({ ... })`, `Schema.TaggedError<Self>(id)("Tag", { ... })`,
  // `Context.Service<Self, { ... }>()(id)`
  if (superClass.callee.type !== "CallExpression") return []
  const innerCall = superClass.callee

  const schemaCallee = isMemberOf(innerCall.callee, "Schema")
  if (
    schemaCallee !== null &&
    (schemaCallee.property.name === "Error" ||
      schemaCallee.property.name === "TaggedError" ||
      schemaCallee.property.name === "Class" ||
      schemaCallee.property.name === "TaggedClass")
  ) {
    const isTagged = schemaCallee.property.name === "TaggedError" || schemaCallee.property.name === "TaggedClass"
    const members: Array<ParsedInterfaceMember> = []
    let fieldsArg: Expression | null = null

    if (isTagged) {
      const tagArg = exprArg(superClass.arguments[0])
      if (tagArg !== null) members.push(makeSyntheticTagMember(source, tagArg, lineOffsets))
      fieldsArg = exprArg(superClass.arguments[1])
    } else {
      fieldsArg = exprArg(superClass.arguments[0])
    }

    if (fieldsArg !== null && fieldsArg.type === "ObjectExpression") {
      members.push(...parseSchemaObjectFields(source, fieldsArg, comments, lineOffsets))
    }
    return members
  }

  const contextCallee = isMemberOf(innerCall.callee, "Context")
  if (contextCallee !== null && contextCallee.property.name === "Service") {
    const shape = innerCall.typeArguments?.params[1]
    if (shape && shape.type === "TSTypeLiteral") {
      return parseTypeElements(source, name, shape.members, comments, lineOffsets, shape.start + 1)
    }
  }

  return []
}

const parseClassBodyMembers = (
  source: string,
  decl: Class,
  comments: ReadonlyArray<Comment>,
  lineOffsets: ReadonlyArray<number>,
  baseFieldTypes: ReadonlyMap<string, string>
): Array<ParsedInterfaceMember> => {
  const members: Array<ParsedInterfaceMember> = []
  let prevEnd = decl.body.start + 1

  for (const el of decl.body.body) {
    const rawJsdoc = findLeadingJsDoc(source, comments, el.start, prevEnd)
    prevEnd = el.end
    const jsdocMeta = rawJsdoc !== null ? parseMemberJsDoc(rawJsdoc) : null
    const jsdoc = jsdocMeta && jsdocMeta.markdown !== "" ? jsdocMeta.markdown : null
    const deprecated = jsdocMeta?.deprecated ?? false
    const since = jsdocMeta?.since ?? null
    const lineOffset = offsetToLine(lineOffsets, el.start)

    if (el.type === "PropertyDefinition") {
      if (el.computed || el.static || el.accessibility === "private" || el.accessibility === "protected") continue
      if (el.key.type === "PrivateIdentifier") continue
      const keyName = getPropertyKeyName(source, el.key, false)
      if (keyName === null) continue

      let typeExpr: string | null = null
      if (el.typeAnnotation?.typeAnnotation) {
        const ta = el.typeAnnotation.typeAnnotation
        typeExpr = dedentTypeExpression(source, ta.start, ta.end, el.start)
      } else if (
        el.value &&
        el.value.type === "MemberExpression" &&
        !el.value.computed &&
        el.value.object.type === "ThisExpression" &&
        el.value.property.type === "Identifier"
      ) {
        typeExpr = baseFieldTypes.get(el.value.property.name) ?? null
      }

      if (typeExpr !== null) {
        members.push({
          name: keyName,
          kind: "property",
          optional: el.optional === true,
          readonly: el.readonly === true,
          deprecated,
          since,
          jsdoc,
          signature: `${el.readonly ? "readonly " : ""}${keyName}${el.optional ? "?" : ""}: ${typeExpr}`,
          typeSignature: typeExpr,
          lineOffset,
          isComputed: false
        })
      }
      continue
    }

    if (el.type === "MethodDefinition") {
      if (el.computed || el.static || el.accessibility === "private" || el.accessibility === "protected") continue
      if (el.kind === "constructor" || el.kind === "set" || el.key.type === "PrivateIdentifier") continue
      const keyName = getPropertyKeyName(source, el.key, false)
      if (keyName === null) continue

      if (el.kind === "get") {
        const retNode = el.value.returnType?.typeAnnotation
        if (!retNode) continue
        const retType = dedentTypeExpression(source, retNode.start, retNode.end, el.start)
        members.push({
          name: keyName,
          kind: "property",
          optional: false,
          readonly: true,
          deprecated,
          since,
          jsdoc,
          signature: `readonly ${keyName}: ${retType}`,
          typeSignature: retType,
          lineOffset,
          isComputed: false
        })
        continue
      }

      const fn = el.value
      const sigEnd = fn.body ? fn.body.start : fn.end
      const methodRest = dedentSnippet(source, fn.start, sigEnd)
      members.push({
        name: keyName,
        kind: "method",
        optional: el.optional === true,
        readonly: false,
        deprecated,
        since,
        jsdoc,
        signature: `${keyName}${el.optional ? "?" : ""}${methodRest}`,
        typeSignature: null,
        lineOffset,
        isComputed: false
      })
    }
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
  const { program, comments } = parseTsProgram(source)
  const first = getFirstDeclaration(program)
  if (first === null || first.decl.type !== "ClassDeclaration" || first.decl.id === null) return null

  const decl = first.decl
  const name = first.decl.id.name
  const lineOffsets = computeLineOffsets(source)
  const baseMembers = parseClassBaseMembers(source, decl, name, comments, lineOffsets)
  if (baseMembers.length === 0) return null

  const baseFieldTypes = new Map<string, string>()
  for (const m of baseMembers) {
    if (m.typeSignature !== null) baseFieldTypes.set(m.name, m.typeSignature)
  }

  const bodyMembers = parseClassBodyMembers(source, decl, comments, lineOffsets, baseFieldTypes)
  const merged: Array<ParsedInterfaceMember> = [...baseMembers]
  const indexByName = new Map<string, number>()
  for (let idx = 0; idx < merged.length; idx++) {
    indexByName.set(merged[idx].name, idx)
  }
  for (const member of bodyMembers) {
    const existingIdx = indexByName.get(member.name)
    if (existingIdx !== undefined) {
      const existing = merged[existingIdx]
      merged[existingIdx] = { ...member, jsdoc: member.jsdoc ?? existing.jsdoc }
    } else {
      indexByName.set(member.name, merged.length)
      merged.push(member)
    }
  }

  return finalizeMembers(name, `declare class ${name}`, merged)
}
