/**
 * The two coarse "live turn" states the header shows (2026-12-07).
 *
 * 用户要求原话：
 *   「不需要单步的进行状态、要有回合进行中的状态、模型对话流进行中的状态，
 *    明确的状态标识动效且醒目」
 *
 * Before this the header printed the raw session status (`运行中`) as static
 * grey text and every reasoning block printed `第 N 步` — a per-step signal
 * where the user asked for exactly two, mutually exclusive turn-level ones:
 *
 *   streaming  至少一条消息 `status === 'streaming'`        → 模型输出中（呼吸双点）
 *   running    session `status === 'running'`，但没有流式消息 → 回合进行中（旋转环）
 *   idle       其它（idle / done / error）                    → 沿用现有状态文案，无动效
 *
 * `streaming` wins: a turn that is painting tokens is "model output", whatever
 * the session row says. `running` is the fallback that still reads as work in
 * progress while the model is between tokens (tools, hand-off, compaction).
 *
 * Pure — no React, no `react-native` import — so the node test suite imports it
 * directly. The marks themselves live in `components/RunningMark.tsx`; this
 * module only owns the rule and the geometry constants so the tests and the two
 * components cannot drift.
 */

/** One visible phase at a time; `idle` means "paint the existing status copy". */
export type TurnPhase = 'streaming' | 'running' | 'idle';

/** The slice of a message this scan reads (a `MessageView` fits). */
export interface TurnMessageLike {
  status?: string | null;
  // The wire `Message` carries an index signature (no declared `status`), so
  // the structural check needs the same hole to accept a `MessageView`.
  [key: string]: unknown;
}

/** Cross-fade length when the phase changes (fade out + fade in = 150 ms). */
export const TURN_STATUS_TRANSITION_MS = 150;

/** Word next to the mark: 12 pt / 600, `indigoText` for contrast. */
export const TURN_STATUS_FONT_SIZE = 12;
export const TURN_STATUS_FONT_WEIGHT = '600' as const;

/** The dot / ring box; both are 8 pt with a 6 pt gap to the word. */
export const TURN_STATUS_MARK_SIZE = 8;
export const TURN_STATUS_MARK_GAP = 6;

/**
 * Second dot of the streaming pair starts one quarter-cycle late: the breath
 * is 1.2 s (`RUNNING_BREATH_MS` 600 × 2), the offset is 300 ms.
 */
export const STREAMING_DOT_OFFSET_MS = 300;

/** The `running` ring turns once per second, linear (no ease at the seam). */
export const RUNNING_RING_SPIN_MS = 1000;

/** i18n keys per active phase; `idle` keeps the existing session-status copy. */
export const TURN_STATUS_LABEL_KEYS = {
  streaming: 'mobile.turn.streaming',
  running: 'mobile.turn.running',
} as const;

export function turnStatusLabelKey(phase: TurnPhase): string | null {
  return phase === 'idle' ? null : TURN_STATUS_LABEL_KEYS[phase];
}

/**
 * The one rule both the header and the tests read. Order is the precedence:
 * a streaming message beats the session row (a live stream is the finer fact);
 * without one, only `status === 'running'` counts as a live turn.
 */
export function turnPhase(
  messages: readonly TurnMessageLike[],
  sessionStatus?: string | null,
): TurnPhase {
  for (const message of messages) {
    if (message.status === 'streaming') return 'streaming';
  }
  return sessionStatus === 'running' ? 'running' : 'idle';
}
