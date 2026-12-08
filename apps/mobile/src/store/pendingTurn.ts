/**
 * 回合态（turn-level）运行判定 —— 与 Web 同口径，纯模块（无 React / RN / store）。
 *
 * 2026-12-08 用户报告（原话）：
 *
 *   「停止按钮在输入文案触发后就消失了 —— 这个不应该是一次对话的状态管理按钮吗？」
 *
 * 根因：`running` 只读会话的 `status`（或屏幕上的 `sending`），而 `sendPrompt`
 * 一返回就把 `sending` 置 false，`turn.started` 还要晚到几百毫秒（agent 会话
 * 更久）。这段空窗里停止按钮会消失。运行态因此改成**回合态**：
 *
 *   pendingTurn（已提交、回合还没宣布开始） || sending || status==='running'
 */

/** 提交成功后等 `turn.started` 的兜底时长：agent 永不回包时按钮也不能卡死。 */
export const PENDING_TURN_TIMEOUT_MS = 10_000;

/** `POST …/prompt` 的结果种类（`api/prompt-queue.ts` 的 `PromptOutcome.kind`）。 */
export type SendOutcomeKind = 'sent' | 'queued' | 'steer' | 'break' | 'busy' | 'full' | 'failed';

/**
 * 这次投递是否**预期开启一个新回合** —— 只有这种提交才置 `pendingTurn`。
 *
 *  - `sent`   普通 200：回合现在开始 → 置；
 *  - `queued` 202 FIFO：回合没开始，排队不该出现停止按钮 → 不置；
 *  - `steer`  §36 忙时插话：插进**正在跑**的回合 → 不置；
 *  - `break`  §6.5 接管：消息等旧回合退出 → 不置；
 *  - `busy` / `full` / `failed`：没有回合 → 不置。
 */
export function opensTurn(kind: SendOutcomeKind): boolean {
  return kind === 'sent';
}

/** 运行态的合成：三个来源任一为真即为「回合进行中」。 */
export interface TurnRunningInput {
  /** 已提交、`turn.started` 还没到（`state.pendingTurn[session]`）。 */
  pendingTurn?: boolean | undefined;
  /** 发送请求还在飞（ChatScreen 的本地 `sending`）。 */
  sending?: boolean | undefined;
  /** 服务宣布的会话状态。 */
  status?: string | null | undefined;
}

export function turnIsRunning(input: TurnRunningInput): boolean {
  return input.pendingTurn === true || input.sending === true || input.status === 'running';
}
