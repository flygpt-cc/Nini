/**
 * Model-flow board (`GET /api/insights/model`) — pure, dependency-free helpers.
 *
 * The board answers "is the model faster or slower these days, and where did it
 * slow down (first token / generation / teardown / context / errors)". It draws
 * with hand-written SVG (`ModelFlowPanels.tsx`), so everything here is
 * transform-only and testable with node's type stripping
 * (`scripts/model-insights.test.mjs`).
 *
 * Three rules this module exists to protect, all from T690 §3.4/§3.6/§3.8:
 *
 *  1. **Percentiles are the server's.** We never compute one here. The service
 *     uses `sorted[round((n-1)p/100)]` (banker's rounding) while the older
 *     `/insights/context` board uses linear interpolation; recomputing in the
 *     browser would create a third answer and mix two algorithms on one page.
 *  2. **`n < 30` means "not enough samples", never "0".** A block with
 *     `insufficient: true` yields `null` for every percentile, so the chart has
 *     no point there and the table says 「样本不足」.
 *  3. **A day without records is a gap, never a zero.** The API only returns
 *     days that carry rows; the axis is rebuilt from the first to the last
 *     returned day so a missing calendar day is visible as a break.
 */

export const MODEL_CAPABILITY = 'insights.model';

/** Mirrors `insights_api.MODEL_MIN_SAMPLE`; used for copy and safety only. */
export const MODEL_MIN_SAMPLE = 30;

/** The flow board's own window choices (T690 §3.8: [7, 20, 30]). */
export const FLOW_RANGES = [7, 20, 30] as const;

export type MetricKey = 'p50' | 'p75' | 'p90';

export interface FlowMetric {
  p50: number | null;
  p75: number | null;
  p90: number | null;
  n: number;
  insufficient: boolean;
}

export interface FlowDay {
  day: string;
  calls: number;
  errors: number;
  speed: FlowMetric;
  gen: FlowMetric;
  ttft: FlowMetric;
  e2e: FlowMetric;
  context: FlowMetric;
}

export interface FlowCoverage {
  /** First `started_at` this database ever held (`null` for an empty table). */
  from: string | null;
  to: string | null;
  window_from: string | null;
  /** First row that carries a first-token time; `null` = never instrumented. */
  instrumented_from: string | null;
  truncated: boolean;
  truncated_sessions: number;
}

export interface ModelFlowData {
  window_days: number;
  generated_at: string;
  /** Echo of `?provider=`; `null` means "all providers". */
  provider: string | null;
  days: FlowDay[];
  coverage: FlowCoverage;
}

export type FlowPhase = 'loading' | 'ready' | 'error' | 'unsupported';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nonNegative(value: unknown): number {
  const parsed = toNumber(value);
  return parsed === null ? 0 : Math.max(0, parsed);
}

function emptyMetric(): FlowMetric {
  return { p50: null, p75: null, p90: null, n: 0, insufficient: true };
}

/**
 * One metric block. `insufficient` is trusted when the service says so and
 * derived from `n < 30` otherwise (an older service could omit the flag), so a
 * half-filled payload can never paint a percentile off two samples.
 */
export function parseMetric(raw: unknown): FlowMetric {
  if (!isRecord(raw)) return emptyMetric();
  const n = nonNegative(raw.n);
  const insufficient = raw.insufficient === true || n < MODEL_MIN_SAMPLE;
  return {
    p50: toNumber(raw.p50),
    p75: toNumber(raw.p75),
    p90: toNumber(raw.p90),
    n,
    insufficient,
  };
}

export function emptyCoverage(): FlowCoverage {
  return {
    from: null,
    to: null,
    window_from: null,
    instrumented_from: null,
    truncated: false,
    truncated_sessions: 0,
  };
}

function parseCoverage(raw: unknown): FlowCoverage {
  if (!isRecord(raw)) return emptyCoverage();
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() !== '' ? value : null;
  return {
    from: text(raw.from),
    to: text(raw.to),
    window_from: text(raw.window_from),
    instrumented_from: text(raw.instrumented_from),
    truncated: raw.truncated === true,
    truncated_sessions: nonNegative(raw.truncated_sessions),
  };
}

function parseDay(raw: unknown): FlowDay | null {
  if (!isRecord(raw)) return null;
  const day = typeof raw.day === 'string' ? raw.day.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return {
    day,
    calls: nonNegative(raw.calls),
    errors: nonNegative(raw.errors),
    speed: parseMetric(raw.speed),
    gen: parseMetric(raw.gen),
    ttft: parseMetric(raw.ttft),
    e2e: parseMetric(raw.e2e),
    context: parseMetric(raw.context),
  };
}

/**
 * Tolerant parse of the wire body: `null`, `[]`, `{}` and a half-built payload
 * all produce a renderable (empty) board instead of throwing. Days are sorted
 * and de-duplicated by date, because the axis math assumes ascending order.
 */
export function parseModelFlow(raw: unknown): ModelFlowData {
  const record = isRecord(raw) ? raw : {};
  const byDay = new Map<string, FlowDay>();
  if (Array.isArray(record.days)) {
    for (const entry of record.days) {
      const parsed = parseDay(entry);
      if (parsed) byDay.set(parsed.day, parsed);
    }
  }
  return {
    window_days: nonNegative(record.window_days),
    generated_at: typeof record.generated_at === 'string' ? record.generated_at : '',
    provider: typeof record.provider === 'string' && record.provider.trim() ? record.provider : null,
    days: [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day)),
    coverage: parseCoverage(record.coverage),
  };
}

export function hasModelFlowCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes(MODEL_CAPABILITY);
}

/** `GET /api/insights/model`; `days` clamped to the documented 1..90. */
export function modelFlowPath(days: number, provider?: string | null): string {
  const window = Math.min(90, Math.max(1, Math.round(toNumber(days) ?? FLOW_RANGES[0])));
  const base = `/api/insights/model?days=${window}`;
  const trimmed = typeof provider === 'string' ? provider.trim() : '';
  return trimmed ? `${base}&provider=${encodeURIComponent(trimmed)}` : base;
}

/**
 * The value to plot, or `null` when there is nothing honest to plot: a
 * percentile the service withheld (fewer than 30 samples) or a non-finite
 * number from a broken payload. This is the single gate the charts go through.
 */
export function metricValue(metric: FlowMetric, key: MetricKey): number | null {
  if (metric.insufficient) return null;
  if (metric.n <= 0) return null;
  const value = metric[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

/** Days that carry rows but fewer than 30 samples for one metric. */
export function insufficientDays(
  days: ReadonlyArray<FlowDay>,
  metric: 'speed' | 'gen' | 'ttft' | 'e2e' | 'context',
): number {
  let count = 0;
  for (const day of days) {
    const block = day[metric];
    if (block.n > 0 && block.insufficient) count += 1;
  }
  return count;
}

/* ─────────────────────────────── axis ────────────────────────────────── */

function dayMs(day: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const value = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(value) ? value : null;
}

function msToDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Every calendar day from the first to the last returned day, inclusive.
 *
 * Only days that actually carry rows come back from the API. Rebuilding the
 * axis this way keeps the gaps *inside* the data visible (a missing 12-10 is a
 * 12-10-wide hole), while the caption states where the data really starts. The
 * axis never extends before the first row: that stretch is announced by
 * `coverage.from`, not drawn as empty plot.
 */
export function flowAxis(days: ReadonlyArray<FlowDay>, limit = 120): string[] {
  if (days.length === 0) return [];
  const first = days[0]?.day ?? '';
  const last = days[days.length - 1]?.day ?? '';
  const start = dayMs(first);
  const end = dayMs(last);
  if (start === null || end === null || end < start) return days.map((day) => day.day);
  const axis: string[] = [];
  for (let cursor = start; cursor <= end && axis.length < limit; cursor += 86_400_000) {
    axis.push(msToDay(cursor));
  }
  return axis;
}

/** Align one metric onto the axis: `null` for a missing day or a thin sample. */
export function alignMetric(
  axis: ReadonlyArray<string>,
  days: ReadonlyArray<FlowDay>,
  metric: 'speed' | 'gen' | 'ttft' | 'e2e' | 'context',
  key: MetricKey = 'p50',
): Array<number | null> {
  const byDay = new Map(days.map((day) => [day.day, day]));
  return axis.map((day) => {
    const row = byDay.get(day);
    if (!row) return null;
    return metricValue(row[metric], key);
  });
}

/** Sample counts aligned to the axis (`0` for a day without rows). */
export function alignSamples(
  axis: ReadonlyArray<string>,
  days: ReadonlyArray<FlowDay>,
  metric: 'speed' | 'gen' | 'ttft' | 'e2e' | 'context',
): number[] {
  const byDay = new Map(days.map((day) => [day.day, day]));
  return axis.map((day) => byDay.get(day)?.[metric].n ?? 0);
}

/* ───────────────────────────── geometry ──────────────────────────────── */

export interface FlowSeriesInput {
  key: string;
  values: ReadonlyArray<number | null>;
}

export interface FlowPoint {
  index: number;
  x: number;
  y: number;
  value: number;
}

export interface FlowSeriesGeometry {
  key: string;
  /** One `M…L…` sub-path per contiguous run; a `null` starts a new run. */
  path: string;
  points: FlowPoint[];
}

export interface FlowGeometry {
  axis: ReadonlyArray<string>;
  width: number;
  height: number;
  padding: number;
  domain: { min: number; max: number };
  series: FlowSeriesGeometry[];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * A finite y-domain for the drawn values. No values at all → `[0, 1]` (charts
 * then render an empty grid instead of `NaN` coordinates); a flat line gets a
 * ±10% collar so it sits mid-height instead of on the floor.
 */
export function flowDomain(values: ReadonlyArray<number | null>): { min: number; max: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (min === Number.POSITIVE_INFINITY || max === Number.NEGATIVE_INFINITY) return { min: 0, max: 1 };
  if (min === max) {
    const collar = Math.max(Math.abs(min) * 0.1, 1);
    return { min: min - collar, max: max + collar };
  }
  const pad = (max - min) * 0.08;
  return { min: min - pad, max: max + pad };
}

export function flowX(index: number, length: number, width: number, padding: number): number {
  const inner = Math.max(0, width - padding * 2);
  if (length <= 1) return width / 2;
  return padding + (inner * index) / (length - 1);
}

export function flowY(
  value: number,
  domain: { min: number; max: number },
  height: number,
  padding: number,
): number {
  const inner = Math.max(0, height - padding * 2);
  const span = domain.max - domain.min;
  if (!Number.isFinite(span) || span <= 0) return height / 2;
  const ratio = Math.min(1, Math.max(0, (value - domain.min) / span));
  return padding + (1 - ratio) * inner;
}

/**
 * Multi-series geometry sharing one x axis and one y domain. A `null` breaks
 * the path (never bridged), which is how "no call that day" and "fewer than 30
 * samples" both read as *absence* on the chart.
 */
export function flowGeometry(
  axis: ReadonlyArray<string>,
  series: ReadonlyArray<FlowSeriesInput>,
  width: number,
  height: number,
  padding = 10,
): FlowGeometry {
  const safeWidth = Math.max(0, width);
  const safeHeight = Math.max(0, height);
  const pad = Math.max(0, Math.min(padding, safeWidth / 2, safeHeight / 2));
  const domain = flowDomain(series.flatMap((entry) => [...entry.values]));
  const geometry = series.map((entry) => {
    const points: FlowPoint[] = [];
    let path = '';
    let open = false;
    entry.values.forEach((value, index) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        open = false;
        return;
      }
      const x = round2(flowX(index, axis.length, safeWidth, pad));
      const y = round2(flowY(value, domain, safeHeight, pad));
      points.push({ index, x, y, value: round2(value) });
      path += `${open ? 'L' : 'M'}${x} ${y} `;
      open = true;
    });
    return { key: entry.key, path: path.trim(), points };
  });
  return {
    axis,
    width: safeWidth,
    height: safeHeight,
    padding: pad,
    domain,
    series: geometry,
  };
}

/**
 * Filled band between two series (p50 under p90). Only contiguous stretches
 * where *both* ends are measured become a band; a gap splits it, so the band
 * never implies a value on a day without samples.
 */
export function flowBandPath(
  axis: ReadonlyArray<string>,
  upper: ReadonlyArray<number | null>,
  lower: ReadonlyArray<number | null>,
  chart: Pick<FlowGeometry, 'width' | 'height' | 'padding' | 'domain'>,
): string {
  const segments: string[] = [];
  let top: string[] = [];
  let bottom: string[] = [];
  const flush = () => {
    if (top.length > 1) {
      segments.push(`M${top.join(' L')} L${[...bottom].reverse().join(' L')} Z`);
    }
    top = [];
    bottom = [];
  };
  axis.forEach((_, index) => {
    const high = upper[index];
    const low = lower[index];
    if (typeof high !== 'number' || typeof low !== 'number') {
      flush();
      return;
    }
    const x = round2(flowX(index, axis.length, chart.width, chart.padding));
    top.push(`${x} ${round2(flowY(high, chart.domain, chart.height, chart.padding))}`);
    bottom.push(`${x} ${round2(flowY(low, chart.domain, chart.height, chart.padding))}`);
  });
  flush();
  return segments.join(' ');
}

/* ─────────────────────────────── format ──────────────────────────────── */

/** `177.23` → `177.2`; nothing measured → `—` (never `0`). */
export function formatRate(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return String(Number(value.toFixed(1)));
}

/** Axis tick for rates: whole tok/s, no decimals. */
export function formatRateTick(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value));
}

/** `320` → `320 ms`, `1530` → `1.53 s`. */
export function formatLatency(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.round(value)} ms`;
  const seconds = value / 1000;
  return `${Number(seconds.toFixed(2))} s`;
}

/** Axis tick for first-token latency: `0.4s` / `1.2s`. */
export function formatLatencyTick(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${Number((value / 1000).toFixed(1))}s`;
}

/** `53406` → `53.4k`, `986` → `986`, `1250000` → `1.3M`. */
export function formatTokens(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${Number((value / 1000).toFixed(1))}k`;
  return String(Math.round(value));
}

/** `2026-12-08T13:25:17+00:00` → `2026-12-08`; junk → `''`. */
export function isoDay(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return match ? match[1] : '';
}

/** `2026-12-08` → `12-08` for axis ticks. */
export function shortDay(day: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day.slice(5) : day;
}

export interface FlowCoverageView {
  fromDay: string;
  toDay: string;
  windowFromDay: string;
  instrumentedDay: string;
  daysWithRecords: number;
  truncated: boolean;
  truncatedSessions: number;
  provider: string | null;
}

/** Everything the caption block needs, already reduced to display strings. */
export function flowCoverageView(data: ModelFlowData): FlowCoverageView {
  return {
    fromDay: isoDay(data.coverage.from),
    toDay: isoDay(data.coverage.to),
    windowFromDay: isoDay(data.coverage.window_from),
    instrumentedDay: isoDay(data.coverage.instrumented_from),
    daysWithRecords: data.days.length,
    truncated: data.coverage.truncated,
    truncatedSessions: data.coverage.truncated_sessions,
    provider: data.provider,
  };
}

/**
 * Up to `max` evenly spread axis indices to label (first and last always
 * included). Keeps 90-day axes readable without an overlap algorithm.
 */
export function axisLabelIndices(length: number, max = 5): number[] {
  if (length <= 0) return [];
  if (length <= max) return Array.from({ length }, (_, index) => index);
  const step = (length - 1) / (max - 1);
  const indices = new Set<number>();
  for (let slot = 0; slot < max; slot += 1) indices.add(Math.round(slot * step));
  return [...indices].sort((left, right) => left - right);
}
