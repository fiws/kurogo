import * as Schema from "effect/Schema"
import * as Query from "effect/ui/Query"
import * as Reporter from "kurogo/testing/Reporter"

export const FixtureRecord = Schema.Struct({
  fixtureId: Schema.String,
  tier: Reporter.FixtureTier,
  status: Schema.Literals(["built", "failed"]),
  durationMs: Schema.optional(Schema.Number),
  branch: Schema.optional(Schema.String),
  workerId: Schema.optional(Schema.Int),
  failure: Schema.optional(Reporter.TestFailure)
})

export type FixtureRecord = typeof FixtureRecord.Type

export const ReportMeta = Schema.Struct({
  title: Schema.String,
  generatedAt: Schema.String,
  kurogoVersion: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String)
})

export type ReportMeta = typeof ReportMeta.Type

export const ArtifactContent = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag("Image"),
    mediaType: Schema.String,
    src: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Html"),
    mediaType: Schema.String,
    html: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Json"),
    mediaType: Schema.String,
    text: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Text"),
    mediaType: Schema.String,
    text: Schema.String
  }),
  Schema.Struct({
    _tag: Schema.tag("Unavailable"),
    mediaType: Schema.String,
    reason: Schema.String
  })
])

export type ArtifactContent = typeof ArtifactContent.Type

export const ReportBundle = Schema.Struct({
  meta: ReportMeta,
  report: Reporter.RunReport,
  fixtures: Schema.Array(FixtureRecord),
  artifacts: Schema.optional(Schema.Record(Schema.String, ArtifactContent))
})

export type ReportBundle = typeof ReportBundle.Type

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

export const MockScenarioId = Schema.Literals(["mixed", "all-passed", "pre-run-failure"])

export type MockScenarioId = typeof MockScenarioId.Type

export class ReportLoadError extends Schema.TaggedError<ReportLoadError>()("ReportLoadError", {
  reason: Schema.String
}) {}

export class ArtifactLoadError extends Schema.TaggedError<ArtifactLoadError>()("ArtifactLoadError", {
  artifactKey: Schema.String,
  reason: Schema.String
}) {}

export const ReportTag = Query.Tag("report-ui/report")
