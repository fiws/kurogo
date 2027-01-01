import type * as Html from "effect/ui/html/Html"
import type * as Reporter from "kurogo/testing/Reporter"
import type { ReportBundle } from "../domain/ReportModels.ts"
import { effectiveStatus, formatDuration, formatTimestamp, testSelectionKey } from "../domain/ReportTree.ts"
import { CopyButton } from "./CopyButton.ts"
import { renderFailureView } from "./FailureView.ts"
import { StatusFailIcon, StatusPassIcon } from "./Icons.ts"

export const renderOverviewPanel = <M>(
  h: Html.H<M>,
  bundle: ReportBundle,
  onSelectTest: (key: string) => M
) => {
  const { fixtures, meta, report } = bundle
  const slowest = [...report.results]
    .filter((r) => r.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 8)

  return h.div.class("detail-content").children(
    h.header.class("detail-header").children(
      h.div.class("detail-breadcrumb").children("Run overview"),
      h.h1.class("detail-title").children(meta.title),
      h.div.class("detail-meta-row").children(
        h.span.class("meta-item").children(formatTimestamp(meta.generatedAt)),
        meta.kurogoVersion !== undefined
          ? h.span.class("mono-pill").children(`kurogo v${meta.kurogoVersion}`)
          : null,
        meta.branch !== undefined
          ? h.span.class("mono-pill").children(meta.branch)
          : null,
        meta.commit !== undefined
          ? h.span.class("mono-pill").children(meta.commit)
          : null,
        report.seed !== undefined
          ? h.span.class("mono-pill").children(`seed=${report.seed}`)
          : null,
        meta.runUrl !== undefined && /^https?:\/\//i.test(meta.runUrl)
          ? h.a
            .class("mono-pill meta-link")
            .attrs({
              href: meta.runUrl,
              target: "_blank",
              rel: "noopener noreferrer"
            })
            .children(meta.job !== undefined ? `CI · ${meta.job} ↗` : "CI run ↗")
          : meta.job !== undefined
          ? h.span.class("mono-pill").children(`job: ${meta.job}`)
          : null
      ),
      meta.command !== undefined
        ? h.div.class("command-bar").children(
          h.code.class("command-text").children(meta.command),
          CopyButton(h, {
            key: "copy-run-command",
            props: { text: meta.command, label: "Copy command" }
          })
        )
        : null
    ),
    report.preRunFailures.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Pre-run failures"),
          h.span.class("mono-pill is-failed").children(String(report.preRunFailures.length))
        ),
        h.div.class("stack-md").children(
          report.preRunFailures.map((failure, idx) => renderFailureView(h, failure, `prerun-${idx}`))
        )
      )
      : null,
    report.teardownFailures.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Teardown failures"),
          h.span.class("mono-pill is-failed").children(String(report.teardownFailures.length))
        ),
        h.div.class("stack-md").children(
          report.teardownFailures.map((failure, idx) => renderFailureView(h, failure, `teardown-${idx}`))
        )
      )
      : null,
    h.section.class("detail-section").children(
      h.h2.class("section-heading").children(
        h.span.children("Fixture lifecycle"),
        h.span.class("mono-pill").children(String(fixtures.length))
      ),
      fixtures.length === 0
        ? h.div.class("empty-inline").children("No global, worker, or suite fixture lifecycle events were recorded.")
        : h.div.class("stack-md").children(
          h.div.class("table-wrap").children(
            h.table.class("data-table").children(
              h.thead.children(
                h.tr.children(
                  h.th.children("Status"),
                  h.th.children("Fixture"),
                  h.th.children("Tier"),
                  h.th.children("Branch / Worker"),
                  h.th.class("is-num").children("Build time")
                )
              ),
              h.tbody.children(
                fixtures.map((item, idx) => {
                  const scopeParts: Array<string> = []
                  if (item.branch !== undefined) scopeParts.push(item.branch)
                  if (item.workerId !== undefined) scopeParts.push(`worker #${item.workerId}`)
                  return h.tr
                    .key(`f-${item.fixtureId}-${idx}`)
                    .class(item.status === "failed" ? "is-row-failed" : "")
                    .children(
                      h.td.children(
                        h.span
                          .class(
                            item.status === "built" ? "step-status-inline is-passed" : "step-status-inline is-failed"
                          )
                          .children(
                            item.status === "built" ? StatusPassIcon(h, 13) : StatusFailIcon(h, 13),
                            h.span.children(item.status)
                          )
                      ),
                      h.td.class("is-mono").children(item.fixtureId),
                      h.td.children(h.span.class("mono-pill").children(item.tier)),
                      h.td.class("is-mono text-muted").children(scopeParts.length > 0 ? scopeParts.join(" · ") : "—"),
                      h.td.class("is-mono is-num text-muted").children(
                        item.durationMs !== undefined ? formatDuration(item.durationMs) : "—"
                      )
                    )
                })
              )
            )
          ),
          ...fixtures
            .filter((item): item is typeof item & { readonly failure: Reporter.TestFailure } =>
              item.failure !== undefined
            )
            .map((item, idx) => renderFailureView(h, item.failure, `fixture-fail-${idx}`))
        )
    ),
    slowest.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Slowest tests"),
          h.span.class("mono-pill").children(`top ${slowest.length}`)
        ),
        h.div.class("table-wrap").children(
          h.table.class("data-table").children(
            h.thead.children(
              h.tr.children(
                h.th.children("Test"),
                h.th.children("Status"),
                h.th.class("is-num").children("Duration")
              )
            ),
            h.tbody.children(
              slowest.map((result) => {
                const key = testSelectionKey(result)
                const st = effectiveStatus(result)
                return h.tr.key(`slow-${key}`).children(
                  h.td.children(
                    h.button
                      .class("table-link-btn")
                      .attr("type", "button")
                      .on("click", onSelectTest(key))
                      .children(result.path.join(" › "))
                  ),
                  h.td.children(h.span.class(`status-pill is-${st}`).children(st)),
                  h.td.class("is-mono is-num").children(formatDuration(result.durationMs))
                )
              })
            )
          )
        )
      )
      : null
  )
}
