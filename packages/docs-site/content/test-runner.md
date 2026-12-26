# Effect-Native Test Runner (`kurogo/testing`)

`kurogo/testing` is an Effect v4-native test runner designed for both fast unit/property tests and real browser end-to-end suites. Tests are plain `Effect.gen` programs assembled into an explicit, statically checked manifest (`Runner.plan`) with four-tier monotonic `Layer` lifecycles, compile-time clock isolation, structured `Schema`-backed telemetry, and built-in runtime invariants.

`kurogo/testing` ships alongside Vitest: run manifests directly with `node` / `tsx`, stream live events programmatically, or bridge a `RunPlan` into an existing Vitest suite.

## Quick start

Write specs using `Spec` and `Assert`, assemble them into an explicit manifest with `Runner.plan`, and execute it with `Runner.runCli`:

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
// test/runner.ts
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { Runner } from "kurogo/testing"
import { mathSpec } from "./math.spec.ts"

export const plan = Runner.plan({
  specs: [mathSpec],
  defaultTimeout: "15 seconds",
  defaultTeardownTimeout: "10 seconds"
})

NodeRuntime.runMain(
  Runner.runCli(plan).pipe(
    Effect.provide(NodeServices.layer),
    Effect.asVoid
  )
)
```

Run the manifest directly:

```sh
node test/runner.ts
node test/runner.ts --filter "adds" --json
```

## Four-tier monotonic harnesses

Every piece of test infrastructure is declared as a typed `Harness` at one of four lifecycle tiers, each backed by its own Effect `Scope` and single-flight cache with LIFO teardown:

| Tier        | Constructor       | Built                        | Torn down                  | Typical resources                                |
| ----------- | ----------------- | ---------------------------- | -------------------------- | ------------------------------------------------ |
| `"run"`     | `Harness.run`     | Once per run / profile       | After all tests finish     | `BrowserPool`, `AppServer`, `Workbench`, DB pool |
| `"suite"`   | `Harness.suite`   | Once per enclosing subtree   | When that subtree finishes | Seeded tenant, shared fixture account            |
| `"test"`    | `Harness.test`    | Once per logical test        | After all retries finish   | Per-test scratch directory, test-scoped state    |
| `"attempt"` | `Harness.attempt` | Fresh on every try and retry | Immediately after attempt  | `Play`, `Page`, `TestClock`, DB transaction      |

Compose harnesses with `Harness.provide` (keeps upstream hidden) or `Harness.provideMerge` (exposes both sets of services). TypeScript enforces tier monotonicity (`run` ≺ `suite` ≺ `test` ≺ `attempt`): wiring a shorter-lived upstream into a longer-lived downstream fails at compile time.

```ts
import { Context, Effect, Layer } from "effect"
import { Harness } from "kurogo/testing"

class Database extends Context.Service<Database, {
  readonly query: (sql: string) => Effect.Effect<ReadonlyArray<string>>
}>()("app/Database") {}

class RequestTx extends Context.Service<RequestTx, {
  readonly db: Database["Service"]
}>()("app/RequestTx") {}

const DbHarness = Harness.run(
  "app/Database",
  Layer.succeed(Database, { query: () => Effect.succeed(["row-1"]) }),
  {
    capacity: { _tag: "Slots", permits: 4 },
    buildTimeout: "30 seconds",
    teardownTimeout: "15 seconds"
  }
)

const TxHarness = Harness.attempt(
  "app/RequestTx",
  Layer.effect(RequestTx, Effect.map(Database, (db) => ({ db })))
).pipe(Harness.provide(DbHarness))

// Typed replacement for a Runner.profile
const FakeDbOverride = Harness.override(
  DbHarness,
  Layer.succeed(Database, { query: () => Effect.succeed(["fake-row"]) })
)
```

### Resource capacity scheduling and build timeouts

Attach `capacity` (`{ _tag: "Unbounded" }`, `{ _tag: "Slots", permits: N }`, or `{ _tag: "Exclusive" }`) to any `Harness`. The scheduler acquires all required permits **before** the test's execution timeout starts, so queued tests never time out waiting for a browser tab or exclusive database lock.

Any harness may declare explicit `buildTimeout` and `teardownTimeout` budgets. For `"attempt"` and `"test"` harnesses that omit `buildTimeout`, the runner automatically falls back to the test's effective `timeout` budget so a stalled setup cannot hang indefinitely.

## Authoring specs and branching preconditions

`Spec` separates tree structure (`suite`, `given`, `each`, `provide`, `matrix`, aspects) from test execution (standard `Effect.gen` bodies). Every `Spec<R, C>` tracks its unsatisfied Effect services `R` and clock mode `C` statically.

### Strict test bodies

`Spec.test` and `Spec.prop` enforce `TestBodyGuard` at compile time: test callbacks must return `Effect<void, E, R>` (`Scope.Scope` is supplied automatically per attempt). Async functions (`Promise`), `any`, non-`void` values, and nested `Effect<Effect<...>>` (forgotten `yield*`) are rejected at compile time.

### Branching `Spec.given` trees and lexical fixtures

`Spec.given` scopes preconditions top-down across a subtree. Pass a `Harness` (or a non-empty tuple of harnesses applied outer-to-inner under one suite label), an inline `Effect` (default `"attempt"` tier), or a `FixtureOptions` object (`{ tier?, acquire, clock?, capacity?, buildTimeout?, teardownTimeout? }`):

- **Callback form `(Fixture) => children`** — yields a lexically scoped `Spec.Fixture<A, T>` handle (`yield* Fixture` inside descendant tests or nested `acquire` effects) with compile-time tier monotonicity (`suite` fixtures cannot depend on outer `attempt` fixtures) and zero cross-subtree token collisions.
- **Children array form `[...]`** — runs `acquire` for its scoped side effects (or provides a `Harness` / harness tuple) without allocating a token.

```ts
import { Effect } from "effect"
import { Assert, Spec } from "kurogo/testing"

export const authSpec = Spec.given(
  "with seeded account",
  {
    tier: "suite",
    acquire: Effect.succeed({ id: "acc_1", role: "admin" as const })
  },
  (Account) => [
    Spec.given("with audit log", Effect.log("attempt started"), [
      Spec.given(
        "with active session",
        Effect.gen(function*() {
          const account = yield* Account
          return { token: `tok_${account.id}` }
        }),
        (Session) => [
          Spec.test("derives session token from account", () =>
            Effect.gen(function*() {
              const account = yield* Account
              const session = yield* Session
              yield* Assert.strictEqual(session.token, `tok_${account.id}`)
            }))
        ]
      )
    ])
  ]
)
```

For reusable fixtures shared across multiple files, declare a `Harness` (`Harness.run`, `Harness.suite`, `Harness.test`, `Harness.attempt`) and pass it—or a tuple `[AppServer, CheckoutPlay]`—to `Spec.given`. Harness tuples enforce compile-time tier monotonicity: a shorter-lived outer harness cannot satisfy a service required by a longer-lived inner harness (whether adjacent or non-adjacent), while independent mixed-tier harnesses in the same tuple are allowed.

### Tables, property tests, steps, and aspects

- **`Spec.each(name, rows, build, options?)`** — expands a keyed record of test cases while preserving `R` and clock inference.
- **`Spec.prop(name, inputs, body, options?)`** — runs Effect v4 `Arbitrary.checkEffect` over any tuple of `Schema` or `Arbitrary` inputs, with deterministic `--seed`, shrinking, and `--replay` tokens on failure.
- **`Spec.step(label, effect)`** (data-first or data-last) — groups sections of a test body into hierarchical `StepNode`s streamed to reporters and safe under concurrent fibers (`Effect.all`, `Effect.raceFirst`).
- **Inline layer shorthands** — `Spec.provide(harness)` for reusable harnesses, or `Spec.provideAttempt`, `Spec.provideTest`, `Spec.provideSuite`, and `Spec.provideRun(id, layer, options?)` for inline `Layer`s. All four inline helpers accept optional `{ clock?, buildTimeout?, teardownTimeout? }` (plus `label?` on `provideAttempt`/`provideTest`/`provideSuite`); `"attempt"` and `"test"` layers without an explicit `buildTimeout` fall back to the test's effective `timeout`.
- **Boundary check** — `Spec.runnable(spec)` asserts `R = never` at any module boundary.
- **Aspects** — pipe any `Spec` through `Spec.timeout`, `Spec.teardownTimeout`, `Spec.retry(count | schedule)`, `Spec.tag(...tags)` (dual: `Spec.tag(spec, ...tags)` or `spec.pipe(Spec.tag(...tags))`), `Spec.only`, `Spec.skip(reason)`, `Spec.skipForTag(tag, reason)`, `Spec.skipIf(predicate, reason)`, `Spec.sequential`, `Spec.concurrency(limit)`, `Spec.artifacts(policy)`, `Spec.allowZeroAssertions(reason)`, or `Spec.detectLeakedFibers(enabled)`.

### `SuiteOptions` and subtree concurrency

`Spec.suite`, `Spec.given`, and `Spec.each` accept an optional `SuiteOptions` object supporting `timeout`, `teardownTimeout`, `retries`, `retrySchedule`, `tags`, `concurrency`, `artifacts`, `allowZeroAssertions`, `allowZeroAssertionsReason`, `detectLeakedFibers`, `skip`, and `only`.

Both `Spec.sequential` and `SuiteOptions { concurrency: "sequential" }` attach a per-subtree semaphore (`limit: 1`) rather than a global serial barrier: tests inside that subtree run strictly one at a time, while **independent sequential suites can overlap concurrently** up to the profile/run concurrency limit. Pass `concurrency: "inherit"` (the default) to preserve any enclosing suite's concurrency binding without adding a new limit, or pass a positive integer `N` to bound that subtree to `N` concurrent tests.

Test timeouts (`Spec.timeout`) measure only the test body on the runner's live clock. Teardown finalizers always run uninterruptibly under `Spec.teardownTimeout`, and retries cleanly tear down and rebuild every `"attempt"`-tier harness (`Play`, `TestClock`, and `"attempt"`-tier `Spec.given` fixtures) between attempts.

## Compile-time clock isolation

Every harness and spec tracks a `ClockMode`: `"any"`, `"live"`, or `"virtual"`.

- `Harness.testClock()` is `"virtual"` (deterministic Effect `TestClock` scoped per attempt).
- Browser pools (`PlayHarness.*`) and servers (`ServerHarness.*`) are `"live"`.
- Composing `"virtual"` and `"live"` harnesses or specs fails at compile time with `ClockModeConflict`, preventing the classic bug where real browser polling hangs on `TestClock`.

```ts
import { Clock, Duration, Effect, Fiber } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { Assert, Harness, Spec } from "kurogo/testing"

export const timerSpec = Spec.test("advances virtual time deterministically", () =>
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

Inside live browser tests, use `play.clock` (`BrowserClock`) to control browser-side timers (`setTimeout`, `Date.now`) without touching Effect's live clock. When a hybrid test genuinely needs virtual Effect time alongside a live harness (for example, an in-process server with virtual Effect clocks driven by a real browser), opt in explicitly with `Harness.bridgeLiveClock(Harness.testClock())`.

## Managed application servers

`ServerHarness` provides three constructors that all expose the same `ServerHarness.AppServer` service (`url`, `recentLogs`, `awaitCrash`), so browser specs never hardcode URLs or ports:

```ts
import { NodeHttpServer } from "@effect/platform-node"
import { Layer } from "effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ServerHarness } from "kurogo/testing"
import { createServer } from "node:http"

// 1. In-process Effect HttpServer on an OS-assigned ephemeral port
const appRouter = HttpRouter.empty.pipe(
  HttpRouter.get("/health", HttpServerResponse.text("ok"))
)

export const InProcessApp = ServerHarness.inProcess(
  "app/InProcess",
  HttpRouter.serve(appRouter).pipe(
    Layer.provide(NodeHttpServer.layer(createServer, { port: 0 }))
  )
)

// 2. Spawned external CLI server (Vite, pnpm dev, Go/Rust binary)
export const ViteApp = ServerHarness.command("app/Vite", {
  command: "pnpm",
  args: ["vite", "--port", "0"],
  ready: { _tag: "LogUrl", pattern: /Local:\s+(https?:\/\/\S+)/ },
  buildTimeout: "30 seconds",
  teardownTimeout: "10 seconds"
})

// 3. Already-running server with one-time build health check
export const StagingApp = ServerHarness.external("app/Staging", "http://127.0.0.1:3000", {
  healthPath: "/health"
})
```

Key behaviors:

- **Readiness probes (`ServerHarness.command`)**:
  - `{ _tag: "LogUrl", pattern }` — captures the dynamically bound URL from capture group 1 (ideal with `--port 0`).
  - `{ _tag: "LogMatch", pattern, url }` — waits for a readiness log line and exposes `url`.
  - `{ _tag: "Http", url, expectedStatus?, interval? }` — polls an HTTP endpoint until ready.
  - Set `reuseExisting: true` with `Http` or `LogMatch` to reuse a locally running dev server without spawning or stopping it.
- **Crash racing & log capture**: The runner drains stdout/stderr continuously into a bounded ring buffer, races `AppServer.awaitCrash` against active tests (reporting `HarnessCrashed` immediately if the server dies mid-run), and attaches recent server logs as failure artifacts automatically.

## Browser, `Play`, and `Workbench` harnesses

`PlayHarness` integrates `kurogo/browsers` and `kurogo/testing` directly into the four-tier lifecycle:

### Composable `PlayPreset`s

`PlayHarness.open(options?)` creates an `"attempt"`-tier `PlayPreset` providing `Play.Play`. Calling `.extend(...)` composes preconditions into a single isolated browser page checkout per attempt with the following guarantees:

- **Deep-merged headers and collections** — `extraHeaders` on both `options` and `context` are deep-merged (case-insensitive overrides preserving `Redacted<string>`), alongside merged `hold`, deduplicated `record`, `routes`, `cookies`, `onFailure` hooks, and `context` options.
- **Ordered `initScript` accumulation** — multiple `initScript` definitions across base and `.extend(...)` calls are accumulated and registered in declaration order before navigating.
- **`waitUntil` preservation** — extending a preset with `{ url }` or `{ html }` preserves the base preset's `waitUntil` setting unless explicitly overridden.
- **Automatic `AppServer` base URL** — if an `AppServer` is in scope and `context.baseUrl` is not set, `AppServer.url` is wired in automatically.
- **Non-adjacent `context` warning** — if a nested, non-adjacent `PlayPreset` supplies `context` options while a `Play` is already open in scope, those `context` options cannot modify the existing browser context and the runner logs a warning (`Effect.logWarning`); combine adjacent presets with `.extend()` or place `context` options on the outermost `PlayPreset`.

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

Use `PlayHarness.page(contextOptions?)` when a test needs a raw scoped `Page.Page` instead of a `Play` cursor.

### Browser pool harnesses and `Workbench`

- `PlayHarness.chromium(options?)`, `PlayHarness.firefox(options?)`, and `PlayHarness.tinyBrowser(options?)` build `"run"`-tier `BrowserPool` harnesses with automatically derived `ResourceCapacity` permits (`max * maxPagesPerBrowser`).
- `PlayHarness.withAppServer(pool, server)` attaches `AppServer.url` as `defaultContext.baseUrl` on a pool harness.
- `PlayHarness.workbenchFromServer(server)` (or `PlayHarness.workbenchUrl(url)`) provides `Workbench.Workbench` while leaving `BrowserPool` open for cross-browser profiles, and `PlayHarness.workbench(caseOrName, options?)` opens an `effect/ui` `Case` as an `"attempt"`-tier `Play.Play`.

### Cross-browser matrices and profiles

Run specs across multiple browsers either per-spec with `Spec.matrix` or across an entire manifest with `Runner.profile`:

```ts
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

const chromiumPool = PlayHarness.chromium({
  args: process.env.CI ? ["--no-sandbox"] : [],
  max: 2,
  maxPagesPerBrowser: 4
})

const firefoxPool = PlayHarness.firefox({
  max: 2,
  maxPagesPerBrowser: 4
})

const plan = Runner.plan({
  specs: [checkoutSpec.pipe(Spec.provide(appServer))],
  profiles: [
    Runner.profile("chromium", { harness: chromiumPool, tags: ["browser:chromium"] }),
    Runner.profile("firefox", { harness: firefoxPool, tags: ["browser:firefox"] })
  ],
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

`Runner.plan` verifies at compile time that **every** profile satisfies all remaining service requirements `R` and clock constraints `C` of every spec in `specs`, and surfaces the union of required platform layers (`NodeServices`, `Socket.layerWebSocketConstructorGlobal`, etc.) as `RunPlan<RPlatform>`.

## Strictly typed assertions

Every helper in `Assert` returns an `Effect` failing with a structured `Assert.AssertionFailure` (never throwing synchronously), pins stack traces to the assertion call site, anchors expected types with `Types.NoInfer`, preserves fiber interruption, and increments the runner's assertion counter.

| Category    | Functions                                                                           |
| ----------- | ----------------------------------------------------------------------------------- |
| Equality    | `strictEqual`, `equal`, `notEqual`                                                  |
| Schema      | `schemaEqual`, `decodes`                                                            |
| Guards      | `isTrue`, `isFalse`, `isDefined`, `isUndefined`, `isNull`, `isNotNull`, `satisfies` |
| Option      | `isSome`, `isNone`                                                                  |
| Comparisons | `gt`, `gte`, `lt`, `lte`, `includes`, `matches`                                     |
| Effect/Exit | `succeeds`, `fails`, `failsWithTag`, `effectFails`, `effectFailsWithTag`, `dies`    |
| Combinators | `all` (collects all failures), `witnessed` (auditable non-vacuity marker), `fail`   |

`Assert.failsWithTag` and `Assert.effectFailsWithTag` validate the literal `_tag` against `Types.Tags<E>` in both data-first and data-last (`Effect.pipe`) styles and narrow the returned error type.

## Runtime invariants, failures, and artifacts

When a test body finishes without error, the runner verifies five runtime invariants:

| Invariant reason         | Triggered when                                                                                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VacuousTest`            | A test ran zero assertions (`Assert.*`, `Expect.*`, or `play.expect`). Opt out with `Assert.witnessed(reason)` or `Spec.allowZeroAssertions(reason)`. |
| `UnawaitedOperation`     | A `Play` step effect was constructed but never yielded/executed before the test exited.                                                               |
| `LeakedFiber`            | Detached fibers forked during the attempt are still alive after attempt scope teardown. Configure with `Spec.detectLeakedFibers(false)`.              |
| `ClockDeadlock`          | Under a strict virtual `TestClock`, all test fibers are suspended on future sleeps that nobody advances.                                              |
| `LiveWaitInVirtualClock` | A test running under a strict virtual `TestClock` blocked on an external live wait.                                                                   |

### Structured failure taxonomy and artifacts

Every failure is classified into a disjoint `Reporter.TestFailure` union:
`PreRunViolation`, `HarnessBuildFailure`, `BlockedByHarness`, `HarnessCrashed`, `AssertionFailure`, `PlayStepFailure`, `PropertyFalsified`, `UnexpectedDomainError`, `DefectFailure`, `TimeoutFailure`, `InvariantViolation`, and `TeardownFailure`.

When a `"run"` or `"suite"` harness fails to build, every downstream test depending on it is reported as `blocked` (`BlockedByHarness`) instead of cascading N identical timeouts.

Control diagnostic artifact capture (failure screenshots, DOM snapshots, Play step transcripts, and `AppServer` logs) via `ArtifactPolicy` (`"off" | "on-failure" | "on-retry" | "always"`) on `Runner.plan({ defaultArtifactPolicy, artifactsDir })`, `SuiteOptions`, `TestOptions`, or `Spec.artifacts(...)`.

## CLI, programmatic execution, and Vitest bridge

### CLI flags

`Runner.runCli(plan)` parses `process.argv.slice(2)` via `Runner.parseArgs` and sets `process.exitCode = 1` when any test fails, is blocked, or triggers pre-run/teardown failures. Unknown or malformed flags fail fast as `PreRunViolation`.

`--filter`/`-f`, `--tag`/`-t`, and `--profile`/`-p` may be passed multiple times; repeated occurrences of the same flag combine with **OR** semantics (while distinct flags combine with **AND**).

| Flag                    | Short | Purpose                                                                                             |
| ----------------------- | ----- | --------------------------------------------------------------------------------------------------- |
| `--filter <pattern>`    | `-f`  | Case-insensitive substring filter on `"<profile> <Suite > Test>"` (repeatable, OR semantics)        |
| `--tag <tag>`           | `-t`  | Run only tests carrying `<tag>` (repeatable, OR semantics)                                          |
| `--profile <name>`      | `-p`  | Run only the named `Runner.profile` (repeatable, OR semantics)                                      |
| `--seed <number>`       |       | Deterministic seed forwarded to `Spec.prop` property tests                                          |
| `--replay <token>`      |       | Replay token from a previous `PropertyFalsified` failure, forwarded to `Spec.prop`                  |
| `--forbid-only`         |       | Reject plans containing `Spec.only` before building any harnesses (CI)                              |
| `--bail`                | `-x`  | Stop scheduling new tests after the first failed or blocked test (interrupts siblings & later runs) |
| `--list`                |       | Dry-run: list matched tests without building harnesses or executing tests                           |
| `--json`                |       | Emit `Schema`-encoded `Reporter.RunReport` (or `Runner.ListReport` with `--list`) JSON to stdout    |
| `--artifacts-dir <dir>` |       | Directory where screenshots, DOM snapshots, and server logs are written                             |
| `--concurrency <n>`     | `-c`  | Override maximum concurrent tests per profile (positive integer)                                    |
| `--help`                | `-h`  | Print CLI usage help and exit without building harnesses or running tests                           |

```sh
# Dry-run inventory as terminal text or Schema-encoded ListReport JSON
node test/runner.ts --list
node test/runner.ts --list --json -t unit -t smoke

# Repeat --filter / --tag / --profile with OR semantics and fail fast on first failure
node test/runner.ts -p chromium -p firefox -f "checkout" -f "cart" --bail

# Replay a previous Spec.prop counterexample or print CLI help
node test/runner.ts --replay "<token>"
node test/runner.ts --help
```

### Reporters, listing, and programmatic API

- `Reporter.terminal` — live human-readable progress (including `"run"`/`"suite"` `HarnessBuilt` and `HarnessFailed` events, single-line `BLCK` messages, and `seed=...` summaries), failure blocks, artifact paths, and summary.
- `Reporter.json` — single `Schema`-validated JSON `Reporter.RunReport` on stdout (designed for CI and coding agents).
- `Reporter.silent` — no-op reporter for programmatic execution.
- `Reporter.composite(...reporters)` — fan out live `Reporter.RunnerEvent`s to multiple reporters.
- `Runner.list(plan, options?)` — synchronously evaluates filtering, profile selection, and pre-run validations without building harnesses or running tests, returning a `Schema`-backed `Runner.ListReport` (`{ total, skipped, profiles, preRunFailures, tests }` with `Runner.ListedTest` entries).
- `Runner.formatHelp()` — returns the formatted CLI usage string printed by `--help` / `-h`.
- `Runner.run(plan, options?)` — executes a plan and returns `Effect<Reporter.RunReport, never, RPlatform | Reporter.TestReporter>`. `Runner.RunOptions` accepts `string | ReadonlyArray<string>` for `filter`, `tag`, and `profile` (OR within each field), plus `seed`, `replay`, `forbidOnly`, `bail`, `artifactsDir`, and `concurrency`.
- `Runner.stream(plan, options?)` — exposes live `Reporter.RunnerEvent`s as a pull-based `Stream`; closing the stream early interrupts the run and tears down all scopes cleanly.

### Running inside an existing Vitest pipeline

To run a `kurogo/testing` manifest inside Vitest while migrating incrementally, call `Runner.run` inside a Vitest test and assert on the structured `RunReport`:

```ts
import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { Reporter, Runner } from "kurogo/testing"
import { plan } from "./runner.ts"

it.live("runs kurogo/testing manifest", () =>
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
