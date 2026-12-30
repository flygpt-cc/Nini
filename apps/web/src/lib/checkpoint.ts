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
  /** How many auto-continues the turn already used (`attempt` on the wire). */
  checkpoints: number;
  /** Model round-trips of the whole turn (`steps`, then `iterations`). */
  steps: number;
  /**
   * Which hard budget ended the turn (contract §34, `0.3.1`).
   * `null` = the step interval / continuation cap was the ceiling. Absent on an
   * older service, which is why the copy degrades to 「达到上限」.
   */
  budgetHit: 'tokens' | 'seconds' | null;
  /** Tokens charged to the turn budget, `0` when the service did not report it. */
  tokensUsed: number;
  /** The budget that fired: tokens for `"tokens"`, seconds for `"seconds"`. */
  budget: number | null;
  at: number;
}

/**
 * `message.data.error` codes that mean "paused at the §34 checkpoint ceiling",
 * not "the turn failed". The engine writes the prose notice on the message and
 * the console already offers the 「继续」 banner; rendering these as a red
 * `失败 · <code>` row made users read a checkpoint pause as a crash.
 */
export const CHECKPOINT_PAUSE_CODES: readonly string[] = ['checkpoint_exhausted', 'max_iterations'];

/** True when `code` is a §34 checkpoint pause (never a failure). */
export function isCheckpointPauseCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && CHECKPOINT_PAUSE_CODES.includes(code.trim());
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

/**
 * Tooltip on the marker row: which auto-continue this was.
 *
 * 2026-12-07: the step number is gone from the copy (the step counter is data,
 * not a user-visible "第 N 步"). Only the attempt survives.
 */
export function markerTitle(entry: CheckpointEntry): string {
  return t('turn.checkpoint.detail', { attempt: Math.max(1, entry.attempt) });
}

/**
 * The paused-at-the-ceiling banner copy (contract §34, `0.3.1`).
 *
 * It names *which* budget ended the turn — the old 「已连续自动继续 0 次后暂停」
 * blamed the continuation cap even when tokens or wall-clock stopped it, and
 * read absurdly when no continuation had run. `attempt == 0` therefore states
 * the step count instead of "已自动继续 0 次"; a service older than `0.3.1`
 * (no `budget_hit`) degrades to the plain 「达到上限」 sentence.
 */
export function pauseText(pause: CheckpointPause): string {
  const attempt = Math.max(0, Math.trunc(pause.checkpoints || 0));
  const steps = Math.max(0, Math.trunc(pause.steps || 0));
  const progress =
    attempt > 0
      ? steps > 0
        ? t('turn.checkpoint.progress.auto', { attempt, steps })
        : t('turn.checkpoint.progress.autoNoSteps', { attempt })
      : steps > 0
        ? t('turn.checkpoint.progress.plain', { steps })
        : '';
  const budget = pause.budget ?? 0;
  if (pause.budgetHit === 'tokens') {
    return t('turn.checkpoint.exhaustedTokens', {
      progress,
      used: groupThousands(pause.tokensUsed || 0),
      budget: groupThousands(budget),
    });
  }
  if (pause.budgetHit === 'seconds') {
    return t('turn.checkpoint.exhaustedSeconds', {
      progress,
      minutes: budgetMinutes(budget),
    });
  }
  return progress
    ? t('turn.checkpoint.exhausted', { progress })
    : t('turn.checkpoint.exhaustedBare');
}

/** `402113` → `402,113` (same rendering as the service's own notice). */
export function groupThousands(value: number): string {
  return String(Math.max(0, Math.floor(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `1800` → `30`; mirrors `nini_core.checkpoint_notice` (round, minimum 1). */
export function budgetMinutes(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.max(1, Math.round(seconds / 60));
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
