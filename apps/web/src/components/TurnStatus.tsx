/**
 * The session header's turn-status mark (2026-12-07 第四版).
 *
 * 用户原话：「不需要单步的进行状态、要有回合进行中的状态、模型对话流进行中的
 * 状态，明确的状态标识动效且醒目」。
 *
 * 位置沿用原来的回合状态区（`.chat-sub`），**不**回到项目 / agent / 模型那一行。
 * 只有两态带动效（`streaming` 呼吸双点 / `running` 旋转环），idle/error 仍是
 * 原来的静态 `dot-${status}`。判据与文案在 `lib/turnStatus.ts`，这里只负责把
 * 它画出来；`prefers-reduced-motion` 由 `index.css` 关动效、保留颜色。
 */

import clsx from 'clsx';
import { memo } from 'react';

import { hasStreamingTailMessage, runningTailMessageIds } from '../lib/runningSignals';
import { turnStatusView } from '../lib/turnStatus';
import type { SessionStatus } from '../lib/types';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

const EMPTY_IDS: string[] = [];

/**
 * A token stream in the **current turn tail** means the model is talking.
 *
 * 2026-12-24: only the tail is scanned (latest non-steer user message onward,
 * bounded by `RUNNING_TAIL_MESSAGES`). A stale `streaming` flag left in old
 * history must not keep the running indicator (and its infinite animation)
 * alive forever, and a 1k-message session must not be walked on every store
 * write.
 */
export function sessionHasStreamingMessage(
  sessionId: string,
  state: ReturnType<typeof useStore.getState>,
) {
  return hasStreamingTailMessage(sessionId, state);
}

/**
 * A tool that has not settled means the turn is still working.
 *
 * 用户反馈（2026-12-10）：「工具调用运行中状态时候，会话显示空闲」。回合级的
 * `session.status` 依赖 `turn.started`，一条事件丢掉就会停在 idle；而工具卡片
 * 自己的状态来自它的事件，仍然准确。所以工具在 `running` / `pending`（等待审批）
 * 时把头部也按运行态画，不靠会话行碰运气。
 *
 * 2026-12-24: scoped to the current turn tail (see `lib/runningSignals.ts`).
 * T1382 still holds — a genuinely active tool at the tail lights the badge —
 * but an old interrupted turn's leftover `running` flag is ignored.
 */
export function sessionHasActiveTool(
  sessionId: string,
  state: ReturnType<typeof useStore.getState>,
) {
  const ids = runningTailMessageIds(sessionId, state);
  for (const messageId of ids) {
    for (const partId of state.parts[messageId] ?? EMPTY_IDS) {
      const part = state.partById[partId];
      if (part?.type !== 'tool') continue;
      const status = part.state?.status;
      if (status === 'running' || status === 'pending') return true;
    }
  }
  return false;
}

export const TurnStatus = memo(function TurnStatus({
  sessionId,
  status,
  running,
}: {
  sessionId: string;
  status: SessionStatus;
  /**
   * 回合级运行态，**必填**：由调用方 `turnIsRunning({ pendingTurn, sending,
   * status })` 合成。不给默认值——漏传就是编译错误，避免又回到「只认
   * `session.status`、pending 窗口显示空闲」的老 bug。
   */
  running: boolean;
}) {
  // Copy: resubscribe so a language flip re-renders the label.
  useLang();
  const streamingMessage = useStore((state) => sessionHasStreamingMessage(sessionId, state));
  const activeTool = useStore((state) => sessionHasActiveTool(sessionId, state));
  const view = turnStatusView({
    sessionStatus: status,
    streamingMessage,
    running: running || activeTool,
  });

  return (
    <span
      // Remount on state change so the 150ms fade restarts instead of the label
      // snapping from 模型输出中 to 回合进行中 (only one state is ever rendered).
      key={view.state}
      className="turn-status"
      data-turn-status={view.state}
      data-indicator={view.indicator}
      data-animated={view.animated ? '1' : '0'}
    >
      {view.indicator === 'dots' && (
        <span className="turn-status-dots" aria-hidden="true">
          <i />
          <i />
        </span>
      )}
      {view.indicator === 'ring' && <span className="turn-status-ring" aria-hidden="true" />}
      {view.indicator === 'dot' && (
        <span className={clsx('dot', `dot-${status}`)} aria-hidden="true" />
      )}
      <span className="turn-status-text">{view.text}</span>
    </span>
  );
});
