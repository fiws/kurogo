import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import { docsData } from "virtual:docs"
import { CopyButton, renderHighlightedCode, renderHighlightedTokens } from "../components/CodeBlock.ts"
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon } from "../components/Icons.ts"
import { renderMarkdown } from "../components/MarkdownContent.ts"
import type { ExportMember, ModuleExport } from "../domain/DocsData.ts"
import { moduleHref, referenceHref } from "../domain/Routes.ts"
import { renderNotFound } from "./NotFoundPage.ts"

const memberKindClass = (kind: string | null): string => {
  switch (kind) {
    case "method":
    case "static method":
    case "call":
    case "construct":
      return "entry-kind is-method"
    case "property":
      return "entry-kind is-property"
    default:
      return "entry-kind"
  }
}

const renderMember = <M>(
  h: Html.H<M>,
  member: ExportMember,
  keyPrefix: string,
  parentSince: string | null,
  moduleSlug: string
) => {
  const showSince = member.since !== null && member.since !== parentSince
  return h.div.id(member.id).class("api-member").children(
    h.div.class("entry-header").children(
      h.h4.class("member-heading").children(
        h.span
          .class(member.deprecated ? "entry-name is-deprecated" : "entry-name")
          .children(
            member.name,
            member.optional ? h.span.class("member-opt").children("?") : undefined
          ),
        member.kind ? h.span.class(memberKindClass(member.kind)).children(member.kind) : undefined,
        h.a
          .class("heading-anchor")
          .attrs({ href: `#${member.id}`, "aria-label": `Link to ${member.name}` })
          .children("#")
      ),
      showSince || member.sourceUrl
        ? h.div.class("entry-meta").children(
          showSince ? h.span.class("entry-since").children(`v${member.since}`) : undefined,
          member.sourceUrl
            ? h.a
              .class("entry-source")
              .attrs({
                href: member.sourceUrl,
                target: "_blank",
                rel: "noopener noreferrer"
              })
              .children("Source", ArrowUpRightIcon(h, 12))
            : undefined
        )
        : undefined
    ),
    member.body.blocks.length > 0
      ? renderMarkdown(h, member.body, {
        keyPrefix: `${keyPrefix}-body`,
        palette: docsData.palette,
        codeBlocks: member.codeBlocks,
        headingLevelOffset: 2,
        currentModuleSlug: moduleSlug
      })
      : undefined,
    member.signature
      ? renderHighlightedCode(h, member.signature, docsData.palette, {
        key: `${keyPrefix}-sig`,
        variant: "signature"
      })
      : undefined
  )
}

const renderPropertyRow = <M>(
  h: Html.H<M>,
  member: ExportMember,
  keyPrefix: string,
  moduleSlug: string
) => {
  const isSingleLineType = member.signature !== null && member.signature.lines.length <= 1
  return h.div.id(member.id).class("api-prop").children(
    h.div.class("api-prop-header").children(
      h.div.class("api-prop-sig").children(
        h.span
          .class(member.deprecated ? "api-prop-name is-deprecated" : "api-prop-name")
          .children(
            member.name,
            member.optional ? h.span.class("api-prop-opt").children("?") : undefined
          ),
        isSingleLineType && member.signature
          ? h.code.class("api-prop-type").children(
            renderHighlightedTokens(h, member.signature.lines, docsData.palette)
          )
          : undefined,
        h.a
          .class("heading-anchor")
          .attrs({ href: `#${member.id}`, "aria-label": `Link to ${member.name}` })
          .children("#")
      ),
      member.sourceUrl
        ? h.a
          .class("entry-source")
          .attrs({
            href: member.sourceUrl,
            target: "_blank",
            rel: "noopener noreferrer"
          })
          .children("Source", ArrowUpRightIcon(h, 12))
        : undefined
    ),
    !isSingleLineType && member.signature
      ? renderHighlightedCode(h, member.signature, docsData.palette, {
        key: `${keyPrefix}-sig`,
        variant: "signature"
      })
      : undefined,
    member.body.blocks.length > 0
      ? h.div.class("api-prop-body").children(
        renderMarkdown(h, member.body, {
          keyPrefix: `${keyPrefix}-body`,
          palette: docsData.palette,
          codeBlocks: member.codeBlocks,
          headingLevelOffset: 3,
          currentModuleSlug: moduleSlug
        })
      )
      : undefined
  )
}

const renderExport = <M>(
  h: Html.H<M>,
  entry: ModuleExport,
  moduleSlug: string,
  moduleSince: string | null
) => {
  const keyPrefix = `${moduleSlug}-${entry.id}`
  const showSince = entry.since !== null && entry.since !== moduleSince
  const effectiveSince = entry.since ?? moduleSince
  return h.article.id(entry.id).class("api-entry").children(
    h.div.class("entry-header").children(
      h.h3.class("entry-heading").children(
        h.span
          .class(entry.deprecated ? "entry-name is-deprecated" : "entry-name")
          .children(entry.name),
        entry.kind ? h.span.class("entry-kind").children(entry.kind) : undefined,
        h.a
          .class("heading-anchor")
          .attrs({ href: `#${entry.id}`, "aria-label": `Link to ${entry.name}` })
          .children("#")
      ),
      h.div.class("entry-meta").children(
        showSince ? h.span.class("entry-since").children(`v${entry.since}`) : undefined,
        entry.sourceUrl
          ? h.a
            .class("entry-source")
            .attrs({
              href: entry.sourceUrl,
              target: "_blank",
              rel: "noopener noreferrer"
            })
            .children("Source", ArrowUpRightIcon(h, 12))
          : undefined
      )
    ),
    entry.body.blocks.length > 0
      ? renderMarkdown(h, entry.body, {
        keyPrefix: `${keyPrefix}-body`,
        palette: docsData.palette,
        codeBlocks: entry.codeBlocks,
        headingLevelOffset: 2,
        currentModuleSlug: moduleSlug
      })
      : undefined,
    entry.signature
      ? renderHighlightedCode(h, entry.signature, docsData.palette, {
        key: `${keyPrefix}-sig`,
        variant: "signature"
      })
      : undefined,
    entry.rawSignature
      ? h.details.class("interface-source-details").children(
        h.summary.class("interface-source-summary").children(
          ChevronRightIcon(h, 13),
          h.span.children("Full interface definition")
        ),
        h.div.class("interface-source-body").children(
          renderHighlightedCode(h, entry.rawSignature, docsData.palette, {
            key: `${keyPrefix}-raw-sig`,
            variant: "signature"
          })
        )
      )
      : undefined,
    entry.members.length > 0
      ? entry.memberLayout === "properties"
        ? h.div.class("api-properties").children(
          entry.members.map((member) => renderPropertyRow(h, member, `${keyPrefix}-p-${member.id}`, moduleSlug))
        )
        : h.div.class("api-members").children(
          entry.members.map((member) =>
            renderMember(h, member, `${keyPrefix}-m-${member.id}`, effectiveSince, moduleSlug)
          )
        )
      : undefined
  )
}

export const ModulePage = Html.component({
  name: "ModulePage",
  props: Schema.Struct({
    slug: Schema.String
  }),
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: ({ props }) => {
    const mod = docsData.modulesBySlug[props.slug]
    if (!mod) {
      return [Head.title(`Not found · ${docsData.packageName}`)]
    }
    return [
      Head.title(`${mod.name} · ${docsData.packageName}`),
      HtmlHead.meta({
        name: "description",
        content: mod.summary || `${mod.name} API reference for ${docsData.packageName}.`
      })
    ]
  },
  view: (h) => {
    const mod = docsData.modulesBySlug[h.props.slug]
    if (!mod) {
      return renderNotFound(h)
    }

    const importLine = `import { ${mod.name} } from "${mod.importPath}"`
    const groupId = mod.group.replaceAll("/", "-")
    const prevMod = mod.prevSlug ? docsData.modulesBySlug[mod.prevSlug] : null
    const nextMod = mod.nextSlug ? docsData.modulesBySlug[mod.nextSlug] : null

    return h.article.class("doc-article doc-module").children(
      h.header.class("module-header").children(
        h.nav.class("breadcrumb").attr("aria-label", "Breadcrumb").children(
          h.a.attr("href", referenceHref()).children("API Reference"),
          h.span.class("breadcrumb-sep").attr("aria-hidden", "true").children("/"),
          h.a.class("is-mono").attr("href", referenceHref(groupId)).children(mod.importPath)
        ),
        h.div.class("module-title-row").children(
          h.h1.class("page-title is-mono").children(mod.name),
          h.div.class("module-title-meta").children(
            mod.since ? h.span.class("module-since").children(`v${mod.since}`) : undefined,
            h.a
              .class("entry-source")
              .attrs({
                href: mod.sourceUrl,
                target: "_blank",
                rel: "noopener noreferrer"
              })
              .children("Source", ArrowUpRightIcon(h, 13))
          )
        ),
        h.div.class("import-bar").children(
          h.code.class("import-code").children(
            renderHighlightedTokens(h, mod.importCode.lines, docsData.palette)
          ),
          CopyButton(h, {
            key: `import-${mod.slug}`,
            props: {
              text: importLine,
              label: "Copy import statement"
            }
          })
        )
      ),
      mod.overview.blocks.length > 0
        ? h.section.class("module-overview").children(
          renderMarkdown(h, mod.overview, {
            keyPrefix: `${mod.slug}-overview`,
            palette: docsData.palette,
            codeBlocks: mod.overviewCodeBlocks,
            headingIds: mod.overviewHeadingIds,
            currentModuleSlug: mod.slug
          })
        )
        : undefined,
      ...mod.categories.map((category) =>
        h.section.class("api-category").children(
          h.h2.id(category.id).class("category-heading prose-heading").children(
            category.name,
            h.a
              .class("heading-anchor")
              .attrs({
                href: `#${category.id}`,
                "aria-label": `Link to ${category.name}`
              })
              .children("#")
          ),
          h.div.class("api-entries").children(
            category.exports.map((entry) => renderExport(h, entry, mod.slug, mod.since))
          )
        )
      ),
      h.nav.class("doc-pager").attr("aria-label", "Module navigation").children(
        prevMod
          ? h.a
            .class("pager-link is-prev")
            .attr("href", moduleHref(prevMod.slug))
            .children(
              h.span.class("pager-label").children("Previous"),
              h.span.class("pager-title").children(
                ChevronLeftIcon(h),
                h.span.class("is-mono").children(prevMod.name)
              )
            )
          : h.a.class("pager-link is-prev").attr("href", referenceHref()).children(
            h.span.class("pager-label").children("Previous"),
            h.span.class("pager-title").children(ChevronLeftIcon(h), "API Reference")
          ),
        nextMod
          ? h.a
            .class("pager-link is-next")
            .attr("href", moduleHref(nextMod.slug))
            .children(
              h.span.class("pager-label").children("Next"),
              h.span.class("pager-title").children(
                h.span.class("is-mono").children(nextMod.name),
                ChevronRightIcon(h)
              )
            )
          : h.span.class("pager-spacer")
      )
    )
  }
})
