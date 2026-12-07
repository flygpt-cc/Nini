/**
 * 推理块（2026-12-07 第三版）—— 回到消息里，可收起 / 展开。
 *
 * 用户原话：
 *   「消息下方，点击可收起 可展开。推理区内容还是挂在消息下连成一体，只是内容
 *     是自适应，高度是固定」
 *
 * 推理属于**那条消息**（跟在正文后），不是独立的浮层或输入框上方的面板：
 *
 *   - 收起态：一行常量高度的标记 `▸ 推理 · 第 N 步`（22px，与文本无关）；
 *   - 展开态：标记下方一块**高度固定** `--reasoning-body-h`（6 行 ≈ 9.6em）
 *     的正文，`overflow-y: auto`，流式时贴底滚动；
 *   - 两态高度都只由 `open` 决定，绝不由推理 token 数 / 行数决定。
 *
 * 这里只放纯函数与常量（无 React / DOM），`scripts/reasoning-inline.test.mjs`
 * 与 `scripts/reasoning-pane.test.mjs` 编译后直接断言；组件只负责订阅 store。
 */

/** 收起态那一行标记的高度，px。镜像 `.reasoning-mark { height: 22px }`。 */
export const REASONING_MARK_HEIGHT = 22;

/** 展开体容纳的行数（纯视觉行数，软换行由样式表决定）。 */
export const REASONING_BODY_LINES = 6;

/** `.reasoning-body` 的 line-height；6 × 1.6 = 9.6em。 */
export const REASONING_BODY_LINE_HEIGHT = 1.6;

/**
 * 展开体高度，em。镜像 `--reasoning-body-h: 9.6em`（index.css `:root`）。
 * 单测把两边对钉：改一处而不改另一处会红。
 */
export const REASONING_BODY_EM =
  Math.round(REASONING_BODY_LINES * REASONING_BODY_LINE_HEIGHT * 1e6) / 1e6;

/** 收起 / 展开的高度过渡，ms（CSS `.reasoning-block-body`）；reduced-motion 下关闭。 */
export const REASONING_TOGGLE_MS = 150;

/** 距底部多少 px 以内算「贴底」——只有贴底时才自动跟随流式输出。 */
export const REASONING_PIN_EPS = 8;

/**
 * 推理块在一次渲染里的几何：**只由 `open` 决定**。
 *
 * `text` 只参与 `scrolls`（是否需要内部滚动），不参与任何一个高度数字 ——
 * 1 行与 100 行的推理展开后都是同一个 9.6em。
 */
export function reasoningBlockBox(input: { open: boolean; text?: string }): {
  mark: number;
  body: number;
  scrolls: boolean;
} {
  const lines = lineCount(input.text);
  return {
    mark: REASONING_MARK_HEIGHT,
    body: input.open ? REASONING_BODY_EM : 0,
    scrolls: input.open && lines > REASONING_BODY_LINES,
  };
}

/** 显式换行数（软换行由浏览器决定，纯函数不做布局猜测）。 */
function lineCount(text: string | undefined): number {
  const source = (text ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return 0;
  return source.split('\n').length;
}

/**
 * 展开体是否应自动贴底：**只在展开且已经贴在底部时**返回 true。
 * 用户往上翻看早先的推理时，新的 delta 不许把视口拽回去。
 */
export function shouldPinToTail(input: {
  open: boolean;
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  eps?: number;
}): boolean {
  if (!input.open) return false;
  return (
    input.scrollHeight - input.scrollTop - input.clientHeight <= (input.eps ?? REASONING_PIN_EPS)
  );
}

/**
 * The slice of a part the step map needs. Structural on purpose: the tests feed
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
