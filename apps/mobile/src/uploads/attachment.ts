/**
 * Attachment objects for `POST …/prompt` — pure, no React / native import.
 *
 * Two wire shapes, exactly as `docs/UPLOADS.md` defines them:
 *
 *   direct → { type:"image", id, name, mime, size, sha256, width?, height? }
 *   relay  → { type:"image", name, mime, size, data }   // base64, no data-URI
 *
 * `data` and `id` are mutually exclusive; this module never emits both.
 */

import { extensionForMime, isSupportedMime, normalizeMime } from './limits';

/** Answer of `POST /api/uploads` (contract: only `id…sha256` are guaranteed). */
export interface ImageUploadResult {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  width?: number;
  height?: number;
}

/** What the service stores in `messages.data.attachments` / the `file` part. */
export interface DirectAttachment {
  type: 'image';
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  width?: number;
  height?: number;
}

/** Relay prompt attachment: the bytes travel inline, base64 only. */
export interface RelayAttachment {
  type: 'image';
  name: string;
  mime: string;
  size: number;
  data: string;
}

export type PromptAttachment = DirectAttachment | RelayAttachment;

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

/**
 * Drop a `data:image/…;base64,` prefix and whitespace.
 *
 * The contract wants the bare base64 alphabet; `manipulateAsync(base64: true)`
 * hands us the bare string, but a pasted data URI must not leak the prefix
 * into the relay frame (the service would fail to decode it).
 */
export function stripDataUri(value: string): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  const comma = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && comma >= 0) return trimmed.slice(comma + 1).trim();
  return trimmed;
}

/** Last path segment of a `file://` / HTTP URI, decoded; fallback otherwise. */
export function fileNameFromUri(uri: string, fallback = 'image.jpg'): string {
  if (typeof uri !== 'string' || !uri) return fallback;
  const clean = uri.split('?', 1)[0].split('#', 1)[0];
  const segment = clean.slice(clean.lastIndexOf('/') + 1);
  if (!segment) return fallback;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.trim() || fallback;
  } catch {
    return segment.trim() || fallback;
  }
}

/**
 * Give `name` the extension that matches `mime` (a HEIC re-encoded to JPEG must
 * not keep `IMG_0001.HEIC`: the service stores the name as display metadata and
 * the client uses it as the chip label).
 */
export function withExtension(name: string, mime: string): string {
  const ext = extensionForMime(mime);
  const base = (name || 'image').replace(/[\\/]/g, '').trim() || 'image';
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem || 'image'}.${ext}`;
}

/** Build the direct-transport attachment. `id`/`sha256` are always present. */
export function directAttachment(result: ImageUploadResult): DirectAttachment {
  const mime = normalizeMime(result.mime);
  const attachment: DirectAttachment = {
    type: 'image',
    id: result.id,
    name: result.name || `image.${extensionForMime(mime)}`,
    mime,
    size: Math.max(0, Math.round(result.size)),
    sha256: result.sha256,
  };
  const width = positiveInt(result.width);
  const height = positiveInt(result.height);
  if (width !== undefined) attachment.width = width;
  if (height !== undefined) attachment.height = height;
  return attachment;
}

/**
 * Build the relay attachment. `data` is stored **without** the data-URI prefix
 * and `id` is deliberately absent (they are mutually exclusive).
 */
export function relayAttachment(input: {
  name: string;
  mime: string;
  size: number;
  data: string;
}): RelayAttachment {
  const mime = normalizeMime(input.mime);
  return {
    type: 'image',
    name: input.name || `image.${extensionForMime(mime)}`,
    mime,
    size: Math.max(0, Math.round(input.size)),
    data: stripDataUri(input.data),
  };
}

/** A `file` part is an image when its stored state carries an image MIME. */
export function isImageAttachment(state: Record<string, unknown> | null | undefined): boolean {
  if (!state || typeof state !== 'object') return false;
  const mime = state.mime;
  if (typeof mime === 'string' && normalizeMime(mime).startsWith('image/')) return true;
  const type = state.type;
  return type === 'image';
}

/** Narrow a `file` part's `state` to the fields the viewer needs. */
export interface StoredImage {
  id: string | null;
  name: string;
  mime: string;
  size: number | null;
  data: string | null;
  width: number | null;
  height: number | null;
}

export function storedImageFromState(
  state: Record<string, unknown> | null | undefined,
): StoredImage | null {
  if (!isImageAttachment(state)) return null;
  const record = state as Record<string, unknown>;
  const mime = typeof record.mime === 'string' ? normalizeMime(record.mime) : 'image/jpeg';
  const id = typeof record.id === 'string' && record.id ? record.id : null;
  const data = typeof record.data === 'string' && record.data ? record.data : null;
  // Without an id or inline bytes there is nothing to paint (bad payload).
  if (!id && !data) return null;
  return {
    id,
    name: typeof record.name === 'string' ? record.name : 'image',
    mime,
    size: typeof record.size === 'number' ? record.size : null,
    data,
    width: positiveInt(record.width) ?? null,
    height: positiveInt(record.height) ?? null,
  };
}

/** Sanity check used before sending: an image part must be well formed. */
export function isValidAttachment(value: unknown): value is PromptAttachment {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.type !== 'image') return false;
  if (typeof record.name !== 'string' || !record.name) return false;
  if (typeof record.mime !== 'string' || !isSupportedMime(record.mime)) return false;
  const hasId = typeof record.id === 'string' && record.id.length > 0;
  const hasData = typeof record.data === 'string' && record.data.length > 0;
  // Exactly one transport shape: never both (contract: `id` wins, so a stray
  // base64 would be dead weight on the wire).
  return hasId !== hasData;
}
