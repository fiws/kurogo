import { assert, describe, it } from "@effect/vitest"
import * as BidiRuntime from "kurogo/internal/bidi/runtime"

describe("BidiRuntime.decodeRemoteValue", () => {
  it("decodes finite numbers", () => {
    assert.strictEqual(BidiRuntime.decodeRemoteValue({ type: "number", value: 0 }), 0)
    assert.isTrue(Object.is(BidiRuntime.decodeRemoteValue({ type: "number", value: 0 }), 0))
    assert.strictEqual(BidiRuntime.decodeRemoteValue({ type: "number", value: 42 }), 42)
    assert.strictEqual(BidiRuntime.decodeRemoteValue({ type: "number", value: -3.14 }), -3.14)
    assert.strictEqual(
      BidiRuntime.decodeRemoteValue({ type: "number", value: Number.MAX_SAFE_INTEGER }),
      Number.MAX_SAFE_INTEGER
    )
    assert.strictEqual(
      BidiRuntime.decodeRemoteValue({ type: "number", value: Number.MIN_VALUE }),
      Number.MIN_VALUE
    )
  })

  it("decodes SpecialNumber string values", () => {
    const nan = BidiRuntime.decodeRemoteValue({ type: "number", value: "NaN" })
    assert.isTrue(typeof nan === "number" && Number.isNaN(nan))

    const negZero = BidiRuntime.decodeRemoteValue({ type: "number", value: "-0" })
    assert.isTrue(Object.is(negZero, -0))

    assert.strictEqual(BidiRuntime.decodeRemoteValue({ type: "number", value: "Infinity" }), Infinity)
    assert.strictEqual(BidiRuntime.decodeRemoteValue({ type: "number", value: "-Infinity" }), -Infinity)
  })
})
