import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { listenDesktop } from '../lib/desktop';
import { focusHostWindow, modeSwitchView } from '../lib/desktopMode';
import { t } from '../lib/i18n';
import { currentWindowMode, type WindowMode } from '../lib/mode';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { ChatView } from './ChatView';
import { FilePanel } from './FilePanel';
import { LangToggle } from './LangToggle';
import { ModeBadge } from './ModeBadge';
import { ModeSwitch } from './ModeSwitch';
import { ModelPicker } from './ModelPicker';
import { PermissionModal } from './PermissionModal';
import { RemoteSheet } from './RemoteSheet';
import { SessionList } from './SessionList';
import { StatusPill } from './StatusPill';
import { TerminalPanel } from './TerminalPanel';
import { ThemeToggle } from './ThemeToggle';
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
  // The layout itself owns plenty of `t()` copy (top bar, tabs, toasts); the
  // root App also subscribes, but re-rendering here keeps the shell in step even
  // if a parent ever memoises the route element.
  useLang();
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
  // `本机 | 远程` and the remote sheet. The switch never changes this window's
  // role (`docs/DESKTOP-MODES.md`); it opens the other window.
  const notify = useStore((state) => state.notify);
  const windowMode = currentWindowMode();
  const switchView = modeSwitchView(windowMode);
  const [remoteOpen, setRemoteOpen] = useState(false);

  // The tray's 「连接远程…」 lands here when a host window is open.
  useEffect(() => {
    let teardown: (() => void) | undefined;
    let alive = true;
    void listenDesktop('nini://remote-entry', () => setRemoteOpen(true)).then((off) => {
      if (alive) teardown = off;
      else off();
    });
    return () => {
      alive = false;
      teardown?.();
    };
  }, []);

  const pickMode = useCallback(
    async (target: WindowMode) => {
      if (!switchView || target === switchView.active) return;
      if (target === 'client') {
        setRemoteOpen(true);
        return;
      }
      const result = await focusHostWindow();
      if (!result.ok) {
        const detail = result.message.trim();
        notify(
          detail ? `${t('mode.switch.hostFailed')}${detail}` : t('mode.switch.hostFailed').trim(),
          'error',
        );
      }
    },
    [switchView, notify],
  );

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

  /**
   * Composer commands reach the layout through window events, because the
   * panel is owned here and `/files` must behave exactly like the top-bar
   * button (including the phone bottom sheet and the lazy terminal mount).
   */
  useEffect(() => {
    const onPanel = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (detail !== 'files' && detail !== 'terminal') return;
      cancelClose();
      if (detail === 'terminal') setTerminalMounted(true);
      setPanel(detail);
    };
    const onSessions = () => {
      if (window.matchMedia('(max-width: 1023.98px)').matches) setDrawerOpen(true);
      document.querySelector<HTMLElement>('.sessions')?.focus();
    };
    window.addEventListener('nini:open-panel', onPanel);
    window.addEventListener('nini:open-sessions', onSessions);
    return () => {
      window.removeEventListener('nini:open-panel', onPanel);
      window.removeEventListener('nini:open-sessions', onSessions);
    };
  }, [cancelClose]);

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
          aria-label={t('app.openSessions')}
          aria-expanded={drawerOpen}
          title={t('app.openSessions')}
          onClick={() => setDrawerOpen(true)}
        >
          <span aria-hidden="true">☰</span>
          <span className="topbar-menu-label" aria-hidden="true">
            {t('session.title')}
          </span>
        </button>
        <span className="topbar-title" title={activeSession?.title ?? t('app.openSessions')}>
          {activeSession?.title ?? t('app.noSession')}
        </span>
        <div className="workspace" title={server?.workspace ?? t('status.connection.idle')}>
          {server?.workspace ?? '—'}
        </div>
        <ModelPicker />
        <div className="topbar-panel-btns" role="group" aria-label={t('app.filesTerminal')}>
          <button
            type="button"
            className="panel-btn"
            aria-label={t('files.title')}
            aria-pressed={panel === 'files'}
            title={t('files.title')}
            onClick={() => openPanel('files')}
          >
            <span aria-hidden="true">▤</span>
          </button>
          <button
            type="button"
            className="panel-btn"
            aria-label={t('terminal.title')}
            aria-pressed={panel === 'terminal'}
            title={t('terminal.title')}
            onClick={() => openPanel('terminal')}
          >
            <span aria-hidden="true" className="panel-btn-glyph">
              &gt;_
            </span>
          </button>
        </div>
        <div className="topbar-right">
          {switchView && (
            <ModeSwitch
              active={switchView.active}
              onPick={(target) => void pickMode(target)}
            />
          )}
          <ModeBadge onConnectRemote={() => setRemoteOpen(true)} />
          {mode === 'mock' && (
            <span className="badge" title={t('app.mockBadgeTitle')}>
              mock
            </span>
          )}
          {connectionMode === 'relay' && (
            <span className="badge badge-relay" title={t('app.relayBadgeTitle')}>
              {t('status.relayBadge', { machine: relayMachine ?? t('app.relayPending') })}
            </span>
          )}
          <ThemeToggle />
          <LangToggle />
          <StatusPill status={status} seq={lastSeq} detail={statusDetail} />
          <div className="seg topbar-panel-toggle">
            <button
              type="button"
              className={clsx('seg-btn', panel === 'files' && 'is-active')}
              onClick={() => openPanel('files')}
            >
              {t('files.title')}
            </button>
            <button
              type="button"
              className={clsx('seg-btn', panel === 'terminal' && 'is-active')}
              onClick={() => openPanel('terminal')}
            >
              {t('terminal.title')}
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
            {t('app.disconnectShort')}
          </button>
        </div>
      </header>

      {relayBroken && (
        <div className="relay-alert" role="alert">
          <span>
            {t('app.relayAlert.before', {
              detail: statusDetail ? t('app.relayAlert.detail', { detail: statusDetail }) : '',
            })}
            <code>nini pair</code>
            {t('app.relayAlert.after')}
          </span>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              disconnect();
              navigate('/connect', { replace: true });
            }}
          >
            {t('app.repair')}
          </button>
        </div>
      )}

      <div className="main">
        {/* Kept mounted so the 180ms fade can play in both directions; below
            1024px the CSS makes it a fixed scrim, above it stays `display:none`. */}
        <div
          className={clsx('drawer-backdrop', drawerOpen && 'is-open')}
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
        <aside
          className={clsx('sessions', drawerOpen && 'is-open')}
          aria-label={t('app.openSessions')}
        >
          <SessionList onPick={() => setDrawerOpen(false)} onClose={() => setDrawerOpen(false)} />
        </aside>
        <main className="chat-col">
          <ChatView />
        </main>
        {panel !== null && (
          <>
            <div className="sheet-scrim" aria-hidden="true" onClick={closePanel} />
            <aside
              className={clsx('right-panel', closing && 'is-closing')}
              aria-label={t('app.filesTerminal')}
            >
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
                  {t('files.title')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={panel === 'terminal'}
                  className={clsx('tab', panel === 'terminal' && 'is-active')}
                  onClick={() => selectPanel('terminal')}
                >
                  {t('terminal.title')}
                </button>
                <span className="spacer" />
                <button
                  type="button"
                  className="icon-btn sheet-close"
                  title={t('app.collapsePanel')}
                  aria-label={t('app.collapsePanel')}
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
      <RemoteSheet open={remoteOpen} onClose={() => setRemoteOpen(false)} />
    </div>
  );
}
