import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Fiber from "effect/Fiber"
import * as Formatter from "effect/Formatter"
import * as Inspectable from "effect/Inspectable"
import * as Latch from "effect/Latch"
import * as Option from "effect/Option"
import * as PartitionedSemaphore from "effect/PartitionedSemaphore"
import * as Pool from "effect/Pool"
import * as Predicate from "effect/Predicate"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import * as Result from "effect/Result"
import * as Semaphore from "effect/Semaphore"
import * as EffectAssert from "effect/testing/Assert"
import * as TxRef from "effect/TxRef"
import * as AppServer from "../AppServer.ts"
import * as Expect from "../Expect.ts"
import * as Play from "../Play.ts"
import type * as Reporter from "../Reporter.ts"
import * as Runtime from "./runtime.ts"

const MAX_DIFF_LINES = 150
const DIFF_CONTEXT_LINES = 2

const formatValue = (value: unknown): string => {
  if (Predicate.isString(value)) return JSON.stringify(value)
  if (Predicate.isNumber(value)) {
    return Object.is(value, -0) ? "-0" : String(value)
  }
  if (Predicate.isBoolean(value) || value === null || value === undefined) {
    return String(value)
  }
  return Formatter.format(value, { space: 2 })
}

const formatDiffText = (value: unknown): string => {
  const formatted = formatValue(value)
  if (formatted.includes("\n")) return formatted
  if (Predicate.isObject(value) || Array.isArray(value)) {
    const pretty = Inspectable.toStringUnknown(value, 2)
    if (pretty.includes("\n")) return pretty
  }
  return formatted
}

const formatLineDiff = (
  expectedLines: ReadonlyArray<string>,
  actualLines: ReadonlyArray<string>
): string | undefined => {
  const truncated = expectedLines.length > MAX_DIFF_LINES || actualLines.length > MAX_DIFF_LINES
  const left = truncated ? expectedLines.slice(0, MAX_DIFF_LINES) : expectedLines
  const right = truncated ? actualLines.slice(0, MAX_DIFF_LINES) : actualLines
  const m = left.length
  const n = right.length
  const stride = n + 1
  const table = new Uint16Array((m + 1) * stride)

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * stride
    const nextRowOffset = (i + 1) * stride
    for (let j = n - 1; j >= 0; j--) {
      if (left[i] === right[j]) {
        table[rowOffset + j] = table[nextRowOffset + j + 1] + 1
      } else {
        const down = table[nextRowOffset + j]
        const across = table[rowOffset + j + 1]
        table[rowOffset + j] = down >= across ? down : across
      }
    }
  }

  const ops: Array<{ readonly kind: "same" | "del" | "add"; readonly line: string }> = []
  let i = 0
  let j = 0
  let hasChange = false
  while (i < m && j < n) {
    if (left[i] === right[j]) {
      ops.push({ kind: "same", line: left[i] })
      i += 1
      j += 1
    } else if (table[(i + 1) * stride + j] >= table[i * stride + j + 1]) {
      ops.push({ kind: "del", line: left[i] })
      hasChange = true
      i += 1
    } else {
      ops.push({ kind: "add", line: right[j] })
      hasChange = true
      j += 1
    }
  }
  while (i < m) {
    ops.push({ kind: "del", line: left[i] })
    hasChange = true
    i += 1
  }
  while (j < n) {
    ops.push({ kind: "add", line: right[j] })
    hasChange = true
    j += 1
  }

  if (!hasChange) return truncated ? "... (diff truncated beyond first 150 lines)" : undefined

  const keep = new Uint8Array(ops.length)
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "same") {
      const start = Math.max(0, idx - DIFF_CONTEXT_LINES)
      const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES)
      for (let k = start; k <= end; k++) keep[k] = 1
    }
  }

  const out: Array<string> = ["--- expected", "+++ actual"]
  let skipping = false
  for (let idx = 0; idx < ops.length; idx++) {
    if (keep[idx] === 0) {
      if (!skipping) {
        out.push("  ...")
        skipping = true
      }
      continue
    }
    skipping = false
    const op = ops[idx]
    const prefix = op.kind === "del" ? "- " : op.kind === "add" ? "+ " : "  "
    out.push(`${prefix}${op.line}`)
  }
  if (truncated) {
    out.push("... (diff truncated)")
  }
  return out.join("\n")
}

const computeValueDiff = (
  expected: unknown,
  actual: unknown,
  strict = false
): string | undefined => {
  if (strict && Equal.equals(actual, expected)) {
    return Object.is(actual, -0) || Object.is(expected, -0)
      ? "-0 and 0 are not the same under Object.is; use Assert.equals to compare numbers"
      : "Values are structurally equal (different references); use Assert.equals for deep equality"
  }
  if (Predicate.isString(expected) && Predicate.isString(actual)) {
    if (!expected.includes("\n") && !actual.includes("\n")) return undefined
    return formatLineDiff(expected.split("\n"), actual.split("\n"))
  }
  const expText = formatDiffText(expected)
  const actText = formatDiffText(actual)
  if (expText === actText) return undefined
  if (!expText.includes("\n") && !actText.includes("\n")) return undefined
  return formatLineDiff(expText.split("\n"), actText.split("\n"))
}

const extractAssertionLabel = (operator: string, message: string): string | undefined => {
  if (operator === "fail") {
    return message
  }
  if (message.startsWith(`${operator}: `) || message === `${operator} failed`) {
    return undefined
  }
  const sep = message.indexOf(": ")
  return sep > 0 ? message.slice(0, sep) : undefined
}

const toEffectAssertionFailure = (
  err: EffectAssert.AssertionError,
  phase: Reporter.FailurePhase
): Reporter.TestFailure => {
  const op = err.operator ?? "assert"
  const operator = op.startsWith("Assert.") ? op : `Assert.${op}`
  const hasExpected = Object.hasOwn(err, "expected")
  const hasActual = Object.hasOwn(err, "actual")
  const expected = hasExpected ? formatValue(err.expected) : op === "fail" ? "pass" : err.message
  const actual = hasActual ? formatValue(err.actual) : err.message
  const diff = hasExpected && hasActual
    ? computeValueDiff(err.expected, err.actual, op === "strictEquals")
    : undefined
  const label = extractAssertionLabel(op, err.message)
  const rawCallSite = err.stack !== undefined ? Runtime.formatCallSite(err) : undefined
  const callSite = rawCallSite !== undefined && rawCallSite !== "<unknown>" ? rawCallSite : undefined
  return {
    _tag: "AssertionFailure",
    phase,
    operator,
    ...(label !== undefined ? { label } : {}),
    expected,
    actual,
    ...(diff !== undefined ? { diff } : {}),
    ...(callSite !== undefined ? { callSite } : {}),
    message: err.message
  }
}

/** @internal */
export class PropertyFalsifiedError extends Data.TaggedError("PropertyFalsifiedError")<{
  readonly runs: number
  readonly shrinks: number
  readonly replay?: string | undefined
  readonly message: string
}> {}

/** @internal */
export const formatBlockedOn = (blockedOn: unknown): string => {
  if (blockedOn === undefined) return "external-wait"
  if (blockedOn === Effect.never) return "Effect.never"
  if (Deferred.isDeferred(blockedOn)) return "Deferred"
  if (Queue.isQueue(blockedOn)) return "Queue"
  if (PubSub.isPubSub(blockedOn)) return "PubSub"
  if (PubSub.isSubscription(blockedOn)) return "PubSub.Subscription"
  if (Latch.isLatch(blockedOn)) return "Latch"
  if (Semaphore.isSemaphore(blockedOn)) return "Semaphore"
  if (PartitionedSemaphore.isPartitionedSemaphore(blockedOn)) return "PartitionedSemaphore"
  if (Pool.isPool(blockedOn)) return "Pool"
  if (Fiber.isFiber(blockedOn)) return "Fiber"
  if (TxRef.isTxRef(blockedOn)) return "TxRef"
  if (Array.isArray(blockedOn)) return `Collection(${blockedOn.length})`
  if (blockedOn instanceof Set) return `FiberSet(${blockedOn.size})`
  return "EffectPrimitive"
}

/** @internal */
export const toPlayStepFailure = (
  err: Play.PlayError,
  phase: Reporter.FailurePhase
): Reporter.TestFailure => ({
  _tag: "PlayStepFailure",
  phase,
  stepIndex: err.stepIndex,
  stepLabel: err.stepLabel,
  transcript: [...err.transcript],
  pendingRequests: [...err.pendingRequests],
  ...(err.failedRequests.length > 0 ? { failedRequests: [...err.failedRequests] } : {}),
  pageErrors: [...err.pageErrors],
  consoleErrors: [...err.consoleErrors],
  message: err.message
})

/** @internal */
export const classifyCause = (
  cause: Cause.Cause<unknown>,
  phase: Reporter.FailurePhase
): Reporter.TestFailure => {
  const failOpt = Cause.findErrorOption(cause)
  if (Option.isSome(failOpt)) {
    const err = failOpt.value
    if (err instanceof PropertyFalsifiedError) {
      return {
        _tag: "PropertyFalsified",
        phase: "execution",
        runs: err.runs,
        shrinks: err.shrinks,
        ...(err.replay !== undefined ? { replay: err.replay } : {}),
        message: err.message
      }
    }
    if (err instanceof EffectAssert.AssertionError) {
      return toEffectAssertionFailure(err, phase)
    }
    if (Play.isPlayError(err)) {
      return toPlayStepFailure(err, phase)
    }
    if (Expect.isAssertionError(err)) {
      return {
        _tag: "AssertionFailure",
        phase,
        operator: err.assertion,
        ...(err.description !== undefined ? { label: err.description } : {}),
        expected: err.expected,
        actual: err.actual ?? "<unavailable>",
        message: err.message
      }
    }
    if (AppServer.isServerStartupError(err)) {
      return {
        _tag: "FixtureCrashed",
        phase: "execution",
        fixtureId: err.id,
        message: err.message
      }
    }
    const tag = Predicate.hasProperty(err, "_tag") && Predicate.isString(err._tag) ? err._tag : undefined
    return {
      _tag: "UnexpectedDomainError",
      phase,
      ...(tag !== undefined ? { tag } : {}),
      message: Runtime.formatUnknown(err)
    }
  }

  const defectResult = Cause.findDefect(cause)
  if (Result.isSuccess(defectResult) && defectResult.success instanceof EffectAssert.AssertionError) {
    return toEffectAssertionFailure(defectResult.success, phase)
  }

  const squashed = Cause.squash(cause)
  if (Play.isPlayError(squashed)) {
    return toPlayStepFailure(squashed, phase)
  }
  return {
    _tag: "DefectFailure",
    phase,
    message: Cause.pretty(cause)
  }
}

/** @internal */
export const formatInvariantViolations = (reasons: ReadonlyArray<Reporter.InvariantReason>): string =>
  reasons.map((v) => {
    switch (v._tag) {
      case "VacuousTest":
        return `VacuousTest: "${v.testName}" executed 0 tracked assertions (add a Play/Expect/Network/Dialogs assertion or Spec.allowZeroAssertions(reason))`
      case "UnawaitedOperation":
        return `UnawaitedOperation: ${v.operations.length} un-yielded Play step(s):\n${
          v.operations.map((op) => `  - ${op.label} at ${op.callSite}`).join("\n")
        }`
      case "LeakedFiber":
        return `LeakedFiber: ${v.fibers.length} fiber(s) survived attempt teardown (${
          v.fibers.map((f) => `#${f.fiberId} (${f.blockedOn})`).join(", ")
        })`
      case "ClockDeadlock":
        return `ClockDeadlock: fibers blocked on TestClock sleeps (${v.pendingSleepsMs.join(", ")}ms)`
      case "LiveWaitInVirtualClock":
        return `LiveWaitInVirtualClock: fiber #${v.fiberId} blocked on an untracked external wait inside a virtual-clock test`
    }
  }).join("\n")
