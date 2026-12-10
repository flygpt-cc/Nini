#!/usr/bin/env node
/**
 * Search slice 3 — the capability probe and the one FTS DDL.
 *
 *   node packages/nini-client-data/scripts/search-ddl.test.mjs
 *
 * What is pinned here, and why each case earns its place:
 *
 *   1. **The real driver is capable** — `probeSearch()` on Node's built-in
 *      SQLite (`node:sqlite`, 3.54.1 here) must report
 *      `{fts5, trigram, contentlessDelete} = true`. This is the *only* platform
 *      whose answer is currently measured (design §17.1); Tauri's `rusqlite`,
 *      `sqlite-wasm` and `expo-sqlite` are still §17.2 "待实测". If this one
 *      goes red, every later slice (applyCapabilities, the indexer, D3) is
 *      reading a probe that lies.
 *
 *   2. **A build without FTS5 degrades, it does not crash** — a driver that
 *      answers `no such module: fts5` to *every* statement must produce
 *      `capability: 'none'` with a readable `reason`, and `probeSearch()` itself
 *      must not throw. `open()` (next slice) treats a throw as fatal; that
 *      inversion is the P0-1 bug.
 *
 *   3. **Partial support is `'none'`, not a downgraded `'fts5'`** — FTS5 without
 *      `tokenize='trigram'` cannot answer Chinese substring queries (§6.2), so
 *      the booleans must still show the partial truth (`fts5: true`) while the
 *      product decision stays `'none'` and the reason names the trigram step.
 *
 *   4. **`dropSearchTables()` swallows `no such module`** — measured in T614: on
 *      a build without FTS5, `DROP TABLE IF EXISTS parts_fts` fails because the
 *      parser resolves the module before the name; a v3 → v4 wipe must not fail
 *      because of it.
 *
 *   5. **The probe is idempotent and leaves nothing behind** — run twice, same
 *      answer, and `temp.sqlite_master` has no `__probe*` rows afterwards (the
 *      probe must not pollute the database it is checking, and must not create
 *      `parts_fts` itself: that is `applyCapabilities()`'s job, next slice).
 *
 * Plus one runnable check of `SEARCH_DDL` itself on the real driver: idempotent
 * (run it twice), actually searchable (trigram MATCH hits), and fully removed by
 * `dropSearchTables()` (including the FTS shadow tables).
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §5.3 / §6.1–6.3 / §17.1.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { pathToFileURL } from 'node:url';

import { packageDir, repoRoot } from './_build.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

/* ------------------------------------------------------------------------- *
 * Build exactly what this suite needs: the Node driver entry (`NodeSqlExecutor`
 * — the real `node:sqlite` surface) and the probe module. `search-ddl.ts` has no
 * importer yet (wiring `open()` is the next slice, T618), so it is passed as a
 * second root file with `--outDir`; tsc derives `src/` as the common root, so the
 * emitted layout is `entries/sqlite-node.js` + `infrastructure/sqlite/search-ddl.js`.
 * ------------------------------------------------------------------------- */
const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

function build() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-search-ddl-'));
  execFileSync(
    tsc,
    [
      path.join(packageDir, 'src/entries/sqlite-node.ts'),
      path.join(packageDir, 'src/infrastructure/sqlite/search-ddl.ts'),
      '--outDir',
      outDir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--lib',
      'es2022,dom',
      '--skipLibCheck',
      '--noCheck',
      '--ignoreDeprecations',
      '6.0',
      // TS >= 6 refuses to mix a discovered tsconfig.json with explicit files.
      '--ignoreConfig',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  return outDir;
}

const outDir = build();
const { NodeSqlExecutor } = await import(
  pathToFileURL(path.join(outDir, 'entries/sqlite-node.js')).href
);
const { SEARCH_DDL, probeSearch, dropSearchTables } = await import(
  pathToFileURL(path.join(outDir, 'infrastructure/sqlite/search-ddl.js')).href
);

/* ------------------------------------------------------------------------- *
 * Real databases, on disk (not `:memory:`) — a file is what `open()` uses and
 * it is the only place `sqlite_master` is meaningful.
 * ------------------------------------------------------------------------- */
const tmp = mkdtempSync(path.join(os.tmpdir(), 'nini-search-ddl-db-'));
let dbCounter = 0;
const freshDb = () => new NodeSqlExecutor({ path: path.join(tmp, `db-${(dbCounter += 1)}.db`) });

test.after(() => {
  rmSync(outDir, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- *
 * Fakes. Both implement all seven `SqlExecutor` methods, because a probe that
 * silently depends on a method it is not supposed to use would otherwise be
 * invisible here.
 * ------------------------------------------------------------------------- */
function throwingExecutor(message) {
  const boom = () => {
    throw new Error(message);
  };
  return {
    exec: boom,
    get: boom,
    all: boom,
    run: boom,
    begin: boom,
    commit: boom,
    rollback: boom,
  };
}

/** A real executor that refuses the trigram tokenizer specifically. */
function trigramlessExecutor(inner) {
  const guard = (sql) => {
    if (/tokenize\s*=\s*'trigram'/.test(sql)) throw new Error('no such tokenizer: trigram');
  };
  return {
    exec: (sql) => {
      guard(sql);
      return inner.exec(sql);
    },
    get: (sql, params) => {
      guard(sql);
      return inner.get(sql, params);
    },
    all: (sql, params) => {
      guard(sql);
      return inner.all(sql, params);
    },
    run: (sql, params) => {
      guard(sql);
      return inner.run(sql, params);
    },
    begin: () => inner.begin(),
    commit: () => inner.commit(),
    rollback: () => inner.rollback(),
  };
}

/* ========================================================================= *
 * 1. The real driver: the answer every later slice depends on
 * ========================================================================= */
test('probe: real node:sqlite reports fts5 + trigram + contentless_delete', async () => {
  const exec = freshDb();
  const probe = await probeSearch(exec);
  console.log(`  [real node:sqlite] probeSearch() → ${JSON.stringify(probe)}`);

  assert.deepEqual(
    probe,
    { fts5: true, trigram: true, contentlessDelete: true, capability: 'fts5' },
    'node:sqlite must be fully capable; a red here invalidates every later slice',
  );
  exec.close();
});

/* ========================================================================= *
 * 2. Full degradation: no FTS5 module anywhere in the driver
 * ========================================================================= */
test('probe: no fts5 anywhere → capability none + reason, never throws', async () => {
  const exec = throwingExecutor('no such module: fts5');
  let probe;
  await assert.doesNotReject(async () => {
    probe = await probeSearch(exec);
  }, 'probeSearch() must not throw on a driver without fts5');
  console.log(`  [fake: no fts5] probeSearch() → ${JSON.stringify(probe)}`);

  assert.equal(probe.capability, 'none');
  assert.equal(probe.fts5, false);
  assert.equal(probe.trigram, false);
  assert.equal(probe.contentlessDelete, false);
  assert.equal(typeof probe.reason, 'string');
  assert.match(probe.reason, /fts5/i, 'the reason must name the failing step');
  assert.match(probe.reason, /no such module/, 'the driver message must survive');
});

/* ========================================================================= *
 * 3. Partial support: fts5 yes, trigram no → still none (§6.2)
 * ========================================================================= */
test('probe: fts5 without trigram → capability none, reason names trigram', async () => {
  const inner = freshDb();
  const probe = await probeSearch(trigramlessExecutor(inner));
  console.log(`  [fake: no trigram] probeSearch() → ${JSON.stringify(probe)}`);

  assert.deepEqual(
    { fts5: probe.fts5, trigram: probe.trigram, contentlessDelete: probe.contentlessDelete },
    { fts5: true, trigram: false, contentlessDelete: true },
    'the booleans must still report the partial truth',
  );
  assert.equal(
    probe.capability,
    'none',
    'fts5 without trigram cannot search Chinese substrings, so it is not capability fts5',
  );
  assert.match(probe.reason, /trigram/i, 'the reason must point at the trigram step');
  inner.close();
});

/* ========================================================================= *
 * 4. dropSearchTables() tolerates `no such module` (T614)
 * ========================================================================= */
test('drop: a build without fts5 must not fail the drop', async () => {
  const exec = throwingExecutor('no such module: fts5');
  await assert.doesNotReject(
    dropSearchTables(exec),
    'DROP TABLE IF EXISTS parts_fts throws no such module on an fts5-less build',
  );
  console.log('  [fake: no fts5] dropSearchTables() → resolved (no throw)');
});

/* ========================================================================= *
 * 5. Idempotent, and nothing left behind in either schema
 * ========================================================================= */
test('probe: two runs agree and leave no __probe* table behind', async () => {
  const exec = freshDb();
  const first = await probeSearch(exec);
  const second = await probeSearch(exec);
  assert.deepEqual(second, first, 'the probe must be idempotent');

  const tempLeftovers = exec.all("SELECT name FROM temp.sqlite_master WHERE name LIKE '__probe%'");
  const mainLeftovers = exec.all(
    "SELECT name FROM sqlite_master WHERE name LIKE '__probe%' OR name LIKE 'parts_fts%'",
  );
  console.log(
    `  [probe residue] temp=${JSON.stringify(tempLeftovers)} main=${JSON.stringify(mainLeftovers)}`,
  );
  assert.deepEqual(tempLeftovers, [], 'the probe must drop its temp tables');
  assert.deepEqual(
    mainLeftovers,
    [],
    'the probe must not create parts_fts (that is applyCapabilities(), next slice)',
  );
  exec.close();
});

/* ========================================================================= *
 * 6. SEARCH_DDL is runnable, idempotent and fully droppable on the real driver
 * ========================================================================= */
test('ddl: SEARCH_DDL creates once, is searchable, and drop removes everything', async () => {
  const exec = freshDb();

  exec.exec(SEARCH_DDL);
  exec.exec(SEARCH_DDL); // IF NOT EXISTS: a second open must be a no-op
  assert.ok(
    exec.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'parts_fts'"),
    'parts_fts must exist after SEARCH_DDL',
  );

  // contentless still accepts values on INSERT (they are indexed, then discarded).
  exec.run('INSERT INTO parts_fts(rowid, text) VALUES (?, ?)', [7, '用户登录流程与重试']);
  assert.equal(Number(exec.get('SELECT count(*) AS n FROM parts_fts').n), 1);

  const hits = exec.all('SELECT rowid FROM parts_fts WHERE parts_fts MATCH ?', ['登录流']);
  console.log(`  [ddl] MATCH '登录流' → ${JSON.stringify(hits)}`);
  assert.deepEqual(
    hits.map((row) => Number(row.rowid)),
    [7],
    'trigram must hit mid-word',
  );

  await dropSearchTables(exec);
  const after = exec.all("SELECT name FROM sqlite_master WHERE name LIKE 'parts_fts%'");
  assert.deepEqual(after, [], 'the virtual table and its shadow tables must all be gone');
  exec.close();
});
