import { bundleKurogoRuntimeModule } from "@kurogo/script-bundler/DevLoader"
import * as path from "node:path"
import type { Plugin } from "vite"

export const browserScriptsPlugin = (repoRoot: string): Plugin => {
  const targetFile = path.resolve(repoRoot, "packages/kurogo/src/internal/browserScripts.ts")
  let watchedFiles = new Set<string>()

  return {
    name: "kurogo:browser-scripts",
    enforce: "pre",
    async load(id) {
      const cleanId = id.split("?")[0] ?? id
      if (path.resolve(cleanId) !== targetFile) return null
      const result = await bundleKurogoRuntimeModule(repoRoot)
      watchedFiles = new Set(result.watchFiles.map((file) => path.resolve(file)))
      for (const file of watchedFiles) {
        this.addWatchFile(file)
      }
      return {
        code: result.code,
        map: null
      }
    },
    handleHotUpdate(ctx) {
      if (!watchedFiles.has(path.resolve(ctx.file))) return
      const mods = ctx.server.moduleGraph.getModulesByFile(targetFile)
      if (!mods || mods.size === 0) return
      for (const mod of mods) {
        ctx.server.moduleGraph.invalidateModule(mod)
      }
      return [...mods, ...ctx.modules]
    }
  }
}
