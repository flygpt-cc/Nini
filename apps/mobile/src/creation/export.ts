/**
 * 导出 = 交付 (§2.3): there is no server to publish to, so "publishing" is
 * "produce files the user can carry away".
 *
 * Two shapes:
 *
 *   - **`bundle`** — the whole work directory is downloaded from `files.raw` and
 *     shared as one zip (T821; `seal.ts` / `seal-run.ts` / `seal-native.ts`);
 *   - **`copy`** — T774's degradation: the manuscript goes to the clipboard and
 *     every file of the work directory is listed so it can be picked up file by
 *     file. This is what an old binary (no `expo-sharing`), an old daemon (no
 *     `files.raw`), relay mode, or a device without a share sheet gets.
 *
 * Which one this work gets is decided by `seal.exportGate` from those four facts —
 * never guessed here, and never assumed to be the good path.
 *
 * Compliance lives in the text itself (§8.1): the bundle always opens with the
 * AI label and `ai_generated: true`, because that label has to survive the
 * export — there is no server-side tagging to fall back on.
 *
 * Copy rule: nothing here ever says 「已发布 / 已上架 / published」. Nini has no
 * distribution channel; a word that implies one would be a lie the user repeats
 * to a client.
 */
import { WORK_ROOT } from '@nini/creative';

/** Mandatory AI label — the first line of every exported manuscript (§8.1). */
export const AI_LABEL =
  '> 本作品由 AI 辅助生成（Nini）；交付前请由你审校，并在 `human_edits` 里记下你改了什么。';

export interface ExportChapter {
  index: number;
  /** Work-relative path, e.g. `chapters/ch-01.md`. */
  file: string;
  text: string;
}

export interface ExportBundle {
  /** Suggested file name for a future share sheet. */
  fileName: string;
  markdown: string;
  /** Every file of the work directory, work-relative paths expanded. */
  files: string[];
  chars: number;
}

export type ExportMode = 'share' | 'copy';

export interface ExportAction {
  mode: ExportMode;
  labelKey: string;
  noteKey: string;
}

/**
 * The label / note for an export shape.
 *
 * Kept as a function of the *answer* rather than of the platform, so the screen
 * renders whatever `exportGate` decided and never branches on `Platform.OS`.
 */
export function exportAction(input: { sharing: boolean }): ExportAction {
  if (input.sharing) {
    return {
      mode: 'share',
      labelKey: 'creation.export.share',
      noteKey: 'creation.export.shareNote',
    };
  }
  return {
    mode: 'copy',
    labelKey: 'creation.export.copyAll',
    noteKey: 'creation.export.copyNote',
  };
}

/**
 * Frontmatter + AI label + every chapter, in reading order.
 *
 * `extraFiles` are the work directory's own files (`work.json`, `meta.json`,
 * `CONTRACT.md`, `assets/…`); they are listed but not inlined — the clipboard
 * carries the manuscript, the list carries everything else.
 */
export function buildExportBundle(input: {
  title: string;
  form: string;
  slug: string;
  updatedAt: string;
  chapters: readonly ExportChapter[];
  extraFiles?: readonly string[];
}): ExportBundle {
  const chapters = [...input.chapters].sort((a, b) => a.index - b.index);
  const front = [
    '---',
    'ai_generated: true',
    `title: ${input.title}`,
    `form: ${input.form}`,
    `slug: ${input.slug}`,
    `updated_at: ${input.updatedAt}`,
    '---',
    '',
    AI_LABEL,
    '',
    `# ${input.title}`,
    '',
  ];
  const body: string[] = [];
  for (const chapter of chapters) {
    body.push(`## 第 ${chapter.index} 章`, '', chapter.text.trim(), '');
  }
  const markdown = [...front, ...body].join('\n');

  const files = [
    ...chapters.map((chapter) => `${WORK_ROOT}/${input.slug}/${chapter.file}`),
    ...(input.extraFiles ?? []).map(
      (file) => `${WORK_ROOT}/${input.slug}/${file.replace(/^\/+/, '')}`,
    ),
  ];
  return {
    fileName: `${input.title}.md`,
    markdown,
    files: [...new Set(files)],
    chars: markdown.length,
  };
}

/** Paths relative to the work directory, from `GET /api/files/tree` rows. */
export function workRelativeFiles(
  entries: readonly { path: string; type: 'file' | 'dir' }[],
  slug: string,
): string[] {
  const prefix = `${WORK_ROOT}/${slug}/`;
  return entries
    .filter((entry) => entry.type === 'file' && entry.path.startsWith(prefix))
    .map((entry) => entry.path.slice(prefix.length))
    .sort();
}
