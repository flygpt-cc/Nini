/**
 * The media operations that talk to the daemon, behind a tiny transport seam.
 *
 * `GenerateButton` never calls `fetch` itself: it hands a `NiniClient` (whose
 * transport is direct HTTP, relay RPC or the demo mock) to `requestMediaGenerate`.
 * That keeps the request shape in one place and lets the test drive it with a
 * fake transport — the same "no real daemon" rule the rest of the phone uses.
 */

import { MEDIA_GENERATE_PATH } from './capabilities';

/** The slice of `Transport` this module needs. */
export interface MediaTransportLike {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export interface GenerateInput {
  sessionId: string;
}

export interface GenerateResult {
  ok: boolean;
  /** A copy key / raw message when `ok` is false. */
  error?: string;
}

/**
 * `POST /api/media/generate` with `{ session_id }`.
 *
 * The response body is optional on the wire (`{ ok }` or `{}`), so a missing
 * flag is treated as success only when the request itself resolved — a thrown
 * transport is the failure signal.
 */
export async function requestMediaGenerate(
  transport: MediaTransportLike,
  input: GenerateInput,
): Promise<GenerateResult> {
  try {
    const body = await transport.request<unknown>('POST', MEDIA_GENERATE_PATH, {
      session_id: input.sessionId,
    });
    if (body && typeof body === 'object' && (body as { ok?: unknown }).ok === false) {
      const reason = (body as { error?: unknown }).error;
      return { ok: false, error: typeof reason === 'string' && reason ? reason : undefined };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'transport_error' };
  }
}
