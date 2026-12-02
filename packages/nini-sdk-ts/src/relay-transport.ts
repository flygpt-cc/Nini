/**
 * Relay mode: the browser/phone cannot reach the service (NAT), so it enters a
 * pairing code and **both** the event stream and every REST call ride one
 * bridged WebSocket (contract §6, v1.2 §14/§15).
 *
 * Wire format:
 *   relay -> client  {"t":"route","machine":"mac-1","ch":"ch_000001"}
 *   relay -> client  {"t":"frame","ch":"ch_000001","payload":"<base64>"}
 *   client -> relay  {"t":"frame","ch":"ch_000001","payload":"<base64>"}
 *   relay -> client  {"t":"error","code":"invalid_code"} / {"t":"close","ch":…}
 *
 * Inside the base64 payload we speak the *service* protocol: events as-is plus
 * `{"type":"rpc","id","method","path","body"}` answered by
 * `{"type":"rpc.result","id","status","body"}`.
 */

import { AsyncQueue } from './async-queue.js';
import { NiniApiError, rpcResultError } from './errors.js';
import { defaultWebSocket, globalLocation, type WebSocketCtor } from './platform.js';
import type { EventOptions, PtyHandle, PtyOptions, Transport } from './transport.js';
import type { EventEnvelope, ServerHelloData } from './types.js';
import { PROTOCOL_VERSION } from './types.js';
import {
  base64ToUtf8,
  isControlFrame,
  sha256Base64Url,
  utf8ByteLength,
  utf8ToBase64,
} from './util.js';

/** Relay drops a machine after 60s without inbound traffic; ping well inside that. */
const HEARTBEAT_MS = 25_000;
/** No inbound frame at all for this long means the bridge is dead — reconnect. */
const WATCHDOG_MS = 65_000;
const WATCHDOG_INTERVAL_MS = 5_000;
const READY_TIMEOUT_MS = 20_000;
/** Contract v1.2 §15: 30s without a reply = timeout. */
export const RPC_TIMEOUT_MS = 30_000;
/** Contract v1.2 §15: body cap. */
export const RPC_MAX_BODY_BYTES = 8 * 1024 * 1024;
/**
 * The service starts a virtual WS session in "full replay from 0" mode when the
 * relay `open` arrives; a `resume` frame sent within 100ms switches it to
 * incremental replay (`> since`).
 */
const RESUME_WINDOW_MS = 100;

const RELAY_ERROR_MESSAGES: Record<string, string> = {
  invalid_code:
    '配对码无效或已过期（6 位数字，有效期 300s）：请回 service 侧执行 `nini pair` 重新取码',
  machine_offline:
    '机器离线：service 没有连上 relay（或刚断开），请确认 service 已启动并启用 relay',
  machine_replaced: '机器已被新的 service 连接替换，请重新配对',
  rate_limited: 'relay 限流（每分钟连接次数超限），请稍后再试',
  frame_too_big: '中继单帧超过 8 MiB 上限',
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

const FATAL_CLOSE_CODES = new Set([4403, 4404, 4429]);

/** Where a relay WebSocket must point for a given base URL. */
export function relayClientUrl(relayUrl: string, code: string): string {
  const raw = relayUrl.trim();
  if (!raw)
    throw new NiniApiError(
      400,
      'invalid_relay_url',
      '请填写 relay 地址，例如 wss://relay.example.com',
    );
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `${globalLocation()?.protocol === 'https:' ? 'wss' : 'ws'}://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new NiniApiError(400, 'invalid_relay_url', `无法解析 relay 地址：${raw}`);
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new NiniApiError(
      400,
      'invalid_relay_url',
      `relay 地址必须是 ws:// 或 wss://（收到 ${url.protocol}）`,
    );
  }
  // Accept both `wss://host` and `wss://host/v1/client` (what people copy around).
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/v1\/client$/, '')}/v1/client`;
  url.search = '';
  url.hash = '';
  // Contract v1.3 §16: hash locally, the relay never sees the plaintext code.
  const canonical = code.trim().replace(/-/g, '').toUpperCase();
  url.searchParams.set('h', sha256Base64Url(canonical));
  return url.toString();
}

export interface RelayTransportOptions {
  relayUrl: string;
  code: string;
  /** Last known seq; > 0 enables the post-route `resume` handshake. */
  lastSeq?: number;
  WebSocket?: WebSocketCtor;
  readyTimeoutMs?: number;
  rpcTimeoutMs?: number;
  maxReconnectDelayMs?: number;
}

interface PendingRpc {
  method: string;
  path: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class RelayTransport implements Transport {
  readonly kind = 'relay' as const;
  machine: string | null = null;

  private readonly url: string;
  private readonly WebSocketImpl: WebSocketCtor | undefined;
  private readonly readyTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly maxReconnectDelayMs: number;

  private socket: WebSocket | null = null;
  private ch: string | null = null;
  private closed = false;
  private fatal: string | null = null;
  private attempt = 0;
  private lastSeq: number;
  private lastInboundAt = 0;
  private rpcSeq = 0;
  private options: EventOptions = {};
  private streaming = false;
  private queue: AsyncQueue<EventEnvelope> | null = null;
  private buffered: EventEnvelope[] = [];
  /**
   * The 100ms `resume` convention is new; if a service answers
   * `error(unsupported, ...resume...)` we stop sending it and let the full
   * replay happen (seq-dedupe keeps that correct, just slower).
   */
  private resumeSupported = true;
  private lastResumeSentAt = 0;
  private readyWaiters: Array<{
    resolve(): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private pending = new Map<string, PendingRpc>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RelayTransportOptions) {
    this.url = relayClientUrl(options.relayUrl, options.code);
    this.WebSocketImpl = options.WebSocket ?? defaultWebSocket();
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.lastSeq = Math.max(0, Math.trunc(options.lastSeq ?? 0));
    this.connect();
  }

  /* -------------------------------- RPC (§15) ------------------------------- */

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!path.startsWith('/api/')) {
      throw new NiniApiError(
        400,
        'bad_rpc_path',
        `RPC 只接受 /api/ 路径（收到 ${method} ${path}）`,
      );
    }
    if (path === '/api/pty' || path.startsWith('/api/pty/') || path.startsWith('/api/pty?')) {
      throw new NiniApiError(
        400,
        'pty_over_rpc',
        'PTY 通道不能走 RPC（契约 v1.2 §15 禁止 /api/pty）',
      );
    }
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const size = payload === undefined ? 0 : utf8ByteLength(payload);
    if (size > RPC_MAX_BODY_BYTES) {
      throw new NiniApiError(
        413,
        'payload_too_large',
        `请求体 ${Math.round(size / 1024)} KiB 超过 RPC 上限 ${RPC_MAX_BODY_BYTES / 1024 / 1024} MiB`,
      );
    }

    await this.ready();
    const id = `rpc_${Date.now().toString(36)}_${(this.rpcSeq += 1).toString(36)}`;
    const frame: Record<string, unknown> = { type: 'rpc', id, method, path };
    if (body !== undefined) frame.body = body;

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new NiniApiError(
            504,
            'rpc_timeout',
            `${method} ${path} RPC 超时（${Math.round(this.rpcTimeoutMs / 1000)}s 无响应），可重试`,
          ),
        );
      }, this.rpcTimeoutMs);
      this.pending.set(id, {
        method,
        path,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      if (!this.sendBusiness(frame)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new NiniApiError(
            503,
            'rpc_offline',
            `${method} ${path} 未发送：relay 通道未就绪（等待路由或正在重连），请稍后重试`,
          ),
        );
      }
    });
  }

  /* ------------------------------- events (§4) ------------------------------ */

  events(since = 0, options: EventOptions = {}): AsyncIterable<EventEnvelope> {
    if (since > this.lastSeq) this.lastSeq = since;
    this.options = options;
    this.streaming = true;
    const queue = new AsyncQueue<EventEnvelope>();
    this.queue = queue;
    const onAbort = (): void => {
      if (this.queue !== queue) return;
      this.streaming = false;
      this.queue = null;
      this.buffered = [];
      queue.finish();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    if (this.fatal) {
      options.onStatus?.('error', this.fatal);
      options.onFatal?.(this.fatal);
      queue.finish();
      return queue;
    }
    if (this.machine) options.onMachine?.(this.machine);
    if (this.routeActive()) {
      options.onStatus?.('connected');
      this.flushBuffer();
      this.sendResume(this.lastSeq);
    }
    return queue;
  }

  /* -------------------------------- PTY (§18) ------------------------------- */

  async openPty(_options: PtyOptions): Promise<PtyHandle> {
    // Contract v1.3 §18 defines pty.open on the bridged WS; that lands in N13.
    throw new NiniApiError(
      501,
      'pty_unsupported',
      '中继模式不支持终端：PTY 走独立 WebSocket，请用直连模式',
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopTimers();
    this.clearReconnect();
    this.rejectPending(new NiniApiError(503, 'rpc_disconnected', '中继连接已关闭'));
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new NiniApiError(503, 'rpc_disconnected', '中继连接已关闭'));
    }
    this.options.onStatus?.('disconnected');
    this.queue?.finish();
    this.queue = null;
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
  }

  /* ------------------------------- connection ------------------------------- */

  private connect(): void {
    if (this.closed || this.fatal) return;
    if (!this.WebSocketImpl) {
      this.fail('当前运行时不支持 WebSocket，无法连接中继');
      return;
    }
    this.options.onStatus?.(
      this.attempt === 0 ? 'connecting' : 'reconnecting',
      this.attempt === 0 ? undefined : `重连中继（第 ${this.attempt + 1} 次）…`,
    );
    let socket: WebSocket;
    try {
      socket = new this.WebSocketImpl(this.url);
    } catch (error) {
      this.scheduleReconnect(error instanceof Error ? error.message : '无法建立 relay WebSocket');
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.lastInboundAt = Date.now();
    };
    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      this.onMessage(event);
    };
    socket.onclose = (event: CloseEvent) => {
      if (this.socket !== socket) return;
      this.onClose(event);
    };
    socket.onerror = () => {
      /* the close event follows and drives the reconnect */
    };
  }

  private scheduleReconnect(detail: string): void {
    if (this.closed || this.fatal) return;
    this.options.onStatus?.('reconnecting', detail);
    const delay = Math.min(1000 * 2 ** Math.min(this.attempt, 5), this.maxReconnectDelayMs);
    this.attempt += 1;
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private onClose(event: CloseEvent): void {
    this.socket = null;
    this.ch = null;
    this.stopTimers();
    this.rejectPending(new NiniApiError(503, 'rpc_disconnected', '中继连接已断开'));
    if (this.closed) return;
    const mapped = CLOSE_MESSAGES[event.code];
    if (FATAL_CLOSE_CODES.has(event.code)) {
      this.fail(mapped ?? `中继断开（${event.code}）`);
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
    this.clearReconnect();
    this.rejectPending(new NiniApiError(503, 'relay_fatal', message));
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new NiniApiError(503, 'relay_fatal', message));
    }
    this.options.onStatus?.('error', message);
    this.options.onFatal?.(message);
    this.queue?.finish();
    this.queue = null;
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
    this.socket = null;
  }

  /* ---------------------------- relay control frames ------------------------ */

  private onMessage(event: MessageEvent): void {
    if (typeof event.data !== 'string') return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(event.data) as Record<string, unknown>;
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
        return;
    }
  }

  private onRoute(frame: Record<string, unknown>): void {
    this.ch = typeof frame.ch === 'string' ? frame.ch : null;
    const machine = typeof frame.machine === 'string' ? frame.machine : '';
    if (machine) {
      this.machine = machine;
      this.options.onMachine?.(machine);
    }
    this.attempt = 0;
    this.lastInboundAt = Date.now();
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.options.onStatus?.('connected');
    this.startTimers();
    // Prove the write path immediately and give the watchdog a baseline.
    this.sendBusiness({ type: 'ping' });
    // Requirement: resume within 100ms of `open`, never on a fresh connect
    // (lastSeq === 0 means there is no local history to skip).
    this.sendResume(this.lastSeq);
    this.flushBuffer();
  }

  private onFrame(frame: Record<string, unknown>): void {
    if (typeof frame.ch === 'string' && this.ch !== null && frame.ch !== this.ch) return;
    const payload = typeof frame.payload === 'string' ? frame.payload : '';
    if (!payload) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(base64ToUtf8(payload)) as unknown;
    } catch {
      return; // a frame we cannot decode is dropped, never fatal
    }
    if (!parsed || typeof parsed !== 'object') return;
    this.onBusiness(parsed as Record<string, unknown>);
  }

  private onBusiness(message: Record<string, unknown>): void {
    const type = typeof message.type === 'string' ? message.type : '';
    if (type === 'rpc.result') {
      this.resolveRpc(message);
      return;
    }
    if (isControlFrame(message)) {
      if (type === 'ping') this.sendBusiness({ type: 'pong' });
      return;
    }
    if (type === 'error') {
      const data =
        message.data && typeof message.data === 'object'
          ? (message.data as Record<string, unknown>)
          : {};
      const code = typeof data.code === 'string' ? data.code : '';
      // A service that predates `resume` answers `error(unsupported, ...resume...)`.
      if (code === 'unsupported' && /resume/i.test(String(data.message ?? ''))) {
        this.resumeSupported = false;
        return;
      }
    }
    const seq = typeof message.seq === 'number' ? message.seq : undefined;
    if (seq !== undefined && seq > this.lastSeq) this.lastSeq = seq;
    const envelope = message as unknown as EventEnvelope;
    if (type === 'server.hello') {
      const hello = message.data as unknown as ServerHelloData;
      if (typeof hello.protocol === 'number' && hello.protocol > PROTOCOL_VERSION) {
        this.options.onError?.(
          new NiniApiError(
            0,
            'upgrade_required',
            `Service speaks protocol v${hello.protocol}, this SDK speaks v${PROTOCOL_VERSION}. Upgrade the client.`,
          ),
        );
      }
      this.options.onHello?.(hello);
    }
    if (!this.streaming || !this.queue) {
      // Events may arrive between `route` and the consumer's `events()` call
      // (bootstrap does a few RPCs first). Keep them; seq-dedupe makes it safe.
      if (this.buffered.length >= 4000) this.buffered.splice(0, 2000);
      this.buffered.push(envelope);
      return;
    }
    this.queue.push(envelope);
  }

  private resolveRpc(message: Record<string, unknown>): void {
    const id = typeof message.id === 'string' ? message.id : '';
    const entry = this.pending.get(id);
    if (!entry) return; // late reply after timeout — drop it
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const status = typeof message.status === 'number' ? message.status : 200;
    if (status >= 200 && status < 300) {
      entry.resolve(message.body);
      return;
    }
    entry.reject(rpcResultError(entry.method, entry.path, status, message.body));
  }

  private onChannelClosed(): void {
    this.rejectPending(new NiniApiError(503, 'rpc_disconnected', '中继通道已被对端关闭'));
    this.ch = null;
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
  }

  private onErrorFrame(frame: Record<string, unknown>): void {
    const code = typeof frame.code === 'string' ? frame.code : '';
    const detail = typeof frame.message === 'string' ? frame.message : '';
    if (FATAL_CODES.has(code)) {
      this.fail(RELAY_ERROR_MESSAGES[code] ?? `中继错误 ${code}${detail ? `：${detail}` : ''}`);
      return;
    }
    if (code === 'bad_channel') {
      this.options.onStatus?.('reconnecting', '中继通道失效，正在重连…');
      try {
        this.socket?.close();
      } catch {
        /* ignore */
      }
      return;
    }
    this.options.onError?.(
      new NiniApiError(0, code || 'relay_error', `中继错误 ${code}${detail ? `：${detail}` : ''}`),
    );
  }

  /* -------------------------------- plumbing -------------------------------- */

  private async ready(): Promise<void> {
    if (this.fatal) throw new NiniApiError(503, 'relay_fatal', this.fatal);
    if (this.closed) throw new NiniApiError(503, 'relay_closed', '中继连接已关闭');
    if (this.routeActive()) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.readyWaiters.indexOf(waiter);
          if (index >= 0) this.readyWaiters.splice(index, 1);
          reject(
            new NiniApiError(
              504,
              'relay_timeout',
              '连接中继超时（20s）：没有收到 relay 的 route 帧',
            ),
          );
        }, this.readyTimeoutMs),
      };
      this.readyWaiters.push(waiter);
    });
  }

  private routeActive(): boolean {
    return this.ch !== null && this.socket !== null && this.socket.readyState === 1;
  }

  private sendRaw(frame: Record<string, unknown>): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(frame));
    } catch {
      /* the close handler will resync */
    }
  }

  private sendBusiness(payload: Record<string, unknown>): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || !this.ch) return false;
    const text = JSON.stringify(payload);
    if (utf8ByteLength(text) > RPC_MAX_BODY_BYTES) return false;
    try {
      socket.send(JSON.stringify({ t: 'frame', ch: this.ch, payload: utf8ToBase64(text) }));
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
    if (!this.resumeSupported) return;
    if (since <= 0) return;
    // Also dedupes a route-time resume from an attach-time one in the same tick.
    if (Date.now() - this.lastResumeSentAt < RESUME_WINDOW_MS) return;
    this.lastResumeSentAt = Date.now();
    this.sendBusiness({ type: 'resume', since });
  }

  private flushBuffer(): void {
    if (!this.streaming || !this.queue || this.buffered.length === 0) return;
    const events = this.buffered.splice(0);
    for (const event of events) this.queue.push(event);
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
      this.options.onStatus?.('reconnecting', '中继心跳超时（65s 无入站帧），正在重连…');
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

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}
