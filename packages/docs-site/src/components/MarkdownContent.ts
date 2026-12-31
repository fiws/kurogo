import * as Option from "effect/Option"
import type * as Html from "effect/ui/html/Html"
import * as Markdown from "effect/ui/html/Markdown"
import { PreviewCardTrigger } from "effect/ui/kit/PreviewCard"
import { docsData } from "virtual:docs"
import type { HighlightedCode } from "../domain/DocsData.ts"
import {
  LINK_PREVIEW_CLOSE_DELAY_MS,
  LINK_PREVIEW_OPEN_DELAY_MS,
  LINK_PREVIEW_POPUP_ID,
  makePreviewTriggerId,
  parsePreviewTarget,
  resolveLinkPreview
} from "../domain/LinkPreview.ts"
import { resolveSiteHref } from "../domain/Routes.ts"
import { renderHighlightedCode } from "./CodeBlock.ts"

const headingElement = <M>(h: Html.H<M>, level: Markdown.HeadingLevel) => {
  switch (level) {
    case 1:
      return h.h1
    case 2:
      return h.h2
    case 3:
      return h.h3
    case 4:
      return h.h4
    case 5:
      return h.h5
    case 6:
      return h.h6
  }
}

const isExternalUrl = (url: string): boolean => url.startsWith("http://") || url.startsWith("https://")

export const renderMarkdown = <M>(
  h: Html.H<M>,
  encoded: Markdown.DocumentEncoded,
  options: {
    readonly keyPrefix: string
    readonly palette: ReadonlyArray<string>
    readonly codeBlocks: ReadonlyArray<HighlightedCode>
    readonly headingIds?: ReadonlyArray<string>
    readonly headingLevelOffset?: number
    readonly currentModuleSlug?: string | null
    readonly disablePreviews?: boolean
  }
) => {
  const doc = Markdown.decodeDocument(encoded)
  let headingCursor = 0
  let linkCursor = 0
  const offset = options.headingLevelOffset ?? 0

  return h.div.class("prose").children(
    Markdown.viewBlocks(h, doc, {
      views: {
        Heading: (h, node, content) => {
          const id = options.headingIds?.[headingCursor++]
          const rawLevel = Math.min(6, Math.max(1, node.level + offset)) as Markdown.HeadingLevel
          const tag = headingElement(h, rawLevel)
          if (id && rawLevel >= 2 && rawLevel <= 4) {
            return tag
              .id(id)
              .class("prose-heading")
              .children(
                content,
                h.a
                  .class("heading-anchor")
                  .attrs({
                    href: `#${id}`,
                    "aria-label": "Link to section"
                  })
                  .children("#")
              )
          }
          return id ? tag.id(id).children(content) : tag.children(content)
        },
        CodeBlock: (h, node, index) => {
          const highlighted = options.codeBlocks[index]
          if (highlighted) {
            return renderHighlightedCode(h, highlighted, options.palette, {
              key: `${options.keyPrefix}-code-${index}`
            })
          }
          const lang = Option.getOrNull(node.language)
          return renderHighlightedCode(
            h,
            {
              language: lang,
              lines: node.value.split("\n").map((line) => (line === "" ? [] : [line]))
            },
            options.palette,
            { key: `${options.keyPrefix}-code-${index}` }
          )
        },
        Table: (h, _node, headerRow, bodyRows) =>
          h.div.class("table-wrap").children(
            h.table.children(
              h.thead.children(headerRow),
              bodyRows.length > 0 ? h.tbody.children(bodyRows) : undefined
            )
          ),
        Link: (h, node, content) => {
          const external = isExternalUrl(node.url)
          if (external) {
            return h.a
              .attrs({
                href: node.url,
                ...(Option.isSome(node.title) ? { title: node.title.value } : {}),
                target: "_blank",
                rel: "noopener noreferrer"
              })
              .children(content)
          }

          const href = resolveSiteHref(node.url)
          const titleAttr = Option.isSome(node.title) ? { title: node.title.value } : {}
          if (!options.disablePreviews) {
            const target = parsePreviewTarget(node.url, options.currentModuleSlug ?? null)
            if (target !== null && resolveLinkPreview(docsData, target) !== null) {
              const triggerId = makePreviewTriggerId(target, `${options.keyPrefix}-${linkCursor++}`)
              return PreviewCardTrigger(h, {
                element: h.a.attrs({
                  id: triggerId,
                  href,
                  ...titleAttr
                }),
                props: {
                  open: false,
                  popupId: LINK_PREVIEW_POPUP_ID,
                  delay: LINK_PREVIEW_OPEN_DELAY_MS,
                  closeDelay: LINK_PREVIEW_CLOSE_DELAY_MS
                }
              }).children(content)
            }
          }

          return h.a
            .attrs({
              href,
              ...titleAttr
            })
            .children(content)
        }
      }
    })
  )
}
