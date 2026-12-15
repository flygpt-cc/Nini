#!/usr/bin/env node
/**
 * Prompt-queue regression (contract §28), no browser required.
 *
 *   node apps/web/scripts/queue.test.mjs
 *
 * Two layers are pinned here:
 *
 *   1. `store/events.ts` — `prompt.queued` upserts by id (a replay cannot
 *      duplicate a row), `prompt.dequeued` drops + renumbers, `queue.reordered`
 *      replaces the list, `queue.cleared` empties it;
 *   2. `lib/queue.ts` — tolerant parsing of prompt responses / queue payloads,
 *      `429 queue_full` detection, and the 60-char display truncation.
 *
 * `events.ts` / `queue.ts` are dependency-free TypeScript with extensionless
 * relative imports, so they are emitted with the workspace `tsc` into a temp
 * dir first (same trick as `store-reducer.test.mjs`).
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-queue-'));

const TSC = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
execFileSync(
  TSC,
  [
    path.join(webDir, 'src/store/events.ts'),
    path.join(webDir, 'src/lib/queue.ts'),
    '--outDir',
    outDir,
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
    // `events.ts` imports the part-identity rule from the client-data package,
    // so the emit root is the repo (see `apps/web/src/...` import below).
    '--rootDir',
    repoRoot,
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { applyEvents } = await import(
  pathToFileURL(path.join(outDir, 'apps/web/src/store/events.js')).href
);
const {
  QUEUE_MAX,
  applyQueueOrder,
  insertQueueItem,
  isQueueFull,
  normalizeQueue,
  parsePromptResponse,
  parseQueueItems,
  truncateQueueText,
} = await import(pathToFileURL(path.join(outDir, 'apps/web/src/lib/queue.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SESSION = 'ses_queue';

const emptyState = () => ({
  lastSeq: 0,
  sessions: {},
  sessionOrder: [],
  activeSessionId: SESSION,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  historyLoaded: {},
  history: {},
  queues: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
});

const envelope = (seq, type, data, session = SESSION) => ({
  v: 1,
  seq,
  ts: new Date(2026, 11, 3, 10, 0, seq % 60).toISOString(),
  type,
  session,
  data,
});

/** Fold a batch the same way the store does. */
const apply = (state, events) => {
  const { patch } = applyEvents(state, events);
  return patch ? { ...state, ...patch } : state;
};

const queued = (state, session = SESSION) => state.queues?.[session] ?? [];

/* ------------------------------------------------------------- lib/queue.ts */

test('parsePromptResponse distinguishes a queued (202) from a started (200) prompt', () => {
  assert.deepEqual(
    parsePromptResponse({ queued: true, queue_id: 'q1', position: 2, message_id: null }),
    {
      queued: true,
      queue_id: 'q1',
      position: 2,
    },
  );
  assert.deepEqual(parsePromptResponse({ session: SESSION, message_id: 'msg_1' }), {
    queued: false,
    message_id: 'msg_1',
  });
  // A bare/undecodable body is not a queue acknowledgement.
  assert.equal(parsePromptResponse(null).queued, false);
});

test('isQueueFull recognises the 429 / queue_full signal', () => {
  assert.equal(isQueueFull(429), true);
  assert.equal(isQueueFull(undefined, 'queue_full'), true);
  assert.equal(isQueueFull(409, 'session_busy'), false);
  assert.equal(isQueueFull(500), false);
  assert.equal(QUEUE_MAX, 10);
});

test('truncateQueueText keeps 60 characters and never splits a surrogate pair', () => {
  const short = 'x'.repeat(60);
  assert.equal(truncateQueueText(short), short);
  const long = 'y'.repeat(61);
  assert.equal(truncateQueueText(long), `${'y'.repeat(60)}…`);
  const emoji = '😀'.repeat(61); // 61 code points = 122 UTF-16 units
  assert.equal(truncateQueueText(emoji), `${'😀'.repeat(60)}…`);
});

test('parseQueueItems sorts by position and renumbers 1..n', () => {
  const items = parseQueueItems({
    items: [
      { queue_id: 'q3', position: 3, text: 'third' },
      { queue_id: 'q1', position: 1, text: 'first' },
      {
        queue_id: 'q2',
        position: 2,
        text: 'second',
        attachments: [{ name: 'a.png', mime: 'image/png', size: 3 }],
      },
    ],
  });
  assert.deepEqual(
    items.map((item) => item.queue_id),
    ['q1', 'q2', 'q3'],
  );
  assert.deepEqual(
    items.map((item) => item.position),
    [1, 2, 3],
  );
  assert.deepEqual(items[1].attachments, [{ name: 'a.png', mime: 'image/png', size: 3 }]);
  // Rows without a queue_id are dropped rather than rendered blank.
  assert.deepEqual(normalizeQueue([]), []);
  assert.equal(parseQueueItems({}) instanceof Array, true);
});

/* ------------------------------------------------------- store/events.ts §28 */

test('prompt.queued appends a row; a replayed event updates instead of duplicating', () => {
  let state = apply(emptyState(), [
    envelope(1, 'prompt.queued', { queue_id: 'q1', position: 1, text: '第一条', created_at: 'x' }),
    envelope(2, 'prompt.queued', { queue_id: 'q2', position: 2, text: '第二条', created_at: 'y' }),
  ]);
  assert.equal(queued(state).length, 2);
  assert.equal(queued(state)[1].text, '第二条');

  // Replay the same q1 with a newer position (e.g. a promote): still one row.
  state = apply(state, [
    envelope(3, 'prompt.queued', { queue_id: 'q1', position: 2, text: '第一条' }),
  ]);
  assert.equal(queued(state).length, 2, 'a replayed queued event must not add a row');
});

test('prompt.dequeued removes the row and renumbers the rest', () => {
  let state = apply(emptyState(), [
    envelope(1, 'prompt.queued', { queue_id: 'q1', position: 1, text: 'a' }),
    envelope(2, 'prompt.queued', { queue_id: 'q2', position: 2, text: 'b' }),
    envelope(3, 'prompt.queued', { queue_id: 'q3', position: 3, text: 'c' }),
  ]);
  state = apply(state, [
    envelope(4, 'prompt.dequeued', { queue_id: 'q1', position: 1, message_id: 'm1' }),
  ]);
  assert.deepEqual(
    queued(state).map((item) => item.queue_id),
    ['q2', 'q3'],
  );
  assert.deepEqual(
    queued(state).map((item) => item.position),
    [1, 2],
  );
  // An unknown id is a no-op (replay after a GET already removed it).
  const before = queued(state);
  state = apply(state, [envelope(5, 'prompt.dequeued', { queue_id: 'gone' })]);
  assert.equal(queued(state), before);
});

test('queue.reordered reorders by the server list (bare queue ids)', () => {
  let state = apply(emptyState(), [
    envelope(1, 'prompt.queued', { queue_id: 'q1', position: 1, text: 'a' }),
    envelope(2, 'prompt.queued', { queue_id: 'q2', position: 2, text: 'b' }),
    envelope(3, 'prompt.queued', { queue_id: 'q3', position: 3, text: 'c' }),
  ]);
  // The real service (§28 promote) sends the new order as bare queue ids.
  state = apply(state, [
    envelope(4, 'queue.reordered', { reason: 'promote', items: ['q3', 'q1', 'q2'] }),
  ]);
  assert.deepEqual(
    queued(state).map((item) => item.queue_id),
    ['q3', 'q1', 'q2'],
  );
  assert.deepEqual(
    queued(state).map((item) => item.position),
    [1, 2, 3],
  );
  // A full-object payload is accepted too (defensive; not what the service sends).
  state = apply(state, [
    envelope(5, 'queue.reordered', {
      items: [
        { queue_id: 'q1', position: 1, text: 'a' },
        { queue_id: 'q2', position: 2, text: 'b' },
      ],
    }),
  ]);
  assert.deepEqual(
    queued(state).map((item) => item.queue_id),
    ['q1', 'q2'],
  );
});

test('queue.cleared empties the queue (and an item-targeted clear drops only those rows)', () => {
  let state = apply(emptyState(), [
    envelope(1, 'prompt.queued', { queue_id: 'q1', position: 1, text: 'a' }),
    envelope(2, 'prompt.queued', { queue_id: 'q2', position: 2, text: 'b' }),
    envelope(3, 'prompt.queued', { queue_id: 'q3', position: 3, text: 'c' }),
  ]);
  // A single-delete broadcast names the removed id: only that row goes.
  state = apply(state, [
    envelope(4, 'queue.cleared', { reason: 'user', items: [{ queue_id: 'q2', text: 'b' }] }),
  ]);
  assert.deepEqual(
    queued(state).map((item) => item.queue_id),
    ['q1', 'q3'],
  );
  // Abort clears the whole FIFO (items lists every cleared prompt).
  state = apply(state, [
    envelope(5, 'queue.cleared', {
      reason: 'abort',
      items: [
        { queue_id: 'q1', text: 'a' },
        { queue_id: 'q3', text: 'c' },
      ],
    }),
  ]);
  assert.deepEqual(queued(state), []);
});

test('insertQueueItem puts a priority (position 1) prompt at the head', () => {
  const current = [{ queue_id: 'q1', position: 1, text: 'a' }];
  const head = insertQueueItem(current, { queue_id: 'q2', position: 1, text: 'jump' });
  assert.deepEqual(
    head.map((item) => item.queue_id),
    ['q2', 'q1'],
  );
  assert.deepEqual(
    head.map((item) => item.position),
    [1, 2],
  );
  // A normal append (position = len+1) lands at the tail.
  const tail = insertQueueItem(head, { queue_id: 'q3', position: 3, text: 'c' });
  assert.deepEqual(
    tail.map((item) => item.queue_id),
    ['q2', 'q1', 'q3'],
  );
});

test('applyQueueOrder reorders by id and never treats an empty list as "clear all"', () => {
  const current = [
    { queue_id: 'q1', position: 1, text: 'a' },
    { queue_id: 'q2', position: 2, text: 'b' },
  ];
  assert.deepEqual(
    applyQueueOrder(current, ['q2', 'q1'])?.map((item) => item.queue_id),
    ['q2', 'q1'],
  );
  // An empty id list keeps the queue (only `queue.cleared` clears it).
  assert.deepEqual(
    applyQueueOrder(current, [])?.map((item) => item.queue_id),
    ['q1', 'q2'],
  );
  // A non-array is "cannot apply" → caller re-reads GET /queue.
  assert.equal(applyQueueOrder(current, { items: [] }), null);
});

test('session.deleted drops that session queue', () => {
  let state = apply(emptyState(), [
    envelope(1, 'prompt.queued', { queue_id: 'q1', position: 1, text: 'a' }),
  ]);
  state = apply(state, [envelope(2, 'session.deleted', { session_id: SESSION })]);
  assert.equal(state.queues[SESSION], undefined);
});
