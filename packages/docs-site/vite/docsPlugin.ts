import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Markdown from "effect/ui/html/Markdown"
import * as MarkdownParser from "effect/ui/html/MarkdownParser"
import * as fs from "node:fs"
import * as path from "node:path"
import { createHighlighter, type Highlighter } from "shiki"
import type { Plugin } from "vite"
import type {
  DocsSiteData,
  ExportMember,
  GuidePageData,
  HighlightedCode,
  ModuleCategory,
  ModuleExport,
  ModuleGroup,
  ModulePageData,
  ModuleSummary,
  SearchItem,
  TocEntry,
  TokenSpan
} from "../src/domain/DocsData.ts"
import {
  type ParsedInterface,
  type ParsedInterfaceMember,
  parseInterfaceSignature,
  resolveJsDocLinks
} from "./interfaceParser.ts"

const VIRTUAL_ID = "virtual:docs"
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`

const DocgenFrontmatter = Schema.Struct({
  title: Schema.String,
  nav_order: Schema.optional(Schema.String),
  parent: Schema.optional(Schema.String)
})

const COLOR_REPLACEMENTS = {
  "github-light": { "#d73a49": "#b31d28", "#e36209": "#953800", "#6a737d": "#57606a" },
  "github-dark": { "#6a737d": "#8b949e" }
}

const SUPPORTED_LANGS = new Set([
  "ts",
  "tsx",
  "typescript",
  "js",
  "jsx",
  "javascript",
  "sh",
  "bash",
  "shell",
  "json",
  "html",
  "css",
  "yaml",
  "yml",
  "dockerfile",
  "docker"
])

const normalizeLanguage = (lang: string | null): string => {
  if (lang === null) return "text"
  const lower = lang.trim().toLowerCase()
  if (lower === "typescript") return "ts"
  if (lower === "javascript") return "js"
  if (lower === "shell") return "sh"
  if (lower === "yml") return "yaml"
  if (lower === "docker") return "dockerfile"
  return SUPPORTED_LANGS.has(lower) ? lower : "text"
}

const inlineText = (nodes: ReadonlyArray<Markdown.Inline>): string => {
  let out = ""
  for (const node of nodes) {
    switch (node._tag) {
      case "Text":
      case "InlineCode":
        out += node.value
        break
      case "HardBreak":
        out += " "
        break
      case "Emphasis":
      case "Strong":
      case "Strikethrough":
      case "Link":
        out += inlineText(node.content)
        break
      case "Image":
        out += node.alt
        break
    }
  }
  return out
}

const createSlugger = () => {
  const counts = new Map<string, number>()
  return (text: string): string => {
    const base = text
      .toLowerCase()
      .replaceAll(/[^\w\s-]/g, "")
      .trim()
      .replaceAll(/\s+/g, "-") || "section"
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    return count === 0 ? base : `${base}-${count}`
  }
}

const firstSentence = (text: string): string => {
  const normalized = text.replaceAll(/\s+/g, " ").trim()
  if (normalized === "") return ""
  const match = normalized.match(/^(.+?[.!?])(?:\s|$)/)
  const sentence = match ? match[1] : normalized
  return sentence.length > 180 ? `${sentence.slice(0, 177).trimEnd()}…` : sentence
}

const isSingleStrongText = (block: Markdown.Block, label: string): boolean => {
  if (block._tag !== "Paragraph" || block.content.length !== 1) return false
  const only = block.content[0]
  return only._tag === "Strong" && inlineText(only.content).trim() === label
}

const extractSourceLink = (block: Markdown.Block): string | null => {
  if (block._tag !== "Paragraph" || block.content.length !== 1) return null
  const only = block.content[0]
  if (only._tag === "Link" && inlineText(only.content).trim() === "Source") {
    return only.url
  }
  return null
}

const extractSince = (block: Markdown.Block): string | null => {
  if (block._tag !== "Paragraph") return null
  const text = inlineText(block.content).trim()
  const match = text.match(/^Since v(.+)$/)
  return match ? match[1].trim() : null
}

const fixSourceUrl = (url: string, relTsPath: string): string => {
  if (!relTsPath.includes("/")) return url
  const baseName = path.posix.basename(relTsPath)
  const marker = `/src/${baseName}`
  const idx = url.indexOf(marker)
  if (idx === -1) return url
  return `${url.slice(0, idx)}/src/${relTsPath}${url.slice(idx + marker.length)}`
}

const parseHeadingMeta = (heading: Markdown.Heading): {
  readonly fullText: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
} => {
  const fullText = inlineText(heading.content).trim()
  const deprecated = heading.content.some((node) => node._tag === "Strikethrough")
  const match = fullText.match(
    /^(.+?)\s+\((class|interface|type alias|namespace|namespace export|method|static method|property|function)\)$/
  )
  if (match) {
    return { fullText, name: match[1].trim(), kind: match[2], deprecated }
  }
  return { fullText, name: fullText, kind: null, deprecated }
}

const collectCodeBlocks = (blocks: ReadonlyArray<Markdown.Block>): Array<Markdown.CodeBlock> => {
  const out: Array<Markdown.CodeBlock> = []
  const visit = (nodes: ReadonlyArray<Markdown.Block>): void => {
    for (const node of nodes) {
      switch (node._tag) {
        case "CodeBlock":
          out.push(node)
          break
        case "List":
          for (const item of node.items) visit(item.blocks)
          break
        case "Blockquote":
        case "Island":
          visit(node.blocks)
          break
      }
    }
  }
  visit(blocks)
  return out
}

const collectHeadings = (blocks: ReadonlyArray<Markdown.Block>): Array<Markdown.Heading> => {
  const out: Array<Markdown.Heading> = []
  const visit = (nodes: ReadonlyArray<Markdown.Block>): void => {
    for (const node of nodes) {
      switch (node._tag) {
        case "Heading":
          out.push(node)
          break
        case "List":
          for (const item of node.items) visit(item.blocks)
          break
        case "Blockquote":
        case "Island":
          visit(node.blocks)
          break
      }
    }
  }
  visit(blocks)
  return out
}

const DOCS_SITE_ORIGIN_PREFIX = "https://fiws.github.io/kurogo"

const rewriteDocsSiteUrl = (url: string): string => {
  if (url === DOCS_SITE_ORIGIN_PREFIX || url === `${DOCS_SITE_ORIGIN_PREFIX}/`) {
    return "/"
  }
  if (url.startsWith(`${DOCS_SITE_ORIGIN_PREFIX}/`)) {
    return url.slice(DOCS_SITE_ORIGIN_PREFIX.length)
  }
  if (url.startsWith(`${DOCS_SITE_ORIGIN_PREFIX}#`)) {
    return `/${url.slice(DOCS_SITE_ORIGIN_PREFIX.length)}`
  }
  return url
}

const rewriteInlines = (inlines: ReadonlyArray<Markdown.Inline>): ReadonlyArray<Markdown.Inline> =>
  inlines.map((inline): Markdown.Inline => {
    switch (inline._tag) {
      case "Link":
        return {
          ...inline,
          url: rewriteDocsSiteUrl(inline.url),
          content: rewriteInlines(inline.content)
        }
      case "Emphasis":
      case "Strong":
      case "Strikethrough":
        return {
          ...inline,
          content: rewriteInlines(inline.content)
        }
      default:
        return inline
    }
  })

const rewriteBlockLinks = (blocks: ReadonlyArray<Markdown.Block>): ReadonlyArray<Markdown.Block> =>
  blocks.map((block): Markdown.Block => {
    switch (block._tag) {
      case "Heading":
      case "Paragraph":
        return { ...block, content: rewriteInlines(block.content) }
      case "List": {
        const [first, ...rest] = block.items
        return {
          ...block,
          items: [
            { ...first, blocks: rewriteBlockLinks(first.blocks) },
            ...rest.map((item) => ({ ...item, blocks: rewriteBlockLinks(item.blocks) }))
          ]
        }
      }
      case "Blockquote":
      case "Island":
        return { ...block, blocks: rewriteBlockLinks(block.blocks) }
      case "Table":
        return {
          ...block,
          headerRow: {
            ...block.headerRow,
            cells: block.headerRow.cells.map((cell) => ({ ...cell, content: rewriteInlines(cell.content) }))
          },
          bodyRows: block.bodyRows.map((row) => ({
            ...row,
            cells: row.cells.map((cell) => ({ ...cell, content: rewriteInlines(cell.content) }))
          }))
        }
      default:
        return block
    }
  })

const rewriteReadmeBlocks = (blocks: ReadonlyArray<Markdown.Block>): ReadonlyArray<Markdown.Block> =>
  rewriteBlockLinks(
    blocks.filter((block) => {
      // Replace the standalone `[API Documentation](https://fiws.github.io/kurogo/)` self-link
      // since users are already on the docs site with dedicated top-level navigation.
      if (block._tag === "Paragraph" && block.content.length === 1) {
        const only = block.content[0]
        if (
          only._tag === "Link" &&
          only.url.replace(/\/$/, "") === DOCS_SITE_ORIGIN_PREFIX &&
          inlineText(only.content).trim() === "API Documentation"
        ) {
          return false
        }
      }
      return true
    })
  )

const stripLeadingSpaces = (spans: Array<TokenSpan>, count: number): Array<TokenSpan> => {
  let remaining = count
  const out: Array<TokenSpan> = []
  for (const span of spans) {
    if (remaining === 0) {
      out.push(span)
      continue
    }
    const text = typeof span === "string" ? span : span[1]
    let stripped = 0
    while (stripped < remaining && stripped < text.length && text[stripped] === " ") {
      stripped++
    }
    remaining -= stripped
    const rest = text.slice(stripped)
    if (rest !== "") {
      out.push(typeof span === "string" ? rest : [span[0], rest])
    }
  }
  return out
}

const stripTrailingChars = (lines: Array<Array<TokenSpan>>, count: number): Array<Array<TokenSpan>> => {
  if (lines.length === 0 || count === 0) return lines
  const last = [...lines[lines.length - 1]]
  let remaining = count
  while (remaining > 0 && last.length > 0) {
    const span = last[last.length - 1]
    const text = typeof span === "string" ? span : span[1]
    if (text.length <= remaining) {
      remaining -= text.length
      last.pop()
    } else {
      const kept = text.slice(0, text.length - remaining)
      last[last.length - 1] = typeof span === "string" ? kept : [span[0], kept]
      remaining = 0
    }
  }
  return [...lines.slice(0, -1), last]
}

const makeTokenizer = (highlighter: Highlighter) => {
  const palette: Array<string> = []
  const paletteIndex = new Map<string, number>()

  const internColor = (color: string): number => {
    const existing = paletteIndex.get(color)
    if (existing !== undefined) return existing
    const idx = palette.length
    palette.push(color)
    paletteIndex.set(color, idx)
    return idx
  }

  const tokenize = (raw: string, lang: string): Array<Array<TokenSpan>> => {
    const result = highlighter.codeToTokens(raw, {
      lang: lang as never,
      themes: { light: "github-light", dark: "github-dark" },
      colorReplacements: COLOR_REPLACEMENTS,
      defaultColor: "light-dark()"
    })
    return result.tokens.map((line) => {
      const spans: Array<TokenSpan> = []
      for (const token of line) {
        const color = token.htmlStyle?.color
        if (!color) {
          spans.push(token.content)
        } else {
          spans.push([internColor(color), token.content])
        }
      }
      return spans
    })
  }

  const highlight = (raw: string, language: string | null): HighlightedCode => {
    const lang = normalizeLanguage(language)
    if (lang === "text") {
      const lines = raw.split("\n").map((line) => (line === "" ? [] : [line]))
      return { language, lines }
    }
    return { language, lines: tokenize(raw, lang) }
  }

  const highlightInterfaceHeader = (header: string): HighlightedCode => {
    const lines = stripTrailingChars(tokenize(`${header} {}`, "ts"), 3)
    return { language: "ts", lines }
  }

  const highlightInterfaceMember = (raw: string): HighlightedCode => {
    const indented = raw.split("\n").map((line) => (line === "" ? "" : `  ${line}`)).join("\n")
    const lines = tokenize(`interface _ {\n${indented}\n}`, "ts")
      .slice(1, -1)
      .map((line) => stripLeadingSpaces(line, 2))
    return { language: "ts", lines }
  }

  const highlightTypeExpression = (raw: string): HighlightedCode => {
    const indented = raw.split("\n").map((line) => (line === "" ? "" : `  ${line}`)).join("\n")
    const lines = tokenize(`type _ =\n${indented}`, "ts")
      .slice(1)
      .map((line) => stripLeadingSpaces(line, 2))
    return { language: "ts", lines }
  }

  return {
    palette,
    highlight,
    highlightInterfaceHeader,
    highlightInterfaceMember,
    highlightTypeExpression
  }
}

const GROUP_ORDER = ["kurogo", "kurogo/browsers", "kurogo/testing", "kurogo/bidi", "kurogo/cdp"]

const groupRank = (group: string): number => {
  const idx = GROUP_ORDER.indexOf(group)
  return idx === -1 ? GROUP_ORDER.length : idx
}

interface RawEntry {
  readonly id: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
  readonly blocks: Array<Markdown.Block>
  readonly members: Array<RawMember>
}

interface RawMember {
  readonly id: string
  readonly name: string
  readonly kind: string | null
  readonly deprecated: boolean
  readonly blocks: Array<Markdown.Block>
}

interface RawCategory {
  readonly id: string
  readonly name: string
  readonly entries: Array<RawEntry>
}

const isTopLevelTsDecl = (code: string): boolean =>
  /^(?:export|declare|type|interface|class|function|const|let|var|namespace|abstract)\b/.test(code.trimStart())

const extractRawSignature = (rawBlocks: ReadonlyArray<Markdown.Block>): string | null => {
  for (let i = 0; i < rawBlocks.length; i++) {
    const block = rawBlocks[i]
    if (isSingleStrongText(block, "Signature")) {
      const next = rawBlocks[i + 1]
      if (next && next._tag === "CodeBlock") {
        return next.value
      }
    }
  }
  return null
}

const finalizeEntryBlocks = (
  rawBlocks: ReadonlyArray<Markdown.Block>,
  relTsPath: string,
  highlight: (raw: string, language: string | null) => HighlightedCode,
  highlightSignature?: (raw: string, language: string | null) => HighlightedCode
): {
  readonly body: Markdown.DocumentEncoded
  readonly codeBlocks: ReadonlyArray<HighlightedCode>
  readonly signature: HighlightedCode | null
  readonly sourceUrl: string | null
  readonly since: string | null
  readonly summary: string
} => {
  const bodyBlocks: Array<Markdown.Block> = []
  let signature: HighlightedCode | null = null
  let sourceUrl: string | null = null
  let since: string | null = null
  const sigHighlighter = highlightSignature ?? highlight

  for (let i = 0; i < rawBlocks.length; i++) {
    const block = rawBlocks[i]
    if (isSingleStrongText(block, "Signature")) {
      const next = rawBlocks[i + 1]
      if (next && next._tag === "CodeBlock") {
        signature = sigHighlighter(next.value, Option.getOrNull(next.language) ?? "ts")
        i++
        continue
      }
    }
    const maybeSource = extractSourceLink(block)
    if (maybeSource !== null) {
      sourceUrl = fixSourceUrl(maybeSource, relTsPath)
      continue
    }
    const maybeSince = extractSince(block)
    if (maybeSince !== null) {
      since = maybeSince
      continue
    }
    bodyBlocks.push(block)
  }

  const firstPara = bodyBlocks.find((b) => b._tag === "Paragraph")
  const summary = firstPara && firstPara._tag === "Paragraph" ? firstSentence(inlineText(firstPara.content)) : ""

  const doc: Markdown.Document = { blocks: bodyBlocks }
  const codeBlocks = collectCodeBlocks(bodyBlocks).map((cb) => highlight(cb.value, Option.getOrNull(cb.language)))

  return {
    body: Markdown.encodeDocument(doc),
    codeBlocks,
    signature,
    sourceUrl,
    since,
    summary
  }
}

const symbolKindPriority = (kind: string | null): number => {
  switch (kind) {
    case "interface":
      return 5
    case "class":
      return 4
    case "type alias":
      return 3
    case "namespace":
      return 1
    default:
      return 2
  }
}

interface ParsedInterfacePlan {
  readonly parsed: ParsedInterface
  readonly layout: "entries" | "properties"
  readonly publicMembers: ReadonlyArray<{
    readonly id: string
    readonly member: ParsedInterfaceMember
  }>
}

interface ModuleDraft {
  readonly slug: string
  readonly name: string
  readonly group: string
  readonly importPath: string
  readonly relTsPath: string
  readonly sourceUrl: string
  readonly moduleSince: string | null
  readonly overviewBlocks: ReadonlyArray<Markdown.Block>
  readonly rawCategories: ReadonlyArray<RawCategory>
  readonly interfacePlans: ReadonlyMap<string, ParsedInterfacePlan>
  readonly entryAnchors: ReadonlyMap<string, { readonly id: string; readonly priority: number }>
  readonly memberAnchors: ReadonlyMap<string, string>
}

const buildMemberSourceLineMap = (
  sourceLines: ReadonlyArray<string> | null,
  entrySourceUrl: string | null
): { readonly baseUrl: string; readonly lineByKey: ReadonlyMap<string, number> } | null => {
  if (sourceLines === null || entrySourceUrl === null) return null
  const match = entrySourceUrl.match(/^(.*)#L(\d+)$/)
  if (!match) return null
  const baseUrl = match[1]
  const startLine = Number.parseInt(match[2], 10)
  if (!Number.isFinite(startLine) || startLine < 1 || startLine > sourceLines.length) return null

  const slice = sourceLines.slice(startLine - 1).join("\n")
  const parsed = parseInterfaceSignature(slice)
  if (parsed === null) return null

  const lineByKey = new Map<string, number>()
  for (const m of parsed.members) {
    const key = `${m.kind}:${m.name}`
    if (!lineByKey.has(key)) {
      lineByKey.set(key, startLine + m.lineOffset)
    }
  }
  return { baseUrl, lineByKey }
}

export const buildDocsSiteData = async (repoRoot: string): Promise<DocsSiteData> => {
  const kurogoDir = path.join(repoRoot, "packages/kurogo")
  const modulesDir = path.join(kurogoDir, "docs/modules")
  const pkgJsonPath = path.join(kurogoDir, "package.json")
  const docgenJsonPath = path.join(kurogoDir, "docgen.json")
  const readmePath = path.join(kurogoDir, "README.md")
  const testRunnerPath = path.join(repoRoot, "packages/docs-site/content/test-runner.md")
  const troubleshootingPath = path.join(repoRoot, "packages/docs-site/content/troubleshooting.md")

  if (!fs.existsSync(modulesDir)) {
    throw new Error(
      `No generated docs found in ${modulesDir}. Run "pnpm docgen" first.`
    )
  }

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
    readonly name: string
    readonly version: string
    readonly description: string
  }
  const docgenConfig = JSON.parse(fs.readFileSync(docgenJsonPath, "utf8")) as {
    readonly projectHomepage?: string
    readonly srcLink?: string
  }
  const repoUrl = docgenConfig.projectHomepage ?? "https://github.com/fiws/kurogo"
  const srcLinkBase = (docgenConfig.srcLink ?? `${repoUrl}/tree/main/packages/kurogo/src/`).replace(/\/?$/, "/")

  const highlighter = await createHighlighter({
    themes: ["github-light", "github-dark"],
    langs: ["ts", "tsx", "js", "jsx", "sh", "bash", "json", "html", "css", "yaml", "dockerfile"]
  })

  try {
    const {
      palette,
      highlight,
      highlightInterfaceHeader,
      highlightInterfaceMember,
      highlightTypeExpression
    } = makeTokenizer(highlighter)

    const buildGuidePageData = (options: {
      readonly filePath: string
      readonly defaultTitle: string
      readonly defaultDescription: string
      readonly transformBlocks?: (blocks: ReadonlyArray<Markdown.Block>) => ReadonlyArray<Markdown.Block>
      readonly prependToc?: ReadonlyArray<TocEntry>
    }): GuidePageData => {
      const raw = fs.readFileSync(options.filePath, "utf8")
      const parsed = MarkdownParser.parseMarkdownLenient(raw, { islands: {} })
      const blocks = options.transformBlocks ? options.transformBlocks(parsed.document.blocks) : parsed.document.blocks
      const slugger = createSlugger()
      const headings = collectHeadings(blocks)
      const headingIds: Array<string> = []
      const toc: Array<TocEntry> = []
      let title = options.defaultTitle

      for (const heading of headings) {
        const text = inlineText(heading.content).trim()
        const id = slugger(text)
        headingIds.push(id)
        if (heading.level === 1 && title === options.defaultTitle) {
          title = text
        } else if (heading.level === 2 || heading.level === 3) {
          toc.push({ id, text, depth: heading.level })
        }
      }

      const firstPara = blocks.find((b) => b._tag === "Paragraph")
      const description = firstPara && firstPara._tag === "Paragraph"
        ? firstSentence(inlineText(firstPara.content))
        : options.defaultDescription

      const codeBlocks = collectCodeBlocks(blocks).map((cb) => highlight(cb.value, Option.getOrNull(cb.language)))

      return {
        title,
        description,
        document: Markdown.encodeDocument({ blocks }),
        headingIds,
        codeBlocks,
        toc: options.prependToc ? [...options.prependToc, ...toc] : toc
      }
    }

    // 1. Parse README.md for the Home / Guide page
    const guide = buildGuidePageData({
      filePath: readmePath,
      defaultTitle: pkg.name,
      defaultDescription: pkg.description,
      transformBlocks: rewriteReadmeBlocks,
      prependToc: [{ id: "interactive-demo", text: "Interactive demo", depth: 2 }]
    })

    // 1b. Parse Test Runner guide
    const testRunner = buildGuidePageData({
      filePath: testRunnerPath,
      defaultTitle: "Effect-Native Test Runner (kurogo/testing)",
      defaultDescription:
        "Four-tier monotonic harnesses, lexical branching Spec.given fixtures, compile-time clock isolation, managed servers, Play/Workbench integration, and structured reporting."
    })

    // 1c. Parse CI & Troubleshooting guide
    const troubleshooting = buildGuidePageData({
      filePath: troubleshootingPath,
      defaultTitle: "CI & Troubleshooting",
      defaultDescription: "CI setup, Docker images, Linux sandbox flags, and common launch error fixes."
    })

    // 2. Discover & parse all generated docgen module markdown files (Pass 1: structure + symbol index)
    const mdFiles = Array.from(fs.globSync("**/*.ts.md", { cwd: modulesDir }))
      .map((rel) => rel.split(path.sep).join("/"))
      .sort()

    if (mdFiles.length === 0) {
      throw new Error(
        `No *.ts.md files found in ${modulesDir}. Run "pnpm docgen" first.`
      )
    }

    const searchIndex: Array<SearchItem> = [
      {
        id: "guide:playground",
        title: "Interactive Playground",
        subtitle: "Live sandbox · Run Kurogo in the browser",
        kind: "guide",
        path: "/playground",
        hash: null,
        keywords: "playground demo interactive sandbox locator intercept dialog play strict mode live"
      },
      {
        id: "guide:test-runner",
        title: testRunner.title,
        subtitle: "Guide · Harnesses, Spec, Assert, ServerHarness, PlayHarness, Runner",
        kind: "guide",
        path: "/test-runner",
        hash: null,
        keywords:
          "test runner kurogo/testing harness spec given assert serverharness playharness reporter runner manifest matrix profile clock"
      },
      {
        id: "guide:troubleshooting",
        title: troubleshooting.title,
        subtitle: "Guide · GitHub Actions, Docker, Linux sandbox, and launch errors",
        kind: "guide",
        path: "/troubleshooting",
        hash: null,
        keywords:
          "troubleshooting ci docker linux container no-sandbox sandbox github actions shared libraries timeout tinybrowser chromium"
      }
    ]

    for (const tocItem of guide.toc) {
      if (tocItem.depth === 2) {
        searchIndex.push({
          id: `guide:${tocItem.id}`,
          title: tocItem.text,
          subtitle: "Guide",
          kind: "guide",
          path: "/",
          hash: tocItem.id,
          keywords: `guide readme ${tocItem.text}`
        })
      }
    }

    for (const tocItem of testRunner.toc) {
      if (tocItem.depth === 2) {
        searchIndex.push({
          id: `test-runner:${tocItem.id}`,
          title: tocItem.text,
          subtitle: testRunner.title,
          kind: "guide",
          path: "/test-runner",
          hash: tocItem.id,
          keywords: `test runner kurogo/testing harness spec given assert ${tocItem.text}`
        })
      }
    }

    for (const tocItem of troubleshooting.toc) {
      if (tocItem.depth === 2) {
        searchIndex.push({
          id: `troubleshooting:${tocItem.id}`,
          title: tocItem.text,
          subtitle: troubleshooting.title,
          kind: "guide",
          path: "/troubleshooting",
          hash: tocItem.id,
          keywords: `troubleshooting ci docker linux sandbox ${tocItem.text}`
        })
      }
    }

    const drafts: Array<ModuleDraft> = []
    const draftsByName = new Map<string, Array<ModuleDraft>>()

    for (const relMd of mdFiles) {
      const relTsPath = relMd.replace(/\.md$/, "") // e.g. "testing/Play.ts" or "Browser.ts"
      const slug = relTsPath.replace(/\.ts$/, "") // e.g. "testing/Play" or "Browser"
      const segments = slug.split("/")
      const name = segments[segments.length - 1]
      const subdir = segments.length > 1 ? segments.slice(0, -1).join("/") : null
      const group = subdir === null ? pkg.name : `${pkg.name}/${subdir}`
      const importPath = group
      const sourceUrl = `${srcLinkBase}${relTsPath}`

      const raw = fs.readFileSync(path.join(modulesDir, relMd), "utf8")
      const parsed = MarkdownParser.parseMarkdownLenient(raw, {
        islands: {},
        frontmatter: DocgenFrontmatter
      })

      const blocks = parsed.document.blocks
      const slugger = createSlugger()
      const overviewBlocks: Array<Markdown.Block> = []
      const rawCategories: Array<RawCategory> = []

      let inOverview = true
      let moduleSince: string | null = null
      let currentCategory: RawCategory | null = null
      let currentEntry: RawEntry | null = null
      let currentMember: RawMember | null = null

      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i]

        // Skip leading `## <Name>.ts overview` heading
        if (i === 0 && block._tag === "Heading" && block.level === 2) {
          const text = inlineText(block.content).trim()
          if (text.endsWith(" overview")) {
            continue
          }
        }

        // Skip docgen's inline `--- / ## Exports Grouped by Category / list / ---` block
        if (
          inOverview &&
          block._tag === "ThematicBreak" &&
          blocks[i + 1]?._tag === "Heading" &&
          inlineText((blocks[i + 1] as Markdown.Heading).content).trim() === "Exports Grouped by Category"
        ) {
          inOverview = false
          i += 1
          if (blocks[i + 1]?._tag === "List") i += 1
          if (blocks[i + 1]?._tag === "ThematicBreak") i += 1
          continue
        }

        if (block._tag === "Heading" && block.level === 1) {
          inOverview = false
          const catName = inlineText(block.content).trim()
          currentCategory = {
            id: slugger(catName),
            name: catName,
            entries: []
          }
          rawCategories.push(currentCategory)
          currentEntry = null
          currentMember = null
          continue
        }

        if (inOverview) {
          const maybeSince = extractSince(block)
          if (maybeSince !== null) {
            moduleSince = maybeSince
            continue
          }
          overviewBlocks.push(block)
          continue
        }

        if (block._tag === "Heading" && block.level === 2 && currentCategory !== null) {
          const meta = parseHeadingMeta(block)
          currentEntry = {
            id: slugger(meta.fullText),
            name: meta.name,
            kind: meta.kind,
            deprecated: meta.deprecated,
            blocks: [],
            members: []
          }
          currentCategory.entries.push(currentEntry)
          currentMember = null
          continue
        }

        if (block._tag === "Heading" && block.level >= 3 && currentEntry !== null) {
          const meta = parseHeadingMeta(block)
          currentMember = {
            id: slugger(meta.fullText),
            name: meta.name,
            kind: meta.kind,
            deprecated: meta.deprecated,
            blocks: []
          }
          currentEntry.members.push(currentMember)
          continue
        }

        if (currentMember !== null) {
          currentMember.blocks.push(block)
        } else if (currentEntry !== null) {
          currentEntry.blocks.push(block)
        } else {
          overviewBlocks.push(block)
        }
      }

      const entryAnchors = new Map<string, { readonly id: string; readonly priority: number }>()
      const memberAnchors = new Map<string, string>()
      const interfacePlans = new Map<string, ParsedInterfacePlan>()

      for (const rawCat of rawCategories) {
        for (const rawEntry of rawCat.entries) {
          const priority = symbolKindPriority(rawEntry.kind)
          const existing = entryAnchors.get(rawEntry.name)
          if (!existing || priority > existing.priority) {
            entryAnchors.set(rawEntry.name, { id: rawEntry.id, priority })
          }

          for (const rawMember of rawEntry.members) {
            memberAnchors.set(`${rawEntry.name}.${rawMember.name}`, rawMember.id)
          }

          if (rawEntry.kind === "interface" && rawEntry.members.length === 0) {
            const rawSigText = extractRawSignature(rawEntry.blocks)
            if (rawSigText !== null) {
              const parsedIface = parseInterfaceSignature(rawSigText)
              if (parsedIface !== null) {
                const publicMembers = parsedIface.members.filter((m) => !m.isComputed)
                if (publicMembers.length > 0 && (parsedIface.hasMethods || parsedIface.hasDocumentedMembers)) {
                  const plannedMembers = publicMembers.map((member) => {
                    const id = slugger(
                      member.kind === "call"
                        ? `${rawEntry.name}-call`
                        : `${rawEntry.name}-${member.name}`
                    )
                    if (member.kind !== "call") {
                      memberAnchors.set(`${rawEntry.name}.${member.name}`, id)
                    }
                    return { id, member }
                  })
                  interfacePlans.set(rawEntry.id, {
                    parsed: parsedIface,
                    layout: parsedIface.hasMethods ? "entries" : "properties",
                    publicMembers: plannedMembers
                  })
                }
              }
            }
          }
        }
      }

      const draft: ModuleDraft = {
        slug,
        name,
        group,
        importPath,
        relTsPath,
        sourceUrl,
        moduleSince,
        overviewBlocks,
        rawCategories,
        interfacePlans,
        entryAnchors,
        memberAnchors
      }
      drafts.push(draft)
      const list = draftsByName.get(name) ?? []
      list.push(draft)
      draftsByName.set(name, list)
    }

    const pickModuleByName = (modName: string, currentGroup: string): ModuleDraft | null => {
      const candidates = draftsByName.get(modName)
      if (!candidates || candidates.length === 0) return null
      return (
        candidates.find((c) => c.group === currentGroup) ??
          candidates.find((c) => c.group === pkg.name) ??
          candidates[0]
      )
    }

    const makeLinkResolver = (currentDraft: ModuleDraft) => (target: string, label: string): string => {
      const renderText = label === target && !label.includes(" ") ? `\`${label}\`` : label
      const linkTo = (targetSlug: string, hash: string | null): string => {
        if (targetSlug === currentDraft.slug && hash !== null) {
          return `[${renderText}](#${hash})`
        }
        const href = hash ? `/modules/${targetSlug}#${hash}` : `/modules/${targetSlug}`
        return `[${renderText}](${href})`
      }

      if (!target.includes(".")) {
        const localEntry = currentDraft.entryAnchors.get(target)
        if (localEntry) return linkTo(currentDraft.slug, localEntry.id)
        const targetMod = pickModuleByName(target, currentDraft.group)
        if (targetMod) return linkTo(targetMod.slug, null)
        return `\`${label}\``
      }

      const parts = target.split(".")
      const targetMod = pickModuleByName(parts[0], currentDraft.group)
      if (targetMod) {
        if (parts.length === 2) {
          const entry = targetMod.entryAnchors.get(parts[1])
          if (entry) return linkTo(targetMod.slug, entry.id)
        } else if (parts.length === 3) {
          const memberId = targetMod.memberAnchors.get(`${parts[1]}.${parts[2]}`)
          if (memberId) return linkTo(targetMod.slug, memberId)
          const entry = targetMod.entryAnchors.get(parts[1])
          if (entry) return linkTo(targetMod.slug, entry.id)
        }
      }

      if (parts.length === 2) {
        const localMemberId = currentDraft.memberAnchors.get(target)
        if (localMemberId) return linkTo(currentDraft.slug, localMemberId)
      }

      return `\`${label}\``
    }

    const formatCategoryName = (rawName: string): string => {
      const trimmed = rawName.trim()
      if (trimmed === "") return trimmed
      return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
    }

    const highlightDocgenMemberSignature = (raw: string, language: string | null): HighlightedCode => {
      const lang = normalizeLanguage(language)
      if (lang === "ts" && !isTopLevelTsDecl(raw)) {
        return highlightInterfaceMember(raw)
      }
      return highlight(raw, language)
    }

    // Pass 2: finalize modules with resolved member docs, source line links, TOC, and search
    const rawModules: Array<ModulePageData> = []

    for (const draft of drafts) {
      const {
        slug,
        name,
        group,
        importPath,
        relTsPath,
        sourceUrl,
        moduleSince,
        overviewBlocks,
        rawCategories,
        interfacePlans
      } = draft

      const resolveLink = makeLinkResolver(draft)
      const tsFilePath = path.join(kurogoDir, "src", relTsPath)
      const sourceLines = fs.existsSync(tsFilePath) ? fs.readFileSync(tsFilePath, "utf8").split("\n") : null

      const firstOverviewPara = overviewBlocks.find((b) => b._tag === "Paragraph")
      const summary = firstOverviewPara && firstOverviewPara._tag === "Paragraph"
        ? firstSentence(inlineText(firstOverviewPara.content))
        : ""

      const overviewSlugger = createSlugger()
      const overviewHeadingIds = collectHeadings(overviewBlocks).map((h) =>
        overviewSlugger(inlineText(h.content).trim())
      )
      const overviewCodeBlocks = collectCodeBlocks(overviewBlocks).map((cb) =>
        highlight(cb.value, Option.getOrNull(cb.language))
      )

      const toc: Array<TocEntry> = []
      const categories: Array<ModuleCategory> = []

      for (const rawCat of rawCategories) {
        const displayName = formatCategoryName(rawCat.name)
        toc.push({ id: rawCat.id, text: displayName, depth: 2, mono: false })
        const exportsList: Array<ModuleExport> = []

        for (const rawEntry of rawCat.entries) {
          toc.push({ id: rawEntry.id, text: rawEntry.name, depth: 3, mono: true })
          const finalized = finalizeEntryBlocks(rawEntry.blocks, relTsPath, highlight)
          const plan = interfacePlans.get(rawEntry.id)

          if (plan !== undefined) {
            const lineInfo = buildMemberSourceLineMap(sourceLines, finalized.sourceUrl)
            const members: Array<ExportMember> = plan.publicMembers.map(({ id: memberId, member }) => {
              let bodyDoc: Markdown.Document = { blocks: [] }
              let memberCodeBlocks: ReadonlyArray<HighlightedCode> = []
              let memberSummary = ""

              if (member.jsdoc !== null) {
                const linkedMd = resolveJsDocLinks(member.jsdoc, resolveLink)
                const parsedMd = MarkdownParser.parseMarkdownLenient(linkedMd, { islands: {} })
                bodyDoc = parsedMd.document
                memberCodeBlocks = collectCodeBlocks(bodyDoc.blocks).map((cb) =>
                  highlight(cb.value, Option.getOrNull(cb.language))
                )
                const firstPara = bodyDoc.blocks.find((b) => b._tag === "Paragraph")
                memberSummary = firstPara && firstPara._tag === "Paragraph"
                  ? firstSentence(inlineText(firstPara.content))
                  : ""
              }

              const memberSignature = plan.layout === "properties" && member.typeSignature !== null
                ? highlightTypeExpression(member.typeSignature)
                : highlightInterfaceMember(member.signature)

              const memberLine = lineInfo?.lineByKey.get(`${member.kind}:${member.name}`)
              const memberSourceUrl = lineInfo && memberLine !== undefined
                ? `${lineInfo.baseUrl}#L${memberLine}`
                : null

              if (plan.layout === "entries") {
                toc.push({ id: memberId, text: member.name, depth: 4, mono: true })
              }

              const searchTitle = member.kind === "call"
                ? member.name
                : `${rawEntry.name}.${member.name}`

              searchIndex.push({
                id: `member:${slug}:${memberId}`,
                title: searchTitle,
                subtitle: `${name} · ${member.kind}`,
                kind: "member",
                path: `/modules/${slug}`,
                hash: memberId,
                keywords: `${name} ${rawEntry.name} ${member.name} ${importPath} ${member.kind} ${memberSummary}`
              })

              return {
                id: memberId,
                name: member.name,
                kind: member.kind,
                deprecated: member.deprecated,
                optional: member.optional,
                body: Markdown.encodeDocument(bodyDoc),
                codeBlocks: memberCodeBlocks,
                signature: memberSignature,
                sourceUrl: memberSourceUrl,
                since: member.since
              }
            })

            exportsList.push({
              id: rawEntry.id,
              name: rawEntry.name,
              kind: rawEntry.kind,
              deprecated: rawEntry.deprecated,
              body: finalized.body,
              codeBlocks: finalized.codeBlocks,
              signature: highlightInterfaceHeader(plan.parsed.header),
              rawSignature: finalized.signature,
              memberLayout: plan.layout,
              sourceUrl: finalized.sourceUrl,
              since: finalized.since,
              members
            })
          } else {
            const members: Array<ExportMember> = rawEntry.members.map((rawMember) => {
              const memberFinalized = finalizeEntryBlocks(
                rawMember.blocks,
                relTsPath,
                highlight,
                highlightDocgenMemberSignature
              )
              return {
                id: rawMember.id,
                name: rawMember.name,
                kind: rawMember.kind,
                deprecated: rawMember.deprecated,
                body: memberFinalized.body,
                codeBlocks: memberFinalized.codeBlocks,
                signature: memberFinalized.signature,
                sourceUrl: memberFinalized.sourceUrl,
                since: memberFinalized.since
              }
            })

            exportsList.push({
              id: rawEntry.id,
              name: rawEntry.name,
              kind: rawEntry.kind,
              deprecated: rawEntry.deprecated,
              body: finalized.body,
              codeBlocks: finalized.codeBlocks,
              signature: finalized.signature,
              sourceUrl: finalized.sourceUrl,
              since: finalized.since,
              members
            })
          }

          searchIndex.push({
            id: `symbol:${slug}:${rawEntry.id}`,
            title: rawEntry.name,
            subtitle: `${name} · ${displayName}`,
            kind: "symbol",
            path: `/modules/${slug}`,
            hash: rawEntry.id,
            keywords: `${name} ${importPath} ${rawCat.name} ${rawEntry.kind ?? ""} ${finalized.summary}`
          })
        }

        categories.push({
          id: rawCat.id,
          name: displayName,
          exports: exportsList
        })
      }

      const importLine = `import { ${name} } from "${importPath}"`

      rawModules.push({
        slug,
        name,
        group,
        importPath,
        sourceUrl,
        summary,
        since: moduleSince,
        importCode: highlight(importLine, "ts"),
        overview: Markdown.encodeDocument({ blocks: overviewBlocks }),
        overviewCodeBlocks,
        overviewHeadingIds,
        categories,
        toc,
        prevSlug: null,
        nextSlug: null
      })
    }

    // 3. Sort modules by group order then alphabetically by name
    rawModules.sort((a, b) => groupRank(a.group) - groupRank(b.group) || a.name.localeCompare(b.name))

    // Wire prev/next slugs and assemble groups + lookup table
    const modulesBySlug: Record<string, ModulePageData> = {}
    const modules: Array<ModuleSummary> = []
    const groupMap = new Map<string, Array<ModuleSummary>>()

    for (let i = 0; i < rawModules.length; i++) {
      const mod = rawModules[i]
      const linked: ModulePageData = {
        ...mod,
        prevSlug: i > 0 ? rawModules[i - 1].slug : null,
        nextSlug: i < rawModules.length - 1 ? rawModules[i + 1].slug : null
      }
      modulesBySlug[mod.slug] = linked

      const summaryItem: ModuleSummary = {
        slug: mod.slug,
        name: mod.name,
        group: mod.group,
        importPath: mod.importPath,
        sourceUrl: mod.sourceUrl,
        summary: mod.summary,
        since: mod.since
      }
      modules.push(summaryItem)

      const list = groupMap.get(mod.group) ?? []
      list.push(summaryItem)
      groupMap.set(mod.group, list)

      searchIndex.push({
        id: `module:${mod.slug}`,
        title: mod.name,
        subtitle: `${mod.importPath} · module`,
        kind: "module",
        path: `/modules/${mod.slug}`,
        hash: null,
        keywords: `${mod.slug} ${mod.importPath} ${mod.summary}`
      })
    }

    const groups: Array<ModuleGroup> = Array.from(groupMap.entries())
      .sort(([a], [b]) => groupRank(a) - groupRank(b) || a.localeCompare(b))
      .map(([group, groupModules]) => ({
        id: group.replaceAll("/", "-"),
        label: group,
        importPath: group,
        modules: groupModules
      }))

    return {
      packageName: pkg.name,
      packageVersion: pkg.version,
      packageDescription: pkg.description,
      repoUrl,
      palette,
      guide,
      testRunner,
      troubleshooting,
      groups,
      modules,
      modulesBySlug,
      searchIndex
    }
  } finally {
    highlighter.dispose()
  }
}

export const docsPlugin = (repoRoot: string): Plugin => {
  let cached: Promise<DocsSiteData> | undefined
  let isBuild = false

  return {
    name: "kurogo:docs",
    sharedDuringBuild: true,
    configResolved(config) {
      isBuild = config.command === "build"
    },
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_VIRTUAL_ID : undefined
    },
    async load(id) {
      if (id !== RESOLVED_VIRTUAL_ID) return
      const kurogoDir = path.join(repoRoot, "packages/kurogo")
      const readmePath = path.join(kurogoDir, "README.md")
      const testRunnerPath = path.join(repoRoot, "packages/docs-site/content/test-runner.md")
      const troubleshootingPath = path.join(repoRoot, "packages/docs-site/content/troubleshooting.md")
      const modulesDir = path.join(kurogoDir, "docs/modules")
      this.addWatchFile(readmePath)
      this.addWatchFile(testRunnerPath)
      this.addWatchFile(troubleshootingPath)
      if (fs.existsSync(modulesDir)) {
        for (const rel of fs.globSync("**/*.ts.md", { cwd: modulesDir })) {
          this.addWatchFile(path.join(modulesDir, rel))
        }
      }
      const data = isBuild
        ? await (cached ??= buildDocsSiteData(repoRoot))
        : await buildDocsSiteData(repoRoot)
      return `export const docsData = ${JSON.stringify(data)}\n`
    }
  }
}
