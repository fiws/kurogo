const NON_TEXT_TAGS = new Set(["script", "style", "noscript", "template", "head", "title", "meta", "link"])

const NON_FILLABLE_INPUT_TYPES = new Set([
  "file",
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "image",
  "hidden"
])

export const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset"])

export type QueryRoot = Document | ShadowRoot | Element

export const isVisible = (el: Element | null | undefined): boolean => {
  if (!el || !el.isConnected) return false
  const win = el.ownerDocument && el.ownerDocument.defaultView
  if (!win) return false
  const style = win.getComputedStyle(el)
  if (!style || style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") {
    return false
  }
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

export const closestComposed = (el: Element | null | undefined, selector: string): Element | null => {
  let cur: Element | null | undefined = el
  while (cur) {
    try {
      if (typeof cur.closest === "function") {
        const hit = cur.closest(selector)
        if (hit) return hit
      } else if (typeof cur.matches === "function" && cur.matches(selector)) {
        return cur
      }
    } catch {
      // ignore invalid selector or synthetic element edge cases
    }
    const root = typeof cur.getRootNode === "function" ? cur.getRootNode() : null
    cur = root && "host" in root ? (root as ShadowRoot).host : null
  }
  return null
}

export const containsComposed = (ancestor: Node | null | undefined, node: Node | null | undefined): boolean => {
  if (!ancestor || !node) return false
  if (ancestor === node) return true
  if (typeof ancestor.contains === "function") {
    try {
      if (ancestor.contains(node)) return true
    } catch {
      // ignore
    }
  }
  let cur: Node | null = node
  while (cur) {
    if (cur === ancestor) return true
    cur = (cur as Element).assignedSlot || cur.parentNode || (cur as ShadowRoot).host || null
  }
  return false
}

export const isDisabled = (el: Element | null | undefined): boolean => {
  if (!el) return false
  if ((el as HTMLButtonElement).disabled === true) return true
  if (typeof el.matches === "function") {
    try {
      if (el.matches(":disabled")) return true
    } catch {
      // ignore
    }
  }
  if (
    typeof el.getAttribute === "function" && String(el.getAttribute("aria-disabled") || "").toLowerCase() === "true"
  ) {
    return true
  }
  if (closestComposed(el, "[inert],[aria-disabled=\"true\" i]")) return true
  return false
}

export const isAriaHiddenOrInert = (el: Element | null | undefined): boolean => {
  if (!el) return false
  if (
    typeof el.getAttribute === "function" &&
    String(el.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true"
  ) {
    return true
  }
  if (typeof el.hasAttribute === "function" && el.hasAttribute("inert")) return true
  return Boolean(closestComposed(el, "[aria-hidden=\"true\" i],[inert]"))
}

export const isNonTextElement = (el: Element | null | undefined): boolean => {
  const tag = (el && el.tagName ? el.tagName : "").toLowerCase()
  return NON_TEXT_TAGS.has(tag) ||
    Boolean(el && typeof el.closest === "function" && el.closest("script,style,noscript,template,head"))
}

const rootHasOpenShadow = (root: QueryRoot): boolean => {
  if ((root as Element).shadowRoot) return true
  if (typeof (root as Document).getElementsByTagName === "function") {
    const all = (root as Document).getElementsByTagName("*")
    if (all && all.length > 0) {
      for (let i = 0, n = all.length; i < n; i++) {
        if (all[i].shadowRoot) return true
      }
      return false
    }
  }
  const startChildren = root.nodeType === 9
    ? ((root as Document).documentElement ? [(root as Document).documentElement] : null)
    : (root as Element | ShadowRoot).children
  if (!startChildren) return false
  const scan: Array<Element> = []
  for (let i = startChildren.length - 1; i >= 0; i--) {
    scan.push(startChildren[i])
  }
  while (scan.length > 0) {
    const cur = scan.pop()
    if (!cur) continue
    if (cur.shadowRoot) return true
    const kids = cur.children
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) {
        scan.push(kids[i])
      }
    }
  }
  return false
}

export const queryAll = (root: QueryRoot | null | undefined, selector: string): Array<Element> => {
  if (!root || typeof root.querySelectorAll !== "function") return []
  if (selector.indexOf(":scope") !== -1 || !rootHasOpenShadow(root)) {
    return Array.from(root.querySelectorAll(selector))
  }
  const out: Array<Element> = []
  const walk = (scopeRoot: QueryRoot): void => {
    const matched = selector === "*" ? null : new Set(scopeRoot.querySelectorAll(selector))
    const kids = scopeRoot.nodeType === 9
      ? ((scopeRoot as Document).documentElement ? [(scopeRoot as Document).documentElement] : null)
      : (scopeRoot as Element | ShadowRoot).children
    if (!kids) return
    const visitEl = (el: Element): void => {
      if (matched === null || matched.has(el)) out.push(el)
      if (el.shadowRoot) walk(el.shadowRoot)
      const ch = el.children
      if (ch) {
        for (let i = 0; i < ch.length; i++) visitEl(ch[i])
      }
    }
    for (let i = 0; i < kids.length; i++) visitEl(kids[i])
  }
  if ((root as Element).shadowRoot) walk((root as Element).shadowRoot!)
  walk(root)
  return out
}

export const isFillableControl = (el: Element | null | undefined): boolean => {
  const tag = (el && el.tagName ? el.tagName : "").toLowerCase()
  if (tag === "textarea") return true
  if (tag !== "input") return false
  const inputType = ((typeof el!.getAttribute === "function" && el!.getAttribute("type")) || "text").toLowerCase()
  return !NON_FILLABLE_INPUT_TYPES.has(inputType)
}

export const isHitUnobscured = (el: Element | null | undefined, cx: number, cy: number): boolean => {
  const doc = el && el.ownerDocument
  if (!doc || typeof doc.elementFromPoint !== "function") return true
  let hit: Element | null | undefined = doc.elementFromPoint(cx, cy)
  if (hit === undefined) return true
  if (hit === null) return false
  while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
    const inner = hit.shadowRoot.elementFromPoint(cx, cy)
    if (!inner || inner === hit) break
    hit = inner
  }
  if (containsComposed(el, hit)) return true
  const lbl = closestComposed(hit, "label") as HTMLLabelElement | null
  if (lbl) {
    if (lbl.control === el) return true
    const labels = (el as HTMLInputElement).labels
    if (labels && Array.prototype.indexOf.call(labels, lbl) !== -1) return true
  }
  return false
}

export const dedupe = (els: ReadonlyArray<Element>): Array<Element> => {
  if (els.length <= 1) return els.slice()
  const out: Array<Element> = []
  const seen = new Set<Element>()
  for (let i = 0; i < els.length; i++) {
    const el = els[i]
    if (el && !seen.has(el)) {
      seen.add(el)
      out.push(el)
    }
  }
  return out
}
