import type * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Queue from "effect/Queue"
import type * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import type * as BrowsingContext from "../bidi-protocol/BrowsingContext.ts"
import type * as BidiClient from "../bidi/BidiClient.ts"
import type * as Browser from "../Browser.ts"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as CdpClient from "../cdp/CdpClient.ts"
import type * as Download from "../Download.ts"
import type * as Frame from "../Frame.ts"
import type * as Keyboard from "../Keyboard.ts"
import type * as Locator from "../Locator.ts"
import type * as Mouse from "../Mouse.ts"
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

type FirstOverload<T> = T extends {
  (...args: infer Args): infer Return
  (...args: Array<never>): unknown
} ? (...args: Args) => Return
  : never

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
  readonly callFunction: <R>(
    functionDeclaration: string,
    args: ReadonlyArray<unknown>
  ) => Effect.Effect<R, BrowserError.BrowserError>

  // --- Protocol escape hatches ---

  readonly cdpSession?: CdpClient.CdpSession | undefined
  readonly bidiClient?: BidiClient.BidiClient | undefined
  readonly bidiContext?: BrowsingContext.BrowsingContext | undefined
}

/** @internal */
export type KeyboardDriver = Pick<
  Keyboard.Keyboard,
  "press" | "type" | "insertText" | "down" | "up"
>

/** @internal */
export type MouseDriver = Pick<
  Mouse.Mouse,
  "move" | "click" | "down" | "up" | "wheel"
>

/** @internal */
export interface PageDriver extends
  FrameDocumentOps,
  Pick<
    Page.Page,
    | "context"
    | "reload"
    | "goBack"
    | "goForward"
    | "setViewport"
    | "setExtraHeaders"
    | "addInitScript"
    | "addRoute"
    | "onDialog"
    | "pdf"
    | "events"
    | "subscribe"
    | "bringToFront"
  >
{
  readonly id: Frame.FrameId
  readonly mainFrame: Frame.Frame
  readonly frames: Effect.Effect<ReadonlyArray<Frame.Frame>, BrowserError.BrowserError>
  readonly keyboard: KeyboardDriver
  readonly mouse: MouseDriver
  readonly setClockInitScript: (source: string | undefined) => Effect.Effect<void, BrowserError.BrowserError>
  readonly screenshot: FirstOverload<Page.Page["screenshot"]>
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
  readonly defaultTimeout?: Duration.Duration | undefined
  readonly isClosed?: (() => boolean) | undefined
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
export interface BrowserContextDriver extends
  Pick<
    BrowserContext.BrowserContext,
    | "id"
    | "isDefault"
    | "browser"
    | "newPage"
    | "addRoute"
    | "addInitScript"
    | "cookies"
    | "setCookies"
    | "clearCookies"
    | "grantPermissions"
    | "clearPermissions"
    | "storageState"
    | "applyStorageState"
  >
{
  readonly baseUrl?: string | undefined
  readonly pageInfos: Effect.Effect<ReadonlyArray<Page.PageInfo>, BrowserError.BrowserError>
  readonly close: Effect.Effect<void, BrowserError.BrowserError>
}

/** @internal */
export interface BrowserDriver extends
  Pick<
    Browser.Browser,
    | "version"
    | "defaultContext"
    | "newContext"
    | "newPage"
    | "withDefaultContext"
    | "withContextSetup"
    | "withPageSetup"
  >
{
  readonly contextInfos: Effect.Effect<ReadonlyArray<BrowserContext.ContextInfo>, BrowserError.BrowserError>

  // --- Protocol escape hatches ---

  readonly cdpClient?: CdpClient.CdpClient | undefined
  readonly bidiClient?: BidiClient.BidiClient | undefined
}

/** @internal */
export type BrowserPoolDriver = Pick<
  BrowserPool.BrowserPool,
  | "newPage"
  | "newContext"
  | "stats"
  | "get"
  | "invalidate"
  | "withDefaultContext"
  | "withContextSetup"
  | "withPageSetup"
>

/** @internal */
export const splitNavigateOptions = (
  options?: Browser.NavigatePageOptions | undefined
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
): Effect.Effect<ReadonlyArray<Page.PageInfo>, BrowserError.BrowserError> =>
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
              Effect.map(({ title, url }): Page.PageInfo => ({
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
 * Runs a scoped registration (such as `intercept`, `onDialog`, or
 * `addInitScript`) inside a dedicated local `Scope` for the duration of
 * `effect`, leaving `effect`'s own `Scope` requirements untouched.
 *
 * @internal
 */
export const withScopedRegistration = <A, E, R, E2, R2>(
  register: Effect.Effect<void, E2, Scope.Scope | R2>,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | E2, R | Exclude<R2, Scope.Scope>> =>
  Effect.scopedWith((scope) => Effect.flatMap(register.pipe(Scope.provide(scope)), () => effect))
