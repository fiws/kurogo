import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Result } from "effect"
import * as Base64 from "effect/encoding/Base64"
import * as Assert from "effect/testing/Assert"
import * as TestClock from "effect/testing/TestClock"
import { Reporter, Runner, Spec, TernReporter } from "kurogo/testing"

const ESC = "\u001b"
const ST = "\u001b\\"

interface ParsedApc {
  readonly verb: string
  readonly params: Readonly<Record<string, string>>
  readonly body: string
}

interface TspNodeLike {
  readonly id: string
  readonly k: string
  readonly p?: Readonly<Record<string, unknown>> | undefined
  readonly c?: ReadonlyArray<TspNodeLike> | undefined
}

const PARAM_RE = /^[A-Za-z0-9_-]+=[\x21-\x3a\x3c-\x7e]+$/

const parseApc = (raw: string): ParsedApc => {
  assert.isTrue(raw.startsWith(`${ESC}_tsp;`), `expected APC tsp prefix: ${JSON.stringify(raw)}`)
  assert.isTrue(raw.endsWith(ST), `expected 7-bit ST terminator: ${JSON.stringify(raw)}`)
  const inner = raw.slice(`${ESC}_tsp;`.length, -ST.length)
  const firstSemi = inner.indexOf(";")
  assert.isTrue(firstSemi > 0)
  const verb = inner.slice(0, firstSemi)
  let rest = inner.slice(firstSemi + 1)
  const params: Record<string, string> = {}
  while (true) {
    const semi = rest.indexOf(";")
    if (semi === -1) break
    const seg = rest.slice(0, semi)
    if (!PARAM_RE.test(seg)) break
    const eq = seg.indexOf("=")
    params[seg.slice(0, eq)] = seg.slice(eq + 1)
    rest = rest.slice(semi + 1)
  }
  return { verb, params, body: rest }
}

interface ParsedOsc7501 {
  readonly params: Readonly<Record<string, string>>
  readonly msg?: string | undefined
  readonly title?: string | undefined
}

const parseOsc7501 = (raw: string): ParsedOsc7501 => {
  assert.isTrue(raw.startsWith(`${ESC}]7501;`), `expected OSC 7501 prefix: ${JSON.stringify(raw)}`)
  assert.isTrue(raw.endsWith(ST), `expected 7-bit ST terminator: ${JSON.stringify(raw)}`)
  const inner = raw.slice(`${ESC}]7501;`.length, -ST.length)
  const params: Record<string, string> = {}
  for (const pair of inner.split(":")) {
    const eq = pair.indexOf("=")
    assert.isTrue(eq > 0, `expected key=value pair in OSC 7501: ${JSON.stringify(pair)}`)
    params[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  const decodeOpt = (b64: string | undefined): string | undefined => {
    if (b64 === undefined) return undefined
    const decoded = Base64.decodeString(b64)
    assert.isTrue(Result.isSuccess(decoded))
    return Result.isSuccess(decoded) ? decoded.success : undefined
  }
  return {
    params,
    msg: decodeOpt(params.msg),
    title: decodeOpt(params.title)
  }
}

const partitionStream = (chunks: ReadonlyArray<string>): {
  readonly tsp: ReadonlyArray<string>
  readonly osc7501: ReadonlyArray<ParsedOsc7501>
} => {
  const tsp: Array<string> = []
  const osc7501: Array<ParsedOsc7501> = []
  for (const chunk of chunks) {
    if (chunk.startsWith(`${ESC}]7501;`)) {
      osc7501.push(parseOsc7501(chunk))
    } else {
      tsp.push(chunk)
    }
  }
  return { tsp, osc7501 }
}

const reassemble = (frames: ReadonlyArray<string>): ReadonlyArray<{ verb: string; body: string }> => {
  const { tsp } = partitionStream(frames)
  const out: Array<{ verb: string; body: string }> = []
  let active: { verb: string; chunkId: string; body: string } | undefined = undefined
  for (const frame of tsp) {
    const parsed = parseApc(frame)
    const c = parsed.params.c
    const m = parsed.params.m
    if (c !== undefined) {
      if (active === undefined) {
        active = { verb: parsed.verb, chunkId: c, body: parsed.body }
      } else {
        assert.strictEqual(active.verb, parsed.verb)
        assert.strictEqual(active.chunkId, c)
        active.body += parsed.body
      }
      if (m !== "1") {
        out.push({ verb: active.verb, body: active.body })
        active = undefined
      }
    } else {
      assert.isUndefined(active)
      out.push({ verb: parsed.verb, body: parsed.body })
    }
  }
  assert.isUndefined(active)
  return out
}

const findNode = (node: TspNodeLike, predicate: (n: TspNodeLike) => boolean): TspNodeLike | undefined => {
  if (predicate(node)) return node
  for (const child of node.c ?? []) {
    const found = findNode(child, predicate)
    if (found !== undefined) return found
  }
  return undefined
}

const collectNodes = (
  node: TspNodeLike,
  predicate: (n: TspNodeLike) => boolean,
  out: Array<TspNodeLike> = []
): ReadonlyArray<TspNodeLike> => {
  if (predicate(node)) out.push(node)
  for (const child of node.c ?? []) {
    collectNodes(child, predicate, out)
  }
  return out
}

const runWithReporter = Effect.fnUntraced(function*(
  events: ReadonlyArray<Reporter.RunnerEvent>,
  options?: TernReporter.TernReporterOptions
) {
  const raw: Array<string> = []
  const reporterLayer = TernReporter.layer({
    surfaceId: "kurogo-test-events",
    ...options,
    write: (chunk) =>
      Effect.sync(() => {
        raw.push(chunk)
      })
  })
  yield* Effect.gen(function*() {
    const reporter = yield* Reporter.TestReporter
    for (const ev of events) {
      yield* reporter.onEvent(ev)
    }
  }).pipe(Effect.provide(reporterLayer))
  return reassemble(raw)
})

describe("TernReporter", () => {
  it("encodes 7-bit ST-terminated TSP frames and chunks large UTF-8 bodies safely", () => {
    const single = TernReporter.encodeMessage("o", JSON.stringify({ id: "s1", mode: "flow" }))
    assert.strictEqual(single.length, 1)
    const parsed = parseApc(single[0]!)
    assert.strictEqual(parsed.verb, "o")
    assert.deepStrictEqual(JSON.parse(parsed.body), { id: "s1", mode: "flow" })

    const bigPayload = JSON.stringify({
      text: "✓ ".repeat(60) + "a=1;b=2;" + "x".repeat(120)
    })
    const chunked = TernReporter.encodeMessage("f", bigPayload, { apcLimit: 80, chunkId: "k7" })
    assert.isTrue(chunked.length > 1)
    for (let i = 0; i < chunked.length; i++) {
      const p = parseApc(chunked[i]!)
      assert.strictEqual(p.verb, "f")
      assert.strictEqual(p.params.c, "k7")
      assert.strictEqual(p.params.m, i < chunked.length - 1 ? "1" : undefined)
    }
    const joined = reassemble(chunked)
    assert.strictEqual(joined.length, 1)
    assert.strictEqual(joined[0]!.body, bigPayload)
  })

  it("detects Tern availability from environment variables and TTY state", () => {
    assert.isTrue(TernReporter.isAvailable({ TERM_PROGRAM: "tern" }, true))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern" }, false))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", TERM: "dumb" }, true))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "iTerm.app" }, true))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", TERN_TSP: "0" }, true))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", STY: "1234.pts-0" }, true))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", ZELLIJ: "0" }, true))
  })

  it.effect("streams a rich live flow surface with active shimmer, suite icons, column header, native diffs, step traces, and footer rule", () =>
    Effect.gen(function*() {
      const raw: Array<string> = []
      let flakyAttempt = 0
      const plan = Runner.plan({
        specs: [
          Spec.suite("green suite", [
            Spec.testSync("passes cleanly", () => Assert.strictEquals(2 + 2, 4)),
            Spec.testSync("skipped case", () => Assert.isTrue(true)).pipe(Spec.skip("not ready"))
          ]),
          Spec.suite("outer", [
            Spec.suite("mixed suite", [
              Spec.test("flaky pass", () =>
                Effect.gen(function*() {
                  flakyAttempt += 1
                  if (flakyAttempt === 1) Assert.fail("transient")
                  Assert.isTrue(true)
                })).pipe(Spec.retry(1)),
              Spec.test(
                "diff failure",
                () => Spec.step("compare", Effect.sync(() => Assert.equals({ ok: false }, { ok: true })))
              )
            ])
          ])
        ]
      })

      const report = yield* Runner.run(plan).pipe(
        Effect.provide(
          TernReporter.layer({
            surfaceId: "kurogo-test-unit",
            write: (chunk) =>
              Effect.sync(() => {
                raw.push(chunk)
              })
          })
        )
      )

      assert.strictEqual(report.passed, 2)
      assert.strictEqual(report.flaky, 1)
      assert.strictEqual(report.failed, 1)
      assert.strictEqual(report.skipped, 1)

      const messages = reassemble(raw)
      assert.isTrue(messages.length >= 4)

      const openMsg = messages[0]!
      assert.strictEqual(openMsg.verb, "o")
      assert.deepStrictEqual(JSON.parse(openMsg.body), {
        id: "kurogo-test-unit",
        mode: "flow",
        title: "kurogo/testing",
        role: "kurogo.testing",
        listen: false,
        font: "sans"
      })

      const styleMsg = messages[1]!
      assert.strictEqual(styleMsg.verb, "s")
      const stylePayload = JSON.parse(styleMsg.body) as { sf: string; name: string; css: string }
      assert.strictEqual(stylePayload.sf, "kurogo-test-unit")
      assert.strictEqual(stylePayload.name, "main")
      assert.isTrue(stylePayload.css.includes(".kurogo-root"))
      assert.isTrue(stylePayload.css.includes("[data-role='kurogo.hdr']"))
      assert.isTrue(stylePayload.css.includes("padding:"))

      const frames = messages.slice(2, -1).map((m) => {
        assert.strictEqual(m.verb, "f")
        return JSON.parse(m.body) as { sf: string; s: number; ops: ReadonlyArray<ReadonlyArray<unknown>> }
      })
      for (let i = 0; i < frames.length; i++) {
        assert.strictEqual(frames[i]!.sf, "kurogo-test-unit")
        assert.strictEqual(frames[i]!.s, i + 1)
      }

      // Root node wraps content in .kurogo-root inside main with header, stats, and meter.
      const addMain = frames[0]!.ops[0]!
      assert.strictEqual(addMain[0], "add")
      const mainNode = addMain[4] as TspNodeLike
      assert.strictEqual(mainNode.id, "main")
      const rootNode = mainNode.c![0]!
      assert.strictEqual(rootNode.id, "root")
      assert.strictEqual(rootNode.k, "el")
      assert.isDefined(findNode(rootNode, (n) => n.id === "stats" && n.k === "stats"))
      assert.isDefined(findNode(rootNode, (n) => n.id === "bar" && n.k === "meter"))
      assert.isDefined(findNode(rootNode, (n) => n.id === "hdr.spin" && n.k === "spinner"))

      // Results table header and suite sections are created with collapsible: true, a child row head, and a status icon.
      const allOps = frames.flatMap((f) => f.ops)
      const resultsHdrAdd = allOps.find(
        (op) => op[0] === "add" && op[1] === "results.hdr" && op[2] === "results"
      )
      assert.isDefined(resultsHdrAdd)
      const suiteAdds = allOps.filter(
        (op) => op[0] === "add" && op[2] === "results" && (op[4] as TspNodeLike).k === "section"
      )
      assert.strictEqual(suiteAdds.length, 2)
      for (const add of suiteAdds) {
        const sec = add[4] as TspNodeLike
        assert.strictEqual(sec.p?.collapsible, true)
        assert.strictEqual(sec.p?.role, "kurogo.suite")
        assert.strictEqual(sec.p?.head, `${sec.id}.head`)
        const ic = findNode(sec, (n) => n.id === `${sec.id}.ic` && n.k === "icon")
        assert.isDefined(ic)
      }

      // Live shimmer strip is created on TestStarted and removed on RunFinished.
      const liveAdd = allOps.find((op) => op[0] === "add" && op[1] === "live")
      assert.isDefined(liveAdd)
      assert.isDefined(findNode(liveAdd![4] as TspNodeLike, (n) => n.k === "shimmer"))

      // Native diff node and rail trace node are emitted for the assertion diff failure with step.
      const addedNodes = allOps
        .filter((op) => op[0] === "add")
        .map((op) => op[4] as TspNodeLike)
      const diffNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "diff"))[0]
      assert.isDefined(diffNode)
      assert.isTrue(String(diffNode?.p?.text ?? "").includes("--- expected"))

      const stepTraceNode = addedNodes.flatMap((n) =>
        collectNodes(n, (x) => x.k === "trace" && x.p?.title === "Steps")
      )[0]
      assert.isDefined(stepTraceNode)
      assert.strictEqual(stepTraceNode?.p?.variant, "rail")

      // Flaky pass is rendered as a collapsible warning card with a hatched meter segment.
      const allFramesJson = frames.map((f) => JSON.stringify(f)).join("\n")
      assert.isTrue(allFramesJson.includes("green suite"))
      assert.isTrue(allFramesJson.includes("mixed suite"))
      assert.isTrue(allFramesJson.includes("passes cleanly"))
      assert.isTrue(allFramesJson.includes("skipped case"))
      assert.isTrue(allFramesJson.includes("flaky pass"))
      assert.isTrue(allFramesJson.includes("diff failure"))
      assert.isTrue(allFramesJson.includes("\"hatch\":true"))
      assert.isTrue(allFramesJson.includes("\"k\":\"kv\""))
      assert.isTrue(allFramesJson.includes("\"collapsed\":false"))

      // RunFinished removes the spinner and live strip, adds the footer rule, and settles suites.
      const lastFrameOps = frames[frames.length - 1]!.ops
      assert.isTrue(lastFrameOps.some((op) => op[0] === "del" && op[1] === "hdr.spin"))
      assert.isTrue(lastFrameOps.some((op) => op[0] === "del" && op[1] === "live"))
      assert.isTrue(
        lastFrameOps.some((op) => op[0] === "add" && op[1] === "foot" && (op[4] as TspNodeLike).k === "rule")
      )
      assert.isTrue(lastFrameOps.some((op) => op[0] === "settle"))

      const closeMsg = messages[messages.length - 1]!
      assert.strictEqual(closeMsg.verb, "x")
      assert.deepStrictEqual(JSON.parse(closeMsg.body), { id: "kurogo-test-unit", keep: true })

      // OSC 7501 Program Status sequences are emitted alongside TSP frames by default.
      const { osc7501 } = partitionStream(raw)
      assert.isTrue(osc7501.length >= 2)
      assert.strictEqual(osc7501[0]!.params.state, "working")
      assert.strictEqual(osc7501[0]!.params.app, "kurogo/testing")
      assert.strictEqual(osc7501[0]!.params.progress, "0")
      const finalStatus = osc7501[osc7501.length - 1]!
      assert.strictEqual(finalStatus.params.state, "error")
      assert.isTrue((finalStatus.msg ?? "").includes("1 failed"))
    }))

  it.effect("renders stacktrace, attachment chips, Play diagnostics, empty state, and fixture events natively", () =>
    Effect.gen(function*() {
      const defectResult: Reporter.TestResult = {
        id: "t1",
        path: ["auth", "session", "throws defect"],
        name: "auth > session > throws defect",
        tags: ["smoke"],
        site: "/repo/test/auth.test.ts:18:5",
        status: "failed",
        attempts: 2,
        durationMs: 42,
        assertionCount: 1,
        failure: {
          _tag: "DefectFailure",
          phase: "execution",
          message: [
            "TypeError: Cannot read properties of undefined (reading 'id')",
            "    at resolveUser (/repo/src/auth.ts:42:13)",
            "    at handle (node_modules/framework/router.js:95:5)"
          ].join("\n")
        },
        steps: [],
        artifacts: [
          { name: "failure.png", mediaType: "image/png", path: "/tmp/failure.png", bytes: 20480 }
        ]
      }

      const playResult: Reporter.TestResult = {
        id: "t2",
        path: ["auth", "session", "checkout play"],
        name: "auth > session > checkout play",
        tags: [],
        site: "/repo/test/checkout.test.ts:30:3",
        status: "failed",
        attempts: 1,
        durationMs: 1250,
        assertionCount: 2,
        failure: {
          _tag: "PlayStepFailure",
          phase: "execution",
          stepIndex: 1,
          stepLabel: "click Submit",
          transcript: [
            { index: 0, label: "goto /checkout", durationMs: 120, status: "passed" },
            { index: 1, label: "click Submit", durationMs: 1130, status: "failed" }
          ],
          pendingRequests: ["POST /api/orders"],
          pageErrors: ["ReferenceError: foo is not defined"],
          consoleErrors: ["404 Not Found"],
          message: "Timed out waiting for button"
        },
        steps: [],
        artifacts: []
      }

      const messages = yield* runWithReporter([
        { _tag: "RunStarted", totalTests: 2, workers: 2 },
        { _tag: "FixtureBuilt", fixtureId: "app/server", tier: "global", durationMs: 42 },
        { _tag: "FixtureBuilt", fixtureId: "db/postgres", tier: "worker", durationMs: 85, workerId: 1 },
        {
          _tag: "FixtureBuilt",
          fixtureId: "provideShared",
          tier: "suite",
          durationMs: 12,
          workerId: 2,
          services: ["app/Db", "app/Cache"]
        },
        {
          _tag: "FixtureFailed",
          fixtureId: "cache/redis",
          failure: {
            _tag: "FixtureBuildFailure",
            phase: "fixture-build",
            fixtureId: "cache/redis",
            tier: "worker",
            message: "connection refused"
          },
          workerId: 1
        },
        { _tag: "TestStarted", id: "t1", path: defectResult.path, attempt: 2 },
        { _tag: "TestFinished", result: defectResult },
        { _tag: "TestFinished", result: playResult },
        {
          _tag: "RunFinished",
          report: {
            passed: 0,
            flaky: 0,
            failed: 2,
            skipped: 0,
            blocked: 0,
            total: 2,
            durationMs: 1377,
            seed: 99,
            preRunFailures: [],
            teardownFailures: [],
            results: [defectResult, playResult]
          }
        }
      ])

      const frames = messages.slice(2, -1).map((m) =>
        JSON.parse(m.body) as { ops: ReadonlyArray<ReadonlyArray<unknown>> }
      )
      const addedNodes = frames
        .flatMap((f) => f.ops)
        .filter((op) => op[0] === "add")
        .map((op) => op[4] as TspNodeLike)

      // DefectFailure with JS stack renders as a native Tern stacktrace with library frame folded.
      const stackNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "stacktrace"))[0]
      assert.isDefined(stackNode)
      assert.strictEqual(stackNode?.p?.variant, "frames")
      const framesProp = stackNode?.p?.frames as ReadonlyArray<{ fn: string; app: boolean }>
      assert.strictEqual(framesProp.length, 2)
      assert.strictEqual(framesProp[0]!.fn, "resolveUser")
      assert.strictEqual(framesProp[0]!.app, true)
      assert.strictEqual(framesProp[1]!.app, false)

      // Artifact renders as a clickable Tern attachment chip.
      const attachmentNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "attachment"))[0]
      assert.isDefined(attachmentNode)
      assert.strictEqual(attachmentNode?.p?.name, "failure.png")
      assert.strictEqual(attachmentNode?.p?.path, "/tmp/failure.png")

      // PlayStepFailure renders pending requests, page errors, console errors, and play transcript trace.
      const playTrace = addedNodes.flatMap((n) =>
        collectNodes(n, (x) => x.k === "trace" && x.p?.title === "Play transcript")
      )[0]
      assert.isDefined(playTrace)
      const allJson = frames.map((f) => JSON.stringify(f)).join("\n")
      assert.isTrue(allJson.includes("POST /api/orders"))
      assert.isTrue(allJson.includes("ReferenceError: foo is not defined"))
      assert.isTrue(allJson.includes("404 Not Found"))
      assert.isTrue(allJson.includes(" (app/Db, app/Cache)"))
      assert.isTrue(allJson.includes("app/server"))
      assert.isTrue(allJson.includes("db/postgres"))
      assert.isTrue(allJson.includes("worker · w1"))
      assert.isTrue(allJson.includes("Fixture failed: cache/redis [w1]"))
      assert.isTrue(allJson.includes("seed 99"))

      // Empty run renders a native Tern empty element.
      const emptyMessages = yield* runWithReporter([
        { _tag: "RunStarted", totalTests: 0 },
        {
          _tag: "RunFinished",
          report: {
            passed: 0,
            flaky: 0,
            failed: 0,
            skipped: 0,
            blocked: 0,
            total: 0,
            durationMs: 1,
            preRunFailures: [],
            teardownFailures: [],
            results: []
          }
        }
      ])
      const emptyFramesJson = emptyMessages.slice(2, -1).map((m) => m.body).join("\n")
      assert.isTrue(emptyFramesJson.includes("\"k\":\"empty\""))
      assert.isTrue(emptyFramesJson.includes("No tests matched"))
    }))

  it.effect("falls back to the configured reporter in TernReporter.auto when not inside Tern", () =>
    Effect.gen(function*() {
      const seen: Array<string> = []
      const fallback = Layer.succeed(
        Reporter.TestReporter,
        Reporter.TestReporter.of({
          onEvent: (event) =>
            Effect.sync(() => {
              seen.push(event._tag)
            })
        })
      )
      const prevProgram = process.env.TERM_PROGRAM
      const prevTerm = process.env.TERM
      try {
        process.env.TERM_PROGRAM = "xterm-256color"
        const plan = Runner.plan({ specs: [Spec.testSync("ok", () => Assert.isTrue(true))] })
        yield* Runner.run(plan).pipe(Effect.provide(TernReporter.auto({ fallback })))
        assert.isTrue(seen.includes("RunStarted"))
        assert.isTrue(seen.includes("TestFinished"))
        assert.isTrue(seen.includes("RunFinished"))

        seen.length = 0
        process.env.TERM_PROGRAM = "tern"
        process.env.TERM = "dumb"
        yield* Runner.run(plan).pipe(Effect.provide(TernReporter.auto({ fallback })))
      } finally {
        if (prevProgram === undefined) {
          delete process.env.TERM_PROGRAM
        } else {
          process.env.TERM_PROGRAM = prevProgram
        }
        if (prevTerm === undefined) {
          delete process.env.TERM
        } else {
          process.env.TERM = prevTerm
        }
      }
      assert.isTrue(seen.includes("RunStarted"))
      assert.isTrue(seen.includes("TestFinished"))
      assert.isTrue(seen.includes("RunFinished"))
    }))

  it("encodes OSC 7501 Program Status sequences with Base64 UTF-8 msg/title and clamped progress", () => {
    const seq = Reporter.encodeProgramStatus({
      state: "blocked",
      kind: "permission",
      app: "kurogo/testing",
      id: "suite/a",
      progress: 142,
      title: "Approval",
      msg: "Apply 3 changes? ✓"
    })
    const parsed = parseOsc7501(seq)
    assert.strictEqual(parsed.params.state, "blocked")
    assert.strictEqual(parsed.params.kind, "permission")
    assert.strictEqual(parsed.params.app, "kurogo/testing")
    assert.strictEqual(parsed.params.id, "suite/a")
    assert.strictEqual(parsed.params.progress, "100")
    assert.strictEqual(parsed.title, "Approval")
    assert.strictEqual(parsed.msg, "Apply 3 changes? ✓")
  })

  it.effect("emits OSC 7501 working/done/error/idle lifecycle in Reporter.programStatus and allows opt-out in TernReporter", () =>
    Effect.gen(function*() {
      const passingRaw: Array<string> = []
      const passingPlan = Runner.plan({
        specs: [
          Spec.testSync("one", () => Assert.isTrue(true)),
          Spec.testSync("two", () => Assert.strictEquals(1 + 1, 2))
        ]
      })
      yield* Runner.run(passingPlan).pipe(
        Effect.provide(
          Reporter.programStatus({
            app: "my-suite",
            write: (chunk) =>
              Effect.sync(() => {
                passingRaw.push(chunk)
              })
          })
        )
      )
      const passingStatuses = passingRaw.map(parseOsc7501)
      assert.strictEqual(passingStatuses[0]!.params.state, "working")
      assert.strictEqual(passingStatuses[0]!.params.app, "my-suite")
      assert.strictEqual(passingStatuses[0]!.params.progress, "0")
      assert.isTrue(passingStatuses.some((s) => s.params.state === "working" && s.params.progress === "50"))
      const lastPass = passingStatuses[passingStatuses.length - 1]!
      assert.strictEqual(lastPass.params.state, "done")
      assert.isTrue((lastPass.msg ?? "").includes("2 passed"))

      // Interrupted / unfinished scope emits state=idle on finalization.
      const abortedRaw: Array<string> = []
      yield* Effect.gen(function*() {
        const rep = yield* Reporter.TestReporter
        yield* rep.onEvent({ _tag: "RunStarted", totalTests: 5 })
      }).pipe(
        Effect.provide(
          Reporter.programStatus({
            write: (chunk) =>
              Effect.sync(() => {
                abortedRaw.push(chunk)
              })
          })
        )
      )
      const abortedStatuses = abortedRaw.map(parseOsc7501)
      assert.strictEqual(abortedStatuses[0]!.params.state, "working")
      assert.strictEqual(abortedStatuses[abortedStatuses.length - 1]!.params.state, "idle")

      // TernReporter.layer({ programStatus: false }) emits pure TSP with no OSC 7501.
      const pureTspRaw: Array<string> = []
      yield* Runner.run(passingPlan).pipe(
        Effect.provide(
          TernReporter.layer({
            surfaceId: "kurogo-pure-tsp",
            programStatus: false,
            write: (chunk) =>
              Effect.sync(() => {
                pureTspRaw.push(chunk)
              })
          })
        )
      )
      assert.strictEqual(partitionStream(pureTspRaw).osc7501.length, 0)
      assert.isTrue(partitionStream(pureTspRaw).tsp.length >= 4)
    }))

  it.effect("reports merged wall-clock suite duration for concurrent tests instead of summing", () =>
    Effect.gen(function*() {
      const suite = "Live Firefox: Downloads, File Choosers & FilePayload"
      const chunks: Array<string> = []
      const makeResult = (id: string, leaf: string, durationMs: number): Reporter.TestResult => ({
        id,
        path: [suite, leaf],
        name: `${suite} > ${leaf}`,
        tags: [],
        site: "/repo/test/downloads.spec.ts:10:3",
        status: "passed",
        attempts: 1,
        durationMs,
        assertionCount: 1,
        steps: [],
        artifacts: []
      })

      yield* Effect.gen(function*() {
        const rep = yield* Reporter.TestReporter
        yield* rep.onEvent({ _tag: "RunStarted", totalTests: 3, workers: 3 })
        yield* rep.onEvent({ _tag: "TestStarted", id: "t1", path: [suite, "a"], attempt: 1 })
        yield* rep.onEvent({ _tag: "TestStarted", id: "t2", path: [suite, "b"], attempt: 1 })
        yield* rep.onEvent({ _tag: "TestStarted", id: "t3", path: [suite, "c"], attempt: 1 })
        yield* TestClock.adjust("15500 millis")
        yield* rep.onEvent({ _tag: "TestFinished", result: makeResult("t1", "a", 15_500) })
        yield* TestClock.adjust("400 millis")
        yield* rep.onEvent({ _tag: "TestFinished", result: makeResult("t2", "b", 15_900) })
        yield* TestClock.adjust("100 millis")
        yield* rep.onEvent({ _tag: "TestFinished", result: makeResult("t3", "c", 16_000) })
      }).pipe(
        Effect.provide(
          TernReporter.layer({
            surfaceId: "kurogo-concurrent-dur",
            programStatus: false,
            write: (chunk) =>
              Effect.sync(() => {
                chunks.push(chunk)
              })
          })
        )
      )

      const bodies = reassemble(chunks).filter((m) => m.verb === "f").map((m) => m.body)
      const lastFrame = JSON.parse(bodies[bodies.length - 1]!) as { ops: ReadonlyArray<ReadonlyArray<unknown>> }
      const suiteDurOp = lastFrame.ops.find((op) => op[0] === "set" && op[1] === "suite.1.dur")
      assert.deepStrictEqual(suiteDurOp, ["set", "suite.1.dur", { spans: [{ t: "16.0 s", s: "strong warning mono" }] }])
    }))

  it.effect("formats matrix branches, pass ratios, clean Play details, and Suites stat tile on clean runs", () =>
    Effect.gen(function*() {
      const cleanResult: Reporter.TestResult = {
        id: "m1",
        path: ["[chromium]", "checkout", "submits order"],
        name: "[chromium] > checkout > submits order",
        tags: [],
        site: "/repo/test/checkout.spec.ts:12:3",
        status: "passed",
        attempts: 1,
        durationMs: 45,
        assertionCount: 3,
        steps: [],
        artifacts: []
      }
      const playFailureResult: Reporter.TestResult = {
        id: "p1",
        path: ["[firefox]", "checkout", "fails step"],
        name: "[firefox] > checkout > fails step",
        tags: [],
        site: "/repo/test/checkout.spec.ts:24:3",
        status: "failed",
        attempts: 1,
        durationMs: 1200,
        assertionCount: 1,
        failure: {
          _tag: "PlayStepFailure",
          phase: "execution",
          stepIndex: 1,
          stepLabel: "click Pay",
          transcript: [
            { index: 0, label: "goto /pay", durationMs: 80, status: "passed" },
            { index: 1, label: "click Pay", durationMs: 1120, status: "failed" }
          ],
          pendingRequests: ["POST /api/pay"],
          pageErrors: [],
          consoleErrors: [],
          message: [
            "Play failed at step 2 (click Pay)",
            "Page URL: https://shop.test/pay",
            "  ✓ 1. goto /pay (80ms)",
            "  ✗ 2. click Pay (1120ms)",
            "Pending held requests:",
            "  - POST /api/pay",
            "",
            "Button #pay did not become visible"
          ].join("\n")
        },
        steps: [],
        artifacts: []
      }

      const messages = yield* runWithReporter([
        {
          _tag: "RunStarted",
          totalTests: 2,
          workers: 4,
          suiteCounts: { "[chromium] › checkout": 1, "[firefox] › checkout": 1 }
        },
        { _tag: "TestFinished", result: cleanResult },
        { _tag: "TestFinished", result: playFailureResult },
        {
          _tag: "RunFinished",
          report: {
            passed: 1,
            flaky: 0,
            failed: 1,
            skipped: 0,
            blocked: 0,
            total: 2,
            durationMs: 1245,
            preRunFailures: [],
            teardownFailures: [],
            results: [cleanResult, playFailureResult]
          }
        }
      ])

      const frames = messages.slice(2, -1).map((m) =>
        JSON.parse(m.body) as { ops: ReadonlyArray<ReadonlyArray<unknown>> }
      )
      const allOps = frames.flatMap((f) => f.ops)
      const allJson = frames.map((f) => JSON.stringify(f)).join("\n")

      // Clean passing suite shows 1/1 ratio and info-styled matrix branch without brackets.
      assert.isTrue(allJson.includes("\"t\":\"1/1\",\"s\":\"success mono\""))
      assert.isTrue(allJson.includes("\"t\":\"chromium\",\"s\":\"info\""))
      assert.isTrue(allJson.includes("\"t\":\"firefox\",\"s\":\"info\""))

      // Play failure extracts Page URL as a clickable link in playmeta and strips duplicated transcript boilerplate.
      const addedNodes = allOps
        .filter((op) => op[0] === "add")
        .map((op) => op[4] as TspNodeLike)
      const playMeta = addedNodes.flatMap((n) => collectNodes(n, (x) => x.id.endsWith(".playmeta")))[0]
      assert.isDefined(playMeta)
      assert.isTrue(JSON.stringify(playMeta).includes("\"href\":\"https://shop.test/pay\""))
      const playMsg = addedNodes.flatMap((n) => collectNodes(n, (x) => x.id.endsWith(".msg")))[0]
      assert.isDefined(playMsg)
      assert.strictEqual(playMsg?.k, "text")
      assert.isTrue(JSON.stringify(playMsg).includes("Button #pay did not become visible"))
      assert.isFalse(JSON.stringify(playMsg).includes("Play failed at step 2"))

      // Suite heads link their spec file and carry glass hovercards; passing test rows keep source links in their hovercard.
      const suiteHead = addedNodes.flatMap((n) => collectNodes(n, (x) => x.id.endsWith(".head")))[0]
      assert.isDefined(suiteHead)
      assert.strictEqual(suiteHead?.p?.href, "/repo/test/checkout.spec.ts")
      assert.isDefined(suiteHead?.p?.hovercard)

      const suiteFileNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.id.endsWith(".file")))[0]
      assert.isDefined(suiteFileNode)
      assert.deepStrictEqual(suiteFileNode?.p?.spans, [
        { t: "checkout.spec.ts", s: "muted", href: "/repo/test/checkout.spec.ts" }
      ])

      const testRow = addedNodes.flatMap((n) => collectNodes(n, (x) => x.p?.role === "kurogo.row"))[0]
      assert.isDefined(testRow)
      assert.strictEqual(testRow?.p?.href, "/repo/test/checkout.spec.ts:12")
      assert.isDefined(testRow?.p?.hovercard)
      const testHoverJson = JSON.stringify(testRow?.p?.hovercard)
      assert.isTrue(testHoverJson.includes("/repo/test/checkout.spec.ts:12"))
      assert.isFalse(testHoverJson.includes("\"href\""))
      assert.isFalse(testHoverJson.includes("\"k\":\"Status\""))
      assert.isFalse(testHoverJson.includes("\"k\":\"Duration\""))

      // Test name itself is directly clickable to open file:line; no inline :line suffix.
      const testNameNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.p?.role === "kurogo.testname"))[0]
      assert.isDefined(testNameNode)
      assert.deepStrictEqual(testNameNode?.p?.spans, [
        { t: "submits order", href: "/repo/test/checkout.spec.ts:12" }
      ])
      const lineLinkNodes = addedNodes.flatMap((n) => collectNodes(n, (x) => x.p?.role === "kurogo.line"))
      assert.strictEqual(lineLinkNodes.length, 0)

      // Every kv item across the surface and inside hovercards must encode k/v as string or span array (never bare span object).
      const checkKvTree = (node: unknown): void => {
        if (typeof node !== "object" || node === null) return
        if (
          "k" in node && node.k === "kv" && "p" in node && typeof node.p === "object" && node.p !== null &&
          "items" in node.p && Array.isArray(node.p.items)
        ) {
          for (const item of node.p.items) {
            assert.isTrue(
              typeof item.k === "string" || Array.isArray(item.k),
              `kv.k must be string or span array: ${JSON.stringify(item)}`
            )
            assert.isTrue(
              typeof item.v === "string" || Array.isArray(item.v),
              `kv.v must be string or span array: ${JSON.stringify(item)}`
            )
          }
        }
        if ("p" in node && typeof node.p === "object" && node.p !== null && "hovercard" in node.p) {
          const hc = node.p.hovercard
          // Hovercards stay compact (no embedded trace rails).
          assert.isFalse(JSON.stringify(hc).includes("\"k\":\"trace\""))
          checkKvTree(hc)
        }
        if ("c" in node && Array.isArray(node.c)) {
          for (const child of node.c) checkKvTree(child)
        }
      }
      for (const n of addedNodes) checkKvTree(n)

      // Third stat tile shows Suites on runs with zero skipped/blocked tests.
      const lastStats = frames[frames.length - 1]!.ops.find((op) => op[0] === "set" && op[1] === "stats")
      assert.isDefined(lastStats)
      const statsProps = lastStats![2]
      assert.isTrue(typeof statsProps === "object" && statsProps !== null && "items" in statsProps)
      if (
        typeof statsProps === "object" &&
        statsProps !== null &&
        "items" in statsProps &&
        Array.isArray(statsProps.items)
      ) {
        const third = statsProps.items[2]
        assert.deepStrictEqual(third, { label: "Suites", value: "2", sub: "4 assertions" })
      }
    }))

  it.effect("preserves open parent Spec.step and trailing in-flight Play step on TimeoutFailure past 24 entries", () =>
    Effect.gen(function*() {
      const childSteps: Array<Reporter.StepNode> = Array.from({ length: 26 }, (_, i) => ({
        kind: "play" as const,
        label: `Locator.click [Step ${i + 1}]`,
        status: "passed" as const,
        durationMs: 5,
        children: []
      }))
      childSteps.push({
        kind: "play",
        label: "Page.goto \"http://127.0.0.1:3000/slow\"",
        status: "interrupted",
        durationMs: 59_800,
        callSite: "/repo/test/slow.spec.ts:18:5",
        children: []
      })
      const steps: Array<Reporter.StepNode> = [
        {
          kind: "step",
          label: "reload checkout flow",
          status: "interrupted",
          durationMs: 60_000,
          callSite: "/repo/test/slow.spec.ts:12:5",
          children: childSteps
        }
      ]

      const timedOutResult: Reporter.TestResult = {
        id: "t-timeout-play",
        path: ["e2e", "reloads page"],
        name: "e2e > reloads page",
        tags: [],
        site: "/repo/test/slow.spec.ts:10:3",
        status: "failed",
        attempts: 1,
        durationMs: 60_000,
        assertionCount: 0,
        failure: {
          _tag: "TimeoutFailure",
          phase: "execution",
          budgetMs: 60_000,
          activeStep: "reload checkout flow, Page.goto \"http://127.0.0.1:3000/slow\"",
          liveFibers: ["42"],
          message:
            "Test timed out after 60000ms during `reload checkout flow, Page.goto \"http://127.0.0.1:3000/slow\"`"
        },
        steps,
        artifacts: []
      }

      const chunks: Array<string> = []
      yield* Effect.gen(function*() {
        const rep = yield* Reporter.TestReporter
        yield* rep.onEvent({ _tag: "RunStarted", totalTests: 1, workers: 1 })
        yield* rep.onEvent({ _tag: "TestStarted", id: timedOutResult.id, path: timedOutResult.path, attempt: 1 })
        yield* rep.onEvent({ _tag: "TestFinished", result: timedOutResult })
        yield* rep.onEvent({
          _tag: "RunFinished",
          report: {
            total: 1,
            passed: 0,
            failed: 1,
            skipped: 0,
            blocked: 0,
            flaky: 0,
            durationMs: 60_000,
            results: [timedOutResult],
            preRunFailures: [],
            teardownFailures: []
          }
        })
      }).pipe(
        Effect.provide(
          TernReporter.layer({
            surfaceId: "kurogo-timeout-play",
            programStatus: false,
            write: (chunk) =>
              Effect.sync(() => {
                chunks.push(chunk)
              })
          })
        )
      )

      const frames = reassemble(chunks)
        .filter((m) => m.verb === "f")
        .map((m) => JSON.parse(m.body) as { ops: ReadonlyArray<ReadonlyArray<unknown>> })
      const addedNodes = frames.flatMap((f) => f.ops.filter((op) => op[0] === "add").map((op) => op[4] as TspNodeLike))
      const traceNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "trace" && x.p?.title === "Steps"))[0]
      assert.isDefined(traceNode)
      const lines = (traceNode?.p?.lines ?? []) as ReadonlyArray<{
        readonly id?: string
        readonly title?: string
        readonly status?: string
        readonly took?: number
      }>
      assert.strictEqual(lines.length, 24)
      assert.strictEqual(lines[0]?.id, "s0")
      assert.strictEqual(lines[0]?.title, "reload checkout flow")
      assert.strictEqual(lines[0]?.status, "pending")
      const last = lines[lines.length - 1]
      assert.strictEqual(last?.id, "s23")
      assert.strictEqual(last?.title, "› Page.goto \"http://127.0.0.1:3000/slow\"")
      assert.strictEqual(last?.status, "pending")
      assert.strictEqual(last?.took, 59_800)
    }))

  it.effect("renders test context annotations as a kv grid and notes as a rail trace on failure cards", () =>
    Effect.gen(function*() {
      const failedWithCtx: Reporter.TestResult = {
        id: "t-ctx",
        path: ["checkout", "charges card"],
        name: "charges card",
        tags: [],
        site: "test/checkout.spec.ts:12:3",
        status: "failed",
        attempts: 1,
        durationMs: 25,
        assertionCount: 1,
        failure: {
          _tag: "AssertionFailure",
          phase: "execution",
          operator: "Assert.strictEquals",
          expected: "200",
          actual: "402",
          message: "expected 200"
        },
        annotations: { userId: "123", orderId: "ord_42" },
        notes: [{ atMs: 7, message: "payment declined", data: "{\"code\":\"insufficient\"}" }],
        steps: [],
        artifacts: []
      }

      const chunks: Array<string> = []
      yield* Effect.gen(function*() {
        const rep = yield* Reporter.TestReporter
        yield* rep.onEvent({ _tag: "RunStarted", totalTests: 1, workers: 1 })
        yield* rep.onEvent({ _tag: "TestStarted", id: failedWithCtx.id, path: failedWithCtx.path, attempt: 1 })
        yield* rep.onEvent({ _tag: "TestFinished", result: failedWithCtx })
        yield* rep.onEvent({
          _tag: "RunFinished",
          report: {
            total: 1,
            passed: 0,
            failed: 1,
            skipped: 0,
            blocked: 0,
            flaky: 0,
            durationMs: 25,
            results: [failedWithCtx],
            preRunFailures: [],
            teardownFailures: []
          }
        })
      }).pipe(
        Effect.provide(
          TernReporter.layer({
            surfaceId: "kurogo-ctx-card",
            programStatus: false,
            write: (chunk) =>
              Effect.sync(() => {
                chunks.push(chunk)
              })
          })
        )
      )

      const frames = reassemble(chunks)
        .filter((m) => m.verb === "f")
        .map((m) => JSON.parse(m.body) as { ops: ReadonlyArray<ReadonlyArray<unknown>> })
      const addedNodes = frames.flatMap((f) => f.ops.filter((op) => op[0] === "add").map((op) => op[4] as TspNodeLike))
      const kvNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "kv" && x.id.endsWith(".context")))[0]
      assert.isDefined(kvNode)
      const items = (kvNode?.p?.items ?? []) as ReadonlyArray<{
        readonly k: string
        readonly v: ReadonlyArray<{ readonly t: string; readonly s?: string }>
      }>
      assert.deepStrictEqual(
        items,
        [
          { k: "userId", v: [{ t: "123", s: "mono" }] },
          { k: "orderId", v: [{ t: "ord_42", s: "mono" }] }
        ]
      )
      const notesNode = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "trace" && x.p?.title === "Notes"))[0]
      assert.isDefined(notesNode)
      const noteLines = (notesNode?.p?.lines ?? []) as ReadonlyArray<{
        readonly title?: string
        readonly detail?: string
        readonly took?: number
      }>
      assert.strictEqual(noteLines.length, 1)
      assert.strictEqual(noteLines[0]?.title, "payment declined")
      assert.strictEqual(noteLines[0]?.detail, "{\"code\":\"insufficient\"}")
      assert.strictEqual(noteLines[0]?.took, 7)
    }))

  it.effect("renders failed HTTP requests and collapsible ARIA snapshot section on PlayStepFailure cards", () =>
    Effect.gen(function*() {
      const ariaSnapshot = "- main:\n  - heading \"Checkout\" [level=1]\n  - button \"Pay now\""
      const failedPlay: Reporter.TestResult = {
        id: "t-play-aria",
        path: ["checkout", "submits payment"],
        name: "submits payment",
        tags: [],
        site: "test/checkout.spec.ts:30:3",
        status: "failed",
        attempts: 1,
        durationMs: 42,
        assertionCount: 1,
        failure: {
          _tag: "PlayStepFailure",
          phase: "execution",
          stepIndex: 3,
          stepLabel: "Expect.visible \"#receipt\"",
          transcript: [],
          pendingRequests: [],
          failedRequests: [
            "POST http://127.0.0.1:3000/api/orders -> 500 Internal Server Error",
            "GET http://127.0.0.1:3000/api/tax -> 502 Bad Gateway"
          ],
          pageErrors: [],
          consoleErrors: [],
          message: [
            "Play failed at step 3: Expect.visible \"#receipt\"",
            "",
            "Timed out waiting for #receipt",
            "",
            "Failed HTTP/network requests:",
            "  - POST http://127.0.0.1:3000/api/orders -> 500 Internal Server Error",
            "  - GET http://127.0.0.1:3000/api/tax -> 502 Bad Gateway"
          ].join("\n")
        },
        ariaSnapshot,
        steps: [],
        artifacts: []
      }

      const chunks: Array<string> = []
      yield* Effect.gen(function*() {
        const rep = yield* Reporter.TestReporter
        yield* rep.onEvent({ _tag: "RunStarted", totalTests: 1, workers: 1 })
        yield* rep.onEvent({ _tag: "TestStarted", id: failedPlay.id, path: failedPlay.path, attempt: 1 })
        yield* rep.onEvent({ _tag: "TestFinished", result: failedPlay })
        yield* rep.onEvent({
          _tag: "RunFinished",
          report: {
            total: 1,
            passed: 0,
            failed: 1,
            skipped: 0,
            blocked: 0,
            flaky: 0,
            durationMs: 42,
            results: [failedPlay],
            preRunFailures: [],
            teardownFailures: []
          }
        })
      }).pipe(
        Effect.provide(
          TernReporter.layer({
            surfaceId: "kurogo-play-aria",
            programStatus: false,
            write: (chunk) =>
              Effect.sync(() => {
                chunks.push(chunk)
              })
          })
        )
      )

      const frames = reassemble(chunks)
        .filter((m) => m.verb === "f")
        .map((m) => JSON.parse(m.body) as { ops: ReadonlyArray<ReadonlyArray<unknown>> })
      const addedNodes = frames.flatMap((f) => f.ops.filter((op) => op[0] === "add").map((op) => op[4] as TspNodeLike))

      const diagKv = addedNodes.flatMap((n) => collectNodes(n, (x) => x.k === "kv" && x.id.endsWith(".diag")))[0]
      assert.isDefined(diagKv)
      const diagItems = (diagKv?.p?.items ?? []) as ReadonlyArray<{
        readonly k: string
        readonly v: ReadonlyArray<{ readonly t: string; readonly s?: string }>
      }>
      const httpItem = diagItems.find((item) => item.k === "Failed HTTP (2)")
      assert.isDefined(httpItem)
      assert.include(httpItem?.v.map((r) => r.t).join("") ?? "", "POST http://127.0.0.1:3000/api/orders -> 500")

      const ariaSection = addedNodes.flatMap((n) =>
        collectNodes(n, (x) => x.k === "section" && x.id.endsWith(".aria"))
      )[0]
      assert.isDefined(ariaSection)
      const ariaHead = (ariaSection?.p?.head ?? []) as ReadonlyArray<{ readonly t: string }>
      assert.include(ariaHead.map((r) => r.t).join(""), "ARIA snapshot")
      const ariaCode = collectNodes(ariaSection!, (x) => x.k === "code")[0]
      assert.isDefined(ariaCode)
      assert.strictEqual(ariaCode?.p?.lang, "yaml")
      assert.strictEqual(ariaCode?.p?.text, ariaSnapshot)
    }))
})
