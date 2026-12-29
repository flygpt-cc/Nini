/**
 * T1413 — should a failed bootstrap fall back to the offline read-only console?
 *
 * Only **reachability** failures (network error, timeout, WS/HTTP transport
 * failure) may enter offline mode. An **auth refusal** (401/403, invalid or
 * rotated token, permission/host gate) is a real answer from the service: the
 * user must see the connect error (`ConnectPage` → `error.unauthorized.*`) and
 * retry with the right token, not a 「离线模式」 banner that hides the cause.
 *
 * Default policy: an explicit auth failure → `false`; everything else
 * (including errors with no code at all) → `true`.
 */

/** Machine codes that mean "the service refused this credential / identity". */
export const AUTH_FAILURE_CODES: ReadonlySet<string> = new Set([
  'unauthorized',
  'unauthenticated',
  'invalid_token',
  'http_401',
  'http_403',
  'forbidden',
  'permission_denied',
  'host_only',
]);

/**
 * Fallback for legacy services / relay errors that only carry a message
 * (`HTTP 401`, `401 Unauthorized`, `invalid_token`, `token 已被轮换`, …).
 */
const AUTH_FAILURE_TEXT =
  /\b401\b|\b403\b|unauthori[sz]ed|invalid[ _-]?token|forbidden|permission[ _-]?denied|host_only|token\s*(?:无效|已失效|已过期|已被轮换)|token\s+(?:is\s+)?(?:invalid|expired|rotated)/;

export interface OfflineFallbackInput {
  /** Machine code from the store (`errorCode`) or `error.code`. */
  code?: string | null;
  /** HTTP/RPC status; `0`/absent for a pure network failure. */
  status?: number | null;
  /** Human message from the store (`error`) or `error.message`. */
  message?: string | null;
  /** Secondary diagnostic text from the store (`statusDetail`). */
  statusDetail?: string | null;
  /** The raw thrown error, when the caller still has it. */
  error?: unknown;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Pure predicate: is this connect failure eligible for the offline fallback?
 *
 * - `status === 401/403` → `false`
 * - code in `AUTH_FAILURE_CODES` (case-insensitive) → `false`
 * - message / statusDetail vouches for an auth failure → `false`
 * - otherwise → `true` (network error, timeout, unreachable host, unknown code)
 */
export function offlineFallbackEligible(input: OfflineFallbackInput): boolean {
  const raw = (input.error ?? null) as {
    code?: unknown;
    status?: unknown;
    message?: unknown;
  } | null;
  const code = nonEmpty(input.code) ?? nonEmpty(raw?.code);
  const status =
    typeof input.status === 'number' && Number.isFinite(input.status)
      ? input.status
      : typeof raw?.status === 'number' && Number.isFinite(raw.status)
        ? raw.status
        : undefined;
  if (status === 401 || status === 403) return false;
  if (code && AUTH_FAILURE_CODES.has(code.toLowerCase())) return false;
  const text = [input.message, input.statusDetail, raw?.message]
    .map(nonEmpty)
    .filter((value): value is string => Boolean(value))
    .join(' ')
    .toLowerCase();
  if (text && AUTH_FAILURE_TEXT.test(text)) return false;
  return true;
}
