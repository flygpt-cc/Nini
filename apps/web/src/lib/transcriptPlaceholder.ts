/**
 * What the transcript area paints when a conversation is opened.
 *
 *   node-side: `apps/web/scripts/chat-enter-first-frame.test.mjs`
 *
 * 用户要求（2026-12-11）：「各端点击进入对话页进入后把加载逻辑去掉」——点会话
 * 进对话页不能再先给一整屏「加载中」空态。四态是**互斥**的，判据只看三个输入：
 *
 *   - `messageCount > 0` → `content`：store 里已有这一页的消息（缓存命中、切回
 *     已加载会话），首帧直接渲染，不空一帧、不发请求；
 *   - `messageCount === 0 && historyReady` → `empty`：这一页确实读完了，它就是
 *     没有消息（保留 `empty.messages` 的原有语义）；
 *   - `messageCount === 0 && !historyReady && offline` → `offline`（T656）：连接
 *     已经断了，本地也没有这段会话 —— 骨架会一直转下去，所以换成一句明确的
 *     「离线：本地没有这段会话的缓存」；
 *   - 其余（`messageCount === 0 && !historyReady`）→ `skeleton`：还没读到，给
 *     3–4 条骨架行占位。既有「切会话时顶上消息丢失」的观感（旧消息立刻消失、
 *     新消息还没到）仍由骨架承担，而不是整屏空态。
 *
 * 纯函数、无依赖：node 的类型擦除可以直接 import 它，测试断言的正是渲染分支。
 */
export type TranscriptPlaceholder = 'content' | 'skeleton' | 'empty' | 'offline';

export function transcriptPlaceholder(input: {
  /** Number of message ids already in the store for the open session. */
  messageCount: number;
  /** `state.historyLoaded[sessionId]` — the first page has been read. */
  historyReady: boolean;
  /** T656: the connection is down (`status === 'error'`). Default `false`. */
  offline?: boolean;
}): TranscriptPlaceholder {
  if (input.messageCount > 0) return 'content';
  if (input.historyReady) return 'empty';
  return input.offline ? 'offline' : 'skeleton';
}
