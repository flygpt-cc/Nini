import type {
  ResyncSignal,
  TransportHandlers,
  TransportPort,
  TransportState,
} from '../domain/ports';
import type { TransportTimer } from './transport-controllable';
import { backgroundTimeout } from '../kernel/timer-lifetime';

/**
 * transport-websocket (infrastructure, order 0) — real WebSocket skeleton (§3.2).
 *
 * **The socket factory is injected by the app/composition root.** This module
 * never reads a global `WebSocket` / `window`: `composition-web` passes
 * `() => new WebSocket(url)` (desktop passes the same under Tauri). That keeps
 * `infrastructure` free of a platform global, makes the reconnect/backoff path
 * testable with a fake socket, and lets mobile reuse the same class.
 *
 * Responsibilities (all of §5.1's transport half):
 *   - one decoded JSON object per `onFrame`;
 *   - frame size cap (2MB, §5.1) — oversize frames are dropped, never parsed;
 *   - `resync.required { since, latest }` is surfaced through `onResync`
 *     (global rebuild §5.4 B), and is *not* forwarded as a business frame by
 *     `composition/transport-bridge`;
 *   - exponential backoff reconnect (0.5s → 1s → 4s → 8s → 30s cap);
 *   - `state` transitions: `idle → connecting → live → offline → connecting…`.
 *
 * The actual WebSocket JSON framing (auth, `?since=`) belongs to the SDK and is
 * supplied by the injected factory's URL; this class only moves bytes → frames.
 */

/** The subset of `WebSocket` this transport touches (satisfied by the real one). */
export interface WebSocketLike {
  readonly readyState?: number;
  send?(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface WebSocketTransportOptions {
  /**
   * Produces a fresh socket for `attempt` (1-based). The app owns the URL and
   * the auth handshake: `() => new WebSocket(urlFor(attempt))`.
   */
  socketFactory: (attempt: number) => WebSocketLike;
  /** Socket name for diagnostics (never a credential). */
  label?: string;
  timer?: TransportTimer;
  /** §5.1 frame size cap. Default 2MB. */
  maxFrameBytes?: number;
  backoff?: { baseMs?: number; maxMs?: number; factor?: number };
  /** Stop reconnecting after this many consecutive failed opens. Default 10. */
  maxAttempts?: number;
}

export const WEBSOCKET_DEFAULTS = {
  maxFrameBytes: 2 * 1024 * 1024,
  baseMs: 500,
  maxMs: 30_000,
  factor: 2,
  maxAttempts: 10,
} as const;

/**
 * The **default** clock: the reconnect timer is background (`T638`).
 *
 * `#scheduleRetry()` waits for "try the socket again in 500 ms / 1 s / 4 s …".
 * Nothing awaits it: `connect()` returns as soon as `#open()` has built the
 * socket (it does not wait for `onopen`), and `#scheduleRetry` is called from
 * `onclose` / a failed factory — both synchronous callbacks. So an app that
 * stopped caring (or a script that forgot `disconnect()`) must not be pinned
 * open by the backoff ladder. An injected `timer` is the caller's clock and is
 * never unref'd.
 */
const SYSTEM_TIMER: TransportTimer = {
  setTimeout: (handler, ms) => backgroundTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface WebSocketTransportStats {
  attempts: number;
  opens: number;
  closes: number;
  frames: number;
  dropped: number;
  resyncs: number;
  reconnects: number;
}

export class WebSocketTransport implements TransportPort {
  readonly #factory: (attempt: number) => WebSocketLike;
  readonly #timer: TransportTimer;
  readonly #maxFrameBytes: number;
  readonly #baseMs: number;
  readonly #maxMs: number;
  readonly #factor: number;
  readonly #maxAttempts: number;

  readonly #handlers = new Set<TransportHandlers>();
  #socket: WebSocketLike | null = null;
  #state: TransportState = 'idle';
  #attempt = 0;
  #closedByCaller = false;
  #retryHandle: unknown = null;
  #stats = { attempts: 0, opens: 0, closes: 0, frames: 0, dropped: 0, resyncs: 0, reconnects: 0 };

  constructor(options: WebSocketTransportOptions) {
    this.#factory = options.socketFactory;
    this.#timer = options.timer ?? SYSTEM_TIMER;
    this.#maxFrameBytes = options.maxFrameBytes ?? WEBSOCKET_DEFAULTS.maxFrameBytes;
    this.#baseMs = options.backoff?.baseMs ?? WEBSOCKET_DEFAULTS.baseMs;
    this.#maxMs = options.backoff?.maxMs ?? WEBSOCKET_DEFAULTS.maxMs;
    this.#factor = options.backoff?.factor ?? WEBSOCKET_DEFAULTS.factor;
    this.#maxAttempts = options.maxAttempts ?? WEBSOCKET_DEFAULTS.maxAttempts;
  }

  get state(): TransportState {
    return this.#state;
  }

  get stats(): WebSocketTransportStats {
    return { ...this.#stats };
  }

  async connect(): Promise<void> {
    if (this.#state === 'live' || this.#state === 'connecting') return;
    this.#closedByCaller = false;
    this.#attempt = 0;
    this.#open();
  }

  async disconnect(): Promise<void> {
    this.#closedByCaller = true;
    this.#clearRetry();
    const socket = this.#socket;
    this.#socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try {
        socket.close(1000, 'client disconnect');
      } catch {
        // Already closed by the peer: nothing to release.
      }
    }
    this.#setState('closed');
  }

  subscribe(handlers: TransportHandlers): () => void {
    this.#handlers.add(handlers);
    return () => {
      this.#handlers.delete(handlers);
    };
  }

  /* -------------------------------------------------------------- internals */

  #open(): void {
    if (this.#attempt >= this.#maxAttempts) {
      this.#setState('offline');
      return;
    }
    this.#attempt += 1;
    this.#stats.attempts += 1;
    this.#setState('connecting');

    let socket: WebSocketLike;
    try {
      socket = this.#factory(this.#attempt);
    } catch (error) {
      void error;
      this.#scheduleRetry();
      return;
    }
    this.#socket = socket;

    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#attempt = 0;
      this.#stats.opens += 1;
      if (this.#stats.opens > 1) this.#stats.reconnects += 1;
      this.#setState('live');
    };

    socket.onmessage = (event) => {
      if (this.#socket !== socket) return;
      this.#onMessage(event?.data);
    };

    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#stats.closes += 1;
      this.#setState('offline');
      if (!this.#closedByCaller) this.#scheduleRetry();
    };

    socket.onerror = () => {
      // `onclose` always follows an error on a real WebSocket; the retry is
      // scheduled there so a flapping socket produces one backoff, not two.
    };
  }

  #onMessage(data: unknown): void {
    let text: string;
    if (typeof data === 'string') {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      if (data.byteLength > this.#maxFrameBytes) {
        this.#drop('oversize', data.byteLength);
        return;
      }
      text = new TextDecoder().decode(data);
    } else {
      this.#drop('unsupported-data');
      return;
    }
    if (text.length > this.#maxFrameBytes) {
      this.#drop('oversize', text.length);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.#drop('bad-json');
      return;
    }
    this.#stats.frames += 1;

    if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as { type?: unknown }).type === 'resync.required'
    ) {
      const signal = resyncFrom(parsed);
      this.#stats.resyncs += 1;
      for (const handlers of this.#handlers) handlers.onFrame(parsed);
      if (signal) for (const handlers of this.#handlers) handlers.onResync?.(signal);
      return;
    }
    for (const handlers of this.#handlers) handlers.onFrame(parsed);
  }

  #scheduleRetry(): void {
    if (this.#closedByCaller) return;
    if (this.#retryHandle !== null) return;
    const delay = Math.min(
      this.#baseMs * this.#factor ** Math.max(0, this.#attempt - 1),
      this.#maxMs,
    );
    this.#retryHandle = this.#timer.setTimeout(() => {
      this.#retryHandle = null;
      if (this.#closedByCaller) return;
      this.#open();
    }, delay);
  }

  #clearRetry(): void {
    if (this.#retryHandle === null) return;
    this.#timer.clearTimeout(this.#retryHandle);
    this.#retryHandle = null;
  }

  #drop(reason: string, bytes?: number): void {
    this.#stats.dropped += 1;
    for (const handlers of this.#handlers)
      handlers.onDrop?.({ reason, ...(bytes ? { bytes } : {}) });
  }

  #setState(state: TransportState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const handlers of this.#handlers) handlers.onState?.(state);
  }
}

function resyncFrom(frame: object): ResyncSignal | null {
  const data = (frame as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const { since, latest } = data as { since?: unknown; latest?: unknown };
  if (typeof since !== 'number' || typeof latest !== 'number') return null;
  return { since, latest };
}
