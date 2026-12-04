/**
 * Turn checkpoints (contract §34) — the *light* trace of an automatic
 * continuation, kept per session so the transcript can render
 * `↳ 已自动继续 ×2` under the message it happened in.
 *
 * The service never opens a new user message when it continues a turn: it
 * broadcasts `turn.checkpoint` on the same `turn_id` and keeps streaming into
 * the same assistant message. The phone therefore owns exactly two facts:
 *
 *  - the last :data:`CHECKPOINT_LIMIT` checkpoints of a session (for the
 *    marker, and for the tap-to-expand detail later);
 *  - whether the *last* turn ended with `reason:"checkpoint_exhausted"`, which
 *    is the only state that adds the "继续" bar above the composer.
 *
 * An older service sends neither: `checkpointCountFor` is `0`, no marker is
 * rendered and the bar never appears — the client silently falls back to the
 * v1 behaviour (contract §34 rule 5).
 *
 * Dependency-free apart from `t()` so `scripts/checkpoint.test.mjs` can import
 * it with node's type stripping.
 */

import { t } from '../i18n';

/** How many checkpoints one session keeps in memory (newest last). */
export const CHECKPOINT_LIMIT = 20;

/** The `turn.finished.reason` that means "stopped at the continuation cap". */
export const EXHAUSTED_REASON = 'checkpoint_exhausted';

/** One `turn.checkpoint` payload, narrowed to the fields the UI uses. */
export interface CheckpointRecord {
  message_id: string;
  /** 1-based continuation counter inside this turn. */
  attempt: number;
  /** Model round-trips executed when the checkpoint fired. */
  step?: number;
  /** The cap the service compares `attempt` against. */
  max_auto_continues?: number;
  /** Whole-turn totals, present when the service reports them. */
  tokens_used?: number;
  elapsed_ms?: number;
}

/**
 * Contract §34 (`0.3.1`): which hard budget ended the turn, if any.
 *
 * `null` means the step interval / continuation cap stopped it — the copy then
 * must not claim a token or time budget was spent.
 */
export type BudgetHit = 'tokens' | 'seconds';

/** A turn that ended at the continuation cap. */
export interface CheckpointExhausted {
  message_id: string;
  /** `turn.finished.checkpoints`: how many auto-continues ran (= `attempt`). */
  checkpoints: number;
  /** Model round-trips executed in the whole turn (`steps`, then `iterations`). */
  steps: number;
  /** Which budget fired; `null` when the step interval was the ceiling. */
  budget_hit: BudgetHit | null;
  /** Tokens charged to the turn budget (0 when the service did not report it). */
  tokens_used: number;
  /** The budget that fired — tokens for `"tokens"`, seconds for `"seconds"`. */
  budget: number | null;
}

function int(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `402113` → `402,113` (the service prints tokens with thousands separators). */
export function groupThousands(value: number): string {
  return String(Math.max(0, Math.floor(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `1800` → `30`; mirrors `nini_core.checkpoint_notice` (round, minimum 1). */
export function budgetMinutes(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.max(1, Math.round(seconds / 60));
}

/**
 * Narrow one `turn.checkpoint` payload. Anything without a message id and an
 * attempt ≥ 1 is noise (forward-compatible: unknown extra fields are ignored).
 */
export function parseCheckpoint(data: unknown): CheckpointRecord | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  const messageId = typeof raw.message_id === 'string' ? raw.message_id : '';
  const attempt = int(raw.attempt);
  if (!messageId || attempt === undefined || attempt < 1) return null;
  const record: CheckpointRecord = { message_id: messageId, attempt };
  const step = int(raw.step);
  if (step !== undefined) record.step = step;
  const max = int(raw.max_auto_continues);
  if (max !== undefined) record.max_auto_continues = max;
  const tokens = int(raw.tokens_used);
  if (tokens !== undefined) record.tokens_used = tokens;
  const elapsed = int(raw.elapsed_ms);
  if (elapsed !== undefined) record.elapsed_ms = elapsed;
  return record;
}

/**
 * Append (or replace) one checkpoint, keeping only the newest
 * :data:`CHECKPOINT_LIMIT`. Keyed by `(message_id, attempt)` so a `since=`
 * replay after a reconnect cannot double-count a continuation.
 */
export function appendCheckpoint(
  list: CheckpointRecord[],
  record: CheckpointRecord,
): CheckpointRecord[] {
  const index = list.findIndex(
    (item) => item.message_id === record.message_id && item.attempt === record.attempt,
  );
  const next =
    index < 0 ? [...list, record] : list.map((item, at) => (at === index ? record : item));
  return next.length > CHECKPOINT_LIMIT ? next.slice(next.length - CHECKPOINT_LIMIT) : next;
}

/** How many times this message was auto-continued (`0` → nothing to render). */
export function checkpointCountFor(list: CheckpointRecord[], messageId: string): number {
  let count = 0;
  for (const item of list) {
    if (item.message_id === messageId && item.attempt > count) count = item.attempt;
  }
  return count;
}

/** `↳ 已自动继续 ×2` — muted, 11–12 pt, indented under the message. */
export function checkpointMarkerText(count: number): string {
  return t('mobile.checkpoint.marker', { count: Math.max(1, Math.floor(count)) });
}

/**
 * `已连续自动继续 3 次后暂停` — the bar title above the composer.
 *
 * Contract §34 (`0.3.1`): the sentence must name the limit that *actually*
 * fired. `attempt == 0` (a token/time budget ended the turn before any
 * auto-continue) must never read 「已自动继续 0 次」 — the progress clause then
 * states the step count instead.
 */
export function checkpointExhaustedText(exhausted: CheckpointExhausted | null): string {
  if (!exhausted) return '';
  const attempt = Math.max(0, Math.floor(exhausted.checkpoints || 0));
  const steps = Math.max(0, Math.floor(exhausted.steps || 0));
  const progress =
    attempt > 0
      ? steps > 0
        ? t('mobile.checkpoint.progress.auto', { attempt, steps })
        : t('mobile.checkpoint.progress.autoNoSteps', { attempt })
      : steps > 0
        ? t('mobile.checkpoint.progress.plain', { steps })
        : '';
  const budget = exhausted.budget ?? 0;
  if (exhausted.budget_hit === 'tokens') {
    return t('mobile.checkpoint.limitTokens', {
      progress,
      used: groupThousands(exhausted.tokens_used || 0),
      budget: groupThousands(budget),
    });
  }
  if (exhausted.budget_hit === 'seconds') {
    return t('mobile.checkpoint.limitSeconds', {
      progress,
      minutes: budgetMinutes(budget),
    });
  }
  // No budget claim: the step interval / continuation cap was the ceiling.
  return progress
    ? t('mobile.checkpoint.limit', { progress })
    : t('mobile.checkpoint.limitBare');
}

/** `继续` — the prompt the button sends (never sent automatically). */
export function checkpointContinuePrompt(): string {
  return t('mobile.checkpoint.continue');
}

/**
 * Narrow `turn.finished`. Returns the exhausted state only for
 * `reason:"checkpoint_exhausted"`; every other reason returns `null`, which
 * also *clears* a stale bar.
 *
 * Contract §34 (`0.3.1`) fields are optional on purpose: a service older than
 * `0.3.1` sends neither `budget_hit` nor `budget`, so the client degrades to the
 * 「达到上限」 wording instead of guessing a budget.
 */
export function parseExhausted(data: unknown): CheckpointExhausted | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as Record<string, unknown>;
  if (raw.reason !== EXHAUSTED_REASON) return null;
  const budgetHit = raw.budget_hit === 'tokens' || raw.budget_hit === 'seconds' ? raw.budget_hit : null;
  return {
    message_id: typeof raw.message_id === 'string' ? raw.message_id : '',
    // `attempt` is the new field name; `checkpoints` is what 0.2/0.3.0 sent.
    checkpoints: Math.max(0, int(raw.checkpoints) ?? int(raw.attempt) ?? 0),
    steps: Math.max(0, int(raw.steps) ?? int(raw.iterations) ?? 0),
    budget_hit: budgetHit,
    tokens_used: Math.max(0, int(raw.tokens_used) ?? 0),
    budget: num(raw.budget) ?? null,
  };
}
