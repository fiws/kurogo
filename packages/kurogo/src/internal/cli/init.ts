import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as TestingRuntime from "../../testing/internal/runtime.ts"
import * as Manifest from "./manifest.ts"
import * as CliRuntime from "./runtime.ts"

const dirFlag = Flag.String("dir").pipe(
  Flag.withDescription("Directory where spec files live"),
  Flag.withDefault("test")
)

const browserFlag = Flag.Literals("browser", ["chromium", "firefox", "none"]).pipe(
  Flag.withDescription("Browser pool template to configure"),
  Flag.withDefault("chromium" as const)
)

const importExtensionFlag = Flag.Literals("import-extension", ["ts", "js", "none"]).pipe(
  Flag.withDescription("Import specifier extension used in generated manifests"),
  Flag.withDefault("ts" as const)
)

const importFlag = Flag.String("import").pipe(
  Flag.withDescription("Node preload module or loader (e.g. tsx; repeatable)"),
  Flag.filter((value) => value.trim().length > 0, () => "Expected a non-empty module specifier for --import"),
  Flag.between(0, 64)
)

const forceFlag = Flag.Boolean("force").pipe(
  Flag.withDescription("Overwrite existing kurogo.config.ts if present"),
  Flag.withDefault(false)
)

const renderExampleSpec = (browser: "chromium" | "firefox" | "none"): string => {
  if (browser === "none") {
    return [
      `import * as Assert from "effect/testing/Assert"`,
      `import { Spec } from "kurogo/testing"`,
      ``,
      `export default Spec.suite("example", [`,
      `  Spec.testSync("adds numbers", () => {`,
      `    Assert.strictEquals(2 + 2, 4)`,
      `  })`,
      `])`,
      ``
    ].join("\n")
  }
  return [
    `import { Effect } from "effect"`,
    `import { Locator } from "kurogo"`,
    `import { Play, PlayFixture, Spec } from "kurogo/testing"`,
    ``,
    `const page = PlayFixture.open({`,
    `  html: "<!doctype html><html><body><h1>Hello Kurogo</h1></body></html>",`,
    `  failOnPageError: true`,
    `})`,
    ``,
    `export default Spec.suite("example", [`,
    `  Spec.test("renders heading", () =>`,
    `    Effect.gen(function*() {`,
    `      const play = yield* Play.Play`,
    `      yield* play.expect(Locator.role("heading", { name: "Hello Kurogo" })).toBeVisible()`,
    `    }))`,
    `]).pipe(Spec.provide(page))`,
    ``
  ].join("\n")
}

const formatManifestImport = (
  manifestRel: string,
  importExtension: "ts" | "js" | "none"
): string => {
  const prefixed = manifestRel.startsWith(".") ? manifestRel : `./${manifestRel}`
  if (importExtension === "js") {
    return prefixed.replace(/\.ts$/, ".js")
  }
  if (importExtension === "none") {
    return prefixed.replace(/\.ts$/, "")
  }
  return prefixed
}

const renderConfig = (options: {
  readonly manifestRel: string
  readonly includePattern: string
  readonly browser: "chromium" | "firefox" | "none"
  readonly importExtension: "ts" | "js" | "none"
}): string => {
  const manifestImport = formatManifestImport(options.manifestRel, options.importExtension)
  const extLine = options.importExtension !== "ts"
    ? `,\n      importExtension: "${options.importExtension}"`
    : ""

  if (options.browser === "none") {
    return [
      `import { Runner, Spec } from "kurogo/testing"`,
      `import { specs } from "${manifestImport}"`,
      ``,
      `export default Runner.defineConfig({`,
      `  plan: Runner.plan({`,
      `    specs: Spec.merge(specs)`,
      `  }),`,
      `  manifests: [`,
      `    {`,
      `      out: "${options.manifestRel}",`,
      `      include: ["${options.includePattern}"]${extLine}`,
      `    }`,
      `  ]`,
      `})`,
      ``
    ].join("\n")
  }

  const poolSetup = options.browser === "firefox"
    ? `const browser = PlayFixture.firefox()`
    : [
      `const browser = PlayFixture.chromium({`,
      `  sandbox: !process.env.CI`,
      `})`
    ].join("\n")

  return [
    `import { PlayFixture, Runner, Spec } from "kurogo/testing"`,
    `import { specs } from "${manifestImport}"`,
    ``,
    poolSetup,
    ``,
    `export default Runner.defineConfig({`,
    `  plan: Runner.plan({`,
    `    specs: Spec.merge(specs).pipe(Spec.provide(browser)),`,
    `    artifactsDir: ".test-artifacts"`,
    `  }),`,
    `  manifests: [`,
    `    {`,
    `      out: "${options.manifestRel}",`,
    `      include: ["${options.includePattern}"]${extLine}`,
    `    }`,
    `  ]`,
    `})`,
    ``
  ].join("\n")
}

/** @internal */
export const initCommand = Command.make("init", {
  dir: dirFlag,
  browser: browserFlag,
  importExtension: importExtensionFlag,
  import: importFlag,
  force: forceFlag
}).pipe(
  Command.withDescription("Bootstrap kurogo.config.ts, an initial spec manifest, and an example spec."),
  Command.withHandler(Effect.fnUntraced(function*(flags) {
    const fs = yield* FileSystem.FileSystem
    const pathSvc = yield* Path.Path
    const runtime = yield* CliRuntime.CliRuntimeRef
    const hasLoader = flags.import.length > 0 || CliRuntime.hasNodeLoader(runtime.execArgv, runtime.env)

    const rootDir = pathSvc.resolve(runtime.cwd)
    const dirRel = TestingRuntime.normalizeSlashPath(flags.dir.trim())
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "")
    if (dirRel.length === 0 || dirRel.startsWith("..") || dirRel.startsWith("/")) {
      return yield* new CliRuntime.KurogoCliError({
        message: `Invalid --dir "${flags.dir}": provide a relative directory inside the project (e.g. "test").`
      })
    }

    const configPath = pathSvc.join(rootDir, "kurogo.config.ts")
    const configExists = yield* fs.exists(configPath).pipe(
      Effect.mapError((error) =>
        new CliRuntime.KurogoCliError({ message: `Failed to check "${configPath}": ${error.message}` })
      )
    )
    if (configExists && !flags.force) {
      return yield* new CliRuntime.KurogoCliError({
        message: `kurogo.config.ts already exists in "${rootDir}". Pass --force to overwrite it.`
      })
    }

    const manifestRel = `${dirRel}/specs.gen.ts`
    const includePattern = `${dirRel}/**/*.spec.ts`
    const specDirAbs = pathSvc.resolve(rootDir, dirRel)

    yield* fs.makeDirectory(specDirAbs, { recursive: true }).pipe(
      Effect.mapError((error) =>
        new CliRuntime.KurogoCliError({
          message: `Failed to create directory "${dirRel}": ${error.message}`
        })
      )
    )

    const existingSpecs = yield* Manifest.globFiles(rootDir, [includePattern], [manifestRel])
    const created: Array<string> = []

    if (existingSpecs.length === 0) {
      const exampleRel = `${dirRel}/example.spec.ts`
      const exampleAbs = pathSvc.resolve(rootDir, exampleRel)
      yield* fs.writeFileString(exampleAbs, renderExampleSpec(flags.browser)).pipe(
        Effect.mapError((error) =>
          new CliRuntime.KurogoCliError({
            message: `Failed to write "${exampleRel}": ${error.message}`
          })
        )
      )
      created.push(exampleRel)
    }

    const evaluation = yield* Manifest.evaluateManifest(
      rootDir,
      {
        out: manifestRel,
        include: [includePattern],
        importExtension: flags.importExtension
      },
      {
        validateExports: existingSpecs.length > 0,
        hasLoader
      }
    )

    if (evaluation.issues.length > 0) {
      return yield* new CliRuntime.KurogoCliError({
        message: [
          `Found existing spec files with invalid exports:`,
          ...evaluation.issues.map((issue) => `  - ${issue.message}`)
        ].join("\n")
      })
    }

    yield* Manifest.writeManifest(evaluation)
    created.push(manifestRel)

    const configContent = renderConfig({
      manifestRel,
      includePattern,
      browser: flags.browser,
      importExtension: flags.importExtension
    })
    yield* fs.writeFileString(configPath, configContent).pipe(
      Effect.mapError((error) =>
        new CliRuntime.KurogoCliError({
          message: `Failed to write "kurogo.config.ts": ${error.message}`
        })
      )
    )
    created.push("kurogo.config.ts")

    for (const file of created) {
      yield* Console.log(`created ${file}`)
    }
    const loaderSuffix = flags.import.length > 0
      ? ` ${flags.import.map((mod) => `--import ${CliRuntime.quoteCliArg(mod)}`).join(" ")}`
      : flags.importExtension !== "ts"
      ? " --import tsx"
      : ""
    yield* Console.log(`\nNext step: run \`kurogo test${loaderSuffix}\` (or \`pnpm kurogo test${loaderSuffix}\`).`)
  }))
)
