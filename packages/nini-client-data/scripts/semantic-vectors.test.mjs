#!/usr/bin/env node
/**
 * `T625` round 2 — **vector persistence and the monthly budget**.
 *
 *   node packages/nini-client-data/scripts/semantic-vectors.test.mjs
 *
 * This suite pins the four things this round adds, and nothing about recall
 * (that is a later round; `search()` keeps its existing return shape):
 *
 *   1. the session mean is the card's three formulas, checked against a
 *      brute-force recompute after **every** add / update / remove;
 *   2. a vector is keyed by `(storage_key, model)`, so model A and B coexist and
 *      a dimension change under one model is refused, not overwritten;
 *   3. the monthly token budget is enforced before a provider call (the 4th
 *      30-token call on a 100 budget is refused) and resets across a month;
 *   4. a host delete / scope wipe leaves **zero** vector rows for it — the two
 *      tables are not in `STORE_NAMES`, so this round brings them into the
 *      cleanup and measures the `part_vectors` (no `host_id`) strategy.
 *
 * Plus two guards kept from earlier cards: the write path is byte-identical
 * when semantic is off, and a non-finite vector never reaches a BLOB.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { installWatchdog } from './_watchdog.mjs';
import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

installWatchdog();

const outDir = buildPackageWithSqlite();
const { HOST0, NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);

const scope = { server_id: 'srv_sem', user_id: 'usr_sem', account_key: 'sem00001' };
const DIM = 8;

/** The purge drives the wall clock from the storage's `now`, so these are fixed. */
const NOW = '2026-12-10T12:00:00.000Z';
/** 9 days before `NOW`: older than the 7-day retention, so a tombstone is eligible. */
const TOMBSTONE_AT = '2026-12-01T12:00:00.000Z';

/* ------------------------------------------------------------- utilities */

/** Deterministic PRNG so a failure is reproducible. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randomVector = (rng, dim = DIM) => Float32Array.from({ length: dim }, () => rng() * 2 - 1);

/** Local float32 little-endian bytes, for the bulk-load benchmark only. */
function float32Bytes(vector) {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vector.length; i += 1) view.setFloat32(i * 4, vector[i], true);
  return bytes;
}

/** Local L2 norm, so the test does not depend on an internal export. */
function l2(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i] * vector[i];
  return Math.sqrt(sum);
}

function openStorage({ now = () => '2026-12-10T12:00:00.000Z', semantic, executor } = {}) {
  const storage = new SqliteStorage({
    executor: executor ?? new NodeSqlExecutor({ path: ':memory:' }),
    now,
    ...(semantic === undefined ? {} : { semantic }),
  });
  return storage.open(scope).then(() => storage);
}

/**
 * A fake provider: counts calls, returns deterministic vectors, reports a fixed
 * token cost. It is the only "model" in this suite — the package ships none.
 */
function fakeProvider({ model = 'fake-8d', dim = DIM, tokensPerCall = 30, seed = 7 } = {}) {
  const calls = { n: 0, texts: [] };
  const rng = mulberry32(seed);
  const provider = {
    model,
    dim,
    async embed(texts) {
      calls.n += 1;
      calls.texts.push(...texts);
      return { vectors: texts.map(() => randomVector(rng, dim)), tokens: tokensPerCall };
    },
  };
  return { provider, calls };
}

/** A recording executor: every statement, in order, as `[kind, sql]`. */
function recording() {
  const inner = new NodeSqlExecutor({ path: ':memory:' });
  const calls = [];
  const executor = {
    exec: (sql) => {
      calls.push(['exec', sql]);
      return inner.exec(sql);
    },
    get: (sql, params) => {
      calls.push(['get', sql]);
      return inner.get(sql, params);
    },
    all: (sql, params) => {
      calls.push(['all', sql]);
      return inner.all(sql, params);
    },
    run: (sql, params) => {
      calls.push(['run', sql]);
      return inner.run(sql, params);
    },
    begin: () => inner.begin(),
    commit: () => inner.commit(),
    rollback: () => inner.rollback(),
  };
  return { calls, executor, reset: () => (calls.length = 0) };
}

/* ================================================= 1. the mean is exact */

test('semantic: session mean equals a brute-force recompute after every add / update / remove', async () => {
  const storage = await openStorage();
  const host = HOST0;
  const session = 'ses_mean';
  const model = 'fake-8d';
  const rng = mulberry32(20261210);
  const active = new Map();

  const bruteForce = () => {
    const sum = new Float64Array(DIM);
    for (const vector of active.values()) {
      for (let i = 0; i < DIM; i += 1) sum[i] += vector[i];
    }
    for (let i = 0; i < DIM; i += 1) sum[i] /= active.size;
    return sum;
  };

  const assertMean = async (label) => {
    const got = await storage.getSessionVector(host, session, model);
    assert.ok(got, `${label}: the session vector exists`);
    assert.equal(got.source_count, active.size, `${label}: source_count === parts averaged`);
    const expected = bruteForce();
    let worst = 0;
    for (let i = 0; i < DIM; i += 1) {
      const delta = Math.abs(got.vector[i] - expected[i]);
      worst = Math.max(worst, delta);
      assert.ok(
        delta <= 1e-5,
        `${label}: dim ${i} got ${got.vector[i]} expected ${expected[i]} (|Δ|=${delta})`,
      );
    }
    // `norm` is the L2 norm of the stored mean, close to the recomputed one.
    assert.ok(
      Math.abs(got.norm - l2(got.vector)) <= 1e-4,
      `${label}: stored norm matches the vector`,
    );
    return worst;
  };

  let worst = 0;
  // 20 adds: mean' = (mean*n + v)/(n+1)
  for (let i = 0; i < 20; i += 1) {
    const key = `part_${String(i).padStart(2, '0')}`;
    const vector = randomVector(rng);
    active.set(key, vector);
    await storage.setPartVector(host, key, session, model, vector);
    worst = Math.max(worst, await assertMean(`add ${i}`));
  }
  // 10 updates: mean' = (mean*n - old + new)/n (10 rows rewritten in place)
  for (let i = 0; i < 10; i += 1) {
    const key = `part_${String(i).padStart(2, '0')}`;
    const vector = randomVector(rng);
    active.set(key, vector);
    await storage.setPartVector(host, key, session, model, vector);
    worst = Math.max(worst, await assertMean(`update ${i}`));
  }
  // 10 removes: mean' = (mean*n - old)/(n-1)
  for (let i = 10; i < 20; i += 1) {
    const key = `part_${String(i).padStart(2, '0')}`;
    await storage.removePartVector(host, key, session, model);
    active.delete(key);
    worst = Math.max(worst, await assertMean(`remove ${i}`));
  }
  console.log(
    `\n  semantic mean: 20 add + 10 update + 10 remove, worst |Δ| = ${worst.toExponential(2)}\n`,
  );

  // A part vector round-trips its float32 values exactly (same encode/decode the
  // mean uses); `getPartVector` is filtered by model, so this is `model` only.
  const roundTrip = randomVector(rng);
  await storage.setPartVector(host, 'part_roundtrip', 'ses_roundtrip', model, roundTrip);
  const back = await storage.getPartVector(host, 'part_roundtrip', model);
  assert.deepEqual(Array.from(back.vector), Array.from(roundTrip), 'float32 values round-trip');
  await storage.close();
});

/* ============================================= 2. model + dimension isolation */

test('semantic: model A and B coexist, a new model reads nothing, a dim change throws', async () => {
  const storage = await openStorage();
  const host = HOST0;
  const session = 'ses_iso';
  const rng = mulberry32(11);
  const vecA = randomVector(rng, DIM);
  const vecB = randomVector(rng, DIM);

  // The physical `<host>:<raw>` key and the raw id address the same row.
  await storage.setPartVector(host, 'prt_iso', session, 'model-a', vecA);
  await storage.setPartVector(host, `${host}:prt_iso`, session, 'model-b', vecB);

  const a = await storage.getPartVector(host, 'prt_iso', 'model-a');
  const b = await storage.getPartVector(host, 'prt_iso', 'model-b');
  assert.ok(a && b, 'both models have a row for the same part');
  assert.deepEqual(Array.from(a.vector), Array.from(vecA), 'model A keeps A’s vector');
  assert.deepEqual(Array.from(b.vector), Array.from(vecB), 'model B keeps B’s vector');
  assert.equal(
    await storage.getPartVector(host, 'prt_iso', 'model-c'),
    undefined,
    'a new model reads nothing',
  );

  const sessionA = await storage.getSessionVector(host, session, 'model-a');
  const sessionB = await storage.getSessionVector(host, session, 'model-b');
  assert.deepEqual(Array.from(sessionA.vector), Array.from(vecA), 'session means are per model');
  assert.deepEqual(Array.from(sessionB.vector), Array.from(vecB));

  // Same (storage_key, model), different dim → refuse (a new model, not an overwrite).
  const wrongDim = randomVector(rng, DIM * 2);
  await assert.rejects(
    () => storage.setPartVector(host, 'prt_iso', session, 'model-a', wrongDim),
    (error) => error.name === 'DimensionMismatchError' && /dim mismatch/i.test(error.message),
    'a dimension change under the same model is a hard error',
  );
  // And nothing was overwritten.
  const unchanged = await storage.getPartVector(host, 'prt_iso', 'model-a');
  assert.deepEqual(
    Array.from(unchanged.vector),
    Array.from(vecA),
    'the refused write left the row intact',
  );
  await storage.close();
});

/* ==================================================== 3. the token budget */

test('semantic: off by default calls no provider; a 100-token budget stops the 4th 30-token call and recovers next month', async () => {
  // (a) Default off: even a provider wired in is never called.
  const off = fakeProvider();
  const offStorage = await openStorage({
    semantic: { enabled: false, provider: off.provider, monthlyTokenBudget: 100 },
  });
  const skipped = await offStorage.embedParts(HOST0, [
    { key: 'p0', sessionId: 's', text: 'hello' },
  ]);
  assert.equal(off.calls.n, 0, 'enabled:false never calls the provider');
  assert.equal(skipped.paused_reason, 'disabled');
  assert.equal(offStorage.stats.semantic.enabled, false);
  await offStorage.close();

  // (b) No semantic option at all: same (the package default).
  const defaultStorage = await openStorage();
  assert.equal(defaultStorage.stats.semantic.enabled, false);
  assert.equal(defaultStorage.stats.semantic.paused_reason, 'disabled');
  await defaultStorage.close();

  // (c) Budget 100, 30 tokens per call.
  let NOW = '2026-12-10T12:00:00.000Z';
  const fake = fakeProvider({ tokensPerCall: 30 });
  const storage = await openStorage({
    now: () => NOW,
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 100 },
  });

  for (let i = 0; i < 3; i += 1) {
    const result = await storage.embedParts(HOST0, [
      { key: `p${i}`, sessionId: 'ses_budget', text: `text ${i}` },
    ]);
    assert.equal(result.embedded, 1, `call ${i + 1} embedded one part`);
    assert.equal(result.paused_reason, null, `call ${i + 1} is inside the budget`);
  }
  assert.equal(fake.calls.n, 3, 'three provider calls so far');

  const fourth = await storage.embedParts(HOST0, [
    { key: 'p3', sessionId: 'ses_budget', text: 'text 3' },
  ]);
  assert.equal(fake.calls.n, 3, 'the 4th call is refused BEFORE spending (90 + 30 > 100)');
  assert.equal(fourth.embedded, 0);
  assert.equal(fourth.paused_reason, 'budget-exhausted');

  const stats = await storage.semanticStats();
  assert.deepEqual(
    {
      enabled: stats.enabled,
      model: stats.model,
      tokens_used: stats.tokens_used,
      budget: stats.budget,
      paused: stats.paused_reason,
    },
    { enabled: true, model: 'fake-8d', tokens_used: 90, budget: 100, paused: 'budget-exhausted' },
  );
  // Already-written vectors stay readable while the backfill is paused.
  assert.ok(
    await storage.getPartVector(HOST0, 'p0', 'fake-8d'),
    'existing vectors remain readable',
  );
  assert.equal(
    await storage.getPartVector(HOST0, 'p3', 'fake-8d'),
    undefined,
    'the refused part has no vector',
  );

  // (d) A new month resets the counter and the provider can be called again.
  NOW = '2027-01-05T00:00:00.000Z';
  const fifth = await storage.embedParts(HOST0, [
    { key: 'p4', sessionId: 'ses_budget', text: 'text 4' },
  ]);
  assert.equal(fake.calls.n, 4, 'the next month lets the provider be called again');
  assert.equal(fifth.embedded, 1);
  const afterRollover = await storage.semanticStats();
  assert.equal(afterRollover.tokens_used, 30, 'the counter restarted at 0 + 30');
  assert.equal(afterRollover.paused_reason, null);
  await storage.close();
});

/* ==================================== 4. write path is unchanged when off */

test('semantic: off sends the round-3 statements exactly; on pays one fixed probe (T625 r4)', async () => {
  const part = (n) => ({
    id: `prt_${n}`,
    message_id: `msg_${n}`,
    session_id: 'ses_write',
    type: 'text',
    text: `body ${n}`,
  });

  const run = async (semantic) => {
    const rec = recording();
    const storage = new SqliteStorage({
      executor: rec.executor,
      now: () => '2026-12-10T12:00:00.000Z',
      ...(semantic ? { semantic } : {}),
    });
    await storage.open(scope);
    const view = storage.for(HOST0);
    // Warm the slot/identity caches so the measurement is the steady state.
    await view.put('parts', [part(0)]);
    rec.reset();

    await view.put('parts', [part(1), part(2), part(3)]);
    const putCalls = rec.calls.map(([kind, sql]) => [kind, sql]);

    rec.reset();
    await view.commitEvents(
      [1, 2, 3].map((n) => ({ op: 'put', store: 'parts', key: `prt_${n}`, doc: part(n) })),
      3,
    );
    const commitCalls = rec.calls.map(([kind, sql]) => [kind, sql]);
    await storage.close();
    return { putCalls, commitCalls };
  };

  const off = await run(undefined);
  const fake = fakeProvider();
  const on = await run({ enabled: true, provider: fake.provider, monthlyTokenBudget: 100 });

  // (a) The **default** instance is byte-identical to round 3: the merge probe
  // is gated by `semantic.enabled` + a provider, so it sends not one statement.
  // The exact pre-existing shape (T631): one identity probe + one batched INSERT.
  assert.equal(off.putCalls.filter(([kind]) => kind === 'all').length, 1, 'one identity probe');
  assert.equal(
    off.putCalls.filter(([kind, sql]) => kind === 'run' && sql.startsWith('INSERT INTO parts'))
      .length,
    1,
    'one batched INSERT',
  );
  assert.deepEqual(
    off.putCalls[0][0],
    'all',
    'the off path starts with the identity probe (round-3 order)',
  );

  // (b) A semantic instance pays **exactly one** extra statement per batch —
  // the merge probe (card ②, T625 round 4). Strip it and the business sequence
  // must equal the default instance's, in order.
  const probe = (sql) => sql.includes('LEFT JOIN') === false && sql.includes('EXISTS (SELECT 1 FROM part_vectors');
  const stripProbe = (calls) => calls.filter(([, sql]) => !probe(sql));
  assert.equal(on.putCalls.length - off.putCalls.length, 1, 'put(parts): exactly +1 statement');
  assert.equal(
    on.commitCalls.length - off.commitCalls.length,
    1,
    'commitEvents: exactly +1 statement',
  );
  assert.equal(on.putCalls.filter(([, sql]) => probe(sql)).length, 1, 'the +1 is the merge probe');
  assert.match(
    on.putCalls.find(([, sql]) => probe(sql))[1],
    // `hex(p.identity_key) AS hk`: the identity's separator is NUL and
    // `node:sqlite` truncates a TEXT value at the first NUL on read-back, so the
    // probe decodes the hex instead of trusting the column as a string. The
    // `IN (…)` predicate is still the plain column — SQL compares correctly.
    /^SELECT p\.rowid AS rid, p\.storage_key, hex\(p\.identity_key\) AS hk, p\.session_id, p\.text/,
    'the probe reads the pre-UPSERT text + rowid for the batch keys/identities',
  );
  assert.deepEqual(stripProbe(on.putCalls), off.putCalls, 'put(parts): same sequence after the probe');
  assert.deepEqual(
    stripProbe(on.commitCalls),
    off.commitCalls,
    'commitEvents: same sequence after the probe',
  );
  assert.equal(fake.calls.n, 0, 'writing parts never embeds (semantic is not on the write path)');
});

/* ============================================== 5. delete coverage */

test('semantic: deleteHost and wipeScope leave zero vector rows for the host', async () => {
  const storage = await openStorage();
  const hostA = HOST0;
  const hostB = 'host1';
  const rng = mulberry32(5);

  for (const host of [hostA, hostB]) {
    for (let i = 0; i < 2; i += 1) {
      await storage.setPartVector(host, `p${i}`, `ses_${host}`, 'fake-8d', randomVector(rng));
    }
  }

  const countPart = async (host) =>
    Number(
      (
        await storage.executor.get(
          'SELECT count(*) AS n FROM part_vectors WHERE storage_key >= ? AND storage_key < ?',
          [`${host}:`, `${host};`],
        )
      ).n,
    );
  const countSession = async (host) =>
    Number(
      (
        await storage.executor.get('SELECT count(*) AS n FROM session_vector WHERE host_id = ?', [
          host,
        ])
      ).n,
    );

  assert.equal(await countPart(hostA), 2);
  assert.equal(await countSession(hostA), 1);
  assert.equal(await countPart(hostB), 2);

  await storage.deleteHost(hostA);
  assert.equal(await countPart(hostA), 0, 'deleteHost removed host A’s part vectors');
  assert.equal(await countSession(hostA), 0, 'deleteHost removed host A’s session vectors');
  assert.equal(await countPart(hostB), 2, 'host B is untouched');
  assert.equal(await countSession(hostB), 1);

  await storage.wipeScope();
  assert.equal(await countPart(hostB), 0, 'wipeScope emptied part_vectors');
  assert.equal(await countSession(hostB), 0, 'wipeScope emptied session_vector');
  await storage.close();
});

test('semantic: part_vectors host delete uses an index range, not a full scan (measured)', async () => {
  const storage = await openStorage();
  const db = storage.executor;
  // Bulk-load 20k rows directly: half host0, half host1.
  const blob = float32Bytes(randomVector(mulberry32(9)));
  await db.exec('BEGIN');
  for (let i = 0; i < 20_000; i += 1) {
    const host = i % 2 === 0 ? 'host0' : 'host1';
    db.run(
      'INSERT INTO part_vectors (storage_key, model, dim, vec, norm, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [`${host}:p${i}`, 'm', DIM, blob, 1, '2026-12-10T00:00:00.000Z'],
    );
  }
  await db.exec('COMMIT');

  const plan = (sql) =>
    db
      .all(`EXPLAIN QUERY PLAN ${sql}`)
      .map((row) => row.detail)
      .join(' | ');
  const rangePlan = plan(
    "DELETE FROM part_vectors WHERE storage_key >= 'host0:' AND storage_key < 'host0;'",
  );
  const likePlan = plan("DELETE FROM part_vectors WHERE storage_key LIKE 'host0:%'");
  assert.match(rangePlan, /USING INDEX/, `range must seek the PK index, got: ${rangePlan}`);
  assert.match(likePlan, /SCAN part_vectors/, `LIKE is a full scan, got: ${likePlan}`);

  const time = (fn) => {
    const started = process.hrtime.bigint();
    const value = fn();
    return { value, ms: Number(process.hrtime.bigint() - started) / 1e6 };
  };
  // Measure the read half (same rows, same index) — the DELETE itself changes
  // the data, so the query plan is what proves the strategy and the count query
  // is what proves the cost.
  const range = time(() =>
    db.get(
      "SELECT count(*) AS n FROM part_vectors WHERE storage_key >= 'host0:' AND storage_key < 'host0;'",
    ),
  );
  const like = time(() =>
    db.get("SELECT count(*) AS n FROM part_vectors WHERE storage_key LIKE 'host0:%'"),
  );
  assert.equal(range.value.n, like.value.n, 'both find the same rows');

  const deleted = db.run(
    "DELETE FROM part_vectors WHERE storage_key >= 'host0:' AND storage_key < 'host0;'",
  );
  assert.equal(deleted.changes ?? deleted, 10_000, 'only host0 rows were deleted');
  const left = db.get("SELECT count(*) AS n FROM part_vectors WHERE storage_key LIKE 'host1:%'");
  assert.equal(left.n, 10_000, 'host1 survived');
  console.log(
    `\n  part_vectors host delete (20k rows): range count ${range.ms.toFixed(2)} ms vs ` +
      `LIKE count ${like.ms.toFixed(2)} ms; plan = ${rangePlan}\n`,
  );
  await storage.close();
});

/* ================================ 6. explicit removePartVector */

test('semantic: removePartVector backs a part out of the mean and removes an emptied session', async () => {
  const storage = await openStorage();
  const model = 'fake-8d';
  const session = 'ses_remove';
  await storage.setPartVector(HOST0, 'only', session, model, randomVector(mulberry32(44)));

  assert.equal(await storage.removePartVector(HOST0, 'only', session, model), true);
  assert.equal(await storage.getPartVector(HOST0, 'only', model), undefined, 'the part vector is gone');
  assert.equal(
    await storage.getSessionVector(HOST0, session, model),
    undefined,
    'the last part removed the session mean too (no source_count = 0 row)',
  );
  assert.equal(
    await storage.removePartVector(HOST0, 'only', session, model),
    false,
    'removing an absent vector is a no-op, not an error',
  );
  await storage.close();
});

/* ============================================== 7. non-finite rejection */

test('semantic: a non-finite vector is refused, counted, and never stored', async () => {
  const storage = await openStorage();
  const badNaN = Float32Array.from({ length: DIM }, (_, i) => (i === 2 ? Number.NaN : 0.5));
  const badInf = Float32Array.from({ length: DIM }, (_, i) =>
    i === 0 ? Number.POSITIVE_INFINITY : 0.5,
  );

  await assert.rejects(
    () => storage.setPartVector(HOST0, 'prt_bad', 'ses_bad', 'fake-8d', badNaN),
    (error) => error.name === 'NonFiniteVectorError',
  );
  await assert.rejects(
    () => storage.setPartVector(HOST0, 'prt_bad', 'ses_bad', 'fake-8d', badInf),
    (error) => error.name === 'NonFiniteVectorError',
  );

  assert.equal(
    await storage.getPartVector(HOST0, 'prt_bad', 'fake-8d'),
    undefined,
    'nothing was written',
  );
  const row = await storage.executor.get('SELECT count(*) AS n FROM part_vectors');
  assert.equal(row.n, 0, 'the BLOB table is empty');
  assert.equal((await storage.semanticStats()).rejected_total, 2, 'both rejections were counted');
  await storage.close();
});

/* ============================ 8. purge removes the vectors of purged parts */

/** A minimal part document: enough for the retention tombstone/watermark checks. */
function partDoc({ id, session, text, updated, deleted }) {
  return {
    id,
    message_id: `msg_${id}`,
    session_id: session,
    type: 'text',
    text,
    updated_at: updated,
    ...(deleted ? { deleted: 1 } : {}),
  };
}

/** Brute-force mean (float64) of a list of vectors. */
function bruteMean(vectors) {
  const sum = new Float64Array(DIM);
  for (const vector of vectors) {
    for (let i = 0; i < DIM; i += 1) sum[i] += vector[i];
  }
  for (let i = 0; i < DIM; i += 1) sum[i] /= vectors.length;
  return sum;
}

test('semantic: purge clears the purged parts’ vectors and backfills the session mean', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  const rng = mulberry32(101);
  const session = 'ses_purge';
  const model = 'fake-8d';
  const vectors = new Map();
  const parts = [];
  for (let i = 0; i < 20; i += 1) {
    const id = `p_${String(i).padStart(2, '0')}`;
    const vector = randomVector(rng);
    vectors.set(id, vector);
    const dead = i < 5;
    parts.push(
      partDoc({
        id,
        session,
        text: `body ${i}`,
        updated: dead ? TOMBSTONE_AT : NOW,
        deleted: dead,
      }),
    );
  }
  await view.put('parts', parts);
  for (const [id, vector] of vectors) {
    await storage.setPartVector(HOST0, id, session, model, vector);
  }

  const result = await storage.runPurge(HOST0);
  assert.equal(result.purged.parts, 5, 'the 5 tombstones were physically deleted');

  for (let i = 0; i < 5; i += 1) {
    assert.equal(
      await storage.getPartVector(HOST0, `p_${String(i).padStart(2, '0')}`, model),
      undefined,
      `purged part p_${i}: its vector is gone too`,
    );
  }
  const remaining = [];
  for (let i = 5; i < 20; i += 1) {
    const id = `p_${String(i).padStart(2, '0')}`;
    assert.ok(await storage.getPartVector(HOST0, id, model), `${id} survived with its vector`);
    remaining.push(vectors.get(id));
  }

  const mean = await storage.getSessionVector(HOST0, session, model);
  assert.equal(mean.source_count, 15, 'the session mean now averages the 15 survivors');
  const expected = bruteMean(remaining);
  let worst = 0;
  for (let i = 0; i < DIM; i += 1) {
    const delta = Math.abs(mean.vector[i] - expected[i]);
    worst = Math.max(worst, delta);
    assert.ok(delta <= 1e-5, `mean dim ${i}: ${mean.vector[i]} vs ${expected[i]} (|Δ|=${delta})`);
  }
  console.log(`\n  purge mean backfill: worst |Δ| vs brute force = ${worst.toExponential(2)}\n`);
  await storage.close();
});

test('semantic: purging the last part of a session deletes the session_vector row', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  const rng = mulberry32(102);
  const session = 'ses_emptied';
  const model = 'fake-8d';
  const parts = [];
  for (let i = 0; i < 3; i += 1) {
    const id = `e_${i}`;
    parts.push(partDoc({ id, session, text: `body ${i}`, updated: TOMBSTONE_AT, deleted: true }));
    await storage.setPartVector(HOST0, id, session, model, randomVector(rng));
  }
  await view.put('parts', parts);

  const result = await storage.runPurge(HOST0);
  assert.equal(result.purged.parts, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(await storage.getPartVector(HOST0, `e_${i}`, model), undefined);
  }
  assert.equal(
    await storage.getSessionVector(HOST0, session, model),
    undefined,
    'no source_count = 0 zero vector is kept',
  );
  const raw = await storage.executor.get(
    'SELECT count(*) AS n FROM session_vector WHERE host_id = ? AND session_id = ?',
    [HOST0, session],
  );
  assert.equal(raw.n, 0, 'the row is deleted, not zeroed');
  await storage.close();
});

test('semantic: batched/resumed purge ends in the same vector state as a one-shot purge', async () => {
  const make = async () => {
    const storage = await openStorage();
    const view = storage.for(HOST0);
    const rng = mulberry32(2026);
    const session = 'ses_batch';
    const model = 'fake-8d';
    const vectors = new Map();
    const parts = [];
    for (let i = 0; i < 14; i += 1) {
      const id = `b_${String(i).padStart(2, '0')}`;
      const vector = randomVector(rng);
      vectors.set(id, vector);
      const dead = i < 10;
      parts.push(
        partDoc({
          id,
          session,
          text: `body ${i}`,
          updated: dead ? TOMBSTONE_AT : NOW,
          deleted: dead,
        }),
      );
    }
    await view.put('parts', parts);
    for (const [id, vector] of vectors) {
      await storage.setPartVector(HOST0, id, session, model, vector);
    }
    return { storage, session, model, vectors };
  };

  // One shot: all 10 tombstones in a single run.
  const one = await make();
  const oneResult = await one.storage.runPurge(HOST0);
  assert.equal(oneResult.purged.parts, 10);
  const oneMean = await one.storage.getSessionVector(HOST0, one.session, one.model);

  // Batched: 2 rows per run, one batch per run, until nothing is eligible.
  const batched = await make();
  let total = 0;
  let runs = 0;
  for (;;) {
    const result = await batched.storage.runPurge(HOST0, { batchRows: 2, maxBatches: 1 });
    total += result.purged.parts;
    runs += 1;
    assert.ok(runs <= 20, 'the batched purge must terminate');
    if (result.pausedReason === null) break;
  }
  assert.equal(total, 10, 'every tombstone was purged exactly once (no skip, no repeat)');
  const batchedMean = await batched.storage.getSessionVector(HOST0, batched.session, batched.model);

  assert.equal(oneMean.source_count, 4);
  assert.equal(batchedMean.source_count, 4);
  for (let i = 0; i < DIM; i += 1) {
    assert.ok(
      Math.abs(oneMean.vector[i] - batchedMean.vector[i]) <= 1e-5,
      `batched mean dim ${i} equals the one-shot mean`,
    );
  }
  // The 4 live parts keep their vectors; the 10 purged ones have none.
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await batched.storage.getPartVector(HOST0, `b_${String(i).padStart(2, '0')}`, batched.model), undefined);
  }
  for (let i = 10; i < 14; i += 1) {
    assert.ok(await batched.storage.getPartVector(HOST0, `b_${String(i).padStart(2, '0')}`, batched.model));
  }
  await one.storage.close();
  await batched.storage.close();
});

test('semantic: remove(parts) clears the removed vectors and backfills the session mean', async () => {
  // No `semantic` option: the cleanup is a property of deleting a part, not of
  // the semantic switch, so a database with residual vectors is still cleaned.
  const storage = await openStorage();
  const view = storage.for(HOST0);
  const rng = mulberry32(404);
  const session = 'ses_remove_parts';
  const model = 'fake-8d';
  const vectors = new Map();
  const parts = [];
  for (let i = 0; i < 3; i += 1) {
    const id = `rp_${i}`;
    vectors.set(id, randomVector(rng));
    parts.push({ id, message_id: `msg_rp_${i}`, session_id: session, type: 'text', text: `body ${i}` });
  }
  await view.put('parts', parts);
  for (const [id, vector] of vectors) {
    await storage.setPartVector(HOST0, id, session, model, vector);
  }

  await view.remove('parts', ['rp_0', 'rp_1']);
  assert.equal(await storage.getPartVector(HOST0, 'rp_0', model), undefined, 'removed part 0’s vector is gone');
  assert.equal(await storage.getPartVector(HOST0, 'rp_1', model), undefined, 'removed part 1’s vector is gone');
  assert.ok(await storage.getPartVector(HOST0, 'rp_2', model), 'the kept part still has its vector');

  const mean = await storage.getSessionVector(HOST0, session, model);
  assert.equal(mean.source_count, 1, 'the mean now averages the one survivor');
  const expected = vectors.get('rp_2');
  for (let i = 0; i < DIM; i += 1) {
    assert.ok(
      Math.abs(mean.vector[i] - expected[i]) <= 1e-5,
      `remove mean dim ${i}: ${mean.vector[i]} vs ${expected[i]}`,
    );
  }
  await storage.close();
});

test('semantic: remove(parts) of the last part deletes the session_vector row', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST0);
  const rng = mulberry32(405);
  const session = 'ses_remove_all';
  const model = 'fake-8d';
  const parts = [];
  for (let i = 0; i < 2; i += 1) {
    const id = `ra_${i}`;
    parts.push({ id, message_id: `msg_ra_${i}`, session_id: session, type: 'text', text: `body ${i}` });
    await storage.setPartVector(HOST0, id, session, model, randomVector(rng));
  }
  await view.put('parts', parts);
  await view.remove('parts', ['ra_0', 'ra_1']);
  assert.equal(await storage.getPartVector(HOST0, 'ra_0', model), undefined);
  assert.equal(await storage.getPartVector(HOST0, 'ra_1', model), undefined);
  assert.equal(
    await storage.getSessionVector(HOST0, session, model),
    undefined,
    'the emptied session row is deleted, not a zero vector',
  );
  await storage.close();
});

test('semantic: purge cleans residual vectors with semantic AND the search side switched off', async () => {
  // No `semantic` option (disabled) and `searchScope: 'off'` (FTS capability is
  // 'none'): neither condition may be allowed to skip the vector cleanup.
  const storage = new SqliteStorage({
    executor: new NodeSqlExecutor({ path: ':memory:' }),
    now: () => NOW,
    searchScope: 'off',
  });
  await storage.open(scope);
  assert.equal(storage.searchCapability, 'none', 'the search side really is off');
  assert.equal(storage.stats.semantic.enabled, false, 'semantic really is off');

  const view = storage.for(HOST0);
  const rng = mulberry32(303);
  const session = 'ses_off';
  const model = 'fake-8d';
  await view.put('parts', [
    partDoc({ id: 'o_0', session, text: 'a', updated: TOMBSTONE_AT, deleted: true }),
    partDoc({ id: 'o_1', session, text: 'b', updated: TOMBSTONE_AT, deleted: true }),
  ]);
  await storage.setPartVector(HOST0, 'o_0', session, model, randomVector(rng));
  await storage.setPartVector(HOST0, 'o_1', session, model, randomVector(rng));

  const result = await storage.runPurge(HOST0);
  assert.equal(result.purged.parts, 2);
  assert.equal(await storage.getPartVector(HOST0, 'o_0', model), undefined);
  assert.equal(await storage.getPartVector(HOST0, 'o_1', model), undefined);
  assert.equal(
    await storage.getSessionVector(HOST0, session, model),
    undefined,
    'the emptied session row is gone with no semantic switch involved',
  );
  await storage.close();
});
