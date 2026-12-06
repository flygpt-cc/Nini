/**
 * Context-cache insights (contract: `GET /api/insights/context`).
 *
 * Pure, dependency-free transforms so the dashboard can be tested with node's
 * type stripping (`scripts/insights.test.mjs`) and drawn without a chart
 * library. The wire response is parsed tolerantly: an older service, a partial
 * payload or a `null` body must render as "no data", never throw.
 */

export const INSIGHTS_CAPABILITY = 'insights.context';

export const TRIGGER_KEYS = ['none', 'message_count', 'char_count', 'both', 'unknown'] as const;

export type TriggerKey = (typeof TRIGGER_KEYS)[number];

/** `none` = no trimming, the rest explain *why* the turn was trimmed. */
export type TriggerCounts = Record<TriggerKey, number>;

export interface InsightsStepCounts {
  total: number;
  measured: number;
}

export interface InsightsRatio {
  weighted: number;
  p50: number;
  p90: number;
}

export interface InsightsTokenCounts {
  total: number;
  per_turn_p50: number;
}

export interface InsightsSeriesPoint {
  date: string;
  steps: number;
  cached_ratio: number;
  non_cached: number;
  triggers: TriggerCounts;
}

export interface InsightsSession {
  id: string;
  title: string;
  steps: number;
  cached_ratio: number;
  non_cached: number;
  triggers: Partial<TriggerCounts>;
}

/**
 * Context-health counters (contract: a top-level `context_health` block).
 *
 * These explain *why* the cache misses: a prefix window whose origin moved,
 * a history floor pushed out of the fetch window, and the extra rows fetched
 * to recover it. The whole block is optional — an older service does not send
 * it and the dashboard simply hides the section.
 */
export interface ContextHealth {
  /** Steps where the prefix-window origin actually moved (cache invalidation). */
  window_moved_steps: number;
  /** Steps where the history floor fell out of the fetch window (anomaly). */
  floor_lost_steps: number;
  /** Steps that widened the fetch because the floor was lost. */
  refetched_steps: number;
  /** Mean messages fetched from storage per step. */
  avg_rows_fetched: number;
}

export type HealthLevel = 'ok' | 'warn';

export interface InsightsData {
  window_days: number;
  generated_at: string;
  steps: InsightsStepCounts;
  cached_ratio: InsightsRatio;
  non_cached_tokens: InsightsTokenCounts;
  triggers: TriggerCounts;
  series: InsightsSeriesPoint[];
  sessions: InsightsSession[];
  /** `null` when the service predates the block; the section is then hidden. */
  context_health: ContextHealth | null;
}

export interface TriggerRow {
  key: TriggerKey;
  count: number;
  ratio: number;
}

export interface TriggerSummary {
  total: number;
  rows: TriggerRow[];
}

export interface ChartPoint {
  date: string;
  /** Clamped to `[0, 1]` so a bad payload cannot bend the line off-chart. */
  value: number;
  x: number;
  y: number;
}

export interface ChartGeometry {
  points: ChartPoint[];
  path: string;
  width: number;
  height: number;
  padding: number;
}

/** The ranges the header switch offers; the API takes the same `days` values. */
export const INSIGHT_RANGES = [7, 30, 90] as const;
export type InsightRange = (typeof INSIGHT_RANGES)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Finite number or fallback — accepts numeric strings a lenient service may send. */
function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function nonNegative(value: unknown, fallback = 0): number {
  return Math.max(0, toNumber(value, fallback));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function emptyTriggerCounts(): TriggerCounts {
  return { none: 0, message_count: 0, char_count: 0, both: 0, unknown: 0 };
}

export function parseTriggerCounts(raw: unknown): TriggerCounts {
  const record = isRecord(raw) ? raw : {};
  const counts = emptyTriggerCounts();
  for (const key of TRIGGER_KEYS) counts[key] = nonNegative(record[key]);
  return counts;
}

function parseSeriesPoint(raw: unknown): InsightsSeriesPoint | null {
  const record = isRecord(raw) ? raw : {};
  const date = typeof record.date === 'string' ? record.date : '';
  if (!date) return null;
  return {
    date,
    steps: nonNegative(record.steps),
    cached_ratio: clamp01(toNumber(record.cached_ratio)),
    non_cached: nonNegative(record.non_cached),
    triggers: parseTriggerCounts(record.triggers),
  };
}

/**
 * `null` means "this service does not report context health" — missing block,
 * `null`, or any non-object. Anything else degrades to zeros so a half-filled
 * block still renders. Stringly and negative counters fold like the rest of
 * the payload (`"12"` → `12`, `-3` → `0`).
 */
export function parseContextHealth(raw: unknown): ContextHealth | null {
  if (!isRecord(raw)) return null;
  return {
    window_moved_steps: nonNegative(raw.window_moved_steps),
    floor_lost_steps: nonNegative(raw.floor_lost_steps),
    refetched_steps: nonNegative(raw.refetched_steps),
    avg_rows_fetched: nonNegative(raw.avg_rows_fetched),
  };
}

/**
 * `floor_lost_steps > 0` means the history floor was pushed out of the fetch
 * window at least once: the prefix then invalidates repeatedly and the cache
 * cannot stay warm. Any loss is worth surfacing, so it is a warn at `1`.
 */
export function healthLevel(health: ContextHealth | null | undefined): HealthLevel {
  if (!health) return 'ok';
  return nonNegative(health.floor_lost_steps) > 0 ? 'warn' : 'ok';
}

function parseSession(raw: unknown): InsightsSession | null {
  const record = isRecord(raw) ? raw : {};
  const id = typeof record.id === 'string' ? record.id : '';
  if (!id) return null;
  return {
    id,
    title: typeof record.title === 'string' && record.title.trim() ? record.title : id,
    steps: nonNegative(record.steps),
    cached_ratio: clamp01(toNumber(record.cached_ratio)),
    non_cached: nonNegative(record.non_cached),
    triggers: parseTriggerCounts(record.triggers),
  };
}

/**
 * Tolerant parse of the wire body. Every field has a zero value, so the
 * dashboard can render the empty state from `{}`, `null` or a half-filled
 * payload written by a service that is still being built.
 */
export function parseInsights(raw: unknown): InsightsData {
  const record = isRecord(raw) ? raw : {};
  const steps = isRecord(record.steps) ? record.steps : {};
  const ratio = isRecord(record.cached_ratio) ? record.cached_ratio : {};
  const tokens = isRecord(record.non_cached_tokens) ? record.non_cached_tokens : {};
  const series = Array.isArray(record.series)
    ? record.series
        .map(parseSeriesPoint)
        .filter((point): point is InsightsSeriesPoint => point !== null)
    : [];
  const sessions = Array.isArray(record.sessions)
    ? record.sessions
        .map(parseSession)
        .filter((session): session is InsightsSession => session !== null)
    : [];
  return {
    window_days: nonNegative(record.window_days),
    generated_at: typeof record.generated_at === 'string' ? record.generated_at : '',
    steps: {
      total: nonNegative(steps.total),
      measured: nonNegative(steps.measured),
    },
    cached_ratio: {
      weighted: clamp01(toNumber(ratio.weighted)),
      p50: clamp01(toNumber(ratio.p50)),
      p90: clamp01(toNumber(ratio.p90)),
    },
    non_cached_tokens: {
      total: nonNegative(tokens.total),
      per_turn_p50: nonNegative(tokens.per_turn_p50),
    },
    triggers: parseTriggerCounts(record.triggers),
    series,
    sessions,
    context_health: parseContextHealth(record.context_health),
  };
}

/**
 * "Not enough turns yet": a window with no measured steps has nothing to
 * average. Total-only data (turns ran, usage was never recorded) reads the
 * same way — the empty copy explains both.
 */
export function isInsightsEmpty(data: InsightsData): boolean {
  return data.steps.measured <= 0;
}

/**
 * Trigger distribution, normalised over *all* five buckets (including
 * `unknown`) so the percentages always add up to 100%. An empty window stays
 * all-zero instead of `NaN`.
 */
export function summarizeTriggers(
  counts: Partial<TriggerCounts> | null | undefined,
): TriggerSummary {
  const rows = TRIGGER_KEYS.map((key) => ({
    key,
    count: nonNegative(counts?.[key]),
  }));
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return {
    total,
    rows: rows.map((row) => ({
      ...row,
      ratio: total > 0 ? row.count / total : 0,
    })),
  };
}

/**
 * `0.044` → `4.4%`, `1` → `100%`, `0` → `0%`; anything non-finite → `—`.
 *
 * `digits` is the percentage precision, and trailing `.0` is dropped so a
 * whole number reads as `28%`, not `28.0%`.
 */
export function formatRatio(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const percent = clamp01(value) * 100;
  const rounded = Number(percent.toFixed(digits));
  return `${rounded}%`;
}

/**
 * Average rows fetched per step, one decimal, trailing `.0` dropped:
 * `312.5` → `312.5`, `312` → `312`, `0` → `0`. Non-finite → `0`.
 */
export function formatAvgRows(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0';
  const rounded = Number(Math.max(0, value).toFixed(1));
  return String(rounded);
}

/** Compact token/step counts for cards: `35230000` → `35.2M`, `60000` → `60K`. */
export function formatCompactCount(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '0';
  const units: Array<[number, string]> = [
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'K'],
  ];
  for (const [size, suffix] of units) {
    if (value >= size) {
      const scaled = value / size;
      const text = scaled >= 100 ? String(Math.round(scaled)) : String(Number(scaled.toFixed(1)));
      return `${text}${suffix}`;
    }
  }
  return String(Math.round(value));
}

/**
 * Chart geometry for the daily cache-hit line, in a fixed `0`–`100%` domain.
 *
 * A fixed domain is deliberate: comparing 7-day and 90-day windows must not
 * silently rescale the y-axis, and it removes every divide-by-zero case — the
 * ratio is clamped, so one point, no points and a flat line are all finite.
 * Values are rounded to 0.01px so the SVG string is stable in tests.
 */
export function seriesToPoints(
  series: ReadonlyArray<Pick<InsightsSeriesPoint, 'date' | 'cached_ratio'>>,
  width: number,
  height: number,
  padding = 10,
): ChartGeometry {
  const safeWidth = Math.max(0, toNumber(width));
  const safeHeight = Math.max(0, toNumber(height));
  const pad = Math.max(0, Math.min(padding, safeWidth / 2, safeHeight / 2));
  const innerWidth = Math.max(0, safeWidth - pad * 2);
  const innerHeight = Math.max(0, safeHeight - pad * 2);
  const points = series.map((point, index) => {
    const value = clamp01(toNumber(point.cached_ratio));
    const x = series.length <= 1 ? safeWidth / 2 : pad + (innerWidth * index) / (series.length - 1);
    const y = pad + (1 - value) * innerHeight;
    return { date: point.date, value, x: round2(x), y: round2(y) };
  });
  const path = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x} ${point.y}`)
    .join(' ');
  return { points, path, width: safeWidth, height: safeHeight, padding: pad };
}

/** Sessions table order: most non-cached tokens first (ties by id). */
export function sortSessionsByNonCached(
  sessions: ReadonlyArray<InsightsSession>,
): InsightsSession[] {
  return [...sessions].sort(
    (left, right) => right.non_cached - left.non_cached || left.id.localeCompare(right.id),
  );
}

export function hasInsightsCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(INSIGHTS_CAPABILITY);
}

/** `GET /api/insights/context` path; `days` is clamped to a positive integer. */
export function insightsPath(days: number, limit = 50): string {
  const window = Math.max(1, Math.round(toNumber(days, 7)));
  const size = Math.max(1, Math.round(toNumber(limit, 50)));
  return `/api/insights/context?days=${window}&limit=${size}`;
}
