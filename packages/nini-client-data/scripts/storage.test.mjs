#!/usr/bin/env node
/**
 * `storage-memory` contract + the crash-consistency proof (design §6.1, §6.4, I7).
 *
 *   node packages/nini-client-data/scripts/storage.test.mjs
 *
 * The invariant: `commitEvents(mutations, upToSeq)` is one atomic step. If the
 * process dies while the batch is being staged, a restart sees **neither** the
 * rows nor the cursor — never "cursor = N, data < N".
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, messageDoc, partDoc, runStorageContract, scope, sessionDoc } from './contract.mjs';

const outDir = buildPackage();
const { MemoryStorage } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
const open = async (options = {}) => {
  const storage = new MemoryStorage({ now, ...options });
  await storage.open(scope);
  return storage;
};

runStorageContract('memory', () => new MemoryStorage({ now }));

test('memory: a crash mid-batch leaves both the rows and the cursor invisible', async () => {
  const storage = await open({ failCommitAfter: 1 });
  const mutations = [
    { store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(1) },
    { store: 'messages', key: 'msg_1', op: 'put', doc: messageDoc('msg_1', 1, NOW) },
  ];

  await assert.rejects(storage.commitEvents(mutations, 1), /injected crash/);

  // I7: no half state. The cursor must not claim seq 1, and no row may exist.
  assert.equal(await storage.getCursor(), undefined);
  assert.deepEqual(await storage.scan('sessions'), []);
  assert.deepEqual(await storage.scan('messages'), []);

  // The "restart" retries the same batch: now both halves land together.
  await storage.commitEvents(mutations, 1);
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 1);
  assert.equal(cursor.applied_seq, 1);
  assert.equal((await storage.scan('sessions')).length, 1);
  assert.equal((await storage.scan('messages')).length, 1);
});

test('memory: a failed batch never disturbs previously committed data', async () => {
  // `failCommitAfter: 1` lets a single-mutation batch through, then fails the
  // second write of any later batch.
  const storage = await open({ failCommitAfter: 1 });
  await storage.commitEvents([{ store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(2) }], 2);
  assert.equal((await storage.getCursor()).persisted_seq, 2);

  await assert.rejects(
    storage.commitEvents(
      [
        { store: 'sessions', key: 'ses_9', op: 'put', doc: sessionDoc(9, { id: 'ses_9' }) },
        { store: 'messages', key: 'msg_9', op: 'put', doc: messageDoc('msg_9', 9, NOW) },
      ],
      9,
    ),
    /injected crash/,
  );

  // Previous data and watermark untouched; the failed batch left no trace.
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 2);
  assert.equal(cursor.applied_seq, 2);
  assert.deepEqual(
    (await storage.scan('sessions')).map((row) => row.id),
    ['ses_1'],
  );
  assert.deepEqual(await storage.scan('messages'), []);
});

test('memory: put derives the key from the store key path', async () => {
  const storage = await open();
  await storage.put('parts', [partDoc('prt_1', 'msg_1', 'hi', 0)]);
  assert.equal((await storage.get('parts', 'prt_1')).text, 'hi');
  assert.equal(await storage.count('parts'), 1);
});

test('memory: quota reports the bytes of the current scope', async () => {
  const storage = await open();
  await storage.commitEvents([{ store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(1) }], 1);
  const quota = await storage.quota();
  assert.ok(quota.usageBytes > 0);
  assert.ok(quota.quotaBytes > quota.usageBytes);
});
