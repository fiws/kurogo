import { Runner } from "kurogo/testing"
import { specs } from "./specs.gen.ts"

export default Runner.defineConfig({
  plan: Runner.plan({
    specs,
    defaultTimeout: "30 seconds",
    defaultTeardownTimeout: "15 seconds"
  }),
  manifests: [
    {
      out: "specs.gen.ts",
      include: ["**/*.spec.ts"]
    }
  ]
})
