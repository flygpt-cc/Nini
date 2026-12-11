#!/usr/bin/env node
/**
 * T652 — the browser `SqlExecutor`'s main-thread half, proven **without a
 * browser**.
 *
 *   node apps/web/scripts/sqlite-wasm.test.mjs
 *
 * `src/lib/sqliteWasm/executor.ts` is compiled to ESM in a temp dir (the same
 * trick as `local-read.test.mjs`: `tsc` plus a specifier rewrite) and driven by a
 * fake worker that implements `postMessage`/`onmessage` exactly like a real one.
 * The point is the *protocol and the queue*, not SQLite:
 *
 *   A. queue      — one request in flight at a time, answers routed by id, order
 *                   preserved even when the fake answers late;
 *   B. transactions — `begin` / `…` / `commit` reach the worker in that order, and
 *                   a `batch` is one op (not N round trips);
 *   C. errors     — an `error` response rejects only its own promise, the queue
 *                   keeps working, and the message/name/code survive;
 *   D. death      — a worker crash, an unanswered request (timeout) and a failed
 *                   boot all reject the in-flight request **and** everything
 *                   queued behind it, then reject later calls instead of hanging;
 *   E. unsupported — a page without a Worker or an OPFS root gets a structured
 *                   `unsupported` and **no worker is created**. T653: missing
 *                   cross-origin isolation / `SharedArrayBuffer` are *diagnostics*
 *                   and must not refuse anything;
 *   F. close      — after `close()` the worker is terminated and calls reject;
 *                   `rollback()` stays a silent no-op once the executor is dead.
 *
 * The real SQLite (OPFS, FTS5, `sqlite_version`) is the browser smoke test:
 * `e2e-sqlite-wasm.mjs`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ compile once */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-sqlite-wasm-'));
const tsconfig = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfig,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: {
          '@nini/client-data/sqlite/executor': [
            'packages/nini-client-data/src/infrastructure/sqlite/executor.ts',
          ],
        },
        skipLibCheck: true,
        strict: true,
        types: [],
        ignoreDeprecations: '6.0',
      },
      include: [
        path.join(webDir, 'src/lib/sqliteWasm/executor.ts'),
        path.join(webDir, 'src/lib/sqliteWasm/environment.ts'),
        path.join(webDir, 'src/lib/sqliteWasm/probe.ts'),
        path.join(webDir, 'src/lib/sqliteWasm/protocol.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfig], { stdio: ['ignore', 'ignore', 'inherit'] });

const buildDir = path.join(outDir, 'build/apps/web/src/lib/sqliteWasm');
// The emitted files keep extensionless relative specifiers (`./protocol`), which
// Node's ESM loader does not resolve; Vite does, so nothing in the app has to
// carry a `.js` suffix. Rewrite only the emitted copies.
for (const entry of readdirSync(buildDir)) {
  if (!entry.endsWith('.js')) continue;
  const file = path.join(buildDir, entry);
  const source = readFileSync(file, 'utf8');
  writeFileSync(file, source.replace(/from '(\.[^']+)'/g, "from '$1.js'"));
}

const {
  createSqliteWasmExecutor,
  SqliteWasmClosedError,
  SqliteWasmUnsupportedError,
  SqliteWasmWorkerError,
} = await import(pathToFileURL(path.join(buildDir, 'executor.js')).href);
const { detectSqliteWasmEnvironment, describeUnsupportedEnvironment, describeEnvironmentDiagnostics } =
  await import(pathToFileURL(path.join(buildDir, 'environment.js')).href);

after(() => rmSync(outDir, { recursive: true, force: true }));

/* ============================================================== fake worker */

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const SUPPORTED = {
  supported: true,
  reasons: [],
  diagnostics: [],
  worker: true,
  opfs: true,
  sharedArrayBuffer: true,
  crossOriginIsolated: true,
  secureContext: true,
};

/**
 * A `Worker` look-alike. `respond(message)` receives every posted request and
 * decides what to answer (return `undefined` to stay silent — that is how the
 * timeout path is reached).
 */
class FakeWorker {
  constructor(respond) {
    this.respond = respond;
    this.posted = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
  }

  postMessage(message) {
    if (this.terminated) throw new Error('postMessage on a terminated worker');
    // Structured-clone sanity: the real worker boundary rejects functions,
    // class instances and cyclic non-clonables. JSON is a decent proxy here.
    JSON.parse(JSON.stringify(message));
    this.posted.push(message);
    const answer = this.respond?.(message, this);
    if (answer === undefined || answer === null) return;
    if (answer === 'async') return;
    this.reply(answer);
  }

  reply(message) {
    queueMicrotask(() => this.onmessage?.({ data: message }));
  }

  fail(message) {
    this.onerror?.({ message });
  }

  terminate() {
    this.terminated = true;
  }
}

const ok = (id, payload = {}) => ({ type: 'result', id, ...payload });

/** A worker that boots and opens instantly; `handler` maps op → response. */
function workerFor(handler) {
  return new FakeWorker((message) => {
    if (message.op === 'open') {
      return ok(message.id, {
        opened: {
          database: message.database,
          filename: `/${message.database}.sqlite3`,
          sqliteVersion: '3.55.0',
          vfs: 'opfs-sahpool',
          journalMode: 'delete',
          pragmas: ['PRAGMA busy_timeout = 5000'],
        },
      });
    }
    if (message.op === 'close') return ok(message.id);
    return handler ? handler(message) : ok(message.id, { rows: [] });
  });
}

function executorFor(fake, options = {}) {
  const worker = fake;
  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment: SUPPORTED,
    workerFactory: () => worker,
    ...options,
  });
  // The fake posts `ready` only when asked — boot it the way the real worker
  // does, on the next tick, after the executor attached `onmessage`.
  queueMicrotask(() => worker.reply({ type: 'ready', sqliteVersion: '3.55.0' }));
  return executor;
}

/* ================================================================= A. queue */

test('A1 — requests are serialised: never two in flight', async () => {
  const fake = new FakeWorker((message) => {
    if (message.op === 'open') return ok(message.id, { opened: openedInfo(message.database) });
    if (message.op === 'close') return ok(message.id);
    return 'async'; // answered by hand below, in reverse order
  });
  const executor = executorFor(fake);
  await executor.ready;

  const first = executor.all('select 1');
  const second = executor.all('select 2');
  const third = executor.all('select 3');
  await flush();

  // Only the first one may have been posted: the queue waits for its answer.
  assert.deepEqual(
    fake.posted.map((message) => message.op),
    ['open', 'all'],
    'exactly one statement may be in flight',
  );

  const one = fake.posted[1];
  fake.reply(ok(one.id, { rows: [{ n: 1 }] }));
  await flush();
  assert.deepEqual(
    fake.posted.map((message) => message.op),
    ['open', 'all', 'all'],
    'the second request is posted only after the first settled',
  );
  const two = fake.posted[2];
  fake.reply(ok(two.id, { rows: [{ n: 2 }] }));
  await flush();
  assert.deepEqual(
    fake.posted.map((message) => message.op),
    ['open', 'all', 'all', 'all'],
    'the third request waits for the second',
  );
  const three = fake.posted[3];
  fake.reply(ok(three.id, { rows: [{ n: 3 }] }));

  assert.deepEqual(await first, [{ n: 1 }]);
  assert.deepEqual(await second, [{ n: 2 }]);
  assert.deepEqual(await third, [{ n: 3 }]);
  assert.equal(executor.environment.supported, true);
  await executor.close();
});

test('A2 — ids route answers; an unknown id is ignored, not mis-settled', async () => {
  const fake = new FakeWorker((message) => {
    if (message.op === 'open') return ok(message.id, { opened: openedInfo(message.database) });
    if (message.op === 'close') return ok(message.id);
    return 'async';
  });
  const executor = executorFor(fake);
  await executor.ready;

  const pending = executor.get('select 1');
  await flush();
  const [statement] = fake.posted.slice(1);
  // A stale answer (the id of a request from a *previous* executor generation)
  // must not settle this promise.
  fake.reply(ok(statement.id + 1000, { row: { n: 'wrong' } }));
  await flush();
  fake.reply(ok(statement.id, { row: { n: 'right' } }));
  assert.deepEqual(await pending, { n: 'right' });
  await executor.close();
});

test('A3 — a parameterised call crosses the wire untouched (row returned as-is)', async () => {
  const seen = [];
  const fake = workerFor((message) => {
    seen.push(message);
    if (message.op === 'get') return ok(message.id, { row: { id: 'ses_1' } });
    return ok(message.id, { rows: [{ id: 'ses_1' }] });
  });
  const executor = executorFor(fake);
  await executor.ready;

  assert.deepEqual(await executor.all('select id from sessions where account = ?', ['acc']), [
    { id: 'ses_1' },
  ]);
  assert.deepEqual(await executor.get('select id from sessions where id = ?', ['ses_1']), {
    id: 'ses_1',
  });
  // `get` with no row is `undefined`, not `null` — the `SqlExecutor` contract.
  const empty = new FakeWorker((message) =>
    message.op === 'open'
      ? ok(message.id, { opened: openedInfo(message.database) })
      : ok(message.id, { row: null }),
  );
  const second = executorFor(empty);
  await second.ready;
  assert.equal(await second.get('select 1'), undefined);

  const writes = seen.filter((message) => message.op !== 'open' && message.op !== 'close');
  assert.deepEqual(writes[0].params, ['acc']);
  await executor.close();
  await second.close();
});

/* ========================================================== B. transactions */

test('B1 — begin/commit are ops, in order, with nothing interleaved', async () => {
  const fake = workerFor((message) => ok(message.id, { changes: 1 }));
  const executor = executorFor(fake);
  await executor.ready;

  await executor.begin();
  await executor.run('insert into t (a) values (?)', ['x']);
  await executor.commit();

  assert.deepEqual(
    fake.posted.map((message) => message.op),
    ['open', 'begin', 'run', 'commit'],
  );
  assert.equal(fake.posted[2].params[0], 'x');
  await executor.close();
});

test('B2 — a batch is one op (one transaction in the worker), not N round trips', async () => {
  const fake = workerFor((message) =>
    message.op === 'batch'
      ? ok(message.id, { changes: message.statements.length })
      : ok(message.id, { changes: 1 }),
  );
  const executor = executorFor(fake);
  await executor.ready;

  const statements = [
    { sql: 'insert into a (x) values (?)', params: ['1'] },
    { sql: 'insert into a (x) values (?)', params: ['2'] },
    { sql: "update a set x = 3 where x = '1'" },
  ];
  const changes = await executor.batch(statements);
  assert.equal(changes, 3);
  const posted = fake.posted.filter((message) => message.op === 'batch');
  assert.equal(posted.length, 1, 'a batch must not be decomposed by the executor');
  assert.equal(posted[0].statements.length, 3);
  await executor.close();
});

/* ================================================================ C. errors */

test('C1 — an error rejects only its own call; the queue survives', async () => {
  const fake = workerFor((message) => {
    if (message.sql === 'select broken') {
      return {
        type: 'error',
        id: message.id,
        failure: { name: 'SQLite3Error', message: 'no such table: broken', code: 1 },
      };
    }
    return ok(message.id, { rows: [{ ok: 1 }] });
  });
  const executor = executorFor(fake);
  await executor.ready;

  await assert.rejects(executor.all('select broken'), (error) => {
    assert.equal(error.name, 'SQLite3Error', 'the driver name survives the wire');
    assert.equal(error.code, 1, 'the SQLite result code survives the wire');
    assert.match(error.message, /no such table: broken/);
    assert.match(error.message, /sqlite all failed in the OPFS worker/);
    return true;
  });
  // The very next statement still runs: one bad statement is not a dead executor.
  assert.deepEqual(await executor.all('select 1'), [{ ok: 1 }]);
  await executor.close();
});

/* ================================================= D. worker death (reject!) */

test('D1 — a worker crash rejects the in-flight call and everything queued', async () => {
  const fake = new FakeWorker((message) =>
    message.op === 'open' ? ok(message.id, { opened: openedInfo(message.database) }) : 'async',
  );
  const executor = executorFor(fake);
  await executor.ready;

  const first = executor.all('select 1');
  const second = executor.all('select 2');
  const third = executor.run('delete from t');
  await flush();

  fake.fail('worker died: wasm trap');

  for (const [label, promise] of [
    ['in-flight', first],
    ['queued-1', second],
    ['queued-2', third],
  ]) {
    await assert.rejects(promise, (error) => {
      assert.equal(error.name, 'SqliteWasmWorkerError', `${label} names the failure`);
      assert.match(error.message, /crashed/);
      return true;
    });
  }
  assert.equal(fake.terminated, true, 'the broker terminates a crashed worker');

  // Once dead, calls must reject immediately instead of waiting for a worker
  // that will never answer.
  await assert.rejects(executor.get('select 1'), (error) => {
    assert.equal(error.name, 'SqliteWasmWorkerError');
    return true;
  });
  // …and `rollback()` — the `finally` backstop — must stay silent.
  await executor.rollback();

  // Every posted request was answered or rejected: nothing is left hanging.
  assert.deepEqual(
    fake.posted.filter((message) => message.op !== 'open').map((message) => message.op),
    ['all'],
  );
});

test('D2 — an unanswered request times out, kills the queue and nothing hangs', async () => {
  const fake = new FakeWorker((message) =>
    message.op === 'open' ? ok(message.id, { opened: openedInfo(message.database) }) : 'async',
  );
  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment: SUPPORTED,
    workerFactory: () => fake,
    timeoutMs: 30,
  });
  queueMicrotask(() => fake.reply({ type: 'ready', sqliteVersion: '3.55.0' }));
  await executor.ready;

  const wedged = executor.all('select * from wedged');
  const behind = executor.all('select * from behind');

  const started = Date.now();
  await assert.rejects(wedged, (error) => {
    assert.equal(error.name, 'SqliteWasmWorkerError');
    assert.match(error.message, /no answer within 30ms/);
    return true;
  });
  await assert.rejects(behind, (error) => {
    assert.match(error.message, /no answer within 30ms/);
    return true;
  });
  assert.ok(Date.now() - started < 2000, 'the timeout is what ends the wait');
  assert.equal(fake.terminated, true);
});

test('D3 — a fatal boot message rejects `ready` (and every call that awaited it)', async () => {
  const fake = new FakeWorker(() => ({
    type: 'fatal',
    failure: { name: 'Error', message: 'InstallOpfsSAHPoolVfs: pool in use' },
  }));
  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment: SUPPORTED,
    workerFactory: () => fake,
  });
  const ready = executor.ready;
  queueMicrotask(() =>
    fake.reply({
      type: 'fatal',
      failure: { name: 'Error', message: 'InstallOpfsSAHPoolVfs: pool in use' },
    }),
  );

  await assert.rejects(ready, (error) => {
    assert.equal(error.name, 'SqliteWasmWorkerError');
    assert.match(error.message, /pool in use/);
    return true;
  });
  await assert.rejects(executor.all('select 1'), (error) => {
    assert.equal(error.name, 'SqliteWasmWorkerError');
    return true;
  });
  assert.equal(fake.terminated, true);
});

test('D4 — a boot that never answers times out instead of blocking forever', async () => {
  const fake = new FakeWorker(() => 'async'); // never replies, not even `ready`
  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment: SUPPORTED,
    workerFactory: () => fake,
    bootTimeoutMs: 40,
  });
  await assert.rejects(executor.ready, (error) => {
    assert.equal(error.name, 'SqliteWasmWorkerError');
    assert.match(error.message, /did not become ready within 40ms/);
    return true;
  });
  assert.equal(fake.terminated, true);
});

/* ========================================================= E. unsupported */

test('E1 — only Worker/OPFS are hard; isolation is a diagnostic (T653)', () => {
  // Nothing at all: two hard reasons, and the soft ones are reported separately.
  const scope = { crossOriginIsolated: false };
  const environment = detectSqliteWasmEnvironment(scope);
  assert.equal(environment.supported, false);
  assert.deepEqual(environment.reasons, ['no-worker', 'no-opfs']);
  assert.deepEqual(environment.diagnostics, [
    'no-shared-array-buffer',
    'not-cross-origin-isolated',
  ]);
  assert.equal(
    describeUnsupportedEnvironment(environment),
    'Web Worker is unavailable; navigator.storage.getDirectory (OPFS) is unavailable',
  );
  assert.equal(
    describeEnvironmentDiagnostics(environment),
    'SharedArrayBuffer is unavailable; the page is not cross-origin isolated ' +
      '(no COOP: same-origin + COEP: require-corp)',
  );

  // Worker + OPFS but **no** isolation and no SharedArrayBuffer: supported, with
  // both facts kept as diagnostics. This is the T652 measurement, now the rule.
  const relaxed = detectSqliteWasmEnvironment({
    Worker: class {},
    navigator: { storage: { getDirectory: () => {} } },
  });
  assert.equal(relaxed.supported, true);
  assert.deepEqual(relaxed.reasons, []);
  assert.deepEqual(relaxed.diagnostics, [
    'no-shared-array-buffer',
    'not-cross-origin-isolated',
  ]);
  assert.equal(relaxed.crossOriginIsolated, false);
  assert.equal(relaxed.sharedArrayBuffer, false);

  // Fully capable page: nothing to report on either list.
  const isolated = detectSqliteWasmEnvironment({
    Worker: class {},
    SharedArrayBuffer: class {},
    navigator: { storage: { getDirectory: () => {} } },
    crossOriginIsolated: true,
  });
  assert.equal(isolated.supported, true);
  assert.deepEqual(isolated.reasons, []);
  assert.deepEqual(isolated.diagnostics, []);
});

test('E2 — an unsupported page creates no worker and rejects with a typed error', async () => {
  let created = 0;
  const environment = detectSqliteWasmEnvironment({}); // a Node-shaped global: nothing works
  assert.equal(environment.supported, false);

  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment,
    workerFactory: () => {
      created += 1;
      return new FakeWorker(() => undefined);
    },
  });
  assert.equal(created, 0, 'no worker may be constructed on an unsupported page');

  await assert.rejects(executor.ready, (error) => {
    assert.ok(error instanceof SqliteWasmUnsupportedError);
    assert.equal(error.environment.supported, false);
    assert.match(error.message, /unsupported here: Web Worker is unavailable/);
    return true;
  });
  await assert.rejects(executor.all('select 1'), (error) => {
    assert.ok(error instanceof SqliteWasmUnsupportedError);
    return true;
  });
  // Degrading is not throwing from `close()` or from the rollback backstop.
  await executor.rollback();
  await executor.close();
});

test('E3 — a database name that would escape the pool is refused up front', () => {
  assert.throws(
    () =>
      createSqliteWasmExecutor({
        database: '../escape',
        environment: SUPPORTED,
        workerFactory: () => new FakeWorker(() => undefined),
      }),
    /invalid sqlite database name/,
  );
});

test('E4 — a non-isolated page (Worker + OPFS, no SAB) boots and opens (T653)', async () => {
  // Exactly the T652 measurement, now the contract: the page is not isolated and
  // has no SharedArrayBuffer, and the executor runs anyway.
  const environment = detectSqliteWasmEnvironment({
    Worker: class {},
    navigator: { storage: { getDirectory: () => {} } },
  });
  assert.equal(environment.supported, true);
  assert.deepEqual(environment.diagnostics, [
    'no-shared-array-buffer',
    'not-cross-origin-isolated',
  ]);

  let created = 0;
  const fake = workerFor((message) => ok(message.id));
  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment,
    workerFactory: () => {
      created += 1;
      return fake;
    },
  });
  queueMicrotask(() => fake.reply({ type: 'ready', sqliteVersion: '3.55.0' }));

  assert.equal(created, 1, 'no isolation gate: the worker is created');
  const opened = await executor.ready;
  assert.equal(opened.vfs, 'opfs-sahpool');
  // A real round trip on the relaxed environment, not just a boot.
  assert.deepEqual(await executor.all('select 1'), []);
  await executor.close();
});

/* ================================================================ F. close */

test('F1 — close sends one op, terminates the worker and rejects later calls', async () => {
  const fake = workerFor(() => ok(1));
  const executor = executorFor(fake);
  await executor.ready;

  await executor.close();
  assert.equal(fake.terminated, true);
  assert.equal(
    fake.posted.filter((message) => message.op === 'close').length,
    1,
    'the worker is asked to close the connection exactly once',
  );
  await assert.rejects(executor.all('select 1'), (error) => {
    assert.ok(error instanceof SqliteWasmClosedError);
    return true;
  });
  // Idempotent, and the `finally` backstop stays quiet.
  await executor.close();
  await executor.rollback();
});

test('F2 — close() during an open waits for it instead of racing the worker', async () => {
  const fake = new FakeWorker((message) => {
    if (message.op === 'open') return 'async';
    return ok(message.id);
  });
  const executor = executorFor(fake);
  queueMicrotask(() => fake.reply({ type: 'ready', sqliteVersion: '3.55.0' }));

  const closed = executor.close();
  await flush();
  const [open] = fake.posted;
  assert.equal(open.op, 'open', 'the open request is already on the wire');
  fake.reply(ok(open.id, { opened: openedInfo('nini-client-test') }));
  await closed;
  assert.equal(fake.terminated, true);
  assert.deepEqual(
    fake.posted.map((message) => message.op),
    ['open', 'close'],
    'close arrives after open, never before',
  );
});

test('F3 — `close()` on an unsupported executor is a no-op', async () => {
  const executor = createSqliteWasmExecutor({
    database: 'nini-client-test',
    environment: detectSqliteWasmEnvironment({}),
    workerFactory: () => new FakeWorker(() => undefined),
  });
  await executor.close();
  assert.equal(executor.environment.supported, false);
});

/* ============================================================ helpers */

function openedInfo(database) {
  return {
    database,
    filename: `/${database}.sqlite3`,
    sqliteVersion: '3.55.0',
    vfs: 'opfs-sahpool',
    journalMode: 'delete',
    pragmas: ['PRAGMA busy_timeout = 5000'],
  };
}
