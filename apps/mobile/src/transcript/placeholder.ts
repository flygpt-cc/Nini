/**
 * 手机端对话页「列表为空」到底该画什么（2026-12-11）。
 *
 *   node apps/mobile/scripts/chat-enter-first-frame.test.mjs
 *
 * 用户要求：「各端点击进入对话页进入后把加载逻辑去掉」——点会话进对话页不能再
 * 先闪一屏「空白 → 内容」。四种情况互斥，判据只看三个输入：
 *
 *   - `messageCount > 0` → `null`（不空）：store 里已有这一页的消息（这次进来
 *     之前读过 / 刚刚流式追加过），列表直接渲染，第一帧就是内容；
 *   - 没连接（`ready === false`）→ `'wait-ready'`：保留原来的「未连接」语义
 *     （`mobile.chat.waitReady`）。它是**连接态**，不是历史加载态；
 *   - 已连接但这一页还没读到（`historyKnown === false`）→ `'skeleton'`：画
 *     3–4 条骨架行，而不是 `empty.messages`（「还没有消息」是假话）；
 *   - 已连接且这一页读完了（`historyKnown === true`）→ `'empty'`：真的没有
 *     消息，保留 `empty.messages` 的原有语义。
 *
 * 纯函数、无 import：node 的类型擦除可以直接 import 它，测试断言的正是分支。
 */
export type EmptyTranscript = 'wait-ready' | 'skeleton' | 'empty' | null;

export function emptyTranscriptKind(input: {
  /** `ready = canUseRest && phase === 'online'`（连接态，不是历史加载态）。 */
  ready: boolean;
  /** Rows already in the store for the open session. */
  messageCount: number;
  /** `state.history[sessionId] !== undefined` — the snapshot landed. */
  historyKnown: boolean;
}): EmptyTranscript {
  if (input.messageCount > 0) return null;
  if (!input.ready) return 'wait-ready';
  return input.historyKnown ? 'empty' : 'skeleton';
}
