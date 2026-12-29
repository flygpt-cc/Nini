import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { listenDesktop } from '../lib/desktop';
import { focusHostWindow, modeSwitchView } from '../lib/desktopMode';
import {
  DEFAULT_TAB,
  effectiveTab,
  NARROW_QUERY,
  tabFromQuery,
  tabQueryUrl,
  type TabId,
} from '../lib/bottom-tabs';
import { t } from '../lib/i18n';
import { currentWindowMode, type WindowMode } from '../lib/mode';
import {
  INITIAL_NARROW_SCREEN,
  nextScreenOnSessionChange,
  screenForView,
  showsNarrowChrome,
  type CreationScreen,
  type NarrowScreen,
} from '../lib/narrow-shell';
import { togglePanel, type PanelKind } from '../lib/panelTabs';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import { ChatView } from './ChatView';
import { BottomTabs } from './BottomTabs';
import { BrandMark } from './BrandMark';
import { ConsoleLogWindow } from './ConsoleLogWindow';
import { CreationPane } from './CreationPane';
import { EntertainmentPane } from './EntertainmentPane';
import { FavoritesWindow } from './FavoritesWindow';
import { GitCommitWindow } from './GitCommitWindow';
import { GitDiffWindow } from './GitDiffWindow';
import { GitFab } from './GitFab';
import { GitPanel } from './GitPanel';
import { FilePanel } from './FilePanel';
import { InsightsPage } from './InsightsPage';
import { LocalFileLinkProvider } from './LinkPreviewDialog';
import { MachineSwitcher, ModeBadge, type RemotePrefill } from './ModeBadge';
import { ModeSwitch } from './ModeSwitch';
import { NarrowTopBar } from './NarrowTopBar';
import { PermissionModal } from './PermissionModal';
import { RemoteSheet } from './RemoteSheet';
import { SessionList } from './SessionList';
import { StatusPill } from './StatusPill';
import { StoreBusyNotice } from './StoreBusyNotice';
import { TerminalPanel } from './TerminalPanel';
import { SettingsPage } from './SettingsPage';
import { FederatedSearchPage } from './FederatedSearchPage';
import { Toasts } from './Toasts';

type Panel = PanelKind;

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

/**
 * The `⋯` menu of the responsive top bar. Everything that does not fit at
 * 1024–1279 (theme/lang) or below 1024 (model/machine switching/disconnect) is
 * rendered here; which rows are *visible* is decided by the same `@media`
 * breakpoints in `index.css` (`more-item-mid` / `more-item-narrow`), so there
 * is no JS width measurement.
 *
 * 「文件 / 终端」 are **not** here any more: they are session-scoped tools and
 * live in the chat head (see `ChatView`), never in the global bar or its menu.
 */
function TopbarMoreMenu({
  onDisconnect,
  onOpenMachines,
}: {
  onDisconnect: () => void;
  onOpenMachines: () => void;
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

  return (
    <div className="more-wrap" ref={rootRef}>
      <button
        type="button"
        className="more-btn chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('app.more')}
        title={t('app.more')}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <>
          <button
            className="more-scrim"
            aria-label={t('app.more')}
            onClick={() => setOpen(false)}
          />
          <div className="more-menu" role="menu" aria-label={t('app.more')}>
            <button
              type="button"
              role="menuitem"
              className="more-item more-item-narrow more-link"
              onClick={() => {
                setOpen(false);
                onOpenMachines();
              }}
            >
              {t('app.moreMachine')}
            </button>
            <button
              type="button"
              role="menuitem"
              className="more-item more-item-narrow more-link is-danger"
              onClick={() => {
                setOpen(false);
                onDisconnect();
              }}
            >
              {t('app.disconnectShort')}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const RIGHT_WIDTH_KEY = 'nini.web.rightWidth';
const RIGHT_WIDTH_DEFAULT = 400;
const RIGHT_WIDTH_MIN = 300;

/** Keep the panel usable: at least the min, at most ~55% of the window. */
function clampRightWidth(width: number): number {
  const max =
    typeof window === 'undefined' ? 760 : Math.max(RIGHT_WIDTH_MIN, Math.min(760, window.innerWidth * 0.55));
  return Math.min(Math.max(Math.round(width), RIGHT_WIDTH_MIN), max);
}

export function AppLayout({ view = 'chat' }: { view?: 'chat' | 'insights' | 'settings' | 'search' } = {}) {
  const navigate = useNavigate();
  // The layout itself owns plenty of `t()` copy (top bar, tabs, toasts); the
  // root App also subscribes, but re-rendering here keeps the shell in step even
  // if a parent ever memoises the route element.
  useLang();
  const status = useStore((state) => state.status);
  const statusDetail = useStore((state) => state.statusDetail);
  const lastSeq = useStore((state) => state.lastSeq);
  const mode = useStore((state) => state.mode);
  const connectionMode = useStore((state) => state.connectionMode);
  const offline = useStore((state) => state.offline);
  const retryOffline = useStore((state) => state.retryOffline);
  const disconnect = useStore((state) => state.disconnect);
  const watchVisibility = useStore((state) => state.watchVisibility);
  const visible = useStore((state) => state.visible);
  const activeSessionId = useStore((state) => state.activeSessionId);
  const activeSession = useStore((state) =>
    state.activeSessionId ? state.sessions[state.activeSessionId] : undefined,
  );
  // ≥1024px keeps today's three-column desk (files open by default); phones and
  // tablets start on the conversation and open the sheet/overlay on demand.
  // The insights view is session-independent: it never opens the right panel.
  const [panel, setPanel] = useState<Panel | null>(() =>
    view !== 'chat'
      ? null
      : typeof window !== 'undefined' && window.matchMedia('(max-width: 1023.98px)').matches
        ? null
        : 'files',
  );
  const [closing, setClosing] = useState(false);
  /**
   * The right panel's width. Dragged from its left edge on a desk layout and
   * remembered; clamped so neither the conversation nor the panel can vanish.
   */
  const [rightWidth, setRightWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return RIGHT_WIDTH_DEFAULT;
    const saved = Number(window.localStorage.getItem(RIGHT_WIDTH_KEY));
    return clampRightWidth(Number.isFinite(saved) && saved > 0 ? saved : RIGHT_WIDTH_DEFAULT);
  });
  const rightDrag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  /** Terminal is mounted on first open and kept (see the right-body comment). */
  const [terminalMounted, setTerminalMounted] = useState(false);
  const isPhone = useMediaQuery(PHONE_QUERY);
  /**
   * §T659 底部三 tab（对话 / 娱乐 / 创作）。
   *
   * 只在窄屏（≤900px，与样式表里的 `@media (max-width: 900px)` 同一个断点）成立：
   * `effectiveTab` 在宽屏永远给回 对话，所以 ≥901px 时不渲染娱乐页、底栏也被 CSS
   * 隐藏，桌面布局与改动前一致。切换只是本地 state，不调 `navigate()`。
   *
   * T772：`?tab=entertainment` 是深链入口 —— 只在挂载时读一次（未知值回落
   * 对话），切换时用 `replaceState` 写回，不产生历史记录。
   */
  const [tab, setTab] = useState<TabId>(() =>
    typeof window === 'undefined' ? DEFAULT_TAB : tabFromQuery(window.location.search),
  );
  const isNarrow = useMediaQuery(NARROW_QUERY);
  const activeTab = effectiveTab(tab, isNarrow);
  /**
   * T772 娱乐 / T775 创作：只在窄屏、对话视图、且底栏选中该 tab 时现身。进入过
   * 就保持挂载（切回对话不拆掉正在进行的局 / 正在编辑的作品），只是用内联
   * `display:none` 藏起来 —— 与对话控制台「藏而不卸」同一口径。
   */
  const entertainmentActive = isNarrow && activeTab === 'entertainment' && view === 'chat';
  const [entertainmentMounted, setEntertainmentMounted] = useState(false);
  const [entertainmentDetail, setEntertainmentDetail] = useState(false);
  useEffect(() => {
    if (entertainmentActive) setEntertainmentMounted(true);
  }, [entertainmentActive]);
  const creationActive = isNarrow && activeTab === 'creation' && view === 'chat';
  const [creationMounted, setCreationMounted] = useState(false);
  const [creationScreen, setCreationScreen] = useState<CreationScreen>('home');
  useEffect(() => {
    if (creationActive) setCreationMounted(true);
  }, [creationActive]);
  const changeTab = useCallback(
    (next: TabId) => {
      setTab(next);
      if (typeof window === 'undefined') return;
      try {
        window.history.replaceState(window.history.state, '', tabQueryUrl(window.location.href, next));
      } catch {
        /* a replaceState failure must not break switching */
      }
    },
    [],
  );
  const hideConsole = entertainmentActive || creationActive;
  /**
   * §T661 窄屏外壳：会话列表 ↔ 对话 的**两屏**（不是并排两栏，也不是抽屉压在
   * 主区上面）。T822 ①：落地在**列表屏** —— 窄屏打开就是会话列表，商店把上次
   * 的 `activeSessionId` 恢复了也不进对话屏（进对话永远是显式动作：点行 /
   * 本地搜索选中 / 新建成功）。「‹ 会话」从对话屏回列表。
   *
   * 宽屏不消费这一格：`data-narrow` 不渲染、窄屏组件也不渲染，桌面 DOM 与
   * 改动前逐字相同。
   */
  const [narrowScreen, setNarrowScreen] = useState<NarrowScreen>(INITIAL_NARROW_SCREEN);
  /**
   * 宽 → 窄拖拽是**一次重新落地**（T822 ①）：只在 `false → true` 的那一次把
   * 屏幕放回列表，之后用户在窄屏里的点击不会被 effect 抢回去。
   * `/settings`、`/insights` 不用特判：它们是整页视图，`screenForView()` 永远
   * 把它们映射到对话栏渲染，屏幕栈停在哪一屏改变不了它们的位置。
   */
  const wasNarrow = useRef(isNarrow);
  useEffect(() => {
    if (isNarrow && !wasNarrow.current) setNarrowScreen(INITIAL_NARROW_SCREEN);
    wasNarrow.current = isNarrow;
  }, [isNarrow]);
  const previousActiveId = useRef<string | null>(activeSessionId ?? null);
  useEffect(() => {
    const previous = previousActiveId.current;
    previousActiveId.current = activeSessionId ?? null;
    setNarrowScreen((current) =>
      nextScreenOnSessionChange({
        current,
        activeId: activeSessionId ?? null,
        previousId: previous,
      }),
    );
  }, [activeSessionId]);
  /** 设置 / 洞察这类整页渲染在 `.chat-col` 里，所以它们永远落在对话屏。 */
  const activeScreen = screenForView(view, narrowScreen);
  /**
   * §T661（2026-12-11 17:29）：窄屏顶栏与底部 tab 只在**列表页**出现 —— 对话 /
   * 娱乐首页 / 创作三个列表页；进了对话、娱乐对局（T772）、`/settings`、
   * `/insights` 这类详情页就收起来。
   * 桌面不消费它：`BottomTabs` 的写法是 `!isNarrow || chrome`，宽屏照旧渲染
   * （由 CSS `display:none`），DOM 与改动前逐字相同。
   */
  const narrowChrome = showsNarrowChrome(
    view,
    activeScreen,
    activeTab,
    entertainmentDetail ? 'run' : 'home',
    creationScreen,
  );
  /**
   * 「打开会话列表」在两种外壳里是同一个意图，落点不同：
   * ≥901 是左栏/抽屉（`drawerOpen`）；≤900 是列表那一屏。顶栏的 `☰` 在窄屏被
   * 收起，但 `nini:open-sessions`（`/sessions` 命令、⌘K）仍会走到这里。
   */
  useEffect(() => {
    if (isNarrow && drawerOpen) setNarrowScreen('list');
  }, [drawerOpen, isNarrow]);
  // The dragged width only applies to the desk layout: below 1024px the panel is
  // a sheet/overlay with its own width, and an inline width would break it.
  const isDesk = useMediaQuery('(min-width: 1024px)');
  const closeTimer = useRef<number | null>(null);
  // `本机 | 远程` and the remote sheet. The switch never changes this window's
  // role (`docs/DESKTOP-MODES.md`); it opens the other window.
  const notify = useStore((state) => state.notify);
  const windowMode = currentWindowMode();
  const switchView = modeSwitchView(windowMode);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remotePrefill, setRemotePrefill] = useState<RemotePrefill | null>(null);
  /** 「远程机器」: the way back to an already-paired/open remote. */
  const [machinesOpen, setMachinesOpen] = useState(false);
  // T658 — Settings is a page (`/settings`), not a modal. The composer's
  // `/theme` command lands here on the appearance section.
  const settingsPath = mode === 'mock' ? '/settings?mock=1' : '/settings';
  const openSettings = useCallback(
    (tab?: string) => {
      if (!tab) {
        navigate(settingsPath);
        return;
      }
      const separator = settingsPath.includes('?') ? '&' : '?';
      navigate(`${settingsPath}${separator}tab=${tab}`);
    },
    [navigate, settingsPath],
  );
  useEffect(() => {
    const open = () => openSettings('appearance');
    window.addEventListener('nini:open-appearance', open);
    return () => window.removeEventListener('nini:open-appearance', open);
  }, [openSettings]);
  const favoritesCount = useStore((state) => state.favorites.length);
  const setFavoritesOpen = useStore((state) => state.setFavoritesOpen);

  /**
   * The git ball/window live at the layout level, so the probe that decides
   * whether they exist must too (2026-12-10 修复：远程窗口会话页没有浮球).
   *
   * It used to be `GitChip`'s `useEffect` — a chip that only exists inside the
   * composer. The ball is laid out here rather than inside the composer (see
   * `<GitFab />` below), so any surface without a composer (the insights view)
   * or any moment before the composer's effect ran answered "no ball" for a
   * probe nobody had sent; on a client (remote) window the probe itself could
   * also fire before the relay route was up and be remembered as "no git"
   * forever.
   *
   * `transport` is a dependency on purpose: a probe asked for before the
   * connection exists is repeated as soon as it lands (the store remembers the
   * request in the meantime and single-flights, so this costs one call).
   */
  const probeGit = useStore((state) => state.probeGit);
  const projects = useStore((state) => state.projects);
  const selectedProject = useStore((state) => state.selectedProject);
  const server = useStore((state) => state.server);
  const gitSessionId = activeSession?.id ?? null;
  /**
   * T1365 — 新建会话状态（`ChatView` 是 `AgentLaunch`）没有 active session，
   * 但桌面 git 浮球仍应出现：选中项目的目录优先，其次工作区，作为 `?root=`
   * 探测目标；在新建会话页切换项目时，这个值变化会触发重新探测。
   */
  const selectedProjectPath = selectedProject
    ? (projects?.find((item) => item.id === selectedProject)?.path ?? '')
    : '';
  const gitNewSessionRoot = selectedProjectPath.trim() || server?.workspace?.trim() || null;
  const transport = useStore((state) => state.transport);
  useEffect(() => {
    void probeGit(gitSessionId, gitSessionId ? null : gitNewSessionRoot);
    // `transport` / `visible` / `gitNewSessionRoot` are dependencies on purpose:
    // a probe asked for before the connection exists (or while the page was
    // hidden, where it sends nothing) is repeated as soon as the
    // connection/foreground lands; a project switch in the new-session screen
    // re-probes the new directory. The store single-flights and caches, so this
    // still costs one request per host+target.
  }, [probeGit, gitSessionId, gitNewSessionRoot, transport, visible]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setRightWidth((current) => clampRightWidth(current));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /** Drag the divider on the panel's left edge (desktop only, in flow). */
  const beginRightResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    rightDrag.current = { pointer: event.pointerId, x: event.clientX, width: rightWidth };
    const move = (moveEvent: PointerEvent) => {
      const drag = rightDrag.current;
      if (!drag || drag.pointer !== moveEvent.pointerId) return;
      // Dragging left grows the panel (the divider is on its left edge).
      setRightWidth(clampRightWidth(drag.width - (moveEvent.clientX - drag.x)));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      rightDrag.current = null;
      setRightWidth((current) => {
        try {
          window.localStorage.setItem(RIGHT_WIDTH_KEY, String(current));
        } catch {
          /* a full quota must not break dragging */
        }
        return current;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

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
        // Not the empty pairing form: the machine switcher lists open and
        // paired remotes first, so 本机 → 远程 can land back on the same one.
        setMachinesOpen(true);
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

  const openPairingForm = useCallback((prefill?: RemotePrefill) => {
    setMachinesOpen(false);
    setRemotePrefill(prefill ?? null);
    setRemoteOpen(true);
  }, []);

  const closeRemoteSheet = useCallback(() => {
    setRemoteOpen(false);
    setRemotePrefill(null);
  }, []);

  const disconnectNow = useCallback(() => {
    if (!window.confirm(t('app.disconnectConfirm'))) return;
    disconnect();
    navigate('/connect', { replace: true });
  }, [disconnect, navigate]);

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

  /**
   * §T661 窄屏两屏的导航。选中会话 = 进对话屏（并收起 901–1023 的抽屉）；
   * 「‹ 会话」= 回列表屏；列表头部的 `×` 也是「回对话」（同一个函数，窄屏所有
   * 「关闭列表」的路径只有这一个实现）。
   *
   * **换屏不卸载任何东西**：`.chat-col` / `.sessions` 只是被 `visibility: hidden`
   * 藏起来（见 index.css 的 900px 块），所以列表的滚动位置、筛选和选中态都还在。
   */
  const pickSession = useCallback(() => {
    setDrawerOpen(false);
    if (isNarrow) setNarrowScreen('chat');
  }, [isNarrow]);

  /**
   * T986 — **not a pure no-op**, even though it is idempotent on the screen
   * state: besides switching to the list screen it always clears `drawerOpen`
   * and calls `closePanel()`. Calling it while already on the list *with a
   * panel open* therefore closes that panel. It must only be wired to the
   * visible `‹ 会话` control on the chat screen (`ChatView` renders it only
   * when narrow); e2e guards use `ON_NARROW_CHAT_SCREEN` (visibility +
   * `data-narrow === 'chat'`), never existence alone. Do not add an early
   * return here — that would hide real screen-state bugs.
   */
  const backToList = useCallback(() => {
    setNarrowScreen('list');
    setDrawerOpen(false);
    closePanel();
  }, [closePanel]);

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

  /** Session-head tabs and the composer commands share this one toggle rule. */
  const openPanel = (next: Panel) => {
    cancelClose();
    if (next === 'terminal') setTerminalMounted(true);
    setPanel((current) => togglePanel(current, next));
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
   * panel is owned here and `/files` must behave exactly like the chat-head
   * tab (including the phone bottom sheet and the lazy terminal mount).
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
      // §T661：窄屏回列表屏；901–1023 仍是原来的抽屉。
      if (isNarrow) setNarrowScreen('list');
      else if (window.matchMedia('(max-width: 1023.98px)').matches) setDrawerOpen(true);
      document.querySelector<HTMLElement>('.sessions')?.focus();
    };
    window.addEventListener('nini:open-panel', onPanel);
    window.addEventListener('nini:open-sessions', onSessions);
    return () => {
      window.removeEventListener('nini:open-panel', onPanel);
      window.removeEventListener('nini:open-sessions', onSessions);
    };
  }, [cancelClose, isNarrow]);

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
  // At 1024–1279 the `seq` text folds into the status dot's tooltip; keeping it
  // in the title at every width is harmless and keyboard/screen-reader honest.
  const statusTooltip = [
    t(`status.connection.${status}`),
    statusDetail,
    lastSeq ? `seq ${lastSeq}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <LocalFileLinkProvider>
    <div
      className={clsx('shell', panel !== null && 'has-panel')}
      data-panel={panel ?? 'none'}
      data-visibility={visible ? 'visible' : 'hidden'}
      // §T661：只有窄屏才写这一格（`list` / `chat`），宽屏不渲染 → 桌面 DOM 与
      // 改动前逐字相同。CSS 用 `.shell[data-narrow] …` 把 `.main` 变成两屏栈。
      data-narrow={isNarrow ? activeScreen : undefined}
    >
      {/* §T661 窄屏顶栏：● + 连接名 + ⋯ + ⚙，只在列表页渲染（对话 / 设置 /
          洞察这类详情页没有顶栏，返回在各页自己的头部）。宽屏完全不渲染；
          桌面那一条 `.topbar` 在 ≤900 由 CSS 收起。 */}
      {isNarrow && narrowChrome && (
        <NarrowTopBar
          onOpenMachines={() => setMachinesOpen(true)}
          onDisconnect={disconnectNow}
          onOpenSettings={() => openSettings()}
        />
      )}
      <header className="topbar">
        <div className="brand">
          <BrandMark size="sm" />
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
        <span
          className="topbar-title"
          title={
            view === 'insights'
              ? t('insights.title')
              : view === 'settings'
                ? t('settings.title')
                : view === 'search'
                  ? t('search.federated.title')
                  : (activeSession?.title ?? t('app.openSessions'))
          }
        >
          {view === 'insights'
            ? t('insights.title')
            : view === 'settings'
              ? t('settings.title')
              : view === 'search'
                ? t('search.federated.title')
                : (activeSession?.title ?? t('app.noSession'))}
        </span>

        {/* identity: role switch + one merged identity chip (no duplicate badges) */}
        <div className="topbar-group topbar-identity">
          {switchView && (
            <ModeSwitch active={switchView.active} onPick={(target) => void pickMode(target)} />
          )}
          <ModeBadge onOpenMachines={() => setMachinesOpen(true)} />
          {mode === 'mock' && (
            <span className="badge" title={t('app.mockBadgeTitle')}>
              mock
            </span>
          )}
        </div>

        {/* session state: connection dot + seq (seq text only ≥1280) */}
        <div className="topbar-group topbar-status">
          <StatusPill status={status} seq={lastSeq} detail={statusTooltip} />
        </div>

        {/* actions */}
        <div className="topbar-group topbar-actions">
          <button
            type="button"
            className="btn small ghost topbar-disconnect"
            onClick={disconnectNow}
          >
            {t('app.disconnectShort')}
          </button>
          <button
            type="button"
            className="btn small ghost topbar-favorites"
            data-testid="favorites-open"
            title={t('favorites.title')}
            onClick={() => setFavoritesOpen(true)}
          >
            ★ {t('favorites.short')}
            {favoritesCount > 0 && <span className="topbar-badge">{favoritesCount}</span>}
          </button>
          <TopbarMoreMenu
            onDisconnect={disconnectNow}
            onOpenMachines={() => setMachinesOpen(true)}
          />
          <button
            type="button"
            className="btn small ghost topbar-settings"
            data-testid="settings-open"
            title={t('settings.short')}
            onClick={() => openSettings()}
          >
            ⚙ {t('settings.short')}
          </button>
        </div>
      </header>

      {/* P1 离线只读模式: bootstrap 失败但本地层有缓存行 → 控制台留在本地列表/
          正文上，顶部说明覆盖范围并提供显式重试（绝不自动循环重试）。 */}
      {offline && (
        <div className="relay-alert offline-alert" role="status" data-testid="offline-banner">
          <span>
            {t('app.offlineBanner.title')} · {t('app.offlineBanner.detail')}
          </span>
          <button
            type="button"
            className="btn small"
            data-testid="offline-retry"
            onClick={() => void retryOffline()}
          >
            {t('app.offlineBanner.retry')}
          </button>
          <button
            type="button"
            className="btn small ghost"
            data-testid="offline-switch"
            onClick={() => {
              disconnect();
              navigate('/connect', { replace: true });
            }}
          >
            {t('app.offlineBanner.switch')}
          </button>
        </div>
      )}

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

      <div className="main" style={hideConsole ? { display: 'none' } : undefined}>
        {/* Kept mounted so the 180ms fade can play in both directions; below
            1024px the CSS makes it a fixed scrim, above it stays `display:none`. */}
        <div
          className={clsx('drawer-backdrop', drawerOpen && 'is-open')}
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
        <aside
          // ≤900 时 `is-open` 表示「列表那一屏在前面」——两条打开路径（抽屉 /
          // 列表屏）共用一个状态，老选择器（`.sessions.is-open`）也不会说谎。
          className={clsx(
            'sessions',
            (drawerOpen || (isNarrow && activeScreen === 'list')) && 'is-open',
          )}
          aria-label={t('app.openSessions')}
        >
          <SessionList onPick={pickSession} onClose={pickSession} />
        </aside>
        <main className="chat-col">
          {view === 'insights' ? (
            <InsightsPage />
          ) : view === 'settings' ? (
            <SettingsPage onOpenPairing={() => openPairingForm()} />
          ) : view === 'search' ? (
            <FederatedSearchPage />
          ) : (
            <ChatView
              panel={panel}
              onPanel={openPanel}
              // 窄屏详情页没有顶栏，返回在会话头部（`‹ 会话`）；宽屏不渲染该节点。
              onBack={isNarrow ? backToList : undefined}
            />
          )}
        </main>
        {view === 'chat' && panel !== null && (
          <>
            <div className="sheet-scrim" aria-hidden="true" onClick={closePanel} />
            <aside
              className={clsx('right-panel', closing && 'is-closing')}
              style={isDesk ? { width: rightWidth } : undefined}
              aria-label={t('app.filesTerminal')}
            >
              <div
                className="right-resize"
                role="separator"
                aria-orientation="vertical"
                aria-label={t('app.resizePanel')}
                onPointerDown={beginRightResize}
                data-testid="right-resize"
              />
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

      {/* §T772 娱乐：真正的首页 / 成本确认 / 对局。窄屏且挂载过才在 DOM 里；
          切回对话时只是 `display:none`（不拆掉正在进行的局），宽屏整颗不渲染 ——
          桌面 DOM 一个节点都不多。 */}
      {isNarrow && entertainmentMounted && (
        <EntertainmentPane active={entertainmentActive} onDetailChange={setEntertainmentDetail} />
      )}

      {/* §T775 创作：我的作品 / 新建 / 进行中 / 详情。窄屏且挂载过才在 DOM 里；
          切回对话只是 `display:none`（不拆掉正在写的那一章），宽屏整颗不渲染 ——
          桌面 DOM 一个节点都不多。对话的控制台仍然挂在上面（`display: none`），
          所以切回来会话与滚动位置都还在。 */}
      {isNarrow && creationMounted && (
        <CreationPane active={creationActive} onScreenChange={setCreationScreen} />
      )}

      {/* 三 tab：窄屏只在列表页出现（详情页没有导航，T661）；宽屏照旧渲染，
          由 CSS 收起 —— `!isNarrow ||` 保证桌面 DOM 一个节点都不少。 */}
      {(!isNarrow || narrowChrome) && <BottomTabs active={activeTab} onChange={changeTab} />}

      <PermissionModal />
      <ConsoleLogWindow />
      <GitPanel />
      {/* §T709 git 浮球：宽屏照旧常驻；**窄屏只在会话详情页**出现。
          判据是 `view`（路由视图）**加** `activeScreen`（两屏栈的当前屏）**加**
          `activeTab`（T772：`?tab=entertainment` 深链进来时 `activeScreen` 还是
          默认的 `chat`，只看前两项会让球浮在游戏上）。
          `screenForView()` 把 `/settings`、`/insights`、`/search` 也映射成 `chat`
          （它们复用 `.chat-col`），所以只看 `activeScreen === 'chat'` 会让那三页出球；
          反过来只看 `view` 会在「对话列表那一屏」出球。娱乐 / 创作不是对话详情：
          那里没有球。
          窄屏列表页与这三个整页视图**整颗不渲染**（不是 `display:none`），不压行、
          不挡点击；探测照旧由上面的 `probeGit` effect 按当前会话发一次（缓存 + 单飞），
          不是这里的渲染分支在额外发请求。宽屏 `!isNarrow` 直接放行 —— 桌面 DOM 一个
          节点都不少。`GitFab` 自己的 `if (!probe?.isRoot) return null;` 不变：会话 cwd
          必须就是仓库根（子目录会话本来就没有球）。 */}
      {(!isNarrow || (activeTab === 'chat' && view === 'chat' && activeScreen === 'chat')) && (
        <GitFab />
      )}
      <GitDiffWindow />
      <GitCommitWindow />
      <FavoritesWindow />
      <StoreBusyNotice />
      <Toasts />
      <MachineSwitcher
        open={machinesOpen}
        onClose={() => setMachinesOpen(false)}
        onOpenPairing={openPairingForm}
      />
      <RemoteSheet open={remoteOpen} onClose={closeRemoteSheet} prefill={remotePrefill} />
    </div>
    </LocalFileLinkProvider>
  );
}
