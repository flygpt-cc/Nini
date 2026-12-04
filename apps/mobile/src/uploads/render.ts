/**
 * How a stored image attachment becomes something `<Image>` can paint.
 *
 * Pure — the viewer component (`AttachmentImage`) only calls these two helpers:
 *
 *   direct → `GET {baseUrl}/api/uploads/{id}?token={token}` (private, cacheable)
 *   relay  → inline `data:{mime};base64,{data}` (the relay never proxies bytes)
 *
 * A message may be painted by a different client than the one that sent it: a
 * relay attachment has no id, a direct attachment has no bytes. When the local
 * connection cannot resolve either shape the helper returns `null` and the
 * bubble shows the filename chip instead of a broken image.
 */

import { storedImageFromState, type StoredImage } from './attachment';

export type ImageConnection =
  { mode: 'direct'; baseUrl: string; token: string } | { mode: 'relay' } | { mode: 'demo' } | null;

export interface ImageSource {
  uri: string;
  width: number | null;
  height: number | null;
}

/** `GET /api/uploads/{id}?token=…` — trailing slash on baseUrl is ignored. */
export function directImageUrl(baseUrl: string, id: string, token: string): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  const query = `token=${encodeURIComponent(token ?? '')}`;
  return `${base}/api/uploads/${encodeURIComponent(id)}?${query}`;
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
      uri: directImageUrl(connection.baseUrl, stored.id, connection.token),
      width: stored.width,
      height: stored.height,
    };
  }
  return null;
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
