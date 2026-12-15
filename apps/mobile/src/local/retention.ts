/**
 * T665 — the phone's **local retention**: how long a transcript body stays on
 * this device, and what is evicted when the cache is too big.
 *
 * The policy itself is the package's (`application/sync-policy`): the number
 * line (`permanent | 3..N months`, default 6, and the package's body cap) and
 * the eviction
 * plan (`planBodyEviction` — whole sessions, oldest touch first, age pass
 * before size pass) are **imported, never re-stated**. This file contributes
 * exactly two things the package cannot:
 *
 *   1. **The settings half** — reading the user's choice out of AsyncStorage:
 *      the retention (T665) and, on the same rule, the **body cap in MiB**
 *      (T677). The package documents a 3-month floor as an internal backstop
 *      that *clamps*; the product forbids silently turning 「1 个月」 into
 *      「3 个月」 — and likewise refuses a cap below `SYNC_MIN_MAX_BYTES`. So the
 *      rejects live here (the same rule the Web dialog applies in
 *      `apps/web/src/lib/retentionSetting.ts`), and the accepted values are
 *      handed straight to `resolveSyncPolicy` — there is no second set of
 *      numbers and no second eviction algorithm.
 *   2. **The mobile body statistics + deletion** — the Web layer measures its
 *      in-memory read model; the phone has no `QueryEngine`, only the storage
 *      port. `sessionBodyStats` reads the same three stores and measures the
 *      same thing (UTF-8 bytes of the serialised `messages` + `parts` rows), so
 *      a byte cap means the same number on both platforms.
 *
 * ## The rules this file must keep (they are the product's, not this file's)
 *
 *   - `permanent` turns **only** the age rule off. The size cap still applies:
 *     permanent retention that ignored the disk is a full disk.
 *   - Below 3 months is **rejected, not clamped** — and a stored value below
 *     the floor falls back to the default (6) with a diagnostic, never to 3
 *     (a number the user never chose).
 *   - Eviction is **whole-session**: `messages` first, then `parts`, so a kill
 *     between the two leaves 「需同步」 (a cache miss) instead of a transcript
 *     with holes. The session row stays, so the list still renders.
 *   - **T728 / ADR §9.2**: a `replicas` row is not a cache entry. The age rule
 *     exempts it, the size pass drops every `live` body first, and if one is
 *     still reached it is retired **with its summary row** (invariant I2) —
 *     see `evictReplica`. Only the exact `local_state === 'replicas'` counts;
 *     anything else is a cache entry.
 *   - **T737**: a bodyless **non-core agent** summary row older than the same
 *     `retentionMonths` is retired by the package's `planSummaryEviction`
 *     (`last_seen_at` → `updated_at` → never). It needs the agent directory;
 *     without it the plan answers 「no victims」, which is the conservative
 *     direction.
 *   - **Tombstones are not touched.** They carry no text, they are the durable
 *     "this was deleted" record (7 days + `applied_seq` 4096, `application/
 *     retention.ts`), and their retention is a different rule that this sweep
 *     must not rewrite.
 *   - Reopening an evicted session hydrates from the service and writes the
 *     same rows back under their own ids, so a refilled session has the right
 *     row count and **no duplicate rows** (`put` is keyed by `docKey`).
 *
 * ## When it runs
 *
 * `boot.ts` calls {@link runMobileRetention} once, right after the encrypted
 * database opens (before the first session is opened), and logs one structured
 * line. A sweep failure is a warning, never a failed open: local data is an
 * optimisation and maintenance must not become a gate.
 */

import {
  SYNC_DEFAULT_MAX_BYTES,
  SYNC_DEFAULT_RETENTION_MONTHS,
  SYNC_MIN_MAX_BYTES,
  SYNC_MIN_RETENTION_MONTHS,
  SYNC_MONTH_MS,
  isNonCoreAgentRow,
  isTombstone,
  planBodyEviction,
  planSummaryEviction,
  resolveSyncPolicy,
  summaryClockMs,
  syncRetentionCutoffMs,
  type AgentClassMap,
  type EvictionReason,
  type HostStorage,
  type SessionBodyStat,
  type SessionSummaryStat,
  type SyncPolicy,
  type SyncPolicyInput,
  type SyncRetention,
} from '@nini/client-data';

/* --------------------------------------------------------------- settings */

/** AsyncStorage key — the `nini.*` family, mobile-scoped like the theme. */
export const MOBILE_RETENTION_STORAGE_KEY = 'nini.localRetention.mobile';

/** `'permanent'` = never evict by age (the size cap still applies). */
export const RETENTION_PERMANENT = 'permanent' as const;

/** The value shape the setting stores (`3..N` months or `'permanent'`). */
export type RetentionValue = SyncRetention;

/** Product default (the package's own number). */
export const MOBILE_RETENTION_DEFAULT_MONTHS = SYNC_DEFAULT_RETENTION_MONTHS;

/** Hard floor — below this a value is **rejected**, never clamped. */
export const MOBILE_RETENTION_MIN_MONTHS = SYNC_MIN_RETENTION_MONTHS;

/** Default body cap (`SYNC_DEFAULT_MAX_BYTES`, 1 GiB), re-exported so callers
 * do not re-type it. */
export const MOBILE_RETENTION_MAX_BYTES = SYNC_DEFAULT_MAX_BYTES;

/** Why a stored value did not survive parsing (`null` = used as given). */
export type RetentionFallback = null | 'empty' | 'invalid';

export type RetentionSettingParse =
  | { ok: true; retention: SyncRetention; fallback: RetentionFallback }
  | { ok: false; reason: 'below-min'; minimum: number };

/** The two AsyncStorage methods this module needs (a test fake is one object). */
export interface RetentionSettingStorage {
  getItem(key: string): Promise<string | null>;
  setItem?(key: string, value: string): Promise<void>;
}

/**
 * Parse one candidate value, with the **reject** the product requires.
 *
 * Accepts what a settings control can produce: `'permanent'`, a month count
 * (number or numeric string), or nothing (empty / `null` / non-numeric) which
 * falls back to the default and says so. A value in `(0, 3)` is a
 * `below-min` reject carrying the floor, so the screen can show 「最少 3 个月」
 * instead of pretending the user asked for 3.
 */
export function parseRetentionSetting(raw: unknown): RetentionSettingParse {
  if (raw === RETENTION_PERMANENT) return { ok: true, retention: 'permanent', fallback: null };

  if (typeof raw === 'string') {
    const text = raw.trim().toLowerCase();
    if (text === '') return { ok: true, retention: MOBILE_RETENTION_DEFAULT_MONTHS, fallback: 'empty' };
    if (text === RETENTION_PERMANENT) return { ok: true, retention: 'permanent', fallback: null };
    const numeric = Number(text);
    if (!Number.isFinite(numeric)) return invalidFallback();
    return parseMonths(numeric);
  }

  if (typeof raw === 'number') return parseMonths(raw);
  if (raw === null || raw === undefined) {
    return { ok: true, retention: MOBILE_RETENTION_DEFAULT_MONTHS, fallback: 'empty' };
  }
  return invalidFallback();
}

function parseMonths(value: number): RetentionSettingParse {
  // `<= 0` is a cleared control, not "keep nothing": the documented default.
  if (!Number.isFinite(value) || value <= 0) return invalidFallback();
  const months = Math.trunc(value);
  if (months < MOBILE_RETENTION_MIN_MONTHS) {
    return { ok: false, reason: 'below-min', minimum: MOBILE_RETENTION_MIN_MONTHS };
  }
  return { ok: true, retention: months, fallback: null };
}

function invalidFallback(): RetentionSettingParse {
  return { ok: true, retention: MOBILE_RETENTION_DEFAULT_MONTHS, fallback: 'invalid' };
}

/** Canonical stored text: `'permanent'` or the month count as digits. */
export function encodeRetentionSetting(value: SyncRetention): string {
  return value === RETENTION_PERMANENT ? RETENTION_PERMANENT : String(value);
}

/**
 * The value in force on this device: storage, then the default. Never throws —
 * an unreadable store (privacy mode, a node test) is 「no choice made」.
 *
 * `configured` says whether the user actually chose something. A stored value
 * below the floor is reported as `invalid` and replaced by the default (6), for
 * the same reason the Web dialog does it: the alternative is inventing 3.
 */
export async function readRetentionSetting(
  storage: RetentionSettingStorage | null,
): Promise<{ retention: SyncRetention; fallback: RetentionFallback; configured: boolean }> {
  let stored: string | null;
  try {
    stored = storage ? await storage.getItem(MOBILE_RETENTION_STORAGE_KEY) : null;
  } catch {
    stored = null;
  }
  if (stored === null) {
    return { retention: MOBILE_RETENTION_DEFAULT_MONTHS, fallback: null, configured: false };
  }
  const parsed = parseRetentionSetting(stored);
  if (!parsed.ok) {
    return { retention: MOBILE_RETENTION_DEFAULT_MONTHS, fallback: 'invalid', configured: true };
  }
  return {
    retention: parsed.retention,
    fallback: parsed.fallback === 'invalid' ? 'invalid' : null,
    configured: true,
  };
}

/**
 * Validate **and** persist. A rejected value writes nothing (the screen leaves
 * the previous setting in force and shows the floor copy).
 */
export async function saveRetentionSetting(
  raw: unknown,
  storage: RetentionSettingStorage | null,
): Promise<RetentionSettingParse> {
  const parsed = parseRetentionSetting(raw);
  if (!parsed.ok) return parsed;
  try {
    await storage?.setItem?.(MOBILE_RETENTION_STORAGE_KEY, encodeRetentionSetting(parsed.retention));
  } catch {
    // Storage unavailable: the caller still applies the value to this session;
    // only the preference does not survive a reload.
  }
  return parsed;
}

/** The policy input a sweep/boot hands to `resolveSyncPolicy`. */
export function retentionPolicyInput(
  retention: SyncRetention,
  maxBytes?: number,
): SyncPolicyInput {
  return { retentionMonths: retention, ...(maxBytes === undefined ? {} : { maxBytes }) };
}

/* -------------------------------------------------------- local cache cap */

/**
 * T677 — the **size** half of the same setting: how much transcript body this
 * phone may keep, in MiB (the retention above decides how *old* it may be).
 *
 * The package owns the numbers (`SYNC_DEFAULT_MAX_BYTES` = 1 GiB,
 * `SYNC_MIN_MAX_BYTES` = 256 MiB) and the resolver stays permissive on purpose —
 * the eviction tests force a sweep with `maxBytes: 1`. So, exactly like the
 * retention floor, the **reject** lives here, in the layer that reads a number
 * typed by a user, and the accepted value is handed straight to
 * `resolveSyncPolicy`.
 *
 * A cap below the floor is **rejected, never clamped**: a screen that answered
 * 「256 MiB」 for a user who asked for 「64 MiB」 would be lying about what it
 * saved. There is **no upper bound** — a phone with a big disk may keep whatever
 * it likes, and the platform quota (if any) is reported in diagnostics rather
 * than pretended to be our ceiling.
 */

/** AsyncStorage key — decimal integer MiB (the unit the screen shows). */
export const MOBILE_CACHE_CAP_STORAGE_KEY = 'nini.localCacheMb';

/** One MiB in bytes; the setting is stored in MiB, the policy takes bytes. */
export const BYTES_PER_MIB = 1024 * 1024;

/** Product default (the package's 1 GiB, expressed in the setting's unit). */
export const MOBILE_CACHE_CAP_DEFAULT_MIB = SYNC_DEFAULT_MAX_BYTES / BYTES_PER_MIB;

/** Hard floor, in MiB (the package's `SYNC_MIN_MAX_BYTES`) — reject, not clamp. */
export const MOBILE_CACHE_CAP_MIN_MIB = SYNC_MIN_MAX_BYTES / BYTES_PER_MIB;

/** Why a candidate was refused; the screen names the floor in its notice. */
export type CacheCapRejectReason = 'below-min' | 'not-a-number';

export type CacheCapParse =
  | { ok: true; mib: number; bytes: number }
  /** `minimumMib` is always carried so the copy can name it. */
  | { ok: false; reason: CacheCapRejectReason; minimumMib: number };

/** Trailing unit a text field may carry (`256 MiB`, `256mb`, `256 m`). */
const CACHE_CAP_PATTERN = /^(\d+(?:\.\d+)?)(?:\s*(?:mib|mb|m))?$/;

/**
 * Parse one candidate cap. Accepts a number or a numeric string, with or
 * without a MiB suffix (`"256"`, `256`, `"256 MiB"`, `"0.5"`). Fractions are
 * floored to an integer MiB and never rounded down to 0 (a 0-byte cap is
 * 「keep nothing」, which the floor already refuses).
 *
 * Rejects — it never clamps — for: empty / non-numeric / negative
 * (`not-a-number`) and below 256 MiB (`below-min`). There is no upper bound.
 */
export function parseCacheCapSetting(raw: unknown): CacheCapParse {
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string') {
    const match = CACHE_CAP_PATTERN.exec(raw.trim().toLowerCase());
    if (!match) return cacheCapReject('not-a-number');
    value = Number(match[1]);
  } else {
    return cacheCapReject('not-a-number');
  }

  // `<= 0` is a cleared/typo'd field, not a request to keep nothing.
  if (!Number.isFinite(value) || value <= 0) return cacheCapReject('not-a-number');

  // Floor to whole MiB, but a positive fraction under 1 MiB becomes 1 MiB and
  // is then refused by the floor (never silently turned into「keep nothing」).
  const mib = Math.max(1, Math.floor(value));
  if (mib < MOBILE_CACHE_CAP_MIN_MIB) return cacheCapReject('below-min');
  return { ok: true, mib, bytes: mib * BYTES_PER_MIB };
}

function cacheCapReject(reason: CacheCapRejectReason): CacheCapParse {
  return { ok: false, reason, minimumMib: MOBILE_CACHE_CAP_MIN_MIB };
}

/** Canonical stored text: the integer MiB as digits (no unit, no decimals). */
export function encodeCacheCapSetting(mib: number): string {
  return String(mib);
}

/**
 * The cap in force on this device: storage, then the default. Never throws —
 * an unreadable/absent store is 「no choice made」, which is 1 GiB.
 *
 * A stored value below the floor is reported as `invalid` and replaced by the
 * default (the stored text is left untouched so a later build with a different
 * floor can still read it, exactly like the retention setting).
 */
export async function readCacheCapSetting(
  storage: RetentionSettingStorage | null,
): Promise<{ mib: number; bytes: number; fallback: RetentionFallback; configured: boolean }> {
  let stored: string | null;
  try {
    stored = storage ? await storage.getItem(MOBILE_CACHE_CAP_STORAGE_KEY) : null;
  } catch {
    stored = null;
  }
  const asDefault = (fallback: RetentionFallback, configured: boolean) => ({
    mib: MOBILE_CACHE_CAP_DEFAULT_MIB,
    bytes: MOBILE_CACHE_CAP_DEFAULT_MIB * BYTES_PER_MIB,
    fallback,
    configured,
  });
  if (stored === null) return asDefault(null, false);
  const parsed = parseCacheCapSetting(stored);
  if (!parsed.ok) return asDefault('invalid', true);
  return { mib: parsed.mib, bytes: parsed.bytes, fallback: null, configured: true };
}

/**
 * Validate **and** persist. A rejected value writes nothing, so the previous
 * cap stays in force — the screen shows the bound instead of a wrong number.
 */
export async function saveCacheCapSetting(
  raw: unknown,
  storage: RetentionSettingStorage | null,
): Promise<CacheCapParse> {
  const parsed = parseCacheCapSetting(raw);
  if (!parsed.ok) return parsed;
  try {
    await storage?.setItem?.(MOBILE_CACHE_CAP_STORAGE_KEY, encodeCacheCapSetting(parsed.mib));
  } catch {
    // Storage unavailable: the caller still applies it to this session; only the
    // preference does not survive a reload.
  }
  return parsed;
}

/* ---------------------------------------------------------- body statistics */

/**
 * The metadata row holding the last local access per session. Same key and
 * shape as the Web layer's (`composition/local-web.ts`), so a touch written by
 * one platform is not a foreign concept on the other. The phone does not write
 * touches yet (T665 scope); the sweep reads them when present and otherwise
 * falls back to each row's `updated_at`, which is the package's documented
 * "last access ≈ update time".
 */
const BODY_TOUCH_META_KEY = 'local.sync.body_touch';

interface BodyTouchDoc {
  key: typeof BODY_TOUCH_META_KEY;
  v: 1;
  sessions: Record<string, string>;
}

/** The session a stored row belongs to (`session_id` first, then `session`). */
function sessionIdOfRow(row: Record<string, unknown>): string {
  const id = row.session_id ?? row.session;
  return typeof id === 'string' ? id : '';
}

/** The newest timestamp a row itself carries, in epoch ms (`0` when none). */
function rowStamp(row: Record<string, unknown>): number {
  let newest = 0;
  for (const key of ['created_at', 'updated_at'] as const) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > newest) newest = ms;
  }
  return newest;
}

/** One encoder for the module; `TextEncoder` may be absent on an old runtime. */
const UTF8_ENCODER = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

/** UTF-8 length of one serialised row — the cache's size unit (Web parity). */
function utf8Bytes(row: Record<string, unknown>): number {
  let json: string;
  try {
    json = JSON.stringify(row) ?? '';
  } catch {
    // A cyclic document cannot be produced by this layer, but a size estimate
    // must never throw on the eviction path.
    json = '';
  }
  return UTF8_ENCODER ? UTF8_ENCODER.encode(json).length : json.length;
}

/** Load the persisted access stamps; a broken/missing row reads as empty. */
async function readBodyTouches(view: HostStorage): Promise<Map<string, number>> {
  const stamps = new Map<string, number>();
  try {
    const doc = await view.get<BodyTouchDoc>('meta', BODY_TOUCH_META_KEY);
    const sessions = doc && typeof doc === 'object' ? doc.sessions : undefined;
    if (!sessions || typeof sessions !== 'object') return stamps;
    for (const [sessionId, value] of Object.entries(sessions)) {
      if (typeof value !== 'string') continue;
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) stamps.set(sessionId, ms);
    }
  } catch {
    // A missing/corrupt stamp row is a cache-quality problem, not a read failure.
  }
  return stamps;
}

/**
 * What the cache holds, per session — the eviction planner's input and the
 * diagnostics sheet's answer to 「本地缓存占了多少」.
 *
 * Only sessions **with a body** are returned (`bytes > 0`): a row back-filled
 * by the list is a summary and reads as 「需同步」, so it is not something an
 * eviction could free. Tombstones are skipped (they carry no text and their
 * retention is a different rule).
 */
export async function sessionBodyStats(view: HostStorage): Promise<SessionBodyStat[]> {
  const touches = await readBodyTouches(view);
  const bySession = new Map<string, SessionBodyStat>();
  const ensure = (sessionId: string): SessionBodyStat => {
    const existing = bySession.get(sessionId);
    if (existing) return existing;
    const created: SessionBodyStat = {
      sessionId,
      bytes: 0,
      messages: 0,
      parts: 0,
      touchedAt: touches.get(sessionId) ?? 0,
    };
    bySession.set(sessionId, created);
    return created;
  };

  for (const row of await view.scan<Record<string, unknown>>('messages')) {
    if (isTombstone(row)) continue;
    const sessionId = sessionIdOfRow(row);
    if (!sessionId) continue;
    const stat = ensure(sessionId);
    stat.messages += 1;
    stat.bytes += utf8Bytes(row);
    stat.touchedAt = Math.max(stat.touchedAt, rowStamp(row));
  }
  for (const row of await view.scan<Record<string, unknown>>('parts')) {
    if (isTombstone(row)) continue;
    const sessionId = sessionIdOfRow(row);
    if (!sessionId) continue;
    const stat = ensure(sessionId);
    stat.parts += 1;
    stat.bytes += utf8Bytes(row);
    stat.touchedAt = Math.max(stat.touchedAt, rowStamp(row));
  }

  // A session renamed/moved recently is newer than its transcript: counting the
  // session row's `updated_at` keeps a conversation the user is using from
  // aging out (same rule as the Web layer). The same read carries the row's
  // `local_state` (T728): **only the exact string `'replicas'`** earns the
  // "only copy, do not age it out" treatment, so a missing field (every pre-T727
  // row, every wire row) or a corrupt value degrades to `live` — evictable, never
  // immortal. This is the one place mobile learns the state; the planner
  // (`planBodyEviction`) applies the rest of the rule.
  for (const stat of bySession.values()) {
    const session = await view.get<Record<string, unknown>>('sessions', stat.sessionId);
    if (session && !isTombstone(session)) {
      stat.touchedAt = Math.max(stat.touchedAt, rowStamp(session));
      if (session['local_state'] === 'replicas') stat.localState = 'replicas';
    }
  }
  return [...bySession.values()].filter((stat) => stat.bytes > 0);
}

/* --------------------------------------------------------------- eviction */

/** One structured line per sweep (the release-build diagnostic). */
export interface RetentionLogRecord {
  event: 'retention.sweep';
  at: string;
  policy: { retentionMonths: SyncRetention; maxBytes: number };
  retentionCutoff: string | null;
  sessions: number;
  /** T694: empty summary rows retired in this pass (subset of `sessions`). */
  summaries: number;
  reasons: Record<string, EvictionReason>;
  bytesFreed: number;
  interrupted: boolean;
  durationMs: number;
}

export type RetentionLog = (record: RetentionLogRecord) => void;

export interface MobileRetentionReport {
  readonly policy: SyncPolicy;
  /**
   * Whole session ids this pass removed, in order: body victims (age / size,
   * including `replicas` retired with their summary row) then T694 summary
   * victims.
   */
  readonly evicted: string[];
  readonly reasons: Record<string, EvictionReason>;
  /** T694: the subset of {@link evicted} that were empty agent summary rows. */
  readonly summaries: string[];
  readonly bytesFreed: number;
  readonly sessions: number;
  readonly interrupted: boolean;
  readonly log: RetentionLogRecord;
}

export interface MobileRetentionInput {
  /** One host's view (`storage.for(HOST0)`); `null` ⇒ nothing to do. */
  view: HostStorage | null;
  /**
   * T665 — the retention in force. The **default** (6 months) when omitted, so
   * a boot before the settings page ever existed still enforces a policy.
   */
  retention?: SyncRetention | null;
  /** Full override for tests/diagnostics; merged, never a second default. */
  policy?: SyncPolicyInput | null;
  /**
   * T694 — which agent ids are **non-core** (built from `/api/agents` by the
   * store). `null`/omitted means the directory is unknown, and the package's
   * predicate then answers `false` for every row ⇒ no summary deletions. The
   * conservative direction matters: without the catalogue we cannot tell an
   * agent row from a core row, and core rows get their delete right from the
   * server, not from a local clock.
   */
  agentClasses?: AgentClassMap | null;
  nowMs?: number;
  signal?: AbortSignal;
  /** Where the one structured line goes; defaults to `console.log`. */
  log?: RetentionLog;
}

const DEFAULT_RETENTION_LOG: RetentionLog = (record) => {
  console.log('[nini-local] retention.sweep', JSON.stringify(record));
};

/**
 * T777 — read-only estimate for the settings confirm dialog: the same policy
 * resolution and `planBodyEviction` call `runMobileRetention` uses, with no
 * delete and no log. `sessions` / `bytesFreed` match the body plan's victims;
 * summary-only rows (T737) carry no bytes and are not counted here.
 */
export interface MobileRetentionPreview {
  readonly policy: SyncPolicy;
  readonly evicted: string[];
  readonly reasons: Record<string, EvictionReason>;
  readonly sessions: number;
  readonly bytesFreed: number;
}

/** Resolve the one policy a sweep and its preview share. */
function resolveMobilePolicy(
  input: Pick<MobileRetentionInput, 'retention' | 'policy'>,
): SyncPolicy {
  const policyInput: SyncPolicyInput = {
    ...(input.policy ?? {}),
    ...(input.retention === undefined || input.retention === null
      ? {}
      : { retentionMonths: input.retention }),
  };
  return resolveSyncPolicy(policyInput);
}

/**
 * T777 — estimate one body sweep without touching storage. Same policy, same
 * stats, same `planBodyEviction` as {@link runMobileRetention}; only the delete
 * loop is omitted, so the confirm dialog can show 「预计释放」 that agrees with
 * the real sweep.
 */
export async function previewMobileRetention(
  input: Pick<MobileRetentionInput, 'view' | 'retention' | 'policy' | 'nowMs'>,
): Promise<MobileRetentionPreview> {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
    ? input.nowMs
    : Date.now();
  const policy = resolveMobilePolicy(input);
  if (!input.view) {
    return { policy, evicted: [], reasons: {}, sessions: 0, bytesFreed: 0 };
  }
  const stats = await sessionBodyStats(input.view);
  const plan = planBodyEviction(stats, policy, nowMs);
  const bytesById = new Map(stats.map((stat) => [stat.sessionId, stat.bytes]));
  const bytesFreed = plan.evict.reduce((sum, id) => sum + (bytesById.get(id) ?? 0), 0);
  return {
    policy,
    evicted: [...plan.evict],
    reasons: { ...plan.reasons },
    sessions: plan.evict.length,
    bytesFreed,
  };
}

/**
 * Run one **whole-session** eviction pass.
 *
 * Decision comes from the package's two plans (not a local approximation):
 *
 *   1. `planBodyEviction` — age pass (`live` only; `permanent` ⇒ off), then the
 *      size cap, `live` before `replicas` (T728's comparison key lives in the
 *      package). A `replicas` body is the only copy, so when the size pass does
 *      reach one it is retired **with its summary row** (I2) — see
 *      {@link evictReplica} for the order and why.
 *   2. `planSummaryEviction` — T737's second list: empty (bodyless) non-core
 *      **agent** rows older than the same `retentionMonths`, on the same
 *      `last_seen_at → updated_at → never` clock. Runs after the body pass and
 *      excludes its victims, so the two plans can never fight over one session.
 *      Without an agent directory (`agentClasses` omitted) this plan answers
 *      「no victims」 — see {@link MobileRetentionInput.agentClasses}.
 *
 * Deletion order inside one session is `messages` then `parts` (a kill between
 * the two leaves 「需同步」, not a transcript with holes); see
 * {@link removeSessionBody}. `signal` is checked at session boundaries only, so
 * every session is either whole or intact.
 *
 * It throws for a storage failure (and for a failed I2 assertion) for the caller
 * to log; `boot.ts` wraps it, because a sweep is maintenance and must not fail
 * the open.
 */
export async function runMobileRetention(
  input: MobileRetentionInput,
): Promise<MobileRetentionReport> {
  const startedAt = Date.now();
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
    ? input.nowMs
    : startedAt;

  // The one place a policy is resolved: the package's resolver, with the user's
  // retention laid over any explicit override. `retention` defaults to the
  // package default (6), never to a mobile-local number.
  const policy = resolveMobilePolicy(input);

  const emptyLog = (): RetentionLogRecord => ({
    event: 'retention.sweep',
    at: new Date(nowMs).toISOString(),
    policy: { retentionMonths: policy.retentionMonths, maxBytes: policy.maxBytes },
    retentionCutoff: cutoffIso(policy, nowMs),
    sessions: 0,
    summaries: 0,
    reasons: {},
    bytesFreed: 0,
    interrupted: false,
    durationMs: Date.now() - startedAt,
  });

  if (!input.view) {
    const log = emptyLog();
    (input.log ?? DEFAULT_RETENTION_LOG)(log);
    return {
      policy,
      evicted: [],
      reasons: {},
      summaries: [],
      bytesFreed: 0,
      sessions: 0,
      interrupted: false,
      log,
    };
  }

  const view = input.view;
  const stats = await sessionBodyStats(view);
  const plan = planBodyEviction(stats, policy, nowMs);
  const bytesById = new Map(stats.map((stat) => [stat.sessionId, stat.bytes]));
  const evicted: string[] = [];
  const summaries: string[] = [];
  const reasons: Record<string, EvictionReason> = {};
  let bytesFreed = 0;
  let interrupted = false;

  for (const sessionId of plan.evict) {
    // A session boundary is the only safe place to stop: every completed
    // session is whole, every skipped one is intact.
    if (input.signal?.aborted) {
      interrupted = true;
      break;
    }
    // The plan is a snapshot; the **durable** row decides what kind of deletion
    // this is (T728). A concurrent mark/flip between plan and delete must not
    // leave a `replicas` ghost, and a row that is now a tombstone keeps its row
    // (the durable "this was deleted" record is retention's, not the sweep's).
    const current = await view.get<Record<string, unknown>>('sessions', sessionId);
    const replica = current?.local_state === 'replicas' && !isTombstone(current);
    let removedBytes: number;
    if (replica) {
      const removed = await evictReplica(view, sessionId);
      removedBytes = removed.bytes;
    } else {
      const removed = await removeSessionBody(view, sessionId);
      removedBytes = removed.bytes;
    }
    evicted.push(sessionId);
    const reason = plan.reasons[sessionId];
    if (reason) reasons[sessionId] = reason;
    bytesFreed += removedBytes > 0 ? removedBytes : bytesById.get(sessionId) ?? 0;
    // Yield between sessions so a long pass cannot block a render.
    await Promise.resolve();
  }

  /* --------------------- T737: the second list (empty agent summaries) */
  // Runs after the body pass and with its victims excluded: a `live` row whose
  // body just went looks bodyless to this plan, but its summary is exactly the
  // row the list still renders (the body refills on open). T728 owns it.
  const classes = input.agentClasses ?? null;
  if (!interrupted && classes) {
    const bodyEvicted = new Set(evicted);
    const summaryPlan = planSummaryEviction(
      await summaryStats(view, new Set(stats.map((stat) => stat.sessionId))),
      classes,
      policy,
      nowMs,
    );
    const cutoff = syncRetentionCutoffMs(policy, nowMs);

    for (const sessionId of summaryPlan.evict) {
      if (input.signal?.aborted) {
        interrupted = true;
        break;
      }
      if (bodyEvicted.has(sessionId)) continue; // T728 owns it this pass
      // Same discipline as the body pass: the plan is a snapshot, the decision
      // is taken on the durable row. Four things may have changed under it — a
      // list refresh stamped the row again (young now), another path tombstoned
      // it (retention's), the directory lost the id (agent → unknown), or a body
      // landed (the user opened it: T728's row now).
      const current = await view.get<Record<string, unknown>>('sessions', sessionId);
      if (!current || isTombstone(current)) continue;
      if (!isNonCoreAgentRow(current, classes)) continue;
      const clock = summaryClockMs(current);
      if (clock.ms === null || (cutoff !== null && clock.ms >= cutoff)) continue;
      if (await hasStoredBody(view, sessionId)) continue;

      await retireEmptySummary(view, sessionId);
      evicted.push(sessionId);
      summaries.push(sessionId);
      reasons[sessionId] = 'empty-agent-summary';
      await Promise.resolve();
    }
  }

  const log: RetentionLogRecord = {
    ...emptyLog(),
    sessions: evicted.length,
    summaries: summaries.length,
    reasons,
    bytesFreed,
    interrupted,
    durationMs: Date.now() - startedAt,
  };
  (input.log ?? DEFAULT_RETENTION_LOG)(log);

  return {
    policy,
    evicted,
    reasons,
    summaries,
    bytesFreed,
    sessions: evicted.length,
    interrupted,
    log,
  };
}

function cutoffIso(policy: SyncPolicy, nowMs: number): string | null {
  const cutoff = syncRetentionCutoffMs(policy, nowMs);
  return cutoff === null ? null : new Date(cutoff).toISOString();
}

/**
 * Drop one session's cached transcript — **messages first, then parts**.
 *
 * The order is the contract: a kill between the two leaves the session row and
 * no messages, which the read path reports as 「需同步」 and the service refills.
 * The other order would render a transcript whose parts vanished. Tombstone rows
 * are filtered out of both selections, so a deleted message's durable record is
 * never removed by a cache sweep.
 *
 * Returns the bytes actually removed (the plan's estimate when a row was
 * removed through another path in the meantime).
 */
async function removeSessionBody(
  view: HostStorage,
  sessionId: string,
): Promise<{ bytes: number; messages: number; parts: number }> {
  let bytes = 0;
  let messages = 0;
  let parts = 0;

  const live = (rows: ReadonlyArray<Record<string, unknown>>): string[] =>
    rows
      .filter((row) => !isTombstone(row))
      .map((row) => (typeof row.id === 'string' ? row.id : ''))
      .filter((id) => id.length > 0);

  const messageRows = await view.scan<Record<string, unknown>>('messages', {
    equals: { session_id: sessionId },
  });
  const messageKeys = live(messageRows);
  if (messageKeys.length > 0) {
    for (const row of messageRows) if (!isTombstone(row)) bytes += utf8Bytes(row);
    await view.remove('messages', messageKeys);
    messages = messageKeys.length;
  }

  const partRows = await view.scan<Record<string, unknown>>('parts', {
    equals: { session_id: sessionId },
  });
  const partKeys = live(partRows);
  if (partKeys.length > 0) {
    for (const row of partRows) if (!isTombstone(row)) bytes += utf8Bytes(row);
    await view.remove('parts', partKeys);
    parts = partKeys.length;
  }

  return { bytes, messages, parts };
}

/**
 * T728 / I2 — evicting a `replicas` body must also retire the row that claims to
 * be one.
 *
 * `removeSessionBody` deliberately never touches `sessions`: a `live` row is a
 * summary the list renders, and reopening it refills the body from the service.
 * A `replicas` row is different — the authority stopped listing it, so the body
 * **is** its whole value (ADR §8.1). `local_state:'replicas'` + `bytes === 0`
 * would be the third state §8.1 deleted: a row that opens onto nothing, and
 * because the age rule exempts `replicas`, one that is also permanently exempt
 * from time eviction and invisible to every later pass (the planner only
 * receives sessions with `bytes > 0`).
 *
 * **Order: row first, then body.** It is the only order that keeps I2 true at
 * every crash point. Row-then-body interrupted leaves 「body without a summary」
 * — invisible in the list, still counted by `sessionBodyStats` (it walks
 * `messages`/`parts`, not `sessions`) and therefore swept by the next pass as
 * an ordinary body. Body-then-row interrupted leaves exactly the ghost this
 * invariant forbids, which no pass can ever see again.
 */
async function evictReplica(
  view: HostStorage,
  sessionId: string,
): Promise<{ bytes: number }> {
  await view.remove('sessions', [sessionId]);
  const removed = await removeSessionBody(view, sessionId);
  await assertNoSessionResidue(view, sessionId);
  return { bytes: removed.bytes };
}

/** Every stored `sessions` row as the summary plan sees it (`hasBody` from the body pass). */
async function summaryStats(
  view: HostStorage,
  withBody: ReadonlySet<string>,
): Promise<SessionSummaryStat[]> {
  const stats: SessionSummaryStat[] = [];
  for (const doc of await view.scan<Record<string, unknown>>('sessions')) {
    const sessionId = typeof doc.id === 'string' ? doc.id : '';
    if (!sessionId) continue;
    stats.push({ sessionId, doc, hasBody: withBody.has(sessionId) });
  }
  return stats;
}

/** Does this session still have a (non-tombstone) message or part on disk? */
async function hasStoredBody(view: HostStorage, sessionId: string): Promise<boolean> {
  for (const store of ['messages', 'parts'] as const) {
    const rows = await view.scan<Record<string, unknown>>(store, {
      equals: { session_id: sessionId },
    });
    if (rows.some((row) => !isTombstone(row))) return true;
  }
  return false;
}

/**
 * T737 — retire one **empty** summary row.
 *
 * The mirror image of {@link evictReplica}, and the order is deliberately
 * reversed: there the body was the value and the row went with it; here there is
 * no body, and the row is the only thing to delete. Any transcript is removed
 * **first** anyway (normally a no-op — the plan only nominates rows with
 * `hasBody === false`), because the one unacceptable end state is a body whose
 * summary row is gone: invisible to `readSessions`, yet still counted by
 * `sessionBodyStats`, it would sit there forever as an unreachable fragment.
 *
 * Then the whole-session assertion (see {@link assertNoSessionResidue}).
 */
async function retireEmptySummary(view: HostStorage, sessionId: string): Promise<void> {
  await removeSessionBody(view, sessionId);
  await view.remove('sessions', [sessionId]);
  await assertNoSessionResidue(view, sessionId);
}

/**
 * I2's loud end-check: after a `replicas` body or an empty summary is retired,
 * that session must have **no** live `sessions` / `messages` / `parts` document
 * left. A leftover is a bug in this code (not a race: the plan and the delete
 * are this thread's, and `remove` is exact), so it must throw instead of
 * becoming the next ghost. Tombstones are the durable deletion records and are
 * excluded on purpose — they are not residue.
 */
async function assertNoSessionResidue(view: HostStorage, sessionId: string): Promise<void> {
  const rows = await view.get<Record<string, unknown>>('sessions', sessionId);
  const liveRows = rows && !isTombstone(rows) ? 1 : 0;
  if (liveRows > 0 || (await hasStoredBody(view, sessionId))) {
    throw new Error(
      `mobile-local retention: ${sessionId} still has a live document after it was retired (I2)`,
    );
  }
}

/** Diagnostics: the sweep line as JSON (the default log uses this shape). */
export function retentionLogLine(record: RetentionLogRecord): string {
  return JSON.stringify(record);
}

/**
 * The cutoff in epoch ms for a retention value at `nowMs`, or `null` for
 * `permanent`. Thin re-export so the settings screen can preview the date with
 * the package's 30-day month, not a calendar reimplementation.
 */
export function retentionCutoffMs(retention: SyncRetention, nowMs: number): number | null {
  return syncRetentionCutoffMs(resolveSyncPolicy({ retentionMonths: retention }), nowMs);
}

/** One month as the retention clock counts it (diagnostics/preview). */
export const MOBILE_RETENTION_MONTH_MS = SYNC_MONTH_MS;
