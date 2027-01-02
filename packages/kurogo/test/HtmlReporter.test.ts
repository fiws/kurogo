import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Path, Redacted, Schema } from "effect"
import { TestConsole } from "effect/testing"
import * as Assert from "effect/testing/Assert"
import { AppServer, Fixture, HtmlReporter, Reporter, Runner, Spec } from "kurogo/testing"

const decodeBundleJson = Schema.decodeUnknownSync(Schema.fromJsonString(HtmlReporter.ReportBundle))

const extractEmbeddedBundle = (html: string): HtmlReporter.ReportBundle => {
  const match = /<script\s+id="kurogo-report"\s+type="application\/json">([\s\S]*?)<\/script>/.exec(html)
  assert.isNotNull(match, "Expected <script id=\"kurogo-report\" type=\"application/json\"> in rendered HTML")
  return decodeBundleJson(match![1]!)
}

const minimalTemplate = [
  "<!doctype html>",
  "<html>",
  "<head><title>Default</title></head>",
  "<body>",
  "<div id=\"app\"></div>",
  "<!-- kurogo-report-data -->",
  "<script type=\"module\">console.log('boot')</script>",
  "</body>",
  "</html>"
].join("\n")

const makeFakeAppServerFixture = (id: string, logs: ReadonlyArray<string>) =>
  Fixture.worker(
    id,
    Layer.succeed(
      AppServer.AppServer,
      AppServer.AppServer.of({
        url: "http://127.0.0.1:4100",
        recentLogs: Effect.succeed(logs),
        awaitCrash: Deferred.await(Deferred.makeUnsafe<AppServer.ServerStartupError>())
      })
    )
  )

describe("HtmlReporter", () => {
  it("escapes </script> breakouts, HTML entities, and Unicode line separators in renderHtml", () => {
    const nastyHtml = "<html><body><script>alert('xss')</script><!-- comment -->\u2028\u2029</body></html>"
    const bundle: HtmlReporter.ReportBundle = {
      meta: {
        title: "E2E <Report> & \"Suite\"",
        generatedAt: "2027-01-01T00:00:00.000Z"
      },
      report: {
        passed: 0,
        flaky: 0,
        failed: 1,
        skipped: 0,
        blocked: 0,
        total: 1,
        durationMs: 12,
        preRunFailures: [],
        teardownFailures: [],
        results: [{
          id: "t1",
          path: ["suite", "xss-dom"],
          name: "xss-dom",
          tags: [],
          site: "test.ts:1:1",
          status: "failed",
          attempts: 1,
          durationMs: 12,
          assertionCount: 0,
          steps: [],
          artifacts: [{ name: "failure-dom.html", mediaType: "text/html", bytes: nastyHtml.length }]
        }]
      },
      fixtures: [],
      artifacts: {
        "t1/attempt-1/failure-dom.html": {
          _tag: "Html",
          mediaType: "text/html",
          html: nastyHtml
        }
      }
    }

    const html = HtmlReporter.renderHtml(bundle, minimalTemplate)
    assert.include(html, "<title>E2E &lt;Report&gt; &amp; &quot;Suite&quot;</title>")
    // Must not contain unescaped closing script inside payload
    const scriptMatches = html.match(/<\/script>/g) ?? []
    assert.strictEqual(scriptMatches.length, 2)
    assert.notInclude(html, "\u2028")
    assert.notInclude(html, "\u2029")

    const decoded = extractEmbeddedBundle(html)
    assert.strictEqual(decoded.meta.title, bundle.meta.title)
    const art = decoded.artifacts?.["t1/attempt-1/failure-dom.html"]
    assert.strictEqual(art?._tag, "Html")
    if (art?._tag === "Html") {
      assert.strictEqual(art.html, nastyHtml)
    }
  })

  it("converts image, html, json, text, binary, and oversized artifacts via artifactToContent", () => {
    const encoder = new TextEncoder()
    const png = HtmlReporter.artifactToContent("image/png", new Uint8Array([137, 80, 78, 71]))
    assert.strictEqual(png._tag, "Image")
    if (png._tag === "Image") assert.isTrue(png.src.startsWith("data:image/png;base64,"))

    const dom = HtmlReporter.artifactToContent("text/html", encoder.encode("<main>ok</main>"))
    assert.strictEqual(dom._tag, "Html")

    const diag = HtmlReporter.artifactToContent("application/json", encoder.encode("{\"ok\":true}"))
    assert.strictEqual(diag._tag, "Json")

    const logs = HtmlReporter.artifactToContent("text/plain", encoder.encode("ERROR boom"))
    assert.strictEqual(logs._tag, "Text")

    const bin = HtmlReporter.artifactToContent("application/octet-stream", new Uint8Array([1, 2, 3]))
    assert.strictEqual(bin._tag, "Unavailable")

    const oversized = HtmlReporter.artifactToContent("text/plain", encoder.encode("0123456789"), {
      maxInlineBytes: 4,
      relativePath: "artifacts/big.txt"
    })
    assert.strictEqual(oversized._tag, "Unavailable")
    if (oversized._tag === "Unavailable") {
      assert.include(oversized.reason, "exceeds inline limit")
      assert.include(oversized.reason, "artifacts/big.txt")
    }
  })

  it.effect(
    "captures FixtureBuilt/FixtureFailed tier & durationMs and inlines artifacts without artifactsDir",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-single-" })
        const outFile = pathSvc.join(tmpDir, "reports", "single.html")

        const okFixture = Fixture.worker("db/ok", Layer.effectDiscard(Effect.void))
        const brokenFixture = Fixture.suite("auth/broken", Layer.effectDiscard(Effect.fail(new Error("seed failed"))))
        const serverFixture = makeFakeAppServerFixture("web/app", [
          "INFO server ready",
          "ERROR 500 on /checkout"
        ])

        const suite = Spec.suite("checkout", [
          Spec.test("passes with ok fixture", () => Effect.sync(() => Assert.strictEquals(1 + 1, 2))).pipe(
            Spec.provide(okFixture)
          ),
          Spec.test("fails and captures server logs without artifactsDir", () =>
            Effect.gen(function*() {
              yield* AppServer.AppServer
              Assert.strictEquals("actual", "expected")
            })).pipe(Spec.provide(serverFixture)),
          Spec.suite("blocked-suite", [
            Spec.test("blocked by broken fixture", () => Effect.sync(() => Assert.isTrue(true)))
          ]).pipe(Spec.provide(brokenFixture))
        ])

        const plan = Runner.plan({ specs: suite })
        const report = yield* Runner.run(plan).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: outFile,
              cwd: tmpDir,
              title: "Checkout Report",
              command: "kurogo test --html reports/single.html",
              quiet: true
            })
          )
        )

        assert.strictEqual(report.passed, 1)
        assert.strictEqual(report.failed, 1)
        assert.strictEqual(report.blocked, 1)

        const html = yield* fs.readFileString(outFile)
        // Verify bundled single-file template has no external asset tags
        assert.notMatch(html, /<script\b[^>]*\bsrc=/i)
        assert.notMatch(html, /<link\b[^>]*rel=["']stylesheet["']/i)
        assert.include(html, "<title>Checkout Report</title>")

        const bundle = extractEmbeddedBundle(html)
        assert.strictEqual(bundle.meta.title, "Checkout Report")
        assert.strictEqual(bundle.meta.command, "kurogo test --html reports/single.html")
        assert.isDefined(bundle.meta.kurogoVersion)

        // Verify FixtureBuilt and FixtureFailed both carry tier and durationMs
        const builtOk = bundle.fixtures.find((f) => f.fixtureId === "db/ok")
        assert.isDefined(builtOk)
        assert.strictEqual(builtOk?.status, "built")
        assert.strictEqual(builtOk?.tier, "worker")
        assert.isNumber(builtOk?.durationMs)

        const failedBroken = bundle.fixtures.find((f) => f.fixtureId === "auth/broken")
        assert.isDefined(failedBroken)
        assert.strictEqual(failedBroken?.status, "failed")
        assert.strictEqual(failedBroken?.tier, "suite")
        assert.isNumber(failedBroken?.durationMs)
        assert.strictEqual(failedBroken?.failure?._tag, "FixtureBuildFailure")

        // Verify server-log artifact was captured and inlined EVEN WITHOUT artifactsDir
        const failingTest = bundle.report.results.find((r) =>
          r.name === "fails and captures server logs without artifactsDir"
        )
        assert.isDefined(failingTest)
        assert.strictEqual(failingTest?.artifacts.length, 1)
        const artRef = failingTest!.artifacts[0]!
        assert.isUndefined(artRef.path)
        const artKey = HtmlReporter.artifactLookupKey(failingTest!.id, failingTest!.attempts, artRef)
        const artContent = bundle.artifacts?.[artKey]
        assert.strictEqual(artContent?._tag, "Text")
        if (artContent?._tag === "Text") {
          assert.include(artContent.text, "ERROR 500 on /checkout")
        }
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect(
    "rewrites disk artifact paths relative to the HTML output dir and supports inlineArtifacts: false",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-paths-" })
        const artifactsDir = pathSvc.join(tmpDir, "run-artifacts")
        const outDir = pathSvc.join(tmpDir, "html-out")

        const serverFixture = makeFakeAppServerFixture("web/paths", ["WARN slow query"])
        const plan = Runner.plan({
          specs: Spec.test("fails with logs", () =>
            Effect.gen(function*() {
              yield* AppServer.AppServer
              Assert.fail("boom")
            })).pipe(Spec.provide(serverFixture))
        })

        // 1. With artifactsDir + directory outputPath -> writes html-out/index.html with relative path
        yield* Runner.run(plan, { artifactsDir }).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: outDir,
              cwd: tmpDir,
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )

        const indexHtmlPath = pathSvc.join(outDir, "index.html")
        const bundle1 = extractEmbeddedBundle(yield* fs.readFileString(indexHtmlPath))
        const artRef1 = bundle1.report.results[0]!.artifacts[0]!
        assert.isDefined(artRef1.path)
        assert.isTrue(artRef1.path!.startsWith("../run-artifacts/"), `Expected relative path, got: ${artRef1.path}`)
        assert.isDefined(bundle1.artifacts?.[artRef1.path!])

        // 2. Without artifactsDir + inlineArtifacts: false -> writes sibling artifacts/ file & sets relative path
        const extOutFile = pathSvc.join(tmpDir, "external-report", "report.html")
        yield* Runner.run(plan).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: extOutFile,
              cwd: tmpDir,
              inlineArtifacts: false,
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )

        const bundle2 = extractEmbeddedBundle(yield* fs.readFileString(extOutFile))
        assert.isUndefined(bundle2.artifacts)
        const artRef2 = bundle2.report.results[0]!.artifacts[0]!
        assert.isDefined(artRef2.path)
        assert.isTrue(artRef2.path!.startsWith("artifacts/"), `Expected sibling artifacts/ path, got: ${artRef2.path}`)
        assert.notInclude(artRef2.path!, "#")
        assert.match(artRef2.path!, /^artifacts\/[a-zA-Z0-9._-]+\/attempt-\d+\/[a-zA-Z0-9._-]+$/)
        const writtenExternal = yield* fs.readFileString(pathSvc.join(tmpDir, "external-report", artRef2.path!))
        assert.include(writtenExternal, "WARN slow query")
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect(
    "preserves priorFailures and final attempt artifacts across retries and enforces maxInlineArtifactBytes",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-retries-" })

        let flakyAttempt = 0
        const logsByAttempt = ["ERROR attempt 1 failure log", "ERROR attempt 2 failure log"]
        const dynamicServer = Fixture.worker(
          "web/retry-logs",
          Layer.succeed(
            AppServer.AppServer,
            AppServer.AppServer.of({
              url: "http://127.0.0.1:4102",
              recentLogs: Effect.sync(() => [
                logsByAttempt[Math.max(0, Math.min(flakyAttempt - 1, logsByAttempt.length - 1))]!
              ]),
              awaitCrash: Deferred.await(Deferred.makeUnsafe<AppServer.ServerStartupError>())
            })
          )
        )

        const retrySpec = Spec.suite("retries", [
          Spec.test("fails twice with distinct attempt logs", () =>
            Effect.gen(function*() {
              yield* AppServer.AppServer
              const idx = flakyAttempt
              flakyAttempt += 1
              Assert.fail(`boom on attempt ${idx + 1}`)
            })).pipe(Spec.retry(1), Spec.provide(dynamicServer))
        ])

        const plan = Runner.plan({ specs: retrySpec })
        const retryOut = pathSvc.join(tmpDir, "retry.html")
        yield* Runner.run(plan).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: retryOut,
              cwd: tmpDir,
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )

        const retryBundle = extractEmbeddedBundle(yield* fs.readFileString(retryOut))
        const retryRes = retryBundle.report.results[0]!
        assert.strictEqual(retryRes.attempts, 2)
        assert.strictEqual(retryRes.priorFailures?.length, 1)
        const pf1 = retryRes.priorFailures![0]!
        assert.strictEqual(pf1.attempt, 1)
        assert.strictEqual(pf1.artifacts.length, 1)
        assert.strictEqual(retryRes.artifacts.length, 1)

        const key1 = HtmlReporter.artifactLookupKey(retryRes.id, 1, pf1.artifacts[0]!)
        const key2 = HtmlReporter.artifactLookupKey(retryRes.id, 2, retryRes.artifacts[0]!)
        assert.notStrictEqual(key1, key2)
        const art1 = retryBundle.artifacts?.[key1]
        const art2 = retryBundle.artifacts?.[key2]
        assert.strictEqual(art1?._tag, "Text")
        assert.strictEqual(art2?._tag, "Text")
        if (art1?._tag === "Text") assert.include(art1.text, "ERROR attempt 1 failure log")
        if (art2?._tag === "Text") assert.include(art2.text, "ERROR attempt 2 failure log")

        // End-to-end maxInlineArtifactBytes: without artifactsDir -> Unavailable; with artifactsDir -> external relative path
        flakyAttempt = 0
        const tinyLimitNoDisk = pathSvc.join(tmpDir, "limit-nodisk.html")
        yield* Runner.run(plan).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: tinyLimitNoDisk,
              cwd: tmpDir,
              maxInlineArtifactBytes: 5,
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )
        const limitNoDiskBundle = extractEmbeddedBundle(yield* fs.readFileString(tinyLimitNoDisk))
        const noDiskRes = limitNoDiskBundle.report.results[0]!
        const noDiskKey = HtmlReporter.artifactLookupKey(noDiskRes.id, noDiskRes.attempts, noDiskRes.artifacts[0]!)
        assert.strictEqual(limitNoDiskBundle.artifacts?.[noDiskKey]?._tag, "Unavailable")

        flakyAttempt = 0
        const tinyLimitDisk = pathSvc.join(tmpDir, "limit-disk.html")
        const artifactsDir = pathSvc.join(tmpDir, "disk-arts")
        yield* Runner.run(plan, { artifactsDir }).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: tinyLimitDisk,
              cwd: tmpDir,
              maxInlineArtifactBytes: 5,
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )
        const limitDiskBundle = extractEmbeddedBundle(yield* fs.readFileString(tinyLimitDisk))
        const diskRes = limitDiskBundle.report.results[0]!
        const diskArtRef = diskRes.artifacts[0]!
        assert.isDefined(diskArtRef.path)
        assert.isTrue(diskArtRef.path!.startsWith("disk-arts/"))
        assert.isUndefined(limitDiskBundle.artifacts)

        // Verify HtmlReportError exposes reason via .message
        const missingErr = yield* HtmlReporter.loadTemplateHtml({
          templatePath: pathSvc.join(tmpDir, "does-not-exist.html")
        }).pipe(Effect.flip)
        assert.strictEqual(missingErr._tag, "HtmlReportError")
        assert.strictEqual(missingErr.message, missingErr.reason)
        assert.include(missingErr.message, "does-not-exist.html")

        // Verify explicit runUrl/job metadata and rejection of non-http(s) runUrl
        const ciMetaOut = pathSvc.join(tmpDir, "ci-meta.html")
        const okPlan = Runner.plan({ specs: Spec.testSync("ok", () => Assert.isTrue(true)) })
        yield* Runner.run(okPlan).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: ciMetaOut,
              cwd: tmpDir,
              runUrl: "https://github.com/fiws/kurogo/actions/runs/12345",
              job: "verify",
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )
        const ciMetaBundle = extractEmbeddedBundle(yield* fs.readFileString(ciMetaOut))
        assert.strictEqual(ciMetaBundle.meta.runUrl, "https://github.com/fiws/kurogo/actions/runs/12345")
        assert.strictEqual(ciMetaBundle.meta.job, "verify")

        const unsafeMetaOut = pathSvc.join(tmpDir, "unsafe-meta.html")
        yield* Runner.run(okPlan).pipe(
          Effect.provide(
            HtmlReporter.layer({
              outputPath: unsafeMetaOut,
              cwd: tmpDir,
              runUrl: "javascript:alert(1)",
              templateHtml: minimalTemplate,
              quiet: true
            })
          )
        )
        const unsafeMetaBundle = extractEmbeddedBundle(yield* fs.readFileString(unsafeMetaOut))
        assert.isUndefined(unsafeMetaBundle.meta.runUrl)
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("supports --html in Runner.parseArgs, Runner.formatHelp, and Runner.runCli", () =>
    Effect.gen(function*() {
      const parsed = Runner.parseArgs(["--html", "out/report.html", "--json"])
      assert.strictEqual(parsed.html, "out/report.html")
      assert.isTrue(parsed.json)
      assert.deepStrictEqual(parsed.errors, [])
      assert.include(Runner.formatHelp(), "--html <path>")

      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-runcli-html-" })
      const outFile = pathSvc.join(tmpDir, "cli.html")

      const plan = Runner.plan({
        specs: Spec.testSync("cli pass", () => Assert.strictEquals(2 + 2, 4))
      })

      // 1. With NodeServices (FileSystem + Path) + --json --html -> pure JSON stdout + HTML file written
      const { report, stdout } = yield* Effect.gen(function*() {
        const rep = yield* Runner.runCli(plan, {
          argv: ["--json", "--html", outFile],
          setExitCode: false
        })
        const lines = (yield* TestConsole.logLines).map(String).join("\n")
        return { report: rep, stdout: lines }
      }).pipe(Effect.provide(Layer.fresh(TestConsole.layer)))

      assert.strictEqual(report.passed, 1)
      const jsonOut = JSON.parse(stdout) as { readonly passed: number }
      assert.strictEqual(jsonOut.passed, 1)
      const bundle = extractEmbeddedBundle(yield* fs.readFileString(outFile))
      assert.strictEqual(bundle.report.passed, 1)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("surfaces PreRunViolation when Runner.runCli --html is called without FileSystem/Path", () =>
    Effect.gen(function*() {
      const plan = Runner.plan({
        specs: Spec.testSync("pass", () => Assert.isTrue(true))
      })
      const report = yield* Runner.runCli(plan, {
        argv: ["--html", "report.html"],
        reporter: Reporter.silent,
        setExitCode: false
      })
      assert.strictEqual(report.preRunFailures.length, 1)
      assert.strictEqual(report.preRunFailures[0]?._tag, "PreRunViolation")
      assert.include(report.preRunFailures[0]?.message ?? "", "FileSystem")
    }))

  it.effect("reads CI git metadata through Effect ConfigProvider", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-config-" })
      const outFile = pathSvc.join(tmpDir, "config-meta.html")

      const plan = Runner.plan({
        specs: Spec.testSync("passes", () => Assert.strictEquals(1, 1))
      })

      yield* Runner.run(plan).pipe(
        Effect.provide(
          HtmlReporter.layer({
            outputPath: outFile,
            cwd: tmpDir,
            templateHtml: minimalTemplate,
            quiet: true
          })
        ),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              GITHUB_HEAD_REF: "feat/config-provider",
              GITHUB_SHA: "abcdef1234567890abcdef1234567890abcdef12"
            })
          )
        )
      )

      const bundle = extractEmbeddedBundle(yield* fs.readFileString(outFile))
      assert.strictEqual(bundle.meta.branch, "feat/config-provider")
      assert.strictEqual(bundle.meta.commit, "abcdef1")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("relativizes file:// and cwd-prefixed site and callSite paths in ReportBundle", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-relsite-" })
      const outFile = pathSvc.join(tmpDir, "relsite.html")
      const repoCwd = "/home/runner/work/kurogo/kurogo"

      const reporter = yield* Reporter.TestReporter.pipe(
        Effect.provide(
          HtmlReporter.layer({
            outputPath: outFile,
            cwd: repoCwd,
            templateHtml: minimalTemplate,
            quiet: true
          })
        )
      )

      yield* reporter.onEvent({
        _tag: "RunStarted",
        totalTests: 1,
        workers: 1
      })

      yield* reporter.onEvent({
        _tag: "RunFinished",
        report: {
          passed: 0,
          flaky: 0,
          failed: 1,
          skipped: 0,
          blocked: 0,
          total: 1,
          durationMs: 12,
          preRunFailures: [],
          teardownFailures: [],
          results: [{
            id: "t-rel",
            path: ["suite", "relativizes"],
            name: "relativizes",
            tags: [],
            site: "file:///home/runner/work/kurogo/kurogo/packages/kurogo/test/pilot/runner-self.spec.ts:60:10",
            status: "failed",
            attempts: 2,
            durationMs: 12,
            assertionCount: 1,
            failure: {
              _tag: "AssertionFailure",
              phase: "execution",
              operator: "strictEquals",
              expected: "1",
              actual: "2",
              callSite: "fn (file:///home/runner/work/kurogo/kurogo/packages/kurogo/test/a.spec.ts:15:4)",
              message: "mismatch"
            },
            priorFailures: [{
              attempt: 1,
              durationMs: 5,
              failure: {
                _tag: "InvariantViolation",
                phase: "invariant-check",
                reasons: [{
                  _tag: "UnawaitedOperation",
                  operations: [{
                    kind: "play-step",
                    label: "click",
                    callSite: "/home/runner/work/kurogo/kurogo/packages/kurogo/test/b.spec.ts:22:7"
                  }]
                }],
                message: "unawaited"
              },
              steps: [{
                kind: "step",
                label: "outer",
                status: "failed",
                durationMs: 5,
                callSite: "file:///home/runner/work/kurogo/kurogo/packages/kurogo/test/b.spec.ts:20:3",
                children: []
              }],
              artifacts: []
            }],
            steps: [{
              kind: "step",
              label: "check",
              status: "failed",
              durationMs: 12,
              callSite: "file:///home/runner/work/kurogo/kurogo/packages/kurogo/test/a.spec.ts:14:2",
              children: []
            }],
            artifacts: []
          }]
        }
      })

      const bundle = extractEmbeddedBundle(yield* fs.readFileString(outFile))
      const res = bundle.report.results[0]!
      assert.strictEqual(res.site, "packages/kurogo/test/pilot/runner-self.spec.ts:60:10")
      assert.strictEqual(res.steps[0]?.callSite, "packages/kurogo/test/a.spec.ts:14:2")
      assert.strictEqual(
        res.failure?._tag === "AssertionFailure" ? res.failure.callSite : undefined,
        "fn (packages/kurogo/test/a.spec.ts:15:4)"
      )
      const prior = res.priorFailures?.[0]
      assert.strictEqual(prior?.steps[0]?.callSite, "packages/kurogo/test/b.spec.ts:20:3")
      const invReason = prior?.failure._tag === "InvariantViolation" ? prior.failure.reasons[0] : undefined
      assert.strictEqual(
        invReason?._tag === "UnawaitedOperation" ? invReason.operations[0]?.callSite : undefined,
        "packages/kurogo/test/b.spec.ts:22:7"
      )
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect(
    "deduplicates colliding/empty Spec.attach filenames on disk and round-trips annotations, notes, and attachments in HtmlReporter",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-attach-" })
        const artifactsDir = pathSvc.join(dir, "artifacts")
        const outFile = pathSvc.join(dir, "report.html")

        const mutableBytes = new Uint8Array([10, 20, 30])
        const spec = Spec.suite("attach", [
          Spec.test("deduplicates names and snapshots bytes", () =>
            Effect.gen(function*() {
              yield* Spec.annotate({ userId: 42, secret: Redacted.make("pw") })
              yield* Spec.note("step one", { ok: true })
              yield* Spec.attach("response.json", { seq: 1 })
              yield* Spec.attach("response.json", { seq: 2 })
              yield* Spec.attach("   ", mutableBytes)
              mutableBytes[0] = 99
              Assert.strictEquals(1, 2)
            }))
        ])

        const report = yield* Runner.run(Runner.plan({ specs: [spec] }), { artifactsDir }).pipe(
          Effect.provide(HtmlReporter.layer({ outputPath: outFile, cwd: dir }))
        )

        const res = report.results[0]!
        assert.strictEqual(res.status, "failed")
        assert.deepStrictEqual(
          res.artifacts.map((a) => a.name),
          ["response.json", "response-2.json", "attachment"]
        )
        const paths = res.artifacts.map((a) => a.path)
        assert.strictEqual(new Set(paths).size, 3)

        const firstContent = JSON.parse(yield* fs.readFileString(paths[0]!)) as { readonly seq: number }
        const secondContent = JSON.parse(yield* fs.readFileString(paths[1]!)) as { readonly seq: number }
        const binContent = yield* fs.readFile(paths[2]!)
        assert.strictEqual(firstContent.seq, 1)
        assert.strictEqual(secondContent.seq, 2)
        assert.deepStrictEqual(Array.from(binContent), [10, 20, 30])

        const bundle = extractEmbeddedBundle(yield* fs.readFileString(outFile))
        const bundledRes = bundle.report.results[0]!
        assert.strictEqual(bundledRes.annotations?.userId, "42")
        assert.strictEqual(bundledRes.annotations?.secret, "<redacted>")
        assert.strictEqual(bundledRes.notes?.[0]?.message, "step one")
        assert.strictEqual(Object.keys(bundle.artifacts ?? {}).length, 3)
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("round-trips TestResult.ariaSnapshot, FailedAttempt.ariaSnapshot, and PlayStepFailure.failedRequests", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-html-aria-" })
      const outFile = pathSvc.join(dir, "report.html")

      const ariaSnapshot = "- main:\n  - heading \"Checkout\" [level=1]\n  - button \"Pay\""
      const priorAria = "- main:\n  - heading \"Retry 1\" [level=1]"
      const failedRequests = ["POST https://api.test/orders -> 500 Internal Server Error"]

      const reporter = yield* Reporter.TestReporter.pipe(
        Effect.provide(
          HtmlReporter.layer({
            outputPath: outFile,
            cwd: dir,
            templateHtml: minimalTemplate,
            quiet: true
          })
        )
      )
      yield* reporter.onEvent({ _tag: "RunStarted", totalTests: 1, workers: 1 })
      yield* reporter.onEvent({
        _tag: "RunFinished",
        report: {
          passed: 0,
          flaky: 0,
          failed: 1,
          skipped: 0,
          blocked: 0,
          total: 1,
          durationMs: 50,
          preRunFailures: [],
          teardownFailures: [],
          results: [{
            id: "t-aria",
            path: ["checkout", "pays"],
            name: "pays",
            tags: [],
            site: "test/checkout.spec.ts:12:3",
            status: "failed",
            attempts: 2,
            durationMs: 50,
            assertionCount: 1,
            failure: {
              _tag: "PlayStepFailure",
              phase: "execution",
              stepIndex: 1,
              stepLabel: "click Pay",
              transcript: [],
              pendingRequests: [],
              failedRequests,
              pageErrors: [],
              consoleErrors: [],
              message: "Play failed at step 1: click Pay"
            },
            ariaSnapshot,
            priorFailures: [{
              attempt: 1,
              durationMs: 20,
              failure: {
                _tag: "AssertionFailure",
                phase: "execution",
                operator: "Assert.fail",
                expected: "",
                actual: "first",
                message: "first"
              },
              ariaSnapshot: priorAria,
              steps: [],
              artifacts: []
            }],
            steps: [],
            artifacts: []
          }]
        }
      })

      const bundle = extractEmbeddedBundle(yield* fs.readFileString(outFile))
      const res = bundle.report.results[0]!
      assert.strictEqual(res.ariaSnapshot, ariaSnapshot)
      assert.strictEqual(res.priorFailures?.[0]?.ariaSnapshot, priorAria)
      assert.strictEqual(res.failure?._tag, "PlayStepFailure")
      if (res.failure?._tag === "PlayStepFailure") {
        assert.deepStrictEqual(res.failure.failedRequests, failedRequests)
      }
    }).pipe(Effect.provide(NodeServices.layer)))
})
