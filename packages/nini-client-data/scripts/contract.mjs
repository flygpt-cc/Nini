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
 */
export function runStorageContract(label, createStorage, host0 = 'host0') {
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
        put('parts', 'prt_1', partDoc('prt_1', 'msg_early', 'b', 1, 4)),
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

  test(`${label}: wipeScope clears data and cursor but stays usable`, async () => {
    const storage = await open();
    await storage.commitEvents([put('sessions', 'ses_1', sessionDoc(1))], 1);
    await storage.wipeScope();
    assert.equal(await storage.getCursor(), undefined);
    assert.deepEqual(await storage.scan('sessions'), []);
    await storage.commitEvents([put('sessions', 'ses_2', sessionDoc(2, { id: 'ses_2' }))], 2);
    assert.equal((await storage.getCursor()).persisted_seq, 2);
    await storage.close();
  });

  test(`${label}: a closed storage rejects every operation`, async () => {
    const storage = await open();
    await storage.close();
    await assert.rejects(storage.get('sessions', 'ses_1'), /closed|open\(scope\)/);
    await assert.rejects(storage.commitEvents([], 1), /closed|open\(scope\)/);
  });
}
