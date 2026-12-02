/**
 * Minimal HTTP client for nini-service, written straight from the contract
 * (docs/nini/protocol/20261202-nini-contract-v1.md §3 + v1.1 增补 §11/§12).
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

export interface NiniHttpClientOptions {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
}

export class NiniHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message: string) {
    super(message);
    this.name = 'NiniHttpError';
    this.status = status;
    this.body = body;
  }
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
  const tool = typeof raw.tool === 'string' || isRecord(raw.tool) ? (raw.tool as string | Record<string, unknown>) : null;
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
  const type: FileEntry['type'] = rawType === 'dir' || rawType === 'directory' ? 'dir' : rawType === 'file' ? 'file' : 'other';
  const name = asString(raw.name) || path.split('/').filter(Boolean).pop() || path;
  return {
    name,
    path,
    type,
    size: typeof raw.size === 'number' ? raw.size : undefined,
  };
}

export class NiniHttpClient {
  readonly baseUrl: string;
  readonly token?: string;
  private readonly timeoutMs: number;

  constructor({ baseUrl, token, timeoutMs = 20000 }: NiniHttpClientOptions) {
    this.baseUrl = baseUrl.trim().replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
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
        throw new NiniHttpError(response.status, text, `${method} ${path} 失败（HTTP ${response.status}）`);
      }
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new NiniHttpError(response.status, text, `${method} ${path} 返回了非 JSON 响应`);
      }
    } catch (error) {
      if (error instanceof NiniHttpError) throw error;
      const message = error instanceof Error && error.name === 'AbortError' ? `${method} ${path} 超时` : `${method} ${path} 网络错误`;
      throw new NiniHttpError(0, String(error), message);
    } finally {
      clearTimeout(timer);
    }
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

  async createSession(input: { title?: string; cwd?: string; model?: string } = {}): Promise<Session> {
    const raw = await this.request<unknown>('POST', '/api/sessions', input);
    const session = normalizeSession(isRecord(raw) && isRecord(raw.session) ? raw.session : raw);
    if (!session) throw new NiniHttpError(0, '', '新建会话返回了无法解析的 Session');
    return session;
  }

  async getSession(sessionId: string): Promise<Session> {
    const raw = await this.request<unknown>('GET', `/api/sessions/${encodeURIComponent(sessionId)}`);
    const session = normalizeSession(isRecord(raw) && isRecord(raw.session) ? raw.session : raw);
    if (!session) throw new NiniHttpError(0, '', '会话详情无法解析');
    return session;
  }

  /**
   * v1.1 §11 cold start: one call returns session + messages (with parts) +
   * `last_seq`, which is then used as the WS `since` cursor.
   */
  async snapshot(sessionId: string): Promise<SessionSnapshot> {
    const raw = await this.request<unknown>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/snapshot`);
    if (!isRecord(raw)) throw new NiniHttpError(0, '', 'snapshot 无法解析');
    const session = normalizeSession(raw.session);
    if (!session) throw new NiniHttpError(0, '', 'snapshot 缺少有效 session');
    const messages = (Array.isArray(raw.messages) ? raw.messages : [])
      .map(normalizeMessage)
      .filter((item): item is Message => item !== null);
    const lastSeq = typeof raw.last_seq === 'number' && Number.isFinite(raw.last_seq) ? Math.floor(raw.last_seq) : 0;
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
    const raw = await this.request<unknown>('POST', `/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      text,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
    return isRecord(raw) ? asString(raw.message_id) : '';
  }

  abort(sessionId: string): Promise<void> {
    return this.request<void>('POST', `/api/sessions/${encodeURIComponent(sessionId)}/abort`, {});
  }

  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void> {
    return this.request<void>('POST', `/api/permissions/${encodeURIComponent(requestId)}`, { decision });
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
    const raw = await this.request<unknown>('GET', `/api/files/content?path=${encodeURIComponent(path)}`);
    if (!isRecord(raw)) throw new NiniHttpError(0, '', '文件内容无法解析');
    return {
      path: asString(raw.path, path),
      content: asString(raw.content),
      hash: asString(raw.hash),
    };
  }
}

/** Re-exported for callers that only need the protocol marker. */
export { PROTOCOL_VERSION };
