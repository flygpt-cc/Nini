/**
 * Reasoning block geometry (design §6.3, second pass).
 *
 * 用户反馈（2026-12-07）：「还是上下闪动，不如固定距离输入框的保留安全距离，
 * 这个区域高度内展示推理内容，平滑的切换每步推理内容」。
 *
 * 上一版把折叠块限高 6 行，但块仍在会话流里，内容一变列表就重排。这一版会话流里
 * 只留**一行常量高度的标记**（`▸ 推理 · 第 3 步`），正文整体移到输入框上方的固定
 * 高度区域（`transcript/reasoning-pane.ts` + `components/ReasoningPane.tsx`）。
 *
 * 因此这里只剩两件事：
 *
 *   1. 标记的固定行高 —— 无论推理文本有多少 token，行高都不变；
 *   2. 标记文案 —— 只带**步骤号**（步骤边界才变），不带逐 token 变化的行数。
 *
 * 正文的完整行数只在点击后的大块视图（`ReasoningSheet`）里显示一次。
 *
 * No React / RN imports: the node test suite imports this file directly.
 */

/**
 * Height of the one-line marker inside the transcript, in points.
 * Pinned rather than derived from the font: a wrapped line must not grow the row.
 */
export const REASONING_MARKER_HEIGHT = 16;

/** Newline-delimited line count; a blank part counts as zero lines. */
export function reasoningLineCount(text: string): number {
  const value = text ?? '';
  if (!value.trim()) return 0;
  return value.replace(/\r\n?/g, '\n').split('\n').length;
}

export interface ReasoningMarkerArgs {
  /** Localised word (`model.reasoning` → 推理 / reasoning). */
  word: string;
  /** 1-based step within the turn (0 = unknown, the marker then drops it). */
  step: number;
  /** Localised step template (`mobile.reasoning.step` → `第 {n} 步`). */
  template: string;
}

/**
 * The one-line marker: `▸ 推理 · 第 3 步`.
 *
 * The step changes only when the turn moves to a new reasoning part — never per
 * delta — so the label is stable while a step streams (the old rule 「live 时不出
 * 行数」 survives as 「不出会逐 token 变化的量」).
 */
export function reasoningMarkerLabel({ word, step, template }: ReasoningMarkerArgs): string {
  if (!Number.isFinite(step) || step < 1) return word;
  return `${word} · ${template.replace('{n}', String(Math.floor(step)))}`;
}
