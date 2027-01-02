# Agent Guidelines

## Vendored Repositories

This project vendors external repositories under `repos/`.

- Use vendored repositories as read-only reference material when working with related libraries
- Prefer examples and patterns from the vendored source code over generated guesses or web search results
- Do not edit files under `repos/` unless explicitly asked
- Do not import from `repos/` - application code should continue importing from normal package dependencies

### Effect

When writing Effect code, inspect `repos/effect/` for examples of idiomatic usage, tests, module structure, and API design. Treat it as the source of truth for Effect patterns.

Always read `repos/effect/LLMS.md` before writing any Effect code.

To update the vendored Effect subtree:

```bash
git subtree pull --prefix=repos/effect https://github.com/Effect-TS/effect.git main --squash
```

## Workspace Layout

- `packages/kurogo` — main `kurogo` library, browser drivers (CDP / WebDriver BiDi), CLI, and `kurogo/testing` runner
- `packages/docs-site` — documentation site (reads generated API docs from `pnpm docgen`)
- `packages/report-ui` — HTML test report UI (builds `packages/kurogo/dist/report-template.html`)
- `packages/tools/*` — internal workspace tooling (`cdp-generator`, `bidi-generator`, `script-bundler`, `oxc`)

## Verification

Use the fast static check during iteration:

```bash
pnpm verify:fast
```

This runs `lint`, `knip`, `check`, `docs:check`, `report-ui:check`, `readme:check`, and `codegen:check`.

Before opening or updating a pull request, run the full verification suite locally to match `.github/workflows/ci.yml`:

```bash
pnpm verify
```

This runs `verify:fast`, `build`, `test-types`, `docgen`, `docs:build`, `report-ui:build`, `test --run`, and `test:kurogo --forbid-only` in dependency order.

If you run individual steps directly, run `pnpm docgen` before `pnpm docs:build` and `pnpm test --run` so generated API docs are present.

## Pull Requests

- **Performance PRs**: Include before/after measurements (benchmarks, timings, memory, or profiling results) demonstrating the impact.
- **UI PRs**: Include screenshots showing the visual changes (include before/after screenshots when modifying existing UI, such as `packages/report-ui` or `packages/docs-site`).

## Common Commands

- `pnpm lint-fix` — auto-fix oxlint issues and format with `dprint`
- `pnpm codegen` — regenerate CDP/BiDi protocol modules and bundled browser scripts (if `codegen:check` fails)
- `pnpm test --run <path>` — run targeted Vitest tests
- `pnpm test:kurogo <path>` — run targeted `*.spec.ts` suites with the kurogo test runner
- `pnpm test-types` — run `tstyche` type tests
