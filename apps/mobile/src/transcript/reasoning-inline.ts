/**
 * Inline reasoning block geometry (design §6.3, third pass).
 *
 * 用户最终要求（2026-12-07）：
 *   「消息下方，点击可收起 可展开；推理区内容还是挂在消息下连成一体，
 *    只是内容是自适应，高度是固定」。
 *
 * 上一版把正文搬到输入框上方的常驻面板（`ReasoningPane`），推理因此离开了它所属的
 * 消息。这一版把正文放回**那条消息**里，做成一个两态块：
 *
 *   - 收起：一行常量高度的标记 `▸ 推理 · 第 3 步`（`REASONING_MARKER_HEIGHT`）；
 *   - 展开：标记 + 一块固定 `REASONING_BODY_HEIGHT`（6 行 × 19pt = 114pt）的正文，
 *     内部 `ScrollView` 滚动，流式时贴底。
 *
 * 两态都是常量高度，**与推理文本长度无关**：`blockHeight` 只吃一个布尔，文本根本
 * 不是参数。纯模块（不 import React / RN），node 测试直接 import 它——与
 * `reasoning.ts` 同一约定，保证「高度恒定」是纯函数性质，而不是渲染巧合。
 */

/** Body line height in points；`PartRow.tsx` 的 `reasoningText.lineHeight` 与之相同。 */
export const REASONING_LINE_HEIGHT = 19;

/** Lines the expanded body shows at once (the user asked for a fixed 6-line block). */
export const REASONING_BODY_LINES = 6;

/**
 * Height of the expanded body viewport, in points: `6 × 19 = 114`.
 *
 * This is the *only* height the body ever gets; the text inside scrolls. The
 * collapsed marker (16pt) sits above it, so the whole expanded block measures
 * `130pt` — still a constant.
 */
export const REASONING_BODY_HEIGHT = REASONING_BODY_LINES * REASONING_LINE_HEIGHT;

/**
 * Lines the inner scroller carries: the tail of the part, bounded so a runaway
 * step cannot ship thousands of rows into a 114pt box. 200 lines is far more
 * than the 6-line viewport, so expanding a finished step lets the user scroll
 * back through its history; only pathological steps lose their head.
 */
export const REASONING_KEEP_LINES = 200;

/** One-shot height transition between collapsed and expanded (skipped with reduceMotion). */
export const REASONING_TRANSITION_MS = 150;

/**
 * Outer height of the block for its two states. Deliberately blind to the text:
 * collapsed is the marker row, expanded is marker + fixed body viewport.
 *
 * `markerHeight` is passed in (rather than imported) so this module stays a
 * single file the node test can load without an extension-resolution shim.
 */
export function blockHeight(open: boolean, markerHeight: number): number {
  return open ? markerHeight + REASONING_BODY_HEIGHT : markerHeight;
}

/** True when the body follows the tail of the stream (expanded only). */
export function autoScrolls(open: boolean): boolean {
  return open;
}

/**
 * The last `n` lines of a reasoning text, newline-normalised.
 *
 * The expanded body only paints the tail: a long step must not make the inner
 * ScrollView carry thousands of lines, and a trailing blank line (a text that
 * just ended with `\n`) would otherwise leave an empty row at the bottom.
 */
export function tailLines(text: string, n: number): string {
  const value = text ?? '';
  if (n <= 0 || !value.trim()) return '';
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.slice(-n).join('\n');
}
