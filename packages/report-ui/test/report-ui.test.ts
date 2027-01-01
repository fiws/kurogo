import { assert, describe, it, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator"
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay"
import * as Locator from "effect/ui/testing/Locator"
import * as TestHost from "effect/ui/testing/TestHost"
import { ReportApp } from "../src/components/ReportApp.ts"
import { ReportBundle } from "../src/domain/ReportModels.ts"
import {
  buildSuiteTree,
  collectInfrastructureIssues,
  collectTagCounts,
  collectTags,
  effectiveStatus,
  filterResults,
  formatBytes,
  formatDuration,
  pickDefaultTestKey
} from "../src/domain/ReportTree.ts"
import { getMockReportBundle, layerMock } from "../src/services/MockReportData.ts"
import { ReportDataSource } from "../src/services/ReportDataSource.ts"

describe("ReportModels & MockReportData", () => {
  it("round-trips every mock scenario through ReportBundle Schema", () => {
    const codec = Schema.fromJsonString(ReportBundle)
    const encode = Schema.encodeSync(codec)
    const decode = Schema.decodeUnknownSync(codec)

    for (const scenario of ["mixed", "all-passed", "pre-run-failure"] as const) {
      const bundle = getMockReportBundle(scenario)
      const encoded = encode(bundle)
      const decoded = decode(encoded)
      assert.strictEqual(decoded.meta.title, bundle.meta.title)
      assert.strictEqual(decoded.report.total, bundle.report.total)
      assert.strictEqual(decoded.report.results.length, bundle.report.results.length)
      assert.strictEqual(decoded.fixtures.length, bundle.fixtures.length)
    }
  })
})

describe("ReportTree helpers", () => {
  const bundle = getMockReportBundle("mixed")

  it("formats durations and byte sizes cleanly", () => {
    assert.strictEqual(formatDuration(0.4), "<1ms")
    assert.strictEqual(formatDuration(428), "428ms")
    assert.strictEqual(formatDuration(5412), "5.41s")
    assert.strictEqual(formatDuration(65_500), "1m 5.5s")
    assert.strictEqual(formatBytes(512), "512 B")
    assert.strictEqual(formatBytes(2048), "2.0 KB")
  })

  it("collects tags, infrastructure issues, and builds a hierarchical suite tree with rolled-up counts", () => {
    assert.include(collectTags(bundle.report.results), "checkout")
    assert.isTrue(collectTagCounts(bundle.report.results).some((entry) => entry.tag === "checkout" && entry.count >= 4))

    const infraIssues = collectInfrastructureIssues(bundle)
    assert.strictEqual(infraIssues.length, 2)
    assert.strictEqual(infraIssues[0]!.kind, "fixture")
    assert.strictEqual(infraIssues[0]!.title, "app/BillingSandbox")
    assert.strictEqual(infraIssues[1]!.kind, "teardown")

    const tree = buildSuiteTree(bundle.report.results)
    const checkout = tree.find((node) => node.label === "checkout")
    assert.isDefined(checkout)
    assert.strictEqual(checkout.counts.failed, 2)
    assert.strictEqual(checkout.counts.flaky, 1)
    assert.strictEqual(checkout.counts.skipped, 2)
    assert.strictEqual(checkout.counts.total, 5)
  })

  it("filters by unified status buckets, sub-filters, tags, and search queries", () => {
    const failedAndBlocked = filterResults(bundle.report.results, {
      status: "failed",
      tag: null,
      query: ""
    })
    assert.strictEqual(failedAndBlocked.length, 7)
    assert.isTrue(failedAndBlocked.some((r) => r.status === "blocked"))

    const blockedOnly = filterResults(bundle.report.results, {
      status: "blocked",
      tag: null,
      query: ""
    })
    assert.strictEqual(blockedOnly.length, 2)

    const passedIncludingFlaky = filterResults(bundle.report.results, {
      status: "passed",
      tag: null,
      query: ""
    })
    assert.strictEqual(passedIncludingFlaky.length, 6)
    assert.isTrue(passedIncludingFlaky.some((r) => effectiveStatus(r) === "flaky"))

    const flakyOnly = filterResults(bundle.report.results, {
      status: "flaky",
      tag: null,
      query: ""
    })
    assert.strictEqual(flakyOnly.length, 1)
    assert.strictEqual(flakyOnly[0]!.id, "t-cart-promo")

    const checkoutPromo = filterResults(bundle.report.results, {
      status: "all",
      tag: "checkout",
      query: "promo"
    })
    assert.strictEqual(checkoutPromo.length, 1)
    assert.strictEqual(checkoutPromo[0]!.id, "t-cart-promo")

    assert.strictEqual(pickDefaultTestKey(bundle.report.results), "t-checkout-order")
  })
})

layer(layerMock("mixed").pipe(Layer.provideMerge(TestHost.layer())), {
  buildPerTest: true
})("ReportApp with mock layer (mixed)", (it) => {
  it.effect("renders Option 1 sidebar controls, pinned Setup & Teardown failures, steps, and artifacts", () =>
    Effect.gen(function*() {
      const play = yield* HtmlPlay.make(ReportApp, {})

      yield* play.expect(HtmlLocator.role("heading", { level: 1 })).toHaveText(
        "submits an order and confirms receipt"
      )
      yield* play.expect(Locator.text("PlayStepFailure")).toExist()
      yield* play.expect(Locator.text("Pending held requests")).toExist()
      yield* play.expect(Locator.text("Setup & Teardown")).toExist()

      // Collapsible StepTree toggles parent group
      yield* play.click(HtmlLocator.role("button", { name: /Collapse step navigate and verify cart summary/ }))
      yield* play.expect(Locator.text("2 steps")).toExist()

      // Switch to server logs artifact tab and verify content + Download button
      yield* play.click(HtmlLocator.role("tab", { name: /failure-server-logs\.txt/ }))
      yield* play.expect(Locator.text(/PaymentGatewayUnavailable/)).toExist()
      yield* play.expect(Locator.text("Download")).toExist()

      // Switch to prior failed attempt (Attempt 1) and verify FixtureCrashed details
      yield* play.click(HtmlLocator.role("combobox", { name: "Test attempts" }))
      yield* play.click(HtmlLocator.role("option", { name: /Attempt 1/ }))
      yield* play.expect(Locator.text("FixtureCrashed")).toExist()

      // Inspect pinned Infrastructure fixture build failure and jump to a blocked test
      yield* play.click(HtmlLocator.role("button", { name: /app\/BillingSandbox.*build failed/ }))
      yield* play.expect(HtmlLocator.role("heading", { level: 1 })).toHaveText("app/BillingSandbox")
      yield* play.expect(Locator.text("FixtureBuildFailure")).toExist()
      yield* play.expect(Locator.text("Blocked tests")).toExist()
      yield* play.click(
        HtmlLocator.role("button", { name: "billing › refunds › issues partial refund for returned item" })
      )
      yield* play.expect(Locator.text("BlockedByFixture")).toExist()
      yield* play.expect(Locator.text("Root cause")).toExist()
      yield* play.expect(Locator.text(/ECONNREFUSED/)).toExist()

      // Sidebar Pass tab -> Flaky only sub-filter -> defaults to failing Attempt 1
      yield* play.click(HtmlLocator.role("button", { name: /^Pass/ }))
      yield* play.click(HtmlLocator.role("button", { name: /Flaky only/ }))
      yield* play.expect(HtmlLocator.role("heading", { level: 1 })).toHaveText("applies VIP 20% promo code")
      yield* play.expect(Locator.text("Passed on Attempt 2 — showing Attempt 1 failure")).toExist()
      yield* play.expect(Locator.text("AssertionFailure")).toExist()

      // Clickable slim progress bar segment isolates blocked tests
      yield* play.click(HtmlLocator.role("button", { name: /blocked \(fixture failed\)/ }))
      yield* play.expect(Locator.text("BlockedByFixture")).toExist()

      // Filter popover: reset filters, pick #unit tag, switch to Flat view
      yield* play.click(HtmlLocator.role("button", { name: "Reset" }))
      yield* play.click(HtmlLocator.role("button", { name: "Filter options and tags" }))
      yield* play.click(HtmlLocator.role("button", { name: "Flat" }))
      yield* play.click(HtmlLocator.role("button", { name: /#unit/ }))
      yield* play.expect(Locator.text("#unit")).toExist()

      // Overview topbar toggle shows 5-tier Fixture lifecycle and Teardown failures
      yield* play.click(HtmlLocator.role("button", { name: "Overview" }))
      yield* play.expect(Locator.text("Fixture lifecycle")).toExist()
      yield* play.expect(Locator.text("app/BillingSandbox")).toExist()
      yield* play.expect(Locator.text("Teardown failures")).toExist()
    }))
})

layer(layerMock("pre-run-failure").pipe(Layer.provideMerge(TestHost.layer())), {
  buildPerTest: true
})("ReportApp with mock layer (pre-run-failure)", (it) => {
  it.effect("renders pre-run failure scenario via pinned Setup & Teardown detail view", () =>
    Effect.gen(function*() {
      const play = yield* HtmlPlay.make(ReportApp, {})

      yield* play.expect(Locator.text("Setup & Teardown")).toExist()
      yield* play.expect(Locator.text("PreRunViolation")).toExist()
      yield* play.expect(Locator.text(/--forbid-only/)).toExist()
    }))
})

describe("ReportDataSource.layerEmbedded", () => {
  it.effect("decodes the embedded payload once and reuses it across report and artifact reads", () =>
    Effect.gen(function*() {
      const bundle = getMockReportBundle("mixed")
      const json = Schema.encodeSync(Schema.fromJsonString(ReportBundle))(bundle)
      let readCount = 0
      const fakeDocument = {
        getElementById: (id: string) =>
          id === "test-embedded-report"
            ? {
              get textContent() {
                readCount += 1
                return json
              }
            }
            : null
      }
      const prevDocument = globalThis.document
      Object.defineProperty(globalThis, "document", {
        value: fakeDocument,
        configurable: true,
        writable: true
      })
      try {
        yield* Effect.gen(function*() {
          const source = yield* ReportDataSource
          const first = yield* source.loadReport()
          const second = yield* source.loadReport()
          assert.strictEqual(first.meta.title, bundle.meta.title)
          assert.strictEqual(second.meta.title, bundle.meta.title)

          const firstArtifactKey = Object.keys(bundle.artifacts ?? {})[0]!
          const artifact = yield* source.loadArtifact(firstArtifactKey, "image/svg+xml")
          assert.strictEqual(artifact._tag, "Image")
          assert.strictEqual(readCount, 1)
        }).pipe(Effect.provide(ReportDataSource.layerEmbedded("test-embedded-report")))
      } finally {
        Object.defineProperty(globalThis, "document", {
          value: prevDocument,
          configurable: true,
          writable: true
        })
      }
    }))
})
