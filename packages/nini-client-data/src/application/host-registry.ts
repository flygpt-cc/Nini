/**
 * `host-registry` (application) — **the one place a search slot is handed out**.
 *
 * v4 partitions the search side by host (§5.1): `parts.host_slot` is the row's
 * partition key, `hosts(slot)` is the allocator state, and `hosts_slot` is a
 * **partial** UNIQUE index (`WHERE slot >= 0`) so that many "not indexable"
 * hosts can coexist. This module owns the only statement sequence that turns a
 * `HostId` into one of those numbers (§7.2), and it is deliberately small: no
 * caching, no event bus, no search knowledge. `SqliteStorage` caches the answer
 * (`#slots`) and `search-indexer` will consume it; nobody else allocates.
 *
 * ## The three rules this file exists to keep
 *
 *   1. **Allocation is a write, and it belongs in the caller's transaction.**
 *      `ensureHostSlot()` therefore never opens one: it runs its statements
 *      through whatever transaction the caller already holds
 *      (`SqliteStorage#exclusive`). `registerHost()` is the standalone entry for
 *      the identity chain (pairing → `register` → first `parts` write, §13.6)
 *      and wraps the same function in `atomically()`.
 *   2. **No slot means `SLOT_NONE`, never NULL and never an exception.** A full
 *      per-account slot space must degrade to "this host is not searchable", not
 *      to "the message did not persist" — losing a message is worse than not
 *      finding it in search (§5.1.1, C15). The caller is told through the return
 *      value and an observable event, and the write continues with `-1`.
 *   3. **A number never changes.** Once a `hosts` row carries `slot >= 0` (or an
 *      explicit `-1`) it keeps it; recycling a slot needs all three of
 *      `parts_fts` / `search_docs` / `parts` to be empty for that range (§7.2),
 *      which is D13's job, not this slice's. A `NULL` slot is the only state
 *      this module is allowed to fill in, because `NULL` means "never
 *      registered" while `-1` means "registered, not indexable" — the very
 *      distinction that keeps `hosts.slot` nullable in `schema.sql` while
 *      `parts.host_slot` is `NOT NULL`.
 *
 * ## Why the SQL looks like this
 *
 *   - the free slot comes from **one** statement — a recursive CTE over
 *     `[0, maxSlots)` minus the slots already taken — so "find the lowest free
 *     number" does not become a loop of `SELECT`s;
 *   - the claim is one UPSERT that only fires when the row's slot is still
 *     `NULL` (`WHERE hosts.slot IS NULL`), so two writers cannot overwrite a
 *     slot that was already assigned — the loser either updates nothing or hits
 *     the partial UNIQUE index;
 *   - that constraint error is the only retryable outcome (`MAX_ATTEMPTS`), and
 *     the slot is **re-read** after the write instead of trusted from the
 *     optimistic computation, so a lost race costs one statement rather than a
 *     wrong partition key (D12's whole premise is that the number is decided in
 *     exactly one place).
 */

import type { HostId } from '../domain/types';
import { atomically } from '../infrastructure/sqlite/executor';
import type { SqlExecutor } from '../infrastructure/sqlite/executor';

/**
 * `parts.host_slot` / `hosts.slot` value for "this host has no search slot".
 *
 * Not `NULL`: `parts.host_slot` is `NOT NULL` (§5.1.1), because a bind of `NULL`
 * would make the *business* write fail, and a message that exists but is not
 * searchable is strictly better than a message that was never stored.
 */
export const SLOT_NONE = -1;

/**
 * The per-account slot space: `[0, MAX_SLOTS)` (§7.2).
 *
 * 1024 is the design's constant, not a tuning knob: the rowid is
 * `slot * 2**40 + local` and must stay inside `Number.MAX_SAFE_INTEGER`. It is
 * injectable (`maxSlots`) **only** so a test can fill the space without creating
 * 1024 hosts.
 */
export const MAX_SLOTS = 1024;

/** How many times a claim is retried after the partial UNIQUE index rejects it. */
const MAX_ATTEMPTS = 3;

/** The slot of one host, or `NULL`/absent when the row does not exist yet. */
const EXISTING_SLOT_SQL = 'SELECT slot FROM hosts WHERE host_id = ?';

/**
 * The lowest free slot in `[0, maxSlots)`, as **one** statement.
 *
 * `n < ?` is not redundant: the recursive seed is always `0`, so without it a
 * zero-slot space (`maxSlots = 0`, a test construct) would offer slot 0.
 * `n NOT IN (SELECT slot FROM hosts WHERE slot >= 0)` is exact because the
 * partial index guarantees those values are distinct; `min(n)` is `NULL` when
 * every candidate is taken, which is the exhaustion signal (§7.2: no wrapping,
 * no silent `0`).
 */
const FREE_SLOT_SQL =
  'WITH RECURSIVE candidate(n) AS (' +
  'SELECT 0 UNION ALL SELECT n + 1 FROM candidate WHERE n + 1 < ?' +
  ') SELECT min(n) AS slot FROM candidate WHERE n < ? ' +
  'AND n NOT IN (SELECT slot FROM hosts WHERE slot >= 0)';

/**
 * Claim a slot for `host_id`, or fill in a row that exists with a `NULL` slot.
 *
 *   - no row           → insert it with the computed slot;
 *   - row with `NULL`  → write the slot (this is the `put('hosts', …)` shape);
 *   - row with a slot  → **not written**, so a concurrent allocator cannot
 *     overwrite a number that was already handed out.
 */
const CLAIM_SLOT_SQL =
  'INSERT INTO hosts (host_id, slot, data_epoch, doc) VALUES (?, ?, ?, ?) ' +
  'ON CONFLICT(host_id) DO UPDATE SET slot = excluded.slot, ' +
  'data_epoch = coalesce(hosts.data_epoch, excluded.data_epoch) ' +
  'WHERE hosts.slot IS NULL';

/** What the allocator did, and why. Returned, never thrown (§5.1.1, C15). */
export interface HostSlotResolution {
  /** `[0, maxSlots)` once assigned, `SLOT_NONE` when the space is full. */
  slot: number;
  /** `true` when this call is the one that wrote (or filled in) the slot. */
  created: boolean;
  /** `true` when `slot === SLOT_NONE` — the host is simply not indexable. */
  exhausted: boolean;
}

/** Emitted when a host could not be given a slot; never fatal to the caller. */
export interface HostSlotEvent {
  type: 'host_slot_exhausted';
  host_id: string;
  max_slots: number;
}

export interface HostSlotOptions {
  /** `[0, maxSlots)`; defaults to `MAX_SLOTS`. Tests inject a small number. */
  maxSlots?: number;
  /** Stamped into the `hosts.doc` of a newly created row. */
  now?: () => string;
  /** Observability only (ops-gate counters live upstream). */
  onEvent?: (event: HostSlotEvent) => void;
}

/**
 * Resolve `hostId` → slot, allocating inside the **caller's** transaction.
 *
 * This is the function `SqliteStorage` calls on a cache miss (`#resolveSlot`):
 * the caller already holds `#exclusive`, so these statements join its
 * transaction and the `parts` rows that follow are written against a slot that
 * was committed together with them — never `NULL`, never a second transaction
 * opened from inside a read (§5.1.1).
 *
 * Cost: **one** statement when the host already has a slot; four when the
 * allocator has to create the row (`SELECT slot`, `SELECT min`, `UPSERT`,
 * `SELECT slot`) — a one-off per host per process, because the caller caches.
 */
export async function ensureHostSlot(
  exec: SqlExecutor,
  hostId: HostId | string,
  options: HostSlotOptions = {},
): Promise<HostSlotResolution> {
  const host = String(hostId);
  const maxSlots = normalizeMaxSlots(options.maxSlots);
  const now = options.now ?? (() => new Date().toISOString());

  for (let attempt = 1; ; attempt += 1) {
    const existing = await exec.get<{ slot: unknown }>(EXISTING_SLOT_SQL, [host]);
    const assigned = asSlot(existing?.slot);
    if (assigned !== null) {
      return { slot: assigned, created: false, exhausted: assigned === SLOT_NONE };
    }

    const free = await exec.get<{ slot: unknown }>(FREE_SLOT_SQL, [maxSlots, maxSlots]);
    const computed = asSlot(free?.slot);
    const wanted = computed === null || computed < 0 ? SLOT_NONE : computed;
    const doc = JSON.stringify({
      host_id: host,
      slot_allocated_at: now(),
      indexable: wanted !== SLOT_NONE,
    });

    try {
      await exec.run(CLAIM_SLOT_SQL, [host, wanted, 0, doc]);
    } catch (error) {
      // The partial UNIQUE index rejected the candidate: another writer claimed
      // it between our `SELECT min` and this statement. Look again.
      if (attempt < MAX_ATTEMPTS && isSlotConflict(error)) continue;
      throw error;
    }

    // Read the authority back: on a `host_id` conflict the UPDATE is a no-op, so
    // the value this row actually carries is the only one worth returning.
    const claimed = await exec.get<{ slot: unknown }>(EXISTING_SLOT_SQL, [host]);
    const slot = asSlot(claimed?.slot) ?? SLOT_NONE;
    if (slot === SLOT_NONE) {
      options.onEvent?.({ type: 'host_slot_exhausted', host_id: host, max_slots: maxSlots });
    }
    return { slot, created: true, exhausted: slot === SLOT_NONE };
  }
}

/**
 * `host-registry.register(host)` — allocate in its **own** transaction.
 *
 * `HostCatalog.register` (§5.4 identity chain) is the production caller: pairing
 * has happened, the `hosts` row must exist before the first `parts` write, and
 * the slot must be durable before the row that needs it. Standalone callers get
 * the transaction here; `SqliteStorage`'s cache-miss path uses
 * `ensureHostSlot()` instead because it is already inside one.
 */
export async function registerHost(
  exec: SqlExecutor,
  hostId: HostId | string,
  options: HostSlotOptions = {},
): Promise<HostSlotResolution> {
  return atomically(exec, () => ensureHostSlot(exec, hostId, options));
}

export interface HostRegistryOptions extends HostSlotOptions {
  executor: SqlExecutor;
  /**
   * Called **after** a successful registration with the resolved slot — the one
   * wiring point for `SqliteStorage.noteHostSlot()`. A callback rather than a
   * storage reference keeps this module free of an infrastructure import (and
   * keeps the dependency arrow pointing one way).
   */
  onSlot?: (host: HostId, slot: number) => void;
}

/** Counters for ops-gate: a silent downgrade is the bug, not the downgrade. */
export interface HostRegistryStats {
  host_registered_total: number;
  host_slot_exhausted_total: number;
}

/**
 * The `ports.HostCatalog` slot half: `register(host)` → slot number.
 *
 * Small on purpose — the rest of `HostCatalog` (machine_id mapping, epoch,
 * transportFor) belongs to a later slice; this one only needs to be *the*
 * allocator so that no other module grows its own copy of the SQL above.
 */
export class HostRegistry {
  readonly #exec: SqlExecutor;
  readonly #options: HostRegistryOptions;
  readonly #stats: HostRegistryStats = {
    host_registered_total: 0,
    host_slot_exhausted_total: 0,
  };

  constructor(options: HostRegistryOptions) {
    this.#exec = options.executor;
    this.#options = options;
  }

  /** Registrations and downgrades since construction (ops-gate, §5.1.1). */
  get stats(): HostRegistryStats {
    return { ...this.#stats };
  }

  /**
   * Register `hostId` and return its slot — including `SLOT_NONE` when the
   * account has no free slot left. Never throws for exhaustion.
   */
  async register(hostId: HostId): Promise<number> {
    const result = await registerHost(this.#exec, hostId, {
      maxSlots: this.#options.maxSlots,
      now: this.#options.now,
      onEvent: (event) => {
        this.#stats.host_slot_exhausted_total += 1;
        this.#options.onEvent?.(event);
      },
    });
    this.#stats.host_registered_total += 1;
    this.#options.onSlot?.(hostId, result.slot);
    return result.slot;
  }
}

/** `maxSlots` as an integer in `[0, MAX_SLOTS]`; a bad value is a test bug. */
function normalizeMaxSlots(value: number | undefined): number {
  if (value === undefined) return MAX_SLOTS;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`host-registry: maxSlots must be a non-negative number, got ${value}`);
  }
  return Math.min(Math.floor(value), MAX_SLOTS);
}

/** `null` unless the column holds an integer (`NULL` = "not assigned yet"). */
function asSlot(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return null;
}

/**
 * Did this error come from the partial UNIQUE index on `hosts.slot`?
 *
 * The drivers disagree on the shape (`node:sqlite` throws `ERR_SQLITE_ERROR`
 * with a message and an `errcode`), so both are checked: `SQLITE_CONSTRAINT_UNIQUE`
 * is 2067 and every constraint error has a primary code of 19.
 */
function isSlotConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = Number((error as { errcode?: unknown }).errcode ?? 0);
  if (code === 2067 || (code & 0xff) === 19) return true;
  const message = String((error as { message?: unknown }).message ?? '');
  return /UNIQUE constraint failed/i.test(message) || /hosts_slot/i.test(message);
}
