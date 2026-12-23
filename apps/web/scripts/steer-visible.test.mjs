#!/usr/bin/env node
/**
 * A delivered prompt is on screen immediately — whatever the agent reports.
 *
 *   node apps/web/scripts/steer-visible.test.mjs
 *
 * 用户反馈（2026-12-10）：「插队 投递消息不上屏又出现了」。`delivered:"steer"`
 * 只有 core 会报；opencode 的 HTTP 适配器只回 `{message_id, session}`，于是客户端
 * 既不弹 chip 也不插行，要等回合的镜像才出现。响应既然已经给出 message_id，就
 * 先插行，等真正的 `message.created` 到达时再按 id 去重（幂等）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const store = readFileSync(path.resolve(here, '../src/store/useStore.ts'), 'utf8');

test('every accepted prompt names a row and inserts it right away', () => {
  const start = store.indexOf('const sendTo = async');
  assert.ok(start > 0, 'sendTo must exist');
  // T626 grew `sendTo` (local echo, statuses, retry seam); bound the body by the
  // next function instead of a character count so the assertion stays exact.
  const body = store.slice(start, store.indexOf('const refreshActiveTail', start));
  assert.match(
    body,
    /if \(result\.message_id\)\s+insertOptimisticUser\(sessionId, result\.message_id, text, undefined, localId\);/,
    'the normal path must not wait for message.created',
  );
});

test('the steer branch still tags the chip and inserts by id', () => {
  const start = store.indexOf('const sendTo = async');
  const body = store.slice(start, store.indexOf('const refreshActiveTail', start));
  assert.match(body, /if \(result\.delivered === 'steer' && result\.message_id\) \{/);
  assert.match(body, /steer_state: 'pending'/);
  assert.match(body, /insertOptimisticUser\(\s*sessionId,\s*result\.message_id,\s*text,\s*\{/);
});

test('the insert is idempotent by message id', () => {
  const start = store.indexOf('const insertOptimisticUser = (');
  assert.ok(start > 0);
  // T1223: the pending-local lookup now precedes the early return, and the
  // function grew a `localId` parameter; bound the body by the next statement.
  const body = store.slice(start, store.indexOf('const partId = optimisticPartId', start));
  assert.match(body, /if \(state\.messageById\[messageId\]\) return;/);
});

/* --------------------------------------------------------------------------
 * The optimistic **part** must yield to the real one (P0, 2026-12-10).
 *
 *   node apps/web/scripts/steer-visible.test.mjs
 *
 * 用户反馈（2026-12-10）：「一条消息里的字被画了两遍」。`insertOptimisticUser`
 * 除了插行，还造一个合成 part（`${messageId}:p0`，`type:'text'`）好让投递成功的
 * 消息立刻上屏；服务端一定会为这条 user 消息再发一个真实 text part。`upsertPart`
 * 只做追加，于是 `parts[msg] = ['msg:p0', 'part_real']` → `ChatView` 逐 part 渲染
 * 两遍，复制按钮拿到 `X\n\nX`。只有整页重载（store 重建）才消失。
 *
 * 下面直接驱动 `store/events.ts` 的 reducer（无浏览器）：合成 part 的 id 形状与
 * `useStore.ts#insertOptimisticUser` 一致。
 * ----------------------------------------------------------------------- */

const build = await compileForNode(
  [path.join(webDir, 'src/store/events.ts'), path.join(webDir, 'src/lib/copySource.ts')],
  'nini-steer-part-',
);
const { applyEvent, mergeHistory } = await build.load('store/events.js');
const { messageCopyText } = await build.load('lib/copySource.js');
test.after(() => build.cleanup());

const SESSION = 'ses_test';
const MID = 'msg_user_1';
const P0 = `${MID}:p0`;

const emptyState = () => ({
  lastSeq: 0,
  sessions: {},
  sessionOrder: [],
  activeSessionId: undefined,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  historyLoaded: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
});

/** Mirror of `insertOptimisticUser` (useStore.ts): row + synthetic text part. */
const optimistic = (state, messageId, text) => ({
  ...state,
  messages: { ...state.messages, [SESSION]: [...(state.messages[SESSION] ?? []), messageId] },
  messageById: {
    ...state.messageById,
    [messageId]: {
      id: messageId,
      session: SESSION,
      role: 'user',
      created_at: '2026-12-10T05:54:00.000Z',
      status: 'completed',
      parts: null,
    },
  },
  parts: { ...state.parts, [messageId]: [`${messageId}:p0`] },
  partById: {
    ...state.partById,
    [`${messageId}:p0`]: {
      id: `${messageId}:p0`,
      message_id: messageId,
      type: 'text',
      text,
    },
  },
});

const envelope = (seq, type, data) => ({
  v: 1,
  seq,
  ts: '2026-12-10T05:54:01.000Z',
  type,
  session: SESSION,
  data,
});

/** `part.updated` frame exactly as the wire sends it (runtime.py `_add_part`). */
const partUpdated = (seq, messageId, part) =>
  envelope(seq, 'part.updated', {
    message_id: messageId,
    part: { message_id: messageId, ...part },
  });

const apply = (state, event) => {
  const patch = applyEvent(state, event);
  return patch ? { ...state, ...patch } : state;
};

const orderOf = (state, messageId) => state.parts[messageId] ?? [];
/** What the copy button would put on the clipboard for this message. */
const copyOf = (state, messageId) =>
  messageCopyText(orderOf(state, messageId).map((id) => state.partById[id]));

test('the optimistic part yields to the real text part (one bubble, one copy)', () => {
  let state = optimistic(emptyState(), MID, '你好');
  assert.deepEqual(orderOf(state, MID), [P0], 'the prompt is on screen before the event');

  state = apply(state, partUpdated(7, MID, { id: 'part_real', type: 'text', text: '你好' }));

  assert.deepEqual(orderOf(state, MID), ['part_real'], '`:p0` must not survive next to it');
  assert.equal(state.partById[P0], undefined, 'no `:p0` residue in partById');
  assert.equal(copyOf(state, MID), '你好', 'copy is the single sentence, never `你好\\n\\n你好`');
});

test('mergeHistory drops the optimistic part when the snapshot has the real text', () => {
  let state = optimistic(emptyState(), MID, '你好');

  const patch = mergeHistory(
    state,
    SESSION,
    [{ id: MID, session: SESSION, role: 'user', created_at: '2026-12-10T05:54:00.000Z' }],
    [{ id: 'part_real', message_id: MID, type: 'text', text: '你好' }],
  );
  state = { ...state, ...patch };

  assert.deepEqual(orderOf(state, MID), ['part_real'], 'synthetic + real collapses to one row');
  assert.equal(state.partById[P0], undefined, 'the placeholder leaves partById too');
  assert.equal(copyOf(state, MID), '你好');
});

test('a placeholder that never got a real part is kept (it is the only content)', () => {
  let state = optimistic(emptyState(), MID, '还在排队的这句');

  // A snapshot that carries nothing for this message (paging, another session).
  const patch = mergeHistory(
    state,
    SESSION,
    [{ id: MID, session: SESSION, role: 'user', created_at: '2026-12-10T05:54:00.000Z' }],
    [],
  );
  state = { ...state, ...patch };

  assert.deepEqual(orderOf(state, MID), [P0], 'no real part ⇒ the prompt must stay visible');
  assert.equal(copyOf(state, MID), '还在排队的这句');
});

test('a tool / file part does not evict the optimistic text', () => {
  const state0 = optimistic(emptyState(), MID, '看图');

  const withFile = apply(
    state0,
    partUpdated(8, MID, { id: 'part_file_1', type: 'file', text: '', path: '/tmp/a.png' }),
  );
  assert.deepEqual(orderOf(withFile, MID), [P0, 'part_file_1'], 'an attachment is not the text');

  const withTool = apply(
    withFile,
    partUpdated(9, MID, { id: 'part_tool_1', type: 'tool', tool: 'bash' }),
  );
  assert.deepEqual(orderOf(withTool, MID), [P0, 'part_file_1', 'part_tool_1']);
  assert.equal(copyOf(withTool, MID), '看图');
});

test('two ids carrying the same sentence render once (first arrival wins)', () => {
  let state = optimistic(emptyState(), MID, '重复的一句');
  // Nothing in the message but the placeholder, then a snapshot part with the
  // same text under a different id: the placeholder is superseded, not doubled.
  state = apply(state, partUpdated(10, MID, { id: 'part_a', type: 'text', text: '重复的一句' }));
  state = apply(state, partUpdated(11, MID, { id: 'part_b', type: 'text', text: '重复的一句' }));

  assert.deepEqual(orderOf(state, MID), ['part_a'], 'a second identical text part is dropped');
  assert.equal(state.partById.part_b, undefined);
  assert.equal(copyOf(state, MID), '重复的一句');
});
