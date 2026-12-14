import type * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Pool from "effect/Pool"
import type * as Queue from "effect/Queue"
import type * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as BrowsingContext from "../bidi-protocol/BrowsingContext.ts"
import type * as BidiClient from "../bidi/BidiClient.ts"
import type * as Browser from "../Browser.ts"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as CdpClient from "../cdp/CdpClient.ts"
import type * as Dialog from "../Dialog.ts"
import type * as Download from "../Download.ts"
import type * as Frame from "../Frame.ts"
import type * as Intercept from "../Intercept.ts"
import type * as Locator from "../Locator.ts"
import type * as Page from "../Page.ts"
import type * as InternalFiles from "./files.ts"
import type * as InternalLocator from "./locator.ts"

/** @internal */
export const BrowserDriverSymbol = Symbol.for("kurogo/Browser/driver")

/** @internal */
export const ContextDriverSymbol = Symbol.for("kurogo/BrowserContext/driver")

/** @internal */
export const PageDriverSymbol = Symbol.for("kurogo/Page/driver")

/** @internal */
export const FrameDriverSymbol = Symbol.for("kurogo/Frame/driver")

/** @internal */
export const DownloadDriverSymbol = Symbol.for("kurogo/Download/driver")

/** @internal */
export type ContextSetupEffect = (
  context: BrowserContext.BrowserContext
) => Effect.Effect<unknown, BrowserError.BrowserError, Scope.Scope>

/** @internal */
export type PageSetupEffect = (
  page: Page.Page
) => Effect.Effect<unknown, BrowserError.BrowserError, Scope.Scope>

/** @internal */
export interface ContextInfoRecord {
  readonly id: BrowserContext.ContextId | undefined
  readonly isDefault: boolean
  readonly pageCount: number
}

/** @internal */
export interface PageInfoRecord {
  readonly id: Frame.FrameId
  readonly url: string
  readonly title: string
}

/** @internal */
export interface FrameDocumentOps {
  // --- Metadata ---

  readonly url: Effect.Effect<string, BrowserError.BrowserError>
  readonly title: Effect.Effect<string, BrowserError.BrowserError>
  readonly content: Effect.Effect<string, BrowserError.BrowserError>

  // --- Navigation ---

  readonly goto: (
    url: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
    }
  ) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  readonly setContent: (
    html: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  readonly waitForLoadState: (
    state?: Frame.WaitUntil | undefined
  ) => Effect.Effect<void, BrowserError.BrowserError>

  readonly waitForUrl: (
    matcher: string | RegExp | ((url: URL) => boolean),
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
    }
  ) => Effect.Effect<string, BrowserError.BrowserError>

  // --- Evaluation ---

  readonly evaluate: <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Args) => R | Promise<R>,
    ...args: Args
  ) => Effect.Effect<Awaited<R>, BrowserError.BrowserError>

  readonly evaluateSchema: <S extends Schema.Constraint, Args extends ReadonlyArray<unknown>>(
    schema: S,
    fn: (...args: Args) => unknown,
    ...args: Args
  ) => Effect.Effect<S["Type"], BrowserError.BrowserError | Schema.SchemaError, S["DecodingServices"]>

  readonly waitForFunction: <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Args) => R | Promise<R>,
    ...args: Args
    // oxlint-disable-next-line effect/no-bigint-literals -- type-level literal only
  ) => Effect.Effect<NonNullable<Exclude<Awaited<R>, false | 0 | 0n | "">>, BrowserError.BrowserError>
}

/** @internal */
export interface FrameDriver extends FrameDocumentOps, Omit<InternalLocator.FrameLocatorOps, "withStrictHandle"> {
  readonly id: Frame.FrameId
  readonly parentFrame: Option.Option<Frame.Frame>
  readonly mainFrame: Frame.Frame
  readonly childFrames: Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError>
  readonly resolveChildFrame: (
    iframeLocator: Locator.Locator
  ) => Effect.Effect<Frame.Frame, BrowserError.BrowserError>
  readonly name: Effect.Effect<string, BrowserError.BrowserError>
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly baseUrl?: string | undefined

  // --- Protocol escape hatches ---

  readonly cdpSession?: CdpClient.CdpSession | undefined
  readonly bidiClient?: BidiClient.BidiClient | undefined
  readonly bidiContext?: BrowsingContext.BrowsingContext | undefined
}

/** @internal */
export interface KeyboardDriver {
  readonly press: (
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly type: (
    text: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly insertText: (text: string | Redacted.Redacted<string>) => Effect.Effect<void, BrowserError.BrowserError>
  readonly down: (key: string) => Effect.Effect<void, BrowserError.BrowserError>
  readonly up: (key: string) => Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export interface MouseDriver {
  readonly move: (
    x: number,
    y: number,
    options?: { readonly steps?: number | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly click: (
    x: number,
    y: number,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
    }
  ) => Effect.Effect<void, BrowserError.BrowserError>
  readonly down: (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>
  readonly up: (options?: {
    readonly button?: Locator.MouseButton | undefined
    readonly clickCount?: number | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>
  readonly wheel: (deltaX: number, deltaY: number) => Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export interface NavigatePageOptions extends BrowserContext.ContextOptions {
  readonly waitUntil?: Frame.WaitUntil | undefined
  readonly referer?: string | undefined
}

/** @internal */
export interface PageDriver extends FrameDocumentOps {
  readonly id: Frame.FrameId
  readonly context: BrowserContext.BrowserContext
  readonly mainFrame: Frame.Frame
  readonly frames: Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError>
  readonly keyboard: KeyboardDriver
  readonly mouse: MouseDriver

  // --- Tab history navigation ---

  readonly reload: (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly ignoreCache?: boolean | undefined
  }) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  readonly goBack: (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  readonly goForward: (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  // --- Emulation & scripts ---

  readonly setViewport: (viewport: Page.Viewport) => Effect.Effect<void, BrowserError.BrowserError>
  readonly setExtraHeaders: (headers: Page.HeadersInput) => Effect.Effect<void, BrowserError.BrowserError>

  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>

  readonly setClockInitScript: (source: string | undefined) => Effect.Effect<void, BrowserError.BrowserError>

  // --- Scoped interception & dialogs ---

  readonly addRoute: <R = never>(
    route: Intercept.Route<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  readonly onDialog: <R = never>(
    handler: (dialog: Dialog.Dialog) => Dialog.DialogAction | Effect.Effect<Dialog.DialogAction, never, R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  // --- Capture ---

  readonly screenshot: (options?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly fullPage?: boolean | undefined
    readonly clip?: Locator.BoundingBox | undefined
    readonly omitBackground?: boolean | undefined
  }) => Effect.Effect<Uint8Array, BrowserError.BrowserError>

  readonly pdf: (options?: {
    readonly landscape?: boolean | undefined
    readonly printBackground?: boolean | undefined
    readonly scale?: number | undefined
    readonly paperWidth?: number | undefined
    readonly paperHeight?: number | undefined
    readonly marginTop?: number | undefined
    readonly marginBottom?: number | undefined
    readonly marginLeft?: number | undefined
    readonly marginRight?: number | undefined
    readonly pageRanges?: string | undefined
    readonly preferCSSPageSize?: boolean | undefined
  }) => Effect.Effect<Uint8Array, BrowserError.BrowserError>

  // --- Events ---

  readonly events: <K extends Page.PageEventKind>(
    kind: K
  ) => Stream.Stream<Page.PageEventMap[K], BrowserError.BrowserError>

  readonly subscribe: <K extends Page.PageEventKind>(
    kind: K
  ) => Effect.Effect<
    Stream.Stream<Page.PageEventMap[K], BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >

  readonly subscribePopupQueue: Effect.Effect<
    Queue.Dequeue<Page.Page, Cause.Done | BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >

  readonly subscribeDownloadQueue: Effect.Effect<
    Queue.Dequeue<Download.Download, Cause.Done | BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >

  // --- Lifecycle ---

  readonly defaultTimeout?: Duration.Duration | undefined
  readonly bringToFront: Effect.Effect<void, BrowserError.BrowserError>
  readonly close: Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export type DownloadOutcome =
  | { readonly _tag: "Completed"; readonly path: string | undefined }
  | { readonly _tag: "Canceled" }
  | { readonly _tag: "Failed"; readonly description?: string | undefined; readonly cause?: unknown }

/** @internal */
export interface DownloadDriver {
  readonly id: Download.DownloadId
  readonly url: string
  readonly suggestedFilename: string
  readonly page: Page.Page
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly awaitOutcome: Effect.Effect<DownloadOutcome, BrowserError.BrowserError>
  readonly isDone: () => boolean
  readonly cancel: Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export interface FileChooserDriver {
  readonly isMultiple: boolean
  readonly page: Page.Page
  readonly frame: Frame.Frame
  readonly setFiles: (files: InternalFiles.NormalizedFileInput) => Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export interface BrowserContextDriver {
  readonly id: BrowserContext.ContextId | undefined
  readonly isDefault: boolean
  readonly browser: Browser.Browser
  readonly baseUrl?: string | undefined
  readonly newPage: Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
  readonly pageInfos: Effect.Effect<ReadonlyArray<PageInfoRecord>, BrowserError.BrowserError>

  readonly addRoute: <R = never>(
    route: Intercept.Route<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Args) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>

  readonly cookies: (
    urls?: ReadonlyArray<string> | undefined
  ) => Effect.Effect<ReadonlyArray<BrowserContext.Cookie>, BrowserError.BrowserError>

  readonly setCookies: (
    cookies: ReadonlyArray<BrowserContext.SetCookieInput>
  ) => Effect.Effect<void, BrowserError.BrowserError>

  readonly clearCookies: (filter?: {
    readonly name?: string | RegExp | undefined
    readonly domain?: string | RegExp | undefined
    readonly path?: string | RegExp | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>

  readonly grantPermissions: (
    permissions: ReadonlyArray<BrowserContext.Permission>,
    options?: { readonly origin?: string | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  readonly clearPermissions: Effect.Effect<void, BrowserError.BrowserError>
  readonly storageState: Effect.Effect<BrowserContext.StorageState, BrowserError.BrowserError>
  readonly applyStorageState: (
    state: BrowserContext.StorageState
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  readonly close: Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export interface BrowserDriver {
  readonly version: Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError>
  readonly defaultContext: BrowserContext.BrowserContext
  readonly contextInfos: Effect.Effect<ReadonlyArray<ContextInfoRecord>, BrowserError.BrowserError>

  readonly newContext: (
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>

  readonly newPage: {
    (
      options?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    (
      url: string,
      options?: NavigatePageOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
  }

  readonly withDefaultContext: (defaults: BrowserContext.ContextOptions) => Browser.Browser

  readonly withContextSetup: (setup: ContextSetupEffect) => Browser.Browser

  readonly withPageSetup: (setup: PageSetupEffect) => Browser.Browser

  // --- Protocol escape hatches ---

  readonly cdpClient?: CdpClient.CdpClient | undefined
  readonly bidiClient?: BidiClient.BidiClient | undefined
}

/** @internal */
export interface BrowserPoolDriver {
  readonly newPage: {
    (
      options?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
    (
      url: string,
      options?: NavigatePageOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
  }

  readonly newContext: (
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>

  readonly stats: Effect.Effect<Pool.Stats>
  readonly get: Effect.Effect<Browser.Browser, BrowserError.BrowserError, Scope.Scope>
  readonly invalidate: (browser: Browser.Browser) => Effect.Effect<void>

  readonly withDefaultContext: (defaults: BrowserContext.ContextOptions) => BrowserPool.BrowserPool

  readonly withContextSetup: (setup: ContextSetupEffect) => BrowserPool.BrowserPool

  readonly withPageSetup: (setup: PageSetupEffect) => BrowserPool.BrowserPool
}

/** @internal */
export const splitNavigateOptions = (
  options?: NavigatePageOptions | undefined
): {
  readonly contextOptions: BrowserContext.ContextOptions | undefined
  readonly gotoOptions: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: string | undefined
  } | undefined
} => {
  if (options === undefined) {
    return { contextOptions: undefined, gotoOptions: undefined }
  }
  const { referer, waitUntil, ...rest } = options
  const hasContext = Object.keys(rest).length > 0
  const hasGoto = waitUntil !== undefined || referer !== undefined
  return {
    contextOptions: hasContext ? rest : undefined,
    gotoOptions: hasGoto ? { waitUntil, referer } : undefined
  }
}

/** @internal */
export const getBrowserDriverOption = (browser: Browser.Browser): BrowserDriver | undefined =>
  (browser as { readonly [BrowserDriverSymbol]?: BrowserDriver | undefined })[BrowserDriverSymbol]

/** @internal */
export const getContextDriverOption = (context: BrowserContext.BrowserContext): BrowserContextDriver | undefined =>
  (context as { readonly [ContextDriverSymbol]?: BrowserContextDriver | undefined })[ContextDriverSymbol]

/** @internal */
export const getPageDriverOption = (page: Page.Page): PageDriver | undefined =>
  (page as { readonly [PageDriverSymbol]?: PageDriver | undefined })[PageDriverSymbol]

/** @internal */
export const getPageDriver = (page: Page.Page): PageDriver => {
  const driver = getPageDriverOption(page)
  if (driver === undefined) {
    throw new Error("Invalid Page handle: missing internal PageDriver")
  }
  return driver
}

/** @internal */
export const getFrameDriverOption = (frame: Frame.Frame): FrameDriver | undefined =>
  (frame as { readonly [FrameDriverSymbol]?: FrameDriver | undefined })[FrameDriverSymbol]

/** @internal */
export const getFrameDriver = (frame: Frame.Frame): FrameDriver => {
  const driver = getFrameDriverOption(frame)
  if (driver === undefined) {
    throw new Error("Invalid Frame handle: missing internal FrameDriver")
  }
  return driver
}

/** @internal */
export const getDownloadDriverOption = (download: Download.Download): DownloadDriver | undefined =>
  (download as { readonly [DownloadDriverSymbol]?: DownloadDriver | undefined })[DownloadDriverSymbol]

/** @internal */
export const pickFrameDocumentOps = (frameDriver: FrameDocumentOps): FrameDocumentOps => ({
  url: frameDriver.url,
  title: frameDriver.title,
  content: frameDriver.content,
  goto: frameDriver.goto,
  setContent: frameDriver.setContent,
  waitForLoadState: frameDriver.waitForLoadState,
  waitForUrl: frameDriver.waitForUrl,
  evaluate: frameDriver.evaluate,
  evaluateSchema: frameDriver.evaluateSchema,
  waitForFunction: frameDriver.waitForFunction
})

/** @internal */
export const formatUrlMatcher = (matcher: string | RegExp | ((url: URL) => boolean)): string =>
  typeof matcher === "function"
    ? "<predicate>"
    : typeof matcher === "string"
    ? JSON.stringify(matcher)
    : String(matcher)

/** @internal */
export const collectFrameTree = <Id extends string>(
  rootId: Id,
  frameParents: ReadonlyMap<Id, Id | undefined>,
  getOrCreateFrame: (frameId: Id, parent?: Frame.Frame | undefined) => Frame.Frame
): ReadonlyArray<Frame.Frame> => {
  const result: Array<Frame.Frame> = []
  const visited = new Set<Id>()
  const visit = (frameId: Id, parent?: Frame.Frame | undefined) => {
    if (visited.has(frameId)) return
    visited.add(frameId)
    const frame = getOrCreateFrame(frameId, parent)
    result.push(frame)
    for (const [childId, parentId] of frameParents) {
      if (parentId === frameId) {
        visit(childId, frame)
      }
    }
  }
  visit(rootId, undefined)
  return result
}

/** @internal */
export const collectPageInfos = (
  ensureOpen: Effect.Effect<void, BrowserError.BrowserError>,
  getPages: () => ReadonlyArray<Page.Page>
): Effect.Effect<ReadonlyArray<PageInfoRecord>, BrowserError.BrowserError> =>
  ensureOpen.pipe(
    Effect.andThen(
      Effect.suspend(() =>
        Effect.forEach(
          getPages(),
          (page) => {
            const driver = getPageDriver(page)
            return Effect.all({
              url: driver.url.pipe(Effect.orElseSucceed(() => "")),
              title: driver.title.pipe(Effect.orElseSucceed(() => ""))
            }).pipe(
              Effect.map(({ title, url }): PageInfoRecord => ({
                id: driver.id,
                url,
                title
              }))
            )
          },
          { concurrency: "unbounded" }
        )
      )
    )
  )

/** @internal */
export const mergeContextOptions = (
  defaults: BrowserContext.ContextOptions | undefined,
  overrides: BrowserContext.ContextOptions | undefined
): BrowserContext.ContextOptions | undefined => {
  if (defaults === undefined) return overrides
  if (overrides === undefined) return defaults
  const merged: Record<string, unknown> = { ...defaults }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      merged[key] = value
    }
  }
  return merged as BrowserContext.ContextOptions
}

/** @internal */
export const runPageSetups = (
  page: Page.Page,
  pageSetups: ReadonlyArray<PageSetupEffect>
): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
  pageSetups.length === 0
    ? Effect.void
    : Effect.forEach(
      pageSetups,
      (setup) => setup(page),
      { concurrency: 1, discard: true }
    )

/** @internal */
export const transformLayerWithSetup = <TagId, TagService, Target, ROut, E, RIn, RSetup>(
  tag: Context.Service<TagId, TagService>,
  layer: Layer.Layer<ROut, E, RIn>,
  setup: (target: Target) => Effect.Effect<unknown, BrowserError.BrowserError, RSetup>,
  apply: (
    service: TagService,
    boundSetup: (target: Target) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
  ) => TagService
): Layer.Layer<
  ROut | TagId,
  E,
  RIn | Exclude<TagId, ROut> | Exclude<RSetup, Scope.Scope | ROut>
> =>
  Layer.fromBuildMemo((memoMap, scope) =>
    Effect.gen(function*() {
      const provided = yield* Layer.buildWithMemoMap(layer, memoMap, scope)
      const ambient = yield* Effect.context<Exclude<TagId, ROut> | Exclude<RSetup, Scope.Scope | ROut>>()
      const captured = Context.merge(ambient, provided)
      const service = Context.get(captured as Context.Context<TagId>, tag)
      const boundSetup = (target: Target): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
        Effect.flatMap(
          Effect.context<Scope.Scope>(),
          (checkoutCtx) =>
            Effect.provideContext(
              Effect.asVoid(setup(target)),
              Context.merge(captured, checkoutCtx) as Context.Context<RSetup>
            )
        )
      return Context.add(provided, tag, apply(service, boundSetup))
    })
  )

/** @internal */
export const frameToInfo = (frame: Frame.Frame): Effect.Effect<Frame.FrameInfo, BrowserError.BrowserError> => {
  const driver = getFrameDriver(frame)
  return Effect.gen(function*() {
    const frameName = yield* driver.name
    const frameUrl = yield* driver.url
    return {
      id: driver.id,
      parentId: Option.isSome(driver.parentFrame)
        ? getFrameDriver(driver.parentFrame.value).id
        : undefined,
      name: frameName,
      url: frameUrl
    }
  })
}

/**
 * Acquires a scoped resource inside a dedicated local `Scope`, passes it to
 * `use`, and closes that local `Scope` when `use` exits — leaving `use`'s own
 * `Scope` requirements untouched.
 *
 * @internal
 */
export const withScopedResource = <Resource, A, E, R, E2, R2>(
  acquire: Effect.Effect<Resource, E2, Scope.Scope | R2>,
  use: (resource: Resource) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | E2, R | Exclude<R2, Scope.Scope>> =>
  Effect.scopedWith((scope) => Effect.flatMap(acquire.pipe(Scope.provide(scope)), use))

/**
 * Runs a scoped registration (such as `intercept`, `onDialog`, or
 * `addInitScript`) inside a dedicated local `Scope` for the duration of
 * `effect`, leaving `effect`'s own `Scope` requirements untouched.
 *
 * @internal
 */
export const withScopedRegistration = <A, E, R, E2, R2>(
  register: Effect.Effect<void, E2, Scope.Scope | R2>,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | E2, R | Exclude<R2, Scope.Scope>> => withScopedResource(register, () => effect)
