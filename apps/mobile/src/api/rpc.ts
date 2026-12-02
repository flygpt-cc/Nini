/**
 * WS RPC write channel (contract v1.2 §15).
 *
 * In relay mode the phone cannot reach the service's REST API, so every REST
 * call is replayed as one frame on the *same* relay WS connection:
 *
 *   client -> service  {"type":"rpc","id":"<uuid>","method":"POST",
 *                       "path":"/api/sessions/ses_1/prompt","body":{"text":"hi"}}
 *   service -> client  {"type":"rpc.result","id":"<uuid>","status":200,"body":{...}}
 *   service -> client  {"type":"rpc.result","id":"<uuid>","status":409,
 *                       "body":{"code":"conflict","message":"..."}}
 *
 * Rules implemented here (§15):
 *  - `path` must start with `/api/`; `/api/pty` is refused (PTY keeps its own WS);
 *  - `body` is capped at 8 MiB (413 `payload_too_large`);
 *  - 30 s without a matching `rpc.result` is a timeout, retryable;
 *  - replies are matched by `id`, so concurrent calls never cross;
 *  - losing the link rejects every in-flight call instead of hanging the UI.
 *
 * Failures are surfaced as `ApiError` from ./client, i.e. the exact shape the
 * HTTP transport produces, so callers/screens do not branch on mode.
 */

import { ApiError } from './client';
import type { ApiTransport } from './client';

/** Contract §15: 30 s without a reply = timeout. */
export const RPC_TIMEOUT_MS = 30_000;
/** Contract §15: body cap. */
export const RPC_MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface RpcClientOptions {
  /**
   * Ship one service-level frame through the relay channel. Returns false when
   * the channel is not ready (no route yet / socket closed).
   */
  send: (frame: Record<string, unknown>) => boolean;
  timeoutMs?: number;
  /** Overridable for tests. */
  idFactory?: () => string;
}

interface Pending {
  method: string;
  path: string;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: ApiError) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** UTF-8 byte length without TextEncoder (Hermes may not have it). */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** Contract §15 cap check, measured the same way the wire would (UTF-8). */
function bodySize(body: unknown): number {
  if (body === undefined) return 0;
  try {
    return utf8ByteLength(JSON.stringify(body) ?? '');
  } catch {
    return 0;
  }
}

function describe(body: unknown): string {
  try {
    return JSON.stringify(body) ?? '';
  } catch {
    return String(body);
  }
}

function toResultError(method: string, path: string, status: number, body: unknown): ApiError {
  const record = isRecord(body) ? body : {};
  const code = typeof record.code === 'string' && record.code ? record.code : `rpc_${status}`;
  const message =
    typeof record.message === 'string' && record.message
      ? record.message
      : `${method} ${path} 失败（RPC ${status}）`;
  return new ApiError({
    status,
    code,
    message,
    body: describe(body),
    // 5xx / 429 are worth retrying; 4xx is a caller bug.
    retryable: status >= 500 || status === 429,
  });
}

export class RpcClient {
  private readonly send: (frame: Record<string, unknown>) => boolean;
  private readonly timeoutMs: number;
  private readonly idFactory: () => string;
  private readonly pending = new Map<string, Pending>();
  private counter = 0;

  constructor({ send, timeoutMs = RPC_TIMEOUT_MS, idFactory }: RpcClientOptions) {
    this.send = send;
    this.timeoutMs = timeoutMs;
    this.idFactory =
      idFactory ??
      (() => {
        this.counter += 1;
        const random = Math.random().toString(36).slice(2, 10);
        return `rpc-${Date.now().toString(36)}-${this.counter.toString(36)}-${random}`;
      });
  }

  /** In-flight request count (tests / diagnostics). */
  get pendingCount(): number {
    return this.pending.size;
  }

  request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!path.startsWith('/api/')) {
        reject(
          new ApiError({
            status: 400,
            code: 'bad_rpc_path',
            message: `RPC 只接受 /api/ 路径（收到 ${method} ${path}）`,
          }),
        );
        return;
      }
      if (path === '/api/pty' || path.startsWith('/api/pty/') || path.startsWith('/api/pty?')) {
        reject(
          new ApiError({
            status: 400,
            code: 'pty_over_rpc',
            message: 'PTY 通道不能走 RPC（契约 v1.2 §15 禁止 /api/pty）',
          }),
        );
        return;
      }
      const size = bodySize(body);
      if (size > RPC_MAX_BODY_BYTES) {
        reject(
          new ApiError({
            status: 413,
            code: 'payload_too_large',
            message: `请求体 ${Math.round(size / 1024)} KiB 超过 RPC 上限 ${RPC_MAX_BODY_BYTES / 1024 / 1024} MiB`,
          }),
        );
        return;
      }

      const id = this.idFactory();
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.reject(
          new ApiError({
            status: 0,
            code: 'rpc_timeout',
            message: `${method} ${path} RPC 超时（${Math.round(this.timeoutMs / 1000)}s 无响应），可重试`,
            retryable: true,
          }),
        );
      }, this.timeoutMs);

      this.pending.set(id, {
        method,
        path,
        startedAt: Date.now(),
        timer,
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      const frame: Record<string, unknown> = {
        type: 'rpc',
        id,
        method,
        path,
        ...(body === undefined ? {} : { body }),
      };
      let sent: boolean;
      try {
        sent = this.send(frame);
      } catch {
        sent = false;
      }
      if (!sent) {
        this.settle(id);
        reject(
          new ApiError({
            status: 0,
            code: 'rpc_offline',
            message: `${method} ${path} 未发送：relay 通道未就绪（等待路由或正在重连），请稍后重试`,
            retryable: true,
          }),
        );
      }
    });
  }

  /**
   * Feed one inbound service frame. Returns true when it was an `rpc.result`
   * (consumed here, must not reach the event reducer), false otherwise.
   */
  handleFrame(frame: unknown): boolean {
    if (!isRecord(frame) || frame.type !== 'rpc.result') return false;
    const id = typeof frame.id === 'string' ? frame.id : '';
    if (!id) return true;
    const entry = this.pending.get(id);
    if (!entry) return true; // late reply after timeout — drop it
    this.settle(id);
    const status =
      typeof frame.status === 'number' && Number.isFinite(frame.status) ? frame.status : 0;
    if (status >= 200 && status < 300) {
      entry.resolve(frame.body);
      return true;
    }
    entry.reject(toResultError(entry.method, entry.path, status, frame.body));
    return true;
  }

  /**
   * Reject everything still waiting: relay channel closed, socket dropped,
   * pairing expired. Never leave a caller hanging on a dead link.
   */
  failAll(reason: string, code = 'rpc_disconnected'): void {
    if (this.pending.size === 0) return;
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(
        new ApiError({
          status: 0,
          code,
          message: `${entry.method} ${entry.path} 未完成：${reason}，请重试`,
          retryable: true,
        }),
      );
    }
  }

  /** Drop one pending call (e.g. a screen unmounted). */
  cancel(id: string, reason = '已取消'): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.settle(id);
    entry.reject(
      new ApiError({
        status: 0,
        code: 'rpc_cancelled',
        message: `${entry.method} ${entry.path} ${reason}`,
      }),
    );
  }

  private settle(id: string): Pending | null {
    const entry = this.pending.get(id) ?? null;
    if (!entry) return null;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    return entry;
  }
}

/** Relay-mode transport: every REST method becomes an `rpc` frame (§15). */
export class RelayTransport implements ApiTransport {
  readonly kind = 'relay' as const;
  private readonly rpc: RpcClient;

  constructor(rpc: RpcClient) {
    this.rpc = rpc;
  }

  request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.rpc.request<T>(method, path, body);
  }
}
