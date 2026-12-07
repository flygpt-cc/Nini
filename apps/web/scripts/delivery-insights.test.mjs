#!/usr/bin/env node
/**
 * Mid-turn delivery board transforms (no browser, no bundler).
 *
 *   node apps/web/scripts/delivery-insights.test.mjs
 *
 * `src/lib/deliveryInsights.ts` and `src/lib/i18n.ts` are dependency-free, so
 * node's built-in type stripping imports them directly. Pinned here:
 *
 *   1. percentages print with exactly one decimal (`0.044` → `4.4%`);
 *   2. a rate under 20 samples prints 「数据不足（样本 N）」 — never `0.0%`
 *      (both languages), and `value` never leaks through;
 *   3. a fresh install parses to `isDeliveryEmpty` (the whole column collapses
 *      to 「还没有中途投递数据」), while a window with turns but no steers still
 *      renders the cards;
 *   4. `steers_evicted / steered > 3 %` is the warn, from the server flag or
 *      from the value alone (older payloads);
 *   5. the six-count breakdown is complete, ordered and labelled in both
 *      languages;
 *   6. a missing / half-filled / contradictory payload degrades to the empty
 *      board (three states, never a thrown render).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const {
  DELIVERY_MIN_SAMPLE,
  STEER_EVICT_WARN_RATIO,
  deliveryCountRows,
  deliveryInsightsPath,
  deliveryRateCards,
  formatPercent,
  formatSteps,
  isDeliveryEmpty,
  isEvictOverBudget,
  parseDelivery,
  rateText,
} = await import(pathToFileURL(path.join(libDir, 'deliveryInsights.ts')).href);

const { setLang, t } = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

const insufficientCopy = (sample) => t('insights.delivery.insufficient', { n: sample });

const HEALTHY = {
  generated_at: '2026-12-07T08:00:00.000Z',
  window_days: 7,
  counts: {
    steered: 30,
    dropped: { timeout: 4, no_boundary: 1, aborted: 1, failed: 0, user: 1 },
    broken: 3,
    break_failed: 1,
    evicted_total: 2,
    queued_busy: 10,
    turns: 40,
  },
  rates: {
    steer_used: { value: 0.75, insufficient: false, sample: 40 },
    steer_timeout: { value: 0.1081, insufficient: false, sample: 37 },
    steer_evict: { value: 0.0667, insufficient: false, sample: 30 },
    break: { value: 0.075, insufficient: false, sample: 40 },
  },
  step_lag: { p50: 2, p95: 3.75, samples: 12 },
  flags: { steer_evict_over_budget: true, steer_evict_threshold: 0.03 },
};

const FRESH = {
  generated_at: '2026-12-07T08:00:00.000Z',
  window_days: 7,
  counts: {
    steered: 0,
    dropped: { timeout: 0, no_boundary: 0, aborted: 0, failed: 0, user: 0 },
    broken: 0,
    break_failed: 0,
    evicted_total: 0,
    queued_busy: 0,
    turns: 0,
  },
  rates: {
    steer_used: { value: null, insufficient: true, sample: 0 },
    steer_timeout: { value: null, insufficient: true, sample: 0 },
    steer_evict: { value: null, insufficient: true, sample: 0 },
    break: { value: null, insufficient: true, sample: 0 },
  },
  step_lag: { p50: null, p95: null, samples: 0 },
  flags: { steer_evict_over_budget: false, steer_evict_threshold: 0.03 },
};

test('percentages carry exactly one decimal, including zero', () => {
  assert.equal(formatPercent(0.044), '4.4%');
  assert.equal(formatPercent(0.75), '75.0%');
  assert.equal(formatPercent(0), '0.0%');
  assert.equal(formatPercent(1), '100.0%');
  assert.equal(formatPercent(null), '—');
  assert.equal(formatPercent(Number.NaN), '—');
  // A service that sends 1.4 (a percent, not a ratio) is clamped, not printed
  // as 140 %.
  assert.equal(formatPercent(1.4), '100.0%');
  assert.equal(formatSteps(3.75), '3.8');
  assert.equal(formatSteps(null), '—');
});

test('an insufficient rate says 数据不足（样本 N） instead of a number', () => {
  setLang('zh');
  const readable = parseDelivery(HEALTHY).rates.steer_used;
  const tiny = { value: null, insufficient: true, sample: 3 };
  assert.equal(rateText(tiny, insufficientCopy), '数据不足（样本 3）');
  assert.notEqual(rateText(tiny, insufficientCopy), '0.0%');
  // A readable rate prints the percentage.
  assert.equal(rateText(readable, insufficientCopy), '75.0%');

  setLang('en');
  assert.equal(rateText(tiny, insufficientCopy), 'Not enough data (n=3)');
  assert.equal(t('insights.delivery.insufficient', { n: 0 }), 'Not enough data (n=0)');
  setLang('zh');
});

test('a fresh install is empty, a quiet window with turns is not', () => {
  const fresh = parseDelivery(FRESH);
  assert.equal(isDeliveryEmpty(fresh), true);

  // Turns ran, nobody steered: the cards must render (数据不足 / 0 counts),
  // because "nobody steered" is an answer and "nothing happened" is not.
  const quiet = parseDelivery({
    ...FRESH,
    counts: { ...FRESH.counts, turns: 12 },
  });
  assert.equal(isDeliveryEmpty(quiet), false);

  // Only a queued prompt or only a break also counts as data.
  assert.equal(
    isDeliveryEmpty(parseDelivery({ ...FRESH, counts: { ...FRESH.counts, queued_busy: 1 } })),
    false,
  );
  assert.equal(
    isDeliveryEmpty(parseDelivery({ ...FRESH, counts: { ...FRESH.counts, broken: 1 } })),
    false,
  );
});

test('steer evictions above 3% raise the warn, at 3% they do not', () => {
  assert.equal(STEER_EVICT_WARN_RATIO, 0.03);

  const over = parseDelivery(HEALTHY); // 2 / 30 = 6.67 %
  assert.equal(isEvictOverBudget(over), true);
  const card = deliveryRateCards(over).find((item) => item.key === 'steer_evict');
  assert.equal(card.rate.value, 0.0667);
  assert.equal(isEvictOverBudget({ ...over, steerEvictOverBudget: false }), true);

  const atBudget = parseDelivery({
    ...HEALTHY,
    rates: { ...HEALTHY.rates, steer_evict: { value: 0.03, insufficient: false, sample: 30 } },
    flags: { steer_evict_over_budget: false },
  });
  assert.equal(isEvictOverBudget(atBudget), false);

  // Under 20 samples the value is withheld, so nothing can warn.
  const tooFew = parseDelivery({
    ...HEALTHY,
    rates: { ...HEALTHY.rates, steer_evict: { value: null, insufficient: true, sample: 3 } },
    flags: { steer_evict_over_budget: false },
  });
  assert.equal(isEvictOverBudget(tooFew), false);
});

test('the count breakdown renders six labelled rows in board order', () => {
  setLang('zh');
  const rows = deliveryCountRows(parseDelivery(HEALTHY));
  assert.deepEqual(
    rows.map((row) => row.key),
    ['steered', 'queued', 'timeout', 'broken', 'breakFailed', 'evicted'],
  );
  assert.deepEqual(
    rows.map((row) => row.value),
    [30, 10, 4, 3, 1, 2],
  );
  assert.deepEqual(
    rows.map((row) => t(row.labelKey)),
    ['已插话', '转排队', '超时', '打断', '打断失败', '滑出上下文'],
  );
  setLang('en');
  assert.deepEqual(
    rows.map((row) => t(row.labelKey)),
    ['Steered', 'Queued', 'Timed out', 'Broken', 'Break failed', 'Evicted'],
  );
  setLang('zh');

  // Four rate cards, each with both a label and a hint.
  const cards = deliveryRateCards(parseDelivery(HEALTHY));
  assert.deepEqual(
    cards.map((card) => card.key),
    ['steer_used', 'steer_timeout', 'steer_evict', 'break'],
  );
  for (const card of cards) {
    assert.notEqual(t(card.labelKey), card.labelKey);
    assert.notEqual(t(card.hintKey), card.hintKey);
  }
});

test('a missing or contradictory payload degrades to the empty board', () => {
  const absent = parseDelivery(null);
  assert.equal(isDeliveryEmpty(absent), true);
  assert.equal(absent.rates.steer_used.insufficient, true);
  assert.equal(absent.rates.steer_used.sample, 0);
  assert.equal(absent.step_lag.p50, null);

  // Stringly/negative counters fold like the rest of the payload.
  const messy = parseDelivery({
    window_days: '7',
    counts: { steered: '30', dropped: { timeout: -2 }, turns: 40 },
  });
  assert.equal(messy.counts.steered, 30);
  assert.equal(messy.counts.dropped.timeout, 0);
  assert.equal(messy.counts.turns, 40);
  assert.equal(isDeliveryEmpty(messy), false);

  // The server says `insufficient: false` but the sample is 3: the client
  // safety net still withholds the value.
  const liar = parseDelivery({
    rates: { steer_used: { value: 0.9, insufficient: false, sample: 3 } },
  });
  assert.equal(liar.rates.steer_used.insufficient, true);
  assert.equal(liar.rates.steer_used.value, null);
  assert.equal(DELIVERY_MIN_SAMPLE, 20);
});

test('the request path clamps days like the context board', () => {
  assert.equal(deliveryInsightsPath(7), '/api/insights/delivery?days=7');
  assert.equal(deliveryInsightsPath(90), '/api/insights/delivery?days=90');
  assert.equal(deliveryInsightsPath(0), '/api/insights/delivery?days=1');
  assert.equal(deliveryInsightsPath(Number.NaN), '/api/insights/delivery?days=7');
});
