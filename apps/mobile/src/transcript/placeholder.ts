/**
 * 手机端对话页「列表为空」到底该画什么（2026-12-11 四态 → 2026-12-12 六态）。
 *
 *   node apps/mobile/scripts/chat-enter-first-frame.test.mjs
 *
 * 用户要求：「各端点击进入对话页进入后把加载逻辑去掉」——点会话进对话页不能再
 * 先闪一屏「空白 → 内容」。T698 / ADR v2 §7.1 把这里扩成六态，判据只看五个输入：
 *
 *   - `messageCount > 0` → `null`（不空）：store 里已有这一页的消息（这次进来
 *     之前读过 / 刚刚流式追加过），列表直接渲染，第一帧就是内容；
 *   - 没连接（`ready === false`）→ `'wait-ready'`：保留原来的「未连接」语义
 *     （`mobile.chat.waitReady`）。它是**连接态**，不是历史加载态；
 *   - 已连接且这一页读完了（`historyKnown === true`）→ `'empty'`：真的没有
 *     消息，保留 `empty.messages` 的原有语义；
 *   - 已连接、没读到、这次读**失败**了（`failed`）→ `'failed'`：有明确错因，
 *     不再假装还在等（ADR §7.1 第 4 序）；
 *   - 已连接、没读到、等到 `T_stall = 4000ms` 仍未落地（`stalled`）→ `'stalled'`；
 *   - 其余（在线、正在读）→ `'skeleton'`：画贴合消息布局的骨架块，绝不先说
 *     「还没有消息」。
 *
 * 与 web 的差异（ADR P2-F 已裁定，保留）：web 的 `.chat-scroll` 是「是否连接」
 * 与「是否读完」两个独立布尔，顺序是 `empty > offline`；手机的 `ready` 是**连接
 * 门**（`canUseRest && phase === 'online'`），离线时我们不知道缓存是否完整，
 * 先给 `wait-ready`（「还没连上」）比断言「这条会话没有消息」更诚实，所以手机
 * 保留 `!ready > empty`。这不是漏改：两端的 `ready` 语义本来就不同。
 *
 * 纯函数、无 import：node 的类型擦除可以直接 import 它，测试断言的正是分支。
 */
export type EmptyTranscript = 'wait-ready' | 'failed' | 'stalled' | 'skeleton' | 'empty' | null;

export function emptyTranscriptKind(input: {
  /** `ready = canUseRest && phase === 'online'`（连接态，不是历史加载态）。 */
  ready: boolean;
  /** Rows already in the store for the open session. */
  messageCount: number;
  /** `state.history[sessionId] !== undefined` — the snapshot landed. */
  historyKnown: boolean;
  /** 这一页的补读失败了（store 的首帧错误字段，与 web 同名）。 */
  failed?: boolean;
  /** store 持有的 4s 首帧计时器已到点，且仍未落地。 */
  stalled?: boolean;
}): EmptyTranscript {
  if (input.messageCount > 0) return null;
  if (!input.ready) return 'wait-ready';
  if (input.historyKnown) return 'empty';
  if (input.failed) return 'failed';
  if (input.stalled) return 'stalled';
  return 'skeleton';
}
