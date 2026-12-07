/**
 * 子代理只读 transcript 的取数（用户要求：点子代理行 → 全屏模态框，
 * 「`getSnapshot` 按需拉」）。
 *
 * 为什么单独一个文件：ChatScreen 的 `openSession` 会把快照写进 store、推进
 * `last_seq` 游标，那是**当前会话**的状态，不能被一个只读弹窗借用（否则子代理
 * 的快照会顶掉正在看的会话，重连的 `since=` 也跟着错）。这里只做两件事：
 *
 *   1. 拼路径 —— `GET /api/sessions/{id}/snapshot?limit=N`，更早的页
 *      `GET /api/sessions/{id}/messages?limit=N&before=<cursor>`（与 store 的
 *      分页同一条路由，只是结果留在弹窗里）；
 *   2. 把线上 payload 规整成能直接喂 `group()` 的消息数组（坏行丢掉，不抛）。
 *
 * 零运行时依赖（只有 `import type`），`scripts/running-panel.test.mjs` 直接
 * import 本文件。
 */

import type { Message, Part } from '../api/types';

/** 弹窗一页的消息数：子代理的 transcript 通常远小于主会话。 */
export const CHILD_PAGE_SIZE = 30;

/** 快照路径（`limit` 决定首屏一页）。 */
export function childSnapshotPath(childId: string, limit = CHILD_PAGE_SIZE): string {
  return `/api/sessions/${encodeURIComponent(childId)}/snapshot?limit=${limit}`;
}

/** 更早一页：游标是 `oldest_seq`，服务端不给序号时退到最早一条消息 id。 */
export function childOlderPath(
  childId: string,
  before: string | number,
  limit = CHILD_PAGE_SIZE,
): string {
  return `/api/sessions/${encodeURIComponent(childId)}/messages?limit=${limit}&before=${encodeURIComponent(
    String(before),
  )}`;
}

/** 弹窗里的消息：`parts` 已规整为数组，`role` 已收窄。 */
export interface ChildMessage extends Message {
  parts: Part[];
  role: 'user' | 'assistant' | 'system';
  created_at: string;
}

export interface ChildPage {
  messages: ChildMessage[];
  /** 服务端还有更早的消息。 */
  hasMore: boolean;
  /** 下一页的游标；`null` 表示只能退到最早一条消息 id。 */
  oldestSeq: number | null;
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parsePart(raw: unknown): Part | null {
  const r = rec(raw);
  const id = str(r.id);
  const type = str(r.type);
  if (!id || !type) return null;
  return r as unknown as Part;
}

function parseMessage(raw: unknown): ChildMessage | null {
  const r = rec(raw);
  const id = str(r.id);
  if (!id) return null;
  const role = r.role === 'user' || r.role === 'system' ? r.role : 'assistant';
  const parts = Array.isArray(r.parts)
    ? r.parts.map(parsePart).filter((part): part is Part => part !== null)
    : [];
  return {
    ...(r as unknown as Message),
    id,
    role,
    created_at: str(r.created_at) || str(r.created_at_ms),
    parts,
  };
}

function parseMessages(raw: unknown): ChildMessage[] {
  const items = Array.isArray(raw) ? raw : [];
  return items.map(parseMessage).filter((message): message is ChildMessage => message !== null);
}

/** 一页的 `has_more` / `oldest_seq`；两个字段都是 additively optional。 */
function pageFlags(raw: unknown): { hasMore: boolean; oldestSeq: number | null } {
  const r = rec(raw);
  const seq =
    typeof r.oldest_seq === 'number' && Number.isFinite(r.oldest_seq) ? r.oldest_seq : null;
  return { hasMore: r.has_more === true, oldestSeq: seq };
}

/** `GET …/snapshot` → 首屏一页（`messages` 缺省为空，永不抛）。 */
export function parseChildSnapshot(raw: unknown): ChildPage {
  const r = rec(raw);
  return { messages: parseMessages(r.messages), ...pageFlags(r) };
}

/** `GET …/messages` → 更早一页（裸数组或 `{items}` 都认）。 */
export function parseChildOlderPage(raw: unknown): ChildPage {
  const r = rec(raw);
  const items = Array.isArray(raw) ? raw : r.items;
  return { messages: parseMessages(items), ...pageFlags(r) };
}

/** 本模块需要的 client 切片（`NiniClient` 与测试假件都满足）。 */
export interface ChildTranscriptClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/** 打开弹窗时按需拉快照（不进 store、不动主会话的游标）。 */
export async function loadChildSnapshot(
  client: ChildTranscriptClient,
  childId: string,
): Promise<ChildPage> {
  const raw = await client.transport.request<unknown>('GET', childSnapshotPath(childId));
  return parseChildSnapshot(raw);
}

/** 「加载更早」：拿已加载窗口的最早位置再向服务端要一页。 */
export async function loadOlderChildPage(
  client: ChildTranscriptClient,
  childId: string,
  page: ChildPage,
): Promise<ChildPage> {
  const cursor = page.oldestSeq ?? page.messages[0]?.id ?? null;
  if (cursor === null || cursor === '') {
    return { messages: [], hasMore: false, oldestSeq: null };
  }
  const raw = await client.transport.request<unknown>('GET', childOlderPath(childId, cursor));
  return parseChildOlderPage(raw);
}
