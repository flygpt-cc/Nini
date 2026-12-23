#!/usr/bin/env node
/**
 * 回合态（turn-level）运行判定，手机端 —— 停止按钮跟回合走，不跟请求走。
 *
 *   node apps/mobile/scripts/stop-turn-state.test.mjs
 *
 * 与 Web 同口径（用户原话：「停止按钮在输入文案触发后就消失了 —— 这个不应该
 * 是一次对话的状态管理按钮吗？」）。手机端此前 `running = session?.status ===
 * 'running'`，而 `sendPrompt` 一返回屏幕上的 `sending` 就置 false、`turn.started`
 * 还要晚到 —— 中间这段停止按钮会消失。
 *
 * 这里两层：
 *
 *   1. `src/store/pendingTurn.ts` 纯规则（`node` 直接 type-strip 导入）；
 *   2. 真 reducer（临时目录编译）看 `turn-pending` / `turn.started` 的交接。
 *
 *   7. 提交后 `turn.started` 之前 stop 可见（+ 交接后仍可见，不闪）；
 *   8. `queued` 的提交**不**置 pending（排队不该出现停止按钮）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-stop-turn-mobile-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// The reducer imports `PROTOCOL_VERSION` / `SEQ_SHARED_FRAMES` from the SDK at
// runtime; with `--ignoreConfig` those paths are gone, so we stub that one
// module (same as `midturn-steer.test.mjs` / `checkpoint.test.mjs`).
const sdkDir = path.join(outDir, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkDir, { recursive: true });
writeFileSync(
  path.join(sdkDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/store/reducer.ts'),
    path.join(appRoot, 'src/store/selectors.ts'),
    path.join(appRoot, 'src/store/pendingTurn.ts'),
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
    '--skipLibCheck',
    '--noCheck',
    '--strict',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { chatReducer, initialChatState, applyEvent } = await import(
  pathToFileURL(path.join(outDir, 'store/reducer.js')).href
);
const { PENDING_TURN_TIMEOUT_MS, opensTurn, turnIsRunning } = await import(
  pathToFileURL(path.join(outDir, 'store/pendingTurn.js')).href
);
const { pendingTurnFor } = await import(
  pathToFileURL(path.join(outDir, 'store/selectors.js')).href
);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const SESSION = { id: 's1', title: 't', cwd: '/tmp', status: 'idle' };

/** A state with the open session loaded, exactly as the provider builds it. */
function baseState({ status = 'idle' } = {}) {
  return {
    ...initialChatState,
    sessions: { s1: { ...SESSION, status } },
  };
}

function event(type, data, seq) {
  return { v: 1, seq, ts: '2026-12-08T00:00:01Z', type, session: 's1', data };
}

/* -------------------------------------------------------------------------- */
/* 7. 提交后 turn.started 之前 stop 可见，交接后仍可见                            */
/* -------------------------------------------------------------------------- */

test('提交后到 turn.started 之前：stop 可见；turn.started 交接后仍可见且 pending 清零', () => {
  assert.equal(PENDING_TURN_TIMEOUT_MS, 10_000);

  // `sendPrompt` 的 `case 'sent'`：请求态结束、回合还没宣布 → 置 pending。
  let state = baseState({ status: 'idle' });
  state = chatReducer(state, { type: 'turn-pending', sessionId: 's1', pending: true });
  assert.equal(pendingTurnFor(state, 's1'), true);
  const sending = false; // `setSending(false)` runs right after `await sendPrompt`
  assert.equal(
    turnIsRunning({
      pendingTurn: pendingTurnFor(state, 's1'),
      sending,
      status: state.sessions.s1.status,
    }),
    true,
    'status 还是 idle，stop 仍然可见',
  );

  // 一次权威的 `session.updated{status:"idle"}`（列表刷新）也不会把按钮冲掉。
  state = { ...state, sessions: { s1: { ...state.sessions.s1, status: 'idle' } } };
  assert.equal(
    turnIsRunning({ pendingTurn: pendingTurnFor(state, 's1'), sending: false, status: 'idle' }),
    true,
  );

  // `turn.started` 交接：pending 收工，会话被标成 running，按钮不闪。
  state = applyEvent(state, event('turn.started', {}, 5));
  assert.equal(pendingTurnFor(state, 's1'), false, 'pendingTurn 已清零');
  assert.equal(state.sessions.s1.status, 'running', 'turn.started 同时把会话标成 running');
  assert.equal(
    turnIsRunning({
      pendingTurn: pendingTurnFor(state, 's1'),
      sending: false,
      status: state.sessions.s1.status,
    }),
    true,
    '交接后 stop 仍可见',
  );

  // 回合结束 → pending 清零；服务随后推送 `session.updated{status:"idle"}`
  // （store 落成 `session-status`），三个来源全灭。
  state = applyEvent(state, event('turn.finished', {}, 6));
  state = chatReducer(state, { type: 'turn-pending', sessionId: 's1', pending: false });
  state = chatReducer(state, { type: 'session-status', sessionId: 's1', status: 'idle' });
  assert.equal(
    turnIsRunning({
      pendingTurn: pendingTurnFor(state, 's1'),
      sending: false,
      status: state.sessions.s1.status,
    }),
    false,
  );

  // 屏幕用的就是回合态合成（源码护栏：别退回只读 status）。
  const chat = source('src/screens/ChatScreen.tsx');
  assert.match(
    chat,
    /const running = turnIsRunning\(\{ pendingTurn, sending, status: session\?\.status \}\)/,
  );
  assert.doesNotMatch(chat, /const running = session\?\.status === 'running';/);
});

/* -------------------------------------------------------------------------- */
/* 7b. T1381 opencode turn: turn.finished itself returns the session to idle   */
/* -------------------------------------------------------------------------- */

test('T1381: turn.finished 把会话置回 idle（opencode 没有 session.updated{idle}）', () => {
  let state = baseState({ status: 'idle' });
  state = applyEvent(state, event('turn.started', { message_id: 'm1' }, 1));
  assert.equal(state.sessions.s1.status, 'running');
  state = applyEvent(
    state,
    event(
      'message.created',
      { message: { id: 'm1', session: 's1', role: 'assistant', created_at: '2026-12-08T00:00:01Z' } },
      2,
    ),
  );

  // A dropped/quiet status row must not lose the turn: live tool activity keeps
  // the session row running (same rule as the web reducer).
  state = chatReducer(state, { type: 'session-status', sessionId: 's1', status: 'idle' });
  state = applyEvent(
    state,
    event('tool.call', { message_id: 'm1', part_id: 'p1', tool: 'bash' }, 3),
  );
  assert.equal(state.sessions.s1.status, 'running', 'tool.call marks the session running');
  state = chatReducer(state, { type: 'session-status', sessionId: 's1', status: 'idle' });
  state = applyEvent(
    state,
    event(
      'part.updated',
      {
        message_id: 'm1',
        part: {
          id: 'p2',
          message_id: 'm1',
          type: 'tool',
          state: { status: 'pending' },
        },
      },
      4,
    ),
  );
  assert.equal(state.sessions.s1.status, 'running', 'a pending tool part is live proof');

  // `message.completed` (one model step) does not end the turn.
  state = applyEvent(state, event('message.completed', { message_id: 'm1' }, 5));
  assert.equal(state.sessions.s1.status, 'running');

  // opencode's only terminal frame: no `session.updated{idle}` follows.
  state = applyEvent(state, event('turn.finished', { message_id: 'm1', reason: 'completed' }, 6));
  assert.equal(state.sessions.s1.status, 'idle', 'turn.finished alone must clear running');
  assert.equal(pendingTurnFor(state, 's1'), false);

  // checkpoint_exhausted still lands on the same frame while status goes idle.
  state = applyEvent(state, event('turn.started', { message_id: 'm2' }, 7));
  assert.equal(state.sessions.s1.status, 'running');
  state = applyEvent(
    state,
    event(
      'turn.finished',
      { message_id: 'm2', reason: 'checkpoint_exhausted', checkpoints: 2, steps: 4 },
      8,
    ),
  );
  assert.equal(state.sessions.s1.status, 'idle');
  assert.equal(state.checkpointExhausted.s1?.checkpoints, 2);
  assert.equal(state.checkpointExhausted.s1?.steps, 4);
});

/* -------------------------------------------------------------------------- */
/* 8. queue 的提交不置 pending                                                  */
/* -------------------------------------------------------------------------- */

test('queued 的提交不置 pending（排队不该出现停止按钮）', () => {
  // 纯规则：只有 `sent` 开回合。
  assert.equal(opensTurn('sent'), true);
  assert.equal(opensTurn('queued'), false, '202 排队不置 pending');
  assert.equal(opensTurn('steer'), false, '忙时插话不置 pending');
  assert.equal(opensTurn('break'), false, 'break 接管不置 pending');
  assert.equal(opensTurn('busy'), false);
  assert.equal(opensTurn('full'), false);
  assert.equal(opensTurn('failed'), false);

  // store 侧：`sendPrompt` 用**投递结果**过 `opensTurn`，只有 `sent` 会 arm。
  const provider = source('src/store/StoreProvider.tsx');
  assert.match(
    provider,
    /if \(opensTurn\(outcome\.kind\)\) armPendingTurn\(sessionId\);/,
  );
  assert.doesNotMatch(provider, /case 'queued':[\s\S]{0,400}?armPendingTurn/);
  assert.doesNotMatch(provider, /case 'steer':[\s\S]{0,400}?armPendingTurn/);

  // 一个排队会话：没人在 pending 里，合成结果为「不是运行中」。
  const state = baseState({ status: 'running' });
  assert.equal(pendingTurnFor(state, 's1'), false);
  // 服务宣布 idle 且没有 pending → 按钮回到「发送」。
  const idle = baseState({ status: 'idle' });
  assert.equal(
    turnIsRunning({
      pendingTurn: pendingTurnFor(idle, 's1'),
      sending: false,
      status: idle.sessions.s1.status,
    }),
    false,
  );

  // 会话被删/切换时 pending 不残留。
  const withPending = chatReducer(idle, { type: 'turn-pending', sessionId: 's1', pending: true });
  const dropped = chatReducer(withPending, { type: 'session-deleted', sessionId: 's1' });
  assert.equal(pendingTurnFor(dropped, 's1'), false, 'pendingTurn 随会话一起消失');
});
