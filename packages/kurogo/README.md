# kurogo

Effect-native browser automation and end-to-end testing for Chromium (CDP), Blood Browser (CDP), Firefox (WebDriver BiDi), and TinyBrowser (WebDriver BiDi). It drives local or remote browsers directly (no Playwright or Puppeteer required) with `Scope`-managed lifecycles, pure reusable locators, `Schema`-validated evaluation, and a built-in Effect test runner (`kurogo/testing`).

[Documentation](https://fiws.github.io/kurogo/) · [Test Runner Guide](https://fiws.github.io/kurogo/test-runner) · [CI & Troubleshooting](https://fiws.github.io/kurogo/troubleshooting)

## Installation

```sh
pnpm add kurogo effect
```

Local browser launching and the `kurogo` CLI also require an Effect platform layer such as `@effect/platform-node`:

```sh
pnpm add @effect/platform-node
```

## Testing with the built-in runner

`kurogo/testing` is a built-in Effect test runner for browser end-to-end suites, `effect/ui` component tests, and regular Effect unit/property tests. Write tests as plain `Effect.gen` programs, declare your app server and browser pools once, and let the runner handle isolated pages per test and retry, parallel workers, cross-browser matrices, HTML reports, and failure artifacts automatically.

### Getting started

Scaffold a typed project setup with `kurogo init`:

```sh
pnpm kurogo init
```

This creates `test/example.spec.ts`, an auto-synced `test/specs.gen.ts` manifest, and a typed `kurogo.config.ts`. Each `*.spec.ts` file default-exports a `Spec`:

```ts
// test/checkout.spec.ts
import { Effect } from "effect"
import { Locator } from "kurogo"
import { Play, PlayFixture, Spec } from "kurogo/testing"

const checkoutPlay = PlayFixture.open({
  url: "/checkout",
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

export default Spec.suite("checkout", [
  Spec.test("places an order", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      yield* play.click(Locator.role("button", { name: "Place order" }))
      yield* play.expect(Locator.role("status")).toHaveText("Order confirmed")
    }))
]).pipe(Spec.provide(checkoutPlay))
```

Wire your app server, browser pools, and manifest once in `kurogo.config.ts`:

```ts
// kurogo.config.ts
import { AppServer, PlayFixture, Runner, Spec } from "kurogo/testing"
import { specs } from "./test/specs.gen.ts"

const appServer = AppServer.command("app/Web", {
  command: "pnpm",
  args: ["dev", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ }
})

const chromium = PlayFixture.chromium({
  sandbox: !process.env.CI,
  max: 2,
  maxPagesPerBrowser: 4
})

const firefox = PlayFixture.firefox({
  max: 2,
  maxPagesPerBrowser: 4
})

export default Runner.defineConfig({
  plan: Runner.plan({
    specs: Spec.merge(specs).pipe(
      Spec.matrix({ chromium, firefox }, { tagPrefix: "browser" }),
      Spec.provide(appServer)
    ),
    artifactsDir: ".test-artifacts",
    defaultArtifactPolicy: "on-failure"
  }),
  manifests: [
    { out: "test/specs.gen.ts", include: ["test/**/*.spec.ts"] }
  ]
})
```

Run the suite with `kurogo test`:

```sh
pnpm kurogo test
pnpm kurogo test test/checkout.spec.ts -t browser:chromium
pnpm kurogo test --workers 4 --forbid-only --html kurogo-report.html
```

Out of the box, the runner provides:

- **Plain Effect setup & isolation.** Attach `Layer`s and setup/cleanup `Effect`s directly to suites or tests (`Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`, `Spec.beforeEach`); every test and retry gets a fresh incognito page, and relative URLs resolve automatically against `AppServer`.
- **Unit, property & component tests in one plan.** Mix synchronous and Effect tests (`Spec.test`, `Spec.testSync`), shrinking `Schema` property tests (`Spec.prop`), virtual-time tests (`Fixture.testClock`), and `effect/ui` `Workbench` component cases (`PlayFixture.workbenchFromServer` / `PlayFixture.workbench`) in the same config.
- **Reports, artifacts & safety checks.** Captures screenshots, DOM snapshots, step transcripts, and server logs on failure; emits offline single-file HTML reports (`--html`) and GitHub Actions PR annotations & Job Step Summaries ([HTML reports & GitHub Actions](https://fiws.github.io/kurogo/test-runner#html-reports-and-github-actions)); and automatically catches forgotten `yield*` steps and leaked background fibers.

See the [Test Runner guide](https://fiws.github.io/kurogo/test-runner) for `AppServer` modes, `Fixture` lifetimes and overrides, `Spec.matrix`, parallel `--workers`, and all CLI flags.

### Multi-step flows with `Play`

For interactive flows that need `Schema`-typed network gates, dialog expectations, deterministic browser clocks, or failure transcripts with pinned call-site stack traces, yield `Play.Play` from a `PlayFixture.open` preset (or acquire one directly with `Play.open(pool, ...)` / `Play.make(page, ...)`):

```ts
// test/orders.spec.ts
import { Effect, Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import { Locator } from "kurogo"
import { Dialogs, Network, Play, PlayFixture, Spec } from "kurogo/testing"

const submitButton = Locator.role("button", { name: "Place order" })
const statusBanner = Locator.role("status")

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders",
  body: Schema.Struct({ quantity: Schema.Int }),
  response: Schema.Struct({ orderId: Schema.String })
})

const SummarySchema = Schema.Struct({ items: Schema.Int, status: Schema.String })

const checkoutPlay = PlayFixture.open({
  url: "/checkout",
  timeout: "5 seconds",
  hold: [CreateOrder],
  failOnPageError: true
})

export default Spec.suite("orders", [
  Spec.test("submits an order after confirmation", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play

      yield* play.dialogs.expect({
        match: { type: "confirm", message: /place order/i },
        action: Dialogs.accept()
      })

      yield* play.click(submitButton)
      yield* play.expect(submitButton).toBeDisabled()

      const req = yield* play.network.expectExact(CreateOrder)
      Assert.strictEquals(req.body.quantity, 1)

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
          Assert.strictEquals(summary.items, 1)
          Assert.includes(summary.status, "ord_123")
        }
      )
    }))
]).pipe(Spec.provide(checkoutPlay))
```

When a test finishes cleanly, `Play` verifies that no held network request was left unresolved (unless marked with `play.network.keepPending`), no expected dialog went unconsumed, and no fatal page or console error occurred. If the test already failed, those checks are skipped so the primary error isn't masked, and `onFailure` hooks receive a `FailureContext` with pre-release snapshots of pending requests, page errors, and console errors.

> **Using `@effect/vitest`?** You can also run a `kurogo/testing` plan inside Vitest or pair `BrowserPool` and `Play` directly with `@effect/vitest`'s `layer(...)`—see [Running inside Vitest](https://fiws.github.io/kurogo/test-runner#running-inside-vitest) and [Vitest layer configuration for CI](https://fiws.github.io/kurogo/troubleshooting#vitest-layer-configuration-for-ci).

## Browser automation

Use `kurogo` directly outside a test runner for scripts, scraping, screenshots, PDFs, or custom Effect workflows. Local launching works out of the box with an existing Chrome, Chromium, Edge, Blood Browser, Firefox, or TinyBrowser installation and a platform layer such as `NodeServices.layer`:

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

### Core concepts

- **Scoped handles.** Call methods directly on `Browser`, `BrowserPool`, `BrowserContext`, and `Page` handles (`page.goto(...)`, `page.click(loc)`, `context.cookies()`). Tabs, contexts, and browsers close automatically when the enclosing `Scope` finishes or is interrupted.
- **Pure, reusable locators.** `Locator` values are pure, frame-agnostic descriptors defined once at module scope and refined with combinators (`Locator.find`, `Locator.filter`, `Locator.nth`). Pass them to any `Page` or child `Frame` (`page.frame(...)`) with `page.click(loc)`, `frame.fill(loc, value)`, or `Expect.text(page, loc, "1")`.
- **Declarative scoped policies.** Attach network routes (`page.addRoute` / `context.addRoute`), dialog handlers (`page.onDialog`), init scripts (`page.addInitScript` / `context.addInitScript`), and event listeners (`page.onEvent`) inside a `Scope`, or share setup across every page/context with `Browser.withPageSetup` / `BrowserPool.withPageSetup`. Handlers are regular Effects and can yield your services directly.
- **Typed errors.** Operations fail with `BrowserError` wrapping a discriminated `reason` (`TimeoutError`, `NavigationError`, `ActionabilityError`, `StrictModeError`, etc.), which can be caught selectively with `Effect.catchReason`.

### Network interception and dialogs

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

### API requests and shared cookies

Make Effect `HttpClient` requests that stay bidirectionally synced with a browser context's cookies, `baseUrl`, `extraHeaders`, and `userAgent` via `context.request` (or `play.request` / `play.withHttpClient` inside `kurogo/testing`, which also records redacted HTTP steps in `play.transcript` and respects `play.withTimeout`):

```ts
import { Effect } from "effect"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { Locator } from "kurogo"
import { Play, Spec } from "kurogo/testing"

export const accountSpec = Spec.test("signs in via API then verifies UI", () =>
  Effect.gen(function*() {
    const play = yield* Play.Play

    // Persists Set-Cookie (including HttpOnly) into the active browser context
    yield* HttpClientRequest.post("/api/login").pipe(
      HttpClientRequest.bodyJsonUnsafe({ email: "alice@example.com" }),
      play.request.execute,
      Effect.flatMap(HttpClientResponse.filterStatusOk)
    )

    yield* play.goto("/account")
    yield* play.expect(Locator.role("heading")).toHaveText("Welcome, alice")
  }))
```

To authenticate once without a browser and reuse cookies across tests, capture a `StorageState` with `BrowserContext.captureStorageState` or `AppServer.captureStorageState` and pass a `Context.Service` tag directly to `PlayFixture.open({ storageState })` (see [API requests and authenticated sessions](https://fiws.github.io/kurogo/test-runner#api-requests-and-authenticated-sessions)). For lower-level interop with `effect/http/Cookies`, `BrowserContext` also exports `cookiesToEffect`, `cookiesFromEffect`, `storageStateFromCookies`, `cookieHeader`, `wrapHttpClient`, `httpClient`, and `layerHttpClient`.

## Browsers and raw protocol access

Concrete browser launchers and connectors live under `kurogo/browsers` (or individual subpaths such as `kurogo/browsers/Chromium`):

| Module         | Protocol       | Launch & pool                                    | Remote connect & notes                                                                                                                                             |
| -------------- | -------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Chromium`     | CDP            | `layerLaunch` / `layerPool` (pipe transport)     | `layerConnect` (HTTP `/json/version`, needs `HttpClient` + `Socket`) or `layerWebSocket` (needs `Socket`).                                                         |
| `BloodBrowser` | CDP            | `layerLaunch` / `layerPool` (pipe transport)     | `layerConnect` / `layerWebSocket` with optional bearer `token` (use `NodeSocket.layerWebSocketConstructor` for auth/headers); use `Firefox.layerConnect` for BiDi. |
| `Firefox`      | WebDriver BiDi | `layerLaunch` / `layerPool` (loopback WebSocket) | `layerConnect` / `layerWebSocket`. Provide `Socket.layerWebSocketConstructorGlobal` alongside your platform layer.                                                 |
| `TinyBrowser`  | WebDriver BiDi | `layerLaunch` / `layerPool` (`daemon serve`)     | `layerConnect` / `layerWebSocket` (provide `Socket.layerWebSocketConstructorGlobal`); use `Chromium.layerConnect` for CDP.                                         |

Executables are discovered automatically from `PATH`, standard OS locations, and local `node_modules` binaries (for Blood Browser and TinyBrowser), or overridden via `executablePath`, `channel`, or browser environment variables—see [Executable discovery and environment variables](https://fiws.github.io/kurogo/troubleshooting#executable-discovery-and-environment-variables).

### Raw protocol commands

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

`BloodBrowser.send` works the same way for CDP commands (including `Blood.*` extensions defined with `Cdp.command`), and `Firefox.send` / `TinyBrowser.send` work the same way for WebDriver BiDi commands. All four modules also expose helpers for the underlying client (`cdp(browser)` / `bidi(browser)`) and frame session/context (`cdpSession(page)` / `bidiContext(pageOrFrame)`).

### Linux containers and CI

Containerized Linux environments (Docker, GitHub Actions, and VMs without unprivileged user namespaces) typically require disabling the renderer OS sandbox by passing `sandbox: false` for Chromium or TinyBrowser (appends `--no-sandbox`; `--disable-dev-shm-usage` is already included by default for Chromium):

```ts
import { Chromium, TinyBrowser } from "kurogo/browsers"
import { PlayFixture } from "kurogo/testing"

const chromiumFixture = PlayFixture.chromium({ sandbox: !process.env.CI })
const chromiumPool = Chromium.layerPool({ sandbox: !process.env.CI })
const tinyBrowserPool = TinyBrowser.layerPool({ sandbox: !process.env.CI })
```

See [HTML reports & GitHub Actions](https://fiws.github.io/kurogo/test-runner#html-reports-and-github-actions) for `kurogo test` CI workflows and PR annotations, and the [CI & Troubleshooting guide](https://fiws.github.io/kurogo/troubleshooting) for Dockerfiles, shared libraries, and launch diagnostics.

## Modules

### `kurogo`

| Module               | Purpose                                                                                            |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| `Browser`            | Browser service, default timeouts, and multi-persona sessions                                      |
| `BrowserClock`       | Fake and paused browser clock handle (`page.clock`)                                                |
| `BrowserContext`     | Isolated incognito contexts, cookies, storage state, init scripts, and context-synced `HttpClient` |
| `BrowserPool`        | Bounded pools of browsers and isolated concurrent pages                                            |
| `Page`               | Tabs, navigation, screenshots, PDFs, events, popups, and named tabs                                |
| `Frame`              | Document evaluation and resolving nested iframes                                                   |
| `Locator`            | Pure selectors and bound auto-waiting element actions and queries                                  |
| `Intercept`          | Declarative network routing, mocking, blocking, and header/response edits                          |
| `Dialog`             | Handlers for `alert`, `confirm`, `prompt`, and `beforeunload` dialogs                              |
| `Download`           | Capturing and saving file downloads (`page.withDownload`)                                          |
| `FileChooser`        | Supplying files to native file chooser dialogs (`page.withFileChooser`)                            |
| `Keyboard` / `Mouse` | Low-level keyboard and pointer input (`page.keyboard` / `page.mouse`)                              |
| `BrowserError`       | Structured error wrapper and typed failure reasons                                                 |

### `kurogo/browsers`

| Module         | Purpose                                                                   |
| -------------- | ------------------------------------------------------------------------- |
| `BloodBrowser` | Blood Browser/CDP launcher, remote connectors, pool, and raw CDP commands |
| `Chromium`     | Chromium/CDP launcher, remote connectors, pool, and raw CDP commands      |
| `Firefox`      | Firefox/BiDi launcher, remote connectors, pool, and raw BiDi commands     |
| `TinyBrowser`  | TinyBrowser daemon launcher, connectors, pool, and raw BiDi commands      |

### `kurogo/testing`

| Module                  | Purpose                                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `Runner`                | Config (`Runner.defineConfig`), test plans (`Runner.plan`), CLI entrypoint, and programmatic execution                                        |
| `Spec`                  | Tests, suites, property tests (`prop`), plain `Layer`/Effect lifecycles (`provideShared`, `provideEach`, `beforeAll`, `beforeEach`), `matrix` |
| `Fixture`               | Runner-aware fixtures with explicit lifetimes, slot limits, `override`, and `TestClock`/`TestConsole`                                         |
| `AppServer`             | Managed app servers (`command`, `inProcess`, `external`), readiness checks, log capture, `httpClient`, and `captureStorageState`              |
| `PlayFixture`           | Reusable `Play` presets (including effectful `storageState`), `Workbench` fixtures, and Chromium/Firefox/TinyBrowser pools                    |
| `Play`                  | Scoped test cursor with `request` / `withHttpClient`, transcripts, failure snapshots, and end-checks                                          |
| `Expect`                | Standalone auto-retrying web assertions and `Effect`-aware `poll`                                                                             |
| `Network`               | `Schema`-typed request definitions and `HeldRequest` handles                                                                                  |
| `Dialogs`               | Dialog matchers and actions for test expectations                                                                                             |
| `Workbench`             | Mounts `effect/ui` `Case`s served by `DevToolsVite` as a `Play` cursor                                                                        |
| `Reporter`              | Base terminal, JSON, silent, composite, and custom test reporters                                                                             |
| `TernReporter`          | Rich interactive terminal reporter with aligned suites, source links, and diffs                                                               |
| `HtmlReporter`          | Self-contained single-file HTML report viewer (`--html`)                                                                                      |
| `GithubActionsReporter` | GitHub Actions PR diff annotations (`::error` / `::warning`) and Job Step Summary                                                             |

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
