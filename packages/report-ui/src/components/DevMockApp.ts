import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Command from "effect/ui/Command"
import * as Component from "effect/ui/Component"
import * as Html from "effect/ui/html/Html"
import * as UiSchema from "effect/ui/UiSchema"
import { ReportTag } from "../domain/ReportModels.ts"
import { getMockReportBundle, MockScenarioId } from "../services/MockReportData.ts"
import { ReportDataSource } from "../services/ReportDataSource.ts"
import { ReportApp } from "./ReportApp.ts"

const DevMockMessage = UiSchema.TaggedEnum({
  ChangedScenario: { scenario: MockScenarioId },
  AppliedScenario: { scenario: MockScenarioId }
})

class SwitchMockScenarioCommand extends Command.Service<SwitchMockScenarioCommand>()(
  "report-ui/SwitchMockScenario",
  {
    args: { scenario: MockScenarioId },
    success: DevMockMessage,
    invalidates: () => [ReportTag]
  }
) {}

const DevMockLayers = Layer.unwrap(
  Effect.gen(function*() {
    const scenarioRef = yield* Ref.make<MockScenarioId>("mixed")

    const dataLayer = Layer.succeed(
      ReportDataSource,
      ReportDataSource.of({
        loadReport: () => Ref.get(scenarioRef).pipe(Effect.map(getMockReportBundle)),
        loadArtifact: (artifactKey, mediaType) =>
          Ref.get(scenarioRef).pipe(
            Effect.map((scenario) => {
              const bundle = getMockReportBundle(scenario)
              const found = bundle.artifacts?.[artifactKey]
              return found ?? {
                _tag: "Unavailable",
                mediaType,
                reason: `Mock artifact not bundled for key "${artifactKey}"`
              }
            })
          )
      })
    )

    const commandLayer = SwitchMockScenarioCommand.toLayer(
      Effect.succeed(({ scenario }) =>
        Ref.set(scenarioRef, scenario).pipe(
          Effect.as(DevMockMessage.AppliedScenario({ scenario }))
        )
      )
    )

    return Layer.mergeAll(dataLayer, commandLayer)
  })
)

export const DevMockApp = Html.component({
  name: "DevMockApp",
  model: Schema.Struct({
    scenario: MockScenarioId
  }),
  message: DevMockMessage
}).make({
  init: () => ({ scenario: "mixed" as const }),
  update: {
    ChangedScenario: ($, { scenario }) =>
      $.model.scenario === scenario
        ? $.model
        : $.run(SwitchMockScenarioCommand.make({ scenario })),
    AppliedScenario: ($, { scenario }) => $.evolve({ scenario })
  },
  view: (h, model) =>
    h.div.class("dev-mock-root").children(
      ReportApp(h, { key: `report-${model.scenario}`, props: {} }),
      h.div.class("mock-switcher").children(
        h.span.class("mock-badge").children("MOCK"),
        h.select
          .class("mock-select")
          .attr("aria-label", "Mock report scenario")
          .value(model.scenario)
          .on("change", ({ value }) => {
            const scenario: MockScenarioId = value === "all-passed" || value === "pre-run-failure"
              ? value
              : "mixed"
            return DevMockMessage.ChangedScenario({ scenario })
          })
          .children(
            h.option.attr("value", "mixed").children("Mixed suite (15)"),
            h.option.attr("value", "all-passed").children("All passed (4)"),
            h.option.attr("value", "pre-run-failure").children("Pre-run failure")
          )
      )
    )
}).pipe(Component.provide(DevMockLayers))
