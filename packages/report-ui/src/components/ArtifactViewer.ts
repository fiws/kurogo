import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as AsyncResult from "effect/reactivity/AsyncResult"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import { Tabs } from "effect/ui/kit/Tabs"
import * as UiSchema from "effect/ui/UiSchema"
import { ArtifactContent } from "../domain/ReportModels.ts"
import { formatBytes } from "../domain/ReportTree.ts"
import { GetArtifact } from "../queries/ReportQueries.ts"
import { CopyButton } from "./CopyButton.ts"
import { DownloadIcon, FileCodeIcon, ImageIcon, TerminalIcon } from "./Icons.ts"

export const ArtifactEntry = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  path: Schema.optional(Schema.String),
  bytes: Schema.Int
})

export type ArtifactEntry = typeof ArtifactEntry.Type

const ArtifactViewerMessage = UiSchema.TaggedEnum({
  SelectedArtifact: { index: Schema.Int },
  ToggledHtmlSource: {},
  ToggledImageZoom: {},
  ClickedDownload: { filename: Schema.String, content: ArtifactContent }
})

class DownloadArtifactCommand extends Command.Service<DownloadArtifactCommand>()(
  "report-ui/DownloadArtifact",
  {
    args: {
      filename: Schema.String,
      content: ArtifactContent
    },
    success: Schema.Void
  }
) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({ content, filename }: {
        readonly filename: string
        readonly content: ArtifactContent
      }) {
        yield* Effect.sync(() => {
          if (typeof document === "undefined" || content._tag === "Unavailable") return
          let href: string
          let objectUrl: string | null = null
          if (content._tag === "Image") {
            href = content.src
          } else {
            const text = content._tag === "Html" ? content.html : content.text
            const blob = new Blob([text], { type: content.mediaType })
            objectUrl = URL.createObjectURL(blob)
            href = objectUrl
          }
          const link = document.createElement("a")
          link.href = href
          link.download = filename
          link.rel = "noopener"
          document.body.appendChild(link)
          link.click()
          link.remove()
          if (objectUrl !== null) {
            setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
          }
        })
      })
    )
  )
}

const iconForMediaType = <M>(h: Html.H<M>, mediaType: string) => {
  if (mediaType.startsWith("image/")) return ImageIcon(h, 13)
  if (mediaType.includes("html") || mediaType.includes("json")) return FileCodeIcon(h, 13)
  return TerminalIcon(h, 13)
}

const classifyLogLine = (line: string): "is-error" | "is-warn" | "" => {
  if (/\b(ERROR|FATAL|FAIL|EXCEPTION|PANIC)\b/.test(line)) return "is-error"
  if (/\b(WARN|WARNING)\b/.test(line)) return "is-warn"
  return ""
}

const renderLogLines = <M>(h: Html.H<M>, text: string) =>
  h.pre.class("code-pre artifact-code log-pre").children(
    h.code.class("code-content").children(
      text.split("\n").map((line, index) => {
        const tone = classifyLogLine(line)
        return h.span
          .key(`log-${index}`)
          .class(tone.length > 0 ? `log-line ${tone}` : "log-line")
          .children(
            h.span.class("log-line-num").attr("aria-hidden", "true").children(String(index + 1)),
            h.span.class("log-line-text").children(`${line}\n`)
          )
      })
    )
  )

export const ArtifactViewerNoDeps = Html.component({
  name: "ArtifactViewer",
  props: Schema.Struct({
    artifacts: Schema.Array(ArtifactEntry)
  }),
  model: Schema.Struct({
    selectedIndex: Schema.Int,
    showHtmlSource: Schema.Boolean,
    zoomed: Schema.Boolean
  }),
  message: ArtifactViewerMessage,
  queries: {
    content: {
      query: GetArtifact,
      args: ({ model, props }) => {
        const active = props.artifacts[model.selectedIndex] ?? props.artifacts[0]
        if (active === undefined) return undefined
        return {
          artifactKey: active.key,
          mediaType: active.mediaType,
          ...(active.path !== undefined ? { path: active.path } : {})
        }
      }
    }
  }
}).make({
  init: () => ({
    selectedIndex: 0,
    showHtmlSource: false,
    zoomed: false
  }),
  update: {
    SelectedArtifact: ($, { index }) => $.evolve({ selectedIndex: index, showHtmlSource: false, zoomed: false }),
    ToggledHtmlSource: ($) => $.evolve({ showHtmlSource: (prev) => !prev }),
    ToggledImageZoom: ($) => $.evolve({ zoomed: (prev) => !prev }),
    ClickedDownload: ($, { content, filename }) =>
      $.run(DownloadArtifactCommand.make({ filename, content }).pipe(Command.asNoop))
  },
  view: (h, model) => {
    const artifacts = h.props.artifacts
    if (artifacts.length === 0) {
      return h.div.class("empty-inline").children("No artifacts captured for this attempt.")
    }

    const activeIndex = artifacts[model.selectedIndex] !== undefined ? model.selectedIndex : 0
    const active = artifacts[activeIndex]!

    return Tabs(h, {
      key: "artifact-tabs",
      props: {
        value: active.key,
        tabs: artifacts.map((art) => ({ value: art.key }))
      },
      onEmit: {
        Selected: ({ value }) => {
          const index = artifacts.findIndex((art) => art.key === value)
          return index >= 0 ? ArtifactViewerMessage.SelectedArtifact({ index }) : undefined
        }
      },
      view: (tabs) =>
        tabs.root(h.div.class("artifact-viewer")).children(
          tabs.list(h.div.class("artifact-tabs").attr("aria-label", "Captured artifacts")).children(
            artifacts.map((art, index) =>
              tabs.tab({
                element: h.button
                  .key(art.key)
                  .class(index === activeIndex ? "artifact-tab is-active" : "artifact-tab")
                  .attrs({
                    type: "button",
                    title: `${art.name} (${formatBytes(art.bytes)})`
                  }),
                value: art.key
              }).children(
                iconForMediaType(h, art.mediaType),
                h.span.class("artifact-tab-name").children(art.name),
                h.span.class("artifact-tab-size").children(formatBytes(art.bytes))
              )
            )
          ),
          tabs.panel({
            element: h.div.class("artifact-body"),
            value: active.key
          })?.children(
            h.div.class("artifact-meta-bar").children(
              h.div.class("artifact-meta-left").children(
                h.span.class("mono-pill").children(active.mediaType),
                active.path !== undefined
                  ? h.span.class("artifact-path").attr("title", active.path).children(active.path)
                  : null
              ),
              AsyncResult.match(h.queries.content, {
                onInitial: () => null,
                onFailure: () => null,
                onSuccess: ({ value }) => {
                  const downloadButton = value._tag !== "Unavailable"
                    ? h.button
                      .class("mini-btn")
                      .attrs({
                        type: "button",
                        title: `Download ${active.name}`
                      })
                      .on("click", ArtifactViewerMessage.ClickedDownload({ filename: active.name, content: value }))
                      .children(DownloadIcon(h, 12), h.span.children("Download"))
                    : null

                  if (value._tag === "Html") {
                    return h.div.class("artifact-meta-actions").children(
                      h.button
                        .class("mini-btn")
                        .attr("type", "button")
                        .on("click", ArtifactViewerMessage.ToggledHtmlSource())
                        .children(model.showHtmlSource ? "Preview DOM" : "View HTML source"),
                      downloadButton,
                      CopyButton(h, {
                        key: `copy-html-${active.key}`,
                        props: { text: value.html, label: "Copy HTML snapshot" }
                      })
                    )
                  }
                  if (value._tag === "Json" || value._tag === "Text") {
                    return h.div.class("artifact-meta-actions").children(
                      downloadButton,
                      CopyButton(h, {
                        key: `copy-text-${active.key}`,
                        props: { text: value.text, label: `Copy ${active.name}` }
                      })
                    )
                  }
                  if (value._tag === "Image") {
                    return h.div.class("artifact-meta-actions").children(downloadButton)
                  }
                  return null
                }
              })
            ),
            AsyncResult.match(h.queries.content, {
              onInitial: () => h.div.class("artifact-loading").children("Loading artifact preview…"),
              onFailure: () => h.div.class("artifact-unavailable").children("Unable to load artifact preview."),
              onSuccess: ({ value }) => {
                switch (value._tag) {
                  case "Image":
                    return h.div.class(model.zoomed ? "artifact-image-frame is-zoomed" : "artifact-image-frame")
                      .children(
                        h.img
                          .class("artifact-image")
                          .attrs({
                            src: value.src,
                            alt: active.name
                          })
                          .on("click", ArtifactViewerMessage.ToggledImageZoom())
                      )
                  case "Html":
                    return model.showHtmlSource
                      ? h.pre.class("code-pre artifact-code").children(
                        h.code.class("code-content").children(value.html)
                      )
                      : h.div.class("artifact-dom-frame").children(
                        h.iframe
                          .class("artifact-dom-iframe")
                          .attrs({
                            title: `DOM snapshot: ${active.name}`,
                            sandbox: "",
                            srcdoc: value.html
                          })
                      )
                  case "Json":
                    return h.pre.class("code-pre artifact-code").children(
                      h.code.class("code-content").children(value.text)
                    )
                  case "Text":
                    return renderLogLines(h, value.text)
                  case "Unavailable":
                    return h.div.class("artifact-unavailable").children(value.reason)
                }
              }
            })
          )
        )
    })
  }
})

export const ArtifactViewer = ArtifactViewerNoDeps.pipe(
  Component.provide(Layer.mergeAll(GetArtifact.layer, DownloadArtifactCommand.layer))
)
