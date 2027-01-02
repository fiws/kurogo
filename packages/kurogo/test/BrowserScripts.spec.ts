import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"
import { createFakeDate } from "../browser-scripts/clock/fakeDate.ts"
import { normalizeDelay, pickEarliestDue, type TimerEntry } from "../browser-scripts/clock/timers.ts"
import { captureAriaSnapshot } from "../browser-scripts/locator/ariaSnapshot.ts"
import { createLocatorHelper } from "../browser-scripts/locator/helper.ts"
import {
  getAccessibleName,
  getAccessibleText,
  implicitRole,
  matchesAccessibleName,
  resolveLabelledByText,
  ROLE_SELECTORS
} from "../browser-scripts/locator/role.ts"
import {
  compileMatcher,
  couldMatchText,
  cssStr,
  extractRegexNeedle,
  normalizeText
} from "../browser-scripts/locator/text.ts"
import { waitUntil } from "../browser-scripts/shared/waitUntil.ts"

interface MockNode {
  readonly nodeType: number
  nodeValue?: string
  tagName?: string
  namespaceURI?: string | undefined
  attrs?: Record<string, string>
  style?: { display?: string | undefined; visibility?: string | undefined } | undefined
  parentNode: MockNode | MockShadowRoot | null
  parentElement: MockNode | null
  childNodes: Array<MockNode>
  children: Array<MockNode>
  firstElementChild: MockNode | null
  nextElementSibling: MockNode | null
  ownerDocument: MockDoc | null
  isConnected: boolean
  value?: string
  checked?: boolean
  indeterminate?: boolean
  disabled?: boolean
  label?: string | undefined
  open?: boolean
  multiple?: boolean
  size?: number
  list?: MockNode | null
  labels?: Array<MockNode>
  control?: MockNode | null
  caption?: MockNode | null
  shadowRoot?: MockShadowRoot | null
  assignedSlot?: MockNode | null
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
  activeElement?: MockNode | null
  getElementById: (id: string) => MockNode | null
  querySelectorAll: (selector: string) => Array<MockNode>
}

interface MockDoc {
  readonly nodeType: 9
  readonly defaultView: { getComputedStyle: (el: MockNode) => { display: string; visibility: string } }
  documentElement: MockNode | null
  body?: MockNode | null
  activeElement?: MockNode | null
  getElementById: (id: string) => MockNode | null
  getElementsByTagName: (tag: string) => Array<MockNode>
  querySelectorAll: (selector: string) => Array<MockNode>
}

const MOCK_BLOCK_TAGS = new Set([
  "article",
  "aside",
  "blockquote",
  "caption",
  "details",
  "dialog",
  "div",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "legend",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul"
])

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

  const computedVisibility = (el: MockNode): string => {
    let cur: MockNode | null = el
    while (cur) {
      if (cur.style?.visibility) return cur.style.visibility
      cur = cur.parentElement
    }
    return "visible"
  }

  const doc: MockDoc = {
    nodeType: 9,
    defaultView: {
      getComputedStyle: (el) => {
        const tag = (el.tagName || "").toLowerCase()
        const display = el.style?.display ??
          (el.hasAttribute("hidden") ? "none" : MOCK_BLOCK_TAGS.has(tag) ? "block" : "inline")
        return {
          display,
          visibility: computedVisibility(el)
        }
      }
    },
    get documentElement(): MockNode {
      const roots = allElements.filter((e) => e.parentNode === null && e.getRootNode() === doc)
      return {
        nodeType: 1,
        tagName: "HTML",
        parentNode: null,
        parentElement: null,
        childNodes: roots,
        children: roots,
        firstElementChild: roots[0] ?? null,
        nextElementSibling: null,
        ownerDocument: doc,
        isConnected: true,
        textContent: "",
        getAttribute: () => null,
        hasAttribute: () => false,
        getRootNode: () => doc,
        matches: () => false,
        closest: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
        querySelector: () => null,
        querySelectorAll: () => []
      }
    },
    getElementById: (id) => byId.get(id) ?? null,
    getElementsByTagName: (tag) => {
      const lower = tag.toLowerCase()
      return allElements.filter((e) => lower === "*" || (e.tagName || "").toLowerCase() === lower)
    },
    querySelectorAll: (sel) => allElements.filter((e) => e.getRootNode() === doc && matchesSimpleSelector(e, sel))
  }

  const h = (
    tag: string,
    opts: {
      readonly attrs?: Record<string, string>
      readonly namespaceURI?: string
      readonly style?: { display?: string; visibility?: string }
      readonly children?: ReadonlyArray<MockNode | string>
      readonly shadowChildren?: ReadonlyArray<MockNode | string>
      readonly value?: string
      readonly checked?: boolean
      readonly indeterminate?: boolean
      readonly label?: string
      readonly open?: boolean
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
      namespaceURI: opts.namespaceURI ?? (tag.toLowerCase() === "svg" ? "http://www.w3.org/2000/svg" : undefined),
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
      ...(opts.checked !== undefined
        ? { checked: opts.checked }
        : Object.hasOwn(attrs, "checked")
        ? { checked: true }
        : {}),
      ...(opts.indeterminate !== undefined ? { indeterminate: opts.indeterminate } : {}),
      ...(Object.hasOwn(attrs, "disabled") ? { disabled: true } : {}),
      label: opts.label ?? attrs.label,
      open: opts.open ?? Object.hasOwn(attrs, "open"),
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
      const shadowById = new Map<string, MockNode>()
      const collectShadow = (node: MockNode, sr: MockShadowRoot) => {
        const id = node.getAttribute("id")
        if (id) {
          shadowById.set(id, node)
          byId.delete(id)
        }
        node.getRootNode = () => sr
        for (const kid of node.children) collectShadow(kid, sr)
      }
      const sr: MockShadowRoot = {
        nodeType: 11,
        host: el,
        childNodes: sNodes,
        children: sEls,
        getElementById: (id) => shadowById.get(id) ?? null,
        querySelectorAll: (sel) => {
          const out: Array<MockNode> = []
          const walk = (nodes: ReadonlyArray<MockNode>) => {
            for (const n of nodes) {
              if (n.nodeType !== 1) continue
              if (matchesSimpleSelector(n, sel)) out.push(n)
              walk(n.children)
            }
          }
          walk(sEls)
          return out
        }
      }
      for (const sc of sNodes) {
        sc.parentNode = sr
        sc.parentElement = null
        collectShadow(sc, sr)
      }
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
    const thMatrixColA = h("th", { children: ["MatrixColA"] })
    const thMatrixColB = h("th", { children: ["MatrixColB"] })
    h("tbody", {
      children: [
        h("tr", { children: [thAllThRow, h("th", { children: ["Second"] })] }),
        h("tr", { children: [h("td"), thMatrixColA, thMatrixColB] }),
        h("tr", { children: [thRowWithTd, h("td", { children: ["42"] })] })
      ]
    })

    const thead = h("thead")
    const tbody = h("tbody")
    const tfoot = h("tfoot")
    const caption = h("caption", { children: ["Users"] })
    const tableEl = h("table", { children: [caption, thead, tbody, tfoot] })

    // Presentational table and list inheritance + multi-token grid container
    const presTd = h("td", { children: ["Layout"] })
    const presTh = h("th", { children: ["LayoutH"] })
    const presTr = h("tr", { children: [presTh, presTd] })
    h("table", { attrs: { role: "presentation" }, children: [presTr] })
    const gridCellCase = h("td", { children: ["GridCell"] })
    h("table", { attrs: { role: "custom GRID" }, children: [h("tr", { children: [gridCellCase] })] })
    const nonListLi = h("li", { children: ["TabItem"] })
    h("ul", { attrs: { role: "tablist" }, children: [nonListLi] })

    const topHeader = h("header", { children: ["Site Header"] })
    const topFooter = h("footer", { children: ["Site Footer"] })
    const scopedHeader = h("header", { children: ["Article Header"] })
    const scopedFooter = h("footer", { children: ["Article Footer"] })
    const shadowHeader = h("header", { children: ["Shadow Card Header"] })
    const shadowCard = h("div", { shadowChildren: [shadowHeader] })
    const scopedUnnamedAside = h("aside", { children: ["Inline note"] })
    const scopedNamedAside = h("aside", { attrs: { "aria-label": "Author Bio" }, children: ["Bio"] })
    const article = h("article", {
      children: [scopedHeader, scopedFooter, shadowCard, scopedUnnamedAside, scopedNamedAside]
    })
    const uppercaseMainFooter = h("footer", { children: ["Main Footer"] })
    h("div", { attrs: { role: "MAIN" }, children: [uppercaseMainFooter] })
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
    const details = h("details", { open: true, children: [summaryFirst, summarySecond] })
    const closedSummary = h("summary", { children: ["Closed"] })
    h("details", { children: [closedSummary] })
    const orphanSummary = h("summary", { children: ["Orphan"] })

    const dl = h("datalist", { attrs: { id: "cities" } })
    const comboInput = h("input", { attrs: { type: "text", list: "cities" } })
    const searchComboInput = h("input", { attrs: { type: "search", list: "cities" } })
    const plainSearchInput = h("input", { attrs: { type: "search" } })
    const plainTextInput = h("input", { attrs: { type: "text", list: "missing" } })
    const shadowInputWithOuterList = h("input", { attrs: { type: "text", list: "cities" } })
    h("div", { shadowChildren: [shadowInputWithOuterList] })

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
    const invalidBtnRole = h("button", { attrs: { role: "not-a-role" }, children: ["NativeBtn"] })
    const customRoleEl = h("div", { attrs: { role: "custom-widget" }, children: ["Custom"] })

    const cases: ReadonlyArray<readonly [MockNode, string]> = [
      [thColScope, "columnheader"],
      [thColGroup, "columnheader"],
      [thInThead, "columnheader"],
      [thInTheadWithCornerTd, "columnheader"],
      [thAllThRow, "columnheader"],
      [thMatrixColA, "columnheader"],
      [thMatrixColB, "columnheader"],
      [thRowScope, "rowheader"],
      [thRowGroup, "rowheader"],
      [thRowWithTd, "rowheader"],
      [presTd, ""],
      [presTh, ""],
      [presTr, ""],
      [gridCellCase, "gridcell"],
      [nonListLi, ""],
      [caption, "caption"],
      [thead, "rowgroup"],
      [tbody, "rowgroup"],
      [tfoot, "rowgroup"],
      [tableEl, "table"],
      [topHeader, "banner"],
      [topFooter, "contentinfo"],
      [scopedHeader, "generic"],
      [scopedFooter, "generic"],
      [shadowHeader, "generic"],
      [uppercaseMainFooter, "generic"],
      [scopedUnnamedAside, "generic"],
      [scopedNamedAside, "complementary"],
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
      [shadowInputWithOuterList, "textbox"],
      [areaLink, "link"],
      [areaNoHref, ""],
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
      [invalidBtnRole, "button"],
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

    // Verify end-to-end Locator.role resolution for columnheader, rowheader, and <details>/<summary> expanded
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

    const expandedSummaries = helper.resolve(doc as unknown as Document, {
      _tag: "Role",
      role: "button",
      options: { name: { kind: "string", value: "Toggle", exact: true }, expanded: true }
    })
    Assert.strictEquals(expandedSummaries.length, 1)
    Assert.strictEquals(expandedSummaries[0], summaryFirst as unknown as Element)

    const collapsedSummaries = helper.resolve(doc as unknown as Document, {
      _tag: "Role",
      role: "button",
      options: { name: { kind: "string", value: "Closed", exact: true }, expanded: false }
    })
    Assert.strictEquals(collapsedSummaries.length, 1)
    Assert.strictEquals(collapsedSummaries[0], closedSummary as unknown as Element)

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

    // Re-hidden visibility:hidden grandchild inside visibility:visible child inside visibility:hidden root
    const visRootBtn = h("button", {
      style: { visibility: "hidden" },
      children: [
        "Outer",
        h("span", {
          style: { visibility: "visible" },
          children: [" Mid", h("span", { style: { visibility: "hidden" }, children: [" Secret"] })]
        })
      ]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(visRootBtn as unknown as Element)), "Outer Mid")

    // Hidden <br> and hidden <slot> are ignored
    const hiddenBrBtn = h("button", {
      children: [
        "Ac",
        h("br", { attrs: { "aria-hidden": "true" } }),
        "ti",
        h("br", { style: { display: "none" } }),
        "ve"
      ]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(hiddenBrBtn as unknown as Element)), "Active")
    const hiddenSlotBtn = h("button", {
      shadowChildren: [h("slot", { style: { visibility: "hidden" }, children: ["HiddenFallback"] }), "Visible"]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(hiddenSlotBtn as unknown as Element)), "Visible")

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

    // Title-named landmarks/containers do not get shadowed by inner content; prohibited roles have empty name
    const titledSection = h("section", {
      attrs: { title: "Billing" },
      children: [h("p", { children: ["Balance $10"] })]
    })
    Assert.isTrue(
      matchesAccessibleName(
        titledSection as unknown as Element,
        compileMatcher({ kind: "string", value: "Billing", exact: true }),
        false
      )
    )
    Assert.isFalse(
      matchesAccessibleName(
        titledSection as unknown as Element,
        compileMatcher({ kind: "string", value: "Balance $10" }),
        false
      )
    )
    const titledForm = h("form", {
      attrs: { title: "Login" },
      children: [h("button", { children: ["Sign in"] })]
    })
    Assert.isTrue(
      matchesAccessibleName(
        titledForm as unknown as Element,
        compileMatcher({ kind: "string", value: "Login", exact: true }),
        false
      )
    )
    const prohibitedDiv = h("div", { attrs: { "aria-label": "Secret" }, children: ["Visible"] })
    Assert.isFalse(
      matchesAccessibleName(
        prohibitedDiv as unknown as Element,
        compileMatcher({ kind: "string", value: "Secret" }),
        false
      )
    )
    Assert.isTrue(
      matchesAccessibleName(
        prohibitedDiv as unknown as Element,
        compileMatcher({ kind: "string", value: "", exact: true }),
        false
      )
    )

    // Child with prohibited role ignores aria-labelledby when computing parent name
    h("span", { attrs: { id: "other-lbl" }, children: ["Wrong"] })
    const btnWithProhibitedChild = h("button", {
      children: [h("span", { attrs: { "aria-labelledby": "other-lbl" }, children: ["Real"] })]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(btnWithProhibitedChild as unknown as Element)), "Real")

    // Image alt, SVG <title> (excluding <desc>), and inline SVG aria-label spacing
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
      children: [h("svg", { attrs: { role: "img", "aria-label": "Search" } }), "Results"]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(svgBtn as unknown as Element)), "Search Results")
    const svgTitleBtn = h("button", {
      children: [
        h("svg", {
          children: [
            h("title", { namespaceURI: "http://www.w3.org/2000/svg", children: ["Close"] }),
            h("desc", { namespaceURI: "http://www.w3.org/2000/svg", children: ["Closes dialog"] })
          ]
        })
      ]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(svgTitleBtn as unknown as Element)), "Close")
    const svgStandalone = h("svg", {
      children: [
        h("title", { namespaceURI: "http://www.w3.org/2000/svg", children: ["Revenue"] }),
        h("desc", { namespaceURI: "http://www.w3.org/2000/svg", children: ["Quarterly breakdown"] })
      ]
    })
    Assert.isTrue(
      matchesAccessibleName(
        svgStandalone as unknown as Element,
        compileMatcher({ kind: "string", value: "Revenue", exact: true }),
        false
      )
    )
    Assert.isFalse(
      matchesAccessibleName(
        svgStandalone as unknown as Element,
        compileMatcher({ kind: "string", value: "Quarterly" }),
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

    // Hidden <label>/<legend>/<caption> are excluded; visible ones still apply
    const emailInput = h("input", { attrs: { id: "email-in", type: "email" } })
    const hiddenEmailLabel = h("label", {
      attrs: { for: "email-in" },
      style: { display: "none" },
      children: ["Old"]
    })
    const emailLabel = h("label", {
      attrs: { for: "email-in" },
      children: ["Email ", h("span", { attrs: { "aria-hidden": "true" }, children: ["*"] })]
    })
    hiddenEmailLabel.control = emailInput
    emailLabel.control = emailInput
    emailInput.labels = [hiddenEmailLabel, emailLabel]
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
        matcher: { kind: "string", value: "Old", exact: true }
      }).length,
      0
    )
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Label",
        matcher: { kind: "string", value: "Email", exact: true }
      }).length,
      1
    )

    const fieldsetHiddenLegend = h("fieldset", {
      attrs: { title: "Fallback Group" },
      children: [h("legend", { style: { display: "none" }, children: ["Hidden Legend"] })]
    })
    Assert.isTrue(
      matchesAccessibleName(
        fieldsetHiddenLegend as unknown as Element,
        compileMatcher({ kind: "string", value: "Fallback Group", exact: true }),
        false
      )
    )

    const optUs = h("option", { label: "United States", children: ["US"] })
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

    // Embedded password value excluded; select option label used
    const pwBtn = h("button", {
      children: ["Key ", h("input", { attrs: { type: "password" }, value: "s3cr3t" })]
    })
    Assert.strictEquals(normalizeText(getAccessibleText(pwBtn as unknown as Element)), "Key")

    // aria-labelledby with hidden target, embedded img/input/select/textarea/title, ancestor wrapper, self-ref, circular
    h("span", {
      attrs: { id: "lbl-hidden" },
      style: { display: "none" },
      children: ["Secret ", h("span", { attrs: { "aria-hidden": "true" }, children: ["(x)"] })]
    })
    const labelledBtn = h("button", { attrs: { "aria-labelledby": "lbl-hidden" }, children: ["Ignored"] })
    Assert.strictEquals(resolveLabelledByText(labelledBtn as unknown as Element, doc as unknown as Document), "Secret")

    h("img", { attrs: { id: "ref-img", alt: "Download" } })
    h("input", { attrs: { id: "ref-qty", type: "number" }, value: "5" })
    const refSelOptA = h("option", { children: ["EUR"] })
    const refSelOptB = h("option", { label: "USD", children: ["$"] })
    const refSel = h("select", { attrs: { id: "ref-unit" }, children: [refSelOptA, refSelOptB] })
    refSel.selectedOptions = [refSelOptB]
    h("textarea", { attrs: { id: "ref-note" }, value: "Updated", children: ["Default"] })
    h("span", { attrs: { id: "ref-title", title: "More info" } })
    const comboRefBtn = h("button", {
      attrs: { "aria-labelledby": "ref-img ref-qty ref-unit ref-note ref-title" }
    })
    Assert.strictEquals(
      resolveLabelledByText(comboRefBtn as unknown as Element, doc as unknown as Document),
      "Download 5 USD Updated More info"
    )

    // Ancestor aria-labelledby skips the labelled control itself (and its typed value)
    const wrappedInput = h("input", {
      attrs: { id: "wrapped-in", "aria-labelledby": "wrapped-field" },
      value: "Alice"
    })
    h("div", { attrs: { id: "wrapped-field" }, children: ["Name:", wrappedInput] })
    Assert.strictEquals(resolveLabelledByText(wrappedInput as unknown as Element, doc as unknown as Document), "Name:")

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

    // Shadow DOM ID boundary isolation + <slot> assigned text
    const shadowRefBtn = h("button", { attrs: { "aria-labelledby": "prefix" }, children: ["Local"] })
    h("div", { shadowChildren: [shadowRefBtn] })
    Assert.strictEquals(resolveLabelledByText(shadowRefBtn as unknown as Element, doc as unknown as Document), "")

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
  }),

  Spec.testSync("skips el.innerText on light-DOM containers and reads innerText at most once per element", () => {
    const helper = createLocatorHelper()
    const { doc, h } = makeMockDom()

    const reads = new Map<MockNode, number>()
    let totalReads = 0
    const resetCounts = () => {
      reads.clear()
      totalReads = 0
    }
    const trackInnerText = (el: MockNode, value: () => string) => {
      Object.defineProperty(el, "innerText", {
        configurable: true,
        get: () => {
          totalReads += 1
          reads.set(el, (reads.get(el) ?? 0) + 1)
          return value()
        }
      })
      return el
    }

    // Build a light-DOM tree with grandchildren and >16 direct children (both previously bypassed couldMatchText)
    const wideChildren: Array<MockNode> = []
    for (let i = 0; i < 20; i++) {
      const leaf = trackInnerText(h("span", { attrs: { id: `leaf-${i}` }, children: [`Row ${i}`] }), () => `Row ${i}`)
      const item = trackInnerText(h("div", { attrs: { id: `item-${i}` }, children: [leaf] }), () => `Row ${i}`)
      wideChildren.push(item)
    }
    const wideContainer = trackInnerText(
      h("section", { attrs: { id: "wide" }, children: wideChildren }),
      () => wideChildren.map((c) => c.textContent).join("\n")
    )
    const emptyInnerEl = trackInnerText(
      h("p", { attrs: { id: "empty-inner" }, children: ["HiddenTarget"] }),
      () => ""
    )
    const root = trackInnerText(
      h("main", { attrs: { id: "main" }, children: [wideContainer, emptyInnerEl] }),
      () => wideContainer.textContent
    )

    // 1. Non-matching Text and Filter locators perform zero el.innerText reads on pure light-DOM
    resetCounts()
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Text",
        matcher: { kind: "string", value: "DoesNotExistAnywhere" }
      }).length,
      0
    )
    Assert.strictEquals(totalReads, 0)

    resetCounts()
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Filter",
        base: { _tag: "Css", selector: "div,section,main" },
        hasText: { kind: "string", value: "DoesNotExistAnywhere" }
      }).length,
      0
    )
    Assert.strictEquals(totalReads, 0)

    resetCounts()
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Filter",
        base: { _tag: "Css", selector: "div,section,main" },
        hasNotText: { kind: "string", value: "DoesNotExistAnywhere" }
      }).length,
      22
    )
    Assert.strictEquals(totalReads, 0)

    // 2. Matching Text reads innerText at most once per matching element/ancestor and 0 times on non-matching siblings
    resetCounts()
    const matchedText = helper.resolve(doc as unknown as Document, {
      _tag: "Text",
      matcher: { kind: "string", value: "Row 12", exact: true }
    })
    Assert.strictEquals(matchedText.length, 1)
    Assert.strictEquals((matchedText[0] as unknown as MockNode).getAttribute("id"), "leaf-12")
    for (const count of reads.values()) {
      Assert.strictEquals(count, 1)
    }
    Assert.strictEquals(reads.get(wideChildren[0]) ?? 0, 0)

    // 3. Matching Filter reads innerText once on the matching element and 0 times on non-matching items
    resetCounts()
    const matchedFilter = helper.resolve(doc as unknown as Document, {
      _tag: "Filter",
      base: { _tag: "Css", selector: "div" },
      hasText: { kind: "string", value: "Row 12", exact: true }
    })
    Assert.strictEquals(matchedFilter.length, 1)
    Assert.strictEquals((matchedFilter[0] as unknown as MockNode).getAttribute("id"), "item-12")
    Assert.strictEquals(totalReads, 1)
    Assert.strictEquals(reads.get(wideChildren[12]), 1)

    // 4. Empty innerText ("") does not fall back to textContent
    resetCounts()
    Assert.strictEquals(
      helper.resolve(doc as unknown as Document, {
        _tag: "Text",
        matcher: { kind: "string", value: "HiddenTarget" }
      }).length,
      0
    )
    Assert.strictEquals(reads.get(emptyInnerEl), 1)

    // 5. Non-ASCII textContent bypasses the ASCII subsequence prefilter so CSS text-transform matches
    const nonAsciiDom = makeMockDom()
    let nonAsciiReads = 0
    const nonAsciiEl = nonAsciiDom.h("p", { attrs: { id: "non-ascii" }, children: ["straße"] })
    Object.defineProperty(nonAsciiEl, "innerText", {
      configurable: true,
      get: () => {
        nonAsciiReads += 1
        return "STRASSE"
      }
    })
    const nonAsciiMatches = helper.resolve(nonAsciiDom.doc as unknown as Document, {
      _tag: "Text",
      matcher: { kind: "string", value: "STRASSE", exact: true }
    })
    Assert.strictEquals(nonAsciiMatches.length, 1)
    Assert.strictEquals((nonAsciiMatches[0] as unknown as MockNode).getAttribute("id"), "non-ascii")
    Assert.strictEquals(nonAsciiReads, 1)

    // 6. 2-argument couldMatchText preserves mayHaveShadow fallback while 3-argument respects shadowAncestors
    const missingMatcher = compileMatcher({ kind: "string", value: "DoesNotExist" })
    Assert.isTrue(couldMatchText(wideContainer as unknown as Element, missingMatcher))
    Assert.isFalse(couldMatchText(wideContainer as unknown as Element, missingMatcher, null))
    Assert.isFalse(
      couldMatchText(wideContainer as unknown as Element, missingMatcher, new Set([root as unknown as Node]))
    )
    Assert.isTrue(
      couldMatchText(wideContainer as unknown as Element, missingMatcher, new Set([wideContainer as unknown as Node]))
    )
  }),

  Spec.testSync(
    "indexes shadow hosts, custom elements, and slots per resolve without touching unrelated light DOM",
    () => {
      const helper = createLocatorHelper()
      const { doc, h } = makeMockDom()

      const reads = new Map<MockNode, number>()
      const resetCounts = () => {
        reads.clear()
      }
      const trackInnerText = (el: MockNode, value: () => string) => {
        Object.defineProperty(el, "innerText", {
          configurable: true,
          get: () => {
            reads.set(el, (reads.get(el) ?? 0) + 1)
            return value()
          }
        })
        return el
      }

      // Unrelated deep/wide light-DOM container that must NEVER have innerText read for non-matching queries
      const unrelatedLeaves: Array<MockNode> = []
      for (let i = 0; i < 20; i++) {
        const leaf = trackInnerText(h("span", { children: [`Plain ${i}`] }), () => `Plain ${i}`)
        unrelatedLeaves.push(trackInnerText(h("div", { children: [leaf] }), () => `Plain ${i}`))
      }
      const unrelatedSection = trackInnerText(
        h("section", { attrs: { id: "unrelated" }, children: unrelatedLeaves }),
        () => unrelatedLeaves.map((c) => c.textContent).join("\n")
      )

      // Open shadow host
      const shadowLeaf = trackInnerText(
        h("span", { attrs: { id: "shadow-leaf" }, children: ["Shadow Secret"] }),
        () => "Shadow Secret"
      )
      const shadowHost = trackInnerText(
        h("div", { attrs: { id: "shadow-host" }, shadowChildren: [shadowLeaf] }),
        () => "Shadow Secret"
      )

      // Custom element (hyphenated tagName) without open shadowRoot (e.g. closed shadow or custom rendering)
      const customEl = trackInnerText(
        h("x-badge", { attrs: { id: "custom-badge" } }),
        () => "Custom Badge"
      )

      // Shadow host with <slot> projection where slot/wrapper have empty textContent
      const slotEl = trackInnerText(
        h("slot", { attrs: { id: "proj-slot" }, style: { display: "contents" } }),
        () => "Slotted Value"
      )
      const slotWrapper = trackInnerText(
        h("div", { attrs: { id: "slot-wrap" }, children: [slotEl] }),
        () => "Slotted Value"
      )
      const slottedSpan = trackInnerText(
        h("span", { attrs: { id: "slotted-span" }, children: ["Slotted Value"] }),
        () => "Slotted Value"
      )
      slottedSpan.assignedSlot = slotEl
      const slotHost = trackInnerText(
        h("div", { attrs: { id: "slot-host" }, children: [slottedSpan], shadowChildren: [slotWrapper] }),
        () => "Slotted Value"
      )

      const hybridBranch = trackInnerText(
        h("div", { attrs: { id: "hybrid-branch" }, children: [shadowHost, customEl, slotHost] }),
        () => "Shadow Secret Custom Badge Slotted Value"
      )
      const pageRoot = trackInnerText(
        h("main", { attrs: { id: "page-root" }, children: [unrelatedSection, hybridBranch] }),
        () => "Plain Shadow Secret Custom Badge Slotted Value"
      )

      // Non-matching Text: unrelated light-DOM containers have 0 innerText reads; shadow sources/ancestors read at most once
      resetCounts()
      Assert.strictEquals(
        helper.resolve(doc as unknown as Document, {
          _tag: "Text",
          matcher: { kind: "string", value: "TotallyMissing" }
        }).length,
        0
      )
      Assert.strictEquals(reads.get(unrelatedSection) ?? 0, 0)
      for (const item of unrelatedLeaves) {
        Assert.strictEquals(reads.get(item) ?? 0, 0)
      }
      Assert.strictEquals(reads.get(shadowHost), 1)
      Assert.strictEquals(reads.get(customEl), 1)
      Assert.strictEquals(reads.get(slotEl), 1)
      Assert.strictEquals(reads.get(slotWrapper), 1)
      Assert.strictEquals(reads.get(slotHost), 1)
      Assert.strictEquals(reads.get(hybridBranch), 1)
      Assert.strictEquals(reads.get(pageRoot), 1)
      for (const count of reads.values()) {
        Assert.strictEquals(count, 1)
      }

      // Matching Text finds shadow, custom-element, and slotted content without touching unrelatedSection
      resetCounts()
      const shadowHits = helper.resolve(doc as unknown as Document, {
        _tag: "Text",
        matcher: { kind: "string", value: "Shadow Secret", exact: true }
      })
      Assert.strictEquals(shadowHits.length, 1)
      Assert.strictEquals((shadowHits[0] as unknown as MockNode).getAttribute("id"), "shadow-leaf")
      Assert.strictEquals(reads.get(unrelatedSection) ?? 0, 0)

      resetCounts()
      const customHits = helper.resolve(doc as unknown as Document, {
        _tag: "Filter",
        base: { _tag: "Css", selector: "section,x-badge" },
        hasText: { kind: "string", value: "Custom Badge", exact: true }
      })
      Assert.strictEquals(customHits.length, 1)
      Assert.strictEquals((customHits[0] as unknown as MockNode).getAttribute("id"), "custom-badge")
      Assert.strictEquals(reads.get(unrelatedSection) ?? 0, 0)
      Assert.strictEquals(reads.get(customEl), 1)

      resetCounts()
      const slottedHits = helper.resolve(doc as unknown as Document, {
        _tag: "Text",
        matcher: { kind: "string", value: "Slotted Value", exact: true }
      })
      Assert.strictEquals(slottedHits.length, 1)
      Assert.strictEquals((slottedHits[0] as unknown as MockNode).getAttribute("id"), "slotted-span")
      Assert.strictEquals(reads.get(unrelatedSection) ?? 0, 0)

      // Separate resolve calls do not cache shadow index across DOM mutations
      const dynamic = makeMockDom()
      const dynamicHost = dynamic.h("div", { attrs: { id: "late-host" } })
      Assert.strictEquals(
        helper.resolve(dynamic.doc as unknown as Document, {
          _tag: "Text",
          matcher: { kind: "string", value: "Late Shadow" }
        }).length,
        0
      )
      const lateLeaf = dynamic.h("span", { attrs: { id: "late-leaf" }, children: ["Late Shadow"] })
      const lateSr = {
        nodeType: 11 as const,
        host: dynamicHost,
        childNodes: [lateLeaf],
        children: [lateLeaf],
        getElementById: () => null,
        querySelectorAll: () => [lateLeaf]
      }
      lateLeaf.parentNode = lateSr
      lateLeaf.parentElement = null
      lateLeaf.getRootNode = () => lateSr
      dynamicHost.shadowRoot = lateSr
      const lateHits = helper.resolve(dynamic.doc as unknown as Document, {
        _tag: "Text",
        matcher: { kind: "string", value: "Late Shadow", exact: true }
      })
      Assert.strictEquals(lateHits.length, 1)
      Assert.strictEquals((lateHits[0] as unknown as MockNode).getAttribute("id"), "late-leaf")
    }
  ),

  Spec.testSync(
    "captures compact ARIA snapshots with roles, states, Shadow DOM, password redaction, and bounds",
    () => {
      const { doc, h } = makeMockDom()

      const emailInput = h("input", {
        attrs: { id: "email", type: "text", required: "", "aria-invalid": "true" },
        value: "alice@example.com"
      })
      const emailLabel = h("label", { attrs: { for: "email" }, children: ["Email address"] })
      emailInput.labels = [emailLabel]

      const passwordInput = h("input", {
        attrs: { id: "pw", type: "password", "aria-label": "Password" },
        value: "super-secret-password"
      })

      const rememberCb = h("input", {
        attrs: { type: "checkbox", "aria-label": "Remember me" },
        checked: true
      })
      const partialCb = h("input", {
        attrs: { type: "checkbox", "aria-label": "Select all" },
        indeterminate: true
      })

      const optUsd = h("option", { label: "USD", children: ["USD"] })
      const optEur = h("option", { label: "EUR", children: ["EUR"] })
      const currencySelect = h("select", {
        attrs: { "aria-label": "Currency" },
        children: [optUsd, optEur]
      })
      currencySelect.selectedOptions = [optEur]

      const submitBtn = h("button", { attrs: { disabled: "" }, children: ["Submit order"] })
      const toggleBtn = h("button", {
        attrs: { "aria-pressed": "true", "aria-expanded": "false" },
        children: ["Details"]
      })
      const shadowHost = h("div", {
        shadowChildren: [
          h("section", {
            attrs: { "aria-label": "Shadow panel" },
            children: [
              h("slot", { assigned: [h("a", { attrs: { href: "/help" }, children: ["Need help?"] })] })
            ]
          })
        ]
      })

      const hiddenDiv = h("div", { style: { display: "none" }, children: [h("button", { children: ["Hidden"] })] })
      const ariaHidden = h("div", { attrs: { "aria-hidden": "true" }, children: ["Decorative"] })
      const inertBox = h("div", { attrs: { inert: "" }, children: [h("button", { children: ["Inert"] })] })

      const mainEl = h("main", {
        children: [
          h("h1", { children: ["Checkout"] }),
          h("div", {
            children: [
              emailLabel,
              emailInput,
              passwordInput,
              rememberCb,
              partialCb,
              currencySelect,
              submitBtn,
              toggleBtn,
              shadowHost,
              hiddenDiv,
              ariaHidden,
              inertBox
            ]
          })
        ]
      })

      doc.body = h("body", { children: [mainEl] })
      doc.activeElement = emailInput

      Assert.strictEquals(getAccessibleName(emailInput as unknown as Element), "Email address")
      Assert.strictEquals(getAccessibleName(submitBtn as unknown as Element), "Submit order")

      const snap = captureAriaSnapshot(doc.body as unknown as Element)
      Assert.includes(snap, "- main:")
      Assert.includes(snap, "  - heading \"Checkout\" [level=1]")
      Assert.includes(
        snap,
        "  - textbox \"Email address\" [required] [invalid] [focused] [value=\"alice@example.com\"]"
      )
      Assert.includes(snap, "  - textbox \"Password\" [password]")
      Assert.notIncludes(snap, "super-secret-password")
      Assert.includes(snap, "  - checkbox \"Remember me\" [checked]")
      Assert.includes(snap, "  - checkbox \"Select all\" [checked=mixed]")
      Assert.includes(snap, "  - combobox \"Currency\" [value=\"EUR\"]")
      Assert.includes(snap, "  - button \"Submit order\" [disabled]")
      Assert.includes(snap, "  - button \"Details\" [pressed] [expanded=false]")
      Assert.includes(snap, "  - region \"Shadow panel\":")
      Assert.includes(snap, "    - link \"Need help?\"")
      // Hidden/aria-hidden/inert elements are excluded
      Assert.notIncludes(snap, "Hidden")
      Assert.notIncludes(snap, "Decorative")
      Assert.notIncludes(snap, "Inert")
      // Name-from-content button does not duplicate its text child
      Assert.notIncludes(snap, "- text: \"Submit order\"")

      // Scoped subtree snapshot
      const scoped = captureAriaSnapshot(shadowHost as unknown as Element)
      Assert.strictEquals(scoped, "- region \"Shadow panel\":\n  - link \"Need help?\"")

      // Bounds enforcement (maxNodes and strict maxChars <= limit)
      const boundedNodes = captureAriaSnapshot(doc.body as unknown as Element, { maxNodes: 3 })
      Assert.isTrue(boundedNodes.endsWith("- ... (truncated)"))
      const boundedChars = captureAriaSnapshot(doc.body as unknown as Element, { maxChars: 128 })
      Assert.isTrue(boundedChars.endsWith("- ... (truncated)"))
      Assert.isTrue(boundedChars.length <= 128)

      // Decorative SVGs (presentation/none/unnamed) are dropped, named SVG is kept;
      // closed <details> only walks <summary>; ANSI/control chars are escaped; maxDepth sets truncated
      const edgeDom = makeMockDom()
      const closedDetails = edgeDom.h("details", {
        children: [
          edgeDom.h("summary", { children: ["More info"] }),
          edgeDom.h("p", { children: ["Secret collapsed body"] })
        ]
      })
      const visShadow = edgeDom.h("div", {
        style: { visibility: "hidden" },
        shadowChildren: [
          edgeDom.h("slot", {
            style: { visibility: "visible" },
            assigned: ["Visible slotted text"]
          })
        ]
      })
      const edgeRoot = edgeDom.h("main", {
        children: [
          edgeDom.h("svg", { attrs: { role: "presentation" } }),
          edgeDom.h("svg", { attrs: { role: "none" } }),
          edgeDom.h("svg", { attrs: { "aria-label": "Company logo" } }),
          closedDetails,
          visShadow,
          edgeDom.h("button", { children: ["Click \x1b[31mred\x1b[0m"] })
        ]
      })
      const edgeSnap = captureAriaSnapshot(edgeRoot as unknown as Element)
      Assert.notIncludes(edgeSnap, "- presentation")
      Assert.notIncludes(edgeSnap, "- none")
      Assert.includes(edgeSnap, "- graphics-document \"Company logo\"")
      Assert.includes(edgeSnap, "More info")
      Assert.includes(edgeSnap, "[expanded=false]")
      Assert.notIncludes(edgeSnap, "Secret collapsed body")
      Assert.includes(edgeSnap, "Visible slotted text")
      Assert.notIncludes(edgeSnap, "\x1b")
      Assert.includes(edgeSnap, "\\u001b[31m")

      // maxDepth cutoff preserves parent container and appends truncation marker
      const deepSnap = captureAriaSnapshot(edgeRoot as unknown as Element, { maxDepth: 1 })
      Assert.includes(deepSnap, "- main:")
      Assert.isTrue(deepSnap.endsWith("- ... (truncated)"))
    }
  )
])
