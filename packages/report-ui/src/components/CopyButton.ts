import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import { CheckIcon, CopyIcon } from "./Icons.ts"

const CopyMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  ResetCopied: {}
})

class CopyTextCommand extends Command.Service<CopyTextCommand>()("report-ui/CopyText", {
  args: { text: Schema.String },
  success: CopyMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(
      Effect.fnUntraced(function*({ text }: { readonly text: string }) {
        yield* Effect.tryPromise({
          try: () => navigator.clipboard.writeText(text),
          catch: () => undefined
        }).pipe(Effect.ignore)
        yield* Effect.sleep("1.5 seconds")
        return CopyMessage.ResetCopied()
      })
    )
  )
}

export const CopyButton = Html.component({
  name: "CopyButton",
  props: Schema.Struct({
    text: Schema.String,
    label: Schema.String
  }),
  model: Schema.Struct({
    copied: Schema.Boolean
  }),
  message: CopyMessage
}).make({
  init: () => ({ copied: false }),
  update: {
    ClickedCopy: ($) => $.evolve({ copied: true }).run(CopyTextCommand.make({ text: $.props.text })),
    ResetCopied: ($) => $.evolve({ copied: false })
  },
  view: (h, model) =>
    h.button
      .class(model.copied ? "copy-btn is-copied" : "copy-btn")
      .attrs({
        type: "button",
        "aria-label": model.copied ? "Copied" : h.props.label,
        title: model.copied ? "Copied" : h.props.label
      })
      .on("click", CopyMessage.ClickedCopy())
      .children(model.copied ? CheckIcon(h) : CopyIcon(h))
}).pipe(Component.provide(CopyTextCommand.layer))
