import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

/**
 * The schema version every implementation must stamp, read from its one source
 * of truth — `src/kernel/schema-version.ts`. Read instead of hard-coded so this
 * harness cannot drift away from the adapters (the 4/3/3 split this contract now
 * forbids came from each suite holding its own digit).
 */
export const SCHEMA_VERSION = readSchemaVersionConstant();

function readSchemaVersionConstant() {
  const source = readFileSync(
    new URL('../src/kernel/schema-version.ts', import.meta.url),
    'utf8',
  );
  const match = /export const SCHEMA_VERSION = (\d+);/.exec(source);
  assert.ok(match, 'kernel/schema-version.ts must export `const SCHEMA_VERSION = <number>`');
  return Number(match[1]);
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
 * `meta.schema_version` is **not** a per-implementation detail: every
 * implementation stamps the same `SCHEMA_VERSION` (kernel/schema-version.ts), so
 * this harness takes no version parameter and asserts one digit for all three.
 * What the contract requires is that the version is a **number**, is present
 * after `wipeScope()`, and equals the shared constant — the three small splits
 * (SQLite 4, IndexedDB/memory 3) are exactly what §14.11 closed.
 */
export function runStorageContract(label, createStorage, host0 = 'host0') {
  const schemaVersion = SCHEMA_VERSION;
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
    // present, survives the wipe, and equals the one `SCHEMA_VERSION` all three
    // adapters stamp (§14.11) — read from its source, not passed per suite.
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

/* ===========================================================================
 * Search contract (design §13.2, C1–C18) — the skeleton with teeth.
 *
 * The assertions are derived from the implementation's **self-reported**
 * `searchCapability`:
 *
 *   - `none`     → only C2 runs: "declared none must not offer a working
 *                  `search`, or if it does, that search must answer
 *                  `{status:'unsupported'}`; it must never masquerade as an
 *                  empty success and must never throw".
 *   - `linear` / `fts5` → the positive assertions run (C3, C5, C6, C7, C8 …).
 *
 * This runner is deliberately separate from `runStorageContract` and shares no
 * state with it: `meta.schema_version` is not mentioned here at all (it is the
 * storage contract's business, and it is one number for every implementation).
 *
 * Why a "harness" and not a raw `StoragePort`: the same assertions must run
 * against (a) the real storage implementations in their `none` state, (b) a
 * reference `linear` search, and (c) deliberately-broken fixtures that must go
 * red (see `scripts/search-contract.test.mjs`). A harness hides only *how a row
 * gets seeded and searched*; the assertions themselves are identical.
 *
 * Harness shape (all methods may be sync or async unless noted):
 *
 *   {
 *     capability: 'fts5' | 'linear' | 'none',   // self-reported
 *     seed(host, parts),                        // parts: [{id, messageId, text, sessionId?}]
 *     search(host, query),                      // -> SearchResult; ABSENT when none
 *     shortfallProbe?(host),                     // -> SearchResult for an orphan-eaten window (C14)
 *     close?(),                                  // release the storage
 *   }
 *
 * Note on numbering: the loudest teeth the brief asks for map to design §13.2
 * as C5 (middle substring), C6 (absent→0), C7 (cross-host), C8 (short query →
 * `need_more_chars`, which design labels C4), C14 (shortfall), C16
 * (`historyComplete`). We keep the brief's ids so a red reads the same number
 * the reviewer expects; the design number is noted on each check.
 * =========================================================================== */

/** Design §13.2 C3: the minimum query size each capability promises. */
export const SEARCH_MIN_CHARS = Object.freeze({ fts5: 3, linear: 1 });

const capabilityOf = (harness) => harness.capability ?? 'none';
const isIndexed = (capability) => capability === 'fts5' || capability === 'linear';

/** A short non-empty query that is shorter than `minChars` for `capability`. */
function shortQueryFor(capability) {
  const min = SEARCH_MIN_CHARS[capability];
  // `min - 1` chars. For linear that is 0 ⇒ the empty string, which is still a
  // legitimate "too short" query (need at least one character to search).
  return '攻'.repeat(Math.max(0, min - 1));
}

/** A matching query of exactly `minChars` characters for `capability`. */
function minQueryFor(capability) {
  const min = SEARCH_MIN_CHARS[capability];
  // '攻克登' is a real middle substring of the C5 corpus; pad for linear (min=1)
  // using the same corpus characters so the boundary query is still meaningful.
  return '继续攻克登录流程的全部细节'.slice(0, Math.max(1, min));
}

const SEED_MIDDLE = { id: 'prt_seed_mid', messageId: 'msg_seed', text: '继续攻克登录流程的全部细节' };

/**
 * The C1–C18 skeleton. Each entry: `{ id, design, title, appliesTo(cap), run?,
 * todo? }`. `run(harness)` asserts and throws on violation; a `todo` entry has
 * no `run` and is skipped with an explicit reason — never a fake pass.
 *
 * Implemented now: C1, C2, C3, C5, C6, C7, C8, C11, C13, C14(if hook present).
 * Left as explicit TODOs (they need later slices' machinery): C4 (folded into
 * C8), C9 (partial/indexedRows — fields not on the frozen SearchResult), C10
 * (replacement/rebuild — needs the indexer), C12 (deleteHost — needs a real FTS
 * index), C15 (slot exhaustion — needs sqlite slot allocation), C16
 * (`historyComplete` — field not on the frozen SearchResult), C17
 * (`reconcileDiff` — belongs to the reconcile slice), C18 (D3 threshold — needs
 * the reconciler).
 */
export function searchChecks() {
  return [
    {
      id: 'C1',
      design: 'C1',
      title: 'capability is one of fts5 / linear / none',
      appliesTo: () => true,
      async run(harness) {
        const cap = capabilityOf(harness);
        assert.ok(
          cap === 'fts5' || cap === 'linear' || cap === 'none',
          `C1: capability must be fts5/linear/none, got ${JSON.stringify(cap)}`,
        );
      },
    },
    {
      id: 'C2',
      design: 'C2',
      title: 'a none implementation never fakes success and never throws',
      appliesTo: (cap) => cap === 'none',
      async run(harness) {
        // Declared none and offers no `search` ⇒ conformant (the common case).
        if (typeof harness.search !== 'function') return;
        let result;
        try {
          result = await harness.search('host0', { text: '登录' });
        } catch (error) {
          assert.fail(`C2: a none search must not throw, but threw: ${error && error.message}`);
        }
        assert.notEqual(
          result && result.status,
          'ok',
          'C2: a none search must not return {status:"ok"} (an empty array is a lie)',
        );
        assert.equal(
          result && result.status,
          'unsupported',
          'C2: a none search must return {status:"unsupported"}',
        );
        assert.ok(
          typeof result.reason === 'string' && result.reason.length > 0,
          'C2: an unsupported result must carry a non-empty reason',
        );
      },
    },
    {
      id: 'C3',
      design: 'C3',
      title: 'minChars boundary: length==minChars is served, length==minChars-1 is not',
      appliesTo: isIndexed,
      async run(harness) {
        const cap = capabilityOf(harness);
        const min = SEARCH_MIN_CHARS[cap];
        await harness.seed('host0', [SEED_MIDDLE]);
        const short = await harness.search('host0', { text: shortQueryFor(cap) });
        assert.equal(
          short && short.status,
          'need_more_chars',
          `C3: a ${min - 1}-char query (< minChars ${min}) must be need_more_chars`,
        );
        assert.equal(
          short.minChars,
          min,
          `C3: need_more_chars must report minChars ${min} for ${cap}`,
        );
        const at = await harness.search('host0', { text: minQueryFor(cap) });
        assert.notEqual(
          at && at.status,
          'need_more_chars',
          `C3: a ${min}-char query (== minChars ${min}) must be served, not rejected`,
        );
      },
    },
    {
      id: 'C5',
      design: 'C5',
      title: 'a middle substring must hit (prefix-only impls go red here)',
      appliesTo: isIndexed,
      async run(harness) {
        await harness.seed('host0', [SEED_MIDDLE]);
        // '攻克登' is characters 3–5 of the seeded text — NOT a prefix.
        const result = await harness.search('host0', { text: '攻克登' });
        assert.equal(result && result.status, 'ok', 'C5: expected status ok');
        assert.ok(Array.isArray(result.items), 'C5: items must be an array');
        assert.equal(
          result.items.length,
          1,
          'C5: the middle substring 攻克登 must hit exactly 1 row (a prefix match returns 0)',
        );
        assert.equal(
          result.items[0].partId,
          SEED_MIDDLE.id,
          'C5: the hit must be the seeded part',
        );
      },
    },
    {
      id: 'C6',
      design: 'C6',
      title: 'a string that does not exist returns an empty ok (the only allowed empty)',
      appliesTo: isIndexed,
      async run(harness) {
        await harness.seed('host0', [SEED_MIDDLE]);
        const result = await harness.search('host0', { text: 'ZZZ不存在zzz' });
        assert.equal(result && result.status, 'ok', 'C6: an absent string is an ok result');
        assert.ok(Array.isArray(result.items), 'C6: items must be an array');
        assert.equal(result.items.length, 0, 'C6: an absent string must return 0 rows');
      },
    },
    {
      id: 'C7',
      design: 'C7',
      title: 'hosts never leak across the boundary (leaky impls go red here)',
      appliesTo: isIndexed,
      async run(harness) {
        const shared = { messageId: 'msg_shared', text: '两个宿主都写入的同一段文本' };
        await harness.seed('hostA', [{ id: 'prt_A', ...shared }]);
        await harness.seed('hostB', [{ id: 'prt_B', ...shared }]);
        const result = await harness.search('hostA', { text: '两个宿主都写入的同一段文本' });
        assert.equal(result && result.status, 'ok', 'C7: expected status ok');
        assert.ok(Array.isArray(result.items), 'C7: items must be an array');
        assert.ok(result.items.length >= 1, 'C7: hostA must find its own row');
        for (const hit of result.items) {
          assert.equal(
            hit.host,
            'hostA',
            'C7: a hostA query must never return a hostB row (host leakage)',
          );
          assert.notEqual(hit.partId, 'prt_B', 'C7: hostB\'s part must not appear in hostA results');
        }
      },
    },
    {
      id: 'C8',
      design: 'C4',
      title: 'a query shorter than minChars is need_more_chars, never an empty success',
      appliesTo: isIndexed,
      async run(harness) {
        const cap = capabilityOf(harness);
        const min = SEARCH_MIN_CHARS[cap];
        await harness.seed('host0', [SEED_MIDDLE]);
        const result = await harness.search('host0', { text: shortQueryFor(cap) });
        // The teeth: a short query must SAY it is too short. Returning
        // {status:'ok', items:[]} (as EmptyOnShort does) hides the fact that the
        // user simply typed too little — C8 goes red.
        assert.notEqual(
          result && result.status,
          'ok',
          'C8: a short query must not return {status:"ok"} with an empty array',
        );
        assert.equal(
          result && result.status,
          'need_more_chars',
          'C8: a short query must return {status:"need_more_chars"}',
        );
        assert.equal(result.minChars, min, `C8: need_more_chars must report minChars ${min}`);
      },
    },
    {
      id: 'C11',
      design: 'C11',
      title: 'a session-scoped query stays inside its session',
      appliesTo: isIndexed,
      async run(harness) {
        const text = '会话内的登录流程';
        await harness.seed('host0', [
          { id: 'prt_s1', messageId: 'msg_s1', sessionId: 'ses_1', text },
          { id: 'prt_s2', messageId: 'msg_s2', sessionId: 'ses_2', text },
        ]);
        const result = await harness.search('host0', { text, sessionId: 'ses_1' });
        assert.equal(result && result.status, 'ok', 'C11: expected status ok');
        assert.ok(Array.isArray(result.items), 'C11: items must be an array');
        assert.ok(result.items.length >= 1, 'C11: the session query must find its row');
        for (const hit of result.items) {
          assert.equal(hit.sessionId, 'ses_1', 'C11: a ses_1 query must not return a ses_2 row');
        }
      },
    },
    {
      id: 'C13',
      design: 'C13',
      title: 'every hit carries host / sessionId / messageId / partId',
      appliesTo: isIndexed,
      async run(harness) {
        await harness.seed('host0', [SEED_MIDDLE]);
        const result = await harness.search('host0', { text: '攻克登' });
        assert.equal(result && result.status, 'ok', 'C13: expected status ok');
        assert.ok(result.items.length >= 1, 'C13: expected at least one hit');
        for (const hit of result.items) {
          assert.equal(typeof hit.host, 'string', 'C13: hit.host must be a string');
          assert.equal(typeof hit.sessionId, 'string', 'C13: hit.sessionId must be a string');
          assert.equal(typeof hit.messageId, 'string', 'C13: hit.messageId must be a string');
          assert.equal(typeof hit.partId, 'string', 'C13: hit.partId must be a string');
          assert.equal(hit.host, 'host0', 'C13: hit.host must be the queried host');
        }
      },
    },
    {
      id: 'C14',
      design: 'C14',
      title: 'an exhausted page is shortfall:true + reason, never a bare empty ok',
      appliesTo: isIndexed,
      async run(harness) {
        if (typeof harness.shortfallProbe !== 'function') {
          // No orphan-injection hook on this harness ⇒ cannot construct the
          // "window eaten by orphans" page this check needs. Skipped by the
          // runner (see `todo`), never faked.
          throw new SkipCheck(
            'C14 needs an orphan-injection hook (shortfallProbe); not provided by this harness',
          );
        }
        const result = await harness.shortfallProbe('host0');
        assert.equal(result && result.status, 'ok', 'C14: an exhausted page is still status ok');
        assert.ok(Array.isArray(result.items), 'C14: items must be an array');
        assert.equal(result.items.length, 0, 'C14: the probe page must be empty');
        assert.equal(
          result.shortfall,
          true,
          'C14: an empty page must carry shortfall:true, never a bare {status:"ok", items:[]}',
        );
        assert.ok(
          typeof result.reason === 'string' && result.reason.length > 0,
          'C14: a shortfall page must carry a non-empty reason',
        );
      },
    },
    {
      id: 'C4',
      design: 'C4',
      title: '(folded into C8) a short cross-session query is need_more_chars',
      appliesTo: isIndexed,
      todo: 'C4 is the same assertion as C8 in this brief; see C8.',
    },
    {
      id: 'C9',
      design: 'C9',
      title: 'partial ⇒ indexedRows/totalRows agree; percent ∈ [0,100]',
      todo: 'needs `indexedRows`/`totalRows`/`partial` fields on SearchResult and a real index; not in this slice (§13.2 C9).',
    },
    {
      id: 'C10',
      design: 'C10',
      title: 'replace semantics: reindexing a part drops the old phrase, adds the new',
      todo: 'needs the write-path indexer (§8) to reindex on update; not in this slice (§13.2 C10).',
    },
    {
      id: 'C12',
      design: 'C12',
      title: 'deleteHost(A) leaves B untouched and removes A\'s search rows',
      todo: 'needs a real FTS index tied to session_fts / search_docs (§10, §14.2); not in this slice (§13.2 C12).',
    },
    {
      id: 'C15',
      design: 'C15',
      title: 'slot exhaustion (MAX_SLOTS) never blocks business writes',
      todo: 'needs host_slot allocation and MAX_SLOTS injection (§7.2); not in this slice (§13.2 C15).',
    },
    {
      id: 'C16',
      design: 'C16',
      title: 'a host with an incomplete history reports historyComplete:false',
      todo: 'the frozen SearchResult has no `historyComplete` field yet and hosts.data_epoch / meta.data_epoch are not implemented (§6.2, §13.2 C16); left as a real TODO rather than faked.',
    },
    {
      id: 'C17',
      design: 'C17',
      title: 'reconcileDiff is a pure set-difference (frontier impls go red)',
      todo: 'belongs to infrastructure/search-reconcile (D10 set-difference); the pure function is not part of this slice (§13.2 C17).',
    },
    {
      id: 'C18',
      design: 'C18',
      title: 'D3 is not thresholded and is skipped while a session is building',
      todo: 'needs the reconciler and building-state tracking (§10.2 D3/D10); not in this slice (§13.2 C18).',
    },
  ];
}

/** Internal sentinel so the runner can turn a check into a skip-with-reason. */
export class SkipCheck extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SkipCheck';
  }
}

/**
 * Register the C1–C18 search contract against `createHarness`.
 *
 * `createHarness()` returns (or resolves to) a harness as documented above.
 * Capability decides which checks run; a `none` implementation runs only C1/C2.
 */
export function runSearchContract(label, createHarness) {
  for (const check of searchChecks()) {
    test(`${label}: ${check.id} ${check.title}`, async (t) => {
      if (check.todo) {
        t.skip(`TODO (${check.id}): ${check.todo}`);
        return;
      }
      const harness = await createHarness();
      const cap = capabilityOf(harness);
      if (!check.appliesTo(cap)) {
        t.skip(`${check.id}: not applicable to capability "${cap}"`);
        try {
          if (typeof harness.close === 'function') await harness.close();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        await check.run(harness);
      } catch (error) {
        if (error instanceof SkipCheck) {
          t.skip(error.message);
        } else {
          throw error;
        }
      } finally {
        try {
          if (typeof harness.close === 'function') await harness.close();
        } catch {
          /* ignore */
        }
      }
    });
  }
}
