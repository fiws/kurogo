import type * as Html from "effect/ui/html/Html"
import type * as View from "effect/ui/View"
import type * as Reporter from "kurogo/testing/Reporter"
import type { FixtureRecord } from "../domain/ReportModels.ts"
import { formatDuration } from "../domain/ReportTree.ts"
import { CopyButton } from "./CopyButton.ts"
import { AlertIcon, StatusFailIcon, StatusPassIcon } from "./Icons.ts"

const renderDiffLines = <M>(h: Html.H<M>, diff: string) =>
  h.pre.class("code-pre diff-pre").children(
    h.code.class("code-content").children(
      diff.split("\n").map((line, index) => {
        const lineClass = line.startsWith("+")
          ? "diff-line is-added"
          : line.startsWith("-")
          ? "diff-line is-removed"
          : "diff-line"
        return h.span.key(`diff-${index}`).class(lineClass).children(`${line}\n`)
      })
    )
  )

const renderInvariantReason = <M>(
  h: Html.H<M>,
  reason: Reporter.InvariantReason,
  index: number
) => {
  switch (reason._tag) {
    case "VacuousTest":
      return h.div.key(`inv-${index}`).class("invariant-card").children(
        h.div.class("invariant-card-head").children(
          h.span.class("mono-pill is-failed").children("VacuousTest"),
          h.span.class("invariant-card-desc").children(
            `Test "${reason.testName}" completed with zero recorded assertions.`
          )
        )
      )
    case "UnawaitedOperation":
      return h.div.key(`inv-${index}`).class("invariant-card").children(
        h.div.class("invariant-card-head").children(
          h.span.class("mono-pill is-failed").children("UnawaitedOperation"),
          h.span.class("invariant-card-desc").children(
            `${reason.operations.length} constructed Play step(s) were never yielded.`
          )
        ),
        h.ul.class("diagnostic-list").children(
          reason.operations.map((op, opIdx) =>
            h.li.key(`op-${opIdx}`).class("diagnostic-list-item").children(
              h.code.class("inline-code").children(op.label),
              h.span.class("site-meta").children(op.callSite)
            )
          )
        )
      )
    case "LeakedFiber":
      return h.div.key(`inv-${index}`).class("invariant-card").children(
        h.div.class("invariant-card-head").children(
          h.span.class("mono-pill is-failed").children("LeakedFiber"),
          h.span.class("invariant-card-desc").children(
            `${reason.fibers.length} detached fiber(s) remained alive after attempt teardown.`
          )
        ),
        h.ul.class("diagnostic-list").children(
          reason.fibers.map((fiber, fiberIdx) =>
            h.li.key(`fiber-${fiberIdx}`).class("diagnostic-list-item").children(
              h.span.class("mono-pill").children(fiber.fiberId),
              h.span.class("is-mono diagnostic-detail").children(fiber.blockedOn)
            )
          )
        )
      )
    case "ClockDeadlock":
      return h.div.key(`inv-${index}`).class("invariant-card").children(
        h.div.class("invariant-card-head").children(
          h.span.class("mono-pill is-failed").children("ClockDeadlock"),
          h.span.class("invariant-card-desc").children(
            `${reason.blockedFibers.length} fiber(s) deadlocked on virtual TestClock sleeps.`
          )
        ),
        h.div.class("chip-row").children(
          reason.pendingSleepsMs.map((ms, msIdx) =>
            h.span.key(`sleep-${msIdx}`).class("mono-pill").children(`sleep ${formatDuration(ms)}`)
          ),
          reason.blockedFibers.map((id, idIdx) => h.span.key(`bf-${idIdx}`).class("mono-pill").children(`#${id}`))
        )
      )
    case "LiveWaitInVirtualClock":
      return h.div.key(`inv-${index}`).class("invariant-card").children(
        h.div.class("invariant-card-head").children(
          h.span.class("mono-pill is-failed").children("LiveWaitInVirtualClock"),
          h.span.class("invariant-card-desc").children(
            `Fiber ${reason.fiberId} blocked on an external live wait while running under virtual TestClock.`
          )
        )
      )
  }
}

const renderStringListSection = <M>(
  h: Html.H<M>,
  title: string,
  items: ReadonlyArray<string>,
  tone: "failed" | "warning" = "failed"
) => {
  if (items.length === 0) return null
  return h.div.class("failure-subblock").children(
    h.div.class("failure-subblock-title").children(
      h.span.children(title),
      h.span.class(`mono-pill is-${tone}`).children(String(items.length))
    ),
    h.ul.class("diagnostic-list").children(
      items.map((item, idx) => h.li.key(`${title}-${idx}`).class("diagnostic-list-item is-mono").children(item))
    )
  )
}

export interface FailureViewOptions<M> {
  readonly hasExecutionSteps?: boolean | undefined
  readonly rootFixtureFailure?: FixtureRecord | undefined
  readonly onOpenRootFixture?: (() => M) | undefined
}

export const renderFailureView = <M>(
  h: Html.H<M>,
  failure: Reporter.TestFailure,
  keyPrefix: string,
  options?: FailureViewOptions<M>
) => {
  const tone = failure._tag === "BlockedByFixture" ? "blocked" : "failed"
  const metaPills: Array<View.Content<M> | null> = [
    h.span.class(`mono-pill is-${tone}`).children(failure._tag),
    h.span.class("mono-pill").children(`phase: ${failure.phase}`)
  ]

  switch (failure._tag) {
    case "AssertionFailure":
      metaPills.push(h.span.class("mono-pill").children(failure.operator))
      if (failure.label !== undefined) {
        metaPills.push(h.span.class("mono-pill").children(failure.label))
      }
      if (failure.callSite !== undefined) {
        metaPills.push(h.span.class("site-meta").children(failure.callSite))
      }
      break
    case "FixtureBuildFailure":
      metaPills.push(h.span.class("mono-pill").children(failure.fixtureId))
      metaPills.push(h.span.class("mono-pill").children(`tier: ${failure.tier}`))
      break
    case "BlockedByFixture":
    case "FixtureCrashed":
      metaPills.push(h.span.class("mono-pill").children(failure.fixtureId))
      break
    case "PlayStepFailure":
      metaPills.push(h.span.class("mono-pill").children(`step #${failure.stepIndex}`))
      break
    case "PropertyFalsified":
      metaPills.push(h.span.class("mono-pill").children(`${failure.runs} run(s)`))
      metaPills.push(h.span.class("mono-pill").children(`${failure.shrinks} shrink(s)`))
      break
    case "UnexpectedDomainError":
      if (failure.tag !== undefined) {
        metaPills.push(h.span.class("mono-pill").children(`tag: ${failure.tag}`))
      }
      break
    case "TimeoutFailure":
      metaPills.push(h.span.class("mono-pill").children(`budget: ${formatDuration(failure.budgetMs)}`))
      break
    case "TeardownFailure":
      if (failure.fixtureId !== undefined) {
        metaPills.push(h.span.class("mono-pill").children(failure.fixtureId))
      }
      if (failure.timedOut) {
        metaPills.push(h.span.class("mono-pill is-warning").children("timed out"))
      }
      break
    case "PreRunViolation":
    case "DefectFailure":
    case "InvariantViolation":
      break
  }

  const failedRequests = failure._tag === "PlayStepFailure" ? (failure.failedRequests ?? []) : []

  const hasPlayExtras = failure._tag === "PlayStepFailure" && (
    failure.pendingRequests.length > 0 ||
    failedRequests.length > 0 ||
    failure.pageErrors.length > 0 ||
    failure.consoleErrors.length > 0 ||
    failure.transcript.length > 0
  )

  const failingTranscriptStep = failure._tag === "PlayStepFailure"
    ? failure.transcript.find((entry) => entry.status === "failed" || entry.index === failure.stepIndex)
    : undefined

  return h.section.class(`failure-panel is-${tone}`).children(
    h.div.class("failure-panel-header").children(
      h.div.class("failure-panel-meta").children(
        AlertIcon(h, 14),
        ...metaPills
      ),
      CopyButton(h, {
        key: `${keyPrefix}-copy-msg`,
        props: {
          text: failure.message,
          label: "Copy failure message"
        }
      })
    ),
    h.pre.class("failure-message").children(failure.message),
    failure._tag === "BlockedByFixture" && options?.rootFixtureFailure?.failure !== undefined
      ? h.div.class("failure-extras").children(
        h.div.class("root-cause-card").children(
          h.div.class("root-cause-head").children(
            h.div.class("root-cause-meta").children(
              h.span.class("root-cause-title").children("Root cause"),
              h.span.class("mono-pill is-failed").children(options.rootFixtureFailure.failure._tag),
              h.span.class("mono-pill").children(`tier: ${options.rootFixtureFailure.tier}`),
              options.rootFixtureFailure.durationMs !== undefined
                ? h.span.class("mono-pill").children(formatDuration(options.rootFixtureFailure.durationMs))
                : null
            ),
            options.onOpenRootFixture !== undefined
              ? h.button
                .class("mini-btn")
                .attr("type", "button")
                .on("click", options.onOpenRootFixture())
                .children("Inspect fixture")
              : null
          ),
          h.pre.class("code-pre").children(
            h.code.class("code-content").children(options.rootFixtureFailure.failure.message)
          )
        )
      )
      : null,
    failure._tag === "AssertionFailure"
      ? h.div.class("failure-extras").children(
        failure.diff !== undefined && failure.diff.length > 0
          ? h.div.class("failure-subblock").children(
            h.div.class("failure-subblock-title").children("Diff"),
            renderDiffLines(h, failure.diff)
          )
          : null,
        h.div.class("compare-grid").children(
          h.div.class("compare-box").children(
            h.div.class("compare-box-label is-expected").children("Expected"),
            h.pre.class("code-pre").children(h.code.class("code-content").children(failure.expected))
          ),
          h.div.class("compare-box").children(
            h.div.class("compare-box-label is-actual").children("Actual"),
            h.pre.class("code-pre").children(h.code.class("code-content").children(failure.actual))
          )
        )
      )
      : null,
    hasPlayExtras && failure._tag === "PlayStepFailure"
      ? h.div.class("failure-extras").children(
        renderStringListSection(h, "Pending held requests", failure.pendingRequests, "warning"),
        renderStringListSection(h, "Failed HTTP / network requests", failedRequests, "failed"),
        renderStringListSection(h, "Uncaught page errors", failure.pageErrors, "failed"),
        renderStringListSection(h, "Console errors", failure.consoleErrors, "failed"),
        options?.hasExecutionSteps
          ? failingTranscriptStep !== undefined
            ? h.div.class("failing-step-summary").children(
              h.span.class("step-status-inline is-failed").children(
                StatusFailIcon(h, 13),
                h.span.children(`Step #${failingTranscriptStep.index}`)
              ),
              h.code.class("failing-step-code").children(failingTranscriptStep.label),
              h.span.class("failing-step-dur").children(formatDuration(failingTranscriptStep.durationMs))
            )
            : null
          : failure.transcript.length > 0
          ? h.div.class("failure-subblock").children(
            h.div.class("failure-subblock-title").children(
              h.span.children("Play Step Transcript"),
              h.span.class("mono-pill").children(`${failure.transcript.length} steps`)
            ),
            h.div.class("table-wrap").children(
              h.table.class("data-table").children(
                h.thead.children(
                  h.tr.children(
                    h.th.children("#"),
                    h.th.children("Status"),
                    h.th.children("Step"),
                    h.th.class("is-num").children("Duration")
                  )
                ),
                h.tbody.children(
                  failure.transcript.map((entry) =>
                    h.tr
                      .key(`tr-${entry.index}`)
                      .class(entry.status === "failed" ? "is-row-failed" : "")
                      .children(
                        h.td.class("is-mono text-faint").children(String(entry.index)),
                        h.td.children(
                          h.span
                            .class(`step-status-inline is-${entry.status}`)
                            .children(
                              entry.status === "passed" ? StatusPassIcon(h, 13) : StatusFailIcon(h, 13),
                              h.span.children(entry.status)
                            )
                        ),
                        h.td.class("is-mono").children(entry.label),
                        h.td.class("is-mono is-num text-muted").children(formatDuration(entry.durationMs))
                      )
                  )
                )
              )
            )
          )
          : null
      )
      : null,
    failure._tag === "PropertyFalsified" && failure.replay !== undefined
      ? h.div.class("failure-extras").children(
        h.div.class("replay-bar").children(
          h.div.class("replay-bar-content").children(
            h.span.class("replay-label").children("Replay token"),
            h.code.class("inline-code").children(`--replay "${failure.replay}"`)
          ),
          CopyButton(h, {
            key: `${keyPrefix}-copy-replay`,
            props: {
              text: `--replay "${failure.replay}"`,
              label: "Copy replay flag"
            }
          })
        )
      )
      : null,
    failure._tag === "TimeoutFailure"
      ? h.div.class("failure-extras").children(
        failure.activeStep !== undefined
          ? h.div.class("kv-inline").children(
            h.span.class("kv-label").children("Active step"),
            h.code.class("inline-code").children(failure.activeStep)
          )
          : null,
        failure.liveFibers.length > 0
          ? h.div.class("kv-inline").children(
            h.span.class("kv-label").children(`Live fibers (${failure.liveFibers.length})`),
            h.div.class("chip-row").children(
              failure.liveFibers.map((fiberId) =>
                h.span.key(`lf-${fiberId}`).class("mono-pill").children(`#${fiberId}`)
              )
            )
          )
          : null
      )
      : null,
    failure._tag === "InvariantViolation"
      ? h.div.class("failure-extras").children(
        failure.reasons.map((reason, idx) => renderInvariantReason(h, reason, idx))
      )
      : null
  )
}
