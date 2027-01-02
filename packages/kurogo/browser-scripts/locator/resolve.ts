import type { LocatorSpec } from "../../src/internal/browserProtocol.ts"
import {
  containsComposed,
  dedupe,
  formatElementPreviews,
  isAriaHiddenOrInert,
  isDisabled,
  isNonTextElement,
  isVisible,
  queryAll,
  type QueryRoot
} from "./dom.ts"
import {
  getAccessibleText,
  implicitRole,
  matchesAccessibleName,
  parseAriaTriBool,
  resolveLabelledByText,
  ROLE_SELECTORS,
  type StyleCache
} from "./role.ts"
import { compileMatcher, couldMatchText, cssStr, normalizeText } from "./text.ts"

export const strictModeErr = Symbol()

export interface StrictModeFrameError {
  readonly [strictModeErr]: true
  readonly count: number
  readonly matches?: ReadonlyArray<string> | undefined
}

export const isStrictModeFrameError = (err: unknown): err is StrictModeFrameError =>
  typeof err === "object" &&
  err !== null &&
  (err as { readonly [strictModeErr]?: unknown })[strictModeErr] === true

const isShadowTextSource = (el: Element): boolean => {
  if (el.shadowRoot) return true
  const tag = el.tagName
  if (!tag) return false
  return tag.indexOf("-") !== -1 || (tag.length === 4 && (tag === "SLOT" || tag.toLowerCase() === "slot"))
}

export const resolve = (root: QueryRoot, spec: LocatorSpec): Array<Element> => {
  const textCache = new WeakMap<Element, string>()
  const styleCache: StyleCache = new WeakMap<Element, CSSStyleDeclaration | null>()
  const shadowAncestorsCache = new WeakMap<QueryRoot, Set<Node> | null>()

  const getShadowAncestors = (scopeRoot: QueryRoot): Set<Node> | null => {
    const cached = shadowAncestorsCache.get(scopeRoot)
    if (cached !== undefined) return cached

    let ancestors: Set<Node> | null = null
    const markAncestors = (node: Node): void => {
      if (ancestors === null) ancestors = new Set<Node>()
      let cur: Node | null = node
      while (cur && cur !== scopeRoot) {
        if (ancestors.has(cur)) break
        ancestors.add(cur)
        cur = (cur as Element).assignedSlot || cur.parentNode || (cur as ShadowRoot).host || null
      }
    }

    const walkShadow = (sr: ShadowRoot): void => {
      const kids = sr.children
      if (!kids) return
      const stack: Array<Element> = []
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i])
      while (stack.length > 0) {
        const cur = stack.pop()
        if (!cur) continue
        if (isShadowTextSource(cur)) markAncestors(cur)
        if (cur.shadowRoot) walkShadow(cur.shadowRoot)
        const ch = cur.children
        if (ch) {
          for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i])
        }
      }
    }

    if ((scopeRoot as Element).shadowRoot) {
      walkShadow((scopeRoot as Element).shadowRoot!)
    }

    let scannedViaTagName = false
    if (typeof (scopeRoot as Document).getElementsByTagName === "function") {
      const all = (scopeRoot as Document).getElementsByTagName("*")
      if (all && all.length > 0) {
        scannedViaTagName = true
        for (let i = 0, n = all.length; i < n; i++) {
          const el = all[i]
          if (isShadowTextSource(el)) markAncestors(el)
          if (el.shadowRoot) walkShadow(el.shadowRoot)
        }
      }
    }

    if (!scannedViaTagName) {
      const startChildren = scopeRoot.nodeType === 9
        ? ((scopeRoot as Document).documentElement ? [(scopeRoot as Document).documentElement] : null)
        : (scopeRoot as Element | ShadowRoot).children
      if (startChildren) {
        const stack: Array<Element> = []
        for (let i = startChildren.length - 1; i >= 0; i--) stack.push(startChildren[i])
        while (stack.length > 0) {
          const cur = stack.pop()
          if (!cur) continue
          if (isShadowTextSource(cur)) markAncestors(cur)
          if (cur.shadowRoot) walkShadow(cur.shadowRoot)
          const ch = cur.children
          if (ch) {
            for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i])
          }
        }
      }
    }

    shadowAncestorsCache.set(scopeRoot, ancestors)
    return ancestors
  }

  const getElementText = (el: Element): string => {
    let cached = textCache.get(el)
    if (cached === undefined) {
      const innerText = (el as HTMLElement).innerText
      const raw = innerText !== undefined ? innerText : (el.textContent || "")
      cached = normalizeText(raw)
      textCache.set(el, cached)
    }
    return cached
  }

  const resolveInner = (r: QueryRoot, s: LocatorSpec): Array<Element> => {
    const doc = r.nodeType === 9 ? (r as Document) : r.ownerDocument
    switch (s._tag) {
      case "Css":
        return queryAll(r, s.selector)
      case "Role": {
        const opts = s.options || {}
        const nameMatcher = opts.name ? compileMatcher(opts.name) : null
        const hasLabels = nameMatcher
          ? (doc && typeof doc.getElementsByTagName === "function"
            ? doc.getElementsByTagName("label").length > 0 || Boolean((r as Element).shadowRoot)
            : true)
          : false
        const sel = ROLE_SELECTORS[s.role] || (s.role ? "[role]" : "*")
        const candidates = queryAll(r, sel)
        const out: Array<Element> = []
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i]
          const resolvedRole = implicitRole(el, styleCache)
          if (resolvedRole !== s.role) continue
          if (opts.disabled !== undefined && isDisabled(el) !== opts.disabled) continue
          if (
            opts.checked !== undefined &&
            Boolean((el as HTMLInputElement).checked || el.getAttribute("aria-checked") === "true") !== opts.checked
          ) {
            continue
          }
          if (opts.expanded !== undefined) {
            let expanded = parseAriaTriBool(el.getAttribute("aria-expanded"))
            if (expanded === undefined && (el.tagName || "").toLowerCase() === "summary") {
              const parent = el.parentElement ||
                (el.parentNode && el.parentNode.nodeType === 1 ? (el.parentNode as Element) : null)
              if (parent && (parent.tagName || "").toLowerCase() === "details") {
                expanded = Boolean((parent as HTMLDetailsElement).open) ||
                  (typeof parent.hasAttribute === "function" && parent.hasAttribute("open"))
              }
            }
            if (expanded !== opts.expanded) continue
          }
          if (opts.pressed !== undefined && parseAriaTriBool(el.getAttribute("aria-pressed")) !== opts.pressed) {
            continue
          }
          if (
            opts.selected !== undefined &&
            Boolean((el as HTMLOptionElement).selected || el.getAttribute("aria-selected") === "true") !== opts.selected
          ) {
            continue
          }
          if (opts.level !== undefined) {
            const ariaLevel = el.getAttribute("aria-level")
            const tagLevel = /^h([1-6])$/i.exec(el.tagName || "")
            const level = ariaLevel ? Number(ariaLevel) : (tagLevel ? Number(tagLevel[1]) : undefined)
            if (level !== opts.level) continue
          }
          if (!opts.includeHidden && (isAriaHiddenOrInert(el) || !isVisible(el))) continue
          if (nameMatcher && !matchesAccessibleName(el, nameMatcher, hasLabels, resolvedRole, styleCache)) continue
          out.push(el)
        }
        return out
      }
      case "Text": {
        const m = compileMatcher(s.matcher)
        const nodes = queryAll(r, "*")
        const shadowAncestors = nodes.length > 0 && m.needle !== null ? getShadowAncestors(r) : null
        const matches: Array<Element> = []
        const visibleFlags: Array<boolean> = []
        const hasVisibleDesc = new Set<Node>()
        const hasAnyDesc = new Set<Node>()
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i]
          if (isNonTextElement(el)) continue
          if (!couldMatchText(el, m, shadowAncestors) || !m.testNorm(getElementText(el))) continue
          const elVisible = isVisible(el)
          matches.push(el)
          visibleFlags.push(elVisible)
          let anc: Node | null = el.assignedSlot || el.parentNode || (el as unknown as ShadowRoot).host || null
          while (anc && anc !== r) {
            if (elVisible) {
              if (hasVisibleDesc.has(anc)) break
              hasVisibleDesc.add(anc)
              hasAnyDesc.add(anc)
            } else {
              if (hasAnyDesc.has(anc)) break
              hasAnyDesc.add(anc)
            }
            anc = (anc as Element).assignedSlot || anc.parentNode || (anc as ShadowRoot).host || null
          }
        }
        const matchedVisible = new Set<Element>()
        for (let i = 0; i < matches.length; i++) {
          if (visibleFlags[i] && !hasVisibleDesc.has(matches[i])) {
            matchedVisible.add(matches[i])
          }
        }
        const out: Array<Element> = []
        for (let i = 0; i < matches.length; i++) {
          const el = matches[i]
          if (visibleFlags[i]) {
            if (matchedVisible.has(el)) out.push(el)
          } else {
            if (hasAnyDesc.has(el)) continue
            if (matchedVisible.size > 0) {
              let underVisible = false
              let anc: Node | null = el.assignedSlot || el.parentNode || (el as unknown as ShadowRoot).host || null
              while (anc && anc !== r) {
                if (matchedVisible.has(anc as Element)) {
                  underVisible = true
                  break
                }
                anc = (anc as Element).assignedSlot || anc.parentNode || (anc as ShadowRoot).host || null
              }
              if (underVisible) continue
            }
            out.push(el)
          }
        }
        return out
      }
      case "Label": {
        const m = compileMatcher(s.matcher)
        const isRootDoc = r.nodeType === 9
        const inScope = (el: Element | null): el is Element => Boolean(el && (isRootDoc || containsComposed(r, el)))
        const nodes = queryAll(
          r,
          isRootDoc
            ? "label,[aria-label],[aria-labelledby]"
            : "label,[aria-label],[aria-labelledby],input,textarea,select,button,meter,output,progress"
        )
        const out: Array<Element> = []
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i]
          const tag = el.tagName ? el.tagName.toLowerCase() : ""
          if (tag === "label") {
            let target: Element | null = (el as HTMLLabelElement).control || null
            if (!target) {
              const forId = el.getAttribute("for")
              const rootNode = (typeof el.getRootNode === "function" ? el.getRootNode() : doc) as
                | Document
                | ShadowRoot
                | null
              if (forId) {
                if (rootNode && typeof (rootNode as Document).getElementById === "function") {
                  target = (rootNode as Document).getElementById(forId) || null
                } else if (doc && typeof doc.getElementById === "function") {
                  target = doc.getElementById(forId)
                }
              } else {
                target = el.querySelector("input,textarea,select")
              }
            }
            if (!inScope(target)) continue
            const labelText = getAccessibleText(el, {
              visited: new Set([target]),
              respectSelfVisibility: true,
              styleCache
            })
            if (labelText && m.test(labelText)) out.push(target)
          } else {
            const labelledByText = resolveLabelledByText(el, doc, styleCache)
            if (labelledByText) {
              if (m.test(labelledByText)) out.push(el)
              continue
            }
            const ariaLabel = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null
            if (ariaLabel && ariaLabel.trim()) {
              if (m.test(ariaLabel)) out.push(el)
              continue
            }
            if (!isRootDoc) {
              const labels = (el as HTMLInputElement).labels
              if (labels && labels.length > 0) {
                const labelsArr = Array.from(labels)
                const visited = new Set<Element>([el])
                const labelTexts = labelsArr.map((l) =>
                  getAccessibleText(l, { visited, respectSelfVisibility: true, styleCache }).trim()
                ).filter(Boolean)
                const combined = labelTexts.join(" ").trim()
                if (labelTexts.some((t) => m.test(t)) || (combined && m.test(combined))) out.push(el)
              }
            }
          }
        }
        return dedupe(out)
      }
      case "Placeholder": {
        const m = compileMatcher(s.matcher)
        const nodes = queryAll(r, "[placeholder]")
        const out: Array<Element> = []
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i]
          if (m.test(el.getAttribute("placeholder"))) out.push(el)
        }
        return out
      }
      case "TestId": {
        if (s.matcher.kind === "string" && s.matcher.exact) {
          return queryAll(r, `[data-testid=${cssStr(s.matcher.value)}]`)
        }
        const m = compileMatcher(s.matcher)
        const nodes = queryAll(r, "[data-testid]")
        const out: Array<Element> = []
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i]
          const attr = el.getAttribute("data-testid") || ""
          if (s.matcher.kind === "regex" ? m.testNorm(attr) : m.test(attr)) out.push(el)
        }
        return out
      }
      case "Chain": {
        const parents = resolveInner(r, s.parent)
        if (parents.length === 0) return []
        if (parents.length === 1) return resolveInner(parents[0], s.child)
        const out: Array<Element> = []
        for (let i = 0; i < parents.length; i++) {
          const children = resolveInner(parents[i], s.child)
          for (let j = 0; j < children.length; j++) out.push(children[j])
        }
        return dedupe(out)
      }
      case "Filter": {
        const base = resolveInner(r, s.base)
        const hasTextMatcher = s.hasText ? compileMatcher(s.hasText) : null
        const hasNotTextMatcher = s.hasNotText ? compileMatcher(s.hasNotText) : null
        const needsShadowIndex = base.length > 0 &&
          ((hasTextMatcher !== null && hasTextMatcher.needle !== null) ||
            (hasNotTextMatcher !== null && hasNotTextMatcher.needle !== null))
        const shadowAncestors = needsShadowIndex ? getShadowAncestors(r) : null
        const out: Array<Element> = []
        for (let i = 0; i < base.length; i++) {
          const el = base[i]
          if (s.has && resolveInner(el, s.has).length === 0) continue
          if (s.hasNot && resolveInner(el, s.hasNot).length > 0) continue
          const elShadowAncestors = needsShadowIndex && el.ownerDocument && doc && el.ownerDocument !== doc
            ? getShadowAncestors(el.ownerDocument)
            : shadowAncestors
          if (
            hasTextMatcher &&
            (!couldMatchText(el, hasTextMatcher, elShadowAncestors) || !hasTextMatcher.testNorm(getElementText(el)))
          ) {
            continue
          }
          if (
            hasNotTextMatcher &&
            couldMatchText(el, hasNotTextMatcher, elShadowAncestors) &&
            hasNotTextMatcher.testNorm(getElementText(el))
          ) {
            continue
          }
          out.push(el)
        }
        return out
      }
      case "And": {
        const left = resolveInner(r, s.left)
        if (left.length === 0) return []
        const rightSet = new Set(resolveInner(r, s.right))
        return left.filter((el) => rightSet.has(el))
      }
      case "Or":
        return dedupe([...resolveInner(r, s.left), ...resolveInner(r, s.right)])
      case "Nth": {
        const all = resolveInner(r, s.base)
        const idx = s.index < 0 ? all.length + s.index : s.index
        return idx >= 0 && idx < all.length ? [all[idx]] : []
      }
      case "InFrame": {
        let current: QueryRoot = r
        for (let i = 0; i < s.frameChain.length; i++) {
          const frames = resolveInner(current, s.frameChain[i])
          if (frames.length === 0) return []
          if (frames.length > 1) {
            throw {
              [strictModeErr]: true,
              count: frames.length,
              matches: formatElementPreviews(frames)
            } satisfies StrictModeFrameError
          }
          const iframe = frames[0] as HTMLIFrameElement
          if (!iframe || !iframe.contentDocument) return []
          current = iframe.contentDocument
        }
        return resolveInner(current, s.inner)
      }
    }
  }

  return resolveInner(root, spec)
}
