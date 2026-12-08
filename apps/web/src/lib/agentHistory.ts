/**
 * Agent history (contract: `GET /api/agents/{id}/sessions`, `…/adopt`).
 *
 * An agent keeps its own session log («这个 agent 自己保存的会话»), separate from
 * the console's session list. The console only offers the entry when
 * `/api/info.capabilities` carries `agents.history` *and* `/api/agents` resolved
 * at least one agent; everything in this module is dependency-free so the node
 * test can pin parsing, paging, formatting and the adopt decision.
 *
 * Adopting continues the agent's own thread — nothing is copied.
 *
 * Tolerance rules (same posture as `parse.ts` / `agents.ts`):
 *   - a missing/partial payload degrades to "no rows", never throws;
 *   - an id-less row is dropped, a duplicate id keeps the first occurrence;
 *   - `has_more` is only honoured together with a usable `next_before` cursor,
 *     otherwise 「加载更多」 would be a button that can never advance;
 *   - `messages` is display-only: absent/odd values simply do not render.
 */

export const AGENT_HISTORY_CAPABILITY = 'agents.history';

/** One row of `GET /api/agents/{id}/sessions`. */
export interface AgentHistoryItem {
  id: string;
  title: string;
  /**
   * Absolute working directory of the agent's own session. Rendered as a tail
   * only (`historyCwdTail`) — the full path is a tooltip, never the row copy.
   */
  cwd: string;
  /** ISO timestamp; `''` when the agent did not say (the row renders no time). */
  updatedAt: string;
  /** Message count when the agent reports one, else `null` (nothing shown). */
  messages: number | null;
}

/** One page plus the keyset cursor for the next one. */
export interface AgentHistoryPage {
  items: AgentHistoryItem[];
  hasMore: boolean;
  /** Opaque cursor echoed back as `?before=`; `null` on the last page. */
  nextBefore: string | null;
}

/** Where an adopt response sends the console. */
export type AgentHistoryAdoptDecision =
  { kind: 'navigate'; sessionId: string; already: boolean } | { kind: 'invalid' };

/** Why the history panel cannot show rows; drives the two non-retry states. */
export type AgentHistoryFailure = 'unsupported' | 'error';

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** `true` only when the daemon literally advertises the history bit. */
export function hasAgentHistoryCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(AGENT_HISTORY_CAPABILITY);
}

/**
 * Entry gate: capability **and** at least one agent in the catalogue. A
 * single-agent daemon (no `/api/agents`) has no catalogue, so the entry stays
 * absent — byte-identical to the console before this feature.
 */
export function agentHistoryVisible(capabilities: unknown, agentCount: number): boolean {
  return hasAgentHistoryCapability(capabilities) && Number.isFinite(agentCount) && agentCount > 0;
}

/** One row; `null` when it has no usable id (the title falls back to the id). */
export function parseAgentHistoryItem(raw: unknown): AgentHistoryItem | null {
  const r = rec(raw);
  const id = str(r.id).trim();
  if (!id) return null;
  const count = r.messages;
  return {
    id,
    title: str(r.title).trim() || id,
    cwd: str(r.cwd).trim(),
    updatedAt: str(r.updated_at).trim() || str(r.updatedAt).trim(),
    messages:
      typeof count === 'number' && Number.isFinite(count) && count >= 0 ? Math.floor(count) : null,
  };
}

/**
 * Parse one page. Accepts the documented `{items, has_more, next_before}`
 * envelope, a bare array and `{}`; duplicate ids inside the page keep the first.
 */
export function parseAgentHistoryPage(raw: unknown): AgentHistoryPage {
  const r = rec(raw);
  const source = Array.isArray(raw) ? raw : Array.isArray(r.items) ? r.items : [];
  const items: AgentHistoryItem[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const item = parseAgentHistoryItem(entry);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  const nextBefore = str(r.next_before).trim() || null;
  return {
    items,
    // A cursor-less `has_more` cannot page: treat it as the last page.
    hasMore: r.has_more === true && nextBefore !== null,
    nextBefore,
  };
}

/**
 * Append the next page, dropping ids already on screen (the agent may shift a
 * row between pages while a turn is running). The first occurrence wins, so a
 * row never flickers to an older title.
 */
export function mergeAgentHistory(
  current: readonly AgentHistoryItem[],
  incoming: readonly AgentHistoryItem[],
): AgentHistoryItem[] {
  const merged: AgentHistoryItem[] = [];
  const seen = new Set<string>();
  for (const item of [...current, ...incoming]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

/** Last `depth` path segments (`/a/b/c` → `b/c`), for the one-line row meta. */
export function historyCwdTail(cwd: string, depth = 2): string {
  const parts = String(cwd ?? '')
    .split(/[\\/]+/)
    .filter(Boolean);
  if (parts.length === 0) return '';
  return parts.slice(-Math.max(1, Math.floor(depth))).join('/');
}

/**
 * Local `MM-DD HH:mm` (same year) / `YYYY-MM-DD HH:mm`, computed by hand so the
 * console does not inherit an `AM/PM` locale from the browser. `now` is
 * injectable so the node test can pin the year branch.
 */
export function formatHistoryTime(iso: string, now: Date = new Date()): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return '';
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getFullYear() === now.getFullYear()
    ? `${day} ${time}`
    : `${date.getFullYear()}-${day} ${time}`;
}

/**
 * `POST /api/agents/{id}/sessions/adopt` → where to go next.
 *
 * The console opens the returned Nini session, whether the agent adopted it
 * now (`already:false`) or had adopted it before (`already:true`). A response
 * without `session.id` is invalid and must not navigate anywhere.
 */
export function adoptDecision(raw: unknown): AgentHistoryAdoptDecision {
  const sessionId = str(rec(rec(raw).session).id).trim();
  if (!sessionId) return { kind: 'invalid' };
  return { kind: 'navigate', sessionId, already: rec(raw).already === true };
}

/** 501 / `agent_history_unsupported` → "this agent cannot browse history". */
export function historyFailure(error: unknown): AgentHistoryFailure {
  if (!error || typeof error !== 'object') return 'error';
  const r = error as { status?: unknown; code?: unknown };
  if (r.status === 501 || r.code === 'agent_history_unsupported') return 'unsupported';
  return 'error';
}

/** `GET /api/agents/{id}/sessions` (query is appended by the caller). */
export function agentHistoryPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/sessions`;
}

/** `POST /api/agents/{id}/sessions/adopt` (canonical; `/import` is the alias). */
export function agentHistoryAdoptPath(agentId: string): string {
  return `${agentHistoryPath(agentId)}/adopt`;
}
