#!/usr/bin/env node
/**
 * T1298 — switching hosts (address book) must not show the previous host's
 * conversations.
 *
 *   node apps/mobile/scripts/host-switch-sessions.test.mjs
 *
 * The bug: the persisted boot anchor still names host A while the store dials
 * host B (`reset-all` cleared `state.hello`, so `planLocalBoot` fell back to
 * the old anchor). The local seed painted A's rows into `state.sessions`, and
 * once B's `server.hello` swapped the database the reducer's `sessions` action
 * merged B's page by id — A's rows stayed on screen.
 *
 * What this pins:
 *   1. an untrusted anchor (dial target ≠ anchor target) waits for `hello`,
 *      while offline cold start / same-host reconnect still boot it;
 *   2. connection target identity ignores secrets and normalises trivial form;
 *   3. observing a new `server_id` resets the old host's rows (the reducer's
 *      merge alone provably leaves them);
 *   4. a stale local seed read is rejected once the runtime or list owner moved;
 *   5. StoreProvider actually wires all four.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const anchor = await import(pathToFileURL(path.join(appRoot, 'src', 'local', 'bootAnchor.ts')).href);

// Compile the real reducer (it imports i18n/steers/pin) the same way
// `session-list-cold-start.test.mjs` does.
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-host-switch-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));
writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [
        path.join(appRoot, 'src', 'api', 'session-agent.ts'),
        path.join(appRoot, 'src', 'store', 'reducer.ts'),
        path.join(appRoot, 'src', 'store', 'smooth.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: ['ignore', 'ignore', 'inherit'] });
const buildRoot = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
const sdkShim = path.join(buildRoot, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkShim, { recursive: true });
writeFileSync(
  path.join(sdkShim, 'package.json'),
  JSON.stringify({
    name: '@nini/sdk-ts',
    version: '0.0.0-test',
    main: '../../../packages/nini-sdk-ts/src/index.js',
  }),
);
const require = createRequire(import.meta.url);
const { chatReducer, initialChatState } = require(
  path.join(buildRoot, 'apps/mobile/src/store/reducer.js'),
);

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const storeSource = read('src/store/StoreProvider.tsx');

const session = (id) => ({
  id,
  title: id,
  status: 'idle',
  created_at: '2026-12-16T09:00:00Z',
  updated_at: '2026-12-16T09:00:00Z',
});

/* ------------------------------------------- 1. anchor trust on host switch */

test('T1298: a dial to another host does not boot the old anchor before hello', () => {
  // Offline cold start (no target known yet): the persisted anchor still boots.
  assert.deepEqual(
    anchor.planLocalBoot({
      helloServerId: null,
      anchorServerId: 'srv-A',
      currentServerId: null,
    }),
    { action: 'boot', serverId: 'srv-A', switching: false },
  );
  assert.deepEqual(
    anchor.planLocalBoot({
      helloServerId: null,
      anchorServerId: 'srv-A',
      currentServerId: null,
      anchorTrusted: true,
    }),
    { action: 'boot', serverId: 'srv-A', switching: false },
  );
  // Same-host reconnect: the anchor belongs to this dial's target → boot.
  assert.deepEqual(
    anchor.planLocalBoot({
      helloServerId: null,
      anchorServerId: 'srv-A',
      currentServerId: null,
      anchorTrusted: true,
    }),
    { action: 'boot', serverId: 'srv-A', switching: false },
  );
  // Address-book switch to another host: wait for hello, never open old A.
  assert.deepEqual(
    anchor.planLocalBoot({
      helloServerId: null,
      anchorServerId: 'srv-A',
      currentServerId: null,
      anchorTrusted: false,
    }),
    { action: 'wait' },
  );
  // hello is authoritative even when the anchor was untrusted.
  assert.deepEqual(
    anchor.planLocalBoot({
      helloServerId: 'srv-B',
      anchorServerId: 'srv-A',
      currentServerId: null,
      anchorTrusted: false,
    }),
    { action: 'boot', serverId: 'srv-B', switching: false },
  );
  // Already open for the target → no reopen.
  assert.deepEqual(
    anchor.planLocalBoot({
      helloServerId: 'srv-B',
      anchorServerId: 'srv-B',
      currentServerId: 'srv-B',
      anchorTrusted: true,
    }),
    { action: 'wait' },
  );
});

/* ------------------------------------------- 2. connection target identity */

test('T1298: sameConnectionTarget ignores secrets and normalises trivial form', () => {
  assert.equal(
    anchor.sameConnectionTarget(
      { mode: 'relay', relayUrl: 'wss://relay.example/', code: 'abcde-12345' },
      { mode: 'relay', relayUrl: 'WSS://relay.example', code: 'ABCDE12345' },
    ),
    true,
  );
  assert.equal(
    anchor.sameConnectionTarget(
      { mode: 'relay', relayUrl: 'wss://relay.example', code: 'ABCDE-12345' },
      { mode: 'relay', relayUrl: 'wss://relay.example', code: 'FGHJK-67890' },
    ),
    false,
    'two machines behind one relay are different targets',
  );
  assert.equal(
    anchor.sameConnectionTarget(
      { mode: 'direct', baseUrl: 'http://127.0.0.1:4096/', token: 'a' },
      { mode: 'direct', baseUrl: 'http://127.0.0.1:4096', token: 'b' },
    ),
    true,
    'a rotated token is still the same host',
  );
  assert.equal(
    anchor.sameConnectionTarget(
      { mode: 'direct', baseUrl: 'http://a' },
      { mode: 'direct', baseUrl: 'http://b' },
    ),
    false,
  );
  assert.equal(anchor.sameConnectionTarget(null, { mode: 'direct', baseUrl: 'http://a' }), false);
  assert.equal(anchor.sameConnectionTarget('   ', 'x'), false);
});

test('T1298: persisted anchor target round-trips without secrets', () => {
  const raw = anchor.serializeConnectionTarget({
    mode: 'relay',
    relayUrl: 'wss://relay.example',
    code: 'ABCDE-12345',
    clientToken: 'secret-token',
  });
  assert.equal(raw.includes('secret-token'), false, 'the fingerprint must not store credentials');
  assert.deepEqual(anchor.parseConnectionTarget(raw), {
    mode: 'relay',
    relayUrl: 'wss://relay.example',
    code: 'ABCDE-12345',
  });
  assert.equal(anchor.parseConnectionTarget('not-json'), null);
  assert.equal(anchor.parseConnectionTarget(null), null);
  assert.equal(anchor.serializeConnectionTarget({ mode: 'direct', baseUrl: '' }), null);
});

/* ----------------------------------------- 3. old-host rows must be dropped */

test('T1298: hello for B drops A rows before the page merge', () => {
  // Baseline path (real reducer): a page for B cannot replace A's rows.
  let baseline = chatReducer(initialChatState, { type: 'reset-all' });
  baseline = chatReducer(baseline, { type: 'sessions', sessions: [session('from-a')] });
  baseline = chatReducer(baseline, { type: 'sessions', sessions: [session('from-b')] });
  assert.deepEqual(
    Object.keys(baseline.sessions).sort(),
    ['from-a', 'from-b'],
    'the sessions reducer merges by id and cannot drop old-host rows itself',
  );

  assert.equal(
    anchor.shouldResetSessionListForServer({ listServerId: 'srv-A', nextServerId: 'srv-B' }),
    true,
  );
  assert.equal(
    anchor.shouldResetSessionListForServer({ listServerId: 'srv-B', nextServerId: 'srv-B' }),
    false,
  );
  assert.equal(
    anchor.shouldResetSessionListForServer({ listServerId: null, nextServerId: 'srv-B' }),
    false,
  );
  assert.equal(
    anchor.shouldResetSessionListForServer({ listServerId: '', nextServerId: 'srv-B' }),
    false,
  );
  assert.equal(
    anchor.shouldResetSessionListForServer({ listServerId: 'srv-A', nextServerId: null }),
    false,
  );

  // The fixed sequence resets the host rows, then B's seed/page paints alone.
  let fixed = chatReducer(baseline, { type: 'sessions-reset' });
  fixed = chatReducer(fixed, { type: 'sessions', sessions: [session('from-b')] });
  assert.deepEqual(Object.keys(fixed.sessions), ['from-b']);
});

/* ----------------------------------------- 4. stale local seed read guard */

test('T1298: a stale local seed read is rejected after the host moved', () => {
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-A',
      listServerId: 'srv-A',
      knownServerId: 'srv-A',
    }),
    true,
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: null,
      listServerId: 'srv-A',
      knownServerId: null,
    }),
    false,
    'the runtime was closed while the read was in flight',
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-B',
      listServerId: 'srv-A',
      knownServerId: null,
    }),
    false,
    'the runtime switched to B while A read was in flight',
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-A',
      listServerId: 'srv-B',
      knownServerId: 'srv-B',
    }),
    false,
    'the list already belongs to B',
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: 'srv-A',
      runtimeServerId: 'srv-A',
      listServerId: null,
      knownServerId: 'srv-B',
    }),
    false,
    'hello/info already named B',
  );
  assert.equal(
    anchor.localSeedAllowed({
      seededServerId: '',
      runtimeServerId: 'srv-A',
      listServerId: null,
      knownServerId: null,
    }),
    false,
  );
});

/* ------------------------------------------------------- 5. source wiring */

test('T1298 wiring: StoreProvider gates the anchor and guards the seed', () => {
  assert.match(storeSource, /sameConnectionTarget\(/, 'compares dial target to anchor target');
  assert.match(storeSource, /anchorTrusted:/, 'passes anchor trust into planLocalBoot');
  assert.match(storeSource, /listServerRef/, 'tracks which server owns the session rows');
  assert.match(storeSource, /shouldResetSessionListForServer\(/, 'resets rows on host switch');
  assert.match(storeSource, /localSeedAllowed\(/, 'rejects stale seed reads');
  assert.match(storeSource, /serverId: string \| null;/, 'localData exposes its server identity');

  const disconnectStart = storeSource.indexOf('const disconnect = useCallback(');
  const disconnectBlock = storeSource.slice(
    disconnectStart,
    storeSource.indexOf('}, [applyAnchorUsable, applyRestart, tearDown, config]);', disconnectStart),
  );
  assert.ok(disconnectBlock.length > 0 && disconnectBlock.length < 4000, 'disconnect block bounded');
  assert.match(
    disconnectBlock,
    /applyAnchorUsable\(false\)/,
    'an explicit disconnect must not reopen the old host database',
  );

  const seedStart = storeSource.indexOf('T754: the seed now paints');
  assert.ok(seedStart > 0);
  const seedBlock = storeSource.slice(seedStart, storeSource.indexOf('}, [', seedStart));
  assert.match(seedBlock, /localRef\.current !== local/, 'verifies the runtime is still the same');
  assert.match(seedBlock, /localSeedAllowed\(/, 'verifies runtime/server/list ownership');
  const seedDepsStart = storeSource.indexOf('}, [', seedStart);
  const seedDeps = storeSource.slice(seedDepsStart, storeSource.indexOf('];', seedDepsStart));
  assert.match(seedDeps, /localData\.serverId/, 'server change re-runs the effect');

  const infoStart = storeSource.indexOf('const loadModelInfo = useCallback(');
  const infoBlock = storeSource.slice(infoStart, storeSource.indexOf('// T996', infoStart));
  assert.match(infoBlock, /adoptListServer\(/, 'info.server_id adopts the new host before the page');
});
