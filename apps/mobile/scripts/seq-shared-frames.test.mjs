#!/usr/bin/env node
/**
 * Contract §4/§7 — pointer frames must survive a caught-up cursor.
 *
 *   node apps/mobile/scripts/seq-shared-frames.test.mjs
 *
 * `server.heartbeat`, `ack` and `error` are stamped with the *live max* `seq`
 * (`nini_service/ws.py`), so a client that is up to date receives them with
 * `seq === lastSeq`. The reducer's `seq <= lastSeq` dedupe is about replays, and
 * applying it to those frames used to drop them: a WS `error` never reached
 * `lastError` (the user saw nothing at all), and a heartbeat's
 * `file_events_dropped` was lost exactly while the stream was idle.
 *
 * The web store (`SEQ_POINTER_FRAMES`) and `@nini/sdk-ts` (`SEQ_SHARED_FRAMES`)
 * already encode the same exception; this test pins the phone to it.
 *
 * `reducer.ts` uses extensionless relative imports and a package alias, so it is
 * emitted with `tsc` into a temp dir and the `@nini/sdk-ts` value import is
 * stubbed there — same harness as `permission-policy.test.mjs`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const repoRoot = path.resolve(mobileDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-seq-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(mobileDir, 'src/store/reducer.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const stubDir = path.join(outDir, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(stubDir, { recursive: true });
writeFileSync(
  path.join(stubDir, 'package.json'),
  JSON.stringify({ name: '@nini/sdk-ts', version: '0.0.0-test', main: 'index.js' }),
);
writeFileSync(
  path.join(stubDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

const { applyEvent, initialChatState } = await import(
  pathToFileURL(path.join(outDir, 'store/reducer.js')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** A state that has replayed through `seq` — the steady state of a live phone. */
const caughtUp = (seq) => ({ ...initialChatState, lastSeq: seq });

const frame = (type, seq, data) => ({
  v: 1,
  seq,
  ts: '2026-12-03T10:00:00.000Z',
  type,
  session: 'ses_1',
  data,
});

test('an error at the cursor reaches the user', () => {
  const state = applyEvent(
    caughtUp(42),
    frame('error', 42, { code: 'http_503', provider_id: 'p', message: 'provider exploded' }),
  );
  assert.ok(state.lastError, 'a WS error must not be swallowed by seq dedupe');
  assert.equal(state.lastError.code, 'http_503');
  assert.match(state.lastError.message, /provider exploded/);
});

test('a pointer frame never moves the cursor', () => {
  const state = applyEvent(caughtUp(42), frame('error', 42, { code: 'x', message: 'y' }));
  assert.equal(state.lastSeq, 42, 'advancing from a pointer frame would skip a replay');
});

test('a heartbeat at the cursor is not dropped', () => {
  const state = applyEvent(caughtUp(42), frame('server.heartbeat', 42, { uptime_s: 9 }));
  assert.notEqual(state, undefined);
  assert.equal(state.lastSeq, 42);
});

test('server.hello at the cursor still brings the identity', () => {
  const state = applyEvent(
    caughtUp(42),
    frame('server.hello', 42, { server_id: 'srv_1', name: 'nini', version: '0.1.0' }),
  );
  assert.equal(state.hello?.server_id, 'srv_1');
});

test('durable events are still deduped by seq', () => {
  const base = caughtUp(42);
  const replayed = applyEvent(
    base,
    frame('part.delta', 42, { message_id: 'm1', part_id: 'p1', delta: 'again' }),
  );
  assert.equal(replayed, base, 'a replayed delta must be a no-op');
});

test('a durable event past the cursor still advances it', () => {
  const state = applyEvent(
    caughtUp(42),
    frame('part.delta', 43, { message_id: 'm1', part_id: 'p1', delta: 'next' }),
  );
  assert.equal(state.lastSeq, 43);
});
