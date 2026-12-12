/**
 * The pre-flight estimate (§5.5 闸一) — **calls × chars, never money**.
 *
 * `GET /api/models` has no price field (`providers_api.py:169` only returns
 * context/output/reasoning), so any money amount on this screen would be invented.
 * What the user sees before pressing 「开始」 is exactly what we can defend:
 *
 *   calls      one per unit — 一章一回合 is not a preference, it is the engine
 *              limit (32 steps / 1800 s / 400k tokens per turn);
 *   chars      the template's target output characters per unit;
 *   tokens     `units × 3 steps × 30k input` (本机实测单步输入中位 27.3k，向上取整)
 *              and `chars / 4` output — the 实测区间 is ±40 % (§3.4);
 *   budget     the high end of that range, so the runtime's gate can finish the
 *              planned book instead of stopping after the first chapter.
 *
 * Pure module: no clock, no request, no i18n. The tokens are the same numbers
 * the runtime's own `estimatePromptTokens` reason about, just at the measured
 * per-turn scale instead of the flat `chars / 4`.
 */
import { type CreationForm, type LengthId, lengthOf, templateOf } from './templates';

/** 建 steps per unit, from the 514-call sample: 步数 ≈ 2–4, 取 3 (§3.4). */
export const DEFAULT_STEPS_PER_UNIT = 3;
/** 单步输入 tokens：实测中位 27.3k，向上取整到 30k (§3.4 / §5.5). */
export const IN_TOKENS_PER_STEP = 30_000;
/** How far the real spend may drift from the point estimate (实测 ±40 %). */
export const ESTIMATE_SPREAD = 0.4;

export interface CreationPlan {
  form: CreationForm;
  lengthId: LengthId;
  units: number;
  unitLabelKey: string;
  /** Turns the run will send: one per unit. */
  calls: number;
  /** Target output characters for one unit. */
  charsPerUnit: number;
  /** calls × charsPerUnit — the 「字符量」 half of the card. */
  chars: number;
  tokensIn: number;
  tokensOut: number;
  lowIn: number;
  highIn: number;
  lowOut: number;
  highOut: number;
  /** The runtime budget: the optimistic ceiling, not a made-up hard cap. */
  budgetTokens: number;
}

export function planCreation(input: {
  form: CreationForm;
  lengthId: LengthId;
  /** Informational only: the brief is not counted as output. */
  brief?: string;
}): CreationPlan {
  const template = templateOf(input.form);
  const length = lengthOf(template, input.lengthId);
  const units = Math.max(1, Math.round(length.units));
  const charsPerUnit = template.charsPerUnit;
  const chars = units * charsPerUnit;
  const tokensIn = units * DEFAULT_STEPS_PER_UNIT * IN_TOKENS_PER_STEP;
  const tokensOut = Math.max(1, Math.round(chars / 4));
  const lowIn = Math.round(tokensIn * (1 - ESTIMATE_SPREAD));
  const highIn = Math.round(tokensIn * (1 + ESTIMATE_SPREAD));
  const lowOut = Math.max(1, Math.round(tokensOut * (1 - ESTIMATE_SPREAD)));
  const highOut = Math.round(tokensOut * (1 + ESTIMATE_SPREAD));
  return {
    form: input.form,
    lengthId: length.id,
    units,
    unitLabelKey: template.unitLabelKey,
    calls: units,
    charsPerUnit,
    chars,
    tokensIn,
    tokensOut,
    lowIn,
    highIn,
    lowOut,
    highOut,
    budgetTokens: highIn + highOut,
  };
}

/** `9500` → `9.5k`, `1_500_000` → `1.5M`, `900` → `900`. */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/** `12000` → `1.2万`; characters are counted the way the target reader reads. */
export function formatChars(chars: number): string {
  if (!Number.isFinite(chars) || chars <= 0) return '0';
  if (chars < 10_000) return String(Math.round(chars));
  return `${(chars / 10_000).toFixed(1)}万`;
}
