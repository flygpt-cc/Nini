/**
 * Two coarse turn states (2026-12-07 第四版) — pure, no React, no store.
 *
 * 用户原话（2026-12-07）：
 *   「不需要单步的进行状态、要有回合进行中的状态、模型对话流进行中的状态，
 *     明确的状态标识动效且醒目」
 *
 * 所以「运行中」只切成两态，互斥，取代原来的一堆细分文案（第 N 步 / 工具中 /
 * 等子代理…）：
 *
 *   | state       | 判据                                              | 文案       | 指示器 |
 *   | ----------- | ------------------------------------------------- | ---------- | ------ |
 *   | `streaming` | 本会话还有消息 `status === 'streaming'`（模型在吐 token） | 模型输出中 | 双点   |
 *   | `running`   | `session.status === 'running'` 但没有 streaming 消息（工具 / 等子代理） | 回合进行中 | 旋转环 |
 *   | `idle`      | 其余（idle / error）                               | 沿用 `status.session.*` | 静态点 |
 *
 * `turnPhase` 里的细分（`thinking` / `tools` / `generating`）**只**折叠成这两态，
 * 不再各自出文案。
 */

import { t } from './i18n';

/** The only two "busy" states, plus the quiet fallback. Mutually exclusive. */
export type TurnRunState = 'streaming' | 'running' | 'idle';

/** What the indicator slot renders. `dot` reuses the old `dot-${status}` mark. */
export type TurnIndicator = 'dots' | 'ring' | 'dot';

export interface TurnRunInput {
  /** `Session.status` from the wire (`idle` / `running` / `error`). */
  sessionStatus: string;
  /** Any message of *this* session still has `status === 'streaming'`. */
  streamingMessage: boolean;
}

/** The single judgement: streaming wins over plain running, everything else idle. */
export function resolveTurnState(input: TurnRunInput): TurnRunState {
  if (input.streamingMessage) return 'streaming';
  if (input.sessionStatus === 'running') return 'running';
  return 'idle';
}

export interface TurnStatusView {
  state: TurnRunState;
  /** Already localised. */
  text: string;
  indicator: TurnIndicator;
  /** `true` only for the two busy states (the CSS keys motion off this). */
  animated: boolean;
}

/**
 * Coarse state → what the header renders. One `indicator` per state, so the two
 * busy states can never be painted at the same time.
 */
export function turnStatusView(input: TurnRunInput): TurnStatusView {
  const state = resolveTurnState(input);
  if (state === 'streaming') {
    return { state, text: t('chat.status.streaming'), indicator: 'dots', animated: true };
  }
  if (state === 'running') {
    return { state, text: t('chat.status.running'), indicator: 'ring', animated: true };
  }
  return {
    state,
    text: t(`status.session.${input.sessionStatus}`),
    indicator: 'dot',
    animated: false,
  };
}
