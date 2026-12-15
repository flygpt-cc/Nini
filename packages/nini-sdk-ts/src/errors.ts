/** Every transport/API failure surfaces as this shape (`{status, code, message}`). */

export class NiniApiError extends Error {
  /** HTTP/RPC status, or `0` for network/transport/WebSocket failures. */
  readonly status: number;
  /** Stable machine-readable code (`network_error`, `conflict`, `rpc_timeout`, …). */
  readonly code: string;
  /** Parsed response body when the peer returned JSON. */
  readonly body: unknown;
  /** §52 `retry_after_ms` (or `Retry-After` seconds × 1000) when present. */
  readonly retryAfterMs?: number;

  constructor(status: number, code: string, message: string, body?: unknown, retryAfterMs?: number) {
    super(message);
    this.name = 'NiniApiError';
    this.status = status;
    this.code = code;
    this.body = body;
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      this.retryAfterMs = retryAfterMs;
    }
  }

  /** True when retrying the same call is expected to be safe and useful. */
  get retryable(): boolean {
    return (
      this.status === 0 ||
      this.status === 429 ||
      this.status >= 500 ||
      this.code === 'rpc_timeout' ||
      this.code === 'rpc_offline' ||
      this.code === 'rpc_disconnected'
    );
  }

  static fromResponse(response: Response): Promise<NiniApiError> {
    return responseError(response);
  }
}

/** §52 `retry_after_ms` from a JSON body (finite, non-negative). */
function retryAfterMsFromBody(body: unknown): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const value = (body as { retry_after_ms?: unknown }).retry_after_ms;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return undefined;
}

/** `Retry-After: <seconds>` → milliseconds (date form is left to the next retry). */
function retryAfterMsFromHeader(headers: Headers | undefined): number | undefined {
  const raw = headers?.get?.('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1_000);
}

/** Pull the human message out of an error payload (HTTP body or rpc.result body). */
export function messageForError(status: number, body: unknown): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const detail = record.message ?? record.error ?? record.detail;
    if (typeof detail === 'string' && detail) return detail;
  }
  return `HTTP ${status}`;
}

export async function responseError(response: Response): Promise<NiniApiError> {
  let body: unknown;
  let code = `http_${response.status}`;
  let message = `${response.status} ${response.statusText}`.trim();
  const text = await response.text().catch(() => '');
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
      message = text;
    }
    if (body && typeof body === 'object') {
      const record = body as Record<string, unknown>;
      if (typeof record.code === 'string') code = record.code;
      if (typeof record.message === 'string') message = record.message;
      else if (typeof record.detail === 'string') message = record.detail;
      else if (typeof record.error === 'string') message = record.error;
    }
  }
  if (response.status === 409 && code === 'http_409') code = 'conflict';
  if (response.status === 401 && code === 'http_401') code = 'unauthorized';
  if (response.status === 404 && code === 'http_404') code = 'not_found';
  const retryAfterMs =
    retryAfterMsFromBody(body) ?? retryAfterMsFromHeader(response.headers);
  return new NiniApiError(response.status, code, message, body, retryAfterMs);
}

/** Map an `rpc.result` failure to the same shape an HTTP response would produce. */
export function rpcResultError(
  method: string,
  path: string,
  status: number,
  body: unknown,
): NiniApiError {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const code = typeof record.code === 'string' && record.code ? record.code : `rpc_${status}`;
  const message =
    typeof record.message === 'string' && record.message
      ? record.message
      : `${method} ${path} 失败（RPC ${status}）`;
  return new NiniApiError(status, code, message, body, retryAfterMsFromBody(body));
}
