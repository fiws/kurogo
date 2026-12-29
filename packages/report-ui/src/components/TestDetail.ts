import type * as Html from "effect/ui/html/Html"
import type * as Reporter from "kurogo/testing/Reporter"
import type { FixtureRecord, MockScenarioId } from "../domain/ReportModels.ts"
import {
  artifactLookupKey,
  effectiveStatus,
  formatDuration,
  type InfrastructureIssue,
  testSelectionKey
} from "../domain/ReportTree.ts"
import { type ArtifactEntry, ArtifactViewer } from "./ArtifactViewer.ts"
import { renderFailureView } from "./FailureView.ts"
import { ClockIcon } from "./Icons.ts"
import { StepTree } from "./StepTree.ts"

interface AttemptSnapshot {
  readonly attemptNumber: number
  readonly status: "passed" | "failed" | "skipped" | "blocked"
  readonly durationMs: number
  readonly failure: Reporter.TestFailure | undefined
  readonly steps: ReadonlyArray<Reporter.StepNode>
  readonly artifacts: ReadonlyArray<Reporter.ArtifactRef>
}

const buildAttemptSnapshots = (result: Reporter.TestResult): Array<AttemptSnapshot> => {
  const snapshots: Array<AttemptSnapshot> = []
  for (const prior of result.priorFailures ?? []) {
    snapshots.push({
      attemptNumber: prior.attempt,
      status: "failed",
      durationMs: prior.durationMs,
      failure: prior.failure,
      steps: prior.steps,
      artifacts: prior.artifacts
    })
  }
  const finalAttemptNumber = result.attempts > 0 ? result.attempts : snapshots.length + 1
  snapshots.push({
    attemptNumber: finalAttemptNumber,
    status: result.status,
    durationMs: result.durationMs,
    failure: result.failure,
    steps: result.steps,
    artifacts: result.artifacts
  })
  return snapshots
}

const toArtifactEntries = (
  result: Reporter.TestResult,
  attemptNumber: number,
  artifacts: ReadonlyArray<Reporter.ArtifactRef>
): Array<ArtifactEntry> =>
  artifacts.map((art) => ({
    key: artifactLookupKey(result, attemptNumber, art),
    name: art.name,
    mediaType: art.mediaType,
    ...(art.path !== undefined ? { path: art.path } : {}),
    bytes: art.bytes
  }))

export const renderTestDetail = <M>(
  h: Html.H<M>,
  result: Reporter.TestResult,
  options: {
    readonly fixtures: ReadonlyArray<FixtureRecord>
    readonly infrastructureIssues: ReadonlyArray<InfrastructureIssue>
    readonly selectedAttemptIndex: number | null
    readonly scenario: MockScenarioId
    readonly onSelectAttempt: (index: number) => M
    readonly onSelectTag: (tag: string) => M
    readonly onSelectInfra: (id: string) => M
  }
) => {
  const st = effectiveStatus(result)
  const key = testSelectionKey(result)
  const suiteBreadcrumb = result.path.length > 1 ? result.path.slice(0, -1).join(" › ") : "root"
  const attempts = buildAttemptSnapshots(result)
  const isFlaky = st === "flaky" && attempts.length > 1
  const defaultAttemptIdx = isFlaky ? attempts.length - 2 : attempts.length - 1
  const activeAttemptIdx = options.selectedAttemptIndex !== null && attempts[options.selectedAttemptIndex] !== undefined
    ? options.selectedAttemptIndex
    : defaultAttemptIdx
  const activeAttempt = attempts[activeAttemptIdx]!
  const finalAttempt = attempts[attempts.length - 1]!
  const artifactEntries = toArtifactEntries(result, activeAttempt.attemptNumber, activeAttempt.artifacts)

  const activeFailure = activeAttempt.failure
  const rootFixtureFailure = activeFailure?._tag === "BlockedByFixture"
    ? options.fixtures.find(
      (item) => item.fixtureId === activeFailure.fixtureId && item.failure !== undefined
    )
    : undefined
  const matchingInfraIssue = activeFailure?._tag === "BlockedByFixture"
    ? options.infrastructureIssues.find(
      (issue) => issue.kind === "fixture" && issue.fixture?.fixtureId === activeFailure.fixtureId
    )
    : undefined

  return h.div.class("detail-content").children(
    h.header.class("detail-header").children(
      h.div.class("detail-breadcrumb").children(suiteBreadcrumb),
      h.div.class("detail-title-row").children(
        h.h1.class("detail-title").children(result.name),
        h.span.class(`status-pill is-${st}`).children(st)
      ),
      h.div.class("detail-meta-row").children(
        h.span.class("meta-item is-mono").children(
          ClockIcon(h, 13),
          h.span.children(
            result.status === "skipped" || result.status === "blocked" ? "—" : formatDuration(result.durationMs)
          )
        ),
        h.span.class("meta-item is-mono").children(
          `${result.assertionCount} assertion${result.assertionCount === 1 ? "" : "s"}`
        ),
        result.attempts > 1
          ? h.span.class("meta-item is-mono").children(`${result.attempts} attempts`)
          : null,
        result.workerId !== undefined
          ? h.span.class("mono-pill").children(`worker #${result.workerId}`)
          : null,
        result.site.length > 0
          ? h.span.class("site-meta").children(result.site)
          : null
      ),
      result.tags.length > 0
        ? h.div.class("chip-row").children(
          result.tags.map((tag) =>
            h.button
              .key(`tag-${tag}`)
              .class("tag-chip")
              .attr("type", "button")
              .on("click", options.onSelectTag(tag))
              .children(`#${tag}`)
          )
        )
        : null
    ),
    result.skipReason !== undefined
      ? h.div.class("callout-box").children(
        h.span.class("callout-label").children("Skipped"),
        h.span.children(result.skipReason)
      )
      : null,
    result.zeroAssertionsReason !== undefined
      ? h.div.class("callout-box").children(
        h.span.class("callout-label").children("Zero assertions allowed"),
        h.span.children(result.zeroAssertionsReason)
      )
      : null,
    attempts.length > 1
      ? h.div.class("attempt-bar").children(
        h.div.class("attempt-tabs").attrs({ role: "tablist", "aria-label": "Test attempts" }).children(
          attempts.map((attempt, idx) =>
            h.button
              .key(`att-${attempt.attemptNumber}`)
              .class(idx === activeAttemptIdx ? "attempt-tab is-active" : "attempt-tab")
              .attrs({
                type: "button",
                role: "tab",
                "aria-selected": `${idx === activeAttemptIdx}`
              })
              .on("click", options.onSelectAttempt(idx))
              .children(
                h.span.children(`Attempt ${attempt.attemptNumber}`),
                h.span.class(`status-dot is-${attempt.status}`),
                h.span.class("attempt-tab-dur").children(formatDuration(attempt.durationMs))
              )
          )
        ),
        isFlaky
          ? h.span.class("attempt-context-note").children(
            activeAttempt.status === "failed"
              ? `Passed on Attempt ${finalAttempt.attemptNumber} — showing Attempt ${activeAttempt.attemptNumber} failure`
              : `Flaked on earlier attempt — passed on Attempt ${activeAttempt.attemptNumber}`
          )
          : null
      )
      : null,
    activeAttempt.failure !== undefined
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children(activeAttempt.failure._tag === "BlockedByFixture" ? "Blocked reason" : "Failure")
        ),
        renderFailureView(h, activeAttempt.failure, `${key}-a${activeAttempt.attemptNumber}`, {
          hasExecutionSteps: activeAttempt.steps.length > 0,
          rootFixtureFailure,
          ...(matchingInfraIssue !== undefined
            ? { onOpenRootFixture: () => options.onSelectInfra(matchingInfraIssue.id) }
            : {})
        })
      )
      : null,
    activeAttempt.steps.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Execution steps"),
          h.span.class("mono-pill").children(String(activeAttempt.steps.length))
        ),
        StepTree(h, {
          key: `steps-${key}-a${activeAttempt.attemptNumber}`,
          props: {
            steps: activeAttempt.steps
          }
        })
      )
      : null,
    artifactEntries.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Artifacts"),
          h.span.class("mono-pill").children(String(artifactEntries.length))
        ),
        ArtifactViewer(h, {
          key: `artifacts-${key}-a${activeAttempt.attemptNumber}-${options.scenario}`,
          props: {
            artifacts: artifactEntries,
            scenario: options.scenario
          }
        })
      )
      : null
  )
}
