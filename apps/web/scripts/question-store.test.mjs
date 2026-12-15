#!/usr/bin/env node
/**
 * 决策卡（`question`）—— HTTP 落地与 store 语义（无浏览器）。
 *
 *   node apps/web/scripts/question-store.test.mjs
 *
 * 钉住契约 §3 / §4 的**线上**行为，以及「谁说的算」：
 *
 *   1. 提交体就是 `{answers, by:"web"}`，路径是 `POST /api/questions/{id}`；
 *   2. **以服务端返回的 answers 为准** —— 别人先答了，本地那些选择一个字都不
 *      许覆盖响应里的那一份（幂等 / 先到先得）；
 *   3. 404 `unknown_question` / 400 `bad_answers` / 网络失败 → 卡片留在待答，
 *      带可读错误（`kind`）+ 重试；选择不被清掉；
 *   4. `question.requested` 按 id 去重、按到达顺序排队；`question.resolved`
 *      只把那一张变成只读，不动其它待答的；
 *   5. `GET /api/questions?session=` 只在能力位存在时发，且与会话绑定。
 *
 * store 由 vite 现场打包（同 `send-echo.test.mjs`），transport 是每个用例一个的
 * 假对象 —— 走的就是 `submitQuestion` / `handleEvent` 的真实代码。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-question-store-'));

await build({
  configFile: false,
  logLevel: 'error',
  resolve: {
    alias: {
      '@nini/sdk-ts': path.join(repoRoot, 'packages/nini-sdk-ts/src/index.ts'),
      '@nini/client-data': path.join(repoRoot, 'packages/nini-client-data/src/index.ts'),
    },
  },
  build: {
    lib: { entry: { store: path.join(webDir, 'src/store/useStore.ts') }, formats: ['es'] },
    outDir,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
  },
});

const { useStore } = await import(pathToFileURL(path.join(outDir, 'store.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SESSION = 'ses_qst';
const get = () => useStore.getState();
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

const OPTIONS = [
  { label: '表驱动', description: '一张表' },
  { label: '模块自注册', description: '各管各的' },
  { label: '保持现状', description: '只补测试' },
];

function request(overrides = {}) {
  return {
    id: 'qst_a',
    session: SESSION,
    tool_call_id: 'call_1',
    created_at: '2026-12-13T00:00:00.000Z',
    expires_at: '2026-12-13T00:30:00.000Z',
    questions: [{ question: '用哪种写法？', header: '实现', options: OPTIONS, multiple: false }],
    ...overrides,
  };
}

function secondRequest(overrides = {}) {
  return request({
    id: 'qst_b',
    tool_call_id: 'call_2',
    created_at: '2026-12-13T00:02:00.000Z',
    questions: [{ question: '要动哪些目录？', header: '范围', options: OPTIONS, multiple: true }],
    ...overrides,
  });
}

/** 一个脚本化的 transport：`handler(method, url, body)` 每次调用一行账。 */
function scriptedTransport(handler) {
  const calls = [];
  const transport = {
    transport: {
      request(method, url, body) {
        calls.push({ method, url, body });
        return Promise.resolve(handler(method, url, body));
      },
    },
  };
  return { transport, calls };
}

function reset(transport, { capabilities = ['questions'], questions = [] } = {}) {
  useStore.setState({
    sessions: {
      [SESSION]: {
        id: SESSION,
        title: 'q',
        status: 'running',
        updated_at: '2026-12-13T00:00:00.000Z',
      },
    },
    sessionOrder: [SESSION],
    activeSessionId: SESSION,
    transport,
    server: {
      server_id: 'srv',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      capabilities,
    },
    questions,
    partById: {},
    parts: {},
    lastSeq: 0,
    toasts: [],
  });
}

function deliver(type, data, seq = 1) {
  get().handleEvent({
    v: 1,
    seq,
    ts: new Date().toISOString(),
    type,
    session: SESSION,
    data,
  });
}

/* -------------------------------------------------------------- 1. submit */

test('submit posts exactly {answers, by:"web"} and lands the server answers', async () => {
  const { transport, calls } = scriptedTransport(() => ({
    ok: true,
    request_id: 'qst_a',
    status: 'resolved',
    answers: [['表驱动']],
    by: 'web',
    tool_call_id: 'call_1',
  }));
  reset(transport);
  deliver('question.requested', { request: request() });
  await settle();
  assert.equal(get().questions.length, 1);
  assert.equal(get().questions[0].resolution, undefined, 'requested only queues the card');

  await get().submitQuestion('qst_a', [['表驱动']]);
  assert.deepEqual(calls, [
    { method: 'POST', url: '/api/questions/qst_a', body: { answers: [['表驱动']], by: 'web' } },
  ]);
  const entry = get().questions[0];
  assert.deepEqual(entry.resolution.answers, [['表驱动']]);
  assert.equal(entry.resolution.by, 'web');
  assert.equal(entry.submitting, false);
  assert.equal(entry.error, undefined);
});

test('the server response wins over what this console just sent', async () => {
  // Someone on the CLI answered first; the response is the stored copy.
  const { transport } = scriptedTransport(() => ({
    ok: true,
    request_id: 'qst_a',
    status: 'resolved',
    answers: [['模块自注册']],
    by: 'cli',
    tool_call_id: 'call_1',
  }));
  reset(transport);
  deliver('question.requested', { request: request() });
  await settle();

  await get().submitQuestion('qst_a', [['表驱动']]);
  const entry = get().questions[0];
  assert.deepEqual(
    entry.resolution.answers,
    [['模块自注册']],
    'never optimistically paint the local answers',
  );
  assert.equal(entry.resolution.by, 'cli');
});

/* --------------------------------------------------------------- 2. errors */

async function failsWith(makeError, expectedKind) {
  const { transport } = scriptedTransport(() => Promise.reject(makeError()));
  reset(transport);
  deliver('question.requested', { request: request() });
  await settle();
  await get().submitQuestion('qst_a', [['表驱动']]);
  const entry = get().questions[0];
  assert.equal(entry.resolution, undefined, 'a failed submit leaves the card pending');
  assert.equal(entry.submitting, false, 'the spinner stops so retry is possible');
  assert.equal(entry.error.kind, expectedKind);
  assert.ok(entry.error.message.length > 0, 'the raw message is kept for the copy');
  // 选择保留：卡片的状态机压根没被重置（entry 上只有 error 变了）。
  return entry;
}

test('404 unknown_question keeps the card pending with a retryable error', async () => {
  const entry = await failsWith(() => {
    const error = new Error('unknown question');
    error.status = 404;
    error.code = 'unknown_question';
    return error;
  }, 'unknown');
  assert.equal(entry.error.code, 'unknown_question');
});

test('400 bad_answers and a network failure are told apart', async () => {
  await failsWith(() => {
    const error = new Error('bad answers');
    error.status = 400;
    error.code = 'bad_answers';
    return error;
  }, 'bad_answers');
  await failsWith(() => new Error('Failed to fetch'), 'network');
});

test('a retry after a failure submits again and can succeed', async () => {
  let attempt = 0;
  const { transport, calls } = scriptedTransport(() => {
    attempt += 1;
    if (attempt === 1) {
      const error = new Error('unknown question');
      error.status = 404;
      error.code = 'unknown_question';
      throw error;
    }
    return {
      ok: true,
      request_id: 'qst_a',
      status: 'resolved',
      answers: [['保持现状']],
      by: 'web',
    };
  });
  reset(transport);
  deliver('question.requested', { request: request() });
  await settle();

  await get().submitQuestion('qst_a', [['表驱动']]);
  assert.equal(get().questions[0].error.kind, 'unknown');

  await get().submitQuestion('qst_a', [['保持现状']]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { answers: [['保持现状']], by: 'web' });
  assert.deepEqual(get().questions[0].resolution.answers, [['保持现状']]);
  assert.equal(get().questions[0].error, undefined, 'a successful retry clears the error');
});

/* ---------------------------------------------------------------- 3. events */

test('requested frames queue in arrival order; a replay does not duplicate', async () => {
  const { transport } = scriptedTransport(() => ({}));
  reset(transport);
  deliver('question.requested', { request: request() }, 1);
  deliver('question.requested', { request: secondRequest() }, 2);
  deliver('question.requested', { request: request() }, 3);
  await settle();
  assert.deepEqual(
    get().questions.map((entry) => entry.request.id),
    ['qst_a', 'qst_b'],
    'arrival order, deduped by id',
  );
});

test('real daemon ids: tool.call call_id and snapshot tool.call_id land on the part', async () => {
  // T789 / EVAL-20261215-030: the live event and the snapshot both carry the
  // model call id; the part row must keep it so the card can find its request.
  const { transport } = scriptedTransport(() => ({}));
  reset(transport);
  const partId = 'part_001a279a37d3d55d6cebe';
  const callId = 'call_web_single';
  deliver('question.requested', { request: request({ tool_call_id: callId }) }, 1);
  deliver(
    'tool.call',
    { message_id: 'msg_1', part_id: partId, tool: 'question', input: {}, call_id: callId },
    2,
  );
  await settle();
  assert.equal(get().partById[partId].call_id, callId);

  deliver(
    'part.updated',
    {
      message_id: 'msg_1',
      part: {
        id: 'part_snapshot',
        message_id: 'msg_1',
        type: 'tool',
        tool: { name: 'question', input: {}, call_id: 'call_snapshot' },
        state: { status: 'pending' },
      },
    },
    3,
  );
  await settle();
  assert.equal(get().partById.part_snapshot.call_id, 'call_snapshot');

  deliver(
    'tool.result',
    { message_id: 'msg_1', part_id: partId, status: 'completed', output: 'ok', duration_ms: 2 },
    4,
  );
  await settle();
  assert.equal(get().partById[partId].call_id, callId, 'tool.result keeps the call id');
});

test('resolved by another device keeps one read-only row and leaves the queue intact', async () => {
  const { transport } = scriptedTransport(() => ({}));
  reset(transport);
  deliver('question.requested', { request: request() }, 1);
  deliver('question.requested', { request: secondRequest() }, 2);
  await settle();

  deliver(
    'question.resolved',
    {
      request_id: 'qst_a',
      answers: [['模块自注册']],
      by: 'cli',
      tool_call_id: 'call_1',
      reason: null,
    },
    3,
  );
  await settle();
  const rows = get().questions;
  assert.equal(rows.length, 2, 'the answered card stays as one read-only row');
  assert.equal(rows[0].resolution.by, 'cli');
  assert.deepEqual(rows[0].resolution.answers, [['模块自注册']]);
  assert.equal(rows[0].resolution.status, 'resolved');
  assert.equal(rows[1].resolution, undefined, 'the next card keeps waiting');
});

test('a timeout resolves as expired with empty answers', async () => {
  const { transport } = scriptedTransport(() => ({}));
  reset(transport);
  deliver('question.requested', { request: request() }, 1);
  await settle();
  deliver(
    'question.resolved',
    { request_id: 'qst_a', answers: [[]], by: 'system', tool_call_id: 'call_1', reason: 'timeout' },
    2,
  );
  await settle();
  const entry = get().questions[0];
  assert.equal(entry.resolution.status, 'expired');
  assert.equal(entry.resolution.reason, 'timeout');
  assert.deepEqual(entry.resolution.answers, [[]]);
});

test('the questions slice is dropped when its session is deleted', async () => {
  const { transport } = scriptedTransport(() => ({}));
  reset(transport);
  deliver('question.requested', { request: request() }, 1);
  await settle();
  assert.equal(get().questions.length, 1, 'the card is queued before the delete');
  deliver('session.deleted', { session_id: SESSION }, 2);
  await settle();
  assert.deepEqual(get().questions, []);
});

/* -------------------------------------------------------------- 4. refresh */

test('GET /api/questions is gated by the capability bit and scoped to the session', async () => {
  const without = scriptedTransport(() => ({ questions: [] }));
  reset(without.transport, { capabilities: ['files', 'permissions'] });
  await get().refreshQuestions(SESSION);
  assert.equal(without.calls.length, 0, 'an old daemon gets no decision-card request at all');

  const withBit = scriptedTransport(() => ({ questions: [request()] }));
  reset(withBit.transport);
  await get().refreshQuestions(SESSION);
  assert.deepEqual(withBit.calls, [
    { method: 'GET', url: `/api/questions?session=${SESSION}`, body: undefined },
  ]);
  assert.deepEqual(
    get().questions.map((entry) => entry.request.id),
    ['qst_a'],
    'pending cards that predate the reconnect are restored',
  );
});

test('refresh keeps a known card in place instead of duplicating it', async () => {
  const { transport } = scriptedTransport(() => ({ questions: [request()] }));
  reset(transport);
  deliver('question.requested', { request: request() }, 1);
  await settle();
  await get().refreshQuestions(SESSION);
  assert.equal(get().questions.length, 1);
});
