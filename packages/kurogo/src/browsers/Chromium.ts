/**
 * Chromium / Chrome DevTools Protocol (CDP) browser launcher, connection
 * layers, and raw CDP escape hatches.
 *
 * Launches local Chromium processes using `--remote-debugging-pipe` over file
 * descriptors `3` and `4` (avoiding open TCP ports and
 * `Socket.WebSocketConstructor` requirements), connects to remote CDP
 * WebSocket or HTTP `/json/version` discovery endpoints, and exposes explicit
 * handle escape hatches for `CdpClient`, `CdpSession`, and command sending via
 * {@link cdp}, {@link cdpSession}, and {@link send}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Browser from "../Browser.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import * as CdpBrowser from "../cdp-protocol/Browser.ts"
import type * as Cdp from "../cdp/Cdp.ts"
import * as CdpClient from "../cdp/CdpClient.ts"
import type * as Frame from "../Frame.ts"
import * as InternalCdpBrowser from "../internal/cdp/browser.ts"
import * as InternalCdpErrors from "../internal/cdp/errors.ts"
import * as InternalLauncher from "../internal/launcher.ts"
import type * as Page from "../Page.ts"

/**
 * Named Chromium browser release channel searched by {@link resolveExecutable}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Channel = "chrome" | "chrome-beta" | "chromium" | "msedge"

/**
 * Options shared by {@link launch}, {@link layerLaunch}, {@link layerPool},
 * {@link launchCdp}, and {@link layerLaunchCdp}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions {
  /** Path to the browser executable. Auto-discovered via `channel`, `PATH`, and standard OS locations when omitted. */
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
  /** `true` uses Chromium's new headless mode (`--headless=new`); `"shell"` uses `--headless`. Defaults to `true`. */
  readonly headless?: boolean | "shell" | undefined
  /** Whether to enable the Chromium OS process sandbox. Pass `false` to append `--no-sandbox` (commonly needed in Linux containers and CI). Defaults to `true`. */
  readonly sandbox?: boolean | undefined
  readonly args?: ReadonlyArray<string> | undefined
  readonly ignoreDefaultArgs?: boolean | ReadonlyArray<string> | undefined
  /** Custom profile directory. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly userDataDir?: string | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are not deleted when the browser closes. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly downloadsPath?: string | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cwd?: string | undefined
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  /** Grace period after sending `SIGTERM` before escalating to `SIGKILL` when closing the Chromium process. Defaults to `"2 seconds"`; pass `Duration.infinity` to disable `SIGKILL` escalation. */
  readonly forceKillAfter?: Duration.Input | undefined
  readonly maxMessageBytes?: number | undefined
}

const DEFAULT_ARGS: ReadonlyArray<string> = [
  "--allow-pre-commit-input",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-breakpad",
  "--disable-client-side-phishing-detection",
  "--disable-component-extensions-with-background-pages",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-dev-shm-usage",
  "--disable-extensions",
  "--disable-features=Translate,AcceptCHFrame,MediaRouter,OptimizationHints",
  "--disable-field-trial-config",
  "--disable-hang-monitor",
  "--disable-ipc-flooding-protection",
  "--disable-popup-blocking",
  "--disable-prompt-on-repost",
  "--disable-renderer-backgrounding",
  "--disable-search-engine-choice-screen",
  "--disable-sync",
  "--enable-automation",
  "--enable-features=CDPScreenshotNewSurface",
  "--force-color-profile=srgb",
  "--metrics-recording-only",
  "--mute-audio",
  "--no-default-browser-check",
  "--no-first-run",
  "--no-service-autorun",
  "--password-store=basic",
  "--use-mock-keychain"
]

const CHANNEL_CANDIDATES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  chrome: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
  ],
  "chrome-beta": [
    "/usr/bin/google-chrome-beta",
    "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"
  ],
  chromium: [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ],
  msedge: [
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ]
}

const buildLaunchArgs = (userDataDir: string, options?: LaunchOptions | undefined): Array<string> => {
  const args: Array<string> = []
  const ignore = options?.ignoreDefaultArgs
  const ignoredSet = Array.isArray(ignore) ? new Set(ignore) : undefined

  if (ignore !== true) {
    for (const flag of DEFAULT_ARGS) {
      if (ignoredSet === undefined || !ignoredSet.has(flag)) {
        args.push(flag)
      }
    }
  }

  const headless = options?.headless ?? true
  if (headless === true) {
    args.push("--headless=new")
  } else if (headless === "shell") {
    args.push("--headless")
  }

  const userArgs = options?.args
  if (
    headless !== false &&
    ignore !== true &&
    (ignoredSet === undefined || !ignoredSet.has("--no-startup-window")) &&
    (userArgs === undefined || !userArgs.includes("--no-startup-window"))
  ) {
    args.push("--no-startup-window")
  }

  args.push(`--user-data-dir=${userDataDir}`)
  args.push("--remote-debugging-pipe")

  if (
    options?.sandbox === false &&
    (userArgs === undefined || !userArgs.includes("--no-sandbox"))
  ) {
    args.push("--no-sandbox")
  }

  if (userArgs !== undefined) {
    for (const flag of userArgs) {
      args.push(flag)
    }
  }

  return args
}

const CHANNEL_EXECUTABLE_NAMES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  chrome: ["google-chrome", "google-chrome-stable", "chrome"],
  "chrome-beta": ["google-chrome-beta"],
  chromium: ["chromium", "chromium-browser"],
  msedge: ["microsoft-edge", "microsoft-edge-stable", "msedge"]
}

const ENV_EXECUTABLE_KEYS = ["CHROME_PATH", "CHROMIUM_PATH", "GOOGLE_CHROME_BIN"] as const

const DEFAULT_CHANNELS: ReadonlyArray<Channel> = ["chrome", "chromium", "msedge", "chrome-beta"]

/**
 * Resolves a local Chromium executable path from `options`, configuration
 * variables (`CHROME_PATH`, `CHROMIUM_PATH`, `GOOGLE_CHROME_BIN`) read via the
 * ambient `ConfigProvider`, `PATH`, and standard OS installation paths.
 *
 * @stability experimental
 * @category discovery
 * @since 0.1.0
 */
export const resolveExecutable = (options?: {
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  InternalLauncher.resolveExecutable({
    browserName: "Chromium",
    envKeys: ENV_EXECUTABLE_KEYS,
    defaultEnvKey: "CHROME_PATH",
    channelCandidates: CHANNEL_CANDIDATES,
    channelExecutableNames: CHANNEL_EXECUTABLE_NAMES,
    defaultChannels: DEFAULT_CHANNELS,
    executablePath: options?.executablePath,
    channel: options?.channel
  })

/**
 * Creates a scoped {@link Browser.Browser} over an existing
 * {@link CdpClient.CdpClient}.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host; user-supplied directories are not deleted
 * when the browser closes.
 *
 * @see {@link layerFromCdp} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fromCdp = (
  client: CdpClient.CdpClient,
  options?: {
    readonly defaultTimeout?: Duration.Input | undefined
    /** Existing absolute directory path on the browser host where downloaded files are saved. Not deleted when the browser closes. */
    readonly downloadsPath?: string | undefined
  }
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope> =>
  InternalCdpBrowser.makeBrowser(
    options !== undefined
      ? { defaultTimeout: options.defaultTimeout, downloadsPath: options.downloadsPath }
      : undefined
  ).pipe(Effect.provideService(CdpClient.CdpClient, client))

/**
 * Layer that provides {@link Browser.Browser} from the
 * {@link CdpClient.CdpClient} service in context.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host; user-supplied directories are not deleted
 * when the browser closes.
 *
 * @see {@link fromCdp} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerFromCdp = (options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  /** Existing absolute directory path on the browser host where downloaded files are saved. Not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
}): Layer.Layer<Browser.Browser, BrowserError.BrowserError, CdpClient.CdpClient> =>
  Layer.effect(
    Browser.Browser,
    Effect.flatMap(CdpClient.CdpClient, (client) => fromCdp(client, options))
  )

/**
 * Options shared by {@link connect}, {@link layerConnect},
 * {@link makeWebSocket}, and {@link layerWebSocket}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ConnectOptions {
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly highWaterMark?: number | undefined
  readonly protocols?: string | Array<string> | undefined
}

/**
 * Creates a scoped {@link Browser.Browser} connected directly to a CDP
 * WebSocket debugger URL (`ws://` or `wss://`).
 *
 * @see {@link layerWebSocket} for the `Layer` variant
 * @see {@link connect} for connecting via HTTP `/json/version` discovery or WebSocket
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  InternalCdpBrowser.connectCdpWebSocket(url, options)

/**
 * Layer that connects a {@link Browser.Browser} directly to a CDP WebSocket
 * debugger URL (`ws://` or `wss://`).
 *
 * @see {@link makeWebSocket} for the scoped `Effect` variant
 * @see {@link layerConnect} for connecting via HTTP `/json/version` discovery or WebSocket
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, makeWebSocket(url, options))

/**
 * Creates a scoped {@link Browser.Browser} connected to either a CDP HTTP
 * discovery endpoint (resolved via `CdpDiscovery.getVersion`) or a direct
 * WebSocket debugger URL.
 *
 * @see {@link layerConnect} for the `Layer` variant
 * @see {@link makeWebSocket} to connect directly to a WebSocket URL without requiring `HttpClient`
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const connect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
> => InternalCdpBrowser.connectCdp(endpoint, { ...options, operation: "Chromium.connect" })

/**
 * Layer that connects a {@link Browser.Browser} to either a CDP HTTP discovery
 * endpoint (resolved via `CdpDiscovery.getVersion`) or a direct WebSocket
 * debugger URL.
 *
 * **Example** (Connecting to a remote Chromium DevTools endpoint)
 *
 * ```ts
 * import { NodeHttpClient } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Browser } from "kurogo"
 * import { Chromium } from "kurogo/browsers"
 *
 * const RemoteBrowser = Chromium.layerConnect("http://127.0.0.1:9222").pipe(
 *   Layer.provide(Layer.mergeAll(NodeHttpClient.layerUndici, Socket.layerWebSocketConstructorGlobal))
 * )
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const browser = yield* Browser.Browser
 *     const page = yield* browser.newPage()
 *     yield* page.goto("https://example.com")
 *     return yield* page.title
 *   })
 * ).pipe(Effect.provide(RemoteBrowser))
 * ```
 *
 * @see {@link connect} for the scoped `Effect` variant
 * @see {@link layerWebSocket} to connect directly to a WebSocket URL without requiring `HttpClient`
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerConnect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, HttpClient.HttpClient | Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, connect(endpoint, options))

const launchChromiumProcess = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const executablePath = yield* resolveExecutable({
    executablePath: options?.executablePath,
    channel: options?.channel
  })

  const userDataDir = options?.userDataDir !== undefined
    ? options.userDataDir
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-",
      executablePath,
      description: "Failed to create temporary Chromium user-data-dir"
    })

  return yield* InternalCdpBrowser.launchCdpPipeProcess({
    browserName: "Chromium",
    executablePath,
    argv: buildLaunchArgs(userDataDir, options),
    cwd: options?.cwd,
    env: options?.env,
    cdpTimeout: options?.cdpTimeout,
    forceKillAfter: options?.forceKillAfter,
    maxMessageBytes: options?.maxMessageBytes
  })
})

/**
 * Launches a scoped Chromium process over `--remote-debugging-pipe` and returns
 * a connected {@link CdpClient.CdpClient}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const launchCdp: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  CdpClient.CdpClient,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const launched = yield* launchChromiumProcess(options)
  yield* launched.cdp.send(CdpBrowser.getVersion).pipe(
    InternalCdpErrors.mapCdpError,
    InternalCdpBrowser.enrichEarlyCdpExit(launched, "Chromium")
  )
  return launched.cdp
})

/**
 * Layer that launches Chromium over `--remote-debugging-pipe` and provides
 * {@link CdpClient.CdpClient}.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerLaunchCdp = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  CdpClient.CdpClient,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => Layer.effect(CdpClient.CdpClient, launchCdp(options))

/**
 * Launches a scoped Chromium process over `--remote-debugging-pipe` and returns
 * a high-level {@link Browser.Browser}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const launch: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const tempDownloadsRoot = options?.downloadsPath === undefined
    ? yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-downloads-",
      executablePath: options?.executablePath,
      description: "Failed to create temporary Chromium downloads directory"
    })
    : undefined
  const launched = yield* launchChromiumProcess(options)
  return yield* InternalCdpBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    downloadsPath: options?.downloadsPath,
    tempDownloadsRoot,
    fs,
    cleanup: launched.cleanup
  }).pipe(
    Effect.provideService(CdpClient.CdpClient, launched.cdp),
    InternalCdpBrowser.enrichEarlyCdpExit(launched, "Chromium")
  )
})

/**
 * Layer that launches Chromium over `--remote-debugging-pipe` and provides
 * {@link Browser.Browser}.
 *
 * **Example** (Launching local headless Chromium and reading a page title)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import { Browser } from "kurogo"
 * import { Chromium } from "kurogo/browsers"
 *
 * const BrowserLayer = Chromium.layerLaunch().pipe(Layer.provide(NodeServices.layer))
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const browser = yield* Browser.Browser
 *     const page = yield* browser.newPage()
 *     yield* page.goto("https://example.com")
 *     return yield* page.title
 *   })
 * ).pipe(Effect.provide(BrowserLayer))
 * ```
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerLaunch = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  Browser.Browser,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => Layer.effect(Browser.Browser, launch(options))

/**
 * Layer that launches and manages a {@link BrowserPool.BrowserPool} of local
 * Chromium processes over `--remote-debugging-pipe`.
 *
 * **When to use**
 *
 * Use when you want callers to yield isolated pages directly through
 * `pool.newPage` or {@link BrowserPool.layerPage} while
 * Chromium processes, temporary profile directories, and concurrency limits are
 * managed automatically.
 *
 * **Gotchas**
 *
 * Setting a shared `userDataDir` is only safe when `max` is `1`, because
 * Chromium locks its profile directory per running process. Omit `userDataDir`
 * to allocate an isolated temporary profile for each pooled browser.
 *
 * @see {@link layerLaunch} for a single unpooled {@link Browser.Browser} layer
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerPool = (
  options?: (LaunchOptions & BrowserPool.PoolOptions) | undefined
): Layer.Layer<
  BrowserPool.BrowserPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => InternalLauncher.layerPoolFor(launch(options), options)

/**
 * Extracts the underlying root {@link CdpClient.CdpClient} from a CDP-backed
 * {@link Browser.Browser}.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when called against a
 * browser backed by a non-CDP protocol.
 *
 * @see {@link cdpSession} for extracting a page or frame's `CdpSession`
 * @see {@link send} for sending a typed CDP command directly
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const cdp: (
  browser: Browser.Browser
) => Effect.Effect<CdpClient.CdpClient, BrowserError.BrowserError> = InternalCdpBrowser.getCdpClient

/**
 * Extracts the underlying {@link CdpClient.CdpSession} from a CDP-backed
 * {@link Page.Page} or {@link Frame.Frame}.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when called against a
 * backend without CDP session support. The raw CDP target identifier is
 * available on the returned session via `session.targetId`.
 *
 * @see {@link cdp} for extracting a browser's root `CdpClient`
 * @see {@link send} for sending a typed CDP command directly
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const cdpSession: (
  target: Page.Page | Frame.Frame
) => Effect.Effect<CdpClient.CdpSession, BrowserError.BrowserError> = InternalCdpBrowser.getCdpSession

/**
 * Sends a typed Chrome DevTools Protocol {@link Cdp.Command} to `target`'s
 * ({@link Page.Page} or {@link Frame.Frame}) {@link CdpClient.CdpSession},
 * mapping any `CdpError` to {@link BrowserError.BrowserError}.
 *
 * **Details**
 *
 * Commands whose parameter type is `void` or has no required properties may
 * omit `params`; commands with required parameters enforce passing them at
 * compile time. Fails with {@link BrowserError.UnsupportedError} when called
 * against a non-CDP browser backend.
 *
 * **Example** (Sending a typed CDP command to a page)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Page } from "kurogo"
 * import { Chromium } from "kurogo/browsers"
 * import { Emulation } from "kurogo/cdp-protocol"
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* Chromium.send(page, Emulation.setCPUThrottlingRate, { rate: 4 })
 *   yield* page.goto("https://example.com")
 * })
 * ```
 *
 * @see {@link cdpSession} for accessing the raw `CdpSession` directly
 * @see {@link cdp} for accessing the root `CdpClient`
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const send: <Method extends string, Params, Result>(
  target: Page.Page | Frame.Frame,
  command: Cdp.Command<Method, Params, Result>,
  ...args: CdpClient.CommandArgs<Params>
) => Effect.Effect<Result, BrowserError.BrowserError> = InternalCdpBrowser.sendCdpCommand
