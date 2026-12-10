/**
 * Session timeline grouping (`docs/PROJECTS.md` → “Session lists and the
 * timeline”).
 *
 * The list is one history ordered newest-first; the *local calendar day* of
 * `updated_at` decides the group header (`今天` / `昨天` / `YYYY-MM-DD`). Empty
 * days are omitted because groups are built from the rows, never from a day
 * range. A row carrying `pinned` (N114, optional today) is lifted into a
 * `置顶` group above `今天`; a service that never sends the field is unaffected.
 *
 * Pure + dependency-free apart from the copy table, so the node test can import
 * it directly (`scripts/session-groups.test.mjs`).
 */

import { t } from './i18n';
import { comparePinned } from './sessionPin';

/** The minimum a row needs to be placed on the timeline. */
export interface TimelineRow {
  updated_at: string;
  /** Legacy pre-§32 flag (`pinned: true`) — still honoured when `pinned_at` is absent. */
  pinned?: unknown;
  /** Contract §32: the pin instant; a non-empty string means pinned. */
  pinned_at?: string | null;
}

export interface SessionGroup<T> {
  /** `pinned`, a local `YYYY-MM-DD`, or `unknown` for an unparsable timestamp. */
  key: string;
  /** Copy shown in the sticky header (`今天` / `昨天` / `YYYY-MM-DD`). */
  label: string;
  items: T[];
}

const UNKNOWN_KEY = 'unknown';

/** Local-time `YYYY-MM-DD` (never UTC: the user thinks in their own calendar). */
export function localDayKey(value: string | number | Date): string | null {
  const date = value instanceof Date ? value : new Date(value);
  const timestamp = date.getTime();
  if (Number.isNaN(timestamp)) return null;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** `今天` / `昨天` / the key itself. */
export function dayLabel(key: string, now: Date = new Date()): string {
  if (key === UNKNOWN_KEY) return '—';
  const today = localDayKey(now);
  const yesterday = localDayKey(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
  );
  if (key === today) return t('session.group.today');
  if (key === yesterday) return t('session.group.yesterday');
  return key;
}

/** `pinned_at` (contract §32), or a legacy truthy `pinned`, lifts the row. */
export function isPinnedSession(row: {
  pinned?: unknown;
  pinned_at?: string | null;
  updated_at?: string;
}): boolean {
  // `pinned_at` is authoritative whenever the row carries it (even `null`).
  if (row.pinned_at !== undefined) {
    return typeof row.pinned_at === 'string' && row.pinned_at.length > 0;
  }
  const value = row.pinned;
  return value === true || (typeof value === 'string' && value.trim().length > 0);
}

/**
 * Group an already newest-first list. Order inside a group and the order of the
 * groups both follow the input, so the caller's sort is the single source of
 * truth. Unparsable timestamps are kept (last group) rather than dropped.
 */
export function groupSessions<T extends TimelineRow>(
  items: T[],
  options: { now?: Date } = {},
): SessionGroup<T>[] {
  const now = options.now ?? new Date();
  const groups: SessionGroup<T>[] = [];
  const byKey = new Map<string, SessionGroup<T>>();
  const pinned: T[] = [];
  const unknown: T[] = [];

  for (const item of items) {
    if (isPinnedSession(item)) {
      pinned.push(item);
      continue;
    }
    const key = localDayKey(item.updated_at);
    if (!key) {
      unknown.push(item);
      continue;
    }
    let group = byKey.get(key);
    if (!group) {
      group = { key, label: dayLabel(key, now), items: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }

  const result: SessionGroup<T>[] = [];
  if (pinned.length > 0) {
    result.push({ key: 'pinned', label: t('session.group.pinned'), items: pinned });
  }
  result.push(...groups);
  if (unknown.length > 0) {
    result.push({ key: UNKNOWN_KEY, label: dayLabel(UNKNOWN_KEY, now), items: unknown });
  }
  return result;
}

/**
 * The full list model the drawer renders: **one** `置顶` group above `今天`,
 * then the usual day groups.
 *
 * The pin block comes from the service's `pinned[]` (it is *not* part of the
 * paged `items`), so a pinned session shows up even when its row was never
 * loaded. Three de-duplication rules keep a row from rendering twice:
 *
 *   1. an id that is in `pinned[]` is dropped from `items` (a pre-§32 service,
 *      or a cached page, may hand us both);
 *   2. a pinned *overflow* row (>50 pins: still in `items` with `pinned_at`
 *      set, per §32) joins the pin group instead of the timeline;
 *   3. duplicates inside `pinned[]` itself collapse by id.
 *
 * Order is always `pinned_at DESC` inside the pin group; the timeline keeps the
 * caller's newest-first order.
 */
export function groupSessionList<T extends TimelineRow & { id: string }>(input: {
  /** The service's `pinned[]` block, in service order. */
  pinned: T[];
  /** Newest-first loaded rows (`items`). */
  items: T[];
  now?: Date;
}): SessionGroup<T>[] {
  const blockById = new Map<string, T>();
  for (const row of input.pinned) blockById.set(row.id, row);

  const timeline: T[] = [];
  const overflow: T[] = [];
  for (const item of input.items) {
    if (blockById.has(item.id)) continue; // rule 1
    if (isPinnedSession(item)) overflow.push(item); // rule 2
    else timeline.push(item);
  }

  const groups = groupSessions(timeline, input.now ? { now: input.now } : {});
  // Block membership is authoritative: a row the service put in `pinned[]`
  // renders even if its `pinned_at` is missing (an older daemon's snapshot used
  // to answer null, which used to drop the row from both the block and the
  // timeline — 用户反馈：切换会话后顶部会话忽然看不见).
  const pinnedRows = [...blockById.values(), ...overflow].sort(comparePinned);
  if (pinnedRows.length > 0) {
    groups.unshift({ key: 'pinned', label: t('session.group.pinned'), items: pinnedRows });
  }
  return groups;
}

/**
 * Case-insensitive match on the **loaded** titles only (no request). Project
 * names are included so `nini` finds the rows whose badge says `nini`.
 */
export function filterSessions<T extends { title: string; cwd?: string | null }>(
  items: T[],
  query: string,
): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return items;
  return items.filter((item) => {
    if (item.title.toLocaleLowerCase().includes(needle)) return true;
    const project = projectNameOf(item.cwd);
    return Boolean(project && project.toLocaleLowerCase().includes(needle));
  });
}

/** `basename` of the row's working directory; `null` when it carries none. */
export function projectNameOf(cwd?: string | null): string | null {
  if (!cwd) return null;
  const trimmed = cwd.replace(/[/\\]+$/, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] || null;
}
