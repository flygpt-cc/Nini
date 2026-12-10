#!/usr/bin/env node
/**
 * Markdown rendering for the `bench/run.mjs` results.
 *
 * Kept separate so the numbers and their presentation can be read (and
 * reviewed) independently: `run.mjs` only *measures*, this file only *judges*
 * against the design's thresholds and prints the table.
 */

/**
 * Design thresholds, in ms. `null` = record only (no acceptance number).
 *
 * `cold open` is the design's prose target ("<1 s"), not a hard gate — it is
 * shown as a verdict anyway because a cold open that takes seconds is a bug.
 *
 * `fanout` is split in two on purpose (see the notes printed by `run.mjs`):
 *   - `fanout broadcast (20 subs, no spec change)` is what "one broadcast ≤ 1 ms"
 *     is actually about — 20 subscribers whose narrow spec is untouched, so no
 *     `select()` runs at all;
 *   - `fanout via full re-select (20x)` is the current implementation's cost and
 *     has **no absolute threshold**: `run.mjs` sets it to
 *     `20 × p95(select transcript) × 1.5` per implementation, because a row that
 *     is twenty selects by construction can only be judged as a ratio.
 */
export const THRESHOLDS = Object.freeze({
  'loadSession (1 session)': 50,
  'select transcript (limit 100)': 15,
  'select sessions (200 rows)': 15,
  'apply one frame (part.delta)': 0.3,
  'fanout broadcast (20 subs, no spec change)': 1,
  'insert part (1 row put)': null,
  'cold open (open + first loadSession)': 1_000,
});

/** `null` threshold means "recorded, no verdict". */
export function verdict(p95, target) {
  if (target === null || target === undefined) return '记录';
  if (p95 === undefined || p95 === null) return 'n/a';
  if (p95 <= target) return '✅';
  return `❌ ×${(p95 / target).toFixed(p95 / target >= 10 ? 0 : 1)}`;
}

/** Adaptive decimal places so µs-scale rows stay readable next to second-scale ones. */
export function num(x) {
  if (x === undefined || x === null || Number.isNaN(x)) return '—';
  if (x < 0.001) return x.toExponential(1);
  if (x < 1) return x.toFixed(3);
  if (x < 10) return x.toFixed(2);
  if (x < 1_000) return x.toFixed(1);
  return x.toFixed(0);
}

export function bytes(n) {
  if (n < 1_024) return `${n} B`;
  if (n < 1_024 ** 2) return `${(n / 1_024).toFixed(1)} KB`;
  return `${(n / 1_024 ** 2).toFixed(1)} MB`;
}

/**
 * @param {Array<{metric:string, impl:string, samples:number, p50:number, p95:number,
 *                p99:number, max:number, target:number|null}>} rows
 */
export function renderTable(rows) {
  const lines = [
    '| 指标 | 实现 | 采样数 | p50 | p95 | p99 | max | 阈值 (ms) | 是否达标 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  ];
  for (const row of rows) {
    const target = row.target === null || row.target === undefined ? '—' : num(row.target);
    lines.push(
      `| ${row.metric} | ${row.impl} | ${row.samples} | ${num(row.p50)} | ${num(row.p95)} | ${num(
        row.p99,
      )} | ${num(row.max)} | ${target} | ${verdict(row.p95, row.target)} |`,
    );
  }
  return lines.join('\n');
}

/** Rows whose **p95** misses a real (non-null) threshold, with the miss factor. */
export function failures(rows) {
  return rows
    .filter((row) => row.target !== null && row.target !== undefined && row.p95 > row.target)
    .map((row) => ({
      metric: row.metric,
      impl: row.impl,
      p95: row.p95,
      target: row.target,
      factor: row.p95 / row.target,
      over: row.p95 - row.target,
    }))
    .sort((a, b) => b.factor - a.factor);
}
