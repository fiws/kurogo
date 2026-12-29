import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import {
  type ArtifactContent,
  ArtifactLoadError,
  type MockScenarioId,
  ReportBundle,
  ReportLoadError
} from "../domain/ReportModels.ts"
import { getMockReportBundle } from "./MockReportData.ts"

const decodeReportBundleJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ReportBundle))

export interface ReportDataSourceService {
  readonly isMock: boolean
  readonly loadReport: (scenario?: MockScenarioId) => Effect.Effect<ReportBundle, ReportLoadError>
  readonly loadArtifact: (
    artifactKey: string,
    mediaType: string,
    scenario?: MockScenarioId
  ) => Effect.Effect<ArtifactContent, ArtifactLoadError>
}

export class ReportDataSource extends Context.Service<ReportDataSource, ReportDataSourceService>()(
  "@kurogo/report-ui/ReportDataSource"
) {
  static readonly layerMock = (defaultScenario: MockScenarioId = "mixed"): Layer.Layer<ReportDataSource> =>
    Layer.succeed(
      ReportDataSource,
      ReportDataSource.of({
        isMock: true,
        loadReport: (scenario = defaultScenario) => Effect.succeed(getMockReportBundle(scenario)),
        loadArtifact: (artifactKey, mediaType, scenario = defaultScenario) => {
          const bundle = getMockReportBundle(scenario)
          const found = bundle.artifacts?.[artifactKey]
          if (found !== undefined) {
            return Effect.succeed(found)
          }
          return Effect.succeed({
            _tag: "Unavailable",
            mediaType,
            reason: `Mock artifact not bundled for key "${artifactKey}"`
          })
        }
      })
    )

  static readonly layerEmbedded = (elementId = "kurogo-report"): Layer.Layer<ReportDataSource> =>
    Layer.succeed(
      ReportDataSource,
      ReportDataSource.of({
        isMock: false,
        loadReport: Effect.fnUntraced(function*() {
          const raw = yield* Effect.sync(() =>
            typeof document !== "undefined" ? document.getElementById(elementId)?.textContent ?? null : null
          )
          if (raw === null || raw.trim().length === 0) {
            return yield* new ReportLoadError({
              reason: `No embedded report payload found in <script id="${elementId}">`
            })
          }
          return yield* decodeReportBundleJson(raw).pipe(
            Effect.mapError((err) =>
              new ReportLoadError({
                reason: `Failed to decode embedded report JSON: ${String(err)}`
              })
            )
          )
        }),
        loadArtifact: Effect.fnUntraced(function*(artifactKey: string, mediaType: string) {
          const raw = yield* Effect.sync(() =>
            typeof document !== "undefined" ? document.getElementById(elementId)?.textContent ?? null : null
          )
          if (raw === null || raw.trim().length === 0) {
            return yield* new ArtifactLoadError({
              artifactKey,
              reason: "Embedded report payload is unavailable"
            })
          }
          const bundle = yield* decodeReportBundleJson(raw).pipe(
            Effect.mapError((err) =>
              new ArtifactLoadError({
                artifactKey,
                reason: `Failed to decode embedded report JSON: ${String(err)}`
              })
            )
          )
          const found = bundle.artifacts?.[artifactKey]
          if (found !== undefined) {
            return found
          }
          return {
            _tag: "Unavailable",
            mediaType,
            reason: `Artifact "${artifactKey}" is stored on disk and was not inlined into the report.`
          }
        })
      })
    )
}
