#!/usr/bin/env node
/**
 * T1181 — `runner.expect(EXPECTED_CHECKS)` self-check tests.
 *
 * The e2e scripts declare an assertion count; `summary()` adds a failure when
 * the count that actually ran differs (or when no declaration exists while the
 * suite sets `NINI_E2E_EXPECT_CHECKS=1`). These tests pin the failure modes
 * without launching Chrome.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createRunner } from './lib/e2e-harness.mjs';

test('declared count matches: summary reports 0 failures', () => {
  const runner = createRunner().expect(2);
  runner.check('a', true);
  runner.check('b', true);
  assert.equal(runner.summary('t1181-ok'), 0);
});

test('a removed check fails the run (declared N, ran N-1)', () => {
  const runner = createRunner().expect(2);
  runner.check('a', true);
  assert.equal(runner.summary('t1181-missing'), 1);
});

test('missing declaration fails when the suite asks for one (NINI_E2E_EXPECT_CHECKS=1)', () => {
  const previous = process.env.NINI_E2E_EXPECT_CHECKS;
  process.env.NINI_E2E_EXPECT_CHECKS = '1';
  try {
    const runner = createRunner();
    runner.check('a', true);
    assert.equal(runner.summary('t1181-undeclared'), 1);
    // Without the env flag capture/one-off runners stay usable.
    process.env.NINI_E2E_EXPECT_CHECKS = '';
    const free = createRunner();
    free.check('a', true);
    assert.equal(free.summary('t1181-free'), 0);
  } finally {
    if (previous === undefined) delete process.env.NINI_E2E_EXPECT_CHECKS;
    else process.env.NINI_E2E_EXPECT_CHECKS = previous;
  }
});
