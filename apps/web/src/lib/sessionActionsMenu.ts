/**
 * 会话行 `⋯` 下拉菜单的纯逻辑（置顶 / 重命名 / 删除的统一入口）。
 *
 * 菜单本身只是「一个 `⋯` 按钮 + 一个 `role="menu"` 浮层」：Enter / Space 由真正的
 * `<button>` 原生负责，Tab 顺序由浏览器负责。这里只放**需要我们决策的三件事**，
 * 好在 node 里直接断言（仓库没有 jsdom，见 `scripts/session-actions.test.mjs`）：
 *
 *   1. `menuKeyIntent`：一个按键是该关菜单（Esc）、该放手让浏览器移焦点（Tab），
 *      还是该在菜单项之间移动（↑ / ↓）；
 *   2. `nextMenuItemIndex`：环状移动（↓ 从最后一项回到第一项，↑ 反之），
 *      且「当前焦点不在任何菜单项上」时按方向落到第一项 / 最后一项；
 *   3. `actionsMenuSide`：行贴着滚动区底部时菜单向上弹，否则向下弹 —— 否则菜单
 *      会被 `.session-scroll` 的 `overflow` 裁掉一半。
 *
 * 高度常量与 `src/styles/session-actions.css` 的 `min-height` 保持一致；菜单最多
 * 三项（重命名缺席时更矮），所以按三项估算向上弹永远够用。
 */

/** 菜单项行高（桌面，见 css 的 `.session-actions-item { min-height }`）。 */
export const MENU_ITEM_HEIGHT = 34;
/** 触屏 / 窄屏行高（css 的 `@media (hover: none)`）。 */
export const MENU_ITEM_HEIGHT_TOUCH = 44;
/** 菜单自身的上下内边距（4px + 4px）加 1px 边框。 */
export const MENU_CHROME_PX = 10;
/** 菜单最多三项：置顶 / 重命名 / 删除。 */
export const MENU_MAX_ITEMS = 3;
/** 浮层与行之间的间距，也是翻转判断的呼吸位。 */
export const MENU_GAP_PX = 8;

export type MenuKeyIntent =
  { kind: 'close' } | { kind: 'leave' } | { kind: 'focus'; offset: 1 | -1 } | { kind: 'none' };

/**
 * 键盘 → 动作。只认四个键；其余（含 Enter / Space）返回 `none`，让原生按钮把它
 * 当成一次点击 —— 不拦截、不 preventDefault。
 */
export function menuKeyIntent(key: string): MenuKeyIntent {
  switch (key) {
    case 'Escape':
      return { kind: 'close' };
    case 'Tab':
      // 不 preventDefault：焦点交给浏览器，菜单只关掉自己。
      return { kind: 'leave' };
    case 'ArrowDown':
      return { kind: 'focus', offset: 1 };
    case 'ArrowUp':
      return { kind: 'focus', offset: -1 };
    default:
      return { kind: 'none' };
  }
}

/**
 * 环状移动：`offset` 步进，越界就绕回。`current < 0`（焦点不在菜单项上）时，
 * ↓ 落到第一项、↑ 落到最后一项。空菜单返回 -1（调用方据此不 `focus()`）。
 */
export function nextMenuItemIndex(current: number, length: number, offset: 1 | -1): number {
  if (length <= 0) return -1;
  if (current < 0) return offset > 0 ? 0 : length - 1;
  return (current + offset + length) % length;
}

/** 菜单完整展开需要的高度（px）。 */
export function actionsMenuHeight(touch = false): number {
  const item = touch ? MENU_ITEM_HEIGHT_TOUCH : MENU_ITEM_HEIGHT;
  return MENU_MAX_ITEMS * item + MENU_CHROME_PX;
}

/**
 * 朝下还是朝上：行下方（到滚动区底边为止）放得下就朝下，否则朝上。
 * 朝上永远有解 —— 至少行上方还有列表本身的空间。
 */
export function actionsMenuSide(
  spaceBelowPx: number,
  menuHeightPx = actionsMenuHeight(),
): 'up' | 'down' {
  return spaceBelowPx >= menuHeightPx + MENU_GAP_PX ? 'down' : 'up';
}
