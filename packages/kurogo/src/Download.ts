/**
 * File download handle interface and guards.
 *
 * Downloads are captured via {@link Page.Page.withDownload} or
 * {@link Page.Page.expectEvent} (`"download"`). Metadata (`id`, `url`,
 * `suggestedFilename`, `page`) is available immediately when a download begins,
 * while {@link Download.path}, {@link Download.failure}, {@link Download.bytes},
 * {@link Download.text}, {@link Download.stream}, {@link Download.saveAs}, and
 * {@link Download.remove} await completion. Pure metadata, `path`, `failure`,
 * and `cancel` do not require `FileSystem.FileSystem`; only local disk helpers
 * (`bytes`, `text`, `stream`, `saveAs`, `remove`) require it.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import type * as Stream from "effect/Stream"
import type * as BrowserError from "./BrowserError.ts"
import * as InternalServices from "./internal/services.ts"
import type * as Page from "./Page.ts"

/**
 * Runtime type identifier for {@link Download} instances.
 *
 * @stability experimental
 * @category type IDs
 * @since 0.1.0
 */
export const TypeId = InternalServices.DownloadTypeId

/**
 * Backend-assigned string identifier for a {@link Download}.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type DownloadId = string

/**
 * Handle representing a browser file download.
 *
 * **Details**
 *
 * `id`, `url`, `suggestedFilename`, and `page` are populated immediately when
 * the download begins so predicates in {@link Page.Page.withDownload} and
 * {@link Page.Page.expectEvent} can filter without waiting for completion.
 *
 * **Example** (Triggering and reading a CSV download)
 *
 * ```ts
 * import { Effect } from "effect"
 * import { Locator, Page } from "kurogo"
 *
 * const program = Effect.gen(function*() {
 *   const page = yield* Page.Page
 *   return yield* page.withDownload(
 *     page.locator(Locator.role("button", { name: "Export CSV" })).click(),
 *     (download) => download.text,
 *     { predicate: (d) => d.suggestedFilename.endsWith(".csv") }
 *   )
 * })
 * ```
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Download extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly id: DownloadId
  readonly url: string
  readonly suggestedFilename: string
  readonly page: Page.Page

  /**
   * Waits for the download to finish and returns its local file path. Does not
   * require `FileSystem.FileSystem`.
   */
  readonly path: Effect.Effect<string, BrowserError.BrowserError>

  /**
   * Waits for the download to finish and returns `Option.none()` on success or
   * `Option.some(DownloadError)` if the download was canceled or failed.
   */
  readonly failure: Effect.Effect<Option.Option<BrowserError.DownloadError>, BrowserError.BrowserError>

  /**
   * Cancels the download if it is still in progress. Idempotent no-op if the
   * download has already completed or been canceled.
   */
  readonly cancel: Effect.Effect<void, BrowserError.BrowserError>

  /** Waits for completion and reads the downloaded file into memory as a `Uint8Array`. */
  readonly bytes: Effect.Effect<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem>

  /** Waits for completion and reads the downloaded file as UTF-8 text. */
  readonly text: Effect.Effect<string, BrowserError.BrowserError, FileSystem.FileSystem>

  /** Waits for completion and streams the downloaded file lazily from disk. */
  readonly stream: Stream.Stream<Uint8Array, BrowserError.BrowserError, FileSystem.FileSystem>

  /**
   * Waits for completion and copies the downloaded file to `destination`,
   * creating missing parent directories automatically.
   */
  readonly saveAs: (destination: string) => Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>

  /**
   * Waits for the download to settle and deletes its downloaded file from disk
   * if one was saved.
   */
  readonly remove: Effect.Effect<void, BrowserError.BrowserError, FileSystem.FileSystem>
}

/**
 * Returns whether a value is a {@link Download}.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isDownload = (u: unknown): u is Download => Predicate.hasProperty(u, TypeId)
