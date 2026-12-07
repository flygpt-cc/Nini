/**
 * Reasoning block geometry (design §6.3).
 *
 * 用户反馈（2026-12-07）：「回合内每一步的推理内容不断闪现，应该是设置最大视觉高度
 * 保证内容不会上下闪动，可以省略文本。」
 *
 * A streaming reasoning part grows line by line. If the block tracks that growth
 * the whole transcript jitters, so the visible block is capped at
 * {@link REASONING_MAX_LINES} lines while the turn is streaming; the rest is
 * clipped (with a fade) until the user expands it.
 *
 * The folded label follows the same rule: **no count while streaming** (a number
 * that changes every delta is itself flicker), the line count only once the
 * message stopped streaming.
 *
 * No React / RN imports: the node test suite imports this file directly.
 */

/** Visible lines before the block clips; the "展开全部" toggle lifts the cap. */
export const REASONING_MAX_LINES = 6;

/** `reasoningText.lineHeight` in `PartRow.tsx` — keep the two in lockstep. */
export const REASONING_LINE_HEIGHT = 19;

/** 6 × 19 = 114pt: the hard visual ceiling of a folded reasoning block. */
export const REASONING_MAX_HEIGHT = REASONING_MAX_LINES * REASONING_LINE_HEIGHT;

/** Newline-delimited line count; a blank part counts as zero lines. */
export function reasoningLineCount(text: string): number {
  const value = text ?? '';
  if (!value.trim()) return 0;
  return value.replace(/\r\n?/g, '\n').split('\n').length;
}

/**
 * Lines the block actually shows: while streaming the count never exceeds the
 * cap, so growth cannot change the height. Once the turn ended the full count
 * comes back (the caller may still clip, but a finished block is not expected
 * to grow).
 */
export function reasoningLines(text: string, streaming: boolean): number {
  const lines = reasoningLineCount(text);
  return streaming ? Math.min(lines, REASONING_MAX_LINES) : lines;
}

/** True when the text has more lines than the folded block can show. */
export function reasoningOverflows(text: string): boolean {
  return reasoningLineCount(text) > REASONING_MAX_LINES;
}

export interface ReasoningLabelArgs {
  /** Localised word (`model.reasoning` → 推理 / reasoning). */
  word: string;
  /** Localised unit for the count (`行` / `lines`). */
  unit: string;
  /** Total lines (only painted when the turn is not streaming). */
  lines: number;
  streaming: boolean;
}

/**
 * The folded label. Stable while streaming (`▸ 推理`), counted when finished
 * (`▸ 推理 · 12 行`) — the count is derived from `lines`, never from a timer.
 */
export function reasoningLabel({ word, unit, lines, streaming }: ReasoningLabelArgs): string {
  if (streaming || lines <= 0) return word;
  return `${word} · ${lines} ${unit}`;
}
