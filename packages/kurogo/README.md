# kurogo

Effect-native browser automation and end-to-end testing for Chromium (CDP), Blood Browser (CDP), Firefox (WebDriver BiDi), and TinyBrowser (WebDriver BiDi). It drives a local or remote browser directly (no Playwright or Puppeteer required) with `Scope`-managed lifecycles, reusable locators, and `Schema`-validated evaluation.

[API Documentation](https://fiws.github.io/kurogo/)

## Installation

```sh
pnpm add kurogo effect
```

Local browser launching also requires an Effect platform layer such as `@effect/platform-node`:

```sh
pnpm add @effect/platform-node
```

## Quick start

Local launching works with an existing Chrome, Chromium, Edge, Blood Browser, Firefox, or TinyBrowser installation and a platform layer such as `NodeServices.layer` from `@effect/platform-node`.

```ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer, Schema } from "effect"
import { Browser, Intercept, Locator } from "kurogo"
import { Chromium } from "kurogo/browsers"

const Summary = Schema.Struct({
  title: Schema.String,
  result: Schema.String
})

const searchInput = Locator.role("searchbox")
const submitButton = Locator.role("button", { name: "Search" })

const html = `<!doctype html>
<title>Kurogo Quick Start</title>
<form onsubmit="event.preventDefault(); document.querySelector('#out').textContent = 'Results for ' + document.querySelector('#q').value">
  <input id="q" type="search" />
  <button type="submit">Search</button>
</form>
<p id="out"></p>`

const browserLayer = Layer.provide(Chromium.layerLaunch(), NodeServices.layer)

const program = Effect.gen(function*() {
  const browser = yield* Browser.Browser
  const page = yield* browser.newPage({ viewport: { width: 1280, height: 800 } })

  yield* page.addRoute(Intercept.mockHtml("https://example.com/", html))
  yield* page.goto("https://example.com/")
  yield* page.fill(searchInput, "effect")
  yield* page.click(submitButton)

  const summary = yield* page.evaluate(Summary, () => ({
    title: document.title,
    result: document.querySelector("#out")?.textContent ?? ""
  }))

  yield* Console.log(summary)
}).pipe(
  Effect.scoped,
  Browser.withDefaultTimeout("10 seconds"),
  Effect.provide(browserLayer)
)

NodeRuntime.runMain(program)
```

Executables are discovered automatically from `PATH`, standard OS locations, and local `node_modules` binaries (for Blood Browser and TinyBrowser). Override discovery with `executablePath`, `channel`, or environment variables (`BLOOD_BROWSER_PATH`, `BLOOD_BROWSER_BINARY`, `BLOOD_BROWSER_BIN`, `BLOOD_BROWSER_INSTALL_DIR` for Blood Browser; `CHROME_PATH`, `CHROMIUM_PATH`, `GOOGLE_CHROME_BIN` for Chromium; `FIREFOX_PATH`, `FIREFOX_BIN` for Firefox; `TINYBROWSER_PATH`, `TINYBROWSER_BINARY`, `TINYBROWSER_BIN`, `TINYBROWSER_INSTALL_DIR` for TinyBrowser).

## How it works

- **Scoped handles.** Call methods directly on `Browser`, `BrowserPool`, `BrowserContext`, and `Page` handles (`page.goto(...)`, `page.click(loc)`, `context.cookies()`). Tabs, contexts, and browsers close automatically when the enclosing `Scope` finishes or is interrupted.
- **Pure, reusable locators.** `Locator` values are pure, frame-agnostic descriptors defined once at module scope and refined with `Locator.*` combinators (`Locator.find`, `Locator.filter`, `Locator.nth`, etc.). Pass them directly to any `Page` or child `Frame` (resolved via `page.frame(...)`) with `page.click(loc)`, `frame.fill(loc, value)`, or `Expect.text(page, loc, "1")`.
- **Declarative scoped policies.** Attach network routes (`page.addRoute` / `context.addRoute`), JavaScript dialog handlers (`page.onDialog`), init scripts (`page.addInitScript` / `context.addInitScript`), and event listeners (`page.onEvent`) directly to handles in a `Scope`, or configure shared setup across every page/context on a browser or pool layer with `Browser.withPageSetup` / `BrowserPool.withPageSetup`. Handlers are regular Effects, so they can yield your own services directly.
- **Typed errors.** Operations fail with `BrowserError` wrapping a discriminated `reason` (such as `TimeoutError`, `NavigationError`, `ActionabilityError`, or `StrictModeError`), which can be caught selectively with `Effect.catchReason`.

## Network interception and dialogs

Compose routes into a table and attach them alongside dialog handlers inside a `Scope`:

```ts
import { Effect } from "effect"
import { Dialog, Intercept, Page } from "kurogo"

const routes = Intercept.all([
  Intercept.mockJson("http://localhost:3000/api/items", { items: ["alpha", "beta"] }),
  Intercept.block({ resourceType: "image" })
])

const run = Effect.scoped(
  Effect.gen(function*() {
    const page = yield* Page.Page
    yield* page.addRoute(routes)
    yield* page.onDialog(Dialog.autoDismiss)
    yield* page.goto("http://localhost:3000")
  })
)
```

Use `Intercept.route` when a response depends on request details or Effect services, or `context.addRoute` to intercept across every tab in a `BrowserContext`. Static matchers are pushed down to the browser protocol when supported so unrelated traffic isn't paused.

## Testing with `@effect/vitest`

`BrowserPool` pairs directly with `@effect/vitest`'s `layer` / `it.layer`. Share one browser process across a suite while each test yields `BrowserPool.BrowserPool` and acquires an isolated scoped page with `pool.newPage(...)`, which opens a fresh incognito context and tab, runs any configured setup, and tears both down when the test scope closes.

```ts
import { NodeServices } from "@effect/platform-node"
import { layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { BrowserPool, Dialog, Locator } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { Expect } from "kurogo/testing"

const addToCartButton = Locator.role("button", { name: "Add to cart" })
const cartCount = Locator.testId("cart-count")

const poolLayer = Chromium.layerPool().pipe(
  BrowserPool.withDefaultContext({ viewport: { width: 1280, height: 800 } }),
  BrowserPool.withPageSetup((page) => page.onDialog(Dialog.autoDismiss)),
  Layer.provide(NodeServices.layer)
)

layer(poolLayer, { excludeTestServices: true, concurrent: true })("checkout", (it) => {
  it.effect("loads the homepage", () =>
    Effect.gen(function*() {
      const pool = yield* BrowserPool.BrowserPool
      const page = yield* pool.newPage("http://localhost:3000")
      yield* page.pipe(Expect.title("Shop"))
    }))

  it.effect("adds an item to the cart", () =>
    Effect.gen(function*() {
      const pool = yield* BrowserPool.BrowserPool
      const page = yield* pool.newPage("http://localhost:3000/items/1")
      yield* page.click(addToCartButton)
      yield* page.pipe(Expect.text(cartCount, "1"))
    }))
})
```

Notes when running against real Blood Browser, Chromium, Firefox, or TinyBrowser:

- Pass `excludeTestServices: true` on `layer(...)` (or use `it.live`) so polling, timeouts, and pool idle timers use the live Effect clock instead of Vitest's `TestClock`.
- Pass `timeout` (for example `timeout: "30 seconds"`) on `layer(...)` if cold-starting the browser in CI can exceed Vitest's default hook timeout.
- `concurrent: true` is safe to enable; `max` and `maxPagesPerBrowser` bound how many browser processes and tabs run at once.

### Multi-step flows with `Play`

For interactive flows that need `Schema`-typed network gates, dialog expectations, deterministic browser clocks, or failure transcripts with pinned call-site stack traces, acquire a scoped `Play` cursor from `kurogo/testing` with `Play.open(pool, ...)` (or `Play.make(page, ...)` on an existing `Page`):

```ts
import { NodeServices } from "@effect/platform-node"
import { assert, layer } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { BrowserPool, Locator } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { Dialogs, Network, Play } from "kurogo/testing"

const submitButton = Locator.role("button", { name: "Place order" })
const statusBanner = Locator.role("status")

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders",
  body: Schema.Struct({ quantity: Schema.Int }),
  response: Schema.Struct({ orderId: Schema.String })
})

const SummarySchema = Schema.Struct({ items: Schema.Int, status: Schema.String })

const poolLayer = Chromium.layerPool().pipe(
  BrowserPool.withDefaultContext({
    baseUrl: "http://localhost:3000",
    viewport: { width: 1280, height: 800 }
  }),
  Layer.provide(NodeServices.layer)
)

layer(poolLayer, { excludeTestServices: true, concurrent: true })("orders", (it) => {
  it.effect("submits an order after confirmation", () =>
    Effect.gen(function*() {
      const pool = yield* BrowserPool.BrowserPool
      const play = yield* Play.open(pool, {
        url: "/checkout",
        timeout: "5 seconds",
        hold: [CreateOrder],
        failOnPageError: true
      })

      yield* play.dialogs.expect({
        match: { type: "confirm", message: /place order/i },
        action: Dialogs.accept()
      })

      yield* play.click(submitButton)
      yield* play.expect(submitButton).toBeDisabled()

      const req = yield* play.network.expectExact(CreateOrder)
      assert.strictEqual(req.body.quantity, 1)

      yield* play.network.fulfillJson(req, { orderId: "ord_123" })

      yield* play.expect.all(
        play.expect(statusBanner).toHaveText("Order ord_123 confirmed"),
        play.expect(statusBanner).toBeInViewport()
      )

      yield* play.expect.poll(
        play.page.evaluate(
          SummarySchema,
          () => ({ items: 1, status: document.querySelector("[role=status]")?.textContent ?? "" })
        ),
        (summary) => {
          assert.strictEqual(summary.items, 1)
          assert.include(summary.status, "ord_123")
        }
      )
    }))
})
```

When a test finishes cleanly, `Play` verifies that no held network request was left unresolved across any page (unless marked with `play.network.keepPending`), no expected dialog went unconsumed, and no fatal page or console error occurred. If the test already failed, those checks are skipped so the original error isn't masked, and `onFailure` hooks receive a `FailureContext` with the active `page` / `frame` handles and pre-release snapshots of `pendingRequests`, `pageErrors`, and `consoleErrors`.

Key behaviors in `kurogo/testing`:

- **Relative URLs with native pushdown.** Relative string `url` patterns in `Network.define` (such as `"/api/orders"` or `"/api/orders/*"`) resolve against the context's `baseUrl` when attached via `hold` or `record`, preserving glob syntax (`*`, `?`, `{a,b}`) and native `urlPattern` pushdown (prefer them over `"**"` prefixes, which disable native pushdown).
- **Exact `HeldRequest` handles.** `play.network.expect` and single-definition `play.network.expectExact` return a `HeldRequest` handle; pass it to `resolve`, `fulfillJson`, or `keepPending` to target that exact in-flight request (including out-of-order concurrent responses) without re-decoding its body schema.
- **Page-scoped network and `keepPending`.** Cursor `play.network` operations (`hold` and `record`) are scoped to the cursor's page across `inPopup`, `inTab`, and `asPersona` (while an explicit `HeldRequest` can still be settled from another cursor of the same `Play`). Requests marked `keepPending` are excluded from `expectExact` and `expectNone` by default (pass `{ includeKept: true }` to include them).
- **Effectful `poll` assertions.** `Expect.poll` and `play.expect.poll` accept synchronous (`boolean | void`) or `Effect`-returning `check` callbacks and reject `Promise`s at compile time and runtime.

### Testing `effect/ui` cases (`Workbench`)

Reuse `effect/ui` `Case` definitions served by `DevToolsVite`'s `/__workbench/` route with the same `Play` API. Provide `Workbench.layer(url)` over a `BrowserPool`, yield `Workbench.Workbench`, and call `wb.open(target, options?)` (or construct a handle directly with `Workbench.fromPool(pool, url)`, or call standalone `Workbench.open(pool, target, { url })` / `Workbench.make(page, target, { url })`)—each navigates to `/__workbench/<Component>/<key>?bare`, waits for `#root[data-workbench-ready]`, and returns a `Play` cursor:

```ts
import { NodeServices } from "@effect/platform-node"
import { layer } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Locator } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { Workbench } from "kurogo/testing"
import { TodoItemCases } from "../src/TodoItem.cases.ts"

const testLayer = Workbench.layer("http://127.0.0.1:5173").pipe(
  Layer.provideMerge(Chromium.layerPool()),
  Layer.provide(NodeServices.layer)
)

layer(testLayer, { excludeTestServices: true })("TodoItem", (it) => {
  it.effect("renders saved state", () =>
    Effect.gen(function*() {
      const wb = yield* Workbench.Workbench
      const play = yield* wb.open(TodoItemCases.saved, { failOnPageError: true })
      yield* play.expect(Locator.role("button")).toBeVisible()
      yield* play.expect(Locator.role("button")).toHaveText("saved")
    }))
})
```

You can also call `Workbench.open(pool, target, { url })` inline or `Workbench.fromPool(pool, url)` without `Workbench.layer`, pass a `"<Component>/<key>"` string to avoid importing browser-only `.cases.ts` files in Node, or set `bare: false` / `waitForReady: false` (paired with `Workbench.readyLocator`) when testing the DevTools overlay or held view transitions. Note that `DevToolsVite.plugin` does not apply when `process.env.VITEST` is set; run Vite outside Vitest or override its `apply` hook if starting it inside a test suite.

## Built-in test runner (`kurogo/testing`)

If you prefer not to manage browser lifecycles and timeouts through Vitest hooks, `kurogo/testing` includes a built-in Effect test runner. Declare your app server and browser pools once, control plain `Layer` setup right on `Spec` (`Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`, `Spec.beforeEach`, `Spec.forEach`), get fresh isolated pages per test and per retry, run the same specs across multiple browsers, and automatically capture screenshots and server logs on failure.

```ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import * as Socket from "effect/socket/Socket"
import { Locator } from "kurogo"
import { AppServer, Play, PlayFixture, Runner, Spec } from "kurogo/testing"

const appServer = AppServer.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ }
})

const checkoutPlay = PlayFixture.open({
  url: "/checkout",
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

const checkoutSpec = Spec.given("checkout", checkoutPlay, [
  Spec.test("displays order button", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      yield* play.expect(Locator.role("button", { name: "Place order" })).toBeVisible()
    }))
])

const chromium = PlayFixture.chromium({
  sandbox: !process.env.CI,
  max: 2,
  maxPagesPerBrowser: 4
})

const firefox = PlayFixture.firefox({
  max: 2,
  maxPagesPerBrowser: 4
})

const plan = Runner.plan({
  specs: checkoutSpec.pipe(
    Spec.matrix({ chromium, firefox }, { tagPrefix: "browser" }),
    Spec.provide(appServer)
  ),
  artifactsDir: ".test-artifacts",
  defaultArtifactPolicy: "on-failure"
})

NodeRuntime.runMain(
  Runner.runCli(plan).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provide(Socket.layerWebSocketConstructorGlobal),
    Effect.asVoid
  )
)
```

Run the suite directly (`node test/runner.ts --forbid-only`, `--filter`, `--tag`, `--json`, `--artifacts-dir`, `--concurrency`) or invoke `Runner.run(plan)` inside an existing Vitest suite. See the [Test Runner guide](https://fiws.github.io/kurogo/test-runner) for `Spec` lifecycles, fixtures, `Spec.matrix`, CLI options, and unit/property testing.

## Browsers and raw protocol access

Concrete browser launchers and connectors live under `kurogo/browsers` (or individual subpaths like `kurogo/browsers/Chromium`):

- **BloodBrowser**: Launches local `blood-browser` over `--remote-debugging-pipe` (no open TCP port or WebSocket needed) via `BloodBrowser.layerLaunch` or `BloodBrowser.layerPool`. Connect to a running `blood-browser serve --cdp` server via `BloodBrowser.layerConnect` or `BloodBrowser.layerWebSocket` (with optional `token` bearer authentication; use `NodeSocket.layerWebSocketConstructor` from `@effect/platform-node` when passing `token` or custom handshake `headers`). To connect to `blood-browser serve --webdriver` over WebDriver BiDi instead, use `Firefox.layerConnect`.
- **Chromium**: Launches over `--remote-debugging-pipe` (no open TCP port or WebSocket needed) via `Chromium.layerLaunch` or `Chromium.layerPool`. Connect directly to a WebSocket debugger URL with `Chromium.layerWebSocket` (requires `Socket.WebSocketConstructor`), or use `Chromium.layerConnect` for HTTP `/json/version` discovery (requires `HttpClient.HttpClient` and `Socket.WebSocketConstructor`).
- **Firefox**: Launches with WebDriver BiDi over a loopback WebSocket via `Firefox.layerLaunch` or `Firefox.layerPool`, or connects remotely via `Firefox.layerConnect` / `Firefox.layerWebSocket`. Because BiDi uses WebSockets, provide `Socket.layerWebSocketConstructorGlobal` from `effect/socket` alongside your platform layer.
- **TinyBrowser**: Launches a scoped `tinybrowser daemon serve` process over WebDriver BiDi via `TinyBrowser.layerLaunch` or `TinyBrowser.layerPool`, or connects to an existing daemon via `TinyBrowser.layerConnect` / `TinyBrowser.layerWebSocket`. Provide `Socket.layerWebSocketConstructorGlobal` alongside your platform layer. To connect to a running TinyBrowser daemon over CDP instead, use `Chromium.layerConnect`.

### Linux containers and CI

Containerized Linux environments (Docker, GitHub Actions, and remote VMs without unprivileged user namespaces) typically require disabling the renderer OS sandbox:

- **TinyBrowser**: Pass `sandbox: false` to `TinyBrowser.layerLaunch` or `TinyBrowser.layerPool` (appends `--no-sandbox` to `tinybrowser daemon serve`).
- **Chromium**: Pass `sandbox: false` to `Chromium.layerLaunch` or `Chromium.layerPool` (appends `--no-sandbox`; `--disable-dev-shm-usage` is already included by default).

```ts
import { Chromium, TinyBrowser } from "kurogo/browsers"

const chromiumPool = Chromium.layerPool({
  sandbox: !process.env.CI
})

const tinyBrowserPool = TinyBrowser.layerPool({
  sandbox: !process.env.CI
})
```

Minimal Linux container images may also lack shared libraries required by Chromium or Firefox (such as `libnss3`, `libgbm1`, `libatk-bridge2.0-0`, `libxkbcommon0`, and `libasound2t64` / `libasound2`). In `@effect/vitest`, pass `excludeTestServices: true` and an increased hook `timeout` (for example `timeout: "30 seconds"`) on `layer(...)` so cold-starting a browser in CI does not hit Vitest's default timeout. See the [CI & Troubleshooting guide](https://fiws.github.io/kurogo/troubleshooting) for GitHub Actions workflows, Dockerfiles, and common launch errors.

When you need a protocol command that isn't wrapped at a high level, drop down to `kurogo/cdp-protocol` or `kurogo/bidi-protocol` directly on a `Page` or `Frame` handle:

```ts
import type { Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import * as Emulation from "kurogo/cdp-protocol/Emulation"

const setTokyoTimezone = (page: Page.Page) =>
  Chromium.send(page, Emulation.setTimezoneOverride, {
    timezoneId: "Asia/Tokyo"
  })
```

`BloodBrowser.send` works the same way for CDP commands (including `Blood.*` extensions defined with `Cdp.command`), and `Firefox.send` and `TinyBrowser.send` work the same way for WebDriver BiDi commands. All four modules also expose helpers for the underlying client (`cdp(browser)` / `bidi(browser)`) and frame session/context (`cdpSession(page)` / `bidiContext(pageOrFrame)`).

## Modules

### `kurogo`

| Module               | Purpose                                                                   |
| -------------------- | ------------------------------------------------------------------------- |
| `Browser`            | Browser service, default timeouts, and multi-persona sessions             |
| `BrowserClock`       | Fake and paused browser clock handle (`page.clock`)                       |
| `BrowserContext`     | Isolated incognito contexts, cookies, storage state, and init scripts     |
| `BrowserPool`        | Bounded pools of browsers and isolated concurrent pages                   |
| `Page`               | Tabs, navigation, screenshots, PDFs, events, popups, and named tabs       |
| `Frame`              | Document evaluation and resolving nested iframes                          |
| `Locator`            | Pure selectors and bound auto-waiting element actions and queries         |
| `Intercept`          | Declarative network routing, mocking, blocking, and header/response edits |
| `Dialog`             | Handlers for `alert`, `confirm`, `prompt`, and `beforeunload` dialogs     |
| `Download`           | Capturing and saving file downloads (`page.withDownload`)                 |
| `FileChooser`        | Supplying files to native file chooser dialogs (`page.withFileChooser`)   |
| `Keyboard` / `Mouse` | Low-level keyboard and pointer input (`page.keyboard` / `page.mouse`)     |
| `BrowserError`       | Structured error wrapper and typed failure reasons                        |

### `kurogo/browsers`

| Module         | Purpose                                                                   |
| -------------- | ------------------------------------------------------------------------- |
| `BloodBrowser` | Blood Browser/CDP launcher, remote connectors, pool, and raw CDP commands |
| `Chromium`     | Chromium/CDP launcher, remote connectors, pool, and raw CDP commands      |
| `Firefox`      | Firefox/BiDi launcher, remote connectors, pool, and raw BiDi commands     |
| `TinyBrowser`  | TinyBrowser daemon launcher, connectors, pool, and raw BiDi commands      |

### `kurogo/testing`

| Module        | Purpose                                                                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Play`        | Scoped test cursor with transcripts, failure snapshots, and end-checks                                                                                |
| `Expect`      | Standalone auto-retrying web assertions and `Effect`-aware `poll`                                                                                     |
| `Network`     | `Schema`-typed request definitions and `HeldRequest` handles                                                                                          |
| `Dialogs`     | Dialog matchers and actions for test expectations                                                                                                     |
| `Workbench`   | Mounts `effect/ui` `Case`s served by `DevToolsVite` as a `Play` cursor                                                                                |
| `Spec`        | Tests, suites, plain `Layer`/Effect lifecycles (`provideShared`, `provideEach`, `beforeAll`, `beforeEach`, `forEach`), `given`, `matrix`, and options |
| `Fixture`     | Runner-aware fixtures with explicit lifetimes, slot limits, `override`, and `TestClock`/`TestConsole`                                                 |
| `Assert`      | Typed Effect assertions, `Schema` decoding, error checks, and `Assert.all`                                                                            |
| `AppServer`   | Managed app servers (`command`, `inProcess`, `external`) with readiness checks and log capture                                                        |
| `PlayFixture` | Reusable `Play` presets, `Workbench` fixtures, and Chromium/Firefox/TinyBrowser pools                                                                 |
| `Reporter`    | Terminal, JSON, silent, and custom test reporters                                                                                                     |
| `Runner`      | Test plans (`Runner.plan`), CLI entrypoint, and programmatic execution                                                                                |

### Protocol & client subpaths

| Entrypoint             | Purpose                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `kurogo/cdp`           | Low-level Effect CDP client, flattened session multiplexer, discovery, and transports |
| `kurogo/cdp-protocol`  | Pre-generated Chrome DevTools Protocol domain types and command/event descriptors     |
| `kurogo/bidi`          | Low-level Effect W3C WebDriver BiDi client and transport                              |
| `kurogo/bidi-protocol` | Pre-generated W3C WebDriver BiDi and Permissions types and command/event descriptors  |

Individual protocol domains can be imported directly for minimal bundle size (e.g., `kurogo/cdp-protocol/Page`, `kurogo/bidi-protocol/BrowsingContext`).

## Examples

Runnable scripts live in [`examples/`](https://github.com/fiws/kurogo/tree/main/packages/kurogo/examples) in the repository:

- `01-locators-and-extraction.ts` — form interaction, `Schema`-validated extraction, and screenshots
- `02-network-interception-and-events.ts` — route mocking with ambient services, dialog handling, and event expectations
- `03-cdp-and-concurrent-pages.ts` — pooled concurrent pages, raw CDP commands, PDFs, and `BrowserError` recovery

See [`examples/README.md`](https://github.com/fiws/kurogo/blob/main/packages/kurogo/examples/README.md) for how to run them from the repository root.
