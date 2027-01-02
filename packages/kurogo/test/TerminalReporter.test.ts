import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"
import { Reporter, Runner, Spec } from "kurogo/testing"

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
const stripAnsi = (s: string): string => s.replace(ANSI_RE, "")

const runEvents = Effect.fnUntraced(function*(
  events: ReadonlyArray<Reporter.RunnerEvent>,
  options?: Reporter.TerminalOptions
) {
  return yield* Effect.gen(function*() {
    const reporter = yield* Reporter.TestReporter
    for (const ev of events) {
      yield* reporter.onEvent(ev)
    }
    const logs = yield* TestConsole.logLines
    const errs = yield* TestConsole.errorLines
    return {
      rawLogs: logs.map(String),
      rawErrs: errs.map(String),
      logText: logs.map(String).join("\n"),
      errText: errs.map(String).join("\n")
    }
  }).pipe(
    Effect.provide(Reporter.terminalWith({ programStatus: false, ...options })),
    Effect.provide(Layer.fresh(TestConsole.layer))
  )
})

describe("Reporter.terminal", () => {
  it.effect("flushes completed suite trees progressively and supports multi-wave sequential fixtures", () =>
    Effect.gen(function*() {
      const logSnapshots: Array<number> = []

      const res = yield* Effect.gen(function*() {
        const reporter = yield* Reporter.TestReporter

        yield* reporter.onEvent({
          _tag: "RunStarted",
          totalTests: 3,
          workers: 2,
          seed: 99,
          suiteCounts: {
            "[chromium] › checkout": 2,
            "[firefox] › checkout": 1
          }
        })
        yield* reporter.onEvent({
          _tag: "FixtureBuilt",
          fixtureId: "app/Vite",
          tier: "global",
          durationMs: 120
        })
        yield* reporter.onEvent({
          _tag: "FixtureBuilt",
          fixtureId: "kurogo/Chromium",
          tier: "worker",
          branch: "chromium",
          workerId: 1,
          durationMs: 310
        })

        // First test of chromium suite finishes — suite should still be buffered
        yield* reporter.onEvent({
          _tag: "TestFinished",
          result: {
            id: "t1",
            path: ["[chromium]", "checkout", "loads page"],
            name: "[chromium] > checkout > loads page",
            tags: ["browser:chromium"],
            site: "/repo/test/checkout.spec.ts:10:3",
            status: "passed",
            attempts: 1,
            durationMs: 80,
            assertionCount: 2,
            steps: [],
            artifacts: [],
            workerId: 1
          }
        })
        logSnapshots.push((yield* TestConsole.logLines).length)

        // Second test finishes — chromium suite + wave-1 fixtures should flush immediately!
        yield* reporter.onEvent({
          _tag: "TestFinished",
          result: {
            id: "t2",
            path: ["[chromium]", "checkout", "submits form"],
            name: "[chromium] > checkout > submits form",
            tags: ["browser:chromium"],
            site: "/repo/test/checkout.spec.ts:20:3",
            status: "passed",
            attempts: 1,
            durationMs: 140,
            assertionCount: 3,
            steps: [],
            artifacts: [],
            workerId: 1
          }
        })
        logSnapshots.push((yield* TestConsole.logLines).length)

        // Second sequential matrix wave: Firefox fixture builds and suite finishes
        yield* reporter.onEvent({
          _tag: "FixtureBuilt",
          fixtureId: "kurogo/Firefox",
          tier: "worker",
          branch: "firefox",
          workerId: 2,
          durationMs: 420
        })
        yield* reporter.onEvent({
          _tag: "TestFinished",
          result: {
            id: "t3",
            path: ["[firefox]", "checkout", "loads page"],
            name: "[firefox] > checkout > loads page",
            tags: ["browser:firefox"],
            site: "/repo/test/checkout.spec.ts:10:3",
            status: "passed",
            attempts: 1,
            durationMs: 110,
            assertionCount: 2,
            steps: [],
            artifacts: [],
            workerId: 2
          }
        })
        logSnapshots.push((yield* TestConsole.logLines).length)

        yield* reporter.onEvent({
          _tag: "RunFinished",
          report: {
            passed: 3,
            flaky: 0,
            failed: 0,
            skipped: 0,
            blocked: 0,
            total: 3,
            durationMs: 920,
            seed: 99,
            preRunFailures: [],
            teardownFailures: [],
            results: []
          }
        })

        return {
          logs: (yield* TestConsole.logLines).map(String).join("\n"),
          errs: (yield* TestConsole.errorLines).map(String).join("\n")
        }
      }).pipe(
        Effect.provide(
          Reporter.terminalWith({ color: false, width: 90, cwd: "/repo", programStatus: false, verbosity: "verbose" })
        ),
        Effect.provide(TestConsole.layer)
      )

      // Header logged at RunStarted (1), still 1 after 1/2 chromium tests, 2 after chromium completes, 3 after firefox completes
      assert.deepStrictEqual(logSnapshots, [1, 2, 3])
      assert.strictEqual(res.errs, "")
      assert.isTrue(res.logs.includes("◆ kurogo test"))
      assert.isTrue(res.logs.includes("3 tests │ 2 workers │ seed 99"))
      assert.isTrue(res.logs.includes("2 ready"))
      assert.isTrue(res.logs.includes("● app/Vite"))
      assert.isTrue(res.logs.includes("● chromium › kurogo/Chromium"))
      assert.isTrue(res.logs.includes("● firefox › kurogo/Firefox"))
      assert.isTrue(res.logs.includes("chromium › checkout"))
      assert.isTrue(res.logs.includes("firefox › checkout"))
      assert.isTrue(res.logs.includes("100%"))
      assert.isTrue(res.logs.includes(" PASS   3 passed"))
    }))

  it.effect("renders PlayStepFailure, DefectFailure folded stacks, FixtureFailed impact, PreRun/Teardown boxes, and ANSI color", () =>
    Effect.gen(function*() {
      const playFail: Reporter.TestResult = {
        id: "t1",
        path: ["[chromium]", "checkout", "submits order"],
        name: "[chromium] > checkout > submits order",
        tags: ["browser:chromium"],
        site: "/repo/test/checkout.spec.ts:34:3",
        status: "failed",
        attempts: 2,
        durationMs: 5184,
        assertionCount: 2,
        failure: {
          _tag: "PlayStepFailure",
          phase: "execution",
          stepIndex: 1,
          stepLabel: "expect role=status toHaveText(\"Confirmed\")",
          transcript: [
            { index: 0, label: "goto /checkout", durationMs: 124, status: "passed" },
            { index: 1, label: "expect role=status toHaveText(\"Confirmed\")", durationMs: 5004, status: "failed" }
          ],
          pendingRequests: ["POST /api/orders"],
          pageErrors: ["TypeError: boom"],
          consoleErrors: ["500 Internal Server Error"],
          message: [
            "Play failed at step 1: expect role=status toHaveText(\"Confirmed\")",
            "Page URL: http://127.0.0.1:4173/checkout",
            "  ✓ 0. goto /checkout (124ms)",
            "  ✗ 1. expect role=status toHaveText(\"Confirmed\") (5004ms)",
            "",
            "Timed out waiting for text \"Confirmed\"",
            "",
            "Pending held requests:",
            "  - POST /api/orders"
          ].join("\n")
        },
        steps: [],
        artifacts: [
          { name: "failure.png", mediaType: "image/png", path: ".test-artifacts/failure.png", bytes: 25395 }
        ],
        workerId: 1
      }

      const defectFail: Reporter.TestResult = {
        id: "t2",
        path: ["[firefox]", "auth", "refreshes token"],
        name: "[firefox] > auth > refreshes token",
        tags: [],
        site: "/repo/test/auth.spec.ts:18:5",
        status: "failed",
        attempts: 1,
        durationMs: 42,
        assertionCount: 1,
        failure: {
          _tag: "DefectFailure",
          phase: "execution",
          message: [
            "TypeError: Cannot read properties of undefined (reading 'id')",
            "    at resolveUser (/repo/src/auth.ts:42:13)",
            "    at runLoop (/repo/node_modules/effect/dist/Fiber.js:100:5)",
            "    at processTicksAndRejections (node:internal/process/task_queues:105:5)"
          ].join("\n")
        },
        steps: [],
        artifacts: [],
        workerId: 2
      }

      const blockedRes: Reporter.TestResult = {
        id: "t3",
        path: ["[chromium]", "admin", "lists users"],
        name: "[chromium] > admin > lists users",
        tags: [],
        site: "/repo/test/admin.spec.ts:12:3",
        status: "blocked",
        attempts: 0,
        durationMs: 0,
        assertionCount: 0,
        failure: {
          _tag: "BlockedByFixture",
          phase: "fixture-build",
          fixtureId: "cache/redis",
          message: "Fixture \"cache/redis\" failed to build"
        },
        steps: [],
        artifacts: [],
        workerId: 1
      }

      const events: ReadonlyArray<Reporter.RunnerEvent> = [
        { _tag: "RunStarted", totalTests: 3, workers: 2 },
        {
          _tag: "FixtureFailed",
          fixtureId: "cache/redis",
          workerId: 1,
          failure: {
            _tag: "FixtureBuildFailure",
            phase: "fixture-build",
            fixtureId: "cache/redis",
            tier: "worker",
            message: "ECONNREFUSED 127.0.0.1:6379"
          }
        },
        { _tag: "TestFinished", result: playFail, workerId: 1 },
        { _tag: "TestFinished", result: defectFail, workerId: 2 },
        { _tag: "TestFinished", result: blockedRes, workerId: 1 },
        {
          _tag: "RunFinished",
          report: {
            passed: 0,
            flaky: 0,
            failed: 2,
            skipped: 0,
            blocked: 1,
            total: 3,
            durationMs: 5300,
            preRunFailures: [
              { _tag: "PreRunViolation", phase: "pre-run", message: "Spec.only forbidden in CI" }
            ],
            teardownFailures: [
              {
                _tag: "TeardownFailure",
                phase: "fixture-teardown",
                fixtureId: "app/Vite",
                timedOut: true,
                message: "Server did not exit in time"
              }
            ],
            results: [playFail, defectFail, blockedRes]
          }
        }
      ]

      const plain = yield* runEvents(events, { color: false, width: 90, cwd: "/repo", verbosity: "verbose" })
      const colored = yield* runEvents(events, { color: true, width: 90, cwd: "/repo", verbosity: "verbose" })

      // Colored output carries ANSI codes and strips to exact plain text
      assert.isTrue(colored.logText.includes("\u001b["))
      assert.isTrue(colored.errText.includes("\u001b["))
      assert.strictEqual(stripAnsi(colored.logText), plain.logText)
      assert.strictEqual(stripAnsi(colored.errText), plain.errText)

      // No line overflows width=90
      for (const line of [...plain.logText.split("\n"), ...plain.errText.split("\n")]) {
        assert.isTrue(line.length <= 90, `Line exceeded 90 columns (${line.length}): ${line}`)
      }

      // Diagnostic boxes and sections
      assert.isTrue(plain.errText.includes("╭─ PRE-RUN  PreRunViolation"))
      assert.isTrue(plain.errText.includes("╭─ FIXTURE  cache/redis"))
      assert.isTrue(plain.errText.includes("blocked 1 test in chromium › admin"))
      assert.isTrue(plain.errText.includes("╭─[1/2]  FAIL  chromium › checkout › submits order"))
      assert.isTrue(plain.errText.includes("url: http://127.0.0.1:4173/checkout"))
      assert.isTrue(plain.errText.includes("├─ play transcript"))
      assert.isTrue(plain.errText.includes("├─ browser diagnostics"))
      assert.isTrue(plain.errText.includes("POST /api/orders"))
      assert.isTrue(plain.errText.includes("TypeError: boom"))
      assert.isTrue(plain.errText.includes("500 Internal Server Error"))
      assert.isTrue(plain.errText.includes("├─ artifacts"))
      assert.isTrue(plain.errText.includes("24.8 KB"))
      assert.isTrue(plain.errText.includes(".test-artifacts/failure.png"))

      // Folded stack trace on DefectFailure (app frame highlighted, 2 library frames collapsed)
      assert.isTrue(plain.errText.includes("╭─[2/2]  FAIL  firefox › auth › refreshes token"))
      assert.isTrue(plain.errText.includes("├─ stacktrace"))
      assert.isTrue(plain.errText.includes("❯ resolveUser  src/auth.ts:42:13"))
      assert.isTrue(plain.errText.includes("⋯ 2 library frames"))

      // Teardown failure box + meter summary
      assert.isTrue(plain.errText.includes("╭─ TEARDOWN  app/Vite (timed out)"))
      assert.isTrue(plain.errText.includes("FAIL   2 failed · 1 blocked · 2 runner errors"))
    }))

  it.effect("integrates with Runner.run for clean passing suites with Reporter.terminalWith", () =>
    Effect.gen(function*() {
      const plan = Runner.plan({
        specs: [
          Spec.suite("math", [
            Spec.testSync("adds", () => Assert.strictEquals(1 + 1, 2)),
            Spec.testSync("skips todo", () => Assert.isTrue(true)).pipe(Spec.skip("pending"))
          ])
        ]
      })

      const { errText, logText } = yield* Effect.gen(function*() {
        const report = yield* Runner.run(plan)
        assert.strictEqual(report.passed, 1)
        assert.strictEqual(report.skipped, 1)
        return {
          logText: (yield* TestConsole.logLines).map(String).join("\n"),
          errText: (yield* TestConsole.errorLines).map(String).join("\n")
        }
      }).pipe(
        Effect.provide(Reporter.terminalWith({ color: false, width: 80, programStatus: false, verbosity: "verbose" })),
        Effect.provide(TestConsole.layer)
      )

      assert.strictEqual(errText, "")
      assert.isTrue(logText.includes("math"))
      assert.isTrue(logText.includes("✓ adds"))
      assert.isTrue(logText.includes("○ skips todo — pending"))
      assert.isTrue(logText.includes("PASS   1 passed · 1 skipped"))
    }))

  it.effect("renders provided service tags for unlabeled inline fixtures and omits them when labeled or empty", () =>
    Effect.gen(function*() {
      class Db extends Context.Service<Db, { readonly name: string }>()("app/Db") {}
      class Cache extends Context.Service<Cache, { readonly name: string }>()("app/Cache") {}

      const unlabeledLayer = Layer.mergeAll(
        Layer.succeed(Db, { name: "pg" }),
        Layer.succeed(Cache, { name: "redis" })
      )

      const plan = Runner.plan({
        specs: [
          Spec.suite("unlabeled", [
            Spec.test("uses db and cache", () =>
              Effect.gen(function*() {
                const db = yield* Db
                const cache = yield* Cache
                Assert.strictEquals(db.name, "pg")
                Assert.strictEquals(cache.name, "redis")
              }))
          ]).pipe(Spec.provideShared(unlabeledLayer)),
          Spec.suite("labeled", [
            Spec.test("uses db", () =>
              Effect.gen(function*() {
                const db = yield* Db
                Assert.strictEquals(db.name, "pg")
              }))
          ]).pipe(Spec.provideShared(Layer.succeed(Db, { name: "pg" }), { label: "custom-db" })),
          Spec.suite("empty-shared", [
            Spec.testSync("passes", () => Assert.isTrue(true))
          ]).pipe(Spec.provideShared(Layer.empty))
        ]
      })

      const { errText, logText } = yield* Effect.gen(function*() {
        const report = yield* Runner.run(plan)
        assert.strictEqual(report.passed, 3)
        return {
          logText: (yield* TestConsole.logLines).map(String).join("\n"),
          errText: (yield* TestConsole.errorLines).map(String).join("\n")
        }
      }).pipe(
        Effect.provide(Reporter.terminalWith({ color: false, width: 90, programStatus: false, verbosity: "verbose" })),
        Effect.provide(Layer.fresh(TestConsole.layer))
      )

      assert.strictEqual(errText, "")
      assert.isTrue(logText.includes("● provideShared (app/Db, app/Cache)  suite"))
      assert.isTrue(logText.includes("● custom-db  suite"))
      assert.isFalse(logText.includes("custom-db (app/Db)"))
      assert.isTrue(logText.includes("● provideShared  suite"))
      assert.isFalse(logText.includes("CurrentMemoMap"))
      assert.isFalse(logText.includes("provideShared ()"))

      // Narrow width truncates long service lists cleanly without overflowing width
      const narrow = yield* runEvents(
        [
          { _tag: "RunStarted", totalTests: 1, workers: 2 },
          {
            _tag: "FixtureBuilt",
            fixtureId: "provideShared",
            tier: "suite",
            workerId: 2,
            durationMs: 14,
            services: ["app/VeryLongDatabaseService", "app/VeryLongCacheService", "app/VeryLongAuthService"]
          },
          {
            _tag: "RunFinished",
            report: {
              passed: 1,
              flaky: 0,
              failed: 0,
              skipped: 0,
              blocked: 0,
              total: 1,
              durationMs: 20,
              seed: 1,
              preRunFailures: [],
              teardownFailures: [],
              results: []
            }
          }
        ],
        { color: false, width: 60, verbosity: "verbose" }
      )
      for (const line of narrow.logText.split("\n")) {
        assert.isTrue(line.length <= 60, `Line exceeded 60 columns (${line.length}): ${line}`)
      }
      assert.isTrue(narrow.logText.includes("● provideShared (app/VeryLongDatabase…)  suite · w2"))
    }))

  it.effect("reports wall-clock merged interval duration for concurrent and interleaved suites", () =>
    Effect.gen(function*() {
      const suite = "Live Firefox: Downloads, File Choosers & FilePayload"
      const makeResult = (id: string, leaf: string, durationMs: number): Reporter.TestResult => ({
        id,
        path: [suite, leaf],
        name: `${suite} > ${leaf}`,
        tags: [],
        site: "/repo/test/downloads.spec.ts:10:3",
        status: "passed",
        attempts: 1,
        durationMs,
        assertionCount: 1,
        steps: [],
        artifacts: []
      })

      // Concurrent: 3 overlapping tests (15.5s, 15.9s, 16.0s) -> 16.0s (not 47.4s)
      const concurrent = yield* Effect.gen(function*() {
        const reporter = yield* Reporter.TestReporter
        yield* reporter.onEvent({ _tag: "RunStarted", totalTests: 3, workers: 3, suiteCounts: { [suite]: 3 } })
        yield* reporter.onEvent({ _tag: "TestStarted", id: "t1", path: [suite, "a"], attempt: 1 })
        yield* reporter.onEvent({ _tag: "TestStarted", id: "t2", path: [suite, "b"], attempt: 1 })
        yield* reporter.onEvent({ _tag: "TestStarted", id: "t3", path: [suite, "c"], attempt: 1 })
        yield* TestClock.adjust("15500 millis")
        yield* reporter.onEvent({ _tag: "TestFinished", result: makeResult("t1", "a", 15_500) })
        yield* TestClock.adjust("400 millis")
        yield* reporter.onEvent({ _tag: "TestFinished", result: makeResult("t2", "b", 15_900) })
        yield* TestClock.adjust("100 millis")
        yield* reporter.onEvent({ _tag: "TestFinished", result: makeResult("t3", "c", 16_000) })
        return (yield* TestConsole.logLines).map(String).join("\n")
      }).pipe(
        Effect.provide(Reporter.terminalWith({ color: false, width: 100, programStatus: false, verbosity: "verbose" })),
        Effect.provide(Layer.fresh(TestConsole.layer))
      )

      const concurrentHeader = concurrent.split("\n").find((l) => l.includes(suite)) ?? ""
      assert.isTrue(concurrentHeader.includes("3/3  16.0s"), `Expected 16.0s in header: ${concurrentHeader}`)
      assert.isFalse(concurrentHeader.includes("47."))

      // Interleaved: [0, 2s] and [12s, 14s] -> 4.0s (excludes 10s gap spent on another suite)
      const interleaved = yield* Effect.gen(function*() {
        const reporter = yield* Reporter.TestReporter
        yield* reporter.onEvent({ _tag: "RunStarted", totalTests: 2, workers: 1, suiteCounts: { [suite]: 2 } })
        yield* reporter.onEvent({ _tag: "TestStarted", id: "i1", path: [suite, "a"], attempt: 1 })
        yield* TestClock.adjust("2000 millis")
        yield* reporter.onEvent({ _tag: "TestFinished", result: makeResult("i1", "a", 2_000) })
        yield* TestClock.adjust("10000 millis")
        yield* reporter.onEvent({ _tag: "TestStarted", id: "i2", path: [suite, "b"], attempt: 1 })
        yield* TestClock.adjust("2000 millis")
        yield* reporter.onEvent({ _tag: "TestFinished", result: makeResult("i2", "b", 2_000) })
        return (yield* TestConsole.logLines).map(String).join("\n")
      }).pipe(
        Effect.provide(Reporter.terminalWith({ color: false, width: 100, programStatus: false, verbosity: "verbose" })),
        Effect.provide(Layer.fresh(TestConsole.layer))
      )

      const interleavedHeader = interleaved.split("\n").find((l) => l.includes(suite)) ?? ""
      assert.isTrue(interleavedHeader.includes("2/2  4.00s"), `Expected 4.00s in header: ${interleavedHeader}`)
    }))

  it.effect("defaults to compact output with a single summary line for clean passing runs", () =>
    Effect.gen(function*() {
      const results: Array<Reporter.TestResult> = Array.from({ length: 50 }, (_, i) => ({
        id: `t${i + 1}`,
        path: [i < 25 ? "alpha" : "beta", `case ${i + 1}`],
        name: `${i < 25 ? "alpha" : "beta"} > case ${i + 1}`,
        tags: [],
        site: "/repo/test/suite.spec.ts:10:3",
        status: "passed",
        attempts: 1,
        durationMs: 12,
        assertionCount: 2,
        steps: [],
        artifacts: []
      }))

      const events: Array<Reporter.RunnerEvent> = [
        { _tag: "RunStarted", totalTests: 50, workers: 4 },
        { _tag: "FixtureBuilt", fixtureId: "app/Vite", tier: "global", durationMs: 200 },
        ...results.map((result): Reporter.RunnerEvent => ({ _tag: "TestFinished", result })),
        {
          _tag: "RunFinished",
          report: {
            passed: 50,
            flaky: 0,
            failed: 0,
            skipped: 0,
            blocked: 0,
            total: 50,
            durationMs: 420,
            preRunFailures: [],
            teardownFailures: [],
            results
          }
        }
      ]

      const res = yield* runEvents(events, { color: false, cwd: "/repo" })
      assert.strictEqual(res.errText, "")
      assert.strictEqual(res.logText, "PASS  50 passed · 100 assertions · 2 suites  in 420ms")
    }))

  it.effect("surfaces fixed, new, changed, flaky, and capped delta sections against previousRun in compact mode", () =>
    Effect.gen(function*() {
      const fixedResult: Reporter.TestResult = {
        id: "t1",
        path: ["checkout", "rejects expired card"],
        name: "checkout > rejects expired card",
        tags: [],
        site: "/repo/test/checkout.spec.ts:10:3",
        status: "passed",
        attempts: 1,
        durationMs: 42,
        assertionCount: 3,
        steps: [],
        artifacts: []
      }
      const unchangedResult: Reporter.TestResult = {
        id: "t2",
        path: ["checkout", "loads cart"],
        name: "checkout > loads cart",
        tags: [],
        site: "/repo/test/checkout.spec.ts:20:3",
        status: "passed",
        attempts: 1,
        durationMs: 18,
        assertionCount: 2,
        steps: [],
        artifacts: []
      }
      const unskippedResult: Reporter.TestResult = {
        id: "t3",
        path: ["checkout", "applies tax"],
        name: "checkout > applies tax",
        tags: [],
        site: "/repo/test/checkout.spec.ts:30:3",
        status: "passed",
        attempts: 1,
        durationMs: 15,
        assertionCount: 1,
        steps: [],
        artifacts: []
      }
      const expandedAssertions: Reporter.TestResult = {
        id: "t4",
        path: ["checkout", "validates address"],
        name: "checkout > validates address",
        tags: [],
        site: "/repo/test/checkout.spec.ts:40:3",
        status: "passed",
        attempts: 1,
        durationMs: 25,
        assertionCount: 5,
        steps: [],
        artifacts: []
      }
      const newTests: Array<Reporter.TestResult> = Array.from({ length: 23 }, (_, i) => ({
        id: `n${i + 1}`,
        path: ["coupon", `case ${i + 1}`],
        name: `coupon > case ${i + 1}`,
        tags: [],
        site: "/repo/test/coupon.spec.ts:10:3",
        status: "passed",
        attempts: 1,
        durationMs: 10,
        assertionCount: 1,
        steps: [],
        artifacts: []
      }))

      const allResults = [fixedResult, unchangedResult, unskippedResult, expandedAssertions, ...newTests]
      const previousRun: Record<string, Reporter.PreviousTestOutcome> = {
        [Reporter.stableTestKey(fixedResult.path)]: {
          status: "failed",
          failureTag: "AssertionFailure",
          assertionCount: 2
        },
        [Reporter.stableTestKey(unchangedResult.path)]: {
          status: "passed",
          assertionCount: 2
        },
        [Reporter.stableTestKey(unskippedResult.path)]: {
          status: "skipped",
          assertionCount: 0
        },
        [Reporter.stableTestKey(expandedAssertions.path)]: {
          status: "passed",
          assertionCount: 2
        }
      }

      const events: Array<Reporter.RunnerEvent> = [
        { _tag: "RunStarted", totalTests: allResults.length },
        ...allResults.map((result): Reporter.RunnerEvent => ({ _tag: "TestFinished", result })),
        {
          _tag: "RunFinished",
          report: {
            passed: allResults.length,
            flaky: 0,
            failed: 0,
            skipped: 0,
            blocked: 0,
            total: allResults.length,
            durationMs: 310,
            preRunFailures: [],
            teardownFailures: [],
            results: allResults
          }
        }
      ]

      const res = yield* runEvents(events, { color: false, previousRun })
      assert.strictEqual(res.errText, "")
      assert.isTrue(res.logText.includes("fixed (1)"))
      assert.isTrue(
        res.logText.includes("✓ checkout › rejects expired card  42ms · 3 assertions (was AssertionFailure)")
      )
      assert.isTrue(res.logText.includes("new (23)"))
      assert.isTrue(res.logText.includes("✓ coupon › case 1  10ms · 1 assertion"))
      assert.isTrue(res.logText.includes("✓ coupon › case 20  10ms · 1 assertion"))
      assert.isFalse(res.logText.includes("coupon › case 21"))
      assert.isTrue(res.logText.includes("… (+3 more)"))
      assert.isTrue(res.logText.includes("changed (2)"))
      assert.isTrue(res.logText.includes("✓ checkout › applies tax  15ms (was skipped)"))
      assert.isTrue(res.logText.includes("✓ checkout › validates address  25ms (2 → 5 assertions)"))
      assert.isFalse(res.logText.includes("loads cart"))
      assert.isTrue(res.logText.includes("PASS  27 passed · 34 assertions · 2 suites  in 310ms"))

      // showMatched lists unchanged matched tests without duplicating already-shown delta rows
      const matched = yield* runEvents(events, { color: false, previousRun, showMatched: true })
      assert.isTrue(matched.logText.includes("passed (1)"))
      assert.isTrue(matched.logText.includes("✓ checkout › loads cart  18ms"))
      assert.strictEqual(matched.logText.split("rejects expired card").length - 1, 1)
    }))

  it.effect("orders regressions ahead of existing failures in compact mode and preserves ANSI strip parity", () =>
    Effect.gen(function*() {
      const stillFailing: Reporter.TestResult = {
        id: "t1",
        path: ["auth", "expired token"],
        name: "auth > expired token",
        tags: [],
        site: "/repo/test/auth.spec.ts:10:3",
        status: "failed",
        attempts: 1,
        durationMs: 20,
        assertionCount: 1,
        failure: {
          _tag: "AssertionFailure",
          phase: "execution",
          operator: "Assert.strictEquals",
          expected: "401",
          actual: "200",
          message: "Expected 401"
        },
        steps: [],
        artifacts: []
      }
      const regressed: Reporter.TestResult = {
        id: "t2",
        path: ["auth", "valid login"],
        name: "auth > valid login",
        tags: [],
        site: "/repo/test/auth.spec.ts:20:3",
        status: "failed",
        attempts: 1,
        durationMs: 35,
        assertionCount: 1,
        failure: {
          _tag: "DefectFailure",
          phase: "execution",
          message: [
            "TypeError: boom",
            "    at login (/repo/src/auth.ts:12:5)",
            "    at internal (node:internal/process/task_queues:105:5)"
          ].join("\n")
        },
        steps: [],
        artifacts: []
      }
      const newFail: Reporter.TestResult = {
        id: "t3",
        path: ["auth", "new sso flow"],
        name: "auth > new sso flow",
        tags: [],
        site: "/repo/test/auth.spec.ts:30:3",
        status: "failed",
        attempts: 1,
        durationMs: 15,
        assertionCount: 1,
        failure: {
          _tag: "AssertionFailure",
          phase: "execution",
          operator: "Assert.fail",
          label: "not wired",
          expected: "",
          actual: "not wired",
          message: "not wired"
        },
        steps: [],
        artifacts: []
      }

      const previousRun = new Map<string, Reporter.PreviousTestOutcome>([
        [Reporter.stableTestKey(stillFailing.path), { status: "failed", failureTag: "AssertionFailure" }],
        [Reporter.stableTestKey(regressed.path), { status: "passed", assertionCount: 1 }]
      ])

      const events: ReadonlyArray<Reporter.RunnerEvent> = [
        { _tag: "RunStarted", totalTests: 3 },
        { _tag: "TestFinished", result: stillFailing },
        { _tag: "TestFinished", result: regressed },
        { _tag: "TestFinished", result: newFail },
        {
          _tag: "RunFinished",
          report: {
            passed: 0,
            flaky: 0,
            failed: 3,
            skipped: 0,
            blocked: 0,
            total: 3,
            durationMs: 70,
            preRunFailures: [],
            teardownFailures: [],
            results: [stillFailing, regressed, newFail]
          }
        }
      ]

      const plain = yield* runEvents(events, { color: false, cwd: "/repo", previousRun })
      const colored = yield* runEvents(events, { color: true, cwd: "/repo", previousRun })

      assert.strictEqual(plain.logText, "")
      assert.isTrue(colored.errText.includes("\u001b["))
      assert.strictEqual(stripAnsi(colored.errText), plain.errText)

      assert.isTrue(plain.errText.includes("FAIL [1/3] auth › valid login [regression]"))
      assert.isTrue(plain.errText.includes("❯ login  src/auth.ts:12:5"))
      assert.isTrue(plain.errText.includes("⋯ 1 library frame"))
      assert.isTrue(plain.errText.includes("FAIL [2/3] auth › new sso flow [new]"))
      assert.isTrue(plain.errText.includes("FAIL [3/3] auth › expired token"))
      assert.isTrue(plain.errText.includes("FAIL  3 failed  in 70ms"))
      assert.isFalse(plain.errText.includes("╭─"))
    }))

  it.effect(
    "compact mode surfaces failed/blocked→skipped, orphan BLOCKED, flaky+fixed non-duplication, and deterministic plan order",
    () =>
      Effect.gen(function*() {
        const fixedFlaky: Reporter.TestResult = {
          id: "t1",
          path: ["suite", "flaky fixed"],
          name: "suite > flaky fixed",
          tags: [],
          site: "/repo/test/suite.spec.ts:10:3",
          status: "passed",
          flaky: true,
          attempts: 2,
          durationMs: 20,
          assertionCount: 1,
          priorFailures: [
            {
              attempt: 1,
              durationMs: 8,
              failure: {
                _tag: "AssertionFailure",
                phase: "execution",
                operator: "Assert.fail",
                expected: "",
                actual: "first attempt flake",
                message: "first attempt flake"
              },
              steps: [],
              artifacts: []
            }
          ],
          steps: [],
          artifacts: []
        }
        const failToSkip: Reporter.TestResult = {
          id: "t2",
          path: ["suite", "silenced fail"],
          name: "suite > silenced fail",
          tags: [],
          site: "/repo/test/suite.spec.ts:20:3",
          status: "skipped",
          skipReason: "known bug",
          attempts: 0,
          durationMs: 0,
          assertionCount: 0,
          steps: [],
          artifacts: []
        }
        const blockedToSkip: Reporter.TestResult = {
          id: "t3",
          path: ["suite", "silenced blocked"],
          name: "suite > silenced blocked",
          tags: [],
          site: "/repo/test/suite.spec.ts:25:3",
          status: "skipped",
          attempts: 0,
          durationMs: 0,
          assertionCount: 0,
          steps: [],
          artifacts: []
        }
        const orphanBlocked: Reporter.TestResult = {
          id: "t4",
          path: ["suite", "orphan blocked"],
          name: "suite > orphan blocked",
          tags: [],
          site: "/repo/test/suite.spec.ts:30:3",
          status: "blocked",
          attempts: 0,
          durationMs: 0,
          assertionCount: 0,
          failure: {
            _tag: "BlockedByFixture",
            phase: "fixture-build",
            fixtureId: "fx-missing",
            message: "db unavailable"
          },
          steps: [],
          artifacts: []
        }

        const previousRun = new Map<string, Reporter.PreviousTestOutcome>([
          [Reporter.stableTestKey(fixedFlaky.path), { status: "failed", failureTag: "TimeoutFailure" }],
          [Reporter.stableTestKey(failToSkip.path), { status: "failed", failureTag: "AssertionFailure" }],
          [Reporter.stableTestKey(blockedToSkip.path), { status: "blocked" }],
          [Reporter.stableTestKey(orphanBlocked.path), { status: "passed", assertionCount: 1 }]
        ])

        // Emit TestFinished out of order to verify compact output follows deterministic `report.results` plan order
        const events: ReadonlyArray<Reporter.RunnerEvent> = [
          { _tag: "RunStarted", totalTests: 4 },
          { _tag: "TestFinished", result: blockedToSkip },
          { _tag: "TestFinished", result: failToSkip },
          { _tag: "TestFinished", result: orphanBlocked },
          { _tag: "TestFinished", result: fixedFlaky },
          {
            _tag: "RunFinished",
            report: {
              passed: 1,
              flaky: 1,
              failed: 0,
              skipped: 2,
              blocked: 1,
              total: 4,
              durationMs: 40,
              preRunFailures: [],
              teardownFailures: [],
              results: [fixedFlaky, failToSkip, blockedToSkip, orphanBlocked]
            }
          }
        ]

        const plain = yield* runEvents(events, { color: false, cwd: "/repo", previousRun })
        const colored = yield* runEvents(events, { color: true, cwd: "/repo", previousRun })
        assert.strictEqual(stripAnsi(colored.logText), plain.logText)
        assert.strictEqual(stripAnsi(colored.errText), plain.errText)

        // fixedFlaky appears once in `fixed (1)` with flaky note and prior failure, not duplicated under `flaky (`
        assert.isTrue(plain.logText.includes("fixed (1)"))
        assert.isTrue(plain.logText.includes("flaky (attempt 2)"))
        assert.isTrue(plain.logText.includes("#1 failed (8ms): first attempt flake"))
        assert.isFalse(plain.logText.includes("flaky (1)"))

        // Both failed→skipped and blocked→skipped appear in `changed (2)` in deterministic plan order
        assert.isTrue(plain.logText.includes("changed (2)"))
        const failSkipIdx = plain.logText.indexOf("silenced fail")
        const blockSkipIdx = plain.logText.indexOf("silenced blocked")
        assert.isAbove(failSkipIdx, -1)
        assert.isAbove(blockSkipIdx, failSkipIdx)
        assert.isTrue(plain.logText.includes("(was AssertionFailure)"))
        assert.isTrue(plain.logText.includes("(was blocked)"))

        // Orphan blocked test renders under BLOCKED (1) on stderr
        assert.isTrue(plain.errText.includes("BLOCKED (1)"))
        assert.isTrue(plain.errText.includes("suite › orphan blocked — db unavailable"))
      })
  )

  it.effect(
    "renders test context annotations and notes on failures and flaky retries (compact & verbose), and omits them on passing tests",
    () =>
      Effect.gen(function*() {
        const passingWithCtx: Reporter.TestResult = {
          id: "t-pass",
          path: ["checkout", "ok"],
          name: "checkout > ok",
          tags: [],
          site: "/repo/test/checkout.spec.ts:5:3",
          status: "passed",
          attempts: 1,
          durationMs: 4,
          assertionCount: 1,
          annotations: { hiddenOnPass: "secret-pass-val" },
          notes: [{ atMs: 1, message: "hidden pass note" }],
          steps: [],
          artifacts: []
        }
        const flakyWithCtx: Reporter.TestResult = {
          id: "t-flaky",
          path: ["checkout", "flaky"],
          name: "checkout > flaky",
          tags: [],
          site: "/repo/test/checkout.spec.ts:10:3",
          status: "passed",
          flaky: true,
          attempts: 2,
          durationMs: 12,
          assertionCount: 1,
          priorFailures: [
            {
              attempt: 1,
              durationMs: 5,
              failure: {
                _tag: "AssertionFailure",
                phase: "execution",
                operator: "Assert.fail",
                expected: "",
                actual: "transient",
                message: "transient"
              },
              steps: [],
              artifacts: [],
              annotations: { userId: "123", tenant: "acme" }
            }
          ],
          steps: [],
          artifacts: []
        }
        const failedWithCtx: Reporter.TestResult = {
          id: "t-fail",
          path: ["checkout", "charges card"],
          name: "checkout > charges card",
          tags: [],
          site: "/repo/test/checkout.spec.ts:20:3",
          status: "failed",
          attempts: 1,
          durationMs: 18,
          assertionCount: 1,
          failure: {
            _tag: "AssertionFailure",
            phase: "execution",
            operator: "Assert.strictEquals",
            expected: "200",
            actual: "402",
            message: "expected 200"
          },
          annotations: { userId: "123", orderId: "ord_42" },
          notes: [
            { atMs: 4, message: "seeded cart", data: "{\"items\":3}" },
            { atMs: 11, message: "submitted payment" }
          ],
          steps: [],
          artifacts: []
        }

        const events: ReadonlyArray<Reporter.RunnerEvent> = [
          { _tag: "RunStarted", totalTests: 3 },
          { _tag: "TestFinished", result: passingWithCtx },
          { _tag: "TestFinished", result: flakyWithCtx },
          { _tag: "TestFinished", result: failedWithCtx },
          {
            _tag: "RunFinished",
            report: {
              passed: 2,
              flaky: 1,
              failed: 1,
              skipped: 0,
              blocked: 0,
              total: 3,
              durationMs: 34,
              preRunFailures: [],
              teardownFailures: [],
              results: [passingWithCtx, flakyWithCtx, failedWithCtx]
            }
          }
        ]

        const compactPlain = yield* runEvents(events, { color: false, cwd: "/repo" })
        const compactColored = yield* runEvents(events, { color: true, cwd: "/repo" })
        assert.strictEqual(stripAnsi(compactColored.logText), compactPlain.logText)
        assert.strictEqual(stripAnsi(compactColored.errText), compactPlain.errText)

        // Passing test's context/notes are NOT printed
        assert.isFalse(compactPlain.logText.includes("hiddenOnPass"))
        assert.isFalse(compactPlain.logText.includes("hidden pass note"))
        assert.isFalse(compactPlain.errText.includes("hiddenOnPass"))

        // Flaky prior attempt includes inline annotations
        assert.isTrue(compactPlain.logText.includes("[userId=123, tenant=acme]"))

        // Compact failure prints context and notes
        assert.isTrue(compactPlain.errText.includes("context:"))
        assert.isTrue(compactPlain.errText.includes("userId: 123"))
        assert.isTrue(compactPlain.errText.includes("orderId: ord_42"))
        assert.isTrue(compactPlain.errText.includes("notes:"))
        assert.isTrue(compactPlain.errText.includes("+4ms seeded cart  {\"items\":3}"))
        assert.isTrue(compactPlain.errText.includes("+11ms submitted payment"))

        // Verbose failure box renders boxed context and notes sections with ANSI strip parity
        const verbosePlain = yield* runEvents(events, { color: false, cwd: "/repo", verbosity: "verbose" })
        const verboseColored = yield* runEvents(events, { color: true, cwd: "/repo", verbosity: "verbose" })
        assert.strictEqual(stripAnsi(verboseColored.errText), verbosePlain.errText)
        assert.isTrue(verbosePlain.errText.includes("├─ context"))
        assert.isTrue(verbosePlain.errText.includes("userId:"))
        assert.isTrue(verbosePlain.errText.includes("123"))
        assert.isTrue(verbosePlain.errText.includes("├─ notes"))
        assert.isTrue(verbosePlain.errText.includes("+4ms seeded cart"))
      })
  )

  it.effect(
    "preserves box borders, ANSI strip parity, and failed prior-attempt context with multiline/ANSI values",
    () =>
      Effect.gen(function*() {
        const failedRes: Reporter.TestResult = {
          id: "t-ansi",
          path: ["ctx", "sanitized"],
          name: "ctx > sanitized",
          tags: [],
          site: "/repo/test/ctx.spec.ts:8:3",
          status: "failed",
          attempts: 2,
          durationMs: 14,
          assertionCount: 1,
          failure: {
            _tag: "AssertionFailure",
            phase: "execution",
            operator: "Assert.fail",
            expected: "",
            actual: "boom",
            message: "boom"
          },
          priorFailures: [
            {
              attempt: 1,
              durationMs: 6,
              failure: {
                _tag: "AssertionFailure",
                phase: "execution",
                operator: "Assert.fail",
                expected: "",
                actual: "first fail",
                message: "first fail"
              },
              steps: [],
              artifacts: [],
              annotations: { attemptSeed: "seed-1" }
            }
          ],
          annotations: { err: "Error: line1\\nline2", keyEsc: "val\\u001b[31mred" },
          notes: [{ atMs: 3, message: "note1\\nnote2", data: "Error: a\\nb" }],
          steps: [],
          artifacts: []
        }

        const events: ReadonlyArray<Reporter.RunnerEvent> = [
          { _tag: "RunStarted", totalTests: 1 },
          { _tag: "TestFinished", result: failedRes },
          {
            _tag: "RunFinished",
            report: {
              passed: 0,
              flaky: 0,
              failed: 1,
              skipped: 0,
              blocked: 0,
              total: 1,
              durationMs: 14,
              preRunFailures: [],
              teardownFailures: [],
              results: [failedRes]
            }
          }
        ]

        const compactPlain = yield* runEvents(events, { color: false, cwd: "/repo" })
        const compactColored = yield* runEvents(events, { color: true, cwd: "/repo" })
        assert.strictEqual(stripAnsi(compactColored.errText), compactPlain.errText)
        assert.isTrue(compactPlain.errText.includes("[attemptSeed=seed-1]"))

        const verbosePlain = yield* runEvents(events, { color: false, cwd: "/repo", verbosity: "verbose" })
        const verboseColored = yield* runEvents(events, { color: true, cwd: "/repo", verbosity: "verbose" })
        assert.strictEqual(stripAnsi(verboseColored.errText), verbosePlain.errText)
        assert.isTrue(verbosePlain.errText.includes("[attemptSeed=seed-1]"))
        assert.isTrue(verbosePlain.errText.includes("│  err:"))
        assert.isTrue(verbosePlain.errText.includes("│  +3ms note1\\nnote2"))
      })
  )

  it.effect(
    "renders failed HTTP requests and bounded ARIA snapshot in compact & verbose output with ANSI parity",
    () =>
      Effect.gen(function*() {
        const longAria = Array.from(
          { length: 30 },
          (_, i) => `  - button "Action ${i === 0 ? "\x1b[31m1\x1b[0m" : i + 1}"`
        ).join("\n")
        const failedBrowser: Reporter.TestResult = {
          id: "t-browser-diag",
          path: ["checkout", "submits order"],
          name: "checkout > submits order",
          tags: [],
          site: "/repo/test/checkout.spec.ts:44:5",
          status: "failed",
          attempts: 1,
          durationMs: 120,
          assertionCount: 1,
          failure: {
            _tag: "PlayStepFailure",
            phase: "execution",
            stepIndex: 2,
            stepLabel: "Expect.visible \"#receipt\"",
            transcript: [],
            pendingRequests: [],
            failedRequests: [
              "POST http://127.0.0.1:3000/api/orders -> 500 \x1b[31mInternal Server Error\x1b[0m",
              "POST https://payments.test/charge -> failed (net::ERR_CONNECTION_REFUSED)"
            ],
            pageErrors: [],
            consoleErrors: ["Order API returned 500"],
            message: [
              "Play failed at step 2: Expect.visible \"#receipt\"",
              "Page URL: http://127.0.0.1:3000/checkout",
              "",
              "Timed out waiting for #receipt",
              "",
              "Failed HTTP/network requests:",
              "  - POST http://127.0.0.1:3000/api/orders -> 500 Internal Server Error",
              "",
              "Console errors:",
              "  - Order API returned 500"
            ].join("\n")
          },
          ariaSnapshot: longAria,
          steps: [],
          artifacts: [
            {
              name: "pass-aria.txt",
              mediaType: "text/plain",
              path: "/repo/.test-artifacts/checkout/pass-aria.txt",
              bytes: 12
            },
            {
              name: "failure-aria.txt",
              mediaType: "text/plain",
              path: "/repo/.test-artifacts/checkout/failure-aria.txt",
              bytes: longAria.length
            }
          ]
        }

        const events: ReadonlyArray<Reporter.RunnerEvent> = [
          { _tag: "RunStarted", totalTests: 1 },
          { _tag: "TestFinished", result: failedBrowser },
          {
            _tag: "RunFinished",
            report: {
              passed: 0,
              flaky: 0,
              failed: 1,
              skipped: 0,
              blocked: 0,
              total: 1,
              durationMs: 120,
              preRunFailures: [],
              teardownFailures: [],
              results: [failedBrowser]
            }
          }
        ]

        const compactPlain = yield* runEvents(events, { color: false, cwd: "/repo" })
        const compactColored = yield* runEvents(events, { color: true, cwd: "/repo" })
        assert.strictEqual(stripAnsi(compactColored.errText), compactPlain.errText)
        assert.isTrue(compactPlain.errText.includes("Timed out waiting for #receipt"))
        assert.isTrue(compactPlain.errText.includes("http:"))
        // Failed HTTP line is stripped from cause and rendered once under browser diagnostics
        const httpMatches = compactPlain.errText.match(/POST http:\/\/127\.0\.0\.1:3000\/api\/orders -> 500/g) ?? []
        assert.strictEqual(httpMatches.length, 1)
        assert.isTrue(compactPlain.errText.includes("aria snapshot:"))
        assert.isTrue(compactPlain.errText.includes("button \"Action 1\""))
        assert.isTrue(compactPlain.errText.includes("button \"Action 24\""))
        assert.isFalse(compactPlain.errText.includes("button \"Action 25\""))
        assert.isTrue(
          compactPlain.errText.includes("… (+6 more lines; see /repo/.test-artifacts/checkout/failure-aria.txt)")
        )

        const verbosePlain = yield* runEvents(events, { color: false, cwd: "/repo", verbosity: "verbose" })
        const verboseColored = yield* runEvents(events, { color: true, cwd: "/repo", verbosity: "verbose" })
        assert.strictEqual(stripAnsi(verboseColored.errText), verbosePlain.errText)
        assert.isTrue(verbosePlain.errText.includes("├─ browser diagnostics"))
        assert.isTrue(verbosePlain.errText.includes("http:"))
        assert.isTrue(verbosePlain.errText.includes("├─ aria snapshot"))
        assert.isTrue(
          verbosePlain.errText.includes("… (+6 more lines; see /repo/.test-artifacts/checkout/failure-aria.txt)")
        )
      })
  )
})
