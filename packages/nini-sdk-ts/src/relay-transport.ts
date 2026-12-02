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
import { E2ESession, normalizePairingCode } from './e2e.js';
import { NiniApiError, rpcResultError } from './errors.js';
import { defaultWebSocket, globalLocation, type WebSocketCtor } from './platform.js';
import type { EventOptions, PtyHandle, PtyOptions, Transport } from './transport.js';
import type { EventEnvelope, ServerHelloData } from './types.js';
import { PROTOCOL_VERSION } from './types.js';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  isControlFrame,
  sha256Base64Url,
  utf8ByteLength,
  utf8ToBase64,
  utf8ToBytes,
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
    '配对码无效或已过期（10 位 Crockford，有效期 300s）：请回 service 侧执行 `nini pair` 重新取码',
  machine_offline:
    '机器离线：service 没有连上 relay（或刚断开），请确认 service 已启动并启用 relay',
  machine_replaced: '机器已被新的 service 连接替换，请重新配对',
  invalid_token: '重连令牌已失效（过期、机器重启或 key 轮换）：请用配对码重新配对',
  rate_limited: 'relay 限流（每分钟连接次数超限），请稍后再试',
  frame_too_big: '中继单帧超过 8 MiB 上限',
};

const FATAL_CODES = new Set([
  'invalid_code',
  'machine_offline',
  'machine_replaced',
  'invalid_token',
  'rate_limited',
]);

const CLOSE_MESSAGES: Record<number, string> = {
  4403: '机器离线（relay 4403）',
  4404: '配对码无效或已过期（relay 4404）',
  4409: '机器 key 已轮换，旧连接被顶替（relay 4409）',
  4411: '机器已离线（relay 4411）',
  4429: 'relay 限流（relay 4429）',
};

const FATAL_CLOSE_CODES = new Set([4403, 4404, 4429]);

/** Contract §17: a handshake not finished in 10s fails; no plaintext fallback. */
const E2E_TIMEOUT_MS = 10_000;

/** Where a relay WebSocket must point for a given base URL. */
export function relayClientUrl(relayUrl: string, code?: string, clientToken?: string): string {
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
  // Contract v1.3 §22: an auto-reconnecting client prefers the token the relay
  // minted on the first route; the pairing code is only used when there is none.
  const token = clientToken?.trim();
  if (token) {
    url.searchParams.set('ct', token);
    return url.toString();
  }
  if (!code) {
    throw new NiniApiError(400, 'invalid_code', '请填写配对码（service 侧执行 nini pair 获取）');
  }
  // Contract v1.3 §16: hash locally (canonical form), the relay never sees the code.
  url.searchParams.set('h', sha256Base64Url(normalizePairingCode(code)));
  return url.toString();
}

export interface RelayTransportOptions {
  relayUrl: string;
  /** Pairing code; required unless `clientToken` is given. */
  code?: string;
  /** Reconnect credential from a previous `route` (§22); preferred over `code`. */
  clientToken?: string;
  /** Last known seq; > 0 enables the post-route `resume` handshake. */
  lastSeq?: number;
  WebSocket?: WebSocketCtor;
  readyTimeoutMs?: number;
  rpcTimeoutMs?: number;
  maxReconnectDelayMs?: number;
  /**
   * `required` (default) seals the bridge per contract §17; `off` is only for
   * fixtures that speak plaintext. It is never selected automatically.
   */
  e2e?: 'required' | 'off';
  /** Handshake budget; contract says 10s. */
  e2eTimeoutMs?: number;
  /** Called with the `client_token` the relay issued on the first route. */
  onClientToken?: (token: string) => void;
  /** The token was rejected; the caller must drop it and re-pair (§22). */
  onInvalidToken?: () => void;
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

  private url: string;
  private readonly relayUrl: string;
  private readonly WebSocketImpl: WebSocketCtor | undefined;
  private readonly readyTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly e2eRequired: boolean;
  private readonly e2eTimeoutMs: number;
  private readonly onClientToken: ((token: string) => void) | undefined;
  private readonly onInvalidToken: (() => void) | undefined;
  /** Needed by the §17 KDF on every (re)connect; only the hash leaves the device. */
  private readonly code: string | undefined;
  /** §22: becomes the preferred credential after the first successful route. */
  private clientToken: string | null;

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
  /** §17 handshake state, one per connection. */
  private e2e: E2ESession | null = null;
  private e2eDone = false;
  private e2eTimer: ReturnType<typeof setTimeout> | null = null;
  /** Business frames that arrived before `e2e.ok` (plaintext ones are buffered). */
  private earlyFrames: Record<string, unknown>[] = [];
  private handshakeWaiters: Array<{
    resolve(): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private pending = new Map<string, PendingRpc>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: RelayTransportOptions) {
    this.relayUrl = options.relayUrl;
    this.url = relayClientUrl(options.relayUrl, options.code, options.clientToken);
    this.WebSocketImpl = options.WebSocket ?? defaultWebSocket();
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.e2eRequired = (options.e2e ?? 'required') !== 'off';
    this.e2eTimeoutMs = options.e2eTimeoutMs ?? E2E_TIMEOUT_MS;
    this.onClientToken = options.onClientToken;
    this.onInvalidToken = options.onInvalidToken;
    this.code = options.code;
    this.clientToken = options.clientToken?.trim() || null;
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
    if (this.bridgeReady()) {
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
    this.resetE2E(new NiniApiError(503, 'rpc_disconnected', '中继连接已关闭'));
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
    this.resetE2E(new NiniApiError(503, 'rpc_disconnected', '中继连接已断开'));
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
    this.resetE2E(new NiniApiError(503, 'e2e_failed', message));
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
    // §22: remember the reconnect credential and stop using the code next time.
    const token = typeof frame.client_token === 'string' ? frame.client_token : '';
    if (token && token !== this.clientToken) {
      // §22: every later reconnect uses `?ct=`, which does not consume the code.
      this.clientToken = token;
      this.url = relayClientUrl(this.relayUrl, this.code, token);
      this.onClientToken?.(token);
    }
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.startTimers();
    if (!this.e2eRequired) {
      this.options.onStatus?.('connected');
      // Prove the write path immediately and give the watchdog a baseline.
      this.sendBusiness({ type: 'ping' });
      this.sendResume(this.lastSeq);
      this.flushBuffer();
      return;
    }
    // §17: nothing goes out (not even `resume`/`ping`) until `e2e.ok`. The service
    // sends `e2e.hello` right after `open`; if that never arrives we fail loudly.
    this.options.onStatus?.(this.attempt === 0 ? 'connecting' : 'reconnecting', 'E2E 握手中…');
    this.armHandshakeTimeout();
  }

  private armHandshakeTimeout(): void {
    this.clearHandshakeTimeout();
    this.e2eTimer = setTimeout(() => {
      this.e2eTimer = null;
      this.fail(
        'E2E 握手超时：service 没有完成端到端加密握手（配对码不匹配或 service 过旧），请重新配对',
      );
    }, this.e2eTimeoutMs);
  }

  private clearHandshakeTimeout(): void {
    if (this.e2eTimer) clearTimeout(this.e2eTimer);
    this.e2eTimer = null;
  }

  private onFrame(frame: Record<string, unknown>): void {
    if (typeof frame.ch === 'string' && this.ch !== null && frame.ch !== this.ch) return;
    const payload = typeof frame.payload === 'string' ? frame.payload : '';
    if (!payload) return;
    let blob: Uint8Array;
    try {
      blob = base64ToBytes(payload);
    } catch {
      return; // not base64 => not something this protocol produced
    }
    if (this.e2eRequired) {
      this.onSealedFrame(blob);
      return;
    }
    this.onPlainFrame(blob);
  }

  private onPlainFrame(blob: Uint8Array): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytesToUtf8(blob));
    } catch {
      return; // a frame we cannot decode is dropped, never fatal
    }
    if (!parsed || typeof parsed !== 'object') return;
    this.onBusiness(parsed as Record<string, unknown>);
  }

  private onSealedFrame(blob: Uint8Array): void {
    const session = this.e2e;
    if (!this.e2eDone || session === null || !this.ch) {
      // Until `e2e.ok` the only legal frames are plaintext `e2e.*` control frames
      // (plus, defensively, business frames we hold until the key is live).
      this.onPreHandshakeFrame(blob);
      return;
    }
    let message: Record<string, unknown>;
    try {
      const text = session.openText(blob, this.ch);
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object') return;
      message = parsed as Record<string, unknown>;
    } catch (error) {
      // A service that gave up on this channel says so in plaintext (`t:error`);
      // surface that instead of a generic decrypt error, still fatally.
      if (blob[0] === 0x7b) {
        try {
          const frame = JSON.parse(bytesToUtf8(blob)) as Record<string, unknown>;
          if (frame?.t === 'error') {
            this.fail(`E2E 通道被服务端拒绝（${String(frame.code ?? 'e2e_failed')}）：请重新配对`);
            return;
          }
        } catch {
          /* not JSON — fall through to the decrypt error below */
        }
      }
      this.fail(
        error instanceof NiniApiError ? error.message : `E2E 解密失败：${(error as Error).message}`,
      );
      return;
    }
    this.onBusiness(message);
  }

  private onPreHandshakeFrame(blob: Uint8Array): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytesToUtf8(blob));
    } catch {
      parsed = null;
    }
    const frame = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const kind = typeof frame?.t === 'string' ? frame.t : '';
    if (kind === 'e2e.hello') {
      this.onHello(frame as Record<string, unknown>);
      return;
    }
    if (kind === 'e2e.ok') {
      this.onE2EOk(frame as Record<string, unknown>);
      return;
    }
    if (kind === 'error') {
      this.fail(
        `E2E 握手失败：${String(frame?.message ?? frame?.code ?? 'e2e_failed')}，请重新配对`,
      );
      return;
    }
    if (frame) {
      // A business frame before the handshake: hold it instead of dropping it
      // (the service never sends these, but ordering bugs must not lose data).
      if (this.earlyFrames.length >= 4000) this.earlyFrames.splice(0, 2000);
      this.earlyFrames.push(frame);
      return;
    }
    // Sealed bytes with no session: the relay is speaking a protocol we do not know.
    if (this.e2e === null) {
      this.fail('收到无法解密的帧：service 未开启 E2E 或握手顺序异常，请重新配对');
    }
  }

  private onHello(frame: Record<string, unknown>): void {
    if (this.e2e !== null) return; // duplicate hello — ignore
    if (!this.code) {
      this.fail('E2E 需要配对码才能解密：重连令牌无法替代配对码，请重新配对');
      return;
    }
    try {
      const session = new E2ESession(this.code);
      this.e2e = session;
      this.sendPlainFrame(session.init(frame));
      this.sendPlainFrame(session.ready());
    } catch (error) {
      this.fail(`E2E 握手失败：${(error as Error).message}`);
    }
  }

  private onE2EOk(frame: Record<string, unknown>): void {
    const session = this.e2e;
    if (session === null) return;
    try {
      session.verifyOk(frame);
    } catch (error) {
      this.fail((error as Error).message);
      return;
    }
    this.completeHandshake();
  }

  private completeHandshake(): void {
    this.e2eDone = true;
    this.clearHandshakeTimeout();
    const waiters = this.handshakeWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    this.options.onStatus?.('connected');
    const early = this.earlyFrames.splice(0);
    for (const frame of early) this.onBusiness(frame);
    // Prove the write path and give the watchdog a baseline, now sealed.
    this.sendBusiness({ type: 'ping' });
    this.sendResume(this.lastSeq);
    this.flushBuffer();
  }

  private resetE2E(reason: Error): void {
    this.clearHandshakeTimeout();
    this.e2e = null;
    this.e2eDone = false;
    this.earlyFrames = [];
    const waiters = this.handshakeWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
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
    if (code === 'invalid_token') this.onInvalidToken?.();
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
    if (this.bridgeReady()) return;
    if (this.routeActive()) {
      // Route is in, only the handshake is missing — waiting for another `route`
      // would stall until the timeout.
      await new Promise<void>((resolve, reject) => this.waitHandshake(resolve, reject));
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          if (this.e2eDone || !this.e2eRequired) resolve();
          else this.waitHandshake(resolve, reject);
        },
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

  private waitHandshake(resolve: () => void, reject: (error: Error) => void): void {
    if (this.e2eDone || !this.e2eRequired) {
      resolve();
      return;
    }
    if (this.fatal) {
      reject(new NiniApiError(503, 'relay_fatal', this.fatal));
      return;
    }
    const waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = this.handshakeWaiters.indexOf(waiter);
        if (index >= 0) this.handshakeWaiters.splice(index, 1);
        reject(
          new NiniApiError(
            504,
            'e2e_timeout',
            '中继已路由，但 E2E 握手未在 20s 内完成，请重新配对',
          ),
        );
      }, this.readyTimeoutMs),
    };
    this.handshakeWaiters.push(waiter);
  }

  private routeActive(): boolean {
    return this.ch !== null && this.socket !== null && this.socket.readyState === 1;
  }

  /** Routed *and* (when required) sealed — the only state that may carry traffic. */
  private bridgeReady(): boolean {
    if (!this.routeActive()) return false;
    return !this.e2eRequired || this.e2eDone;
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

  /** Handshake control frames only (`e2e.init` / `e2e.ready`), never encrypted. */
  private sendPlainFrame(payload: Record<string, unknown>): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || !this.ch) return false;
    try {
      socket.send(
        JSON.stringify({
          t: 'frame',
          ch: this.ch,
          payload: bytesToBase64(utf8ToBytes(JSON.stringify(payload))),
        }),
      );
    } catch {
      return false;
    }
    return true;
  }

  private sendBusiness(payload: Record<string, unknown>): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || !this.ch) return false;
    const text = JSON.stringify(payload);
    if (utf8ByteLength(text) > RPC_MAX_BODY_BYTES) return false;
    let encoded: string;
    if (this.e2eRequired) {
      const session = this.e2e;
      if (!session || !session.established) return false; // never plaintext (§17)
      try {
        encoded = bytesToBase64(session.seal(utf8ToBytes(text), this.ch));
      } catch {
        return false;
      }
    } else {
      encoded = utf8ToBase64(text);
    }
    try {
      socket.send(JSON.stringify({ t: 'frame', ch: this.ch, payload: encoded }));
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
