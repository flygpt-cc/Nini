/**
 * What a work *is* on the phone: a directory that the daemon owns, projected
 * into the few fields a row / header / tree needs.
 *
 * The runtime (`@nini/creative`) owns the format; this module only reads it.
 * `work.json` is agent-written and `meta.json` client-written (§9.4), so a row
 * is either both-or-nothing: an unreadable file yields `null` instead of a
 * half-record that would show 「0 章」 for a book that has twelve.
 *
 * Pure module: no clock (the caller passes `now`), no request, no React.
 */
import {
  META_FILE,
  WORK_FILE,
  WORK_ROOT,
  assertSlug,
  chapterFilePath,
  normalizeWork,
  parseMetaJson,
  workDirPath,
  type MetaDoc,
  type WorkDoc,
  type WorkForm,
} from '@nini/creative';

/** A chapter row, as `work.json` declares it. */
export interface ChapterRow {
  index: number;
  file: string;
  status: 'planned' | 'writing' | 'done' | 'failed';
}

/** The minimum a screen needs to open a work (recents carry exactly this). */
export interface WorkHandle {
  slug: string;
  workspace: string;
  title: string;
  form: WorkForm;
}

/** One row in 「最近作品」 / one opened work. */
export interface WorkRecord {
  slug: string;
  title: string;
  form: WorkForm;
  workspace: string;
  /** Absolute directory on the daemon: `<workspace>/nini-works/<slug>`. */
  dir: string;
  units: number;
  chaptersDone: number;
  /** Real input+output+reasoning tokens the run reported; 0 until measured. */
  tokens: number;
  budgetTokens: number;
  createdAt: string;
  updatedAt: string;
  cancelledAt: string | null;
  chapters: ChapterRow[];
}

/** A row of `GET /api/files/tree` (paths are relative to the service root). */
export interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

const FALLBACK_SLUG = 'work';
const MAX_SLUG_LENGTH = 96;
const MAX_SLUG_BASE = 60;

/**
 * One safe path segment from a title + a clock suffix.
 *
 * The suffix is not decoration: writing `work.json` into an existing slug would
 * silently overwrite someone else's book, and listing the parent directory to
 * check first would cost a request *before* the user confirmed anything.
 */
export function slugFor(title: string, at: Date): string {
  const base = String(title ?? '')
    .replace(/[\s/\\\0]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+/, '')
    .replace(/[.-]+$/, '')
    .slice(0, MAX_SLUG_BASE);
  const stamp = Math.abs(Math.trunc(at.getTime())).toString(36).slice(-4);
  const slug = `${base || FALLBACK_SLUG}-${stamp}`.slice(0, MAX_SLUG_LENGTH);
  return assertSlug(slug);
}

/** `nini-works/<slug>/<relative>` — the path every files/* call uses. */
export function relativeWorkPath(slug: string, relative: string): string {
  const clean = relative.replace(/^\/+/, '');
  return `${WORK_ROOT}/${slug}/${clean}`;
}

export function parseWorkRecord(input: {
  slug: string;
  workspace: string;
  workText: string;
  metaText: string;
}): WorkRecord | null {
  let work: WorkDoc;
  let meta: MetaDoc;
  try {
    work = normalizeWork(JSON.parse(input.workText), WORK_FILE);
    meta = parseMetaJson(input.metaText, META_FILE);
  } catch {
    return null;
  }
  try {
    assertSlug(input.slug);
  } catch {
    return null;
  }
  const chapters: ChapterRow[] = work.chapters.map((chapter) => ({
    index: chapter.index,
    file: chapter.file,
    status: chapter.status,
  }));
  return {
    slug: input.slug,
    title: meta.title || work.title,
    form: work.form,
    workspace: input.workspace,
    dir: workDirPath(input.workspace, input.slug),
    units: chapters.length,
    chaptersDone: chapters.filter((chapter) => chapter.status === 'done').length,
    tokens: meta.tokens.total,
    budgetTokens: meta.budget.tokens,
    createdAt: meta.created_at,
    updatedAt: meta.updated_at,
    cancelledAt: meta.cancelled_at,
    chapters,
  };
}

/** The chapter files of a work, in reading order. */
export function chapterRows(entries: readonly TreeEntry[]): TreeEntry[] {
  return entries
    .filter((entry) => entry.type === 'file' && /(^|\/)ch-\d+\.md$/.test(entry.path || entry.name))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The work directory's own files (work.json / meta.json / CONTRACT.md …). */
export function rootRows(entries: readonly TreeEntry[]): TreeEntry[] {
  return entries.filter((entry) => entry.type === 'file' && !entry.path.includes('/chapters/'));
}

/** The chapter a 「继续」 presses: the first one without content on disk. */
export function nextChapterIndex(record: WorkRecord): number | null {
  const pending = record.chapters.find((chapter) => chapter.status !== 'done');
  return pending ? pending.index : null;
}

/** A trimmed, length-capped preview of one chapter (`files.content` is UTF-8). */
export function previewText(text: string, limit = 20_000): string {
  const trimmed = String(text ?? '').trim();
  if (limit > 0 && trimmed.length > limit) return trimmed.slice(0, limit);
  return trimmed;
}

/** `chapters/ch-01.md` → `ch-01`. */
export function chapterLabel(file: string): string {
  const name = file.split('/').pop() ?? file;
  return name.replace(/\.md$/i, '');
}

/** The canonical chapter path for an index — the same one the runtime uses. */
export function chapterFileOf(index: number): string {
  return chapterFilePath(index);
}
