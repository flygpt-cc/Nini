#!/usr/bin/env node
/**
 * `T624` — deletion and reclamation: **after a delete, the data must actually
 * shrink**.
 *
 *   node packages/nini-client-data/scripts/retention.test.mjs
 *
 * The semantics this suite pins (they also live in
 * `src/application/retention.ts`, next to the code):
 *
 *   1. **A cascade is driven by a server deletion event.** `session.deleted` /
 *      `message.deleted` arrive as tombstone rows; their children go because an
 *      event said so.
 *   2. **No guessing cascade.** A child whose parent is absent is *not* evidence
 *      of a deletion — sync is out of order and "child first, parent later" is a
 *      normal intermediate state. Only the fallback (orphan + grace period +
 *      watermark) may delete, and only when **both** watermarks have passed:
 *      `updated_at` older than the retention **and** `applied_seq` leading the
 *      row's `server_seq` by `DELETED_ROWS_SEQ_LEAD` (4096).
 *   3. The executor is idempotent, batches at ≤500 rows, runs as its own
 *      segment, and can be killed and resumed without a repeat or a loss.
 *   4. The write path pays **zero** extra statements (T631 keeps its count) and
 *      D13 sends **one** statement when there is nothing to sweep.
 *
 * The acceptance lines of the card, in order:
 *
 *   1. 1,000 tombstoned parts → zero after the purge, and `loadSession` is still
 *      answered by `(host_id, session_id)` in the index — asserted as a query
 *      plan, not a stopwatch (T984): a sub-millisecond p95 measures the
 *      scheduler, a plan measures the read;
 *   2. out of order: a child written before its parent is never deleted by the
 *      purge; the watermark alone cannot delete it; the parent arriving makes it
 *      an ordinary live child;
 *   3. kill/resume: a purge stopped mid-cycle + a new instance resumes it, the
 *      final set equals the one-shot result (nothing deleted twice, nothing lost);
 *   4. cascades only via events, never via a missing parent;
 *   5. statement counts: write path unchanged, D13 clean = 1 statement then 0,
 *      purge batch ≤500 rows;
 *   6. dual watermark: time passed but `applied_seq` behind ⇒ keep; caught up ⇒
 *      delete;
 *   7. `pnpm -C packages/nini-client-data test` (this file included) is green.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

installWatchdog();

const outDir = buildPackageWithSqlite();
const { EventApplier, NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-retention-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);
const NOW = '2026-12-10T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_ret', user_id: 'usr_ret', account_key: 'ret00001' };
const HOST = 'host0';
/** Nine days ago: older than the 7-day default retention. */
const OLD = '2026-12-01T12:00:00.000Z';

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const live = new Set();
const track = (storage) => {
  live.add(storage);
  return storage;
};
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

/**
 * Count every statement the storage sends (transactions separately), and keep
 * the statements themselves.
 *
 * The replay is what lets a test assert **what the database was asked to do**
 * instead of how long it took (T984). A query plan and a statement list are the
 * same on an idle laptop and on a saturated CI runner; the p95 of a 0.9 ms call
 * is a coin flip between "the work" and "the OS scheduled us away". Recording in
 * the executor the storage really uses keeps the assertion about the SQL that
 * ships, not a copy of it kept in the test.
 */
function counting(inner) {
  const calls = { sql: 0, txn: 0 };
  const statements = [];
  const record = (sql, params) => {
    statements.push({ sql, params: [...(params ?? [])] });
  };
  return {
    calls,
    statements,
    reset: () => {
      calls.sql = 0;
      calls.txn = 0;
    },
    clearStatements: () => {
      statements.length = 0;
    },
    executor: {
      exec: (sql) => {
        calls.sql += 1;
        record(sql);
        return inner.exec(sql);
      },
      get: (sql, params) => {
        calls.sql += 1;
        record(sql, params);
        return inner.get(sql, params);
      },
      all: (sql, params) => {
        calls.sql += 1;
        record(sql, params);
        return inner.all(sql, params);
      },
      run: (sql, params) => {
        calls.sql += 1;
        record(sql, params);
        return inner.run(sql, params);
      },
      begin: () => {
        calls.txn += 1;
        return inner.begin();
      },
      commit: () => {
        calls.txn += 1;
        return inner.commit();
      },
      rollback: () => {
        calls.txn += 1;
        return inner.rollback();
      },
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, { timeout = 10_000, interval = 10, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(interval);
  }
}

async function waitIdle(storage) {
  return waitFor(
    async () => {
      const stats = await storage.searchIndexStats();
      const building = Number(
        (
          await storage.executor.get(
            "SELECT count(*) AS n FROM search_sessions WHERE status = 'building'",
          )
        ).n,
      );
      return stats.search_index_queued_sessions === 0 &&
        stats.search_index_lag_sessions === 0 &&
        building === 0
        ? stats
        : null;
    },
    { label: 'the indexer to drain' },
  );
}

const countRows = async (exec, sql, params = []) => Number((await exec.get(sql, params)).n);

async function openStorage({
  path: file = ':memory:',
  purge = {},
  maxSlots,
  searchIndex = {},
  searchReconcile = {},
} = {}) {
  const driver = new NodeSqlExecutor({ path: file });
  const counted = counting(driver);
  const storage = new SqliteStorage({
    executor: counted.executor,
    now,
    ...(maxSlots === undefined ? {} : { maxSlots }),
    searchIndex: { debounceMs: 0, yieldMs: 0, ...searchIndex },
    searchReconcile: { intervalMs: 600_000, ...searchReconcile },
    // The suite drives `runPurge()` itself; a background timer here would make
    // statement counts and "nothing changed" assertions racy.
    purge: { intervalMs: 0, ...purge },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  return {
    storage: track(storage),
    calls: counted.calls,
    reset: counted.reset,
    driver,
    statements: counted.statements,
    clearStatements: counted.clearStatements,
  };
}

/** A `parts` document. `deleted: 1` makes it a tombstone. */
function part({
  session,
  index,
  text,
  message = `msg_${session}_${index}`,
  updated = NOW,
  serverSeq = index + 1,
  deleted = 0,
}) {
  const id = `${session}:${index}`;
  return {
    id,
    message_id: message,
    session_id: session,
    type: 'text',
    text,
    created_at: updated,
    updated_at: updated,
    last_delta_seq: 0,
    account_id: 'acc_ret',
    rev: index + 1,
    server_seq: serverSeq,
    deleted,
  };
}

function message({ id, session, updated = NOW, serverSeq = 1, deleted = 0 }) {
  return {
    id,
    session_id: session,
    created_at: updated,
    updated_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: serverSeq,
    deleted,
  };
}

function session({ id, updated = NOW, serverSeq = 1, deleted = 0 }) {
  return {
    id,
    updated_at: updated,
    created_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: serverSeq,
    deleted,
  };
}

function favorite({ messageId, session, updated = OLD, serverSeq = 1 }) {
  return {
    message_id: messageId,
    session_id: session,
    created_at: updated,
    updated_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: serverSeq,
    deleted: 0,
  };
}

function queueItem({ id, session, updated = NOW, serverSeq = 1 }) {
  return {
    id,
    session_id: session,
    position: 0,
    updated_at: updated,
    created_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: serverSeq,
    deleted: 0,
  };
}

function turn({ messageId, session, updated = OLD, serverSeq = 1 }) {
  return {
    message_id: messageId,
    session_id: session,
    started_at: updated,
    updated_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: serverSeq,
    deleted: 0,
  };
}

function draft({ session, updated = NOW }) {
  return {
    session_id: session,
    body: 'draft',
    updated_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: 1,
    deleted: 0,
  };
}

function readCursor({ session, updated = NOW }) {
  return {
    session_id: session,
    message_id: null,
    offset: 0,
    updated_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: 1,
    deleted: 0,
  };
}

function scrollAnchor({ session, anchorKey, updated = NOW }) {
  return {
    anchor_key: anchorKey,
    session_id: session,
    message_id: null,
    offset: 0,
    updated_at: updated,
    account_id: 'acc_ret',
    rev: 1,
    server_seq: 1,
    deleted: 0,
  };
}

/**
 * The statements behind one `loadSession` call must be answered **by key**.
 *
 * Two things a stopwatch cannot tell apart but a plan can (T984):
 *
 *   * no statement may `SCAN` a business table (a lost index is a scan on every
 *     machine, at every clock speed);
 *   * the transcript read (`parts` / `messages`) must narrow by `session_id`
 *     **inside the index**. `parts_host_session` is `(host_id, session_id)`, so
 *     a query that only pinned `host_id` would still show `SEARCH` while reading
 *     the whole host partition — the exact wrong plan T628 measured at 402 ms
 *     against 0.5 ms on 120k rows.
 *
 * Returns the `parts` plan so the caller can print it as evidence.
 */
async function assertReadByKey(driver, statements, label) {
  let transcriptPlan;
  for (const { sql, params } of statements) {
    const plan = await driver.all(`EXPLAIN QUERY PLAN ${sql}`, params);
    const details = plan.map((row) => String(row.detail));
    assert.ok(details.length > 0, `${label}: no query plan for ${sql}`);
    const scans = details.filter((detail) => /\bSCAN\b/.test(detail));
    assert.equal(
      scans.length,
      0,
      `${label}: a table scan appeared (${scans.join('; ')}) for ${sql}`,
    );
    if (/\bFROM (parts|messages)\b/.test(sql)) {
      assert.ok(
        details.some((detail) => /session_id=/.test(detail)),
        `${label}: the transcript read must narrow by session_id inside the index, got: ${details.join(' | ')}`,
      );
    }
    if (/\bFROM parts\b/.test(sql)) transcriptPlan = details.join(' | ');
  }
  assert.ok(transcriptPlan !== undefined, `${label}: loadSession never read parts`);
  return transcriptPlan;
}

/* ======================================== 1. 1,000 tombstones → zero rows */

test('deleted: 1,000 tombstoned parts are physically gone, and loadSession still reads by key', async () => {
  const { storage, driver, statements, clearStatements } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  // 1,000 tombstones (10 days old, seq 1..1000) plus 200 live rows in another
  // session, so the index keeps something to prove the FTS side is selective.
  await view.put(
    'parts',
    Array.from({ length: 1000 }, (_, i) =>
      part({ session: 'ses_gone', index: i, text: `已删除正文 ${i}`, updated: OLD, deleted: 1 }),
    ),
  );
  await view.put(
    'parts',
    Array.from({ length: 200 }, (_, i) =>
      part({ session: 'ses_live', index: i, text: `保留正文 ${i}` }),
    ),
  );
  await waitIdle(storage);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 1200);
  assert.ok(
    Number(
      (await exec.get("SELECT count(*) AS n FROM search_docs WHERE session_id = 'ses_gone'")).n,
    ) > 0,
    'the tombstones were indexed (the indexer does not know about tombstones) — the purge must clean that too',
  );

  // What "loadSession does not get slower" can mean without a stopwatch (T984):
  // the read is `parts` / `messages` by `(host_id, session_id)`, so its cost is
  // this session's 200 rows, not the 1,000 tombstones sharing the host. Assert
  // the plan while both are in the table — that is the state a scan would show
  // up in — and print it, because a plan is the same on an idle laptop and on a
  // saturated CI runner.
  clearStatements();
  const liveBefore = await view.loadSession('ses_live');
  const beforeStatements = [...statements];
  assert.equal(liveBefore.parts.length, 200, 'the live session reads its own 200 parts');
  const beforePlan = await assertReadByKey(driver, beforeStatements, 'with 1,200 rows');
  console.log(
    `  [deleted] loadSession('ses_live') with 1,200 rows: ${beforeStatements.length} statements — ${beforePlan}`,
  );

  // A tombstoned transcript reads as absent **before** the purge as well: the
  // rows arrive from SQL and are dropped in JS (`matchesQuery` filters
  // tombstones). Which is why the old `goneAfter <= goneBefore + 1` stopwatch
  // never compared "the session is gone" — both sides returned `undefined`; it
  // compared "the table shrank", which the row counts below state exactly.
  assert.equal(
    await view.loadSession('ses_gone'),
    undefined,
    'a tombstoned transcript reads as absent (deleted rows are filtered in JS, not in SQL)',
  );

  // The second watermark: the local stream has long passed these rows.
  await view.setCursor({ applied_seq: 20_000 });
  const result = await storage.runPurge(HOST, { maxBatches: 64 });
  assert.equal(result.purged.parts, 1000, 'every tombstone is gone');
  assert.equal(result.cascaded.parts, 0, 'own tombstone, not an event cascade');
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM parts'),
    200,
    'only the live rows remain',
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM search_docs WHERE session_id = 'ses_gone'"),
    0,
    'their ledger rows went with them',
  );
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM parts_fts'),
    200,
    'and their postings left parts_fts — a delete must shrink the trigram file too',
  );
  const stats = storage.purgeStats();
  assert.equal(stats.deleted_rows_purged_total.parts, 1000);
  assert.equal(stats.purge_lag, 0, 'drained: nothing left for the next run');

  // The purge marked both sessions dirty (their ledger rows changed); let the
  // indexer finish before reading, or the read would be racing the indexer.
  await waitIdle(storage);
  clearStatements();
  const liveAfter = await view.loadSession('ses_live');
  const afterStatements = [...statements];
  assert.equal(liveAfter.parts.length, 200, 'the same 200 parts are still there after the purge');
  // T990: we guard **count and set, not order** — a future legitimate reorder of
  // the `messages`/`parts` queries must not turn this red, while an extra or
  // missing hop (a per-part lookup / N+1) still must. Compare the sorted
  // multiset of full statement signatures (SQL + bound params), not the raw
  // order-sensitive SQL list.
  const statementSignature = (statement) => JSON.stringify([statement.sql, statement.params ?? null]);
  const beforeSignatures = beforeStatements.map(statementSignature).sort();
  const afterSignatures = afterStatements.map(statementSignature).sort();
  const sameStatements =
    afterSignatures.length === beforeSignatures.length &&
    afterSignatures.every((signature, index) => signature === beforeSignatures[index]);
  assert.ok(
    sameStatements,
    '不要删这条断言，先看注释（T990）：one loadSession must send the same COUNT and SET of statements ' +
      '(sql + params) before and after the purge — order does not matter, an extra/missing hop does. ' +
      `\n  before(${beforeSignatures.length})=${JSON.stringify(beforeSignatures)}` +
      `\n  after(${afterSignatures.length})=${JSON.stringify(afterSignatures)}`,
  );
  const afterPlan = await assertReadByKey(driver, afterStatements, 'with 200 rows');
  console.log(
    `  [deleted] loadSession('ses_live') with 200 rows:   ${afterStatements.length} statements — ${afterPlan}`,
  );

  // "The purged session got cheaper, never dearer" is a physical fact, not a
  // duration: there is nothing left for a read to find.
  assert.equal(await view.loadSession('ses_gone'), undefined, 'a purged session reads as absent');
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_gone'"),
    0,
    'not one row of the deleted session survives for a read to touch',
  );
  await storage.close();
});

/* ================================ 2. out of order: child before parent */

test('deleted: a child that arrived before its parent is never purged (no guessing cascade)', async () => {
  const { storage } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  // A favourite of a message that has not arrived yet, and no deletion event.
  // Young row + a huge seq watermark: only the time watermark can protect it.
  await view.put('favorites', [
    favorite({ messageId: 'msg_late', session: 'ses_late', updated: NOW }),
  ]);
  await view.setCursor({ applied_seq: 1_000_000 });
  await storage.runPurge(HOST, { maxBatches: 32 });
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM favorites'),
    1,
    'young orphan: kept',
  );

  // The watermark alone is not a licence either: an old row whose own seq the
  // local stream has not led by the full 4,096 sequences must stay (the parent
  // may still be in flight — this is the "out of order" case, not an orphan).
  await view.put('favorites', [
    favorite({ messageId: 'msg_inflight', session: 'ses_late', updated: OLD, serverSeq: 9000 }),
  ]);
  await view.setCursor({ applied_seq: 9_100 });
  await storage.runPurge(HOST, { maxBatches: 32 });
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM favorites WHERE message_id = 'msg_inflight'"),
    1,
    'applied_seq 9100 is not 4096 past seq 9000: keep',
  );

  // The parent arrives: the row is an ordinary live child, for ever.
  await view.put('messages', [message({ id: 'msg_inflight', session: 'ses_late' })]);
  await view.put('messages', [message({ id: 'msg_late', session: 'ses_late' })]);
  await storage.runPurge(HOST, { maxBatches: 32 });
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM favorites'),
    2,
    'live parents: kept',
  );
  assert.equal(storage.purgeStats().orphan_rows_total.favorites, 0, 'no orphan was ever deleted');

  // Control: the fallback path does work when both watermarks have passed — the
  // assertions above are not vacuous.
  await view.put('favorites', [
    favorite({ messageId: 'msg_orphan', session: 'ses_late', updated: OLD, serverSeq: 9000 }),
  ]);
  await view.setCursor({ applied_seq: 20_000 });
  await storage.runPurge(HOST, { maxBatches: 32 });
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM favorites WHERE message_id = 'msg_orphan'"),
    0,
    'orphan + grace + watermark ⇒ deleted',
  );
  assert.equal(storage.purgeStats().orphan_rows_total.favorites, 1);
  await storage.close();
});

/* ============================================= 3. kill mid-purge, resume */

test('deleted: a purge killed mid-cycle resumes without a repeat or a loss', async () => {
  const file = freshPath();
  const first = await openStorage({ path: file });
  const rows = Array.from({ length: 1200 }, (_, i) =>
    part({ session: 'ses_kill', index: i, text: `中断清理正文 ${i}`, updated: OLD, deleted: 1 }),
  );
  await first.storage.for(HOST).put('parts', rows);
  await first.storage.for(HOST).setCursor({ applied_seq: 20_000 });
  const partial = await first.storage.runPurge(HOST, { maxBatches: 1 });
  assert.equal(partial.purged.parts, 500, 'one batch = at most 500 rows');
  assert.ok(partial.lag > 0, 'the cycle is open: that is what purge_lag reports');
  assert.equal(first.storage.purgeStats().purge_paused_reason, 'budget-exhausted');
  // No `close()`-time flush: this is the process dying between two batches.
  const before = await countRows(first.storage.executor, 'SELECT count(*) AS n FROM parts');
  assert.equal(before, 700);
  await first.storage.close();

  const second = await openStorage({ path: file });
  const view = second.storage.for(HOST);
  await view.setCursor({ applied_seq: 20_000 });
  const runs = [];
  for (let i = 0; i < 20; i += 1) {
    const result = await second.storage.runPurge(HOST, { maxBatches: 1 });
    runs.push(result.purged.parts);
    if (result.purged.parts === 0) break;
  }
  assert.ok(
    runs.every((n) => n <= 500),
    `every batch is ≤500 rows (${runs.join(', ')})`,
  );
  const total = runs.reduce((sum, n) => sum + n, 0);
  assert.equal(
    total,
    700,
    'the resumed runs deleted exactly the 700 that were left — no repeat, no loss',
  );
  assert.equal(
    await countRows(second.storage.executor, 'SELECT count(*) AS n FROM parts'),
    0,
    'the final set equals the one-shot result: empty',
  );
  await second.storage.close();
});

/* ===================================== 4. cascade only via a delete event */

test('deleted: session.deleted and message.deleted cascade their children; a missing parent does not', async () => {
  const { storage } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  // Children of a session that will be deleted. They are *young* (NOW), so only
  // the event path — not the orphan fallback — can remove them.
  await view.put('queue_items', [queueItem({ id: 'q1', session: 'ses_del' })]);
  await view.put('drafts', [draft({ session: 'ses_del' })]);
  await view.put('read_cursors', [readCursor({ session: 'ses_del' })]);
  await view.put('scroll_anchors', [scrollAnchor({ session: 'ses_del', anchorKey: 'anchor-1' })]);
  // A child of a session that gets NO event: it must survive the same run.
  await view.put('queue_items', [queueItem({ id: 'q2', session: 'ses_other' })]);
  // A favourite of a message that will be tombstoned by an event.
  await view.put('favorites', [favorite({ messageId: 'msg_del', session: 'ses_del' })]);
  await view.put('turns', [turn({ messageId: 'msg_del', session: 'ses_del' })]);

  // The two deletion events, projected exactly as the wire produces them
  // (`event-apply.ts` → `commitEvents`), not hand-written mutations: this is the
  // path a real `session.deleted` / `message.deleted` takes.
  const applier = new EventApplier({ host: HOST, accountId: 'acc_ret', now });
  const sessionEvent = applier.push({
    v: 1,
    seq: 1,
    type: 'session.deleted',
    session: 'ses_del',
    data: { session_id: 'ses_del' },
  });
  const messageEvent = applier.push({
    v: 1,
    seq: 2,
    type: 'message.deleted',
    session: 'ses_del',
    data: { message_id: 'msg_del' },
  });
  assert.equal(sessionEvent.kind, 'applied');
  assert.equal(messageEvent.kind, 'applied');
  assert.equal(messageEvent.mutations[0].doc.deleted, 1, 'message.deleted projects a tombstone');
  await view.commitEvents([...sessionEvent.mutations, ...messageEvent.mutations], 2);

  const result = await storage.runPurge(HOST, { maxBatches: 64 });
  assert.equal(result.cascaded.queue_items, 1, 'queue_items of the deleted session');
  assert.equal(result.cascaded.drafts, 1);
  assert.equal(result.cascaded.read_cursors, 1);
  assert.equal(result.cascaded.scroll_anchors, 1, 'its session lives in `doc`, matched exactly');
  assert.equal(result.cascaded.favorites, 1, 'favourites of the deleted message');
  assert.equal(result.cascaded.turns, 1);
  for (const [store, column] of [
    ['drafts', 'session_id'],
    ['read_cursors', 'session_id'],
    ['scroll_anchors', 'anchor_key'],
  ]) {
    assert.equal(
      await countRows(
        exec,
        `SELECT count(*) AS n FROM ${store} WHERE ${column} IN ('ses_del', 'anchor-1')`,
      ),
      0,
      `${store} children are gone`,
    );
  }
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM favorites'), 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM turns'), 0);
  assert.equal(
    await countRows(exec, 'SELECT count(*) AS n FROM queue_items'),
    1,
    'the session with no event kept its child — a live parent is never a cascade',
  );

  // A parent that is absent with **no event at all** is not a deletion: the row
  // stays inside the grace period (and would need both watermarks anyway).
  await view.put('queue_items', [queueItem({ id: 'q3', session: 'ses_never_existed' })]);
  await storage.runPurge(HOST, { maxBatches: 64 });
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM queue_items WHERE id = 'q3'"),
    1,
    'no event ⇒ no cascade; the orphan fallback still has two watermarks to wait for',
  );
  await storage.close();
});

/* ==================================================== 5. statement counts */

test('deleted: the write path is unchanged, D13 clean is one statement then zero, batches are ≤500', async () => {
  const { storage, calls, reset } = await openStorage();
  const view = storage.for(HOST);

  await view.put('parts', [part({ session: 'ses_warm', index: 0, text: '预热' })]);
  reset();
  await view.put('parts', [part({ session: 'ses_warm', index: 1, text: '普通写入' })]);
  const plain = { sql: calls.sql, txn: calls.txn };
  reset();
  await view.put('parts', [part({ session: 'ses_warm', index: 2, text: '墓碑写入', deleted: 1 })]);
  const tombstone = { sql: calls.sql, txn: calls.txn };
  assert.deepEqual(tombstone, plain, 'a tombstone `put` costs exactly what a live `put` costs');

  reset();
  await view.commitEvents(
    [{ op: 'put', store: 'sessions', key: 'ses_s', doc: session({ id: 'ses_s' }) }],
    5,
  );
  const sessionPut = { sql: calls.sql, txn: calls.txn };
  reset();
  await view.commitEvents(
    [{ op: 'put', store: 'sessions', key: 'ses_t', doc: session({ id: 'ses_t', deleted: 1 }) }],
    6,
  );
  const sessionTombstone = { sql: calls.sql, txn: calls.txn };
  assert.deepEqual(
    sessionTombstone,
    sessionPut,
    'recording a cascade hint is a `Set#add`, not a statement (T631/T624 §3)',
  );

  // D13 with nothing to sweep: one candidate probe, then the memo keeps it at 0.
  reset();
  const clean = await storage.runReconcileSweep();
  assert.equal(clean.candidates, 0, 'a live host is not a sweep candidate');
  assert.equal(calls.sql, 1, `a clean sweep is one statement (measured ${calls.sql})`);
  assert.ok(calls.sql <= 2, 'the card allows ≤2');
  reset();
  await storage.runReconcileSweep();
  assert.equal(calls.sql, 0, 'the memo turns "nothing changed" into zero statements');

  // And a purge run never deletes more than `maxBatches × 500` rows.
  await view.put(
    'parts',
    Array.from({ length: 1200 }, (_, i) =>
      part({ session: 'ses_cap', index: i, text: `批量正文 ${i}`, updated: OLD, deleted: 1 }),
    ),
  );
  await view.setCursor({ applied_seq: 20_000 });
  const one = await storage.runPurge(HOST, { maxBatches: 1 });
  assert.ok(one.purged.parts <= 500, `one batch deleted ${one.purged.parts} rows (≤500)`);
  await storage.close();
});

/* =================================================== 6. the dual watermark */

test('deleted: time passed but applied_seq behind is not enough; catching up is', async () => {
  const { storage } = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  await view.put('parts', [
    part({
      session: 'ses_wm',
      index: 0,
      text: '双水位正文',
      updated: OLD,
      serverSeq: 10_000,
      deleted: 1,
    }),
  ]);
  // Ten days old, but the local stream is only 1,000 sequences past the row:
  // the seq gate (10,000 + 4,096) is not met. The tombstone is still the local
  // evidence of a deletion this device has not finished reconciling.
  await view.setCursor({ applied_seq: 11_000 });
  await storage.runPurge(HOST, { maxBatches: 8 });
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 1, 'time alone: keep');

  // A non-live stream is reported, so "the purge is not retiring rows" is visible.
  await view.setCursor({ applied_seq: 11_000, mode: 'recovering' });
  await storage.runPurge(HOST, { maxBatches: 8 });
  assert.equal(
    storage.purgeStats().purge_paused_reason,
    'stream-lagging',
    'a recovering stream is the observable reason',
  );
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 1, 'still kept');

  await view.setCursor({ applied_seq: 20_000, mode: 'live' });
  await storage.runPurge(HOST, { maxBatches: 8 });
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM parts'), 0, 'caught up: deleted');
  assert.equal(storage.purgeStats().purge_paused_reason, null);
  await storage.close();
});

/* ============================================ 7. deleteHost ends at zero */

test('deleted: a completed deleteHost leaves no business row, no FTS row, no ledger row and no host row', async () => {
  const { storage } = await openStorage({ maxSlots: 2 });
  const view = storage.for(HOST);
  const exec = storage.executor;
  await view.put(
    'parts',
    Array.from({ length: 50 }, (_, i) =>
      part({ session: 'ses_host', index: i, text: `宿主正文 ${i}` }),
    ),
  );
  await view.put('favorites', [favorite({ messageId: 'msg_host', session: 'ses_host' })]);
  await waitIdle(storage);
  assert.ok(Number((await exec.get('SELECT count(*) AS n FROM parts_fts')).n) > 0);

  const outcome = await storage.deleteHost(HOST);
  assert.equal(outcome.searchCleanup, undefined, 'the slot sweep finished inline');
  for (const table of [
    'parts',
    'parts_fts',
    'search_docs',
    'search_sessions',
    'search_dirty',
    'search_slots',
    'hosts',
  ]) {
    assert.equal(
      await countRows(exec, `SELECT count(*) AS n FROM ${table}`),
      0,
      `${table} is empty`,
    );
  }
  await storage.close();
});
