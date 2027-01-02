# `@kurogo/script-bundler`

Private workspace tool that bundles browser-side TypeScript entrypoints with Rolldown into self-contained ES2022 IIFE expressions.

During workspace development, `packages/kurogo/src/internal/browserScripts.ts` loads bundled scripts on the fly (with an mtime/size-validated disk cache under `node_modules/.cache/kurogo/browser-scripts.json`) via `@kurogo/script-bundler/DevLoader`, and `packages/docs-site` bundles them via a Vite plugin. During `pnpm build` and `prepack`, `scriptgen --format esm` emits a static pre-bundled `packages/kurogo/dist/internal/browserScripts.js` with zero runtime bundler dependencies.

## CLI Usage

```bash
scriptgen \
  --tsconfig packages/kurogo/browser-scripts/tsconfig.json \
  --entry DOM_WAIT_UNTIL_EXPR=packages/kurogo/browser-scripts/entries/waitUntil.ts \
  --entry LOCATOR_HELPER_EXPR=packages/kurogo/browser-scripts/entries/locatorHelper.ts \
  --entry CLOCK_INSTALL_EXPR=packages/kurogo/browser-scripts/entries/clockInstall.ts \
  --entry CLOCK_INVOKE_EXPR=packages/kurogo/browser-scripts/entries/clockInvoke.ts \
  --format esm \
  --out packages/kurogo/dist/internal/browserScripts.js
```

Pass `--check` to verify that the generated file on disk matches the current bundle output without writing.
