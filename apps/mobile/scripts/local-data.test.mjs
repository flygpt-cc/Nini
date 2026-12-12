#!/usr/bin/env node
/**
 * The phone's local data layer (T649) — acceptance test.
 *
 *   node apps/mobile/scripts/local-data.test.mjs
 *
 * What is real here and what is faked:
 *
 *   - **real**: `SqliteStorage`, `LocalWebLayer`, the schema (v5), FTS5 search,
 *     the outbox, the mappers and the local-first rule. The driver is Node's own
 *     `node:sqlite` — the same `SqlExecutor` contract `expo-sqlite` implements —
 *     so the SQL, the transactions and the merge rules are the shipped ones.
 *   - **faked**: `expo-sqlite`'s native handle (the cipher test) and the
 *     Keychain (`vault`). Both are exactly the two things a node process cannot
 *     have, and both are injected seams in the product code.
 *
 * The device-only claims (`cipher_version`, wrong key, file header) are proven
 * on the simulator by `src/local/selfCheck.ts`; the report carries that output.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
/**
 * `NINI_CLIENT_DATA_SRC` exists because this repo can have **another task's
 * unfinished edits** in `packages/nini-client-data/src` (they are typed as part
 * of this program through the workspace path mapping). Pointing it at a clean
 * snapshot runs the identical test against the committed package. The default is
 * the working tree, so a normal CI run tests what will merge.
 */
const packageRoot = process.env.NINI_CLIENT_DATA_SRC
  ? path.resolve(process.env.NINI_CLIENT_DATA_SRC)
  : path.join(repoRoot, 'packages', 'nini-client-data');
const packageSrc = path.join(packageRoot, 'src');
const localSrc = path.join(appRoot, 'src', 'local');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------------------------------------ build */

/** Deepest directory containing both paths (rootDir for the throwaway build). */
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

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-local-'));
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

/**
 * Only the entry points are listed: `tsc` follows their imports, so the program
 * contains exactly what the phone loads (plus the Node driver the test uses).
 * Listing every file would drag in unrelated modules — including the composition
 * root that T647 is still authoring.
 */
const files = [
  path.join(packageSrc, 'index.ts'),
  path.join(packageSrc, 'entries', 'sqlite-core.ts'),
  path.join(packageSrc, 'infrastructure', 'sqlite', 'executor-node.ts'),
  path.join(localSrc, 'key.ts'),
  path.join(localSrc, 'vault.ts'),
  path.join(localSrc, 'cipher.ts'),
  path.join(localSrc, 'executor.ts'),
  path.join(localSrc, 'scope.ts'),
  path.join(localSrc, 'store.ts'),
  path.join(localSrc, 'view.ts'),
  path.join(localSrc, 'seam.ts'),
  path.join(localSrc, 'read.ts'),
  path.join(localSrc, 'writes.ts'),
];

/**
 * The two native modules are replaced by declarations: this process has no
 * `expo-sqlite` handle and no Keychain, and the product code imports them only
 * as types (the runtime handle is injected in every test).
 */
writeFileSync(
  path.join(outDir, 'shims.d.ts'),
  [
    "declare module 'expo-sqlite' {",
    '  export type SQLiteBindValue = any;',
    '  export const defaultDatabaseDirectory: string;',
    '  export function openDatabaseAsync(name: string, ...rest: any[]): Promise<SQLiteDatabase>;',
    '  export interface SQLiteDatabase {',
    '    execAsync(sql: string): Promise<void>;',
    '    getFirstAsync<T = any>(sql: string, params?: any): Promise<T | null>;',
    '    getAllAsync<T = any>(sql: string, params?: any): Promise<T[]>;',
    '    runAsync(sql: string, params?: any): Promise<{ changes: number; lastInsertRowId: number }>;',
    '    closeAsync(): Promise<void>;',
    '  }',
    '}',
  ].join('\n'),
);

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
    files: [...files, path.join(outDir, 'shims.d.ts')],
  }),
);

console.log(`[build] tsc -> ${outDir}`);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

/**
 * The compiled mobile files `require('@nini/client-data')`; the repo's workspace
 * link is not installed (`apps/mobile` consumes the package from source). Build
 * a two-entry shim that points at the compiled sources instead of copying them.
 */
const shim = path.join(outDir, 'node_modules', '@nini', 'client-data');
mkdirSync(shim, { recursive: true });
const buildRoot = path.join(outDir, 'build', path.relative(buildRootDir, packageSrc));
writeFileSync(
  path.join(shim, 'package.json'),
  JSON.stringify({ name: '@nini/client-data', version: '0.0.0-test', main: 'index.js' }),
);
// Wrapper files rather than an `exports` map: an exports target may not point
// outside its package directory, and these files must reach the throwaway build.
writeFileSync(
  path.join(shim, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(buildRoot, 'index.js'))});\n`,
);
writeFileSync(
  path.join(shim, 'sqlite-core.js'),
  `module.exports = require(${JSON.stringify(path.join(buildRoot, 'entries', 'sqlite-core.js'))});\n`,
);

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(buildRoot, relative));
const loadLocal = (name) =>
  require(path.join(outDir, 'build', path.relative(buildRootDir, localSrc), name));

const { NodeSqlExecutor } = load('infrastructure/sqlite/executor-node.js');
const { HOST0 } = load('index.js');
const { SCHEMA_VERSION, readSchemaVersion, MOBILE_SEGMENT } = load(
  'entries/sqlite-core.js',
);

const keyModule = loadLocal('key.js');
const vaultModule = loadLocal('vault.js');
const cipherModule = loadLocal('cipher.js');
const executorModule = loadLocal('executor.js');
const scopeModule = loadLocal('scope.js');
const storeModule = loadLocal('store.js');
const seamModule = loadLocal('seam.js');
const viewModule = loadLocal('view.js');
const readModule = loadLocal('read.js');
const writesModule = loadLocal('writes.js');

/* ------------------------------------------------------------------ key */

test('key: 32 random bytes → 64 hex, validated before it reaches PRAGMA', () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, index) => index);
  const hex = keyModule.generateDbKeyHex(() => bytes);
  assert.match(hex, /^[0-9a-f]{64}$/);
  assert.equal(hex.slice(0, 6), '000102');

  assert.equal(keyModule.isDbKeyHex(hex), true);
  assert.equal(keyModule.isDbKeyHex(hex.toUpperCase()), false, 'uppercase is not the stored form');
  assert.equal(keyModule.isDbKeyHex('abc'), false);
  assert.equal(keyModule.isDbKeyHex(null), false);

  assert.equal(keyModule.sqlcipherKeyPragma(hex), `PRAGMA key = "x'${hex}'"`);
  // The one injection surface (PRAGMA takes no binds) is closed by validation.
  assert.throws(() => keyModule.sqlcipherKeyPragma(`"'); DROP TABLE parts; --`), /64 hex/);

  assert.throws(() => keyModule.generateDbKeyHex(() => new Uint8Array(16)), /expected 32/);
});

/* ---------------------------------------------------------------- vault */

function fakeStore(initial = null, behaviour = {}) {
  const items = new Map();
  if (initial !== null) items.set(keyModule.DB_KEY_SECURE_STORE_KEY, initial);
  return {
    items,
    writes: 0,
    reads: 0,
    async getItemAsync(key) {
      this.reads += 1;
      if (behaviour.throwOnRead) throw new Error('keychain unavailable');
      return items.get(key) ?? null;
    },
    async setItemAsync(key, value) {
      this.writes += 1;
      if (behaviour.throwOnWrite) throw new Error('keychain read-only');
      items.set(key, value);
    },
  };
}

test('vault: first launch creates and stores exactly one 32-byte key', async () => {
  const store = fakeStore();
  const bytes = Uint8Array.from({ length: 32 }, () => 0xab);
  const created = await vaultModule.loadOrCreateDbKey(store, () => bytes);
  assert.equal(created.created, true);
  assert.equal(created.keyHex, 'ab'.repeat(32));
  assert.equal(store.writes, 1);
  assert.equal(store.items.get(keyModule.DB_KEY_SECURE_STORE_KEY), created.keyHex);

  // Second launch: no write, same key (a rewrite would orphan the ciphertext).
  const again = await vaultModule.loadOrCreateDbKey(store, () => {
    throw new Error('must not generate when a key exists');
  });
  assert.equal(again.created, false);
  assert.equal(again.keyHex, created.keyHex);
  assert.equal(store.writes, 1);
});

test('vault: an unreachable store is a failure, never a fresh key', async () => {
  const store = fakeStore(null, { throwOnRead: true });
  await assert.rejects(
    () => vaultModule.loadOrCreateDbKey(store, () => new Uint8Array(32)),
    (error) => error.name === 'DbKeyError' && error.code === 'secure-store-unavailable',
  );
  assert.equal(store.writes, 0, 'nothing may be written when the store cannot be read');
});

test('vault: a stored value that is not 64 hex is invalid, not regenerated', async () => {
  const store = fakeStore('not-a-key');
  await assert.rejects(
    () => vaultModule.loadOrCreateDbKey(store, () => new Uint8Array(32)),
    (error) => error.name === 'DbKeyError' && error.code === 'invalid-stored-key',
  );
  assert.equal(store.writes, 0);
});

/* --------------------------------------------------------------- cipher */

/** A fake `SQLiteDatabase` that records statements and can fail on a query. */
function fakeDb({ cipherVersion = '4.17.0 community', failSchemaRead = null, created } = {}) {
  const calls = [];
  const db = {
    calls,
    closed: false,
    async execAsync(sql) {
      calls.push({ kind: 'exec', sql });
    },
    async getFirstAsync(sql) {
      calls.push({ kind: 'get', sql });
      if (/cipher_version/i.test(sql)) return cipherVersion === '' ? null : { cipher_version: cipherVersion };
      if (/sqlite_master/i.test(sql)) {
        if (failSchemaRead) throw new Error(failSchemaRead);
        return { n: 0 };
      }
      return null;
    },
    async getAllAsync() {
      return [];
    },
    async runAsync() {
      return { changes: 1, lastInsertRowId: 1 };
    },
    async closeAsync() {
      db.closed = true;
    },
  };
  if (created) created.push(db);
  return db;
}

test('cipher: PRAGMA key is first, and cipher_version must be non-empty', async () => {
  const db = fakeDb();
  const result = await cipherModule.openEncryptedDatabase({
    databaseName: 'x',
    keyHex: 'ab'.repeat(32),
    open: async () => db,
  });
  assert.equal(result.cipherVersion, '4.17.0 community');
  assert.equal(db.calls[0].sql, `PRAGMA key = "x'${'ab'.repeat(32)}'"`);
  assert.equal(db.closed, false);
});

test('cipher: an empty cipher_version refuses the open (no plaintext fallback)', async () => {
  const db = fakeDb({ cipherVersion: '' });
  await assert.rejects(
    () =>
      cipherModule.openEncryptedDatabase({
        databaseName: 'x',
        keyHex: 'ab'.repeat(32),
        open: async () => db,
      }),
    (error) => error.name === 'CipherUnavailableError' && error.code === 'cipher-missing',
  );
  assert.equal(db.closed, true, 'the handle is closed so nothing can write through it');
  assert.equal(
    db.calls.filter((call) => /sqlite_master/i.test(call.sql)).length,
    0,
    'no schema statement may run on a non-SQLCipher build',
  );
});

test('cipher: a wrong key fails on the first schema read and writes nothing', async () => {
  const db = fakeDb({ failSchemaRead: 'file is not a database' });
  await assert.rejects(
    () =>
      cipherModule.openEncryptedDatabase({
        databaseName: 'x',
        keyHex: 'cd'.repeat(32),
        open: async () => db,
      }),
    (error) => error.name === 'CipherUnavailableError' && error.code === 'wrong-key',
  );
  assert.equal(db.closed, true);
  // Only read statements were issued: nothing can have modified the file.
  assert.equal(db.calls.filter((call) => call.kind === 'exec').length, 1);
  assert.equal(db.calls.filter((call) => call.kind === 'get').length, 2);
});

/* ------------------------------------------------------------- executor */

test('executor: values are narrowed to what expo-sqlite binds', () => {
  assert.deepEqual(executorModule.toBindValues([null, 'x', 1, 2n, new Uint8Array([1])]), [
    null,
    'x',
    1,
    2,
    new Uint8Array([1]),
  ]);
  assert.throws(() => executorModule.toBindValues([2n ** 60n]), /safe integer/);
  assert.throws(() => executorModule.toBindValues([Number.NaN]), /non-finite/);
});

test('executor: rollback is a no-op when nothing is open, and a real failure otherwise', async () => {
  const statements = [];
  const db = {
    async execAsync(sql) {
      statements.push(sql);
      if (sql === 'ROLLBACK' && db.noTransaction) throw new Error('cannot rollback - no transaction is active');
      if (sql === 'ROLLBACK' && db.realFailure) throw new Error('disk I/O error');
    },
    async getFirstAsync() {
      return null;
    },
    async getAllAsync() {
      return [];
    },
    async runAsync() {
      return { changes: 3, lastInsertRowId: 1 };
    },
  };
  const executor = executorModule.createExpoSqlExecutor(db);
  db.noTransaction = true;
  await executor.rollback();
  db.noTransaction = false;
  db.realFailure = true;
  await assert.rejects(() => executor.rollback(), /disk I\/O/);
  assert.equal(await executor.run('UPDATE x SET y = 1'), 3);
  assert.deepEqual(statements.slice(0, 1), ['ROLLBACK']);
});

test('executor: batch is one transaction and rolls back on a bad statement', async () => {
  const statements = [];
  let fail = false;
  const db = {
    async execAsync(sql) {
      statements.push(sql);
    },
    async getFirstAsync() {
      return null;
    },
    async getAllAsync() {
      return [];
    },
    async runAsync() {
      if (fail) throw new Error('constraint');
      return { changes: 2, lastInsertRowId: 1 };
    },
  };
  const executor = executorModule.createExpoSqlExecutor(db);
  const changed = await executor.batch([
    { sql: 'INSERT INTO t VALUES (?)', params: [1] },
    { sql: 'INSERT INTO t VALUES (?)', params: [2] },
  ]);
  assert.equal(changed, 4);
  assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'COMMIT']);

  statements.length = 0;
  fail = true;
  await assert.rejects(
    () => executor.batch([{ sql: 'INSERT INTO t VALUES (?)', params: [1] }]),
    /constraint/,
  );
  assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'ROLLBACK']);
});

/* ---------------------------------------------------------------- scope */

test('scope: the package formula names the database, and a blank server is refused', () => {
  const scope = scopeModule.mobileAccountScope('srv-1');
  assert.equal(scope.user_id, 'mobile');
  assert.match(scope.account_key, /^[0-9a-f]{16}$/);
  assert.equal(scopeModule.mobileDatabaseName(scope), `nini-client-${scope.account_key}`);
  assert.throws(() => scopeModule.mobileAccountScope('   '), /server_id is required/);
  // Same server → same name (a second formula would open a second database).
  assert.equal(
    scopeModule.mobileDatabaseName(scopeModule.mobileAccountScope('srv-1', 'mobile')),
    scopeModule.mobileDatabaseName(scope),
  );
});

test('store: the mobile budget is MOBILE_SEGMENT (80 KB / 48 rows)', () => {
  const options = storeModule.mobileSqliteStorageOptions({ executor: { exec() {} } });
  assert.deepEqual(options.searchIndex, { segmentBytes: 80 * 1024, segmentRows: 48 });
  assert.equal(options.searchIndex.segmentBytes, MOBILE_SEGMENT.batchBytes);
  assert.equal(options.searchIndex.segmentRows, MOBILE_SEGMENT.batchRows);
  assert.equal(options.searchScope, 'full');
  assert.equal(storeModule.MOBILE_LOCAL_QUOTA_BYTES, 256 * 1024 * 1024);
});

/* --------------------------------------------- real storage + local layer */

const SESSION = {
  id: 's1',
  title: '旧名字',
  cwd: '/tmp',
  model: 'test/model',
  status: 'idle',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  account_id: 'acct',
  rev: 3,
  server_seq: 9,
  deleted: 0,
};

function message(id, text, at) {
  return {
    id,
    session_id: 's1',
    role: 'user',
    created_at: at,
    account_id: 'acct',
    rev: 1,
    server_seq: 9,
    deleted: 0,
  };
}

function part(id, messageId, text) {
  return {
    id,
    message_id: messageId,
    session_id: 's1',
    type: 'text',
    text,
    account_id: 'acct',
    rev: 1,
    server_seq: 9,
    deleted: 0,
  };
}

async function openLayer(overrides = {}) {
  const executor = new NodeSqlExecutor({ path: ':memory:' });
  const storage = storeModule.createMobileSqliteStorage({ executor, ...overrides });
  await storage.open(scopeModule.mobileAccountScope('srv-test'));
  const layer = seamModule.createMobileLocalSeam(storage);
  return { executor, storage, layer };
}

/** Wait until `check()` is truthy (the indexer runs on timers, not inline). */
async function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('storage: schema_version is the package version (5), not a mobile-local one', async () => {
  const { executor, storage } = await openLayer();
  // The constant the Web/desktop/Node builds stamp, and what the file says.
  assert.equal(SCHEMA_VERSION, 5);
  assert.equal(await readSchemaVersion(executor), 5);
  const row = await storage.for(HOST0).get('meta', 'schema_version');
  assert.equal(row ? Number(row.value) : null, 5);
  await storage.close();
});

test('read: local-first returns the cached transcript with parts attached', async () => {
  const { storage, layer } = await openLayer();
  const written = await layer.writeSession({
    session: SESSION,
    messages: [message('m1', 'hello', '2026-01-01T00:00:01Z')],
    parts: [part('p1', 'm1', 'hello world')],
  });
  assert.equal(written, 3);

  const hit = await readModule.readLocalSession({ layer }, 's1');
  assert.ok(hit, 'a stored body is a hit');
  assert.equal(hit.history.session?.title, '旧名字');
  assert.equal(hit.history.messages.length, 1);
  assert.equal(hit.history.messages[0].parts?.[0].text, 'hello world');
  assert.equal(viewModule.sessionFromLocalRow(SESSION)?.id, 's1');
  await storage.close();
});

test('read: a summary row without a body is a MISS (undefined is not empty)', async () => {
  const { storage, layer } = await openLayer();
  // A list back-fill writes the row only.
  await layer.writeSummaries([SESSION]);
  assert.equal(await readModule.readLocalSession({ layer }, 's1'), null);
  const rows = await readModule.readLocalSessionRows({ layer });
  assert.equal(viewModule.sessionsFromLocalRows(rows).length, 1);
  // A malformed row (no status) is dropped, not repaired into `idle`.
  assert.equal(viewModule.sessionFromLocalRow({ id: 'x', created_at: 'a', updated_at: 'b' }), null);
  await storage.close();
});

test('read: back-fill turns a network answer into a local hit', async () => {
  const { storage, layer } = await openLayer();
  const wrote = await readModule.backfillLocalSession(
    { layer },
    {
      session: viewModule.sessionFromLocalRow(SESSION),
      messages: [
        {
          id: 'm9',
          session: 's1',
          role: 'assistant',
          created_at: '2026-01-01T00:00:09Z',
          parts: [{ id: 'p9', message_id: 'm9', type: 'text', text: 'from network' }],
        },
      ],
    },
  );
  assert.equal(wrote, 3, 'session + message + part');
  const hit = await readModule.readLocalSession({ layer }, 's1');
  assert.ok(hit);
  assert.equal(hit.history.messages[0].parts?.[0].text, 'from network');
  await storage.close();
});

test('read: the row list can be narrowed to one agent (T754 seed), and omitting it is byte-identical', async () => {
  const { storage, layer } = await openLayer();
  // Three rows as the daemon stamps them: the protocol field is `agent`.
  await layer.writeSummaries([
    { ...SESSION, id: 'core-1', agent: 'nini', updated_at: '2026-01-01T00:00:03Z' },
    { ...SESSION, id: 'core-2', agent: 'nini', updated_at: '2026-01-01T00:00:02Z' },
    { ...SESSION, id: 'acp-1', agent: 'opencode', updated_at: '2026-01-01T00:00:01Z' },
  ]);
  // No options ⇒ every usable row (the pre-T754 answer; storage order).
  const all = await readModule.readLocalSessionRows({ layer });
  assert.deepEqual(all.map((row) => row.id).sort(), ['acp-1', 'core-1', 'core-2']);
  // The filter is exactly the daemon's `?agent=` rule (api/session-agent.ts).
  const nini = await readModule.readLocalSessionRows({ layer }, { agentId: 'nini' });
  assert.deepEqual(nini.map((row) => row.id).sort(), ['core-1', 'core-2']);
  const none = await readModule.readLocalSessionRows({ layer }, { agentId: 'nobody' });
  assert.deepEqual(none, []);
  await storage.close();
});

test('search: local FTS5 finds the text and reports the capability honestly', async () => {
  // Deterministic indexer clock: the production debounce is 3 s (a phone should
  // not rebuild while a turn is still streaming); the test must not sleep it out.
  const { storage, layer } = await openLayer({
    searchIndex: {
      segmentBytes: storeModule.MOBILE_SEARCH_INDEX.segmentBytes,
      segmentRows: storeModule.MOBILE_SEARCH_INDEX.segmentRows,
      debounceMs: 0,
      yieldMs: 0,
    },
  });
  assert.equal(storage.for(HOST0).searchCapability, 'fts5');
  assert.equal(storage.for(HOST0).minChars('all'), 3);
  await layer.writeSession({
    session: SESSION,
    messages: [message('m1', 'x', '2026-01-01T00:00:01Z')],
    parts: [part('p1', 'm1', '登录流程跑通了 mobile sqlcipher')],
  });
  await storage.startSearchIndex();
  const hit = await waitFor(async () => {
    const page = await storage.for(HOST0).search({ text: '登录流程' });
    return page.status === 'ok' && page.items.length > 0 ? page : null;
  });
  assert.ok(hit, 'the indexer built the segment within the test window');
  const result = hit;
  assert.equal(result.status, 'ok');
  assert.equal(result.items.length, 1, JSON.stringify(result));
  assert.equal(result.items[0].sessionId, 's1');
  assert.equal(result.items[0].partId, 'p1');

  const miss = await storage.for(HOST0).search({ text: '完全不存在' });
  assert.equal(miss.status, 'ok');
  assert.equal(miss.items.length, 0, JSON.stringify(miss));
  await storage.close();
});

test('write: the intent is durable before the send and a failure restores the row', async () => {
  const { storage, layer } = await openLayer();
  await layer.writeSession({ session: SESSION, messages: [], parts: [] });
  const stored = await layer.readSession('s1');
  const base = stored.session;

  const localId = `rename:s1:test`;
  const handle = await writesModule.enqueueLocalWrite(
    layer,
    {
      kind: 'rename',
      localId,
      sessionId: 's1',
      clientRequestId: localId,
      payload: { title: '新名字' },
      rows: [
        {
          store: 'sessions',
          doc: writesModule.optimisticSessionDoc(base, { title: '新名字' }),
        },
      ],
      base,
    },
    () => undefined,
  );
  assert.ok(handle);
  // Durable *before* any send: the outbox holds the intent and the row shows it.
  const pending = await layer.pendingWrites();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, 'rename');
  assert.equal((await layer.readSession('s1')).session.title, '新名字');

  // The request fails → the outbox rolls the stored row back.
  const restored = await writesModule.rejectLocalWrite(layer, localId, new Error('offline'), () => undefined);
  assert.equal(restored, true);
  assert.equal((await layer.readSession('s1')).session.title, '旧名字');
  const after = await layer.pendingWrites();
  assert.equal(after.length, 0, 'a failed intent is settled, not replayed forever');

  // A successful ack writes the server's row under the canonical id.
  const id2 = `rename:s1:test2`;
  await writesModule.enqueueLocalWrite(layer, {
    kind: 'rename',
    localId: id2,
    sessionId: 's1',
    clientRequestId: id2,
    payload: { title: '服务端名字' },
    rows: [{ store: 'sessions', doc: writesModule.optimisticSessionDoc(base, { title: '服务端名字' }) }],
    base,
  });
  await writesModule.ackLocalWrite(layer, id2, {
    rows: [{ store: 'sessions', doc: writesModule.optimisticSessionDoc(base, { title: '服务端名字', rev: 4 }) }],
    server_id: 's1',
  });
  const settled = await layer.readSession('s1');
  assert.equal(settled.session.title, '服务端名字');
  assert.equal(settled.session.rev, 4);
  assert.equal((await layer.pendingWrites()).length, 0);
  await storage.close();
});

test('write: no local layer is a no-op, never a throw', async () => {
  assert.equal(
    await writesModule.enqueueLocalWrite(null, {
      kind: 'pin',
      localId: 'x',
      sessionId: 's1',
      clientRequestId: 'x',
      payload: { pinned: true },
      rows: [],
      base: null,
    }),
    null,
  );
  assert.equal(await writesModule.ackLocalWrite(null, 'x'), false);
  assert.equal(await writesModule.rejectLocalWrite(null, 'x', 'nope'), false);
  assert.match(writesModule.newLocalRequestId(), /^[0-9a-f]{16}$|^t[0-9a-f]+$/);
});
