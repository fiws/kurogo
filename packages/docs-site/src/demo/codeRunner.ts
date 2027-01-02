import type { TinyBrowser as WasmTinyBrowser } from "@tinybrowser/wasm"
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as BidiBrowsingContext from "kurogo/bidi-protocol/BrowsingContext"
import * as BidiEmulation from "kurogo/bidi-protocol/Emulation"
import * as BidiInput from "kurogo/bidi-protocol/Input"
import * as BidiNetwork from "kurogo/bidi-protocol/Network"
import * as BidiScript from "kurogo/bidi-protocol/Script"
import * as BidiSession from "kurogo/bidi-protocol/Session"
import * as BidiStorage from "kurogo/bidi-protocol/Storage"
import * as Browser from "kurogo/Browser"
import * as BrowserContext from "kurogo/BrowserContext"
import * as BrowserError from "kurogo/BrowserError"
import * as TinyBrowser from "kurogo/browsers/TinyBrowser"
import * as Dialog from "kurogo/Dialog"
import * as Frame from "kurogo/Frame"
import * as Intercept from "kurogo/Intercept"
import * as Locator from "kurogo/Locator"
import * as Page from "kurogo/Page"
import * as Dialogs from "kurogo/testing/Dialogs"
import * as Expect from "kurogo/testing/Expect"
import * as Network from "kurogo/testing/Network"
import * as Play from "kurogo/testing/Play"
import {
  createBrowserTinyBrowserInstance,
  DEMO_VIEWPORT,
  type DemoEvent,
  makeTinyBrowserWasmLayer,
  type StepLogEntry,
  uint8ArrayToPngDataUrl
} from "./tinyBrowserRuntime.ts"

const BidiProtocol = {
  Session: BidiSession,
  BrowsingContext: BidiBrowsingContext,
  Script: BidiScript,
  Network: BidiNetwork,
  Storage: BidiStorage,
  Emulation: BidiEmulation,
  Input: BidiInput
} as const

const formatValue = (value: unknown): string => {
  if (typeof value === "string") return value
  if (value instanceof RegExp) return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

const PLAYGROUND_SOURCE_URL = "kurogo-playground.ts"

const extractPlaygroundLine = (stack: string | undefined): number | null => {
  if (!stack) return null
  const match = /kurogo-playground\.ts:(\d+):\d+/.exec(stack)
  return match ? Number(match[1]) : null
}

export const preparePlaygroundSource = (source: string): string =>
  source
    .replaceAll(
      /^[ \t]*import\s+[\s\S]*?from\s+["'][^"']+["'][ \t]*;?[ \t]*$/gm,
      (match) => match.replaceAll(/[^\n]/g, "")
    )
    .replaceAll(/^[ \t]*export[ \t]+(?=(?:const|let|var|function)\b)/gm, "")
    .replaceAll(/[ \t]+as[ \t]+const\b/g, "")

const formatRunError = (error: unknown): { readonly title: string; readonly detail: string } => {
  if (Play.isPlayError(error)) {
    const causeMsg = error.cause instanceof Error ? error.cause.message : String(error.cause)
    return { title: `PlayError at step #${error.stepIndex} (${error.stepLabel})`, detail: causeMsg }
  }
  if (BrowserError.isBrowserError(error)) {
    return { title: `BrowserError (${error.reason._tag})`, detail: error.reason.message }
  }
  if (error instanceof Error) {
    return { title: error.name || "Error", detail: error.message }
  }
  return { title: "Error", detail: String(error) }
}

const formatArg = (value: unknown): string => {
  if (Locator.isLocator(value)) return value.selector
  if (Page.isPage(value) || Frame.isFrame(value)) return ""
  if (value instanceof RegExp) return String(value)
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>
    if (typeof rec.method === "string") return rec.method
    if (typeof rec.name === "string") return rec.name
  }
  return ""
}

interface RunPlaygroundOptions {
  readonly code: string
  readonly baseUrl: string
  readonly initialUrl: string
  readonly getTheme?: () => "light" | "dark"
  readonly wasmBrowser?: WasmTinyBrowser
  readonly captureScreenshots?: boolean
  readonly waitForStepGate: (label: string, line: number | null) => Effect.Effect<void>
  readonly onEvent: (event: DemoEvent) => void
}

interface RunPlaygroundResult {
  readonly ok: boolean
  readonly errorTitle: string | null
  readonly errorDetail: string | null
}

type AnyEffectFn = (...args: ReadonlyArray<any>) => Effect.Effect<any, any, any>

const CLICK_ACTIONS = new Set(["click", "dblclick", "hover", "check", "uncheck"])
const ELEMENT_ACTIONS = new Set([
  "click",
  "dblclick",
  "hover",
  "fill",
  "clear",
  "press",
  "pressSequentially",
  "check",
  "uncheck",
  "selectOption"
])
const PLAY_ACTIONS = ["click", "fill", "press", "check", "uncheck"]
const EXPECT_METHODS = [
  "text",
  "textContent",
  "visible",
  "hidden",
  "attached",
  "detached",
  "count",
  "disabled",
  "enabled",
  "editable",
  "checked",
  "value",
  "attribute",
  "attributes",
  "css",
  "inViewport",
  "title",
  "url",
  "poll"
]

export const runPlaygroundProgram = Effect.fnUntraced(function*(
  options: RunPlaygroundOptions
): Effect.fn.Return<RunPlaygroundResult> {
  const { code, onEvent, waitForStepGate } = options
  const shouldScreenshot = options.captureScreenshots ?? true
  const totalLines = code.split("\n").length
  let lineOffset: number | null = null
  let stepId = 0
  let activeRawPage: Page.Page | null = null
  const rawPageByHandle = new WeakMap<Page.Page, Page.Page>()

  const unwrapPage = (page: Page.Page): Page.Page => rawPageByHandle.get(page) ?? page

  const captureCallerLine = (): number | null => {
    if (lineOffset === null) return null
    const raw = extractPlaygroundLine(new Error().stack)
    if (raw === null) return null
    const line = raw - lineOffset
    return line >= 1 && line <= totalLines ? line : null
  }

  const captureFrame: Effect.Effect<void> = shouldScreenshot
    ? Effect.suspend(() =>
      activeRawPage
        ? activeRawPage.screenshot().pipe(
          Effect.tap((png) => Effect.sync(() => onEvent({ _tag: "Screenshot", dataUrl: uint8ArrayToPngDataUrl(png) }))),
          Effect.ignore
        )
        : Effect.void
    )
    : Effect.void

  const highlightLocator = (
    frame: Frame.FrameOps,
    locator: Locator.Locator,
    label: string,
    kind: "action" | "assert",
    withClick: boolean
  ): Effect.Effect<void> =>
    frame.boundingBox(locator).pipe(
      Effect.tap((maybeBox) =>
        Effect.sync(() => {
          if (Option.isNone(maybeBox)) return
          const b = maybeBox.value
          onEvent({
            _tag: "Highlight",
            highlight: {
              rects: [{ x: b.x, y: b.y, width: b.width, height: b.height }],
              label,
              kind,
              clickPoint: withClick ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : null
            }
          })
        })
      ),
      Effect.ignore
    )

  const trackStep = <A, E, R>(
    kind: StepLogEntry["kind"],
    label: string,
    effect: Effect.Effect<A, E, R>,
    screenshotAfter = false,
    gate = true,
    line: number | null = null
  ): Effect.Effect<A, E, R> =>
    Effect.gen(function*() {
      if (gate) yield* waitForStepGate(label, line)
      const id = ++stepId
      const startedAt = performance.now()
      onEvent({
        _tag: "StepStarted",
        entry: { id, kind, label, detail: null, status: "running", durationMs: null, line }
      })
      const exit = yield* Effect.exit(effect)
      const durationMs = Math.max(1, Math.round(performance.now() - startedAt))
      if (exit._tag === "Success") {
        onEvent({ _tag: "StepFinished", id, status: "passed", durationMs })
        if (screenshotAfter) yield* captureFrame
        return exit.value
      }
      const firstFailure = exit.cause.reasons.find((r) => r._tag === "Fail" || r._tag === "Die")
      const detail = Cause.hasInterruptsOnly(exit.cause)
        ? "Interrupted"
        : firstFailure
        ? formatRunError(firstFailure._tag === "Fail" ? firstFailure.error : firstFailure.defect).detail
        : "Execution failed"
      onEvent({ _tag: "StepFinished", id, status: "failed", durationMs, detail })
      return yield* Effect.failCause(exit.cause)
    })

  const instrumentPage = (rawPage: Page.Page): Page.Page => {
    const proxied = new Proxy(rawPage, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && ELEMENT_ACTIONS.has(prop)) {
          const fn = Reflect.get(target, prop, target) as AnyEffectFn
          return (...args: ReadonlyArray<unknown>) => {
            const line = captureCallerLine()
            const loc = args[0]
            const summary = args.slice(0, 2).map(formatArg).filter(Boolean).join(", ")
            const label = `page.${prop}(${summary})`
            const effect = Locator.isLocator(loc)
              ? Effect.andThen(
                highlightLocator(target, loc, label, "action", CLICK_ACTIONS.has(prop)),
                fn.call(target, ...args)
              )
              : fn.call(target, ...args)
            return trackStep("action", label, effect, true, true, line)
          }
        }
        if (prop === "goto" || prop === "setContent" || prop === "reload") {
          const fn = Reflect.get(target, prop, target) as AnyEffectFn
          return (...args: ReadonlyArray<unknown>) => {
            const line = captureCallerLine()
            const summary = args.slice(0, 1).map(formatArg).filter(Boolean).join(", ")
            const label = `page.${prop}(${summary})`
            return trackStep("action", label, fn.call(target, ...args), true, true, line)
          }
        }
        if (prop === "evaluate") {
          return (...args: ReadonlyArray<unknown>) => {
            const line = captureCallerLine()
            const label = Locator.isLocator(args[0])
              ? typeof args[1] === "function"
                ? `page.evaluate(${args[0].selector}, fn)`
                : `page.evaluate(${args[0].selector}, Schema, fn)`
              : typeof args[0] === "function"
              ? "page.evaluate(fn)"
              : "page.evaluate(Schema, fn)"
            return trackStep("eval", label, (target.evaluate as AnyEffectFn)(...args), false, true, line)
          }
        }
        if (prop === "evaluateAll") {
          return (...args: ReadonlyArray<unknown>) => {
            const line = captureCallerLine()
            const selector = Locator.isLocator(args[0]) ? args[0].selector : formatArg(args[0])
            const label = typeof args[1] === "function"
              ? `page.evaluateAll(${selector}, fn)`
              : `page.evaluateAll(${selector}, Schema, fn)`
            return trackStep("eval", label, (target.evaluateAll as AnyEffectFn)(...args), false, true, line)
          }
        }
        if (prop === "addRoute") {
          return (...args: ReadonlyArray<unknown>) => {
            const line = captureCallerLine()
            return trackStep(
              "network",
              "page.addRoute(...)",
              (target.addRoute as AnyEffectFn)(...args),
              false,
              true,
              line
            )
          }
        }
        if (prop === "onDialog") {
          return (...args: ReadonlyArray<unknown>) => {
            const line = captureCallerLine()
            return trackStep(
              "dialog",
              "page.onDialog(...)",
              (target.onDialog as AnyEffectFn)(...args),
              false,
              false,
              line
            )
          }
        }
        return Reflect.get(target, prop, receiver)
      }
    })
    rawPageByHandle.set(proxied, rawPage)
    return proxied
  }

  const wrapExpect = (): typeof Expect => {
    const out: Record<string, unknown> = { ...Expect }
    const instrumentAssertion = (
      name: string,
      target: unknown,
      restArgs: ReadonlyArray<unknown>,
      effect: Effect.Effect<any, any, any>,
      line: number | null
    ) => {
      const locatorArg = Locator.isLocator(restArgs[0]) ? restArgs[0] : null
      const summary = [target, ...restArgs.slice(0, locatorArg ? 2 : 1)].map(formatArg).filter(Boolean).join(", ")
      const label = `Expect.${name}(${summary})`
      const withHighlight = (Page.isPage(target) || Frame.isFrame(target)) && locatorArg !== null
        ? Effect.andThen(highlightLocator(target, locatorArg, label, "assert", false), effect)
        : effect
      return trackStep("assert", label, withHighlight, true, true, line)
    }

    for (const name of EXPECT_METHODS) {
      const fn = (Expect as Record<string, unknown>)[name]
      if (typeof fn !== "function") continue
      out[name] = (...args: ReadonlyArray<unknown>) => {
        const line = captureCallerLine()
        const result = (fn as (...a: ReadonlyArray<unknown>) => unknown)(...args)
        if (Effect.isEffect(result)) {
          return instrumentAssertion(name, args[0], args.slice(1), result, line)
        }
        if (typeof result === "function") {
          return (target: unknown) => {
            const innerLine = captureCallerLine() ?? line
            const eff = (result as (t: unknown) => unknown)(target)
            return Effect.isEffect(eff) ? instrumentAssertion(name, target, args, eff, innerLine) : eff
          }
        }
        return result
      }
    }
    return out as typeof Expect
  }

  const wrapPlayCursor = (rawPage: Page.Page, cursor: Play.Play): Play.Play => {
    const highlightPlayTarget = (
      target: Locator.Locator,
      label: string,
      kind: "action" | "assert",
      withClick: boolean
    ) => highlightLocator(rawPage, target, label, kind, withClick)

    const wrappedExpect = Object.assign(
      (target: Locator.Locator) => {
        const base = cursor.expect(target)
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(base)) {
          out[k] = typeof v === "function"
            ? (...args: ReadonlyArray<unknown>) => {
              const line = captureCallerLine()
              const summary = args.slice(0, 1).map(formatArg).filter(Boolean).join(", ")
              const label = `play.expect(${target.selector}).${k}(${summary})`
              return trackStep(
                "assert",
                label,
                Effect.andThen(highlightPlayTarget(target, label, "assert", false), (v as AnyEffectFn)(...args)),
                true,
                true,
                line
              )
            }
            : v
        }
        return out
      },
      cursor.expect
    )

    const wrappedActions: Record<string, unknown> = { ...cursor }
    for (const name of PLAY_ACTIONS) {
      const fn = (cursor as unknown as Record<string, unknown>)[name] as AnyEffectFn | undefined
      if (typeof fn !== "function") continue
      wrappedActions[name] = (...args: ReadonlyArray<unknown>) => {
        const line = captureCallerLine()
        const target = args[0]
        const summary = args.slice(0, 2).map(formatArg).filter(Boolean).join(", ")
        const label = `play.${name}(${summary})`
        const effect = Locator.isLocator(target)
          ? Effect.andThen(highlightPlayTarget(target, label, "action", CLICK_ACTIONS.has(name)), fn(...args))
          : fn(...args)
        return trackStep("action", label, effect, true, true, line)
      }
    }

    return {
      ...wrappedActions,
      expect: wrappedExpect as unknown as Play.Play["expect"],
      network: {
        ...cursor.network,
        expectExact: ((target: unknown, opts?: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "network",
            `play.network.expectExact(${formatArg(target)})`,
            (cursor.network.expectExact as AnyEffectFn)(target, opts),
            false,
            true,
            line
          )
        }) as Play.Play["network"]["expectExact"],
        fulfillJson: ((target: unknown, body: unknown, opts?: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "network",
            `play.network.fulfillJson(${formatArg(target) || "req"}, ${JSON.stringify(body)})`,
            (cursor.network.fulfillJson as AnyEffectFn)(target, body, opts),
            true,
            true,
            line
          )
        }) as Play.Play["network"]["fulfillJson"],
        resolve: ((target: unknown, action: unknown, opts?: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "network",
            `play.network.resolve(${formatArg(target) || "req"})`,
            (cursor.network.resolve as AnyEffectFn)(target, action, opts),
            true,
            true,
            line
          )
        }) as Play.Play["network"]["resolve"]
      },
      dialogs: {
        ...cursor.dialogs,
        expect: ((spec: unknown) => {
          const line = captureCallerLine()
          return trackStep(
            "dialog",
            "play.dialogs.expect(...)",
            (cursor.dialogs.expect as AnyEffectFn)(spec),
            false,
            false,
            line
          )
        }) as Play.Play["dialogs"]["expect"]
      }
    } as Play.Play
  }

  const scope: Record<string, unknown> = {
    __calibrateLine: (stack: string | undefined) => {
      lineOffset = extractPlaygroundLine(stack)
    },
    Effect,
    Layer,
    Schema,
    Duration,
    Option,
    Console: {
      log: (...args: ReadonlyArray<unknown>) =>
        Effect.sync(() => onEvent({ _tag: "ConsoleLogged", text: args.map(formatValue).join(" ") })),
      error: (...args: ReadonlyArray<unknown>) =>
        Effect.sync(() => onEvent({ _tag: "ConsoleLogged", text: `[error] ${args.map(formatValue).join(" ")}` }))
    },
    Browser,
    BrowserContext,
    Locator,
    Page,
    Frame,
    Intercept,
    Dialog,
    BrowserError,
    TinyBrowser: {
      ...TinyBrowser,
      bidiContext: (target: Page.Page | Frame.Frame) =>
        TinyBrowser.bidiContext(Page.isPage(target) ? unwrapPage(target) : target),
      send: (
        target: Page.Page | Frame.Frame,
        command: { readonly method: string },
        ...args: ReadonlyArray<unknown>
      ) => {
        const line = captureCallerLine()
        const rawTarget = Page.isPage(target) ? unwrapPage(target) : target
        const label = `TinyBrowser.send(${command.method})`
        return trackStep(
          "bidi",
          label,
          (TinyBrowser.send as AnyEffectFn)(rawTarget, command, ...args),
          true,
          true,
          line
        )
      }
    },
    Bidi: BidiProtocol,
    Expect: wrapExpect(),
    Play: {
      ...Play,
      make: (page: Page.Page, opts?: Play.PlayOptions) => {
        const raw = unwrapPage(page)
        return Play.make(raw, opts).pipe(Effect.map((cursor) => wrapPlayCursor(raw, cursor)))
      }
    },
    Network,
    Dialogs,
    assert: {
      strictEqual: (actual: unknown, expected: unknown, message?: string) => {
        if (!Object.is(actual, expected)) {
          throw new Error(message ?? `Expected ${JSON.stringify(actual)} to strictly equal ${JSON.stringify(expected)}`)
        }
      },
      include: (haystack: string, needle: string, message?: string) => {
        if (!String(haystack).includes(needle)) {
          throw new Error(message ?? `Expected ${JSON.stringify(haystack)} to include ${JSON.stringify(needle)}`)
        }
      }
    }
  }

  const evaluated = yield* Effect.try({
    try: () => {
      const keys = Object.keys(scope)
      const factory = new Function(
        ...keys,
        `__calibrateLine(new Error().stack);\n${
          preparePlaygroundSource(code)
        }\nreturn typeof program !== "undefined" ? program : undefined;\n//# sourceURL=${PLAYGROUND_SOURCE_URL}`
      )
      return factory(...keys.map((k) => scope[k])) as unknown
    },
    catch: formatRunError
  }).pipe(Effect.result)
  if (evaluated._tag === "Failure") {
    return { ok: false, errorTitle: evaluated.failure.title, errorDetail: evaluated.failure.detail }
  }
  const candidate = evaluated.success

  if (!Effect.isEffect(candidate)) {
    return {
      ok: false,
      errorTitle: "Missing `program` Effect",
      errorDetail: "Define `const program = Effect.gen(function*() { ... })` so the playground knows what to run."
    }
  }

  let ownedBrowser: WasmTinyBrowser | null = null
  let wasmBrowser = options.wasmBrowser
  if (!wasmBrowser) {
    onEvent({ _tag: "EngineStatus", status: "loading" })
    const getTheme = options.getTheme ??
      (() => (typeof document !== "undefined" && document.documentElement.dataset.theme === "dark" ? "dark" : "light"))
    const booted = yield* Effect.tryPromise({
      try: () => createBrowserTinyBrowserInstance(getTheme),
      catch: (err) => err instanceof Error ? err.message : String(err)
    }).pipe(
      Effect.result,
      Effect.ensuring(Effect.sync(() => onEvent({ _tag: "EngineStatus", status: "ready" })))
    )
    if (booted._tag === "Failure") {
      return { ok: false, errorTitle: "TinyBrowser WASM failed to boot", errorDetail: booted.failure }
    }
    ownedBrowser = booted.success
    wasmBrowser = booted.success
  }

  const { dispose, layer } = makeTinyBrowserWasmLayer(wasmBrowser, onEvent)

  const exit = yield* Effect.scoped(
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const ctx = yield* browser.newContext({ baseUrl: options.baseUrl, viewport: DEMO_VIEWPORT })
      const rawPage = yield* ctx.newPage
      activeRawPage = rawPage
      const page = instrumentPage(rawPage)
      yield* rawPage.goto(options.initialUrl, { waitUntil: "load" })
      yield* captureFrame
      yield* (candidate as Effect.Effect<
        unknown,
        unknown,
        Page.Page | Browser.Browser | BrowserContext.BrowserContext
      >).pipe(
        Effect.provideService(BrowserContext.BrowserContext, ctx),
        Effect.provideService(Page.Page, page)
      )
      yield* captureFrame
    })
  ).pipe(
    Browser.withDefaultTimeout("15 seconds"),
    Effect.provide(layer),
    Effect.exit,
    Effect.ensuring(
      Effect.sync(() => {
        activeRawPage = null
        onEvent({ _tag: "Highlight", highlight: null })
        dispose()
        try {
          ownedBrowser?.dispose()
        } catch {
          // already disposed
        }
      })
    )
  )

  if (Exit.isSuccess(exit)) return { ok: true, errorTitle: null, errorDetail: null }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return {
      ok: false,
      errorTitle: "Interrupted",
      errorDetail: "Run was stopped."
    }
  }

  const firstFailure = exit.cause.reasons.find((r) => r._tag === "Fail" || r._tag === "Die")
  const err = firstFailure
    ? firstFailure._tag === "Fail"
      ? firstFailure.error
      : firstFailure.defect
    : new Error("Execution failed")
  const formatted = formatRunError(err)
  return { ok: false, errorTitle: formatted.title, errorDetail: formatted.detail }
})
