/**
 * Phase 4 — "Agent 历史" (an agent's own on-disk sessions) — the pure part.
 *
 * A daemon that advertises `agents.history` exposes two endpoints:
 *
 *   GET  /api/agents/{id}/sessions?limit=50&before=…  → one page
 *   POST /api/agents/{id}/sessions/adopt {id,title?}  → {session, already}
 *
 * Adopting *continues* the agent's own thread (the id is reused verbatim and
 * later prompts go to the agent over ACP) — it is not a copy.
 *
 * A daemon that does not advertise the bit (or answers 501
 * `agent_history_unsupported`) must look exactly like the old app: no toolbar
 * entry, no panel. Everything that decides *what to draw* lives here so
 * `scripts/agent-history.test.mjs` can pin the wire rules without React:
 *
 *   - parsing degrades junk (`{}`, a bare array, bad rows) to a safe page;
 *   - paging is append-only, de-duplicated, and stops on a missing cursor;
 *   - a row that is already in `state.sessions` opens straight away, anything
 *     else is adopted first (`already` still opens the returned session);
 *   - a 501 is a distinct, terminal copy — never "load failed, retry".
 *
 * Dependency-free (no React, no `react-native`, no `i18n`) so node's type
 * stripping loads it directly: the error helper returns **copy keys** and the
 * screen passes them through `t()`.
 */

/** `/api/info.capabilities` entry that advertises the history endpoints. */
export const AGENT_HISTORY_CAPABILITY = 'agents.history';

/** Rows requested per page; matches the contract's `limit=50`. */
export const AGENT_HISTORY_PAGE = 50;

/** One historical session as the list needs it — display fields only. */
export interface HistorySession {
  id: string;
  title: string;
  cwd: string | null;
  /** ISO timestamp; `null` when the daemon omitted or mangled it. */
  updatedAt: string | null;
  /** Message count (0 when unknown). */
  messages: number;
}

/** One parsed page, with the opaque cursor kept as a string. */
export interface HistoryPage {
  items: HistorySession[];
  hasMore: boolean;
  nextBefore: string | null;
}

/** Merge result: the whole list plus the rows that were actually new. */
export interface MergedHistoryPage extends HistoryPage {
  added: HistorySession[];
}

/** Outcome of `POST …/adopt`; both branches end on the session screen. */
export interface AdoptedHistorySession {
  sessionId: string;
  /** True when the session was already adopted by an earlier tap/client. */
  already: boolean;
}

/** What a tap should do: open an adopted row, or adopt it first. */
export type HistoryOpenPlan = 'open' | 'adopt';

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function messageCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return 0;
}

/** Literal `agents.history` only: a missing/odd list means "no panel". */
export function hasAgentHistory(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(AGENT_HISTORY_CAPABILITY);
}

/** One row, or `null` when it has no usable id (dropped by the page parser). */
export function parseHistorySession(raw: unknown): HistorySession | null {
  const r = rec(raw);
  const id = str(r.id).trim();
  if (!id) return null;
  const title = str(r.title).trim();
  const cwd = str(r.cwd).trim();
  const updated = str(r.updated_at).trim() || str(r.updatedAt).trim();
  return {
    id,
    title: title || id,
    cwd: cwd || null,
    updatedAt: updated || null,
    messages: messageCount(r.messages),
  };
}

/**
 * `{items,has_more,next_before}` (or a bare array) → a safe page.
 *
 * Duplicate ids inside one page collapse; a `has_more=true` without a usable
 * `next_before` (or with an empty page) stops the list, otherwise a buggy or
 * older daemon would make "加载更多" re-request the same page forever.
 */
export function parseHistoryPage(raw: unknown): HistoryPage {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : Array.isArray(r.items) ? r.items : [];
  const items: HistorySession[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const row = parseHistorySession(entry);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    items.push(row);
  }
  const nextBefore = str(r.next_before).trim() || str(r.nextBefore).trim();
  return {
    items,
    // Contract keeps `has_more`; `hasMore` is accepted for SDK-shaped doubles.
    hasMore: (r.has_more === true || r.hasMore === true) && nextBefore !== '' && items.length > 0,
    nextBefore: nextBefore || null,
  };
}

/**
 * Append one page to what is already loaded, de-duplicating ids.
 *
 * The loaded order is preserved and new rows are appended in wire order, so the
 * list never jumps when a page arrives. A duplicate inside the page is dropped
 * too. `hasMore` / `nextBefore` come from the page, not from the merged list.
 */
export function mergeHistoryItems(
  loaded: readonly HistorySession[],
  page: HistoryPage | null | undefined,
): MergedHistoryPage {
  const items: HistorySession[] = [];
  const seen = new Set<string>();
  for (const row of loaded) {
    if (!row || typeof row.id !== 'string' || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    items.push(row);
  }
  const added: HistorySession[] = [];
  const rows = Array.isArray(page?.items) ? page!.items! : [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    added.push(row);
    items.push(row);
  }
  return {
    items,
    added,
    hasMore: page?.hasMore === true,
    nextBefore: typeof page?.nextBefore === 'string' && page.nextBefore ? page.nextBefore : null,
  };
}

/** `GET /api/agents/{id}/sessions?limit=50[&before=…]` — encoded like the rest. */
export function historyPath(agentId: string, before?: string | null): string {
  const base = `/api/agents/${encodeURIComponent(agentId)}/sessions?limit=${AGENT_HISTORY_PAGE}`;
  return before ? `${base}&before=${encodeURIComponent(before)}` : base;
}

/** `POST /api/agents/{id}/sessions/adopt` (canonical; `/import` is the alias). */
export function historyAdoptPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/sessions/adopt`;
}

/**
 * Tapping a row: an id already present in the local session list was adopted
 * before, so it opens directly; anything else is adopted first.
 */
export function planHistoryOpen(itemId: string, knownSessionIds: Iterable<string>): HistoryOpenPlan {
  if (!itemId) return 'adopt';
  for (const id of knownSessionIds) {
    if (id === itemId) return 'open';
  }
  return 'adopt';
}

/**
 * `{session, already}` (or a bare session object) → `{sessionId, already}`.
 *
 * `already` may sit next to `session` on the envelope or on the session row
 * itself; anything without an id is "no answer" so the caller can show the
 * adopt failure instead of navigating to `undefined`.
 */
export function parseAdoptResult(raw: unknown): AdoptedHistorySession | null {
  const envelope = rec(raw);
  const candidate = envelope.session ?? raw;
  const session = rec(candidate);
  const sessionId = str(session.id).trim();
  if (!sessionId) return null;
  return {
    sessionId,
    already: envelope.already === true || session.already === true,
  };
}

/** The two copy blocks the 501 / error states need. */
export interface HistoryErrorCopy {
  /** i18n key for the heading. */
  titleKey: string;
  /** i18n key for the body; `detail` (when set) wins over it. */
  bodyKey: string;
  /** The daemon's own message, if any — shown verbatim under the body. */
  detail: string;
  /** True for `agent_history_unsupported` / HTTP 501 — retrying cannot help. */
  unsupported: boolean;
}

/** Is this the contract's "this daemon has no history endpoint" answer? */
export function isHistoryUnsupported(error: unknown): boolean {
  const record = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  if (!record) return false;
  if (record.code === 'agent_history_unsupported') return true;
  return record.status === 501;
}

/**
 * Copy keys for the panel's 501 / error state. The 501 branch is deliberately
 * its own wording (and `unsupported: true`) so the UI can hide the retry
 * button: an older daemon would answer the same 501 every time.
 */
export function historyErrorCopy(error: unknown): HistoryErrorCopy {
  if (isHistoryUnsupported(error)) {
    return {
      titleKey: 'agents.history.unsupported.title',
      bodyKey: 'agents.history.unsupported.body',
      detail: '',
      unsupported: true,
    };
  }
  const record = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : null;
  const message = typeof record?.message === 'string' ? record.message.trim() : '';
  return {
    titleKey: 'agents.history.error.title',
    bodyKey: 'agents.history.error.body',
    detail: message,
    unsupported: false,
  };
}
