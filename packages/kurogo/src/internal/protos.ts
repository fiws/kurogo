import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Pipeable from "effect/Pipeable"
import type * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import * as RcMap from "effect/RcMap"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Types from "effect/Types"
import type * as BidiClient from "../bidi/BidiClient.ts"
import type * as Browser from "../Browser.ts"
import type * as BrowserClock from "../BrowserClock.ts"
import type * as BrowserContext from "../BrowserContext.ts"
import * as BrowserError from "../BrowserError.ts"
import type * as BrowserPool from "../BrowserPool.ts"
import type * as CdpClient from "../cdp/CdpClient.ts"
import type * as Download from "../Download.ts"
import type * as FileChooser from "../FileChooser.ts"
import type * as Frame from "../Frame.ts"
import type * as Keyboard from "../Keyboard.ts"
import type * as Locator from "../Locator.ts"
import type * as Mouse from "../Mouse.ts"
import type * as Page from "../Page.ts"
import * as InternalChannel from "./channel.ts"
import * as InternalClock from "./clock.ts"
import * as InternalDrivers from "./drivers.ts"
import * as InternalEncoding from "./encoding.ts"
import * as InternalErrors from "./errors.ts"
import * as InternalFiles from "./files.ts"
import * as InternalHttpClient from "./httpClient.ts"
import * as InternalJs from "./js.ts"
import * as InternalLifecycle from "./lifecycle.ts"
import * as InternalLocator from "./locator.ts"
import * as InternalServices from "./services.ts"
import * as InternalStepRecorder from "./stepRecorder.ts"

const BrowserProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "kurogo/Browser" }
  }
}

const SessionsProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "kurogo/Browser/Sessions" }
  }
}

const BrowserContextProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: BrowserContext.BrowserContext): unknown {
    return {
      _id: "kurogo/BrowserContext",
      id: this.id
    }
  }
}

const TabsProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "kurogo/Page/Tabs" }
  }
}

const FrameProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: Frame.Frame): unknown {
    return {
      _id: "kurogo/Frame",
      id: this.id
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const PageProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: Page.Page): unknown {
    return {
      _id: "kurogo/Page",
      id: this.id
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const BrowserPoolProto: object = {
  ...Inspectable.BaseProto,
  toJSON(): unknown {
    return { _id: "kurogo/BrowserPool" }
  }
}

const DownloadProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: Download.Download): unknown {
    return {
      _id: "kurogo/Download",
      id: this.id,
      url: this.url,
      suggestedFilename: this.suggestedFilename
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const FileChooserProto: object = {
  ...Inspectable.BaseProto,
  toJSON(this: FileChooser.FileChooser): unknown {
    return {
      _id: "kurogo/FileChooser",
      isMultiple: this.isMultiple
    }
  },
  pipe(this: unknown) {
    return Pipeable.pipeArguments(this, arguments)
  }
}

const isLocator = (u: unknown): u is Locator.Locator => Predicate.hasProperty(u, InternalLocator.LocatorTypeId)

const resolveFrameChain = (
  startFrame: Frame.Frame,
  iframeLocators: ReadonlyArray<Locator.Locator>
): Effect.Effect<Frame.Frame, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    let current = startFrame
    for (const locator of iframeLocators) {
      current = yield* InternalDrivers.getFrameDriver(current).resolveChildFrame(locator)
    }
    return current
  })

const matchChildFrame = (
  frames: ReadonlyArray<Frame.Frame>,
  selector: Frame.ChildFrameSelector
): Effect.Effect<Option.Option<Frame.Frame>, BrowserError.BrowserError> =>
  Effect.gen(function*() {
    if (typeof selector === "number") {
      return Option.fromNullishOr(frames[selector])
    }
    for (const child of frames) {
      const info = yield* InternalDrivers.frameToInfo(child)
      if (typeof selector === "string") {
        if (info.name === selector || info.url.includes(selector)) {
          return Option.some(child)
        }
      } else if (selector instanceof RegExp) {
        if (InternalJs.testRegExp(selector, info.name) || InternalJs.testRegExp(selector, info.url)) {
          return Option.some(child)
        }
      } else if (selector(info)) {
        return Option.some(child)
      }
    }
    return Option.none()
  })

const makeFrameEvaluateFn = (driver: InternalDrivers.FrameDriver): Frame.FrameOps["evaluate"] =>
  ((...args: ReadonlyArray<any>) => {
    if (isLocator(args[0])) {
      const [locator, ...rest] = args
      if (Schema.isSchema(rest[0])) {
        const [schema, fn, ...fnArgs] = rest
        return driver.evaluateElementSchema(locator, schema, fn, ...fnArgs)
      }
      const [fn, ...fnArgs] = rest
      return driver.evaluateElement(locator, fn, ...fnArgs)
    }
    if (Schema.isSchema(args[0])) {
      const [schema, fn, ...rest] = args
      return driver.evaluateSchema(schema, fn, ...rest)
    }
    const [fn, ...rest] = args
    return driver.evaluate(fn, ...rest)
  }) as any

const makeFrameEvaluateAllFn = (driver: InternalDrivers.FrameDriver): Frame.FrameOps["evaluateAll"] =>
  ((locator: Locator.Locator, ...rest: ReadonlyArray<any>) => {
    if (Schema.isSchema(rest[0])) {
      const [schema, fn, ...args] = rest
      return driver.evaluateAllSchema(locator, schema, fn, ...args)
    }
    const [fn, ...args] = rest
    return driver.evaluateAll(locator, fn, ...args)
  }) as any

const makePageEvaluateFn = (
  driver: InternalDrivers.FrameDocumentOps,
  mainFrame: Frame.Frame
): Frame.FrameOps["evaluate"] =>
  ((...args: ReadonlyArray<any>) => {
    if (isLocator(args[0])) {
      return (mainFrame.evaluate as (...a: ReadonlyArray<any>) => any)(...args)
    }
    if (Schema.isSchema(args[0])) {
      const [schema, fn, ...rest] = args
      return driver.evaluateSchema(schema, fn, ...rest)
    }
    const [fn, ...rest] = args
    return driver.evaluate(fn, ...rest)
  }) as any

const assignFrameElementOps = (
  handle: Record<PropertyKey, unknown>,
  driver: InternalDrivers.FrameDriver
): void => {
  // Element queries & waiting
  handle.waitFor = (locator: Locator.Locator, state?: Locator.WaitState | undefined) =>
    InternalStepRecorder.withRecord(
      driver.waitFor(locator, state),
      () => `Locator.waitFor ${InternalStepRecorder.formatLocator(locator)} (${state ?? "visible"})`
    )
  handle.count = (locator: Locator.Locator) => driver.count(locator)
  handle.all = (locator: Locator.Locator) => driver.all(locator)
  handle.isVisible = (locator: Locator.Locator) => driver.isVisible(locator)
  handle.isHidden = (locator: Locator.Locator) => driver.isHidden(locator)
  handle.isEnabled = (locator: Locator.Locator) => driver.isEnabled(locator)
  handle.isDisabled = (locator: Locator.Locator) => driver.isDisabled(locator)
  handle.isChecked = (locator: Locator.Locator) => driver.isChecked(locator)
  handle.boundingBox = (locator: Locator.Locator) => driver.boundingBox(locator)
  handle.textContent = (locator: Locator.Locator) => driver.textContent(locator)
  handle.innerText = (locator: Locator.Locator) => driver.innerText(locator)
  handle.innerHTML = (locator: Locator.Locator) => driver.innerHTML(locator)
  handle.inputValue = (locator: Locator.Locator) => driver.inputValue(locator)
  handle.getAttribute = (locator: Locator.Locator, name: string) => driver.getAttribute(locator, name)
  handle.allTextContents = (locator: Locator.Locator) => driver.allTextContents(locator)
  handle.allInnerTexts = (locator: Locator.Locator) => driver.allInnerTexts(locator)

  // Element actions
  handle.click = (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.click(locator, options),
      () => `Locator.click ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.dblclick = (
    locator: Locator.Locator,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly delay?: Duration.Input | undefined
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.dblclick(locator, options),
      () => `Locator.dblclick ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.hover = (
    locator: Locator.Locator,
    options?: {
      readonly modifiers?: ReadonlyArray<Locator.Modifier> | undefined
      readonly position?: Locator.Point | undefined
      readonly force?: boolean | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.hover(locator, options),
      () => `Locator.hover ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.focus = (locator: Locator.Locator) =>
    InternalStepRecorder.withRecord(
      driver.focus(locator),
      () => `Locator.focus ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.blur = (locator: Locator.Locator) =>
    InternalStepRecorder.withRecord(
      driver.blur(locator),
      () => `Locator.blur ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.fill = (
    locator: Locator.Locator,
    value: string | Redacted.Redacted<string>,
    options?: { readonly force?: boolean | undefined }
  ) =>
    InternalStepRecorder.withRecord(
      driver.fill(locator, value, options),
      () => `Locator.fill ${InternalStepRecorder.formatLocator(locator)} ${InternalStepRecorder.formatTextValue(value)}`
    )
  handle.clear = (locator: Locator.Locator, options?: { readonly force?: boolean | undefined }) =>
    InternalStepRecorder.withRecord(
      driver.clear(locator, options),
      () => `Locator.clear ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.press = (
    locator: Locator.Locator,
    key: string,
    options?: { readonly delay?: Duration.Input | undefined }
  ) =>
    InternalStepRecorder.withRecord(
      driver.press(locator, key, options),
      () => `Locator.press ${InternalStepRecorder.formatLocator(locator)} ${JSON.stringify(key)}`
    )
  handle.pressSequentially = (
    locator: Locator.Locator,
    textValue: string | Redacted.Redacted<string>,
    options?: { readonly delay?: Duration.Input | undefined }
  ) =>
    InternalStepRecorder.withRecord(
      driver.pressSequentially(locator, textValue, options),
      () =>
        `Locator.pressSequentially ${InternalStepRecorder.formatLocator(locator)} ${
          InternalStepRecorder.formatTextValue(textValue)
        }`
    )
  handle.check = (locator: Locator.Locator, options?: { readonly force?: boolean | undefined }) =>
    InternalStepRecorder.withRecord(
      driver.check(locator, options),
      () => `Locator.check ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.uncheck = (locator: Locator.Locator, options?: { readonly force?: boolean | undefined }) =>
    InternalStepRecorder.withRecord(
      driver.uncheck(locator, options),
      () => `Locator.uncheck ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.selectOption = (
    locator: Locator.Locator,
    values: Locator.SelectOption | ReadonlyArray<Locator.SelectOption>
  ) =>
    InternalStepRecorder.withRecord(
      driver.selectOption(locator, values),
      () => `Locator.selectOption ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.setInputFiles = (locator: Locator.Locator, files: Locator.FileInput) =>
    InternalStepRecorder.withRecord(
      driver.setInputFiles(locator, files),
      () => `Locator.setInputFiles ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.scrollIntoViewIfNeeded = (locator: Locator.Locator) =>
    InternalStepRecorder.withRecord(
      driver.scrollIntoViewIfNeeded(locator),
      () => `Locator.scrollIntoViewIfNeeded ${InternalStepRecorder.formatLocator(locator)}`
    )
  handle.screenshot = (
    locator: Locator.Locator,
    options?: {
      readonly format?: "png" | "jpeg" | "webp" | undefined
      readonly quality?: number | undefined
      readonly omitBackground?: boolean | undefined
    }
  ) => driver.screenshot(locator, options)
  handle.evaluateAll = makeFrameEvaluateAllFn(driver)
}

/** @internal */
export const makeFrameHandle = (driver: InternalDrivers.FrameDriver): Frame.Frame => {
  const handle: Record<PropertyKey, unknown> = Object.create(FrameProto)
  handle[InternalServices.FrameTypeId] = InternalServices.FrameTypeId
  handle[InternalDrivers.FrameDriverSymbol] = driver

  const frame = handle as unknown as Frame.Frame

  handle.id = driver.id
  handle.parent = driver.parentFrame
  Object.defineProperty(handle, "mainFrame", {
    get: () => driver.mainFrame,
    enumerable: true
  })
  handle.name = driver.name
  handle.url = driver.url
  handle.title = driver.title
  handle.content = driver.content
  handle.children = Effect.flatMap(
    driver.childFrames,
    (frames) => Effect.forEach(frames, InternalDrivers.frameToInfo)
  )
  handle.goto = (
    targetUrl: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.goto(targetUrl, options),
      () => `Frame.goto ${JSON.stringify(targetUrl)}`
    )
  handle.setContent = (
    html: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.setContent(html, options),
      () => "Frame.setContent"
    )
  handle.waitForLoadState = (state?: Frame.WaitUntil | undefined) =>
    InternalStepRecorder.withRecord(
      driver.waitForLoadState(state),
      () => `Frame.waitForLoadState(${state ?? "load"})`
    )
  handle.waitForUrl = (
    matcher: string | RegExp | ((url: URL) => boolean),
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.waitForUrl(matcher, options),
      () => `Frame.waitForUrl(${InternalDrivers.formatUrlMatcher(matcher)})`
    )
  handle.evaluate = makeFrameEvaluateFn(driver)
  handle.waitForFunction = <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ) =>
    InternalStepRecorder.withRecord(
      driver.waitForFunction(fn, ...args),
      () => "Frame.waitForFunction"
    )
  assignFrameElementOps(handle, driver)
  handle.frame = (...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]) =>
    resolveFrameChain(frame, iframeLocators)
  handle.childFrame = (selector: Frame.ChildFrameSelector) =>
    Effect.flatMap(driver.childFrames, (childList) =>
      Effect.flatMap(
        matchChildFrame(childList, selector),
        (matched): Effect.Effect<Frame.Frame, BrowserError.BrowserError> => {
          if (Option.isNone(matched)) {
            return Effect.fail(
              InternalErrors.fromReason(
                new BrowserError.ActionabilityError({
                  selector: String(selector),
                  action: "childFrame",
                  description: "No matching child frame found"
                })
              )
            )
          }
          return Effect.succeed(matched.value)
        }
      ))

  return frame
}

const makeKeyboardHandle = (kb: InternalDrivers.KeyboardDriver): Keyboard.Keyboard => {
  const withHeld: Keyboard.Keyboard["withHeld"] = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    key: string
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.acquireUseRelease(
      kb.down(key),
      () => effect,
      () => kb.up(key).pipe(Effect.ignore)
    )

  return {
    press: (key, options) =>
      InternalStepRecorder.withRecord(
        kb.press(key, options),
        () => `Keyboard.press ${JSON.stringify(key)}`
      ),
    type: (text, options) =>
      InternalStepRecorder.withRecord(
        kb.type(text, options),
        () => `Keyboard.type ${InternalStepRecorder.formatTextValue(text)}`
      ),
    insertText: (text) =>
      InternalStepRecorder.withRecord(
        kb.insertText(text),
        () => `Keyboard.insertText ${InternalStepRecorder.formatTextValue(text)}`
      ),
    down: (key) =>
      InternalStepRecorder.withRecord(
        kb.down(key),
        () => `Keyboard.down ${JSON.stringify(key)}`
      ),
    up: (key) =>
      InternalStepRecorder.withRecord(
        kb.up(key),
        () => `Keyboard.up ${JSON.stringify(key)}`
      ),
    withHeld,
    shortcut: (...keys) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => {
          if (keys.length === 1) {
            return kb.press(keys[0])
          }
          const modifiers = keys.slice(0, -1)
          const finalKey = keys[keys.length - 1]
          return Effect.scoped(
            Effect.gen(function*() {
              for (const mod of modifiers) {
                yield* Effect.acquireRelease(kb.down(mod), () => kb.up(mod).pipe(Effect.ignore))
              }
              yield* kb.press(finalKey)
            })
          )
        }),
        () => `Keyboard.shortcut(${keys.join("+")})`
      )
  }
}

const formatDragTarget = (target: Mouse.DragTarget): string =>
  isLocator(target)
    ? InternalStepRecorder.formatLocator(target)
    : `(${target.x}, ${target.y})`

const makeMouseHandle = (
  m: InternalDrivers.MouseDriver,
  mainFrame: Frame.Frame
): Mouse.Mouse => {
  const resolveDragPoint = (
    target: Mouse.DragTarget
  ): Effect.Effect<Locator.Point, BrowserError.BrowserError> => {
    if (!isLocator(target)) {
      return Effect.succeed(target)
    }
    return Effect.gen(function*() {
      const driver = InternalDrivers.getFrameDriver(mainFrame)
      yield* driver.scrollIntoViewIfNeeded(target)
      const box = yield* driver.boundingBox(target)
      if (Option.isNone(box)) {
        const prefix = target.description !== undefined ? `[${target.description}] ` : ""
        return yield* InternalErrors.fromReason(
          new BrowserError.ActionabilityError({
            selector: target.selector,
            action: "drag",
            description: `${prefix}element has zero bounding box`
          })
        )
      }
      return {
        x: box.value.x + box.value.width / 2,
        y: box.value.y + box.value.height / 2
      }
    })
  }

  const withButtonDown: Mouse.Mouse["withButtonDown"] = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: {
      readonly button?: Locator.MouseButton | undefined
      readonly clickCount?: number | undefined
    }
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    Effect.acquireUseRelease(
      m.down(options),
      () => effect,
      () => m.up(options).pipe(Effect.ignore)
    )

  return {
    move: (x, y, options) =>
      InternalStepRecorder.withRecord(
        m.move(x, y, options),
        () => `Mouse.move(${x}, ${y})`
      ),
    click: (x, y, options) =>
      InternalStepRecorder.withRecord(
        m.click(x, y, options),
        () => `Mouse.click(${x}, ${y})`
      ),
    down: (options) =>
      InternalStepRecorder.withRecord(
        m.down(options),
        () => "Mouse.down"
      ),
    up: (options) =>
      InternalStepRecorder.withRecord(
        m.up(options),
        () => "Mouse.up"
      ),
    wheel: (deltaX, deltaY) =>
      InternalStepRecorder.withRecord(
        m.wheel(deltaX, deltaY),
        () => `Mouse.wheel(${deltaX}, ${deltaY})`
      ),
    withButtonDown,
    drag: (from, to, options) =>
      InternalStepRecorder.withRecord(
        Effect.gen(function*() {
          const fromPoint = yield* resolveDragPoint(from)
          yield* m.move(fromPoint.x, fromPoint.y)
          yield* Effect.acquireUseRelease(
            m.down({ button: options?.button }),
            () =>
              Effect.gen(function*() {
                const toPoint = yield* resolveDragPoint(to)
                yield* m.move(toPoint.x, toPoint.y, { steps: options?.steps })
              }),
            () => m.up({ button: options?.button }).pipe(Effect.ignore)
          )
        }),
        () => `Mouse.drag(${formatDragTarget(from)} -> ${formatDragTarget(to)})`
      )
  }
}

const makeClockHandle = (page: Page.Page): BrowserClock.BrowserClock => {
  const install = (
    options?: BrowserClock.ClockOptions | undefined
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope> =>
    InternalStepRecorder.withRecord(
      Effect.suspend(() => InternalClock.getPageClock(page).install(options)),
      () =>
        options?.time !== undefined
          ? `BrowserClock.install(${InternalClock.formatTimeInput(options.time)})`
          : "BrowserClock.install()"
    )

  const withClock: BrowserClock.BrowserClock["withClock"] = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options?: BrowserClock.ClockOptions | undefined
  ): Effect.Effect<A, E | BrowserError.BrowserError, R> =>
    InternalDrivers.withScopedRegistration(install(options), effect)

  return {
    install,
    withClock,
    adjust: (duration) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => InternalClock.getPageClock(page).adjust(duration)),
        () => `BrowserClock.adjust(${InternalClock.formatDurationLabel(duration)})`
      ),
    fastForward: (duration) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => InternalClock.getPageClock(page).fastForward(duration)),
        () => `BrowserClock.fastForward(${InternalClock.formatDurationLabel(duration)})`
      ),
    setTime: (time) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => InternalClock.getPageClock(page).setTime(time)),
        () => `BrowserClock.setTime(${InternalClock.formatTimeInput(time)})`
      ),
    pause: InternalStepRecorder.withRecord(
      Effect.suspend(() => InternalClock.getPageClock(page).pause),
      () => "BrowserClock.pause"
    ),
    pauseAt: (time) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => InternalClock.getPageClock(page).pauseAt(time)),
        () => `BrowserClock.pauseAt(${InternalClock.formatTimeInput(time)})`
      ),
    resume: InternalStepRecorder.withRecord(
      Effect.suspend(() => InternalClock.getPageClock(page).resume),
      () => "BrowserClock.resume"
    ),
    setSystemTime: (time) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => InternalClock.getPageClock(page).setSystemTime(time)),
        () => `BrowserClock.setSystemTime(${InternalClock.formatTimeInput(time)})`
      ),
    setFixedTime: (time) =>
      InternalStepRecorder.withRecord(
        Effect.suspend(() => InternalClock.getPageClock(page).setFixedTime(time)),
        () => `BrowserClock.setFixedTime(${InternalClock.formatTimeInput(time)})`
      ),
    currentTimeMillis: Effect.suspend(() => InternalClock.getPageClock(page).currentTimeMillis),
    state: Effect.suspend(() => InternalClock.getPageClock(page).state),
    isInstalled: Effect.sync(() => InternalClock.getPageClock(page).isInstalled())
  }
}

const cancelDownloadIfInProgress = (download: Download.Download): Effect.Effect<void> =>
  Effect.suspend(() => {
    const driver = InternalDrivers.getDownloadDriverOption(download)
    return driver === undefined || driver.isDone() ? Effect.void : driver.cancel.pipe(Effect.ignore)
  })

/** @internal */
export const makeDownloadHandle = (driver: InternalDrivers.DownloadDriver): Download.Download => {
  const awaitOutcome = (
    operation: string
  ): Effect.Effect<InternalDrivers.DownloadOutcome, BrowserError.BrowserError> =>
    driver.awaitOutcome.pipe(
      InternalErrors.withDefaultTimeout(operation, undefined, driver.defaultTimeout)
    )

  const outcomeToFailure = (
    outcome: InternalDrivers.DownloadOutcome
  ): BrowserError.DownloadError | undefined => {
    switch (outcome._tag) {
      case "Completed":
        return outcome.path === undefined
          ? new BrowserError.DownloadError({
            url: driver.url,
            suggestedFilename: driver.suggestedFilename,
            status: "failed",
            description: "Download completed without a local file path"
          })
          : undefined
      case "Canceled":
        return new BrowserError.DownloadError({
          url: driver.url,
          suggestedFilename: driver.suggestedFilename,
          status: "canceled"
        })
      case "Failed":
        return new BrowserError.DownloadError({
          url: driver.url,
          suggestedFilename: driver.suggestedFilename,
          status: "failed",
          description: outcome.description,
          cause: outcome.cause
        })
    }
  }

  const mapFsError = (action: string) => (cause: PlatformError.PlatformError): BrowserError.BrowserError =>
    InternalErrors.fromReason(
      new BrowserError.DownloadError({
        url: driver.url,
        suggestedFilename: driver.suggestedFilename,
        status: "failed",
        description: `Failed to ${action} downloaded file: ${cause.message}`,
        cause
      })
    )

  const resolvePath = (
    operation: string
  ): Effect.Effect<string, BrowserError.BrowserError> =>
    Effect.flatMap(awaitOutcome(operation), (outcome) => {
      if (outcome._tag === "Completed" && outcome.path !== undefined) {
        return Effect.succeed(outcome.path)
      }
      return Effect.fail(InternalErrors.fromReason(outcomeToFailure(outcome)!))
    })

  const readBytes = (
    operation: string
  ): Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem> =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const filePath = yield* resolvePath(operation)
      return yield* fs.readFile(filePath).pipe(Effect.mapError(mapFsError("read")))
    })

  const handle: Record<PropertyKey, unknown> = Object.create(DownloadProto)
  handle[InternalServices.DownloadTypeId] = InternalServices.DownloadTypeId
  handle[InternalDrivers.DownloadDriverSymbol] = driver
  handle.id = driver.id
  handle.url = driver.url
  handle.suggestedFilename = driver.suggestedFilename
  handle.page = driver.page
  handle.path = resolvePath("Download.path")
  handle.failure = Effect.map(
    awaitOutcome("Download.failure"),
    (outcome) => Option.fromUndefinedOr(outcomeToFailure(outcome))
  )
  handle.cancel = InternalStepRecorder.withRecord(
    driver.cancel,
    () => `Download.cancel(${JSON.stringify(driver.suggestedFilename || driver.url)})`
  )
  handle.bytes = readBytes("Download.bytes")
  handle.text = Effect.map(readBytes("Download.text"), InternalEncoding.decodeUtf8)
  handle.stream = Stream.unwrap(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const filePath = yield* resolvePath("Download.stream")
      return fs.stream(filePath).pipe(Stream.mapError(mapFsError("stream")))
    })
  )
  handle.saveAs = (destination: string): Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem> =>
    InternalStepRecorder.withRecord(
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const sourcePath = yield* resolvePath("Download.saveAs")
        const parent = InternalFiles.getParentDirectory(destination)
        if (parent !== undefined && parent !== "." && parent !== ".." && !InternalFiles.isRootDirectory(parent)) {
          yield* fs.makeDirectory(parent, { recursive: true }).pipe(
            Effect.mapError(mapFsError("create parent directory for"))
          )
        }
        yield* fs.copyFile(sourcePath, destination).pipe(Effect.mapError(mapFsError("save")))
      }),
      () => `Download.saveAs(${JSON.stringify(destination)})`
    )
  handle.remove = InternalStepRecorder.withRecord(
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const outcome = yield* awaitOutcome("Download.remove")
      if (outcome._tag === "Completed" && outcome.path !== undefined) {
        yield* fs.remove(outcome.path, { force: true }).pipe(Effect.mapError(mapFsError("remove")))
      }
    }),
    () => `Download.remove(${JSON.stringify(driver.suggestedFilename || driver.url)})`
  )
  return handle as unknown as Download.Download
}

/** @internal */
export const makeFileChooserHandle = (driver: InternalDrivers.FileChooserDriver): FileChooser.FileChooser => {
  const handle: Record<PropertyKey, unknown> = Object.create(FileChooserProto)
  handle[InternalServices.FileChooserTypeId] = InternalServices.FileChooserTypeId
  handle.isMultiple = driver.isMultiple
  handle.page = driver.page
  handle.frame = driver.frame
  handle.setFiles = (files: Locator.FileInput): Effect.Effect<void, BrowserError.BrowserError> =>
    InternalStepRecorder.withRecord(
      Effect.flatMap(
        InternalFiles.normalizeFileInput(files, "<fileChooser>", "setFiles"),
        (normalized) => {
          if (!driver.isMultiple && InternalFiles.countFileInput(normalized) > 1) {
            return Effect.fail(
              InternalErrors.fromReason(
                new BrowserError.ActionabilityError({
                  selector: "<fileChooser>",
                  action: "setFiles",
                  description: "Non-multiple file chooser can only accept a single file"
                })
              )
            )
          }
          return driver.setFiles(normalized)
        }
      ),
      () => "FileChooser.setFiles"
    )
  return handle as unknown as FileChooser.FileChooser
}

/** @internal */
export const makePageHandle = (driver: InternalDrivers.PageDriver): Page.Page => {
  const handle: Record<PropertyKey, unknown> = Object.create(PageProto)
  handle[InternalServices.PageTypeId] = InternalServices.PageTypeId
  handle[InternalDrivers.PageDriverSymbol] = driver

  const page = handle as unknown as Page.Page

  const onEvent = <K extends Page.PageEventKind, R = never>(
    kind: K,
    handler: (event: Page.PageEventMap[K]) => Effect.Effect<void, never, R>
  ): Effect.Effect<void, BrowserError.BrowserError, Scope.Scope | R> =>
    Effect.gen(function*() {
      const stream = yield* driver.subscribe(kind)
      yield* Stream.runForEach(stream, handler).pipe(
        Effect.ignore,
        Effect.forkScoped({ startImmediately: true })
      )
    })

  const expectEvent = (<A, E, R, K extends Page.PageEventKind>(
    trigger: Effect.Effect<A, E, R>,
    kind: K,
    predicateOrOptions?:
      | Predicate.Predicate<Page.PageEventMap[K]>
      | { readonly timeout?: Duration.Input | undefined }
      | undefined,
    maybeOptions?: { readonly timeout?: Duration.Input | undefined } | undefined
  ): Effect.Effect<Page.PageEventMap[K], E | BrowserError.BrowserError, R> => {
    const predicate = typeof predicateOrOptions === "function" ? predicateOrOptions : undefined
    const options = predicateOrOptions !== undefined && typeof predicateOrOptions !== "function"
      ? predicateOrOptions
      : maybeOptions
    return InternalStepRecorder.withRecord(
      InternalChannel.awaitTriggeredStream({
        subscribe: driver.subscribe(kind),
        trigger,
        closedDescription: `Page closed before "${kind}" event occurred`,
        predicate,
        waitTimeout: {
          operation: `expectEvent("${kind}")`,
          defaultTimeout: driver.defaultTimeout,
          timeout: options?.timeout
        }
      }),
      () => `Page.expectEvent("${kind}")`
    )
  }) as Page.Page["expectEvent"]

  const failOnPageError = (<A, E, R, E2 = BrowserError.BrowserError>(
    effect: Effect.Effect<A, E, R>,
    onError?: ((event: Page.PageErrorEvent) => E2) | undefined
  ): Effect.Effect<A, E | E2 | BrowserError.BrowserError, R> =>
    Effect.scopedWith((localScope) =>
      Effect.gen(function*() {
        const errorStream = yield* driver.subscribe("pageError").pipe(Scope.provide(localScope))
        const watchPageError: Effect.Effect<never, E2 | BrowserError.BrowserError> = Stream.runHead(errorStream).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.never,
              onSome: (event) =>
                Effect.fail(
                  onError !== undefined
                    ? onError(event)
                    : InternalErrors.fromReason(
                      new BrowserError.EvaluationError({
                        text: event.message,
                        stackTrace: event.stack
                      })
                    )
                )
            })
          )
        )
        return yield* Effect.raceFirst(effect, watchPageError)
      })
    )) as Page.Page["failOnPageError"]

  const closePopupBestEffort = (popup: Page.Page): Effect.Effect<void> =>
    InternalDrivers.getPageDriverOption(popup)?.close.pipe(Effect.ignore) ?? Effect.void

  const withPopup: Page.Page["withPopup"] = <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: (popup: Page.Page) => Effect.Effect<B, E2, R2>,
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const popup = yield* restore(
          InternalChannel.awaitTriggeredQueue({
            subscribeQueue: driver.subscribePopupQueue,
            trigger,
            closedDescription: "Page closed before popup opened",
            operation: "withPopup",
            defaultTimeout: driver.defaultTimeout,
            timeout: options?.timeout,
            onDiscard: closePopupBestEffort
          })
        )
        return yield* restore(handler(popup)).pipe(
          Effect.ensuring(closePopupBestEffort(popup))
        )
      })
    )

  const withDownload: Page.Page["withDownload"] = <A, E, R, B, E2, R2>(
    trigger: Effect.Effect<A, E, R>,
    handler: (download: Download.Download) => Effect.Effect<B, E2, R2>,
    options?: {
      readonly predicate?: Predicate.Predicate<Download.Download> | undefined
      readonly timeout?: Duration.Input | undefined
    }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2> =>
    InternalStepRecorder.withRecord(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const download = yield* restore(
            InternalChannel.awaitTriggeredQueue({
              subscribeQueue: driver.subscribeDownloadQueue,
              trigger,
              closedDescription: "Page closed before download began",
              operation: "Download.withDownload",
              defaultTimeout: driver.defaultTimeout,
              timeout: options?.timeout,
              predicate: options?.predicate,
              onDiscard: cancelDownloadIfInProgress
            })
          )
          return yield* restore(handler(download)).pipe(
            Effect.ensuring(cancelDownloadIfInProgress(download))
          )
        })
      ),
      () => "Download.withDownload"
    )

  const withFileChooser = (<A, E, R, B = void, E2 = never, R2 = never>(
    trigger: Effect.Effect<A, E, R>,
    filesOrHandler: Locator.FileInput | ((chooser: FileChooser.FileChooser) => Effect.Effect<B, E2, R2>),
    options?: { readonly timeout?: Duration.Input | undefined }
  ): Effect.Effect<B, E | E2 | BrowserError.BrowserError, R | R2> =>
    InternalStepRecorder.withRecord(
      Effect.scopedWith((localScope) =>
        Effect.gen(function*() {
          const chooser = yield* InternalChannel.awaitTriggeredStream({
            subscribe: driver.subscribe("fileChooser"),
            trigger,
            closedDescription: "Page closed before file chooser opened",
            waitTimeout: {
              operation: "FileChooser.withFileChooser",
              defaultTimeout: driver.defaultTimeout,
              timeout: options?.timeout
            },
            scope: localScope
          })

          if (typeof filesOrHandler === "function") {
            return yield* filesOrHandler(chooser)
          }
          return (yield* chooser.setFiles(filesOrHandler)) as unknown as B
        })
      ),
      () => "FileChooser.withFileChooser"
    )) as Page.Page["withFileChooser"]

  handle.id = driver.id
  handle.context = driver.context
  handle.mainFrame = driver.mainFrame
  handle.frames = Effect.flatMap(
    driver.frames,
    (allFrames) => Effect.forEach(allFrames, InternalDrivers.frameToInfo)
  )
  handle.keyboard = makeKeyboardHandle(driver.keyboard)
  handle.mouse = makeMouseHandle(driver.mouse, driver.mainFrame)
  handle.clock = makeClockHandle(page)

  // FrameOps
  handle.url = driver.url
  handle.title = driver.title
  handle.content = driver.content
  handle.goto = (
    targetUrl: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
      readonly referer?: string | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.goto(targetUrl, options),
      () => `Page.goto ${JSON.stringify(targetUrl)}`
    )
  handle.setContent = (
    html: string,
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.setContent(html, options),
      () => "Page.setContent"
    )
  handle.waitForLoadState = (state?: Frame.WaitUntil | undefined) =>
    InternalStepRecorder.withRecord(
      driver.waitForLoadState(state),
      () => `Page.waitForLoadState(${state ?? "load"})`
    )
  handle.waitForUrl = (
    matcher: string | RegExp | ((url: URL) => boolean),
    options?: {
      readonly waitUntil?: Frame.WaitUntil | undefined
    }
  ) =>
    InternalStepRecorder.withRecord(
      driver.waitForUrl(matcher, options),
      () => `Page.waitForUrl(${InternalDrivers.formatUrlMatcher(matcher)})`
    )
  handle.evaluate = makePageEvaluateFn(driver, driver.mainFrame)
  handle.waitForFunction = <Args extends ReadonlyArray<unknown>, R>(
    fn: (...args: Types.NoInfer<Args>) => R | Promise<R>,
    ...args: Args
  ) =>
    InternalStepRecorder.withRecord(
      driver.waitForFunction(fn, ...args),
      () => "Page.waitForFunction"
    )
  handle.waitFor = driver.mainFrame.waitFor
  handle.count = driver.mainFrame.count
  handle.all = driver.mainFrame.all
  handle.isVisible = driver.mainFrame.isVisible
  handle.isHidden = driver.mainFrame.isHidden
  handle.isEnabled = driver.mainFrame.isEnabled
  handle.isDisabled = driver.mainFrame.isDisabled
  handle.isChecked = driver.mainFrame.isChecked
  handle.boundingBox = driver.mainFrame.boundingBox
  handle.textContent = driver.mainFrame.textContent
  handle.innerText = driver.mainFrame.innerText
  handle.innerHTML = driver.mainFrame.innerHTML
  handle.inputValue = driver.mainFrame.inputValue
  handle.getAttribute = driver.mainFrame.getAttribute
  handle.allTextContents = driver.mainFrame.allTextContents
  handle.allInnerTexts = driver.mainFrame.allInnerTexts
  handle.click = driver.mainFrame.click
  handle.dblclick = driver.mainFrame.dblclick
  handle.hover = driver.mainFrame.hover
  handle.focus = driver.mainFrame.focus
  handle.blur = driver.mainFrame.blur
  handle.fill = driver.mainFrame.fill
  handle.clear = driver.mainFrame.clear
  handle.press = driver.mainFrame.press
  handle.pressSequentially = driver.mainFrame.pressSequentially
  handle.check = driver.mainFrame.check
  handle.uncheck = driver.mainFrame.uncheck
  handle.selectOption = driver.mainFrame.selectOption
  handle.setInputFiles = driver.mainFrame.setInputFiles
  handle.scrollIntoViewIfNeeded = driver.mainFrame.scrollIntoViewIfNeeded
  handle.evaluateAll = driver.mainFrame.evaluateAll
  handle.frame = (...iframeLocators: readonly [Locator.Locator, ...ReadonlyArray<Locator.Locator>]) =>
    driver.mainFrame.frame(...iframeLocators)
  handle.childFrame = (selector: Frame.ChildFrameSelector) => driver.mainFrame.childFrame(selector)

  // Tab history, emulation, scripts, policies & capture
  handle.reload = (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
    readonly ignoreCache?: boolean | undefined
  }) =>
    InternalStepRecorder.withRecord(
      driver.reload(options),
      () => "Page.reload"
    )
  handle.goBack = (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }) =>
    InternalStepRecorder.withRecord(
      driver.goBack(options),
      () => "Page.goBack"
    )
  handle.goForward = (options?: {
    readonly waitUntil?: Frame.WaitUntil | undefined
  }) =>
    InternalStepRecorder.withRecord(
      driver.goForward(options),
      () => "Page.goForward"
    )
  handle.setViewport = (viewport: Page.Viewport) =>
    InternalStepRecorder.withRecord(
      driver.setViewport(viewport),
      () => `Page.setViewport(${viewport.width}x${viewport.height})`
    )
  handle.setExtraHeaders = (headers: Page.HeadersInput) =>
    InternalStepRecorder.withRecord(
      driver.setExtraHeaders(headers),
      () => "Page.setExtraHeaders"
    )
  handle.screenshot =
    ((arg0?: any, arg1?: any) =>
      isLocator(arg0) ? driver.mainFrame.screenshot(arg0, arg1) : driver.screenshot(arg0)) as Page.Page["screenshot"]
  handle.pdf = driver.pdf
  handle.bringToFront = InternalStepRecorder.withRecord(
    driver.bringToFront,
    () => "Page.bringToFront"
  )
  handle.addInitScript = driver.addInitScript
  handle.addRoute = driver.addRoute
  handle.onDialog = driver.onDialog
  handle.onEvent = onEvent
  handle.onPopup = <R = never>(
    handler: (popup: Page.Page) => Effect.Effect<void, never, R>
  ) => onEvent("popup", handler)
  handle.events = driver.events
  handle.subscribe = driver.subscribe
  handle.expectEvent = expectEvent
  handle.failOnPageError = failOnPageError
  handle.withPopup = withPopup
  handle.withDownload = withDownload
  handle.withFileChooser = withFileChooser

  return page
}

const makeTabsHandle = (
  newPage: Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope>
): Effect.Effect<Page.Tabs, never, Scope.Scope> =>
  Effect.map(
    RcMap.make({
      lookup: (_name: string) => newPage,
      idleTimeToLive: Duration.infinity
    }),
    (tabMap): Page.Tabs =>
      Object.assign(Object.create(TabsProto), {
        [InternalServices.TabsTypeId]: InternalServices.TabsTypeId,
        get: (name: string) => Effect.scoped(RcMap.get(tabMap, name)),
        invalidate: (name: string) => RcMap.invalidate(tabMap, name)
      })
  )

/** @internal */
export const makeBrowserContextHandle = (
  driver: InternalDrivers.BrowserContextDriver
): BrowserContext.BrowserContext => {
  const handle: Record<PropertyKey, unknown> = Object.create(BrowserContextProto)
  handle[InternalServices.BrowserContextTypeId] = InternalServices.BrowserContextTypeId
  handle[InternalDrivers.ContextDriverSymbol] = driver
  handle.id = driver.id
  handle.isDefault = driver.isDefault
  handle.baseUrl = driver.baseUrl
  Object.defineProperty(handle, "browser", {
    get: () => driver.browser,
    enumerable: true
  })
  handle.pages = driver.pageInfos
  handle.newPage = driver.newPage
  handle.makeTabs = makeTabsHandle(driver.newPage)
  handle.addRoute = driver.addRoute
  handle.addInitScript = driver.addInitScript
  handle.cookies = driver.cookies
  handle.setCookies = driver.setCookies
  handle.clearCookies = driver.clearCookies
  handle.grantPermissions = driver.grantPermissions
  handle.clearPermissions = driver.clearPermissions
  handle.storageState = driver.storageState
  handle.applyStorageState = driver.applyStorageState
  const context = handle as unknown as BrowserContext.BrowserContext
  handle.request = InternalHttpClient.wrapContextHttpClient(InternalHttpClient.ambientHttpClient, context)
  return context
}

const makeSessionsHandle = (
  newContext: (
    options?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>,
  lookupOrConfigs?:
    | ((name: string) => BrowserContext.ContextOptions | undefined)
    | Readonly<Record<string, BrowserContext.ContextOptions>>
    | undefined
): Effect.Effect<Browser.Sessions<any>, never, Scope.Scope> =>
  Effect.gen(function*() {
    const resolveOptions = (name: string): BrowserContext.ContextOptions | undefined => {
      if (lookupOrConfigs === undefined) return undefined
      if (typeof lookupOrConfigs === "function") return lookupOrConfigs(name)
      return Object.hasOwn(lookupOrConfigs, name) ? lookupOrConfigs[name] : undefined
    }

    const contextMap = yield* RcMap.make({
      lookup: (name: string) => newContext(resolveOptions(name)),
      idleTimeToLive: Duration.infinity
    })

    const pageMap = yield* RcMap.make({
      lookup: (name: string) =>
        Effect.flatMap(
          RcMap.get(contextMap, name),
          (ctx) => ctx.newPage
        ),
      idleTimeToLive: Duration.infinity
    })

    return Object.assign(Object.create(SessionsProto), {
      [InternalServices.SessionsTypeId]: InternalServices.SessionsTypeId,
      context: (name: string) => Effect.scoped(RcMap.get(contextMap, name)),
      page: (name: string) => Effect.scoped(RcMap.get(pageMap, name)),
      invalidate: (name: string) =>
        RcMap.invalidate(pageMap, name).pipe(Effect.andThen(RcMap.invalidate(contextMap, name)))
    })
  })

const makeBrowserHandle = (driver: InternalDrivers.BrowserDriver): Browser.Browser => {
  const handle: Record<PropertyKey, unknown> = Object.create(BrowserProto)
  handle[InternalServices.BrowserTypeId] = InternalServices.BrowserTypeId
  handle[InternalDrivers.BrowserDriverSymbol] = driver
  handle.version = driver.version
  handle.defaultContext = driver.defaultContext
  handle.contexts = driver.contextInfos
  handle.newContext = driver.newContext
  handle.newPage = driver.newPage
  handle.makeSessions = ((
    lookupOrConfigs?:
      | ((name: string) => BrowserContext.ContextOptions | undefined)
      | Readonly<Record<string, BrowserContext.ContextOptions>>
      | undefined
  ) => makeSessionsHandle(driver.newContext, lookupOrConfigs)) as Browser.Browser["makeSessions"]
  handle.withDefaultContext = driver.withDefaultContext
  handle.withContextSetup = driver.withContextSetup
  handle.withPageSetup = driver.withPageSetup
  return handle as unknown as Browser.Browser
}

/** @internal */
export const makeBrowserPoolHandle = (driver: InternalDrivers.BrowserPoolDriver): BrowserPool.BrowserPool => {
  const handle: Record<PropertyKey, unknown> = Object.create(BrowserPoolProto)
  handle[InternalServices.BrowserPoolTypeId] = InternalServices.BrowserPoolTypeId
  handle.stats = driver.stats
  handle.get = driver.get
  handle.invalidate = driver.invalidate
  handle.newPage = driver.newPage
  handle.newContext = driver.newContext
  handle.withDefaultContext = driver.withDefaultContext
  handle.withContextSetup = driver.withContextSetup
  handle.withPageSetup = driver.withPageSetup
  return handle as unknown as BrowserPool.BrowserPool
}

/** @internal */
export const wrapContextHandle = (
  base: BrowserContext.BrowserContext,
  options: {
    readonly getBrowser?: (() => Browser.Browser) | undefined
    readonly pageSetups?: ReadonlyArray<InternalDrivers.PageSetupEffect> | undefined
  }
): BrowserContext.BrowserContext => {
  const pageSetups = options.pageSetups ?? []
  const getBrowser = options.getBrowser
  if (getBrowser === undefined && pageSetups.length === 0) return base
  const baseDriver = InternalDrivers.getContextDriverOption(base)
  if (baseDriver !== undefined) {
    const newPage = pageSetups.length === 0
      ? baseDriver.newPage
      : InternalLifecycle.isolateScope(
        Effect.tap(baseDriver.newPage, (page) => InternalDrivers.runPageSetups(page, pageSetups))
      )
    const wrappedDriver: InternalDrivers.BrowserContextDriver = {
      ...baseDriver,
      get browser() {
        return getBrowser !== undefined ? getBrowser() : baseDriver.browser
      },
      newPage
    }
    return makeBrowserContextHandle(wrappedDriver)
  }
  const newPage = pageSetups.length === 0
    ? base.newPage
    : InternalLifecycle.isolateScope(
      Effect.tap(base.newPage, (page) => InternalDrivers.runPageSetups(page, pageSetups))
    )
  const wrapped: Record<PropertyKey, unknown> = Object.create(BrowserContextProto)
  Object.assign(wrapped, base, {
    newPage,
    makeTabs: makeTabsHandle(newPage)
  })
  if (getBrowser !== undefined) {
    Object.defineProperty(wrapped, "browser", {
      get: getBrowser,
      enumerable: true
    })
  }
  return wrapped as unknown as BrowserContext.BrowserContext
}

/** @internal */
export interface BrowserViewConfig {
  readonly defaultContext?: BrowserContext.ContextOptions | undefined
  readonly contextSetups: ReadonlyArray<InternalDrivers.ContextSetupEffect>
  readonly pageSetups: ReadonlyArray<InternalDrivers.PageSetupEffect>
}

/** @internal */
export const makeBrowserView = (options: {
  readonly version: Effect.Effect<Browser.BrowserVersion, BrowserError.BrowserError>
  readonly defaultContext: BrowserContext.BrowserContext
  readonly contextInfos: Effect.Effect<ReadonlyArray<InternalDrivers.ContextInfoRecord>, BrowserError.BrowserError>
  readonly createContext: (
    view: Browser.Browser,
    config: BrowserViewConfig,
    contextOptions?: BrowserContext.ContextOptions | undefined
  ) => Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope>
  readonly cdpClient?: CdpClient.CdpClient | undefined
  readonly bidiClient?: BidiClient.BidiClient | undefined
}): Browser.Browser => {
  const build = (config: BrowserViewConfig, isBase: boolean): Browser.Browser => {
    let view!: Browser.Browser

    const newContext = (
      contextOptions?: BrowserContext.ContextOptions | undefined
    ): Effect.Effect<BrowserContext.BrowserContext, BrowserError.BrowserError, Scope.Scope> =>
      options.createContext(view, config, contextOptions)

    const newPage: InternalDrivers.BrowserDriver["newPage"] = ((
      urlOrOptions?: string | BrowserContext.ContextOptions | undefined,
      maybeOptions?: InternalDrivers.NavigatePageOptions | undefined
    ): Effect.Effect<Page.Page, BrowserError.BrowserError, Scope.Scope> => {
      const targetUrl = typeof urlOrOptions === "string" ? urlOrOptions : undefined
      const { contextOptions, gotoOptions } = targetUrl !== undefined
        ? InternalDrivers.splitNavigateOptions(maybeOptions)
        : { contextOptions: urlOrOptions as BrowserContext.ContextOptions | undefined, gotoOptions: undefined }
      return InternalLifecycle.isolateScope(
        Effect.gen(function*() {
          const ctx = yield* newContext(contextOptions)
          const page = yield* ctx.newPage
          if (targetUrl !== undefined) {
            const pageDriver = InternalDrivers.getPageDriverOption(page)
            yield* pageDriver !== undefined
              ? pageDriver.goto(targetUrl, gotoOptions)
              : page.goto(targetUrl, gotoOptions)
          }
          return page
        })
      )
    }) as InternalDrivers.BrowserDriver["newPage"]

    const defaultContext = isBase && config.pageSetups.length === 0
      ? options.defaultContext
      : wrapContextHandle(options.defaultContext, {
        getBrowser: () => view,
        pageSetups: config.pageSetups
      })

    const driver: InternalDrivers.BrowserDriver = {
      version: options.version,
      defaultContext,
      contextInfos: options.contextInfos,
      newContext,
      newPage,
      withDefaultContext: (defaults) =>
        build(
          {
            ...config,
            defaultContext: InternalDrivers.mergeContextOptions(config.defaultContext, defaults)
          },
          false
        ),
      withContextSetup: (setup) =>
        build(
          {
            ...config,
            contextSetups: [...config.contextSetups, setup]
          },
          false
        ),
      withPageSetup: (setup) =>
        build(
          {
            ...config,
            pageSetups: [...config.pageSetups, setup]
          },
          false
        ),
      ...(options.cdpClient !== undefined ? { cdpClient: options.cdpClient } : {}),
      ...(options.bidiClient !== undefined ? { bidiClient: options.bidiClient } : {})
    }

    view = makeBrowserHandle(driver)
    return view
  }

  return build({ contextSetups: [], pageSetups: [] }, true)
}
