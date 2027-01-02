import * as Cause from "effect/Cause"
import * as EffectClock from "effect/Clock"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as ChildProcess from "effect/process/ChildProcess"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import type * as Browser from "../../Browser.ts"
import type * as BrowserContext from "../../BrowserContext.ts"
import * as BrowserError from "../../BrowserError.ts"
import * as CdpBrowser from "../../cdp-protocol/Browser.ts"
import * as Target from "../../cdp-protocol/Target.ts"
import type * as Cdp from "../../cdp/Cdp.ts"
import * as CdpClient from "../../cdp/CdpClient.ts"
import * as CdpDiscovery from "../../cdp/CdpDiscovery.ts"
import * as CdpTransport from "../../cdp/CdpTransport.ts"
import type * as Frame from "../../Frame.ts"
import type * as Page from "../../Page.ts"
import * as InternalDownloads from "../downloads.ts"
import * as InternalDrivers from "../drivers.ts"
import * as InternalEncoding from "../encoding.ts"
import * as InternalErrors from "../errors.ts"
import * as InternalFiles from "../files.ts"
import * as InternalJs from "../js.ts"
import * as InternalLauncher from "../launcher.ts"
import * as InternalLifecycle from "../lifecycle.ts"
import * as InternalProtos from "../protos.ts"
import * as CdpContext from "./context.ts"
import * as CdpErrors from "./errors.ts"
import type * as CdpPage from "./page.ts"

const DEFAULT_CONTEXT_KEY = "__default__"
const MAX_TRACKED_TARGETS = 256
const MAX_PENDING_DOWNLOAD_PROGRESS = 128

interface BufferedDownloadProgress {
  readonly state: "completed" | "canceled"
  readonly filePath?: string | undefined
}

/** @internal */
export const makeBrowser = Effect.fnUntraced(function*(options?: {
  readonly defaultTimeout?: Duration.Input | undefined
  readonly downloadsPath?: string | undefined
  readonly tempDownloadsRoot?: string | undefined
  readonly fs?: FileSystem.FileSystem | undefined
  readonly cleanup?: InternalLifecycle.CleanupRunner | undefined
}): Effect.fn.Return<Browser.Browser, BrowserError.BrowserError, Scope.Scope | CdpClient.CdpClient> {
  const cdp = yield* CdpClient.CdpClient
  const browserScope = yield* Scope.Scope
  const defaultTimeout = options?.defaultTimeout !== undefined
    ? Duration.fromInputUnsafe(options.defaultTimeout)
    : undefined
  const cleanup = options?.cleanup ?? InternalLifecycle.makeCleanupRunner()

  const activeContexts = new Map<string | undefined, CdpContext.ContextHandle>()
  const downloadTracker = InternalDownloads.makeDownloadTracker()
  const downloadDirs = new Map<string, { readonly contextKey: string; readonly dir: string | undefined }>()
  const pendingDownloadGuids = new Set<string>()
  const pendingDownloadProgress = new Map<string, BufferedDownloadProgress>()
  const popupOpeners = new Map<string, string>()
  const destroyedTargets = new Set<string>()

  const recordPopupOpener = (targetId: string, openerId: string): void => {
    InternalJs.setBoundedMap(popupOpeners, targetId, openerId, MAX_TRACKED_TARGETS)
  }

  const recordDestroyedTarget = (targetId: string): void => {
    InternalJs.addBoundedSet(destroyedTargets, targetId, MAX_TRACKED_TARGETS)
  }

  const closeContextDownloads = (contextKey: string): void => {
    for (const [guid, meta] of downloadDirs) {
      if (meta.contextKey === contextKey) {
        downloadDirs.delete(guid)
      }
    }
    downloadTracker.closeContext(contextKey)
  }

  let closed = false
  let defaultBrowserContextId: string | undefined = undefined
  const markClosed = (): void => {
    if (closed) return
    closed = true
    for (const handle of activeContexts.values()) {
      handle.endChannels()
    }
    downloadDirs.clear()
    pendingDownloadGuids.clear()
    pendingDownloadProgress.clear()
    downloadTracker.closeBrowser()
  }
  yield* Scope.addFinalizer(browserScope, Effect.sync(markClosed))

  const ensureOpen: Effect.Effect<void, BrowserError.BrowserError> = Effect.suspend(() =>
    closed
      ? Effect.fail(InternalErrors.fromReason(new BrowserError.ClosedError({ target: "browser" })))
      : Effect.void
  )

  let baseBrowser!: Browser.Browser

  const version: Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError> = ensureOpen.pipe(
    Effect.andThen(cdp.send(CdpBrowser.getVersion).pipe(CdpErrors.mapCdpError)),
    Effect.map((v) => ({
      product: v.product,
      protocolVersion: v.protocolVersion,
      revision: v.revision,
      userAgent: v.userAgent,
      jsVersion: v.jsVersion
    }))
  )

  const contextInfos: Effect.Effect<ReadonlyArray<BrowserContext.ContextInfo>, BrowserError.BrowserError> = ensureOpen
    .pipe(
      Effect.andThen(
        Effect.sync(() =>
          Array.from(activeContexts.values(), (h): BrowserContext.ContextInfo => ({
            id: h.id,
            isDefault: h.isDefault,
            pageCount: h.pageCount()
          }))
        )
      )
    )

  const defaultDownloadDir = options?.downloadsPath ?? options?.tempDownloadsRoot
  if (defaultDownloadDir !== undefined) {
    yield* cdp.send(CdpBrowser.setDownloadBehavior, {
      behavior: "allowAndName",
      downloadPath: defaultDownloadDir,
      eventsEnabled: true
    }).pipe(CdpErrors.mapCdpError)
  }

  const defaultHandle = yield* CdpContext.makeContext({
    rootCdp: cdp,
    getBrowser: () => baseBrowser,
    browserContextId: undefined,
    defaultTimeout,
    downloadDir: defaultDownloadDir,
    scope: browserScope,
    cleanup,
    isBrowserClosed: () => closed,
    isTargetDestroyed: (targetId) => destroyedTargets.has(targetId),
    onClose: () => {
      closeContextDownloads(DEFAULT_CONTEXT_KEY)
    }
  })

  baseBrowser = InternalProtos.makeBrowserView({
    version,
    defaultContext: defaultHandle.context,
    contextInfos,
    cdpClient: cdp,
    createContext: (selfBrowser, config, contextOptions) =>
      InternalLifecycle.isolateScope(
        Effect.gen(function*() {
          yield* ensureOpen
          const ctxScope = yield* Scope.Scope
          const mergedOptions = InternalDrivers.mergeContextOptions(config.defaultContext, contextOptions)
          const acceptDownloads = mergedOptions?.acceptDownloads
          const userDownloadsPath = mergedOptions?.downloadsPath ?? options?.downloadsPath
          const fs = options?.fs
          const tempDownloadsRoot = options?.tempDownloadsRoot

          let contextDownloadDir: string | undefined = undefined
          if (acceptDownloads !== false) {
            if (userDownloadsPath !== undefined) {
              contextDownloadDir = userDownloadsPath
            } else if (fs !== undefined) {
              // Allocate BEFORE acquireRemote so LIFO disposes the browser context before removing the subdir
              contextDownloadDir = yield* fs.makeTempDirectoryScoped({
                directory: tempDownloadsRoot,
                prefix: tempDownloadsRoot !== undefined ? "ctx-" : "kurogo-downloads-"
              }).pipe(
                Effect.mapError((cause) =>
                  InternalErrors.fromReason(
                    new BrowserError.LaunchError({
                      description: "Failed to create temporary context downloads directory",
                      cause
                    })
                  )
                )
              )
            } else if (acceptDownloads === true) {
              return yield* InternalErrors.fromReason(
                new BrowserError.UnsupportedError({
                  feature: "acceptDownloads",
                  description:
                    "Enabling acceptDownloads on a remote CDP connection requires specifying downloadsPath on the context or browser"
                })
              )
            }
          }

          let handle: CdpContext.ContextHandle | undefined = undefined
          const { browserContextId } = yield* InternalLifecycle.acquireRemote({
            ownerScope: browserScope,
            acquire: cdp.send(Target.createBrowserContext, {
              disposeOnDetach: true,
              proxyServer: mergedOptions?.proxy?.server,
              proxyBypassList: mergedOptions?.proxy?.bypass?.join(";")
            }).pipe(CdpErrors.mapCdpError),
            release: ({ browserContextId }) =>
              handle !== undefined
                ? handle.close.pipe(Effect.ignore)
                : cleanup.run(cdp.send(Target.disposeBrowserContext, { browserContextId }))
          })
          cleanup.reset()

          if (acceptDownloads === false) {
            yield* cdp.send(CdpBrowser.setDownloadBehavior, {
              behavior: "deny",
              browserContextId,
              eventsEnabled: false
            }).pipe(CdpErrors.mapCdpError)
          } else if (contextDownloadDir !== undefined) {
            yield* cdp.send(CdpBrowser.setDownloadBehavior, {
              behavior: "allowAndName",
              browserContextId,
              downloadPath: contextDownloadDir,
              eventsEnabled: true
            }).pipe(CdpErrors.mapCdpError)
          }

          handle = yield* CdpContext.makeContext({
            rootCdp: cdp,
            getBrowser: () => selfBrowser,
            browserContextId,
            contextOptions: mergedOptions,
            pageSetups: config.pageSetups,
            defaultTimeout,
            downloadDir: contextDownloadDir,
            scope: ctxScope,
            cleanup,
            isBrowserClosed: () => closed,
            isTargetDestroyed: (targetId) => destroyedTargets.has(targetId),
            onClose: () => {
              activeContexts.delete(browserContextId)
              closeContextDownloads(browserContextId)
            }
          })
          activeContexts.set(browserContextId, handle)
          for (const setup of config.contextSetups) {
            yield* setup(handle.context)
          }
          return handle.context
        })
      )
  })

  activeContexts.set(undefined, defaultHandle)

  const findContextAndPageByFrameId = (
    frameId: string
  ): { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined => {
    for (const ctxHandle of activeContexts.values()) {
      const pageHandle = ctxHandle.findPageByFrameId(frameId)
      if (pageHandle !== undefined) {
        return { ctxHandle, pageHandle }
      }
    }
    return undefined
  }

  const findOpenerInChain = (
    startTargetId: string,
    requireDownloadSubscriber: boolean
  ): { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined => {
    let cur: string | undefined = popupOpeners.get(startTargetId)
    const seen = new Set<string>([startTargetId])
    while (cur !== undefined && !seen.has(cur)) {
      seen.add(cur)
      const match = findContextAndPageByFrameId(cur)
      if (match !== undefined && (!requireDownloadSubscriber || match.pageHandle.hasDownloadSubscribers())) {
        return match
      }
      cur = popupOpeners.get(cur)
    }
    return undefined
  }

  const resolveDownloadOwner = (
    frameId: string
  ): { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined => {
    const direct = findContextAndPageByFrameId(frameId)
    if (direct !== undefined) {
      if (
        popupOpeners.has(direct.pageHandle.id) &&
        !direct.pageHandle.hasDownloadSubscribers()
      ) {
        const url = direct.pageHandle.mainFrameUrl()
        if (url === "" || url === "about:blank") {
          const opener = findOpenerInChain(direct.pageHandle.id, true)
          if (opener !== undefined) return opener
        }
      }
      return direct
    }
    return findOpenerInChain(frameId, false)
  }

  const knownTargetContexts = new Map<string, string | undefined>()
  const MAX_KNOWN_TARGET_CONTEXTS = 512

  const findSoleActivePage = (frameId: string): {
    readonly ctxHandle: CdpContext.ContextHandle
    readonly pageHandle: CdpPage.PageHandle
  } | undefined => {
    const hasRecordedContext = knownTargetContexts.has(frameId)
    const recordedContextId = hasRecordedContext ? knownTargetContexts.get(frameId) : undefined
    let sole: { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle } | undefined =
      undefined
    for (const ctxHandle of activeContexts.values()) {
      for (const pageHandle of ctxHandle.getActivePages()) {
        if (sole !== undefined) return undefined
        sole = { ctxHandle, pageHandle }
      }
    }
    if (sole === undefined || !sole.ctxHandle.acceptDownloads) return undefined
    if (defaultBrowserContextId === undefined && sole.ctxHandle === defaultHandle) {
      const activeCtxId = knownTargetContexts.get(sole.pageHandle.id)
      if (activeCtxId !== undefined) {
        defaultBrowserContextId = activeCtxId
      }
    }
    if (hasRecordedContext) {
      const targetHandle = recordedContextId === undefined || recordedContextId === defaultBrowserContextId
        ? defaultHandle
        : activeContexts.get(recordedContextId)
      if (targetHandle !== sole.ctxHandle) return undefined
    }
    return sole
  }

  const applyDownloadProgress = (
    guid: string,
    state: "completed" | "canceled",
    filePath: string | undefined
  ): void => {
    if (state === "completed") {
      const meta = downloadDirs.get(guid)
      downloadDirs.delete(guid)
      const resolvedPath = filePath !== undefined && filePath.length > 0
        ? filePath
        : meta?.dir !== undefined
        ? InternalFiles.joinPath(meta.dir, guid)
        : undefined
      downloadTracker.complete(guid, resolvedPath)
    } else {
      downloadDirs.delete(guid)
      downloadTracker.cancel(guid)
    }
  }

  const registerDownloadForOwner = (
    ev: CdpBrowser.DownloadWillBeginEvent,
    owner: { readonly ctxHandle: CdpContext.ContextHandle; readonly pageHandle: CdpPage.PageHandle }
  ): void => {
    if (closed || !owner.ctxHandle.acceptDownloads) return
    const browserContextId = owner.ctxHandle.id
    const contextKey = browserContextId ?? DEFAULT_CONTEXT_KEY
    downloadDirs.set(ev.guid, { contextKey, dir: owner.ctxHandle.downloadDir })
    const entry = downloadTracker.begin({
      id: ev.guid,
      contextKey,
      url: ev.url,
      suggestedFilename: ev.suggestedFilename,
      page: owner.pageHandle.page,
      defaultTimeout,
      onCancel: () =>
        ensureOpen.pipe(
          Effect.andThen(
            cdp.send(CdpBrowser.cancelDownload, {
              guid: ev.guid,
              browserContextId
            }).pipe(CdpErrors.mapCdpError)
          )
        )
    })
    owner.pageHandle.notifyDownload(entry.download)
  }

  const resolveDownloadOwnerAsync = (ev: CdpBrowser.DownloadWillBeginEvent): Effect.Effect<void> =>
    Effect.gen(function*() {
      // Allow page session fibers a turn to process already-queued Page.frameAttached / frameDetached events
      yield* Effect.yieldNow
      if (closed) return
      let owner = resolveDownloadOwner(ev.frameId)
      if (owner === undefined) {
        const pages: Array<CdpPage.PageHandle> = []
        for (const ctxHandle of activeContexts.values()) {
          for (const pageHandle of ctxHandle.getActivePages()) {
            pages.push(pageHandle)
          }
        }
        if (pages.length > 0) {
          yield* Effect.forEach(
            pages,
            (pageHandle) => pageHandle.refreshFrameTree,
            { concurrency: "unbounded", discard: true }
          )
          if (closed) return
          owner = resolveDownloadOwner(ev.frameId)
        }
      }
      if (owner === undefined) {
        owner = findSoleActivePage(ev.frameId)
      }
      const buffered = pendingDownloadProgress.get(ev.guid)
      pendingDownloadGuids.delete(ev.guid)
      pendingDownloadProgress.delete(ev.guid)
      if (owner === undefined || closed) return
      registerDownloadForOwner(ev, owner)
      if (buffered !== undefined) {
        applyDownloadProgress(ev.guid, buffered.state, buffered.filePath)
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pendingDownloadGuids.delete(ev.guid)
          pendingDownloadProgress.delete(ev.guid)
        })
      )
    )

  // Single root-session raw event fiber preserving wire order for targets and downloads
  const rootEventStream = yield* cdp.subscribeRaw().pipe(CdpErrors.mapCdpError)
  yield* cdp.send(Target.setDiscoverTargets, { discover: true }).pipe(
    CdpErrors.mapCdpError,
    CdpErrors.ignoreUnsupported
  )

  yield* Stream.runForEach(rootEventStream, (raw) => {
    if (Predicate.isNullish(raw.params)) return Effect.void
    switch (raw.method) {
      case Target.targetCreated.method: {
        const ev = raw.params as unknown as Target.TargetCreatedEvent
        const info = ev.targetInfo
        if (Predicate.isNullish(info) || typeof info.targetId !== "string") return Effect.void
        destroyedTargets.delete(info.targetId)
        if (info.type === "page" || info.type === "iframe") {
          InternalJs.setBoundedMap(
            knownTargetContexts,
            info.targetId,
            info.browserContextId,
            MAX_KNOWN_TARGET_CONTEXTS
          )
        }
        if (
          defaultBrowserContextId === undefined &&
          info.browserContextId !== undefined &&
          defaultHandle.findPageByFrameId(info.targetId) !== undefined
        ) {
          defaultBrowserContextId = info.browserContextId
        }
        if (info.type !== "page" || info.openerId === undefined) return Effect.void
        let ctxHandle = info.browserContextId !== undefined
          ? activeContexts.get(info.browserContextId)
          : defaultHandle
        if (
          ctxHandle === undefined &&
          info.browserContextId !== undefined &&
          (info.browserContextId === defaultBrowserContextId ||
            defaultHandle.findPageByFrameId(info.openerId) !== undefined ||
            (info.openerFrameId !== undefined && defaultHandle.findPageByFrameId(info.openerFrameId) !== undefined))
        ) {
          defaultBrowserContextId = info.browserContextId
          ctxHandle = defaultHandle
        }
        if (ctxHandle === undefined) return Effect.void
        recordPopupOpener(info.targetId, info.openerId)
        return ctxHandle.attachPopupTarget(info.targetId, info.openerId, info.openerFrameId).pipe(
          Effect.forkIn(browserScope),
          Effect.asVoid
        )
      }
      case Target.targetDestroyed.method: {
        const ev = raw.params as unknown as Target.TargetDestroyedEvent
        if (typeof ev.targetId !== "string") return Effect.void
        recordDestroyedTarget(ev.targetId)
        return Effect.forEach(
          Array.from(activeContexts.values()),
          (ctxHandle) => ctxHandle.onTargetDestroyed(ev.targetId),
          { discard: true }
        )
      }
      case CdpBrowser.downloadWillBegin.method: {
        const ev = raw.params as unknown as CdpBrowser.DownloadWillBeginEvent
        if (typeof ev.guid !== "string" || typeof ev.frameId !== "string") return Effect.void
        const owner = resolveDownloadOwner(ev.frameId)
        if (owner !== undefined) {
          registerDownloadForOwner(ev, owner)
          return Effect.void
        }
        if (pendingDownloadGuids.has(ev.guid)) return Effect.void
        const evicted = InternalJs.addBoundedSet(pendingDownloadGuids, ev.guid, MAX_PENDING_DOWNLOAD_PROGRESS)
        if (evicted !== undefined) {
          pendingDownloadProgress.delete(evicted)
        }
        return resolveDownloadOwnerAsync(ev).pipe(
          Effect.forkIn(browserScope),
          Effect.asVoid
        )
      }
      case CdpBrowser.downloadProgress.method: {
        const ev = raw.params as unknown as CdpBrowser.DownloadProgressEvent
        if (typeof ev.guid !== "string") return Effect.void
        if (ev.state === "completed" || ev.state === "canceled") {
          if (pendingDownloadGuids.has(ev.guid)) {
            pendingDownloadProgress.set(ev.guid, { state: ev.state, filePath: ev.filePath })
            return Effect.void
          }
          applyDownloadProgress(ev.guid, ev.state, ev.filePath)
        }
        return Effect.void
      }
      default:
        return Effect.void
    }
  }).pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Effect.void : Effect.sync(markClosed)
    ),
    Effect.ignore,
    Effect.forkIn(browserScope)
  )

  return baseBrowser
})

/** @internal */
export interface CdpConnectOptions {
  readonly cdpTimeout?: Duration.Input | undefined
  readonly defaultTimeout?: Duration.Input | undefined
  readonly downloadsPath?: string | undefined
  readonly openTimeout?: Duration.Input | undefined
  readonly headers?: Page.HeadersInput | undefined
  readonly highWaterMark?: number | undefined
  readonly protocols?: string | Array<string> | undefined
}

/** @internal */
export const connectCdpWebSocket = (
  url: string | Effect.Effect<string>,
  options?: CdpConnectOptions | undefined
): Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const transport = yield* CdpTransport.makeWebSocket(url, {
      openTimeout: options?.openTimeout,
      protocols: options?.protocols,
      headers: InternalEncoding.headerRecordFromInput(options?.headers),
      highWaterMark: options?.highWaterMark
    }).pipe(CdpErrors.mapCdpError)
    const client = yield* CdpClient.make({ timeout: options?.cdpTimeout }).pipe(
      Effect.provideService(CdpTransport.CdpTransport, transport)
    )
    return yield* makeBrowser({
      defaultTimeout: options?.defaultTimeout,
      downloadsPath: options?.downloadsPath
    }).pipe(Effect.provideService(CdpClient.CdpClient, client))
  })

/** @internal */
export const connectCdp = (
  endpoint: string | Effect.Effect<string>,
  options?: (CdpConnectOptions & { readonly operation?: string | undefined }) | undefined
): Effect.Effect<
  Browser.Browser,
  BrowserError.BrowserError,
  Scope.Scope | HttpClient.HttpClient | Socket.WebSocketConstructor
> =>
  Effect.gen(function*() {
    const resolvedEndpoint = typeof endpoint === "string" ? endpoint : yield* endpoint
    if (/^wss?:\/\//i.test(resolvedEndpoint)) {
      return yield* connectCdpWebSocket(resolvedEndpoint, options)
    }

    const discoveryHeaders = InternalEncoding.headerRecordFromInput(options?.headers)
    let discovery = CdpDiscovery.getVersion(resolvedEndpoint).pipe(CdpErrors.mapCdpError)
    if (discoveryHeaders !== undefined && Object.keys(discoveryHeaders).length > 0) {
      discovery = Effect.updateService(
        discovery,
        HttpClient.HttpClient,
        HttpClient.mapRequest(HttpClientRequest.setHeaders(discoveryHeaders))
      )
    }
    const openTimeout = options?.openTimeout !== undefined ? Duration.fromInputUnsafe(options.openTimeout) : undefined
    const bounded = openTimeout !== undefined && !Duration.equals(openTimeout, Duration.infinity)
    let startMs = 0
    if (bounded) {
      startMs = yield* EffectClock.currentTimeMillis
      const formatted = Duration.format(openTimeout)
      discovery = discovery.pipe(
        Effect.timeoutOrElse({
          duration: openTimeout,
          orElse: () =>
            Effect.fail(
              InternalErrors.fromReason(
                new BrowserError.TimeoutError({
                  operation: options?.operation ?? "connect",
                  duration: formatted,
                  description: `Timed out discovering CDP endpoint ${resolvedEndpoint} after ${formatted}`
                })
              )
            )
        })
      )
    }
    const info = yield* discovery
    if (info.webSocketDebuggerUrl === undefined) {
      return yield* InternalErrors.fromReason(
        new BrowserError.LaunchError({
          description: `CDP endpoint ${resolvedEndpoint} did not return a webSocketDebuggerUrl`
        })
      )
    }
    const wsOptions = bounded
      ? {
        ...options,
        openTimeout: Duration.subtract(
          openTimeout,
          Duration.millis(Math.max(0, (yield* EffectClock.currentTimeMillis) - startMs))
        )
      }
      : options
    return yield* connectCdpWebSocket(info.webSocketDebuggerUrl, wsOptions)
  })

/** @internal */
export interface LaunchedCdpPipeProcess {
  readonly cdp: CdpClient.CdpClient
  readonly cleanup: InternalLifecycle.CleanupRunner
  readonly executablePath: string
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  readonly stderrFiber: Fiber.Fiber<void, never>
  readonly getStderrTail: () => string
}

/** @internal */
export const launchCdpPipeProcess: (options: {
  readonly browserName: string
  readonly executablePath: string
  readonly argv: ReadonlyArray<string>
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cdpTimeout?: Duration.Input | undefined
  readonly forceKillAfter?: Duration.Input | undefined
  readonly maxMessageBytes?: number | undefined
}) => Effect.Effect<
  LaunchedCdpPipeProcess,
  BrowserError.BrowserError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fnUntraced(function*(options: {
  readonly browserName: string
  readonly executablePath: string
  readonly argv: ReadonlyArray<string>
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined
  readonly cdpTimeout?: Duration.Input | undefined
  readonly forceKillAfter?: Duration.Input | undefined
  readonly maxMessageBytes?: number | undefined
}) {
  const resolvedForceKill = InternalLauncher.resolveForceKillAfter(options.forceKillAfter)
  const command = ChildProcess.make(options.executablePath, options.argv, {
    cwd: options.cwd,
    env: options.env,
    extendEnv: true,
    killSignal: "SIGTERM",
    forceKillAfter: resolvedForceKill,
    additionalFds: {
      fd3: { type: "input" },
      fd4: { type: "output" }
    }
  })

  const handle = yield* command.pipe(
    Effect.mapError((cause) =>
      InternalErrors.fromReason(
        new BrowserError.LaunchError({
          executablePath: options.executablePath,
          description: `Failed to spawn ${options.browserName} process`,
          cause
        })
      )
    )
  )

  const stderrLines: Array<string> = []
  let stderrLen = 0
  const stderrFiber = yield* handle.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.catch(() => Stream.empty),
    Stream.runForEach((line) =>
      Effect.sync(() => {
        const trimmed = line.trim()
        if (trimmed.length === 0) return
        stderrLines.push(trimmed)
        stderrLen += trimmed.length + 1
        while (stderrLen > 2048 && stderrLines.length > 1) {
          stderrLen -= stderrLines.shift()!.length + 1
        }
      })
    ),
    Effect.forkScoped
  )

  const transport = yield* CdpTransport.makeChildProcess(handle, {
    maxMessageBytes: options.maxMessageBytes
  })

  const cdp = yield* CdpClient.make({ timeout: options.cdpTimeout }).pipe(
    Effect.provideService(CdpTransport.CdpTransport, transport)
  )
  const cleanup = InternalLifecycle.makeCleanupRunner(InternalLifecycle.resolveCleanupTimeout(resolvedForceKill))

  // Send Browser.close before tearing down the pipe/child process so Chromium
  // exits cleanly in ~15ms (especially after downloads, where headless Chrome
  // otherwise ignores SIGTERM until forceKillAfter SIGKILL).
  const closeGraceMs = resolvedForceKill === undefined
    ? 250
    : Math.min(250, Math.max(0, Duration.toMillis(Duration.fromInputUnsafe(resolvedForceKill))))
  yield* Effect.addFinalizer(() =>
    Effect.gen(function*() {
      if (cleanup.isTimedOut()) return
      const running = yield* handle.isRunning.pipe(Effect.catch(() => Effect.succeed(false)))
      if (!running) return
      if (closeGraceMs === 0) {
        yield* cdp.send(CdpBrowser.close).pipe(Effect.ignore)
        return
      }
      yield* Effect.raceFirst(
        cdp.send(CdpBrowser.close).pipe(
          Effect.ignore,
          Effect.andThen(handle.exitCode.pipe(Effect.ignore))
        ),
        Effect.sleep(Duration.millis(closeGraceMs))
      )
    })
  )

  return {
    cdp,
    cleanup,
    executablePath: options.executablePath,
    handle,
    stderrFiber,
    getStderrTail: (): string => stderrLines.join("\n").slice(-2048).trim()
  }
})

/** @internal */
export const enrichEarlyCdpExit =
  (launched: LaunchedCdpPipeProcess, browserName: string) =>
  <A, R>(effect: Effect.Effect<A, BrowserError.BrowserError, R>): Effect.Effect<A, BrowserError.BrowserError, R> =>
    effect.pipe(
      Effect.catch((error) => {
        if (error.reason._tag !== "TransportError" && error.reason._tag !== "ClosedError") {
          return Effect.fail(error)
        }
        return Effect.gen(function*() {
          const running = yield* launched.handle.isRunning.pipe(Effect.orElseSucceed(() => true))
          if (running) return yield* Effect.fail(error)
          yield* Fiber.await(launched.stderrFiber).pipe(Effect.timeoutOption("250 millis"))
          const exitCode = yield* launched.handle.exitCode.pipe(
            Effect.timeoutOption("1 second"),
            Effect.orElseSucceed(() => Option.none()),
            Effect.map(Option.getOrUndefined)
          )
          const stderr = launched.getStderrTail()
          return yield* Effect.fail(
            InternalErrors.fromReason(
              new BrowserError.LaunchError({
                executablePath: launched.executablePath,
                exitCode: exitCode !== undefined ? Number(exitCode) : undefined,
                stderr: stderr.length > 0 ? stderr : undefined,
                description: InternalLauncher.formatStartupErrorDescription(
                  `${browserName} exited before completing startup`,
                  stderr
                ),
                cause: error
              })
            )
          )
        })
      })
    )

const resolveCdpFrame = (target: Page.Page | Frame.Frame): Frame.Frame =>
  "context" in target ? target.mainFrame : target

/** @internal */
export const getCdpClient = (
  browser: Browser.Browser
): Effect.Effect<CdpClient.CdpClient, BrowserError.BrowserError> => {
  const client = InternalDrivers.getBrowserDriverOption(browser)?.cdpClient
  return client !== undefined
    ? Effect.succeed(client)
    : Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "cdp",
          description: "CDP client is not available on this browser backend"
        })
      )
    )
}

/** @internal */
export const getCdpSession = (
  target: Page.Page | Frame.Frame
): Effect.Effect<CdpClient.CdpSession, BrowserError.BrowserError> => {
  const session = InternalDrivers.getFrameDriverOption(resolveCdpFrame(target))?.cdpSession
  return session !== undefined
    ? Effect.succeed(session)
    : Effect.fail(
      InternalErrors.fromReason(
        new BrowserError.UnsupportedError({
          feature: "cdpSession",
          description: "CDP session is not available on this browser backend"
        })
      )
    )
}

/** @internal */
export const sendCdpCommand = <Method extends string, Params, Result>(
  target: Page.Page | Frame.Frame,
  command: Cdp.Command<Method, Params, Result>,
  ...args: CdpClient.CommandArgs<Params>
): Effect.Effect<Result, BrowserError.BrowserError> =>
  Effect.flatMap(getCdpSession(target), (session) => session.send(command, ...args).pipe(CdpErrors.mapCdpError))
