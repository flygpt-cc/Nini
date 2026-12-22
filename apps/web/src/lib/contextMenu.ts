/**
 * Right-click context menu geometry (T1368).
 *
 * The console has no jsdom, so the decisions that must be testable in node live
 * here: how tall a menu with N items is, and where it lands when the pointer is
 * near a viewport edge. The component (`components/ContextMenu.tsx`) only reads
 * the result and paints.
 *
 * Rules:
 *   - open to the right of the pointer unless the right edge would overflow,
 *     then **flip** to the left of the pointer (same idea vertically);
 *   - after flipping, **clamp** to the viewport with an edge margin so a tiny
 *     viewport or an off-screen pointer still yields a menu fully on screen;
 *   - the menu never covers the pointer when it was flipped (it sits behind it).
 */

/** Menu item row height on desktop (matches `.context-menu-item { min-height }`). */
export const CONTEXT_MENU_ITEM_HEIGHT = 34;
/** Menu item row height on touch / narrow screens (`@media (hover: none)`). */
export const CONTEXT_MENU_ITEM_HEIGHT_TOUCH = 44;
/** Menu chrome: 4px top padding + 4px bottom padding + 1px border (same as actions menu). */
export const CONTEXT_MENU_CHROME_PX = 10;
/** Breathing room between the menu and each viewport edge. */
export const CONTEXT_MENU_EDGE_MARGIN = 8;
/** Fallback width used for the flip/clamp math (CSS min-width is 168px). */
export const CONTEXT_MENU_DEFAULT_WIDTH = 188;

export interface ContextMenuPositionInput {
  /** Pointer position (clientX / clientY). */
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}

export interface ContextMenuPosition {
  left: number;
  top: number;
  /** Which side of the pointer the menu ended up on. */
  side: 'right' | 'left';
  /** Which side vertically the menu ended up on. */
  vertical: 'below' | 'above';
}

/** Full menu height for `itemCount` items, matching the CSS row heights. */
export function contextMenuHeight(itemCount: number, touch = false): number {
  const item = touch ? CONTEXT_MENU_ITEM_HEIGHT_TOUCH : CONTEXT_MENU_ITEM_HEIGHT;
  return Math.max(0, itemCount) * item + CONTEXT_MENU_CHROME_PX;
}

/**
 * Place a fixed menu at a pointer. Returns a position that is always inside
 * `[margin, viewport - size - margin]` on both axes (the margin wins on a
 * viewport smaller than the menu, so the menu stays anchored top-left instead
 * of going negative).
 */
export function contextMenuPosition(input: ContextMenuPositionInput): ContextMenuPosition {
  const margin = input.margin ?? CONTEXT_MENU_EDGE_MARGIN;
  const maxLeft = Math.max(margin, input.viewportWidth - input.width - margin);
  const maxTop = Math.max(margin, input.viewportHeight - input.height - margin);

  let side: 'right' | 'left' = 'right';
  let left = input.x;
  if (left + input.width + margin > input.viewportWidth) {
    side = 'left';
    left = input.x - input.width;
  }
  left = Math.min(Math.max(left, margin), maxLeft);

  let vertical: 'below' | 'above' = 'below';
  let top = input.y;
  if (top + input.height + margin > input.viewportHeight) {
    vertical = 'above';
    top = input.y - input.height;
  }
  top = Math.min(Math.max(top, margin), maxTop);

  return { left, top, side, vertical };
}
