#!/usr/bin/env node
/**
 * `/loop` 托管模式 — 手机端入口、启动确认与停止二次确认。
 *
 *   node apps/mobile/scripts/loop-ui.test.mjs
 *
 * 手机与 Web 同一套语义（设计 §5 / §6.1）：没有能力位就不显示入口；启动必须
 * 勾选风险；停止必须二次确认且只发一次 `DELETE`。手机不新增键位，全部从 chip
 * 打开 sheet。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-loop-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/sessions/loop.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const {
  loopChipText,
  loopEntryVisible,
  loopRoundDividers,
  planLoopStart,
  startLoop,
  stopLoop,
} = await import(pathToFileURL(path.join(outDir, 'sessions', 'loop.js')).href);

function state(extra = {}) {
  return {
    session: 'ses_1',
    goal: 'make the build green',
    phase: 'explore',
    round: 3,
    status: 'running',
    budgets: { rounds: 30 },
    spent: { rounds: 3, no_progress: 0, elapsed_ms: 62_000 },
    rounds: [{ round: 3, phase: 'explore', message: 'm_round3', wall_s: 12 }],
    checks: [{ id: 'c1', state: 'pass' }],
    ...extra,
  };
}

function fakeClient(answer = () => ({ loop: state() })) {
  const calls = [];
  return {
    calls,
    async request(method, requestPath, body) {
      calls.push({ method, path: requestPath, body });
      return answer(method, requestPath, body);
    },
  };
}

/* ------------------------------------------------------------- 6. capability */

test('no `loop` capability renders neither the entry nor the chip', () => {
  assert.equal(loopEntryVisible(undefined), false);
  assert.equal(loopEntryVisible(['projects.list', 'sessions.model']), false);
  assert.equal(loopEntryVisible(['loop']), true);

  const chip = source('src/components/LoopChip.tsx');
  assert.match(chip, /loopEntryVisible\(capabilities\)/);
  assert.match(chip, /if \(!capable\) return null;/);
  // The chip is the leading slot of the composer meta row.
  const screen = source('src/screens/ChatScreen.tsx');
  assert.match(screen, /<LoopChip/);
  assert.match(screen, /leading=/);
});

/* ------------------------------------------------------------------ 7. start */

test('starting without ticking the risk box sends no request', async () => {
  assert.equal(planLoopStart('ses_1', 'goal', false), null);
  assert.equal(planLoopStart('ses_1', '  ', true), null);

  const denied = fakeClient();
  await startLoop(denied, 'ses_1', 'make it green', false);
  assert.equal(denied.calls.length, 0);

  const client = fakeClient();
  const ok = await startLoop(client, 'ses_1', ' make it green ', true);
  assert.equal(ok.sent, true);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'POST');
  assert.equal(client.calls[0].path, '/api/sessions/ses_1/loop');
  assert.deepEqual(client.calls[0].body, { goal: 'make it green', acknowledged: true });
});

/* ----------------------------------------------------------------- 8. stop */

test('stopping needs a second confirmation and sends exactly one DELETE', async () => {
  const client = fakeClient(() => ({}));
  const cancelled = await stopLoop(client, 'ses_1', async () => false);
  assert.equal(cancelled.sent, false);
  assert.equal(client.calls.length, 0);

  const confirmed = await stopLoop(client, 'ses_1', async () => true);
  assert.equal(confirmed.ok, true);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'DELETE');
  assert.equal(client.calls[0].path, '/api/sessions/ses_1/loop');

  const chip = source('src/components/LoopChip.tsx');
  assert.match(chip, /testID="loop-stop"/);
  assert.match(chip, /Alert\.alert/);
});

/* --------------------------------------------- extra: chip + transcript rows */

test('chip folds on a phone width and round dividers never become user rows', () => {
  assert.equal(loopChipText(state(), { narrow: false }), '⏳ 3/30 · 0→1');
  assert.equal(loopChipText(state(), { narrow: true }), '⏳ 3/30');
  const dividers = loopRoundDividers(state());
  assert.equal(dividers[0].text, '第 3 轮 · 0→1 · 12s');
  assert.equal(dividers[0].messageId, 'm_round3');
  assert.equal('role' in dividers[0], false);
  const screen = source('src/screens/ChatScreen.tsx');
  assert.match(screen, /injectLoopDividers\(blocks, loopState\)/);
  assert.match(screen, /item\.kind === 'loop-divider'/);
});
