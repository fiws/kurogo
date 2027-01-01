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
})
