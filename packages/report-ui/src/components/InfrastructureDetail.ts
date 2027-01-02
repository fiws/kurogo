import type * as Html from "effect/ui/html/Html"
import type * as Reporter from "kurogo/testing/Reporter"
import { formatDuration, type InfrastructureIssue, testSelectionKey } from "../domain/ReportTree.ts"
import { renderFailureView } from "./FailureView.ts"
import { AlertIcon, ChevronRightIcon, ClockIcon, CpuIcon, GitBranchIcon, LayersIcon } from "./Icons.ts"
import { renderStatusBadge } from "./Status.ts"

export const renderInfrastructureDetail = <M>(
  h: Html.H<M>,
  issue: InfrastructureIssue,
  results: ReadonlyArray<Reporter.TestResult>,
  onSelectTest: (key: string) => M
) => {
  const blockedTests = issue.kind === "fixture" && issue.fixture !== undefined
    ? results.filter(
      (r) =>
        r.status === "blocked" &&
        r.failure?._tag === "BlockedByFixture" &&
        r.failure.fixtureId === issue.fixture?.fixtureId
    )
    : []

  const categoryLabel = issue.kind === "pre-run"
    ? "Pre-run validation"
    : issue.kind === "fixture"
    ? "Fixture build"
    : "Teardown"

  const badgeLabel = issue.kind === "pre-run"
    ? "pre-run"
    : issue.kind === "fixture"
    ? "build failed"
    : "teardown"

  return h.div.class("detail-content").children(
    h.header.class("detail-header").children(
      h.nav.class("detail-breadcrumb").attr("aria-label", "Category").children(
        h.span.class("breadcrumb-item").children("Infrastructure"),
        h.span.class("breadcrumb-sep").attr("aria-hidden", "true").children(ChevronRightIcon(h, 11)),
        h.span.class("breadcrumb-item").children(categoryLabel)
      ),
      h.div.class("detail-title-row").children(
        h.div.class("detail-title-group").children(
          h.h1.class("detail-title is-mono").children(issue.title)
        )
      ),
      h.div.class("detail-meta-row").children(
        h.span.class("status-badge is-failed").children(
          AlertIcon(h, 13),
          h.span.children(badgeLabel)
        ),
        issue.fixture?.durationMs !== undefined
          ? h.span.class("meta-item").attr("title", "Duration").children(
            ClockIcon(h, 13),
            h.span.children(formatDuration(issue.fixture.durationMs))
          )
          : null,
        issue.fixture !== undefined
          ? h.span.class("meta-item").attr("title", "Fixture tier").children(
            LayersIcon(h, 13),
            h.span.children(`tier: ${issue.fixture.tier}`)
          )
          : null,
        issue.fixture?.branch !== undefined
          ? h.span.class("meta-item").attr("title", "Fixture branch").children(
            GitBranchIcon(h, 13),
            h.span.children(issue.fixture.branch)
          )
          : null,
        issue.fixture?.workerId !== undefined
          ? h.span.class("meta-item").attr("title", "Worker").children(
            CpuIcon(h, 13),
            h.span.children(`worker #${issue.fixture.workerId}`)
          )
          : null
      )
    ),
    h.section.class("detail-section").children(
      h.h2.class("section-heading").children(
        h.span.children("Failure details")
      ),
      renderFailureView(h, issue.failure, `infra-${issue.id}`)
    ),
    blockedTests.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Blocked tests"),
          h.span.class("section-count is-blocked").children(String(blockedTests.length))
        ),
        h.div.class("table-wrap").children(
          h.table.class("data-table").children(
            h.thead.children(
              h.tr.children(
                h.th.children("Test"),
                h.th.children("Status"),
                h.th.children("Source")
              )
            ),
            h.tbody.children(
              blockedTests.map((test) => {
                const key = testSelectionKey(test)
                return h.tr.key(`blk-${key}`).children(
                  h.td.children(
                    h.button
                      .class("table-link-btn")
                      .attr("type", "button")
                      .on("click", onSelectTest(key))
                      .children(test.path.join(" › "))
                  ),
                  h.td.children(renderStatusBadge(h, "blocked")),
                  h.td.class("is-mono text-muted").children(test.site)
                )
              })
            )
          )
        )
      )
      : null
  )
}
