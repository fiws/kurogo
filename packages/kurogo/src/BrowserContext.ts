/**
 * Isolated browser context service for incognito sessions, cookies,
 * permissions, init scripts, interception, storage state, and scoped pages.
 *
 * Contexts created with {@link layer} or `browser.newContext(...)` are isolated
 * browsing sessions disposed automatically when their `Scope` closes. Use
 * {@link layerDefault} or `browser.defaultContext` to target the browser's
 * default (non-incognito) context.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Types from "effect/Types"
import type * as Browser from "./Browser.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Intercept from "./Intercept.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link BrowserContext} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.BrowserContextTypeId

/**
 * Backend-assigned string identifier for a {@link BrowserContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type ContextId = string

/**
 * Cookie `SameSite` attribute value.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type CookieSameSite = "Strict" | "Lax" | "None"

/**
 * Browser permission identifier using standard W3C Permissions API names,
 * accepted by {@link ContextOptions.permissions} and
 * {@link BrowserContext.grantPermissions}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Permission =
  | "accelerometer"
  | "ambient-light-sensor"
  | "background-sync"
  | "camera"
  | "clipboard-read"
  | "clipboard-write"
  | "geolocation"
  | "gyroscope"
  | "local-fonts"
  | "magnetometer"
  | "microphone"
  | "midi"
  | "notifications"
  | "payment-handler"
  | "persistent-storage"
  | "screen-wake-lock"
  | "storage-access"
  | "window-management"
  | (string & {})

/**
 * Schema for a browser cookie retrieved from a {@link BrowserContext} or
 * serialized inside a {@link StorageState}.
 *
 * **Details**
 *
 * `expires` is in Unix epoch seconds and is omitted (`undefined`) for session
 * cookies; negative `expires` values (such as `-1` from Playwright
 * `storageState` files) are accepted and normalized to session cookies when
 * applied.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const Cookie = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  domain: Schema.String,
  path: Schema.String,
  expires: Schema.optional(Schema.Number),
  httpOnly: Schema.Boolean,
  secure: Schema.Boolean,
  sameSite: Schema.optional(Schema.Literals(["Strict", "Lax", "None"]))
})

/**
 * Browser cookie retrieved from a {@link BrowserContext} or serialized inside
 * a {@link StorageState}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Cookie = typeof Cookie.Type

/**
 * Cookie specification accepted by {@link BrowserContext.setCookies}.
 *
 * **Details**
 *
 * `expires` is in Unix epoch seconds; omit it to create a session cookie.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SetCookieInput {
  readonly name: string
  readonly value: string | Redacted.Redacted<string>
  readonly url?: string | undefined
  readonly domain?: string | undefined
  readonly path?: string | undefined
  /** Expiration time in Unix epoch seconds; omit for session cookies. */
  readonly expires?: number | undefined
  readonly httpOnly?: boolean | undefined
  readonly secure?: boolean | undefined
  readonly sameSite?: CookieSameSite | undefined
}

/**
 * Schema for a single `localStorage` key/value entry inside a
 * {@link StorageState}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const LocalStorageEntry = Schema.Struct({
  name: Schema.String,
  value: Schema.String
})

/**
 * Single `localStorage` key/value entry captured in a {@link StorageState}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type LocalStorageEntry = typeof LocalStorageEntry.Type

/**
 * Schema for a per-origin `localStorage` snapshot inside a
 * {@link StorageState}.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const OriginStorageState = Schema.Struct({
  origin: Schema.String,
  localStorage: Schema.Array(LocalStorageEntry)
})

/**
 * Per-origin `localStorage` snapshot captured in a {@link StorageState}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type OriginStorageState = typeof OriginStorageState.Type

/**
 * Schema for a serializable snapshot of a {@link BrowserContext}'s cookies and
 * per-origin `localStorage`, compatible with Playwright's `storageState` JSON
 * format.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const StorageState = Schema.Struct({
  cookies: Schema.Array(Cookie),
  origins: Schema.Array(OriginStorageState)
})

/**
 * Serializable snapshot of a {@link BrowserContext}'s cookies and per-origin
 * `localStorage`.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type StorageState = typeof StorageState.Type

/**
 * Configuration applied to an isolated {@link BrowserContext} and inherited by
 * pages created within it.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ContextOptions {
  /** Base URL used to resolve relative URLs passed to `goto`, `waitForUrl`, `Page.layerGoto`, `browser.newPage`, `pool.newPage`, and `BrowserPool.layerPage`. */
  readonly baseUrl?: string | undefined
  /** Initial cookies and per-origin `localStorage` to hydrate into the context. */
  readonly storageState?: StorageState | undefined
  /**
   * Viewport dimensions and device metrics applied to pages in this context.
   *
   * When omitted (`undefined`), inherits any pool or browser default (or leaves
   * the browser's native window size unchanged when no default is configured).
   * Pass `null` to explicitly disable viewport emulation and clear an inherited
   * default (for example in headed debugging).
   */
  readonly viewport?: Page.Viewport | null | undefined
  readonly userAgent?: string | undefined
  readonly locale?: string | undefined
  readonly timezoneId?: string | undefined
  readonly colorScheme?: "light" | "dark" | "no-preference" | undefined
  readonly reducedMotion?: "reduce" | "no-preference" | undefined
  readonly extraHeaders?: Page.HeadersInput | undefined
  readonly proxy?: {
    readonly server: string
    readonly bypass?: ReadonlyArray<string> | undefined
  } | undefined
  readonly ignoreHttpsErrors?: boolean | undefined
  readonly geolocation?: {
    readonly latitude: number
    readonly longitude: number
    readonly accuracy?: number | undefined
  } | undefined
  readonly permissions?: ReadonlyArray<Permission> | undefined
  readonly offline?: boolean | undefined
  /** Whether downloads are accepted in this context. Defaults to `true` for local launches. */
  readonly acceptDownloads?: boolean | undefined
  /** Existing absolute directory path where downloaded files are saved. User-supplied directories are never deleted automatically when the context closes. When omitted on local launches, a context-scoped temporary directory is created and removed on context close. */
  readonly downloadsPath?: string | undefined
}

/**
 * Immutable snapshot describing an active {@link BrowserContext}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ContextInfo {
  readonly id: ContextId | undefined
  readonly isDefault: boolean
  readonly pageCount: number
}

/**
 * Isolated browser context owning cookies, permissions, context-wide routes,
 * init scripts, storage state, and pages.
 *
 * **Example** (Seeding a session cookie and opening a page)
 *
 * ```ts
 * import { Effect, Redacted } from "effect"
 * import { Browser } from "kurogo"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const browser = yield* Browser.Browser
 *     const context = yield* browser.newContext({ baseUrl: "http://localhost:3000" })
 *     yield* context.setCookies([
 *       {
 *         name: "session",
 *         value: Redacted.make("secret-token"),
 *         url: "http://localhost:3000",
 *         httpOnly: true
 *       }
 *     ])
 *     const page = yield* context.newPage
 *     yield* page.goto("/account")
 *     return yield* page.title
 *   })
 * )
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BrowserContext extends Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /** Backend identifier of this context, or `undefined` for the default context. */
  readonly id: ContextId | undefined
  /** Whether this context is the browser's default (non-incognito) context. */
  readonly isDefault: boolean
  /** Owning {@link Browser.Browser} of this context. */
  readonly browser: Browser.Browser
  /** Lists immutable {@link Page.PageInfo} snapshots for all open tabs in this context. */
  readonly pages: Effect.Effect<ReadonlyArray<Page.PageInfo>, BrowserError.BrowserError>
  /** Opens a scoped blank (`about:blank`) {@link Page.Page} in this context. */
  readonly newPage: Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
  /** Creates a scoped {@link Page.Tabs} registry of named tabs sharing this context. */
  readonly makeTabs: Effect.Effect<Page.Tabs, never, Scope.Scope>

  /**
   * Registers a context-wide network interception {@link Intercept.Route}
   * applied to all current and future pages in this context until the owning
   * `Scope` closes.
   */
  readonly addRoute: <R = never>(
    route: Intercept.Route<R>
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R>

  /**
   * Registers a context-wide init script applied to every new document in this
   * context until the owning `Scope` closes.
   */
  readonly addInitScript: <Args extends ReadonlyArray<unknown>>(
    fn: (...args: Types.NoInfer<Args>) => void,
    ...args: Args
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>

  /** Retrieves cookies from this context, optionally filtered by URLs. */
  readonly cookies: (
    urls?: ReadonlyArray<string> | undefined
  ) => Effect.Effect<ReadonlyArray<Cookie>, BrowserError.BrowserError>

  /** Sets cookies on this context. */
  readonly setCookies: (
    cookies: ReadonlyArray<SetCookieInput>
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /** Clears cookies on this context, optionally narrowed by `filter`. */
  readonly clearCookies: (filter?: {
    readonly name?: string | RegExp | undefined
    readonly domain?: string | RegExp | undefined
    readonly path?: string | RegExp | undefined
  }) => Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Grants permissions on this context.
   *
   * **Gotchas**
   *
   * Some backends (such as WebDriver BiDi) require an explicit `origin` and
   * fail with {@link BrowserError.UnsupportedError} when `origin` is omitted.
   */
  readonly grantPermissions: (
    permissions: ReadonlyArray<Permission>,
    options?: { readonly origin?: string | undefined }
  ) => Effect.Effect<void, BrowserError.BrowserError>

  /** Clears granted permissions on this context. */
  readonly clearPermissions: Effect.Effect<void, BrowserError.BrowserError>

  /**
   * Captures a serializable {@link StorageState} snapshot of cookies and
   * per-origin `localStorage` from this context.
   */
  readonly storageState: Effect.Effect<StorageState, BrowserError.BrowserError>

  /**
   * Hydrates cookies and per-origin `localStorage` from `state` into this
   * context. One-shot init scripts for unvisited origins are scoped to the
   * owning `Scope`.
   */
  readonly applyStorageState: (
    state: StorageState
  ) => Effect.Effect<void, BrowserError.BrowserError, Scope.Scope>
}

/**
 * Service tag for the active {@link BrowserContext}.
 *
 * @stability experimental
 * @category services
 * @since 0.1.0
 */
export const BrowserContext: Context.Service<BrowserContext, BrowserContext> = InternalServices.BrowserContext

/**
 * Returns whether a value is a {@link BrowserContext}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isBrowserContext = (u: unknown): u is BrowserContext => Predicate.hasProperty(u, TypeId)

/**
 * Layer that creates a scoped incognito {@link BrowserContext} from the
 * {@link Browser.Browser} service.
 *
 * @see {@link layerDefault} to provide the browser's default context
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layer = (
  options?: ContextOptions | undefined
): Layer.Layer<BrowserContext, BrowserError.BrowserError, Browser.Browser> =>
  Layer.effect(
    BrowserContext,
    Effect.flatMap(InternalServices.Browser, (browser) => browser.newContext(options))
  )

/**
 * Layer that provides the browser's default (non-incognito)
 * {@link BrowserContext} from the {@link Browser.Browser} service.
 *
 * @see {@link layer} for creating an isolated incognito context
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerDefault: Layer.Layer<BrowserContext, never, Browser.Browser> = Layer.effect(
  BrowserContext,
  Effect.map(InternalServices.Browser, (browser) => browser.defaultContext)
)
