/**
 * Relay preview of an id-only image attachment — pure, no React / native import.
 *
 * A relay client cannot reach `GET /api/uploads/{id}` (no HTTP path to the
 * daemon, and the relay never proxies binary bodies). When the attachment in a
 * message is id-only — it was uploaded over a direct connection, e.g. the
 * desktop web — the phone asks for `GET /api/uploads/{id}/preview`
 * (`docs/UPLOADS.md`), which answers the bytes as JSON base64, and paints
 * `data:{mime};base64,{content}` in `<Image>`.
 *
 * Cache contract (T1056/T1079 keep their own, untouched direct/inline paths):
 *   - one request per attachment id: a success is remembered for the app
 *     session (a re-render, a session switch or a remount reuses it);
 *   - concurrent callers for the same id join the one in-flight request;
 *   - a failure is **not** cached (`null` result), so the next mount retries;
 *   - the cache is bounded (base64 of a 10 MiB image is ~13 MiB of JS string).
 */

import { isSupportedMime, normalizeMime } from './limits';

/** The fields of `GET /api/uploads/{id}/preview` this module consumes. */
export interface UploadPreviewPayload {
  mime?: string;
  encoding?: string;
  content?: string;
  size?: number;
}

/** A caller-supplied fetch: the SDK's `client.uploadPreview(id)` fits as-is. */
export type UploadPreviewFetcher = (
  uploadId: string,
) => Promise<UploadPreviewPayload | null | undefined>;

/** How many decoded images stay in the in-memory data-URI cache. */
export const MAX_PREVIEW_CACHE = 16;

const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

function remember(uploadId: string, uri: string): void {
  cache.set(uploadId, uri);
  while (cache.size > MAX_PREVIEW_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** A previously loaded data URI for this id, or `null` (sync — no request). */
export function cachedPreviewUri(uploadId: string): string | null {
  if (typeof uploadId !== 'string' || !uploadId) return null;
  return cache.get(uploadId) ?? null;
}

/**
 * Turn a preview body into a data URI, or `null` when it is not a usable
 * image: unknown MIME, empty content, wrong encoding. Only the four contract
 * image types are accepted (`docs/UPLOADS.md`), never `image/svg+xml`.
 */
export function previewDataUri(payload: UploadPreviewPayload | null | undefined): string | null {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.encoding !== undefined && payload.encoding !== 'base64') return null;
  const mime = typeof payload.mime === 'string' ? normalizeMime(payload.mime) : '';
  if (!isSupportedMime(mime)) return null;
  const content = typeof payload.content === 'string' ? payload.content.trim() : '';
  if (!content) return null;
  return `data:${mime};base64,${content}`;
}

/**
 * Resolve (and cache) the data URI for one attachment id.
 *
 * Never rejects: a failed request, an older daemon (the SDK answers `null`) or
 * a malformed body all resolve to `null`, which the viewer renders as the
 * filename chip. Nothing is cached on failure, so a later mount retries.
 */
export function loadPreviewUri(
  uploadId: string,
  fetcher: UploadPreviewFetcher,
): Promise<string | null> {
  const key = typeof uploadId === 'string' ? uploadId : '';
  if (!key || typeof fetcher !== 'function') return Promise.resolve(null);
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = inflight.get(key);
  if (pending) return pending;
  const task = (async (): Promise<string | null> => {
    try {
      const payload = await fetcher(key);
      const uri = previewDataUri(payload);
      if (uri) remember(key, uri);
      return uri;
    } catch {
      // Degrade to the chip; do not cache, so a remount can retry.
      return null;
    }
  })();
  inflight.set(key, task);
  void task.finally(() => {
    // Only clear our own entry: a retry may have started a newer one.
    if (inflight.get(key) === task) inflight.delete(key);
  });
  return task;
}

/** Drop the module cache (tests only; the app keeps it for its lifetime). */
export function resetPreviewCache(): void {
  cache.clear();
  inflight.clear();
}
