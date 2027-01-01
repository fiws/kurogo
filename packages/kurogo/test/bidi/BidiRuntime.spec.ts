import * as Assert from "effect/testing/Assert"
import { Spec } from "kurogo/testing"
import * as BidiRuntime from "../../src/internal/bidi/runtime.ts"

export default Spec.suite("BidiRuntime.decodeRemoteValue", [
  Spec.testSync("decodes finite numbers", () => {
    Assert.strictEquals(BidiRuntime.decodeRemoteValue({ type: "number", value: 0 }), 0)
    Assert.isTrue(Object.is(BidiRuntime.decodeRemoteValue({ type: "number", value: 0 }), 0))
    Assert.strictEquals(BidiRuntime.decodeRemoteValue({ type: "number", value: 42 }), 42)
    Assert.strictEquals(BidiRuntime.decodeRemoteValue({ type: "number", value: -3.14 }), -3.14)
    Assert.strictEquals(
      BidiRuntime.decodeRemoteValue({ type: "number", value: Number.MAX_SAFE_INTEGER }),
      Number.MAX_SAFE_INTEGER
    )
    Assert.strictEquals(
      BidiRuntime.decodeRemoteValue({ type: "number", value: Number.MIN_VALUE }),
      Number.MIN_VALUE
    )
  }),

  Spec.testSync("decodes SpecialNumber string values", () => {
    const nan = BidiRuntime.decodeRemoteValue({ type: "number", value: "NaN" })
    Assert.isTrue(typeof nan === "number" && Number.isNaN(nan))

    const negZero = BidiRuntime.decodeRemoteValue({ type: "number", value: "-0" })
    Assert.isTrue(Object.is(negZero, -0))

    Assert.strictEquals(BidiRuntime.decodeRemoteValue({ type: "number", value: "Infinity" }), Infinity)
    Assert.strictEquals(BidiRuntime.decodeRemoteValue({ type: "number", value: "-Infinity" }), -Infinity)
  })
])
