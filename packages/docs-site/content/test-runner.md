# Test Runner (`kurogo/testing`)

`kurogo/testing` is Kurogo's built-in Effect test runner for browser end-to-end suites and regular Effect tests. Write tests as plain `Effect.gen` programs, configure your app server and browsers once, and let the runner handle isolated pages, parallel execution, retries, and failure artifacts automatically.

## Quick start

Bootstrap a project with `kurogo init` (requires `@effect/platform-node` alongside `kurogo` and `effect`):

```sh
pnpm kurogo init
```

This creates three files: a `test/example.spec.ts` spec, a generated `test/specs.gen.ts` manifest, and a typed `kurogo.config.ts` config. Every `*.spec.ts` file default-exports its root `Spec`:

```ts
// test/checkout.spec.ts
import { Effect } from "effect"
import { Locator } from "kurogo"
import { Play, PlayFixture, Spec } from "kurogo/testing"

const checkoutPlay = PlayFixture.open({
  url: "/checkout",
  failOnPageError: true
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

```ts
// kurogo.config.ts
import { AppServer, PlayFixture, Runner, Spec } from "kurogo/testing"
import { specs } from "./test/specs.gen.ts"

const appServer = AppServer.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ }
})

const chromium = PlayFixture.chromium({
  sandbox: !process.env.CI
}).pipe(PlayFixture.withAppServer(appServer))

export default Runner.defineConfig({
  plan: Runner.plan({
    specs: Spec.merge(specs).pipe(Spec.provide(chromium)),
    artifactsDir: ".test-artifacts"
  }),
  manifests: [
    { out: "test/specs.gen.ts", include: ["test/**/*.spec.ts"] }
  ]
})
```

Run the suite with `kurogo test`:

```sh
pnpm kurogo test
pnpm kurogo test test/checkout.spec.ts
pnpm kurogo test --filter "checkout"
```

Out of the box, this setup:

- Keeps `test/specs.gen.ts` in sync automatically as you add, rename, or remove `*.spec.ts` files locally (and verifies freshness in CI without modifying files), while preserving full static TypeScript checking of every service requirement across all specs.
- Wires up standard Node, WebSocket, and `HttpClient` (`FetchHttpClient`) services automatically, and flags any missing custom services at compile time in `Runner.defineConfig(...)`.
- Starts Vite on a free port once, waits until it is ready, and stops it when tests finish.
- Shares a Chromium pool across tests while giving each test (and each retry) a clean, isolated page.
- Resolves relative paths like `"/checkout"` against the running app server (use `Spec.provide(appServer)` instead of or alongside `PlayFixture.withAppServer(appServer)` when test bodies or setup layers also `yield* AppServer.AppServer`).
- Saves screenshots, DOM snapshots, and server logs to `.test-artifacts` whenever a test fails.

## Writing tests

You don't need a browser or server to use `kurogo/testing`. Pure Effect unit tests, property tests, and browser specs share the exact same `Spec` API and can run standalone (`kurogo init --browser none`) or side by side in the same `Runner.plan({ specs: [mathSpec, browserSuite] })`.

### Suites, steps, and assertions

Use `Spec.suite` to group tests under a name and `Spec.merge` to combine specs without adding a nesting level. Write Effectful tests with `Spec.test` and synchronous tests with `Spec.testSync` (each rejects mismatched return types at compile time):

```ts
// test/math.spec.ts
import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"

const arithmetic = Spec.suite("arithmetic", [
  Spec.test("adds numbers", () =>
    Effect.gen(function*() {
      const sum = yield* Spec.step("compute sum", Effect.succeed(2 + 2))
      Assert.strictEquals(sum, 4)
    })),

  Spec.testSync("multiplies numbers", () => Assert.strictEquals(2 * 3, 6))
])

const rounding = Spec.each("rounds values", {
  down: { input: 1.2, expected: 1 },
  up: { input: 1.8, expected: 2 }
}, ({ input, expected }, label) => Spec.testSync(label, () => Assert.strictEquals(Math.round(input), expected)))

export default Spec.merge([arithmetic, rounding]).pipe(Spec.tag("unit"))
```

- **`Spec.each(name, rows, build)`** — expands a record of named cases into child tests.
- **`Spec.step(label, effect)`** — labels a logical group of actions inside a test body so failures pinpoint which step failed.
- **Assertions (`effect/testing/Assert`)** — use Effect's built-in `Assert` module (`import { Assert } from "effect/testing"` or `import * as Assert from "effect/testing/Assert"`) for value, `Option`, `Result`, `Cause`, `Exit`, collection, ordering, and error assertions. Failures are automatically formatted with unified diffs and source locations in terminal output.

### Retries, timeouts, tags, and skipping

Pipe any test or suite through `Spec` modifiers, or pass the same fields as an options object on `Spec.suite`, `Spec.each`, or `Spec.test`:

- **Timeouts & retries** — `Spec.timeout("20 seconds")`, `Spec.teardownTimeout("10 seconds")`, and `Spec.retry(2)` (or a `Schedule`). Defaults on `Runner.plan(...)` are `defaultTimeout: "10 seconds"` for test bodies (and `attempt`/`test` setup), `defaultBuildTimeout: "30 seconds"` for shared (`suite`, `worker`, `global`) fixture setup (`Spec.provideShared`, `Spec.beforeAll`, `Fixture.suite`/`worker`/`global*`), and `defaultTeardownTimeout: "15 seconds"` for scope teardown. Test timeouts only count the test body itself—waiting for a browser slot and running teardown cleanup don't eat into it. Each retry gets fresh per-test setup and a brand-new browser page.
- **Tags & skipping** — `Spec.tag("smoke", "checkout")`, `Spec.only`, `Spec.skip("reason")`, `Spec.skipForTag("browser:firefox", "reason")`, and `Spec.skipIf(predicate, "reason")`.
- **Execution order** — tests run in parallel by default; pipe a suite through `Spec.sequential` or `Spec.concurrency(2)` to restrict concurrency within that suite (see [Concurrency and resource limits](#concurrency-and-resource-limits)).

Options available on `Spec.suite`, `Spec.each`, and `Spec.test`: `timeout`, `teardownTimeout`, `retries`, `tags`, `concurrency`, `artifacts`, `skip`, and `only`.

### Property tests and virtual time

Use `Spec.prop` (Effectful) and `Spec.propSync` (synchronous) to generate inputs from any Effect `Schema` or `Arbitrary`. Failing cases (including `Assert` failures) are shrunk automatically and print a `--replay` token so you can reproduce the exact failure:

```ts
import { Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"

export default Spec.suite("properties", [
  Spec.propSync("addition commutes", [Schema.Int, Schema.Int], (a, b) => Assert.strictEquals(a + b, b + a))
])
```

For testing `Effect.sleep`, retries, and timeouts without waiting in real time, provide `Fixture.testClock()` (and `Fixture.testConsole()` to capture `Console` output):

```ts
import { Clock, Duration, Effect, Fiber } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Fixture, Spec } from "kurogo/testing"

export const timerSpec = Spec.test("advances virtual time without waiting", () =>
  Effect.gen(function*() {
    const start = yield* Clock.currentTimeMillis
    const waiter = yield* Effect.sleep("5 seconds").pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.forkChild
    )
    yield* TestClock.adjust("5 seconds")
    const end = yield* Fiber.join(waiter)
    Assert.strictEquals(end - start, Duration.toMillis("5 seconds"))
  })).pipe(Spec.provide(Fixture.testClock()))
```

TypeScript prevents you from accidentally combining `Fixture.testClock()` with real browsers or servers on the same spec, avoiding the classic bug where browser polling hangs forever on a frozen clock (you can still put `timerSpec` alongside browser specs in the same `Runner.plan({ specs: [timerSpec, browserSuite] })`). Inside browser tests, use `play.clock` to control browser-side timers (`setTimeout`, `Date.now`). If a hybrid test genuinely needs virtual Effect time alongside a real browser, opt in with `Fixture.bridgeLiveClock(Fixture.testClock())`.

## Browsers and app servers

### App servers

`AppServer` gives you three ways to run or connect to your app. All three provide the same `AppServer.AppServer` service (with `url`), so your tests never hardcode localhost ports.

- `AppServer.command` and `AppServer.external` start or health-check **once** for the entire test run (shared across all workers).
- `AppServer.inProcess` runs **once per worker** on an ephemeral `port: 0` so each worker can wire its own in-process fake backend `Layer`s without port conflicts; pass `{ tier: "global" }` if you want a single shared in-process server instead.

```ts
import { NodeHttpServer } from "@effect/platform-node"
import { Layer } from "effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { AppServer } from "kurogo/testing"
import { createServer } from "node:http"

// 1. Start a CLI dev server (Vite, pnpm dev, Go/Rust binary)
export const ViteApp = AppServer.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ },
  buildTimeout: "30 seconds"
})

// 2. Run an Effect HttpServer directly in the test process on a free port
const routes = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"))

export const InProcessApp = AppServer.inProcess(
  "app/InProcess",
  HttpRouter.serve(routes).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0 }))
  )
)

// 3. Connect to an already-running server (e.g. staging or Docker)
export const StagingApp = AppServer.external("app/Staging", "http://127.0.0.1:3000", {
  healthPath: "/health"
})
```

For `AppServer.command`, pick the `ready` check that fits your server:

- `{ _tag: "LogUrl", pattern }` — reads the bound URL from the first regex capture group (best with `--port 0` so runs never clash on ports).
- `{ _tag: "LogMatch", pattern, url }` — waits for a startup log line and uses `url`.
- `{ _tag: "Http", url, expectedStatus?, interval? }` — polls an HTTP endpoint until it responds.
- Pass `reuseExisting: true` (with `Http` or `LogMatch`) if you want local runs to reuse a dev server you already started in another terminal.

If a managed server crashes mid-run, active tests fail immediately with the crash details, and recent server logs are automatically saved alongside failure artifacts.

### Browser pools, `Play` presets, and `Workbench`

Use `PlayFixture.open(...)` to define common page defaults once (viewport, `failOnPageError: true`, headers, cookies, or routes), then call `.extend(...)` for individual pages or flows. Extending merges options together—including headers, routes, `hold`, `cookies`, `initScript`, and `onFailure` hooks—and still opens a single fresh page per attempt:

```ts
import { Effect, Schema } from "effect"
import { Locator } from "kurogo"
import { Network, Play, PlayFixture, Spec } from "kurogo/testing"

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders",
  body: Schema.Struct({ quantity: Schema.Int }),
  response: Schema.Struct({ orderId: Schema.String })
})

const BasePlay = PlayFixture.open({
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

const CheckoutPlay = BasePlay.extend({
  url: "/checkout",
  hold: [CreateOrder]
})

export default Spec.suite("checkout flow", [
  Spec.test("submits an order", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      yield* play.click(Locator.role("button", { name: "Place order" }))
      const req = yield* play.network.expectExact(CreateOrder)
      yield* play.network.fulfillJson(req, { orderId: "ord_123" })
      yield* play.expect(Locator.role("status")).toHaveText("Order ord_123 confirmed")
    }))
]).pipe(Spec.provide(CheckoutPlay))
```

- **Raw `Page` access** — if a test needs a raw `Page` instead of `Play`, use `PlayFixture.page(contextOptions?)` and `yield* Page.Page`.
- **Browser pools** — `PlayFixture.chromium(options?)`, `PlayFixture.firefox(options?)`, and `PlayFixture.tinyBrowser(options?)` create per-worker browser pools. Set `max` and `maxPagesPerBrowser` to control parallelism; the runner automatically limits concurrent tests to match your pool capacity. On Linux CI containers, pass `sandbox: !process.env.CI` for Chromium and TinyBrowser.
- **Connecting your `AppServer`** — `PlayFixture.withAppServer(server)` wires `server.url` into the browser pool's `defaultContext.baseUrl` (so relative URLs like `"/checkout"` work even when calling `pool.newPage("/...")` directly), but it does **not** expose `AppServer.AppServer` to test bodies or setup layers (`Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`). If your test bodies or layers also `yield* AppServer.AppServer` (for example to make HTTP/API requests alongside browser steps), provide the server with `Spec.provide(appServer)` instead—`PlayFixture.open` and `PlayFixture.page` automatically read `AppServer.AppServer` for `baseUrl` when it is in context, and a single server is shared across `Spec.matrix` browser branches. If you use both `PlayFixture.withAppServer(appServer)` and `Spec.provide(appServer)`, the runner deduplicates by fixture ID and starts the server only once.
- **`effect/ui` `Workbench` cases** — `PlayFixture.workbenchFromServer(server)` (or `PlayFixture.workbenchUrl(url)`) provides `Workbench.Workbench` for component tests, and `PlayFixture.workbench(caseOrName, options?)` opens an individual case as a fresh `Play` per attempt.

### API requests and authenticated sessions

Every `Play` cursor exposes `play.request`—an Effect `HttpClient` backed by the ambient `HttpClient.HttpClient` service (automatically provided via `FetchHttpClient` under `kurogo test`) that stays bidirectionally synced with the active browser context's cookies, `baseUrl`, `extraHeaders`, and `userAgent`, follows redirects hop-by-hop while syncing intermediate `Set-Cookie` headers, respects `play.withTimeout(...)`, and records redacted HTTP steps in `play.transcript`.

Use `play.request` to seed or assert backend state directly alongside browser steps, or pass typed Effect clients like `HttpApiClient.make(MyApi)` through `play.withHttpClient(...)`:

```ts
import { Effect } from "effect"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { Locator } from "kurogo"
import { Play, PlayFixture, Spec } from "kurogo/testing"

export default Spec.suite("account", [
  Spec.test("signs in via API and renders authenticated UI", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play

      // Sets an HttpOnly session cookie directly into the active browser context
      yield* HttpClientRequest.post("/api/login").pipe(
        HttpClientRequest.bodyJsonUnsafe({ email: "alice@example.com" }),
        play.request.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk)
      )

      // Browser navigation immediately sends the synced HttpOnly cookie
      yield* play.goto("/account")
      yield* play.expect(Locator.role("heading")).toHaveText("Welcome, alice")
    }))
]).pipe(Spec.provide(PlayFixture.open({ failOnPageError: true })))
```

To authenticate **once** and reuse the captured `StorageState` across many tests without launching a browser during login, combine `AppServer.captureStorageState` with a `Fixture.worker` (or `Fixture.global`) and pass the service tag directly to `PlayFixture.open({ storageState })`:

```ts
import { Context, Effect, Layer } from "effect"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import type { BrowserContext } from "kurogo"
import { AppServer, Fixture, Play, PlayFixture, Spec } from "kurogo/testing"

class AdminSession extends Context.Service<AdminSession, BrowserContext.StorageState>()("app/AdminSession") {}

export const AdminSessionFixture = Fixture.worker(
  "app/AdminSession",
  Layer.effect(
    AdminSession,
    AppServer.captureStorageState((client) =>
      HttpClientRequest.post("/api/login").pipe(
        HttpClientRequest.bodyJsonUnsafe({ role: "admin" }),
        client.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk)
      )
    )
  ),
  { clock: "live" }
)

const AdminPlay = PlayFixture.open({
  storageState: AdminSession,
  failOnPageError: true
})

export default Spec.suite("admin settings", [
  Spec.test("loads already signed in", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      yield* play.expect.url(/\/admin\/settings/)
    }))
]).pipe(
  Spec.provide(AdminPlay.extend({ url: "/admin/settings" })),
  Spec.provide(AdminSessionFixture)
)
```

For browser-free API tests or setup hooks against `AppServer`, use `AppServer.httpClient(options?)` or `AppServer.layerHttpClient(options?)` (automatically resolving relative paths against `AppServer.url`). Outside `Play`, `context.request`, `BrowserContext.httpClient`, `BrowserContext.layerHttpClient`, `BrowserContext.wrapHttpClient`, `BrowserContext.captureStorageState`, and the Effect `Cookies` interop helpers (`cookiesToEffect`, `cookiesFromEffect`, `storageStateFromCookies`, `cookieHeader`) provide the same primitives directly on `BrowserContext`.

### Cross-browser matrices

Pipe your merged specs through `Spec.matrix` in `kurogo.config.ts` to run the same suite across multiple browsers:

```ts
// kurogo.config.ts
import { AppServer, PlayFixture, Runner, Spec } from "kurogo/testing"
import { specs } from "./test/specs.gen.ts"

const appServer = AppServer.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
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

Key behaviors of `Spec.matrix`:

- **Clean resource isolation by default**: When matrix entries are shared browsers or servers (like `chromium` and `firefox`), branches run one after another—Chromium closes completely before Firefox launches, while `appServer` provided outside `Spec.matrix` starts once and stays running across both. Pass `{ concurrency: "parallel" }` if you want browsers to run at the same time.
- **Preset and override variants too**: `Spec.matrix` also works with page presets (like `{ desktop: desktopPlay, mobile: mobilePlay }`, which run in parallel by default) or `Fixture.override` entries (for testing against real vs. stubbed dependencies).
- **Automatic tagging and skipping**: Each branch is tagged `${tagPrefix}:${name}` (e.g., `browser:chromium`, `browser:firefox`), so you can run a single browser with `-t browser:chromium` or skip a browser-specific edge case with `Spec.skipForTag("browser:firefox", "reason")`.

## Setup, cleanup, and fixtures

### Suite and per-test setup

For your own test setup and cleanup, you don't need any custom wrapper type—pass plain Effect `Layer`s and `Effect`s directly to `Spec`, and attach them wherever you want in the tree:

- **`Spec.provideShared(layer, options?)`** — builds `layer` **once** for everything inside this spec and tears it down when it finishes. Put it on the root `Spec.merge(specs)` to share across the whole run, or on a child `Spec.suite` to share across just that suite.
- **`Spec.provideEach(layer, options?)`** — builds `layer` **fresh before every test and every retry** (pass `{ freshOnRetry: false }` if you want to keep it alive across retries of one test).
- **`Spec.beforeAll(effect, options?)`** / **`Spec.beforeEach(effect, options?)`** — run a side-effecting setup `Effect` once for this subtree or before every attempt. Any `Effect.acquireRelease` or `Effect.addFinalizer` cleanups run automatically when the scope ends.
- **`Spec.forEach(test => ...)`** — low-level combinator that wraps each leaf test's `Effect` directly (ideal for `Effect.withSpan`, `Effect.annotateLogs`, `Logger.withMinimumLogLevel`, or `Effect.provideService`). For `Layer`s, prefer `Spec.provideShared` / `Spec.provideEach` so setup stays outside test timeouts, feeds inner setup hooks, and tears down after failure screenshots are captured.

| Combinator                  | When it runs                      | When it cleans up                | Use it for                                               |
| --------------------------- | --------------------------------- | -------------------------------- | -------------------------------------------------------- |
| `Spec.provideShared(layer)` | Once for this subtree             | After all tests in it finish     | Database pool, seeded test user, shared API client       |
| `Spec.provideEach(layer)`   | Fresh per test & retry            | After each attempt (+ artifacts) | Fresh shopping cart, DB transaction, auth session        |
| `Spec.beforeAll(effect)`    | Once before tests in this subtree | After all tests in it finish     | Seeding data, running migrations (`acquireRelease`)      |
| `Spec.beforeEach(effect)`   | Before every test & retry         | After each attempt (+ artifacts) | Resetting state, registering handlers (`acquireRelease`) |
| `Spec.forEach(test => ...)` | Wraps each leaf test `Effect`     | Inside the test body             | `Effect.withSpan`, `Effect.annotateLogs`, log levels     |

```ts
import { Context, Effect, Layer } from "effect"
import * as Assert from "effect/testing/Assert"
import { AppServer, Play, PlayFixture, Spec } from "kurogo/testing"

export class TestUser extends Context.Service<TestUser, {
  readonly id: string
  readonly email: string
}>()("app/TestUser") {}

export class TestCart extends Context.Service<TestCart, {
  readonly id: string
}>()("app/TestCart") {}

const apiPost = <T>(url: string, body: unknown) =>
  Effect.tryPromise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }).then((res) => res.json() as Promise<T>)
  )

const apiDelete = (url: string) => Effect.tryPromise(() => fetch(url, { method: "DELETE" })).pipe(Effect.ignore)

// Plain Effect Layer — shared once for the suite via Spec.provideShared
const TestUserLayer = Layer.effect(
  TestUser,
  Effect.gen(function*() {
    const server = yield* AppServer.AppServer
    return yield* Effect.acquireRelease(
      apiPost<{ readonly id: string; readonly email: string }>(`${server.url}/test/users`, {
        email: "alice@test.com"
      }),
      (user) => apiDelete(`${server.url}/test/users/${user.id}`)
    )
  })
)

// Plain Effect Layer — fresh on every test & retry via Spec.provideEach
const TestCartLayer = Layer.effect(
  TestCart,
  Effect.gen(function*() {
    const server = yield* AppServer.AppServer
    const user = yield* TestUser
    return yield* Effect.acquireRelease(
      apiPost<{ readonly id: string }>(`${server.url}/test/carts`, { userId: user.id }),
      (cart) => apiDelete(`${server.url}/test/carts/${cart.id}`)
    )
  })
)

export default Spec.suite("cart", [
  Spec.test("loads the user's cart", () =>
    Effect.gen(function*() {
      const cart = yield* TestCart
      const play = yield* Play.Play
      Assert.defined(cart.id)
      yield* play.expect.url("/cart")
    }))
]).pipe(
  Spec.provide(PlayFixture.open({ url: "/cart" })),
  Spec.provideEach(TestCartLayer),
  Spec.provideShared(TestUserLayer)
)
```

### Concurrency and resource limits

Tests run in parallel by default, bounded by your browser pool (`max` and `maxPagesPerBrowser`) and CLI `--concurrency`. When specific suites or shared resources need tighter limits:

- **Suite-level concurrency** — pipe a suite through `Spec.sequential` or `Spec.concurrency(2)` to limit concurrency inside that suite without blocking unrelated suites from running alongside it.
- **Resource-level capacity & setup timeouts** — `Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`, and `Spec.beforeEach` all accept optional `label`, `buildTimeout`, `teardownTimeout`, and `capacity`:
  - `buildTimeout` defaults to `Runner.plan`'s `defaultBuildTimeout` (`"30 seconds"`) for `Spec.provideShared` / `Spec.beforeAll` (and `"suite"` / `"worker"` / `"global"` fixtures), and to the test's `timeout` (`"10 seconds"` by default) for `Spec.provideEach` / `Spec.beforeEach` (and `"test"` / `"attempt"` fixtures). Pass `Duration.infinity` to disable a build timeout.
  - `{ _tag: "Slots", permits: 4 }` — allows at most 4 tests using this resource to run at the same time.
  - `{ _tag: "Exclusive" }` — allows only 1 test using this resource at a time (useful for shared external accounts or databases).

Tests waiting for a slot do not start their execution timeout until a slot is free, so queued tests never fail with false timeouts.

### Custom fixtures and overrides

Built-in helpers (`PlayFixture.chromium`, `PlayFixture.open`, `AppServer.command`, `Fixture.testClock`) are **runner-aware `Fixture`s** that carry their own lifetime, capacity limits, clock checks, and startup timeouts, and attach to specs with `Spec.provide` or `Spec.matrix`.

You rarely need to create a custom `Fixture` yourself. Reach for `Fixture.global` / `Fixture.globalSetup` / `Fixture.globalRpc` / `Fixture.worker` / `Fixture.suite` / `Fixture.test` / `Fixture.attempt` (and `Fixture.override` + `Spec.override`) when you want to:

- Start a resource **once across all worker processes** (`Fixture.global` for serialized handles like container URLs, `Fixture.globalSetup` for side-effect-only setup/teardown like DB migrations, or `Fixture.globalRpc` for shared stateful services via Effect RPC).
- Swap a dependency deep inside a composed spec tree via `Fixture.override(target, replacement)` + `Spec.override(...)` (or as a `Spec.matrix` branch).
- Deduplicate a shared resource by string ID across independent spec files without wiring it at the top (read `Fixture.WorkerInfo` for the current worker's `{ index, count }`).

```ts
import { Context, Effect, Layer } from "effect"
import { Fixture, Spec } from "kurogo/testing"

class PaymentGateway extends Context.Service<PaymentGateway, {
  readonly charge: (cents: number) => Effect.Effect<string>
}>()("app/PaymentGateway") {}

export const LivePayments = Fixture.worker(
  "app/PaymentGateway",
  Layer.succeed(PaymentGateway, { charge: () => Effect.succeed("ch_live") })
)

// Swap deep inside any spec tree with Spec.override(...)
export const withFakePayments = Spec.override(
  Fixture.override(
    LivePayments,
    Layer.succeed(PaymentGateway, { charge: () => Effect.succeed("ch_fake") })
  )
)
```

## Configuration and CLI

### Project config and spec discovery

`kurogo.config.ts` exports a typed config via `Runner.defineConfig(...)`:

- **`manifests`** — maintains deterministic `specs.gen.ts` files (commit them to git so TypeScript checks every spec on a fresh clone). Each matched `*.spec.ts` file must default-export a `Spec`. `kurogo test` auto-updates manifests in dev (including when files are added, renamed, or deleted) and fails fast in CI if any manifest is stale.
- **`checkFiles`** — a zero-codegen alternative when you prefer hand-written imports: fails before tests run if any matching `*.spec.ts` file on disk is not included in your `plan`.
- **`layer`** — provides custom Effect services required by your specs (standard Node and WebSocket platform services are already provided automatically).
- **`reporter`** — sets a default reporter for the project (can still be overridden with `--reporter`).

### CLI options and filtering

Use `kurogo init` and `kurogo test` with `kurogo.config.ts`. Passing positional file or directory paths runs only tests from those files through your full typed plan. Repeating `--filter` or `--tag` matches **any** of the given values (OR), while combining different flags narrows results (AND).

| Flag / Argument         | Short | Purpose                                                                               |
| ----------------------- | ----- | ------------------------------------------------------------------------------------- |
| `[files...]`            |       | Run only tests from matching spec file path(s) or directory prefix(es)                |
| `--config <path>`       |       | Path to `kurogo.config.ts` (auto-discovered when omitted)                             |
| `--filter <pattern>`    | `-f`  | Case-insensitive substring match on `"Suite > Test"`                                  |
| `--tag <tag>`           | `-t`  | Run only tests with `<tag>` (e.g. `-t browser:chromium`)                              |
| `--workers <n>`         | `-w`  | Number of worker processes (positive integer, default `1`)                            |
| `--concurrency <n>`     | `-c`  | Override maximum concurrent tests per worker                                          |
| `--bail`                | `-x`  | Stop after the first failing or blocked test                                          |
| `--forbid-only`         |       | Fail immediately if any `Spec.only` was left in the code (use in CI)                  |
| `--artifacts-dir <dir>` |       | Directory where screenshots, DOM snapshots, and server logs are written               |
| `--html <path>`         |       | Write a self-contained HTML report to this file or directory (composable)             |
| `--report-url <url>`    |       | Hosted HTML report URL for deep links in GitHub Actions Step Summaries                |
| `--reporter <name>`     |       | Override reporter (`auto`, `tern`, `terminal`, `github`, `html`, `json`, or `silent`) |
| `--verbose`             | `-v`  | Show full passing suite trees, ready fixtures, and progress banner in terminal output |
| `--failed`              |       | Run only tests that failed or were blocked in the previous local run                  |
| `--list`                |       | List matched tests without starting servers or browsers                               |
| `--json`                |       | Output a compact structured JSON report to stdout (great for CI and agents)           |
| `--sync` / `--no-sync`  |       | Sync manifests before running (defaults to sync locally, check in CI)                 |
| `--check`               |       | Verify manifests and `checkFiles` coverage without running tests                      |
| `--sync-only`           |       | Regenerate configured manifests and exit without running tests                        |
| `--import <module>`     |       | Node preload module or loader to register before loading config/specs (repeatable)    |
| `--seed <number>`       |       | Fixed seed for `Spec.prop` property tests                                             |
| `--replay <token>`      |       | Replay token printed by a failing `Spec.prop` test                                    |
| `--help`                | `-h`  | Print CLI flags and exit                                                              |

```sh
# Bootstrap a new project (use --browser firefox or --browser none for unit-only)
pnpm kurogo init

# Preview which tests would run without launching browsers
pnpm kurogo test --list

# Re-run only tests that failed or were blocked in the previous run
pnpm kurogo test --failed

# Show full passing suite trees and ready fixtures in terminal output
pnpm kurogo test --verbose

# Run a single spec file or directory through kurogo.config.ts
pnpm kurogo test test/checkout.spec.ts

# Run checkout and cart tests on Chromium only, stopping at the first failure
pnpm kurogo test -t browser:chromium -f "checkout" -f "cart" --bail

# Distribute tests across 4 isolated worker processes
pnpm kurogo test --workers 4

# Verify manifests (and checkFiles coverage) without launching browsers
pnpm kurogo test --check --json

# Typical CI command (fails fast if any manifest is stale or Spec.only is left behind)
CI=true pnpm kurogo test --forbid-only --artifacts-dir .test-artifacts --json
```

### TypeScript loaders (`tsx`, `tsconfig` paths, and extensionless imports)

By default, `kurogo test` executes directly under Node's built-in TypeScript type stripping, which requires explicit `.ts` relative import extensions and does not resolve `tsconfig.json` `paths` aliases, `.js`-to-`.ts` specifier remapping, JSX/TSX, or non-erasable TypeScript syntax (such as `enum` or parameter properties).

If your project relies on any of those, install a Node TypeScript loader such as [`tsx`](https://tsx.is/) and pass `--import tsx` (repeatable, mirroring Node's `--import` flag):

```sh
pnpm add -D tsx

# Run tests with tsx registered before loading kurogo.config.ts and specs
pnpm kurogo test --import tsx

# Also works with kurogo init when adopting existing specs (and non-.ts manifest extensions)
pnpm kurogo init --import-extension none --import tsx

# Repeatable for additional preload modules (e.g. dotenv or custom hooks)
pnpm kurogo test --import tsx --import dotenv/config
```

Prefer `--import tsx` over `NODE_OPTIONS='--import tsx'` in `package.json` scripts:

- **Isolated from child servers and package managers:** `--import` attaches to Node's `execArgv` for the coordinator, manifest auto-sync re-execs, and `--workers` subprocesses without modifying `NODE_OPTIONS`, so `pnpm` and `AppServer.command` processes (such as Vite or Next.js) are not affected.
- **Cross-platform:** `"test:e2e": "kurogo test --import tsx"` works identically on Linux, macOS, and Windows without `cross-env`.

Other ways to configure loaders or avoid them altogether:

- **Standalone runner scripts:** When running a custom `Runner.runCli(plan)` script directly with `node`, pass `--import` straight to Node (`node --import tsx test/runner.ts`); `Runner.runCli` forwards `process.execArgv` to `--workers` automatically.
- **Other Node flags (`NODE_OPTIONS`):** For additional Node runtime flags (such as `--conditions=development` or `--max-old-space-size=4096`), set `NODE_OPTIONS`—for example `NODE_OPTIONS='--import tsx' pnpm kurogo test`. Note that child processes spawned by `AppServer.command` inherit `NODE_OPTIONS`.
- **Zero-loader native Node setup:** For the fastest cold start and full V8 compile-cache speed without `tsx`, use explicit `.ts` relative imports (with `"rewriteRelativeImportExtensions": true` in `tsconfig.json`) and Node's native `package.json` `"imports"` (`#app/*`) instead of `tsconfig.json` `paths`.

### Parallel workers

Pass `--workers <n>` (`-w <n>`) to `kurogo test`—or set `workers: 4` in `Runner.plan(...)`—to distribute tests across multiple OS processes so faster workers keep picking up remaining work:

- **Shared vs. per-worker lifetimes**: Global resources (`Fixture.global`, `Fixture.globalSetup`, `Fixture.globalRpc`, `AppServer.command`, and `AppServer.external`) start **once** for the entire run and tear down after every worker finishes. Per-worker resources (`Fixture.worker`, browser pools like `PlayFixture.chromium` / `firefox`, and default `AppServer.inProcess`) start once per worker process and can read `Fixture.WorkerInfo` (`{ index, count }`). Suite setup (`Spec.provideShared` / `Spec.beforeAll`) runs on one worker and cleans up as soon as that suite completes. All teardown runs in reverse order.
- **Cross-worker limits & matrix isolation**: Capacity limits on global fixtures, `Spec.concurrency(n)`, `Spec.sequential`, and sequential `Spec.matrix` branches are all enforced across workers.
- **Crash isolation**: If a worker process crashes mid-test, only its active test fails (with the exit code and recent stderr), and the remaining tests still finish on healthy workers.
- **Side-effect-free module imports**: Each worker loads `kurogo.config.ts` and your spec files independently, so keep module top-level code deterministic and side-effect-free—put once-per-run work in `Fixture.global` or `Fixture.globalSetup`.

## Failure artifacts and safety checks

### Screenshots, DOM snapshots, and logs

Set `artifactsDir` and `defaultArtifactPolicy` (`"on-failure"`, `"on-retry"`, `"always"`, or `"off"`) on `Runner.plan`, or override per suite/test with `Spec.artifacts(...)`. When triggered, the runner automatically saves failure screenshots, DOM snapshots, `Play` transcripts, and recent app server logs.

### Built-in safety checks

Beyond regular assertion failures and timeouts, the runner catches several easy-to-miss mistakes automatically:

- **Forgotten `yield*`** — caught at compile time (returning a `Promise` or a nested `Effect` won't typecheck) and at runtime (creating a `play.click(...)` or `play.expect(...)` step without `yield*`ing it fails the test).
- **Leaked background fibers** — fibers still running after a test finishes are flagged. Turn this off per suite/test with `Spec.detectLeakedFibers(false)` if needed.
- **Opt-in zero-assertion enforcement** — pass `{ allowZeroAssertions: false }` on a browser suite or test to fail any test that runs zero browser assertions, and opt specific smoke tests out with `Spec.allowZeroAssertions("reason")`.
- **No cascading timeouts on startup failures** — if your app server, browser, or `Spec.beforeAll` / `Spec.provideShared` setup fails to start, every test that depends on it is immediately marked **blocked** with the underlying startup error instead of timing out one by one.

## HTML reports and GitHub Actions

### Self-contained HTML reports

Pass `--html <path>` to `kurogo test` (or `Runner.runCli`) to generate a standalone single-file HTML report alongside your normal terminal, `tern`, or `json` output:

```sh
# Emit a single offline HTML file (opens directly over file://)
pnpm exec kurogo test --html kurogo-report.html

# Or pass a directory to write <dir>/index.html (ready for Pages or static hosting)
pnpm exec kurogo test --html ./report-out
```

By default (`inlineArtifacts: true`), screenshots, DOM snapshots, app server logs, diagnostics JSON, git branch/commit, and CI run metadata are embedded directly in the HTML file so it opens offline with zero external requests. Individual views are deep-linkable via URL hashes (`#overview`, `#test=<id>`, `#infra=<id>`).

### GitHub Actions annotations and Step Summary

Under `GITHUB_ACTIONS=true`, `kurogo test` automatically composes `GithubActionsReporter` alongside terminal output (unless you explicitly choose `--reporter` or set `KUROGO_GITHUB_ANNOTATIONS=0`):

- **PR diff annotations**: Emits escaped, repo-relative `::error` annotations for failed tests, fixture build failures, and pre-run/teardown failures (capped at 10 per run), plus `::warning` annotations for flaky tests.
- **Job Step Summary**: Appends a GitHub-Flavored Markdown summary with pass/flaky/fail/blocked/skip counts, failing tests, and infrastructure failures to `GITHUB_STEP_SUMMARY`.
- **Deep links to hosted reports**: Pass `--report-url <url>` (or set `KUROGO_REPORT_URL`) when publishing the HTML report to GitHub Pages or a preview host so every failed test and fixture failure in the Step Summary links directly to `#test=…`, `#infra=…`, or `#overview`.

### GitHub Actions workflow

GitHub's `ubuntu-latest` runners preinstall Google Chrome and Firefox. Pass `sandbox: !process.env.CI` to `PlayFixture.chromium(...)` / `PlayFixture.tinyBrowser(...)` and upload the HTML report with `if: ${{ !cancelled() }}` so failed runs still attach the report for inspection:

```yaml
name: Browser Tests

on:
  pull_request:
  push:
    branches: [main]

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v7
        with:
          node-version: lts/*
          cache: pnpm

      - run: pnpm ci

      - name: Run browser tests
        run: pnpm exec kurogo test --forbid-only --html kurogo-report.html

      - name: Upload HTML test report
        if: ${{ !cancelled() }}
        uses: actions/upload-artifact@v7
        with:
          name: kurogo-report
          path: kurogo-report.html
```

See the [CI & Troubleshooting guide](/troubleshooting#linux-container-sandbox-flags) for Docker shared libraries, sandbox flags, and browser launch diagnostics.

## Programmatic and Vitest usage

### Standalone scripts and reporters

If you prefer a standalone runner script without `kurogo.config.ts`, pass your plan directly to `Runner.runCli(plan)` and run it with `node test/runner.ts`. Provide `NodeServices.layer` (plus `Socket.layerWebSocketConstructorGlobal` when using Firefox or TinyBrowser, and `FetchHttpClient.layer` when tests use `HttpClient` / `play.request`):

```ts
// test/runner.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import * as Socket from "effect/socket/Socket"
import { AppServer, PlayFixture, Runner, Spec } from "kurogo/testing"
import checkoutSpec from "./checkout.spec.ts"

const appServer = AppServer.external("app/Server", "http://127.0.0.1:3000")
const chromium = PlayFixture.chromium({ sandbox: !process.env.CI }).pipe(
  PlayFixture.withAppServer(appServer)
)

export const plan = Runner.plan({
  specs: checkoutSpec.pipe(Spec.provide(chromium)),
  artifactsDir: ".test-artifacts"
})

NodeRuntime.runMain(
  Runner.runCli(plan).pipe(
    Effect.provide(NodeServices.layer),
    Effect.provide(Socket.layerWebSocketConstructorGlobal),
    Effect.asVoid
  )
)
```

To invoke the runner programmatically from TypeScript, use `Runner.run(plan, options?)` (returns the final report) or `Runner.stream(plan, options?)` (streams live events). Built-in reporters include `TernReporter.auto()`, `Reporter.terminal`, `HtmlReporter.layer(...)`, `GithubActionsReporter.layer(...)`, `Reporter.json`, `Reporter.silent`, and `Reporter.composite(...reporters)`.

### Running inside Vitest

If you are migrating gradually from Vitest, you can run a `kurogo/testing` plan inside an `@effect/vitest` test and assert on its report:

```ts
import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { Reporter, Runner } from "kurogo/testing"
import { plan } from "./runner.ts"

it.live("runs kurogo/testing suite", () =>
  Effect.gen(function*() {
    const report = yield* Runner.run(plan, { forbidOnly: true }).pipe(
      Effect.provide(Reporter.silent),
      Effect.provide(NodeServices.layer)
    )

    assert.strictEqual(report.failed, 0)
    assert.strictEqual(report.blocked, 0)
    assert.deepStrictEqual(report.preRunFailures, [])
    assert.deepStrictEqual(report.teardownFailures, [])
  }))
```
