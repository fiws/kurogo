import { Effect } from "effect"
import * as Assert from "effect/testing/Assert"
import { Locator } from "kurogo"
import { Play, PlayFixture, Spec } from "kurogo/testing"

const ChromiumPool = PlayFixture.chromium({
  sandbox: !process.env.CI,
  defaultContext: { userAgent: "KurogoSmoke/1.0" }
})

const SmokePlay = PlayFixture.open({
  failOnPageError: true,
  viewport: { width: 800, height: 600 }
})

export const chromiumSmokeSpec = Spec.suite("Chromium smoke", [
  Spec.suite("explicit viewport override", [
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

        const size = yield* play.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
        Assert.equals(size, { width: 800, height: 600 })

        yield* play.expect(count).toHaveText("0")
        yield* play.click(button)
        yield* play.expect(count).toHaveText("1")

        const screenshot = yield* play.page.screenshot()
        Assert.greaterThan(screenshot.byteLength, 0)
      }))
  ]).pipe(Spec.provide(SmokePlay)),

  Spec.suite("default desktop viewport", [
    Spec.test("defaults to 1280x720 while preserving sibling defaultContext options", () =>
      Effect.gen(function*() {
        const play = yield* Play.Play
        const info = yield* play.page.evaluate(() => ({
          width: window.innerWidth,
          height: window.innerHeight,
          userAgent: navigator.userAgent
        }))
        Assert.equals(
          { width: info.width, height: info.height },
          { width: PlayFixture.defaultViewport.width, height: PlayFixture.defaultViewport.height }
        )
        Assert.strictEquals(info.userAgent, "KurogoSmoke/1.0")
      }))
  ]).pipe(Spec.provide(PlayFixture.open({ failOnPageError: true })))
]).pipe(
  Spec.provide(ChromiumPool),
  Spec.priority(50)
)

export default chromiumSmokeSpec
