import { buildContractMarkdown } from './contract';
import { CreativeError } from './errors';
import { assertBudget } from './estimate';
import {
  assertForm,
  assertRelativePath,
  assertSlug,
  normalizeMeta,
  normalizeWork,
} from './validate';
import {
  type Budget,
  type CreateWorkOptions,
  type CreatedWork,
  type MetaDoc,
  type TokenUsage,
  type WorkChapter,
  type WorkDoc,
} from './types';

export const WORK_ROOT = 'nini-works';
export const WORK_FILE = 'work.json';
export const META_FILE = 'meta.json';
export const CONTRACT_FILE = 'CONTRACT.md';
export const DEFAULT_BUDGET_TOKENS = 400_000;

export function workDirPath(workspace: string, slug: string): string {
  assertSlug(slug);
  if (typeof workspace !== 'string' || workspace.trim().length === 0) {
    throw new CreativeError('invalid_field', 'workspace must be a non-empty path');
  }
  return `${workspace.replace(/\/+$/, '')}/${WORK_ROOT}/${slug}`;
}

export function chapterFilePath(index: number): string {
  if (!Number.isInteger(index) || index < 1) {
    throw new CreativeError('invalid_field', 'chapter index must be a positive integer');
  }
  return `chapters/ch-${String(index).padStart(2, '0')}.md`;
}

export function emptyTokens(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, total: 0 };
}

export function serializeWork(work: WorkDoc): string {
  return `${JSON.stringify(work, null, 2)}\n`;
}

export function serializeMeta(meta: MetaDoc): string {
  return `${JSON.stringify(meta, null, 2)}\n`;
}

/** Create the three contract files for a new work. Nothing else is written. */
export async function createWork(options: CreateWorkOptions): Promise<CreatedWork> {
  const { transport, now } = options;
  const slug = assertSlug(options.slug);
  const form = assertForm(options.form, 'createWork');
  if (typeof options.title !== 'string' || options.title.trim().length === 0) {
    throw new CreativeError('missing_field', 'createWork: title must be a non-empty string');
  }
  if (options.cover !== undefined && options.cover !== null) {
    throw new CreativeError(
      'invalid_cover',
      'createWork: cover is reserved and must be null in v1',
    );
  }
  if (options.budget !== undefined) assertBudget(options.budget.tokens);

  const outline = options.outline ?? [];
  if (!Array.isArray(outline) || outline.some((beat) => typeof beat !== 'string')) {
    throw new CreativeError('invalid_field', 'createWork: outline must be an array of strings');
  }

  const chapters = buildChapters(options, outline);
  const work = normalizeWork({ title: options.title, form, outline, chapters }, WORK_FILE);

  const timestamp = now().toISOString();
  const meta: MetaDoc = {
    slug,
    title: work.title,
    form: work.form,
    cover: null,
    created_at: timestamp,
    updated_at: timestamp,
    tokens: emptyTokens(),
    chapters_done: 0,
    budget: options.budget ?? { tokens: DEFAULT_BUDGET_TOKENS },
    cancelled_at: null,
    chapter_end_marker: true,
  };
  normalizeMeta(meta, META_FILE);

  const dir = workDirPath(options.workspace, slug);
  await transport.writeText({ path: WORK_FILE, text: serializeWork(work) });
  await transport.writeText({ path: META_FILE, text: serializeMeta(meta) });
  await transport.writeText({
    path: CONTRACT_FILE,
    text: buildContractMarkdown({ title: work.title, slug, form: work.form, outline }),
  });

  return { dir, work, meta };
}

function buildChapters(options: CreateWorkOptions, outline: string[]): WorkChapter[] {
  if (options.chapters === undefined) {
    return outline.map((_, position) => ({
      index: position + 1,
      file: chapterFilePath(position + 1),
      status: 'planned',
    }));
  }
  if (!Array.isArray(options.chapters)) {
    throw new CreativeError('invalid_field', 'createWork: chapters must be an array');
  }
  return options.chapters.map((chapter, position) => {
    if (
      typeof chapter?.index !== 'number' ||
      !Number.isInteger(chapter.index) ||
      chapter.index < 1
    ) {
      throw new CreativeError(
        'invalid_field',
        `createWork: chapters[${position}].index must be a positive integer`,
      );
    }
    const file =
      chapter.file === undefined
        ? chapterFilePath(chapter.index)
        : assertRelativePath(chapter.file, 'createWork', `chapters[${position}].file`);
    return { index: chapter.index, file, status: 'planned' };
  });
}

export function parseBudget(value: unknown): Budget {
  if (typeof value === 'number') return { tokens: assertBudget(value) };
  if (typeof value === 'object' && value !== null) {
    const tokens = (value as { tokens?: unknown }).tokens;
    return { tokens: assertBudget(tokens) };
  }
  throw new CreativeError('invalid_field', 'budget must be { tokens: number }');
}
