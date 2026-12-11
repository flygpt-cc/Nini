#!/usr/bin/env node
/**
 * `npm run test:pack` — the acceptance test for "this package is installable".
 *
 * Nothing here touches the repo: everything happens in two temp dirs.
 *
 *   1. `npm pack`                → a real tgz (runs `prepack` → `npm run build`)
 *   2. `npm init -y` + `npm i`   → install that tgz into an empty project
 *   3. run `esm.mjs` / `cjs.cjs` → import *and execute* both module formats
 *   4. `tsc --noEmit`            → type-check a consumer under `bundler` and
 *                                  `nodenext`, plus a DOM-free core-only file
 *   5. sub-path isolation        → the core entry's module closure contains no
 *                                  IndexedDB / BroadcastChannel code, and the
 *                                  browser adapters only load when imported
 *   6. `/sqlite`                 → the export mapping is in the *installed*
 *                                  manifest and every target exists in the
 *                                  tarball; then open → put → get → close on a
 *                                  temp file, stamped with `SCHEMA_VERSION`
 *
 * Any failure exits non-zero and prints the real stderr.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, '..');
const repoRoot = path.resolve(packageDir, '..', '..');
const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const PKG = '@nini/client-data';

const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nini-client-data-pack-')));
const packDir = path.join(tmpRoot, 'pack');
const consumerDir = path.join(tmpRoot, 'consumer');

let step = 'init';
function fail(message, detail) {
  console.error(`\npack-smoke: FAILED at "${step}": ${message}`);
  if (detail) console.error(String(detail).trimEnd());
  console.error(`\npack-smoke: artifacts kept at ${tmpRoot}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false' },
    });
  } catch (error) {
    fail(
      `${command} ${args.join(' ')} exited ${error.status ?? '?'}`,
      `${error.stdout ?? ''}${error.stderr ?? ''}`,
    );
  }
}

/* ------------------------------------------------------------------ 1. pack */
step = 'npm pack';
run('mkdir', ['-p', packDir]);
run('npm', ['pack', '--pack-destination', packDir], { cwd: packageDir });
const tgz = readdirSync(packDir).find((file) => file.endsWith('.tgz'));
if (!tgz) fail(`no .tgz produced in ${packDir}`);
const tarball = path.join(packDir, tgz);

/* -------------------------------------------------------------- 2. install */
step = 'npm install';
run('mkdir', ['-p', consumerDir]);
run('npm', ['init', '-y'], { cwd: consumerDir });
// The consumer is a modern ESM project; `cjs.cjs` stays CommonJS by extension.
const manifestPath = path.join(consumerDir, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.type = 'module';
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
run('npm', ['install', tarball, '--no-audit', '--no-fund'], { cwd: consumerDir });

const installed = path.join(consumerDir, 'node_modules', PKG);
if (!existsSync(installed)) fail(`npm install did not link ${PKG}`);

/* ------------------------------------------------- 3. execute ESM and CJS */
const SCOPE = `{ server_id: 'srv-local', user_id: 'u-1', account_key: 'acct0000000000001' }`;
const DOC = `{
  id: 'ses_1',
  account_id: 'acct0000000000001',
  rev: 1,
  server_seq: 0,
  deleted: 0,
  updated_at: '2026-01-01T00:00:00.000Z',
  title: 'pack smoke',
}`;

const body = (imports, mode) => `${imports}
const scope = ${SCOPE};
const doc = ${DOC};

async function main() {
  const storage = new MemoryStorage();
  await storage.open(scope);
  const host = storage.for(HOST0);
  await host.put('sessions', [doc]);
  const rows = await host.scan('sessions');
  assert.equal(rows.length, 1, 'scan() must return the one written row');
  assert.equal(rows[0].id, 'ses_1', 'row id survives the round trip');
  assert.equal(rows[0].title, 'pack smoke', 'row payload survives the round trip');
  assert.equal(keyOf(HOST0, 'ses_1'), 'host0:ses_1', 'keyOf() is reachable from the root entry');
  await storage.close();
  console.log('${mode} ok — ' + rows.length + ' row via MemoryStorage.open/put/scan + keyOf()');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;

writeFileSync(
  path.join(consumerDir, 'esm.mjs'),
  body(
    `import assert from 'node:assert/strict';
import { MemoryStorage } from '${PKG}/memory';
import { HOST0, keyOf } from '${PKG}';`,
    'esm ',
  ),
);
writeFileSync(
  path.join(consumerDir, 'cjs.cjs'),
  body(
    `const assert = require('node:assert/strict');
const { MemoryStorage } = require('${PKG}/memory');
const { HOST0, keyOf } = require('${PKG}');`,
    'cjs ',
  ),
);

step = 'node esm.mjs';
const esmOut = run(process.execPath, ['esm.mjs'], { cwd: consumerDir });
step = 'node cjs.cjs';
const cjsOut = run(process.execPath, ['cjs.cjs'], { cwd: consumerDir });

/* ------------------------------------------------------- 4. real type check */
const consumerTs = `import { HOST0, STORE_NAMES, keyOf } from '${PKG}';
import type { AccountScope, HostStorage, StoragePort, StoreName } from '${PKG}';
import { DB_VERSION, IndexedDbStorage } from '${PKG}/indexeddb';
import type { IndexedDbStorageOptions, IndexSpec } from '${PKG}/indexeddb';
import { MemoryStorage } from '${PKG}/memory';
import { createNodeSqliteStorage } from '${PKG}/sqlite';
import type { NodeSqliteStorageOptions } from '${PKG}/sqlite';

const store: StoreName = 'sessions';
const scope: AccountScope = { server_id: 'srv', user_id: 'u', account_key: 'acct' };
const options: IndexedDbStorageOptions = { databaseName: 'consumer' };
const index: IndexSpec = { name: 'host_updated', keyPath: ['host_id', 'updated_at'] };
const sqliteOptions: NodeSqliteStorageOptions = { path: ':memory:' };

export function touch(port: StoragePort): HostStorage {
  return port.for(HOST0);
}

export const summary = {
  store,
  stores: STORE_NAMES.length,
  key: keyOf(HOST0, 'ses_1'),
  account: scope.account_key,
  version: DB_VERSION,
  indexes: [index.name],
  memory: new MemoryStorage(),
  idb: (): IndexedDbStorage => new IndexedDbStorage(options),
  sqlite: (): StoragePort => createNodeSqliteStorage(sqliteOptions),
};
`;

// No `DOM` lib: proves the core entry never leaks a DOM type into node/RN builds.
const consumerCoreTs = `import { HOST0, advanceCursorDoc, emptyCursorDoc } from '${PKG}';
import type { CursorDoc, StoragePort, TransportPort } from '${PKG}';

const now = '2026-01-01T00:00:00.000Z';
export const cursor: CursorDoc = advanceCursorDoc(emptyCursorDoc(now), 1, now);
export const host: string = HOST0;
export const ports = null as unknown as [StoragePort, TransportPort];
`;

writeFileSync(path.join(consumerDir, 'consumer.ts'), consumerTs);
writeFileSync(path.join(consumerDir, 'consumer-core.ts'), consumerCoreTs);

const typecheck = (label, file, flags) => {
  step = `tsc ${label}`;
  run(tsc, ['--noEmit', '--strict', ...flags, file], { cwd: consumerDir });
  return label;
};

const bundler = typecheck('bundler', 'consumer.ts', [
  '--target',
  'es2022',
  '--lib',
  'es2022,dom,dom.iterable',
  '--module',
  'esnext',
  '--moduleResolution',
  'bundler',
]);
const nodenext = typecheck('nodenext', 'consumer.ts', [
  '--target',
  'es2022',
  '--lib',
  'es2022,dom,dom.iterable',
  '--module',
  'nodenext',
  '--moduleResolution',
  'nodenext',
]);
const noDom = typecheck('core-without-DOM-lib', 'consumer-core.ts', [
  '--target',
  'es2022',
  '--lib',
  'es2022',
  '--module',
  'esnext',
  '--moduleResolution',
  'bundler',
]);

/* ------------------------------------------------------- 5. sub-path isolation */
const distDir = path.join(installed, 'dist');
const strip = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

function closure(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const code = readFileSync(file, 'utf8');
    for (const match of code.matchAll(/(?:from|import)\s*(?:\(\s*)?['"](\.[^'"]+)['"]/g)) {
      stack.push(path.resolve(path.dirname(file), match[1]));
    }
  }
  return seen;
}

const FORBIDDEN = [
  'IndexedDbStorage',
  'BroadcastChannel',
  'BROADCAST_CHANNEL_NAME',
  'createWebLocksLeaderLock',
  'navigator.locks',
  'indexedDB',
  'localStorage',
  'window.',
  'process.',
];

step = 'isolation';
const coreEntry = path.join(distDir, 'esm', 'entries', 'core.js');
const coreClosure = closure(coreEntry);
const relative = (file) => path.relative(distDir, file).split(path.sep).join('/');

// `kernel/` belongs here: it is the innermost layer (order -1), pure by
// construction, and domain/application may import it. It was missing from this
// allow-list until the timer helper moved there (T638) — the check then reported
// the pristine kernel modules as "non-core", which is the opposite of the fact.
const strayModules = [...coreClosure].filter(
  (file) => !/^esm\/(kernel|domain|application|entries)\//.test(relative(file)),
);
if (strayModules.length > 0) {
  fail(`core entry pulls non-core modules: ${strayModules.map(relative).join(', ')}`);
}

const leaking = [];
for (const file of coreClosure) {
  const code = strip(readFileSync(file, 'utf8'));
  for (const token of FORBIDDEN) {
    if (code.includes(token)) leaking.push(`${relative(file)}: ${token}`);
  }
}
if (leaking.length > 0) {
  fail(`core entry references platform API in code: ${leaking.join('; ')}`);
}

// The browser adapters exist, are reachable, and only load when imported.
const idbClosure = closure(path.join(distDir, 'esm', 'entries', 'indexeddb.js'));
if (![...idbClosure].some((file) => relative(file).endsWith('storage-indexeddb.js'))) {
  fail('the /indexeddb entry does not reach storage-indexeddb.js');
}
// Everything /indexeddb adds on top of core must be an adapter module; the
// shared domain/application files are expected (core owns them).
const idbExtra = [...idbClosure].filter((file) => !coreClosure.has(file));
// `kernel/` is allowed for the same reason as in the core closure: an adapter may
// pull a pure kernel helper the core entry happens not to use (search-text here).
const idbStray = idbExtra.filter(
  (file) => !/^esm\/(kernel|infrastructure|composition|entries)\//.test(relative(file)),
);
if (idbExtra.length === 0) fail('/indexeddb adds no module on top of core');
if (idbStray.length > 0) {
  fail(`/indexeddb pulls unexpected modules: ${idbStray.map(relative).join(', ')}`);
}

// Runtime proof for CJS: nothing IndexedDB/BroadcastChannel-shaped is required
// until the sub-path is imported explicitly.
writeFileSync(
  path.join(consumerDir, 'isolation.cjs'),
  `const assert = require('node:assert/strict');
const ROOT = ${JSON.stringify(path.join(consumerDir, 'node_modules', PKG))};
const loadedNow = () =>
  Object.keys(require.cache)
    .filter((file) => file.startsWith(ROOT))
    .map((file) => file.slice(ROOT.length + 1).split('\\\\').join('/'));

require('${PKG}');
const coreOnly = loadedNow();
assert.ok(coreOnly.length >= 10, 'core should load its own modules, got ' + coreOnly.length);
assert.equal(
  coreOnly.length,
  ${coreClosure.size},
  'the CJS core graph must match the ESM one (' + coreOnly.join(', ') + ')',
);
const bad = coreOnly.filter((file) => /(indexeddb|channel-broadcast|lock-weblocks|composition)/.test(file));
assert.deepEqual(bad, [], 'core required platform adapters: ' + bad.join(', '));

const seen = new Set(coreOnly);
const { IndexedDbStorage, DB_VERSION } = require('${PKG}/indexeddb');
const idbOnly = loadedNow().filter((file) => !seen.has(file));
assert.equal(typeof IndexedDbStorage, 'function');
// Compare with the published constant, not a literal: this assertion said 3
// while the schema had already moved to 4, then 5. A version check that has to
// be hand-edited is a version check that goes stale silently.
assert.equal(DB_VERSION, require('${PKG}').SCHEMA_VERSION);
assert.ok(
  idbOnly.some((file) => file.includes('storage-indexeddb')),
  '/indexeddb must load storage-indexeddb only now',
);

const { createWebDataLayer } = require('${PKG}/web');
assert.equal(typeof createWebDataLayer, 'function', '/web must export createWebDataLayer');
process.stdout.write(
  'isolation ok — core required ' + coreOnly.length + ' modules, 0 platform adapters; /indexeddb added ' + idbOnly.length + '\\n',
);
`,
);
step = 'node isolation.cjs';
const isolationOut = run(process.execPath, ['isolation.cjs'], { cwd: consumerDir });

/* -------------------------------------------------- 6. the /sqlite entry */
step = 'sqlite export';
// The mapping is asserted against the *installed* manifest, not the repo one:
// `npm pack` drops files `files` does not list, and a mapping to a file the
// tarball never carried is an import that fails only after publish.
const installedManifest = JSON.parse(readFileSync(path.join(installed, 'package.json'), 'utf8'));
const sqliteExport = installedManifest.exports?.['./sqlite'];
if (!sqliteExport) fail('the installed package.json has no "./sqlite" export');
const sqliteConditions = Object.keys(sqliteExport).sort().join(',');
if (sqliteConditions !== 'import,require,types') {
  fail(`exports["./sqlite"] must carry exactly types/import/require, got ${sqliteConditions}`);
}
for (const [condition, target] of Object.entries(sqliteExport)) {
  if (typeof target !== 'string') fail(`exports["./sqlite"].${condition} is not a path`);
  if (!existsSync(path.join(installed, target))) {
    fail(`exports["./sqlite"].${condition} points at a file the tarball does not carry: ${target}`);
  }
}

writeFileSync(
  path.join(consumerDir, 'sqlite.mjs'),
  `import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 'node:sqlite' is the driver the entry needs, not a dependency: Node < 22.5
// ships neither. The file assertions above already proved the export is in the
// tarball; here we only skip the *runtime* proof. CI runs this matrix on Node 20.
try {
  await import('node:sqlite');
} catch {
  console.log('sqlite skipped — ' + process.version + ' has no node:sqlite');
  process.exit(0);
}

const { HOST0, SCHEMA_VERSION } = await import('${PKG}');
const { createNodeSqliteStorage, NodeSqlExecutor } = await import('${PKG}/sqlite');

assert.equal(typeof createNodeSqliteStorage, 'function', '/sqlite must export createNodeSqliteStorage');
assert.equal(typeof NodeSqlExecutor, 'function', '/sqlite must export NodeSqlExecutor');

const dir = mkdtempSync(path.join(os.tmpdir(), 'nini-sqlite-smoke-'));
const file = path.join(dir, 'smoke.db');

const storage = createNodeSqliteStorage({ path: file });
await storage.open({ server_id: 'srv-local', user_id: 'u-1', account_key: 'smoke' });
const host = storage.for(HOST0);
await host.put('sessions', [{ id: 'ses_1', rev: 1, title: 'sqlite smoke' }]);
const row = await host.get('sessions', 'ses_1');
assert.equal(row?.id, 'ses_1', 'get() returns the key that was written');
assert.equal(row?.title, 'sqlite smoke', 'the document survives the round trip');
await storage.close();

// Read the stamp back through the driver the package ships (no new dependency
// and no direct 'node:sqlite' import here): user_version is what a bare
// sqlite3 shell sees, meta.schema_version is the runtime contract.
const probe = new NodeSqlExecutor({ path: file });
const userVersion = Number(probe.get('PRAGMA user_version')?.user_version);
const metaVersion = Number(
  probe.get("SELECT value FROM meta WHERE key = 'schema_version'")?.value,
);
probe.close();
rmSync(dir, { recursive: true, force: true });

assert.equal(userVersion, SCHEMA_VERSION, 'PRAGMA user_version must equal the packaged SCHEMA_VERSION');
assert.equal(metaVersion, SCHEMA_VERSION, 'meta.schema_version must agree with user_version');
console.log(
  'sqlite ok — open/put/get/close on a temp file, user_version=' +
    userVersion +
    '=SCHEMA_VERSION',
);
`,
);
step = 'node sqlite.mjs';
const sqliteOut = run(process.execPath, ['sqlite.mjs'], { cwd: consumerDir });

/* ------------------------------------------------------------------ report */
console.log(`pack-smoke: tarball      ${tgz}`);
console.log(`pack-smoke: ${esmOut.trim()}`);
console.log(`pack-smoke: ${cjsOut.trim()}`);
console.log(
  `pack-smoke: types ok     tsc --noEmit: ${bundler}, ${nodenext}, ${noDom} (no DOM lib)`,
);
console.log(`pack-smoke: ${isolationOut.trim()}`);
console.log(`pack-smoke: ${sqliteOut.trim()}`);
console.log(
  `pack-smoke: PASS — core closure ${coreClosure.size} files, 0 platform tokens, 0 DOM modules`,
);
