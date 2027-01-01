import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import { MoonIcon, SunIcon } from "./Icons.ts"

const ThemeMessage = UiSchema.TaggedEnum({
  ClickedToggle: {}
})

const layerBrowserStorage: Layer.Layer<KeyValueStore.KeyValueStore> = Layer.unwrap(
  Effect.sync(() => {
    if (typeof window !== "undefined") {
      try {
        const storage = window.localStorage
        if (typeof storage?.getItem === "function") {
          return KeyValueStore.layerStorage(() => storage)
        }
      } catch {
        // Storage may be unavailable in private browsing contexts.
      }
    }
    return KeyValueStore.layerMemory
  })
)

class ToggleThemeCommand extends Command.Service<ToggleThemeCommand>()("docs/ToggleTheme", {
  args: {},
  success: Schema.Void
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const store = yield* KeyValueStore.KeyValueStore
      return Effect.fnUntraced(function*() {
        const next = yield* Effect.sync(() => {
          const root = document.documentElement
          const current = root.dataset.theme === "dark" ? "dark" : "light"
          const toggled = current === "dark" ? "light" : "dark"
          root.dataset.theme = toggled
          root.style.colorScheme = toggled
          return toggled
        })
        yield* store.set("kurogo-docs-theme", next).pipe(Effect.ignore)
      })
    })
  ).pipe(Layer.provide(layerBrowserStorage))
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
