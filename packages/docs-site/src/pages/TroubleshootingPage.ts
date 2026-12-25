import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import { docsData } from "virtual:docs"
import { ChevronLeftIcon, ChevronRightIcon } from "../components/Icons.ts"
import { renderMarkdown } from "../components/MarkdownContent.ts"
import { playgroundHref, testRunnerHref } from "../domain/Routes.ts"

export const TroubleshootingPage = Html.component({
  name: "TroubleshootingPage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title(`${docsData.troubleshooting.title} · ${docsData.packageName}`),
    HtmlHead.meta({ name: "description", content: docsData.troubleshooting.description })
  ],
  view: (h) =>
    h.article.class("doc-article doc-guide").children(
      renderMarkdown(h, docsData.troubleshooting.document, {
        keyPrefix: "troubleshooting",
        palette: docsData.palette,
        codeBlocks: docsData.troubleshooting.codeBlocks,
        headingIds: docsData.troubleshooting.headingIds
      }),
      h.nav.class("doc-pager").attr("aria-label", "Page navigation").children(
        h.a.class("pager-link is-prev").attr("href", testRunnerHref()).children(
          h.span.class("pager-label").children("Previous"),
          h.span.class("pager-title").children(ChevronLeftIcon(h), "Test Runner")
        ),
        h.a.class("pager-link is-next").attr("href", playgroundHref()).children(
          h.span.class("pager-label").children("Next"),
          h.span.class("pager-title").children(
            "Interactive Playground",
            ChevronRightIcon(h)
          )
        )
      )
    )
})
