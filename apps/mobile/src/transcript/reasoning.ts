/**
 * Reasoning marker geometry (design §6.3, third pass).
 *
 * 用户最终要求（2026-12-07）：
 *   「消息下方，点击可收起 可展开；推理区内容还是挂在消息下连成一体，
 *    只是内容是自适应，高度是固定」。
 *
 * 推理正文回到了它所属的那条消息里（`PartRow` 的两态块，几何常量在
 * `transcript/reasoning-inline.ts`）。本模块只剩两件事：
 *
 *   1. 收起态标记的固定行高 —— 无论推理文本有多少 token，行高都不变；
 *   2. 标记文案 —— 只带**步骤号**（步骤边界才变），不带逐 token 变化的行数；
 *   3. 步骤扫描 —— `partId → 第 N 步`，供每条消息的标记使用。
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
