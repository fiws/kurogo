/**
 * Scoped browser page (tab) service, lifecycle layers, event models, and
 * named-tab registry handle.
 *
 * Yield {@link Page} once (`const page = yield* Page.Page`) and call methods
 * directly on the handle (`page.goto(...)`, `page.locator(loc).click()`,
 * `page.addRoute(...)`, `page.onDialog(...)`, `page.withPopup(...)`,
 * `page.withDownload(...)`, `page.withFileChooser(...)`) with zero leaked
 * service dependencies.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Headers from "effect/http/Headers"
import type * as HttpMethod from "effect/http/HttpMethod"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import type * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Types from "effect/Types"
import type * as Browser from "./Browser.ts"
import type * as BrowserClock from "./BrowserClock.ts"
import type * as BrowserContext from "./BrowserContext.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Dialog from "./Dialog.ts"
import type * as Download from "./Download.ts"
import type * as FileChooser from "./FileChooser.ts"
import type * as Frame from "./Frame.ts"
import type * as Intercept from "./Intercept.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Keyboard from "./Keyboard.ts"
import type * as Locator from "./Locator.ts"
import type * as Mouse from "./Mouse.ts"

/**
 * Runtime type identifier for {@link Page} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.PageTypeId

/**
 * Runtime type identifier for {@link Tabs} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TabsTypeId = InternalServices.TabsTypeId

/**
 * HTTP header input accepted by {@link Page.setExtraHeaders},
 * {@link BrowserContext.ContextOptions.extraHeaders}, and `Intercept` header
 * overrides, supporting `Redacted<string>` values for secret credentials.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type HeadersInput =
  | Headers.Input
  | Readonly<
    Record<
      string,
      | string
      | Redacted.Redacted<string>
      | ReadonlyArray<string | Redacted.Redacted<string>>
      | undefined
    >
  >
  | Iterable<readonly [string, string | Redacted.Redacted<string>]>

/**
 * Viewport dimensions and device metrics for a {@link Page} or
 * {@link BrowserContext.BrowserContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Viewport {
  readonly width: number
  readonly height: number
  readonly deviceScaleFactor?: number | undefined
  readonly isMobile?: boolean | undefined
  readonly hasTouch?: boolean | undefined
}

/**
 * Console log entry emitted by a page.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ConsoleMessage {
  readonly type: string
  readonly text: string
  readonly args: ReadonlyArray<unknown>
  readonly location?: {
    readonly url: string
    readonly lineNumber: number
    readonly columnNumber: number
  } | undefined
}

/**
 * Uncaught JavaScript exception emitted by a page.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PageErrorEvent {
  readonly message: string
  readonly stack?: string | undefined
  readonly timestamp: number
}

/**
 * Outgoing HTTP request observed on a page.
 *
 * **Gotchas**
 *
 * On WebDriver BiDi (`Firefox`), `network.beforeRequestSent` events do not
 * include request body bytes, so `postData` is always `Option.none()`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NetworkRequest {
  readonly requestId: Intercept.RequestId
  readonly url: string
  readonly method: HttpMethod.HttpMethod | (string & {})
  readonly headers: Headers.Headers
  readonly resourceType: Intercept.ResourceType
  readonly postData: Option.Option<string>
  readonly frameId: Frame.FrameId
}

/**
 * HTTP response observed on a page.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NetworkResponse {
  readonly requestId: Intercept.RequestId
  readonly url: string
  readonly status: number
  readonly statusText: string
  readonly ok: boolean
  readonly headers: Headers.Headers
  readonly fromCache: boolean
  readonly body: Effect.Effect<Uint8Array, BrowserError.BrowserError>
}

/**
 * Immutable snapshot describing an open {@link Page}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PageInfo {
  readonly id: Frame.FrameId
  readonly url: string
  readonly title: string
}

/**
 * Mapping from {@link PageEventKind} names to the payload emitted by
 * {@link Page.events}, {@link Page.subscribe}, {@link Page.onEvent}, and
 * {@link Page.expectEvent}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface PageEventMap {
  readonly console: ConsoleMessage
  readonly pageError: PageErrorEvent
  readonly request: NetworkRequest
  readonly response: NetworkResponse
  /** Popups opened by this page; lifetime is tied to the parent `BrowserContext`. */
  readonly popup: Page
  /** File downloads initiated by this page or its frames. */
  readonly download: Download.Download
  /** Native file chooser dialogs intercepted on this page or its frames. */
  readonly fileChooser: FileChooser.FileChooser
}

/**
 * Discriminant naming a page event stream accepted by {@link Page.events},
 * {@link Page.subscribe}, {@link Page.onEvent}, and {@link Page.expectEvent}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type PageEventKind = keyof PageEventMap

/**
 * Scoped handle for a browser tab extending {@link Frame.FrameOps} with
 * tab history, input controllers, deterministic clock, scoped interception,
 * dialogs, capture, events, popups, downloads, and file choosers.
 *
 * **Example** (Navigating, filling a form, and reading structured DOM data)
 *
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const PageSummary = Schema.Struct({
 *   title: Schema.String,
 *   linkCount: Schema.Int
 * })
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   yield* page.goto("https://example.com")
 *   yield* page.locator(Locator.label("Email")).fill("ada@example.com")
 *   return yield* page.evaluate(PageSummary, () => ({
 *     title: document.title,
 *     linkCount: document.querySelectorAll("a").length
 *   }))
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Page extends Frame.FrameOps, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /** Owning {@link BrowserContext.BrowserContext} of this page. */
  readonly context: BrowserContext.BrowserContext
  /** Lists immutable {@link Frame.FrameInfo} snapshots for all frames in this page. */
  readonly frames: Effect.Effect<ReadonlyArray<Frame.FrameInfo>, BrowserError.BrowserError>
  /** Low-level keyboard controller for this page. */
  readonly keyboard: Keyboard.Keyboard
  /** Low-level mouse and wheel controller for this page. */
  readonly mouse: Mouse.Mouse
  /** Deterministic fake clock controller for this page. */
  readonly clock: BrowserClock.BrowserClock

  // --- Tab history ---

  /** Reloads this page. */
  readonly reload: (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly ignoreCache?: boolean | undefined
  }) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  /** Navigates one entry backward in session history. */
  readonly goBack: (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  /** Navigates one entry forward in session history. */
  readonly goForward: (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }) => Effect.Effect<Option.Option<Frame.NavigationResponse>, BrowserError.BrowserError>

  // --- Emulation, capture & focus ---

  /** Sets the viewport dimensions and device metrics on this page. */
  readonly setViewport: (viewport: Viewport) => Effect.Effect<void, BrowserError.BrowserError>

  /** Sets extra HTTP headers sent with every request on this page. */
  readonly setExtraHeaders: (headers: HeadersInput) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Captures a screenshot of this page.
   *
   * `quality` applies to lossy formats (`"jpeg"` / `"webp"`) on a `0`–`100`
   * scale. `omitBackground` is backend-dependent and may fail with
   * {@link BrowserError.UnsupportedError} when unsupported.
   */
  readonly screenshot: (options?: {
    readonly format?: "png" | "jpeg" | "webp" | undefined
    readonly quality?: number | undefined
    readonly fullPage?: boolean | undefined
    readonly clip?: Locator.BoundingBox | undefined
    readonly omitBackground?: boolean | undefined
  }) => Effect.Effect<Uint8Array, BrowserError.BrowserError>

  /**
   * Renders this page as a PDF document. Paper dimensions and margins are
   * specified in inches.
   */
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

  /** Brings this tab to the front. */
  readonly bringToFront: Effect.Effect<void, BrowserError.BrowserError>

  // --- Scoped policies & listeners ---

  /**
   * Registers an init script on this page to run before document scripts on
   * every new document, removing it when the owning `Scope` closes.
   */
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>

  /**
   * Registers a network interception {@link Intercept.Route} on this page,
   * removing it when the owning `Scope` closes.
   */
  readonly addRoute: <R = never>(
    route: Intercept.Route<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  /**
   * Registers a JavaScript dialog handler on this page, removing it when the
   * owning `Scope` closes.
   */
  readonly onDialog: <R = never>(
    handler: Dialog.Handler<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  /**
   * Eagerly subscribes to page events of `kind` and runs `handler` for each
   * emitted event in a scoped background fiber until the owning `Scope` closes.
   */
  readonly onEvent: <K extends PageEventKind, R = never>(
    kind: K,
    handler: (event: PageEventMap[K]) => Effect.Effect<void, never, R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  /**
   * Eagerly listens for popups opened by this page and invokes `handler` with
   * each opened popup {@link Page} until the owning `Scope` closes.
   */
  readonly onPopup: <R = never>(
    handler: (popup: Page) => Effect.Effect<void, never, R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  // --- Event streams & race-free combinators ---

  /** Returns a lazy event stream for `kind`. */
  readonly events: <K extends PageEventKind>(
    kind: K
  ) => Stream.Stream<PageEventMap[K], BrowserError.BrowserError>

  /** Eagerly subscribes to page events of `kind` in the current `Scope`. */
  readonly subscribe: <K extends PageEventKind>(
    kind: K
  ) => Effect.Effect<
    Stream.Stream<PageEventMap[K], BrowserError.BrowserError>,
    BrowserError.BrowserError,
    Scope.Scope
  >

  /**
   * Subscribes eagerly to page events of `kind` before running `trigger`, and
   * resolves with the first event matching the optional predicate or
   * `Predicate.Refinement`. Supports both data-first and pipeable data-last
   * forms.
   */
  readonly expectEvent: {
    <K extends PageEventKind, B extends PageEventMap[K]>(
      kind: K,
      refinement: Predicate.Refinement<PageEventMap[K], B>,
      options?: { readonly timeout?: Duration.Input | undefined } | undefined
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<B, E | BrowserError.BrowserError, R>
    <K extends PageEventKind>(
      kind: K,
      options: { readonly timeout?: Duration.Input | undefined } | undefined
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, R>
    <K extends PageEventKind>(
      kind: K,
      predicate?: Predicate.Predicate<PageEventMap[K]> | undefined,
      options?: { readonly timeout?: Duration.Input | undefined } | undefined
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, R>
    <A, E, R, K extends PageEventKind, B extends PageEventMap[K]>(
      trigger: Effect.Effect<A, E, R>,
      kind: K,
      refinement: Predicate.Refinement<PageEventMap[K], B>,
      options?: { readonly timeout?: Duration.Input | undefined } | undefined
    ): Effect.Effect<B, E | BrowserError.BrowserError, R>
    <A, E, R, K extends PageEventKind>(
      trigger: Effect.Effect<A, E, R>,
      kind: K,
      options: { readonly timeout?: Duration.Input | undefined } | undefined
    ): Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, R>
    <A, E, R, K extends PageEventKind>(
      trigger: Effect.Effect<A, E, R>,
      kind: K,
      predicate?: Predicate.Predicate<PageEventMap[K]> | undefined,
      options?: { readonly timeout?: Duration.Input | undefined } | undefined
    ): Effect.Effect<PageEventMap[K], E | BrowserError.BrowserError, R>
  }

  /**
   * Races `effect` against uncaught JavaScript exceptions emitted on this page,
   * interrupting and failing immediately if a `pageError` occurs. Supports both
   * data-first and pipeable data-last forms.
   */
  readonly failOnPageError: {
    <E2 = BrowserError.BrowserError>(
      onError?: ((event: PageErrorEvent) => E2) | undefined
    ): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | E2 | BrowserError.BrowserError, R>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | BrowserError.BrowserError, R>
    <A, E, R, E2>(
      effect: Effect.Effect<A, E, R>,
      onError: (event: PageErrorEvent) => E2
    ): Effect.Effect<A, E | E2 | BrowserError.BrowserError, R>
  }

  /**
   * Eagerly subscribes to popups on this page, executes `trigger`, passes the
   * opened popup {@link Page} to `handler`, and automatically closes the popup
   * when `handler` exits. Supports both data-first and pipeable data-last
   * forms.
   */
  readonly withPopup: {
    <B, E2, R2>(
      handler: (popup: Page) => Effect.Effect<B, E2, R2>,
      options?: { readonly timeout?: Duration.Input | undefined }
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2>
    <A, E, R, B, E2, R2>(
      trigger: Effect.Effect<A, E, R>,
      handler: (popup: Page) => Effect.Effect<B, E2, R2>,
      options?: { readonly timeout?: Duration.Input | undefined }
    ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2>
  }

  /**
   * Eagerly subscribes to `"download"` events on this page, executes `trigger`,
   * passes the first matching {@link Download.Download} to `handler`, and
   * cancels the download best-effort if it is still in progress when `handler`
   * exits. Supports both data-first and pipeable data-last forms.
   */
  readonly withDownload: {
    <B, E2, R2>(
      handler: (download: Download.Download) => Effect.Effect<B, E2, R2>,
      options?: {
        readonly predicate?: Predicate.Predicate<Download.Download> | undefined
        readonly timeout?: Duration.Input | undefined
      }
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2>
    <A, E, R, B, E2, R2>(
      trigger: Effect.Effect<A, E, R>,
      handler: (download: Download.Download) => Effect.Effect<B, E2, R2>,
      options?: {
        readonly predicate?: Predicate.Predicate<Download.Download> | undefined
        readonly timeout?: Duration.Input | undefined
      }
    ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2>
  }

  /**
   * Eagerly enables file chooser interception on this page, executes `trigger`,
   * and either supplies `files` directly via `chooser.setFiles(files)` or
   * invokes `handler` with the intercepted {@link FileChooser.FileChooser}.
   * Supports both data-first and pipeable data-last forms.
   */
  readonly withFileChooser: {
    (
      files: Locator.FileInput,
      options?: { readonly timeout?: Duration.Input | undefined }
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<void, E | BrowserError.BrowserError, R>
    <B, E2, R2>(
      handler: (chooser: FileChooser.FileChooser) => Effect.Effect<B, E2, R2>,
      options?: { readonly timeout?: Duration.Input | undefined }
    ): <A, E, R>(trigger: Effect.Effect<A, E, R>) => Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2>
    <A, E, R>(
      trigger: Effect.Effect<A, E, R>,
      files: Locator.FileInput,
      options?: { readonly timeout?: Duration.Input | undefined }
    ): Effect.Effect<void, E | BrowserError.BrowserError, R>
    <A, E, R, B, E2, R2>(
      trigger: Effect.Effect<A, E, R>,
      handler: (chooser: FileChooser.FileChooser) => Effect.Effect<B, E2, R2>,
      options?: { readonly timeout?: Duration.Input | undefined }
    ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2>
  }
}

/**
 * Service tag for the active {@link Page}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const Page: Context.Service<Page, Page> = InternalServices.Page

/**
 * Returns whether a value is a {@link Page}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isPage = (u: unknown): u is Page => Predicate.hasProperty(u, TypeId)

/**
 * Scoped registry of named tabs created via
 * {@link BrowserContext.BrowserContext.makeTabs}. Lazily opens tabs on first
 * access, reuses them until invalidated, and closes all opened tabs when the
 * owning `Scope` closes.
 *
 * **Example** (Switching between two named tabs in the same browser context)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { BrowserContext, Locator } from "kurogo"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const context = yield* BrowserContext.BrowserContext
 *     const tabs = yield* context.makeTabs
 *
 *     const editor = yield* tabs.get("editor")
 *     const preview = yield* tabs.get("preview")
 *
 *     yield* editor.goto("/editor")
 *     yield* preview.goto("/preview")
 *     yield* editor.locator(Locator.label("Title")).fill("Hello")
 *     yield* preview.reload()
 *     return yield* preview.locator(Locator.role("heading")).innerText
 *   })
 * )
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Tabs extends Inspectable.Inspectable {
  readonly [TabsTypeId]: typeof TabsTypeId
  /** Lazily opens (or returns the cached) tab for `name`. */
  readonly get: (name: string) => Effect.Effect<Page, BrowserError.BrowserError>
  /** Closes and evicts the cached tab for `name` so the next `get` opens a fresh tab. */
  readonly invalidate: (name: string) => Effect.Effect<void>
}

/**
 * Returns whether a value is a {@link Tabs} registry.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isTabs = (u: unknown): u is Tabs => Predicate.hasProperty(u, TabsTypeId)

/**
 * Console event handler that forwards browser {@link ConsoleMessage} entries to
 * Effect's structured logger. Pass directly to `page.onEvent("console", Page.consoleLogger)`.
 *
 * @stability experimental
 * @category utils
 * @since 0.1.0
 */
export const consoleLogger = (msg: ConsoleMessage): Effect.Effect<void> => {
  switch (msg.type) {
    case "error":
    case "assert":
      return Effect.logError(msg.text)
    case "warning":
      return Effect.logWarning(msg.text)
    case "debug":
    case "trace":
      return Effect.logDebug(msg.text)
    default:
      return Effect.logInfo(msg.text)
  }
}

/**
 * Layer that opens a scoped blank (`about:blank`) {@link Page} in the
 * {@link BrowserContext.BrowserContext} service.
 *
 * @see {@link layerIsolated} for a page in its own incognito context
 * @see {@link layerGoto} to open and immediately navigate to a URL
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer: Layer.Layer<Page, BrowserError.BrowserError, BrowserContext.BrowserContext> = Layer.effect(
  Page,
  Effect.flatMap(InternalServices.BrowserContext, (ctx) => ctx.newPage)
)

/**
 * Layer that creates an isolated incognito context and opens a scoped blank
 * {@link Page} in it from the {@link Browser.Browser} service.
 *
 * @see {@link layer} for opening a page in an existing {@link BrowserContext.BrowserContext}
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerIsolated = (
  options?: BrowserContext.ContextOptions | undefined
): Layer.Layer<Page, BrowserError.BrowserError, Browser.Browser> =>
  Layer.effect(
    Page,
    Effect.flatMap(InternalServices.Browser, (browser) => browser.newPage(options))
  )

/**
 * Layer that opens a scoped {@link Page} in the
 * {@link BrowserContext.BrowserContext} service and navigates to `targetUrl`.
 *
 * @see {@link layer} for opening a blank page before navigation
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerGoto = (
  targetUrl: string,
  options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly referer?: string | undefined
  }
): Layer.Layer<Page, BrowserError.BrowserError, BrowserContext.BrowserContext> =>
  Layer.effect(
    Page,
    Effect.gen(function*() {
      const ctx = yield* InternalServices.BrowserContext
      const page = yield* ctx.newPage
      yield* page.goto(targetUrl, options)
      return page
    })
  )
