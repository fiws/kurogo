import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Cookies from "effect/http/Cookies"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Headers from "effect/http/Headers"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import type * as BrowserContext from "../BrowserContext.ts"
import type * as BrowserError from "../BrowserError.ts"
import type * as Page from "../Page.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalEncoding from "./encoding.ts"

const DEFAULT_MAX_REDIRECTS = 10
// 9999-12-31T23:59:59Z — upper bound accepted by RFC 6265 4-digit year parsers
const MAX_COOKIE_EXPIRES_MILLIS = 253_402_300_799_000
const RawHttpClientSymbol = Symbol.for("kurogo/internal/RawHttpClient")

const stripIpv6Brackets = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host

const isIpAddress = (host: string): boolean => {
  const bare = stripIpv6Brackets(host)
  return bare.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(bare)
}

const isLoopbackHost = (host: string): boolean => {
  const bare = stripIpv6Brackets(host).toLowerCase()
  return bare === "localhost" || bare.endsWith(".localhost") || bare === "::1" || /^127\.\d+\.\d+\.\d+$/.test(bare)
}

const isTrustworthyUrl = (parsedUrl: URL | undefined): boolean =>
  parsedUrl === undefined || parsedUrl.protocol === "https:" || isLoopbackHost(parsedUrl.hostname)

const formatHostForUrl = (host: string): string => {
  const bare = stripIpv6Brackets(host)
  return bare.includes(":") ? `[${bare}]` : bare
}

const tryParseUrl = (input: string): URL | undefined => {
  try {
    return new URL(input)
  } catch {
    return undefined
  }
}

const sameSiteFromEffect = (
  sameSite: "lax" | "strict" | "none" | undefined
): BrowserContext.CookieSameSite | undefined => {
  switch (sameSite) {
    case "strict":
      return "Strict"
    case "lax":
      return "Lax"
    case "none":
      return "None"
    case undefined:
      return undefined
  }
}

const normalizeCookiePath = (path: string | undefined): string =>
  path !== undefined && path.startsWith("/") ? path : "/"

const normalizeMaxRedirects = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_REDIRECTS
  return Math.max(0, Math.floor(value))
}

const safeDecodeCookieValue = (valueEncoded: string): string => {
  try {
    return decodeURIComponent(valueEncoded)
  } catch {
    return valueEncoded
  }
}

const cloneCookieWithoutExpiry = (raw: Cookies.Cookie): Cookies.Cookie => {
  const clone = Object.create(Object.getPrototypeOf(raw))
  const nextOptions = raw.options !== undefined
    ? { ...raw.options, expires: undefined, maxAge: undefined }
    : undefined
  return Object.assign(clone, raw, { options: nextOptions })
}

const isValidPrefixedCookie = (
  raw: Cookies.Cookie,
  secure: boolean,
  hostOnly: boolean,
  path: string,
  parsedUrl: URL | undefined
): boolean => {
  const lower = raw.name.toLowerCase()
  if (lower.startsWith("__secure-")) {
    return secure && isTrustworthyUrl(parsedUrl)
  }
  if (lower.startsWith("__host-")) {
    if (!secure || !isTrustworthyUrl(parsedUrl) || !hostOnly || path !== "/") {
      return false
    }
    // RFC 6265bis §5.4: raw Set-Cookie headers with __Host- must omit Domain and specify Path=/
    if (parsedUrl !== undefined) {
      if (raw.options?.domain !== undefined || raw.options?.path !== "/") {
        return false
      }
    }
    return true
  }
  return true
}

/** @internal */
export const unwrapRawHttpClient = <E, R>(
  client: HttpClient.HttpClient.With<E, R>
): HttpClient.HttpClient.With<E, R> => {
  let current: unknown = client
  const seen = new Set<unknown>()
  while (
    typeof current === "object" &&
    current !== null &&
    Object.prototype.hasOwnProperty.call(current, RawHttpClientSymbol) &&
    !seen.has(current)
  ) {
    seen.add(current)
    current = (current as Record<PropertyKey, unknown>)[RawHttpClientSymbol]
  }
  return current as HttpClient.HttpClient.With<E, R>
}

/** @internal */
export const markRawHttpClient = <E, R>(
  wrapped: HttpClient.HttpClient.With<E, R>,
  raw: HttpClient.HttpClient.With<any, any>
): HttpClient.HttpClient.With<E, R> => {
  Object.defineProperty(wrapped, RawHttpClientSymbol, {
    value: unwrapRawHttpClient(raw),
    enumerable: false,
    configurable: true
  })
  return wrapped
}

const withManualRedirects = <E, R>(
  client: HttpClient.HttpClient.With<E, R>
): HttpClient.HttpClient.With<E, R> =>
  HttpClient.transformResponse(client, (effect) =>
    Effect.flatMap(Effect.context<R>(), (context) => {
      const existing = Context.getOrUndefined(context, FetchHttpClient.RequestInit)
      const nextInit: globalThis.RequestInit = existing !== undefined
        ? {
          ...existing,
          redirect: existing.redirect === "error" ? "error" : "manual"
        }
        : { redirect: "manual" }
      return Effect.provideContext(effect, Context.add(context, FetchHttpClient.RequestInit, nextInit))
    }))

/** @internal */
export const ambientHttpClient: HttpClient.HttpClient.With<
  HttpClientError.HttpClientError,
  HttpClient.HttpClient
> = HttpClient.makeWith<
  HttpClientError.HttpClientError,
  HttpClient.HttpClient,
  HttpClientError.HttpClientError,
  HttpClient.HttpClient
>(
  (requestEffect) =>
    Effect.flatMap(HttpClient.HttpClient, (client) => {
      const raw = unwrapRawHttpClient(client)
      return Effect.flatMap(requestEffect, (request) => raw.postprocess(Effect.succeed(request)))
    }),
  (request) => Effect.flatMap(HttpClient.HttpClient, (client) => unwrapRawHttpClient(client).preprocess(request))
)

/** @internal */
export const cookiesToEffect = (
  cookies: ReadonlyArray<BrowserContext.Cookie>
): ReadonlyArray<Cookies.Cookie> => {
  const result: Array<Cookies.Cookie> = []
  for (const cookie of cookies) {
    if (cookie.name.length === 0) continue
    const hasLeadingDot = cookie.domain.startsWith(".")
    const bareDomain = stripIpv6Brackets((hasLeadingDot ? cookie.domain.slice(1) : cookie.domain).trim().toLowerCase())
    if (bareDomain.length === 0) continue

    const isDomainCookie = hasLeadingDot && !isIpAddress(bareDomain) && bareDomain.includes(".")
    const host = formatHostForUrl(bareDomain)
    const syntheticUrl = `https://${host}/`
    const path = normalizeCookiePath(cookie.path)

    // Serialize safe placeholder value/path so `;` or surrounding spaces in stored browser cookies
    // cannot inject attributes or get trimmed by Set-Cookie parsing; restore exact fields below.
    const parts: Array<string> = [`${cookie.name}=x`]
    if (isDomainCookie) {
      parts.push(`Domain=${bareDomain}`)
    }
    parts.push("Path=/")
    if (cookie.expires !== undefined && Number.isFinite(cookie.expires) && cookie.expires >= 0) {
      const millis = Math.min(Math.floor(cookie.expires * 1000), MAX_COOKIE_EXPIRES_MILLIS)
      parts.push(`Expires=${DateTime.toDateUtc(DateTime.makeUnsafe(millis)).toUTCString()}`)
    }
    if (cookie.httpOnly) parts.push("HttpOnly")
    if (cookie.secure) parts.push("Secure")
    if (cookie.sameSite !== undefined) parts.push(`SameSite=${cookie.sameSite}`)

    const parsed = Cookies.fromSetCookie(parts.join("; "))
    const scoped = Cookies.mergeIntoArray([], syntheticUrl, parsed, -Infinity)
    if (scoped.length > 0) {
      const base = scoped[0]
      const cloned = Object.create(Object.getPrototypeOf(base))
      Object.assign(cloned, base, {
        value: safeDecodeCookieValue(cookie.value),
        valueEncoded: cookie.value,
        options: {
          ...base.options,
          path
        }
      })
      result.push(cloned as Cookies.Cookie)
    }
  }
  return result
}

type CookieSyncOp =
  | {
    readonly _tag: "Set"
    readonly cookie: BrowserContext.Cookie
    readonly setInput: BrowserContext.SetCookieInput
  }
  | {
    readonly _tag: "Delete"
    readonly name: string
    readonly domain: string
    readonly path: string
  }

const buildCookiePair = (
  raw: Cookies.Cookie,
  bareDomain: string,
  hostOnly: boolean,
  path: string,
  expiresMillis: number | undefined,
  parsedUrl: URL | undefined
): {
  readonly cookie: BrowserContext.Cookie
  readonly setInput: BrowserContext.SetCookieInput
} => {
  const effectiveHostOnly = hostOnly || isIpAddress(bareDomain) || !bareDomain.includes(".")
  const httpOnly = Boolean(raw.options?.httpOnly)
  const secure = Boolean(raw.options?.secure)
  const sameSite = sameSiteFromEffect(raw.options?.sameSite)
  const expiresSec = expiresMillis !== undefined && Number.isFinite(expiresMillis)
    ? Math.ceil(expiresMillis / 1000)
    : undefined
  const cookieDomain = effectiveHostOnly ? bareDomain : `.${bareDomain}`

  const cookie: BrowserContext.Cookie = {
    name: raw.name,
    value: raw.valueEncoded,
    domain: cookieDomain,
    path,
    ...(expiresSec !== undefined ? { expires: expiresSec } : {}),
    httpOnly,
    secure,
    ...(sameSite !== undefined ? { sameSite } : {})
  }

  const originUrl = effectiveHostOnly
    ? parsedUrl !== undefined
      ? `${parsedUrl.origin}/`
      : `${secure ? "https" : "http"}://${formatHostForUrl(bareDomain)}/`
    : undefined

  const setInput: BrowserContext.SetCookieInput = {
    name: raw.name,
    value: raw.valueEncoded,
    ...(originUrl !== undefined ? { url: originUrl } : { domain: cookieDomain }),
    path,
    ...(expiresSec !== undefined ? { expires: expiresSec } : {}),
    httpOnly,
    secure,
    ...(sameSite !== undefined ? { sameSite } : {})
  }

  return { cookie, setInput }
}

const computeCookieSyncOps = (
  cookies: Cookies.Cookies | ReadonlyArray<Cookies.Cookie>,
  url: string | undefined,
  now: number
): ReadonlyArray<CookieSyncOp> => {
  const list = Cookies.isCookies(cookies) ? cookies.cookies : cookies
  const parsedUrl = url !== undefined ? tryParseUrl(url) : undefined
  const ordered = new Map<string, CookieSyncOp>()

  const recordOp = (key: string, op: CookieSyncOp): void => {
    ordered.delete(key)
    ordered.set(key, op)
  }

  for (const raw of list) {
    if (parsedUrl !== undefined) {
      const live = Cookies.mergeIntoArray([], parsedUrl.href, Cookies.fromIterable([raw]), now)
      if (live.length === 1) {
        const scoped = live[0]
        const bareDomain = stripIpv6Brackets(
          (scoped.options?.domain ?? parsedUrl.hostname).replace(/^\./, "").trim().toLowerCase()
        )
        if (bareDomain.length === 0) continue
        const hostOnly = scoped.options?.hostOnly === true || isIpAddress(bareDomain) || !bareDomain.includes(".")
        const path = normalizeCookiePath(scoped.options?.path)
        const secure = Boolean(scoped.options?.secure)
        if (!isValidPrefixedCookie(raw, secure, hostOnly, path, parsedUrl)) continue
        const { cookie, setInput } = buildCookiePair(
          scoped,
          bareDomain,
          hostOnly,
          path,
          scoped.options?.expires?.getTime(),
          parsedUrl
        )
        recordOp(`${cookie.name}\0${cookie.domain}\0${cookie.path}`, { _tag: "Set", cookie, setInput })
        continue
      }

      // Dropped by mergeIntoArray: distinguish validly scoped expired cookies from rejected cross-domain cookies.
      const probed = Cookies.mergeIntoArray(
        [],
        parsedUrl.href,
        Cookies.fromIterable([cloneCookieWithoutExpiry(raw)]),
        now
      )
      if (probed.length === 1) {
        const p = probed[0]
        const bareDomain = stripIpv6Brackets(
          (p.options?.domain ?? parsedUrl.hostname).replace(/^\./, "").trim().toLowerCase()
        )
        if (bareDomain.length === 0) continue
        const hostOnly = p.options?.hostOnly === true || isIpAddress(bareDomain) || !bareDomain.includes(".")
        const path = normalizeCookiePath(p.options?.path)
        const secure = Boolean(p.options?.secure)
        if (!isValidPrefixedCookie(raw, secure, hostOnly, path, parsedUrl)) continue
        const domain = hostOnly ? bareDomain : `.${bareDomain}`
        recordOp(`${p.name}\0${domain}\0${path}`, { _tag: "Delete", name: p.name, domain, path })
      }
      continue
    }

    const rawDomain = raw.options?.domain?.trim()
    if (rawDomain === undefined || rawDomain.length === 0) continue
    const explicitLeadingDot = rawDomain.startsWith(".")
    const bareDomain = stripIpv6Brackets((explicitLeadingDot ? rawDomain.slice(1) : rawDomain).toLowerCase())
    if (bareDomain.length === 0) continue
    const hostOnly = raw.options?.hostOnly === true ||
      isIpAddress(bareDomain) ||
      !bareDomain.includes(".")
    const path = normalizeCookiePath(raw.options?.path)
    const secure = Boolean(raw.options?.secure)
    if (!isValidPrefixedCookie(raw, secure, hostOnly, path, undefined)) continue

    let expiresMillis: number | undefined = raw.options?.expires?.getTime()
    if (raw.options?.maxAge !== undefined) {
      const maxAgeMs = Duration.toMillis(Duration.fromInputUnsafe(raw.options.maxAge))
      expiresMillis = Math.max(-MAX_COOKIE_EXPIRES_MILLIS, Math.min(MAX_COOKIE_EXPIRES_MILLIS, now + maxAgeMs))
    }

    if (expiresMillis !== undefined && Number.isFinite(expiresMillis) && expiresMillis <= now) {
      const domain = hostOnly ? bareDomain : `.${bareDomain}`
      recordOp(`${raw.name}\0${domain}\0${path}`, { _tag: "Delete", name: raw.name, domain, path })
      continue
    }

    const { cookie, setInput } = buildCookiePair(raw, bareDomain, hostOnly, path, expiresMillis, undefined)
    recordOp(`${cookie.name}\0${cookie.domain}\0${cookie.path}`, { _tag: "Set", cookie, setInput })
  }

  return Array.from(ordered.values())
}

/** @internal */
export const cookiesFromEffect = (
  cookies: Cookies.Cookies | ReadonlyArray<Cookies.Cookie>,
  options?: {
    readonly url?: string | undefined
    readonly now?: number | undefined
  } | undefined
): ReadonlyArray<BrowserContext.SetCookieInput> => {
  const ops = computeCookieSyncOps(
    cookies,
    options?.url,
    options?.now ?? DateTime.toEpochMillis(DateTime.nowUnsafe())
  )
  const result: Array<BrowserContext.SetCookieInput> = []
  for (const op of ops) {
    if (op._tag === "Set") {
      result.push(op.setInput)
    }
  }
  return result
}

/** @internal */
export const storageStateFromCookies = (
  cookies: Cookies.Cookies | ReadonlyArray<Cookies.Cookie>,
  options?: {
    readonly url?: string | undefined
    readonly origins?: ReadonlyArray<BrowserContext.OriginStorageState> | undefined
    readonly now?: number | undefined
  } | undefined
): BrowserContext.StorageState => {
  const ops = computeCookieSyncOps(
    cookies,
    options?.url,
    options?.now ?? DateTime.toEpochMillis(DateTime.nowUnsafe())
  )
  const result: Array<BrowserContext.Cookie> = []
  for (const op of ops) {
    if (op._tag === "Set") {
      result.push(op.cookie)
    }
  }
  return {
    cookies: result,
    origins: options?.origins ? [...options.origins] : []
  }
}

/** @internal */
export const cookieHeader = Effect.fnUntraced(function*(
  context: BrowserContext.BrowserContext,
  url: string | URL
): Effect.fn.Return<Option.Option<string>, BrowserError.BrowserError> {
  const targetUrl = typeof url === "string" ? url : url.href
  const now = yield* Clock.currentTimeMillis
  const browserCookies = yield* context.cookies([targetUrl])
  if (browserCookies.length === 0) return Option.none()
  const effectCookies = cookiesToEffect(browserCookies)
  const header = Cookies.toRequestCookieHeader(effectCookies, targetUrl, now)
  return Option.fromUndefinedOr(header)
})

const mergeCookieHeader = (
  existingHeader: string | undefined,
  browserHeader: string | undefined
): string | undefined => {
  if (browserHeader === undefined) return existingHeader
  if (existingHeader === undefined || existingHeader.trim().length === 0) return browserHeader
  const explicitPairs: Array<string> = []
  const overriddenNames = new Set<string>()
  for (const segment of existingHeader.split(";")) {
    const trimmed = segment.trim()
    if (trimmed.length === 0) continue
    explicitPairs.push(trimmed)
    const eq = trimmed.indexOf("=")
    if (eq > 0) {
      overriddenNames.add(trimmed.slice(0, eq).trim())
    }
  }
  if (explicitPairs.length === 0) return browserHeader
  const merged: Array<string> = []
  for (const segment of browserHeader.split(";")) {
    const trimmed = segment.trim()
    if (trimmed.length === 0) continue
    const eq = trimmed.indexOf("=")
    const name = eq > 0 ? trimmed.slice(0, eq).trim() : trimmed
    if (!overriddenNames.has(name)) {
      merged.push(trimmed)
    }
  }
  merged.push(...explicitPairs)
  return merged.join("; ")
}

/** @internal */
export const resolveRequestWithBaseUrl = (
  request: HttpClientRequest.HttpClientRequest,
  baseUrl: string | undefined
): HttpClientRequest.HttpClientRequest => {
  if (baseUrl === undefined) return request
  const resolved = InternalEncoding.resolveUrl(request.url, baseUrl)
  if (resolved === request.url) return request
  return HttpClientRequest.makeWith(
    request.method,
    resolved,
    request.urlParams,
    request.hash,
    request.headers,
    request.body
  )
}

const applyDefaultHeaders = (
  request: HttpClientRequest.HttpClientRequest,
  defaults: ReadonlyArray<Page.HeadersInput | undefined>
): HttpClientRequest.HttpClientRequest => {
  let mergedDefaults = Headers.empty
  let hasAny = false
  for (const input of defaults) {
    if (input === undefined) continue
    const parsed = InternalEncoding.headersFromInput(input)
    if (Object.keys(parsed).length > 0) {
      mergedDefaults = Headers.merge(mergedDefaults, parsed)
      hasAny = true
    }
  }
  if (!hasAny) return request
  const headers = Headers.merge(mergedDefaults, request.headers)
  return HttpClientRequest.makeWith(
    request.method,
    request.url,
    request.urlParams,
    request.hash,
    headers,
    request.body
  )
}

const mapBrowserErrorToHttp = (
  request: HttpClientRequest.HttpClientRequest
) =>
(error: BrowserError.BrowserError): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({
      request,
      description: error.message,
      cause: error
    })
  })

const syncResponseCookiesToContext = Effect.fnUntraced(function*(
  context: BrowserContext.BrowserContext,
  request: HttpClientRequest.HttpClientRequest,
  responseUrl: string | undefined,
  responseCookies: Cookies.Cookies
): Effect.fn.Return<void, HttpClientError.HttpClientError> {
  if (Cookies.isEmpty(responseCookies) || responseUrl === undefined || responseUrl.length === 0) {
    return
  }
  const now = yield* Clock.currentTimeMillis
  const ops = computeCookieSyncOps(responseCookies, responseUrl, now)
  if (ops.length === 0) return

  const toSet: Array<BrowserContext.SetCookieInput> = []
  const flushSets = () =>
    toSet.length === 0
      ? Effect.void
      : Effect.suspend(() => {
        const batch = toSet.splice(0, toSet.length)
        return context.setCookies(batch)
      })

  yield* Effect.gen(function*() {
    for (const op of ops) {
      if (op._tag === "Set") {
        toSet.push(op.setInput)
      } else {
        yield* flushSets()
        yield* context.clearCookies({
          name: op.name,
          domain: op.domain,
          path: op.path
        })
      }
    }
    yield* flushSets()
  }).pipe(Effect.mapError(mapBrowserErrorToHttp(request)))
})

/** @internal */
export interface WrapContextHttpClientOptions extends BrowserContext.HttpClientOptions {
  readonly getPageExtraHeaders?: (() => Page.HeadersInput | undefined) | undefined
}

/** @internal */
export const wrapContextHttpClient = <E, R>(
  client: HttpClient.HttpClient.With<E, R>,
  context: BrowserContext.BrowserContext,
  options?: WrapContextHttpClientOptions | undefined
): HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, R> => {
  const rawClient = unwrapRawHttpClient(client)
  const driver = InternalDrivers.getContextDriverOption(context)
  const effectiveBaseUrl = options?.baseUrl ?? driver?.baseUrl
  const maxRedirects = normalizeMaxRedirects(options?.maxRedirects)
  const inheritUserAgent = options?.inheritUserAgent !== false
  const syncCookies = options?.syncCookies !== false

  const manualClient = withManualRedirects(rawClient)

  const perHopClient: HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, R> = HttpClient.makeWith(
    (requestEffect) =>
      Effect.flatMap(requestEffect, (req) =>
        Effect.gen(function*() {
          const resolvedUrlOpt = HttpClientRequest.toUrl(req)
          let outbound = req
          if (Option.isSome(resolvedUrlOpt)) {
            const browserCookieOpt = yield* cookieHeader(context, resolvedUrlOpt.value).pipe(
              Effect.mapError(mapBrowserErrorToHttp(req))
            )
            const mergedCookie = mergeCookieHeader(req.headers.cookie, Option.getOrUndefined(browserCookieOpt))
            if (mergedCookie !== undefined && mergedCookie !== req.headers.cookie) {
              outbound = HttpClientRequest.setHeader(req, "cookie", mergedCookie)
            }
          }
          const response = yield* manualClient.postprocess(Effect.succeed(outbound))
          if (syncCookies && !Cookies.isEmpty(response.cookies)) {
            const responseUrl = response.url.length > 0
              ? response.url
              : Option.isSome(resolvedUrlOpt)
              ? resolvedUrlOpt.value.href
              : undefined
            yield* syncResponseCookiesToContext(context, req, responseUrl, response.cookies)
          }
          return response
        })),
    manualClient.preprocess
  )

  const withRedirects: HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, R> = maxRedirects > 0
    ? HttpClient.followRedirects(perHopClient, maxRedirects)
    : perHopClient

  const prepareRequest = (req: HttpClientRequest.HttpClientRequest): HttpClientRequest.HttpClientRequest => {
    const withUrl = resolveRequestWithBaseUrl(req, effectiveBaseUrl)
    const userAgentDefault = inheritUserAgent && driver?.userAgent !== undefined
      ? { "user-agent": driver.userAgent }
      : undefined
    const pageHeaders = options?.getPageExtraHeaders?.()
    const baseExtraHeaders = pageHeaders !== undefined ? pageHeaders : driver?.extraHeaders
    return applyDefaultHeaders(withUrl, [userAgentDefault, baseExtraHeaders, options?.extraHeaders])
  }

  const wrapped = HttpClient.makeWith(
    (requestEffect) => withRedirects.postprocess(Effect.map(requestEffect, prepareRequest)),
    withRedirects.preprocess
  )

  return markRawHttpClient(wrapped, rawClient)
}

/** @internal */
export const wrapBaseUrlHttpClient = <E, R>(
  client: HttpClient.HttpClient.With<E, R>,
  options: {
    readonly baseUrl?: string | undefined
    readonly extraHeaders?: Page.HeadersInput | undefined
    readonly maxRedirects?: number | undefined
  }
): HttpClient.HttpClient.With<E, R> => {
  const maxRedirects = options.maxRedirects !== undefined
    ? normalizeMaxRedirects(options.maxRedirects)
    : undefined

  const innerClient = maxRedirects !== undefined
    ? maxRedirects > 0
      ? HttpClient.followRedirects(withManualRedirects(client), maxRedirects)
      : withManualRedirects(client)
    : client

  const prepareRequest = (req: HttpClientRequest.HttpClientRequest): HttpClientRequest.HttpClientRequest => {
    const withUrl = resolveRequestWithBaseUrl(req, options.baseUrl)
    return applyDefaultHeaders(withUrl, [options.extraHeaders])
  }

  return HttpClient.makeWith(
    (requestEffect) => innerClient.postprocess(Effect.map(requestEffect, prepareRequest)),
    innerClient.preprocess
  )
}

/** @internal */
export const captureStorageState = Effect.fnUntraced(function*<A, E, R>(
  run: (client: HttpClient.HttpClient) => Effect.Effect<A, E, R>,
  options?: {
    readonly baseUrl?: string | undefined
    readonly extraHeaders?: Page.HeadersInput | undefined
    readonly maxRedirects?: number | undefined
    readonly origins?: ReadonlyArray<BrowserContext.OriginStorageState> | undefined
  } | undefined
): Effect.fn.Return<BrowserContext.StorageState, E, R | HttpClient.HttpClient> {
  const baseClient = unwrapRawHttpClient(yield* HttpClient.HttpClient)
  const jar = yield* Ref.make<ReadonlyArray<Cookies.Cookie>>([])
  const maxRedirects = normalizeMaxRedirects(options?.maxRedirects)
  const manualClient = withManualRedirects(baseClient)

  const jarPerHopClient: HttpClient.HttpClient = HttpClient.makeWith(
    (requestEffect) =>
      Effect.flatMap(requestEffect, (req) =>
        Effect.gen(function*() {
          const resolvedUrlOpt = HttpClientRequest.toUrl(req)
          let outbound = req
          if (Option.isSome(resolvedUrlOpt)) {
            const now = yield* Clock.currentTimeMillis
            const stored = yield* Ref.get(jar)
            const jarHeader = Cookies.toRequestCookieHeader(stored, resolvedUrlOpt.value.href, now)
            const merged = mergeCookieHeader(req.headers.cookie, jarHeader)
            if (merged !== undefined && merged !== req.headers.cookie) {
              outbound = HttpClientRequest.setHeader(req, "cookie", merged)
            }
          }
          const response = yield* manualClient.postprocess(Effect.succeed(outbound))
          if (!Cookies.isEmpty(response.cookies)) {
            const responseUrl = response.url.length > 0
              ? response.url
              : Option.isSome(resolvedUrlOpt)
              ? resolvedUrlOpt.value.href
              : undefined
            if (responseUrl !== undefined && responseUrl.length > 0) {
              const now = yield* Clock.currentTimeMillis
              const parsedResponseUrl = tryParseUrl(responseUrl)
              const filteredCookies = response.cookies.cookies.filter((c) => {
                if (parsedResponseUrl === undefined) return true
                const probed = Cookies.mergeIntoArray(
                  [],
                  parsedResponseUrl.href,
                  Cookies.fromIterable([cloneCookieWithoutExpiry(c)]),
                  now
                )
                if (probed.length !== 1) return false
                const p = probed[0]
                const bare = stripIpv6Brackets(
                  (p.options?.domain ?? parsedResponseUrl.hostname).replace(/^\./, "").trim().toLowerCase()
                )
                const hostOnly = p.options?.hostOnly === true || isIpAddress(bare) || !bare.includes(".")
                const path = normalizeCookiePath(p.options?.path)
                return isValidPrefixedCookie(c, Boolean(p.options?.secure), hostOnly, path, parsedResponseUrl)
              })
              if (filteredCookies.length > 0) {
                yield* Ref.update(
                  jar,
                  (current) => Cookies.mergeIntoArray(current, responseUrl, Cookies.fromIterable(filteredCookies), now)
                )
              }
            }
          }
          return response
        })),
    manualClient.preprocess
  )

  const redirectClient = maxRedirects > 0
    ? HttpClient.followRedirects(jarPerHopClient, maxRedirects)
    : jarPerHopClient

  const client = HttpClient.makeWith(
    (requestEffect) =>
      redirectClient.postprocess(
        Effect.map(requestEffect, (req) =>
          applyDefaultHeaders(resolveRequestWithBaseUrl(req, options?.baseUrl), [options?.extraHeaders]))
      ),
    redirectClient.preprocess
  )

  yield* run(client)
  const now = yield* Clock.currentTimeMillis
  const captured = yield* Ref.get(jar)
  return storageStateFromCookies(captured, {
    ...(options?.origins !== undefined ? { origins: options.origins } : {}),
    now
  })
})
