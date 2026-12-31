import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { Runner, TernReporter } from "kurogo/testing"
import { runnerSelfSpec } from "./runner-self.spec.ts"
import { workbenchPilotSpec } from "./workbench-pilot.spec.ts"

export const pilotPlan = Runner.plan({
  specs: [runnerSelfSpec, workbenchPilotSpec],
  defaultTimeout: "15 seconds",
  defaultTeardownTimeout: "10 seconds"
})

const isDirectEntry = process.argv[1]?.endsWith("runner.ts") === true

if (isDirectEntry) {
  const cli = Runner.parseArgs(process.argv.slice(2))
  NodeRuntime.runMain(
    Runner.runCli(pilotPlan, cli.json ? undefined : { reporter: TernReporter.auto() }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.asVoid
    )
  )
}
