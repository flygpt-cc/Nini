/**
 * What the transcript area paints when a conversation is opened.
 *
 *   node-side: `apps/web/scripts/chat-enter-first-frame.test.mjs`
 *
 * 用户要求（2026-12-11）：「各端点击进入对话页进入后把加载逻辑去掉」——点会话
 * 进对话页不能再先给一整屏「加载中」空态。三态是**互斥**的，判据只看两个输入：
 *
 *   - `messageCount > 0` → `content`：store 里已有这一页的消息（缓存命中、切回
 *     已加载会话），首帧直接渲染，不空一帧、不发请求；
 *   - `messageCount === 0 && historyReady` → `empty`：这一页确实读完了，它就是
 *     没有消息（保留 `empty.messages` 的原有语义）；
 *   - `messageCount === 0 && !historyReady` → `skeleton`：还没读到，给 3–4 条
 *     骨架行占位。既有「切会话时顶上消息丢失」的观感（旧消息立刻消失、新消息
 *     还没到）仍由骨架承担，而不是整屏空态。
 *
 * 纯函数、无依赖：node 的类型擦除可以直接 import 它，测试断言的正是渲染分支。
 */
export type TranscriptPlaceholder = 'content' | 'skeleton' | 'empty';

export function transcriptPlaceholder(input: {
  /** Number of message ids already in the store for the open session. */
  messageCount: number;
  /** `state.historyLoaded[sessionId]` — the first page has been read. */
  historyReady: boolean;
}): TranscriptPlaceholder {
  if (input.messageCount > 0) return 'content';
  return input.historyReady ? 'empty' : 'skeleton';
}
