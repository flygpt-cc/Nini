/**
 * REST client for nini-service, written straight from the contract
 * (docs/nini/protocol/20261202-nini-contract-v1.md §3 + v1.1 增补 §11/§12 +
 * v1.2 增补 §15).
 *
 * Transport seam (v1.2 §15):
 *  - direct mode: `HttpTransport` calls `fetch` against the service base URL;
 *  - relay mode:  `RelayTransport` (src/api/rpc.ts) turns every REST call into a
 *    `{"type":"rpc"}` frame on the relay WS and waits for `rpc.result`.
 * The business methods below never know which one they are on — they only call
 * `this.request(...)`, so the relay write path cannot drift from the HTTP one.
 *
 * v1.1 notes:
 *  - list endpoints return `{ items: [...] }` (bare arrays still tolerated);
 *  - `GET /api/sessions/{id}/snapshot` is the cold-start source of history and
 *    carries `last_seq`, used as the WS `since` cursor;
 *  - `Session.cwd/model` may be `null`, `Message.parts` may be `null`.
 *
 * TODO(N8): swap to @nini/sdk-ts once its transport lands — today
 * `packages/nini-sdk-ts/dist` only exports `PROTOCOL_VERSION` and an empty
 * `NiniClient` shell, so there is nothing to call yet.
 */

import type {
  Attachment,
  FileContent,
  FileEntry,
  HealthInfo,
  Message,
  Part,
  PartType,
  PermissionDecision,
  ServerInfo,
  Session,
  SessionSnapshot,
  SessionStatus,
  ToolState,
} from './types';
import { PROTOCOL_VERSION } from './types';

/** Same error shape for HTTP and RPC (v1.2 §15: RPC failures mirror HTTP). */
export interface ApiErrorInit {
  status: number;
  code: string;
  message: string;
  /** Raw response text (HTTP) / JSON body (RPC), kept for logs. */
  body?: string;
  /** True when retrying the same call is expected to be safe and useful. */
  retryable?: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: string;
  readonly retryable: boolean;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    this.body = init.body ?? '';
    this.retryable = init.retryable ?? false;
  }
}

/** Backwards-compatible name: HTTP failures keep `NiniHttpError`. */
export class NiniHttpError extends ApiError {
  constructor(status: number, body: string, message: string, code?: string) {
    super({
      status,
      code: code ?? (status > 0 ? codeFromBody(body, `http_${status}`) : 'network_error'),
      message,
      body,
      retryable: status === 0 || status >= 500,
    });
  }
}

/** Pull `{code}` out of a service error body; fall back to a synthesized code. */
export function codeFromBody(body: string, fallback: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && typeof parsed.code === 'string' && parsed.code) return parsed.code;
  } catch {
    // not JSON
  }
  return fallback;
}

/** Mobile file previews are capped locally (relay frames now allow 8 MiB). */
export const FILE_PREVIEW_MAX_BYTES = 1024 * 1024;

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

export type ApiTransportKind = 'http' | 'relay';

/**
 * Every REST method of `NiniHttpClient` goes through this interface.
 * Implementations must reject with `ApiError` (or a subclass).
 */
export interface ApiTransport {
  readonly kind: ApiTransportKind;
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export interface HttpTransportOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
}

/** Direct mode: `fetch` against the service (unchanged behaviour). */
export class HttpTransport implements ApiTransport {
  readonly kind = 'http' as const;
  readonly baseUrl: string;
  readonly token?: string;
  private readonly timeoutMs: number;

  constructor({ baseUrl, token, timeoutMs = 20000 }: HttpTransportOptions) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new NiniHttpError(
          response.status,
          text,
          `${method} ${path} 失败（HTTP ${response.status}）`,
        );
      }
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new NiniHttpError(
          response.status,
          text,
          `${method} ${path} 返回了非 JSON 响应`,
          'bad_json',
        );
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const aborted = error instanceof Error && error.name === 'AbortError';
      const message = aborted
        ? `${method} ${path} 超时（${Math.round(this.timeoutMs / 1000)}s），可重试`
        : `${method} ${path} 网络错误`;
      throw new NiniHttpError(0, String(error), message, aborted ? 'timeout' : 'network_error');
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface NiniHttpClientOptions {
  /** Preferred: an explicit transport (HTTP or relay RPC). */
  transport?: ApiTransport;
  /** Convenience for direct mode: builds an `HttpTransport` for you. */
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** v1.1: cwd / model are `string | null`. */
function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asStatus(value: unknown): SessionStatus {
  return value === 'running' || value === 'error' || value === 'idle' ? value : 'idle';
}

function asPartType(value: unknown): PartType {
  return value === 'tool' || value === 'reasoning' || value === 'file' ? value : 'text';
}

function normalizePart(raw: unknown, messageId: string): Part | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const tool =
    typeof raw.tool === 'string' || isRecord(raw.tool)
      ? (raw.tool as string | Record<string, unknown>)
      : null;
  const state = isRecord(raw.state) ? (raw.state as ToolState) : null;
  const text = typeof raw.text === 'string' ? raw.text : undefined;
  return {
    id,
    message_id: asString(raw.message_id, messageId),
    type: asPartType(raw.type),
    ...(text === undefined ? {} : { text }),
    tool,
    state,
  };
}

function normalizeParts(raw: unknown, messageId: string): Part[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .map((part) => normalizePart(part, messageId))
    .filter((part): part is Part => part !== null);
}

/** Defensive normalizer: services may omit optional fields or use `null`. */
export function normalizeSession(raw: unknown): Session | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    title: asString(raw.title, 'New session'),
    cwd: asNullableString(raw.cwd),
    model: asNullableString(raw.model),
    status: asStatus(raw.status),
    created_at: asString(raw.created_at),
    updated_at: asString(raw.updated_at, asString(raw.created_at)),
  };
}

export function normalizeMessage(raw: unknown): Message | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  const session = asString(raw.session);
  if (!id || !session) return null;
  const role = raw.role === 'user' || raw.role === 'system' ? raw.role : 'assistant';
  const parts = normalizeParts(raw.parts, id);
  return { id, session, role, created_at: asString(raw.created_at), parts };
}

/** v1.1 §11: `{ items: [...] }`, with the v1 bare array still tolerated. */
function unwrapItems(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload) && Array.isArray(payload.items)) return payload.items;
  return [];
}

function normalizeTreeEntry(raw: unknown): FileEntry | null {
  if (!isRecord(raw)) return null;
  const path = asString(raw.path) || asString(raw.name);
  if (!path) return null;
  const rawType = asString(raw.type) || asString(raw.kind);
  const type: FileEntry['type'] =
    rawType === 'dir' || rawType === 'directory' ? 'dir' : rawType === 'file' ? 'file' : 'other';
  const name = asString(raw.name) || path.split('/').filter(Boolean).pop() || path;
  return {
    name,
    path,
    type,
    size: typeof raw.size === 'number' ? raw.size : undefined,
  };
}

export class NiniHttpClient {
  readonly transport: ApiTransport;
  readonly baseUrl?: string;

  constructor(options: NiniHttpClientOptions) {
    this.baseUrl = options.baseUrl;
    this.transport =
      options.transport ??
      new HttpTransport({
        baseUrl: options.baseUrl ?? '',
        token: options.token,
        timeoutMs: options.timeoutMs,
      });
  }

  /** Transport identity, handy for the connection bar (`direct` vs `relay`). */
  get kind(): ApiTransportKind {
    return this.transport.kind;
  }

  private request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.transport.request<T>(method, path, body);
  }

  health(): Promise<HealthInfo> {
    return this.request<HealthInfo>('GET', '/health');
  }

  info(): Promise<ServerInfo> {
    return this.request<ServerInfo>('GET', '/api/info');
  }

  async listSessions(limit = 50): Promise<Session[]> {
    const raw = await this.request<unknown>('GET', `/api/sessions?limit=${limit}`);
    return unwrapItems(raw)
      .map(normalizeSession)
      .filter((item): item is Session => item !== null);
  }

  async createSession(
    input: { title?: string; cwd?: string; model?: string } = {},
  ): Promise<Session> {
    const raw = await this.request<unknown>('POST', '/api/sessions', input);
    const session = normalizeSession(isRecord(raw) && isRecord(raw.session) ? raw.session : raw);
    if (!session)
      throw new ApiError({
        status: 0,
        code: 'bad_payload',
        message: '新建会话返回了无法解析的 Session',
      });
    return session;
  }

  async getSession(sessionId: string): Promise<Session> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}`,
    );
    const session = normalizeSession(isRecord(raw) && isRecord(raw.session) ? raw.session : raw);
    if (!session)
      throw new ApiError({ status: 0, code: 'bad_payload', message: '会话详情无法解析' });
    return session;
  }

  /**
   * v1.1 §11 cold start: one call returns session + messages (with parts) +
   * `last_seq`, which is then used as the WS `since` cursor.
   */
  async snapshot(sessionId: string): Promise<SessionSnapshot> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/snapshot`,
    );
    if (!isRecord(raw))
      throw new ApiError({ status: 0, code: 'bad_payload', message: 'snapshot 无法解析' });
    const session = normalizeSession(raw.session);
    if (!session)
      throw new ApiError({ status: 0, code: 'bad_payload', message: 'snapshot 缺少有效 session' });
    const messages = (Array.isArray(raw.messages) ? raw.messages : [])
      .map(normalizeMessage)
      .filter((item): item is Message => item !== null);
    const lastSeq =
      typeof raw.last_seq === 'number' && Number.isFinite(raw.last_seq)
        ? Math.floor(raw.last_seq)
        : 0;
    return { session, messages, last_seq: lastSeq };
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.request<void>('DELETE', `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  async listMessages(sessionId: string, limit = 200): Promise<Message[]> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`,
    );
    return unwrapItems(raw)
      .map(normalizeMessage)
      .filter((item): item is Message => item !== null);
  }

  async prompt(sessionId: string, text: string, attachments?: Attachment[]): Promise<string> {
    const raw = await this.request<unknown>(
      'POST',
      `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      },
    );
    return isRecord(raw) ? asString(raw.message_id) : '';
  }

  abort(sessionId: string): Promise<void> {
    return this.request<void>('POST', `/api/sessions/${encodeURIComponent(sessionId)}/abort`, {});
  }

  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void> {
    // Contract §2: `by` records which client approved; the phone is `mobile`.
    return this.request<void>('POST', `/api/permissions/${encodeURIComponent(requestId)}`, {
      decision,
      by: 'mobile',
    });
  }

  async filesTree(path = '.', depth = 2): Promise<FileEntry[]> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/files/tree?path=${encodeURIComponent(path)}&depth=${depth}`,
    );
    if (isRecord(raw) && Array.isArray(raw.entries)) {
      return raw.entries.map(normalizeTreeEntry).filter((item): item is FileEntry => item !== null);
    }
    return unwrapItems(raw)
      .map(normalizeTreeEntry)
      .filter((item): item is FileEntry => item !== null);
  }

  async fileContent(path: string): Promise<FileContent> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/files/content?path=${encodeURIComponent(path)}`,
    );
    if (!isRecord(raw))
      throw new ApiError({ status: 0, code: 'bad_payload', message: '文件内容无法解析' });
    const content = asString(raw.content);
    const bytes = utf8ByteLength(content);
    if (bytes > FILE_PREVIEW_MAX_BYTES) {
      // Contract note: the relay frame cap is 8 MiB now, but a phone preview
      // above 1 MiB is useless — tell the user to use the CLI instead.
      throw new ApiError({
        status: 413,
        code: 'file_too_large',
        message: `文件过大（${Math.round(bytes / 1024)} KiB），请用 CLI 查看`,
      });
    }
    return {
      path: asString(raw.path, path),
      content,
      hash: asString(raw.hash),
    };
  }
}

/** Re-exported for callers that only need the protocol marker. */
export { PROTOCOL_VERSION };
