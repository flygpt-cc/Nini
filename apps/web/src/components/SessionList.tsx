import clsx from 'clsx';
import { Fragment, useCallback, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { formatClock } from '../lib/format';
import { hasSessionAgentCap } from '../lib/agentCaps';
import { t } from '../lib/i18n';
import { hasInsightsCapability } from '../lib/insights';
import { hasProjectsCapability } from '../lib/projects';
import { effectiveAgentFilter } from '../lib/sessionAgentFilter';
import {
  filterSessions,
  groupSessionList,
  isPinnedSession,
  projectNameOf,
} from '../lib/sessionGroups';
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
import { AgentSelect } from './AgentPicker';
import { AgentHistoryDialog, AgentHistoryLink } from './AgentHistory';
import { PinIcon } from './PinIcon';
import { SessionDeleteDialog } from './SessionDeleteDialog';
import { SessionFilters } from './SessionFilters';
import { SessionRenameDialog } from './SessionRenameDialog';
import { SubagentSheet, useSubagentIndex } from './SubagentSheet';

/** Load the next page when the list is this close to the bottom. */
const LOAD_MORE_THRESHOLD_PX = 120;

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
 * The one session timeline, shared by the desktop sidebar and the phone drawer
 * (`docs/PROJECTS.md` → “Session lists and the timeline”).
 *
 * State machine:
 *   - data: the store owns `sessions` + `sessionOrder` (30-row pages, keyset
 *     cursor); this component only renders and *asks* for the next page when
 *     the scroll container reaches the bottom.
 *   - search: local, instant, loaded rows only. While `hasMore` is true the
 *     search box says older rows still need a load.
 *   - delete: dialog is the only path; the row action is revealed on
 *     hover/focus (pointer) or after tapping `⋯` (touch).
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
  const onInsights = useLocation().pathname === '/insights';
  const isMock = useStore((state) => state.mode === 'mock');
  // Carry `?mock=1` across internal navigation: the guarded shell treats a
  // missing mock flag *and* no saved connection as "not connected".
  const chatPath = isMock ? '/?mock=1' : '/';
  const insightsPath = isMock ? '/insights?mock=1' : '/insights';
  const sessions = useStore((state) => state.sessions);
  const order = useStore((state) => state.sessionOrder);
  const pinnedIds = useStore((state) => state.pinnedIds);
  const activeId = useStore((state) => state.activeSessionId);
  const selectSession = useStore((state) => state.selectSession);
  const newSession = useStore((state) => state.newSession);
  const deleteSession = useStore((state) => state.deleteSession);
  const renameSession = useStore((state) => state.renameSession);
  const setSessionPinned = useStore((state) => state.setSessionPinned);
  const loadMoreSessions = useStore((state) => state.loadMoreSessions);
  const hasMore = useStore((state) => state.sessionHasMore);
  const loadingMore = useStore((state) => state.loadingMoreSessions);
  const loadError = useStore((state) => state.sessionLoadError);
  const status = useStore((state) => state.status);
  const server = useStore((state) => state.server);
  const agents = useStore((state) => state.agents);
  const connected = status === 'connected';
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

  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [query, setQuery] = useState('');
  /** Touch-only: which row has its `⋯` panel open (reveals `⌫`). */
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  /** The row awaiting the second confirmation (the dialog is the only way in). */
  const [pending, setPending] = useState<Session | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Contract §35: the row being renamed (the dialog is the only entry). */
  const [renaming, setRenaming] = useState<Session | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  /** Phase 4: the 「Agent 历史」 panel (entry is capability-gated inside). */
  const [historyOpen, setHistoryOpen] = useState(false);
  /** Element that opened the dialog; focus goes back there on cancel. */
  const triggerRef = useRef<HTMLElement | null>(null);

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
  // "A filter is on" — the project pick is only a filter when the daemon can
  // serve it (`projects.list`), and the agent pick only when the catalogue can
  // vouch for the id; otherwise nothing was filtered and 「还没有会话」 is right.
  const filtersActive =
    (Boolean(selectedProject) && hasProjectsCapability(server?.capabilities)) ||
    Boolean(effectiveAgentFilter(agents, agentFilter));
  const clearFilters = async () => {
    if (selectedProject) await selectProject(null);
    if (effectiveAgentFilter(agents, agentFilter)) await selectAgentFilter(null);
  };
  // Search filters both halves; the group builder then removes any id that the
  // service listed twice and lifts >50 overflow pins into the pin group.
  const shownPinned = filterSessions(pinnedRoots, query);
  const shown = filterSessions(roots, query);
  // Recomputed every render: cheap for ≤ a few hundred rows, and the day
  // boundary (plus a language switch) is always current.
  const groups = groupSessionList({ pinned: shownPinned, items: shown });
  const loadedCount = new Set([...roots, ...pinnedRoots].map((session) => session.id)).size;

  const create = async () => {
    await newSession(title);
    setTitle('');
    setCreating(false);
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

  const project = projectNameOf(server?.workspace) ?? '—';
  const model = server?.model || '—';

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

      {searching && hasMore && (
        <p className="session-search-hint" data-testid="session-search-hint">
          {t('session.search.hint')}
        </p>
      )}

      {creating && (
        <div className="session-create">
          {/* ADR-0006: only a multi-agent daemon renders this row. */}
          <AgentSelect id="session-create-agent" />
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

      <div
        className="session-scroll"
        data-testid="session-scroll"
        onScroll={(event) => scrollToLoadMore(event.currentTarget)}
      >
        {groups.length === 0 &&
          !loadingMore &&
          (searching ? (
            <p className="session-search-empty" data-testid="session-search-empty">
              {t('session.search.empty')}
            </p>
          ) : filtersActive ? (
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
          ) : (
            <div className="session-empty" data-testid="session-empty">
              <span className="session-empty-mark" aria-hidden="true">
                n
              </span>
              <p>{t('session.empty')}</p>
              <AgentSelect id="session-empty-agent" />
              <button
                type="button"
                className="btn small primary"
                disabled={!connected}
                onClick={() => setCreating(true)}
              >
                {t('action.newSession')}
              </button>
            </div>
          ))}

        {groups.map((group) => (
          <section className="session-group" key={group.key} data-group={group.key}>
            <h2 className="session-group-head">
              <span>{group.label}</span>
            </h2>
            <ul className="session-items">
              {group.items.map((session) => {
                const sessionProject = projectNameOf(session.cwd);
                const pinned = isPinnedSession(session);
                const active = session.id === activeId;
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
                      {rowPin && (
                        <button
                          type="button"
                          className="session-action session-pin-toggle"
                          title={pinned ? t('session.unpin') : t('session.pin')}
                          aria-label={
                            pinned
                              ? t('session.unpinAria', { title: session.title })
                              : t('session.pinAria', { title: session.title })
                          }
                          data-testid={`session-pin-${session.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setActionsFor(null);
                            void setSessionPinned(session.id, !pinned);
                          }}
                        >
                          <PinIcon filled={pinned} size={14} />
                        </button>
                      )}
                      {rowRename && (
                        <button
                          type="button"
                          className="session-action session-rename-toggle"
                          title={t('session.rename')}
                          aria-label={t('session.renameAria', { title: session.title })}
                          data-testid={`session-rename-${session.id}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            setActionsFor(null);
                            openRename(session, event.currentTarget);
                          }}
                        >
                          ✎
                        </button>
                      )}
                      <button
                        type="button"
                        className="session-action session-delete"
                        title={t('session.delete')}
                        aria-label={t('session.deleteAria', { title: session.title })}
                        data-testid={`session-delete-${session.id}`}
                        onClick={(event) => openDelete(session, event.currentTarget)}
                      >
                        ⌫
                      </button>
                      <button
                        type="button"
                        className="session-action session-dots"
                        title={t('session.actions')}
                        aria-label={t('session.actions')}
                        data-testid={`session-actions-${session.id}`}
                        onClick={() =>
                          setActionsFor((current) => (current === session.id ? null : session.id))
                        }
                      >
                        ⋯
                      </button>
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
                                  <span className="subagent-inline-meta">{inlineSpan(child)}</span>
                                  <span className="subagent-inline-tools" title={copy.meta(child)}>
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

        {loadingMore && (
          <div className="session-loading" role="status" data-testid="session-loading">
            <span className="spinner session-spinner" aria-hidden="true" />
            {t('common.loading')}
          </div>
        )}
        {!loadingMore && loadError && (
          <div className="session-retry" role="alert" data-testid="session-retry">
            <span>{t('session.loadFailed')}</span>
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

      <AgentHistoryLink onOpen={() => setHistoryOpen(true)} />

      <footer className="session-footer" title={t('session.footer')}>
        <span className="session-footer-project">{project}</span>
        <span className="session-footer-sep" aria-hidden="true">
          ·
        </span>
        <span className={clsx('dot', `conn-${status}`)} aria-hidden="true" />
        <span className="session-footer-status">{t(`status.connection.${status}`)}</span>
        <span className="session-footer-sep" aria-hidden="true">
          ·
        </span>
        <span className="session-footer-model">{model}</span>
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

      {historyOpen && <AgentHistoryDialog onClose={() => setHistoryOpen(false)} />}
    </div>
  );
}
