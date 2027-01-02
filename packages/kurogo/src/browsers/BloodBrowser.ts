/**
 * Blood Browser / Chrome DevTools Protocol (CDP) browser launcher, remote
 * connection layers, pool layer, and raw CDP escape hatches.
 *
 * Launches local `blood-browser` processes using `--remote-debugging-pipe`
 * over file descriptors `3` and `4` (avoiding open TCP ports and
 * `Socket.WebSocketConstructor` requirements), connects to remote
 * `blood-browser serve --cdp` HTTP `/json/version` discovery or WebSocket
 * endpoints (including bearer token authentication), and exposes explicit
 * handle escape hatches for `CdpClient`, `CdpSession`, and command sending via
 * {@link cdp}, {@link cdpSession}, and {@link send}. To connect to a
 * `blood-browser serve --webdriver` server over W3C WebDriver BiDi instead,
 * pass its endpoint to `Firefox.connect` or `Firefox.layerConnect`.
 *
 * @stability experimental
 * @since 0.4.0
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
import * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import * as CdpBrowser from "../cdp-protocol/Browser.ts"
import type * as Cdp from "../cdp/Cdp.ts"
import * as CdpClient from "../cdp/CdpClient.ts"
import type * as Frame from "../Frame.ts"
import * as InternalCdpBrowser from "../internal/cdp/browser.ts"
import * as InternalCdpErrors from "../internal/cdp/errors.ts"
import * as InternalEncoding from "../internal/encoding.ts"
import * as InternalErrors from "../internal/errors.ts"
import * as InternalFiles from "../internal/files.ts"
import * as InternalLauncher from "../internal/launcher.ts"
import type * as Page from "../Page.ts"

/**
 * Options shared by {@link launch}, {@link layerLaunch}, {@link layerPool},
 * {@link launchCdp}, and {@link layerLaunchCdp}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface LaunchOptions {
  /** Path to the `blood-browser` executable. Auto-discovered via environment variables, standard install locations, `PATH`, and local `node_modules` when omitted. */
  readonly executablePath?: string | undefined
  /** Start a fresh page process for every independent page instead of sequentially reusing automation workers (`--process-per-page`). Defaults to `false`. */
  readonly processPerPage?: boolean | undefined
  /** Extra CLI flags appended to the `blood-browser` process (such as `--window-size=1280,800`, `--user-agent=...`, `--lang=...`, `--proxy-server=...`, `--ignore-certificate-errors`, `--site-per-process`, or `--host-resolver-rules=...`). */
  readonly args?: ReadonlyArray<string> | undefined
  /** Custom data directory passed via `--user-data-dir=<dir>` (holds `DevToolsActivePort` and the default context's persistent cookies and `localStorage`). When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly userDataDir?: string | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are not deleted when the browser closes. When omitted, a temporary directory is created and deleted when the scope closes. */
  readonly downloadsPath?: string | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cwd?: string | undefined
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  /** Grace period after sending `SIGTERM` before escalating to `SIGKILL` when closing the Blood Browser process. Defaults to `"2 seconds"`; pass `Duration.infinity` to disable `SIGKILL` escalation. */
  readonly forceKillAfter?: Duration.Input | undefined
  readonly maxMessageBytes?: number | undefined
}

/**
 * Options shared by {@link connect}, {@link layerConnect},
 * {@link makeWebSocket}, and {@link layerWebSocket}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.0
 */
export interface ConnectOptions {
  /** Bearer token sent as `Authorization: Bearer <token>` on discovery and WebSocket upgrade requests (for servers started with `--token` or `BLOOD_BROWSER_TOKEN`). Requires a `Socket.WebSocketConstructor` that supports handshake headers (such as `NodeSocket.layerWebSocketConstructor` from `@effect/platform-node`). Ignored when `headers` already specifies an `Authorization` header. */
  readonly token?: string | Redacted.Redacted<string> | undefined
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  /** Existing absolute directory path on the remote browser host where downloaded files are saved. User-supplied directories are not deleted when the browser closes. */
  readonly downloadsPath?: string | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly highWaterMark?: number | undefined
  readonly protocols?: string | Array<string> | undefined
}

const ENV_EXECUTABLE_KEYS = ["BLOOD_BROWSER_PATH", "BLOOD_BROWSER_BINARY", "BLOOD_BROWSER_BIN"] as const

const FIXED_CANDIDATES: ReadonlyArray<string> = [
  "/usr/local/bin/blood-browser",
  "/opt/homebrew/bin/blood-browser",
  "/usr/bin/blood-browser"
]

const NPM_WRAPPER_ENV_KEYS = ["npm_config_user_agent", "npm_lifecycle_event", "npm_execpath"] as const

const joinPaths = (...segments: ReadonlyArray<string>): string => segments.reduce(InternalFiles.joinPath)

const fileUrlToDir = (url: string): string | undefined => {
  if (!url.startsWith("file://")) return undefined
  try {
    let pathname = decodeURIComponent(new URL(url).pathname)
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1)
    return InternalFiles.getParentDirectory(pathname)
  } catch {
    return undefined
  }
}

const getPlatformPackageSpec = (win: boolean): { readonly pkg: string; readonly bin: string } | undefined => {
  const proc = (globalThis as {
    readonly process?: { readonly platform?: string; readonly arch?: string }
  }).process
  const platform = proc?.platform ?? (win ? "win32" : undefined)
  const arch = proc?.arch ?? (win ? "x64" : undefined)
  if (platform === undefined || arch === undefined) return undefined
  const key = `${platform}-${arch}`
  switch (key) {
    case "linux-x64":
    case "linux-arm64":
    case "darwin-arm64":
      return { pkg: `blood-browser-${key}`, bin: "blood-browser" }
    case "win32-x64":
      return { pkg: "blood-browser-win32-x64", bin: "blood-browser.exe" }
    default:
      return undefined
  }
}

const collectNodeModulesCandidates = (
  fs: FileSystem.FileSystem,
  startDir: string
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function*() {
    const out: Array<string> = []
    const win = InternalLauncher.isWindowsPath(startDir)
    const spec = getPlatformPackageSpec(win)
    for (let cur: string | undefined = startDir, depth = 0; cur !== undefined && depth < 16; depth++) {
      if (spec !== undefined) {
        out.push(joinPaths(cur, "node_modules", "@context-dot-dev", spec.pkg, "bin", spec.bin))
        const mainPkgLink = joinPaths(cur, "node_modules", "@context-dot-dev", "blood-browser")
        const mainPkgReal = yield* fs.realPath(mainPkgLink).pipe(Effect.orElseSucceed(() => undefined))
        if (mainPkgReal !== undefined) {
          const scopeDir = InternalFiles.getParentDirectory(mainPkgReal)
          if (scopeDir !== undefined && scopeDir !== mainPkgReal) {
            out.push(joinPaths(scopeDir, spec.pkg, "bin", spec.bin))
          }
          out.push(joinPaths(mainPkgReal, "node_modules", "@context-dot-dev", spec.pkg, "bin", spec.bin))
        }
      }
      if (!win) {
        out.push(joinPaths(cur, "node_modules", ".bin", "blood-browser"))
      }
      const parent = InternalFiles.getParentDirectory(cur)
      if (parent === cur) break
      cur = parent
    }
    return out
  })

const buildLaunchArgs = (userDataDir: string, options?: LaunchOptions | undefined): Array<string> => {
  const args: Array<string> = []
  const userArgs = options?.args

  if (
    userArgs === undefined ||
    (!userArgs.includes("--no-startup-window") && !userArgs.includes("--no-first-page"))
  ) {
    args.push("--no-startup-window")
  }

  args.push(`--user-data-dir=${userDataDir}`)
  args.push("--remote-debugging-pipe")

  if (
    options?.processPerPage === true &&
    (userArgs === undefined || !userArgs.includes("--process-per-page"))
  ) {
    args.push("--process-per-page")
  }

  if (userArgs !== undefined) {
    for (const flag of userArgs) {
      args.push(flag)
    }
  }

  return args
}

const buildChildEnv = (
  env: LaunchOptions["env"]
): Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> => {
  const childEnv: Record<string, string | Redacted.Redacted<string> | undefined> = { ...env }
  // Ensure the npm launcher wrapper (`@context-dot-dev/blood-browser/launcher.cjs`) takes its
  // `process.execve` fast path instead of spawning with `stdio: "inherit"`, which would drop
  // `--remote-debugging-pipe` file descriptors 3 and 4 when invoked under npm/pnpm scripts.
  for (const key of NPM_WRAPPER_ENV_KEYS) {
    if (env === undefined || !(key in env)) {
      childEnv[key] = undefined
    }
  }
  return childEnv
}

const withTokenHeader = (
  options: ConnectOptions | undefined
): InternalCdpBrowser.CdpConnectOptions | undefined => {
  if (options === undefined || options.token === undefined) return options
  const token = InternalEncoding.revealSecret(options.token)
  if (token.length === 0) return options
  const existing = options.headers !== undefined ? InternalEncoding.headerEntriesFromInput(options.headers) : []
  if (existing.some(([key]) => key === "authorization")) {
    return options
  }
  return {
    ...options,
    headers: [...existing, ["authorization", `Bearer ${token}`] as const]
  }
}

/**
 * Resolves a local Blood Browser executable path from `options`, configuration
 * variables (`BLOOD_BROWSER_PATH`, `BLOOD_BROWSER_BINARY`, `BLOOD_BROWSER_BIN`,
 * `BLOOD_BROWSER_INSTALL_DIR`), standard install directories (`PREFIX`,
 * `XDG_BIN_HOME`, `~/.local/bin`), `PATH`, local `node_modules` binaries
 * (`@context-dot-dev/blood-browser`), and common OS locations read via the
 * ambient `ConfigProvider`.
 *
 * @stability experimental
 * @category discovery
 * @since 0.4.0
 */
export const resolveExecutable = (options?: {
  readonly executablePath?: string | undefined
}): Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem

    if (options?.executablePath !== undefined) {
      const status = yield* InternalLauncher.checkExecutable(fs, options.executablePath)
      if (status !== "ok") {
        return yield* InternalErrors.fromReason(
          new BrowserError.LaunchError({
            executablePath: options.executablePath,
            description: status === "missing"
              ? "Configured BloodBrowser executable path does not exist"
              : "Configured BloodBrowser executable path is not an executable file"
          })
        )
      }
      return options.executablePath
    }

    const candidates = new Set<string>()
    for (const key of ENV_EXECUTABLE_KEYS) {
      const value = yield* InternalLauncher.readConfigString(key)
      if (value !== undefined) candidates.add(value)
    }

    const installDir = yield* InternalLauncher.readConfigString("BLOOD_BROWSER_INSTALL_DIR")
    if (installDir !== undefined) {
      candidates.add(joinPaths(installDir, "blood-browser"))
      candidates.add(joinPaths(installDir, "blood-browser.exe"))
    }
    const prefix = yield* InternalLauncher.readConfigString("PREFIX")
    if (prefix !== undefined) candidates.add(joinPaths(prefix, "bin", "blood-browser"))
    const xdgBinHome = yield* InternalLauncher.readConfigString("XDG_BIN_HOME")
    if (xdgBinHome !== undefined) candidates.add(joinPaths(xdgBinHome, "blood-browser"))
    const home = yield* InternalLauncher.readConfigString("HOME")
    if (home !== undefined) {
      candidates.add(joinPaths(home, ".local", "bin", "blood-browser"))
    }

    for (const candidate of yield* InternalLauncher.collectPathCandidates(["blood-browser"])) {
      candidates.add(candidate)
    }

    const cwd = yield* fs.realPath(".").pipe(Effect.orElseSucceed(() => undefined))
    if (cwd !== undefined && (cwd.startsWith("/") || InternalLauncher.isWindowsPath(cwd))) {
      for (const candidate of yield* collectNodeModulesCandidates(fs, cwd)) {
        candidates.add(candidate)
      }
    }
    const moduleDir = fileUrlToDir(import.meta.url)
    if (moduleDir !== undefined) {
      for (const candidate of yield* collectNodeModulesCandidates(fs, moduleDir)) {
        candidates.add(candidate)
      }
    }
    for (const candidate of FIXED_CANDIDATES) candidates.add(candidate)

    for (const candidate of candidates) {
      if ((yield* InternalLauncher.checkExecutable(fs, candidate)) === "ok") {
        return candidate
      }
    }

    return yield* InternalErrors.fromReason(
      new BrowserError.LaunchError({
        description: InternalLauncher.formatMissingExecutableDescription({
          browserName: "BloodBrowser",
          defaultEnvKey: "BLOOD_BROWSER_PATH",
          envKeys: [...ENV_EXECUTABLE_KEYS, "BLOOD_BROWSER_INSTALL_DIR"],
          paths: candidates
        })
      })
    )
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
 * @since 0.4.0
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
 * @see {@link fromCdp} for the scoped `Effect` variant
 *
 * @stability experimental
 * @category layers
 * @since 0.4.0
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
 * Creates a scoped {@link Browser.Browser} connected directly to a Blood
 * Browser CDP WebSocket URL (`ws://` or `wss://`).
 *
 * @see {@link layerWebSocket} for the `Layer` variant
 * @see {@link connect} for connecting via HTTP `/json/version` discovery or WebSocket
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const makeWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  InternalCdpBrowser.connectCdpWebSocket(url, withTokenHeader(options))

/**
 * Layer that connects a {@link Browser.Browser} directly to a Blood Browser
 * CDP WebSocket URL (`ws://` or `wss://`).
 *
 * @see {@link makeWebSocket} for the scoped `Effect` variant
 * @see {@link layerConnect} for connecting via HTTP `/json/version` discovery or WebSocket
 *
 * @stability experimental
 * @category layers
 * @since 0.4.0
 */
export const layerWebSocket = (
  url: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, makeWebSocket(url, options))

/**
 * Creates a scoped {@link Browser.Browser} connected to a running
 * `blood-browser serve --cdp` HTTP discovery endpoint (resolved via
 * `CdpDiscovery.getVersion`) or a direct WebSocket URL (`ws://` or `wss://`).
 *
 * @see {@link layerConnect} for the `Layer` variant
 * @see {@link makeWebSocket} to connect directly to a WebSocket URL without requiring `HttpClient`
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const connect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
> => InternalCdpBrowser.connectCdp(endpoint, { ...withTokenHeader(options), operation: "BloodBrowser.connect" })

/**
 * Layer that connects a {@link Browser.Browser} to a running
 * `blood-browser serve --cdp` HTTP discovery endpoint or direct WebSocket URL.
 *
 * **Example** (Connecting to an authenticated Blood Browser CDP server)
 *
 * ```ts
 * import { NodeHttpClient, NodeSocket } from "@effect/platform-node"
 * import { Effect, Layer, Redacted } from "effect"
 * import { Browser } from "kurogo"
 * import { BloodBrowser } from "kurogo/browsers"
 *
 * const RemoteBrowser = BloodBrowser.layerConnect("http://127.0.0.1:9222", {
 *   token: Redacted.make("secret")
 * }).pipe(
 *   Layer.provide(Layer.mergeAll(NodeHttpClient.layerUndici, NodeSocket.layerWebSocketConstructor))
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
 * @since 0.4.0
 */
export const layerConnect = (
  endpoint: string | Effect.Effect<string>,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, BrowserError.BrowserError, HttpClient.HttpClient | Socket.WebSocketConstructor> =>
  Layer.effect(Browser.Browser, connect(endpoint, options))

const launchBloodBrowserProcess = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const fs = yield* FileSystem.FileSystem
  const executablePath = yield* resolveExecutable({
    executablePath: options?.executablePath
  })

  const userDataDir = options?.userDataDir !== undefined
    ? options.userDataDir
    : yield* InternalLauncher.makeTempDirScoped(fs, {
      prefix: "kurogo-blood-browser-",
      executablePath,
      description: "Failed to create temporary BloodBrowser user-data-dir"
    })

  return yield* InternalCdpBrowser.launchCdpPipeProcess({
    browserName: "BloodBrowser",
    executablePath,
    argv: buildLaunchArgs(userDataDir, options),
    cwd: options?.cwd,
    env: buildChildEnv(options?.env),
    cdpTimeout: options?.cdpTimeout,
    forceKillAfter: options?.forceKillAfter,
    maxMessageBytes: options?.maxMessageBytes
  })
})

/**
 * Launches a scoped Blood Browser process over `--remote-debugging-pipe` and
 * returns a connected {@link CdpClient.CdpClient}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
 */
export const launchCdp: (
  options?: LaunchOptions | undefined
) => Effect.Effect<
  CdpClient.CdpClient,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = Effect.fnUntraced(function*(options?: LaunchOptions | undefined) {
  const launched = yield* launchBloodBrowserProcess(options)
  yield* launched.cdp.send(CdpBrowser.getVersion).pipe(
    InternalCdpErrors.mapCdpError,
    InternalCdpBrowser.enrichEarlyCdpExit(launched, "BloodBrowser")
  )
  return launched.cdp
})

/**
 * Layer that launches Blood Browser over `--remote-debugging-pipe` and
 * provides {@link CdpClient.CdpClient}.
 *
 * @stability experimental
 * @category layers
 * @since 0.4.0
 */
export const layerLaunchCdp = (
  options?: LaunchOptions | undefined
): Layer.Layer<
  CdpClient.CdpClient,
  BrowserError.BrowserError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => Layer.effect(CdpClient.CdpClient, launchCdp(options))

/**
 * Launches a scoped Blood Browser process over `--remote-debugging-pipe` and
 * returns a high-level {@link Browser.Browser}.
 *
 * @stability experimental
 * @category constructors
 * @since 0.4.0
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
      prefix: "kurogo-blood-browser-downloads-",
      executablePath: options?.executablePath,
      description: "Failed to create temporary BloodBrowser downloads directory"
    })
    : undefined
  const launched = yield* launchBloodBrowserProcess(options)
  return yield* InternalCdpBrowser.makeBrowser({
    defaultTimeout: options?.defaultTimeout,
    downloadsPath: options?.downloadsPath,
    tempDownloadsRoot,
    fs,
    cleanup: launched.cleanup
  }).pipe(
    Effect.provideService(CdpClient.CdpClient, launched.cdp),
    InternalCdpBrowser.enrichEarlyCdpExit(launched, "BloodBrowser")
  )
})

/**
 * Layer that launches Blood Browser over `--remote-debugging-pipe` and
 * provides {@link Browser.Browser}.
 *
 * **Example** (Launching local Blood Browser and reading a page title)
 *
 * ```ts
 * import { NodeServices } from "@effect/platform-node"
 * import { Effect, Layer } from "effect"
 * import { Browser } from "kurogo"
 * import { BloodBrowser } from "kurogo/browsers"
 *
 * const BrowserLayer = BloodBrowser.layerLaunch().pipe(Layer.provide(NodeServices.layer))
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
 * @since 0.4.0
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
 * Blood Browser processes over `--remote-debugging-pipe`.
 *
 * **Gotchas**
 *
 * Setting a shared `userDataDir` is only safe when `max` is `1`. Omit
 * `userDataDir` to allocate an isolated temporary directory for each pooled
 * browser.
 *
 * @see {@link layerLaunch} for a single unpooled {@link Browser.Browser} layer
 *
 * @stability experimental
 * @category layers
 * @since 0.4.0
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
 * @since 0.4.0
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
 * @since 0.4.0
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
 * Works with both standard CDP commands from `kurogo/cdp-protocol` and custom
 * Blood Browser extensions defined with `Cdp.command` (such as
 * `Blood.checkpoint` and `Blood.restore`). Fails with
 * {@link BrowserError.UnsupportedError} when called against a non-CDP browser
 * backend.
 *
 * **Example** (Sending a typed CDP command to a Blood Browser page)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Page } from "kurogo"
 * import { BloodBrowser } from "kurogo/browsers"
 * import { Cdp } from "kurogo/cdp"
 *
 * const checkpoint = Cdp.command("Blood.checkpoint")
 * const restore = Cdp.command("Blood.restore")
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* BloodBrowser.send(page, checkpoint)
 *   yield* BloodBrowser.send(page, restore)
 * })
 * ```
 *
 * @see {@link cdpSession} for accessing the raw `CdpSession` directly
 * @see {@link cdp} for accessing the root `CdpClient`
 *
 * @stability experimental
 * @category utils
 * @since 0.4.0
 */
export const send: <Method extends string, Params, Result>(
  target: Page.Page | Frame.Frame,
  command: Cdp.Command<Method, Params, Result>,
  ...args: CdpClient.CommandArgs<Params>
) => Effect.Effect<Result, BrowserError.BrowserError> = InternalCdpBrowser.sendCdpCommand
