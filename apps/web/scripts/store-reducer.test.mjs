#!/usr/bin/env node
/**
 * Reducer-level regression for the event stream (no browser, no Chrome).
 *
 *   node apps/web/scripts/store-reducer.test.mjs
 *
 * Covers the "never duplicate data" contract that the batching fix relies on:
 *
 *   1. one `seq` is applied once, even when the same event is replayed or sent
 *      twice inside the same batch (at-least-once delivery / overlapping
 *      `since` after a reconnect);
 *   2. `part.delta` accumulates per `(message_id, part_id)` — a duplicate delta
 *      cannot double the text, and a part id reused by another message is
 *      ignored instead of interleaving transcripts;
 *   3. snapshot + replay overlap: `mergeHistory` merges by id, keeps the longer
 *      text and never appends the same part twice;
 *   4. duplicate `file.changed` frames for the same path inside the dedupe
 *      window bump the version once (the tree is not re-fetched per frame).
 *
 * The DOM-level counterpart (20 reconnects, snapshot overlap, tree fetch count)
 * lives in `e2e-stream-stability.mjs`.
 *
 * `events.ts` is dependency-free TypeScript but its relative imports are
 * extensionless, which node's type stripping cannot resolve, so this test emits
 * it with the workspace `tsc` into a temp dir first (still no bundler, ~1s).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-reducer-'));

const TSC = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
execFileSync(
  TSC,
  [
    path.join(webDir, 'src/store/events.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    // Transpile only: `types.ts` imports types from the `@nini/sdk-ts` path
    // alias, which a bare `tsc <file>` invocation cannot resolve. Type checking
    // is covered by `pnpm -C apps/web build` (tsc --noEmit).
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    // TS >= 6 refuses to mix a discovered tsconfig.json with explicit files.
    '--ignoreConfig',
    // `events.ts` now imports the identity rule from the client-data package by
    // relative path, so the emit root is the repo, not `apps/web/src`.
    '--rootDir',
    repoRoot,
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { applyEvents, mergeHistory } = await import(
  pathToFileURL(path.join(outDir, 'apps/web/src/store/events.js')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SESSION = 'ses_test';
const MESSAGE = 'msg_1';
const PART = 'prt_1';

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

const envelope = (seq, type, data, session = SESSION) => ({
  v: 1,
  seq,
  ts: new Date(2026, 11, 2, 10, 0, seq % 60).toISOString(),
  type,
  session,
  data,
});

const textOf = (state, partId = PART) => state.partById[partId]?.text;
const idsOf = (list) => list ?? [];

/** Apply a batch and return the next state, mimicking the store's fold. */
const apply = (state, events) => {
  const { patch, resyncNeeded } = applyEvents(state, events);
  return { state: patch ? { ...state, ...patch } : state, resyncNeeded, patch };
};

test('the same seq inside one batch is applied once (duplicate frames)', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'message.created', {
      message: { id: MESSAGE, session: SESSION, role: 'assistant' },
    }),
    envelope(2, 'part.updated', {
      message_id: MESSAGE,
      part: { id: PART, message_id: MESSAGE, type: 'text', text: '' },
    }),
  ]);

  const delta = envelope(3, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'hello ' });
  // The transport sent the same frame three times (duplicate frame + replay).
  ({ state } = apply(state, [delta, delta, delta]));
  assert.equal(textOf(state), 'hello ', 'a duplicated frame must not append three times');
  assert.equal(state.lastSeq, 3);
});

test('a replay that overlaps the cursor (since too old) does not duplicate text', () => {
  const events = [
    envelope(1, 'part.updated', {
      message_id: MESSAGE,
      part: { id: PART, message_id: MESSAGE, type: 'text', text: '' },
    }),
    envelope(2, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'alpha ' }),
    envelope(3, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'beta ' }),
  ];
  let { state } = apply(emptyState(), events);
  assert.equal(textOf(state), 'alpha beta ');

  // Reconnect with since=1: the service replays 2 and 3, then goes live at 4.
  ({ state } = apply(state, [
    events[1],
    events[2],
    envelope(4, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'gamma ' }),
  ]));
  assert.equal(textOf(state), 'alpha beta gamma ');
  assert.equal(state.lastSeq, 4);
});

test('T1117: a replayed part.delta is applied once per (message_id, part_id, seq) even when the cursor regressed', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'part.updated', {
      message_id: MESSAGE,
      part: { id: PART, message_id: MESSAGE, type: 'text', text: '' },
    }),
    envelope(2, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'hello ' }),
  ]);
  assert.equal(textOf(state), 'hello ');

  // 重连/重建把游标重置（bootstrap 把 lastSeq 归 0 后本地行仍在，或快照重建
  // 合并回已有正文），服务按 since 把同一帧重放一次：同一个
  // (message_id, part_id, seq) 不能把正文再追加一遍。
  const regressed = { ...state, lastSeq: 0 };
  const replayed = apply(regressed, [
    envelope(2, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'hello ' }),
    envelope(3, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'world' }),
  ]);
  assert.equal(
    textOf(replayed.state),
    'hello world',
    'replayed seq 2 must be dropped, seq 3 applied once',
  );
  assert.equal(replayed.state.lastSeq, 3);

  // 同一 part 上不同 seq 仍正常累加；另一个 part 上的新 seq 不受水位表影响。
  const other = apply(replayed.state, [
    envelope(4, 'part.delta', { message_id: 'msg_other', part_id: 'prt_other', delta: 'other' }),
  ]);
  assert.equal(other.state.partById.prt_other?.text, 'other');
});

test('deltas accumulate per (message_id, part_id); a foreign message cannot steal a part id', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'part.updated', {
      message_id: MESSAGE,
      part: { id: PART, message_id: MESSAGE, type: 'text', text: '' },
    }),
    envelope(2, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'mine ' }),
  ]);
  // A second message (different id) reuses the same part id: must be ignored.
  ({ state } = apply(state, [
    envelope(3, 'part.delta', { message_id: 'msg_other', part_id: PART, delta: 'THEIRS ' }),
    envelope(4, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'tail' }),
  ]));
  assert.equal(textOf(state), 'mine tail');
});

test('snapshot + replay overlap keeps counts, merges by id and keeps the longer text', () => {
  const state = {
    ...emptyState(),
    lastSeq: 10,
    messages: { [SESSION]: ['msg_a', 'msg_b'] },
    messageById: {
      msg_a: { id: 'msg_a', session: SESSION, role: 'assistant', created_at: 'x' },
      msg_b: { id: 'msg_b', session: SESSION, role: 'assistant', created_at: 'x' },
    },
    parts: { msg_a: ['pa'], msg_b: ['pb'] },
    // Event-derived text is longer than the persisted snapshot copy.
    partById: {
      pa: {
        id: 'pa',
        message_id: 'msg_a',
        type: 'text',
        text: 'streamed answer, not yet persisted',
      },
      pb: { id: 'pb', message_id: 'msg_b', type: 'text', text: 'short' },
    },
  };
  // A snapshot taken before those deltas persisted: 3 messages, shorter parts.
  const patch = mergeHistory(
    state,
    SESSION,
    [
      { id: 'msg_a', session: SESSION, role: 'assistant', created_at: 'x' },
      { id: 'msg_b', session: SESSION, role: 'assistant', created_at: 'x' },
      { id: 'msg_c', session: SESSION, role: 'user', created_at: 'x' },
    ],
    [
      { id: 'pa', message_id: 'msg_a', type: 'text', text: 'streamed' },
      { id: 'pb', message_id: 'msg_b', type: 'text', text: 'short' },
      { id: 'pc', message_id: 'msg_c', type: 'text', text: 'question' },
    ],
  );
  const merged = { ...state, ...patch };
  assert.deepEqual(
    idsOf(merged.messages[SESSION]),
    ['msg_a', 'msg_b', 'msg_c'],
    'no message is appended twice',
  );
  assert.equal(new Set(merged.messages[SESSION]).size, merged.messages[SESSION].length);
  assert.deepEqual(idsOf(merged.parts.msg_a), ['pa'], 'no duplicate part id in the order list');
  assert.deepEqual(idsOf(merged.parts.msg_b), ['pb']);
  assert.deepEqual(idsOf(merged.parts.msg_c), ['pc']);
  assert.equal(
    merged.partById.pa.text,
    'streamed answer, not yet persisted',
    'longer streamed text wins',
  );
  assert.equal(Object.keys(merged.partById).length, 3);

  // Applying the same snapshot a second time (repeated resync) changes nothing.
  const again = {
    ...merged,
    ...mergeHistory(
      merged,
      SESSION,
      [
        { id: 'msg_a', session: SESSION, role: 'assistant', created_at: 'x' },
        { id: 'msg_b', session: SESSION, role: 'assistant', created_at: 'x' },
        { id: 'msg_c', session: SESSION, role: 'user', created_at: 'x' },
      ],
      [
        { id: 'pa', message_id: 'msg_a', type: 'text', text: 'streamed' },
        { id: 'pb', message_id: 'msg_b', type: 'text', text: 'short' },
        { id: 'pc', message_id: 'msg_c', type: 'text', text: 'question' },
      ],
    ),
  };
  assert.deepEqual(again.messages[SESSION], merged.messages[SESSION]);
  assert.equal(again.partById.pa.text, merged.partById.pa.text);
});

/* ------------------------------------------------- same text, two part ids */

/**
 * 用户反馈（web/桌面）：「同一段文字在同一条消息里出现两次」。
 *
 * 根因：ACP 适配器有两条写 part 的路径 —— 实时 SSE `part.delta` 用随机 hex id，
 * REST/快照 `message_of()` 用 `<message_id>:<type>:<index>`。同一条助手消息的
 * 同一段文字因此有两套 id；`mergeHistory` 只按 `id` 合并，不同 id 就追加成两行。
 * 身份规则 = (host, message_id, type[, call_id])：先到者保留 id，loser 进
 * `alias_ids`，更长文本胜出（`nini-client-data/src/domain/types.ts`）。
 */

const assistant = (mid) => ({
  id: mid,
  session: SESSION,
  role: 'assistant',
  created_at: 'x',
});

test('A. live delta (random id) then a history snapshot of the same reasoning text stays one part', () => {
  const mid = 'msg_dup_reasoning';
  let { state } = apply(emptyState(), [
    envelope(1, 'message.created', { message: assistant(mid) }),
    envelope(2, 'part.updated', {
      message_id: mid,
      part: { id: 'live_r1', message_id: mid, type: 'reasoning', text: '' },
    }),
    envelope(3, 'part.delta', { message_id: mid, part_id: 'live_r1', delta: 'let me think' }),
  ]);
  assert.deepEqual(state.parts[mid], ['live_r1']);

  state = {
    ...state,
    ...mergeHistory(
      state,
      SESSION,
      [assistant(mid)],
      [{ id: `${mid}:reasoning:0`, message_id: mid, type: 'reasoning', text: 'let me think' }],
    ),
  };

  assert.equal(
    state.parts[mid].length,
    1,
    `the snapshot must fold into the streamed row, got ${JSON.stringify(state.parts[mid])}`,
  );
  const copy = state.parts[mid].map((id) => state.partById[id].text).join('\n\n');
  assert.equal(copy, 'let me think', 'the copy button must not repeat the paragraph');
});

test('B. snapshot first, then a random-id delta appends to the snapshot row', () => {
  const mid = 'msg_dup_text';
  let { state } = apply(emptyState(), [
    envelope(1, 'message.created', { message: assistant(mid) }),
    envelope(2, 'part.updated', {
      message_id: mid,
      part: { id: `${mid}:text:1`, message_id: mid, type: 'text', text: 'abc' },
    }),
  ]);
  ({ state } = apply(state, [
    envelope(3, 'part.delta', { message_id: mid, part_id: 'live_t1', delta: 'def' }),
  ]));

  const textIds = state.parts[mid].filter((id) => state.partById[id]?.type === 'text');
  assert.equal(
    textIds.length,
    1,
    `a re-minted delta id must not open a second text part, got ${JSON.stringify(state.parts[mid])}`,
  );
  assert.equal(state.partById[textIds[0]].text, 'abcdef', 'the delta is appended, not replaced');
});

test('C. a shorter snapshot never truncates the same-id streamed text', () => {
  const mid = 'msg_dup_longer';
  const state = {
    ...emptyState(),
    lastSeq: 3,
    messages: { [SESSION]: [mid] },
    messageById: { [mid]: assistant(mid) },
    parts: { [mid]: ['prt_c'] },
    partById: { prt_c: { id: 'prt_c', message_id: mid, type: 'text', text: 'streamed answer' } },
  };
  const merged = {
    ...state,
    ...mergeHistory(
      state,
      SESSION,
      [assistant(mid)],
      [{ id: 'prt_c', message_id: mid, type: 'text', text: 'streamed' }],
    ),
  };
  assert.deepEqual(merged.parts[mid], ['prt_c']);
  assert.equal(merged.partById.prt_c.text, 'streamed answer', 'longer text wins');
});

test('D. an id that was merged away still appends to the keeper row', () => {
  const mid = 'msg_dup_alias';
  let { state } = apply(emptyState(), [
    envelope(1, 'message.created', { message: assistant(mid) }),
    envelope(2, 'part.updated', {
      message_id: mid,
      part: { id: 'live_a1', message_id: mid, type: 'text', text: '' },
    }),
    envelope(3, 'part.delta', { message_id: mid, part_id: 'live_a1', delta: 'hello ' }),
  ]);
  state = {
    ...state,
    ...mergeHistory(
      state,
      SESSION,
      [],
      [{ id: `${mid}:text:0`, message_id: mid, type: 'text', text: 'hello ' }],
    ),
  };
  assert.deepEqual(state.parts[mid], ['live_a1'], 'the snapshot id folded into the live row');
  assert.deepEqual(state.partById.live_a1.alias_ids, [`${mid}:text:0`], 'the loser id is parked');

  // A later frame still addresses the merged-away id: it must resolve to the
  // keeper, not open a third row.
  ({ state } = apply(state, [
    envelope(4, 'part.delta', { message_id: mid, part_id: `${mid}:text:0`, delta: 'world' }),
  ]));
  assert.deepEqual(state.parts[mid], ['live_a1'], 'no new row for the alias id');
  assert.equal(state.partById.live_a1.text, 'hello world');
});

test('duplicate file.changed frames for one path bump the version once inside the window', async () => {
  const burst = Array.from({ length: 40 }, (_, index) =>
    envelope(index + 1, 'file.changed', { path: 'src/dup.ts', kind: 'modified' }),
  );
  const { state } = apply(emptyState(), burst);
  assert.equal(
    state.fileVersion,
    1,
    `40 frames for one path inside 300ms → 1 bump, got ${state.fileVersion}`,
  );

  // A different path is a different change.
  const { state: next } = apply(state, [envelope(41, 'file.changed', { path: 'src/other.ts' })]);
  assert.equal(next.fileVersion, 2);

  // The same path after the dedupe window is a new change again.
  await new Promise((resolve) => setTimeout(resolve, 320));
  const { state: later } = apply(next, [envelope(42, 'file.changed', { path: 'src/dup.ts' })]);
  assert.equal(later.fileVersion, 3);
});

test('resync.required supersedes the rest of the batch but keeps earlier patches', () => {
  const { state, resyncNeeded } = apply(emptyState(), [
    envelope(1, 'part.updated', {
      message_id: MESSAGE,
      part: { id: PART, message_id: MESSAGE, type: 'text', text: '' },
    }),
    envelope(2, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'kept ' }),
    envelope(3, 'resync.required', { since: 0, latest: 99 }),
    envelope(4, 'part.delta', { message_id: MESSAGE, part_id: PART, delta: 'dropped' }),
  ]);
  assert.equal(resyncNeeded, true);
  assert.equal(textOf(state), 'kept ');
  // The rebuild re-anchors the cursor on the snapshot's `last_seq`, so the
  // marker itself must not advance `lastSeq` (that would skip the gap).
  assert.equal(state.lastSeq, 2);
});

test('a failed turn names the provider and model (503 alone is undiagnosable)', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', {
      code: 'http_503',
      message: '503 model_not_found',
      provider_id: 'deepseek-mainland',
      model: 'deepseek-flash',
    }),
  ]);
  const toast = state.toasts.at(-1);
  assert.equal(toast.kind, 'error');
  assert.match(toast.text, /http_503/);
  assert.match(toast.text, /deepseek-mainland · deepseek-flash/);
  assert.match(toast.text, /model_not_found/);
});

test('an abort notice is info and carries no provider suffix', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', { code: 'aborted', message: 'turn aborted' }),
  ]);
  const toast = state.toasts.at(-1);
  assert.equal(toast.kind, 'info');
  assert.equal(toast.text, 'turn aborted');
});

test('a text-only model refusing an image sets the image notice, never a raw 400 toast', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', {
      code: 'http_400',
      message:
        '400 invalid_parameter_error: The current model only supports text modality and does not support image input.',
      provider_id: 'glm-mainland',
      model: 'glm-5.3',
    }),
  ]);
  assert.ok(state.imageNotice, 'the banner state must be set');
  assert.equal(state.imageNotice.sessionId, SESSION);
  assert.equal(state.imageNotice.model, 'glm-5.3');
  assert.equal(state.imageNotice.provider, 'glm-mainland');
  // The raw provider JSON is exactly what must *not* reach the user surface.
  assert.equal((state.toasts ?? []).length, 0);
  assert.doesNotMatch(JSON.stringify(state.toasts ?? []), /invalid_parameter_error/);
});

test('a non-image error still goes through the generic toast path', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', { code: 'http_500', message: 'internal error' }),
  ]);
  assert.ok(!state.imageNotice);
  assert.equal(state.toasts.at(-1).kind, 'error');
});

test('a failed turn releases the composer (no message.completed will arrive)', () => {
  const base = {
    ...emptyState(),
    sessions: {
      [SESSION]: { id: SESSION, title: 't', cwd: '/tmp', model: 'm', status: 'running' },
    },
    sending: { [SESSION]: true },
  };
  const { state } = apply(base, [
    envelope(1, 'error', { code: 'http_400', message: 'Unsupported Image' }),
  ]);
  assert.equal(state.sending[SESSION], false);
  assert.equal(state.sessions[SESSION].status, 'idle');
  assert.ok(state.imageNotice);
});

/* ------------------------------------------- subagent aggregate (§33) */

/**
 * `session.subagents` is the only live feed the fold has: the parent badge is
 * drawn from `state.sessions[parent].subagent_summary`, which the store keeps —
 * before this, the console's badge froze at whatever the first `/api/sessions`
 * page said until the reconnect refetch.
 */
const PARENT = 'ses_parent';
const parentState = (summary = null) => ({
  ...emptyState(),
  sessions: {
    [PARENT]: {
      id: PARENT,
      title: 'parent',
      cwd: '/tmp',
      model: 'm',
      status: 'running',
      created_at: 'x',
      updated_at: 'x',
      parent_id: null,
      subagent_summary: summary,
    },
  },
  sessionOrder: [PARENT],
});

const child = (id, status = 'running') => ({
  id,
  label: 'explore',
  status,
  started_at: 'x',
  finished_at: status === 'running' ? null : 'y',
  tool_calls: 3,
  tokens: 1200,
});

test('session.subagents patches the parent summary without touching the transcript', () => {
  const { state } = apply(parentState(), [
    envelope(1, 'session.subagents', {
      session_id: PARENT,
      total: 2,
      running: 1,
      descendants: 2,
      children: [child('ses_a'), child('ses_b', 'idle')],
    }),
  ]);
  const summary = state.sessions[PARENT].subagent_summary;
  assert.equal(summary.total, 2);
  assert.equal(summary.running, 1);
  assert.deepEqual(
    summary.children.map((item) => item.id),
    ['ses_a', 'ses_b'],
  );
  // The wrapper key must not leak into the stored aggregate (it is the parent's
  // own id, and REST's `subagent_summary` does not carry it).
  assert.ok(!('session_id' in summary));
  // A later status change updates the same row in place (still one parent).
  const { state: after } = apply(state, [
    envelope(2, 'session.subagents', {
      session_id: PARENT,
      total: 2,
      running: 0,
      descendants: 2,
      children: [child('ses_a', 'idle'), child('ses_b', 'idle')],
    }),
  ]);
  assert.equal(after.sessions[PARENT].subagent_summary.running, 0);
  assert.equal(after.sessions[PARENT].status, 'running', 'the parent status is its own field');
});

test('total: 0 clears the badge instead of rendering 「↳ 0」', () => {
  const { state } = apply(
    parentState({ total: 1, running: 1, descendants: 1, children: [child('ses_a')] }),
    [
      envelope(1, 'session.subagents', {
        session_id: PARENT,
        total: 0,
        running: 0,
        descendants: 0,
        children: [],
      }),
    ],
  );
  assert.equal(state.sessions[PARENT].subagent_summary, null);
});

test('an aggregate for an unloaded parent is ignored (never creates a stub row)', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'session.subagents', {
      session_id: 'ses_unknown',
      total: 1,
      running: 1,
      descendants: 1,
      children: [child('ses_a')],
    }),
  ]);
  assert.deepEqual(state.sessions, {});
});

test('a failed turn keeps its error so the row is not silently empty', () => {
  // 用户反馈（2026-12-09）：「会话中历史消息丢失」——实际是 provider
  // connect_error 的那一轮没有任何 part，实时事件又丢掉了 error，页面上只剩
  // 一个空助手气泡；重载快照里却有 error（所以「刷新才看得到失败」）。
  let { state } = apply(emptyState(), [
    envelope(1, 'message.created', {
      message: { id: MESSAGE, session: SESSION, role: 'assistant' },
    }),
  ]);
  ({ state } = apply(state, [
    envelope(2, 'message.completed', {
      message_id: MESSAGE,
      usage: { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 },
      error: 'connect_error',
      detail: 'ConnectError: ',
      provider_id: 'deepseek-mainland',
      model: 'deepseek-flash',
    }),
  ]));
  const data = state.messageById[MESSAGE]?.data ?? {};
  assert.equal(data.error, 'connect_error', 'the failure survives the event');
  assert.equal(data.provider_id, 'deepseek-mainland');
  assert.equal(data.model, 'deepseek-flash');
  assert.equal(state.messageById[MESSAGE]?.status, 'completed');
});

/* -------------------------------------------------------------------------
 * T1217 — a WS error frame carrying `capability` names the permission
 * ---------------------------------------------------------------------- */

test('a §43 WS error frame names the capability instead of 「未知错误」', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', { code: 'agent_tools_denied', capability: 'agents.tools' }),
  ]);
  const toast = state.toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /没有允许你驱动会执行工具的会话/);
  assert.match(toast?.text ?? '', /agents\.tools/);
  assert.doesNotMatch(toast?.text ?? '', /未知错误/);
});

test('a WS guest_forbidden frame for any other capability names it too (B)', () => {
  const { state } = apply(emptyState(), [
    envelope(2, 'error', { code: 'guest_forbidden', capability: 'sessions.prompt' }),
  ]);
  const toast = state.toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /缺少权限：sessions\.prompt/);
  assert.doesNotMatch(toast?.text ?? '', /未知错误/);
});

/* -------------------------------------------------------------------------
 * T1226 — named server codes and the unknown-code fallback
 * ---------------------------------------------------------------------- */

test('T1226 a store_busy WS error frame is 存储正忙, not 中继离线 / 未知错误', () => {
  const { state } = apply(emptyState(), [envelope(1, 'error', { code: 'store_busy' })]);
  const toast = state.toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /存储正忙/);
  assert.doesNotMatch(toast?.text ?? '', /中继|未知错误/);
});

test('T1226 host_only_approval and import_busy frames never fold to 未知错误', () => {
  for (const code of [
    'host_only_approval',
    'import_busy',
    'import_failed',
    'media_token_invalid',
    'restart_helper_failed',
  ]) {
    const { state } = apply(emptyState(), [envelope(1, 'error', { code })]);
    const toast = state.toasts.at(-1);
    assert.equal(toast?.kind, 'error', code);
    assert.notEqual((toast?.text ?? '').trim(), '未知错误', code);
    assert.doesNotMatch(toast?.text ?? '', /未知错误/, code);
  }
  const { state } = apply(emptyState(), [
    envelope(1, 'error', {
      code: 'host_only_approval',
      capability: 'sessions.prompt',
      reason: 'host_only',
    }),
  ]);
  assert.match(state.toasts.at(-1)?.text ?? '', /只有主机能批准这个操作/);
});

test('T1226 a reason:ask WS error frame reads approval_id and says waiting for host', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', {
      code: 'guest_forbidden',
      capability: 'sessions.prompt',
      reason: 'ask',
      approval_id: 'perm_ws_1',
    }),
  ]);
  const toast = state.toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /已发送给主机审批（等待批准）/);
  assert.match(toast?.text ?? '', /perm_ws_1/);
  assert.match(toast?.text ?? '', /sessions\.prompt/);
});

test('T1226 an unknown code still shows the server message verbatim (not blind)', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'error', { code: 'future_code', message: '服务端新增的提示' }),
  ]);
  const toast = state.toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /future_code/);
  assert.match(toast?.text ?? '', /服务端新增的提示/);
});

/* -------------------------------------------------------------------------
 * T1370 — reasoning + text in one turn: announce part type before deltas
 * ---------------------------------------------------------------------- */

test('T1370 reasoning then text keeps both parts when each part.updated precedes its deltas', () => {
  // Real event order after the core fix: message.created -> reasoning
  // part.updated(empty) -> reasoning deltas -> text part.updated(empty) ->
  // text deltas -> trailing text snapshot -> trailing reasoning snapshot.
  // Before the fix the reasoning deltas arrived without a preceding
  // part.updated, were guessed into a `text` row, and the trailing reasoning
  // snapshot overwrote that row: the 987-char answer vanished until reload.
  const mid = 'msg_t1370';
  const reasoningId = 'part_reasoning_1';
  const textId = 'part_text_2';
  const reasoningText = '先想清楚：正文必须保住。';
  const body = '正'.repeat(987);

  const events = [
    envelope(1, 'message.created', { message: assistant(mid) }),
    envelope(2, 'part.updated', {
      message_id: mid,
      part: {
        id: reasoningId,
        message_id: mid,
        session: SESSION,
        idx: 0,
        type: 'reasoning',
        text: '',
      },
    }),
  ];
  for (let i = 0; i < reasoningText.length; i += 4) {
    events.push(
      envelope(events.length + 1, 'part.delta', {
        message_id: mid,
        part_id: reasoningId,
        delta: reasoningText.slice(i, i + 4),
      }),
    );
  }
  events.push(
    envelope(events.length + 1, 'part.updated', {
      message_id: mid,
      part: { id: textId, message_id: mid, session: SESSION, idx: 0, type: 'text', text: '' },
    }),
  );
  for (let i = 0; i < body.length; i += 16) {
    events.push(
      envelope(events.length + 1, 'part.delta', {
        message_id: mid,
        part_id: textId,
        delta: body.slice(i, i + 16),
      }),
    );
  }
  events.push(
    envelope(events.length + 1, 'part.updated', {
      message_id: mid,
      part: { id: textId, message_id: mid, session: SESSION, idx: 0, type: 'text', text: body },
    }),
    envelope(events.length + 2, 'part.updated', {
      message_id: mid,
      part: {
        id: reasoningId,
        message_id: mid,
        session: SESSION,
        idx: 0,
        type: 'reasoning',
        text: reasoningText,
      },
    }),
  );

  const { state } = apply(emptyState(), events);
  const rows = (state.parts[mid] ?? []).map((id) => state.partById[id]);
  const reasoningRows = rows.filter((row) => row?.type === 'reasoning');
  const textRows = rows.filter((row) => row?.type === 'text');
  assert.equal(reasoningRows.length, 1, `one reasoning row, got ${JSON.stringify(rows)}`);
  assert.equal(textRows.length, 1, `one text row, got ${JSON.stringify(rows)}`);
  assert.equal(reasoningRows[0].text, reasoningText);
  assert.equal(textRows[0].text.length, 987, 'the 987-char answer must survive');
  assert.equal(textRows[0].text, body);
});

/* -------------------------------------------------------------------------
 * T1381 — a multi-step tool turn stays running through `message.completed`
 * ---------------------------------------------------------------------- */

const runningSessionState = () => ({
  ...emptyState(),
  sessions: {
    [SESSION]: { id: SESSION, title: 't', cwd: '/tmp', model: 'm', status: 'running' },
  },
  sending: { [SESSION]: true },
});

test('T1381: message.completed closes only that model step — the turn stays running', () => {
  let { state } = apply(runningSessionState(), [
    envelope(1, 'turn.started', { message_id: 'msg_u' }),
    envelope(2, 'message.created', {
      message: { id: MESSAGE, session: SESSION, role: 'assistant', status: 'streaming' },
    }),
    envelope(3, 'message.completed', {
      message_id: MESSAGE,
      usage: { input_tokens: 10, output_tokens: 5 },
      notice: 'tools_only',
    }),
  ]);

  assert.equal(state.messageById[MESSAGE]?.status, 'completed', 'the step message is settled');
  assert.equal(
    state.messageById[MESSAGE]?.data?.notice,
    'tools_only',
    'the engine notice lands on the message (same as the snapshot)',
  );
  assert.equal(
    state.sessions[SESSION].status,
    'running',
    'nini publishes message.completed per model step; the turn is NOT over',
  );
  assert.equal(state.sending[SESSION], true, 'the request flag is not this event’s to clear');

  // The next step calls a tool: the session must still be running.
  ({ state } = apply(state, [
    envelope(4, 'tool.call', {
      message_id: MESSAGE,
      part_id: 'prt_tool',
      tool: 'bash',
      input: { command: 'ls' },
    }),
  ]));
  assert.equal(state.sessions[SESSION].status, 'running');

  // `tool.result` settles the part but does not end the turn either.
  ({ state } = apply(state, [
    envelope(5, 'tool.result', {
      message_id: MESSAGE,
      part_id: 'prt_tool',
      status: 'done',
      output: 'ok',
    }),
  ]));
  assert.equal(state.sessions[SESSION].status, 'running');

  // `turn.finished` is the real end: status + sending + pendingTurn all clear.
  ({ state } = apply(state, [envelope(6, 'turn.finished', { message_id: MESSAGE })]));
  assert.equal(state.sessions[SESSION].status, 'idle');
  assert.equal(state.sending[SESSION], false);
  assert.equal(state.pendingTurn?.[SESSION], false);
});

test('T1381: session.updated{idle} still ends the turn (server truth wins)', () => {
  const { state } = apply(runningSessionState(), [
    envelope(1, 'session.updated', {
      session: { id: SESSION, title: 't', cwd: '/tmp', model: 'm', status: 'idle' },
    }),
  ]);
  assert.equal(state.sessions[SESSION].status, 'idle');
});

test('T1381: live tool / streaming activity keeps the session running when status dropped', () => {
  // A missed `turn.started` / a step completion used to leave the row idle while
  // the tool card still said running. The live proof now restores the row.
  const idleSession = {
    ...emptyState(),
    sessions: {
      [SESSION]: { id: SESSION, title: 't', cwd: '/tmp', model: 'm', status: 'idle' },
    },
  };
  let { state } = apply(idleSession, [
    envelope(1, 'message.created', {
      message: { id: MESSAGE, session: SESSION, role: 'assistant', status: 'streaming' },
    }),
  ]);
  assert.equal(state.sessions[SESSION].status, 'running', 'a streaming message means a live turn');

  // Back to idle (server row), then an active tool part lands without tool.call.
  state = {
    ...state,
    sessions: { [SESSION]: { ...state.sessions[SESSION], status: 'idle' } },
  };
  ({ state } = apply(state, [
    envelope(2, 'part.updated', {
      message_id: MESSAGE,
      part: {
        id: 'prt_pending',
        message_id: MESSAGE,
        type: 'tool',
        tool: 'bash',
        state: { status: 'pending' },
      },
    }),
  ]));
  assert.equal(state.sessions[SESSION].status, 'running', 'a pending/running tool is live proof');

  // A finished tool is not proof: it never sets running by itself.
  state = {
    ...state,
    sessions: { [SESSION]: { ...state.sessions[SESSION], status: 'idle' } },
  };
  ({ state } = apply(state, [
    envelope(3, 'part.updated', {
      message_id: MESSAGE,
      part: {
        id: 'prt_pending',
        message_id: MESSAGE,
        type: 'tool',
        tool: 'bash',
        state: { status: 'done' },
      },
    }),
  ]));
  assert.equal(state.sessions[SESSION].status, 'idle');
});
