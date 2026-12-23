/**
 * Demonstrates managed `BrowserPool` configuration (`withDefaultContext`,
 * `withPageSetup`, `pool.newPage`), explicit-handle CDP escape hatches
 * (`Chromium.send` with `kurogo/cdp-protocol`), concurrent isolated pages,
 * PDF rendering, and selective `BrowserError` recovery with `Effect.catchReason`.
 *
 * Run from the repository root:
 *   pnpm exec tsx --tsconfig tsconfig.tests.json packages/kurogo/examples/03-cdp-and-concurrent-pages.ts
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Schema } from "effect"
import { Browser, BrowserPool, Locator } from "kurogo"
import { Chromium } from "kurogo/browsers"
import * as Emulation from "kurogo/cdp-protocol/Emulation"
import * as Performance from "kurogo/cdp-protocol/Performance"

const PageSummary = Schema.Struct({
  label: Schema.String,
  title: Schema.String,
  timezoneOffset: Schema.Int,
  domNodeCount: Schema.Int
})

const missingBanner = Locator.css(".does-not-exist").pipe(Locator.describe("optional banner"))

const targets = [
  { label: "tokyo", timezoneId: "Asia/Tokyo", heading: "Tokyo Dashboard" },
  { label: "london", timezoneId: "Europe/London", heading: "London Dashboard" }
] as const

const inspectTarget = (
  pool: BrowserPool.BrowserPool,
  target: (typeof targets)[number]
) =>
  Effect.scoped(
    Effect.gen(function*() {
      const page = yield* pool.newPage()

      // Explicit-handle CDP escape hatch (`R = never`).
      yield* Chromium.send(page, Emulation.setTimezoneOverride, {
        timezoneId: target.timezoneId
      })

      yield* page.setContent(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>${target.heading}</title></head>
  <body>
    <main>
      <h1>${target.heading}</h1>
      <p>Isolated pooled page with timezone override: ${target.timezoneId}</p>
    </main>
  </body>
</html>`)

      // Selective recovery from a `TimeoutError` inside `BrowserError`.
      const optionalBanner = yield* page.innerText(missingBanner).pipe(
        Browser.withDefaultTimeout("250 millis"),
        Effect.catchReason(
          "BrowserError",
          "TimeoutError",
          (err) => Effect.succeed(`skipped (${err.operation} timed out)`)
        )
      )

      const summary = yield* page.evaluate(
        PageSummary,
        (label: string) => ({
          label,
          title: document.title,
          timezoneOffset: new Date("2026-06-01T12:00:00Z").getTimezoneOffset(),
          domNodeCount: document.querySelectorAll("*").length
        }),
        target.label
      )

      const metrics = yield* Chromium.send(page, Performance.getMetrics)
      const pdfBytes = yield* page.pdf({ printBackground: true })

      return {
        summary,
        optionalBanner,
        metricCount: metrics.metrics.length,
        pdfBytes: pdfBytes.byteLength
      }
    })
  )

// Configure shared pool defaults and per-page setup declaratively at the Layer level.
const poolLayer = Chromium.layerPool({ min: 1, max: 1, maxPagesPerBrowser: 4 }).pipe(
  BrowserPool.withDefaultContext({ viewport: { width: 1024, height: 768 } }),
  BrowserPool.withPageSetup((page) => Chromium.send(page, Performance.enable))
)

const program = Effect.gen(function*() {
  const pool = yield* BrowserPool.BrowserPool
  const results = yield* Effect.forEach(targets, (target) => inspectTarget(pool, target), {
    concurrency: 2
  })

  for (const result of results) {
    yield* Console.log(JSON.stringify(result))
  }
}).pipe(
  Browser.withDefaultTimeout("10 seconds"),
  Effect.provide(poolLayer),
  Effect.provide(NodeServices.layer)
)

NodeRuntime.runMain(program)
