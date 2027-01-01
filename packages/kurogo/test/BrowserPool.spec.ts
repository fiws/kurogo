import { type Cause, Context, Deferred, Effect, Fiber, FileSystem, Layer, Queue, Ref, Sink, Stream } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as Assert from "effect/testing/Assert"
import { BrowserContext, BrowserPool, Dialog, Frame, Intercept, Page } from "kurogo"
import { Chromium } from "kurogo/browsers"
import { CdpClient, CdpError, CdpTransport } from "kurogo/cdp"
import { Spec } from "kurogo/testing"
import {
  expectBrowserReason,
  makeCdpFrameTree,
  makeCdpNavigationHandler,
  makeControllableCdpBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs,
  makeMockWebSocketLayer
} from "./fixtures.ts"

const makeNavigationHandler = (options?: {
  readonly onNavigate?: (url: string, cmd: { readonly params?: Record<string, unknown> | undefined }) => void
}) =>
  makeCdpNavigationHandler({
    emitResponse: true,
    emitFrameNavigated: false,
    onNavigate: options?.onNavigate,
    extra: (cmd) => {
      if (cmd.method === "Page.navigate" && String(cmd.params?.url).includes("dns-fail")) {
        options?.onNavigate?.(String(cmd.params?.url), cmd)
        return { result: { frameId: String(cmd.params?.frameId), errorText: "net::ERR_NAME_NOT_RESOLVED" } }
      }
      return undefined
    }
  })

export default Spec.suite("BrowserPool", [
  Spec.test("provides Page (with mainFrame) with URL navigation, merged defaultContext, and LIFO cleanup", () =>
    Effect.gen(function*() {
      const navigated: Array<{ readonly url: string; readonly referer?: unknown }> = []
      const mock = yield* makeMockBrowser(
        makeNavigationHandler({
          onNavigate: (url, cmd) => {
            navigated.push({ url, referer: cmd.params?.referrer })
          }
        })
      )

      const poolLayer = BrowserPool.layerFromBrowser({
        defaultContext: {
          viewport: { width: 1280, height: 800 },
          userAgent: "PoolAgent/1.0"
        }
      }).pipe(Layer.provide(mock.layer))

      yield* Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        Assert.isTrue(BrowserPool.isBrowserPool(pool))
        Assert.equals(pool.toJSON(), { _id: "kurogo/BrowserPool" })

        const ctxId1 = yield* Effect.scoped(
          Effect.gen(function*() {
            const page = yield* pool.newPage("https://example.com", {
              userAgent: "OverrideAgent/2.0",
              referer: "https://referrer.test"
            })
            const frame = page.mainFrame
            Assert.isTrue(Page.isPage(page))
            Assert.isTrue(Frame.isFrame(frame))
            Assert.strictEquals(page.id, frame.id)
            return page.context.id
          })
        )

        const ctxId2 = yield* Effect.scoped(
          Effect.gen(function*() {
            const page = yield* pool.newPage()
            Assert.strictEquals(page.id, page.mainFrame.id)
            return page.context.id
          })
        )

        Assert.notStrictEquals(ctxId1, ctxId2)
      }).pipe(Effect.provide(poolLayer))

      Assert.equals([...navigated], [
        { url: "https://example.com", referer: "https://referrer.test" }
      ])

      const cmds = yield* mock.sentCommands
      const uaCommands = cmds.filter((c) => c.method === "Emulation.setUserAgentOverride")
      Assert.equals(
        uaCommands.map((c) => c.params?.userAgent),
        ["OverrideAgent/2.0", "PoolAgent/1.0"]
      )
      const viewportCommands = cmds.filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
      Assert.strictEquals(viewportCommands.length, 2)
      Assert.strictEquals(viewportCommands[0]?.params?.width, 1280)

      // Both pages closed and both incognito contexts disposed
      Assert.strictEquals(cmds.filter((c) => c.method === "Target.closeTarget").length, 2)
      Assert.strictEquals(cmds.filter((c) => c.method === "Target.disposeBrowserContext").length, 2)
    })),

  Spec.test("bounds concurrent checkouts, reports pool.stats, and preserves outer Scope", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(makeNavigationHandler())
      const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 2 }).pipe(Layer.provide(mock.layer))

      const active = yield* Ref.make(0)
      const peak = yield* Ref.make(0)
      const firstTwoStarted = yield* Deferred.make<void>()
      const releaseFirstTwo = yield* Deferred.make<void>()

      const recordEnter = Effect.gen(function*() {
        const cur = yield* Ref.updateAndGet(active, (n) => n + 1)
        yield* Ref.update(peak, (p) => Math.max(p, cur))
        if (cur === 2) {
          yield* Deferred.succeed(firstTwoStarted, undefined)
        }
      })

      const recordExit = Ref.update(active, (n) => n - 1)

      yield* Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        const initialStats = yield* pool.stats
        Assert.strictEquals(initialStats.min, 1)
        Assert.strictEquals(initialStats.max, 1)

        const f1 = yield* Effect.scoped(
          Effect.gen(function*() {
            yield* pool.newPage("https://example.com/1")
            yield* recordEnter
            yield* Deferred.await(releaseFirstTwo)
            yield* recordExit
            return 1
          })
        ).pipe(Effect.forkChild)

        const f2 = yield* Effect.scoped(
          Effect.gen(function*() {
            yield* pool.newPage("https://example.com/2")
            yield* recordEnter
            yield* Deferred.await(releaseFirstTwo)
            yield* recordExit
            return 2
          })
        ).pipe(Effect.forkChild)

        yield* Deferred.await(firstTwoStarted)

        const busyStats = yield* pool.stats
        Assert.greaterThanOrEqualTo(busyStats.used, 1)

        const thirdStarted = yield* Ref.make(false)
        const f3 = yield* Effect.scoped(
          Effect.gen(function*() {
            yield* pool.newPage()
            yield* Ref.set(thirdStarted, true)
            yield* recordEnter
            yield* recordExit
            return 3
          })
        ).pipe(Effect.forkChild)

        // Yield control so f3 would run if concurrency were unbounded
        yield* Effect.yieldNow
        yield* Effect.yieldNow
        Assert.isFalse(yield* Ref.get(thirdStarted))

        yield* Deferred.succeed(releaseFirstTwo, undefined)
        const results = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)])
        Assert.equals(results, [1, 2, 3])
        Assert.strictEquals(yield* Ref.get(peak), 2)

        // Exercise pool.newContext and BrowserPool.layerPage / layerContext
        yield* Effect.scoped(
          Effect.gen(function*() {
            const ctx = yield* pool.newContext()
            Assert.isTrue(BrowserContext.isBrowserContext(ctx))
            const p1 = yield* ctx.newPage
            Assert.strictEquals(p1.context, ctx)
          })
        )

        const [layerPageId, layerFrameId] = yield* Effect.gen(function*() {
          const page = yield* Page.Page
          return [page.id, page.mainFrame.id] as const
        }).pipe(Effect.provide(BrowserPool.layerPage("https://example.com/layer")))
        Assert.isString(layerPageId)
        Assert.strictEquals(layerPageId, layerFrameId)

        const layerCtxId = yield* Effect.map(BrowserContext.BrowserContext, (c) => c.id).pipe(
          Effect.provide(BrowserPool.layerContext())
        )
        Assert.isString(layerCtxId)

        // pool.newPage and pool.newContext attach cleanup to the caller's outer Scope in LIFO order
        const outerFinalizers: Array<string> = []
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* pool.newPage()
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                outerFinalizers.push("pool-page")
              })
            )
            yield* pool.newContext()
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                outerFinalizers.push("pool-ctx")
              })
            )
            Assert.equals([...outerFinalizers], [])
          })
        )
        Assert.equals([...outerFinalizers], ["pool-ctx", "pool-page"])
      }).pipe(Effect.provide(poolLayer))
    })),

  Spec.test("enforces strict acquisition order with withDefaultContext, withContextSetup, and withPageSetup (setup before goto)", () =>
    Effect.gen(function*() {
      const trace: Array<string> = []
      const navHandler = makeNavigationHandler({
        onNavigate: (url) => {
          trace.push(`goto:${url}`)
        }
      })
      const mock = yield* makeMockBrowser((cmd, pushEvent) => {
        if (cmd.method === "Target.createBrowserContext") {
          trace.push("createContext")
        } else if (cmd.method === "Target.createTarget") {
          trace.push("createBlankPage")
        }
        return navHandler(cmd, pushEvent)
      })

      const Tag = Context.Service<string>("SetupMarker")

      const configuredPool = BrowserPool.layerFromBrowser().pipe(
        Layer.provide(mock.layer),
        BrowserPool.withDefaultContext({
          viewport: { width: 1366, height: 768 },
          userAgent: "PoolDefault/1.0"
        }),
        BrowserPool.withContextSetup((ctx) => ctx.addRoute(Intercept.block({ resourceType: "image" }))),
        BrowserPool.withContextSetup((ctx) =>
          Effect.gen(function*() {
            const marker = yield* Tag
            trace.push(`contextSetup:${ctx.id}:${marker}`)
          })
        ),
        BrowserPool.withPageSetup((page) => page.onDialog(Dialog.autoAccept())),
        BrowserPool.withPageSetup((page) =>
          Effect.sync(() => {
            Assert.strictEquals(page.id, page.mainFrame.id)
            trace.push(`pageSetup:${page.id}`)
          })
        ),
        Layer.provide(Layer.succeed(Tag, "injected"))
      )

      yield* Effect.scoped(
        Effect.gen(function*() {
          const pool = yield* BrowserPool.BrowserPool
          const page = yield* pool.newPage("https://ordered.test/home")
          trace.push(`body:${page.id}`)
        })
      ).pipe(Effect.provide(configuredPool))

      Assert.equals([...trace], [
        "createContext",
        "contextSetup:ctx-1:injected",
        "createBlankPage",
        "pageSetup:target-1",
        "goto:https://ordered.test/home",
        "body:target-1"
      ])

      const cmds = yield* mock.sentCommands
      const uaCmd = cmds.find((c) => c.method === "Emulation.setUserAgentOverride")
      Assert.strictEquals(uaCmd?.params?.userAgent, "PoolDefault/1.0")
      const viewportCmd = cmds.find((c) => c.method === "Emulation.setDeviceMetricsOverride")
      Assert.strictEquals(viewportCmd?.params?.width, 1366)
      Assert.defined(cmds.find((c) => c.method === "Fetch.enable"))
    })),

  Spec.test("releases page, context, and pool slot immediately when goto fails inside an outer scope", () =>
    Effect.gen(function*() {
      const mock = yield* makeMockBrowser(makeNavigationHandler())
      const poolLayer = BrowserPool.layerFromBrowser({ maxPages: 1 }).pipe(Layer.provide(mock.layer))

      yield* Effect.scoped(
        Effect.gen(function*() {
          const pool = yield* BrowserPool.BrowserPool
          const reason = yield* pool.newPage("https://dns-fail.test").pipe(
            expectBrowserReason("NavigationError")
          )
          Assert.strictEquals(reason.url, "https://dns-fail.test")

          // Target & context must already be closed immediately on failure (even while outer scope is still open)
          const cmdsAfterFail = yield* mock.sentCommands
          Assert.strictEquals(cmdsAfterFail.filter((c) => c.method === "Target.closeTarget").length, 1)
          Assert.strictEquals(cmdsAfterFail.filter((c) => c.method === "Target.disposeBrowserContext").length, 1)

          // Because maxPages is 1, acquiring a second page proves the permit was released
          const okPage = yield* pool.newPage("https://ok.test")
          Assert.isString(okPage.id)
        })
      ).pipe(Effect.provide(poolLayer))
    })),

  Spec.test("invalidates unhealthy pooled browser and retries acquisition transparently", () =>
    Effect.gen(function*() {
      let launchCount = 0

      const acquireBrowser = Effect.gen(function*() {
        const instance = ++launchCount
        if (instance === 1) {
          // First browser simulates a dead CDP transport on Target.createBrowserContext
          const dead = yield* makeControllableCdpBrowser((cmd, { fail }) => {
            if (cmd.method === "Target.createBrowserContext") {
              fail(
                new CdpError.CdpError({
                  reason: new CdpError.TransportError({ description: "browser process crashed" })
                })
              )
            }
          })
          const cdp = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, dead.transport))
          return yield* Chromium.fromCdp(cdp)
        }

        const healthy = yield* makeMockBrowser(makeNavigationHandler())
        const cdp = yield* CdpClient.make().pipe(
          Effect.provideService(CdpTransport.CdpTransport, healthy.transport)
        )
        return yield* Chromium.fromCdp(cdp)
      })

      const poolLayer = BrowserPool.layer({
        acquire: acquireBrowser,
        min: 1,
        max: 1,
        maxPagesPerBrowser: 2
      })

      const pageId = yield* Effect.scoped(
        Effect.gen(function*() {
          const pool = yield* BrowserPool.BrowserPool
          const page = yield* pool.newPage("https://example.com")
          return page.id
        })
      ).pipe(Effect.provide(poolLayer))

      Assert.strictEquals(launchCount, 2)
      Assert.strictEquals(pageId, "target-1")
    })),

  Spec.test("invalidates unhealthy pooled browser on goto TransportError without retrying navigation", () =>
    Effect.gen(function*() {
      let launchCount = 0
      let crashedNavigateCalls = 0
      let healthyNavigateCalls = 0

      const acquireBrowser = Effect.gen(function*() {
        const instance = ++launchCount
        if (instance === 1) {
          const baseNav = makeNavigationHandler()
          const crashing = yield* makeControllableCdpBrowser((cmd, { fail, pushEvent, reply }) => {
            if (cmd.method === "Page.navigate") {
              crashedNavigateCalls++
              fail(
                new CdpError.CdpError({
                  reason: new CdpError.TransportError({ description: "browser crashed during goto" })
                })
              )
              return
            }
            const custom = baseNav(cmd, pushEvent)
            if (custom !== undefined && "result" in custom) {
              reply(custom.result)
            }
          })
          const cdp = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, crashing.transport))
          return yield* Chromium.fromCdp(cdp)
        }

        const baseNav = makeNavigationHandler()
        const healthy = yield* makeMockBrowser((cmd, pushEvent) => {
          if (cmd.method === "Page.navigate") healthyNavigateCalls++
          return baseNav(cmd, pushEvent)
        })
        const cdp = yield* CdpClient.make().pipe(
          Effect.provideService(CdpTransport.CdpTransport, healthy.transport)
        )
        return yield* Chromium.fromCdp(cdp)
      })

      const poolLayer = BrowserPool.layer({
        acquire: acquireBrowser,
        min: 1,
        max: 1,
        maxPagesPerBrowser: 2
      })

      yield* Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        // goto TransportError must NOT retry navigation, and must invalidate the broken browser
        yield* Effect.scoped(pool.newPage("https://example.com")).pipe(
          expectBrowserReason("TransportError")
        )
        Assert.strictEquals(crashedNavigateCalls, 1)
        Assert.strictEquals(healthyNavigateCalls, 0)

        // Next checkout uses the replacement browser
        const pageId = yield* Effect.scoped(
          Effect.map(pool.newPage("https://example.com"), (page) => page.id)
        )
        Assert.strictEquals(launchCount, 2)
        Assert.strictEquals(healthyNavigateCalls, 1)
        Assert.strictEquals(pageId, "target-1")
      }).pipe(Effect.provide(poolLayer))
    })),

  Spec.test("does not retry when initial browser acquire fails with HTTP/transport error", () =>
    Effect.gen(function*() {
      let discoveryCalls = 0
      const http401Client = HttpClient.make((req) => {
        discoveryCalls++
        return Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Unauthorized", { status: 401 })))
      })
      const noopWsLayer = Layer.succeed(Socket.WebSocketConstructor, () => {
        throw new Error("should not connect")
      })

      const poolLayer = BrowserPool.layer({
        acquire: Chromium.connect("http://127.0.0.1:9222"),
        min: 0,
        max: 1
      }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http401Client)),
        Layer.provide(noopWsLayer)
      )

      yield* Effect.scoped(
        Effect.flatMap(BrowserPool.BrowserPool, (pool) => pool.newPage())
      ).pipe(
        Effect.provide(poolLayer),
        expectBrowserReason("TransportError")
      )

      Assert.strictEquals(discoveryCalls, 1)
    })),

  Spec.test("supports Chromium.connect inside BrowserPool.layer and Chromium.layerPool", () =>
    Effect.gen(function*() {
      let discoveryCalls = 0
      const httpClient = HttpClient.make((req) => {
        discoveryCalls++
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response(
              JSON.stringify({
                Browser: "Chrome/132.0.0.0",
                "Protocol-Version": "1.3",
                webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/pool"
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
          )
        )
      })

      const wsLayer = makeMockWebSocketLayer((data, { sendMessage }) => {
        const cmd = JSON.parse(data) as { id: number; method: string; sessionId?: string }
        const result = cmd.method === "Target.createBrowserContext"
          ? { browserContextId: "ctx-ws-1" }
          : cmd.method === "Target.createTarget"
          ? { targetId: "target-ws-1" }
          : cmd.method === "Target.attachToTarget"
          ? { sessionId: "session-ws-1" }
          : cmd.method === "Page.getFrameTree"
          ? makeCdpFrameTree({ id: "frame-ws-1", loaderId: "loader-1" })
          : {}
        sendMessage({ id: cmd.id, result, sessionId: cmd.sessionId })
      })

      const remotePoolLayer = BrowserPool.layer({
        acquire: Chromium.connect("http://127.0.0.1:9222"),
        min: 1,
        max: 1
      }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
        Layer.provide(wsLayer)
      )

      const wsPageId = yield* Effect.scoped(
        Effect.gen(function*() {
          const pool = yield* BrowserPool.BrowserPool
          const page = yield* pool.newPage()
          return page.id
        })
      ).pipe(Effect.provide(remotePoolLayer))
      Assert.strictEquals(discoveryCalls, 1)
      Assert.strictEquals(wsPageId, "frame-ws-1")

      // Verify Chromium.layerPool spawns via ChildProcessSpawner
      let spawns = 0
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()

      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function*() {
          spawns++
          const fd4Queue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
          const fd3Sink = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
            Effect.sync(() => {
              const text = decoder.decode(chunk).replace(/\0+$/, "")
              if (text.length === 0) return
              const cmd = JSON.parse(text) as { id: number; method: string; sessionId?: string }
              const result = cmd.method === "Target.createBrowserContext"
                ? { browserContextId: "ctx-pipe-1" }
                : cmd.method === "Target.createTarget"
                ? { targetId: "target-pipe-1" }
                : cmd.method === "Target.attachToTarget"
                ? { sessionId: "session-pipe-1" }
                : cmd.method === "Page.getFrameTree"
                ? makeCdpFrameTree({ id: "frame-pipe-1", loaderId: "loader-1" })
                : {}
              Queue.offerUnsafe(
                fd4Queue,
                encoder.encode(`${JSON.stringify({ id: cmd.id, result, sessionId: cmd.sessionId })}\0`)
              )
            })
          )

          return makeMockChildProcessHandle({
            pid: 5000 + spawns,
            getInputFd: (fd) => (fd === 3 ? fd3Sink : Sink.drain),
            getOutputFd: (fd) => (fd === 4 ? Stream.fromQueue(fd4Queue) : Stream.empty)
          })
        })
      )

      const fs = makeMockExecutableFs((path) => path === "/usr/bin/chromium", {
        makeTempDirectoryScoped: () => Effect.succeed("/tmp/kurogo-pool-test")
      })

      const pipePageId = yield* Effect.scoped(
        Effect.gen(function*() {
          const pool = yield* BrowserPool.BrowserPool
          const page = yield* pool.newPage()
          return page.id
        })
      ).pipe(
        Effect.provide(
          Chromium.layerPool({
            executablePath: "/usr/bin/chromium",
            min: 1,
            max: 2,
            maxPagesPerBrowser: 2
          }).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            Layer.provide(Layer.succeed(FileSystem.FileSystem, fs))
          )
        )
      )

      Assert.strictEquals(spawns, 1)
      Assert.strictEquals(pipePageId, "frame-pipe-1")
    })),

  Spec.test("resolves relative URLs in pool.newPage against defaultContext baseUrl", () =>
    Effect.gen(function*() {
      const navigated: Array<string> = []
      const mock = yield* makeMockBrowser(
        makeNavigationHandler({
          onNavigate: (url) => {
            navigated.push(url)
          }
        })
      )

      const poolLayer = BrowserPool.layerFromBrowser().pipe(
        BrowserPool.withDefaultContext({ baseUrl: "http://localhost:3000" }),
        Layer.provide(mock.layer)
      )

      yield* Effect.gen(function*() {
        const pool = yield* BrowserPool.BrowserPool
        yield* Effect.scoped(pool.newPage("/alerts/create"))
        yield* Effect.scoped(pool.newPage("/settings", { baseUrl: "https://staging.example.com" }))
      }).pipe(Effect.provide(poolLayer))

      Assert.equals([...navigated], [
        "http://localhost:3000/alerts/create",
        "https://staging.example.com/settings"
      ])
    })),

  Spec.test("auto-invalidates post-checkout crashed browsers, drains multiple dead entries, clamps NaN sizing, and supports fromBrowser", () =>
    Effect.gen(function*() {
      let launchCount = 0
      let lastPageBrowserId = 0
      const deadBrowsers = new Set<number>()
      const acquire = Effect.gen(function*() {
        const id = ++launchCount
        const mock = yield* makeControllableCdpBrowser((cmd, { fail }) => {
          if (deadBrowsers.has(id)) {
            fail(
              new CdpError.CdpError({ reason: new CdpError.TransportError({ description: `browser-${id} crashed` }) })
            )
            return true
          }
          if (cmd.method === "Target.createTarget") {
            lastPageBrowserId = id
          }
          return false
        })
        const cdp = yield* CdpClient.make().pipe(Effect.provideService(CdpTransport.CdpTransport, mock.transport))
        return yield* Chromium.fromCdp(cdp)
      })

      // 1. Post-checkout browser crash auto-invalidates on exit; checkout retries past 2 dead pooled entries
      const pool = yield* BrowserPool.make({ acquire, min: 2, max: 2, maxPagesPerBrowser: Number.NaN })
      // Warm up both pooled browsers concurrently
      yield* Effect.all(
        [
          Effect.scoped(pool.newPage()),
          Effect.scoped(pool.newPage())
        ],
        { concurrency: 2 }
      )
      Assert.strictEquals(launchCount, 2)

      // Kill both warm browsers while idle -> checkout must drain both and acquire #3
      deadBrowsers.add(1)
      deadBrowsers.add(2)
      yield* Effect.scoped(pool.newPage())
      Assert.greaterThanOrEqualTo(launchCount, 3)

      // Crash the checked-out browser mid-body -> auto-invalidated so next checkout launches fresh browser
      let crashedId = 0
      const beforeCrashLaunchCount = launchCount
      const crashErr = yield* Effect.scoped(
        Effect.gen(function*() {
          const page = yield* pool.newPage()
          crashedId = lastPageBrowserId
          deadBrowsers.add(crashedId)
          return yield* page.evaluate(() => 1)
        })
      ).pipe(expectBrowserReason("TransportError"))
      Assert.includes(crashErr.description ?? "", `browser-${crashedId} crashed`)

      // Next checkout must never hand back the crashed browser (and triggers replacement launch)
      yield* Effect.scoped(pool.newPage())
      Assert.notStrictEquals(lastPageBrowserId, crashedId)
      Assert.greaterThanOrEqualTo(launchCount, beforeCrashLaunchCount + 1)

      // 2. BrowserPool.fromBrowser wraps an existing Browser with NaN maxPages clamped safely
      const singleMock = yield* makeMockBrowser()
      const singleCdp = yield* CdpClient.make().pipe(
        Effect.provideService(CdpTransport.CdpTransport, singleMock.transport)
      )
      const singleBrowser = yield* Chromium.fromCdp(singleCdp)
      const wrapped = yield* BrowserPool.fromBrowser(singleBrowser, { maxPages: Number.NaN })
      const pageCount = yield* Effect.scoped(Effect.as(wrapped.newPage(), 42))
      Assert.strictEquals(pageCount, 42)
    }))
])
