/**
 * `NiniClient` — typed HTTP + WS client for `nini-service` (contract v1 §3/§4/§5).
 *
 * Runtime requirements: any environment with global `fetch` + `WebSocket`
 * (browsers, React Native/Expo, Node >= 22). Both can be injected for tests.
 */

import type {
  CreateSessionInput,
  EventEnvelope,
  FileContent,
  FileDiff,
  FileTree,
  HealthResponse,
  Message,
  NiniEvent,
  Items,
  PermissionDecision,
  PromptInput,
  PromptResult,
  PtyCreateInput,
  PtyCreateResult,
  ServerHelloData,
  ServerInfo,
  Session,
  SessionSnapshot,
  WriteFileInput,
  WriteFileResult,
} from './types.js';
import { PROTOCOL_VERSION } from './types.js';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/** Every transport/API failure surfaces as this (task contract: `{status, code, message}`). */
export class NiniApiError extends Error {
  /** HTTP status, or `0` for network/transport/WebSocket failures. */
  readonly status: number;
  /** Stable machine-readable code (`network_error`, `conflict`, `upgrade_required`, …). */
  readonly code: string;
  /** Parsed response body when the service returned JSON. */
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.name = 'NiniApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }

  static async fromResponse(response: Response): Promise<NiniApiError> {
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
      }
    }
    if (response.status === 409 && code === 'http_409') code = 'conflict';
    if (response.status === 401 && code === 'http_401') code = 'unauthorized';
    if (response.status === 404 && code === 'http_404') code = 'not_found';
    return new NiniApiError(response.status, code, message, body);
  }
}

/* -------------------------------------------------------------------------- */
/* Small async primitives                                                    */
/* -------------------------------------------------------------------------- */

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocket;

/** Minimal unbounded async queue (WS frames in, async iterator out). */
class AsyncQueue<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.buffer.push(value);
  }

  finish(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined, done: true });
    }
  }

  /** Resolves with the next value, or `null` once finished. */
  next(): Promise<T | null> {
    const queued = this.buffer.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      this.waiters.push((result) => resolve(result.done ? null : (result.value as T)));
    });
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function isEventEnvelope(value: unknown): value is EventEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.type === 'string' &&
    typeof record.seq === 'number' &&
    typeof record.ts === 'string' &&
    typeof record.data === 'object' &&
    record.data !== null
  );
}

/**
 * Contract v1.1 §11.4: list endpoints answer `{"items": [...]}`.
 * Bare arrays (v1) and legacy `{sessions|messages: []}` wrappers still unwrap.
 */
function unwrapItems<T>(body: Items<T> | T[] | unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    for (const key of ['items', 'sessions', 'messages', 'data']) {
      const value = record[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

type SocketFrame =
  | { kind: 'message'; data: string }
  | { kind: 'closed'; code?: number; reason?: string }
  | { kind: 'error'; error: unknown };

/* -------------------------------------------------------------------------- */
/* Client                                                                    */
/* -------------------------------------------------------------------------- */

export interface NiniClientOptions {
  /** e.g. `http://127.0.0.1:4097`; `ws(s)` is derived for the event stream. */
  baseUrl: string;
  /** Long-lived token from `~/.nini/token`; sent as `Authorization: Bearer`. */
  token?: string;
  /** Inject a fetch implementation (tests, older runtimes). */
  fetch?: FetchLike;
  /** Inject a WebSocket implementation (tests, RN polyfills). */
  WebSocket?: WebSocketCtor;
  /** Cap for reconnect backoff, default 30_000 (contract §6). */
  maxReconnectDelayMs?: number;
  /** Give up on a socket that sends no frame within this window, default 10_000. */
  connectTimeoutMs?: number;
}

export interface ConnectOptions {
  /** Stop the stream; the socket is closed and no reconnect happens. */
  signal?: AbortSignal;
  /** Override the service protocol version check (tests). */
  allowProtocolMismatch?: boolean;
  /** Called after every `server.hello` (handshake + reconnect). */
  onHello?: (hello: ServerHelloData) => void;
  /** Non-fatal problems (bad frame, socket error) — the stream keeps going. */
  onError?: (error: unknown) => void;
  /** Called when the socket drops, before the backoff wait. */
  onDisconnect?: (reason: string) => void;
}

export interface FileTreeQuery {
  path?: string;
  depth?: number;
}

/** Base delay ladder from the contract: 1s / 2s / 4s / 8s … capped at 30s. */
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

export class NiniClient {
  readonly baseUrl: string;
  readonly token?: string;
  readonly maxReconnectDelayMs: number;
  /** Sockets that stay silent this long are closed and reconnected (dead proxy/NAT). */
  readonly connectTimeoutMs: number;

  /** Highest `protocol` reported by the service (`info()` / `server.hello`). */
  private serverProtocol: number | null = null;

  private readonly fetchImpl: FetchLike;
  private readonly webSocketImpl: WebSocketCtor | undefined;

  constructor(options: NiniClientOptions) {
    if (!options.baseUrl) throw new NiniApiError(0, 'invalid_base_url', 'baseUrl is required');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.webSocketImpl =
      options.WebSocket ??
      (typeof WebSocket === 'function' ? (WebSocket as unknown as WebSocketCtor) : undefined);
  }

  /* ---------------------------- REST (contract §3) ---------------------------- */

  /** `GET /health` — no auth. */
  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/health', { auth: false });
  }

  /** `GET /api/info`. */
  async info(): Promise<ServerInfo> {
    const info = await this.request<ServerInfo>('GET', '/api/info');
    if (typeof info.protocol === 'number') this.serverProtocol = info.protocol;
    return info;
  }

  /** `GET /api/sessions?limit=` — returns `items[]` (v1 bare array still accepted). */
  async listSessions(limit = 50): Promise<Session[]> {
    const body = await this.request<Items<Session> | Session[]>('GET', '/api/sessions', {
      query: { limit },
    });
    return unwrapItems<Session>(body);
  }

  /** `POST /api/sessions`. */
  async createSession(input: CreateSessionInput = {}): Promise<Session> {
    this.assertWritable();
    return this.request<Session>('POST', '/api/sessions', { body: input });
  }

  /** `GET /api/sessions/{id}`. */
  getSession(sessionId: string): Promise<Session> {
    return this.request<Session>('GET', `/api/sessions/${encodeSegment(sessionId)}`);
  }

  /** `DELETE /api/sessions/{id}`. */
  async deleteSession(sessionId: string): Promise<void> {
    this.assertWritable();
    await this.request<void>('DELETE', `/api/sessions/${encodeSegment(sessionId)}`);
  }

  /**
   * `GET /api/sessions/{id}/messages?limit=` — history with `parts` (v1.1 §11.1).
   * Prefer {@link snapshot} on cold start: one request instead of two.
   */
  async listMessages(sessionId: string, limit = 200): Promise<Message[]> {
    const body = await this.request<Items<Message> | Message[]>(
      'GET',
      `/api/sessions/${encodeSegment(sessionId)}/messages`,
      { query: { limit } },
    );
    return unwrapItems<Message>(body);
  }

  /**
   * `GET /api/sessions/{id}/snapshot` (v1.1 §11.2) — session + messages(with parts)
   * + `last_seq`. Cold start: call this, then `connect(snapshot.last_seq)`.
   * On `resync.required`, call it again and reconnect from the new `last_seq` (§11.3).
   */
  snapshot(sessionId: string): Promise<SessionSnapshot> {
    return this.request<SessionSnapshot>(
      'GET',
      `/api/sessions/${encodeSegment(sessionId)}/snapshot`,
    );
  }

  /** `POST /api/sessions/{id}/prompt` → `{message_id}`; the stream arrives over `connect()`. */
  async prompt(sessionId: string, input: string | PromptInput): Promise<PromptResult> {
    this.assertWritable();
    const body: PromptInput =
      typeof input === 'string'
        ? { text: input }
        : {
            text: input.text,
            ...(input.attachments ? { attachments: input.attachments } : {}),
          };
    return this.request<PromptResult>('POST', `/api/sessions/${encodeSegment(sessionId)}/prompt`, {
      body,
    });
  }

  /** `POST /api/sessions/{id}/abort`. */
  async abort(sessionId: string): Promise<void> {
    this.assertWritable();
    await this.request<void>('POST', `/api/sessions/${encodeSegment(sessionId)}/abort`);
  }

  /** `POST /api/permissions/{id}` — idempotent. */
  async resolvePermission(
    requestId: string,
    decision: PermissionDecision | { decision: PermissionDecision },
  ): Promise<void> {
    this.assertWritable();
    const body = typeof decision === 'string' ? { decision } : { decision: decision.decision };
    await this.request<void>('POST', `/api/permissions/${encodeSegment(requestId)}`, { body });
  }

  /** `GET /api/files/tree?path=.&depth=2`. */
  fileTree(query: FileTreeQuery | string = {}): Promise<FileTree> {
    const normalized: FileTreeQuery = typeof query === 'string' ? { path: query } : query;
    return this.request<FileTree>('GET', '/api/files/tree', {
      query: { path: normalized.path ?? '.', depth: normalized.depth ?? 2 },
    });
  }

  /** `GET /api/files/content?path=`. */
  fileContent(path: string): Promise<FileContent> {
    return this.request<FileContent>('GET', '/api/files/content', { query: { path } });
  }

  /** `PUT /api/files/content`; a stale `expected_hash` rejects with `NiniApiError.status === 409`. */
  async writeFile(input: WriteFileInput): Promise<WriteFileResult> {
    this.assertWritable();
    return this.request<WriteFileResult>('PUT', '/api/files/content', { body: input });
  }

  /** `GET /api/files/diff?path=` (empty diff when git is unavailable). */
  fileDiff(path: string): Promise<FileDiff> {
    return this.request<FileDiff>('GET', '/api/files/diff', { query: { path } });
  }

  /** `POST /api/pty` → `{pty_id}`; connect with {@link ptyUrl}. */
  async createPty(input: Partial<PtyCreateInput> = {}): Promise<PtyCreateResult> {
    this.assertWritable();
    return this.request<PtyCreateResult>('POST', '/api/pty', {
      body: { cols: input.cols ?? 80, rows: input.rows ?? 24, cwd: input.cwd ?? undefined },
    });
  }

  /** WebSocket URL for `WS /api/pty/{id}` (text frames = input, `{"resize":…}` = control). */
  ptyUrl(ptyId: string): string {
    return this.buildWsUrl(`/api/pty/${encodeSegment(ptyId)}`);
  }

  /* ------------------------------ WS stream (§4) ----------------------------- */

  /**
   * Subscribe to the main event stream.
   *
   * Contract §4: the service sends `server.hello` first, replays events `> since`,
   * then goes live. On any drop the client reconnects with exponential backoff
   * (1s/2s/4s/8s …, capped at {@link maxReconnectDelayMs}) and resumes from the
   * highest `seq` it has already yielded, so no event is lost or repeated.
   *
   * ```ts
   * for await (const event of client.connect(lastSeq)) { … }
   * ```
   */
  async *connect(since = 0, options: ConnectOptions = {}): AsyncGenerator<NiniEvent, void, void> {
    const WebSocketImpl = this.webSocketImpl;
    if (!WebSocketImpl) {
      throw new NiniApiError(
        0,
        'websocket_unavailable',
        'No global WebSocket found; pass `WebSocket` in NiniClientOptions',
      );
    }

    const { signal, onError, onHello, onDisconnect, allowProtocolMismatch } = options;
    let lastSeq = Math.max(0, Math.trunc(since));
    let attempt = 0;

    while (!signal?.aborted) {
      if (attempt > 0) {
        const delay = Math.min(1000 * 2 ** (attempt - 1), this.maxReconnectDelayMs);
        await sleep(delay, signal);
        if (signal?.aborted) return;
      }

      const frames = new AsyncQueue<SocketFrame>();
      let socket: WebSocket;
      try {
        socket = new WebSocketImpl(this.buildWsUrl('/ws', { since: lastSeq }));
      } catch (error) {
        onError?.(error);
        attempt += 1;
        continue;
      }

      const closeSocket = (): void => {
        try {
          socket.close();
        } catch {
          /* already closed */
        }
      };
      const onAbort = (): void => {
        closeSocket();
        frames.finish();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      // A socket that never answers (dead proxy, half-open NAT mapping) must not hang
      // the consumer forever: close it and let the backoff loop reconnect.
      let received = false;
      const handshakeTimer = setTimeout(() => {
        if (!received) closeSocket();
      }, this.connectTimeoutMs);

      socket.onmessage = (event: MessageEvent): void => {
        received = true;
        clearTimeout(handshakeTimer);
        if (typeof event.data === 'string') frames.push({ kind: 'message', data: event.data });
      };
      socket.onerror = (event: Event): void => {
        onError?.(event);
      };
      socket.onclose = (event: CloseEvent): void => {
        frames.push({ kind: 'closed', code: event.code, reason: event.reason });
        frames.finish();
      };

      try {
        while (true) {
          const frame = await frames.next();
          if (frame === null || frame.kind === 'closed') break;
          if (frame.kind === 'error') {
            onError?.(frame.error);
            continue;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(frame.data) as unknown;
          } catch (error) {
            onError?.(error);
            continue;
          }

          // `{"type":"pong","seq":n}` and other control frames are not events.
          if (!isEventEnvelope(parsed)) continue;

          const event = parsed as NiniEvent;
          if (event.type === 'server.hello') {
            const hello = event.data as unknown as ServerHelloData;
            if (typeof hello.protocol === 'number') {
              this.serverProtocol = hello.protocol;
              if (hello.protocol > PROTOCOL_VERSION && !allowProtocolMismatch) {
                onError?.(
                  new NiniApiError(
                    0,
                    'upgrade_required',
                    `Service speaks protocol v${hello.protocol}, this SDK speaks v${PROTOCOL_VERSION}. Upgrade the client.`,
                  ),
                );
              }
            }
            onHello?.(hello);
          }

          if (typeof event.seq === 'number' && event.seq > lastSeq) lastSeq = event.seq;
          attempt = 0; // a healthy connection resets the backoff ladder
          yield event;
        }
      } finally {
        clearTimeout(handshakeTimer);
        signal?.removeEventListener('abort', onAbort);
        closeSocket();
        frames.finish();
      }

      if (signal?.aborted) return;
      onDisconnect?.('socket closed');
      attempt += 1;
    }
  }

  /* -------------------------------- internals -------------------------------- */

  /** Contract §7: refuse writes against a newer protocol than this SDK understands. */
  private assertWritable(): void {
    if (this.serverProtocol !== null && this.serverProtocol > PROTOCOL_VERSION) {
      throw new NiniApiError(
        0,
        'upgrade_required',
        `Service speaks protocol v${this.serverProtocol}; refusing to write from a v${PROTOCOL_VERSION} client.`,
      );
    }
  }

  private buildWsUrl(path: string, query: Record<string, string | number> = {}): string {
    const url = new URL(this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
    url.search = '';
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    if (this.token) url.searchParams.set('token', this.token);
    return url.toString();
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      query?: Record<string, string | number | undefined | null>;
      auth?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.auth !== false && this.token) headers.authorization = `Bearer ${this.token}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (error) {
      throw new NiniApiError(
        0,
        'network_error',
        error instanceof Error ? error.message : String(error),
      );
    }

    if (!response.ok) throw await NiniApiError.fromResponse(response);
    if (response.status === 204) return undefined as T;

    const text = await response.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new NiniApiError(
        response.status,
        'invalid_response',
        `Service returned non-JSON: ${error instanceof Error ? error.message : String(error)}`,
        text,
      );
    }
  }
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}
