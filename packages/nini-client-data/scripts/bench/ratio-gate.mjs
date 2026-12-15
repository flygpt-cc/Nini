#!/usr/bin/env node
/**
 * Ratio gate for the two user-visible storage costs that have no absolute
 * ceiling in the unit suite (T991): `loadSession` and `purge`.
 *
 *   node packages/nini-client-data/scripts/bench/ratio-gate.mjs
 *
 * Why a ratio and not milliseconds
 * --------------------------------
 * The full `bench/run.mjs` records p95 milliseconds against design targets on a
 * developer laptop. A 1-vCPU CI runner (or a loaded laptop) moves every absolute
 * number, so that suite is not a gate — and `purge` is not measured there at
 * all. This gate compares each **candidate** operation to a **reference**
 * fixture measured on the same machine, in the same process, in the same
 * sample pair:
 *
 *   - `loadSession`: the real `SqliteStorage.loadSession()` vs a direct,
 *     indexed read of the same session's `messages` + `parts` rows on a second
 *     read-only connection. A load path that stops using the session index or
 *     adds a per-row hop (the "plan looks fine but is 50× slower" failure) moves
 *     only the numerator.
 *   - `purge`: `SqliteStorage.runPurge()` vs a raw `DELETE` of the same
 *     tombstone rows in a byte-identical copy of the fixture. An extra pass /
 *     per-row query / accidental full rewrite moves only the numerator.
 *
 * Every sample is a **paired ratio** (a/b measured back-to-back, order
 * alternating) and the gate uses the **median of ratios**. Order alternation
 * cancels drift; the median ignores a single scheduling hiccup; neither side
 * uses a wall-clock threshold, so a slower or 1-vCPU runner scales both terms
 * together. Thresholds are deliberately loose (the exact numbers are printed)
 * and only exist to catch order-of-magnitude regressions, not micro-noise.
 *
 * Exit 0 when both median ratios are below their ceilings, 1 otherwise.
 */

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';

import { buildPackageWithSqlite, loadSqlitePackage } from '../_build-sqlite.mjs';

const SAMPLES = Number(process.env.BENCH_RATIO_SAMPLES ?? 25);
const PURGE_SAMPLES = Number(process.env.BENCH_RATIO_PURGE_SAMPLES ?? 9);
const LOAD_MAX_RATIO = Number(process.env.BENCH_RATIO_LOAD_MAX ?? 30);
const PURGE_MAX_RATIO = Number(process.env.BENCH_RATIO_PURGE_MAX ?? 20);

const NOW = '2026-12-10T00:00:00.000Z';
const OLD = '2020-01-01T00:00:00.000Z';
const HOST = 'host0';
const SCOPE = { server_id: 'srv_ratio', user_id: 'usr_ratio', account_key: 'ratio0001' };
const now = () => NOW;

const SESSIONS = 20;
const MESSAGES_PER_SESSION = 30;
const PARTS_PER_MESSAGE = 2;
const TARGET_SESSION = 'ses_ratio_0';

const LOAD_REF_THRESHOLD = Number.isFinite(LOAD_MAX_RATIO) ? LOAD_MAX_RATIO : 30;
const PURGE_REF_THRESHOLD = Number.isFinite(PURGE_MAX_RATIO) ? PURGE_MAX_RATIO : 20;

const outDir = buildPackageWithSqlite();
const { NodeSqlExecutor, SqliteStorage } = await loadSqlitePackage(outDir);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-ratio-gate-'));
let failed = false;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

async function timed(fn) {
  const started = performance.now();
  const value = await fn();
  return { ms: performance.now() - started, value };
}

function sessionDoc(id) {
  return {
    id,
    title: id,
    status: 'idle',
    pinned_at: null,
    updated_at: NOW,
    account_id: 'acc_ratio',
    rev: 1,
    server_seq: 1,
    deleted: 0,
  };
}

function messageDoc(session, index) {
  return {
    id: `${session}_msg_${index}`,
    session_id: session,
    role: index % 2 === 0 ? 'user' : 'assistant',
    seq: index + 1,
    created_at: NOW,
    updated_at: NOW,
    account_id: 'acc_ratio',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
}

function partDoc(session, message, index) {
  return {
    id: `${message}_part_${index}`,
    message_id: message,
    session_id: session,
    type: 'text',
    text: `ratio gate body ${session} ${message} ${index} `.padEnd(180, '.'),
    created_at: NOW,
    updated_at: NOW,
    last_delta_seq: 0,
    account_id: 'acc_ratio',
    rev: index + 1,
    server_seq: index + 1,
    deleted: 0,
  };
}

function purgePartDoc(index) {
  const message = `msg_purge_${index}`;
  return {
    id: `prt_purge_${index}`,
    message_id: message,
    session_id: `ses_purge_${index % 10}`,
    type: 'text',
    text: `purged body ${index} `.padEnd(180, '.'),
    created_at: OLD,
    updated_at: OLD,
    last_delta_seq: 0,
    account_id: 'acc_ratio',
    rev: index + 1,
    // Well behind the cursor's applied_seq (`setCursor({ applied_seq: 1e6 })`).
    server_seq: index + 1,
    deleted: 1,
  };
}

async function openStorage(dbPath, { searchScope = 'off' } = {}) {
  const driver = new NodeSqlExecutor({ path: dbPath });
  const storage = new SqliteStorage({
    executor: driver,
    now,
    searchScope,
    searchIndex: { debounceMs: 0, yieldMs: 0 },
    searchReconcile: { intervalMs: 600_000 },
    purge: { intervalMs: 0 },
    onClose: () => driver.close(),
  });
  await storage.open(SCOPE);
  return { storage, driver };
}

async function seedLoadFixture(dbPath) {
  const { storage } = await openStorage(dbPath);
  const view = storage.for(HOST);
  const sessions = [];
  const messages = [];
  const parts = [];
  for (let s = 0; s < SESSIONS; s += 1) {
    const session = `ses_ratio_${s}`;
    sessions.push(sessionDoc(session));
    for (let m = 0; m < MESSAGES_PER_SESSION; m += 1) {
      const message = messageDoc(session, m);
      messages.push(message);
      for (let p = 0; p < PARTS_PER_MESSAGE; p += 1) {
        parts.push(partDoc(session, message.id, p));
      }
    }
  }
  await view.put('sessions', sessions);
  await view.put('messages', messages);
  await view.put('parts', parts);
  await storage.close();
}

async function seedPurgeTemplate(dbPath, tombstones = 1200) {
  const { storage } = await openStorage(dbPath);
  const view = storage.for(HOST);
  const rows = Array.from({ length: tombstones }, (_, index) => purgePartDoc(index));
  await view.put('parts', rows);
  // Live rows keep the purge's tombstone prefilter honest (they are scanned but
  // never deleted).
  await view.put('parts', [
    partDoc('ses_live', 'msg_live', 0),
    partDoc('ses_live', 'msg_live', 1),
  ]);
  await view.setCursor({ applied_seq: 1_000_000 });
  await storage.close();
}

async function measureLoadSession(loadDb) {
  const { storage } = await openStorage(loadDb);
  const view = storage.for(HOST);
  const refDb = new DatabaseSync(loadDb, { readOnly: true });
  const refMessages = refDb.prepare(
    'SELECT doc FROM messages WHERE host_id = ? AND session_id = ?',
  );
  const refParts = refDb.prepare('SELECT doc FROM parts WHERE host_id = ? AND session_id = ?');

  const actual = () => view.loadSession(TARGET_SESSION);
  const reference = () => {
    const messages = refMessages.all(HOST, TARGET_SESSION);
    const parts = refParts.all(HOST, TARGET_SESSION);
    // Touch the rows so the read cannot be elided; JSON parsing matches the
    // hydration work every real read pays in JS.
    let parsed = 0;
    for (const row of messages) {
      JSON.parse(String(row.doc));
      parsed += 1;
    }
    for (const row of parts) {
      JSON.parse(String(row.doc));
      parsed += 1;
    }
    return parsed;
  };

  // Warm both sides once (prepared statements / page cache).
  await actual();
  reference();

  const ratios = [];
  const actualMs = [];
  const referenceMs = [];
  for (let i = 0; i < SAMPLES; i += 1) {
    let a;
    let b;
    if (i % 2 === 0) {
      const ref = await timed(reference);
      const cur = await timed(actual);
      a = cur.ms;
      b = ref.ms;
    } else {
      const cur = await timed(actual);
      const ref = await timed(reference);
      a = cur.ms;
      b = ref.ms;
    }
    actualMs.push(a);
    referenceMs.push(b);
    ratios.push(a / Math.max(b, 1e-6));
  }

  refDb.close();
  await storage.close();
  return {
    ratios,
    median: median(ratios),
    p90: percentile(ratios, 0.9),
    actualMs: median(actualMs),
    referenceMs: median(referenceMs),
  };
}

async function measurePurge(purgeTemplate, workDir, sampleIndex) {
  const actualDb = path.join(workDir, `purge-actual-${sampleIndex}.db`);
  const refDbPath = path.join(workDir, `purge-ref-${sampleIndex}.db`);
  copyFileSync(purgeTemplate, actualDb);
  copyFileSync(purgeTemplate, refDbPath);

  const { storage } = await openStorage(actualDb);
  const refDb = new DatabaseSync(refDbPath);
  const refDelete = refDb.prepare(
    "DELETE FROM parts WHERE host_id = ? AND doc LIKE '%\"deleted\":1%'",
  );

  const actual = async () => {
    const result = await storage.runPurge(HOST, { maxBatches: 64 });
    if (result.purged.parts <= 0) {
      throw new Error(`ratio gate purge fixture did not purge anything: ${JSON.stringify(result)}`);
    }
    return result;
  };
  const reference = () => {
    refDb.exec('BEGIN');
    try {
      const info = refDelete.run(HOST);
      refDb.exec('COMMIT');
      return info.changes;
    } catch (error) {
      refDb.exec('ROLLBACK');
      throw error;
    }
  };

  const actualTimed = await timed(actual);
  const referenceTimed = await timed(reference);

  refDb.close();
  await storage.close();
  rmSync(actualDb, { force: true });
  rmSync(refDbPath, { force: true });
  return {
    ratio: actualTimed.ms / Math.max(referenceTimed.ms, 1e-6),
    actualMs: actualTimed.ms,
    referenceMs: referenceTimed.ms,
  };
}

function report(name, result, threshold, unitNote) {
  const ok = result.median <= threshold;
  if (!ok) failed = true;
  const out = process.stdout;
  out.write(
    `${ok ? 'PASS' : 'FAIL'} ${name}: median ratio ${result.median.toFixed(2)} (p90 ${result.p90.toFixed(
      2,
    )}) ≤ ${threshold} — median ${result.actualMs.toFixed(3)}ms / ref ${result.referenceMs.toFixed(
      3,
    )}ms (${result.ratios.length} paired samples; ${unitNote})\n`,
  );
}

try {
  const loadDb = path.join(tmp, 'load-session.db');
  await seedLoadFixture(loadDb);
  const loadResult = await measureLoadSession(loadDb);
  report('loadSession', loadResult, LOAD_REF_THRESHOLD, 'candidate / direct indexed reference read');

  const purgeTemplate = path.join(tmp, 'purge-template.db');
  await seedPurgeTemplate(purgeTemplate);
  const purgeWorkDir = path.join(tmp, 'purge-work');
  mkdirSync(purgeWorkDir, { recursive: true });
  const purgeResults = [];
  // Warm the raw template copy path once; its first copy/open is not timed by
  // either side (both measurements happen after open).
  await measurePurge(purgeTemplate, purgeWorkDir, 'warm');
  for (let i = 0; i < PURGE_SAMPLES; i += 1) {
    purgeResults.push(await measurePurge(purgeTemplate, purgeWorkDir, i));
  }
  const purgeRatios = purgeResults.map((entry) => entry.ratio);
  const purgeResult = {
    ratios: purgeRatios,
    median: median(purgeRatios),
    p90: percentile(purgeRatios, 0.9),
    actualMs: median(purgeResults.map((entry) => entry.actualMs)),
    referenceMs: median(purgeResults.map((entry) => entry.referenceMs)),
  };
  report('purge', purgeResult, PURGE_REF_THRESHOLD, 'candidate / raw DELETE reference fixture');
} finally {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}

process.exitCode = failed ? 1 : 0;
