/**
 * Relay mode: the browser cannot reach `nini-service` (it sits behind NAT), so
 * it enters the relay with a 6-digit pairing code and everything — the event
 * stream *and* every REST call — rides one bridged WebSocket.
 *
 * Wire format (contract §6 + v1.2 §15, relay README):
 *   relay -> client  {"t":"route","machine":"mac-1","ch":"ch_000001"}
 *   relay -> client  {"t":"frame","ch":"ch_000001","payload":"<base64>"}
 *   client -> relay  {"t":"frame","ch":"ch_000001","payload":"<base64>"}
 *   relay -> client  {"t":"error","code":"invalid_code"} / {"t":"close","ch":...}
 *
 * Inside the base64 payload we speak the *service* protocol: events as-is, plus
 * `{"type":"rpc","id","method","path","body"}` answered by
 * `{"type":"rpc.result","id","status","body"}`. That makes REST calls on the
 * relay path indistinguishable, error-wise, from HTTP calls (`HttpError`).
 */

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
import {
  FILE_TOO_LARGE_HINT,
  HttpError,
  MAX_FILE_BYTES,
  MAX_RPC_FRAME_BYTES,
  decodeUtf8Base64,
  encodeUtf8Base64,
  messageForError,
  type ConnectionHandle,
  type PtyHandle,
  type RelayConfig,
  type StreamHandlers,
  type Transport,
} from './transport';
import type {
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

/** Relay drops a machine after 60s without inbound traffic; ping well inside that. */
const HEARTBEAT_MS = 25000;
/** No inbound frame at all for this long means the bridge is dead — reconnect. */
const WATCHDOG_MS = 65000;
const WATCHDOG_INTERVAL_MS = 5000;
const READY_TIMEOUT_MS = 20000;
const RPC_TIMEOUT_MS = 30000;
/**
 * The service starts a virtual WS session in "full replay from 0" mode when the
 * relay `open` arrives; a `resume` frame sent within 100ms switches it to
 * incremental replay (`> since`). We send it synchronously from the `route`
 * handler, so the round trip is a local hop, far inside the window.
 */
const RESUME_WINDOW_MS = 100;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];

const RELAY_ERROR_MESSAGES: Record<string, string> = {
  invalid_code:
    '配对码无效或已过期（6 位数字，有效期 300s）：请回 service 侧执行 `nini pair` 重新取码',
  machine_offline:
    '机器离线：service 没有连上 relay（或刚断开），请确认 service 已启动并启用 relay',
  machine_replaced: '机器已被新的 service 连接替换，请重新配对',
  rate_limited: 'relay 限流（每分钟连接次数超限），请稍后再试',
  frame_too_big: '中继单帧超过 1 MiB 上限',
};

const FATAL_CODES = new Set([
  'invalid_code',
  'machine_offline',
  'machine_replaced',
  'rate_limited',
]);

const CLOSE_MESSAGES: Record<number, string> = {
  4403: '机器离线（relay 4403）',
  4404: '配对码无效或已过期（relay 4404）',
  4411: '机器已离线（relay 4411）',
  4429: 'relay 限流（relay 4429）',
};

/** Where a relay WebSocket must point for a given base URL. */
export function relayClientUrl(relayUrl: string, code: string): string {
  const raw = relayUrl.trim();
  if (!raw) throw new HttpError(400, '请填写 relay 地址，例如 wss://relay.example.com');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${raw}`;
  const url = new URL(withScheme);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new HttpError(400, `relay 地址必须是 ws:// 或 wss://（收到 ${url.protocol}）`);
  }
  // Accept both `wss://host` and `wss://host/v1/client` (what people copy around).
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/v1\/client$/, '')}/v1/client`;
  url.search = '';
  url.hash = '';
  url.searchParams.set('code', code);
  return url.toString();
}

export interface RelayHooks {
  /** Fired on every `route` with the machine id the relay resolved. */
  onMachine?(machine: string): void;
  /** Unrecoverable: bad code, machine offline, rate limited. No reconnect happens. */
  onFatal?(message: string): void;
  /** Status text for the UI while connecting/reconnecting. */
  onNotice?(detail?: string): void;
}

interface ReadyWaiter {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

type RelayFrame = Record<string, unknown>;

export class RelayChannel {
  machine: string | null = null;

  private readonly url: string;
  private readonly hooks: RelayHooks;
  private socket: WebSocket | null = null;
  private ch: string | null = null;
  private closed = false;
  private fatal: string | null = null;
  private attempt = 0;
  private lastSeq = 0;
  private lastInboundAt = 0;
  private rpcSeq = 0;
  private handlers: StreamHandlers | null = null;
  /** The store attached a stream consumer (events are no longer buffered). */
  private streaming = false;
  /**
   * The 100ms `resume` convention is new; if a service answers
   * `error(unsupported, ...resume...)` we stop sending it and let the full
   * replay happen (seq-dedupe keeps that correct, just slower).
   */
  private resumeSupported = true;
  private lastResumeSentAt = 0;
  private buffered: NiniEvent[] = [];
  private readyWaiters: ReadyWaiter[] = [];
  private pending = new Map<string, PendingRpc>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(relayUrl: string, code: string, hooks: RelayHooks = {}) {
    this.url = relayClientUrl(relayUrl, code);
    this.hooks = hooks;
    this.connect();
  }

  /** Resolves once the relay routed us to a machine (`{"t":"route"}`). */
  async ready(): Promise<void> {
    if (this.fatal) throw new HttpError(503, this.fatal);
    if (this.closed) throw new HttpError(503, '中继连接已关闭');
    if (this.routeActive()) return;
    await new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.readyWaiters.indexOf(waiter);
          if (index >= 0) this.readyWaiters.splice(index, 1);
          reject(new HttpError(504, '连接中继超时（20s）：没有收到 relay 的 route 帧'));
        }, READY_TIMEOUT_MS),
      };
      this.readyWaiters.push(waiter);
    });
  }

  /**
   * Attach the event-stream consumer; `since` is replayed by the service.
   * If the channel is already routed we resume immediately, otherwise
   * `onRoute` does it (always inside the 100ms window).
   */
  attach(since: number, handlers: StreamHandlers): void {
    this.handlers = handlers;
    this.streaming = true;
    if (since > this.lastSeq) this.lastSeq = since;
    if (this.routeActive()) {
      handlers.onStatus('connected');
      this.flushBuffer();
      this.sendResume(this.lastSeq);
    }
    // Not routed yet: `onRoute` replays from `this.lastSeq` (which is >= since).
  }

  /** Detach without closing the socket (the store re-attaches after a resync). */
  detach(): void {
    this.handlers = null;
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    await this.ready();
    const id = `rpc_${Date.now().toString(36)}_${(this.rpcSeq += 1).toString(36)}`;
    const payload: Record<string, unknown> = { type: 'rpc', id, method, path };
    if (body !== undefined) payload.body = body;
    const encoded = new TextEncoder().encode(JSON.stringify(payload)).length;
    if (encoded > MAX_RPC_FRAME_BYTES) {
      throw new HttpError(
        413,
        `中继单帧上限 8 MiB（本次 ${(encoded / 1024 / 1024).toFixed(1)} MiB）`,
      );
    }
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HttpError(504, `中继 RPC 超时（${RPC_TIMEOUT_MS / 1000}s）：${method} ${path}`));
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      if (!this.sendBusiness(payload)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HttpError(503, '中继通道未就绪，请求没有发出'));
      }
    });
  }

  dispose(): void {
    this.closed = true;
    this.stopTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.rejectPending(new HttpError(503, '中继连接已关闭'));
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new HttpError(503, '中继连接已关闭'));
    }
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
    this.handlers = null;
  }

  // -- connection ----------------------------------------------------------

  private connect(): void {
    if (this.closed || this.fatal) return;
    this.hooks.onNotice?.(
      this.attempt === 0 ? '连接中继…' : `重连中继（第 ${this.attempt + 1} 次）…`,
    );
    if (this.attempt === 0) this.handlers?.onStatus('connecting');
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.scheduleReconnect(error instanceof Error ? error.message : '无法建立 relay WebSocket');
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.lastInboundAt = Date.now();
    });
    socket.addEventListener('message', (event: MessageEvent<unknown>) => this.onMessage(event));
    socket.addEventListener('close', (event: CloseEvent) => this.onClose(event));
    socket.addEventListener('error', () => {
      /* the close event follows and drives the reconnect */
    });
  }

  private scheduleReconnect(detail: string): void {
    if (this.closed || this.fatal) return;
    this.handlers?.onStatus('reconnecting', detail);
    this.hooks.onNotice?.(detail);
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private onClose(event: CloseEvent): void {
    this.socket = null;
    this.ch = null;
    this.stopTimers();
    this.rejectPending(new HttpError(503, '中继连接已断开'));
    if (this.closed) return; // fatal already reported, or disposed on purpose
    const mapped = CLOSE_MESSAGES[event.code];
    if (event.code === 4403 || event.code === 4404 || event.code === 4429) {
      this.fail(mapped);
      return;
    }
    const reason = event.reason ? ` ${event.reason}` : '';
    this.scheduleReconnect(
      mapped ? `${mapped}，正在重连…` : `中继断开（${event.code}${reason}），正在重连…`,
    );
  }

  private fail(message: string): void {
    if (this.fatal) return;
    this.fatal = message;
    this.closed = true;
    this.stopTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.rejectPending(new HttpError(503, message));
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new HttpError(503, message));
    }
    this.handlers?.onStatus('error', message);
    this.hooks.onFatal?.(message);
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
  }

  // -- relay control frames ------------------------------------------------

  private onMessage(event: MessageEvent<unknown>): void {
    if (typeof event.data !== 'string') return;
    let frame: RelayFrame;
    try {
      frame = JSON.parse(event.data) as RelayFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    this.lastInboundAt = Date.now();
    switch (frame.t) {
      case 'route':
        this.onRoute(frame);
        return;
      case 'frame':
        this.onFrame(frame);
        return;
      case 'close':
        this.onChannelClosed();
        return;
      case 'error':
        this.onErrorFrame(frame);
        return;
      case 'ping':
        this.sendRaw({ t: 'pong' });
        return;
      default:
        // `ready`/`open` belong to the machine side; unknown types are additive.
        return;
    }
  }

  private onRoute(frame: RelayFrame): void {
    this.ch = typeof frame.ch === 'string' ? frame.ch : null;
    const machine = typeof frame.machine === 'string' ? frame.machine : '';
    if (machine) {
      this.machine = machine;
      this.hooks.onMachine?.(machine);
    }
    this.attempt = 0;
    this.lastInboundAt = Date.now();
    this.hooks.onNotice?.(undefined);
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.handlers?.onStatus('connected');
    this.startTimers();
    // Prove the write path immediately and give the watchdog a baseline.
    this.sendBusiness({ type: 'ping' });
    // Requirement: resume within 100ms of `open`, and never on a fresh connect
    // (lastSeq === 0 means there is no local history to skip).
    this.sendResume(this.lastSeq);
    this.flushBuffer();
  }

  private onFrame(frame: RelayFrame): void {
    if (typeof frame.ch === 'string' && this.ch !== null && frame.ch !== this.ch) return;
    const payload = typeof frame.payload === 'string' ? frame.payload : '';
    if (!payload) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8Base64(payload));
    } catch {
      return; // a frame we cannot decode is dropped, never fatal
    }
    if (!parsed || typeof parsed !== 'object') return;
    this.onBusiness(parsed as RelayFrame);
  }

  private onBusiness(message: RelayFrame): void {
    const type = typeof message.type === 'string' ? message.type : '';
    if (type === 'rpc.result') {
      this.resolveRpc(message);
      return;
    }
    if (type === 'pong') return;
    if (type === 'ping') {
      this.sendBusiness({ type: 'pong' });
      return;
    }
    if (type === 'error') {
      const data = message.data && typeof message.data === 'object' ? rec(message.data) : {};
      const code = typeof data.code === 'string' ? data.code : '';
      // A service that predates the `resume` convention answers
      // `error(unsupported, ...resume...)`; drop the noise and fall back to the
      // default full replay (seq-dedupe keeps that correct).
      if (code === 'unsupported' && /resume/i.test(String(data.message ?? ''))) {
        this.resumeSupported = false;
        return;
      }
    }
    const seq = typeof message.seq === 'number' ? message.seq : undefined;
    if (seq !== undefined && seq > this.lastSeq) this.lastSeq = seq;
    if (!this.handlers) {
      // Events may arrive between `route` and the store's `openStream` (bootstrap
      // does a few RPCs first). Keep them; seq-dedupe makes the flush harmless.
      if (this.buffered.length >= 4000) this.buffered.splice(0, 2000);
      this.buffered.push(message as unknown as NiniEvent);
      return;
    }
    this.handlers.onEvent(message as unknown as NiniEvent);
  }

  private resolveRpc(message: RelayFrame): void {
    const id = typeof message.id === 'string' ? message.id : '';
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const status = typeof message.status === 'number' ? message.status : 200;
    if (status >= 200 && status < 300) {
      entry.resolve(message.body);
      return;
    }
    entry.reject(new HttpError(status, messageForError(status, message.body), message.body));
  }

  private onChannelClosed(): void {
    this.rejectPending(new HttpError(503, '中继通道已被对端关闭'));
    this.ch = null;
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
  }

  private onErrorFrame(frame: RelayFrame): void {
    const code = typeof frame.code === 'string' ? frame.code : '';
    const detail = typeof frame.message === 'string' ? frame.message : '';
    if (FATAL_CODES.has(code)) {
      this.fail(RELAY_ERROR_MESSAGES[code] ?? `中继错误 ${code}${detail ? `：${detail}` : ''}`);
      return;
    }
    if (code === 'bad_channel') {
      this.handlers?.onStatus('reconnecting', '中继通道失效，正在重连…');
      try {
        this.socket?.close();
      } catch {
        /* ignore */
      }
      return;
    }
    this.hooks.onNotice?.(`中继错误 ${code}${detail ? `：${detail}` : ''}`);
  }

  // -- plumbing ------------------------------------------------------------

  private routeActive(): boolean {
    return this.ch !== null && this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  private sendRaw(frame: RelayFrame): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      /* the close handler will resync */
    }
  }

  private sendBusiness(payload: RelayFrame): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.ch) return false;
    const text = JSON.stringify(payload);
    if (text.length > MAX_RPC_FRAME_BYTES) return false;
    try {
      socket.send(JSON.stringify({ t: 'frame', ch: this.ch, payload: encodeUtf8Base64(text) }));
    } catch {
      return false;
    }
    return true;
  }

  /**
   * Contract: service replays everything from 0 after `open` unless it receives
   * `{"type":"resume","since":N}` within 100ms. Sending it on a fresh connect
   * (N = 0) would be pointless, so we only send when we have local history.
   */
  private sendResume(since: number): void {
    if (!this.streaming || !this.resumeSupported) return;
    if (since <= 0) return;
    // Also dedupes a route-time resume from an attach-time one in the same tick.
    if (Date.now() - this.lastResumeSentAt < RESUME_WINDOW_MS) return;
    this.lastResumeSentAt = Date.now();
    this.sendBusiness({ type: 'resume', since });
  }

  private flushBuffer(): void {
    if (!this.handlers || this.buffered.length === 0) return;
    const events = this.buffered.splice(0);
    for (const event of events) this.handlers.onEvent(event);
  }

  private rejectPending(error: Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private startTimers(): void {
    this.stopTimers();
    this.heartbeatTimer = setInterval(() => {
      if (this.routeActive()) this.sendBusiness({ type: 'ping' });
    }, HEARTBEAT_MS);
    this.watchdogTimer = setInterval(() => {
      if (!this.ch || this.closed) return;
      if (Date.now() - this.lastInboundAt <= WATCHDOG_MS) return;
      this.handlers?.onStatus('reconnecting', '中继心跳超时（65s 无入站帧），正在重连…');
      try {
        this.socket?.close(4000, 'heartbeat_timeout');
      } catch {
        /* ignore */
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }
}

export class RelayTransport implements Transport {
  readonly kind = 'relay' as const;
  readonly channel: RelayChannel;

  constructor(config: RelayConfig, hooks: RelayHooks = {}) {
    this.channel = new RelayChannel(config.relayUrl, config.code, hooks);
  }

  /**
   * `/health` sits outside `/api/`, and relay RPC only carries `/api/*` (§15),
   * so liveness is derived from `/api/info` — a dead bridge rejects like HTTP.
   */
  async health(): Promise<Health> {
    const raw = await this.channel.request<unknown>('GET', '/api/info');
    const record = rec(raw);
    return {
      ok: true,
      name: typeof record.name === 'string' ? record.name : 'nini',
      version: typeof record.version === 'string' ? record.version : '0.0.0',
    };
  }

  async info(): Promise<ServerInfo> {
    return parseServerInfo(await this.channel.request<unknown>('GET', '/api/info'));
  }

  async listSessions(): Promise<Session[]> {
    return parseSessionList(await this.channel.request<unknown>('GET', '/api/sessions?limit=50'));
  }

  async createSession(input?: { title?: string; cwd?: string; model?: string }): Promise<Session> {
    const raw = await this.channel.request<unknown>('POST', '/api/sessions', input ?? {});
    const session = parseSession(raw) ?? parseSession(rec(raw).session);
    if (!session) throw new HttpError(500, 'service 返回了无法解析的会话');
    return session;
  }

  async snapshot(id: string): Promise<SessionSnapshot> {
    const raw = await this.channel.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/snapshot`,
    );
    const snapshot = parseSnapshot(raw);
    if (!snapshot) throw new HttpError(500, 'service 返回了无法解析的快照');
    return snapshot;
  }

  async deleteSession(id: string): Promise<void> {
    await this.channel.request<unknown>('DELETE', `/api/sessions/${encodeURIComponent(id)}`);
  }

  async listMessages(id: string): Promise<{ messages: Message[]; parts: Part[] }> {
    const raw = await this.channel.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/messages?limit=200`,
    );
    return parseMessagesResponse(raw);
  }

  async prompt(id: string, text: string): Promise<{ message_id: string }> {
    const raw = await this.channel.request<unknown>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/prompt`,
      { text },
    );
    const record = rec(raw);
    return { message_id: typeof record.message_id === 'string' ? record.message_id : '' };
  }

  async abort(id: string): Promise<void> {
    await this.channel.request<unknown>('POST', `/api/sessions/${encodeURIComponent(id)}/abort`);
  }

  async resolvePermission(id: string, decision: Decision): Promise<void> {
    await this.channel.request<unknown>('POST', `/api/permissions/${encodeURIComponent(id)}`, {
      decision,
      // Contract §2: `by` records *which* client approved. The console is `web`.
      by: 'web',
    });
  }

  async fileTree(path: string, depth: number): Promise<FileNode[]> {
    const query = new URLSearchParams({ path, depth: String(depth) });
    return parseTree(
      await this.channel.request<unknown>('GET', `/api/files/tree?${query.toString()}`),
    );
  }

  async fileContent(path: string): Promise<FileContent> {
    const query = new URLSearchParams({ path });
    const file = parseFileContent(
      await this.channel.request<unknown>('GET', `/api/files/content?${query.toString()}`),
    );
    // Relay frames are back to 8 MiB, but a multi-MiB text pane is useless and
    // eats the whole frame; refuse it here and let FilePanel show the hint.
    const bytes = new TextEncoder().encode(file.content).length;
    if (bytes > MAX_FILE_BYTES) {
      throw new HttpError(
        413,
        `${FILE_TOO_LARGE_HINT}（${(bytes / 1024 / 1024).toFixed(1)} MiB > 2 MiB 上限）`,
      );
    }
    return file;
  }

  async saveFile(path: string, content: string, expectedHash?: string): Promise<{ hash: string }> {
    const raw = await this.channel.request<unknown>('PUT', '/api/files/content', {
      path,
      content,
      ...(expectedHash ? { expected_hash: expectedHash } : {}),
    });
    const record = rec(raw);
    return { hash: typeof record.hash === 'string' ? record.hash : '' };
  }

  async fileDiff(path: string): Promise<string> {
    const query = new URLSearchParams({ path });
    return parseDiff(
      await this.channel.request<unknown>('GET', `/api/files/diff?${query.toString()}`),
    );
  }

  async createPty(): Promise<{ pty_id: string }> {
    throw new HttpError(501, '中继模式不支持终端：PTY 走独立 WebSocket，请用直连模式');
  }

  openPty(): PtyHandle {
    throw new HttpError(501, '中继模式不支持终端：PTY 走独立 WebSocket，请用直连模式');
  }

  openStream(since: number, handlers: StreamHandlers): ConnectionHandle {
    this.channel.attach(since, handlers);
    return { close: () => this.channel.detach() };
  }

  dispose(): void {
    this.channel.dispose();
  }
}
