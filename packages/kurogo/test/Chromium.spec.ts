import { NodeServices } from "@effect/platform-node"
import {
  ByteSize,
  Cause,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Redacted,
  Scope,
  Sink,
  Stream
} from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, Dialog, Intercept, Locator } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { CdpError } from "kurogo/cdp"
import * as CdpPage from "kurogo/cdp-protocol/Page"
import { Fixture, Spec } from "kurogo/testing"
import * as NodeFs from "node:fs"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import {
  expectBrowserReason,
  getLocatorOp,
  getLocatorSpec,
  makeCdpFrameTree,
  makeControllableCdpBrowser,
  makeErrorWebSocketLayer,
  makeMockBidiBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs
} from "./fixtures.ts"

export default Spec.merge([
  Spec.suite("Chromium launcher", [
    Spec.test("resolves configured executablePath, ConfigProvider env vars, or fails with LaunchError", () =>
      Effect.gen(function*() {
        const existing = new Set(["/opt/chromium/chrome", "/env/chromium"])
        const fs = makeMockExecutableFs((path) => existing.has(path))

        const found = yield* Chromium.resolveExecutable({ executablePath: "/opt/chromium/chrome" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs)
        )
        Assert.strictEquals(found, "/opt/chromium/chrome")

        const fromEnv = yield* Chromium.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { CHROME_PATH: "", CHROMIUM_PATH: "/env/chromium" } })
          )
        )
        Assert.strictEquals(fromEnv, "/env/chromium")

        const err = yield* Chromium.resolveExecutable({ executablePath: "/missing/chrome" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )
        Assert.strictEquals(err.executablePath, "/missing/chrome")
      })),

    Spec.test("launches over --remote-debugging-pipe (fd3/fd4) and communicates with browser.version", () =>
      Effect.gen(function*() {
        let spawnedCommand = ""
        let spawnedArgs: ReadonlyArray<string> = []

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
                product: "HeadlessChrome/132.0.0.0",
                revision: "@pipe",
                userAgent: "HeadlessChrome",
                jsVersion: "13.2"
              }
              : {}
            const reply = encoder.encode(`${JSON.stringify({ id: cmd.id, result })}\0`)
            Queue.offerUnsafe(fd4Queue, reply)
          })
        )

        const mockHandle = makeMockChildProcessHandle({
          pid: 4242,
          getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
          getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
        })

        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") {
            spawnedCommand = command.command
            spawnedArgs = command.args as ReadonlyArray<string>
          }
          return Effect.succeed(mockHandle)
        })

        const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-test-profile")
        })

        const ver = yield* Effect.flatMap(Browser.Browser, (b) => b.version).pipe(
          Effect.provide(
            Chromium.layerLaunch({
              executablePath: "/usr/bin/chromium",
              headless: "shell",
              args: ["--no-sandbox"]
            }).pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
            )
          )
        )

        Assert.strictEquals(spawnedCommand, "/usr/bin/chromium")
        Assert.contains(spawnedArgs, "--remote-debugging-pipe")
        Assert.contains(spawnedArgs, "--headless")
        Assert.contains(spawnedArgs, "--no-startup-window")
        Assert.contains(spawnedArgs, "--enable-features=CDPScreenshotNewSurface")
        Assert.contains(spawnedArgs, "--user-data-dir=/tmp/kurogo-test-profile")
        Assert.contains(spawnedArgs, "--no-sandbox")
        Assert.strictEquals(ver.product, "HeadlessChrome/132.0.0.0")
      })),

    Spec.test("adds --no-startup-window only in headless mode unless ignored or duplicated", () =>
      Effect.gen(function*() {
        const captureArgs = Effect.fnUntraced(function*(options: Chromium.LaunchOptions) {
          let captured: ReadonlyArray<string> = []
          const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          const encoder = new TextEncoder()
          const decoder = new TextDecoder()

          const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
            Effect.sync(() => {
              const text = decoder.decode(chunk).replace(/\0+$/, "")
              if (text.length === 0) return
              const cmd = JSON.parse(text) as { id: number }
              Queue.offerUnsafe(fd4Queue, encoder.encode(`${JSON.stringify({ id: cmd.id, result: {} })}\0`))
            })
          )

          const mockHandle = makeMockChildProcessHandle({
            pid: 4243,
            getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
            getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
          })

          const spawner = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") {
              captured = command.args as ReadonlyArray<string>
            }
            return Effect.succeed(mockHandle)
          })

          const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
            makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-test-profile")
          })

          yield* Effect.scoped(
            Chromium.launch({ executablePath: "/usr/bin/chromium", ...options })
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fs)
          )

          return captured
        })

        const defaultHeadless = yield* captureArgs({})
        Assert.contains(defaultHeadless, "--headless=new")
        Assert.contains(defaultHeadless, "--no-startup-window")

        const headed = yield* captureArgs({ headless: false })
        Assert.notContains(headed, "--headless=new")
        Assert.notContains(headed, "--headless")
        Assert.notContains(headed, "--no-startup-window")

        const ignoredFlag = yield* captureArgs({ ignoreDefaultArgs: ["--no-startup-window"] })
        Assert.notContains(ignoredFlag, "--no-startup-window")

        const ignoredAll = yield* captureArgs({ ignoreDefaultArgs: true })
        Assert.notContains(ignoredAll, "--no-startup-window")

        const userPassed = yield* captureArgs({ args: ["--no-startup-window"] })
        Assert.strictEquals(userPassed.filter((a) => a === "--no-startup-window").length, 1)
      })),

    Spec.test("populates LaunchError.exitCode and stderr when Chromium exits before startup completes", () =>
      Effect.gen(function*() {
        const encoder = new TextEncoder()
        const mockHandle = makeMockChildProcessHandle({
          pid: 4299,
          exitCode: 137,
          isRunning: false,
          stderr: Stream.succeed(encoder.encode("FATAL:zygote_host_impl_linux.cc: No usable sandbox!\n")),
          all: Stream.empty
        })

        const spawner = ChildProcessSpawner.make(() => Effect.succeed(mockHandle))
        const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-crash-test")
        })

        const err = yield* Effect.scoped(
          Chromium.launch({ executablePath: "/usr/bin/chromium" })
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )

        Assert.strictEquals(err.executablePath, "/usr/bin/chromium")
        Assert.strictEquals(err.exitCode, 137)
        Assert.strictEquals(err.stderr, "FATAL:zygote_host_impl_linux.cc: No usable sandbox!")
        Assert.includes(err.description, "sandbox: false")
        Assert.includes(err.message, "(exit code 137)")
      })),

    Spec.test("reports checked env vars, channels, and bounded candidate paths when Chromium cannot be located", () =>
      Effect.gen(function*() {
        const fs = makeMockExecutableFs(() => false)
        const largePath = Array.from({ length: 15 }, (_, i) => `/custom/bin-${i}`).join(":")

        const err = yield* Chromium.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: largePath } })
          ),
          expectBrowserReason("LaunchError")
        )

        Assert.includes(err.description, "Could not locate a Chromium executable")
        Assert.includes(err.description, "CHROME_PATH, CHROMIUM_PATH, GOOGLE_CHROME_BIN")
        Assert.includes(err.description, "channels: chrome, chromium, msedge, chrome-beta")
        Assert.includes(err.description, "/custom/bin-0/google-chrome")
        Assert.match(err.description, /\(\+\d+ more\)/)

        const channelErr = yield* Chromium.resolveExecutable({ channel: "chrome-beta" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { PATH: "" } })),
          expectBrowserReason("LaunchError")
        )
        Assert.notIncludes(channelErr.description, "CHROME_PATH, CHROMIUM_PATH")
        Assert.includes(channelErr.description, "channels: chrome-beta")
        Assert.includes(channelErr.description, "/usr/bin/google-chrome-beta")
      })),

    Spec.test("passes --no-sandbox only when sandbox: false without duplicating user args", () =>
      Effect.gen(function*() {
        const captureArgs = Effect.fnUntraced(function*(options: Chromium.LaunchOptions) {
          let captured: ReadonlyArray<string> = []
          const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          const encoder = new TextEncoder()
          const decoder = new TextDecoder()

          const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
            Effect.sync(() => {
              const text = decoder.decode(chunk).replace(/\0+$/, "")
              if (text.length === 0) return
              const cmd = JSON.parse(text) as { id: number }
              Queue.offerUnsafe(fd4Queue, encoder.encode(`${JSON.stringify({ id: cmd.id, result: {} })}\0`))
            })
          )

          const mockHandle = makeMockChildProcessHandle({
            pid: 4244,
            getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
            getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
          })

          const spawner = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") {
              captured = command.args as ReadonlyArray<string>
            }
            return Effect.succeed(mockHandle)
          })

          const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
            makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-sandbox-test")
          })

          yield* Effect.scoped(
            Chromium.launch({ executablePath: "/usr/bin/chromium", ...options })
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fs)
          )

          return captured
        })

        const defaultArgs = yield* captureArgs({})
        Assert.notContains(defaultArgs, "--no-sandbox")

        const sandboxTrueArgs = yield* captureArgs({ sandbox: true })
        Assert.notContains(sandboxTrueArgs, "--no-sandbox")

        const sandboxFalseArgs = yield* captureArgs({ sandbox: false })
        Assert.strictEquals(sandboxFalseArgs.filter((a) => a === "--no-sandbox").length, 1)

        const dedupedArgs = yield* captureArgs({ sandbox: false, args: ["--no-sandbox", "--disable-gpu"] })
        Assert.strictEquals(dedupedArgs.filter((a) => a === "--no-sandbox").length, 1)
        Assert.contains(dedupedArgs, "--disable-gpu")
      })),

    Spec.test("configures killSignal and forceKillAfter defaults, custom durations, and Duration.infinity opt-out", () =>
      Effect.gen(function*() {
        const captureKillOptions = Effect.fnUntraced(function*(options: Chromium.LaunchOptions) {
          let killSignal: unknown = undefined
          let forceKillAfter: unknown = undefined
          const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          const encoder = new TextEncoder()
          const decoder = new TextDecoder()

          const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
            Effect.sync(() => {
              const text = decoder.decode(chunk).replace(/\0+$/, "")
              if (text.length === 0) return
              const cmd = JSON.parse(text) as { id: number }
              Queue.offerUnsafe(fd4Queue, encoder.encode(`${JSON.stringify({ id: cmd.id, result: {} })}\0`))
            })
          )

          const mockHandle = makeMockChildProcessHandle({
            pid: 4245,
            getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
            getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
          })

          const spawner = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") {
              killSignal = command.options.killSignal
              forceKillAfter = command.options.forceKillAfter
            }
            return Effect.succeed(mockHandle)
          })

          const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
            makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-kill-test")
          })

          yield* Effect.scoped(
            Chromium.launch({ executablePath: "/usr/bin/chromium", ...options })
          ).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fs)
          )

          return { killSignal, forceKillAfter }
        })

        const defaults = yield* captureKillOptions({})
        Assert.strictEquals(defaults.killSignal, "SIGTERM")
        Assert.strictEquals(defaults.forceKillAfter, "2 seconds")

        const custom = yield* captureKillOptions({ forceKillAfter: "5 seconds" })
        Assert.strictEquals(custom.killSignal, "SIGTERM")
        Assert.isTrue(Duration.isDuration(custom.forceKillAfter))
        Assert.strictEquals(Duration.toMillis(custom.forceKillAfter as Duration.Duration), 5000)

        const disabled = yield* captureKillOptions({ forceKillAfter: Duration.infinity })
        Assert.strictEquals(disabled.killSignal, "SIGTERM")
        Assert.isUndefined(disabled.forceKillAfter)
      })),

    Spec.test("closes a launched Chromium pipe process even after SIGSTOP freezes it", () =>
      Effect.gen(function*() {
        if (process.platform === "win32") return

        const tmpDir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "kurogo-sigstop-"))
        const pidFile = NodePath.join(tmpDir, "child.pid")
        const fakeBrowserPath = NodePath.join(tmpDir, "fake-chromium.mjs")
        const script = [
          `#!${process.execPath}`,
          `import * as fs from "node:fs"`,
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))`,
          `const input = fs.createReadStream(null, { fd: 3 })`,
          `const output = fs.createWriteStream(null, { fd: 4 })`,
          `let buf = ""`,
          `const respond = (id, result) => output.write(JSON.stringify({ id, result }) + "\\0")`,
          `input.setEncoding("utf8")`,
          `input.on("data", (chunk) => {`,
          `  buf += chunk`,
          `  const parts = buf.split("\\0")`,
          `  buf = parts.pop() ?? ""`,
          `  for (const part of parts) {`,
          `    if (!part) continue`,
          `    const msg = JSON.parse(part)`,
          `    switch (msg.method) {`,
          `      case "Target.createBrowserContext":`,
          `        respond(msg.id, { browserContextId: "ctx-1" })`,
          `        break`,
          `      case "Target.createTarget":`,
          `        respond(msg.id, { targetId: "target-1" })`,
          `        break`,
          `      case "Target.attachToTarget":`,
          `        respond(msg.id, { sessionId: "session-1" })`,
          `        break`,
          `      case "Page.getFrameTree":`,
          `        respond(msg.id, { frameTree: { frame: { id: "target-1", loaderId: "l1", url: "about:blank", securityOrigin: "://", mimeType: "text/html" } } })`,
          `        break`,
          `      default:`,
          `        respond(msg.id, {})`,
          `        break`,
          `    }`,
          `  }`,
          `})`,
          `setInterval(() => {}, 60_000)`
        ].join("\n")
        NodeFs.writeFileSync(fakeBrowserPath, script, { mode: 0o755 })

        let childPid: number | undefined = undefined
        try {
          const result = yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Chromium.launch({
                executablePath: fakeBrowserPath,
                forceKillAfter: "200 millis"
              })
              yield* browser.newPage()
              childPid = Number(NodeFs.readFileSync(pidFile, "utf8").trim())
              process.kill(childPid, "SIGSTOP")
              return "closed"
            })
          ).pipe(
            Effect.provide(NodeServices.layer),
            Effect.timeoutOption("10 seconds")
          )

          Assert.strictEquals(Option.getOrUndefined(result), "closed")
          Assert.defined(childPid)

          let alive = true
          try {
            process.kill(childPid!, 0)
          } catch {
            alive = false
          }
          Assert.isFalse(alive)
        } finally {
          if (childPid !== undefined) {
            try {
              process.kill(childPid, "SIGKILL")
            } catch {
              // already terminated
            }
          }
          NodeFs.rmSync(tmpDir, { recursive: true, force: true })
        }
      }), { timeout: "15000 millis", priority: 50 }),

    Spec.test("short-circuits remaining CDP teardown RPCs after the first cleanup timeout and recovers on new work", () =>
      Effect.gen(function*() {
        let holdTeardown = true
        const teardownMethods: Array<string> = []

        const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
          if (cmd.method === "Target.closeTarget" || cmd.method === "Target.disposeBrowserContext") {
            teardownMethods.push(cmd.method)
            if (holdTeardown) {
              hold()
            } else {
              reply({})
            }
            return true
          }
          return false
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser

            // Open two contexts with two pages each under a nested scope, then freeze teardown.
            const nestedScope = yield* Scope.make()
            const ctx1 = yield* browser.newContext().pipe(Scope.provide(nestedScope))
            yield* ctx1.newPage.pipe(Scope.provide(nestedScope))
            yield* ctx1.newPage.pipe(Scope.provide(nestedScope))
            const ctx2 = yield* browser.newContext().pipe(Scope.provide(nestedScope))
            yield* ctx2.newPage.pipe(Scope.provide(nestedScope))
            yield* ctx2.newPage.pipe(Scope.provide(nestedScope))

            const closeFiber = yield* Effect.forkChild(Scope.close(nestedScope, Exit.void))
            yield* Effect.yieldNow
            // A single 2s cleanup timeout must unblock all 4 pages + 2 contexts (not 6 * 2s).
            yield* TestClock.adjust("2 seconds")
            yield* Fiber.join(closeFiber)

            Assert.equals(teardownMethods, ["Target.closeTarget"])

            // If the browser later responds again, normal teardown resumes cleanly.
            holdTeardown = false
            teardownMethods.length = 0
            yield* Effect.scoped(
              Effect.gen(function*() {
                const recoveredCtx = yield* browser.newContext()
                yield* recoveredCtx.newPage
              })
            )
            Assert.equals(teardownMethods, ["Target.closeTarget", "Target.disposeBrowserContext"])
          })
        ).pipe(Effect.provide(ctrl.layer))
      })).pipe(Spec.provide(Fixture.testClock())),

    Spec.test("enriches Chromium.launchCdp early exits and classifies shared library vs plain stderr", () =>
      Effect.gen(function*() {
        const encoder = new TextEncoder()
        const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
          makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-cdp-crash-test")
        })

        const sharedLibStderr =
          "/usr/bin/chromium: error while loading shared libraries: libatk-1.0.so.0: cannot open shared object file: No such file or directory"
        const libErr = yield* Effect.scoped(
          Chromium.launchCdp({ executablePath: "/usr/bin/chromium" })
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeMockChildProcessHandle({
                  pid: 4301,
                  exitCode: 127,
                  isRunning: false,
                  stderr: Stream.succeed(encoder.encode(`${sharedLibStderr}\n`)),
                  all: Stream.empty
                })
              )
            )
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )

        Assert.strictEquals(libErr.executablePath, "/usr/bin/chromium")
        Assert.strictEquals(libErr.exitCode, 127)
        Assert.strictEquals(libErr.stderr, sharedLibStderr)
        Assert.includes(libErr.description, "shared libraries")
        Assert.notIncludes(libErr.description, "sandbox: false")

        const plainStderr = "ERROR:profile_lock: profile directory is already in use"
        const plainErr = yield* Effect.scoped(
          Chromium.launchCdp({ executablePath: "/usr/bin/chromium" })
        ).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeMockChildProcessHandle({
                  pid: 4302,
                  exitCode: 21,
                  isRunning: false,
                  stderr: Stream.succeed(encoder.encode(`${plainStderr}\n`)),
                  all: Stream.empty
                })
              )
            )
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )

        Assert.strictEquals(plainErr.exitCode, 21)
        Assert.strictEquals(plainErr.stderr, plainStderr)
        Assert.notIncludes(plainErr.description, "Hint:")
      }))
  ]),

  Spec.suite("Chromium escape hatches", [
    Spec.test("reads CdpClient, CdpSession, and sends typed commands via Chromium.cdp/cdpSession/send", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.navigate") {
            if (cmd.params?.url === "https://fail.test") {
              return { error: { code: -32000, message: "Cannot navigate to invalid URL" } }
            }
            return { result: { frameId: "target-1", loaderId: "loader-ambient" } }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const rootClient = yield* Chromium.cdp(browser)
            Assert.isUndefined(rootClient.sessionId)

            const page = yield* browser.newPage()
            const mainFrame = page.mainFrame
            const session = yield* Chromium.cdpSession(page)
            Assert.strictEquals(session.sessionId, mock.sessionForTarget("target-1"))
            Assert.strictEquals((yield* Chromium.cdpSession(mainFrame)).sessionId, session.sessionId)

            // No-param command via Chromium.send
            yield* Chromium.send(page, CdpPage.bringToFront)

            // Required-param command via Chromium.send
            const nav = yield* Chromium.send(mainFrame, CdpPage.navigate, { url: "https://ambient.test" })
            Assert.strictEquals(nav.loaderId, "loader-ambient")

            // Maps CdpError to BrowserError.ProtocolError
            const protoErr = yield* Chromium.send(page, CdpPage.navigate, { url: "https://fail.test" }).pipe(
              expectBrowserReason("ProtocolError")
            )
            Assert.includes(protoErr.description ?? "", "Cannot navigate to invalid URL")
          })
        ).pipe(Effect.provide(mock.layer))

        const cmds = yield* mock.sentCommands
        Assert.defined(cmds.find((c) => c.method === "Page.bringToFront" && c.sessionId === "session-1"))
        Assert.defined(
          cmds.find((c) =>
            c.method === "Page.navigate" && c.sessionId === "session-1" && c.params?.url === "https://ambient.test"
          )
        )
      })),

    Spec.test("fails with UnsupportedError when CDP escape hatches are called against a non-CDP backend", () =>
      Effect.gen(function*() {
        const bidiMock = yield* makeMockBidiBrowser()

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const cdpErr = yield* Chromium.cdp(browser).pipe(expectBrowserReason("UnsupportedError"))
            Assert.strictEquals(cdpErr.feature, "cdp")

            const page = yield* browser.newPage()
            const sessionErr = yield* Chromium.cdpSession(page).pipe(expectBrowserReason("UnsupportedError"))
            Assert.strictEquals(sessionErr.feature, "cdpSession")

            const sendErr = yield* Chromium.send(page, CdpPage.bringToFront).pipe(
              expectBrowserReason("UnsupportedError")
            )
            Assert.strictEquals(sendErr.feature, "cdpSession")
          })
        ).pipe(Effect.provide(bidiMock.layer))
      }))
  ]),

  Spec.suite("CDP page.frame", [
    Spec.test("resolves same-origin child iframe via DOM.describeNode and never falls back to main-frame globalThis", () =>
      Effect.gen(function*() {
        let staleContextTriggered = false

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.getFrameTree") {
            return {
              result: makeCdpFrameTree(
                { id: "frame-main", loaderId: "l-main", url: "https://example.com/parent" },
                [{
                  frame: {
                    id: "frame-child",
                    parentId: "frame-main",
                    loaderId: "l-child",
                    name: "embed-frame",
                    url: "https://example.com/child"
                  }
                }]
              )
            }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const op = getLocatorOp(cmd.params)
            const selector = getLocatorSpec(cmd.params)?.selector
            if (selector === "iframe#child" && op === "count") {
              return { result: { result: { type: "number", value: 1 } } }
            }
            if (selector === "iframe#child" && decl.includes("__h.resolveSingle(spec)")) {
              return { result: { result: { type: "object", objectId: "iframe-obj-1" } } }
            }
            if (selector === "div.not-frame" && op === "count") {
              return { result: { result: { type: "number", value: 1 } } }
            }
            if (selector === "div.not-frame" && decl.includes("__h.resolveSingle(spec)")) {
              return { result: { result: { type: "object", objectId: "div-obj-1" } } }
            }
            if (cmd.params?.executionContextId === 99) {
              if (staleContextTriggered) {
                return { error: { code: -32000, message: "Cannot find context with specified id" } }
              }
              if (decl.includes("document.title")) {
                return { result: { result: { type: "string", value: "Child Document Title" } } }
              }
              if (selector === "button.inside") {
                return { result: { result: { type: "object", value: { status: "ok", value: "Inside Button" } } } }
              }
            }
          }
          if (cmd.method === "DOM.describeNode") {
            if (cmd.params?.objectId === "iframe-obj-1") {
              return {
                result: {
                  node: {
                    nodeId: 10,
                    backendNodeId: 10,
                    nodeType: 1,
                    nodeName: "IFRAME",
                    localName: "iframe",
                    nodeValue: "",
                    frameId: "frame-child"
                  }
                }
              }
            }
            if (cmd.params?.objectId === "div-obj-1") {
              return {
                result: {
                  node: {
                    nodeId: 11,
                    backendNodeId: 11,
                    nodeType: 1,
                    nodeName: "DIV",
                    localName: "div",
                    nodeValue: ""
                  }
                }
              }
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const sessionId = (yield* Chromium.cdpSession(page)).sessionId
            mock.pushEvent(
              "Runtime.executionContextCreated",
              {
                context: {
                  id: 99,
                  origin: "https://example.com",
                  name: "",
                  auxData: { frameId: "frame-child", isDefault: true }
                }
              },
              sessionId
            )
            yield* Effect.yieldNow

            // Non-iframe element fails fast with ActionabilityError
            const notIframeErr = yield* page.frame(Locator.css("div.not-frame")).pipe(
              expectBrowserReason("ActionabilityError")
            )
            Assert.strictEquals(notIframeErr.action, "resolveChildFrame")
            Assert.includes(notIframeErr.description ?? "", "not an <iframe> or <frame>")

            // Descend into same-origin iframe via page.frame
            const childFrame = yield* page.frame(Locator.css("iframe#child"))
            Assert.strictEquals(childFrame.id, "frame-child")
            Assert.strictEquals(yield* childFrame.name, "embed-frame")
            Assert.strictEquals(yield* childFrame.url, "https://example.com/child")
            // page.url still reads the main tab URL
            Assert.strictEquals(yield* page.url, "https://example.com/parent")
            Assert.strictEquals(yield* childFrame.title, "Child Document Title")
            Assert.strictEquals(yield* childFrame.innerText(Locator.css("button.inside")), "Inside Button")

            // Record how many globalThis evaluations happened before triggering stale context
            const globalBefore = (yield* mock.sentCommands).filter(
              (c) => c.method === "Runtime.evaluate" && c.params?.expression === "globalThis"
            ).length

            // Stale child execution context must NOT fall back to main frame's globalThis
            staleContextTriggered = true
            const staleErr = yield* childFrame.evaluate(() => document.title).pipe(
              expectBrowserReason("ProtocolError")
            )
            Assert.includes(staleErr.description ?? "", "Cannot find context with specified id")

            // After eviction (executionContextId === undefined), child eval still must NOT fall back to globalThis
            const missingErr = yield* childFrame.evaluate(() => document.title).pipe(
              expectBrowserReason("ProtocolError")
            )
            Assert.includes(missingErr.description ?? "", "Cannot find execution context")

            const globalAfter = (yield* mock.sentCommands).filter(
              (c) => c.method === "Runtime.evaluate" && c.params?.expression === "globalThis"
            ).length
            Assert.strictEquals(globalAfter, globalBefore)
          })
        ).pipe(Effect.provide(mock.layer))
      })),

    Spec.test("resolves cross-origin OOPIF target and routes Chromium.cdpSession/send/evaluate to the OOPIF session", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.getFrameTree") {
            if (cmd.sessionId === "session-2") {
              return {
                result: makeCdpFrameTree({
                  id: "oopif-target-1",
                  parentId: "frame-main",
                  loaderId: "l-oopif",
                  name: "cross-origin-embed",
                  url: "https://other-origin.test/embed"
                })
              }
            }
            return { result: makeCdpFrameTree({ id: "frame-main", loaderId: "l-main", url: "https://example.com/" }) }
          }
          if (cmd.method === "Target.getTargets") {
            return {
              result: {
                targetInfos: [{
                  targetId: "oopif-target-1",
                  type: "iframe",
                  title: "Cross-Origin Frame",
                  url: "https://other-origin.test/embed",
                  attached: false,
                  canAccessOpener: false
                }]
              }
            }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const op = getLocatorOp(cmd.params)
            const selector = getLocatorSpec(cmd.params)?.selector
            if (cmd.sessionId === "session-1") {
              if (selector === "iframe#cross-origin" && op === "count") {
                return { result: { result: { type: "number", value: 1 } } }
              }
              if (selector === "iframe#cross-origin" && decl.includes("__h.resolveSingle(spec)")) {
                return { result: { result: { type: "object", objectId: "oopif-el-1" } } }
              }
            }
            if (cmd.sessionId === "session-2" && decl.includes("window.location.origin")) {
              return { result: { result: { type: "string", value: "https://other-origin.test" } } }
            }
          }
          if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "oopif-el-1") {
            return {
              result: {
                node: {
                  nodeId: 20,
                  backendNodeId: 20,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  localName: "iframe",
                  nodeValue: "",
                  frameId: "oopif-target-1"
                }
              }
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const mainSession = yield* Chromium.cdpSession(page)
            Assert.strictEquals(mainSession.sessionId, "session-1")

            const oopif = yield* page.frame(Locator.css("iframe#cross-origin"))
            Assert.strictEquals(oopif.id, "oopif-target-1")
            Assert.strictEquals(yield* oopif.url, "https://other-origin.test/embed")

            // OOPIF gets its own dedicated attached CdpSession
            const oopifSession = yield* Chromium.cdpSession(oopif)
            Assert.strictEquals(oopifSession.sessionId, "session-2")
            Assert.notStrictEquals(oopifSession.sessionId, mainSession.sessionId)

            // Chromium.send and oopif.evaluate route to the OOPIF session
            yield* Chromium.send(oopif, CdpPage.bringToFront)
            const origin = yield* oopif.evaluate(() => window.location.origin)
            Assert.strictEquals(origin, "https://other-origin.test")
          })
        ).pipe(Effect.provide(mock.layer))

        const cmds = yield* mock.sentCommands
        Assert.defined(
          cmds.find((c) => c.method === "Target.attachToTarget" && c.params?.targetId === "oopif-target-1")
        )
        Assert.defined(cmds.find((c) => c.method === "Page.bringToFront" && c.sessionId === "session-2"))
      })),

    Spec.test("translates cross-origin OOPIF coordinates via DOM.getFrameOwner + DOM.getBoxModel and dispatches pointer events on main session with graceful fallback", () =>
      Effect.gen(function*() {
        let failBoxModel = false

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.getFrameTree") {
            if (cmd.sessionId === "session-2") {
              return {
                result: makeCdpFrameTree({
                  id: "oopif-target-1",
                  parentId: "frame-main",
                  loaderId: "l-oopif",
                  name: "cross-origin-embed",
                  url: "https://other-origin.test/embed"
                })
              }
            }
            return { result: makeCdpFrameTree({ id: "frame-main", loaderId: "l-main", url: "https://example.com/" }) }
          }
          if (cmd.method === "Target.getTargets") {
            return {
              result: {
                targetInfos: [{
                  targetId: "oopif-target-1",
                  type: "iframe",
                  title: "Cross-Origin Frame",
                  url: "https://other-origin.test/embed",
                  attached: false,
                  canAccessOpener: false
                }]
              }
            }
          }
          if (cmd.method === "DOM.describeNode" && cmd.params?.objectId === "oopif-el-1") {
            return {
              result: {
                node: {
                  nodeId: 20,
                  backendNodeId: 20,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  localName: "iframe",
                  nodeValue: "",
                  frameId: "oopif-target-1"
                }
              }
            }
          }
          if (cmd.method === "DOM.getFrameOwner" && cmd.params?.frameId === "oopif-target-1") {
            return { result: { backendNodeId: 77 } }
          }
          if (cmd.method === "DOM.getBoxModel" && cmd.params?.backendNodeId === 77) {
            if (failBoxModel) {
              return { error: { code: -32000, message: "Could not compute box model." } }
            }
            return {
              result: {
                model: {
                  content: [72, 102, 372, 102, 372, 302, 72, 302],
                  padding: [60, 90, 384, 90, 384, 314, 60, 314],
                  border: [50, 80, 394, 80, 394, 324, 50, 324],
                  margin: [50, 80, 394, 80, 394, 324, 50, 324],
                  width: 344,
                  height: 244
                }
              }
            }
          }
          if (cmd.method === "Page.getLayoutMetrics") {
            return {
              result: {
                cssVisualViewport: { pageX: 10, pageY: 200, clientWidth: 800, clientHeight: 600, scale: 1, zoom: 1 }
              }
            }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const op = getLocatorOp(cmd.params)
            const selector = getLocatorSpec(cmd.params)?.selector
            if (cmd.sessionId === "session-1") {
              if (selector === "iframe#cross-origin" && op === "count") {
                return { result: { result: { type: "number", value: 1 } } }
              }
              if (selector === "iframe#cross-origin" && decl.includes("__h.resolveSingle(spec)")) {
                return { result: { result: { type: "object", objectId: "oopif-el-1" } } }
              }
            }
            if (cmd.sessionId === "session-2") {
              if (op === "actionPoint") {
                return {
                  result: {
                    result: {
                      type: "object",
                      value: { status: "ok", point: { x: 85, y: 65 }, atTop: false, hopsAboveWindow: 0 }
                    }
                  }
                }
              }
              if (op === "boundingBox") {
                return {
                  result: {
                    result: {
                      type: "object",
                      value: {
                        status: "ok",
                        value: { x: 25, y: 45, width: 120, height: 40, atTop: false, hopsAboveWindow: 0 }
                      }
                    }
                  }
                }
              }
              if (op === "scrollIntoView") {
                return { result: { result: { type: "object", value: { status: "ok", value: undefined } } } }
              }
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const oopif = yield* page.frame(Locator.css("iframe#cross-origin"))
            const btn = Locator.css("#btn")
            const box = yield* oopif.boundingBox(btn)
            Assert.equals(Option.getOrUndefined(box), { x: 97, y: 147, width: 120, height: 40 })

            yield* oopif.click(btn)
            yield* oopif.hover(btn)
            yield* oopif.screenshot(btn)

            // Graceful fallback if DOM.getBoxModel fails
            failBoxModel = true
            const fallbackBox = yield* oopif.boundingBox(btn)
            Assert.equals(Option.getOrUndefined(fallbackBox), { x: 25, y: 45, width: 120, height: 40 })
          })
        ).pipe(Effect.provide(mock.layer))

        const cmds = yield* mock.sentCommands
        const ownerCmd = cmds.find((c) => c.method === "DOM.getFrameOwner")
        Assert.strictEquals(ownerCmd?.sessionId, "session-1")
        Assert.strictEquals(ownerCmd?.params?.frameId, "oopif-target-1")

        const mouseCmds = cmds.filter((c) => c.method === "Input.dispatchMouseEvent")
        Assert.isTrue(mouseCmds.length >= 4)
        // All mouse events dispatch on the main page session (session-1) with top-level viewport coordinates
        for (const mc of mouseCmds) {
          Assert.strictEquals(mc.sessionId, "session-1")
          Assert.strictEquals(mc.params?.x, 157)
          Assert.strictEquals(mc.params?.y, 167)
        }

        const shotCmd = cmds.find((c) => c.method === "Page.captureScreenshot")
        Assert.strictEquals(shotCmd?.sessionId, "session-1")
        // Viewport clip (97, 147) + Page.getLayoutMetrics scroll (10, 200) = (107, 347)
        Assert.equals(shotCmd?.params?.clip, { x: 107, y: 347, width: 120, height: 40, scale: 1 })
      }))
  ]),

  Spec.suite("Chromium.connect", [
    Spec.test("forwards headers and enforces openTimeout during HTTP discovery", () =>
      Effect.gen(function*() {
        const seenHeaders: Array<Readonly<Record<string, string>>> = []
        const noopWs = Layer.succeed(Socket.WebSocketConstructor, () => {
          throw new Error("should not open websocket")
        })

        const authClient = HttpClient.make((req) => {
          seenHeaders.push(req.headers)
          return Effect.succeed(HttpClientResponse.fromWeb(req, new Response("{}", { status: 200 })))
        })
        yield* Chromium.connect("http://127.0.0.1:9222", {
          headers: {
            authorization: Redacted.make("Bearer secret-token"),
            "x-client": "effect-test"
          }
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, authClient),
          Effect.provide(noopWs),
          expectBrowserReason("ProtocolError")
        )
        Assert.strictEquals(seenHeaders[0]?.authorization, "Bearer secret-token")
        Assert.strictEquals(seenHeaders[0]?.["x-client"], "effect-test")

        const hangingClient = HttpClient.make(() => Effect.never)
        const fiber = yield* Chromium.connect("http://127.0.0.1:9222", {
          openTimeout: "500 millis"
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, hangingClient),
          Effect.provide(noopWs),
          expectBrowserReason("TimeoutError"),
          Effect.forkChild
        )
        yield* TestClock.adjust("500 millis")
        const timeoutErr = yield* Fiber.join(fiber)
        Assert.strictEquals(timeoutErr.operation, "Chromium.connect")

        // Accepts Effect<string> endpoint and iterable Page.HeadersInput
        seenHeaders.length = 0
        yield* Chromium.connect(Effect.succeed("http://127.0.0.1:9222"), {
          headers: [["X-Auth", Redacted.make("tok-2")]],
          protocols: ["cdp"]
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, authClient),
          Effect.provide(noopWs),
          expectBrowserReason("ProtocolError")
        )
        Assert.strictEquals(seenHeaders[0]?.["x-auth"], "tok-2")

        // Uppercase WS:// routes directly to makeWebSocket without invoking HttpClient
        let httpCalled = false
        let wsUrl = ""
        const guardHttp = HttpClient.make(() => {
          httpCalled = true
          return Effect.never
        })
        const captureWs = makeErrorWebSocketLayer((url) => {
          wsUrl = url
        })
        yield* Chromium.connect("WS://127.0.0.1:9222/devtools/browser/abc").pipe(
          Effect.provideService(HttpClient.HttpClient, guardHttp),
          Effect.provide(captureWs),
          expectBrowserReason("TransportError")
        )
        Assert.isFalse(httpCalled)
        Assert.strictEquals(wsUrl, "WS://127.0.0.1:9222/devtools/browser/abc")
      })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),

    Spec.test("resolveExecutable searches PATH and rejects directories or non-executable files", () =>
      Effect.gen(function*() {
        const files = new Map<string, { readonly type: "File" | "Directory"; readonly mode: number }>([
          ["/dir-bin/google-chrome", { type: "Directory", mode: 0o755 }],
          ["/nonexec-bin/google-chrome", { type: "File", mode: 0o644 }],
          ["/good-bin/google-chrome", { type: "File", mode: 0o755 }]
        ])
        const fs = FileSystem.makeNoop({
          exists: (path) => Effect.succeed(files.has(path)),
          stat: (path) => {
            const entry = files.get(path)
            return entry !== undefined
              ? Effect.succeed({
                type: entry.type,
                mode: entry.mode,
                mtime: Option.none(),
                atime: Option.none(),
                birthtime: Option.none(),
                dev: 0n,
                ino: Option.none(),
                nlink: Option.none(),
                uid: Option.none(),
                gid: Option.none(),
                rdev: Option.none(),
                size: ByteSize.zero,
                blksize: Option.none(),
                blocks: Option.none()
              })
              : FileSystem.makeNoop({}).stat(path)
          }
        })

        const found = yield* Chromium.resolveExecutable().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: "/dir-bin:/nonexec-bin:/good-bin" } })
          )
        )
        Assert.strictEquals(found, "/good-bin/google-chrome")

        const nonExecErr = yield* Chromium.resolveExecutable({ executablePath: "/nonexec-bin/google-chrome" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )
        Assert.includes(nonExecErr.description, "not an executable file")
      })),

    Spec.test("handles CDP networkidle cache, locale acceptLanguage, non-idempotent eval, exception objectId release, response-stage empty fulfill, response.body loadingFinished wait, auto-attached OOPIF emulation, and interrupt dialog dismiss", () =>
      Effect.gen(function*() {
        const releasedObjectIds: Array<string> = []
        const fulfillBodies: Array<string | undefined> = []
        const dialogResponses: Array<{ readonly accept: boolean }> = []
        const oopifEmulationMethods: Array<string> = []
        const detachedSessions: Array<string> = []
        const oopifUaSeen = yield* Deferred.make<void>()
        const oopifTreeSeen = yield* Deferred.make<void>()
        const dupDetached = yield* Deferred.make<void>()
        let evalCalls = 0
        let bodyCalls = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.sessionId === "oopif-auto-sess") {
            oopifEmulationMethods.push(cmd.method)
            if (cmd.method === "Emulation.setUserAgentOverride") {
              Deferred.doneUnsafe(oopifUaSeen, Effect.void)
            }
            if (cmd.method === "Page.getFrameTree") {
              Deferred.doneUnsafe(oopifTreeSeen, Effect.void)
            }
          }
          if (cmd.method === "Target.detachFromTarget") {
            const sid = String(cmd.params?.sessionId ?? "")
            detachedSessions.push(sid)
            if (sid === "oopif-dup-sess") {
              Deferred.doneUnsafe(dupDetached, Effect.void)
            }
            return { result: {} }
          }
          if (cmd.method === "Runtime.releaseObject") {
            releasedObjectIds.push(String(cmd.params?.objectId ?? ""))
            return { result: {} }
          }
          if (cmd.method === "Fetch.fulfillRequest") {
            fulfillBodies.push(cmd.params?.body as string | undefined)
            return { result: {} }
          }
          if (cmd.method === "Page.handleJavaScriptDialog") {
            dialogResponses.push({ accept: Boolean(cmd.params?.accept) })
            return { result: {} }
          }
          if (cmd.method === "Network.getResponseBody") {
            bodyCalls += 1
            if (bodyCalls === 1) {
              return { error: { code: -32000, message: "No data found for resource with given identifier" } }
            }
            return { result: { body: "chunked-ok", base64Encoded: false } }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("mid-nav-side-effect")) {
              evalCalls += 1
              return { error: { code: -32000, message: "Execution context was destroyed." } }
            }
            if (decl.includes("throw-obj-id")) {
              return {
                result: {
                  result: { type: "object", subtype: "error" },
                  exceptionDetails: {
                    exceptionId: 1,
                    text: "Uncaught",
                    lineNumber: 0,
                    columnNumber: 0,
                    exception: { type: "object", objectId: "err-obj-42", description: "Error: boom" }
                  }
                }
              }
            }
            return { result: { result: { type: "string", value: "ok" } } }
          }
          if (cmd.method === "Page.getFrameTree" && cmd.sessionId === "oopif-auto-sess") {
            return {
              result: makeCdpFrameTree({
                id: "oopif-frame-1",
                parentId: "target-1",
                loaderId: "loader-oopif",
                url: "https://sub.test/",
                domainAndRegistry: "sub.test"
              })
            }
          }
          if (cmd.method === "Page.getFrameTree") {
            return {
              result: makeCdpFrameTree({
                id: cmd.sessionId === "session-1" ? "target-1" : "target-2",
                loaderId: "loader-idle",
                url: "https://app.test/",
                domainAndRegistry: "app.test"
              })
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({ locale: "fr-FR" })
            const page = yield* ctx.newPage
            const pageId = page.id
            const mainSession = mock.sessionForTarget(pageId)

            // 1. locale without userAgent sets Emulation.setUserAgentOverride({ userAgent: "", acceptLanguage: "fr-FR" })
            const cmds = yield* mock.sentCommands
            const uaCmd = cmds.find((c) => c.method === "Emulation.setUserAgentOverride" && c.sessionId === mainSession)
            Assert.strictEquals(uaCmd?.params?.userAgent, "")
            Assert.strictEquals(uaCmd?.params?.acceptLanguage, "fr-FR")
            Assert.isTrue(cmds.some((c) => c.method === "Target.setAutoAttach" && c.sessionId === mainSession))

            // 2. Auto-attached OOPIF received context emulation overrides & forwarded setExtraHeaders
            mock.pushEvent(
              "Target.attachedToTarget",
              {
                sessionId: "oopif-auto-sess",
                targetInfo: { targetId: "oopif-frame-1", type: "iframe", title: "", url: "https://sub.test/" },
                waitingForDebugger: false
              },
              mainSession
            )
            yield* Deferred.await(oopifUaSeen)
            yield* Deferred.await(oopifTreeSeen)
            // Sending a duplicate attach for the same targetId synchronizes behind oopifSemaphore,
            // proving the first attach completed registration AND verifying the duplicate session is detached.
            mock.pushEvent(
              "Target.attachedToTarget",
              {
                sessionId: "oopif-dup-sess",
                targetInfo: { targetId: "oopif-frame-1", type: "iframe", title: "", url: "https://sub.test/" },
                waitingForDebugger: false
              },
              mainSession
            )
            yield* Deferred.await(dupDetached)
            Assert.contains(detachedSessions, "oopif-dup-sess")
            yield* page.setExtraHeaders({ "x-custom": "v2" })
            Assert.contains(oopifEmulationMethods, "Emulation.setUserAgentOverride")
            Assert.contains(oopifEmulationMethods, "Network.setExtraHTTPHeaders")

            // 3. waitForLoadState("networkidle") returns immediately when networkIdle already fired for loaderId
            mock.pushEvent("Page.lifecycleEvent", {
              frameId: pageId,
              loaderId: "loader-idle",
              name: "networkIdle",
              timestamp: 1
            }, mainSession)
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            yield* page.waitForLoadState("networkidle")

            // 4. callFunction does NOT retry mid-execution "Execution context was destroyed." (avoids double side-effect)
            mock.pushEvent("Runtime.executionContextCreated", {
              context: { id: 77, origin: "https://app.test", name: "", auxData: { frameId: pageId, isDefault: true } }
            }, mainSession)
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            yield* page.evaluate(() => "mid-nav-side-effect").pipe(expectBrowserReason("ProtocolError"))
            Assert.strictEquals(evalCalls, 1)

            // 5. Thrown exception objectId is released via Runtime.releaseObject
            yield* page.evaluate(() => "throw-obj-id").pipe(expectBrowserReason("EvaluationError"))
            Assert.contains(releasedObjectIds, "err-obj-42")

            // 6. Intercept.empty() at response stage sends body: "" (not undefined, which would keep server body)
            yield* Effect.scoped(
              Effect.gen(function*() {
                yield* page.addRoute(
                  Intercept.route({ urlPattern: "https://app.test/empty", stage: "response" }, () => Intercept.empty())
                )
                mock.pushEvent(
                  "Fetch.requestPaused",
                  {
                    requestId: "resp-empty-1",
                    request: { url: "https://app.test/empty", method: "GET", headers: {} },
                    frameId: pageId,
                    resourceType: "Fetch",
                    responseStatusCode: 200,
                    responseHeaders: []
                  },
                  mainSession
                )
                yield* Effect.yieldNow
                yield* Effect.yieldNow
              })
            )
            Assert.strictEquals(fulfillBodies[0], "")

            // 7. response.body waits for Network.loadingFinished when getResponseBody initially reports no data found
            const resp = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent(
                  "Network.responseReceived",
                  {
                    requestId: "slow-body-1",
                    response: { url: "https://app.test/slow", status: 200, statusText: "OK", headers: {} }
                  },
                  mainSession
                )
              }),
              "response"
            )
            const bodyFiber = yield* resp.body.pipe(Effect.forkChild)
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            mock.pushEvent(
              "Network.loadingFinished",
              { requestId: "slow-body-1", timestamp: 2, encodedDataLength: 10 },
              mainSession
            )
            const bytes = yield* Fiber.join(bodyFiber)
            Assert.strictEquals(new TextDecoder().decode(bytes), "chunked-ok")

            // 8. Interrupting an in-flight JS dialog handler during page teardown auto-dismisses the prompt
            const dlgStarted = yield* Deferred.make<void>()
            yield* Effect.scoped(
              Effect.gen(function*() {
                const subPage = yield* ctx.newPage
                yield* subPage.onDialog(() =>
                  Deferred.succeed(dlgStarted, undefined).pipe(Effect.andThen(Effect.never))
                )
                const subSession = mock.sessionForTarget(subPage.id)
                mock.pushEvent(
                  "Page.javascriptDialogOpening",
                  { url: "https://app.test", message: "hang", type: "confirm", defaultPrompt: "" },
                  subSession
                )
                yield* Deferred.await(dlgStarted)
              })
            )
            Assert.isTrue(dialogResponses.some((r) => r.accept === false))
          })
        ).pipe(Effect.provide(mock.layer))
      })),

    Spec.test("surfaces TransportError/LaunchError on layerWebSocket, launchCdp, and layerLaunchCdp", () =>
      Effect.gen(function*() {
        const wsLayer = makeErrorWebSocketLayer()
        yield* Effect.void.pipe(
          Effect.provide(Chromium.layerWebSocket("ws://127.0.0.1:9999/devtools/browser/1")),
          Effect.provide(wsLayer),
          expectBrowserReason("TransportError")
        )
        const missingFs = FileSystem.makeNoop({ exists: () => Effect.succeed(false) })
        const noopSpawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unused"))
        )
        yield* Chromium.launchCdp({ executablePath: "/no/chrome" }).pipe(
          Effect.provideService(FileSystem.FileSystem, missingFs),
          Effect.provide(noopSpawner),
          expectBrowserReason("LaunchError")
        )
        yield* Effect.void.pipe(
          Effect.provide(Chromium.layerLaunchCdp({ executablePath: "/no/chrome" })),
          Effect.provideService(FileSystem.FileSystem, missingFs),
          Effect.provide(noopSpawner),
          expectBrowserReason("LaunchError")
        )
      })),

    Spec.test("does not leak CDP downloads across BrowserContexts when source tab closes", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/tmp/cdp-dl" })
        let receivedInB = false

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            // Context A creates a target announced via targetCreated, then closes
            mock.pushEvent("Target.targetCreated", {
              targetInfo: {
                targetId: "ctxA-tab",
                type: "page",
                title: "",
                url: "https://a.test",
                browserContextId: "ctx-a-closed"
              }
            })
            yield* Effect.yieldNow

            // Only Context B has an active page
            const ctxB = yield* browser.newContext({ acceptDownloads: true })
            const pageB = yield* ctxB.newPage
            const dlFiber = yield* pageB.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: "ctxA-tab",
                  guid: "dl-leak-1",
                  url: "https://a.test/secret.pdf",
                  suggestedFilename: "secret.pdf"
                })
              }),
              "download"
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  receivedInB = true
                })
              ),
              Browser.withDefaultTimeout("50 millis"),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("50 millis")
            yield* Fiber.join(dlFiber)
          })
        ).pipe(Effect.provide(mock.layer))

        Assert.isFalse(receivedInB)
      })).pipe(Spec.provide(Fixture.testClock())),

    Spec.test("fails immediately on response.body for an old settled response after >512 subsequent responses and propagates transport errors", () =>
      Effect.gen(function*() {
        let bodyCalls = 0
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Network.getResponseBody") {
            bodyCalls += 1
            return {
              error: {
                code: -32000,
                message: "No data found for resource with given identifier"
              }
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const pageId = page.id
            const sessionId = mock.sessionForTarget(pageId)!
            const sub = yield* page.subscribe("response")
            mock.pushEvent(
              "Network.responseReceived",
              {
                requestId: "old-req",
                frameId: pageId,
                response: { url: "https://app.test/old", status: 200, statusText: "OK", headers: {} }
              },
              sessionId
            )
            mock.pushEvent(
              "Network.loadingFinished",
              { requestId: "old-req", timestamp: 1, encodedDataLength: 5 },
              sessionId
            )
            for (let i = 0; i < 520; i++) {
              const reqId = `later-${i}`
              mock.pushEvent(
                "Network.responseReceived",
                {
                  requestId: reqId,
                  frameId: pageId,
                  response: { url: `https://app.test/${i}`, status: 200, statusText: "OK", headers: {} }
                },
                sessionId
              )
              mock.pushEvent(
                "Network.loadingFinished",
                { requestId: reqId, timestamp: i + 2, encodedDataLength: 1 },
                sessionId
              )
            }
            // Drain all 521 responses so old-req's loadingFinished and the 520 subsequent events have been processed
            const collected = yield* Stream.runCollect(Stream.take(sub, 521))
            const first = collected[0]!
            Assert.strictEquals(first.requestId, "old-req")
            const reason = yield* first.body.pipe(expectBrowserReason("ProtocolError"))
            Assert.includes(reason.description ?? "", "No data found for resource with given identifier")
            Assert.strictEquals(bodyCalls, 1)

            // RequestId reuse after settle does not cross-talk with an earlier response handle
            mock.pushEvent(
              "Network.responseReceived",
              {
                requestId: "old-req",
                frameId: pageId,
                response: { url: "https://app.test/reused", status: 200, statusText: "OK", headers: {} }
              },
              sessionId
            )
            yield* Stream.runCollect(Stream.take(sub, 1))
            yield* first.body.pipe(expectBrowserReason("ProtocolError"))
            Assert.strictEquals(bodyCalls, 2)
          })
        ).pipe(Effect.provide(mock.layer))

        // Transport errors propagate through page.subscribe("response") instead of completing as Done
        const ctrl = yield* makeControllableCdpBrowser(() => false)
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const sub = yield* page.subscribe("response")
            const collectFiber = yield* Effect.forkChild(
              Stream.runCollect(sub).pipe(expectBrowserReason("TransportError"))
            )
            yield* Effect.yieldNow
            ctrl.failTransport(
              new CdpError.CdpError({ reason: new CdpError.TransportError({ description: "socket dropped" }) })
            )
            const err = yield* Fiber.join(collectFiber)
            Assert.includes(err.description ?? "", "socket dropped")
          })
        ).pipe(Effect.provide(ctrl.layer))
      })),

    Spec.test("falls back to globalThis on missing execution context CDP protocol errors but not -32602 invalid params", () =>
      Effect.gen(function*() {
        const messages = [
          "No execution context",
          "uniqueContextId not found",
          "Cannot find execution context"
        ]
        let msgIndex = 0
        let invalidParamsMode = false
        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.evaluate" && cmd.params?.expression === "globalThis") {
            return { result: { result: { type: "object", objectId: "global-obj" } } }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            if (invalidParamsMode) {
              return {
                error: {
                  code: -32602,
                  message: "executionContextId and uniqueContextId cannot both be specified"
                }
              }
            }
            if (cmd.params?.executionContextId !== undefined) {
              return { error: { code: -32000, message: messages[msgIndex++]! } }
            }
            return { result: { result: { type: "number", value: msgIndex } } }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const pageId = page.id
            const sessionId = mock.sessionForTarget(pageId)!
            for (let i = 0; i < messages.length; i++) {
              mock.pushEvent(
                "Runtime.executionContextCreated",
                {
                  context: {
                    id: 100 + i,
                    origin: "https://app.test",
                    name: "",
                    auxData: { frameId: pageId, isDefault: true }
                  }
                },
                sessionId
              )
              yield* Effect.yieldNow
              yield* Effect.yieldNow
              Assert.strictEquals(yield* page.evaluate(() => 1), i + 1)
            }

            // Permanent -32602 referencing uniqueContextId must fail without globalThis fallback
            invalidParamsMode = true
            mock.pushEvent(
              "Runtime.executionContextCreated",
              {
                context: {
                  id: 200,
                  origin: "https://app.test",
                  name: "",
                  auxData: { frameId: pageId, isDefault: true }
                }
              },
              sessionId
            )
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            const err = yield* page.evaluate(() => 1).pipe(expectBrowserReason("ProtocolError"))
            Assert.strictEquals(err.code, -32602)
          })
        ).pipe(Effect.provide(mock.layer))
      })),

    Spec.test("clears held mouse button on no-delay mouse.click, preserves other held buttons, handles clickCount 0, and interrupts pipelined clicks", () =>
      Effect.gen(function*() {
        const mouseEvents: Array<Record<string, unknown>> = []
        const threeHeld = Deferred.makeUnsafe<void>()
        let holdClick = false
        let heldCount = 0
        const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
          if (cmd.method === "Input.dispatchMouseEvent") {
            mouseEvents.push(cmd.params ?? {})
            if (holdClick) {
              hold()
              if (++heldCount === 3) Deferred.doneUnsafe(threeHeld, Exit.void)
            } else {
              reply({})
            }
            return true
          }
          return false
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            yield* page.mouse.down({ button: "left" })
            // clickCount: 0 moves without releasing held left button
            mouseEvents.length = 0
            yield* page.mouse.click(5, 6, { button: "left", clickCount: 0 })
            Assert.strictEquals(mouseEvents.length, 1)
            Assert.strictEquals(mouseEvents[0]?.buttons, 1)

            // Re-clicking already-held left button sends released buttons: 0 and clears pressed state
            mouseEvents.length = 0
            yield* page.mouse.click(10, 20, { button: "left" })
            Assert.equals(
              mouseEvents.map((e) => [e.type, e.buttons]),
              [["mouseMoved", 1], ["mousePressed", 1], ["mouseReleased", 0]]
            )
            mouseEvents.length = 0
            yield* page.mouse.move(30, 40)
            Assert.strictEquals(mouseEvents[0]?.buttons, 0)

            // Left-clicking while right button (bit 2) is held preserves right bit across release
            yield* page.mouse.down({ button: "right" })
            mouseEvents.length = 0
            yield* page.mouse.click(15, 25, { button: "left" })
            Assert.equals(
              mouseEvents.map((e) => [e.type, e.buttons]),
              [["mouseMoved", 2], ["mousePressed", 3], ["mouseReleased", 2]]
            )
            yield* page.mouse.up({ button: "right" })

            // Pipelined click waiting on a stalled reply (e.g. blocking dialog) is interruptible
            holdClick = true
            const clickFiber = yield* Effect.forkChild(page.mouse.click(50, 60))
            yield* Deferred.await(threeHeld)
            yield* Fiber.interrupt(clickFiber)
            const exit = yield* Fiber.await(clickFiber)
            Assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
          })
        ).pipe(Effect.provide(ctrl.layer))
      })),

    Spec.test("dismisses CDP dialog when interrupted while handleJavaScriptDialog accept RPC is in flight", () =>
      Effect.gen(function*() {
        const dialogReplies: Array<boolean> = []
        const acceptInFlight = Deferred.makeUnsafe<void>()
        const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
          if (cmd.method === "Page.handleJavaScriptDialog") {
            const accept = Boolean(cmd.params?.accept)
            dialogReplies.push(accept)
            if (accept) {
              hold()
              Deferred.doneUnsafe(acceptInFlight, Exit.void)
            } else {
              reply({})
            }
            return true
          }
          return false
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext()
            const page = yield* ctx.newPage
            yield* page.onDialog(() => Dialog.accept())
            const sessionId = ctrl.sessionForTarget(page.id)!
            ctrl.pushEvent(
              "Page.javascriptDialogOpening",
              { type: "confirm", message: "mid-rpc", url: "https://app.test/" },
              sessionId
            )
            yield* Deferred.await(acceptInFlight)
          })
        ).pipe(Effect.provide(ctrl.layer))

        Assert.equals(dialogReplies, [true, false])
      })),

    Spec.test("treats FileSystem.makeNoop stat NotFound as missing rather than executable", () =>
      Effect.gen(function*() {
        const fs = FileSystem.makeNoop({ exists: () => Effect.succeed(true) })
        const reason = yield* Chromium.resolveExecutable({ executablePath: "/usr/bin/chromium" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          expectBrowserReason("LaunchError")
        )
        Assert.includes(reason.description, "does not exist")
      })),

    Spec.test("removes OOPIF init scripts removed in flight or before oopifSessions registration", () =>
      Effect.gen(function*() {
        const removedOnOopif: Array<string> = []
        const secondOopifAddHeld = Deferred.makeUnsafe<{ readonly respond: (r?: Record<string, unknown>) => void }>()
        const oopifAttached = Deferred.makeUnsafe<void>()
        let mainSeq = 0
        let oopifSeq = 0
        const ctrl = yield* makeControllableCdpBrowser((cmd, { hold, reply }) => {
          if (cmd.method === "Page.addScriptToEvaluateOnNewDocument") {
            if (cmd.sessionId === "oopif-sess-1") {
              const idx = ++oopifSeq
              if (idx === 1) {
                reply({ identifier: "oopif-script-1" })
                return true
              }
              const held = hold()
              Deferred.doneUnsafe(secondOopifAddHeld, Exit.succeed(held))
              return true
            }
            reply({ identifier: `main-script-${++mainSeq}` })
            return true
          }
          if (cmd.method === "Page.removeScriptToEvaluateOnNewDocument") {
            if (cmd.sessionId === "oopif-sess-1") {
              removedOnOopif.push(String(cmd.params?.identifier))
            }
            reply({})
            return true
          }
          if (cmd.method === "Page.getFrameTree" && cmd.sessionId === "oopif-sess-1") {
            reply(makeCdpFrameTree({ id: "oopif-frame-1", url: "https://sub.test/" }))
            return true
          }
          if (cmd.method === "Runtime.runIfWaitingForDebugger" && cmd.sessionId === "oopif-sess-1") {
            reply({})
            Deferred.doneUnsafe(oopifAttached, Exit.void)
            return true
          }
          return false
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const mainSession = ctrl.sessionForTarget(page.id)!
            const scope1 = yield* Scope.make()
            const scope2 = yield* Scope.make()
            yield* page.addInitScript(() => {}).pipe(Scope.provide(scope1))
            yield* page.addInitScript(() => {}).pipe(Scope.provide(scope2))

            ctrl.pushEvent(
              "Target.attachedToTarget",
              {
                sessionId: "oopif-sess-1",
                targetInfo: {
                  targetId: "oopif-frame-1",
                  type: "iframe",
                  title: "",
                  url: "https://sub.test/",
                  attached: true
                },
                waitingForDebugger: true
              },
              mainSession
            )
            const held2 = yield* Deferred.await(secondOopifAddHeld)
            // Script 1 finished before oopifSessions.set; script 2 is still in flight
            yield* Scope.close(scope1, Exit.void)
            yield* Scope.close(scope2, Exit.void)
            held2.respond({ identifier: "oopif-script-2" })
            yield* Deferred.await(oopifAttached)
          })
        ).pipe(Effect.provide(ctrl.layer))

        Assert.equals(removedOnOopif, ["oopif-script-1", "oopif-script-2"])
      })),

    Spec.test("does not misroute detached OOPIF paused-request settlement onto the main CDP session", () =>
      Effect.gen(function*() {
        const mainFetchCommands: Array<string> = []
        const oopifFetchEnabled = Deferred.makeUnsafe<void>()
        const handlerEntered = Deferred.makeUnsafe<void>()
        const releaseHandler = Deferred.makeUnsafe<void>()
        const oopifDetached = Deferred.makeUnsafe<void>()
        let mainSession = ""
        const ctrl = yield* makeControllableCdpBrowser((cmd, { reply }) => {
          if (cmd.method === "Fetch.enable" && cmd.sessionId === "oopif-int-1") {
            reply({})
            Deferred.doneUnsafe(oopifFetchEnabled, Exit.void)
            return true
          }
          if (cmd.method === "Page.getFrameTree" && cmd.sessionId === "oopif-int-1") {
            reply(makeCdpFrameTree({ id: "oopif-int-frame", url: "https://sub.test/" }))
            return true
          }
          if (cmd.method.startsWith("Fetch.") && cmd.method !== "Fetch.enable" && cmd.method !== "Fetch.disable") {
            if (cmd.sessionId === mainSession) mainFetchCommands.push(`${cmd.method}:${String(cmd.params?.requestId)}`)
            reply({})
            return true
          }
          if (cmd.method === "Target.detachFromTarget" && cmd.params?.sessionId === "oopif-int-1") {
            reply({})
            Deferred.doneUnsafe(oopifDetached, Exit.void)
            return true
          }
          return false
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            mainSession = ctrl.sessionForTarget(page.id)!
            yield* page.addRoute(
              Intercept.route("https://sub.test/**", () =>
                Effect.gen(function*() {
                  Deferred.doneUnsafe(handlerEntered, Exit.void)
                  yield* Deferred.await(releaseHandler)
                  return Intercept.abort()
                }))
            )
            ctrl.pushEvent(
              "Target.attachedToTarget",
              {
                sessionId: "oopif-int-1",
                targetInfo: { targetId: "oopif-int-frame", type: "iframe", title: "", url: "https://sub.test/" },
                waitingForDebugger: false
              },
              mainSession
            )
            yield* Deferred.await(oopifFetchEnabled)
            ctrl.pushEvent(
              "Fetch.requestPaused",
              {
                requestId: "interception-job-1.0",
                request: { url: "https://sub.test/api", method: "GET", headers: {} },
                frameId: "oopif-int-frame",
                resourceType: "Fetch"
              },
              "oopif-int-1"
            )
            yield* Deferred.await(handlerEntered)
            // Detach OOPIF while route handler is suspended and wait for oopifScope finalizer
            ctrl.pushEvent("Target.detachedFromTarget", { sessionId: "oopif-int-1", targetId: "oopif-int-frame" })
            yield* Deferred.await(oopifDetached)
            Deferred.doneUnsafe(releaseHandler, Exit.void)
            yield* Effect.yieldNow
            yield* Effect.yieldNow
          })
        ).pipe(Effect.provide(ctrl.layer))

        Assert.equals(mainFetchCommands, [])
      }))
  ])
])
