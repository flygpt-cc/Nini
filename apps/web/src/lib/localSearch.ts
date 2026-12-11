/**
 * T651 — Web local search: the copy, the budget constant and the two-level
 * ordering, all pure.
 *
 * The console's search box used to be a filter over the **loaded** list rows
 * (`filterSessions`), which is "search what I happen to have" — an offline user
 * got nothing, and an online user had to load every page to search history.
 * This module is the display half of the fix; the data half is the local layer
 * (`@nini/client-data` → `LocalWebLayer.search`), which searches the **synced
 * subset** through the SQLite FTS5 index (or a substring scan when the platform
 * has no FTS5).
 *
 * Two rules this file exists to keep:
 *
 *   1. **「搜不到」 must never mean 「没同步」.** The result area always carries
 *      the cache counter (`store.localSync.sessions`, T654) and an offline hint,
 *      and the "search everything online" entry point is either usable or
 *      explicitly disabled **with a reason** — never a silent no-op.
 *   2. **The ordering is the service's, not a second one.** The local page comes
 *      back in the storage's order (`bm25`, then rowid — the same tuple
 *      `SqliteStorage#searchIndex` orders by). Grouping by session for display
 *      therefore only *chunks* that order: session order = first appearance,
 *      message order = the order inside the chunk. There is no second scorer
 *      here, which is what keeps local and online results comparable.
 *
 * Nothing here imports the package: the store compiles in node scripts with a
 * minimal tsconfig (same contract as `./localTap`), so the shapes are structural.
 */

import { t } from './i18n';

/**
 * The Web end's index budget — the design's 64 MB (§11), mirrored from
 * `ON_DEMAND_BUDGET_BYTES` in `@nini/client-data`.
 *
 * It is duplicated here on purpose: this file is the **display** of the budget
 * (the 「索引预算」 line and the diagnostics page), and the value has to be
 * readable without resolving the package. The local boot passes the same number
 * into `SqliteStorage` (`onDemandBudgetBytes`), so a drift would show up as
 * "the line says 64 MB, the layer used another" — which is exactly what the
 * `local-search` test asserts against.
 */
export const SEARCH_INDEX_BUDGET_BYTES = 64 * 1024 * 1024;

/** One local hit, as `LocalWebLayer.search()` hands it over. */
export interface LocalSearchHitLike {
  sessionId: string;
  messageId: string;
  partId: string;
  /** bm25 in keyword mode (`search_epoch`-scoped; never compared across pages). */
  score?: number;
  snippet?: string;
}

/** The non-blocking index state (`LocalWebLayer.searchProgress()`). */
export interface LocalSearchProgressLike {
  capability: string;
  building: boolean;
  partial: boolean;
  indexedRows: number;
  totalRows: number;
  percent: number;
  over_budget_sessions: number;
}

/**
 * A session and its hits, in the page's own order.
 *
 * `hits` is never re-sorted: the page already carries the service's ordering,
 * and a second sort here would be the "另创一套" the card forbids.
 */
export interface LocalSearchGroup {
  sessionId: string;
  hits: LocalSearchHitLike[];
}

/**
 * Session-level → message-level ordering.
 *
 * Level ① — sessions appear in the order their **best** hit appeared in the
 * flat page (i.e. the storage's `bm25, rowid` order). Level ② — within a
 * session the hits keep that same order. Both are the page's order, so the
 * grouping can never disagree with a ranked list the caller might render
 * alongside it.
 */
export function groupLocalHits(hits: readonly LocalSearchHitLike[]): LocalSearchGroup[] {
  const groups: LocalSearchGroup[] = [];
  const bySession = new Map<string, LocalSearchGroup>();
  for (const hit of hits) {
    const existing = bySession.get(hit.sessionId);
    if (existing) {
      existing.hits.push(hit);
      continue;
    }
    const group = { sessionId: hit.sessionId, hits: [hit] };
    bySession.set(hit.sessionId, group);
    groups.push(group);
  }
  return groups;
}

/** Drop repeated part ids (a page can repeat one when two retrievers agree). */
export function dedupeLocalHits(hits: readonly LocalSearchHitLike[]): LocalSearchHitLike[] {
  const seen = new Set<string>();
  const out: LocalSearchHitLike[] = [];
  for (const hit of hits) {
    if (seen.has(hit.partId)) continue;
    seen.add(hit.partId);
    out.push(hit);
  }
  return out;
}

/**
 * 「本地已同步 N 个会话」 + the offline hint, for the result area.
 *
 * Always returns copy (unlike `localSyncNotice()`, which stays silent at 0):
 * the result area must say *why* it may be short. A cache with zero synced
 * sessions is the loudest version of that fact, not something to hide.
 */
export function searchSubsetCopy(input: {
  synced: number;
  connected: boolean;
}): { count: string; offline: string | null } {
  const synced = Number.isFinite(input.synced) ? Math.max(0, Math.trunc(input.synced)) : 0;
  return {
    count:
      synced > 0
        ? t('session.local.synced', { count: synced })
        : t('session.search.subsetEmpty'),
    offline: input.connected ? null : t('session.local.offline'),
  };
}

/**
 * Can 「联网搜索全部」 be pressed, and if not, why?
 *
 * Offline is the card's named case. `supported: false` covers a service that
 * does not advertise a search endpoint: the button then says so **in the
 * open** instead of firing a request that 404s. `supported` is `undefined`
 * until the first attempt, which is "unknown, try it" — the request's own
 * failure is surfaced by the caller, never swallowed.
 */
export function remoteSearchAvailability(input: {
  connected: boolean;
  supported?: boolean;
}): { enabled: boolean; reason: string | null } {
  if (!input.connected) return { enabled: false, reason: t('session.search.allOffline') };
  if (input.supported === false) {
    return { enabled: false, reason: t('session.search.allUnsupported') };
  }
  return { enabled: true, reason: null };
}

/**
 * The 「索引中 N%」 line — a **footer/indicator**, not a spinner.
 *
 * `null` means "say nothing": no SQLite store, nothing being built, or the
 * index is complete. The text names the progress and, when the ceiling stopped
 * sessions, that some results come from the scan instead of the index.
 *
 * Deliberately keyed on `building` alone: `partial` also counts sessions the
 * budget will never index, so an indicator on `partial` would spin forever.
 */
export function indexingCopy(
  progress: LocalSearchProgressLike | null | undefined,
): { text: string; overBudget: boolean } | null {
  if (!progress) return null;
  if (!progress.building) return null;
  const percent = Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.trunc(progress.percent)))
    : 0;
  return {
    text: t('session.search.indexing', { percent }),
    overBudget: progress.over_budget_sessions > 0,
  };
}

/**
 * 「预算 64 MB · 已用 X」 for diagnostics. `measured_by` is printed because
 * `file` is an *upper bound* (the FTS table shares the file with the business
 * tables) while `injected` is a true per-index count — a number without its
 * 口径 is not a measurement.
 */
export function budgetCopy(input: {
  budgetBytes: number | null;
  footprintBytes: number;
  measuredBy: 'injected' | 'file';
}): string {
  const mb = (bytes: number): string => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  if (input.budgetBytes === null) return t('session.search.budgetNone', { used: mb(input.footprintBytes) });
  return t('session.search.budget', {
    budget: mb(input.budgetBytes),
    used: mb(input.footprintBytes),
    measured: input.measuredBy,
  });
}

/** The fewest characters the local FTS can serve (§4: trigram). */
export const LOCAL_SEARCH_MIN_CHARS = 3;

/* ------------------------------------------------------------ store shapes */

/**
 * The store's local-search state. `capability: null` = no local layer / an older
 * layer without the search surface — the UI then renders no local search at all,
 * rather than an empty result set.
 */
export interface LocalSearchState {
  capability: string | null;
  status: 'idle' | 'searching' | 'ok' | 'error' | 'unsupported';
  query: string;
  hits: LocalSearchHitLike[];
  groups: LocalSearchGroup[];
  /** Some hits came from the budget-degraded substring scan. */
  degradedScan: boolean;
  /** Set when the query is shorter than the FTS minimum (`need_more_chars`). */
  minChars: number | null;
  error: string | null;
  /** 「索引中 N%」 — polled, never a blocking spinner. */
  indexing: LocalSearchProgressLike | null;
  /** 「联网搜索全部」 — a separate, explicitly-triggered service read. */
  remote: {
    status: 'idle' | 'searching' | 'ok' | 'error';
    items: RemoteSearchHit[];
    error: string | null;
  };
}

export function emptyLocalSearchState(capability: string | null): LocalSearchState {
  return {
    capability,
    status: 'idle',
    query: '',
    hits: [],
    groups: [],
    degradedScan: false,
    minChars: null,
    error: null,
    indexing: null,
    remote: { status: 'idle', items: [], error: null },
  };
}

/** One hit of the **service** search (「联网搜索全部」). */
export interface RemoteSearchHit {
  sessionId: string;
  messageId: string | null;
  snippet: string | null;
}

/**
 * Parse the service's answer tolerantly (snake_case or camelCase, array or
 * `{items}`), because this is the one call whose payload shape the console does
 * not own. An unreadable row is dropped, never rendered as an empty hit.
 */
export function parseRemoteSearch(payload: unknown, limit: number): RemoteSearchHit[] {
  const rows = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { items?: unknown }).items)
      ? ((payload as { items: unknown[] }).items)
      : [];
  const out: RemoteSearchHit[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const session =
      rec.sessionId ?? rec.session_id ?? rec.session ?? rec.sessionID;
    if (typeof session !== 'string' || !session) continue;
    const message = rec.messageId ?? rec.message_id ?? rec.message ?? null;
    const snippet = rec.snippet ?? rec.text ?? rec.content ?? null;
    out.push({
      sessionId: session,
      messageId: typeof message === 'string' && message ? message : null,
      snippet: typeof snippet === 'string' ? snippet : null,
    });
  }
  return out;
}
