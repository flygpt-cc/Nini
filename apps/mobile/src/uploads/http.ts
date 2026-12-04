/**
 * Direct transport: the raw-body upload (`POST /api/uploads`).
 *
 * The route takes **raw bytes**, never multipart (`docs/UPLOADS.md`):
 *
 *   Content-Type: image/png|image/jpeg|image/webp|image/gif
 *   Authorization: Bearer <token>
 *   body: the file bytes
 *
 * React Native's `fetch` hands a `Uint8Array` body to XHR, whose
 * `convertRequestBody` base64-encodes it for the native layer — the bytes on
 * the wire are the original ones, byte for byte (multipart would add a
 * boundary and a filename field the service rejects).
 *
 * Relay mode never reaches this module: the bytes travel base64 inside the
 * prompt, see `prepare.ts`.
 */

import { File } from 'expo-file-system';

import { directAttachment, type DirectAttachment, type ImageUploadResult } from './attachment';
import { normalizeMime } from './limits';
import { uploadsUrl } from './render';

/** A failed upload with the service's own `code` when it answered. */
export class UploadError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.code = code;
  }
}

export interface DirectUploadInput {
  baseUrl: string;
  token: string;
  /** Local file URI of the image to upload. */
  uri: string;
  /** Display name; it is metadata only (never used as a path). */
  name: string;
  mime: string;
}

async function bytesOf(uri: string): Promise<Uint8Array> {
  return await new File(uri).bytes();
}

async function errorFrom(response: Response): Promise<UploadError> {
  let code = 'http_error';
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { code?: unknown; message?: unknown };
    if (typeof body?.code === 'string' && body.code) code = body.code;
    if (typeof body?.message === 'string' && body.message) message = body.message;
  } catch {
    // Keep the status text; the service always answers JSON on the happy path.
  }
  return new UploadError(response.status, code, message);
}

/** Upload one image; resolves to the attachment object for `attachments[]`. */
export async function uploadImageDirect(input: DirectUploadInput): Promise<DirectAttachment> {
  const mime = normalizeMime(input.mime);
  const bytes = await bytesOf(input.uri);
  let response: Response;
  try {
    response = await fetch(uploadsUrl(input.baseUrl, input.name), {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': mime,
        authorization: `Bearer ${input.token}`,
      },
      // React Native turns a typed-array body into base64 for the native
      // networking layer; the wire bytes stay identical to the file.
      body: bytes as unknown as RequestInit['body'],
    });
  } catch (error) {
    throw new UploadError(
      0,
      'network_error',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (!response.ok) throw await errorFrom(response);
  let payload: ImageUploadResult;
  try {
    payload = (await response.json()) as ImageUploadResult;
  } catch {
    throw new UploadError(response.status, 'invalid_response', '图片上传返回了非 JSON 响应');
  }
  if (!payload || typeof payload.id !== 'string' || !payload.id) {
    throw new UploadError(response.status, 'invalid_response', '图片上传未返回 id');
  }
  return directAttachment(payload);
}
