# `@kurogo/script-bundler`

Private workspace tool that bundles browser-side TypeScript entrypoints with Rolldown into self-contained ES2022 IIFE expressions exported from a generated TypeScript module.

## CLI Usage

```bash
scriptgen \
  --tsconfig packages/kurogo/browser-scripts/tsconfig.json \
  --entry DOM_WAIT_UNTIL_EXPR=packages/kurogo/browser-scripts/entries/waitUntil.ts \
  --entry LOCATOR_HELPER_EXPR=packages/kurogo/browser-scripts/entries/locatorHelper.ts \
  --entry CLOCK_INSTALL_EXPR=packages/kurogo/browser-scripts/entries/clockInstall.ts \
  --entry CLOCK_INVOKE_EXPR=packages/kurogo/browser-scripts/entries/clockInvoke.ts \
  --out packages/kurogo/src/internal/generated/browserScripts.ts
```

Pass `--check` to verify that the generated file on disk matches the current bundle output without writing.
