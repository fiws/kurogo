import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import * as BrowserHost from "effect/ui/html/BrowserHost"
import { ReportApp } from "./components/ReportApp.ts"
import { ReportDataSource } from "./services/ReportDataSource.ts"

const hasEmbeddedPayload = (): boolean =>
  typeof document !== "undefined" &&
  (document.getElementById("kurogo-report")?.textContent?.trim().length ?? 0) > 0

const layerBrowserStorage: Layer.Layer<KeyValueStore.KeyValueStore> = Layer.unwrap(
  Effect.sync(() => {
    if (typeof window !== "undefined") {
      try {
        const storage = window.localStorage
        if (typeof storage?.getItem === "function") {
          return KeyValueStore.layerStorage(() => storage)
        }
      } catch {
        // Storage may be unavailable in private browsing, sandboxed iframes, or file:// contexts.
      }
    }
    return KeyValueStore.layerMemory
  })
)

const AppRuntimeLayer = Layer.mergeAll(FetchHttpClient.layer, layerBrowserStorage)

export const Main = Layer.unwrap(
  Effect.gen(function*() {
    const appEl = document.getElementById("app")!
    if (!hasEmbeddedPayload() && import.meta.env.DEV) {
      const { DevMockApp } = yield* Effect.promise(() => import("./components/DevMockApp.ts"))
      return BrowserHost.mount(DevMockApp, {}, appEl).pipe(
        Layer.provide(AppRuntimeLayer)
      )
    }
    return BrowserHost.mount(ReportApp, {}, appEl).pipe(
      Layer.provide(
        ReportDataSource.layerEmbedded("kurogo-report").pipe(
          Layer.provideMerge(AppRuntimeLayer)
        )
      )
    )
  })
)

Layer.launch(Main).pipe(Effect.runFork)
