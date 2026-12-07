/**
 * Fixed-height reasoning pane geometry (design §6.3, second pass).
 *
 * 用户反馈（2026-12-07，第二次）：「还是上下闪动，不如固定距离输入框的保留安全
 * 距离，这个区域高度内展示推理内容，平滑的切换每步推理内容」。
 *
 * 上一版把推理块**限高 6 行**，但块仍然在会话流里：每来一段 delta / 下一步，列表
 * 内容变化 → 重排 → 视觉闪动。这一版把推理正文整体移出列表：
 *
 *   - 会话流里的推理只剩**一行常量高度的标记**（`PartRow`），高度与 token 无关；
 *   - 正文常驻输入框上方一个**固定 104pt** 的区域，只在该回合运行中且有推理时占位，
 *     高度变化是一次性的（回合开始/结束），不是逐 token；
 *   - 区域内部只滚动展示当前步骤文本的末尾若干行，步骤切换时交叉淡入。
 *
 * 纯模块：不 import React / RN，node 测试直接 import 它（与 `reasoning.ts`
 * 相同的约定），保证「高度与文本长度无关」是**纯函数**性质，而不是渲染巧合。
 */

/**
 * Outer height of the pane, in points. Constant on purpose: the transcript never
 * re-flows while a turn streams, and the pane itself never tracks token output.
 */
export const REASONING_PANE_HEIGHT = 104;

/** Body lines visible at rest (4 × 19 = 76pt under a 12pt header). */
export const REASONING_PANE_TAIL_LINES = 4;

/**
 * Lines the inner scroller actually carries: the tail of the step, bounded so a
 * runaway step cannot ship thousands of rows into a 104pt box. The user can
 * still scroll the pane to read a bit further back.
 */
export const REASONING_PANE_KEEP_LINES = 40;

/** `reasoningPaneText.lineHeight` in `ReasoningPane.tsx` — keep in lockstep. */
export const REASONING_PANE_LINE_HEIGHT = 19;

/** One-shot height transition when the pane appears / disappears. */
export const REASONING_PANE_TRANSITION_MS = 150;

/** Cross-fade between steps (old out, new in) — height never changes here. */
export const REASONING_PANE_FADE_MS = 200;

/**
 * The pane's outer height for a frame: occupied only while the turn runs **and**
 * the current step has reasoning text. Empty / idle ⇒ 0, so it takes no space.
 *
 * Pure function of two booleans — deliberately blind to the text itself: no
 * amount of streamed tokens can change the height.
 */
export function paneHeight(running: boolean, hasReasoning: boolean): number {
  return running && hasReasoning ? REASONING_PANE_HEIGHT : 0;
}

/** True when the pane occupies space this frame (0 ⇒ not rendered / not hit). */
export function paneVisible(running: boolean, hasReasoning: boolean): boolean {
  return paneHeight(running, hasReasoning) > 0;
}

/**
 * The last `n` lines of a streaming reasoning text, newline-normalised.
 *
 * The pane only ever paints the tail: a long step must not make the pane's
 * inner ScrollView carry thousands of lines, and a trailing blank line (a text
 * that just ended with `\n`) would otherwise leave an empty row at the bottom.
 */
export function tailLines(text: string, n: number): string {
  const value = text ?? '';
  if (n <= 0 || !value.trim()) return '';
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.slice(-n).join('\n');
}

/** The part/message fields this module reads; a wire `Part` is assignable. */
export interface ReasoningPartLike {
  id: string;
  type: string;
  text?: string | null;
}

/** The slice of a message the step scan needs (a `MessageView` fits). */
export interface ReasoningMessageLike {
  role: string;
  parts: ReasoningPartLike[];
}

/**
 * `partId → step` for the whole transcript, 1-based per turn.
 *
 * A step is one **non-empty reasoning part**, and the counter resets at every
 * user message — so `第 3 步` means the third reasoning block of this turn, not
 * the third one on the page. Steer rows are filtered by the caller (they do not
 * open a turn).
 */
export function reasoningStepMap(messages: ReasoningMessageLike[]): Map<string, number> {
  const steps = new Map<string, number>();
  let step = 0;
  for (const message of messages) {
    if (message.role === 'user') {
      step = 0;
      continue;
    }
    for (const part of message.parts) {
      if (part.type !== 'reasoning') continue;
      if (!part.text || !part.text.trim()) continue;
      step += 1;
      steps.set(part.id, step);
    }
  }
  return steps;
}

/** What the pane paints: the live step's text plus a stable identity. */
export interface CurrentReasoning {
  text: string;
  /** 1-based step within the turn (0 when the map could not place it). */
  step: number;
  /** Part id — the cross-fade key (`text` changes per delta, this does not). */
  key: string;
}

/**
 * The newest non-empty reasoning part of the current turn, or `null`.
 *
 * Scans backwards and stops at the user message that opened the turn: a pane
 * must never resurrect a previous turn's reasoning while a new one starts empty.
 */
export function currentReasoning(messages: ReasoningMessageLike[]): CurrentReasoning | null {
  const steps = reasoningStepMap(messages);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'user') return null;
    for (let j = message.parts.length - 1; j >= 0; j -= 1) {
      const part = message.parts[j];
      if (part.type !== 'reasoning') continue;
      const text = part.text ?? '';
      if (!text.trim()) continue;
      return { text, step: steps.get(part.id) ?? 0, key: part.id };
    }
  }
  return null;
}
