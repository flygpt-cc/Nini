#!/usr/bin/env node
/**
 * ADR `20261212-t694-agent-sessions-local-db-adr.md` **§9.3, second gate** —
 * `purgeDeletedRows` must not physically delete a `replicas` transcript.
 *
 *   node packages/nini-client-data/scripts/purge-replica-gate.test.mjs
 *
 * The ADR's two known destruction points are (1) `#rebuildMutations` tombstoning
 * an offline agent's rows and (2) `purgeDeletedRows` cascading the transcript of
 * a tombstoned session. (1) is T729's; this file pins (2):
 *
 *   1. A `session.deleted` tombstone is the only durable trace of a deletion,
 *      and once both watermarks pass the reclaimer's cascade used to remove the
 *      session's `messages` / `parts` — **including the body of a `replicas`
 *      copy**, which the ADR (§8.1, §9.2) defines as the *only* copy: the
 *      authority stopped listing the session, there is nothing to refill from,
 *      and the prompt that would need it already fails with `session_missing`.
 *      So the cascade reads the **durable** `sessions` row first and skips the
 *      body when it is still `replicas`.
 *   2. The gate is narrow: the exact string `'replicas'`. A missing field, a
 *      differently-cased value or a legacy row is `live` — a purge that cannot
 *      parse a field must never stop collecting garbage for ever.
 *   3. The gate protects the **body only**. The `deleted` marker, the two
 *      watermarks and the `sessions` row itself behave exactly as before, and
 *      the session's non-body children (queue items, drafts, cursors, anchors)
 *      are still cascaded — they are metadata, not the only copy of anything.
 *   4. The skip is observable (`PurgeHostResult.skipped`, counted in sessions)
 *      so a purge report can say "N copies were kept on purpose" instead of
 *      looking like a silent no-op.
 *
 * The control group matters as much as the gate: a plain tombstone (no
 * `local_state`) must still lose its transcript, or this gate would have
 * silently disabled the whole reclaimer.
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
const { NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-purge-replica-'));
const NOW = '2026-12-12T12:00:00.000Z';
const now = () => NOW;
const scope = { server_id: 'srv_gate', user_id: 'usr_gate', account_key: 'gate0001' };
const HOST = 'host0';
const MODEL = 'test-embed-4';

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

const live = new Set();
test.after(async () => {
  for (const storage of live) await storage.close().catch(() => undefined);
  live.clear();
});

const countRows = async (exec, sql, params = []) => Number((await exec.get(sql, params)).n);

async function openStorage() {
  const driver = new NodeSqlExecutor({ path: ':memory:' });
  const storage = new SqliteStorage({
    executor: driver,
    now,
    searchIndex: { debounceMs: 0, yieldMs: 0 },
    searchReconcile: { intervalMs: 600_000 },
    // The suite drives `runPurge()` itself; a background timer would make the
    // "kept / gone" assertions racy.
    purge: { intervalMs: 0 },
    onClose: () => driver.close(),
  });
  await storage.open(scope);
  live.add(storage);
  return storage;
}

/* ------------------------------------------------------------- fixtures */

// The search indexer is deliberately not awaited here: every assertion below
// reads `messages` / `parts` / the two vector tables, never the search side, and
// a segment runs under the same single-writer gate as the purge (so it cannot
// interleave with it).

/** A `sessions` row. `deleted: 1` is what the cascade (and only the cascade) keys on. */
function sessionRow(id, overrides = {}) {
  return {
    id,
    title: id,
    status: 'idle',
    agent: 'opencode',
    created_at: NOW,
    updated_at: NOW,
    deleted: 1,
    ...overrides,
  };
}

function message({ id, session }) {
  return {
    id,
    session_id: session,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_gate',
    rev: 1,
    server_seq: 1,
    deleted: 0,
  };
}

function part({ session, index, text }) {
  return {
    id: `${session}:${index}`,
    message_id: `msg_${session}_${index}`,
    session_id: session,
    type: 'text',
    text: text ?? `${session} 正文 ${index}`,
    created_at: NOW,
    updated_at: NOW,
    last_delta_seq: 0,
    account_id: 'acc_gate',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
}

const vector = (seed) => Float32Array.from([seed, seed + 1, seed + 2, seed + 3]);

/** Seed one session's transcript (2 messages, 2 parts, one vector). */
async function seedBody(storage, session) {
  const view = storage.for(HOST);
  await view.put('messages', [
    message({ id: `msg_${session}_0`, session }),
    message({ id: `msg_${session}_1`, session }),
  ]);
  await view.put('parts', [part({ session, index: 0 }), part({ session, index: 1 })]);
  await storage.setPartVector(HOST, `${session}:0`, session, MODEL, vector(1));
}

/* ============================== 1. the gate: a replicas body is kept */

test('gate: a `replicas` session tombstone keeps messages/parts; the tombstone itself is unchanged', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  await view.put('sessions', [
    sessionRow('ses_copy', { local_state: 'replicas', last_seen_at: NOW }),
  ]);
  await seedBody(storage, 'ses_copy');

  const result = await storage.runPurge(HOST, { maxBatches: 64 });

  // The body is the only copy of this session: not one row may be gone.
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM messages WHERE session_id = 'ses_copy'"),
    2,
    'the replicas transcript keeps its messages',
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_copy'"),
    2,
    'and its parts — the text is the only copy',
  );
  assert.equal(
    await countRows(
      exec,
      "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_copy' AND text IS NOT NULL",
    ),
    2,
    'the text itself is still readable',
  );
  assert.equal(
    await countRows(
      exec,
      "SELECT count(*) AS n FROM part_vectors WHERE storage_key LIKE 'host0:ses_copy:%'",
    ),
    1,
    'the derived vector stays with the row it was computed from',
  );

  // Nothing was reported as removed for those stores, and the skip is visible.
  assert.equal(result.purged.messages, 0, 'no message was purged');
  assert.equal(result.purged.parts, 0, 'no part was purged');
  assert.equal(result.cascaded.messages, 0, 'the cascade declined the whole body');
  assert.equal(result.cascaded.parts, 0);
  assert.equal(result.skipped, 1, 'the gate is observable: one body cascade was skipped');

  // The tombstone is untouched — this gate protects the body, not the row's
  // lifetime (§9.3: "只跳过正文级联，不改墓碑本身").
  const row = await exec.get('SELECT doc FROM sessions WHERE storage_key = ?', [`${HOST}:ses_copy`]);
  assert.notEqual(row, undefined, 'the tombstone row is still the durable trace');
  const doc = JSON.parse(row.doc);
  assert.equal(doc.deleted, 1, 'still a tombstone');
  assert.equal(doc.local_state, 'replicas', 'still declared a copy');
});

/* ================================= 2. the control group: live tombstones */

test('gate: a plain tombstone (no `local_state`) still loses its transcript', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  await view.put('sessions', [sessionRow('ses_gone')]);
  await seedBody(storage, 'ses_gone');
  await view.put('sessions', [
    sessionRow('ses_live_copy', { local_state: 'live' }),
  ]);
  await seedBody(storage, 'ses_live_copy');

  const result = await storage.runPurge(HOST, { maxBatches: 64 });

  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM messages WHERE session_id = 'ses_gone'"),
    0,
    'a tombstone without a copy state is collected exactly as before',
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_gone'"),
    0,
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM messages WHERE session_id = 'ses_live_copy'"),
    0,
    'an explicit `live` row is not a copy either',
  );
  assert.equal(result.cascaded.messages, 4, 'both transcripts were cascaded (2 + 2)');
  assert.equal(result.cascaded.parts, 4);
  assert.equal(result.skipped, 0, 'the gate did not fire');
});

/* ===================== 3. only the exact string is a copy */

test('gate: a dirty / missing `local_state` is `live` — the purge never stops on it', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  const cases = [
    ['ses_upper', { local_state: 'REPLICAS' }],
    ['ses_typo', { local_state: 'replica' }],
    ['ses_number', { local_state: 1 }],
    ['ses_null', { local_state: null }],
  ];
  for (const [id, overrides] of cases) {
    await view.put('sessions', [sessionRow(id, overrides)]);
    await seedBody(storage, id);
  }

  const result = await storage.runPurge(HOST, { maxBatches: 64 });

  for (const [id] of cases) {
    assert.equal(
      await countRows(exec, `SELECT count(*) AS n FROM parts WHERE session_id = '${id}'`),
      0,
      `${id}: a value this build does not understand is live, not a copy`,
    );
  }
  assert.equal(result.cascaded.messages, 8, 'all four transcripts were collected');
  assert.equal(result.skipped, 0);
});

/* ===================== 4. only the body is skipped; metadata still goes */

test('gate: the session metadata children are still cascaded, only the body is kept', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  await view.put('sessions', [
    sessionRow('ses_copy', { local_state: 'replicas', last_seen_at: NOW }),
  ]);
  await seedBody(storage, 'ses_copy');
  await view.put('queue_items', [
    { id: 'q_copy', session_id: 'ses_copy', created_at: NOW, updated_at: NOW, text: 'queued' },
  ]);
  await view.put('drafts', [
    { id: 'd_copy', session_id: 'ses_copy', text: 'draft', updated_at: NOW },
  ]);
  await view.put('read_cursors', [
    { id: 'rc_copy', session_id: 'ses_copy', last_read_at: NOW, updated_at: NOW },
  ]);
  await view.put('scroll_anchors', [
    { id: 'anchor-copy', anchor_key: 'anchor-copy', session_id: 'ses_copy', updated_at: NOW },
  ]);

  const result = await storage.runPurge(HOST, { maxBatches: 64 });

  // Body kept …
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_copy'"),
    2,
  );
  assert.equal(
    await countRows(
      exec,
      "SELECT count(*) AS n FROM part_vectors WHERE storage_key LIKE 'host0:ses_copy:%'",
    ),
    1,
    'the part vector stays — the part it was computed from is still there',
  );
  assert.equal(
    await countRows(
      exec,
      "SELECT count(*) AS n FROM session_vector WHERE session_id = 'ses_copy'",
    ),
    1,
    'and so does the session mean (a skipped body is not an emptied session)',
  );
  // … and the non-body children of the deleted session are gone, as before:
  // they are UI state of a session that no longer exists, not the only copy of
  // anything (§9.3 protects "正文").
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM queue_items'), 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM drafts'), 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM read_cursors'), 0);
  assert.equal(await countRows(exec, 'SELECT count(*) AS n FROM scroll_anchors'), 0);
  assert.equal(result.cascaded.queue_items, 1);
  assert.equal(result.cascaded.drafts, 1);
  assert.equal(result.cascaded.read_cursors, 1);
  assert.equal(result.cascaded.scroll_anchors, 1);
  assert.equal(result.skipped, 1);
});

/* ============ 5. the hint path (a fresh `session.deleted`) is gated too */

test('gate: a cascade hint naming a `replicas` session is declined as well', async () => {
  const storage = await openStorage();
  const view = storage.for(HOST);
  const exec = storage.executor;

  await seedBody(storage, 'ses_hinted');

  // The durable shape this gate exists for: a tombstone that still says
  // `replicas` (the priority rules say an explicit `session.deleted` clears the
  // state; a row that carries both is exactly the one the body must survive on).
  // `commitEvents` with a tombstone is the wire path *and* what records the
  // in-memory cascade hint (`#noteDeletion`), so this test drives the hint arm,
  // not the verification arm.
  await view.commitEvents(
    [
      {
        op: 'put',
        store: 'sessions',
        key: 'ses_hinted',
        doc: { ...sessionRow('ses_hinted'), local_state: 'replicas' },
      },
    ],
    1,
  );

  const result = await storage.runPurge(HOST, { maxBatches: 64 });
  assert.equal(result.skipped, 1, 'the hinted cascade was declined');
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM messages WHERE session_id = 'ses_hinted'"),
    2,
    'a hint is not a reason to delete the only copy',
  );
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_hinted'"),
    2,
  );

  // Steady state: the next run sees the same tombstone and declines again — the
  // counter is "this run skipped N body cascades", not a one-shot event.
  const again = await storage.runPurge(HOST, { maxBatches: 64 });
  assert.equal(again.skipped, 1);
  assert.equal(
    await countRows(exec, "SELECT count(*) AS n FROM parts WHERE session_id = 'ses_hinted'"),
    2,
    'the body survives every run',
  );
});
