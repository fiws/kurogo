import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { Reporter, Runner } from "kurogo/testing"
import { pilotPlan } from "./pilot/runner.ts"

describe("kurogo/testing pilot manifest", () => {
  it.live(
    "passes all dogfooded runner kernel, ServerHarness, Play, and Workbench pilot specs",
    () =>
      Effect.gen(function*() {
        const report = yield* Runner.run(pilotPlan).pipe(
          Effect.provide(Reporter.silent),
          Effect.provide(NodeServices.layer)
        )
        const failures = report.results
          .filter((r) => r.status !== "passed")
          .map((r) => `${r.path.join(" > ")}: ${r.failure?.message ?? r.status}`)
        assert.deepStrictEqual(failures, [])
        assert.strictEqual(report.failed, 0)
        assert.strictEqual(report.blocked, 0)
        assert.strictEqual(report.skipped, 0)
        assert.strictEqual(report.preRunFailures.length, 0)
        assert.strictEqual(report.teardownFailures.length, 0)
        assert.strictEqual(report.passed, report.total)
        assert.strictEqual(report.total, 65)
      }),
    30_000
  )
})
