import clsx from 'clsx';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { formatClock } from '../lib/format';
import { hasSessionAgentCap } from '../lib/agentCaps';
import { SessionReplicaBadge } from './CopyMark';
import { t } from '../lib/i18n';
import { hasInsightsCapability } from '../lib/insights';
import { canSelectProject, sessionProjectLabel } from '../lib/projects';
import { canCreateSession, effectiveSourceNote } from '../lib/sessionCreate';
import {
  actionsMenuHeight,
  actionsMenuSide,
  menuKeyIntent,
  nextMenuItemIndex,
} from '../lib/sessionActionsMenu';
import { canUseAgentFilter, effectiveAgentFilter } from '../lib/sessionAgentFilter';
import { countStoredHosts, currentHostsStorageKey } from '../lib/hostsStorage';
import { showsFederatedSidebarEntry } from '../lib/federatedOpen';
import {
  filterSessions,
  groupSessionList,
  isPinnedSession,
  projectNameOf,
} from '../lib/sessionGroups';
import { sessionListPlaceholder } from '../lib/sessionListPlaceholder';
import { localSyncNotice, type LocalSyncNotice } from '../lib/localSync';
import {
  childElapsedMs,
  formatSpan,
  hasOverflowChildren,
  inlineChildList,
  isSubagentSession,
  statusDotClass,
  subagentCopy,
  subagentSummaryOf,
  type SubagentChild,
  type SubagentSummary,
} from '../lib/sessions';
import type { Session } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';
import '../styles/session-actions.css';
import { AgentSelect } from './AgentPicker';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { PinIcon } from './PinIcon';
import { ProjectSelect } from './ProjectSelect';
import { SessionDeleteDialog } from './SessionDeleteDialog';
import { SessionFilters } from './SessionFilters';
import { SessionLocalSearch } from './SessionLocalSearch';
import { SessionRenameDialog } from './SessionRenameDialog';
import { SubagentSheet, useSubagentIndex } from './SubagentSheet';

/** Load the next page when the list is this close to the bottom. */
const LOAD_MORE_THRESHOLD_PX = 120;

/**
 * T656 — the first-paint skeleton. Three rows, the same rhythm as a real row
 * (title line + meta line), so the sidebar never draws a spinner and never
 * jumps when the first page lands. Only shown when there is no snapshot at all.
 */
const SESSION_SKELETON_ROWS = ['a', 'b', 'c'] as const;

/** Three rising bars: the insights board, drawn inline (no new dependency). */
function InsightsIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <rect x="1.5" y="9" width="3" height="5.5" rx="1" />
      <rect x="6.5" y="5" width="3" height="9.5" rx="1" />
      <rect x="11.5" y="1.5" width="3" height="13" rx="1" />
    </svg>
  );
}

/**
 * T654: the offline-cache line under an empty/search-empty list.
 *
 * It renders only when the local database actually holds at least one synced
 * conversation (`localSyncNotice` returns `null` otherwise), so the copy can
 * never claim `0`. The second line is the important one for 「搜不到」: it says
 * the search window is the synced subset, not the whole history.
 */
function LocalSyncLine({ notice }: { notice: LocalSyncNotice }) {
  return (
    <p className="session-local-sync" data-testid="session-local-sync">
      <span>{notice.count}</span>
      {notice.offline && (
        <span className="session-local-sync-hint" data-testid="session-local-offline">
          {notice.offline}
        </span>
      )}
    </p>
  );
}

/**
 * The one session timeline, shared by the desktop sidebar and the phone drawer
 * (`docs/PROJECTS.md` → “Session lists and the timeline”).
 *
 * State machine:
 *   - data: the store owns `sessions` + `sessionOrder` (30-row pages, keyset
 *     cursor); this component only renders and *asks* for the next page when
 *     the scroll container reaches the bottom.
 *   - search: local, instant, loaded rows only. While `hasMore` is true the
 *     search box says older rows still need a load.
 *   - delete: dialog is the only path; `⋯` (the row's single action entry) opens
 *     a `role="menu"` with 置顶 / 重命名 / 删除, each item carrying a `title`.
 */
export function SessionList({
  onPick,
  onClose,
}: {
  /** Called after a session is selected (the phone drawer closes itself). */
  onPick?: () => void;
  /** Drawer-only close affordance; omitted on the desktop sidebar. */
  onClose?: () => void;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const onInsights = pathname === '/insights';
  const onSearch = pathname === '/search';
  const isMock = useStore((state) => state.mode === 'mock');
  // Carry `?mock=1` across internal navigation: the guarded shell treats a
  // missing mock flag *and* no saved connection as "not connected".
  const chatPath = isMock ? '/?mock=1' : '/';
  const insightsPath = isMock ? '/insights?mock=1' : '/insights';
  const searchPath = isMock ? '/search?mock=1' : '/search';
  /**
   * T686 — 侧栏「搜索所有主机」入口的条数。清单来自 `lib/hosts`（一台机器 =
   * 一条 `HostEntry`，不是 token、不是 client）。**只**决定入口是否挂载：
   * 0/1 台 → `showsFederatedSidebarEntry` 为假 → 条件渲染出 0 个 DOM 节点
   * （单机侧栏与改动前逐节点相同）。
   */
  const [hostCount, setHostCount] = useState(0);
  const sessions = useStore((state) => state.sessions);
  const order = useStore((state) => state.sessionOrder);
  const pinnedIds = useStore((state) => state.pinnedIds);
  const activeId = useStore((state) => state.activeSessionId);
  // T696 §4.3: the deferred switch (B3) highlights the target row immediately —
  // this is the *only* consumer of `pendingSessionId`; content never reads it.
  const pendingId = useStore((state) => state.pendingSessionId);
  const selectSession = useStore((state) => state.selectSession);
  const newSession = useStore((state) => state.newSession);
  const deleteSession = useStore((state) => state.deleteSession);
  const renameSession = useStore((state) => state.renameSession);
  const setSessionPinned = useStore((state) => state.setSessionPinned);
  const loadMoreSessions = useStore((state) => state.loadMoreSessions);
  const hasMore = useStore((state) => state.sessionHasMore);
  const loadingMore = useStore((state) => state.loadingMoreSessions);
  const loadError = useStore((state) => state.sessionLoadError);
  // 首屏是否已经落地（成功或失败）。**不是** `loadingMore` 的别名：
  // 用户原话「首次进入要有加载状态，不要直接显示空列表状态」。
  const hydrated = useStore((state) => state.sessionsHydrated);
  const status = useStore((state) => state.status);
  // T654: 「本地已同步 N 个会话」 — the offline cache subset, so an empty
  // search is never mistaken for 「这个会话不存在」.
  const localSync = useStore((state) => state.localSync);
  const localNotice = localSyncNotice({ synced: localSync?.sessions ?? 0, connected: status === 'connected' });
  const server = useStore((state) => state.server);
  const connectionMode = useStore((state) => state.connectionMode);
  const agents = useStore((state) => state.agents);
  const connected = status === 'connected';
  // T656: offline and nothing cached — a sentence instead of a skeleton that
  // would spin forever. `localNotice` (when it exists) already says more.
  const offlineNotice = connected ? null : t('session.local.unsynced');
  // Filters: both dropdowns live **under the search box** (`SessionFilters`).
  // The empty state below needs to know whether something is filtering, so the
  // copy can say 「该过滤条件下没有会话」 instead of 「还没有会话」.
  const selectedProject = useStore((state) => state.selectedProject);
  const selectProject = useStore((state) => state.selectProject);
  const agentFilter = useStore((state) => state.agentFilter);
  const selectAgentFilter = useStore((state) => state.selectAgentFilter);
  // Contract gate: a daemon without the capability never advertises the entry
  // (a direct `/insights` visit still renders the "unsupported" state).
  const canInsights = hasInsightsCapability(server?.capabilities);
  // Labels (`今天` / `昨天`) are copy, so a language switch must re-render them.
  useLang();

  /**
   * T686 — 读一次清单条数。**不 import `hosts.ts`**：只从 `hostsStorage` 读键、
   * 数一次 JSON（那是个 boot 安全的小模块），所以侧栏不会把注册表模块拽进
   * boot（ADR §6.1 M-3 / `check-hosts-boot-budget.mjs` #7a/#7b/#7c）。依赖
   * `pathname`：在设置页加了/删了主机再回到列表时立刻重读。
   */
  useEffect(() => {
    let raw: string | null;
    try {
      raw = window.localStorage.getItem(currentHostsStorageKey());
    } catch {
      raw = null;
    }
    setHostCount(countStoredHosts(raw));
  }, [pathname]);
  const showFederatedSearch = showsFederatedSidebarEntry(hostCount);

  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [query, setQuery] = useState('');
  /**
   * 行尾 `⋯` 的下拉菜单：哪个会话的菜单开着（`null` = 都关着）。
   * 菜单是**唯一**的行内操作入口（置顶 / 重命名 / 删除都在里面）。
   */
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  /** 菜单朝下还是朝上（打开时按滚动区剩余空间量一次，见 `toggleActions`）。 */
  const [actionsUp, setActionsUp] = useState(false);
  /** 打开菜单的那个 `⋯`：弹窗定位的 anchor，也是关闭后焦点要回去的地方。 */
  const actionsTriggerRef = useRef<HTMLButtonElement | null>(null);
  /**
   * T1368 — 会话行右键快捷菜单（置顶 / 重命名 / 删除）。
   * 与 `⋯` 菜单互斥：同一时刻只允许一个菜单在 DOM 里（testid 也不重复）。
   */
  const [contextMenu, setContextMenu] = useState<{
    session: Session;
    x: number;
    y: number;
    anchor: HTMLElement;
  } | null>(null);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  /** Tab 离开菜单时不要抢回焦点（浏览器要把焦点交给下一个控件）。 */
  const skipActionsRestoreRef = useRef(false);
  /** The row awaiting the second confirmation (the dialog is the only way in). */
  const [pending, setPending] = useState<Session | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Contract §35: the row being renamed (the dialog is the only entry). */
  const [renaming, setRenaming] = useState<Session | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  /** Element that opened the dialog; focus goes back there on cancel. */
  const triggerRef = useRef<HTMLElement | null>(null);

  /* ------------------------------------------------------ `⋯` 行操作菜单 */
  // 行尾只有一个入口，所以「菜单关掉」的路径很多（Esc / Tab / 点菜单外 / 选中项 /
  // 打开删除或重命名弹窗）；统一走 `closeActions`，焦点回收只有一处实现。
  const closeActions = useCallback(() => setActionsFor(null), []);

  /**
   * 开关某一行的菜单。顺手决定朝上还是朝下：`.session-scroll` 是 `overflow-y:
   * auto` 的滚动容器，最后几行的菜单朝下会被裁掉，所以量一次行下方到容器底边的
   * 空间，交给 `actionsMenuSide`（lib/sessionActionsMenu.ts）判断。
   */
  const toggleActions = (session: Session, trigger: HTMLButtonElement) => {
    // 右键菜单和 `⋯` 菜单互斥：打开一个先关另一个。
    setContextMenu(null);
    if (actionsFor === session.id) {
      closeActions();
      return;
    }
    const row = trigger.getBoundingClientRect();
    const scroller = trigger.closest('.session-scroll');
    const floor = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
    // 按较高的触屏尺寸估算：桌面菜单更矮，所以只会更安全。
    setActionsUp(actionsMenuSide(floor - row.bottom, actionsMenuHeight(true)) === 'up');
    // 弹窗（删除 / 重命名）与「关闭后焦点回到 ⋯」都以这个按钮为锚点。
    actionsTriggerRef.current = trigger;
    setActionsFor(session.id);
  };

  /**
   * 菜单的键盘与可达性契约。原生 `<button role="menuitem">` 已经负责 Enter /
   * Space 激活和 Tab 顺序，这里只补三件浏览器不管的事：
   *   - 打开时焦点落到第一项，Esc 关闭，↑/↓ 环状移动；
   *   - Tab：菜单关掉、焦点交给浏览器（`skipActionsRestoreRef` 别抢回来）；
   *   - 点菜单外关闭；关闭后焦点回到 `⋯`，除非这次关闭已经把焦点交给了弹窗。
   */
  useEffect(() => {
    if (!actionsFor) return;
    const menu = actionsMenuRef.current;
    const trigger = actionsTriggerRef.current;
    const items = () =>
      Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const frame = window.requestAnimationFrame(() => items()[0]?.focus());

    const onKeyDown = (event: KeyboardEvent) => {
      const intent = menuKeyIntent(event.key);
      if (intent.kind === 'none') return; // Enter / Space 归按钮自己
      if (intent.kind === 'close') {
        event.preventDefault();
        // 捕获阶段抢在抽屉自己的 Esc（AppLayout）之前：Esc 只关菜单，
        // 不连抽屉一起关掉。
        event.stopPropagation();
        closeActions();
        return;
      }
      if (intent.kind === 'leave') {
        skipActionsRestoreRef.current = true;
        closeActions();
        return;
      }
      const list = items();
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
      // 点入口本身由按钮的 onClick 做开关，这里放过，否则会「关了又开」。
      if (trigger?.contains(target)) return;
      closeActions();
    };

    // 两处都用捕获阶段：Esc 要早于 AppLayout 的抽屉监听，菜单外的 pointerdown
    // 要早于行的 click（否则点另一行会「先关菜单再选中」的顺序被打乱）。
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      const skip = skipActionsRestoreRef.current;
      skipActionsRestoreRef.current = false;
      // 焦点「悬空」才回收：打开弹窗时弹窗自己会抢焦点（它在本轮 commit 的
      // 效应里 focus），那种情况下不要把焦点拽回 `⋯`。
      const active = document.activeElement;
      const stranded = !active || active === document.body || Boolean(menu?.contains(active));
      if (!skip && stranded && trigger?.isConnected) trigger.focus();
    };
  }, [actionsFor, closeActions]);

  /* --------------------------------------------------- sub-session folding */
  const transport = useStore((state) => state.transport);
  // Raw-row index (see SubagentSheet.tsx): the store's parsed `Session` drops
  // `parent_id` / `subagent_summary`, so the fold reads them from the same page.
  const subagentIndex = useSubagentIndex(transport);
  /** Which parents have their inline list open. */
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  /** The sheet: parent + the summary it opened with (stable per open). */
  const [sheet, setSheet] = useState<{
    parent: Session;
    summary: SubagentSummary | null;
    childId: string | null;
  } | null>(null);

  const sorted = useMemo(
    () =>
      order
        .map((id) => sessions[id])
        .filter((session): session is Session => Boolean(session))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    [order, sessions],
  );

  // Contract §32: the pin block is its own list (the service keeps those rows
  // out of the paged `items`). Rendering both is what makes a session pinned on
  // another client visible before its page was ever loaded.
  const pinnedRows = useMemo(
    () =>
      pinnedIds.map((id) => sessions[id]).filter((session): session is Session => Boolean(session)),
    [pinnedIds, sessions],
  );

  // A sub-session never becomes a timeline row. Two belts: the raw index (a
  // service that has not started filtering `/api/sessions` yet) and the row's
  // own fields (true once the store keeps them).
  const roots = useMemo(
    () =>
      sorted.filter(
        (session) => !subagentIndex.childIds.has(session.id) && !isSubagentSession(session),
      ),
    [sorted, subagentIndex],
  );
  // A pin is an explicit user decision: it survives folding even when the row
  // happens to be a sub-session, so the pin block never loses what was pinned.
  const pinnedRoots = pinnedRows;

  // One stable summary object per parent (the sheet uses it as an effect dep).
  const summaries = useMemo(() => {
    const map = new Map(subagentIndex.summaries);
    for (const row of [...roots, ...pinnedRoots]) {
      if (map.has(row.id)) continue;
      const summary = subagentSummaryOf(row);
      if (summary) map.set(row.id, summary);
    }
    return map;
  }, [subagentIndex, roots, pinnedRoots]);
  const copy = subagentCopy();

  /** Inline row meta: the elapsed span; the tool count is its own cell. */
  const inlineSpan = (child: SubagentChild): string => {
    const elapsed = childElapsedMs(child);
    return elapsed === null ? '' : formatSpan(elapsed);
  };

  const openSheet = (parent: Session, summary: SubagentSummary | null, childId: string | null) => {
    setActionsFor(null);
    setContextMenu(null);
    setSheet({ parent, summary, childId });
  };
  const canPin = connected && Boolean(server?.capabilities?.includes('sessions.pin'));
  // Contract §35: an older daemon does not advertise renaming — hide the entry
  // instead of showing a button that would 501.
  const canRename = connected && Boolean(server?.capabilities?.includes('sessions.rename'));
  // ADR-0006: the bits above are the daemon union. A row also needs its own
  // agent to declare the bit (unknown agent / no catalogue ⇒ keep visible).
  const rowCanPin = (session: Session): boolean =>
    canPin && hasSessionAgentCap(agents, session, 'sessions.pin');
  const rowCanRename = (session: Session): boolean =>
    canRename && hasSessionAgentCap(agents, session, 'sessions.rename');

  const searching = query.trim().length > 0;
  // "A filter is on" — the project pick is only a filter when this client may
  // **select** a project (`projects.select`; T818), and the agent pick only when
  // the catalogue can vouch for the id; otherwise nothing was filtered and
  // 「还没有会话」 is right.
  const agentFilterActive =
    canUseAgentFilter(server?.effective) && Boolean(effectiveAgentFilter(agents, agentFilter));
  const filtersActive =
    (Boolean(selectedProject) &&
      canSelectProject(server?.capabilities, server?.effective, connectionMode)) ||
    agentFilterActive;
  const clearFilters = async () => {
    if (selectedProject) await selectProject(null);
    if (agentFilterActive) await selectAgentFilter(null);
  };
  // Search filters both halves; the group builder then removes any id that the
  // service listed twice and lifts >50 overflow pins into the pin group.
  const shownPinned = filterSessions(pinnedRoots, query);
  const shown = filterSessions(roots, query);
  // Recomputed every render: cheap for ≤ a few hundred rows, and the day
  // boundary (plus a language switch) is always current.
  const groups = groupSessionList({ pinned: shownPinned, items: shown });
  const loadedCount = new Set([...roots, ...pinnedRoots].map((session) => session.id)).size;
  /**
   * 「没有行可画时画什么」的唯一判定（`lib/sessionListPlaceholder.ts`，有单测）：
   *  - 首屏请求还在飞 ⇒ `loading`（`sessionsHydrated === false` 且连接仍在），
   *    **不画**空态；
   *  - 请求完成且确实 0 条 ⇒ `empty`；
   *  - 搜索 / 过滤筛空了 ⇒ 各自的空态文案。
   * 这里绝不用 `loadingMore` 判断首屏：它只说明「更旧的一页在拉」。
   */
  const placeholder = sessionListPlaceholder({
    rowCount: groups.length,
    // 断线了就没有「首屏在飞」这回事：那时该显示原来的空态而不是转圈。
    firstPageInFlight:
      !hydrated && status !== 'error' && status !== 'disconnected' && status !== 'idle',
    searching,
    filtersActive,
  });

  const create = async () => {
    const before = useStore.getState().activeSessionId;
    await newSession(title);
    const after = useStore.getState().activeSessionId;
    setTitle('');
    setCreating(false);
    // 新建成功会选中新会话。窄屏的 screen 栈不靠「id 变了」去抢屏幕（水合也会改
    // id），所以这里显式走一次 `onPick`：列表 → 对话（T661）。
    if (after && after !== before) onPick?.();
  };

  const scrollToLoadMore = useCallback(
    (element: HTMLElement) => {
      // After a failure the retry row owns the next attempt: scrolling must not
      // hammer the service (and must not hide the row the user needs to tap).
      if (!hasMore || loadingMore || loadError) return;
      if (
        element.scrollTop + element.clientHeight >=
        element.scrollHeight - LOAD_MORE_THRESHOLD_PX
      ) {
        setActionsFor(null);
        void loadMoreSessions();
      }
    },
    [hasMore, loadingMore, loadError, loadMoreSessions],
  );

  const openDelete = (session: Session, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setDeleteError(null);
    setDeleting(false);
    setPending(session);
  };

  const closeDelete = useCallback(() => {
    setPending(null);
    setDeleteError(null);
    setDeleting(false);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    // The row may be gone after a successful delete; only refocus a live node.
    if (trigger && document.body.contains(trigger)) trigger.focus();
  }, []);

  const confirmDelete = async () => {
    if (!pending || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    const outcome = await deleteSession(pending.id);
    if (outcome.ok) {
      closeDelete();
      return;
    }
    // Keep the dialog open with a readable line; nothing was deleted.
    setDeleting(false);
    setDeleteError(t('session.deleteFailed', { message: outcome.message ?? outcome.code ?? '' }));
  };

  /* ------------------------------------------------- contract §35: rename */

  const openRename = (session: Session, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setRenameError(null);
    setRenameSaving(false);
    setRenaming(session);
  };

  const closeRename = useCallback(() => {
    setRenaming(null);
    setRenameError(null);
    setRenameSaving(false);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger && document.body.contains(trigger)) trigger.focus();
  }, []);

  /**
   * The store updates the row optimistically and rolls it back on failure; the
   * dialog only reports the failure in place (the toast is the store's).
   */
  const confirmRename = async (title: string) => {
    if (!renaming || renameSaving) return;
    setRenameSaving(true);
    setRenameError(null);
    const outcome = await renameSession(renaming.id, title);
    if (outcome.ok) {
      closeRename();
      return;
    }
    setRenameSaving(false);
    setRenameError(t('session.renameFailed', { message: outcome.message ?? outcome.code ?? '' }));
  };

  // T818: the footer's project is another project marker — no `projects.select`,
  // no name (the row markers below use the same rule).
  const canPickProject = canSelectProject(server?.capabilities, server?.effective, connectionMode);
  const canCreate = canCreateSession(server?.capabilities, server?.effective, connectionMode);
  const project = canPickProject ? (projectNameOf(server?.workspace) ?? '—') : null;
  const model = server?.model || '—';
  const sourceNote = effectiveSourceNote(server?.effective);

  /* ------------------------------------------- T1368 会话行右键快捷菜单 */
  // 菜单项与 `⋯` 菜单完全同源：置顶看 rowCanPin、重命名看 rowCanRename，
  // 删除始终可点；区别只是入口是行的 onContextMenu 而不是 `⋯` 按钮。
  const contextItems: ContextMenuItem[] = [];
  if (contextMenu) {
    const target = sessions[contextMenu.session.id] ?? contextMenu.session;
    const title = target.title;
    const pinnedNow = isPinnedSession(target);
    if (rowCanPin(target)) {
      contextItems.push({
        label: pinnedNow ? t('session.unpin') : t('session.pin'),
        icon: <PinIcon filled={pinnedNow} size={13} />,
        title: pinnedNow ? t('session.unpinAria', { title }) : t('session.pinAria', { title }),
        ariaLabel: pinnedNow ? t('session.unpinAria', { title }) : t('session.pinAria', { title }),
        testId: `context-session-pin-${target.id}`,
        onSelect: () => void setSessionPinned(target.id, !pinnedNow),
      });
    }
    if (rowCanRename(target)) {
      contextItems.push({
        label: t('session.rename'),
        glyph: '✎',
        title: t('session.renameAria', { title }),
        ariaLabel: t('session.renameAria', { title }),
        testId: `context-session-rename-${target.id}`,
        onSelect: () => openRename(target, contextMenu.anchor),
      });
    }
    contextItems.push({
      label: t('session.delete'),
      glyph: '⌫',
      danger: true,
      title: t('session.deleteAria', { title }),
      ariaLabel: t('session.deleteAria', { title }),
      testId: `context-session-delete-${target.id}`,
      onSelect: () => openDelete(target, contextMenu.anchor),
    });
  }

  return (
    <div className="session-list">
      <header className="session-list-head">
        <span className="session-mark" aria-hidden="true">
          n
        </span>
        <span className="session-head-title">{t('session.title')}</span>
        <span className="session-count" aria-label={t('session.count', { n: loadedCount })}>
          {loadedCount}
          {hasMore ? '+' : ''}
        </span>
        <span className="spacer" />
        {/* T818: gated by `sessions.create` (not `sessions.list`). A denied
            guest gets no entry at all: a disabled button would only explain a
            permission they cannot change from here. */}
        {canCreate && (
          <button
            type="button"
            className="icon-btn session-add"
            title={t('action.newSession')}
            aria-label={t('action.newSession')}
            data-testid="session-new"
            disabled={!connected}
            onClick={() => setCreating((value) => !value)}
          >
            +
          </button>
        )}
        {onClose && (
          <button
            type="button"
            className="icon-btn session-drawer-close"
            title={t('session.collapse')}
            aria-label={t('session.collapse')}
            onClick={onClose}
          >
            ×
          </button>
        )}
      </header>

      {(canInsights || onInsights) && (
        <button
          type="button"
          className={clsx('session-insights-link', onInsights && 'is-active')}
          title={onInsights ? t('insights.back') : t('insights.entry')}
          aria-current={onInsights ? 'page' : undefined}
          data-testid="session-insights-link"
          onClick={() => {
            setActionsFor(null);
            navigate(onInsights ? chatPath : insightsPath);
            onPick?.();
          }}
        >
          <span className="session-insights-icon" aria-hidden="true">
            {onInsights ? '←' : <InsightsIcon />}
          </span>
          <span>{onInsights ? t('insights.back') : t('insights.entry')}</span>
        </button>
      )}

      {/* T686 — 多台机器才有的入口（`hostCount >= 2` 才挂载；0/1 台一个节点都不加）。
          宽屏侧栏与窄屏「列表那一屏」是同一个 `SessionList`，所以两边同时生效，
          不需要再往 `NarrowTopBar` 里塞一份。 */}
      {showFederatedSearch && (
        <button
          type="button"
          className={clsx('session-insights-link', 'session-federated-link', onSearch && 'is-active')}
          title={t('search.federated.title')}
          aria-current={onSearch ? 'page' : undefined}
          data-testid="session-federated-search"
          data-host-count={hostCount}
          onClick={() => {
            setActionsFor(null);
            navigate(onSearch ? chatPath : searchPath);
            onPick?.();
          }}
        >
          <span className="session-insights-icon" aria-hidden="true">
            ⌕
          </span>
          <span>{t('search.federated.sidebarEntry', { count: hostCount })}</span>
        </button>
      )}

      <div className="session-search">
        <input
          type="text"
          value={query}
          className="session-search-input"
          placeholder={t('session.search.placeholder')}
          aria-label={t('session.search.placeholder')}
          data-testid="session-search"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setQuery('');
              event.currentTarget.blur();
            }
          }}
        />
        {searching && (
          <button
            type="button"
            className="session-search-clear"
            aria-label={t('session.search.clear')}
            data-testid="session-search-clear"
            onClick={() => setQuery('')}
          >
            ×
          </button>
        )}
      </div>

      {/* Both filters (项目 / Agent) sit **under** the search box; the old
          above-search project switcher is gone. Each dropdown is capability
          gated inside, so an older daemon renders only what it can serve. */}
      <SessionFilters />

      {/* T651: local message search over the **synced subset**, plus the
          「联网搜索全部」 entry point. Renders nothing without a local layer. */}
      <SessionLocalSearch query={query} onPick={onPick} />

      {searching && hasMore && (
        <p className="session-search-hint" data-testid="session-search-hint">
          {t('session.search.hint')}
        </p>
      )}

      {creating && canCreate && (
        <div className="session-create">
          {/* T818: the picker is always available (Nini first), and the row
              only exists when `sessions.create` is allowed. */}
          <AgentSelect id="session-create-agent" />
          {/* T1362: the new session's project — same control/gate as the filter
              row; hidden entirely without `projects.select`. */}
          <ProjectSelect id="session-create-project" testId="session-create-project-trigger" />
          <input
            autoFocus
            value={title}
            placeholder={t('session.newTitle')}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void create();
              if (event.key === 'Escape') setCreating(false);
            }}
          />
          <button type="button" className="btn small primary" onClick={() => void create()}>
            {t('action.create')}
          </button>
        </div>
      )}

      {/* The scroller sits inside its own positioning box so the 「加载更多」
          spinner can be an **overlay** instead of a row: a spinner row inside
          `overflow-y: auto` changes `scrollHeight` the moment a page starts,
          which is what 用户 2026-12-11 报的「触发加载更多，画面闪动」.
          An overlay never touches the scroll content, so `scrollTop` /
          `scrollHeight` are identical before and after `loadingMore`. */}
      <div className="session-scroll-wrap">
        {/* T708 — 窄屏没有底部状态条（`.session-footer` 在 ≤900 整条 `display:none`），
            所以「这一页还在拉」的反馈不能只靠 footer 里那个小圆点。这里在列表的
            定位盒里放**同一个** `session-sync-indicator`（同一套脉冲点视觉）：
            窄屏 `position: absolute` 挂在列表右上角（overlay，不参与布局、不改
            `scrollHeight`，T656 的「画面不闪」契约不变），宽屏 `display: none`。
            section 之外那条 footer 仍是桌面唯一的那一个，DOM 与文案都没动。 */}
        <span
          className={clsx('session-sync-indicator', 'session-narrow-sync', loadingMore && 'is-busy')}
          data-testid="session-narrow-loading"
          data-busy={loadingMore ? 'true' : 'false'}
          aria-hidden={!loadingMore}
        >
          <span
            className="session-sync-dot"
            role="status"
            aria-live="polite"
            aria-label={t('session.sync.loading')}
            title={t('session.sync.loading')}
          />
        </span>
        <div
          className="session-scroll"
          data-testid="session-scroll"
          onScroll={(event) => scrollToLoadMore(event.currentTarget)}
        >
          {placeholder === 'loading' && (
            // T656：首屏还没读到（本地快照 / 数据库 / 网络都还没有行）时给轻量
            // 骨架行，**不是**整行 spinner：骨架不遮布局、高度与真实行一致，
            // 第一页一落地就换成真行。有快照时这条分支根本不会出现。
            <div
              className="session-skeleton"
              role="status"
              aria-busy="true"
              aria-label={t('common.loading')}
              data-testid="session-list-loading"
            >
              {SESSION_SKELETON_ROWS.map((row, index) => (
                <div
                  key={row}
                  className={clsx('session-skeleton-row', index % 3 === 2 && 'is-short')}
                  data-testid="session-skeleton-row"
                  aria-hidden="true"
                />
              ))}
            </div>
          )}

          {placeholder === 'search-empty' && (
            <div className="session-search-empty" data-testid="session-search-empty">
              <p>{t('session.search.empty')}</p>
              {localNotice ? (
                <LocalSyncLine notice={localNotice} />
              ) : offlineNotice ? (
                <p className="session-local-sync" data-testid="session-offline-unsynced">
                  {offlineNotice}
                </p>
              ) : null}
            </div>
          )}

          {placeholder === 'filter-empty' && (
            // A filter is on and this page came back empty: say *that*, never
            // 「还没有会话」 — the user has sessions, just not under this scope.
            <div className="session-empty" data-testid="session-filter-empty">
              <span className="session-empty-mark" aria-hidden="true">
                n
              </span>
              <p>{t('session.filter.empty')}</p>
              <button
                type="button"
                className="btn small ghost"
                data-testid="session-filter-clear"
                onClick={() => void clearFilters()}
              >
                {t('session.filter.clearAll')}
              </button>
            </div>
          )}

          {placeholder === 'empty' && (
            <div className="session-empty" data-testid="session-empty">
              <span className="session-empty-mark" aria-hidden="true">
                n
              </span>
              <p>{t('session.empty')}</p>
              {localNotice ? (
                <LocalSyncLine notice={localNotice} />
              ) : offlineNotice ? (
                <p className="session-local-sync" data-testid="session-offline-unsynced">
                  {offlineNotice}
                </p>
              ) : null}
              {canCreate && <AgentSelect id="session-empty-agent" />}
              {canCreate && (
                <button
                  type="button"
                  className="btn small primary"
                  disabled={!connected}
                  onClick={() => setCreating(true)}
                >
                  {t('action.newSession')}
                </button>
              )}
            </div>
          )}

          {groups.map((group) => (
            <section className="session-group" key={group.key} data-group={group.key}>
              <h2 className="session-group-head">
                <span>{group.label}</span>
              </h2>
              <ul className="session-items">
                {group.items.map((session) => {
                  const sessionProject = sessionProjectLabel(
                    session,
                    server?.capabilities,
                    server?.effective,
                    connectionMode,
                  );
                  const pinned = isPinnedSession(session);
                  const active = session.id === activeId || session.id === pendingId;
                  const rowPin = rowCanPin(session);
                  const rowRename = rowCanRename(session);
                  const summary = hasSessionAgentCap(agents, session, 'sessions.subagents')
                    ? (summaries.get(session.id) ?? null)
                    : null;
                  const unfoldedHere = Boolean(unfolded[session.id]);
                  const inlineChildren = summary ? inlineChildList(summary) : [];
                  return (
                    <Fragment key={session.id}>
                      <li
                        className={clsx(
                          'session-row',
                          active && 'is-active',
                          actionsFor === session.id && 'is-actions',
                        )}
                        data-session-id={session.id}
                        data-pinned={pinned ? 'true' : undefined}
                        data-can-rename={rowRename ? 'true' : undefined}
                        data-subagents={summary ? summary.total : undefined}
                        onContextMenu={(event) => {
                          // T1368：桌面端右键 = 快捷操作。必须拦住 WebView 原生菜单，
                          // 也不让事件冒泡到列表/父容器再开第二个菜单。
                          event.preventDefault();
                          event.stopPropagation();
                          closeActions();
                          const main = event.currentTarget.querySelector<HTMLElement>('.session-item');
                          setContextMenu({
                            session,
                            x: event.clientX,
                            y: event.clientY,
                            anchor: main ?? event.currentTarget,
                          });
                        }}
                      >
                        <button
                          type="button"
                          className={clsx('session-item', active && 'is-active')}
                          aria-current={active ? 'true' : undefined}
                          onClick={() => {
                            void selectSession(session.id);
                            onPick?.();
                          }}
                        >
                          <span className="session-title" title={session.title}>
                            {pinned && (
                              <span className="session-pin" aria-hidden="true">
                                <PinIcon filled size={11} />
                              </span>
                            )}
                            {isSubagentSession(session) ? '↳ ' : ''}
                            {session.title}
                          </span>
                          <span className="session-meta">
                            {/* T730：本地副本 pill 放在 meta 行**第一个**位 ——
                                标题仍是单行省略号，390 下挤压的是可省略的项目名，
                                不会把标题挤断。 */}
                            <SessionReplicaBadge session={session} />
                            <span
                              className={clsx('dot', `dot-${session.status}`)}
                              aria-hidden="true"
                            />
                            <span className="session-time">{formatClock(session.updated_at)}</span>
                            {sessionProject && (
                              <span className="session-project">{sessionProject}</span>
                            )}
                          </span>
                        </button>
                        {/* 行尾只有一个入口：置顶 / 重命名 / 删除都收进这个菜单
                          （用户 2026-12-10 原话「操作图标统一收起变成 tooltip 下拉」）。
                          每一项都是真正的 `<button role="menuitem">`，所以
                          Enter / Space / Tab 走浏览器原生语义；`title` 与
                          `aria-label` 就是需求里的 tooltip。 */}
                        <button
                          type="button"
                          className="session-action session-dots"
                          title={t('session.actions')}
                          aria-label={t('session.actions')}
                          aria-haspopup="menu"
                          aria-expanded={actionsFor === session.id}
                          data-testid={`session-actions-${session.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggleActions(session, event.currentTarget);
                          }}
                        >
                          ⋯
                        </button>
                        {actionsFor === session.id && (
                          <div
                            ref={actionsMenuRef}
                            className="session-actions-menu"
                            role="menu"
                            aria-label={t('session.actions')}
                            data-side={actionsUp ? 'up' : 'down'}
                            data-testid={`session-actions-menu-${session.id}`}
                            onClick={(event) => event.stopPropagation()}
                          >
                            {rowPin && (
                              <button
                                type="button"
                                role="menuitem"
                                className="session-actions-item"
                                title={
                                  pinned
                                    ? t('session.unpinAria', { title: session.title })
                                    : t('session.pinAria', { title: session.title })
                                }
                                aria-label={
                                  pinned
                                    ? t('session.unpinAria', { title: session.title })
                                    : t('session.pinAria', { title: session.title })
                                }
                                data-testid={`session-pin-${session.id}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  closeActions();
                                  void setSessionPinned(session.id, !pinned);
                                }}
                              >
                                <span className="session-actions-glyph" aria-hidden="true">
                                  <PinIcon filled={pinned} size={13} />
                                </span>
                                <span>{pinned ? t('session.unpin') : t('session.pin')}</span>
                              </button>
                            )}
                            {rowRename && (
                              <button
                                type="button"
                                role="menuitem"
                                className="session-actions-item"
                                title={t('session.renameAria', { title: session.title })}
                                aria-label={t('session.renameAria', { title: session.title })}
                                data-testid={`session-rename-${session.id}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  const anchor = actionsTriggerRef.current;
                                  closeActions();
                                  // 锚点必须是 `⋯` 而不是菜单项：菜单马上卸载，
                                  // 弹窗按这个元素定位，焦点也回到它。
                                  openRename(session, anchor ?? event.currentTarget);
                                }}
                              >
                                <span className="session-actions-glyph" aria-hidden="true">
                                  ✎
                                </span>
                                <span>{t('session.rename')}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              role="menuitem"
                              className="session-actions-item is-danger"
                              title={t('session.deleteAria', { title: session.title })}
                              aria-label={t('session.deleteAria', { title: session.title })}
                              data-testid={`session-delete-${session.id}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                const anchor = actionsTriggerRef.current;
                                closeActions();
                                openDelete(session, anchor ?? event.currentTarget);
                              }}
                            >
                              <span className="session-actions-glyph" aria-hidden="true">
                                ⌫
                              </span>
                              <span>{t('session.delete')}</span>
                            </button>
                          </div>
                        )}
                      </li>
                      {summary && (
                        <li
                          className="session-subagents"
                          data-testid={`session-subagents-${session.id}`}
                          data-subagent-parent={session.id}
                        >
                          <button
                            type="button"
                            className={clsx('subagent-fold-toggle', unfoldedHere && 'is-open')}
                            aria-expanded={unfoldedHere}
                            aria-label={copy.badgeAria(summary.total, summary.running)}
                            data-testid={`session-subagents-toggle-${session.id}`}
                            onClick={() =>
                              setUnfolded((current) => ({
                                ...current,
                                [session.id]: !current[session.id],
                              }))
                            }
                          >
                            <span className="subagent-fold-caret" aria-hidden="true">
                              {unfoldedHere ? '▾' : '▸'}
                            </span>
                            <span className="subagent-fold-label">{copy.badge(summary.total)}</span>
                            {summary.running > 0 && (
                              <span className="subagent-fold-running">
                                {summary.running} {copy.status('running')}
                              </span>
                            )}
                          </button>
                          {unfoldedHere && (
                            <ul
                              className="subagent-inline"
                              aria-label={copy.inlineListAria(session.title)}
                            >
                              {inlineChildren.map((child) => (
                                <li key={child.id}>
                                  <button
                                    type="button"
                                    className="subagent-inline-item"
                                    data-testid={`subagent-inline-${child.id}`}
                                    title={`${session.title} › ${child.label} · ${copy.meta(child)}`}
                                    onClick={() => openSheet(session, summary, child.id)}
                                  >
                                    <span
                                      className={clsx('dot', statusDotClass(child.status))}
                                      aria-hidden="true"
                                    />
                                    <span className="subagent-inline-label">{child.label}</span>
                                    <span className="subagent-inline-meta">
                                      {inlineSpan(child)}
                                    </span>
                                    <span
                                      className="subagent-inline-tools"
                                      title={copy.meta(child)}
                                    >
                                      ⚙{child.tool_calls}
                                    </span>
                                  </button>
                                </li>
                              ))}
                              {hasOverflowChildren(summary) && (
                                <li>
                                  <button
                                    type="button"
                                    className="subagent-inline-all"
                                    data-testid={`subagent-viewall-${session.id}`}
                                    onClick={() => openSheet(session, summary, null)}
                                  >
                                    {copy.viewAll(summary.total)}
                                  </button>
                                </li>
                              )}
                            </ul>
                          )}
                        </li>
                      )}
                    </Fragment>
                  );
                })}
              </ul>
            </section>
          ))}

          {!loadingMore && loadError && (
            <div className="session-retry" role="alert" data-testid="session-retry">
              <span>{t('session.loadFailed')}</span>
              {/* T730 / §v2.1-3「可能不是最新」的保守失败：这一页没读到，就不
                  可能知道「完整往返里少了谁」，所以已有的副本标记也可能过期。
                  纯派生（`sessionLoadError` 已在 store 里），不落库、不加状态字段。 */}
              <span className="session-retry-hint" data-testid="session-replica-maybe-stale">
                {t('session.loadFailedStale')}
              </span>
              <button
                type="button"
                className="btn small ghost"
                data-testid="session-retry-btn"
                onClick={() => void loadMoreSessions()}
              >
                {t('action.retry')}
              </button>
            </div>
          )}
          {/* Keeps the last row clear of the footer and gives the bottom of the
              list somewhere to land when the drawer fills the screen. */}
          <div className="session-scroll-tail" aria-hidden="true" />
        </div>
      </div>

      <footer className="session-footer" title={t('session.footer')}>
        {/* T656：「加载更多 / 同步中」是非阻塞的小圆点，坐在 footer 的固定槽位里：
            既不改变列表高度，也不 overlay 盖住最后一行。槽位始终存在（宽度固定），
            所以 true→false 不会让 footer 抖一下。`data-testid` / `role` 保持不变，
            E2E 与单测仍按它判断「这一页拉完了」。 */}
        <span
          className={clsx('session-sync-indicator', loadingMore && 'is-busy')}
          data-busy={loadingMore ? 'true' : 'false'}
          aria-hidden={!loadingMore}
        >
          {/* Only while a page is in flight: the E2E / unit tests read the
              absence of this testid as 「这一页拉完了」 — the fixed-width slot
              above is what keeps the footer from shifting. */}
          {loadingMore && (
            <span
              className="session-sync-dot"
              data-testid="session-loading"
              role="status"
              aria-live="polite"
              aria-label={t('session.sync.loading')}
              title={t('session.sync.loading')}
            />
          )}
        </span>
        {project && (
          <>
            <span className="session-footer-project">{project}</span>
            <span className="session-footer-sep" aria-hidden="true">
              ·
            </span>
          </>
        )}
        <span className={clsx('dot', `conn-${status}`)} aria-hidden="true" />
        <span className="session-footer-status">{t(`status.connection.${status}`)}</span>
        <span className="session-footer-sep" aria-hidden="true">
          ·
        </span>
        <span className="session-footer-model">{model}</span>
        {sourceNote && (
          <>
            <span className="session-footer-sep" aria-hidden="true">
              ·
            </span>
            <span className="session-footer-policy" data-testid="session-footer-policy">
              {sourceNote}
            </span>
          </>
        )}
      </footer>

      {pending && (
        <SessionDeleteDialog
          session={pending}
          deleting={deleting}
          error={deleteError}
          onCancel={closeDelete}
          onConfirm={() => void confirmDelete()}
        />
      )}

      {renaming && (
        <SessionRenameDialog
          session={renaming}
          saving={renameSaving}
          error={renameError}
          onCancel={closeRename}
          onConfirm={(title) => void confirmRename(title)}
        />
      )}

      {sheet && (
        <SubagentSheet
          parent={sheet.parent}
          summary={sheet.summary}
          initialChildId={sheet.childId}
          onClose={() => setSheet(null)}
        />
      )}

      {contextMenu && contextItems.length > 0 && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextItems}
          onClose={closeContextMenu}
          label={t('contextMenu.session')}
          testId={`session-context-menu-${contextMenu.session.id}`}
        />
      )}
    </div>
  );
}
