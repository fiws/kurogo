import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"
import { createFakeDate } from "../browser-scripts/clock/fakeDate.ts"
import { normalizeDelay, pickEarliestDue, type TimerEntry } from "../browser-scripts/clock/timers.ts"
import { createLocatorHelper } from "../browser-scripts/locator/helper.ts"
import {
  getAccessibleText,
  implicitRole,
  matchesAccessibleName,
  resolveLabelledByText,
  ROLE_SELECTORS
} from "../browser-scripts/locator/role.ts"
import { compileMatcher, cssStr, extractRegexNeedle, normalizeText } from "../browser-scripts/locator/text.ts"
import { waitUntil } from "../browser-scripts/shared/waitUntil.ts"

interface MockNode {
  readonly nodeType: number
  nodeValue?: string
  tagName?: string
  attrs?: Record<string, string>
  style?: { display?: string | undefined; visibility?: string | undefined } | undefined
  parentNode: MockNode | null
  parentElement: MockNode | null
  childNodes: Array<MockNode>
  children: Array<MockNode>
  firstElementChild: MockNode | null
  nextElementSibling: MockNode | null
  ownerDocument: MockDoc | null
  isConnected: boolean
  value?: string
  multiple?: boolean
  size?: number
  list?: MockNode | null
  labels?: Array<MockNode>
  control?: MockNode | null
  caption?: MockNode | null
  shadowRoot?: MockShadowRoot | null
  selectedOptions?: Array<MockNode>
  options?: Array<MockNode>
  selectedIndex?: number
  assignedNodes?: (opts?: { flatten?: boolean }) => Array<MockNode>
  readonly textContent: string
  getAttribute: (name: string) => string | null
  hasAttribute: (name: string) => boolean
  getRootNode: () => MockDoc | MockShadowRoot | MockNode | null
  matches: (selector: string) => boolean
  closest: (selector: string) => MockNode | null
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number }
  querySelector: (selector: string) => MockNode | null
  querySelectorAll: (selector: string) => Array<MockNode>
}

interface MockShadowRoot {
  readonly nodeType: 11
  readonly host: MockNode
  readonly childNodes: Array<MockNode>
  readonly children: Array<MockNode>
  getElementById: (id: string) => MockNode | null
  querySelectorAll: (selector: string) => Array<MockNode>
}

interface MockDoc {
  readonly nodeType: 9
  readonly defaultView: { getComputedStyle: (el: MockNode) => { display: string; visibility: string } }
  documentElement: MockNode | null
  getElementById: (id: string) => MockNode | null
  getElementsByTagName: (tag: string) => Array<MockNode>
  querySelectorAll: (selector: string) => Array<MockNode>
}

const makeText = (value: string): MockNode => ({
  nodeType: 3,
  nodeValue: value,
  parentNode: null,
  parentElement: null,
  childNodes: [],
  children: [],
  firstElementChild: null,
  nextElementSibling: null,
  ownerDocument: null,
  isConnected: true,
  textContent: value,
  getAttribute: () => null,
  hasAttribute: () => false,
  getRootNode: () => null,
  matches: () => false,
  closest: () => null,
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  querySelector: () => null,
  querySelectorAll: () => []
})

const matchesSimpleSelector = (el: MockNode, selector: string): boolean => {
  if (el.nodeType !== 1) return false
  const tag = (el.tagName || "").toLowerCase()
  for (const rawPart of selector.split(",")) {
    const part = rawPart.trim()
    if (!part) continue
    if (part === "*") return true
    const tagMatch = /^([a-z0-9-]+)?(\[[^\]]+\])*$/i.exec(part)
    if (!tagMatch) continue
    const wantTag = tagMatch[1]?.toLowerCase()
    if (wantTag && wantTag !== tag) continue
    let ok = true
    const attrRe = /\[([a-z0-9-]+)(?:="([^"]*)"(\s+i)?)?\]/gi
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(part)) !== null) {
      const attrName = m[1].toLowerCase()
      const wantVal = m[2]
      const ci = Boolean(m[3])
      if (wantVal === undefined) {
        if (!el.hasAttribute(attrName)) {
          ok = false
          break
        }
      } else {
        const actual = el.getAttribute(attrName)
        if (actual === null) {
          ok = false
          break
        }
        if (ci ? actual.toLowerCase() !== wantVal.toLowerCase() : actual !== wantVal) {
          ok = false
          break
        }
      }
    }
    if (ok) return true
  }
  return false
}

const makeMockDom = () => {
  const byId = new Map<string, MockNode>()
  const allElements: Array<MockNode> = []

  const doc: MockDoc = {
    nodeType: 9,
    defaultView: {
      getComputedStyle: (el) => ({
        display: el.style?.display ?? (el.hasAttribute("hidden") ? "none" : "inline"),
        visibility: el.style?.visibility ?? "visible"
      })
    },
    documentElement: null,
    getElementById: (id) => byId.get(id) ?? null,
    getElementsByTagName: (tag) => {
      const lower = tag.toLowerCase()
      return allElements.filter((e) => lower === "*" || (e.tagName || "").toLowerCase() === lower)
    },
    querySelectorAll: (sel) => allElements.filter((e) => matchesSimpleSelector(e, sel))
  }

  const h = (
    tag: string,
    opts: {
      readonly attrs?: Record<string, string>
      readonly style?: { display?: string; visibility?: string }
      readonly children?: ReadonlyArray<MockNode | string>
      readonly shadowChildren?: ReadonlyArray<MockNode | string>
      readonly value?: string
      readonly multiple?: boolean
      readonly size?: number
      readonly assigned?: ReadonlyArray<MockNode | string>
    } = {}
  ): MockNode => {
    const attrs: Record<string, string> = {}
    if (opts.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) attrs[k.toLowerCase()] = v
    }
    const childNodes: Array<MockNode> = (opts.children ?? []).map((c) => typeof c === "string" ? makeText(c) : c)
    const elementChildren = childNodes.filter((c) => c.nodeType === 1)
    const el: MockNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs,
      style: opts.style,
      parentNode: null,
      parentElement: null,
      childNodes,
      children: elementChildren,
      firstElementChild: elementChildren[0] ?? null,
      nextElementSibling: null,
      ownerDocument: doc,
      isConnected: true,
      value: opts.value ?? "",
      multiple: opts.multiple ?? Object.hasOwn(attrs, "multiple"),
      size: opts.size ?? (Object.hasOwn(attrs, "size") ? Number(attrs.size) : 0),
      shadowRoot: null,
      get textContent(): string {
        return childNodes.map((c) => c.textContent).join("")
      },
      getAttribute: (name: string) => {
        const lower = name.toLowerCase()
        return Object.hasOwn(attrs, lower) ? attrs[lower] : null
      },
      hasAttribute: (name: string) => Object.hasOwn(attrs, name.toLowerCase()),
      getRootNode: () => doc,
      matches: (sel: string) => matchesSimpleSelector(el, sel),
      closest: (sel: string) => {
        let cur: MockNode | null = el
        while (cur) {
          if (matchesSimpleSelector(cur, sel)) return cur
          cur = cur.parentElement
        }
        return null
      },
      getBoundingClientRect: () =>
        el.style?.display === "none" || el.hasAttribute("hidden")
          ? { left: 0, top: 0, width: 0, height: 0 }
          : { left: 0, top: 0, width: 100, height: 30 },
      querySelector: (sel: string) => {
        const found = el.querySelectorAll(sel)
        return found[0] ?? null
      },
      querySelectorAll: (sel: string) => {
        const out: Array<MockNode> = []
        const walk = (node: MockNode) => {
          for (const kid of node.children) {
            if (matchesSimpleSelector(kid, sel)) out.push(kid)
            walk(kid)
          }
        }
        walk(el)
        return out
      }
    }
    if (opts.assigned !== undefined) {
      const assignedNodes = opts.assigned.map((c) => typeof c === "string" ? makeText(c) : c)
      el.assignedNodes = () => assignedNodes
    }
    for (const c of childNodes) {
      c.parentNode = el
      c.parentElement = el
    }
    for (let i = 0; i < elementChildren.length; i++) {
      elementChildren[i].nextElementSibling = elementChildren[i + 1] ?? null
    }
    if (opts.shadowChildren !== undefined) {
      const sNodes = opts.shadowChildren.map((c) => typeof c === "string" ? makeText(c) : c)
      const sEls = sNodes.filter((c) => c.nodeType === 1)
      const sr: MockShadowRoot = {
        nodeType: 11,
        host: el,
        childNodes: sNodes,
        children: sEls,
        getElementById: (id) => byId.get(id) ?? null,
        querySelectorAll: (sel) => sEls.filter((c) => matchesSimpleSelector(c, sel))
      }
      for (const sc of sNodes) sc.getRootNode = () => sr
      el.shadowRoot = sr
    }
    if (attrs.id) byId.set(attrs.id, el)
    allElements.push(el)
    return el
  }

  return { doc, h }
}

export default Spec.suite("kurogo/browser-scripts", [
  Spec.testSync("compiles string and regex text matchers directly from TypeScript modules", () => {
    Assert.strictEquals(normalizeText("  hello\n\tworld  "), "hello world")
    Assert.strictEquals(cssStr("a\"b\\c\nd"), "\"a\\\"b\\\\c\\a d\"")
    Assert.strictEquals(extractRegexNeedle("^Order\\s+#(\\d+)\\s+ready$", "i"), "order#ready")
    Assert.isNull(extractRegexNeedle("foo|bar", ""))
    Assert.isNull(extractRegexNeedle("foo", "v"))

    const sub = compileMatcher({ kind: "string", value: "Hello World" })
    Assert.isTrue(sub.test("  SAY hello   world!  "))
    Assert.isFalse(sub.test("goodbye"))

    const exact = compileMatcher({ kind: "string", value: "Hello World", exact: true })
    Assert.isTrue(exact.test("  Hello\nWorld "))
    Assert.isFalse(exact.test("hello world"))

    const sticky = compileMatcher({ kind: "regex", value: "abc", flags: "gy" })
    Assert.isTrue(sticky.test("abc"))
    Assert.isTrue(sticky.test("abc"))
  }),

  Spec.test("waitUntil resolves immediately when ready and polls asynchronously until ready", () =>
    Effect.promise(async () => {
      Assert.strictEquals(waitUntil(() => 42), 42)

      let attempts = 0
      const result = await waitUntil(
        () => {
          attempts += 1
          return attempts >= 3 ? "ready" : undefined
        },
        (v) => v !== undefined,
        500
      )
      Assert.strictEquals(result, "ready")
      Assert.greaterThanOrEqualTo(attempts, 3)
    })),

  Spec.testSync("exposes typed helper operations from createLocatorHelper", () => {
    const helper = createLocatorHelper()
    Assert.strictEquals(typeof helper.resolve, "function")
    Assert.strictEquals(typeof helper.resolveSingle, "function")
    Assert.strictEquals(typeof helper.call, "function")
    Assert.strictEquals(typeof helper.run, "function")
  }),

  Spec.testSync("maps HTML-AAM implicit roles and keeps ROLE_SELECTORS in sync with implicitRole", () => {
    const { doc, h } = makeMockDom()
    const helper = createLocatorHelper()

    const thColScope = h("th", { attrs: { scope: "col" }, children: ["Email"] })
    const thColGroup = h("th", { attrs: { scope: "colgroup" }, children: ["Contact"] })
    const thRowScope = h("th", { attrs: { scope: "row" }, children: ["Total"] })
    const thRowGroup = h("th", { attrs: { scope: "rowgroup" }, children: ["Q1"] })
    const thInThead = h("th", { children: ["Name"] })
    const thInTheadWithCornerTd = h("th", { children: ["Score"] })
    h("thead", { children: [h("tr", { children: [h("td"), thInThead, thInTheadWithCornerTd] })] })
    const thAllThRow = h("th", { children: ["NoTheadCol"] })
    const thRowWithTd = h("th", { children: ["InferredRow"] })
    h("tbody", {
      children: [
        h("tr", { children: [thAllThRow, h("th", { children: ["Second"] })] }),
        h("tr", { children: [thRowWithTd, h("td", { children: ["42"] })] })
      ]
    })

    const thead = h("thead")
    const tbody = h("tbody")
    const tfoot = h("tfoot")
    const caption = h("caption", { children: ["Users"] })
    const tableEl = h("table", { children: [caption, thead, tbody, tfoot] })

    const topHeader = h("header", { children: ["Site Header"] })
    const topFooter = h("footer", { children: ["Site Footer"] })
    const scopedHeader = h("header", { children: ["Article Header"] })
    const scopedFooter = h("footer", { children: ["Article Footer"] })
    const article = h("article", { children: [scopedHeader, scopedFooter] })
    const aside = h("aside", { children: ["Sidebar"] })
    const searchEl = h("search", { children: ["Search"] })

    const namedSection = h("section", { attrs: { "aria-label": "Billing" } })
    const labelledHeading = h("h2", { attrs: { id: "sec-h" }, children: ["Profile"] })
    const labelledSection = h("section", { attrs: { "aria-labelledby": "sec-h" } })
    const unnamedSection = h("section")
    const namedForm = h("form", { attrs: { "aria-label": "Login" } })
    const unnamedForm = h("form")

    const summaryFirst = h("summary", { children: ["Toggle"] })
    const summarySecond = h("summary", { children: ["Extra"] })
    const details = h("details", { children: [summaryFirst, summarySecond] })
    const orphanSummary = h("summary", { children: ["Orphan"] })

    const dl = h("datalist", { attrs: { id: "cities" } })
    const comboInput = h("input", { attrs: { type: "text", list: "cities" } })
    const searchComboInput = h("input", { attrs: { type: "search", list: "cities" } })
    const plainSearchInput = h("input", { attrs: { type: "search" } })
    const plainTextInput = h("input", { attrs: { type: "text", list: "missing" } })

    const areaLink = h("area", { attrs: { href: "/map", alt: "Map" } })
    const areaNoHref = h("area")
    const menuList = h("menu")
    const fieldset = h("fieldset", { children: [h("legend", { children: ["Shipping"] })] })
    const optgroup = h("optgroup")
    const address = h("address")
    const hgroup = h("hgroup")
    const hr = h("hr")
    const progress = h("progress")
    const meter = h("meter")
    const output = h("output")
    const figure = h("figure", { children: [h("figcaption", { children: ["Chart"] })] })
    const blockquote = h("blockquote")
    const paragraph = h("p")
    const code = h("code")
    const em = h("em")
    const strong = h("strong")
    const del = h("del")
    const strike = h("s")
    const ins = h("ins")
    const sub = h("sub")
    const sup = h("sup")
    const time = h("time")
    const dfn = h("dfn")
    const dt = h("dt")
    const dd = h("dd")
    const math = h("math")
    const svg = h("svg")
    const htmlEl = h("html")
    const decorativeImg = h("img", { attrs: { alt: "" } })
    const fallbackRoleEl = h("div", { attrs: { role: "not-a-role button" }, children: ["Fallback"] })
    const customRoleEl = h("div", { attrs: { role: "custom-widget" }, children: ["Custom"] })

    const cases: ReadonlyArray<readonly [MockNode, string]> = [
      [thColScope, "columnheader"],
      [thColGroup, "columnheader"],
      [thInThead, "columnheader"],
      [thInTheadWithCornerTd, "columnheader"],
      [thAllThRow, "columnheader"],
      [thRowScope, "rowheader"],
      [thRowGroup, "rowheader"],
      [thRowWithTd, "rowheader"],
      [caption, "caption"],
      [thead, "rowgroup"],
      [tbody, "rowgroup"],
      [tfoot, "rowgroup"],
      [tableEl, "table"],
      [topHeader, "banner"],
      [topFooter, "contentinfo"],
      [scopedHeader, "generic"],
      [scopedFooter, "generic"],
      [article, "article"],
      [aside, "complementary"],
      [searchEl, "search"],
      [namedSection, "region"],
      [labelledSection, "region"],
      [unnamedSection, "generic"],
      [namedForm, "form"],
      [unnamedForm, ""],
      [summaryFirst, "button"],
      [summarySecond, ""],
      [orphanSummary, ""],
      [details, "group"],
      [fieldset, "group"],
      [optgroup, "group"],
      [address, "group"],
      [hgroup, "group"],
      [dl, "listbox"],
      [comboInput, "combobox"],
      [searchComboInput, "combobox"],
      [plainSearchInput, "searchbox"],
      [plainTextInput, "textbox"],
      [areaLink, "link"],
      [areaNoHref, "generic"],
      [menuList, "list"],
      [hr, "separator"],
      [progress, "progressbar"],
      [meter, "meter"],
      [output, "status"],
      [figure, "figure"],
      [blockquote, "blockquote"],
      [paragraph, "paragraph"],
      [code, "code"],
      [em, "emphasis"],
      [strong, "strong"],
      [del, "deletion"],
      [strike, "deletion"],
      [ins, "insertion"],
      [sub, "subscript"],
      [sup, "superscript"],
      [time, "time"],
      [dfn, "term"],
      [dt, "term"],
      [dd, "definition"],
      [math, "math"],
      [svg, "graphics-document"],
      [htmlEl, "document"],
      [decorativeImg, "presentation"],
      [labelledHeading, "heading"],
      [fallbackRoleEl, "button"],
      [customRoleEl, "custom-widget"]
    ]

    for (const [node, expectedRole] of cases) {
      Assert.strictEquals(implicitRole(node as unknown as Element), expectedRole)
      if (expectedRole && !node.hasAttribute("role")) {
        const selector = ROLE_SELECTORS[expectedRole]
        Assert.defined(selector)
        Assert.isTrue(matchesSimpleSelector(node, selector))
      }
    }

    // Verify end-to-end Locator.role resolution for columnheader & rowheader
    const emailCols = helper.resolve(doc as unknown as Document, {
      _tag: "Role",
      role: "columnheader",
      options: { name: { kind: "regex", value: "^email$", flags: "i" } }
    })
    Assert.strictEquals(emailCols.length, 1)
    Assert.strictEquals(emailCols[0], thColScope as unknown as Element)

    const totalRows = helper.resolve(doc as unknown as Document, {
      _tag: "Role",
      role: "rowheader",
      options: { name: { kind: "regex", value: "^total$", flags: "i" } }
    })
    Assert.strictEquals(totalRows.length, 1)
    Assert.strictEquals(totalRows[0], thRowScope as unknown as Element)

    // Verify native <fieldset><legend>, <table><caption>, and <figure><figcaption> names
    Assert.isTrue(
      matchesAccessibleName(
        fieldset as unknown as Element,
        compileMatcher({ kind: "string", value: "Shipping", exact: true }),
        false
      )
    )
    Assert.isTrue(
      matchesAccessibleName(
        tableEl as unknown as Element,
        compileMatcher({ kind: "string", value: "Users", exact: true }),
        false
      )
    )
    Assert.isTrue(
      matchesAccessibleName(
        figure as unknown as Element,
        compileMatcher({ kind: "string", value: "Chart", exact: true }),
        false
      )
    )
  }),

  Spec.testSync("excludes aria-hidden, inert, and hidden descendants from accessible names", () => {
    const { doc, h } = makeMockDom()
    const helper = createLocatorHelper()

    // Issue #67 exact case: <button role="tab">Active<span aria-hidden="true">4</span></button>
    const tab = h("button", {
      attrs: { role: "tab" },
      children: ["\n  Active", h("span", { attrs: { "aria-hidden": "true" }, children: ["4"] }), "\n"]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(tab as unknown as Element)), "Active")
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Role",
        role: "tab",
        options: { name: { kind: "regex", value: "^active$", flags: "i" } }
      }).length,
      1
    )
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Role",
        role: "tab",
        options: { name: { kind: "string", value: "Active4", exact: true } }
      }).length,
      0
    )

    // Nested aria-hidden (aria-hidden="false" inside aria-hidden="true" stays hidden) + inert + uppercase TRUE
    const complexBtn = h("button", {
      children: [
        "Alerts",
        h("span", {
          attrs: { "aria-hidden": "TRUE" },
          children: [h("span", { attrs: { "aria-hidden": "false" }, children: ["99"] })]
        }),
        h("span", { attrs: { inert: "" }, children: ["ignored"] }),
        h("span", { style: { display: "none" }, children: ["css-none"] }),
        h("span", {
          style: { visibility: "hidden" },
          children: ["vis-hidden", h("span", { style: { visibility: "visible" }, children: [" Now"] })]
        }),
        h("style", { children: [".x { color: red }"] })
      ]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(complexBtn as unknown as Element)), "Alerts Now")

    // Icon-only button with aria-hidden glyph falls through to title
    const closeBtn = h("button", {
      attrs: { title: "Close" },
      children: [h("span", { attrs: { "aria-hidden": "true" }, children: ["×"] })]
    })
    Assert.isTrue(
      matchesAccessibleName(
        closeBtn as unknown as Element,
        compileMatcher({ kind: "string", value: "Close", exact: true }),
        false
      )
    )

    // Image alt and SVG aria-label inside buttons
    const imgBtn = h("button", {
      children: [h("img", { attrs: { alt: "Save" } }), h("img", { attrs: { alt: "" } })]
    })
    Assert.isTrue(
      matchesAccessibleName(
        imgBtn as unknown as Element,
        compileMatcher({ kind: "string", value: "Save", exact: true }),
        false
      )
    )
    const svgBtn = h("button", {
      children: [h("svg", { attrs: { role: "img", "aria-label": "Search" } })]
    })
    Assert.isTrue(
      matchesAccessibleName(
        svgBtn as unknown as Element,
        compileMatcher({ kind: "string", value: "Search", exact: true }),
        false
      )
    )

    // Block vs inline spacing & <br>
    const inlineBtn = h("button", { children: [h("b", { children: ["Ac"] }), "tive"] })
    Assert.strictEquals(normalizeText(getAccessibleText(inlineBtn as unknown as Element)), "Active")
    const row = h("tr", {
      children: [
        h("td", { style: { display: "table-cell" }, children: ["Alice"] }),
        h("td", { style: { display: "table-cell" }, children: ["Admin"] })
      ]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(row as unknown as Element)), "Alice Admin")
    const brBtn = h("button", { children: ["Line 1", h("br"), "Line 2"] })
    Assert.strictEquals(normalizeText(getAccessibleText(brBtn as unknown as Element)), "Line 1 Line 2")

    // Label with aria-hidden asterisk and wrapping label around <select>
    const emailInput = h("input", { attrs: { id: "email-in", type: "email" } })
    const emailLabel = h("label", {
      attrs: { for: "email-in" },
      children: ["Email ", h("span", { attrs: { "aria-hidden": "true" }, children: ["*"] })]
    })
    emailLabel.control = emailInput
    emailInput.labels = [emailLabel]
    Assert.isTrue(
      matchesAccessibleName(
        emailInput as unknown as Element,
        compileMatcher({ kind: "string", value: "Email", exact: true }),
        true
      )
    )
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Label",
        matcher: { kind: "string", value: "Email", exact: true }
      }).length,
      1
    )

    const optUs = h("option", { children: ["USA"] })
    const countrySelect = h("select", { children: [optUs] })
    countrySelect.options = [optUs]
    countrySelect.selectedIndex = 0
    const countryLabel = h("label", { children: ["Country ", countrySelect] })
    countryLabel.control = countrySelect
    countrySelect.labels = [countryLabel]
    Assert.isTrue(
      matchesAccessibleName(
        countrySelect as unknown as Element,
        compileMatcher({ kind: "string", value: "Country", exact: true }),
        true
      )
    )

    // aria-labelledby with aria-hidden child, hidden target, self-reference, and circular reference
    h("span", {
      attrs: { id: "lbl-hidden" },
      style: { display: "none" },
      children: ["Secret ", h("span", { attrs: { "aria-hidden": "true" }, children: ["(x)"] })]
    })
    const labelledBtn = h("button", { attrs: { "aria-labelledby": "lbl-hidden" }, children: ["Ignored"] })
    Assert.strictEquals(resolveLabelledByText(labelledBtn as unknown as Element, doc as unknown as Document), "Secret")

    h("span", { attrs: { id: "prefix" }, children: ["Delete"] })
    const selfRefBtn = h("button", {
      attrs: { id: "self-btn", "aria-labelledby": "prefix self-btn" },
      children: ["Row 1"]
    })
    Assert.strictEquals(
      resolveLabelledByText(selfRefBtn as unknown as Element, doc as unknown as Document),
      "Delete Row 1"
    )

    const cycA = h("div", { attrs: { id: "cyc-a", "aria-labelledby": "cyc-b" }, children: ["Alpha"] })
    h("div", { attrs: { id: "cyc-b", "aria-labelledby": "cyc-a" }, children: ["Beta"] })
    Assert.strictEquals(resolveLabelledByText(cycA as unknown as Element, doc as unknown as Document), "Beta")

    // Shadow DOM <slot> assigned text
    const slotBtn = h("button", {
      shadowChildren: [
        h("slot", {
          assigned: ["Slotted", h("span", { attrs: { "aria-hidden": "true" }, children: ["7"] })],
          children: ["Fallback"]
        })
      ]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(slotBtn as unknown as Element)), "Slotted")
  }),

  Spec.testSync("supports FakeDate and deterministic timer ordering helpers", () => {
    let wall = 1_700_000_000_000
    const FakeDate = createFakeDate(Date, () => wall)
    Assert.strictEquals(FakeDate.now(), wall)
    Assert.strictEquals(new FakeDate().getTime(), wall)
    Assert.isTrue(new FakeDate() instanceof Date)

    wall += 5_000
    Assert.strictEquals(FakeDate.now(), 1_700_000_005_000)

    Assert.strictEquals(normalizeDelay(-10), 0)
    Assert.strictEquals(normalizeDelay(Number.NaN), 0)
    Assert.strictEquals(normalizeDelay("25"), 25)

    const t1: TimerEntry = {
      id: 1,
      seq: 2,
      kind: "timeout",
      callback: () => {},
      args: [],
      dueAt: 100,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    const t2: TimerEntry = {
      id: 2,
      seq: 1,
      kind: "raf",
      callback: () => {},
      args: [],
      dueAt: 100,
      interval: 0,
      nativeHandle: undefined,
      nativeIsRaf: false
    }
    const picked = pickEarliestDue(new Map([[1, t1]]), new Map([[2, t2]]), 100)
    Assert.strictEquals(picked?.id, 2)
  })
])
