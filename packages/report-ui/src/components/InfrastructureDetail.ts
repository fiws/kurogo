import type * as Html from "effect/ui/html/Html"
import type * as Reporter from "kurogo/testing/Reporter"
import { formatDuration, type InfrastructureIssue, testSelectionKey } from "../domain/ReportTree.ts"
import { renderFailureView } from "./FailureView.ts"
import { ClockIcon } from "./Icons.ts"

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
    ? "Setup & Teardown › Pre-run validation"
    : issue.kind === "fixture"
    ? "Setup & Teardown › Fixture build"
    : "Setup & Teardown › Teardown"

  const badgeLabel = issue.kind === "pre-run"
    ? "pre-run"
    : issue.kind === "fixture"
    ? "build failed"
    : "teardown"

  return h.div.class("detail-content").children(
    h.header.class("detail-header").children(
      h.div.class("detail-breadcrumb").children(categoryLabel),
      h.div.class("detail-title-row").children(
        h.h1.class("detail-title").children(issue.title),
        h.span.class("status-pill is-failed").children(badgeLabel)
      ),
      h.div.class("detail-meta-row").children(
        issue.fixture !== undefined
          ? h.span.class("mono-pill").children(`tier: ${issue.fixture.tier}`)
          : null,
        issue.fixture?.branch !== undefined
          ? h.span.class("mono-pill").children(`branch: ${issue.fixture.branch}`)
          : null,
        issue.fixture?.workerId !== undefined
          ? h.span.class("mono-pill").children(`worker #${issue.fixture.workerId}`)
          : null,
        issue.fixture?.durationMs !== undefined
          ? h.span.class("meta-item is-mono").children(
            ClockIcon(h, 13),
            h.span.children(formatDuration(issue.fixture.durationMs))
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
          h.span.class("mono-pill is-blocked").children(String(blockedTests.length))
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
                  h.td.children(h.span.class("status-pill is-blocked").children("blocked")),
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
