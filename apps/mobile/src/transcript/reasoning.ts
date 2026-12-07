/**
 * Reasoning marker geometry (design §6.3, third pass).
 *
 * 用户最终要求（2026-12-07）：
 *   「消息下方，点击可收起 可展开；推理区内容还是挂在消息下连成一体，
 *    只是内容是自适应，高度是固定」。
 * 同一天的第二条要求：「不需要单步的进行状态」——标记不再打印 `第 N 步`。
 *
 * 推理正文回到了它所属的那条消息里（`PartRow` 的两态块，几何常量在
 * `transcript/reasoning-inline.ts`）。本模块只剩两件事：
 *
 *   1. 收起态标记的固定行高 —— 无论推理文本有多少 token，行高都不变；
 *   2. 标记文案 —— 只有「推理」两个字，没有步骤号，没有逐 token 变化的行数；
 *   3. 步骤扫描 —— `partId → 第 N 步` 仍保留为数据（steer 等仍读 step），
 *      但 UI 不再展示。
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
  /**
   * 1-based step within the turn. Kept so callers keep the same signature, but
   * the marker deliberately does not print it (2026-12-07: the header now owns
   * the turn-level state; there is no per-step status anywhere).
   */
  step?: number;
}

/**
 * The one-line marker: `▸ 推理`.
 *
 * The step number left the marker on 2026-12-07 — it was a per-step signal the
 * user explicitly did not want. The geometry is unchanged, and the label is
 * now constant for the whole stream (a delta or a step boundary cannot change
 * a single pixel of copy).
 */
export function reasoningMarkerLabel({ word }: ReasoningMarkerArgs): string {
  return word;
}

/** The part/message fields the step scan reads; a wire `Part` is assignable. */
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
 * user message — so step 3 means the third reasoning block of this turn, not
 * the third one on the page. Steer rows are filtered by the caller (they do not
 * open a turn). The marker no longer paints it, but the map stays because the
 * wire still carries steps and the steer chip / tests still read them.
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
