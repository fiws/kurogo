import * as Markdown from "effect/ui/html/Markdown"
import type { DocsSiteData, HighlightedCode } from "./DocsData.ts"
import { moduleHref } from "./Routes.ts"

export const LINK_PREVIEW_POPUP_ID = "docs-link-preview"
export const LINK_PREVIEW_OPEN_DELAY_MS = 700
export const LINK_PREVIEW_CLOSE_DELAY_MS = 180

const TRIGGER_PREFIX = "docs-lp"

export interface PreviewTarget {
  readonly slug: string
  readonly hash: string | null
}

export interface LinkPreviewMemberItem {
  readonly name: string
  readonly kind: string | null
  readonly optional: boolean
  readonly deprecated: boolean
  readonly summary: string
  readonly href: string
}

export interface LinkPreviewData {
  readonly kind: "module" | "export" | "member"
  readonly title: string
  readonly owner: string | null
  readonly moduleName: string
  readonly importPath: string
  readonly badge: string | null
  readonly since: string | null
  readonly deprecated: boolean
  readonly sourceUrl: string | null
  readonly href: string
  readonly ctaLabel: string
  readonly signature: HighlightedCode | null
  readonly body: Markdown.DocumentEncoded
  readonly codeBlocks: ReadonlyArray<HighlightedCode>
  readonly membersLabel: string | null
  readonly members: ReadonlyArray<LinkPreviewMemberItem>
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

const firstSentence = (text: string): string => {
  const normalized = text.replaceAll(/\s+/g, " ").trim()
  if (normalized === "") return ""
  const match = normalized.match(/^(.+?[.!?])(?:\s|$)/)
  const sentence = match ? match[1] : normalized
  return sentence.length > 140 ? `${sentence.slice(0, 137).trimEnd()}…` : sentence
}

const summarizeDocument = (encoded: Markdown.DocumentEncoded): string => {
  if (encoded.blocks.length === 0) return ""
  const doc = Markdown.decodeDocument(encoded)
  const firstPara = doc.blocks.find((block) => block._tag === "Paragraph")
  if (!firstPara || firstPara._tag !== "Paragraph") return ""
  return firstSentence(inlineText(firstPara.content))
}

export const parsePreviewTarget = (
  url: string,
  currentModuleSlug: string | null
): PreviewTarget | null => {
  if (url.startsWith("#")) {
    if (currentModuleSlug === null) return null
    const hash = url.slice(1).trim()
    return hash === "" ? null : { slug: currentModuleSlug, hash }
  }
  if (!url.startsWith("/modules/")) {
    return null
  }
  const rest = url.slice("/modules/".length)
  const hashIdx = rest.indexOf("#")
  const rawSlug = hashIdx === -1 ? rest : rest.slice(0, hashIdx)
  const rawHash = hashIdx === -1 ? null : rest.slice(hashIdx + 1).trim() || null
  const slug = rawSlug.trim()
  if (slug === "") return null
  return { slug, hash: rawHash }
}

export const makePreviewTriggerId = (target: PreviewTarget, uniqueKey: string): string => {
  const encodedSlug = encodeURIComponent(target.slug)
  const encodedHash = target.hash === null ? "" : encodeURIComponent(target.hash)
  return `${TRIGGER_PREFIX}:${encodedSlug}:${encodedHash}:${uniqueKey}`
}

export const parsePreviewTriggerId = (triggerId: string): PreviewTarget | null => {
  const firstSep = triggerId.indexOf(":")
  if (firstSep === -1 || triggerId.slice(0, firstSep) !== TRIGGER_PREFIX) return null
  const secondSep = triggerId.indexOf(":", firstSep + 1)
  if (secondSep === -1) return null
  const thirdSep = triggerId.indexOf(":", secondSep + 1)
  if (thirdSep === -1) return null
  try {
    const slug = decodeURIComponent(triggerId.slice(firstSep + 1, secondSep))
    if (slug === "") return null
    const rawHash = triggerId.slice(secondSep + 1, thirdSep)
    const hash = rawHash === "" ? null : decodeURIComponent(rawHash)
    return { slug, hash }
  } catch {
    return null
  }
}

export const resolveLinkPreview = (
  data: DocsSiteData,
  target: PreviewTarget
): LinkPreviewData | null => {
  const mod = data.modulesBySlug[target.slug]
  if (!mod) return null

  if (target.hash === null) {
    const exportItems: Array<LinkPreviewMemberItem> = []
    for (const category of mod.categories) {
      for (const entry of category.exports) {
        exportItems.push({
          name: entry.name,
          kind: entry.kind,
          optional: false,
          deprecated: entry.deprecated,
          summary: summarizeDocument(entry.body),
          href: moduleHref(mod.slug, entry.id)
        })
      }
    }
    return {
      kind: "module",
      title: mod.name,
      owner: null,
      moduleName: mod.name,
      importPath: mod.importPath,
      badge: "module",
      since: mod.since,
      deprecated: false,
      sourceUrl: mod.sourceUrl,
      href: moduleHref(mod.slug),
      ctaLabel: "Open module",
      signature: mod.importCode,
      body: mod.overview,
      codeBlocks: mod.overviewCodeBlocks,
      membersLabel: exportItems.length > 0 ? `Exports (${exportItems.length})` : null,
      members: exportItems
    }
  }

  for (const category of mod.categories) {
    for (const entry of category.exports) {
      if (entry.id === target.hash) {
        const members: Array<LinkPreviewMemberItem> = entry.members.map((member) => ({
          name: member.name,
          kind: member.kind,
          optional: member.optional === true,
          deprecated: member.deprecated,
          summary: summarizeDocument(member.body),
          href: moduleHref(mod.slug, member.id)
        }))
        return {
          kind: "export",
          title: entry.name,
          owner: null,
          moduleName: mod.name,
          importPath: mod.importPath,
          badge: entry.kind,
          since: entry.since ?? mod.since,
          deprecated: entry.deprecated,
          sourceUrl: entry.sourceUrl,
          href: moduleHref(mod.slug, entry.id),
          ctaLabel: "View full docs",
          signature: entry.signature,
          body: entry.body,
          codeBlocks: entry.codeBlocks,
          membersLabel: members.length > 0 ? `Members (${members.length})` : null,
          members
        }
      }

      for (const member of entry.members) {
        if (member.id === target.hash) {
          return {
            kind: "member",
            title: member.name,
            owner: entry.name,
            moduleName: mod.name,
            importPath: mod.importPath,
            badge: member.kind,
            since: member.since ?? entry.since ?? mod.since,
            deprecated: member.deprecated,
            sourceUrl: member.sourceUrl,
            href: moduleHref(mod.slug, member.id),
            ctaLabel: "View full docs",
            signature: member.signature,
            body: member.body,
            codeBlocks: member.codeBlocks,
            membersLabel: null,
            members: []
          }
        }
      }
    }
  }

  return null
}
