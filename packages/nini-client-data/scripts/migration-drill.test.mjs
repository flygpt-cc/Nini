#!/usr/bin/env node
/**
 * v2 → v3 migration drill (design §6.2, S0/2a).
 *
 *   node packages/nini-client-data/scripts/migration-drill.test.mjs
 *
 * The upgrade is irrecoverable by design: the 17 host-scoped stores change
 * their key path, so v3 *rebuilds* them and carries nothing over. What must
 * survive is exactly the account-wide half — `keys` (deleting it would make the
 * existing ciphertext undecryptable), `meta`, `user_prefs`, `projects`.
 *
 * Assertions:
 *   1. a v2 database opens as v3;
 *   2. every data store comes up empty (the wipe is the migration contract);
 *   3. `keys` still has its one row and `meta.schema_version === 3`;
 *   4. the new indexes exist — `parts.identity_key` is unique + sparse and the
 *      old ordinal index is gone;
 *   5. the `hosts` registry exists and is empty;
 *   6. reopening a v3 database never re-runs the wipe.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

const outDir = buildPackage();
const { DB_VERSION, HOST0, IndexedDbStorage } = await loadPackage(outDir);
const types = await import(pathToFileURL(path.join(outDir, 'domain', 'types.js')).href);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** The v2 schema as it shipped at HEAD~ (raw keys, no `hosts`, no identity_key). */
const V2_KEY_PATHS = {
  sessions: 'id',
  messages: 'id',
  parts: 'id',
  session_runtime: 'session_id',
  turns: 'message_id',
  history: 'session_id',
  permissions: 'id',
  queue_items: 'id',
  stream_cursors: 'stream_id',
  outbox: 'client_request_id',
  user_prefs: 'scope_key',
  drafts: 'session_id',
  read_cursors: 'session_id',
  scroll_anchors: 'anchor_key',
  favorites: 'message_id',
  recent_sessions: 'session_id',
  user_actions: 'id',
  projects: 'id',
  meta: 'key',
  mismatches: 'id',
  keys: 'key_id',
};

/**
 * Build a real v2 database with `createFakeIndexedDB`, the same way the v2 code
 * would have: every store at version 2, the old `parts` index, one wrapped key,
 * `meta.schema_version = 2` and a little live data to be wiped.
 */
async function seedV2(factory, name) {
  const request = factory.open(name, 2);
  await new Promise((resolve, reject) => {
    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;
      for (const [store, keyPath] of Object.entries(V2_KEY_PATHS)) {
        db.createObjectStore(store, { keyPath });
      }
      tx.objectStore('parts').createIndex('message_ordinal', ['message_id', 'ordinal']);
      tx.objectStore('keys').put({ key_id: 'k1', wrapped_key: 'cipher:v2:deadbeef' });
      tx.objectStore('meta').put({ key: 'schema_version', value: 2 });
      tx.objectStore('meta').put({ key: 'device_id', value: 'dev_v2' });
      tx.objectStore('sessions').put({
        id: 'ses_1',
        account_id: 'acc_1',
        rev: 1,
        server_seq: 1,
        deleted: 0,
        updated_at: NOW,
        status: 'idle',
      });
      tx.objectStore('messages').put({
        id: 'msg_1',
        session_id: 'ses_1',
        created_at: NOW,
        seq: 1,
        deleted: 0,
      });
      tx.objectStore('parts').put({
        id: 'prt_1',
        message_id: 'msg_1',
        session_id: 'ses_1',
        ordinal: 0,
        text: 'hi',
      });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error ?? new Error('seeding v2 failed'));
  });
}

const openV3 = async (factory, name) => {
  const storage = new IndexedDbStorage({ factory, databaseName: name, now: () => NOW });
  await storage.open(scope);
  return storage;
};

test('migration drill: v2 opens as v3 with the data half wiped and `keys` intact', async () => {
  const factory = createFakeIndexedDB();
  const name = 'drill-v2-to-v3';
  await seedV2(factory, name);

  const before = factory.inspect(name);
  assert.equal(before.version, 2);
  assert.equal(before.stores.keys.docs.length, 1);

  const storage = await openV3(factory, name);

  // ① open works and reports v3.
  assert.equal(DB_VERSION, 3);
  const schema = factory.inspect(name);
  assert.equal(schema.version, 3);
  assert.equal(storage.scope.account_key, 'abc123');

  // ② every rebuilt data store is empty.
  for (const store of [
    'sessions',
    'messages',
    'parts',
    'session_runtime',
    'turns',
    'history',
    'permissions',
    'queue_items',
    'stream_cursors',
    'drafts',
    'read_cursors',
    'scroll_anchors',
    'favorites',
    'recent_sessions',
    'outbox',
    'user_actions',
    'mismatches',
  ]) {
    assert.deepEqual(schema.stores[store].docs, [], `${store} must be wiped by the rebuild`);
  }

  // ③ the account-wide half survives, and meta records the new version.
  assert.deepEqual(schema.stores.keys.docs, [{ key_id: 'k1', wrapped_key: 'cipher:v2:deadbeef' }]);
  const version_row = schema.stores.meta.docs.find((row) => row.key === 'schema_version');
  assert.equal(version_row.value, 3);
  assert.ok(
    schema.stores.meta.docs.some((row) => row.key === 'device_id' && row.value === 'dev_v2'),
    'other meta rows survive too',
  );

  // ④ the index matrix: identity_key is unique+sparse, the ordinal index is gone.
  const parts_indexes = new Map(schema.stores.parts.indexes.map((index) => [index.name, index]));
  assert.ok(parts_indexes.has('identity_key'), 'parts.identity_key exists');
  assert.equal(parts_indexes.get('identity_key').unique, true);
  assert.equal(parts_indexes.get('identity_key').sparse, true);
  assert.equal(parts_indexes.has('message_ordinal'), false, 'the phantom index is dropped');
  assert.ok(parts_indexes.has('host_message'));
  assert.ok(parts_indexes.has('host_session'));
  assert.equal(schema.stores.parts.keyPath, 'storage_key');
  assert.equal(schema.stores.sessions.keyPath, 'storage_key');
  assert.equal(schema.stores.outbox.keyPath, 'client_request_id', 'outbox keeps its key');
  assert.equal(schema.stores.keys.keyPath, 'key_id', 'keys is untouched');
  assert.equal(schema.stores.meta.keyPath, 'key');
  assert.equal(schema.stores.projects.keyPath, 'id');

  // ⑤ the hosts registry exists and is empty.
  assert.ok(schema.stores.hosts, 'hosts store exists');
  assert.equal(schema.stores.hosts.keyPath, 'host_id');
  assert.deepEqual(schema.stores.hosts.docs, []);
  assert.deepEqual(await storage.hosts(), []);

  // ⑥ reopening does not wipe again: a row written after v3 survives.
  await storage.for(HOST0).put('sessions', [
    { id: 'ses_v3', account_id: 'acc_1', rev: 1, server_seq: 0, deleted: 0, updated_at: NOW },
  ]);
  await storage.close();

  const reopened = await openV3(factory, name);
  assert.deepEqual(
    (await reopened.for(HOST0).scan('sessions')).map((row) => row.id),
    ['ses_v3'],
    'a v3 database is never rebuilt twice',
  );
  const after = factory.inspect(name);
  assert.equal(after.version, 3);
  assert.equal(after.stores.keys.docs.length, 1, 'keys still holds the wrapped key');
  assert.equal(after.stores.parts.docs.length, 0);
  await reopened.close();
});

test('migration drill: the key mapping is `<host>:<raw>`, and stream_cursors is the exemption', () => {
  const { KEY_PATHS, RAW_KEY_PATHS, STORAGE_KEY_STORES, keyOf, parseKey, LegacyKeyError, docKey } =
    types;

  assert.equal(STORAGE_KEY_STORES.size, 14);
  assert.ok(STORAGE_KEY_STORES.has('parts'));
  assert.ok(STORAGE_KEY_STORES.has('stream_cursors'));

  assert.equal(KEY_PATHS.parts, 'storage_key');
  assert.equal(KEY_PATHS.messages, 'storage_key');
  assert.equal(KEY_PATHS.outbox, 'client_request_id');
  assert.equal(KEY_PATHS.user_prefs, 'scope_key');
  assert.equal(KEY_PATHS.user_actions, 'id');
  assert.equal(KEY_PATHS.hosts, 'host_id');
  assert.equal(RAW_KEY_PATHS.parts, 'id', 'the business key is unchanged');

  assert.equal(docKey('parts', { id: 'prt_1' }), 'prt_1');
  assert.equal(docKey('stream_cursors', { stream_id: 'global' }), 'global');

  assert.equal(keyOf('host0', 'ses_1'), 'host0:ses_1');
  assert.equal(keyOf('host7', 'prt:msg:2'), 'host7:prt:msg:2');

  assert.deepEqual(parseKey('host0:ses_1'), { host: 'host0', raw: 'ses_1' });
  assert.deepEqual(
    parseKey('host0:prt:msg_1:2'),
    { host: 'host0', raw: 'prt:msg_1:2' },
    'only the first colon splits host from raw',
  );
  assert.throws(
    () => parseKey('ses_1'),
    (error) => error instanceof LegacyKeyError && error.name === 'LegacyKeyError',
    'an unprefixed v2 key is a programming error, not a silent host-less read',
  );
  assert.throws(() => parseKey(':raw'));
});
