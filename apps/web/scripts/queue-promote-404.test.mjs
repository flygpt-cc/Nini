#!/usr/bin/env node
/**
 * Promote on a vanished queue item (contract §28) — the other half of the ghost.
 *
 *   node apps/web/scripts/queue-promote-404.test.mjs
 *
 * The FIFO lives in the daemon's **memory** (`runtime._prompt_queues`), so a
 * restart empties it while the tab still paints the optimistic rows. The `×` was
 * taught about that last round (`queue-reconcile.test.mjs`); the `↑` was not and
 * turned the same 404 into "插队失败：unknown queue item q_…". Pinned here at the
 * store level (real store, fake `fetch` / `WebSocket` / `document`):
 *
 *   1. `404 queue_item_not_found` → the ghost is dropped, **no error toast**, and
 *      exactly one `GET /api/sessions/{id}/queue` reconciles the list;
 *   2. any other failure (500) keeps the row and still paints `queue.promoteFailed`;
 *   3. a successful promote takes the order from `{items:[…]}` (no extra GET);
 *   4. a ghost at `position <= 1` keeps the head row a **label** (the `↑` control
 *      is only ever rendered for `position > 1`), even for a 404-worded message.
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-queue-promote-'));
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
  status: 'running',
  queue_len: 0,
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:02.000Z',
};
const SESSION_B = {
  id: 'ses_b',
  title: 'B',
  cwd: '/tmp/b',
  status: 'idle',
  queue_len: 0,
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:01.000Z',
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
/** `POST …/queue/{id}/promote` answers per id: `{status, code?, message?, body?}`. */
let promoteAnswers = new Map();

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
  const promote = /^\/api\/sessions\/([^/]+)\/queue\/([^/]+)\/promote$/.exec(pathname);
  if (promote && method === 'POST') {
    const id = decodeURIComponent(promote[2]);
    const answer = promoteAnswers.get(id);
    if (!answer) {
      return jsonResponse(
        { code: 'queue_item_not_found', message: `unknown queue item ${id}` },
        404,
      );
    }
    if (answer.status >= 400) {
      const body = {};
      if (answer.code) body.code = answer.code;
      if (answer.message) body.message = answer.message;
      return jsonResponse(body, answer.status);
    }
    return jsonResponse(answer.body ?? { ok: true, position: 1, items: [] }, answer.status ?? 200);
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
 * browser branch and read `navigator.language` — i.e. the *runner's* `LANG`.
 * `setLang` writes the module's active language, which every later `t()` reads,
 * so `zh` is guaranteed here; `copyIn()` pins both locales explicitly.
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
const QUEUE_BAR_SRC = readFileSync(path.join(webDir, 'src/components/QueueBar.tsx'), 'utf8');

const flush = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

const queueCalls = (from = 0) =>
  calls.slice(from).filter((call) => /^\/api\/sessions\/[^/]+\/queue$/.test(call.path));

function reset() {
  useStore.getState().disconnect();
  calls.length = 0;
  serviceQueue = [];
  promoteAnswers = new Map();
  FakeWebSocket.instances = [];
  useStore.setState({ toasts: [] });
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

/** A row this tab holds that the service has already forgotten. */
const ghost = (id, position = 1) => ({
  queue_id: id,
  position,
  text: `${id} 的幽灵行`,
});

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1: a 404 promote drops the ghost, stays silent and reconciles once          */
/* -------------------------------------------------------------------------- */

test('promote 404 drops the ghost row, no error toast, one queue read', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({
    queues: {
      ...useStore.getState().queues,
      [session]: [ghost('q_head', 1), ghost('q_ghost', 2)],
    },
  });
  promoteAnswers.set('q_ghost', {
    status: 404,
    code: 'queue_item_not_found',
    message: 'unknown queue item q_ghost',
  });
  // A restart emptied the daemon's FIFO: the reconcile read says "nothing left".
  serviceQueue = [];

  const before = calls.length;
  await useStore.getState().promoteQueueItem(session, 'q_ghost');
  await flush();

  assert.deepEqual(useStore.getState().queues[session], [], 'the ghost row is gone');
  const toasts = useStore.getState().toasts;
  assert.equal(
    toasts.filter((toast) => toast.kind === 'error').length,
    0,
    `no error toast, got ${JSON.stringify(toasts)}`,
  );
  assert.equal(toasts.length, 1, 'exactly the info line, never "插队失败"');
  assert.equal(toasts[0].kind, 'info');
  assert.equal(toasts[0].text, t('queue.promoteGone'));
  assert.match(copyIn('zh', 'queue.promoteGone'), /已不在队列中/);
  assert.match(copyIn('en', 'queue.promoteGone'), /no longer in the queue/i);

  const reads = queueCalls(before);
  assert.equal(reads.length, 1, `exactly one GET /queue, got ${JSON.stringify(reads)}`);
  assert.equal(reads[0].path, `/api/sessions/${session}/queue`);
  // The promote is attempted once — a 404 is an answer, not a reason to retry.
  const promotes = calls.slice(before).filter((call) => call.path.endsWith('/promote'));
  assert.equal(promotes.length, 1, 'one POST promote, never retried');
});

/* -------------------------------------------------------------------------- */
/* 2: every other failure still says so and keeps the row                      */
/* -------------------------------------------------------------------------- */

test('promote 500 keeps the row and paints queue.promoteFailed', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({
    queues: { ...useStore.getState().queues, [session]: [ghost('q_a', 1), ghost('q_b', 2)] },
  });
  promoteAnswers.set('q_b', { status: 500, code: 'internal', message: 'boom' });

  await useStore.getState().promoteQueueItem(session, 'q_b');
  await flush();

  const toasts = useStore.getState().toasts;
  assert.equal(toasts.length, 1, 'one toast');
  assert.equal(toasts[0].kind, 'error');
  assert.equal(toasts[0].text, t('queue.promoteFailed', { message: 'boom（HTTP 500）' }));
  assert.match(toasts[0].text, /插队失败/);
  assert.deepEqual(
    useStore.getState().queues[session].map((item) => item.queue_id),
    ['q_a', 'q_b'],
    'a real failure keeps the row (the service may still own it)',
  );
  // A network/service failure is not a ghost: it must not silently drop the row.
  assert.equal(queueCalls().length, 0, 'no reconcile read on a plain failure');
});

/* -------------------------------------------------------------------------- */
/* 3: a successful promote takes the server order and adds no read             */
/* -------------------------------------------------------------------------- */

test('a successful promote applies the returned order without an extra GET', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({
    queues: { ...useStore.getState().queues, [session]: [ghost('q_a', 1), ghost('q_b', 2)] },
  });
  // The real service: `{ok, queue_id, position, items:[queue_id…]}` — new order,
  // bare ids, no texts. This is the shape `applyQueueOrder` consumes.
  promoteAnswers.set('q_b', {
    status: 200,
    body: { ok: true, queue_id: 'q_b', position: 1, items: ['q_b', 'q_a'] },
  });

  const before = calls.length;
  await useStore.getState().promoteQueueItem(session, 'q_b');
  await flush();

  const rows = useStore.getState().queues[session];
  assert.deepEqual(
    rows.map((item) => item.queue_id),
    ['q_b', 'q_a'],
    'the row jumped to the head',
  );
  assert.deepEqual(
    rows.map((item) => item.position),
    [1, 2],
    'positions are renumbered to the new order',
  );
  assert.equal(
    queueCalls(before).length,
    0,
    `the body already carried the order — no GET, got ${JSON.stringify(queueCalls(before))}`,
  );
  const toasts = useStore.getState().toasts;
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, t('queue.promoted'));
  assert.equal(toasts[0].kind, 'info');
});

/* -------------------------------------------------------------------------- */
/* 4: a body that does not cover the local list reconciles, never guesses      */
/* -------------------------------------------------------------------------- */

test('a promote body that omits a row we hold triggers one reconcile read', async () => {
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({
    queues: { ...useStore.getState().queues, [session]: [ghost('q_a', 1), ghost('q_b', 2)] },
  });
  // Another client dropped `q_a`; the promote answers only the surviving order.
  promoteAnswers.set('q_b', {
    status: 200,
    body: { ok: true, queue_id: 'q_b', position: 1, items: ['q_b'] },
  });
  serviceQueue = [{ queue_id: 'q_b', position: 1, text: 'q_b 还在' }];

  const before = calls.length;
  await useStore.getState().promoteQueueItem(session, 'q_b');
  await flush();

  assert.equal(queueCalls(before).length, 1, 'the short body cannot be trusted: one GET');
  assert.deepEqual(
    useStore.getState().queues[session].map((item) => item.queue_id),
    ['q_b'],
    'the reconcile took the service list, not the merged local guess',
  );
});

/* -------------------------------------------------------------------------- */
/* 5: the head row stays a label, and a 404-worded message is still a ghost    */
/* -------------------------------------------------------------------------- */

test('a ghost at position 1 renders the head label, never a promote button', async () => {
  // The regression from last round: `position <= 1` is a **label**, so a stale
  // row at the head has no `↑` to tap (a greyed button still invites a tap).
  assert.equal(
    /disabled=\{item\.position <= 1\}/.test(QUEUE_BAR_SRC),
    false,
    'the old disabled promote button must be gone',
  );
  const head = /item\.position <= 1 \? \(([\s\S]*?)\) : \(/.exec(QUEUE_BAR_SRC);
  assert.ok(head, 'the head branch exists');
  assert.match(head[1], /queue-at-head/);
  assert.match(head[1], /data-queue-head="1"/);
  assert.match(head[1], /\{t\('queue\.atHead'\)\}/);
  assert.equal(/<button/.test(head[1]), false, 'the head renders no button');
  assert.equal(/onClick/.test(head[1]), false, 'nothing clickable at the head');
  // …so the `↑` only exists on the `else` branch, where the server still owns it.
  assert.match(
    QUEUE_BAR_SRC,
    /onClick=\{\(\) => void promoteQueueItem\(sessionId, item\.queue_id\)\}/,
  );

  // A ghost row sitting at the head keeps `position: 1` — the label branch — and
  // promoting it is still not a dead end: the service's message-only 404 wording
  // (`unknown queue item q_…`, no `code`) drops the row and stays silent.
  reset();
  await connect();
  await flush();
  const session = useStore.getState().activeSessionId;
  useStore.setState({
    queues: { ...useStore.getState().queues, [session]: [ghost('q_head', 1)] },
  });
  assert.equal(useStore.getState().queues[session][0].position, 1, 'it paints as the head');
  promoteAnswers.set('q_head', { status: 404, message: 'unknown queue item q_head' });

  const before = calls.length;
  await useStore.getState().promoteQueueItem(session, 'q_head');
  await flush();

  assert.deepEqual(useStore.getState().queues[session], [], 'the stale head row is gone');
  assert.equal(
    useStore.getState().toasts.filter((toast) => toast.kind === 'error').length,
    0,
    'a message-only 404 is still "gone", not "failed"',
  );
  assert.equal(queueCalls(before).length, 1, 'one reconcile read for the empty queue');
});
