/**
 * Upload limits and MIME rules — pure, no React / `react-native` import.
 *
 * Single source for the two transports in `docs/UPLOADS.md`:
 *
 *   direct  → 4 images, 10 MiB each, raw bytes to `POST /api/uploads`
 *   relay   → 2 images, 1.5 MiB each, base64 inside the prompt
 *
 * The composer, the hook and the node test (`scripts/upload.test.mjs`) all read
 * these constants, so the limit can never drift between UI copy and the wire.
 */

export type UploadTransport = 'direct' | 'relay';

export interface UploadLimits {
  /** Images allowed in one prompt. */
  maxImages: number;
  /** Bytes per image, before base64 expansion. */
  maxBytes: number;
}

/** `docs/UPLOADS.md`: direct transport allows 4 images, 10 MiB each. */
export const DIRECT_LIMITS: UploadLimits = { maxImages: 4, maxBytes: 10 * 1024 * 1024 };
/** Relay: 2 images, 1.5 MiB each (base64 adds 33 %, the frame budget is 8 MiB). */
export const RELAY_LIMITS: UploadLimits = {
  maxImages: 2,
  maxBytes: Math.floor(1.5 * 1024 * 1024),
};

/**
 * The only MIME types `POST /api/uploads` accepts. SVG is rejected on purpose
 * (it is scriptable); HEIC is not in the contract, so it is transcoded to JPEG
 * before upload (see `plan.ts`).
 */
export const SUPPORTED_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export type SupportedMime = (typeof SUPPORTED_MIMES)[number];

/** Contract: stored extension per accepted MIME. */
export const MIME_EXTENSION: Record<SupportedMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** Why a pick / upload was refused. The UI turns this into copy (`i18n.ts`). */
export type UploadProblem = 'too_many' | 'too_large' | 'unsupported' | 'empty';

/** Lowercase, strip any `; charset=…` suffix, trim. `null` → `''`. */
export function normalizeMime(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  return raw.split(';', 1)[0].trim().toLowerCase();
}

/** True only for the four MIME types the upload route accepts. */
export function isSupportedMime(raw?: string | null): boolean {
  const mime = normalizeMime(raw);
  return (SUPPORTED_MIMES as readonly string[]).includes(mime);
}

export function limitsFor(transport: UploadTransport): UploadLimits {
  return transport === 'relay' ? RELAY_LIMITS : DIRECT_LIMITS;
}

export function extensionForMime(mime: string): string {
  return isSupportedMime(mime) ? MIME_EXTENSION[normalizeMime(mime) as SupportedMime] : 'jpg';
}

/** Best-effort MIME from a file name (picker assets sometimes omit `mimeType`). */
export function mimeForName(name?: string | null): string {
  const lower = typeof name === 'string' ? name.toLowerCase() : '';
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot + 1) : '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'heic':
      return 'image/heic';
    case 'heif':
      return 'image/heif';
    default:
      return '';
  }
}

/**
 * `count` images are already attached; the user asked to add `incoming` more.
 * Returns the first problem, or `null` when the whole batch fits.
 */
export function checkCount(
  count: number,
  incoming: number,
  transport: UploadTransport,
): UploadProblem | null {
  const { maxImages } = limitsFor(transport);
  if (incoming <= 0) return 'empty';
  if (count >= maxImages) return 'too_many';
  if (count + incoming > maxImages) return 'too_many';
  return null;
}

/**
 * Slots left before the prompt hits `maxImages`; never negative.
 *
 * One budget for both entries (`docs/UPLOADS.md`: photo library *and* camera):
 * a picked file and a captured photo each take one slot, so the composer, the
 * `＋` menu and the picker's `selectionLimit` all read this one number.
 */
export function remainingSlots(count: number, transport: UploadTransport): number {
  const taken = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return Math.max(0, limitsFor(transport).maxImages - taken);
}

/** Per-image size check for the given transport. */
export function checkSize(bytes: number, transport: UploadTransport): UploadProblem | null {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'empty';
  if (bytes > limitsFor(transport).maxBytes) return 'too_large';
  return null;
}

/** `1.5 MiB` / `980 KiB` — the same rounding the limit copy uses. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const mib = bytes / (1024 * 1024);
  if (mib >= 1) return `${Math.round(mib * 10) / 10} MiB`;
  const kib = bytes / 1024;
  if (kib >= 1) return `${Math.round(kib)} KiB`;
  return `${Math.round(bytes)} B`;
}

/** One-line limit summary for the composer hint. */
export function describeLimits(transport: UploadTransport): string {
  const { maxImages, maxBytes } = limitsFor(transport);
  return `${maxImages} × ${formatBytes(maxBytes)}`;
}
