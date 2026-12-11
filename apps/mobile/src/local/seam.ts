/**
 * The phone's local read/write seam, built on the **committed** primitives:
 * `HostStorage` (the storage port's data methods) and the package's `Outbox`
 * (the one durable journal of user intent).
 *
 * Why not `createLocalWebLayer` (T647's composition root)? At the time of this
 * slice that module is an **uncommitted, in-flight file** — its interface and
 * implementation are changing per commit, and it is not part of a published
 * entry. Mobile cannot depend on a file another task is mid-authoring. The
 * three rules it applies are small and are re-stated here against stable APIs:
 *
 *   1. **One journal.** Intents go through `Outbox` (same store, same
 *      `client_request_id`, same retry rules) — never a second queue.
 *   2. **Tail-first durability.** The optimistic row is written, *then* the
 *      outbox entry, so a crash between them leaves a row without a send
 *      (harmless) rather than a send nobody can reconcile.
 *   3. **Rollback restores the stored row.** `reject` removes the optimistic
 *      row and writes `base` back, so a failed rename cannot leave a half-row.
 *
 * Everything here is storage + bookkeeping: no transport, no React, no timers.
 */

import {
  HOST0,
  Outbox,
  docKey,
  isTombstone,
  type HostStorage,
  type OutboxEntry,
  type OutboxKind,
  type OutboxStatus,
  type SessionBundle,
  type StoragePort,
  type StoreName,
} from '@nini/client-data';

/** Only these stores may hold an optimistic row (canonical conversation data). */
const WRITE_STORES: ReadonlySet<StoreName> = new Set<StoreName>(['sessions', 'messages', 'parts']);

/**
 * T666 — the outbox kind of a destructive session intent. `delete` is already
 * one of the package's `OUTBOX_KINDS` (it was reserved for exactly this), so no
 * package contract change is needed; what this file adds is the phone's rule for
 * *what a delete means locally* (tombstone row + body purge + rollback).
 */
const DELETE_KIND: OutboxKind = 'delete';

/**
 * The stores a deleted session's body lives in, in the package's cascade order
 * (`application/retention.ts`: `messages` first, then `parts`). Stated here
 * because the package's list is private and is applied inside its SQL purge;
 * the phone drains the same two stores through the storage port instead. The
 * four column stores of that cascade (`queue_items`, `drafts`, `read_cursors`,
 * `scroll_anchors`) are never written by this app, so there is nothing to
 * drain — a future writer must add its store here, not invent a second sweep.
 */
const SESSION_BODY_STORES: ReadonlyArray<'messages' | 'parts'> = ['messages', 'parts'];

/**
 * The metadata the seam keeps inside `payload.$local`. Exported because the
 * local projection (`src/sync/projection.ts`) reads it to protect a pending
 * optimistic row from a snapshot rebuild — two spellings would drift.
 */
export const LOCAL_META_KEY = '$local';

export type LocalWriteKind = 'rename' | 'pin' | 'delete';

export interface LocalWriteRow {
  store: StoreName;
  doc: Record<string, unknown>;
}

export interface LocalWriteInput {
  kind: LocalWriteKind;
  /** Temporary id the ack/reject address (the session id for these kinds). */
  local_id: string;
  session_id?: string | null;
  client_request_id?: string;
  payload?: Record<string, unknown>;
  rows?: ReadonlyArray<LocalWriteRow>;
  /** The authoritative row before the intent (rollback target). */
  base?: Record<string, unknown> | null;
}

export interface LocalWriteHandle {
  client_request_id: string;
  local_id: string;
  kind: LocalWriteKind;
  status: OutboxStatus;
  deduped: boolean;
}

export interface LocalPendingWrite {
  client_request_id: string;
  local_id: string;
  kind: LocalWriteKind;
  session_id: string | null;
  status: OutboxStatus;
  payload: Record<string, unknown>;
  attempts: number;
  /** T701: `null` = due now. A future stamp means "backoff, do not replay yet". */
  next_retry_at: string | null;
  local_seq: number;
  created_at: string;
}

/** What one failed replay attempt cost (T701: bounded retry, never a busy loop). */
export interface LocalDeferResult {
  attempts: number;
  /** `true` = this connection's attempt budget is spent; the caller must park it. */
  exhausted: boolean;
  next_retry_at: string | null;
}

/** One parked intent (still the user's, no longer retried on this connection). */
export interface LocalParkResult {
  local_id: string;
  attempts: number;
}

export interface LocalAckInput {
  rows?: ReadonlyArray<LocalWriteRow>;
  server_id?: string | null;
}

export interface LocalAckResult {
  local_id: string;
  server_id: string | null;
  deduped: boolean;
}

export interface LocalRejectResult {
  local_id: string;
  restored: boolean;
}

export interface MobileLocalSeam {
  readSession(sessionId: string): Promise<SessionBundle | undefined>;
  readSessions(): Promise<Array<Record<string, unknown>>>;
  writeSession(bundle: {
    session?: Record<string, unknown> | null;
    messages?: ReadonlyArray<Record<string, unknown>>;
    parts?: ReadonlyArray<Record<string, unknown>>;
  }): Promise<number>;
  writeSummaries(rows: ReadonlyArray<Record<string, unknown>>): Promise<number>;
  enqueueWrite(input: LocalWriteInput): Promise<LocalWriteHandle>;
  pendingWrites(): Promise<LocalPendingWrite[]>;
  ackWrite(localId: string, ack?: LocalAckInput): Promise<LocalAckResult>;
  rejectWrite(localId: string, reason?: unknown): Promise<LocalRejectResult>;
  /**
   * T701: one failed attempt, recorded — `attempts + 1` plus the package's own
   * backoff (0.5 s → 30 s). `exhausted` after `maxAttempts` (20): the intent has
   * used up *this connection's* budget and must be parked, not dropped — an
   * offline phone must never lose the change the user made.
   */
  deferWrite(localId: string, reason?: unknown): Promise<LocalDeferResult>;
  /**
   * T701: stop retrying this intent until the next connection, keeping it (and
   * its optimistic row) whole. `abandoned` is the package's status for exactly
   * this: given up on *by this run*, not refused by the service.
   */
  parkWrite(localId: string, reason?: unknown): Promise<LocalParkResult>;
  /**
   * T701: a new connection re-arms what an earlier one parked (attempts back to
   * 0). Returns how many intents became replayable again.
   */
  rearmWrites(kinds?: readonly LocalWriteKind[]): Promise<number>;
  /* ------------------------------------------------- T666: deletion, one way */
  /** Session ids whose `delete` intent is stored but **not confirmed** yet. */
  pendingDeletes(): Promise<string[]>;
  /**
   * Session ids whose tombstone is **settled** (`session.deleted`, `deleted: 1`)
   * — a pending intent is excluded: its row may still be rolled back, so it is
   * not yet a durable deletion.
   */
  deletedSessions(): Promise<string[]>;
  /**
   * Write the `session.deleted` tombstone. The document is **the one the event
   * projects** (`{ id, deleted: 1 }`) — the same entry the package's retention
   * reads, so the 7-day / `applied_seq` 4096 waterline keeps its single owner.
   */
  tombstoneSession(sessionId: string): Promise<void>;
  /**
   * The local half of the package's session cascade: physically remove a
   * deleted session's body (`messages`, then `parts`, by `session_id`). The
   * session row itself is **not** touched — the tombstone is the durable trace.
   */
  purgeSessionBody(sessionId: string): Promise<{ messages: number; parts: number }>;
}

interface RowRef {
  store: StoreName;
  key: string;
}

interface LocalMeta {
  local_id: string;
  rows: RowRef[];
  seq: number;
}

let counter = 0;

function newRequestId(): string {
  counter = (counter + 1) % 1296;
  return `m${Date.now().toString(36)}${counter.toString(36).padStart(2, '0')}`;
}

function normaliseRows(rows: ReadonlyArray<LocalWriteRow> | undefined): LocalWriteRow[] {
  const out: LocalWriteRow[] = [];
  for (const row of rows ?? []) {
    if (!row || !row.doc) continue;
    if (!WRITE_STORES.has(row.store)) {
      throw new Error(`local seam: "${row.store}" cannot hold an optimistic row`);
    }
    if (docKey(row.store, row.doc) === undefined) {
      throw new Error(`local seam: a "${row.store}" row without a key cannot be settled`);
    }
    out.push({ store: row.store, doc: row.doc });
  }
  return out;
}

function refsOf(rows: ReadonlyArray<LocalWriteRow>): RowRef[] {
  const refs: RowRef[] = [];
  for (const row of rows) {
    const key = docKey(row.store, row.doc);
    if (key !== undefined) refs.push({ store: row.store, key });
  }
  return refs;
}

/** `last_error` as one line (the package's own `describe`, restated locally). */
function describeError(reason: unknown): string {
  if (reason instanceof Error) return reason.message || reason.name;
  if (typeof reason === 'string') return reason;
  try {
    return JSON.stringify(reason) ?? 'parked';
  } catch {
    return 'parked';
  }
}

function metaOf(entry: OutboxEntry): LocalMeta {
  const payload = (entry.payload ?? {}) as Record<string, unknown>;
  const raw = (payload[LOCAL_META_KEY] ?? {}) as Partial<LocalMeta>;
  return {
    local_id: typeof raw.local_id === 'string' ? raw.local_id : entry.client_request_id,
    rows: Array.isArray(raw.rows) ? (raw.rows as RowRef[]) : [],
    seq: typeof raw.seq === 'number' ? raw.seq : 0,
  };
}

export function createMobileLocalSeam(storage: StoragePort): MobileLocalSeam {
  const view: HostStorage = storage.for(HOST0);
  const outbox = new Outbox({ storage: view, accountId: 'mobile' });

  /* --------------------------------------------- T666: the delete intent */

  /**
   * The session ids whose `delete` intent is stored but unconfirmed.
   *
   * The outbox is the **only** record: that is what makes "one intent per
   * session" survive a restart. A confirmed (or failed) entry is not pending —
   * a failure has already rolled the row back, so its id must not stay hidden.
   */
  async function pendingDeleteIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    let entries: OutboxEntry[];
    try {
      entries = await outbox.list();
    } catch {
      // A journal that cannot be read must not hide the conversation list.
      return ids;
    }
    for (const entry of entries) {
      if (entry.kind !== DELETE_KIND) continue;
      // A parked intent (`abandoned`) is still the user's deletion: the row must
      // stay hidden while the retry waits for the next connection.
      if (entry.status !== 'pending' && entry.status !== 'inflight' && entry.status !== 'abandoned')
        continue;
      const payload = (entry.payload ?? {}) as Record<string, unknown>;
      const id =
        typeof entry.session_id === 'string' && entry.session_id
          ? entry.session_id
          : typeof payload.session_id === 'string'
            ? payload.session_id
            : null;
      if (id) ids.add(id);
    }
    return ids;
  }

  async function writeRows(rows: ReadonlyArray<LocalWriteRow>): Promise<void> {
    const byStore = new Map<StoreName, Record<string, unknown>[]>();
    for (const row of rows) {
      const group = byStore.get(row.store) ?? [];
      group.push(row.doc);
      byStore.set(row.store, group);
    }
    for (const [store, docs] of byStore) await view.put(store, docs);
  }

  async function removeRows(refs: ReadonlyArray<RowRef>): Promise<void> {
    const byStore = new Map<StoreName, string[]>();
    for (const ref of refs) {
      const group = byStore.get(ref.store) ?? [];
      group.push(ref.key);
      byStore.set(ref.store, group);
    }
    for (const [store, keys] of byStore) await view.remove(store, keys);
  }

  function groupsOf(bundle: {
    session?: Record<string, unknown> | null;
    messages?: ReadonlyArray<Record<string, unknown>>;
    parts?: ReadonlyArray<Record<string, unknown>>;
  }): Array<{ store: StoreName; rows: Record<string, unknown>[] }> {
    const groups: Array<{ store: StoreName; rows: Record<string, unknown>[] }> = [];
    if (bundle.session) groups.push({ store: 'sessions', rows: [bundle.session] });
    if (bundle.messages && bundle.messages.length > 0) {
      groups.push({ store: 'messages', rows: [...bundle.messages] });
    }
    if (bundle.parts && bundle.parts.length > 0) {
      groups.push({ store: 'parts', rows: [...bundle.parts] });
    }
    return groups;
  }

  async function nextLocalSeq(): Promise<number> {
    let max = 0;
    for (const entry of await outbox.list()) max = Math.max(max, metaOf(entry).seq);
    return max + 1;
  }

  function newestFor(entries: ReadonlyArray<OutboxEntry>, localId: string): OutboxEntry | undefined {
    let best: OutboxEntry | undefined;
    let bestSeq = -1;
    for (const entry of entries) {
      const meta = metaOf(entry);
      if (meta.local_id !== localId) continue;
      if (meta.seq >= bestSeq) {
        best = entry;
        bestSeq = meta.seq;
      }
    }
    return best;
  }

  return {
    async readSession(sessionId) {
      if (!sessionId) return undefined;
      return view.loadSession(sessionId);
    },

    async readSessions() {
      const rows = await view.scan<Record<string, unknown>>('sessions');
      // T666: a pending delete hides its row for the whole offline window —
      // otherwise a reconnect that re-reads the server list paints a ghost row
      // the user already removed (the request has not landed yet).
      const hidden = await pendingDeleteIds();
      return rows.filter((row) => !isTombstone(row) && !hidden.has(String(row.id)));
    },

    async writeSession(bundle) {
      let written = 0;
      for (const group of groupsOf(bundle)) {
        if (!WRITE_STORES.has(group.store)) continue;
        await view.put(
          group.store,
          group.rows.filter((doc) => docKey(group.store, doc) !== undefined),
        );
        written += group.rows.length;
      }
      return written;
    },

    async writeSummaries(rows) {
      // The list page is the server's answer, and the server has not applied a
      // pending delete yet: writing its row back would un-tombstone a session
      // the user removed (the "ghost row" of T666), so those ids are skipped.
      const hidden = await pendingDeleteIds();
      const docs: Record<string, unknown>[] = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const id = typeof row.id === 'string' ? row.id : '';
        if (!id) continue;
        if (hidden.has(id)) continue;
        // An older page must not roll back a newer local title (`updated_at`
        // is the guard; the same rule the Web list fill uses).
        const existing = await view.get<Record<string, unknown>>('sessions', id);
        // A tombstone is a *deletion*, not an older state: a back-fill may never
        // overwrite it (the durable trace is what the reclaimer cascades from).
        if (existing && isTombstone(existing)) continue;
        const next = typeof row.updated_at === 'string' ? row.updated_at : '';
        const current = typeof existing?.updated_at === 'string' ? existing.updated_at : '';
        if (existing && current >= next) continue;
        docs.push(row);
      }
      if (docs.length === 0) return 0;
      await view.put('sessions', docs);
      return docs.length;
    },

    async enqueueWrite(input) {
      if (!input.local_id) throw new Error('local seam: local_id is required');
      const key = input.client_request_id ?? newRequestId();
      const rows = normaliseRows(input.rows);
      const refs = refsOf(rows);
      const existing = await outbox.get(key);
      if (existing && existing.status !== 'failed') {
        return {
          client_request_id: key,
          local_id: input.local_id,
          kind: input.kind,
          status: existing.status,
          deduped: true,
        };
      }
      const seq = existing ? metaOf(existing).seq : await nextLocalSeq();
      const payload = {
        ...(input.payload ?? {}),
        [LOCAL_META_KEY]: { local_id: input.local_id, rows: refs, seq },
      };
      let wrote = false;
      try {
        if (rows.length > 0) {
          await writeRows(rows);
          wrote = true;
        }
        if (existing) await outbox.retry(key);
        const entry = await outbox.enqueue({
          kind: input.kind as OutboxKind,
          payload,
          session_id: input.session_id ?? null,
          client_request_id: key,
          base: input.base ?? null,
        });
        return {
          client_request_id: entry.client_request_id,
          local_id: input.local_id,
          kind: input.kind,
          status: entry.status,
          deduped: existing !== undefined,
        };
      } catch (error) {
        if (wrote) await removeRows(refs).catch(() => undefined);
        throw error;
      }
    },

    async pendingWrites() {
      const entries = (await outbox.list()).filter(
        (entry) => entry.status === 'pending' || entry.status === 'inflight',
      );
      return entries
        .map((entry) => {
          const meta = metaOf(entry);
          const payload = { ...((entry.payload ?? {}) as Record<string, unknown>) };
          delete payload[LOCAL_META_KEY];
          return {
            client_request_id: entry.client_request_id,
            local_id: meta.local_id,
            kind: entry.kind as LocalWriteKind,
            session_id: entry.session_id,
            status: entry.status,
            payload,
            attempts: entry.attempts,
            next_retry_at: entry.next_retry_at ?? null,
            local_seq: meta.seq,
            created_at: entry.created_at,
          };
        })
        .sort((a, b) => a.local_seq - b.local_seq);
    },

    async ackWrite(localId, ack = {}) {
      const entries = await outbox.list();
      const entry = newestFor(entries, localId);
      if (entry) {
        // The optimistic row goes first: the server's row is written under its
        // own key, so one session/message can never render twice.
        await removeRows(metaOf(entry).rows);
        const rows = normaliseRows(ack.rows);
        if (rows.length > 0) await writeRows(rows);
        for (const other of entries) {
          if (metaOf(other).local_id === localId) {
            await view.remove('outbox', [other.client_request_id]);
          }
        }
      }
      return { local_id: localId, server_id: ack.server_id ?? null, deduped: entry === undefined };
    },

    async rejectWrite(localId, reason) {
      const entries = await outbox.list();
      const entry = newestFor(entries, localId);
      if (!entry) return { local_id: localId, restored: false };
      await removeRows(metaOf(entry).rows);
      let restored = false;
      if (entry.base && entry.kind !== 'prompt') {
        await view.put('sessions', [entry.base]);
        restored = true;
      }
      for (const other of entries) {
        if (metaOf(other).local_id === localId) {
          if (other.status === 'confirmed') {
            await view.remove('outbox', [other.client_request_id]);
          } else {
            await outbox.fail(other.client_request_id, reason ?? 'rejected');
          }
        }
      }
      return { local_id: localId, restored };
    },

    async deferWrite(localId, reason) {
      const entries = await outbox.list();
      const entry = newestFor(entries, localId);
      if (!entry) return { attempts: 0, exhausted: false, next_retry_at: null };
      try {
        // `retry` is the package's `§7.2` boundary: same key, +1 attempt, and
        // `next_retry_at` from its own 0.5 s → 30 s table.
        const next = await outbox.retry(entry.client_request_id);
        // Keep the reason visible in the journal: the diagnostics of "why is this
        // still queued" are the error, not the attempt counter.
        if (reason !== undefined) {
          await view.put('outbox', [{ ...next, last_error: describeError(reason) }]);
        }
        return {
          attempts: next.attempts,
          exhausted: false,
          next_retry_at: next.next_retry_at ?? null,
        };
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'attempts-exhausted') throw error;
        // The package's ceiling (20) is per run, not per intent: report the
        // budget as spent and let the caller park it until the next connection.
        return { attempts: entry.attempts, exhausted: true, next_retry_at: null };
      }
    },

    async parkWrite(localId, reason) {
      const entries = await outbox.list();
      const entry = newestFor(entries, localId);
      if (!entry) return { local_id: localId, attempts: 0 };
      // `abandoned`, not `failed`: `failed` is what a *refusal* leaves behind
      // (and `rejectWrite` has already removed the optimistic row for it). A
      // parked intent keeps its payload, its `base` and the row on screen.
      await view.put('outbox', [
        {
          ...entry,
          status: 'abandoned',
          last_error: describeError(reason),
          next_retry_at: null,
          updated_at: new Date().toISOString(),
          rev: entry.rev + 1,
        },
      ]);
      return { local_id: localId, attempts: entry.attempts };
    },

    async rearmWrites(kinds) {
      const wanted = kinds && kinds.length > 0 ? new Set<LocalWriteKind>(kinds) : null;
      let armed = 0;
      for (const entry of await outbox.list()) {
        if (entry.status !== 'abandoned') continue;
        if (wanted && !wanted.has(entry.kind as LocalWriteKind)) continue;
        await view.put('outbox', [
          {
            ...entry,
            status: 'pending',
            attempts: 0,
            next_retry_at: null,
            last_error: null,
            updated_at: new Date().toISOString(),
            rev: entry.rev + 1,
          },
        ]);
        armed += 1;
      }
      return armed;
    },

    /* --------------------------------------------------------- T666: delete */

    async pendingDeletes() {
      return [...(await pendingDeleteIds())].sort();
    },

    async deletedSessions() {
      const pending = await pendingDeleteIds();
      // `includeDeleted: true`: a tombstone is exactly what this asks for, and
      // the shared scan filter drops tombstones by default.
      const rows = await view.scan<Record<string, unknown>>('sessions', { includeDeleted: true });
      return rows
        .filter((row) => isTombstone(row) && !pending.has(String(row.id)))
        .map((row) => String(row.id))
        .sort();
    },

    async tombstoneSession(sessionId) {
      if (!sessionId) return;
      // Exactly the document `session.deleted` projects (`event-apply.ts`): one
      // spelling of a tombstone, so the reclaimer's waterline rules are untouched.
      await view.put('sessions', [{ id: sessionId, deleted: 1 }]);
    },

    async purgeSessionBody(sessionId) {
      const purged = { messages: 0, parts: 0 };
      if (!sessionId) return purged;
      for (const store of SESSION_BODY_STORES) {
        // `includeDeleted: true`: a tombstoned child is body too — the cascade
        // removes the rows, it never leaves a marker behind for a dead session.
        const rows = await view.scan<Record<string, unknown>>(store, {
          equals: { session_id: sessionId },
          includeDeleted: true,
        });
        const keys: string[] = [];
        for (const row of rows) {
          const key = docKey(store, row);
          if (key !== undefined) keys.push(key);
        }
        if (keys.length > 0) await view.remove(store, keys);
        purged[store] += keys.length;
      }
      return purged;
    },
  };
}
