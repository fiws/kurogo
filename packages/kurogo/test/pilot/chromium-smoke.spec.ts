import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Locator } from "kurogo"
import { Play, PlayFixture, Spec } from "kurogo/testing"

const ChromiumPool = PlayFixture.chromium({
  sandbox: !process.env.CI
})

const SmokePlay = PlayFixture.open({
  failOnPageError: true,
  viewport: { width: 800, height: 600 }
})

export const chromiumSmokeSpec = Spec.suite("Chromium smoke", [
  Spec.test("loads content, handles click, and captures screenshot", () =>
    Effect.gen(function*() {
      const play = yield* Play.Play
      const button = Locator.role("button", { name: "Increment" })
      const count = Locator.css("#count")

      yield* play.setContent(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>kurogo smoke</title></head>
  <body>
    <button type="button">Increment</button>
    <p id="count">0</p>
    <script>
      let n = 0
      document.querySelector("button").addEventListener("click", () => {
        document.querySelector("#count").textContent = String(++n)
      })
    </script>
  </body>
</html>`)

      yield* play.expect(count).toHaveText("0")
      yield* play.click(button)
      yield* play.expect(count).toHaveText("1")

      const screenshot = yield* play.page.screenshot()
      Assert.greaterThan(screenshot.byteLength, 0)
    }))
]).pipe(
  Spec.provide(SmokePlay),
  Spec.provide(ChromiumPool),
  Spec.priority(50)
)

export default chromiumSmokeSpec
