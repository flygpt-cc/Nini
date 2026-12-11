/**
 * The phone's **local event projection** (T664).
 *
 * `src/local/` fills the encrypted cache by back-fill and the write seam, but it
 * deliberately does not consume the event stream (see `local/boot.ts`). That
 * leaves a hole with a very specific shape:
 *
 *   - the app's resume cursor (`StoreProvider.seqRef`) lives in memory and is
 *     reset to 0 when the connection is torn down;
 *   - the local applier's cursor (`stream_cursors.applied_seq`) is durable;
 *   - after a long offline period the server's replay window no longer reaches
 *     back to the local cursor, so the next frame arrives with
 *     `seq > applied_seq + 1` — a **gap**.
 *
 * Without a recovery path the applier buffers that frame and every frame after
 * it (`classifySeq` → `gap`), so the projected cache silently freezes for the
 * rest of the session even after the socket is healthy again. This module is
 * the missing recovery path: on a gap it asks the caller for a **snapshot**
 * (the existing `GET /api/sessions/:id/snapshot` + session list read), writes
 * it, re-anchors the cursor past the gap and keeps following live frames.
 *
 * ## What is reused, what is new
 *
 * `EventApplier` (from `@nini/client-data`) still owns every ordering rule:
 * dedupe, shared frames, snapshot waterlines, gap classification. It is the
 * tested, platform-independent core. This module only owns the *recovery*:
 *
 *   1. **Gap → snapshot rebuild.** A `buffered` / `rebuild-required` result
 *      means "the frames behind this one are gone"; we fetch a snapshot and
 *      write it with the anchor in one `commitEvents` (data + cursor atomic).
 *   2. **Idempotent rebuild.** Rows are upserted by business key, so fetching
 *      the same snapshot twice does not duplicate a row. Rows covered by a
 *      **pending outbox write** are not written at all — the user's optimistic
 *      row (a rename the server has not acknowledged yet) survives the rebuild;
 *      `seam.ackWrite`/`rejectWrite` settle it later, exactly as before.
 *   3. **No rebuild loop.** A rebuild that does not take the cursor past the
 *      gap is counted; after `maxConsecutiveRebuilds` (default 2) without a
 *      single applied frame the projection enters `stalled` instead of asking
 *      for another snapshot. `resume()` clears it (a manual/foreground retry).
 *   4. **Observability.** One structured line per rebuild — old seq, new seq,
 *      rows written, gap bounds, reason — plus one when the loop guard trips.
 *      "Why did this phone stop updating?" is answerable from `logcat`.
 *
 * ## Boundary
 *
 * No transport, no HTTP, no React, no timers. `rebuild` is injected so the
 * store can reuse the same read path the screen already uses, and a test can
 * hand over a three-line fake "server window".
 */

import { LOCAL_META_KEY } from '../local/seam';
import {
  EventApplier,
  cursorFromDoc,
  isTombstone,
  type HostStorage,
  type Mutation,
  type OutboxEntry,
  type StoreName,
} from '@nini/client-data';

/* ---------------------------------------------------------------------- types */

/** A discontinuity between the local cursor and the server's replay window. */
export interface ProjectionGap {
  /** First seq the server no longer has (local `applied_seq + 1`). */
  from: number;
  /** The arrived seq that revealed the gap (`from`..`to` are missing). */
  to: number;
}

export type ProjectionRebuildReason = 'gap' | 'resync' | 'buffer-overflow' | 'epoch-changed';

export interface ProjectionRebuildRequest {
  reason: ProjectionRebuildReason;
  /** `null` for an epoch change (no specific range is known). */
  gap: ProjectionGap | null;
  /**
   * The session the frame that revealed the gap belongs to. The callback
   * snapshots this session (the store may prefer the open one when it is the
   * same). `null` when the frame carries no session.
   */
  session_id: string | null;
  /** `resync.required.latest` when the service announced the range itself. */
  latest: number | null;
}

/** A session snapshot, shaped like `GET /api/sessions/:id/snapshot`. */
export interface ProjectionSnapshot {
  session_id: string;
  /** The snapshot's waterline: everything `<= last_seq` is in the rows below. */
  last_seq: number;
  session?: Record<string, unknown> | null;
  /** Messages may carry inline `parts` (the REST history shape). */
  messages?: Array<Record<string, unknown>>;
  parts?: Array<Record<string, unknown>>;
}

export interface ProjectionRebuildResult {
  /**
   * The **unfiltered** session list (all pages, pinned rows included). Sessions
   * this phone holds but the list does not are tombstoned, so a rebuild that
   * follows a deletion does not resurrect a row.
   */
  sessions?: Array<Record<string, unknown>>;
  snapshot?: ProjectionSnapshot | null;
  /** `resync.latest`, when the caller knows the server's newest seq. */
  latest?: number | null;
  /**
   * `false` = the list is **not** exhaustive (paging stopped early, or the
   * service did not report its pinned block), so a local session missing from
   * it is *unknown*, not deleted. Tombstoning is skipped in that case — a stale
   * row is recoverable, deleting a live conversation is not.
   */
  complete?: boolean;
}

export type ProjectionRebuildFn = (
  request: ProjectionRebuildRequest,
) => Promise<ProjectionRebuildResult>;

export type ProjectionOutcome =
  | 'applied'
  | 'duplicate'
  | 'shared'
  | 'hello'
  | 'quarantined'
  | 'deferred'
  | 'rebuilt'
  | 'stalled';

export type ProjectionMode = 'idle' | 'live' | 'rebuilding' | 'stalled';

/**
 * The structured log. One object per event; the default sink prints
 * `[nini-sync] {json}` so a release build's logcat carries the whole story
 * without a debugger.
 */
export type ProjectionLogEvent =
  | {
      event: 'projection.gap';
      gap_from: number | null;
      gap_to: number | null;
      applied_seq: number;
      /** 1 = first attempt for this gap streak, 2 = second, … */
      attempt: number;
      session_id: string | null;
    }
  | {
      event: 'projection.rebuild';
      reason: ProjectionRebuildReason;
      gap_from: number | null;
      gap_to: number | null;
      /** The local cursor before the rebuild (`applied_seq`). */
      old_seq: number;
      /** The cursor the snapshot re-anchored to. */
      new_seq: number;
      /** Rows actually written (pending outbox rows excluded). */
      rows: number;
      /** Rows the callback offered before outbox protection. */
      offered: number;
      sessions: number;
      /** 1-based rebuild counter for this projection instance. */
      rebuild: number;
      session_id: string | null;
    }
  | {
      event: 'projection.stalled';
      reason: 'rebuild-loop' | 'rebuild-failed';
      gap_from: number | null;
      gap_to: number | null;
      applied_seq: number;
      rebuilds: number;
      error?: string;
    };

export type ProjectionLogSink = (event: ProjectionLogEvent) => void;

export interface LocalProjectionOptions {
  /** The **host view** the projection writes through (never the base port). */
  storage: HostStorage;
  /** `account_id` stamped on projected documents. Defaults to `'mobile'`. */
  accountId?: string;
  /** Fetch the list + snapshot that repair a gap. Injected (no transport here). */
  rebuild: ProjectionRebuildFn;
  /** Clock for projected `updated_at`; injectable so tests are deterministic. */
  now?: () => string;
  /**
   * Structured sink; defaults to `console.log('[nini-sync] ' + JSON)` — one
   * console line, which is exactly what a release build's logcat carries.
   */
  log?: ProjectionLogSink;
  /**
   * Rebuilds allowed without an applied frame in between. A cap (not a delay)
   * because each attempt costs a list + snapshot round trip: two is the point
   * where "this is not transient" is a fair conclusion.
   */
  maxConsecutiveRebuilds?: number;
  /** Gap-buffer cap; overflow escalates straight to a rebuild. Default 512. */
  bufferLimit?: number;
}

export interface ProjectionStats {
  mode: ProjectionMode;
  applied_seq: number;
  persisted_seq: number;
  rebuilds: number;
  consecutive_rebuilds: number;
  buffer_size: number;
}

/* ----------------------------------------------------------------- constants */

export const PROJECTION_DEFAULTS = {
  maxConsecutiveRebuilds: 2,
  bufferLimit: 512,
} as const;

/** Documents kept for synchronous merge resolution (≈ a few turns of parts). */
const DOC_MIRROR_LIMIT = 4096;

const DEFAULT_LOG: ProjectionLogSink = (event) => {
  // One line, machine-parseable, never contains row contents.
  console.log(`[nini-sync] ${JSON.stringify(event)}`);
};

/* ------------------------------------------------------------------- helpers */

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function docKeyOf(store: StoreName | string, key: string): string {
  return `${store}\u0000${key}`;
}

/**
 * The session ids a frame refers to. `part.updated` / deltas carry the session
 * on the envelope; REST-shaped `message.*` frames may only carry it inside
 * `data.message`.
 */
function sessionIdsOf(frame: unknown): string[] {
  const f = record(frame);
  if (!f) return [];
  const data = record(f.data);
  const ids: string[] = [];
  const push = (value: unknown): void => {
    const id = text(value);
    if (id && !ids.includes(id)) ids.push(id);
  };
  push(f.session);
  push(data?.session);
  push(data?.session_id);
  const message = record(data?.message);
  push(message?.session);
  push(message?.session_id);
  return ids;
}

function frameTypeOf(frame: unknown): string | null {
  return text(record(frame)?.type);
}

/* --------------------------------------------------------------------- class */

export class LocalProjection {
  readonly #storage: HostStorage;
  readonly #accountId: string;
  readonly #rebuild: ProjectionRebuildFn;
  readonly #now: () => string;
  readonly #log: ProjectionLogSink;
  readonly #maxRebuilds: number;
  readonly #bufferLimit: number;

  #applier: EventApplier | null = null;
  #starting: Promise<void> | null = null;
  #mode: ProjectionMode = 'idle';
  /** Serialises `feed`/`start` so two frames can never mutate the applier at once. */
  #queue: Promise<unknown> = Promise.resolve();
  #consecutive = 0;
  #rebuilds = 0;

  /**
   * The synchronous document mirror `EventApplier`'s `resolveDoc` needs for
   * *merge* events (`part.delta`, `message.completed`, `turn.finished`).
   * Populated precisely — the one document a frame needs is preloaded — and
   * never by scanning a whole session, so memory stays proportional to the
   * active rows rather than to history.
   */
  readonly #docs = new Map<string, Record<string, unknown>>();

  constructor(options: LocalProjectionOptions) {
    this.#storage = options.storage;
    this.#accountId = options.accountId ?? 'mobile';
    this.#rebuild = options.rebuild;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#log = options.log ?? DEFAULT_LOG;
    this.#maxRebuilds = Math.max(
      1,
      options.maxConsecutiveRebuilds ?? PROJECTION_DEFAULTS.maxConsecutiveRebuilds,
    );
    this.#bufferLimit = Math.max(
      1,
      options.bufferLimit ?? PROJECTION_DEFAULTS.bufferLimit,
    );
  }

  get started(): boolean {
    return this.#applier !== null;
  }

  get mode(): ProjectionMode {
    return this.#mode;
  }

  get appliedSeq(): number {
    return this.#applier?.cursor.applied_seq ?? 0;
  }

  get stats(): ProjectionStats {
    return {
      mode: this.#mode,
      applied_seq: this.appliedSeq,
      persisted_seq: this.#applier?.cursor.persisted_seq ?? 0,
      rebuilds: this.#rebuilds,
      consecutive_rebuilds: this.#consecutive,
      buffer_size: this.#applier?.stats.buffer_size ?? 0,
    };
  }

  /**
   * Read the durable cursor and build the applier. `applied := persisted`, so a
   * restart never re-applies what is already on disk and never skips what is
   * not (§5.8).
   */
  async start(): Promise<void> {
    if (this.#applier) return;
    if (!this.#starting) {
      this.#starting = (async () => {
        const cursor = await this.#storage.getCursor();
        const restored = cursorFromDoc(cursor);
        this.#applier = new EventApplier({
          appliedSeq: restored.appliedSeq,
          persistedSeq: restored.persistedSeq,
          rebuildEpoch: cursor?.rebuild_epoch ?? 0,
          serverId: cursor?.server_id ?? null,
          host: this.#storage.host,
          accountId: this.#accountId,
          now: this.#now,
          bufferLimit: this.#bufferLimit,
          resolveDoc: (store: StoreName, key: string) => this.#docs.get(docKeyOf(store, key)),
        });
        this.#mode = 'live';
      })();
    }
    try {
      await this.#starting;
    } finally {
      this.#starting = null;
    }
  }

  /**
   * Feed one decoded frame (`EventEnvelope` / `RawFrame` — both fit `unknown`).
   *
   * Calls are serialised: a frame that arrives while a rebuild is in flight is
   * applied *after* the rebuild, against the new anchor (`seq <= anchor` is
   * then stale, which is the correct answer — the snapshot already has it).
   */
  feed(frame: unknown): Promise<ProjectionOutcome> {
    const next = this.#queue.then(() => this.#step(frame));
    // The queue must survive a rejected step; the caller still receives it.
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Leave `stalled` and allow rebuilds again (foreground retry / manual tap). */
  resume(): void {
    if (this.#mode !== 'stalled') return;
    this.#mode = this.#applier ? 'live' : 'idle';
    this.#consecutive = 0;
  }

  /* ------------------------------------------------------------------ internals */

  async #step(frame: unknown): Promise<ProjectionOutcome> {
    await this.start();
    if (this.#mode === 'stalled') return 'stalled';
    const applier = this.#applier;
    if (!applier) throw new Error('local projection: applier is not started');

    await this.#preload(frame);
    const result = applier.push(frame);

    switch (result.kind) {
      case 'applied': {
        await this.#commit(result.mutations, result.applied_seq);
        this.#consecutive = 0;
        return 'applied';
      }
      case 'duplicate':
        return 'duplicate';
      case 'shared':
        return 'shared';
      case 'quarantined':
        return 'quarantined';
      case 'deferred':
        return 'deferred';
      case 'hello':
        if (result.rebuild_required) {
          const rebuilt = await this.#recover({
            reason: 'epoch-changed',
            gap: null,
            sessionId: null,
            latest: null,
          });
          return rebuilt ? 'rebuilt' : 'stalled';
        }
        return 'hello';
      case 'buffered': {
        const resync = frameTypeOf(frame) === 'resync.required' ? record(record(frame)?.data) : null;
        const rebuilt = await this.#recover({
          reason: resync ? 'resync' : 'gap',
          gap: result.gap,
          sessionId: sessionIdsOf(frame)[0] ?? null,
          latest: toSeq(resync?.latest) || null,
        });
        return rebuilt ? 'rebuilt' : 'stalled';
      }
      case 'rebuild-required': {
        const rebuilt = await this.#recover({
          reason: 'buffer-overflow',
          gap: result.gap,
          sessionId: sessionIdsOf(frame)[0] ?? null,
          latest: null,
        });
        return rebuilt ? 'rebuilt' : 'stalled';
      }
    }
  }

  /**
   * The loop guard + the rebuild. Two attempts without an applied frame is the
   * cap: a third gap means the snapshot itself is not closing the gap (a server
   * whose retention is shorter than one round trip, or a `last_seq` that moves
   * faster than the snapshot), and asking again would hammer the service while
   * the cache stays frozen — the exact failure this task removes, only louder.
   */
  async #recover(input: {
    reason: ProjectionRebuildReason;
    gap: ProjectionGap | null;
    sessionId: string | null;
    latest: number | null;
  }): Promise<boolean> {
    if (this.#consecutive >= this.#maxRebuilds) {
      this.#mode = 'stalled';
      this.#log({
        event: 'projection.stalled',
        reason: 'rebuild-loop',
        gap_from: input.gap?.from ?? null,
        gap_to: input.gap?.to ?? null,
        applied_seq: this.appliedSeq,
        rebuilds: this.#rebuilds,
      });
      return false;
    }
    this.#consecutive += 1;
    this.#log({
      event: 'projection.gap',
      gap_from: input.gap?.from ?? null,
      gap_to: input.gap?.to ?? null,
      applied_seq: this.appliedSeq,
      attempt: this.#consecutive,
      session_id: input.sessionId,
    });
    try {
      await this.#runRebuild(input);
    } catch (error) {
      // Never leave the applier in `rebuilding`: its own internal mode would
      // defer every later frame (`finishRebuild` is what returns it to live).
      // The cursor stays at the old seq; the next resume rebuilds from there.
      const applier = this.#applier;
      if (applier) {
        try {
          applier.finishRebuild(applier.cursor.applied_seq);
        } catch {
          // best effort: a broken applier is already the failure being reported
        }
      }
      await this.#storage.setCursor({ mode: 'live', gap_from: null, gap_to: null }).catch(() => undefined);
      this.#mode = 'stalled';
      this.#log({
        event: 'projection.stalled',
        reason: 'rebuild-failed',
        gap_from: input.gap?.from ?? null,
        gap_to: input.gap?.to ?? null,
        applied_seq: this.appliedSeq,
        rebuilds: this.#rebuilds,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });
      throw error;
    }
    return true;
  }

  /**
   * Snapshot rebuild (§5.4 B, reduced to the phone's read path):
   *
   *   1. bump the rebuild epoch and pause apply (`startRebuild`);
   *   2. fetch the list + snapshot through the injected callback;
   *   3. write rows **and** the new anchor in one `commitEvents` (I7), minus
   *      the rows a pending outbox write owns;
   *   4. re-anchor the applier and resume live.
   *
   * A rebuild never *lowers* the cursor: `finishRebuild` takes the max, so a
   * snapshot whose waterline is behind our applied seq cannot replay old rows.
   */
  async #runRebuild(input: {
    reason: ProjectionRebuildReason;
    gap: ProjectionGap | null;
    sessionId: string | null;
    latest: number | null;
  }): Promise<void> {
    const applier = this.#applier;
    if (!applier) throw new Error('local projection: applier is not started');
    const oldSeq = applier.cursor.applied_seq;

    this.#mode = 'rebuilding';
    applier.startRebuild();
    await this.#storage
      .setCursor({
        mode: 'rebuilding',
        rebuild_epoch: applier.cursor.rebuild_epoch,
        gap_from: input.gap?.from ?? null,
        gap_to: input.gap?.to ?? null,
      })
      .catch(() => undefined);

    let data: ProjectionRebuildResult;
    try {
      data = await this.#rebuild({
        reason: input.reason,
        gap: input.gap,
        session_id: input.sessionId,
        latest: input.latest,
      });
    } catch (error) {
      // Back to live without touching data: a failed fetch must not leave the
      // applier buffering for ever. The cursor stays where it was.
      applier.finishRebuild(oldSeq);
      this.#mode = 'live';
      await this.#storage.setCursor({ mode: 'live', gap_from: null, gap_to: null }).catch(() => undefined);
      throw error;
    }

    const snapshot = data.snapshot ?? null;
    const anchor = Math.max(toSeq(input.latest), toSeq(data.latest), toSeq(snapshot?.last_seq));
    const offered = await this.#rebuildMutations(data, anchor);
    const pending = await this.#pendingKeys();
    const rows = offered.filter((mutation) => !pending.has(docKeyOf(mutation.store, mutation.key)));

    // One transaction: every row and the cursor that describes them (I7).
    await this.#storage.commitEvents(rows, anchor);

    if (snapshot) {
      const sessionId = text(snapshot.session_id);
      if (sessionId) applier.noteSnapshot(sessionId, anchor);
    }
    applier.finishRebuild(anchor);
    await this.#storage
      .setCursor({ mode: 'live', gap_from: null, gap_to: null })
      .catch(() => undefined);
    this.#mode = 'live';
    this.#rebuilds += 1;
    this.#rememberMutations(rows);

    this.#log({
      event: 'projection.rebuild',
      reason: input.reason,
      gap_from: input.gap?.from ?? null,
      gap_to: input.gap?.to ?? null,
      old_seq: oldSeq,
      new_seq: applier.cursor.applied_seq,
      rows: rows.length,
      offered: offered.length,
      sessions: data.sessions?.length ?? 0,
      rebuild: this.#rebuilds,
      session_id: snapshot ? text(snapshot.session_id) : input.sessionId,
    });
  }

  /** Commit event mutations and advance the cursor in one transaction. */
  async #commit(mutations: Mutation[], upToSeq: number): Promise<void> {
    // An empty batch still has to move the cursor: skipping a row is not
    // skipping the watermark (`unknown` event types, shared frames excluded).
    await this.#storage.commitEvents(mutations, upToSeq);
    this.#rememberMutations(mutations);
  }

  /**
   * The rows a rebuild writes: the list (plus tombstones for rows the server no
   * longer has) and the snapshot's session/messages/parts. Upserts on business
   * keys make a second identical rebuild a no-op row-count-wise.
   */
  async #rebuildMutations(
    data: ProjectionRebuildResult,
    anchor: number,
  ): Promise<Mutation[]> {
    const byKey = new Map<string, Mutation>();
    const add = (mutation: Mutation): void => {
      byKey.set(docKeyOf(mutation.store, mutation.key), mutation);
    };

    const listed = new Set<string>();
    for (const row of data.sessions ?? []) {
      const id = text(row.id);
      if (!id) continue;
      listed.add(id);
      add(this.#doc('sessions', id, row, anchor));
    }

    // A row this phone holds but the (unfiltered) list does not is deleted on
    // the server. Tombstone instead of physically removing, so the read filter
    // and the reclaimer cascade both see the disappearance. Only when the list
    // is known to be exhaustive (`complete !== false`): an aborted page walk
    // must never be read as "these sessions are gone".
    if (data.complete !== false) {
      const localSessions = await this.#storage.scan<Record<string, unknown>>('sessions');
      for (const row of localSessions) {
        const id = text(row.id);
        if (!id || listed.has(id) || isTombstone(row)) continue;
        add(this.#doc('sessions', id, { id, deleted: 1 }, anchor));
      }
    }

    const snapshot = data.snapshot;
    if (snapshot) {
      const sessionId = text(snapshot.session_id);
      if (snapshot.session) {
        const id = text(snapshot.session.id) ?? sessionId;
        if (id) add(this.#doc('sessions', id, snapshot.session, anchor));
      }
      for (const row of snapshot.messages ?? []) {
        const { parts: inline, ...message } = row;
        const id = text(message.id);
        if (!id) continue;
        const messageSession = text(message.session_id) ?? text(message.session) ?? sessionId;
        add(
          this.#doc('messages', id, { ...message, id, session_id: messageSession }, anchor),
        );
        for (const part of Array.isArray(inline) ? inline : []) {
          this.#addPart(add, part, id, messageSession, anchor);
        }
      }
      for (const part of snapshot.parts ?? []) {
        this.#addPart(add, part, text(part.message_id), sessionId, anchor);
      }
    }

    return [...byKey.values()];
  }

  #addPart(
    add: (mutation: Mutation) => void,
    part: unknown,
    messageId: string | null,
    sessionId: string | null,
    anchor: number,
  ): void {
    const row = record(part);
    const id = text(row?.id);
    if (!row || !id) return;
    add(
      this.#doc(
        'parts',
        id,
        {
          ...row,
          id,
          message_id: text(row.message_id) ?? messageId,
          session_id: text(row.session_id) ?? sessionId,
        },
        anchor,
      ),
    );
  }

  #doc(
    store: StoreName,
    key: string,
    row: Record<string, unknown>,
    anchor: number,
  ): Mutation {
    const updatedAt = text(row.updated_at) ?? this.#now();
    return {
      store,
      key,
      op: 'put',
      doc: {
        ...row,
        id: text(row.id) ?? key,
        account_id: this.#accountId,
        rev: anchor,
        server_seq: anchor,
        deleted: typeof row.deleted === 'number' ? row.deleted : 0,
        updated_at: updatedAt,
      },
    };
  }

  /**
   * Keys an unconfirmed local write owns. A rebuild is not allowed to replace
   * them: `local/seam.ts` writes the optimistic row under the **canonical** key
   * and keeps the intent in `outbox`, so the protection key is exactly
   * `(store, key)` from the entry's `payload.$local.rows`.
   */
  async #pendingKeys(): Promise<Set<string>> {
    const keys = new Set<string>();
    let entries: OutboxEntry[];
    try {
      entries = await this.#storage.scan<OutboxEntry>('outbox');
    } catch {
      return keys;
    }
    for (const entry of entries) {
      if (!entry || (entry.status !== 'pending' && entry.status !== 'inflight')) continue;
      const payload = record(entry.payload);
      const meta = record(payload?.[LOCAL_META_KEY]);
      const rows = Array.isArray(meta?.rows) ? meta.rows : [];
      for (const ref of rows) {
        const row = record(ref);
        const store = text(row?.store);
        const key = text(row?.key);
        if (store && key) keys.add(docKeyOf(store, key));
      }
    }
    return keys;
  }

  /**
   * Preload exactly the documents a merge-style frame needs, so
   * `EventApplier.resolveDoc` can stay synchronous without mirroring history.
   */
  async #preload(frame: unknown): Promise<void> {
    const f = record(frame);
    if (!f) return;
    const type = text(f.type);
    const data = record(f.data) ?? {};
    const needed: Array<[StoreName, string | null]> = [];

    switch (type) {
      case 'part.delta':
      case 'message.part.delta':
        needed.push(['parts', text(data.part_id)]);
        break;
      case 'message.completed':
      case 'message.deleted':
        needed.push(['messages', text(data.message_id) ?? text(record(data.message)?.id)]);
        break;
      case 'turn.finished':
        needed.push(['turns', text(data.message_id)]);
        break;
      case 'part.updated':
      case 'message.created':
      case 'message.updated':
      case 'session.created':
      case 'session.updated':
      default:
        // Full-row events: `projectEvent` does not read the stored copy.
        break;
    }

    for (const [store, key] of needed) {
      if (!key || this.#docs.has(docKeyOf(store, key))) continue;
      try {
        const doc = await this.#storage.get<Record<string, unknown>>(store, key);
        if (doc) this.#remember(store, key, doc);
      } catch {
        // A failed preload only costs the merge (a delta starts a new row);
        // it must never stop the stream.
      }
    }
  }

  #rememberMutations(mutations: ReadonlyArray<Mutation>): void {
    for (const mutation of mutations) {
      if (mutation.op !== 'put') continue;
      const doc = record(mutation.doc);
      if (doc) this.#remember(mutation.store, mutation.key, doc);
    }
  }

  /**
   * Bounded mirror (insertion-order LRU). A phone turn can produce thousands of
   * parts; keeping every one alive would trade a cache for a memory leak, and a
   * miss only costs the next `#preload` (one indexed read).
   */
  #remember(store: StoreName | string, key: string, doc: Record<string, unknown>): void {
    const cacheKey = docKeyOf(store, key);
    this.#docs.delete(cacheKey);
    this.#docs.set(cacheKey, doc);
    if (this.#docs.size > DOC_MIRROR_LIMIT) {
      const oldest = this.#docs.keys().next().value;
      if (oldest !== undefined) this.#docs.delete(oldest);
    }
  }
}

/** Convenience: create and start in one call. */
export async function startLocalProjection(
  options: LocalProjectionOptions,
): Promise<LocalProjection> {
  const projection = new LocalProjection(options);
  await projection.start();
  return projection;
}
