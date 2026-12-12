import { EventApplier, cursorFromDoc } from './event-apply';
import type { ApplyResult } from './event-apply';
import { isNonCoreAgentRow } from '../domain/agent-class';
import type { AgentClassMap } from '../domain/agent-class';
import type { HostStorage } from '../domain/ports';
import type { CursorMode, Mutation, StoreName } from '../domain/types';

/**
 * sync-engine (application layer, order 2) — §5.3, §5.4, §5.8.
 *
 * One job: drive `EventApplier` from a transport, and own the *recovery* state
 * machine around it. It never renders and never owns platform APIs; the three
 * side effects a real client needs are injected:
 *
 *   - `replay(since)` — re-open `events(since)` (strategy A);
 *   - `rebuild(req)`  — list sessions + snapshot the open session (strategy B);
 *   - `loadOlder()`   — REST page for history depth (strategy C, never a cursor
 *                       repair).
 *
 * Rules implemented here:
 *   §5.8  `start()` sets `applied_seq := persisted_seq` from `stream_cursors`.
 *   §5.3  `buffered` (a gap) stores the frame, bumps `gap_count` and starts a
 *         recovery; `deferred` (rebuild in progress) stores the frame; `shared`
 *         and `duplicate` change nothing.
 *   §5.4  `gap_span <= replayMax (200)` → replay, otherwise → global rebuild.
 *         A replay that still leaves the stream non-contiguous escalates to a
 *         rebuild ("A 失败 → B").
 *   §5.4B `rebuild-required` / `resync` / epoch change → `startRebuild()`, then
 *         `anchor = max(resync.latest, snapshot.last_seq)`, then the list and
 *         snapshot are committed **with the cursor** in one `commitEvents`, then
 *         frames that arrived during the rebuild are re-applied and only those
 *         `> anchor` survive.
 *   §5.4C backfill writes rows through `enqueueLocal`: history depth grows while
 *         `applied_seq` stays where it was.
 *
 * Observability: `mode` (`live | recovering | rebuilding`, taken from the
 * applier so it cannot drift) and `stats { gap_count, recovery_ms, strategy }`.
 */

export type RecoveryStrategy = 'replay' | 'global_rebuild' | null;

export type RebuildReason =
  | 'gap_too_large'
  | 'gap_unrecoverable'
  | 'buffer_overflow'
  | 'replay_incomplete'
  | 'resync'
  | 'epoch_changed';

export type FeedOutcome =
  | 'applied'
  | 'duplicate'
  | 'shared'
  | 'hello'
  | 'quarantined'
  | 'buffered'
  | 'recovered'
  | 'deferred'
  | 'rebuild';

/** Init payload handed to `createApplier` once the durable cursor is read. */
export interface ApplierInit {
  appliedSeq: number;
  persistedSeq: number;
  rebuildEpoch: number;
  serverId: string | null;
}

export interface ReplayRequest {
  /** Replay strictly after this seq (`events(since=...)`). */
  since: number;
  reason: 'gap';
}

export type ReplayFn = (request: ReplayRequest) => Promise<ReadonlyArray<unknown> | void>;

export interface ResyncInfo {
  since: number;
  latest: number;
}

export interface RebuildRequest {
  reason: RebuildReason;
  /** Present for a server-announced `resync.required` (§5.4 B). */
  resync?: ResyncInfo | null;
}

export interface RebuildSnapshot {
  session_id: string;
  last_seq: number;
  session?: Record<string, unknown> | null;
  messages?: Array<Record<string, unknown>>;
  parts?: Array<Record<string, unknown>>;
}

export interface RebuildResult {
  /** Full session list (`GET /api/sessions`, all pages). */
  sessions: Array<Record<string, unknown>>;
  /** Snapshot of the currently open session, if any. */
  snapshot?: RebuildSnapshot | null;
  /** Server's `resync.latest`, when the rebuild was announced by a resync. */
  latest?: number | null;
}

export type RebuildFn = (request: RebuildRequest) => Promise<RebuildResult>;

export interface BackfillPage {
  session_id: string;
  messages?: Array<Record<string, unknown>>;
  parts?: Array<Record<string, unknown>>;
  has_more?: boolean;
  oldest_seq?: number | null;
}

export type LoadOlderFn = (
  sessionId: string,
  cursor?: string,
) => Promise<BackfillPage | null | undefined>;

/**
 * What sync-engine needs from storage: the cursor and a session scan. Taken from
 * the host view, so the engine can never be handed a base port (which has no
 * data methods at all in slice 0+).
 */
export type SyncEngineStore = Pick<HostStorage, 'getCursor' | 'scan'>;

/** The persistence path: `write-behind` in production, a fake in tests. */
export interface WriteSink {
  enqueue(mutations: Mutation[], seq: number): void;
  enqueueLocal(mutations: Mutation[]): void;
  advance(seq: number): void;
  flushNow(): Promise<{ kind: string }>;
  /**
   * T627: rows the sink's storage parked instead of writing. Optional so a
   * test fake that has no such counter simply omits it (reported as zero).
   */
  quarantine?(): { dropped_total: number; dropped_by_reason: Record<string, number>; last_error: string | null };
}

export interface SyncEngineOptions {
  accountId: string;
  store: SyncEngineStore;
  sink: WriteSink;
  createApplier: (init: ApplierInit) => EventApplier;
  replay?: ReplayFn;
  rebuild?: RebuildFn;
  loadOlder?: LoadOlderFn;
  /**
   * T729 (§9.3 / §v2.1-1): the agent directory, asked **once per rebuild** so a
   * catalogue that lands after boot is still seen. Returns `null` when the
   * directory is unknown (no `/api/agents`, or no row declares a transport).
   *
   * A rebuild with an unknown directory is **refused** (throws): its "not in
   * the list ⇒ deleted" inference cannot tell an offline agent's sessions from
   * sessions the user deleted, and the tombstone cascade deletes their bodies
   * for good. The catalogue is built by the web layer and injected here — the
   * package never invents one.
   */
  agentClasses?: () => AgentClassMap | null;
  /** §5.4 A: gaps up to this many seqs are replayed instead of rebuilt. */
  replayMax?: number;
  /** Monotonic ms clock for `recovery_ms`. */
  now?: () => number;
  /** Wall clock for projected `updated_at` values during a rebuild. */
  nowIso?: () => string;
}

export interface SyncStats {
  gap_count: number;
  recovery_ms: number | null;
  strategy: RecoveryStrategy;
  applied: number;
  duplicates: number;
  replays: number;
  rebuilds: number;
  backfills: number;
  deferred: number;
  last_error: string | null;
  /**
   * Frame-level quarantine from `event-apply` (§5.1): shapes that failed
   * `validateFrame`. Diagnostics only — never a data source.
   */
  quarantined: number;
  /**
   * Write-level parking (T627): rows the storage refused to persist (invalid
   * timestamp / unserializable). The cursor still advanced; these entities are
   * absent locally until the next snapshot/resync repairs them.
   */
  dropped_total: number;
  dropped_by_reason: Record<string, number>;
  /** Fixed-format last parking line, or `null`. */
  dropped_last_error: string | null;
}

export interface SyncStartResult {
  applied_seq: number;
  persisted_seq: number;
  rebuild_epoch: number;
  mode: CursorMode;
}

export const SYNC_DEFAULTS = { replayMax: 200 } as const;

interface GapState {
  from: number;
  to: number;
  startedAt: number;
}

export class SyncEngine {
  readonly #accountId: string;
  readonly #store: SyncEngineStore;
  readonly #sink: WriteSink;
  readonly #createApplier: (init: ApplierInit) => EventApplier;
  readonly #replay?: ReplayFn;
  readonly #rebuild?: RebuildFn;
  readonly #loadOlder?: LoadOlderFn;
  readonly #agentClasses?: () => AgentClassMap | null;
  readonly #replayMax: number;
  readonly #now: () => number;
  readonly #nowIso: () => string;

  #applier: EventApplier | null = null;
  #gap: GapState | null = null;
  #recovering = false;
  #rebuilding: Promise<void> | null = null;

  /** Frames seen while a gap was open; re-injected after a rebuild (§5.4 B 7). */
  readonly #pending = new Map<number, unknown>();
  /** Frames dropped by the applier while rebuilding; re-injected afterwards. */
  readonly #deferred = new Map<number, unknown>();

  #stats = {
    gap_count: 0,
    recovery_ms: null as number | null,
    strategy: null as RecoveryStrategy,
    applied: 0,
    duplicates: 0,
    replays: 0,
    rebuilds: 0,
    backfills: 0,
    deferred: 0,
    last_error: null as string | null,
  };

  constructor(options: SyncEngineOptions) {
    this.#accountId = options.accountId;
    this.#store = options.store;
    this.#sink = options.sink;
    this.#createApplier = options.createApplier;
    this.#replay = options.replay;
    this.#rebuild = options.rebuild;
    this.#loadOlder = options.loadOlder;
    this.#agentClasses = options.agentClasses;
    this.#replayMax = options.replayMax ?? SYNC_DEFAULTS.replayMax;
    this.#now = options.now ?? (() => Date.now());
    this.#nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  get started(): boolean {
    return this.#applier !== null;
  }

  get applier(): EventApplier | null {
    return this.#applier;
  }

  get mode(): CursorMode {
    return this.#applier?.cursor.mode ?? 'live';
  }

  get stats(): SyncStats {
    const drops = this.#sink.quarantine?.();
    return {
      gap_count: this.#stats.gap_count,
      recovery_ms: this.#stats.recovery_ms,
      strategy: this.#stats.strategy,
      applied: this.#stats.applied,
      duplicates: this.#stats.duplicates,
      replays: this.#stats.replays,
      rebuilds: this.#stats.rebuilds,
      backfills: this.#stats.backfills,
      deferred: this.#stats.deferred,
      last_error: this.#stats.last_error,
      quarantined: this.#applier?.stats.quarantined ?? 0,
      dropped_total: drops?.dropped_total ?? 0,
      dropped_by_reason: drops?.dropped_by_reason ?? {},
      dropped_last_error: drops?.last_error ?? null,
    };
  }

  /**
   * §5.8: `applied_seq := persisted_seq`. The applier is built only once the
   * durable cursor is known, so a restart never re-applies what is on disk and
   * never skips what is not.
   */
  async start(): Promise<SyncStartResult> {
    if (this.#applier) return this.#snapshot();
    const cursor = await this.#store.getCursor();
    const restored = cursorFromDoc(cursor);
    this.#applier = this.#createApplier({
      appliedSeq: restored.appliedSeq,
      persistedSeq: restored.persistedSeq,
      rebuildEpoch: cursor?.rebuild_epoch ?? 0,
      serverId: cursor?.server_id ?? null,
    });
    return this.#snapshot();
  }

  /** Feed one decoded frame. Safe to call without `await` from a socket loop. */
  async feed(input: unknown): Promise<FeedOutcome> {
    this.#requireApplier();
    const result = this.#applyOnce(input);
    return this.#handle(input, result);
  }

  /** A `resync.required { since, latest }` arrived: strategy B, never a patch. */
  async resync(info: ResyncInfo): Promise<FeedOutcome> {
    this.#requireApplier();
    await this.#globalRebuild({ reason: 'resync', resync: info });
    return 'rebuild';
  }

  /**
   * Strategy C (§5.4): grow history depth via `loadOlder`. Never moves the
   * cursor — a backfilled page is local data, not event coverage.
   */
  async backfill(
    sessionId: string,
    cursor?: string,
  ): Promise<{ written: number; has_more: boolean }> {
    if (!this.#loadOlder) throw new Error('sync-engine: backfill needs a loadOlder callback');
    this.#requireApplier();
    const page = await this.#loadOlder(sessionId, cursor);
    if (!page) return { written: 0, has_more: false };

    const mutations: Mutation[] = [];
    for (const row of page.messages ?? []) {
      const id = text(row.id);
      if (!id) continue;
      mutations.push(
        this.#doc('messages', id, row, toSeq(row.seq ?? row.server_seq ?? 0), {
          session_id: text(row.session_id) ?? sessionId,
        }),
      );
    }
    for (const row of page.parts ?? []) {
      const id = text(row.id);
      if (!id) continue;
      mutations.push(
        this.#doc('parts', id, row, toSeq(row.server_seq ?? 0), {
          session_id: text(row.session_id) ?? sessionId,
        }),
      );
    }
    if (page.oldest_seq !== undefined && page.oldest_seq !== null) {
      const existing = await this.#store
        .scan<Record<string, unknown>>('history', { equals: { session_id: sessionId } })
        .catch(() => [] as Array<Record<string, unknown>>);
      const current = existing[0] ?? { session_id: sessionId };
      mutations.push(
        this.#doc('history', sessionId, { ...current, session_id: sessionId }, 0, {
          oldest_seq: page.oldest_seq,
          has_more: page.has_more ? 1 : 0,
        }),
      );
    }
    if (mutations.length > 0) this.#sink.enqueueLocal(mutations);
    await this.#sink.flushNow();
    this.#stats.backfills += 1;
    return { written: mutations.length, has_more: !!page.has_more };
  }

  /* -------------------------------------------------------------- internals */

  #snapshot(): SyncStartResult {
    const cursor = this.#requireApplier().cursor;
    return {
      applied_seq: cursor.applied_seq,
      persisted_seq: cursor.persisted_seq,
      rebuild_epoch: cursor.rebuild_epoch,
      mode: cursor.mode,
    };
  }

  #requireApplier(): EventApplier {
    if (!this.#applier) throw new Error('sync-engine: start() has not been called');
    return this.#applier;
  }

  /**
   * T729 (§v2.1-1): the rebuild's directory, or a refusal.
   *
   * Unknown ⇒ throw, never "assume every row is core": that assumption turns a
   * missing `/api/agents` into a batch tombstone of every offline agent
   * session. The caller degrades (the web boot treats a throwing `feed()` as
   * one `feed-failed` and stops reading from the local database) — no rebuild
   * is better than a wrong one.
   */
  #requireAgentClasses(): AgentClassMap {
    const classes = this.#agentClasses?.() ?? null;
    if (!classes) {
      throw new Error(
        'sync-engine: refusing to rebuild without an agent catalogue (agentClasses); ' +
          'a missing directory cannot tell an offline agent’s sessions from deleted ones',
      );
    }
    return classes;
  }

  /** Push + bookkeeping shared by live frames and replayed frames. */
  #applyOnce(frame: unknown): ApplyResult {
    const applier = this.#requireApplier();
    const result = applier.push(frame);
    if (result.kind === 'applied') {
      this.#stats.applied += 1;
      if (result.mutations.length > 0) this.#sink.enqueue(result.mutations, result.applied_seq);
      else this.#sink.advance(result.applied_seq);
    }
    return result;
  }

  async #handle(frame: unknown, result: ApplyResult): Promise<FeedOutcome> {
    switch (result.kind) {
      case 'applied': {
        if (this.#gap && this.#requireApplier().cursor.applied_seq >= this.#gap.to + 1) {
          this.#finishRecovery('replay');
        }
        return 'applied';
      }

      case 'duplicate':
        this.#stats.duplicates += 1;
        return 'duplicate';

      case 'shared':
        // §5.2: shared frames never advance the cursor, never enter dedupe.
        return 'shared';

      case 'quarantined':
        return 'quarantined';

      case 'hello':
        if (result.rebuild_required) {
          await this.#globalRebuild({ reason: 'epoch_changed' });
          return 'rebuild';
        }
        return 'hello';

      case 'deferred':
        this.#deferred.set(result.seq, frame);
        this.#stats.deferred += 1;
        return 'deferred';

      case 'buffered': {
        this.#pending.set(result.seq, frame);
        this.#openGap(result.gap);
        return this.#outcomeAfterRecovery(await this.#recover());
      }

      case 'rebuild-required': {
        this.#pending.set(seqOf(frame) ?? result.gap.to, frame);
        this.#openGap(result.gap);
        await this.#globalRebuild({ reason: 'buffer_overflow' });
        return 'rebuild';
      }
    }
  }

  /** Counts gap *episodes*: every frame buffered behind one gap shares it. */
  #openGap(gap: { from: number; to: number }): void {
    if (this.#gap) return;
    this.#gap = { from: gap.from, to: gap.to, startedAt: this.#now() };
    this.#stats.gap_count += 1;
  }

  #outcomeAfterRecovery(strategy: RecoveryStrategy): FeedOutcome {
    if (strategy === 'global_rebuild') return 'rebuild';
    if (strategy === 'replay') return 'recovered';
    return this.#requireApplier().cursor.mode === 'live' ? 'recovered' : 'buffered';
  }

  /**
   * Strategy decision (§5.4 table) — replay first, rebuild when hopeless.
   * Returns the strategy that actually ran (null when another recovery owns it).
   */
  async #recover(): Promise<RecoveryStrategy> {
    if (this.#recovering || !this.#gap) return null;
    const gap = this.#gap;
    const span = gap.to - gap.from + 1;

    this.#recovering = true;
    try {
      if (!this.#replay || span > this.#replayMax) {
        await this.#globalRebuild({
          reason: span > this.#replayMax ? 'gap_too_large' : 'gap_unrecoverable',
        });
        return 'global_rebuild';
      }

      const since = this.#requireApplier().cursor.applied_seq;
      const frames = (await this.#replay({ since, reason: 'gap' })) ?? [];
      this.#stats.replays += 1;
      for (const frame of sortFrames(frames)) this.#applyOnce(frame);

      // A nested rebuild (buffer overflow while the replay was in flight) has
      // already resolved the gap and recorded its own strategy.
      if (!this.#gap) return this.#stats.strategy;

      const stillOpen = this.#gap;
      if (this.#requireApplier().cursor.applied_seq < stillOpen.to + 1) {
        // "A 失败 → B": the replay did not close the gap.
        await this.#globalRebuild({ reason: 'replay_incomplete' });
        return 'global_rebuild';
      }
      this.#finishRecovery('replay');
      return 'replay';
    } catch (error) {
      this.#stats.last_error = describe(error);
      throw error;
    } finally {
      this.#recovering = false;
    }
  }

  #finishRecovery(strategy: RecoveryStrategy, startedAt?: number): void {
    const gap = this.#gap;
    this.#stats.strategy = strategy;
    const since = startedAt ?? gap?.startedAt;
    if (since !== undefined) this.#stats.recovery_ms = Math.max(0, this.#now() - since);
    this.#gap = null;
    this.#pending.clear();
  }

  async #globalRebuild(request: RebuildRequest): Promise<void> {
    if (!this.#rebuild) throw new Error('sync-engine: rebuild needs a rebuild callback');
    if (this.#rebuilding) {
      await this.#rebuilding;
      return;
    }
    // T729 (§9.3): the directory check happens **before** `startRebuild()` so a
    // refusal costs no state: the epoch is not bumped, the applier is not
    // paused, the cursor does not move, and no `deleted: 1` is ever written.
    // (The check is repeated at the top of `#rebuildMutations`, which is the
    // ADR's named location; this one only makes the refusal cheap.)
    try {
      this.#requireAgentClasses();
    } catch (error) {
      // Observable like every other recovery failure, then refused out loud.
      this.#stats.last_error = describe(error);
      throw error;
    }
    const startedAt = this.#gap?.startedAt ?? this.#now();
    this.#stats.strategy = 'global_rebuild';

    // §5.4 B step 1: bump the rebuild epoch, drop dedupe + buffer, pause apply.
    // Done synchronously so frames arriving right after this call are deferred.
    this.#requireApplier().startRebuild();

    const run = this.#runRebuild(request, startedAt);
    this.#rebuilding = run;
    try {
      await run;
    } catch (error) {
      this.#stats.last_error = describe(error);
      throw error;
    } finally {
      this.#rebuilding = null;
    }
  }

  async #runRebuild(request: RebuildRequest, startedAt: number): Promise<void> {
    if (!this.#rebuild) throw new Error('sync-engine: rebuild needs a rebuild callback');
    const data = await this.#rebuild(request);

    const latest = toSeq(request.resync?.latest ?? data.latest ?? 0);
    const snapshotSeq = toSeq(data.snapshot?.last_seq ?? 0);
    // §5.4 B step 3: F1 guarantees everything up to `last_seq` is in the snapshot.
    const anchor = Math.max(latest, snapshotSeq, 0);

    const mutations = await this.#rebuildMutations(data, anchor);
    if (mutations.length > 0) this.#sink.enqueue(mutations, anchor);
    else this.#sink.advance(anchor);

    // §5.4 B step 6: list + snapshot + cursor anchor in one commit.
    const flushed = await this.#sink.flushNow();
    if (flushed.kind !== 'flushed' && flushed.kind !== 'idle') {
      throw new Error(`sync-engine: rebuild commit failed (${flushed.kind})`);
    }
    this.#requireApplier().finishRebuild(anchor);
    this.#stats.rebuilds += 1;

    // §5.4 B step 7: re-apply whatever arrived during the rebuild; only frames
    // above the anchor survive (`seq <= anchor` is now stale by cursor).
    const replayed = sortFrames([...this.#deferred.values(), ...this.#pending.values()]);
    this.#deferred.clear();
    this.#pending.clear();
    this.#gap = null;
    for (const frame of replayed) this.#applyOnce(frame);
    await this.#sink.flushNow();

    this.#stats.strategy = 'global_rebuild';
    this.#stats.recovery_ms = Math.max(0, this.#now() - startedAt);
  }

  /**
   * §5.4 B steps 2/5: sessions present in the list are upserted, local sessions
   * that disappeared are tombstoned, and the snapshot becomes canonical with
   * `server_seq = anchor`.
   *
   * T729 (§9.3) — **the rebuild has no delete authority over agent rows.** An
   * offline agent does not list its sessions, so "disappeared" cannot be read
   * as "deleted": a non-core agent row is downgraded to `local_state:
   * 'replicas'` (still `deleted: 0`) and keeps its body. Core rows are
   * tombstoned exactly as before.
   */
  async #rebuildMutations(data: RebuildResult, anchor: number): Promise<Mutation[]> {
    // §v2.1-1: without the directory every row would have to be assumed core,
    // which is precisely the tombstone-everything bug this gate exists for.
    const classes = this.#requireAgentClasses();
    const mutations: Mutation[] = [];
    const listed = new Set<string>();

    for (const row of data.sessions ?? []) {
      const id = text(row.id);
      if (!id) continue;
      listed.add(id);
      mutations.push(this.#doc('sessions', id, row, anchor));
    }

    const localSessions = await this.#store.scan<Record<string, unknown>>('sessions');
    for (const row of localSessions) {
      const id = text(row.id);
      if (!id || listed.has(id)) continue;
      if (!isNonCoreAgentRow(row, classes)) {
        mutations.push(this.#doc('sessions', id, { id, deleted: 1 }, anchor));
        continue;
      }
      // §9.3 precedence: a live frame > an explicit `session.deleted` > this
      // inference. A row that already carries a tombstone was deleted by the
      // user, so the inference leaves it alone (it must not resurrect it, and
      // it must not dress the tombstone up as a `replicas` copy).
      if (typeof row.deleted === 'number' && row.deleted === 1) continue;
      // Passing the row itself is what keeps `deleted: 0` (`#doc` copies a
      // numeric `row.deleted`); only the state field changes. `local_state`
      // is the "this body is a local-only copy" mark S2/S3 read.
      mutations.push(this.#doc('sessions', id, { ...row, local_state: 'replicas' }, anchor));
    }

    const snapshot = data.snapshot;
    if (snapshot) {
      const sessionId = text(snapshot.session_id);
      if (sessionId) {
        if (snapshot.session) {
          const id = text(snapshot.session.id) ?? sessionId;
          listed.add(id);
          mutations.push(this.#doc('sessions', id, snapshot.session, anchor));
        }
        for (const row of snapshot.messages ?? []) {
          const id = text(row.id);
          if (!id) continue;
          mutations.push(
            this.#doc('messages', id, row, anchor, {
              session_id: text(row.session_id) ?? sessionId,
            }),
          );
        }
        for (const row of snapshot.parts ?? []) {
          const id = text(row.id);
          if (!id) continue;
          mutations.push(
            this.#doc('parts', id, row, anchor, {
              session_id: text(row.session_id) ?? sessionId,
            }),
          );
        }
        mutations.push(
          this.#doc('history', sessionId, { session_id: sessionId }, anchor, {
            snapshot_seq: anchor,
            stale: 0,
            stale_after: null,
          }),
        );
      }
    }

    return mutations;
  }

  #doc(
    store: StoreName,
    key: string,
    row: Record<string, unknown>,
    seq: number,
    extra: Record<string, unknown> = {},
  ): Mutation {
    const updatedAt = text(row.updated_at) ?? this.#nowIso();
    return {
      store,
      key,
      op: 'put',
      doc: {
        ...row,
        id: text(row.id) ?? key,
        account_id: this.#accountId,
        rev: seq,
        server_seq: seq,
        deleted: typeof row.deleted === 'number' ? row.deleted : 0,
        updated_at: updatedAt,
        ...extra,
      },
    };
  }
}

/* ------------------------------------------------------------------ helpers */

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function toSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function seqOf(frame: unknown): number | null {
  if (!frame || typeof frame !== 'object') return null;
  const seq = (frame as { seq?: unknown }).seq;
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
}

function sortFrames(frames: ReadonlyArray<unknown>): unknown[] {
  return [...frames].sort((a, b) => (seqOf(a) ?? 0) - (seqOf(b) ?? 0));
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
