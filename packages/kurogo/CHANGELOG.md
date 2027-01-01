# kurogo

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
