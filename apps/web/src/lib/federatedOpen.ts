/**
 * T686 — 「按 host 打开一条合并搜索结果」，以及侧栏入口的可见性。
 *
 * 这一层把 **决策** 和界面分开，只做三件纯/半纯的事：
 *
 *   1. **入口阈值**（`showsFederatedSidebarEntry`）：清单里 ≥2 台才出现侧栏入口；
 *      0 / 1 台时调用方条件挂载，**新增 DOM 节点恒为 0**（不是 `display:none`）。
 *   2. **命中行 → 主机**（`hitHostId`）：先看这一行命中的主机集合，当前连接在集合里
 *      就选当前连接（ADR §10.3 R3-3「当前机也有 ⇒ 就地打开」），否则按**展示顺序**
 *      取第一台。绝不读「全局 activeHost」——主机身份只来自这一行的 `hostIds`。
 *   3. **用那台主机自己的 client 打开**（`openFederatedHit`）：当前连接走
 *      `openLocal`（store 的 `selectSession`，与今天同一条路径）；非当前连接用
 *      **该行主机**的 client 读一次 `snapshot`，给出只读预览。找不到该主机的 client
 *      时返回 `missing-host` 而**不是**退回全局连接 —— 退回一次就是串台。
 *
 * 为什么非当前主机是「只读预览」而不是静默换连接：ADR §10.3 R3-4 规定浏览器端
 * 不换连接、不改 `nini.web.connection`（防止「静默换身份」）。桌面窗口的「换
 * client-1」是 R3-2 的另一条路径（`nini_desktop_connect_remote`），不在本模块。
 *
 * 纯逻辑（不含 DOM / React / 存储）：单测直接喂假 client，断言**调用落在哪台**。
 */

import type { SessionSnapshot } from '@nini/sdk-ts';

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

/* ------------------------------------------------------------------ 预览模型 */

/** 一条可渲染的消息（只取文本 part；工具/推理块不在预览里）。 */
export interface PreviewMessage {
  role: string;
  text: string;
}

export interface SessionPreview {
  sessionId: string;
  title: string;
  /** 最近 N 条，按时间正序（旧 → 新）。 */
  messages: PreviewMessage[];
}

export const PREVIEW_MESSAGE_LIMIT = 6;
export const PREVIEW_TEXT_CHARS = 240;
export const PREVIEW_TOTAL_CHARS = 2400;

function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function textOfParts(message: {
  parts?: ReadonlyArray<{ type?: unknown; text?: unknown }> | null;
}): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const pieces: string[] = [];
  for (const part of parts) {
    if (!part || part.type !== 'text') continue;
    if (typeof part.text !== 'string') continue;
    const text = squash(part.text);
    if (text) pieces.push(text);
  }
  return pieces.join(' ');
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * `GET /api/sessions/{id}/snapshot` → 预览。纯函数（不排序、不去重，只截断）：
 * 排序/去重规则属于搜索合并层，这里一个字都不改。
 *
 * `null` 表示「这份快照没有可用的会话」——调用方据此报错，而不是画一个空壳。
 */
export function previewFromSnapshot(
  snapshot: SessionSnapshot | null | undefined,
  limit: number = PREVIEW_MESSAGE_LIMIT,
): SessionPreview | null {
  const session = snapshot?.session;
  if (!session || typeof session.id !== 'string' || session.id.length === 0) return null;
  const rawMessages = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
  const texts = rawMessages
    .map((message) => ({
      role: typeof message.role === 'string' ? message.role : 'system',
      text: textOfParts(message),
    }))
    .filter((message) => message.text.length > 0);
  const tail = texts.slice(-Math.max(1, limit));

  let budget = PREVIEW_TOTAL_CHARS;
  const messages: PreviewMessage[] = [];
  for (const message of tail) {
    if (budget <= 0) break;
    const text = clip(message.text, Math.min(PREVIEW_TEXT_CHARS, budget));
    budget -= text.length;
    messages.push({ role: message.role, text });
  }

  return {
    sessionId: session.id,
    title: typeof session.title === 'string' && session.title ? session.title : session.id,
    messages,
  };
}

/* -------------------------------------------------------------------- 打开 */

/** `NiniClient.snapshot` 的结构面（测试注入的假 client 也满足它）。 */
export interface SnapshotCapableClient {
  snapshot(sessionId: string, options?: { cache?: boolean }): Promise<SessionSnapshot>;
}

/** 一台主机的 client（`FederatedHostSpec` 的 `client` 就长这样）。 */
export interface HostClientLike {
  hostId: string;
  client?: unknown;
}

export type OpenOutcome =
  /** 当前连接：走 store 的 `selectSession`（与今天完全相同的一条路径）。 */
  | { kind: 'local'; hostId: string; sessionId: string }
  /** 其它主机：用**该主机**的 client 读到的只读预览。 */
  | { kind: 'preview'; hostId: string; sessionId: string; preview: SessionPreview }
  /** 这一行没有 hostId（老数据 / 坏行）：不猜，直接报错。 */
  | { kind: 'no-host'; sessionId: string }
  /** 行里的主机不在清单里 / 没有可用 client：**不退回全局连接**。 */
  | { kind: 'missing-host'; hostId: string; sessionId: string }
  /** 该主机读快照失败（网络 / 404 / 权限）：报出主机与原因。 */
  | { kind: 'failed'; hostId: string; sessionId: string; reason: string };

export interface OpenFederatedHitInput {
  hit: HitHostsLike & { sessionId: string };
  currentHostId?: string | null;
  hostOrder?: readonly string[] | null;
  /** 参与扇出的主机（带 client）。 */
  hosts: readonly HostClientLike[];
  /** 当前连接的开会话语义（页面传 `selectSession`）。**只会**在 hostId 等于当前连接时被调用。 */
  openLocal: (sessionId: string) => unknown;
  previewLimit?: number;
}

function reasonOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === 'string' && message) return message;
  return String(error);
}

/**
 * 打开一条结果。**主机身份只来自这一行**（`hit.hostIds` + `hitHostId`）：
 *
 *   - 当前连接 ⇒ `openLocal(sessionId)`，一次；
 *   - 其它主机 ⇒ `hosts[hostId].client.snapshot(sessionId)`，返回预览；
 *   - client 缺失 / 没有 `snapshot` ⇒ `missing-host`，**绝不**调用 `openLocal`。
 *
 * 这个「绝不」是 T686 ③「同一 session id 在不同 host 上不串台」的实现位置：
 * 同一 id 出现在 A、B 两台时，两次调用分别打到 A、B 的 client，互不借用。
 */
export async function openFederatedHit(input: OpenFederatedHitInput): Promise<OpenOutcome> {
  const sessionId = input.hit.sessionId;
  const hostId = hitHostId(input.hit, {
    currentHostId: input.currentHostId ?? null,
    hostOrder: input.hostOrder ?? null,
  });
  if (hostId === null) return { kind: 'no-host', sessionId };

  if (hostId === (input.currentHostId ?? null)) {
    await input.openLocal(sessionId);
    return { kind: 'local', hostId, sessionId };
  }

  const host = input.hosts.find((entry) => entry.hostId === hostId);
  const client = host?.client as Partial<SnapshotCapableClient> | undefined;
  if (!client || typeof client.snapshot !== 'function') {
    return { kind: 'missing-host', hostId, sessionId };
  }

  try {
    const snapshot = await client.snapshot(sessionId, { cache: false });
    const preview = previewFromSnapshot(snapshot, input.previewLimit ?? PREVIEW_MESSAGE_LIMIT);
    if (!preview) {
      return { kind: 'failed', hostId, sessionId, reason: 'snapshot_unreadable' };
    }
    return { kind: 'preview', hostId, sessionId, preview };
  } catch (error) {
    return { kind: 'failed', hostId, sessionId, reason: reasonOf(error) };
  }
}
