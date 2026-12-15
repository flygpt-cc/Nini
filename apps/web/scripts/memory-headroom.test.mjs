#!/usr/bin/env node
/**
 * T781 — the e2e swap gate is a *predictable path*, not just a wall.
 *
 *   node apps/web/scripts/memory-headroom.test.mjs
 *
 * The gate refuses headless Chrome when swap is nearly full (to avoid the
 * kernel killing the user's own browser). It must:
 *
 *   1. refuse by default at ≥85% swap and print an actionable hint — current
 *      swap, how much has to be released, how to release it;
 *   2. allow explicitly via `NINI_E2E_ALLOW_HIGH_SWAP=1`, and **log** the
 *      bypass together with the swap numbers at that moment;
 *   3. still pass silently when swap has headroom.
 *
 * `swap` is injected so this test never depends on the machine's real swap and
 * never starts Chrome/network.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { HIGH_SWAP_RATIO, assertMemoryHeadroom } from './lib/e2e-harness.mjs';

const HIGH = { used: 4410, total: 5120 }; // 86% — T781's measured refusal
const LOW = { used: 1000, total: 5120 };

test('default: refuses high swap with current numbers, required release and how to release', () => {
  const writes = [];
  assert.throws(
    () =>
      assertMemoryHeadroom({
        swap: HIGH,
        env: {},
        write: (text) => writes.push(text),
      }),
    (error) => {
      const text = String(error?.message ?? '');
      assert.match(text, /swap 已用 4410M \/ 5120M（86%）/, 'states the current swap');
      assert.match(text, /85%/, 'states the threshold that must be met');
      assert.match(text, /至少释放约 \d+M/, 'states how much swap has to be released');
      assert.match(text, /模拟器\/容器/, 'says how to release it');
      assert.match(text, /NINI_E2E_ALLOW_HIGH_SWAP=1/, 'names the explicit escape hatch');
      return true;
    },
  );
  assert.deepEqual(writes, [], 'a refusal does not print a bypass line');
});

test('explicit allow: passes and logs the bypass with swap at that moment', () => {
  const writes = [];
  assert.doesNotThrow(() =>
    assertMemoryHeadroom({
      swap: HIGH,
      env: { NINI_E2E_ALLOW_HIGH_SWAP: '1' },
      write: (text) => writes.push(text),
    }),
  );
  assert.equal(writes.length, 1, 'the bypass is written to the log');
  assert.match(writes[0], /NINI_E2E_ALLOW_HIGH_SWAP=1/);
  assert.match(writes[0], /4410M \/ 5120M/);
  assert.match(writes[0], /86%/);
});

test('below the threshold: passes silently, with or without the escape hatch', () => {
  for (const env of [{}, { NINI_E2E_ALLOW_HIGH_SWAP: '1' }]) {
    const writes = [];
    assert.doesNotThrow(() =>
      assertMemoryHeadroom({ swap: LOW, env, write: (text) => writes.push(text) }),
    );
    assert.deepEqual(writes, [], 'nothing to bypass when there is headroom');
  }
  assert.equal(HIGH_SWAP_RATIO, 0.85);
});

test('unknown swap (non-macOS / unreadable sysctl) does not block e2e', () => {
  const writes = [];
  assert.doesNotThrow(() =>
    assertMemoryHeadroom({ swap: null, env: {}, write: (text) => writes.push(text) }),
  );
  assert.deepEqual(writes, []);
});
