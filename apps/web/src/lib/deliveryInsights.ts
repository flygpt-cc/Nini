/**
 * Mid-turn delivery insights (contract: `GET /api/insights/delivery`).
 *
 * Pure, dependency-free transforms so `scripts/delivery-insights.test.mjs` can
 * exercise them with node's type stripping. Design §9 fixes the arithmetic on
 * the server; this module only parses that body tolerantly and formats it.
 *
 * The three-state rule is the important part: a rate is `{value, insufficient,
 * sample}`. `insufficient: true` means "**do not print a percentage**" — the
 * board must say 「数据不足（样本 N）」 instead of `0%`, because "0 of 3" and
 * "0 of 3000" are different claims. A missing / older / half-filled payload
 * degrades to an empty board, never throws.
 */

/** Must match `nini_service.insights_api.DELIVERY_MIN_SAMPLE`. */
export const DELIVERY_MIN_SAMPLE = 20;

/** Must match `nini_service.insights_api.EVICT_WARN_RATIO` (>3 % = mismatch). */
export const STEER_EVICT_WARN_RATIO = 0.03;

export const DROP_REASONS = ['timeout', 'no_boundary', 'aborted', 'failed', 'user'] as const;
export type DropReason = (typeof DROP_REASONS)[number];

export type DeliveryDropCounts = Record<DropReason, number>;

/**
 * One §9 rate. `value` is `0..1` and only present when the sample is big
 * enough to mean something; `sample` is the denominator the rate was taken
 * over, so the UI can always explain itself.
 */
export interface DeliveryRate {
  value: number | null;
  insufficient: boolean;
  sample: number;
}

export interface DeliveryCounts {
  steered: number;
  dropped: DeliveryDropCounts;
  broken: number;
  break_failed: number;
  evicted_total: number;
  queued_busy: number;
  turns: number;
}

export interface DeliveryStepLag {
  p50: number | null;
  p95: number | null;
  samples: number;
}

export interface DeliveryRates {
  steer_used: DeliveryRate;
  steer_timeout: DeliveryRate;
  steer_evict: DeliveryRate;
  break: DeliveryRate;
}

export interface DeliveryData {
  generated_at: string;
  window_days: number;
  counts: DeliveryCounts;
  rates: DeliveryRates;
  step_lag: DeliveryStepLag;
  /** Server-side `>3 %` evaluation; absent on an older payload. */
  steerEvictOverBudget: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function nonNegative(value: unknown): number {
  return Math.max(0, toNumber(value));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function emptyDeliveryRate(): DeliveryRate {
  return { value: null, insufficient: true, sample: 0 };
}

export function emptyDropCounts(): DeliveryDropCounts {
  return { timeout: 0, no_boundary: 0, aborted: 0, failed: 0, user: 0 };
}

export function emptyDeliveryData(): DeliveryData {
  return {
    generated_at: '',
    window_days: 0,
    counts: {
      steered: 0,
      dropped: emptyDropCounts(),
      broken: 0,
      break_failed: 0,
      evicted_total: 0,
      queued_busy: 0,
      turns: 0,
    },
    rates: {
      steer_used: emptyDeliveryRate(),
      steer_timeout: emptyDeliveryRate(),
      steer_evict: emptyDeliveryRate(),
      break: emptyDeliveryRate(),
    },
    step_lag: { p50: null, p95: null, samples: 0 },
    steerEvictOverBudget: false,
  };
}

/**
 * One rate from the wire.
 *
 * `insufficient` wins over a value on purpose: the server's judgement is the
 * contract, and a payload carrying `insufficient: true` must never leak a
 * percentage into the UI. The `sample < 20` / missing-value checks are a
 * safety net for a payload written by an older or broken service.
 */
export function parseDeliveryRate(raw: unknown): DeliveryRate {
  if (!isRecord(raw)) return emptyDeliveryRate();
  const sample = nonNegative(raw.sample);
  const value =
    typeof raw.value === 'number' && Number.isFinite(raw.value) ? clamp01(raw.value) : null;
  const insufficient = raw.insufficient === true || value === null || sample < DELIVERY_MIN_SAMPLE;
  return { value: insufficient ? null : value, insufficient, sample };
}

function parseDropCounts(raw: unknown): DeliveryDropCounts {
  const record = isRecord(raw) ? raw : {};
  const counts = emptyDropCounts();
  for (const reason of DROP_REASONS) counts[reason] = nonNegative(record[reason]);
  return counts;
}

/**
 * Tolerant parse of the wire body: `{}`, `null` and half-filled payloads all
 * render as the empty board rather than crashing the page.
 */
export function parseDelivery(raw: unknown): DeliveryData {
  const record = isRecord(raw) ? raw : {};
  const counts = isRecord(record.counts) ? record.counts : {};
  const rates = isRecord(record.rates) ? record.rates : {};
  const lag = isRecord(record.step_lag) ? record.step_lag : {};
  const flags = isRecord(record.flags) ? record.flags : {};
  const p50 = typeof lag.p50 === 'number' && Number.isFinite(lag.p50) ? nonNegative(lag.p50) : null;
  const p95 = typeof lag.p95 === 'number' && Number.isFinite(lag.p95) ? nonNegative(lag.p95) : null;
  return {
    generated_at: typeof record.generated_at === 'string' ? record.generated_at : '',
    window_days: nonNegative(record.window_days),
    counts: {
      steered: nonNegative(counts.steered),
      dropped: parseDropCounts(counts.dropped),
      broken: nonNegative(counts.broken),
      break_failed: nonNegative(counts.break_failed),
      evicted_total: nonNegative(counts.evicted_total),
      queued_busy: nonNegative(counts.queued_busy),
      turns: nonNegative(counts.turns),
    },
    rates: {
      steer_used: parseDeliveryRate(rates.steer_used),
      steer_timeout: parseDeliveryRate(rates.steer_timeout),
      steer_evict: parseDeliveryRate(rates.steer_evict),
      break: parseDeliveryRate(rates.break),
    },
    step_lag: {
      p50,
      p95,
      samples: nonNegative(lag.samples),
    },
    steerEvictOverBudget: flags.steer_evict_over_budget === true,
  };
}

/**
 * `true` when the window holds nothing at all — a fresh install, not a quiet
 * week. The whole column then reads 「还没有中途投递数据」 instead of a row of
 * zeros; a window with turns but no steers still renders the cards (with
 * 「数据不足（样本 0）」), because "nobody steered" is itself an answer.
 */
export function isDeliveryEmpty(data: DeliveryData): boolean {
  const counts = data.counts;
  const drops = DROP_REASONS.reduce((sum, reason) => sum + counts.dropped[reason], 0);
  return (
    counts.turns <= 0 &&
    counts.steered <= 0 &&
    counts.queued_busy <= 0 &&
    counts.broken <= 0 &&
    counts.break_failed <= 0 &&
    counts.evicted_total <= 0 &&
    drops <= 0 &&
    data.step_lag.samples <= 0
  );
}

/**
 * `>3 %` evictions mean `budget.messages` and the real steer volume disagree
 * (§7.6). The server precomputes the flag; the value is re-checked here so a
 * payload from a service that predates the flag still warns.
 */
export function isEvictOverBudget(data: DeliveryData): boolean {
  if (data.steerEvictOverBudget) return true;
  const rate = data.rates.steer_evict;
  return !rate.insufficient && rate.value !== null && rate.value > STEER_EVICT_WARN_RATIO;
}

/**
 * A rate as a percentage with **one decimal, always** (`0.044` → `4.4%`,
 * `0` → `0.0%`). Unlike `formatRatio`, the trailing `.0` is kept: four rates
 * stacked in one card read best with a fixed width. `null` is `—`.
 */
export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${(clamp01(value) * 100).toFixed(digits)}%`;
}

/** Step counts for the lag card: `2` → `2.0`, `3.75` → `3.8`, `null` → `—`. */
export function formatSteps(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return Math.max(0, value).toFixed(digits);
}

/**
 * What a rate card prints. `insufficient` is routed through the caller's
 * copy function so the page can say 「数据不足（样本 3）」 and a test can pin
 * the same string without a DOM.
 */
export function rateText(rate: DeliveryRate, insufficient: (sample: number) => string): string {
  return rate.insufficient ? insufficient(rate.sample) : formatPercent(rate.value);
}

export interface DeliveryRateCard {
  key: keyof DeliveryRates;
  testId: string;
  labelKey: string;
  hintKey: string;
  rate: DeliveryRate;
}

/** The four §9 rate cards, in board order. Labels/hints are i18n keys. */
export function deliveryRateCards(data: DeliveryData): DeliveryRateCard[] {
  return [
    {
      key: 'steer_used',
      testId: 'insights-delivery-used',
      labelKey: 'insights.delivery.steerUsed',
      hintKey: 'insights.delivery.steerUsedHint',
      rate: data.rates.steer_used,
    },
    {
      key: 'steer_timeout',
      testId: 'insights-delivery-timeout',
      labelKey: 'insights.delivery.steerTimeout',
      hintKey: 'insights.delivery.steerTimeoutHint',
      rate: data.rates.steer_timeout,
    },
    {
      key: 'steer_evict',
      testId: 'insights-delivery-evict',
      labelKey: 'insights.delivery.steerEvict',
      hintKey: 'insights.delivery.steerEvictHint',
      rate: data.rates.steer_evict,
    },
    {
      key: 'break',
      testId: 'insights-delivery-break',
      labelKey: 'insights.delivery.breakRate',
      hintKey: 'insights.delivery.breakRateHint',
      rate: data.rates.break,
    },
  ];
}

export interface DeliveryCountRow {
  key: string;
  testId: string;
  labelKey: string;
  value: number;
}

/**
 * The six-count breakdown under the cards, in the order the board prints
 * them: `已插话 / 转排队 / 超时 / 打断 / 打断失败 / 滑出上下文`.
 */
export function deliveryCountRows(data: DeliveryData): DeliveryCountRow[] {
  return [
    {
      key: 'steered',
      testId: 'insights-delivery-count-steered',
      labelKey: 'insights.delivery.count.steered',
      value: data.counts.steered,
    },
    {
      key: 'queued',
      testId: 'insights-delivery-count-queued',
      labelKey: 'insights.delivery.count.queued',
      value: data.counts.queued_busy,
    },
    {
      key: 'timeout',
      testId: 'insights-delivery-count-timeout',
      labelKey: 'insights.delivery.count.timeout',
      value: data.counts.dropped.timeout,
    },
    {
      key: 'broken',
      testId: 'insights-delivery-count-broken',
      labelKey: 'insights.delivery.count.broken',
      value: data.counts.broken,
    },
    {
      key: 'breakFailed',
      testId: 'insights-delivery-count-break-failed',
      labelKey: 'insights.delivery.count.breakFailed',
      value: data.counts.break_failed,
    },
    {
      key: 'evicted',
      testId: 'insights-delivery-count-evicted',
      labelKey: 'insights.delivery.count.evicted',
      value: data.counts.evicted_total,
    },
  ];
}

/** `GET /api/insights/delivery` path; `days` is clamped to a positive integer. */
export function deliveryInsightsPath(days: number): string {
  const window = Math.max(1, Math.round(toNumber(days, 7)));
  return `/api/insights/delivery?days=${window}`;
}
