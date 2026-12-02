/**
 * The single transport seam (task: every wire format lives in the SDK).
 *
 * `HttpTransport` talks to the service directly (REST + `/ws` + `/api/pty/{id}`),
 * `RelayTransport` speaks the relay bridge (contract §6, v1.2 §14/§15, v1.3 §18).
 * `NiniClient` business methods only ever call this interface, so callers do not
 * know which mode they are in.
 */

import type { RequestOptions } from './request-cache.js';
import type { EventEnvelope, ServerHelloData } from './types.js';

export type { RequestOptions } from './request-cache.js';

export type TransportKind = 'direct' | 'relay' | 'mock';

/** Connection phase surfaced to the UI. Matches the web store vocabulary. */
export type ConnState =
  'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';

export interface EventOptions {
  /** Detach this consumer. Relay keeps the bridge open for a later re-attach. */
  signal?: AbortSignal;
  onStatus?: (status: ConnState, detail?: string) => void;
  /** Non-fatal problem (bad frame, socket error, protocol upgrade needed). */
  onError?: (error: unknown) => void;
  /** Called after every `server.hello` (handshake + reconnect). */
  onHello?: (hello: ServerHelloData) => void;
  /** Relay only: unrecoverable pairing error; no reconnect happens. */
  onFatal?: (message: string) => void;
  /** Relay only: machine id the relay routed us to. */
  onMachine?: (machine: string) => void;
}

export interface PtyOptions {
  cwd?: string;
  cols: number;
  rows: number;
}

export type PtyStatus = 'connected' | 'disconnected';

export interface PtyHandle {
  readonly id: string;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (code: number) => void): () => void;
  onStatus(listener: (status: PtyStatus, detail?: string) => void): () => void;
  close(): void;
}

export interface Transport {
  readonly kind: TransportKind;
  /**
   * Direct mode: HTTP. Relay mode: one `rpc` frame on the bridged WS.
   *
   * `options.signal` cancels the call; `options.cache === false` opts out of the
   * in-flight merge and the short-TTL GET cache (see `request-cache.ts`).
   */
  request<T>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  /** Event stream; auto reconnect + `since` replay. */
  events(since?: number, options?: EventOptions): AsyncIterable<EventEnvelope>;
  /**
   * Close the sockets (WS + event stream) but keep the transport usable: a later
   * `events(since)` reconnects. Used when the page/app goes to the background —
   * silence on battery, not a teardown. REST keeps working if a caller needs it.
   */
  suspend(): void;
  /**
   * Direct: `POST /api/pty` + `WS /api/pty/{id}` (kept: attach gives a snapshot).
   * Relay: `pty.*` control frames on the bridged WS, output via `pty.data`
   * events (contract §18) — one socket, no second bridge.
   */
  openPty(options: PtyOptions): Promise<PtyHandle>;
  /** Drop sockets, timers and pending calls for good. */
  close(): void;
}
