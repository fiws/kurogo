import type * as Html from "effect/ui/html/Html"
import { Select } from "effect/ui/kit/Select"
import type * as Reporter from "kurogo/testing/Reporter"
import type { FixtureRecord } from "../domain/ReportModels.ts"
import {
  artifactLookupKey,
  effectiveStatus,
  formatDuration,
  type InfrastructureIssue,
  testSelectionKey
} from "../domain/ReportTree.ts"
import { type ArtifactEntry, ArtifactViewer } from "./ArtifactViewer.ts"
import { renderFailureView } from "./FailureView.ts"
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CpuIcon,
  FileIcon,
  ListChecksIcon,
  RepeatIcon
} from "./Icons.ts"
import { renderStatusBadge } from "./Status.ts"
import { StepTree } from "./StepTree.ts"

interface AttemptSnapshot {
  readonly attemptNumber: number
  readonly status: "passed" | "failed" | "skipped" | "blocked"
  readonly durationMs: number
  readonly failure: Reporter.TestFailure | undefined
  readonly steps: ReadonlyArray<Reporter.StepNode>
  readonly artifacts: ReadonlyArray<Reporter.ArtifactRef>
  readonly annotations: Readonly<Record<string, string>> | undefined
  readonly notes: ReadonlyArray<Reporter.TestNote> | undefined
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
      artifacts: prior.artifacts,
      annotations: prior.annotations,
      notes: prior.notes
    })
  }
  const finalAttemptNumber = result.attempts > 0 ? result.attempts : snapshots.length + 1
  snapshots.push({
    attemptNumber: finalAttemptNumber,
    status: result.status,
    durationMs: result.durationMs,
    failure: result.failure,
    steps: result.steps,
    artifacts: result.artifacts,
    annotations: result.annotations,
    notes: result.notes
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
    readonly attemptSelectOpen: boolean
    readonly onSelectAttempt: (index: number) => M
    readonly onOpenAttemptSelect: () => M
    readonly onCloseAttemptSelect: () => M
    readonly onSelectTag: (tag: string) => M
    readonly onSelectInfra: (id: string) => M
  }
) => {
  const st = effectiveStatus(result)
  const key = testSelectionKey(result)
  const suitePath = result.path.length > 1 ? result.path.slice(0, -1) : []
  const attempts = buildAttemptSnapshots(result)
  const isFlaky = st === "flaky" && attempts.length > 1
  const defaultAttemptIdx = isFlaky ? attempts.length - 2 : attempts.length - 1
  const activeAttemptIdx = options.selectedAttemptIndex !== null && attempts[options.selectedAttemptIndex] !== undefined
    ? options.selectedAttemptIndex
    : defaultAttemptIdx
  const activeAttempt = attempts[activeAttemptIdx]!
  const finalAttempt = attempts[attempts.length - 1]!
  const artifactEntries = toArtifactEntries(result, activeAttempt.attemptNumber, activeAttempt.artifacts)
  const annotationEntries = activeAttempt.annotations !== undefined ? Object.entries(activeAttempt.annotations) : []
  const noteEntries = activeAttempt.notes ?? []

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
      h.nav.class("detail-breadcrumb").attr("aria-label", "Suite path").children(
        suitePath.length > 0
          ? suitePath.flatMap((segment, idx) => [
            idx > 0
              ? h.span.key(`bc-sep-${idx}`).class("breadcrumb-sep").attr("aria-hidden", "true").children(
                ChevronRightIcon(h, 11)
              )
              : null,
            h.span.key(`bc-${idx}`).class("breadcrumb-item").children(segment)
          ])
          : h.span.class("breadcrumb-item").children("Root suite")
      ),
      h.div.class("detail-title-row").children(
        h.div.class("detail-title-group").children(
          h.h1.class("detail-title").children(result.name)
        ),
        attempts.length > 1
          ? Select(h, {
            key: `attempt-select-${key}`,
            props: {
              open: options.attemptSelectOpen,
              value: String(activeAttemptIdx),
              alignItemWithTrigger: false,
              side: "bottom",
              align: "end",
              sideOffset: 6,
              items: attempts.map((attempt, idx) => ({
                value: String(idx),
                label: `Attempt ${attempt.attemptNumber} · ${formatDuration(attempt.durationMs)}`
              }))
            },
            onEmit: {
              RequestedOpen: () => options.onOpenAttemptSelect(),
              RequestedClose: () => options.onCloseAttemptSelect(),
              Picked: ({ value }) => {
                const parsed = Number.parseInt(String(value), 10)
                return options.onSelectAttempt(Number.isNaN(parsed) ? defaultAttemptIdx : parsed)
              },
              Settled: () => undefined
            },
            view: (select) =>
              h.div.class("attempt-select-wrap").children(
                select.trigger(
                  h.button
                    .class("attempt-select-trigger")
                    .attrs({ type: "button", "aria-label": "Test attempts" })
                ).children(
                  h.span.class(`status-dot is-${activeAttempt.status}`),
                  h.span.class("attempt-select-label").children(`Attempt ${activeAttempt.attemptNumber}`),
                  h.span.class("attempt-select-dur").children(formatDuration(activeAttempt.durationMs)),
                  select.icon(h.span.class("attempt-select-chevron")).children(ChevronDownIcon(h, 12))
                ),
                select.positioner(h.div.class("attempt-select-positioner")).children(
                  select.popup(h.div.class("attempt-select-popup")).children(
                    attempts.map((attempt, idx) =>
                      select.item({
                        element: h.div.class("attempt-select-item"),
                        value: String(idx)
                      }).children(
                        h.span.class(`status-dot is-${attempt.status}`),
                        select.itemText(h.div.class("attempt-select-item-text")).children(
                          `Attempt ${attempt.attemptNumber}`
                        ),
                        h.span.class("attempt-select-dur").children(formatDuration(attempt.durationMs)),
                        select.itemIndicator({
                          element: h.span.class("attempt-select-check"),
                          value: String(idx)
                        })?.children(CheckIcon(h, 12))
                      )
                    )
                  )
                )
              )
          })
          : null
      ),
      h.div.class("detail-meta-row").children(
        renderStatusBadge(h, st),
        h.span.class("meta-item").attr("title", "Duration").children(
          ClockIcon(h, 13),
          h.span.children(
            result.status === "skipped" || result.status === "blocked" ? "—" : formatDuration(result.durationMs)
          )
        ),
        result.assertionCount > 0 ||
          result.zeroAssertionsReason !== undefined ||
          (activeAttempt.failure?._tag === "InvariantViolation" &&
            activeAttempt.failure.reasons.some((r) => r._tag === "VacuousTest"))
          ? h.span.class("meta-item").attr("title", "Assertions").children(
            ListChecksIcon(h, 13),
            h.span.children(`${result.assertionCount} assertion${result.assertionCount === 1 ? "" : "s"}`)
          )
          : null,
        result.attempts > 1
          ? h.span.class("meta-item").attr("title", "Attempts").children(
            RepeatIcon(h, 13),
            h.span.children(`${result.attempts} attempts`)
          )
          : null,
        result.workerId !== undefined
          ? h.span.class("meta-item").attr("title", "Worker").children(
            CpuIcon(h, 13),
            h.span.children(`worker #${result.workerId}`)
          )
          : null,
        result.site.length > 0
          ? h.span.class("meta-item is-site").attr("title", result.site).children(
            FileIcon(h, 13),
            h.span.class("is-mono").children(result.site)
          )
          : null
      ),
      result.tags.length > 0
        ? h.div.class("chip-row").children(
          result.tags.map((tag) =>
            h.button
              .key(`tag-${tag}`)
              .class("tag-chip")
              .attrs({ type: "button", title: `Filter by #${tag}` })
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
    isFlaky
      ? h.div.class("attempt-context-note").children(
        RepeatIcon(h, 14),
        h.span.children(
          activeAttempt.status === "failed"
            ? `Passed on Attempt ${finalAttempt.attemptNumber} — showing Attempt ${activeAttempt.attemptNumber} failure`
            : `Flaked on earlier attempt — passed on Attempt ${activeAttempt.attemptNumber}`
        )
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
    annotationEntries.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Context"),
          h.span.class("section-count").children(String(annotationEntries.length))
        ),
        h.div.class("table-wrap").children(
          h.table.class("data-table").children(
            h.thead.children(
              h.tr.children(
                h.th.children("Key"),
                h.th.children("Value")
              )
            ),
            h.tbody.children(
              annotationEntries.map(([k, v]) =>
                h.tr.key(`ctx-${k}`).children(
                  h.td.class("kv-label").children(k),
                  h.td.children(h.code.class("inline-code").children(v))
                )
              )
            )
          )
        )
      )
      : null,
    noteEntries.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Notes"),
          h.span.class("section-count").children(String(noteEntries.length))
        ),
        h.div.class("table-wrap").children(
          h.table.class("data-table").children(
            h.thead.children(
              h.tr.children(
                h.th.children("Time"),
                h.th.children("Message"),
                h.th.children("Data")
              )
            ),
            h.tbody.children(
              noteEntries.map((n, idx) =>
                h.tr.key(`note-${idx}`).children(
                  h.td.class("kv-label").children(`+${formatDuration(n.atMs)}`),
                  h.td.children(n.message),
                  h.td.children(n.data !== undefined ? h.code.class("inline-code").children(n.data) : "")
                )
              )
            )
          )
        )
      )
      : null,
    activeAttempt.steps.length > 0
      ? h.section.class("detail-section").children(
        h.h2.class("section-heading").children(
          h.span.children("Execution steps"),
          h.span.class("section-count").children(String(activeAttempt.steps.length))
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
          h.span.class("section-count").children(String(artifactEntries.length))
        ),
        ArtifactViewer(h, {
          key: `artifacts-${key}-a${activeAttempt.attemptNumber}`,
          props: {
            artifacts: artifactEntries
          }
        })
      )
      : null
  )
}
