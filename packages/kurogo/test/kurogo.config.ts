import { Runner } from "kurogo/testing"
import { specs } from "./specs.gen.ts"

export default Runner.defineConfig({
  plan: Runner.plan({
    specs,
    defaultTimeout: "15 seconds",
    defaultTeardownTimeout: "10 seconds"
  }),
  manifests: [
    {
      out: "specs.gen.ts",
      include: ["**/*.spec.ts"],
      exclude: ["pilot/**"]
    }
  ]
})
