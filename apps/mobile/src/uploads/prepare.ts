/**
 * Picked asset → prompt attachment. The bridge between the picker, the
 * manipulator and the two transports.
 *
 * Rules (see `plan.ts` for the decision table):
 *  - direct: original bytes when the MIME is one of png/jpeg/webp/gif and it
 *    fits 10 MiB; otherwise re-encode to JPEG. Oversize after re-encode →
 *    `too_large` (the UI shows it, nothing is silently dropped).
 *  - relay: always re-encode to JPEG under 1.5 MiB, then base64 (no prefix).
 */

import { File } from 'expo-file-system';
import type { ImagePickerAsset } from 'expo-image-picker';

import {
  fileNameFromUri,
  relayAttachment,
  withExtension,
  type PromptAttachment,
} from './attachment';
import {
  checkSize,
  extensionForMime,
  formatBytes,
  limitsFor,
  mimeForName,
  normalizeMime,
  type UploadProblem,
  type UploadTransport,
} from './limits';
import { prepareModeFor } from './plan';
import { uploadImageDirect } from './http';
import { UploadAbortError, type UploadGuardOptions } from './lifecycle';
import { compressUnder, transcodeToJpeg } from './transcode';

/** One image as the composer holds it before (and while) sending. */
export interface PickedImage {
  uri: string;
  name: string;
  mime: string;
  /** Bytes of the local file as picked. */
  size: number;
  width: number;
  height: number;
}

export class ImagePrepareError extends Error {
  readonly problem: UploadProblem | 'network';

  constructor(problem: UploadProblem | 'network', message: string) {
    super(message);
    this.name = 'ImagePrepareError';
    this.problem = problem;
  }
}

export interface PreparedImage {
  attachment: PromptAttachment;
  /** Final bytes (after any re-encode). */
  size: number;
  mime: string;
  name: string;
  width: number;
  height: number;
}

function localSize(uri: string, declared: number): number {
  if (Number.isFinite(declared) && declared > 0) return declared;
  try {
    return new File(uri).size || 0;
  } catch {
    return 0;
  }
}

/** Normalize an `expo-image-picker` asset into the fields the UI shows. */
export function pickedFromAsset(asset: ImagePickerAsset): PickedImage {
  const name = asset.fileName || fileNameFromUri(asset.uri, 'image.jpg');
  const mime = normalizeMime(asset.mimeType) || mimeForName(name) || 'image/jpeg';
  const size = localSize(asset.uri, typeof asset.fileSize === 'number' ? asset.fileSize : 0);
  return {
    uri: asset.uri,
    name,
    mime,
    size,
    width: typeof asset.width === 'number' ? asset.width : 0,
    height: typeof asset.height === 'number' ? asset.height : 0,
  };
}

export interface DirectConnection {
  baseUrl: string;
  token: string;
}

/**
 * Turn one picked image into the attachment object for `POST …/prompt`.
 * Throws `ImagePrepareError` for anything the user must act on, and
 * `UploadAbortError` when the caller cancelled (never shown as an error).
 *
 * `options.signal` cancels before/while the direct upload runs; `timeoutMs` is
 * the upload deadline (ignored by relay — it never performs a network request).
 */
export async function prepareImage(
  image: PickedImage,
  transport: UploadTransport,
  connection: DirectConnection | null,
  options: UploadGuardOptions = {},
): Promise<PreparedImage> {
  const signal = options.signal;
  const ensureLive = () => {
    if (signal?.aborted) throw new UploadAbortError();
  };
  ensureLive();
  const mode = prepareModeFor({ mime: image.mime, size: image.size }, transport);

  if (transport === 'relay') {
    const budget = limitsFor('relay').maxBytes;
    const prepared = await compressUnder(image.uri, image.width, image.height, budget, {
      base64: true,
    });
    ensureLive();
    if (prepared.size > budget || !prepared.base64) {
      throw new ImagePrepareError('too_large', `压缩后仍超过 ${formatBytes(budget)}`);
    }
    const mime = 'image/jpeg';
    return {
      attachment: relayAttachment({
        name: withExtension(image.name, mime),
        mime,
        size: prepared.size,
        data: prepared.base64,
      }),
      size: prepared.size,
      mime,
      name: withExtension(image.name, mime),
      width: prepared.width,
      height: prepared.height,
    };
  }

  if (!connection) {
    throw new ImagePrepareError('network', '直连模式下缺少 service 地址或 token');
  }

  // Direct: either the original file, or a JPEG re-encode (unsupported MIME /
  // over 10 MiB). Both end up on the same raw-body route.
  let uploadUri = image.uri;
  let uploadMime = image.mime;
  let uploadName = image.name;
  let width = image.width;
  let height = image.height;

  if (mode !== 'original') {
    const transcoded = await transcodeToJpeg(image.uri);
    ensureLive();
    uploadUri = transcoded.uri;
    uploadMime = 'image/jpeg';
    width = transcoded.width;
    height = transcoded.height;
    uploadName = withExtension(image.name, uploadMime);
  }

  const problem = checkSize(mode === 'original' ? image.size : localSize(uploadUri, 0), 'direct');
  if (problem) {
    throw new ImagePrepareError(
      problem,
      `图片超过 ${formatBytes(limitsFor('direct').maxBytes)}（${extensionForMime(uploadMime)}）`,
    );
  }

  const attachment = await uploadImageDirect({
    baseUrl: connection.baseUrl,
    token: connection.token,
    uri: uploadUri,
    name: uploadName,
    mime: uploadMime,
    signal,
    timeoutMs: options.timeoutMs,
  });

  return {
    attachment,
    size: attachment.size,
    mime: attachment.mime,
    name: attachment.name,
    width: attachment.width ?? width,
    height: attachment.height ?? height,
  };
}
