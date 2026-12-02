/**
 * Nini web transport — REST + WebSocket, written directly against the frozen
 * contract (docs/nini/protocol/20261202-nini-contract-v1.md).
 *
 * TODO(N8): swap to @nini/sdk-ts. packages/nini-sdk-ts currently only exports an
 * empty `NiniClient` skeleton, so this file is the temporary home for the
 * transport. `Transport` below is deliberately the same surface the SDK is
 * expected to expose, so the swap should only touch this module.
 */

import type {
  ConnState,
  Decision,
  FileContent,
  FileNode,
  Health,
  Message,
  NiniEvent,
  Part,
  Session,
  ServerInfo,
  SessionSnapshot,
} from './types';
import {
  parseDiff,
  parseFileContent,
  parseMessagesResponse,
  parseServerInfo,
  parseSession,
  parseSessionList,
  parseSnapshot,
  parseTree,
  rec,
} from './parse';

export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

export interface StreamHandlers {
  onEvent(event: NiniEvent): void;
  onStatus(status: ConnState, detail?: string): void;
}

export interface ConnectionHandle {
  close(): void;
}

export interface PtyHandlers {
  onOutput(data: string): void;
  onExit(code: number): void;
  onStatus(status: 'connected' | 'disconnected', detail?: string): void;
}

export interface PtyHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface Transport {
  readonly kind: 'live' | 'mock';
  health(): Promise<Health>;
  info(): Promise<ServerInfo>;
  listSessions(): Promise<Session[]>;
  createSession(input?: { title?: string; cwd?: string; model?: string }): Promise<Session>;
  deleteSession(id: string): Promise<void>;
  /** Cold start: session + messages(with parts) + last_seq (contract v1.1 §11.2). */
  snapshot(id: string): Promise<SessionSnapshot>;
  listMessages(id: string): Promise<{ messages: Message[]; parts: Part[] }>;
  prompt(id: string, text: string): Promise<{ message_id: string }>;
  abort(id: string): Promise<void>;
  resolvePermission(id: string, decision: Decision): Promise<void>;
  fileTree(path: string, depth: number): Promise<FileNode[]>;
  fileContent(path: string): Promise<FileContent>;
  saveFile(path: string, content: string, expectedHash?: string): Promise<{ hash: string }>;
  fileDiff(path: string): Promise<string>;
  createPty(opts: { cwd?: string; cols: number; rows: number }): Promise<{ pty_id: string }>;
  openPty(id: string, handlers: PtyHandlers): PtyHandle;
  openStream(since: number, handlers: StreamHandlers): ConnectionHandle;
}

export interface ConnectionConfig {
  baseUrl: string;
  token: string;
}

export const DEFAULT_BASE_URL = 'http://127.0.0.1:4096';

const STORAGE_KEY = 'nini.web.connection';

export function loadConnection(): ConnectionConfig | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ConnectionConfig>;
    if (typeof parsed.baseUrl !== 'string') return null;
    return { baseUrl: parsed.baseUrl, token: typeof parsed.token === 'string' ? parsed.token : '' };
  } catch {
    return null;
  }
}

export function saveConnection(config: ConnectionConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* storage disabled — connection simply won't be remembered */
  }
}

export function clearConnection(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

function messageForError(status: number, body: unknown): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const detail = record.message ?? record.error ?? record.detail;
    if (typeof detail === 'string' && detail) return detail;
  }
  return `HTTP ${status}`;
}

function decodeBase64(input: string): string {
  try {
    const binary = atob(input);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return input;
  }
}

export class LiveTransport implements Transport {
  readonly kind = 'live' as const;
  readonly baseUrl: string;
  readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  private authHeaders(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { ...this.authHeaders() };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      throw new HttpError(response.status, messageForError(response.status, parsed), parsed);
    }
    return parsed as T;
  }

  async health(): Promise<Health> {
    const raw = await this.request<unknown>('GET', '/health');
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
      ok: record.ok === true || record.status === 'ok' || record.ok === undefined,
      name: typeof record.name === 'string' ? record.name : 'nini',
      version: typeof record.version === 'string' ? record.version : '0.0.0',
    };
  }

  async info(): Promise<ServerInfo> {
    return parseServerInfo(await this.request<unknown>('GET', '/api/info'));
  }

  async listSessions(): Promise<Session[]> {
    return parseSessionList(await this.request<unknown>('GET', '/api/sessions?limit=50'));
  }

  async createSession(input?: { title?: string; cwd?: string; model?: string }): Promise<Session> {
    const raw = await this.request<unknown>('POST', '/api/sessions', input ?? {});
    const session = parseSession(raw) ?? parseSession(rec(raw).session);
    if (!session) throw new HttpError(500, 'service 返回了无法解析的会话');
    return session;
  }

  async snapshot(id: string): Promise<SessionSnapshot> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/snapshot`,
    );
    const snapshot = parseSnapshot(raw);
    if (!snapshot) throw new HttpError(500, 'service 返回了无法解析的快照');
    return snapshot;
  }

  async deleteSession(id: string): Promise<void> {
    await this.request<unknown>('DELETE', `/api/sessions/${encodeURIComponent(id)}`);
  }

  async listMessages(id: string): Promise<{ messages: Message[]; parts: Part[] }> {
    const raw = await this.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/messages?limit=200`,
    );
    return parseMessagesResponse(raw);
  }

  async prompt(id: string, text: string): Promise<{ message_id: string }> {
    const raw = await this.request<unknown>('POST', `/api/sessions/${encodeURIComponent(id)}/prompt`, {
      text,
    });
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return { message_id: typeof record.message_id === 'string' ? record.message_id : '' };
  }

  async abort(id: string): Promise<void> {
    await this.request<unknown>('POST', `/api/sessions/${encodeURIComponent(id)}/abort`);
  }

  async resolvePermission(id: string, decision: Decision): Promise<void> {
    await this.request<unknown>('POST', `/api/permissions/${encodeURIComponent(id)}`, { decision });
  }

  async fileTree(path: string, depth: number): Promise<FileNode[]> {
    const query = new URLSearchParams({ path, depth: String(depth) });
    return parseTree(await this.request<unknown>('GET', `/api/files/tree?${query.toString()}`));
  }

  async fileContent(path: string): Promise<FileContent> {
    const query = new URLSearchParams({ path });
    return parseFileContent(await this.request<unknown>('GET', `/api/files/content?${query.toString()}`));
  }

  async saveFile(path: string, content: string, expectedHash?: string): Promise<{ hash: string }> {
    const raw = await this.request<unknown>('PUT', '/api/files/content', {
      path,
      content,
      ...(expectedHash ? { expected_hash: expectedHash } : {}),
    });
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return { hash: typeof record.hash === 'string' ? record.hash : '' };
  }

  async fileDiff(path: string): Promise<string> {
    const query = new URLSearchParams({ path });
    return parseDiff(await this.request<unknown>('GET', `/api/files/diff?${query.toString()}`));
  }

  async createPty(opts: { cwd?: string; cols: number; rows: number }): Promise<{ pty_id: string }> {
    const raw = await this.request<unknown>('POST', '/api/pty', opts);
    const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const id = record.pty_id ?? record.id;
    if (typeof id !== 'string' || !id) throw new HttpError(500, 'service 未返回 pty_id');
    return { pty_id: id };
  }

  openPty(id: string, handlers: PtyHandlers): PtyHandle {
    const url = new URL(this.wsBase());
    url.pathname = `${url.pathname.replace(/\/$/, '')}/api/pty/${encodeURIComponent(id)}`;
    if (this.token) url.searchParams.set('token', this.token);
    const socket = new WebSocket(url.toString());
    let closed = false;
    socket.addEventListener('open', () => handlers.onStatus('connected'));
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      const raw = typeof event.data === 'string' ? event.data : '';
      if (!raw) return;
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
      const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      if (record && typeof record.data === 'string') {
        handlers.onOutput(decodeBase64(record.data));
        return;
      }
      if (record && (record.type === 'pong' || record.type === 'ping')) return;
      if (record && typeof record.type === 'string' && record.type.startsWith('pty.')) return;
      handlers.onOutput(raw);
    });
    socket.addEventListener('close', () => {
      if (!closed) handlers.onStatus('disconnected', 'pty 连接已关闭');
    });
    socket.addEventListener('error', () => {
      if (!closed) handlers.onStatus('disconnected', 'pty 连接异常');
    });
    return {
      write: (data: string) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(data);
      },
      resize: (cols: number, rows: number) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ resize: { cols, rows } }));
      },
      close: () => {
        closed = true;
        socket.close();
      },
    };
  }

  openStream(since: number, handlers: StreamHandlers): ConnectionHandle {
    return new NiniSocket(this.baseUrl, this.token, since, handlers);
  }

  private wsBase(): string {
    if (!this.baseUrl) {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${protocol}//${window.location.host}`;
    }
    const url = new URL(this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString().replace(/\/+$/, '');
  }
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const PING_INTERVAL_MS = 25000;

/**
 * Main event channel. Reconnects with exponential backoff (1s→30s, contract §6)
 * and always resumes with `since=<lastSeq>` so no event is lost or re-rendered.
 */
export class NiniSocket implements ConnectionHandle {
  private socket: WebSocket | null = null;
  private closedByUser = false;
  private attempt = 0;
  private lastSeq: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly handlers: StreamHandlers;

  constructor(baseUrl: string, token: string, since: number, handlers: StreamHandlers) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.lastSeq = since;
    this.handlers = handlers;
    this.connect();
  }

  private url(): string {
    const base =
      this.baseUrl ||
      `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
    const url = new URL(base.startsWith('http') ? base.replace(/^http/, 'ws') : base);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/ws`;
    url.searchParams.set('since', String(this.lastSeq));
    if (this.token) url.searchParams.set('token', this.token);
    return url.toString();
  }

  private connect(): void {
    if (this.closedByUser) return;
    this.handlers.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url());
    } catch (error) {
      this.scheduleReconnect(error instanceof Error ? error.message : '无法建立 WebSocket');
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.attempt = 0;
      this.handlers.onStatus('connected');
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }));
      }, PING_INTERVAL_MS);
    });
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (typeof event.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;
      const record = parsed as Record<string, unknown>;
      if (record.type === 'pong' || record.type === 'ping') return;
      if (typeof record.type !== 'string') return;
      const seq = typeof record.seq === 'number' ? record.seq : undefined;
      if (seq !== undefined && seq > this.lastSeq) this.lastSeq = seq;
      this.handlers.onEvent(parsed as NiniEvent);
    });
    socket.addEventListener('close', () => {
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.closedByUser) {
        this.handlers.onStatus('disconnected');
        return;
      }
      this.scheduleReconnect(`连接断开，正在从 seq ${this.lastSeq} 重连`);
    });
    socket.addEventListener('error', () => {
      /* close event follows and drives the reconnect */
    });
  }

  private scheduleReconnect(detail: string): void {
    if (this.closedByUser) return;
    this.handlers.onStatus('reconnecting', detail);
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close();
    this.socket = null;
  }
}
