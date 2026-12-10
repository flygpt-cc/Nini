#!/usr/bin/env node
/**
 * T627 — input tolerance on the sync write path: a bad document is **parked**,
 * never allowed to block the stream.
 *
 *   node packages/nini-client-data/scripts/sync-tolerance.test.mjs
 *
 * The defect this pins (HEAD `d7eb730`): `SqliteStorage#commitEvents` stamps and
 * writes the whole batch inside one transaction. A single invalid `*_at`
 * (`InvalidTimestampError`) — or a BigInt / circular document that makes
 * `JSON.stringify` throw while binding parameters — aborts the transaction, so
 * `commitEvents` rejects, `write-behind` keeps the queue, and the cursor never
 * advances. On a reconnecting socket the same poison frame is replayed on every
 * reconnect and fails again: a permanent wedge.
 *
 * The rule the fix encodes, in one line: **skipping a row is not skipping a
 * watermark**. A bad mutation is parked (counted + sampled, in memory only),
 * the rest of the batch commits, and `applied_seq` still reaches `upToSeq`.
 *
 * Six checks, one per acceptance line:
 *   1. poison in the middle of a batch does not block the other rows or the cursor;
 *   2. re-delivery is idempotent: still 4 rows, one more drop, no throw;
 *   3. an unserializable document (BigInt / cycle) is parked with the right reason;
 *   4. parking adds **zero** statements: a bad batch sends exactly the SQL of its
 *      good subset (the write path may not grow);
 *   5. negative proof: with `strictWrite` on, case 1 goes red the old way
 *      (`commitEvents` rejects, the cursor does not move);
 *   6. the search side stays clean: a parked part is never indexed and leaves no
 *      `search_dirty` residue (the write never marked it dirty).
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

// T629: bound every test run — a leaked driver/timer would otherwise keep the
// event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const { EventApplier, HOST0, NodeSqlExecutor, SqliteStorage, SyncEngine, WriteBehind } =
  await loadSqlitePackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const NOW = '2026-12-10T00:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_tol', user_id: 'usr_tol', account_key: 'tol00001' };
const SESSION = 'ses_tol';

const openStorage = async (extra = {}) => {
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: ':memory:' }),
    now,
    ...extra,
  });
  await storage.open(scope);
  return storage;
};

/* A plain, legal message mutation. `created_at` is what a poison overrides. */
const messageDoc = (id, created_at = NOW) => ({
  id,
  account_id: 'acc_1',
  rev: 1,
  server_seq: 1,
  deleted: 0,
  updated_at: NOW,
  session_id: SESSION,
  role: 'user',
  created_at,
});
const putMessage = (id, created_at) => ({
  store: 'messages',
  key: id,
  op: 'put',
  doc: messageDoc(id, created_at),
});

/* -------------------------------------------------- 1. poison does not block */

test('poison: a bad row is parked, the other four commit, the cursor still advances', async () => {
  const storage = await openStorage();
  try {
    const view = storage.for(HOST0);
    const writeBehind = new WriteBehind({ storage: view });
    const engine = new SyncEngine({
      accountId: 'acc_1',
      store: view,
      sink: writeBehind,
      createApplier: (init) => new EventApplier({ host: HOST0, accountId: 'acc_1', now, ...init }),
      now: () => 0,
      nowIso: () => NOW,
    });
    await engine.start();

    const createdAt = new Map([
      ['msg_1', NOW],
      ['msg_2', NOW],
      ['msg_3', 'not-a-date'], // the poison: the 3rd of five
      ['msg_4', NOW],
      ['msg_5', NOW],
    ]);
    for (let seq = 1; seq <= 5; seq += 1) {
      const id = `msg_${seq}`;
      const outcome = await engine.feed({
        v: 1,
        seq,
        ts: NOW,
        type: 'message.created',
        session: SESSION,
        data: { message: { id, session: SESSION, role: 'user', created_at: createdAt.get(id) } },
      });
      assert.equal(outcome, 'applied', `seq ${seq} is applied at the frame layer`);
    }

    const flushed = await writeBehind.flushNow();
    assert.equal(
      flushed.kind,
      'flushed',
      'the flush succeeds — the poison does not fail the batch',
    );

    const rows = await view.scan('messages');
    assert.deepEqual(rows.map((row) => row.id).sort(), ['msg_1', 'msg_2', 'msg_4', 'msg_5']);
    assert.equal(rows.length, 4, 'the four good rows landed');
    assert.equal(
      await view.get('messages', 'msg_3'),
      undefined,
      'the poison is absent, not half-written',
    );

    const cursor = await view.getCursor();
    assert.equal(
      cursor.applied_seq,
      5,
      'applied_seq reached upToSeq — skipping a row is not skipping a watermark',
    );
    assert.equal(cursor.persisted_seq, 5);

    // Counters are visible at every layer the report reads.
    const quarantine = storage.writeQuarantine();
    assert.equal(quarantine.dropped_by_reason['invalid-timestamp'], 1);
    assert.equal(quarantine.dropped_total, 1);
    assert.equal(quarantine.samples.length, 1);
    assert.equal(quarantine.samples[0].store, 'messages');
    assert.equal(quarantine.samples[0].entity, 'msg_3', 'the parked entity is named');
    assert.equal(quarantine.samples[0].reason, 'invalid-timestamp');
    assert.equal(quarantine.samples[0].field, 'created_at', 'the offending field is named');
    assert.match(
      quarantine.last_error,
      /^invalid-timestamp: store=messages key=msg_3 field=created_at$/,
      'fixed-format last_error',
    );

    assert.equal(
      writeBehind.stats.dropped_by_reason['invalid-timestamp'],
      1,
      'write-behind surfaces it',
    );
    assert.equal(
      writeBehind.stats.consecutive_failures,
      0,
      'a parked row is not a storage failure',
    );
    assert.equal(engine.stats.dropped_by_reason['invalid-timestamp'], 1, 'sync stats surface it');
    assert.equal(engine.stats.quarantined, 0, 'the frame itself was well-formed');
  } finally {
    await storage.close();
  }
});

/* ------------------------------------------------------------ 2. re-delivery */

test('re-delivery: the same batch again only adds a drop, never a row or a throw', async () => {
  const storage = await openStorage();
  try {
    const view = storage.for(HOST0);
    const batch = [
      putMessage('msg_1'),
      putMessage('msg_2'),
      putMessage('msg_3', 'not-a-date'),
      putMessage('msg_4'),
      putMessage('msg_5'),
    ];

    await view.commitEvents(batch, 5);
    assert.equal((await view.scan('messages')).length, 4);
    assert.equal(storage.writeQuarantine().dropped_total, 1);

    // The same frame arrives again on reconnect.
    await view.commitEvents(batch, 5);
    assert.equal(
      (await view.scan('messages')).length,
      4,
      'the four good rows are duplicate upserts, not new rows',
    );
    assert.equal(
      storage.writeQuarantine().dropped_by_reason['invalid-timestamp'],
      2,
      'the poison is counted again',
    );
    const cursor = await view.getCursor();
    assert.equal(cursor.applied_seq, 5, 'the watermark never gets stuck on the old value');
    assert.equal(cursor.persisted_seq, 5);
  } finally {
    await storage.close();
  }
});

/* ------------------------------------------------------- 3. unserializable */

test('unserializable: BigInt and a cyclic document are parked, the rest commit', async () => {
  const storage = await openStorage();
  try {
    const view = storage.for(HOST0);

    const cyclic = { ...messageDoc('msg_cycle') };
    cyclic.self = cyclic;

    const bigint = { ...messageDoc('msg_bigint'), nested: 10n };

    await view.commitEvents(
      [
        putMessage('msg_1'),
        putMessage('msg_2'),
        { store: 'messages', key: 'msg_bigint', op: 'put', doc: bigint },
        { store: 'messages', key: 'msg_cycle', op: 'put', doc: cyclic },
        putMessage('msg_5'),
      ],
      5,
    );

    assert.deepEqual(
      (await view.scan('messages')).map((row) => row.id).sort(),
      ['msg_1', 'msg_2', 'msg_5'],
      'the three JSON-safe rows landed',
    );
    const quarantine = storage.writeQuarantine();
    assert.equal(quarantine.dropped_by_reason.unserializable, 2);
    assert.equal(quarantine.dropped_by_reason['invalid-timestamp'], 0);
    assert.deepEqual(
      quarantine.samples.map((sample) => sample.reason),
      ['unserializable', 'unserializable'],
    );
    assert.equal((await view.getCursor()).applied_seq, 5, 'the cursor still advanced');
  } finally {
    await storage.close();
  }
});

/* ------------------------------------------------- 4. zero extra statements */

/**
 * Records every statement in call order, so a good batch and a bad one can be
 * compared item by item. (This is the `host-slot` / `search-indexer` harness
 * shape: count the SQL, do not trust a comment.)
 */
function recording(inner) {
  const log = [];
  const wrap = {
    exec: (sql) => {
      log.push({ kind: 'exec', sql });
      return inner.exec(sql);
    },
    get: (sql, params) => {
      log.push({ kind: 'get', sql });
      return inner.get(sql, params);
    },
    all: (sql, params) => {
      log.push({ kind: 'all', sql });
      return inner.all(sql, params);
    },
    run: (sql, params) => {
      log.push({ kind: 'run', sql });
      return inner.run(sql, params);
    },
    begin: () => inner.begin(),
    commit: () => inner.commit(),
    rollback: () => inner.rollback(),
  };
  return {
    executor: wrap,
    log,
    reset: () => {
      log.length = 0;
    },
  };
}

test('statements: parking adds none — a bad batch equals its good subset, item by item', async () => {
  const run = async (mutations) => {
    const rec = recording(new NodeSqlExecutor({ path: ':memory:' }));
    const storage = new SqliteStorage({ executor: rec.executor, now });
    try {
      await storage.open(scope);
      rec.reset(); // open() writes its own schema/meta; measure only the commit
      await storage.for(HOST0).commitEvents(mutations, 5);
      return rec.log.map((entry) => `${entry.kind} ${entry.sql}`);
    } finally {
      await storage.close();
    }
  };

  // Same four good rows, once without a poison and once with one inserted 3rd.
  const good = [putMessage('msg_1'), putMessage('msg_2'), putMessage('msg_4'), putMessage('msg_5')];
  const bad = [
    putMessage('msg_1'),
    putMessage('msg_2'),
    putMessage('msg_3', 'not-a-date'),
    putMessage('msg_4'),
    putMessage('msg_5'),
  ];

  const goodSequence = await run(good);
  const badSequence = await run(bad);

  assert.deepEqual(
    badSequence,
    goodSequence,
    'the parked row leaves the SQL byte-identical (no management statements)',
  );

  // The good batch is exactly the pre-tolerance shape: one INSERT for the batch,
  // then the cursor read + cursor write. No extra statement is appended.
  const inserts = goodSequence.filter((line) => /^run INSERT INTO messages/.test(line));
  assert.equal(inserts.length, 1, 'one batched INSERT for the four rows');
  const cursorRead = goodSequence.filter((line) => /^get SELECT .* FROM stream_cursors/.test(line));
  const cursorWrite = goodSequence.filter((line) => /^run INSERT INTO stream_cursors/.test(line));
  assert.equal(cursorRead.length, 1, 'one cursor read');
  assert.equal(cursorWrite.length, 1, 'one cursor write');
  assert.equal(
    goodSequence.some((line) => /quarantine|mismatch|\bdrop/i.test(line)),
    false,
    'no quarantine/drop bookkeeping statement was added',
  );
});

/* ------------------------------------------------ 5. negative proof (strict) */

test('negative proof: strictWrite reproduces the old wedge (tolerance is load-bearing)', async () => {
  const storage = await openStorage({ strictWrite: true });
  const view = storage.for(HOST0);
  const batch = [
    putMessage('msg_1'),
    putMessage('msg_2'),
    putMessage('msg_3', 'not-a-date'),
    putMessage('msg_4'),
    putMessage('msg_5'),
  ];

  await assert.rejects(
    () => view.commitEvents(batch, 5),
    (error) => error instanceof Error && error.name === 'InvalidTimestampError',
    'strict mode: the bad document fails the whole call again',
  );
  assert.equal(
    (await view.scan('messages')).length,
    0,
    'strict mode: nothing commits (the old pathology)',
  );
  assert.equal(
    await view.getCursor(),
    undefined,
    'strict mode: the cursor does not advance — the poison would replay forever',
  );

  await storage.close();
});

/* --------------------------------------------------------- 6. search stays clean */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until the indexer has nothing queued/building (no fixed sleep). */
async function waitIdle(storage) {
  for (let tries = 0; tries < 500; tries += 1) {
    const stats = await storage.searchIndexStats();
    const building = Number(
      (
        await storage.executor.get(
          "SELECT count(*) AS n FROM search_sessions WHERE status = 'building'",
        )
      ).n,
    );
    if (
      stats.search_index_queued_sessions === 0 &&
      stats.search_index_lag_sessions === 0 &&
      building === 0
    ) {
      return;
    }
    await sleep(10);
  }
  throw new Error('the indexer did not drain');
}

test('search: a parked part is never indexed and leaves no search_dirty residue', async () => {
  const storage = await openStorage({ searchIndex: { debounceMs: 0, yieldMs: 0 } });
  try {
    assert.equal(
      storage.searchCapability,
      'fts5',
      'this build has FTS5, so the search side is real',
    );
    const db = storage.executor;
    const view = storage.for(HOST0);

    // A legal part first: it registers the host's slot (so `search` is not
    // `unsupported`) and proves the indexer works. Its text does NOT contain the
    // query used below, so a "0 hits" result cannot be confused with a match.
    await view.commitEvents(
      [
        {
          store: 'parts',
          key: 'prt_good',
          op: 'put',
          doc: {
            id: 'prt_good',
            message_id: 'msg_good',
            session_id: 'ses_good',
            type: 'text',
            text: '可搜索的正文',
            // `state` / `tool` live in their own columns; the cached `doc` JSON
            // must NOT contain them (T627: serialize the stripped doc, not the
            // raw one). Injected so the assertion below is not vacuous.
            state: { phase: 'done' },
            tool: { name: 'search' },
            created_at: NOW,
            updated_at: NOW,
            account_id: 'acc_1',
            rev: 1,
            server_seq: 1,
            deleted: 0,
          },
        },
      ],
      1,
    );

    // T627: the `doc` column stores `withoutPartColumnFields(entry.doc)`, so the
    // cached JSON and the live write agree. If the cache had serialized the raw
    // doc, these column-owned fields would leak back into `doc`.
    const rawDoc = await db.get('SELECT doc FROM parts WHERE id = ?', ['prt_good']);
    const storedDoc = JSON.parse(rawDoc.doc);
    for (const field of ['text', 'state', 'tool', 'alias_ids']) {
      assert.equal(field in storedDoc, false, `doc column must not contain the column-owned field "${field}"`);
    }
    assert.equal(storedDoc.message_id, 'msg_good', 'doc still carries the non-column fields');

    const droppedPart = {
      id: 'prt_dropped',
      message_id: 'msg_dropped',
      session_id: 'ses_dropped',
      type: 'text',
      text: '被停放的登陆链路',
      created_at: 'not-a-date', // the poison
      updated_at: NOW,
      account_id: 'acc_1',
      rev: 2,
      server_seq: 2,
      deleted: 0,
    };
    await view.commitEvents(
      [{ store: 'parts', key: 'prt_dropped', op: 'put', doc: droppedPart }],
      2,
    );

    assert.deepEqual(
      (await view.scan('parts')).map((row) => row.id),
      ['prt_good'],
      'only the legal part landed',
    );
    assert.equal(
      Number(
        (await db.get("SELECT count(*) AS n FROM search_dirty WHERE session_id = 'ses_dropped'")).n,
      ),
      0,
      'no dirty mark for a row that never landed (the mark is after the write, not before)',
    );
    assert.equal(
      Number(
        (await db.get("SELECT count(*) AS n FROM search_dirty WHERE session_id = 'ses_good'")).n,
      ),
      1,
      'the legal part did mark its session',
    );

    await storage.startSearchIndex();
    await waitIdle(storage);
    const found = await view.search({ text: '登陆链路' });
    assert.equal(found.status, 'ok', 'a live FTS build answers ok');
    assert.equal(found.items.length, 0, 'the parked text is not in the index');
    assert.equal(storage.writeQuarantine().dropped_by_reason['invalid-timestamp'], 1);

    // The indexer is not broken: the legal part is searchable, so "0 hits" above
    // means "absent", not "search is dead".
    const goodFound = await view.search({ text: '可搜索的正文' });
    assert.equal(goodFound.status, 'ok');
    assert.equal(goodFound.items.length, 1, 'the legal part is indexed normally');
  } finally {
    await storage.close();
  }
});
