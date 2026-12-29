#!/usr/bin/env node
/**
 * T1342 — NGE Web player host logic + iframe component (no browser, no Godot).
 *
 *   node apps/web/scripts/nge-web-player.test.mjs
 *
 * Pins:
 *   1. iframe URL construction (`VITE_NGE_WEB_BASE` default `/games/nge/web/index.html`,
 *      `?pack=&mode=play&bridge=web&origin=`, relative stays relative, absolute stays absolute);
 *   2. postMessage trust check (wrong source / wrong origin / null rejected);
 *   3. `nini.hostbridge/1` runtime->host validation (mirrors the contract);
 *   4. handshake state machine: runtime.hello -> host.hello + host.launch once,
 *      duplicate runtime.hello does not loop, started/state/pause/resume/error/exit,
 *      timeout and load errors, untrusted frames ignored;
 *   5. i18n keys for every status/error state exist in zh + en;
 *   6. VisualGamePlayer renders iframe attributes (title/sandbox/allow/src) and
 *      EntertainmentPane opens it on a visual card pick.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { compileForNode, repoRoot } from './lib/compile-ts.mjs';
import { loadContract } from '../../../packages/nini-game-cli/src/contract.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ---------------------------------------------- pure module (compileForNode) */

const pure = await compileForNode(
  [path.join(webRoot, 'src/lib/entertainment/ngeWebPlayer.ts')],
  'nini-web-nge-player-pure-',
);
test.after(() => pure.cleanup());
const player = await pure.load('entertainment/ngeWebPlayer.js');

/* --------------------------------- component + i18n (tsconfig project, jsx) */

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-nge-player-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      lib: ['es2022', 'dom', 'dom.iterable'],
      types: [],
      module: 'commonjs',
      moduleResolution: 'node10',
      jsx: 'react-jsx',
      ignoreDeprecations: '6.0',
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      isolatedModules: true,
      outDir,
      rootDir: repoRoot,
      baseUrl: repoRoot,
      paths: {
        '@nini/game-runtime': ['packages/nini-game-runtime/src/index.ts'],
        '@nini/game-runtime/packs': ['packages/nini-game-runtime/src/packs/index.ts'],
      },
    },
    // Inline array literal on purpose: `scripts/workspace-paths.test.mjs`
    // follows this list to prove every compiled workspace import is mapped.
    include: [
      path.join(repoRoot, 'apps/web/src/lib/i18n.ts'),
      path.join(repoRoot, 'apps/web/src/lib/entertainment/ngeWebPlayer.ts'),
      path.join(repoRoot, 'apps/web/src/components/VisualGamePlayer.tsx'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/catalog.ts'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/visual.ts'),
    ],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(outDir, relative));
const i18n = load('apps/web/src/lib/i18n.js');
const visual = load('apps/mobile/src/entertainment/visual.js');
const { VisualGamePlayer } = load('apps/web/src/components/VisualGamePlayer.js');
const { renderToStaticMarkup } = require('react-dom/server');
const { createElement } = require('react');

const contract = loadContract();
const CARD = visual.visualCards().find((card) => card.packId === 'com.nini.demo.blocks');
const BLOCKS = visual.visualCards()[0];
const ZHAOYUN = visual.visualCards().find((card) => card.packId === 'com.nini.game.zhaoyun-rescue');
assert.ok(CARD && BLOCKS && ZHAOYUN, 'built-in visual cards missing');

/* ------------------------------------------------------------------ 1. URL */

test('buildNgeWebUrl: default relative base, params, existing query, absolute base', () => {
  // empty / unset env falls back to the deployed same-origin path
  assert.equal(player.ngeWebBase(undefined), '/games/nge/web/index.html');
  assert.equal(player.ngeWebBase('  '), '/games/nge/web/index.html');
  assert.equal(
    player.ngeWebBase(' https://cdn.example/x/index.html '),
    'https://cdn.example/x/index.html',
  );

  const relative = player.buildNgeWebUrl('/games/nge/web/index.html', {
    packId: 'com.nini.demo.blocks',
    parentOrigin: 'https://nini.flygpt.cc',
  });
  assert.equal(
    relative,
    '/games/nge/web/index.html?pack=com.nini.demo.blocks&mode=play&bridge=web&origin=https%3A%2F%2Fnini.flygpt.cc',
  );

  const withQuery = player.buildNgeWebUrl('/x/index.html?v=2#hash', {
    packId: 'com.nini.demo.vr-screen',
    mode: 'spectate',
  });
  assert.equal(
    withQuery,
    '/x/index.html?v=2&pack=com.nini.demo.vr-screen&mode=spectate&bridge=web',
  );

  const absolute = player.buildNgeWebUrl('http://127.0.0.1:8080/games/nge/web/index.html', {
    packId: 'com.nini.demo.blocks',
    parentOrigin: 'http://127.0.0.1:5173',
  });
  assert.equal(
    absolute,
    'http://127.0.0.1:8080/games/nge/web/index.html?pack=com.nini.demo.blocks&mode=play&bridge=web&origin=http%3A%2F%2F127.0.0.1%3A5173',
  );

  assert.throws(
    () => player.buildNgeWebUrl('/games/nge/web/index.html', { packId: '../bad' }),
    /invalid pack id/,
  );
});

test('buildNgeShareUrl (T1353): static OG share page for known games, runtime fallback otherwise', () => {
  // Known web-runnable games → their static share page (absolute URL on the
  // page origin), no pack/mode/bridge/origin query.
  assert.equal(
    player.buildNgeShareUrl('/games/nge/web/index.html', {
      packId: 'com.nini.game.zhaoyun-rescue',
      pageOrigin: 'https://nini.flygpt.cc',
    }),
    'https://nini.flygpt.cc/game/zhaoyun.html',
  );
  assert.equal(
    player.buildNgeShareUrl('/games/nge/web/index.html', {
      packId: 'com.nini.demo.blocks',
      mode: 'play',
      pageOrigin: 'https://nini.flygpt.cc',
    }),
    'https://nini.flygpt.cc/game/blocks.html',
  );
  // local dev uses the current page origin
  assert.equal(
    player.buildNgeShareUrl('/games/nge/web/index.html', {
      packId: 'com.nini.game.zhaoyun-rescue',
      pageOrigin: 'http://127.0.0.1:5173',
    }),
    'http://127.0.0.1:5173/game/zhaoyun.html',
  );
  // pageOrigin missing + absolute base → use the base's origin
  assert.equal(
    player.buildNgeShareUrl('http://127.0.0.1:8080/games/nge/web/index.html', {
      packId: 'com.nini.demo.blocks',
    }),
    'http://127.0.0.1:8080/game/blocks.html',
  );
  // no origin at all → deployed origin fallback (still an absolute share URL)
  assert.equal(
    player.buildNgeShareUrl('/games/nge/web/index.html', { packId: 'com.nini.demo.blocks' }),
    'https://nini.flygpt.cc/game/blocks.html',
  );
  assert.equal(player.NGE_SHARE_PAGE_PATHS['com.nini.game.zhaoyun-rescue'], 'zhaoyun.html');
  assert.equal(player.NGE_SHARE_PAGE_PATHS['com.nini.game.copper-bay'], 'tank.html');
  assert.equal(
    player.buildNgeShareUrl('/games/nge/web/index.html', { packId: 'com.nini.game.copper-bay' }),
    'https://nini.flygpt.cc/game/tank.html',
  );

  // Unknown pack → T1351 runtime standalone URL (absolute base stays absolute)
  assert.equal(
    player.buildNgeShareUrl('http://127.0.0.1:8080/games/nge/web/index.html', {
      packId: 'com.example.unknown',
      pageOrigin: 'http://127.0.0.1:5173',
    }),
    'http://127.0.0.1:8080/games/nge/web/index.html?pack=com.example.unknown&mode=play',
  );
  // existing bridge/origin query is dropped, hash cleared, other params kept
  assert.equal(
    player.buildNgeShareUrl(
      '/x/index.html?v=2&bridge=web&origin=https%3A%2F%2Fnini.flygpt.cc#hash',
      {
        packId: 'com.example.unknown',
        mode: 'spectate',
        pageOrigin: 'https://nini.flygpt.cc',
      },
    ),
    'https://nini.flygpt.cc/x/index.html?v=2&pack=com.example.unknown&mode=spectate',
  );
  // invalid pack id / unknown pack with relative base and no page origin are rejected
  assert.throws(
    () =>
      player.buildNgeShareUrl('/games/nge/web/index.html', {
        packId: '../bad',
        pageOrigin: 'https://nini.flygpt.cc',
      }),
    /invalid pack id/,
  );
  assert.throws(
    () => player.buildNgeShareUrl('/games/nge/web/index.html', { packId: 'com.example.unknown' }),
    /relative base requires pageOrigin/,
  );
});

test('resolveNgeWebOrigin / postTargetOrigin follow the base and reject junk', () => {
  assert.equal(
    player.resolveNgeWebOrigin('/games/nge/web/index.html', 'https://nini.flygpt.cc'),
    'https://nini.flygpt.cc',
  );
  assert.equal(
    player.resolveNgeWebOrigin(
      'http://127.0.0.1:8080/games/nge/web/index.html',
      'http://127.0.0.1:5173',
    ),
    'http://127.0.0.1:8080',
  );
  assert.equal(player.postTargetOrigin('https://nini.flygpt.cc'), 'https://nini.flygpt.cc');
  assert.equal(player.postTargetOrigin('null'), '*');
  assert.equal(player.postTargetOrigin(''), '*');
});

/* ------------------------------------------------------- 2. trust + contract */

test('isTrustedFrameMessage requires both the iframe window and the expected origin', () => {
  const frameWindow = { name: 'iframe-window' };
  const expected = { expectedOrigin: 'https://nini.flygpt.cc', frameWindow };
  assert.equal(
    player.isTrustedFrameMessage(
      { origin: 'https://nini.flygpt.cc', source: frameWindow },
      expected,
    ),
    true,
  );
  assert.equal(
    player.isTrustedFrameMessage({ origin: 'https://evil.example', source: frameWindow }, expected),
    false,
  );
  assert.equal(
    player.isTrustedFrameMessage(
      { origin: 'https://nini.flygpt.cc', source: { other: true } },
      expected,
    ),
    false,
  );
  assert.equal(
    player.isTrustedFrameMessage({ origin: 'https://nini.flygpt.cc', source: null }, expected),
    false,
  );
  assert.equal(player.isTrustedFrameMessage(null, expected), false);
  assert.equal(
    player.isTrustedFrameMessage(
      { origin: 'https://nini.flygpt.cc', source: frameWindow },
      { expectedOrigin: 'https://nini.flygpt.cc', frameWindow: null },
    ),
    false,
  );
});

test('protocol constants, capability bits and message sets mirror @nini/game-contract', () => {
  assert.equal(player.NGE_HOSTBRIDGE_PROTOCOL, contract.BRIDGE_VERSION);
  assert.equal(player.NGE_HOSTBRIDGE_PROTOCOL, 'nini.hostbridge/1');
  assert.equal(player.BRIDGE_ALL_CAPABILITIES, contract.BRIDGE_ALL_CAPABILITIES);
  assert.equal(player.BRIDGE_ALL_CAPABILITIES, 63);
  assert.deepEqual([...player.HOST_TO_RUNTIME_TYPES], [...contract.HOST_TO_RUNTIME_TYPES]);
  assert.deepEqual([...player.RUNTIME_TO_HOST_TYPES], [...contract.RUNTIME_TO_HOST_TYPES]);
  // web host capabilities are a subset: packDelivery|save|liveConfig|perfHud
  assert.equal(player.WEB_HOST_CAPABILITIES & ~contract.BRIDGE_ALL_CAPABILITIES, 0);
  assert.equal(
    player.WEB_HOST_CAPABILITIES,
    contract.BRIDGE_CAPABILITIES.packDelivery |
      contract.BRIDGE_CAPABILITIES.save |
      contract.BRIDGE_CAPABILITIES.liveConfig |
      contract.BRIDGE_CAPABILITIES.perfHud,
  );
  const hello = player.createHostHello();
  assert.deepEqual(hello, {
    t: 'host.hello',
    protocol: contract.BRIDGE_VERSION,
    host: 'web',
    platform: 'web',
    capabilities: player.WEB_HOST_CAPABILITIES,
  });
  assert.deepEqual(player.createHostLaunch('com.nini.demo.blocks'), {
    t: 'host.launch',
    packId: 'com.nini.demo.blocks',
    mode: 'play',
  });
  assert.equal(player.createHostLaunch('BAD ID'), null);
  assert.deepEqual(player.createHostStop(), { t: 'host.stop' });
});

/* ----------------------------------------------------- 3. message validation */

test('validateRuntimeMessage mirrors bridge.gd runtime->host rules', () => {
  const ok = player.validateRuntimeMessage({
    t: 'runtime.hello',
    protocol: 'nini.hostbridge/1',
    runtime: 'godot',
    engineVersion: '1.0.0',
    capabilities: 63,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.message.t, 'runtime.hello');

  const bad = [
    null,
    'runtime.hello',
    { t: 'host.launch', packId: 'com.nini.demo.blocks', mode: 'play' }, // wrong direction
    { t: 'nope' },
    { t: 'runtime.hello', protocol: 'nini.hostbridge/2', runtime: 'godot', capabilities: 63 },
    { t: 'runtime.hello', protocol: 'nini.hostbridge/1', runtime: 'unity', capabilities: 63 },
    { t: 'runtime.hello', protocol: 'nini.hostbridge/1', runtime: 'godot', capabilities: 64 },
    { t: 'runtime.hello', protocol: 'nini.hostbridge/1', runtime: 'godot', capabilities: 1.5 },
    { t: 'runtime.pong', ts: 'x' },
    { t: 'game.state', tick: 1.5 },
    { t: 'game.event', name: '' },
    { t: 'game.exit' },
    { t: 'perf.sample', fps: 60, frameMs: 16, dropped: 0 },
  ];
  for (const message of bad) {
    assert.equal(
      player.validateRuntimeMessage(message).ok,
      false,
      `expected reject: ${JSON.stringify(message)}`,
    );
  }
  for (const message of [
    { t: 'runtime.pong', ts: 1234 },
    { t: 'game.state', tick: 7, state: { score: 2 } },
    { t: 'game.event', name: 'started', payload: { packId: 'x' } },
    { t: 'game.exit', reason: 'complete', outcome: 'win' },
    { t: 'perf.sample', fps: 60, frameMs: 16.6, dropped: 0.01, refreshHz: 72 },
  ]) {
    assert.equal(
      player.validateRuntimeMessage(message).ok,
      true,
      `expected accept: ${JSON.stringify(message)}`,
    );
  }
});

/* ------------------------------------------------------- 4. state machine */

test('handshake: first runtime.hello replies host.hello + host.launch once', () => {
  const start = player.initialNgePlayerState('com.nini.demo.blocks');
  assert.deepEqual(start, { phase: 'loading', packId: 'com.nini.demo.blocks' });
  assert.equal(player.ngePlayerPending(start), true);

  const hello = {
    t: 'runtime.hello',
    protocol: 'nini.hostbridge/1',
    runtime: 'godot',
    engineVersion: '1.0.0',
    capabilities: 63,
  };
  const first = player.reduceNgePlayer(start, { kind: 'message', data: hello, trusted: true });
  assert.equal(first.state.phase, 'launching');
  assert.equal(first.state.hello.engineVersion, '1.0.0');
  assert.equal(first.state.hello.capabilities, 63);
  assert.deepEqual(first.effects, [
    {
      t: 'host.hello',
      protocol: 'nini.hostbridge/1',
      host: 'web',
      platform: 'web',
      capabilities: player.WEB_HOST_CAPABILITIES,
    },
    { t: 'host.launch', packId: 'com.nini.demo.blocks', mode: 'play' },
  ]);

  // the runtime answers host.hello with another runtime.hello: no loop
  const second = player.reduceNgePlayer(first.state, {
    kind: 'message',
    data: hello,
    trusted: true,
  });
  assert.equal(second.state.phase, 'launching');
  assert.deepEqual(second.effects, []);

  // untrusted frames (wrong source/origin) are dropped before validation
  const untrusted = player.reduceNgePlayer(start, {
    kind: 'message',
    data: hello,
    trusted: false,
  });
  assert.equal(untrusted.state, start);
  assert.deepEqual(untrusted.effects, []);

  // invalid launch pack id surfaces an error instead of posting a bad frame
  const badState = player.initialNgePlayerState('Not A Pack');
  const bad = player.reduceNgePlayer(badState, { kind: 'message', data: hello, trusted: true });
  assert.equal(bad.state.phase, 'error');
  assert.equal(bad.state.errorKind, 'invalid');
  assert.deepEqual(bad.effects, []);
});

test('events: started → running, state updates score/tick, pause/resume, error, exit', () => {
  let state = player.reduceNgePlayer(player.initialNgePlayerState('com.nini.demo.blocks'), {
    kind: 'message',
    data: { t: 'runtime.hello', protocol: 'nini.hostbridge/1', runtime: 'godot', capabilities: 63 },
    trusted: true,
  }).state;

  const started = player.reduceNgePlayer(state, {
    kind: 'message',
    data: { t: 'game.event', name: 'started', payload: { packId: 'com.nini.demo.blocks' } },
    trusted: true,
  });
  assert.equal(started.state.phase, 'running');
  assert.equal(started.state.lastEvent, 'started');
  assert.deepEqual(started.effects, []);
  state = started.state;

  const ticked = player.reduceNgePlayer(state, {
    kind: 'message',
    data: { t: 'game.state', tick: 12, state: { score: 3, elapsed: 1.2 } },
    trusted: true,
  }).state;
  assert.equal(ticked.phase, 'running');
  assert.equal(ticked.tick, 12);
  assert.equal(ticked.score, 3);

  const paused = player.reduceNgePlayer(ticked, {
    kind: 'message',
    data: { t: 'game.event', name: 'paused' },
    trusted: true,
  }).state;
  assert.equal(paused.phase, 'paused');
  const resumed = player.reduceNgePlayer(paused, {
    kind: 'message',
    data: { t: 'game.event', name: 'resumed' },
    trusted: true,
  }).state;
  assert.equal(resumed.phase, 'running');

  const runtimeError = player.reduceNgePlayer(resumed, {
    kind: 'message',
    data: { t: 'game.event', name: 'error', payload: { reason: 'pack_not_found' } },
    trusted: true,
  }).state;
  assert.equal(runtimeError.phase, 'error');
  assert.equal(runtimeError.errorKind, 'runtime');
  assert.equal(runtimeError.errorDetail, 'pack_not_found');

  const exited = player.reduceNgePlayer(resumed, {
    kind: 'message',
    data: { t: 'game.exit', reason: 'complete', outcome: 'win' },
    trusted: true,
  }).state;
  assert.equal(exited.phase, 'exited');
  assert.equal(exited.exitReason, 'complete');
  assert.equal(exited.outcome, 'win');

  // pong/perf.sample do not change the phase
  const pong = player.reduceNgePlayer(resumed, {
    kind: 'message',
    data: { t: 'runtime.pong', ts: 1 },
    trusted: true,
  });
  assert.equal(pong.state, resumed);
  assert.deepEqual(pong.effects, []);

  // invalid frames do not change the state either
  const junk = player.reduceNgePlayer(resumed, {
    kind: 'message',
    data: { t: 'game.event', name: '' },
    trusted: true,
  });
  assert.equal(junk.state, resumed);
});

test('timeout / load error / late timeout after running', () => {
  const loading = player.initialNgePlayerState('com.nini.demo.blocks');
  const timedOut = player.reduceNgePlayer(loading, { kind: 'timeout' });
  assert.equal(timedOut.state.phase, 'error');
  assert.equal(timedOut.state.errorKind, 'timeout');

  const launching = player.reduceNgePlayer(loading, {
    kind: 'message',
    data: { t: 'runtime.hello', protocol: 'nini.hostbridge/1', runtime: 'godot', capabilities: 63 },
    trusted: true,
  }).state;
  const launchTimeout = player.reduceNgePlayer(launching, { kind: 'timeout' }).state;
  assert.equal(launchTimeout.phase, 'error');
  assert.equal(launchTimeout.errorKind, 'timeout');

  const running = player.reduceNgePlayer(launching, {
    kind: 'message',
    data: { t: 'game.event', name: 'started' },
    trusted: true,
  }).state;
  const late = player.reduceNgePlayer(running, { kind: 'timeout' });
  assert.equal(late.state, running);
  assert.equal(late.state.phase, 'running');

  const loadError = player.reduceNgePlayer(loading, {
    kind: 'error',
    errorKind: 'load',
    detail: 'HTTP 404',
  });
  assert.equal(loadError.state.phase, 'error');
  assert.equal(loadError.state.errorKind, 'load');
  assert.equal(loadError.state.errorDetail, 'HTTP 404');

  const ok = player.reduceNgePlayer(loading, {
    kind: 'message',
    data: { t: 'runtime.hello', protocol: 'nini.hostbridge/1', runtime: 'godot', capabilities: 63 },
    trusted: true,
  }).state;
  assert.equal(player.ngePlayerPending(ok), true);
  assert.equal(player.ngePlayerPending(running), false);
  assert.equal(player.ngePlayerPending(timedOut.state), false);
});

/* --------------------------------------------------- 5. i18n keys + render */

test('every player status/error key exists in zh and en', () => {
  const keys = new Set([
    'entertainment.visual.loading',
    'entertainment.visual.running',
    'entertainment.visual.paused',
    'entertainment.visual.exited',
    'entertainment.visual.frameTitle',
    'entertainment.visual.retry',
    'entertainment.visual.close',
    'entertainment.visual.exit',
    'entertainment.visual.share',
    'entertainment.visual.showControls',
    'entertainment.visual.shareCopied',
    'entertainment.visual.shareFailed',
    'entertainment.visual.error.title',
    'entertainment.visual.error.load',
    'entertainment.visual.error.timeout',
    'entertainment.visual.error.runtime',
    'entertainment.visual.error.hint',
  ]);
  const samples = [
    player.initialNgePlayerState('com.nini.demo.blocks'),
    { phase: 'running', packId: 'x' },
    { phase: 'paused', packId: 'x' },
    { phase: 'exited', packId: 'x', exitReason: 'complete' },
    { phase: 'error', packId: 'x', errorKind: 'timeout' },
    { phase: 'error', packId: 'x', errorKind: 'load' },
    { phase: 'error', packId: 'x', errorKind: 'runtime', errorDetail: 'pack_not_found' },
  ];
  for (const sample of samples) keys.add(player.ngePlayerStatusKey(sample));
  for (const key of keys) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry, `missing i18n key ${key}`);
    assert.ok(entry.zh && entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en && entry.en.trim().length > 0, `${key} missing en`);
  }
  assert.match(
    i18n.MESSAGES['entertainment.visual.error.hint'].zh,
    /scripts\/build-web-runtime\.sh/,
  );
  assert.match(i18n.MESSAGES['entertainment.visual.error.hint'].zh, /\/games\/nge\/web\//);
  assert.match(i18n.MESSAGES['entertainment.visual.error.runtime'].zh, /\{reason\}/);
  // Chinese copy interpolation works with the placeholder
  i18n.setLang('zh');
  assert.match(
    i18n.t('entertainment.visual.error.runtime', { reason: 'pack_not_found' }),
    /pack_not_found/,
  );
  i18n.setLang('en');
  assert.match(i18n.t('entertainment.visual.frameTitle', { title: 'Blocks' }), /Blocks/);
  i18n.setLang('zh');
});

test('VisualGamePlayer renders the iframe contract (title, sandbox, allow, handshake URL)', () => {
  const html = renderToStaticMarkup(
    createElement(VisualGamePlayer, {
      card: CARD,
      baseUrl: '/games/nge/web/index.html',
      onClose() {},
    }),
  );
  assert.match(html, /data-testid="nge-player"/);
  assert.match(html, /data-phase="loading"/);
  assert.match(html, /data-pack="com\.nini\.demo\.blocks"/);
  // T1343: old landscape cards are unchanged (no --portrait modifier)
  assert.match(html, /class="nge-player"/);
  assert.match(html, /data-orientation="landscape"/);
  assert.equal(html.includes('nge-player--portrait'), false);
  assert.match(html, /<iframe/);
  assert.match(html, /data-testid="nge-player-frame"/);
  assert.match(html, /sandbox="allow-scripts allow-same-origin"/);
  assert.match(html, /allow="fullscreen; autoplay"/);
  assert.match(html, /title="视觉游戏：方块演示（2D）"/);
  assert.match(
    html,
    /src="\/games\/nge\/web\/index\.html\?pack=com\.nini\.demo\.blocks&amp;mode=play&amp;bridge=web&amp;origin=http%3A%2F%2Flocalhost"/,
  );
  // loading state is visible, no error block while the handshake is pending
  assert.match(html, /data-testid="nge-player-loading"/);
  assert.equal(html.includes('data-testid="nge-player-error"'), false);
  // T1351 floating bar: exit + share (H5 link) buttons are present
  assert.match(html, /class="nge-player-head"/);
  assert.match(html, /data-testid="nge-player-close"[^>]*>退出</);
  assert.match(html, /data-testid="nge-player-share"[^>]*>分享</);
  // no share note is rendered before the user interacts
  assert.equal(html.includes('data-testid="nge-player-share-note"'), false);

  // absolute (cross-origin dev) base stays absolute
  const cross = renderToStaticMarkup(
    createElement(VisualGamePlayer, {
      card: BLOCKS,
      baseUrl: 'http://127.0.0.1:8080/games/nge/web/index.html',
      onClose() {},
    }),
  );
  assert.match(cross, /src="http:\/\/127\.0\.0\.1:8080\/games\/nge\/web\/index\.html\?pack=/);
});

test('T1351 fullscreen player CSS: floating header over a full-viewport black stage', () => {
  const css = readFileSync(path.join(webRoot, 'src/index.css'), 'utf8');
  // the fixed stage is pure black via the T1351 token (always dark, even in light theme)
  assert.match(css, /--nge-stage: #000000;/);
  assert.match(css, /--nge-float-bg: rgb\(10 12 20 \/ 72%\);/);
  // the player stage is fixed full-viewport black
  assert.match(
    css,
    /\.nge-player \{[^}]*position: fixed;[^}]*inset: 0;[^}]*background: var\(--nge-stage\);/,
  );
  assert.match(css, /\.nge-player-body \{[^}]*flex: 1;[^}]*background: var\(--nge-stage\);/);
  assert.match(
    css,
    /\.nge-player-frame \{[^}]*width: 100%;[^}]*height: 100%;[^}]*background: var\(--nge-stage\);/,
  );
  // header is an absolute translucent floating bar pinned to the top edge
  // (T1352: no safe-area offset), with z-index
  assert.match(css, /\.nge-player-head \{[^}]*position: absolute;/);
  assert.match(css, /\.nge-player-head \{[^}]*top: 4px;/);
  assert.match(css, /\.nge-player-head \{[^}]*left: 8px;/);
  assert.match(css, /\.nge-player-head \{[^}]*right: 8px;/);
  assert.match(css, /\.nge-player-head \{[^}]*z-index: 3;/);
  assert.match(css, /\.nge-player-head \{[^}]*border-radius: 999px;/);
  assert.match(css, /\.nge-player-head \{[^}]*background: var\(--nge-float-bg\);/);
  // white buttons on the floating bar
  assert.match(css, /\.nge-player-btn \{[^}]*color: var\(--nge-float-text\);/);
  // share note/toast styles exist below the bar
  assert.match(css, /\.nge-player-share-note \{[^}]*position: absolute;/);
  assert.match(css, /\.nge-player-share-url \{/);
  // T1351 rules live in the token-only tail of the stylesheet (the repo guards
  // appended CSS against hard-coded colours).
  const block = css.slice(css.indexOf('.nge-player {'), css.indexOf('.nge-player--portrait'));
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, 'T1351 CSS must consume tokens');
  assert.equal(/\brgba?\(/.test(block), false, 'T1351 CSS must consume tokens');
});

test('T1352/T1355 auto-hide bar + visible reveal handle + overscroll lock (player + CSS)', () => {
  const src = readFileSync(path.join(webRoot, 'src/components/VisualGamePlayer.tsx'), 'utf8');
  // bar auto-hides after 5 s while running only; error / exited keep it visible
  assert.match(src, /const \[barVisible, setBarVisible\] = useState\(true\);/);
  assert.match(src, /if \(!barVisible \|\| state\.phase !== 'running'\) return undefined;/);
  assert.match(src, /setTimeout\(\(\) => setBarVisible\(false\), 5000\)/);
  assert.doesNotMatch(src, /setBarVisible\(false\), 3000\)/);
  assert.match(src, /if \(stateRef\.current\.phase !== 'running'\) return;/);
  // touching/clicking the game area (including same-origin iframe doc) hides it
  assert.match(src, /onPointerDown=\{hideBar\}/);
  assert.match(src, /contentDocument/);
  assert.match(src, /doc\.addEventListener\('pointerdown', onInteract, true\)/);
  assert.match(src, /doc\.removeEventListener\('pointerdown', onInteract, true\)/);
  // hidden bar renders the visible pill handle (three dots)
  assert.match(src, /\{barVisible \? \(\s*<header className="nge-player-head">/);
  assert.match(src, /data-testid="nge-player-bar-reveal"/);
  assert.match(src, /aria-label=\{t\('entertainment\.visual\.showControls'\)\}/);
  assert.match(src, /onClick=\{showBar\}/);
  assert.match(src, /<span className="nge-player-bar-reveal-pill" aria-hidden="true">/);
  assert.equal((src.match(/className="nge-player-bar-reveal-dot"/g) ?? []).length, 3);

  const css = readFileSync(path.join(webRoot, 'src/index.css'), 'utf8');
  assert.match(css, /\.nge-player \{[^}]*overscroll-behavior: none;/);
  assert.match(
    css,
    /\.nge-player-bar-reveal \{[^}]*position: absolute;[^}]*top: calc\(env\(safe-area-inset-top, 0px\) \+ 4px\);/,
  );
  assert.match(css, /\.nge-player-bar-reveal \{[^}]*width: 120px;[^}]*height: 44px;/);
  assert.match(css, /\.nge-player-bar-reveal \{[^}]*background: transparent;/);
  assert.match(
    css,
    /\.nge-player-bar-reveal-pill \{[^}]*width: 48px;[^}]*height: 22px;[^}]*border-radius: 999px;[^}]*border: 1px solid var\(--nge-float-border\);[^}]*background: var\(--nge-float-bg\);/,
  );
  assert.match(
    css,
    /\.nge-player-bar-reveal-dot \{[^}]*width: 4px;[^}]*height: 4px;[^}]*border-radius: 50%;[^}]*background: var\(--nge-float-text\);/,
  );
  // still token-only in the T1351/T1352/T1355 block
  const block = css.slice(css.indexOf('.nge-player {'), css.indexOf('.nge-player--portrait'));
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, 'T1352 CSS must consume tokens');
  assert.equal(/\brgba?\(/.test(block), false, 'T1352 CSS must consume tokens');
});

test('T1377 all visual cards render landscape (zhaoyun included, no portrait modifier)', () => {
  assert.equal(visual.visualOrientation(ZHAOYUN), 'landscape');
  for (const card of visual.visualCards()) {
    assert.equal(visual.visualOrientation(card), 'landscape', `${card.packId} must be landscape`);
  }
  const html = renderToStaticMarkup(
    createElement(VisualGamePlayer, {
      card: ZHAOYUN,
      baseUrl: '/games/nge/web/index.html',
      onClose() {},
    }),
  );
  assert.match(html, /class="nge-player"/);
  assert.equal(html.includes('nge-player--portrait'), false);
  assert.match(html, /data-orientation="landscape"/);
  assert.equal(html.includes('data-orientation="portrait"'), false);
  assert.match(html, /data-pack="com\.nini\.game\.zhaoyun-rescue"/);
  assert.match(html, /title="视觉游戏：常山赵子龙·单骑救主"/);
  assert.match(
    html,
    /src="\/games\/nge\/web\/index\.html\?pack=com\.nini\.game\.zhaoyun-rescue&amp;mode=play&amp;bridge=web&amp;origin=http%3A%2F%2Flocalhost"/,
  );
  // iframe itself is landscape
  const frameTag = /<iframe[^>]*data-testid="nge-player-frame"[^>]*>/.exec(html);
  assert.ok(frameTag, 'iframe tag rendered');
  assert.match(frameTag[0], /data-orientation="landscape"/);
  // T1377: portrait phones get a rotate-to-landscape hint (non-blocking).
  assert.match(html, /class="nge-player-rotate-hint"/);
  assert.match(html, /请横屏游玩 · Rotate to landscape/);
  const src = readFileSync(path.join(webRoot, 'src/components/VisualGamePlayer.tsx'), 'utf8');
  assert.equal(src.includes('nge-player--portrait'), false, 'player must not emit portrait class');
  assert.equal(
    src.includes('visualOrientation'),
    false,
    'player no longer branches on orientation',
  );
  // CSS: legacy portrait rules are unused; rotate hint is shown only on upright phones.
  const css = readFileSync(path.join(webRoot, 'src/index.css'), 'utf8');
  assert.match(css, /\.nge-player-rotate-hint \{[^}]*pointer-events: none;/);
  assert.match(
    css,
    /@media \(orientation: portrait\) and \(max-width: 900px\) \{\s*\n\s*\.nge-player-rotate-hint \{\s*\n\s*display: block;/,
  );
  const portraitBlock = css.slice(css.indexOf('.nge-player--portrait .nge-player-body'));
  assert.equal(
    /container-type|aspect-ratio|min\(100cqw|min\(100cqh/.test(portraitBlock),
    false,
    'legacy portrait CSS must not cap the iframe to a 9:16 letterbox stage',
  );
  assert.equal(
    /width: min\(/.test(portraitBlock),
    false,
    'legacy portrait frame width must be 100%, not min(100cqw, ...)',
  );
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b/.test(portraitBlock),
    false,
    'legacy portrait CSS must not hard-code colours',
  );
  assert.equal(
    /rgb\(/.test(portraitBlock),
    false,
    'legacy portrait CSS must not hard-code rgb colours',
  );
});

test('EntertainmentPane opens VisualGamePlayer on visual card pick (no placeholder notice)', () => {
  const pane = readFileSync(path.join(webRoot, 'src/components/EntertainmentPane.tsx'), 'utf8');
  assert.ok(pane.includes("import { VisualGamePlayer } from './VisualGamePlayer';"));
  assert.ok(pane.includes('ngeWebBase(import.meta.env.VITE_NGE_WEB_BASE)'));
  assert.ok(pane.includes('<VisualGamePlayer'));
  assert.ok(pane.includes('onPickVisual={(card) =>'));
  assert.ok(pane.includes('setVisualCard(card)'));
  assert.ok(pane.includes('setVisualCard(null)'));
  assert.equal(
    pane.includes('launchVisualCardInWeb'),
    false,
    'the pane must open the real player, not the postMessage placeholder',
  );
  assert.equal(
    pane.includes('visualPlaceholder'),
    false,
    'visualPlaceholder copy must not be shown for the built-in player',
  );
  const css = readFileSync(path.join(webRoot, 'src/index.css'), 'utf8');
  assert.ok(css.includes('.nge-player'));
  assert.ok(css.includes('.nge-player-frame'));
  assert.ok(css.includes('.nge-player-error'));
});
