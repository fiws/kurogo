/**
 * Firefox / W3C WebDriver BiDi browser launcher, connection layers, and raw
 * BiDi escape hatches.
 *
 * Launches local Firefox processes with `--remote-debugging-port=0` and
 * connects to the WebDriver BiDi WebSocket endpoint advertised on stderr,
 * connects directly to remote BiDi WebSocket endpoints, and exposes
 * explicit-handle WebDriver BiDi escape hatches via {@link bidi},
 * {@link bidiContext}, and {@link send}.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as ChildProcess from "effect/process/ChildProcess"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import type * as BrowsingContext from "../bidi-protocol/BrowsingContext.ts"
import type * as Session from "../bidi-protocol/Session.ts"
import type * as Bidi from "../bidi/Bidi.ts"
import * as BidiClient from "../bidi/BidiClient.ts"
import * as Browser from "../Browser.ts"
import * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as Frame from "../Frame.ts"
import * as InternalBidiBrowser from "../internal/bidi/browser.ts"
import * as InternalBidiErrors from "../internal/bidi/errors.ts"
import * as InternalErrors from "../internal/errors.ts"
import * as InternalFiles from "../internal/files.ts"
import * as InternalLauncher from "../internal/launcher.ts"
import type * as Page from "../Page.ts"

/**
 * Named Firefox browser release channel searched by {@link resolveExecutable}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Channel = "firefox" | "firefox-beta" | "firefox-nightly" | "firefox-esr"

/**
 * Options shared by {@link launch}, {@link layerLaunch}, {@link layerPool},
 * {@link launchBidi}, and {@link layerLaunchBidi}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions {
  /** Path to the Firefox executable. Auto-discovered via `channel`, `PATH`, and standard OS locations when omitted. */
  readonly executablePath?: string | undefined
  readonly channel?: Channel | undefined
  /** Run Firefox in headless mode (`--headless`). Defaults to `true`. */
  readonly headless?: boolean | undefined
  readonly args?: ReadonlyArray<string> | undefined
  /** Custom profile directory. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly userDataDir?: string | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are not deleted when the browser closes. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly downloadsPath?: string | undefined
  /** Extra Firefox preferences written to `user.js` in the launched profile directory. */
  readonly prefs?: Readonly<Record<string, string | number | boolean>> | undefined
  /** Extra capabilities merged into `session.new`'s `alwaysMatch` object. */
  readonly capabilities?: Session.CapabilityRequest | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cwd?: string | undefined
  /** Maximum time to wait for Firefox to advertise its WebDriver BiDi WebSocket URL. Defaults to `"15 seconds"`. */
  readonly launchTimeout?: Duration.Input | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly bidiTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
}

/**
 * Running Firefox server returned by {@link launchServer}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserServer {
  /** WebDriver BiDi WebSocket URL to pass to {@link makeWebSocket} or {@link connect}. */
  readonly wsEndpoint: string
}

/**
 * Options shared by {@link connect}, {@link layerConnect},
 * {@link makeWebSocket}, and {@link layerWebSocket}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ConnectOptions {
  readonly bidiTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly openTimeout?: Duration.Input | undefined
  /** Extra capabilities merged into BiDi `session.new`'s `alwaysMatch` object. */
  readonly capabilities?: Session.CapabilityRequest | undefined
  /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly highWaterMark?: number | undefined
  readonly protocols?: string | Array<string> | undefined
}

const DEFAULT_PREFS: Readonly<Record<string, string | number | boolean>> = {
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage": "about:blank",
  "browser.startup.page": 0,
  "browser.tabs.warnOnClose": false,
  "datareporting.policy.firstRunURL": "",
  "remote.active-protocols": 1,
  "toolkit.telemetry.reportingpolicy.firstRun": false
}

const CHANNEL_CANDIDATES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  firefox: [
    "/usr/bin/firefox",
    "/snap/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe"
  ],
  "firefox-beta": [
    "/usr/bin/firefox-beta",
    "/Applications/Firefox Beta.app/Contents/MacOS/firefox"
  ],
  "firefox-nightly": [
    "/usr/bin/firefox-nightly",
    "/usr/bin/firefox-trunk",
    "/Applications/Firefox Nightly.app/Contents/MacOS/firefox",
    "C:\\Program Files\\Firefox Nightly\\firefox.exe"
  ],
  "firefox-esr": [
    "/usr/bin/firefox-esr",
    "/Applications/Firefox.app/Contents/MacOS/firefox"
  ]
}

const CHANNEL_EXECUTABLE_NAMES: Readonly<Record<Channel, ReadonlyArray<string>>> = {
  firefox: ["firefox"],
  "firefox-beta": ["firefox-beta"],
  "firefox-nightly": ["firefox-nightly", "firefox-trunk"],
  "firefox-esr": ["firefox-esr"]
}

const ENV_EXECUTABLE_KEYS = ["FIREFOX_PATH", "FIREFOX_BIN"] as const

const DEFAULT_CHANNELS: ReadonlyArray<Channel> = ["firefox", "firefox-esr", "firefox-beta", "firefox-nightly"]

const formatUserJs = (prefs: Readonly<Record<string, string | number | boolean>>): string =>
  Object.entries(prefs)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
    .join("\n") + "\n"

const buildLaunchArgs = (profileDir: string, options?: LaunchOptions | undefined): Array<string> => {
  const args: Array<string> = []
  if (options?.headless !== false) {
    args.push("--headless")
  }
  args.push("--no-remote", "-profile", profileDir, "--remote-debugging-port=0")
  if (options?.args !== undefined) {
    for (const flag of options.args) {
      args.push(flag)
    }
  }
  args.push("about:blank")
  return args
}

const BIDI_LISTENING_RE = /WebDriver BiDi listening on (wss?:\/\/[^\s]+)/

/**
 * Resolves a local Firefox executable path from `options`, configuration
 * variables (`FIREFOX_PATH`, `FIREFOX_BIN`) read via the ambient
 * `ConfigProvider`, `PATH`, and standard OS installation paths.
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
    browserName: "Firefox",
    envKeys: ENV_EXECUTABLE_KEYS,
    defaultEnvKey: "FIREFOX_PATH",
    channelCandidates: CHANNEL_CANDIDATES,
    channelExecutableNames: CHANNEL_EXECUTABLE_NAMES,
    defaultChannels: DEFAULT_CHANNELS,
    executablePath: options?.executablePath,
    channel: options?.channel
  })

/**
 * Creates a scoped {@link Browser.Browser} over an existing
 * {@link BidiClient.BidiClient}.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host and is not deleted when the browser
 * closes.
 *
 * @see {@link layerFromBidi} for the `Layer` variant
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const fromBidi = (
  client: BidiClient.BidiClient,
  options?: {
    readonly defaultTimeout?: Duration.Input | undefined
    readonly capabilities?: Session.CapabilityRequest | undefined
    /** Existing absolute directory path on the browser host where downloaded files are saved; not deleted when the browser closes. */
    readonly downloadsPath?: string | undefined
  }
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope> =>
  InternalBidiBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    capabilities: options?.capabilities,
    downloadsPath: options?.downloadsPath,
    explicitDownloadsPath: options?.downloadsPath !== undefined
  }).pipe(Effect.provideService(BidiClient.BidiClient, client))

/**
 * Layer that provides {@link Browser.Browser} from the
 * {@link BidiClient.BidiClient} service in context.
 *
 * **Details**
 *
 * When `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the browser host and is not deleted when the browser
 * closes.
 *
 * @see {@link fromBidi} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerFromBidi = (options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  readonly capabilities?: Session.CapabilityRequest | undefined
  /** Existing absolute directory path on the browser host where downloaded files are saved; not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
}): Layer.Layer<Browser.Browser, BrowserError.BrowserError, BidiClient.BidiClient> =>
  Layer.effect(
    Browser.Browser,
    Effect.flatMap(BidiClient.BidiClient, (client) => fromBidi(client, options))
  )

/**
 * Creates a scoped {@link Browser.Browser} connected directly to a WebDriver
 * BiDi WebSocket URL (`ws://` or `wss://`).
 *
 * **Details**
 *
 * If the URL path is empty or `/`, `/session` is appended automatically. When
 * `options.downloadsPath` is provided, it must be an existing absolute
 * directory path on the remote browser host and is not deleted when the
 * browser closes.
 *
 * @see {@link layerWebSocket} for the `Layer` variant
 * @see {@link connect} to also accept `http://` or `https://` endpoints
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  InternalBidiBrowser.connectBidiWebSocket(url, options)

/**
 * Layer that connects a {@link Browser.Browser} directly to a WebDriver BiDi
 * WebSocket URL (`ws://` or `wss://`).
 *
 * **Details**
 *
 * If the URL path is empty or `/`, `/session` is appended automatically.
 *
 * @see {@link makeWebSocket} for the scoped `Effect` variant
 * @see {@link layerConnect} to also accept `http://` or `https://` endpoints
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
 * Creates a scoped {@link Browser.Browser} connected to a remote Firefox
 * WebDriver BiDi endpoint (`ws://`, `wss://`, `http://`, or `https://`).
 *
 * **Details**
 *
 * HTTP schemes are upgraded to WebSocket schemes and empty or `/` paths
 * default to `/session`.
 *
 * @see {@link layerConnect} for the `Layer` variant
 * @see {@link makeWebSocket} to connect without upgrading HTTP schemes
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const connect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  InternalBidiBrowser.connectBidiWebSocket(endpoint, { ...options, upgradeHttp: true })

/**
 * Layer that connects a {@link Browser.Browser} to a remote Firefox WebDriver
 * BiDi endpoint (`ws://`, `wss://`, `http://`, or `https://`).
 *
 * @see {@link connect} for the scoped `Effect` variant
 * @see {@link layerWebSocket} to connect without upgrading HTTP schemes
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerConnect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, connect(endpoint, options))

/**
 * Launches a scoped Firefox process with `--remote-debugging-port=0` and
 * returns its WebDriver BiDi WebSocket endpoint so multiple connections or
 * worker processes can share one browser.
 *
 * Closing the scope stops the process and deletes any temporary profile
 * directory.
 *
 * @see {@link makeWebSocket} for connecting to the returned `wsEndpoint`
 * @see {@link launch} for launching and connecting in one step
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const launchServer: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  BrowserServer,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const executablePath = yield* resolveExecutable({
    executablePath: options?.executablePath,
    channel: options?.channel
  })

  const isTempProfile = options?.userDataDir === undefined
  const profileDir = options?.userDataDir !== undefined
    ? options.userDataDir
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-firefox-",
      executablePath,
      description: "Failed to create temporary Firefox profile directory"
    })

  if (isTempProfile || options?.prefs !== undefined) {
    const mergedPrefs = isTempProfile
      ? { ...DEFAULT_PREFS, ...options?.prefs }
      : options!.prefs!
    yield* fs.writeFileString(InternalFiles.joinPath(profileDir, "user.js"), formatUserJs(mergedPrefs)).pipe(
      Effect.mapError((cause) =>
        InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath,
            description: "Failed to write Firefox user.js preferences",
            cause
          })
        )
      )
    )
  }

  const argv = buildLaunchArgs(profileDir, options)
  const command = ChildProcess.make(executablePath, argv, {
    cwd: options?.cwd,
    env: options?.env,
    extendEnv: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe"
  })

  const handle = yield* command.pipe(
    Effect.mapError((cause) =>
      InternalErrors.fromReason(
        new BrowserError.LaunchError({
          executablePath,
          description: "Failed to spawn Firefox process",
          cause
        })
      )
    )
  )

  const wsEndpoint = yield* InternalLauncher.waitForProcessEndpoint({
    handle,
    executablePath,
    matchLine: (line) => {
      const match = BIDI_LISTENING_RE.exec(line)
      return match !== null ? InternalBidiBrowser.normalizeBidiEndpoint(match[1]) : undefined
    },
    launchTimeout: options?.launchTimeout,
    exitMessage: "Firefox exited before advertising a WebDriver BiDi endpoint",
    timeoutMessage: "Timed out waiting for Firefox WebDriver BiDi endpoint"
  })

  return { wsEndpoint }
})

/**
 * Launches a scoped Firefox process with `--remote-debugging-port=0` and
 * returns a connected {@link BidiClient.BidiClient}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const launchBidi: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const { wsEndpoint } = yield* launchServer(options)
  return yield* BidiClient.makeWebSocket(wsEndpoint, {
    openTimeout: options?.openTimeout,
    timeout: options?.bidiTimeout
  }).pipe(InternalBidiErrors.mapBidiError)
})

/**
 * Layer that launches Firefox over WebDriver BiDi and provides
 * {@link BidiClient.BidiClient}.
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerLaunchBidi = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  BidiClient.BidiClient,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => Layer.effect(BidiClient.BidiClient, launchBidi(options))

/**
 * Launches a scoped Firefox process over WebDriver BiDi and returns a
 * high-level {@link Browser.Browser}.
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
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const explicitDownloadsPath = options?.downloadsPath !== undefined
  // Allocate temp downloads dir BEFORE launchBidi so LIFO stops Firefox before removing the directory
  const downloadsPath = explicitDownloadsPath
    ? options.downloadsPath!
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-firefox-downloads-",
      executablePath: options?.executablePath,
      description: "Failed to create temporary Firefox downloads directory"
    })
  const client = yield* launchBidi(options)
  return yield* InternalBidiBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    capabilities: options?.capabilities,
    downloadsPath,
    explicitDownloadsPath,
    fs
  }).pipe(Effect.provideService(BidiClient.BidiClient, client))
})

/**
 * Layer that launches Firefox over WebDriver BiDi and provides
 * {@link Browser.Browser}.
 *
 * **Example** (Launching local headless Firefox over WebDriver BiDi)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import * as Socket from "effect/socket/Socket"
 * import { Browser } from "kurogo"
 * import { Firefox } from "kurogo/browsers"
 *
 * const BrowserLayer = Firefox.layerLaunch().pipe(
 *   Layer.provide(Layer.mergeAll(NodeServices.layer, Socket.layerWebSocketConstructorGlobal))
 * )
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
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => Layer.effect(Browser.Browser, launch(options))

/**
 * Layer that launches and manages a {@link BrowserPool.BrowserPool} of local
 * Firefox processes over WebDriver BiDi.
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
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => InternalLauncher.layerPoolFor(launch(options), options)

/**
 * Extracts the underlying root {@link BidiClient.BidiClient} from a
 * BiDi-backed {@link Browser.Browser}.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when `browser` is backed by
 * a non-BiDi protocol.
 *
 * @see {@link bidiContext} for reading a page or frame's BiDi browsing context ID
 * @see {@link send} for sending a typed BiDi command
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const bidi: (
  browser: Browser.Browser
) => Effect.Effect<BidiClient.BidiClient, BrowserError.BrowserError> = InternalBidiBrowser.getBidiClient

/**
 * Extracts the underlying W3C WebDriver BiDi browsing context identifier from a
 * BiDi-backed {@link Page.Page} or {@link Frame.Frame}.
 *
 * **Details**
 *
 * Fails with {@link BrowserError.UnsupportedError} when `target` is backed by
 * a non-BiDi protocol.
 *
 * @see {@link bidi} for reading the browser's root `BidiClient`
 * @see {@link send} for sending a typed BiDi command
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const bidiContext: (
  target: Page.Page | Frame.Frame
) => Effect.Effect<BrowsingContext.BrowsingContext, BrowserError.BrowserError> = InternalBidiBrowser.getBidiContext

/**
 * Sends a typed W3C WebDriver BiDi {@link Bidi.Command} over the underlying
 * {@link BidiClient.BidiClient} reachable from `target` ({@link Page.Page} or
 * {@link Frame.Frame}), mapping protocol or transport failures to
 * {@link BrowserError.BrowserError}.
 *
 * **Details**
 *
 * Preserves the exact parameter requirement and result typing of
 * {@link BidiClient.BidiClient.send}. Fails with
 * {@link BrowserError.UnsupportedError} when run against a non-BiDi backend.
 *
 * **Gotchas**
 *
 * Unlike CDP sessions, WebDriver BiDi commands are dispatched on the root
 * `BidiClient` and are not implicitly scoped to `target`; commands that target
 * a specific browsing context must pass `yield* Firefox.bidiContext(target)`
 * explicitly in their parameters.
 *
 * **Example** (Sending a typed WebDriver BiDi command for a page)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Page } from "kurogo"
 * import { Firefox } from "kurogo/browsers"
 * import { BrowsingContext } from "kurogo/bidi-protocol"
 *
 * const captureBase64 = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   const context = yield* Firefox.bidiContext(page)
 *   const result = yield* Firefox.send(page, BrowsingContext.captureScreenshot, { context })
 *   return result.data
 * })
 * ```
 *
 * @see {@link bidiContext} for reading a page or frame's BiDi browsing context ID
 * @see {@link bidi} for reading the browser's root `BidiClient`
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const send: <Method extends string, Params, Result>(
  target: Page.Page | Frame.Frame,
  command: Bidi.Command<Method, Params, Result>,
  ...args: BidiClient.CommandArgs<Params>
) => Effect.Effect<Result, BrowserError.BrowserError> = InternalBidiBrowser.sendBidiCommand
