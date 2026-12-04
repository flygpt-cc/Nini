/**
 * Sub-session folding (contract §33) — the pure model behind the parent badge,
 * the inline child list and the 「查看全部」 sheet.
 *
 * Wire shape (an older service simply omits every field below, which is why
 * every accessor here is total and returns `null` instead of throwing):
 *
 * ```jsonc
 * "parent_id": "ses_…" | null,
 * "kind": "root" | "subagent",
 * "label": "explore" | null,
 * "subagent_summary": {
 *   "total": 2, "running": 1, "descendants": 3,
 *   "children": [{ "id": "ses_…", "label": "explore", "status": "running",
 *                  "started_at": "…", "finished_at": null, "tool_calls": 14,
 *                  "tokens": 8120 }]
 * }
 * ```
 *
 * Rules the list relies on:
 *
 *   1. a row is a sub-session when `parent_id` is non-empty **or** `kind` is
 *      `subagent` — both spellings a service may ship; the timeline hides those
 *      rows even when an older service still lists them;
 *   2. a parent renders a badge only when it carries a usable summary with
 *      `total > 0` (`total: 0` means "no subagents", never 「↳ 0」);
 *   3. a child without the parent's summary is hidden and the parent shows
 *      nothing at all — never a broken badge;
 *   4. the inline list is capped at {@link INLINE_CHILD_LIMIT} rows; the rest
 *      live behind 查看全部 / `GET /api/sessions/{id}/children`;
 *   5. pinned rows are *displayed* by another rule: the 置顶 block shows every
 *      pinned session, children included, so hiding only affects the timeline.
 *
 * Dependency-free on purpose: `scripts/subagents.test.mjs` imports it with
 * node's type stripping, and the copy lives in `i18n.ts` (`subagents.*`). The
 * only import below is `import type`, which the stripper erases.
 */

import type {
  SubagentChild as WireSubagentChild,
  SubagentSummary as WireSubagentSummary,
} from '@nini/sdk-ts';

/** Rows shown under a parent before 查看全部 takes over. */
export const INLINE_CHILD_LIMIT = 5;

/**
 * The view model is the SDK's §33 type with the two fields a tolerant client
 * must not trust narrowed differently:
 *
 *   - `status` is `string`, not `SessionStatus`: a pre-§33 service answers with
 *     `queued` / `cancelled` / something newer, and the fold shows the raw token
 *     (`childStatusKey` falls back to a summary count) instead of throwing;
 *   - `label` is `string`, not `string | null`: `parseSubagentChild` normalises
 *     a missing agent name to `''` so no view has to branch on null.
 *
 * Everything else (ids, timestamps, counters) comes straight from the SDK, so a
 * field added to the contract shows up here without being restated.
 */
export interface SubagentChild extends Omit<WireSubagentChild, 'label' | 'status'> {
  /** `explore` / `plan` / … — the agent name, not the session title. */
  label: string;
  /** `running` | `idle` | `error` | anything the service sends. */
  status: string;
}

export interface SubagentSummary extends Omit<WireSubagentSummary, 'children'> {
  /** A sample — the service may send fewer than `total`. */
  children: SubagentChild[];
}

/* ------------------------------------------------------------------ parsing */

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function count(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : fallback;
}

/** One child of `subagent_summary.children` or of `/children`. */
export function parseSubagentChild(raw: unknown): SubagentChild | null {
  const r = rec(raw);
  const id = nonEmpty(r.id) ?? nonEmpty(r.session_id);
  if (!id) return null;
  return {
    id,
    label: nonEmpty(r.label) ?? nonEmpty(r.agent) ?? nonEmpty(r.title) ?? 'subagent',
    status: nonEmpty(r.status) ?? 'unknown',
    started_at: nonEmpty(r.started_at) ?? nonEmpty(r.created_at),
    finished_at: nonEmpty(r.finished_at) ?? nonEmpty(r.ended_at),
    tool_calls: count(r.tool_calls ?? r.tools, 0),
    tokens: count(r.tokens, 0),
  };
}

function parseChildList(raw: unknown): SubagentChild[] {
  return (Array.isArray(raw) ? raw : [])
    .map(parseSubagentChild)
    .filter((child): child is SubagentChild => child !== null);
}

/**
 * `subagent_summary` → model. `null` means "render nothing": the field is
 * absent, malformed, or honestly counts zero subagents.
 */
export function parseSubagentSummary(raw: unknown): SubagentSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = rec(raw);
  const children = parseChildList(r.children);
  // A summary that lists children is authoritative about the count even when
  // `total` is missing; a service that only sends `total` still folds.
  const total = Math.max(count(r.total, children.length), children.length);
  if (total <= 0) return null;
  const running = Math.min(
    count(r.running, children.filter((child) => child.status === 'running').length),
    total,
  );
  return {
    total,
    running,
    descendants: Math.max(count(r.descendants, total), total),
    children,
  };
}

/** The parent's summary, or `null` when it has no foldable subagents. */
export function subagentSummaryOf(session: unknown): SubagentSummary | null {
  return parseSubagentSummary(rec(session).subagent_summary);
}

/** `parent_id` of a sub-session; `null` on a root row. */
export function parentIdOf(session: unknown): string | null {
  return nonEmpty(rec(session).parent_id);
}

/** `label` of a sub-session; `null` when the service omitted it. */
export function subagentLabelOf(session: unknown): string | null {
  return nonEmpty(rec(session).label);
}

/**
 * True for a sub-session row. `kind` is checked as well as `parent_id` so a
 * service that only ships `kind: "subagent"` still hides the row.
 */
export function isSubagentSession(session: unknown): boolean {
  if (parentIdOf(session)) return true;
  return rec(session).kind === 'subagent';
}

/**
 * Split loaded rows into what the timeline renders (roots) and what it folds
 * (children). Both halves keep the caller's order.
 */
export function splitSessionRows<T>(rows: T[]): { roots: T[]; children: T[] } {
  const roots: T[] = [];
  const children: T[] = [];
  for (const row of rows) {
    if (isSubagentSession(row)) children.push(row);
    else roots.push(row);
  }
  return { roots, children };
}

/** Timeline rows: sub-sessions never become top-level rows. */
export function timelineSessionRows<T>(rows: T[]): T[] {
  return splitSessionRows(rows).roots;
}

/**
 * The 置顶 block keeps every pinned row. A pinned sub-session is only marked
 * (`↳ label`), never hidden and never turned into a fold. Returns the marker
 * text, or `null` for a root row.
 */
export function pinnedSubagentMarker(session: unknown): string | null {
  if (!isSubagentSession(session)) return null;
  const label = subagentLabelOf(session);
  return label ? `↳ ${label}` : '↳';
}

/** `/api/sessions/{id}/children` → children (bare array, `{items}` or `{children}`). */
export function parseChildrenResponse(raw: unknown): SubagentChild[] {
  if (Array.isArray(raw)) return parseChildList(raw);
  const r = rec(raw);
  if (Array.isArray(r.items)) return parseChildList(r.items);
  if (Array.isArray(r.children)) return parseChildList(r.children);
  return [];
}

/* -------------------------------------------------------------- inline list */

/** Inline rows: highlighted ids first, then the rest, capped at five. */
export function inlineChildList(
  summary: SubagentSummary,
  highlightIds: readonly string[] = [],
): SubagentChild[] {
  const highlighted = summary.children.filter((child) => highlightIds.includes(child.id));
  const rest = summary.children.filter((child) => !highlightIds.includes(child.id));
  return [...highlighted, ...rest].slice(0, INLINE_CHILD_LIMIT);
}

/** True when the inline list cannot show everything (`查看全部 N 个…`). */
export function hasOverflowChildren(summary: SubagentSummary): boolean {
  return summary.total > INLINE_CHILD_LIMIT;
}

/* --------------------------------------------------------------- formatting */

/** `3000` → `3s`, `95000` → `1m 35s`, `3900000` → `1h 05m`. */
export function formatSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * How long the child ran (or has been running). `null` when it carries no
 * readable `started_at` — the row then simply omits the duration.
 */
export function childElapsedMs(child: SubagentChild, now = Date.now()): number | null {
  if (!child.started_at) return null;
  const start = Date.parse(child.started_at);
  if (Number.isNaN(start)) return null;
  const end = child.finished_at ? Date.parse(child.finished_at) : now;
  const stopped = Number.isNaN(end) ? now : end;
  return Math.max(0, stopped - start);
}

/** `running` / `idle` / `error` / `done` → the `subagents.status.*` i18n key. */
export function childStatusKey(status: string): string {
  if (status === 'running') return 'subagents.status.running';
  if (status === 'error' || status === 'failed') return 'subagents.status.error';
  if (status === 'done' || status === 'completed') return 'subagents.status.done';
  if (status === 'queued' || status === 'pending') return 'subagents.status.queued';
  if (status === 'idle') return 'subagents.status.idle';
  return 'subagents.status.unknown';
}

/** `↳ N 个子代理` when idle; `↳ N 个子代理 · M 运行中` while one runs. */
export function badgeCounts(summary: SubagentSummary): { total: number; running: number } {
  return { total: summary.total, running: summary.running };
}

/* -------------------------------------------------------------- child fetch */

/** The slice of `NiniClient` the sheet needs (easy to fake in tests). */
export interface ChildrenClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/** `GET /api/sessions/{id}/children` — every child, not just the inline sample. */
export async function fetchSessionChildren(
  client: ChildrenClient,
  sessionId: string,
): Promise<SubagentChild[]> {
  const raw = await client.transport.request<unknown>(
    'GET',
    `/api/sessions/${encodeURIComponent(sessionId)}/children`,
  );
  return parseChildrenResponse(raw);
}
