#!/usr/bin/env node
/**
 * T1182 — `SKIP_ALLOW` matching is not substring matching any more.
 *
 *   node apps/web/scripts/skip-allow.test.mjs
 *
 * T1150 matched with `name.includes(entry.match)`: the measured names in
 * `e2e-drawer.mjs` show that `'390'` would release 4 assertions and `'hover'`
 * would release 4 (one of them at 1024). Now every entry names an exact
 * `script` and an exact `assertion` (or a ≥12-char prefix ending in `*`), every
 * matching entry is returned so the summary can print all of them, and the old
 * substring field is rejected by validation.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MIN_PREFIX_LENGTH,
  resolveSkip,
  skipAllowed,
  validateSkipAllow,
} from './lib/skip-allow.mjs';

const SCRIPT = 'e2e-drawer.mjs';
const SKIP_NAMES = [
  '390（鼠标）命中 hover:hover 媒体查询',
  '390（鼠标）未 hover：列表没有任何 ⋯',
  '390（鼠标）hover 一行：只有该行出现 ⋯',
  '390（鼠标）键盘 focus 也显示该行 ⋯',
  '1024 行尾唯一入口 ⋯ hover 才出现（默认 0 → hover >0）',
];

test('the old substring match would have released a whole batch (measured)', () => {
  assert.deepEqual(
    SKIP_NAMES.filter((name) => name.includes('390')),
    SKIP_NAMES.slice(0, 4),
    "match: '390' would allow 4 assertions",
  );
  assert.deepEqual(
    SKIP_NAMES.filter((name) => name.includes('hover')),
    [SKIP_NAMES[0], SKIP_NAMES[1], SKIP_NAMES[2], SKIP_NAMES[4]],
    "match: 'hover' would allow 4 assertions (including the 1024 one)",
  );
  // The extreme case: one character matches every skip name in the script.
  assert.equal(
    SKIP_NAMES.filter((name) => name.includes('0')).length,
    SKIP_NAMES.length,
    "match: '0' would allow all 5 assertions — a wide match really can blank the list",
  );
});

test('new schema: exact script + exact assertion matches one by one', () => {
  const entries = [
    {
      script: SCRIPT,
      assertion: SKIP_NAMES[0],
      reason: 'r',
      proof: 'p',
      review: '2099-01-01',
    },
    {
      script: SCRIPT,
      assertion: SKIP_NAMES[1],
      reason: 'r',
      proof: 'p',
      review: '2099-01-01',
    },
  ];
  assert.equal(resolveSkip(entries, SCRIPT, SKIP_NAMES[0]).length, 1);
  assert.equal(resolveSkip(entries, SCRIPT, SKIP_NAMES[2]).length, 0);
  // Script is exact too: same assertion name under another script does not match.
  assert.equal(resolveSkip(entries, 'e2e-other.mjs', SKIP_NAMES[0]).length, 0);
  // A wide string is not a substring wildcard any more.
  assert.equal(
    resolveSkip([{ script: SCRIPT, assertion: '390' }], SCRIPT, SKIP_NAMES[0]).length,
    0,
  );
});

test('prefix match requires a meaningful prefix (≥12 chars); wide prefixes are rejected', () => {
  const prefix = SKIP_NAMES[4].slice(0, 20);
  assert.ok(prefix.length >= MIN_PREFIX_LENGTH);
  assert.equal(
    resolveSkip([{ script: SCRIPT, assertion: `${prefix}*` }], SCRIPT, SKIP_NAMES[4]).length,
    1,
  );
  assert.equal(
    resolveSkip([{ script: SCRIPT, assertion: '390*' }], SCRIPT, SKIP_NAMES[0]).length,
    0,
    'a short prefix would be the old wide match in disguise',
  );
  const problems = validateSkipAllow(
    [
      {
        script: SCRIPT,
        assertion: '390*',
        reason: 'x',
        proof: 'y',
        review: '2099-01-01',
      },
    ],
    [SCRIPT],
    '2026-12-18',
  );
  assert.ok(problems.some((line) => line.includes('prefix assertion needs')));
});

test('validation: every match is resolvable; stale entries fail; old `match` is rejected', () => {
  const today = '2026-12-18';
  const good = {
    script: SCRIPT,
    assertion: SKIP_NAMES[0],
    reason: 'platform gap',
    proof: 'measurement',
    review: '2027-01-01',
  };
  assert.deepEqual(validateSkipAllow([good], [SCRIPT], today), []);
  assert.equal(skipAllowed(resolveSkip([good], SCRIPT, SKIP_NAMES[0]), today), true);

  const stale = { ...good, review: '2026-12-01' };
  assert.ok(validateSkipAllow([stale], [SCRIPT], today).some((line) => line.includes('stale')));
  assert.equal(skipAllowed(resolveSkip([stale], SCRIPT, SKIP_NAMES[0]), today), false);

  const oldShape = {
    script: SCRIPT,
    match: '390',
    reason: 'x',
    proof: 'y',
    review: '2027-01-01',
  };
  assert.ok(
    validateSkipAllow([oldShape], [SCRIPT], today).some((line) =>
      line.includes('substring field is gone'),
    ),
  );
  const two = [good, { ...good, assertion: SKIP_NAMES[1] }, { ...good, assertion: SKIP_NAMES[0] }];
  assert.ok(validateSkipAllow(two, [SCRIPT], today).some((line) => line.includes('duplicate')));
  const unknownScript = { ...good, script: 'e2e-nope.mjs' };
  assert.ok(
    validateSkipAllow([unknownScript], [SCRIPT], today).some((line) =>
      line.includes('is in no tier'),
    ),
  );
});

test('resolveSkip returns ALL matching entries (T1182 C: visible is the constraint)', () => {
  const entries = [
    {
      script: SCRIPT,
      assertion: SKIP_NAMES[4].slice(0, 20) + '*',
      reason: 'r1',
      proof: 'p1',
      review: '2099-01-01',
    },
    {
      script: SCRIPT,
      assertion: SKIP_NAMES[4],
      reason: 'r2',
      proof: 'p2',
      review: '2099-01-01',
    },
  ];
  assert.equal(resolveSkip(entries, SCRIPT, SKIP_NAMES[4]).length, 2);
});
