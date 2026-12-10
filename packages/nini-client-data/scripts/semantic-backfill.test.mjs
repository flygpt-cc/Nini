#!/usr/bin/env node
/**
 * `T625` round 4 — **merge invalidation, the background backfill queue, the
 * four gauges, and the disclosure copy**.
 *
 *   node packages/nini-client-data/scripts/semantic-backfill.test.mjs
 *
 * The suite is the card's acceptance list, in order, and every line is a
 * measurement:
 *
 *   1. **a merge invalidates the vector** — a part whose `text` is rewritten by
 *      the `parts` UPSERT loses its `part_vectors` row, the session mean is
 *      backed down to the remaining part(s), and the cursor is rewound so the
 *      row re-enters the queue. The **default** instance pays nothing: its
 *      `put`/`commitEvents` statement sequence is the round-3 one
 *      (`semantic-vectors.test.mjs` keeps that assertion line by line).
 *   2. **the queue is resumable** — 1200 parts, `maxBatches: 1` walks ≤500 rows,
 *      a second instance continues from the persisted cursor instead of the
 *      beginning, and the final vector set equals a one-shot run's.
 *   3. **pause / resume** — a paused queue calls no provider; a hybrid query
 *      during the pause still uses the stored vectors (it does **not** degrade).
 *   4. **budget pause** — exhausting the month pauses the queue with reason
 *      `budget`, the cursor is kept, and the next month continues from it.
 *   5. **the four gauges** — `semantic_index_lag` falls as the cursor advances,
 *      `embed_tokens_month` is this month's spend, `embed_failures_total` counts
 *      a provider throw, `semantic_disabled_reason` agrees with the degraded
 *      page the UI saw.
 *   6. **the disclosure constant** — `zh` / `en` exist and still say **body
 *      text** leaves for a **model service** (the anti-euphemism guard).
 *   7. the page query is a rowid range, not a table scan (`EXPLAIN QUERY PLAN`).
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §14.13 (#2 merge, #7 backfill, #8 gauges, #1 disclosure).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { beforeEach } from 'node:test';

import { installWatchdog } from './_watchdog.mjs';
import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

installWatchdog();

const outDir = buildPackageWithSqlite();
const { HOST0, SEMANTIC_PRIVACY_DISCLOSURE, NodeSqlExecutor, SqliteStorage } =
  await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-semantic-backfill-'));
test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const scope = { server_id: 'srv_backfill', user_id: 'usr_backfill', account_key: 'bf000001' };
const HOST = HOST0;
const DIM = 8;
let clock = '2026-12-10T12:00:00.000Z';
const now = () => clock;
// The injected `now` is also the source of `search_dirty.marked_at`, while the
// indexer's debounce clock is the real one. A test that jumped the clock months
// forward would leave a dirty mark "in the future" and the indexer would keep
// re-arming a 25-day timer — so every test starts on the same fixed instant.
beforeEach(() => {
  clock = '2026-12-10T12:00:00.000Z';
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const live = new Set();
const track = (storage) => {
  live.add(storage);
  return storage;
};
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);

/* ------------------------------------------------------------- utilities */

/** Deterministic per-text vector, so a merge's new embedding is distinguishable. */
function vectorForText(text, dim = DIM) {
  let state = 0xcbf29ce4;
  for (let i = 0; i < text.length; i += 1) state = Math.imul(state ^ text.charCodeAt(i), 16777619);
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    state = Math.imul(state ^ (state >>> 13), 0x5bd1e995) >>> 0;
    out[i] = (state & 0xffff) / 0x8000 - 1;
  }
  // Keep every vector away from the zero vector (a zero norm is not rankable).
  out[0] += 1;
  return out;
}

function fakeProvider({
  model = 'fake-8d',
  dim = DIM,
  tokensPerCall = 30,
  throwOnCall = false,
} = {}) {
  const calls = { n: 0, texts: 0 };
  const provider = {
    model,
    dim,
    async embed(texts) {
      calls.n += 1;
      calls.texts += texts.length;
      if (throwOnCall) throw new Error('network down');
      return { vectors: texts.map((text) => vectorForText(text, dim)), tokens: tokensPerCall };
    },
  };
  return { provider, calls };
}

async function openStorage({ file = null, semantic } = {}) {
  const driver = new NodeSqlExecutor({ path: file ?? ':memory:' });
  const storage = track(
    new SqliteStorage({
      executor: driver,
      now,
      onClose: () => driver.close(),
      searchIndex: { debounceMs: 0, yieldMs: 0 },
      ...(semantic === undefined ? {} : { semantic }),
    }),
  );
  await storage.open(scope);
  return storage;
}

const view = (storage, host = HOST) => storage.for(host);

/** One text part. A unique `message_id` means identities never merge unless asked. */
function partDoc({ id, session = 'ses_bf', text, message = `msg_${id}` }) {
  return { id, message_id: message, session_id: session, type: 'text', text };
}

async function putParts(storage, docs, host = HOST) {
  await view(storage, host).put('parts', docs);
}

/** `commitEvents` is the path a merge arrives on in production. */
async function commitParts(storage, docs, host = HOST, seq = docs.length) {
  await view(storage, host).commitEvents(
    docs.map((doc) => ({ op: 'put', store: 'parts', key: doc.id, doc })),
    seq,
  );
}

async function waitIdle(storage) {
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    const stats = await storage.searchIndexStats();
    const building = Number(
      (
        await storage.executor.get(
          "SELECT count(*) AS n FROM search_sessions WHERE status = 'building'",
        )
      ).n,
    );
    if (stats.search_index_queued_sessions === 0 && building === 0) return;
    await sleep(10);
  }
  throw new Error('the indexer did not drain in 30 s');
}

const meanOf = (vectors) => {
  const out = new Float64Array(DIM);
  for (const vector of vectors)
    for (let i = 0; i < DIM; i += 1) out[i] += vector[i] / vectors.length;
  return out;
};

const assertVectorClose = (actual, expected, label, tolerance = 1e-5) => {
  assert.equal(actual.length, expected.length, `${label}: dimension`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${label}: dim ${i} got ${actual[i]} expected ${expected[i]}`,
    );
  }
};

/* ======================================================================== *
 * 1. a merge invalidates the vector (card ②)
 * ======================================================================== */

test('merge: a longer text through the identity UPSERT drops the vector and backs out the mean', async () => {
  const fake = fakeProvider({ tokensPerCall: 1 });
  const storage = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1_000_000 },
  });
  const a = partDoc({ id: 'prt_a', text: 'short A', session: 'ses_merge' });
  const b = partDoc({ id: 'prt_b', text: 'other B', session: 'ses_merge' });
  await putParts(storage, [a, b]);

  // Embed both through the queue (the only provider caller besides a query).
  const first = await storage.runSemanticBackfill({ maxBatches: 5 });
  assert.equal(first.embedded, 2, 'both parts got a vector');
  assert.equal(first.done, true, 'the queue reached the tail');
  assert.equal((await storage.semanticStats()).semantic_index_lag, 0, 'caught up → lag 0');

  const vA = (await storage.getPartVector(HOST, 'prt_a', 'fake-8d')).vector;
  assertVectorClose(vA, vectorForText('short A'), 'prt_a vector is the old text embedding');
  const before = await storage.getSessionVector(HOST, 'ses_merge', 'fake-8d');
  assert.equal(before.source_count, 2, 'two parts averaged');
  assertVectorClose(
    before.vector,
    meanOf([vectorForText('short A'), vectorForText('other B')]),
    'session mean before the merge',
  );
  assert.equal(storage.semanticBackfillState.cursor > 0, true, 'cursor moved past both rows');

  // The merge: a **new id**, the same message_id/type → same identity_key, and a
  // strictly longer text, which the identity UPSERT replaces the stored text with.
  await commitParts(
    storage,
    [
      partDoc({
        id: 'prt_a2',
        text: 'a much longer text that wins the merge',
        session: 'ses_merge',
        message: 'msg_prt_a',
      }),
    ],
    HOST,
    3,
  );

  // The stale vector is gone for **the key that owns the row** (the first
  // arrival keeps `prt_a`), and the mean is the remaining part alone.
  assert.equal(
    await storage.getPartVector(HOST, 'prt_a', 'fake-8d'),
    undefined,
    'the rewritten part lost its old-text vector',
  );
  const after = await storage.getSessionVector(HOST, 'ses_merge', 'fake-8d');
  assert.equal(after.source_count, 1, 'the mean backed the invalidated part out');
  assertVectorClose(
    after.vector,
    vectorForText('other B'),
    'session mean after the merge = the one left',
  );

  // The cursor was rewound to the merged row, so the queue will re-embed it.
  const state = storage.semanticBackfillState;
  assert.ok(state.caught_up === false, 'a rewind marks the queue as not caught up');
  const lag = (await storage.semanticStats()).semantic_index_lag;
  assert.ok(lag > 0, `the rewound row counts as lag (got ${lag})`);

  // Backfill re-embeds **the new text**: same owning key, new vector.
  const redo = await storage.runSemanticBackfill({ maxBatches: 5 });
  assert.equal(redo.embedded, 1, 'exactly the invalidated part was re-embedded');
  const vNew = await storage.getPartVector(HOST, 'prt_a', 'fake-8d');
  assert.ok(vNew, 'the part has a vector again');
  assertVectorClose(
    vNew.vector,
    vectorForText('a much longer text that wins the merge'),
    'the new vector embeds the merged text',
  );
  const finalMean = await storage.getSessionVector(HOST, 'ses_merge', 'fake-8d');
  assert.equal(finalMean.source_count, 2);
  assertVectorClose(
    finalMean.vector,
    meanOf([vectorForText('other B'), vectorForText('a much longer text that wins the merge')]),
    'session mean after the re-embed',
  );
  assert.equal((await storage.semanticStats()).semantic_index_lag, 0, 'caught up again');

  // Case 1 of the same detector: the **same `storage_key`** written again with a
  // different text (the plain update path, not an identity merge). Its vector
  // must go too, and the mean must drop back to one part.
  await putParts(storage, [
    partDoc({
      id: 'prt_b',
      text: 'other B but rewritten to a different sentence',
      session: 'ses_merge',
    }),
  ]);
  assert.equal(
    await storage.getPartVector(HOST, 'prt_b', 'fake-8d'),
    undefined,
    'a same-key text rewrite also invalidates the vector',
  );
  const afterRewrite = await storage.getSessionVector(HOST, 'ses_merge', 'fake-8d');
  assert.equal(afterRewrite.source_count, 1, 'only the untouched part is still averaged');
  await storage.close();

  // A **non-changing** merge (a shorter incoming text: `>=` keeps the stored
  // one) must not invalidate, and a merge that leaves the text alone must not
  // rewind the queue.
  const quiet = fakeProvider({ tokensPerCall: 1 });
  const second = await openStorage({
    semantic: { enabled: true, provider: quiet.provider, monthlyTokenBudget: 1_000_000 },
  });
  await putParts(second, [partDoc({ id: 'prt_q', text: 'the long original text' })]);
  await second.runSemanticBackfill({ maxBatches: 5 });
  const cursorBefore = second.semanticBackfillState.cursor;
  await commitParts(
    second,
    [partDoc({ id: 'prt_q2', text: 'short', message: 'msg_prt_q' })],
    HOST,
    9,
  );
  assert.ok(
    await second.getPartVector(HOST, 'prt_q', 'fake-8d'),
    'a shorter merge keeps the stored (longer) text, so its vector stays',
  );
  assert.equal(
    second.semanticBackfillState.cursor,
    cursorBefore,
    'no invalidation → the cursor is not rewound',
  );
  await second.close();
});

/* ======================================================================== *
 * 2. the queue is resumable (card ⑦)
 * ======================================================================== */

const bulkDocs = (count, session = 'ses_bulk') =>
  Array.from({ length: count }, (_, i) =>
    partDoc({ id: `prt_bulk_${i}`, text: `bulk text ${i}`, session }),
  );

test('queue: maxBatches=1 walks ≤500 rows, a reopen continues from the cursor, the set equals a one-shot run', async () => {
  const oneShotPath = freshPath();
  const oneShot = await openStorage({
    file: oneShotPath,
    semantic: {
      enabled: true,
      provider: fakeProvider({ tokensPerCall: 1 }).provider,
      monthlyTokenBudget: 1_000_000,
    },
  });
  await putParts(oneShot, bulkDocs(1200));
  const whole = await oneShot.runSemanticBackfill({ maxBatches: 100 });
  assert.equal(whole.embedded, 1200, 'one run embedded every part');
  assert.equal(whole.done, true);
  const reference = new Map();
  for (let i = 0; i < 1200; i += 1) {
    const row = await oneShot.getPartVector(HOST, `prt_bulk_${i}`, 'fake-8d');
    reference.set(
      `prt_bulk_${i}`,
      Buffer.from(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength).toString('hex'),
    );
  }
  await oneShot.close();

  const resumedPath = freshPath();
  const fake = fakeProvider({ tokensPerCall: 1 });
  const resumed = await openStorage({
    file: resumedPath,
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1_000_000 },
  });
  await putParts(resumed, bulkDocs(1200));

  const firstTick = await resumed.runSemanticBackfill({ maxBatches: 1 });
  assert.equal(firstTick.embedded, 500, 'one batch is 500 parts');
  assert.equal(firstTick.batches, 1);
  assert.equal(firstTick.done, false, 'a bounded tick is not done');
  const walked = Number(
    (
      await resumed.executor.get('SELECT count(*) AS n FROM parts WHERE rowid <= ?', [
        firstTick.cursor,
      ])
    ).n,
  );
  assert.ok(walked <= 500, `one batch advanced at most 500 rows (advanced ${walked})`);
  const lagAfterOne = (await resumed.semanticStats()).semantic_index_lag;
  assert.equal(lagAfterOne, 1200 - walked, 'lag = total − cursor-visited rows');
  await resumed.close();

  // A new instance reads `semantic_backfill_cursor` from `meta` at open.
  const fake2 = fakeProvider({ tokensPerCall: 1 });
  const reopened = await openStorage({
    file: resumedPath,
    semantic: { enabled: true, provider: fake2.provider, monthlyTokenBudget: 1_000_000 },
  });
  assert.equal(
    reopened.semanticBackfillState.cursor,
    firstTick.cursor,
    'the reopened instance resumes at the persisted cursor',
  );
  const rest = await reopened.runSemanticBackfill({ maxBatches: 100 });
  assert.equal(rest.embedded, 1200 - walked, 'only the unwalked rows were embedded');
  assert.equal(fake2.calls.texts, 1200 - walked, 'the provider never saw the first batch again');
  assert.equal((await reopened.semanticStats()).semantic_index_lag, 0, 'caught up → lag 0');

  // The final vectors are byte-identical to the one-shot run's.
  for (let i = 0; i < 1200; i += 1) {
    const row = await reopened.getPartVector(HOST, `prt_bulk_${i}`, 'fake-8d');
    const hex = Buffer.from(
      row.vector.buffer,
      row.vector.byteOffset,
      row.vector.byteLength,
    ).toString('hex');
    assert.equal(hex, reference.get(`prt_bulk_${i}`), `prt_bulk_${i} equals the one-shot vector`);
  }
  await reopened.close();
});

/* ======================================================================== *
 * 3. pause / resume (card ⑦)
 * ======================================================================== */

test('pause: a paused tick calls no provider; resume continues; hybrid still uses stored vectors', async () => {
  const fake = fakeProvider({ tokensPerCall: 1 });
  const storage = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 1_000_000 },
  });
  // A keyword-searchable part, indexed and embedded, then a second one left
  // pending. The first gives hybrid something to rank during the pause.
  await putParts(storage, [
    partDoc({ id: 'prt_live', text: 'quantum entanglement explained', session: 'ses_pause' }),
    partDoc({
      id: 'prt_pending',
      text: 'pending text still missing a vector',
      session: 'ses_pause',
    }),
  ]);
  const seeded = await storage.runSemanticBackfill({ maxBatches: 5 });
  assert.equal(seeded.embedded, 2);
  await waitIdle(storage);

  storage.pauseSemanticIndex('user');
  assert.equal(storage.semanticBackfillState.paused, true);
  const callsBefore = fake.calls.n;
  const pausedTick = await storage.runSemanticBackfill({ maxBatches: 5 });
  assert.equal(pausedTick.embedded, 0, 'a paused queue embeds nothing');
  assert.equal(pausedTick.paused_reason, 'user');
  assert.equal(fake.calls.n, callsBefore, 'the provider is not called while paused');
  assert.equal(
    (await storage.semanticStats()).semantic_disabled_reason,
    'paused:user',
    'the gauge names the pause',
  );

  // A hybrid query during the pause still uses the vectors already stored: it
  // is **fused**, not degraded (a paused queue is not a degraded query).
  const page = await view(storage).search({ text: 'entanglement', mode: 'hybrid', limit: 5 });
  assert.equal(page.status, 'ok');
  assert.equal(page.hybrid, true, 'hybrid fused');
  assert.equal(page.degraded, undefined, 'a paused queue does not degrade a query');
  assert.ok(
    page.items.some((hit) => hit.partId === 'prt_live'),
    'the stored vector ranked',
  );

  storage.resumeSemanticIndex();
  assert.equal(storage.semanticBackfillState.paused, false);
  // Add a new part and drain explicitly (the test never starts the timer).
  await putParts(storage, [
    partDoc({ id: 'prt_after', text: 'written after the resume', session: 'ses_pause' }),
  ]);
  const resumed = await storage.runSemanticBackfill({ maxBatches: 5 });
  assert.ok(resumed.embedded >= 1, 'resume continues the queue');
  assert.ok(fake.calls.n > callsBefore, 'the provider is called again after resume');
  await storage.close();
});

/* ======================================================================== *
 * 4. budget pause (card ⑦)
 * ======================================================================== */

test('budget: exhausting the month pauses at reason=budget, keeps the cursor, and next month resumes from it', async () => {
  const fake = fakeProvider({ tokensPerCall: 60 });
  const storage = await openStorage({
    semantic: { enabled: true, provider: fake.provider, monthlyTokenBudget: 100 },
  });
  await putParts(storage, bulkDocs(1200));

  const tick = await storage.runSemanticBackfill({ maxBatches: 20 });
  assert.equal(tick.embedded, 500, 'one paid batch before the projection crosses 100');
  assert.equal(tick.paused_reason, 'budget', 'the queue paused itself');
  assert.equal(storage.semanticBackfillState.paused_reason, 'budget');
  const cursorAtPause = storage.semanticBackfillState.cursor;
  assert.ok(cursorAtPause > 0, 'the cursor moved over the committed batch');
  const stats = await storage.semanticStats();
  assert.equal(stats.semantic_disabled_reason, 'budget', 'the gauge says budget');
  assert.equal(stats.embed_tokens_month, 60, 'this month’s spend');

  // Further ticks in the same month do nothing and cannot move the cursor.
  const again = await storage.runSemanticBackfill({ maxBatches: 20 });
  assert.equal(again.embedded, 0);
  assert.equal(storage.semanticBackfillState.cursor, cursorAtPause, 'cursor is preserved');

  // The month rolls: the queue lifts its own budget pause and continues at the
  // same row instead of re-paying for the first batch.
  clock = '2027-01-05T00:00:00.000Z';
  const after = await storage.runSemanticBackfill({ maxBatches: 20 });
  assert.ok(after.embedded > 0, 'the next month can embed again');
  assert.ok(
    storage.semanticBackfillState.cursor > cursorAtPause,
    'the cursor continued forward, it did not restart',
  );
  // The new month also has a ceiling (100), so one more 60-token batch spends it
  // and the queue pauses again — the point is that it *resumed* and continued.
  assert.equal(storage.semanticBackfillState.paused_reason, 'budget');
  const afterStats = await storage.semanticStats();
  assert.equal(afterStats.embed_tokens_month, 60, 'the monthly counter restarted');
  await storage.close();
});

/* ======================================================================== *
 * 5. the four gauges (card ⑧)
 * ======================================================================== */

test('gauges: lag falls with the cursor, failures +1 on a provider throw, disabled_reason tracks the page', async () => {
  // (a) nothing to do: no parts → lag 0, semantic off → 'disabled'.
  const off = await openStorage();
  const offStats = await off.semanticStats();
  assert.equal(offStats.semantic_index_lag, 0, 'no parts → lag 0');
  assert.equal(offStats.semantic_disabled_reason, 'disabled', 'default build');
  assert.equal(offStats.embed_tokens_month, 0);
  assert.equal(offStats.embed_failures_total, 0);
  await off.close();

  // (b) lag falls as the cursor moves.
  const lagStore = await openStorage({
    semantic: {
      enabled: true,
      provider: fakeProvider({ tokensPerCall: 1 }).provider,
      monthlyTokenBudget: 1_000_000,
    },
  });
  await putParts(lagStore, bulkDocs(900));
  const lag0 = (await lagStore.semanticStats()).semantic_index_lag;
  assert.equal(lag0, 900);
  await lagStore.runSemanticBackfill({ maxBatches: 1 });
  const lag1 = (await lagStore.semanticStats()).semantic_index_lag;
  assert.ok(lag1 < lag0, `lag fell (${lag0} → ${lag1})`);
  await lagStore.runSemanticBackfill({ maxBatches: 10 });
  assert.equal((await lagStore.semanticStats()).semantic_index_lag, 0, 'lag reaches 0 at the tail');
  await lagStore.close();

  // (c) a provider throw is counted, and the state is 'offline'.
  const broken = fakeProvider({ throwOnCall: true });
  const failing = await openStorage({
    semantic: { enabled: true, provider: broken.provider, monthlyTokenBudget: 1_000_000 },
  });
  await putParts(failing, [partDoc({ id: 'prt_fail', text: 'a text the provider will fail on' })]);
  const failedTick = await failing.runSemanticBackfill({ maxBatches: 3 });
  assert.equal(failedTick.embedded, 0);
  assert.equal(failedTick.failures, 1, 'one provider throw observed by the tick');
  assert.equal((await failing.semanticStats()).embed_failures_total, 1, 'and counted once');
  assert.equal(
    (await failing.semanticStats()).semantic_disabled_reason,
    'offline',
    'the gauge says offline',
  );
  // The cursor did not move past the page: the row is retried, not skipped.
  assert.equal(storageCursor(failing), 0, 'a failed provider batch does not advance the cursor');
  await failing.close();

  // (d) `no-vectors` and `dim-mismatch` agree with the degraded page.
  const recall = fakeProvider({ tokensPerCall: 1 });
  const gauge = await openStorage({
    semantic: { enabled: true, provider: recall.provider, monthlyTokenBudget: 1_000_000 },
  });
  await putParts(gauge, [partDoc({ id: 'prt_g', text: 'gauge text for hybrid search' })]);
  await waitIdle(gauge);
  const noVectors = await view(gauge).search({ text: 'gauge', mode: 'hybrid' });
  assert.equal(noVectors.degraded?.reason, 'no-vectors');
  assert.equal((await gauge.semanticStats()).semantic_disabled_reason, 'no-vectors');

  // A vector at another dimension under the provider's model name: nothing can
  // be ranked, so the page says `dim-mismatch` and so does the gauge.
  await gauge.setPartVector(HOST, 'prt_g', 'ses_bf', 'fake-8d', new Float32Array(4).fill(0.5));
  const mismatch = await view(gauge).search({ text: 'gauge', mode: 'hybrid' });
  assert.equal(mismatch.degraded?.reason, 'dim-mismatch');
  assert.equal((await gauge.semanticStats()).semantic_disabled_reason, 'dim-mismatch');
  await gauge.close();
});

/** The queue's in-memory cursor (the gauge read used by the offline case). */
function storageCursor(storage) {
  return storage.semanticBackfillState.cursor;
}

/* ======================================================================== *
 * 6. the disclosure copy (card ⑤)
 * ======================================================================== */

test('disclosure: zh/en both keep body text → model service, and neither is a euphemism', () => {
  const { zh, en } = SEMANTIC_PRIVACY_DISCLOSURE;
  assert.equal(typeof zh, 'string');
  assert.equal(typeof en, 'string');
  // zh: the two facts the card requires, and no "improve experience" escape.
  assert.match(zh, /正文/, 'zh names the conversation body text');
  assert.match(zh, /模型服务/, 'zh names the model service');
  assert.match(zh, /向量/, 'zh says what is generated');
  assert.doesNotMatch(zh, /改善体验|提升体验/, 'zh is not a euphemism');
  // en: the same two facts.
  assert.match(en, /message text/i, 'en names the conversation body text');
  assert.match(en, /model service/i, 'en names the model service');
  assert.match(en, /embeddings?/i, 'en says what is generated');
  assert.doesNotMatch(en, /improve your experience/i, 'en is not a euphemism');
  assert.notEqual(zh, en, 'two reviewed strings, not one copied twice');
});

/* ======================================================================== *
 * 7. the page query is a rowid range (supporting evidence for card ⑦)
 * ======================================================================== */

test('plan: the backfill page is a rowid range + PK probes, not a table scan', async () => {
  const storage = await openStorage({
    semantic: {
      enabled: true,
      provider: fakeProvider({ tokensPerCall: 1 }).provider,
      monthlyTokenBudget: 1_000_000,
    },
  });
  // The page SQL from `#semanticBackfillLoop`, verbatim.
  const plan = await storage.executor.all(
    'EXPLAIN QUERY PLAN SELECT p.rowid AS rid, p.host_id, p.storage_key, p.session_id, p.text FROM parts p ' +
      'LEFT JOIN part_vectors v ON v.storage_key = p.storage_key AND v.model = ? ' +
      "WHERE p.rowid > ? AND p.text IS NOT NULL AND p.text <> '' " +
      'AND v.storage_key IS NULL ORDER BY p.rowid LIMIT ?',
    ['fake-8d', 0, 500],
  );
  const detail = plan.map((row) => String(row.detail)).join(' | ');
  assert.doesNotMatch(detail, /\bSCAN p\b/, `the page does not scan parts (${detail})`);
  assert.match(
    detail,
    /SEARCH p USING INTEGER PRIMARY KEY \(rowid>\?\)/,
    `rowid range (${detail})`,
  );
  assert.match(
    detail,
    /sqlite_autoindex_part_vectors_1/,
    `the join is the part_vectors PK (${detail})`,
  );
  console.log(`\n  backfill page plan: ${detail}\n`);
  await storage.close();
});
