/**
 * Sub-session folding (N140 contract) — the pure model behind the badge, the
 * inline list, the "all children" drawer and the read-only child transcript.
 *
 * Wire shape (older services simply omit every field below, which is why every
 * accessor here is total and returns `null` instead of throwing):
 *
 * ```jsonc
 * "parent_id": "ses_…" | null,
 * "kind": "root" | "subagent",
 * "label": "explore" | null,
 * "subagent_summary": {
 *   "total": 2, "running": 1, "descendants": 3,
 *   "children": [{ "id": "ses_…", "label": "explore", "status": "running",
 *                  "started_at": "…", "finished_at": null, "tool_calls": 14, "tokens": 8120 }]
 * }
 * ```
 *
 * Rules that the views rely on:
 *
 *   1. a row is a sub-session when `parent_id` is non-empty **or** `kind` is
 *      `subagent` — the list hides those rows itself, so a service that has not
 *      started filtering `/api/sessions` yet still reads as a folded tree;
 *   2. a parent renders a badge only when it carries a usable
 *      `subagent_summary` with `total > 0` (`total: 0` = "no subagents");
 *   3. a child row without the parent's summary is hidden and the parent shows
 *      nothing at all — never a broken badge;
 *   4. the inline list is capped at {@link INLINE_CHILD_LIMIT} rows; the rest
 *      live behind 查看全部 / `/api/sessions/{id}/children`.
 *
 * Dependency-light on purpose: `i18n.ts` + `sessionGroups.ts` only, so the node
 * test (`scripts/subagents.test.mjs`) compiles and imports it directly. The SDK
 * import below is `import type`, which the compiler erases before node sees it.
 */

import type {
  SubagentChild as WireSubagentChild,
  SubagentSummary as WireSubagentSummary,
} from '@nini/sdk-ts';

import { getLang } from './i18n';
import { filterSessions } from './sessionGroups';

/** Rows shown under a parent before 查看全部 takes over. */
export const INLINE_CHILD_LIMIT = 5;

/**
 * The view model is the SDK's §33 type with the two fields a tolerant client
 * must not trust narrowed differently:
 *
 *   - `status` is `string`, not `SessionStatus`: a service may answer with
 *     `queued` / `cancelled` / something newer, and the fold shows that token
 *     instead of throwing on an unknown union member;
 *   - `label` is `string`, not `string | null`: `parseSubagentChild` normalises
 *     a missing agent name to `''` so no view has to branch on null.
 *
 * Everything else (ids, timestamps, counters) comes straight from the SDK, so a
 * field added to the contract shows up here without being restated.
 */
export interface SubagentChild extends Omit<WireSubagentChild, 'label' | 'status'> {
  /** `explore` / `plan` / … — the agent name, not the session title. */
  label: string;
  /** `running` | `done` | `error` | `queued` | anything the service sends. */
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

/**
 * `subagent_summary` → model. `null` means "render nothing": the field is
 * absent, malformed, or honestly counts zero subagents.
 */
export function parseSubagentSummary(raw: unknown): SubagentSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = rec(raw);
  const children = (Array.isArray(r.children) ? r.children : [])
    .map(parseSubagentChild)
    .filter((child): child is SubagentChild => child !== null);
  // A summary that lists children is authoritative about the count even when
  // `total` is missing; a service that only sends `total` still folds correctly.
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

/**
 * True for a sub-session row. `kind` is checked as well as `parent_id` so a
 * service that only ships `kind: "subagent"` still hides the row.
 */
export function isSubagentSession(session: unknown): boolean {
  if (parentIdOf(session)) return true;
  return rec(session).kind === 'subagent';
}

/**
 * Split loaded rows into what the list renders (roots) and what it folds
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

/** The children a parent can already resolve from its loaded rows. */
export function childRowsOf<T extends { id: string }>(rows: T[], parentId: string): T[] {
  return rows.filter((row) => parentIdOf(row) === parentId);
}

/** `/api/sessions/{id}/children` → children (bare array or `{items}`). */
export function parseChildrenResponse(raw: unknown): SubagentChild[] {
  const source = Array.isArray(raw)
    ? raw
    : Array.isArray(rec(raw).items)
      ? (rec(raw).items as unknown[])
      : Array.isArray(rec(raw).children)
        ? (rec(raw).children as unknown[])
        : [];
  return source.map(parseSubagentChild).filter((child): child is SubagentChild => child !== null);
}

/**
 * Build the summary a service would send, from the child rows a client already
 * knows about (mock/demo fixtures and offline tests use this).
 */
export function summaryFromChildren(children: SubagentChild[]): SubagentSummary | null {
  if (children.length === 0) return null;
  return {
    total: children.length,
    running: children.filter((child) => child.status === 'running').length,
    descendants: children.length,
    children,
  };
}

/* -------------------------------------------------------------- inline list */

/** Inline rows: search hits first, then the rest, capped at five. */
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

/** `8120` → `8.1k`; `812` → `812`; `1200000` → `1.2m`. */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${trimZero(tokens / 1_000_000)}m`;
  if (tokens >= 1000) return `${trimZero(tokens / 1000)}k`;
  return String(Math.round(tokens));
}

function trimZero(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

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
 * readable `started_at` — the views then simply omit the duration.
 */
export function childElapsedMs(child: SubagentChild, now = Date.now()): number | null {
  if (!child.started_at) return null;
  const start = Date.parse(child.started_at);
  if (Number.isNaN(start)) return null;
  const end = child.finished_at ? Date.parse(child.finished_at) : now;
  const stopped = Number.isNaN(end) ? now : end;
  return Math.max(0, stopped - start);
}

/** CSS dot class shared with the timeline rows (`dot-running` / `dot-error`). */
export function statusDotClass(status: string): string {
  if (status === 'running') return 'dot-running';
  if (status === 'error') return 'dot-error';
  return 'dot-idle';
}

/* -------------------------------------------------------------- copy (zh/en) */

export interface SubagentCopy {
  badge(total: number): string;
  badgeAria(total: number, running: number): string;
  inlineListAria(parentTitle: string): string;
  viewAll(total: number): string;
  sheetTitle(parentTitle: string): string;
  sheetHint: string;
  loading: string;
  retry: string;
  retryHint: string;
  empty: string;
  close: string;
  back: string;
  readOnly: string;
  transcriptEmpty: string;
  transcriptFailed: string;
  parentLabel: string;
  meta(child: SubagentChild, now?: number): string;
  status(status: string): string;
  startedAt(child: SubagentChild): string;
}

const ZH: SubagentCopy = {
  badge: (total) => `↳ ${total} 个子代理`,
  badgeAria: (total, running) =>
    running > 0
      ? `${total} 个子代理，${running} 个运行中，展开或收起列表`
      : `${total} 个子代理，展开或收起列表`,
  inlineListAria: (parentTitle) => `「${parentTitle}」的子代理`,
  viewAll: (total) => `查看全部 ${total} 个…`,
  sheetTitle: (parentTitle) => `「${parentTitle}」的子代理`,
  sheetHint: '子代理只读：不能在这里启动、停止或继续对话。',
  loading: '正在读取子代理…',
  retry: '重试',
  retryHint: '读取子代理失败',
  empty: '这个会话没有子代理。',
  close: '关闭',
  back: '返回',
  readOnly: '只读',
  transcriptEmpty: '这个子代理还没有输出。',
  transcriptFailed: '读取这个子代理的记录失败。',
  parentLabel: '父会话',
  meta: (child, now) => {
    const pieces: string[] = [];
    const elapsed = childElapsedMs(child, now);
    if (elapsed !== null) pieces.push(formatSpan(elapsed));
    pieces.push(`${child.tool_calls} 次工具`);
    pieces.push(`${formatTokenCount(child.tokens)} tokens`);
    return pieces.join(' · ');
  },
  status: (status) => {
    if (status === 'running') return '运行中';
    if (status === 'queued' || status === 'pending') return '排队中';
    if (status === 'done' || status === 'completed') return '已完成';
    if (status === 'error' || status === 'failed') return '失败';
    return status;
  },
  startedAt: (child) => {
    const stamp = child.started_at ? Date.parse(child.started_at) : Number.NaN;
    if (Number.isNaN(stamp)) return '';
    const date = new Date(stamp);
    return `开始于 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  },
};

const EN: SubagentCopy = {
  badge: (total) => `↳ ${total} ${total === 1 ? 'subagent' : 'subagents'}`,
  badgeAria: (total, running) =>
    running > 0
      ? `${total} ${total === 1 ? 'subagent' : 'subagents'}, ${running} running — expand or collapse`
      : `${total} ${total === 1 ? 'subagent' : 'subagents'} — expand or collapse`,
  inlineListAria: (parentTitle) => `Subagents of “${parentTitle}”`,
  viewAll: (total) => `View all ${total}…`,
  sheetTitle: (parentTitle) => `Subagents of “${parentTitle}”`,
  sheetHint: 'Subagents are read-only: nothing here can start, stop or reply.',
  loading: 'Loading subagents…',
  retry: 'Retry',
  retryHint: 'Could not load the subagents',
  empty: 'This session has no subagents.',
  close: 'Close',
  back: 'Back',
  readOnly: 'Read-only',
  transcriptEmpty: 'This subagent has not produced any output.',
  transcriptFailed: 'Could not load this subagent’s transcript.',
  parentLabel: 'Parent',
  meta: (child, now) => {
    const pieces: string[] = [];
    const elapsed = childElapsedMs(child, now);
    if (elapsed !== null) pieces.push(formatSpan(elapsed));
    pieces.push(`${child.tool_calls} ${child.tool_calls === 1 ? 'tool call' : 'tool calls'}`);
    pieces.push(`${formatTokenCount(child.tokens)} tokens`);
    return pieces.join(' · ');
  },
  status: (status) => {
    if (status === 'running') return 'Running';
    if (status === 'queued' || status === 'pending') return 'Queued';
    if (status === 'done' || status === 'completed') return 'Done';
    if (status === 'error' || status === 'failed') return 'Failed';
    return status;
  },
  startedAt: (child) => {
    const stamp = child.started_at ? Date.parse(child.started_at) : Number.NaN;
    if (Number.isNaN(stamp)) return '';
    const date = new Date(stamp);
    return `started ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  },
};

/** Copy for the active language (`useLang()` in the views re-renders on flip). */
export function subagentCopy(): SubagentCopy {
  return getLang() === 'en' ? EN : ZH;
}

/* ------------------------------------------------------------------- search */

export interface SubagentSearchResult<T> {
  /** Root rows to render, child-matched parents first. */
  rows: T[];
  /** parent id → matching child ids (drives the auto-expand). */
  childMatches: Map<string, string[]>;
}

/**
 * Top-level search: a child never becomes a top-level row. When the query
 * matches a child's title, its parent is kept (even if the parent's own title
 * does not match), moved to the front, and the matching children are reported
 * so the caller can expand exactly them.
 */
export function searchSessionRows<
  T extends { id: string; title: string; cwd?: string | null },
>(input: {
  /** Root rows, newest first. */
  roots: T[];
  /** Every child row the client knows about (may be empty when the service filters). */
  children: { id: string; title?: string; parent_id?: unknown }[];
  query: string;
}): SubagentSearchResult<T> {
  const needle = input.query.trim().toLocaleLowerCase();
  if (!needle) return { rows: input.roots, childMatches: new Map() };

  const childMatches = new Map<string, string[]>();
  for (const child of input.children) {
    const parentId = parentIdOf(child);
    if (!parentId) continue;
    const title = (child.title ?? '').toLocaleLowerCase();
    if (!title.includes(needle)) continue;
    const hits = childMatches.get(parentId) ?? [];
    hits.push(child.id);
    childMatches.set(parentId, hits);
  }

  const matched: T[] = [];
  const rest: T[] = [];
  for (const row of filterSessions(input.roots, needle)) {
    (childMatches.has(row.id) ? matched : rest).push(row);
  }
  const shownIds = new Set([...matched, ...rest].map((row) => row.id));
  // A parent whose *child* matched but whose own title did not.
  for (const row of input.roots) {
    if (shownIds.has(row.id)) continue;
    if (childMatches.has(row.id)) {
      matched.push(row);
      shownIds.add(row.id);
    }
  }
  return { rows: [...matched, ...rest], childMatches };
}

/** Child rows the list needs for search (`title` + `parent_id` + `id`). */
export function childSearchRows<T extends { id: string; title: string }>(
  rows: T[],
): { id: string; title: string; parent_id: unknown }[] {
  return rows
    .filter((row) => isSubagentSession(row))
    .map((row) => ({ id: row.id, title: row.title, parent_id: parentIdOf(row) }));
}
