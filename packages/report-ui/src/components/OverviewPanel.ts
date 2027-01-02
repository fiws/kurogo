import type * as Html from "effect/ui/html/Html"
import type * as Reporter from "kurogo/testing/Reporter"
import type { ReportBundle } from "../domain/ReportModels.ts"
import {
  type EffectiveStatus,
  effectiveStatus,
  formatDuration,
  formatTimestamp,
  sortResultsByAttention,
  testSelectionKey
} from "../domain/ReportTree.ts"
import { CopyButton } from "./CopyButton.ts"
import { renderFailureView } from "./FailureView.ts"
import {
  CalendarIcon,
  ChevronRightIcon,
  ClockIcon,
  GaugeIcon,
  GitBranchIcon,
  GitCommitIcon,
  StatusFailIcon,
  StatusPassIcon
} from "./Icons.ts"
import { renderStatusGlyph } from "./Status.ts"

const MAX_ATTENTION_ITEMS = 8

const firstLine = (text: string): string => {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? ""
  return line.length > 160 ? `${line.slice(0, 157)}…` : line
}

const renderPassRateRing = <M>(h: Html.H<M>, pct: number, tone: "passed" | "flaky" | "failed") =>
  h.div.class(`pass-ring is-${tone}`).attrs({ role: "img", "aria-label": `${pct}% pass rate` }).children(
    h.svg.attrs({ width: "96", height: "96", viewBox: "0 0 96 96", "aria-hidden": "true" }).children(
      h.circle.class("pass-ring-track").attrs({
        cx: "48",
        cy: "48",
        r: "40",
        fill: "none",
        "stroke-width": "8"
      }),
      h.circle.class("pass-ring-value").attrs({
        cx: "48",
        cy: "48",
        r: "40",
        fill: "none",
        "stroke-width": "8",
        "stroke-linecap": "round",
        pathLength: "100",
        "stroke-dasharray": `${pct} 100`,
        transform: "rotate(-90 48 48)"
      })
    ),
    h.div.class("pass-ring-label").children(
      h.span.class("pass-ring-pct").children(`${pct}%`),
      h.span.class("pass-ring-caption").children("pass rate")
    )
  )

const renderStatCard = <M>(
  h: Html.H<M>,
  tone: EffectiveStatus,
  label: string,
  value: number,
  total: number
) =>
  h.div.class(value > 0 ? `stat-card is-${tone}` : `stat-card is-${tone} is-zero`).children(
    h.div.class("stat-card-head").children(
      h.span.class("stat-card-icon").children(renderStatusGlyph(h, tone, 13)),
      h.span.class("stat-card-label").children(label)
    ),
    h.div.class("stat-card-value").children(String(value)),
    h.div.class("stat-card-sub").children(
      total > 0 ? `${Math.round((value / total) * 100)}% of tests` : "—"
    )
  )

const renderAttentionItem = <M>(
  h: Html.H<M>,
  result: Reporter.TestResult,
  onSelectTest: (key: string) => M
) => {
  const key = testSelectionKey(result)
  const st = effectiveStatus(result)
  const suite = result.path.length > 1 ? result.path.slice(0, -1).join(" › ") : ""
  return h.li.key(`attn-${key}`).children(
    h.button
      .class(`attention-item is-${st}`)
      .attr("type", "button")
      .on("click", onSelectTest(key))
      .children(
        h.span.class(`attention-icon is-${st}`).children(renderStatusGlyph(h, st, 15)),
        h.span.class("attention-body").children(
          h.span.class("attention-head").children(
            h.span.class("attention-name").children(result.name),
            suite.length > 0 ? h.span.class("attention-suite").children(suite) : null
          ),
          result.failure !== undefined
            ? h.span.class("attention-msg").children(
              h.span.class("attention-tag").children(result.failure._tag),
              h.span.class("attention-text").children(firstLine(result.failure.message))
            )
            : null
        ),
        h.span.class("attention-chevron").attr("aria-hidden", "true").children(ChevronRightIcon(h, 14))
      )
  )
}

export const renderOverviewPanel = <M>(
  h: Html.H<M>,
  bundle: ReportBundle,
  onSelectTest: (key: string) => M
) => {
  const { fixtures, meta, report } = bundle
  const total = Math.max(report.total, report.results.length)
  const executed = Math.max(0, total - report.skipped)
  const passRate = executed > 0 ? Math.floor((report.passed / executed) * 100) : 100
  const cleanPassed = Math.max(0, report.passed - report.flaky)
  const failedTotal = report.failed + report.blocked
  const hasInfraIssues = report.preRunFailures.length > 0 ||
    report.teardownFailures.length > 0 ||
    fixtures.some((item) => item.failure !== undefined)
  const tone = failedTotal > 0 || hasInfraIssues ? "failed" : report.flaky > 0 ? "flaky" : "passed"

  const verdictTitle = failedTotal > 0
    ? `${failedTotal} test${failedTotal === 1 ? "" : "s"} need${failedTotal === 1 ? "s" : ""} attention`
    : report.preRunFailures.length > 0
    ? "Run aborted before tests started"
    : hasInfraIssues
    ? "Tests passed with infrastructure issues"
    : report.flaky > 0
    ? `All tests passed · ${report.flaky} flaky`
    : "All tests passed"

  const attention = sortResultsByAttention(
    report.results.filter((r) => r.status === "failed" || r.status === "blocked")
  )

  const slowest = [...report.results]
    .filter((r) => r.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 8)
  const slowestMax = slowest[0]?.durationMs ?? 0

  const distribution: ReadonlyArray<
    { readonly status: EffectiveStatus; readonly label: string; readonly count: number }
  > = [
    { status: "passed", label: "Passed", count: cleanPassed },
    { status: "flaky", label: "Flaky", count: report.flaky },
    { status: "failed", label: "Failed", count: report.failed },
    { status: "blocked", label: "Blocked", count: report.blocked },
    { status: "skipped", label: "Skipped", count: report.skipped }
  ]

  return h.div.class("detail-content overview").children(
    h.header.class("detail-header").children(
      h.nav.class("detail-breadcrumb").attr("aria-label", "Section").children(
        h.span.class("breadcrumb-item").children("Run overview")
      ),
      h.div.class("detail-title-row").children(
        h.div.class("detail-title-group").children(
          h.h1.class("detail-title").children(meta.title)
        )
      ),
      h.div.class("detail-meta-row").children(
        h.span.class("meta-item").attr("title", "Generated at").children(
          CalendarIcon(h, 13),
          h.span.children(formatTimestamp(meta.generatedAt))
        ),
        meta.branch !== undefined
          ? h.span.class("meta-item").attr("title", "Branch").children(
            GitBranchIcon(h, 13),
            h.span.children(meta.branch)
          )
          : null,
        meta.commit !== undefined
          ? h.span.class("meta-item").attr("title", `Commit ${meta.commit}`).children(
            GitCommitIcon(h, 13),
            h.span.class("is-mono").children(meta.commit.length > 12 ? meta.commit.slice(0, 7) : meta.commit)
          )
          : null,
        meta.kurogoVersion !== undefined
          ? h.span.class("mono-pill").children(`kurogo v${meta.kurogoVersion}`)
          : null,
        report.seed !== undefined
          ? h.span.class("mono-pill").children(`seed=${report.seed}`)
          : null,
        meta.runUrl !== undefined && /^https?:\/\//i.test(meta.runUrl)
          ? h.a
            .class("meta-link")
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
          h.span.class("command-prompt").attr("aria-hidden", "true").children("$"),
          h.code.class("command-text").children(meta.command),
          CopyButton(h, {
            key: "copy-run-command",
            props: { text: meta.command, label: "Copy command" }
          })
        )
        : null
    ),
    total > 0
      ? h.section.class(`overview-hero is-${tone}`).attr("aria-label", "Run summary").children(
        h.div.class("overview-hero-main").children(
          renderPassRateRing(h, passRate, tone),
          h.div.class("overview-hero-text").children(
            h.p.class(`overview-verdict is-${tone}`).children(
              tone === "failed" ? StatusFailIcon(h, 18) : StatusPassIcon(h, 18),
              h.span.children(verdictTitle)
            ),
            h.p.class("overview-hero-sub").children(
              h.span.children(`${total} test${total === 1 ? "" : "s"}`),
              h.span.class("dot-sep").attr("aria-hidden", "true").children("·"),
              h.span.class("overview-hero-dur").children(
                ClockIcon(h, 13),
                h.span.children(formatDuration(report.durationMs))
              ),
              report.skipped > 0
                ? h.span.class("dot-sep").attr("aria-hidden", "true").children("·")
                : null,
              report.skipped > 0 ? h.span.children(`${report.skipped} skipped`) : null
            ),
            h.div.class("dist-bar").attr("aria-hidden", "true").children(
              distribution.filter((d) => d.count > 0).map((d) =>
                h.span
                  .key(`dist-${d.status}`)
                  .class(`dist-seg is-${d.status}`)
                  .style({ flexGrow: String(d.count) })
              )
            ),
            h.ul.class("dist-legend").children(
              distribution.filter((d) => d.count > 0).map((d) =>
                h.li.key(`legend-${d.status}`).class(`dist-legend-item is-${d.status}`).children(
                  h.span.class("dist-legend-dot").attr("aria-hidden", "true"),
                  h.span.children(d.label),
                  h.span.class("dist-legend-count").children(String(d.count))
                )
              )
            )
          )
        ),
        h.div.class("stat-grid").children(
          renderStatCard(h, "passed", "Passed", cleanPassed, total),
          renderStatCard(h, "failed", "Failed", report.failed, total),
          renderStatCard(h, "flaky", "Flaky", report.flaky, total),
          renderStatCard(h, "blocked", "Blocked", report.blocked, total)
        )
      )
      : null,
    report.preRunFailures.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Pre-run failures"),
          h.span.class("section-count is-failed").children(String(report.preRunFailures.length))
        ),
        h.div.class("stack-md").children(
          report.preRunFailures.map((failure, idx) => renderFailureView(h, failure, `prerun-${idx}`))
        )
      )
      : null,
    attention.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Needs attention"),
          h.span.class("section-count is-failed").children(String(attention.length))
        ),
        h.ul.class("attention-list").children(
          attention.slice(0, MAX_ATTENTION_ITEMS).map((result) => renderAttentionItem(h, result, onSelectTest))
        ),
        attention.length > MAX_ATTENTION_ITEMS
          ? h.p.class("section-footnote").children(
            `+${attention.length - MAX_ATTENTION_ITEMS} more — use the Failed filter in the sidebar to see all.`
          )
          : null
      )
      : null,
    report.teardownFailures.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Teardown failures"),
          h.span.class("section-count is-failed").children(String(report.teardownFailures.length))
        ),
        h.div.class("stack-md").children(
          report.teardownFailures.map((failure, idx) => renderFailureView(h, failure, `teardown-${idx}`))
        )
      )
      : null,
    h.section.class("detail-section").children(
      h.h2.class("section-heading").children(
        h.span.children("Fixture lifecycle"),
        h.span.class("section-count").children(String(fixtures.length))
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
                      h.td.class("text-muted").children(scopeParts.length > 0 ? scopeParts.join(" · ") : "—"),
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
          GaugeIcon(h, 14),
          h.span.children("Slowest tests"),
          h.span.class("section-count").children(`top ${slowest.length}`)
        ),
        h.ol.class("slow-list").children(
          slowest.map((result) => {
            const key = testSelectionKey(result)
            const st = effectiveStatus(result)
            const pct = slowestMax > 0 ? Math.max(2, Math.round((result.durationMs / slowestMax) * 100)) : 0
            return h.li.key(`slow-${key}`).class("slow-item").children(
              h.button
                .class("slow-item-btn")
                .attr("type", "button")
                .on("click", onSelectTest(key))
                .children(
                  h.span.class(`slow-item-icon is-${st}`).children(renderStatusGlyph(h, st, 13)),
                  h.span.class("slow-item-name").attr("title", result.path.join(" › ")).children(
                    result.path.join(" › ")
                  ),
                  h.span.class("slow-item-bar").attr("aria-hidden", "true").children(
                    h.span.class(`slow-item-fill is-${st}`).style({ width: `${pct}%` })
                  ),
                  h.span.class("slow-item-dur").children(formatDuration(result.durationMs))
                )
            )
          })
        )
      )
      : null
  )
}
