import { NodeServices } from "@effect/platform-node"
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, PlatformError, Scope, Stream } from "effect"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Browser, BrowserError, Download, FileChooser, Locator, type Page } from "kurogo"
import { Chromium, Firefox } from "kurogo/browsers"
import { Expect, Fixture, Play, Spec } from "kurogo/testing"
import * as NodeFs from "node:fs"
import * as NodePath from "node:path"
import {
  expectBrowserReason,
  getLocatorOp,
  makeBidiHandshakeWebSocketLayer,
  makeCdpFrameTree,
  makeLocalHttpServer,
  makeMockBidiBrowser,
  makeMockBrowser,
  makeMockChildProcessHandle,
  makeMockExecutableFs
} from "./fixtures.ts"

const makeMemoryFs = (initialFiles: Readonly<Record<string, Uint8Array | string>> = {}) => {
  const encoder = new TextEncoder()
  const files = new Map<string, Uint8Array>()
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k, typeof v === "string" ? encoder.encode(v) : v)
  }
  const createdDirs: Array<string> = []
  const copied: Array<{ readonly from: string; readonly to: string }> = []
  const removed: Array<string> = []

  const fs = FileSystem.makeNoop({
    exists: (path) => Effect.succeed(files.has(path)),
    readFile: (path) => {
      const data = files.get(path)
      return data !== undefined
        ? Effect.succeed(data)
        : Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path
          })
        )
    },
    stream: (path) => {
      const data = files.get(path)
      if (data === undefined) {
        return Stream.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "stream",
            pathOrDescriptor: path
          })
        )
      }
      const mid = Math.max(1, Math.floor(data.length / 2))
      return data.length <= 1
        ? Stream.make(data)
        : Stream.make(data.subarray(0, mid), data.subarray(mid))
    },
    makeDirectory: (path) =>
      Effect.sync(() => {
        createdDirs.push(path)
      }),
    copyFile: (from, to) =>
      Effect.suspend(() => {
        const data = files.get(from)
        if (data === undefined) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: from
            })
          )
        }
        files.set(to, data.slice())
        copied.push({ from, to })
        return Effect.void
      }),
    remove: (path) =>
      Effect.sync(() => {
        removed.push(path)
        files.delete(path)
      })
  })

  return { fs, files, createdDirs, copied, removed }
}

const hasLocalExecutable = (envKeys: ReadonlyArray<string>, candidates: ReadonlyArray<string>): boolean => {
  for (const key of envKeys) {
    const val = process.env[key]
    if (val !== undefined && val.length > 0 && NodeFs.existsSync(val)) return true
  }
  for (const candidate of candidates) {
    if (NodeFs.existsSync(candidate)) return true
  }
  return false
}

const HAS_CHROMIUM = hasLocalExecutable(
  ["CHROME_PATH", "CHROMIUM_PATH", "GOOGLE_CHROME_BIN"],
  [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  ]
)

const HAS_FIREFOX = hasLocalExecutable(
  ["FIREFOX_PATH", "FIREFOX_BIN"],
  [
    "/usr/bin/firefox",
    "/usr/bin/firefox-esr",
    "/snap/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox"
  ]
)

const FILE_SUMMARIZE_SCRIPT = `
  async function summarize(files) {
    const out = [];
    for (const f of Array.from(files || [])) {
      out.push(f.name + "|" + f.type + "|" + (await f.text()));
    }
    return out.length === 0 ? "empty" : out.join(";");
  }
`

const renderFileInputPage = (inputId: string, outId: string, multiple = false): string =>
  `<!doctype html><html><body>
    <input id="${inputId}" type="file"${multiple ? " multiple" : ""} />
    <div id="${outId}">none</div>
    <script>
      ${FILE_SUMMARIZE_SCRIPT}
      const inp = document.getElementById(${JSON.stringify(inputId)});
      inp.addEventListener("change", async () => {
        document.getElementById(${JSON.stringify(outId)}).textContent = await summarize(inp.files);
      });
    </script>
  </body></html>`

const makeLiveDownloadFixtureServer = (options: {
  readonly downloadFilename: string
  readonly downloadBody: string
  readonly blankHref: string
  readonly blankFilename?: string | undefined
  readonly blankBody?: string | undefined
  readonly iframeDownloadHref: string
  readonly iframeDownloadFilename?: string | undefined
  readonly iframeDownloadBody?: string | undefined
  readonly slowFilename: string
  readonly iframeId: string
  readonly frameInputId: string
  readonly frameOutId: string
  readonly frameMultiple?: boolean | undefined
  readonly oopifUrl?: string | undefined
}) =>
  makeLocalHttpServer((req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${options.downloadFilename}"`
      })
      res.end(options.downloadBody)
      return
    }
    if (req.url === "/download-blank" && options.blankFilename !== undefined) {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${options.blankFilename}"`
      })
      res.end(options.blankBody ?? "")
      return
    }
    if (req.url === "/download-iframe" && options.iframeDownloadFilename !== undefined) {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": `attachment; filename="${options.iframeDownloadFilename}"`
      })
      res.end(options.iframeDownloadBody ?? "")
      return
    }
    if (req.url === "/slow") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="${options.slowFilename}"`,
        "content-length": "10000000"
      })
      res.write(Buffer.alloc(1024, 65))
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(Buffer.alloc(64, 66))
      }, 250)
      res.on("close", () => clearInterval(timer))
      return
    }
    if (req.url === "/same-origin-frame") {
      res.writeHead(200, { "content-type": "text/html" })
      res.end(renderFileInputPage(options.frameInputId, options.frameOutId, options.frameMultiple === true))
      return
    }
    const oopifMarkup = options.oopifUrl !== undefined
      ? `<iframe id="oopif-iframe" src="${options.oopifUrl}" width="300" height="120"></iframe>`
      : ""
    res.writeHead(200, { "content-type": "text/html" })
    res.end(`<!doctype html><html><body>
      <a id="dl-link" href="/download">Download CSV</a>
      <a id="dl-blank" href="${options.blankHref}" target="_blank">Download Blank</a>
      <button id="dl-iframe-btn" type="button">Download Hidden Iframe</button>
      <a id="dl-slow" href="/slow">Download Slow</a>
      <input id="single-input" type="file" />
      <input id="multi-input" type="file" multiple />
      <button id="offdom-btn" type="button">Pick Off-DOM</button>
      <div id="single-out">none</div>
      <div id="multi-out">none</div>
      <div id="offdom-out">none</div>
      <iframe id="${options.iframeId}" src="/same-origin-frame"></iframe>
      ${oopifMarkup}
      <script>
        ${FILE_SUMMARIZE_SCRIPT}
        const sInp = document.getElementById("single-input");
        sInp.addEventListener("change", async () => {
          document.getElementById("single-out").textContent = await summarize(sInp.files);
        });
        const mInp = document.getElementById("multi-input");
        mInp.addEventListener("change", async () => {
          document.getElementById("multi-out").textContent = await summarize(mInp.files);
        });
        document.getElementById("offdom-btn").addEventListener("click", () => {
          const dyn = document.createElement("input");
          dyn.type = "file";
          dyn.multiple = true;
          dyn.addEventListener("change", async () => {
            document.getElementById("offdom-out").textContent = await summarize(dyn.files);
          });
          dyn.click();
        });
        document.getElementById("dl-iframe-btn").addEventListener("click", () => {
          const f = document.createElement("iframe");
          f.style.display = "none";
          f.src = ${JSON.stringify(options.iframeDownloadHref)};
          document.body.appendChild(f);
        });
      </script>
    </body></html>`)
  })

const verifyBinaryFilePayloadRoundTrip = Effect.fnUntraced(function*(page: Page.Page, inputId: string) {
  yield* page.setInputFiles(Locator.css(`#${inputId}`), [
    {
      name: "résumé-日本語.bin",
      mimeType: "application/octet-stream",
      buffer: new Uint8Array([0x00, 0xff, 0x80, 0x7f, 0x01])
    },
    {
      name: "empty.bin",
      mimeType: "application/octet-stream",
      buffer: new Uint8Array(0)
    }
  ])
  const roundTrip = yield* page.evaluate(async (id: string) => {
    const inp = document.getElementById(id) as HTMLInputElement
    const files = Array.from(inp.files ?? [])
    const results = []
    for (const f of files) {
      const buf = Array.from(new Uint8Array(await f.arrayBuffer()))
      results.push({ name: f.name, type: f.type, bytes: buf })
    }
    return results
  }, inputId)
  Assert.equals(roundTrip, [
    { name: "résumé-日本語.bin", type: "application/octet-stream", bytes: [0, 255, 128, 127, 1] },
    { name: "empty.bin", type: "application/octet-stream", bytes: [] }
  ])
})

export default Spec.merge([
  Spec.suite("BrowserError.DownloadError", [
    Spec.testSync("supports isReason, isTransient === false, and message formatting", () => {
      const canceledWithName = new BrowserError.BrowserError({
        reason: new BrowserError.DownloadError({
          url: "https://example.com/report.csv",
          suggestedFilename: "report.csv",
          status: "canceled"
        })
      })
      Assert.isTrue(BrowserError.isBrowserError(canceledWithName))
      Assert.isTrue(BrowserError.isReason(canceledWithName, "DownloadError"))
      Assert.isTrue(BrowserError.isReason("DownloadError")(canceledWithName))
      Assert.isFalse(BrowserError.isTransient(canceledWithName))
      Assert.strictEquals(
        canceledWithName.message,
        "Download of \"report.csv\" (https://example.com/report.csv) was canceled"
      )

      const failedNoName = new BrowserError.BrowserError({
        reason: new BrowserError.DownloadError({
          url: "https://example.com/data.bin",
          status: "failed"
        })
      })
      Assert.strictEquals(failedNoName.message, "Download of https://example.com/data.bin failed")

      const customDesc = new BrowserError.BrowserError({
        reason: new BrowserError.DownloadError({
          url: "https://example.com/data.bin",
          suggestedFilename: "data.bin",
          status: "failed",
          description: "Disk full"
        })
      })
      Assert.strictEquals(customDesc.message, "Disk full")
    })
  ]),
  Spec.suite("CDP Downloads (mock)", [
    Spec.test("covers withDownload, path, bytes, text, stream, saveAs, remove, failure, cancel, expectEvent, and events", () =>
      Effect.gen(function*() {
        const mem = makeMemoryFs({
          "/downloads/guid-1": "id,name\n1,Ada\n",
          "/downloads/guid-2": "hello-pipe",
          "/downloads/guid-4": "from-expect",
          "/downloads/guid-5": "from-stream"
        })

        const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/downloads" })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const pageId = page.id

            // 1. page.withDownload + path / bytes / text / stream / saveAs (nested & bare) / remove / failure / cancel idempotency
            const res1 = yield* page.withDownload(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pageId,
                  guid: "guid-1",
                  url: "https://app.test/export.csv",
                  suggestedFilename: "report.csv"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-1",
                  totalBytes: 14,
                  receivedBytes: 14,
                  state: "completed",
                  filePath: "/downloads/guid-1"
                })
              }),
              (dl) =>
                Effect.gen(function*() {
                  Assert.isTrue(Download.isDownload(dl))
                  Assert.isFalse(Download.isDownload({}))
                  Assert.strictEquals(dl.id, "guid-1")
                  Assert.strictEquals(dl.url, "https://app.test/export.csv")
                  Assert.strictEquals(dl.suggestedFilename, "report.csv")
                  Assert.strictEquals(dl.page, page)
                  Assert.equals(dl.toJSON(), {
                    _id: "kurogo/Download",
                    id: "guid-1",
                    url: "https://app.test/export.csv",
                    suggestedFilename: "report.csv"
                  })

                  const p = yield* dl.path
                  Assert.strictEquals(p, "/downloads/guid-1")
                  Assert.isTrue(Option.isNone(yield* dl.failure))

                  const raw = yield* dl.bytes
                  Assert.strictEquals(new TextDecoder().decode(raw), "id,name\n1,Ada\n")
                  const txt = yield* dl.text
                  Assert.strictEquals(txt, "id,name\n1,Ada\n")

                  const chunks = yield* Stream.runCollect(dl.stream)
                  const joined = new TextDecoder().decode(
                    Uint8Array.from(Array.from(chunks).flatMap((c) => Array.from(c)))
                  )
                  Assert.strictEquals(joined, "id,name\n1,Ada\n")

                  // Nested directory saveAs creates parent dir
                  yield* dl.saveAs("/out/nested/dir/report.csv")
                  Assert.contains(mem.createdDirs, "/out/nested/dir")
                  Assert.strictEquals(
                    new TextDecoder().decode(mem.files.get("/out/nested/dir/report.csv")!),
                    "id,name\n1,Ada\n"
                  )

                  // Bare, relative dot, POSIX root, Windows drive root, and UNC share root destinations do NOT call makeDirectory
                  const dirsBeforeSpecial = mem.createdDirs.length
                  yield* dl.saveAs("bare-report.csv")
                  yield* dl.saveAs("./dot-report.csv")
                  yield* dl.saveAs("../parent-report.csv")
                  yield* dl.saveAs("/root-report.csv")
                  yield* dl.saveAs("C:\\drive-report.csv")
                  yield* dl.saveAs("\\\\server\\share\\unc-report.csv")
                  yield* dl.saveAs("\\\\server/share/mixed-unc.csv")
                  Assert.strictEquals(mem.createdDirs.length, dirsBeforeSpecial)
                  Assert.strictEquals(new TextDecoder().decode(mem.files.get("bare-report.csv")!), "id,name\n1,Ada\n")
                  Assert.strictEquals(new TextDecoder().decode(mem.files.get("./dot-report.csv")!), "id,name\n1,Ada\n")
                  Assert.strictEquals(
                    new TextDecoder().decode(mem.files.get("\\\\server\\share\\unc-report.csv")!),
                    "id,name\n1,Ada\n"
                  )

                  // Nested path inside a UNC share DOES create the subdirectory
                  yield* dl.saveAs("\\\\server\\share\\nested\\unc-nested.csv")
                  Assert.contains(mem.createdDirs, "\\\\server\\share\\nested")

                  // POSIX double-slash path is not misclassified as a Windows UNC root
                  yield* dl.saveAs("//tmp/dir/posix-double-slash.csv")
                  Assert.contains(mem.createdDirs, "//tmp/dir")

                  // Cancel on already-completed download is an idempotent no-op
                  yield* dl.cancel

                  // Remove deletes downloaded file
                  yield* dl.remove
                  Assert.contains(mem.removed, "/downloads/guid-1")
                  Assert.isFalse(mem.files.has("/downloads/guid-1"))
                  return txt
                })
            )
            Assert.strictEquals(res1, "id,name\n1,Ada\n")
            Assert.isUndefined((yield* mock.sentCommands).find((c) => c.method === "Browser.cancelDownload"))

            // 2. page.withDownload + predicate filtering + fallback path join (when ev.filePath omitted)
            const res2 = yield* page.withDownload(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pageId,
                  guid: "guid-skip",
                  url: "https://app.test/skip.txt",
                  suggestedFilename: "skip.txt"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-skip",
                  totalBytes: 4,
                  receivedBytes: 4,
                  state: "completed"
                })
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pageId,
                  guid: "guid-2",
                  url: "https://app.test/pipe.txt",
                  suggestedFilename: "wanted.txt"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-2",
                  totalBytes: 10,
                  receivedBytes: 10,
                  state: "completed"
                })
              }),
              (dl) => dl.text,
              { predicate: (d) => d.suggestedFilename === "wanted.txt" }
            )
            Assert.strictEquals(res2, "hello-pipe")

            // 3. Cancellation via dl.cancel + dl.failure = Option.some(DownloadError) + dl.remove no-op
            yield* page.withDownload(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pageId,
                  guid: "guid-3",
                  url: "https://app.test/slow.bin",
                  suggestedFilename: "slow.bin"
                })
              }),
              (dl) =>
                Effect.gen(function*() {
                  yield* dl.cancel
                  mock.pushEvent("Browser.downloadProgress", {
                    guid: "guid-3",
                    totalBytes: 100,
                    receivedBytes: 10,
                    state: "canceled"
                  })
                  const failOpt = yield* dl.failure
                  Assert.isTrue(Option.isSome(failOpt))
                  if (Option.isSome(failOpt)) {
                    Assert.strictEquals(failOpt.value._tag, "DownloadError")
                    Assert.strictEquals(failOpt.value.status, "canceled")
                    Assert.strictEquals(failOpt.value.suggestedFilename, "slow.bin")
                  }
                  const pathErr = yield* dl.path.pipe(expectBrowserReason("DownloadError"))
                  Assert.strictEquals(pathErr.status, "canceled")
                  const removedBefore = mem.removed.length
                  yield* dl.remove
                  Assert.strictEquals(mem.removed.length, removedBefore)
                })
            )
            const cancelCmd = (yield* mock.sentCommands).find(
              (c) => c.method === "Browser.cancelDownload" && c.params?.guid === "guid-3"
            )
            Assert.defined(cancelCmd)

            // 4. page.expectEvent("download")
            const expectDl = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: pageId,
                  guid: "guid-4",
                  url: "https://app.test/expect.txt",
                  suggestedFilename: "expect.txt"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-4",
                  totalBytes: 11,
                  receivedBytes: 11,
                  state: "completed",
                  filePath: "/downloads/guid-4"
                })
              }),
              "download",
              (d) => d.suggestedFilename === "expect.txt"
            )
            Assert.strictEquals(yield* expectDl.text, "from-expect")

            // 5. page.events("download") lazy stream
            const streamFiber = yield* page.events("download").pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
            yield* Effect.yieldNow
            mock.pushEvent("Browser.downloadWillBegin", {
              frameId: pageId,
              guid: "guid-5",
              url: "https://app.test/stream.txt",
              suggestedFilename: "stream.txt"
            })
            mock.pushEvent("Browser.downloadProgress", {
              guid: "guid-5",
              totalBytes: 11,
              receivedBytes: 11,
              state: "completed",
              filePath: "/downloads/guid-5"
            })
            const streamed = yield* Fiber.join(streamFiber)
            Assert.strictEquals(streamed.length, 1)
            Assert.strictEquals(yield* streamed[0].text, "from-stream")
          })
        ).pipe(
          Effect.provide(mock.layer),
          Effect.provideService(FileSystem.FileSystem, mem.fs)
        )
      })),
    Spec.test("enforces remote acceptDownloads defaults, UnsupportedError without downloadsPath, and deny behavior", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()

        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser

          // Remote default context (no downloadsPath, no acceptDownloads) skips Browser.setDownloadBehavior
          const cmdsAfterBoot = yield* mock.sentCommands
          Assert.isUndefined(cmdsAfterBoot.find((c) => c.method === "Browser.setDownloadBehavior"))

          // Remote acceptDownloads: true without downloadsPath -> UnsupportedError
          const unsupportedErr = yield* Effect.scoped(browser.newContext({ acceptDownloads: true })).pipe(
            expectBrowserReason("UnsupportedError")
          )
          Assert.strictEquals(unsupportedErr.feature, "acceptDownloads")

          // acceptDownloads: false sends behavior: "deny", eventsEnabled: false
          yield* Effect.scoped(browser.newContext({ acceptDownloads: false }))
          const denyCmd = (yield* mock.sentCommands).find(
            (c) => c.method === "Browser.setDownloadBehavior" && c.params?.behavior === "deny"
          )
          Assert.defined(denyCmd)
          Assert.strictEquals(denyCmd?.params?.eventsEnabled, false)
        }).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("attributes <a target='_blank'> transient popup downloads and cancels in-progress downloads on trigger or handler exit", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage({ downloadsPath: "/ctx-dl" })
            const openerId = page.id
            const begin = (frameId: string, guid: string, filename: string) =>
              mock.pushEvent("Browser.downloadWillBegin", {
                frameId,
                guid,
                url: `https://app.test/${filename}`,
                suggestedFilename: filename
              })
            const hasCancel = (guid: string) =>
              Effect.map(
                mock.sentCommands,
                (cmds) => cmds.some((c) => c.method === "Browser.cancelDownload" && c.params?.guid === guid)
              )

            // <a target="_blank"> transient popup attribution via popupOpeners (popup destroyed before downloadWillBegin)
            const dl = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "popup-transient-1",
                    type: "page",
                    title: "",
                    url: "about:blank",
                    attached: false,
                    openerId,
                    browserContextId: "ctx-1",
                    canAccessOpener: false
                  }
                })
                mock.pushEvent("Target.targetDestroyed", { targetId: "popup-transient-1" })
                begin("popup-transient-1", "guid-blank", "blank.pdf")
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-blank",
                  totalBytes: 5,
                  receivedBytes: 5,
                  state: "completed",
                  filePath: "/ctx-dl/guid-blank"
                })
              }),
              "download"
            )
            Assert.strictEquals(dl.suggestedFilename, "blank.pdf")
            Assert.strictEquals(yield* dl.path, "/ctx-dl/guid-blank")

            // Trigger failure cancels already-acquired AND queued-but-unpolled in-progress downloads deterministically
            const triggerFailErr = yield* page.withDownload(
              Effect.scoped(
                Effect.gen(function*() {
                  const probe = yield* page.subscribe("download")
                  begin(openerId, "guid-trig-fail-1", "trig-fail-1.bin")
                  begin(openerId, "guid-trig-fail-2", "trig-fail-2.bin")
                  yield* Stream.runCollect(Stream.take(probe, 2))
                  return yield* Effect.fail("trigger-boom" as const)
                })
              ),
              (d) => d.path
            ).pipe(Effect.flip)
            Assert.strictEquals(triggerFailErr, "trigger-boom")
            Assert.isTrue(yield* hasCancel("guid-trig-fail-1"))
            Assert.isTrue(yield* hasCancel("guid-trig-fail-2"))

            // Trigger interruption cancels already-acquired/queued in-progress download deterministically
            const interruptGate = yield* Deferred.make<void>()
            const interruptFiber = yield* page.withDownload(
              Effect.scoped(
                Effect.gen(function*() {
                  const probe = yield* page.subscribe("download")
                  begin(openerId, "guid-trig-int", "trig-int.bin")
                  yield* Stream.runHead(probe)
                  yield* Deferred.succeed(interruptGate, undefined)
                  return yield* Effect.never
                })
              ),
              (d) => d.path
            ).pipe(Effect.forkChild)
            yield* Deferred.await(interruptGate)
            yield* Fiber.interrupt(interruptFiber)
            Assert.isTrue(yield* hasCancel("guid-trig-int"))

            // Handler early return without awaiting path cancels in-progress download
            const earlyResult = yield* page.withDownload(
              Effect.sync(() => {
                begin(openerId, "guid-handler-exit", "handler-exit.bin")
              }),
              () => Effect.succeed("returned-early")
            )
            Assert.strictEquals(earlyResult, "returned-early")
            Assert.isTrue(yield* hasCancel("guid-handler-exit"))

            // Handler failure while download is in progress cancels it
            const handlerFailErr = yield* page.withDownload(
              Effect.sync(() => {
                begin(openerId, "guid-handler-fail", "handler-fail.bin")
              }),
              () => Effect.fail("handler-boom" as const)
            ).pipe(Effect.flip)
            Assert.strictEquals(handlerFailErr, "handler-boom")
            Assert.isTrue(yield* hasCancel("guid-handler-fail"))
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("applies download timeout precedence and reports operation names", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(undefined, { defaultTimeout: "200 millis" })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage({ downloadsPath: "/ctx-dl" })
            const openerId = page.id

            // Timeout precedence: options.timeout > Browser.DefaultTimeout > browser defaultTimeout (200ms)
            const optTimeoutFiber = yield* page.withDownload(Effect.void, (d) => d.path, { timeout: "40 millis" }).pipe(
              Browser.withDefaultTimeout("500 millis"),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("50 millis")
            Assert.strictEquals((yield* Fiber.join(optTimeoutFiber)).duration, "40ms")

            const ambientTimeoutFiber = yield* page.withDownload(Effect.void, (d) => d.path).pipe(
              Browser.withDefaultTimeout("80 millis"),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("90 millis")
            Assert.strictEquals((yield* Fiber.join(ambientTimeoutFiber)).duration, "80ms")

            const defaultTimeoutFiber = yield* page.withDownload(Effect.void, (d) => d.path).pipe(
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("210 millis")
            Assert.strictEquals((yield* Fiber.join(defaultTimeoutFiber)).duration, "200ms")

            // page.expectEvent("download") honors browser-level defaultTimeout (200ms)
            const expectTimeoutFiber = yield* page.expectEvent(Effect.void, "download").pipe(
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("210 millis")
            Assert.strictEquals((yield* Fiber.join(expectTimeoutFiber)).duration, "200ms")

            // download.bytes / download.saveAs timeouts report exact operation names
            const mem = makeMemoryFs()
            const slowDl = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: openerId,
                  guid: "guid-op-timeout",
                  url: "https://app.test/op-timeout.bin",
                  suggestedFilename: "op-timeout.bin"
                })
              }),
              "download"
            )

            const bytesTimeoutFiber = yield* slowDl.bytes.pipe(
              Browser.withDefaultTimeout("50 millis"),
              Effect.provideService(FileSystem.FileSystem, mem.fs),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("60 millis")
            Assert.strictEquals((yield* Fiber.join(bytesTimeoutFiber)).operation, "Download.bytes")

            const saveAsTimeoutFiber = yield* slowDl.saveAs("/out/op-timeout.bin").pipe(
              Browser.withDefaultTimeout("50 millis"),
              Effect.provideService(FileSystem.FileSystem, mem.fs),
              expectBrowserReason("TimeoutError"),
              Effect.forkChild
            )
            yield* TestClock.adjust("60 millis")
            Assert.strictEquals((yield* Fiber.join(saveAsTimeoutFiber)).operation, "Download.saveAs")
          })
        ).pipe(Effect.provide(mock.layer))
      })).pipe(Spec.provide(Fixture.testClock())),
    Spec.test("fails in-progress downloads on context close while preserving started downloads across page close", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser()

        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser

          // BrowserContext close fails in-progress download Deferred with ClosedError({ target: "context" })
          const ctxCloseScope = yield* Scope.make()
          const ctxClose = yield* browser.newContext({ downloadsPath: "/ctx-close" }).pipe(Scope.provide(ctxCloseScope))
          const inProgressCtxDl = yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* ctxClose.newPage
              return yield* page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent("Browser.downloadWillBegin", {
                    frameId: page.id,
                    guid: "guid-ctx-close",
                    url: "https://app.test/ctx-close.bin",
                    suggestedFilename: "ctx-close.bin"
                  })
                }),
                "download"
              )
            })
          )

          const ctxAwaitFiber = yield* inProgressCtxDl.path.pipe(
            expectBrowserReason("ClosedError"),
            Effect.forkChild
          )
          yield* Effect.yieldNow
          yield* Scope.close(ctxCloseScope, Exit.void)
          Assert.strictEquals((yield* Fiber.join(ctxAwaitFiber)).target, "context")

          // Page close ends "download" stream without failing already-started Download Deferred
          yield* Effect.scoped(
            Effect.gen(function*() {
              const ctx = yield* browser.newContext({ downloadsPath: "/ctx-page-close" })
              const pageScope = yield* Scope.make()
              const page = yield* ctx.newPage.pipe(Scope.provide(pageScope))
              const startedDl = yield* page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent("Browser.downloadWillBegin", {
                    frameId: page.id,
                    guid: "guid-after-page-close",
                    url: "https://app.test/survives-page-close.bin",
                    suggestedFilename: "survives.bin"
                  })
                }),
                "download"
              )

              const streamCloseWaiter = yield* page.withDownload(Effect.void, (d) => d.path).pipe(
                expectBrowserReason("ClosedError"),
                Effect.forkChild
              )
              yield* Effect.yieldNow
              yield* Scope.close(pageScope, Exit.void)
              Assert.strictEquals((yield* Fiber.join(streamCloseWaiter)).target, "page")

              // Already-started download still completes cleanly after page closes
              const pathFiber = yield* startedDl.path.pipe(Effect.forkChild)
              yield* Effect.yieldNow
              mock.pushEvent("Browser.downloadProgress", {
                guid: "guid-after-page-close",
                totalBytes: 8,
                receivedBytes: 8,
                state: "completed",
                filePath: "/ctx-page-close/guid-after-page-close"
              })
              Assert.strictEquals(yield* Fiber.join(pathFiber), "/ctx-page-close/guid-after-page-close")
            })
          )
        }).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("handles transient popup without leaking dead pages, ephemeral hidden iframe downloads, browser close settlement, and FileSystem PlatformError wrapping", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/dl" })

        // 1. Transient <a target="_blank"> popup does NOT leak a dead page in ctx.pages + hidden <iframe src="/download">
        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({ downloadsPath: "/dl" })
            const page = yield* ctx.newPage
            const openerId = page.id
            const ctxId = ctx.id ?? "ctx-1"

            // Transient popup created and immediately destroyed (with downloadWillBegin on popup targetId)
            const popupDl = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Target.targetCreated", {
                  targetInfo: {
                    targetId: "popup-dead-1",
                    type: "page",
                    title: "",
                    url: "about:blank",
                    attached: false,
                    openerId,
                    browserContextId: ctxId,
                    canAccessOpener: false
                  }
                })
                mock.pushEvent("Target.targetDestroyed", { targetId: "popup-dead-1" })
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: "popup-dead-1",
                  guid: "guid-popup-noleak",
                  url: "https://app.test/noleak.csv",
                  suggestedFilename: "noleak.csv"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-popup-noleak",
                  totalBytes: 4,
                  receivedBytes: 4,
                  state: "completed",
                  filePath: "/dl/guid-popup-noleak"
                })
              }),
              "download"
            )
            Assert.strictEquals(popupDl.suggestedFilename, "noleak.csv")
            Assert.strictEquals(yield* popupDl.path, "/dl/guid-popup-noleak")
            // Let any background popup attach fiber settle and confirm ctx.pages has NO leaked dead popup
            yield* Effect.yieldNow
            const pagesAfterPopup = yield* ctx.pages
            Assert.strictEquals(pagesAfterPopup.length, 1)
            Assert.strictEquals(pagesAfterPopup[0].id, openerId)

            // Hidden <iframe src="/download"> with ephemeral unknown frameId and immediate downloadProgress
            const iframeDl = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: "ephemeral-hidden-iframe-1",
                  guid: "guid-hidden-iframe",
                  url: "https://app.test/iframe-dl.csv",
                  suggestedFilename: "iframe-dl.csv"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-hidden-iframe",
                  totalBytes: 7,
                  receivedBytes: 7,
                  state: "completed",
                  filePath: "/dl/guid-hidden-iframe"
                })
              }),
              "download"
            )
            Assert.strictEquals(iframeDl.suggestedFilename, "iframe-dl.csv")
            Assert.strictEquals(yield* iframeDl.path, "/dl/guid-hidden-iframe")

            // FileSystem PlatformError -> DownloadError wrapping (preserving cause) for bytes, stream, saveAs, remove
            const readErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "readFile",
              pathOrDescriptor: "/dl/guid-fs-err"
            })
            const streamErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "stream",
              pathOrDescriptor: "/dl/guid-fs-err"
            })
            const mkdirErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "makeDirectory",
              pathOrDescriptor: "/readonly/nested"
            })
            const copyErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: "/dl/guid-fs-err"
            })
            const removeErr = PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "remove",
              pathOrDescriptor: "/dl/guid-fs-err"
            })

            const failingFs = FileSystem.makeNoop({
              readFile: () => Effect.fail(readErr),
              stream: () => Stream.fail(streamErr),
              makeDirectory: () => Effect.fail(mkdirErr),
              copyFile: () => Effect.fail(copyErr),
              remove: () => Effect.fail(removeErr)
            })

            const fsDl = yield* page.expectEvent(
              Effect.sync(() => {
                mock.pushEvent("Browser.downloadWillBegin", {
                  frameId: openerId,
                  guid: "guid-fs-err",
                  url: "https://app.test/fs-err.bin",
                  suggestedFilename: "fs-err.bin"
                })
                mock.pushEvent("Browser.downloadProgress", {
                  guid: "guid-fs-err",
                  totalBytes: 3,
                  receivedBytes: 3,
                  state: "completed",
                  filePath: "/dl/guid-fs-err"
                })
              }),
              "download"
            )

            const bytesReason = yield* fsDl.bytes.pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            Assert.strictEquals(bytesReason.status, "failed")
            Assert.strictEquals(bytesReason.cause, readErr)

            const streamReason = yield* Stream.runCollect(fsDl.stream).pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            Assert.strictEquals(streamReason.status, "failed")
            Assert.strictEquals(streamReason.cause, streamErr)

            const saveAsMkdirReason = yield* fsDl.saveAs("/readonly/nested/file.bin").pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            Assert.strictEquals(saveAsMkdirReason.status, "failed")
            Assert.strictEquals(saveAsMkdirReason.cause, mkdirErr)

            const saveAsCopyReason = yield* fsDl.saveAs("bare-dest.bin").pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            Assert.strictEquals(saveAsCopyReason.status, "failed")
            Assert.strictEquals(saveAsCopyReason.cause, copyErr)

            const removeReason = yield* fsDl.remove.pipe(
              Effect.provideService(FileSystem.FileSystem, failingFs),
              expectBrowserReason("DownloadError")
            )
            Assert.strictEquals(removeReason.status, "failed")
            Assert.strictEquals(removeReason.cause, removeErr)
          })
        ).pipe(Effect.provide(mock.layer))

        // 2. Browser close settles in-progress downloads with ClosedError({ target: "browser" })
        const browserCloseMock = yield* makeMockBrowser(undefined, { downloadsPath: "/dl-browser-close" })
        const browserScope = yield* Scope.make()
        const browserEnv = yield* Layer.buildWithScope(browserCloseMock.layer, browserScope)
        const ctxScope = yield* Scope.make()
        const inProgressBrowserDl = yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext({ downloadsPath: "/dl-browser-close" }).pipe(Scope.provide(ctxScope))
          return yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* ctx.newPage
              return yield* page.expectEvent(
                Effect.sync(() => {
                  browserCloseMock.pushEvent("Browser.downloadWillBegin", {
                    frameId: page.id,
                    guid: "guid-browser-close",
                    url: "https://app.test/browser-close.bin",
                    suggestedFilename: "browser-close.bin"
                  })
                }),
                "download"
              )
            })
          )
        }).pipe(Effect.provide(browserEnv))

        const browserAwaitFiber = yield* inProgressBrowserDl.path.pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* Scope.close(browserScope, Exit.void)
        const browserClosedErr = yield* Fiber.join(browserAwaitFiber)
        Assert.strictEquals(browserClosedErr.target, "browser")
        yield* Scope.close(ctxScope, Exit.void)
      }))
  ]),
  Spec.suite("CDP File Choosers & In-Memory FilePayload (mock)", [
    Spec.test("covers FileChooser.withFileChooser (shorthand & handler), setFiles (paths, FilePayload, []), ref-counted setInterceptFileChooserDialog, guards, and child iframe parentFrame", () =>
      Effect.gen(function*() {
        const injectedPayloads: Array<unknown> = []
        const releasedObjects: Array<string> = []

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Page.getFrameTree") {
            return {
              result: makeCdpFrameTree(
                { id: "frame-main", loaderId: "l-main", url: "https://app.test/" },
                [{
                  frame: {
                    id: "frame-child",
                    parentId: "frame-main",
                    loaderId: "l-child",
                    name: "upload-iframe",
                    url: "https://app.test/upload"
                  }
                }]
              )
            }
          }
          if (cmd.method === "DOM.resolveNode") {
            return { result: { object: { type: "object", objectId: `node-obj-${cmd.params?.backendNodeId}` } } }
          }
          if (cmd.method === "Runtime.releaseObject") {
            releasedObjects.push(String(cmd.params?.objectId ?? ""))
            return { result: {} }
          }
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (decl.includes("DataTransferCtor")) {
              const args = cmd.params?.arguments as ReadonlyArray<{ readonly value?: unknown }> | undefined
              injectedPayloads.push(args?.[0]?.value)
              return { result: { result: { type: "object", value: { status: "ok" } } } }
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const sessionId = (yield* Chromium.cdpSession(page)).sessionId

            // 1. Shorthand page.withFileChooser with path + verify ref-counted intercept stays enabled across setFiles and disables after scope closes
            const cmdsBefore = (yield* mock.sentCommands).length
            yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent(
                  "Page.fileChooserOpened",
                  { frameId: "frame-main", mode: "selectSingle", backendNodeId: 101 },
                  sessionId
                )
              }),
              "/tmp/a.txt"
            )

            const cmds1 = (yield* mock.sentCommands).slice(cmdsBefore)
            const interceptIdxs = cmds1
              .map((c, idx) => ({ c, idx }))
              .filter(({ c }) => c.method === "Page.setInterceptFileChooserDialog")
            const setFilesIdx = cmds1.findIndex((c) => c.method === "DOM.setFileInputFiles")
            Assert.strictEquals(interceptIdxs.length, 2)
            Assert.strictEquals(interceptIdxs[0].c.params?.enabled, true)
            Assert.strictEquals(interceptIdxs[1].c.params?.enabled, false)
            // Interception stays enabled across setFiles and disables only after scope closes
            Assert.isTrue(interceptIdxs[0].idx < setFilesIdx && setFilesIdx < interceptIdxs[1].idx)
            Assert.equals(cmds1[setFilesIdx].params, { files: ["/tmp/a.txt"], backendNodeId: 101 })

            // 2. Custom handler page.withFileChooser with FilePayload, clearing [], child iframe parentFrame, and guards
            const payload: Locator.FilePayload = {
              name: "hello.txt",
              mimeType: "text/plain",
              buffer: new TextEncoder().encode("hello world")
            }
            const handlerResult = yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent(
                  "Page.fileChooserOpened",
                  { frameId: "frame-child", mode: "selectMultiple", backendNodeId: 202 },
                  sessionId
                )
              }),
              (chooser) =>
                Effect.gen(function*() {
                  Assert.isTrue(FileChooser.isFileChooser(chooser))
                  Assert.isFalse(FileChooser.isFileChooser({}))
                  Assert.isTrue(chooser.isMultiple)
                  Assert.strictEquals(chooser.page, page)
                  Assert.strictEquals(chooser.frame.id, "frame-child")
                  Assert.strictEquals(Option.getOrUndefined(chooser.frame.parent)?.id, "frame-main")
                  Assert.equals(chooser.toJSON(), {
                    _id: "kurogo/FileChooser",
                    isMultiple: true
                  })

                  // setFiles with FilePayload
                  yield* chooser.setFiles(payload)
                  // setFiles with [] clears via empty DataTransfer injection on CDP
                  yield* chooser.setFiles([])
                  return "uploaded"
                })
            )
            Assert.strictEquals(handlerResult, "uploaded")
            Assert.strictEquals(injectedPayloads.length, 2)
            Assert.equals(injectedPayloads[0], [{
              name: "hello.txt",
              mimeType: "text/plain",
              base64: btoa("hello world")
            }])
            Assert.equals(injectedPayloads[1], [])
            Assert.contains(releasedObjects, "node-obj-202")

            // 3. Ref-counted overlapping subscriptions: 2 subscribers only send enabled:true once and enabled:false only when last closes
            const refStart = (yield* mock.sentCommands).length
            const s1 = yield* Scope.make()
            const s2 = yield* Scope.make()
            const sub1 = yield* page.subscribe("fileChooser").pipe(Scope.provide(s1))
            const sub2 = yield* page.subscribe("fileChooser").pipe(Scope.provide(s2))
            void sub1
            void sub2
            yield* Scope.close(s1, Exit.void)
            const midIntercepts = (yield* mock.sentCommands)
              .slice(refStart)
              .filter((c) => c.method === "Page.setInterceptFileChooserDialog")
            Assert.strictEquals(midIntercepts.length, 1)
            Assert.strictEquals(midIntercepts[0].params?.enabled, true)
            yield* Scope.close(s2, Exit.void)
            const endIntercepts = (yield* mock.sentCommands)
              .slice(refStart)
              .filter((c) => c.method === "Page.setInterceptFileChooserDialog")
            Assert.strictEquals(endIntercepts.length, 2)
            Assert.strictEquals(endIntercepts[1].params?.enabled, false)

            // 4. !isMultiple with >1 file -> ActionabilityError
            const nonMultiErr = yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent(
                  "Page.fileChooserOpened",
                  { frameId: "frame-main", mode: "selectSingle", backendNodeId: 303 },
                  sessionId
                )
              }),
              ["/tmp/1.txt", "/tmp/2.txt"]
            ).pipe(expectBrowserReason("ActionabilityError"))
            Assert.strictEquals(nonMultiErr.action, "setFiles")

            // 5. backendNodeId === undefined -> UnsupportedError
            const noNodeErr = yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent(
                  "Page.fileChooserOpened",
                  { frameId: "frame-main", mode: "selectSingle" },
                  sessionId
                )
              }),
              "/tmp/1.txt"
            ).pipe(expectBrowserReason("UnsupportedError"))
            Assert.strictEquals(noNodeErr.feature, "fileChooser.setFiles")

            // 6. chooser.setFiles on a detached frame -> ClosedError({ target: "frame" })
            yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent(
                  "Page.fileChooserOpened",
                  { frameId: "frame-child", mode: "selectSingle", backendNodeId: 404 },
                  sessionId
                )
              }),
              (chooser) =>
                Effect.gen(function*() {
                  mock.pushEvent("Page.frameDetached", { frameId: "frame-child", reason: "remove" }, sessionId)
                  while ((yield* page.frames).some((f) => f.id === "frame-child")) {
                    yield* Effect.yieldNow
                  }
                  const pathClosedErr = yield* chooser.setFiles("/tmp/a.txt").pipe(
                    expectBrowserReason("ClosedError")
                  )
                  Assert.strictEquals(pathClosedErr.target, "frame")

                  const payloadClosedErr = yield* chooser.setFiles(payload).pipe(
                    expectBrowserReason("ClosedError")
                  )
                  Assert.strictEquals(payloadClosedErr.target, "frame")
                })
            )
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("covers Locator.setInputFiles with single FilePayload, array of FilePayload, [], and runtime mixed-array guard", () =>
      Effect.gen(function*() {
        const injectedCalls: Array<unknown> = []
        const pathCalls: Array<unknown> = []

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            const args = (cmd.params?.arguments as ReadonlyArray<{ readonly value?: unknown }>) ?? []
            if (getLocatorOp(cmd.params) === "count") {
              return { result: { result: { type: "number", value: 1 } } }
            }
            if (decl.includes("__h.resolveSingle(spec)")) {
              return { result: { result: { type: "object", objectId: "file-input-obj-1" } } }
            }
            if (decl.includes("DataTransferCtor")) {
              injectedCalls.push(args[0]?.value)
              return { result: { result: { type: "object", value: { status: "ok" } } } }
            }
            if (decl.includes("not-multiple")) {
              return { result: { result: { type: "object", value: { status: "ok" } } } }
            }
          }
          if (cmd.method === "DOM.setFileInputFiles") {
            pathCalls.push(cmd.params?.files)
            return { result: {} }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const input = Locator.css("input[type='file']").pipe(Locator.describe("avatar input"))
            const p1: Locator.FilePayload = {
              name: "a.txt",
              mimeType: "text/plain",
              buffer: new TextEncoder().encode("alpha")
            }
            const p2: Locator.FilePayload = {
              name: "b.bin",
              buffer: new Uint8Array([1, 2, 3])
            }
            const binaryPayload: Locator.FilePayload = {
              name: "résumé-日本語.bin",
              mimeType: "application/octet-stream",
              buffer: new Uint8Array([0x00, 0xff, 0x80, 0x7f, 0x01])
            }
            const emptyPayload: Locator.FilePayload = {
              name: "empty.bin",
              buffer: new Uint8Array(0)
            }

            // Single FilePayload
            yield* page.setInputFiles(input, p1)
            // Array of FilePayload
            yield* page.setInputFiles(input, [p1, p2])
            // Binary non-UTF-8, empty buffer, and non-ASCII filename payloads
            yield* page.setInputFiles(input, [binaryPayload, emptyPayload])
            // Clear with [] (uses empty DataTransfer injection on CDP)
            yield* page.setInputFiles(input, [])
            // Non-empty path continues using DOM.setFileInputFiles
            yield* page.setInputFiles(input, "/tmp/disk.txt")

            Assert.strictEquals(injectedCalls.length, 4)
            Assert.equals(injectedCalls[0], [{ name: "a.txt", mimeType: "text/plain", base64: btoa("alpha") }])
            Assert.equals(injectedCalls[1], [
              { name: "a.txt", mimeType: "text/plain", base64: btoa("alpha") },
              { name: "b.bin", mimeType: "", base64: "AQID" }
            ])
            Assert.equals(injectedCalls[2], [
              { name: "résumé-日本語.bin", mimeType: "application/octet-stream", base64: "AP+AfwE=" },
              { name: "empty.bin", mimeType: "", base64: "" }
            ])
            Assert.equals(injectedCalls[3], [])
            Assert.equals(pathCalls, [["/tmp/disk.txt"]])

            // Runtime mixed-array guard -> ActionabilityError
            const mixedErr = yield* page
              .setInputFiles(input, ["/tmp/a.txt", p1] as unknown as Locator.FileInput)
              .pipe(expectBrowserReason("ActionabilityError"))
            Assert.strictEquals(mixedErr.action, "setInputFiles")
            Assert.includes(mixedErr.description, "Cannot mix file paths and in-memory FilePayload")
            Assert.includes(mixedErr.description, "avatar input")
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("validates page.setInputFiles pre-check and interpretInjectResult error branches (not-file-input, not-multiple, unsupported, malformed)", () =>
      Effect.gen(function*() {
        let nextRemoteResult: Record<string, unknown> = { type: "object", value: { status: "ok" } }
        let setFileInputFilesCalled = 0
        let dataTransferInjectCalled = 0

        const mock = yield* makeMockBrowser((cmd) => {
          if (cmd.method === "Runtime.callFunctionOn") {
            const decl = String(cmd.params?.functionDeclaration ?? "")
            if (getLocatorOp(cmd.params) === "count") {
              return { result: { result: { type: "number", value: 1 } } }
            }
            if (decl.includes("__h.resolveSingle(spec)")) {
              return { result: { result: { type: "object", objectId: "target-obj-1" } } }
            }
            if (decl.includes("DataTransferCtor")) {
              dataTransferInjectCalled++
              return { result: { result: nextRemoteResult } }
            }
            if (decl.includes("not-multiple")) {
              return { result: { result: nextRemoteResult } }
            }
          }
          if (cmd.method === "DOM.setFileInputFiles") {
            setFileInputFilesCalled++
            return { result: {} }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const singleInput = Locator.css("#single").pipe(Locator.describe("single input"))
            const nonFileDiv = Locator.css("#div").pipe(Locator.describe("non-file"))
            const samplePayload: Locator.FilePayload = {
              name: "sample.txt",
              mimeType: "text/plain",
              buffer: new TextEncoder().encode("x")
            }

            // 1. Multi-file Paths on non-multiple input -> ActionabilityError (NOT ProtocolError)
            nextRemoteResult = { type: "object", value: { status: "not-multiple" } }
            const multiPathErr = yield* page.setInputFiles(singleInput, ["/a.txt", "/b.txt"]).pipe(
              expectBrowserReason("ActionabilityError")
            )
            Assert.strictEquals(multiPathErr.action, "setInputFiles")
            Assert.strictEquals(multiPathErr.selector, "#single")
            Assert.includes(multiPathErr.description, "[single input]")
            Assert.strictEquals(setFileInputFilesCalled, 0)

            // 2. Empty [] clear on non-file element preserves both selector and [label] without calling DataTransfer injection
            nextRemoteResult = { type: "object", value: { status: "not-file-input" } }
            const nonFileClearErr = yield* page.setInputFiles(nonFileDiv, []).pipe(
              expectBrowserReason("ActionabilityError")
            )
            Assert.strictEquals(nonFileClearErr.action, "setInputFiles")
            Assert.strictEquals(nonFileClearErr.selector, "#div")
            Assert.includes(nonFileClearErr.description, "[non-file]")
            Assert.strictEquals(dataTransferInjectCalled, 0)
            Assert.strictEquals(setFileInputFilesCalled, 0)

            // 3. interpretInjectResult branches via FilePayload injection:
            //    not-file-input -> ActionabilityError
            nextRemoteResult = { type: "object", value: { status: "not-file-input" } }
            const notFilePayloadErr = yield* page.setInputFiles(nonFileDiv, samplePayload).pipe(
              expectBrowserReason("ActionabilityError")
            )
            Assert.strictEquals(notFilePayloadErr.selector, "#div")
            Assert.includes(notFilePayloadErr.description, "[non-file]")

            //    not-multiple -> ActionabilityError
            nextRemoteResult = { type: "object", value: { status: "not-multiple" } }
            const notMultiPayloadErr = yield* page.setInputFiles(singleInput, [samplePayload, samplePayload]).pipe(
              expectBrowserReason("ActionabilityError")
            )
            Assert.strictEquals(notMultiPayloadErr.selector, "#single")
            Assert.includes(notMultiPayloadErr.description, "[single input]")

            //    unsupported -> UnsupportedError
            nextRemoteResult = {
              type: "object",
              value: { status: "unsupported", description: "No DataTransfer available" }
            }
            const unsupportedErr = yield* page.setInputFiles(singleInput, samplePayload).pipe(
              expectBrowserReason("UnsupportedError")
            )
            Assert.strictEquals(unsupportedErr.feature, "setInputFiles")
            Assert.includes(unsupportedErr.description ?? "", "No DataTransfer available")

            //    malformed / unexpected remote results -> EvaluationError (never silent success or defect)
            for (
              const badResult of [
                { type: "object", subtype: "null", value: null },
                { type: "string", value: "unexpected-string" },
                { type: "object", value: { missingStatus: true } },
                { type: "object", value: { status: "bogus-status" } }
              ]
            ) {
              nextRemoteResult = badResult
              const evalErr = yield* page.setInputFiles(singleInput, samplePayload).pipe(
                expectBrowserReason("EvaluationError")
              )
              Assert.includes(evalErr.text, "[single input]")
            }
          })
        ).pipe(Effect.provide(mock.layer))
      }))
  ]),
  Spec.suite("Play & StepRecorder integration for Downloads and File Choosers", [
    Spec.test("records Download.withDownload, Download.saveAs, Download.remove, FileChooser.withFileChooser, and Page.expectEvent('download' | 'fileChooser') in PlayError.transcript", () =>
      Effect.gen(function*() {
        const mem = makeMemoryFs({ "/dl/guid-s1": "csv-data" })
        const mock = yield* makeMockBrowser(undefined, { downloadsPath: "/dl" })

        const err = yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const sessionId = (yield* Chromium.cdpSession(page)).sessionId
            const play = yield* Play.make(page)

            yield* play.run(
              page.withDownload(
                Effect.sync(() => {
                  mock.pushEvent("Browser.downloadWillBegin", {
                    frameId: page.id,
                    guid: "guid-s1",
                    url: "https://app.test/s1.csv",
                    suggestedFilename: "s1.csv"
                  })
                  mock.pushEvent("Browser.downloadProgress", {
                    guid: "guid-s1",
                    totalBytes: 8,
                    receivedBytes: 8,
                    state: "completed",
                    filePath: "/dl/guid-s1"
                  })
                }),
                (dl) =>
                  Effect.gen(function*() {
                    yield* dl.saveAs("/saved/s1.csv")
                    yield* dl.remove
                  })
              )
            )
            yield* play.run(
              page.withFileChooser(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Page.fileChooserOpened",
                    { frameId: page.id, mode: "selectSingle", backendNodeId: 10 },
                    sessionId
                  )
                }),
                "/tmp/upload.txt"
              )
            )
            yield* play.run(
              page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent("Browser.downloadWillBegin", {
                    frameId: page.id,
                    guid: "guid-s2",
                    url: "https://app.test/s2.csv",
                    suggestedFilename: "s2.csv"
                  })
                }),
                "download",
                (dl) => dl.suggestedFilename === "s2.csv"
              )
            )
            yield* play.run(
              page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent(
                    "Page.fileChooserOpened",
                    { frameId: page.id, mode: "selectMultiple", backendNodeId: 11 },
                    sessionId
                  )
                }),
                "fileChooser",
                (fc) => fc.isMultiple
              )
            )
            return yield* play.run(Effect.fail("force-transcript" as const))
          })
        ).pipe(
          Effect.flip,
          Effect.provide(mock.layer),
          Effect.provideService(FileSystem.FileSystem, mem.fs)
        )

        if (!Play.isPlayError(err)) {
          return Assert.fail(`expected PlayError, got ${String(err)}`)
        }
        const labels = err.transcript.map((r) => r.label)
        Assert.isTrue(labels.some((l) => l.includes("Download.withDownload")))
        Assert.isTrue(labels.some((l) => l.includes("Download.saveAs(\"/saved/s1.csv\")")))
        Assert.isTrue(labels.some((l) => l.includes("Download.remove(\"s1.csv\")")))
        Assert.isTrue(labels.some((l) => l.includes("FileChooser.withFileChooser")))
        Assert.isTrue(labels.some((l) => l.includes("expectEvent(\"download\")")))
        Assert.isTrue(labels.some((l) => l.includes("expectEvent(\"fileChooser\")")))
      })),
    Spec.test("joins fallback download paths cleanly for '.' and Windows drive-letter directories", () =>
      Effect.gen(function*() {
        for (
          const [downloadsPath, guid, expectedPath] of [
            [".", "guid-dot", "./guid-dot"],
            ["C:", "guid-drive", "C:\\guid-drive"],
            ["\\\\server\\share", "guid-unc", "\\\\server\\share\\guid-unc"]
          ] as const
        ) {
          const mock = yield* makeMockBrowser(undefined, { downloadsPath })
          yield* Effect.scoped(
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const page = yield* browser.newPage()
              const resolved = yield* page.withDownload(
                Effect.sync(() => {
                  mock.pushEvent("Browser.downloadWillBegin", {
                    frameId: page.id,
                    guid,
                    url: `https://app.test/${guid}.txt`,
                    suggestedFilename: `${guid}.txt`
                  })
                  mock.pushEvent("Browser.downloadProgress", {
                    guid,
                    totalBytes: 4,
                    receivedBytes: 4,
                    state: "completed"
                  })
                }),
                (dl) => dl.path
              )
              Assert.strictEquals(resolved, expectedPath)
            })
          ).pipe(Effect.provide(mock.layer))
        }
      }))
  ]),
  Spec.suite("BiDi Downloads & File Choosers (mock)", [
    Spec.test("covers BiDi downloadWillBegin/downloadEnd (complete & canceled), setDownloadBehavior, acceptDownloads: false suppression, Download.cancel UnsupportedError, remote guard, unknown command handling, and context close", () =>
      Effect.gen(function*() {
        let unknownBehaviorCmd = false
        const mock = yield* makeMockBidiBrowser((cmd) => {
          if (cmd.method === "browser.setDownloadBehavior" && unknownBehaviorCmd) {
            return { error: "unknown command", message: "browser.setDownloadBehavior not supported" }
          }
          return undefined
        })

        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser

          // Remote acceptDownloads: true without downloadsPath -> UnsupportedError
          const remoteErr = yield* Effect.scoped(browser.newContext({ acceptDownloads: true })).pipe(
            expectBrowserReason("UnsupportedError")
          )
          Assert.strictEquals(remoteErr.feature, "acceptDownloads")

          // Explicit downloadsPath sends browser.setDownloadBehavior({ type: "allowed", destinationFolder })
          yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* browser.newPage({ downloadsPath: "/bidi-dl" })
              // Complete download
              const dl1 = yield* page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent("browsingContext.downloadWillBegin", {
                    context: page.id,
                    navigation: "dl-bidi-1",
                    timestamp: 100,
                    url: "https://ff.test/report.csv",
                    suggestedFilename: "report.csv"
                  })
                  mock.pushEvent("browsingContext.downloadEnd", {
                    status: "complete",
                    context: page.id,
                    navigation: "dl-bidi-1",
                    timestamp: 110,
                    url: "https://ff.test/report.csv",
                    filepath: "/bidi-dl/report.csv"
                  })
                }),
                "download"
              )
              Assert.strictEquals(dl1.suggestedFilename, "report.csv")
              Assert.strictEquals(yield* dl1.path, "/bidi-dl/report.csv")
              Assert.isTrue(Option.isNone(yield* dl1.failure))
              // Cancel on completed BiDi download is idempotent no-op
              yield* dl1.cancel

              // In-progress download: dl.cancel -> UnsupportedError, then downloadEnd(canceled) -> failure = Option.some(DownloadError)
              const dl2 = yield* page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent("browsingContext.downloadWillBegin", {
                    context: page.id,
                    navigation: "dl-bidi-2",
                    timestamp: 120,
                    url: "https://ff.test/slow.zip",
                    suggestedFilename: "slow.zip"
                  })
                }),
                "download"
              )
              const cancelUnsupported = yield* dl2.cancel.pipe(expectBrowserReason("UnsupportedError"))
              Assert.strictEquals(cancelUnsupported.feature, "download.cancel")

              mock.pushEvent("browsingContext.downloadEnd", {
                status: "canceled",
                context: page.id,
                navigation: "dl-bidi-2",
                timestamp: 130,
                url: "https://ff.test/slow.zip"
              })
              const failOpt = yield* dl2.failure
              Assert.isTrue(Option.isSome(failOpt))
              if (Option.isSome(failOpt)) {
                Assert.strictEquals(failOpt.value.status, "canceled")
              }
            })
          )

          const allowCmd = mock.sent.find(
            (c) =>
              c.method === "browser.setDownloadBehavior" &&
              (c.params.downloadBehavior as { type?: string } | undefined)?.type === "allowed"
          )
          Assert.defined(allowCmd)
          Assert.equals(allowCmd?.params.downloadBehavior, {
            type: "allowed",
            destinationFolder: "/bidi-dl"
          })

          // acceptDownloads: false sends { type: "denied" } and suppresses "download" event emission
          yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* browser.newPage({ acceptDownloads: false })
              const suppressedFiber = yield* page.withDownload(
                Effect.sync(() => {
                  mock.pushEvent("browsingContext.downloadWillBegin", {
                    context: page.id,
                    navigation: "dl-denied",
                    timestamp: 200,
                    url: "https://ff.test/denied.txt",
                    suggestedFilename: "denied.txt"
                  })
                }),
                (d) => d.path,
                { timeout: "50 millis" }
              ).pipe(
                expectBrowserReason("TimeoutError"),
                Effect.forkChild
              )
              yield* TestClock.adjust("60 millis")
              yield* Fiber.join(suppressedFiber)
            })
          )
          const denyCmd = mock.sent.find(
            (c) =>
              c.method === "browser.setDownloadBehavior" &&
              (c.params.downloadBehavior as { type?: string } | undefined)?.type === "denied"
          )
          Assert.defined(denyCmd)

          // Context close fails in-progress BiDi download with ClosedError({ target: "context" })
          const ctxScope = yield* Scope.make()
          const ctx = yield* browser.newContext({ downloadsPath: "/bidi-ctx-close" }).pipe(Scope.provide(ctxScope))
          const pendingDl = yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* ctx.newPage
              return yield* page.expectEvent(
                Effect.sync(() => {
                  mock.pushEvent("browsingContext.downloadWillBegin", {
                    context: page.id,
                    navigation: "dl-bidi-pending",
                    timestamp: 300,
                    url: "https://ff.test/pending.bin",
                    suggestedFilename: "pending.bin"
                  })
                }),
                "download"
              )
            })
          )

          const pendingFiber = yield* pendingDl.path.pipe(
            expectBrowserReason("ClosedError"),
            Effect.forkChild
          )
          yield* Effect.yieldNow
          yield* Scope.close(ctxScope, Exit.void)
          const closedErr = yield* Fiber.join(pendingFiber)
          Assert.strictEquals(closedErr.target, "context")

          // Explicit options map "unknown command" from browser.setDownloadBehavior -> UnsupportedError
          unknownBehaviorCmd = true
          const explicitUnsupported = yield* Effect.scoped(browser.newContext({ acceptDownloads: false })).pipe(
            expectBrowserReason("UnsupportedError")
          )
          Assert.strictEquals(explicitUnsupported.feature, "browser.setDownloadBehavior")
        }).pipe(Effect.provide(mock.layer))

        // Auto-launch ignores "unknown command" on default browser.setDownloadBehavior
        const encoder = new TextEncoder()
        const stderrStream = Stream.make(encoder.encode("WebDriver BiDi listening on ws://127.0.0.1:41299\n"))
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeMockChildProcessHandle({ pid: 9099, stderr: stderrStream }))
        )
        const fs = makeMockExecutableFs((path) => path === "/usr/bin/firefox", {
          makeTempDirectoryScoped: (opts) => Effect.succeed(`/tmp/${opts?.prefix ?? "tmp"}dir`),
          writeFileString: () => Effect.void
        })
        const wsLayer = makeBidiHandshakeWebSocketLayer({
          sessionId: "ff-auto",
          userAgent: "Firefox/161.0",
          onCommand: (cmd) => {
            if (cmd.method === "browser.setDownloadBehavior") {
              return { error: "unknown command", message: "not implemented" }
            }
            if (cmd.method === "browser.createUserContext") {
              return { result: { userContext: "uc-auto" } }
            }
            return undefined
          }
        })

        yield* Effect.scoped(Effect.flatMap(Browser.Browser, (browser) => browser.newContext())).pipe(
          Effect.provide(
            Firefox.layerLaunch({ executablePath: "/usr/bin/firefox" }).pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
              Layer.provide(wsLayer)
            )
          )
        )
      })).pipe(Spec.provide(Fixture.bridgeLiveClock(Fixture.testClock()))),
    Spec.test("covers BiDi input.fileDialogOpened -> input.setFiles (paths), script.callFunction (DataTransfer payloads), element === undefined -> UnsupportedError, and !isMultiple -> ActionabilityError", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBidiBrowser((cmd) => {
          if (cmd.method === "browsingContext.getTree") {
            return {
              result: {
                contexts: [{
                  children: [{
                    children: [],
                    clientWindow: "win-1",
                    context: "child-ctx-1",
                    originalOpener: null,
                    parent: "ctx-1",
                    url: "https://ff.test/iframe",
                    userContext: "uc-1"
                  }],
                  clientWindow: "win-1",
                  context: "ctx-1",
                  originalOpener: null,
                  url: "https://ff.test/",
                  userContext: "uc-1"
                }]
              }
            }
          }
          if (cmd.method === "script.callFunction") {
            const decl = String(cmd.params.functionDeclaration ?? "")
            if (decl.includes("DataTransferCtor")) {
              return {
                result: {
                  type: "success",
                  realm: "r1",
                  result: {
                    type: "object",
                    value: [["status", { type: "string", value: "ok" }]]
                  }
                }
              }
            }
          }
          return undefined
        })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* browser.newPage()
            const elementRef = { sharedId: "input-shared-1" }

            // 1. Paths via input.setFiles
            yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent("input.fileDialogOpened", {
                  context: page.id,
                  multiple: false,
                  element: elementRef
                })
              }),
              "/tmp/bidi.txt"
            )

            const setFilesCmd = mock.sent.find((c) => c.method === "input.setFiles")
            Assert.equals(setFilesCmd?.params, {
              context: page.id,
              element: elementRef,
              files: ["/tmp/bidi.txt"]
            })

            // 2. Payloads via script.callFunction + child iframe parentFrame
            const payload: Locator.FilePayload = {
              name: "bidi-mem.txt",
              mimeType: "text/plain",
              buffer: new TextEncoder().encode("bidi payload")
            }
            yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent("input.fileDialogOpened", {
                  context: "child-ctx-1",
                  multiple: true,
                  element: { sharedId: "child-input-1" }
                })
              }),
              (chooser) =>
                Effect.gen(function*() {
                  Assert.isTrue(chooser.isMultiple)
                  Assert.strictEquals(chooser.frame.id, "child-ctx-1")
                  Assert.strictEquals(Option.getOrUndefined(chooser.frame.parent)?.id, page.id)
                  yield* chooser.setFiles(payload)
                })
            )
            const injectCmd = mock.sent.find(
              (c) =>
                c.method === "script.callFunction" &&
                String(c.params.functionDeclaration ?? "").includes("DataTransferCtor")
            )
            Assert.defined(injectCmd)
            Assert.equals(injectCmd?.params.target, { context: "child-ctx-1" })
            Assert.equals(injectCmd?.params.this, { sharedId: "child-input-1" })

            // 3. element === undefined -> UnsupportedError
            const noElErr = yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent("input.fileDialogOpened", {
                  context: page.id,
                  multiple: false
                })
              }),
              "/tmp/bidi.txt"
            ).pipe(expectBrowserReason("UnsupportedError"))
            Assert.strictEquals(noElErr.feature, "fileChooser.setFiles")

            // 4. !isMultiple + >1 file -> ActionabilityError
            const nonMultiErr = yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent("input.fileDialogOpened", {
                  context: page.id,
                  multiple: false,
                  element: elementRef
                })
              }),
              ["/tmp/1.txt", "/tmp/2.txt"]
            ).pipe(expectBrowserReason("ActionabilityError"))
            Assert.strictEquals(nonMultiErr.action, "setFiles")

            // 5. chooser.setFiles on a detached frame -> ClosedError({ target: "frame" })
            yield* page.withFileChooser(
              Effect.sync(() => {
                mock.pushEvent("input.fileDialogOpened", {
                  context: "child-ctx-1",
                  multiple: true,
                  element: { sharedId: "child-input-2" }
                })
              }),
              (chooser) =>
                Effect.gen(function*() {
                  mock.pushEvent("browsingContext.contextDestroyed", {
                    children: [],
                    clientWindow: "win-1",
                    context: "child-ctx-1",
                    originalOpener: null,
                    parent: page.id,
                    url: "https://ff.test/iframe",
                    userContext: "uc-1"
                  })
                  while ((yield* page.frames).some((f) => f.id === "child-ctx-1")) {
                    yield* Effect.yieldNow
                  }
                  const pathClosedErr = yield* chooser.setFiles("/tmp/bidi.txt").pipe(
                    expectBrowserReason("ClosedError")
                  )
                  Assert.strictEquals(pathClosedErr.target, "frame")

                  const payloadClosedErr = yield* chooser.setFiles(payload).pipe(
                    expectBrowserReason("ClosedError")
                  )
                  Assert.strictEquals(payloadClosedErr.target, "frame")
                })
            )
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("attributes BiDi transient target='_blank' popup and hidden iframe downloads without leaking dead pages", () =>
      Effect.gen(function*() {
        const mock = yield* makeMockBidiBrowser(undefined, { downloadsPath: "/bidi-dl" })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const ctx = yield* browser.newContext({ downloadsPath: "/bidi-dl" })
            const page = yield* ctx.newPage
            const openerId = page.id
            const userContext = ctx.id ?? "uc-1"
            const ctxInfo = (
              context: string,
              opts: { originalOpener?: string | null; parent?: string | null; url?: string }
            ) => ({
              children: [],
              clientWindow: "win-1",
              context,
              originalOpener: opts.originalOpener ?? null,
              parent: opts.parent ?? null,
              url: opts.url ?? "about:blank",
              userContext
            })
            const pushDl = (
              context: string,
              navigation: string,
              filename: string,
              ts: number,
              destroyBeforeBegin = false,
              infoOpts: { originalOpener?: string | null; parent?: string | null; url?: string } = {}
            ) => {
              const info = ctxInfo(context, infoOpts)
              const url = `https://ff.test/${filename}`
              mock.pushEvent("browsingContext.contextCreated", info)
              if (destroyBeforeBegin) mock.pushEvent("browsingContext.contextDestroyed", info)
              mock.pushEvent("browsingContext.downloadWillBegin", {
                context,
                navigation,
                timestamp: ts,
                url,
                suggestedFilename: filename,
                userContext
              })
              if (!destroyBeforeBegin) mock.pushEvent("browsingContext.contextDestroyed", info)
              mock.pushEvent("browsingContext.downloadEnd", {
                status: "complete",
                context,
                navigation,
                timestamp: ts + 10,
                url,
                filepath: `/bidi-dl/${filename}`
              })
            }

            // Case A: popup created, download begins while popup is at about:blank without subscribers, then popup destroyed
            const dlA = yield* page.expectEvent(
              Effect.sync(() =>
                pushDl("bidi-popup-1", "dl-popup-a", "popup-a.csv", 100, false, { originalOpener: openerId })
              ),
              "download"
            )
            Assert.strictEquals(dlA.suggestedFilename, "popup-a.csv")
            Assert.strictEquals(yield* dlA.path, "/bidi-dl/popup-a.csv")

            // Case B: popup destroyed BEFORE downloadWillBegin arrives
            const dlB = yield* page.expectEvent(
              Effect.sync(() =>
                pushDl("bidi-popup-2", "dl-popup-b", "popup-b.csv", 120, true, { originalOpener: openerId })
              ),
              "download"
            )
            Assert.strictEquals(dlB.suggestedFilename, "popup-b.csv")
            Assert.strictEquals(yield* dlB.path, "/bidi-dl/popup-b.csv")

            // Confirm ctx.pages has ONLY the opener page (no leaked dead popup pages)
            yield* Effect.yieldNow
            const pages = yield* ctx.pages
            Assert.strictEquals(pages.length, 1)
            Assert.strictEquals(pages[0].id, openerId)

            // Hidden <iframe src="/download"> child context download (even when iframe destroys immediately)
            const iframeDl = yield* page.expectEvent(
              Effect.sync(() =>
                pushDl("bidi-hidden-iframe-1", "dl-hidden-iframe", "hidden-iframe.csv", 140, false, {
                  parent: openerId,
                  url: "https://ff.test/download"
                })
              ),
              "download"
            )
            Assert.strictEquals(iframeDl.suggestedFilename, "hidden-iframe.csv")
            Assert.strictEquals(yield* iframeDl.path, "/bidi-dl/hidden-iframe.csv")
          })
        ).pipe(Effect.provide(mock.layer))
      })),
    Spec.test("settles in-progress BiDi downloads with ClosedError on browser close", () =>
      Effect.gen(function*() {
        const browserCloseMock = yield* makeMockBidiBrowser(undefined, { downloadsPath: "/bidi-browser-close" })
        const browserScope = yield* Scope.make()
        const browserEnv = yield* Layer.buildWithScope(browserCloseMock.layer, browserScope)
        const ctxScope = yield* Scope.make()
        const inProgressDl = yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const ctx = yield* browser.newContext({ downloadsPath: "/bidi-browser-close" }).pipe(Scope.provide(ctxScope))
          return yield* Effect.scoped(
            Effect.gen(function*() {
              const page = yield* ctx.newPage
              return yield* page.expectEvent(
                Effect.sync(() => {
                  browserCloseMock.pushEvent("browsingContext.downloadWillBegin", {
                    context: page.id,
                    navigation: "dl-bidi-browser-close",
                    timestamp: 400,
                    url: "https://ff.test/browser-close.bin",
                    suggestedFilename: "browser-close.bin"
                  })
                }),
                "download"
              )
            })
          )
        }).pipe(Effect.provide(browserEnv))

        const awaitFiber = yield* inProgressDl.path.pipe(
          expectBrowserReason("ClosedError"),
          Effect.forkChild
        )
        yield* Effect.yieldNow
        yield* Scope.close(browserScope, Exit.void)
        Assert.strictEquals((yield* Fiber.join(awaitFiber)).target, "browser")
        yield* Scope.close(ctxScope, Exit.void)
      }))
  ]),
  Spec.suite("Live Chromium: Downloads, File Choosers & FilePayload", [
    Spec.test(
      "verifies real HTTP downloads, target='_blank' attribution, cancel, temp-dir cleanup, acceptDownloads: false, DOM/off-DOM/iframe/OOPIF file choosers, and page.setInputFiles with FilePayload",
      () =>
        Effect.gen(function*() {
          const exec = yield* Chromium.resolveExecutable().pipe(Effect.option)
          if (Option.isNone(exec)) return

          const fs = yield* FileSystem.FileSystem
          const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-live-chromium-" })
          const sampleDiskFile = NodePath.join(workDir, "disk-sample.txt")
          yield* fs.writeFileString(sampleDiskFile, "from-local-disk")

          // Origin B for real cross-origin OOPIF file chooser test
          const originB = yield* makeLocalHttpServer((req, res) => {
            if (req.url === "/oopif-chooser") {
              res.writeHead(200, { "content-type": "text/html" })
              res.end(renderFileInputPage("oopif-file", "oopif-out"))
              return
            }
            res.writeHead(404)
            res.end("not found")
          })

          // Origin A for downloads, same-origin iframe, off-DOM chooser, etc.
          const originA = yield* makeLiveDownloadFixtureServer({
            downloadFilename: "report.csv",
            downloadBody: "col1,col2\n10,20\n",
            blankHref: "/download",
            iframeDownloadHref: "/download",
            slowFilename: "slow.bin",
            iframeId: "same-iframe",
            frameInputId: "frame-input",
            frameOutId: "frame-out",
            frameMultiple: true,
            oopifUrl: `${originB.url}/oopif-chooser`
          })

          const browserLayer = Chromium.layerLaunch({ headless: true })

          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser

            // 1. Real HTTP download + bytes/text/stream/saveAs/remove/failure + target="_blank" + hidden iframe + slow cancel + temp-dir cleanup
            let tempDownloadedFile = ""
            yield* Effect.scoped(
              Effect.gen(function*() {
                const ctx = yield* browser.newContext()
                const page = yield* ctx.newPage
                yield* page.goto(originA.url)

                // Direct download
                const savedPath = NodePath.join(workDir, "saved", "report.csv")
                yield* page.withDownload(
                  page.click(Locator.css("#dl-link")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "report.csv")
                      Assert.strictEquals(dl.url, `${originA.url}/download`)
                      Assert.isTrue(Option.isNone(yield* dl.failure))
                      const raw = yield* dl.bytes
                      Assert.strictEquals(new TextDecoder().decode(raw), "col1,col2\n10,20\n")
                      Assert.strictEquals(yield* dl.text, "col1,col2\n10,20\n")
                      const streamed = yield* Stream.runCollect(dl.stream)
                      const streamedText = new TextDecoder().decode(
                        Uint8Array.from(Array.from(streamed).flatMap((c) => Array.from(c)))
                      )
                      Assert.strictEquals(streamedText, "col1,col2\n10,20\n")
                      yield* dl.saveAs(savedPath)
                      Assert.strictEquals(yield* fs.readFileString(savedPath), "col1,col2\n10,20\n")
                      const p = yield* dl.path
                      Assert.isTrue(yield* fs.exists(p))
                      yield* dl.remove
                      Assert.isFalse(yield* fs.exists(p))
                    })
                )

                // <a target="_blank"> download attributed to opener page + verify no dead popup leaked + temp-dir cleanup
                tempDownloadedFile = yield* page.withDownload(
                  page.click(Locator.css("#dl-blank")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "report.csv")
                      Assert.strictEquals(yield* dl.text, "col1,col2\n10,20\n")
                      const p = yield* dl.path
                      Assert.isTrue(yield* fs.exists(p))
                      return p
                    })
                )
                Assert.strictEquals((yield* ctx.pages).length, 1)

                // Hidden <iframe src="/download"> download attributed to owning page
                yield* page.withDownload(
                  page.click(Locator.css("#dl-iframe-btn")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "report.csv")
                      Assert.strictEquals(yield* dl.text, "col1,col2\n10,20\n")
                    })
                )

                // Slow streaming download canceled via dl.cancel -> failure = Option.some(DownloadError)
                yield* page.withDownload(
                  page.click(Locator.css("#dl-slow")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "slow.bin")
                      yield* dl.cancel
                      const failOpt = yield* dl.failure
                      Assert.isTrue(Option.isSome(failOpt))
                      if (Option.isSome(failOpt)) {
                        Assert.strictEquals(failOpt.value._tag, "DownloadError")
                        Assert.strictEquals(failOpt.value.status, "canceled")
                      }
                    })
                )
              })
            )
            // Context temp-dir cleanup verified!
            Assert.isTrue(tempDownloadedFile.length > 0)
            Assert.isFalse(yield* fs.exists(tempDownloadedFile))

            // 2. acceptDownloads: false denies downloads cleanly (no download event emitted)
            yield* Effect.scoped(
              Effect.gen(function*() {
                const page = yield* browser.newPage({ acceptDownloads: false })
                yield* page.goto(originA.url)
                yield* page.withDownload(
                  page.click(Locator.css("#dl-link")),
                  (d) => d.path,
                  { timeout: "600 millis" }
                ).pipe(expectBrowserReason("TimeoutError"))
              })
            )

            // 3. Real File Chooser (DOM single/multi, off-DOM dynamic input, cross-origin OOPIF) & setInputFiles (FilePayload, [], same-origin iframe, binary/empty/non-ASCII edge cases, validation)
            yield* Effect.scoped(
              Effect.gen(function*() {
                const page = yield* browser.newPage()
                yield* page.goto(originA.url)

                // DOM single input via FileChooser with disk path
                yield* page.withFileChooser(
                  page.click(Locator.css("#single-input")),
                  (fc) =>
                    Effect.gen(function*() {
                      Assert.isFalse(fc.isMultiple)
                      yield* fc.setFiles(sampleDiskFile)
                    })
                )
                yield* Expect.text(page, Locator.css("#single-out"), "disk-sample.txt|text/plain|from-local-disk")

                // DOM multiple input via FileChooser with in-memory FilePayload[]
                yield* page.withFileChooser(
                  page.click(Locator.css("#multi-input")),
                  (fc) =>
                    Effect.gen(function*() {
                      Assert.isTrue(fc.isMultiple)
                      yield* fc.setFiles([
                        { name: "m1.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("one") },
                        {
                          name: "m2.json",
                          mimeType: "application/json",
                          buffer: new TextEncoder().encode("{\"ok\":true}")
                        }
                      ])
                    })
                )
                yield* Expect.text(
                  page,
                  Locator.css("#multi-out"),
                  "m1.txt|text/plain|one;m2.json|application/json|{\"ok\":true}"
                )

                // Off-DOM dynamically created <input type="file"> via FileChooser with FilePayload
                yield* page.withFileChooser(
                  page.click(Locator.css("#offdom-btn")),
                  {
                    name: "offdom.csv",
                    mimeType: "text/csv",
                    buffer: new TextEncoder().encode("a,b\n1,2")
                  }
                )
                yield* page.waitForFunction(
                  () => document.getElementById("offdom-out")?.textContent === "offdom.csv|text/csv|a,b\n1,2"
                )
                Assert.strictEquals(
                  Option.getOrUndefined(yield* page.textContent(Locator.css("#offdom-out"))),
                  "offdom.csv|text/csv|a,b\n1,2"
                )

                // setInputFiles with single FilePayload, multiple FilePayload, binary/empty/non-ASCII FilePayload, and clearing []
                yield* page.setInputFiles(Locator.css("#single-input"), {
                  name: "mem-single.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("single-mem")
                })
                yield* Expect.text(page, Locator.css("#single-out"), "mem-single.txt|text/plain|single-mem")

                yield* page.setInputFiles(Locator.css("#multi-input"), [
                  { name: "x.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("X") },
                  { name: "y.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("Y") }
                ])
                yield* Expect.text(page, Locator.css("#multi-out"), "x.txt|text/plain|X;y.txt|text/plain|Y")

                // Binary non-UTF-8 bytes, empty buffer, and non-ASCII filename round-trip
                yield* verifyBinaryFilePayloadRoundTrip(page, "multi-input")

                // Validation on real DOM: multi-file Paths on non-multiple input & [] clear on non-file div -> ActionabilityError
                const liveNonMultiErr = yield* page
                  .setInputFiles(Locator.css("#single-input"), [sampleDiskFile, sampleDiskFile])
                  .pipe(expectBrowserReason("ActionabilityError"))
                Assert.strictEquals(liveNonMultiErr.action, "setInputFiles")

                const liveNonFileErr = yield* page
                  .setInputFiles(Locator.css("#single-out").pipe(Locator.describe("non-file")), [])
                  .pipe(expectBrowserReason("ActionabilityError"))
                Assert.strictEquals(liveNonFileErr.selector, "#single-out")
                Assert.includes(liveNonFileErr.description, "[non-file]")

                yield* page.setInputFiles(Locator.css("#multi-input"), [])
                const clearedCount = yield* page.evaluate(() =>
                  (document.getElementById("multi-input") as HTMLInputElement).files?.length ?? -1
                )
                Assert.strictEquals(clearedCount, 0)
                yield* Expect.text(page, Locator.css("#multi-out"), "empty", { timeout: "2 seconds" })

                // setInputFiles inside same-origin iframe via Locator.inFrame (verifies cross-realm ownerDocument.defaultView from parent frame)
                const sameIframe = Locator.css("#same-iframe")
                yield* page.setInputFiles(Locator.css("#frame-input").pipe(Locator.inFrame(sameIframe)), {
                  name: "inframe-mem.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("via-inFrame")
                })
                yield* Expect.text(
                  page,
                  Locator.css("#frame-out").pipe(Locator.inFrame(sameIframe)),
                  "inframe-mem.txt|text/plain|via-inFrame"
                )

                // setInputFiles inside same-origin iframe via page.frame(...)
                const childFrame = yield* page.frame(sameIframe)
                yield* childFrame.setInputFiles(Locator.css("#frame-input"), {
                  name: "iframe-mem.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("inside-iframe")
                })
                yield* Expect.text(
                  childFrame,
                  Locator.css("#frame-out"),
                  "iframe-mem.txt|text/plain|inside-iframe"
                )

                // Real cross-origin OOPIF file chooser!
                const oopifFrame = yield* page.frame(Locator.css("#oopif-iframe"))
                yield* page.withFileChooser(
                  oopifFrame.click(Locator.css("#oopif-file")),
                  {
                    name: "oopif.txt",
                    mimeType: "text/plain",
                    buffer: new TextEncoder().encode("cross-origin-ok")
                  }
                )
                yield* Expect.text(oopifFrame, Locator.css("#oopif-out"), "oopif.txt|text/plain|cross-origin-ok")
              })
            )
          }).pipe(Effect.provide(browserLayer))
        }).pipe(Effect.provide(NodeServices.layer)),
      { timeout: "60000 millis" }
    )
  ]).pipe(Spec.skipIf(() => !HAS_CHROMIUM, "Chromium not installed")),
  Spec.suite("Live Firefox: Downloads, File Choosers & FilePayload", [
    Spec.test(
      "verifies real HTTP downloads, target='_blank' attribution, hidden iframe downloads, acceptDownloads: false, temp-dir cleanup, Download.cancel UnsupportedError, page.setInputFiles (FilePayload, binary/empty/non-ASCII, [], iframe, disk paths), and DOM/off-DOM FileChooser",
      () =>
        Effect.gen(function*() {
          const exec = yield* Firefox.resolveExecutable().pipe(Effect.option)
          if (Option.isNone(exec)) return

          const fs = yield* FileSystem.FileSystem
          const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "kurogo-live-firefox-" })
          const sampleDiskFile = NodePath.join(workDir, "ff-disk.txt")
          yield* fs.writeFileString(sampleDiskFile, "firefox-disk-file")

          const server = yield* makeLiveDownloadFixtureServer({
            downloadFilename: "ff-report.csv",
            downloadBody: "k,v\n1,ff\n",
            blankHref: "/download-blank",
            blankFilename: "ff-blank.csv",
            blankBody: "k,v\n2,blank\n",
            iframeDownloadHref: "/download-iframe",
            iframeDownloadFilename: "ff-iframe.csv",
            iframeDownloadBody: "k,v\n3,iframe\n",
            slowFilename: "ff-slow.bin",
            iframeId: "ff-iframe",
            frameInputId: "ff-frame-input",
            frameOutId: "ff-frame-out"
          })

          const browserLayer = Firefox.layerLaunch({ headless: true, launchTimeout: "45 seconds" }).pipe(
            Layer.provide(Socket.layerWebSocketConstructorGlobal)
          )

          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            let tempDownloadedPath = ""
            yield* Effect.scoped(
              Effect.gen(function*() {
                const ctx = yield* browser.newContext()
                const page = yield* ctx.newPage
                yield* page.goto(server.url)

                // 1. Real HTTP download: suggestedFilename, bytes, text, saveAs
                const savedPath = NodePath.join(workDir, "saved-ff", "ff-report.csv")
                tempDownloadedPath = yield* page.withDownload(
                  page.click(Locator.css("#dl-link")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "ff-report.csv")
                      const raw = yield* dl.bytes
                      Assert.strictEquals(new TextDecoder().decode(raw), "k,v\n1,ff\n")
                      Assert.strictEquals(yield* dl.text, "k,v\n1,ff\n")
                      yield* dl.saveAs(savedPath)
                      Assert.strictEquals(yield* fs.readFileString(savedPath), "k,v\n1,ff\n")
                      const p = yield* dl.path
                      Assert.isTrue(yield* fs.exists(p))
                      return p
                    })
                )

                // 1b. <a target="_blank"> download attributed cleanly to opener page without leaking dead popup
                yield* page.withDownload(
                  page.click(Locator.css("#dl-blank")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "ff-blank.csv")
                      Assert.strictEquals(yield* dl.text, "k,v\n2,blank\n")
                    })
                )
                Assert.strictEquals((yield* ctx.pages).length, 1)

                // 1c. Hidden <iframe src="/download-iframe"> download attributed cleanly to owning page
                yield* page.withDownload(
                  page.click(Locator.css("#dl-iframe-btn")),
                  (dl) =>
                    Effect.gen(function*() {
                      Assert.strictEquals(dl.suggestedFilename, "ff-iframe.csv")
                      Assert.strictEquals(yield* dl.text, "k,v\n3,iframe\n")
                    })
                )

                // 2. download.cancel on in-progress Firefox download -> UnsupportedError
                const slowDl = yield* page.expectEvent(
                  page.click(Locator.css("#dl-slow")),
                  "download",
                  (d) => d.suggestedFilename === "ff-slow.bin"
                )
                const cancelErr = yield* slowDl.cancel.pipe(expectBrowserReason("UnsupportedError"))
                Assert.strictEquals(cancelErr.feature, "download.cancel")

                // 3. setInputFiles with disk path, single FilePayload, multiple FilePayload, binary/empty/non-ASCII, [], same-origin iframe
                yield* page.setInputFiles(Locator.css("#single-input"), sampleDiskFile)
                yield* Expect.text(page, Locator.css("#single-out"), "ff-disk.txt|text/plain|firefox-disk-file")

                yield* page.setInputFiles(Locator.css("#single-input"), {
                  name: "ff-mem.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("ff-mem-body")
                })
                yield* Expect.text(page, Locator.css("#single-out"), "ff-mem.txt|text/plain|ff-mem-body")

                yield* page.setInputFiles(Locator.css("#multi-input"), [
                  { name: "f1.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("F1") },
                  { name: "f2.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("F2") }
                ])
                yield* Expect.text(page, Locator.css("#multi-out"), "f1.txt|text/plain|F1;f2.txt|text/plain|F2")

                // Binary non-UTF-8 bytes, empty buffer, and non-ASCII filename round-trip on Firefox
                yield* verifyBinaryFilePayloadRoundTrip(page, "multi-input")

                // Validation on real DOM: multi-file Paths on non-multiple input -> ActionabilityError
                const ffNonMultiErr = yield* page
                  .setInputFiles(Locator.css("#single-input"), [sampleDiskFile, sampleDiskFile])
                  .pipe(expectBrowserReason("ActionabilityError"))
                Assert.strictEquals(ffNonMultiErr.action, "setInputFiles")

                yield* page.setInputFiles(Locator.css("#multi-input"), [])
                yield* Expect.text(page, Locator.css("#multi-out"), "empty")

                const ffIframe = Locator.css("#ff-iframe")
                yield* page.setInputFiles(Locator.css("#ff-frame-input").pipe(Locator.inFrame(ffIframe)), {
                  name: "ff-inframe.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("ff-via-inFrame")
                })
                yield* Expect.text(
                  page,
                  Locator.css("#ff-frame-out").pipe(Locator.inFrame(ffIframe)),
                  "ff-inframe.txt|text/plain|ff-via-inFrame"
                )

                const childFrame = yield* page.frame(ffIframe)
                yield* childFrame.setInputFiles(Locator.css("#ff-frame-input"), {
                  name: "ff-iframe.txt",
                  mimeType: "text/plain",
                  buffer: new TextEncoder().encode("ff-inside-iframe")
                })
                yield* Expect.text(
                  childFrame,
                  Locator.css("#ff-frame-out"),
                  "ff-iframe.txt|text/plain|ff-inside-iframe"
                )

                // 4. Real FileChooser via page.withFileChooser (paths, FilePayload, and off-DOM dynamic input)
                yield* page.withFileChooser(
                  page.click(Locator.css("#single-input")),
                  sampleDiskFile
                )
                yield* Expect.text(page, Locator.css("#single-out"), "ff-disk.txt|text/plain|firefox-disk-file")

                yield* page.withFileChooser(
                  page.click(Locator.css("#multi-input")),
                  [
                    { name: "fc1.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("FC1") },
                    { name: "fc2.txt", mimeType: "text/plain", buffer: new TextEncoder().encode("FC2") }
                  ]
                )
                yield* Expect.text(
                  page,
                  Locator.css("#multi-out"),
                  "fc1.txt|text/plain|FC1;fc2.txt|text/plain|FC2"
                )

                // Off-DOM dynamically created <input type="file"> chooser on Firefox
                yield* page.withFileChooser(
                  page.click(Locator.css("#offdom-btn")),
                  {
                    name: "ff-offdom.csv",
                    mimeType: "text/csv",
                    buffer: new TextEncoder().encode("x,y\n3,4")
                  }
                )
                yield* page.waitForFunction(
                  () => document.getElementById("offdom-out")?.textContent === "ff-offdom.csv|text/csv|x,y\n3,4"
                )
                Assert.strictEquals(
                  Option.getOrUndefined(yield* page.textContent(Locator.css("#offdom-out"))),
                  "ff-offdom.csv|text/csv|x,y\n3,4"
                )
              })
            )

            // Context temp-dir cleanup verified!
            Assert.isTrue(tempDownloadedPath.length > 0)
            Assert.isFalse(yield* fs.exists(tempDownloadedPath))

            // 5. acceptDownloads: false suppresses/denies downloads cleanly on Firefox
            yield* Effect.scoped(
              Effect.gen(function*() {
                const page = yield* browser.newPage({ acceptDownloads: false })
                yield* page.goto(server.url)
                yield* page.withDownload(
                  page.click(Locator.css("#dl-link")),
                  (d) => d.path,
                  { timeout: "600 millis" }
                ).pipe(expectBrowserReason("TimeoutError"))
              })
            )
          }).pipe(Effect.provide(browserLayer))
        }).pipe(Effect.provide(NodeServices.layer)),
      { timeout: "90000 millis" }
    )
  ]).pipe(Spec.skipIf(() => !HAS_FIREFOX, "Firefox not installed"))
])
