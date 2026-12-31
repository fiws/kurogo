import * as Schema from "effect/Schema"
import * as Head from "effect/ui/Head"
import * as Html from "effect/ui/html/Html"
import * as HtmlHead from "effect/ui/html/HtmlHead"
import { docsData } from "virtual:docs"
import { ChevronLeftIcon, ChevronRightIcon } from "../components/Icons.ts"
import { renderMarkdown } from "../components/MarkdownContent.ts"
import { homeHref, troubleshootingHref } from "../domain/Routes.ts"

export const TestRunnerPage = Html.component({
  name: "TestRunnerPage",
  model: Schema.Struct({}),
  message: Schema.Never
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [
    Head.title(`${docsData.testRunner.title} · ${docsData.packageName}`),
    HtmlHead.meta({ name: "description", content: docsData.testRunner.description })
  ],
  view: (h) =>
    h.article.class("doc-article doc-guide").children(
      renderMarkdown(h, docsData.testRunner.document, {
        keyPrefix: "test-runner",
        palette: docsData.palette,
        codeBlocks: docsData.testRunner.codeBlocks,
        headingIds: docsData.testRunner.headingIds
      }),
      h.nav.class("doc-pager").attr("aria-label", "Page navigation").children(
        h.a.class("pager-link is-prev").attr("href", homeHref()).children(
          h.span.class("pager-label").children("Previous"),
          h.span.class("pager-title").children(ChevronLeftIcon(h), "Guide")
        ),
        h.a.class("pager-link is-next").attr("href", troubleshootingHref()).children(
          h.span.class("pager-label").children("Next"),
          h.span.class("pager-title").children(
            "CI & Troubleshooting",
            ChevronRightIcon(h)
          )
        )
      )
    )
})
