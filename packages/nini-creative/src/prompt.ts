import { CreativeError } from './errors';
import type { WorkChapter, WorkDoc } from './types';

export const CHAPTER_MARKER_PREFIX = '[[nini:chapter:';

/**
 * The last line of a **finished** chapter file (T882).
 *
 * The prompt asks the agent to write it only after the whole chapter is done;
 * a crash mid-write therefore leaves a non-empty file without this marker,
 * which `chapterContentState` reports as `partial` instead of `complete`.
 */
export const CHAPTER_END_MARKER = '<!-- nini:chapter:end -->';

/**
 * The machine-readable marker a chapter prompt carries. Exactly one marker per
 * prompt is what makes "one chapter per turn" checkable instead of hopeful.
 */
export function chapterMarker(index: number): string {
  return `${CHAPTER_MARKER_PREFIX}${index}]]`;
}

const CHAPTER_MARKER_PATTERN = /\[\[nini:chapter:(\d+)\]\]/g;

export function chapterMarkers(text: string): number[] {
  return [...text.matchAll(CHAPTER_MARKER_PATTERN)].map((match) => Number(match[1]));
}

/** One turn, one chapter: the prompt names a single chapter and one target file. */
export function buildChapterPrompt(work: WorkDoc, chapter: WorkChapter): string {
  const outline = work.outline
    .map((beat, position) => `- 节拍 ${position + 1}：${beat}`)
    .join('\n');
  return [
    `# 第 ${chapter.index} 章（本回合只写这一章）`,
    '',
    `作品：《${work.title}》 · 形态：${work.form} · 总章数：${work.chapters.length}`,
    '',
    ...(outline ? ['## 大纲节拍', outline, ''] : []),
    '## 本回合交付',
    `- 只写第 ${chapter.index} 章，写入 \`${chapter.file}\`。`,
    '- 写完这一章立刻停止；不要开始下一章，也不要在聊天里贴全文。',
    `- 完成后把 work.json 中第 ${chapter.index} 章的 status 改为 "done"。`,
    `- 整章写完后，在文件最后一行写 \`${CHAPTER_END_MARKER}\`（只有整章完成才写这一行）。`,
    '',
    chapterMarker(chapter.index),
  ].join('\n');
}

/**
 * One outline turn, no chapter marker: an empty plan is the only case where a
 * turn is allowed to talk about the whole book.
 */
export function buildOutlinePrompt(work: WorkDoc): string {
  return [
    '# 大纲（本回合只做大纲）',
    '',
    `作品：《${work.title}》 · 形态：${work.form}`,
    '',
    '## 本回合交付',
    '- 只产出大纲，不写任何正文。',
    '- 在 work.json 中写入 outline（每个节拍一条）与 chapters（每条一个 { index, file, status: "planned" }）。',
    '- 章节按顺序编号，一章一个文件；写完大纲立刻停止。',
    '',
    '## 纪律',
    '- 读完 CONTRACT.md 再动手；不要在本回合开始写第一章。',
  ].join('\n');
}

/**
 * Hard guard immediately before `transport.prompt`: the text must carry the
 * current chapter's marker **and only that marker**. A prompt that mentions a
 * second chapter never reaches the transport.
 */
export function assertSingleChapterPrompt(text: string, chapter: WorkChapter): void {
  const markers = chapterMarkers(text);
  if (markers.length !== 1 || markers[0] !== chapter.index) {
    throw new CreativeError(
      'prompt_multi_chapter',
      `chapter prompt must carry exactly one marker for chapter ${chapter.index} (got [${markers.join(', ')}])`,
      { chapter: chapter.index, markers },
    );
  }
}
