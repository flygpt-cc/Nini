#!/usr/bin/env node
/**
 * `storage-indexeddb` on a small IndexedDB double (design §6.1, §6.2, I7).
 *
 *   node packages/nini-client-data/scripts/storage-indexeddb.test.mjs
 *
 * Three properties beyond the shared contract:
 *   1. `commitEvents` touches exactly one `readwrite` transaction that covers
 *      every mutated store **and** `stream_cursors` (no split transaction);
 *   2. an aborted transaction commits nothing — neither the rows nor the cursor;
 *   3. data and cursor survive a close/reopen (the "restart read-back" the
 *      shadow-mode gate requires, §11.2).
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, messageDoc, partDoc, runStorageContract, scope, sessionDoc, SCHEMA_VERSION } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, IndexedDbStorage, DB_VERSION } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
let databaseCounter = 0;
// Slice 0: data operations live on `base.for(HOST0)`; the facade adds the
// DB-level lifecycle (close/widen) the view does not expose.
const openStorage = async (factory, databaseName) => {
  const base = new IndexedDbStorage({ factory, now, databaseName });
  await base.open(scope);
  const view = base.for(HOST0);
  return {
    scan: (store, query) => view.scan(store, query),
    get: (store, key) => view.get(store, key),
    commitEvents: (mutations, upToSeq) => view.commitEvents(mutations, upToSeq),
    getCursor: () => view.getCursor(),
    loadSession: (sessionId) => view.loadSession(sessionId),
    close: () => base.close(),
  };
};

runStorageContract(
  'indexeddb',
  () => {
    databaseCounter += 1;
    const factory = createFakeIndexedDB();
    return new IndexedDbStorage({ factory, now, databaseName: `contract-${databaseCounter}` });
  },
  HOST0,
);

test('indexeddb loadSession: structure — readonly get/getAll per store, whole-store JS filter (T989)', async () => {
  const factory = createFakeIndexedDB();
  const storage = await openStorage(factory, 'loadsession-structure');
  await storage.commitEvents(
    [
      { store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(1) },
      {
        store: 'sessions',
        key: 'ses_2',
        op: 'put',
        doc: sessionDoc(2, { id: 'ses_2' }),
      },
      { store: 'messages', key: 'm1', op: 'put', doc: messageDoc('m1', 1, NOW) },
      {
        store: 'messages',
        key: 'm2',
        op: 'put',
        doc: messageDoc('m2', 2, NOW, { session_id: 'ses_2' }),
      },
      { store: 'messages', key: 'm3', op: 'put', doc: messageDoc('m3', 3, NOW) },
      { store: 'parts', key: 'p1', op: 'put', doc: partDoc('p1', 'm1', 'a', 1, 1) },
      {
        store: 'parts',
        key: 'p2',
        op: 'put',
        doc: partDoc('p2', 'm2', 'b', 1, 2, { session_id: 'ses_2' }),
      },
      { store: 'parts', key: 'p3', op: 'put', doc: partDoc('p3', 'm3', 'c', 1, 3) },
    ],
    3,
  );

  factory.transactions.length = 0;
  const bundle = await storage.loadSession('ses_1');
  const readonly = factory.transactions.filter((tx) => tx.mode === 'readonly');

  // Current design: one readonly transaction per store read; messages/parts use
  // `getAll()` (whole store, no index) and filter by session_id in JS. Pin the
  // store set and operation shape so an extra store scan / second getAll / an
  // accidental `index()` read is a structural change.
  assert.deepEqual(
    readonly.map((tx) => tx.stores[0]).sort(),
    ['history', 'messages', 'parts', 'session_runtime', 'sessions'],
  );
  const messageTx = readonly.find((tx) => tx.stores[0] === 'messages');
  const partTx = readonly.find((tx) => tx.stores[0] === 'parts');
  assert.deepEqual(messageTx.ops, [{ op: 'getAll', store: 'messages' }]);
  assert.deepEqual(partTx.ops, [{ op: 'getAll', store: 'parts' }]);
  assert.ok(
    readonly.every((tx) => tx.ops.every((op) => op.op === 'get' || op.op === 'getAll')),
    'loadSession only reads; it never opens an index or writes',
  );

  assert.ok(bundle);
  assert.deepEqual(bundle.messages.map((doc) => doc.id), ['m1', 'm3']);
  assert.deepEqual(bundle.parts.map((doc) => doc.id), ['p1', 'p3']);
  await storage.close();
});

test('indexeddb: DB_VERSION is the shared SCHEMA_VERSION, and the store carries the 26-index set', async () => {
  assert.equal(DB_VERSION, SCHEMA_VERSION, 'one number, not one per adapter (§14.11)');

  const factory = createFakeIndexedDB();
  const storage = new IndexedDbStorage({ factory, now, databaseName: 'index-inventory' });
  await storage.open(scope);
  assert.equal((await storage.for(HOST0).get('meta', 'schema_version')).value, SCHEMA_VERSION);
  await storage.close();

  const schema = factory.inspect('index-inventory');
  assert.equal(schema.version, SCHEMA_VERSION, 'the store version and the meta stamp are the same digit');

  // The eight indexes v4 restores (§14.11). They are also the eight SQLite has
  // had since v3; `storage-sqlite.test.mjs` compares the column lists end to end.
  const restored = {
    session_runtime: 'host_session',
    history: 'host_session',
    drafts: 'host_session',
    read_cursors: 'host_session',
    scroll_anchors: 'host_anchor',
    favorites: 'host_session_created',
    recent_sessions: 'host_opened',
    user_actions: 'host_kind_created',
  };
  for (const [store, indexName] of Object.entries(restored)) {
    const names = schema.stores[store].indexes.map((index) => index.name);
    assert.ok(
      names.includes(indexName),
      `${store}.${indexName} must be restored — got: ${names.join(', ') || 'none'}`,
    );
  }

  const total = Object.values(schema.stores).reduce((sum, store) => sum + store.indexes.length, 0);
  assert.equal(
    total,
    25,
    '24 host-prefixed indexes + parts.identity_key — the same 25 SQLite has' +
      ' (parts.host_message is gone from both ends, T628)',
  );
});

test('indexeddb: commitEvents uses one readwrite transaction for data + cursor', async () => {
  const factory = createFakeIndexedDB();
  const storage = await openStorage(factory, 'single-tx');
  factory.transactions.length = 0;

  await storage.commitEvents(
    [
      { store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(2) },
      { store: 'messages', key: 'msg_1', op: 'put', doc: messageDoc('msg_1', 2, NOW) },
    ],
    2,
  );

  const writes = factory.transactions.filter((tx) => tx.mode === 'readwrite');
  assert.equal(writes.length, 1, 'one transaction, never a data tx + a cursor tx');
  assert.deepEqual(writes[0].stores.slice().sort(), ['messages', 'sessions', 'stream_cursors']);
  await storage.close();
});

test('indexeddb: an aborted transaction leaves neither rows nor cursor', async () => {
  const factory = createFakeIndexedDB();
  const storage = await openStorage(factory, 'aborted');
  const batch = [
    { store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(1) },
    { store: 'messages', key: 'msg_1', op: 'put', doc: messageDoc('msg_1', 1, NOW) },
  ];

  // The second write of the batch fails; IndexedDB aborts the whole transaction.
  factory.failAfterWrites(1);
  await assert.rejects(storage.commitEvents(batch, 1), /injected write failure|aborted/i);

  assert.equal(await storage.getCursor(), undefined);
  assert.deepEqual(await storage.scan('sessions'), []);
  assert.deepEqual(await storage.scan('messages'), []);

  // Retrying the identical batch lands both halves together.
  await storage.commitEvents(batch, 1);
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 1);
  assert.equal((await storage.scan('sessions')).length, 1);
  await storage.close();
});

test('indexeddb: data and cursor survive a close/reopen', async () => {
  const factory = createFakeIndexedDB();
  const first = await openStorage(factory, 'reopen');
  await first.commitEvents(
    [
      { store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(3) },
      { store: 'messages', key: 'msg_1', op: 'put', doc: messageDoc('msg_1', 3, NOW) },
    ],
    3,
  );
  await first.close();

  const second = await openStorage(factory, 'reopen');
  const cursor = await second.getCursor();
  assert.equal(cursor.persisted_seq, 3);
  assert.equal(cursor.applied_seq, 3);
  const bundle = await second.loadSession('ses_1');
  assert.equal(bundle.session.id, 'ses_1');
  assert.equal(bundle.messages.length, 1);
  await second.close();
});

test('indexeddb: the database name is the account namespace', async () => {
  const factory = createFakeIndexedDB();
  const storage = new IndexedDbStorage({ factory, now });
  await storage.open(scope);
  assert.equal(storage.scope.account_key, 'abc123');
  assert.deepEqual(factory.databaseNames(), ['nini-client-abc123']);
  await storage.close();
});
