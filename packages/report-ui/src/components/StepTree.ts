import * as Schema from "effect/Schema"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import type * as View from "effect/ui/View"
import * as Reporter from "kurogo/testing/Reporter"
import { computeMaxStepDuration, formatDuration } from "../domain/ReportTree.ts"
import { ChevronDownIcon, ChevronRightIcon, StatusBlockedIcon, StatusFailIcon, StatusPassIcon } from "./Icons.ts"

const StepTreeMessage = UiSchema.TaggedEnum({
  ToggledGroup: { path: Schema.String },
  ToggledLabel: { path: Schema.String }
})

const countStepNodes = (steps: ReadonlyArray<Reporter.StepNode>): number => {
  let count = 0
  const walk = (nodes: ReadonlyArray<Reporter.StepNode>) => {
    for (const node of nodes) {
      count += 1
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(steps)
  return count
}

const hasNonPassedDescendant = (step: Reporter.StepNode): boolean => {
  if (step.status !== "passed") return true
  return step.children.some(hasNonPassedDescendant)
}

const collectInitialCollapsedGroups = (steps: ReadonlyArray<Reporter.StepNode>): Array<string> => {
  if (countStepNodes(steps) <= 15) return []
  const collapsed: Array<string> = []
  const walk = (nodes: ReadonlyArray<Reporter.StepNode>, prefix: string) => {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!
      const path = prefix.length === 0 ? String(i) : `${prefix}.${i}`
      if (node.children.length > 0) {
        if (!hasNonPassedDescendant(node)) {
          collapsed.push(path)
        } else {
          walk(node.children, path)
        }
      }
    }
  }
  walk(steps, "")
  return collapsed
}

export const StepTree = Html.component({
  name: "StepTree",
  props: Schema.Struct({
    steps: Schema.Array(Reporter.StepNode)
  }),
  model: Schema.Struct({
    collapsedGroups: Schema.Array(Schema.String),
    expandedLabels: Schema.Array(Schema.String)
  }),
  message: StepTreeMessage
}).make({
  init: ($) => ({
    collapsedGroups: collectInitialCollapsedGroups($.props.steps),
    expandedLabels: []
  }),
  update: {
    ToggledGroup: ($, { path }) =>
      $.evolve({
        collapsedGroups: (prev) => prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
      }),
    ToggledLabel: ($, { path }) =>
      $.evolve({
        expandedLabels: (prev) => prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]
      })
  },
  view: (h, model) => {
    const steps = h.props.steps
    if (steps.length === 0) {
      return h.div.class("empty-inline").children("No structured steps recorded for this attempt.")
    }

    const maxMs = computeMaxStepDuration(steps)
    const collapsedSet = new Set(model.collapsedGroups)
    const expandedLabelSet = new Set(model.expandedLabels)

    const renderNode = (
      step: Reporter.StepNode,
      depth: number,
      path: string
    ): View.Content<typeof StepTreeMessage.Type> => {
      const hasChildren = step.children.length > 0
      const isCollapsed = hasChildren && collapsedSet.has(path)
      const isLabelExpanded = expandedLabelSet.has(path)
      const barPercent = maxMs > 0 ? Math.max(2, Math.min(100, Math.round((step.durationMs / maxMs) * 100))) : 0
      const statusIcon = step.status === "passed"
        ? StatusPassIcon(h, 13)
        : step.status === "interrupted"
        ? StatusBlockedIcon(h, 13)
        : StatusFailIcon(h, 13)

      return h.li.key(`s-${path}`).class("step-node").children(
        h.div
          .class(`step-row is-${step.status}${isLabelExpanded ? " is-label-expanded" : ""}`)
          .style({ paddingLeft: `${8 + depth * 18}px` })
          .children(
            hasChildren
              ? h.button
                .class("step-collapse-btn")
                .attrs({
                  type: "button",
                  "aria-expanded": `${!isCollapsed}`,
                  "aria-label": isCollapsed ? `Expand step ${step.label}` : `Collapse step ${step.label}`
                })
                .on("click", StepTreeMessage.ToggledGroup({ path }))
                .children(isCollapsed ? ChevronRightIcon(h, 12) : ChevronDownIcon(h, 12))
              : h.span.class("step-collapse-spacer").attr("aria-hidden", "true"),
            h.span.class(`step-icon is-${step.status}`).children(statusIcon),
            h.span.class(`step-kind is-${step.kind}`).children(step.kind),
            h.button
              .class(isLabelExpanded ? "step-label-btn is-expanded" : "step-label-btn")
              .attrs({
                type: "button",
                title: step.label,
                "aria-expanded": `${isLabelExpanded}`
              })
              .on("click", StepTreeMessage.ToggledLabel({ path }))
              .children(step.label),
            hasChildren && isCollapsed
              ? h.span.class("step-child-count").children(`${step.children.length} steps`)
              : null,
            step.callSite !== undefined
              ? h.span.class("step-site").attr("title", step.callSite).children(step.callSite)
              : null,
            h.span.class("step-bar-wrap").children(
              h.span
                .class(`step-bar is-${step.status}`)
                .style({ width: `${barPercent}%` })
            ),
            h.span.class("step-duration").children(formatDuration(step.durationMs))
          ),
        hasChildren && !isCollapsed
          ? h.ul.class("step-children").children(
            step.children.map((child, idx) => renderNode(child, depth + 1, `${path}.${idx}`))
          )
          : null
      )
    }

    return h.ul.class("step-tree").children(
      steps.map((step, idx) => renderNode(step, 0, String(idx)))
    )
  }
})
