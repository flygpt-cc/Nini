/**
 * T823 — token usage statistics (`GET /api/usage/stats`, contract §55).
 *
 * Pure parsing / query formatting for the Usage panel. The service returns
 * token counters only: `input` / `output` / `cached` / `reasoning` plus
 * `total` (input + output), `calls` and `sessions`. There is no amount,
 * currency or estimate field anywhere in this module — do not add one.
 *
 * Dimensions: `project` / `agent` / `code` / `user`; two dimensions may be
 * requested at once (`user,agent`). Old calls without attribution land in the
 * explicit `unattributed` bucket and are never guessed or backfilled.
 */

export const USAGE_DIMENSIONS = ['project', 'agent', 'code', 'user'] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

export const USAGE_RANGES = [7, 30, 90] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

export const USAGE_CAPABILITY = 'usage.stats';

export interface UsageCounters {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  total: number;
  calls: number;
  sessions: number;
}

export interface UsageRow extends UsageCounters {
  /** Requested dimension values, e.g. `{ project: 'proj-a' }`. */
  keys: Partial<Record<UsageDimension, string>>;
  /** Composite key for React lists: `project=proj-a` / `user=user-1|agent=nini`. */
  id: string;
}

export interface UsageCoverage {
  from: string | null;
  to: string | null;
  window_from: string | null;
  window_to: string | null;
  instrumented_from: string | null;
  unattributed_calls: number;
  unattributed_tokens: number;
}

export interface UsageStatsData {
  generated_at: string;
  group_by: UsageDimension[];
  tz: string;
  rows: UsageRow[];
  totals: UsageCounters;
  coverage: UsageCoverage;
}

/** Whether `/api/info.capabilities` advertises the usage endpoint. */
export function hasUsageStatsCapability(
  capabilities: readonly string[] | undefined | null,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(USAGE_CAPABILITY);
}

function asNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function readCounters(raw: Record<string, unknown>): UsageCounters {
  const input = asNumber(raw.input);
  const output = asNumber(raw.output);
  const total = raw.total === undefined ? input + output : asNumber(raw.total);
  return {
    input,
    output,
    cached: asNumber(raw.cached),
    reasoning: asNumber(raw.reasoning),
    total,
    calls: asNumber(raw.calls),
    sessions: asNumber(raw.sessions),
  };
}

function zeroCounters(): UsageCounters {
  return { input: 0, output: 0, cached: 0, reasoning: 0, total: 0, calls: 0, sessions: 0 };
}

function isDimension(value: unknown): value is UsageDimension {
  return typeof value === 'string' && (USAGE_DIMENSIONS as readonly string[]).includes(value);
}

/** Defensively parse `GET /api/usage/stats`; unknown/missing fields read as 0/empty. */
export function parseUsageStats(raw: unknown): UsageStatsData {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const groupBy = Array.isArray(source.group_by) ? source.group_by.filter(isDimension) : [];
  const rowsRaw = Array.isArray(source.rows) ? source.rows : [];
  const rows: UsageRow[] = [];
  for (const item of rowsRaw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const keys: Partial<Record<UsageDimension, string>> = {};
    for (const dimension of groupBy) {
      const value = asText(record[dimension]);
      if (value !== null) keys[dimension] = value;
    }
    const id = groupBy
      .map((dimension) => `${dimension}=${keys[dimension] ?? 'unattributed'}`)
      .join('|');
    rows.push({ ...readCounters(record), keys, id });
  }
  const totalsRaw =
    source.totals && typeof source.totals === 'object'
      ? (source.totals as Record<string, unknown>)
      : {};
  const coverageRaw =
    source.coverage && typeof source.coverage === 'object'
      ? (source.coverage as Record<string, unknown>)
      : {};
  return {
    generated_at: asText(source.generated_at) ?? '',
    group_by: groupBy,
    tz: asText(source.tz) ?? 'UTC',
    rows,
    totals:
      rowsRaw.length === 0 && Object.keys(totalsRaw).length === 0
        ? zeroCounters()
        : readCounters(totalsRaw),
    coverage: {
      from: asText(coverageRaw.from),
      to: asText(coverageRaw.to),
      window_from: asText(coverageRaw.window_from),
      window_to: asText(coverageRaw.window_to),
      instrumented_from: asText(coverageRaw.instrumented_from),
      unattributed_calls: asNumber(coverageRaw.unattributed_calls),
      unattributed_tokens: asNumber(coverageRaw.unattributed_tokens),
    },
  };
}

/** `YYYY-MM-DD` for `now` in `tz` (falls back to UTC when the zone is unknown). */
function dayInZone(now: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function shiftDay(day: string, deltaDays: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

/**
 * Query path for one panel request. `days` counts backwards from today
 * (inclusive): 7 → today and the 6 days before it. The browser's IANA zone is
 * sent explicitly as `tz`, so the service never relies on SQLite native
 * `localtime` conversion.
 */
export function usageStatsPath(options: {
  dimensions: readonly UsageDimension[];
  days: number;
  now?: Date;
  tz?: string;
}): string {
  const dimensions = options.dimensions.filter(isDimension);
  const now = options.now ?? new Date();
  let tz = options.tz;
  if (!tz) {
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      tz = 'UTC';
    }
  }
  const to = dayInZone(now, tz);
  const span = Number.isFinite(options.days) && options.days > 0 ? Math.floor(options.days) : 7;
  const from = shiftDay(to, -(span - 1));
  const params = new URLSearchParams();
  params.set('group_by', dimensions.join(','));
  params.set('from', from);
  params.set('to', to);
  params.set('tz', tz);
  return `/api/usage/stats?${params.toString()}`;
}

/** Group digits with commas (`1234567` → `1,234,567`), locale independent. */
export function formatTokenCount(value: number): string {
  const n = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Label key for a dimension (`settings.usage.dimension.project`, …). */
export function dimensionLabelKey(dimension: UsageDimension): string {
  return `settings.usage.dimension.${dimension}`;
}

/** Whether any group in the range is `unattributed` (some requested dimension). */
export function hasUnattributed(data: UsageStatsData): boolean {
  return (
    data.coverage.unattributed_calls > 0 ||
    data.rows.some((row) => row.id.includes('=unattributed'))
  );
}

/**
 * Display value for one dimension cell: the raw project path / agent / user /
 * code id, with `unattributed` mapped to the localized label by the caller.
 */
export function cellValue(row: UsageRow, dimension: UsageDimension): string | null {
  return row.keys[dimension] ?? null;
}
