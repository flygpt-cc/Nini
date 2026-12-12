/**
 * T681 阶段 C / T688 R-2 / T731 — 「搜索所有主机」页：多 host 的合并结果 + 逐台状态。
 *
 * 页面本身不做扇出逻辑，全部委托给 `lib/federatedSearch`：
 *   `runFederatedPage` 取页 → `accumulateFederatedPage` 折叠 → 这里只画。
 *
 * R-2 起数据源是**真的**注册表（`lib/hosts.ts`）：本页在挂载时动态 import
 * （模块不入 boot，§6.1 M-3），清单为空则短路回今天的单机路径（I1）。旧的注入
 * 路径 `window.__niniFederatedHosts` 保留（T681 的 e2e 与单测仍走它）。
 *
 * **打开一条结果（T731）**：当前主机的行仍走 `selectSession`；其它主机的行 =
 * 「显式切连接 + 续聊」——先把这一下会丢什么（运行中的回合 / 未发送的草稿）摆成
 * 确认条，用户点头后 `switchTo`（内部就是 store 的 `connectLive`）切过去，再把
 * 那条会话打开并落到会话页。ADR R3-4 禁止的是**静默**换连接，不是用户点出来的。
 *
 * 三条不可退让的呈现规则（T673 P1-2）：
 *   1. **每台状态逐条显示**（`ok / timeout / unsupported …`），包括降级原因；
 *   2. **空窗要指向主机与时间段**，「缺这段数据」绝不画成「没有结果」；
 *   3. **同一消息只显示一行并标「N 台」**；`duplicatesSuppressed` 给出人话提示。
 */

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { searchRecentSupport } from '@nini/sdk-ts';

import { loadConnection, type ConnectionConfig } from '../lib/api';
import { t } from '../lib/i18n';
import { stopLocal } from '../lib/localBoot';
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
  composerDraft,
  hitHostId,
  switchRisk,
  switchTo,
  type SwitchRisk,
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
  const navigate = useNavigate();
  const injected = useStore((state) => state.federatedHosts);
  const setFederatedHosts = useStore((state) => state.setFederatedHosts);
  const selectSession = useStore((state) => state.selectSession);
  const server = useStore((state) => state.server);
  const transport = useStore((state) => state.transport);
  const notify = useStore((state) => state.notify);
  /**
   * T731 — 切换前要摊给用户看的东西：当前会话有没有回合在跑、composer 里有没有草稿。
   * 订阅整个 `sessions` 是因为 running 状态随 `session.updated` 变（一次切换要读最新值）。
   */
  const sessions = useStore((state) => state.sessions);
  const activeSessionId = useStore((state) => state.activeSessionId);

  const [query, setQuery] = useState('');
  const [view, setView] = useState<FederatedView | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [registry, setRegistry] = useState<RegistryView | null>(null);
  /**
   * T731 — 点开一行**非当前主机**的结果后，先摆出「这一下会丢什么」的确认条；
   * 用户点「仍然切换」才真的动连接。`null` = 没有待确认的切换。
   */
  const [pendingSwitch, setPendingSwitch] = useState<{
    hostId: string;
    sessionId: string;
    risk: SwitchRisk;
  } | null>(null);
  /** 正在连接/打开的那一行（`hostId:sessionId`），只用于按钮禁用与「打开中」。 */
  const [opening, setOpening] = useState<string | null>(null);

  const serverRef = useRef(server);
  serverRef.current = server;
  const userId = server?.user_id ?? null;
  /** 动态 import 出来的 `lib/hosts`（模块不入 boot）：切换成败判据要用它的 hostId 算法。 */
  const hostsMod = useRef<typeof import('../lib/hosts') | null>(null);

  // 注册表 → 扇出规格。**动态 import**：`hosts.ts` 绝不能被静态拽进入口 chunk。
  useEffect(() => {
    let alive = true;
    void import('../lib/hosts').then((mod) => {
      if (!alive) return;
      hostsMod.current = mod;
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
    // 换一次查询就换一批行：上一行留下的确认条不再属于任何一行。
    setPendingSwitch(null);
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
   * T731 — 真的切过去并打开那条会话。**不新造切换路径**：`connect` 就是 store 的
   * `connectLive`（持久化 `nini.web.connection` + 重建 transport），这里只补：
   *
   *   - 连接现状的判据（`bootstrap` 吞异常，成败只能看 `status` / `hostId`）；
   *   - 失败回退（`rollback` 回到原连接），绝不把窗口留在半切换状态；
   *   - 成功后落到会话页 —— 那条会话必须**能接着聊**，不是一张只读快照。
   */
  const runSwitch = async (hostId: string, sessionId: string, config: ConnectionConfig) => {
    const label = labelFor(hostId);
    setPendingSwitch(null);
    setOpening(`${hostId}:${sessionId}`);
    try {
      const outcome = await switchTo({
        hostId,
        hostLabel: label,
        sessionId,
        config,
        // 风险已经在确认条里问过（`pendingSwitch`）；这里不再问第二遍。
        confirmed: true,
        previousHostId: currentHostId,
        connect: (next) => useStore.getState().connectLive(next),
        openSession: (id) => useStore.getState().selectSession(id),
        readConnection: () => {
          const state = useStore.getState();
          const mod = hostsMod.current;
          const uid = mod ? mod.userIdOf(state.server) : null;
          return {
            status: state.status,
            hostId: mod && uid ? mod.hostIdFor(uid) : null,
            activeSessionId: state.activeSessionId ?? null,
            pendingSessionId: state.pendingSessionId ?? null,
            error: state.error,
          };
        },
        // 回退走同一条 `connectLive`：从 mock 进来就回 mock，否则回持久化里那条。
        rollback: () => {
          const state = useStore.getState();
          if (state.mode === 'mock') return state.connectMock();
          const previous = loadConnection();
          return previous ? state.connectLive(previous) : state.connectMock();
        },
        // 本地读层是按账号开库的单例：换主机前必须先拆，否则「本地先行首屏」会把
        // 上一台的会话行（同一个 session id 还会把旧正文）搬进新主机的列表。
        prepare: () => stopLocal(),
        markSwitching: (target) => useStore.getState().setSwitchTarget(target),
      });
      switch (outcome.kind) {
        case 'switched':
          // 落到会话页 = 点开即续聊（`activeSessionId` 已经是那条）。
          navigate('/');
          break;
        case 'cancelled':
          break;
        case 'not-connected':
          notify(
            outcome.rolledBack
              ? t('search.federated.switch.failed', { host: label, reason: outcome.reason })
              : t('search.federated.switch.failedDetached', {
                  host: label,
                  reason: outcome.reason,
                }),
            'error',
          );
          break;
        case 'session-missing':
          notify(t('search.federated.switch.sessionMissing', { host: label }), 'error');
          break;
      }
    } finally {
      setOpening(null);
    }
  };

  /**
   * 打开一条结果。主机身份**只来自这一行**（`item.hostIds`）：
   *
   *   - 当前连接 ⇒ `selectSession`（与改动前完全相同的一条路径，DOM 无变化）；
   *   - 其它主机 ⇒ 先看这一下会丢什么（运行中的回合 / 未发送草稿）：有风险就摆确认
   *     条，用户点「仍然切换」才走 `runSwitch`；
   *   - 没有 hostId / 不在清单里 / 没有连接配置 ⇒ 只报错，**绝不**退回当前连接。
   */
  const openHit = async (item: FederatedDisplayItem) => {
    if (opening !== null) return;
    const hostId = hitHostId(item, { currentHostId, hostOrder });
    if (hostId === null) {
      notify(t('search.federated.open.noHost'), 'error');
      return;
    }
    if (hostId === currentHostId) {
      // 当前主机：与 T686/改动前**完全相同**的一条路径（`selectSession` + 同一段
      // `data-opening` 过渡），DOM 与行为都不变。
      setPendingSwitch(null);
      setOpening(`${hostId}:${item.sessionId}`);
      try {
        await selectSession(item.sessionId);
      } finally {
        setOpening(null);
      }
      return;
    }

    const spec = hosts.find((entry) => entry.hostId === hostId);
    if (!spec || !spec.config) {
      // 旧注入路径（T681 e2e 的 `{hostId, baseUrl, token}`）没有可持久化的配置：
      // 切不了就说切不了，不退回当前连接。
      notify(t('search.federated.open.missingHost', { host: labelFor(hostId) }), 'error');
      return;
    }

    const risk = switchRisk({
      running: activeSessionId ? sessions[activeSessionId]?.status === 'running' : false,
      draft: composerDraft(),
    });
    if (risk !== null) {
      setPendingSwitch({ hostId, sessionId: item.sessionId, risk });
      return;
    }
    await runSwitch(hostId, item.sessionId, spec.config);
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

          {/* T731 — 切到非当前主机前的确认条：说清「这条会话在哪台」以及「这一下会丢
              什么」（运行中的回合 / 未发送的草稿）。点「仍然切换」才会动连接。 */}
          {pendingSwitch && (
            <section
              className="federated-switch"
              data-testid="federated-switch-confirm"
              data-host={pendingSwitch.hostId}
              data-session-id={pendingSwitch.sessionId}
              data-risk={pendingSwitch.risk}
              role="alertdialog"
              aria-label={t('search.federated.switch.title', {
                host: labelFor(pendingSwitch.hostId),
              })}
            >
              <header className="federated-switch-head">
                <strong className="federated-switch-title" data-testid="federated-switch-title">
                  {t('search.federated.switch.title', { host: labelFor(pendingSwitch.hostId) })}
                </strong>
                <button
                  type="button"
                  className="icon-btn federated-switch-close"
                  data-testid="federated-switch-close"
                  aria-label={t('action.cancel')}
                  title={t('action.cancel')}
                  onClick={() => setPendingSwitch(null)}
                >
                  ×
                </button>
              </header>
              <p className="federated-switch-reason" data-testid="federated-switch-reason">
                {t('search.federated.switch.reason', { host: labelFor(pendingSwitch.hostId) })}
              </p>
              <p
                className="federated-switch-risk"
                data-testid="federated-switch-risk"
                data-risk={pendingSwitch.risk}
              >
                {t(
                  pendingSwitch.risk === 'running'
                    ? 'search.federated.switch.running'
                    : 'search.federated.switch.draft',
                )}
              </p>
              <div className="federated-switch-actions">
                <button
                  type="button"
                  className="btn small ghost"
                  data-testid="federated-switch-cancel"
                  onClick={() => setPendingSwitch(null)}
                >
                  {t('action.cancel')}
                </button>
                <button
                  type="button"
                  className="btn small primary"
                  data-testid="federated-switch-proceed"
                  disabled={opening !== null}
                  onClick={() => {
                    const spec = hosts.find((entry) => entry.hostId === pendingSwitch.hostId);
                    if (!spec?.config) {
                      setPendingSwitch(null);
                      notify(
                        t('search.federated.open.missingHost', {
                          host: labelFor(pendingSwitch.hostId),
                        }),
                        'error',
                      );
                      return;
                    }
                    void runSwitch(
                      pendingSwitch.hostId,
                      pendingSwitch.sessionId,
                      spec.config,
                    );
                  }}
                >
                  {t('search.federated.switch.proceed')}
                </button>
              </div>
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
