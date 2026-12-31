import * as Schema from "effect/Schema"
import * as Html from "effect/ui/html/Html"
import { PreviewCard } from "effect/ui/kit/PreviewCard"
import * as UiSchema from "effect/ui/UiSchema"
import { docsData } from "virtual:docs"
import {
  LINK_PREVIEW_POPUP_ID,
  type LinkPreviewData,
  parsePreviewTriggerId,
  resolveLinkPreview
} from "../domain/LinkPreview.ts"
import { renderHighlightedTokens } from "./CodeBlock.ts"
import { ArrowUpRightIcon, ChevronRightIcon } from "./Icons.ts"
import { renderMarkdown } from "./MarkdownContent.ts"

const MAX_VISIBLE_MEMBERS = 16

const LinkPreviewMessage = UiSchema.TaggedEnum({
  RequestedOpen: { triggerId: Schema.NullOr(Schema.String) },
  RequestedClose: {},
  Settled: { open: Schema.Boolean },
  ClickedLink: {}
})

const kindBadgeClass = (kind: string | null): string => {
  switch (kind) {
    case "method":
    case "static method":
    case "call":
    case "construct":
      return "entry-kind is-method"
    case "property":
      return "entry-kind is-property"
    default:
      return "entry-kind is-neutral"
  }
}

const renderPreviewBody = <M>(
  h: Html.H<M>,
  preview: LinkPreviewData,
  triggerKey: string,
  onNavigate: M
) => {
  const visibleMembers = preview.members.slice(0, MAX_VISIBLE_MEMBERS)
  const remainingCount = preview.members.length - visibleMembers.length

  return [
    h.div.class("link-preview-header").children(
      h.div.class("link-preview-title-block").children(
        h.div.class("link-preview-crumb").children(
          h.span.class("is-mono").children(preview.importPath),
          preview.kind !== "module"
            ? [
              h.span.class("link-preview-crumb-sep").attr("aria-hidden", "true").children("/"),
              h.span.class("is-mono").children(preview.moduleName)
            ]
            : undefined
        ),
        h.div.class("link-preview-title-row").children(
          h.a
            .class(
              preview.deprecated
                ? "link-preview-title is-mono is-deprecated"
                : "link-preview-title is-mono"
            )
            .attr("href", preview.href)
            .on("click", onNavigate)
            .children(
              preview.owner ? h.span.class("link-preview-owner").children(`${preview.owner}.`) : undefined,
              preview.title
            ),
          preview.badge
            ? h.span.class(kindBadgeClass(preview.badge)).children(preview.badge)
            : undefined
        )
      ),
      preview.since || preview.sourceUrl
        ? h.div.class("link-preview-meta").children(
          preview.since
            ? h.span.class("entry-since").children(`v${preview.since}`)
            : undefined,
          preview.sourceUrl
            ? h.a
              .class("entry-source")
              .attrs({
                href: preview.sourceUrl,
                target: "_blank",
                rel: "noopener noreferrer"
              })
              .children("Source", ArrowUpRightIcon(h, 12))
            : undefined
        )
        : undefined
    ),
    h.div.class("link-preview-scroll").children(
      preview.signature
        ? h.details.key(`sig-${triggerKey}`).class("link-preview-sig-details").children(
          h.summary.class("link-preview-sig-summary").children(
            ChevronRightIcon(h, 12),
            h.span.children("Type definition")
          ),
          h.div.class("link-preview-signature").children(
            h.pre.class("link-preview-sig-pre").children(
              h.code.class("code-content").children(
                renderHighlightedTokens(h, preview.signature.lines, docsData.palette)
              )
            )
          )
        )
        : undefined,
      preview.body.blocks.length > 0
        ? h.div.class("link-preview-prose").children(
          renderMarkdown(h, preview.body, {
            keyPrefix: `lp-${triggerKey}`,
            palette: docsData.palette,
            codeBlocks: preview.codeBlocks,
            headingLevelOffset: 3,
            disablePreviews: true
          })
        )
        : undefined,
      visibleMembers.length > 0
        ? h.div.class("link-preview-members-section").children(
          preview.membersLabel
            ? h.div.class("link-preview-members-label").children(preview.membersLabel)
            : undefined,
          h.ul.class("link-preview-members").children(
            visibleMembers.map((member) =>
              h.li.class("link-preview-member-item").children(
                h.a
                  .class("link-preview-member-link")
                  .attr("href", member.href)
                  .on("click", onNavigate)
                  .children(
                    h.div.class("link-preview-member-top").children(
                      h.span
                        .class(
                          member.deprecated
                            ? "link-preview-member-name is-mono is-deprecated"
                            : "link-preview-member-name is-mono"
                        )
                        .children(
                          member.name,
                          member.optional ? h.span.class("member-opt").children("?") : undefined
                        ),
                      member.kind
                        ? h.span.class(kindBadgeClass(member.kind)).children(member.kind)
                        : undefined
                    ),
                    member.summary
                      ? h.span.class("link-preview-member-summary").children(member.summary)
                      : undefined
                  )
              )
            )
          ),
          remainingCount > 0
            ? h.a
              .class("link-preview-more")
              .attr("href", preview.href)
              .on("click", onNavigate)
              .children(`+ ${remainingCount} more on full docs page`)
            : undefined
        )
        : undefined
    ),
    h.div.class("link-preview-footer").children(
      h.a
        .class("link-preview-cta")
        .attr("href", preview.href)
        .on("click", onNavigate)
        .children(preview.ctaLabel, ChevronRightIcon(h, 13))
    )
  ]
}

export const LinkPreviewCard = Html.component({
  name: "LinkPreviewCard",
  model: Schema.Struct({
    open: Schema.Boolean,
    triggerId: Schema.NullOr(Schema.String)
  }),
  message: LinkPreviewMessage
}).make({
  init: () => ({ open: false, triggerId: null }),
  update: {
    RequestedOpen: ($, { triggerId }) => {
      if (triggerId === null) return $.model
      const target = parsePreviewTriggerId(triggerId)
      if (target === null || resolveLinkPreview(docsData, target) === null) {
        return $.model
      }
      return $.evolve({ open: true, triggerId })
    },
    RequestedClose: ($) => $.model.open ? $.evolve({ open: false }) : $.model,
    Settled: ($, { open }) => !open && !$.model.open ? $.evolve({ triggerId: null }) : $.model,
    ClickedLink: ($) => $.evolve({ open: false })
  },
  view: (h, model) => {
    const target = model.triggerId ? parsePreviewTriggerId(model.triggerId) : null
    const preview = target ? resolveLinkPreview(docsData, target) : null
    const isOpen = model.open && preview !== null

    return PreviewCard(h, {
      props: {
        id: LINK_PREVIEW_POPUP_ID,
        open: isOpen,
        triggerId: model.triggerId,
        side: "bottom",
        align: "start",
        sideOffset: 8,
        arrowPadding: 14,
        collisionPadding: 16,
        positionMethod: "fixed"
      },
      onEmit: {
        RequestedOpen: ({ triggerId }) => LinkPreviewMessage.RequestedOpen({ triggerId }),
        RequestedClose: () => LinkPreviewMessage.RequestedClose(),
        Settled: ({ open }) => LinkPreviewMessage.Settled({ open })
      },
      view: (previewCard) =>
        previewCard.portal(h.div)?.children(
          previewCard.positioner(h.div.class("link-preview-positioner")).children(
            previewCard.popup(h.div.class("link-preview-popup")).children(
              previewCard.arrow(h.div.class("link-preview-arrow")),
              preview
                ? renderPreviewBody(
                  h,
                  preview,
                  model.triggerId ?? "preview",
                  LinkPreviewMessage.ClickedLink()
                )
                : undefined
            )
          )
        ) ?? h.text("")
    })
  }
})
