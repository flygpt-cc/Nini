/**
 * Nini WebSocket client.
 *
 * Direct mode:   ws(s)://<service>/ws?since=<seq>&token=<token>
 * Relay mode:    ws(s)://<relay>/v1/client?code=<pairing code>
 *                relay answers `{"t":"route","machine":"..."}` and then bridges
 *                `{"t":"frame","ch":"...","payload":"<base64 service frame>"}`.
 *
 * Both modes replay from the last applied `seq` (`since`), so a dropped
 * connection never silently loses events. Reconnect uses 1/2/4/8/16/30s
 * exponential backoff (contract §6).
 *
 * v1.2 relay write channel (§15): the relay hands out a channel id in
 * `{"t":"route","ch":"..."}`. `sendServiceFrame()` wraps a service-level frame
 * as `{"t":"frame","ch":...,"payload":"<base64>"}`, and inbound base64 frames
 * that are not event envelopes (`rpc.result`) are handed to `onServiceFrame`
 * instead of the reducer.
 *
 * Relay replay handshake: the service's virtual session replays from `since=0`
 * unless the client speaks up within 100 ms of the channel opening, so right
 * after `route` we send `{"type":"resume","since":<lastSeq>}` when we already
 * have a cursor. A first connection (no local cursor) sends nothing and takes
 * the full replay.
 */

import { base64ToUtf8, utf8ToBase64 } from './base64';
import { PROTOCOL_VERSION } from './types';
import type { EventEnvelope } from './types';

export type ConnectionPhase =
  'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline' | 'error';

export type WsEndpoint =
  | { mode: 'direct'; baseUrl: string; token: string }
  | { mode: 'relay'; relayUrl: string; code: string };

export interface SocketHandlers {
  /** Last applied seq; sent as `?since=` on every (re)connect. */
  getSince(): number;
  onEvent(event: EventEnvelope): void;
  onPhase(phase: ConnectionPhase, detail: string): void;
  /**
   * Relay only: a service frame that is not an event envelope (today:
   * `rpc.result`). Must not be fed to the reducer — it has no `seq`.
   */
  onServiceFrame?(frame: Record<string, unknown>): void;
  /**
   * The link (or the relay channel) went away: in-flight RPCs must be rejected
   * rather than waiting for a 30 s timeout.
   */
  onLinkLost?(detail: string): void;
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const CONNECT_TIMEOUT_MS = 12000;
const PING_INTERVAL_MS = 20000;
const IDLE_TIMEOUT_MS = 70000;
const TICK_MS = 5000;

export function toWsUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/^http/i, 'ws');
  return `ws://${trimmed}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Returns a contract-shaped envelope, or null for control frames / junk. */
export function parseEnvelope(raw: unknown): EventEnvelope | null {
  if (typeof raw === 'string') {
    try {
      return parseEnvelope(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }
  if (!isRecord(raw)) return null;
  const type = raw.type;
  if (typeof type !== 'string') return null;
  const seq = typeof raw.seq === 'number' ? raw.seq : 0;
  const data = isRecord(raw.data) ? raw.data : {};
  return {
    v: typeof raw.v === 'number' ? raw.v : PROTOCOL_VERSION,
    seq,
    ts: typeof raw.ts === 'string' ? raw.ts : '',
    type,
    session: typeof raw.session === 'string' ? raw.session : null,
    data,
  };
}

export function buildSocketUrl(endpoint: WsEndpoint, since: number): string {
  const query = `since=${Math.max(0, Math.floor(since))}`;
  if (endpoint.mode === 'direct') {
    const base = toWsUrl(endpoint.baseUrl);
    const token = endpoint.token ? `&token=${encodeURIComponent(endpoint.token)}` : '';
    if (/\/ws$/i.test(base)) {
      return `${base}?${query}${token}`;
    }
    return `${base}/ws?${query}${token}`;
  }
  const base = toWsUrl(endpoint.relayUrl);
  const code = encodeURIComponent(endpoint.code.trim());
  if (/\/v1\/client$/i.test(base)) {
    return `${base}?code=${code}`;
  }
  return `${base}/v1/client?code=${code}`;
}

export class NiniSocket {
  private readonly endpoint: WsEndpoint;
  private readonly handlers: SocketHandlers;
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivity = 0;
  private lastPing = 0;
  private phase: ConnectionPhase = 'idle';
  /** Relay channel id from `{"t":"route","ch":...}`; null until routed. */
  private channel: string | null = null;
  /** Channel we already sent the post-route `resume` frame on. */
  private resumedChannel: string | null = null;

  constructor(endpoint: WsEndpoint, handlers: SocketHandlers) {
    this.endpoint = endpoint;
    this.handlers = handlers;
  }

  getPhase(): ConnectionPhase {
    return this.phase;
  }

  /** Whether client -> service control frames are possible (direct only today). */
  canSendControls(): boolean {
    return this.endpoint.mode === 'direct';
  }

  /** True once the relay channel is routed / the direct socket is online. */
  isReady(): boolean {
    if (this.endpoint.mode === 'relay')
      return this.phase === 'online' && this.channel !== null && this.ws !== null;
    return this.phase === 'online' && this.ws !== null;
  }

  start(): void {
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const socket = this.ws;
    this.ws = null;
    this.channel = null;
    this.resumedChannel = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    this.notifyLinkLost('连接已断开');
    this.setPhase('idle', '');
  }

  /** Send a control frame (ping / prompt). Returns false when unsupported. */
  send(payload: unknown): boolean {
    if (this.endpoint.mode !== 'direct') return false;
    const socket = this.ws;
    if (!socket) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Relay mode only (v1.2 §15): send one service-level frame (rpc/ping/...) to
   * the machine through the relay bridge. Returns false when not routed yet —
   * callers surface that as a retryable "channel not ready" error.
   */
  sendServiceFrame(frame: Record<string, unknown>): boolean {
    if (this.endpoint.mode !== 'relay') return false;
    const socket = this.ws;
    const ch = this.channel;
    if (!socket || !ch || this.phase !== 'online') return false;
    try {
      const payload = utf8ToBase64(JSON.stringify(frame));
      socket.send(JSON.stringify({ t: 'frame', ch, payload }));
      return true;
    } catch {
      return false;
    }
  }

  private notifyLinkLost(detail: string): void {
    try {
      this.handlers.onLinkLost?.(detail);
    } catch {
      // handlers must never break the socket loop
    }
  }

  /**
   * Relay only: tell the service where our cursor is so it skips the replay.
   * - no local cursor (seq 0) -> first connection -> stay silent (full replay);
   * - already resumed on this channel -> do nothing (route is not repeated,
   *   but reconnect creates a new channel).
   */
  private sendResume(): void {
    if (this.endpoint.mode !== 'relay') return;
    const since = Math.max(0, Math.floor(this.handlers.getSince()));
    if (since <= 0) return;
    if (this.resumedChannel !== null && this.resumedChannel === this.channel) return;
    this.resumedChannel = this.channel;
    this.sendServiceFrame({ type: 'resume', since });
  }

  private setPhase(phase: ConnectionPhase, detail: string): void {
    this.phase = phase;
    this.handlers.onPhase(phase, detail);
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();
    const url = buildSocketUrl(this.endpoint, this.handlers.getSince());
    const nextPhase: ConnectionPhase = this.attempt > 0 ? 'reconnecting' : 'connecting';
    if (this.phase !== nextPhase) {
      this.setPhase(nextPhase, this.attempt > 0 ? this.retryDetail() : '');
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      this.setPhase('error', error instanceof Error ? error.message : 'WebSocket 无法创建');
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.connectTimer = setTimeout(() => {
      if (this.ws === socket && this.phase !== 'online') {
        this.teardown(socket, '连接超时');
      }
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.lastActivity = Date.now();
      if (this.endpoint.mode === 'direct') {
        // service sends server.hello right after the handshake.
        this.attempt = 0;
        this.setPhase('online', '已连接');
      }
      this.startTicker();
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      this.lastActivity = Date.now();
      this.handleMessage(event.data);
    };

    socket.onerror = () => {
      if (this.ws !== socket) return;
      this.teardown(socket, '连接错误');
    };

    socket.onclose = (event) => {
      if (this.ws !== socket) return;
      const detail = typeof event?.reason === 'string' && event.reason ? event.reason : '连接关闭';
      this.teardown(socket, detail);
    };
  }

  private handleMessage(data: unknown): void {
    const text = typeof data === 'string' ? data : '';
    if (!text) return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (this.endpoint.mode === 'relay') {
      this.handleRelayFrame(decoded);
      return;
    }
    // Control frame, not an event: never feed it to the reducer (it carries a seq).
    if (isRecord(decoded) && decoded.type === 'pong') return;
    const envelope = parseEnvelope(decoded);
    if (envelope) this.handleEnvelope(envelope);
  }

  private handleRelayFrame(frame: unknown): void {
    if (!isRecord(frame)) return;
    const kind = frame.t;
    if (kind === 'route') {
      this.channel = typeof frame.ch === 'string' && frame.ch ? frame.ch : this.channel;
      this.attempt = 0;
      this.setPhase('online', '已路由到机器 · WS RPC 可写');
      // Must happen in the same tick as `route` (well inside the service's
      // 100 ms window), otherwise the service falls back to a full replay.
      this.sendResume();
      return;
    }
    if (kind === 'frame') {
      const payload = frame.payload;
      if (typeof payload !== 'string') return;
      let inner: unknown;
      try {
        inner = JSON.parse(base64ToUtf8(payload)) as unknown;
      } catch {
        return;
      }
      // v1.2 §15: rpc.result is not an event envelope (no seq) — hand it to the
      // RPC layer, never to the reducer.
      if (isRecord(inner) && typeof inner.type === 'string' && inner.type.startsWith('rpc.')) {
        this.handlers.onServiceFrame?.(inner);
        return;
      }
      const envelope = parseEnvelope(inner);
      if (envelope) this.handleEnvelope(envelope);
      return;
    }
    if (kind === 'close') {
      // Relay closed our channel (machine went away / replaced). Drop the
      // socket so the normal backoff reconnect re-pairs the channel.
      this.notifyLinkLost('relay 通道已关闭');
      const socket = this.ws;
      if (socket) this.teardown(socket, 'relay 通道已关闭');
      return;
    }
    if (kind === 'error') {
      // Pairing errors (bad / expired code) cannot fix themselves: stop
      // retrying and let the user re-pair instead of looping forever.
      const message =
        typeof frame.message === 'string'
          ? frame.message
          : typeof frame.code === 'string'
            ? `relay 错误：${frame.code}`
            : 'relay 返回错误';
      const socket = this.ws;
      this.stopped = true;
      // Close inline instead of teardown(), which would emit a transient "idle".
      this.ws = null;
      this.channel = null;
      this.resumedChannel = null;
      this.clearTimers();
      if (socket) {
        try {
          socket.close();
        } catch {
          // ignore
        }
      }
      this.notifyLinkLost(message);
      this.setPhase('error', message);
    }
  }

  private handleEnvelope(envelope: EventEnvelope): void {
    if (envelope.type === 'server.hello' || envelope.type === 'server.heartbeat') {
      this.attempt = 0;
      if (this.phase !== 'online') this.setPhase('online', '已连接');
    }
    this.handlers.onEvent(envelope);
  }

  private startTicker(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      if (this.stopped) return;
      const now = Date.now();
      if (now - this.lastActivity > IDLE_TIMEOUT_MS) {
        const socket = this.ws;
        if (socket) this.teardown(socket, '长时间无数据');
        return;
      }
      if (this.endpoint.mode === 'direct' && now - this.lastPing > PING_INTERVAL_MS) {
        this.lastPing = now;
        this.send({ type: 'ping' });
      }
    }, TICK_MS);
  }

  /** Close the socket; the close handler schedules the reconnect. */
  private teardown(socket: WebSocket, detail: string): void {
    if (this.ws !== socket) return;
    this.ws = null;
    this.channel = null;
    this.resumedChannel = null;
    this.clearTimers();
    try {
      socket.close();
    } catch {
      // ignore
    }
    // v1.2 §15: nothing may stay in flight on a dead link.
    this.notifyLinkLost(detail);
    if (this.stopped) {
      this.setPhase('idle', '');
      return;
    }
    this.scheduleReconnect(detail);
  }

  private scheduleReconnect(detail = ''): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    this.attempt += 1;
    this.setPhase(
      'reconnecting',
      `${detail ? `${detail} · ` : ''}${Math.round(delay / 1000)}s 后第 ${this.attempt} 次重连`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private retryDetail(): string {
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)];
    return `第 ${this.attempt} 次重试 · ${Math.round(delay / 1000)}s`;
  }

  private clearTimers(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}
