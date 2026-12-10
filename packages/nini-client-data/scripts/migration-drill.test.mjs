#!/usr/bin/env node
/**
 * v2 → v3 → v4 migration drill (design §6.2, §5.4, §14.11, S0/2a).
 *
 *   node packages/nini-client-data/scripts/migration-drill.test.mjs
 *
 * Two ladders, two very different contracts:
 *
 *   **v2 → v3 is a rebuild** (irrecoverable by design): the 17 host-scoped
 *   stores change their key path, so v3 deletes and recreates them and carries
 *   nothing over. What must survive is exactly the account-wide half — `keys`
 *   (deleting it would make the existing ciphertext undecryptable), `meta`,
 *   `user_prefs`, `projects`.
 *
 *   **v3 → v4 is additive** (§14.11): only the eight host-prefixed indexes
 *   SQLite already had are added, in place. **No row is touched** — IndexedDB
 *   has no column to add, so wiping here would destroy data to gain nothing
 *   (contrast SQLite's v3 → v4, which must rebuild because `hosts.slot` is a
 *   column and `ALTER TABLE` is not idempotent).
 *
 * Assertions:
 *   1. a v2 database opens at v4, passing through the v3 rebuild;
 *   2. every rebuilt data store comes up empty (the wipe is the v2 → v3 contract);
 *   3. `keys` still has its one row and `meta.schema_version === SCHEMA_VERSION`;
 *   4. the new indexes exist — `parts.identity_key` is unique + sparse and the
 *      old ordinal index is gone;
 *   5. the `hosts` registry exists and is empty;
 *   6. reopening a v4 database never re-runs the wipe;
 *   7. v3 → v4 keeps every row and adds exactly the eight missing indexes;
 *   8. v2 → v4 reaches the same index matrix as v3 → v4 (one chain, one result).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { pathToFileURL } from 'node:url';

import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { DB_VERSION, HOST0, IndexedDbStorage, SCHEMA_VERSION } = await loadPackage(outDir);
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

/**
 * The **v3** shape, frozen in the test on purpose (not read from `KEY_PATHS`):
 * a drill that follows today's source cannot notice a change to it. v4 added no
 * key path and no column — only indexes — so these are still the live ones.
 */
const V3_KEY_PATHS = {
  sessions: 'storage_key',
  messages: 'storage_key',
  parts: 'storage_key',
  session_runtime: 'storage_key',
  turns: 'storage_key',
  history: 'storage_key',
  permissions: 'storage_key',
  queue_items: 'storage_key',
  stream_cursors: 'storage_key',
  outbox: 'client_request_id',
  user_prefs: 'scope_key',
  drafts: 'storage_key',
  read_cursors: 'storage_key',
  scroll_anchors: 'storage_key',
  favorites: 'storage_key',
  recent_sessions: 'storage_key',
  user_actions: 'id',
  projects: 'id',
  meta: 'key',
  mismatches: 'id',
  keys: 'key_id',
  hosts: 'host_id',
};

/**
 * The **17 indexes v3 shipped** (before the v4 additions of §14.11). Frozen
 * here for the same reason: this is what an older build left on disk.
 */
const V3_INDEXES = {
  sessions: [
    ['host_updated', ['host_id', 'updated_at']],
    ['host_pinned', ['host_id', 'pinned_at']],
    ['host_agent_updated', ['host_id', 'agent_id', 'updated_at']],
    ['host_parent', ['host_id', 'parent_id']],
    ['host_status', ['host_id', 'status']],
  ],
  messages: [
    ['host_session_created', ['host_id', 'session_id', 'created_at', 'id']],
    ['host_session_seq', ['host_id', 'session_id', 'seq']],
  ],
  parts: [
    ['host_message', ['host_id', 'message_id']],
    ['host_session', ['host_id', 'session_id']],
  ],
  turns: [['host_session_started', ['host_id', 'session_id', 'started_at']]],
  permissions: [
    ['host_session_status', ['host_id', 'session_id', 'status']],
    ['host_expires', ['host_id', 'expires_at']],
  ],
  queue_items: [['host_session_position', ['host_id', 'session_id', 'position']]],
  outbox: [
    ['host_status_retry', ['host_id', 'status', 'next_retry_at']],
    ['host_session', ['host_id', 'session_id']],
  ],
  mismatches: [
    ['host_store_entity', ['host_id', 'store', 'entity_id']],
    ['host_created', ['host_id', 'created_at']],
  ],
};

/** The eight indexes v4 adds, as `store → index name` (§14.11). */
const V4_ADDED_INDEXES = {
  session_runtime: 'host_session',
  history: 'host_session',
  drafts: 'host_session',
  read_cursors: 'host_session',
  scroll_anchors: 'host_anchor',
  favorites: 'host_session_created',
  recent_sessions: 'host_opened',
  user_actions: 'host_kind_created',
};

/**
 * Build a **v3** database with one row in each store that v4 adds an index to,
 * plus `parts`/`sessions`/`keys`, so "no row is lost" is a real assertion and not
 * an empty-store tautology.
 */
async function seedV3(factory, name) {
  const request = factory.open(name, 3);
  await new Promise((resolve, reject) => {
    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;
      for (const [store, keyPath] of Object.entries(V3_KEY_PATHS)) {
        db.createObjectStore(store, { keyPath });
      }
      for (const [store, indexes] of Object.entries(V3_INDEXES)) {
        for (const [indexName, keyPath] of indexes) {
          tx.objectStore(store).createIndex(indexName, keyPath);
        }
      }
      tx.objectStore('parts').createIndex('identity_key', 'identity_key', {
        unique: true,
        sparse: true,
      });
      tx.objectStore('keys').put({ key_id: 'k1', wrapped_key: 'cipher:v3:cafebabe' });
      tx.objectStore('meta').put({ key: 'schema_version', value: 3 });
      tx.objectStore('meta').put({ key: 'device_id', value: 'dev_v3' });
      tx.objectStore('user_prefs').put({ scope_key: 'global', theme: 'dark' });
      tx.objectStore('projects').put({ id: 'proj_1', name: 'kept' });
      const row = (store, key, extra = {}) => ({
        storage_key: `${HOST0}:${key}`,
        host_id: HOST0,
        ...extra,
      });
      tx.objectStore('sessions').put(row('sessions', 'ses_1', { id: 'ses_1', status: 'idle' }));
      tx.objectStore('parts').put(row('parts', 'prt_1', { id: 'prt_1', message_id: 'msg_1', text: 'hi' }));
      tx.objectStore('session_runtime').put(row('session_runtime', 'ses_1', { session_id: 'ses_1' }));
      tx.objectStore('history').put(row('history', 'ses_1', { session_id: 'ses_1' }));
      tx.objectStore('drafts').put(row('drafts', 'ses_1', { session_id: 'ses_1', text: 'draft' }));
      tx.objectStore('read_cursors').put(row('read_cursors', 'ses_1', { session_id: 'ses_1' }));
      tx.objectStore('scroll_anchors').put(row('scroll_anchors', 'ses_1', { anchor_key: 'a1' }));
      tx.objectStore('favorites').put(
        row('favorites', 'msg_1', { message_id: 'msg_1', session_id: 'ses_1', created_at: NOW }),
      );
      tx.objectStore('recent_sessions').put(
        row('recent_sessions', 'ses_1', { session_id: 'ses_1', opened_at: NOW }),
      );
      tx.objectStore('user_actions').put({ id: 'ua_1', host_id: HOST0, kind: 'tap', created_at: NOW });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error ?? new Error('seeding v3 failed'));
  });
}

const openCurrent = async (factory, name) => {
  const storage = new IndexedDbStorage({ factory, databaseName: name, now: () => NOW });
  await storage.open(scope);
  return storage;
};

test('migration drill: v2 opens as v4 (through the v3 rebuild), data half wiped, `keys` intact', async () => {
  const factory = createFakeIndexedDB();
  const name = 'drill-v2-to-v4';
  await seedV2(factory, name);

  const before = factory.inspect(name);
  assert.equal(before.version, 2);
  assert.equal(before.stores.keys.docs.length, 1);

  const storage = await openCurrent(factory, name);

  // ① open works and reports the shared version.
  assert.equal(DB_VERSION, SCHEMA_VERSION);
  const schema = factory.inspect(name);
  assert.equal(schema.version, SCHEMA_VERSION);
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
  assert.equal(version_row.value, SCHEMA_VERSION);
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
  // `host_message` was in the v3 fixture above (`V3_INDEXES`) because v3 really
  // shipped it, but the upgrade must **not** recreate it: no read path filters
  // `parts` by `message_id` (T628). This is the same assertion the SQLite side
  // makes on `sqlite_master`.
  assert.equal(
    parts_indexes.has('host_message'),
    false,
    'the dead write-only index is not recreated by the upgrade',
  );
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

  // ⑤b the v4 indexes are there too: a v2 file climbed the whole chain.
  for (const [store, indexName] of Object.entries(V4_ADDED_INDEXES)) {
    const names = schema.stores[store].indexes.map((index) => index.name);
    assert.ok(names.includes(indexName), `${store}.${indexName} exists after v2 → v4 — got: ${names.join(', ')}`);
  }

  // ⑥ reopening does not wipe again: a row written after the upgrade survives.
  await storage.for(HOST0).put('sessions', [
    { id: 'ses_v4', account_id: 'acc_1', rev: 1, server_seq: 0, deleted: 0, updated_at: NOW },
  ]);
  await storage.close();

  const reopened = await openCurrent(factory, name);
  assert.deepEqual(
    (await reopened.for(HOST0).scan('sessions')).map((row) => row.id),
    ['ses_v4'],
    'a v4 database is never rebuilt twice',
  );
  const after = factory.inspect(name);
  assert.equal(after.version, SCHEMA_VERSION);
  assert.equal(after.stores.keys.docs.length, 1, 'keys still holds the wrapped key');
  assert.equal(after.stores.parts.docs.length, 0);
  await reopened.close();
});

test('migration drill: v3 → v4 only adds the eight indexes — every row is kept', async () => {
  const factory = createFakeIndexedDB();
  const name = 'drill-v3-to-v4';
  await seedV3(factory, name);

  const before = factory.inspect(name);
  assert.equal(before.version, 3);
  for (const [store, indexName] of Object.entries(V4_ADDED_INDEXES)) {
    assert.equal(
      before.stores[store].indexes.some((index) => index.name === indexName),
      false,
      `${store} must not have ${indexName} before the upgrade (v3 had 17 indexes)`,
    );
  }

  const storage = await openCurrent(factory, name);
  const schema = factory.inspect(name);

  // ① the database is at the shared version, stamped as a number.
  assert.equal(schema.version, SCHEMA_VERSION);
  assert.equal(schema.version, DB_VERSION);
  const versionRow = schema.stores.meta.docs.find((row) => row.key === 'schema_version');
  assert.equal(versionRow.value, SCHEMA_VERSION, 'meta.schema_version is the shared number');

  // ② nothing was wiped: every store the v4 delta touches keeps its row…
  for (const store of Object.keys(V4_ADDED_INDEXES)) {
    assert.equal(schema.stores[store].docs.length, 1, `${store} keeps its row across v3 → v4`);
  }
  // …and so does the rest of the database (this is the difference from SQLite,
  // whose v3 → v4 rebuilds `hosts` and drops the 18 host tables).
  assert.equal(schema.stores.keys.docs.length, 1, 'keys survives');
  assert.equal(schema.stores.projects.docs.length, 1, 'projects survives');
  assert.equal(schema.stores.sessions.docs.length, 1, 'sessions survives');
  assert.equal(schema.stores.parts.docs.length, 1, 'parts survives — no rebuild, no unique-index trap');
  assert.equal(schema.stores.meta.docs.length, 2, 'meta keeps its other rows (device_id)');
  assert.equal(schema.stores.parts.keyPath, 'storage_key', 'v4 changes no key path');

  // ③ the eight indexes are there, on the right store, with the right columns.
  const expectedColumns = {
    session_runtime: 'host_id,session_id',
    history: 'host_id,session_id',
    drafts: 'host_id,session_id',
    read_cursors: 'host_id,session_id',
    scroll_anchors: 'host_id,anchor_key',
    favorites: 'host_id,session_id,created_at',
    recent_sessions: 'host_id,opened_at',
    user_actions: 'host_id,kind,created_at',
  };
  for (const [store, indexName] of Object.entries(V4_ADDED_INDEXES)) {
    const index = schema.stores[store].indexes.find((entry) => entry.name === indexName);
    assert.ok(index, `${store}.${indexName} exists after the upgrade`);
    assert.equal(index.keyPath.join(','), expectedColumns[store], `${store}.${indexName} columns`);
  }

  // ④ the rows are not merely present, they are answerable through the port.
  assert.deepEqual(
    (await storage.for(HOST0).scan('drafts')).map((row) => row.storage_key),
    [`${HOST0}:ses_1`],
  );
  assert.equal((await storage.for(HOST0).get('favorites', 'msg_1')).session_id, 'ses_1');
  assert.equal((await storage.for(HOST0).get('scroll_anchors', 'ses_1')).anchor_key, 'a1');
  await storage.close();

  // ⑤ reopening a v4 database does not upgrade again and loses nothing.
  const reopened = await openCurrent(factory, name);
  const after = factory.inspect(name);
  assert.equal(after.version, SCHEMA_VERSION);
  assert.equal(after.stores.drafts.docs.length, 1, 'a second open is a no-op');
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
