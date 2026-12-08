#!/usr/bin/env node
/**
 * Queue reconciliation (contract §28) — the two halves of the ghost-row bug.
 *
 *   node apps/web/scripts/queue-reconcile.test.mjs
 *
 * The FIFO lives in the daemon's **memory** (`runtime._prompt_queues`), so a
 * restart empties it while an open tab still holds the optimistic rows. Two
 * consequences, both pinned here at the store level (real store, fake
 * `fetch` / `WebSocket` / `document`):
 *
 *   1. `DELETE …/queue/{id}` answering `404 queue_item_not_found` means "already
 *      gone": the row is dropped locally and **no** error toast is painted —
 *      while any other failure still paints `queue.removeFailed`;
 *   2. the three reconciliation triggers — a `server.hello` that is a *reconnect*,
 *      `resync.required`, and `visibilitychange` → visible — re-read
 *      `GET /api/sessions/{id}/queue` for the open conversation, so the next
 *      reconnecperat clears the ghosts without the user deleting them by hand.
 *
 * The read is gated (`queueNeedsReconcile`): an idle conversation keeps its
 * existing request count, so the "resume = 2 reads" hygiene promise still holds.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-queue-reconcile-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

// `@nini/sdk-ts` resolves to the workspace source (Vite aliases it the same way),
// so the store runs the real transport, coalescer and error mapping.
const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/queue.ts'),
        path.join(webDir, 'src/lib/composerState.ts'),
        path.join(webDir, 'src/lib/agentCaps.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

/* -------------------------------------------------------------------------- */
/* fakes                                                                      */
/* -------------------------------------------------------------------------- */

const SESSION_A = {
  id: 'ses_a',
  title: 'A',
  cwd: '/tmp/a',
  status: 'idle',
  queue_len: 0,
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:02.000Z',
};
const SESSION_B = {
  id: 'ses_b',
  title: 'B',
  cwd: '/tmp/b',
  status: 'idle',
  queue_len: 0,
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:01.000Z',
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;
  sent = [];

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  deliver(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** What the service holds for `GET /queue` (empty after a restart). */
let serviceQueue = [];
/** `DELETE …/queue/{id}` answers per id: `{status, code, message}`. */
let deleteAnswers = new Map();
/** `POST …/prompt` answer override (a steer receipt, a plain 200, …). */
let promptAnswer = null;

const calls = [];

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const pathname = parsed.pathname;
  const method = init?.method ?? 'GET';
  calls.push({ path: pathname, method });
  if (pathname === '/api/info') {
    return jsonResponse({ server_id: 'srv', name: 'nini-test', version: '0', protocol: 1 });
  }
  if (pathname === '/api/sessions') {
    return jsonResponse({ items: [SESSION_A, SESSION_B] });
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    const session = snapshot[1] === 'ses_b' ? SESSION_B : SESSION_A;
    return jsonResponse({
      session,
      messages: [],
      parts: [],
      last_seq: 7,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/prompt$/.test(pathname) && method === 'POST') {
    return jsonResponse(promptAnswer?.body ?? { session: SESSION_A, message_id: 'msg_1' },
      promptAnswer?.status ?? 200);
  }
  const remove = /^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/.exec(pathname);
  if (remove && method === 'DELETE') {
    const answer = deleteAnswers.get(decodeURIComponent(remove[2]));
    if (!answer) return jsonResponse({ removed: true });
    return jsonResponse(
      { code: answer.code, message: answer.message },
      answer.status,
    );
  }
  if (/^\/api\/sessions\/[^/]+\/queue$/.test(pathname)) {
    return jsonResponse({ items: serviceQueue });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

/* A hand-driven `document`: `setVisibility()` fires the real listener the store
   installs in `watchVisibility()`. */
const visibilityListeners = new Set();
const fakeDocument = {
  visibilityState: 'visible',
  documentElement: { classList: { add() {}, remove() {} } },
  addEventListener(type, listener) {
    if (type === 'visibilitychange') visibilityListeners.add(listener);
  },
  removeEventListener(type, listener) {
    visibilityListeners.delete(listener);
  },
};

function setVisibility(state) {
  fakeDocument.visibilityState = state;
  for (const listener of [...visibilityListeners]) listener();
}

globalThis.document = fakeDocument;
globalThis.window = {
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
};
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

/**
 * Pin the copy layer before anything asserts on it.
 *
 * This file installs a fake `document`, so `resolveLang()` would take the
 * browser branch and read `navigator.language` — i.e. the *runner's* `LANG`
 * (GitHub Actions is `en`, a zh machine is `zh`). Tests must not depend on the
 * environment: `setLang` writes the module's `active` language, which every
 * later `t()` reads, so `zh` is guaranteed here. Wording is additionally pinned
 * in **both** locales by `copyIn()` below.
 */
const { setLang, t } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/i18n.js')).href
);
setLang('zh');

/** The expected copy in one explicit language (never the runner's). */
function copyIn(lang, key, params) {
  setLang(lang);
  try {
    return t(key, params);
  } finally {
    setLang('zh');
  }
}

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { isQueueItemGone, queueNeedsReconcile } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/queue.js')).href
);
const { showQueueFallbackHint } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/composerState.js')).href
);
const { hasSessionAgentCap } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/agentCaps.js')).href
);
const QUEUE_BAR_SRC = readFileSync(
  path.join(webDir, 'src/components/QueueBar.tsx'),
  'utf8',
);
const sdk = await import(
  pathToFileURL(path.join(buildDir, 'packages/nini-sdk-ts/src/index.js')).href
);

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `predicate()`; resync/reconnect paths settle over several ticks. */
async function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await flush(10);
  }
}

const queueCalls = (from = 0) =>
  calls.slice(from).filter((call) => /^\/api\/sessions\/[^/]+\/queue$/.test(call.path));

function reset() {
  useStore.getState().disconnect();
  calls.length = 0;
  serviceQueue = [];
  deleteAnswers = new Map();
  promptAnswer = null;
  FakeWebSocket.instances = [];
  sdk.resetRequestStats();
  useStore.setState({ toasts: [] });
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

const ghost = (id) => ({ queue_id: id, position: 1, text: `${id} 的幽灵行` });

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1–2: a 404 removal is success, every other failure still toasts            */
/* -------------------------------------------------------------------------- */

test('404 queue_item_not_found removes the row and stays silent', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({ queues: { ...useStore.getState().queues, [session]: [ghost('q_ghost')] } });
  deleteAnswers.set('q_ghost', {
    status: 404,
    code: 'queue_item_not_found',
    message: 'unknown queue item q_ghost',
  });

  const before = calls.length;
  await useStore.getState().removeQueueItem(session, 'q_ghost');
  await flush();

  assert.deepEqual(useStore.getState().queues[session], [], 'the ghost row is dropped');
  assert.deepEqual(useStore.getState().toasts, [], 'no toast: the row was already gone');
  const deletes = calls.slice(before).filter((call) => call.method === 'DELETE');
  assert.equal(deletes.length, 1, 'exactly one DELETE, never retried');
});

test('other errors still show queue.removeFailed', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({ queues: { ...useStore.getState().queues, [session]: [ghost('q_broken')] } });
  deleteAnswers.set('q_broken', { status: 500, code: 'internal', message: 'boom' });

  await useStore.getState().removeQueueItem(session, 'q_broken');
  await flush();

  const toasts = useStore.getState().toasts;
  assert.equal(toasts.length, 1, 'one toast');
  assert.equal(toasts[0].kind, 'error');
  // The whole sentence comes from `queue.removeFailed` + the server message:
  // compare against the key instead of a literal (the locale is pinned above).
  assert.equal(toasts[0].text, t('queue.removeFailed', { message: 'boom（HTTP 500）' }));
  assert.match(toasts[0].text, /boom/);
  assert.match(toasts[0].text, /HTTP 500/);
  assert.deepEqual(
    useStore.getState().queues[session].map((item) => item.queue_id),
    ['q_broken'],
    'a real failure keeps the row (the service may still own it)',
  );
});

/* -------------------------------------------------------------------------- */
/* 3: a reconnecting handshake re-reads the open conversation's queue         */
/* -------------------------------------------------------------------------- */

test('a reconnect refetches the open session queue', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  const socket = FakeWebSocket.instances[0];
  const hello = {
    v: 1,
    seq: 9,
    ts: '2026-12-02T00:00:09.000Z',
    type: 'server.hello',
    session: null,
    data: { protocol: 1, server_id: 'srv', name: 'nini-test', version: '0' },
  };
  // First handshake of this connection: nothing to reconcile yet.
  socket.deliver(hello);
  await flush();
  assert.equal(queueCalls().length, 0, 'the first hello is not a reconnect');

  // A restart emptied the daemon's FIFO; this tab still holds the row.
  useStore.setState({ queues: { ...useStore.getState().queues, [session]: [ghost('q_lost')] } });
  const before = calls.length;
  socket.deliver({ ...hello, seq: 10 });
  await waitFor(() => queueCalls(before).length === 1, 'the reconnect queue read');
  await flush();

  assert.equal(queueCalls(before).length, 1, 'one GET /queue on reconnect');
  assert.deepEqual(useStore.getState().queues[session], [], 'the server list replaced the ghosts');
});

/* -------------------------------------------------------------------------- */
/* 4: resync.required re-reads too                                            */
/* -------------------------------------------------------------------------- */

test('resync.required also refetches', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  const socket = FakeWebSocket.instances[0];
  serviceQueue = [{ queue_id: 'q_server', position: 1, text: '真正的排队项' }];

  const before = calls.length;
  socket.deliver({
    v: 1,
    seq: 500,
    ts: '2026-12-02T00:00:20.000Z',
    type: 'resync.required',
    session: null,
    data: { latest: 500 },
  });
  await waitFor(() => queueCalls(before).length === 1, 'the resync queue read');
  await flush();

  assert.equal(queueCalls(before).length, 1, 'one GET /queue after the rebuild');
  assert.equal(queueCalls(before)[0].path, `/api/sessions/${session}/queue`);
  assert.deepEqual(
    useStore.getState().queues[session].map((item) => item.queue_id),
    ['q_server'],
    'the rebuilt store takes the service list, not the pre-resync rows',
  );
});

/* -------------------------------------------------------------------------- */
/* 5: visibilitychange → visible re-reads, and an idle resume stays at 2 reads */
/* -------------------------------------------------------------------------- */

test('visibilitychange → visible refetches the ghost rows away', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.getState().watchVisibility();
  useStore.setState({ queues: { ...useStore.getState().queues, [session]: [ghost('q_ghost')] } });

  // Hidden: the socket is closed and nothing is sent.
  setVisibility('hidden');
  await flush();
  assert.equal(useStore.getState().visible, false);

  const before = calls.length;
  setVisibility('visible');
  await waitFor(() => queueCalls(before).length === 1, 'the foreground queue read');
  await flush();

  const fresh = calls.slice(before);
  assert.deepEqual(
    fresh.map((call) => call.path).sort(),
    ['/api/sessions', `/api/sessions/${session}/queue`, `/api/sessions/${session}/snapshot`].sort(),
    'the foreground set is the session list, the tail and the queue reconcile',
  );
  assert.deepEqual(useStore.getState().queues[session], [], 'the ghosts are gone after resume');
});

test('an idle resume still costs exactly two reads (no queue claim, no read)', async () => {
  reset();
  await connect();
  await flush();
  useStore.getState().watchVisibility();
  setVisibility('hidden');
  await flush();
  const before = calls.length;

  setVisibility('visible');
  await flush(80);

  const fresh = calls.slice(before);
  assert.equal(
    fresh.length,
    2,
    `an idle foreground refreshes sessions + tail only, got ${JSON.stringify(fresh)}`,
  );
  assert.equal(queueCalls(before).length, 0);
});

/* -------------------------------------------------------------------------- */
/* 6: the two pure helpers                                                    */
/* -------------------------------------------------------------------------- */

test('isQueueItemGone only treats a real 404 as "already gone"', () => {
  assert.equal(isQueueItemGone({ status: 404, code: 'queue_item_not_found' }), true);
  assert.equal(isQueueItemGone({ status: 404, code: 'not_found' }), true);
  // The dogfood service words it as `unknown queue item q_…` (no code).
  assert.equal(isQueueItemGone({ status: 404, message: 'unknown queue item q_1' }), true);
  // A 404 for anything else is not proof the row is gone…
  assert.equal(isQueueItemGone({ status: 404, code: 'session_not_found' }), false);
  // …and a transport failure (status 0) never is.
  assert.equal(isQueueItemGone({ status: 0, code: 'network_error' }), false);
  assert.equal(isQueueItemGone(new Error('unknown queue item q_1')), false);
  assert.equal(isQueueItemGone(null), false);

  assert.equal(queueNeedsReconcile(1, 0), true, 'ghost rows alone are enough');
  assert.equal(queueNeedsReconcile(0, 2), true, 'a service-side queue is enough');
  assert.equal(queueNeedsReconcile(0, 0), false, 'nothing claimed a queue');
});

/* -------------------------------------------------------------------------- */
/* 7–8: a steer that never lands mid-turn must say so                          */
/* -------------------------------------------------------------------------- */

test('steer accepted shows the "next step" toast', async () => {
  reset();
  await connect();
  await flush();
  promptAnswer = {
    status: 200,
    body: {
      delivered: 'steer',
      delivery_state: 'accepted',
      message_id: 'msg_steer_1',
      turn_id: 'turn_1',
    },
  };
  useStore.setState({ toasts: [] });

  const outcome = await useStore
    .getState()
    .sendPrompt('在吗，插一句', undefined, { delivery: 'steer' });
  await flush();

  assert.equal(outcome, 'sent');
  const toasts = useStore.getState().toasts;
  assert.equal(toasts.length, 1, `one toast, got ${JSON.stringify(toasts)}`);
  assert.equal(toasts[0].kind, 'info');
  // Exactly the product copy — and the wording says "next step", not "sent".
  assert.equal(toasts[0].text, t('steer.accepted'));
  assert.match(copyIn('zh', 'steer.accepted'), /下一步/, 'the copy promises the next step');
  assert.match(copyIn('en', 'steer.accepted'), /next step/i);
  // The chip still starts at `pending` — the toast does not fake `consumed`.
  const row = useStore.getState().messageById['msg_steer_1'];
  assert.equal(row?.data?.steer_state, 'pending');
});

test('steer_dropped queued shows a toast with the queue position', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({ toasts: [] });
  const socket = FakeWebSocket.instances[0];

  socket.deliver({
    v: 1,
    seq: 30,
    ts: '2026-12-02T00:00:30.000Z',
    type: 'turn.steer_dropped',
    session,
    data: { message_id: 'msg_steer_1', outcome: 'queued', position: 2, reason: 'no_boundary' },
  });
  await waitFor(() => useStore.getState().toasts.length > 0, 'the steer_dropped toast');

  const toasts = useStore.getState().toasts;
  assert.equal(toasts.length, 1);
  // The position is interpolated from the event, in the active language.
  assert.equal(toasts[0].text, t('steer.dropped.queued', { position: 2 }));
  assert.match(copyIn('zh', 'steer.dropped.queued', { position: 2 }), /第 2 位/);
  assert.match(copyIn('en', 'steer.dropped.queued', { position: 2 }), /position 2\b/i);

  // A replay of the same frame (reconnect) must not toast twice.
  socket.deliver({
    v: 1,
    seq: 31,
    ts: '2026-12-02T00:00:31.000Z',
    type: 'turn.steer_dropped',
    session,
    data: { message_id: 'msg_steer_1', outcome: 'queued', position: 2, reason: 'no_boundary' },
  });
  await flush(60);
  assert.equal(useStore.getState().toasts.length, 1, 'same message id, one toast');
});

test('steer_dropped discarded shows no toast', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({ toasts: [] });

  FakeWebSocket.instances[0].deliver({
    v: 1,
    seq: 40,
    ts: '2026-12-02T00:00:40.000Z',
    type: 'turn.steer_dropped',
    session,
    data: { message_id: 'msg_steer_2', outcome: 'discarded', position: null, reason: 'withdrawn' },
  });
  await flush(80);

  assert.deepEqual(useStore.getState().toasts, [], 'a withdrawal the user asked for is not news');
});

/* -------------------------------------------------------------------------- */
/* 9–10: the queue head is a label; a non-steerable agent explains Enter      */
/* -------------------------------------------------------------------------- */

test('the promote control at position 1 is a label, not a disabled button', () => {
  // No disabled control at the head: a greyed button still reads as "try again".
  assert.equal(
    /disabled=\{item\.position <= 1\}/.test(QUEUE_BAR_SRC),
    false,
    'the old disabled promote button must be gone',
  );
  assert.match(QUEUE_BAR_SRC, /className="queue-at-head"/);
  assert.match(QUEUE_BAR_SRC, /data-queue-head="1"/);
  assert.match(QUEUE_BAR_SRC, /\{t\('queue\.atHead'\)\}/);
  // …and it is not wrapped in a button: the label branch is the alternative of
  // the position-1 test, so no `onClick`/`disabled` can hang off it.
  const head = /item\.position <= 1 \? \(([\s\S]*?)\) : \(/.exec(QUEUE_BAR_SRC);
  assert.ok(head, 'the head branch exists');
  assert.equal(/<button/.test(head[1]), false, 'the head renders no button');
  assert.equal(/onClick/.test(head[1]), false, 'nothing clickable at the head');
  // The label really is a label in the stylesheet too: no pointer cursor.
  const css = readFileSync(path.join(webDir, 'src/index.css'), 'utf8');
  const rule = /\.queue-at-head \{([\s\S]*?)\}/.exec(css);
  assert.ok(rule, '.queue-at-head has a rule');
  assert.match(rule[1], /pointer-events: none/);
});

test('an agent session without prompt.steer explains that Enter queues', async () => {
  // Both locales are pinned explicitly, so the wording is checked without
  // caring which one the runner happens to be on.
  assert.match(copyIn('zh', 'context.steerUnavailable'), /该 agent 不支持运行中插话/);
  assert.match(copyIn('zh', 'context.steerUnavailable'), /回车将排队/);
  assert.match(copyIn('en', 'context.steerUnavailable'), /cannot be steered/i);
  assert.match(copyIn('en', 'context.steerUnavailable'), /enter queues/i);

  // ADR-0006: the capability is per agent, not per daemon.
  const catalogue = {
    default: 'nini',
    items: [
      { id: 'nini', name: 'nini', capabilities: { 'prompt.steer': true, 'prompt.queue': true } },
      { id: 'opencode', name: 'opencode', capabilities: { 'prompt.steer': false, 'prompt.queue': true } },
    ],
  };
  const nini = { agent: 'nini' };
  const opencode = { agent: 'opencode' };
  assert.equal(hasSessionAgentCap(catalogue, nini, 'prompt.steer'), true);
  assert.equal(hasSessionAgentCap(catalogue, opencode, 'prompt.steer'), false);

  // nini steers → the old hint, never this line.
  assert.equal(
    showQueueFallbackHint({
      running: true,
      daemonSteer: true,
      steer: hasSessionAgentCap(catalogue, nini, 'prompt.steer'),
      queue: hasSessionAgentCap(catalogue, nini, 'prompt.queue'),
    }),
    false,
  );
  // opencode: daemon steers, this agent does not, Enter queues → explain it.
  assert.equal(
    showQueueFallbackHint({
      running: true,
      daemonSteer: true,
      steer: hasSessionAgentCap(catalogue, opencode, 'prompt.steer'),
      queue: hasSessionAgentCap(catalogue, opencode, 'prompt.queue'),
    }),
    true,
  );
  // Idle, or no queue to fall back to, or an old daemon: say nothing.
  assert.equal(
    showQueueFallbackHint({ running: false, daemonSteer: true, steer: false, queue: true }),
    false,
  );
  assert.equal(
    showQueueFallbackHint({ running: true, daemonSteer: true, steer: false, queue: false }),
    false,
  );
  assert.equal(
    showQueueFallbackHint({ running: true, daemonSteer: false, steer: false, queue: true }),
    false,
  );
});
