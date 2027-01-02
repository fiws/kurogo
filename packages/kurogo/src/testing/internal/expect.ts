import * as Effect from "effect/Effect"
import type * as Frame from "../../Frame.ts"
import type * as Locator from "../../Locator.ts"
import type * as Page from "../../Page.ts"
import * as Expect from "../Expect.ts"
import type * as Play from "../Play.ts"
import type { RunStep } from "./network.ts"
import * as Runtime from "./runtime.ts"

const toAttributeAssertion = (
  frame: Frame.Frame,
  locator: Locator.Locator,
  name: string,
  expected: string | RegExp | boolean | null | undefined,
  options?: Expect.ExpectOptions | undefined
): Expect.Assertion<any, any> =>
  Expect.attribute(frame, locator, name, expected === undefined ? true : expected, options)

type BindAssertion = <E, R>(
  assertion: Effect.Effect<void, E, R>
) => Effect.Effect<void, E, R>

/** @internal */
export const makePlayExpect = (
  runStep: RunStep,
  bindAssertion: BindAssertion,
  rt: Runtime.PlayRuntime,
  page: Page.Page,
  frame: Frame.Frame
): Play.PlayExpect => {
  const wrapAssertion = <E, R>(
    assertion: Effect.Effect<void, E, R>,
    site: Error,
    label?: string | undefined
  ): Effect.Effect<void, Play.PlayError, R> => {
    const stepped = runStep(assertion, label, site)
    const labeled = label !== undefined ? Runtime.setStepLabel(assertion, label) : assertion
    return Runtime.setRawAssertion(stepped, bindAssertion(labeled))
  }

  const makeMatchers = (locator: Locator.Locator, negated: boolean): Play.LocatorExpectMatchers => {
    const run = <E, R>(
      positive: Expect.Assertion<E, R>,
      fn: Function
    ): Effect.Effect<void, Play.PlayError> => {
      const site = Runtime.callSite(fn)
      const assertion = negated ? Expect.not(positive) : positive
      // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off Play matchers erase internal assertion R/E channels into PlayError
      return wrapAssertion(assertion, site) as Effect.Effect<void, Play.PlayError>
    }

    const matchers: Play.LocatorExpectMatchers = {
      toBeVisible: (options) => run(Expect.visible(frame, locator, options), matchers.toBeVisible),
      toBeHidden: (options) => run(Expect.hidden(frame, locator, options), matchers.toBeHidden),
      toBeAttached: (options) => run(Expect.attached(frame, locator, options), matchers.toBeAttached),
      toBeDetached: (options) => run(Expect.detached(frame, locator, options), matchers.toBeDetached),
      toBeInViewport: (options) => run(Expect.inViewport(frame, locator, options), matchers.toBeInViewport),
      toBeEnabled: (options) => run(Expect.enabled(frame, locator, options), matchers.toBeEnabled),
      toBeDisabled: (options) => run(Expect.disabled(frame, locator, options), matchers.toBeDisabled),
      toBeChecked: (options) => run(Expect.checked(frame, locator, options), matchers.toBeChecked),
      toBeUnchecked: (options) => run(Expect.unchecked(frame, locator, options), matchers.toBeUnchecked),
      toBeFocused: (options) => run(Expect.focused(frame, locator, options), matchers.toBeFocused),
      toBeEditable: (options) => run(Expect.editable(frame, locator, options), matchers.toBeEditable),
      toHaveCount: (expected, options) => run(Expect.count(frame, locator, expected, options), matchers.toHaveCount),
      toHaveText: (expected, options) => run(Expect.text(frame, locator, expected, options), matchers.toHaveText),
      toContainText: (expected, options) =>
        run(Expect.containsText(frame, locator, expected, options), matchers.toContainText),
      toHaveTexts: (expected, options) => run(Expect.texts(frame, locator, expected, options), matchers.toHaveTexts),
      toHaveTextContent: (expected, options) =>
        run(Expect.textContent(frame, locator, expected, options), matchers.toHaveTextContent),
      toHaveValue: (expected, options) => run(Expect.value(frame, locator, expected, options), matchers.toHaveValue),
      toHaveAttribute: (name, expected, options) =>
        run(toAttributeAssertion(frame, locator, name, expected, options), matchers.toHaveAttribute),
      toHaveAttributes: (attributes, options) =>
        run(Expect.attributes(frame, locator, attributes, options), matchers.toHaveAttributes),
      toHaveClass: (expected, options) =>
        run(Expect.className(frame, locator, expected, options), matchers.toHaveClass),
      toHaveCss: (property, expected, options) =>
        run(Expect.css(frame, locator, property, expected, options), matchers.toHaveCss)
    }

    return matchers
  }

  const expectFn = ((locator: Locator.Locator): Play.LocatorExpect => {
    const positive = makeMatchers(locator, false)
    const negated = makeMatchers(locator, true)
    return {
      ...positive,
      not: negated
    }
  }) as Play.PlayExpect

  const url = (
    expected: string | RegExp | ((url: URL) => boolean),
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(url)
    return wrapAssertion(Expect.url(page, expected, options), site)
  }

  const title = (
    expected: string | RegExp,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(title)
    return wrapAssertion(Expect.title(page, expected, options), site)
  }

  const notUrl = (
    expected: string | RegExp | ((url: URL) => boolean),
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(notUrl)
    return wrapAssertion(Expect.not(Expect.url(page, expected, options)), site)
  }

  const notTitle = (
    expected: string | RegExp,
    options?: Expect.ExpectOptions | undefined
  ): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(notTitle)
    return wrapAssertion(Expect.not(Expect.title(page, expected, options)), site)
  }

  const all = (
    ...assertions: ReadonlyArray<Effect.Effect<any, any, any>>
  ): Effect.Effect<void, Play.PlayError, any> => {
    const site = Runtime.callSite(all)
    const unwrapped = assertions.map((a) => {
      Runtime.settlePendingOpFor(a)
      const raw = Runtime.getRawAssertion(a)
      return raw !== undefined ? raw : a
    })
    return wrapAssertion(Expect.all(...(unwrapped as any)), site)
  }

  const poll = (
    effect: Effect.Effect<any, any, any>,
    check: (value: any) => any,
    options?: (Expect.ExpectOptions & { readonly label?: string | undefined }) | undefined
  ): Effect.Effect<void, Play.PlayError, any> => {
    const site = Runtime.callSite(poll)
    Runtime.settlePendingOpFor(effect)
    return wrapAssertion(Expect.poll(effect, check, options), site)
  }

  const noPageErrors = (): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(noPageErrors)
    const raw = Effect.flatMap(Runtime.recordCheckEffect("Play.expect.noPageErrors()"), () => {
      const errors = rt.getPageErrors()
      if (errors.length === 0) return Effect.void
      return Effect.fail(
        new Expect.AssertionError({
          assertion: "Play.expect.noPageErrors",
          expected: "no uncaught page errors",
          actual: errors.map((e) => e.message).join("; ")
        })
      )
    })
    return wrapAssertion(raw, site, "Play.expect.noPageErrors()")
  }

  const noConsoleErrors = (): Effect.Effect<void, Play.PlayError> => {
    const site = Runtime.callSite(noConsoleErrors)
    const raw = Effect.flatMap(Runtime.recordCheckEffect("Play.expect.noConsoleErrors()"), () => {
      const errors = rt.getConsoleErrors()
      if (errors.length === 0) return Effect.void
      return Effect.fail(
        new Expect.AssertionError({
          assertion: "Play.expect.noConsoleErrors",
          expected: "no console errors",
          actual: errors.map((e) => e.text).join("; ")
        })
      )
    })
    return wrapAssertion(raw, site, "Play.expect.noConsoleErrors()")
  }

  return Object.assign(expectFn, {
    url,
    title,
    not: {
      url: notUrl,
      title: notTitle
    },
    all,
    poll,
    noPageErrors,
    noConsoleErrors
  }) as Play.PlayExpect
}
