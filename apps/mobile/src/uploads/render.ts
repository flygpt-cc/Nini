/**
 * How a stored image attachment becomes something `<Image>` can paint.
 *
 * Pure — the viewer component (`AttachmentImage`) only calls these two helpers:
 *
 *   direct → `GET {baseUrl}/api/uploads/{id}` + `Authorization: Bearer …` header
 *   relay  → inline `data:{mime};base64,{data}` (the relay never proxies bytes)
 *
 * A message may be painted by a different client than the one that sent it: a
 * relay attachment has no id, a direct attachment has no bytes. When the local
 * connection cannot resolve either shape the helper returns `null` and the
 * bubble shows the filename chip instead of a broken image — except for the one
 * case `needsUploadPreview` names: a **relay** connection holding an **id-only**
 * attachment (uploaded over a direct connection, e.g. the desktop web) asks the
 * daemon for `GET /api/uploads/{id}/preview` (base64 JSON) and paints the data
 * URI once it arrives (`uploads/preview.ts`).
 */

import { storedImageFromState, type StoredImage } from './attachment';

export type ImageConnection =
  { mode: 'direct'; baseUrl: string; token: string } | { mode: 'relay' } | { mode: 'demo' } | null;

export interface ImageSource {
  uri: string;
  /**
   * Headers RN attaches to the byte fetch. This is where the daemon bearer goes:
   * an `<Image>` URL is a public string (cache key, player log, proxy access log),
   * so it never carries a credential.
   */
  headers?: Record<string, string>;
  width: number | null;
  height: number | null;
}

/** `GET /api/uploads/{id}` — no credential; trailing slash on baseUrl is ignored. */
export function directImageUrl(baseUrl: string, id: string): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  return `${base}/api/uploads/${encodeURIComponent(id)}`;
}

/**
 * The header `GET /api/uploads/{id}` authenticates with (`TokenAuthMiddleware`
 * accepts `Authorization: Bearer` on every `/api/**` route — verified against the
 * daemon in T1056 — so `?token=` is never needed here).
 *
 * An empty token still produces `Bearer `, exactly like `creation/seal.ts`: the
 * failure stays a visible 401 instead of a silently unauthenticated request.
 */
export function imageHeaders(token: string | null | undefined): Record<string, string> {
  return { Authorization: `Bearer ${token ?? ''}` };
}

/** `POST /api/uploads?name=…` — the upload route (raw body, no multipart). */
export function uploadsUrl(baseUrl: string, name: string): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  return `${base}/api/uploads?name=${encodeURIComponent(name)}`;
}

export function imageSourceFor(
  state: Record<string, unknown> | null | undefined,
  connection: ImageConnection,
): ImageSource | null {
  const stored: StoredImage | null = storedImageFromState(state);
  if (!stored) return null;
  if (stored.data) {
    return {
      uri: `data:${stored.mime};base64,${stored.data}`,
      width: stored.width,
      height: stored.height,
    };
  }
  if (stored.id && connection && connection.mode === 'direct') {
    return {
      uri: directImageUrl(connection.baseUrl, stored.id),
      headers: imageHeaders(connection.token),
      width: stored.width,
      height: stored.height,
    };
  }
  return null;
}

/**
 * Does this attachment need an async `GET /api/uploads/{id}/preview`?
 *
 * Exactly the case `imageSourceFor` answers `null` for but the daemon can still
 * resolve: an id-only attachment on a **relay** connection (an inline `data`
 * payload paints synchronously; a direct connection fetches the raw URL with a
 * bearer header). Demo and unknown connections keep the chip.
 */
export function needsUploadPreview(
  state: Record<string, unknown> | null | undefined,
  connection: ImageConnection,
): boolean {
  const stored = storedImageFromState(state);
  if (!stored || !stored.id || stored.data) return false;
  return connection !== null && connection.mode === 'relay';
}

/** The connection shape the image viewer needs, from `ConnectionConfig`. */
export function imageConnectionFrom(
  config:
    | { mode: 'direct'; baseUrl: string; token: string }
    | { mode: 'relay' }
    | { mode: 'demo' }
    | null,
): ImageConnection {
  if (!config) return null;
  if (config.mode === 'direct') {
    return { mode: 'direct', baseUrl: config.baseUrl, token: config.token };
  }
  if (config.mode === 'relay') return { mode: 'relay' };
  return { mode: 'demo' };
}
