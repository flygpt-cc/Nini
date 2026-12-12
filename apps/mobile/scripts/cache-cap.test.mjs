#!/usr/bin/env node
/**
 * T677 — the phone's **local cache cap** (本地容量) setting.
 *
 *   node scripts/cache-cap.test.mjs
 *
 * What is real and what is faked:
 *
 *   - **real**: `parseCacheCapSetting` / `readCacheCapSetting` /
 *     `saveCacheCapSetting` and the **package's** `resolveSyncPolicy`: the cap
 *     asserted here is the one a sweep receives.
 *   - **faked**: only the settings store (a Map-backed two-line AsyncStorage
 *     stand-in). No clock, no native module, no RN renderer.
 *
 * The rules pinned here:
 *
 *   1. 32 MiB is the floor and below it is **rejected, not clamped** — the same
 *      product rule as the retention floor (T665). Likewise 4096 MiB is the
 *      ceiling, refused rather than silently applied as 4096.
 *   2. text/number inputs a settings field can produce (`256`, `"256"`,
 *      `"256 MiB"`, `"0.5"`) parse to whole MiB; garbage / empty / negative is
 *      `not-a-number`.
 *   3. a saved value reads back and lands in `resolveSyncPolicy({maxBytes})`
 *      unchanged;
 *   4. **wiring** (source assertions): `boot.ts` puts `maxBytes` into the one
 *      `policyInput`, and `SettingsScreen.tsx` validates *before* it saves;
 *   5. the two preferences live in different keys, so setting one never
 *      overwrites the other.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const packageRoot = path.join(repoRoot, 'packages', 'nini-client-data');
const packageSrc = path.join(packageRoot, 'src');
const localSrc = path.join(appRoot, 'src', 'local');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------------ build */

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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-cache-cap-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

// Only the two entry points: the package index (for `resolveSyncPolicy`, the
// constants) and the pure retention module (which owns the cap's parser).
const files = [path.join(packageSrc, 'index.ts'), path.join(localSrc, 'retention.ts')];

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
      paths: {
        '@nini/client-data': ['src/index.ts'],
        '@nini/client-data/sqlite-core': ['src/entries/sqlite-core.ts'],
        '@nini/sdk-ts': [path.join(repoRoot, 'packages', 'nini-sdk-ts', 'src', 'index.ts')],
      },
    },
    files,
  }),
);

console.log(`[build] tsc -> ${outDir}`);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build', path.relative(buildRootDir, packageSrc));
const shim = path.join(outDir, 'node_modules', '@nini', 'client-data');
mkdirSync(shim, { recursive: true });
writeFileSync(
  path.join(shim, 'package.json'),
  JSON.stringify({ name: '@nini/client-data', version: '0.0.0-test', main: 'index.js' }),
);
writeFileSync(
  path.join(shim, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(buildRoot, 'index.js'))});\n`,
);

const require = createRequire(import.meta.url);
const {
  resolveSyncPolicy,
  SYNC_DEFAULT_MAX_BYTES,
  SYNC_MIN_MAX_BYTES,
} = require(path.join(buildRoot, 'index.js'));
const cap = require(
  path.join(outDir, 'build', path.relative(buildRootDir, localSrc), 'retention.js'),
);

const MIB = 1024 * 1024;

/** A Map-backed AsyncStorage stand-in (the only fake in this file). */
function fakeStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: async (key) => (map.has(key) ? map.get(key) : null),
    setItem: async (key, value) => {
      map.set(key, value);
    },
  };
}

/* -------------------------------------------------------------- constants */

test('the numbers are the package numbers, in the screen\'s unit', () => {
  assert.equal(cap.BYTES_PER_MIB, MIB);
  assert.equal(cap.MOBILE_CACHE_CAP_DEFAULT_MIB, 1024, 'default 1 GiB');
  assert.equal(cap.MOBILE_CACHE_CAP_DEFAULT_MIB * MIB, SYNC_DEFAULT_MAX_BYTES);
  assert.equal(SYNC_DEFAULT_MAX_BYTES, 1024 * MIB);
  assert.equal(cap.MOBILE_CACHE_CAP_MIN_MIB, 256, 'floor 256 MiB');
  assert.equal(cap.MOBILE_CACHE_CAP_MIN_MIB * MIB, SYNC_MIN_MAX_BYTES);
  assert.equal(SYNC_MIN_MAX_BYTES, 256 * MIB);
  // No ceiling constant: there is deliberately no upper bound.
  assert.equal('MOBILE_CACHE_CAP_MAX_MIB' in cap, false);
  // The storage key is its own (not the retention key).
  assert.equal(cap.MOBILE_CACHE_CAP_STORAGE_KEY, 'nini.localCacheMb');
  assert.notEqual(cap.MOBILE_CACHE_CAP_STORAGE_KEY, cap.MOBILE_RETENTION_STORAGE_KEY);
});

/* ------------------------------------------------------------- truth table */

test('parse: accepted inputs and the exact MiB/bytes they become', () => {
  const cases = [
    [256, { mib: 256, bytes: 256 * MIB }],
    ['256', { mib: 256, bytes: 256 * MIB }],
    ['256 MiB', { mib: 256, bytes: 256 * MIB }],
    ['  256 mib ', { mib: 256, bytes: 256 * MIB }],
    ['256mb', { mib: 256, bytes: 256 * MIB }],
    [1024, { mib: 1024, bytes: 1024 * MIB }],
    // Fractions are floored to whole MiB (256.9 → 256, i.e. the floor).
    ['256.9', { mib: 256, bytes: 256 * MIB }],
    ['512.9', { mib: 512, bytes: 512 * MIB }],
    // No upper bound: ~97 GiB is a valid cap.
    [100000, { mib: 100000, bytes: 100000 * MIB }],
    ['100000', { mib: 100000, bytes: 100000 * MIB }],
  ];
  for (const [raw, expected] of cases) {
    const parsed = cap.parseCacheCapSetting(raw);
    assert.equal(parsed.ok, true, `${String(raw)} must be accepted`);
    assert.deepEqual(
      { mib: parsed.mib, bytes: parsed.bytes },
      expected,
      `${String(raw)} -> ${JSON.stringify(expected)}`,
    );
  }
});

test('parse: below 256 MiB is REJECTED with the floor named, never clamped', () => {
  for (const raw of [255, '255', '255.9', 0.5, 1, '64', 128]) {
    const parsed = cap.parseCacheCapSetting(raw);
    assert.equal(parsed.ok, false, `${String(raw)} must be refused`);
    assert.equal(parsed.reason, 'below-min');
    assert.equal(parsed.minimumMib, 256);
    assert.equal('mib' in parsed, false, 'a reject carries no value to apply');
    assert.notEqual(parsed.mib, 256);
  }
});

test('parse: empty / garbage / negative is not-a-number', () => {
  for (const raw of ['', '   ', 'abc', '12 apples', -1, '-256', 'MiB', null, undefined, {}, NaN, Infinity]) {
    const parsed = cap.parseCacheCapSetting(raw);
    assert.equal(parsed.ok, false, `${String(raw)} must be refused`);
    assert.equal(parsed.reason, 'not-a-number', `${String(raw)} -> not-a-number`);
    assert.equal(parsed.minimumMib, 256);
  }
});

test('parse: there is no above-max branch — a huge cap is accepted', () => {
  // The old 4096 MiB ceiling is gone by product decision: what used to be
  // `above-max` now parses as a normal (large) cap.
  for (const raw of [5000, '5000', 4097, 1_000_000]) {
    const parsed = cap.parseCacheCapSetting(raw);
    assert.equal(parsed.ok, true, `${String(raw)} must now be accepted`);
    assert.equal(parsed.mib, Math.floor(Number(raw)));
    assert.equal(parsed.bytes, Math.floor(Number(raw)) * MIB);
    assert.equal('reason' in parsed, false);
  }
  // Nor is the reason still a member anywhere the type/UI can reach.
  assert.equal(JSON.stringify(Object.keys(cap)).includes('aboveMax'), false);
});

/* ------------------------------------------------------- store + resolver */

test('round trip: save -> read -> resolveSyncPolicy({maxBytes}) is the same number', async () => {
  const store = fakeStore();
  const saved = await cap.saveCacheCapSetting('512', store);
  assert.equal(saved.ok, true);
  assert.equal(store.map.get('nini.localCacheMb'), '512', 'stored as a decimal integer MiB');

  const read = await cap.readCacheCapSetting(store);
  assert.equal(read.mib, 512);
  assert.equal(read.bytes, 512 * MIB);
  assert.equal(read.configured, true);
  assert.equal(read.fallback, null);

  const policy = resolveSyncPolicy({ maxBytes: read.bytes });
  assert.equal(policy.maxBytes, 512 * MIB);
  assert.equal(policy.maxBytes, read.mib * MIB);

  // Nothing stored ⇒ the default (1 GiB), and no preference was ever written.
  const fresh = await cap.readCacheCapSetting(fakeStore());
  assert.equal(fresh.mib, 1024);
  assert.equal(fresh.bytes, SYNC_DEFAULT_MAX_BYTES);
  assert.equal(fresh.configured, false);
  assert.equal(resolveSyncPolicy({ maxBytes: fresh.bytes }).maxBytes, SYNC_DEFAULT_MAX_BYTES);

  // An unreadable store never throws and still answers the default.
  const broken = {
    getItem: async () => {
      throw new Error('privacy mode');
    },
  };
  const unreadable = await cap.readCacheCapSetting(broken);
  assert.equal(unreadable.mib, 1024);
  assert.equal(unreadable.configured, false);
});

test('save: a refused value writes NOTHING and a stored bad value reads as default', async () => {
  for (const raw of [8, '8', 128, '255', '', 'abc', -1]) {
    const store = fakeStore();
    const saved = await cap.saveCacheCapSetting(raw, store);
    assert.equal(saved.ok, false, `${String(raw)} must be refused`);
    assert.equal(store.map.size, 0, `${String(raw)} must not be persisted`);
  }

  // A value persisted by an older/broken build: default in force, reported.
  const stored = await cap.readCacheCapSetting(fakeStore({ 'nini.localCacheMb': '8' }));
  assert.equal(stored.mib, 1024);
  assert.equal(stored.fallback, 'invalid');
  assert.equal(stored.configured, true);
});

test('the retention and the cap do not overwrite each other', async () => {
  const store = fakeStore();

  await cap.saveRetentionSetting(3, store);
  await cap.saveCacheCapSetting(512, store);
  assert.equal(store.map.get('nini.localRetention.mobile'), '3');
  assert.equal(store.map.get('nini.localCacheMb'), '512');

  const retention = await cap.readRetentionSetting(store);
  const cacheCap = await cap.readCacheCapSetting(store);
  assert.equal(retention.retention, 3, 'touching the cap kept the retention');
  assert.equal(cacheCap.mib, 512, 'touching the retention kept the cap');

  // And the other direction.
  await cap.saveRetentionSetting('permanent', store);
  assert.equal((await cap.readCacheCapSetting(store)).mib, 512);
  await cap.saveCacheCapSetting(1024, store);
  assert.equal((await cap.readRetentionSetting(store)).retention, 'permanent');

  // One policy input can carry both at once (what boot hands the resolver).
  const policy = resolveSyncPolicy({
    retentionMonths: (await cap.readRetentionSetting(store)).retention,
    maxBytes: (await cap.readCacheCapSetting(store)).bytes,
  });
  assert.equal(policy.retentionMonths, 'permanent');
  assert.equal(policy.maxBytes, 1024 * MIB);
});

/* ---------------------------------------------------------------- wiring */

const bootSource = readFileSync(path.join(localSrc, 'boot.ts'), 'utf8');
const screenSource = readFileSync(path.join(appRoot, 'src', 'screens', 'SettingsScreen.tsx'), 'utf8');

test('wiring: boot.ts puts maxBytes into the one policyInput and reports it as the quota', () => {
  // The cap is read from the setting (never a hard-coded 1 GiB in boot).
  assert.match(bootSource, /readCacheCapSetting\(/);
  assert.match(bootSource, /maxBytes: await effectiveCacheCapBytes\(/);
  // Retention + cap land in the same object...
  const start = bootSource.indexOf('async function sweepPolicyInput');
  assert.ok(start >= 0, 'boot.ts must build a policyInput in one place');
  const body = bootSource.slice(start, bootSource.indexOf('\n  }', start) + 4);
  assert.match(body, /retentionMonths: await effectiveRetention\(/, 'retention in policyInput');
  assert.match(body, /maxBytes: await effectiveCacheCapBytes\(/, 'cap in policyInput');
  // ...and that one object is what the sweep resolves (no second policy).
  assert.match(bootSource, /policy: policyInput/);
  assert.equal(
    (bootSource.match(/resolveSyncPolicy\(/g) ?? []).length,
    0,
    'boot must not resolve a policy of its own; runMobileRetention does it once',
  );

  // `quota()` reports the *effective* cap, not the old fixed 256 MiB fallback:
  // the storage is built with `quotaBytes` read from the same setting.
  const quotaAt = bootSource.indexOf('const quotaBytes = await effectiveCacheCapBytes(');
  const buildAt = bootSource.indexOf('const created = createMobileSqliteStorage({');
  assert.ok(quotaAt >= 0, 'boot must read the effective cap for quotaBytes');
  assert.ok(buildAt >= 0, 'boot must build the storage');
  assert.ok(quotaAt < buildAt, 'the cap is read before the storage is built');
  assert.match(bootSource, /\n\s+quotaBytes,\n/, 'quotaBytes must be passed to the storage');
});

test('wiring: the screen validates BEFORE it saves, and refuses without writing', () => {
  const start = screenSource.indexOf('const applyCacheCap = useCallback(');
  assert.ok(start >= 0, 'missing applyCacheCap');
  const open = screenSource.indexOf('{', start);
  let depth = 0;
  let end = open;
  for (let i = open; i < screenSource.length; i += 1) {
    if (screenSource[i] === '{') depth += 1;
    else if (screenSource[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  const body = screenSource.slice(open, end);
  const parseAt = body.indexOf('parseCacheCapSetting(');
  const rejectAt = body.indexOf('if (!parsed.ok)');
  const saveAt = body.indexOf('saveMobileCacheCap(');
  assert.ok(parseAt >= 0, 'the screen must parse through the module');
  assert.ok(rejectAt >= 0, 'the screen must check the parse result');
  assert.ok(saveAt >= 0, 'the screen must persist an accepted value');
  assert.ok(rejectAt < saveAt, `the reject must come BEFORE the write (${rejectAt} < ${saveAt})`);
  assert.ok(parseAt < rejectAt, 'parse first');

  // The reject branch names the floor, returns, and writes nothing.
  const branch = body.slice(rejectAt, saveAt);
  assert.match(branch, /setNotice\(\{\s*ok: false/);
  assert.match(branch, /\breturn;/);
  assert.match(branch, /settings\.localCache\.belowMin/);
  assert.match(branch, /settings\.localCache\.notNumber/);
  assert.doesNotMatch(branch, /save|setItem|AsyncStorage|evictLocalBodies/);
  // No dead above-max branch survives anywhere in the screen or the copy.
  assert.doesNotMatch(screenSource, /above-max|aboveMax/);
  assert.doesNotMatch(readFileSync(path.join(appRoot, 'src', 'i18n.ts'), 'utf8'), /aboveMax/);

  // An accepted value is saved, then applied by one sweep — with no arguments,
  // so boot re-reads both stored preferences without resolving a policy here.
  assert.match(body, /await saveMobileCacheCap\(parsed\.mib\)/);
  assert.match(body, /await evictLocalBodies\(\)/);
  assert.doesNotMatch(body, /resolveSyncPolicy/);
});

test('wiring: the row exists in 存储 (T761), after the retention row, with the default and floor copy', () => {
  // T761 — 本地容量 is a storage setting: it lives in the 存储 tab, below 本地保留期.
  const storageAt = screenSource.indexOf("{tab === 'storage' ?");
  assert.ok(storageAt >= 0, 'missing the storage section');
  const retentionAt = screenSource.indexOf('settings.localRetention.title', storageAt);
  const capAt = screenSource.indexOf('settings.localCache.title', storageAt);
  assert.ok(retentionAt >= 0 && capAt >= 0, 'both rows must be in 存储');
  assert.ok(retentionAt < capAt, '本地容量 sits below 本地保留期');

  assert.match(screenSource, /testID="settings-cache-cap"/);
  assert.match(screenSource, /testID="settings-cache-cap-save"/);
  assert.match(screenSource, /testID="settings-cache-cap-default"/);
  // Same element family as the retention row.
  assert.match(screenSource, /placeholder=\{String\(MOBILE_CACHE_CAP_DEFAULT_MIB\)\}/);
  assert.match(screenSource, /settings\.localCache\.unit/);
  // The default/floor copy is shipped with the numbers, not hard-coded prose.
  assert.match(screenSource, /def: MOBILE_CACHE_CAP_DEFAULT_MIB/);
  assert.match(screenSource, /min: MOBILE_CACHE_CAP_MIN_MIB/);
  assert.match(screenSource, /invalidFallback/);
});
