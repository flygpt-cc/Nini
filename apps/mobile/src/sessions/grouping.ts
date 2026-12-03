/**
 * Session timeline grouping (docs/PROJECTS.md → "Session lists and the timeline").
 *
 * One history, grouped by the *local* calendar day of `updated_at`:
 *
 *   置顶            (pinned, newest pin first)
 *   今天
 *   昨天
 *   2026-12-01
 *   —
 *
 * Pure functions with no imports on purpose: the phone list, the iPad sidebar
 * and `scripts/session-groups.test.mjs` all share this file, and node's type
 * stripping can load it without a build step.
 */

/** The fields grouping needs; the SDK `Session` is structurally compatible. */
export interface SessionLike {
  id: string;
  title?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  pinned_at?: string | null;
  [key: string]: unknown;
}

export type SessionSectionKind = 'pinned' | 'today' | 'yesterday' | 'date' | 'unknown';

export interface SessionSection<T extends SessionLike = SessionLike> {
  /** Stable `SectionList` key: `pinned`, `day:2026-12-03`, `unknown`. */
  key: string;
  kind: SessionSectionKind;
  /** Local `YYYY-MM-DD` for `kind === 'date'`; `null` for the other kinds. */
  date: string | null;
  data: T[];
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local calendar day (`YYYY-MM-DD`) — never UTC: a 23:30 row is *that* day. */
export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Sort key: `updated_at`, then `created_at`; a bad timestamp sorts last. */
export function sessionTimestamp(session: SessionLike): number {
  const value = Date.parse(session.updated_at || session.created_at || '');
  return Number.isNaN(value) ? 0 : value;
}

/** `'today'` / `'yesterday'` / the `YYYY-MM-DD` of an ISO stamp, or `null`. */
export function dayKind(
  iso: string | null | undefined,
  now: Date = new Date(),
): { kind: Exclude<SessionSectionKind, 'pinned'>; day: string | null } {
  const parsed = Date.parse(iso || '');
  if (Number.isNaN(parsed)) return { kind: 'unknown', day: null };
  const date = new Date(parsed);
  const day = localDayKey(date);
  if (day === localDayKey(now)) return { kind: 'today', day };
  // Date arithmetic (not `-86400000`) so DST days still land on the 23rd hour.
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (day === localDayKey(yesterday)) return { kind: 'yesterday', day };
  return { kind: 'date', day };
}

function pinTimestamp(session: SessionLike): number {
  const value = Date.parse(session.pinned_at || '');
  return Number.isNaN(value) ? 0 : value;
}

function newestFirst(a: SessionLike, b: SessionLike): number {
  const delta = sessionTimestamp(b) - sessionTimestamp(a);
  if (delta !== 0) return delta;
  // Keyset order is `updated_at DESC, id DESC`; mirror it for stable groups.
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function dedupe<T extends SessionLike>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/**
 * Build the sticky sections.
 *
 * - `pinned` comes first, even when the newest unpinned row is from today.
 * - Pinned rows never repeat in a day group (one session = one row).
 * - Empty days are omitted by construction; rows with an unparseable stamp end
 *   up in the trailing `unknown` section instead of disappearing.
 */
export function groupSessionsByDay<T extends SessionLike>(
  sessions: T[],
  pinned: T[] = [],
  now: Date = new Date(),
): SessionSection<T>[] {
  const sorted = dedupe(sessions).sort(newestFirst);
  const pinnedRows = dedupe(pinned).sort((a, b) => {
    const pinDelta = pinTimestamp(b) - pinTimestamp(a);
    return pinDelta !== 0 ? pinDelta : newestFirst(a, b);
  });
  const pinnedIds = new Set(pinnedRows.map((row) => row.id));

  const sections: SessionSection<T>[] = [];
  if (pinnedRows.length > 0) {
    sections.push({ key: 'pinned', kind: 'pinned', date: null, data: pinnedRows });
  }

  const byDay = new Map<string, SessionSection<T>>();
  for (const session of sorted) {
    if (pinnedIds.has(session.id)) continue;
    const { kind, day } = dayKind(session.updated_at || session.created_at, now);
    const key = day ? `day:${day}` : 'unknown';
    let section = byDay.get(key);
    if (!section) {
      section = { key, kind, date: kind === 'date' ? day : null, data: [] };
      byDay.set(key, section);
    }
    section.data.push(session);
  }
  // `sorted` is newest first, so insertion order of `byDay` is already the
  // display order; `unknown` (timestamp 0) naturally lands last.
  for (const section of byDay.values()) sections.push(section);
  return sections;
}

/** Local title filter (case-insensitive); the id is a fallback for untitled rows. */
export function filterSessionsByTitle<T extends SessionLike>(sessions: T[], query: string): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return sessions;
  return sessions.filter((session) =>
    `${session.title ?? ''} ${session.id}`.toLowerCase().includes(needle),
  );
}
