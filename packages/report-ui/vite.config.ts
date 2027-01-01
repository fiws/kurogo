import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig, type Plugin } from "vite"

const reportUiDir = path.dirname(fileURLToPath(import.meta.url))
const kurogoTemplatePath = path.resolve(reportUiDir, "../kurogo/dist/report-template.html")
const distIndexPath = path.resolve(reportUiDir, "dist/index.html")
const faviconPath = path.resolve(reportUiDir, "public/favicon.svg")

const singleFileReportPlugin = (): Plugin => ({
  name: "kurogo-single-file-report",
  apply: "build",
  enforce: "post",
  generateBundle(_outputOptions, bundle) {
    const htmlEntry = bundle["index.html"]
    if (htmlEntry === undefined || htmlEntry.type !== "asset") {
      throw new Error("Expected Vite build to emit index.html asset")
    }
    let html = typeof htmlEntry.source === "string"
      ? htmlEntry.source
      : Buffer.from(htmlEntry.source).toString("utf8")

    const jsFiles: Array<string> = []
    const cssFiles: Array<string> = []

    for (const [fileName, output] of Object.entries(bundle)) {
      if (output.type === "chunk" && output.isEntry && fileName.endsWith(".js")) {
        jsFiles.push(fileName)
      } else if (output.type === "asset" && fileName.endsWith(".css")) {
        cssFiles.push(fileName)
      }
    }

    for (const cssFile of cssFiles) {
      const asset = bundle[cssFile]
      if (asset === undefined || asset.type !== "asset") continue
      const css = typeof asset.source === "string"
        ? asset.source
        : Buffer.from(asset.source).toString("utf8")
      const escapedPath = cssFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const linkRe = new RegExp(`<link\\b[^>]*href=["'](?:\\./|/)?${escapedPath}["'][^>]*>`, "i")
      const safeCss = css.replace(/<\/style/gi, "<\\/style")
      if (linkRe.test(html)) {
        html = html.replace(linkRe, () => `<style>${safeCss}</style>`)
      } else {
        html = html.replace("</head>", () => `  <style>${safeCss}</style>\n  </head>`)
      }
      delete bundle[cssFile]
    }

    for (const jsFile of jsFiles) {
      const chunk = bundle[jsFile]
      if (chunk === undefined || chunk.type !== "chunk") continue
      const escapedPath = jsFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const scriptRe = new RegExp(
        `<script\\b[^>]*src=["'](?:\\./|/)?${escapedPath}["'][^>]*>\\s*</script>`,
        "i"
      )
      const safeJs = chunk.code
        .replace(/<\/script/gi, "<\\/script")
        .replace(/<!--/g, "<\\!--")
      if (scriptRe.test(html)) {
        html = html.replace(scriptRe, () => `<script type="module">${safeJs}</script>`)
      } else {
        html = html.replace("</body>", () => `  <script type="module">${safeJs}</script>\n  </body>`)
      }
      delete bundle[jsFile]
    }

    html = html.replace(/<link\b[^>]*rel=["']modulepreload["'][^>]*>\s*/gi, "")

    if (fs.existsSync(faviconPath)) {
      const svgBase64 = fs.readFileSync(faviconPath).toString("base64")
      html = html.replace(
        /<link\b[^>]*rel=["']icon["'][^>]*>/i,
        () => `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${svgBase64}" />`
      )
    }

    if (!html.includes("<!-- kurogo-report-data -->")) {
      throw new Error("Expected <!-- kurogo-report-data --> marker in built report-ui index.html")
    }

    const remainingFiles = Object.keys(bundle).filter((name) => name !== "index.html")
    if (remainingFiles.length > 0) {
      throw new Error(
        `Single-file report-ui build left un-inlined assets in bundle: ${remainingFiles.join(", ")}`
      )
    }

    htmlEntry.source = html
  },
  closeBundle() {
    if (!fs.existsSync(distIndexPath)) return
    fs.mkdirSync(path.dirname(kurogoTemplatePath), { recursive: true })
    fs.copyFileSync(distIndexPath, kurogoTemplatePath)
  }
})

export default defineConfig({
  base: "./",
  build: {
    target: "es2022",
    cssCodeSplit: false,
    assetsInlineLimit: 100_000,
    chunkSizeWarningLimit: 1000,
    rolldownOptions: {
      output: {
        codeSplitting: false
      }
    }
  },
  plugins: [singleFileReportPlugin()]
})
