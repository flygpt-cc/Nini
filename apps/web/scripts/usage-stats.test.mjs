#!/usr/bin/env node
/**
 * T823 — web usage-stats panel logic (no browser, no bundler).
 *
 *   node apps/web/scripts/usage-stats.test.mjs
 *
 * Pins:
 *   1. capability gating (`usage.stats` must be advertised; old daemon → unsupported);
 *   2. query path: group_by + explicit tz + inclusive day range;
 *   3. response parsing: counters, totals, coverage, unattributed bucket;
 *   4. token counters only — the panel copy/code never introduces an amount;
 *   5. the token-count formatting is locale-independent.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const libDir = path.join(webDir, 'src', 'lib');
const componentPath = path.join(webDir, 'src', 'components', 'UsageStatsPanel.tsx');
const i18nPath = path.join(libDir, 'i18n.ts');

const usage = await import(pathToFileURL(path.join(libDir, 'usageStats.ts')).href);

test('capability: only an advertised usage.stats enables the panel', () => {
  assert.equal(usage.hasUsageStatsCapability(['chat', 'insights.context', 'usage.stats']), true);
  assert.equal(usage.hasUsageStatsCapability(['chat', 'insights.context']), false);
  assert.equal(usage.hasUsageStatsCapability(undefined), false);
  assert.equal(usage.hasUsageStatsCapability(null), false);
});

test('query path carries group_by, explicit tz and an inclusive day range', () => {
  const now = new Date('2026-12-15T03:00:00Z');
  const url = new URL(
    usage.usageStatsPath({ dimensions: ['project'], days: 7, now, tz: 'Asia/Shanghai' }),
    'http://localhost',
  );
  assert.equal(url.pathname, '/api/usage/stats');
  assert.equal(url.searchParams.get('group_by'), 'project');
  assert.equal(url.searchParams.get('from'), '2026-12-09');
  assert.equal(url.searchParams.get('to'), '2026-12-15');
  assert.equal(url.searchParams.get('tz'), 'Asia/Shanghai');

  // Two dimensions keep the caller's order; the range count includes today.
  const two = new URL(
    usage.usageStatsPath({ dimensions: ['user', 'agent'], days: 30, now, tz: 'UTC' }),
    'http://localhost',
  );
  assert.equal(two.searchParams.get('group_by'), 'user,agent');
  assert.equal(two.searchParams.get('from'), '2026-11-16');
  assert.equal(two.searchParams.get('to'), '2026-12-15');

  // Day rollover is by the requested zone, not UTC: 03:00Z is still 12-14 in LA.
  const la = new URL(
    usage.usageStatsPath({ dimensions: ['code'], days: 7, now, tz: 'America/Los_Angeles' }),
    'http://localhost',
  );
  assert.equal(la.searchParams.get('to'), '2026-12-14');
  assert.equal(la.searchParams.get('from'), '2026-12-08');
});

test('parseUsageStats reads counters, coverage and the unattributed bucket', () => {
  const data = usage.parseUsageStats({
    generated_at: '2026-12-15T03:00:00+00:00',
    group_by: ['user'],
    tz: 'UTC',
    rows: [
      {
        user: 'user-1',
        input: 30,
        output: 15,
        cached: 5,
        reasoning: 2,
        total: 45,
        calls: 2,
        sessions: 2,
      },
      {
        user: 'unattributed',
        input: 90,
        output: 45,
        cached: 0,
        reasoning: 0,
        total: 135,
        calls: 2,
        sessions: 2,
      },
    ],
    totals: { input: 120, output: 60, cached: 5, reasoning: 2, total: 180, calls: 4, sessions: 4 },
    coverage: {
      from: '2026-12-13T00:00:00+00:00',
      to: '2026-12-14T00:00:00+00:00',
      window_from: '2026-12-09T00:00:00+00:00',
      window_to: '2026-12-15T23:59:59.999999+00:00',
      instrumented_from: '2026-12-14T00:00:00+00:00',
      unattributed_calls: 2,
      unattributed_tokens: 135,
    },
  });
  assert.deepEqual(data.group_by, ['user']);
  assert.equal(data.rows.length, 2);
  assert.deepEqual(data.rows[0].keys, { user: 'user-1' });
  assert.equal(data.rows[0].id, 'user=user-1');
  assert.equal(data.rows[1].id, 'user=unattributed');
  assert.equal(data.totals.total, 180);
  assert.equal(data.coverage.unattributed_calls, 2);
  assert.equal(data.coverage.instrumented_from, '2026-12-14T00:00:00+00:00');
  assert.equal(usage.hasUnattributed(data), true);
  assert.equal(usage.cellValue(data.rows[1], 'user'), 'unattributed');

  const empty = usage.parseUsageStats(null);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.totals.total, 0);
  assert.equal(usage.hasUnattributed(empty), false);
});

test('broken counters read as zero (never NaN / negative)', () => {
  const data = usage.parseUsageStats({
    group_by: ['agent'],
    rows: [{ agent: 'nini', input: -5, output: '7', cached: null, calls: 1, sessions: 1 }],
    totals: {},
  });
  assert.equal(data.rows[0].input, 0);
  assert.equal(data.rows[0].output, 7);
  assert.equal(data.rows[0].cached, 0);
  assert.equal(data.rows[0].total, 7);
});

test('formatTokenCount groups digits without relying on a locale', () => {
  assert.equal(usage.formatTokenCount(0), '0');
  assert.equal(usage.formatTokenCount(999), '999');
  assert.equal(usage.formatTokenCount(1234567), '1,234,567');
  assert.equal(usage.formatTokenCount(-5), '0');
});

test('copy and component stay token-only — no amount or currency wording', () => {
  // `${` is TypeScript interpolation, not a currency sign.
  const source = readFileSync(componentPath, 'utf8').toLowerCase().replaceAll('${', '');
  for (const banned of ['¥', '$', ' cost', 'price', 'fee', 'amount']) {
    assert.equal(source.includes(banned), false, `panel must not mention ${banned.trim()}`);
  }
  // Unsupported copy exists in both languages (old daemon fallback).
  const i18n = readFileSync(i18nPath, 'utf8');
  assert.match(i18n, /'settings\.usage\.unsupported'/);
  assert.match(i18n, /此服务不支持用量统计/);
  assert.match(i18n, /This service does not support usage stats/);
  // And the panel is actually reachable from the settings service section.
  const page = readFileSync(path.join(webDir, 'src', 'components', 'SettingsPage.tsx'), 'utf8');
  assert.match(page, /<UsageStatsPanel \/>/);
  assert.match(readFileSync(componentPath, 'utf8'), /data-testid="settings-usage"/);
});
