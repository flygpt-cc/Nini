/**
 * Agent mode stage two — 「Agent 历史」: browse the sessions an agent kept for
 * itself and open one directly.
 *
 * The bridge lists an agent's own sessions in `GET /api/sessions`, so a row is
 * an ordinary conversation: tapping it calls `selectSession(id)` and nothing
 * else. The old copy-free "adopt" step is gone — nothing was ever copied, but
 * the extra request was.
 *
 * The entry renders only when `/api/info.capabilities` advertises
 * `agents.history` *and* `/api/agents` resolved a catalogue (see
 * `agentHistory.ts#agentHistoryVisible`), so a single-agent daemon or a build
 * with `?mock=1&agentHistory=off` keeps the sidebar unchanged.
 *
 * The panel is a dialog, not a route: opening must land in the chat with the
 * mock query string intact, and there is no URL shape in the contract for an
 * agent's private log. All wire shapes are parsed in `lib/agentHistory.ts`;
 * this file only owns effects, paging and the one open path.
 */

import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState, type UIEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import {
  agentHistoryVisible,
  formatHistoryTime,
  historyCwdTail,
  historyFailure,
  mergeAgentHistory,
  openAgentHistoryItem,
  type AgentHistoryItem,
} from '../lib/agentHistory';
import { agentLabel, defaultAgentId } from '../lib/agents';
import { isAbortError, listAgentHistory } from '../lib/api';
import { errorText } from '../lib/format';
import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

/** Load the next page when the dialog body is this close to the bottom. */
const LOAD_MORE_THRESHOLD_PX = 96;

type Phase = 'loading' | 'ready' | 'unsupported' | 'error';

/** Sidebar-bottom entry; `null` unless capability **and** a catalogue exist. */
export function AgentHistoryLink({ onOpen }: { onOpen: () => void }) {
  useLang();
  const capabilities = useStore((state) => state.server?.capabilities);
  const catalogue = useStore((state) => state.agents);
  if (!agentHistoryVisible(capabilities, catalogue?.items.length ?? 0)) return null;
  return (
    <button
      type="button"
      className="session-history-link"
      title={t('agentHistory.entryHint')}
      data-testid="agent-history-entry"
      onClick={onOpen}
    >
      <span className="session-history-icon" aria-hidden="true">
        ◷
      </span>
      <span>{t('agentHistory.entry')}</span>
    </button>
  );
}

/**
 * The panel itself. Agent selection defaults to the console's current pick
 * (then the catalogue default), so opening it never silently switches target.
 */
export function AgentHistoryDialog({ onClose }: { onClose: () => void }) {
  useLang();
  const navigate = useNavigate();
  const catalogue = useStore((state) => state.agents);
  const selection = useStore((state) => state.agentSelection);
  const transport = useStore((state) => state.transport);
  const isMock = useStore((state) => state.mode === 'mock');

  const [agentId, setAgentId] = useState(
    () => selection ?? defaultAgentId(catalogue) ?? catalogue?.items[0]?.id ?? '',
  );
  const [phase, setPhase] = useState<Phase>('loading');
  const [items, setItems] = useState<AgentHistoryItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [failureDetail, setFailureDetail] = useState('');
  const [pageError, setPageError] = useState<string | null>(null);
  /** The row whose (rare) reload-and-open is in flight; disables the list. */
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  /** Guards `loadMore` against a late response after an agent switch. */
  const agentIdRef = useRef(agentId);
  agentIdRef.current = agentId;

  /* ---------------------------------------------------------- first page */

  useEffect(() => {
    if (!transport || !agentId) {
      setPhase('error');
      setFailureDetail('');
      return;
    }
    const controller = new AbortController();
    setPhase('loading');
    setItems([]);
    setHasMore(false);
    setNextBefore(null);
    setPageError(null);
    setOpenError(null);
    void (async () => {
      try {
        const page = await listAgentHistory(transport, agentId, {
          limit: 50,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setItems(page.items);
        setHasMore(page.hasMore);
        setNextBefore(page.nextBefore);
        setPhase('ready');
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) return;
        setPhase(historyFailure(error) === 'unsupported' ? 'unsupported' : 'error');
        setFailureDetail(errorText(error));
      }
    })();
    return () => controller.abort();
  }, [transport, agentId, reloadToken]);

  /* ------------------------------------------------------------- paging */

  const loadMore = useCallback(async () => {
    if (!transport || !agentId || !nextBefore || loadingMore) return;
    const requestedAgent = agentId;
    setLoadingMore(true);
    setPageError(null);
    try {
      const page = await listAgentHistory(transport, requestedAgent, {
        limit: 50,
        before: nextBefore,
      });
      if (agentIdRef.current !== requestedAgent) return;
      setItems((current) => mergeAgentHistory(current, page.items));
      setHasMore(page.hasMore);
      setNextBefore(page.nextBefore);
    } catch (error) {
      if (isAbortError(error)) return;
      if (agentIdRef.current !== requestedAgent) return;
      setPageError(errorText(error));
    } finally {
      setLoadingMore(false);
    }
  }, [transport, agentId, nextBefore, loadingMore]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > LOAD_MORE_THRESHOLD_PX) return;
    void loadMore();
  };

  /* --------------------------------------------------------------- open */

  const openItem = async (item: AgentHistoryItem) => {
    if (openingId) return;
    setOpenError(null);
    setOpeningId(item.id);
    const outcome = await openAgentHistoryItem(item.id, {
      agentId,
      isKnown: (id) => Boolean(useStore.getState().sessions[id]),
      reload: (agent) => useStore.getState().reloadSessions({ agent }),
      open: (id) => useStore.getState().selectSession(id),
    });
    setOpeningId(null);
    if (outcome.kind === 'missing') {
      setOpenError(t('agentHistory.missing'));
      return;
    }
    // `selectSession` set `activeSessionId`; this only lands on the chat route.
    onClose();
    navigate(isMock ? '/?mock=1' : '/');
  };

  const agents = catalogue?.items ?? [];
  const empty = phase === 'ready' && items.length === 0;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        onClose();
      }}
    >
      <div
        className="modal agent-history"
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-history-title"
        data-testid="agent-history-dialog"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="agent-history-head">
          <div className="agent-history-head-copy">
            <div className="modal-eyebrow">{t('agentHistory.eyebrow')}</div>
            <h2 id="agent-history-title">{t('agentHistory.title')}</h2>
            <p className="agent-history-hint">{t('agentHistory.hint')}</p>
          </div>
          <button
            type="button"
            className="icon-btn agent-history-close"
            title={t('action.close')}
            aria-label={t('action.close')}
            data-testid="agent-history-close"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <label className="agent-history-picker" htmlFor="agent-history-agent">
          <span className="agent-history-picker-label">{t('agentHistory.agent')}</span>
          <select
            id="agent-history-agent"
            autoFocus
            value={agentId}
            aria-label={t('agentHistory.chooseAgent')}
            data-testid="agent-history-agent"
            onChange={(event) => setAgentId(event.target.value)}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agentLabel(agent)}
                {agent.default ? ` (${t('agents.defaultTag')})` : ''}
              </option>
            ))}
          </select>
        </label>

        <div className="agent-history-body" data-testid="agent-history-scroll" onScroll={onScroll}>
          {phase === 'loading' && (
            // T656：历史列表首次读取给行内骨架，不是整块 spinner。
            <div
              className="file-skeleton"
              role="status"
              aria-label={t('agentHistory.state.loading')}
              data-testid="agent-history-loading"
            >
              {['a', 'b', 'c'].map((row, index) => (
                <span
                  key={row}
                  className={clsx('file-skeleton-row', index === 2 && 'is-short')}
                  aria-hidden="true"
                />
              ))}
            </div>
          )}

          {phase === 'unsupported' && (
            <div
              className="agent-history-state is-unsupported"
              data-testid="agent-history-unsupported"
            >
              <p className="agent-history-state-title">{t('agentHistory.state.unsupported')}</p>
              <p className="agent-history-hint">{t('agentHistory.state.unsupportedBody')}</p>
            </div>
          )}

          {phase === 'error' && (
            <div
              className="agent-history-state is-error"
              role="alert"
              data-testid="agent-history-error"
            >
              <p className="agent-history-state-title">{t('agentHistory.state.error')}</p>
              {failureDetail && <p className="agent-history-detail">{failureDetail}</p>}
              <button
                type="button"
                className="btn small ghost"
                data-testid="agent-history-retry"
                onClick={() => setReloadToken((value) => value + 1)}
              >
                {t('action.retry')}
              </button>
            </div>
          )}

          {empty && (
            <div className="agent-history-state" data-testid="agent-history-empty">
              <p className="agent-history-state-title">{t('agentHistory.empty')}</p>
              <p className="agent-history-hint">{t('agentHistory.emptyBody')}</p>
            </div>
          )}

          {phase === 'ready' && items.length > 0 && (
            <ul className="agent-history-list">
              {items.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={clsx('agent-history-row', openingId === item.id && 'is-opening')}
                    title={item.title}
                    data-testid={`agent-history-row-${item.id}`}
                    disabled={openingId !== null}
                    onClick={() => void openItem(item)}
                  >
                    <span className="agent-history-row-head">
                      <span className="agent-history-row-title">{item.title}</span>
                      <span className="agent-history-row-action">{t('agentHistory.open')}</span>
                    </span>
                    <span className="agent-history-row-meta">
                      {item.cwd && (
                        <span className="agent-history-row-cwd" title={item.cwd}>
                          {historyCwdTail(item.cwd)}
                        </span>
                      )}
                      {item.updatedAt && (
                        <span className="agent-history-row-time" title={item.updatedAt}>
                          {formatHistoryTime(item.updatedAt)}
                        </span>
                      )}
                      {item.messages !== null && (
                        <span className="agent-history-row-count">
                          {t('agentHistory.messages', { n: item.messages })}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {phase === 'ready' && hasMore && (
            <div className="agent-history-more">
              <button
                type="button"
                className="btn small ghost"
                disabled={loadingMore}
                data-testid="agent-history-load-more"
                onClick={() => void loadMore()}
              >
                {loadingMore ? t('common.loading') : t('agentHistory.loadMore')}
              </button>
            </div>
          )}

          {pageError && (
            <p
              className="agent-history-page-error"
              role="alert"
              data-testid="agent-history-page-error"
            >
              {t('agentHistory.loadFailed', { message: pageError })}
            </p>
          )}
        </div>

        {openError && (
          <p className="agent-history-open-error" role="alert" data-testid="agent-history-open-error">
            {openError}
          </p>
        )}
      </div>
    </div>
  );
}
