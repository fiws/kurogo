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
import * as Function from "effect/Function"
import type * as Cookies from "effect/http/Cookies"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import type * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import type * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Types from "effect/Types"
import type * as Browser from "./Browser.ts"
import type * as BrowserError from "./BrowserError.ts"
import type * as Intercept from "./Intercept.ts"
import * as InternalHttpClient from "./internal/httpClient.ts"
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
  /** Base URL used to resolve relative URLs passed to `goto`, `waitForUrl`, `Page.layerGoto`, `browser.newPage`, `pool.newPage`, `BrowserPool.layerPage`, `context.request`, `BrowserContext.httpClient`, and `play.request`. */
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
 * Configuration options for binding an Effect `HttpClient` to a
 * {@link BrowserContext} via {@link wrapHttpClient}, {@link httpClient}, or
 * {@link layerHttpClient}.
 *
 * @stability experimental
 * @category models
 * @since 0.4.3
 */
export interface HttpClientOptions {
  /** Base URL used to resolve relative request URLs. Defaults to {@link BrowserContext.baseUrl}. */
  readonly baseUrl?: string | undefined
  /** Additional default headers merged after context `extraHeaders` (per-request headers still take precedence). */
  readonly extraHeaders?: Page.HeadersInput | undefined
  /**
   * Maximum HTTP redirects to follow while syncing cookies on every hop. Set to `0` to disable redirect following. Defaults to `10`.
   *
   * Note: when customizing `FetchHttpClient.RequestInit`, provide it at the request/program scope so per-hop manual redirect overrides preserve your other fetch options.
   */
  readonly maxRedirects?: number | undefined
  /** Whether to inherit the context's configured `userAgent` as a default `user-agent` header. Defaults to `true`. */
  readonly inheritUserAgent?: boolean | undefined
  /** Whether to persist response `Set-Cookie` additions and expirations back into the browser context. Defaults to `true`. */
  readonly syncCookies?: boolean | undefined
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
  /** Configured base URL for resolving relative URLs in this context, if any. */
  readonly baseUrl: string | undefined
  /** Owning {@link Browser.Browser} of this context. */
  readonly browser: Browser.Browser
  /**
   * Context-synced Effect `HttpClient` sharing this context's live cookies,
   * `baseUrl`, `extraHeaders`, and `userAgent`.
   *
   * Executes outgoing requests through the ambient `HttpClient.HttpClient`
   * service, attaching matching browser cookies on every hop (including
   * redirects) and syncing `Set-Cookie` additions and deletions back into this
   * context.
   */
  readonly request: HttpClient.HttpClient.With<HttpClientError.HttpClientError, HttpClient.HttpClient>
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
 * Converts Kurogo browser {@link Cookie} values into Effect `Cookies.Cookie`
 * values, preserving raw encoded cookie values, `hostOnly` vs domain scoping,
 * expiration timestamps, and security flags.
 *
 * @see {@link cookiesFromEffect} for the inverse conversion
 * @see {@link cookieHeader} to format a `Cookie` request header directly from a context
 *
 * @stability experimental
 * @category cookies
 * @since 0.4.3
 */
export const cookiesToEffect = (
  cookies: ReadonlyArray<Cookie>
): ReadonlyArray<Cookies.Cookie> => InternalHttpClient.cookiesToEffect(cookies)

/**
 * Converts Effect `Cookies` (or an array of `Cookies.Cookie`) into
 * {@link SetCookieInput} entries suitable for {@link BrowserContext.setCookies}.
 *
 * **Details**
 *
 * Pass `options.url` when converting unscoped response cookies (such as
 * `response.cookies`) so RFC 6265 domain, `hostOnly`, and default path scoping
 * are applied. Already-expired cookies are omitted.
 *
 * @see {@link cookiesToEffect} for the inverse conversion
 * @see {@link storageStateFromCookies} to produce a serializable {@link StorageState}
 *
 * @stability experimental
 * @category cookies
 * @since 0.4.3
 */
export const cookiesFromEffect = (
  cookies: Cookies.Cookies | ReadonlyArray<Cookies.Cookie>,
  options?: {
    readonly url?: string | undefined
    readonly now?: number | undefined
  } | undefined
): ReadonlyArray<SetCookieInput> => InternalHttpClient.cookiesFromEffect(cookies, options)

/**
 * Builds a serializable {@link StorageState} snapshot from Effect `Cookies` (or
 * an array of `Cookies.Cookie`, such as a jar captured via
 * `HttpClient.withCookiesRef`), skipping expired cookies and preserving
 * host-only vs leading-dot domain semantics.
 *
 * @see {@link captureStorageState} to execute API login requests and capture a {@link StorageState} directly
 * @see {@link cookiesFromEffect} to convert cookies for {@link BrowserContext.setCookies}
 *
 * @stability experimental
 * @category cookies
 * @since 0.4.3
 */
export const storageStateFromCookies = (
  cookies: Cookies.Cookies | ReadonlyArray<Cookies.Cookie>,
  options?: {
    readonly url?: string | undefined
    readonly origins?: ReadonlyArray<OriginStorageState> | undefined
    readonly now?: number | undefined
  } | undefined
): StorageState => InternalHttpClient.storageStateFromCookies(cookies, options)

/**
 * Reads live cookies from `context` matching `url` (respecting RFC 6265 domain,
 * `hostOnly`, path boundary, `Secure`, expiration against the current `Clock`,
 * and longest-path-first ordering) and formats them as a `Cookie` request
 * header value.
 *
 * Returns `Option.none()` when no cookies match `url`.
 *
 * @stability experimental
 * @category cookies
 * @since 0.4.3
 */
export const cookieHeader = (
  context: BrowserContext,
  url: string | URL
): Effect.Effect<Option.Option<string>, BrowserError.BrowserError> => InternalHttpClient.cookieHeader(context, url)

/**
 * Wraps an Effect `HttpClient` so outgoing requests resolve relative URLs
 * against `context.baseUrl`, inherit context `extraHeaders` and `userAgent`,
 * send matching live browser cookies, follow redirects hop-by-hop, and sync
 * `Set-Cookie` additions and expirations back into `context`.
 *
 * **Details**
 *
 * Explicit per-request headers override context defaults, and explicit request
 * `Cookie` header pairs override same-named browser cookies while keeping
 * non-overlapping browser cookies (such as `HttpOnly` session cookies).
 *
 * **Example** (Logging in via Effect `HttpClient` and navigating with the synced browser session)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as HttpBody from "effect/http/HttpBody"
 * import * as HttpClient from "effect/http/HttpClient"
 * import { Browser, BrowserContext } from "kurogo"
 *
 * const program = Effect.scoped(
 *   Effect.gen(function*() {
 *     const browser = yield* Browser.Browser
 *     const context = yield* browser.newContext({ baseUrl: "http://localhost:3000" })
 *     const client = (yield* HttpClient.HttpClient).pipe(
 *       BrowserContext.wrapHttpClient(context),
 *       HttpClient.filterStatusOk
 *     )
 *     yield* client.post("/api/login", {
 *       body: HttpBody.jsonUnsafe({ email: "ada@example.com" })
 *     })
 *     const page = yield* context.newPage
 *     yield* page.goto("/account")
 *     return yield* page.title
 *   })
 * )
 * ```
 *
 * @see {@link httpClient} to resolve the ambient `HttpClient` and wrap it in one step
 * @see {@link layerHttpClient} to provide a context-synced `HttpClient` layer (e.g. for `HttpApiClient`)
 *
 * @stability experimental
 * @category http client
 * @since 0.4.3
 */
export const wrapHttpClient: {
  (
    context: BrowserContext,
    options?: HttpClientOptions | undefined
  ): <E, R>(
    client: HttpClient.HttpClient.With<E, R>
  ) => HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, R>
  <E, R>(
    client: HttpClient.HttpClient.With<E, R>,
    context: BrowserContext,
    options?: HttpClientOptions | undefined
  ): HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, R>
} = Function.dual(
  (args) => HttpClient.isHttpClient(args[0]),
  <E, R>(
    client: HttpClient.HttpClient.With<E, R>,
    context: BrowserContext,
    options?: HttpClientOptions | undefined
  ): HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, R> =>
    InternalHttpClient.wrapContextHttpClient(client, context, options)
)

/**
 * Resolves the ambient `HttpClient.HttpClient` service and binds it to
 * `context` (or the ambient {@link BrowserContext} service when omitted),
 * returning a standalone `HttpClient.HttpClient` synchronized with the browser
 * context's cookies, `baseUrl`, `extraHeaders`, and `userAgent`.
 *
 * @see {@link wrapHttpClient} to wrap an explicit `HttpClient` value
 * @see {@link layerHttpClient} to provide the bound `HttpClient` as a `Layer`
 *
 * @stability experimental
 * @category http client
 * @since 0.4.3
 */
export const httpClient: {
  (options?: HttpClientOptions | undefined): Effect.Effect<
    HttpClient.HttpClient,
    never,
    BrowserContext | HttpClient.HttpClient
  >
  (
    context: BrowserContext,
    options?: HttpClientOptions | undefined
  ): Effect.Effect<HttpClient.HttpClient, never, HttpClient.HttpClient>
} = ((
  contextOrOptions?: BrowserContext | HttpClientOptions | undefined,
  maybeOptions?: HttpClientOptions | undefined
) => {
  if (isBrowserContext(contextOrOptions)) {
    return Effect.map(
      HttpClient.HttpClient,
      (base) => InternalHttpClient.wrapContextHttpClient(base, contextOrOptions, maybeOptions)
    )
  }
  return Effect.gen(function*() {
    const context = yield* BrowserContext
    const base = yield* HttpClient.HttpClient
    return InternalHttpClient.wrapContextHttpClient(base, context, contextOrOptions)
  })
}) as typeof httpClient

/**
 * Layer that provides a context-synced `HttpClient.HttpClient` bound to
 * `context` (or the ambient {@link BrowserContext} service when omitted).
 *
 * **When to use**
 *
 * Provide this layer to `HttpApiClient.make(...)`, `RpcClient`, or any Effect
 * program that yields `HttpClient.HttpClient` so its requests automatically
 * share cookies and headers with the browser session.
 *
 * @see {@link httpClient} to obtain the client directly inside `Effect.gen`
 * @see {@link wrapHttpClient} to wrap an explicit `HttpClient` value
 *
 * @stability experimental
 * @category layers
 * @since 0.4.3
 */
export const layerHttpClient: {
  (options?: HttpClientOptions | undefined): Layer.Layer<
    HttpClient.HttpClient,
    never,
    BrowserContext | HttpClient.HttpClient
  >
  (
    context: BrowserContext,
    options?: HttpClientOptions | undefined
  ): Layer.Layer<HttpClient.HttpClient, never, HttpClient.HttpClient>
} = ((
  contextOrOptions?: BrowserContext | HttpClientOptions | undefined,
  maybeOptions?: HttpClientOptions | undefined
) =>
  isBrowserContext(contextOrOptions)
    ? Layer.effect(HttpClient.HttpClient, httpClient(contextOrOptions, maybeOptions))
    : Layer.effect(HttpClient.HttpClient, httpClient(contextOrOptions))) as typeof layerHttpClient

/**
 * Executes `run` against a temporary cookie-jar `HttpClient` (following
 * redirects hop-by-hop) and captures the resulting cookies into a serializable
 * {@link StorageState} without launching a browser.
 *
 * **When to use**
 *
 * Authenticate once via HTTP API (for example in a shared test fixture) and
 * pass the returned {@link StorageState} to `browser.newContext({ storageState })`,
 * `context.applyStorageState(state)`, or `PlayFixture.open({ storageState })`.
 *
 * **Example** (Capturing an authenticated `StorageState` via HTTP login)
 *
 * ```ts
 * import { Effect } from "effect"
 * import * as HttpBody from "effect/http/HttpBody"
 * import * as HttpClientResponse from "effect/http/HttpClientResponse"
 * import { BrowserContext } from "kurogo"
 *
 * const loginState = BrowserContext.captureStorageState(
 *   (client) =>
 *     client.post("/api/login", {
 *       body: HttpBody.jsonUnsafe({ email: "ada@example.com", password: "secret" })
 *     }).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk)),
 *   { baseUrl: "http://localhost:3000" }
 * )
 * ```
 *
 * @see {@link storageStateFromCookies} to convert an existing Effect cookie jar directly
 *
 * @stability experimental
 * @category http client
 * @since 0.4.3
 */
export const captureStorageState = <A, E, R>(
  run: (client: HttpClient.HttpClient) => Effect.Effect<A, E, R>,
  options?: {
    readonly baseUrl?: string | undefined
    readonly extraHeaders?: Page.HeadersInput | undefined
    readonly maxRedirects?: number | undefined
    readonly origins?: ReadonlyArray<OriginStorageState> | undefined
  } | undefined
): Effect.Effect<StorageState, E, R | HttpClient.HttpClient> => InternalHttpClient.captureStorageState(run, options)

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
