import type {
  CursorDoc,
  CursorMode,
  HostId,
  Mutation,
  SessionBundle,
  StoreName,
} from '../domain/types';
import { STREAM_ID } from '../domain/types';
import {
  classifyFrame,
  dedupeKey,
  epochFor,
  validateFrame,
  type RawFrame,
} from '../domain/events';
import { classifySeq, createCursorState, type CursorState } from '../domain/cursor';

/**
 * event-apply (application layer, order 2).
 *
 * One job: turn a decoded frame into `Mutation[]` while maintaining the single
 * global cursor, the dedupe table, the gap buffer and the per-session snapshot
 * watermarks. It does not touch storage; the caller hands the returned
 * mutations straight to `HostStorage.commitEvents(mutations, applied_seq)`.
 *
 * **One instance owns exactly one host** (ADR-0045, slice 2b): `host` is a
 * required constructor argument and immutable. Every field above is therefore
 * *that host's* stream state, and two daemons can never touch each other's
 * cursor (`#appliedSeq`), dedupe table, gap buffer (`#buffer`), rebuild epoch or
 * mode. A cross-host wipe is not "not called" — it is not expressible, because
 * no method here takes a host. The composition root builds one applier per host
 * (`H = 1` → one), which is the same shape as `storage.for(host)` in slice 1.
 *
 * Rules implemented here (design §5):
 *   I1  only `applied_seq` decides gaps/duplicates; `snapshot_seq` is a
 *       per-session waterline and never a continuity cursor.
 *   I2  business events dedupe on `(server_id, epoch, rebuild_epoch, seq, type)`.
 *   I4  an event with `seq <= snapshot_seq[session]` produces no mutation for
 *       that session (the snapshot already contains it) but still advances the
 *       global cursor.
 *   I2/N4 `startRebuild()` bumps `rebuild_epoch`, clears the dedupe table and
 *       the buffer, so an old entry can never swallow a new event.
 *   §5.2 shared frames (`server.heartbeat / ack / error`) are delivered every
 *       time, never advance the cursor and never enter the dedupe table.
 *   §5.1 unknown `type`s and malformed frames never block the stream.
 */

export type DocResolver = (store: StoreName, key: string) => Record<string, unknown> | undefined;

export interface EventApplierOptions {
  /**
   * The host whose event stream this instance serves. Required, because a
   * default would silently pick a partition: with two daemons online, one
   * shared instance lets A's `seq` push B's `applied_seq` (B's frames become
   * `stale` and are dropped), collides A/B frames in the seq-keyed gap buffer
   * and lets `resync(A)` clear B's dedupe table.
   */
  host: HostId;
  /** `account_id` stamped on every projected document (§4.1). */
  accountId: string;
  serverId?: string | null;
  epoch?: string | null;
  appliedSeq?: number;
  persistedSeq?: number;
  rebuildEpoch?: number;
  /** Dedupe table cap; oldest key is evicted first. Default 4096. */
  dedupeLimit?: number;
  /** Gap buffer cap; overflow escalates to a global rebuild. Default 512. */
  bufferLimit?: number;
  /** Clock, injected so projected `updated_at` values are deterministic. */
  now?: () => string;
  /**
   * Synchronous read of the current document, used where an event is a *merge*
   * rather than a full row (`part.delta` text, `turn.finished` start time).
   * Without it `part.delta` can only create the first chunk of a part.
   */
  resolveDoc?: DocResolver;
}

export interface Gap {
  from: number;
  to: number;
}

export type ApplyResult =
  | {
      kind: 'applied';
      seq: number;
      mutations: Mutation[];
      applied_seq: number;
      /** Seq numbers that were buffered behind this one and applied with it. */
      drained: number[];
    }
  | { kind: 'duplicate'; seq: number; reason: 'dedupe' | 'cursor' }
  | { kind: 'buffered'; seq: number; gap: Gap }
  | { kind: 'shared'; type: string; seq: number; frame: RawFrame }
  | { kind: 'hello'; server_id: string | null; epoch: string | null; rebuild_required: boolean }
  | { kind: 'deferred'; seq: number; reason: 'rebuilding' }
  | { kind: 'quarantined'; reason: string }
  | { kind: 'rebuild-required'; reason: 'buffer-overflow'; gap: Gap };

export interface ApplierStats {
  applied: number;
  duplicates: number;
  gaps: number;
  shared: number;
  unknown: number;
  quarantined: number;
  rebuilds: number;
  buffer_size: number;
  dedupe_size: number;
}

/** Event types `projectEvent` understands. Everything else is "unknown". */
export const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'session.created',
  'session.updated',
  'session.deleted',
  'message.created',
  'message.updated',
  'message.completed',
  /**
   * The message-level deletion event of §5.5 (T624). Its projection is the same
   * shape `Part`/`Session` deletions take: a tombstone row, which is both the
   * read filter and the **durable trace** the reclaimer cascades children from
   * (`application/retention.ts`). Without this entry the event would be
   * "unknown": the cursor would advance and the message's favourites/turns would
   * silently outlive it for ever.
   */
  'message.deleted',
  'part.updated',
  'part.delta',
  'message.part.delta',
  'turn.started',
  'turn.finished',
]);

export class EventApplier {
  /** The one host this instance serves (constructor-bound; never changes). */
  readonly host: HostId;

  #accountId: string;
  #serverId: string | null;
  #epoch: string | null;
  #appliedSeq: number;
  #persistedSeq: number;
  #rebuildEpoch: number;
  #mode: CursorMode = 'live';

  readonly #dedupe = new Map<string, true>();
  /**
   * Keyed by `seq` alone: the instance *is* the host, so there is no second
   * host whose frame could collide — a composite key would encode the
   * invariant twice and invite a "forgot the host" bug.
   */
  readonly #buffer = new Map<number, RawFrame>();
  readonly #snapshotSeq = new Map<string, number>();
  readonly #unknown: Array<{ seq: number; type: string; data: unknown }> = [];
  readonly #quarantine: Array<{ reason: string; frame: unknown }> = [];

  #dedupeLimit: number;
  #bufferLimit: number;
  #now: () => string;
  #resolveDoc?: DocResolver;

  #stats = {
    applied: 0,
    duplicates: 0,
    gaps: 0,
    shared: 0,
    unknown: 0,
    quarantined: 0,
    rebuilds: 0,
  };

  constructor(options: EventApplierOptions) {
    if (!options.host) {
      throw new Error('EventApplier: host is required (one instance serves exactly one host)');
    }
    this.host = options.host;
    this.#accountId = options.accountId;
    this.#serverId = options.serverId ?? null;
    this.#epoch = options.epoch ?? null;
    this.#appliedSeq = options.appliedSeq ?? 0;
    this.#persistedSeq = Math.min(options.persistedSeq ?? 0, this.#appliedSeq);
    this.#rebuildEpoch = options.rebuildEpoch ?? 0;
    // One instance = one host, so this is the *per-host* cap (design: 4096 total
    // across hosts, 2048 each) rather than a share of a global table.
    this.#dedupeLimit = options.dedupeLimit ?? 2048;
    this.#bufferLimit = options.bufferLimit ?? 512;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#resolveDoc = options.resolveDoc;
  }

  get cursor(): CursorState {
    return createCursorState({
      applied_seq: this.#appliedSeq,
      persisted_seq: this.#persistedSeq,
      rebuild_epoch: this.#rebuildEpoch,
      mode: this.#mode,
      server_id: this.#serverId,
      epoch: this.#epoch,
    });
  }

  get stats(): ApplierStats {
    return {
      ...this.#stats,
      buffer_size: this.#buffer.size,
      dedupe_size: this.#dedupe.size,
    };
  }

  /** Diagnostics only — never a data source (§5.1 quarantine). */
  get unknownEvents(): ReadonlyArray<{ seq: number; type: string; data: unknown }> {
    return this.#unknown;
  }

  get quarantinedFrames(): ReadonlyArray<{ reason: string; frame: unknown }> {
    return this.#quarantine;
  }

  /** `history.snapshot_seq` waterline for one session (§5.2, I4). */
  noteSnapshot(sessionId: string, lastSeq: number): void {
    if (!sessionId || !Number.isFinite(lastSeq) || lastSeq < 0) return;
    const previous = this.#snapshotSeq.get(sessionId) ?? 0;
    this.#snapshotSeq.set(sessionId, Math.max(previous, Math.trunc(lastSeq)));
  }

  snapshotSeq(sessionId: string): number | undefined {
    return this.#snapshotSeq.get(sessionId);
  }

  /** I5: called after a successful `commitEvents(mutations, seq)`. */
  markPersisted(seq: number): void {
    if (!Number.isFinite(seq)) return;
    this.#persistedSeq = Math.max(this.#persistedSeq, Math.min(Math.trunc(seq), this.#appliedSeq));
  }

  /**
   * Enter this host's rebuild (§5.4 B step 1). `anchor` may only be a snapshot
   * watermark, the persisted cursor or `resync.latest` (§5.8).
   *
   * The signature deliberately takes **no host**: the instance already *is* the
   * host, so everything bumped/cleared/moved here is this host's stream only.
   * Another machine's dedupe table and gap buffer live in another applier
   * object and are unreachable from here — a cross-host wipe (the data-loss bug
   * this slice removes) is not expressible, not merely "not called".
   */
  startRebuild(anchor?: number): void {
    this.#rebuildEpoch += 1;
    this.#stats.rebuilds += 1;
    if (anchor !== undefined) {
      if (!Number.isFinite(anchor) || anchor < 0) {
        throw new Error('startRebuild anchor must be a non-negative integer');
      }
      this.#appliedSeq = Math.trunc(anchor);
      // Data is re-anchored, so the durability watermark moves with it, never
      // above it (I5).
      this.#persistedSeq = Math.min(this.#persistedSeq, this.#appliedSeq);
    }
    // Freed memory of *this* instance: `rebuild_epoch` is part of every dedupe
    // key (N4), so these entries can never swallow a post-rebuild event anyway.
    this.#dedupe.clear();
    this.#buffer.clear();
    this.#mode = 'rebuilding';
  }

  /** Leave rebuild once the world has been re-fetched (§5.4 B step 7). */
  finishRebuild(anchor: number): void {
    if (!Number.isFinite(anchor) || anchor < 0) {
      throw new Error('finishRebuild anchor must be a non-negative integer');
    }
    this.#appliedSeq = Math.max(this.#appliedSeq, Math.trunc(anchor));
    this.#persistedSeq = Math.min(this.#persistedSeq, this.#appliedSeq);
    this.#buffer.clear();
    this.#mode = 'live';
  }

  /** Purge this instance (account switch / logout): nothing survives. */
  reset(): void {
    // Per instance, therefore per host: an account switch resets every host's
    // applier (the composition root loops over them); this method never reaches
    // into another host's state.
    this.#appliedSeq = 0;
    this.#persistedSeq = 0;
    this.#rebuildEpoch = 0;
    this.#mode = 'live';
    this.#serverId = null;
    this.#epoch = null;
    this.#dedupe.clear();
    this.#buffer.clear();
    this.#snapshotSeq.clear();
    this.#unknown.length = 0;
    this.#quarantine.length = 0;
  }

  push(input: unknown): ApplyResult {
    // A frame may carry the host it came from. Guessing ("treat it as mine") or
    // dropping it silently would hide a wiring bug that loses a whole machine's
    // events, so a mismatch is a hard error — not a quarantine, not a no-op.
    const claimed = claimedHostOf(input);
    if (claimed !== null && claimed !== this.host) {
      throw new Error(
        `EventApplier(${this.host}): frame is stamped for host "${claimed}" — refusing to apply it here`,
      );
    }

    const validated = validateFrame(input);
    if (!validated.ok) {
      this.#stats.quarantined += 1;
      this.#quarantine.push({ reason: validated.reason, frame: input });
      if (this.#quarantine.length > 100) this.#quarantine.shift();
      return { kind: 'quarantined', reason: validated.reason };
    }

    const frame = validated.frame;
    const frameClass = classifyFrame(frame.type);
    if (frameClass === 'hello') return this.#onHello(frame);
    if (frameClass === 'shared') {
      this.#stats.shared += 1;
      return { kind: 'shared', type: frame.type, seq: frame.seq, frame };
    }

    const key = this.#keyFor(frame);
    if (this.#dedupe.has(key)) {
      this.#stats.duplicates += 1;
      return { kind: 'duplicate', seq: frame.seq, reason: 'dedupe' };
    }
    const position = classifySeq(this.#appliedSeq, frame.seq);
    if (position === 'stale') {
      this.#stats.duplicates += 1;
      return { kind: 'duplicate', seq: frame.seq, reason: 'cursor' };
    }
    if (this.#mode === 'rebuilding') {
      this.#bufferFrame(frame);
      return { kind: 'deferred', seq: frame.seq, reason: 'rebuilding' };
    }
    if (position === 'gap') {
      const gap = { from: this.#appliedSeq + 1, to: frame.seq - 1 };
      this.#stats.gaps += 1;
      this.#mode = 'recovering';
      this.#bufferFrame(frame);
      if (this.#buffer.size > this.#bufferLimit) {
        // Offline for too long: local replay is hopeless, demand a rebuild.
        this.#mode = 'rebuilding';
        this.#buffer.clear();
        return { kind: 'rebuild-required', reason: 'buffer-overflow', gap };
      }
      return { kind: 'buffered', seq: frame.seq, gap };
    }
    return this.#applyChain(frame);
  }

  #onHello(frame: RawFrame): ApplyResult {
    const data = (frame.data ?? {}) as Record<string, unknown>;
    const serverId =
      typeof data.server_id === 'string' && data.server_id
        ? data.server_id
        : this.#serverId;
    const bootId = typeof data.boot_id === 'string' && data.boot_id ? data.boot_id : null;
    const epoch = epochFor(serverId, bootId);
    const changed =
      (this.#serverId !== null && serverId !== this.#serverId) ||
      (this.#epoch !== null && epoch !== this.#epoch);
    this.#serverId = serverId;
    this.#epoch = epoch;
    if (changed) {
      // A different server (or a restarted daemon) invalidates every dedupe
      // entry from the old stream. Only *this* host's table is touched: another
      // machine's hello is another applier's problem. The caller must react to
      // `rebuild_required` with `startRebuild()` (§5.2) — this method
      // deliberately does not bump `rebuild_epoch` itself, because the bump
      // belongs to the rebuild.
      this.#dedupe.clear();
      this.#buffer.clear();
    }
    return { kind: 'hello', server_id: serverId, epoch, rebuild_required: changed };
  }

  #keyFor(frame: RawFrame): string {
    return dedupeKey({
      serverId: this.#serverId,
      epoch: this.#epoch,
      rebuildEpoch: this.#rebuildEpoch,
      seq: frame.seq,
      type: frame.type,
    });
  }

  #bufferFrame(frame: RawFrame): void {
    if (this.#buffer.has(frame.seq)) return;
    this.#buffer.set(frame.seq, frame);
  }

  /** Apply `frame` plus every buffered frame that now becomes contiguous. */
  #applyChain(frame: RawFrame): ApplyResult {
    const mutations: Mutation[] = [];
    const drained: number[] = [];
    let current: RawFrame | undefined = frame;
    while (current) {
      this.#remember(this.#keyFor(current));
      mutations.push(...this.#project(current));
      this.#appliedSeq = current.seq;
      this.#stats.applied += 1;
      const next = this.#buffer.get(this.#appliedSeq + 1);
      if (!next) break;
      this.#buffer.delete(next.seq);
      drained.push(next.seq);
      current = next;
    }
    this.#mode = this.#buffer.size === 0 ? 'live' : 'recovering';
    return {
      kind: 'applied',
      seq: frame.seq,
      mutations,
      applied_seq: this.#appliedSeq,
      drained,
    };
  }

  #remember(key: string): void {
    this.#dedupe.set(key, true);
    if (this.#dedupe.size > this.#dedupeLimit) {
      const oldest = this.#dedupe.keys().next().value;
      if (oldest !== undefined) this.#dedupe.delete(oldest);
    }
  }

  #project(frame: RawFrame): Mutation[] {
    if (classifyFrame(frame.type) !== 'business') return [];
    if (!KNOWN_EVENT_TYPES.has(frame.type)) {
      // §5.1: unknown types are kept for diagnostics and never block the cursor.
      this.#stats.unknown += 1;
      this.#unknown.push({ seq: frame.seq, type: frame.type, data: frame.data });
      if (this.#unknown.length > 100) this.#unknown.shift();
      return [];
    }
    // I4: the snapshot already contains everything up to its `last_seq`.
    if (frame.session) {
      const watermark = this.#snapshotSeq.get(frame.session);
      if (watermark !== undefined && frame.seq <= watermark) return [];
    }
    return projectEvent({
      frame,
      accountId: this.#accountId,
      now: this.#now(),
      resolveDoc: this.#resolveDoc,
    });
  }
}

/* ------------------------------------------------------------------ project */

export interface ProjectionInput {
  frame: RawFrame;
  accountId: string;
  now: string;
  resolveDoc?: DocResolver;
}

/**
 * `frame` → canonical mutations (§5.5 mapping table, this slice's subset).
 *
 * `rev` is set to the event `seq`: a monotonic per-document counter that also
 * survives a restart (a fresh applier would otherwise restart at 1 and shadow
 * rows already at rev 40). Local-write revisions belong to `outbox` /
 * `user-store`; both only need monotonicity for cache invalidation.
 *
 * `updated_at` prefers a server-provided string (session ordering keys depend
 * on it) and falls back to the local landing time (§4.1).
 *
 * Deliberately **not** projected in this slice: `part.delta` needs the caller's
 * current part document (see `resolveDoc`), and the streaming buffer that owns
 * it arrives with `write-behind`. `pty.*` / `file.changed` / `console.*` are
 * memory-only by design (§4.2 note).
 */
export function projectEvent(input: ProjectionInput): Mutation[] {
  const { frame, now } = input;
  const data = (frame.data ?? {}) as Record<string, unknown>;
  const seq = frame.seq;
  const frameSession = text(frame.session);

  const put = (store: StoreName, id: string, doc: Record<string, unknown>): Mutation => ({
    store,
    key: id,
    op: 'put',
    doc: baseDoc(input, id, doc),
  });

  switch (frame.type) {
    case 'session.created':
    case 'session.updated': {
      const session = record(data.session);
      const id = text(session?.id) ?? frameSession;
      if (!session || !id) return [];
      // T727 (§8.4): a frame is the strongest evidence that the session exists —
      // the row is live, and the status is stamped on every live frame so a row
      // that was `replicas` while the agent was away flips back the moment the
      // agent speaks again.
      return [
        put('sessions', id, {
          ...session,
          id,
          local_state: 'live',
          last_seen_at: input.now,
        }),
      ];
    }

    case 'session.deleted': {
      // The service deletes the session's rows physically (messages, parts and
      // the session itself, plus every descendant) and sends exactly one frame
      // per session — there is no `message.deleted` and no per-part tombstone
      // (T640). The client's whole transcript cascade therefore hangs off this
      // one tombstone (`retention.ts`, `SESSION_CASCADE_STORES`).
      const id = text(data.session_id) ?? frameSession;
      if (!id) return [];
      return [put('sessions', id, { id, deleted: 1 })];
    }

    case 'message.created':
    case 'message.updated': {
      const message = record(data.message);
      const id = text(message?.id);
      if (!message || !id) return [];
      const sessionId =
        text(message.session) ?? text(message.session_id) ?? frameSession;
      return [put('messages', id, { ...message, id, session_id: sessionId })];
    }

    case 'message.completed': {
      const id = text(data.message_id);
      if (!id) return [];
      const existing = input.resolveDoc?.('messages', id);
      const sessionId =
        text(existing?.session_id) ?? text(data.session) ?? frameSession;
      return [
        put('messages', id, {
          ...(existing ?? { id, session_id: sessionId }),
          id,
          session_id: sessionId,
          completed_seq: seq,
          usage: record(data.usage) ?? data.usage ?? null,
        }),
      ];
    }

    /**
     * `message.deleted` (T624). A tombstone, not a physical delete: the row has
     * to exist for the reclaimer to find the children (favourites/turns) it
     * owned, and a tombstone is what every read already filters — the same shape
     * `session.deleted` uses. The id is taken from the frame data first, and the
     * session from the row that is already stored, so an out-of-order delete
     * (message before `message.created`) still lands with a session.
     *
     * **The service does not emit this frame today** (T640): a session delete
     * sends one `session.deleted` and deletes the messages server-side, so the
     * client's cascade of `messages`/`parts` runs off the *session* tombstone
     * (`retention.ts`, `SESSION_CASCADE_STORES`). This branch is kept as the
     * forward-compatible projection the protocol will need, and it is not the
     * production path — do not read it as "message deletes are handled here".
     */
    case 'message.deleted': {
      const id = text(data.message_id) ?? text(record(data.message)?.id);
      if (!id) return [];
      const existing = input.resolveDoc?.('messages', id);
      const sessionId = text(existing?.session_id) ?? text(data.session) ?? frameSession;
      return [
        put('messages', id, {
          ...(existing ?? { id }),
          id,
          ...(sessionId === null ? {} : { session_id: sessionId }),
          deleted: 1,
        }),
      ];
    }

    case 'part.updated': {
      const part = record(data.part);
      const id = text(part?.id);
      if (!part || !id) return [];
      const messageId = text(data.message_id) ?? text(part.message_id);
      const sessionId = frameSession ?? text(part.session_id);
      return [
        put('parts', id, {
          ...part,
          id,
          message_id: messageId,
          session_id: sessionId,
          // A full part row already contains every delta up to `seq`.
          last_delta_seq: seq,
        }),
      ];
    }

    case 'part.delta':
    case 'message.part.delta': {
      const id = text(data.part_id);
      const delta = typeof data.delta === 'string' ? data.delta : null;
      if (!id || delta === null) return [];
      const existing = input.resolveDoc?.('parts', id);
      const lastDelta = typeof existing?.last_delta_seq === 'number' ? existing.last_delta_seq : 0;
      // I3: a delta at or below the part's watermark is already in the text.
      if (existing && lastDelta >= seq) return [];
      const type = text(existing?.type) ?? 'text';
      if (existing && type !== 'text' && type !== 'reasoning') return [];
      const previousText = typeof existing?.text === 'string' ? existing.text : '';
      return [
        put('parts', id, {
          ...(existing ?? {}),
          id,
          message_id: text(data.message_id) ?? text(existing?.message_id),
          session_id: frameSession ?? text(existing?.session_id),
          type,
          text: `${previousText}${delta}`,
          last_delta_seq: seq,
        }),
      ];
    }

    case 'turn.started': {
      const sessionId = frameSession;
      if (!sessionId) return [];
      const messageId = text(data.message_id);
      const startedAt = text(data.started_at) ?? now;
      const mutations: Mutation[] = [];
      if (messageId) {
        mutations.push(
          put('turns', messageId, {
            message_id: messageId,
            session_id: sessionId,
            started_at: startedAt,
            finished_at: null,
            reason: null,
            steps: 0,
            duration_ms: null,
          }),
        );
      }
      mutations.push(
        put('session_runtime', sessionId, {
          session_id: sessionId,
          phase: 'running',
          turn_key: messageId ?? null,
          current_message_id: messageId ?? null,
          started_at: startedAt,
          last_seen_at: now,
          last_seq: seq,
          source: 'event',
        }),
      );
      return mutations;
    }

    case 'turn.finished': {
      const sessionId = frameSession;
      if (!sessionId) return [];
      const messageId = text(data.message_id);
      const reason = text(data.reason);
      const mutations: Mutation[] = [];
      if (messageId) {
        const existing = input.resolveDoc?.('turns', messageId);
        mutations.push(
          put('turns', messageId, {
            ...(existing ?? {}),
            message_id: messageId,
            session_id: sessionId,
            started_at: text(existing?.started_at) ?? null,
            finished_at: now,
            reason,
            steps: typeof data.steps === 'number' ? data.steps : 0,
            duration_ms: typeof data.duration_ms === 'number' ? data.duration_ms : null,
          }),
        );
      }
      mutations.push(
        put('session_runtime', sessionId, {
          session_id: sessionId,
          phase: reason === 'error' ? 'error' : 'idle',
          turn_key: null,
          current_message_id: messageId ?? null,
          started_at: null,
          last_seen_at: now,
          last_seq: seq,
          source: 'event',
        }),
      );
      return mutations;
    }

    default:
      return [];
  }
}

function baseDoc(
  input: ProjectionInput,
  id: string,
  doc: Record<string, unknown>,
): Record<string, unknown> {
  const serverUpdatedAt = text(doc.updated_at);
  return {
    ...doc,
    id,
    account_id: input.accountId,
    rev: input.frame.seq,
    server_seq: input.frame.seq,
    deleted: typeof doc.deleted === 'number' ? doc.deleted : 0,
    updated_at: serverUpdatedAt ?? input.now,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/**
 * The host a frame claims to belong to (`null` = the frame makes no claim, which
 * is the single-host wire format). A multi-host transport may stamp it; the
 * applier then refuses frames that belong to another machine instead of
 * silently treating them as its own.
 */
function claimedHostOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  return text((input as { host?: unknown }).host);
}

/** Rebuild the applier cursor pair from a persisted row (`applied := persisted`). */
export function cursorFromDoc(doc: CursorDoc | undefined): { appliedSeq: number; persistedSeq: number } {
  if (!doc) return { appliedSeq: 0, persistedSeq: 0 };
  const persisted = Math.max(0, Math.trunc(doc.persisted_seq));
  return { appliedSeq: persisted, persistedSeq: persisted };
}

export { STREAM_ID };
export type { SessionBundle };
