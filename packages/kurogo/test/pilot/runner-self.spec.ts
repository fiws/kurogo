import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Console, Context, Effect, Fiber, Layer, Ref, Schema, Stream } from "effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as TestClock from "effect/testing/TestClock"
import * as TestConsole from "effect/testing/TestConsole"
import { Assert, Given, Harness, Reporter, Runner, ServerHarness, Spec } from "kurogo/test"
import * as NodeHttp from "node:http"

class DomainFailure extends Schema.TaggedError<DomainFailure>()("DomainFailure", {
  code: Schema.Int
}) {}

class Counter extends Context.Service<Counter, {
  readonly inc: Effect.Effect<number>
  readonly get: Effect.Effect<number>
}>()("pilot/Counter") {}

class SharedTag extends Context.Service<SharedTag, {
  readonly buildId: number
}>()("pilot/SharedTag") {}

class Engine extends Context.Service<Engine, { readonly name: string }>()("pilot/Engine") {}

const makeCounterLayer = () =>
  Layer.effect(
    Counter,
    Effect.map(Ref.make(0), (ref) =>
      Counter.of({
        inc: Ref.updateAndGet(ref, (n) => n + 1),
        get: Ref.get(ref)
      }))
  )

const runSubPlan = (
  specs: ReadonlyArray<Spec.Spec<never, Harness.ClockMode>>,
  options?: Runner.RunOptions
): Effect.Effect<Reporter.RunReport> =>
  Runner.run(Runner.plan({ specs }), options).pipe(
    Effect.provide(Reporter.silent)
  )

export const runnerSelfSpec = Spec.suite("kurogo/test runner kernel", [
  Spec.suite("five-tier Harness lifecycles & retry isolation", [
    Spec.test("shares run harness across sibling specs, closes suite harness on suite end, and rebuilds attempt on retry", () =>
      Effect.gen(function*() {
        let runBuilds = 0
        let runCloses = 0
        let suiteBuilds = 0
        let suiteCloses = 0
        let testBuilds = 0
        let testCloses = 0
        let attemptBuilds = 0
        let attemptCloses = 0

        const runHarness = Harness.run(
          "test/lifecycle/run",
          Layer.effect(
            SharedTag,
            Effect.acquireRelease(
              Effect.sync(() => ({ buildId: ++runBuilds })),
              () =>
                Effect.sync(() => {
                  runCloses += 1
                })
            )
          )
        )

        const suiteHarness = Given.suite(
          "SuiteToken",
          Effect.acquireRelease(
            Effect.sync(() => ++suiteBuilds),
            () =>
              Effect.sync(() => {
                suiteCloses += 1
              })
          )
        )

        const testHarness = Given.test(
          "TestToken",
          Effect.acquireRelease(
            Effect.sync(() => ++testBuilds),
            () =>
              Effect.sync(() => {
                testCloses += 1
              })
          )
        )

        const attemptHarness = Given.attempt(
          "AttemptToken",
          Effect.acquireRelease(
            Effect.sync(() => ++attemptBuilds),
            () =>
              Effect.sync(() => {
                attemptCloses += 1
              })
          )
        )

        let flakyRuns = 0
        const inner = Spec.given("suite-a", suiteHarness, [
          Spec.given("per-test", testHarness, [
            Spec.given("per-attempt", attemptHarness, [
              Spec.test("retries once with fresh attempt harness and preserved test harness", () =>
                Effect.gen(function*() {
                  const shared = yield* SharedTag
                  const s = yield* suiteHarness
                  const t = yield* testHarness
                  const a = yield* attemptHarness
                  flakyRuns += 1
                  yield* Assert.strictEqual(shared.buildId, 1)
                  yield* Assert.strictEqual(s, 1)
                  yield* Assert.strictEqual(t, 1)
                  if (flakyRuns === 1) {
                    yield* Assert.strictEqual(a, 1)
                    return yield* Assert.fail("transient failure on attempt 1")
                  }
                  yield* Assert.strictEqual(a, 2)
                })).pipe(Spec.retry(1)),

              Spec.test("shares run & suite harnesses with sibling test", () =>
                Effect.gen(function*() {
                  const shared = yield* SharedTag
                  const s = yield* suiteHarness
                  yield* Assert.strictEqual(shared.buildId, 1)
                  yield* Assert.strictEqual(s, 1)
                }))
            ])
          ])
        ]).pipe(Spec.provide(runHarness), Spec.sequential)

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 2)
        yield* Assert.strictEqual(report.failed, 0)
        yield* Assert.strictEqual(runBuilds, 1)
        yield* Assert.strictEqual(runCloses, 1)
        yield* Assert.strictEqual(suiteBuilds, 1)
        yield* Assert.strictEqual(suiteCloses, 1)
        yield* Assert.strictEqual(testBuilds, 2)
        yield* Assert.strictEqual(testCloses, 2)
        yield* Assert.strictEqual(attemptBuilds, 3)
        yield* Assert.strictEqual(attemptCloses, 3)
      })),

    Spec.test("supports recursive Spec.given branching with yieldable Given tokens", () =>
      Effect.gen(function*() {
        const BaseValue = Given.attempt("BaseValue", Effect.succeed(10))
        const Doubled = Given.attempt(
          "Doubled",
          Effect.map(BaseValue, (n) => n * 2)
        )
        const Tripled = Given.attempt(
          "Tripled",
          Effect.map(BaseValue, (n) => n * 3)
        )

        const tree = Spec.given("base 10", BaseValue, [
          Spec.given("doubled branch", Doubled, [
            Spec.test("yields 20", () =>
              Effect.gen(function*() {
                yield* Assert.strictEqual(yield* BaseValue, 10)
                yield* Assert.strictEqual(yield* Doubled, 20)
              }))
          ]),
          Spec.given("tripled branch", Tripled, [
            Spec.test("yields 30", () =>
              Effect.gen(function*() {
                yield* Assert.strictEqual(yield* BaseValue, 10)
                yield* Assert.strictEqual(yield* Tripled, 30)
              }))
          ])
        ])

        const report = yield* runSubPlan([tree])
        yield* Assert.strictEqual(report.passed, 2)
        yield* Assert.strictEqual(report.failed, 0)
      })),

    Spec.test("preserves typed HarnessBuildFailure and marks dependent tests BlockedByHarness", () =>
      Effect.gen(function*() {
        let buildAttempts = 0
        const brokenRun = Harness.run(
          "test/broken-run",
          Layer.effect(
            SharedTag,
            Effect.suspend(() => {
              buildAttempts += 1
              return Effect.fail(new DomainFailure({ code: 503 }))
            })
          )
        )

        const spec = Spec.suite("depends on broken run", [
          Spec.test("t1", () =>
            Effect.gen(function*() {
              const s = yield* SharedTag
              yield* Assert.isDefined(s)
            })),
          Spec.test("t2", () =>
            Effect.gen(function*() {
              const s = yield* SharedTag
              yield* Assert.isDefined(s)
            }))
        ]).pipe(Spec.provide(brokenRun), Spec.sequential)

        const report = yield* runSubPlan([spec])
        yield* Assert.strictEqual(buildAttempts, 1)
        yield* Assert.strictEqual(report.blocked, 2)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "HarnessBuildFailure")
        yield* Assert.strictEqual(report.results[1]?.failure?._tag, "BlockedByHarness")
      })),

    Spec.test("enforces ResourceCapacity permits without burning test body timeouts", () =>
      Effect.gen(function*() {
        let active = 0
        let maxObserved = 0

        const bounded = Harness.run(
          "test/bounded-pool",
          Layer.succeed(SharedTag, { buildId: 1 }),
          { capacity: { _tag: "Slots", permits: 2 } }
        )

        const makeItem = (i: number) =>
          Spec.test(`work-${i}`, () =>
            Effect.gen(function*() {
              yield* SharedTag
              active += 1
              if (active > maxObserved) maxObserved = active
              yield* Effect.sleep("40 millis")
              active -= 1
              yield* Assert.isTrue(maxObserved <= 2)
            })).pipe(Spec.timeout("200 millis"))

        const spec = Spec.suite("bounded", [1, 2, 3, 4, 5].map(makeItem)).pipe(
          Spec.provide(bounded)
        )

        const report = yield* runSubPlan([spec], { concurrency: 5 })
        yield* Assert.strictEqual(report.passed, 5)
        yield* Assert.strictEqual(maxObserved, 2)
      }))
  ]),

  Spec.suite("TestClock determinism & Supervisor invariants", [
    Spec.test("drives TestClock and TestConsole deterministically", () =>
      Effect.gen(function*() {
        const inner = Spec.test("virtual sleep + console", () =>
          Effect.gen(function*() {
            let done = false
            const fiber = yield* Effect.gen(function*() {
              yield* Effect.sleep("10 seconds")
              yield* Console.log("woke-up")
              done = true
            }).pipe(Effect.forkChild)

            yield* TestClock.adjust("5 seconds")
            yield* Assert.isFalse(done)

            yield* TestClock.adjust("5 seconds")
            yield* Fiber.join(fiber)
            yield* Assert.isTrue(done)
            const lines = yield* TestConsole.logLines
            yield* Assert.equal(lines, ["woke-up"])
          })).pipe(
            Spec.provide(Harness.testClock()),
            Spec.provide(Harness.testConsole())
          )

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      })),

    Spec.test("detects TestClock deadlocks immediately instead of waiting for body timeout", () =>
      Effect.gen(function*() {
        const inner = Spec.test("deadlocked sleep", () =>
          Effect.gen(function*() {
            yield* Effect.sleep("5 minutes")
            yield* Assert.isTrue(true)
          })).pipe(
            Spec.provide(Harness.testClock()),
            Spec.timeout("5 seconds")
          )

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        const failure = report.results[0]?.failure
        yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(failure.reasons[0]?._tag, "ClockDeadlock")
        }
        yield* Assert.lt(report.results[0]?.durationMs ?? 9999, 2000)
      })),

    Spec.test("detects untracked external promises (LiveWaitInVirtualClock) inside virtual-clock tests", () =>
      Effect.gen(function*() {
        const inner = Spec.test("stray promise wait", () =>
          Effect.gen(function*() {
            yield* Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  setTimeout(resolve, 15)
                })
            )
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(Harness.testClock()))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        const failure = report.results[0]?.failure
        yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(failure.reasons[0]?._tag, "LiveWaitInVirtualClock")
        }
      })),

    Spec.test("detects VacuousTest (0 assertions) unless explicitly opted out", () =>
      Effect.gen(function*() {
        const vacuous = Spec.test("does nothing", () => Effect.void)
        const witnessed = Spec.test("witnessed", () => Assert.witnessed("verified side-effect"))
        const allowed = Spec.test("allowed", () => Effect.void).pipe(
          Spec.allowZeroAssertions("smoke check")
        )

        const report = yield* runSubPlan([vacuous, witnessed, allowed])
        yield* Assert.strictEqual(report.passed, 2)
        yield* Assert.strictEqual(report.failed, 1)
        const failure = report.results[0]?.failure
        yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(failure.reasons[0]?._tag, "VacuousTest")
        }
      })),

    Spec.test("detects leaked detached fibers while allowing Effect.forkScoped fibers cleanly", () =>
      Effect.gen(function*() {
        const leaked = Spec.test("leaks detached fiber", () =>
          Effect.gen(function*() {
            yield* Effect.forkDetach(Effect.never)
            yield* Assert.isTrue(true)
          }))

        const scoped = Spec.test("closes scoped fiber cleanly", () =>
          Effect.gen(function*() {
            yield* Effect.forkScoped(Effect.never)
            yield* Assert.isTrue(true)
          }))

        const report = yield* runSubPlan([leaked, scoped])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.failed, 1)
        const failure = report.results[0]?.failure
        yield* Assert.strictEqual(failure?._tag, "InvariantViolation")
        if (failure?._tag === "InvariantViolation") {
          yield* Assert.strictEqual(failure.reasons[0]?._tag, "LeakedFiber")
        }
      })),

    Spec.test("runs Scope finalizers uninterruptibly after body timeout", () =>
      Effect.gen(function*() {
        let finalized = false
        const timedOut = Spec.test("hangs until timeout", () =>
          Effect.gen(function*() {
            yield* Effect.addFinalizer(() =>
              Effect.sleep("25 millis").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    finalized = true
                  })
                )
              )
            )
            return yield* Effect.never
          })).pipe(Spec.timeout("60 millis"), Spec.teardownTimeout("2 seconds"))

        const report = yield* runSubPlan([timedOut])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "TimeoutFailure")
        yield* Assert.isTrue(finalized)
      }))
  ]),

  Spec.suite("Assert, Spec.prop, Spec.matrix, Spec.step & CLI", [
    Spec.test("covers Assert.all multi-failure collection, Assert.decodes, and typed failure assertions", () =>
      Effect.gen(function*() {
        const User = Schema.Struct({ name: Schema.String, age: Schema.Int })
        const decoded = yield* Assert.decodes(User, { name: "Ada", age: 36 })
        yield* Assert.schemaEqual(User, decoded, { name: "Ada", age: 36 })

        const failErr = yield* Assert.effectFailsWithTag(
          Effect.fail(new DomainFailure({ code: 404 })),
          "DomainFailure"
        )
        yield* Assert.strictEqual(failErr.code, 404)

        const exit = yield* Effect.exit(
          Assert.all(
            Assert.strictEqual(1, 2, "first"),
            Assert.strictEqual("a", "b", "second")
          )
        )
        const combined = yield* Assert.failsWithTag(exit, "AssertionFailure")
        yield* Assert.includes(combined.actual, "2 of 2 failed")
        yield* Assert.includes(combined.actual, "first")
        yield* Assert.includes(combined.actual, "second")
      })),

    Spec.test("runs Schema-driven Spec.prop with shrinking on falsification", () =>
      Effect.gen(function*() {
        const Pair = Schema.Struct({
          a: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 }))),
          b: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 50 })))
        })

        const passing = Spec.prop("addition commutes", [Pair], (pair) =>
          Assert.strictEqual(pair.a + pair.b, pair.b + pair.a), { runs: 40, seed: 123 })

        const failing = Spec.prop("falsifies broken bound", [Pair], (pair) =>
          Assert.lte(pair.a + pair.b, 20), { runs: 80, seed: 123 })

        const report = yield* runSubPlan([passing, failing])
        yield* Assert.strictEqual(report.passed, 1)
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.results[1]?.failure?._tag, "PropertyFalsified")
      })),

    Spec.test("expands Spec.matrix with skipForTag, filters via CLI args, and forbids Spec.only when configured", () =>
      Effect.gen(function*() {
        const matrixSpec = Spec.suite("engine", [
          Spec.test("runs everywhere", () =>
            Effect.gen(function*() {
              const e = yield* Engine
              yield* Assert.isTrue(e.name.length > 0)
            })),
          Spec.test("alpha only", () =>
            Effect.gen(function*() {
              const e = yield* Engine
              yield* Assert.strictEqual(e.name, "alpha")
            })).pipe(Spec.skipForTag("engine:beta", "alpha-only"))
        ]).pipe(
          Spec.matrix(
            {
              alpha: Harness.run("engine/alpha", Layer.succeed(Engine, { name: "alpha" })),
              beta: Harness.run("engine/beta", Layer.succeed(Engine, { name: "beta" }))
            },
            { tagPrefix: "engine" }
          )
        )

        const report = yield* runSubPlan([matrixSpec])
        yield* Assert.strictEqual(report.passed, 3)
        yield* Assert.strictEqual(report.skipped, 1)

        const onlySpec = Spec.test("focused", () => Assert.isTrue(true)).pipe(Spec.only)
        const forbidReport = yield* runSubPlan([onlySpec], { forbidOnly: true })
        yield* Assert.strictEqual(forbidReport.preRunFailures.length, 1)
        yield* Assert.strictEqual(forbidReport.preRunFailures[0]?._tag, "PreRunViolation")

        const parsed = Runner.parseArgs([
          "--filter",
          "checkout",
          "--tag=e2e",
          "--profile",
          "chromium",
          "--seed",
          "99",
          "--forbid-only",
          "--json",
          "--concurrency",
          "4"
        ])
        yield* Assert.equal(parsed, {
          json: true,
          filter: "checkout",
          tag: "e2e",
          profile: "chromium",
          seed: 99,
          forbidOnly: true,
          concurrency: 4
        })
      })),

    Spec.test("records hierarchical Spec.step trees and emits live Runner.stream events", () =>
      Effect.gen(function*() {
        const inner = Spec.test("steps", () =>
          Effect.gen(function*() {
            const val = yield* Spec.step(
              "outer",
              Effect.gen(function*() {
                yield* Spec.step("inner", Assert.strictEqual(2 + 2, 4))
                return 42
              })
            )
            yield* Assert.strictEqual(val, 42)
          }))

        const plan = Runner.plan({ specs: [inner] })
        const streamed = yield* Stream.runCollect(Runner.stream(plan))
        const events = streamed.map((ev) => ev._tag)
        yield* Assert.includes(events, "RunStarted")
        yield* Assert.includes(events, "TestStarted")
        yield* Assert.includes(events, "TestFinished")
        yield* Assert.includes(events, "RunFinished")
        const finished = streamed.find((e) => e._tag === "TestFinished")
        yield* Assert.isDefined(finished)
        if (finished?._tag === "TestFinished") {
          yield* Assert.strictEqual(finished.result.steps[0]?.label, "outer")
          yield* Assert.strictEqual(finished.result.steps[0]?.children[0]?.label, "inner")
        }
      })),

    Spec.test("provides plain Layers cleanly via explicit Spec.provideAttempt/Suite/Test helpers", () =>
      Effect.gen(function*() {
        const inner = Spec.suite("isolated attempts", [
          Spec.test("a", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              yield* Assert.strictEqual(yield* c.inc, 1)
            })),
          Spec.test("b", () =>
            Effect.gen(function*() {
              const c = yield* Counter
              yield* Assert.strictEqual(yield* c.inc, 1)
            }))
        ]).pipe(Spec.provideAttempt(makeCounterLayer()))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 2)
      }))
  ]),

  Spec.suite("ServerHarness (inProcess, command, external)", [
    Spec.test("boots an in-process Effect HttpServer on ephemeral port 0", () =>
      Effect.gen(function*() {
        const routes = HttpRouter.add(
          "GET",
          "/ping",
          HttpServerResponse.text("pong")
        )
        const httpLayer = HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }))
        )
        const appHarness = ServerHarness.inProcess("test/in-process-api", httpLayer, { tier: "run" })

        const inner = Spec.test("fetches live response from in-process AppServer", () =>
          Effect.gen(function*() {
            const app = yield* ServerHarness.AppServer
            const text = yield* Effect.tryPromise(() => fetch(`${app.url}/ping`).then((r) => r.text()))
            yield* Assert.strictEqual(text, "pong")
          })).pipe(Spec.provide(appHarness))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      })),

    Spec.test("spawns an external CLI server with LogUrl port 0 extraction and tears it down cleanly", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('hello-from-cmd:' + req.url); });",
          "srv.listen(0, '127.0.0.1', () => { console.log('READY http://127.0.0.1:' + srv.address().port); });",
          "process.on('SIGTERM', () => { srv.close(() => process.exit(0)); });"
        ].join(" ")

        const cmdServer = ServerHarness.command("test/cmd-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds",
          teardownTimeout: "5 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const inner = Spec.test("reaches spawned command server and reads logs", () =>
          Effect.gen(function*() {
            const app = yield* ServerHarness.AppServer
            const body = yield* Effect.tryPromise(() => fetch(`${app.url}/ok`).then((r) => r.text()))
            yield* Assert.strictEqual(body, "hello-from-cmd:/ok")
            const logs = yield* app.recentLogs
            yield* Assert.isTrue(logs.some((line) => line.includes("READY http://127.0.0.1:")))
          })).pipe(Spec.provide(cmdServer))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.passed, 1)
      })),

    Spec.test("fails fast with HarnessCrashed if a spawned command server crashes mid-test", () =>
      Effect.gen(function*() {
        const script = [
          "const http = require('node:http');",
          "const srv = http.createServer((req, res) => { res.end('ok'); });",
          "srv.listen(0, '127.0.0.1', () => {",
          "  console.log('READY http://127.0.0.1:' + srv.address().port);",
          "  setTimeout(() => { console.error('fatal boom'); process.exit(42); }, 80);",
          "});"
        ].join(" ")

        const crashServer = ServerHarness.command("test/crash-server", {
          command: process.execPath,
          args: ["-e", script],
          ready: { _tag: "LogUrl", pattern: /READY\s+(http:\/\/127\.0\.0\.1:\d+)/ },
          buildTimeout: "10 seconds"
        }).pipe(Harness.provide(Harness.run("NodeServices", NodeServices.layer)))

        const inner = Spec.test("aborts immediately when server crashes", () =>
          Effect.gen(function*() {
            yield* ServerHarness.AppServer
            yield* Effect.sleep("5 seconds")
            yield* Assert.isTrue(true)
          })).pipe(Spec.provide(crashServer), Spec.timeout("5 seconds"))

        const report = yield* runSubPlan([inner])
        yield* Assert.strictEqual(report.failed, 1)
        yield* Assert.strictEqual(report.results[0]?.failure?._tag, "HarnessCrashed")
        yield* Assert.includes(report.results[0]?.failure?.message ?? "", "fatal boom")
      }))
  ])
])
