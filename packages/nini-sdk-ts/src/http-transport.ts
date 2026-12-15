/**
 * Direct mode: REST over `fetch`, events over `/ws`, PTY over `/api/pty/{id}`.
 * (Relay mode uses `pty.*` on its bridged WS instead — see `relay-transport.ts`.)
 * Contract §3/§4/§5/§6.
 */

import { AsyncQueue } from './async-queue.js';
import { NiniApiError, responseError } from './errors.js';
import {
  defaultWebSocket,
  globalLocation,
  type FetchLike,
  type WebSocketCtor,
} from './platform.js';
import { RequestAbortedError, RequestCoalescer, type RequestOptions } from './request-cache.js';
import { bumpStat } from './stats.js';
import type { StoreBusyHooks } from './store-busy.js';
import type {
  ConnState,
  EventOptions,
  PtyHandle,
  PtyOptions,
  PtyStatus,
  Transport,
} from './transport.js';
import type { EventEnvelope, ServerHelloData } from './types.js';
import { PROTOCOL_VERSION } from './types.js';
import { base64ToUtf8, isControlFrame, SEQ_SHARED_FRAMES } from './util.js';

export interface HttpTransportOptions {
  /** `http(s)://host:port`; empty means same-origin (browser/Vite proxy). */
  baseUrl: string;
  token?: string;
  fetch?: FetchLike;
  /** T1147 — shared `store_busy` retry hooks (see `store-busy.ts`). */
  storeBusy?: StoreBusyHooks;
  WebSocket?: WebSocketCtor;
  maxReconnectDelayMs?: number;
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
  /** Per-request deadline; a timed-out GET is retried once with the same params. */
  requestTimeoutMs?: number;
}

const DEFAULT_BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_PING_MS = 25_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Contract §7: never crash on a v>1 service, just refuse to write. */
function checkProtocol(hello: ServerHelloData, options: EventOptions): void {
  if (typeof hello.protocol === 'number' && hello.protocol > PROTOCOL_VERSION) {
    options.onError?.(
      new NiniApiError(
        0,
        'upgrade_required',
        `Service speaks protocol v${hello.protocol}, this SDK speaks v${PROTOCOL_VERSION}. Upgrade the client.`,
      ),
    );
  }
}

function isEnvelope(value: unknown): value is EventEnvelope {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.type === 'string' &&
    typeof record.seq === 'number' &&
    typeof record.ts === 'string' &&
    typeof record.data === 'object' &&
    record.data !== null
  );
}

export class HttpTransport implements Transport {
  readonly kind = 'direct' as const;

  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: FetchLike;
  private readonly webSocketImpl: WebSocketCtor | undefined;
  private readonly maxReconnectDelayMs: number;
  private readonly connectTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private channel: HttpEventChannel | null = null;
  private readonly ptys = new Set<HttpPtyHandle>();
  private readonly coalescer: RequestCoalescer;
  private closed = false;

  constructor(options: HttpTransportOptions) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.webSocketImpl = options.WebSocket ?? defaultWebSocket();
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.coalescer = new RequestCoalescer(options.storeBusy);
  }

  /** One request, subject to the in-flight merge / GET cache / abort rules. */
  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    return await this.coalescer.run<T>(
      method,
      path,
      body,
      options,
      (signal) => this.send<T>(method, path, body, signal),
      { retry: true },
    );
  }

  /** The actual fetch. Split out so the coalescer can pass its own signal. */
  private async send<T>(
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<T> {
    // The verb is passed through untouched, `PATCH` included (contract §35
    // renames a session with `PATCH /api/sessions/{id}`). Only GET/HEAD are
    // merged/cached/retried by the coalescer, so a write can never be replayed.
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;

    // A hung request would otherwise sit in the merge forever, and the retry
    // path could never see a `timeout`. `AbortSignal.timeout` is not present in
    // React Native, so link a manual timer to the caller's signal.
    const controller = new AbortController();
    const timer =
      this.requestTimeoutMs > 0
        ? setTimeout(() => controller.abort(), this.requestTimeoutMs)
        : null;
    // Node timers keep the process alive; browsers return a number (no unref).
    (timer as unknown as { unref?: () => void } | null)?.unref?.();
    const onCallerAbort = (): void => controller.abort();
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await this.fetchImpl(this.httpUrl(path), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (signal.aborted) throw new RequestAbortedError();
      if (controller.signal.aborted) {
        throw new NiniApiError(
          0,
          'timeout',
          `${method} ${path} 超时（${Math.round(this.requestTimeoutMs / 1000)}s 无响应）`,
        );
      }
      throw new NiniApiError(
        0,
        'network_error',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onCallerAbort);
    }

    if (!response.ok) throw await responseError(response);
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

  events(since = 0, options: EventOptions = {}): AsyncIterable<EventEnvelope> {
    // One socket, always: a second subscription replaces the first instead of
    // opening a rival stream. (The console calls this once per connection.)
    this.channel?.close();
    const channel = new HttpEventChannel(
      this.webSocketImpl,
      this.wsUrl('/ws', since),
      Math.max(0, Math.trunc(since)),
      options,
      this.maxReconnectDelayMs,
      this.connectTimeoutMs,
      this.pingIntervalMs,
      () => this.closed,
    );
    this.channel = channel;
    return channel;
  }

  /**
   * Background silence: close the WS and stop reconnect timers, but keep the
   * transport usable so `events(since)` re-attaches on foreground. In-flight
   * REST calls are *not* aborted (a caller owns its signal).
   */
  suspend(): void {
    this.channel?.close();
    this.channel = null;
  }

  /** Duplicate frames dropped by the live event channel (diagnostics + tests). */
  get duplicateEvents(): number {
    return this.channel?.duplicates ?? 0;
  }

  async openPty(options: PtyOptions): Promise<PtyHandle> {
    const created = await this.request<Record<string, unknown>>('POST', '/api/pty', {
      cols: options.cols,
      rows: options.rows,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    const id = created.pty_id ?? created.id;
    if (typeof id !== 'string' || !id) {
      throw new NiniApiError(500, 'bad_payload', 'service 未返回 pty_id', created);
    }
    if (!this.webSocketImpl) {
      throw new NiniApiError(
        0,
        'websocket_unavailable',
        'No global WebSocket found; pass `WebSocket` in transport options',
      );
    }
    const handle = new HttpPtyHandle(
      id,
      this.webSocketImpl,
      this.wsUrl(`/api/pty/${encodeURIComponent(id)}`, 0, false),
    );
    this.ptys.add(handle);
    handle.onStatus((status) => {
      if (status === 'disconnected') this.ptys.delete(handle);
    });
    return handle;
  }

  close(): void {
    this.closed = true;
    this.channel?.close();
    this.channel = null;
    this.coalescer.clear();
    for (const handle of [...this.ptys]) handle.close();
    this.ptys.clear();
  }

  private httpUrl(path: string): string {
    return this.baseUrl ? `${this.baseUrl}${path}` : path;
  }

  private wsUrl(path: string, since: number, withSince = true): string {
    const query = new URLSearchParams();
    if (withSince) query.set('since', String(Math.max(0, Math.trunc(since))));
    if (this.token) query.set('token', this.token);
    const suffix = query.toString() ? `?${query.toString()}` : '';

    let base = this.baseUrl;
    if (!base) {
      const location = globalLocation();
      if (!location) {
        throw new NiniApiError(
          0,
          'websocket_unavailable',
          'Empty baseUrl needs window.location to derive the WebSocket URL',
        );
      }
      base = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`;
    } else {
      const url = new URL(base);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = '';
      url.hash = '';
      base = url.toString().replace(/\/+$/, '');
    }
    return `${base}${path.startsWith('/') ? path : `/${path}`}${suffix}`;
  }
}

/* -------------------------------------------------------------------------- */
/* Event channel                                                              */
/* -------------------------------------------------------------------------- */

class HttpEventChannel implements AsyncIterable<EventEnvelope> {
  private readonly queue = new AsyncQueue<EventEnvelope>();
  private readonly options: EventOptions;
  private socket: WebSocket | null = null;
  private lastSeq: number;
  private attempt = 0;
  private closed = false;
  /** Frames dropped because they repeated a seq we already delivered. */
  duplicates = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly onAbort = (): void => this.close();

  constructor(
    private readonly WebSocketImpl: WebSocketCtor | undefined,
    private readonly url: string,
    since: number,
    options: EventOptions,
    private readonly maxReconnectDelayMs: number,
    private readonly connectTimeoutMs: number,
    private readonly pingIntervalMs: number,
    private readonly isTransportClosed: () => boolean,
  ) {
    this.lastSeq = since;
    this.options = options;
    options.signal?.addEventListener('abort', this.onAbort, { once: true });
    this.connect();
  }

  [Symbol.asyncIterator](): AsyncIterator<EventEnvelope> {
    return this.queue;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.options.signal?.removeEventListener('abort', this.onAbort);
    this.clearTimers();
    this.socket?.close();
    this.socket = null;
    this.queue.finish();
    this.options.onStatus?.('disconnected');
  }

  private status(status: ConnState, detail?: string): void {
    if (!this.closed) this.options.onStatus?.(status, detail);
  }

  private connect(): void {
    if (this.closed || this.isTransportClosed()) return;
    if (!this.WebSocketImpl) {
      this.options.onError?.(
        new NiniApiError(
          0,
          'websocket_unavailable',
          'No global WebSocket found; pass `WebSocket` in transport options',
        ),
      );
      this.queue.finish();
      return;
    }
    this.status(this.attempt === 0 ? 'connecting' : 'reconnecting');

    const url = this.replaceSince(this.url, this.lastSeq);
    bumpStat('wsConnects');
    let socket: WebSocket;
    try {
      socket = new this.WebSocketImpl(url);
    } catch (error) {
      this.options.onError?.(error);
      this.scheduleReconnect('无法建立 WebSocket');
      return;
    }
    this.socket = socket;

    let received = false;
    this.connectTimer = setTimeout(() => {
      if (!received && this.socket === socket) socket.close();
    }, this.connectTimeoutMs);

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.status('connected');
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(JSON.stringify({ type: 'ping' }));
          } catch {
            /* close handler reconnects */
          }
        }
      }, this.pingIntervalMs);
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      received = true;
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      if (typeof event.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data) as unknown;
      } catch (error) {
        this.options.onError?.(error);
        return;
      }
      if (isControlFrame(parsed) || !isEnvelope(parsed)) return;
      const envelope = parsed;
      if (envelope.type === 'server.hello') {
        const hello = envelope.data as unknown as ServerHelloData;
        checkProtocol(hello, this.options);
        this.options.onHello?.(hello);
        this.queue.push(envelope);
        return;
      }
      if (envelope.type === 'resync.required') {
        // A gap, not a duplicate: the app rebuilds from /snapshot. Move the
        // cursor to the advertised `latest` so the next reconnect does not ask
        // for the same gap again.
        const latest = (envelope.data as Record<string, unknown> | undefined)?.latest;
        if (typeof latest === 'number' && latest > this.lastSeq) this.lastSeq = latest;
        this.queue.push(envelope);
        return;
      }
      if (!SEQ_SHARED_FRAMES.has(envelope.type)) {
        // Contract §4: durable events carry a strictly increasing `seq`. Anything
        // at or below the cursor is a duplicate — a reconnect that raced the
        // replay, or a second copy of a frame — and must not reach the consumer.
        if (envelope.seq <= this.lastSeq) {
          this.duplicates += 1;
          return;
        }
      }
      // Every frame (heartbeat included) may advance the resume cursor: a
      // heartbeat's `seq` *is* the current maximum, which is exactly where the
      // next reconnect should continue from.
      if (envelope.seq > this.lastSeq) this.lastSeq = envelope.seq;
      this.queue.push(envelope);
    };

    socket.onerror = (event: Event) => {
      this.options.onError?.(event);
    };

    socket.onclose = (event: CloseEvent) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      if (this.closed || this.isTransportClosed()) {
        this.status('disconnected');
        return;
      }
      const reason = typeof event?.reason === 'string' && event.reason ? `：${event.reason}` : '';
      this.scheduleReconnect(`连接断开，正在从 seq ${this.lastSeq} 重连${reason}`);
    };
  }

  private replaceSince(url: string, since: number): string {
    const [base, query = ''] = url.split('?');
    const params = new URLSearchParams(query);
    params.set('since', String(Math.max(0, since)));
    return `${base}?${params.toString()}`;
  }

  private scheduleReconnect(detail: string): void {
    if (this.closed || this.isTransportClosed()) return;
    this.status('reconnecting', detail);
    const delay = Math.min(
      1000 * 2 ** Math.min(this.attempt, DEFAULT_BACKOFF.length - 1),
      this.maxReconnectDelayMs,
    );
    this.attempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }
}

/* -------------------------------------------------------------------------- */
/* PTY                                                                        */
/* -------------------------------------------------------------------------- */

class HttpPtyHandle implements PtyHandle {
  readonly id: string;
  private readonly socket: WebSocket;
  private dataListeners = new Set<(data: string) => void>();
  private exitListeners = new Set<(code: number) => void>();
  private statusListeners = new Set<(status: PtyStatus, detail?: string) => void>();
  private pendingData: string[] = [];
  private lastStatus: { status: PtyStatus; detail?: string } | null = null;
  private closed = false;

  constructor(id: string, WebSocketImpl: WebSocketCtor, url: string) {
    this.id = id;
    this.socket = new WebSocketImpl(url);
    this.socket.onopen = () => this.emitStatus('connected');
    this.socket.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return;
      let payload: unknown;
      try {
        payload = JSON.parse(event.data) as unknown;
      } catch {
        payload = null;
      }
      const record =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
      if (record && isControlFrame(record)) return;
      if (record && typeof record.type === 'string' && record.type === 'pty.exit') {
        const data = record.data;
        const code =
          data &&
          typeof data === 'object' &&
          typeof (data as Record<string, unknown>).code === 'number'
            ? ((data as Record<string, unknown>).code as number)
            : 0;
        for (const listener of this.exitListeners) listener(code);
        return;
      }
      if (record && typeof record.data === 'string') {
        this.emitData(base64ToUtf8(record.data));
        return;
      }
      if (record && typeof record.type === 'string' && record.type.startsWith('pty.')) return;
      this.emitData(event.data);
    };
    this.socket.onclose = () => {
      if (this.closed) return;
      this.closed = true;
      this.emitStatus('disconnected', 'pty 连接已关闭');
    };
    this.socket.onerror = () => {
      if (this.closed) return;
      this.emitStatus('disconnected', 'pty 连接异常');
    };
  }

  write(data: string): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(data);
  }

  resize(cols: number, rows: number): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ resize: { cols, rows } }));
  }

  onData(listener: (data: string) => void): () => void {
    this.dataListeners.add(listener);
    if (this.pendingData.length > 0) {
      const pending = this.pendingData.splice(0);
      for (const data of pending) listener(data);
    }
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (code: number) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  onStatus(listener: (status: PtyStatus, detail?: string) => void): () => void {
    this.statusListeners.add(listener);
    if (this.lastStatus) listener(this.lastStatus.status, this.lastStatus.detail);
    return () => this.statusListeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      /* already closed */
    }
  }

  private emitData(data: string): void {
    if (this.dataListeners.size === 0) {
      this.pendingData.push(data);
      if (this.pendingData.length > 2048) this.pendingData.splice(0, 1024);
      return;
    }
    for (const listener of this.dataListeners) listener(data);
  }

  private emitStatus(status: PtyStatus, detail?: string): void {
    this.lastStatus = { status, detail };
    for (const listener of this.statusListeners) listener(status, detail);
  }
}
