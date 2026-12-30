# Test Runner (`kurogo/testing`)

`kurogo/testing` is Kurogo's built-in Effect test runner for real browser end-to-end suites. Write tests as regular `Effect.gen` programs, attach your app server and browser pool once, and let the runner manage isolated pages, parallel execution, retries, and failure screenshots automatically.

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

- Auto-syncs `test/specs.gen.ts` locally whenever you add, rename, or remove `*.spec.ts` files (and verifies freshness in CI without mutating files), while keeping **100% static TypeScript checking** of every service requirement and clock mode across all specs.
- Provides `NodeServices.layer` and `Socket.layerWebSocketConstructorGlobal` automatically, and rejects any unsatisfied custom services at compile time in `Runner.defineConfig(...)`.
- Starts Vite on a free port once, waits until it is ready, and stops it when tests finish.
- Shares a Chromium pool across tests while giving each test (and each retry) its own clean, isolated page.
- Automatically resolves relative paths like `"/checkout"` against the running app server.
- Saves screenshots, DOM snapshots, and server logs to `.test-artifacts` whenever a test fails.

## Setup and cleanup (`Spec` lifecycles)

For your own test setup and cleanup, you don't need any custom wrapper type—pass plain Effect `Layer`s and `Effect`s directly to `Spec`, and place them where you want them in the tree:

- **`Spec.provideShared(layer, options?)`** — builds `layer` **once** for everything inside this spec and tears it down when it finishes. Put it on the root `Spec.merge([a, b])` to share across the whole run, or on a child `Spec.suite` to share across just that suite.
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

export const cartSpec = Spec.suite("cart", [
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

### Limiting concurrency and setup timeouts

`Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`, and `Spec.beforeEach` all accept optional `label`, `buildTimeout`, `teardownTimeout`, and `capacity`:

- `{ _tag: "Slots", permits: 4 }` — allows at most 4 tests using this resource to run at the same time.
- `{ _tag: "Exclusive" }` — allows only 1 test using this resource at a time (useful for shared external accounts or databases).

Tests waiting for a slot do not start their execution timeout until a slot is free, so queued tests never fail with false timeouts.

### Built-in and custom `Fixture`s

Built-in browser and server helpers (`PlayFixture.chromium`, `PlayFixture.open`, `AppServer.command`, `Fixture.testClock`) are **runner-aware `Fixture`s**. They already carry their safe lifetime, browser slot capacity, live/virtual clock checks, and startup timeouts, and attach to any spec with `Spec.provide` or `Spec.matrix`.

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

## App servers (`AppServer`)

`AppServer` gives you three ways to run or connect to your app. All three provide the same `AppServer.AppServer` service (with `url`), so your tests never have to hardcode localhost ports.

- `AppServer.command` and `AppServer.external` default to `"global"` tier (starting or health-checking **once** across all workers).
- `AppServer.inProcess` defaults to `"worker"` tier on an ephemeral `port: 0` so each worker can wire in-process fake backend `Layer`s without port conflicts; pass `{ tier: "global" }` when you want a single shared in-process server.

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

## Browser pages, `Play` presets, and `Workbench` (`PlayFixture`)

### Reusable `Play` presets

Use `PlayFixture.open(...)` to define common page defaults once (viewport, `failOnPageError: true`, headers, cookies, or routes), then call `.extend(...)` for individual pages or flows. Extending merges options together—including headers, routes, `hold`, `cookies`, `initScript`, and `onFailure` hooks—and still opens a single fresh page per attempt.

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

export const checkoutSpec = Spec.suite("checkout flow", [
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

If a test needs a raw `Page` instead of `Play`, use `PlayFixture.page(contextOptions?)` and `yield* Page.Page`.

### Browser pools and `Workbench`

- **`PlayFixture.chromium(options?)`**, **`PlayFixture.firefox(options?)`**, and **`PlayFixture.tinyBrowser(options?)`** create worker-level browser pools. Set `max` and `maxPagesPerBrowser` to control parallelism; the runner automatically limits concurrent tests to match your pool capacity. On Linux CI containers, pass `sandbox: !process.env.CI` for Chromium and TinyBrowser.
- **`PlayFixture.withAppServer(server)`** attaches your `AppServer` to a browser pool so relative URLs (like `"/checkout"`) work automatically. Or provide `appServer` outside your specs with `Spec.provide(appServer)` so `PlayFixture.open` _and_ your own layers can both read `AppServer.AppServer` while sharing a single server across browsers.
- **`PlayFixture.workbenchFromServer(server)`** (or `PlayFixture.workbenchUrl(url)`) provides `Workbench.Workbench` for `effect/ui` component tests, and **`PlayFixture.workbench(caseOrName, options?)`** opens an individual case as a fresh `Play` per attempt.

## Organizing tests (`Spec`)

### Grouping tests

Use `Spec.suite` to group tests under a name and `Spec.merge` to combine specs without adding a name level. Attach shared or per-test setup to any branch by piping through `Spec.provide`, `Spec.provideShared`, `Spec.provideEach`, `Spec.beforeAll`, or `Spec.beforeEach`:

```ts
import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"

const loginTests = Spec.suite("login", [
  Spec.testSync("accepts valid credentials", () => Assert.isTrue(true))
])

const logoutTests = Spec.suite("logout", [
  Spec.testSync("clears session cookie", () => Assert.isTrue(true))
])

export const authSpec = Spec.merge([loginTests, logoutTests]).pipe(
  Spec.beforeAll(Effect.log("seeding auth fixtures")),
  Spec.tag("auth")
)
```

### Data-driven tests, steps, and test options

- **`Spec.each(name, rows, build)`** — expands a record of test cases into named child tests.
- **`Spec.step(label, effect)`** — labels a logical group of actions inside a test body so failures show exactly which step failed.
- **Timeouts & retries** — pipe any test or suite through `Spec.timeout("20 seconds")`, `Spec.teardownTimeout("10 seconds")`, or `Spec.retry(2)` (or a `Schedule`). Test timeouts only count the test body itself—waiting for a browser slot and running teardown cleanup don't eat into it. Each retry gets fresh `Spec.provideEach` / `Spec.beforeEach` setup and a brand-new browser page.
- **Tags & skipping** — `Spec.tag("smoke", "checkout")`, `Spec.only`, `Spec.skip("reason")`, `Spec.skipForTag("browser:firefox", "reason")`, and `Spec.skipIf(predicate, "reason")`.
- **Concurrency** — tests run in parallel by default. Pipe a suite through `Spec.sequential` (or `Spec.concurrency(2)`) to limit concurrency inside that suite without blocking unrelated suites from running alongside it.

You can also pass `timeout`, `teardownTimeout`, `retries`, `tags`, `concurrency`, `artifacts`, `skip`, and `only` directly as an options object on `Spec.suite`, `Spec.each`, or `Spec.test`.

## Running across multiple browsers (`Spec.matrix`)

Combine your browser specs with `Spec.merge` and pipe them through `Spec.matrix`. Because Firefox and TinyBrowser communicate over WebSockets, also provide `Socket.layerWebSocketConstructorGlobal`.

```ts
// test/runner.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import * as Socket from "effect/socket/Socket"
import { AppServer, PlayFixture, Runner, Spec } from "kurogo/testing"
import { checkoutSpec } from "./checkout.spec.ts"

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

const browserSuite = Spec.merge([checkoutSpec]).pipe(
  Spec.matrix({ chromium, firefox }, { tagPrefix: "browser" }),
  Spec.provide(appServer)
)

const plan = Runner.plan({
  specs: browserSuite,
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

Key behaviors of `Spec.matrix`:

- **Clean resource isolation by default**: When matrix entries are global- or worker-level fixtures (like `chromium` and `firefox`), branches run one after another—Chromium closes completely before Firefox launches, while `appServer` provided outside `Spec.matrix` starts once and stays running across both. Pass `{ concurrency: "parallel" }` if you want browsers to run at the same time.
- **Preset and override variants too**: `Spec.matrix` also works with attempt/suite presets (like `{ desktop: desktopPlay, mobile: mobilePlay }`, which run in parallel by default) or `Fixture.override` entries (for testing against real vs. stubbed dependencies).
- **Tagging and skipping**: Each branch is tagged `${tagPrefix}:${name}` (e.g., `browser:chromium`, `browser:firefox`), so you can run a single browser with `-t browser:chromium` or skip a browser-specific edge case with `Spec.skipForTag("browser:firefox", "reason")`.

## Failure artifacts and built-in checks

### Capturing screenshots and logs

Set `artifactsDir` and `defaultArtifactPolicy` (`"on-failure"`, `"on-retry"`, `"always"`, or `"off"`) on `Runner.plan`, or override per suite/test with `Spec.artifacts(...)`. When triggered, the runner saves failure screenshots, DOM snapshots, Play diagnostics, and recent app server logs automatically.

### Common mistakes caught automatically

Beyond regular assertion failures and timeouts, the runner checks for several easy-to-miss mistakes:

- **Opt-in zero-assertion enforcement** — pass `{ allowZeroAssertions: false }` on a browser suite or test to fail any test that executes zero tracked `Play`/`Expect`/`Network`/`Dialogs` assertions, and opt specific smoke tests out with `Spec.allowZeroAssertions("reason")`.
- **Forgotten `yield*` is caught** at compile time (returning a `Promise` or a nested `Effect` won't typecheck) and at runtime (building a `play.click(...)` or `play.expect(...)` step without `yield*`ing it fails the test).
- **Leaked background fibers** still running after a test finishes are flagged. Turn this off per suite/test with `Spec.detectLeakedFibers(false)` if needed.
- **No cascading timeouts on startup failures** — if your app server, browser, or `Spec.beforeAll` / `Spec.provideShared` setup fails to start, every test that depends on it is immediately marked **blocked** with the underlying startup error instead of timing out one by one.

## Running from the CLI

Use the `kurogo` CLI (`kurogo init` and `kurogo test`) with `kurogo.config.ts`. Passing positional file or directory paths runs only tests from those files through your full typed plan, while repeating `--filter` or `--tag` matches **any** of the given values (OR) and combining different flags narrows results (AND).

| Flag / Argument         | Short | Purpose                                                                 |
| ----------------------- | ----- | ----------------------------------------------------------------------- |
| `[files...]`            |       | Run only tests from matching spec file path(s) or directory prefix(es)  |
| `--config <path>`       |       | Path to `kurogo.config.ts` (auto-discovered when omitted)               |
| `--filter <pattern>`    | `-f`  | Case-insensitive substring match on `"Suite > Test"`                    |
| `--tag <tag>`           | `-t`  | Run only tests with `<tag>` (e.g. `-t browser:chromium`)                |
| `--workers <n>`         | `-w`  | Number of worker processes (positive integer, default `1`)              |
| `--concurrency <n>`     | `-c`  | Override maximum concurrent tests per worker                            |
| `--bail`                | `-x`  | Stop after the first failing or blocked test                            |
| `--forbid-only`         |       | Fail immediately if any `Spec.only` was left in the code (use in CI)    |
| `--artifacts-dir <dir>` |       | Directory where screenshots, DOM snapshots, and server logs are written |
| `--reporter <name>`     |       | Override reporter (`auto`, `tern`, `terminal`, `json`, or `silent`)     |
| `--list`                |       | List matched tests without starting servers or browsers                 |
| `--json`                |       | Output a structured JSON report to stdout (great for CI and agents)     |
| `--sync` / `--no-sync`  |       | Sync manifests before running (defaults to sync locally, check in CI)   |
| `--check`               |       | Verify manifests and `checkFiles` coverage without running tests        |
| `--sync-only`           |       | Regenerate configured manifests and exit without running tests          |
| `--seed <number>`       |       | Fixed seed for `Spec.prop` property tests                               |
| `--replay <token>`      |       | Replay token printed by a failing `Spec.prop` test                      |
| `--help`                | `-h`  | Print CLI flags and exit                                                |

```sh
# Bootstrap a new project (use --browser firefox or --browser none for unit-only)
pnpm kurogo init

# Preview which tests would run without launching browsers
pnpm kurogo test --list

# Run a single spec file or directory through kurogo.config.ts
pnpm kurogo test test/checkout.spec.ts

# Run checkout and cart tests on Chromium only, stopping at the first failure
pnpm kurogo test -t browser:chromium -f "checkout" -f "cart" --bail

# Run across 4 isolated worker processes with dynamic work stealing
pnpm kurogo test --workers 4

# Verify manifests (and checkFiles coverage) without launching browsers
pnpm kurogo test --check --json

# Typical CI command (fails fast if any manifest is stale or Spec.only is left behind)
CI=true pnpm kurogo test --forbid-only --artifacts-dir .test-artifacts --json
```

### Multi-worker execution (`--workers`)

Pass `--workers <n>` (`-w <n>`) to `kurogo test` or a standalone `Runner.runCli(plan)` script (which requires `NodeServices.layer` for spawning workers)—or set `workers: 4` in `Runner.plan(...)`—to distribute tests across multiple OS worker processes using dynamic work stealing over loopback TCP:

- **Five fixture tiers with strict LIFO teardown**: `Fixture.global`, `Fixture.globalSetup`, `Fixture.globalRpc`, `AppServer.command`, and `AppServer.external` run **once** in the coordinator process and tear down only after every worker exits. `Fixture.worker` (including `PlayFixture.chromium`/`firefox` pools and default `AppServer.inProcess`) runs once per worker process and can read `Fixture.WorkerInfo` (`{ index, count }`). `Spec.provideShared` / `Spec.beforeAll` (`suite` tier) stay atomic on one worker and close immediately when their suite finishes.
- **Cross-worker limits & matrix barriers**: `Fixture` `capacity` limits on global fixtures, `Spec.concurrency(n)`, `Spec.sequential`, and sequential `Spec.matrix` barriers are all coordinated across workers.
- **Crash isolation**: If a worker process crashes mid-test, the coordinator releases its held permits, fails only the active test with exit code and stderr tail, and completes remaining tests on healthy workers.
- **Deterministic imports**: Each worker imports `kurogo.config.ts` and your spec files to construct an identical test plan (verified by fingerprint at handshake), so keep module top-level code deterministic and side-effect-free—put once-per-run work in `Fixture.global` or `Fixture.globalSetup`. When a filtered run has at most one parallel work unit, the runner automatically fast-paths in-process without spawning child workers.

### Typed manifests and `checkFiles`

- **`manifests`** in `Runner.defineConfig(...)` maintains deterministic `specs.gen.ts` files (commit them to git so `tsc`/`tsgo` checks every spec on a fresh clone). Each matched `*.spec.ts` file must default-export a `Spec`; `kurogo test` auto-updates manifests in dev (including when files are added, renamed, or deleted) and fails fast in CI if any manifest is stale.
- **`checkFiles`** in `Runner.defineConfig(...)` offers a zero-codegen guardrail when you prefer hand-written imports: any matching `*.spec.ts` file on disk that is not imported in your `plan` fails pre-run with a `PreRunViolation`.
- **`layer`** in `Runner.defineConfig(...)` lets you provide custom platform services required by your `RunPlan<RPlatform>` (standard `NodeServices` and `Socket.WebSocketConstructor` are provided automatically).

### Standalone scripts and programmatic execution

If you prefer a standalone runner script without `kurogo.config.ts`, pass your plan directly to `Runner.runCli(plan)` and run it with `node test/runner.ts`. To invoke the runner from TypeScript, use `Runner.run(plan, options?)` (returns the final report) or `Runner.stream(plan, options?)` (streams live events). Built-in reporters include `TernReporter.auto()`, `Reporter.terminal`, `Reporter.json`, `Reporter.silent`, and `Reporter.composite(...reporters)`.

## Using it as a regular Effect test runner

You don't need a browser or server to use `kurogo/testing`. You can use it as a standalone test runner for regular Effect unit tests, property tests, and virtual-time tests, mix unit specs and browser specs in the same `Runner.plan({ specs: [mathSpec, browserSuite] })`, or run a `kurogo/testing` plan inside an existing Vitest suite.

### Unit and property tests

```ts
// test/math.spec.ts
import { Effect, Schema } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"

export const mathSpec = Spec.suite("math", [
  Spec.test("adds numbers", () =>
    Effect.gen(function*() {
      const sum = yield* Spec.step("compute sum", Effect.succeed(2 + 2))
      Assert.strictEquals(sum, 4)
    })),

  Spec.testSync("multiplies numbers", () => Assert.strictEquals(2 * 3, 6)),

  Spec.propSync("addition commutes", [Schema.Int, Schema.Int], (a, b) => Assert.strictEquals(a + b, b + a))
])
```

```ts
// test/unit-runner.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { Runner } from "kurogo/testing"
import { mathSpec } from "./math.spec.ts"

const plan = Runner.plan({
  specs: mathSpec
})

NodeRuntime.runMain(
  Runner.runCli(plan).pipe(
    Effect.provide(NodeServices.layer),
    Effect.asVoid
  )
)
```

Use `Spec.test` / `Spec.prop` for Effectful tests and `Spec.testSync` / `Spec.propSync` for synchronous tests (each rejects mismatched return types at compile time). `Spec.prop` and `Spec.propSync` generate inputs from any Effect `Schema` or `Arbitrary`, shrink failing cases automatically (including failures thrown by `effect/testing/Assert`), and print a `--replay` token so you can reproduce the exact same failure.

### Assertions (`effect/testing/Assert`)

Use Effect's built-in `Assert` module (`import { Assert } from "effect/testing"` or `import * as Assert from "effect/testing/Assert"`) for value, `Option`, `Result`, `Cause`, `Exit`, collection, ordering, and error assertions. `kurogo/testing` automatically classifies `Assert.AssertionError` as a structured `AssertionFailure` with call-site metadata and unified diffs in terminal and Tern reporters, and shrinks them inside `Spec.prop`.

### Testing timers with `TestClock`

Provide `Fixture.testClock()` to test `Effect.sleep`, retries, and timeouts instantly without waiting in real time (and `Fixture.testConsole()` if you want to capture `Console` output):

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

TypeScript prevents you from accidentally combining `Fixture.testClock()` with real browsers or servers on the same spec, avoiding the classic bug where browser polling hangs forever on a frozen clock (you can still pass `timerSpec` alongside browser specs in the same `Runner.plan({ specs: [timerSpec, browserSuite] })`). Inside browser tests, use `play.clock` to control browser-side timers (`setTimeout`, `Date.now`). If a hybrid test genuinely needs virtual Effect time alongside a real browser, opt in with `Fixture.bridgeLiveClock(Fixture.testClock())`.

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
