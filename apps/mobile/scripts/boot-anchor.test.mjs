#!/usr/bin/env node
/**
 * T700 — the offline cold-start boot anchor.
 *
 *   node apps/mobile/scripts/boot-anchor.test.mjs
 *
 * What this pins (all real, no native modules):
 *
 *   1. the anchor is written and read back (and a blank/corrupt value is
 *      "no anchor", never a shared database);
 *   2. with no anchor the store falls back to the original `server.hello`
 *      path and waits (first install unchanged);
 *   3. the database name is byte-identical whether it was derived from the old
 *      hello id or the new anchor path — the `nini-client-<hash>` formula must
 *      not move, or every existing local database is orphaned;
 *   4. an **offline cold start still boots**: no hello + a stored anchor is a
 *      `boot` decision (the pure form of the effect), not a wait;
 *   5. `StoreProvider` actually wires that decision in (source guard), so this
 *      is not a test of an orphan module.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const packageRoot = process.env.NINI_CLIENT_DATA_SRC
  ? path.resolve(process.env.NINI_CLIENT_DATA_SRC)
  : path.join(repoRoot, 'packages', 'nini-client-data');
const packageSrc = path.join(packageRoot, 'src');
const localSrc = path.join(appRoot, 'src', 'local');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

function commonRoot(a, b) {
  const left = path.resolve(a).split(path.sep);
  const right = path.resolve(b).split(path.sep);
  const shared = [];
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) break;
    shared.push(left[i]);
  }
  return shared.join(path.sep) || path.sep;
}

const buildRootDir = commonRoot(packageRoot, appRoot);
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-boot-anchor-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

// `scope.ts` imports `sha256Hex` from the package; `bootAnchor.ts` is pure and
// imports nothing. Only those three entry points are compiled.
const files = [
  path.join(packageSrc, 'index.ts'),
  path.join(localSrc, 'scope.ts'),
  path.join(localSrc, 'bootAnchor.ts'),
];

writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      outDir: path.join(outDir, 'build'),
      rootDir: buildRootDir,
      module: 'commonjs',
      moduleResolution: 'node10',
      target: 'es2022',
      lib: ['es2022', 'dom'],
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      ignoreDeprecations: '6.0',
      baseUrl: packageRoot,
      paths: { '@nini/client-data': ['src/index.ts'] },
    },
    files,
  }),
);

execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const shim = path.join(outDir, 'node_modules', '@nini', 'client-data');
mkdirSync(shim, { recursive: true });
const buildRoot = path.join(outDir, 'build', path.relative(buildRootDir, packageSrc));
writeFileSync(
  path.join(shim, 'package.json'),
  JSON.stringify({ name: '@nini/client-data', version: '0.0.0-test', main: 'index.js' }),
);
writeFileSync(
  path.join(shim, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(buildRoot, 'index.js'))});\n`,
);

const require = createRequire(import.meta.url);
const loadLocal = (name) =>
  require(path.join(outDir, 'build', path.relative(buildRootDir, localSrc), name));

const anchor = loadLocal('bootAnchor.js');
const scope = loadLocal('scope.js');

function fakeStorage(initial = null) {
  const items = new Map();
  if (initial !== null) items.set(anchor.LOCAL_BOOT_ANCHOR_KEY, initial);
  return {
    items,
    writes: 0,
    async getItem(key) {
      if (this.throwOnRead) throw new Error('storage unavailable');
      return items.get(key) ?? null;
    },
    async setItem(key, value) {
      this.writes += 1;
      if (this.throwOnWrite) throw new Error('read-only');
      items.set(key, value);
    },
  };
}

/* --------------------------------------------------- 1. write / read anchor */

test('anchor: write then read returns the same server_id', async () => {
  const storage = fakeStorage();
  assert.equal(await anchor.readBootAnchor(storage), null);
  await anchor.writeBootAnchor(storage, '  srv-1  ');
  assert.equal(storage.writes, 1);
  assert.equal(storage.items.get(anchor.LOCAL_BOOT_ANCHOR_KEY), 'srv-1', 'trimmed on write');
  assert.equal(await anchor.readBootAnchor(storage), 'srv-1');
});

test('anchor: a blank value is "no anchor", never a shared database', async () => {
  assert.equal(anchor.parseBootAnchor('   '), null);
  assert.equal(anchor.parseBootAnchor(null), null);
  assert.equal(anchor.parseBootAnchor(42), null);
  assert.throws(() => anchor.serializeBootAnchor('   '), /blank server_id/);

  const storage = fakeStorage('   ');
  assert.equal(await anchor.readBootAnchor(storage), null);
  // A blank write is refused before it reaches storage (best-effort: no throw).
  await anchor.writeBootAnchor(storage, '   ');
  assert.equal(storage.writes, 0);
});

test('anchor: a storage failure reads as "no anchor", never throws', async () => {
  const storage = fakeStorage();
  storage.throwOnRead = true;
  assert.equal(await anchor.readBootAnchor(storage), null);
  storage.throwOnRead = false;
  storage.throwOnWrite = true;
  await anchor.writeBootAnchor(storage, 'srv-1'); // must not reject
});

/* ------------------------------------------ 2. no anchor → original path */

test('no anchor: falls back to the hello id, and waits with neither', () => {
  assert.equal(
    anchor.resolveLocalBootTarget({ helloServerId: 'srv-A', anchorServerId: null }),
    'srv-A',
  );
  // First install: neither id → nothing to open, the hello effect supplies it.
  assert.deepEqual(
    anchor.planLocalBoot({ helloServerId: null, anchorServerId: null, currentServerId: null }),
    { action: 'wait' },
  );
});

/* -------------------------------------------------- 3. database name pinned */

test('database name is unchanged by the anchor path', () => {
  const serverId = 'srv-legacy-42';
  // The pre-T700 path derived the name straight from `hello.server_id`.
  const viaHello = scope.mobileDatabaseName(scope.mobileAccountScope(serverId));
  // The new path resolves the same id from the anchor first.
  const target = anchor.resolveLocalBootTarget({ helloServerId: null, anchorServerId: serverId });
  const viaAnchor = scope.mobileDatabaseName(scope.mobileAccountScope(target));

  assert.equal(viaAnchor, viaHello);
  const expected = `nini-client-${createHash('sha256').update(`${serverId}:mobile`).digest('hex').slice(0, 16)}`;
  assert.equal(viaHello, expected, 'nini-client-<sha256(server_id:mobile)[0:16]>');

  // Stray whitespace on a stored anchor must not fork a second database.
  const padded = anchor.resolveLocalBootTarget({ helloServerId: null, anchorServerId: ' srv-legacy-42 ' });
  assert.equal(scope.mobileDatabaseName(scope.mobileAccountScope(padded)), viaHello);
});

/* --------------------------------------- 4. offline cold start still boots */

test('offline cold start: a stored anchor is a boot, not a wait', () => {
  const plan = anchor.planLocalBoot({
    helloServerId: null,
    anchorServerId: 'srv-1',
    currentServerId: null,
  });
  assert.deepEqual(plan, { action: 'boot', serverId: 'srv-1', switching: false });
});

test('boot plan: idempotent on the current db, re-opens on a machine switch', () => {
  // Already open for this server → no reopen.
  assert.deepEqual(
    anchor.planLocalBoot({ helloServerId: 'srv-1', anchorServerId: 'srv-1', currentServerId: 'srv-1' }),
    { action: 'wait' },
  );
  // Anchor A is open, hello names B (address-book switch) → close + open B.
  assert.deepEqual(
    anchor.planLocalBoot({ helloServerId: 'srv-B', anchorServerId: 'srv-A', currentServerId: 'srv-A' }),
    { action: 'boot', serverId: 'srv-B', switching: true },
  );
  // Hello is authoritative over the anchor when both exist.
  assert.equal(
    anchor.resolveLocalBootTarget({ helloServerId: 'srv-B', anchorServerId: 'srv-A' }),
    'srv-B',
  );
});

test('anchor persistence: only a non-blank hello moves it; offline keeps it', () => {
  assert.equal(anchor.nextPersistedAnchor(null, 'srv-A'), 'srv-A', 'first hello writes');
  assert.equal(anchor.nextPersistedAnchor('srv-A', 'srv-B'), 'srv-B', 'switch overwrites');
  assert.equal(anchor.nextPersistedAnchor('srv-A', null), 'srv-A', 'offline keeps it');
  assert.equal(anchor.nextPersistedAnchor('srv-A', '   '), 'srv-A', 'blank hello keeps it');
});

/* --------------------------------------------------- 5. wiring source guard */

test('StoreProvider wires the anchor boot (offline cold start is reachable)', () => {
  const source = readFileSync(path.join(appRoot, 'src', 'store', 'StoreProvider.tsx'), 'utf8');
  assert.match(source, /from '\.\.\/local\/bootAnchor'/, 'imports the pure decision');
  assert.match(source, /readLocalBootAnchor\(\)/, 'reads the persisted anchor');
  assert.match(source, /planLocalBoot\(\{/, 'uses the pure boot plan');
  assert.match(source, /startLocalBoot\(localBootTarget\)/, 'boots from the resolved target');
  assert.match(source, /tearDown\(\{ keepLocal: true \}\)/, 'connect keeps the db open');
  assert.match(source, /writeLocalBootAnchor\(next\)/, 'persists the anchor after hello');
});

test('App leaves the connect screen once the local library is open', () => {
  const source = readFileSync(path.join(appRoot, 'App.tsx'), 'utf8');
  assert.match(source, /localData\.status === 'open'/, 'reads the local status');
  assert.match(source, /autoEnteredLocalRef/, 'auto-enter runs at most once this process');
});
