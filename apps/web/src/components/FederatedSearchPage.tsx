/**
 * T681 阶段 C — 「搜索所有主机」页：多 host 的合并结果 + 逐台状态。
 *
 * 页面本身不做扇出逻辑，全部委托给 `lib/federatedSearch`：
 *   `runFederatedPage` 取页 → `accumulateFederatedPage` 折叠 → 这里只画。
 *
 * 三条不可退让的呈现规则（T673 P1-2）：
 *   1. **每台状态逐条显示**（`ok / timeout / unsupported …`），包括降级原因；
 *   2. **空窗要指向主机与时间段**，「缺这段数据」绝不画成「没有结果」；
 *   3. **同一消息只显示一行并标「N 台」**；`duplicatesSuppressed` 给出人话提示。
 *
 * 这个页只在多 host 时才有意义；`federatedHosts` 少于两台时只提示「还没配置多台」。
 */

import { useEffect, useState } from 'react';

import { t } from '../lib/i18n';
import {
  accumulateFederatedPage,
  duplicateNotice,
  emptyFederatedView,
  hostBadge,
  hostStatusText,
  isFederated,
  runFederatedPage,
  skipWindowText,
  type FederatedHostSpec,
  type FederatedView,
} from '../lib/federatedSearch';
import { useStore } from '../store/useStore';

const PAGE_LIMIT = 20;
const PAGE_BUDGET_MS = 2500;

type Phase = 'idle' | 'searching' | 'ok' | 'error';

export function FederatedSearchPage() {
  const hosts = useStore((state) => state.federatedHosts);
  const setFederatedHosts = useStore((state) => state.setFederatedHosts);
  const selectSession = useStore((state) => state.selectSession);

  const [query, setQuery] = useState('');
  const [view, setView] = useState<FederatedView | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);

  // 注入点：Web 目前没有多 host 数据源。阶段 D 的真实来源写进同一个 `setFederatedHosts`；
  // 在此之前，只有显式挂到 `window.__niniFederatedHosts` 时才会读到（单机默认不读、零变化）。
  useEffect(() => {
    if (hosts.length > 0) return;
    const injected = (window as Window & { __niniFederatedHosts?: FederatedHostSpec[] })
      .__niniFederatedHosts;
    if (Array.isArray(injected) && injected.length >= 2) setFederatedHosts(injected);
  }, [hosts.length, setFederatedHosts]);

  const configured = isFederated(hosts);
  const hostOrder = hosts.map((host) => host.hostId);

  const search = async (text: string) => {
    const q = text.trim();
    if (!q || !configured) return;
    setPhase('searching');
    setError(null);
    setView(null);
    try {
      const page = await runFederatedPage(hosts, q, { limit: PAGE_LIMIT, budgetMs: PAGE_BUDGET_MS });
      setView(accumulateFederatedPage(emptyFederatedView(q, hostOrder), page, hostOrder));
      setPhase('ok');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  };

  const loadMore = async () => {
    if (!view || !view.cursor || !configured) return;
    setPhase('searching');
    setError(null);
    try {
      const page = await runFederatedPage(hosts, view.query, {
        limit: PAGE_LIMIT,
        budgetMs: PAGE_BUDGET_MS,
        cursor: view.cursor,
      });
      setView(accumulateFederatedPage(view, page, hostOrder));
      setPhase('ok');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  };

  return (
    <section className="federated-search" data-testid="federated-search-page">
      <header className="federated-search-head">
        <h1>{t('search.federated.title')}</h1>
        <form
          className="federated-search-form"
          onSubmit={(event) => {
            event.preventDefault();
            void search(query);
          }}
        >
          <input
            type="search"
            autoComplete="off"
            className="federated-search-input"
            data-testid="federated-search-input"
            placeholder={t('search.federated.placeholder')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button
            type="submit"
            className="btn small"
            data-testid="federated-search-submit"
            disabled={!configured || phase === 'searching'}
          >
            {phase === 'searching' ? t('search.federated.loading') : t('search.federated.submit')}
          </button>
        </form>
      </header>

      {!configured && (
        <p className="federated-search-note" data-testid="federated-need-hosts">
          {t('search.federated.needHosts')}
        </p>
      )}

      {phase === 'error' && error !== null && (
        <p className="federated-search-error" data-testid="federated-error">
          {t('search.federated.error', { reason: error })}
        </p>
      )}

      {view && view.pages > 0 && (
        <>
          <div className="federated-status" data-testid="federated-status">
            <p className="federated-status-title">{t('search.federated.statusBar')}</p>
            <ul>
              {hostOrder.map((hostId) => {
                const status = view.statuses[hostId];
                return (
                  <li
                    key={hostId}
                    className="federated-status-item"
                    data-testid="federated-status-item"
                    data-host={hostId}
                    data-status={status?.status ?? 'unknown'}
                  >
                    <span className="federated-status-host">{hostId}</span>
                    <span className="federated-status-label">
                      {status ? hostStatusText(status) : t('search.federated.status.error')}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>

          {view.partial && (
            <p className="federated-partial" data-testid="federated-partial">
              {t('search.federated.partial')}
            </p>
          )}

          {view.skipped.length > 0 && (
            <ul className="federated-skipped" data-testid="federated-skipped">
              {view.skipped.map((window, index) => (
                <li
                  key={`${window.host}-${index}`}
                  className="federated-skipped-item"
                  data-testid="federated-skipped-item"
                  data-host={window.host}
                >
                  {skipWindowText(window)}
                </li>
              ))}
            </ul>
          )}

          {(() => {
            const notice = duplicateNotice(view);
            return notice ? (
              <p className="federated-duplicates" data-testid="federated-duplicates">
                {notice}
              </p>
            ) : null;
          })()}

          <div className="federated-results" data-testid="federated-results">
            {view.items.length === 0 && phase === 'ok' && (
              <p className="federated-empty" data-testid="federated-empty">
                {t('search.federated.empty')}
              </p>
            )}
            {view.items.map((item) => (
              <button
                key={`${item.sessionId}:${item.messageId}`}
                type="button"
                className="federated-item"
                data-testid="federated-item"
                data-host-count={item.hostCount}
                data-created-at={item.createdAt}
                onClick={() => void selectSession(item.sessionId)}
              >
                <span className="federated-item-text">{item.snippet}</span>
                {item.hostCount > 1 && (
                  <span className="federated-badge" data-testid="federated-badge">
                    {hostBadge(item.hostCount)}
                  </span>
                )}
              </button>
            ))}
          </div>

          {view.hasMore && (
            <button
              type="button"
              className="btn small ghost federated-more"
              data-testid="federated-more"
              disabled={phase === 'searching'}
              onClick={() => void loadMore()}
            >
              {t('search.federated.more')}
            </button>
          )}
        </>
      )}
    </section>
  );
}
