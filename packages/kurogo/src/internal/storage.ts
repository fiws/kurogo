import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as TxRef from "effect/TxRef"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalLifecycle from "./lifecycle.ts"

const STORAGE_RPC_CONCURRENCY = 8

const isFatalStorageError = (error: BrowserError.BrowserError): boolean =>
  error.reason._tag === "TransportError" ||
  (error.reason._tag === "ClosedError" &&
    (error.reason.target === "browser" || error.reason.target === "context"))

const fallbackOnNonFatal =
  <A>(fallback: A) =>
  <B, R>(self: Effect.Effect<B, BrowserError.BrowserError, R>): Effect.Effect<A | B, BrowserError.BrowserError, R> =>
    Effect.catch(self, (error) => isFatalStorageError(error) ? Effect.fail(error) : Effect.succeed(fallback))

const originFromUrl = (url: string): string | undefined => {
  try {
    const origin = new URL(url).origin
    return origin.length > 0 && origin !== "null" ? origin : undefined
  } catch {
    return undefined
  }
}

const readOriginLocalStorage = (): {
  readonly origin: string
  readonly localStorage: ReadonlyArray<{ readonly name: string; readonly value: string }>
} | null => {
  try {
    const origin = window.location.origin
    if (!origin || origin === "null") return null
    const entries: Array<{ readonly name: string; readonly value: string }> = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const name = window.localStorage.key(i)
      if (name !== null) {
        entries.push({ name, value: window.localStorage.getItem(name) ?? "" })
      }
    }
    return { origin, localStorage: entries }
  } catch {
    return null
  }
}

const writeOriginLocalStorage = (
  targetOrigin: string,
  entries: ReadonlyArray<{ readonly name: string; readonly value: string }>
): boolean => {
  try {
    if (window.location.origin !== targetOrigin) return false
    for (const entry of entries) {
      window.localStorage.setItem(entry.name, entry.value)
    }
    return true
  } catch {
    // Ignore opaque, sandboxed, or storage-restricted origins
    return false
  }
}

const writePendingOriginsLocalStorage = (
  entriesByOrigin: Readonly<Record<string, ReadonlyArray<{ readonly name: string; readonly value: string }>>>
): void => {
  try {
    const origin = window.location.origin
    if (!origin || origin === "null") return
    if (!Object.prototype.hasOwnProperty.call(entriesByOrigin, origin)) return
    const entries = entriesByOrigin[origin]
    if (!entries) return
    for (const entry of entries) {
      window.localStorage.setItem(entry.name, entry.value)
    }
  } catch {
    // Ignore opaque, sandboxed, or storage-restricted origins
  }
}

const isLocalStorageSnapshot = (
  value: unknown
): value is BrowserContext.OriginStorageState =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly origin?: unknown }).origin === "string" &&
  Array.isArray((value as { readonly localStorage?: unknown }).localStorage)

const toSetCookieInput = (cookie: BrowserContext.Cookie): BrowserContext.SetCookieInput => ({
  name: cookie.name,
  value: cookie.value,
  domain: cookie.domain,
  path: cookie.path,
  expires: cookie.expires !== undefined && Number.isFinite(cookie.expires) && cookie.expires >= 0
    ? cookie.expires
    : undefined,
  httpOnly: cookie.httpOnly,
  secure: cookie.secure,
  sameSite: cookie.sameSite
})

// Deduplicate valid origins (skipping opaque/malformed entries) and merge localStorage entries
const normalizeOrigins = (
  origins: ReadonlyArray<BrowserContext.OriginStorageState>
): Map<string, ReadonlyArray<BrowserContext.LocalStorageEntry>> => {
  const merged = new Map<string, Map<string, string>>()
  for (const item of origins) {
    if (item.localStorage.length === 0) continue
    const origin = originFromUrl(item.origin)
    if (origin === undefined) continue
    let entries = merged.get(origin)
    if (entries === undefined) {
      entries = new Map()
      merged.set(origin, entries)
    }
    for (const entry of item.localStorage) {
      entries.set(entry.name, entry.value)
    }
  }
  const result = new Map<string, ReadonlyArray<BrowserContext.LocalStorageEntry>>()
  for (const [origin, entryMap] of merged) {
    result.set(origin, Array.from(entryMap, ([name, value]) => ({ name, value })))
  }
  return result
}

const getSubframeDrivers = (
  pageDriver: InternalDrivers.PageDriver,
  mainFrameId: InternalDrivers.FrameDriver["id"]
): Effect.Effect<ReadonlyArray<InternalDrivers.FrameDriver>, BrowserError.BrowserError> =>
  pageDriver.frames.pipe(
    Effect.map((frames) =>
      frames
        .map(InternalDrivers.getFrameDriver)
        .filter((driver) => driver.id !== mainFrameId)
    ),
    fallbackOnNonFatal<ReadonlyArray<InternalDrivers.FrameDriver>>([])
  )

const readFrameLocalStorage = (
  frameDriver: InternalDrivers.FrameDriver
): Effect.Effect<BrowserContext.OriginStorageState | undefined, BrowserError.BrowserError> =>
  frameDriver.evaluate(readOriginLocalStorage).pipe(
    fallbackOnNonFatal(null),
    Effect.map((result) => {
      if (!isLocalStorageSnapshot(result)) return undefined
      const origin = originFromUrl(result.origin)
      return origin === undefined ? undefined : { origin, localStorage: result.localStorage }
    })
  )

// Collect all candidate open frames per origin, preferring main frames over subframes
const collectLiveFramesByOrigin = (
  pages: ReadonlyArray<Page.Page>,
  targetOrigins: ReadonlyMap<string, unknown>
): Effect.Effect<Map<string, Array<InternalDrivers.FrameDriver>>, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    if (pages.length === 0) return new Map<string, Array<InternalDrivers.FrameDriver>>()

    const pageDrivers = pages.map((page) => {
      const pageDriver = InternalDrivers.getPageDriver(page)
      const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
      return { pageDriver, mainFrameDriver }
    })

    const mainUrls = new Array<string>(pageDrivers.length)
    const subframesByPage = new Array<ReadonlyArray<InternalDrivers.FrameDriver>>(pageDrivers.length)

    const initialTasks: Array<
      | { readonly _tag: "mainUrl"; readonly pageIndex: number; readonly frameDriver: InternalDrivers.FrameDriver }
      | {
        readonly _tag: "subframes"
        readonly pageIndex: number
        readonly pageDriver: InternalDrivers.PageDriver
        readonly mainFrameId: InternalDrivers.FrameDriver["id"]
      }
    > = []
    for (let pageIndex = 0; pageIndex < pageDrivers.length; pageIndex++) {
      const { mainFrameDriver, pageDriver } = pageDrivers[pageIndex]!
      initialTasks.push({ _tag: "mainUrl", pageIndex, frameDriver: mainFrameDriver })
      initialTasks.push({ _tag: "subframes", pageIndex, pageDriver, mainFrameId: mainFrameDriver.id })
    }

    yield* Effect.forEach(
      initialTasks,
      (task) =>
        task._tag === "mainUrl"
          ? task.frameDriver.url.pipe(
            fallbackOnNonFatal(""),
            Effect.map((url) => {
              mainUrls[task.pageIndex] = url
            })
          )
          : getSubframeDrivers(task.pageDriver, task.mainFrameId).pipe(
            Effect.map((subframes) => {
              subframesByPage[task.pageIndex] = subframes
            })
          ),
      { concurrency: STORAGE_RPC_CONCURRENCY, discard: true }
    )

    const allSubframes: Array<InternalDrivers.FrameDriver> = []
    for (let pageIndex = 0; pageIndex < pageDrivers.length; pageIndex++) {
      allSubframes.push(...(subframesByPage[pageIndex] ?? []))
    }

    const subframeUrls = allSubframes.length === 0
      ? []
      : yield* Effect.forEach(
        allSubframes,
        (frameDriver) => frameDriver.url.pipe(fallbackOnNonFatal("")),
        { concurrency: STORAGE_RPC_CONCURRENCY }
      )

    const byOrigin = new Map<string, Array<InternalDrivers.FrameDriver>>()
    const addCandidate = (frameDriver: InternalDrivers.FrameDriver, frameUrl: string): void => {
      const frameOrigin = originFromUrl(frameUrl)
      if (frameOrigin === undefined || !targetOrigins.has(frameOrigin)) return
      let list = byOrigin.get(frameOrigin)
      if (list === undefined) {
        list = []
        byOrigin.set(frameOrigin, list)
      }
      list.push(frameDriver)
    }

    let subframeCursor = 0
    for (let pageIndex = 0; pageIndex < pageDrivers.length; pageIndex++) {
      addCandidate(pageDrivers[pageIndex]!.mainFrameDriver, mainUrls[pageIndex] ?? "")
      const pageSubframes = subframesByPage[pageIndex] ?? []
      for (let i = 0; i < pageSubframes.length; i++) {
        addCandidate(pageSubframes[i]!, subframeUrls[subframeCursor++] ?? "")
      }
    }

    return byOrigin
  })

const tryHydrateLiveFrames = (
  candidates: ReadonlyArray<InternalDrivers.FrameDriver> | undefined,
  origin: string,
  entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
): Effect.Effect<boolean, BrowserError.BrowserError> => {
  if (candidates === undefined) return Effect.succeed(false)
  return Effect.gen(function*() {
    for (const frame of candidates) {
      const hydrated = yield* frame.evaluate(writeOriginLocalStorage, origin, entries).pipe(
        Effect.map((result) => result === true),
        fallbackOnNonFatal(false)
      )
      if (hydrated) return true
    }
    return false
  })
}

/** @internal */
export interface StorageStateController {
  readonly apply: (
    state: BrowserContext.StorageState
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly snapshot: Effect.Effect<BrowserContext.StorageState, BrowserError.BrowserError>
  readonly markOriginHydrated: (url: string) => Effect.Effect<void>
}

interface PendingBatch {
  readonly scope: Scope.Closeable
  readonly origins: Set<string>
  closed: boolean
}

interface PendingOrigin {
  readonly entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
  readonly batch: PendingBatch
  installing: boolean
  hydratedDuringInstall: boolean
}

/** @internal */
export const makeStorageStateController = (options: {
  readonly ensureOpen: Effect.Effect<void, BrowserError.BrowserError>
  readonly cookies: () => Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError>
  readonly setCookies: (
    cookies: ReadonlyArray<BrowserContext.SetCookieInput>
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly getPages: () => ReadonlyArray<Page.Page>
}): StorageStateController => {
  const pendingOrigins = new Map<string, PendingOrigin>()
  const inflightRemovals = TxRef.makeUnsafe<ReadonlyMap<string, number>>(new Map())
  const applySemaphore = Semaphore.makeUnsafe(1)

  const adjustInflightRemovals = (origins: ReadonlyArray<string>, delta: 1 | -1): Effect.Effect<void> =>
    origins.length === 0
      ? Effect.void
      : TxRef.update(inflightRemovals, (prev) => {
        const next = new Map(prev)
        for (const origin of origins) {
          const count = (next.get(origin) ?? 0) + delta
          if (count <= 0) {
            next.delete(origin)
          } else {
            next.set(origin, count)
          }
        }
        return next
      })

  const awaitOriginRemovals = (origin: string): Effect.Effect<void> =>
    Effect.suspend(() =>
      (inflightRemovals.value.get(origin) ?? 0) === 0
        ? Effect.void
        : Effect.tx(
          Effect.flatMap(TxRef.get(inflightRemovals), (counts) =>
            (counts.get(origin) ?? 0) === 0 ? Effect.void : Effect.txRetry)
        )
    )

  const closeOriginsScopeTracked = (
    origins: ReadonlyArray<string>,
    scope: Scope.Closeable
  ): Effect.Effect<void> =>
    Effect.uninterruptible(
      adjustInflightRemovals(origins, 1).pipe(
        Effect.andThen(Scope.close(scope, Exit.void)),
        Effect.ensuring(adjustInflightRemovals(origins, -1))
      )
    )

  const releaseOriginsFromBatches = (
    items: ReadonlyArray<{ readonly origin: string; readonly batch: PendingBatch }>
  ): Effect.Effect<void> => {
    if (items.length === 0) return Effect.void
    const releasedByBatch = new Map<PendingBatch, Array<string>>()
    for (const { batch, origin } of items) {
      batch.origins.delete(origin)
      let list = releasedByBatch.get(batch)
      if (list === undefined) {
        list = []
        releasedByBatch.set(batch, list)
      }
      list.push(origin)
    }
    const toClose: Array<{ readonly batch: PendingBatch; readonly origins: ReadonlyArray<string> }> = []
    for (const [batch, origins] of releasedByBatch) {
      if (batch.origins.size === 0 && !batch.closed) {
        batch.closed = true
        toClose.push({ batch, origins })
      }
    }
    if (toClose.length === 0) return Effect.void
    return Effect.forEach(
      toClose,
      ({ batch, origins }) => closeOriginsScopeTracked(origins, batch.scope),
      { concurrency: STORAGE_RPC_CONCURRENCY, discard: true }
    )
  }

  const replacePendingIfCurrent = (
    origin: string,
    expected: PendingOrigin,
    next: PendingOrigin | undefined
  ): void => {
    if (pendingOrigins.get(origin) !== expected) return
    if (next === undefined) {
      pendingOrigins.delete(origin)
    } else {
      pendingOrigins.set(origin, next)
    }
  }

  const markOriginHydrated = (url: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (pendingOrigins.size === 0 && inflightRemovals.value.size === 0) return Effect.void
      const origin = originFromUrl(url)
      if (origin === undefined) return Effect.void
      const entry = pendingOrigins.get(origin)
      if (entry === undefined) {
        return awaitOriginRemovals(origin)
      }
      if (entry.installing) {
        entry.hydratedDuringInstall = true
        return Effect.void
      }
      pendingOrigins.delete(origin)
      return releaseOriginsFromBatches([{ origin, batch: entry.batch }])
    })

  // Pre-register all pending records BEFORE addInitScript so racing navigations
  // during registration set `hydratedDuringInstall` instead of getting dropped,
  // while restoring every `existingPending` intact if registration fails or is interrupted.
  const installPendingBatch = (
    callerScope: Scope.Scope,
    pendingItems: ReadonlyArray<{
      readonly origin: string
      readonly entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
    }>
  ): Effect.Effect<void, BrowserError.BrowserError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const batchScope = yield* Scope.fork(callerScope)
        const batch: PendingBatch = {
          scope: batchScope,
          origins: new Set(pendingItems.map((item) => item.origin)),
          closed: false
        }

        const staged: Array<{
          readonly origin: string
          readonly record: PendingOrigin
          readonly existingPending: PendingOrigin | undefined
        }> = []
        const entriesByOrigin: Record<string, ReadonlyArray<BrowserContext.LocalStorageEntry>> = {}

        for (const { entries, origin } of pendingItems) {
          const existingPending = pendingOrigins.get(origin)
          const record: PendingOrigin = {
            entries,
            batch,
            installing: true,
            hydratedDuringInstall: false
          }
          pendingOrigins.set(origin, record)
          staged.push({ origin, record, existingPending })
          entriesByOrigin[origin] = entries
        }

        const exit = yield* Effect.exit(
          restore(
            options.addInitScript(writePendingOriginsLocalStorage, entriesByOrigin).pipe(
              Scope.provide(batchScope)
            )
          )
        )

        if (Exit.isFailure(exit)) {
          const hydratedExisting: Array<{ readonly origin: string; readonly batch: PendingBatch }> = []
          for (const { existingPending, origin, record } of staged) {
            const rollbackTarget = record.hydratedDuringInstall ? undefined : existingPending
            replacePendingIfCurrent(origin, record, rollbackTarget)
            if (existingPending !== undefined && record.hydratedDuringInstall) {
              hydratedExisting.push({ origin, batch: existingPending.batch })
            }
          }
          batch.closed = true
          batch.origins.clear()
          yield* Scope.close(batchScope, Exit.void)
          yield* releaseOriginsFromBatches(hydratedExisting)
          return yield* Effect.failCause(exit.cause)
        }

        const hydratedDuringInstallOrigins: Array<string> = []
        const remainingRecords: Array<{ readonly origin: string; readonly record: PendingOrigin }> = []
        const supersededExisting: Array<{ readonly origin: string; readonly batch: PendingBatch }> = []

        for (const { existingPending, origin, record } of staged) {
          record.installing = false
          if (record.hydratedDuringInstall) {
            replacePendingIfCurrent(origin, record, undefined)
            batch.origins.delete(origin)
            hydratedDuringInstallOrigins.push(origin)
          } else {
            remainingRecords.push({ origin, record })
          }
          if (existingPending !== undefined) {
            supersededExisting.push({ origin, batch: existingPending.batch })
          }
        }

        if (batch.origins.size === 0 && !batch.closed) {
          batch.closed = true
          yield* closeOriginsScopeTracked(hydratedDuringInstallOrigins, batchScope)
        } else {
          yield* Scope.addFinalizer(
            batchScope,
            Effect.sync(() => {
              batch.closed = true
              for (const { origin, record } of remainingRecords) {
                replacePendingIfCurrent(origin, record, undefined)
                batch.origins.delete(origin)
              }
            })
          )
        }

        yield* releaseOriginsFromBatches(supersededExisting)
      })
    )

  const apply = (
    state: BrowserContext.StorageState
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    InternalLifecycle.isolateScope(
      Effect.gen(function*() {
        yield* options.ensureOpen
        const callerScope = yield* Scope.Scope

        if (state.cookies.length > 0) {
          yield* options.setCookies(state.cookies.map(toSetCookieInput))
        }

        const normalizedOrigins = normalizeOrigins(state.origins)
        if (normalizedOrigins.size === 0) return

        yield* applySemaphore.withPermit(
          Effect.gen(function*() {
            const liveFramesByOrigin = yield* collectLiveFramesByOrigin(options.getPages(), normalizedOrigins)

            const hydrationResults = yield* Effect.forEach(
              Array.from(normalizedOrigins),
              ([origin, entries]) =>
                Effect.gen(function*() {
                  yield* awaitOriginRemovals(origin)
                  const hydratedLive = yield* tryHydrateLiveFrames(liveFramesByOrigin.get(origin), origin, entries)
                  return { origin, entries, hydratedLive }
                }),
              { concurrency: STORAGE_RPC_CONCURRENCY }
            )

            const hydratedExisting: Array<{ readonly origin: string; readonly batch: PendingBatch }> = []
            const pendingToInstall: Array<{
              readonly origin: string
              readonly entries: ReadonlyArray<BrowserContext.LocalStorageEntry>
            }> = []

            for (const { entries, hydratedLive, origin } of hydrationResults) {
              if (hydratedLive) {
                const existingPending = pendingOrigins.get(origin)
                if (existingPending !== undefined) {
                  pendingOrigins.delete(origin)
                  hydratedExisting.push({ origin, batch: existingPending.batch })
                }
              } else {
                pendingToInstall.push({ origin, entries })
              }
            }

            yield* releaseOriginsFromBatches(hydratedExisting)

            if (pendingToInstall.length > 0) {
              yield* installPendingBatch(callerScope, pendingToInstall)
            }
          })
        )
      })
    )

  const snapshot: Effect.Effect<BrowserContext.StorageState, BrowserError.BrowserError> = Effect.gen(function*() {
    yield* options.ensureOpen
    const pages = options.getPages()

    const inspectPages = Effect.gen(function*() {
      if (pages.length === 0) {
        return {
          mainSnapshots: [] as ReadonlyArray<BrowserContext.OriginStorageState | undefined>,
          subframeSnapshots: [] as ReadonlyArray<BrowserContext.OriginStorageState | undefined>
        }
      }

      const pageDrivers = pages.map((page) => {
        const pageDriver = InternalDrivers.getPageDriver(page)
        const mainFrameDriver = InternalDrivers.getFrameDriver(pageDriver.mainFrame)
        return { pageDriver, mainFrameDriver }
      })

      const mainSnapshots = new Array<BrowserContext.OriginStorageState | undefined>(pageDrivers.length)
      const subframesByPage = new Array<ReadonlyArray<InternalDrivers.FrameDriver>>(pageDrivers.length)

      const pageTasks: Array<
        | { readonly _tag: "main"; readonly pageIndex: number; readonly frameDriver: InternalDrivers.FrameDriver }
        | {
          readonly _tag: "subframes"
          readonly pageIndex: number
          readonly pageDriver: InternalDrivers.PageDriver
          readonly mainFrameId: InternalDrivers.FrameDriver["id"]
        }
      > = []
      for (let pageIndex = 0; pageIndex < pageDrivers.length; pageIndex++) {
        const { mainFrameDriver, pageDriver } = pageDrivers[pageIndex]!
        pageTasks.push({ _tag: "main", pageIndex, frameDriver: mainFrameDriver })
        pageTasks.push({ _tag: "subframes", pageIndex, pageDriver, mainFrameId: mainFrameDriver.id })
      }

      yield* Effect.forEach(
        pageTasks,
        (task) =>
          task._tag === "main"
            ? readFrameLocalStorage(task.frameDriver).pipe(
              Effect.map((mainSnapshot) => {
                mainSnapshots[task.pageIndex] = mainSnapshot
              })
            )
            : getSubframeDrivers(task.pageDriver, task.mainFrameId).pipe(
              Effect.map((subframes) => {
                subframesByPage[task.pageIndex] = subframes
              })
            ),
        { concurrency: STORAGE_RPC_CONCURRENCY, discard: true }
      )

      const subframes: Array<InternalDrivers.FrameDriver> = []
      for (let pageIndex = 0; pageIndex < pageDrivers.length; pageIndex++) {
        subframes.push(...(subframesByPage[pageIndex] ?? []))
      }

      const subframeSnapshots = subframes.length === 0
        ? []
        : yield* Effect.forEach(subframes, readFrameLocalStorage, { concurrency: STORAGE_RPC_CONCURRENCY })

      return { mainSnapshots, subframeSnapshots }
    })

    const [allCookies, { mainSnapshots, subframeSnapshots }] = yield* Effect.all(
      [options.cookies(), inspectPages],
      { concurrency: 2 }
    )

    const originMap = new Map<string, ReadonlyArray<BrowserContext.LocalStorageEntry>>()
    const seenMainOrigins = new Set<string>()

    for (const [origin, pending] of pendingOrigins) {
      if (!pending.installing && pending.entries.length > 0) {
        originMap.set(origin, pending.entries)
      }
    }

    // Evaluate main frames first (authoritative for top-level storage, including clears)
    for (const mainSnapshot of mainSnapshots) {
      if (mainSnapshot !== undefined) {
        seenMainOrigins.add(mainSnapshot.origin)
        if (mainSnapshot.localStorage.length > 0) {
          originMap.set(mainSnapshot.origin, mainSnapshot.localStorage)
        } else {
          originMap.delete(mainSnapshot.origin)
        }
      }
    }

    // Subframes may contribute non-empty storage for origins not seen on any main frame,
    // but never overwrite or delete a top-level origin's storage (due to third-party storage partitioning).
    for (const frameSnapshot of subframeSnapshots) {
      if (frameSnapshot === undefined || frameSnapshot.localStorage.length === 0) continue
      if (seenMainOrigins.has(frameSnapshot.origin)) continue
      originMap.set(frameSnapshot.origin, frameSnapshot.localStorage)
    }

    return {
      cookies: allCookies,
      origins: Array.from(originMap, ([origin, localStorage]) => ({ origin, localStorage })).sort((a, b) =>
        a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0
      )
    }
  })

  return {
    apply,
    snapshot,
    markOriginHydrated
  }
}
