/**
 * T681 阶段 C — Web 侧联邦搜索：扇出封装 + 纯展示模型。
 *
 * 这一层只做两件事，且都尽量与 React / DOM 无关：
 *
 *   1. **扇出**（`buildFederatedHosts` / `runFederatedPage`）：把一份**注入的**
 *      主机清单变成 SDK 的 `FederatedHost[]`，调 `federatedSearch` 取一页合并结果。
 *      Web 目前**没有**多 host 数据源（只有一个 `NiniClient` 连接），所以这里不造
 *      数据源——主机清单一律由调用方注入；缺的那部分见报告里的阶段 D 待办。
 *   2. **展示模型**（`accumulateFederatedPage` 及若干文案函数）：把一页（可多页累加）
 *      变成「合并行 + 每台状态 + 空窗 + 重复提示」的纯结构，让组件只负责画。
 *
 * 三条铁律（T673 P1-2 的教训）：
 *
 *   - **「某台没答」不是「没有结果」**：状态用 `status.*` 文案逐台说清；
 *   - **缺数据要指向主机与时间段**：`skipped` 的 `(from, to]` 直接翻成一句人话；
 *   - **单台零变化**：`isFederated()` 为假时调用方走今天的路径，本模块不渲染任何东西。
 */

import { NiniClient, federatedSearch } from '@nini/sdk-ts';
import type {
  FederatedHit,
  FederatedHost,
  FederatedPage,
  FederatedSearchOptions,
  FederatedStatus,
  SearchRecentCapable,
} from '@nini/sdk-ts';

import { t } from './i18n';

/** 合并至少需要两台；一台走今天的单机路径（零变化）。 */
export const FEDERATED_MIN_HOSTS = 2;

/**
 * 一台参与合并的主机。
 *
 * 真实运行用 `baseUrl` + `token`（每台一条 `NiniClient.direct`）；测试可以塞一个
 * 现成的 `client`，于是不必真的起 HTTP——但仍走**真的** `federatedSearch`。
 */
export interface FederatedHostSpec {
  hostId: string;
  baseUrl?: string;
  token?: string;
  client?: SearchRecentCapable;
}

/** 少于一页（或没有多 host 数据源）→ 调用方应继续用单机路径。 */
export function isFederated(hosts: readonly FederatedHostSpec[] | null | undefined): boolean {
  return (hosts?.length ?? 0) >= FEDERATED_MIN_HOSTS;
}

/** 注入清单 → SDK 的 host 列表。每台一个 `NiniClient.direct`（或测试注入的 client）。 */
export function buildFederatedHosts(specs: readonly FederatedHostSpec[]): FederatedHost[] {
  return specs.map((spec) => ({
    hostId: spec.hostId,
    client:
      spec.client ??
      NiniClient.direct({
        baseUrl: spec.baseUrl ?? '',
        token: spec.token ?? '',
        clientKind: 'web',
      }),
  }));
}

/** 取一页合并结果。`opts` 只透传 `limit` / `cursor` / `budgetMs`。 */
export function runFederatedPage(
  specs: readonly FederatedHostSpec[],
  q: string,
  opts: FederatedSearchOptions = {},
): Promise<FederatedPage> {
  return federatedSearch(buildFederatedHosts(specs), q, opts);
}

/* ------------------------------------------------------------------ 展示模型 */

/** 一条合并行：SDK 的 hit 加上「几台命中」的整数（供「N 台」徽标）。 */
export interface FederatedDisplayItem extends FederatedHit {
  hostCount: number;
}

/** 一台的最新状态（取最后一次出现它的那一页）。 */
export interface FederatedHostStatus {
  hostId: string;
  status: FederatedStatus;
  degraded?: boolean;
  degradedReason?: string;
}

/** 一个空窗：`from` 更新端、`to` 更旧端；`null` 表示「从最新 / 到最新」。 */
export interface SkippedView {
  host: string;
  fromT: string | null;
  toT: string | null;
}

/** 可累加、可直接渲染的联邦视图。 */
export interface FederatedView {
  query: string;
  items: FederatedDisplayItem[];
  hostOrder: string[];
  statuses: Record<string, FederatedHostStatus>;
  skipped: SkippedView[];
  duplicatesSuppressed: number;
  seenDropped: number;
  partial: boolean;
  hasMore: boolean;
  cursor: string | null;
  /** 已累加的页数（0 = 还没搜过）。 */
  pages: number;
}

const identityOf = (hit: { sessionId: string; messageId: string }): string =>
  `${hit.sessionId}\u0000${hit.messageId}`;

export function emptyFederatedView(query: string, hostOrder: readonly string[]): FederatedView {
  return {
    query,
    items: [],
    hostOrder: [...hostOrder],
    statuses: {},
    skipped: [],
    duplicatesSuppressed: 0,
    seenDropped: 0,
    partial: false,
    hasMore: false,
    cursor: null,
    pages: 0,
  };
}

/**
 * 把新的一页折叠进已累加的视图。
 *
 * - 行：按 `(sessionId, messageId)` 去重；同一消息在多台命中时**合并 hostIds**，
 *   `hostCount` 取合并后的大小（「2 台」）。
 * - 状态：每台取**较新一页**的状态（后到覆盖先到）。
 * - 空窗：`unanswered[].skipped` 累加并按 `(host, from, to)` 去重。
 * - 计数：`duplicatesSuppressed` / `seenDropped` 取 SDK 给的累计值（本来就是跨页累计）。
 */
export function accumulateFederatedPage(
  prev: FederatedView | null,
  page: FederatedPage,
  hostOrder: readonly string[],
): FederatedView {
  const base = prev ?? emptyFederatedView('', hostOrder);
  const index = new Map<string, FederatedDisplayItem>();
  for (const item of base.items) index.set(identityOf(item), item);
  for (const item of page.items) {
    const key = identityOf(item);
    const itemHosts = item.hostIds ?? [];
    const existing = index.get(key);
    if (existing) {
      const hosts = new Set([...existing.hostIds, ...itemHosts]);
      existing.hostIds = [...hosts];
      existing.hostCount = hosts.size;
      continue;
    }
    index.set(key, {
      sessionId: item.sessionId,
      messageId: item.messageId,
      snippet: item.snippet,
      score: item.score,
      createdAt: item.createdAt,
      hostIds: [...itemHosts],
      hostCount: itemHosts.length,
    });
  }

  const statuses: Record<string, FederatedHostStatus> = { ...base.statuses };
  for (const report of page.hosts) {
    statuses[report.hostId] = {
      hostId: report.hostId,
      status: report.status,
      degraded: report.degraded,
      degradedReason: report.degradedReason,
    };
  }

  const skipped: SkippedView[] = [...base.skipped];
  const seenSkip = new Set(skipped.map((w) => `${w.host}\u0000${w.fromT ?? ''}\u0000${w.toT ?? ''}`));
  for (const entry of page.unanswered) {
    if (!entry.skipped) continue;
    const view: SkippedView = {
      host: entry.hostId,
      fromT: entry.skipped.from ? entry.skipped.from.t : null,
      toT: entry.skipped.to ? entry.skipped.to.t : null,
    };
    const key = `${view.host}\u0000${view.fromT ?? ''}\u0000${view.toT ?? ''}`;
    if (seenSkip.has(key)) continue;
    seenSkip.add(key);
    skipped.push(view);
  }

  return {
    query: base.query,
    items: [...index.values()],
    hostOrder: [...hostOrder],
    statuses,
    skipped,
    duplicatesSuppressed: page.duplicatesSuppressed,
    seenDropped: page.seenDropped,
    partial: base.partial || page.partial,
    hasMore: page.hasMore,
    cursor: page.cursor,
    pages: base.pages + 1,
  };
}

/* -------------------------------------------------------------------- 文案 */

/** 一台的状态文案（`degraded` 时括号里补上原因），永远不是「没有结果」。 */
export function hostStatusText(status: FederatedHostStatus): string {
  const label = t(`search.federated.status.${status.status}`);
  if (!status.degraded) return label;
  return t('search.federated.degraded', {
    status: label,
    reason: degradedReasonText(status.degradedReason),
  });
}

/** 已知降级原因的本地化；未知原因原样展示（不吞掉后端给的词）。 */
function degradedReasonText(reason: string | undefined): string {
  if (!reason) return '';
  const key = `search.federated.degraded.${reason}`;
  const value = t(key);
  return value === key ? reason : value;
}

/** 「某台在 from 到 to 之间缺数据」（from/to 为 null 时落到「最新」）。 */
export function skipWindowText(window: SkippedView): string {
  // Both ends unknown = the host never answered at all (terminal status with no
  // anchor, T689 §25.9.1). Rendering 「最新 到 最新」 here would claim a zero-width
  // gap — i.e. "nothing is missing" — which is exactly the misreading this helper
  // exists to prevent.
  if (window.fromT === null && window.toT === null) {
    return t('search.federated.skippedAll', { host: window.host });
  }
  const newest = t('search.federated.edgeNewest');
  return t('search.federated.skipped', {
    host: window.host,
    from: window.fromT ?? newest,
    to: window.toT ?? newest,
  });
}

/** 「更早的页可能重复」——只在有抑制/淘汰时出现，且说清是重复不是遗漏。 */
export function duplicateNotice(view: FederatedView): string | null {
  if (view.duplicatesSuppressed <= 0 && view.seenDropped <= 0) return null;
  return t('search.federated.duplicates', {
    suppressed: view.duplicatesSuppressed,
    dropped: view.seenDropped,
  });
}

/** 「N 台」徽标（调用方只在 `count > 1` 时渲染）。 */
export function hostBadge(count: number): string {
  return t('search.federated.hostCount', { count });
}
