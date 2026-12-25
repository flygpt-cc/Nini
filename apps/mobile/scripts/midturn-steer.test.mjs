#!/usr/bin/env node
/**
 * Mid-turn delivery from the phone (ADR-0007 §8 / §4.3) — pure modules driven
 * against a fake §36 service, no device, no renderer.
 *
 *   node apps/mobile/scripts/midturn-steer.test.mjs
 *
 * What must hold:
 *
 *   1. without `prompt.steer` the composer *is today's composer*: tap = send,
 *      long-press = priority, Stop = abort, and the prompt body has no
 *      `delivery` key (byte-identical JSON);
 *   2. with it, a busy tap steers (`delivery:"steer"`) and draws a pending chip;
 *   3. `turn.steered` → 「已插话」; `pending` seconds tick from
 *      `acceptedAt` but the client never invents a timeout;
 *   4. `turn.steer_dropped{queued}` → 「已转排队 · 第 N 位」 with the position;
 *   5. `turn.steer_dropped{discarded}` → 「未送达 · 已撤回」;
 *   6. long-press send forces `delivery:"queue"` and draws no chip;
 *   7. Stop breaks (not aborts) when a draft takes over — the 200 and 202 exits
 *      read differently (§8);
 *   8. `turn.finished.steers_evicted` becomes a details-sheet line only;
 *   9. 撤回 puts the body back and the local mark stops a replay resurrection.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-midturn-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// The reducer needs `PROTOCOL_VERSION` from the SDK at runtime; the tests that
// drive `applyEvent` compile it separately and stub that one export (the
// checkpoint test does the same), because `@nini/sdk-ts` resolves through the
// project `paths` that `--ignoreConfig` drops.
const reducerOut = mkdtempSync(path.join(tmpdir(), 'nini-mobile-midturn-reducer-'));
test.after(() => rmSync(reducerOut, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/store/reducer.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    reducerOut,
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

const sdkDir = path.join(reducerOut, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkDir, { recursive: true });
writeFileSync(
  path.join(sdkDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/api/prompt-queue.ts'),
    path.join(appRoot, 'src/api/session-busy.ts'),
    path.join(appRoot, 'src/queue/state.ts'),
    path.join(appRoot, 'src/store/steers.ts'),
    path.join(appRoot, 'src/composer/delivery.ts'),
    path.join(appRoot, 'src/composer/steer-chip.ts'),
    path.join(appRoot, 'src/composer/state.ts'),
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

const require = createRequire(import.meta.url);
const { sendPromptWithQueue, draftAccepted } = require(path.join(outDir, 'api', 'prompt-queue.js'));
const {
  applySteerPatch,
  retractChip,
  steerPatchFromEvent,
  chipAccepted,
  chipBroken,
  chipFromRow,
  chipsForParent,
  evictedFrom,
  isSteerRow,
  upsertChip,
} = require(path.join(outDir, 'store', 'steers.js'));
const { composerAction, deliveryForAction, steerCapable, stopAction } = require(
  path.join(outDir, 'composer', 'delivery.js'),
);
const { pendingSeconds, steerChipLabel, steerEvictedText } = require(
  path.join(outDir, 'composer', 'steer-chip.js'),
);
const { composerHintKey, composerVisual } = require(path.join(outDir, 'composer', 'state.js'));
const { setLang } = require(path.join(outDir, 'i18n.js'));

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/** A fake client: every request lands in `calls`, handlers answer or throw. */
function fakeService(routes) {
  const calls = [];
  return {
    calls,
    transport: {
      async request(method, pathName, body) {
        calls.push({ method, path: pathName, body });
        const handler = routes[`${method} ${pathName}`] ?? routes['*'];
        if (!handler) throw Object.assign(new Error(`no fake route ${method} ${pathName}`), {});
        return handler(body);
      },
    },
  };
}

const bodyOf = (call) => JSON.stringify(call.body);

/* -------------------------------------------------------- 1. no capability */

test('without prompt.steer: send / long-press / stop and the body are byte-identical', async () => {
  assert.equal(steerCapable(null), false);
  assert.equal(steerCapable(['sessions.pin', 'sessions.rename']), false);
  assert.equal(steerCapable(['prompt.steer']), true);

  // Gestures are today's gestures — no `steer`/`queue`/`break` actions at all.
  assert.equal(composerAction({ capable: false, running: false, hasDraft: true }), 'send');
  assert.equal(
    composerAction({ capable: false, running: false, hasDraft: true, longPress: true }),
    'priority',
  );
  assert.equal(composerAction({ capable: false, running: true, hasDraft: true }), 'abort');
  assert.equal(stopAction({ capable: false, hasDraft: true }), 'abort');

  // Visual ladder unchanged: a running turn is the `■` stop and the `⏎ 停止` hint.
  const visual = composerVisual({ running: true, hasText: true, sendable: true });
  assert.equal(visual.tone, 'stop');
  assert.equal(visual.primary, 'stop');
  assert.equal(
    composerHintKey({ running: true, hasText: true, steer: false }),
    'mobile.composer.hint.stop',
  );

  // The wire body is the pre-§36 body, character for character.
  const client = fakeService({ 'POST /api/sessions/s1/prompt': () => ({ message_id: 'msg_1' }) });
  const outcome = await sendPromptWithQueue(client, 's1', 'hello', {
    queue: true,
    clientRequestId: 'k1',
  });
  assert.equal(outcome.kind, 'sent');
  assert.equal(bodyOf(client.calls[0]), '{"text":"hello","client_request_id":"k1","queue":true}');
  assert.equal('delivery' in client.calls[0].body, false);
});

/* ------------------------------------------------------------ 2. busy tap */

test('a busy tap on send steers the running turn', async () => {
  assert.equal(composerAction({ capable: true, running: true, hasDraft: true }), 'steer');
  // 2026-12-25 收口：steer 动作在线上发 `delivery:"auto"`，由服务端按回合阶段解析。
  assert.equal(deliveryForAction('steer'), 'auto');
  // The slot shows a brand `↵` (not `■`) once there is something to steer with.
  const visual = composerVisual({ running: true, hasText: true, sendable: true, steer: true });
  assert.equal(visual.primary, 'steer');
  assert.equal(visual.tone, 'filled');
  assert.equal(composerHintKey({ running: true, hasText: true, steer: true }), 'mobile.steer.hint');

  const client = fakeService({
    'POST /api/sessions/s1/prompt': () => ({
      message_id: 'msg_st',
      delivered: 'steer',
      delivery_state: 'accepted',
      turn_id: 'msg_turn',
    }),
  });
  const outcome = await sendPromptWithQueue(client, 's1', 'look', {
    clientRequestId: 'k2',
    delivery: 'auto',
  });
  assert.equal(outcome.kind, 'steer');
  assert.equal(outcome.messageId, 'msg_st');
  assert.equal(outcome.turnId, 'msg_turn');
  assert.equal(
    bodyOf(client.calls[0]),
    '{"text":"look","client_request_id":"k2","delivery":"auto"}',
  );
  assert.equal('queue' in client.calls[0].body, false);
  assert.equal(draftAccepted(outcome), true, 'the composer may clear a steered draft');

  const chip = chipAccepted('msg_st', 'msg_turn', 'look', 1_000_000);
  assert.equal(chip.state, 'pending');
  assert.equal(steerChipLabel(chip, 1_000_000), '▸ 已受理 · 等待投递点 (0s)');
});

/* --------------------------------------------------------- 3. consumed chip */

test('turn.steered turns the chip into 已插话 (zh + en)', () => {
  setLang('zh');
  let chips = [chipAccepted('m1', 'turn1', 'change the plan', 1_000_000)];
  chips = applySteerPatch(
    chips,
    steerPatchFromEvent({
      type: 'turn.steered',
      data: { message_id: 'm1', turn_id: 'turn1', step: 7, submitted_step: 6 },
    }),
  );
  assert.equal(chips[0].state, 'consumed');
  assert.equal(chips[0].step, 7, 'the data still carries the step');
  // 2026-12-07: the chip no longer prints which step read it.
  assert.equal(steerChipLabel(chips[0], 1_500_000), '▸ 已插话');

  setLang('en');
  assert.equal(steerChipLabel(chips[0], 1_500_000), '▸ Steered');
  setLang('zh');

  // A late `pending` replay cannot walk a terminal chip backwards.
  chips = applySteerPatch(chips, { messageId: 'm1', state: 'pending' });
  assert.equal(chips[0].state, 'consumed');
});

/* ------------------------------------------------- 4. pending seconds tick */

test('pending seconds tick locally and never become a timeout', () => {
  const chip = chipAccepted('m2', 'turn1', 'also update the README', 1_000_000);
  assert.equal(pendingSeconds(chip, 1_012_400), 12);
  assert.equal(steerChipLabel(chip, 1_012_400), '▸ 已受理 · 等待投递点 (12s)');
  // 200 s later the service still owns the verdict: the chip is still pending,
  // and the copy no longer names the step it will be read after.
  const tools = { ...chip, step: 3 };
  assert.equal(steerChipLabel(tools, 1_200_000), '▸ 已受理 · 等待投递点 (200s)');
  setLang('en');
  assert.equal(steerChipLabel(chip, 1_012_400), '▸ Accepted · waiting for a delivery point (12s)');
  setLang('zh');
});

/* ---------------------------------------------------- 5. steer_dropped queued */

test('turn.steer_dropped{queued} shows 已转排队 · 第 N 位 and keeps the position', () => {
  let chips = [chipAccepted('m3', 'turn1', 'wait for me', 1_000_000)];
  chips = applySteerPatch(
    chips,
    steerPatchFromEvent({
      type: 'turn.steer_dropped',
      data: {
        message_id: 'm3',
        outcome: 'queued',
        reason: 'no_boundary',
        queue_id: 'q_7',
        position: 2,
      },
    }),
  );
  assert.equal(chips[0].state, 'queued');
  assert.equal(chips[0].position, 2);
  assert.equal(chips[0].queueId, 'q_7');
  assert.equal(steerChipLabel(chips[0], 1_000_000), '▸ 已转排队 · 第 2 位');

  // `queued` is not terminal, but a waiting replay must not overwrite it.
  chips = applySteerPatch(chips, { messageId: 'm3', state: 'pending' });
  assert.equal(chips[0].state, 'queued');
});

/* ------------------------------------------------------- 6. discarded */

test('turn.steer_dropped{discarded} shows 未送达 · 已撤回', () => {
  let chips = [chipAccepted('m4', 'turn1', 'never mind', 1_000_000)];
  chips = applySteerPatch(
    chips,
    steerPatchFromEvent({
      type: 'turn.steer_dropped',
      data: { message_id: 'm4', outcome: 'discarded', reason: 'user' },
    }),
  );
  assert.equal(chips[0].state, 'discarded');
  assert.equal(steerChipLabel(chips[0], 2_000_000), '▸ 未送达 · 已撤回');
  // A discarded steer is terminal: a later `pending` row cannot revive it.
  chips = applySteerPatch(chips, { messageId: 'm4', state: 'pending' });
  assert.equal(chips[0].state, 'discarded');
});

/* ------------------------------------------------------ 7. long-press queue */

test('long-press send forces delivery:"queue" and draws no chip', async () => {
  assert.equal(
    composerAction({ capable: true, running: true, hasDraft: true, longPress: true }),
    'queue',
  );
  assert.equal(deliveryForAction('queue'), 'queue');
  // No draft → nothing to queue: the long-press keeps today's inert behaviour.
  assert.equal(
    composerAction({ capable: true, running: true, hasDraft: false, longPress: true }),
    'abort',
  );

  const client = fakeService({
    'POST /api/sessions/s1/prompt': () => ({ queued: true, queue_id: 'q_2', position: 2 }),
  });
  const outcome = await sendPromptWithQueue(client, 's1', 'later', {
    clientRequestId: 'k3',
    delivery: 'queue',
  });
  assert.equal(outcome.kind, 'queued');
  assert.equal(outcome.position, 2);
  assert.equal(
    bodyOf(client.calls[0]),
    '{"text":"later","client_request_id":"k3","delivery":"queue"}',
  );
  assert.equal('queue' in client.calls[0].body, false, 'delivery replaces the §28 flag');
  assert.equal(draftAccepted(outcome), true, 'a 202 still clears the draft');
});

/* --------------------------------------------------------- 8. break, 200/202 */

test('Stop sends delivery:"break" and the 200 / 202 exits read differently', async () => {
  assert.equal(stopAction({ capable: true, hasDraft: true }), 'break');
  assert.equal(stopAction({ capable: true, hasDraft: false }), 'abort');
  assert.equal(deliveryForAction('break'), 'break');

  const client = fakeService({
    'POST /api/sessions/s1/prompt': (body) =>
      body.text === 'stop now'
        ? {
            aborted: true,
            queued_next: false,
            message_id: 'msg_b1',
            kept_partial: true,
          }
        : { aborted: true, queued_next: true, message_id: 'msg_b2', kept_partial: true },
  });
  const exitA = await sendPromptWithQueue(client, 's1', 'stop now', {
    clientRequestId: 'k4',
    delivery: 'break',
  });
  assert.equal(
    bodyOf(client.calls[0]),
    '{"text":"stop now","client_request_id":"k4","delivery":"break"}',
  );
  assert.equal(exitA.kind, 'break');
  assert.equal(exitA.queuedNext, false);
  assert.equal(exitA.keptPartial, true);
  const chipA = chipBroken(exitA.messageId, 'stop now', exitA.queuedNext, 1_000_000);
  assert.equal(chipA.state, 'broken');
  assert.equal(steerChipLabel(chipA, 1_000_000), '▸ 已打断 · 保留已完成的工作');

  const exitB = await sendPromptWithQueue(client, 's1', 'take over', {
    clientRequestId: 'k5',
    delivery: 'break',
  });
  assert.equal(exitB.kind, 'break');
  assert.equal(exitB.queuedNext, true);
  const chipB = chipBroken(exitB.messageId, 'take over', exitB.queuedNext, 1_000_000);
  assert.equal(chipB.state, 'broken_queued');
  assert.equal(steerChipLabel(chipB, 1_000_000), '▸ 已打断 · 回合退场后立即发送（第 1 位）');

  // `turn.broken` is the authoritative event and carries the final position.
  const patched = applySteerPatch(
    [chipB],
    steerPatchFromEvent({
      type: 'turn.broken',
      data: { message_id: exitB.messageId, queued_next: true, position: 3 },
    }),
  );
  assert.equal(steerChipLabel(patched[0], 1_000_000), '▸ 已打断 · 回合退场后立即发送（第 3 位）');

  // A failed break never pretends the message was sent.
  const failed = applySteerPatch(
    [],
    steerPatchFromEvent({
      type: 'turn.break_failed',
      data: { message_id: 'msg_b3', reason: 'turn_stuck' },
    }),
  );
  assert.equal(failed[0].state, 'break_failed');
  assert.match(steerChipLabel(failed[0], 0), /^▸ 打断失败 · turn_stuck/);
});

/* ------------------------------------------------------- 9. evicted details */

test('steers_evicted > 0 becomes a details-sheet line, not a transcript row', () => {
  assert.equal(evictedFrom({ steers_evicted: 2 }), 2);
  assert.equal(evictedFrom({}), 0);
  assert.equal(evictedFrom({ steers_evicted: -1 }), 0);
  assert.equal(steerEvictedText(2), '2 条插话已滑出上下文');
  assert.equal(steerEvictedText(0), null);

  // The reducer stores the count from `turn.finished`...
  const reducerSource = source('src/store/reducer.ts');
  assert.match(reducerSource, /evictedFrom\(event\.data\)/);
  assert.match(reducerSource, /steerEvicted\[sessionId\] = evicted/);
  // ...the details sheet paints it (and only it: no chat banner exists)...
  const sheet = source('src/components/DetailsSheet.tsx');
  assert.match(sheet, /steerEvictedText\(steersEvicted\)/);
  assert.match(sheet, /testID="details-steers-evicted"/);
  // ...and the shell hands it over for the open chat session.
  const app = source('App.tsx');
  assert.match(app, /steersEvicted=\{/);
  assert.match(app, /state\.steerEvicted\[screen\.sessionId\]/);
});

/* --------------------------------------------- 10. reducer wiring (runtime) */

test('reducer wiring: steer row → chip, eviction count, retract mark blocks replays', async () => {
  const { applyEvent, chatReducer, initialChatState } = await import(
    pathToFileURL(path.join(reducerOut, 'store', 'reducer.js')).href
  );
  let seq = 0;
  const event = (type, data) => ({
    type,
    v: 1,
    seq: (seq += 1),
    ts: '2026-12-07T00:00:02Z',
    session: 's1',
    data,
  });
  const steerRow = {
    id: 'm_steer',
    session: 's1',
    role: 'user',
    created_at: '2026-12-07T00:00:01Z',
    data: { steer_of: 'm_turn', step: 2, steer_state: 'pending' },
    parts: [{ id: 'p1', message_id: 'm_steer', type: 'text', text: 'also fix the README' }],
  };

  let state = initialChatState;
  state = applyEvent(state, event('message.created', { message: steerRow }));
  assert.equal(state.steers.s1.length, 1);
  assert.equal(state.steers.s1[0].text, 'also fix the README');
  assert.equal(state.steers.s1[0].state, 'pending');

  // A steer row must not open a turn or clear the continuation cap.
  assert.equal(state.turnKey.s1, undefined);

  state = applyEvent(state, event('turn.steered', { message_id: 'm_steer', step: 4 }));
  assert.equal(state.steers.s1[0].state, 'consumed');
  assert.equal(state.steers.s1[0].step, 4);

  state = applyEvent(state, event('turn.finished', { message_id: 'm_turn', steers_evicted: 2 }));
  assert.equal(state.steerEvicted.s1, 2);
  state = applyEvent(state, event('turn.started', { message_id: 'm_turn_next' }));
  assert.equal(state.steerEvicted.s1, undefined, 'a new turn clears the eviction line');

  // 撤回: the chip goes, the mark stays, and a replayed row cannot revive it.
  state = chatReducer(state, { type: 'steer-retract', sessionId: 's1', messageId: 'm_steer' });
  assert.equal(state.steers.s1.length, 0);
  assert.deepEqual(state.steerRetracted.s1, ['m_steer']);
  state = applyEvent(
    state,
    event('message.updated', { message: { ...steerRow, data: { ...steerRow.data } } }),
  );
  assert.equal(state.steers.s1.length, 0, 'a replay must not resurrect a withdrawn chip');
  state = applyEvent(
    state,
    event('turn.steer_dropped', { message_id: 'm_steer', outcome: 'discarded' }),
  );
  assert.equal(state.steers.s1.length, 0);
});

/* ----------------------------------------------------------- 11. 撤回 */

test('撤回 refills the body and a later message.updated cannot resurrect the chip', () => {
  let chips = [chipAccepted('m5', 'turn1', 'edit the README first', 1_000_000)];
  const withdrawn = retractChip(chips, 'm5');
  chips = withdrawn.chips;
  assert.equal(withdrawn.text, 'edit the README first');
  assert.equal(chips.length, 0);

  // Every write path refuses the retracted id (the screen keeps the mark in
  // `state.steerRetracted`; these are the same guards).
  const retracted = ['m5'];
  assert.equal(
    upsertChip(chips, chipAccepted('m5', 'turn1', 'edit the README first', 9), retracted).length,
    0,
  );
  assert.equal(
    applySteerPatch(
      chips,
      steerPatchFromEvent({ type: 'turn.steered', data: { message_id: 'm5', step: 2 } }),
      retracted,
    ).length,
    0,
  );
  assert.equal(
    chipFromRow(
      {
        id: 'm5',
        role: 'user',
        data: { steer_of: 'turn1', steer_state: 'pending' },
        parts: [{ text: 'edit the README first' }],
      },
      1,
    ).state,
    'pending',
    'the wire row is still a steer row — only the local mark hides it',
  );

  const reducerSource = source('src/store/reducer.ts');
  assert.match(reducerSource, /case 'steer-retract'/);
  assert.match(reducerSource, /steerRetracted/);
  // The steer wire row is never painted as a normal turn.
  assert.equal(
    isSteerRow({ role: 'user', data: { steer_of: 'm_turn', steer_state: 'consumed' } }),
    true,
  );
  assert.equal(chipsForParent([chipAccepted('a', 'p1', 'x', 0)], 'p1').length, 1);
  assert.equal(chipsForParent([chipAccepted('a', 'p1', 'x', 0)], 'p2').length, 0);
});

/* ------------------------------------------- T717: the row reaches `group()` */

test('steer rows go *into* group() so they end the run (they own no block)', () => {
  // 2026-12-12：手机过去在 `group()` 之前把 steer 行整条滤掉 —— 行确实不占位，
  // 但前后两段工具因此被折进**同一个** run。现在 entry 带 `steer`，由
  // `group()` 跳过该行并断开 run（契约 fixture F 断言 run×2）。
  const screen = source('src/screens/ChatScreen.tsx');
  const start = screen.indexOf('group(messages');
  const groupCall = screen.slice(start, screen.indexOf(']),', start));
  assert.match(groupCall, /messages\.map\(\(message\) => toTranscriptMessage\(message\)\)/);
  assert.doesNotMatch(groupCall, /filter\(\(message\) => !isSteerRow/);

  const entries = source('src/transcript/entries.ts');
  assert.match(entries, /steer: role === 'user' && Boolean\(steerOf \|\| steerState\)/);

  // 答到一半失败：气泡里补一行失败，不用 error 行顶掉正文。
  const bubble = source('src/components/MessageBubble.tsx');
  assert.match(bubble, /messageErrorOf\(message\)/);
  assert.match(bubble, /testID=\{`message-failed-\$\{message\.id\}`\}/);
  assert.match(bubble, /mobile\.error\.afterBody/);

  // approved 不在摘要段里，但渲染层仍画 live 计数。
  const runRow = source('src/components/ToolRunRow.tsx');
  assert.match(runRow, /summary\.approved > 0/);
  assert.match(runRow, /testID=\{`tool-run-approved-\$\{summary\.approved\}`\}/);
});
