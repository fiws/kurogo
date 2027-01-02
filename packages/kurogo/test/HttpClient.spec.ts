import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { Cause, Context, Effect, Exit, Layer, Option, Redacted, Schema } from "effect"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as Cookies from "effect/http/Cookies"
import type * as Headers from "effect/http/Headers"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserContext, BrowserError, BrowserPool, Locator } from "kurogo"
import { AppServer, Fixture, Play, PlayFixture, Spec } from "kurogo/testing"
import * as NodeHttp from "node:http"
import {
  makeCdpNavigationHandler,
  makeLocalHttpServer,
  makeMockBidiBrowser,
  makeMockBrowser,
  type MockCdpHandler
} from "./fixtures.ts"

interface StoredMockCookie {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  size: number
  httpOnly: boolean
  secure: boolean
  session: boolean
  sameSite?: string | undefined
}

const makeCookieStatefulMockBrowser = (extra?: MockCdpHandler) => {
  const storeByContext = new Map<string, Array<StoredMockCookie>>()
  const getStore = (contextId?: string): Array<StoredMockCookie> => {
    const key = contextId ?? "default"
    let list = storeByContext.get(key)
    if (list === undefined) {
      list = []
      storeByContext.set(key, list)
    }
    return list
  }

  const navHandler = makeCdpNavigationHandler({ handleSetContent: true })

  return makeMockBrowser((cmd, pushEvent) => {
    const extraRes = extra?.(cmd, pushEvent)
    if (extraRes !== undefined) return extraRes
    if (cmd.method === "Storage.getCookies") {
      const ctxId = typeof cmd.params?.browserContextId === "string" ? cmd.params.browserContextId : undefined
      return { result: { cookies: [...getStore(ctxId)] } }
    }
    if (cmd.method === "Storage.setCookies") {
      const ctxId = typeof cmd.params?.browserContextId === "string" ? cmd.params.browserContextId : undefined
      const list = getStore(ctxId)
      const incoming = Array.isArray(cmd.params?.cookies)
        ? (cmd.params.cookies as ReadonlyArray<Record<string, unknown>>)
        : []
      for (const raw of incoming) {
        const name = String(raw.name ?? "")
        const value = String(raw.value ?? "")
        let domain = typeof raw.domain === "string" ? raw.domain : ""
        let path = typeof raw.path === "string" ? raw.path : "/"
        let secure = Boolean(raw.secure)
        if (domain.length === 0 && typeof raw.url === "string") {
          const parsed = new URL(raw.url)
          domain = parsed.hostname
          if (typeof raw.path !== "string") {
            path = parsed.pathname.length > 0 ? parsed.pathname : "/"
          }
          if (raw.secure === undefined) {
            secure = parsed.protocol === "https:"
          }
        }
        const expires = typeof raw.expires === "number" ? raw.expires : -1
        const next: StoredMockCookie = {
          name,
          value,
          domain,
          path,
          expires,
          size: name.length + value.length,
          httpOnly: Boolean(raw.httpOnly),
          secure,
          session: expires < 0,
          ...(typeof raw.sameSite === "string" ? { sameSite: raw.sameSite } : {})
        }
        const idx = list.findIndex((c) => c.name === next.name && c.domain === next.domain && c.path === next.path)
        if (idx >= 0) {
          list[idx] = next
        } else {
          list.push(next)
        }
      }
      return { result: {} }
    }
    if (cmd.method === "Storage.clearCookies") {
      const ctxId = typeof cmd.params?.browserContextId === "string" ? cmd.params.browserContextId : undefined
      getStore(ctxId).length = 0
      return { result: {} }
    }
    return navHandler(cmd, pushEvent)
  })
}

const makeTestHttpClient = (
  handler: (
    request: HttpClientRequest.HttpClientRequest,
    url: URL
  ) =>
    | Effect.Effect<Response, HttpClientError.HttpClientError>
    | Response
): HttpClient.HttpClient =>
  HttpClient.make((request, url) => {
    const out = handler(request, url)
    if (Effect.isEffect(out)) {
      return Effect.map(out, (res) => HttpClientResponse.fromWeb(request, res))
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, out))
  })

const parseCookieHeader = (header: string | undefined): Record<string, string> => {
  const result: Record<string, string> = {}
  if (header === undefined) return result
  for (const part of header.split(";")) {
    const trimmed = part.trim()
    if (trimmed.length === 0) continue
    const eq = trimmed.indexOf("=")
    if (eq > 0) {
      result[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
    }
  }
  return result
}

const readBody = (req: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })

const TestAuthApi = HttpApi.make("testAuth").add(
  HttpApiGroup.make("auth").add(
    HttpApiEndpoint.post("login", "/api/login", {
      payload: Schema.Struct({ user: Schema.String }),
      success: Schema.Struct({ ok: Schema.Boolean, user: Schema.String })
    }),
    HttpApiEndpoint.get("me", "/api/me", {
      success: Schema.Struct({ user: Schema.String })
    })
  )
)

const handleAuthAppRequest = (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse): void => {
  const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1")
  const cookies = parseCookieHeader(req.headers.cookie)

  if (req.method === "POST" && reqUrl.pathname === "/api/login") {
    void readBody(req).then((raw) => {
      let user = "alice"
      if (raw.length > 0) {
        try {
          const parsed = JSON.parse(raw) as { readonly user?: string }
          if (typeof parsed.user === "string" && parsed.user.length > 0) {
            user = parsed.user
          }
        } catch {
          // keep default
        }
      }
      const token = `s%3A${user}.sig`
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": `sid=${token}; Path=/; HttpOnly; SameSite=Lax`
      })
      res.end(JSON.stringify({ ok: true, user }))
    })
    return
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/logout") {
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
    })
    res.end(JSON.stringify({ ok: true }))
    return
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/me") {
    const sid = cookies.sid
    if (sid === undefined || !sid.startsWith("s%3A")) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "unauthorized" }))
      return
    }
    const user = sid.slice(4, sid.lastIndexOf(".sig"))
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({
      user,
      rawSid: sid,
      customHeader: req.headers["x-test"] ?? null,
      pageHeader: req.headers["x-page"] ?? null,
      userAgent: req.headers["user-agent"] ?? null
    }))
    return
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/slow") {
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ slow: true }))
      }
    }, 600)
    res.on("close", () => clearTimeout(timer))
    return
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/redirect-login") {
    res.writeHead(302, {
      location: "/api/redirect-step2",
      "set-cookie": [
        "old=dropme; Path=/",
        "hop1=val%3D1; Path=/; HttpOnly"
      ]
    })
    res.end()
    return
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/redirect-step2") {
    res.writeHead(302, {
      location: "/api/redirect-done",
      "set-cookie": [
        "old=; Path=/; Max-Age=0",
        `hop2=${cookies.hop1 ?? "missing"}; Path=/`
      ]
    })
    res.end()
    return
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/redirect-done") {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({
      hop1: cookies.hop1 ?? null,
      hop2: cookies.hop2 ?? null,
      old: cookies.old ?? null
    }))
    return
  }

  res.writeHead(404, { "content-type": "application/json" })
  res.end(JSON.stringify({ error: "not found" }))
}

const authAppRoutes = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/api/login",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const text = yield* req.text.pipe(Effect.orElseSucceed(() => ""))
      let user = "alice"
      if (text.length > 0) {
        try {
          const parsed = JSON.parse(text) as { readonly user?: string }
          if (typeof parsed.user === "string" && parsed.user.length > 0) {
            user = parsed.user
          }
        } catch {
          // keep default
        }
      }
      const token = `s%3A${user}.sig`
      return HttpServerResponse.jsonUnsafe(
        { ok: true, user },
        { cookies: Cookies.fromSetCookie(`sid=${token}; Path=/; HttpOnly; SameSite=Lax`) }
      )
    })
  ),
  HttpRouter.add(
    "POST",
    "/api/logout",
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { ok: true },
        { cookies: Cookies.fromSetCookie("sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax") }
      )
    )
  ),
  HttpRouter.add(
    "GET",
    "/api/me",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const cookies = parseCookieHeader(req.headers.cookie)
      const sid = cookies.sid
      if (sid === undefined || !sid.startsWith("s%3A")) {
        return HttpServerResponse.jsonUnsafe({ error: "unauthorized" }, { status: 401 })
      }
      const user = sid.slice(4, sid.lastIndexOf(".sig"))
      return HttpServerResponse.jsonUnsafe({
        user,
        rawSid: sid,
        customHeader: req.headers["x-test"] ?? null,
        pageHeader: req.headers["x-page"] ?? null,
        userAgent: req.headers["user-agent"] ?? null
      })
    })
  ),
  HttpRouter.add(
    "GET",
    "/api/slow",
    Effect.sleep("600 millis").pipe(Effect.as(HttpServerResponse.jsonUnsafe({ slow: true })))
  ),
  HttpRouter.add(
    "POST",
    "/api/redirect-login",
    Effect.succeed(
      HttpServerResponse.redirect("/api/redirect-step2", {
        status: 302,
        cookies: Cookies.fromSetCookie([
          "old=dropme; Path=/",
          "hop1=val%3D1; Path=/; HttpOnly"
        ])
      })
    )
  ),
  HttpRouter.add(
    "GET",
    "/api/redirect-step2",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const cookies = parseCookieHeader(req.headers.cookie)
      return HttpServerResponse.redirect("/api/redirect-done", {
        status: 302,
        cookies: Cookies.fromSetCookie([
          "old=; Path=/; Max-Age=0",
          `hop2=${cookies.hop1 ?? "missing"}; Path=/`
        ])
      })
    })
  ),
  HttpRouter.add(
    "GET",
    "/api/redirect-done",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const cookies = parseCookieHeader(req.headers.cookie)
      return HttpServerResponse.jsonUnsafe({
        hop1: cookies.hop1 ?? null,
        hop2: cookies.hop2 ?? null,
        old: cookies.old ?? null
      })
    })
  ),
  HttpRouter.add(
    "GET",
    "/account",
    Effect.gen(function*() {
      const req = yield* HttpServerRequest.HttpServerRequest
      const cookies = parseCookieHeader(req.headers.cookie)
      const sid = cookies.sid
      const user = sid !== undefined && sid.startsWith("s%3A")
        ? sid.slice(4, sid.lastIndexOf(".sig"))
        : "anonymous"
      return HttpServerResponse.html(`<!doctype html>
<html>
  <head><title>Account</title></head>
  <body>
    <h1 id="user">${user}</h1>
    <button id="logout" type="button">Log out</button>
    <div id="status">ready</div>
    <script>
      document.getElementById("logout").addEventListener("click", async () => {
        await fetch("/api/logout", { method: "POST" })
        document.getElementById("status").textContent = "logged-out"
      })
    </script>
  </body>
</html>`)
    })
  )
)

const authAppLayer = HttpRouter.serve(authAppRoutes, {
  disableLogger: true,
  disableListenLog: true
}).pipe(
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }))
)

class AdminSession extends Context.Service<AdminSession, BrowserContext.StorageState>()(
  "test/HttpClient/AdminSession"
) {}

const AuthAppFixture = AppServer.inProcess("test/HttpClient/AuthApp", authAppLayer)

const AdminSessionFixture = Fixture.worker(
  "test/HttpClient/AdminSession",
  Layer.effect(
    AdminSession,
    AppServer.captureStorageState((client) =>
      HttpClientRequest.post("/api/login").pipe(
        HttpClientRequest.bodyJsonUnsafe({ user: "admin" }),
        client.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk)
      )
    )
  ),
  { clock: "live" }
).pipe(Fixture.provide(AuthAppFixture))

const ChromiumPoolFixture = PlayFixture.chromium({
  sandbox: !process.env.CI
})

export default Spec.merge([
  Spec.suite("BrowserContext cookie interop", [
    Spec.test("preserves raw encoded values, path boundaries, Secure flag, expiration, and ordering in cookiesToEffect", () =>
      Effect.sync(() => {
        const now = 1_750_000_000_000
        const futureSec = Math.floor((now + 60_000) / 1000)
        const pastSec = Math.floor((now - 60_000) / 1000)

        const browserCookies: ReadonlyArray<BrowserContext.Cookie> = [
          {
            name: "session",
            value: "s%3Aabc.xyz",
            domain: "app.example.com",
            path: "/",
            expires: futureSec,
            httpOnly: true,
            secure: true,
            sameSite: "Lax"
          },
          {
            name: "scoped",
            value: "a=b=c",
            domain: ".example.com",
            path: "/app",
            httpOnly: false,
            secure: false
          },
          {
            name: "expired",
            value: "stale",
            domain: "app.example.com",
            path: "/",
            expires: pastSec,
            httpOnly: false,
            secure: false
          }
        ]

        const effectCookies = BrowserContext.cookiesToEffect(browserCookies)
        Assert.strictEquals(effectCookies.length, 3)
        Assert.strictEquals(effectCookies[0].valueEncoded, "s%3Aabc.xyz")
        Assert.strictEquals(effectCookies[0].options?.hostOnly, true)
        Assert.strictEquals(effectCookies[1].valueEncoded, "a=b=c")
        Assert.isUndefined(effectCookies[1].options?.hostOnly)

        // Longest path first ("/app" before "/"), raw values un-double-encoded, expired excluded
        Assert.strictEquals(
          Cookies.toRequestCookieHeader(effectCookies, "https://app.example.com/app/dashboard", now),
          "scoped=a=b=c; session=s%3Aabc.xyz"
        )
        // Path boundary: "/app2" must NOT match "/app"
        Assert.strictEquals(
          Cookies.toRequestCookieHeader(effectCookies, "https://app.example.com/app2", now),
          "session=s%3Aabc.xyz"
        )
        // Insecure HTTP excludes Secure cookie; subdomain still receives .example.com cookie
        Assert.strictEquals(
          Cookies.toRequestCookieHeader(effectCookies, "http://other.example.com/app", now),
          "scoped=a=b=c"
        )
      })),

    Spec.test("converts Effect Cookies via cookiesFromEffect and storageStateFromCookies with host-only, __Host-, IPv4/IPv6, and cross-domain filtering", () =>
      Effect.sync(() => {
        const now = 1_750_000_000_000
        const setCookieHeaders = [
          "__Host-sid=tok%3D1; Path=/; Secure; HttpOnly; SameSite=Strict",
          "theme=dark; Domain=example.com; Path=/; Max-Age=3600; SameSite=Lax",
          "evil=1; Domain=other.test; Path=/",
          "dead=0; Path=/; Max-Age=0"
        ]
        const parsed = Cookies.fromSetCookie(setCookieHeaders)

        const inputs = BrowserContext.cookiesFromEffect(parsed, {
          url: "https://app.example.com/auth/login",
          now
        })
        Assert.strictEquals(inputs.length, 2)

        const hostCookie = inputs.find((c) => c.name === "__Host-sid")!
        Assert.defined(hostCookie)
        Assert.strictEquals(hostCookie.value, "tok%3D1")
        Assert.strictEquals(hostCookie.url, "https://app.example.com/")
        Assert.isUndefined(hostCookie.domain)
        Assert.strictEquals(hostCookie.path, "/")
        Assert.strictEquals(hostCookie.httpOnly, true)
        Assert.strictEquals(hostCookie.secure, true)
        Assert.strictEquals(hostCookie.sameSite, "Strict")

        const domainCookie = inputs.find((c) => c.name === "theme")!
        Assert.defined(domainCookie)
        Assert.isUndefined(domainCookie.url)
        Assert.strictEquals(domainCookie.domain, ".example.com")
        Assert.strictEquals(domainCookie.path, "/")
        Assert.strictEquals(domainCookie.secure, false)
        Assert.strictEquals(domainCookie.sameSite, "Lax")
        Assert.strictEquals(domainCookie.expires, Math.floor((now + 3_600_000) / 1000))

        // IPv4 & IPv6 host-only URLs
        const ipv4 = BrowserContext.cookiesFromEffect(Cookies.fromSetCookie("sid=v4; Path=/"), {
          url: "http://127.0.0.1:8080/login",
          now
        })
        Assert.strictEquals(ipv4.length, 1)
        Assert.strictEquals(ipv4[0].url, "http://127.0.0.1:8080/")
        Assert.isUndefined(ipv4[0].domain)
        Assert.strictEquals(ipv4[0].secure, false)

        const ipv6 = BrowserContext.cookiesFromEffect(Cookies.fromSetCookie("sid=v6; Path=/"), {
          url: "http://[::1]:8080/login",
          now
        })
        Assert.strictEquals(ipv6.length, 1)
        Assert.strictEquals(ipv6[0].url, "http://[::1]:8080/")
        Assert.isUndefined(ipv6[0].domain)

        // storageStateFromCookies preserves origins and filters expired cookies
        const state = BrowserContext.storageStateFromCookies(parsed, {
          url: "https://app.example.com/auth/login",
          origins: [{ origin: "https://app.example.com", localStorage: [{ name: "k", value: "v" }] }],
          now
        })
        Assert.strictEquals(state.cookies.length, 2)
        Assert.strictEquals(state.cookies[0].domain, "app.example.com")
        Assert.strictEquals(state.cookies[1].domain, ".example.com")
        Assert.equals(state.origins, [
          { origin: "https://app.example.com", localStorage: [{ name: "k", value: "v" }] }
        ])

        // Pre-scoped cookies without url
        const preScoped = BrowserContext.cookiesToEffect(state.cookies)
        const roundTrip = BrowserContext.storageStateFromCookies(preScoped, { now })
        Assert.strictEquals(roundTrip.cookies.length, 2)
        Assert.strictEquals(roundTrip.cookies[0].value, "tok%3D1")
        Assert.strictEquals(roundTrip.cookies[0].domain, "app.example.com")
        Assert.strictEquals(roundTrip.cookies[1].domain, ".example.com")
      })),

    Spec.test("formats Cookie headers via BrowserContext.cookieHeader respecting TestClock and IP matching", () =>
      Effect.gen(function*() {
        const mock = yield* makeCookieStatefulMockBrowser()
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext()
            yield* TestClock.setTime(1_750_000_000_000)

            yield* ctx.setCookies([
              {
                name: "sid",
                value: "s%3A123",
                url: "http://127.0.0.1:8080/",
                path: "/",
                expires: 1_750_000_060,
                httpOnly: true
              },
              {
                name: "bad_ip_sub",
                value: "nope",
                domain: ".0.0.1",
                path: "/"
              },
              {
                name: "v6",
                value: "ok",
                domain: "::1",
                path: "/"
              }
            ])

            const before = yield* BrowserContext.cookieHeader(ctx, "http://127.0.0.1:8080/api")
            Assert.strictEquals(Option.getOrUndefined(before), "sid=s%3A123")

            const v6Header = yield* BrowserContext.cookieHeader(ctx, "http://[::1]:8080/api")
            Assert.strictEquals(Option.getOrUndefined(v6Header), "v6=ok")

            // Advance past expiration -> Option.none()
            yield* TestClock.adjust("2 minutes")
            const after = yield* BrowserContext.cookieHeader(ctx, "http://127.0.0.1:8080/api")
            Assert.isTrue(Option.isNone(after))
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock())))
  ]),

  Spec.suite("BrowserContext HttpClient syncing", [
    Spec.test("resolves baseUrl, merges extraHeaders and userAgent, syncs cookies bidirectionally, and handles expiration/deletion", () =>
      Effect.gen(function*() {
        const mock = yield* makeCookieStatefulMockBrowser()
        const seenRequests: Array<{ readonly url: string; readonly headers: Headers.Headers }> = []

        const fakeClient = makeTestHttpClient((req, url) => {
          seenRequests.push({ url: url.href, headers: req.headers })
          if (url.pathname === "/api/login") {
            const headers = new globalThis.Headers({ "content-type": "application/json" })
            headers.append("set-cookie", "sid=s%3Atoken.1; Path=/; HttpOnly; SameSite=Lax")
            headers.append("set-cookie", "cross=ignored; Domain=evil.test; Path=/")
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
          }
          if (url.pathname === "/api/logout") {
            const headers = new globalThis.Headers({ "content-type": "application/json" })
            headers.append("set-cookie", "sid=; Path=/; Max-Age=0")
            headers.append("set-cookie", "other=; Domain=evil.test; Path=/; Max-Age=0")
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
          }
          return new Response(JSON.stringify({ cookie: req.headers.cookie ?? null }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({
              baseUrl: "https://app.example.com",
              userAgent: "KurogoAgent/1.0",
              extraHeaders: {
                "x-api-key": Redacted.make("secret-key"),
                "x-default": "ctx"
              }
            })

            Assert.strictEquals(ctx.baseUrl, "https://app.example.com")

            // 1. context.request resolves relative URL + preserves urlParams + syncs Set-Cookie to browser context
            const loginRes = yield* ctx.request.post("/api/login", {
              urlParams: { next: "/home" },
              headers: { "x-default": "per-request" }
            })
            Assert.strictEquals(loginRes.status, 200)

            const cookiesAfterLogin = yield* ctx.cookies()
            Assert.strictEquals(cookiesAfterLogin.length, 1)
            Assert.strictEquals(cookiesAfterLogin[0].name, "sid")
            Assert.strictEquals(cookiesAfterLogin[0].value, "s%3Atoken.1")
            Assert.strictEquals(cookiesAfterLogin[0].httpOnly, true)

            // 2. Subsequent request automatically sends synced browser cookie + merges explicit Cookie header
            const meRes = yield* ctx.request.get("/api/me", {
              headers: { cookie: "explicit=1" }
            })
            const meBody = (yield* meRes.json) as { readonly cookie: string }
            Assert.strictEquals(meBody.cookie, "sid=s%3Atoken.1; explicit=1")

            // 3. Explicit Cookie header overrides browser cookie of the same name
            const overrideRes = yield* ctx.request.get("/api/me", {
              headers: { cookie: "sid=override" }
            })
            const overrideBody = (yield* overrideRes.json) as { readonly cookie: string }
            Assert.strictEquals(overrideBody.cookie, "sid=override")

            // 4. Max-Age=0 deletes the matching cookie from context while ignoring cross-domain deletion
            yield* ctx.setCookies([{ name: "other", value: "keep", url: "https://app.example.com/" }])
            yield* ctx.request.post("/api/logout")
            const cookiesAfterLogout = yield* ctx.cookies()
            Assert.equals(cookiesAfterLogout.map((c) => c.name), ["other"])

            // 5. wrapHttpClient data-last with syncCookies: false and inheritUserAgent: false
            const noSyncClient = fakeClient.pipe(
              BrowserContext.wrapHttpClient(ctx, {
                syncCookies: false,
                inheritUserAgent: false,
                extraHeaders: { "x-wrap": "yes" }
              })
            )
            yield* noSyncClient.post("/api/login")
            // sid was NOT written back because syncCookies: false
            Assert.equals((yield* ctx.cookies()).map((c) => c.name), ["other"])

            Assert.strictEquals(seenRequests[0].url, "https://app.example.com/api/login?next=%2Fhome")
            Assert.strictEquals(seenRequests[0].headers["x-api-key"], "secret-key")
            Assert.strictEquals(seenRequests[0].headers["x-default"], "per-request")
            Assert.strictEquals(seenRequests[0].headers["user-agent"], "KurogoAgent/1.0")

            const lastReq = seenRequests[seenRequests.length - 1]
            Assert.strictEquals(lastReq.headers["x-wrap"], "yes")
            Assert.isUndefined(lastReq.headers["user-agent"])
          })
        ).pipe(
          Effect.provide(mock.layer),
          Effect.provideService(HttpClient.HttpClient, fakeClient)
        )
      })),

    Spec.test("supports BrowserContext.httpClient, BrowserContext.layerHttpClient, and maps closed context to TransportError", () =>
      Effect.gen(function*() {
        const mock = yield* makeCookieStatefulMockBrowser()
        const fakeClient = makeTestHttpClient((req) =>
          new Response(JSON.stringify({ cookie: req.headers.cookie ?? null }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        )

        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          let leakedContext: BrowserContext.BrowserContext | undefined = undefined

          yield* Effect.scoped(
            Effect.gen(function*() {
              const ctx = yield* browser.newContext({ baseUrl: "https://svc.example.com" })
              leakedContext = ctx
              yield* ctx.setCookies([{ name: "k", value: "v", url: "https://svc.example.com/" }])

              // Ambient BrowserContext overload of httpClient() and layerHttpClient()
              const fromAmbient = yield* BrowserContext.httpClient().pipe(
                Effect.provideService(BrowserContext.BrowserContext, ctx)
              )
              const r1 = (yield* fromAmbient.get("/check").pipe(Effect.flatMap((r) => r.json))) as {
                readonly cookie: string
              }
              Assert.strictEquals(r1.cookie, "k=v")

              const r2 = (yield* Effect.flatMap(HttpClient.HttpClient, (c) => c.get("/check")).pipe(
                Effect.flatMap((r) => r.json),
                Effect.provide(BrowserContext.layerHttpClient()),
                Effect.provideService(BrowserContext.BrowserContext, ctx)
              )) as { readonly cookie: string }
              Assert.strictEquals(r2.cookie, "k=v")
            })
          )

          // Context is now closed -> context.request fails with HttpClientError(TransportError) wrapping ClosedError
          const exit = yield* Effect.exit(leakedContext!.request.get("/after-close"))
          Assert.isTrue(Exit.isFailure(exit))
          const err = Cause.squash(exit.cause)
          Assert.isTrue(HttpClientError.isHttpClientError(err))
          Assert.strictEquals(err.reason._tag, "TransportError")
          Assert.isTrue(BrowserError.isBrowserError(err.reason.cause))
          Assert.strictEquals(err.reason.cause.reason._tag, "ClosedError")
        }).pipe(
          Effect.provide(mock.layer),
          Effect.provideService(HttpClient.HttpClient, fakeClient)
        )
      })),

    Spec.test("inherits context extraHeaders, userAgent, and page setExtraHeaders on BiDi contexts", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBidiBrowser()
        const seenHeaders: Array<Headers.Headers> = []
        const fakeClient = makeTestHttpClient((req) => {
          seenHeaders.push(req.headers)
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const pool = yield* BrowserPool.fromBrowser(browser, {
              defaultContext: {
                baseUrl: "https://bidi.example.com",
                userAgent: "BidiAgent/1.0",
                extraHeaders: { "x-ctx": Redacted.make("ctx-secret") }
              }
            })

            const play = yield* Play.open(pool)
            Assert.strictEquals(play.page.context.baseUrl, "https://bidi.example.com")
            yield* play.request.get("/one")

            yield* play.page.setExtraHeaders({ "x-page": Redacted.make("page-secret") })
            yield* play.request.get("/two")

            Assert.strictEquals(seenHeaders[0]["user-agent"], "BidiAgent/1.0")
            Assert.strictEquals(seenHeaders[0]["x-ctx"], "ctx-secret")
            Assert.strictEquals(seenHeaders[1]["user-agent"], "BidiAgent/1.0")
            Assert.strictEquals(seenHeaders[1]["x-page"], "page-secret")
            Assert.isUndefined(seenHeaders[1]["x-ctx"])
          })
        ).pipe(
          Effect.provide(mock.layer),
          Effect.provideService(HttpClient.HttpClient, fakeClient)
        )
      })),

    Spec.test("runs ambient HttpClient.mapRequest once before redirects, preserves cookies, and avoids credential leaks or prependUrl corruption", () =>
      Effect.gen(function*() {
        const mock = yield* makeCookieStatefulMockBrowser()
        const seen: Array<
          { readonly url: string; readonly auth: string | undefined; readonly cookie: string | undefined }
        > = []

        const baseTransport = makeTestHttpClient((req, url) => {
          seen.push({
            url: url.href,
            auth: req.headers.authorization,
            cookie: req.headers.cookie
          })
          if (url.hostname === "a.example.test" && url.pathname === "/api/start") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://b.example.test/landing" }
            })
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" }
          })
        })

        // Ambient client adds Authorization, an explicit Cookie, and prependUrl("/api") via mapRequest
        const ambientMiddlewareClient = baseTransport.pipe(
          HttpClient.mapRequest((req) =>
            req.pipe(
              HttpClientRequest.prependUrl("/api"),
              HttpClientRequest.bearerToken("ambient-secret"),
              HttpClientRequest.setHeader("cookie", "ambient=1")
            )
          )
        )

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({ baseUrl: "https://a.example.test" })
            yield* ctx.setCookies([
              { name: "ctxA", value: "fromA", url: "https://a.example.test/" },
              { name: "ctxB", value: "fromB", url: "https://b.example.test/" }
            ])

            const res = yield* ctx.request.get("/start")
            Assert.strictEquals(res.status, 200)
            Assert.strictEquals(seen.length, 2)

            // Hop 1: prependUrl applied once, browser cookie merged with ambient cookie, auth present
            Assert.strictEquals(seen[0].url, "https://a.example.test/api/start")
            Assert.strictEquals(seen[0].auth, "Bearer ambient-secret")
            Assert.strictEquals(seen[0].cookie, "ctxA=fromA; ambient=1")

            // Hop 2 (cross-origin): auth & source cookies stripped (NOT re-injected!), target cookie sent, URL intact
            Assert.strictEquals(seen[1].url, "https://b.example.test/landing")
            Assert.isUndefined(seen[1].auth)
            Assert.strictEquals(seen[1].cookie, "ctxB=fromB")
          })
        ).pipe(
          Effect.provide(mock.layer),
          Effect.provideService(HttpClient.HttpClient, ambientMiddlewareClient)
        )
      })),

    Spec.test("validates RFC 6265bis __Host-/__Secure- prefixes, deletes non-ASCII/IPv6 cookies, preserves special values, and handles single-pass extraHeaders", () =>
      Effect.gen(function*() {
        const setCookiePayloads: Array<ReadonlyArray<Record<string, unknown>>> = []
        const mock = yield* makeCookieStatefulMockBrowser((cmd) => {
          if (cmd.method === "Storage.setCookies") {
            const cookies = (cmd.params?.cookies ?? []) as ReadonlyArray<Record<string, unknown>>
            setCookiePayloads.push(cookies)
          }
          return undefined
        })

        // 1. cookiesToEffect handles .127.0.0.1, year > 9999 expiry, `;` and surrounding spaces
        const specialEffect = BrowserContext.cookiesToEffect([
          {
            name: "ipdot",
            value: " a;b=c ",
            domain: ".127.0.0.1",
            path: "/semi;path",
            expires: 99_999_999_999_999,
            httpOnly: false,
            secure: false
          }
        ])
        Assert.strictEquals(specialEffect.length, 1)
        Assert.strictEquals(specialEffect[0].valueEncoded, " a;b=c ")
        Assert.strictEquals(specialEffect[0].options?.path, "/semi;path")
        Assert.strictEquals(specialEffect[0].options?.hostOnly, true)
        Assert.defined(specialEffect[0].options?.expires)

        // 2. IPv4-mapped IPv6 stays host-only in cookiesFromEffect (both URL-scoped and unbracketed pre-scoped)
        const mappedV6 = BrowserContext.cookiesFromEffect(
          Cookies.fromSetCookie("m=1; Path=/"),
          { url: "http://[::ffff:127.0.0.1]:8080/test", now: 1_750_000_000_000 }
        )
        Assert.strictEquals(mappedV6.length, 1)
        Assert.isUndefined(mappedV6[0].domain)
        Assert.strictEquals(mappedV6[0].url, "http://[::ffff:7f00:1]:8080/")

        const unbracketedMapped = BrowserContext.cookiesToEffect([
          {
            name: "m2",
            value: "1",
            domain: "::ffff:127.0.0.1",
            path: "/",
            httpOnly: false,
            secure: false
          }
        ])
        const unbracketedState = BrowserContext.storageStateFromCookies(unbracketedMapped, {
          now: 1_750_000_000_000
        })
        Assert.strictEquals(unbracketedState.cookies.length, 1)
        Assert.isFalse(unbracketedState.cookies[0].domain.startsWith("."))

        // 3. Single-pass generator extraHeaders, RFC 6265bis prefix filtering, non-ASCII & IPv6 deletion,
        //    and multi-Set-Cookie same-name ordering (Set-then-Delete, Delete-then-Set, distinct paths)
        const seenHeaders: Array<Headers.Headers> = []
        const fakeClient = makeTestHttpClient((req, url) => {
          seenHeaders.push(req.headers)
          if (url.pathname === "/prefixes") {
            const h = new globalThis.Headers()
            h.append("set-cookie", "__Host-good=1; Path=/; Secure; HttpOnly")
            h.append("set-cookie", "__Host-badpath=1; Path=/sub; Secure")
            h.append("set-cookie", "__Host-baddomain=1; Domain=app.example.com; Path=/; Secure")
            h.append("set-cookie", "__Host-nopath=1; Secure")
            h.append("set-cookie", "__Secure-insecure=1; Path=/")
            h.append("set-cookie", "valid=ok; Path=/")
            return new Response("ok", { status: 200, headers: h })
          }
          if (url.pathname === "/bad-delete") {
            const h = new globalThis.Headers()
            h.append("set-cookie", "__Host-good=; Domain=app.example.com; Path=/; Secure; Max-Age=0")
            return new Response("ok", { status: 200, headers: h })
          }
          if (url.pathname === "/multi") {
            const h = new globalThis.Headers()
            h.append("set-cookie", "flip=1; Path=/")
            h.append("set-cookie", "flip=; Path=/; Max-Age=0")
            h.append("set-cookie", "revive=; Path=/; Max-Age=0")
            h.append("set-cookie", "revive=2; Path=/")
            h.append("set-cookie", "same=root; Path=/")
            h.append("set-cookie", "same=sub; Path=/sub")
            return new Response("ok", { status: 200, headers: h })
          }
          if (url.pathname === "/delete-cafe") {
            return new Response("ok", {
              status: 200,
              headers: { "set-cookie": "cafe=; Path=/café; Max-Age=0" }
            })
          }
          if (url.pathname === "/delete-v6") {
            return new Response("ok", {
              status: 200,
              headers: { "set-cookie": "v6=; Path=/; Max-Age=0" }
            })
          }
          return new Response("ok", { status: 200 })
        })

        function* oneShotHeaders(): Iterable<readonly [string, string | Redacted.Redacted<string>]> {
          yield ["x-gen", Redacted.make("gen-secret")]
        }

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({
              baseUrl: "https://app.example.com",
              extraHeaders: oneShotHeaders()
            })

            // Two consecutive requests both receive the snapshotted one-shot generator header
            yield* ctx.request.get("/prefixes")
            yield* ctx.request.get("/bad-delete")
            Assert.strictEquals(seenHeaders[0]["x-gen"], "gen-secret")
            Assert.strictEquals(seenHeaders[1]["x-gen"], "gen-secret")

            // Only valid __Host-good and valid survived; invalid __Host- deletion did NOT delete __Host-good
            Assert.equals(
              (yield* ctx.cookies()).map((c) => c.name).sort(),
              ["__Host-good", "valid"]
            )

            // applyStorageState uses origin url (no domain) for host-only / __Host- cookies
            const capturedState = yield* ctx.storageState
            setCookiePayloads.length = 0
            yield* ctx.applyStorageState(capturedState)
            const hydratedHost = setCookiePayloads.flat().find((c) => c.name === "__Host-good")
            Assert.defined(hydratedHost)
            Assert.strictEquals(hydratedHost.url, "https://app.example.com/")
            Assert.isUndefined(hydratedHost.domain)

            // Multi Set-Cookie same-name ordering & distinct paths
            yield* ctx.clearCookies()
            yield* ctx.request.get("/multi")
            Assert.equals(
              (yield* ctx.cookies()).map((c) => `${c.name}@${c.path}=${c.value}`).sort(),
              ["revive@/=2", "same@/=root", "same@/sub=sub"]
            )

            // Non-ASCII path deletion & unbracketed IPv6 cookie deletion
            yield* ctx.setCookies([
              { name: "cafe", value: "latte", url: "https://app.example.com/", path: "/café" },
              { name: "v6", value: "loopback", domain: "::1", path: "/" }
            ])
            yield* ctx.request.get("/delete-cafe")
            yield* ctx.request.get("http://[::1]:8080/delete-v6")
            const remainingNames = (yield* ctx.cookies()).map((c) => c.name)
            Assert.isFalse(remainingNames.includes("cafe"))
            Assert.isFalse(remainingNames.includes("v6"))
          })
        ).pipe(
          Effect.provide(mock.layer),
          Effect.provideService(HttpClient.HttpClient, fakeClient)
        )
      }))
  ]),

  Spec.suite("Live HTTP redirects, captureStorageState, and HttpApiClient", [
    Spec.test("syncs cookies across multi-hop 302 redirects and honors maxRedirects: 0", () =>
      Effect.scoped(
        Effect.gen(function*() {
          const server = yield* makeLocalHttpServer(handleAuthAppRequest)
          const mock = yield* makeCookieStatefulMockBrowser()

          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({ baseUrl: server.url })

            // Follows /api/redirect-login -> /api/redirect-step2 -> /api/redirect-done,
            // syncing hop1 on hop 1, reading hop1 + clearing old + setting hop2 on hop 2
            const res = yield* ctx.request.post("/api/redirect-login")
            Assert.strictEquals(res.status, 200)
            const body = (yield* res.json) as {
              readonly hop1: string | null
              readonly hop2: string | null
              readonly old: string | null
            }
            Assert.equals(body, { hop1: "val%3D1", hop2: "val%3D1", old: null })

            const ctxCookies = yield* ctx.cookies()
            Assert.equals(
              ctxCookies.map((c) => `${c.name}=${c.value}`).sort(),
              ["hop1=val%3D1", "hop2=val%3D1"]
            )

            // maxRedirects: 0 stops at the 302 even inside BrowserContext.layerHttpClient (no double-wrapping!)
            yield* ctx.clearCookies()
            const firstHop = yield* Effect.flatMap(
              BrowserContext.httpClient(ctx, { maxRedirects: 0 }),
              (noRedirect) => noRedirect.post("/api/redirect-login")
            ).pipe(Effect.provide(BrowserContext.layerHttpClient(ctx)))
            Assert.strictEquals(firstHop.status, 302)
            Assert.equals(
              (yield* ctx.cookies()).map((c) => c.name).sort(),
              ["hop1", "old"]
            )

            // Explicit baseUrl override on BrowserContext.httpClient
            const overrideClient = yield* BrowserContext.httpClient(ctx, { baseUrl: `${server.url}/api/` })
            const loginViaOverride = yield* overrideClient.post("login")
            Assert.strictEquals(loginViaOverride.status, 200)
          }).pipe(Effect.provide(mock.layer))
        })
      )),

    Spec.test(
      "strips authorization and source-origin cookies on cross-origin redirect while sending target-origin cookies",
      () =>
        Effect.scoped(
          Effect.gen(function*() {
            let observedB: { readonly auth: string | undefined; readonly cookie: string | undefined } = {
              auth: undefined,
              cookie: undefined
            }

            const serverB = yield* makeLocalHttpServer((req, res) => {
              observedB = {
                auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
                cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined
              }
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ ok: true }))
            })

            const serverA = yield* makeLocalHttpServer((_req, res) => {
              // Redirect from 127.0.0.1 -> localhost (distinct cookie hostnames)
              res.writeHead(302, { location: `http://localhost:${serverB.port}/landing` })
              res.end()
            })

            const mock = yield* makeCookieStatefulMockBrowser()
            yield* Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext({
                baseUrl: serverA.url,
                extraHeaders: { authorization: Redacted.make("Bearer secret-token") }
              })
              yield* ctx.setCookies([
                { name: "originA", value: "fromA", url: serverA.url },
                { name: "originB", value: "fromB", url: `http://localhost:${serverB.port}/` }
              ])

              const res = yield* ctx.request.get("/bounce")
              Assert.strictEquals(res.status, 200)

              Assert.isUndefined(observedB.auth)
              Assert.strictEquals(observedB.cookie, "originB=fromB")
            }).pipe(Effect.provide(mock.layer))
          })
        )
    ),

    Spec.test(
      "BrowserContext.captureStorageState captures live cookies across redirects and filters expired cookies",
      () =>
        Effect.scoped(
          Effect.gen(function*() {
            const server = yield* makeLocalHttpServer(handleAuthAppRequest)

            const state = yield* BrowserContext.captureStorageState(
              (client) => client.post("/api/redirect-login"),
              {
                baseUrl: server.url,
                origins: [{ origin: server.url, localStorage: [{ name: "theme", value: "dark" }] }]
              }
            )

            Assert.equals(
              state.cookies.map((c) => `${c.name}=${c.value}`).sort(),
              ["hop1=val%3D1", "hop2=val%3D1"]
            )
            Assert.strictEquals(state.cookies.find((c) => c.name === "hop1")?.httpOnly, true)
            Assert.equals(state.origins, [{ origin: server.url, localStorage: [{ name: "theme", value: "dark" }] }])
          })
        )
    ),

    Spec.test(
      "HttpApiClient.make works with BrowserContext.layerHttpClient without explicit baseUrl",
      () =>
        Effect.scoped(
          Effect.gen(function*() {
            const server = yield* makeLocalHttpServer(handleAuthAppRequest)
            const mock = yield* makeCookieStatefulMockBrowser()

            yield* Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const ctx = yield* browser.newContext({ baseUrl: server.url })

              const api = yield* HttpApiClient.make(TestAuthApi).pipe(
                Effect.provide(BrowserContext.layerHttpClient(ctx))
              )

              const login = yield* api.auth.login({ payload: { user: "carol" } })
              Assert.equals(login, { ok: true, user: "carol" })

              // HttpOnly cookie synced into browser context automatically authenticates subsequent API calls
              const me = yield* api.auth.me()
              Assert.equals(me, { user: "carol" })
              Assert.strictEquals((yield* ctx.cookies())[0]?.name, "sid")
            }).pipe(Effect.provide(mock.layer))
          })
        )
    )
  ]),

  Spec.suite("kurogo/testing AppServer & Play HttpClient integration", [
    Spec.test("AppServer.httpClient, AppServer.layerHttpClient, and AppServer.captureStorageState work against AppServer.inProcess", () =>
      Effect.gen(function*() {
        const client = yield* AppServer.httpClient({ extraHeaders: { "x-test": "app-client" } })
        const res = yield* client.post("/api/login")
        Assert.strictEquals(res.status, 200)

        const api = yield* HttpApiClient.make(TestAuthApi).pipe(
          Effect.provide(AppServer.layerHttpClient())
        )
        const login = yield* api.auth.login({ payload: { user: "dana" } })
        Assert.equals(login, { ok: true, user: "dana" })

        const state = yield* AppServer.captureStorageState((c) => c.post("/api/redirect-login"))
        Assert.equals(
          state.cookies.map((c) => c.name).sort(),
          ["hop1", "hop2"]
        )
      })).pipe(Spec.provide(AuthAppFixture)),

    Spec.test(
      "play.request records redacted transcript steps, inherits page extraHeaders, respects timeout, and works with play.withHttpClient & asPersona",
      () =>
        Effect.scoped(
          Effect.gen(function*() {
            const app = yield* AppServer.AppServer
            const mock = yield* makeCookieStatefulMockBrowser()

            yield* Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const pool = yield* BrowserPool.fromBrowser(browser, {
                defaultContext: { baseUrl: app.url, userAgent: "PlayAgent/1.0" }
              })

              const play = yield* Play.open(pool, {
                extraHeaders: { "x-page": "from-open" }
              })

              // 1. play.request with Redacted query param + Signature redaction
              const loginRes = yield* play.request.post("/api/login", {
                urlParams: {
                  Signature: "sig-secret",
                  api_key: Redacted.make("key-secret"),
                  mode: "fast"
                }
              })
              Assert.strictEquals(loginRes.status, 200)

              // 2. Inherits page extraHeaders (including updates via page.setExtraHeaders)
              const me1 = (yield* play.request.get("/api/me").pipe(Effect.flatMap((r) => r.json))) as {
                readonly user: string
                readonly pageHeader: string | null
                readonly userAgent: string | null
              }
              Assert.strictEquals(me1.user, "alice")
              Assert.strictEquals(me1.pageHeader, "from-open")
              Assert.strictEquals(me1.userAgent, "PlayAgent/1.0")

              yield* play.page.setExtraHeaders({ "x-page": Redacted.make("from-set") })
              const me2 = (yield* play.request.get("/api/me").pipe(Effect.flatMap((r) => r.json))) as {
                readonly pageHeader: string | null
              }
              Assert.strictEquals(me2.pageHeader, "from-set")

              // 3. play.withHttpClient integrates HttpApiClient with cookie sync & transcript
              const api = yield* play.withHttpClient(HttpApiClient.make(TestAuthApi))
              const meApi = yield* api.auth.me()
              Assert.equals(meApi, { user: "alice" })

              // 4. play.withTimeout aborts slow HTTP request with TransportError(TimeoutError) and records failed step
              const slowExit = yield* Effect.exit(
                play.withTimeout("80 millis", (p) => p.request.get("/api/slow"))
              )
              Assert.isTrue(Exit.isFailure(slowExit))
              const slowErr = Cause.squash(slowExit.cause)
              Assert.isTrue(HttpClientError.isHttpClientError(slowErr))
              Assert.strictEquals(slowErr.reason._tag, "TransportError")
              Assert.isTrue(Cause.isTimeoutError(slowErr.reason.cause))

              // 5. play.asPersona uses isolated persona context cookies and prefixes transcript steps
              const sessions = yield* browser.makeSessions({ bob: { baseUrl: app.url } })
              yield* play.asPersona(sessions, "bob", (bob) =>
                Effect.gen(function*() {
                  const unauth = yield* bob.request.get("/api/me")
                  Assert.strictEquals(unauth.status, 401)
                  yield* bob.request.post("/api/login", {
                    body: HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/api/login"), { user: "bob" }).body
                  })
                  const bobMe = (yield* bob.request.get("/api/me").pipe(Effect.flatMap((r) => r.json))) as {
                    readonly user: string
                  }
                  Assert.strictEquals(bobMe.user, "bob")
                }))

              // Outer play context still authenticated as alice
              const stillAlice = yield* api.auth.me()
              Assert.equals(stillAlice, { user: "alice" })

              const labels = play.transcript.map((s) => `${s.status}:${s.label}`)
              Assert.isTrue(
                labels.some((l) =>
                  l.startsWith(`passed:HTTP POST "/api/login?`) &&
                  l.includes("Signature=REDACTED") &&
                  l.includes("api_key=REDACTED") &&
                  l.includes("mode=fast") &&
                  !l.includes("sig-secret") &&
                  !l.includes("key-secret") &&
                  l.endsWith("-> 200")
                )
              )
              Assert.isTrue(labels.includes(`passed:HTTP GET "/api/me" -> 200`))
              Assert.isTrue(labels.includes(`failed:withTimeout(80ms) > HTTP GET "/api/slow"`))
              Assert.isTrue(labels.includes(`passed:asPersona("bob") > HTTP GET "/api/me" -> 401`))
              Assert.isTrue(labels.includes(`passed:asPersona("bob") > HTTP GET "/api/me" -> 200`))
            }).pipe(Effect.provide(mock.layer))
          })
        )
    ).pipe(Spec.provide(AuthAppFixture)),

    Spec.test("Play.open accepts Effect and Context.Service storageState directly", () =>
      Effect.scoped(
        Effect.gen(function*() {
          const app = yield* AppServer.AppServer
          const mock = yield* makeCookieStatefulMockBrowser()

          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const pool = yield* BrowserPool.fromBrowser(browser, {
              defaultContext: { baseUrl: app.url }
            })

            const playFromService = yield* Play.open(pool, { storageState: AdminSession })
            const me1 = (yield* playFromService.request.get("/api/me").pipe(Effect.flatMap((r) => r.json))) as {
              readonly user: string
            }
            Assert.strictEquals(me1.user, "admin")

            const playFromEffect = yield* Play.open(pool, {
              storageState: Effect.map(AdminSession, (s) => s)
            })
            const me2 = (yield* playFromEffect.request.get("/api/me").pipe(Effect.flatMap((r) => r.json))) as {
              readonly user: string
            }
            Assert.strictEquals(me2.user, "admin")

            // Failing effectful storageState produces PlayError cleanly
            const failedExit = yield* Effect.exit(
              Play.open(pool, {
                storageState: Effect.fail(new Error("auth backend down"))
              })
            )
            Assert.isTrue(Exit.isFailure(failedExit))
            const playErr = Cause.squash(failedExit.cause)
            Assert.isTrue(Play.isPlayError(playErr))
          }).pipe(Effect.provide(mock.layer))
        })
      )).pipe(
        Spec.provide(AdminSessionFixture),
        Spec.provide(AuthAppFixture)
      ),

    Spec.test("prevents double-wrapping/persona leaks inside play.withHttpClient, redacts hash URLs, aligns timeout precedence, and supports withTabs & captureStorageState Cookie merging", () =>
      Effect.scoped(
        Effect.gen(function*() {
          const app = yield* AppServer.AppServer
          const mock = yield* makeCookieStatefulMockBrowser()

          // AppServer.httpClient({ maxRedirects: 0 }) stops at 302
          const noRedirApp = yield* AppServer.httpClient({ maxRedirects: 0 })
          const redirRes = yield* noRedirApp.post("/api/redirect-login")
          Assert.strictEquals(redirRes.status, 302)

          // captureStorageState merges explicit Cookie headers with jar cookies
          let observedMergedCookie: string | undefined = undefined
          const cookieServer = yield* makeLocalHttpServer((req, res) => {
            if (req.url === "/set") {
              res.writeHead(200, { "set-cookie": "jar=fromJar; Path=/" })
              res.end("ok")
              return
            }
            observedMergedCookie = req.headers.cookie
            res.writeHead(200)
            res.end("ok")
          })
          yield* BrowserContext.captureStorageState(
            (client) =>
              Effect.gen(function*() {
                yield* client.get("/set")
                yield* client.get("/check", { headers: { cookie: "explicit=1" } })
              }),
            { baseUrl: cookieServer.url }
          )
          Assert.strictEquals(observedMergedCookie, "jar=fromJar; explicit=1")

          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const pool = yield* BrowserPool.fromBrowser(browser, {
              defaultContext: { baseUrl: app.url }
            })
            const play = yield* Play.open(pool, { timeout: "80 millis" })

            // 1. Play.open({ timeout }) wins over outer Browser.withDefaultTimeout("30 seconds"),
            //    and timeout TransportError carries the resolved absolute URL
            const timedExit = yield* Effect.exit(
              play.request.get("/api/slow").pipe(Browser.withDefaultTimeout("30 seconds"))
            )
            Assert.isTrue(Exit.isFailure(timedExit))
            const timedErr = Cause.squash(timedExit.cause)
            Assert.isTrue(HttpClientError.isHttpClientError(timedErr))
            Assert.strictEquals(timedErr.reason._tag, "TransportError")
            Assert.strictEquals(timedErr.reason.request.url, `${app.url}/api/slow`)

            // 2. given({ timeout }) inside withTimeout("30 seconds") overrides the outer withTimeout
            const innerGivenExit = yield* Effect.exit(
              play.withTimeout("30 seconds", (outer) =>
                Effect.gen(function*() {
                  yield* outer.given({ timeout: "80 millis" })
                  return yield* outer.request.get("/api/slow")
                }))
            )
            Assert.isTrue(Exit.isFailure(innerGivenExit))

            // 3. Hash fragment in URL does not bypass query param redaction in transcript
            yield* play.given({ timeout: "5 seconds" })
            yield* play.request.post("/api/login#top", {
              urlParams: { Signature: "hash-secret", ok: "1" }
            })
            const hashEntry = play.transcript.find((s) => s.label.includes("#top"))
            Assert.defined(hashEntry)
            Assert.isTrue(hashEntry.label.includes("Signature=REDACTED"))
            Assert.isFalse(hashEntry.label.includes("hash-secret"))

            // 4. Inside play.withHttpClient: play.request logs ONCE (no double-wrapping),
            //    and asPersona("bob") stays isolated (no alice cookie leak!)
            const sessions = yield* browser.makeSessions({ bob: { baseUrl: app.url } })
            const countBefore = play.transcript.length
            yield* play.withHttpClient(
              Effect.gen(function*() {
                yield* play.request.get("/api/me")
                yield* play.asPersona(sessions, "bob", (bob) =>
                  Effect.gen(function*() {
                    const bobUnauth = yield* bob.request.get("/api/me")
                    Assert.strictEquals(bobUnauth.status, 401)
                  }))
              })
            )
            const addedLabels = play.transcript.slice(countBefore).map((s) => s.label)
            Assert.equals(addedLabels, [
              `HTTP GET "/api/me" -> 200`,
              `asPersona("bob") > HTTP GET "/api/me" -> 401`
            ])

            // 5. withTabs/inTab inherits context cookies & prefixes transcript; filterStatusOk composes cleanly
            const tabStatus = yield* play.withTabs((tabs) =>
              tabs.inTab("settings", (tab) =>
                tab.request.pipe(HttpClient.filterStatusOk).get("/api/me").pipe(
                  Effect.map((r) => r.status)
                ))
            )
            Assert.strictEquals(tabStatus, 200)
            Assert.isTrue(
              play.transcript.some((s) => s.label === `withTabs > inTab("settings") > HTTP GET "/api/me" -> 200`)
            )
          }).pipe(Effect.provide(mock.layer))
        })
      )).pipe(Spec.provide(AuthAppFixture))
  ]),

  Spec.suite("Live Chromium E2E API + browser cookie sync", [
    Spec.suite("bidirectional play.request <-> Chromium cookies", [
      Spec.test("play.request.post sets HttpOnly cookie seen by Chromium, and browser logout clears it for play.request", () =>
        Effect.gen(function*() {
          const play = yield* Play.Play

          // Sign in via Node HttpClient (sets HttpOnly cookie into real Chromium context)
          const loginRes = yield* play.request.post("/api/login")
          Assert.strictEquals(loginRes.status, 200)

          // Navigate real Chromium -> server reads HttpOnly cookie and renders "alice"
          yield* play.goto("/account")
          yield* play.expect(Locator.css("#user")).toHaveText("alice")

          // Click logout in Chromium -> browser fetch("/api/logout") clears HttpOnly cookie
          yield* play.click(Locator.css("#logout"))
          yield* play.expect(Locator.css("#status")).toHaveText("logged-out")

          // Subsequent play.request sees cleared cookie -> 401
          const afterLogout = yield* play.request.get("/api/me")
          Assert.strictEquals(afterLogout.status, 401)
        }))
    ]).pipe(
      Spec.provide(PlayFixture.open({ failOnPageError: true }))
    ),

    Spec.suite("worker-scoped AdminSession hydrated via PlayFixture.open and extend", [
      Spec.test("starts pre-authenticated in Chromium without visiting login", () =>
        Effect.gen(function*() {
          const play = yield* Play.Play
          yield* play.expect(Locator.css("#user")).toHaveText("admin")
          const me = (yield* play.request.get("/api/me").pipe(Effect.flatMap((r) => r.json))) as {
            readonly user: string
          }
          Assert.strictEquals(me.user, "admin")
        }))
    ]).pipe(
      Spec.provide(
        PlayFixture.open({ storageState: AdminSession, failOnPageError: true }).extend({ url: "/account" })
      ),
      Spec.provide(AdminSessionFixture)
    )
  ]).pipe(
    Spec.provide(AuthAppFixture),
    Spec.provide(ChromiumPoolFixture),
    Spec.priority(40)
  )
])
