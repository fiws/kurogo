import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Option from "effect/Option"
import * as PartitionedSemaphore from "effect/PartitionedSemaphore"
import * as Pool from "effect/Pool"
import * as Predicate from "effect/Predicate"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import * as Semaphore from "effect/Semaphore"
import * as TxRef from "effect/TxRef"
import * as Expect from "../../testing/Expect.ts"
import * as Runtime from "../../testing/internal/runtime.ts"
import * as Play from "../../testing/Play.ts"
import * as Assert from "../Assert.ts"
import type * as Reporter from "../Reporter.ts"
import * as ServerHarness from "../ServerHarness.ts"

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
    if (Assert.isAssertionFailure(err)) {
      return {
        _tag: "AssertionFailure",
        phase,
        operator: err.operator,
        ...(err.label !== undefined ? { label: err.label } : {}),
        expected: err.expected,
        actual: err.actual,
        ...(err.diff !== undefined ? { diff: err.diff } : {}),
        ...(err.callSite !== undefined ? { callSite: err.callSite } : {}),
        message: err.message
      }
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
    if (ServerHarness.isServerStartupError(err)) {
      return {
        _tag: "HarnessCrashed",
        phase: "execution",
        harnessId: err.id,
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
        return `VacuousTest: "${v.testName}" executed 0 assertions (add an assertion, Assert.witnessed(reason), or Spec.allowZeroAssertions(reason))`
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
