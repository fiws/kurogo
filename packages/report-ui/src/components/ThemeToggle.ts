import * as Effect from "effect/Effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import { MoonIcon, SunIcon } from "./Icons.ts"

export const THEME_STORAGE_KEY = "kurogo-report-theme"

const ThemeMessage = UiSchema.TaggedEnum({
  ClickedToggle: {}
})

class ToggleThemeCommand extends Command.Service<ToggleThemeCommand>()("report-ui/ToggleTheme", {
  args: {},
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const store = yield* KeyValueStore.KeyValueStore
      return Effect.fnUntraced(function*() {
        const next = yield* Effect.sync(() => {
          if (typeof document === "undefined") return "dark" as const
          const root = document.documentElement
          const current = root.dataset.theme === "dark" ? "dark" : "light"
          const toggled = current === "dark" ? "light" : "dark"
          root.dataset.theme = toggled
          root.style.colorScheme = toggled
          return toggled
        })
        yield* store.set(THEME_STORAGE_KEY, next).pipe(Effect.ignore)
      })
    })
  )
}

export const ThemeToggle = Html.component({
  name: "ThemeToggle",
  model: Schema.Struct({}),
  message: ThemeMessage
}).make({
  init: () => ({}),
  update: {
    ClickedToggle: ($) => $.run(ToggleThemeCommand.make({}).pipe(Command.asNoop))
  },
  view: (h) =>
    h.button
      .class("icon-btn theme-toggle")
      .attrs({
        type: "button",
        "aria-label": "Toggle color theme",
        title: "Toggle color theme"
      })
      .on("click", ThemeMessage.ClickedToggle())
      .children(SunIcon(h), MoonIcon(h))
}).pipe(Component.provide(ToggleThemeCommand.layer))
