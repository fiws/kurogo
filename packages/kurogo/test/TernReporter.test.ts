import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Assert, Reporter, Runner, Spec, TernReporter } from "kurogo/testing"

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

const reassemble = (frames: ReadonlyArray<string>): ReadonlyArray<{ verb: string; body: string }> => {
  const out: Array<{ verb: string; body: string }> = []
  let active: { verb: string; chunkId: string; body: string } | undefined = undefined
  for (const frame of frames) {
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

  it("detects Tern availability from environment variables", () => {
    assert.isTrue(TernReporter.isAvailable({ TERM_PROGRAM: "tern" }))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "iTerm.app" }))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", TERN_TSP: "0" }))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", STY: "1234.pts-0" }))
    assert.isFalse(TernReporter.isAvailable({ TERM_PROGRAM: "tern", ZELLIJ: "0" }))
  })

  it.effect("streams a rich live flow surface with active shimmer, suite rings, native diffs, step traces, and footer rule", () =>
    Effect.gen(function*() {
      const raw: Array<string> = []
      let flakyAttempt = 0
      const plan = Runner.plan({
        specs: [
          Spec.suite("green suite", [
            Spec.test("passes cleanly", () => Assert.strictEqual(2 + 2, 4)),
            Spec.test("skipped case", () => Assert.isTrue(true)).pipe(Spec.skip("not ready"))
          ]),
          Spec.suite("outer", [
            Spec.suite("mixed suite", [
              Spec.test("flaky pass", () =>
                Effect.gen(function*() {
                  flakyAttempt += 1
                  if (flakyAttempt === 1) return yield* Assert.fail("transient")
                  yield* Assert.isTrue(true)
                })).pipe(Spec.retry(1)),
              Spec.test("diff failure", () => Spec.step("compare", Assert.equal({ ok: false }, { ok: true })))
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

      // Suite sections are created with collapsible: true, a child row head, and an inline ring meter.
      const allOps = frames.flatMap((f) => f.ops)
      const suiteAdds = allOps.filter(
        (op) => op[0] === "add" && op[2] === "results" && (op[4] as TspNodeLike).k === "section"
      )
      assert.strictEqual(suiteAdds.length, 2)
      for (const add of suiteAdds) {
        const sec = add[4] as TspNodeLike
        assert.strictEqual(sec.p?.collapsible, true)
        assert.strictEqual(sec.p?.head, `${sec.id}.head`)
        const ring = findNode(sec, (n) => n.id === `${sec.id}.ring` && n.k === "meter")
        assert.isDefined(ring)
        assert.strictEqual(ring?.p?.style, "ring")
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
        { _tag: "RunStarted", totalTests: 2 },
        { _tag: "FixtureBuilt", fixtureId: "db/postgres", tier: "run", durationMs: 85 },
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
      assert.isTrue(allJson.includes("db/postgres"))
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
      const prev = process.env.TERM_PROGRAM
      try {
        process.env.TERM_PROGRAM = "xterm-256color"
        const plan = Runner.plan({ specs: [Spec.test("ok", () => Assert.isTrue(true))] })
        yield* Runner.run(plan).pipe(Effect.provide(TernReporter.auto({ fallback })))
      } finally {
        if (prev === undefined) {
          delete process.env.TERM_PROGRAM
        } else {
          process.env.TERM_PROGRAM = prev
        }
      }
      assert.isTrue(seen.includes("RunStarted"))
      assert.isTrue(seen.includes("TestFinished"))
      assert.isTrue(seen.includes("RunFinished"))
    }))
})
