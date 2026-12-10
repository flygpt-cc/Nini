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
 * Search contract (design §13.2, C1–C18) — the executable acceptance table.
 *
 * Every assertion is derived from the implementation's **self-reported**
 * capability, never from "this one is SQLite so it must run everything":
 *
 *   - `none`            → C1 + C2 (refuse, with a reason; never fake success);
 *   - `linear`          → the shared query shapes (C1/C3/C4/C6/C7/C8/C11/C13);
 *   - `fts5`            → all of the above **plus** the index-only ones:
 *                         C5 (middle substring), C9 (partial), C10 (replace),
 *                         C12 (deleteHost), C14 (shortfall), C15 (slots),
 *                         C16 (historyComplete).
 *
 * C17/C18 belong to `infrastructure/sqlite/search-reconcile` (D10 set-difference
 * / D3 not-thresholded) and are **already executed** by
 * `scripts/search-reconcile.test.mjs`. They are listed here with a `coveredBy`
 * reference that `verifyCoveredChecks()` resolves against the real file — a
 * reference to a test that no longer exists fails, so "covered elsewhere" cannot
 * rot into "covered nowhere".
 *
 * Harness shape (all methods may be sync or async unless noted):
 *
 *   {
 *     capability: 'fts5' | 'linear' | 'none',   // self-reported
 *     seed(host, parts),                        // parts: [{id, messageId, text, sessionId?}]
 *     search(host, query),                      // -> SearchResult; ABSENT when none
 *     minChars?(scope),                         // -> number (C3)
 *     seedUnindexed?(host, parts),              // write, but let no index run (C9)
 *     drain?(),                                 // finish what seedUnindexed wrote (C9)
 *     rewrite?(host, part),                     // re-write one part id (C10; default seed)
 *     deleteHost?(host),                        // C12
 *     searchDocCount?(host),                    // C12: rows in the FTS ledger
 *     partCount?(host),                         // C15: business rows really landed
 *     slotOf?(host),                            // C15: hosts.slot (-1 = SLOT_NONE)
 *     slotExhaustedTotal?(),                    // C15: search_host_slot_exhausted_total
 *     shortfallProbe?(host),                    // C14
 *     staleHistory?(host),                      // C16: hosts.data_epoch < meta.data_epoch
 *     catchUpHistory?(host),                    // C16: bring the host level
 *     queryStats?(),                            // §15 counters (optional)
 *     close?(),
 *   }
 *
 * A check whose hook the harness does not provide is **skipped with the hook
 * name**, never silently passed: a missing hook means "this end cannot construct
 * the situation", which is information, not success.
 * =========================================================================== */

/** Design §13.2 C3: the minimum query size each capability promises. */
export const SEARCH_MIN_CHARS = Object.freeze({ fts5: 3, linear: 1 });

/** The canonical C5 corpus: `攻克登` is characters 3–5, i.e. not a prefix. */
const SEED_MIDDLE = {
  id: 'prt_seed_mid',
  messageId: 'msg_seed',
  sessionId: 'ses_seed',
  text: '继续攻克登录流程的全部细节',
};

const capabilityOf = (harness) => harness.capability ?? 'none';
const isIndexed = (capability) => capability === 'fts5' || capability === 'linear';

/** `minChars` from the implementation, falling back to the design constant. */
async function minCharsFor(harness, scope) {
  const capability = capabilityOf(harness);
  if (typeof harness.minChars === 'function') {
    const reported = await harness.minChars(scope);
    assert.ok(
      Number.isFinite(reported) && reported > 0,
      `C3: minChars('${scope}') must be a positive number, got ${JSON.stringify(reported)}`,
    );
    return reported;
  }
  return SEARCH_MIN_CHARS[capability];
}

/** A non-empty query one character short of `minChars` (never empty if avoidable). */
function shortQueryFor(min) {
  return '攻'.repeat(Math.max(0, min - 1));
}

/**
 * A query of exactly `minChars` characters that **hits** the seeded corpus, so
 * "served" really means "searched", not "accepted and returned nothing".
 */
function minQueryFor(min) {
  return SEED_MIDDLE.text.slice(0, Math.max(1, min));
}

/** Fail a check that needs a hook the harness does not offer — honestly. */
function requireHook(harness, name, checkId) {
  if (typeof harness[name] !== 'function') {
    throw new SkipCheck(
      `${checkId}: this harness cannot construct the situation (missing hook \`${name}\`); not faked`,
    );
  }
  return harness[name].bind(harness);
}

/**
 * The C1–C18 table. Each entry: `{ id, design, title, appliesTo(capability), run,
 * coveredBy?, reference? }`. `run(harness)` asserts and throws on violation.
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
      title: 'a none end answers unsupported + reason for every shape, never throws',
      appliesTo: (cap) => cap === 'none',
      async run(harness) {
        // Declaring `none` and offering no `search` at all is conformant (the
        // port says the capability is optional). What is *not* allowed is a
        // `search` that pretends: an empty `ok` reads as "no matches".
        if (typeof harness.search !== 'function') return;
        const shapes = [
          { text: '登录' },
          { text: '攻' },
          { text: 'ZZZ不存在zzz' },
          { text: '登录', sessionId: 'ses_1' },
          { text: '登录', cursor: 'v1.0.0' },
          { text: '登录', limit: 5 },
        ];
        for (const query of shapes) {
          let result;
          try {
            result = await harness.search('host0', query);
          } catch (error) {
            assert.fail(
              `C2: a none search must not throw (${JSON.stringify(query)}), but threw: ${error && error.message}`,
            );
          }
          assert.equal(
            result && result.status,
            'unsupported',
            `C2: a none search must answer {status:'unsupported'} for ${JSON.stringify(query)}`,
          );
          assert.ok(
            typeof result.reason === 'string' && result.reason.length > 0,
            `C2: unsupported must carry a non-empty distinguishable reason (${JSON.stringify(query)})`,
          );
          assert.equal(
            result.items,
            undefined,
            'C2: an unsupported answer must not also carry an items array (that is the fake-empty shape)',
          );
        }
      },
    },
    {
      id: 'C3',
      design: 'C3',
      title: "minChars('all') is 3 (fts5) / 1 (linear) and the boundary is served",
      appliesTo: isIndexed,
      async run(harness) {
        const cap = capabilityOf(harness);
        const expected = SEARCH_MIN_CHARS[cap];
        const min = await minCharsFor(harness, 'all');
        assert.equal(
          min,
          expected,
          `C3: minChars('all') for ${cap} must be ${expected}, reported ${min}`,
        );
        await harness.seed('host0', [SEED_MIDDLE]);
        const at = await harness.search('host0', { text: minQueryFor(min) });
        assert.equal(at && at.status, 'ok', `C3: a ${min}-character hit must be served`);
        assert.ok(
          Array.isArray(at.items) && at.items.length >= 1,
          `C3: the ${min}-character boundary query must find the seeded row, not just be accepted`,
        );
        assert.notEqual(at.status, 'need_more_chars');
      },
    },
    {
      id: 'C4',
      design: 'C4',
      title: 'a cross-session query shorter than minChars is need_more_chars, not []',
      appliesTo: isIndexed,
      async run(harness) {
        const min = await minCharsFor(harness, 'all');
        await harness.seed('host0', [SEED_MIDDLE]);
        const result = await harness.search('host0', { text: shortQueryFor(min) });
        // The teeth: a short query must SAY it is too short. `{status:'ok',
        // items:[]}` hides "you typed too little" behind "no such text".
        assert.equal(
          result && result.status,
          'need_more_chars',
          `C4: a ${Math.max(0, min - 1)}-character query (< minChars ${min}) must be need_more_chars`,
        );
        assert.equal(result.minChars, min, `C4: need_more_chars must report minChars ${min}`);
        assert.equal(
          result.items,
          undefined,
          'C4: a too-short query must not carry an items array (that is the empty-success lie)',
        );
      },
    },
    {
      id: 'C5',
      design: 'C5',
      title: 'a middle substring hits exactly once (prefix-only impls go red)',
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        await harness.seed('host0', [SEED_MIDDLE]);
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
      title: 'a string that does not exist is the only allowed empty ok',
      appliesTo: isIndexed,
      async run(harness) {
        await harness.seed('host0', [SEED_MIDDLE]);
        const result = await harness.search('host0', { text: 'ZZZ不存在zzz' });
        assert.equal(result && result.status, 'ok', 'C6: an absent string is an ok result');
        assert.ok(Array.isArray(result.items), 'C6: items must be an array');
        assert.equal(result.items.length, 0, 'C6: an absent string must return 0 rows');
        assert.equal(
          result.shortfall,
          undefined,
          'C6: "no such text" is not a shortfall (a shortfall means the page was eaten)',
        );
      },
    },
    {
      id: 'C7',
      design: 'C7',
      title: 'hosts never leak across the boundary (leaky impls go red)',
      appliesTo: isIndexed,
      async run(harness) {
        const shared = { messageId: 'msg_shared', text: '两个宿主都写入的同一段文本' };
        await harness.seed('hostA', [{ id: 'prt_A', ...shared }]);
        await harness.seed('hostB', [{ id: 'prt_B', ...shared }]);
        const result = await harness.search('hostA', { text: '两个宿主都写入的同一段文本' });
        assert.equal(result && result.status, 'ok', 'C7: expected status ok');
        assert.ok(Array.isArray(result.items), 'C7: items must be an array');
        assert.equal(result.items.length, 1, 'C7: hostA must find exactly its own row');
        for (const hit of result.items) {
          assert.equal(hit.host, 'hostA', 'C7: a hostA query must never return a hostB row');
          assert.notEqual(hit.partId, 'prt_B', "C7: hostB's part must not appear in hostA results");
        }
      },
    },
    {
      id: 'C8',
      design: 'C8',
      title: 'paging: page union == full set, no repeats, same order twice',
      appliesTo: isIndexed,
      async run(harness) {
        const parts = [];
        for (let i = 0; i < 5; i += 1) {
          parts.push({
            id: `prt_page_${i}`,
            messageId: `msg_page_${i}`,
            sessionId: 'ses_page',
            text: `分页语料 第${i}条 全部命中`,
          });
        }
        await harness.seed('host0', parts);

        // Two independent passes over the same snapshot must agree (the cursor
        // must not encode anything time-dependent).
        const pass = [];
        for (let round = 0; round < 2; round += 1) {
          const seen = [];
          let cursor;
          for (let page = 0; page < 20; page += 1) {
            const result = await harness.search('host0', {
              text: '分页语料',
              limit: 2,
              ...(cursor === undefined ? {} : { cursor }),
            });
            assert.equal(result && result.status, 'ok', 'C8: every page is an ok result');
            assert.ok(Array.isArray(result.items), 'C8: every page carries items');
            for (const hit of result.items) seen.push(hit.partId);
            if (result.cursor === undefined) break;
            assert.notEqual(
              result.cursor,
              cursor,
              'C8: the cursor must advance, or paging never terminates',
            );
            cursor = result.cursor;
          }
          assert.deepEqual(
            seen.filter((id, at) => seen.indexOf(id) === at),
            seen,
            'C8: a page union must contain no repeated row',
          );
          pass.push(seen);
        }
        const expected = parts.map((part) => part.id).sort();
        assert.deepEqual([...pass[0]].sort(), expected, 'C8: the page union must be the full set');
        assert.deepEqual(pass[1], pass[0], 'C8: the same snapshot must page in the same order');
      },
    },
    {
      id: 'C9',
      design: 'C9',
      title: 'partial=false ⇒ indexedRows == totalRows; partial=true ⇒ percent ∈ [0,100]',
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        const seedUnindexed = requireHook(harness, 'seedUnindexed', 'C9');
        const drain = requireHook(harness, 'drain', 'C9');
        const parts = [0, 1, 2].map((i) => ({
          id: `prt_partial_${i}`,
          messageId: `msg_partial_${i}`,
          sessionId: 'ses_partial',
          text: `分页与进度 第${i}条`,
        }));
        await seedUnindexed('host0', parts);
        const building = await harness.search('host0', { text: '分页与进度', limit: 10 });
        assert.equal(building && building.status, 'ok', 'C9: first-build search is still ok');
        assert.equal(building.partial, true, 'C9: an unbuilt index must say partial:true');
        assert.ok(
          Number.isFinite(building.indexedRows) && Number.isFinite(building.totalRows),
          'C9: partial pages must report both row counts',
        );
        assert.ok(
          building.indexedRows < building.totalRows,
          `C9: partial means fewer indexed rows (${building.indexedRows} < ${building.totalRows})`,
        );
        assert.ok(
          Number.isFinite(building.percent) && building.percent >= 0 && building.percent <= 100,
          `C9: percent must be inside [0,100], got ${building.percent}`,
        );

        await drain();
        const ready = await harness.search('host0', { text: '分页与进度', limit: 10 });
        assert.equal(ready.status, 'ok', 'C9: the drained search is ok');
        assert.equal(ready.partial, false, 'C9: a fully indexed host is not partial');
        assert.equal(
          ready.indexedRows,
          ready.totalRows,
          'C9: partial=false ⇒ indexedRows == totalRows',
        );
        assert.ok(
          Number.isFinite(ready.percent) && ready.percent >= 0 && ready.percent <= 100,
          `C9: percent must stay inside [0,100], got ${ready.percent}`,
        );
      },
    },
    {
      id: 'C10',
      design: 'C10',
      title: 'replace semantics: reseeding a part drops the old phrase, adds the new',
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        const rewrite = typeof harness.rewrite === 'function' ? harness.rewrite : harness.seed;
        const part = {
          id: 'prt_replace',
          messageId: 'msg_replace',
          sessionId: 'ses_replace',
          text: '旧的短语 已经过期',
        };
        await harness.seed('host0', [part]);
        const before = await harness.search('host0', { text: '旧的短语' });
        assert.equal(before.status, 'ok', 'C10: the original phrase must be findable');
        assert.equal(before.items.length, 1, 'C10: the original phrase must hit once');

        await rewrite('host0', [
          { ...part, messageId: part.messageId, text: '新的短语 才是正文' },
        ]);
        const oldPhrase = await harness.search('host0', { text: '旧的短语' });
        const newPhrase = await harness.search('host0', { text: '新的短语' });
        assert.equal(oldPhrase.status, 'ok', 'C10: the old phrase query is ok');
        assert.equal(
          oldPhrase.items.length,
          0,
          'C10: after the rewrite the old phrase must hit 0 (the index did not update)',
        );
        assert.equal(newPhrase.status, 'ok', 'C10: the new phrase query is ok');
        assert.equal(newPhrase.items.length, 1, 'C10: the new phrase must hit exactly once');
        assert.equal(newPhrase.items[0].partId, part.id, 'C10: same rowid, new text (M7)');
      },
    },
    {
      id: 'C11',
      design: 'C11',
      title: 'a one-character session query is ok and stays inside its session',
      appliesTo: isIndexed,
      async run(harness) {
        const sessionMin = await minCharsFor(harness, 'session');
        assert.equal(
          sessionMin,
          1,
          `C11: minChars('session') must be 1 (a one-session LIKE can serve a character), got ${sessionMin}`,
        );
        await harness.seed('host0', [
          { id: 'prt_s1', messageId: 'msg_s1', sessionId: 'ses_1', text: '会话内的登录流程' },
          { id: 'prt_s2', messageId: 'msg_s2', sessionId: 'ses_2', text: '会话内的登录流程' },
        ]);
        const result = await harness.search('host0', { text: '会', sessionId: 'ses_1' });
        assert.equal(result && result.status, 'ok', 'C11: a 1-character session query is ok');
        assert.ok(Array.isArray(result.items), 'C11: items must be an array');
        assert.equal(result.items.length, 1, 'C11: only ses_1 is in scope');
        for (const hit of result.items) {
          assert.equal(hit.sessionId, 'ses_1', 'C11: a ses_1 query must not return a ses_2 row');
        }
      },
    },
    {
      id: 'C12',
      design: 'C12',
      title: "deleteHost(A) leaves B's hits untouched and removes A's ledger rows",
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        const deleteHost = requireHook(harness, 'deleteHost', 'C12');
        const searchDocCount = requireHook(harness, 'searchDocCount', 'C12');
        const text = '删除宿主后的可见性';
        await harness.seed('hostA', [
          { id: 'prt_del_a', messageId: 'msg_del_a', sessionId: 'ses_a', text },
        ]);
        await harness.seed('hostB', [
          { id: 'prt_del_b', messageId: 'msg_del_b', sessionId: 'ses_b', text },
        ]);
        const bBefore = await harness.search('hostB', { text });
        assert.equal(bBefore.status, 'ok', 'C12: hostB must be searchable before the delete');
        const bHits = bBefore.items.length;
        assert.equal(bHits, 1, 'C12: hostB seeds one hit');

        await deleteHost('hostA');

        const aAfter = await harness.search('hostA', { text });
        const aHits = aAfter.status === 'unsupported' ? 0 : (aAfter.items ?? []).length;
        assert.equal(aHits, 0, "C12: A's hits are gone");
        if (aAfter.status === 'ok') {
          assert.equal(
            aAfter.shortfall,
            undefined,
            "C12: an empty after-delete page must not be dressed up as a shortfall (the string existed)",
          );
        }
        assert.equal(await searchDocCount('hostA'), 0, "C12: A's ledger rows are gone");

        const bAfter = await harness.search('hostB', { text });
        assert.equal(bAfter.status, 'ok', 'C12: hostB still answers');
        assert.equal(bAfter.items.length, bHits, "C12: B's hit count is unchanged");
      },
    },
    {
      id: 'C13',
      design: 'C13',
      title: 'every hit carries host / sessionId / messageId / partId / score',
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
          assert.ok(
            typeof hit.score === 'number' && Number.isFinite(hit.score),
            'C13: hit.score must be a finite number',
          );
          if (hit.snippet !== undefined) {
            assert.equal(typeof hit.snippet, 'string', 'C13: a snippet is a string when present');
            assert.ok(hit.snippet.length <= 160, 'C13: a snippet must not exceed its 160-char cap');
          }
        }
      },
    },
    {
      id: 'C14',
      design: 'C14',
      title: 'an exhausted page is shortfall:true + reason, never a bare empty ok',
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        const shortfallProbe = requireHook(harness, 'shortfallProbe', 'C14');
        const before =
          typeof harness.queryStats === 'function' ? (await harness.queryStats()).page_shortfall_total : undefined;
        const result = await shortfallProbe('host0');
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
        if (before !== undefined) {
          const after = (await harness.queryStats()).page_shortfall_total;
          assert.equal(after, before + 1, 'C14: search_page_shortfall_total must move by one');
        }
      },
    },
    {
      id: 'C15',
      design: 'C15',
      title: 'slot exhaustion lands the write, refuses the search, and is counted',
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        const slotOf = requireHook(harness, 'slotOf', 'C15');
        const slotExhaustedTotal = requireHook(harness, 'slotExhaustedTotal', 'C15');
        const partCount = requireHook(harness, 'partCount', 'C15');
        const text = '槽位耗尽仍然要落库';
        const hosts = ['host0', 'host1', 'host2'];
        for (const [at, host] of hosts.entries()) {
          // Must not throw: losing a business write is worse than not indexing it.
          await harness.seed(host, [
            { id: `prt_slot_${at}`, messageId: `msg_slot_${at}`, sessionId: 'ses_slot', text },
          ]);
          assert.equal(await partCount(host), 1, `C15: ${host}'s part must be readable`);
        }
        assert.equal(await slotOf('host0'), 0, 'C15: first host gets slot 0');
        assert.equal(await slotOf('host1'), 1, 'C15: second host gets slot 1');
        assert.equal(await slotOf('host2'), -1, 'C15: the third host degrades to SLOT_NONE (-1)');
        const third = await harness.search('host2', { text });
        assert.equal(
          third && third.status,
          'unsupported',
          'C15: a SLOT_NONE host must answer unsupported, never an empty ok',
        );
        assert.ok(
          typeof third.reason === 'string' && third.reason.length > 0,
          'C15: the refusal must say why',
        );
        assert.equal(
          await slotExhaustedTotal(),
          1,
          'C15: search_host_slot_exhausted_total must be 1 (one host downgraded, not one per write)',
        );
      },
    },
    {
      id: 'C16',
      design: 'C16',
      title: 'a host behind on data_epoch reports historyComplete:false on every ok page',
      appliesTo: (cap) => cap === 'fts5',
      async run(harness) {
        const staleHistory = requireHook(harness, 'staleHistory', 'C16');
        const catchUpHistory = requireHook(harness, 'catchUpHistory', 'C16');
        await harness.seed('host0', [SEED_MIDDLE]);
        const complete = await harness.search('host0', { text: '攻克登' });
        assert.equal(complete.status, 'ok', 'C16: baseline search is ok');
        assert.equal(complete.historyComplete, true, 'C16: a caught-up host is complete');

        await staleHistory('host0');
        const stale = await harness.search('host0', { text: '攻克登' });
        assert.equal(stale.status, 'ok', 'C16: a stale host still searches');
        assert.equal(
          stale.historyComplete,
          false,
          'C16: hosts.data_epoch < meta.data_epoch ⇒ every ok page must say historyComplete:false',
        );
        assert.equal(
          stale.partial,
          false,
          'C16: historyComplete is not `partial` — the index is complete, the history is not',
        );

        await catchUpHistory('host0');
        const level = await harness.search('host0', { text: '攻克登' });
        assert.equal(level.status, 'ok', 'C16: after the resync the search still works');
        assert.equal(level.historyComplete, true, 'C16: a caught-up host reports true again');
      },
    },
    {
      id: 'C17',
      design: 'C17',
      title: 'D10 is a real set difference (frontier impls go red)',
      // Executed by `scripts/search-reconcile.test.mjs`; the reference is
      // verified by `verifyCoveredChecks()` so it cannot rot into a dangling claim.
      coveredBy: 'scripts/search-reconcile.test.mjs',
      reference: "test('C17: the six deterministic fixtures satisfy the verbatim assertions'",
    },
    {
      id: 'C18',
      design: 'C18',
      title: 'D3 is not thresholded and is skipped while a session is building',
      coveredBy: 'scripts/search-reconcile.test.mjs',
      reference: "test('C18: one extra row triggers D3; a building session skips it without deleting'",
    },
  ];
}

/**
 * C17/C18 are executed in `search-reconcile.test.mjs` (design §13.2 says so).
 * This turns "covered elsewhere" into a checked claim: the named test must still
 * exist in the named file, and the file must be the one this package runs.
 */
export function verifyCoveredChecks() {
  const covered = searchChecks().filter((check) => check.coveredBy);
  assert.ok(covered.length > 0, 'there must be C-checks covered by the reconcile suite');
  for (const check of covered) {
    const source = readFileSync(new URL(`../${check.coveredBy}`, import.meta.url), 'utf8');
    assert.ok(
      source.includes(check.reference),
      `${check.id}: ${check.coveredBy} no longer contains ${check.reference}`,
    );
  }
  return covered.map((check) => `${check.id}→${check.coveredBy}`);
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
 * `createHarness(check)` may return (or resolve to) a harness as documented
 * above; receiving the check lets an implementation open itself in the mode that
 * check needs (e.g. a slot space of 2 for C15) without a second runner.
 * Capability decides which checks run; nothing is decided by which adapter it is.
 */
export function runSearchContract(label, createHarness) {
  for (const check of searchChecks()) {
    test(`${label}: ${check.id} ${check.title}`, async (t) => {
      if (check.coveredBy) {
        t.skip(`${check.id}: covered by ${check.coveredBy} (${check.reference.slice(0, 48)}…)`);
        return;
      }
      const harness = await createHarness(check);
      const capability = capabilityOf(harness);
      if (!check.appliesTo(capability)) {
        t.skip(`${check.id}: not applicable to capability "${capability}"`);
        await closeHarness(harness);
        return;
      }
      try {
        await check.run(harness);
      } catch (error) {
        if (error instanceof SkipCheck) t.skip(error.message);
        else throw error;
      } finally {
        await closeHarness(harness);
      }
    });
  }
}

async function closeHarness(harness) {
  try {
    if (typeof harness.close === 'function') await harness.close();
  } catch {
    /* a harness that cannot close must not mask the assertion result */
  }
}

/**
 * The capability matrix — which check runs on which end — as data, so a report
 * can print it instead of describing it by hand.
 */
export function searchCapabilityMatrix() {
  const capabilities = ['fts5', 'linear', 'none'];
  const rows = [];
  for (const check of searchChecks()) {
    rows.push({
      id: check.id,
      design: check.design,
      runsOn:
        typeof check.appliesTo === 'function'
          ? capabilities.filter((capability) => check.appliesTo(capability))
          : [],
      coveredBy: check.coveredBy,
    });
  }
  return rows;
}
