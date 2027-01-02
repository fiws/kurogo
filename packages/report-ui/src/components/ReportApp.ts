import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as AsyncResult from "effect/reactivity/AsyncResult"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription"
import { Popover } from "effect/ui/kit/Popover"
import { ScrollArea } from "effect/ui/kit/ScrollArea"
import { Toggle } from "effect/ui/kit/Toggle"
import { ToggleGroup } from "effect/ui/kit/ToggleGroup"
import * as Subscription from "effect/ui/Subscription"
import * as UiSchema from "effect/ui/UiSchema"
import type * as Reporter from "kurogo/testing/Reporter"
import { ActivePane, type ReportBundle, StatusFilter, ViewMode } from "../domain/ReportModels.ts"
import {
  collectInfrastructureIssues,
  collectTagCounts,
  filterResults,
  formatDuration,
  formatReportHash,
  parseReportHash,
  pickDefaultTestKey,
  sortResultsByAttention,
  testSelectionKey
} from "../domain/ReportTree.ts"
import { GetArtifact, GetReport } from "../queries/ReportQueries.ts"
import {
  AlertIcon,
  BrandMark,
  ClockIcon,
  CloseIcon,
  GitBranchIcon,
  InboxIcon,
  LayersIcon,
  SearchIcon,
  SlidersIcon,
  StatusFailIcon,
  StatusPassIcon
} from "./Icons.ts"
import { renderInfrastructureDetail } from "./InfrastructureDetail.ts"
import { renderOverviewPanel } from "./OverviewPanel.ts"
import { renderTestDetail } from "./TestDetail.ts"
import { renderInfrastructureSection, renderTestTree } from "./TestTree.ts"
import { ThemeToggle } from "./ThemeToggle.ts"

class ScrollDetailTopCommand extends Command.Service<ScrollDetailTopCommand>()("report-ui/ScrollDetailTop", {
  args: {},
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*() {
        yield* Effect.sync(() => {
          if (typeof document !== "undefined") {
            const detail = document.getElementById("report-detail")
            if (detail !== null && detail.scrollHeight > detail.clientHeight) {
              detail.scrollTop = 0
              return
            }
          }
          if (typeof window !== "undefined") {
            window.scrollTo({ top: 0, behavior: "instant" })
          }
        })
      })
    )
  )
}

class SyncHashCommand extends Command.Service<SyncHashCommand>()("report-ui/SyncHash", {
  args: { hash: Schema.String },
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({ hash }: { readonly hash: string }) {
        yield* Effect.sync(() => {
          if (typeof window === "undefined") return
          if (window.location.hash === hash) return
          try {
            window.history.replaceState(null, "", hash)
          } catch {
            // Ignore restricted history APIs (e.g. sandboxed iframes)
          }
        })
      })
    )
  )
}

const SEARCH_INPUT_ID = "report-search"

class FocusSearchCommand extends Command.Service<FocusSearchCommand>()("report-ui/FocusSearch", {
  args: {},
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*() {
        yield* Effect.sync(() => {
          if (typeof document === "undefined") return
          const input = document.getElementById(SEARCH_INPUT_ID)
          if (input !== null && "select" in input && typeof input.select === "function") {
            input.focus()
            input.select()
          }
        })
      })
    )
  )
}

const hashChangeStream = Stream.callback<string>(
  Effect.fnUntraced(function*(queue) {
    if (typeof window === "undefined") return
    const listener = () => {
      Queue.offerUnsafe(queue, window.location.hash)
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        window.addEventListener("hashchange", listener)
      }),
      () =>
        Effect.sync(() => {
          window.removeEventListener("hashchange", listener)
        })
    )
    return yield* Effect.never
  })
)

const ReportAppMessage = UiSchema.TaggedEnum({
  ChangedStatusFilter: { status: StatusFilter },
  ChangedTagFilter: { tag: Schema.NullOr(Schema.String) },
  OpenedFilterMenu: {},
  ClosedFilterMenu: {},
  UpdatedSearchQuery: { query: Schema.String },
  ClearedFilters: {},
  ChangedViewMode: { mode: ViewMode },
  SelectedTest: { key: Schema.String },
  SelectedInfra: { id: Schema.String },
  ToggledOverview: {},
  HashChanged: { hash: Schema.String },
  SelectedAttempt: { index: Schema.Int },
  OpenedAttemptSelect: {},
  ClosedAttemptSelect: {},
  ToggledSuite: { suiteKey: Schema.String },
  SteppedSelection: { delta: Schema.Int },
  PressedSearchShortcut: {}
})

const getVisibleList = (
  bundle: ReportBundle,
  model: {
    readonly statusFilter: StatusFilter
    readonly tagFilter: string | null
    readonly searchQuery: string
    readonly viewMode: ViewMode
  }
): Array<Reporter.TestResult> => {
  const filtered = filterResults(bundle.report.results, {
    status: model.statusFilter,
    tag: model.tagFilter,
    query: model.searchQuery
  })
  return model.viewMode === "flat" ? sortResultsByAttention(filtered) : filtered
}

const renderRunSummary = <M>(
  h: Html.H<M>,
  report: Reporter.RunReport,
  activeStatus: StatusFilter,
  onSelectStatus: (status: StatusFilter) => M
) => {
  const total = Math.max(report.total, report.results.length)
  if (total === 0) return null
  const cleanPassed = Math.max(0, report.passed - report.flaky)
  const executed = Math.max(0, total - report.skipped)
  const passRate = executed > 0 ? Math.floor((report.passed / executed) * 100) : 100
  const allSegments: ReadonlyArray<{
    readonly key: string
    readonly status: StatusFilter
    readonly cls: string
    readonly count: number
    readonly title: string
  }> = [
    {
      key: "passed",
      status: "passed",
      cls: "is-passed",
      count: cleanPassed,
      title: `${cleanPassed} passed — click to filter`
    },
    {
      key: "flaky",
      status: "flaky",
      cls: "is-flaky",
      count: report.flaky,
      title: `${report.flaky} flaky (passed on retry) — click to filter`
    },
    {
      key: "failed",
      status: "failed",
      cls: "is-failed",
      count: report.failed,
      title: `${report.failed} failed — click to filter`
    },
    {
      key: "blocked",
      status: "blocked",
      cls: "is-blocked",
      count: report.blocked,
      title: `${report.blocked} blocked (fixture failed) — click to filter`
    },
    {
      key: "skipped",
      status: "skipped",
      cls: "is-skipped",
      count: report.skipped,
      title: `${report.skipped} skipped — click to filter`
    }
  ]
  const segments = allSegments.filter((s) => s.count > 0)
  if (segments.length === 0) return null
  const tone = report.failed + report.blocked > 0 ? "is-failed" : report.flaky > 0 ? "is-flaky" : "is-passed"

  return h.div.class("run-summary").children(
    h.div.class("run-summary-head").children(
      h.div.class("run-summary-rate").children(
        h.span.class(`run-summary-pct ${tone}`).children(`${passRate}%`),
        h.span.class("run-summary-caption").children("pass rate")
      ),
      h.span.class("run-summary-count").children(
        h.span.class("is-strong").children(String(report.passed)),
        ` of ${executed} passed`
      )
    ),
    h.div.class("progress-track").attrs({ role: "group", "aria-label": "Filter by result segment" }).children(
      segments.map((seg) =>
        h.button
          .key(seg.key)
          .class(
            activeStatus === seg.status ? `progress-segment ${seg.cls} is-selected` : `progress-segment ${seg.cls}`
          )
          .attrs({
            type: "button",
            title: seg.title,
            "aria-label": seg.title,
            "aria-pressed": `${activeStatus === seg.status}`
          })
          .style({ flexGrow: String(seg.count) })
          .on("click", onSelectStatus(seg.status))
      )
    )
  )
}

const ReportAppNoDeps = Html.component({
  name: "ReportApp",
  props: Schema.Struct({}),
  model: Schema.Struct({
    statusFilter: StatusFilter,
    tagFilter: Schema.NullOr(Schema.String),
    filterMenuOpen: Schema.Boolean,
    searchQuery: Schema.String,
    viewMode: ViewMode,
    activePane: ActivePane,
    selectedTestKey: Schema.NullOr(Schema.String),
    selectedInfraId: Schema.NullOr(Schema.String),
    selectedAttemptIndex: Schema.NullOr(Schema.Int),
    attemptSelectOpen: Schema.Boolean,
    collapsedSuites: Schema.Array(Schema.String)
  }),
  message: ReportAppMessage,
  queries: {
    bundle: {
      query: GetReport,
      args: () => ({})
    }
  }
}).make({
  init: () => {
    const initialRoute = typeof window !== "undefined" ? parseReportHash(window.location.hash) : null
    return {
      statusFilter: "all" as const,
      tagFilter: null,
      filterMenuOpen: false,
      searchQuery: "",
      viewMode: "tree" as const,
      activePane: initialRoute?.kind === "overview"
        ? ("overview" as const)
        : initialRoute?.kind === "infra"
        ? ("infra" as const)
        : ("test" as const),
      selectedTestKey: initialRoute?.kind === "test" ? initialRoute.key : null,
      selectedInfraId: initialRoute?.kind === "infra" ? initialRoute.id : null,
      selectedAttemptIndex: null,
      attemptSelectOpen: false,
      collapsedSuites: []
    }
  },
  update: {
    ChangedStatusFilter: ($, { status }) =>
      $.evolve({
        statusFilter: $.model.statusFilter === status && status !== "all" ? "all" : status,
        activePane: "test",
        filterMenuOpen: false,
        selectedAttemptIndex: null,
        attemptSelectOpen: false
      }),
    ChangedTagFilter: ($, { tag }) =>
      $.evolve({
        tagFilter: $.model.tagFilter === tag ? null : tag,
        activePane: "test",
        filterMenuOpen: false,
        selectedAttemptIndex: null,
        attemptSelectOpen: false
      }),
    OpenedFilterMenu: ($) => $.model.filterMenuOpen ? $.model : $.evolve({ filterMenuOpen: true }),
    ClosedFilterMenu: ($) => $.model.filterMenuOpen ? $.evolve({ filterMenuOpen: false }) : $.model,
    UpdatedSearchQuery: ($, { query }) => $.evolve({ searchQuery: query }),
    ClearedFilters: ($) =>
      $.evolve({
        statusFilter: "all",
        tagFilter: null,
        filterMenuOpen: false,
        searchQuery: ""
      }),
    ChangedViewMode: ($, { mode }) => $.evolve({ viewMode: mode }),
    SelectedTest: ($, { key }) =>
      $.evolve({
        selectedTestKey: key,
        activePane: "test",
        filterMenuOpen: false,
        selectedAttemptIndex: null,
        attemptSelectOpen: false
      }).run(
        ScrollDetailTopCommand.make({}).pipe(Command.asNoop),
        SyncHashCommand.make({ hash: formatReportHash({ kind: "test", key }) }).pipe(Command.asNoop)
      ),
    SelectedInfra: ($, { id }) =>
      $.evolve({
        selectedInfraId: id,
        activePane: "infra",
        filterMenuOpen: false,
        attemptSelectOpen: false
      }).run(
        ScrollDetailTopCommand.make({}).pipe(Command.asNoop),
        SyncHashCommand.make({ hash: formatReportHash({ kind: "infra", id }) }).pipe(Command.asNoop)
      ),
    ToggledOverview: ($) => {
      const nextPane = $.model.activePane === "overview" ? "test" : "overview"
      const nextHash = nextPane === "overview"
        ? formatReportHash({ kind: "overview" })
        : $.model.selectedTestKey !== null
        ? formatReportHash({ kind: "test", key: $.model.selectedTestKey })
        : ""
      return $.evolve({
        activePane: nextPane,
        filterMenuOpen: false,
        attemptSelectOpen: false
      }).run(
        ScrollDetailTopCommand.make({}).pipe(Command.asNoop),
        ...(nextHash.length > 0 ? [SyncHashCommand.make({ hash: nextHash }).pipe(Command.asNoop)] : [])
      )
    },
    HashChanged: ($, { hash }) => {
      const route = parseReportHash(hash)
      if (route === null) return $.model
      if (route.kind === "overview") {
        return $.evolve({
          activePane: "overview",
          filterMenuOpen: false,
          attemptSelectOpen: false
        }).run(ScrollDetailTopCommand.make({}).pipe(Command.asNoop))
      }
      if (route.kind === "infra") {
        return $.evolve({
          selectedInfraId: route.id,
          activePane: "infra",
          filterMenuOpen: false,
          attemptSelectOpen: false
        }).run(ScrollDetailTopCommand.make({}).pipe(Command.asNoop))
      }
      return $.evolve({
        selectedTestKey: route.key,
        activePane: "test",
        statusFilter: "all",
        tagFilter: null,
        searchQuery: "",
        filterMenuOpen: false,
        selectedAttemptIndex: null,
        attemptSelectOpen: false
      }).run(ScrollDetailTopCommand.make({}).pipe(Command.asNoop))
    },
    SelectedAttempt: ($, { index }) => $.evolve({ selectedAttemptIndex: index, attemptSelectOpen: false }),
    OpenedAttemptSelect: ($) => $.model.attemptSelectOpen ? $.model : $.evolve({ attemptSelectOpen: true }),
    ClosedAttemptSelect: ($) => $.model.attemptSelectOpen ? $.evolve({ attemptSelectOpen: false }) : $.model,
    ToggledSuite: ($, { suiteKey }) =>
      $.evolve({
        collapsedSuites: (prev) => prev.includes(suiteKey) ? prev.filter((k) => k !== suiteKey) : [...prev, suiteKey]
      }),
    SteppedSelection: ($, { delta }) => {
      const result = $.queries.bundle
      if (!AsyncResult.isSuccess(result)) return $.model
      const visible = getVisibleList(result.value, $.model)
      if (visible.length === 0) return $.model
      const currentKey = $.model.selectedTestKey ?? pickDefaultTestKey(visible)
      const currentIdx = visible.findIndex((r) => testSelectionKey(r) === currentKey)
      const nextIdx = currentIdx < 0
        ? 0
        : Math.max(0, Math.min(visible.length - 1, currentIdx + delta))
      const next = visible[nextIdx]
      if (next === undefined) return $.model
      const nextKey = testSelectionKey(next)
      return $.evolve({
        selectedTestKey: nextKey,
        activePane: "test",
        selectedAttemptIndex: null
      }).run(
        ScrollDetailTopCommand.make({}).pipe(Command.asNoop),
        SyncHashCommand.make({ hash: formatReportHash({ kind: "test", key: nextKey }) }).pipe(Command.asNoop)
      )
    },
    PressedSearchShortcut: ($) => $.run(FocusSearchCommand.make({}).pipe(Command.asNoop))
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      "report-ui/hashchange",
      hashChangeStream.pipe(Stream.map((hash) => ReportAppMessage.HashChanged({ hash })))
    ),
    HtmlSubscription.shortcuts([
      { key: "j", message: ReportAppMessage.SteppedSelection({ delta: 1 }) },
      { key: "k", message: ReportAppMessage.SteppedSelection({ delta: -1 }) },
      { key: "/", message: ReportAppMessage.PressedSearchShortcut() },
      ...(!model.filterMenuOpen && !model.attemptSelectOpen && model.searchQuery.length > 0
        ? [{
          key: "Escape",
          whileTyping: true,
          message: ReportAppMessage.UpdatedSearchQuery({ query: "" })
        }]
        : [])
    ])
  ],
  view: (h, model) =>
    AsyncResult.match(h.queries.bundle, {
      onInitial: () =>
        h.div.class("report-shell").children(
          h.div.class("state-screen").attr("role", "status").children(
            h.span.class("spinner").attr("aria-hidden", "true"),
            h.span.children("Loading test report…")
          )
        ),
      onFailure: () =>
        h.div.class("report-shell").children(
          h.div.class("state-screen is-error").attr("role", "alert").children(
            AlertIcon(h, 20),
            h.span.children("Unable to load test report payload.")
          )
        ),
      onSuccess: ({ value: bundle }) => {
        const { fixtures, meta, report } = bundle
        const infrastructureIssues = collectInfrastructureIssues(bundle)
        const tagCounts = collectTagCounts(report.results)
        const visibleResults = getVisibleList(bundle, model)
        const hasGlobalIssues = infrastructureIssues.length > 0
        const failedTotal = report.failed + report.blocked
        const hasIssues = failedTotal > 0 || hasGlobalIssues

        const resolvedSelectedKey = model.selectedTestKey !== null && visibleResults.some((r) =>
            testSelectionKey(r) === model.selectedTestKey
          )
          ? model.selectedTestKey
          : pickDefaultTestKey(visibleResults)

        const selectedTest = resolvedSelectedKey !== null
          ? visibleResults.find((r) => testSelectionKey(r) === resolvedSelectedKey) ?? null
          : null

        const resolvedInfraId = model.selectedInfraId !== null && infrastructureIssues.some((item) =>
            item.id === model.selectedInfraId
          )
          ? model.selectedInfraId
          : infrastructureIssues[0]?.id ?? null

        const selectedInfra = resolvedInfraId !== null
          ? infrastructureIssues.find((item) => item.id === resolvedInfraId) ?? null
          : null

        const resolvedPane: ActivePane = model.activePane === "overview"
          ? "overview"
          : model.activePane === "infra" && selectedInfra !== null
          ? "infra"
          : report.results.length === 0 && selectedInfra !== null
          ? "infra"
          : "test"

        const hasActiveFilters = model.statusFilter !== "all" ||
          model.tagFilter !== null ||
          model.searchQuery.trim().length > 0

        const activeMenuFiltersCount = model.tagFilter !== null ? 1 : 0

        const verdictLabel = failedTotal > 0
          ? `${failedTotal} failed`
          : report.preRunFailures.length > 0
          ? `${report.preRunFailures.length} pre-run error${report.preRunFailures.length === 1 ? "" : "s"}`
          : hasGlobalIssues
          ? `${infrastructureIssues.length} fixture issue${infrastructureIssues.length === 1 ? "" : "s"}`
          : `All ${report.passed} passed`

        const verdictTone = hasIssues ? "failed" : report.flaky > 0 ? "flaky" : "passed"

        const isFailedActive = model.statusFilter === "failed" || model.statusFilter === "blocked"
        const isPassedActive = model.statusFilter === "passed" || model.statusFilter === "flaky"
        const collapsedSet = new Set(model.collapsedSuites)

        const showActiveChipBar = model.tagFilter !== null ||
          model.statusFilter === "blocked" ||
          model.statusFilter === "flaky" ||
          (isFailedActive && report.blocked > 0) ||
          (isPassedActive && report.flaky > 0)

        const paneKey = resolvedPane === "overview"
          ? "pane-overview"
          : resolvedPane === "infra"
          ? `pane-infra-${resolvedInfraId ?? "none"}`
          : `pane-test-${resolvedSelectedKey ?? "none"}`

        return h.div.class("report-shell").children(
          h.a.class("skip-link").attr("href", "#report-detail").children("Skip to test details"),
          h.header.class("topbar").children(
            h.div.class("topbar-left").children(
              h.div.class("brand").children(
                BrandMark(h),
                h.span.class("brand-name").children("kurogo")
              ),
              h.span.class("topbar-divider").attr("aria-hidden", "true"),
              h.span.class("topbar-title").attr("title", meta.title).children(meta.title),
              meta.branch !== undefined
                ? h.span.class("topbar-chip").attr("title", `Branch ${meta.branch}`).children(
                  GitBranchIcon(h, 12),
                  h.span.children(meta.branch)
                )
                : null
            ),
            h.div.class("topbar-right").children(
              h.span.class(`run-verdict is-${verdictTone}`).children(
                hasIssues ? StatusFailIcon(h, 14) : StatusPassIcon(h, 14),
                h.span.children(verdictLabel)
              ),
              h.span.class("topbar-stat").attr("title", "Total run duration").children(
                ClockIcon(h, 13),
                h.span.children(formatDuration(report.durationMs))
              ),
              h.span.class("topbar-sep").attr("aria-hidden", "true"),
              h.button
                .class(resolvedPane === "overview" ? "topbar-nav-btn is-active" : "topbar-nav-btn")
                .attrs({ type: "button", "aria-pressed": `${resolvedPane === "overview"}` })
                .on("click", ReportAppMessage.ToggledOverview())
                .children(
                  LayersIcon(h, 14),
                  h.span.children("Overview")
                ),
              ThemeToggle(h, { key: "theme-toggle" })
            )
          ),
          h.div.class("workspace-layout").children(
            h.aside.class("sidebar-rail").attr("aria-label", "Test results").children(
              h.div.class("sidebar-controls").children(
                renderRunSummary(h, report, model.statusFilter, (status) =>
                  ReportAppMessage.ChangedStatusFilter({ status })),
                report.results.length > 0
                  ? ToggleGroup(h, {
                    key: "sidebar-status-tabs",
                    props: {
                      value: [isFailedActive ? "failed" : isPassedActive ? "passed" : model.statusFilter],
                      items: [{ value: "all" }, { value: "failed" }, { value: "passed" }, { value: "skipped" }]
                    },
                    onEmit: ({ value }) => {
                      const next = value[0]
                      return ReportAppMessage.ChangedStatusFilter({
                        status: next === "failed" || next === "passed" || next === "skipped" ? next : "all"
                      })
                    },
                    view: (toggleGroup) =>
                      toggleGroup.root(
                        h.div.class("sidebar-status-tabs").attr("aria-label", "Filter by status")
                      ).children(
                        toggleGroup.item({
                          element: h.button
                            .key("st-all")
                            .class(model.statusFilter === "all" ? "sb-tab is-all is-active" : "sb-tab is-all")
                            .attr("type", "button"),
                          value: "all"
                        }).children(
                          h.span.children("All"),
                          h.span.class("sb-tab-count").children(String(report.results.length))
                        ),
                        toggleGroup.item({
                          element: h.button
                            .key("st-failed")
                            .class(isFailedActive ? "sb-tab is-failed is-active" : "sb-tab is-failed")
                            .attrs({
                              type: "button",
                              title: report.blocked > 0
                                ? `${report.failed} failed, ${report.blocked} blocked`
                                : "Failed"
                            }),
                          value: "failed"
                        }).children(
                          h.span.class("sb-tab-dot").attr("aria-hidden", "true"),
                          h.span.children("Failed"),
                          h.span.class("sb-tab-count").children(String(failedTotal))
                        ),
                        toggleGroup.item({
                          element: h.button
                            .key("st-passed")
                            .class(isPassedActive ? "sb-tab is-passed is-active" : "sb-tab is-passed")
                            .attrs({
                              type: "button",
                              title: report.flaky > 0 ? `${report.passed} passed (${report.flaky} flaky)` : "Passed"
                            }),
                          value: "passed"
                        }).children(
                          h.span.class("sb-tab-dot").attr("aria-hidden", "true"),
                          h.span.children("Passed"),
                          h.span.class("sb-tab-count").children(String(report.passed))
                        ),
                        toggleGroup.item({
                          element: h.button
                            .key("st-skipped")
                            .class(
                              model.statusFilter === "skipped" ? "sb-tab is-skipped is-active" : "sb-tab is-skipped"
                            )
                            .attr("type", "button"),
                          value: "skipped"
                        }).children(
                          h.span.class("sb-tab-dot").attr("aria-hidden", "true"),
                          h.span.children("Skipped"),
                          h.span.class("sb-tab-count").children(String(report.skipped))
                        )
                      )
                  })
                  : null,
                h.div.class("sidebar-search-row").children(
                  h.div.class("search-box").children(
                    SearchIcon(h, 14),
                    h.input
                      .id(SEARCH_INPUT_ID)
                      .class("search-input")
                      .attrs({
                        type: "search",
                        placeholder: "Filter tests, errors, tags…",
                        "aria-label": "Filter tests",
                        autocomplete: "off",
                        spellcheck: "false"
                      })
                      .value(model.searchQuery)
                      .on("input", ({ value }) =>
                        ReportAppMessage.UpdatedSearchQuery({ query: value })),
                    model.searchQuery.length > 0
                      ? h.button
                        .class("search-clear")
                        .attrs({ type: "button", "aria-label": "Clear search" })
                        .on("click", ReportAppMessage.UpdatedSearchQuery({ query: "" }))
                        .children(CloseIcon(h, 12))
                      : h.kbd.class("search-kbd").attr("title", "Press / to search").children("/")
                  ),
                  Popover(h, {
                    key: "filter-popover",
                    props: {
                      open: model.filterMenuOpen,
                      side: "bottom",
                      align: "end",
                      sideOffset: 6
                    },
                    onEmit: {
                      RequestedOpen: () =>
                        ReportAppMessage.OpenedFilterMenu(),
                      RequestedClose: () =>
                        ReportAppMessage.ClosedFilterMenu(),
                      Settled: () => undefined
                    },
                    view: (popover) =>
                      h.div.class("filter-popover-wrap").children(
                        popover.trigger({
                          element: h.button
                            .class(
                              model.filterMenuOpen || activeMenuFiltersCount > 0
                                ? "filter-menu-btn is-active"
                                : "filter-menu-btn"
                            )
                            .attrs({
                              type: "button",
                              "aria-label": "Filter options and tags",
                              title: "Filter options and tags"
                            })
                        }).children(
                          SlidersIcon(h, 14),
                          activeMenuFiltersCount > 0
                            ? h.span.class("filter-btn-badge").children(String(activeMenuFiltersCount))
                            : null
                        ),
                        popover.portal(h.div)?.children(
                          popover.positioner(h.div.class("filter-popover-positioner")).children(
                            popover.popup(h.div.class("filter-popover"))
                              .attr("aria-label", "Filter options and tags")
                              .children(
                                h.div.class("popover-section").children(
                                  h.div.class("popover-label").children("Layout"),
                                  ToggleGroup(h, {
                                    key: "view-mode-toggle",
                                    props: {
                                      value: [model.viewMode],
                                      items: [{ value: "tree" }, { value: "flat" }]
                                    },
                                    onEmit: ({ value }) => {
                                      const next = value[0]
                                      return next === "tree" || next === "flat"
                                        ? ReportAppMessage.ChangedViewMode({ mode: next })
                                        : undefined
                                    },
                                    view: (toggleGroup) =>
                                      toggleGroup.root(
                                        h.div.class("segmented-control is-full").attr("aria-label", "View mode")
                                      ).children(
                                        toggleGroup.item({
                                          element: h.button
                                            .class(model.viewMode === "tree" ? "seg-btn is-active" : "seg-btn")
                                            .attr("type", "button"),
                                          value: "tree"
                                        }).children("Tree"),
                                        toggleGroup.item({
                                          element: h.button
                                            .class(model.viewMode === "flat" ? "seg-btn is-active" : "seg-btn")
                                            .attr("type", "button"),
                                          value: "flat"
                                        }).children("Flat")
                                      )
                                  })
                                ),
                                tagCounts.length > 0
                                  ? h.div.class("popover-section").children(
                                    h.div.class("popover-label").children("Tags"),
                                    ScrollArea(h, {
                                      key: "tag-scroll-area",
                                      view: (scrollArea) =>
                                        scrollArea.root(h.div.class("tag-scroll-root")).children(
                                          scrollArea.viewport(h.div.class("tag-scroll-viewport")).children(
                                            scrollArea.content(h.div.class("tag-scroll-content")).children(
                                              tagCounts.map(({ count, tag }) =>
                                                h.button
                                                  .key(`topt-${tag}`)
                                                  .class(
                                                    model.tagFilter === tag
                                                      ? "tag-popover-item is-active"
                                                      : "tag-popover-item"
                                                  )
                                                  .attr("type", "button")
                                                  .on("click", ReportAppMessage.ChangedTagFilter({ tag }))
                                                  .children(
                                                    h.span.class("is-mono").children(`#${tag}`),
                                                    h.span.class("tag-popover-count").children(String(count))
                                                  )
                                              )
                                            )
                                          ),
                                          scrollArea.scrollbar({
                                            element: h.div.class("tag-scroll-bar"),
                                            thumb: h.div.class("tag-scroll-thumb"),
                                            orientation: "vertical"
                                          })
                                        )
                                    })
                                  )
                                  : null
                              )
                          )
                        )
                      )
                  })
                ),
                showActiveChipBar
                  ? h.div.class("sidebar-active-bar").children(
                    isFailedActive && report.blocked > 0
                      ? Toggle(h, {
                        element: h.button
                          .key("st-blocked-sub")
                          .class(
                            model.statusFilter === "blocked"
                              ? "subfilter-pill is-blocked is-active"
                              : "subfilter-pill is-blocked"
                          )
                          .attr("type", "button"),
                        props: { pressed: model.statusFilter === "blocked" },
                        onToggle: ({ pressed }) =>
                          ReportAppMessage.ChangedStatusFilter({
                            status: pressed ? "blocked" : "failed"
                          })
                      }).children(`Blocked only (${report.blocked})`)
                      : null,
                    isPassedActive && report.flaky > 0
                      ? Toggle(h, {
                        element: h.button
                          .key("st-flaky-sub")
                          .class(
                            model.statusFilter === "flaky"
                              ? "subfilter-pill is-flaky is-active"
                              : "subfilter-pill is-flaky"
                          )
                          .attr("type", "button"),
                        props: { pressed: model.statusFilter === "flaky" },
                        onToggle: ({ pressed }) =>
                          ReportAppMessage.ChangedStatusFilter({
                            status: pressed ? "flaky" : "passed"
                          })
                      }).children(`Flaky only (${report.flaky})`)
                      : null,
                    model.tagFilter !== null
                      ? h.button
                        .key("active-tag")
                        .class("active-tag-chip")
                        .attrs({ type: "button", title: "Remove tag filter" })
                        .on("click", ReportAppMessage.ChangedTagFilter({ tag: null }))
                        .children(
                          h.span.children(`#${model.tagFilter}`),
                          CloseIcon(h, 11)
                        )
                      : null,
                    hasActiveFilters
                      ? h.button
                        .class("clear-filters-btn")
                        .attr("type", "button")
                        .on("click", ReportAppMessage.ClearedFilters())
                        .children("Reset")
                      : null
                  )
                  : null
              ),
              h.div.class("sidebar-scroll").children(
                renderInfrastructureSection(h, infrastructureIssues, {
                  selectedInfraId: resolvedPane === "infra" ? resolvedInfraId : null,
                  collapsedSet,
                  onToggleSuite: (suiteKey) => ReportAppMessage.ToggledSuite({ suiteKey }),
                  onSelectInfra: (id) => ReportAppMessage.SelectedInfra({ id })
                }),
                report.results.length > 0
                  ? renderTestTree(h, visibleResults, {
                    viewMode: model.viewMode,
                    selectedKey: resolvedPane === "test" ? resolvedSelectedKey : null,
                    collapsedSuites: model.collapsedSuites,
                    onToggleSuite: (suiteKey) => ReportAppMessage.ToggledSuite({ suiteKey }),
                    onSelect: (key) => ReportAppMessage.SelectedTest({ key })
                  })
                  : null
              ),
              report.results.length > 0
                ? h.footer.class("sidebar-footer").children(
                  h.span.class("sidebar-footer-count").children(
                    hasActiveFilters
                      ? `${visibleResults.length} of ${report.results.length} tests`
                      : `${report.results.length} tests`
                  ),
                  h.span.class("kbd-hint").attr("title", "Use j and k to move between tests").children(
                    h.kbd.children("j"),
                    h.kbd.children("k"),
                    h.span.children("navigate")
                  )
                )
                : null
            ),
            h.main.id("report-detail").class("detail-pane").attr("tabindex", "-1").children(
              h.div.key(paneKey).class("detail-anim").children(
                resolvedPane === "overview"
                  ? renderOverviewPanel(h, bundle, (key) => ReportAppMessage.SelectedTest({ key }))
                  : resolvedPane === "infra" && selectedInfra !== null
                  ? renderInfrastructureDetail(
                    h,
                    selectedInfra,
                    report.results,
                    (key) => ReportAppMessage.SelectedTest({ key })
                  )
                  : selectedTest !== null
                  ? renderTestDetail(h, selectedTest, {
                    fixtures,
                    infrastructureIssues,
                    selectedAttemptIndex: model.selectedAttemptIndex,
                    attemptSelectOpen: model.attemptSelectOpen,
                    onSelectAttempt: (index) => ReportAppMessage.SelectedAttempt({ index }),
                    onOpenAttemptSelect: () => ReportAppMessage.OpenedAttemptSelect(),
                    onCloseAttemptSelect: () => ReportAppMessage.ClosedAttemptSelect(),
                    onSelectTag: (tag) => ReportAppMessage.ChangedTagFilter({ tag }),
                    onSelectInfra: (id) => ReportAppMessage.SelectedInfra({ id })
                  })
                  : h.div.class("empty-pane").children(
                    h.span.class("empty-pane-icon").children(InboxIcon(h, 22)),
                    h.p.class("empty-pane-title").children(
                      hasActiveFilters ? "No tests match the active filters" : "Nothing selected"
                    ),
                    h.p.class("empty-pane-text").children(
                      "Select a test from the sidebar to inspect steps, failures, and artifacts."
                    ),
                    hasActiveFilters
                      ? h.button
                        .class("action-btn")
                        .attr("type", "button")
                        .on("click", ReportAppMessage.ClearedFilters())
                        .children("Clear active filters")
                      : null
                  )
              )
            )
          )
        )
      }
    })
})

export const ReportApp = ReportAppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetReport.layer,
      GetArtifact.layer,
      ScrollDetailTopCommand.layer,
      SyncHashCommand.layer,
      FocusSearchCommand.layer
    )
  )
)
