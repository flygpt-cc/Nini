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
 *     that may set it).
 *   - `maxBytes` — a hard ceiling for the cached bodies, measured as the UTF-8
 *     byte length of the serialised `messages` + `parts` rows. Eviction is by
 *     whole session, oldest touch first, so the cache can never be left with
 *     half a transcript.
 *
 * Everything here is pure (no storage, no clock of its own): the caller injects
 * `nowMs`, which is what makes the retention tests deterministic.
 */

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
}

export type BodyEvictionReason = 'retention' | 'bytes';

export interface BodyEvictionPlan {
  /** Whole sessions to evict, oldest touch first (the order to delete in). */
  evict: string[];
  /** Why each session is in {@link evict}. */
  reasons: Record<string, BodyEvictionReason>;
  /** Bytes that remain after the plan (≤ `maxBytes` unless `permanent`). */
  retainedBytes: number;
  /** Bytes the plan removes. */
  evictedBytes: number;
}

/**
 * Decide what body cache to drop — **pure**, so it is the same decision in a
 * test and in the browser.
 *
 * Two passes, in this order, and the order matters:
 *
 *   1. **Age** — a session whose last touch is before the retention cutoff goes
 *      first, whatever its size. Reopening it refills from the service, so age
 *      is not data loss, it is a cache miss.
 *   2. **Size** — if the survivors still exceed `maxBytes`, drop the
 *      least-recently-touched survivors until the total fits. Never drop *all*
 *      of them behind the user's back when one oversized digest is left: the
 *      oldest session is a cache entry, not a quota error.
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

  const survivors: SessionBodyStat[] = [];
  for (const stat of stats) {
    if (cutoff !== null && stat.touchedAt < cutoff) {
      reasons[stat.sessionId] = 'retention';
      evictedBytes += stat.bytes;
      continue;
    }
    survivors.push(stat);
  }

  // Oldest touch first: the least recently used cache entry is the one a user
  // is least likely to miss. `sessionId` breaks ties so the plan is stable.
  survivors.sort((a, b) => a.touchedAt - b.touchedAt || compareIds(a.sessionId, b.sessionId));

  let retainedBytes = survivors.reduce((sum, stat) => sum + stat.bytes, 0);
  let index = 0;
  while (retainedBytes > policy.maxBytes && index < survivors.length) {
    const stat = survivors[index];
    index += 1;
    reasons[stat.sessionId] = 'bytes';
    evictedBytes += stat.bytes;
    retainedBytes -= stat.bytes;
  }

  const evict = [
    ...stats
      .filter((stat) => reasons[stat.sessionId] === 'retention')
      .sort((a, b) => a.touchedAt - b.touchedAt || compareIds(a.sessionId, b.sessionId))
      .map((stat) => stat.sessionId),
    ...survivors.slice(0, index).map((stat) => stat.sessionId),
  ];

  return { evict, reasons, retainedBytes, evictedBytes };
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
