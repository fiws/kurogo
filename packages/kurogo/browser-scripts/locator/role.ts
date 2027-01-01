import { BUTTON_INPUT_TYPES } from "./dom.ts"
import { type CompiledMatcher, couldMatchText } from "./text.ts"

export const ROLE_SELECTORS: Record<string, string | undefined> = Object.assign(Object.create(null), {
  link: "a[href],[role]",
  button:
    "button,input[type=\"button\" i],input[type=\"submit\" i],input[type=\"reset\" i],input[type=\"image\" i],[role]",
  checkbox: "input[type=\"checkbox\" i],[role]",
  radio: "input[type=\"radio\" i],[role]",
  searchbox: "input[type=\"search\" i],[role]",
  slider: "input[type=\"range\" i],[role]",
  spinbutton: "input[type=\"number\" i],[role]",
  textbox: "input,textarea,[role]",
  listbox: "select,[role]",
  combobox: "select,[role]",
  img: "img,[role]",
  navigation: "nav,[role]",
  main: "main,[role]",
  list: "ul,ol,[role]",
  listitem: "li,[role]",
  table: "table,[role]",
  row: "tr,[role]",
  cell: "td,[role]",
  gridcell: "td,[role]",
  dialog: "dialog,[role]",
  option: "option,[role]",
  heading: "h1,h2,h3,h4,h5,h6,[role]"
})

export const implicitRole = (el: Element): string => {
  const explicit = typeof el.getAttribute === "function" && el.getAttribute("role")
  if (explicit) {
    const trimmed = explicit.trim()
    if (trimmed) return trimmed.split(/\s+/)[0].toLowerCase()
  }
  const tag = (el.tagName || "").toLowerCase()
  switch (tag) {
    case "a":
      return el.hasAttribute("href") ? "link" : ""
    case "button":
      return "button"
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
      if (t === "search") return "searchbox"
      if (t === "range") return "slider"
      if (t === "number") return "spinbutton"
      return "textbox"
    }
    case "textarea":
      return "textbox"
    case "select": {
      const sel = el as HTMLSelectElement
      return sel.multiple || sel.size > 1 ? "listbox" : "combobox"
    }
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
    case "nav":
      return "navigation"
    case "main":
      return "main"
    case "ul":
    case "ol":
      return "list"
    case "li":
      return "listitem"
    case "table":
      return "table"
    case "tr":
      return "row"
    case "td": {
      const container = typeof el.closest === "function"
        ? el.closest("table,[role=\"table\"],[role=\"grid\"],[role=\"treegrid\"]")
        : null
      const cRole = container && typeof container.getAttribute === "function"
        ? (container.getAttribute("role") || "").toLowerCase()
        : ""
      return cRole === "grid" || cRole === "treegrid" ? "gridcell" : "cell"
    }
    case "dialog":
      return "dialog"
    case "option":
      return "option"
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading"
    default:
      return ""
  }
}

export const resolveLabelledByText = (el: Element, doc: Document | null | undefined): string => {
  const labelledBy = typeof el.getAttribute === "function" ? el.getAttribute("aria-labelledby") : null
  if (!labelledBy) return ""
  const rootNode = (typeof el.getRootNode === "function" ? el.getRootNode() : doc) as Document | ShadowRoot | null
  const parts = labelledBy.trim().split(/\s+/).map((id) => {
    const ref = (rootNode && typeof (rootNode as Document).getElementById === "function" &&
      (rootNode as Document).getElementById(id)) ||
      (doc && typeof doc.getElementById === "function" && doc.getElementById(id))
    return ref ? (ref.textContent || "") : ""
  })
  return parts.join(" ").trim()
}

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
      const labelText = Array.from(labels).map((l) => l.textContent || "").join(" ").trim()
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
  const title = typeof el.getAttribute === "function" ? el.getAttribute("title") : null
  const hasTitle = Boolean(title && title.trim())
  if (tag !== "input" && tag !== "textarea" && tag !== "select") {
    if (!hasTitle && !couldMatchText(el, nameMatcher)) return false
    const htmlEl = el as HTMLElement
    const text = htmlEl.innerText !== undefined ? htmlEl.innerText : (el.textContent || "")
    if (text && text.trim()) return nameMatcher.test(text)
  }
  if (tag === "input" || tag === "textarea") {
    const placeholder = typeof el.getAttribute === "function" ? el.getAttribute("placeholder") : null
    if (placeholder && placeholder.trim()) return nameMatcher.test(placeholder)
  }
  if (hasTitle) return nameMatcher.test(title)
  return nameMatcher.test("")
}
