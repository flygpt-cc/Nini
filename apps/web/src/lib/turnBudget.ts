/**
 * Contract §34 — the remaining-budget bar of the current turn.
 *
 * The engine enforces per-turn caps (`turn_budget_tokens` / `turn_budget_seconds`,
 * exposed by `GET /api/info`), and `auto_continue_on_budget` says whether a
 * checkpoint continues the turn by itself or stops for the user. Until now the
 * numbers were invisible: a turn ended at 400k tokens / 30 minutes with no sign
 * of how close it was (RCA 2026-12-24).
 *
 * This module is pure (no store, no React) so the node tests can pin the
 * arithmetic and the copy:
 *
 *   - `budgetFromServer(info)` reads the flat keys first, then `info.turn`;
 *     a stub / pure external adapter has all of them `null` → returns `null`
 *     and the UI hides the bar (capability degradation, never a fake number);
 *   - a step's charge is `max(0, input_tokens - cached_tokens) + output_tokens`
 *     (the same `input_non_cached + output` the engine charges — cached prompt
 *     tokens do not count);
 *   - the current turn is the messages after the turn's opening user message
 *     (`turnKey`); earlier turns are never added in;
 *   - `turn.checkpoint`'s `tokens_used` / `elapsed_ms` are whole-turn totals and
 *     calibrate the sums (the larger of the two wins — a lost frame can only
 *     make the local sum smaller, never larger);
 *   - remaining and ratio are clamped to `[0, budget]` / `[0, 1]`.
 */

import { t } from './i18n';
import type { Usage } from './types';

/** Budget numbers as `/api/info` advertises them (all three may be absent). */
export interface TurnBudget {
  tokens: number | null;
  seconds: number | null;
  autoContinue: boolean | null;
  maxIterations: number | null;
  maxAutoContinues: number | null;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function boolValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Read the budget block from `/api/info` (or a stored `ServerInfo`).
 *
 * Returns `null` when the daemon is an older one / stub / external adapter that
 * does not report the §34 block, so the caller renders nothing.
 */
export function budgetFromServer(info: unknown): TurnBudget | null {
  const raw = record(info);
  const nested = record(raw.turn);
  const tokens = positiveNumber(raw.turn_budget_tokens ?? nested.budget_tokens);
  const seconds = positiveNumber(raw.turn_budget_seconds ?? nested.budget_seconds);
  const autoContinue = boolValue(
    raw.auto_continue_on_budget ?? nested.auto_continue_on_budget,
  );
  const maxIterations = integer(raw.max_iterations ?? nested.steps);
  const maxAutoContinues = integer(raw.max_auto_continues ?? nested.max_auto_continues);
  if (tokens === null && seconds === null && autoContinue === null) return null;
  return { tokens, seconds, autoContinue, maxIterations, maxAutoContinues };
}

/** Tokens charged to the turn budget by one step's usage. */
export function turnTokenCharge(usage: Usage | undefined | null): number {
  if (!usage) return 0;
  const input = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
  const cached = typeof usage.cached_tokens === 'number' ? usage.cached_tokens : 0;
  const output = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
  return Math.max(0, input - cached) + Math.max(0, output);
}

interface TurnMessage {
  id?: string;
  role?: string;
  created_at?: string;
  usage?: Usage;
  data?: { steer_of?: string; usage?: Usage };
}

function usageOf(message: TurnMessage): Usage | undefined {
  return message.usage ?? message.data?.usage;
}

/**
 * Index of the user message that opened the turn (`turnKey`), or the newest
 * non-steer user message when the store only hydrated history. `-1` = none.
 */
export function turnStartIndex(
  messages: readonly TurnMessage[],
  turnKey?: string | null,
): number {
  if (turnKey) {
    const index = messages.findIndex((message) => message.id === turnKey);
    if (index >= 0) return index;
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && !message.data?.steer_of) return index;
  }
  return -1;
}

/** Sum of the current turn's `message.completed` charges (opening message excluded). */
export function currentTurnUsageTokens(
  messages: readonly TurnMessage[],
  turnKey?: string | null,
): number {
  const start = turnStartIndex(messages, turnKey);
  if (start < 0) return 0;
  let total = 0;
  for (let index = start + 1; index < messages.length; index += 1) {
    total += turnTokenCharge(usageOf(messages[index]));
  }
  return total;
}

/** Epoch ms of the turn's opening user message, or `null` when unknown. */
export function turnStartedAtMs(
  messages: readonly TurnMessage[],
  turnKey?: string | null,
): number | null {
  const start = turnStartIndex(messages, turnKey);
  if (start < 0) return null;
  const created = messages[start]?.created_at ?? '';
  const parsed = Date.parse(created);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface Meter {
  used: number;
  budget: number;
  remaining: number;
  /** Clamped used / budget in `[0, 1]`. */
  ratio: number;
}

export interface TurnBudgetSnapshot {
  tokens: Meter | null;
  seconds: { usedMs: number; budgetMs: number; remainingMs: number; ratio: number } | null;
  autoContinue: boolean | null;
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, value));
}

/**
 * Merge the local sum with the engine's checkpoint calibration and compute the
 * remaining budget. `null` when there is nothing to draw.
 */
export function turnBudgetSnapshot(input: {
  budget: TurnBudget | null;
  usageTokens?: number;
  checkpointTokens?: number | null;
  checkpointElapsedMs?: number | null;
  turnStartedMs?: number | null;
  nowMs?: number | null;
}): TurnBudgetSnapshot | null {
  const { budget } = input;
  if (!budget) return null;
  let tokens: Meter | null = null;
  if (budget.tokens !== null) {
    const used = Math.max(
      Math.max(0, input.usageTokens ?? 0),
      Math.max(0, input.checkpointTokens ?? 0),
    );
    tokens = {
      used,
      budget: budget.tokens,
      remaining: Math.max(0, budget.tokens - used),
      ratio: clamp(used / budget.tokens, 0, 1),
    };
  }
  let seconds: TurnBudgetSnapshot['seconds'] = null;
  if (budget.seconds !== null) {
    const budgetMs = budget.seconds * 1000;
    const live =
      typeof input.turnStartedMs === 'number' && typeof input.nowMs === 'number'
        ? Math.max(0, input.nowMs - input.turnStartedMs)
        : 0;
    const usedMs = Math.max(live, Math.max(0, input.checkpointElapsedMs ?? 0));
    seconds = {
      usedMs,
      budgetMs,
      remainingMs: Math.max(0, budgetMs - usedMs),
      ratio: clamp(usedMs / budgetMs, 0, 1),
    };
  }
  if (!tokens && !seconds && budget.autoContinue === null) return null;
  return { tokens, seconds, autoContinue: budget.autoContinue };
}

/** `402113` → `402k`; `1_200_000` → `1.2M` (compact, never a fake precision). */
export function compactTokens(value: number): string {
  const n = Math.max(0, Math.round(value));
  if (n >= 1_000_000) {
    const millions = n / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
  }
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/** Remaining-token label (`剩余 312k / 400k tokens`). */
export function tokensLabel(meter: Meter | null): string {
  if (!meter) return '';
  return t('turn.budget.tokens', {
    remaining: compactTokens(meter.remaining),
    budget: compactTokens(meter.budget),
  });
}

function durationLabel(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds >= 60) {
    const minutes = Math.max(1, Math.round(seconds / 60));
    return t('turn.budget.minutes', { minutes });
  }
  return t('turn.budget.seconds', { seconds });
}

/** Remaining-time label (`剩余 18 / 30 分钟`). */
export function secondsLabel(meter: TurnBudgetSnapshot['seconds']): string {
  if (!meter) return '';
  return t('turn.budget.time', {
    remaining: durationLabel(meter.remainingMs),
    budget: durationLabel(meter.budgetMs),
  });
}

/** `自动继续：开` / `自动继续：关` (empty when the daemon did not report it). */
export function autoContinueLabel(value: boolean | null): string {
  if (value === null) return '';
  return t(value ? 'turn.budget.autoOn' : 'turn.budget.autoOff');
}
