/**
 * `sync-policy` (application) — **what gets synced, and what gets evicted**
 * (T654).
 *
 * The local database is a *materialised cache*, not a mirror: "按需同步" means
 * the console pulls a session's summary with the list, its transcript only when
 * the user opens it, and never sweeps the whole history in the background. This
 * file is the one place that states those numbers, so the wiring
 * (`composition/local-web`) and the console do not each invent a default.
 *
 * Four knobs, and why each exists:
 *
 *   - `scope: 'open-only'` — the only supported value today. It is a **name**,
 *     not a flag: a future `'recent-window'` scope would have to be a new value
 *     (and a new review), not a second boolean nobody can trace.
 *   - `prefetchPages: 1` — a scroll/next-page trigger pulls **one adjacent
 *     page**, never a chain. Clamped to `0..1`: a policy that asked for two
 *     pages would be "background sweeping history", which this task forbids.
 *   - `retentionMonths` — transcript bodies older than this (last access ≈
 *     update time) are evicted. `'permanent'` turns the age rule off; the size
 *     cap below still applies, because a permanent retention that ignores the
 *     disk is a full disk. **Default 6 months, minimum 3** (T655 owns the UI
 *     that may set it). T728: this rule applies to `live` rows only — a
 *     `replicas` row has no other copy to refill from.
 *   - `maxBytes` — a hard ceiling for the cached bodies, measured as the UTF-8
 *     byte length of the serialised `messages` + `parts` rows. Eviction is by
 *     whole session, oldest touch first, so the cache can never be left with
 *     half a transcript. T728: `live` bodies go first and `replicas` last, with
 *     a reserve (`SYNC_REPLICAS_FLOOR_RATIO`) for the copies.
 *
 * Everything here is pure (no storage, no clock of its own): the caller injects
 * `nowMs`, which is what makes the retention tests deterministic.
 *
 * T694 (§v2.1-4 "bodyless agent rows") adds a **second, separate** plan
 * ({@link planSummaryEviction}) — never a branch inside
 * {@link planBodyEviction}. Reasons, in one line: a body plan may only ever
 * drop something the service can refill, while an empty summary row has no body
 * to lose; folding the two would put a "delete the row" case inside a function
 * whose callers all assume "the summary row survives" (that is exactly the
 * assumption T728's `live` branch encodes), and one wrong predicate there
 * deletes a rewrite of somebody's only copy instead of a cache entry.
 */

import { isNonCoreAgentRow, type AgentClassMap } from '../domain/agent-class';
import { isTombstone } from '../domain/types';

/** The one sync scope this build knows. */
export const SYNC_SCOPE_OPEN_ONLY = 'open-only';
export type SyncScope = typeof SYNC_SCOPE_OPEN_ONLY;

/** How long transcript bodies are kept. `'permanent'` disables the age rule. */
export type SyncRetention = number | 'permanent';

/** Default transcript retention: six months (product default). */
export const SYNC_DEFAULT_RETENTION_MONTHS = 6;

/** Minimum settable retention: three months (T655 exposes 3 / 6 / permanent). */
export const SYNC_MIN_RETENTION_MONTHS = 3;

/**
 * Default body cap: 1 GiB of serialised transcript. Local transcript bodies are
 * text, so this is far more history than most people will ever page through,
 * while still being a number a settings screen can show.
 */
export const SYNC_DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Smallest cap a **settings screen** accepts: 256 MiB.
 *
 * The resolver deliberately stays permissive — `resolveSyncPolicy({ maxBytes: 1 })`
 * is how the eviction tests force a sweep — so this floor belongs to the layer
 * that reads a number typed by a user, not to `resolveSyncPolicy`. Below 256 MiB
 * a sync of a few long conversations can exceed the whole budget, which turns
 * "keep my recent history" into "keep almost nothing".
 *
 * There is **no upper bound**: a machine with a large disk may keep whatever it
 * wants, and the size cap is a policy of the app, not a platform limit. (A
 * browser still runs into the origin quota first, and says so in diagnostics
 * rather than pretending the ceiling was ours.)
 */
export const SYNC_MIN_MAX_BYTES = 256 * 1024 * 1024;

/** `prefetchPages` is a one-page budget; anything above it is clamped down. */
export const SYNC_MAX_PREFETCH_PAGES = 1;

/**
 * T728 (ADR §9.2 / §14) — how much of `maxBytes` the size pass must leave for
 * `replicas` bodies.
 *
 * A `replicas` row is not a cache entry: the authority stopped listing that
 * session, so the local copy is the only copy left (ADR §8.1). Evicting it is
 * data loss, not a cache miss — which is why the age rule skips it entirely and
 * the size rule only touches it after every `live` body is gone, and then stops
 * before what remains for replicas would drop below this share of the cap.
 *
 * The cap is otherwise hard (the disk is a real limit), so the trade is made
 * explicit: a single session whose removal would break the reserve is kept, and
 * the plan then reports a `retainedBytes` above `maxBytes`. That residue is
 * bounded by the reserve plus one whole session — never unbounded growth.
 */
export const SYNC_REPLICAS_FLOOR_RATIO = 0.75;

/**
 * ADR §8.1 — the two states a local row may hold. `live` means "the authority
 * listed it recently"; `replicas` means "it is gone from the listing, only this
 * copy is left". Anything else (including a row written before T727, which has
 * no field at all) is treated as a cache entry.
 */
export type LocalState = 'live' | 'replicas';

/**
 * One month, as the retention clock counts it. 30 days (not a calendar month):
 * a cache cutoff must not need a timezone/calendar to be reproducible, and a
 * 180-day six-month window is what the product copy already says.
 */
export const SYNC_MONTH_MS = 30 * 24 * 60 * 60 * 1000;

/** What a caller may pass in (settings UI, tests, a future policy store). */
export interface SyncPolicyInput {
  scope?: SyncScope | string;
  prefetchPages?: number;
  retentionMonths?: SyncRetention;
  maxBytes?: number;
}

/** The resolved policy every part of the layer reads (never `undefined`). */
export interface SyncPolicy {
  readonly scope: SyncScope;
  readonly prefetchPages: number;
  readonly retentionMonths: SyncRetention;
  readonly maxBytes: number;
}

/**
 * Resolve a caller's (partial) policy against the product defaults.
 *
 * Every field is validated here rather than at the call site: a bad number from
 * a settings store must land on a documented value, never on `NaN` that
 * silently disables eviction.
 */
export function resolveSyncPolicy(input?: SyncPolicyInput | null): SyncPolicy {
  const scope: SyncScope =
    input?.scope === SYNC_SCOPE_OPEN_ONLY ? SYNC_SCOPE_OPEN_ONLY : SYNC_SCOPE_OPEN_ONLY;

  const requestedPages =
    typeof input?.prefetchPages === 'number' && Number.isFinite(input.prefetchPages)
      ? Math.trunc(input.prefetchPages)
      : SYNC_MAX_PREFETCH_PAGES;
  const prefetchPages = Math.min(SYNC_MAX_PREFETCH_PAGES, Math.max(0, requestedPages));

  const retentionMonths = resolveRetention(input?.retentionMonths);

  const requestedBytes =
    typeof input?.maxBytes === 'number' && Number.isFinite(input.maxBytes)
      ? Math.trunc(input.maxBytes)
      : SYNC_DEFAULT_MAX_BYTES;
  const maxBytes = requestedBytes > 0 ? requestedBytes : SYNC_DEFAULT_MAX_BYTES;

  return { scope, prefetchPages, retentionMonths, maxBytes };
}

function resolveRetention(value: SyncRetention | undefined): SyncRetention {
  if (value === 'permanent') return 'permanent';
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return SYNC_DEFAULT_RETENTION_MONTHS;
  }
  const months = Math.trunc(value);
  // Below the floor is a policy mistake, not a request for "keep an hour": a
  // 0-month retention would evict a conversation the user just closed.
  return Math.max(SYNC_MIN_RETENTION_MONTHS, months);
}

/** The product default (`scope:'open-only'`, 6 months, 1 GiB). */
export const DEFAULT_SYNC_POLICY: SyncPolicy = resolveSyncPolicy();

/**
 * The age cutoff in epoch ms, or `null` when the age rule is off (`permanent`).
 */
export function syncRetentionCutoffMs(policy: SyncPolicy, nowMs: number): number | null {
  if (policy.retentionMonths === 'permanent') return null;
  return nowMs - policy.retentionMonths * SYNC_MONTH_MS;
}

/** One session's cached bodies, as the eviction planner sees them. */
export interface SessionBodyStat {
  sessionId: string;
  /** UTF-8 bytes of the serialised `messages` + `parts` rows. */
  bytes: number;
  messages: number;
  parts: number;
  /** Last touch (access, update or newest row) in epoch ms. */
  touchedAt: number;
  /**
   * T728 — the row's `local_state`, filled by the caller (`bodyStats()` in
   * `composition/local-web`). Absent/unknown means `live`: every row written
   * before T727 has no field, and it is a cache entry like any other. Only the
   * exact string `'replicas'` earns the exemption, so a corrupt value degrades
   * to "evictable", never to "never evicted".
   */
  localState?: LocalState;
}

export type BodyEvictionReason = 'retention' | 'bytes';

export interface BodyEvictionPlan {
  /** Whole sessions to evict: age victims first, then size victims in plan order. */
  evict: string[];
  /** Why each session is in {@link evict}. */
  reasons: Record<string, BodyEvictionReason>;
  /**
   * Bytes that remain after the plan. `≤ maxBytes` **except** when the
   * `replicas` reserve (`SYNC_REPLICAS_FLOOR_RATIO`) stopped the pass — see
   * `planBodyEviction`.
   */
  retainedBytes: number;
  /** Bytes the plan removes. */
  evictedBytes: number;
}

/**
 * Decide what body cache to drop — **pure**, so it is the same decision in a
 * test and in the browser.
 *
 * Three rules, in this order, and the order matters:
 *
 *   1. **Age, `live` only** — a `live` session whose last touch is before the
 *      retention cutoff goes first, whatever its size. Reopening it refills from
 *      the service, so age is not data loss, it is a cache miss. A `replicas`
 *      session is never even a candidate: the service no longer lists it, so
 *      there is nothing to refill from (ADR §9.2).
 *   2. **Size, `live` before `replicas`** — if the survivors still exceed
 *      `maxBytes`, drop cache entries first and only then the copies. The
 *      comparison key is stated once, in {@link compareEvictionOrder}: state
 *      (`live` before `replicas`), then the least recently touched, then
 *      `sessionId` so the same input always produces the same plan.
 *   3. **The replicas reserve** — while shrinking the replicas tail, a session
 *      is skipped if removing it would leave less than
 *      `maxBytes * SYNC_REPLICAS_FLOOR_RATIO` bytes of replicas. Because the
 *      state key puts every `live` session ahead of every replica, this line can
 *      only be reached once the cache entries are gone, and it is what keeps the
 *      last quarter of the budget from being bought with the only copy of
 *      somebody's conversation.
 *
 * The unit is the **session**, never a row: a half-evicted transcript would
 * render a conversation that is missing its middle, which is worse than a miss.
 */
export function planBodyEviction(
  stats: ReadonlyArray<SessionBodyStat>,
  policy: SyncPolicy,
  nowMs: number,
): BodyEvictionPlan {
  const cutoff = syncRetentionCutoffMs(policy, nowMs);
  const reasons: Record<string, BodyEvictionReason> = {};
  let evictedBytes = 0;

  // Pass 1 — age. `replicas` rows are carried straight through: they are not
  // cache entries, so the retention clock has nothing to say about them.
  const survivors: SessionBodyStat[] = [];
  for (const stat of stats) {
    if (isReplica(stat)) {
      survivors.push(stat);
      continue;
    }
    if (cutoff !== null && stat.touchedAt < cutoff) {
      reasons[stat.sessionId] = 'retention';
      evictedBytes += stat.bytes;
      continue;
    }
    survivors.push(stat);
  }

  // Pass 2 — size, in the documented key order.
  const order = [...survivors].sort(compareEvictionOrder);

  let retainedBytes = survivors.reduce((sum, stat) => sum + stat.bytes, 0);
  let replicaBytes = survivors.reduce((sum, stat) => (isReplica(stat) ? sum + stat.bytes : sum), 0);
  const replicaReserve = Math.floor(policy.maxBytes * SYNC_REPLICAS_FLOOR_RATIO);
  const evictedBySize: SessionBodyStat[] = [];

  for (const stat of order) {
    if (retainedBytes <= policy.maxBytes) break;
    if (isReplica(stat) && replicaBytes - stat.bytes < replicaReserve) {
      // Removing this copy would take the replicas tail below the reserve.
      // Skip it (a smaller, newer replica may still fit under the line) — the
      // remaining residue is reported through `retainedBytes > maxBytes`.
      continue;
    }
    reasons[stat.sessionId] = 'bytes';
    evictedBytes += stat.bytes;
    retainedBytes -= stat.bytes;
    if (isReplica(stat)) replicaBytes -= stat.bytes;
    evictedBySize.push(stat);
  }

  const evict = [
    ...stats
      .filter((stat) => reasons[stat.sessionId] === 'retention')
      .sort((a, b) => a.touchedAt - b.touchedAt || compareIds(a.sessionId, b.sessionId))
      .map((stat) => stat.sessionId),
    ...evictedBySize.map((stat) => stat.sessionId),
  ];

  return { evict, reasons, retainedBytes, evictedBytes };
}

/** The exact string that earns the "only copy" treatment (see `LocalState`). */
function isReplica(stat: SessionBodyStat): boolean {
  return stat.localState === 'replicas';
}

/**
 * The size pass's comparison key, stated once (T728).
 *
 *   1. **state** — `live` (0) before `replicas` (1). A cache entry goes before
 *      the only copy, even when the copy is older.
 *   2. **last touch** — least recently touched first: that is the one a user is
 *      least likely to miss.
 *   3. **session id** — a total order, so the same input plans the same order.
 */
function compareEvictionOrder(a: SessionBodyStat, b: SessionBodyStat): number {
  const rank = (stat: SessionBodyStat): number => (isReplica(stat) ? 1 : 0);
  return rank(a) - rank(b) || a.touchedAt - b.touchedAt || compareIds(a.sessionId, b.sessionId);
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/* ------------------------------------------- T694: empty agent summary rows */

/**
 * Why an **empty summary row** is retired (ADR §v2.1-4, "bodyless 且从完整列表
 * 消失的 agent 行"). A separate reason code from {@link BodyEvictionReason}
 * because it is a different kind of deletion: no cache entry is freed (there is
 * no body), a row that cannot be refilled on its own is.
 */
export type SummaryEvictionReason = 'empty-agent-summary';

/** Everything a pass can report as a reason (body plans and summary plans). */
export type EvictionReason = BodyEvictionReason | SummaryEvictionReason;

/**
 * One row as the **second list** sees it: the whole stored `sessions` document
 * (the plan reads `agent` / `deleted` / the two clocks from it) plus the one
 * fact it cannot know by itself — whether a transcript exists on disk.
 */
export interface SessionSummaryStat {
  sessionId: string;
  /** The stored row. `agent`, `deleted`, `last_seen_at`, `updated_at` are read. */
  doc: Record<string, unknown>;
  /**
   * `true` when this session still has at least one message/part row on disk.
   * Such a row belongs to {@link planBodyEviction} (T728) and is **never** this
   * plan's victim, whatever its clock says.
   */
  hasBody: boolean;
}

export interface SummaryEvictionPlan {
  /** Rows to delete (whole summary rows), oldest clock first, then id. */
  evict: string[];
  /** Why each row is in {@link evict}. */
  reasons: Record<string, SummaryEvictionReason>;
}

/** Which field supplied the clock, or `null` when neither is usable. */
export type SummaryClockSource = 'last_seen_at' | 'updated_at';

/**
 * The age clock for a row with no body — **stated once**, because the plan and
 * the delete-time re-check must agree on it or a row could be planned with one
 * rule and rejected with another.
 *
 * Rule (ADR §v2.1-4): `last_seen_at` first — it is stamped by every list page /
 * event / back-fill since T727 ('the authority told us about this row then').
 * Rows written **before** T727 carry no such field, so the fallback is
 * `updated_at`, which every row has had since the first slice. Neither usable
 * (missing, blank, unparseable) ⇒ `null`, and a row with no clock is **never**
 * deleted: an unknown age is not an old age.
 */
export function summaryClockMs(doc: Record<string, unknown>): {
  ms: number | null;
  from: SummaryClockSource | null;
} {
  const seen = parseEpochMs(doc['last_seen_at']);
  if (seen !== null) return { ms: seen, from: 'last_seen_at' };
  const updated = parseEpochMs(doc['updated_at']);
  if (updated !== null) return { ms: updated, from: 'updated_at' };
  return { ms: null, from: null };
}

/**
 * The **second list** (T694 / ADR §v2.1-4 另一半): which *empty agent summary
 * rows* are past the retention age and should be deleted.
 *
 * Why it exists: `planBodyEviction` only ever receives sessions with a body
 * (`bodyStats()` filters `bytes > 0`), so a session the user listed but never
 * opened — and that the agent later stopped listing — has **no** eviction path
 * at all. Every list refresh writes such rows, so `sessions` grows monotonically
 * with the number of sessions ever listed (T728 report, risk ⑥).
 *
 * Four conditions, all required, and each one is a bug if dropped:
 *
 *   1. **no body** (`hasBody === false`) — a row with a body is T728's, and
 *      deleting it here would retire the only copy of an offline agent's
 *      conversation (age/`replicas`/capacity rules never even see it). This is
 *      the ordering invariant between the two lists.
 *   2. **not a tombstone** — `deleted: 1` is the durable "this was deleted"
 *      record the retention sweep owns (`application/retention.ts`, 7 days +
 *      seq watermark); eviction is not purge (the same line T728 draws).
 *   3. **an agent row** — `isNonCoreAgentRow(doc, classes)`, i.e. `doc.agent`
 *      is a non-core **profile id**. Never the literal `'core'`/transport test
 *      (§v2.1-1), and `classes === null` (no directory) answers `false` for
 *      every row ⇒ **no deletions**. Conservative direction: without a
 *      directory we cannot tell an agent row from a core row, and core rows get
 *      their delete right from the server, not from a local clock.
 *   4. **age** — {@link summaryClockMs} before `nowMs - retentionMonths`
 *      (`syncRetentionCutoffMs`, the same 6-month default and the same
 *      `'permanent'` off-switch as the body rule; **no new threshold**).
 *
 * Ordering: by clock, then session id, so the same input always plans the same
 * `evict` array (the console's eviction report is compared in tests).
 */
export function planSummaryEviction(
  stats: ReadonlyArray<SessionSummaryStat>,
  classes: AgentClassMap | null,
  policy: SyncPolicy,
  nowMs: number,
): SummaryEvictionPlan {
  const cutoff = syncRetentionCutoffMs(policy, nowMs);
  const reasons: Record<string, SummaryEvictionReason> = {};
  if (cutoff === null) return { evict: [], reasons }; // `permanent`: nothing ages out

  const victims: Array<{ sessionId: string; at: number }> = [];
  for (const stat of stats) {
    const doc = stat.doc;
    if (!doc || typeof doc !== 'object') continue;
    if (stat.hasBody) continue; // 1. T728 owns every row with a body
    if (isTombstone(doc)) continue; // 2. a tombstone is retention's
    if (!isNonCoreAgentRow(doc, classes)) continue; // 3. agent rows only
    const clock = summaryClockMs(doc);
    if (clock.ms === null || clock.ms >= cutoff) continue; // 4. age
    reasons[stat.sessionId] = 'empty-agent-summary';
    victims.push({ sessionId: stat.sessionId, at: clock.ms });
  }

  victims.sort((a, b) => a.at - b.at || compareIds(a.sessionId, b.sessionId));
  return { evict: victims.map((victim) => victim.sessionId), reasons };
}

/** ISO string / epoch number → epoch ms; anything else → `null` (never `NaN`). */
function parseEpochMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
