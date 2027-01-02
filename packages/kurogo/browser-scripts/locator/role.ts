import { BUTTON_INPUT_TYPES, closestComposed, NON_TEXT_TAGS } from "./dom.ts"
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

const SECTIONING_ANCESTOR_SELECTOR =
  "article,aside,main,nav,section,[role=\"article\"],[role=\"complementary\"],[role=\"main\"],[role=\"navigation\"],[role=\"region\"]"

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
  generic: "div,span,a,area,b,bdi,bdo,body,data,footer,header,i,pre,q,samp,section,small,u,[role]",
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

const getFirstDirectChildByTag = (el: Element, childTag: string): Element | null => {
  const kids = el.children
  if (!kids) return null
  for (let i = 0; i < kids.length; i++) {
    if ((kids[i].tagName || "").toLowerCase() === childTag) return kids[i]
  }
  return null
}

const isScopedToSectioning = (el: Element): boolean => {
  const parent = getParentElement(el)
  if (!parent) return false
  return Boolean(closestComposed(parent, SECTIONING_ANCESTOR_SELECTOR))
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
  if ((el as HTMLInputElement).list) return true
  const listId = typeof el.getAttribute === "function" ? el.getAttribute("list") : null
  if (!listId) return false
  const doc = el.ownerDocument
  const rootNode = (typeof el.getRootNode === "function" ? el.getRootNode() : doc) as Document | ShadowRoot | null
  const ref = (rootNode && typeof (rootNode as Document).getElementById === "function" &&
    (rootNode as Document).getElementById(listId)) ||
    (doc && typeof doc.getElementById === "function" && doc.getElementById(listId))
  return Boolean(ref && (ref.tagName || "").toLowerCase() === "datalist")
}

const hasAuthorAccessibleName = (el: Element): boolean => {
  const ariaLabel = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null
  if (ariaLabel && ariaLabel.trim()) return true
  const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
  if (title && title.trim()) return true
  return Boolean(resolveLabelledByText(el, el.ownerDocument))
}

export const implicitRole = (el: Element): string => {
  const explicit = typeof el.getAttribute === "function" && el.getAttribute("role")
  if (explicit) {
    const trimmed = explicit.trim()
    if (trimmed) {
      const tokens = trimmed.split(/\s+/)
      if (tokens.length === 1) return tokens[0].toLowerCase()
      for (let i = 0; i < tokens.length; i++) {
        const lower = tokens[i].toLowerCase()
        if (VALID_ROLES.has(lower)) return lower
      }
      return tokens[0].toLowerCase()
    }
  }
  const tag = (el.tagName || "").toLowerCase()
  switch (tag) {
    case "a":
    case "area":
      return el.hasAttribute("href") ? "link" : "generic"
    case "article":
      return "article"
    case "aside":
      return "complementary"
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
      return "caption"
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
      return isScopedToSectioning(el) ? "generic" : "contentinfo"
    case "form":
      return hasAuthorAccessibleName(el) ? "form" : ""
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading"
    case "header":
      return isScopedToSectioning(el) ? "generic" : "banner"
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
      return "listitem"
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
      return hasAuthorAccessibleName(el) ? "region" : "generic"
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
      return "rowgroup"
    case "td": {
      const container = typeof el.closest === "function"
        ? el.closest("table,[role=\"table\"],[role=\"grid\"],[role=\"treegrid\"]")
        : null
      const cRole = container && typeof container.getAttribute === "function"
        ? (container.getAttribute("role") || "").toLowerCase()
        : ""
      return cRole === "grid" || cRole === "treegrid" ? "gridcell" : "cell"
    }
    case "textarea":
      return "textbox"
    case "th": {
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
          for (let i = 0; i < cells.length; i++) {
            if ((cells[i].tagName || "").toLowerCase() === "td") return "rowheader"
          }
        }
      }
      return "columnheader"
    }
    case "time":
      return "time"
    case "tr":
      return "row"
    default:
      return ""
  }
}

const isAriaHiddenSelf = (el: Element): boolean =>
  (typeof el.getAttribute === "function" &&
    String(el.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true") ||
  (typeof el.hasAttribute === "function" && el.hasAttribute("inert"))

const getStyle = (el: Element): CSSStyleDeclaration | null => {
  const win = el.ownerDocument && el.ownerDocument.defaultView
  if (!win || typeof win.getComputedStyle !== "function") return null
  return win.getComputedStyle(el) || null
}

const isDisplayNone = (el: Element, style: CSSStyleDeclaration | null): boolean => {
  if (style) return style.display === "none"
  return typeof el.hasAttribute === "function" && el.hasAttribute("hidden")
}

const isVisibilityHidden = (style: CSSStyleDeclaration | null): boolean =>
  Boolean(style && (style.visibility === "hidden" || style.visibility === "collapse"))

const isInlineDisplay = (el: Element, style: CSSStyleDeclaration | null): boolean => {
  const tag = (el.tagName || "").toLowerCase()
  if (tag === "br") return false
  if (style && style.display) {
    const d = style.display
    return d === "inline" || d === "contents" || d === "ruby" || d.startsWith("inline-")
  }
  return !BLOCK_TAGS.has(tag)
}

export interface AccessibleTextOptions {
  readonly visited?: Set<Element>
  readonly inLabelledBy?: boolean
}

export const getAccessibleText = (el: Element, opts?: AccessibleTextOptions): string => {
  const rootNodes = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes
  if (!rootNodes || typeof rootNodes.length !== "number") {
    const htmlEl = el as HTMLElement
    return htmlEl.innerText !== undefined ? htmlEl.innerText : (el.textContent || "")
  }
  const visited = opts?.visited ?? new Set<Element>()
  const inLabelledBy = Boolean(opts?.inLabelledBy)
  const ignoreVisibilityHidden = isVisibilityHidden(getStyle(el))

  const walkNodeList = (nodes: ArrayLike<Node>, skipOwnTextNodes: boolean): string => {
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
      if (NON_TEXT_TAGS.has(cTag)) continue
      if (cTag === "br") {
        out += " "
        continue
      }
      if (isAriaHiddenSelf(child)) continue
      if (visited.has(child)) continue
      const cStyle = getStyle(child)
      if (isDisplayNone(child, cStyle)) continue

      if (cTag === "slot") {
        const slotEl = child as HTMLSlotElement
        const assigned = typeof slotEl.assignedNodes === "function" ? slotEl.assignedNodes({ flatten: true }) : []
        const slotNodes = assigned.length > 0 ? assigned : child.childNodes
        if (slotNodes && slotNodes.length > 0) {
          const slotText = walkNodeList(slotNodes, skipOwnTextNodes)
          if (slotText) out += slotText
        }
        continue
      }

      const childVisHidden = !ignoreVisibilityHidden && isVisibilityHidden(cStyle)
      let childText = ""
      let spaceSeparate = !isInlineDisplay(child, cStyle)

      if (!childVisHidden) {
        if (!inLabelledBy) {
          const lb = resolveLabelledByTextInternal(child, child.ownerDocument, visited)
          if (lb) childText = lb
        }
        if (!childText) {
          const al = typeof child.getAttribute === "function" ? child.getAttribute("aria-label") : null
          if (al && al.trim()) {
            const cRole = implicitRole(child)
            if (!PROHIBITED_NAME_ROLES.has(cRole)) {
              childText = al
            }
          }
        }
        if (!childText) {
          const cInputType = cTag === "input"
            ? ((typeof child.getAttribute === "function" && child.getAttribute("type")) || "text").toLowerCase()
            : ""
          if (cTag === "img" || cTag === "area" || (cTag === "input" && cInputType === "image")) {
            const alt = typeof child.getAttribute === "function" ? child.getAttribute("alt") : null
            if (alt && alt.trim()) {
              childText = alt
            } else if (alt === null) {
              const cTitle = typeof child.getAttribute === "function" ? child.getAttribute("title") : null
              if (cTitle && cTitle.trim()) childText = cTitle
            }
            if (childText) out += ` ${childText} `
            continue
          }
          if (cTag === "input") {
            if (BUTTON_INPUT_TYPES.has(cInputType)) {
              childText = (child as HTMLInputElement).value ||
                (cInputType === "submit" ? "Submit" : cInputType === "reset" ? "Reset" : "")
            } else if (cInputType !== "hidden" && cInputType !== "checkbox" && cInputType !== "radio") {
              childText = (child as HTMLInputElement).value || ""
            }
            if (childText) out += ` ${childText} `
            continue
          }
          if (cTag === "textarea") {
            childText = (child as HTMLTextAreaElement).value || ""
            if (childText) out += ` ${childText} `
            continue
          }
          if (cTag === "select") {
            const sel = child as HTMLSelectElement
            const optsList = sel.selectedOptions
            if (optsList && optsList.length > 0) {
              childText = Array.from(optsList).map((o) => o.textContent || "").join(" ")
            } else if (sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
              childText = sel.options[sel.selectedIndex].textContent || ""
            }
            if (childText) out += ` ${childText} `
            continue
          }
        }
      }

      if (!childText) {
        visited.add(child)
        const childNodes = child.shadowRoot ? child.shadowRoot.childNodes : child.childNodes
        if (childNodes && typeof childNodes.length === "number") {
          childText = walkNodeList(childNodes, childVisHidden)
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
  const result = walkNodeList(rootNodes, false)
  if (!alreadyVisited) visited.delete(el)
  return result
}

const resolveLabelledByTextInternal = (
  el: Element,
  doc: Document | null | undefined,
  visited: Set<Element>
): string => {
  const labelledBy = typeof el.getAttribute === "function" ? el.getAttribute("aria-labelledby") : null
  if (!labelledBy) return ""
  const rootNode = (typeof el.getRootNode === "function" ? el.getRootNode() : doc) as Document | ShadowRoot | null
  const parts = labelledBy.trim().split(/\s+/).map((id) => {
    const ref = (rootNode && typeof (rootNode as Document).getElementById === "function" &&
      (rootNode as Document).getElementById(id)) ||
      (doc && typeof doc.getElementById === "function" && doc.getElementById(id))
    if (!ref) return ""
    if (ref !== el && visited.has(ref)) return ""
    const refAriaLabel = typeof ref.getAttribute === "function" ? ref.getAttribute("aria-label") : null
    if (refAriaLabel && refAriaLabel.trim()) {
      const refRole = implicitRole(ref)
      if (!PROHIBITED_NAME_ROLES.has(refRole)) return refAriaLabel.trim()
    }
    return getAccessibleText(ref, { visited, inLabelledBy: true }).trim()
  }).filter(Boolean)
  return parts.join(" ").trim()
}

export const resolveLabelledByText = (el: Element, doc: Document | null | undefined): string =>
  resolveLabelledByTextInternal(el, doc, new Set<Element>())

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
  hasLabels: boolean
): boolean => {
  const doc = el.ownerDocument
  const labelledByText = resolveLabelledByText(el, doc)
  if (labelledByText) return nameMatcher.test(labelledByText)
  const ariaLabel = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null
  if (ariaLabel && ariaLabel.trim()) return nameMatcher.test(ariaLabel)
  if (hasLabels || (typeof el.getRootNode === "function" && el.getRootNode() !== doc)) {
    const labels = (el as HTMLInputElement).labels
    if (labels && labels.length > 0) {
      const visited = new Set<Element>([el])
      const labelText = Array.from(labels)
        .map((l) => getAccessibleText(l, { visited }).trim())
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
      const legendText = getAccessibleText(legend)
      if (legendText && legendText.trim()) return nameMatcher.test(legendText)
    }
  }
  if (tag === "table") {
    const caption = (el as HTMLTableElement).caption || getFirstDirectChildByTag(el, "caption")
    if (caption) {
      const captionText = getAccessibleText(caption)
      if (captionText && captionText.trim()) return nameMatcher.test(captionText)
    }
  }
  if (tag === "figure") {
    const figcaption = getFirstDirectChildByTag(el, "figcaption")
    if (figcaption) {
      const captionText = getAccessibleText(figcaption)
      if (captionText && captionText.trim()) return nameMatcher.test(captionText)
    }
  }
  const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
  const hasTitle = Boolean(title && title.trim())
  if (tag !== "input" && tag !== "textarea" && tag !== "select") {
    const isLeaf = el.firstElementChild === null && !el.shadowRoot
    if (isLeaf && !hasTitle && !couldMatchText(el, nameMatcher)) return false
    const text = getAccessibleText(el)
    if (text && text.trim()) return nameMatcher.test(text)
  }
  if (tag === "input" || tag === "textarea") {
    const placeholder = typeof el.getAttribute === "function" ? el.getAttribute("placeholder") : null
    if (placeholder && placeholder.trim()) return nameMatcher.test(placeholder)
  }
  if (hasTitle) return nameMatcher.test(title)
  return nameMatcher.test("")
}
