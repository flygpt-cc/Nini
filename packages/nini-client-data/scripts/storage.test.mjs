#!/usr/bin/env node
/**
 * `storage-memory` contract + the crash-consistency proof (design §6.1, §6.4, I7).
 *
 *   node packages/nini-client-data/scripts/storage.test.mjs
 *
 * The invariant: `commitEvents(mutations, upToSeq)` is one atomic step. If the
 * process dies while the batch is being staged, a restart sees **neither** the
 * rows nor the cursor — never "cursor = N, data < N".
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';

import { buildPackage, loadPackage } from './_build.mjs';
import {
  NOW,
  messageDoc,
  partDoc,
  runStorageContract,
  scope,
  sessionDoc,
  SCHEMA_VERSION,
} from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

const outDir = buildPackage();
const { HOST0, MemoryStorage } = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;
// Slice 0: data lives on a host view; the helper returns a small facade that
// adds the lifecycle the view deliberately does not expose.
const open = async (options = {}) => {
  const base = new MemoryStorage({ now, ...options });
  await base.open(scope);
  const view = base.for(HOST0);
  return {
    scan: (store, query) => view.scan(store, query),
    get: (store, key) => view.get(store, key),
    put: (store, docs) => view.put(store, docs),
    remove: (store, keys) => view.remove(store, keys),
    commitEvents: (mutations, upToSeq) => view.commitEvents(mutations, upToSeq),
    getCursor: () => view.getCursor(),
    count: (store, query) => view.count(store, query),
    loadSession: (sessionId) => view.loadSession(sessionId),
    quota: () => base.quota(),
    close: () => base.close(),
  };
};

runStorageContract('memory', () => new MemoryStorage({ now }), HOST0);

test('memory loadSession: structure — two full-store passes, filtered to one session (T989)', async () => {
  const storage = await open();
  await storage.put('sessions', [
    sessionDoc(1, { id: 'ses_1' }),
    sessionDoc(2, { id: 'ses_2' }),
  ]);
  await storage.put('messages', [
    messageDoc('m1', 1, NOW),
    messageDoc('m2', 2, NOW, { session_id: 'ses_2' }),
    messageDoc('m3', 3, NOW),
  ]);
  await storage.put('parts', [
    partDoc('p1', 'm1', 'a', 1, 1),
    partDoc('p2', 'm2', 'b', 1, 2, { session_id: 'ses_2' }),
    partDoc('p3', 'm3', 'c', 1, 3),
  ]);

  // Memory has no secondary index: `#scan` walks `map.values()` of the whole
  // store and `matchesQuery` drops other sessions in JS. The structural guard
  // is therefore: exactly one traversal of messages + one of parts (each doc
  // visited once — no per-row rescan / N+1), and the returned bundle keeps only
  // `ses_1`. A dropped filter or an extra pass turns this red.
  const originalValues = Map.prototype.values;
  const traversals = [];
  Map.prototype.values = function instrumentedValues(...args) {
    const iterator = originalValues.apply(this, args);
    const record = { visited: 0 };
    traversals.push(record);
    return {
      next() {
        const step = iterator.next();
        if (!step.done) record.visited += 1;
        return step;
      },
      [Symbol.iterator]() {
        return this;
      },
    };
  };
  let bundle;
  try {
    bundle = await storage.loadSession('ses_1');
  } finally {
    Map.prototype.values = originalValues;
  }

  assert.equal(traversals.length, 2, 'one pass for messages and one for parts, no extra store walk');
  assert.deepEqual(
    traversals.map((entry) => entry.visited).sort((a, b) => a - b),
    [3, 3],
    'the current design visits every row of messages and parts once (linear, filtered in JS)',
  );
  assert.ok(bundle);
  assert.deepEqual(bundle.messages.map((doc) => doc.id), ['m1', 'm3']);
  assert.deepEqual(bundle.parts.map((doc) => doc.id), ['p1', 'p3']);
  await storage.close();
});

test('schema version: memory stamps SCHEMA_VERSION as soon as the scope opens', async () => {
  const storage = await open();
  const stamp = await storage.get('meta', 'schema_version');
  assert.equal(stamp.value, SCHEMA_VERSION, 'a number, shared with IndexedDB and SQLite (§14.11)');
  assert.equal(typeof stamp.value, 'number', 'never the string "4"');
  await storage.close();
});

test('schema version: `SCHEMA_VERSION` is declared once in src/ and no adapter keeps its own literal', () => {
  // §14.11 is only worth something if it survives the next "small" change. This
  // is the guard: one declaration of the constant, zero per-adapter digits.
  // Comments are stripped before matching, so the prose may say "v4" freely.

  const srcDir = new URL('../src/', import.meta.url);
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith('.ts')) files.push(child);
    }
  };
  walk(srcDir);
  assert.ok(files.length > 10, 'the walk found the source tree');

  /** Drop whole-line comments and trailing `//` prose, keep the code. */
  const codeLines = (text) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*'))
      .map((line) => line.replace(/\s\/\/.*$/, ''));

  // A version written as a literal instead of read from the shared constant.
  const literalPatterns = [
    /\bDB_VERSION\s*=\s*\d+\b/,
    /\bSQLITE_SCHEMA_VERSION\s*=\s*\d+\b/,
    /schema_version['"]\s*,\s*\d+\b/,
    /['"]schema_version['"]\s*:\s*\d+/,
  ];

  const offenders = [];
  const declarations = [];
  for (const file of files) {
    const relative = file.pathname.slice(srcDir.pathname.length);
    // `sql-assets.ts` is **generated** from `schema.sql` + the two migration
    // scripts: the SQL ladder must carry its own digits (a `.sql` file cannot
    // read a TS constant), and `storage-sqlite.test.mjs` asserts it is the
    // generated file, not a hand edit. The TypeScript adapters are the ones
    // this guard is for.
    if (relative === 'infrastructure/sqlite/sql-assets.ts') continue;
    for (const line of codeLines(readFileSync(file, 'utf8'))) {
      const declaration = /^export const SCHEMA_VERSION = (\d+);$/.exec(line);
      if (declaration) declarations.push({ file: relative, value: Number(declaration[1]) });
      if (literalPatterns.some((pattern) => pattern.test(line))) {
        offenders.push(`${relative}: ${line}`);
      }
    }
  }

  assert.deepEqual(
    declarations,
    [{ file: 'kernel/schema-version.ts', value: SCHEMA_VERSION }],
    'exactly one declaration of SCHEMA_VERSION, in kernel/, and it is the number the contract reads',
  );
  assert.deepEqual(
    offenders,
    [],
    'no adapter may hard-code a schema version again (use kernel/schema-version.ts):\n' +
      offenders.join('\n'),
  );
});

test('v3: for(host) memoises a view and the key binding is real', async () => {
  const base = new MemoryStorage({ now });
  await base.open(scope);

  const a = base.for(HOST0);
  assert.equal(base.for(HOST0), a, 'the same host always gets the same view');
  assert.equal(a.host, HOST0);

  const other = base.for(/** @type {any} */ ('host1'));
  assert.notEqual(other, a, 'a different host gets its own view');
  assert.equal(other.host, 'host1');

  // v3: each view writes its own partition, keyed `<host>:<raw>`.
  await a.put('sessions', [sessionDoc(1)]);
  assert.deepEqual(
    (await a.scan('sessions')).map((row) => row.id),
    ['ses_1'],
  );
  assert.deepEqual(
    await other.scan('sessions'),
    [],
    'one host never reads another host partition',
  );

  const stored = await a.get('sessions', 'ses_1');
  assert.equal(stored.storage_key, 'host0:ses_1');
  assert.equal(stored.host_id, 'host0');
  assert.equal(stored.id, 'ses_1', 'the business key stays raw on the row');
  await base.close();
});

test('memory: a crash mid-batch leaves both the rows and the cursor invisible', async () => {
  const storage = await open({ failCommitAfter: 1 });
  const mutations = [
    { store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(1) },
    { store: 'messages', key: 'msg_1', op: 'put', doc: messageDoc('msg_1', 1, NOW) },
  ];

  await assert.rejects(storage.commitEvents(mutations, 1), /injected crash/);

  // I7: no half state. The cursor must not claim seq 1, and no row may exist.
  assert.equal(await storage.getCursor(), undefined);
  assert.deepEqual(await storage.scan('sessions'), []);
  assert.deepEqual(await storage.scan('messages'), []);

  // The "restart" retries the same batch: now both halves land together.
  await storage.commitEvents(mutations, 1);
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 1);
  assert.equal(cursor.applied_seq, 1);
  assert.equal((await storage.scan('sessions')).length, 1);
  assert.equal((await storage.scan('messages')).length, 1);
});

test('memory: a failed batch never disturbs previously committed data', async () => {
  // `failCommitAfter: 1` lets a single-mutation batch through, then fails the
  // second write of any later batch.
  const storage = await open({ failCommitAfter: 1 });
  await storage.commitEvents([{ store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(2) }], 2);
  assert.equal((await storage.getCursor()).persisted_seq, 2);

  await assert.rejects(
    storage.commitEvents(
      [
        { store: 'sessions', key: 'ses_9', op: 'put', doc: sessionDoc(9, { id: 'ses_9' }) },
        { store: 'messages', key: 'msg_9', op: 'put', doc: messageDoc('msg_9', 9, NOW) },
      ],
      9,
    ),
    /injected crash/,
  );

  // Previous data and watermark untouched; the failed batch left no trace.
  const cursor = await storage.getCursor();
  assert.equal(cursor.persisted_seq, 2);
  assert.equal(cursor.applied_seq, 2);
  assert.deepEqual(
    (await storage.scan('sessions')).map((row) => row.id),
    ['ses_1'],
  );
  assert.deepEqual(await storage.scan('messages'), []);
});

test('memory: put derives the key from the store key path', async () => {
  const storage = await open();
  await storage.put('parts', [partDoc('prt_1', 'msg_1', 'hi', 0)]);
  assert.equal((await storage.get('parts', 'prt_1')).text, 'hi');
  assert.equal(await storage.count('parts'), 1);
});

test('memory: quota reports the bytes of the current scope', async () => {
  const storage = await open();
  await storage.commitEvents([{ store: 'sessions', key: 'ses_1', op: 'put', doc: sessionDoc(1) }], 1);
  const quota = await storage.quota();
  assert.ok(quota.usageBytes > 0);
  assert.ok(quota.quotaBytes > quota.usageBytes);
});
