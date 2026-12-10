import type {
  ResyncSignal,
  TransportHandlers,
  TransportPort,
  TransportState,
} from '../domain/ports';
import { backgroundTimeout } from '../kernel/timer-lifetime';

/**
 * transport-controllable (infrastructure, order 0) — a test double for the
 * event stream (§16.3 "可控 transport（丢包/延迟/乱序/断线）").
 *
 * The point is to make the *failure* modes of a real socket reproducible:
 *
 *   - `dropNext(n)`        frames vanish (packet loss) — the applier then sees a
 *                          real gap and has to recover (§5.3 / §5.4);
 *   - `delayNext(ms, n)`   frames arrive late (ordered, just shifted);
 *   - `holdNext(n)` + `releaseHeld({reverse:true})` replay held frames out of
 *                          order, which is what triggers `buffered`/`deferred`;
 *   - `duplicateNext(n)`   the same seq twice (dedupe, I2);
 *   - `disconnect()`       the socket goes away; `reconnect()` comes back with a
 *                          new "connection" (epoch/connection counters);
 *   - `emitResync(...)`    the server's `resync.required { since, latest }`,
 *                          surfaced through `onResync` so `SyncEngine.resync()`
 *                          performs a *global rebuild* (§5.4 B) — never a patch;
 *   - `corruptNext(n)`     a non-object payload, which the applier quarantines
 *                          without blocking the stream (§5.1).
 *
 * It is deterministic: delayed delivery uses an injected timer, so a test never
 * waits on wall-clock time. Nothing here imports a platform socket; the real
 * implementation is `transport-websocket` with the socket factory injected by
 * the app/composition root.
 */

/** Minimal timer seam (structurally satisfied by `TimerPort`). */
export interface TransportTimer {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * The **default** clock. Its only timer is a delayed frame (`delayNext`), which
 * is background (`T638`): `emit()` is synchronous and returns `void`, and the
 * delivery resolves no promise — there is nothing to `await`. A test that cares
 * about the frame either injects a timer (every transport test does) or keeps
 * the loop alive with its own wait, during which an unref'd timer still fires on
 * schedule. Unref'ing it means a forgotten delayed frame cannot pin a test
 * process open — the same liveness decision a real socket's buffered frame must
 * not make. An injected `timer` is the caller's clock, unref'd never.
 *
 * Consequence, stated so nobody is surprised: a test that awaits a bare promise
 * which *only* the delayed frame would resolve (no timer of its own) is not a
 * supported shape here — it must inject a clock. That is a test harness rule,
 * not a product behaviour; nothing outside `scripts/` uses this double.
 */
const SYSTEM_TRANSPORT_TIMER: TransportTimer = {
  setTimeout: (handler, ms) => backgroundTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const CONTROLLABLE_DEFAULTS = {
  /** Held frames are bounded so a runaway test cannot blow up memory. */
  bufferLimit: 512,
} as const;

export interface ControllableTransportOptions {
  timer?: TransportTimer;
  /** Cap for held (reordered) frames; overflow drops with reason `buffer-full`. */
  bufferLimit?: number;
  /** Server identity stamped on the emitted `server.hello` (if `hello()` used). */
  serverId?: string;
  bootId?: string;
}

export interface ControllableStats {
  connects: number;
  disconnects: number;
  emitted: number;
  delivered: number;
  dropped: number;
  duplicated: number;
  delayed: number;
  held: number;
  corrupted: number;
  resyncs: number;
  /** Frames waiting for a delayed delivery right now. */
  pending_delays: number;
}

type FramePredicate = (frame: unknown) => boolean;

export class ControllableTransport implements TransportPort {
  readonly #timer: TransportTimer;
  readonly #bufferLimit: number;
  readonly #serverId?: string;
  readonly #bootId?: string;

  readonly #handlers = new Set<TransportHandlers>();
  readonly #dropRules: FramePredicate[] = [];
  readonly #held: unknown[] = [];

  #state: TransportState = 'idle';
  #duplicateCount = 0;
  #corruptCount = 0;
  #delayMs: number | null = null;
  #delayCount = 0;
  #holdCount = 0;
  #pendingDelays = 0;

  #stats = {
    connects: 0,
    disconnects: 0,
    emitted: 0,
    delivered: 0,
    dropped: 0,
    duplicated: 0,
    delayed: 0,
    held: 0,
    corrupted: 0,
    resyncs: 0,
  };

  constructor(options: ControllableTransportOptions = {}) {
    this.#timer = options.timer ?? SYSTEM_TRANSPORT_TIMER;
    this.#bufferLimit = options.bufferLimit ?? CONTROLLABLE_DEFAULTS.bufferLimit;
    this.#serverId = options.serverId;
    this.#bootId = options.bootId;
  }

  get state(): TransportState {
    return this.#state;
  }

  get stats(): ControllableStats {
    return { ...this.#stats, pending_delays: this.#pendingDelays };
  }

  /* --------------------------------------------------------- TransportPort */

  async connect(): Promise<void> {
    if (this.#state === 'live') return;
    this.#stats.connects += 1;
    this.#setState('connecting');
    this.#setState('live');
  }

  async disconnect(): Promise<void> {
    if (this.#state !== 'live') return;
    this.#stats.disconnects += 1;
    this.#setState('offline');
  }

  subscribe(handlers: TransportHandlers): () => void {
    this.#handlers.add(handlers);
    return () => {
      this.#handlers.delete(handlers);
    };
  }

  /* ------------------------------------------------------------ test knobs */

  /** Simulate the next `count` frames being lost in flight. */
  dropNext(count = 1): void {
    for (let i = 0; i < count; i += 1) this.#dropRules.push(() => true);
  }

  /** Drop every frame matching `predicate` until the returned disposer runs. */
  dropMatching(predicate: FramePredicate): () => void {
    this.#dropRules.push(predicate);
    return () => {
      const index = this.#dropRules.indexOf(predicate);
      if (index >= 0) this.#dropRules.splice(index, 1);
    };
  }

  /** Deliver the next `count` frames twice (dedupe / idempotency tests). */
  duplicateNext(count = 1): void {
    this.#duplicateCount += count;
  }

  /** Deliver the next `count` frames after `ms` on the injected timer. */
  delayNext(ms: number, count = 1): void {
    this.#delayMs = Math.max(0, Math.trunc(ms));
    this.#delayCount = count;
  }

  /** Buffer the next `count` frames instead of delivering them. */
  holdNext(count = 1): void {
    this.#holdCount += count;
  }

  /**
   * Deliver held frames. `reverse` reproduces an out-of-order burst (the classic
   * "buffered/duplicate" case §5.3); `false` replays them in arrival order.
   */
  releaseHeld(options: { reverse?: boolean } = {}): void {
    const rows = options.reverse ? this.#held.splice(0).reverse() : this.#held.splice(0);
    for (const frame of rows) this.#deliver(frame);
  }

  /** Emit `count` non-object payloads; the applier must quarantine, not crash. */
  corruptNext(count = 1): void {
    this.#corruptCount += count;
  }

  /** Deliver one frame immediately (subject to the knobs above). */
  emit(frame: unknown): void {
    this.#stats.emitted += 1;
    if (this.#state !== 'live') {
      this.#drop('offline');
      return;
    }
    if (this.#corruptCount > 0) {
      this.#corruptCount -= 1;
      this.#stats.corrupted += 1;
      this.#deliver('<<corrupt-frame>>');
      return;
    }
    const ruleIndex = this.#dropRules.findIndex((rule) => rule(frame));
    if (ruleIndex >= 0) {
      this.#dropRules.splice(ruleIndex, 1);
      this.#drop('matched-drop');
      return;
    }
    if (this.#holdCount > 0) {
      this.#holdCount -= 1;
      if (this.#held.length >= this.#bufferLimit) {
        this.#drop('buffer-full');
        return;
      }
      this.#stats.held += 1;
      this.#held.push(frame);
      return;
    }
    if (this.#delayCount > 0 && this.#delayMs !== null) {
      this.#delayCount -= 1;
      this.#stats.delayed += 1;
      this.#pendingDelays += 1;
      this.#timer.setTimeout(() => {
        this.#pendingDelays = Math.max(0, this.#pendingDelays - 1);
        // A delayed frame still respects "the socket went away" — it is queued
        // in the network stack, not immune to a disconnect.
        if (this.#state !== 'live') {
          this.#drop('offline');
          return;
        }
        this.#deliver(frame);
      }, this.#delayMs);
      return;
    }
    this.#deliver(frame);
  }

  emitMany(frames: ReadonlyArray<unknown>): void {
    for (const frame of frames) this.emit(frame);
  }

  /**
   * The server's single `resync.required { since, latest }` (§5.4 B, F3).
   * Surfaced through `onResync` (so the engine runs a global rebuild) and also
   * as a frame for callers that only subscribe to `onFrame`.
   */
  emitResync(signal: ResyncSignal): void {
    this.#stats.resyncs += 1;
    const frame = {
      v: 1,
      seq: Math.max(0, Math.trunc(signal.latest)),
      type: 'resync.required',
      session: null,
      data: { since: signal.since, latest: signal.latest },
    };
    this.#deliver(frame);
    for (const handlers of this.#handlers) handlers.onResync?.(signal);
  }

  /** Emit `server.hello` for the configured server/boot id. */
  hello(): void {
    this.emit({
      v: 1,
      seq: 0,
      type: 'server.hello',
      session: null,
      data: { server_id: this.#serverId ?? 'srv_controllable', boot_id: this.#bootId ?? null },
    });
  }

  /** Simulate the socket coming back after a drop (new `connects` count). */
  async reconnect(): Promise<void> {
    if (this.#state === 'live') return;
    this.#stats.connects += 1;
    this.#setState('connecting');
    this.#setState('live');
  }

  /* -------------------------------------------------------------- internals */

  #deliver(frame: unknown): void {
    this.#stats.delivered += 1;
    for (const handlers of this.#handlers) {
      if (!this.#handlers.has(handlers)) continue;
      handlers.onFrame(frame);
    }
    if (this.#duplicateCount > 0) {
      this.#duplicateCount -= 1;
      this.#stats.duplicated += 1;
      for (const handlers of this.#handlers) {
        if (!this.#handlers.has(handlers)) continue;
        handlers.onFrame(frame);
      }
    }
  }

  #drop(reason: string): void {
    this.#stats.dropped += 1;
    for (const handlers of this.#handlers) handlers.onDrop?.({ reason });
  }

  #setState(state: TransportState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const handlers of this.#handlers) handlers.onState?.(state);
  }
}
