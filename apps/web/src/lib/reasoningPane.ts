/**
 * 推理区（固定高度，钉在输入框上方）—— 2026-12-07 用户反馈。
 *
 * 用户原话：
 *   「还是上下闪动，不如固定距离输入框的保留安全距离，这个区域高度内展示推理
 *     内容，平滑的切换每步推理内容」
 *
 * 上一版把推理块限高 6 行留在会话流里，块还在列表里 —— 每段 delta / 下一步
 * 都会改动列表内容 → 重排 → 闪动。这一版的约束是**会话流布局与推理内容完全
 * 无关**：
 *
 *   1. 推理正文只在 `ReasoningPane` 里出现（固定 `--reasoning-pane-h`，内部滚动）；
 *   2. 会话流里每段推理只剩一行常量高度的标记（`▸ 推理 · 第 N 步`），展开是
 *      脱离文档流的浮层；
 *   3. 步骤切换（新 reasoning part）用 200ms 交叉淡入，高度恒定。
 *
 * 这里只放纯函数与常量（无 React / DOM），`scripts/reasoning-pane.test.mjs`
 * 直接编译后断言；组件只负责订阅 store 与渲染。
 */

/** Pane height in px. Mirrored by `--reasoning-pane-h` in `index.css` (:root). */
export const REASONING_PANE_HEIGHT = 96;

/** Tail lines kept in the viewport; the rest lives in its scrollback. */
export const REASONING_PANE_MAX_LINES = 4;

/** Cross-fade between two steps, ms (CSS `reasoning-fade-in/out`). */
export const REASONING_STEP_FADE_MS = 200;

/** Pane open/close is one discrete event per turn, ms (CSS `.reasoning-pane`). */
export const REASONING_PANE_TRANSITION_MS = 150;

/**
 * The slice of a part the pane needs. Structural on purpose: the tests feed
 * plain objects and `ChatView` never has to hand over a full `Part` union.
 */
export interface ReasoningPartLike {
  id: string;
  type: string;
  text?: string;
}

/** One message of the open session, already resolved to parts (wire order). */
export interface ReasoningSource {
  id: string;
  role: string;
  /** ADR-0007: a steer row belongs to the running turn and opens no new one. */
  steer?: boolean;
  parts: readonly ReasoningPartLike[];
}

/** The reasoning step the pane is currently showing. */
export interface PaneReasoning {
  partId: string;
  text: string;
  /** 1-based ordinal of the reasoning part inside its turn. */
  step: number;
}

/** A non-empty reasoning part: `type` alone is not enough (blank deltas exist). */
function reasoningText(part: ReasoningPartLike): string {
  if (part.type !== 'reasoning') return '';
  const text = part.text ?? '';
  return text.trim() ? text : '';
}

/**
 * Part id → 1-based reasoning step inside its turn. A turn starts at the last
 * non-steer `user` message, exactly like `turnEnds` in `ChatView`, so a steer
 * does not reset the count.
 *
 * Only `type` is read here (never `text`), so the caller may memoise on the
 * *structure* (`parts` / `partsById`) and skip re-counting every delta.
 */
export function stepMapOf(messages: readonly ReasoningSource[]): ReadonlyMap<string, number> {
  const steps = new Map<string, number>();
  let step = 0;
  for (const message of messages) {
    if (message.role === 'user' && !message.steer) step = 0;
    for (const part of message.parts) {
      if (part.type !== 'reasoning') continue;
      step += 1;
      steps.set(part.id, step);
    }
  }
  return steps;
}

/**
 * The reasoning the pane shows: the last non-empty reasoning part of the last
 * turn, and its step ordinal. `null` when the turn is not running or nothing
 * was reasoned yet — both collapse the pane to height 0.
 */
export function currentReasoning(
  messages: readonly ReasoningSource[],
  running: boolean,
): PaneReasoning | null {
  if (!running) return null;

  let turnStart = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === 'user' && !message.steer) {
      turnStart = index;
      break;
    }
  }
  if (turnStart < 0) return null;

  const steps = new Map<string, number>();
  let step = 0;
  for (let index = turnStart; index < messages.length; index += 1) {
    const message = messages[index]!;
    for (const part of message.parts) {
      const text = reasoningText(part);
      if (!text) continue;
      step += 1;
      steps.set(part.id, step);
    }
  }

  // Last non-empty reasoning part of any message in the turn (not necessarily
  // the last message: the model may already be streaming prose).
  for (let index = messages.length - 1; index >= turnStart; index -= 1) {
    const message = messages[index]!;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = message.parts[partIndex]!;
      const text = reasoningText(part);
      if (!text) continue;
      return { partId: part.id, text, step: steps.get(part.id) ?? 1 };
    }
  }
  return null;
}

/**
 * The last `maxLines` source lines — the pane shows the freshest tail, not the
 * head. Soft wraps are the stylesheet's business; this only counts explicit
 * newlines, which is all a unit test can assert without a layout engine.
 */
export function tailLines(
  text: string,
  maxLines = REASONING_PANE_MAX_LINES,
): { lines: string[]; truncated: boolean } {
  const source = (text ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return { lines: [], truncated: false };
  const all = source.split('\n');
  const keep = Math.max(1, Math.floor(maxLines));
  if (all.length <= keep) return { lines: all, truncated: false };
  return { lines: all.slice(all.length - keep), truncated: true };
}

/**
 * Pane geometry for one state. **The height is a function of `active` alone** —
 * a 1-line and a 100-line reasoning both yield 96px, which is the whole point of
 * moving the text out of the transcript.
 */
export function paneBox(input: { active: boolean; text?: string }): {
  height: number;
  scrolls: boolean;
} {
  if (!input.active) return { height: 0, scrolls: false };
  return { height: REASONING_PANE_HEIGHT, scrolls: tailLines(input.text ?? '').truncated };
}
