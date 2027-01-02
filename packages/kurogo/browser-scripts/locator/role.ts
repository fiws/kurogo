import { BUTTON_INPUT_TYPES, isAriaHiddenOrInert } from "./dom.ts"
import { type CompiledMatcher, couldMatchText } from "./text.ts"

const VALID_ROLES = new Set([
  "alert",
  "alertdialog",
  "application",
  "article",
  "banner",
  "blockquote",
  "button",
  "caption",
  "cell",
  "checkbox",
  "code",
  "columnheader",
  "combobox",
  "complementary",
  "contentinfo",
  "definition",
  "deletion",
  "dialog",
  "document",
  "emphasis",
  "feed",
  "figure",
  "form",
  "generic",
  "graphics-document",
  "graphics-object",
  "graphics-symbol",
  "grid",
  "gridcell",
  "group",
  "heading",
  "img",
  "insertion",
  "link",
  "list",
  "listbox",
  "listitem",
  "log",
  "main",
  "marquee",
  "math",
  "menu",
  "menubar",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "meter",
  "navigation",
  "none",
  "note",
  "option",
  "paragraph",
  "presentation",
  "progressbar",
  "radio",
  "radiogroup",
  "region",
  "row",
  "rowgroup",
  "rowheader",
  "scrollbar",
  "search",
  "searchbox",
  "separator",
  "slider",
  "spinbutton",
  "status",
  "strong",
  "subscript",
  "superscript",
  "switch",
  "tab",
  "table",
  "tablist",
  "tabpanel",
  "term",
  "textbox",
  "time",
  "timer",
  "toolbar",
  "tooltip",
  "tree",
  "treegrid",
  "treeitem"
])

const PROHIBITED_NAME_ROLES = new Set([
  "caption",
  "code",
  "deletion",
  "emphasis",
  "generic",
  "insertion",
  "none",
  "paragraph",
  "presentation",
  "strong",
  "subscript",
  "superscript"
])

export const NAME_FROM_CONTENT_ROLES = new Set([
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "switch",
  "tab",
  "tooltip",
  "treeitem"
])

export const ACCESSIBLE_NON_TEXT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "head",
  "meta",
  "link",
  "desc",
  "defs"
])

const BLOCK_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "br",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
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
  "hgroup",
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

const HEADER_FOOTER_SECTIONING_TAGS = new Set(["article", "aside", "main", "nav", "section"])
const HEADER_FOOTER_SECTIONING_ROLES = new Set(["article", "complementary", "main", "navigation", "region"])
const ASIDE_SECTIONING_TAGS = new Set(["article", "aside", "nav", "section"])
const ASIDE_SECTIONING_ROLES = new Set(["article", "complementary", "navigation", "region"])
const PRESENTATIONAL_ROLES = new Set(["presentation", "none"])
const LIST_CONTAINER_TAGS = new Set(["ul", "ol", "menu"])

export type StyleCache = WeakMap<Element, CSSStyleDeclaration | null>

export const ROLE_SELECTORS: Record<string, string | undefined> = Object.assign(Object.create(null), {
  article: "article,[role]",
  banner: "header,[role]",
  blockquote: "blockquote,[role]",
  button:
    "button,input[type=\"button\" i],input[type=\"submit\" i],input[type=\"reset\" i],input[type=\"image\" i],summary,[role]",
  caption: "caption,[role]",
  cell: "td,[role]",
  checkbox: "input[type=\"checkbox\" i],[role]",
  code: "code,[role]",
  columnheader: "th,[role]",
  combobox: "select,input[list],[role]",
  complementary: "aside,[role]",
  contentinfo: "footer,[role]",
  definition: "dd,[role]",
  deletion: "del,s,[role]",
  dialog: "dialog,[role]",
  document: "html,[role]",
  emphasis: "em,[role]",
  figure: "figure,[role]",
  form: "form,[role]",
  generic: "div,span,a,aside,b,bdi,bdo,body,data,footer,header,i,pre,q,samp,section,small,u,[role]",
  "graphics-document": "svg,[role]",
  gridcell: "td,[role]",
  group: "fieldset,optgroup,details,address,hgroup,[role]",
  heading: "h1,h2,h3,h4,h5,h6,[role]",
  img: "img,[role]",
  insertion: "ins,[role]",
  link: "a[href],area[href],[role]",
  list: "ul,ol,menu,[role]",
  listbox: "select,datalist,[role]",
  listitem: "li,[role]",
  main: "main,[role]",
  math: "math,[role]",
  meter: "meter,[role]",
  navigation: "nav,[role]",
  option: "option,[role]",
  paragraph: "p,[role]",
  presentation: "img,[role]",
  progressbar: "progress,[role]",
  radio: "input[type=\"radio\" i],[role]",
  region: "section,[role]",
  row: "tr,[role]",
  rowgroup: "thead,tbody,tfoot,[role]",
  rowheader: "th,[role]",
  search: "search,[role]",
  searchbox: "input[type=\"search\" i],[role]",
  separator: "hr,[role]",
  slider: "input[type=\"range\" i],[role]",
  spinbutton: "input[type=\"number\" i],[role]",
  status: "output,[role]",
  strong: "strong,[role]",
  subscript: "sub,[role]",
  superscript: "sup,[role]",
  table: "table,[role]",
  term: "dfn,dt,[role]",
  textbox: "input,textarea,[role]",
  time: "time,[role]"
})

const getParentElement = (el: Element): Element | null =>
  el.parentElement || (el.parentNode && el.parentNode.nodeType === 1 ? (el.parentNode as Element) : null)

const getComposedParent = (el: Element): Element | null => {
  const direct = getParentElement(el)
  if (direct) return direct
  const root = el.parentNode || (typeof el.getRootNode === "function" ? el.getRootNode() : null)
  if (root && "host" in root && (root as ShadowRoot).host) return (root as ShadowRoot).host
  return null
}

const getFirstDirectChildByTag = (el: Element, childTag: string): Element | null => {
  const kids = el.children
  if (!kids) return null
  for (let i = 0; i < kids.length; i++) {
    if ((kids[i].tagName || "").toLowerCase() === childTag) return kids[i]
  }
  return null
}

const getElementByIdInScope = (el: Element, id: string, doc: Document | null | undefined): Element | null => {
  const rootNode = (typeof el.getRootNode === "function" ? el.getRootNode() : doc) as Document | ShadowRoot | null
  if (rootNode && typeof (rootNode as Document).getElementById === "function") {
    const found = (rootNode as Document).getElementById(id)
    if (found) return found
    if (rootNode !== doc) return null
  }
  return doc && typeof doc.getElementById === "function" ? doc.getElementById(id) : null
}

const parseValidExplicitRole = (el: Element): string | null => {
  const explicit = typeof el.getAttribute === "function" ? el.getAttribute("role") : null
  if (!explicit) return null
  const trimmed = explicit.trim()
  if (!trimmed) return null
  const tokens = trimmed.split(/\s+/)
  for (let i = 0; i < tokens.length; i++) {
    const lower = tokens[i].toLowerCase()
    if (VALID_ROLES.has(lower)) return lower
  }
  return null
}

const getFirstExplicitRoleToken = (el: Element): string | null => {
  const explicit = typeof el.getAttribute === "function" ? el.getAttribute("role") : null
  if (!explicit) return null
  const trimmed = explicit.trim()
  if (!trimmed) return null
  return trimmed.split(/\s+/)[0].toLowerCase()
}

const isScopedTo = (el: Element, tags: ReadonlySet<string>, roles: ReadonlySet<string>): boolean => {
  let cur = getComposedParent(el)
  while (cur) {
    const explicit = parseValidExplicitRole(cur)
    if (explicit) {
      if (roles.has(explicit)) return true
    } else if (tags.has((cur.tagName || "").toLowerCase())) {
      return true
    }
    cur = getComposedParent(cur)
  }
  return false
}

const findTableContainer = (el: Element): Element | null => {
  let cur = getParentElement(el)
  while (cur) {
    const tag = (cur.tagName || "").toLowerCase()
    const explicit = parseValidExplicitRole(cur)
    if (tag === "table" || explicit === "table" || explicit === "grid" || explicit === "treegrid") {
      return cur
    }
    cur = getParentElement(cur)
  }
  if (typeof el.closest === "function") {
    return el.closest("table,[role=\"table\" i],[role=\"grid\" i],[role=\"treegrid\" i]")
  }
  return null
}

const getTableContainerRole = (el: Element): string => {
  const container = findTableContainer(el)
  if (!container) return "table"
  const explicit = parseValidExplicitRole(container)
  if (explicit) return explicit
  return (container.tagName || "").toLowerCase() === "table" ? "table" : ""
}

const isInPresentationalTable = (el: Element): boolean => PRESENTATIONAL_ROLES.has(getTableContainerRole(el))

const isInNonListContainer = (el: Element): boolean => {
  let cur = getParentElement(el)
  while (cur) {
    const tag = (cur.tagName || "").toLowerCase()
    if (LIST_CONTAINER_TAGS.has(tag)) {
      const explicit = parseValidExplicitRole(cur)
      return Boolean(explicit && explicit !== "list")
    }
    const explicit = parseValidExplicitRole(cur)
    if (explicit === "list") return false
    cur = getParentElement(cur)
  }
  return false
}

const isDetailsSummary = (el: Element): boolean => {
  const parent = getParentElement(el)
  if (!parent || (parent.tagName || "").toLowerCase() !== "details") return false
  const kids = parent.children
  if (!kids) return true
  for (let i = 0; i < kids.length; i++) {
    if ((kids[i].tagName || "").toLowerCase() === "summary") return kids[i] === el
  }
  return false
}

const hasDatalist = (el: Element): boolean => {
  const htmlInput = el as HTMLInputElement
  if (htmlInput.list !== undefined) return Boolean(htmlInput.list)
  const listId = typeof el.getAttribute === "function" ? el.getAttribute("list") : null
  if (!listId) return false
  const ref = getElementByIdInScope(el, listId, el.ownerDocument)
  return Boolean(ref && (ref.tagName || "").toLowerCase() === "datalist")
}

const hasAuthorAccessibleName = (el: Element, styleCache?: StyleCache): boolean => {
  const ariaLabel = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null
  if (ariaLabel && ariaLabel.trim()) return true
  const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
  if (title && title.trim()) return true
  return Boolean(resolveLabelledByText(el, el.ownerDocument, styleCache))
}

const nativeImplicitRole = (el: Element, styleCache?: StyleCache): string => {
  const tag = (el.tagName || "").toLowerCase()
  switch (tag) {
    case "a":
      return el.hasAttribute("href") ? "link" : "generic"
    case "area":
      return el.hasAttribute("href") ? "link" : ""
    case "article":
      return "article"
    case "aside":
      return isScopedTo(el, ASIDE_SECTIONING_TAGS, ASIDE_SECTIONING_ROLES) && !hasAuthorAccessibleName(el, styleCache)
        ? "generic"
        : "complementary"
    case "address":
    case "details":
    case "fieldset":
    case "hgroup":
    case "optgroup":
      return "group"
    case "b":
    case "bdi":
    case "bdo":
    case "body":
    case "data":
    case "div":
    case "i":
    case "pre":
    case "q":
    case "samp":
    case "small":
    case "span":
    case "u":
      return "generic"
    case "blockquote":
      return "blockquote"
    case "button":
      return "button"
    case "caption":
      return isInPresentationalTable(el) ? "" : "caption"
    case "code":
      return "code"
    case "datalist":
      return "listbox"
    case "dd":
      return "definition"
    case "del":
    case "s":
      return "deletion"
    case "dfn":
    case "dt":
      return "term"
    case "dialog":
      return "dialog"
    case "em":
      return "emphasis"
    case "figure":
      return "figure"
    case "footer":
      return isScopedTo(el, HEADER_FOOTER_SECTIONING_TAGS, HEADER_FOOTER_SECTIONING_ROLES) ? "generic" : "contentinfo"
    case "form":
      return hasAuthorAccessibleName(el, styleCache) ? "form" : ""
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading"
    case "header":
      return isScopedTo(el, HEADER_FOOTER_SECTIONING_TAGS, HEADER_FOOTER_SECTIONING_ROLES) ? "generic" : "banner"
    case "hr":
      return "separator"
    case "html":
      return "document"
    case "img": {
      const alt = typeof el.getAttribute === "function" ? el.getAttribute("alt") : null
      if (
        alt === "" &&
        !(el.getAttribute("aria-label") || "").trim() &&
        !(el.getAttribute("aria-labelledby") || "").trim() &&
        !(el.getAttribute("title") || "").trim()
      ) {
        return "presentation"
      }
      return "img"
    }
    case "input": {
      const t = (el.getAttribute("type") || "text").toLowerCase()
      if (
        t === "hidden" ||
        t === "file" ||
        t === "date" ||
        t === "datetime-local" ||
        t === "month" ||
        t === "time" ||
        t === "week" ||
        t === "color" ||
        t === "password"
      ) {
        return ""
      }
      if (t === "checkbox") return "checkbox"
      if (t === "radio") return "radio"
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button"
      if (t === "range") return "slider"
      if (t === "number") return "spinbutton"
      if (t === "search") return hasDatalist(el) ? "combobox" : "searchbox"
      return hasDatalist(el) ? "combobox" : "textbox"
    }
    case "ins":
      return "insertion"
    case "li":
      return isInNonListContainer(el) ? "" : "listitem"
    case "main":
      return "main"
    case "math":
      return "math"
    case "menu":
    case "ol":
    case "ul":
      return "list"
    case "meter":
      return "meter"
    case "nav":
      return "navigation"
    case "option":
      return "option"
    case "output":
      return "status"
    case "p":
      return "paragraph"
    case "progress":
      return "progressbar"
    case "search":
      return "search"
    case "section":
      return hasAuthorAccessibleName(el, styleCache) ? "region" : "generic"
    case "select": {
      const sel = el as HTMLSelectElement
      const isMultiple = Boolean(sel.multiple) || (typeof el.hasAttribute === "function" && el.hasAttribute("multiple"))
      const size = typeof sel.size === "number"
        ? sel.size
        : Number(typeof el.getAttribute === "function" ? el.getAttribute("size") || 0 : 0)
      return isMultiple || size > 1 ? "listbox" : "combobox"
    }
    case "strong":
      return "strong"
    case "sub":
      return "subscript"
    case "summary":
      return isDetailsSummary(el) ? "button" : ""
    case "sup":
      return "superscript"
    case "svg":
      return "graphics-document"
    case "table":
      return "table"
    case "tbody":
    case "tfoot":
    case "thead":
      return isInPresentationalTable(el) ? "" : "rowgroup"
    case "td": {
      const cRole = getTableContainerRole(el)
      if (PRESENTATIONAL_ROLES.has(cRole)) return ""
      return cRole === "grid" || cRole === "treegrid" ? "gridcell" : "cell"
    }
    case "textarea":
      return "textbox"
    case "th": {
      if (isInPresentationalTable(el)) return ""
      const scope = (typeof el.getAttribute === "function" ? el.getAttribute("scope") || "" : "").trim().toLowerCase()
      if (scope === "row" || scope === "rowgroup") return "rowheader"
      if (scope === "col" || scope === "colgroup") return "columnheader"
      const parent = getParentElement(el)
      const row = parent && (parent.tagName || "").toLowerCase() === "tr"
        ? parent
        : (typeof el.closest === "function" ? el.closest("tr") : null)
      if (row) {
        const rowParent = getParentElement(row)
        if (rowParent && (rowParent.tagName || "").toLowerCase() === "thead") return "columnheader"
        const cells = row.children
        if (cells) {
          let thCount = 0
          let hasTdBefore = false
          let hasTdAfter = false
          let seenSelf = false
          for (let i = 0; i < cells.length; i++) {
            const cell = cells[i]
            const cTag = (cell.tagName || "").toLowerCase()
            if (cell === el) seenSelf = true
            if (cTag === "th") thCount++
            else if (cTag === "td") {
              if (seenSelf) hasTdAfter = true
              else hasTdBefore = true
            }
          }
          if (hasTdAfter) return "rowheader"
          if (hasTdBefore && thCount <= 1) return "rowheader"
        }
      }
      return "columnheader"
    }
    case "time":
      return "time"
    case "tr":
      return isInPresentationalTable(el) ? "" : "row"
    default:
      return ""
  }
}

export const implicitRole = (el: Element, styleCache?: StyleCache): string => {
  const validExplicit = parseValidExplicitRole(el)
  if (validExplicit) return validExplicit
  const native = nativeImplicitRole(el, styleCache)
  if (native && native !== "generic") return native
  const fallbackToken = getFirstExplicitRoleToken(el)
  if (fallbackToken) return fallbackToken
  return native
}

export const isAriaHiddenSelf = (el: Element): boolean =>
  (typeof el.getAttribute === "function" &&
    String(el.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true") ||
  (typeof el.hasAttribute === "function" && el.hasAttribute("inert"))

export const getStyle = (el: Element, styleCache?: StyleCache): CSSStyleDeclaration | null => {
  if (styleCache) {
    const cached = styleCache.get(el)
    if (cached !== undefined) return cached
  }
  const win = el.ownerDocument && el.ownerDocument.defaultView
  const style = win && typeof win.getComputedStyle === "function" ? (win.getComputedStyle(el) || null) : null
  if (styleCache) styleCache.set(el, style)
  return style
}

export const isDisplayNone = (el: Element, style: CSSStyleDeclaration | null): boolean => {
  if (style && style.display) return style.display === "none"
  return typeof el.hasAttribute === "function" && el.hasAttribute("hidden")
}

export const isVisibilityHidden = (style: CSSStyleDeclaration | null): boolean =>
  Boolean(style && (style.visibility === "hidden" || style.visibility === "collapse"))

const isInlineDisplay = (el: Element, style: CSSStyleDeclaration | null): boolean => {
  const tag = (el.tagName || "").toLowerCase()
  if (tag === "br" || tag === "svg") return false
  if (style && style.display) {
    const d = style.display
    return d === "inline" || d === "contents" || d === "ruby" || d.startsWith("inline-")
  }
  return !BLOCK_TAGS.has(tag)
}

const isSvgElement = (el: Element): boolean => {
  if (el.namespaceURI === "http://www.w3.org/2000/svg") return true
  const parent = getParentElement(el)
  return Boolean(parent && (parent.tagName || "").toLowerCase() === "svg")
}

const getEmbeddedElementText = (el: Element): { readonly handled: boolean; readonly text: string } => {
  const tag = (el.tagName || "").toLowerCase()
  const inputType = tag === "input"
    ? ((typeof el.getAttribute === "function" && el.getAttribute("type")) || "text").toLowerCase()
    : ""
  if (tag === "img" || tag === "area" || (tag === "input" && inputType === "image")) {
    const alt = typeof el.getAttribute === "function" ? el.getAttribute("alt") : null
    if (alt && alt.trim()) return { handled: true, text: alt }
    if (alt === null) {
      const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
      if (title && title.trim()) return { handled: true, text: title }
      if (tag === "input" && inputType === "image") return { handled: true, text: "Submit" }
    }
    return { handled: true, text: "" }
  }
  if (tag === "input") {
    if (BUTTON_INPUT_TYPES.has(inputType)) {
      const text = (el as HTMLInputElement).value ||
        (inputType === "submit" ? "Submit" : inputType === "reset" ? "Reset" : "")
      return { handled: true, text }
    }
    if (
      inputType !== "hidden" &&
      inputType !== "checkbox" &&
      inputType !== "radio" &&
      inputType !== "password" &&
      inputType !== "file" &&
      inputType !== "color"
    ) {
      return { handled: true, text: (el as HTMLInputElement).value || "" }
    }
    return { handled: true, text: "" }
  }
  if (tag === "textarea") {
    return { handled: true, text: (el as HTMLTextAreaElement).value || "" }
  }
  if (tag === "select") {
    const sel = el as HTMLSelectElement
    const optsList = sel.selectedOptions
    if (optsList && optsList.length > 0) {
      return {
        handled: true,
        text: Array.from(optsList).map((o) => (o as HTMLOptionElement).label || o.textContent || "").join(" ")
      }
    }
    if (sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
      const selectedOpt = sel.options[sel.selectedIndex] as HTMLOptionElement
      return { handled: true, text: selectedOpt.label || selectedOpt.textContent || "" }
    }
    return { handled: true, text: "" }
  }
  return { handled: false, text: "" }
}

const getDirectSvgTitleText = (
  el: Element,
  visited: Set<Element>,
  inLabelledBy: boolean,
  styleCache?: StyleCache
): string => {
  const titleEl = getFirstDirectChildByTag(el, "title")
  if (!titleEl || isAriaHiddenSelf(titleEl)) return ""
  return getAccessibleText(titleEl, { visited, inLabelledBy, styleCache }).trim()
}

export interface AccessibleTextOptions {
  readonly visited?: Set<Element> | undefined
  readonly inLabelledBy?: boolean | undefined
  readonly respectSelfVisibility?: boolean | undefined
  readonly styleCache?: StyleCache | undefined
}

export const getAccessibleText = (el: Element, opts?: AccessibleTextOptions): string => {
  const styleCache = opts?.styleCache
  const rootStyle = getStyle(el, styleCache)
  if (opts?.respectSelfVisibility) {
    if (isAriaHiddenOrInert(el) || isDisplayNone(el, rootStyle)) return ""
  }
  const rootTag = (el.tagName || "").toLowerCase()
  const rootNodes = rootTag === "slot"
    ? (() => {
      const slotEl = el as HTMLSlotElement
      const assigned = typeof slotEl.assignedNodes === "function" ? slotEl.assignedNodes({ flatten: true }) : []
      return assigned.length > 0 ? assigned : el.childNodes
    })()
    : (el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes)
  if (!rootNodes || typeof rootNodes.length !== "number") {
    if (opts?.respectSelfVisibility && isVisibilityHidden(rootStyle)) return ""
    const htmlEl = el as HTMLElement
    return htmlEl.innerText !== undefined ? htmlEl.innerText : (el.textContent || "")
  }

  const visited = opts?.visited ?? new Set<Element>()
  const inLabelledBy = Boolean(opts?.inLabelledBy)
  const rootVisHidden = isVisibilityHidden(rootStyle)
  const initialIgnoreVisHidden = !opts?.respectSelfVisibility && rootVisHidden

  const walkNodeList = (
    nodes: ArrayLike<Node>,
    skipOwnTextNodes: boolean,
    ignoreVisHidden: boolean
  ): string => {
    let out = ""
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (!node) continue
      if (node.nodeType === 3) {
        if (!skipOwnTextNodes) out += node.nodeValue || ""
        continue
      }
      if (node.nodeType !== 1) continue
      const child = node as Element
      const cTag = (child.tagName || "").toLowerCase()
      if (ACCESSIBLE_NON_TEXT_TAGS.has(cTag)) continue
      if (cTag === "title" && !isSvgElement(child)) continue
      if (isAriaHiddenSelf(child)) continue
      if (visited.has(child)) continue
      const cStyle = getStyle(child, styleCache)
      if (isDisplayNone(child, cStyle)) continue

      const cRawVisHidden = isVisibilityHidden(cStyle)
      const nextIgnoreVisHidden = ignoreVisHidden && cRawVisHidden
      const childVisHidden = !nextIgnoreVisHidden && cRawVisHidden

      if (cTag === "br") {
        if (!skipOwnTextNodes && !childVisHidden) out += " "
        continue
      }

      if (cTag === "slot") {
        const slotEl = child as HTMLSlotElement
        const assigned = typeof slotEl.assignedNodes === "function" ? slotEl.assignedNodes({ flatten: true }) : []
        const slotNodes = assigned.length > 0 ? assigned : child.childNodes
        if (slotNodes && slotNodes.length > 0) {
          const slotText = walkNodeList(slotNodes, childVisHidden || skipOwnTextNodes, nextIgnoreVisHidden)
          if (slotText) out += slotText
        }
        continue
      }

      let childText = ""
      let spaceSeparate = !isInlineDisplay(child, cStyle)

      if (!childVisHidden) {
        let childRole: string | undefined
        const getChildRole = (): string => {
          if (childRole === undefined) childRole = implicitRole(child, styleCache)
          return childRole
        }
        if (!inLabelledBy && typeof child.getAttribute === "function" && child.getAttribute("aria-labelledby")) {
          if (!PROHIBITED_NAME_ROLES.has(getChildRole())) {
            const lb = resolveLabelledByTextInternal(child, child.ownerDocument, visited, styleCache)
            if (lb) {
              childText = lb
              spaceSeparate = true
            }
          }
        }
        if (!childText) {
          const al = typeof child.getAttribute === "function" ? child.getAttribute("aria-label") : null
          if (al && al.trim() && !PROHIBITED_NAME_ROLES.has(getChildRole())) {
            childText = al
            spaceSeparate = true
          }
        }
        if (!childText) {
          const embedded = getEmbeddedElementText(child)
          if (embedded.handled) {
            if (embedded.text) out += ` ${embedded.text} `
            continue
          }
        }
        if (!childText && cTag === "svg") {
          const svgTitle = getDirectSvgTitleText(child, visited, inLabelledBy, styleCache)
          if (svgTitle) {
            childText = svgTitle
            spaceSeparate = true
          }
        }
      }

      if (!childText) {
        visited.add(child)
        const childNodes = child.shadowRoot ? child.shadowRoot.childNodes : child.childNodes
        if (childNodes && typeof childNodes.length === "number") {
          childText = walkNodeList(childNodes, childVisHidden, nextIgnoreVisHidden)
        } else if (!childVisHidden) {
          const htmlChild = child as HTMLElement
          childText = htmlChild.innerText !== undefined ? htmlChild.innerText : (child.textContent || "")
        }
        visited.delete(child)
      }

      if (childText) {
        out += spaceSeparate ? ` ${childText} ` : childText
      }
    }
    return out
  }

  const alreadyVisited = visited.has(el)
  if (!alreadyVisited) visited.add(el)
  try {
    return walkNodeList(rootNodes, Boolean(opts?.respectSelfVisibility) && rootVisHidden, initialIgnoreVisHidden)
  } finally {
    if (!alreadyVisited) visited.delete(el)
  }
}

const getLabelledByTargetText = (
  ref: Element,
  visited: Set<Element>,
  styleCache?: StyleCache
): string => {
  const refAriaLabel = typeof ref.getAttribute === "function" ? ref.getAttribute("aria-label") : null
  if (refAriaLabel && refAriaLabel.trim()) {
    const refRole = implicitRole(ref, styleCache)
    if (!PROHIBITED_NAME_ROLES.has(refRole)) return refAriaLabel.trim()
  }
  const embedded = getEmbeddedElementText(ref)
  if (embedded.handled) return embedded.text.trim()
  const refTag = (ref.tagName || "").toLowerCase()
  if (refTag === "svg") {
    const svgTitle = getDirectSvgTitleText(ref, visited, true, styleCache)
    if (svgTitle) return svgTitle
  }
  const text = getAccessibleText(ref, { visited, inLabelledBy: true, styleCache }).trim()
  if (text) return text
  const title = typeof ref.getAttribute === "function" ? ref.getAttribute("title") : null
  return title ? title.trim() : ""
}

const resolveLabelledByTextInternal = (
  el: Element,
  doc: Document | null | undefined,
  visited: Set<Element>,
  styleCache?: StyleCache
): string => {
  const labelledBy = typeof el.getAttribute === "function" ? el.getAttribute("aria-labelledby") : null
  if (!labelledBy) return ""
  const hadEl = visited.has(el)
  if (!hadEl) visited.add(el)
  try {
    const parts = labelledBy.trim().split(/\s+/).map((id) => {
      const ref = getElementByIdInScope(el, id, doc)
      if (!ref) return ""
      if (ref !== el && visited.has(ref)) return ""
      return getLabelledByTargetText(ref, visited, styleCache)
    }).filter(Boolean)
    return parts.join(" ").trim()
  } finally {
    if (!hadEl) visited.delete(el)
  }
}

export const resolveLabelledByText = (
  el: Element,
  doc: Document | null | undefined,
  styleCache?: StyleCache
): string => resolveLabelledByTextInternal(el, doc, new Set<Element>(), styleCache)

export const parseAriaTriBool = (raw: string | null | undefined): boolean | undefined => {
  if (raw === null || raw === undefined) return undefined
  const lower = String(raw).trim().toLowerCase()
  if (lower === "true") return true
  if (lower === "false") return false
  return undefined
}

export const matchesAccessibleName = (
  el: Element,
  nameMatcher: CompiledMatcher,
  hasLabels: boolean,
  resolvedRole?: string,
  styleCache?: StyleCache
): boolean => {
  const role = resolvedRole ?? implicitRole(el, styleCache)
  if (PROHIBITED_NAME_ROLES.has(role)) return nameMatcher.test("")
  const doc = el.ownerDocument
  const labelledByText = resolveLabelledByText(el, doc, styleCache)
  if (labelledByText) return nameMatcher.test(labelledByText)
  const ariaLabel = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null
  if (ariaLabel && ariaLabel.trim()) return nameMatcher.test(ariaLabel)
  if (hasLabels || (typeof el.getRootNode === "function" && el.getRootNode() !== doc)) {
    const labels = (el as HTMLInputElement).labels
    if (labels && labels.length > 0) {
      const visited = new Set<Element>([el])
      const labelText = Array.from(labels)
        .map((l) => getAccessibleText(l, { visited, respectSelfVisibility: true, styleCache }).trim())
        .filter(Boolean)
        .join(" ")
        .trim()
      if (labelText) return nameMatcher.test(labelText)
    }
  }
  const tag = (el.tagName || "").toLowerCase()
  const inputType = tag === "input"
    ? ((typeof el.getAttribute === "function" && el.getAttribute("type")) || "text").toLowerCase()
    : ""
  if (tag === "img" || tag === "area" || (tag === "input" && inputType === "image")) {
    const alt = typeof el.getAttribute === "function" ? el.getAttribute("alt") : null
    if (alt && alt.trim()) return nameMatcher.test(alt)
  }
  if (tag === "input" && BUTTON_INPUT_TYPES.has(inputType)) {
    const btnVal = (el as HTMLInputElement).value ||
      (inputType === "submit" ? "Submit" : inputType === "reset" ? "Reset" : "")
    if (btnVal && String(btnVal).trim()) return nameMatcher.test(btnVal)
  }
  if (tag === "fieldset") {
    const legend = getFirstDirectChildByTag(el, "legend")
    if (legend) {
      const legendText = getAccessibleText(legend, { respectSelfVisibility: true, styleCache })
      if (legendText && legendText.trim()) return nameMatcher.test(legendText)
    }
  }
  if (tag === "table") {
    const caption = (el as HTMLTableElement).caption || getFirstDirectChildByTag(el, "caption")
    if (caption) {
      const captionText = getAccessibleText(caption, { respectSelfVisibility: true, styleCache })
      if (captionText && captionText.trim()) return nameMatcher.test(captionText)
    }
  }
  if (tag === "figure") {
    const figcaption = getFirstDirectChildByTag(el, "figcaption")
    if (figcaption) {
      const captionText = getAccessibleText(figcaption, { respectSelfVisibility: true, styleCache })
      if (captionText && captionText.trim()) return nameMatcher.test(captionText)
    }
  }
  if (tag === "svg") {
    const svgTitle = getDirectSvgTitleText(el, new Set<Element>([el]), false, styleCache)
    if (svgTitle) return nameMatcher.test(svgTitle)
  }
  const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
  const hasTitle = Boolean(title && title.trim())
  const allowsNameFromContent = NAME_FROM_CONTENT_ROLES.has(role) || (role !== "" && !VALID_ROLES.has(role))
  if (allowsNameFromContent && tag !== "input" && tag !== "textarea" && tag !== "select") {
    const isLeaf = el.firstElementChild === null && !el.shadowRoot
    if (isLeaf && !hasTitle && !couldMatchText(el, nameMatcher)) return false
    const text = getAccessibleText(el, { styleCache })
    if (text && text.trim()) return nameMatcher.test(text)
  }
  if (tag === "input" || tag === "textarea") {
    const placeholder = typeof el.getAttribute === "function" ? el.getAttribute("placeholder") : null
    if (placeholder && placeholder.trim()) return nameMatcher.test(placeholder)
  }
  if (hasTitle) return nameMatcher.test(title)
  if (tag === "input" && inputType === "image") return nameMatcher.test("Submit")
  return nameMatcher.test("")
}

export const getAccessibleName = (
  el: Element,
  resolvedRole?: string,
  styleCache?: StyleCache
): string => {
  const role = resolvedRole ?? implicitRole(el, styleCache)
  if (PROHIBITED_NAME_ROLES.has(role)) return ""
  const doc = el.ownerDocument
  const labelledByText = resolveLabelledByText(el, doc, styleCache)
  if (labelledByText) return labelledByText
  const ariaLabel = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null
  if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim()
  const labels = (el as HTMLInputElement).labels
  if (labels && labels.length > 0) {
    const visited = new Set<Element>([el])
    const labelText = Array.from(labels)
      .map((l) => getAccessibleText(l, { visited, respectSelfVisibility: true, styleCache }).trim())
      .filter(Boolean)
      .join(" ")
      .trim()
    if (labelText) return labelText
  }
  const tag = (el.tagName || "").toLowerCase()
  const inputType = tag === "input"
    ? ((typeof el.getAttribute === "function" && el.getAttribute("type")) || "text").toLowerCase()
    : ""
  if (tag === "img" || tag === "area" || (tag === "input" && inputType === "image")) {
    const alt = typeof el.getAttribute === "function" ? el.getAttribute("alt") : null
    if (alt && alt.trim()) return alt.trim()
  }
  if (tag === "input" && BUTTON_INPUT_TYPES.has(inputType)) {
    const btnVal = (el as HTMLInputElement).value ||
      (inputType === "submit" ? "Submit" : inputType === "reset" ? "Reset" : "")
    if (btnVal && String(btnVal).trim()) return String(btnVal).trim()
  }
  if (tag === "fieldset") {
    const legend = getFirstDirectChildByTag(el, "legend")
    if (legend) {
      const legendText = getAccessibleText(legend, { respectSelfVisibility: true, styleCache }).trim()
      if (legendText) return legendText
    }
  }
  if (tag === "table") {
    const caption = (el as HTMLTableElement).caption || getFirstDirectChildByTag(el, "caption")
    if (caption) {
      const captionText = getAccessibleText(caption, { respectSelfVisibility: true, styleCache }).trim()
      if (captionText) return captionText
    }
  }
  if (tag === "figure") {
    const figcaption = getFirstDirectChildByTag(el, "figcaption")
    if (figcaption) {
      const captionText = getAccessibleText(figcaption, { respectSelfVisibility: true, styleCache }).trim()
      if (captionText) return captionText
    }
  }
  if (tag === "svg") {
    const svgTitle = getDirectSvgTitleText(el, new Set<Element>([el]), false, styleCache)
    if (svgTitle) return svgTitle
  }
  const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
  const hasTitle = Boolean(title && title.trim())
  const allowsNameFromContent = NAME_FROM_CONTENT_ROLES.has(role) || (role !== "" && !VALID_ROLES.has(role))
  if (allowsNameFromContent && tag !== "input" && tag !== "textarea" && tag !== "select") {
    const text = getAccessibleText(el, { styleCache }).trim()
    if (text) return text
  }
  if (tag === "input" || tag === "textarea") {
    const placeholder = typeof el.getAttribute === "function" ? el.getAttribute("placeholder") : null
    if (placeholder && placeholder.trim()) return placeholder.trim()
  }
  if (hasTitle) return title!.trim()
  if (tag === "input" && inputType === "image") return "Submit"
  return ""
}
