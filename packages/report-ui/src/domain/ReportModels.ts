import * as Schema from "effect/Schema"
import * as Query from "effect/ui/Query"
import { ArtifactContent, FixtureRecord, ReportBundle, ReportMeta } from "kurogo/testing/HtmlReporter"

export { ArtifactContent, FixtureRecord, ReportBundle, ReportMeta }

export const StatusFilter = Schema.Literals([
  "all",
  "failed",
  "blocked",
  "passed",
  "flaky",
  "skipped"
])

export type StatusFilter = typeof StatusFilter.Type

export const ViewMode = Schema.Literals(["tree", "flat"])

export type ViewMode = typeof ViewMode.Type

export const ActivePane = Schema.Literals(["test", "infra", "overview"])

export type ActivePane = typeof ActivePane.Type

export class ReportLoadError extends Schema.TaggedError<ReportLoadError>()("ReportLoadError", {
  reason: Schema.String
}) {}

export class ArtifactLoadError extends Schema.TaggedError<ArtifactLoadError>()("ArtifactLoadError", {
  artifactKey: Schema.String,
  reason: Schema.String
}) {}

export const ReportTag = Query.Tag("report-ui/report")
