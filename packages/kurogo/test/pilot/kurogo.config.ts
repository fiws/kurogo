import { Runner } from "kurogo/testing"
import { chromiumSmokeSpec } from "./chromium-smoke.spec.ts"
import { runnerSelfSpec } from "./runner-self.spec.ts"
import { workbenchPilotSpec } from "./workbench-pilot.spec.ts"

export default Runner.defineConfig({
  plan: Runner.plan({
    specs: [runnerSelfSpec, workbenchPilotSpec, chromiumSmokeSpec],
    defaultTimeout: "30 seconds",
    defaultTeardownTimeout: "15 seconds"
  })
})
