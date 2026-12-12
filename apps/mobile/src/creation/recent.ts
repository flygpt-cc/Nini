/**
 * 「最近作品」 — a device-local shortcut list, not a second source of truth.
 *
 * The work directory on the daemon is the truth (§9.1). This index only answers
 * "which works did *this phone* touch, most recent first", so the home screen can
 * paint instantly and **send no request** on the first frame
 * (§13.1: 首帧不发请求). Opening a work re-reads `work.json` / `meta.json`; the
 * row here is repaired from that read.
 *
 * Storage is injected (`KeyValueStorage`) so the node test drives a plain map
 * and the app passes `AsyncStorage` — the same seam the favourites cache and the
 * entertainment archive use.
 */
import type { WorkForm } from '@nini/creative';

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** One row of the shortcut list — the fields a home card paints. */
export interface RecentWork {
  slug: string;
  workspace: string;
  title: string;
  form: WorkForm;
  units: number;
  chaptersDone: number;
  tokens: number;
  updatedAt: string;
}

export const RECENT_KEY = 'nini.creation.recent.1';
/** The list is a shortcut, not an archive: ten rows is plenty. */
export const RECENT_LIMIT = 10;

const FORMS = new Set<WorkForm>(['novel', 'storyboard', 'podcast-script', 'template-pack']);

export interface RecentStore {
  read(): Promise<RecentWork[]>;
  /** Insert or replace by slug, newest first, capped. */
  remember(work: RecentWork): Promise<RecentWork[]>;
  forget(slug: string): Promise<RecentWork[]>;
}

function parseRows(raw: string | null): RecentWork[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const rows: RecentWork[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.slug !== 'string' || !row.slug) continue;
    if (typeof row.workspace !== 'string' || !row.workspace) continue;
    if (typeof row.title !== 'string' || !row.title) continue;
    const form =
      typeof row.form === 'string' && FORMS.has(row.form as WorkForm)
        ? (row.form as WorkForm)
        : 'novel';
    rows.push({
      slug: row.slug,
      workspace: row.workspace,
      title: row.title,
      form,
      units: int(row.units),
      chaptersDone: int(row.chaptersDone),
      tokens: int(row.tokens),
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : '',
    });
  }
  return rows.slice(0, RECENT_LIMIT);
}

function int(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function createRecentStore(
  storage: KeyValueStorage,
  now: () => string = () => new Date().toISOString(),
): RecentStore {
  const read = async (): Promise<RecentWork[]> => {
    try {
      return parseRows(await storage.getItem(RECENT_KEY));
    } catch {
      return [];
    }
  };

  const write = async (rows: RecentWork[]): Promise<RecentWork[]> => {
    try {
      await storage.setItem(RECENT_KEY, JSON.stringify(rows.slice(0, RECENT_LIMIT)));
    } catch {
      // A failed shortcut write must never take a screen down: the directory on
      // the daemon is still the source of truth.
    }
    return rows.slice(0, RECENT_LIMIT);
  };

  return {
    read,
    async remember(work) {
      const rows = await read();
      const rest = rows.filter((row) => row.slug !== work.slug);
      const stamped = { ...work, updatedAt: work.updatedAt || now() };
      return write([stamped, ...rest]);
    },
    async forget(slug) {
      const rows = await read();
      return write(rows.filter((row) => row.slug !== slug));
    },
  };
}
