import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Query from "effect/ui/Query"
import {
  ArtifactContent,
  ArtifactLoadError,
  MockScenarioId,
  ReportBundle,
  ReportLoadError,
  ReportTag
} from "../domain/ReportModels.ts"
import { ReportDataSource } from "../services/ReportDataSource.ts"

export class GetReport extends Query.Service<GetReport>()(
  "@kurogo/report-ui/GetReport",
  {
    args: { scenario: MockScenarioId },
    success: ReportBundle,
    error: ReportLoadError,
    staleTime: Infinity,
    tags: [ReportTag]
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const source = yield* ReportDataSource
      return ({ scenario }) => source.loadReport(scenario)
    })
  )
}

export class GetArtifact extends Query.Service<GetArtifact>()(
  "@kurogo/report-ui/GetArtifact",
  {
    args: {
      artifactKey: Schema.String,
      mediaType: Schema.String,
      scenario: MockScenarioId
    },
    success: ArtifactContent,
    error: ArtifactLoadError,
    staleTime: Infinity,
    tags: [ReportTag]
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const source = yield* ReportDataSource
      return ({ artifactKey, mediaType, scenario }) => source.loadArtifact(artifactKey, mediaType, scenario)
    })
  )
}
