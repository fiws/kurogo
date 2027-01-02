/**
 * Programmatic Rolldown bundler for browser-side TypeScript scripts.
 *
 * Bundles each entrypoint as a self-contained ES2022 browser IIFE expression
 * and emits a single deterministic TypeScript module exporting those script
 * sources as string constants.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Rolldown from "rolldown"

/**
 * Bundling or validation error raised by {@link bundleEntry} or
 * {@link generateModule}.
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class ScriptBundlerError extends Data.TaggedError("ScriptBundlerError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

/**
 * Named browser script entrypoint to bundle.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ScriptEntry {
  readonly name: string
  readonly input: string
}

/**
 * Bundled expression output for a single {@link ScriptEntry}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BundledScript {
  readonly name: string
  readonly expression: string
  readonly watchFiles?: ReadonlyArray<string> | undefined
}

/**
 * Options for {@link bundleEntry}, {@link bundleEntries},
 * {@link generateModule}, and {@link generateEsmModule}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface BundleOptions {
  readonly tsconfig?: string | undefined
  /**
   * When `true`, enables full minification including identifier mangling.
   * When `false` (default), Rolldown still runs syntax compression (`compress: true, mangle: false`)
   * so output stays compact and comment-free while preserving readable identifier names.
   */
  readonly minify?: boolean | undefined
  readonly target?: string | undefined
}

const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const IIFE_VAR_NAME = "__kurogo_script__"

const formatErrorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error)

const isSingleAssignmentExpression = (source: string): boolean => {
  try {
    // Parse-only validation (does not execute `source`).
    // Checking ternary consequent grammar (`void 0 ? <expr> : 0`) requires a single
    // AssignmentExpression, rejecting top-level comma expressions / merged `var` declarators
    // as well as multi-statement bodies.
    return typeof new Function(`return (\n${source}\n);`) === "function" &&
      typeof new Function(`return void 0 ? \n${source}\n : 0;`) === "function"
  } catch {
    return false
  }
}

const normalizeToExpression = (rawCode: string): string => {
  const cleaned = rawCode
    .replace(/\r\n/g, "\n")
    .trim()

  const match = new RegExp(`^var ${IIFE_VAR_NAME}\\s*=\\s*([\\s\\S]+?);?$`).exec(cleaned)
  if (match !== null) {
    const rest = match[1].trim()
    // Safe to unwrap directly only when the entire bundle is a single AssignmentExpression.
    if (isSingleAssignmentExpression(rest)) {
      return rest.startsWith("(") ? rest : `(${rest})`
    }
  }

  return `(() => {\n${cleaned}\nreturn ${IIFE_VAR_NAME};\n})()`
}

/**
 * Bundles a single browser-side TypeScript entrypoint with Rolldown into a
 * self-contained JS expression evaluating to the module's default export.
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const bundleEntry = Effect.fnUntraced(function*(
  entry: ScriptEntry,
  options?: BundleOptions | undefined
): Effect.fn.Return<BundledScript, ScriptBundlerError> {
  if (!VALID_IDENTIFIER.test(entry.name)) {
    return yield* new ScriptBundlerError({
      message: `Invalid export identifier "${entry.name}". Expected a valid JavaScript identifier.`
    })
  }

  const target = options?.target ?? "es2022"
  const minify: boolean | Rolldown.MinifyOptions = options?.minify === true
    ? true
    : { compress: true, mangle: false }

  const { output, watchFiles } = yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        Rolldown.rolldown({
          input: entry.input,
          platform: "browser",
          ...(options?.tsconfig !== undefined ? { tsconfig: options.tsconfig } : {}),
          transform: {
            target
          },
          treeshake: true
        }),
      catch: (cause) =>
        new ScriptBundlerError({
          message: `Failed to bundle "${entry.name}" (${entry.input}): ${formatErrorMessage(cause)}`,
          cause
        })
    }),
    (bundle) =>
      Effect.tryPromise({
        try: async () => {
          const generated = await bundle.generate({
            format: "iife",
            name: IIFE_VAR_NAME,
            exports: "default",
            codeSplitting: false,
            comments: false,
            keepNames: false,
            minify
          })
          const files = await bundle.watchFiles
          return { output: generated, watchFiles: files }
        },
        catch: (cause) =>
          new ScriptBundlerError({
            message: `Failed to generate bundle for "${entry.name}" (${entry.input}): ${formatErrorMessage(cause)}`,
            cause
          })
      }),
    (bundle) => Effect.tryPromise(() => bundle.close()).pipe(Effect.ignore)
  )

  const chunks = output.output.filter((item): item is Rolldown.OutputChunk => item.type === "chunk")
  if (output.output.length !== 1 || chunks.length !== 1) {
    return yield* new ScriptBundlerError({
      message:
        `Expected exactly 1 output chunk and no extra assets for "${entry.name}", received ${output.output.length} output item(s) (${chunks.length} chunk(s)).`
    })
  }

  const chunk = chunks[0]
  const externalImports = [...chunk.imports, ...chunk.dynamicImports]
  if (externalImports.length > 0) {
    return yield* new ScriptBundlerError({
      message: `Browser script "${entry.name}" (${entry.input}) has unresolved or external imports: ${
        externalImports.join(", ")
      }.`
    })
  }
  if (!chunk.exports.includes("default")) {
    return yield* new ScriptBundlerError({
      message: `Browser script "${entry.name}" (${entry.input}) must have a default export.`
    })
  }

  const mergedWatchFiles = Array.from(new Set([...watchFiles, ...chunk.moduleIds])).sort()

  return {
    name: entry.name,
    expression: normalizeToExpression(chunk.code),
    watchFiles: mergedWatchFiles
  }
})

/**
 * Bundles all provided browser script entrypoints after validating uniqueness.
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const bundleEntries = Effect.fnUntraced(function*(
  entries: ReadonlyArray<ScriptEntry>,
  options?: BundleOptions | undefined
): Effect.fn.Return<ReadonlyArray<BundledScript>, ScriptBundlerError> {
  if (entries.length === 0) {
    return yield* new ScriptBundlerError({
      message: "At least one script entry is required."
    })
  }

  const seenNames = new Set<string>()
  for (const entry of entries) {
    if (seenNames.has(entry.name)) {
      return yield* new ScriptBundlerError({
        message: `Duplicate export identifier "${entry.name}".`
      })
    }
    seenNames.add(entry.name)
  }

  return yield* Effect.forEach(
    entries,
    (entry) => bundleEntry(entry, options),
    { concurrency: "unbounded" }
  )
})

/**
 * Formats bundled browser script expressions as a TypeScript module exporting
 * each expression as a `@internal` string constant.
 *
 * @stability experimental
 * @category formatting
 * @since 0.1.0
 */
export const formatModule = (scripts: ReadonlyArray<BundledScript>): string => {
  const lines: Array<string> = [
    "// AUTO-GENERATED by @kurogo/script-bundler — DO NOT EDIT.",
    ""
  ]
  for (const script of scripts) {
    if (!VALID_IDENTIFIER.test(script.name)) {
      throw new ScriptBundlerError({
        message: `Invalid export identifier "${script.name}". Expected a valid JavaScript identifier.`
      })
    }
    lines.push("/** @internal */")
    lines.push(`export const ${script.name}: string = ${JSON.stringify(script.expression)}`)
    lines.push("")
  }
  return `${lines.join("\n")}`
}

/**
 * Formats bundled browser script expressions as a static ES module exporting
 * each expression as a plain string constant with zero runtime dependencies.
 *
 * @stability experimental
 * @category formatting
 * @since 0.1.0
 */
export const formatEsmModule = (scripts: ReadonlyArray<BundledScript>): string => {
  const lines: Array<string> = [
    "// AUTO-GENERATED by @kurogo/script-bundler — DO NOT EDIT.",
    ""
  ]
  for (const script of scripts) {
    if (!VALID_IDENTIFIER.test(script.name)) {
      throw new ScriptBundlerError({
        message: `Invalid export identifier "${script.name}". Expected a valid JavaScript identifier.`
      })
    }
    lines.push(`export const ${script.name} = ${JSON.stringify(script.expression)}`)
    lines.push("")
  }
  return `${lines.join("\n")}`
}

/**
 * Bundles all provided browser script entrypoints and returns the generated
 * TypeScript module source.
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const generateModule = Effect.fnUntraced(function*(
  entries: ReadonlyArray<ScriptEntry>,
  options?: BundleOptions | undefined
): Effect.fn.Return<string, ScriptBundlerError> {
  const bundled = yield* bundleEntries(entries, options)
  return formatModule(bundled)
})

/**
 * Bundles all provided browser script entrypoints and returns a static ES
 * module exporting each bundled script expression.
 *
 * @stability experimental
 * @category bundling
 * @since 0.1.0
 */
export const generateEsmModule = Effect.fnUntraced(function*(
  entries: ReadonlyArray<ScriptEntry>,
  options?: BundleOptions | undefined
): Effect.fn.Return<string, ScriptBundlerError> {
  const bundled = yield* bundleEntries(entries, options)
  return formatEsmModule(bundled)
})
