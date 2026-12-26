# CI & Troubleshooting

Running headless browsers in Docker containers, GitHub Actions, and minimal Linux VMs introduces sandbox, shared-library, and timeout differences compared to local development. This guide covers recommended CI configurations, container setup, and fixes for common launch and runtime errors.

## Linux container sandbox flags

Many Linux containers run as `root` or without unprivileged user namespaces enabled, which prevents browser renderer sandboxes from starting.

### TinyBrowser

Pass `sandbox: false` to `TinyBrowser.layerLaunch`, `TinyBrowser.layerPool`, or `TinyBrowser.launch`. Kurogo appends `--no-sandbox` to `tinybrowser daemon serve`:

```ts
import { NodeServices } from "@effect/platform-node"
import { Layer } from "effect"
import * as Socket from "effect/socket/Socket"
import { TinyBrowser } from "kurogo/browsers"

const poolLayer = TinyBrowser.layerPool({
  sandbox: !process.env.CI
}).pipe(
  Layer.provide(NodeServices.layer),
  Layer.provide(Socket.layerWebSocketConstructorGlobal)
)
```

### Chromium

Pass `sandbox: false` to `Chromium.layerLaunch`, `Chromium.layerPool`, `Chromium.launch`, or `Chromium.launchCdp`. Kurogo appends `--no-sandbox` and already passes `--disable-dev-shm-usage` by default so small Docker `/dev/shm` mounts do not crash renderer processes:

```ts
import { NodeServices } from "@effect/platform-node"
import { Layer } from "effect"
import { Chromium } from "kurogo/browsers"

const poolLayer = Chromium.layerPool({
  sandbox: !process.env.CI
}).pipe(Layer.provide(NodeServices.layer))
```

Only disable the sandbox when running against trusted test pages or inside an isolated CI container. If you run untrusted third-party sites in Docker, prefer enabling user namespaces or a custom seccomp profile instead of `--no-sandbox`.

## GitHub Actions CI

GitHub's `ubuntu-latest` runners preinstall Google Chrome and Firefox, so Chromium and Firefox tests work out of the box once you pass the appropriate container flags and timeouts.

```yaml
name: Browser Tests

on:
  pull_request:
  push:
    branches: [main]

jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm

      - run: pnpm install --frozen-lockfile

      - name: Run browser tests
        env:
          CI: "true"
        run: pnpm test --run
```

### Vitest layer configuration for CI

When using `@effect/vitest`'s `layer(...)` with `BrowserPool`:

- Always pass `excludeTestServices: true` (or use `it.live`) so polling, action timeouts, and pool idle timers use the live Effect clock instead of Vitest's `TestClock`.
- Pass `timeout: "30 seconds"` (or higher) on `layer(...)` so cold-starting a browser binary on a loaded CI runner does not exceed Vitest's default hook timeout.
- Tune `max` and `maxPagesPerBrowser` on `layerPool(...)` to match your runner's CPU and memory limits.

```ts
import { NodeServices } from "@effect/platform-node"
import { layer } from "@effect/vitest"
import { Layer } from "effect"
import { Chromium } from "kurogo/browsers"

const poolLayer = Chromium.layerPool({
  sandbox: !process.env.CI,
  max: 2,
  maxPagesPerBrowser: 4
}).pipe(Layer.provide(NodeServices.layer))

layer(poolLayer, {
  excludeTestServices: true,
  concurrent: true,
  timeout: "30 seconds"
})("e2e", (it) => {
  // tests...
})
```

### `kurogo/testing` configuration for CI

When running a `kurogo/testing` manifest in CI:

- Pass container sandbox flags to `PlayHarness.chromium({ args: process.env.CI ? ["--no-sandbox"] : [] })` or `PlayHarness.tinyBrowser({ sandbox: !process.env.CI })`.
- Pass `--forbid-only` so accidental `Spec.only` calls fail fast before any browser launches, `--json` for machine-readable `RunReport` output, and `--artifacts-dir` to persist failure screenshots, DOM snapshots, transcripts, and server logs.

```sh
CI=true node test/runner.ts --forbid-only --artifacts-dir .test-artifacts --json
```

See the [Test Runner guide](/test-runner) for full manifest, profile, and CLI details.

## Docker and Linux shared libraries

Minimal base images such as `node:22-slim` or `debian:bookworm-slim` do not include the native libraries required by Chromium, Firefox, or TinyBrowser.

### Debian / Ubuntu Dockerfile

```dockerfile
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libglib2.0-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    xdg-utils \
  && rm -rf /var/lib/apt/lists/*

ENV CHROMIUM_PATH=/usr/bin/chromium
ENV CI=true

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY . .

CMD ["pnpm", "test", "--run"]
```

On Ubuntu 24.04 (Noble) and Debian Trixie or newer, replace `libasound2` with `libasound2t64`.

### Alpine Linux

Chromium can be installed from Alpine's community repository alongside FreeType and HarfBuzz fonts:

```dockerfile
FROM node:22-alpine

RUN apk add --no-cache \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont

ENV CHROMIUM_PATH=/usr/bin/chromium-browser
ENV CI=true
```

## Executable discovery and environment variables

Kurogo discovers browser executables automatically from `PATH`, standard OS install paths, and local `node_modules` binaries (for Blood Browser and TinyBrowser). If your container or CI image installs a browser in a non-standard location, pass `executablePath` in launch options or set one of the supported environment variables:

| Browser       | Environment variables                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------- |
| Blood Browser | `BLOOD_BROWSER_PATH`, `BLOOD_BROWSER_BINARY`, `BLOOD_BROWSER_BIN`, `BLOOD_BROWSER_INSTALL_DIR` |
| Chromium      | `CHROME_PATH`, `CHROMIUM_PATH`, `GOOGLE_CHROME_BIN`                                            |
| Firefox       | `FIREFOX_PATH`, `FIREFOX_BIN`                                                                  |
| TinyBrowser   | `TINYBROWSER_PATH`, `TINYBROWSER_BINARY`, `TINYBROWSER_BIN`, `TINYBROWSER_INSTALL_DIR`         |

Blood Browser does not require `--no-sandbox`, extra Linux capabilities, or a larger `/dev/shm` in containers; it runs as an unprivileged user on Linux x86-64 (AVX2, glibc 2.28+), Linux Arm64, and Apple silicon macOS.

## Common launch and runtime errors

### Sandbox initialization crash (`No usable sandbox!` / `renderer Landlock sandbox not enforced`)

**Cause**: The container kernel blocks user namespaces or Landlock (for example TinyBrowser's `renderer Landlock sandbox not enforced by host kernel`), or the process runs as `root` without `--no-sandbox`.

**Fix**: Pass `sandbox: false` for `TinyBrowser` (`TinyBrowser.layerLaunch({ sandbox: false })` / `TinyBrowser.layerPool({ sandbox: false })`) or `Chromium` (`Chromium.layerLaunch({ sandbox: false })` / `Chromium.layerPool({ sandbox: false })`).

### Missing shared libraries (`error while loading shared libraries: libnss3.so` or `libgbm.so.1`)

**Cause**: The Linux container image is missing native OS libraries required by the browser binary.

**Fix**: Install the shared library packages listed in the [Docker and Linux shared libraries](#docker-and-linux-shared-libraries) section, or run `ldd /path/to/browser | grep "not found"` inside the container to identify any remaining missing dependencies.

### Executable not found (`LaunchError`)

**Cause**: No matching browser binary was found in `PATH` or standard OS install directories.

**Fix**: Install Blood Browser, Chromium, Firefox, or TinyBrowser in the image, pass `executablePath` explicitly in launch options, or export `BLOOD_BROWSER_PATH` / `CHROME_PATH` / `CHROMIUM_PATH` / `FIREFOX_PATH` / `TINYBROWSER_PATH`.

### Tests hang indefinitely in `@effect/vitest`

**Cause**: `@effect/vitest`'s `it.effect` and `layer(...)` provide Effect's `TestClock` by default. Real browser polling, timeouts, and pool idle timers wait on the clock and never advance under `TestClock`.

**Fix**: Pass `{ excludeTestServices: true }` to `layer(poolLayer, { excludeTestServices: true })` or use `it.live(...)`.

### Browser launch times out in CI

**Cause**: Cold-starting a browser on a shared CI runner can exceed Vitest's default hook timeout or the launcher's default `launchTimeout` (`"15 seconds"` for Firefox and TinyBrowser).

**Fix**: Increase `timeout` on `layer(...)` (for example `timeout: "30 seconds"`) and, for Firefox or TinyBrowser, pass `launchTimeout: "30 seconds"` in launch options.
