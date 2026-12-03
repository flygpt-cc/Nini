#!/usr/bin/env node
/**
 * Queue state: event → FIFO, replay-safe (contract §28).
 *
 *   node apps/mobile/scripts/queue-state.test.mjs
 *
 * The reducer hands the four queue events to these functions; a reconnect
 * replays them from `since=`, and a 202 echoes the same row the event already
 * painted, so *every* operation here has to be idempotent:
 *
 *   prompt.queued    insert at `position` (or replace the same `queue_id`)
 *   prompt.dequeued  drop the head row that ran
 *   queue.reordered  order by the id list the service sends
 *   queue.cleared    drop the listed rows, or everything when the list is empty
 *
 * `src/queue/state.ts` has no imports, so node's type stripping runs it.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const {
  applyQueueEvent,
  applyQueueEventTo,
  normalizeQueueItems,
  queueItemFrom,
  queueTextPreview,
  recountQueue,
  reorderQueue,
  withQueueItem,
  QUEUE_MAX_ITEMS,
} = await import(pathToFileURL(path.join(srcDir, 'queue', 'state.ts')).href);

const row = (id, position, text = id) => ({
  queue_id: id,
  position,
  text,
  created_at: `2026-12-03T10:00:0${position}Z`,
});

const texts = (items) => items.map((item) => item.text);
const positions = (items) => items.map((item) => item.position);

test('positions are the painted order, and the service cap is 10', () => {
  assert.equal(QUEUE_MAX_ITEMS, 10);
  assert.deepEqual(positions(recountQueue([row('b', 5), row('a', 9)])), [1, 2]);
  // Already-correct rows keep their identity (no needless re-render).
  const stable = [row('a', 1), row('b', 2)];
  assert.equal(recountQueue(stable)[0], stable[0]);
});

test('queueItemFrom tolerates the wire variants and rejects rows without an id', () => {
  assert.deepEqual(queueItemFrom({ queue_id: 'q1', position: 2, text: 'hi' }), {
    queue_id: 'q1',
    position: 2,
    text: 'hi',
  });
  assert.equal(queueItemFrom({ position: 1, text: 'no id' }), null);
  assert.equal(queueItemFrom(null), null);
  assert.equal(queueItemFrom('q1'), null);
  // createdAt is optional; a numeric position below 1 is treated as "unknown".
  const loose = queueItemFrom({ queue_id: 'q2', text: 7, position: 0 });
  assert.equal(loose.position, 0);
  assert.equal(loose.text, '');
});

test('GET /queue is sorted, deduped and renumbered', () => {
  const items = normalizeQueueItems([
    row('b', 2, 'second'),
    row('a', 1, 'first'),
    row('b', 2, 'second (dup)'),
  ]);
  assert.deepEqual(texts(items), ['first', 'second']);
  assert.deepEqual(positions(items), [1, 2]);
  // An event-shaped payload (`{items: [...]}`) and a legacy `{}` both work.
  assert.equal(normalizeQueueItems({ items: [row('a', 1)] }).length, 1);
  assert.deepEqual(normalizeQueueItems({}), []);
  assert.deepEqual(normalizeQueueItems(undefined), []);
});

test('prompt.queued inserts at the reported position', () => {
  let items = [];
  items = applyQueueEvent(items, 'prompt.queued', row('a', 1, 'a'));
  items = applyQueueEvent(items, 'prompt.queued', row('b', 2, 'b'));
  // Priority send from another client arrives as position 1.
  items = applyQueueEvent(items, 'prompt.queued', row('z', 1, 'urgent'));
  assert.deepEqual(texts(items), ['urgent', 'a', 'b']);
  assert.deepEqual(positions(items), [1, 2, 3]);
});

test('prompt.queued is idempotent: the 202 echo of a known row just updates it', () => {
  const first = applyQueueEvent([], 'prompt.queued', row('a', 1, 'a'));
  const replay = applyQueueEvent(first, 'prompt.queued', { ...row('a', 1), text: 'a (edited)' });
  assert.equal(replay.length, 1);
  assert.deepEqual(texts(replay), ['a (edited)']);
  // An out-of-range position appends instead of dropping the row.
  const appended = applyQueueEvent(first, 'prompt.queued', row('b', 99, 'b'));
  assert.deepEqual(texts(appended), ['a', 'b']);
});

test('prompt.dequeued drops the row that ran and renumbers', () => {
  const items = [row('a', 1), row('b', 2), row('c', 3)];
  const next = applyQueueEvent(items, 'prompt.dequeued', { queue_id: 'a', position: 1 });
  assert.deepEqual(texts(next), ['b', 'c']);
  assert.deepEqual(positions(next), [1, 2]);
  // Unknown id (a replay after the row already ran) changes nothing.
  assert.deepEqual(applyQueueEvent(next, 'prompt.dequeued', { queue_id: 'gone' }), next);
});

test('queue.reordered follows the id list; unknown ids are ignored, missing rows kept', () => {
  const items = [row('a', 1), row('b', 2), row('c', 3)];
  const promoted = applyQueueEvent(items, 'queue.reordered', { items: ['c', 'a', 'b'] });
  assert.deepEqual(texts(promoted), ['c', 'a', 'b']);
  assert.deepEqual(positions(promoted), [1, 2, 3]);

  // The service may send ids only; a stale id must not delete a visible row.
  const partial = applyQueueEvent(items, 'queue.reordered', { items: ['zzz', 'b'] });
  assert.deepEqual(texts(partial), ['b', 'a', 'c']);
  // Full objects work too (defensive for the demo fixture).
  assert.deepEqual(
    texts(applyQueueEvent(items, 'queue.reordered', { items: [{ queue_id: 'b' }] })),
    ['b', 'a', 'c'],
  );
});

test('queue.cleared removes exactly the listed rows (× on one row)', () => {
  const items = [row('a', 1), row('b', 2), row('c', 3)];
  const next = applyQueueEvent(items, 'queue.cleared', {
    reason: 'user',
    items: [{ queue_id: 'b', text: 'b' }],
  });
  assert.deepEqual(texts(next), ['a', 'c']);
  assert.deepEqual(positions(next), [1, 2]);
});

test('queue.cleared with an empty/absent list clears the whole strip (abort)', () => {
  const items = [row('a', 1), row('b', 2)];
  assert.deepEqual(applyQueueEvent(items, 'queue.cleared', { reason: 'abort', items: [] }), []);
  assert.deepEqual(applyQueueEvent(items, 'queue.cleared', {}), []);
});

test('a non-queue event is not consumed here (reducer falls through)', () => {
  assert.equal(applyQueueEvent([], 'message.created', {}), null);
  assert.equal(applyQueueEvent([], 'queue.unknown', {}), null);
});

test('withQueueItem / reorderQueue are pure (the input list is not mutated)', () => {
  const items = [row('a', 1), row('b', 2)];
  const snapshot = JSON.stringify(items);
  withQueueItem(items, row('z', 1, 'z'));
  reorderQueue(items, ['b', 'a']);
  assert.equal(JSON.stringify(items), snapshot);
});

test('the reducer map stays per session and ignores non-queue events', () => {
  const one = applyQueueEventTo({}, { type: 'prompt.queued', session: 'ses_1', data: row('a', 1) });
  assert.deepEqual(Object.keys(one), ['ses_1']);

  const two = applyQueueEventTo(one, {
    type: 'prompt.queued',
    session: 'ses_2',
    data: row('b', 1),
  });
  assert.deepEqual(Object.keys(two).sort(), ['ses_1', 'ses_2']);
  assert.deepEqual(texts(two.ses_1), ['a']);
  assert.deepEqual(texts(two.ses_2), ['b']);

  // Older event envelopes carry the id inside `data`.
  const fromData = applyQueueEventTo(
    {},
    {
      type: 'prompt.queued',
      data: { session_id: 'ses_3', ...row('c', 1) },
    },
  );
  assert.deepEqual(texts(fromData.ses_3), ['c']);

  // Not a queue event / no session → the reducer must not touch state.
  assert.equal(applyQueueEventTo(two, { type: 'message.created', session: 'ses_1' }), null);
  assert.equal(applyQueueEventTo(two, { type: 'queue.cleared', data: {} }), null);

  // A reconnect replays `since=`; the same event twice must not duplicate.
  const replay = applyQueueEventTo(two, {
    type: 'prompt.queued',
    session: 'ses_1',
    data: row('a', 1),
  });
  assert.deepEqual(texts(replay.ses_1), ['a']);
  // The input map is untouched (pure).
  assert.deepEqual(Object.keys(two).sort(), ['ses_1', 'ses_2']);
});

test('the row preview is one line, capped at 50 code points', () => {
  assert.equal(queueTextPreview('  hello\n  world  '), 'hello world');
  assert.equal(queueTextPreview(''), '');
  assert.equal(queueTextPreview(undefined), '');

  const fifty = 'a'.repeat(50);
  assert.equal(queueTextPreview(fifty), fifty);
  assert.equal(queueTextPreview(`${fifty}b`), `${fifty}…`);

  // Code points, not UTF-16 units: an emoji must not be sliced in half.
  const emoji = '🙂'.repeat(51);
  const preview = queueTextPreview(emoji);
  assert.equal(Array.from(preview).length, 51); // 50 emoji + the ellipsis
  assert.equal(preview.endsWith('…'), true);
  assert.equal(preview.includes('\uFFFD'), false);

  // Chinese drafts count the same way (the 390pt strip must not overflow).
  assert.equal(Array.from(queueTextPreview('你'.repeat(80))).length, 51);
});
