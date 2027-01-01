# kurogo

## 0.4.2

### Patch Changes

- Add self-contained HTML test report viewer (`@kurogo/report-ui`), `HtmlReporter` in `kurogo/testing`, CLI `--html <path>` and `--reporter html` flags, `TestReporter.onArtifact` / `CapturedArtifact` with multi-worker IPC artifact forwarding, and `FixtureFailed` `tier`/`durationMs` telemetry. ([#37](https://github.com/fiws/kurogo/pull/37), [#56](https://github.com/fiws/kurogo/pull/56))
- Add `GithubActionsReporter` in `kurogo/testing` with repo-relative PR annotations, `GITHUB_STEP_SUMMARY` tables, `--reporter github` / `--report-url <url>` flags, automatic `GITHUB_ACTIONS=true` composition (opt-out via `KUROGO_GITHUB_ANNOTATIONS=0`), auto-detected CI metadata in `HtmlReporter`, and deep-linkable `#test=` / `#infra=` / `#overview` report hashes. ([#54](https://github.com/fiws/kurogo/pull/54))
- Facelift `TernReporter` with column-aligned suites, fixed-width status icons, 4-tile summary stats, clickable spec/test/Play-URL/failed-step links, compact glass hovercards, fixed TSP `kv` wire format, and cleaner `PlayStepFailure` headlines. ([#64](https://github.com/fiws/kurogo/pull/64))
- Add `Spec.priority(weight)` and `priority` scheduling options on `TestOptions` / `SuiteOptions`, optimize multi-worker CLI startup (fast-path worker boot, overlapped worker prestart, V8 compile cache before imports), and fix a Chromium download close hang. ([#57](https://github.com/fiws/kurogo/pull/57))
- Emit provided `services` on `FixtureBuilt` events so reporters display service tags for unlabeled inline fixtures. ([#61](https://github.com/fiws/kurogo/pull/61))
- Index event subscriber and pending command tables in `CdpClient` and `BidiClient` to avoid linear scans on dispatch and session detach. ([#60](https://github.com/fiws/kurogo/pull/60))
- Short-circuit and cap best-effort browser teardown RPCs to finite `forceKillAfter` budgets across `Chromium`, `BloodBrowser`, `Firefox`, and `TinyBrowser` so frozen browsers do not stack per-page/context timeouts before `SIGKILL`. ([#62](https://github.com/fiws/kurogo/pull/62))
- Compute suite duration from merged `TestStarted` → `TestFinished` wall-clock intervals instead of summing concurrent test durations in `terminalReporter` and `TernReporter`. ([#63](https://github.com/fiws/kurogo/pull/63))
- Replace inline browser JS strings (`clock`, `locator`, `waitUntil`) with Rolldown-bundled TypeScript modules. ([#52](https://github.com/fiws/kurogo/pull/52))

**Full Changelog**: https://github.com/fiws/kurogo/compare/v0.4.1...v0.4.2

## 0.4.1

### Patch Changes

- Bound browser teardown RPCs and escalate stuck processes with a configurable `forceKillAfter` option on `BloodBrowser`, `Chromium`, `Firefox`, and `TinyBrowser` `LaunchOptions` (defaults to `"2 seconds"`, pass `Duration.infinity` to disable `SIGKILL` escalation). ([#46](https://github.com/fiws/kurogo/pull/46))
- Wait for element stability before pointer actions (`click`, `dblclick`, and related pointer interactions). ([#44](https://github.com/fiws/kurogo/pull/44))
- Resolve innermost `Locator.text` matches across `display:contents` wrappers. ([#45](https://github.com/fiws/kurogo/pull/45))
- Fall back to `document.readyState` in CDP `setContent` when no lifecycle events fire. ([#50](https://github.com/fiws/kurogo/pull/50))
- Update dev dependencies (`devtools-protocol`, `effect`, `blood-browser`, `tinybrowser`, `typescript`, etc.) and regenerate CDP/WebDriver BiDi protocol bindings. ([#50](https://github.com/fiws/kurogo/pull/50))
- Fix inaccurate `@since` JSDoc versions across `BloodBrowser`, `kurogo/browsers`, and `v0.2.0` exports. ([#53](https://github.com/fiws/kurogo/pull/53))

**Full Changelog**: https://github.com/fiws/kurogo/compare/v0.4.0...v0.4.1

## 0.4.0

### Minor Changes

- Add Effect-native test runner subpath (`kurogo/testing`) with `Spec`, `Fixture`, `Runner`, `AppServer`, `PlayFixture`, `Reporter`, `TernReporter`, and `kurogo` CLI (`init`, `test`). ([#31](https://github.com/fiws/kurogo/pull/31))
- Add `BloodBrowser` support under `kurogo/browsers`. ([#32](https://github.com/fiws/kurogo/pull/32))
- Include current page URL (`Option<string>`) in `Play` failure transcripts (`PlayError` and `FailureContext`). ([#34](https://github.com/fiws/kurogo/pull/34))
- Enrich launch error diagnostics and add Chromium `sandbox` option. ([#25](https://github.com/fiws/kurogo/pull/25))

### Patch Changes

- Update generated CDP and WebDriver BiDi protocol bindings. ([#33](https://github.com/fiws/kurogo/pull/33))
- Remove unreachable fallback return in BiDi number decoder. ([#21](https://github.com/fiws/kurogo/pull/21))
- Inline `withScopedResource` into `withScopedRegistration`. ([#20](https://github.com/fiws/kurogo/pull/20))
- Migrate global regex `replace` calls to `String.prototype.replaceAll`. ([#22](https://github.com/fiws/kurogo/pull/22))

**Full Changelog**: https://github.com/fiws/kurogo/compare/v0.3.0...v0.4.0

## 0.3.0

### Minor Changes

- Move `Chromium`, `Firefox`, and `TinyBrowser` to the `kurogo/browsers` subpath. ([#10](https://github.com/fiws/kurogo/pull/10))

**Full Changelog**: https://github.com/fiws/kurogo/compare/v0.2.0...v0.3.0

## 0.2.0

### Minor Changes

- Replace service accessors with handle-based methods across `Browser`, `BrowserContext`, `BrowserPool`, `Page`, `Frame`, `Locator`, `BrowserClock`, `Keyboard`, `Mouse`, `Dialog`, `Download`, `FileChooser`, and `Intercept`. ([#7](https://github.com/fiws/kurogo/pull/7))

**Full Changelog**: https://github.com/fiws/kurogo/commits/v0.2.0
