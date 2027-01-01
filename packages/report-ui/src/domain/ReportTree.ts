import * as ByteSize from "effect/ByteSize"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import type * as Reporter from "kurogo/testing/Reporter"
import type { FixtureRecord, ReportBundle, StatusFilter } from "./ReportModels.ts"

export type EffectiveStatus = "passed" | "flaky" | "failed" | "blocked" | "skipped"

export interface SuiteTreeNode {
  readonly key: string
  readonly label: string
  readonly depth: number
  readonly suites: Array<SuiteTreeNode>
  readonly tests: Array<Reporter.TestResult>
  readonly counts: {
    readonly total: number
    readonly passed: number
    readonly flaky: number
    readonly failed: number
    readonly blocked: number
    readonly skipped: number
  }
}

export interface InfrastructureIssue {
  readonly id: string
  readonly kind: "pre-run" | "fixture" | "teardown"
  readonly title: string
  readonly subtitle: string
  readonly failure: Reporter.TestFailure
  readonly fixture?: FixtureRecord | undefined
}

export interface ReportFilterCriteria {
  readonly status: StatusFilter
  readonly tag: string | null
  readonly query: string
}

export const effectiveStatus = (result: Reporter.TestResult): EffectiveStatus => {
  if (result.status === "passed" && result.flaky === true) {
    return "flaky"
  }
  return result.status
}

export const testSelectionKey = (result: Reporter.TestResult): string => result.id

export type ReportHashRoute =
  | { readonly kind: "test"; readonly key: string }
  | { readonly kind: "infra"; readonly id: string }
  | { readonly kind: "overview" }

export const parseReportHash = (rawHash: string): ReportHashRoute | null => {
  const hash = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash
  if (hash === "overview") return { kind: "overview" }
  if (hash.startsWith("test=")) {
    try {
      const key = decodeURIComponent(hash.slice("test=".length))
      return key.length > 0 ? { kind: "test", key } : null
    } catch {
      return null
    }
  }
  if (hash.startsWith("infra=")) {
    try {
      const id = decodeURIComponent(hash.slice("infra=".length))
      return id.length > 0 ? { kind: "infra", id } : null
    } catch {
      return null
    }
  }
  return null
}

export const formatReportHash = (route: ReportHashRoute): string => {
  switch (route.kind) {
    case "overview":
      return "#overview"
    case "test":
      return `#test=${encodeURIComponent(route.key)}`
    case "infra":
      return `#infra=${encodeURIComponent(route.id)}`
  }
}

export const artifactLookupKey = (
  result: Reporter.TestResult,
  attemptNumber: number,
  artifact: Reporter.ArtifactRef
): string => artifact.path ?? `${result.id}/attempt-${attemptNumber}/${artifact.name}`

export const formatDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) return "0ms"
  if (ms < 1) return "<1ms"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = ((ms % 60_000) / 1000).toFixed(1)
  return `${minutes}m ${seconds}s`
}

export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  return ByteSize.format(ByteSize.bytes(Math.round(bytes)), { system: "binary", precision: 1 })
}

export const formatTimestamp = (iso: string): string => {
  const parsed = DateTime.make(iso)
  if (Option.isNone(parsed)) return iso
  const parts = DateTime.toPartsUtc(parsed.value)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}:${
    pad(parts.second)
  } UTC`
}

export const collectInfrastructureIssues = (bundle: ReportBundle): Array<InfrastructureIssue> => {
  const issues: Array<InfrastructureIssue> = []

  for (let i = 0; i < bundle.report.preRunFailures.length; i++) {
    const failure = bundle.report.preRunFailures[i]!
    issues.push({
      id: `pre-run-${i}`,
      kind: "pre-run",
      title: failure._tag,
      subtitle: "pre-run",
      failure
    })
  }

  for (let i = 0; i < bundle.fixtures.length; i++) {
    const fixture = bundle.fixtures[i]!
    if (fixture.status === "failed" && fixture.failure !== undefined) {
      const subParts = [fixture.tier, "build failed"]
      if (fixture.branch !== undefined) subParts.push(fixture.branch)
      issues.push({
        id: `fixture-${i}-${fixture.fixtureId}`,
        kind: "fixture",
        title: fixture.fixtureId,
        subtitle: subParts.join(" · "),
        failure: fixture.failure,
        fixture
      })
    }
  }

  for (let i = 0; i < bundle.report.teardownFailures.length; i++) {
    const failure = bundle.report.teardownFailures[i]!
    const label = failure._tag === "TeardownFailure" && failure.fixtureId !== undefined
      ? failure.fixtureId
      : failure._tag
    issues.push({
      id: `teardown-${i}`,
      kind: "teardown",
      title: label,
      subtitle: failure.phase,
      failure
    })
  }

  return issues
}

export const collectTagCounts = (
  results: ReadonlyArray<Reporter.TestResult>
): Array<{ readonly tag: string; readonly count: number }> => {
  const counts = new Map<string, number>()
  for (const r of results) {
    for (const tag of r.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, count }))
}

export const collectTags = (results: ReadonlyArray<Reporter.TestResult>): Array<string> =>
  collectTagCounts(results).map((entry) => entry.tag)

export const matchesFilter = (
  result: Reporter.TestResult,
  criteria: ReportFilterCriteria
): boolean => {
  if (criteria.tag !== null && !result.tags.includes(criteria.tag)) {
    return false
  }
  if (criteria.status !== "all") {
    if (criteria.status === "failed") {
      if (result.status !== "failed" && result.status !== "blocked") return false
    } else if (criteria.status === "blocked") {
      if (result.status !== "blocked") return false
    } else if (criteria.status === "passed") {
      if (result.status !== "passed") return false
    } else if (criteria.status === "flaky") {
      if (effectiveStatus(result) !== "flaky") return false
    } else if (result.status !== criteria.status) {
      return false
    }
  }
  const needle = criteria.query.trim().toLowerCase()
  if (needle.length > 0) {
    const tokens = needle.split(/\s+/).filter((t) => t.length > 0)
    const haystack = [
      ...result.path,
      result.name,
      result.site,
      ...result.tags,
      result.failure?._tag ?? "",
      result.failure?.message ?? "",
      result.skipReason ?? ""
    ]
      .join(" ")
      .toLowerCase()
    for (const token of tokens) {
      if (!haystack.includes(token)) return false
    }
  }
  return true
}

export const filterResults = (
  results: ReadonlyArray<Reporter.TestResult>,
  criteria: ReportFilterCriteria
): Array<Reporter.TestResult> => results.filter((r) => matchesFilter(r, criteria))

const statusPriority = (result: Reporter.TestResult): number => {
  const st = effectiveStatus(result)
  switch (st) {
    case "failed":
      return 0
    case "blocked":
      return 1
    case "flaky":
      return 2
    case "passed":
      return 3
    case "skipped":
      return 4
  }
}

export const sortResultsByAttention = (
  results: ReadonlyArray<Reporter.TestResult>
): Array<Reporter.TestResult> =>
  [...results].sort((a, b) => {
    const pDiff = statusPriority(a) - statusPriority(b)
    if (pDiff !== 0) return pDiff
    return b.durationMs - a.durationMs
  })

interface MutableSuiteNode {
  readonly key: string
  readonly label: string
  readonly depth: number
  readonly suiteMap: Map<string, MutableSuiteNode>
  readonly suites: Array<MutableSuiteNode>
  readonly tests: Array<Reporter.TestResult>
}

const finalizeSuiteNode = (node: MutableSuiteNode): SuiteTreeNode => {
  const suites = node.suites.map(finalizeSuiteNode)
  let total = node.tests.length
  let passed = 0
  let flaky = 0
  let failed = 0
  let blocked = 0
  let skipped = 0

  for (const test of node.tests) {
    const st = effectiveStatus(test)
    if (st === "passed") passed += 1
    else if (st === "flaky") flaky += 1
    else if (st === "failed") failed += 1
    else if (st === "blocked") blocked += 1
    else if (st === "skipped") skipped += 1
  }

  for (const child of suites) {
    total += child.counts.total
    passed += child.counts.passed
    flaky += child.counts.flaky
    failed += child.counts.failed
    blocked += child.counts.blocked
    skipped += child.counts.skipped
  }

  return {
    key: node.key,
    label: node.label,
    depth: node.depth,
    suites,
    tests: node.tests,
    counts: { total, passed, flaky, failed, blocked, skipped }
  }
}

export const buildSuiteTree = (
  results: ReadonlyArray<Reporter.TestResult>
): Array<SuiteTreeNode> => {
  const rootsMap = new Map<string, MutableSuiteNode>()
  const roots: Array<MutableSuiteNode> = []

  const getOrCreate = (
    parentMap: Map<string, MutableSuiteNode>,
    parentList: Array<MutableSuiteNode>,
    key: string,
    label: string,
    depth: number
  ): MutableSuiteNode => {
    const existing = parentMap.get(key)
    if (existing !== undefined) return existing
    const created: MutableSuiteNode = {
      key,
      label,
      depth,
      suiteMap: new Map(),
      suites: [],
      tests: []
    }
    parentMap.set(key, created)
    parentList.push(created)
    return created
  }

  for (const result of results) {
    const suiteSegments = result.path.length > 1 ? result.path.slice(0, -1) : ["(root)"]
    let currentMap = rootsMap
    let currentList = roots
    let currentKey = ""
    let target: MutableSuiteNode | undefined = undefined

    for (let i = 0; i < suiteSegments.length; i++) {
      const segment = suiteSegments[i]!
      currentKey = currentKey.length === 0 ? segment : `${currentKey} > ${segment}`
      target = getOrCreate(currentMap, currentList, currentKey, segment, i)
      currentMap = target.suiteMap
      currentList = target.suites
    }

    target?.tests.push(result)
  }

  return roots.map(finalizeSuiteNode)
}

export const pickDefaultTestKey = (
  results: ReadonlyArray<Reporter.TestResult>
): string | null => {
  if (results.length === 0) return null
  const firstFailed = results.find((r) => r.status === "failed")
  if (firstFailed !== undefined) return testSelectionKey(firstFailed)
  const firstBlocked = results.find((r) => r.status === "blocked")
  if (firstBlocked !== undefined) return testSelectionKey(firstBlocked)
  const firstFlaky = results.find((r) => r.flaky === true)
  if (firstFlaky !== undefined) return testSelectionKey(firstFlaky)
  return testSelectionKey(results[0]!)
}

export const computeMaxStepDuration = (steps: ReadonlyArray<Reporter.StepNode>): number => {
  let max = 0
  const walk = (nodes: ReadonlyArray<Reporter.StepNode>) => {
    for (const node of nodes) {
      if (node.durationMs > max) max = node.durationMs
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(steps)
  return max
}
