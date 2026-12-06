#!/usr/bin/env node
/**
 * Context-cache insights transforms (no browser, no bundler).
 *
 *   node apps/web/scripts/insights.test.mjs
 *
 * `src/lib/insights.ts` is dependency-free, so node's built-in type stripping
 * imports it directly. Pinned here:
 *
 *   1. a missing / `null` / all-zero response parses to a renderable empty state;
 *   2. trigger shares are normalised over all five buckets, `unknown` included;
 *   3. the chart geometry is finite for 0 points, one point and a flat line
 *      (no divide-by-zero, fixed 0–100% domain);
 *   4. `formatRatio` reads `0.044` as `4.4%` and `1` as `100%`;
 *   5. capability gating and the request path stay in one place;
 *   6. `context_health` parses tolerantly (missing → `null` → hidden section,
 *      stringly/negative counters fold) and any lost floor is a `warn`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const {
  TRIGGER_KEYS,
  formatAvgRows,
  formatCompactCount,
  formatRatio,
  hasInsightsCapability,
  healthLevel,
  insightsPath,
  isInsightsEmpty,
  parseContextHealth,
  parseInsights,
  seriesToPoints,
  sortSessionsByNonCached,
  summarizeTriggers,
} = await import(pathToFileURL(path.join(libDir, 'insights.ts')).href);

const CONTEXT_HEALTH = {
  window_moved_steps: 12,
  floor_lost_steps: 8,
  refetched_steps: 8,
  avg_rows_fetched: 312.5,
};

const RESPONSE = {
  window_days: 7,
  generated_at: '2026-12-06T08:00:00.000Z',
  steps: { total: 2147, measured: 1694 },
  cached_ratio: { weighted: 0.278, p50: 0.044, p90: 0.985 },
  non_cached_tokens: { total: 35230000, per_turn_p50: 60000 },
  triggers: { none: 900, message_count: 500, char_count: 200, both: 94, unknown: 100 },
  series: [
    {
      date: '2026-12-01',
      steps: 200,
      cached_ratio: 0.31,
      non_cached: 120000,
      triggers: { none: 120, message_count: 60, char_count: 10, both: 5, unknown: 5 },
    },
  ],
  context_health: CONTEXT_HEALTH,
  sessions: [
    {
      id: 'ses_one',
      title: '缓存一直不命中',
      steps: 18,
      cached_ratio: 0.04,
      non_cached: 419316,
      triggers: { char_count: 18 },
    },
  ],
};

test('an absent response parses to a zeroed, empty dashboard', () => {
  for (const raw of [null, undefined, {}, []]) {
    const data = parseInsights(raw);
    assert.equal(data.window_days, 0);
    assert.equal(data.generated_at, '');
    assert.deepEqual(data.steps, { total: 0, measured: 0 });
    assert.deepEqual(data.cached_ratio, { weighted: 0, p50: 0, p90: 0 });
    assert.deepEqual(data.non_cached_tokens, { total: 0, per_turn_p50: 0 });
    assert.deepEqual(data.triggers, {
      none: 0,
      message_count: 0,
      char_count: 0,
      both: 0,
      unknown: 0,
    });
    assert.deepEqual(data.series, []);
    assert.deepEqual(data.sessions, []);
    assert.equal(data.context_health, null, 'an old daemon sends no context_health block');
    assert.equal(isInsightsEmpty(data), true);
  }
});

test('the contract response parses field for field', () => {
  const data = parseInsights(RESPONSE);
  assert.equal(data.window_days, 7);
  assert.equal(data.steps.total, 2147);
  assert.equal(data.steps.measured, 1694);
  assert.equal(data.cached_ratio.weighted, 0.278);
  assert.equal(data.non_cached_tokens.total, 35230000);
  assert.equal(data.triggers.unknown, 100);
  assert.equal(data.series.length, 1);
  assert.equal(data.series[0].date, '2026-12-01');
  assert.equal(data.series[0].triggers.message_count, 60);
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0].id, 'ses_one');
  assert.equal(data.sessions[0].triggers.char_count, 18);
  assert.equal(isInsightsEmpty(data), false);
  assert.deepEqual(data.context_health, CONTEXT_HEALTH);
});

test('partial and stringly payloads degrade instead of throwing', () => {
  const data = parseInsights({
    steps: { total: '10', measured: 0 },
    cached_ratio: { weighted: '0.5' },
    series: [{ date: '2026-12-02', cached_ratio: 7, triggers: { char_count: -3 } }],
    sessions: [{ title: 'no id' }, { id: 'ses_ok' }],
  });
  assert.equal(data.steps.total, 10);
  assert.equal(data.steps.measured, 0);
  assert.equal(data.cached_ratio.weighted, 0.5);
  assert.equal(data.series[0].cached_ratio, 1, 'ratios are clamped to [0, 1]');
  assert.equal(data.series[0].triggers.char_count, 0, 'negative counts fold to zero');
  assert.deepEqual(
    data.sessions.map((session) => session.id),
    ['ses_ok'],
    'a session without an id cannot be opened and is dropped',
  );
  assert.equal(isInsightsEmpty(data), true);
});

test('context health: the contract block parses counter for counter', () => {
  const health = parseContextHealth(CONTEXT_HEALTH);
  assert.deepEqual(health, CONTEXT_HEALTH);
  assert.equal(health.window_moved_steps, 12);
  assert.equal(health.floor_lost_steps, 8);
  assert.equal(health.refetched_steps, 8);
  assert.equal(health.avg_rows_fetched, 312.5);
});

test('context health: an absent block stays null so the section can hide', () => {
  for (const raw of [undefined, null, [], 'context_health']) {
    assert.equal(parseContextHealth(raw), null);
  }
  assert.deepEqual(
    parseContextHealth({}),
    { window_moved_steps: 0, floor_lost_steps: 0, refetched_steps: 0, avg_rows_fetched: 0 },
    'an empty block renders as four zeros, not hidden',
  );
  assert.equal(parseInsights({ ...RESPONSE, context_health: undefined }).context_health, null);
  assert.equal(parseInsights({ ...RESPONSE, context_health: null }).context_health, null);
});

test('context health: stringly numbers parse and negatives fold to zero', () => {
  const health = parseContextHealth({
    window_moved_steps: '12',
    floor_lost_steps: -3,
    refetched_steps: '8.5',
    avg_rows_fetched: '-312.5',
  });
  assert.deepEqual(health, {
    window_moved_steps: 12,
    floor_lost_steps: 0,
    refetched_steps: 8.5,
    avg_rows_fetched: 0,
  });
  // A half-filled block still renders; missing counters read as zero.
  const partial = parseContextHealth({ floor_lost_steps: 2 });
  assert.deepEqual(partial, {
    window_moved_steps: 0,
    floor_lost_steps: 2,
    refetched_steps: 0,
    avg_rows_fetched: 0,
  });
});

test('healthLevel: any lost floor is a warn, zero is ok', () => {
  assert.equal(healthLevel(CONTEXT_HEALTH), 'warn');
  assert.equal(healthLevel({ ...CONTEXT_HEALTH, floor_lost_steps: 1 }), 'warn');
  assert.equal(healthLevel({ ...CONTEXT_HEALTH, floor_lost_steps: 0 }), 'ok');
  assert.equal(healthLevel(null), 'ok');
  assert.equal(healthLevel(undefined), 'ok');
});

test('formatAvgRows keeps the decimal only when there is one', () => {
  assert.equal(formatAvgRows(312.5), '312.5');
  assert.equal(formatAvgRows(312), '312');
  assert.equal(formatAvgRows(0), '0');
  assert.equal(formatAvgRows(-4), '0');
  assert.equal(formatAvgRows(Number.NaN), '0');
  assert.equal(formatAvgRows(undefined), '0');
});

test('trigger shares normalise over all five buckets, unknown included', () => {
  const summary = summarizeTriggers(RESPONSE.triggers);
  assert.equal(summary.total, 1794);
  assert.deepEqual(
    summary.rows.map((row) => row.key),
    [...TRIGGER_KEYS],
  );
  assert.equal(summary.rows[0].ratio, 900 / 1794);
  assert.equal(summary.rows[4].count, 100);
  assert.equal(summary.rows[4].ratio, 100 / 1794);
  const sum = summary.rows.reduce((total, row) => total + row.ratio, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12, `ratios sum to ${sum}`);
});

test('an all-zero trigger mix stays zero instead of NaN', () => {
  for (const input of [null, undefined, {}]) {
    const summary = summarizeTriggers(input);
    assert.equal(summary.total, 0);
    assert.equal(summary.rows.length, TRIGGER_KEYS.length);
    for (const row of summary.rows) {
      assert.equal(row.count, 0);
      assert.equal(row.ratio, 0);
    }
  }
});

test('chart geometry: no points', () => {
  const geometry = seriesToPoints([], 720, 240);
  assert.deepEqual(geometry.points, []);
  assert.equal(geometry.path, '');
});

test('chart geometry: one point sits centred and finite', () => {
  const geometry = seriesToPoints([{ date: '2026-12-01', cached_ratio: 0.25 }], 100, 100, 10);
  assert.equal(geometry.points.length, 1);
  const [point] = geometry.points;
  assert.equal(point.x, 50);
  assert.equal(point.y, 70, 'y = padding + (1 - 0.25) * innerHeight');
  assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
  assert.equal(geometry.path, 'M50 70');
});

test('chart geometry: endpoints map to the padded edges', () => {
  const geometry = seriesToPoints(
    [
      { date: '2026-12-01', cached_ratio: 1 },
      { date: '2026-12-02', cached_ratio: 0 },
    ],
    100,
    100,
    10,
  );
  assert.deepEqual(
    geometry.points.map((point) => [point.x, point.y]),
    [
      [10, 10],
      [90, 90],
    ],
  );
});

test('chart geometry: a flat line has no divide-by-zero and no NaN', () => {
  const geometry = seriesToPoints(
    [
      { date: '2026-12-01', cached_ratio: 0.25 },
      { date: '2026-12-02', cached_ratio: 0.25 },
      { date: '2026-12-03', cached_ratio: 0.25 },
    ],
    300,
    120,
    12,
  );
  assert.equal(geometry.points.length, 3);
  const ys = new Set(geometry.points.map((point) => point.y));
  assert.equal(ys.size, 1);
  for (const point of geometry.points) {
    assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
  }
  assert.doesNotMatch(geometry.path, /NaN|Infinity/);
});

test('chart geometry clamps out-of-range ratios to the chart box', () => {
  const geometry = seriesToPoints(
    [
      { date: 'low', cached_ratio: -1 },
      { date: 'high', cached_ratio: 2 },
    ],
    100,
    100,
    10,
  );
  assert.deepEqual(
    geometry.points.map((point) => point.y),
    [90, 10],
  );
});

test('formatRatio: 0.044 → 4.4%, 1 → 100%, 0 → 0%', () => {
  assert.equal(formatRatio(0.044), '4.4%');
  assert.equal(formatRatio(1), '100%');
  assert.equal(formatRatio(0), '0%');
  assert.equal(formatRatio(0.278), '27.8%');
  assert.equal(formatRatio(0.985), '98.5%');
  assert.equal(formatRatio(0.5, 0), '50%');
  assert.equal(formatRatio(null), '—');
  assert.equal(formatRatio(undefined), '—');
  assert.equal(formatRatio(Number.NaN), '—');
});

test('formatCompactCount keeps token cards readable', () => {
  assert.equal(formatCompactCount(35_230_000), '35.2M');
  assert.equal(formatCompactCount(60_000), '60K');
  assert.equal(formatCompactCount(1_500_000_000), '1.5B');
  assert.equal(formatCompactCount(999), '999');
  assert.equal(formatCompactCount(0), '0');
  assert.equal(formatCompactCount(undefined), '0');
});

test('sessions rank by non-cached tokens, ties by id', () => {
  const sorted = sortSessionsByNonCached([
    { id: 'ses_b', title: 'b', steps: 1, cached_ratio: 0, non_cached: 10, triggers: {} },
    { id: 'ses_a', title: 'a', steps: 1, cached_ratio: 0, non_cached: 10, triggers: {} },
    { id: 'ses_c', title: 'c', steps: 1, cached_ratio: 0, non_cached: 90, triggers: {} },
  ]);
  assert.deepEqual(
    sorted.map((session) => session.id),
    ['ses_c', 'ses_a', 'ses_b'],
  );
});

test('capability gating and request path', () => {
  assert.equal(hasInsightsCapability(['files', 'insights.context']), true);
  assert.equal(hasInsightsCapability(['files']), false);
  assert.equal(hasInsightsCapability(undefined), false);
  assert.equal(hasInsightsCapability('insights.context'), false);

  assert.equal(insightsPath(7), '/api/insights/context?days=7&limit=50');
  assert.equal(insightsPath(30), '/api/insights/context?days=30&limit=50');
  assert.equal(insightsPath(0), '/api/insights/context?days=1&limit=50');
  assert.equal(insightsPath(90, 10), '/api/insights/context?days=90&limit=10');
});
