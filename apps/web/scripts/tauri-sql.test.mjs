#!/usr/bin/env node
/**
 * Desktop SQL executor (`src/lib/tauriSqlExecutor.ts`, T648).
 *
 *   node apps/web/scripts/tauri-sql.test.mjs
 *
 * The Rust side is stubbed through a fake `invoke`, exactly like
 * `desktop-upload.test.mjs` stubs `window.__TAURI__`: the point is to pin the
 * **wire contract** `nini-client-db` actually implements, without a Tauri build,
 * a keychain or a real database.
 *
 * What must hold:
 *
 *   1. every `SqlExecutor` call maps to the documented command, with the
 *      documented payload (`db_all` / `db_run` / `db_exec` / `db_batch`);
 *   2. `begin` → `commit` / `rollback` are the same three statements, in order
 *      (`BEGIN IMMEDIATE`, `COMMIT`, `ROLLBACK`) — a transaction is explicit
 *      state, never a driver callback;
 *   3. an `invoke` rejection becomes an `Error` that names the command and keeps
 *      the original as `cause` — nothing is swallowed;
 *   4. `rollback()` is a no-op when no transaction is open (the `finally`
 *      backstop `SqliteStorage` relies on), but a real failure still throws;
 *   5. blobs travel as `{"$b64": …}` in both directions (the crate's ABI), a
 *      value SQLite cannot represent is refused **locally** instead of failing
 *      in Rust;
 *   6. in a plain browser there is no bridge, so nothing is enabled.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const libFile = path.resolve(here, '..', 'src', 'lib', 'tauriSqlExecutor.ts');

const {
  createTauriSqlExecutor,
  decodeRow,
  encodeValue,
  isTauriRuntime,
  tauriDbCipher,
  tauriInvokeBridge,
} = await import(pathToFileURL(libFile).href);

/** A fake `invoke` that records every call and answers from `handler`. */
function fake(handler = async () => null) {
  const calls = [];
  return {
    calls,
    invoke: async (command, args) => {
      calls.push({ command, args });
      return handler(command, args);
    },
  };
}

test('each SqlExecutor call sends the documented command and payload', async () => {
  const bridge = fake(async (command) => {
    if (command === 'db_all') return [{ id: 1, body: 'hi' }];
    if (command === 'db_run' || command === 'db_batch') return 2;
    return null;
  });
  const exec = createTauriSqlExecutor(bridge);

  await exec.exec('CREATE TABLE t (id INTEGER)');
  const rows = await exec.all('SELECT id, body FROM t WHERE id = ?1', [1]);
  const changed = await exec.run('INSERT INTO t (id) VALUES (?1)', [7]);
  const batched = await exec.batch([
    { sql: 'INSERT INTO t (id) VALUES (?1)', params: [1] },
    { sql: 'DELETE FROM t WHERE id = ?1' },
  ]);

  assert.deepEqual(bridge.calls, [
    { command: 'db_exec', args: { sql: 'CREATE TABLE t (id INTEGER)' } },
    {
      command: 'db_all',
      args: { sql: 'SELECT id, body FROM t WHERE id = ?1', params: [1] },
    },
    { command: 'db_run', args: { sql: 'INSERT INTO t (id) VALUES (?1)', params: [7] } },
    {
      command: 'db_batch',
      args: {
        stmts: [
          { sql: 'INSERT INTO t (id) VALUES (?1)', params: [1] },
          { sql: 'DELETE FROM t WHERE id = ?1', params: [] },
        ],
      },
    },
  ]);
  assert.deepEqual(rows, [{ id: 1, body: 'hi' }]);
  assert.equal(changed, 2);
  assert.equal(batched, 2);
});

test('get() reads the first row and undefined when there is none', async () => {
  let answer = [{ value: 'x' }];
  const bridge = fake(async () => answer);
  const exec = createTauriSqlExecutor(bridge);

  assert.deepEqual(await exec.get('SELECT value FROM t'), { value: 'x' });
  answer = [];
  assert.equal(await exec.get('SELECT value FROM t LIMIT 1'), undefined);
  assert.deepEqual(bridge.calls[1], {
    command: 'db_all',
    args: { sql: 'SELECT value FROM t LIMIT 1', params: [] },
  });
});

test('begin / commit / rollback are the three statements, in order', async () => {
  const bridge = fake();
  const exec = createTauriSqlExecutor(bridge);

  await exec.begin();
  await exec.exec('INSERT INTO t (id) VALUES (1)');
  await exec.commit();
  await exec.begin();
  await exec.rollback();

  assert.deepEqual(
    bridge.calls.map((call) => [call.command, call.args.sql]),
    [
      ['db_exec', 'BEGIN IMMEDIATE'],
      ['db_exec', 'INSERT INTO t (id) VALUES (1)'],
      ['db_exec', 'COMMIT'],
      ['db_exec', 'BEGIN IMMEDIATE'],
      ['db_exec', 'ROLLBACK'],
    ],
  );
});

test('a rejected invoke becomes an Error naming the command, with the cause kept', async () => {
  const failure = new Error('table t has no column named nope');
  const exec = createTauriSqlExecutor(fake(async () => Promise.reject(failure)));

  const error = await exec.run('INSERT INTO t (nope) VALUES (1)').then(
    () => assert.fail('must reject'),
    (rejected) => rejected,
  );
  assert.ok(error instanceof Error, 'non-Error rejection must still be an Error');
  assert.match(error.message, /tauri db_run failed/);
  assert.match(error.message, /no column named nope/);
  assert.equal(error.cause, failure);

  // Tauri rejects a command with `Err(String)` — a bare string, not an Error.
  const stringExec = createTauriSqlExecutor(
    fake(async () => Promise.reject('database is locked')),
  );
  const stringError = await stringExec.exec('BEGIN IMMEDIATE').then(
    () => assert.fail('must reject'),
    (rejected) => rejected,
  );
  assert.ok(stringError instanceof Error);
  assert.match(stringError.message, /tauri db_exec failed: database is locked/);
});

test('rollback is a no-op when no transaction is open, but a real error still throws', async () => {
  let answer = async () => {
    throw new Error('cannot rollback - no transaction is active');
  };
  const exec = createTauriSqlExecutor(fake((command) => answer(command)));

  await exec.rollback(); // must not throw: this is the `finally` backstop

  answer = async () => {
    throw new Error('disk I/O error');
  };
  const error = await exec.rollback().then(
    () => assert.fail('a real rollback failure must not be swallowed'),
    (rejected) => rejected,
  );
  assert.match(error.message, /disk I\/O error/);
});

test('blobs use the {"$b64": …} envelope in both directions', async () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252]);
  const bridge = fake(async (command) =>
    command === 'db_all'
      ? [{ id: 1, vec: { $b64: Buffer.from(bytes).toString('base64') }, body: 'x' }]
      : 1,
  );
  const exec = createTauriSqlExecutor(bridge);

  await exec.run('INSERT INTO vectors (id, vec) VALUES (?1, ?2)', [1, bytes]);
  assert.deepEqual(bridge.calls[0].args.params, [
    1,
    { $b64: Buffer.from(bytes).toString('base64') },
  ]);

  const rows = await exec.all('SELECT id, vec, body FROM vectors');
  assert.deepEqual([...rows[0].vec], [...bytes]);
  assert.equal(rows[0].body, 'x');

  // Plain values pass through untouched; the envelope is only unwrapped where it
  // is exactly `{ $b64: string }`.
  assert.deepEqual(decodeRow({ a: { $b64: 'Zm9v', other: 1 } }), {
    a: { $b64: 'Zm9v', other: 1 },
  });
});

test('a value SQLite cannot represent is refused locally, not in Rust', () => {
  assert.throws(() => encodeValue(2n ** 63n), /does not fit SQLite INTEGER/);
  // int64 max is not a double, so writing the literal would silently round it up to
  // 2**63; build the expectation from the bigint instead of hiding the loss.
  assert.equal(encodeValue(2n ** 63n - 1n), Number(2n ** 63n - 1n));
  assert.throws(() => encodeValue(Number.NaN), /non-finite number/);
  assert.throws(() => encodeValue(Number.POSITIVE_INFINITY), /non-finite number/);
});

test('a browser has no bridge, so the desktop executor is not enabled', async () => {
  // `window` is undefined in Node: the default checks must say "not Tauri".
  assert.equal(isTauriRuntime(), false);
  assert.equal(tauriInvokeBridge(), null);
  assert.equal(await tauriDbCipher(), null, 'db_cipher is not called outside Tauri');

  // A Tauri v2 webview exposes `__TAURI_INTERNALS__`; `withGlobalTauri` also
  // exposes `__TAURI__.core.invoke`. Either one is enough.
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => '4.20.0' } };
  try {
    assert.equal(isTauriRuntime(), true);
    assert.ok(tauriInvokeBridge());
    assert.equal(await tauriDbCipher(), '4.20.0');
  } finally {
    delete globalThis.window;
  }

  globalThis.window = { __TAURI__: { core: { invoke: async () => '4.20.0' } } };
  try {
    assert.equal(isTauriRuntime(), true);
  } finally {
    delete globalThis.window;
  }

  // The shell marker alone (older desktop builds / e2e fakes) still counts.
  globalThis.window = { __NINI_DESKTOP__: { shell: 'tauri' } };
  try {
    assert.equal(isTauriRuntime(), true);
  } finally {
    delete globalThis.window;
  }
});
