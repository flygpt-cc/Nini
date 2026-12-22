/**
 * Reusable right-click context menu (T1368).
 *
 * 用户原话（桌面端）：「桌面端右键应该是快捷操作（比如列表右键是置顶、删除、
 * 重命名等），对话右键是收藏、分享、复制等」。
 *
 * 桌面端（Tauri WebView）与浏览器共用这一份：右键默认菜单必须被调用方
 * `preventDefault()`，本组件负责浮层本身：
 *   - fixed 定位在指针处，视口边缘由 `lib/contextMenu` 翻转 / 夹紧（右/下不溢出）；
 *   - `role="menu"` / `role="menuitem"`，打开后焦点落到第一项，↑/↓ 环状移动，
 *     Esc / Tab / 点菜单外 / 滚动 / resize 关闭（键盘意图复用 `sessionActionsMenu`）；
 *   - 菜单项支持 label / glyph / icon / danger / disabled / testId / title / aria-label。
 *
 * 它不持有业务状态：调用方（SessionList / ChatView）传 items 与 onClose。
 */

import clsx from 'clsx';
import { type ReactNode, useEffect, useRef } from 'react';

import {
  CONTEXT_MENU_DEFAULT_WIDTH,
  contextMenuHeight,
  contextMenuPosition,
} from '../lib/contextMenu';
import { t } from '../lib/i18n';
import { menuKeyIntent, nextMenuItemIndex } from '../lib/sessionActionsMenu';
import { useLang } from '../lib/useLang';
import '../styles/context-menu.css';

export interface ContextMenuItem {
  label: string;
  /** Text glyph drawn on the left (e.g. `✎`, `⌫`). */
  glyph?: string;
  /** Or a custom icon node (e.g. the existing `<PinIcon />`). */
  icon?: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  testId?: string;
  title?: string;
  ariaLabel?: string;
}

export function ContextMenu({
  x,
  y,
  items,
  onClose,
  label,
  testId = 'context-menu',
}: {
  /** Pointer position (clientX / clientY) the menu opens at. */
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
  /** Accessible name for the menu itself (`role="menu"`). */
  label?: string;
  testId?: string;
}) {
  // Labels come from t(): resubscribe so a language switch repaints the menu.
  useLang();
  const ref = useRef<HTMLDivElement | null>(null);

  const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth;
  const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight;
  const touch =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: none)').matches;
  const height = contextMenuHeight(items.length, touch);
  const placed = contextMenuPosition({
    x,
    y,
    width: CONTEXT_MENU_DEFAULT_WIDTH,
    height,
    viewportWidth,
    viewportHeight,
  });

  useEffect(() => {
    const menu = ref.current;
    const menuItems = () =>
      Array.from(
        menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
      );
    const frame = window.requestAnimationFrame(() => menuItems()[0]?.focus());

    const onKeyDown = (event: KeyboardEvent) => {
      const intent = menuKeyIntent(event.key);
      if (intent.kind === 'none') return; // Enter / Space belong to the button
      if (intent.kind === 'close') {
        event.preventDefault();
        // Capture phase: Esc closes only the menu, not a drawer underneath.
        event.stopPropagation();
        onClose();
        return;
      }
      if (intent.kind === 'leave') {
        onClose();
        return;
      }
      const list = menuItems();
      const current = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = nextMenuItemIndex(current, list.length, intent.offset);
      if (next < 0) return;
      event.preventDefault();
      list[next]?.focus();
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menu?.contains(target)) return;
      onClose();
    };

    const onScroll = (event: Event) => {
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      onClose();
    };

    // Two menus must never be on screen at once: a right-click elsewhere closes
    // this one (capture) before the new target opens its own.
    const onContextMenu = (event: MouseEvent) => {
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      onClose();
    };

    const onResize = () => onClose();

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('contextmenu', onContextMenu, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('contextmenu', onContextMenu, true);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="context-menu"
      role="menu"
      aria-label={label ?? t('contextMenu.label')}
      data-testid={testId}
      data-side={placed.side}
      data-vertical={placed.vertical}
      style={{ left: placed.left, top: placed.top, width: CONTEXT_MENU_DEFAULT_WIDTH }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        // No native WebView menu on the floating menu itself either.
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {items.map((item, index) => (
        <button
          key={`${item.testId ?? item.label}-${index}`}
          type="button"
          role="menuitem"
          className={clsx('context-menu-item', item.danger && 'is-danger')}
          disabled={item.disabled}
          data-testid={item.testId}
          title={item.title ?? item.label}
          aria-label={item.ariaLabel ?? item.title ?? item.label}
          onClick={(event) => {
            event.stopPropagation();
            if (item.disabled) return;
            onClose();
            item.onSelect();
          }}
        >
          <span className="context-menu-glyph" aria-hidden="true">
            {item.glyph ?? item.icon ?? ''}
          </span>
          <span className="context-menu-label">{item.label}</span>
        </button>
      ))}
    </div>
  );
}
