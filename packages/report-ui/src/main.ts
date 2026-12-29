import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as BrowserHost from "effect/ui/html/BrowserHost"
import { ReportApp } from "./components/ReportApp.ts"
import { ReportDataSource } from "./services/ReportDataSource.ts"

const hasEmbeddedPayload = (): boolean =>
  typeof document !== "undefined" &&
  (document.getElementById("kurogo-report")?.textContent?.trim().length ?? 0) > 0

export const Main = Layer.suspend(() => {
  const embedded = hasEmbeddedPayload()
  const dataLayer = embedded
    ? ReportDataSource.layerEmbedded("kurogo-report")
    : ReportDataSource.layerMock("mixed")

  return BrowserHost.mount(
    ReportApp,
    {
      initialScenario: "mixed",
      showMockControls: !embedded
    },
    document.getElementById("app")!
  ).pipe(Layer.provide(dataLayer))
})

Layer.launch(Main).pipe(Effect.runFork)
