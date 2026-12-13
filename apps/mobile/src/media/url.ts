/**
 * How a media artifact's bytes are addressed and cached — pure, testable.
 *
 * One rule, no exceptions: the phone never reads a media file off a local path
 * and never keeps its bytes in memory as base64. Bytes come from the daemon's
 * raw route:
 *
 *   GET {baseUrl}/api/files/raw?path={workspace-relative}&mt={media token}
 *
 * `mt` is a **short-lived, directory-scoped media token** (contract §41.8, see
 * `media/tokens.ts`), not the daemon bearer: a URL ends up in cache keys and
 * logs, and the bearer would hand over the whole machine.
 *
 * and the ETag the service returns is replayed as `If-None-Match`, so a second
 * open of the same image/audio/video costs a 304 instead of a full transfer.
 * The header is what `Image` / `expo-audio` / `expo-video` accept on their
 * `source`; this module only builds `{ uri, headers }`.
 *
 * Relay and demo have no byte route, so `mediaSourceFor` returns `null` and the
 * UI shows the list + reason (see `capabilities.ts`).
 */

import type { MediaArtifact } from './capabilities';

/** The daemon route every media byte goes through. */
export const RAW_PATH = '/api/files/raw';

/** Header name used for the conditional request (RFC 9110 §13.1.2). */
export const IF_NONE_MATCH = 'If-None-Match';

/** How many `<path, etag>` pairs survive on the device. */
export const ETAG_STORE_LIMIT = 200;

/** A source object as the native players take it: URL + HTTP headers. */
export interface MediaSource {
  uri: string;
  headers: Record<string, string>;
}

/** The connection shapes the source helper understands (see `api/config.ts`). */
export type MediaConnection =
  { mode: 'direct'; baseUrl: string; token: string } | { mode: 'relay' } | { mode: 'demo' } | null;

/**
 * A workspace-relative, safe media path — or `null`.
 *
 * Refused: absolute paths (`/etc/passwd`), Windows drive letters (`C:/…`),
 * traversal (`..`), empty segments, URLs (`data:`, `file:`, `http://`) and
 * control characters. The check runs before the URL exists, so an unsafe path
 * can never be smuggled into a query string.
 */
export function safeMediaPath(value: string): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null; // data:, file:, http:
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * `GET /api/files/raw?path=…&mt=…` for one artifact.
 *
 * `mediaToken` is the short-lived token from `POST /api/files/raw/token` —
 * never the daemon bearer (§41.8). Throws on an unsafe path: a caller that got
 * this far with a bad path has a bug, and silently encoding it would turn that
 * bug into a server request.
 */
export function rawMediaUrl(baseUrl: string, artifactPath: string, mediaToken: string): string {
  const safe = safeMediaPath(artifactPath);
  if (!safe) throw new Error(`unsafe media path: ${artifactPath}`);
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  const query = `path=${encodeURIComponent(safe)}&mt=${encodeURIComponent(mediaToken ?? '')}`;
  return `${base}${RAW_PATH}?${query}`;
}

/** `{ 'If-None-Match': etag }` when we hold one, `{}` otherwise. */
export function ifNoneMatch(etag: string | null | undefined): Record<string, string> {
  const value = (etag ?? '').trim();
  return value ? { [IF_NONE_MATCH]: value } : {};
}

/**
 * The `{ uri, headers }` a native player / `<Image>` takes, or `null` when this
 * connection cannot serve bytes right now (relay / demo / no media token yet).
 */
export function mediaSourceFor(
  connection: MediaConnection,
  artifact: Pick<MediaArtifact, 'path'>,
  etag: string | null | undefined,
  mediaToken: string | null,
): MediaSource | null {
  if (!connection || connection.mode !== 'direct') return null;
  if (!mediaToken) return null;
  const safe = safeMediaPath(artifact.path);
  if (!safe) return null;
  return {
    uri: rawMediaUrl(connection.baseUrl, safe, mediaToken),
    headers: ifNoneMatch(etag),
  };
}

/* --------------------------------------------------------------- ETag store */

/** `<path, etag>` pairs persisted on the device (insertion order = age). */
export type EtagStore = Record<string, string>;

export function emptyEtagStore(): EtagStore {
  return {};
}

/** Total parser: junk (including a stray string / array) becomes `{}`. */
export function parseEtagStore(raw: string | null | undefined): EtagStore {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const store: EtagStore = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) store[key] = value;
    }
    return store;
  } catch {
    return {};
  }
}

export function serializeEtagStore(store: EtagStore): string {
  return JSON.stringify(store);
}

export function etagFor(store: EtagStore, artifactPath: string): string | null {
  const value = store[artifactPath];
  return typeof value === 'string' && value ? value : null;
}

/**
 * Immutable update. Re-inserting an existing key refreshes its age (so the
 * store behaves like an LRU); the oldest keys fall out past the limit so the
 * record can never grow without bound.
 */
export function withEtag(
  store: EtagStore,
  artifactPath: string,
  etag: string | null | undefined,
): EtagStore {
  const value = (etag ?? '').trim();
  const next: EtagStore = { ...store };
  delete next[artifactPath];
  if (value) next[artifactPath] = value;
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - ETAG_STORE_LIMIT))) {
    delete next[key];
  }
  return next;
}
