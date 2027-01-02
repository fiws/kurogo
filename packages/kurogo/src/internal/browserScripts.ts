interface BrowserScriptExpressions {
  readonly DOM_WAIT_UNTIL_EXPR: string
  readonly LOCATOR_HELPER_EXPR: string
  readonly CLOCK_INSTALL_EXPR: string
  readonly CLOCK_INVOKE_EXPR: string
}

interface DevScriptLoaderModule {
  readonly loadKurogoBrowserScripts: () => Promise<BrowserScriptExpressions>
}

// Only executed when running directly from workspace TypeScript sources.
// `pnpm build` / `prepack` replaces `dist/internal/browserScripts.js` with
// static pre-bundled string constants (no top-level await, no bundler deps),
// and `packages/docs-site` replaces this module at bundle time via Vite plugin.
const loaderUrl = new URL("../../../tools/script-bundler/src/DevLoader.ts", import.meta.url).href
const scripts: BrowserScriptExpressions = await (
  import(/* @vite-ignore */ loaderUrl) as Promise<DevScriptLoaderModule>
).then((mod) => mod.loadKurogoBrowserScripts())

/** @internal */
export const DOM_WAIT_UNTIL_EXPR: string = scripts.DOM_WAIT_UNTIL_EXPR

/** @internal */
export const LOCATOR_HELPER_EXPR: string = scripts.LOCATOR_HELPER_EXPR

/** @internal */
export const CLOCK_INSTALL_EXPR: string = scripts.CLOCK_INSTALL_EXPR

/** @internal */
export const CLOCK_INVOKE_EXPR: string = scripts.CLOCK_INVOKE_EXPR
