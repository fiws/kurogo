import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { type ArtifactContent, ArtifactLoadError, ReportBundle, ReportLoadError } from "../domain/ReportModels.ts"

const decodeReportBundleJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ReportBundle))

const encodeRelativeArtifactUrl = (rawPath: string): string => {
  if (/^(?:data:|https?:\/\/|blob:)/i.test(rawPath)) return rawPath
  return rawPath
    .split("/")
    .map((segment) => (segment === "" || segment === "." || segment === ".." ? segment : encodeURIComponent(segment)))
    .join("/")
}

const loadExternalArtifact = (
  httpClient: HttpClient.HttpClient,
  artifactKey: string,
  mediaType: string,
  path: string
): Effect.Effect<ArtifactContent> => {
  const url = encodeRelativeArtifactUrl(path)
  if (mediaType.startsWith("image/")) {
    return Effect.succeed({ _tag: "Image", mediaType, src: url })
  }
  return httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.map((text): ArtifactContent => {
      if (mediaType.includes("html")) {
        return { _tag: "Html", mediaType, html: text }
      }
      if (mediaType.includes("json")) {
        return { _tag: "Json", mediaType, text }
      }
      return { _tag: "Text", mediaType, text }
    }),
    Effect.catch(() =>
      Effect.succeed<ArtifactContent>({
        _tag: "Unavailable",
        mediaType,
        reason: `Artifact "${artifactKey}" is stored on disk at "${path}" and could not be loaded.`
      })
    )
  )
}

export interface ReportDataSourceService {
  readonly loadReport: () => Effect.Effect<ReportBundle, ReportLoadError>
  readonly loadArtifact: (
    artifactKey: string,
    mediaType: string,
    path?: string
  ) => Effect.Effect<ArtifactContent, ArtifactLoadError>
}

export class ReportDataSource extends Context.Service<ReportDataSource, ReportDataSourceService>()(
  "@kurogo/report-ui/ReportDataSource"
) {
  static readonly layerBundle = (
    bundle: ReportBundle
  ): Layer.Layer<ReportDataSource, never, HttpClient.HttpClient> =>
    Layer.effect(
      ReportDataSource,
      Effect.gen(function*() {
        const httpClient = yield* HttpClient.HttpClient
        return ReportDataSource.of({
          loadReport: () => Effect.succeed(bundle),
          loadArtifact: (artifactKey, mediaType, path) => {
            const found = bundle.artifacts?.[artifactKey]
            if (found !== undefined) {
              return Effect.succeed(found)
            }
            if (path !== undefined) {
              return loadExternalArtifact(httpClient, artifactKey, mediaType, path)
            }
            return Effect.succeed({
              _tag: "Unavailable",
              mediaType,
              reason: `Artifact "${artifactKey}" is not bundled in this report.`
            })
          }
        })
      })
    )

  static readonly layerEmbedded = (
    elementId = "kurogo-report"
  ): Layer.Layer<ReportDataSource, never, HttpClient.HttpClient> =>
    Layer.effect(
      ReportDataSource,
      Effect.gen(function*() {
        const httpClient = yield* HttpClient.HttpClient
        const loadBundle = yield* Effect.cached(
          Effect.gen(function*() {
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
          })
        )

        return ReportDataSource.of({
          loadReport: () => loadBundle,
          loadArtifact: Effect.fnUntraced(function*(artifactKey: string, mediaType: string, path?: string) {
            const bundle = yield* loadBundle.pipe(
              Effect.mapError((err) =>
                new ArtifactLoadError({
                  artifactKey,
                  reason: err.reason
                })
              )
            )
            const found = bundle.artifacts?.[artifactKey]
            if (found !== undefined) {
              return found
            }
            if (path !== undefined) {
              return yield* loadExternalArtifact(httpClient, artifactKey, mediaType, path)
            }
            return {
              _tag: "Unavailable",
              mediaType,
              reason: `Artifact "${artifactKey}" is stored on disk and was not inlined into the report.`
            }
          })
        })
      })
    )
}
