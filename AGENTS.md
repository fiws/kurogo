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

## Verification

Before opening or updating a pull request, run the full verification suite locally to match `.github/workflows/ci.yml`:

```bash
pnpm lint
pnpm knip
pnpm check
pnpm docs:check
pnpm build
pnpm readme:check
pnpm codegen:check
pnpm test-types
pnpm docgen
pnpm docs:build
pnpm test --run
```

Run `pnpm docgen` before `pnpm docs:build` and `pnpm test --run` so generated API docs are present for the docs site build and tests.
