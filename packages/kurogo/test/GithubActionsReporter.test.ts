import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import * as Assert from "effect/testing/Assert"
import { Fixture, GithubActionsReporter, type HtmlReporter, type Reporter, Runner, Spec } from "kurogo/testing"

describe("GithubActionsReporter", () => {
  it("escapes workflow command properties and data and formats annotations", () => {
    assert.strictEqual(
      GithubActionsReporter.escapeCommandProperty("a:b,c%d\ne\rf"),
      "a%3Ab%2Cc%25d%0Ae%0Df"
    )
    assert.strictEqual(
      GithubActionsReporter.escapeCommandData("100% failed:\nline 2\rline 3"),
      "100%25 failed:%0Aline 2%0Dline 3"
    )
    assert.strictEqual(
      GithubActionsReporter.formatAnnotation("error", {
        file: "test/checkout.spec.ts",
        line: 42,
        col: 7,
        title: "checkout › places order: card, visa",
        message: "Expected 200\nGot 500 (100%)"
      }),
      "::error file=test/checkout.spec.ts,line=42,col=7,title=checkout › places order%3A card%2C visa::Expected 200%0AGot 500 (100%25)"
    )
    assert.strictEqual(
      GithubActionsReporter.formatAnnotation("warning", { message: "simple warning" }),
      "::warning::simple warning"
    )
  })

  it("formats Step Summary Markdown with deep links, escaping, and safe URL validation", () => {
    const report: Reporter.RunReport = {
      passed: 2,
      flaky: 1,
      failed: 1,
      skipped: 1,
      blocked: 1,
      total: 5,
      durationMs: 2450,
      preRunFailures: [{
        _tag: "PreRunViolation",
        phase: "pre-run",
        message: "Found Spec.only with --forbid-only"
      }],
      teardownFailures: [{
        _tag: "TeardownFailure",
        phase: "fixture-teardown",
        fixtureId: "db/main",
        timedOut: false,
        message: "connection still open"
      }],
      results: [
        {
          id: "t#1",
          path: ["checkout", "places | order"],
          name: "places | order",
          tags: [],
          site: "test/checkout.spec.ts:10:5",
          status: "failed",
          attempts: 1,
          durationMs: 120,
          assertionCount: 1,
          failure: {
            _tag: "AssertionFailure",
            phase: "execution",
            operator: "strictEquals",
            expected: "200",
            actual: "500",
            message: "expected <200> | got <500>"
          },
          steps: [],
          artifacts: []
        },
        {
          id: "t#2",
          path: ["search", "flaky query"],
          name: "flaky query",
          tags: [],
          site: "test/search.spec.ts:4:1",
          status: "passed",
          flaky: true,
          attempts: 2,
          durationMs: 300,
          assertionCount: 1,
          steps: [],
          artifacts: []
        }
      ]
    }
    const fixtures: ReadonlyArray<HtmlReporter.FixtureRecord> = [
      { fixtureId: "db/ok", tier: "global", status: "built", durationMs: 12 },
      {
        fixtureId: "auth/oauth",
        tier: "suite",
        status: "failed",
        durationMs: 34,
        failure: {
          _tag: "FixtureBuildFailure",
          phase: "fixture-build",
          fixtureId: "auth/oauth",
          tier: "suite",
          message: "missing client secret"
        }
      }
    ]

    const md = GithubActionsReporter.formatStepSummary(report, fixtures, {
      title: "E2E Suite",
      reportUrl: "https://reports.example.com/pr-37/index.html#ignored"
    })

    assert.include(md, "### ❌ E2E Suite")
    assert.include(md, "[Open full HTML report](https://reports.example.com/pr-37/index.html#overview)")
    assert.include(
      md,
      "[checkout › places \\| order](https://reports.example.com/pr-37/index.html#test=t%231)"
    )
    assert.include(md, "expected &lt;200&gt; \\| got &lt;500&gt;")
    assert.include(
      md,
      "[PreRunViolation](https://reports.example.com/pr-37/index.html#infra=pre-run-0)"
    )
    assert.include(
      md,
      "[auth/oauth](https://reports.example.com/pr-37/index.html#infra=fixture-1-auth%2Foauth)"
    )
    assert.include(
      md,
      "[db/main](https://reports.example.com/pr-37/index.html#infra=teardown-0)"
    )
    assert.include(
      md,
      "[search › flaky query](https://reports.example.com/pr-37/index.html#test=t%232) (passed on attempt 2)"
    )

    // Non-http(s) reportUrl (e.g. javascript:) must be ignored
    const unsafeMd = GithubActionsReporter.formatStepSummary(report, fixtures, {
      reportUrl: "javascript:alert(1)"
    })
    assert.notInclude(unsafeMd, "javascript:")
    assert.notInclude(unsafeMd, "Open full HTML report")
  })

  it.effect(
    "emits repo-relative ::error and ::warning annotations, enforces maxAnnotations, and appends Step Summary",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-gh-rep-" })
        const summaryFile = pathSvc.join(tmpDir, "step-summary.md")
        yield* fs.writeFileString(summaryFile, "<!-- prior summary -->\n")

        let flakyCount = 0
        const brokenSuite = Fixture.suite(
          "auth/broken",
          Layer.effectDiscard(Effect.fail(new Error("token expired")))
        )

        const suite = Spec.suite("ci", [
          Spec.test("fails assertion", () =>
            Effect.gen(function*() {
              yield* Spec.annotate({ userId: 123, role: "viewer" })
              Assert.strictEquals("actual", "expected")
            })),
          Spec.test("fails second", () => Effect.sync(() => Assert.fail("second failure"))),
          Spec.test("flaky retry", () =>
            Effect.sync(() => {
              flakyCount += 1
              Assert.isTrue(flakyCount >= 2)
            })).pipe(Spec.retry(1)),
          Spec.suite("blocked", [
            Spec.test("never runs", () => Effect.sync(() => Assert.isTrue(true)))
          ]).pipe(Spec.provide(brokenSuite))
        ])

        const annotations: Array<string> = []
        const plan = Runner.plan({ specs: suite })
        const report = yield* Runner.run(plan).pipe(
          Effect.provide(
            GithubActionsReporter.layer({
              cwd: process.cwd(),
              maxAnnotations: 2,
              summaryPath: summaryFile,
              reportUrl: "https://reports.example.com/run/index.html",
              writeAnnotation: (line) =>
                Effect.sync(() => {
                  annotations.push(line)
                })
            })
          )
        )

        assert.strictEqual(report.failed, 2)
        assert.strictEqual(report.flaky, 1)
        assert.strictEqual(report.blocked, 1)

        const errors = annotations.filter((l) => l.startsWith("::error"))
        const warnings = annotations.filter((l) => l.startsWith("::warning"))
        // 2 failed tests + 1 FixtureFailed = 3 errors, capped at maxAnnotations = 2
        assert.strictEqual(errors.length, 2)
        assert.strictEqual(warnings.length, 1)
        assert.include(warnings[0]!, "title=Flaky%3A ci › flaky retry")
        assert.isTrue(
          errors.some((e) => e.includes("file=") && e.includes("line=")),
          `Expected file= and line= in at least one annotation, got: ${errors.join("\n")}`
        )

        const writtenSummary = yield* fs.readFileString(summaryFile)
        assert.include(writtenSummary, "<!-- prior summary -->")
        assert.include(writtenSummary, "### ❌ Kurogo Test Report")
        assert.include(writtenSummary, "https://reports.example.com/run/index.html#overview")
        assert.isTrue(
          errors.some((e) => e.includes("[userId=123, role=viewer]")),
          `Expected context suffix in error annotation, got: ${errors.join("\n")}`
        )
        assert.include(writtenSummary, "ci › fails assertion")
        assert.include(writtenSummary, "[userId=123, role=viewer]")
        assert.include(writtenSummary, "auth/broken")
        assert.include(writtenSummary, "ci › flaky retry")
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it("includes compact failed HTTP request hint in PlayStepFailure summaries", () => {
    const report: Reporter.RunReport = {
      passed: 0,
      flaky: 0,
      failed: 1,
      skipped: 0,
      blocked: 0,
      total: 1,
      durationMs: 90,
      preRunFailures: [],
      teardownFailures: [],
      results: [
        {
          id: "t-play",
          path: ["checkout", "submits order"],
          name: "submits order",
          tags: [],
          site: "test/checkout.spec.ts:18:5",
          status: "failed",
          attempts: 1,
          durationMs: 90,
          assertionCount: 1,
          failure: {
            _tag: "PlayStepFailure",
            phase: "execution",
            stepIndex: 2,
            stepLabel: "Expect.visible \"#receipt\"",
            transcript: [],
            pendingRequests: [],
            failedRequests: [
              "POST https://api.test/orders -> 500 Internal Server Error",
              "GET https://api.test/tax -> 502 Bad Gateway"
            ],
            pageErrors: [],
            consoleErrors: [],
            message: "Play failed at step 2: Expect.visible \"#receipt\""
          },
          steps: [],
          artifacts: []
        }
      ]
    }
    const md = GithubActionsReporter.formatStepSummary(report, [])
    assert.include(md, "[HTTP: POST https://api.test/orders -&gt; 500 Internal Server Error (+1 more)]")
  })
})
