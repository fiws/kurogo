import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Exit, FileSystem, Layer, Path, Runtime, Stdio, Stream } from "effect"
import { CliOutput } from "effect/cli"
import { ChildProcess } from "effect/process"
import * as Socket from "effect/socket/Socket"
import { TestConsole } from "effect/testing"
import * as Main from "kurogo/internal/cli/main"
import * as Manifest from "kurogo/internal/cli/manifest"
import * as CliRuntime from "kurogo/internal/cli/runtime"
import { fileURLToPath } from "node:url"

const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url))
const kurogoPkgDir = fileURLToPath(new URL("..", import.meta.url))

const exitCodeOf = (exit: Exit.Exit<void, unknown>): number =>
  Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause))

/**
 * Sets up a temp workspace with `node_modules` symlinks so `import ... from "kurogo/testing"`
 * and `import ... from "effect"` resolve identically to a real user project.
 */
const makeTempProject = Effect.fnUntraced(function*(prefix = "kurogo-cli-") {
  const fs = yield* FileSystem.FileSystem
  const pathSvc = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix })
  const nm = pathSvc.join(dir, "node_modules")
  yield* fs.makeDirectory(nm, { recursive: true })
  yield* fs.symlink(kurogoPkgDir, pathSvc.join(nm, "kurogo"))
  yield* fs.symlink(pathSvc.join(repoRoot, "node_modules/effect"), pathSvc.join(nm, "effect"))
  yield* fs.symlink(pathSvc.join(repoRoot, "node_modules/@effect"), pathSvc.join(nm, "@effect"))
  yield* fs.writeFileString(
    pathSvc.join(dir, "package.json"),
    JSON.stringify({ name: "tmp-kurogo-project", private: true, type: "module" }, null, 2) + "\n"
  )
  return dir
})

const runCliInProcess = Effect.fnUntraced(function*(
  cwd: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = {}
) {
  return yield* Effect.gen(function*() {
    const exit = yield* Effect.exit(Main.run)
    const stdout = (yield* TestConsole.logLines).map(String).join("\n")
    const stderr = (yield* TestConsole.errorLines).map(String).join("\n")
    return { exit, exitCode: exitCodeOf(exit), stdout, stderr } as const
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(TestConsole.layer),
        CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
        NodeServices.layer,
        Socket.layerWebSocketConstructorGlobal,
        Stdio.layerTest({ args: Effect.succeed(args) })
      )
    ),
    Effect.provideService(CliRuntime.CliRuntimeRef, {
      cwd,
      env,
      binPath,
      execPath: process.execPath,
      execArgv: process.execArgv
    })
  )
})

const runBin = Effect.fnUntraced(function*(
  cwd: string,
  args: ReadonlyArray<string>,
  envOverrides?: Readonly<Record<string, string | undefined>> | undefined
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CI: undefined,
    GITHUB_ACTIONS: undefined,
    GITHUB_STEP_SUMMARY: undefined,
    TERN_TSP: "0",
    ...envOverrides
  }
  const handle = yield* ChildProcess.make(process.execPath, [binPath, ...args], {
    cwd,
    env
  })
  return yield* Effect.all({
    exitCode: handle.exitCode,
    stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
    stderr: Stream.mkString(Stream.decodeText(handle.stderr))
  }, { concurrency: "unbounded" })
})

describe("kurogo CLI manifest helpers", () => {
  it("generates deterministic, reserved-word-safe, collision-free camelCase identifiers", () => {
    const used = new Set<string>()
    assert.strictEqual(Manifest.toSpecIdentifier("./cart.spec.ts", used), "cart")
    assert.strictEqual(Manifest.toSpecIdentifier("./checkout/place-order.spec.ts", used), "checkoutPlaceOrder")
    assert.strictEqual(Manifest.toSpecIdentifier("./123-edge.spec.ts", used), "_123Edge")
    assert.strictEqual(Manifest.toSpecIdentifier("./default.spec.ts", used), "defaultSpec")
    assert.strictEqual(Manifest.toSpecIdentifier("./specs.spec.ts", used), "specsSpec")
    assert.strictEqual(Manifest.toSpecIdentifier("./foo-bar.spec.ts", used), "fooBar")
    assert.strictEqual(Manifest.toSpecIdentifier("./foo_bar.spec.ts", used), "fooBar_2")
  })

  it.effect("formats ts, js, and none import specifiers and renders single/multi-line manifests", () =>
    Effect.gen(function*() {
      const pathSvc = yield* Path.Path
      assert.strictEqual(
        Manifest.formatImportSpecifier(pathSvc, "/repo/test", "/repo/test/checkout.spec.ts", "ts"),
        "./checkout.spec.ts"
      )
      assert.strictEqual(
        Manifest.formatImportSpecifier(pathSvc, "/repo/test", "/repo/test/checkout.spec.ts", "js"),
        "./checkout.spec.js"
      )
      assert.strictEqual(
        Manifest.formatImportSpecifier(pathSvc, "/repo/test", "/repo/test/checkout.spec.ts", "none"),
        "./checkout.spec"
      )
      assert.strictEqual(
        Manifest.formatImportSpecifier(pathSvc, "/repo/test/gen", "/repo/test/a/b.spec.ts", "ts"),
        "../a/b.spec.ts"
      )

      assert.strictEqual(
        Manifest.renderManifest([]),
        "// Generated by `kurogo test`. Do not edit manually.\n\nexport const specs = [] as const\n"
      )
      assert.strictEqual(
        Manifest.renderManifest([
          {
            identifier: "cart",
            importSpecifier: "./cart.spec.ts",
            relativeToConfig: "test/cart.spec.ts",
            absPath: "/repo/test/cart.spec.ts"
          }
        ]),
        [
          "// Generated by `kurogo test`. Do not edit manually.",
          `import cart from "./cart.spec.ts"`,
          "",
          "export const specs = [cart] as const",
          ""
        ].join("\n")
      )
    }).pipe(Effect.provide(NodeServices.layer)))
})

describe("kurogo init & kurogo test", () => {
  it.effect("bootstraps with kurogo init (--browser none), refuses clobbering without --force, and passes kurogo test", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const projectDir = yield* makeTempProject("kurogo-init-")

      const initRes = yield* runCliInProcess(projectDir, ["init", "--browser", "none"])
      assert.strictEqual(initRes.exitCode, 0)
      assert.include(initRes.stdout, "created test/example.spec.ts")
      assert.include(initRes.stdout, "created test/specs.gen.ts")
      assert.include(initRes.stdout, "created kurogo.config.ts")

      const manifest = yield* fs.readFileString(pathSvc.join(projectDir, "test/specs.gen.ts"))
      assert.include(manifest, `import example from "./example.spec.ts"`)
      assert.include(manifest, "export const specs = [example] as const")

      // Refuses overwrite without --force
      const secondInit = yield* runCliInProcess(projectDir, ["init", "--browser", "none"])
      assert.strictEqual(secondInit.exitCode, 1)
      assert.include(secondInit.stderr, "--force")

      // Running real `kurogo test --json` executes the bootstrapped spec and passes
      const testRes = yield* runBin(projectDir, ["test", "--json"])
      assert.strictEqual(testRes.exitCode, 0, testRes.stderr)
      const report = JSON.parse(testRes.stdout) as { readonly passed: number; readonly failed: number }
      assert.strictEqual(report.passed, 1)
      assert.strictEqual(report.failed, 0)

      // --force overwrites config with firefox + custom dir + js import extensions
      const forceRes = yield* runCliInProcess(projectDir, [
        "init",
        "--dir",
        "e2e",
        "--browser",
        "firefox",
        "--import-extension",
        "js",
        "--force"
      ])
      assert.strictEqual(forceRes.exitCode, 0)
      const firefoxConfig = yield* fs.readFileString(pathSvc.join(projectDir, "kurogo.config.ts"))
      assert.include(firefoxConfig, "PlayFixture.firefox()")
      assert.include(firefoxConfig, `./e2e/specs.gen.js`)
      assert.include(firefoxConfig, `importExtension: "js"`)
      const firefoxManifest = yield* fs.readFileString(pathSvc.join(projectDir, "e2e/specs.gen.ts"))
      assert.include(firefoxManifest, `import example from "./example.spec.js"`)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("adopts existing spec files during kurogo init without adding example.spec.ts", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const projectDir = yield* makeTempProject("kurogo-init-existing-")

      yield* fs.makeDirectory(pathSvc.join(projectDir, "test"), { recursive: true })
      yield* fs.writeFileString(
        pathSvc.join(projectDir, "test/math.spec.ts"),
        [
          `import * as Assert from "effect/testing/Assert"`,
          `import { Spec } from "kurogo/testing"`,
          `export default Spec.testSync("one plus one", () => Assert.strictEquals(1 + 1, 2))`,
          ""
        ].join("\n")
      )

      const initRes = yield* runCliInProcess(projectDir, ["init", "--browser", "none"])
      assert.strictEqual(initRes.exitCode, 0, initRes.stderr)
      assert.isFalse(yield* fs.exists(pathSvc.join(projectDir, "test/example.spec.ts")))
      const manifest = yield* fs.readFileString(pathSvc.join(projectDir, "test/specs.gen.ts"))
      assert.include(manifest, `import math from "./math.spec.ts"`)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect(
    "auto-syncs manifests and re-execs in dev, enforces freshness in CI, and supports --check --json and positional file filtering",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-sync-")

        const initRes = yield* runCliInProcess(projectDir, ["init", "--browser", "none"])
        assert.strictEqual(initRes.exitCode, 0, initRes.stderr)

        // 1. Add a new nested spec file — dev `kurogo test --json` auto-updates manifest, re-execs, and runs both!
        yield* fs.makeDirectory(pathSvc.join(projectDir, "test/nested"), { recursive: true })
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/nested/billing.spec.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `export default Spec.suite("billing", [`,
            `  Spec.testSync("computes total", () => Assert.strictEquals(10 + 5, 15))`,
            `])`,
            ""
          ].join("\n")
        )

        const devRun = yield* runBin(projectDir, ["test", "--json"])
        assert.strictEqual(devRun.exitCode, 0, devRun.stderr)
        const devReport = JSON.parse(devRun.stdout) as { readonly passed: number; readonly total: number }
        assert.strictEqual(devReport.total, 2)
        assert.strictEqual(devReport.passed, 2)

        const updatedManifest = yield* fs.readFileString(pathSvc.join(projectDir, "test/specs.gen.ts"))
        assert.include(updatedManifest, `import nestedBilling from "./nested/billing.spec.ts"`)

        // 2. Positional file & directory filtering through the full config plan
        const fileFiltered = yield* runBin(projectDir, ["test", "--json", "test/nested/billing.spec.ts"])
        assert.strictEqual(fileFiltered.exitCode, 0, fileFiltered.stderr)
        const fileReport = JSON.parse(fileFiltered.stdout) as {
          readonly total: number
          readonly results: ReadonlyArray<{ readonly name: string }>
        }
        assert.strictEqual(fileReport.total, 1)
        assert.strictEqual(fileReport.results[0]?.name, "computes total")

        const dirFiltered = yield* runBin(projectDir, ["test", "--list", "--json", "test/nested"])
        assert.strictEqual(dirFiltered.exitCode, 0, dirFiltered.stderr)
        const listReport = JSON.parse(dirFiltered.stdout) as {
          readonly total: number
          readonly tests: ReadonlyArray<{ readonly name: string }>
        }
        assert.strictEqual(listReport.total, 1)
        assert.strictEqual(listReport.tests[0]?.name, "computes total")

        // 3. Add another spec file and run under CI=true — must fail without modifying manifest
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/checkout.spec.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `export default Spec.testSync("checkout ok", () => Assert.isTrue(true))`,
            ""
          ].join("\n")
        )

        const ciRun = yield* runBin(projectDir, ["test"], { CI: "true" })
        assert.strictEqual(ciRun.exitCode, 1)
        assert.include(ciRun.stderr, `Manifest "test/specs.gen.ts" is stale`)
        assert.include(ciRun.stderr, "test/checkout.spec.ts")
        assert.include(ciRun.stderr, "--sync-only")

        const manifestAfterCi = yield* fs.readFileString(pathSvc.join(projectDir, "test/specs.gen.ts"))
        assert.notInclude(manifestAfterCi, "checkout.spec.ts")

        // 4. --check --json reports structured stale details without writing
        const checkStale = yield* runBin(projectDir, ["test", "--check", "--json"])
        assert.strictEqual(checkStale.exitCode, 1)
        const staleJson = JSON.parse(checkStale.stdout) as Manifest.CheckReport
        assert.isFalse(staleJson.ok)
        assert.strictEqual(staleJson.manifests[0]?.status, "stale")
        assert.deepStrictEqual(staleJson.manifests[0]?.added, ["test/checkout.spec.ts"])

        // 5. --sync-only updates manifest without running tests; subsequent --check --json passes
        const syncOnly = yield* runBin(projectDir, ["test", "--sync-only"])
        assert.strictEqual(syncOnly.exitCode, 0, syncOnly.stderr)
        assert.include(syncOnly.stdout, "updated test/specs.gen.ts")

        const checkClean = yield* runBin(projectDir, ["test", "--check", "--json"])
        assert.strictEqual(checkClean.exitCode, 0, checkClean.stderr)
        const cleanJson = JSON.parse(checkClean.stdout) as Manifest.CheckReport
        assert.isTrue(cleanJson.ok)
        assert.strictEqual(cleanJson.manifests[0]?.status, "up-to-date")
        assert.strictEqual(cleanJson.manifests[0]?.specCount, 3)

        // 6. Deleting a spec file fails with clear hint in CI, and auto-recovers in dev!
        yield* fs.remove(pathSvc.join(projectDir, "test/checkout.spec.ts"))

        const ciDeleted = yield* runBin(projectDir, ["test"], { CI: "true" })
        assert.strictEqual(ciDeleted.exitCode, 1)
        assert.include(ciDeleted.stderr, "deleted or moved spec file")
        assert.include(ciDeleted.stderr, "--sync-only")

        const devRecovered = yield* runBin(projectDir, ["test", "--json"])
        assert.strictEqual(devRecovered.exitCode, 0, devRecovered.stderr)
        const recoveredReport = JSON.parse(devRecovered.stdout) as { readonly passed: number; readonly total: number }
        assert.strictEqual(recoveredReport.total, 2)
        assert.strictEqual(recoveredReport.passed, 2)
        const manifestAfterDelete = yield* fs.readFileString(pathSvc.join(projectDir, "test/specs.gen.ts"))
        assert.notInclude(manifestAfterDelete, "checkout.spec.ts")
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it.effect("aggregates invalid default-export diagnostics with exact agent fix hints", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const pathSvc = yield* Path.Path
      const projectDir = yield* makeTempProject("kurogo-invalid-exports-")

      const initRes = yield* runCliInProcess(projectDir, ["init", "--browser", "none"])
      assert.strictEqual(initRes.exitCode, 0, initRes.stderr)

      yield* fs.writeFileString(
        pathSvc.join(projectDir, "test/named-only.spec.ts"),
        [
          `import * as Assert from "effect/testing/Assert"`,
          `import { Spec } from "kurogo/testing"`,
          `export const namedSpec = Spec.testSync("named", () => Assert.isTrue(true))`,
          ""
        ].join("\n")
      )
      yield* fs.writeFileString(
        pathSvc.join(projectDir, "test/empty.spec.ts"),
        `export const helper = 42\n`
      )

      const checkRes = yield* runBin(projectDir, ["test", "--check", "--json"])
      assert.strictEqual(checkRes.exitCode, 1)
      const report = JSON.parse(checkRes.stdout) as Manifest.CheckReport
      assert.isFalse(report.ok)
      assert.strictEqual(report.manifests[0]?.status, "invalid")
      const issues = report.manifests[0]?.issues ?? []
      assert.strictEqual(issues.length, 2)
      const namedIssue = issues.find((i) => i.file === "test/named-only.spec.ts")
      const emptyIssue = issues.find((i) => i.file === "test/empty.spec.ts")
      assert.isDefined(namedIssue)
      assert.include(namedIssue.message, `found named Spec export "namedSpec"`)
      assert.include(namedIssue.message, "export default")
      assert.isDefined(emptyIssue)
      assert.include(emptyIssue.message, "no Spec exports found")
    }).pipe(Effect.provide(NodeServices.layer)), 30_000)

  it.effect(
    "enforces checkFiles unimported-file guardrail, supports custom layer and bare RunPlan, and prints helpful error hints",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-checkfiles-")

        // 1. Missing config gives `kurogo init` hint
        const noCfg = yield* runCliInProcess(projectDir, ["test"])
        assert.strictEqual(noCfg.exitCode, 1)
        assert.include(noCfg.stderr, "kurogo init")

        // 2. Config with custom service layer + checkFiles guardrail (no generated manifest)
        yield* fs.makeDirectory(pathSvc.join(projectDir, "test"), { recursive: true })
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/service.ts"),
          [
            `import { Context } from "effect"`,
            `export class Greeting extends Context.Service<Greeting, string>()("tmp/Greeting") {}`,
            ""
          ].join("\n")
        )
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/included.spec.ts"),
          [
            `import { Effect } from "effect"`,
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `import { Greeting } from "./service.ts"`,
            `export const includedSpec = Spec.suite("included", [`,
            `  Spec.test("reads custom layer", () => Effect.map(Greeting, (g) => Assert.strictEquals(g, "hello")))`,
            `])`,
            ""
          ].join("\n")
        )
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "kurogo.config.ts"),
          [
            `import { Layer } from "effect"`,
            `import { Runner } from "kurogo/testing"`,
            `import { includedSpec } from "./test/included.spec.ts"`,
            `import { Greeting } from "./test/service.ts"`,
            `export default Runner.defineConfig({`,
            `  plan: Runner.plan({ specs: includedSpec }),`,
            `  layer: Layer.succeed(Greeting, "hello"),`,
            `  checkFiles: ["test/**/*.spec.ts"]`,
            `})`,
            ""
          ].join("\n")
        )

        const okRun = yield* runBin(projectDir, ["test", "--json"])
        assert.strictEqual(okRun.exitCode, 0, okRun.stderr)
        const okJson = JSON.parse(okRun.stdout) as { readonly passed: number }
        assert.strictEqual(okJson.passed, 1)

        // Add a forgotten spec file — checkFiles catches it even when --filter is passed!
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/forgotten.spec.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `export default Spec.testSync("forgotten", () => Assert.isTrue(true))`,
            ""
          ].join("\n")
        )

        const checkFailed = yield* runBin(projectDir, ["test", "--check", "--json"])
        assert.strictEqual(checkFailed.exitCode, 1)
        const checkJson = JSON.parse(checkFailed.stdout) as Manifest.CheckReport
        assert.isFalse(checkJson.ok)
        assert.deepStrictEqual(checkJson.unimportedFiles, ["test/forgotten.spec.ts"])

        const filteredRun = yield* runBin(projectDir, ["test", "--json", "-f", "included"])
        assert.strictEqual(filteredRun.exitCode, 1)
        const filteredJson = JSON.parse(filteredRun.stdout) as {
          readonly preRunFailures: ReadonlyArray<{ readonly _tag: string; readonly message: string }>
        }
        assert.strictEqual(filteredJson.preRunFailures[0]?._tag, "PreRunViolation")
        assert.include(filteredJson.preRunFailures[0]?.message ?? "", "test/forgotten.spec.ts")

        // 3. Bare `export default Runner.plan(...)` config also works
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "bare.config.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Runner, Spec } from "kurogo/testing"`,
            `export default Runner.plan({ specs: Spec.testSync("bare ok", () => Assert.isTrue(true)) })`,
            ""
          ].join("\n")
        )
        const bareRun = yield* runBin(projectDir, ["test", "--config", "bare.config.ts", "--json"])
        assert.strictEqual(bareRun.exitCode, 0, bareRun.stderr)
        assert.strictEqual((JSON.parse(bareRun.stdout) as { readonly passed: number }).passed, 1)

        // 4. Missing *.gen.ts import prints recovery hint
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "broken.config.ts"),
          [
            `import { Runner, Spec } from "kurogo/testing"`,
            `import { specs } from "./test/missing.gen.ts"`,
            `export default Runner.defineConfig({ plan: Runner.plan({ specs: Spec.merge(specs) }) })`,
            ""
          ].join("\n")
        )
        const brokenRes = yield* runBin(projectDir, ["test", "--config", "broken.config.ts"])
        assert.strictEqual(brokenRes.exitCode, 1)
        assert.include(brokenRes.stderr, "missing generated manifest")
        assert.include(brokenRes.stderr, "export const specs = [] as const")

        // 5. --html and --reporter html emit standalone HTML reports (and --json --html keeps stdout pure JSON)
        const jsonHtmlRun = yield* runBin(projectDir, [
          "test",
          "--config",
          "bare.config.ts",
          "--json",
          "--html",
          "reports/cli-report.html"
        ])
        assert.strictEqual(jsonHtmlRun.exitCode, 0, jsonHtmlRun.stderr)
        assert.strictEqual((JSON.parse(jsonHtmlRun.stdout) as { readonly passed: number }).passed, 1)
        const cliReportHtml = yield* fs.readFileString(pathSvc.join(projectDir, "reports/cli-report.html"))
        assert.include(cliReportHtml, "<script id=\"kurogo-report\" type=\"application/json\">")
        assert.include(cliReportHtml, "\"command\":\"kurogo test --html reports/cli-report.html --json\"")

        const htmlOnlyRun = yield* runBin(projectDir, [
          "test",
          "--config",
          "bare.config.ts",
          "--reporter",
          "html"
        ])
        assert.strictEqual(htmlOnlyRun.exitCode, 0, htmlOnlyRun.stderr)
        assert.include(htmlOnlyRun.stdout, "HTML report: kurogo-report.html")
        assert.isTrue(yield* fs.exists(pathSvc.join(projectDir, "kurogo-report.html")))

        // --reporter silent --html stays quiet on stdout and shell-quotes spaced flags in display command
        const silentHtmlRun = yield* runBin(projectDir, [
          "test",
          "--config",
          "bare.config.ts",
          "--reporter",
          "silent",
          "--filter",
          "bare ok",
          "--html",
          "reports/silent.html"
        ])
        assert.strictEqual(silentHtmlRun.exitCode, 0, silentHtmlRun.stderr)
        assert.strictEqual(silentHtmlRun.stdout.trim(), "")
        const silentHtml = yield* fs.readFileString(pathSvc.join(projectDir, "reports/silent.html"))
        assert.include(silentHtml, `\\"bare ok\\"`)

        // Missing HTML template surfaces HtmlReportError.reason clearly on stderr
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "bad-html.config.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { HtmlReporter, Runner, Spec } from "kurogo/testing"`,
            `export default Runner.defineConfig({`,
            `  plan: Runner.plan({ specs: Spec.testSync("ok", () => Assert.isTrue(true)) }),`,
            `  reporter: HtmlReporter.layer({ templatePath: "./missing-template.html" })`,
            `})`,
            ""
          ].join("\n")
        )
        const badTemplateRun = yield* runBin(projectDir, ["test", "--config", "bad-html.config.ts"])
        assert.strictEqual(badTemplateRun.exitCode, 1)
        assert.include(badTemplateRun.stderr, "missing-template.html")

        // --reporter github and auto-composition under GITHUB_ACTIONS=true emit annotations + Step Summary
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "fail-gh.config.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Runner, Spec } from "kurogo/testing"`,
            `export default Runner.plan({ specs: Spec.testSync("gh fail", () => Assert.strictEquals("a", "b")) })`,
            ""
          ].join("\n")
        )
        const ghSummary = pathSvc.join(projectDir, "gh-summary.md")
        const ghReporterRun = yield* runBin(
          projectDir,
          [
            "test",
            "--config",
            "fail-gh.config.ts",
            "--reporter",
            "github",
            "--report-url",
            "https://reports.example.com/pr-9/index.html"
          ],
          { GITHUB_STEP_SUMMARY: ghSummary }
        )
        assert.strictEqual(ghReporterRun.exitCode, 1)
        assert.include(ghReporterRun.stdout, "::error ")
        assert.include(ghReporterRun.stdout, "title=gh fail")
        const ghSummaryText = yield* fs.readFileString(ghSummary)
        assert.include(ghSummaryText, "https://reports.example.com/pr-9/index.html#overview")
        assert.include(ghSummaryText, "gh fail")

        // Auto-composition under GITHUB_ACTIONS=true (and opt-out via KUROGO_GITHUB_ANNOTATIONS=0)
        const autoSummary = pathSvc.join(projectDir, "auto-summary.md")
        const autoGhRun = yield* runBin(
          projectDir,
          ["test", "--config", "fail-gh.config.ts"],
          { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: autoSummary }
        )
        assert.strictEqual(autoGhRun.exitCode, 1)
        assert.include(autoGhRun.stdout, "::error ")
        assert.isTrue(yield* fs.exists(autoSummary))

        const optOutSummary = pathSvc.join(projectDir, "optout-summary.md")
        const optOutRun = yield* runBin(
          projectDir,
          ["test", "--config", "fail-gh.config.ts"],
          { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: optOutSummary, KUROGO_GITHUB_ANNOTATIONS: "0" }
        )
        assert.strictEqual(optOutRun.exitCode, 1)
        assert.notInclude(optOutRun.stdout, "::error ")
        assert.isFalse(yield* fs.exists(optOutSummary))

        // 6. Unknown CLI flag exits with code 2
        const badFlag = yield* runBin(projectDir, ["test", "--not-a-real-flag"])
        assert.strictEqual(badFlag.exitCode, 2)
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  )

  it("detects active Node loaders and formats actionable loader hints", () => {
    assert.isFalse(CliRuntime.hasNodeLoader([], {}))
    assert.isTrue(CliRuntime.hasNodeLoader(["--import", "tsx"], {}))
    assert.isTrue(CliRuntime.hasNodeLoader(["--import=tsx"], {}))
    assert.isTrue(CliRuntime.hasNodeLoader(["--loader", "tsx"], {}))
    assert.isTrue(CliRuntime.hasNodeLoader(["-r", "dotenv/config"], {}))
    assert.isTrue(CliRuntime.hasNodeLoader([], { NODE_OPTIONS: "--import tsx" }))
    assert.isTrue(CliRuntime.hasNodeLoader([], { NODE_OPTIONS: "--max-old-space-size=4096 --import=tsx" }))
    assert.isFalse(CliRuntime.hasNodeLoader([], { NODE_OPTIONS: "--max-old-space-size=4096" }))

    const missingErr: CliRuntime.RawImportFailure = { code: "ERR_MODULE_NOT_FOUND", message: "Cannot find module" }
    const syntaxErr: CliRuntime.RawImportFailure = {
      code: "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
      message: "TypeScript enum is not supported in strip-only mode"
    }
    assert.include(CliRuntime.formatNodeLoaderHint(missingErr, false) ?? "", "--import tsx")
    assert.include(CliRuntime.formatNodeLoaderHint(syntaxErr, false) ?? "", "--import tsx")
    assert.isUndefined(CliRuntime.formatNodeLoaderHint(missingErr, true))
    assert.isUndefined(CliRuntime.formatNodeLoaderHint({ code: "ERR_OTHER", message: "other" }, false))
  })

  const writeTestLoader = Effect.fnUntraced(function*(projectDir: string) {
    const fs = yield* FileSystem.FileSystem
    const pathSvc = yield* Path.Path
    // Minimal ESM loader simulating tsx: resolves `@/*` tsconfig aliases, extensionless `.ts`, and `.js` -> `.ts`.
    yield* fs.writeFileString(
      pathSvc.join(projectDir, "loader-hooks.mjs"),
      [
        `import fs from "node:fs"`,
        `import path from "node:path"`,
        `import { fileURLToPath, pathToFileURL } from "node:url"`,
        `const projectRoot = fileURLToPath(new URL(".", import.meta.url))`,
        `export async function resolve(specifier, context, nextResolve) {`,
        `  if (specifier.startsWith("@/")) {`,
        `    const base = path.join(projectRoot, "src", specifier.slice(2))`,
        `    const target = fs.existsSync(base + ".ts") ? base + ".ts" : base`,
        `    return nextResolve(pathToFileURL(target).href, context)`,
        `  }`,
        `  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {`,
        `    const parentDir = path.dirname(fileURLToPath(context.parentURL))`,
        `    const raw = path.resolve(parentDir, specifier)`,
        `    if (!fs.existsSync(raw)) {`,
        `      if (raw.endsWith(".js") && fs.existsSync(raw.slice(0, -3) + ".ts")) {`,
        `        return nextResolve(pathToFileURL(raw.slice(0, -3) + ".ts").href, context)`,
        `      }`,
        `      if (fs.existsSync(raw + ".ts")) {`,
        `        return nextResolve(pathToFileURL(raw + ".ts").href, context)`,
        `      }`,
        `    }`,
        `  }`,
        `  return nextResolve(specifier, context)`,
        `}`,
        ""
      ].join("\n")
    )
    yield* fs.writeFileString(
      pathSvc.join(projectDir, "loader.mjs"),
      [
        `import { register } from "node:module"`,
        `register("./loader-hooks.mjs", import.meta.url)`,
        `globalThis.__kurogoPreloadOrder = [...(globalThis.__kurogoPreloadOrder ?? []), "loader"]`,
        ""
      ].join("\n")
    )
    yield* fs.writeFileString(
      pathSvc.join(projectDir, "preload-extra.mjs"),
      `globalThis.__kurogoPreloadOrder = [...(globalThis.__kurogoPreloadOrder ?? []), "extra"]\n`
    )
  })

  it.effect(
    "supports --import across init, test, manifest auto-sync, and --workers without leaking NODE_OPTIONS",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-import-flag-")
        yield* writeTestLoader(projectDir)

        yield* fs.makeDirectory(pathSvc.join(projectDir, "src"), { recursive: true })
        yield* fs.makeDirectory(pathSvc.join(projectDir, "test"), { recursive: true })
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "src/math.ts"),
          `export const add = (a: number, b: number): number => a + b\n`
        )
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/aliased.spec.ts"),
          [
            `import { Effect, Stream } from "effect"`,
            `import { ChildProcess } from "effect/process"`,
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `import { add } from "@/math"`,
            `export default Spec.suite("aliased", [`,
            `  Spec.test("resolves @/ alias and keeps child process env isolated from NODE_OPTIONS", () =>`,
            `    Effect.gen(function*() {`,
            `      Assert.strictEquals(add(2, 3), 5)`,
            `      Assert.strictEquals(process.env.NODE_OPTIONS, undefined)`,
            `      Assert.strictEquals(process.env.KUROGO_IMPORT_APPLIED, undefined)`,
            `      Assert.strictEquals(((globalThis as { readonly __kurogoPreloadOrder?: ReadonlyArray<string> }).__kurogoPreloadOrder ?? []).join(","), "loader")`,
            `      const child = yield* ChildProcess.make(process.execPath, ["-e", "process.stdout.write(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null, guard: process.env.KUROGO_IMPORT_APPLIED ?? null }))"])`,
            `      const out = yield* Stream.mkString(Stream.decodeText(child.stdout))`,
            `      Assert.strictEquals(out, JSON.stringify({ nodeOptions: null, guard: null }))`,
            `    }))`,
            `])`,
            ""
          ].join("\n")
        )

        // 1. `kurogo init --import ./loader.mjs --import-extension none` adopts aliased spec and prints `--import` next step
        const initOk = yield* runBin(
          projectDir,
          ["init", "--browser", "none", "--import-extension", "none", "--import", "./loader.mjs"],
          { NODE_OPTIONS: undefined }
        )
        assert.strictEqual(initOk.exitCode, 0, `${initOk.stderr}\n${initOk.stdout}`)
        assert.include(initOk.stdout, "kurogo test --import ./loader.mjs")
        const manifestText = yield* fs.readFileString(pathSvc.join(projectDir, "test/specs.gen.ts"))
        assert.include(manifestText, `import aliasedSpec from "./aliased.spec"`)

        // 2. Single-worker `kurogo test --import ./loader.mjs --json` runs cleanly and keeps child env isolated
        const singleRun = yield* runBin(projectDir, ["test", "--import", "./loader.mjs", "--json"], {
          NODE_OPTIONS: undefined
        })
        assert.strictEqual(singleRun.exitCode, 0, `${singleRun.stderr}\n${singleRun.stdout}`)
        assert.strictEqual((JSON.parse(singleRun.stdout) as { readonly passed: number }).passed, 1)

        // 3. Manifest auto-sync re-exec preserves `--import` without double-loading and records it in HTML report metadata
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/second.spec.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `import { add } from "@/math"`,
            `export default Spec.suite("second", [`,
            `  Spec.testSync("also resolves @/ alias", () => {`,
            `    Assert.strictEquals(add(10, 20), 30)`,
            `    Assert.strictEquals(process.env.KUROGO_IMPORT_APPLIED, undefined)`,
            `    Assert.strictEquals(((globalThis as { readonly __kurogoPreloadOrder?: ReadonlyArray<string> }).__kurogoPreloadOrder ?? []).join(","), "loader")`,
            `  })`,
            `])`,
            ""
          ].join("\n")
        )
        const syncReexec = yield* runBin(
          projectDir,
          ["test", "--import", "./loader.mjs", "--json", "--html", "reports/loader.html"],
          { NODE_OPTIONS: undefined }
        )
        assert.strictEqual(syncReexec.exitCode, 0, `${syncReexec.stderr}\n${syncReexec.stdout}`)
        const syncReport = JSON.parse(syncReexec.stdout) as { readonly passed: number; readonly total: number }
        assert.strictEqual(syncReport.total, 2)
        assert.strictEqual(syncReport.passed, 2)
        const loaderHtml = yield* fs.readFileString(pathSvc.join(projectDir, "reports/loader.html"))
        assert.include(loaderHtml, `"command":"kurogo test --import ./loader.mjs --html reports/loader.html --json"`)

        // 4. Multi-worker execution (`--workers 2`) inherits `--import` via execArgv without per-worker double-loading
        const workerRun = yield* runBin(
          projectDir,
          ["test", "--import", "./loader.mjs", "--workers", "2", "--json"],
          { NODE_OPTIONS: undefined }
        )
        assert.strictEqual(workerRun.exitCode, 0, `${workerRun.stderr}\n${workerRun.stdout}`)
        const workerReport = JSON.parse(workerRun.stdout) as { readonly passed: number; readonly total: number }
        assert.strictEqual(workerReport.total, 2)
        assert.strictEqual(workerReport.passed, 2)
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000
  )

  it.effect(
    "supports repeatable --import ordering, handles edge-case flags, and prints --import tsx hints when loader is omitted",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const pathSvc = yield* Path.Path
        const projectDir = yield* makeTempProject("kurogo-import-hints-")
        yield* writeTestLoader(projectDir)

        yield* fs.makeDirectory(pathSvc.join(projectDir, "src"), { recursive: true })
        yield* fs.makeDirectory(pathSvc.join(projectDir, "test"), { recursive: true })
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "src/math.ts"),
          `export const add = (a: number, b: number): number => a + b\n`
        )
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "test/aliased.spec.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Spec } from "kurogo/testing"`,
            `import { add } from "@/math"`,
            `export default Spec.testSync("aliased", () => Assert.strictEquals(add(1, 2), 3))`,
            ""
          ].join("\n")
        )

        // 1. `kurogo init` without `--import` fails with `--import tsx` hint on existing aliased spec
        const initFail = yield* runBin(projectDir, ["init", "--browser", "none", "--import-extension", "none"], {
          NODE_OPTIONS: undefined
        })
        assert.strictEqual(initFail.exitCode, 1)
        assert.include(initFail.stderr, "--import tsx")

        // 2. `importExtension: "js"` without `--import` prints `--import tsx` hint instead of falsely reporting a missing manifest
        const jsProjectDir = yield* makeTempProject("kurogo-import-js-hint-")
        const initJs = yield* runCliInProcess(jsProjectDir, [
          "init",
          "--browser",
          "none",
          "--import-extension",
          "js"
        ])
        assert.strictEqual(initJs.exitCode, 0, initJs.stderr)
        assert.include(initJs.stdout, "kurogo test --import tsx")
        const jsManifestBefore = yield* fs.readFileString(pathSvc.join(jsProjectDir, "test/specs.gen.ts"))
        const jsNoLoader = yield* runBin(jsProjectDir, ["test"], { NODE_OPTIONS: undefined })
        assert.strictEqual(jsNoLoader.exitCode, 1)
        assert.include(jsNoLoader.stderr, "--import tsx")
        assert.notInclude(jsNoLoader.stderr, "missing generated manifest")
        assert.notInclude(jsNoLoader.stderr, "deleted or moved spec file")
        assert.strictEqual(yield* fs.readFileString(pathSvc.join(jsProjectDir, "test/specs.gen.ts")), jsManifestBefore)

        // 3. Repeatable `--import` (`--import a --import=b`) preserves preload order
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "order.config.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Runner, Spec } from "kurogo/testing"`,
            `import { add } from "@/math"`,
            `export default Runner.plan({`,
            `  specs: Spec.testSync("checks preload order", () => {`,
            `    Assert.strictEquals(add(1, 2), 3)`,
            `    Assert.strictEquals(((globalThis as { readonly __kurogoPreloadOrder?: ReadonlyArray<string> }).__kurogoPreloadOrder ?? []).join(","), "loader,extra")`,
            `  })`,
            `})`,
            ""
          ].join("\n")
        )
        const multiImport = yield* runBin(
          projectDir,
          [
            "test",
            "--config",
            "order.config.ts",
            "--import",
            "./loader.mjs",
            "--import=./preload-extra.mjs",
            "--json"
          ],
          { NODE_OPTIONS: undefined }
        )
        assert.strictEqual(multiImport.exitCode, 0, `${multiImport.stderr}\n${multiImport.stdout}`)
        assert.strictEqual((JSON.parse(multiImport.stdout) as { readonly passed: number }).passed, 1)

        // 4. Non-erasable TypeScript syntax without a loader prints the `--import tsx` hint
        yield* fs.writeFileString(
          pathSvc.join(projectDir, "enum.config.ts"),
          [
            `import * as Assert from "effect/testing/Assert"`,
            `import { Runner, Spec } from "kurogo/testing"`,
            `enum Color { Red = "red" }`,
            `export default Runner.plan({ specs: Spec.testSync("enum", () => Assert.strictEquals(Color.Red, "red")) })`,
            ""
          ].join("\n")
        )
        const enumFail = yield* runBin(projectDir, ["test", "--config", "enum.config.ts"], {
          NODE_OPTIONS: undefined
        })
        assert.strictEqual(enumFail.exitCode, 1)
        assert.include(enumFail.stderr, "--import tsx")

        // 5. Edge cases: `--help` skips re-exec even with nonexistent `--import`; missing/empty `--import` exits 2;
        //    `--filter=--import` does not falsely trigger loader re-exec.
        const helpSkip = yield* runBin(projectDir, ["test", "--import", "nonexistent-loader-pkg", "--help"], {
          NODE_OPTIONS: undefined
        })
        assert.strictEqual(helpSkip.exitCode, 0, helpSkip.stderr)
        assert.include(helpSkip.stdout, "--import")

        const missingImportVal = yield* runBin(projectDir, ["test", "--import"], { NODE_OPTIONS: undefined })
        assert.strictEqual(missingImportVal.exitCode, 2)

        const emptyImportVal = yield* runBin(projectDir, ["test", "--import="], { NODE_OPTIONS: undefined })
        assert.strictEqual(emptyImportVal.exitCode, 2)

        const filterEqFlag = yield* runBin(
          projectDir,
          ["test", "--config", "order.config.ts", "--import", "./loader.mjs", "--filter=--import", "--list", "--json"],
          { NODE_OPTIONS: undefined }
        )
        assert.strictEqual(filterEqFlag.exitCode, 0, filterEqFlag.stderr)
        assert.strictEqual((JSON.parse(filterEqFlag.stdout) as { readonly total: number }).total, 0)
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000
  )
})
