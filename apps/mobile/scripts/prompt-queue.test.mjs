#!/usr/bin/env node
/**
 * Prompt queue (contract §28) — wire calls driven through a fake service.
 *
 *   node apps/mobile/scripts/prompt-queue.test.mjs
 *
 * The app's send path no longer goes through `client.prompt()`: it has to carry
 * `queue` / `priority` and read the `202` receipt, and abort has to read
 * `cleared` out of the body. This test compiles the real modules with the
 * workspace `tsc` and drives them against a tiny in-memory §28 service shaped
 * exactly like `apps/nini-service` (routes + event data):
 *
 *   busy + queue:true → 202 {queued, queue_id, position}
 *   priority:true     → insert at the head
 *   queue >= 10       → 429 queue_full
 *   service < §28     → 409 session_busy (fallback path, still readable)
 *   stale 409         → force-idle + one retry, body unchanged
 *
 * What must hold:
 *   1. a busy session *accepts* the draft → the composer may clear it;
 *   2. `429` keeps the draft (nothing was accepted) and the queue untouched;
 *   3. a pre-§28 409 becomes the "wait or abort" copy, never `HTTP 409`;
 *   4. `↑` / `×` hit promote / remove on the right paths and reorder the FIFO;
 *   5. abort hands back the dropped drafts so the toast can count them.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-queue-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/api/prompt-queue.ts'),
    path.join(appRoot, 'src/api/session-busy.ts'),
    path.join(appRoot, 'src/queue/state.ts'),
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
const {
  sendPromptWithQueue,
  fetchQueue,
  promoteQueueItem,
  removeQueueItem,
  clearQueue,
  abortWithCleared,
  draftAccepted,
  queueErrorCode,
} = require(path.join(outDir, 'api', 'prompt-queue.js'));
const { normalizeQueueItems, QUEUE_MAX_ITEMS } = require(path.join(outDir, 'queue', 'state.js'));

/* ------------------------------------------------------------- fake service */

function apiError(status, code, extra = {}) {
  return { status, code, message: code, body: { code, message: code, ...extra } };
}

/**
 * A tiny §28 service: only the endpoints these calls touch, real path shapes,
 * real receipt bodies. `failNextPrompt` lets one test inject the stale 409.
 */
function fakeServer({ legacy = false, running = false, capacity = QUEUE_MAX_ITEMS } = {}) {
  const state = {
    running,
    queue: [],
    calls: [],
    nextId: 0,
    /** An error the *next* prompt call throws (stale busy, timeout, ...). */
    failNextPrompt: null,
    legacy,
    capacity,
  };

  const item = (text) => {
    state.nextId += 1;
    return {
      queue_id: `q_${state.nextId}`,
      text,
      created_at: `2026-12-03T10:00:0${state.nextId}Z`,
    };
  };

  const wire = () =>
    state.queue.map((entry, index) => ({
      queue_id: entry.queue_id,
      position: index + 1,
      text: entry.text,
      attachments: [],
      created_at: entry.created_at,
    }));

  const client = {
    transport: {
      async request(method, rawPath, body) {
        state.calls.push({ method, path: rawPath, body });
        if (state.legacy) {
          if (method === 'POST' && /\/prompt$/.test(rawPath)) {
            throw apiError(409, 'session_busy', { running_ms: 4200 });
          }
          throw apiError(404, 'not_found');
        }
        const match = /^\/api\/sessions\/([^/]+)\/(.*)$/.exec(rawPath);
        if (!match) throw apiError(404, 'not_found');
        const [, , rest] = match;

        if (method === 'POST' && rest === 'prompt') {
          if (state.failNextPrompt) {
            const error = state.failNextPrompt;
            state.failNextPrompt = null;
            throw error;
          }
          const text = String(body?.text ?? '');
          if (state.running || state.queue.length > 0) {
            if (state.queue.length >= state.capacity) throw apiError(429, 'queue_full');
            const entry = item(text);
            if (body?.priority === true) state.queue.unshift(entry);
            else state.queue.push(entry);
            return {
              queued: true,
              queue_id: entry.queue_id,
              position: state.queue.indexOf(entry) + 1,
              message_id: null,
            };
          }
          state.running = true;
          return { session: 'ses_1', message_id: 'msg_1' };
        }
        if (method === 'POST' && rest === 'force-idle') {
          return { ok: true, reset: true };
        }
        if (method === 'GET' && rest === 'queue') {
          return { items: wire() };
        }
        if (method === 'DELETE' && rest === 'queue') {
          const items = wire();
          state.queue = [];
          return { removed: items.length, items };
        }
        if (method === 'DELETE' && rest.startsWith('queue/')) {
          const id = decodeURIComponent(rest.slice('queue/'.length));
          const before = state.queue.length;
          state.queue = state.queue.filter((entry) => entry.queue_id !== id);
          if (state.queue.length === before) throw apiError(404, 'queue_item_not_found');
          return { removed: true };
        }
        if (method === 'POST' && rest.endsWith('/promote')) {
          const id = decodeURIComponent(rest.slice('queue/'.length, -'/promote'.length));
          const index = state.queue.findIndex((entry) => entry.queue_id === id);
          if (index < 0) throw apiError(404, 'queue_item_not_found');
          if (index > 0) state.queue.unshift(state.queue.splice(index, 1)[0]);
          return { ok: true, queue_id: id, position: 1, items: state.queue.map((e) => e.queue_id) };
        }
        if (method === 'POST' && rest === 'abort') {
          const cleared = state.queue.map((entry) => ({
            queue_id: entry.queue_id,
            text: entry.text,
          }));
          state.queue = [];
          state.running = false;
          return { ok: true, session_id: 'ses_1', aborted: true, cleared };
        }
        throw apiError(404, 'not_found');
      },
    },
  };

  return { client, state, wire };
}

/* ------------------------------------------------------------------- tests */

test('an idle session sends normally and still offers the queue field', async () => {
  const { client, state } = fakeServer();
  const outcome = await sendPromptWithQueue(client, 'ses_1', 'hello', { queue: true });

  assert.equal(outcome.kind, 'sent');
  assert.equal(outcome.messageId, 'msg_1');
  assert.equal(draftAccepted(outcome), true);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].path, '/api/sessions/ses_1/prompt');
  assert.equal(state.calls[0].body.queue, true);
  assert.equal(typeof state.calls[0].body.client_request_id, 'string');
  assert.ok(state.calls[0].body.client_request_id.length > 0);
  assert.equal(state.running, true);
});

test('busy + queue:true answers 202 and the draft is accepted (cleared)', async () => {
  const { client, state } = fakeServer({ running: true });
  const outcome = await sendPromptWithQueue(client, 'ses_1', 'second thought', { queue: true });

  assert.equal(outcome.kind, 'queued');
  assert.deepEqual(outcome, { kind: 'queued', queueId: 'q_1', position: 1 });
  assert.equal(draftAccepted(outcome), true);
  assert.equal(state.queue.length, 1);
  assert.equal(state.queue[0].text, 'second thought');
});

test('priority:true inserts at the head of the FIFO, not the tail', async () => {
  const { client, state } = fakeServer({ running: true });
  await sendPromptWithQueue(client, 'ses_1', 'first', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'second', { queue: true });
  const outcome = await sendPromptWithQueue(client, 'ses_1', 'urgent', {
    queue: true,
    priority: true,
  });

  assert.equal(outcome.kind, 'queued');
  assert.equal(outcome.position, 1);
  assert.deepEqual(
    state.queue.map((entry) => entry.text),
    ['urgent', 'first', 'second'],
  );
  assert.equal(state.calls.at(-1).body.priority, true);
});

test('a full queue answers 429 and keeps the draft; nothing was accepted', async () => {
  const { client, state } = fakeServer({ running: true, capacity: 2 });
  await sendPromptWithQueue(client, 'ses_1', 'one', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'two', { queue: true });

  const outcome = await sendPromptWithQueue(client, 'ses_1', 'three', { queue: true });
  assert.equal(outcome.kind, 'full');
  assert.equal(draftAccepted(outcome), false);
  assert.deepEqual(
    state.queue.map((entry) => entry.text),
    ['one', 'two'],
  );
});

test('a pre-§28 service still yields the readable busy fallback', async () => {
  const { client, state } = fakeServer({ legacy: true });
  const outcome = await sendPromptWithQueue(client, 'ses_1', 'hello', { queue: true });

  assert.deepEqual(outcome, { kind: 'busy', seconds: 4 });
  assert.equal(draftAccepted(outcome), false);
  // One attempt only: a live turn must not be force-idled or retried.
  assert.deepEqual(
    state.calls.map((call) => call.path),
    ['/api/sessions/ses_1/prompt'],
  );
});

test('a stale 409 is force-idled and retried once with the same queue body', async () => {
  const { client, state } = fakeServer();
  state.failNextPrompt = apiError(409, 'session_busy', { running_ms: 0 });

  const outcome = await sendPromptWithQueue(client, 'ses_1', 'hello', { queue: true });
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(
    state.calls.map((call) => `${call.method} ${call.path}`),
    [
      'POST /api/sessions/ses_1/prompt',
      'POST /api/sessions/ses_1/force-idle',
      'POST /api/sessions/ses_1/prompt',
    ],
  );
  assert.equal(state.calls[2].body.queue, true);
  assert.equal(
    state.calls[2].body.client_request_id,
    state.calls[0].body.client_request_id,
    'the retry must reuse the idempotency key or it creates a second turn',
  );
});

test('promote moves the row to #1 through POST …/queue/{id}/promote', async () => {
  const { client, state } = fakeServer({ running: true });
  await sendPromptWithQueue(client, 'ses_1', 'a', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'b', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'c', { queue: true });
  const b = state.queue[1].queue_id;

  await promoteQueueItem(client, 'ses_1', b);
  assert.equal(state.calls.at(-1).method, 'POST');
  assert.equal(state.calls.at(-1).path, `/api/sessions/ses_1/queue/${b}/promote`);
  assert.deepEqual(
    state.queue.map((entry) => entry.text),
    ['b', 'a', 'c'],
  );
});

test('remove drops one row through DELETE …/queue/{id}', async () => {
  const { client, state } = fakeServer({ running: true });
  await sendPromptWithQueue(client, 'ses_1', 'a', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'b', { queue: true });
  const second = state.queue[1].queue_id;

  await removeQueueItem(client, 'ses_1', second);
  assert.equal(state.calls.at(-1).method, 'DELETE');
  assert.equal(state.calls.at(-1).path, `/api/sessions/ses_1/queue/${second}`);
  assert.deepEqual(
    state.queue.map((entry) => entry.text),
    ['a'],
  );
});

test('DELETE …/queue clears everything (the bar disappears)', async () => {
  const { client, state } = fakeServer({ running: true });
  await sendPromptWithQueue(client, 'ses_1', 'a', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'b', { queue: true });

  await clearQueue(client, 'ses_1');
  assert.equal(state.calls.at(-1).method, 'DELETE');
  assert.equal(state.calls.at(-1).path, '/api/sessions/ses_1/queue');
  assert.equal(state.queue.length, 0);
});

test('GET /queue is normalised into an ordered FIFO (reconnect fallback)', async () => {
  const { client, state } = fakeServer({ running: true });
  await sendPromptWithQueue(client, 'ses_1', 'a', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'b', { queue: true });

  const items = await fetchQueue(client, 'ses_1');
  assert.deepEqual(
    items.map((entry) => [entry.position, entry.text]),
    [
      [1, 'a'],
      [2, 'b'],
    ],
  );
  assert.deepEqual(state.calls.at(-1), {
    method: 'GET',
    path: '/api/sessions/ses_1/queue',
    body: undefined,
  });
});

test('an older service answers 404 for GET /queue (the store ignores it)', async () => {
  const { client } = fakeServer({ legacy: true });
  await assert.rejects(
    () => fetchQueue(client, 'ses_1'),
    (error) => error.status === 404,
  );
});

test('abort reports the dropped drafts so the toast can count them', async () => {
  const { client, state } = fakeServer({ running: true });
  await sendPromptWithQueue(client, 'ses_1', 'a', { queue: true });
  await sendPromptWithQueue(client, 'ses_1', 'b', { queue: true });

  const cleared = await abortWithCleared(client, 'ses_1');
  assert.deepEqual(
    cleared.map((entry) => entry.text),
    ['a', 'b'],
  );
  assert.equal(state.calls.at(-1).path, '/api/sessions/ses_1/abort');
  assert.equal(state.queue.length, 0);
  assert.equal(state.running, false);
});

test('abort on an older service (no `cleared`) reports zero dropped rows', async () => {
  const client = {
    transport: {
      async request() {
        return { ok: true, session_id: 'ses_1', aborted: false };
      },
    },
  };
  assert.deepEqual(await abortWithCleared(client, 'ses_1'), []);
});

test('error classification: queue_full / not_found / session_busy / other', () => {
  assert.equal(queueErrorCode(apiError(429, 'queue_full')), 'queue_full');
  assert.equal(queueErrorCode({ status: 429 }), 'queue_full');
  assert.equal(queueErrorCode(apiError(404, 'queue_item_not_found')), 'not_found');
  assert.equal(queueErrorCode({ status: 404 }), 'not_found');
  assert.equal(queueErrorCode(apiError(409, 'session_busy', { running_ms: 1000 })), 'session_busy');
  assert.equal(queueErrorCode(new Error('socket hang up')), null);
  assert.equal(queueErrorCode(null), null);
});

test('normalize keeps the server order and renumbers positions', () => {
  const items = normalizeQueueItems({
    items: [
      { queue_id: 'q_b', position: 2, text: 'b' },
      { queue_id: 'q_a', position: 1, text: 'a' },
      { queue_id: 'q_b', position: 2, text: 'b again' },
    ],
  });
  assert.deepEqual(
    items.map((entry) => [entry.position, entry.queue_id, entry.text]),
    [
      [1, 'q_a', 'a'],
      [2, 'q_b', 'b'],
    ],
  );
  // Older services return `{}` for an endpoint they do not have yet.
  assert.deepEqual(normalizeQueueItems({}), []);
  assert.deepEqual(normalizeQueueItems(null), []);
});
