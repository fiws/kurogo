import { assert, describe, it, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import * as Schema from "effect/Schema"
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator"
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay"
import * as TestFiles from "effect/ui/html/testing/TestFiles"
import * as Locator from "effect/ui/testing/Locator"
import * as TestHost from "effect/ui/testing/TestHost"
import { ReportApp } from "../src/components/ReportApp.ts"
import { THEME_STORAGE_KEY } from "../src/components/ThemeToggle.ts"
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
  formatReportHash,
  formatTimestamp,
  parseReportHash,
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

  it("formats durations, byte sizes, and UTC timestamps cleanly", () => {
    assert.strictEqual(formatDuration(0.4), "<1ms")
    assert.strictEqual(formatDuration(428), "428ms")
    assert.strictEqual(formatDuration(5412), "5.41s")
    assert.strictEqual(formatDuration(65_500), "1m 5.5s")
    assert.strictEqual(formatBytes(0), "0 B")
    assert.strictEqual(formatBytes(512), "512 B")
    assert.strictEqual(formatBytes(1536), "1.5 KiB")
    assert.strictEqual(formatBytes(2048), "2 KiB")
    assert.strictEqual(formatTimestamp("2027-01-01T09:05:03.000Z"), "2027-01-01 09:05:03 UTC")
    assert.strictEqual(formatTimestamp("not-a-timestamp"), "not-a-timestamp")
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

const testAppLayer = (scenario: "mixed" | "all-passed" | "pre-run-failure") =>
  Layer.mergeAll(
    layerMock(scenario),
    FetchHttpClient.layer,
    KeyValueStore.layerMemory,
    TestFiles.layer,
    TestHost.layer()
  )

layer(testAppLayer("mixed"), {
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

      // Switch to server logs artifact tab and verify content + Download via HtmlFiles
      yield* play.click(HtmlLocator.role("tab", { name: /failure-server-logs\.txt/ }))
      yield* play.expect(Locator.text(/PaymentGatewayUnavailable/)).toExist()
      yield* play.click(HtmlLocator.role("button", { name: "Download" }))
      const downloaded = yield* TestFiles.downloads
      assert.strictEqual(downloaded.length, 1)
      assert.strictEqual(downloaded[0]!.name, "failure-server-logs.txt")
      assert.include(yield* Effect.promise(() => downloaded[0]!.text()), "PaymentGatewayUnavailable")

      // Toggle color theme and verify persistence through KeyValueStore
      yield* play.click(HtmlLocator.role("button", { name: "Toggle color theme" }))
      const store = yield* KeyValueStore.KeyValueStore
      assert.strictEqual(yield* store.get(THEME_STORAGE_KEY), "dark")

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

layer(testAppLayer("pre-run-failure"), {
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

describe("ReportTree URL hash routing", () => {
  it("parses and formats #test, #infra, and #overview deep links safely", () => {
    assert.deepStrictEqual(parseReportHash("#overview"), { kind: "overview" })
    assert.deepStrictEqual(parseReportHash(formatReportHash({ kind: "overview" })), { kind: "overview" })

    const testHash = formatReportHash({ kind: "test", key: "t#1/with space" })
    assert.strictEqual(testHash, "#test=t%231%2Fwith%20space")
    assert.deepStrictEqual(parseReportHash(testHash), { kind: "test", key: "t#1/with space" })

    const infraHash = formatReportHash({ kind: "infra", id: "fixture-1-auth/oauth" })
    assert.strictEqual(infraHash, "#infra=fixture-1-auth%2Foauth")
    assert.deepStrictEqual(parseReportHash(infraHash), { kind: "infra", id: "fixture-1-auth/oauth" })

    assert.isNull(parseReportHash("#report-detail"))
    assert.isNull(parseReportHash("#test=%E0%A4%A"))
    assert.isNull(parseReportHash("#test="))
    assert.isNull(parseReportHash(""))
  })

  it.effect("renders CI runUrl/job pill in OverviewPanel when provided", () =>
    Effect.gen(function*() {
      const play = yield* HtmlPlay.make(ReportApp, {})
      yield* play.click(HtmlLocator.role("button", { name: "Overview" }))
      yield* play.expect(Locator.text("CI · e2e-chromium ↗")).toExist()
    }).pipe(
      Effect.provide(
        ReportDataSource.layerBundle({
          ...getMockReportBundle("mixed"),
          meta: {
            ...getMockReportBundle("mixed").meta,
            runUrl: "https://github.com/fiws/kurogo/actions/runs/987654",
            job: "e2e-chromium"
          }
        }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(FetchHttpClient.layer, KeyValueStore.layerMemory, TestHost.layer())
          )
        )
      )
    ))

  it.effect("hides 0 assertions for normal tests but shows it for zeroAssertionsReason and VacuousTest", () =>
    Effect.gen(function*() {
      const base = getMockReportBundle("all-passed")
      const unitPass = {
        ...base.report.results[0]!,
        id: "t-unit-pass",
        path: ["unit", "plain assert pass"],
        name: "plain assert pass",
        assertionCount: 0,
        zeroAssertionsReason: undefined
      }
      const allowedZero = {
        ...base.report.results[0]!,
        id: "t-allowed-zero",
        path: ["unit", "smoke allowed zero"],
        name: "smoke allowed zero",
        assertionCount: 0,
        zeroAssertionsReason: "Smoke boot test"
      }
      const vacuousFail = {
        ...base.report.results[0]!,
        id: "t-vacuous",
        path: ["unit", "vacuous fail"],
        name: "vacuous fail",
        status: "failed" as const,
        assertionCount: 0,
        zeroAssertionsReason: undefined,
        failure: {
          _tag: "InvariantViolation" as const,
          phase: "invariant-check" as const,
          reasons: [{ _tag: "VacuousTest" as const, testName: "vacuous fail" }],
          message: "VacuousTest"
        }
      }
      const customBundle: ReportBundle = {
        ...base,
        report: {
          ...base.report,
          passed: 2,
          failed: 1,
          total: 3,
          results: [unitPass, allowedZero, vacuousFail]
        }
      }

      const play = yield* HtmlPlay.make(ReportApp, {}).pipe(
        Effect.provide(
          ReportDataSource.layerBundle(customBundle).pipe(
            Layer.provideMerge(
              Layer.mergeAll(FetchHttpClient.layer, KeyValueStore.layerMemory, TestHost.layer())
            )
          )
        )
      )

      // Default picks the failing vacuous test -> shows "0 assertions"
      yield* play.expect(Locator.text("0 assertions")).toExist()

      // Switch to normal passing unit test with 0 tracked assertions -> hides "0 assertions"
      yield* play.click(HtmlLocator.role("button", { name: /^All/ }))
      yield* play.click(Locator.text("plain assert pass"))
      yield* play.expect(Locator.text("0 assertions")).toBeAbsent()

      // Switch to test with explicit zeroAssertionsReason -> shows "0 assertions"
      yield* play.click(Locator.text("smoke allowed zero"))
      yield* play.expect(Locator.text("0 assertions")).toExist()
    }))

  it.effect("renders Context annotations and Notes tables in TestDetail", () =>
    Effect.gen(function*() {
      const base = getMockReportBundle("all-passed")
      const failedWithCtx = {
        ...base.report.results[0]!,
        id: "t-ctx-detail",
        path: ["checkout", "charges card"],
        name: "charges card",
        status: "failed" as const,
        failure: {
          _tag: "AssertionFailure" as const,
          phase: "execution" as const,
          operator: "Assert.strictEquals",
          expected: "200",
          actual: "402",
          message: "expected HTTP 200"
        },
        annotations: { userId: "123", orderId: "ord_42" },
        notes: [
          { atMs: 5, message: "seeded checkout cart", data: "{\"items\":3}" }
        ]
      }
      const customBundle: ReportBundle = {
        ...base,
        report: {
          ...base.report,
          passed: 0,
          failed: 1,
          total: 1,
          results: [failedWithCtx]
        }
      }

      const play = yield* HtmlPlay.make(ReportApp, {}).pipe(
        Effect.provide(
          ReportDataSource.layerBundle(customBundle).pipe(
            Layer.provideMerge(
              Layer.mergeAll(FetchHttpClient.layer, KeyValueStore.layerMemory, TestHost.layer())
            )
          )
        )
      )

      yield* play.expect(Locator.text("Context")).toExist()
      yield* play.expect(Locator.text("userId")).toExist()
      yield* play.expect(Locator.text("ord_42")).toExist()
      yield* play.expect(Locator.text("Notes")).toExist()
      yield* play.expect(Locator.text("seeded checkout cart")).toExist()

      // Round-trip ReportBundle containing annotations and notes through Schema
      const codec = Schema.fromJsonString(ReportBundle)
      const roundTripped = Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(customBundle))
      assert.deepStrictEqual(roundTripped.report.results[0]?.annotations, { userId: "123", orderId: "ord_42" })
      assert.strictEqual(roundTripped.report.results[0]?.notes?.[0]?.message, "seeded checkout cart")
    }))

  it.effect("updates Context and Notes tables when switching attempts on a flaky test", () =>
    Effect.gen(function*() {
      const base = getMockReportBundle("all-passed")
      const flakyWithCtx = {
        ...base.report.results[0]!,
        id: "t-flaky-ctx",
        path: ["checkout", "flaky ctx"],
        name: "flaky ctx",
        status: "passed" as const,
        flaky: true,
        attempts: 2,
        annotations: { attemptVal: "pass-attempt-2" },
        notes: [{ atMs: 2, message: "attempt 2 succeeded" }],
        priorFailures: [
          {
            attempt: 1,
            durationMs: 10,
            failure: {
              _tag: "AssertionFailure" as const,
              phase: "execution" as const,
              operator: "Assert.fail",
              expected: "",
              actual: "flake",
              message: "flake"
            },
            steps: [],
            artifacts: [],
            annotations: { attemptVal: "fail-attempt-1" },
            notes: [{ atMs: 4, message: "attempt 1 failed" }]
          }
        ]
      }
      const customBundle: ReportBundle = {
        ...base,
        report: {
          ...base.report,
          passed: 1,
          flaky: 1,
          failed: 0,
          total: 1,
          results: [flakyWithCtx]
        }
      }

      const play = yield* HtmlPlay.make(ReportApp, {}).pipe(
        Effect.provide(
          ReportDataSource.layerBundle(customBundle).pipe(
            Layer.provideMerge(
              Layer.mergeAll(FetchHttpClient.layer, KeyValueStore.layerMemory, TestHost.layer())
            )
          )
        )
      )

      // Flaky tests default to the failing attempt (#1)
      yield* play.expect(Locator.text("fail-attempt-1")).toExist()
      yield* play.expect(Locator.text("attempt 1 failed")).toExist()

      // Switch to attempt #2
      yield* play.click(HtmlLocator.role("combobox", { name: "Test attempts" }))
      yield* play.click(HtmlLocator.role("option", { name: /Attempt 2/ }))
      yield* play.expect(Locator.text("pass-attempt-2")).toExist()
      yield* play.expect(Locator.text("attempt 2 succeeded")).toExist()
    }))

  it.effect("renders Failed HTTP / network requests and per-attempt ARIA Snapshot in TestDetail", () =>
    Effect.gen(function*() {
      const base = getMockReportBundle("all-passed")
      const failedBrowser = {
        ...base.report.results[0]!,
        id: "t-play-diag",
        path: ["checkout", "pays"],
        name: "pays",
        status: "failed" as const,
        attempts: 2,
        failure: {
          _tag: "PlayStepFailure" as const,
          phase: "execution" as const,
          stepIndex: 2,
          stepLabel: "Expect.visible \"#receipt\"",
          transcript: [],
          pendingRequests: [],
          failedRequests: [
            "POST https://api.test/orders -> 500 Internal Server Error",
            "POST https://payments.test/charge -> failed (net::ERR_CONNECTION_REFUSED)"
          ],
          pageErrors: [],
          consoleErrors: [],
          message: "Play failed at step 2: Expect.visible \"#receipt\""
        },
        ariaSnapshot: "- main:\n  - heading \"Attempt 2 Checkout\" [level=1]\n  - button \"Pay now\" [disabled]",
        priorFailures: [
          {
            attempt: 1,
            durationMs: 12,
            failure: {
              _tag: "AssertionFailure" as const,
              phase: "execution" as const,
              operator: "Assert.fail",
              expected: "",
              actual: "first",
              message: "first attempt failed"
            },
            ariaSnapshot: "- main:\n  - heading \"Attempt 1 Checkout\" [level=1]",
            steps: [],
            artifacts: []
          }
        ]
      }
      const customBundle: ReportBundle = {
        ...base,
        report: {
          ...base.report,
          passed: 0,
          flaky: 0,
          failed: 1,
          total: 1,
          results: [failedBrowser]
        }
      }

      const play = yield* HtmlPlay.make(ReportApp, {}).pipe(
        Effect.provide(
          ReportDataSource.layerBundle(customBundle).pipe(
            Layer.provideMerge(
              Layer.mergeAll(FetchHttpClient.layer, KeyValueStore.layerMemory, TestHost.layer())
            )
          )
        )
      )

      // Default final attempt (#2) shows failed HTTP requests and attempt 2 ARIA snapshot
      yield* play.expect(Locator.text("Failed HTTP / network requests")).toExist()
      yield* play.expect(Locator.text("POST https://api.test/orders -> 500 Internal Server Error")).toExist()
      yield* play.expect(Locator.text("ARIA Snapshot")).toExist()
      yield* play.expect(Locator.text(/Attempt 2 Checkout/)).toExist()

      // Switching to attempt #1 shows attempt 1 ARIA snapshot
      yield* play.click(HtmlLocator.role("combobox", { name: "Test attempts" }))
      yield* play.click(HtmlLocator.role("option", { name: /Attempt 1/ }))
      yield* play.expect(Locator.text(/Attempt 1 Checkout/)).toExist()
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
        }).pipe(
          Effect.provide(
            ReportDataSource.layerEmbedded("test-embedded-report").pipe(
              Layer.provide(FetchHttpClient.layer)
            )
          )
        )
      } finally {
        Object.defineProperty(globalThis, "document", {
          value: prevDocument,
          configurable: true,
          writable: true
        })
      }
    }))

  it.effect("loads external non-inlined artifacts through HttpClient and handles failures cleanly", () =>
    Effect.gen(function*() {
      const bundle = getMockReportBundle("all-passed")
      const requestedUrls: Array<string> = []
      const mockHttp = HttpClient.make((request) => {
        requestedUrls.push(request.url)
        if (request.url.endsWith("logs/app.txt")) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("INFO booted", { status: 200 })))
        }
        if (request.url.endsWith("dom/page.html")) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("<main>hi</main>", { status: 200 })))
        }
        if (request.url.endsWith("diag/net.json")) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{\"ok\":true}", { status: 200 })))
        }
        if (request.url.endsWith("missing.txt")) {
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })))
        }
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause: new Error("offline")
            })
          })
        )
      })

      yield* Effect.gen(function*() {
        const source = yield* ReportDataSource

        const textArt = yield* source.loadArtifact("k-text", "text/plain", "https://example.test/logs/app.txt")
        assert.deepStrictEqual(textArt, { _tag: "Text", mediaType: "text/plain", text: "INFO booted" })

        const htmlArt = yield* source.loadArtifact("k-html", "text/html", "https://example.test/dom/page.html")
        assert.deepStrictEqual(htmlArt, { _tag: "Html", mediaType: "text/html", html: "<main>hi</main>" })

        const jsonArt = yield* source.loadArtifact("k-json", "application/json", "https://example.test/diag/net.json")
        assert.deepStrictEqual(jsonArt, { _tag: "Json", mediaType: "application/json", text: "{\"ok\":true}" })

        const imgArt = yield* source.loadArtifact("k-img", "image/png", "shots/my shot.png")
        assert.deepStrictEqual(imgArt, { _tag: "Image", mediaType: "image/png", src: "shots/my%20shot.png" })

        const notFoundArt = yield* source.loadArtifact("k-404", "text/plain", "https://example.test/missing.txt")
        assert.strictEqual(notFoundArt._tag, "Unavailable")

        const networkErrArt = yield* source.loadArtifact("k-err", "text/plain", "https://example.test/boom.txt")
        assert.strictEqual(networkErrArt._tag, "Unavailable")
      }).pipe(
        Effect.provide(
          ReportDataSource.layerBundle({ ...bundle, artifacts: undefined }).pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, mockHttp))
          )
        )
      )

      assert.strictEqual(requestedUrls.length, 5)
    }))
})
