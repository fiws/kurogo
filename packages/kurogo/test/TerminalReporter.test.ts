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
        Effect.provide(Reporter.terminalWith({ color: false, width: 90, cwd: "/repo", programStatus: false })),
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

      const plain = yield* runEvents(events, { color: false, width: 90, cwd: "/repo" })
      const colored = yield* runEvents(events, { color: true, width: 90, cwd: "/repo" })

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
        Effect.provide(Reporter.terminalWith({ color: false, width: 80, programStatus: false })),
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
        Effect.provide(Reporter.terminalWith({ color: false, width: 90, programStatus: false })),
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
        { color: false, width: 60 }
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
        Effect.provide(Reporter.terminalWith({ color: false, width: 100, programStatus: false })),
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
        Effect.provide(Reporter.terminalWith({ color: false, width: 100, programStatus: false })),
        Effect.provide(Layer.fresh(TestConsole.layer))
      )

      const interleavedHeader = interleaved.split("\n").find((l) => l.includes(suite)) ?? ""
      assert.isTrue(interleavedHeader.includes("2/2  4.00s"), `Expected 4.00s in header: ${interleavedHeader}`)
    }))
})
