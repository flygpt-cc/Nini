import { CreativeError } from './errors';
import {
  CHAPTER_STATUSES,
  WORK_FORMS,
  type ChapterStatus,
  type MetaDoc,
  type WorkChapter,
  type WorkDoc,
  type WorkForm,
} from './types';

const CHAPTER_STATUS_SET = new Set<string>(CHAPTER_STATUSES);
const WORK_FORM_SET = new Set<string>(WORK_FORMS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(
  record: Record<string, unknown>,
  field: string,
  path: string,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): string {
  const value = record[field];
  if (value === undefined || value === null) {
    throw new CreativeError('missing_field', `${path}: missing required field "${field}"`, {
      path,
    });
  }
  if (typeof value !== 'string') {
    throw new CreativeError('invalid_field', `${path}: "${field}" must be a string`, { path });
  }
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) {
    throw new CreativeError('missing_field', `${path}: "${field}" must not be empty`, { path });
  }
  return value;
}

export function assertForm(value: unknown, path = 'work.json'): WorkForm {
  if (value === undefined || value === null) {
    throw new CreativeError('missing_field', `${path}: missing required field "form"`, { path });
  }
  if (typeof value !== 'string' || !WORK_FORM_SET.has(value)) {
    throw new CreativeError(
      'invalid_form',
      `${path}: "form" must be one of ${WORK_FORMS.join(', ')}`,
      { path, details: { value } },
    );
  }
  return value as WorkForm;
}

export function assertSlug(slug: unknown): string {
  if (typeof slug !== 'string') {
    throw new CreativeError('invalid_slug', 'slug must be a string');
  }
  const trimmed = slug.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 96 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed !== slug ||
    /[/\\\0]/.test(slug)
  ) {
    throw new CreativeError(
      'invalid_slug',
      'slug must be a non-empty single path segment (<= 96 chars, no slash, no "..")',
      { details: { slug } },
    );
  }
  return slug;
}

/** v1 contract: `cover` must be present, and the only legal value is `null`. */
export function assertCover(record: Record<string, unknown>, path: string): null {
  if (!Object.hasOwn(record, 'cover')) {
    throw new CreativeError('missing_field', `${path}: missing required field "cover" (v1: null)`, {
      path,
    });
  }
  if (record.cover !== null) {
    throw new CreativeError(
      'invalid_cover',
      `${path}: "cover" is reserved and must be null in v1`,
      { path, details: { value: record.cover } },
    );
  }
  return null;
}

export function assertRelativePath(value: unknown, path: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CreativeError('invalid_field', `${path}: "${field}" must be a non-empty string`, {
      path,
    });
  }
  const normalised = value.replace(/\\/g, '/');
  const segments = normalised.split('/');
  if (
    normalised.startsWith('/') ||
    /^[A-Za-z]:/.test(normalised) ||
    segments.some((segment) => segment === '..' || segment === '') ||
    normalised.includes('\0')
  ) {
    throw new CreativeError(
      'invalid_path',
      `${path}: "${field}" must stay inside the work directory (got "${value}")`,
      { path, details: { value } },
    );
  }
  return normalised;
}

function normaliseOutline(record: Record<string, unknown>, path: string): string[] {
  const value = record.outline;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new CreativeError('invalid_field', `${path}: "outline" must be an array of strings`, {
      path,
    });
  }
  return value.map((item, position) => {
    if (typeof item !== 'string') {
      throw new CreativeError('invalid_field', `${path}: "outline[${position}]" must be a string`, {
        path,
      });
    }
    return item;
  });
}

function normaliseChapter(value: unknown, position: number, path: string): WorkChapter {
  const label = `${path}: chapters[${position}]`;
  if (!isRecord(value)) {
    throw new CreativeError('invalid_field', `${label} must be an object`, { path });
  }
  const index = value.index;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 1) {
    throw new CreativeError('invalid_field', `${label}.index must be a positive integer`, { path });
  }
  if (value.file === undefined) {
    throw new CreativeError('missing_field', `${label}: missing required field "file"`, { path });
  }
  const file = assertRelativePath(value.file, path, `chapters[${position}].file`);
  if (value.status === undefined) {
    throw new CreativeError('missing_field', `${label}: missing required field "status"`, { path });
  }
  if (typeof value.status !== 'string' || !CHAPTER_STATUS_SET.has(value.status)) {
    throw new CreativeError(
      'invalid_chapter_status',
      `${label}.status must be one of ${CHAPTER_STATUSES.join(', ')}`,
      { path, details: { chapter: index, status: value.status } },
    );
  }
  return { index, file, status: value.status as ChapterStatus };
}

export function normalizeWork(input: unknown, path = 'work.json'): WorkDoc {
  if (!isRecord(input)) {
    throw new CreativeError(
      'missing_field',
      `${path}: expected a JSON object with title/form/outline/chapters`,
      { path },
    );
  }
  const title = requireString(input, 'title', path);
  const form = assertForm(input.form, path);
  const outline = normaliseOutline(input, path);

  if (input.chapters === undefined) {
    throw new CreativeError('missing_field', `${path}: missing required field "chapters"`, {
      path,
    });
  }
  if (!Array.isArray(input.chapters)) {
    throw new CreativeError('invalid_field', `${path}: "chapters" must be an array`, { path });
  }
  const chapters = input.chapters.map((chapter, position) =>
    normaliseChapter(chapter, position, path),
  );
  const seen = new Set<number>();
  for (const chapter of chapters) {
    if (seen.has(chapter.index)) {
      throw new CreativeError(
        'duplicate_chapter',
        `${path}: chapter index ${chapter.index} appears more than once`,
        { path, details: { chapter: chapter.index } },
      );
    }
    seen.add(chapter.index);
  }
  chapters.sort((a, b) => a.index - b.index);

  return { title, form, outline, chapters };
}

export function parseWorkJson(text: string, path = 'work.json'): WorkDoc {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CreativeError('invalid_json', `${path}: invalid JSON (${message})`, { path });
  }
  return normalizeWork(parsed, path);
}

function nonNegativeInteger(value: unknown, path: string, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new CreativeError('invalid_field', `${path}: "${field}" must be a non-negative number`, {
      path,
    });
  }
  return value;
}

function isoTimestamp(value: unknown, path: string, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new CreativeError('invalid_field', `${path}: "${field}" must be an ISO timestamp`, {
      path,
    });
  }
  return value;
}

export function normalizeMeta(input: unknown, path = 'meta.json'): MetaDoc {
  if (!isRecord(input)) {
    throw new CreativeError('missing_field', `${path}: expected a JSON object`, { path });
  }
  const slug = requireString(input, 'slug', path);
  assertSlug(slug);
  const title = requireString(input, 'title', path);
  const form = assertForm(input.form, path);
  const cover = assertCover(input, path);

  const created_at = isoTimestamp(input.created_at, path, 'created_at');
  const updated_at = isoTimestamp(input.updated_at, path, 'updated_at');

  if (!isRecord(input.tokens)) {
    throw new CreativeError('missing_field', `${path}: missing required field "tokens"`, { path });
  }
  const inputTokens = nonNegativeInteger(input.tokens.input, path, 'tokens.input');
  const outputTokens = nonNegativeInteger(input.tokens.output, path, 'tokens.output');
  const reasoningTokens = nonNegativeInteger(input.tokens.reasoning, path, 'tokens.reasoning');
  const total = inputTokens + outputTokens + reasoningTokens;

  const chapters_done = nonNegativeInteger(input.chapters_done, path, 'chapters_done');
  if (!Number.isInteger(chapters_done)) {
    throw new CreativeError('invalid_field', `${path}: "chapters_done" must be an integer`, {
      path,
    });
  }

  if (!isRecord(input.budget)) {
    throw new CreativeError('missing_field', `${path}: missing required field "budget"`, { path });
  }
  const budgetTokens = input.budget.tokens;
  if (typeof budgetTokens !== 'number' || !Number.isFinite(budgetTokens) || budgetTokens <= 0) {
    throw new CreativeError('invalid_field', `${path}: "budget.tokens" must be a positive number`, {
      path,
    });
  }

  let cancelled_at: string | null = null;
  if (input.cancelled_at !== undefined && input.cancelled_at !== null) {
    cancelled_at = isoTimestamp(input.cancelled_at, path, 'cancelled_at');
  }

  return {
    slug,
    title,
    form,
    cover,
    created_at,
    updated_at,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      reasoning: reasoningTokens,
      total,
    },
    chapters_done,
    budget: { tokens: budgetTokens },
    cancelled_at,
  };
}

export function parseMetaJson(text: string, path = 'meta.json'): MetaDoc {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CreativeError('invalid_json', `${path}: invalid JSON (${message})`, { path });
  }
  return normalizeMeta(parsed, path);
}
