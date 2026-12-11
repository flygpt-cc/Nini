/**
 * What the transcript area paints when a conversation is opened.
 *
 *   node-side: `apps/web/scripts/chat-enter-first-frame.test.mjs`
 *
 * 用户要求（2026-12-11）：「各端点击进入对话页进入后把加载逻辑去掉」——点会话
 * 进对话页不能再先给一整屏「加载中」空态。六态是**互斥**的，判据只看五个输入
 * （2026-12-12 T696 §7.1 扩为 6 态，给全序优先级）：
 *
 *   1. `messageCount > 0`          → `content`：store 里已有这一页的消息（本地
 *      命中 / 缓存命中 / 流式追加过），首帧直接渲染，不空一帧、不发请求；
 *   2. `messageCount === 0 && historyReady` → `empty`：这一页确实读完了，它就是
 *      没有消息（保留 `empty.messages` 的原有语义）；
 *   3. `offline`                    → `offline`（T656）：连接断了且本地没有这段
 *      会话 —— 骨架会一直转下去，换成一句明确的「离线」；
 *   4. `failed`                     → `failed`：本次读有明确错因（`historyError`
 *      有值），不再假装在等；
 *   5. `stalled`                    → `stalled`：等太久（store 首帧计时器到点），
 *      只留一行文案 + 重试；
 *   6. 其余                         → `skeleton`：唯一允许画骨架的位置（本地确实
 *      没有正文，正在走网络）。
 *
 * **全序**：`content > empty > offline > failed > stalled > skeleton`，第一条命中
 * 即返回。离线优先于失败/超时（连接断了，说得清）；失败优先于超时（有明确错因）。
 *
 * 纯函数、无依赖：node 的类型擦除可以直接 import 它，测试断言的正是渲染分支。
 */
export type TranscriptPlaceholder =
  | 'content'
  | 'empty'
  | 'offline'
  | 'failed'
  | 'stalled'
  | 'skeleton';

export function transcriptPlaceholder(input: {
  /** Number of message ids already in the store for the open session. */
  messageCount: number;
  /** `state.historyLoaded[sessionId]` — the first page has been read. */
  historyReady: boolean;
  /** T656: the connection is down (`status === 'error'`). Default `false`. */
  offline?: boolean;
  /** T696: this read failed (`historyError[sessionId]` has a value). */
  failed?: boolean;
  /** T696: the store's first-frame deadline fired and nothing landed yet. */
  stalled?: boolean;
}): TranscriptPlaceholder {
  if (input.messageCount > 0) return 'content';
  if (input.historyReady) return 'empty';
  if (input.offline) return 'offline';
  if (input.failed) return 'failed';
  if (input.stalled) return 'stalled';
  return 'skeleton';
}
