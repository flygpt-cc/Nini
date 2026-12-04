/**
 * Contract §34 — turn checkpoints and auto-continue (transcript only).
 *
 * A checkpoint is **not** a turn boundary: the engine keeps the same turn, emits
 * `turn.checkpoint`, and continues on its own. The console therefore never adds
 * a message, never re-sends context and never makes a request for one — it only
 * records where it happened so the transcript can leave a quiet `↳` line after
 * that message.
 *
 * When the auto-continue budget is spent the turn ends with
 * `turn.finished{reason:"checkpoint_exhausted"}`; the console offers a 继续
 * action, but never sends it by itself.
 *
 * Everything here is pure (no store, no React) so the node tests can pin the
 * marker placement and the copy without a browser. `i18n.ts` has no DOM
 * dependency either, which keeps this file importable by `node --test`.
 */

import { t } from './i18n';

/**
 * One `turn.checkpoint`, normalised for the transcript.
 *
 * `at` is the event timestamp in epoch ms (the envelope `ts`), not a wall clock
 * read at render time — a replayed frame must land on the same row it did live.
 */
export interface CheckpointEntry {
  /** The turn this checkpoint belongs to (the user message id, when known). */
  turnId?: string;
  /** 1-based auto-continue counter for this turn. */
  attempt: number;
  /** Model round-trips already spent in the turn (the checkpoint's `step`). */
  step: number;
  /** The assistant message the marker is drawn after. */
  messageId: string;
  /** Envelope `ts` in epoch ms. */
  at: number;
  /** `false` means the engine stopped (did not continue) at this checkpoint. */
  auto: boolean;
  /** `max_auto_continues` (upper bound the engine declared). */
  maxAutoContinues?: number;
  /** Whole-turn token usage, when the engine reports it. */
  tokensUsed?: number;
  /** Whole-turn elapsed time, when the engine reports it. */
  elapsedMs?: number;
}

/**
 * A turn that paused at the checkpoint ceiling:
 * `turn.finished{reason:"checkpoint_exhausted", checkpoints:N}`.
 */
export interface CheckpointPause {
  /** Always true — the record only exists for an exhausted turn. */
  exhausted: true;
  turnId?: string;
  /** How many auto-continues the turn already used. */
  checkpoints: number;
  at: number;
}

/** One message's marker: `n` is the cumulative auto-continue count to show. */
export interface CheckpointMarker {
  /** Copy number: the highest `attempt` seen after this message. */
  n: number;
  /** How many checkpoint frames landed after this message. */
  count: number;
  latest: CheckpointEntry;
}

/**
 * Kept per session. A runaway turn can emit dozens of checkpoints; only the last
 * 20 are worth remembering (they are a UI trace, not data).
 */
export const MAX_CHECKPOINTS_PER_SESSION = 20;

/**
 * Append one checkpoint, keeping the most recent {@link MAX_CHECKPOINTS_PER_SESSION}.
 * Returns a new array (the reducer never mutates).
 */
export function appendCheckpoint(
  list: readonly CheckpointEntry[] | undefined,
  entry: CheckpointEntry,
): CheckpointEntry[] {
  const next = [...(list ?? []), entry];
  return next.length > MAX_CHECKPOINTS_PER_SESSION
    ? next.slice(-MAX_CHECKPOINTS_PER_SESSION)
    : next;
}

/**
 * Group checkpoints by the message they follow.
 *
 * The marker is drawn *after a message row*, so the lookup key is the
 * `message_id` of the checkpoint. Several checkpoints can land on the same
 * message (a fast engine can checkpoint twice inside one long assistant
 * message): they collapse into one line showing the highest attempt — that is
 * the cumulative "×N" the user reads.
 */
export function checkpointMarkers(
  entries: readonly CheckpointEntry[] | undefined,
): Map<string, CheckpointMarker> {
  const marks = new Map<string, CheckpointMarker>();
  for (const entry of entries ?? []) {
    const id = entry.messageId;
    if (!id) continue;
    const existing = marks.get(id);
    if (!existing) {
      marks.set(id, { n: Math.max(1, entry.attempt), count: 1, latest: entry });
      continue;
    }
    marks.set(id, {
      n: Math.max(existing.n, entry.attempt),
      count: existing.count + 1,
      latest: entry,
    });
  }
  return marks;
}

/** `↳ 已自动继续 ×2` — the row copy (the arrow is drawn separately, dimmer). */
export function markerText(n: number): string {
  return t('turn.checkpoint.auto', { n: Math.max(1, Math.trunc(n)) });
}

/** Tooltip on the marker row: which attempt, which step. */
export function markerTitle(entry: CheckpointEntry): string {
  return t('turn.checkpoint.detail', {
    attempt: Math.max(1, entry.attempt),
    step: Math.max(0, entry.step),
  });
}

/**
 * The paused-at-the-ceiling banner copy: `已连续自动继续 3 次后暂停`.
 *
 * `n` comes from `turn.finished.checkpoints` (falling back to what we recorded),
 * so the sentence always matches the number the engine reported.
 */
export function pauseText(n: number): string {
  return t('turn.checkpoint.exhausted', { n: Math.max(0, Math.trunc(n)) });
}

/** The banner's action label (`继续` / `Continue`). */
export function continueLabel(): string {
  return t('turn.checkpoint.continue');
}

/**
 * The prompt the 「继续」 action sends.
 *
 * It is a normal user prompt reusing the same session context (contract §34.5) —
 * `continuation:true` is a client-side tag only, it never goes on the wire.
 */
export const CONTINUATION_PROMPT = '继续';

export function continuationSend(): {
  text: string;
  options: { continuation: true };
} {
  return { text: CONTINUATION_PROMPT, options: { continuation: true } };
}
