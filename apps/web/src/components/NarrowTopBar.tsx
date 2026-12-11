/**
 * 窄屏顶栏（≤900px）—— 与手机 App 的 `ConnectionBar` 同一副骨架（T661）。
 *
 *       列表页：  ●  连接名 ..........  ★  ⋯  ⚙
 *
 * 只有这五样（`NARROW_BAR_SLOTS`）：在线状态点 + 连接名（可截断）+ 收藏 + `⋯` +
 * `⚙`。主题 / 语言收在 `/settings`（T658），模型在输入卡的上下文行里，品牌在
 * 390px 没有位置 —— 都不会在这个顶栏里出现。
 *
 * 顶栏**只在列表页**出现（T661，2026-12-11 17:29：详情页没有导航）：对话页 /
 * `/settings` / `/insights` 都没有它，返回在这些页面自己的头部（会话头部与设置页
 * 各有一个 `‹` 入口）。
 *
 * 这个组件**只在窄屏列表页渲染**（`AppLayout` 用 `isNarrow && narrowChrome`
 * 门控），所以桌面窗口的 DOM 与改动前逐字相同：没有任何新节点，也没有新 class。
 *
 * `⋯` 里剩下两项：远程机器 / 断开。收藏（T711）从 `⋯` 里搬到了顶栏上直接可见
 * —— 星标 + 数量徽标，与桌面顶栏的 `★ 收藏` 同一个入口，不再是一次多余的展开。
 * 文件、终端在会话头部，模型切换在输入卡里。
 */

import { useEffect, useRef, useState } from 'react';

import { loadConnectionForm } from '../lib/api';
import { t } from '../lib/i18n';
import { currentWindowMode } from '../lib/mode';
import { hostOf, narrowConnectionName } from '../lib/narrow-shell';
import { useStore } from '../store/useStore';
import { StatusPill } from './StatusPill';

export interface NarrowTopBarProps {
  onOpenMachines(): void;
  onDisconnect(): void;
  onOpenSettings(): void;
}

/** `⋯` 菜单 —— 同 `TopbarMoreMenu` 的交互（Esc / 点外面关闭），只服务于窄屏。 */
function NarrowMoreMenu({
  onOpenMachines,
  onDisconnect,
}: {
  onOpenMachines(): void;
  onDisconnect(): void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  const run = (action: () => void) => {
    setOpen(false);
    action();
  };

  return (
    <div className="screen-more-wrap" ref={rootRef}>
      <button
        type="button"
        className="screen-icon-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('app.more')}
        title={t('app.more')}
        data-testid="narrow-more"
        data-slot="more"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <>
          <button
            className="screen-menu-scrim"
            aria-label={t('app.more')}
            onClick={() => setOpen(false)}
          />
          <div className="screen-menu" role="menu" aria-label={t('app.more')}>
            <button
              type="button"
              role="menuitem"
              className="screen-menu-item"
              onClick={() => run(onOpenMachines)}
            >
              {t('app.moreMachine')}
            </button>
            <button
              type="button"
              role="menuitem"
              className="screen-menu-item is-danger"
              onClick={() => run(onDisconnect)}
            >
              {t('app.disconnectShort')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function NarrowTopBar({ onOpenMachines, onDisconnect, onOpenSettings }: NarrowTopBarProps) {
  const status = useStore((state) => state.status);
  const statusDetail = useStore((state) => state.statusDetail);
  const lastSeq = useStore((state) => state.lastSeq);
  const connectionMode = useStore((state) => state.connectionMode);
  const relayMachine = useStore((state) => state.relayMachine);
  const server = useStore((state) => state.server);
  const favoritesCount = useStore((state) => state.favorites.length);
  const setFavoritesOpen = useStore((state) => state.setFavoritesOpen);

  const windowMode = currentWindowMode();
  const form = typeof window === 'undefined' ? null : loadConnectionForm();
  const connection = narrowConnectionName({
    windowMode,
    connectionMode,
    relayMachine,
    directHost: form?.mode === 'direct' ? hostOf(form.baseUrl) : '',
    serverName: server?.name,
    workspace: server?.workspace,
  });
  const name = connection.name || t('narrow.connection.unknown');
  // The dot's label (`已连接` / `连接中` / …) is still spoken and shown on hover;
  // the visible row keeps just the dot plus the name.
  const statusTooltip = [t(`status.connection.${status}`), statusDetail, lastSeq ? `seq ${lastSeq}` : '']
    .filter(Boolean)
    .join(' · ');

  return (
    <header className="screen-topbar" data-testid="narrow-topbar" aria-label={t('narrow.aria')}>
      <div className="screen-status" data-slot="status">
        <StatusPill status={status} seq={lastSeq} detail={statusTooltip} />
      </div>
      <button
        type="button"
        className="screen-conn"
        data-slot="connection"
        data-testid="narrow-connection"
        data-connection-kind={connection.kind}
        title={t('narrow.connection.aria', { name })}
        aria-label={t('narrow.connection.aria', { name })}
        onClick={onOpenMachines}
      >
        <span className="screen-conn-name">{name}</span>
      </button>
      <span className="screen-spacer" />
      {/* T711: 收藏是顶栏上的一等入口（星标 + 数量），不再藏在 `⋯` 里。 */}
      <button
        type="button"
        className="screen-icon-btn"
        data-slot="favorites"
        data-testid="narrow-favorites"
        title={t('favorites.title')}
        aria-label={t('favorites.title')}
        onClick={() => setFavoritesOpen(true)}
      >
        <span aria-hidden="true">{favoritesCount > 0 ? '★' : '☆'}</span>
        {favoritesCount > 0 && (
          <span className="screen-icon-badge" data-testid="narrow-favorites-count">
            {favoritesCount}
          </span>
        )}
      </button>
      <NarrowMoreMenu onOpenMachines={onOpenMachines} onDisconnect={onDisconnect} />
      <button
        type="button"
        className="screen-icon-btn"
        data-slot="settings"
        data-testid="settings-open"
        title={t('settings.short')}
        aria-label={t('settings.title')}
        onClick={onOpenSettings}
      >
        <span aria-hidden="true">⚙</span>
      </button>
    </header>
  );
}
