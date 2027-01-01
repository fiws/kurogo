import type { SandboxAppId } from "./sandboxApps.ts"

type ScenarioId = "locators" | "intercept" | "play" | "strict-mode" | "bidi"

interface DemoScenario {
  readonly id: ScenarioId
  readonly label: string
  readonly description: string
  readonly appId: SandboxAppId
  readonly code: string
  readonly embeddedCode: string
}

export const DEMO_SCENARIOS: ReadonlyArray<DemoScenario> = [
  {
    id: "locators",
    label: "Locators & Schema",
    description: "Compose locators, assert with Expect, and decode page data with Schema.",
    appId: "shop",
    embeddedCode: `const search = Locator.role("searchbox")
const cart = Locator.testId("cart-count")
const status = Locator.role("status")
const add = Locator.role("button", {
  name: "Add to cart"
})
const order = Locator.role("button", {
  name: "Place order"
})

const program = Effect.gen(function*() {
  const page = yield* Page.Page
  yield* page.fill(search, "Effect")
  yield* page.click(add)
  yield* Expect.text(page, cart, "1")
  yield* page.click(order)
  yield* Expect.text(page, status, /Order/)
})`,
    code: `const searchInput = Locator.role("searchbox")
const addButton = Locator.role("button", {
  name: "Add to cart"
})
const placeOrder = Locator.role("button", {
  name: "Place order"
})
const cartCount = Locator.testId("cart-count")
const statusBanner = Locator.role("status")
const visibleCards = Locator.testId("product-card").pipe(
  Locator.and(Locator.css(":not([hidden])"))
)

const program = Effect.gen(function*() {
  const page = yield* Page.Page

  yield* page.fill(searchInput, "Effect")
  yield* page.click(addButton)
  yield* Expect.text(page, cartCount, "1")

  yield* page.fill(searchInput, "Mug")
  yield* page.click(addButton)
  yield* Expect.text(page, cartCount, "2")

  yield* page.clear(searchInput)
  yield* page.click(placeOrder)
  yield* Expect.text(page, statusBanner, /confirmed/)

  const title = yield* page.title
  const cardCount = yield* page.count(visibleCards)
  const cart = yield* page.innerText(cartCount)
  const status = yield* page.innerText(statusBanner)

  const Product = Schema.Struct({
    name: Schema.String,
    price: Schema.Int
  })
  const Catalog = Schema.Array(Product)
  const products = yield* page.evaluateAll(
    visibleCards,
    Catalog,
    (cards) =>
      cards.map((card) => {
        const text = card.textContent ?? ""
        const price = Number(text.match(/\\$(\\d+)/)?.[1] ?? 0)
        return {
          name: card.getAttribute("data-name") ?? "",
          price
        }
      })
  )

  yield* Console.log({
    title,
    visibleCards: cardCount,
    cartCount: cart,
    status,
    products
  })
})`
  },
  {
    id: "intercept",
    label: "Network Intercept",
    description: "Mock JSON endpoints and block assets with scoped page.addRoute policies.",
    appId: "shop",
    embeddedCode: `const sync = Locator.role("button", {
  name: "Sync catalog"
})
const items = Locator.testId("synced-items")
const routes = Intercept.all([
  Intercept.mockJson("**/api/items", {
    items: ["alpha", "beta"]
  }),
  Intercept.block("**/assets/*.png")
])

const program = Effect.scoped(
  Effect.gen(function*() {
    const page = yield* Page.Page
    yield* page.addRoute(routes)
    yield* page.click(sync)
    yield* Expect.text(page, items, /alpha/)
  })
)`,
    code: `const syncButton = Locator.role("button", {
  name: "Sync catalog"
})
const syncedItems = Locator.testId("synced-items")
const bannerStatus = Locator.css("#banner-status")
const placeOrder = Locator.role("button", {
  name: "Place order"
})
const statusBanner = Locator.role("status")

const routes = Intercept.all([
  Intercept.mockJson("**/api/items", {
    items: ["alpha", "beta", "gamma"]
  }),
  Intercept.block("**/assets/*.png"),
  Intercept.mockJson("**/api/orders*", {
    orderId: "ord_mock_99"
  })
])

const program = Effect.scoped(
  Effect.gen(function*() {
    const page = yield* Page.Page
    yield* page.addRoute(routes)

    yield* page.click(syncButton)
    yield* Expect.text(page, syncedItems, /alpha/)
    yield* Expect.text(
      page,
      bannerStatus,
      "banner.png: blocked"
    )

    yield* page.click(placeOrder)
    yield* Expect.text(
      page,
      statusBanner,
      "Order ord_mock_99 confirmed"
    )
    yield* Console.log({
      synced: ["alpha", "beta", "gamma"],
      orderId: "ord_mock_99"
    })
  })
)`
  },
  {
    id: "play",
    label: "Play: Network Gate",
    description: "Hold an in-flight POST /api/orders request, assert the loading state, then fulfill it.",
    appId: "shop",
    embeddedCode: `const Order = Network.define("Order", {
  method: "POST",
  url: "/api/orders*",
  response: Schema.Struct({
    orderId: Schema.String
  })
})
const order = Locator.role("button", {
  name: "Place order"
})

const program = Effect.scoped(
  Effect.gen(function*() {
    const page = yield* Page.Page
    const play = yield* Play.make(page, {
      hold: [Order]
    })
    yield* play.click(order)
    const req = yield* play.network
      .expectExact(Order)
    yield* play.network.fulfillJson(req, {
      orderId: "ord_123"
    })
  })
)`,
    code: `const addKurogo = Locator.testId("product-card").pipe(
  Locator.filter({ hasText: "Kurogo Field Guide" }),
  Locator.find(
    Locator.role("button", { name: "Add to cart" })
  )
)
const submitButton = Locator.role("button", {
  name: "Place order"
})
const placingButton = Locator.role("button", {
  name: "Placing order..."
})
const statusBanner = Locator.role("status")

const CreateOrder = Network.define("CreateOrder", {
  method: "POST",
  url: "/api/orders*",
  response: Schema.Struct({ orderId: Schema.String })
})

const program = Effect.scoped(
  Effect.gen(function*() {
    const page = yield* Page.Page
    const play = yield* Play.make(page, {
      timeout: "6 seconds",
      hold: [CreateOrder],
      failOnPageError: true
    })

    yield* play.click(addKurogo)
    yield* play.click(submitButton)
    yield* play.expect(placingButton).toBeDisabled()

    const req = yield* play.network.expectExact(CreateOrder)
    yield* Console.log({
      heldMethod: req.method,
      heldUrl: req.url
    })

    yield* play.network.fulfillJson(req, {
      orderId: "ord_123"
    })
    yield* play
      .expect(statusBanner)
      .toHaveText("Order ord_123 confirmed")
  })
)`
  },
  {
    id: "strict-mode",
    label: "Strict Mode & Recovery",
    description: "Catch a StrictModeError when 3 Delete buttons match, then narrow with Locator.filter.",
    appId: "tasks",
    embeddedCode: `const del = Locator.role("button", {
  name: "Delete"
})
const one = Locator.role("listitem").pipe(
  Locator.filter({ hasText: "Mock" }),
  Locator.find(del)
)
const left = Locator.testId(
  "remaining-count"
)

const program = Effect.gen(function*() {
  const page = yield* Page.Page
  yield* page.click(del).pipe(
    Effect.catchReason(
      "BrowserError",
      "StrictModeError",
      () => page.click(one)
    )
  )
  yield* Expect.text(page, left, "1")
})`,
    code: `const anyDelete = Locator.role("button", {
  name: "Delete"
})
const targetDelete = Locator.role("listitem").pipe(
  Locator.filter({ hasText: "Mock /api/orders" }),
  Locator.find(Locator.role("button", { name: "Delete" }))
)
const remaining = Locator.testId("remaining-count")

const program = Effect.gen(function*() {
  const page = yield* Page.Page
  yield* page.click(anyDelete).pipe(
    Effect.catchReason(
      "BrowserError",
      "StrictModeError",
      (err) =>
        Effect.gen(function*() {
          yield* Console.log({
            caught: err._tag,
            matches: err.count,
            action: "Narrowing with Locator.filter"
          })
          yield* page.click(targetDelete)
        })
    )
  )

  yield* Expect.text(page, remaining, "1")
  yield* Console.log({ remainingTasks: 1, recovered: true })
})`
  },
  {
    id: "bidi",
    label: "Raw BiDi Protocol",
    description: "Send raw WebDriver BiDi commands to set a cookie, reload, locate DOM nodes, and act on them.",
    appId: "shop",
    embeddedCode: `const program = Effect.gen(function*() {
  const page = yield* Page.Page
  const ctx = yield* TinyBrowser
    .bidiContext(page)

  yield* TinyBrowser.send(
    page,
    Bidi.Storage.setCookie,
    {
      cookie: {
        name: "promo",
        value: {
          type: "string",
          value: "VIP 20% OFF"
        },
        domain: "demo.kurogo.dev",
        path: "/"
      },
      partition: {
        type: "context",
        context: ctx
      }
    }
  )
  yield* TinyBrowser.send(
    page,
    Bidi.BrowsingContext.reload,
    { context: ctx, wait: "complete" }
  )
})`,
    code: `const program = Effect.gen(function*() {
  const page = yield* Page.Page
  const context = yield* TinyBrowser.bidiContext(page)

  // 1. Inject a cookie via BiDi storage.setCookie
  yield* TinyBrowser.send(page, Bidi.Storage.setCookie, {
    cookie: {
      name: "promo",
      value: { type: "string", value: "VIP 20% OFF" },
      domain: "demo.kurogo.dev",
      path: "/"
    },
    partition: { type: "context", context }
  })
  yield* TinyBrowser.send(page, Bidi.BrowsingContext.reload, {
    context,
    wait: "complete"
  })

  // 2. Locate product cards natively via BiDi locateNodes
  const { nodes } = yield* TinyBrowser.send(
    page,
    Bidi.BrowsingContext.locateNodes,
    {
      context,
      locator: {
        type: "css",
        value: '[data-testid="product-card"]'
      }
    }
  )

  // 3. Highlight the first card and click via sharedId
  const firstCard = nodes[0]
  const clicked = yield* TinyBrowser.send(
    page,
    Bidi.Script.callFunction,
    {
      target: { context },
      functionDeclaration: \`(card) => {
        card.style.borderColor = "#3b5bdb"
        card.style.boxShadow = "0 0 0 2px #3b5bdb40"
        card.querySelector("button").click()
        const sel = '[data-testid="cart-count"]'
        return document.querySelector(sel).textContent
      }\`,
      arguments: [{ sharedId: firstCard.sharedId }],
      awaitPromise: false
    }
  )

  const { cookies } = yield* TinyBrowser.send(
    page,
    Bidi.Storage.getCookies,
    { partition: { type: "context", context } }
  )
  const cartCount =
    clicked.type === "success" ? clicked.result.value : null
  yield* Console.log({
    locatedCards: nodes.length,
    cartCount,
    cookies: cookies.map((c) => c.name + "=" + c.value.value)
  })
})`
  }
]

export const getScenarioById = (id: ScenarioId): DemoScenario =>
  DEMO_SCENARIOS.find((s) => s.id === id) ?? DEMO_SCENARIOS[0]!

export const getScenarioCode = (scenario: DemoScenario, variant: "embedded" | "full"): string =>
  variant === "embedded" ? scenario.embeddedCode : scenario.code
