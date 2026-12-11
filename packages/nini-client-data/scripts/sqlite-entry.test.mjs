#!/usr/bin/env node
/**
 * `@nini/client-data/sqlite` — the entry itself, not the storage underneath it.
 *
 *   node packages/nini-client-data/scripts/sqlite-entry.test.mjs
 *
 * Two things the other SQLite suites cannot see, because they import
 * `src/entries/sqlite-node.ts` directly (through `_build-sqlite.mjs`) and never
 * read `package.json`:
 *
 *   1. **The export mapping.** `exports["./sqlite"]` has to exist and point at
 *      the dual-build artefacts (types/import/require). An entry that compiles
 *      but is not mapped is a file nobody can import — which is exactly the
 *      state this package was in until the `./sqlite` slice.
 *   2. **The factory.** `createNodeSqliteStorage()` is the one-line path a
 *      consumer uses; it owns its `NodeSqlExecutor`, so `close()` must release
 *      the handle. Open → put → get → close is asserted twice (`:memory:` and a
 *      real file), and the file's `PRAGMA user_version` is read back with a
 *      fresh driver and compared to the shared `SCHEMA_VERSION`.
 *
 * Node < 22.5 has no `node:sqlite` at all (`client-data.yml` skips the suite on
 * Node 20), so the runtime tests skip instead of failing; the mapping test runs
 * everywhere.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildPackageWithSqlite } from './_build-sqlite.mjs';
import { packageDir } from './_build.mjs';
import { installWatchdog } from './_watchdog.mjs';

installWatchdog();

const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));

test('exports maps every documented entry, and /sqlite points at the dual build', () => {
  const exports = manifest.exports ?? {};
  // The four historical entries must not be displaced by the new one.
  for (const entry of ['.', './memory', './indexeddb', './web', './sqlite']) {
    assert.ok(entry in exports, `package.json exports is missing "${entry}"`);
  }

  const sqlite = exports['./sqlite'];
  assert.deepEqual(Object.keys(sqlite).sort(), ['import', 'require', 'types']);
  assert.equal(sqlite.types, './dist/esm/entries/sqlite-node.d.ts');
  assert.equal(sqlite.import, './dist/esm/entries/sqlite-node.js');
  assert.equal(sqlite.require, './dist/cjs/entries/sqlite-node.js');

  // `npm pack` only ships `files`; a mapping outside it is a broken import
  // after publish and a working one in the repo.
  assert.ok(
    Array.isArray(manifest.files) && manifest.files.includes('dist'),
    'files must keep dist',
  );
});

/** `null` when this Node has no driver — the suite skips instead of failing. */
async function loadEntry() {
  try {
    await import('node:sqlite');
  } catch {
    return null;
  }
  const outDir = buildPackageWithSqlite();
  return {
    outDir,
    sqlite: await import(pathToFileURL(path.join(outDir, 'entries/sqlite-node.js')).href),
    core: await import(pathToFileURL(path.join(outDir, 'index.js')).href),
  };
}

const loaded = await loadEntry();
const skip = loaded === null ? 'node:sqlite is not available on this Node' : false;

async function roundTrip(label, filePath) {
  const { sqlite, core } = loaded;
  const storage = sqlite.createNodeSqliteStorage({ path: filePath });
  await storage.open({ server_id: 'local', user_id: 'u1', account_key: 'acct-sqlite-entry' });
  const host = storage.for(core.HOST0);
  await host.put('sessions', [{ id: 'ses_entry', rev: 1, title: label }]);
  const row = await host.get('sessions', 'ses_entry');
  assert.equal(row?.id, 'ses_entry', 'get() returns the key that was written');
  assert.equal(row?.title, label, 'the document survives the round trip');
  await storage.close();
}

test('createNodeSqliteStorage is exported and returns a StoragePort', { skip }, async () => {
  const { sqlite } = loaded;
  assert.equal(typeof sqlite.createNodeSqliteStorage, 'function');
  assert.equal(typeof sqlite.SqliteStorage, 'function');
  assert.equal(typeof sqlite.NodeSqlExecutor, 'function');
  assert.equal(typeof sqlite.SCHEMA_SQL, 'string', 'the shipped DDL is part of the entry');
  assert.ok(
    sqlite.MIGRATE_V3_V4_SQL.includes('PRAGMA user_version'),
    'the offline scripts ship too',
  );

  const storage = sqlite.createNodeSqliteStorage();
  assert.equal(typeof storage.open, 'function');
  assert.equal(typeof storage.for, 'function');
  assert.equal(typeof storage.close, 'function');
  await storage.open({ server_id: 'local', user_id: 'u1', account_key: 'acct-port' });
  await storage.close();
});

test('open → put → get → close on :memory:', { skip }, async () => {
  await roundTrip('sqlite entry memory', ':memory:');
});

test('open → put → get → close on a file, stamped with SCHEMA_VERSION', { skip }, async () => {
  const { sqlite, core } = loaded;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nini-sqlite-entry-'));
  const file = path.join(dir, 'entry.db');
  try {
    await roundTrip('sqlite entry file', file);

    // A second connection: the first one is closed, so this is the on-disk
    // truth, not a value left in memory.
    const probe = new sqlite.NodeSqlExecutor({ path: file });
    const userVersion = Number(probe.get('PRAGMA user_version')?.user_version);
    const metaVersion = Number(
      probe.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value,
    );
    probe.close();

    assert.equal(userVersion, core.SCHEMA_VERSION, 'PRAGMA user_version must be SCHEMA_VERSION');
    assert.equal(metaVersion, core.SCHEMA_VERSION, 'meta.schema_version must agree');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
