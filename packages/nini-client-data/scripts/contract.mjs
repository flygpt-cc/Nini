import assert from 'node:assert/strict';
import test from 'node:test';

export const scope = { server_id: 'srv_1', user_id: 'usr_1', account_key: 'abc123' };
export const NOW = '2026-12-10T00:00:00.000Z';

export function sessionDoc(seq, overrides = {}) {
  return {
    id: 'ses_1',
    account_id: 'acc_1',
    rev: seq,
    server_seq: seq,
    deleted: 0,
    updated_at: NOW,
    title: 'hello',
    status: 'idle',
    ...overrides,
  };
}

export function messageDoc(id, seq, createdAt, overrides = {}) {
  return {
    id,
    account_id: 'acc_1',
    rev: seq,
    server_seq: seq,
    deleted: 0,
    updated_at: NOW,
    session_id: 'ses_1',
    role: 'user',
    created_at: createdAt,
    ...overrides,
  };
}

export function partDoc(id, messageId, text, ordinal, seq = 1, overrides = {}) {
  return {
    id,
    account_id: 'acc_1',
    rev: seq,
    server_seq: seq,
    deleted: 0,
    updated_at: NOW,
    message_id: messageId,
    session_id: 'ses_1',
    type: 'text',
    ordinal,
    text,
    ...overrides,
  };
}

const put = (store, key, doc) => ({ store, key, op: 'put', doc });

/**
 * Every StoragePort implementation must pass this contract. The list is the
 * executable half of §6.1: one atomic `commitEvents`, monotonic watermarks,
 * tombstone-aware reads and a session bundle the transcript can render.
 *
 * Slice 0 split the port in two: the base only has the DB-level lifecycle, and
 * every data operation lives on a host view (`base.for(host)`). The facade below
 * is the test's own bridge — explicit forwards, no prototype delegation — so the
 * shared assertions keep reading the same way.
 *
 * `schemaVersion` is a parameter because the stamp is per implementation, not
 * per contract: SQLite is on schema v4 since the search design (§5.4) while
 * IndexedDB and memory are still on 3 (Web has no FTS5 and therefore no v4
 * migration — design §1.1/§1.3). What the contract actually requires is that the
 * version is a **number**, is present after `wipeScope()`, and is the one the
 * implementation migrated to — not that the three happen to share a digit.
 */
export function runStorageContract(label, createStorage, host0 = 'host0', options = {}) {
  const schemaVersion = options.schemaVersion ?? 3;
  const open = async () => {
    const base = createStorage();
    await base.open(scope);
    const view = base.for(host0);
    return {
      host: view.host,
      get: (store, key) => view.get(store, key),
      getMany: (store, keys) => view.getMany(store, keys),
      scan: (store, query) => view.scan(store, query),
      put: (store, docs) => view.put(store, docs),
      remove: (store, keys) => view.remove(store, keys),
      commitEvents: (mutations, upToSeq) => view.commitEvents(mutations, upToSeq),
      getCursor: () => view.getCursor(),
      setCursor: (patch) => view.setCursor(patch),
      loadSession: (sessionId) => view.loadSession(sessionId),
      count: (store, query) => view.count(store, query),
      /** Lifecycle stays on the base port (§6.6 step 3 / restart tests). */
      wipeScope: () => base.wipeScope(),
      close: () => base.close(),
      hosts: () => base.hosts(),
      deleteHost: (host) => base.deleteHost(host),
      viewFor: (host) => base.for(host),
    };
  };

  test(`${label}: a fresh scope has no cursor`, async () => {
    const storage = await open();
    assert.equal(await storage.getCursor(), undefined);
    await storage.close();
  });

  test(`${label}: commitEvents writes the batch and the cursor together`, async () => {
    const storage = await open();
    await storage.commitEvents(
      [
        put('sessions', 'ses_1', sessionDoc(3)),
        put('messages', 'msg_1', messageDoc('msg_1', 3, NOW)),
      ],
      3,
    );
    const cursor = await storage.getCursor();
    assert.ok(cursor, 'the cursor row must exist after commitEvents');
    assert.equal(cursor.stream_id, 'global');
    assert.equal(cursor.persisted_seq, 3);
    assert.equal(cursor.applied_seq, 3);
    assert.equal(cursor.mode, 'live');
    assert.equal((await storage.scan('sessions')).length, 1);
    assert.equal((await storage.scan('messages')).length, 1);
    await storage.close();
  });

  test(`${label}: the persisted watermark never moves backwards`, async () => {
    const storage = await open();
    await storage.commitEvents([put('sessions', 'ses_1', sessionDoc(5))], 5);
    await storage.commitEvents([], 2);
    const cursor = await storage.getCursor();
    assert.equal(cursor.persisted_seq, 5);
    assert.equal(cursor.applied_seq, 5);
    await storage.close();
  });

  test(`${label}: loadSession returns one ordered transcript without tombstones`, async () => {
    const storage = await open();
    await storage.commitEvents(
      [
        put('sessions', 'ses_1', sessionDoc(1)),
        put('messages', 'msg_late', messageDoc('msg_late', 4, '2026-12-10T00:00:02.000Z')),
        put('messages', 'msg_early', messageDoc('msg_early', 3, '2026-12-10T00:00:01.000Z')),
        put('messages', 'msg_gone', messageDoc('msg_gone', 2, '2026-12-10T00:00:00.500Z', { deleted: 1 })),
        put('messages', 'msg_other', messageDoc('msg_other', 2, NOW, { session_id: 'ses_2' })),
        // One part per `(message, type)` (A15) — two `text` parts of one message
        // are exactly the duplicate the identity key exists to catch, so the
        // second one is a `reasoning` part here.
        put('parts', 'prt_1', partDoc('prt_1', 'msg_early', 'b', 1, 4, { type: 'reasoning' })),
        put('parts', 'prt_0', partDoc('prt_0', 'msg_early', 'a', 0, 3)),
        put('session_runtime', 'ses_1', {
          id: 'ses_1',
          session_id: 'ses_1',
          phase: 'idle',
        }),
        put('history', 'ses_1', { id: 'ses_1', session_id: 'ses_1', snapshot_seq: 4 }),
      ],
      4,
    );
    const bundle = await storage.loadSession('ses_1');
    assert.ok(bundle);
    assert.equal(bundle.session.id, 'ses_1');
    assert.deepEqual(
      bundle.messages.map((row) => row.id),
      ['msg_early', 'msg_late'],
    );
    assert.deepEqual(
      bundle.parts.map((row) => row.id),
      ['prt_0', 'prt_1'],
    );
    assert.equal(bundle.runtime.phase, 'idle');
    assert.equal(bundle.history.snapshot_seq, 4);
    assert.equal(await storage.loadSession('ses_missing'), undefined);
    await storage.close();
  });

  test(`${label}: scan filters by field, key prefix and limit; count agrees`, async () => {
    const storage = await open();
    await storage.commitEvents(
      [
        put('sessions', 'ses_a', sessionDoc(1, { id: 'ses_a', status: 'running' })),
        put('sessions', 'ses_b', sessionDoc(2, { id: 'ses_b', status: 'idle' })),
        put('sessions', 'ses_c', sessionDoc(3, { id: 'ses_c', status: 'running' })),
      ],
      3,
    );
    assert.deepEqual(
      (await storage.scan('sessions', { equals: { status: 'running' } })).map((row) => row.id).sort(),
      ['ses_a', 'ses_c'],
    );
    assert.deepEqual(
      (await storage.scan('sessions', { prefix: 'ses_b' })).map((row) => row.id),
      ['ses_b'],
    );
    assert.equal((await storage.scan('sessions', { limit: 1 })).length, 1);
    assert.equal(await storage.count('sessions'), 3);
    assert.equal(await storage.count('sessions', { equals: { status: 'running' } }), 2);
    await storage.close();
  });

  test(`${label}: getMany keeps the requested order and leaves holes`, async () => {
    const storage = await open();
    await storage.commitEvents(
      [
        put('sessions', 'ses_a', sessionDoc(1, { id: 'ses_a' })),
        put('sessions', 'ses_b', sessionDoc(2, { id: 'ses_b' })),
      ],
      2,
    );
    const rows = await storage.getMany('sessions', ['ses_b', 'ses_missing', 'ses_a']);
    assert.equal(rows[0].id, 'ses_b');
    assert.equal(rows[1], undefined);
    assert.equal(rows[2].id, 'ses_a');
    await storage.close();
  });

  test(`${label}: put rejects a document without its key path`, async () => {
    const storage = await open();
    await assert.rejects(storage.put('sessions', [{ title: 'no id' }]), /key path/);
    await storage.close();
  });

  test(`${label}: setCursor keeps persisted_seq <= applied_seq`, async () => {
    const storage = await open();
    await storage.commitEvents([], 1);
    const cursor = await storage.setCursor({ applied_seq: 4, persisted_seq: 10, mode: 'recovering' });
    assert.equal(cursor.applied_seq, 4);
    assert.equal(cursor.persisted_seq, 4);
    assert.equal(cursor.mode, 'recovering');
    assert.equal((await storage.getCursor()).persisted_seq, 4);
    await storage.close();
  });

  test(`${label}: remove and delete mutations drop the row`, async () => {
    const storage = await open();
    await storage.commitEvents(
      [
        put('sessions', 'ses_a', sessionDoc(1, { id: 'ses_a' })),
        put('sessions', 'ses_b', sessionDoc(2, { id: 'ses_b' })),
      ],
      2,
    );
    await storage.remove('sessions', ['ses_a']);
    await storage.commitEvents([{ store: 'sessions', key: 'ses_b', op: 'delete' }], 3);
    assert.deepEqual(await storage.scan('sessions'), []);
    await storage.close();
  });

  /**
   * §6.6 step 3 — one assertion for all three implementations, because this is
   * where they used to disagree: IndexedDB and memory cleared *every* store
   * (including `keys`), SQLite kept the account-wide four. Deleting `keys` makes
   * the existing ciphertext undecryptable, and `keys` is step 2 of the same
   * procedure, owned by the caller — not by the storage layer.
   */
  test(`${label}: wipeScope clears data but keeps keys, meta, prefs and projects`, async () => {
    const storage = await open();

    // The version stamp is part of the port contract: a **number** that is
    // present, survives the wipe, and equals the version this implementation
    // speaks (SQLite 4, IndexedDB/memory 3 — passed in by the adapter's suite).
    const version = await storage.get('meta', 'schema_version');
    assert.equal(version.value, schemaVersion, `${label}: meta.schema_version is the number ${schemaVersion}`);

    await storage.put('keys', [{ key_id: 'k1', wrapped: 'ciphertext' }]);
    await storage.put('user_prefs', [{ scope_key: 'global', theme: 'dark' }]);
    await storage.put('projects', [{ id: 'proj_1', name: 'demo' }]);
    await storage.put('hosts', [{ host_id: host0 }]);
    await storage.commitEvents([put('sessions', 'ses_1', sessionDoc(1))], 1);

    await storage.wipeScope();

    // Data, the cursor and the host registry are gone.
    assert.equal(await storage.getCursor(), undefined);
    assert.deepEqual(await storage.scan('sessions'), []);
    assert.deepEqual(await storage.scan('hosts'), []);

    // Identity survives: ciphertext stays decryptable and the schema version
    // does not reset to "absent" (which would look like a v2 database).
    assert.equal((await storage.get('keys', 'k1')).key_id, 'k1', `${label}: keys survive`);
    assert.equal((await storage.get('user_prefs', 'global')).theme, 'dark');
    assert.equal((await storage.get('projects', 'proj_1')).name, 'demo');
    assert.equal(
      (await storage.get('meta', 'schema_version')).value,
      schemaVersion,
      `${label}: schema_version survives the wipe`,
    );

    // Still usable.
    await storage.commitEvents([put('sessions', 'ses_2', sessionDoc(2, { id: 'ses_2' }))], 2);
    assert.equal((await storage.getCursor()).persisted_seq, 2);
    await storage.close();
  });

  test(`${label}: host partitions are isolated and rows carry storage_key + host_id`, async () => {
    const storage = await open();
    const host1 = storage.viewFor(/** @type {any} */ ('host1'));
    await storage.commitEvents(
      [put('sessions', 'ses_1', sessionDoc(1, { id: 'ses_1' }))],
      1,
    );
    await host1.put('sessions', [sessionDoc(2, { id: 'ses_1' })]);

    // Same business key, two hosts: two physical rows.
    assert.deepEqual(
      (await storage.scan('sessions')).map((row) => row.id),
      ['ses_1'],
    );
    assert.deepEqual(
      (await host1.scan('sessions')).map((row) => row.id),
      ['ses_1'],
    );
    const mine = await storage.get('sessions', 'ses_1');
    assert.equal(mine.storage_key, `${host0}:ses_1`);
    assert.equal(mine.host_id, host0);
    assert.equal(mine.id, 'ses_1', 'the protocol key stays raw');

    // A prefix is re-anchored to the view's partition, never global.
    await storage.put('sessions', [
      sessionDoc(3, { id: 'ses_b' }),
      sessionDoc(4, { id: 'ses_c' }),
    ]);
    assert.deepEqual(
      (await storage.scan('sessions', { prefix: 'ses_b' })).map((row) => row.id),
      ['ses_b'],
    );
    assert.deepEqual(await host1.scan('sessions', { prefix: 'ses_b' }), []);
    assert.equal(await storage.count('sessions'), 3, 'count is host-scoped too');

    // Account-wide stores are passed through untouched: no host_id column.
    const prefs = storage.viewFor(host0);
    await prefs.put('user_prefs', [{ scope_key: 'global', theme: 'dark' }]);
    const pref = await prefs.get('user_prefs', 'global');
    assert.equal(pref.theme, 'dark');
    assert.equal(pref.host_id, undefined, 'user_prefs is account-wide');
    assert.equal(pref.storage_key, undefined);

    // `stream_cursors` is the one exemption: storage_key is the host itself.
    await storage.commitEvents([], 6);
    const [cursorRow] = await storage.scan('stream_cursors');
    assert.equal(cursorRow.stream_id, 'global');
    assert.equal(cursorRow.storage_key, host0, 'no colon in the cursor key');
    await storage.close();
  });

  test(`${label}: hosts() lists the registry and deleteHost sweeps one partition`, async () => {
    const storage = await open();
    assert.deepEqual(await storage.hosts(), [], 'a fresh scope has no hosts');

    const host1 = storage.viewFor(/** @type {any} */ ('host1'));
    await storage.put('hosts', [{ host_id: host0 }, { host_id: 'host1' }]);
    assert.deepEqual([...(await storage.hosts())].sort(), ['host0', 'host1']);

    await storage.put('sessions', [sessionDoc(1, { id: 'ses_0' })]);
    await storage.put('messages', [messageDoc('msg_0', 1, NOW, { id: 'msg_0' })]);
    await host1.put('sessions', [sessionDoc(2, { id: 'ses_1' })]);
    await storage.put('user_prefs', [{ scope_key: 'global', theme: 'dark' }]);

    const result = await storage.deleteHost(host0);
    assert.equal(result.deleted, 3, '2 data rows + the registry row of host0');

    assert.deepEqual(await storage.scan('sessions'), [], 'host0 rows are gone');
    assert.deepEqual(await storage.scan('messages'), []);
    assert.deepEqual(
      (await host1.scan('sessions')).map((row) => row.id),
      ['ses_1'],
      'host1 survives untouched',
    );
    assert.deepEqual(await storage.hosts(), ['host1'], 'the registry row is deleted');
    assert.equal(
      (await storage.get('user_prefs', 'global')).theme,
      'dark',
      'account-wide stores survive deleteHost',
    );
    await storage.close();
  });

  test(`${label}: a closed storage rejects every operation`, async () => {
    const storage = await open();
    await storage.close();
    await assert.rejects(storage.get('sessions', 'ses_1'), /closed|open\(scope\)/);
    await assert.rejects(storage.commitEvents([], 1), /closed|open\(scope\)/);
  });
}
