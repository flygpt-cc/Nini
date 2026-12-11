/**
 * Federated search: merge newest-first pages from several machines into **one**
 * time axis (T673).
 *
 * The shape of the problem (docs `20261211-t673-federated-search.md`):
 *
 * * every machine can page on the **same** total order `(createdAt DESC,
 *   messageId ASC)`, so "the first L of the union" is well defined and each
 *   machine's contribution to it is a *prefix* of its own order (design §4.3,
 *   L1–L4);
 * * a page therefore only has to remember, per machine, the key of the last row
 *   it **emitted** (`sub[h]`) plus one global `cut`; the next page asks each
 *   machine for the rows strictly after its own anchor;
 * * a machine that did not answer must have its anchor **advanced to `cut`**
 *   (otherwise the next page would back-fill rows newer than what the user
 *   already saw — the list would silently go out of order) and the window is
 *   reported in `skipped`;
 * * `degraded` ("answered, but on the slow path") and `partial` ("the answer
 *   cannot be complete") are different questions and must never stand in for
 *   each other.
 *
 * Two things this module refuses to do, because they are how "no duplicates,
 * no silent gaps" breaks:
 *
 * 1. **Compare timestamps as strings.** The service compares `beforeT` against
 *    `messages.created_at` as text, and a real database holds both
 *    `…:10+00:00` and `…:10.412000+00:00`. Ordering is done on **parsed
 *    instants** here (microseconds), while the *raw* string is what travels
 *    back: every host is sent its own spelling, byte for byte.
 * 2. **Judge `stuck` on a modern host.** A paging machine that keeps returning
 *    the same rows is indistinguishable from one whose rows merely lost the
 *    merge, so it gets the bounded 8-page stall → `truncated` + `partial`
 *    instead. `stuck` is reserved for a host that says it cannot page at all.
 * 3. **Fold a 0.5 daemon's page into the time axis.** A machine without
 *    `search.recent` is `unsupported` (T689): its `/api/search` page is bm25,
 *    its items carry no `createdAt`, and its cursor is anchored in
 *    `(rank, rowid)` — mixing it in would make the list neither time nor
 *    relevance. It is reported, never merged, and never asked twice.
 */

import { NiniApiError } from './errors.js';
import { isAbortError, RequestAbortedError, type RequestOptions } from './request-cache.js';
import type { SearchRecentAnchor, SearchRecentPage, SearchRecentQuery } from './search-recent.js';
import { isTimeoutLike } from './retry.js';
import { base64ToBytes, bytesToBase64, bytesToUtf8, sha256Bytes, utf8ToBase64Url } from './util.js';

/** Cursor schema version. Anything else is `cursor_unreadable`, never replayed. */
export const FEDERATED_CURSOR_VERSION = 4;
/** Longest digest list a cursor may carry (design §4.7). */
export const SEEN_LIMIT = 512;
/** Consecutive pages a host may stay un-emitted before it is `truncated`. */
export const STALL_LIMIT = 8;
/** Guard for a cursor that is not ours (a real one is ~500 B … ~6 KB). */
export const CURSOR_MAX_CHARS = 16_384;
/** `limit` the service clamps to (`GET /api/search/recent`). */
export const FEDERATED_MAX_LIMIT = 50;

/**
 * Everything that can be said about one host on one page.
 *
 * `ok` is the only "this machine answered fully" status; every other value is
 * "this machine did not take part, and here is why" — which is exactly what
 * `partial: true` means.
 */
export type FederatedStatus =
  | 'ok'
  | 'timeout'
  | 'offline'
  | 'unauthorized'
  | 'unsupported'
  | 'exhausted'
  | 'unavailable'
  | 'stuck'
  | 'truncated'
  | 'error';

/** Statuses a host can report instead of a page. */
export type FederatedFailure = Exclude<FederatedStatus, 'ok' | 'truncated' | 'stuck'>;

/** Why a client restarted instead of resuming (§4.5 / §7.2 item 2). */
export type RestartReason = 'cursor_unreadable' | 'hosts_changed' | 'query_changed';

/** One hit of a merged page: the wire hit plus every host that has a copy. */
export interface FederatedHit {
  sessionId: string;
  messageId: string;
  snippet: string;
  score: number;
  /** Raw `messages.created_at` of the copy that is shown (never reformatted). */
  createdAt: string;
  /** Hosts that returned this `(sessionId, messageId)`, in the query's order. */
  hostIds: string[];
}

/** Per-host paging state — **all of it** lives in the cursor (design P1-d). */
export interface SubState {
  /** Last key this host emitted (or was advanced to). Absent = from the newest. */
  t?: string;
  messageId?: string;
  /**
   * Consecutive pages this host returned rows that were **not** emitted. Eight
   * of them and the host is `truncated` (bounded and disclosed, never silent).
   * It must be persisted: a counter kept in memory restarts at 0 on every page
   * in a stateless protocol, so the cap would never fire.
   */
  stall: number;
  /** Stop asking this host (answered fully / truncated / exhausted / unsupported). */
  done: boolean;
  /** Last page status, display only. */
  state?: FederatedStatus;
  /** `search.cursor` capability (or `next !== null`), display only. */
  pageable?: boolean;
}

/**
 * A window this cursor did not cover, in merge order (`from` newer, `to` older).
 *
 * `from: null` = the host never emitted a row, so the window starts at the
 * newest message; `to: null` = there was no `cut` yet (this page rendered
 * nothing), so it runs to the oldest. **Both `null` = the whole range**: the
 * host is terminal (`unsupported` / `unavailable` / `exhausted`) and nothing it
 * holds will ever appear in this cursor. A renderer must show that as "this
 * machine is missing entirely", never as "this machine has no hits" (T689).
 */
export interface SkippedWindow {
  host: string;
  from: SearchRecentAnchor | null;
  to: SearchRecentAnchor | null;
}

/**
 * The opaque cursor this layer publishes (base64url(JSON), `v: 4`).
 *
 * Deliberately has no body text, no snippet and no score: it can travel through
 * a URL, a command line or a logs line without carrying conversation content.
 */
export interface FederatedCursor {
  v: typeof FEDERATED_CURSOR_VERSION;
  q: string;
  order: 'recent';
  hosts: string[];
  /** Last row actually emitted, page-wide. */
  cut: SearchRecentAnchor | null;
  sub: Record<string, SubState>;
  /** 64-bit digests of `(sessionId, messageId)` already shown, FIFO-capped. */
  seen: string[];
  /** Digests evicted by the cap: "older pages may repeat", never "lost". */
  seenDropped: number;
  /** Copies hidden by `seen`, accumulated over the cursor's life (§5.1). */
  duplicatesSuppressed: number;
  skipped: SkippedWindow[];
}

/** What one host answered on this page (or why it did not). */
export interface HostPage {
  hostId: string;
  /** A 200 newest-first page (`order === 'recent'`). */
  page?: SearchRecentPage;
  /** Set instead of `page` when the host did not answer usefully. */
  status?: FederatedFailure;
  reason?: string;
  ms?: number;
  /**
   * From `/api/info`'s `search.cursor` bit. Unknown → derived from the page
   * (`next !== null`), and `false` when the host did not answer at all.
   */
  pageable?: boolean;
}

/** One host's line in the response (§5.1): every host appears, `ok` included. */
export interface HostReport {
  hostId: string;
  status: FederatedStatus;
  /**
   * Rows this host contributed to the page **after** page-level de-duplication
   * but **before** cross-page `seen` filtering (P2-c: a host whose whole page
   * was suppressed still shows "it did answer", instead of looking like "no
   * hits").
   */
  count: number;
  pageable: boolean;
  degraded?: boolean;
  degradedReason?: string;
  ms?: number;
  reason?: string;
}

/** A host that did not answer fully (§5.1) — the reason `partial` is true. */
export interface Unanswered {
  hostId: string;
  status: FederatedStatus;
  ms?: number;
  reason?: string;
  skipped?: { from: SearchRecentAnchor | null; to: SearchRecentAnchor | null };
}

/** The merged page a caller renders and hands back as `{cursor}`. */
export interface FederatedPage {
  items: FederatedHit[];
  hasMore: boolean;
  /** Opaque cursor for the next page; `null` once there is nothing left. */
  cursor: string | null;
  order: 'recent';
  /** Some host did not answer fully — "not empty" is not "nothing found". */
  partial: boolean;
  unanswered: Unanswered[];
  duplicatesSuppressed: number;
  seenDropped: number;
  hosts: HostReport[];
  restarted?: true;
  restartReason?: RestartReason;
}

/** Result of the pure merge step. */
export interface MergeResult {
  page: FederatedPage;
  cursor: FederatedCursor | null;
  /** The cursor even when there is no next page (handy for assertions). */
  state: FederatedCursor;
}

export interface MergeOptions {
  /** Query the cursor is bound to (default: the cursor's own, else `''`). */
  q?: string;
  /** Page size (default 20; the service clamps at 50 — paging may change it). */
  limit?: number;
  /** Host set; default = the order the `pages` arrived in. */
  hosts?: string[];
  /** Force a restart (e.g. the caller's cursor did not decode). */
  restart?: RestartReason;
}

/** The one method the fan-out needs from a host client. */
export interface SearchRecentCapable {
  searchRecent(params: SearchRecentQuery, options?: RequestOptions): Promise<SearchRecentPage>;
}

/** A machine taking part in the fan-out. */
export interface FederatedHost {
  /** Stable id (the registry's name); it is what the cursor stores. */
  hostId: string;
  client: SearchRecentCapable;
  /**
   * `/api/info` said `search.recent`? `false` skips the request entirely (no
   * point spending a 404), `undefined` means "try it" (info not read / stale).
   * Build it with {@link searchRecentSupport} rather than reading the field by
   * hand: a 0.5 daemon has no `search` object at all.
   */
  supported?: boolean;
  /** `/api/info` said `search.cursor`? Unknown → derived from the answer. */
  pageable?: boolean;
}

export interface FederatedSearchOptions {
  limit?: number;
  /**
   * One deadline for the whole fan-out (§6), default 2500 ms (relay adds a hop;
   * the web console may pass 1200). There is **no per-host timer**: the budget
   * is "how long the user waits", not "N × how long one machine may take".
   */
  budgetMs?: number;
  /** Resume from a previous `page.cursor`. Omit/`null` for the first page. */
  cursor?: string | null;
  /** Cancel the whole fan-out (user navigated away). */
  signal?: AbortSignal;
  /** Injected clock (tests). */
  now?: () => number;
}

/* ------------------------------------------------------------------ timestamps */

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?(Z|z|[+-]\d{2}:?\d{2})?$/;

/**
 * An ISO-8601 timestamp as **microseconds since the epoch**, or `null`.
 *
 * Why not `Date.parse`: it keeps milliseconds only, and the daemon writes
 * microseconds (`2026-12-11T03:22:10.412000+00:00`); two messages 400 µs apart
 * would compare equal and the tie-break would hide a real ordering difference.
 * Why not string compare: a real database stores both `…:10+00:00` (no
 * fraction) and `…:10.412000+00:00`, and in a lexicographic order `'+' < '.'`
 * makes "same second" and "same second + 412 ms" adjacent but not comparable
 * to a third spelling (`…10.412Z`). Parsing is the only way to compare instants.
 *
 * A timestamp with no zone is read as UTC (the daemon only ever writes `+00:00`).
 */
export function parseInstant(value: string): number | null {
  const match = ISO_INSTANT.exec((value ?? '').trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const millis = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second ?? '0'),
  );
  if (Number.isNaN(millis)) return null;
  // Pad/truncate the fraction to exactly 6 digits (microseconds).
  const micros = fraction ? Number(fraction.padEnd(6, '0').slice(0, 6)) : 0;
  let offsetMinutes = 0;
  if (zone && zone !== 'Z' && zone !== 'z') {
    const sign = zone.startsWith('-') ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || '0'));
  }
  return (millis - offsetMinutes * 60_000) * 1000 + micros;
}

/** `a` before `b` in merge order? Instants first, then ids, then session ids. */
function compareMerged(a: FederatedHit, b: FederatedHit): number {
  const ta = parseInstant(a.createdAt);
  const tb = parseInstant(b.createdAt);
  if (ta !== null && tb !== null) {
    if (ta !== tb) return tb - ta; // newer first
  } else if (a.createdAt !== b.createdAt) {
    // Can't happen with a compliant daemon; fall back to text rather than throw.
    return a.createdAt < b.createdAt ? 1 : -1;
  }
  if (a.messageId !== b.messageId) return a.messageId < b.messageId ? -1 : 1;
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1;
  return 0;
}

/* ------------------------------------------------------------------- identity */

/**
 * The cross-page identity digest: `base64(sha256(sessionId + "\0" + messageId))`
 * truncated to **64 bit** (11 characters of base64url ≈ 500 B for 512 of them).
 *
 * Identity is `(sessionId, messageId)` and never `createdAt`: two copies of one
 * message may carry different timestamps (sync, clock skew, a forked edit) and
 * land on different pages. That is the only residual duplication the design
 * accepts, and `seen` is how it is suppressed (`seenDropped > 0` re-opens it).
 */
export function digestOf(hit: { sessionId: string; messageId: string }): string {
  const bytes = sha256Bytes(`${hit.sessionId}\u0000${hit.messageId}`);
  return bytesToBase64(Uint8Array.from(bytes.slice(0, 8)));
}

/* ------------------------------------------------------------------- the cursor */

/** `base64url(JSON)` — no padding, safe for a URL, a CLI flag or a logs line. */
export function encodeCursor(cursor: FederatedCursor): string {
  return utf8ToBase64Url(JSON.stringify(cursor));
}

function isAnchor(value: unknown): value is SearchRecentAnchor {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.t === 'string' && record.t.length > 0 && typeof record.messageId === 'string';
}

function asAnchor(value: unknown): SearchRecentAnchor | null {
  return isAnchor(value) ? { t: value.t, messageId: value.messageId } : null;
}

/**
 * `(cursor, problem)` from an opaque string.
 *
 * Three outcomes, as with the service's own cursor: absent → normal first page;
 * decoded → resume (the merge layer still checks the query and host set); does
 * not decode → `cursor_unreadable`, and the caller must say `restarted` instead
 * of silently replaying page 1 (a UI that already rendered rows has to know to
 * drop them).
 *
 * Validation is shape-level and strict about every field this version writes:
 * a half-understood cursor is how pagination silently skips rows. Unknown extra
 * keys are tolerated (a newer client's cursor must not brick this one).
 */
export function decodeCursor(raw: string | null | undefined): {
  cursor: FederatedCursor | null;
  problem: RestartReason | null;
} {
  const text = (raw ?? '').trim();
  if (!text) return { cursor: null, problem: null };
  if (text.length > CURSOR_MAX_CHARS) return { cursor: null, problem: 'cursor_unreadable' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytesToUtf8(base64ToBytes(text))) as unknown;
  } catch {
    return { cursor: null, problem: 'cursor_unreadable' };
  }
  const cursor = validateCursor(parsed);
  if (!cursor) return { cursor: null, problem: 'cursor_unreadable' };
  return { cursor, problem: null };
}

function validateCursor(value: unknown): FederatedCursor | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.v !== FEDERATED_CURSOR_VERSION) return null;
  if (typeof record.q !== 'string') return null;
  if (record.order !== 'recent') return null;
  if (!Array.isArray(record.hosts) || record.hosts.length === 0) return null;
  if (!record.hosts.every((host) => typeof host === 'string' && host.length > 0)) return null;
  if (new Set(record.hosts as string[]).size !== (record.hosts as string[]).length) return null;
  if (!('cut' in record)) return null;
  const cut = record.cut === null ? null : asAnchor(record.cut);
  if (cut === null && record.cut !== null) return null;
  if (!record.sub || typeof record.sub !== 'object' || Array.isArray(record.sub)) return null;
  const sub: Record<string, SubState> = {};
  for (const [host, raw] of Object.entries(record.sub as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') return null;
    const entry = raw as Record<string, unknown>;
    if (entry.t !== undefined && typeof entry.t !== 'string') return null;
    if (entry.messageId !== undefined && typeof entry.messageId !== 'string') return null;
    if ((entry.t === undefined) !== (entry.messageId === undefined)) return null;
    if (typeof entry.stall !== 'number' || !Number.isFinite(entry.stall) || entry.stall < 0) {
      return null;
    }
    if (typeof entry.done !== 'boolean') return null;
    if (entry.state !== undefined && typeof entry.state !== 'string') return null;
    if (entry.pageable !== undefined && typeof entry.pageable !== 'boolean') return null;
    const next: SubState = {
      stall: Math.trunc(entry.stall),
      done: entry.done,
    };
    if (typeof entry.t === 'string' && typeof entry.messageId === 'string') {
      next.t = entry.t;
      next.messageId = entry.messageId;
    }
    if (typeof entry.state === 'string') next.state = entry.state as FederatedStatus;
    if (typeof entry.pageable === 'boolean') next.pageable = entry.pageable;
    sub[host] = next;
  }
  if (!Array.isArray(record.seen)) return null;
  if (!(record.seen as unknown[]).every((item) => typeof item === 'string')) return null;
  if (typeof record.seenDropped !== 'number' || record.seenDropped < 0) return null;
  if (typeof record.duplicatesSuppressed !== 'number' || record.duplicatesSuppressed < 0) {
    return null;
  }
  if (!Array.isArray(record.skipped)) return null;
  const skipped: SkippedWindow[] = [];
  for (const raw of record.skipped as unknown[]) {
    if (!raw || typeof raw !== 'object') return null;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.host !== 'string') return null;
    const from = entry.from === null ? null : asAnchor(entry.from);
    const to = entry.to === null ? null : asAnchor(entry.to);
    if (from === null && entry.from !== null) return null;
    if (to === null && entry.to !== null) return null;
    skipped.push({ host: entry.host, from, to });
  }
  return {
    v: FEDERATED_CURSOR_VERSION,
    q: record.q,
    order: 'recent',
    hosts: [...(record.hosts as string[])],
    cut,
    sub,
    seen: [...(record.seen as string[])],
    seenDropped: Math.trunc(record.seenDropped),
    duplicatesSuppressed: Math.trunc(record.duplicatesSuppressed),
    skipped,
  };
}

/** A first-page state for this query and host set. */
export function emptyCursor(q: string, hosts: string[]): FederatedCursor {
  const sub: Record<string, SubState> = {};
  for (const host of hosts) sub[host] = { stall: 0, done: false };
  return {
    v: FEDERATED_CURSOR_VERSION,
    q,
    order: 'recent',
    hosts: [...hosts],
    cut: null,
    sub,
    seen: [],
    seenDropped: 0,
    duplicatesSuppressed: 0,
    skipped: [],
  };
}

function cloneCursor(cursor: FederatedCursor): FederatedCursor {
  const sub: Record<string, SubState> = {};
  for (const [host, entry] of Object.entries(cursor.sub)) sub[host] = { ...entry };
  return {
    v: FEDERATED_CURSOR_VERSION,
    q: cursor.q,
    order: 'recent',
    hosts: [...cursor.hosts],
    cut: cursor.cut ? { ...cursor.cut } : null,
    sub,
    seen: [...cursor.seen],
    seenDropped: cursor.seenDropped,
    duplicatesSuppressed: cursor.duplicatesSuppressed,
    skipped: cursor.skipped.map((window) => ({
      host: window.host,
      from: window.from ? { ...window.from } : null,
      to: window.to ? { ...window.to } : null,
    })),
  };
}

/* --------------------------------------------------------------------- the merge */

interface MergedHit extends FederatedHit {
  /** Each host's own `createdAt` string for this row (byte-exact echo). */
  rawByHost: Map<string, string>;
}

const DEGRADED_REASONS = new Set(['short_query', 'no_fts5', 'like_fallback']);

function clampLimit(limit: number | undefined): number {
  const value = Number.isFinite(limit) ? Math.trunc(limit as number) : 20;
  return Math.min(FEDERATED_MAX_LIMIT, Math.max(1, value));
}

function anchorOfSub(sub: SubState | undefined): SearchRecentAnchor | null {
  if (!sub || !sub.t || !sub.messageId) return null;
  return { t: sub.t, messageId: sub.messageId };
}

/**
 * Fold one round of host answers into the next page (**pure**: no clock, no IO,
 * no mutation of `prev` or of the answers).
 *
 * The state machine, in order:
 *
 * 1. **bind**: host set / query changed → restart from scratch (§4.5);
 * 2. **union**: one candidate per `(sessionId, messageId, instant)` — same-instant
 *    copies fold into one row (`hostIds` merges), different-instant copies stay
 *    separate candidates so a host never advances past its own newer rows;
 * 3. **sort**: parsed instants, `(instant DESC, messageId ASC)`; then consume a
 *    prefix of at most `limit` *distinct* messages — a copy already in `seen` (a
 *    repeat of an earlier page) is suppressed + counted, a copy whose key is
 *    already on this page folds into it, and every consumed row advances the
 *    hosts that returned it;
 * 4. **page**: the distinct, non-suppressed candidates in the consumed prefix;
 *    `cut` = the last *consumed* key;
 * 5. **per host**: contributed to the consumed prefix → anchor to its own last
 *    consumed key (its own string, byte-exact for the next `beforeT`); nothing
 *    consumed but everything returned was already shown → advance to its last
 *    returned row (the §4.7 idle guard, K = 1); otherwise the anchor stays and
 *    `stall += 1`;
 * 6. **finish**: `hasMore && next === null` → `exhausted` (one page, judged
 *    immediately, never `stuck`); `hasMore === false` → `done` but **still
 *    `ok`** (`done` is not `exhausted`, and not `partial`) — once the anchor has
 *    reached the host's last returned row (otherwise it is asked once more);
 *    `partial` from the host → `unavailable` / `error`; `stall > 8` →
 *    `truncated` + skipped window;
 * 7. **unanswered**: anchor advances to `cut` and the `(old anchor, cut]` window
 *    is recorded (§4.4) — otherwise the next page would back-fill rows newer
 *    than what the user already saw;
 * 8. **cursor**: `seen` grows by this page and FIFO-drops past {@link SEEN_LIMIT}.
 */
export function mergePage(
  prev: FederatedCursor | null,
  pages: HostPage[],
  options: MergeOptions = {},
): MergeResult {
  const limit = clampLimit(options.limit);
  const q = options.q ?? prev?.q ?? '';
  const hostIds = options.hosts ?? pages.map((entry) => entry.hostId);
  const answerByHost = new Map(pages.map((entry) => [entry.hostId, entry]));

  let restart = options.restart;
  let state: FederatedCursor;
  if (prev && !restart) {
    const sameHosts =
      prev.hosts.length === hostIds.length && hostIds.every((host) => prev.hosts.includes(host));
    if (!sameHosts) {
      restart = 'hosts_changed';
      state = emptyCursor(q, hostIds);
    } else if (prev.q !== q) {
      restart = 'query_changed';
      state = emptyCursor(q, hostIds);
    } else {
      state = cloneCursor(prev);
    }
  } else {
    state = emptyCursor(q, hostIds);
  }

  /* 2. the union: one candidate per (message, instant), hosts folded in */
  //
  // De-duplication identity is `(sessionId, messageId)`, but the *position* a
  // message occupies is `(createdAt, messageId)`, and two copies of one message
  // may carry different timestamps (sync, clock skew, a forked edit). So:
  //
  // * copies with the **same** instant are one candidate — a real duplicate, the
  //   same row seen twice: `hostIds` merges and it is never counted as a repeat;
  // * copies with **different** instants stay separate candidates, because they
  //   sit at different points in their host's own order. Folding them into one
  //   row at the newer instant and then advancing the older host past it would
  //   skip rows that are newer *for that host* — the silent gap the "no
  //   duplicates, no loss" rule forbids. The second copy is instead suppressed
  //   by `seen` when its turn comes, on a later page.
  const candidates = new Map<string, MergedHit>();
  const answered = new Set<string>();
  for (const entry of pages) {
    if (state.sub[entry.hostId]?.done) continue;
    // `order` is the daemon's own claim; anything but `recent` is not a time page.
    if (!entry.page || entry.page.order !== 'recent') continue;
    answered.add(entry.hostId);
    for (const hit of entry.page.items) {
      const instant = parseInstant(hit.createdAt);
      const key = `${hit.sessionId}\u0000${hit.messageId}\u0000${instant ?? hit.createdAt}`;
      const existing = candidates.get(key);
      if (existing) {
        if (!existing.hostIds.includes(entry.hostId)) existing.hostIds.push(entry.hostId);
        existing.rawByHost.set(entry.hostId, hit.createdAt);
      } else {
        candidates.set(key, {
          sessionId: hit.sessionId,
          messageId: hit.messageId,
          snippet: hit.snippet,
          score: hit.score,
          createdAt: hit.createdAt,
          hostIds: [entry.hostId],
          rawByHost: new Map([[entry.hostId, hit.createdAt]]),
        });
      }
    }
  }

  /* 3. merge order → consume a prefix, rendering at most `limit` distinct messages */
  //
  // The consumed prefix is the newest end of the global order. Within it a
  // message is rendered at most once: a copy whose key is in `seen` is a repeat
  // of an earlier page (suppress + count), and a copy whose key is already on
  // this page (a different instant) folds into it. Every consumed row advances
  // the hosts that returned it, so the next page resumes each host *after its
  // own* last consumed row — never past a row it has not shown yet.
  const ordered = [...candidates.values()].sort(compareMerged);
  const seenSet = new Set(state.seen);
  const page: MergedHit[] = [];
  const pageByDigest = new Map<string, MergedHit>();
  const lastConsumed = new Map<string, { t: string; messageId: string }>();
  let suppressedNow = 0;
  let lastConsumedRow: MergedHit | null = null;
  const consume = (row: MergedHit): void => {
    for (const hostId of row.hostIds) {
      lastConsumed.set(hostId, {
        t: row.rawByHost.get(hostId) ?? row.createdAt,
        messageId: row.messageId,
      });
    }
    lastConsumedRow = row;
  };

  for (const row of ordered) {
    const digest = digestOf(row);
    const shownRow = pageByDigest.get(digest);
    if (shownRow) {
      // The same message already rendered on this page (a copy at another
      // instant): fold the host in, consume it, but never render it twice.
      for (const hostId of row.hostIds) {
        if (!shownRow.hostIds.includes(hostId)) shownRow.hostIds.push(hostId);
        const raw = row.rawByHost.get(hostId);
        if (raw !== undefined) shownRow.rawByHost.set(hostId, raw);
      }
      consume(row);
      continue;
    }
    if (seenSet.has(digest)) {
      // Shown on a previous page: suppress and count, but consume so the host
      // that returned it can move on (its own newer rows are already handled).
      suppressedNow += 1;
      consume(row);
      continue;
    }
    if (page.length >= limit) break; // page is full — the rest is next page's work
    page.push(row);
    pageByDigest.set(digest, row);
    consume(row);
  }

  /* 4. the global cut is the last *consumed* row, shown or not */
  if (lastConsumedRow) {
    const last: MergedHit = lastConsumedRow;
    state.cut = { t: last.createdAt, messageId: last.messageId };
  }

  const reports: HostReport[] = [];
  const unanswered: Unanswered[] = [];
  const skippedNow = new Map<string, SkippedWindow>();

  for (const hostId of hostIds) {
    const sub = state.sub[hostId] ?? { stall: 0, done: false };
    state.sub[hostId] = sub;

    if (sub.done) {
      // Not asked again; still listed so the UI can show why it is silent.
      const status = sub.state ?? 'ok';
      reports.push({
        hostId,
        status,
        count: 0,
        pageable: sub.pageable ?? status === 'truncated',
      });
      if (status !== 'ok') unanswered.push({ hostId, status });
      continue;
    }

    const entry = answerByHost.get(hostId);
    const answer = entry?.page && entry.page.order === 'recent' ? entry.page : undefined;
    const anchorBefore = anchorOfSub(sub);

    if (!answered.has(hostId) || !answer) {
      /* 7. unanswered: advance to `cut`, disclose the window (§4.4) */
      const status: FederatedStatus =
        entry?.status ?? (entry?.page ? 'unsupported' : 'offline');
      const from = anchorBefore;
      // A terminal status means this host will never take part in this cursor,
      // so its window is disclosed even on a page with no anchor and no `cut`
      // (`{from: null, to: null}` = the whole range, "这台全程缺失"). A
      // transient failure on an otherwise empty page is *not* disclosed: nothing
      // has been skipped yet and the host is asked again on the next page.
      const terminal =
        status === 'unsupported' || status === 'unavailable' || status === 'exhausted';
      if (from || state.cut || terminal) {
        const window: SkippedWindow = {
          host: hostId,
          from: from ? { ...from } : null,
          to: state.cut ? { ...state.cut } : null,
        };
        state.skipped.push(window);
        skippedNow.set(hostId, window);
      }
      if (state.cut) {
        sub.t = state.cut.t;
        sub.messageId = state.cut.messageId;
      }
      sub.stall = 0;
      sub.state = status;
      sub.pageable = entry?.pageable ?? false;
      if (status === 'unsupported' || status === 'unavailable' || status === 'exhausted') {
        sub.done = true;
      }
      reports.push({
        hostId,
        status,
        count: 0,
        pageable: sub.pageable,
        ms: entry?.ms,
        reason: entry?.reason,
      });
      unanswered.push({
        hostId,
        status,
        ms: entry?.ms,
        reason: entry?.reason,
        skipped: skippedNow.get(hostId)
          ? { from: skippedNow.get(hostId)!.from, to: skippedNow.get(hostId)!.to }
          : undefined,
      });
      continue;
    }

    /* 5. per-host anchor from what this host actually contributed */
    const pageable = entry?.pageable ?? answer.next !== null;
    sub.pageable = pageable;
    const returned = answer.items;
    const consumedHere = lastConsumed.get(hostId);
    let advanced = false;
    if (consumedHere) {
      // This host contributed to the consumed prefix: resume after its own last
      // consumed row, using its own timestamp string for that row (byte-exact
      // echo — a second host may spell the same instant differently).
      sub.t = consumedHere.t;
      sub.messageId = consumedHere.messageId;
      sub.stall = 0;
      advanced = true;
    } else if (returned.length > 0 && returned.every((hit) => seenSet.has(digestOf(hit)))) {
      // §4.7 idle guard: everything it returned was already shown on an earlier
      // page, but the page filled before its turn. Moving to its last returned
      // row can only skip content the user has already seen.
      const last = returned[returned.length - 1]!;
      sub.t = last.createdAt;
      sub.messageId = last.messageId;
      sub.stall = 0;
      advanced = true;
    } else {
      // Returned rows that lost the merge (or none at all): the anchor cannot
      // move, so count the stall. `hasMore` is deliberately **not** part of the
      // condition: a host whose last page is entirely out-prioritised has
      // `hasMore: false` yet still cannot advance, and an empty page is the
      // same disease. That counter is the only way either can ever end (§4.7).
      sub.stall += 1;
    }

    /* 6. how this host finished */
    let status: FederatedStatus = 'ok';
    if (answer.partial) {
      // "answered, but not complete". `unavailable` is NOT "no hits" (§5.2).
      status = answer.partialReason === 'unavailable' ? 'unavailable' : 'error';
      sub.done = true;
    } else if (answer.hasMore && answer.next === null) {
      // One bounded page and no cursor: judged on the first answer (§12, first
      // priority). Never wait for a second page to call it `stuck`.
      status = 'exhausted';
      sub.done = true;
    } else if (!answer.hasMore) {
      // Normal finish — but only once the host has nothing left *after its
      // anchor*. A host can answer its last page while some of those rows lost
      // this page's slots (N hosts × L rows > L candidates, or newer rows from
      // elsewhere filled the page). Marking it `done` there would drop those
      // rows silently: the L2 prefix argument only covers keys ≤ `cut`, and its
      // tail is older than `cut`. So `done` also requires the anchor to have
      // reached the last row it returned; otherwise it is asked once more and
      // the tail surfaces (or the stall cap ends it, disclosed).
      const tail = returned.length ? returned[returned.length - 1]! : null;
      const tailConsumed =
        tail === null || (sub.t === tail.createdAt && sub.messageId === tail.messageId);
      if (tailConsumed) sub.done = true;
    } else if (
      !pageable &&
      answer.hasMore &&
      answer.next !== null &&
      !advanced &&
      sub.t !== undefined
    ) {
      // A host that says it cannot page, yet keeps claiming more and never
      // moves: the one shape `stuck` is for. A modern host never lands here —
      // "its rows lost the merge" and "its keyset is broken" look identical,
      // so it gets the bounded stall cap instead (P1-c).
      status = 'stuck';
      sub.done = true;
    }

    if (!sub.done && sub.stall > STALL_LIMIT) {
      status = 'truncated';
      sub.done = true;
    }

    const degradedReason =
      typeof answer.degradedReason === 'string' && DEGRADED_REASONS.has(answer.degradedReason)
        ? answer.degradedReason
        : undefined;
    sub.state = status;
    // Rows this host returned after page-level de-duplication (pre-`seen`).
    const count = returned.length;

    if (status !== 'ok') {
      const from = anchorBefore;
      // Every non-`ok` status here is terminal (`unavailable` / `error` /
      // `exhausted` / `stuck` / `truncated` all set `done`), so the window is
      // always worth disclosing — including the first page, where `from` and
      // `cut` can both be null (see `SkippedWindow`: that is the whole range).
      if (!skippedNow.has(hostId)) {
        // Window of what this host will never contribute to this cursor. `from`
        // is the anchor *before* this page moved it, `to` is the page's `cut`.
        const window: SkippedWindow = {
          host: hostId,
          from: from ? { ...from } : null,
          to: state.cut ? { ...state.cut } : null,
        };
        state.skipped.push(window);
        skippedNow.set(hostId, window);
      }
      reports.push({
        hostId,
        status,
        count,
        pageable,
        degraded: degradedReason !== undefined ? true : undefined,
        degradedReason,
        ms: entry?.ms,
      });
      unanswered.push({
        hostId,
        status,
        ms: entry?.ms,
        skipped: skippedNow.get(hostId)
          ? { from: skippedNow.get(hostId)!.from, to: skippedNow.get(hostId)!.to }
          : undefined,
      });
      continue;
    }

    reports.push({
      hostId,
      status,
      count,
      pageable,
      degraded: answer.degraded ? true : undefined,
      degradedReason: answer.degraded ? degradedReason : undefined,
      ms: entry?.ms,
    });
  }

  /* 8. `seen` grows, FIFO-capped; both counters accumulate over the cursor */
  const remembered = [...state.seen, ...page.map((hit) => digestOf(hit))];
  let evicted = 0;
  while (remembered.length > SEEN_LIMIT) {
    remembered.shift();
    evicted += 1;
  }
  state.seen = remembered;
  state.seenDropped += evicted;
  state.duplicatesSuppressed += suppressedNow;

  // `hasMore` is exactly "some machine may still have something after its
  // anchor" — which is what `done` records. A host that did not answer at all
  // stays pending on purpose: "0 rows so far" must never read as "that's
  // everything" (§9), and its anchor was advanced to `cut`, so it is bounded.
  const pending = hostIds.some((hostId) => !state.sub[hostId]?.done);

  const canonical = (hit: MergedHit): string[] =>
    [...hit.hostIds].sort((a, b) => hostIds.indexOf(a) - hostIds.indexOf(b));

  const body: FederatedPage = {
    items: page.map((hit) => ({
      sessionId: hit.sessionId,
      messageId: hit.messageId,
      snippet: hit.snippet,
      score: hit.score,
      createdAt: hit.createdAt,
      hostIds: canonical(hit),
    })),
    hasMore: pending,
    cursor: pending ? encodeCursor(state) : null,
    order: 'recent',
    partial: unanswered.length > 0,
    unanswered,
    duplicatesSuppressed: state.duplicatesSuppressed,
    seenDropped: state.seenDropped,
    hosts: reports,
  };
  if (restart) {
    body.restarted = true;
    body.restartReason = restart;
  }
  return { page: body, cursor: pending ? state : null, state };
}

/* ------------------------------------------------------------------------ fan-out */

/** One host's answer for one round, before the merge. */
interface HostOutcome {
  hostId: string;
  page?: SearchRecentPage;
  status?: FederatedFailure;
  reason?: string;
  ms?: number;
  pageable?: boolean;
}

/** Map a transport/API failure onto the aggregation vocabulary (§5.4 / §7.2). */
export function mapHostError(error: unknown): { status: FederatedFailure; reason?: string } {
  if (isAbortError(error)) return { status: 'timeout', reason: 'aborted' };
  if (error instanceof NiniApiError) {
    const status = error.status;
    const reason = error.code;
    if (status === 404 || status === 405 || status === 501) return { status: 'unsupported', reason };
    if (status === 401) return { status: 'unauthorized', reason };
    if (reason === 'rpc_offline' || reason === 'rpc_disconnected') {
      return { status: 'offline', reason };
    }
    if (reason === 'rpc_timeout' || reason === 'timeout') return { status: 'timeout', reason };
    if (status === 0 && reason === 'network_error') return { status: 'offline', reason };
    if (status === 0) return { status: isTimeoutLike(error) ? 'timeout' : 'offline', reason };
    return { status: 'error', reason };
  }
  return { status: 'error', reason: error instanceof Error ? error.message : String(error) };
}

/* --------------------------------------------- capability bits (`/api/info`) */

/**
 * What `GET /api/info` says about the newest-first page, in the three values
 * {@link FederatedHost} wants (T689).
 *
 * The two client versions answer this question differently, and that difference
 * is the whole mixed-version story:
 *
 * * **0.6** advertises `search.recent` in `capabilities` **and** ships the
 *   `search` object (`available` / `mode` / `minChars` / `maxLimit`, §25.7);
 * * **0.5** has no `search` object and no `search*` capability bits at all — the
 *   route does not exist, so a request would only buy a 404.
 *
 * Reading that by hand is how a client ends up throwing on `info.search.mode`;
 * this function only ever reads, never assumes a key exists. `undefined` is a
 * first-class answer: "info does not decide", i.e. probe the route once and let
 * the 404 (`mapHostError` → `unsupported`) settle it.
 */
export interface SearchRecentSupport {
  /**
   * `true` = advertises `search.recent`; `false` = info *proves* the route
   * cannot be served (0.5, or a 0.6 runtime without `search_recent` — an
   * adapter/stub); `undefined` = unknown, try the route.
   */
  supported: boolean | undefined;
  /** `search.cursor` bit, same three-valued meaning. */
  pageable: boolean | undefined;
}

const SEARCH_VOCABULARY = new Set(['search', 'search.cursor', 'search.degraded']);

/** Capability names from either wire shape (string list or `{name: bool}`), or `null`. */
function capabilitySet(raw: unknown): Set<string> | null {
  if (Array.isArray(raw)) {
    return new Set(raw.filter((bit): bit is string => typeof bit === 'string'));
  }
  if (raw && typeof raw === 'object') {
    const names = Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => value === true || (typeof value === 'number' && value !== 0))
      .map(([name]) => name);
    return new Set(names);
  }
  return null;
}

/**
 * `/api/info` → `{supported, pageable}` for one host.
 *
 * Never throws, whatever the payload is (`null`, a string, a 0.5 body with no
 * `search` object). The decision order matters:
 *
 * 1. `search.recent` present → `true`;
 * 2. any other `search*` bit present, but not `search.recent` → `false`: the
 *    daemon speaks the T670 vocabulary and still does not serve the route
 *    (adapter / stub / route switched off). This is the "capability 位缺失"
 *    signal — do **not** fall back to its bm25 page;
 * 3. no `search*` bit and no `search` object → `false`: a 0.5 daemon, whose
 *    route does not exist;
 * 4. no `search*` bit but a `search` object exists → `undefined`: a 0.6 daemon
 *    with no searchable corpus still has the route, and the truthful answer is
 *    `200 partial: unavailable`, not "upgrade this machine" — probe instead;
 * 5. no capability list at all → `undefined`: cannot tell, probe.
 */
export function searchRecentSupport(info: unknown): SearchRecentSupport {
  const record =
    info && typeof info === 'object' && !Array.isArray(info) ? (info as Record<string, unknown>) : null;
  const bits = capabilitySet(record?.capabilities);
  const pageable = bits === null ? undefined : bits.has('search.cursor');
  if (bits === null) return { supported: undefined, pageable };
  if (bits.has('search.recent')) return { supported: true, pageable };
  if ([...SEARCH_VOCABULARY].some((bit) => bits.has(bit))) {
    return { supported: false, pageable };
  }
  const search = record?.search;
  if (search && typeof search === 'object' && !Array.isArray(search)) {
    // 0.6 with an empty corpus: the route answers `partial: unavailable`.
    return { supported: undefined, pageable };
  }
  return { supported: false, pageable: false };
}

/**
 * One global deadline for the whole fan-out (§6).
 *
 * `AbortSignal.any` is not available on every runtime the SDK ships to, so the
 * caller's signal is linked by hand. `timeout` is deliberately **not** set per
 * host: N machines must cost the user one budget, not N.
 */
function createDeadline(
  signal: AbortSignal | undefined,
  budgetMs: number,
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, budgetMs));
  (timer as unknown as { unref?: () => void }).unref?.();
  const onAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Search every host in parallel and merge one page.
 *
 * Fan-out is client-side on purpose (design §2): each host is already paired
 * with its own credentials, failure isolation is free, and each `status` is
 * something this client saw itself rather than a proxy's retelling.
 *
 * No retries (§6): a timeout is reported as `timeout`, and the retry is the
 * user's next action. `cache: false` because "retry" must not hand back a page
 * from three seconds ago.
 */
export async function federatedSearch(
  hosts: FederatedHost[],
  q: string,
  options: FederatedSearchOptions = {},
): Promise<FederatedPage> {
  const needle = (q ?? '').trim();
  if (!needle) {
    throw new NiniApiError(400, 'invalid_query', '搜索关键词不能为空');
  }
  const limit = clampLimit(options.limit);
  const hostIds = hosts.map((host) => host.hostId);

  const decoded = decodeCursor(options.cursor ?? null);
  let prev = decoded.cursor;
  let restart: RestartReason | undefined = decoded.problem ?? undefined;
  if (prev) {
    const sameHosts =
      prev.hosts.length === hostIds.length && hostIds.every((host) => prev!.hosts.includes(host));
    if (!sameHosts) {
      restart = 'hosts_changed';
      prev = null;
    } else if (prev.q !== needle) {
      restart = 'query_changed';
      prev = null;
    }
  }

  const clock = options.now ?? (() => Date.now());
  const deadline = createDeadline(options.signal, options.budgetMs ?? 2500);
  let outcomes: Array<HostOutcome | null>;
  try {
    outcomes = await Promise.all(
      hosts.map(async (host): Promise<HostOutcome | null> => {
        const sub = prev?.sub[host.hostId];
        if (sub?.done) return null; // asked once already; never again
        if (host.supported === false) {
          // `/api/info` already said no: don't spend a request on a 404.
          return {
            hostId: host.hostId,
            status: 'unsupported',
            reason: 'no_recent_capability',
            pageable: host.pageable ?? false,
          };
        }
        const started = clock();
        try {
          const page = await host.client.searchRecent(
            {
              q: needle,
              limit,
              // Verbatim: this host's own string, from its own last emitted row.
              beforeT: sub?.t ?? null,
              beforeMessageId: sub?.messageId ?? null,
            },
            { signal: deadline.signal, cache: false },
          );
          const ms = clock() - started;
          if (page.order !== 'recent') {
            // A daemon that silently ignored the ordering: its page must not be
            // merged into a time axis (§12).
            return {
              hostId: host.hostId,
              status: 'unsupported',
              reason: `order:${page.order || 'missing'}`,
              pageable: host.pageable ?? false,
              ms,
            };
          }
          return { hostId: host.hostId, page, ms, pageable: host.pageable };
        } catch (error) {
          const mapped = mapHostError(error);
          return {
            hostId: host.hostId,
            status: mapped.status,
            reason: mapped.reason,
            pageable: host.pageable ?? false,
            ms: clock() - started,
          };
        }
      }),
    );
  } finally {
    deadline.clear();
  }
  if (options.signal?.aborted) throw new RequestAbortedError();

  const pages: HostPage[] = [];
  for (const outcome of outcomes) {
    if (!outcome) continue;
    pages.push({
      hostId: outcome.hostId,
      page: outcome.page,
      status: outcome.status,
      reason: outcome.reason,
      ms: outcome.ms,
      pageable: outcome.pageable,
    });
  }
  return mergePage(prev, pages, { q: needle, limit, hosts: hostIds, restart }).page;
}
