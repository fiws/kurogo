import type { SerializedTextMatcher } from "../../src/internal/browserProtocol.ts"

export interface CompiledMatcher {
  readonly needle: string | null
  readonly testNorm: (norm: string) => boolean
  readonly test: (actual: unknown) => boolean
}

export const normalizeText = (actual: unknown): string => String(actual ?? "").replace(/\s+/g, " ").trim()

export const extractRegexNeedle = (source: string, flags: string): string | null => {
  if (flags && flags.indexOf("v") !== -1) return null
  let out = ""
  let i = 0
  const len = source.length
  const isOptAt = (idx: number): boolean => {
    if (idx >= len) return false
    const c = source[idx]
    return c === "?" || c === "*" || (c === "{" && source[idx + 1] === "0")
  }
  while (i < len) {
    const ch = source[i]
    if (ch === "|") return null
    if (ch === "\\") {
      if (i + 1 >= len) return null
      const nx = source[i + 1]
      if ("bBdDwWsSnrtfv".indexOf(nx) !== -1) {
        i += 2
        continue
      }
      if ((nx >= "a" && nx <= "z") || (nx >= "A" && nx <= "Z") || (nx >= "0" && nx <= "9")) {
        return null
      }
      const code = nx.charCodeAt(0)
      i += 2
      if (!isOptAt(i) && code > 32 && code < 127) out += nx.toLowerCase()
      continue
    }
    if (ch === "[") {
      i++
      while (i < len && source[i] !== "]") {
        if (source[i] === "\\") i += 2
        else i++
      }
      if (i < len) i++
      continue
    }
    if (ch === "(") {
      let depth = 1
      i++
      while (i < len && depth > 0) {
        const c = source[i]
        if (c === "\\") i += 2
        else if (c === "[") {
          i++
          while (i < len && source[i] !== "]") {
            if (source[i] === "\\") i += 2
            else i++
          }
          if (i < len) i++
        } else if (c === "(") {
          depth++
          i++
        } else if (c === ")") {
          depth--
          i++
        } else {
          i++
        }
      }
      continue
    }
    if (ch === "{") {
      while (i < len && source[i] !== "}") i++
      if (i < len) i++
      continue
    }
    if (ch === "." || ch === "^" || ch === "$" || ch === "+" || ch === "*" || ch === "?") {
      i++
      continue
    }
    const code = ch.charCodeAt(0)
    i++
    if (!isOptAt(i) && code > 32 && code < 127) out += ch.toLowerCase()
  }
  return out.length >= 2 ? out : null
}

const hasSubsequence = (haystack: string, needle: string): boolean => {
  let pos = 0
  for (let i = 0; i < needle.length; i++) {
    pos = haystack.indexOf(needle[i], pos)
    if (pos === -1) return false
    pos++
  }
  return true
}

const mayHaveShadow = (el: Element): boolean => {
  if (el.shadowRoot) return true
  if (el.tagName && el.tagName.indexOf("-") !== -1) return true
  let count = 0
  for (let c = el.firstElementChild; c !== null; c = c.nextElementSibling) {
    if (
      ++count > 16 ||
      c.shadowRoot ||
      c.firstElementChild !== null ||
      (c.tagName && c.tagName.indexOf("-") !== -1)
    ) {
      return true
    }
  }
  return false
}

const isPureAscii = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return false
  }
  return true
}

export const compileMatcher = (matcher: SerializedTextMatcher): CompiledMatcher => {
  if (matcher.kind === "regex") {
    const flags = (matcher.flags || "").replace(/g/g, "")
    const sticky = flags.includes("y")
    const re = new RegExp(matcher.value, flags)
    const needle = extractRegexNeedle(matcher.value, flags)
    return {
      needle,
      testNorm: (norm) => {
        if (sticky) re.lastIndex = 0
        return re.test(norm)
      },
      test: (actual) => {
        if (sticky) re.lastIndex = 0
        return re.test(normalizeText(actual))
      }
    }
  }
  if (matcher.exact) {
    const val = matcher.value
    const valLower = val.toLowerCase()
    const stripped = valLower.replace(/\s+/g, "")
    const needle = stripped.length >= 2 && isPureAscii(stripped) ? stripped : null
    return {
      needle,
      testNorm: (norm) => norm === val,
      test: (actual) => normalizeText(actual) === val
    }
  }
  const valLower = matcher.value.toLowerCase()
  const stripped = valLower.replace(/\s+/g, "")
  const needle = stripped.length >= 2 && isPureAscii(stripped) ? stripped : null
  return {
    needle,
    testNorm: (norm) => norm.toLowerCase().includes(valLower),
    test: (actual) => normalizeText(actual).toLowerCase().includes(valLower)
  }
}

export const couldMatchText = (
  el: Element,
  compiled: CompiledMatcher,
  shadowAncestors?: ReadonlySet<Node> | null
): boolean => {
  const needle = compiled.needle
  if (!needle) return true
  if (shadowAncestors !== undefined ? shadowAncestors !== null && shadowAncestors.has(el) : mayHaveShadow(el)) {
    return true
  }
  const tc = el.textContent || ""
  if (hasSubsequence(tc.toLowerCase(), needle)) return true
  return !isPureAscii(tc)
}

export const cssStr = (s: string): string =>
  `"${
    String(s).replace(/[\\"\n\r\f\0]/g, (c) =>
      c === "\\" ? "\\\\" : c === "\"" ? "\\\"" : `\\${c.charCodeAt(0).toString(16)} `)
  }"`
