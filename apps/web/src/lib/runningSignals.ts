/**
 * Tail-scoped running signals for the transcript header / running badge.
 *
 * 2026-12-24: a session that later reopens a long history (1k+ messages) can
 * contain *historical residue* — an old `streaming` message or a tool part
 * left in `running` / `pending` because its turn was interrupted before the
 * settle event arrived. The old selectors walked **all** messages in the
 * session, so one stale flag kept the running badge (`run-dot`) alive forever
 * and made every store write scan the whole history.
 *
 * The rule is now scoped to the **current turn tail**:
 *
 *   - walk from the last message backwards;
 *   - stop after the latest non-steer `user` message (it opens this turn);
 *   - never inspect more than {@link RUNNING_TAIL_MESSAGES} messages.
 *
 * That keeps T1382's deliberate fallback (a tool that is genuinely `running`
 * when `turn.started` was lost still lights the badge) while ignoring flags
 * that belong to older turns. Pure module: no React / store import so node
 * tests can drive it directly.
 */

/** Upper bound on how many trailing messages a running selector inspects. */
export const RUNNING_TAIL_MESSAGES = 12;

/** The smallest state shape the selectors need (structurally compatible with the store). */
export interface RunningSignalState {
  messages: Record<string, readonly string[] | undefined>;
  messageById: Record<
    string,
    | {
        role?: string;
        status?: string;
        data?: { steer_of?: string; steer_state?: string } | null;
      }
    | undefined
  >;
  parts: Record<string, readonly string[] | undefined>;
  partById: Record<
    string,
    | {
        type?: string;
        state?: object | null;
      }
    | undefined
  >;
}

/**
 * Message ids belonging to the current turn tail, newest first.
 *
 * A non-steer user message opens the turn, so the walk stops once it is
 * included; older messages are history and never contribute to "running now".
 */
export function runningTailMessageIds(
  sessionId: string,
  state: RunningSignalState,
  limit: number = RUNNING_TAIL_MESSAGES,
): string[] {
  const ids = state.messages[sessionId];
  if (!ids || ids.length === 0) return [];
  const max = Math.max(1, Math.floor(limit));
  const scoped: string[] = [];
  for (let index = ids.length - 1; index >= 0 && scoped.length < max; index -= 1) {
    const messageId = ids[index]!;
    scoped.push(messageId);
    const row = state.messageById[messageId];
    if (row?.role === 'user' && !row.data?.steer_of && !row.data?.steer_state) break;
  }
  return scoped;
}

/** True when a message in the current tail is still streaming tokens. */
export function hasStreamingTailMessage(
  sessionId: string,
  state: RunningSignalState,
  limit: number = RUNNING_TAIL_MESSAGES,
): boolean {
  for (const messageId of runningTailMessageIds(sessionId, state, limit)) {
    if (state.messageById[messageId]?.status === 'streaming') return true;
  }
  return false;
}

/** True when a tool in the current tail is `running` / `pending` (awaiting approval). */
export function hasActiveTailTool(
  sessionId: string,
  state: RunningSignalState,
  limit: number = RUNNING_TAIL_MESSAGES,
): boolean {
  for (const messageId of runningTailMessageIds(sessionId, state, limit)) {
    for (const partId of state.parts[messageId] ?? []) {
      const part = state.partById[partId];
      if (part?.type !== 'tool') continue;
      const status = (part.state as { status?: string } | null | undefined)?.status;
      if (status === 'running' || status === 'pending') return true;
    }
  }
  return false;
}
