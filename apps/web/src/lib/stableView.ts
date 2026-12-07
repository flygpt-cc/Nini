/**
 * Reading position + reasoning block bounds (2026-12-07 用户反馈).
 *
 * 两个约束都只关心「视口别自己动」：
 *
 *   1. 用户上滑看历史时，流式输出**不能**改变可见区域 —— 贴底才跟随，
 *      其余情况只加未读徽标。判定抽成 `growthAction()` / `shouldStick()`，
 *      ChatView 与单测共用同一份规则。
 *   2. 回合内每一步的推理块展开后高度无上限，summary 里的 token 数又在流式中
 *      不断跳字 → 标签抖动、正文上下闪。折叠态固定 6 行（`REASONING_MAX_LINES`），
 *      流式时不显示 token 数，完成后才显示。
 *
 * 纯函数、无 React / DOM 依赖，`scripts/stable-view.test.mjs` 直接编译后断言。
 */

/** Under this distance from the tail the view follows new messages. */
export const BOTTOM_EPS = 32;

/** Reasoning body: text size / line height mirrored from `.md` + body copy. */
export const REASONING_FONT_PX = 13.5;
export const REASONING_LINE_HEIGHT = 1.55;
/** Folded reasoning body shows at most this many visual lines. */
export const REASONING_MAX_LINES = 6;
/** `max-height` of the folded body, in em (6 × 1.55 = 9.3em, ≈ 126px). */
export const REASONING_MAX_EM = REASONING_MAX_LINES * REASONING_LINE_HEIGHT;

/** True when the viewport sits close enough to the tail to keep following. */
export function shouldStick(distance: number, eps = BOTTOM_EPS): boolean {
  return distance < eps;
}

export type GrowthAction = 'none' | 'prepend' | 'follow' | 'badge';

/**
 * What one grown transcript should do to the scroll position:
 *
 *   - `none`    no new row (a delta inside an existing row);
 *   - `prepend` an older page landed — the layout effect restores the anchor;
 *   - `follow`  the user is at the tail — pin to the new bottom;
 *   - `badge`   the user scrolled up — never touch scrollTop, only badge it.
 */
export function growthAction(grew: boolean, stick: boolean, paging: boolean): GrowthAction {
  if (!grew) return 'none';
  if (paging) return 'prepend';
  return stick ? 'follow' : 'badge';
}

/**
 * The summary may carry `· N tokens` only once the message is done. While
 * streaming the count changes every delta, which makes the label jitter.
 */
export function reasoningShowsTokens(
  streaming: boolean,
  tokens: number | null | undefined,
): boolean {
  return !streaming && (tokens ?? 0) > 0;
}

/**
 * Visual line count of a reasoning text, without a DOM: explicit newlines plus
 * soft wraps at `perLine` characters. Used to decide whether the folded body
 * needs the 「展开全部」affordance and to bound its height in tests.
 */
export function reasoningLineCount(text: string, perLine = 52): number {
  const source = (text ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return 0;
  const width = Math.max(1, perLine);
  return source.split('\n').reduce((total, line) => {
    const length = line.trim().length;
    return total + (length === 0 ? 1 : Math.ceil(length / width));
  }, 0);
}

/**
 * Rendered body height in px once the fold cap is applied. `> REASONING_MAX_EM`
 * lines never yield a pixel more than 6 lines — the stable-height guarantee.
 */
export function reasoningClampedPx(
  text: string,
  options: { perLine?: number; maxLines?: number } = {},
): number {
  const { perLine = 52, maxLines = REASONING_MAX_LINES } = options;
  const lines = Math.min(reasoningLineCount(text, perLine), Math.max(0, maxLines));
  return Math.round(lines * REASONING_FONT_PX * REASONING_LINE_HEIGHT * 100) / 100;
}
