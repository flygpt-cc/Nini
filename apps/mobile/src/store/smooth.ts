/**
 * T754 — 这次 dispatch 会**加**东西到屏幕上吗？（平滑更新的唯一判据）
 *
 * 放在 reducer 旁边而不是各屏：`LayoutAnimation` 只对**下一次**布局生效，所以
 * 决定必须在状态更新之前做。判断规则本身在 `layout/smooth.ts`（首帧不动画、
 * 没变不动画），这里只负责把 action 翻译成「哪些 id 已经在屏幕上」。
 *
 * 对着 chat 的四种 path：
 *   - `sessions`：合并一页 / 本地 seed —— 新 id 才算结构性变化；
 *   - `messages` / `snapshot`：一条新消息（同一批里重复 id 不算）；
 *   - `event`：只有 `message.created` / `message.updated` 会插入一行，且要 id 真的
 *     是新的；`part.delta` 之类的流式增量一律不算。
 */

import { layoutSignature, shouldAnimateLayout } from '../layout/smooth';
import type { ChatAction, ChatState } from './reducer';

function idsOf(rows: ReadonlyArray<{ id?: unknown }> | null | undefined): string[] {
  if (!rows) return [];
  const ids: string[] = [];
  for (const row of rows) {
    const id = row && typeof row.id === 'string' ? row.id : '';
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * 屏幕上已有 `known` 这些行，再来 `rows` —— 值得动画吗？
 *
 * 两个条件缺一不可：真的来了不认识的 id（结构增量），而且屏幕上**本来就有东西**
 * （`layoutSignature` 非空）。首帧从无到有直接画：冷启动最怕的就是那一下。
 */
function animates(known: Iterable<string>, rows: ReadonlyArray<{ id?: unknown }> | null | undefined): boolean {
  const current = [...known];
  const seen = new Set(current);
  const fresh = idsOf(rows).filter((id) => !seen.has(id));
  if (fresh.length === 0) return false;
  return shouldAnimateLayout(layoutSignature(current), layoutSignature([...current, ...fresh]));
}

function knownMessageIds(state: ChatState, sessionId: string): Set<string> {
  const rows = state.messages[sessionId] ?? [];
  return new Set(rows.map((row) => row.id));
}

/** `true` = the next layout pass should animate (a row appeared). */
export function animatesLayout(state: ChatState, action: ChatAction): boolean {
  switch (action.type) {
    case 'sessions':
      return animates(Object.keys(state.sessions), action.sessions);
    case 'messages':
      return animates(knownMessageIds(state, action.sessionId), action.messages);
    case 'snapshot':
      return animates(knownMessageIds(state, action.snapshot.session.id), action.snapshot.messages);
    case 'event': {
      const event = action.event as unknown as {
        type?: unknown;
        data?: { message?: { id?: unknown; session?: unknown } };
      };
      if (event?.type !== 'message.created' && event?.type !== 'message.updated') return false;
      const message = event.data?.message;
      const id = typeof message?.id === 'string' ? message.id : '';
      const session = typeof message?.session === 'string' ? message.session : '';
      if (!id || !session) return false;
      return !knownMessageIds(state, session).has(id) && animates(
        knownMessageIds(state, session),
        [{ id }],
      );
    }
    default:
      return false;
  }
}
