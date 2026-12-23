#!/usr/bin/env node
/**
 * T1338 — web entertainment catalogue `kind: 'visual'` + host bridge launch.
 *
 *   node apps/web/scripts/nge-visual.test.mjs
 *
 * The web pane shares the mobile `visual.ts` module (no duplicated catalog) and
 * posts `host.launch` to the parent window when one exists; standalone browser
 * (or node test) gets an explicit placeholder instead of a fake launch.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const repoRoot = path.resolve(webRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-nge-visual-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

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
    // Inline array literal on purpose: `scripts/workspace-paths.test.mjs`
    // follows this list to prove every compiled workspace import is mapped.
    include: [
      path.join(repoRoot, 'apps/web/src/lib/entertainment/visualHost.ts'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/catalog.ts'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/visual.ts'),
    ],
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

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(outDir, relative));
const shared = load('apps/mobile/src/entertainment/catalog.js');
const visual = load('apps/mobile/src/entertainment/visual.js');
const visualHost = load('apps/web/src/lib/entertainment/visualHost.js');

test('catalog exposes text + visual kinds without changing the 8 text packs', () => {
  const cards = shared.packCards();
  assert.equal(cards.length, 8);
  assert.ok(cards.every((card) => card.kind === 'text'));
  const visualCards = visual.visualCards();
  assert.equal(visualCards.length, 4);
  assert.ok(visualCards.every((card) => card.kind === 'visual'));
  // T1373/T1377: every visual card — Copper Bay, 常山赵子龙 and the demos — is
  // landscape (the portrait zhaoyun card is gone); cards mirror visual.ts.
  for (const card of visualCards) {
    assert.equal(visual.visualOrientation(card), 'landscape', `${card.packId} must be landscape`);
  }
  const tank = visualCards.find((card) => card.packId === 'com.nini.game.copper-bay');
  assert.ok(tank, 'com.nini.game.copper-bay visual card must exist');
  const zhaoyun = visualCards.find((card) => card.packId === 'com.nini.game.zhaoyun-rescue');
  assert.ok(zhaoyun, 'com.nini.game.zhaoyun-rescue visual card must exist');
  assert.equal(visual.visualOrientation(zhaoyun), 'landscape');
  assert.equal(zhaoyun.oneLiner, '长坂坡横版动作闯关 · Hard Techno 音效');
  const visualSource = readFileSync(
    path.join(repoRoot, 'apps/mobile/src/entertainment/visual.ts'),
    'utf8',
  );
  const cardHash = /packId: 'com\.nini\.game\.copper-bay',[\s\S]*?packHash: '([0-9a-f]{64})'/.exec(
    visualSource,
  );
  assert.ok(cardHash, 'visual.ts copper-bay card packHash not found');
  assert.equal(tank.packHash, cardHash[1]);
});

test('webVisualHost is absent in node and present with window.parent.postMessage', () => {
  assert.equal(visualHost.webVisualHost(), undefined);
  const card = visual.visualCards()[1];
  const placeholder = visualHost.launchVisualCardInWeb(card);
  assert.equal(placeholder.kind, 'placeholder');
  assert.equal(placeholder.reason, 'no-host');
  assert.equal(placeholder.message.packId, card.packId);

  const posted = [];
  globalThis.window = {
    parent: {
      postMessage(message, targetOrigin) {
        posted.push({ message, targetOrigin });
      },
    },
  };
  try {
    const host = visualHost.webVisualHost();
    assert.ok(host && typeof host.postMessage === 'function');
    const result = visualHost.launchVisualCardInWeb(card);
    assert.equal(result.kind, 'bridge');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].targetOrigin, '*');
    assert.deepEqual(posted[0].message, {
      t: 'host.launch',
      packId: card.packId,
      mode: 'play',
    });
  } finally {
    delete globalThis.window;
  }
  assert.equal(visualHost.webVisualHost(), undefined);
});
