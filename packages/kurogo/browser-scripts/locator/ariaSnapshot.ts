import type { AriaSnapshotOptions } from "../../src/internal/browserProtocol.ts"
import { isDisabled } from "./dom.ts"
import {
  ACCESSIBLE_NON_TEXT_TAGS,
  getAccessibleName,
  getStyle,
  implicitRole,
  isAriaHiddenSelf,
  isDisplayNone,
  isVisibilityHidden,
  NAME_FROM_CONTENT_ROLES,
  parseAriaTriBool,
  type StyleCache
} from "./role.ts"

const DEFAULT_MAX_NODES = 150
const DEFAULT_MAX_DEPTH = 16
const DEFAULT_MAX_TEXT_LENGTH = 160
const DEFAULT_MAX_CHARS = 16_384
const MAX_DOM_VISIT = 10_000

const TRANSPARENT_ROLES = new Set([
  "",
  "generic",
  "none",
  "presentation",
  "document",
  "rowgroup",
  "strong",
  "emphasis",
  "code",
  "time",
  "insertion",
  "deletion",
  "subscript",
  "superscript"
])

const STRUCTURAL_CONTAINER_ROLES = new Set([
  "main",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "region",
  "search",
  "form",
  "article",
  "list",
  "listitem",
  "table",
  "row",
  "grid",
  "treegrid",
  "tree",
  "group",
  "figure",
  "blockquote",
  "paragraph",
  "toolbar",
  "menubar",
  "menu",
  "tablist",
  "tabpanel",
  "radiogroup",
  "feed"
])

const CHECKABLE_ROLES = new Set([
  "checkbox",
  "radio",
  "switch",
  "menuitemcheckbox",
  "menuitemradio"
])

const SELECTABLE_ROLES = new Set([
  "option",
  "tab",
  "treeitem",
  "gridcell",
  "row",
  "columnheader",
  "rowheader"
])

const VALUE_CONTROL_ROLES = new Set([
  "textbox",
  "searchbox",
  "spinbutton",
  "combobox",
  "slider"
])

type AriaNode =
  | {
    readonly kind: "element"
    readonly role: string
    readonly name: string
    readonly attrs: ReadonlyArray<string>
    readonly children: Array<AriaNode>
  }
  | {
    readonly kind: "text"
    readonly text: string
  }

const collapseWhitespace = (value: string): string => value.replace(/\s+/g, " ").trim()

const TRUNCATED_LINE = "- ... (truncated)"

const escapeQuoted = (value: string): string =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)

const sanitizeRole = (role: string): string =>
  // eslint-disable-next-line no-control-regex
  role.replace(/[\x00-\x1f\x7f-\x9f\s:]+/g, "")

const truncateText = (value: string, maxLen: number): string => {
  if (value.length <= maxLen) return value
  if (maxLen <= 1) return "…"
  return `${value.slice(0, maxLen - 1)}…`
}

const formatQuoted = (value: string, maxLen: number): string => `"${escapeQuoted(truncateText(value, maxLen))}"`

const getDeepActiveElement = (doc: Document | null): Element | null => {
  if (!doc) return null
  let cur: Element | null = doc.activeElement
  let guard = 0
  while (cur && cur.shadowRoot && cur.shadowRoot.activeElement && guard < 16) {
    cur = cur.shadowRoot.activeElement
    guard += 1
  }
  return cur
}

const getAttr = (el: Element, name: string): string | null =>
  typeof el.getAttribute === "function" ? el.getAttribute(name) : null

const hasAttr = (el: Element, name: string): boolean => typeof el.hasAttribute === "function" && el.hasAttribute(name)

const getHeadingLevel = (el: Element): number | undefined => {
  const ariaLevel = getAttr(el, "aria-level")
  if (ariaLevel) {
    const parsed = Number(ariaLevel.trim())
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 6) return parsed
  }
  const tagMatch = /^h([1-6])$/i.exec(el.tagName || "")
  if (tagMatch) return Number(tagMatch[1])
  return undefined
}

const getExpandedState = (el: Element): boolean | undefined => {
  const explicit = parseAriaTriBool(getAttr(el, "aria-expanded"))
  if (explicit !== undefined) return explicit
  if ((el.tagName || "").toLowerCase() === "summary") {
    const parent = el.parentElement ||
      (el.parentNode && el.parentNode.nodeType === 1 ? (el.parentNode as Element) : null)
    if (parent && (parent.tagName || "").toLowerCase() === "details") {
      return Boolean((parent as HTMLDetailsElement).open) || hasAttr(parent, "open")
    }
  }
  return undefined
}

const getCheckedState = (el: Element): "true" | "mixed" | undefined => {
  const ariaChecked = (getAttr(el, "aria-checked") || "").trim().toLowerCase()
  if (ariaChecked === "mixed") return "mixed"
  if (ariaChecked === "true") return "true"
  const input = el as HTMLInputElement
  if (input.indeterminate === true) return "mixed"
  if (input.checked === true) return "true"
  return undefined
}

const getPressedState = (el: Element): "true" | "mixed" | undefined => {
  const ariaPressed = (getAttr(el, "aria-pressed") || "").trim().toLowerCase()
  if (ariaPressed === "mixed") return "mixed"
  if (ariaPressed === "true") return "true"
  return undefined
}

const getControlValue = (el: Element, role: string, isPassword: boolean): string => {
  if (isPassword || !VALUE_CONTROL_ROLES.has(role)) return ""
  const tag = (el.tagName || "").toLowerCase()
  if (tag === "select") {
    const sel = el as HTMLSelectElement
    if (sel.selectedOptions && sel.selectedOptions.length > 0) {
      return collapseWhitespace(
        Array.from(sel.selectedOptions).map((o) => (o as HTMLOptionElement).label || o.textContent || "").join(", ")
      )
    }
    if (sel.options && sel.selectedIndex >= 0 && sel.options[sel.selectedIndex]) {
      const opt = sel.options[sel.selectedIndex] as HTMLOptionElement
      return collapseWhitespace(opt.label || opt.textContent || "")
    }
    return ""
  }
  if (tag === "input" || tag === "textarea") {
    const raw = (el as HTMLInputElement).value
    return typeof raw === "string" ? collapseWhitespace(raw) : ""
  }
  const valueText = getAttr(el, "aria-valuetext")
  if (valueText) return collapseWhitespace(valueText)
  const valueNow = getAttr(el, "aria-valuenow")
  if (valueNow) return collapseWhitespace(valueNow)
  return ""
}

const hasNonEmptyChildContent = (nodes: ArrayLike<Node> | null | undefined): boolean => {
  if (!nodes) return false
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (!node) continue
    if (node.nodeType === 1) return true
    if (node.nodeType === 3 && node.nodeValue && collapseWhitespace(node.nodeValue).length > 0) return true
  }
  return false
}

const appendTextNode = (out: Array<AriaNode>, raw: string): void => {
  const collapsed = collapseWhitespace(raw)
  if (collapsed.length === 0) return
  const prev = out[out.length - 1]
  if (prev !== undefined && prev.kind === "text") {
    out[out.length - 1] = { kind: "text", text: `${prev.text} ${collapsed}` }
  } else {
    out.push({ kind: "text", text: collapsed })
  }
}

const stripRedundantTextChildren = (nodes: ReadonlyArray<AriaNode>): Array<AriaNode> => {
  const kept: Array<AriaNode> = []
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (node.kind === "element") {
      kept.push(node)
    }
  }
  return kept
}

const clampInt = (value: number | undefined, fallback: number, min: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback

export const captureAriaSnapshot = (
  root?: Element | null,
  options?: AriaSnapshotOptions | null
): string => {
  const fallbackDoc = typeof document !== "undefined" ? document : null
  const startEl = root ?? fallbackDoc?.body ?? fallbackDoc?.documentElement ?? null
  if (!startEl) return ""

  const maxNodes = clampInt(options?.maxNodes, DEFAULT_MAX_NODES, 1)
  const maxDepth = clampInt(options?.maxDepth, DEFAULT_MAX_DEPTH, 1)
  const maxTextLength = clampInt(options?.maxTextLength, DEFAULT_MAX_TEXT_LENGTH, 16)
  const maxChars = clampInt(options?.maxChars, DEFAULT_MAX_CHARS, 128)
  const maxVisits = Math.min(MAX_DOM_VISIT, Math.max(500, maxNodes * 16))

  const doc = startEl.ownerDocument ?? fallbackDoc
  const activeElement = getDeepActiveElement(doc)
  const styleCache: StyleCache = new WeakMap<Element, CSSStyleDeclaration | null>()
  let visitCount = 0
  let domTruncated = false

  const walkNodeList = (
    nodes: ArrayLike<Node> | null | undefined,
    depth: number,
    parentVisHidden: boolean,
    out: Array<AriaNode>
  ): void => {
    if (!nodes) return
    if (depth > maxDepth) {
      if (hasNonEmptyChildContent(nodes)) {
        domTruncated = true
      }
      return
    }
    for (let i = 0; i < nodes.length; i++) {
      if (visitCount >= maxVisits) {
        domTruncated = true
        return
      }
      const node = nodes[i]
      if (!node) continue
      if (node.nodeType === 3) {
        if (!parentVisHidden) {
          const val = node.nodeValue
          if (val) appendTextNode(out, val)
        }
        continue
      }
      if (node.nodeType !== 1) continue
      visitElement(node as Element, depth, parentVisHidden, out, false)
    }
  }

  const visitElement = (
    el: Element,
    depth: number,
    parentVisHidden: boolean,
    out: Array<AriaNode>,
    isExplicitRoot: boolean
  ): void => {
    if (visitCount >= maxVisits) {
      domTruncated = true
      return
    }
    visitCount += 1

    const tag = (el.tagName || "").toLowerCase()
    if (ACCESSIBLE_NON_TEXT_TAGS.has(tag)) return
    if (tag === "title" && el.namespaceURI !== "http://www.w3.org/2000/svg") return
    if (!isExplicitRoot && isAriaHiddenSelf(el)) return

    const style = getStyle(el, styleCache)
    if (!isExplicitRoot && isDisplayNone(el, style)) return

    const visHidden = isVisibilityHidden(style)
    if (tag === "slot") {
      const slotEl = el as HTMLSlotElement
      const assigned = typeof slotEl.assignedNodes === "function" ? slotEl.assignedNodes({ flatten: true }) : []
      const slotNodes = assigned.length > 0 ? assigned : el.childNodes
      const effectiveVisHidden = style !== null ? visHidden : (visHidden || parentVisHidden)
      walkNodeList(slotNodes, depth, effectiveVisHidden, out)
      return
    }

    const inputType = tag === "input" ? (getAttr(el, "type") || "text").toLowerCase() : ""
    if (tag === "input" && inputType === "hidden") return

    if (visHidden) {
      // Descendants may override `visibility: visible`; skip emitting this element itself.
      const childNodes = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes
      walkNodeList(childNodes, depth, true, out)
      return
    }

    if (tag === "iframe") {
      const iframeName = collapseWhitespace(
        getAttr(el, "aria-label") || getAttr(el, "title") || getAttr(el, "name") || ""
      )
      const attrs: Array<string> = []
      if (el === activeElement) attrs.push("focused")
      out.push({ kind: "element", role: "iframe", name: iframeName, attrs, children: [] })
      return
    }

    const isPassword = tag === "input" && inputType === "password"
    let role = sanitizeRole(implicitRole(el, styleCache))
    if (isPassword && role === "") {
      role = "textbox"
    } else if (tag === "input" && inputType === "file" && role === "") {
      role = "button"
    }

    // Drop decorative SVG internals (presentation/none/transparent or unnamed graphics-document/img)
    if (tag === "svg") {
      if (TRANSPARENT_ROLES.has(role)) return
      const svgName = collapseWhitespace(getAccessibleName(el, role, styleCache))
      if (svgName.length === 0 && (role === "graphics-document" || role === "img")) return
      out.push({
        kind: "element",
        role: role || "img",
        name: svgName,
        attrs: el === activeElement ? ["focused"] : [],
        children: []
      })
      return
    }

    const isTransparent = TRANSPARENT_ROLES.has(role) ||
      (role === "group" && !getAttr(el, "aria-label") && !getAttr(el, "aria-labelledby") && tag !== "fieldset" &&
        tag !== "details")

    if (isTransparent) {
      const childNodes = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes
      walkNodeList(childNodes, depth, false, out)
      return
    }

    const name = collapseWhitespace(getAccessibleName(el, role, styleCache))
    const attrs: Array<string> = []

    if (role === "heading") {
      const level = getHeadingLevel(el)
      if (level !== undefined) attrs.push(`level=${level}`)
    }
    if (isPassword) attrs.push("password")
    if (isDisabled(el)) attrs.push("disabled")
    if (
      (el as HTMLInputElement).readOnly === true ||
      hasAttr(el, "readonly") ||
      parseAriaTriBool(getAttr(el, "aria-readonly")) === true
    ) {
      attrs.push("readonly")
    }
    if (
      (el as HTMLInputElement).required === true ||
      hasAttr(el, "required") ||
      parseAriaTriBool(getAttr(el, "aria-required")) === true
    ) {
      attrs.push("required")
    }
    const ariaInvalid = (getAttr(el, "aria-invalid") || "").trim().toLowerCase()
    if (ariaInvalid === "true" || ariaInvalid === "grammar" || ariaInvalid === "spelling") {
      attrs.push("invalid")
    }
    if (CHECKABLE_ROLES.has(role)) {
      const checked = getCheckedState(el)
      if (checked === "true") attrs.push("checked")
      else if (checked === "mixed") attrs.push("checked=mixed")
    }
    const pressed = getPressedState(el)
    if (pressed === "true") attrs.push("pressed")
    else if (pressed === "mixed") attrs.push("pressed=mixed")

    const expanded = getExpandedState(el)
    if (expanded === true) attrs.push("expanded")
    else if (expanded === false) attrs.push("expanded=false")

    if (SELECTABLE_ROLES.has(role)) {
      if ((el as HTMLOptionElement).selected === true || parseAriaTriBool(getAttr(el, "aria-selected")) === true) {
        attrs.push("selected")
      }
    }
    if (el === activeElement) attrs.push("focused")

    const controlVal = getControlValue(el, role, isPassword)
    if (controlVal.length > 0) {
      attrs.push(`value=${formatQuoted(controlVal, maxTextLength)}`)
    }

    const children: Array<AriaNode> = []
    const skipChildren = tag === "input" ||
      tag === "textarea" ||
      (tag === "select" && role === "combobox") ||
      tag === "img"

    let depthCutoff = false
    if (!skipChildren) {
      const childNodes = el.shadowRoot
        ? el.shadowRoot.childNodes
        : tag === "details" && !(el as HTMLDetailsElement).open && !hasAttr(el, "open")
        ? (() => {
          const kids = el.children || []
          for (let i = 0; i < kids.length; i++) {
            const kid = kids[i]
            if (kid && (kid.tagName || "").toLowerCase() === "summary") return [kid]
          }
          return []
        })()
        : el.childNodes

      if (depth < maxDepth) {
        walkNodeList(childNodes, depth + 1, false, children)
      } else if (hasNonEmptyChildContent(childNodes)) {
        domTruncated = true
        depthCutoff = true
      }
    }

    const normalizedChildren = NAME_FROM_CONTENT_ROLES.has(role) && name.length > 0
      ? stripRedundantTextChildren(children)
      : children

    // Drop empty unnamed structural containers that add zero information (unless cut off by maxDepth)
    if (
      !depthCutoff &&
      STRUCTURAL_CONTAINER_ROLES.has(role) &&
      name.length === 0 &&
      attrs.length === 0 &&
      normalizedChildren.length === 0
    ) {
      return
    }

    // Drop unnamed img with no alt text and no attrs
    if (role === "img" && name.length === 0 && attrs.length === 0 && normalizedChildren.length === 0) {
      return
    }

    out.push({
      kind: "element",
      role,
      name,
      attrs,
      children: normalizedChildren
    })
  }

  const rootNodes: Array<AriaNode> = []
  if (root) {
    visitElement(startEl, 0, false, rootNodes, true)
  } else {
    const startChildren = startEl.shadowRoot ? startEl.shadowRoot.childNodes : startEl.childNodes
    walkNodeList(startChildren, 0, false, rootNodes)
  }

  const lines: Array<string> = []
  let emittedNodes = 0
  let charCount = 0
  let outputTruncated = domTruncated

  const pushLine = (line: string): boolean => {
    const added = lines.length === 0 ? line.length : line.length + 1
    if (emittedNodes >= maxNodes || charCount + added > maxChars) {
      outputTruncated = true
      return false
    }
    lines.push(line)
    charCount += added
    emittedNodes += 1
    return true
  }

  const serializeNodes = (nodes: ReadonlyArray<AriaNode>, indentLevel: number): boolean => {
    const indent = "  ".repeat(indentLevel)
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (node.kind === "text") {
        if (!pushLine(`${indent}- text: ${formatQuoted(node.text, maxTextLength)}`)) {
          return false
        }
        continue
      }

      const headParts: Array<string> = [node.role]
      if (node.name.length > 0) {
        headParts.push(formatQuoted(node.name, maxTextLength))
      }
      for (let a = 0; a < node.attrs.length; a++) {
        headParts.push(`[${node.attrs[a]}]`)
      }
      const head = headParts.join(" ")

      if (node.children.length === 0) {
        if (!pushLine(`${indent}- ${head}`)) return false
      } else if (
        node.children.length === 1 &&
        node.children[0].kind === "text" &&
        node.name.length === 0
      ) {
        if (!pushLine(`${indent}- ${head}: ${formatQuoted(node.children[0].text, maxTextLength)}`)) {
          return false
        }
      } else {
        if (!pushLine(`${indent}- ${head}:`)) return false
        if (!serializeNodes(node.children, indentLevel + 1)) return false
      }
    }
    return true
  }

  serializeNodes(rootNodes, 0)
  if (outputTruncated) {
    // Ensure final output (including the truncation marker) strictly obeys maxChars.
    while (lines.length > 0) {
      const needed = charCount + 1 + TRUNCATED_LINE.length
      if (needed <= maxChars) break
      const removed = lines.pop()!
      charCount -= lines.length === 0 ? removed.length : removed.length + 1
    }
    lines.push(TRUNCATED_LINE)
  }
  return lines.join("\n")
}
