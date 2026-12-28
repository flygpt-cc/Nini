#!/usr/bin/env node
/**
 * Contract §34 — the current turn's remaining budget bar (pure rules + wiring).
 *
 *   node apps/web/scripts/turn-budget.test.mjs
 *
 * What must hold:
 *
 *   1. `/api/info` budget fields are read flat first, then from `turn{...}`;
 *      a daemon without them (stub / old service / pure external adapter)
 *      returns `null` → the bar hides (no invented number);
 *   2. a step charges `max(0, input_tokens - cached_tokens) + output_tokens`
 *      (cached prompt tokens are free; cached > input clamps at 0);
 *   3. only the current turn is summed — messages before the opening user
 *      message (`turnKey`) never count;
 *   4. `turn.checkpoint.tokens_used` / `elapsed_ms` calibrate the whole-turn
 *      totals (the larger wins), live elapsed = `now - turn.started`;
 *   5. remaining / ratio are clamped (`0` left when over budget);
 *   6. remaining-token / time labels + auto-continue on/off exist in zh + en;
 *   7. wiring: `ChatView` renders `TurnBudgetBar` in the composer dock while
 *      keeping the T1382 chrome (no header TurnStatus / header stop button),
 *      and the bar's component hides itself when `budgetFromServer` is null.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');
const read = (...segments) => readFileSync(path.join(SRC, ...segments), 'utf8');

const build = await compileForNode([path.join(SRC, 'lib/turnBudget.ts')], 'nini-turn-budget-');
const {
  autoContinueLabel,
  budgetFromServer,
  compactTokens,
  currentTurnUsageTokens,
  secondsLabel,
  tokensLabel,
  turnBudgetSnapshot,
  turnStartedAtMs,
  turnTokenCharge,
} = await build.load('lib/turnBudget.js');
const { setLang, t } = await import(
  new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href
);
test.after(() => build.cleanup());

/* ----------------------------------------------------------- 1. parse info */

test('1. budget fields are read flat first, then from the nested turn object', () => {
  const flat = budgetFromServer({
    turn_budget_tokens: 400_000,
    turn_budget_seconds: 1800,
    auto_continue_on_budget: true,
    max_iterations: 32,
    max_auto_continues: 3,
  });
  assert.deepEqual(flat, {
    tokens: 400_000,
    seconds: 1800,
    autoContinue: true,
    maxIterations: 32,
    maxAutoContinues: 3,
  });

  const nested = budgetFromServer({
    turn: {
      budget_tokens: 500_000,
      budget_seconds: 900,
      auto_continue_on_budget: false,
      steps: 12,
      max_auto_continues: 2,
    },
  });
  assert.deepEqual(nested, {
    tokens: 500_000,
    seconds: 900,
    autoContinue: false,
    maxIterations: 12,
    maxAutoContinues: 2,
  });
});

test('1b. an old daemon / stub / pure adapter (all null or absent) hides the bar', () => {
  assert.equal(budgetFromServer(null), null);
  assert.equal(budgetFromServer({}), null);
  assert.equal(
    budgetFromServer({
      turn_budget_tokens: null,
      turn_budget_seconds: null,
      auto_continue_on_budget: null,
      turn: { steps: null, max_auto_continues: null, budget_seconds: null, budget_tokens: null },
    }),
    null,
  );
  // 0 / negative are not usable budgets either — never divide by zero.
  assert.equal(budgetFromServer({ turn_budget_tokens: 0, turn_budget_seconds: -1 }), null);
  // The switch alone is still something to show (`auto_continue_on_budget`).
  assert.deepEqual(budgetFromServer({ auto_continue_on_budget: false }), {
    tokens: null,
    seconds: null,
    autoContinue: false,
    maxIterations: null,
    maxAutoContinues: null,
  });
});

/* --------------------------------------------------------- 2. charge formula */

test('2. a step charges max(0, input - cached) + output', () => {
  assert.equal(turnTokenCharge({ input_tokens: 1000, cached_tokens: 600, output_tokens: 50 }), 450);
  assert.equal(turnTokenCharge({ input_tokens: 100, cached_tokens: 0, output_tokens: 20 }), 120);
  assert.equal(turnTokenCharge({ input_tokens: 100, cached_tokens: 300, output_tokens: 20 }), 20);
  assert.equal(turnTokenCharge({ input_tokens: 100, output_tokens: 10 }), 110);
  assert.equal(turnTokenCharge(undefined), 0);
  assert.equal(turnTokenCharge(null), 0);
});

/* -------------------------------------------------------- 3. current turn only */

const MESSAGES = [
  {
    id: 'u_old',
    role: 'user',
    created_at: '2026-12-24T00:00:00.000Z',
  },
  {
    id: 'a_old',
    role: 'assistant',
    created_at: '2026-12-24T00:00:01.000Z',
    usage: { input_tokens: 1000, cached_tokens: 0, output_tokens: 100 },
  },
  { id: 'u_now', role: 'user', created_at: '2026-12-24T00:10:00.000Z' },
  {
    id: 'a_1',
    role: 'assistant',
    created_at: '2026-12-24T00:10:02.000Z',
    usage: { input_tokens: 20_000, cached_tokens: 15_000, output_tokens: 500 },
  },
  {
    id: 'a_2',
    role: 'assistant',
    created_at: '2026-12-24T00:10:05.000Z',
    data: { usage: { input_tokens: 30_000, cached_tokens: 25_000, output_tokens: 800 } },
  },
];

test('3. only messages after the opening user message count for the current turn', () => {
  assert.equal(currentTurnUsageTokens(MESSAGES, 'u_now'), 5000 + 500 + 5000 + 800);
  // Hydrated history without a turnKey still uses the newest user message.
  assert.equal(currentTurnUsageTokens(MESSAGES, undefined), 11_300);
  // Nothing after a user message → 0 (no invented usage).
  assert.equal(currentTurnUsageTokens([{ id: 'u', role: 'user' }], 'u'), 0);
  // Empty list → 0.
  assert.equal(currentTurnUsageTokens([], undefined), 0);
  // A steer row is not a new turn opener.
  const withSteer = [
    { id: 'u_now', role: 'user' },
    {
      id: 'a_1',
      role: 'assistant',
      usage: { input_tokens: 1000, cached_tokens: 0, output_tokens: 10 },
    },
    { id: 's_1', role: 'user', data: { steer_of: 'u_now' } },
    {
      id: 'a_2',
      role: 'assistant',
      usage: { input_tokens: 2000, cached_tokens: 0, output_tokens: 20 },
    },
  ];
  assert.equal(currentTurnUsageTokens(withSteer, undefined), 1010 + 2020);
});

test('3b. the turn start timestamp comes from the opening user message', () => {
  assert.equal(turnStartedAtMs(MESSAGES, 'u_now'), Date.parse('2026-12-24T00:10:00.000Z'));
  assert.equal(turnStartedAtMs([], undefined), null);
});

/* ------------------------------------------------------- 4/5. snapshot maths */

const BUDGET = {
  tokens: 400_000,
  seconds: 1800,
  autoContinue: true,
  maxIterations: 32,
  maxAutoContinues: 3,
};

test('4. checkpoint totals calibrate the local sum; live time calibrates elapsed', () => {
  const start = Date.parse('2026-12-24T00:00:00.000Z');
  const snapshot = turnBudgetSnapshot({
    budget: BUDGET,
    usageTokens: 50_000,
    checkpointTokens: 80_000, // engine saw more than the locally summed steps
    checkpointElapsedMs: 20_000,
    turnStartedMs: start,
    nowMs: start + 30_000,
  });
  assert.equal(snapshot.tokens.used, 80_000);
  assert.equal(snapshot.tokens.remaining, 320_000);
  assert.equal(snapshot.tokens.ratio, 80_000 / 400_000);
  assert.equal(snapshot.seconds.usedMs, 30_000);
  assert.equal(snapshot.seconds.remainingMs, 1_800_000 - 30_000);
  assert.equal(snapshot.autoContinue, true);
});

test('5. remaining and ratio clamp at empty; a local sum beats a stale checkpoint', () => {
  const snapshot = turnBudgetSnapshot({
    budget: BUDGET,
    usageTokens: 450_000,
    checkpointTokens: 100_000,
    checkpointElapsedMs: 2_500_000,
    turnStartedMs: 0,
    nowMs: 1_000,
  });
  assert.equal(snapshot.tokens.used, 450_000);
  assert.equal(snapshot.tokens.remaining, 0);
  assert.equal(snapshot.tokens.ratio, 1);
  assert.equal(snapshot.seconds.remainingMs, 0);
  assert.equal(snapshot.seconds.ratio, 1);
  assert.equal(turnBudgetSnapshot({ budget: null, usageTokens: 10 }), null);
});

/* ------------------------------------------------------------- 6. the copy */

test('6. zh/en copy: remaining tokens / time and auto-continue on/off', () => {
  const snapshot = turnBudgetSnapshot({
    budget: BUDGET,
    usageTokens: 80_000,
    checkpointElapsedMs: 12 * 60 * 1000,
  });
  setLang('zh');
  assert.equal(tokensLabel(snapshot.tokens), '剩余 320k / 400k tokens');
  assert.equal(secondsLabel(snapshot.seconds), '剩余 18 分钟 / 30 分钟');
  assert.equal(autoContinueLabel(true), '自动继续：开');
  assert.equal(autoContinueLabel(false), '自动继续：关');
  assert.equal(autoContinueLabel(null), '');
  setLang('en');
  assert.equal(tokensLabel(snapshot.tokens), '320k / 400k tokens left');
  assert.equal(secondsLabel(snapshot.seconds), '18 min / 30 min left');
  assert.equal(autoContinueLabel(true), 'Auto-continue: on');
  assert.equal(autoContinueLabel(false), 'Auto-continue: off');
  setLang('zh');
  assert.equal(compactTokens(402_113), '402k');
  assert.equal(compactTokens(1_200_000), '1.2M');
  assert.equal(t('turn.budget.aria'), '本回合预算');
});

/* ------------------------------------------------------------ 7. the wiring */

test('7. ChatView renders the budget bar in the dock and keeps the T1382 chrome', () => {
  const chatView = read('components', 'ChatView.tsx');
  assert.match(chatView, /import \{ TurnBudgetBar \} from '\.\/TurnBudgetBar';/);
  assert.match(chatView, /<TurnBudgetBar sessionId=\{session\.id\} \/>/);
  const dockAt = chatView.lastIndexOf('<ComposerDock>');
  const barAt = chatView.indexOf('<TurnBudgetBar');
  const composerAt = chatView.lastIndexOf('<Composer />');
  assert.ok(
    dockAt >= 0 && barAt > dockAt && composerAt > barAt,
    'bar lives in the dock, above the composer',
  );
  // T1382: the head no longer paints TurnStatus or a stop button.
  assert.ok(!chatView.includes('<TurnStatus'), 'no header TurnStatus');
  assert.ok(!chatView.includes('head-stop'), 'no header stop button');

  const bar = read('components', 'TurnBudgetBar.tsx');
  assert.match(bar, /if \(!snapshot\) return null;/);
  assert.match(bar, /data-turn-budget="1"/);
  assert.match(bar, /data-auto-continue=\{snapshot\.autoContinue \? '1' : '0'\}/);
  const css = read('index.css');
  assert.match(css, /\.turn-budget\s*\{/);
});
