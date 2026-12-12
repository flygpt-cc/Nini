/**
 * T754 — 「这条会话属于这个 agent 吗？」
 *
 * 两个调用方必须用**同一条规则**：本地 seed（`local/read.ts`）与列表 store 的
 * 原地裁剪（`store/StoreProvider.tsx`）。规则不是手机发明的，它就是守护进程
 * `?agent=` 过滤那一条（`apps/nini-service/nini_service/routes.py` 的
 * `_belongs_to_agent`）：
 *
 *   - 行上写了 agent（协议字段 `agent`；本地文档也可能是列名 `agent_id`）⇒
 *     相等才算，不等就不是；
 *   - 行上没写 ⇒ **无法证明**它属于这个 agent ⇒ 不算。守护进程同样不返回它；
 *     单 runtime 守护进程有一条「runtime 自己就是这个 agent」的兜底，手机不知道
 *     runtime 的 id，所以这里没有——筛出来的只会少不会多，而少的那些由网络页补。
 *
 * 空 id = 没有筛选（把行全留下）：方向选「宁可多留」，一个拼错/为空的 scope 不能
 * 让用户的列表整片消失。
 *
 * 纯函数、无 import：node 的类型擦除可以直接 import，测试断言的正是这条规则。
 */

/** Does this session row belong to `agentId`? (Empty `agentId` = no filter.) */
export function sessionBelongsToAgent(
  row: Readonly<Record<string, unknown>>,
  agentId: string,
): boolean {
  if (!agentId) return true;
  const named = nameOf(row);
  if (named === null) return false;
  return named === agentId;
}

function nameOf(row: Readonly<Record<string, unknown>>): string | null {
  const owns = (value: unknown): value is string => typeof value === 'string' && value !== '';
  if (owns(row.agent)) return row.agent;
  if (owns(row.agent_id)) return row.agent_id;
  return null;
}
