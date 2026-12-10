#!/usr/bin/env node
/**
 * Shadow boot → real composition root → real IndexedDB adapter.
 *
 *   node apps/web/scripts/shadow-boot.integration.mjs
 *
 * The unit test (`shadow-boot.test.mjs`) proves the boot's own rules with a fake
 * layer. This one removes the fake: it boots the **real** `createWebDataLayer`
 * (slice 5's composition root, gates included) over the **real**
 * `IndexedDbStorage`, on the repository's in-memory IndexedDB double
 * (`packages/nini-client-data/scripts/fake-indexeddb.mjs` — the same one the
 * package's storage contract uses), and checks what a human would check:
 *
 *   1. the console's frames are persisted into `nini-shadow-<key>` and nowhere
 *      else (`databaseNames()`), with the cursor anchored at the attach point;
 *   2. `window.__niniShadow` carries the §12 shape
 *      (`window_index / compared / mismatch / uncomparable / verdict`);
 *   3. closing and reopening the database reads the rows back (the restart
 *      read-back the shadow gate asks for).
 *
 * What it is **not**: a browser test. No render is involved because the layer
 * has no render path by construction (§11.1 P0 — `apps/web` only calls
 * `publishShadowFrame`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildPackage as buildClientData } from '../../../packages/nini-client-data/scripts/_build.mjs';
import { createFakeIndexedDB } from '../../../packages/nini-client-data/scripts/fake-indexeddb.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');

/* --------------------------------------------------------------- compile */

const clientDataDir = buildClientData();
const webOut = mkdtempSync(path.join(os.tmpdir(), 'nini-shadow-boot-int-'));
execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/lib/shadowFrame.ts'),
    path.join(webDir, 'src/lib/shadowTap.ts'),
    path.join(webDir, 'src/lib/shadowBoot.ts'),
    '--rootDir',
    path.join(webDir, 'src/lib'),
    '--outDir',
    webOut,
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

const clientData = await import(pathToFileURL(path.join(clientDataDir, 'index.js')).href);
const boot = await import(pathToFileURL(path.join(webOut, 'shadowBoot.js')).href);
const frameRules = await import(pathToFileURL(path.join(webOut, 'shadowFrame.js')).href);
const tap = await import(pathToFileURL(path.join(webOut, 'shadowTap.js')).href);

test.after(() => {
  rmSync(clientDataDir, { recursive: true, force: true });
  rmSync(webOut, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ boot */

const { SHADOW_FLAG_KEY, SHADOW_METRICS_KEY } = frameRules;

const serverId = 'srv_e2e';
const anchor = 1000;
const accountKey = clientData.sha256Hex(`${serverId}:web`).slice(0, 16);
const database = `nini-shadow-${accountKey}`;

const T0 = '2026-12-10T02:00:00.000Z';
const T1 = '2026-12-10T02:00:01.000Z';

test('the real layer persists the console frames into the shadow DB only', async () => {
  const factory = createFakeIndexedDB();
  const target = {};
  const warnings = [];

  const result = await boot.startShadow({
    serverId,
    anchorSeq: anchor,
    store: { getItem: (key) => (key === SHADOW_FLAG_KEY ? 'on' : null) },
    target,
    warn: (message, detail) => warnings.push([message, detail]),
    hasIndexedDb: () => true,
    now: () => T1,
    loadModule: async () => ({
      sha256Hex: clientData.sha256Hex,
      createWebDataLayer: clientData.createWebDataLayer,
      createStorage: (name) => new clientData.IndexedDbStorage({ factory, databaseName: name }),
    }),
  });

  assert.equal(result.status, 'running', `boot degraded: ${result.reason ?? ''}`);
  assert.equal(result.layer.databaseName, database);
  assert.equal(result.layer.mode, 'shadow');

  // Exactly one database was created, and it is the shadow one (§11.1 P0).
  assert.deepEqual(factory.databaseNames(), [database]);

  // The console's own frames, replayed through the same tap the store uses.
  const frames = [
    {
      v: 1,
      // `server.hello` is `seq: 0` (SDK `util.ts#SEQ_SHARED_FRAMES`: "server.hello
      // is 0") — a pointer frame, never a durable position. `classifyFrame` never
      // advances the cursor from it, exactly like the console's own
      // `SEQ_POINTER_FRAMES` in `store/events.ts`.
      seq: 0,
      ts: T1,
      type: 'server.hello',
      session: null,
      data: { server_id: serverId, version: '1.0.0', protocol: 1, workspace: '/w' },
    },
    {
      v: 1,
      seq: anchor + 1,
      ts: T1,
      type: 'session.created',
      session: null,
      data: { session: { id: 'ses_1', title: '影子会话', status: 'idle', updated_at: T1 } },
    },
    {
      v: 1,
      seq: anchor + 2,
      ts: T1,
      type: 'message.created',
      session: 'ses_1',
      data: {
        message: { id: 'msg_1', session: 'ses_1', role: 'user', created_at: T0, completed_seq: 0 },
      },
    },
    {
      v: 1,
      seq: anchor + 3,
      ts: T1,
      type: 'part.updated',
      session: 'ses_1',
      data: { message_id: 'msg_1', part: { id: 'prt_1', type: 'text', ordinal: 0, text: 'hi' } },
    },
  ];
  for (const frame of frames) tap.publishShadowFrame(frame);
  await boot.shadowIdle();
  // Let write-behind's flush timer land the rows.
  await new Promise((resolve) => setTimeout(resolve, 40));
  await boot.shadowIdle();

  const sheet = target[SHADOW_METRICS_KEY];
  assert.ok(sheet, 'window.__niniShadow must be published');
  assert.deepEqual(
    {
      window_index: sheet.window_index,
      compared: sheet.compared,
      mismatch: sheet.mismatch,
      uncomparable: sheet.uncomparable,
      verdict: sheet.verdict,
    },
    { window_index: 0, compared: 0, mismatch: 0, uncomparable: 0, verdict: 'continue' },
  );
  assert.equal(sheet.mode, 'shadow');
  assert.equal(sheet.database, database);
  assert.equal(sheet.anchor_seq, anchor);
  assert.equal(sheet.degraded, null);
  // The evidence a human would copy out of a browser console while running.
  console.log('window.__niniShadow (running) =', JSON.stringify(sheet));
  assert.equal(sheet.fed, 4, 'every accepted frame must be visible in the sheet');
  assert.equal(sheet.applied_seq, anchor + 3);

  await boot.stopShadow();
  // And the sheet a last tab sees after teardown (writes flushed, mode off).
  console.log('window.__niniShadow (stopped) =', JSON.stringify(target[SHADOW_METRICS_KEY]));

  // ---------------------------------------------------------- restart read-back
  const reopened = new clientData.IndexedDbStorage({ factory, databaseName: database });
  await reopened.open({ server_id: serverId, user_id: 'web', account_key: accountKey });
  // Data methods live on a host view (`StoragePort.for(host)`); `HOST0` is the
  // package constant for r1's single shadow host, so the test imports it rather
  // than repeating the literal.
  const view = reopened.for(clientData.HOST0);
  const [cursor, sessions, messages, parts] = await Promise.all([
    view.getCursor(),
    view.scan('sessions'),
    view.scan('messages'),
    view.scan('parts'),
  ]);
  await reopened.close();

  assert.equal(cursor.applied_seq, anchor + 3, 'the cursor must cover every fed frame');
  assert.equal(cursor.persisted_seq, anchor + 3);
  assert.equal(cursor.server_id, serverId);
  assert.deepEqual(
    sessions.map((row) => row.id),
    ['ses_1'],
  );
  assert.equal(sessions[0].title, '影子会话');
  assert.deepEqual(
    messages.map((row) => row.id),
    ['msg_1'],
  );
  assert.equal(parts[0].text, 'hi');
  assert.equal(warnings.length, 0, `unexpected warnings: ${JSON.stringify(warnings)}`);
  assert.deepEqual(factory.databaseNames(), [database], 'never open nini-client-* (production)');
});
