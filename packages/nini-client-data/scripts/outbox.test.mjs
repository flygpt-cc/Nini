#!/usr/bin/env node
/**
 * outbox (§7) on the real `src/*.ts`:
 *
 *   node packages/nini-client-data/scripts/outbox.test.mjs
 *
 * Covered, one test per rule:
 *   §7.2 enqueue       the row is durable *before* the send, and the outbox never
 *                      touches `stream_cursors.persisted_seq`
 *   F2   key required  `prompt/queue/steer` without `client_request_id` are refused
 *                      (a keyless retry would duplicate the message)
 *   §7.2 state machine pending → inflight → failed → retry(pending) → confirmed,
 *                      always on the *same* key, never a second row
 *   §7.2 confirm       an ack never writes a canonical row; the projection keeps
 *                      the server id until the event arrives
 *   §7.2 reconcile     `message.created` carries no key, so the projection is
 *                      merged away by server id (and only there)
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { hostFacade } from './_host.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, messageDoc, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, MemoryStorage, Outbox, OutboxError } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => Date.parse('2026-12-10T00:00:00.000Z');
const openStorage = async () => {
  const base = new MemoryStorage({ now: () => NOW });
  await base.open(scope);
  return hostFacade(base, HOST0);
};

/* ------------------------------------------------------------- enqueue */

test('enqueue is strict: the row is durable before any send, and no cursor is touched', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  const entry = await outbox.enqueue({
    kind: 'pin',
    session_id: 'ses_1',
    payload: { pinned_at: NOW },
    client_request_id: 'crq_1',
  });

  assert.equal(entry.status, 'pending');
  assert.equal(entry.rev, 1);
  assert.equal(entry.server_seq, 0, 'local intent is not an event');
  const stored = await storage.get('outbox', 'crq_1');
  assert.equal(stored.client_request_id, 'crq_1');
  assert.deepEqual(stored.payload, { pinned_at: NOW });

  assert.equal(
    await storage.getCursor(),
    undefined,
    '§6.1: outbox writes never move persisted_seq',
  );

  const projection = await outbox.project('ses_1');
  assert.equal(projection.length, 1);
  assert.equal(projection[0].local_key, 'crq_1');
  assert.equal(projection[0].status, 'pending');
});

test('enqueueing the same key twice returns the stored row instead of duplicating it', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });
  const input = {
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'hi' },
    client_request_id: 'crq_1',
  };

  const first = await outbox.enqueue(input);
  const second = await outbox.enqueue(input);
  assert.equal(second.client_request_id, first.client_request_id);
  assert.equal(second.rev, first.rev, 'the row was not rewritten');
  assert.equal(await storage.count('outbox'), 1);
});

test('F2: a prompt without client_request_id is refused, not queued', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await assert.rejects(
    outbox.enqueue({ kind: 'prompt', session_id: 'ses_1', payload: { text: 'hi' } }),
    (error) => error instanceof OutboxError && error.code === 'missing-client-request-id',
  );
  await assert.rejects(
    outbox.enqueue({ kind: 'queue', session_id: 'ses_1', payload: { text: 'next' } }),
    (error) => error instanceof OutboxError && error.code === 'missing-client-request-id',
  );
  assert.equal(await storage.count('outbox'), 0);
});

test('a key longer than 200 chars is rejected (server PROMPT_KEY_MAX_LENGTH)', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await assert.rejects(
    outbox.enqueue({
      kind: 'prompt',
      session_id: 'ses_1',
      payload: { text: 'x' },
      client_request_id: 'k'.repeat(201),
    }),
    (error) => error instanceof OutboxError && error.code === 'client-request-id-too-long',
  );
});

test('non-prompt kinds may omit the key and get a generated one', async () => {
  const storage = await openStorage();
  let counter = 0;
  const outbox = new Outbox({
    storage,
    accountId: 'acc_1',
    now,
    newId: () => {
      counter += 1;
      return `crq_gen_${counter}`;
    },
  });
  const entry = await outbox.enqueue({
    kind: 'rename',
    session_id: 'ses_1',
    payload: { title: 'x' },
  });
  assert.equal(entry.client_request_id, 'crq_gen_1');
});

/* --------------------------------------------------------- state machine */

test('failure drops the projection; retry reuses the same key and never duplicates the row', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  const entry = await outbox.enqueue({
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'hello' },
    client_request_id: 'crq_p1',
  });
  assert.equal(entry.attempts, 0);

  const inflight = await outbox.markInflight('crq_p1');
  assert.equal(inflight.status, 'inflight');
  assert.equal((await outbox.project('ses_1')).length, 1, 'an inflight prompt is still shown');

  const failed = await outbox.fail('crq_p1', new Error('socket hang up'));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.last_error, 'socket hang up');
  assert.deepEqual(
    await outbox.project('ses_1'),
    [],
    'a failed row leaves the transcript projection',
  );

  const retried = await outbox.retry('crq_p1');
  assert.equal(retried.client_request_id, 'crq_p1', 'the retry keeps the original key (F2)');
  assert.equal(retried.status, 'pending');
  assert.equal(retried.attempts, 2);
  assert.deepEqual(retried.payload, { text: 'hello' }, 'the intent is replayed verbatim');
  assert.equal(await storage.count('outbox'), 1, 'retry never creates a second row');
});

test('retry without a key is refused instead of guessing one', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await assert.rejects(
    outbox.retry(''),
    (error) => error instanceof OutboxError && error.code === 'missing-client-request-id',
  );
  await assert.rejects(
    outbox.retry('crq_missing'),
    (error) => error instanceof OutboxError && error.code === 'unknown-entry',
  );
});

test('retry stops at maxAttempts', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now, maxAttempts: 2 });

  await outbox.enqueue({
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'x' },
    client_request_id: 'crq_1',
  });
  await outbox.fail('crq_1', 'boom');
  await outbox.retry('crq_1');
  await outbox.fail('crq_1', 'boom again');
  await assert.rejects(
    outbox.retry('crq_1'),
    (error) => error instanceof OutboxError && error.code === 'attempts-exhausted',
  );
});

/* ------------------------------------------------ ack + reconciliation */

test('confirm never writes a canonical row: the projection keeps the server id', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await outbox.enqueue({
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'hi' },
    client_request_id: 'crq_p1',
  });
  await outbox.markInflight('crq_p1');
  const { entry, removed } = await outbox.confirm('crq_p1', 'msg_srv_1');

  assert.equal(entry.status, 'confirmed');
  assert.equal(entry.confirmed_ref, 'msg_srv_1');
  assert.equal(removed, false, 'the event has not arrived yet');
  assert.deepEqual(
    await storage.scan('messages'),
    [],
    '§7.1: canonical never holds an optimistic row',
  );

  const projection = await outbox.project('ses_1');
  assert.equal(projection.length, 1);
  assert.equal(projection[0].server_message_id, 'msg_srv_1');
});

test('reconcile(message_id) deletes the projection by server id and leaves canonical alone', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await outbox.enqueue({
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'hi' },
    client_request_id: 'crq_p1',
  });
  await outbox.confirm('crq_p1', 'msg_srv_1');
  assert.equal((await outbox.project('ses_1')).length, 1);

  const result = await outbox.reconcile('msg_srv_1');
  assert.deepEqual(result.removed, ['crq_p1']);
  assert.deepEqual(await outbox.project('ses_1'), []);
  assert.equal(await storage.count('outbox'), 0);
  assert.deepEqual(await storage.scan('messages'), [], 'reconcile is a projection cleanup only');

  const again = await outbox.reconcile('msg_srv_1');
  assert.deepEqual(again.removed, [], 'reconciling twice is a no-op');
});

test('confirm drops the row immediately when the canonical row already exists', async () => {
  const storage = await openStorage();
  await storage.put('messages', [messageDoc('msg_srv_2', 9, NOW)]);
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await outbox.enqueue({
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'hi' },
    client_request_id: 'crq_p2',
  });
  const { removed } = await outbox.confirm('crq_p2', 'msg_srv_2');

  assert.equal(removed, true, 'the event beat the HTTP response: nothing is left to reconcile');
  assert.equal(await storage.count('outbox'), 0);
  assert.deepEqual(await outbox.project('ses_1'), []);
  assert.equal((await storage.scan('messages')).length, 1, 'the canonical row is untouched');
});

test('the projection is ordered by local_key and filtered per session', async () => {
  const storage = await openStorage();
  const outbox = new Outbox({ storage, accountId: 'acc_1', now });

  await outbox.enqueue({
    kind: 'pin',
    session_id: 'ses_2',
    payload: { pinned: true },
    client_request_id: 'crq_b',
  });
  await outbox.enqueue({
    kind: 'pin',
    session_id: 'ses_1',
    payload: { pinned: true },
    client_request_id: 'crq_a',
  });
  await outbox.enqueue({
    kind: 'prompt',
    session_id: 'ses_1',
    payload: { text: 'x' },
    client_request_id: 'crq_c',
  });

  const sessionOne = await outbox.project('ses_1');
  assert.deepEqual(
    sessionOne.map((row) => row.local_key),
    ['crq_a', 'crq_c'],
    'ULID order, not insertion order',
  );
  assert.equal((await outbox.project()).length, 3);
  assert.equal(sessionOne[1].text, 'x');
});
