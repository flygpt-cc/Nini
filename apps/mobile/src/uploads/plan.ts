/**
 * Prepare plan: what to do with one picked image before it can be sent.
 *
 * Pure — the native calls (expo-image-manipulator / expo-file-system) live in
 * `transcode.ts`, so the decision itself is unit-tested in node.
 *
 *   direct: keep the original bytes when the MIME is accepted and it fits
 *           10 MiB; otherwise transcode to JPEG (HEIC & friends are not in the
 *           contract). The original is never re-encoded needlessly.
 *   relay:  always re-encode (JPEG) down to ≤ 1.5 MiB — base64 adds 33 % and
 *           the relay frame budget is 8 MiB.
 */

import { checkSize, isSupportedMime, limitsFor, type UploadTransport } from './limits';

export type PrepareMode = 'original' | 'transcode' | 'compress';

export interface PrepareInput {
  mime: string;
  size: number;
}

export function prepareModeFor(input: PrepareInput, transport: UploadTransport): PrepareMode {
  if (transport === 'relay') return 'compress';
  const supported = isSupportedMime(input.mime);
  const fits = checkSize(input.size, 'direct') === null;
  return supported && fits ? 'original' : 'transcode';
}

export interface CompressStep {
  /** Longest-edge cap; `null` = do not resize (quality only). */
  maxEdge: number | null;
  /** expo-image-manipulator `compress` (0…1). */
  quality: number;
}

/**
 * A short ladder of (edge, quality) attempts. Each rung after the first is
 * smaller than the previous one, so a loop can stop at the first result that
 * fits; if the last rung still does not fit the caller reports `too_large`
 * instead of sending an oversized frame.
 *
 * `maxBytes` only matters for choosing the ladder: a 1.5 MiB budget starts at a
 * smaller edge than a 10 MiB one.
 */
export function compressionLadder(width: number, height: number, maxBytes: number): CompressStep[] {
  const longest = Math.max(1, Math.round(Math.max(width || 0, height || 0)));
  const tight = maxBytes <= 2 * 1024 * 1024;
  const ratios = tight ? [1, 0.85, 0.7, 0.55, 0.45] : [1, 0.75, 0.55, 0.4];
  const qualities = tight ? [0.8, 0.72, 0.62, 0.5, 0.4] : [0.92, 0.8, 0.65, 0.5];
  const caps: Array<number | null> = [];
  for (const ratio of ratios) {
    const cap = Math.max(64, Math.round((longest * ratio) / 16) * 16);
    caps.push(cap >= longest ? null : cap);
  }
  // Final rung: quality only. A small-but-heavy image should not become a
  // 200 px thumbnail just because the encoder is wasteful.
  caps.push(null);

  const steps: CompressStep[] = [];
  const seen = new Set<string>();
  caps.forEach((maxEdge, index) => {
    const quality = qualities[Math.min(index, qualities.length - 1)];
    const key = `${maxEdge}:${quality}`;
    if (seen.has(key)) return;
    seen.add(key);
    steps.push({ maxEdge, quality });
  });
  return steps;
}

/** Target size for one image under the transport's cap (used for copy). */
export function byteBudget(transport: UploadTransport): number {
  return limitsFor(transport).maxBytes;
}
