/**
 * T686 / T731 — 「按 host 打开一条合并搜索结果」，以及侧栏入口的可见性。
 *
 * 这一层把 **决策** 和界面分开，只做三件纯/半纯的事：
 *
 *   1. **入口阈值**（`showsFederatedSidebarEntry`）：清单里 ≥2 台才出现侧栏入口；
 *      0 / 1 台时调用方条件挂载，**新增 DOM 节点恒为 0**（不是 `display:none`）。
 *   2. **命中行 → 主机**（`hitHostId`）：先看这一行命中的主机集合，当前连接在集合里
 *      就选当前连接（ADR §10.3 R3-3「当前机也有 ⇒ 就地打开」），否则按**展示顺序**
 *      取第一台。绝不读「全局 activeHost」——主机身份只来自这一行的 `hostIds`。
 *   3. **切过去再打开**（`switchTo`）：T686 时非当前主机只给只读预览；T731 起用户
 *      拍板改成「点开即切连接并续聊」——切完那条会话必须是**可对话**的。
 *
 * R3-4 与这件事不冲突：ADR 禁止的是**静默**换连接（用户点一下聊天就换了身份）。
 * 这里是一条**显式**切换 —— 换之前 `switchRisk` 把「这一下会丢什么」摊在用户面前
 * （运行中的回合 / 未发送的草稿），用户点了「仍然切换」才动连接；失败必须回退到
 * 原连接，绝不把窗口留在半切换状态（`status: error` + 没有 transport）。
 *
 * 切换本身**不新造一套**：`connect` 就是 store 的 `connectLive`，那条路径已经负责
 * 持久化 `nini.web.connection`（`saveConnection`）并重建 transport（`bootstrap`
 * 先关旧 stream/transport 再连）。这里只负责顺序、可见状态与回退。
 *
 * 纯逻辑（不含 DOM / React / 存储）：单测直接喂假 connect/readConnection，断言
 * **调用落在哪台**、失败时回退到哪台。
 */

import type { ConnectionConfig } from './connection';

/** 侧栏入口阈值：清单 ≥2 台（0/1 台 = 单机侧栏，一个节点都不加）。 */
export const FEDERATED_ENTRY_MIN_HOSTS = 2;

/**
 * 侧栏「搜索所有主机」入口是否渲染。
 *
 * 只认清单条数：`0 / 1 / 非数字` 全部为假 ⇒ 调用方 `{entry && <button/>}` 渲染
 * 出 0 个节点（G-ZERO 的「新增 DOM 0」就钉在这个返回值上）。
 */
export function showsFederatedSidebarEntry(hostCount: number): boolean {
  if (typeof hostCount !== 'number' || !Number.isFinite(hostCount)) return false;
  return hostCount >= FEDERATED_ENTRY_MIN_HOSTS;
}

/* ---------------------------------------------------------------- 命中 → 主机 */

/** 合并行的主机维度（`FederatedDisplayItem` 满足它）。 */
export interface HitHostsLike {
  hostIds?: readonly string[] | null;
}

export interface HitHostOptions {
  /** 当前连接的 hostId（不可表达时为 null：老 daemon 没有 `user_id`）。 */
  currentHostId?: string | null;
  /** 展示顺序（`hostOrder`）；决定同一行多台命中时选哪台。 */
  hostOrder?: readonly string[] | null;
}

/** 去重 + 去掉坏值；顺序按 SDK 给的（= 先到先得）。 */
export function hitHostIds(hit: HitHostsLike): string[] {
  const raw = hit.hostIds;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id !== 'string' || id.length === 0) continue;
    seen.add(id);
  }
  return [...seen];
}

/**
 * 这一行应该在**哪台**上打开。规则（顺序固定，不含「全局 activeHost」）：
 *
 *   1. 命中的主机里有当前连接 ⇒ 当前连接（R3-3：当前机也有就就地打开）；
 *   2. 否则按 `hostOrder` 取这一行里最靠前的那台（展示顺序 = 用户看到的顺序）；
 *   3. 都没有 ⇒ `null`（调用方必须报「这条没有主机信息」，不能猜一台）。
 */
export function hitHostId(hit: HitHostsLike, options: HitHostOptions = {}): string | null {
  const hosts = hitHostIds(hit);
  if (hosts.length === 0) return null;
  const current = options.currentHostId ?? null;
  if (current !== null && hosts.includes(current)) return current;
  for (const id of options.hostOrder ?? []) {
    if (hosts.includes(id)) return id;
  }
  return hosts[0];
}

/* ------------------------------------------------------------------ 切换风险 */

/**
 * 切换连接会让**这个窗口**离开当前主机。两样东西最容易被静默丢掉：
 *
 *   - `running`：当前会话有回合在跑。切走不是「少看一屏」，而是断开这条事件流
 *     （`turn.*` / `part.*` 不再进来），用户会以为消息已经发出去了；
 *   - `draft`：composer 里还有没发出去的文本。重建 transport 会重挂 composer，
 *     这段字就没了。
 */
export interface SwitchPending {
  /** 当前会话 composer 里的文本（`null` / 空白 = 没有草稿）。 */
  draft?: string | null;
  /** 当前会话有回合在跑（服务端 `status: running`，或本地下发后的乐观 running）。 */
  running?: boolean;
}

export type SwitchRisk = 'running' | 'draft';

/**
 * 现在切走会让用户损失什么；`null` = 没有需要提醒的东西。
 *
 * 回合**优先**于草稿：两者同时存在时先讲回合——只提草稿会让用户以为「把字贴回来
 * 就没事了」，而真正危险的是断掉的事件流。
 */
export function switchRisk(pending: SwitchPending): SwitchRisk | null {
  if (pending.running === true) return 'running';
  const draft = typeof pending.draft === 'string' ? pending.draft.trim() : '';
  return draft.length > 0 ? 'draft' : null;
}

/**
 * 读当前会话 composer 的草稿。
 *
 * `/search` 路由不挂 composer（`AppLayout` 在 `view === 'search'` 时渲染搜索页而不是
 * `ChatView`），所以今天的调用点拿到的是空串 —— 这正是「没有草稿」的实话，不是
 * 「假装检查过」。`root` 可注入，单测不用 DOM 就能钉住选择器与类型守卫。
 */
export function composerDraft(
  root?: { querySelector(selector: string): unknown } | null,
): string {
  const scope = root ?? (typeof document === 'undefined' ? null : document);
  if (!scope) return '';
  const element = scope.querySelector('.composer textarea') as { value?: unknown } | null;
  return typeof element?.value === 'string' ? element.value : '';
}

/* -------------------------------------------------------------------- 切换 */

/** `connect` 之后连接的真实样子（页面从 `useStore.getState()` 读出来）。 */
export interface SwitchConnection {
  status: string;
  /** `server.user_id` → `hostIdFor`；老 daemon 没有 `user_id` ⇒ null。 */
  hostId: string | null;
  activeSessionId: string | null;
  pendingSessionId: string | null;
  /** 失败时的可读原因（store 的 `error`）。 */
  error?: string;
}

export interface SwitchConfirmContext {
  hostId: string;
  hostLabel: string;
  sessionId: string;
}

export interface SwitchToInput {
  hostId: string;
  hostLabel?: string;
  sessionId: string;
  /** 注册表条目里的连接配置（`loadHosts` 已把秘密合并回来）。 */
  config: ConnectionConfig;
  /** 用户马上要失去的东西；见 {@link switchRisk}。 */
  pending?: SwitchPending;
  /** 调用方已经问过用户并得到同意（页面自己渲染确认条时用这个）。 */
  confirmed?: boolean;
  /** 或者把确认交给这里：返回 `false` / 不提供 = 不切。 */
  confirm?: (risk: SwitchRisk, context: SwitchConfirmContext) => Promise<boolean> | boolean;
  /** store 的 `connectLive`：持久化连接 + 重建 transport（既有路径）。 */
  connect: (config: ConnectionConfig) => Promise<void>;
  /** store 的 `selectSession`：与「当前主机的行」完全同一条打开路径。 */
  openSession: (sessionId: string) => Promise<unknown> | unknown;
  /** 读连接现状（成功判据与「打开的是哪条」都靠它）。 */
  readConnection: () => SwitchConnection;
  /** 切失败时回到原来的连接；不提供 = 无法回退（调用方必须提示已断开）。 */
  rollback?: () => Promise<void>;
  /** 原连接的 hostId：回退也要验证落回了同一台。 */
  previousHostId?: string | null;
  /**
   * 切之前先拆掉「绑定在旧连接上的本地状态」（页面传 `localBoot.stopLocal`）。
   *
   * 这不是可选的美化：本地读层（T654）是按**账号**开库的单例，只 `startLocal`
   * 一次就复用；不拆就换账号，`bootstrap` 的「本地先行首屏」会把**上一台主机**的
   * 会话行搬进新主机的列表（同一个 session id 甚至会把旧主机的正文喂给本地读路径）。
   */
  prepare?: () => Promise<unknown> | unknown;
  /** 「正在切换到 <host>」的可见状态；**成功、失败、取消都会清空**。 */
  markSwitching?: (label: string | null) => void;
}

export type SwitchOutcome =
  /** 连接已是那台，且那条会话确实被打开了（= 可以续聊）。 */
  | { kind: 'switched'; hostId: string; sessionId: string }
  /** 用户在确认里选了「取消」：一个字节都没动。 */
  | { kind: 'cancelled'; hostId: string; sessionId: string; risk: SwitchRisk }
  /** 连接没建起来；`rolledBack` 说明是否已经回到原连接。 */
  | {
      kind: 'not-connected';
      hostId: string;
      sessionId: string;
      reason: string;
      rolledBack: boolean;
    }
  /** 切到了那台，但会话不在它的列表里（搜索结果过期 / 已删除）。 */
  | { kind: 'session-missing'; hostId: string; sessionId: string };

function reasonOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === 'string' && message) return message;
  return String(error);
}

/**
 * 切到 `hostId` 那台，然后把 `sessionId` 打开。
 *
 * 顺序是**不可换**的：
 *
 *   1. 风险确认（没有通道就不切 —— 宁可不动，也不静默丢掉运行中的回合）；
 *   2. `connect(config)`：store 的 `connectLive`，内部 `saveConnection` + `bootstrap`；
 *   3. 用**连接现状**判定成败（`bootstrap` 吞异常，只看它有没有抛不够）；
 *      —— 失败 ⇒ `rollback()`，并验证落回了 `previousHostId`；
 *   4. 成功 ⇒ `openSession(sessionId)`，再验证「打开的就是那条」（`activeSessionId`
 *      或延迟切换时的 `pendingSessionId`）。验证不过就照实报 `session-missing`，
 *      绝不假装打开成功。
 */
export async function switchTo(input: SwitchToInput): Promise<SwitchOutcome> {
  const { hostId, sessionId } = input;
  const hostLabel = input.hostLabel && input.hostLabel.length > 0 ? input.hostLabel : hostId;
  const risk = switchRisk(input.pending ?? {});

  if (risk !== null) {
    const proceed =
      input.confirmed === true
        ? true
        : input.confirm
          ? (await input.confirm(risk, { hostId, hostLabel, sessionId })) === true
          : false;
    if (!proceed) return { kind: 'cancelled', hostId, sessionId, risk };
  }

  input.markSwitching?.(hostLabel);
  try {
    // 先把旧连接绑定的本地状态拆掉，再连新的：顺序不可换 —— 反过来的话
    // `bootstrap` 的「本地先行首屏」会拿旧账号的库去填新主机的列表。
    // 拆失败不拦切换（本地层只是缓存，网络读才是真相），但绝不让它把异常当成
    // 「切换失败」——那会把用户留在原地还以为换过连接了。
    if (input.prepare) {
      try {
        await input.prepare();
      } catch {
        /* best effort：见上 */
      }
    }
    let reason = '';
    try {
      await input.connect(input.config);
    } catch (error) {
      // 既有 `connectLive` 不抛（失败落在 store.status），但别依赖这一点。
      reason = reasonOf(error);
    }

    const landed = input.readConnection();
    if (!reason) {
      if (landed.status !== 'connected') reason = landed.error || `status:${landed.status}`;
      else if (landed.hostId !== hostId) reason = `host:${landed.hostId ?? 'unknown'}`;
    }

    if (reason) {
      // 半切换 = `status: error` + 没有 transport（控制台已被丢回连接页）。回退。
      let rolledBack = false;
      if (input.rollback) {
        try {
          await input.rollback();
          const back = input.readConnection();
          const sameHost = input.previousHostId == null || back.hostId === input.previousHostId;
          rolledBack = back.status === 'connected' && sameHost;
        } catch {
          rolledBack = false;
        }
      }
      return { kind: 'not-connected', hostId, sessionId, reason, rolledBack };
    }

    await input.openSession(sessionId);
    const after = input.readConnection();
    const opened =
      after.activeSessionId === sessionId || after.pendingSessionId === sessionId;
    if (!opened) return { kind: 'session-missing', hostId, sessionId };
    return { kind: 'switched', hostId, sessionId };
  } finally {
    input.markSwitching?.(null);
  }
}
