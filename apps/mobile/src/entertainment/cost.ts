/**
 * Cost model for one run (§7.1) — **tokens only, never money**.
 *
 * The daemon's `GET /api/models` returns `context` / `output` / `reasoning` and
 * no price field at all (`providers_api.py:169`), so there is nothing honest to
 * multiply by. The confirm sheet shows calls × chars and the derived token
 * range, and says plainly that no unit price is configured. A price table is a
 * later feature (local only); until then any currency amount on this screen
 * would be invented.
 *
 * Formula (§7.1, ±40 %):
 *   in  ≈ calls × chars_per_call / 2.2      (Chinese ≈ 2.2 chars per token)
 *   out ≈ calls × 120                       (short verdicts / narration)
 */

import type { GamePack } from '@nini/game-runtime';
import { estimateCalls } from './catalog';

/** i18n key for "no unit price configured" — one string, one place. */
export const PRICE_NOTE_KEY = 'entertainment.cost.noPrice';

export interface Usage {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
}

export interface CostPlan {
  /** Expected model calls for the whole run. */
  calls: number;
  charsPerCall: number;
  inTokens: number;
  outTokens: number;
  /** Share of the input assumed to hit the prompt cache (static prefix). */
  cachedShare: number;
  callsCap: number;
  minutes: number;
  needsModel: boolean;
}

export function planCost(pack: GamePack): CostPlan {
  const calls = estimateCalls(pack);
  const charsPerCall = pack.estimate?.chars_per_call ?? 1200;
  return {
    calls,
    charsPerCall,
    inTokens: Math.round((calls * charsPerCall) / 2.2),
    outTokens: calls * 120,
    cachedShare: 0.6,
    callsCap: pack.model_policy?.calls_cap ?? 40,
    minutes: pack.minutes ?? 10,
    needsModel: calls > 0,
  };
}

/** `9500` → `≈ 9.5k`, `900` → `900`. Tokens are always rounded down to 1 dp. */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1000) return String(Math.round(tokens));
  return `${(tokens / 1000).toFixed(1)}k`;
}

/**
 * Sum the usage rows we actually observed.
 *
 * `null` (not zero) when nothing was observed: an unknown number and a measured
 * zero are different facts, and the outcome card says 「未获取到用量」 for the
 * former (§7.2 "拿不到就不写").
 */
export function sumUsage(rows: readonly (Usage | null | undefined)[]): Usage | null {
  let seen = 0;
  const total: Usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    seen += 1;
    total.input += safeInt(row.input);
    total.output += safeInt(row.output);
    total.cached += safeInt(row.cached);
    total.reasoning += safeInt(row.reasoning);
  }
  return seen === 0 ? null : total;
}

/** i18n key for the usage line: real numbers, or the honest missing label. */
export function usageTextKey(usage: Usage | null): string {
  return usage === null ? 'entertainment.usage.missing' : 'entertainment.usage.real';
}

function safeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
