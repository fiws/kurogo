import type * as Html from "effect/ui/html/Html"
import type * as View from "effect/ui/View"
import type * as Reporter from "kurogo/testing/Reporter"
import type { ViewMode } from "../domain/ReportModels.ts"
import {
  buildSuiteTree,
  effectiveStatus,
  formatDuration,
  type InfrastructureIssue,
  sortResultsByAttention,
  type SuiteTreeNode,
  testSelectionKey
} from "../domain/ReportTree.ts"
import {
  AlertIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  StatusBlockedIcon,
  StatusFailIcon,
  StatusFlakyIcon,
  StatusPassIcon,
  StatusSkippedIcon
} from "./Icons.ts"

const INFRA_GROUP_KEY = "__infrastructure__"

const renderStatusIcon = <M>(h: Html.H<M>, result: Reporter.TestResult) => {
  const st = effectiveStatus(result)
  switch (st) {
    case "passed":
      return h.span.class("status-icon is-passed").children(StatusPassIcon(h, 14))
    case "flaky":
      return h.span.class("status-icon is-flaky").children(StatusFlakyIcon(h, 14))
    case "failed":
      return h.span.class("status-icon is-failed").children(StatusFailIcon(h, 14))
    case "blocked":
      return h.span.class("status-icon is-blocked").children(StatusBlockedIcon(h, 14))
    case "skipped":
      return h.span.class("status-icon is-skipped").children(StatusSkippedIcon(h, 14))
  }
}

const renderTestRow = <M>(
  h: Html.H<M>,
  result: Reporter.TestResult,
  options: {
    readonly selectedKey: string | null
    readonly showPathPrefix: boolean
    readonly onSelect: (key: string) => M
  }
) => {
  const key = testSelectionKey(result)
  const isSelected = key === options.selectedKey
  const st = effectiveStatus(result)
  const suitePrefix = result.path.length > 1 ? result.path.slice(0, -1).join(" › ") : ""
  const showMetaRow = result.attempts > 1 ||
    st === "blocked" ||
    st === "flaky" ||
    (options.showPathPrefix && suitePrefix.length > 0)

  return h.li.key(key).class("test-row-item").children(
    h.button
      .class(isSelected ? "test-row-btn is-selected" : "test-row-btn")
      .attrs({
        type: "button",
        "aria-current": isSelected ? "true" : "false"
      })
      .on("click", options.onSelect(key))
      .children(
        renderStatusIcon(h, result),
        h.span.class("test-row-body").children(
          h.span.class("test-row-top").children(
            h.span.class("test-row-name").attr("title", result.name).children(result.name),
            h.span.class("test-row-dur").children(
              result.status === "skipped" || result.status === "blocked" ? "—" : formatDuration(result.durationMs)
            )
          ),
          showMetaRow
            ? h.span.class("test-row-meta").children(
              st === "blocked"
                ? h.span.class("row-state-chip is-blocked").children("blocked")
                : st === "flaky"
                ? h.span.class("row-state-chip is-flaky").children("flaky")
                : null,
              result.attempts > 1
                ? h.span.class("attempt-badge").children(`×${result.attempts}`)
                : null,
              options.showPathPrefix && suitePrefix.length > 0
                ? h.span.class("test-row-suite").attr("title", suitePrefix).children(suitePrefix)
                : null
            )
            : null
        )
      )
  )
}

const renderSuiteNode = <M>(
  h: Html.H<M>,
  node: SuiteTreeNode,
  options: {
    readonly selectedKey: string | null
    readonly collapsedSet: ReadonlySet<string>
    readonly onToggleSuite: (suiteKey: string) => M
    readonly onSelect: (key: string) => M
  }
): View.Content<M> => {
  const isCollapsed = options.collapsedSet.has(node.key)

  return h.li.key(`suite-${node.key}`).class("suite-node").children(
    h.button
      .class("suite-toggle-btn")
      .attrs({
        type: "button",
        "aria-expanded": `${!isCollapsed}`
      })
      .on("click", options.onToggleSuite(node.key))
      .children(
        h.span.class("suite-chevron").children(
          isCollapsed ? ChevronRightIcon(h, 13) : ChevronDownIcon(h, 13)
        ),
        h.span.class("suite-label").attr("title", node.label).children(node.label),
        h.span.class("suite-counts").children(
          node.counts.failed + node.counts.blocked > 0
            ? h.span
              .class("count-dot is-failed")
              .attr(
                "title",
                node.counts.blocked > 0
                  ? `${node.counts.failed} failed, ${node.counts.blocked} blocked`
                  : `${node.counts.failed} failed`
              )
              .children(String(node.counts.failed + node.counts.blocked))
            : null,
          node.counts.passed + node.counts.flaky > 0
            ? h.span
              .class("count-dot is-passed")
              .attr(
                "title",
                node.counts.flaky > 0
                  ? `${node.counts.passed} passed, ${node.counts.flaky} flaky`
                  : `${node.counts.passed} passed`
              )
              .children(String(node.counts.passed + node.counts.flaky))
            : null
        )
      ),
    isCollapsed
      ? null
      : h.ul.class("suite-children").children(
        ...node.suites.map((child) => renderSuiteNode(h, child, options)),
        ...node.tests.map((test) =>
          renderTestRow(h, test, {
            selectedKey: options.selectedKey,
            showPathPrefix: false,
            onSelect: options.onSelect
          })
        )
      )
  )
}

export const renderInfrastructureSection = <M>(
  h: Html.H<M>,
  issues: ReadonlyArray<InfrastructureIssue>,
  options: {
    readonly selectedInfraId: string | null
    readonly collapsedSet: ReadonlySet<string>
    readonly onToggleSuite: (suiteKey: string) => M
    readonly onSelectInfra: (id: string) => M
  }
) => {
  if (issues.length === 0) return null
  const isCollapsed = options.collapsedSet.has(INFRA_GROUP_KEY)

  return h.div.class("infra-group").children(
    h.button
      .class("suite-toggle-btn infra-toggle-btn")
      .attrs({
        type: "button",
        "aria-expanded": `${!isCollapsed}`
      })
      .on("click", options.onToggleSuite(INFRA_GROUP_KEY))
      .children(
        h.span.class("suite-chevron").children(
          isCollapsed ? ChevronRightIcon(h, 13) : ChevronDownIcon(h, 13)
        ),
        h.span.class("suite-label").children("Setup & Teardown"),
        h.span.class("count-dot is-failed").children(String(issues.length))
      ),
    isCollapsed
      ? null
      : h.ul.class("suite-children infra-list").attr("aria-label", "Setup & Teardown failures").children(
        issues.map((issue) => {
          const isSelected = issue.id === options.selectedInfraId
          return h.li.key(issue.id).class("test-row-item").children(
            h.button
              .class(isSelected ? "test-row-btn is-selected" : "test-row-btn")
              .attrs({
                type: "button",
                "aria-current": isSelected ? "true" : "false"
              })
              .on("click", options.onSelectInfra(issue.id))
              .children(
                h.span.class("status-icon is-failed").children(AlertIcon(h, 14)),
                h.span.class("test-row-body").children(
                  h.span.class("test-row-top").children(
                    h.span.class("test-row-name is-mono").attr("title", issue.title).children(issue.title),
                    issue.fixture?.durationMs !== undefined
                      ? h.span.class("test-row-dur").children(formatDuration(issue.fixture.durationMs))
                      : null
                  ),
                  h.span.class("test-row-meta").children(
                    h.span.class("infra-subtitle").children(issue.subtitle)
                  )
                )
              )
          )
        })
      )
  )
}

export const renderTestTree = <M>(
  h: Html.H<M>,
  results: ReadonlyArray<Reporter.TestResult>,
  options: {
    readonly viewMode: ViewMode
    readonly selectedKey: string | null
    readonly collapsedSuites: ReadonlyArray<string>
    readonly onToggleSuite: (suiteKey: string) => M
    readonly onSelect: (key: string) => M
  }
) => {
  if (results.length === 0) {
    return h.div.class("tree-empty").children("No tests match the active filters.")
  }

  if (options.viewMode === "flat") {
    const sorted = sortResultsByAttention(results)
    return h.ul.class("test-list").attr("aria-label", "Filtered tests").children(
      sorted.map((test) =>
        renderTestRow(h, test, {
          selectedKey: options.selectedKey,
          showPathPrefix: true,
          onSelect: options.onSelect
        })
      )
    )
  }

  const collapsedSet = new Set(options.collapsedSuites)
  const tree = buildSuiteTree(results)
  return h.ul.class("suite-tree").attr("aria-label", "Test suites").children(
    tree.map((node) =>
      renderSuiteNode(h, node, {
        selectedKey: options.selectedKey,
        collapsedSet,
        onToggleSuite: options.onToggleSuite,
        onSelect: options.onSelect
      })
    )
  )
}
