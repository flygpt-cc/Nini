#!/usr/bin/env node
/**
 * Model-flow board (`GET /api/insights/model`) — transforms, drawing rules and
 * the rendered DOM. No browser, no bundler.
 *
 *   node apps/web/scripts/model-insights.test.mjs
 *
 * `src/components/modelFlow.ts` is dependency-free, so node's type stripping
 * imports it directly. The panel itself is compiled once with `tsc` into a temp
 * dir (same trick as `bottom-tabs.test.mjs`) and rendered with
 * `react-dom/server`, so what is asserted is the real markup.
 *
 * Pinned here — these are the "don't invent data" rules from T690 §3.4/§3.6:
 *
 *   1. `n < 30` (`insufficient`) → no point, and the table says 样本不足（n=…）；
 *   2. `instrumented_from = null` → the panel says why it has no history;
 *   3. `truncated_sessions > 0` → the 500-row cap is announced, not hidden;
 *   4. a day without rows keeps a hole on the axis and is never drawn as 0;
 *   5. no `insights.model` capability → the block renders nothing (`''`);
 *   6. the stylesheet stays token-only (no hard-coded colours) and
 *      `package.json` gains no chart dependency.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '..', '..');
const src = path.join(webDir, 'src');

const read = (relative) => readFileSync(path.join(src, relative), 'utf8');
const css = read('index.css');
const packageJson = JSON.parse(readFileSync(path.join(webDir, 'package.json'), 'utf8'));

const flow = await import(pathToFileURL(path.join(src, 'components/modelFlow.ts')).href);
const {
  MODEL_CAPABILITY,
  FLOW_RANGES,
  alignMetric,
  axisLabelIndices,
  flowAxis,
  flowBandPath,
  flowCoverageView,
  flowDomain,
  flowGeometry,
  flowX,
  formatLatency,
  formatLatencyTick,
  formatRate,
  formatTokens,
  hasModelFlowCapability,
  insufficientDays,
  metricValue,
  modelFlowPath,
  parseModelFlow,
  shortDay,
} = flow;

/* ───────────────────────────── fixtures ───────────────────────────────── */

/** 4-day window with 12-10 missing entirely and 12-08 too thin (n=2). */
const RESPONSE = {
  window_days: 20,
  generated_at: '2026-12-11T12:40:00+00:00',
  provider: null,
  days: [
    {
      day: '2026-12-08',
      calls: 2,
      errors: 0,
      speed: { p50: null, p75: null, p90: null, n: 2, insufficient: true },
      gen: { p50: null, n: 0, insufficient: true },
      ttft: { p50: null, p90: null, n: 0, insufficient: true },
      e2e: { p50: null, p90: null, n: 2, insufficient: true },
      context: { p50: null, p90: null, n: 2, insufficient: true },
    },
    {
      day: '2026-12-09',
      calls: 422,
      errors: 8,
      speed: { p50: 183.3, p75: 199.4, p90: 219.9, n: 82, insufficient: false },
      gen: { p50: null, n: 0, insufficient: true },
      ttft: { p50: null, p90: null, n: 0, insufficient: true },
      e2e: { p50: 135.4, p90: 192.1, n: 414, insufficient: false },
      context: { p50: 43315, p90: 63647, n: 414, insufficient: false },
    },
    {
      day: '2026-12-11',
      calls: 608,
      errors: 0,
      speed: { p50: 177.2, p75: 190.1, p90: 214.8, n: 213, insufficient: false },
      gen: { p50: null, n: 0, insufficient: true },
      ttft: { p50: null, p90: null, n: 0, insufficient: true },
      e2e: { p50: 132.3, p90: 201.8, n: 608, insufficient: false },
      context: { p50: 53406, p90: 64747, n: 608, insufficient: false },
    },
  ],
  coverage: {
    from: '2026-12-08T13:25:17+00:00',
    to: '2026-12-11T12:27:32+00:00',
    window_from: '2026-11-22T00:00:00+00:00',
    instrumented_from: null,
    truncated: true,
    truncated_sessions: 1,
  },
};

const INSTRUMENTED = {
  ...RESPONSE,
  provider: 'deepseek-flash',
  days: RESPONSE.days.map((day) =>
    day.day === '2026-12-11'
      ? {
          ...day,
          gen: { p50: 361.7, n: 180, insufficient: false },
          ttft: { p50: 1284, p90: 2361, n: 608, insufficient: false },
        }
      : day,
  ),
  coverage: { ...RESPONSE.coverage, instrumented_from: '2026-12-10T09:00:00+00:00' },
};

/* ─────────────────────────── pure transforms ──────────────────────────── */

test('an absent, empty or half-built payload parses to an empty board', () => {
  for (const raw of [null, undefined, {}, [], 'nope']) {
    const data = parseModelFlow(raw);
    assert.equal(data.window_days, 0);
    assert.equal(data.generated_at, '');
    assert.equal(data.provider, null);
    assert.deepEqual(data.days, []);
    assert.deepEqual(data.coverage, {
      from: null,
      to: null,
      window_from: null,
      instrumented_from: null,
      truncated: false,
      truncated_sessions: 0,
    });
  }
});

test('the contract response parses field for field, days sorted and de-duped', () => {
  const shuffled = { ...RESPONSE, days: [RESPONSE.days[2], RESPONSE.days[0], RESPONSE.days[1]] };
  const data = parseModelFlow(shuffled);
  assert.deepEqual(
    data.days.map((day) => day.day),
    ['2026-12-08', '2026-12-09', '2026-12-11'],
  );
  assert.equal(data.days[1].speed.p50, 183.3);
  assert.equal(data.days[1].gen.p75, null, 'gen only carries p50');
  assert.equal(data.days[2].ttft.p90, null, 'no first token in this fixture');
  assert.equal(data.days[2].ttft.n, 0);
  assert.equal(data.days[0].speed.insufficient, true);
  assert.equal(data.coverage.truncated_sessions, 1);
  assert.equal(data.coverage.instrumented_from, null);
});

test('stringly numbers fold and an impossible day is dropped', () => {
  const data = parseModelFlow({
    window_days: '20',
    days: [
      { day: '2026-12-11', calls: '7', speed: { p50: '180.4', n: '31' } },
      { day: '11/12/2026', calls: 3 },
      { nope: true },
    ],
    coverage: { truncated: 'yes', truncated_sessions: '-2' },
  });
  assert.equal(data.window_days, 20);
  assert.equal(data.days.length, 1);
  assert.equal(data.days[0].calls, 7);
  assert.equal(data.days[0].speed.p50, 180.4);
  assert.equal(data.days[0].speed.insufficient, false, 'n=31 is enough even without the flag');
  assert.equal(data.coverage.truncated, false, 'only a literal `true` is a truncation');
  assert.equal(data.coverage.truncated_sessions, 0);
});

test('`n < 30` never yields a plottable value, even if a bad payload sends one', () => {
  const thin = parseModelFlow({
    days: [{ day: '2026-12-08', speed: { p50: 999.9, n: 2 } }],
  }).days[0].speed;
  assert.equal(thin.insufficient, true, 'derived from n, not only from the flag');
  assert.equal(metricValue(thin, 'p50'), null, 'a thin sample is absence, not 999.9');

  const flagged = { p50: 120, p75: 130, p90: 140, n: 40, insufficient: true };
  assert.equal(metricValue(flagged, 'p50'), null, 'the server flag always wins');

  assert.equal(metricValue({ p50: 140.2, n: 40, insufficient: false }, 'p50'), 140.2);
  assert.equal(metricValue({ p50: null, n: 40, insufficient: false }, 'p50'), null);
});

test('the axis rebuilds missing calendar days so gaps stay visible', () => {
  const data = parseModelFlow(RESPONSE);
  assert.deepEqual(flowAxis(data.days), ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']);
  assert.deepEqual(flowAxis([]), []);

  // 12-10 has no row → null; 12-08 has rows but n=2 → null as well.
  const values = alignMetric(flowAxis(data.days), data.days, 'speed', 'p50');
  assert.deepEqual(values, [null, 183.3, null, 177.2]);
  assert.equal(insufficientDays(data.days, 'speed'), 1);
  assert.equal(insufficientDays(data.days, 'ttft'), 0, 'n=0 is "not measured", not "too thin"');
});

test('geometry breaks the line at a gap and never bridges it', () => {
  const axis = ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
  const geometry = flowGeometry(
    axis,
    [{ key: 'p50', values: [null, 183.3, null, 177.2] }],
    720,
    190,
    10,
  );
  const series = geometry.series[0];
  assert.equal(series.points.length, 2, 'only the two measured days have a point');
  assert.deepEqual(
    series.points.map((point) => point.index),
    [1, 3],
  );
  assert.equal((series.path.match(/M/g) ?? []).length, 2, 'a gap starts a second sub-path');
  assert.ok(!series.path.includes('183.3'), 'the path carries coordinates, not raw values');

  // The y-domain brackets the drawn values only (nulls do not drag it to 0).
  assert.ok(geometry.domain.min < 177.2 && geometry.domain.max > 183.3);
});

test('a one-point band is not filled, a run of points is', () => {
  const chart = { width: 720, height: 190, padding: 10, domain: { min: 100, max: 220 } };
  const dotted = flowBandPath(
    ['a', 'b', 'c', 'd'],
    [90, null, 200, null],
    [80, null, 150, null],
    chart,
  );
  assert.equal(dotted, '', 'one point per side cannot form a band');
  const run = flowBandPath(['a', 'b', 'c'], [200, 205, 210], [150, 155, 160], chart);
  assert.equal((run.match(/M/g) ?? []).length, 1);
  assert.ok(run.trim().endsWith('Z'));
});

test('geometry is finite for no points, one point and a flat line', () => {
  const empty = flowGeometry(['2026-12-11'], [{ key: 'p50', values: [null] }], 720, 190, 10);
  assert.deepEqual(empty.domain, { min: 0, max: 1 });
  assert.equal(empty.series[0].points.length, 0);
  assert.equal(empty.series[0].path, '');

  const single = flowGeometry(['2026-12-11'], [{ key: 'p50', values: [140] }], 720, 190, 10);
  assert.equal(single.series[0].points[0].x, 360, 'a single point sits centred');

  const flat = flowGeometry(['a', 'b'], [{ key: 'p50', values: [140, 140] }], 720, 190, 10);
  assert.ok(
    flat.domain.max > flat.domain.min,
    'a flat line gets a collar instead of a divide-by-zero',
  );
  assert.deepEqual(flowDomain([]), { min: 0, max: 1 });
  assert.equal(flowX(0, 1, 720, 10), 360);
});

test('formatters keep units honest and print an em dash instead of 0', () => {
  assert.equal(formatRate(177.23), '177.2');
  assert.equal(formatRate(null), '—');
  assert.equal(formatRate(0), '0', 'a measured 0 is a real 0');
  assert.equal(formatLatency(320), '320 ms');
  assert.equal(formatLatency(1530), '1.53 s');
  assert.equal(formatLatencyTick(800), '800ms');
  assert.equal(formatLatencyTick(2400), '2.4s');
  assert.equal(formatTokens(53406), '53.4k');
  assert.equal(formatTokens(986), '986');
  assert.equal(formatTokens(1_250_000), '1.3M');
  assert.equal(formatTokens(null), '—');
  assert.equal(shortDay('2026-12-08'), '12-08');
  assert.deepEqual(axisLabelIndices(4), [0, 1, 2, 3]);
  assert.deepEqual(axisLabelIndices(20), [0, 5, 10, 14, 19]);
});

test('coverage reduces to display strings and keeps the three dates apart', () => {
  const view = flowCoverageView(parseModelFlow(RESPONSE));
  assert.equal(view.fromDay, '2026-12-08');
  assert.equal(view.toDay, '2026-12-11');
  assert.equal(view.windowFromDay, '2026-11-22');
  assert.equal(view.instrumentedDay, '');
  assert.equal(view.daysWithRecords, 3);
  assert.equal(view.truncated, true);
  assert.equal(view.truncatedSessions, 1);

  const later = flowCoverageView(parseModelFlow(INSTRUMENTED));
  assert.equal(later.instrumentedDay, '2026-12-10');
  assert.equal(later.provider, 'deepseek-flash');
});

test('capability gating and the request path live in one place', () => {
  assert.equal(MODEL_CAPABILITY, 'insights.model');
  assert.deepEqual([...FLOW_RANGES], [7, 20, 30]);
  assert.equal(hasModelFlowCapability(['insights.context', 'insights.model']), true);
  assert.equal(hasModelFlowCapability(['insights.context']), false);
  assert.equal(hasModelFlowCapability(null), false);
  assert.equal(modelFlowPath(20), '/api/insights/model?days=20');
  assert.equal(modelFlowPath(0), '/api/insights/model?days=1', 'clamped to the documented range');
  assert.equal(modelFlowPath(500), '/api/insights/model?days=90');
  assert.equal(
    modelFlowPath(20, 'deepseek-flash'),
    '/api/insights/model?days=20&provider=deepseek-flash',
  );
  assert.equal(
    modelFlowPath(20, 'a b&c'),
    '/api/insights/model?days=20&provider=a%20b%26c',
    'the provider is URL-encoded',
  );
});

/* ─────────────────────────────── rendered ─────────────────────────────── */

// The panel imports `clsx`, the copy layer and `timeAgo`, so the emit needs a
// node_modules it can resolve: compile into a temp dir and symlink the store.
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-model-flow-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(src, 'components/modelFlow.ts'),
    path.join(src, 'components/ModelFlowPanels.tsx'),
    '--outDir',
    outDir,
    '--rootDir',
    repoRoot,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--jsx',
    'react-jsx',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const require = createRequire(import.meta.url);
const { ModelFlowBlock } = require(path.join(outDir, 'apps/web/src/components/ModelFlowPanels.js'));
const i18n = require(path.join(outDir, 'apps/web/src/lib/i18n.js'));

const render = (props) =>
  renderToStaticMarkup(
    createElement(ModelFlowBlock, {
      range: 20,
      onRangeChange: () => {},
      onRetry: () => {},
      ...props,
    }),
  );

const ready = (data) => render({ phase: 'ready', data });

test('no `insights.model` capability renders nothing at all', () => {
  assert.equal(render({ phase: 'unsupported', data: null }), '');
});

test('loading and error are their own states, and the error leaks no raw text', () => {
  const loading = render({ phase: 'loading', data: null });
  assert.match(loading, /data-phase="loading"/);
  assert.match(loading, /data-testid="insights-flow-loading"/);
  assert.ok(!loading.includes('<svg'), 'no chart frame while loading');

  const error = render({ phase: 'error', data: null });
  assert.match(error, /data-testid="insights-flow-error"/);
  assert.match(error, /data-testid="insights-flow-retry"/);
  assert.ok(!/NOT_FOUND|\[object Object\]|\/api\/insights\/model\?/.test(error));
});

test('a ready-but-empty window says so instead of drawing zeros', () => {
  const html = ready(
    parseModelFlow({ window_days: 20, days: [], coverage: { ...RESPONSE.coverage, from: null } }),
  );
  assert.match(html, /data-testid="insights-flow-empty"/);
  assert.ok(!html.includes('<svg'));
});

test('a day with n<30 prints 样本不足 and has no plotted point', () => {
  const data = parseModelFlow(RESPONSE);
  const html = ready(data);
  assert.match(html, /样本不足（n=2）/);
  assert.match(html, /data-testid="insights-flow-speed-thin"/, 'the panel counts the thin days');

  const points = [
    ...html.matchAll(
      /data-testid="insights-flow-speed-chart-point" data-day="([\d-]+)" data-series="p50"/g,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(
    points,
    ['2026-12-09', '2026-12-11'],
    '12-08 (n=2) and 12-10 (no row) have none',
  );
  assert.ok(
    !html.includes('data-testid="insights-flow-speed-chart-point" data-day="2026-12-08"'),
    'the thin day has no plotted point',
  );
});

test("the readout carries the active day's own sample count", () => {
  const html = ready(parseModelFlow(RESPONSE));
  assert.match(
    html,
    /data-testid="insights-flow-speed-chart-readout"[^>]*>12-11 · p50 177\.2 · p75 190\.1 · p90 214\.8 · n=213</,
  );
  assert.match(html, /data-testid="insights-flow-context-chart-readout"[^>]*>[^<]*n=608/);
});

test('a day without records keeps its hole and is never turned into 0', () => {
  const data = parseModelFlow(RESPONSE);
  const html = ready(data);
  // The axis still has a slot for 12-10 (a hit column), the table marks it 无记录.
  assert.match(html, /data-testid="insights-flow-speed-chart-hit"[^>]*data-day="2026-12-10"/);
  assert.match(html, /data-day="2026-12-10" data-state="absent"/);
  assert.match(html, /无记录/);
  // The one thin day is labelled as a sample problem, not as a value.
  assert.match(html, /data-day="2026-12-08" data-state="insufficient"/);
});

test('instrumented_from=null explains that history cannot be backfilled', () => {
  const html = ready(parseModelFlow(RESPONSE));
  assert.match(html, /data-testid="insights-flow-instrumented-null"/);
  assert.match(html, /历史不可回填/);
  assert.match(
    html,
    /data-testid="insights-flow-gen-chart-empty"/,
    'gen has no series to draw yet',
  );
  assert.match(html, /data-testid="insights-flow-ttft-chart-empty"/, 'ttft either');
  assert.ok(!html.includes('data-testid="insights-flow-instrumented"'));

  const later = ready(parseModelFlow(INSTRUMENTED));
  assert.match(later, /data-testid="insights-flow-instrumented"/);
  assert.ok(!later.includes('data-testid="insights-flow-instrumented-null"'));
});

test('truncated_sessions > 0 is announced next to the panels', () => {
  const html = ready(parseModelFlow(RESPONSE));
  assert.match(html, /data-testid="insights-flow-truncated"/);
  assert.match(html, /1 个会话已达 500 行上限/);
  assert.match(html, /data-testid="insights-flow-coverage-from"/);
  assert.match(html, /数据自 2026-12-08 起/);

  const clean = ready(
    parseModelFlow({
      ...RESPONSE,
      coverage: { ...RESPONSE.coverage, truncated: false, truncated_sessions: 0 },
    }),
  );
  assert.ok(!clean.includes('data-testid="insights-flow-truncated"'));
});

test('the copy states the real filters: e2e is every successful reply, context is input', () => {
  const html = ready(parseModelFlow(RESPONSE));
  assert.match(html, /注意：端到端这一块是全部成功回复/);
  assert.match(html, /不是只算长回复/);
  assert.match(html, /长回复 ≥500 token/);
  assert.match(html, /usage\.input 已含缓存命中/);
  assert.match(html, /round\(\(n-1\)p\/100\)/, 'the percentile rule is stated on the page');
  // No claim that the two boards share an algorithm or a filter.
  assert.ok(!html.includes('与参考图一致'));
});

test('`?provider=` puts the scope in the title', () => {
  const html = ready(parseModelFlow(INSTRUMENTED));
  assert.match(html, /data-testid="insights-flow-title"[^>]*>[^<]*deepseek-flash/);
  const all = ready(parseModelFlow(RESPONSE));
  assert.ok(!all.includes('deepseek-flash'));
});

test('the flow window selector is the documented [7,20,30] and marks the active one', () => {
  const html = ready(parseModelFlow(RESPONSE));
  for (const days of [7, 20, 30]) {
    assert.match(html, new RegExp(`data-testid="insights-flow-range-${days}"`));
  }
  assert.match(html, /aria-pressed="true" data-testid="insights-flow-range-20"/);
});

test('every rendered string exists in both languages, and English has no CJK', () => {
  const used = new Set();
  const html = ready(parseModelFlow(RESPONSE));
  for (const match of html.matchAll(/insights\.flow\.[a-zA-Z0-9.]+/g)) used.add(match[0]);
  // The keys are interpolated before render, so collect them from the source too.
  const source = read('components/ModelFlowPanels.tsx');
  for (const match of source.matchAll(/'insights\.flow\.[a-zA-Z0-9.]+'/g)) {
    used.add(match[0].slice(1, -1));
  }
  assert.ok(used.size > 20, `expected the panel to use many keys, saw ${used.size}`);
  for (const key of used) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry, `missing i18n key: ${key}`);
    assert.ok(entry.zh && entry.zh.trim(), `${key} has no Chinese copy`);
    assert.ok(entry.en && entry.en.trim(), `${key} has no English copy`);
  }

  i18n.setLang('en');
  try {
    const english = ready(parseModelFlow(RESPONSE));
    assert.ok(!/[\u3400-\u9fff]/.test(english), 'no Chinese leaks into the English board');
    assert.match(english, /Data starts 2026-12-08/);
  } finally {
    i18n.setLang('zh');
  }
});

/* ───────────────────────────── stylesheet / deps ──────────────────────── */

const FLOW_CSS_START = css.indexOf('insights (model flow)');
const flowCss = FLOW_CSS_START > 0 ? css.slice(FLOW_CSS_START) : '';

test('the model-flow stylesheet exists and is token-only', () => {
  assert.ok(flowCss.length > 500, 'the flow section must be appended to index.css');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(flowCss), 'no hard-coded hex colours');
  assert.ok(!/\brgba?\(/.test(flowCss), 'no hard-coded rgb() colours');
  assert.ok(!/\bhsla?\(/.test(flowCss), 'no hard-coded hsl() colours');
  assert.ok(flowCss.includes('var(--indigo)') && flowCss.includes('var(--mint)'));
  assert.ok(flowCss.includes('var(--warn)'), 'the truncation / thin-sample warn uses a token');
  assert.match(flowCss, /@media \(max-width: 767px\)/, 'the narrow breakpoint is explicit');
});

test('no chart library was added; react-dom stays the only renderer', () => {
  assert.deepEqual(Object.keys(packageJson.dependencies).sort(), [
    '@sqlite.org/sqlite-wasm',
    '@xterm/addon-fit',
    '@xterm/xterm',
    'clsx',
    'diff',
    'react',
    'react-dom',
    'react-markdown',
    'react-router-dom',
    'remark-gfm',
    'zustand',
  ]);
  for (const forbidden of ['d3', 'chart.js', 'recharts', 'echarts', 'victory', 'plotly']) {
    assert.ok(
      !Object.keys(packageJson.dependencies).some((name) => name.includes(forbidden)),
      `no chart library (found ${forbidden})`,
    );
  }
});

test('the page gates the request on the capability and never re-computes percentiles', () => {
  const page = read('components/InsightsPage.tsx');
  assert.match(page, /hasModelFlowCapability\(capabilities\)/);
  assert.match(page, /if \(!flowSupported\) \{[\s\S]{0,80}return;/, 'no capability → no request');
  assert.match(page, /modelFlowPath\(flowRange, providerFilter\)/);
  assert.ok(
    !/percentile|quantile|sort\(\(a, b\) => a - b\)/.test(page),
    'percentiles stay server-side',
  );
  const flowSource = read('components/modelFlow.ts');
  assert.ok(
    !/function\s+percentile|quantile/.test(flowSource),
    'the flow module must not grow a second percentile algorithm',
  );
});
