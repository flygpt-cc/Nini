/**
 * Git action menu: the floating entry a row opens.
 *
 * 用户要求（2026-12-09）：「弹窗点击后操作应该是悬浮操作入口，不用在弹窗中展开」。
 *
 * 所以点击改动/分支行**不再在面板里撑开详情或确认条**：行旁边浮出一个小卡片，
 * 里面是该行的操作（看 diff / 暂存 / 取消暂存 / 丢弃、切换分支），破坏性操作在
 * 同一个小卡片里变成「确认」；点别处或 Esc 关闭。diff 本身开在独立的浮窗
 * （`GitDiffWindow`），面板尺寸不变。
 */

import { useEffect, useRef } from 'react';

import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';

export interface GitMenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  testId?: string;
}

export function GitActionMenu({
  x,
  y,
  title,
  items,
  onClose,
}: {
  x: number;
  y: number;
  title: string;
  items: GitMenuItem[];
  onClose: () => void;
}) {
  useLang();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const node = ref.current;
      if (node && event.target instanceof Node && node.contains(event.target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    // `capture` so a click on another row closes this menu before that row opens
    // its own (two menus must never be on screen at once).
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  // Keep the card on screen: a row near the bottom edge would otherwise open a
  // menu that runs off the window.
  const width = 200;
  const left = Math.max(8, Math.min(x, (typeof window === 'undefined' ? x : window.innerWidth) - width - 8));
  const top = Math.max(8, Math.min(y, (typeof window === 'undefined' ? y : window.innerHeight) - 40));

  return (
    <div
      ref={ref}
      className="git-menu"
      style={{ left, top, width }}
      role="menu"
      data-testid="git-menu"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <p className="git-menu-title" title={title}>
        {title}
      </p>
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          className={item.danger ? 'git-menu-item is-danger' : 'git-menu-item'}
          disabled={item.disabled}
          data-testid={item.testId}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          {item.label}
        </button>
      ))}
      <button type="button" className="git-menu-item is-muted" onClick={onClose}>
        {t('action.cancel')}
      </button>
    </div>
  );
}
