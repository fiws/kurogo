import type { SearchItem } from "./DocsData.ts"

export interface SearchMatch {
  readonly item: SearchItem
  readonly score: number
}

const memberSuffix = (item: SearchItem, titleLower: string): string | null => {
  if (item.kind !== "member") return null
  const dotIdx = titleLower.lastIndexOf(".")
  return dotIdx === -1 ? null : titleLower.slice(dotIdx + 1)
}

const isCallableMember = (subtitleLower: string): boolean =>
  subtitleLower.includes("method") || subtitleLower.includes("call")

const scoreItem = (item: SearchItem, query: string, tokens: ReadonlyArray<string>): number => {
  const titleLower = item.title.toLowerCase()
  const subtitleLower = item.subtitle.toLowerCase()
  const keywordsLower = item.keywords.toLowerCase()
  const memberNameLower = memberSuffix(item, titleLower)

  if (titleLower === query) {
    if (item.kind === "module") return 120
    if (item.kind === "member") return 105
    return 110
  }
  if (memberNameLower === query) {
    return isCallableMember(subtitleLower) ? 100 : 92
  }
  if (titleLower.startsWith(query)) {
    if (item.kind === "module") return 95
    if (item.kind === "member") return 82
    return 85
  }
  if (memberNameLower !== null && memberNameLower.startsWith(query)) {
    return isCallableMember(subtitleLower) ? 78 : 72
  }

  let score = 0
  for (const token of tokens) {
    if (titleLower.includes(token)) {
      score += titleLower.startsWith(token) || (memberNameLower?.startsWith(token) ?? false) ? 45 : 30
    } else if (subtitleLower.includes(token)) {
      score += 18
    } else if (keywordsLower.includes(token)) {
      score += 10
    } else {
      return 0
    }
  }

  if (item.kind === "module") score += 12
  else if (item.kind === "guide") score += 6
  else if (item.kind === "symbol") score += 3
  else if (isCallableMember(subtitleLower)) score += 1
  return score
}

export const searchDocs = (
  index: ReadonlyArray<SearchItem>,
  rawQuery: string,
  limit = 14
): ReadonlyArray<SearchItem> => {
  const query = rawQuery.trim().toLowerCase()
  if (query === "") {
    return index.filter((item) => item.kind === "module").slice(0, limit)
  }

  const tokens = query.split(/\s+/).filter((token) => token.length > 0)
  const matches: Array<SearchMatch> = []

  for (const item of index) {
    const score = scoreItem(item, query, tokens)
    if (score > 0) {
      matches.push({ item, score })
    }
  }

  matches.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title))
  return matches.slice(0, limit).map((match) => match.item)
}
