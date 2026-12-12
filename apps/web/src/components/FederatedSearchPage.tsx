/**
 * T681 阶段 C / T688 R-2 — 「搜索所有主机」页：多 host 的合并结果 + 逐台状态。
 *
 * 页面本身不做扇出逻辑，全部委托给 `lib/federatedSearch`：
 *   `runFederatedPage` 取页 → `accumulateFederatedPage` 折叠 → 这里只画。
 *
 * R-2 起数据源是**真的**注册表（`lib/hosts.ts`）：本页在挂载时动态 import
 * （模块不入 boot，§6.1 M-3），清单为空则短路回今天的单机路径（I1）。旧的注入
 * 路径 `window.__niniFederatedHosts` 保留（T681 的 e2e 与单测仍走它）。
 *
 * 三条不可退让的呈现规则（T673 P1-2）：
 *   1. **每台状态逐条显示**（`ok / timeout / unsupported …`），包括降级原因；
 *   2. **空窗要指向主机与时间段**，「缺这段数据」绝不画成「没有结果」；
 *   3. **同一消息只显示一行并标「N 台」**；`duplicatesSuppressed` 给出人话提示。
 */

import { useEffect, useRef, useState } from 'react';
import { searchRecentSupport } from '@nini/sdk-ts';

import { t } from '../lib/i18n';
import {
  accumulateFederatedPage,
  duplicateNotice,
  emptyFederatedView,
  hostBadge,
  hostsForFederation,
  hostStatusText,
  isFederated,
  runFederatedPage,
  skipWindowText,
  type FederatedDisplayItem,
  type FederatedHostSpec,
  type FederatedView,
} from '../lib/federatedSearch';
import {
  hitHostId,
  openFederatedHit,
  type SessionPreview,
} from '../lib/federatedOpen';
import { useStore } from '../store/useStore';

const PAGE_LIMIT = 20;
const PAGE_BUDGET_MS = 2500;

type Phase = 'idle' | 'searching' | 'ok' | 'error';

interface RegistryView {
  hosts: FederatedHostSpec[];
  currentHostId: string | null;
}

export function FederatedSearchPage() {
  const injected = useStore((state) => state.federatedHosts);
  const setFederatedHosts = useStore((state) => state.setFederatedHosts);
  const selectSession = useStore((state) => state.selectSession);
  const server = useStore((state) => state.server);
  const transport = useStore((state) => state.transport);
  const notify = useStore((state) => state.notify);

  const [query, setQuery] = useState('');
  const [view, setView] = useState<FederatedView | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [registry, setRegistry] = useState<RegistryView | null>(null);
  /**
   * T686 — 打开一条**非当前主机**的结果后的只读预览（当前主机的行不走这里，
   * 仍由 `selectSession` 打开）。`hostId` 是这一行自己的主机，绝不取全局。
   */
  const [preview, setPreview] = useState<{ hostId: string; preview: SessionPreview } | null>(null);
  /** 正在读快照的那一行（`hostId:sessionId`），只用于按钮禁用与「打开中」。 */
  const [opening, setOpening] = useState<string | null>(null);

  const serverRef = useRef(server);
  serverRef.current = server;
  const userId = server?.user_id ?? null;

  // 注册表 → 扇出规格。**动态 import**：`hosts.ts` 绝不能被静态拽进入口 chunk。
  useEffect(() => {
    let alive = true;
    void import('../lib/hosts').then((mod) => {
      if (!alive) return;
      if (new URLSearchParams(window.location.search).get('e2e') === '1') {
        mod.installE2eHostsSeam();
      }
      const deps = mod.browserHostsDeps();
      const loaded = mod.loadHosts(deps);
      if (loaded.corrupt) {
        notify(t('hosts.corrupt'), 'error');
      } else if (loaded.droppedForMissingSecret > 0) {
        // I7 的唯一例外：会话级凭据随标签关闭失效，整条移除并提示一次。
        notify(
          t('hosts.dropped.session', { count: loaded.droppedForMissingSecret }),
          'info',
        );
      }
      const currentInfo = serverRef.current;
      const currentUserId = mod.userIdOf(currentInfo);
      const support = searchRecentSupport(currentInfo);
      const current =
        currentUserId && transport
          ? {
              hostId: mod.hostIdFor(currentUserId),
              client: transport,
              label: typeof currentInfo?.name === 'string' ? currentInfo.name : undefined,
              userId: currentUserId,
              supported: support.supported,
              pageable: support.pageable,
            }
          : null;
      const specs = mod.withRegistryClients(
        hostsForFederation({ registry: loaded.entries, current }),
      );
      setRegistry({ hosts: specs, currentHostId: current?.hostId ?? null });
      mod.prewarmRegistryHosts(specs);
    });
    return () => {
      alive = false;
      // 离开 /search：关闭全部非当前 client（当前连接从不进缓存，close 恒为 0）。
      void import('../lib/hosts').then((mod) => mod.closeRegistryClients());
    };
  }, [userId, transport, notify]);

  // 旧注入点（T681 的 e2e / 单测）：注册表为空时才读，单机默认零变化。
  const hosts = registry && registry.hosts.length > 0 ? registry.hosts : injected;
  useEffect(() => {
    if (hosts.length > 0) return;
    const injectedHosts = (window as Window & { __niniFederatedHosts?: FederatedHostSpec[] })
      .__niniFederatedHosts;
    if (Array.isArray(injectedHosts) && injectedHosts.length >= 2) setFederatedHosts(injectedHosts);
  }, [hosts.length, setFederatedHosts]);

  /** 当前连接的 hostId（不可表达时 null）；打开动作**只**用它判「就地」与否。 */
  const currentHostId = registry?.currentHostId ?? null;
  const configured = isFederated(hosts, currentHostId);
  const hostOrder = hosts.map((host) => host.hostId);
  const labelOf = new Map(hosts.map((host) => [host.hostId, host.label || host.hostId]));
  const labelFor = (hostId: string): string => labelOf.get(hostId) ?? hostId;

  const search = async (text: string) => {
    const q = text.trim();
    if (!q || !configured) return;
    setPhase('searching');
    setError(null);
    setView(null);
    // 换一次查询就换一批行：上一次的只读预览不再属于任何一行。
    setPreview(null);
    try {
      const page = await runFederatedPage(hosts, q, { limit: PAGE_LIMIT, budgetMs: PAGE_BUDGET_MS });
      setView(accumulateFederatedPage(emptyFederatedView(q, hostOrder), page, hostOrder));
      setPhase('ok');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('error');
    }
  };

  /**
   * T686 — 打开一条结果。主机身份**只来自这一行**（`item.hostIds`）：
   * 当前连接就地打开；其它主机用那台主机自己的 client 读快照，给出只读预览。
   * 返回 `missing-host` / `no-host` / `failed` 时只报错，**不退回**当前连接。
   */
  const openHit = async (item: FederatedDisplayItem) => {
    const key = `${hitHostId(item, { currentHostId, hostOrder }) ?? '?'}:${item.sessionId}`;
    if (opening !== null) return;
    setOpening(key);
    setError(null);
    try {
      const outcome = await openFederatedHit({
        hit: item,
        currentHostId,
        hostOrder,
        hosts,
        openLocal: (sessionId) => selectSession(sessionId),
      });
      switch (outcome.kind) {
        case 'local':
          // 当前主机：与改动前同一条路径（`selectSession`）。预览面板属于上一次的
          // 其它主机，既然换到了当前连接，就把它收起来。
          setPreview(null);
          break;
        case 'preview':
          setPreview({ hostId: outcome.hostId, preview: outcome.preview });
          break;
        case 'no-host':
          notify(t('search.federated.open.noHost'), 'error');
          break;
        case 'missing-host':
          notify(
            t('search.federated.open.missingHost', { host: labelFor(outcome.hostId) }),
            'error',
          );
          break;
        case 'failed':
          notify(
            t('search.federated.open.failed', {
              host: labelFor(outcome.hostId),
              reason: outcome.reason,
            }),
            'error',
          );
          break;
      }
    } finally {
      setOpening(null);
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
                    <span className="federated-status-host">{labelFor(hostId)}</span>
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
                  {skipWindowText({ ...window, host: labelFor(window.host) })}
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
            {view.items.map((item) => {
              // T686：这一行是哪台机的（`hostIds`）→ 点开时用哪台（当前连接优先）。
              const hostIds = item.hostIds ?? [];
              const target = hitHostId(item, { currentHostId, hostOrder });
              const local = target !== null && target === currentHostId;
              return (
                <button
                  key={`${item.sessionId}:${item.messageId}`}
                  type="button"
                  className="federated-item"
                  data-testid="federated-item"
                  data-host-count={item.hostCount}
                  data-created-at={item.createdAt}
                  data-host-id={target ?? ''}
                  data-hosts={hostIds.join(',')}
                  data-local={local ? 'true' : 'false'}
                  data-opening={opening === `${target ?? '?'}:${item.sessionId}` ? 'true' : undefined}
                  title={t('search.federated.open.title', {
                    host: target === null ? '?' : labelFor(target),
                  })}
                  onClick={() => void openHit(item)}
                >
                  <span className="federated-item-text">{item.snippet}</span>
                  <span
                    className="federated-item-host"
                    data-testid="federated-item-host"
                    data-host={target ?? ''}
                    title={hostIds.join(', ')}
                  >
                    {t('search.federated.open.hostBadge', {
                      host: target === null ? '?' : labelFor(target),
                    })}
                  </span>
                  {item.hostCount > 1 && (
                    <span className="federated-badge" data-testid="federated-badge">
                      {hostBadge(item.hostCount)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* T686 — 非当前主机的**只读预览**：内容是这个会话在那台主机上的快照，
              用那台主机自己的 client 读的（不是当前连接的 transport）。 */}
          {preview && (
            <section
              className="federated-preview"
              data-testid="federated-session-preview"
              data-host={preview.hostId}
              data-session-id={preview.preview.sessionId}
            >
              <header className="federated-preview-head">
                <span className="federated-preview-host" data-testid="federated-preview-host">
                  {t('search.federated.open.from', { host: labelFor(preview.hostId) })}
                </span>
                <strong className="federated-preview-title">{preview.preview.title}</strong>
                <button
                  type="button"
                  className="icon-btn federated-preview-close"
                  data-testid="federated-preview-close"
                  aria-label={t('search.federated.open.close')}
                  title={t('search.federated.open.close')}
                  onClick={() => setPreview(null)}
                >
                  ×
                </button>
              </header>
              <p className="federated-preview-note" data-testid="federated-preview-note">
                {t('search.federated.open.readonly')}
              </p>
              {preview.preview.messages.length === 0 ? (
                <p className="federated-preview-empty" data-testid="federated-preview-empty">
                  {t('search.federated.open.empty')}
                </p>
              ) : (
                <ol className="federated-preview-messages" data-testid="federated-preview-messages">
                  {preview.preview.messages.map((message, index) => (
                    <li
                      key={`${message.role}-${index}`}
                      className="federated-preview-message"
                      data-testid="federated-preview-message"
                      data-role={message.role}
                    >
                      <span className="federated-preview-role">{message.role}</span>
                      <span className="federated-preview-text">{message.text}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}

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
