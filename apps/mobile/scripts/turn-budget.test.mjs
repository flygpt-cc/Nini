#!/usr/bin/env node
/**
 * Contract §34 — the phone's remaining-budget bar (pure rules + reducer + wiring).
 *
 *   node apps/mobile/scripts/turn-budget.test.mjs
 *
 * What must hold:
 *
 *   1. `/api/info` budget fields are read flat first, then `turn{...}`; a
 *      daemon without them returns `null` → the bar hides (no invented number);
 *   2. `message.completed` usage accumulates per current turn in the reducer
 *      (`max(0, input_tokens - cached_tokens) + output_tokens`), a new user
 *      message resets it, and a replay/reconnect does not double-count;
 *   3. `turn.checkpoint.tokens_used` / `elapsed_ms` calibrate the whole-turn
 *      totals (larger wins); live elapsed = `now - turn.started`;
 *   4. remaining / ratio clamp at zero when over budget;
 *   5. zh + en copy for remaining tokens / time and auto-continue on/off;
 *   6. wiring: `ChatScreen` renders `TurnBudgetBar`, which hides itself when
 *      there is no budget; `/api/info` is read into `StoreValue.turnBudget`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const repoRoot = path.resolve(mobileDir, '../..');
const srcDir = path.join(mobileDir, 'src');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-turn-budget-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(srcDir, 'sessions/turn-budget.ts'),
    path.join(srcDir, 'store/checkpoints.ts'),
    path.join(srcDir, 'store/reducer.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

// The reducer only reads `PROTOCOL_VERSION` / `SEQ_SHARED_FRAMES` from the SDK.
const sdkDir = path.join(outDir, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkDir, { recursive: true });
writeFileSync(
  path.join(sdkDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

const budget = await import(
  pathToFileURL(path.join(outDir, 'sessions/turn-budget.js')).href
);
const { applyEvent, dropSession, initialChatState } = await import(
  pathToFileURL(path.join(outDir, 'store/reducer.js')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

const {
  autoContinueLabel,
  budgetFromServer,
  compactTokens,
  currentTurnUsageTokens,
  secondsLabel,
  tokensLabel,
  turnBudgetSnapshot,
  turnTokenCharge,
} = budget;

/* ----------------------------------------------------------- 1. parse info */

test('1. budget fields are read flat first, then nested; an old daemon hides the bar', () => {
  assert.deepEqual(
    budgetFromServer({
      turn_budget_tokens: 400_000,
      turn_budget_seconds: 1800,
      auto_continue_on_budget: true,
      max_iterations: 32,
      max_auto_continues: 3,
    }),
    {
      tokens: 400_000,
      seconds: 1800,
      autoContinue: true,
      maxIterations: 32,
      maxAutoContinues: 3,
    },
  );
  assert.deepEqual(
    budgetFromServer({
      turn: { budget_tokens: 500_000, budget_seconds: 900, auto_continue_on_budget: false },
    }),
    {
      tokens: 500_000,
      seconds: 900,
      autoContinue: false,
      maxIterations: null,
      maxAutoContinues: null,
    },
  );
  assert.equal(budgetFromServer(null), null);
  assert.equal(budgetFromServer({}), null);
  assert.equal(
    budgetFromServer({
      turn_budget_tokens: null,
      turn_budget_seconds: null,
      auto_continue_on_budget: null,
    }),
    null,
  );
  assert.equal(budgetFromServer({ turn_budget_tokens: 0 }), null);
});

/* --------------------------------------------------------- 2. charge formula */

test('2. a step charges max(0, input - cached) + output', () => {
  assert.equal(turnTokenCharge({ input_tokens: 1000, cached_tokens: 600, output_tokens: 50 }), 450);
  assert.equal(turnTokenCharge({ input_tokens: 100, cached_tokens: 300, output_tokens: 20 }), 20);
  assert.equal(turnTokenCharge(undefined), 0);
});

/* ------------------------------------------------------- 3. snapshot maths */

const BUDGET = {
  tokens: 400_000,
  seconds: 1800,
  autoContinue: false,
  maxIterations: 32,
  maxAutoContinues: 3,
};

test('3. checkpoint totals calibrate the sum; live elapsed = now - turn start', () => {
  const snapshot = turnBudgetSnapshot({
    budget: BUDGET,
    usageTokens: 50_000,
    checkpointTokens: 80_000,
    checkpointElapsedMs: 20_000,
    turnStartedMs: 1_000_000,
    nowMs: 1_030_000,
  });
  assert.equal(snapshot.tokens.used, 80_000);
  assert.equal(snapshot.tokens.remaining, 320_000);
  assert.equal(snapshot.seconds.usedMs, 30_000);
  assert.equal(snapshot.seconds.remainingMs, 1_800_000 - 30_000);
  assert.equal(snapshot.autoContinue, false);
});

test('4. remaining clamps at zero when over budget', () => {
  const snapshot = turnBudgetSnapshot({
    budget: BUDGET,
    usageTokens: 450_000,
    checkpointElapsedMs: 2_500_000,
    turnStartedMs: 0,
    nowMs: 1000,
  });
  assert.equal(snapshot.tokens.remaining, 0);
  assert.equal(snapshot.tokens.ratio, 1);
  assert.equal(snapshot.seconds.remainingMs, 0);
  assert.equal(snapshot.seconds.ratio, 1);
  assert.equal(turnBudgetSnapshot({ budget: null }), null);
});

test('4b. current-turn usage falls back to message rows when the counter is absent', () => {
  const messages = [
    { id: 'u', role: 'user', created_at: '2026-12-24T00:00:00.000Z' },
    {
      id: 'a',
      role: 'assistant',
      data: { usage: { input_tokens: 1000, cached_tokens: 400, output_tokens: 50 } },
    },
  ];
  assert.equal(currentTurnUsageTokens(messages, 'u'), 650);
  assert.equal(turnTokenCharge({ input_tokens: 10, output_tokens: 5 }), 15);
});

/* ---------------------------------------------------- 5. reducer turnUsage */

const SESSION = 'ses_budget';

function stateWithSession() {
  const base = initialChatState;
  return {
    ...base,
    sessions: {
      [SESSION]: { id: SESSION, title: 't', cwd: '/tmp', model: 'm', status: 'idle' },
    },
    turnKey: {},
    checkpoints: {},
    turnUsage: {},
  };
}

function event(type, data, seq) {
  return { v: 1, seq, ts: '2026-12-24T00:00:00.000Z', type, session: SESSION, data };
}

test('5. message.completed usage accumulates per turn; a new user message resets it', () => {
  let state = stateWithSession();
  state = applyEvent(state, event('message.created', {
    message: { id: 'u1', session: SESSION, role: 'user', created_at: '2026-12-24T00:00:00.000Z' },
  }, 1));
  assert.deepEqual(state.turnUsage[SESSION], { turnKey: 'u1', tokens: 0 });

  state = applyEvent(state, event('message.completed', {
    message_id: 'a1',
    usage: { input_tokens: 10_000, cached_tokens: 7_000, output_tokens: 500 },
  }, 2));
  assert.equal(state.turnUsage[SESSION].tokens, 3500);

  // A second step in the same turn adds to the same counter.
  state = applyEvent(state, event('message.completed', {
    message_id: 'a2',
    usage: { input_tokens: 20_000, cached_tokens: 15_000, output_tokens: 800 },
  }, 3));
  assert.equal(state.turnUsage[SESSION].tokens, 3500 + 5800);

  // A replayed frame (seq <= lastSeq) is dropped — no double count.
  const replayed = applyEvent(state, event('message.completed', {
    message_id: 'a2',
    usage: { input_tokens: 20_000, cached_tokens: 15_000, output_tokens: 800 },
  }, 3));
  assert.equal(replayed.turnUsage[SESSION].tokens, 3500 + 5800);

  // A new user message opens a new turn: the counter restarts at 0.
  state = applyEvent(state, event('message.created', {
    message: { id: 'u2', session: SESSION, role: 'user', created_at: '2026-12-24T00:05:00.000Z' },
  }, 4));
  assert.deepEqual(state.turnUsage[SESSION], { turnKey: 'u2', tokens: 0 });

  // Deleting the session drops the counter with it.
  const dropped = dropSession(state, SESSION);
  assert.equal(SESSION in dropped.turnUsage, false);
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
  assert.equal(t('mobile.turnBudget.aria'), '本回合预算');
  setLang('en');
  assert.equal(tokensLabel(snapshot.tokens), '320k / 400k tokens left');
  assert.equal(secondsLabel(snapshot.seconds), '18 min / 30 min left');
  assert.equal(autoContinueLabel(true), 'Auto-continue: on');
  assert.equal(autoContinueLabel(false), 'Auto-continue: off');
  setLang('zh');
  assert.equal(compactTokens(402_113), '402k');
  assert.equal(compactTokens(1_200_000), '1.2M');
});

/* ------------------------------------------------------------ 7. the wiring */

test('7. ChatScreen renders the bar; StoreProvider mirrors /api/info.turnBudget', () => {
  const chatScreen = readFileSync(path.join(srcDir, 'screens/ChatScreen.tsx'), 'utf8');
  assert.match(chatScreen, /import \{ TurnBudgetBar \} from '\.\.\/components\/TurnBudgetBar';/);
  assert.match(chatScreen, /<TurnBudgetBar sessionId=\{sessionId\} \/>/);
  // T1382: the header carries no TurnStatus slogan; the running pill + composer
  // stop stay where they were.
  assert.ok(!chatScreen.includes('<TurnStatus'), 'no header TurnStatus on the phone');
  const bar = readFileSync(path.join(srcDir, 'components/TurnBudgetBar.tsx'), 'utf8');
  assert.match(bar, /if \(!snapshot\) return null;/);
  assert.match(bar, /testID="turn-budget"/);
  const provider = readFileSync(path.join(srcDir, 'store/StoreProvider.tsx'), 'utf8');
  assert.match(provider, /setTurnBudget\(budgetFromServer\(info\)\)/);
  assert.match(provider, /turnBudget: TurnBudget \| null;/);
});
