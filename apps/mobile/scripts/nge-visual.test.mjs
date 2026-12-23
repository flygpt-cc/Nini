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
 *
 * T1349 adds the mobile player URL: `visualGameUrl` points at the hosted NGE
 * web runtime (`?pack=<encoded>&mode=play`) for web-runnable cards and returns
 * `null` for PICO/desktop-only cards.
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
  assert.equal(cards.length, 4);
  for (const card of cards) {
    assert.equal(card.kind, 'visual');
    assert.equal(card.gameFormat, 'nge.pack/1');
    assert.match(card.id, /^nge:/);
    assert.match(card.packId, /^[a-z0-9][a-z0-9._-]{0,63}$/);
    assert.match(card.packHash, /^[0-9a-f]{64}$/);
    assert.ok(card.platforms.includes('pico'), 'visual cards must list PICO');
    assert.ok(card.title.length > 0 && card.oneLiner.length > 0);
  }
  // T1377: every NGE visual card is landscape — the two demos omit orientation
  // (defaults to landscape), 《常山赵子龙·单骑救主》 is now a 1280x720 landscape
  // side-scroller and (T1373) Copper Bay is landscape.
  assert.deepEqual(
    cards.map((card) => card.packId),
    [
      'com.nini.demo.blocks',
      'com.nini.demo.vr-screen',
      'com.nini.game.zhaoyun-rescue',
      'com.nini.game.copper-bay',
    ],
  );
  assert.equal(visual.visualOrientation(cards[0]), 'landscape');
  assert.equal(cards[0].orientation, undefined);
  assert.equal(visual.visualOrientation(cards[1]), 'landscape');
  assert.equal(cards[2].orientation, 'landscape');
  assert.equal(visual.visualOrientation(cards[2]), 'landscape');
  assert.equal(cards[2].title, '常山赵子龙·单骑救主');
  assert.equal(cards[2].oneLiner, '长坂坡横版动作闯关 · Hard Techno 音效');
  // every visual card must be landscape (T1377: no portrait cards remain)
  for (const card of cards) assert.equal(visual.visualOrientation(card), 'landscape');
  assert.equal(cards[3].orientation, 'landscape');
  assert.equal(visual.visualOrientation(cards[3]), 'landscape');
  assert.equal(cards[3].title, 'Copper Bay · 铜湾坦克战');
  assert.equal(cards[3].oneLiner, '5v5 团队死斗 · 3D 坦克大战');
  assert.equal(
    visual.visualCard('com.nini.game.copper-bay').id,
    'nge:com.nini.game.copper-bay',
  );
  const tank = visual.visualCard('com.nini.game.copper-bay');
  for (const platform of ['pico', 'desktop', 'web', 'ios', 'android']) {
    assert.ok(tank.platforms.includes(platform), `copper-bay must list ${platform}`);
  }
  assert.equal(
    visual.visualCard('com.nini.game.zhaoyun-rescue').id,
    'nge:com.nini.game.zhaoyun-rescue',
  );
  // T1349: 《常山赵子龙·单骑救主》 runs in the mobile WebView player, so the
  // card lists iOS / Android alongside PICO / desktop / web.
  const zhaoyun = visual.visualCard('com.nini.game.zhaoyun-rescue');
  for (const platform of ['pico', 'desktop', 'web', 'ios', 'android']) {
    assert.ok(zhaoyun.platforms.includes(platform), `zhaoyun must list ${platform}`);
  }
  assert.equal(visual.isVisualCardId('nge:com.nini.demo.blocks'), true);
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

test('visualGameUrl builds the hosted player URL for web-runnable cards only', () => {
  assert.equal(visual.NGE_WEB_BASE, 'https://nini.flygpt.cc/games/nge/web/index.html');

  const zhaoyun = visual.visualCard('com.nini.game.zhaoyun-rescue');
  assert.equal(
    visual.visualGameUrl(zhaoyun),
    'https://nini.flygpt.cc/games/nge/web/index.html?pack=com.nini.game.zhaoyun-rescue&mode=play',
  );
  const blocks = visual.visualCard('com.nini.demo.blocks');
  assert.equal(
    visual.visualGameUrl(blocks),
    'https://nini.flygpt.cc/games/nge/web/index.html?pack=com.nini.demo.blocks&mode=play',
  );

  // PICO / desktop only: no mobile player URL, the caller must say so visibly.
  const vrScreen = visual.visualCard('com.nini.demo.vr-screen');
  assert.equal(visual.visualGameUrl(vrScreen), null);

  // Custom base (staging / tests): still one encoded query string.
  assert.equal(
    visual.visualGameUrl(zhaoyun, { baseUrl: 'https://nini.example.com/games/nge/web/index.html' }),
    'https://nini.example.com/games/nge/web/index.html?pack=com.nini.game.zhaoyun-rescue&mode=play',
  );
  assert.equal(
    visual.visualGameUrl(zhaoyun, {
      baseUrl: 'https://nini.example.com/games/nge/web/index.html?debug=1',
      mode: 'spectate',
    }),
    'https://nini.example.com/games/nge/web/index.html?debug=1&pack=com.nini.game.zhaoyun-rescue&mode=spectate',
  );

  // The pack id is URL-encoded and validated: anything that could inject a
  // second query parameter is rejected instead of concatenated.
  const encoded = visual.visualGameUrl({ ...blocks, packId: 'com.nini.demo.blocks&x=1' });
  assert.equal(encoded, null);
  const clean = visual.visualGameUrl(
    { ...blocks, platforms: ['web'] },
    { baseUrl: 'https://h.example/player' },
  );
  assert.equal(clean, 'https://h.example/player?pack=com.nini.demo.blocks&mode=play');
  assert.match(clean, /pack=com\.nini\.demo\.blocks/);
});

test('visualShareUrl (T1353) points at the static OG share pages, runtime fallback otherwise', () => {
  assert.equal(visual.NGE_SHARE_BASE, 'https://nini.flygpt.cc/game');
  assert.deepEqual(
    { ...visual.VISUAL_SHARE_PAGES },
    {
      'com.nini.demo.blocks': 'blocks.html',
      'com.nini.game.zhaoyun-rescue': 'zhaoyun.html',
      'com.nini.game.copper-bay': 'tank.html',
    },
  );

  const zhaoyun = visual.visualCard('com.nini.game.zhaoyun-rescue');
  const blocks = visual.visualCard('com.nini.demo.blocks');
  const vrScreen = visual.visualCard('com.nini.demo.vr-screen');

  // Known web-runnable games → their static share page (title / description /
  // image come from the page's Open Graph tags).
  assert.equal(visual.visualShareUrl(zhaoyun), 'https://nini.flygpt.cc/game/zhaoyun.html');
  assert.equal(visual.visualShareUrl(blocks), 'https://nini.flygpt.cc/game/blocks.html');
  // The runtime URL used inside the app WebView is unchanged.
  assert.equal(
    visual.visualGameUrl(zhaoyun),
    'https://nini.flygpt.cc/games/nge/web/index.html?pack=com.nini.game.zhaoyun-rescue&mode=play',
  );

  // PICO / desktop only: no H5 share page at all.
  assert.equal(visual.visualShareUrl(vrScreen), null);

  // Custom base has its trailing slash(es) trimmed.
  assert.equal(
    visual.visualShareUrl(zhaoyun, { baseUrl: 'https://games.example.com/game/' }),
    'https://games.example.com/game/zhaoyun.html',
  );
  assert.equal(
    visual.visualShareUrl(blocks, { baseUrl: 'https://games.example.com/share///' }),
    'https://games.example.com/share/blocks.html',
  );
  assert.equal(
    visual.visualShareUrl(blocks, { baseUrl: '  https://games.example.com/game  ' }),
    'https://games.example.com/game/blocks.html',
  );

  // Unknown cards fall back to the runtime URL (with custom fallback base and
  // mode), or null when the card cannot run on the web runtime.
  const unknown = { ...blocks, packId: 'com.example.unknown' };
  assert.equal(
    visual.visualShareUrl(unknown),
    'https://nini.flygpt.cc/games/nge/web/index.html?pack=com.example.unknown&mode=play',
  );
  assert.equal(
    visual.visualShareUrl(unknown, {
      fallbackBaseUrl: 'https://cdn.example.com/player?debug=1',
      mode: 'spectate',
    }),
    'https://cdn.example.com/player?debug=1&pack=com.example.unknown&mode=spectate',
  );
  assert.equal(visual.visualShareUrl({ ...vrScreen, packId: 'com.example.pico' }), null);

  // Unsafe pack ids never produce a URL.
  for (const packId of ['../evil', 'com.nini.demo.blocks&x=1', 'Bad Id', '']) {
    assert.equal(visual.visualShareUrl({ ...zhaoyun, packId }), null, packId);
  }
});
