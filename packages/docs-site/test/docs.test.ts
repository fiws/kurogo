import { assert, describe, it } from "@effect/vitest"
import { createTinyBrowser } from "@tinybrowser/wasm"
import { instantiate } from "@tinybrowser/wasm/instantiate"
import { createNodeModuleLoader, createNodeWasi } from "@tinybrowser/wasm/node"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as fs from "node:fs"
import * as path from "node:path"
import { codeToText } from "../src/components/CodeBlock.ts"
import { preparePlaygroundSource, runPlaygroundProgram } from "../src/demo/codeRunner.ts"
import { SANDBOX_APPS } from "../src/demo/sandboxApps.ts"
import { DEMO_SCENARIOS, getScenarioById } from "../src/demo/scenarios.ts"
import { tokenizeTs } from "../src/demo/syntaxHighlight.ts"
import { createVirtualTransport, decodeBidiBody, type DemoEvent } from "../src/demo/tinyBrowserRuntime.ts"
import {
  makePreviewTriggerId,
  parsePreviewTarget,
  parsePreviewTriggerId,
  resolveLinkPreview
} from "../src/domain/LinkPreview.ts"
import {
  AppRoute,
  homeHref,
  moduleHref,
  playgroundHref,
  referenceHref,
  resolveSiteHref,
  testRunnerHref,
  troubleshootingHref
} from "../src/domain/Routes.ts"
import { searchDocs } from "../src/domain/Search.ts"
import { buildDocsSiteData } from "../vite/docsPlugin.ts"
import { parseClassSignature, parseInterfaceSignature, resolveJsDocLinks } from "../vite/interfaceParser.ts"

const repoRoot = path.resolve(import.meta.dirname, "../../..")

describe("AppRoute", () => {
  it("parses and prints home, playground, reference, module, subpath module, and 404 routes", () => {
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/"))._tag, "Home")
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/test-runner"))._tag, "TestRunner")
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/troubleshooting"))._tag, "Troubleshooting")
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/playground"))._tag, "Playground")
    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/reference"))._tag, "Reference")

    const browser = Option.getOrThrow(AppRoute.parse("/modules/Browser"))
    assert.strictEqual(browser._tag, "Module")
    if (browser._tag === "Module") {
      assert.strictEqual(browser.params["*"], "Browser")
    }

    const play = Option.getOrThrow(AppRoute.parse("/modules/testing/Play"))
    assert.strictEqual(play._tag, "Module")
    if (play._tag === "Module") {
      assert.strictEqual(play.params["*"], "testing/Play")
    }

    assert.strictEqual(Option.getOrThrow(AppRoute.parse("/missing/page"))._tag, "NotFound")
    assert.strictEqual(homeHref("quick-start"), "/#quick-start")
    assert.strictEqual(testRunnerHref(), "/test-runner")
    assert.strictEqual(
      testRunnerHref("setup-cleanup-and-fixtures"),
      "/test-runner#setup-cleanup-and-fixtures"
    )
    assert.strictEqual(troubleshootingHref(), "/troubleshooting")
    assert.strictEqual(
      troubleshootingHref("linux-container-sandbox-flags"),
      "/troubleshooting#linux-container-sandbox-flags"
    )
    assert.strictEqual(playgroundHref(), "/playground")
    assert.strictEqual(referenceHref("kurogo-testing"), "/reference#kurogo-testing")
    assert.strictEqual(moduleHref("testing/Play", "open"), "/modules/testing/Play#open")

    assert.strictEqual(resolveSiteHref("/"), "/")
    assert.strictEqual(resolveSiteHref("/", "quick-start"), "/#quick-start")
    assert.strictEqual(resolveSiteHref("/test-runner"), "/test-runner")
    assert.strictEqual(
      resolveSiteHref("/test-runner", "setup-cleanup-and-fixtures"),
      "/test-runner#setup-cleanup-and-fixtures"
    )
    assert.strictEqual(
      resolveSiteHref("/test-runner#configuration-and-cli"),
      "/test-runner#configuration-and-cli"
    )
    assert.strictEqual(resolveSiteHref("/troubleshooting"), "/troubleshooting")
    assert.strictEqual(
      resolveSiteHref("/troubleshooting", "linux-container-sandbox-flags"),
      "/troubleshooting#linux-container-sandbox-flags"
    )
    assert.strictEqual(
      resolveSiteHref("/troubleshooting#github-actions-ci"),
      "/troubleshooting#github-actions-ci"
    )
    assert.strictEqual(resolveSiteHref("/playground"), "/playground")
    assert.strictEqual(resolveSiteHref("/reference", "kurogo-testing"), "/reference#kurogo-testing")
    assert.strictEqual(resolveSiteHref("/modules/testing/Play#open"), "/modules/testing/Play#open")
    assert.strictEqual(resolveSiteHref("#installation"), "#installation")
  })
})

describe("InteractiveDemo helpers", () => {
  it("defines 5 valid scenarios backed by sandbox apps", () => {
    assert.strictEqual(DEMO_SCENARIOS.length, 5)
    for (const scenario of DEMO_SCENARIOS) {
      assert.isDefined(SANDBOX_APPS[scenario.appId])
      assert.strictEqual(getScenarioById(scenario.id).id, scenario.id)
      assert.include(scenario.code, "const program =")
      assert.include(scenario.embeddedCode, "const program =")
    }
  })

  it("strips optional imports, export keywords, and as const assertions", () => {
    const raw = `
import { Effect } from "effect"
import { Locator } from "kurogo"

export const roles = ["button"] as const
export const program = Effect.void
`
    const prepared = preparePlaygroundSource(raw)
    assert.strictEqual(prepared.split("\n").length, raw.split("\n").length)
    assert.notInclude(prepared, "import ")
    assert.notInclude(prepared, "export const")
    assert.notInclude(prepared, "as const")
    assert.include(prepared, "const program = Effect.void")
  })

  it("tokenizes TypeScript keywords, modules, strings, and comments without dropping text", () => {
    const src = `// demo\nconst x = TinyBrowser.send(page, Bidi.Session.status)`
    const tokens = tokenizeTs(src)
    assert.strictEqual(tokens.map((t) => t.text).join(""), src)
    assert.isTrue(tokens.some((t) => t.kind === "cmt"))
    assert.isTrue(tokens.some((t) => t.kind === "kw" && t.text === "const"))
    assert.isTrue(tokens.some((t) => t.kind === "type" && t.text === "TinyBrowser"))
    assert.isTrue(tokens.some((t) => t.kind === "type" && t.text === "Bidi"))
  })

  it("decodes UTF-8 base64 and plain BiDi response bodies cleanly", () => {
    const utf8Text = "café — ✓ 🚀"
    const base64 = Buffer.from(utf8Text, "utf8").toString("base64")
    assert.strictEqual(decodeBidiBody({ type: "base64", value: base64 }), utf8Text)
    assert.strictEqual(decodeBidiBody({ type: "string", value: "plain" }), "plain")
    assert.strictEqual(decodeBidiBody(undefined), "(empty)")
    assert.strictEqual(decodeBidiBody({ type: "base64", value: "!!!not-base64!!!" }), "!!!not-base64!!!")
  })

  it("runs all 5 curated scenarios end-to-end against real @tinybrowser/wasm over WebDriver BiDi", async () => {
    const wasmBrowser = await createTinyBrowser({
      instantiate,
      module: createNodeModuleLoader(import.meta.resolve("@tinybrowser/wasm/core.wasm")),
      wasi: createNodeWasi(),
      transport: createVirtualTransport(() => "light")
    })

    try {
      const failures: Array<string> = []
      for (const scenario of DEMO_SCENARIOS) {
        const events: Array<DemoEvent> = []
        const gatedLines: Array<number | null> = []
        const app = SANDBOX_APPS[scenario.appId]
        const lineCount = scenario.code.split("\n").length
        const result = await Effect.runPromise(
          runPlaygroundProgram({
            code: scenario.code,
            baseUrl: "https://demo.kurogo.dev",
            initialUrl: app.url,
            wasmBrowser,
            captureScreenshots: scenario.id === "bidi",
            waitForStepGate: (_label, line) =>
              Effect.sync(() => {
                gatedLines.push(line)
              }),
            onEvent: (ev) => {
              events.push(ev)
            }
          })
        )

        if (!result.ok) {
          failures.push(`${scenario.id}: ${result.errorTitle ?? ""} — ${result.errorDetail ?? ""}`)
          continue
        }
        assert.isTrue(gatedLines.length >= 3, `Scenario "${scenario.id}" captured step lines`)
        assert.isTrue(
          gatedLines.every((l) => l !== null && l >= 1 && l <= lineCount),
          `Scenario "${scenario.id}" resolved valid editor line numbers: ${JSON.stringify(gatedLines)}`
        )
        assert.isTrue(events.some((e) => e._tag === "BidiFrame"), `Scenario "${scenario.id}" emitted BiDi frames`)
        assert.isTrue(events.some((e) => e._tag === "ConsoleLogged"), `Scenario "${scenario.id}" logged output`)
        if (scenario.id === "locators") {
          assert.isTrue(
            events.some((e) => e._tag === "StepStarted" && e.entry.label.startsWith("page.evaluateAll(")),
            "Locators scenario recorded page.evaluateAll step"
          )
          const output = events
            .filter((e): e is Extract<DemoEvent, { readonly _tag: "ConsoleLogged" }> => e._tag === "ConsoleLogged")
            .map((e) => e.text)
            .join("\n")
          assert.include(output, "\"visibleCards\": 3")
          assert.include(output, "\"cartCount\": \"2\"")
          assert.include(output, "\"name\": \"Effect Core Handbook\"")
          assert.include(output, "\"price\": 28")
        }
        if (scenario.id === "bidi") {
          assert.isTrue(
            events.some((e) => e._tag === "Screenshot" && e.dataUrl.startsWith("data:image/png;base64,")),
            "Raw BiDi scenario captured real TinyBrowser WASM PNG screenshot"
          )
          const output = events
            .filter((e): e is Extract<DemoEvent, { readonly _tag: "ConsoleLogged" }> => e._tag === "ConsoleLogged")
            .map((e) => e.text)
            .join("\n")
          assert.include(output, "\"locatedCards\": 3")
          assert.include(output, "\"cartCount\": \"1\"")
          assert.include(output, "promo=VIP 20% OFF")
        }
      }
      for (const scenario of DEMO_SCENARIOS) {
        const app = SANDBOX_APPS[scenario.appId]
        const embeddedLines = scenario.embeddedCode.split("\n").length
        const gatedLines: Array<number | null> = []
        const result = await Effect.runPromise(
          runPlaygroundProgram({
            code: scenario.embeddedCode,
            baseUrl: "https://demo.kurogo.dev",
            initialUrl: app.url,
            wasmBrowser,
            captureScreenshots: false,
            waitForStepGate: (_label, line) =>
              Effect.sync(() => {
                gatedLines.push(line)
              }),
            onEvent: () => {}
          })
        )
        if (!result.ok) {
          failures.push(`${scenario.id} (embedded): ${result.errorTitle ?? ""} — ${result.errorDetail ?? ""}`)
          continue
        }
        assert.isTrue(gatedLines.length >= 2, `Embedded scenario "${scenario.id}" captured step lines`)
        assert.isTrue(
          gatedLines.every((l) => l !== null && l >= 1 && l <= embeddedLines),
          `Embedded scenario "${scenario.id}" resolved valid editor line numbers: ${JSON.stringify(gatedLines)}`
        )
      }
      assert.deepStrictEqual(failures, [])

      // Verify runtime defects (Die) inside a tracked step report the defect detail, not "Interrupted"
      const defectEvents: Array<DemoEvent> = []
      const defectResult = await Effect.runPromise(
        runPlaygroundProgram({
          code: `
const program = Effect.gen(function*() {
  const page = yield* Page.Page
  yield* Expect.url(page, () => {
    throw new Error("boom from defect")
  })
})
`,
          baseUrl: "https://demo.kurogo.dev",
          initialUrl: SANDBOX_APPS[DEMO_SCENARIOS[0].appId].url,
          wasmBrowser,
          captureScreenshots: false,
          waitForStepGate: () => Effect.void,
          onEvent: (ev) => {
            defectEvents.push(ev)
          }
        })
      )
      assert.isFalse(defectResult.ok)
      assert.include(defectResult.errorDetail ?? "", "boom from defect")
      const failedStep = defectEvents.find(
        (ev): ev is Extract<DemoEvent, { readonly _tag: "StepFinished" }> =>
          ev._tag === "StepFinished" && ev.status === "failed"
      )
      assert.isDefined(failedStep)
      assert.include(failedStep.detail ?? "", "boom from defect")
      assert.notStrictEqual(failedStep.detail, "Interrupted")
    } finally {
      wasmBrowser.dispose()
    }
  }, 60_000)
})

describe("interfaceParser", () => {
  it("parses service interfaces with properties, arrow methods, and overloaded callable objects", () => {
    const src = `export interface Browser extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /** Retrieves version metadata from the browser backend. */
  readonly version: Effect.Effect<BrowserVersion, BrowserError.BrowserError>
  /** The browser's default (non-incognito) {@link BrowserContext.BrowserContext}. */
  readonly defaultContext: BrowserContext.BrowserContext
  /** Creates a scoped isolated incognito {@link BrowserContext.BrowserContext}. */
  readonly newContext: (
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>
  /**
   * Creates an isolated incognito context and opens a scoped {@link Page.Page}
   * in it, optionally navigating to \`url\` after running context and page
   * setups.
   */
  readonly newPage: {
    (
      options?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    (
      url: string,
      options?: NavigatePageOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
  }
}`
    const parsed = parseInterfaceSignature(src)
    assert.isNotNull(parsed)
    assert.strictEqual(parsed.name, "Browser")
    assert.strictEqual(parsed.header, "export interface Browser extends Inspectable.Inspectable")
    assert.isTrue(parsed.hasMethods)
    assert.isTrue(parsed.hasDocumentedMembers)

    const computed = parsed.members.filter((m) => m.isComputed)
    assert.deepStrictEqual(computed.map((m) => m.name), ["[TypeId]"])

    const pub = parsed.members.filter((m) => !m.isComputed)
    assert.deepStrictEqual(
      pub.map((m) => [m.name, m.kind]),
      [
        ["version", "property"],
        ["defaultContext", "property"],
        ["newContext", "method"],
        ["newPage", "method"]
      ]
    )

    const newContext = pub.find((m) => m.name === "newContext")!
    assert.strictEqual(
      newContext.signature,
      [
        "newContext(",
        "  options?: BrowserContext.ContextOptions | undefined",
        "): Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>"
      ].join("\n")
    )

    const newPage = pub.find((m) => m.name === "newPage")!
    assert.include(newPage.jsdoc ?? "", "{@link Page.Page}")
    assert.strictEqual(
      newPage.signature,
      [
        "newPage(",
        "  options?: BrowserContext.ContextOptions | undefined",
        "): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>",
        "",
        "newPage(",
        "  url: string,",
        "  options?: NavigatePageOptions | undefined",
        "): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>"
      ].join("\n")
    )
  })

  it("merges overloaded methods, preserves call signatures, and keeps optional callbacks as properties", () => {
    const src = `export interface Service<T> {
  (input: string): T
  /** Performs an action. */
  run(value: string): Effect.Effect<void>
  run<A>(value: string, map: (x: string) => A): Effect.Effect<A>
  /** @deprecated Use run instead. */
  readonly legacy?: ((x: string) => void) | undefined
}`
    const parsed = parseInterfaceSignature(src)
    assert.isNotNull(parsed)
    assert.deepStrictEqual(
      parsed.members.map((m) => [m.name, m.kind, m.optional, m.deprecated]),
      [
        ["Service(…)", "call", false, false],
        ["run", "method", false, false],
        ["legacy", "property", true, true]
      ]
    )
    const run = parsed.members[1]
    assert.strictEqual(
      run.signature,
      "run(value: string): Effect.Effect<void>\nrun<A>(value: string, map: (x: string) => A): Effect.Effect<A>"
    )
    assert.strictEqual(run.jsdoc, "Performs an action.")
  })

  it("rewrites {@link} tags while ignoring inline code and fenced code blocks", () => {
    const md = [
      "Returns a {@link Page.Page} or {@link Foo | custom label}.",
      "Literal `{@link Ignored}` stays untouched.",
      "```ts",
      "// {@link AlsoIgnored}",
      "```"
    ].join("\n")

    const rewritten = resolveJsDocLinks(md, (target, label) => `[${label}](#${target.toLowerCase()})`)
    assert.include(rewritten, "[Page.Page](#page.page)")
    assert.include(rewritten, "[custom label](#foo)")
    assert.include(rewritten, "`{@link Ignored}`")
    assert.include(rewritten, "// {@link AlsoIgnored}")
  })

  it("parses Schema.Error, Schema.TaggedError, Data.TaggedError, and Context.Service classes", () => {
    const schemaErrorSrc = `export class DemoError extends Schema.Error<DemoError>("demo/DemoError")({
  _tag: Schema.tag("DemoError"),
  /** Primary reason. */
  reason: DemoReason,
  /** Optional code. */
  code: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
  /** Optional URL wrapped as Option. */
  url: Schema.OptionFromOptional(Schema.String).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none()))
  ),
  /** Underlying defect. */
  cause: Schema.optional(Schema.Defect())
}) {
  readonly [TypeId] = TypeId

  /** Delegates to reason. */
  override readonly cause = this.reason

  /** Formatted summary. */
  override get message(): string {
    return this.reason.message
  }
}`
    const parsedError = parseClassSignature(schemaErrorSrc)
    assert.isNotNull(parsedError)
    assert.strictEqual(parsedError.name, "DemoError")
    assert.isFalse(parsedError.hasMethods)
    assert.deepStrictEqual(
      parsedError.members.map((m) => [m.name, m.optional, m.typeSignature]),
      [
        ["_tag", false, "\"DemoError\""],
        ["reason", false, "DemoReason"],
        ["code", true, "string | number"],
        ["url", false, "Option.Option<string>"],
        ["cause", false, "DemoReason"],
        ["message", false, "string"]
      ]
    )
    assert.strictEqual(parsedError.members.find((m) => m.name === "cause")?.jsdoc, "Delegates to reason.")

    const taggedErrorSrc = `export class StartupError extends Schema.TaggedError<StartupError>(
  "demo/StartupError"
)("StartupError", {
  /** Failure mode. */
  mode: Schema.Literals(["timeout", "crashed"]),
  logs: Schema.Array(Schema.String)
}) {
  readonly [TypeId] = TypeId
}`
    const parsedTagged = parseClassSignature(taggedErrorSrc)
    assert.isNotNull(parsedTagged)
    assert.deepStrictEqual(
      parsedTagged.members.map((m) => [m.name, m.typeSignature]),
      [
        ["_tag", "\"StartupError\""],
        ["mode", "\"timeout\" | \"crashed\""],
        ["logs", "ReadonlyArray<string>"]
      ]
    )

    const dataErrorSrc = `export class CliError extends Data.TaggedError("CliError")<{
  /** Exit status. */
  readonly exitCode: number
}> {}`
    const parsedData = parseClassSignature(dataErrorSrc)
    assert.isNotNull(parsedData)
    assert.deepStrictEqual(
      parsedData.members.map((m) => [m.name, m.typeSignature]),
      [
        ["_tag", "\"CliError\""],
        ["exitCode", "number"]
      ]
    )

    const serviceSrc = `export class Reporter extends Context.Service<Reporter, {
  /** Handles a live event. */
  readonly onEvent: (event: string) => Effect.Effect<void>
}>()("demo/Reporter") {}`
    const parsedService = parseClassSignature(serviceSrc)
    assert.isNotNull(parsedService)
    assert.isTrue(parsedService.hasMethods)
    assert.deepStrictEqual(
      parsedService.members.map((m) => [m.name, m.kind, m.signature]),
      [["onEvent", "method", "onEvent(event: string): Effect.Effect<void>"]]
    )
  })
})

describe("searchDocs", () => {
  const sample = [
    {
      id: "module:testing/Play",
      title: "Play",
      subtitle: "kurogo/testing · module",
      kind: "module" as const,
      path: "/modules/testing/Play",
      hash: null,
      keywords: "testing/Play kurogo/testing Scoped browser play cursor"
    },
    {
      id: "symbol:testing/Play:play-interface",
      title: "Play",
      subtitle: "Play · Models",
      kind: "symbol" as const,
      path: "/modules/testing/Play",
      hash: "play-interface",
      keywords: "Play kurogo/testing models interface"
    },
    {
      id: "symbol:Browser:withdefaultcontext",
      title: "withDefaultContext",
      subtitle: "Browser · Combinators",
      kind: "symbol" as const,
      path: "/modules/Browser",
      hash: "withdefaultcontext",
      keywords: "Browser kurogo combinators default context options"
    },
    {
      id: "member:Browser:sessions-withpage",
      title: "Sessions.withPage",
      subtitle: "Browser · method",
      kind: "member" as const,
      path: "/modules/Browser",
      hash: "sessions-withpage",
      keywords: "Browser Sessions withPage kurogo method"
    },
    {
      id: "guide:installation",
      title: "Installation",
      subtitle: "Guide",
      kind: "guide" as const,
      path: "/",
      hash: "installation",
      keywords: "guide readme Installation"
    }
  ]

  it("prioritizes exact module matches over symbols, ranks member methods, and filters multi-token queries", () => {
    const playResults = searchDocs(sample, "play")
    assert.strictEqual(playResults[0]?.id, "module:testing/Play")
    assert.strictEqual(playResults[1]?.id, "symbol:testing/Play:play-interface")

    const memberExact = searchDocs(sample, "withPage")
    assert.strictEqual(memberExact[0]?.id, "member:Browser:sessions-withpage")

    const memberQualified = searchDocs(sample, "Sessions.withPage")
    assert.strictEqual(memberQualified[0]?.id, "member:Browser:sessions-withpage")

    const multiToken = searchDocs(sample, "browser default context")
    assert.strictEqual(multiToken.length, 1)
    assert.strictEqual(multiToken[0]?.id, "symbol:Browser:withdefaultcontext")

    const empty = searchDocs(sample, "   ")
    assert.deepStrictEqual(empty.map((item) => item.id), ["module:testing/Play"])
  })
})

describe("buildDocsSiteData", () => {
  let cachedDocsData: ReturnType<typeof buildDocsSiteData> | undefined = undefined
  const getDocsData = () => (cachedDocsData ??= buildDocsSiteData(repoRoot))

  it(
    "parses README and all @effect/docgen modules with fixed source links, interactive demo TOC, and highlighted code",
    async () => {
      const data = await getDocsData()

      assert.strictEqual(data.packageName, "kurogo")
      assert.isTrue(data.modules.length >= 30)
      assert.isTrue(data.palette.length > 0)
      assert.strictEqual(data.guide.toc[0]?.id, "interactive-demo")
      assert.isTrue(data.searchIndex.some((item) => item.path === "/playground"))
      assert.deepStrictEqual(
        data.groups.map((group) => group.label),
        ["kurogo", "kurogo/browsers", "kurogo/testing", "kurogo/bidi", "kurogo/cdp"]
      )

      const cdpClient = data.modulesBySlug["cdp/CdpClient"]
      assert.isDefined(cdpClient)
      assert.strictEqual(
        cdpClient.sourceUrl,
        "https://github.com/fiws/kurogo/tree/main/packages/kurogo/src/cdp/CdpClient.ts"
      )
      const makeExport = cdpClient.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "make")
      assert.isDefined(makeExport)
      assert.include(makeExport.sourceUrl ?? "", "/packages/kurogo/src/cdp/CdpClient.ts#L")
      assert.isNotNull(makeExport.signature)

      const cdpClientInterface = cdpClient.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "CdpClient" && entry.kind === "interface")
      assert.isDefined(cdpClientInterface)
      assert.strictEqual(cdpClientInterface.memberLayout, "entries")
      assert.strictEqual(
        codeToText(cdpClientInterface.signature!.lines),
        "export interface CdpClient extends CdpEndpoint"
      )
      assert.isDefined(cdpClientInterface.rawSignature)
      assert.deepStrictEqual(
        cdpClientInterface.members.map((m) => [m.name, m.kind]),
        [
          ["sessionId", "property"],
          ["eventsRaw", "method"],
          ["subscribeRaw", "method"],
          ["attach", "method"],
          ["session", "method"]
        ]
      )
      const attachMember = cdpClientInterface.members.find((m) => m.name === "attach")!
      assert.include(attachMember.sourceUrl ?? "", "/packages/kurogo/src/cdp/CdpClient.ts#L")
      assert.isTrue(attachMember.body.blocks.length >= 2)
      assert.isTrue(cdpClient.toc.some((entry) => entry.id === attachMember.id && entry.depth === 4))

      const browser = data.modulesBySlug["Browser"]
      assert.isDefined(browser)
      assert.isTrue(browser.categories.every((cat) => /^[A-Z]/.test(cat.name)))
      assert.isTrue(browser.toc.some((entry) => entry.depth === 2 && entry.mono === false))
      assert.isTrue(browser.toc.some((entry) => entry.depth === 3 && entry.mono === true))

      const sessions = browser.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "Sessions" && entry.kind === "interface")
      assert.isDefined(sessions)
      assert.strictEqual(sessions.memberLayout, "entries")
      assert.deepStrictEqual(
        sessions.members.map((m) => m.name),
        ["context", "page", "invalidate"]
      )
      const sessionPage = sessions.members.find((m) => m.name === "page")!
      assert.include(codeToText(sessionPage.signature!.lines), "page(name: K)")
      assert.include(JSON.stringify(sessionPage.body), "/modules/Page#page-interface")

      const browserContext = data.modulesBySlug["BrowserContext"]!
      const contextOptions = browserContext.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "ContextOptions" && entry.kind === "interface")
      assert.isDefined(contextOptions)
      assert.strictEqual(contextOptions.memberLayout, "properties")
      assert.isTrue(contextOptions.members.length >= 15)
      const contextOptionIds = new Set(contextOptions.members.map((m) => m.id))
      assert.isFalse(browserContext.toc.some((entry) => contextOptionIds.has(entry.id)))

      const contextInfo = browserContext.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "ContextInfo" && entry.kind === "interface")
      assert.isDefined(contextInfo)
      assert.strictEqual(contextInfo.members.length, 0)

      const play = data.modulesBySlug["testing/Play"]!
      const playInterface = play.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "Play" && entry.kind === "interface")
      assert.isDefined(playInterface)
      assert.strictEqual(playInterface.memberLayout, "entries")
      const withClock = playInterface.members.find((m) => m.name === "withClock")!
      assert.strictEqual(withClock.kind, "method")
      assert.strictEqual(codeToText(withClock.signature!.lines).match(/withClock</g)?.length, 2)

      const playExpect = play.categories
        .flatMap((category) => category.exports)
        .find((entry) => entry.name === "PlayExpect" && entry.kind === "interface")
      assert.isDefined(playExpect)
      assert.strictEqual(playExpect.members[0]?.kind, "call")

      const searchSendRaw = searchDocs(data.searchIndex, "sendRaw")
      assert.isTrue(searchSendRaw.some((item) => item.title === "BidiClient.sendRaw" && item.kind === "member"))
      const searchFulfill = searchDocs(data.searchIndex, "fulfillJson")
      assert.strictEqual(searchFulfill[0]?.title, "PlayNetwork.fulfillJson")

      assert.strictEqual(data.testRunner.title, "Test Runner (kurogo/testing)")
      assert.isTrue(data.testRunner.toc.some((entry) => entry.id === "writing-tests"))
      assert.isTrue(data.testRunner.toc.some((entry) => entry.id === "browsers-and-app-servers"))
      assert.isTrue(data.testRunner.toc.some((entry) => entry.id === "setup-cleanup-and-fixtures"))
      assert.isTrue(data.testRunner.toc.some((entry) => entry.id === "configuration-and-cli"))
      assert.isTrue(data.testRunner.codeBlocks.length >= 6)

      const searchTestRunner = searchDocs(data.searchIndex, "test runner")
      assert.isTrue(searchTestRunner.some((item) => item.path === "/test-runner"))
      const searchRunnerModule = searchDocs(data.searchIndex, "Runner")
      assert.isTrue(searchRunnerModule.some((item) => item.path === "/modules/testing/Runner"))

      const runnerMod = data.modulesBySlug["testing/Runner"]
      assert.isDefined(runnerMod)
      assert.isTrue(runnerMod.overviewCodeBlocks.length >= 1)

      // Schema.Error, Schema.TaggedError, and Context.Service classes expose structured fields/methods
      const browserErrorMod = data.modulesBySlug["BrowserError"]!
      const browserErrorExports = browserErrorMod.categories.flatMap((c) => c.exports)
      const browserErrorClass = browserErrorExports.find((e) => e.name === "BrowserError" && e.kind === "class")!
      assert.strictEqual(browserErrorClass.memberLayout, "properties")
      assert.isNull(browserErrorClass.rawSignature)
      assert.deepStrictEqual(
        browserErrorClass.members.map((m) => [m.name, m.optional === true, codeToText(m.signature!.lines)]),
        [
          ["_tag", false, "\"BrowserError\""],
          ["reason", false, "BrowserErrorReason"],
          ["cause", false, "BrowserErrorReason"],
          ["message", false, "string"]
        ]
      )
      assert.isTrue(browserErrorClass.members.every((m) => m.sourceUrl?.includes("/src/BrowserError.ts#L")))

      const timeoutErrorClass = browserErrorExports.find((e) => e.name === "TimeoutError" && e.kind === "class")!
      assert.strictEqual(timeoutErrorClass.memberLayout, "properties")
      assert.deepStrictEqual(
        timeoutErrorClass.members.map((m) => [m.name, m.optional === true, codeToText(m.signature!.lines)]),
        [
          ["_tag", false, "\"TimeoutError\""],
          ["operation", false, "string"],
          ["selector", true, "string"],
          ["duration", true, "string"],
          ["description", true, "string"],
          ["cause", true, "unknown"],
          ["message", false, "string"]
        ]
      )
      assert.isTrue(timeoutErrorClass.members.find((m) => m.name === "operation")!.body.blocks.length > 0)

      const protocolErrorClass = browserErrorExports.find((e) => e.name === "ProtocolError" && e.kind === "class")!
      assert.strictEqual(
        codeToText(protocolErrorClass.members.find((m) => m.name === "code")!.signature!.lines),
        "string | number"
      )

      const closedErrorClass = browserErrorExports.find((e) => e.name === "ClosedError" && e.kind === "class")!
      assert.strictEqual(
        codeToText(closedErrorClass.members.find((m) => m.name === "target")!.signature!.lines),
        "\"browser\" | \"context\" | \"page\" | \"frame\""
      )

      const cdpErrorClass = data.modulesBySlug["cdp/CdpError"]!.categories
        .flatMap((c) => c.exports)
        .find((e) => e.name === "CdpError" && e.kind === "class")!
      assert.deepStrictEqual(cdpErrorClass.members.map((m) => m.name), ["_tag", "reason", "cause", "message"])

      const bidiErrorClass = data.modulesBySlug["bidi/BidiError"]!.categories
        .flatMap((c) => c.exports)
        .find((e) => e.name === "BidiError" && e.kind === "class")!
      assert.deepStrictEqual(bidiErrorClass.members.map((m) => m.name), ["_tag", "reason", "cause", "message"])

      const appServerExports = data.modulesBySlug["testing/AppServer"]!.categories.flatMap((c) => c.exports)
      const startupErrorClass = appServerExports.find((e) => e.name === "ServerStartupError" && e.kind === "class")!
      assert.deepStrictEqual(
        startupErrorClass.members.map((m) => m.name),
        ["_tag", "id", "reason", "exitCode", "logs", "cause", "message"]
      )
      const appServerClass = appServerExports.find((e) => e.name === "AppServer" && e.kind === "class")!
      assert.deepStrictEqual(appServerClass.members.map((m) => m.name), ["url", "recentLogs", "awaitCrash"])

      const playErrorClass = play.categories
        .flatMap((c) => c.exports)
        .find((e) => e.name === "PlayError" && e.kind === "class")!
      assert.strictEqual(
        codeToText(playErrorClass.members.find((m) => m.name === "pageUrl")!.signature!.lines),
        "Option.Option<string>"
      )
      assert.strictEqual(
        codeToText(playErrorClass.members.find((m) => m.name === "transcript")!.signature!.lines),
        "ReadonlyArray<StepRecord>"
      )

      const assertionErrorClass = data.modulesBySlug["testing/Expect"]!.categories
        .flatMap((c) => c.exports)
        .find((e) => e.name === "AssertionError" && e.kind === "class")!
      assert.deepStrictEqual(
        assertionErrorClass.members.map((m) => m.name),
        ["_tag", "assertion", "expected", "actual", "selector", "description", "duration", "cause", "message"]
      )

      const testReporterClass = data.modulesBySlug["testing/Reporter"]!.categories
        .flatMap((c) => c.exports)
        .find((e) => e.name === "TestReporter" && e.kind === "class")!
      assert.strictEqual(testReporterClass.memberLayout, "entries")
      assert.deepStrictEqual(testReporterClass.members.map((m) => [m.name, m.kind]), [
        ["onEvent", "method"],
        ["onArtifact", "property"]
      ])

      assert.isTrue(
        searchDocs(data.searchIndex, "TimeoutError.operation").some((i) => i.title === "TimeoutError.operation")
      )
      assert.isTrue(
        searchDocs(data.searchIndex, "TestReporter.onEvent").some((i) => i.title === "TestReporter.onEvent")
      )

      assert.strictEqual(data.troubleshooting.title, "CI & Troubleshooting")
      assert.isTrue(data.troubleshooting.toc.some((entry) => entry.id === "linux-container-sandbox-flags"))
      assert.isTrue(data.troubleshooting.toc.some((entry) => entry.id === "github-actions-ci"))
      assert.isTrue(data.troubleshooting.toc.some((entry) => entry.id === "docker-and-linux-shared-libraries"))
      assert.isTrue(data.troubleshooting.codeBlocks.length >= 5)

      const searchTroubleshooting = searchDocs(data.searchIndex, "troubleshooting")
      assert.isTrue(searchTroubleshooting.some((item) => item.path === "/troubleshooting"))
      const searchDocker = searchDocs(data.searchIndex, "docker")
      assert.isTrue(searchDocker.some((item) => item.path === "/troubleshooting"))
      const searchSandbox = searchDocs(data.searchIndex, "no-sandbox")
      assert.isTrue(searchSandbox.some((item) => item.path === "/troubleshooting"))

      const guideJson = JSON.stringify(data.guide.document)
      assert.include(guideJson, "\"url\":\"/test-runner\"")
      assert.include(guideJson, "\"url\":\"/troubleshooting\"")
      assert.notInclude(guideJson, "https://fiws.github.io/kurogo")
    },
    30_000
  )

  it("keeps root README.md and packages/kurogo/README.md in sync", () => {
    const rootReadme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")
    const pkgReadme = fs.readFileSync(path.join(repoRoot, "packages/kurogo/README.md"), "utf8")
    assert.strictEqual(rootReadme, pkgReadme)
    assert.include(rootReadme, "Intercept.mockHtml")
    assert.include(rootReadme, "sandbox: false")
    assert.include(rootReadme, "--no-sandbox")
  })

  it("parses link preview targets and resolves module, export, and member docs", async () => {
    const data = await getDocsData()

    assert.deepStrictEqual(
      parsePreviewTarget("/modules/BrowserContext#browsercontext-interface", "Browser"),
      { slug: "BrowserContext", hash: "browsercontext-interface" }
    )
    assert.deepStrictEqual(
      parsePreviewTarget("/modules/testing/Play", null),
      { slug: "testing/Play", hash: null }
    )
    assert.deepStrictEqual(
      parsePreviewTarget("#sessions-interface", "Browser"),
      { slug: "Browser", hash: "sessions-interface" }
    )
    assert.isNull(parsePreviewTarget("#installation", null))
    assert.isNull(parsePreviewTarget("https://example.com", "Browser"))
    assert.isNull(parsePreviewTarget("/test-runner", "Browser"))

    const triggerId = makePreviewTriggerId(
      { slug: "testing/Play", hash: "play-interface" },
      "Browser-0-1"
    )
    assert.deepStrictEqual(parsePreviewTriggerId(triggerId), {
      slug: "testing/Play",
      hash: "play-interface"
    })
    assert.isNull(parsePreviewTriggerId("not-a-preview-id"))

    // Export preview (e.g. BrowserContext.BrowserContext link in Browser.newContext)
    const browserContextPreview = resolveLinkPreview(data, {
      slug: "BrowserContext",
      hash: "browsercontext-interface"
    })
    assert.isNotNull(browserContextPreview)
    assert.strictEqual(browserContextPreview.kind, "export")
    assert.strictEqual(browserContextPreview.title, "BrowserContext")
    assert.strictEqual(browserContextPreview.badge, "interface")
    assert.strictEqual(browserContextPreview.href, "/modules/BrowserContext#browsercontext-interface")
    assert.isNotNull(browserContextPreview.signature)
    assert.include(
      codeToText(browserContextPreview.signature.lines),
      "export interface BrowserContext"
    )
    assert.isTrue(browserContextPreview.body.blocks.length > 0)
    assert.isTrue(browserContextPreview.members.some((m) => m.name === "newPage"))
    assert.isTrue(browserContextPreview.members.some((m) => m.name === "cookies"))

    // Export preview for a Schema.Error class exposes its structured properties
    const timeoutPreview = resolveLinkPreview(data, {
      slug: "BrowserError",
      hash: "timeouterror-class"
    })
    assert.isNotNull(timeoutPreview)
    assert.strictEqual(timeoutPreview.kind, "export")
    assert.strictEqual(timeoutPreview.badge, "class")
    assert.isTrue(timeoutPreview.members.some((m) => m.name === "operation"))
    assert.isTrue(timeoutPreview.members.some((m) => m.name === "selector" && m.optional))
    assert.isFalse(timeoutPreview.members.some((m) => m.name === "[ReasonTypeId]"))

    // Module preview
    const modPreview = resolveLinkPreview(data, { slug: "BrowserContext", hash: null })
    assert.isNotNull(modPreview)
    assert.strictEqual(modPreview.kind, "module")
    assert.strictEqual(modPreview.badge, "module")
    assert.isTrue(modPreview.members.length > 0)

    // Member preview
    const browser = data.modulesBySlug["Browser"]!
    const browserInterface = browser.categories
      .flatMap((c) => c.exports)
      .find((e) => e.name === "Browser" && e.kind === "interface")!
    const newContextMember = browserInterface.members.find((m) => m.name === "newContext")!
    const memberPreview = resolveLinkPreview(data, {
      slug: "Browser",
      hash: newContextMember.id
    })
    assert.isNotNull(memberPreview)
    assert.strictEqual(memberPreview.kind, "member")
    assert.strictEqual(memberPreview.owner, "Browser")
    assert.strictEqual(memberPreview.title, "newContext")
    assert.strictEqual(memberPreview.badge, "method")

    // Verify Browser.newContext actually links to BrowserContext.BrowserContext
    assert.include(JSON.stringify(newContextMember.body), "/modules/BrowserContext#browsercontext-interface")

    // Unknown target returns null
    assert.isNull(resolveLinkPreview(data, { slug: "BrowserContext", hash: "does-not-exist" }))
    assert.isNull(resolveLinkPreview(data, { slug: "NonExistent", hash: null }))

    // Auto-linking turns API mentions in guides and module docs into real internal links
    const guideDocJson = JSON.stringify(data.guide.document)
    assert.include(guideDocJson, "\"url\":\"/modules/testing/Play\"")
    assert.include(guideDocJson, "\"url\":\"/modules/Frame#frameops-click\"")
    assert.include(guideDocJson, "\"url\":\"/modules/BrowserContext#browsercontext-addroute\"")
    assert.include(guideDocJson, "\"url\":\"/modules/BrowserError#strictmodeerror-class\"")

    assert.include(guideDocJson, "\"url\":\"/test-runner#html-reports-and-github-actions\"")

    const testRunnerJson = JSON.stringify(data.testRunner.document)
    assert.include(testRunnerJson, "\"url\":\"/modules/testing/Spec#provideshared\"")
    assert.include(testRunnerJson, "\"url\":\"/modules/testing/Runner#runcli\"")
    assert.include(testRunnerJson, "\"url\":\"/modules/testing/PlayFixture#chromium\"")
    assert.include(testRunnerJson, "\"url\":\"/modules/testing/GithubActionsReporter\"")

    const troubleshootingJson = JSON.stringify(data.troubleshooting.document)
    assert.include(troubleshootingJson, "\"url\":\"/modules/browsers/TinyBrowser#layerlaunch\"")
    assert.include(troubleshootingJson, "\"url\":\"/modules/browsers/Chromium#layerpool\"")
    assert.include(troubleshootingJson, "\"url\":\"/modules/testing/PlayFixture#chromium\"")

    // Generic globals like Effect/Scope/Schema/TestClock must not be auto-linked
    assert.notInclude(guideDocJson, "\"value\":\"Effect\"},\"url\"")
    assert.notInclude(guideDocJson, "\"value\":\"TestClock\"},\"url\"")

    // Module overviews auto-link references too, and inherited Page/Frame.frame resolves to FrameOps.frame
    const locatorOverviewJson = JSON.stringify(data.modulesBySlug["Locator"]!.overview)
    assert.include(locatorOverviewJson, "\"url\":\"/modules/Page#page-interface\"")
    assert.include(locatorOverviewJson, "\"url\":\"/modules/Frame#frame-interface\"")
    assert.include(locatorOverviewJson, "\"url\":\"/modules/BrowserError#strictmodeerror-class\"")
    const locatorExportsJson = JSON.stringify(data.modulesBySlug["Locator"]!.categories)
    assert.include(locatorExportsJson, "\"url\":\"/modules/Frame#frameops-frame\"")
  }, 30_000)
})
