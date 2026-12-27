# Test Runner (`kurogo/testing`)

`kurogo/testing` is Kurogo's built-in Effect test runner for real browser end-to-end suites. Write tests as regular `Effect.gen` programs, attach your app server and browser pool once, and let the runner manage isolated pages, parallel execution, retries, and failure screenshots automatically.

## Quick start

A typical browser setup has two parts: your spec files describing the tests, and a small runner script that attaches your app server and browser pool.

```ts
// test/checkout.spec.ts
import { Effect } from "effect"
import { Locator } from "kurogo"
import { Play, PlayHarness, Spec } from "kurogo/testing"

const checkoutPlay = PlayHarness.open({
  url: "/checkout",
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

export const checkoutSpec = Spec.given("checkout", checkoutPlay, [
  Spec.test("places an order", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      yield* play.click(Locator.role("button", { name: "Place order" }))
      yield* play.expect(Locator.role("status")).toHaveText("Order confirmed")
    }))
])
```

```ts
// test/runner.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { PlayHarness, Runner, ServerHarness, Spec } from "kurogo/testing"
import { checkoutSpec } from "./checkout.spec.ts"

const appServer = ServerHarness.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ }
})

const chromium = PlayHarness.chromium({
  sandbox: !process.env.CI
}).pipe(PlayHarness.withAppServer(appServer))

export const plan = Runner.plan({
  specs: checkoutSpec.pipe(Spec.provide(chromium)),
  artifactsDir: ".test-artifacts"
})

NodeRuntime.runMain(
  Runner.runCli(plan).pipe(
    Effect.provide(NodeServices.layer),
    Effect.asVoid
  )
)
```

Run the suite directly with Node (or `tsx`):

```sh
node test/runner.ts
node test/runner.ts --filter "checkout"
```

Out of the box, this setup:

- Starts Vite on a free port once, waits until it is ready, and stops it when tests finish.
- Shares a Chromium pool across tests while giving each test (and each retry) its own clean, isolated page.
- Automatically resolves relative paths like `"/checkout"` against the running app server.
- Saves screenshots, DOM snapshots, and server logs to `.test-artifacts` whenever a test fails.
- Checks at compile time that every service your tests depend on is actually provided.

## Understanding harnesses

A **harness** is simply an Effect `Layer` with a **lifetime** attached—telling the runner when to create it and when to clean it up.

For basic browser testing, **you don't need to build harnesses yourself**: `ServerHarness.command`, `PlayHarness.chromium`, and `PlayHarness.open` already pick the right lifetimes for you. You only create custom harnesses when your tests need your own reusable setup and cleanup—the things you'd normally put in `beforeAll` / `beforeEach` / `afterEach` / `afterAll` (like creating a test user, seeding a cart, or spinning up a database). Anything created with `Effect.acquireRelease` or a scoped `Layer` is cleaned up automatically when its lifetime ends.

### The four harness lifetimes

- **`Harness.run`** — Runs **once for the whole test run** (or once per matrix branch), and cleans up at the very end.
  Use for expensive shared infrastructure: browser pools (`PlayHarness.chromium`), your app server (`ServerHarness.command`), or a database connection pool.
- **`Harness.suite`** — Like `beforeAll` / `afterAll` for one group of tests. Created **once for that suite**, shared by every test inside it, and cleaned up as soon as the suite finishes.
  Use for setup shared across related tests, like creating a test user (`alice@test.com`) or seeding a shared product catalog.
- **`Harness.attempt`** — Like `beforeEach` / `afterEach`. Created **fresh on every test and every retry**, and cleaned up right after.
  Use for anything that must start completely clean on every try: a browser tab (`PlayHarness.open`), a fresh shopping cart, or a database transaction.
- **`Harness.test`** — Same as `Harness.attempt`, **except it stays alive if the test retries**.
  This is the rare one—only use it when setup belongs to a single test (so parallel tests don't collide) and you intentionally don't want to redo it on a flaky retry, such as a per-test temp download folder or an expensive per-test workspace.

```text
1. Harness.run     starts  (Vite + Chromium start once)
2. Harness.suite   starts  (create user Alice once for the "cart" suite)
   ├─ Test 1:
   │    ├─ Harness.test    starts (temp dir for Test 1)
   │    ├─ Harness.attempt starts (fresh cart + fresh browser tab)
   │    ├─ Test 1 runs -> PASS
   │    ├─ Harness.attempt stops  (delete cart + close tab)
   │    └─ Harness.test    stops  (delete temp dir)
   └─ Test 2 (with retries: 1):
        ├─ Harness.test    starts (temp dir for Test 2)
        ├─ Harness.attempt starts (fresh cart #1 + tab #1)
        ├─ Test 2 runs -> FAIL
        ├─ Harness.attempt stops  (delete dirty cart #1 + close tab #1)
        ├─ Harness.attempt starts (fresh cart #2 + tab #2)   <- rebuilt on retry
        ├─ Test 2 runs -> PASS                               <- Harness.test stayed alive
        ├─ Harness.attempt stops  (delete cart #2 + close tab #2)
        └─ Harness.test    stops  (delete temp dir)
3. Harness.suite   stops   (delete user Alice)
4. Harness.run     stops   (close Chromium + stop Vite)
```

| Constructor       | Created                      | Torn down                  | Common examples                                      |
| ----------------- | ---------------------------- | -------------------------- | ---------------------------------------------------- |
| `Harness.run`     | Once per run / matrix branch | After all tests finish     | Browser pool, app server, database pool              |
| `Harness.suite`   | Once per enclosing suite     | When that suite finishes   | Seeded test user, shared fixture data                |
| `Harness.test`    | Once per test                | After all retries finish   | Per-test temp directory, expensive per-test resource |
| `Harness.attempt` | Fresh on every try and retry | Immediately after each try | Browser `Play` / `Page`, fresh cart, auth session    |

### Writing, combining, and overriding harnesses

Every harness takes a unique string ID as its first argument (like `"app/TestUser"`). The runner uses that ID to share a single instance across specs and to target it with `Harness.override`.

You can wire one harness into another with `Harness.provide` (keeps the upstream dependency internal) or `Harness.provideMerge` (exposes both services to your tests). One rule to keep in mind: **a longer-lived harness cannot depend on a shorter-lived one** (for example, `Harness.attempt` can depend on `Harness.suite` or `Harness.run`, not the reverse). TypeScript catches this at compile time.

```ts
import { Context, Effect, Layer } from "effect"
import { Harness, ServerHarness, Spec } from "kurogo/testing"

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

// Shared across all tests in a suite; deleted automatically when the suite finishes
export const TestUserHarness = Harness.suite(
  "app/TestUser",
  Layer.effect(
    TestUser,
    Effect.gen(function*() {
      const server = yield* ServerHarness.AppServer
      return yield* Effect.acquireRelease(
        apiPost<{ readonly id: string; readonly email: string }>(`${server.url}/test/users`, {
          email: "alice@test.com"
        }),
        (user) => apiDelete(`${server.url}/test/users/${user.id}`)
      )
    })
  )
)

// Fresh cart on every test and every retry; deleted automatically right after
export const TestCartHarness = Harness.attempt(
  "app/TestCart",
  Layer.effect(
    TestCart,
    Effect.gen(function*() {
      const server = yield* ServerHarness.AppServer
      const user = yield* TestUser
      return yield* Effect.acquireRelease(
        apiPost<{ readonly id: string }>(`${server.url}/test/carts`, { userId: user.id }),
        (cart) => apiDelete(`${server.url}/test/carts/${cart.id}`)
      )
    })
  )
)

// Swap any harness deep inside a spec tree with Harness.override + Spec.override
const StubUserOverride = Harness.override(
  TestUserHarness,
  Layer.succeed(TestUser, { id: "usr_stub", email: "stub@test.com" })
)

export const withStubUser = Spec.override(StubUserOverride)
```

### Limiting concurrency and setup timeouts

Any harness accepts optional `buildTimeout`, `teardownTimeout`, and `capacity`:

- `{ _tag: "Slots", permits: 4 }` — allows at most 4 tests using this resource to run at the same time.
- `{ _tag: "Exclusive" }` — allows only 1 test using this resource at a time (useful for shared external accounts or databases).

Tests waiting for a slot do not start their execution timeout until a slot is free, so queued tests never fail with false timeouts.

## App servers (`ServerHarness`)

`ServerHarness` gives you three ways to run or connect to your app. All three provide the same `ServerHarness.AppServer` service (with `url`), so your tests never have to hardcode localhost ports.

```ts
import { NodeHttpServer } from "@effect/platform-node"
import { Layer } from "effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ServerHarness } from "kurogo/testing"
import { createServer } from "node:http"

// 1. Start a CLI dev server (Vite, pnpm dev, Go/Rust binary)
export const ViteApp = ServerHarness.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ },
  buildTimeout: "30 seconds"
})

// 2. Run an Effect HttpServer directly in the test process on a free port
const routes = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"))

export const InProcessApp = ServerHarness.inProcess(
  "app/InProcess",
  HttpRouter.serve(routes).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0 }))
  )
)

// 3. Connect to an already-running server (e.g. staging or Docker)
export const StagingApp = ServerHarness.external("app/Staging", "http://127.0.0.1:3000", {
  healthPath: "/health"
})
```

For `ServerHarness.command`, pick the `ready` check that fits your server:

- `{ _tag: "LogUrl", pattern }` — reads the bound URL from the first regex capture group (best with `--port 0` so runs never clash on ports).
- `{ _tag: "LogMatch", pattern, url }` — waits for a startup log line and uses `url`.
- `{ _tag: "Http", url, expectedStatus?, interval? }` — polls an HTTP endpoint until it responds.
- Pass `reuseExisting: true` (with `Http` or `LogMatch`) if you want local runs to reuse a dev server you already started in another terminal.

If a managed server crashes mid-run, active tests fail immediately with the crash details, and recent server logs are automatically saved alongside failure artifacts.

## Browser pages, `Play` presets, and `Workbench` (`PlayHarness`)

### Reusable `Play` presets

Use `PlayHarness.open(...)` to define common page defaults once (viewport, `failOnPageError: true`, headers, cookies, or routes), then call `.extend(...)` for individual pages or flows. Extending merges options together—including headers, routes, `hold`, `cookies`, `initScript`, and `onFailure` hooks—and still opens a single fresh page per attempt.

```ts
import { Effect, Schema } from "effect"
import { Locator } from "kurogo"
import { Network, Play, PlayHarness, Spec } from "kurogo/testing"

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders",
  body: Schema.Struct({ quantity: Schema.Int }),
  response: Schema.Struct({ orderId: Schema.String })
})

const BasePlay = PlayHarness.open({
  failOnPageError: true,
  viewport: { width: 1280, height: 800 }
})

const CheckoutPlay = BasePlay.extend({
  url: "/checkout",
  hold: [CreateOrder]
})

export const checkoutSpec = Spec.given("checkout flow", CheckoutPlay, [
  Spec.test("submits an order", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      yield* play.click(Locator.role("button", { name: "Place order" }))
      const req = yield* play.network.expectExact(CreateOrder)
      yield* play.network.fulfillJson(req, { orderId: "ord_123" })
      yield* play.expect(Locator.role("status")).toHaveText("Order ord_123 confirmed")
    }))
])
```

If a test needs a raw `Page` instead of `Play`, use `PlayHarness.page(contextOptions?)` and `yield* Page.Page`.

### Browser pools and `Workbench`

- **`PlayHarness.chromium(options?)`**, **`PlayHarness.firefox(options?)`**, and **`PlayHarness.tinyBrowser(options?)`** create run-level browser pools. Set `max` and `maxPagesPerBrowser` to control parallelism; the runner automatically limits concurrent tests to match your pool capacity. On Linux CI containers, pass `sandbox: !process.env.CI` for Chromium and TinyBrowser.
- **`PlayHarness.withAppServer(server)`** attaches your `ServerHarness` to a browser pool so relative URLs (like `"/checkout"`) work automatically. Or provide `appServer` outside your specs with `Spec.provide(appServer)` so `PlayHarness.open` _and_ your custom harnesses can both read `ServerHarness.AppServer` while sharing a single server across browsers.
- **`PlayHarness.workbenchFromServer(server)`** (or `PlayHarness.workbenchUrl(url)`) provides `Workbench.Workbench` for `effect/ui` component tests, and **`PlayHarness.workbench(caseOrName, options?)`** opens an individual case as a fresh `Play` per attempt.

## Organizing tests and shared setup (`Spec`)

### Grouping tests and local fixtures

Use `Spec.suite` to group tests under a name, `Spec.merge` to combine specs without adding a name level, and `Spec.given` to attach setup to a branch of tests.

You can pass a reusable harness (like `CheckoutPlay`), a tuple of harnesses (`[TestUserHarness, TestCartHarness, CheckoutPlay]`), or an inline `Effect` for local setup that is only needed in one file. With the callback form `(Fixture) => [...]`, you get a typed fixture handle you can `yield*` inside child tests without defining a separate service tag.

```ts
import { Effect } from "effect"
import { Assert, Spec } from "kurogo/testing"

export const accountSpec = Spec.given(
  "with a seeded admin account",
  {
    tier: "suite",
    acquire: Effect.succeed({ id: "acc_1", role: "admin" as const })
  },
  (Account) => [
    Spec.given(
      "with a fresh session",
      Effect.gen(function*() {
        const account = yield* Account
        return { token: `tok_${account.id}` }
      }),
      (Session) => [
        Spec.test("creates a session for the account", () =>
          Effect.gen(function*() {
            const account = yield* Account
            const session = yield* Session
            yield* Assert.strictEqual(session.token, `tok_${account.id}`)
          }))
      ]
    )
  ]
)
```

If your inline setup only performs a side effect (for example registering a dialog handler on `Play.Play`) and doesn't return a value, pass a children array `[...]` instead of a callback.

### Data-driven tests, steps, and test options

- **`Spec.each(name, rows, build)`** — expands a record of test cases into named child tests.
- **`Spec.step(label, effect)`** — labels a logical group of actions inside a test body so failures show exactly which step failed.
- **Timeouts & retries** — pipe any test or suite through `Spec.timeout("20 seconds")`, `Spec.teardownTimeout("10 seconds")`, or `Spec.retry(2)` (or a `Schedule`). Test timeouts only count the test body itself—waiting for a browser slot and running teardown cleanup don't eat into it. Each retry gets fresh `Harness.attempt` resources (including a brand-new browser page).
- **Tags & skipping** — `Spec.tag("smoke", "checkout")`, `Spec.only`, `Spec.skip("reason")`, `Spec.skipForTag("browser:firefox", "reason")`, and `Spec.skipIf(predicate, "reason")`.
- **Concurrency** — tests run in parallel by default. Pipe a suite through `Spec.sequential` (or `Spec.concurrency(2)`) to limit concurrency inside that suite without blocking unrelated suites from running alongside it.

You can also pass `timeout`, `teardownTimeout`, `retries`, `tags`, `concurrency`, `artifacts`, `skip`, and `only` directly as an options object on `Spec.suite`, `Spec.given`, `Spec.each`, or `Spec.test`.

## Running across multiple browsers (`Spec.matrix`)

Combine your browser specs with `Spec.merge` and pipe them through `Spec.matrix`. Because Firefox and TinyBrowser communicate over WebSockets, also provide `Socket.layerWebSocketConstructorGlobal`.

```ts
// test/runner.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import * as Socket from "effect/socket/Socket"
import { PlayHarness, Runner, ServerHarness, Spec } from "kurogo/testing"
import { checkoutSpec } from "./checkout.spec.ts"

const appServer = ServerHarness.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ }
})

const chromium = PlayHarness.chromium({
  sandbox: !process.env.CI,
  max: 2,
  maxPagesPerBrowser: 4
})

const firefox = PlayHarness.firefox({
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

- **Clean resource isolation by default**: When matrix entries are `Harness.run` resources (like `chromium` and `firefox`), branches run one after another—Chromium closes completely before Firefox launches, while `appServer` provided outside `Spec.matrix` starts once and stays running across both. Pass `{ concurrency: "parallel" }` if you want browsers to run at the same time.
- **Fixture variants too**: `Spec.matrix` also works with `Harness.attempt` / `Harness.suite` presets (like `{ desktop: desktopPlay, mobile: mobilePlay }`, which run in parallel by default) or `Harness.override` entries (for testing against real vs. stubbed dependencies).
- **Tagging and skipping**: Each branch is tagged `${tagPrefix}:${name}` (e.g., `browser:chromium`, `browser:firefox`), so you can run a single browser with `-t browser:chromium` or skip a browser-specific edge case with `Spec.skipForTag("browser:firefox", "reason")`.

## Failure artifacts and built-in checks

### Capturing screenshots and logs

Set `artifactsDir` and `defaultArtifactPolicy` (`"on-failure"`, `"on-retry"`, `"always"`, or `"off"`) on `Runner.plan`, or override per suite/test with `Spec.artifacts(...)`. When triggered, the runner saves failure screenshots, DOM snapshots, Play diagnostics, and recent app server logs automatically.

### Common mistakes caught automatically

Beyond regular assertion failures and timeouts, the runner checks for several easy-to-miss mistakes:

- **Tests with zero assertions fail** so an empty test never passes silently. If a test intentionally verifies only that an action completes without error, opt out with `Spec.allowZeroAssertions("reason")` or `Assert.witnessed("reason")`.
- **Forgotten `yield*` is caught** at compile time (returning a `Promise` or a nested `Effect` won't typecheck) and at runtime (building a `play.click(...)` or `play.expect(...)` step without `yield*`ing it fails the test).
- **Leaked background fibers** still running after a test finishes are flagged. Turn this off per suite/test with `Spec.detectLeakedFibers(false)` if needed.
- **No cascading timeouts on startup failures** — if your app server or browser fails to start, every test that depends on it is immediately marked **blocked** with the underlying startup error instead of timing out one by one.

## Running from the CLI

`Runner.runCli(plan)` parses standard flags from `process.argv` and exits with code `1` on any failure. Repeating `--filter` or `--tag` matches **any** of the given values (OR), while combining different flags narrows results (AND).

| Flag                    | Short | Purpose                                                                 |
| ----------------------- | ----- | ----------------------------------------------------------------------- |
| `--filter <pattern>`    | `-f`  | Case-insensitive substring match on `"Suite > Test"`                    |
| `--tag <tag>`           | `-t`  | Run only tests with `<tag>` (e.g. `-t browser:chromium`)                |
| `--concurrency <n>`     | `-c`  | Override maximum concurrent tests                                       |
| `--bail`                | `-x`  | Stop after the first failing or blocked test                            |
| `--forbid-only`         |       | Fail immediately if any `Spec.only` was left in the code (use in CI)    |
| `--artifacts-dir <dir>` |       | Directory where screenshots, DOM snapshots, and server logs are written |
| `--list`                |       | List matched tests without starting servers or browsers                 |
| `--json`                |       | Output a structured JSON report to stdout (great for CI and agents)     |
| `--seed <number>`       |       | Fixed seed for `Spec.prop` property tests                               |
| `--replay <token>`      |       | Replay token printed by a failing `Spec.prop` test                      |
| `--help`                | `-h`  | Print CLI flags and exit                                                |

```sh
# Preview which tests would run without launching browsers
node test/runner.ts --list

# Run checkout and cart tests on Chromium only, stopping at the first failure
node test/runner.ts -t browser:chromium -f "checkout" -f "cart" --bail

# Typical CI command
CI=true node test/runner.ts --forbid-only --artifacts-dir .test-artifacts --json
```

If you want to invoke the runner from TypeScript instead of the CLI, use `Runner.run(plan, options?)` (returns the final report) or `Runner.stream(plan, options?)` (streams live events). Built-in reporters include `Reporter.terminal`, `Reporter.json`, `Reporter.silent`, and `Reporter.composite(...reporters)`.

## Using it as a regular Effect test runner

You don't need a browser or server to use `kurogo/testing`. You can use it as a standalone test runner for regular Effect unit tests, property tests, and virtual-time tests, mix unit specs and browser specs in the same `Runner.plan({ specs: [mathSpec, browserSuite] })`, or run a `kurogo/testing` plan inside an existing Vitest suite.

### Unit and property tests

```ts
// test/math.spec.ts
import { Effect, Schema } from "effect"
import { Assert, Spec } from "kurogo/testing"

export const mathSpec = Spec.suite("math", [
  Spec.test("adds numbers", () =>
    Effect.gen(function*() {
      const sum = yield* Spec.step("compute sum", Effect.succeed(2 + 2))
      yield* Assert.strictEqual(sum, 4)
    })),

  Spec.prop("addition commutes", [Schema.Int, Schema.Int], (a, b) => Assert.strictEqual(a + b, b + a))
])
```

```ts
// test/unit-runner.ts
import { NodeRuntime } from "@effect/platform-node"
import { Effect } from "effect"
import { Runner } from "kurogo/testing"
import { mathSpec } from "./math.spec.ts"

const plan = Runner.plan({
  specs: mathSpec
})

NodeRuntime.runMain(
  Runner.runCli(plan).pipe(Effect.asVoid)
)
```

`Spec.prop` generates inputs from any Effect `Schema` or `Arbitrary`, shrinks failing cases automatically, and prints a `--replay` token so you can reproduce the exact same failure.

### Assertions (`Assert`)

Every helper in `Assert` returns an `Effect` that you `yield*` inside your test, with full type checking and readable diffs on failure:

| Category    | Functions                                                                           |
| ----------- | ----------------------------------------------------------------------------------- |
| Equality    | `strictEqual`, `equal`, `notEqual`                                                  |
| Schema      | `schemaEqual`, `decodes`                                                            |
| Guards      | `isTrue`, `isFalse`, `isDefined`, `isUndefined`, `isNull`, `isNotNull`, `satisfies` |
| Option      | `isSome`, `isNone`                                                                  |
| Comparisons | `gt`, `gte`, `lt`, `lte`, `includes`, `matches`                                     |
| Effect/Exit | `succeeds`, `fails`, `failsWithTag`, `effectFails`, `effectFailsWithTag`, `dies`    |
| Combinators | `all` (collects every failure), `witnessed` (marks non-empty check), `fail`         |

### Testing timers with `TestClock`

Provide `Harness.testClock()` to test `Effect.sleep`, retries, and timeouts instantly without waiting in real time (and `Harness.testConsole()` if you want to capture `Console` output):

```ts
import { Clock, Duration, Effect, Fiber } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Assert, Harness, Spec } from "kurogo/testing"

export const timerSpec = Spec.test("advances virtual time without waiting", () =>
  Effect.gen(function*() {
    const start = yield* Clock.currentTimeMillis
    const waiter = yield* Effect.sleep("5 seconds").pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.forkChild
    )
    yield* TestClock.adjust("5 seconds")
    const end = yield* Fiber.join(waiter)
    yield* Assert.strictEqual(end - start, Duration.toMillis("5 seconds"))
  })).pipe(Spec.provide(Harness.testClock()))
```

TypeScript prevents you from accidentally combining `Harness.testClock()` with real browsers or servers on the same spec, avoiding the classic bug where browser polling hangs forever on a frozen clock (you can still pass `timerSpec` alongside browser specs in the same `Runner.plan({ specs: [timerSpec, browserSuite] })`). Inside browser tests, use `play.clock` to control browser-side timers (`setTimeout`, `Date.now`). If a hybrid test genuinely needs virtual Effect time alongside a real browser, opt in with `Harness.bridgeLiveClock(Harness.testClock())`.

### Providing plain `Layer`s inline

If you want to pass a plain Effect `Layer` directly to a spec without defining a reusable `Harness`, use `Spec.provideAttempt(layer)`, `Spec.provideTest(layer)`, `Spec.provideSuite(layer)`, or `Spec.provideRun(id, layer)`.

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
