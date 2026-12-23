/**
 * 回合态（turn-level）运行判定 —— 纯模块，无 React / store / 网络依赖。
 *
 * 2026-12-08 用户报告（原话）：
 *
 *   「停止按钮在输入文案触发后就消失了 —— 这个不应该是一次对话的状态管理按钮吗？」
 *
 * 根因：`running` 一直是从**请求态**合成的（`sending || status === 'running'`）。
 * `sending` 在 `POST …/prompt` 一返回就置 false，而真正的回合要等服务的
 * `turn.started`（普通会话约 0.2 s，agent 会话要等 ACP 的 `turn.started`，更久）。
 * 提交 → 回合开始 这段空窗里，停止按钮消失、消息也还没在跑 —— 用户看到按钮
 * 「闪没了」。
 *
 * 所以运行态必须按**回合**而不是按**请求**判定：
 *
 *   pendingTurn（已提交、回合还没宣布开始） || sending（请求在飞） || status==='running'
 *
 * 三个来源合起来覆盖「点下发送 → 回合结束」的全过程，且每个来源都在**下一个
 * 来源接手之后**才退出，因此不会闪。
 */

/** 提交成功后等 `turn.started` 的兜底时长：agent 永不回包时按钮也不能卡死。 */
export const PENDING_TURN_TIMEOUT_MS = 10_000;

/**
 * 这次提交是否**预期开启一个新回合** —— 只有这种提交才置 `pendingTurn`。
 *
 * 2026-12-08 的口径：
 *  - 普通发送（`200`，含 §36 idle-race 降级成 `delivered:"turn"`）→ 开回合；
 *  - 空闲时发 `delivery:"steer"`（服务答 `delivered:"turn"`）→ 开回合；
 *  - `202` 排队（FIFO）→ 回合没开始，**不**置（排队不该出现停止按钮）；
 *  - 显式 `delivery:"queue"` / 忙时 `steer`（`delivered:"steer"`）→ 插话/排队，
 *    **不**置；
 *  - `break`（§6.5 接管）→ 旧回合语义还在收尾，**不**置。
 */
export interface TurnOpeningFacts {
  /** `202` 排队回执 / 显式 `delivery:"queue"`：进了 FIFO，没有回合开始。 */
  queued?: boolean;
  /** `break`（§6.5）：消息等旧回合退出，本轮不在这里开新回合。 */
  broke?: boolean;
  /** §36 `delivered:"steer"`：被插进**正在跑**的回合，不开启新回合。 */
  steered?: boolean;
}

export function opensTurn(facts: TurnOpeningFacts): boolean {
  return !facts.queued && !facts.broke && !facts.steered;
}

/** 运行态的三个来源（顺序无关，语义是「从提交到回合结束都为真」）。 */
export interface TurnRunningInput {
  /** 已提交、`turn.started` 还没到（store 的 `pendingTurn[session]`）。 */
  pendingTurn?: boolean | undefined;
  /** `POST …/prompt` 还在飞（store 的 `sending[session]`）。 */
  sending?: boolean | undefined;
  /** 服务宣布的会话状态。 */
  status?: string | null | undefined;
}

export function turnIsRunning(input: TurnRunningInput): boolean {
  return input.pendingTurn === true || input.sending === true || input.status === 'running';
}

/**
 * T1381 — a snapshot read *before* the events we already applied must not knock
 * a live turn back to idle.
 *
 * The snapshot is still the server's truth whenever it is at least as new as
 * our cursor (`snapshotSeq >= appliedSeq`), and it always wins on `running`
 * (the local row may have missed `turn.started`). The one case that is not a
 * correction is a **stale** snapshot (`snapshotSeq < appliedSeq`) whose row
 * still says `idle` while a later live event already put this session into
 * `running` — e.g. the reconnect / foreground read raced the turn, or opencode
 * had only just started. Keep the local `running`; the next `turn.finished` /
 * `session.updated{idle}` still clears it normally.
 */
export function preserveRunningOnStaleSnapshot<T extends { status?: string | null }>(
  row: T,
  local: { status?: string | null } | undefined,
  snapshotSeq: number | undefined,
  appliedSeq: number,
): T {
  if (row.status !== 'idle' || local?.status !== 'running') return row;
  if (typeof snapshotSeq !== 'number' || !Number.isFinite(snapshotSeq)) return row;
  if (snapshotSeq >= appliedSeq) return row;
  return { ...row, status: 'running' };
}
