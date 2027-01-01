import { NodeServices } from "@effect/platform-node"
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Option, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserPool, Dialog, Intercept, Locator } from "kurogo"
import { BidiClient } from "kurogo/bidi"
import * as Session from "kurogo/bidi-protocol/Session"
import { Chromium, TinyBrowser } from "kurogo/browsers"
import { Dialogs, Fixture, Network, Play, Spec } from "kurogo/testing"
import * as NodeFs from "node:fs"
import * as NodePath from "node:path"
import {
  expectBrowserReason,
  makeBidiHandshakeWebSocketLayer,
  makeErrorWebSocketLayer,
  makeLocalHttpServer,
  makeMockBidiBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs
} from "./fixtures.ts"

const makeTinyBidiWsLayer = (onConnect?: ((url: string) => void) | undefined) =>
  makeBidiHandshakeWebSocketLayer({
    sessionId: "tb-1",
    browserName: "tinybrowser",
    browserVersion: "0.0.17",
    userAgent: "TinyBrowser/0.0.17",
    onConnect
  })

const LOCAL_TINYBROWSER_BIN = NodePath.resolve(import.meta.dirname, "../node_modules/.bin/tinybrowser")
const LIVE_TINYBROWSER_PATH = process.env.TINYBROWSER_PATH ??
  process.env.TINYBROWSER_BINARY ??
  (NodeFs.existsSync(LOCAL_TINYBROWSER_BIN) ? LOCAL_TINYBROWSER_BIN : undefined)

const liveBaseLayer = Layer.merge(NodeServices.layer, Socket.layerWebSocketConstructorGlobal)

const LIVE_PAGE_HTML = `<!doctype html>
<html>
  <head><title>TinyBrowser Live Test</title></head>
  <body>
    <h1 data-testid="heading">Hello TinyBrowser</h1>
    <input id="name-input" type="text" />
    <button id="greet-btn" type="button">Greet</button>
    <button id="fetch-btn" type="button">Fetch API</button>
    <button id="prompt-btn" type="button">Ask Prompt</button>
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
  Spec.suite("TinyBrowser", [
    Spec.test("resolves executablePath, ConfigProvider env vars, install dirs, PATH, and fails with LaunchError", () =>
      Effect.gen(function*() {
        const existing = new Set([
          "/opt/tinybrowser/tinybrowser",
          "/env/tinybrowser-path",
          "/env/tinybrowser-binary",
          "/home/dev/.local/bin/tinybrowser",
          "C:\\Users\\dev\\AppData\\Local\\tinybrowser\\bin\\tinybrowser.exe",
          "/path/bin/tinybrowser",
          "C:\\Tools\\tinybrowser.exe"
        ])
        const fs = makeMockExecutableFs((path) => existing.has(path))

        Assert.strictEquals(
          yield* TinyBrowser.resolveExecutable({ executablePath: "/opt/tinybrowser/tinybrowser" }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs)
          ),
          "/opt/tinybrowser/tinybrowser"
        )
        Assert.strictEquals(
          yield* TinyBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({
                env: { TINYBROWSER_PATH: "/env/tinybrowser-path", TINYBROWSER_BINARY: "/env/tinybrowser-binary" }
              })
            )
          ),
          "/env/tinybrowser-path"
        )
        Assert.strictEquals(
          yield* TinyBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { HOME: "/home/dev" } })
            )
          ),
          "/home/dev/.local/bin/tinybrowser"
        )
        Assert.strictEquals(
          yield* TinyBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" } })
            )
          ),
          "C:\\Users\\dev\\AppData\\Local\\tinybrowser\\bin\\tinybrowser.exe"
        )
        Assert.strictEquals(
          yield* TinyBrowser.resolveExecutable().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { PATH: "C:\\Missing;\"C:\\Tools\"" } })
            )
          ),
          "C:\\Tools\\tinybrowser.exe"
        )

        const missing = yield* TinyBrowser.resolveExecutable({ executablePath: "/missing/tinybrowser" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )
        Assert.strictEquals(missing.executablePath, "/missing/tinybrowser")
      })),

    Spec.test("isolates daemon env, forwards CLI args, parses split JSON ready line, and normalizes connect URLs", () =>
      Effect.gen(function*() {
        const captured: { args: ReadonlyArray<string>; env: Record<string, unknown> | undefined } = {
          args: [],
          env: undefined
        }
        const urls: Array<string> = []
        const encoder = new TextEncoder()

        const mockHandle = makeMockChildProcessHandle({
          pid: 777,
          stdout: Stream.make(
            encoder.encode("{\"profile\":\"work\",\"pid\":777,"),
            encoder.encode("\"host\":\"127.0.0.1\",\"port\":41234,\"url\":\"http://127.0.0.1:41234\"}\n")
          ),
          stderr: Stream.make(encoder.encode("INFO starting\n"))
        })
        let spawnedKillSignal: unknown = undefined
        let spawnedForceKillAfter: unknown = undefined
        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") {
            captured.args = command.args as ReadonlyArray<string>
            captured.env = command.options.env as Record<string, unknown> | undefined
            spawnedKillSignal = command.options.killSignal
            spawnedForceKillAfter = command.options.forceKillAfter
          }
          return Effect.succeed(mockHandle)
        })
        const fs = makeMockExecutableFs((path) => path === "/usr/local/bin/tinybrowser", {
          makeTempDirectoryScoped: (opts) => Effect.succeed(`/tmp/${opts?.prefix ?? "tmp"}test`)
        })

        const ver = yield* Effect.flatMap(Browser.Browser, (b) => b.version).pipe(
          Effect.provide(
            TinyBrowser.layerLaunch({
              executablePath: "/usr/local/bin/tinybrowser",
              profile: "work",
              port: 0,
              sandbox: false,
              args: ["--log-level", "debug"]
            }).pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
              Layer.provide(makeTinyBidiWsLayer((u) => urls.push(u)))
            )
          )
        )

        Assert.strictEquals(spawnedKillSignal, "SIGTERM")
        Assert.strictEquals(spawnedForceKillAfter, "2 seconds")
        Assert.equals(captured.args, [
          "daemon",
          "serve",
          "--profile",
          "work",
          "--port",
          "0",
          "--no-sandbox",
          "--log-level",
          "debug"
        ])
        Assert.strictEquals(captured.env?.XDG_DATA_HOME, "/tmp/kurogo-tinybrowser-test")
        Assert.isTrue("XDG_RUNTIME_DIR" in (captured.env ?? {}))
        Assert.isUndefined(captured.env?.XDG_RUNTIME_DIR)
        Assert.isTrue("TINYBROWSER_START_HANDSHAKE" in (captured.env ?? {}))
        Assert.isUndefined(captured.env?.TINYBROWSER_START_HANDSHAKE)
        Assert.strictEquals(urls[0], "ws://127.0.0.1:41234/session")
        Assert.strictEquals(ver.product, "tinybrowser/0.0.17")

        yield* Effect.flatMap(Browser.Browser, (b) => b.version).pipe(
          Effect.provide(
            TinyBrowser.layerConnect(Effect.succeed("https://127.0.0.1:41234/session/abc")).pipe(
              Layer.provide(makeTinyBidiWsLayer((u) => urls.push(u)))
            )
          )
        )
        Assert.strictEquals(urls[1], "wss://127.0.0.1:41234/session/abc")
      })),

    Spec.test("reports LaunchError diagnostics on early exit and launchTimeout, and maps unsupported BiDi commands", () =>
      Effect.gen(function*() {
        const encoder = new TextEncoder()
        const fs = makeMockExecutableFs((path) => path === "/usr/local/bin/tinybrowser", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-tinybrowser-err")
        })

        const crashErr = yield* Effect.scoped(
          TinyBrowser.launch({ executablePath: "/usr/local/bin/tinybrowser" })
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeMockChildProcessHandle({
                  pid: 991,
                  exitCode: 2,
                  isRunning: false,
                  stdout: Stream.empty,
                  stderr: Stream.succeed(encoder.encode("error: bind failed\n"))
                })
              )
            )
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provide(makeTinyBidiWsLayer()),
          expectBrowserReason("LaunchError")
        )
        Assert.strictEquals(crashErr.exitCode, 2)
        Assert.includes(crashErr.stderr ?? "", "bind failed")
        Assert.notIncludes(crashErr.description, "Hint:")

        const sandboxStderr =
          "ERROR daemon renderer failed to start: renderer handshake failed: renderer Landlock sandbox not enforced by host kernel (pass --no-sandbox only inside an already-isolated container)"
        const sandboxErr = yield* Effect.scoped(
          TinyBrowser.launch({ executablePath: "/usr/local/bin/tinybrowser" })
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeMockChildProcessHandle({
                  pid: 994,
                  exitCode: 1,
                  isRunning: false,
                  stdout: Stream.empty,
                  stderr: Stream.succeed(encoder.encode(`${sandboxStderr}\n`))
                })
              )
            )
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provide(makeTinyBidiWsLayer()),
          expectBrowserReason("LaunchError")
        )
        Assert.strictEquals(sandboxErr.exitCode, 1)
        Assert.strictEquals(sandboxErr.stderr, sandboxStderr)
        Assert.includes(sandboxErr.description, "sandbox: false")

        const missingFs = makeMockExecutableFs(() => false)
        const largePath = Array.from({ length: 14 }, (_, i) => `/tb/bin-${i}`).join(":")
        const notFoundErr = yield* TinyBrowser.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, missingFs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: largePath, TINYBROWSER_INSTALL_DIR: "/opt/tb" } })
          ),
          expectBrowserReason("LaunchError")
        )
        Assert.includes(
          notFoundErr.description,
          "TINYBROWSER_PATH, TINYBROWSER_BINARY, TINYBROWSER_BIN, TINYBROWSER_INSTALL_DIR"
        )
        Assert.includes(notFoundErr.description, "/opt/tb/tinybrowser")
        Assert.match(notFoundErr.description, /\(\+\d+ more\)/)

        const fiber = yield* Effect.scoped(
          TinyBrowser.launch({ executablePath: "/usr/local/bin/tinybrowser", launchTimeout: "500 millis" })
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(makeMockChildProcessHandle({ pid: 992, stdout: Stream.never }))
            )
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provide(makeTinyBidiWsLayer()),
          expectBrowserReason("LaunchError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("500 millis")
        Assert.includes(
          (yield* Fiber.join(fiber)).description ?? "",
          "Timed out waiting for TinyBrowser daemon endpoint"
        )

        const bidiMock = yield* makeMockBidiBrowser((cmd) => {
          if (cmd.method === "browsingContext.print" || cmd.method === "emulation.setNetworkConditions") {
            return { error: "unknown command", message: "not implemented" }
          }
          return undefined
        })
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            Assert.isTrue(BidiClient.isBidiClient(yield* TinyBrowser.bidi(browser)))
            const page = yield* browser.newPage()
            const ctxId = yield* TinyBrowser.bidiContext(page)
            Assert.isString(ctxId)
            const status = yield* TinyBrowser.send(page, Session.status)
            Assert.isBoolean(status.ready)
            const pdfErr = yield* page.pdf().pipe(expectBrowserReason("UnsupportedError"))
            Assert.strictEquals(pdfErr.feature, "pdf")
            const offlineErr = yield* Effect.scoped(browser.newContext({ offline: true })).pipe(
              expectBrowserReason("UnsupportedError")
            )
            Assert.strictEquals(offlineErr.feature, "offline")
          })
        ).pipe(Effect.provide(bidiMock.layer))

        // makeWebSocket does not upgrade HTTP schemes (unlike connect) and forwards headers/protocols
        let seenWsUrl = ""
        let seenWsOptions:
          | { readonly headers?: Readonly<Record<string, string>>; readonly protocols?: unknown }
          | undefined
        const captureWs = makeErrorWebSocketLayer((url, options) => {
          seenWsUrl = url
          seenWsOptions = options as typeof seenWsOptions
        })
        yield* TinyBrowser.makeWebSocket("http://127.0.0.1:41234", {
          headers: [["X-Tiny-Token", Redacted.make("tiny-secret")]],
          protocols: ["bidi"]
        }).pipe(Effect.provide(captureWs), expectBrowserReason("TransportError"))
        Assert.strictEquals(seenWsUrl, "http://127.0.0.1:41234/session")
        Assert.strictEquals(seenWsOptions?.headers?.["x-tiny-token"], "tiny-secret")
        Assert.equals(seenWsOptions?.protocols, ["bidi"])

        // launch retains Redacted XDG_DATA_HOME in childEnv instead of overwriting with plaintext
        let capturedXdgDataHome: unknown = undefined
        const redactedDir = Redacted.make("/secret/tinybrowser-data")
        yield* TinyBrowser.launch({
          executablePath: "/usr/local/bin/tinybrowser",
          downloadsPath: "/tmp/downloads",
          env: { XDG_DATA_HOME: redactedDir }
        }).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) {
                capturedXdgDataHome = command.options.env?.XDG_DATA_HOME
              }
              return Effect.succeed(
                makeMockChildProcessHandle({ pid: 993, stdout: Stream.empty, exitCode: 1 })
              )
            })
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provide(makeTinyBidiWsLayer()),
          expectBrowserReason("LaunchError")
        )
        Assert.isTrue(Redacted.isRedacted(capturedXdgDataHome))
        Assert.strictEquals(
          Redacted.value(capturedXdgDataHome as Redacted.Redacted<string>),
          "/secret/tinybrowser-data"
        )
      })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock())))
  ]),

  Spec.suite("Live TinyBrowser", [
    Spec.test(
      "drives navigation, locators, Schema evaluation, screenshots, cookies, init scripts, interception, dialogs, events, and UnsupportedError pdf",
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

          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ver = yield* browser.version
              Assert.includes(ver.product.toLowerCase(), "tinybrowser")

              const ctx = yield* browser.newContext({ viewport: { width: 800, height: 600 } })
              const page = yield* ctx.newPage
              yield* page.addInitScript(() => {
                ;(globalThis as unknown as { __initTag?: string }).__initTag = "injected"
              })

              const nav = yield* page.goto(`${baseUrl}/`, { waitUntil: "load" })
              Assert.isTrue(Option.isSome(nav))
              if (Option.isSome(nav)) Assert.strictEquals(nav.value.status, 200)
              Assert.strictEquals(yield* page.title, "TinyBrowser Live Test")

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

              yield* ctx.setCookies([{ name: "tb_sid", value: "xyz123", url: `${baseUrl}/` }])
              Assert.isTrue((yield* ctx.cookies([`${baseUrl}/`])).some((c) => c.name === "tb_sid"))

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

              Assert.isBoolean((yield* TinyBrowser.send(page, Session.status)).ready)
              Assert.strictEquals((yield* page.pdf().pipe(expectBrowserReason("UnsupportedError"))).feature, "pdf")
            })
          ).pipe(
            Browser.withDefaultTimeout("10 seconds"),
            Effect.provide(TinyBrowser.layerLaunch().pipe(Layer.provide(liveBaseLayer)))
          )
        }),
      { timeout: "30000 millis" }
    ),

    Spec.test(
      "drives kurogo/testing Play cursor via TinyBrowser.layerPool",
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

          const poolLayer = TinyBrowser.layerPool({ min: 1, max: 1 }).pipe(
            BrowserPool.withDefaultContext({ baseUrl, viewport: { width: 800, height: 600 } }),
            Layer.provide(liveBaseLayer)
          )

          yield* Effect.gen(function*() {
            const pool = yield* BrowserPool.BrowserPool
            const play = yield* Play.open(pool, {
              url: "/",
              timeout: "10 seconds",
              hold: [GetGreeting],
              failOnPageError: true
            })
            yield* play.expect(Locator.testId("heading")).toHaveText("Hello TinyBrowser")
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
      "connects to a running TinyBrowser daemon over BiDi (TinyBrowser.connect) and CDP (Chromium.connect)",
      () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer))
          const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-tinybrowser-connect-" })
          const proc = yield* Effect.provide(
            ChildProcessSpawner.ChildProcessSpawner.pipe(
              Effect.flatMap((spawner) =>
                spawner.spawn(
                  ChildProcess.make(LIVE_TINYBROWSER_PATH!, ["daemon", "serve"], {
                    env: { XDG_DATA_HOME: dataDir, XDG_RUNTIME_DIR: undefined, TINYBROWSER_START_HANDSHAKE: undefined },
                    extendEnv: true,
                    stdin: "ignore",
                    stdout: "pipe",
                    stderr: "pipe"
                  })
                )
              )
            ),
            NodeServices.layer
          )

          const readyLine = yield* proc.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.filter((line) => line.trim().startsWith("{")),
            Stream.runHead
          )
          const daemonUrl = (JSON.parse(Option.getOrThrow(readyLine)) as { readonly url: string }).url

          const bidiTitle = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              yield* page.setContent("<title>Connected BiDi</title><h1>Hi</h1>")
              return yield* page.title
            })
          ).pipe(
            Effect.provide(
              TinyBrowser.layerConnect(daemonUrl).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
            )
          )
          Assert.strictEquals(bidiTitle, "Connected BiDi")

          const cdpTitle = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              yield* page.setContent("<title>Connected CDP</title><h1>Hi</h1>")
              return yield* page.title
            })
          ).pipe(
            Effect.provide(
              Chromium.layerConnect(daemonUrl).pipe(
                Layer.provide(Layer.merge(FetchHttpClient.layer, Socket.layerWebSocketConstructorGlobal))
              )
            )
          )
          Assert.strictEquals(cdpTitle, "Connected CDP")
        }),
      { timeout: "30000 millis" }
    )
  ]).pipe(
    Spec.priority(50),
    Spec.skipIf(() => LIVE_TINYBROWSER_PATH === undefined, "tinybrowser binary not found")
  )
])
