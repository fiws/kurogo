import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Query from "effect/ui/Query"
import { ArtifactContent, ArtifactLoadError, ReportBundle, ReportLoadError, ReportTag } from "../domain/ReportModels.ts"
import { ReportDataSource } from "../services/ReportDataSource.ts"

export class GetReport extends Query.Service<GetReport>()(
  "@kurogo/report-ui/GetReport",
  {
    args: {},
    success: ReportBundle,
    error: ReportLoadError,
    staleTime: Infinity,
    tags: [ReportTag]
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const source = yield* ReportDataSource
      return () => source.loadReport()
    })
  )
}

export class GetArtifact extends Query.Service<GetArtifact>()(
  "@kurogo/report-ui/GetArtifact",
  {
    args: {
      artifactKey: Schema.String,
      mediaType: Schema.String,
      path: Schema.optional(Schema.String)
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
      return ({ artifactKey, mediaType, path }) => source.loadArtifact(artifactKey, mediaType, path)
    })
  )
}
