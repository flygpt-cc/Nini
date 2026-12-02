import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useStore } from '../store/useStore';
import { ChatView } from './ChatView';
import { FilePanel } from './FilePanel';
import { ModelPicker } from './ModelPicker';
import { PermissionModal } from './PermissionModal';
import { SessionList } from './SessionList';
import { StatusPill } from './StatusPill';
import { TerminalPanel } from './TerminalPanel';
import { Toasts } from './Toasts';

type Panel = 'files' | 'terminal';

/** Phone breakpoint — mirrors the `@media (max-width: 767px)` block in index.css. */
const PHONE_QUERY = '(max-width: 767px)';
const SHEET_CLOSE_MS = 200;

/** Tiny `matchMedia` subscription (no UI library, no layout thrash). */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia(query);
    const update = () => setMatches(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [query]);
  return matches;
}

export function AppLayout() {
  const navigate = useNavigate();
  const status = useStore((state) => state.status);
  const statusDetail = useStore((state) => state.statusDetail);
  const server = useStore((state) => state.server);
  const lastSeq = useStore((state) => state.lastSeq);
  const mode = useStore((state) => state.mode);
  const connectionMode = useStore((state) => state.connectionMode);
  const relayMachine = useStore((state) => state.relayMachine);
  const disconnect = useStore((state) => state.disconnect);
  const watchVisibility = useStore((state) => state.watchVisibility);
  const visible = useStore((state) => state.visible);
  const activeSession = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  // ≥1024px keeps today's three-column desk (files open by default); phones and
  // tablets start on the conversation and open the sheet/overlay on demand.
  const [panel, setPanel] = useState<Panel | null>(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1023.98px)').matches
      ? null
      : 'files',
  );
  const [closing, setClosing] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  /** Terminal is mounted on first open and kept (see the right-body comment). */
  const [terminalMounted, setTerminalMounted] = useState(false);
  const isPhone = useMediaQuery(PHONE_QUERY);
  const closeTimer = useRef<number | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setClosing(false);
  }, []);

  /**
   * Desktop collapses immediately (unchanged behaviour). The phone sheet plays
   * its 200ms exit animation first; `prefers-reduced-motion` skips both.
   */
  const closePanel = useCallback(() => {
    if (!isPhone || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setPanel(null);
      setClosing(false);
      return;
    }
    setClosing(true);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setPanel(null);
      setClosing(false);
    }, SHEET_CLOSE_MS);
  }, [isPhone]);

  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  // Background = silence: close the WS, drop in-flight reads, pause CSS
  // animations/timers. Foreground reconnects from `lastSeq` and refreshes the
  // two visible panels. Installed here because the console is the only screen
  // that owns a live connection.
  useEffect(() => watchVisibility(), [watchVisibility]);

  const openPanel = (next: Panel) => {
    cancelClose();
    if (next === 'terminal') setTerminalMounted(true);
    setPanel((current) => (current === next ? null : next));
  };
  const selectPanel = (next: Panel) => {
    cancelClose();
    if (next === 'terminal') setTerminalMounted(true);
    setPanel(next);
  };

  // A drawer only exists below 1024px; never leave it open across a resize.
  useEffect(() => {
    if (!window.matchMedia('(max-width: 1023.98px)').matches) setDrawerOpen(false);
  }, [isPhone]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  const relayBroken =
    connectionMode === 'relay' && (status === 'error' || status === 'disconnected');

  return (
    <div
      className={clsx('shell', panel !== null && 'has-panel')}
      data-panel={panel ?? 'none'}
      data-visibility={visible ? 'visible' : 'hidden'}
    >
      <header className="topbar">
        <div className="brand">
          <span className="logo-mark sm">n</span>
          <span className="brand-name">Nini</span>
        </div>
        <button
          type="button"
          className="topbar-menu"
          aria-label="打开会话列表"
          aria-expanded={drawerOpen}
          title="会话列表"
          onClick={() => setDrawerOpen(true)}
        >
          <span aria-hidden="true">☰</span>
          <span className="topbar-menu-label" aria-hidden="true">
            会话
          </span>
        </button>
        <span className="topbar-title" title={activeSession?.title ?? '会话列表'}>
          {activeSession?.title ?? '未选择会话'}
        </span>
        <div className="workspace" title={server?.workspace ?? '未连接'}>
          {server?.workspace ?? '—'}
        </div>
        <ModelPicker />
        <div className="topbar-panel-btns" role="group" aria-label="文件与终端">
          <button
            type="button"
            className="panel-btn"
            aria-label="文件"
            aria-pressed={panel === 'files'}
            title="文件"
            onClick={() => openPanel('files')}
          >
            <span aria-hidden="true">▤</span>
          </button>
          <button
            type="button"
            className="panel-btn"
            aria-label="终端"
            aria-pressed={panel === 'terminal'}
            title="终端"
            onClick={() => openPanel('terminal')}
          >
            <span aria-hidden="true" className="panel-btn-glyph">
              &gt;_
            </span>
          </button>
        </div>
        <div className="topbar-right">
          {mode === 'mock' && (
            <span className="badge" title="内置假数据，不连接后端">
              mock
            </span>
          )}
          {connectionMode === 'relay' && (
            <span className="badge badge-relay" title="事件流与全部 REST 调用都经 relay 桥接">
              中继 · {relayMachine ?? '配对中'}
            </span>
          )}
          <StatusPill status={status} seq={lastSeq} detail={statusDetail} />
          <div className="seg topbar-panel-toggle">
            <button
              type="button"
              className={clsx('seg-btn', panel === 'files' && 'is-active')}
              onClick={() => openPanel('files')}
            >
              文件
            </button>
            <button
              type="button"
              className={clsx('seg-btn', panel === 'terminal' && 'is-active')}
              onClick={() => openPanel('terminal')}
            >
              终端
            </button>
          </div>
          <button
            type="button"
            className="btn small ghost topbar-disconnect"
            onClick={() => {
              disconnect();
              navigate('/connect', { replace: true });
            }}
          >
            断开
          </button>
        </div>
      </header>

      {relayBroken && (
        <div className="relay-alert" role="alert">
          <span>
            中继连接已断开{statusDetail ? `：${statusDetail}` : ''}
            。重试会自动重连；如果配对码已过期， 请回 service 侧重新 <code>nini pair</code>。
          </span>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              disconnect();
              navigate('/connect', { replace: true });
            }}
          >
            重新配对
          </button>
        </div>
      )}

      <div className="main">
        {drawerOpen && (
          <div
            className="drawer-backdrop"
            aria-hidden="true"
            onClick={() => setDrawerOpen(false)}
          />
        )}
        <aside className={clsx('sessions', drawerOpen && 'is-open')} aria-label="会话列表">
          <SessionList onPick={() => setDrawerOpen(false)} onClose={() => setDrawerOpen(false)} />
        </aside>
        <main className="chat-col">
          <ChatView />
        </main>
        {panel !== null && (
          <>
            <div className="sheet-scrim" aria-hidden="true" onClick={closePanel} />
            <aside className={clsx('right-panel', closing && 'is-closing')} aria-label="文件与终端">
              <div className="sheet-grab" aria-hidden="true">
                <span className="sheet-grab-bar" />
              </div>
              <div className="right-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={panel === 'files'}
                  className={clsx('tab', panel === 'files' && 'is-active')}
                  onClick={() => selectPanel('files')}
                >
                  文件
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={panel === 'terminal'}
                  className={clsx('tab', panel === 'terminal' && 'is-active')}
                  onClick={() => selectPanel('terminal')}
                >
                  终端
                </button>
                <span className="spacer" />
                <button
                  type="button"
                  className="icon-btn sheet-close"
                  title="收起面板"
                  aria-label="收起面板"
                  onClick={closePanel}
                >
                  ×
                </button>
              </div>
              <div className="right-body">
                <div className={clsx('pane', panel !== 'files' && 'is-hidden')}>
                  <FilePanel />
                </div>
                <div className={clsx('pane', panel !== 'terminal' && 'is-hidden')}>
                  {/* Sticky lazy mount: the terminal is created the first time
                      the user opens it (no PTY/WS on cold load) and then kept,
                      so switching tabs does not tear down the xterm/PTY. */}
                  {terminalMounted && <TerminalPanel />}
                </div>
              </div>
            </aside>
          </>
        )}
      </div>

      <PermissionModal />
      <Toasts />
    </div>
  );
}
