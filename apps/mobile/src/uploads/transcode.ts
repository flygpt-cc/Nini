/**
 * Native image preparation: resize / re-encode with expo-image-manipulator.
 *
 * Only this module (and `http.ts`) touch a native image API; the *decisions*
 * (which mode, which ladder) live in `plan.ts` and are unit-tested in node.
 */

import { File } from 'expo-file-system';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';

import { compressionLadder } from './plan';

export interface PreparedFile {
  uri: string;
  width: number;
  height: number;
  /** Bytes of the produced file. */
  size: number;
  /** Bare base64 (relay transport only). */
  base64?: string;
}

function actionsFor(maxEdge: number | null, width: number, height: number) {
  if (maxEdge === null) return [];
  // Resize one edge only: the manipulator keeps the aspect ratio.
  return width >= height ? [{ resize: { width: maxEdge } }] : [{ resize: { height: maxEdge } }];
}

function fileSize(uri: string): number {
  try {
    return new File(uri).size ?? 0;
  } catch {
    return 0;
  }
}

/** Re-encode to JPEG with no resize (HEIC / unsupported MIME → `image/jpeg`). */
export async function transcodeToJpeg(uri: string): Promise<PreparedFile> {
  const out = await manipulateAsync(uri, [], { compress: 0.92, format: SaveFormat.JPEG });
  return { uri: out.uri, width: out.width, height: out.height, size: fileSize(out.uri) };
}

/**
 * Walk the ladder until the produced file fits `maxBytes`. Returns the last
 * attempt when nothing fits — the caller reports `too_large` (never silently
 * drops the image).
 */
export async function compressUnder(
  uri: string,
  width: number,
  height: number,
  maxBytes: number,
  options: { base64?: boolean } = {},
): Promise<PreparedFile> {
  const ladder = compressionLadder(width, height, maxBytes);
  let last: PreparedFile | null = null;
  for (const step of ladder) {
    const out = await manipulateAsync(uri, actionsFor(step.maxEdge, width, height), {
      compress: step.quality,
      format: SaveFormat.JPEG,
      base64: options.base64 === true,
    });
    const prepared: PreparedFile = {
      uri: out.uri,
      width: out.width,
      height: out.height,
      size: fileSize(out.uri),
      ...(options.base64 && typeof out.base64 === 'string' ? { base64: out.base64 } : {}),
    };
    last = prepared;
    if (prepared.size > 0 && prepared.size <= maxBytes) return prepared;
  }
  if (last) return last;
  // Empty ladder cannot happen (`compressionLadder` always returns a rung),
  // but a defensive re-encode is cheaper than a crash.
  return await transcodeToJpeg(uri);
}
