import type { HostStorage } from '../domain/ports';
import type { HostId, Mutation, StoreName } from '../domain/types';
import { backgroundTimeout } from '../kernel/timer-lifetime';

/**
 * write-behind (application layer, order 2) — §6.4.
 *
 * One job: turn the `Mutation[]` that `event-apply` produced into batched
 * storage commits. It owns the *durability* watermark, never the *apply*
 * watermark:
 *
 *   - mutations are merged by `(store, key)` (last write wins, delete included)
 *     so a streaming part produces one row write per flush, not one per delta;
 *   - a flush commits at most `maxBatch` merged mutations and passes
 *     `upToSeq = max(seq in batch)` to `commitEvents`, so data and
 *     `persisted_seq` land in one transaction (I7) and the cursor can never
 *     claim a seq whose mutations are still queued;
 *   - a failed flush keeps the queue, backs off exponentially and, after
 *     `maxFailures` consecutive failures, reports `storage_degraded` (§6.4).
 *
 * **One instance owns exactly one host** (ADR-0045, slice 2b). The partition is
 * the instance: `#advanceSeq` / `#lastUpTo` stay plain scalars, and the host is
 * taken from the storage view the instance was built with, so it cannot drift
 * from the rows its commits actually land in. Without that, host A's `500`
 * would lift host B's durability watermark and a restart would skip the range
 * B never wrote.
 *
 * Two kinds of queued writes exist:
 *   - cursor-bearing (`enqueue(mutations, seq)`): produced by an applied event;
 *     they move `persisted_seq` when written.
 *   - local (`enqueueLocal(mutations)`): snapshot/backfill rows that must be
 *     written but are *not* covered by the event cursor (§5.4 C: backfill never
 *     advances the cursor). Flushing them passes the last known watermark.
 */

/** Injectable timer so tests never wait for real 200ms windows. */
export interface TimerPort {
  now(): number;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * The **default** clock. Its one timer is the 200 ms batching window (`T638`):
 * "write whatever has accumulated, a moment from now". Nobody awaits it —
 * `enqueue` / `enqueueLocal` / `advance` are synchronous and return `void`, and
 * the flush they trigger is `void this.flushNow()` inside the callback. A caller
 * that needs the data durable right now calls `flushNow()` itself (§6.4: page
 * hide / background), which clears this timer first.
 *
 * So the window is a promise to write later, not a step inside a call the caller
 * is waiting on → background, `unref`'d, or a forgotten `stop()` pins a CLI open
 * for one batch window. An injected `TimerPort` is the caller's clock and is
 * never unref'd (see `src/kernel/timer-lifetime.ts`).
 *
 * Exported, so it is also the default clock of `shadow-compare` (its quiet
 * window is background for the same reason).
 */
export const SYSTEM_TIMER: TimerPort = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => backgroundTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const WRITE_BEHIND_DEFAULTS = {
  intervalMs: 200,
  maxBatch: 128,
  backoffBaseMs: 200,
  backoffMaxMs: 30_000,
  maxFailures: 3,
} as const;

export interface WriteBehindOptions {
  /**
   * The **host view** this writer persists through. It carries the host id, so
   * the constructor binds the instance to one partition and there is no `host`
   * argument to forget (slice 1: `storage.for(host)`).
   */
  storage: HostStorage;
  /** Batching window (§6.4: every 200ms). */
  intervalMs?: number;
  /** Mutations per commit; never split inside one event's mutation group. */
  maxBatch?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Consecutive failures before `storage_degraded` (§6.4). */
  maxFailures?: number;
  timer?: TimerPort;
  /** Called with the new durable watermark after each successful commit. */
  onPersisted?: (upToSeq: number) => void;
  /** Called once when the run turns memory-only (§6.4). */
  onDegraded?: (info: { consecutive_failures: number; error: unknown }) => void;
}

export interface WriteBehindStats {
  /** Merged mutations still waiting to be written. */
  pending: number;
  /** Highest applied seq we have not yet asked storage to persist, else null. */
  pending_advance: number | null;
  batches: number;
  mutations_written: number;
  failures: number;
  consecutive_failures: number;
  degraded: boolean;
  /** Last `upToSeq` handed to `commitEvents` — this host's own watermark. */
  persisted_seq: number;
  /**
   * T627: rows the storage **parked** instead of writing (an invalid timestamp
   * or an un-JSON-able document). They are not failures — `commitEvents`
   * succeeded and the cursor advanced — but the entity is absent locally and
   * will be repaired by the next snapshot/resync. Read from the storage view;
   * zero on an end that has no such counter.
   */
  dropped_total: number;
  dropped_by_reason: Record<string, number>;
  last_drop_error: string | null;
}

/**
 * The write-path parking report (T627), structurally mirrored from
 * `SqliteStorage#writeQuarantine()` so `application` never imports
 * `infrastructure` (the arrow only points downward).
 */
export interface WriteDropReport {
  dropped_total: number;
  dropped_by_reason: Record<string, number>;
  last_error: string | null;
}

export interface FlushResult {
  kind: 'idle' | 'flushed' | 'failed' | 'busy';
  /** Highest seq committed by this call (absent when nothing was written). */
  up_to?: number;
  /** Number of merged mutations written by this call. */
  mutations?: number;
  error?: unknown;
}

interface QueuedMutation {
  store: StoreName;
  key: string;
  op: 'put' | 'delete';
  doc?: unknown;
  /** Source event seq; `null` for local (snapshot/backfill) writes. */
  seq: number | null;
}

export class WriteBehind {
  readonly #view: HostStorage;
  readonly #intervalMs: number;
  readonly #maxBatch: number;
  readonly #backoffBaseMs: number;
  readonly #backoffMaxMs: number;
  readonly #maxFailures: number;
  readonly #timer: TimerPort;
  readonly #onPersisted?: (upToSeq: number) => void;
  readonly #onDegraded?: (info: { consecutive_failures: number; error: unknown }) => void;

  /** Insertion order is seq order (appends are monotonic), merged in place. */
  readonly #queue = new Map<string, QueuedMutation>();

  /**
   * This host's watermarks. Scalars, not a `Map`: one instance = one host, so
   * the instance *is* the partition (host A's `advance(500)` cannot move host
   * B's durability watermark).
   */
  #advanceSeq = 0;
  #lastUpTo = 0;
  #running = false;
  #timerHandle: unknown = null;
  #flushing: Promise<FlushResult> | null = null;
  #stats = {
    batches: 0,
    mutations_written: 0,
    failures: 0,
    consecutive_failures: 0,
    degraded: false,
  };

  constructor(options: WriteBehindOptions) {
    const view = options.storage;
    // A base `StoragePort`/facade without a host would persist into whatever
    // partition the implementation defaults to — refuse it at construction.
    if (!view || !view.host) {
      throw new Error(
        'WriteBehind: storage must be a HostStorage view (build it with storage.for(host))',
      );
    }
    this.#view = view;
    this.#intervalMs = options.intervalMs ?? WRITE_BEHIND_DEFAULTS.intervalMs;
    this.#maxBatch = options.maxBatch ?? WRITE_BEHIND_DEFAULTS.maxBatch;
    this.#backoffBaseMs = options.backoffBaseMs ?? WRITE_BEHIND_DEFAULTS.backoffBaseMs;
    this.#backoffMaxMs = options.backoffMaxMs ?? WRITE_BEHIND_DEFAULTS.backoffMaxMs;
    this.#maxFailures = options.maxFailures ?? WRITE_BEHIND_DEFAULTS.maxFailures;
    this.#timer = options.timer ?? SYSTEM_TIMER;
    this.#onPersisted = options.onPersisted;
    this.#onDegraded = options.onDegraded;
  }

  /** The host this writer persists for — read from its storage view. */
  get host(): HostId {
    return this.#view.host;
  }

  get stats(): WriteBehindStats {
    const drops = this.#dropReport();
    return {
      pending: this.#queue.size,
      pending_advance: this.#advanceSeq > this.#lastUpTo ? this.#advanceSeq : null,
      batches: this.#stats.batches,
      mutations_written: this.#stats.mutations_written,
      failures: this.#stats.failures,
      consecutive_failures: this.#stats.consecutive_failures,
      degraded: this.#stats.degraded,
      persisted_seq: this.#lastUpTo,
      dropped_total: drops?.dropped_total ?? 0,
      dropped_by_reason: drops?.dropped_by_reason ?? {},
      last_drop_error: drops?.last_error ?? null,
    };
  }

  /**
   * T627: rows the storage parked instead of writing. Exposed as a method (not
   * only inside `stats`) so a `SyncEngine` sink can report it without knowing
   * the storage type. `undefined`/no counter reads as an empty report.
   */
  quarantine(): WriteDropReport {
    const report = this.#dropReport();
    return {
      dropped_total: report?.dropped_total ?? 0,
      dropped_by_reason: report?.dropped_by_reason ?? {},
      last_error: report?.last_error ?? null,
    };
  }

  /**
   * Duck-typed read of the storage view's parking counters. The `HostStorage`
   * port deliberately carries no diagnostic surface, and `write-behind` must not
   * import `infrastructure`; so this is a structural probe — a storage that has
   * no such counter (memory/IndexedDB today) simply reports nothing.
   */
  #dropReport(): WriteDropReport | undefined {
    const reader = (this.#view as unknown as { writeQuarantine?: () => WriteDropReport })
      .writeQuarantine;
    return typeof reader === 'function' ? reader.call(this.#view) : undefined;
  }

  get degraded(): boolean {
    return this.#stats.degraded;
  }

  /** Start the 200ms batching window (§6.4 flush trigger). */
  start(): void {
    this.#running = true;
    this.#schedule(this.#intervalMs);
  }

  stop(): void {
    this.#running = false;
    this.#clearTimer();
  }

  /**
   * Queue the mutations of an applied event. `seq` is the applied event's seq;
   * the whole group is committed together so the cursor never splits an event.
   */
  enqueue(mutations: Mutation[], seq: number): void {
    assertSeq(seq, 'enqueue');
    this.#advanceSeq = Math.max(this.#advanceSeq, seq);
    for (const mutation of mutations) this.#stage(mutation, seq);
    this.#schedule();
  }

  /**
   * Queue writes that are not covered by the event cursor (snapshot rows,
   * backfill pages). They are persisted but never move `persisted_seq`.
   */
  enqueueLocal(mutations: Mutation[]): void {
    for (const mutation of mutations) this.#stage(mutation, null);
    this.#schedule();
  }

  /**
   * Record that `seq` was applied without producing a mutation (unknown event
   * type, or an event fully covered by a snapshot waterline). The cursor still
   * has to reach it, otherwise a restart replays it forever.
   */
  advance(seq: number): void {
    assertSeq(seq, 'advance');
    this.#advanceSeq = Math.max(this.#advanceSeq, seq);
    this.#schedule();
  }

  /** True when there is data or a watermark waiting to be persisted. */
  hasWork(): boolean {
    return this.#queue.size > 0 || this.#advanceSeq > this.#lastUpTo;
  }

  /** Await an in-flight flush (used by tests and shutdown paths). */
  async idle(): Promise<void> {
    for (let round = 0; round < 1000; round += 1) {
      const current = this.#flushing;
      if (!current) return;
      try {
        await current;
      } catch {
        // `flushNow` never rejects; the queue keeps the work either way.
      }
      if (this.#flushing === current) await Promise.resolve();
    }
  }

  /**
   * Write everything that is currently queued (drains batch after batch).
   * Tests call this instead of waiting for the 200ms window; app lifecycles
   * call it on page hide / background (§6.4).
   */
  async flushNow(): Promise<FlushResult> {
    return this.#run(() => this.#drain());
  }

  /**
   * Write exactly one batch. Exposed for bounded flushes (page hide) and for
   * asserting the per-batch cursor clamp; `flushNow()` drains everything.
   */
  async flushOnce(): Promise<FlushResult> {
    return this.#run(() => this.#flushOnce());
  }

  #run(start: () => Promise<FlushResult>): Promise<FlushResult> {
    this.#clearTimer();
    if (this.#flushing) return Promise.resolve({ kind: 'busy' } as FlushResult);
    const run = start();
    this.#flushing = run;
    return run.finally(() => {
      this.#flushing = null;
      if (this.#running && this.hasWork()) this.#schedule();
    });
  }

  /* ------------------------------------------------------------- internals */

  async #drain(): Promise<FlushResult> {
    let last: FlushResult = { kind: 'idle' };
    // Bounded so a pathological producer cannot starve the event loop.
    for (let round = 0; round < 64; round += 1) {
      const result = await this.#flushOnce();
      if (result.kind === 'flushed') last = result;
      if (result.kind !== 'flushed' || !this.hasWork())
        return result.kind === 'idle' ? last : result;
    }
    return last;
  }

  async #flushOnce(): Promise<FlushResult> {
    const batch = this.#takeBatch();
    let upTo = this.#upToFor(batch);

    if (batch.length === 0) {
      // Control-only progress: the seq was applied but produced no mutation.
      if (this.#advanceSeq <= this.#lastUpTo) return { kind: 'idle' };
      upTo = this.#advanceSeq;
    }

    const target = upTo ?? this.#lastUpTo;

    const mutations: Mutation[] = batch.map((entry) => ({
      store: entry.store,
      key: entry.key,
      op: entry.op,
      ...(entry.op === 'put' ? { doc: entry.doc } : {}),
    }));

    try {
      await this.#view.commitEvents(mutations, target);
    } catch (error) {
      this.#stats.failures += 1;
      this.#stats.consecutive_failures += 1;
      const consecutive = this.#stats.consecutive_failures;
      if (consecutive >= this.#maxFailures && !this.#stats.degraded) {
        this.#stats.degraded = true;
        this.#onDegraded?.({ consecutive_failures: consecutive, error });
      }
      this.#schedule(this.#backoffDelay(consecutive));
      return { kind: 'failed', up_to: target, mutations: batch.length, error };
    }

    for (const entry of batch) {
      const key = queueKey(entry.store, entry.key);
      // A later write for the same (store, key) moved the entry to the back;
      // only drop it when the map still holds the exact object we wrote.
      if (this.#queue.get(key) === entry) this.#queue.delete(key);
    }

    this.#stats.batches += 1;
    this.#stats.mutations_written += mutations.length;
    this.#stats.consecutive_failures = 0;
    this.#stats.degraded = false;
    this.#lastUpTo = Math.max(this.#lastUpTo, target);
    this.#onPersisted?.(this.#lastUpTo);

    return { kind: 'flushed', up_to: this.#lastUpTo, mutations: mutations.length };
  }

  /**
   * Take a prefix of the queue, capped at `maxBatch` but never splitting the
   * mutations that share one event seq (they must land with the same cursor).
   */
  #takeBatch(): QueuedMutation[] {
    const batch: QueuedMutation[] = [];
    let lastSeq: number | null = null;
    for (const entry of this.#queue.values()) {
      if (batch.length >= this.#maxBatch) {
        if (entry.seq === null || lastSeq === null || entry.seq !== lastSeq) break;
      }
      batch.push(entry);
      if (entry.seq !== null) lastSeq = entry.seq;
    }
    return batch;
  }

  /**
   * §6.4: "flush 的 max_seq 不得越过队列中任何尚未写出的 mutation". The cursor
   * is clamped to `min(remaining seqs) - 1` so an out-of-order enqueue can only
   * make the watermark conservative, never optimistic.
   */
  #upToFor(batch: QueuedMutation[]): number | null {
    let batchMax: number | null = null;
    for (const entry of batch) {
      if (entry.seq === null) continue;
      batchMax = batchMax === null ? entry.seq : Math.max(batchMax, entry.seq);
    }
    if (batchMax === null) return null;

    const taken = new Set(batch);
    let remainingMin: number | null = null;
    for (const entry of this.#queue.values()) {
      if (entry.seq === null || taken.has(entry)) continue;
      remainingMin = remainingMin === null ? entry.seq : Math.min(remainingMin, entry.seq);
    }
    if (remainingMin !== null && remainingMin <= batchMax) return remainingMin - 1;
    return batchMax;
  }

  #stage(mutation: Mutation, seq: number | null): void {
    if (!mutation || typeof mutation !== 'object') {
      throw new Error('WriteBehind.enqueue: mutation must be an object');
    }
    if (mutation.op !== 'put' && mutation.op !== 'delete') {
      throw new Error(`WriteBehind.enqueue: unknown op "${String(mutation.op)}"`);
    }
    if (!mutation.key) {
      throw new Error(`WriteBehind.enqueue: ${mutation.store} mutation needs a key`);
    }
    if (mutation.op === 'put' && (!mutation.doc || typeof mutation.doc !== 'object')) {
      throw new Error(`WriteBehind.enqueue: ${mutation.store} put mutation needs a document`);
    }
    const key = queueKey(mutation.store, mutation.key);
    // Delete-then-set keeps insertion order == last-write order.
    const existing = this.#queue.get(key);
    if (existing) this.#queue.delete(key);
    this.#queue.set(key, {
      store: mutation.store,
      key: mutation.key,
      op: mutation.op,
      ...(mutation.op === 'put' ? { doc: mutation.doc } : {}),
      seq,
    });
  }

  #backoffDelay(consecutiveFailures: number): number {
    const exponent = Math.max(0, consecutiveFailures - 1);
    return Math.min(this.#backoffBaseMs * 2 ** exponent, this.#backoffMaxMs);
  }

  #schedule(delay = this.#intervalMs): void {
    if (!this.#running || this.#timerHandle !== null) return;
    this.#timerHandle = this.#timer.setTimeout(() => {
      this.#timerHandle = null;
      void this.flushNow();
    }, delay);
  }

  #clearTimer(): void {
    if (this.#timerHandle === null) return;
    this.#timer.clearTimeout(this.#timerHandle);
    this.#timerHandle = null;
  }
}

function queueKey(store: StoreName, key: string): string {
  return `${store}\u0000${key}`;
}

function assertSeq(seq: number, method: string): void {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`WriteBehind.${method}: seq must be a non-negative integer`);
  }
}
