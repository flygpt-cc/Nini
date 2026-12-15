#!/usr/bin/env node
/**
 * T626 / requirements §14.14 — local-first echo, source of truth, visible
 * rollback, idempotent retry.
 *
 *   node apps/web/scripts/send-echo.test.mjs
 *
 * What must hold (each assertion is one line of the ticket):
 *
 *   1. the row is in `messages[session]` **before** any request resolves;
 *   2. the ack renames the local row — one id, one text part, no duplicate;
 *   3. a network failure keeps the row `failed` and the retry replays the
 *      **same** `client_request_id` (no second server row);
 *   4. a 4xx removes the row and puts the body back into the composer;
 *   5. >5 s without an ack flips the row to 「仍在发送」 (`stale`);
 *   6. the server's part supersedes the echo (no concatenation / two copies),
 *      and text drift is recorded in `mismatches`.
 *
 * This is the real store (`src/store/useStore.ts`), bundled with vite and
 * driven through `sendPrompt`/`retryOutbound`/`handleEvent` — no jsdom, no
 * mocked store. The transport is one fake `request` per test.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-send-echo-'));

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
    lib: {
      entry: {
        store: path.join(webDir, 'src/store/useStore.ts'),
        outbound: path.join(webDir, 'src/store/outbound.ts'),
      },
      formats: ['es'],
    },
    outDir,
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
  },
});

const { useStore } = await import(pathToFileURL(path.join(outDir, 'store.js')).href);
const { outboundCopyKey } = await import(pathToFileURL(path.join(outDir, 'outbound.js')).href);

test.after(() => {
  // A successful send arms the 10 s `pendingTurn` fallback (`opensTurn`); a
  // `turn.finished` retires it so this process can exit instead of idling 10 s.
  get().handleEvent({
    v: 1,
    seq: 10_000,
    ts: new Date().toISOString(),
    type: 'turn.finished',
    session: SESSION,
    data: {},
  });
  rmSync(outDir, { recursive: true, force: true });
});

const SESSION = 'ses_echo';
const get = () => useStore.getState();
const flushEvents = () => new Promise((resolve) => setTimeout(resolve, 60));

/** Fresh store state for one test; `transport` is the only wire. */
function reset(transport) {
  useStore.setState({
    sessions: {
      [SESSION]: {
        id: SESSION,
        title: 'echo',
        status: 'idle',
        updated_at: '2026-12-10T00:00:00.000Z',
      },
    },
    sessionOrder: [SESSION],
    activeSessionId: SESSION,
    transport,
    lastSeq: 0,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    outbound: {},
    mismatches: {},
    mismatchCount: 0,
    sending: {},
    pendingTurn: {},
    queues: {},
    history: {},
    toasts: [],
    draftRefill: null,
    busyNotice: null,
    imageNotice: null,
  });
}

/**
 * A transport whose `POST /prompt` is scripted per call. `script[i]` returns
 * either `{ result }` (resolve) or `{ error }` (reject); everything else
 * (`force-idle`, …) resolves empty. `bodies` keeps every prompt body.
 */
function scriptedTransport(script) {
  const calls = [];
  const bodies = [];
  let index = 0;
  const transport = {
    transport: {
      request(method, url, body) {
        calls.push({ method, url });
        if (method === 'POST' && url.endsWith('/prompt')) {
          bodies.push(body);
          const step = script[Math.min(index, script.length - 1)] ?? {};
          index += 1;
          if (step.error) return Promise.reject(step.error);
          return Promise.resolve(
            step.result ?? { message_id: `msg_srv_${index}`, session: SESSION },
          );
        }
        return Promise.resolve({});
      },
    },
  };
  return { transport, calls, bodies };
}

/** A prompt body the ack names, plus a hand-brake for in-flight assertions. */
function deferredTransport() {
  let release;
  const bodies = [];
  const transport = {
    transport: {
      request(method, url, body) {
        if (!(method === 'POST' && url.endsWith('/prompt'))) return Promise.resolve({});
        bodies.push(body);
        return new Promise((resolve) => {
          release = (result) => resolve(result ?? { message_id: 'msg_srv_1', session: SESSION });
        });
      },
    },
  };
  return { transport, bodies, release: (result) => release(result) };
}

/* -------------------------------------------------------------------------
 * 1. same-frame echo
 * ---------------------------------------------------------------------- */

test('1. the row is on screen the moment send starts — no promise awaited', async () => {
  const { transport, release } = deferredTransport();
  reset(transport);
  const pending = get().sendPrompt('hello');
  // Not awaiting yet: nothing on the wire has resolved.
  const state = get();
  const ids = state.messages[SESSION] ?? [];
  assert.equal(ids.length, 1, 'exactly one local row is painted');
  const localId = ids[0];
  assert.match(localId, /^local:/, 'the echo key is local:<uuid>');
  assert.equal(state.outbound[localId]?.status, 'sending');
  assert.equal(state.messageById[localId]?.role, 'user');
  assert.equal(state.partById[`${localId}:p0`]?.text, 'hello', 'the body is on screen');
  release();
  assert.equal(await pending, 'sent');
});

/* -------------------------------------------------------------------------
 * 2. ack renames the row (one message, one id, one part)
 * ---------------------------------------------------------------------- */

test('2. the ack renames the local row — one id, one text part', async () => {
  const { transport, release } = deferredTransport();
  reset(transport);
  const pending = get().sendPrompt('hello');
  const localId = get().messages[SESSION][0];
  release({ message_id: 'msg_srv_2', session: SESSION });
  assert.equal(await pending, 'sent');
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_2'], 'one id, in place');
  assert.equal(state.messageById[localId], undefined, 'local key removed from messageById');
  assert.equal(state.parts[localId], undefined, 'local key removed from parts');
  assert.equal(state.partById[`${localId}:p0`], undefined, 'placeholder part id renamed');
  assert.deepEqual(state.parts['msg_srv_2'], ['msg_srv_2:p0'], 'exactly one text part');
  assert.equal(state.outbound[localId], undefined);
  assert.equal(state.outbound['msg_srv_2']?.status, 'sent');
});

/* -------------------------------------------------------------------------
 * 3. network failure → failed row, retry replays the same request id
 * ---------------------------------------------------------------------- */

test('3. network failure keeps the row failed; retry reuses client_request_id', async () => {
  const { transport, bodies } = scriptedTransport([
    { error: new Error('socket hang up') },
    { result: { message_id: 'msg_srv_3', session: SESSION } },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('retry me'), 'failed');
  const localId = get().messages[SESSION][0];
  assert.match(localId, /^local:/, 'the failed row stays in the conversation');
  assert.equal(get().outbound[localId]?.status, 'failed');
  // The retry action is what the 「重试」 button calls.
  assert.equal(await get().retryOutbound(localId), 'sent');
  assert.equal(bodies.length, 2, 'two attempts');
  assert.ok(bodies[0].client_request_id, 'the first request carries a key');
  assert.equal(
    bodies[0].client_request_id,
    bodies[1].client_request_id,
    'the retry replays the SAME idempotency key',
  );
  assert.deepEqual(get().messages[SESSION], ['msg_srv_3'], 'still one row after the retry');
});

/* -------------------------------------------------------------------------
 * 4. 4xx → withdraw the row, restore the draft
 * ---------------------------------------------------------------------- */

test('4. a 4xx withdraws the local row and puts the body back in the composer', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(new Error('session not found'), {
        status: 404,
        code: 'session_not_found',
      }),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('gone'), 'failed');
  assert.deepEqual(get().messages[SESSION] ?? [], [], 'the row the server does not have is gone');
  assert.deepEqual(Object.keys(get().outbound), [], 'no delivery state left behind');
  assert.equal(get().draftRefill?.sessionId, SESSION);
  assert.equal(get().draftRefill?.text, 'gone', 'the body is back in the composer');
});

/* -------------------------------------------------------------------------
 * 5. >5 s without an ack changes the state (「仍在发送」)
 * ---------------------------------------------------------------------- */

test('5. an unacked row flips to 「仍在发送」 after 5 s', async (t) => {
  const { transport, release } = deferredTransport();
  reset(transport);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = get().sendPrompt('slow');
    const localId = get().messages[SESSION][0];
    assert.equal(get().outbound[localId]?.status, 'sending');
    assert.equal(get().outbound[localId]?.stale, undefined, 'quiet while it may still be normal');
    t.mock.timers.tick(4_999);
    assert.equal(get().outbound[localId]?.stale, undefined, 'not yet 5 s');
    t.mock.timers.tick(2);
    const entry = get().outbound[localId];
    assert.equal(entry?.status, 'sending', 'still in flight');
    assert.equal(entry?.stale, true, 'the 5 s mark is visible');
    assert.equal(outboundCopyKey(entry), 'chat.send.slow', 'copy switches to 「仍在发送」');
    release({ message_id: 'msg_srv_5', session: SESSION });
    assert.equal(await pending, 'sent');
  } finally {
    t.mock.timers.reset();
  }
});

/* -------------------------------------------------------------------------
 * 6. source of truth: the server part supersedes the echo
 * ---------------------------------------------------------------------- */

test('6. the server part supersedes the echo — one part, no concatenation', async () => {
  const { transport } = scriptedTransport([
    { result: { message_id: 'msg_srv_6', session: SESSION } },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('source of truth'), 'sent');
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: { id: 'msg_srv_6', session: SESSION, role: 'user', created_at: created },
    },
  });
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_6',
      part: { id: 'prt_6', message_id: 'msg_srv_6', type: 'text', text: 'source of truth' },
    },
  });
  await flushEvents();
  const state = get();
  assert.deepEqual(state.parts['msg_srv_6'], ['prt_6'], 'the placeholder yielded to the real part');
  assert.equal(state.partById['msg_srv_6:p0'], undefined, 'no leftover placeholder');
  assert.equal(state.partById['prt_6']?.text, 'source of truth');
  assert.equal(state.outbound['msg_srv_6']?.status, 'synced', 'sent → synced on the server frame');
  assert.equal(outboundCopyKey(state.outbound['msg_srv_6']), 'chat.send.synced');
  assert.equal(state.mismatchCount, 0, 'equal text is not a mismatch');
});

/* -------------------------------------------------------------------------
 * 7. text drift is recorded, and the server copy still wins
 * ---------------------------------------------------------------------- */

test('7. text drift lands in mismatches (counted); the server text is what renders', async () => {
  const { transport } = scriptedTransport([
    { result: { message_id: 'msg_srv_7', session: SESSION } },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('what I typed'), 'sent');
  const now = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: now,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_7',
      part: { id: 'prt_7', message_id: 'msg_srv_7', type: 'text', text: 'what the server kept' },
    },
  });
  await flushEvents();
  const state = get();
  const mismatch = state.mismatches['msg_srv_7:text'];
  assert.ok(mismatch, 'the disagreement is recorded');
  assert.equal(mismatch.expected, 'what I typed');
  assert.equal(mismatch.actual, 'what the server kept');
  assert.equal(state.mismatchCount, 1, 'and counted');
  assert.deepEqual(state.parts['msg_srv_7'], ['prt_7'], 'the server part is the only text part');
  assert.equal(state.partById['prt_7']?.text, 'what the server kept', 'no concatenation');
});

/* -------------------------------------------------------------------------
 * 9. the DOM hook exists (data-status is the assertable surface)
 * ---------------------------------------------------------------------- */

test('9. ChatView exposes the delivery state as data-status / data-stale', () => {
  const chat = readFileSync(path.resolve(webDir, 'src/components/ChatView.tsx'), 'utf8');
  assert.match(chat, /data-status=\{outbound\.status\}/, 'status is on the DOM');
  assert.match(chat, /data-stale=\{outbound\.stale === true \? 'true' : 'false'\}/);
  assert.match(chat, /data-testid="send-retry"/, 'the failed row carries the retry button');
  assert.match(chat, /t\(outboundCopyKey\(outbound\)\)/, 'the copy follows the status');
});

/* -------------------------------------------------------------------------
 * 8. 202 (queued) hands the row over to the QueueBar — one owner, no phantom
 * ---------------------------------------------------------------------- */

test('8. a 202 queued prompt leaves no ghost message row', async () => {
  const { transport } = scriptedTransport([
    { result: { queued: true, queue_id: 'q_1', position: 1 } },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('queued behind a turn'), 'queued');
  assert.deepEqual(get().messages[SESSION] ?? [], [], 'the FIFO owns it now, not the transcript');
  assert.equal(get().queues[SESSION]?.length, 1);
});

/* -------------------------------------------------------------------------
 * 10. T1217 — a §43 capability 403 names the permission, not `HTTP 403`
 * ---------------------------------------------------------------------- */

test('10. a 403 capability refusal names the capability (agent_tools_denied)', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(new Error('visitor denied'), {
        status: 403,
        code: 'agent_tools_denied',
        body: {
          code: 'agent_tools_denied',
          capability: 'agents.tools',
          reason: 'deny',
          message: '访客默认不能驱动会执行主机工具的 agent，请主机在访客权限里开启',
        },
      }),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('drive the session'), 'failed');
  const toast = get().toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /没有允许你驱动会执行工具的会话/);
  assert.match(toast?.text ?? '', /agents\.tools/);
  assert.doesNotMatch(toast?.text ?? '', /HTTP 403/, 'no raw HTTP status in the toast');
  assert.deepEqual(get().messages[SESSION] ?? [], [], 'the row the server refused is withdrawn');
});

test('10b. any other 403 carrying capability renders 「缺少权限：<capability>」', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(new Error('403 Forbidden'), {
        status: 403,
        code: 'guest_forbidden',
        body: { code: 'guest_forbidden', capability: 'sessions.prompt', reason: 'deny' },
      }),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('hi'), 'failed');
  const toast = get().toasts.at(-1);
  assert.match(toast?.text ?? '', /缺少权限：sessions\.prompt/);
  assert.doesNotMatch(toast?.text ?? '', /HTTP 403/);
});

/** Like `deferredTransport`, but every prompt call gets its own resolver. */
function queuedTransport() {
  const resolvers = [];
  const bodies = [];
  const transport = {
    transport: {
      request(method, url, body) {
        if (!(method === 'POST' && url.endsWith('/prompt'))) return Promise.resolve({});
        bodies.push(body);
        return new Promise((resolve) => resolvers.push(resolve));
      },
    },
  };
  return { transport, bodies, release: (index, result) => resolvers[index](result) };
}

/* -------------------------------------------------------------------------
 * 11. T1223 — the `message.created` frame beats the HTTP ack: still one row
 * ---------------------------------------------------------------------- */

test('11. a message.created frame that beats the ack still merges to one row', async () => {
  const { transport, release } = deferredTransport();
  reset(transport);
  const text = '本地E2e 验证';
  const pending = get().sendPrompt(text);
  const localId = get().messages[SESSION][0];
  assert.match(localId, /^local:/, 'the optimistic row is painted first');
  // 1) the server frame lands before the ack (the normal race).
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: { id: 'msg_srv_11', session: SESSION, role: 'user', created_at: created },
    },
  });
  await flushEvents();
  assert.ok(get().messageById['msg_srv_11'], 'the server row is in before the ack');
  // 2) the ack lands afterwards and must fold the local row into it.
  release({ message_id: 'msg_srv_11', session: SESSION });
  assert.equal(await pending, 'sent');
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_11'], 'one row — the local echo is gone');
  assert.equal(state.messageById[localId], undefined, 'local id removed from messageById');
  assert.equal(state.outbound[localId], undefined, 'local id removed from outbound');
  assert.deepEqual(
    Object.keys(state.outbound).filter((id) => id.startsWith('local:')),
    [],
    'no local: row survives anywhere in outbound',
  );
  assert.equal(
    state.outbound['msg_srv_11']?.status,
    'synced',
    'server row is settled, not sending',
  );
  assert.equal(state.outbound['msg_srv_11']?.stale, false);
  const userTexts = state.messages[SESSION].map((id) => {
    const message = state.messageById[id];
    if (message?.role !== 'user') return null;
    return (state.parts[id] ?? [])
      .map((partId) => state.partById[partId])
      .filter((part) => part?.type === 'text')
      .map((part) => part.text)
      .join('');
  }).filter((value) => value !== null);
  assert.deepEqual(userTexts, [text], 'the text appears exactly once, on one bubble');
  // The real server part then supersedes the carried placeholder — still one text.
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_11',
      part: { id: 'prt_11', message_id: 'msg_srv_11', type: 'text', text },
    },
  });
  await flushEvents();
  const after = get();
  assert.deepEqual(after.parts['msg_srv_11'], ['prt_11'], 'placeholder yielded to the real part');
  assert.equal(after.partById['msg_srv_11:p0'], undefined);
  assert.equal(after.outbound['msg_srv_11']?.status, 'synced');
});

/* -------------------------------------------------------------------------
 * 13. T1228 — network failure but the server did store it: the server frame
 *     must absorb the failed local echo (no second bubble).
 * ---------------------------------------------------------------------- */

test('13. T1228 — a message.created frame after a network failure absorbs the failed echo', async () => {
  const { transport } = scriptedTransport([{ error: new Error('socket hang up') }]);
  reset(transport);
  const text = '网络失败但服务端已落库';
  assert.equal(await get().sendPrompt(text), 'failed');
  const localId = get().messages[SESSION][0];
  assert.match(localId, /^local:/);
  assert.equal(get().outbound[localId]?.status, 'failed', 'the echo is failed before the frame');
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: {
        id: 'msg_srv_13',
        session: SESSION,
        role: 'user',
        created_at: created,
        content: text,
      },
    },
  });
  await flushEvents();
  let state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_13'], 'one bubble, not two');
  assert.equal(state.messageById[localId], undefined, 'local id gone from messageById');
  assert.equal(state.outbound[localId], undefined, 'local id gone from outbound');
  assert.equal(state.outbound['msg_srv_13']?.status, 'synced', 'the server row is settled');
  assert.equal(state.outbound['msg_srv_13']?.foldedFrom, localId, 'the fold is marked');
  assert.equal(state.outbound['msg_srv_13']?.error, undefined, 'the old failure line is cleared');
  assert.equal(state.outbound['msg_srv_13']?.stale, false);
  // The body arrives on `part.updated`: it supersedes the carried placeholder.
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_13',
      part: { id: 'prt_13', message_id: 'msg_srv_13', type: 'text', text },
    },
  });
  await flushEvents();
  state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_13'], 'still one bubble after the part');
  assert.deepEqual(state.parts['msg_srv_13'], ['prt_13'], 'placeholder yields to the real part');
  assert.equal(state.partById['msg_srv_13:p0'], undefined);
  assert.equal(state.partById[`${localId}:p0`], undefined);
  const userTexts = state.messages[SESSION].map((id) => state.messageById[id])
    .filter((message) => message?.role === 'user')
    .map((message) =>
      (state.parts[message.id] ?? [])
        .map((partId) => state.partById[partId])
        .filter((part) => part?.type === 'text')
        .map((part) => (part?.type === 'text' ? part.text : ''))
        .join(''),
    );
  assert.deepEqual(userTexts, [text], 'the prompt appears exactly once');
});

test('13b. T1228 — message.created without content folds once part.updated brings the text', async () => {
  const { transport } = scriptedTransport([{ error: new Error('socket hang up') }]);
  reset(transport);
  const text = '没有 content 的帧';
  assert.equal(await get().sendPrompt(text), 'failed');
  const localId = get().messages[SESSION][0];
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: { id: 'msg_srv_13b', session: SESSION, role: 'user', created_at: created },
    },
  });
  await flushEvents();
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_13b',
      part: { id: 'prt_13b', message_id: 'msg_srv_13b', type: 'text', text },
    },
  });
  await flushEvents();
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_13b'], 'two bubbles collapsed to one');
  assert.equal(state.outbound[localId], undefined);
  assert.equal(state.outbound['msg_srv_13b']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_13b']?.foldedFrom, localId);
  assert.deepEqual(state.parts['msg_srv_13b'], ['prt_13b']);
});

/* -------------------------------------------------------------------------
 * 13c. T1228 — the frame lands first, the HTTP failure lands after
 * ---------------------------------------------------------------------- */

test('13c. T1228 — a frame that folds the echo makes a later transport failure stale', async () => {
  let rejectPrompt;
  const text = '帧先到、请求后失败';
  const { transport } = resyncTransport({
    prompt: () =>
      new Promise((_resolve, reject) => {
        rejectPrompt = reject;
      }),
    snapshot: () => snapshotWith('unused', text, new Date().toISOString()),
  });
  reset(transport);
  const pending = get().sendPrompt(text);
  const localId = get().messages[SESSION][0];
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: {
        id: 'msg_srv_13c',
        session: SESSION,
        role: 'user',
        created_at: created,
        content: text,
      },
    },
  });
  await flushEvents();
  assert.deepEqual(get().messages[SESSION], ['msg_srv_13c'], 'one bubble before the HTTP settles');
  assert.equal(get().outbound[localId], undefined);
  rejectPrompt(new Error('socket hang up'));
  assert.equal(await pending, 'sent', 'the stale network failure is not a failed send');
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_13c'], 'still one bubble');
  assert.equal(state.outbound['msg_srv_13c']?.status, 'synced');
  assert.deepEqual(state.toasts, [], 'no failure toast over the delivered row');
});

/** A transport that can answer the list/snapshot reads `resync()` makes. */
function resyncTransport({ prompt, snapshot }) {
  const bodies = [];
  const transport = {
    transport: {
      request(method, url, body) {
        if (method === 'POST' && url.endsWith('/prompt')) {
          bodies.push(body);
          return prompt(body);
        }
        if (method === 'GET' && url.includes(`/api/sessions/${SESSION}/snapshot`)) {
          return Promise.resolve(snapshot());
        }
        return Promise.resolve({});
      },
    },
    async listSessions() {
      const page = [
        {
          id: SESSION,
          title: 'echo',
          status: 'idle',
          updated_at: '2026-12-10T00:00:00.000Z',
        },
      ];
      Object.defineProperties(page, {
        items: { value: page, enumerable: false, configurable: true },
        hasMore: { value: false, enumerable: false, configurable: true },
        nextBefore: { value: null, enumerable: false, configurable: true },
      });
      return page;
    },
    async *events() {
      // The rebuild only needs an iterable stream; no replayed frames here.
    },
  };
  return { transport, bodies };
}

function snapshotWith(id, text, createdAt) {
  return {
    session: {
      id: SESSION,
      title: 'echo',
      status: 'idle',
      updated_at: createdAt,
    },
    last_seq: 5,
    messages: [{ id, session: SESSION, role: 'user', created_at: createdAt }],
    parts: [{ id: `prt_${id}`, message_id: id, type: 'text', text }],
  };
}

/* -------------------------------------------------------------------------
 * 14. T1228 — snapshot rebuild (`resync`) with a failed echo the snapshot has
 * ---------------------------------------------------------------------- */

test('14. T1228 — resync folds a failed local echo the snapshot already contains', async () => {
  const text = '重建前的失败行';
  const { transport } = resyncTransport({
    prompt: () => Promise.reject(new Error('socket hang up')),
    snapshot: () => snapshotWith('msg_srv_14', text, new Date().toISOString()),
  });
  reset(transport);
  assert.equal(await get().sendPrompt(text), 'failed');
  const localId = get().messages[SESSION][0];
  assert.match(localId, /^local:/);
  assert.equal(get().outbound[localId]?.status, 'failed');
  await get().resync();
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_14'], 'no side-by-side local + server row');
  assert.equal(state.messageById[localId], undefined);
  assert.equal(state.outbound[localId], undefined, 'no local: entry survives the rebuild');
  assert.equal(state.outbound['msg_srv_14']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_14']?.foldedFrom, localId);
  assert.deepEqual(state.parts['msg_srv_14'], ['prt_msg_srv_14']);
});

/* -------------------------------------------------------------------------
 * 15. T1228 — snapshot rebuild (`resync`) with an in-flight echo in the snapshot
 * ---------------------------------------------------------------------- */

test('15. T1228 — resync folds a sending local echo the snapshot already contains', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const text = '在飞但已落库';
    const { transport } = resyncTransport({
      prompt: () => new Promise(() => {}),
      snapshot: () => snapshotWith('msg_srv_15', text, new Date().toISOString()),
    });
    reset(transport);
    const pending = get().sendPrompt(text);
    const localId = get().messages[SESSION][0];
    assert.match(localId, /^local:/);
    assert.equal(get().outbound[localId]?.status, 'sending');
    await get().resync();
    const state = get();
    assert.deepEqual(
      state.messages[SESSION],
      ['msg_srv_15'],
      'sending echo folded into snapshot row',
    );
    assert.equal(state.messageById[localId], undefined);
    assert.equal(state.outbound[localId], undefined);
    assert.equal(state.outbound['msg_srv_15']?.status, 'synced');
    assert.equal(state.outbound['msg_srv_15']?.foldedFrom, localId);
    // Keep the unused promise referenced so a later rejection is visible.
    void pending;
  } finally {
    t.mock.timers.reset();
  }
});

/* -------------------------------------------------------------------------
 * 16. T1228 — identical text outside the time window is a *different* message
 * ---------------------------------------------------------------------- */

test('16. T1228 — an old identical snapshot row is not claimed by a new failed echo', async () => {
  const text = '同一句话';
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { transport } = resyncTransport({
    prompt: () => Promise.reject(new Error('socket hang up')),
    snapshot: () => snapshotWith('msg_srv_old', text, old),
  });
  reset(transport);
  assert.equal(await get().sendPrompt(text), 'failed');
  const localId = get().messages[SESSION][0];
  assert.match(localId, /^local:/);
  await get().resync();
  const state = get();
  assert.equal(
    state.messageById[localId]?.role,
    'user',
    'yesterday’s row does not absorb the echo',
  );
  assert.equal(state.outbound[localId]?.status, 'failed', 'the failed echo is restored as before');
  assert.ok(state.messageById['msg_srv_old'], 'the old server row stays');
});

/* -------------------------------------------------------------------------
 * 12. T1223 — two identical texts in flight must not cross-rename
 * ---------------------------------------------------------------------- */

test('12. two identical texts in flight — each ack renames its own local row', async () => {
  const { transport, bodies, release } = queuedTransport();
  reset(transport);
  const text = '本地E2e 验证';
  const pendingA = get().sendPrompt(text);
  // Make the second local row strictly newer so a text-only lookup prefers it.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const pendingB = get().sendPrompt(text);
  const [localA, localB] = get().messages[SESSION];
  assert.notEqual(localA, localB);
  assert.equal(bodies.length, 2);
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: { id: 'msg_srv_12a', session: SESSION, role: 'user', created_at: created },
    },
  });
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: { id: 'msg_srv_12b', session: SESSION, role: 'user', created_at: created },
    },
  });
  await flushEvents();
  // The first request's ack lands while the newer identical row is still sending.
  release(0, { message_id: 'msg_srv_12a', session: SESSION });
  assert.equal(await pendingA, 'sent');
  release(1, { message_id: 'msg_srv_12b', session: SESSION });
  assert.equal(await pendingB, 'sent');
  const state = get();
  assert.deepEqual(
    Object.keys(state.outbound).sort(),
    ['msg_srv_12a', 'msg_srv_12b'],
    'only the two server ids remain in outbound',
  );
  assert.equal(state.outbound['msg_srv_12a']?.localId, localA, 'ack A renamed local row A');
  assert.equal(state.outbound['msg_srv_12b']?.localId, localB, 'ack B renamed local row B');
  assert.equal(
    state.outbound['msg_srv_12a']?.clientRequestId,
    bodies[0].client_request_id,
    'server row A keeps request A idempotency key',
  );
  assert.equal(
    state.outbound['msg_srv_12b']?.clientRequestId,
    bodies[1].client_request_id,
    'server row B keeps request B idempotency key',
  );
  assert.equal(state.messageById[localA], undefined);
  assert.equal(state.messageById[localB], undefined);
  assert.deepEqual(state.messages[SESSION], ['msg_srv_12a', 'msg_srv_12b']);
  assert.equal(state.outbound['msg_srv_12a']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_12b']?.status, 'synced');
});

/* -------------------------------------------------------------------------
 * 10c–10f. T1226 — named server refusals on the prompt path
 * ---------------------------------------------------------------------- */

test('10c. reason:ask + approval_id on the prompt path says waiting for the host', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(new Error('POST /api/sessions/ses_echo/prompt 失败（RPC 403）'), {
        status: 403,
        code: 'guest_forbidden',
        body: {
          code: 'guest_forbidden',
          capability: 'sessions.prompt',
          reason: 'ask',
          approval_id: 'perm_req_9',
        },
      }),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('please'), 'failed');
  const toast = get().toasts.at(-1);
  assert.equal(toast?.kind, 'error');
  assert.match(toast?.text ?? '', /已发送给主机审批（等待批准）/);
  assert.match(toast?.text ?? '', /perm_req_9/);
  assert.match(toast?.text ?? '', /sessions\.prompt/);
  assert.deepEqual(get().messages[SESSION] ?? [], []);
});

test('10d. host_only_approval names the host-only rule, not a generic 403', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(new Error('only the host may resolve a host-only approval'), {
        status: 403,
        code: 'host_only_approval',
        body: {
          code: 'host_only_approval',
          capability: 'sessions.prompt',
          reason: 'host_only',
          request_id: 'perm_host_1',
        },
      }),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('approve'), 'failed');
  const toast = get().toasts.at(-1);
  assert.match(toast?.text ?? '', /只有主机能批准这个操作/);
  assert.doesNotMatch(toast?.text ?? '', /HTTP 403/);
});

test('10e. store_busy 503 shows the store copy instead of raw HTTP 503', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(
        new Error('the session store is busy; nothing was written — retry the request'),
        {
          status: 503,
          code: 'store_busy',
        },
      ),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('retry later'), 'failed');
  const toast = get().toasts.at(-1);
  assert.match(toast?.text ?? '', /存储正忙/);
  assert.match(toast?.text ?? '', /没有写入/);
  assert.doesNotMatch(toast?.text ?? '', /中继|relay/i);
});

test('10f. an unknown code still shows the server message verbatim (not blind)', async () => {
  const { transport } = scriptedTransport([
    {
      error: Object.assign(new Error('服务端的新提示'), {
        status: 500,
        code: 'future_code',
      }),
    },
  ]);
  reset(transport);
  assert.equal(await get().sendPrompt('hello'), 'failed');
  const toast = get().toasts.at(-1);
  assert.match(toast?.text ?? '', /服务端的新提示/);
  assert.doesNotMatch(toast?.text ?? '', /未知错误/);
});

test('10g. T1227: generic REST 4xx drops the HTTP tail for known capability refusals, keeps it for unknown errors', async () => {
  // A non-send surface (`loadProviders` uses the shared `errorMessage`): a 403
  // carrying a capability renders the localized sentence with no `（HTTP 403）`.
  const deniedTransport = {
    transport: {
      request() {
        return Promise.reject(
          Object.assign(new Error('403 Forbidden'), {
            status: 403,
            code: 'guest_forbidden',
            body: { code: 'guest_forbidden', capability: 'providers.manage', reason: 'deny' },
          }),
        );
      },
    },
  };
  reset(deniedTransport);
  await get().loadProviders();
  assert.match(get().providersError ?? '', /缺少权限：providers\.manage/);
  assert.doesNotMatch(get().providersError ?? '', /HTTP 403/);
  // Structural source guard: the unknown-error branch still appends `（HTTP N）`.
  const storeSource = readFileSync(path.join(webDir, 'src/store/useStore.ts'), 'utf8');
  assert.match(
    storeSource,
    /function errorMessage\(error: unknown\): string \{[\s\S]*?permissionDeniedFromError\(error\)[\s\S]*?（HTTP \$\{error\.status\}）/,
  );
});

/* -------------------------------------------------------------------------
 * 17–20c. T1230 — fold by the exact `client_request_id` field (pure-attachment
 * prompts and clock skew), with an attachment-fingerprint fallback when the
 * field is absent / expired, and the old time-window rule kept for no-key rows.
 * ---------------------------------------------------------------------- */

const ATTACHMENT = {
  type: 'image',
  name: 'shot.png',
  mime: 'image/png',
  size: 1234,
  id: 'att_t1230',
  sha256: 'a'.repeat(64),
};

test('17. T1230 — pure-attachment prompt folds by client_request_id into one bubble', async () => {
  const { transport, bodies } = scriptedTransport([{ error: new Error('socket hang up') }]);
  reset(transport);
  assert.equal(await get().sendPrompt('', [ATTACHMENT]), 'failed');
  const localId = get().messages[SESSION][0];
  assert.match(localId, /^local:/);
  const key = bodies[0].client_request_id;
  assert.ok(key, 'the prompt carried an idempotency key');
  assert.equal(get().outbound[localId]?.text, '', 'the local row has no text');
  assert.deepEqual(get().parts[localId], [`${localId}:a0`], 'only the attachment part');
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: {
        id: 'msg_srv_17',
        session: SESSION,
        role: 'user',
        created_at: created,
        client_request_id: key,
      },
    },
  });
  await flushEvents();
  const state = get();
  assert.equal(
    state.messageById['msg_srv_17']?.client_request_id,
    key,
    'the wire field is parsed into Message',
  );
  assert.deepEqual(state.messages[SESSION], ['msg_srv_17'], 'one bubble, not two');
  assert.equal(state.messageById[localId], undefined, 'local id gone from messageById');
  assert.equal(state.outbound[localId], undefined, 'local id gone from outbound');
  assert.equal(state.outbound['msg_srv_17']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_17']?.foldedFrom, localId);
  // The real file part supersedes the carried optimistic placeholder.
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_17',
      part: {
        id: 'prt_17',
        message_id: 'msg_srv_17',
        type: 'file',
        state: {
          id: ATTACHMENT.id,
          name: ATTACHMENT.name,
          mime: ATTACHMENT.mime,
          size: ATTACHMENT.size,
          sha256: ATTACHMENT.sha256,
        },
      },
    },
  });
  await flushEvents();
  const after = get();
  assert.deepEqual(after.messages[SESSION], ['msg_srv_17'], 'still one bubble');
  assert.deepEqual(after.parts['msg_srv_17'], ['prt_17'], 'placeholder yielded to the real part');
  assert.equal(after.partById['msg_srv_17:a0'], undefined, 'no leftover placeholder');
});

test('18. T1230 — clock skew beyond 5 min still folds by client_request_id', async () => {
  const { transport, bodies } = scriptedTransport([{ error: new Error('socket hang up') }]);
  reset(transport);
  const text = '时钟偏差也折成一行';
  assert.equal(await get().sendPrompt(text), 'failed');
  const localId = get().messages[SESSION][0];
  const key = bodies[0].client_request_id;
  const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: tenMinutesAgo,
    type: 'message.created',
    session: SESSION,
    data: {
      message: {
        id: 'msg_srv_18',
        session: SESSION,
        role: 'user',
        created_at: tenMinutesAgo,
        content: text,
        client_request_id: key,
      },
    },
  });
  await flushEvents();
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_18'], 'one bubble despite 10 min skew');
  assert.equal(state.outbound[localId], undefined);
  assert.equal(state.outbound['msg_srv_18']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_18']?.foldedFrom, localId);
});

test('19. T1230 — a 10-minute-old identical row with no key is NOT claimed (window kept)', async () => {
  const { transport } = scriptedTransport([{ error: new Error('socket hang up') }]);
  reset(transport);
  const text = '没有 key 的旧同文';
  assert.equal(await get().sendPrompt(text), 'failed');
  const localId = get().messages[SESSION][0];
  const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: tenMinutesAgo,
    type: 'message.created',
    session: SESSION,
    data: {
      message: {
        id: 'msg_srv_19',
        session: SESSION,
        role: 'user',
        created_at: tenMinutesAgo,
        content: text,
      },
    },
  });
  await flushEvents();
  const state = get();
  assert.equal(state.outbound[localId]?.status, 'failed', 'the echo is not claimed by the old row');
  assert.ok(state.messageById['msg_srv_19'], 'the old server row stays');
  assert.equal(state.messages[SESSION].length, 2, 'the heuristic did not over-match');
});

test('20. T1230 — pure-attachment fallback with null key matches by attachment fingerprint', async () => {
  const { transport } = scriptedTransport([{ error: new Error('socket hang up') }]);
  reset(transport);
  assert.equal(await get().sendPrompt('', [ATTACHMENT]), 'failed');
  const localId = get().messages[SESSION][0];
  const created = new Date().toISOString();
  get().handleEvent({
    v: 1,
    seq: 1,
    ts: created,
    type: 'message.created',
    session: SESSION,
    data: {
      message: {
        id: 'msg_srv_20',
        session: SESSION,
        role: 'user',
        created_at: created,
        client_request_id: null,
      },
    },
  });
  await flushEvents();
  assert.equal(
    get().outbound[localId]?.status,
    'failed',
    'an attachment-less frame does not blindly claim the echo',
  );
  assert.equal(get().messages[SESSION].length, 2, 'still two rows before the file part');
  get().handleEvent({
    v: 1,
    seq: 2,
    ts: created,
    type: 'part.updated',
    session: SESSION,
    data: {
      message_id: 'msg_srv_20',
      part: {
        id: 'prt_20',
        message_id: 'msg_srv_20',
        type: 'file',
        state: {
          id: ATTACHMENT.id,
          name: ATTACHMENT.name,
          mime: ATTACHMENT.mime,
          size: ATTACHMENT.size,
          sha256: ATTACHMENT.sha256,
        },
      },
    },
  });
  await flushEvents();
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_20'], 'one bubble after the file part');
  assert.equal(state.outbound[localId], undefined);
  assert.equal(state.outbound['msg_srv_20']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_20']?.foldedFrom, localId);
  assert.deepEqual(state.parts['msg_srv_20'], ['prt_20']);
});

function snapshotWithAttachment(id, createdAt, state) {
  return {
    session: {
      id: SESSION,
      title: 'echo',
      status: 'idle',
      updated_at: createdAt,
    },
    last_seq: 5,
    messages: [{ id, session: SESSION, role: 'user', created_at: createdAt }],
    parts: [{ id: `prt_${id}`, message_id: id, type: 'file', state }],
  };
}

test('20b. T1230 — resync folds a pure-attachment failed echo by attachment fingerprint', async () => {
  const { transport } = resyncTransport({
    prompt: () => Promise.reject(new Error('socket hang up')),
    snapshot: () =>
      snapshotWithAttachment('msg_srv_20b', new Date().toISOString(), {
        id: ATTACHMENT.id,
        name: ATTACHMENT.name,
        mime: ATTACHMENT.mime,
        size: ATTACHMENT.size,
        sha256: ATTACHMENT.sha256,
      }),
  });
  reset(transport);
  assert.equal(await get().sendPrompt('', [ATTACHMENT]), 'failed');
  const localId = get().messages[SESSION][0];
  await get().resync();
  const state = get();
  assert.deepEqual(state.messages[SESSION], ['msg_srv_20b'], 'one bubble after the rebuild');
  assert.equal(state.messageById[localId], undefined);
  assert.equal(state.outbound[localId], undefined);
  assert.equal(state.outbound['msg_srv_20b']?.status, 'synced');
  assert.equal(state.outbound['msg_srv_20b']?.foldedFrom, localId);
});

test('20c. T1230 — a different attachment never absorbs the pure-attachment echo', async () => {
  const { transport } = resyncTransport({
    prompt: () => Promise.reject(new Error('socket hang up')),
    snapshot: () =>
      snapshotWithAttachment('msg_srv_20c', new Date().toISOString(), {
        id: 'att_other',
        name: 'other.png',
        mime: 'image/png',
        size: 999,
        sha256: 'b'.repeat(64),
      }),
  });
  reset(transport);
  assert.equal(await get().sendPrompt('', [ATTACHMENT]), 'failed');
  const localId = get().messages[SESSION][0];
  await get().resync();
  const state = get();
  assert.equal(state.outbound[localId]?.status, 'failed', 'the echo keeps its own row');
  assert.ok(state.messageById['msg_srv_20c'], 'the different attachment row stays');
  assert.notEqual(state.messages[SESSION].length, 1, 'not folded together');
});
