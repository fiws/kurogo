import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import * as Bundler from "@kurogo/script-bundler/Bundler"
import * as DevLoader from "@kurogo/script-bundler/DevLoader"
import * as Main from "@kurogo/script-bundler/main"
import * as Cause from "effect/Cause"
import * as CliOutput from "effect/cli/CliOutput"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Runtime from "effect/Runtime"
import * as Stdio from "effect/Stdio"
import * as TestConsole from "effect/testing/TestConsole"
import * as NodeFs from "node:fs"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"

const withTempDir = <A, E, R>(
  use: (dir: string) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "kurogo-script-bundler-"))),
    use,
    (dir) =>
      Effect.sync(() => {
        NodeFs.rmSync(dir, { recursive: true, force: true })
      })
  )

const runCli = (args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const exit = yield* Effect.exit(Main.run)
    const exitCode = Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause))
    const stdout = (yield* TestConsole.logLines).map(String).join("\n")
    const stderr = (yield* TestConsole.errorLines).map(String).join("\n")
    return { exit, exitCode, stdout, stderr } as const
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(TestConsole.layer),
        CliOutput.layer(CliOutput.defaultFormatter({ colors: false })),
        NodeServices.layer,
        Stdio.layerTest({ args: Effect.succeed(args) })
      )
    )
  )

describe("@kurogo/script-bundler", () => {
  it.effect("bundles multi-module TypeScript into a self-contained IIFE expression without leaking globals", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const helperFile = NodePath.join(dir, "helper.ts")
        const entryFile = NodePath.join(dir, "entry.ts")

        NodeFs.writeFileSync(
          helperFile,
          `export const multiply = (a: number, b: number): number => a * b\n`
        )
        NodeFs.writeFileSync(
          entryFile,
          `import { multiply } from "./helper.ts"\nexport default function compute(x: number): number { return multiply(x, 6) + 1 }\n`
        )

        const bundled = yield* Bundler.bundleEntry({ name: "COMPUTE_EXPR", input: entryFile })
        assert.strictEqual(bundled.name, "COMPUTE_EXPR")
        assert.isFalse(bundled.expression.includes(dir))
        assert.isFalse(bundled.expression.includes("__kurogo_script__"))
        assert.isFalse(bundled.expression.includes("#region"))

        const fn = new Function(`return (${bundled.expression});`)() as (x: number) => number
        assert.strictEqual(typeof fn, "function")
        assert.strictEqual(fn(7), 43)
        assert.isUndefined((globalThis as Record<string, unknown>).__kurogo_script__)
      })
    ))

  it.effect("generates a deterministic TypeScript module exporting all entries", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const aFile = NodePath.join(dir, "a.ts")
        const bFile = NodePath.join(dir, "b.ts")
        NodeFs.writeFileSync(aFile, `export default (n: number) => n + 1\n`)
        NodeFs.writeFileSync(bFile, `export default (s: string) => s.toUpperCase()\n`)

        const entries = [
          { name: "INC_EXPR", input: aFile },
          { name: "UPPER_EXPR", input: bFile }
        ] as const

        const first = yield* Bundler.generateModule(entries)
        const second = yield* Bundler.generateModule(entries)
        assert.strictEqual(first, second)
        assert.include(first, "export const INC_EXPR: string = ")
        assert.include(first, "export const UPPER_EXPR: string = ")
        assert.include(first, "/** @internal */")
      })
    ))

  it.effect("rejects invalid or duplicate export identifiers, external imports, and missing default exports", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const entryFile = NodePath.join(dir, "entry.ts")
        const externalFile = NodePath.join(dir, "external.ts")
        const dynamicFile = NodePath.join(dir, "dynamic.ts")
        const noDefaultFile = NodePath.join(dir, "nodefault.ts")
        NodeFs.writeFileSync(entryFile, `export default () => 1\n`)
        NodeFs.writeFileSync(externalFile, `import * as path from "node:path"\nexport default () => path.sep\n`)
        NodeFs.writeFileSync(dynamicFile, `export default () => import("node:fs")\n`)
        NodeFs.writeFileSync(noDefaultFile, `export const namedOnly = () => 1\n`)

        const invalidExit = yield* Effect.exit(
          Bundler.bundleEntry({ name: "123-bad", input: entryFile })
        )
        assert.isTrue(Exit.isFailure(invalidExit))

        assert.throws(() => Bundler.formatModule([{ name: "123-bad", expression: "(() => 1)()" }]))

        const dupExit = yield* Effect.exit(
          Bundler.generateModule([
            { name: "SAME_EXPR", input: entryFile },
            { name: "SAME_EXPR", input: entryFile }
          ])
        )
        assert.isTrue(Exit.isFailure(dupExit))

        const externalErr = yield* Effect.flip(
          Bundler.bundleEntry({ name: "EXT_EXPR", input: externalFile })
        )
        assert.include(externalErr.message, "external")

        const dynamicErr = yield* Effect.flip(
          Bundler.bundleEntry({ name: "DYN_EXPR", input: dynamicFile })
        )
        assert.include(dynamicErr.message, "external")

        const noDefaultErr = yield* Effect.flip(
          Bundler.bundleEntry({ name: "NO_DEF_EXPR", input: noDefaultFile })
        )
        assert.include(noDefaultErr.message, "default")
      })
    ))

  it.effect("unwraps compressed arrow default exports into parenthesized single-line expressions", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const entryFile = NodePath.join(dir, "arrow.ts")
        NodeFs.writeFileSync(entryFile, `export default (n: number) => n + 10\n`)

        const bundled = yield* Bundler.bundleEntry({ name: "ARROW_EXPR", input: entryFile })
        assert.isTrue(bundled.expression.startsWith("("))
        assert.isFalse(bundled.expression.includes("__kurogo_script__"))
        assert.isFalse(bundled.expression.includes("\n"))

        const fn = new Function(`return (${bundled.expression});`)() as (n: number) => number
        assert.strictEqual(fn(32), 42)
      })
    ))

  it.effect("supports --minify option", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const entryFile = NodePath.join(dir, "entry.ts")
        NodeFs.writeFileSync(
          entryFile,
          `export default function addLongParameterNames(firstValue: number, secondValue: number): number { return firstValue + secondValue }\n`
        )

        const unminified = yield* Bundler.bundleEntry({ name: "ADD_EXPR", input: entryFile }, { minify: false })
        const minified = yield* Bundler.bundleEntry({ name: "ADD_EXPR", input: entryFile }, { minify: true })

        assert.isTrue(unminified.expression.includes("firstValue"))
        assert.isTrue(minified.expression.length <= unminified.expression.length)

        const fn = new Function(`return (${minified.expression});`)() as (a: number, b: number) => number
        assert.strictEqual(fn(19, 23), 42)
      })
    ))

  it.effect("scriptgen CLI writes output, validates --check freshness, and rejects malformed --entry", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const entryFile = NodePath.join(dir, "entry.ts")
        const outFile = NodePath.join(dir, "out/scripts.ts")
        NodeFs.writeFileSync(entryFile, `export default (x: number) => x * 2\n`)

        // Whitespace-only --entry value fails with CLI usage exit code 2
        const badEntry = yield* runCli(["--entry", "FOO=   ", "--out", outFile])
        assert.strictEqual(badEntry.exitCode, 2)

        // --check fails with exit code 1 when file is missing
        const checkMissing = yield* runCli(["--entry", `DOUBLE=${entryFile}`, "--out", outFile, "--check"])
        assert.strictEqual(checkMissing.exitCode, 1)

        // Normal run creates file, then --check succeeds
        const created = yield* runCli(["--entry", `DOUBLE=${entryFile}`, "--out", outFile])
        assert.strictEqual(created.exitCode, 0)
        assert.include(created.stdout, "created")

        const checkFresh = yield* runCli(["--entry", `DOUBLE=${entryFile}`, "--out", outFile, "--check"])
        assert.strictEqual(checkFresh.exitCode, 0)

        // Modifying output causes --check to exit 1
        NodeFs.appendFileSync(outFile, "\n// stale\n")
        const checkStale = yield* runCli(["--entry", `DOUBLE=${entryFile}`, "--out", outFile, "--check"])
        assert.strictEqual(checkStale.exitCode, 1)
      })
    ))

  it.effect("scriptgen CLI --format esm emits static ESM constants and removes stale .js.map", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const entryFile = NodePath.join(dir, "entry.ts")
        const outFile = NodePath.join(dir, "dist/browserScripts.js")
        const staleMapFile = `${outFile}.map`
        NodeFs.writeFileSync(entryFile, `export default (x: number) => x + 5\n`)
        NodeFs.mkdirSync(NodePath.dirname(outFile), { recursive: true })
        NodeFs.writeFileSync(staleMapFile, `{"version":3}`)

        const created = yield* runCli([
          "--entry",
          `ADD_FIVE=${entryFile}`,
          "--format",
          "esm",
          "--out",
          outFile
        ])
        assert.strictEqual(created.exitCode, 0)
        assert.isFalse(NodeFs.existsSync(staleMapFile))

        const content = NodeFs.readFileSync(outFile, "utf8")
        assert.include(content, "export const ADD_FIVE = ")
        assert.isFalse(content.includes("await"))
        assert.isFalse(content.includes("DevLoader"))

        const checkFresh = yield* runCli([
          "--entry",
          `ADD_FIVE=${entryFile}`,
          "--format",
          "esm",
          "--out",
          outFile,
          "--check"
        ])
        assert.strictEqual(checkFresh.exitCode, 0)
      })
    ))

  it.effect("DevLoader.loadCachedScripts caches bundles on disk and invalidates when transitive inputs change", () =>
    withTempDir((dir) =>
      Effect.gen(function*() {
        const helperFile = NodePath.join(dir, "helper.ts")
        const entryFile = NodePath.join(dir, "entry.ts")
        const cacheFile = NodePath.join(dir, "cache/scripts.json")

        NodeFs.writeFileSync(helperFile, `export const FACTOR = 2\n`)
        NodeFs.writeFileSync(
          entryFile,
          `import { FACTOR } from "./helper.ts"\nexport default (x: number) => x * FACTOR\n`
        )

        const loadOptions = {
          entries: [{ name: "SCALE_EXPR", input: entryFile }],
          cacheFile
        } as const

        // First load: cache miss, bundles and writes cache
        const first = yield* DevLoader.loadCachedScripts(loadOptions)
        assert.isFalse(first.fromCache)
        assert.isTrue(NodeFs.existsSync(cacheFile))
        const firstFn = new Function(`return (${first.scripts[0].expression});`)() as (x: number) => number
        assert.strictEqual(firstFn(5), 10)

        // Second load without edits: cache hit
        const second = yield* DevLoader.loadCachedScripts(loadOptions)
        assert.isTrue(second.fromCache)
        assert.strictEqual(second.scripts[0].expression, first.scripts[0].expression)

        // Edit transitive dependency: cache invalidates automatically and rebundles
        NodeFs.writeFileSync(helperFile, `export const FACTOR = 300\n`)
        const third = yield* DevLoader.loadCachedScripts(loadOptions)
        assert.isFalse(third.fromCache)
        const thirdFn = new Function(`return (${third.scripts[0].expression});`)() as (x: number) => number
        assert.strictEqual(thirdFn(5), 1500)
      }).pipe(Effect.provide(NodeServices.layer))
    ))

  it.effect("bundles all kurogo browser scripts deterministically for both DevLoader and esm", () =>
    Effect.gen(function*() {
      const path = yield* Path.Path
      const repoRoot = path.resolve(import.meta.dirname, "../../../..")
      const tsconfig = path.join(repoRoot, "packages/kurogo/browser-scripts/tsconfig.json")
      const entries = [
        {
          name: "DOM_WAIT_UNTIL_EXPR",
          input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/waitUntil.ts")
        },
        {
          name: "LOCATOR_HELPER_EXPR",
          input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/locatorHelper.ts")
        },
        {
          name: "CLOCK_INSTALL_EXPR",
          input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/clockInstall.ts")
        },
        {
          name: "CLOCK_INVOKE_EXPR",
          input: path.join(repoRoot, "packages/kurogo/browser-scripts/entries/clockInvoke.ts")
        }
      ] as const

      const esmFirst = yield* Bundler.generateEsmModule(entries, { tsconfig })
      const esmSecond = yield* Bundler.generateEsmModule(entries, { tsconfig })
      assert.strictEqual(esmFirst, esmSecond)
      assert.isFalse(esmFirst.includes("__kurogo_script__"))
      assert.isFalse(esmFirst.includes("DevLoader"))

      const devScripts = yield* Effect.promise(() => DevLoader.loadKurogoBrowserScripts(repoRoot))
      assert.isAbove(devScripts.DOM_WAIT_UNTIL_EXPR.length, 0)
      assert.isAbove(devScripts.LOCATOR_HELPER_EXPR.length, 0)
      assert.isAbove(devScripts.CLOCK_INSTALL_EXPR.length, 0)
      assert.isAbove(devScripts.CLOCK_INVOKE_EXPR.length, 0)

      const viteModule = yield* Effect.promise(() => DevLoader.bundleKurogoRuntimeModule(repoRoot))
      assert.strictEqual(viteModule.code, esmFirst)
      assert.isAbove(viteModule.watchFiles.length, 4)
    }).pipe(Effect.provide(NodeServices.layer)))
})
