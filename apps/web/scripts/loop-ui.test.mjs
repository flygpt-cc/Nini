#!/usr/bin/env node
/**
 * `/loop` 托管模式 — 控制台入口、运行态 chip、停止确认与转录分隔。
 *
 *   node apps/web/scripts/loop-ui.test.mjs
 *
 * 设计 §5（用户可见性）与 §6.1（子命令）的硬约束，全部钉在纯模块上：
 *
 *   1. 没有 `loop` 能力位 ⇒ 入口和 chip 都不渲染（老 daemon 不假装）；
 *   2. 启动必须勾选风险；未勾选 ⇒ `planLoopStart` 是 `null`，0 次 POST；
 *   3. chip 文案随 `round / budgets.rounds / phase` 变化，窄屏只留 `⏳ N/M`；
 *   4. 停止必须二次确认；确认后恰好一次 `DELETE`，取消 0 次；
 *   5. 转录分隔线按 `loop.round` 锚到 assistant 消息前，且**不产生用户消息**。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const SRC = path.join(webDir, 'src');

const source = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const build = await compileForNode([path.join(SRC, 'lib', 'loop.ts')], 'nini-loop-ui-');
test.after(() => build.cleanup());
const loop = await build.load('lib/loop.js');
const {
  hasLoopCapability,
  loopChipText,
  loopEntryVisible,
  parseLoopState,
  planLoopAudit,
  planLoopStart,
  loopRoundDividers,
  loopFinishDivider,
  startLoop,
  stopLoop,
} = loop;

function state(extra = {}) {
  return {
    session: 'ses_1',
    goal: 'make the build green',
    phase: 'explore',
    round: 3,
    status: 'running',
    budgets: { rounds: 30, tokens: 3_000_000, wall_s: 14_400 },
    spent: { rounds: 3, no_progress: 0, elapsed_ms: 62_000 },
    rounds: [
      {
        round: 3,
        phase: 'explore',
        message: 'm_round3',
        checks_passed: 4,
        checks_total: 7,
        wall_s: 12,
      },
    ],
    checks: [
      { id: 'c1', state: 'pass' },
      { id: 'c2', state: 'active' },
    ],
    started_at: '2026-12-08T10:00:00Z',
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

/* ------------------------------------------------------------ 1. capability */

test('no `loop` capability renders neither the entry nor the chip', () => {
  assert.equal(hasLoopCapability(null), false);
  assert.equal(hasLoopCapability([]), false);
  assert.equal(hasLoopCapability(['projects.list', 'sessions.model']), false);
  assert.equal(loopEntryVisible(undefined), false);

  // The component must gate on the capability itself (not only on the parent).
  const chip = source('components/LoopChip.tsx');
  assert.match(chip, /loopEntryVisible\(capabilities\)/);
  assert.match(chip, /if \(!capable\) return null;/);
  // And the chip lives at the head of the context row, same row as the others.
  const bar = source('components/ContextBar.tsx');
  assert.match(bar, /<LoopChip \/>/);
  assert.ok(
    bar.indexOf('<LoopChip />') < bar.indexOf('{project && switcher &&'),
    'LoopChip must be the first item in the context bar',
  );
});

/* --------------------------------------------------------------- 2. start */

test('starting without ticking the risk box sends no request', async () => {
  assert.equal(planLoopStart('ses_1', 'goal', false), null);
  assert.equal(planLoopStart('ses_1', '   ', true), null);

  const denied = fakeClient();
  const refused = await startLoop(denied, 'ses_1', 'make it green', false);
  assert.equal(refused.sent, false);
  assert.equal(denied.calls.length, 0);

  const client = fakeClient();
  const ok = await startLoop(client, 'ses_1', '  make it green  ', true);
  assert.equal(ok.sent, true);
  assert.equal(client.calls.length, 1);
  const [call] = client.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.path, '/api/sessions/ses_1/loop');
  assert.deepEqual(call.body, { goal: 'make it green', acknowledged: true });
});

/* ----------------------------------------------------------- 3. chip text */

test('chip text follows round / max_rounds and folds on narrow screens', () => {
  assert.equal(loopChipText(state(), { narrow: false }), '⏳ 3/30 · 0→1');
  assert.equal(loopChipText(state({ round: 7 }), { narrow: false }), '⏳ 7/30 · 0→1');
  assert.equal(
    loopChipText(state({ budgets: { rounds: 12 } }), { narrow: false }),
    '⏳ 3/12 · 0→1',
  );
  assert.equal(loopChipText(state({ phase: 'converge' }), { narrow: false }), '⏳ 3/30 · 1→100');
  assert.equal(loopChipText(state(), { narrow: true }), '⏳ 3/30');
  // A broken payload clamps instead of rendering `3/0`.
  assert.equal(loopChipText(state({ round: 99 }), { narrow: true }), '⏳ 30/30');
});

/* ------------------------------------------------------------- 4. stopping */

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

  // The sheet's stop button only *opens* the dialog; the DELETE is the confirm.
  const chip = source('components/LoopChip.tsx');
  assert.match(chip, /data-testid="loop-stop"/);
  assert.match(chip, /data-testid="loop-stop-confirm"/);
  assert.match(chip, /planLoopStop\(sessionId\)/);
});

/* ------------------------------------------------- 5. transcript dividers */

test('round dividers anchor before assistant messages and never create user rows', () => {
  const dividers = loopRoundDividers(state());
  assert.equal(dividers.length, 1);
  assert.deepEqual(dividers[0], {
    messageId: 'm_round3',
    text: '第 3 轮 · 0→1 · 12s',
    key: 'loop-round-3',
  });
  // Divider entries carry no `role`; the transcript renders them as separators.
  for (const divider of dividers) {
    assert.equal('role' in divider, false);
  }

  const done = loopFinishDivider(
    state({
      status: 'done',
      checks: [
        { id: 'c1', state: 'pass' },
        { id: 'c2', state: 'pass' },
      ],
    }),
  );
  assert.equal(done?.text, '已收工 · 2/2');

  const stopped = loopFinishDivider(state({ status: 'stopped', last_reason: 'no_progress' }));
  assert.equal(stopped?.text, '已停 · 连续 3 轮无进展');

  // The transcript wires them: a separator row before the block, tail line last.
  const view = source('components/ChatView.tsx');
  assert.match(view, /loopRoundDividers\(loopState\)/);
  assert.match(view, /<LoopDivider text=\{loopDivider\} \/>/);
  assert.match(view, /loopFinish && <LoopDivider text=\{loopFinish\.text\} \/>/);
  const divider = source('components/LoopChip.tsx');
  assert.match(divider, /role="separator"/);
  assert.doesNotMatch(divider, /role="user"/);
});

/* ---------------------------------------------------- 6. audit + parse edge */

test('audit request is gated by `loop.audit` and parsing handles `{loop:null}`', () => {
  assert.equal(parseLoopState({ loop: null }), null);
  assert.equal(parseLoopState(null), null);
  const parsed = parseLoopState({ loop: state() });
  assert.equal(parsed.phase, 'explore');
  assert.equal(parsed.budgets.rounds, 30);

  const audit = planLoopAudit('ses_1', { last: 20, round: 3 });
  assert.equal(audit.method, 'GET');
  assert.equal(audit.path, '/api/sessions/ses_1/loop/audit?last=20&round=3');

  const chip = source('components/LoopChip.tsx');
  assert.match(chip, /hasLoopAuditCapability\(capabilities\)/);
});
