#!/usr/bin/env node
/**
 * T1338 — unified entertainment catalogue `kind: 'visual'` (mobile side).
 *
 *   node apps/mobile/scripts/nge-visual.test.mjs
 *
 * Pins: the 8 nini.game/1 packs stay `kind: 'text'`; the NGE visual cards are
 * `kind: 'visual'` with `nge.pack/1`; the launch helper builds the exact
 * `nini.hostbridge/1` `host.launch` message, posts to a host when present and
 * reports an honest placeholder otherwise.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-nge-visual-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const entries = [
  'apps/mobile/src/entertainment/catalog.ts',
  'apps/mobile/src/entertainment/visual.ts',
];
writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      lib: ['es2022', 'dom'],
      types: [],
      module: 'commonjs',
      moduleResolution: 'node10',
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
    files: entries.map((entry) => path.join(repoRoot, entry)),
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const shimRoot = path.join(outDir, 'node_modules/@nini/game-runtime');
mkdirSync(path.join(shimRoot, 'packs'), { recursive: true });
writeFileSync(
  path.join(shimRoot, 'package.json'),
  JSON.stringify({ name: '@nini/game-runtime', main: 'index.js' }),
);
writeFileSync(
  path.join(shimRoot, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(outDir, 'packages/nini-game-runtime/src/index.js'))});\n`,
);
writeFileSync(
  path.join(shimRoot, 'packs/index.js'),
  `module.exports = require(${JSON.stringify(path.join(outDir, 'packages/nini-game-runtime/src/packs/index.js'))});\n`,
);

const importOut = (relative) => import(pathToFileURL(path.join(outDir, relative)).href);
const catalog = await importOut('apps/mobile/src/entertainment/catalog.js');
const visual = await importOut('apps/mobile/src/entertainment/visual.js');

test('the eight text packs stay kind "text" and the visual cards are kind "visual"', () => {
  const textCards = catalog.packCards();
  assert.equal(textCards.length, 8);
  for (const card of textCards) assert.equal(card.kind, 'text');

  const cards = visual.visualCards();
  assert.equal(cards.length, 3);
  for (const card of cards) {
    assert.equal(card.kind, 'visual');
    assert.equal(card.gameFormat, 'nge.pack/1');
    assert.match(card.id, /^nge:/);
    assert.match(card.packId, /^[a-z0-9][a-z0-9._-]{0,63}$/);
    assert.match(card.packHash, /^[0-9a-f]{64}$/);
    assert.ok(card.platforms.includes('pico'), 'visual cards must list PICO');
    assert.ok(card.title.length > 0 && card.oneLiner.length > 0);
  }
  // T1343: the three cards — two landscape demos (orientation omitted =
  // landscape) and the portrait 《常山赵子龙·单骑救主》 action game.
  assert.deepEqual(
    cards.map((card) => card.packId),
    ['com.nini.demo.blocks', 'com.nini.demo.vr-screen', 'com.nini.game.zhaoyun-rescue'],
  );
  assert.equal(visual.visualOrientation(cards[0]), 'landscape');
  assert.equal(cards[0].orientation, undefined);
  assert.equal(visual.visualOrientation(cards[1]), 'landscape');
  assert.equal(cards[2].orientation, 'portrait');
  assert.equal(visual.visualOrientation(cards[2]), 'portrait');
  assert.equal(cards[2].title, '常山赵子龙·单骑救主');
  assert.equal(visual.visualCard('com.nini.game.zhaoyun-rescue').id, 'nge:com.nini.game.zhaoyun-rescue');
  assert.ok(visual.isVisualCardId('nge:com.nini.demo.blocks'));
  assert.equal(visual.isVisualCardId('soup-sea-turtle'), false);
  assert.equal(visual.visualCard('com.nini.demo.blocks').id, 'nge:com.nini.demo.blocks');
  assert.equal(visual.visualCard('nope'), undefined);
  // returned cards are copies, not shared mutable state
  cards[0].platforms.push('web');
  assert.equal(visual.visualCards()[0].platforms.filter((p) => p === 'web').length, 1);
});

test('launch message matches hostbridge host.launch validation', () => {
  const card = visual.visualCards()[0];
  const message = visual.visualLaunchMessage(card, {
    mode: 'room',
    roomCode: '123456',
    platform: 'pico',
  });
  assert.deepEqual(message, {
    t: 'host.launch',
    packId: card.packId,
    mode: 'room',
    roomCode: '123456',
    platform: 'pico',
  });
  assert.equal(visual.validateVisualLaunchMessage(message).ok, true);
  assert.deepEqual(visual.validateVisualLaunchMessage(visual.visualLaunchMessage(card)), {
    ok: true,
    issues: [],
  });

  const bad = [
    { t: 'host.launch', packId: 'Bad Id', mode: 'play' },
    { t: 'other', packId: 'com.p', mode: 'play' },
    { t: 'host.launch', packId: 'com.p', mode: 'turbo' },
    { t: 'host.launch', packId: 'com.p', mode: 'play', platform: 'switch' },
    { t: 'host.launch', packId: 'com.p', mode: 'play', roomCode: '12' },
    { t: 'host.launch', packId: 'com.p', mode: 'room' },
  ];
  for (const message of bad) {
    assert.equal(visual.validateVisualLaunchMessage(message).ok, false, JSON.stringify(message));
  }
});

test('launch uses the host bridge when present and an honest placeholder otherwise', () => {
  const card = visual.visualCards()[0];
  const placeholder = visual.launchVisualCard(card);
  assert.equal(placeholder.kind, 'placeholder');
  assert.equal(placeholder.reason, 'no-host');
  assert.equal(placeholder.message.t, 'host.launch');
  assert.equal(placeholder.message.packId, card.packId);
  assert.equal(placeholder.message.mode, 'play');

  const posted = [];
  const viaHost = visual.launchVisualCard(card, {
    postMessage(message, targetOrigin) {
      posted.push({ message, targetOrigin });
    },
  });
  assert.equal(viaHost.kind, 'bridge');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].targetOrigin, '*');
  assert.equal(posted[0].message.packId, card.packId);

  const brokenHost = visual.launchVisualCard(card, {
    postMessage() {
      throw new Error('closed');
    },
  });
  assert.equal(brokenHost.kind, 'placeholder');
  assert.equal(brokenHost.reason, 'host-error');

  const invalid = visual.launchVisualCard(card, undefined, { mode: 'room' });
  assert.equal(invalid.kind, 'placeholder');
  assert.equal(invalid.reason, 'invalid');
});
