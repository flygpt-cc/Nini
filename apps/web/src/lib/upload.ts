/**
 * Image upload contract (shared by the composer and the transcript).
 *
 * The service exposes two routes (frozen contract, implemented in N85):
 *
 *   POST {baseUrl}/api/uploads?name=<urlencoded>   raw bytes, ≤10 MiB
 *        → { id, name, mime, size, sha256, width?, height? }
 *   GET  {baseUrl}/api/uploads/{id}                 image bytes, `Authorization: Bearer`
 *
 * A direct connection uploads over HTTP and sends `{ id, type:"image", … }` in
 * the prompt. A relay connection cannot reach the service over HTTP, so the
 * image travels inside the prompt as base64 (`data`), ≤1.5 MiB and at most two.
 *
 * Everything in this file is pure (no DOM, no fetch) so `upload.test.mjs` can
 * pin the rules with node's type stripping; the browser-only helpers live at
 * the bottom and are imported by the composer only.
 */

export type UploadMode = 'direct' | 'relay';

/** Only raster formats the service recognises; SVG is deliberately excluded. */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ImageMime = (typeof IMAGE_MIME_TYPES)[number];
export const IMAGE_ACCEPT = IMAGE_MIME_TYPES.join(',');

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DIRECT_IMAGES = 4;
export const MAX_RELAY_IMAGES = 2;
export const MAX_RELAY_IMAGE_BYTES = 1.5 * 1024 * 1024;

/** What the composer selected, before the bytes leave the browser. */
export interface UploadCandidate {
  name: string;
  mime: string;
  size: number;
}

/** `POST /api/uploads` success body. */
export interface UploadResult {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  width?: number;
  height?: number;
}

/**
 * The object that goes into `prompt(…, { attachments })` and, after the turn,
 * into the user message's `file` part `state`.
 *
 * `id` is present in direct mode, `data` (base64, no data-URI prefix) in relay
 * mode; never both.
 */
export interface PromptAttachment {
  type: 'image';
  name: string;
  mime: string;
  size: number;
  id?: string;
  sha256?: string;
  width?: number;
  height?: number;
  data?: string;
  /** Compatible with the SDK's `Attachment` index signature. */
  [key: string]: unknown;
}

/** Tolerant view of a `file` part `state` coming back from history/events. */
export interface AttachmentState {
  type?: string;
  id?: string;
  name?: string;
  mime?: string;
  size?: number;
  sha256?: string;
  width?: number;
  height?: number;
  data?: string;
  /**
   * T797 — the same `state` slot also carries a media descriptor
   * (`{ kind, path, size, … }`, see `lib/media.ts`). Kept `unknown` here: the
   * upload module must not learn about media, and every reader goes through
   * `parseMediaArtifact` (a total parser) rather than trusting the wire shape.
   */
  media?: unknown;
}

export const UPLOAD_ERROR_MESSAGE: Record<UploadErrorCode, string> = {
  bad_type: 'composer.attach.badType',
  too_large: 'composer.attach.tooLarge',
  too_large_relay: 'composer.attach.tooLargeRelay',
  too_many: 'composer.attach.tooMany',
  too_many_relay: 'composer.attach.tooManyRelay',
};

export type UploadErrorCode =
  'bad_type' | 'too_large' | 'too_large_relay' | 'too_many' | 'too_many_relay';

export type UploadVerdict = { ok: true } | { ok: false; code: UploadErrorCode };

const EXTENSION_MIME: Record<string, ImageMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Last path segment — handles both `/` (Finder) and `\` (Windows shell). */
export function imageNameFromPath(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut >= 0 ? path.slice(cut + 1) : path;
}

/** `true` for the four accepted raster extensions (case-insensitive). */
export function isImagePath(path: string): boolean {
  const name = imageNameFromPath(path);
  const extension = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(EXTENSION_MIME, extension);
}

/**
 * A Finder drop can mix images with documents/projects. Images become upload
 * attachments; everything else keeps the existing `@path` insertion.
 */
export function splitImagePaths(paths: readonly string[]): {
  images: string[];
  others: string[];
} {
  const images: string[] = [];
  const others: string[] = [];
  for (const path of paths) {
    if (!path) continue;
    (isImagePath(path) ? images : others).push(path);
  }
  return { images, others };
}

/** What the Rust clipboard/file reader hands back (`nini_desktop_*_image`). */
export interface DesktopImagePayload {
  name: string;
  mime: string;
  size: number;
  /** Bare base64; absent/empty when the file was too large to inline. */
  base64?: string;
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Desktop payload → `File`, so the drop/paste/picker paths all reach the same
 * upload pipeline (direct bytes or relay base64).
 */
export function fileFromDesktopImage(payload: DesktopImagePayload): File {
  const mime = normalizeImageMime(payload.name, payload.mime);
  return new File([base64ToBytes(payload.base64 ?? '')], payload.name, { type: mime });
}

/**
 * Browsers occasionally report `''` (or `application/octet-stream`) for a
 * dropped file; the extension is then the only honest signal. An `.svg` stays
 * `image/svg+xml` and is rejected by the allow-list below either way.
 */
export function normalizeImageMime(name: string, mime: string | null | undefined): string {
  const raw = (mime ?? '').trim().toLowerCase();
  if (raw && raw !== 'application/octet-stream') return raw;
  const extension = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return EXTENSION_MIME[extension] ?? raw;
}

export function isImageMime(mime: string | null | undefined): mime is ImageMime {
  return IMAGE_MIME_TYPES.includes((mime ?? '').toLowerCase() as ImageMime);
}

export function maxImagesFor(mode: UploadMode): number {
  return mode === 'relay' ? MAX_RELAY_IMAGES : MAX_DIRECT_IMAGES;
}

export function maxBytesFor(mode: UploadMode): number {
  return mode === 'relay' ? MAX_RELAY_IMAGE_BYTES : MAX_IMAGE_BYTES;
}

/**
 * Validate one selection against the mode's slot/size budget.
 *
 * `count` is how many attachments are already staged (ready or in flight), so a
 * batch of five files yields four acceptances and one `too_many` — the caller
 * reports the first error once instead of failing the whole batch.
 */
export function validateImageFile(
  candidate: UploadCandidate,
  options: { mode: UploadMode; count: number },
): UploadVerdict {
  const mime = normalizeImageMime(candidate.name, candidate.mime);
  if (!isImageMime(mime)) return { ok: false, code: 'bad_type' };
  if (options.count >= maxImagesFor(options.mode)) {
    return { ok: false, code: options.mode === 'relay' ? 'too_many_relay' : 'too_many' };
  }
  if (candidate.size <= 0) return { ok: false, code: 'bad_type' };
  if (candidate.size > maxBytesFor(options.mode)) {
    return { ok: false, code: options.mode === 'relay' ? 'too_large_relay' : 'too_large' };
  }
  return { ok: true };
}

/** Prompt object for a direct upload; tolerant of a service omitting `width`. */
export function buildDirectAttachment(
  result: UploadResult,
  fallback: UploadCandidate,
): PromptAttachment {
  const attachment: PromptAttachment = {
    type: 'image',
    id: result.id,
    name: result.name || fallback.name,
    mime: result.mime || fallback.mime,
    size: typeof result.size === 'number' ? result.size : fallback.size,
    sha256: result.sha256,
  };
  if (typeof result.width === 'number') attachment.width = result.width;
  if (typeof result.height === 'number') attachment.height = result.height;
  return attachment;
}

/** Prompt object for relay mode: the bytes themselves, base64 (no prefix). */
export function buildRelayAttachment(
  candidate: UploadCandidate & { data: string; width?: number; height?: number },
): PromptAttachment {
  const attachment: PromptAttachment = {
    type: 'image',
    name: candidate.name,
    mime: normalizeImageMime(candidate.name, candidate.mime),
    size: candidate.size,
    data: candidate.data,
  };
  if (typeof candidate.width === 'number') attachment.width = candidate.width;
  if (typeof candidate.height === 'number') attachment.height = candidate.height;
  return attachment;
}

/**
 * The transcript only turns an attachment into an `<img>` when it is a known
 * raster type; anything else keeps the plain file chip.
 */
export function isRenderableImage(state: AttachmentState | null | undefined): boolean {
  return Boolean(state && isImageMime(state.mime));
}

/**
 * `src` for a rendered attachment — **without any credential**.
 *
 * T1056: this used to append `?token=<the daemon bearer>`, because an `<img>`
 * cannot send a header. That wrote a machine-wide secret into every place a URL
 * goes (DOM attribute, browser cache key, history, the daemon's access log) —
 * and the same credential the composer was already sending as a header on
 * `POST /api/uploads`. The bytes are now fetched by `loadAttachmentImage`
 * (header in, `blob:` URL out).
 *
 * A relay attachment still renders its own bytes inline; an attachment with
 * neither `id` nor `data` has nothing to paint.
 */
export function attachmentImageSrc(
  state: AttachmentState | null | undefined,
  connection: { baseUrl?: string | null },
): string | null {
  if (!isRenderableImage(state)) return null;
  if (state?.data) return `data:${state.mime};base64,${state.data}`;
  if (!state?.id) return null;
  const base = (connection.baseUrl ?? '').replace(/\/+$/, '');
  return `${base}/api/uploads/${encodeURIComponent(state.id)}`;
}

/** True for the `data:` half of `attachmentImageSrc` (no request needed). */
export function isInlineAttachmentSrc(src: string): boolean {
  return src.startsWith('data:');
}

/** Send is allowed with text, with ready attachments, or both (only-image). */
export function canSendPrompt(
  text: string,
  attachments: readonly PromptAttachment[] | null | undefined,
): boolean {
  return text.trim().length > 0 || (attachments?.length ?? 0) > 0;
}

/** `1536` → `1.5 KiB`; whole numbers keep no decimals. */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${Math.round(size)} B`;
  const kib = size / 1024;
  if (kib < 1024) return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KiB`;
  const mib = kib / 1024;
  return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MiB`;
}

/* --------------------------------------------------------------- browser-only */

/** Decode a selected file to bare base64 (relay mode payload). */
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result : '';
      const comma = value.indexOf(',');
      resolve(comma >= 0 ? value.slice(comma + 1) : value);
    };
    reader.readAsDataURL(file);
  });
}

/** POST the raw bytes; throws an Error whose `code` maps to a copy key. */
export async function uploadImageDirect(options: {
  baseUrl: string;
  token: string;
  file: File;
  mime: string;
  name: string;
}): Promise<UploadResult> {
  const base = options.baseUrl.replace(/\/+$/, '');
  const response = await fetch(`${base}/api/uploads?name=${encodeURIComponent(options.name)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${options.token}`,
      'Content-Type': options.mime,
    },
    body: options.file,
  });
  if (!response.ok) {
    const error = new Error(`upload failed (${response.status})`) as Error & { code?: string };
    error.code = response.status === 413 ? 'too_large' : 'invalid_image';
    throw error;
  }
  return (await response.json()) as UploadResult;
}

/* --------------------------------------------------- browser-only: byte fetch */

/**
 * `GET /api/uploads/{id}` with the bearer in a **header** → one `blob:` URL.
 *
 * The transcript needs an `<img src>`; the daemon needs a credential. An `<img>`
 * cannot send a header, so the bytes are fetched here and handed back as a blob
 * URL whose own URL carries nothing (T1056). `Authorization` is the same header
 * the composer already sends on `POST /api/uploads`, verified against the daemon
 * (it accepts `Bearer` on every `/api/**` route; `?mt=` media tokens are refused
 * on `uploads` — contract §41.8 scopes them to `files.raw`). So this is not a
 * second credential and needs no minting.
 *
 * Caching (the reason a chat can paint 40 images in a scroll without 40
 * download-and-decode passes): an upload id is content-addressed
 * (`up_<sha256[:24]>`) and served `Cache-Control: immutable`, so an object URL
 * can be reused across re-renders, re-mounts (scrolling back) and the lightbox.
 * On failure the entry is dropped so a retry really retries, and a 401 stays
 * distinguishable from "network" without leaking into the URL.
 *
 * T1078: a `blob:` URL pins a **whole image** in memory until it is revoked
 * (`URL.createObjectURL` has no GC — the URL string is the only handle). "One
 * object URL for the lifetime of the page" therefore leaks one image per
 * distinct upload, forever. The entry now carries a refcount:
 *
 *   · `retainAttachmentImage` (what a mounted `<img>` calls) increments it,
 *   · `releaseAttachmentImage` (unmount / session switch) decrements it,
 *   · the LRU eviction at `ATTACHMENT_IMAGE_CACHE_LIMIT` **revokes** the object
 *     URL before dropping the entry, and only ever picks entries whose refcount
 *     is 0 and whose bytes already arrived (`settled`).
 *
 * Ordering matters: revoking a URL that a live `<img>` is painting is exactly
 * the "the picture turns into a broken icon" bug, so an entry with `refs > 0`
 * is never evicted (the map may exceed the limit while a long transcript is on
 * screen — that is the correct trade) and a pending fetch is never revoked (a
 * promise that resolves *after* eviction would otherwise leak an untracked
 * object URL; `settled` closes that hole by revoking inside the resolve path).
 */
interface AttachmentImageEntry {
  promise: Promise<string>;
  /** Live `<img>`s painting this URL. 0 = cache-warm, evictable. */
  refs: number;
  /** The object URL, once the bytes arrived. `null` = pending / revoked. */
  url: string | null;
  /** Bytes arrived: only settled entries can be revoked safely. */
  settled: boolean;
  revokeObjectURL: (url: string) => void;
}

const ATTACHMENT_OBJECT_URLS = new Map<string, AttachmentImageEntry>();

/**
 * The cache key. The **credential is part of it**, because the bytes behind one
 * upload id can be served or refused depending on it: after a reload the
 * transcript is painted from local state *before* the connection is restored, so
 * the first mount asks with an empty token (one 401) and the next mount carries
 * the real one. Keyed by URL alone, that second mount would join the in-flight
 * promise of the first, inherit its failure and leave a filename chip in the
 * transcript for the rest of the session (measured, T1078). A rotated token also
 * gets its own entry, and the old one is released + revoked like any other.
 */
function attachmentCacheKey(url: string, token: string): string {
  return `${token}\u0000${url}`;
}

/** Bound the map: 48 unreferenced object URLs is plenty for a transcript page. */
export const ATTACHMENT_IMAGE_CACHE_LIMIT = 48;

function defaultRevokeObjectURL(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

/** Forget every cached object URL **and revoke** the ones already created. */
export function clearAttachmentImageCache(): void {
  for (const entry of ATTACHMENT_OBJECT_URLS.values()) {
    if (entry.url) {
      const url = entry.url;
      entry.url = null;
      entry.revokeObjectURL(url);
    }
  }
  ATTACHMENT_OBJECT_URLS.clear();
}

/**
 * Evict least-recently-used **unreferenced, settled** entries (revoking them)
 * until the cache is back under the limit.
 *
 * Only `releaseAttachmentImage` calls this. Trimming on insert instead *thrashes*:
 * re-mounting a transcript that is larger than the window creates fresh entries
 * while the 48 cache-warm ones are still being retained, and each insert evicts
 * a warm entry the same commit is about to need. Measured (T1078, e2e): 101
 * mounted images, 48 warm → 101 redownloads instead of 53, and the live count
 * doubles. Trimming on release is the moment entries actually become garbage.
 */
function trimAttachmentObjectUrls(): void {
  if (ATTACHMENT_OBJECT_URLS.size <= ATTACHMENT_IMAGE_CACHE_LIMIT) return;
  for (const [key, entry] of ATTACHMENT_OBJECT_URLS) {
    if (ATTACHMENT_OBJECT_URLS.size <= ATTACHMENT_IMAGE_CACHE_LIMIT) return;
    if (entry.refs > 0 || !entry.settled) continue;
    const url = entry.url;
    entry.url = null;
    if (url) entry.revokeObjectURL(url);
    ATTACHMENT_OBJECT_URLS.delete(key);
  }
}

/** Injected so `upload.test.mjs` can count requests without a DOM. */
export interface AttachmentImageEnv {
  fetchImpl?: (
    input: string,
    init?: { headers?: Record<string, string>; credentials?: 'omit' },
  ) => Promise<{ ok: boolean; status: number; blob: () => Promise<Blob> }>;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

async function fetchAttachmentBlobUrl(
  url: string,
  token: string,
  env: AttachmentImageEnv,
): Promise<string> {
  const fetchImpl = env.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  const create =
    env.createObjectURL ??
    (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? (blob: Blob) => URL.createObjectURL(blob)
      : null);
  if (!fetchImpl || !create) throw new Error('no byte channel for an attachment image');
  const response = await fetchImpl(url, {
    // The URL carries no credential; the header does. `omit` keeps any ambient
    // cookie jar out of a request that is authenticated explicitly.
    headers: { Authorization: `Bearer ${token ?? ''}` },
    credentials: 'omit',
  });
  if (!response.ok) {
    const error = new Error(`attachment bytes failed (${response.status})`) as Error & {
      code?: string;
    };
    error.code = response.status === 401 || response.status === 403 ? 'unauthorized' : 'network';
    throw error;
  }
  return create(await response.blob());
}

/** The cache entry for `url`, starting the byte fetch on a miss. */
function attachmentImageEntry(
  url: string,
  token: string,
  env: AttachmentImageEnv,
): AttachmentImageEntry {
  const key = attachmentCacheKey(url, token);
  const cached = ATTACHMENT_OBJECT_URLS.get(key);
  if (cached) return cached;

  const revokeObjectURL = env.revokeObjectURL ?? defaultRevokeObjectURL;
  const entry: AttachmentImageEntry = {
    // Filled in below; the object is registered in the map first so that the
    // resolve path can tell whether it is still the live entry.
    promise: Promise.resolve(''),
    refs: 0,
    url: null,
    settled: false,
    revokeObjectURL,
  };
  entry.promise = fetchAttachmentBlobUrl(url, token, env).then((objectUrl) => {
    if (ATTACHMENT_OBJECT_URLS.get(key) !== entry) {
      // The cache was cleared while the bytes were in flight: nobody will ever
      // release this entry, so its object URL would leak forever.
      revokeObjectURL(objectUrl);
      const dropped = new Error('attachment image dropped before its bytes arrived') as Error & {
        code?: string;
      };
      dropped.code = 'dropped';
      throw dropped;
    }
    entry.url = objectUrl;
    entry.settled = true;
    return objectUrl;
  });
  ATTACHMENT_OBJECT_URLS.set(key, entry);
  // A failed fetch must not become a permanent "this image is broken".
  entry.promise.catch(() => {
    if (ATTACHMENT_OBJECT_URLS.get(key) === entry) ATTACHMENT_OBJECT_URLS.delete(key);
  });
  return entry;
}

/**
 * The `blob:` URL for one attachment, fetched at most once per page.
 *
 * Concurrent callers share the same in-flight promise (two `<img>`s of the same
 * message — thumbnail and lightbox — make one request, not two).
 *
 * This variant does **not** take a reference: use `retainAttachmentImage` when
 * the URL is about to be painted, so the cache knows it must not revoke it.
 */
export function loadAttachmentImage(
  url: string,
  token: string,
  env: AttachmentImageEnv = {},
): Promise<string> {
  return attachmentImageEntry(url, token, env).promise;
}

/**
 * Paint one attachment: like `loadAttachmentImage`, but marks the URL as
 * in use. Every `retainAttachmentImage` must be paired with exactly one
 * `releaseAttachmentImage` (the `<img>`'s effect cleanup), or the entry is
 * pinned in memory forever.
 */
export function retainAttachmentImage(
  url: string,
  token: string,
  env: AttachmentImageEnv = {},
): Promise<string> {
  const key = attachmentCacheKey(url, token);
  const entry = attachmentImageEntry(url, token, env);
  entry.refs += 1;
  // Touch the LRU order: a retained image is the most recently used one. The
  // eviction loop walks insertion order, oldest first.
  if (ATTACHMENT_OBJECT_URLS.get(key) === entry) {
    ATTACHMENT_OBJECT_URLS.delete(key);
    ATTACHMENT_OBJECT_URLS.set(key, entry);
  }
  return entry.promise;
}

/**
 * The `<img>` stopped painting this URL (unmount, message removed, session
 * switch). It stays cache-warm so scrolling back does not re-download; once it
 * falls out of the LRU window its object URL is revoked.
 */
export function releaseAttachmentImage(url: string, token: string): void {
  const entry = ATTACHMENT_OBJECT_URLS.get(attachmentCacheKey(url, token));
  if (!entry) return;
  if (entry.refs > 0) entry.refs -= 1;
  trimAttachmentObjectUrls();
}
