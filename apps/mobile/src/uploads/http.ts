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
 *
 * Weak-link rules: every request carries a deadline (default 30 s, `timeoutMs`)
 * and a parent signal (`AbortSignal`). The guard in `lifecycle.ts` remembers
 * which one fired, so the caller can tell 超时（可重试）apart from 取消（不报错）
 * instead of guessing from a generic `AbortError`.
 */

import { File } from 'expo-file-system';

import { directAttachment, type DirectAttachment, type ImageUploadResult } from './attachment';
import {
  createUploadGuard,
  UploadAbortError,
  UploadTimeoutError,
} from './lifecycle';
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
  /** Cancel signal (remove chip / cancel send); aborts the in-flight request. */
  signal?: AbortSignal;
  /** Deadline for the whole request; defaults to `DEFAULT_UPLOAD_TIMEOUT_MS`. */
  timeoutMs?: number;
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
  // Local read first: no request exists yet, so a signal check here is enough.
  const bytes = await bytesOf(input.uri);
  const guard = createUploadGuard({ signal: input.signal, timeoutMs: input.timeoutMs });
  try {
    // The parent may already have been aborted while the file was being read.
    if (guard.cancelled) throw new UploadAbortError();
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
        // One request, one deadline, one cancel path (see `lifecycle.ts`).
        signal: guard.signal,
      });
    } catch (error) {
      // The two ways a request can be cut short are *not* failures of the
      // image: tell them apart before anything else can turn them into a red
      // chip. A real network error keeps its own code.
      if (guard.timedOut) throw new UploadTimeoutError();
      if (guard.cancelled) throw new UploadAbortError();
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
      if (guard.timedOut) throw new UploadTimeoutError();
      if (guard.cancelled) throw new UploadAbortError();
      throw new UploadError(response.status, 'invalid_response', '图片上传返回了非 JSON 响应');
    }
    if (!payload || typeof payload.id !== 'string' || !payload.id) {
      throw new UploadError(response.status, 'invalid_response', '图片上传未返回 id');
    }
    return directAttachment(payload);
  } finally {
    // Always clears the 30 s timer and the parent listener, even on success.
    guard.dispose();
  }
}
