#!/usr/bin/env node
/**
 * T579 follow-up — **the agent row's own local-FTS test** (no inference).
 *
 *   node packages/nini-client-data/scripts/agent-fts.test.mjs
 *
 * T579 shipped 「Agent 打开的会话落本地库」, and the acceptance line 「本地
 * FTS 可搜」 was *inferred*: an agent row is an ordinary `sessions` row in
 * `host0` with an ordinary transcript, and the indexer reads `parts` — so the
 * coverage was assumed, never exercised. This file exercises it end to end, on
 * the production `onDemand` scope the Web end actually opens, and records the
 * three facts the inference relied on:
 *
 *   1. **the write path dirties the session and the indexer indexes it.**
 *      `writeSession()` materialises `messages`/`parts` through
 *      `HostStorage.put` → `SqliteStorage#put` → `#markDirty` + `notify`
 *      (`src/infrastructure/storage-sqlite.ts:3612`), and the indexer rebuilds
 *      the session from those rows (`search-indexer.ts#buildSession` §932).
 *      A hit is therefore evidence of the *index*, not of a scan.
 *   2. **`local_state` is not an index input.** It lives on the session
 *      document; the indexer reads `parts` by `session_id`, so a `replicas` row
 *      is searchable exactly like a `live` one (`markReplicas` writes only
 *      `sessions`, i.e. it does not even dirty the session).
 *   3. **`truncated` is a body fact, not an index fact.** Only the parts that
 *      were back-filled exist, so only they are searchable. This is *consistent*
 *      with the copy banner (「更早的历史本机取不到」): the test asserts the
 *      stored part hits **and** that the never-fetched text returns nothing —
 *      the file never claims the missing history is on the device.
 *
 * Every assertion reads the index directly (`search_docs`, `search_sessions`,
 * `search_dirty`) as well as through `layer.search()`, so "it matched" cannot
 * be explained by the on-demand `LIKE` fallback (`degraded_scan`).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackageWithSqlite, loadSqlitePackage } from './_build-sqlite.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackageWithSqlite();
const { HOST0, NodeSqlExecutor, SqliteStorage, createLocalWebLayer, isNonCoreAgentRow } =
  await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-agent-fts-'));
let fileCounter = 0;
const freshPath = () => path.join(tmp, `db-${(fileCounter += 1)}.db`);

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * A **past** instant on purpose: the indexer's debounce reads
 * `clock.now() - marked_at`, so a fixture stamped in the future re-arms the
 * queue forever (`now - marked_at < 0 < debounce`) and the drain never ends.
 */
const NOW = '2026-12-01T09:00:00.000Z';
const scope = { server_id: 'srv_agent_fts', user_id: 'usr_agent_fts', account_key: 'agt00001' };
/** A non-core agent profile id (the ADR's `doc.agent`, not a transport). */
const AGENT = 'opencode';
const agentClasses = () => ({ nonCore: new Set([AGENT]) });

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

/**
 * A layer over a **real** SQLite storage at the Web end's scope (`onDemand`,
 * the one `apps/web/src/lib/localBoot.ts:916` opens). The layer is what T579
 * writes through — `writeSession()` / `markReplicas()` — so the test drives the
 * same call the console does, not `put('parts')` by hand.
 */
async function openLayer({ searchScope = 'onDemand', searchIndex = {} } = {}) {
  const driver = new NodeSqlExecutor({ path: freshPath() });
  const storage = new SqliteStorage({
    executor: driver,
    now: () => NOW,
    searchScope,
    searchIndex: { debounceMs: 0, yieldMs: 0, ...searchIndex },
    onClose: () => driver.close(),
  });
  const layer = createLocalWebLayer({
    scope,
    storage: () => storage,
    nowIso: () => NOW,
    now: () => Date.parse(NOW),
    agentClasses,
  });
  await layer.open();
  return { layer, storage, db: storage.executor };
}

/** Nothing queued, nothing dirty, nothing mid-build — the index is settled. */
async function waitIdle(storage) {
  const db = storage.executor;
  return waitFor(
    async () => {
      const stats = await storage.searchIndexStats();
      const building = Number(
        (await db.get("SELECT count(*) AS n FROM search_sessions WHERE status = 'building'")).n,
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

let seq = 0;

/** A session row as the console's back-fill writes it (`agent` = profile id). */
function sessionRow(id, overrides = {}) {
  seq += 1;
  return {
    id,
    title: `会话 ${id}`,
    agent: AGENT,
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
    account_id: 'acc_agent_fts',
    rev: seq,
    server_seq: seq,
    deleted: 0,
    ...overrides,
  };
}

/** One text part (unique `message_id` per part, so identities never merge). */
function textPart({ session, message, part, text }) {
  seq += 1;
  return {
    id: part,
    message_id: message,
    session_id: session,
    type: 'text',
    text,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_agent_fts',
    rev: seq,
    server_seq: seq,
    deleted: 0,
  };
}

/** The index rows a session owns — the only proof that the FTS, not a scan, hit. */
async function indexedRows(db, sessionId) {
  const docs = await db.get(
    'SELECT count(*) AS n FROM search_docs WHERE host_id = ? AND session_id = ?',
    [String(HOST0), sessionId],
  );
  const ledger = await db.get(
    'SELECT status, fts_rows FROM search_sessions WHERE host_id = ? AND session_id = ?',
    [String(HOST0), sessionId],
  );
  const dirty = await db.get(
    'SELECT count(*) AS n FROM search_dirty WHERE host_id = ? AND session_id = ?',
    [String(HOST0), sessionId],
  );
  return {
    docs: Number(docs?.n ?? 0),
    status: ledger === undefined ? null : String(ledger.status),
    ftsRows: Number(ledger?.fts_rows ?? 0),
    dirty: Number(dirty?.n ?? 0),
  };
}

const sessionIds = (page) => page.items.map((item) => item.sessionId);

/* ========================================================================= *
 * 1. Agent body → keyword hit (fact 1)
 * ========================================================================= */

test('agent 行：writeSession 的正文进本地 FTS，keyword 查询命中（不是降级扫描）', async () => {
  const { layer, storage, db } = await openLayer();
  const SESSION = 'ses_agent_open_1';
  const PHRASE = '代理打开的会话正文会进本地索引';

  // The row the console holds for a session it opened **through an agent**.
  assert.equal(
    isNonCoreAgentRow(sessionRow(SESSION), agentClasses()),
    true,
    'the row under test must be an agent row by the ADR predicate, not by a comment',
  );

  const written = await layer.writeSession({
    session: sessionRow(SESSION),
    messages: [
      { id: 'msg_a1', session_id: SESSION, role: 'assistant', created_at: NOW, updated_at: NOW },
    ],
    parts: [textPart({ session: SESSION, message: 'msg_a1', part: `${SESSION}:0`, text: PHRASE })],
  });
  assert.equal(written, 3, 'session + message + part all materialised');

  await waitIdle(storage);

  const rows = await indexedRows(db, SESSION);
  assert.equal(rows.docs, 1, 'the agent part owns an FTS row (search_docs), not a scan candidate');
  assert.equal(rows.status, 'indexed', 'the ledger says the session finished building');
  assert.equal(rows.ftsRows, 1);
  assert.equal(rows.dirty, 0, 'the dirty mark was cleared by the rebuild');

  const page = await layer.search({ text: '代理打开的会话正文' });
  assert.equal(page.status, 'ok');
  assert.deepEqual(sessionIds(page), [SESSION], 'the agent session is the hit');
  assert.equal(
    page.degraded_scan,
    undefined,
    'nothing was over budget, so the answer must come from the index, not the LIKE fallback',
  );
  assert.equal(page.items[0].partId, `${SESSION}:0`);

  await layer.close();
});

/* ========================================================================= *
 * 2. `replicas` row → still searchable (fact 2)
 * ========================================================================= */

test('replicas 行：local_state 不是索引输入，副本正文同样可搜', async () => {
  const { layer, storage, db } = await openLayer();
  const SESSION = 'ses_agent_replica_1';
  const PHRASE = '本机副本里的工具输出仍然可以检索';

  await layer.writeSession({
    session: sessionRow(SESSION),
    messages: [
      { id: 'msg_r1', session_id: SESSION, role: 'assistant', created_at: NOW, updated_at: NOW },
    ],
    parts: [textPart({ session: SESSION, message: 'msg_r1', part: `${SESSION}:0`, text: PHRASE })],
  });
  await waitIdle(storage);

  // The authority stopped listing it: the console's one downgrade (`markReplicas`).
  const moved = await layer.markReplicas([{ id: SESSION, last_seen_at: NOW }]);
  assert.equal(moved, 1, 'a row with a body is the only thing markReplicas may turn into a copy');
  const [row] = await layer.readSessions();
  assert.equal(row.local_state, 'replicas', 'the row is a copy from here on');

  // `markReplicas` writes `sessions` only, so the transcript was never re-dirtied…
  const before = await indexedRows(db, SESSION);
  assert.equal(before.docs, 1, 'the copy keeps the FTS rows it had as a live row');
  assert.equal(before.dirty, 0);
  // …and the indexer's input is `parts` by `session_id`, where `local_state` is
  // not a column at all.
  const page = await layer.search({ text: '工具输出仍然可以检索' });
  assert.equal(page.status, 'ok');
  assert.deepEqual(sessionIds(page), [SESSION], 'a replicas row is searchable exactly like a live one');
  assert.equal(page.degraded_scan, undefined);

  await layer.close();
});

/* ========================================================================= *
 * 3. `truncated` body → the stored part hits, the missing history is not claimed
 * ========================================================================= */

test('truncated 行：已存的部分可搜，没取回的历史不会被声称存在', async () => {
  const { layer, storage, db } = await openLayer();
  const SESSION = 'ses_agent_truncated_1';
  const STORED = '本机只留下了最近这一轮排障结论';
  const MISSING = '更早的历史里提到的旧部署脚本名';

  // T725/T730: the snapshot reached only the tail (`truncated: true`), so the
  // back-fill materialises the newest message/part and nothing older.
  await layer.writeSession({
    session: sessionRow(SESSION, { truncated: true }),
    messages: [
      { id: 'msg_t2', session_id: SESSION, role: 'assistant', created_at: NOW, updated_at: NOW },
    ],
    parts: [textPart({ session: SESSION, message: 'msg_t2', part: `${SESSION}:1`, text: STORED })],
  });
  await waitIdle(storage);
  await layer.markReplicas([{ id: SESSION, last_seen_at: NOW }]);

  const [row] = await layer.readSessions();
  assert.equal(row.local_state, 'replicas');
  assert.equal(row.truncated, true, 'the copy still carries the fact that its body stops short');

  // ③a — what is on disk is in the index.
  const hit = await layer.search({ text: '排障结论' });
  assert.equal(hit.status, 'ok');
  assert.deepEqual(sessionIds(hit), [SESSION]);
  assert.equal(hit.items[0].partId, `${SESSION}:1`);
  assert.equal(hit.degraded_scan, undefined);

  // ③b — the never-fetched history is neither stored nor indexed, and the page
  // does not dress that up as a partial answer.
  const miss = await layer.search({ text: '旧部署脚本名' });
  assert.equal(miss.status, 'ok');
  assert.deepEqual(miss.items, [], 'the missing history returns no hit');
  assert.equal(miss.shortfall, undefined, 'a complete (if short) local answer claims no shortfall');
  assert.equal(miss.degraded_scan, undefined);
  const stored = await db.get(
    'SELECT count(*) AS n FROM parts WHERE host_id = ? AND session_id = ?',
    [String(HOST0), SESSION],
  );
  assert.equal(Number(stored.n), 1, 'exactly the one back-filled part exists — nothing was invented');
  const docs = await indexedRows(db, SESSION);
  assert.equal(docs.docs, 1, 'one part, one FTS row: the index covers what the body holds');

  await layer.close();
});
