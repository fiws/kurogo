import type * as Html from "effect/ui/html/Html"
import type { EffectiveStatus } from "../domain/ReportTree.ts"
import { StatusBlockedIcon, StatusFailIcon, StatusFlakyIcon, StatusPassIcon, StatusSkippedIcon } from "./Icons.ts"

const STATUS_LABELS: Record<EffectiveStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  flaky: "Flaky",
  blocked: "Blocked",
  skipped: "Skipped"
}

const statusLabel = (status: EffectiveStatus): string => STATUS_LABELS[status]

export const renderStatusGlyph = <M>(h: Html.H<M>, status: EffectiveStatus, size: number) => {
  switch (status) {
    case "passed":
      return StatusPassIcon(h, size)
    case "failed":
      return StatusFailIcon(h, size)
    case "flaky":
      return StatusFlakyIcon(h, size)
    case "blocked":
      return StatusBlockedIcon(h, size)
    case "skipped":
      return StatusSkippedIcon(h, size)
  }
}

export const renderStatusBadge = <M>(h: Html.H<M>, status: EffectiveStatus, label: string = statusLabel(status)) =>
  h.span.class(`status-badge is-${status}`).children(
    renderStatusGlyph(h, status, 13),
    h.span.children(label)
  )
