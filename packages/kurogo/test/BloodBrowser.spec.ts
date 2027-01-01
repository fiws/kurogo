import { NodeServices, NodeSocket } from "@effect/platform-node"
import {
  type Cause,
  ConfigProvider,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Redacted,
  Schema,
  Sink,
  Stream
} from "effect"
import { FetchHttpClient } from "effect/http"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserPool, Dialog, Intercept, Locator } from "kurogo"
import { BloodBrowser, Chromium } from "kurogo/browsers"
import { CdpClient } from "kurogo/cdp"
import * as CdpBrowser from "kurogo/cdp-protocol/Browser"
import * as CdpPage from "kurogo/cdp-protocol/Page"
import { Dialogs, Fixture, Network, Play, Spec } from "kurogo/testing"
import * as NodeFs from "node:fs"
import * as NodePath from "node:path"
import {
  expectBrowserReason,
  makeControllableCdpBrowser,
  makeErrorWebSocketLayer,
  makeLocalHttpServer,
  makeMockBidiBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs
} from "./fixtures.ts"

const makePipeCdpResponder = Effect.fnUntraced(function*(
  versionProduct = "Chrome/151.0.0.0",
  userAgent = "Mozilla/5.0 blood-browser/0.1"
) {
  const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
    Effect.sync(() => {
      const text = decoder.decode(chunk).replace(/\0+$/, "")
      if (text.length === 0) return
      const cmd = JSON.parse(text) as { id: number; method: string }
      const result = cmd.method === "Browser.getVersion"
        ? {
          protocolVersion: "1.3",
          product: versionProduct,
          revision: "@pipe",
          userAgent,
          jsVersion: "0"
        }
        : {}
      Queue.offerUnsafe(fd4Queue, encoder.encode(`${JSON.stringify({ id: cmd.id, result })}\0`))
    })
  )

  return {
    fd3Sink,
    fd4Stream: Stream.fromQueue(fd4Queue)
  }
})

const findLocalBloodBrowser = (): string | undefined => {
  const pkg = `blood-browser-${process.platform}-${process.arch}`
  const bin = process.platform === "win32" ? "blood-browser.exe" : "blood-browser"
  const pkgLink = NodePath.resolve(import.meta.dirname, "../node_modules/@context-dot-dev/blood-browser")
  try {
    const realPkg = NodeFs.realpathSync(pkgLink)
    const sibling = NodePath.join(NodePath.dirname(realPkg), pkg, "bin", bin)
    if (NodeFs.existsSync(sibling)) return sibling
    const nested = NodePath.join(realPkg, "node_modules", "@context-dot-dev", pkg, "bin", bin)
    if (NodeFs.existsSync(nested)) return nested
  } catch {
    // not installed locally
  }
  const hoisted = NodePath.resolve(import.meta.dirname, `../node_modules/@context-dot-dev/${pkg}/bin/${bin}`)
  if (NodeFs.existsSync(hoisted)) return hoisted
  return undefined
}

const LIVE_BLOOD_BROWSER_PATH = process.env.BLOOD_BROWSER_PATH ??
  process.env.BLOOD_BROWSER_BINARY ??
  process.env.BLOOD_BROWSER_BIN ??
  findLocalBloodBrowser()

const LIVE_PAGE_HTML = `<!doctype html>
<html>
  <head><title>BloodBrowser Live Test</title></head>
  <body>
    <h1 data-testid="heading">Hello BloodBrowser</h1>
    <input id="name-input" type="text" />
    <button id="greet-btn" type="button">Greet</button>
    <button id="fetch-btn" type="button">Fetch API</button>
    <button id="prompt-btn" type="button">Ask Prompt</button>
    <a id="dl-link" href="/download">Download CSV</a>
    <div id="output"></div>
    <script>
      document.getElementById("greet-btn").addEventListener("click", () => {
        const val = document.getElementById("name-input").value
        document.getElementById("output").textContent = "Hi, " + val + "!"
        console.log("greeted:" + val)
      })
      document.getElementById("fetch-btn").addEventListener("click", async () => {
        const res = await fetch("/api/greeting")
        const data = await res.json()
        document.getElementById("output").textContent = data.message
      })
      document.getElementById("prompt-btn").addEventListener("click", () => {
        const answer = prompt("Who are you?", "guest")
        document.getElementById("output").textContent = "prompt:" + String(answer)
      })
    </script>
  </body>
</html>`

export default Spec.merge([
  Spec.suite("BloodBrowser", [
    Spec.test("resolves executablePath, ConfigProvider env vars, install dirs, PATH, node_modules, and fails cleanly", () =>
      Effect.gen(function*() {
        const platformPkg = `blood-browser-${process.platform}-${process.arch}`
        const binName = process.platform === "win32" ? "blood-browser.exe" : "blood-browser"
        const pnpmSiblingBin = `/store/.pnpm/@context-dot-dev/${platformPkg}/bin/${binName}`
        const existing = new Set([
          "/opt/blood-browser/blood-browser",
          "/env/blood-path",
          "/env/blood-binary",
          "/opt/bb-install/blood-browser",
          "/home/dev/.local/bin/blood-browser",
          "/custom-prefix/bin/blood-browser",
          "/path/bin/blood-browser",
          "C:\\Tools\\blood-browser.exe",
          pnpmSiblingBin
        ])
        const fs = makeMockExecutableFs((path) => existing.has(path), {
          realPath: (path) => {
            if (path === ".") return Effect.succeed("/workspace/app")
            if (path === "/workspace/app/node_modules/@context-dot-dev/blood-browser") {
              return Effect.succeed("/store/.pnpm/@context-dot-dev/blood-browser")
            }
            return Effect.succeed(path)
          }
        })

        Assert.strictEquals(
          yield* BloodBrowser.resolveExecutable({ executablePath: "/opt/blood-browser/blood-browser" }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs)
          ),
          "/opt/blood-browser/blood-browser"
        )
        Assert.strictEquals(
          yield* BloodBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({
                env: { BLOOD_BROWSER_PATH: "/env/blood-path", BLOOD_BROWSER_BINARY: "/env/blood-binary" }
              })
            )
          ),
          "/env/blood-path"
        )
        Assert.strictEquals(
          yield* BloodBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { BLOOD_BROWSER_INSTALL_DIR: "/opt/bb-install" } })
            )
          ),
          "/opt/bb-install/blood-browser"
        )
        Assert.strictEquals(
          yield* BloodBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { PREFIX: "/custom-prefix" } })
            )
          ),
          "/custom-prefix/bin/blood-browser"
        )
        Assert.strictEquals(
          yield* BloodBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { HOME: "/home/dev" } })
            )
          ),
          "/home/dev/.local/bin/blood-browser"
        )
        Assert.strictEquals(
          yield* BloodBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { PATH: "C:\\Missing;\"C:\\Tools\"" } })
            )
          ),
          "C:\\Tools\\blood-browser.exe"
        )
        if (
          ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64"].includes(`${process.platform}-${process.arch}`)
        ) {
          Assert.strictEquals(
            yield* BloodBrowser.resolveExecutable().pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} }))
            ),
            pnpmSiblingBin
          )
        }

        const missing = yield* BloodBrowser.resolveExecutable({ executablePath: "/missing/blood-browser" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )
        Assert.strictEquals(missing.executablePath, "/missing/blood-browser")

        const emptyFs = makeMockExecutableFs(() => false)
        const largePath = Array.from({ length: 14 }, (_, i) => `/bb/bin-${i}`).join(":")
        const notFound = yield* BloodBrowser.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, emptyFs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: largePath, BLOOD_BROWSER_INSTALL_DIR: "/opt/bb" } })
          ),
          expectBrowserReason("LaunchError")
        )
        Assert.includes(notFound.description, "Could not locate a BloodBrowser executable")
        Assert.includes(
          notFound.description,
          "BLOOD_BROWSER_PATH, BLOOD_BROWSER_BINARY, BLOOD_BROWSER_BIN, BLOOD_BROWSER_INSTALL_DIR"
        )
        Assert.includes(notFound.description, "/opt/bb/blood-browser")
        Assert.match(notFound.description, /\(\+\d+ more\)/)
      })),

    Spec.test("launches over --remote-debugging-pipe (fd3/fd4), forwards flags, and sanitizes npm wrapper env", () =>
      Effect.gen(function*() {
        const captured: {
          command: string
          args: ReadonlyArray<string>
          env: Record<string, unknown> | undefined
          killSignal: unknown
          forceKillAfter: unknown
        } = {
          command: "",
          args: [],
          env: undefined,
          killSignal: undefined,
          forceKillAfter: undefined
        }

        const { fd3Sink, fd4Stream } = yield* makePipeCdpResponder()
        const mockHandle = makeMockChildProcessHandle({
          pid: 5150,
          getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
          getOutputFd: (fd) => (fd === 4 ? fd4Stream : Stream.empty)
        })
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            captured.command = command.command
            captured.args = command.args as ReadonlyArray<string>
            captured.env = command.options.env as Record<string, unknown> | undefined
            captured.killSignal = command.options.killSignal
            captured.forceKillAfter = command.options.forceKillAfter
          }
          return Effect.succeed(mockHandle)
        })
        const fs = makeMockExecutableFs((path) => path === "/usr/local/bin/blood-browser", {
          makeTempDirectoryScoped: (opts) => Effect.succeed(`/tmp/${opts?.prefix ?? "tmp"}test`)
        })

        const secretVal = Redacted.make("secret-env")
        const ver = yield* Effect.flatMap(Browser.Browser, (b) => b.version).pipe(
          Effect.provide(
            BloodBrowser.layerLaunch({
              executablePath: "/usr/local/bin/blood-browser",
              processPerPage: true,
              args: ["--window-size=1280,800"],
              env: { MY_SECRET: secretVal }
            }).pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
            )
          )
        )

        Assert.strictEquals(captured.command, "/usr/local/bin/blood-browser")
        Assert.strictEquals(captured.killSignal, "SIGTERM")
        Assert.strictEquals(captured.forceKillAfter, "2 seconds")
        Assert.equals(captured.args, [
          "--no-startup-window",
          "--user-data-dir=/tmp/kurogo-blood-browser-test",
          "--remote-debugging-pipe",
          "--process-per-page",
          "--window-size=1280,800"
        ])
        Assert.isTrue("npm_config_user_agent" in (captured.env ?? {}))
        Assert.isUndefined(captured.env?.npm_config_user_agent)
        Assert.isTrue("npm_lifecycle_event" in (captured.env ?? {}))
        Assert.isUndefined(captured.env?.npm_lifecycle_event)
        Assert.isTrue("npm_execpath" in (captured.env ?? {}))
        Assert.isUndefined(captured.env?.npm_execpath)
        Assert.isTrue(Redacted.isRedacted(captured.env?.MY_SECRET))
        Assert.strictEquals(Redacted.value(captured.env?.MY_SECRET as Redacted.Redacted<string>), "secret-env")
        Assert.strictEquals(ver.product, "Chrome/151.0.0.0")
        Assert.includes(ver.userAgent ?? "", "blood-browser")
      })),

    Spec.test("avoids duplicating --no-startup-window/--no-first-page/--process-per-page and supports launchCdp", () =>
      Effect.gen(function*() {
        let spawnedArgs: ReadonlyArray<string> = []
        const { fd3Sink, fd4Stream } = yield* makePipeCdpResponder()
        const mockHandle = makeMockChildProcessHandle({
          pid: 5151,
          getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
          getOutputFd: (fd) => (fd === 4 ? fd4Stream : Stream.empty)
        })
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            spawnedArgs = command.args as ReadonlyArray<string>
          }
          return Effect.succeed(mockHandle)
        })
        const fs = makeMockExecutableFs((path) => path === "/usr/local/bin/blood-browser", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-blood-browser-cdp")
        })

        const ver = yield* Effect.flatMap(CdpClient.CdpClient, (c) => c.send(CdpBrowser.getVersion)).pipe(
          Effect.provide(
            BloodBrowser.layerLaunchCdp({
              executablePath: "/usr/local/bin/blood-browser",
              userDataDir: "/custom/profile",
              processPerPage: true,
              args: ["--no-first-page", "--process-per-page"]
            }).pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
            )
          )
        )

        Assert.equals(spawnedArgs, [
          "--user-data-dir=/custom/profile",
          "--remote-debugging-pipe",
          "--no-first-page",
          "--process-per-page"
        ])
        Assert.strictEquals(ver.product, "Chrome/151.0.0.0")
      })),

    Spec.test("populates LaunchError.exitCode and stderr when BloodBrowser exits before startup completes", () =>
      Effect.gen(function*() {
        const encoder = new TextEncoder()
        const mockHandle = makeMockChildProcessHandle({
          pid: 5199,
          exitCode: 2,
          isRunning: false,
          stderr: Stream.succeed(encoder.encode("blood-browser: invalid flag\n")),
          all: Stream.empty
        })
        const spawner = ChildProcessSpawner.make(() => Effect.succeed(mockHandle))
        const fs = makeMockExecutableFs((path) => path === "/usr/local/bin/blood-browser", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-blood-browser-crash")
        })

        const err = yield* Effect.scoped(
          BloodBrowser.launch({ executablePath: "/usr/local/bin/blood-browser" })
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )

        Assert.strictEquals(err.executablePath, "/usr/local/bin/blood-browser")
        Assert.strictEquals(err.exitCode, 2)
        Assert.strictEquals(err.stderr, "blood-browser: invalid flag")
        Assert.includes(err.description, "BloodBrowser exited before completing startup")
      })),

    Spec.test("connects with bearer token on HTTP discovery and WebSocket upgrade, respects explicit Authorization, and bounds openTimeout", () =>
      Effect.gen(function*() {
        const httpAuths: Array<string | undefined> = []
        const wsCalls: Array<{
          readonly url: string
          readonly headers: Readonly<Record<string, string>> | undefined
        }> = []

        const mockHttp = HttpClient.make((request) => {
          httpAuths.push(request.headers.authorization)
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  Browser: "Chrome/151.0.0.0",
                  "Protocol-Version": "1.3",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc"
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              )
            )
          )
        })
        const captureWs = makeErrorWebSocketLayer((url, options) => {
          wsCalls.push({
            url,
            headers: (options as { readonly headers?: Readonly<Record<string, string>> } | undefined)?.headers
          })
        })

        yield* Effect.scoped(
          BloodBrowser.connect("http://127.0.0.1:9222", {
            token: Redacted.make("s3cret")
          })
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttp),
          Effect.provide(captureWs),
          expectBrowserReason("TransportError")
        )

        Assert.strictEquals(httpAuths[0], "Bearer s3cret")
        Assert.strictEquals(wsCalls[0]?.url, "ws://127.0.0.1:9222/devtools/browser/abc")
        Assert.strictEquals(wsCalls[0]?.headers?.authorization, "Bearer s3cret")

        // Explicit Authorization header takes precedence over token
        yield* Effect.scoped(
          BloodBrowser.makeWebSocket("ws://127.0.0.1:9222/devtools/browser/abc", {
            token: "ignored-token",
            headers: { Authorization: "Bearer explicit-token", "X-Custom": "1" }
          })
        ).pipe(
          Effect.provide(captureWs),
          expectBrowserReason("TransportError")
        )
        Assert.strictEquals(wsCalls[1]?.headers?.authorization, "Bearer explicit-token")
        Assert.strictEquals(wsCalls[1]?.headers?.["x-custom"], "1")

        // openTimeout triggers TimeoutError with BloodBrowser.connect operation
        const hangingHttp = HttpClient.make(() => Effect.never)
        const fiber = yield* Effect.scoped(
          BloodBrowser.connect("http://127.0.0.1:9222", { openTimeout: "500 millis" })
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, hangingHttp),
          Effect.provide(captureWs),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("500 millis")
        const timeoutErr = yield* Fiber.join(fiber)
        Assert.strictEquals(timeoutErr.operation, "BloodBrowser.connect")
      })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),

    Spec.test("exposes cdp, cdpSession, send, fromCdp, and rejects non-CDP browsers with UnsupportedError", () =>
      Effect.gen(function*() {
        const cdpMock = yield* makeControllableCdpBrowser()
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            Assert.isTrue(CdpClient.isCdpClient(yield* BloodBrowser.cdp(browser)))
            const page = yield* browser.newPage()
            const session = yield* BloodBrowser.cdpSession(page)
            Assert.isTrue(session.sessionId.length > 0)
            yield* BloodBrowser.send(page, CdpPage.bringToFront)
          })
        ).pipe(Effect.provide(cdpMock.layer))

        const bidiMock = yield* makeMockBidiBrowser()
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            Assert.strictEquals(
              (yield* BloodBrowser.cdp(browser).pipe(expectBrowserReason("UnsupportedError"))).feature,
              "cdp"
            )
            Assert.strictEquals(
              (yield* BloodBrowser.cdpSession(page).pipe(expectBrowserReason("UnsupportedError"))).feature,
              "cdpSession"
            )
            Assert.strictEquals(
              (yield* BloodBrowser.send(page, CdpPage.bringToFront).pipe(expectBrowserReason("UnsupportedError")))
                .feature,
              "cdpSession"
            )
          })
        ).pipe(Effect.provide(bidiMock.layer))
      }))
  ]),

  Spec.suite("Live BloodBrowser", [
    Spec.test(
      "drives navigation, locators, Schema evaluation, screenshots, PDFs, cookies, init scripts, interception, dialogs, downloads, and raw CDP",
      () =>
        Effect.gen(function*() {
          const { url: baseUrl } = yield* makeLocalHttpServer((req, res) => {
            if (req.url === "/api/greeting") {
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ message: "from-server" }))
              return
            }
            if (req.url === "/download") {
              res.writeHead(200, {
                "content-type": "text/csv",
                "content-disposition": "attachment; filename=\"report.csv\""
              })
              res.end("col1,col2\n1,2\n")
              return
            }
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
            res.end(LIVE_PAGE_HTML)
          })

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ver = yield* browser.version
              Assert.includes((ver.userAgent ?? "").toLowerCase(), "blood-browser")

              const ctx = yield* browser.newContext({ viewport: { width: 800, height: 600 } })
              const page = yield* ctx.newPage
              yield* page.addInitScript(() => {
                ;(globalThis as unknown as { __initTag?: string }).__initTag = "injected"
              })

              const nav = yield* page.goto(`${baseUrl}/`, { waitUntil: "load" })
              Assert.isTrue(Option.isSome(nav))
              if (Option.isSome(nav)) Assert.strictEquals(nav.value.status, 200)
              Assert.strictEquals(yield* page.title, "BloodBrowser Live Test")

              const initTag = yield* page.evaluate(
                Schema.Struct({ tag: Schema.String }),
                () => ({ tag: (globalThis as unknown as { __initTag?: string }).__initTag ?? "" })
              )
              Assert.strictEquals(initTag.tag, "injected")

              yield* page.fill(Locator.css("#name-input"), "Effect")
              const msg = yield* page.expectEvent(
                page.click(Locator.css("#greet-btn")),
                "console",
                (entry) => entry.text.includes("greeted:Effect")
              )
              Assert.includes(msg.text, "greeted:Effect")
              Assert.strictEquals(yield* page.innerText(Locator.css("#output")), "Hi, Effect!")

              const png = yield* page.screenshot()
              Assert.strictEquals(png[0], 0x89)
              Assert.strictEquals(png[1], 0x50)

              const pdf = yield* page.pdf()
              Assert.strictEquals(new TextDecoder().decode(pdf.slice(0, 5)), "%PDF-")

              yield* ctx.setCookies([{ name: "bb_sid", value: "xyz123", url: `${baseUrl}/` }])
              Assert.isTrue((yield* ctx.cookies([`${baseUrl}/`])).some((c) => c.name === "bb_sid"))

              yield* Effect.scoped(
                Effect.gen(function*() {
                  yield* page.addRoute(Intercept.mockJson("**/api/greeting", { message: "mocked-by-effect" }))
                  yield* page.click(Locator.css("#fetch-btn"))
                  const text = yield* page.waitForFunction(() => {
                    const t = document.getElementById("output")?.textContent ?? ""
                    return t === "mocked-by-effect" ? t : null
                  })
                  Assert.strictEquals(text, "mocked-by-effect")
                })
              )

              yield* Effect.scoped(
                Effect.gen(function*() {
                  yield* page.onDialog(() => Dialog.accept("Ada"))
                  yield* page.click(Locator.css("#prompt-btn"))
                  Assert.strictEquals(yield* page.innerText(Locator.css("#output")), "prompt:Ada")
                })
              )

              const downloaded = yield* page.withDownload(
                page.click(Locator.css("#dl-link")),
                (dl) =>
                  Effect.gen(function*() {
                    Assert.strictEquals(dl.suggestedFilename, "report.csv")
                    return yield* dl.text.pipe(Effect.provide(NodeServices.layer))
                  })
              )
              Assert.strictEquals(downloaded, "col1,col2\n1,2\n")

              // Raw CDP command via BloodBrowser.send
              const tree = yield* BloodBrowser.send(page, CdpPage.getFrameTree)
              Assert.strictEquals(tree.frameTree.frame.url, `${baseUrl}/`)
            })
          ).pipe(
            Browser.withDefaultTimeout("10 seconds"),
            Effect.provide(BloodBrowser.layerLaunch().pipe(Layer.provide(NodeServices.layer)))
          )
        }),
      { timeout: "30000 millis" }
    ),

    Spec.test(
      "drives kurogo/testing Play cursor via BloodBrowser.layerPool",
      () =>
        Effect.gen(function*() {
          const { url: baseUrl } = yield* makeLocalHttpServer((req, res) => {
            if (req.url === "/api/greeting") {
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ message: "from-server" }))
              return
            }
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
            res.end(LIVE_PAGE_HTML)
          })

          const GetGreeting = Network.define("GetGreeting", {
            method: "GET",
            url: "/api/greeting",
            response: Schema.Struct({ message: Schema.String })
          })

          const poolLayer = BloodBrowser.layerPool({ min: 1, max: 1 }).pipe(
            BrowserPool.withDefaultContext({ baseUrl, viewport: { width: 800, height: 600 } }),
            Layer.provide(NodeServices.layer)
          )

          yield* Effect.gen(function*() {
            const pool = yield* BrowserPool.BrowserPool
            const play = yield* Play.open(pool, {
              url: "/",
              timeout: "10 seconds",
              hold: [GetGreeting],
              failOnPageError: true
            })
            yield* play.expect(Locator.testId("heading")).toHaveText("Hello BloodBrowser")
            yield* play.click(Locator.css("#fetch-btn"))
            const held = yield* play.network.expectExact(GetGreeting)
            yield* play.network.fulfillJson(held, { message: "play-fulfilled" })
            yield* play.expect(Locator.css("#output")).toHaveText("play-fulfilled")

            yield* play.dialogs.expect({
              match: { type: "prompt", message: /who are you/i },
              action: Dialogs.accept("Grace")
            })
            yield* play.click(Locator.css("#prompt-btn"))
            yield* play.expect(Locator.css("#output")).toHaveText("prompt:Grace")
          }).pipe(Effect.scoped, Effect.provide(poolLayer))
        }),
      { timeout: "30000 millis" }
    ),

    Spec.test(
      "connects to a running blood-browser serve --cdp server over HTTP discovery and WebSocket with bearer token",
      () =>
        Effect.gen(function*() {
          const token = Redacted.make("live-test-token")
          const proc = yield* Effect.provide(
            ChildProcessSpawner.ChildProcessSpawner.pipe(
              Effect.flatMap((spawner) =>
                spawner.spawn(
                  ChildProcess.make(
                    LIVE_BLOOD_BROWSER_PATH!,
                    ["serve", "--cdp", "--port", "0", "--allow-private-networks"],
                    {
                      env: { BLOOD_BROWSER_TOKEN: token },
                      extendEnv: true,
                      stdin: "ignore",
                      stdout: "pipe",
                      stderr: "pipe"
                    }
                  )
                )
              )
            ),
            NodeServices.layer
          )

          const wsLine = yield* proc.stderr.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter((line) => line.includes("DevTools listening on ws://")),
            Stream.runHead
          )
          const wsUrl = /ws:\/\/\S+/.exec(Option.getOrThrow(wsLine))![0]
          const httpUrl = `http://${new URL(wsUrl).host}`

          const connectDeps = Layer.merge(FetchHttpClient.layer, NodeSocket.layerWebSocketConstructor)

          // HTTP discovery with token
          const httpTitle = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              yield* page.setContent("<title>Connected HTTP</title><h1>Hi</h1>")
              return yield* page.title
            })
          ).pipe(
            Effect.provide(BloodBrowser.layerConnect(httpUrl, { token }).pipe(Layer.provide(connectDeps)))
          )
          Assert.strictEquals(httpTitle, "Connected HTTP")

          // Direct WebSocket with token
          const wsTitle = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              yield* page.setContent("<title>Connected WS</title><h1>Hi</h1>")
              return yield* page.title
            })
          ).pipe(
            Effect.provide(
              BloodBrowser.layerWebSocket(wsUrl, { token }).pipe(
                Layer.provide(NodeSocket.layerWebSocketConstructor)
              )
            )
          )
          Assert.strictEquals(wsTitle, "Connected WS")

          // Also interoperates with Chromium.layerConnect using explicit Authorization header
          const chrTitle = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              yield* page.setContent("<title>Connected Chromium</title>")
              return yield* page.title
            })
          ).pipe(
            Effect.provide(
              Chromium.layerConnect(httpUrl, {
                headers: { Authorization: Redacted.make(`Bearer ${Redacted.value(token)}`) }
              }).pipe(Layer.provide(connectDeps))
            )
          )
          Assert.strictEquals(chrTitle, "Connected Chromium")
        }),
      { timeout: "30000 millis" }
    )
  ]).pipe(
    Spec.priority(50),
    Spec.skipIf(() => LIVE_BLOOD_BROWSER_PATH === undefined, "blood-browser binary not found")
  )
])
