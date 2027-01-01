import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { ArtifactContent, ReportBundle } from "../domain/ReportModels.ts"
import { ReportDataSource } from "./ReportDataSource.ts"

export const MockScenarioId = Schema.Literals(["mixed", "all-passed", "pre-run-failure"])

export type MockScenarioId = typeof MockScenarioId.Type

const makeSvgScreenshotDataUrl = (options: {
  readonly url: string
  readonly title: string
  readonly badge: string
  readonly badgeTone: "red" | "amber" | "green"
  readonly headline: string
  readonly body: string
  readonly detail: string
}): string => {
  const badgeBg = options.badgeTone === "red"
    ? "#fee2e2"
    : options.badgeTone === "amber"
    ? "#fef3c7"
    : "#dcfce7"
  const badgeFg = options.badgeTone === "red"
    ? "#b91c1c"
    : options.badgeTone === "amber"
    ? "#b45309"
    : "#15803d"
  const esc = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">`,
    `<rect width="960" height="540" fill="#fafafa"/>`,
    `<rect width="960" height="44" fill="#ffffff"/>`,
    `<line x1="0" y1="44" x2="960" y2="44" stroke="#e6e6ea"/>`,
    `<circle cx="22" cy="22" r="5" fill="#e6e6ea"/>`,
    `<circle cx="38" cy="22" r="5" fill="#e6e6ea"/>`,
    `<circle cx="54" cy="22" r="5" fill="#e6e6ea"/>`,
    `<rect x="82" y="10" width="520" height="24" rx="6" fill="#f4f4f5" stroke="#e6e6ea"/>`,
    `<text x="94" y="26" font-family="ui-monospace, Menlo, monospace" font-size="11.5" fill="#64646f">${
      esc(options.url)
    }</text>`,
    `<rect x="64" y="84" width="832" height="392" rx="12" fill="#ffffff" stroke="#e6e6ea"/>`,
    `<text x="96" y="132" font-family="-apple-system, Inter, sans-serif" font-size="18" font-weight="600" fill="#111114">${
      esc(options.title)
    }</text>`,
    `<rect x="708" y="110" width="156" height="28" rx="14" fill="${badgeBg}"/>`,
    `<text x="786" y="128" text-anchor="middle" font-family="ui-monospace, Menlo, monospace" font-size="11.5" font-weight="600" fill="${badgeFg}">${
      esc(options.badge)
    }</text>`,
    `<line x1="96" y1="156" x2="864" y2="156" stroke="#efeff3"/>`,
    `<rect x="96" y="182" width="768" height="96" rx="8" fill="#f8f9fa" stroke="#e6e6ea"/>`,
    `<text x="118" y="216" font-family="-apple-system, Inter, sans-serif" font-size="15" font-weight="600" fill="#111114">${
      esc(options.headline)
    }</text>`,
    `<text x="118" y="242" font-family="-apple-system, Inter, sans-serif" font-size="13" fill="#484852">${
      esc(options.body)
    }</text>`,
    `<text x="118" y="264" font-family="ui-monospace, Menlo, monospace" font-size="11.5" fill="#64646f">${
      esc(options.detail)
    }</text>`,
    `<rect x="96" y="308" width="240" height="128" rx="8" fill="#fafafa" stroke="#efeff3"/>`,
    `<text x="114" y="336" font-family="ui-monospace, Menlo, monospace" font-size="11" fill="#868692">CART SUMMARY</text>`,
    `<text x="114" y="366" font-family="-apple-system, Inter, sans-serif" font-size="13" fill="#111114">Effect Core Handbook × 2</text>`,
    `<text x="114" y="392" font-family="ui-monospace, Menlo, monospace" font-size="13" font-weight="600" fill="#111114">$56.00</text>`,
    `<rect x="360" y="308" width="504" height="128" rx="8" fill="#fafafa" stroke="#efeff3"/>`,
    `<text x="380" y="336" font-family="ui-monospace, Menlo, monospace" font-size="11" fill="#868692">CAPTURED VIEWPORT STATE · 1280×800</text>`,
    `<rect x="380" y="356" width="142" height="36" rx="7" fill="#3b5bdb"/>`,
    `<text x="451" y="379" text-anchor="middle" font-family="-apple-system, Inter, sans-serif" font-size="13" font-weight="500" fill="#ffffff">Place order</text>`,
    `<rect x="536" y="356" width="112" height="36" rx="7" fill="#f4f4f5" stroke="#d2d2dc"/>`,
    `<text x="592" y="379" text-anchor="middle" font-family="-apple-system, Inter, sans-serif" font-size="13" fill="#484852">Cancel</text>`,
    `<text x="380" y="418" font-family="ui-monospace, Menlo, monospace" font-size="11" fill="#868692">Captured by kurogo/testing artifact hook</text>`,
    `</svg>`
  ].join("")
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

const checkoutFailureDom = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Checkout — Kurogo Demo Shop</title>
    <style>
      body { font-family: -apple-system, sans-serif; margin: 24px; color: #111114; background: #fafafa; }
      .card { max-width: 520px; background: #fff; border: 1px solid #e6e6ea; border-radius: 10px; padding: 20px; }
      .banner { margin-top: 12px; padding: 10px 12px; border-radius: 7px; background: #fee2e2; color: #b91c1c; font-size: 13px; }
      button { margin-top: 14px; padding: 8px 14px; border: 0; border-radius: 7px; background: #3b5bdb; color: #fff; font-weight: 500; }
      .meta { font-family: ui-monospace, monospace; font-size: 12px; color: #64646f; margin-top: 8px; }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>Checkout</h1>
      <p>Effect Core Handbook × 2 — <strong>$56.00</strong></p>
      <div role="status" class="banner">Payment gateway returned 503 Service Unavailable (retryable)</div>
      <div class="meta">POST /api/orders · idempotency-key: ord_req_8841a</div>
      <button type="button">Place order</button>
    </main>
  </body>
</html>`

const checkoutDiagnosticsJson = JSON.stringify(
  {
    url: "http://127.0.0.1:4173/checkout",
    title: "Checkout — Kurogo Demo Shop",
    viewport: { width: 1280, height: 800 },
    heldRequests: ["POST http://127.0.0.1:4173/api/orders (pending 4120ms)"],
    pageErrors: ["TypeError: Cannot read properties of undefined (reading 'orderId')"],
    consoleErrors: ["[console.error] Failed to load resource: the server responded with a status of 503"],
    serverLogs: [
      "14:02:11.004 INFO  http-server listening on http://127.0.0.1:4173",
      "14:02:13.218 INFO  POST /api/orders idempotency-key=ord_req_8841a",
      "14:02:13.231 WARN  stripe-adapter upstream timeout after 2500ms",
      "14:02:13.232 ERROR POST /api/orders -> 503 Service Unavailable"
    ]
  },
  null,
  2
)

const checkoutServerLogs = [
  "14:02:11.004 INFO  [app/Vite] ready in 418ms at http://127.0.0.1:4173",
  "14:02:12.880 INFO  [app/Api]  GET /checkout 200 11ms",
  "14:02:13.092 INFO  [app/Api]  GET /api/cart 200 4ms (items=2, total=5600)",
  "14:02:13.218 INFO  [app/Api]  POST /api/orders idempotency-key=ord_req_8841a",
  "14:02:13.231 WARN  [app/Api]  payment-gateway circuit open (failures=3/3)",
  "14:02:13.232 ERROR [app/Api]  POST /api/orders 503 14ms — PaymentGatewayUnavailable"
].join("\n")

const retryAttemptScreenshot = makeSvgScreenshotDataUrl({
  url: "http://127.0.0.1:4173/checkout",
  title: "Checkout — Attempt 1 (Transient Hydration Race)",
  badge: "RETRYABLE",
  badgeTone: "amber",
  headline: "Promo code input cleared during hydration",
  body: "Attempt 1 failed while asserting discount badge; Attempt 2 passed in 312ms.",
  detail: "Locator.role('status') expected '20% off applied', received ''"
})

const failureScreenshot = makeSvgScreenshotDataUrl({
  url: "http://127.0.0.1:4173/checkout",
  title: "Checkout — Kurogo Demo Shop",
  badge: "503 GATEWAY",
  badgeTone: "red",
  headline: "Payment gateway returned 503 Service Unavailable",
  body: "play.expect(Locator.role('status')).toHaveText('Order ord_123 confirmed') timed out.",
  detail: "1 held request · 1 page error · 1 console error"
})

const assertionScreenshot = makeSvgScreenshotDataUrl({
  url: "http://127.0.0.1:4173/cart",
  title: "Shopping Cart — Tax Calculation",
  badge: "DIFF MISMATCH",
  badgeTone: "red",
  headline: "Total mismatch on EU VAT inclusive pricing",
  body: "Expected '$66.64' (19% VAT), got '$56.00' (tax line omitted).",
  detail: "test/checkout/cart.spec.ts:84:7"
})

const mockArtifacts: Record<string, ArtifactContent> = {
  ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-screenshot.png": {
    _tag: "Image",
    mediaType: "image/png",
    src: failureScreenshot
  },
  ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-dom.html": {
    _tag: "Html",
    mediaType: "text/html",
    html: checkoutFailureDom
  },
  ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-diagnostics.json": {
    _tag: "Json",
    mediaType: "application/json",
    text: checkoutDiagnosticsJson
  },
  ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-server-logs.txt": {
    _tag: "Text",
    mediaType: "text/plain",
    text: checkoutServerLogs
  },
  ".test-artifacts/checkout/payment/t-checkout-order/attempt-1/failure-screenshot.png": {
    _tag: "Image",
    mediaType: "image/png",
    src: retryAttemptScreenshot
  },
  ".test-artifacts/checkout/cart/t-cart-vat/attempt-1/failure-screenshot.png": {
    _tag: "Image",
    mediaType: "image/png",
    src: assertionScreenshot
  },
  ".test-artifacts/checkout/cart/t-cart-promo/attempt-1/failure-screenshot.png": {
    _tag: "Image",
    mediaType: "image/png",
    src: retryAttemptScreenshot
  }
}

const mixedBundle: ReportBundle = {
  meta: {
    title: "kurogo/testing — E2E & Unit Suite",
    generatedAt: "2026-12-28T21:42:18.000Z",
    kurogoVersion: "0.4.0",
    command: "kurogo test --artifacts-dir .test-artifacts --seed 482910",
    branch: "feat/report-ui",
    commit: "a4f91c2"
  },
  fixtures: [
    {
      fixtureId: "app/Vite",
      tier: "global",
      status: "built",
      durationMs: 642
    },
    {
      fixtureId: "kurogo/ChromiumPool",
      tier: "worker",
      status: "built",
      durationMs: 418,
      branch: "chromium",
      workerId: 1
    },
    {
      fixtureId: "app/SeededTenant",
      tier: "suite",
      status: "built",
      durationMs: 94,
      workerId: 1
    },
    {
      fixtureId: "kurogo/FirefoxPool",
      tier: "worker",
      status: "built",
      durationMs: 734,
      branch: "firefox",
      workerId: 2
    },
    {
      fixtureId: "app/BillingSandbox",
      tier: "suite",
      status: "failed",
      durationMs: 3012,
      branch: "firefox",
      workerId: 2,
      failure: {
        _tag: "FixtureBuildFailure",
        phase: "fixture-build",
        fixtureId: "app/BillingSandbox",
        tier: "suite",
        message: "Health check GET http://127.0.0.1:4910/health failed after 3000ms (ECONNREFUSED)"
      }
    }
  ],
  artifacts: mockArtifacts,
  report: {
    passed: 6,
    flaky: 1,
    failed: 5,
    skipped: 2,
    blocked: 2,
    total: 15,
    durationMs: 14_820,
    seed: 482910,
    preRunFailures: [],
    teardownFailures: [
      {
        _tag: "TeardownFailure",
        phase: "fixture-teardown",
        fixtureId: "app/BillingSandbox",
        timedOut: false,
        message: "Cleanup hook failed to revoke temporary webhook wh_tmp_92f (HTTP 502 Bad Gateway)"
      }
    ],
    results: [
      {
        id: "t-checkout-order",
        path: ["checkout", "payment", "submits an order and confirms receipt"],
        name: "submits an order and confirms receipt",
        tags: ["browser:chromium", "e2e", "checkout", "critical"],
        site: "test/checkout/payment.spec.ts:42:5",
        status: "failed",
        attempts: 2,
        durationMs: 5412,
        assertionCount: 3,
        workerId: 1,
        failure: {
          _tag: "PlayStepFailure",
          phase: "execution",
          stepIndex: 4,
          stepLabel: "play.expect(role=status).toHaveText('Order ord_123 confirmed')",
          transcript: [
            { index: 0, label: "play.goto('/checkout')", durationMs: 218, status: "passed" },
            { index: 1, label: "play.expect(role=heading).toHaveText('Checkout')", durationMs: 24, status: "passed" },
            { index: 2, label: "play.click(role=button[name='Place order'])", durationMs: 63, status: "passed" },
            { index: 3, label: "play.network.expectExact(CreateOrder)", durationMs: 142, status: "passed" },
            {
              index: 4,
              label: "play.expect(role=status).toHaveText('Order ord_123 confirmed')",
              durationMs: 4120,
              status: "failed"
            }
          ],
          pendingRequests: ["POST http://127.0.0.1:4173/api/orders (held for 4120ms)"],
          pageErrors: ["TypeError: Cannot read properties of undefined (reading 'orderId')"],
          consoleErrors: ["Failed to load resource: the server responded with a status of 503 (Service Unavailable)"],
          message:
            "Play step #4 failed: expected Locator.role('status') to have text \"Order ord_123 confirmed\", received \"Payment gateway returned 503 Service Unavailable (retryable)\""
        },
        priorFailures: [
          {
            attempt: 1,
            durationMs: 2184,
            failure: {
              _tag: "FixtureCrashed",
              phase: "execution",
              fixtureId: "app/Vite",
              message: "AppServer exited unexpectedly with code 137 while handling POST /api/orders"
            },
            steps: [
              {
                kind: "step",
                label: "open checkout page",
                status: "passed",
                durationMs: 310,
                children: [
                  {
                    kind: "play",
                    label: "play.goto('/checkout')",
                    status: "passed",
                    durationMs: 294,
                    children: []
                  }
                ]
              },
              {
                kind: "play",
                label: "play.click(role=button[name='Place order'])",
                status: "interrupted",
                durationMs: 1874,
                callSite: "test/checkout/payment.spec.ts:53:7",
                children: []
              }
            ],
            artifacts: [
              {
                name: "failure-screenshot.png",
                mediaType: "image/png",
                path: ".test-artifacts/checkout/payment/t-checkout-order/attempt-1/failure-screenshot.png",
                bytes: 42_180
              }
            ]
          }
        ],
        steps: [
          {
            kind: "step",
            label: "navigate and verify cart summary",
            status: "passed",
            durationMs: 242,
            children: [
              { kind: "play", label: "play.goto('/checkout')", status: "passed", durationMs: 218, children: [] },
              {
                kind: "play",
                label: "play.expect(role=heading).toHaveText('Checkout')",
                status: "passed",
                durationMs: 24,
                children: []
              }
            ]
          },
          {
            kind: "step",
            label: "place order through held network gate",
            status: "failed",
            durationMs: 4325,
            callSite: "test/checkout/payment.spec.ts:58:7",
            children: [
              {
                kind: "play",
                label: "play.click(role=button[name='Place order'])",
                status: "passed",
                durationMs: 63,
                children: []
              },
              {
                kind: "play",
                label: "play.network.expectExact(CreateOrder)",
                status: "passed",
                durationMs: 142,
                children: []
              },
              {
                kind: "play",
                label: "play.expect(role=status).toHaveText('Order ord_123 confirmed')",
                status: "failed",
                durationMs: 4120,
                callSite: "test/checkout/payment.spec.ts:61:7",
                children: []
              }
            ]
          }
        ],
        artifacts: [
          {
            name: "failure-screenshot.png",
            mediaType: "image/png",
            path: ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-screenshot.png",
            bytes: 48_920
          },
          {
            name: "failure-dom.html",
            mediaType: "text/html",
            path: ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-dom.html",
            bytes: 1_240
          },
          {
            name: "failure-diagnostics.json",
            mediaType: "application/json",
            path: ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-diagnostics.json",
            bytes: 912
          },
          {
            name: "failure-server-logs.txt",
            mediaType: "text/plain",
            path: ".test-artifacts/checkout/payment/t-checkout-order/attempt-2/failure-server-logs.txt",
            bytes: 618
          }
        ]
      },
      {
        id: "t-cart-vat",
        path: ["checkout", "cart", "calculates EU VAT inclusive total"],
        name: "calculates EU VAT inclusive total",
        tags: ["browser:chromium", "e2e", "checkout"],
        site: "test/checkout/cart.spec.ts:78:5",
        status: "failed",
        attempts: 1,
        durationMs: 684,
        assertionCount: 2,
        workerId: 1,
        failure: {
          _tag: "AssertionFailure",
          phase: "execution",
          operator: "Assert.deepStrictEquals",
          label: "cart invoice summary",
          expected: "{\n  subtotal: 5600,\n  vatRate: 0.19,\n  vatAmount: 1064,\n  total: 6664\n}",
          actual: "{\n  subtotal: 5600,\n  vatRate: 0.19,\n  vatAmount: 0,\n  total: 5600\n}",
          diff: [
            "  {",
            "    subtotal: 5600,",
            "    vatRate: 0.19,",
            "-   vatAmount: 1064,",
            "-   total: 6664",
            "+   vatAmount: 0,",
            "+   total: 5600",
            "  }"
          ].join("\n"),
          callSite: "test/checkout/cart.spec.ts:84:7",
          message: "Expected cart invoice summary to equal expected value"
        },
        steps: [
          { kind: "play", label: "play.goto('/cart?region=DE')", status: "passed", durationMs: 211, children: [] },
          { kind: "step", label: "read invoice summary", status: "failed", durationMs: 14, children: [] }
        ],
        artifacts: [
          {
            name: "failure-screenshot.png",
            mediaType: "image/png",
            path: ".test-artifacts/checkout/cart/t-cart-vat/attempt-1/failure-screenshot.png",
            bytes: 39_104
          }
        ]
      },
      {
        id: "t-prop-parser",
        path: ["properties", "currency", "round-trips formatted money values"],
        name: "round-trips formatted money values",
        tags: ["unit", "property"],
        site: "test/unit/currency.spec.ts:29:3",
        status: "failed",
        attempts: 1,
        durationMs: 118,
        assertionCount: 41,
        failure: {
          _tag: "PropertyFalsified",
          phase: "execution",
          runs: 41,
          shrinks: 6,
          replay: "v1:482910:40:0,2,1,0",
          message:
            "Property falsified after 41 run(s) and 6 shrink(s)\nCounterexample: [\"-0.00\", \"EUR\"]\nExpected \"0.00\" === \"-0.00\""
        },
        steps: [],
        artifacts: []
      },
      {
        id: "t-timeout-sse",
        path: ["realtime", "events", "streams live inventory updates"],
        name: "streams live inventory updates",
        tags: ["browser:firefox", "e2e", "sse"],
        site: "test/realtime/events.spec.ts:64:5",
        status: "failed",
        attempts: 1,
        durationMs: 5004,
        assertionCount: 1,
        workerId: 2,
        failure: {
          _tag: "TimeoutFailure",
          phase: "execution",
          budgetMs: 5000,
          activeStep: "await SSE stock-changed event",
          liveFibers: ["418", "421", "425"],
          message: "Test exceeded execution timeout of 5000ms while inside step \"await SSE stock-changed event\""
        },
        steps: [
          { kind: "play", label: "play.goto('/inventory')", status: "passed", durationMs: 312, children: [] },
          {
            kind: "step",
            label: "await SSE stock-changed event",
            status: "interrupted",
            durationMs: 4692,
            callSite: "test/realtime/events.spec.ts:71:7",
            children: []
          }
        ],
        artifacts: []
      },
      {
        id: "t-invariant-leak",
        path: ["runtime", "invariants", "shuts down background poller on exit"],
        name: "shuts down background poller on exit",
        tags: ["unit", "invariants"],
        site: "test/unit/invariants.spec.ts:112:3",
        status: "failed",
        attempts: 1,
        durationMs: 36,
        assertionCount: 2,
        failure: {
          _tag: "InvariantViolation",
          phase: "invariant-check",
          reasons: [
            {
              _tag: "LeakedFiber",
              fibers: [
                { fiberId: "fiber#892", blockedOn: "Effect.sleep(30 seconds) @ src/poller.ts:44" }
              ]
            },
            {
              _tag: "UnawaitedOperation",
              operations: [
                {
                  kind: "play-step",
                  label: "play.expect(role=alert).toBeHidden()",
                  callSite: "test/unit/invariants.spec.ts:124:5"
                }
              ]
            }
          ],
          message: "Runtime invariants failed after attempt body completed: 1 leaked fiber, 1 unawaited Play step"
        },
        steps: [
          { kind: "step", label: "start poller", status: "passed", durationMs: 12, children: [] },
          { kind: "step", label: "assert initial tick", status: "passed", durationMs: 18, children: [] }
        ],
        artifacts: []
      },
      {
        id: "t-cart-promo",
        path: ["checkout", "cart", "applies VIP 20% promo code"],
        name: "applies VIP 20% promo code",
        tags: ["browser:firefox", "e2e", "checkout"],
        site: "test/checkout/cart.spec.ts:110:5",
        status: "passed",
        attempts: 2,
        flaky: true,
        durationMs: 942,
        assertionCount: 4,
        workerId: 2,
        priorFailures: [
          {
            attempt: 1,
            durationMs: 630,
            failure: {
              _tag: "AssertionFailure",
              phase: "execution",
              operator: "Assert.strictEquals",
              label: "promo status text",
              expected: "\"20% off applied\"",
              actual: "\"\"",
              callSite: "test/checkout/cart.spec.ts:122:7",
              message: "Expected \"\" to strictly equal \"20% off applied\""
            },
            steps: [
              { kind: "play", label: "play.goto('/cart')", status: "passed", durationMs: 240, children: [] },
              {
                kind: "play",
                label: "play.fill(role=textbox[name='Promo'], 'VIP20')",
                status: "passed",
                durationMs: 52,
                children: []
              },
              {
                kind: "play",
                label: "play.click(role=button[name='Apply'])",
                status: "failed",
                durationMs: 338,
                callSite: "test/checkout/cart.spec.ts:121:7",
                children: []
              }
            ],
            artifacts: [
              {
                name: "failure-screenshot.png",
                mediaType: "image/png",
                path: ".test-artifacts/checkout/cart/t-cart-promo/attempt-1/failure-screenshot.png",
                bytes: 34_810
              }
            ]
          }
        ],
        steps: [
          { kind: "play", label: "play.goto('/cart')", status: "passed", durationMs: 198, children: [] },
          {
            kind: "play",
            label: "play.fill(role=textbox[name='Promo'], 'VIP20')",
            status: "passed",
            durationMs: 36,
            children: []
          },
          {
            kind: "play",
            label: "play.click(role=button[name='Apply'])",
            status: "passed",
            durationMs: 44,
            children: []
          },
          {
            kind: "play",
            label: "play.expect(role=status).toHaveText('20% off applied')",
            status: "passed",
            durationMs: 34,
            children: []
          }
        ],
        artifacts: []
      },
      {
        id: "t-billing-refund",
        path: ["billing", "refunds", "issues partial refund for returned item"],
        name: "issues partial refund for returned item",
        tags: ["browser:firefox", "billing"],
        site: "test/billing/refunds.spec.ts:19:5",
        status: "blocked",
        attempts: 0,
        durationMs: 0,
        assertionCount: 0,
        workerId: 2,
        failure: {
          _tag: "BlockedByFixture",
          phase: "fixture-build",
          fixtureId: "app/BillingSandbox",
          message: "Blocked because suite fixture \"app/BillingSandbox\" failed to build"
        },
        steps: [],
        artifacts: []
      },
      {
        id: "t-billing-webhook",
        path: ["billing", "refunds", "reconciles delayed webhook event"],
        name: "reconciles delayed webhook event",
        tags: ["browser:firefox", "billing"],
        site: "test/billing/refunds.spec.ts:48:5",
        status: "blocked",
        attempts: 0,
        durationMs: 0,
        assertionCount: 0,
        workerId: 2,
        failure: {
          _tag: "BlockedByFixture",
          phase: "fixture-build",
          fixtureId: "app/BillingSandbox",
          message: "Blocked because suite fixture \"app/BillingSandbox\" failed to build"
        },
        steps: [],
        artifacts: []
      },
      {
        id: "t-auth-login-chromium",
        path: ["auth", "chromium", "signs in with passkey and persists cookie"],
        name: "signs in with passkey and persists cookie",
        tags: ["browser:chromium", "e2e", "auth"],
        site: "test/auth/session.spec.ts:22:5",
        status: "passed",
        attempts: 1,
        durationMs: 428,
        assertionCount: 5,
        workerId: 1,
        steps: [
          {
            kind: "step",
            label: "authenticate user",
            status: "passed",
            durationMs: 280,
            children: [
              { kind: "play", label: "play.goto('/login')", status: "passed", durationMs: 148, children: [] },
              {
                kind: "play",
                label: "play.click(role=button[name='Continue with passkey'])",
                status: "passed",
                durationMs: 132,
                children: []
              }
            ]
          },
          {
            kind: "step",
            label: "verify session cookie across reload",
            status: "passed",
            durationMs: 148,
            children: [
              { kind: "play", label: "play.reload()", status: "passed", durationMs: 122, children: [] },
              {
                kind: "play",
                label: "play.expect(role=link[name='Account']).toBeVisible()",
                status: "passed",
                durationMs: 26,
                children: []
              }
            ]
          }
        ],
        artifacts: []
      },
      {
        id: "t-auth-logout",
        path: ["auth", "chromium", "revokes refresh token on sign out"],
        name: "revokes refresh token on sign out",
        tags: ["browser:chromium", "e2e", "auth"],
        site: "test/auth/session.spec.ts:61:5",
        status: "passed",
        attempts: 1,
        durationMs: 312,
        assertionCount: 3,
        workerId: 1,
        steps: [
          {
            kind: "play",
            label: "play.click(role=button[name='Sign out'])",
            status: "passed",
            durationMs: 88,
            children: []
          },
          { kind: "play", label: "play.expect.url(/\\/login$/)", status: "passed", durationMs: 14, children: [] }
        ],
        artifacts: []
      },
      {
        id: "t-auth-login-ff",
        path: ["auth", "firefox", "signs in with passkey and persists cookie"],
        name: "signs in with passkey and persists cookie",
        tags: ["browser:firefox", "e2e", "auth"],
        site: "test/auth/session.spec.ts:22:5",
        status: "passed",
        attempts: 1,
        durationMs: 492,
        assertionCount: 5,
        workerId: 2,
        steps: [
          { kind: "play", label: "play.goto('/login')", status: "passed", durationMs: 194, children: [] },
          {
            kind: "play",
            label: "play.click(role=button[name='Continue with passkey'])",
            status: "passed",
            durationMs: 158,
            children: []
          },
          { kind: "play", label: "play.reload()", status: "passed", durationMs: 140, children: [] }
        ],
        artifacts: []
      },
      {
        id: "t-clock-debounce",
        path: ["unit", "clock", "advances virtual TestClock deterministically"],
        name: "advances virtual TestClock deterministically",
        tags: ["unit", "clock"],
        site: "test/unit/clock.spec.ts:14:3",
        status: "passed",
        attempts: 1,
        durationMs: 4,
        assertionCount: 3,
        steps: [
          { kind: "step", label: "fork delayed fiber", status: "passed", durationMs: 1, children: [] },
          { kind: "step", label: "TestClock.adjust('5 seconds')", status: "passed", durationMs: 2, children: [] }
        ],
        artifacts: []
      },
      {
        id: "t-smoke-witness",
        path: ["unit", "smoke", "compiles manifest without type regressions"],
        name: "compiles manifest without type regressions",
        tags: ["unit", "smoke"],
        site: "test/unit/smoke.spec.ts:9:3",
        status: "passed",
        attempts: 1,
        durationMs: 2,
        assertionCount: 0,
        zeroAssertionsReason: "Smoke test only verifies fixture lifecycle wiring without throwing",
        steps: [],
        artifacts: []
      },
      {
        id: "t-skip-safari",
        path: ["checkout", "payment", "supports Apple Pay Express sheet"],
        name: "supports Apple Pay Express sheet",
        tags: ["browser:firefox", "checkout"],
        site: "test/checkout/payment.spec.ts:104:5",
        status: "skipped",
        attempts: 0,
        durationMs: 0,
        assertionCount: 0,
        skipReason: "Skipped on firefox via Spec.skipForTag('browser:firefox')",
        steps: [],
        artifacts: []
      },
      {
        id: "t-skip-wip",
        path: ["checkout", "payment", "handles 3DS2 biometric challenge"],
        name: "handles 3DS2 biometric challenge",
        tags: ["browser:chromium", "checkout"],
        site: "test/checkout/payment.spec.ts:130:5",
        status: "skipped",
        attempts: 0,
        durationMs: 0,
        assertionCount: 0,
        skipReason: "Awaiting sandbox 3DS2 challenge endpoint (ISSUE-412)",
        steps: [],
        artifacts: []
      }
    ]
  }
}

const allPassedBundle: ReportBundle = {
  meta: {
    title: "kurogo/testing — Clean Release Verification",
    generatedAt: "2026-12-28T22:01:05.000Z",
    kurogoVersion: "0.4.0",
    command: "kurogo test --forbid-only",
    branch: "main",
    commit: "e91c7d0"
  },
  fixtures: [
    {
      fixtureId: "kurogo/ChromiumPool",
      tier: "worker",
      status: "built",
      durationMs: 392,
      branch: "chromium",
      workerId: 1
    },
    { fixtureId: "app/InMemoryDb", tier: "global", status: "built", durationMs: 11 }
  ],
  report: {
    passed: 4,
    flaky: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
    total: 4,
    durationMs: 1_248,
    seed: 104729,
    preRunFailures: [],
    teardownFailures: [],
    results: [
      mixedBundle.report.results[8]!,
      mixedBundle.report.results[9]!,
      mixedBundle.report.results[11]!,
      mixedBundle.report.results[12]!
    ]
  }
}

const preRunFailureBundle: ReportBundle = {
  meta: {
    title: "kurogo/testing — CI Pre-Run Guard",
    generatedAt: "2026-12-28T22:03:40.000Z",
    kurogoVersion: "0.4.0",
    command: "kurogo test --forbid-only",
    branch: "wip/debug-checkout",
    commit: "7b201e9"
  },
  fixtures: [],
  report: {
    passed: 0,
    flaky: 0,
    failed: 0,
    skipped: 0,
    blocked: 0,
    total: 15,
    durationMs: 6,
    preRunFailures: [
      {
        _tag: "PreRunViolation",
        phase: "pre-run",
        message: "Spec.only marker found at test/checkout/payment.spec.ts:42:5 while --forbid-only is enabled"
      }
    ],
    teardownFailures: [],
    results: []
  }
}

export const getMockReportBundle = (scenario: MockScenarioId = "mixed"): ReportBundle => {
  switch (scenario) {
    case "mixed":
      return mixedBundle
    case "all-passed":
      return allPassedBundle
    case "pre-run-failure":
      return preRunFailureBundle
  }
}

export const layerMock = (scenario: MockScenarioId = "mixed"): Layer.Layer<ReportDataSource> =>
  ReportDataSource.layerBundle(getMockReportBundle(scenario)).pipe(Layer.provide(FetchHttpClient.layer))
