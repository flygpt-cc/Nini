#!/usr/bin/env node
/**
 * C100-010 — React 渲染测试（无浏览器）：游戏中心首页 / 详情 / 对局壳。
 *
 *   node apps/web/scripts/classic-gamecenter.test.mjs
 *
 * Pins:
 *   1. 首页空态：进度环 0/100、今日 0/N（N = 今日挑战取到的数目，目录不足 3 款
 *      时就是目录长度）、无「继续上一局」、每张卡 `data-state="new"`、
 *      我玩过的 / 成就空态、只有 board 这一族有行；
 *   2. 首页有档态：存档 → `data-state="saved"` + 「继续井字棋」按钮；完成后 →
 *      1/100、`cleared`、成就列出、我玩过的带次数、今日挑战 +1、不再有「继续」；
 *   3. 搜索：无匹配 → `classic-grid-empty`（说「没有匹配的游戏」）；
 *   4. 详情：未玩显示「开始游戏」、有存档显示「继续游戏」；
 *   5. 对局壳 `ClassicPlayer`：iframe src 带 game/seed/mode/difficulty、
 *      sandbox / title、返回按钮。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const repoRoot = path.resolve(webRoot, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ------------------------------------- components + host + i18n (tsc project) */

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-classic-gc-'));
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
      // The kernel package imports its own files as `./x.ts`; rewrite at emit.
      rewriteRelativeImportExtensions: true,
      outDir,
      rootDir: repoRoot,
      baseUrl: repoRoot,
      paths: {
        '@nini/classic-games': ['packages/nini-classic-games/src/index.ts'],
      },
    },
    include: [
      path.join(repoRoot, 'apps/web/src/lib/i18n.ts'),
      path.join(repoRoot, 'apps/web/src/lib/classic/host.ts'),
      path.join(repoRoot, 'apps/web/src/components/ClassicPlayer.tsx'),
      path.join(repoRoot, 'apps/web/src/components/GameCenterHome.tsx'),
      path.join(repoRoot, 'apps/web/src/components/GameCenterDetail.tsx'),
    ],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

// A temp project has no `node_modules`: link react (jsx-runtime) and point the
// one workspace specifier at the emit of the same compilation.
const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}
const hostFile = path.join(outDir, 'apps/web/src/lib/classic/host.js');
const pkgEmit = path.join(outDir, 'packages/nini-classic-games/src/index.js');
writeFileSync(
  hostFile,
  // C100-011: host.ts imports *and* re-exports the package emit.
  readFileSync(hostFile, 'utf8').replaceAll('"@nini/classic-games"', JSON.stringify(pkgEmit)),
);

const require = createRequire(import.meta.url);
const load = (rel) => require(path.join(outDir, rel));
const host = load('apps/web/src/lib/classic/host.js');
const games = load('packages/nini-classic-games/src/index.js');
const i18n = load('apps/web/src/lib/i18n.js');
const { ClassicPlayer } = load('apps/web/src/components/ClassicPlayer.js');
const { GameCenterHome } = load('apps/web/src/components/GameCenterHome.js');
const { GameCenterDetail } = load('apps/web/src/components/GameCenterDetail.js');
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
i18n.setLang('zh');

const CATALOG = games.CATALOG;
const ORIGIN = 'https://nini.flygpt.cc';
const TODAY = '2026-12-23';
const GAME = 'tic-tac-toe';
const ENTRY = CATALOG.find((entry) => entry.id === GAME);
assert.ok(ENTRY, 'tic-tac-toe must be in the catalog');
const noop = () => undefined;

const SAVE = {
  gameId: GAME,
  version: ENTRY.version,
  seed: 42,
  mode: 'vs-ai',
  difficulty: 2,
  moveCount: 3,
  savedAt: 1700000000000,
  state: { cells: [1, 2, 0, 0, 0, 0, 0, 0, 0] },
};
const FINISH = {
  gameId: GAME,
  outcome: { result: 'win', score: 100 },
  moveCount: 9,
  seed: 42,
  mode: 'vs-ai',
  difficulty: 2,
  idempotencyKey: games.finishKey({ gameId: GAME, seed: 42, moveCount: 9, outcome: 'win' }),
  finishedAt: 1700000001000,
  stats: { cleared: true, achievements: ['ttt-first-win'], dailyDate: TODAY },
};

function send(store, message) {
  return host.handleClassicGameMessage(message, ORIGIN, [ORIGIN], {
    store,
    today: TODAY,
    gameId: GAME,
  });
}

function saveMessage() {
  return { protocol: games.HOSTBRIDGE_PROTOCOL, type: 'save', envelope: SAVE };
}

function finishMessage() {
  return { protocol: games.HOSTBRIDGE_PROTOCOL, type: 'finish', result: FINISH };
}

function view(store) {
  const progress = host.readProgress(store, TODAY);
  const saves = Object.fromEntries(CATALOG.map((entry) => [entry.id, host.saveFor(store, entry)]));
  const statuses = Object.fromEntries(
    CATALOG.map((entry) => [entry.id, host.gameCardStatus(progress, entry.id, saves[entry.id])]),
  );
  return { progress, saves, statuses };
}

function homeProps(store, overrides = {}) {
  const v = view(store);
  return {
    progress: v.progress,
    ring: host.progressRing(v.progress, CATALOG),
    resume: host.resumeTarget(store, CATALOG),
    daily: host.dailyChallenge(TODAY, v.progress, CATALOG),
    sections: host.familySections(CATALOG),
    catalog: CATALOG,
    filtered: CATALOG,
    statuses: v.statuses,
    query: '',
    onQuery: noop,
    onPick: noop,
    onResume: noop,
    visualCards: [],
    onPickVisual: noop,
    ...overrides,
  };
}

const renderHome = (props) => renderToStaticMarkup(createElement(GameCenterHome, props));

// The home-state pins below describe a one-game shelf: with the catalog at 15
// games the ring / daily / family counts are only exact against [ENTRY].
const ONE = [ENTRY];
function oneProps(store, overrides = {}) {
  const progress = host.readProgress(store, TODAY);
  const saves = Object.fromEntries(ONE.map((entry) => [entry.id, host.saveFor(store, entry)]));
  const statuses = Object.fromEntries(
    ONE.map((entry) => [entry.id, host.gameCardStatus(progress, entry.id, saves[entry.id])]),
  );
  return {
    progress,
    ring: host.progressRing(progress, ONE),
    resume: host.resumeTarget(store, ONE),
    daily: host.dailyChallenge(TODAY, progress, ONE),
    sections: host.familySections(ONE),
    catalog: ONE,
    filtered: ONE,
    statuses,
    query: '',
    onQuery: noop,
    onPick: noop,
    onResume: noop,
    visualCards: [],
    onPickVisual: noop,
    ...overrides,
  };
}

/* ------------------------------------------------------------ 1. empty home */

test('home empty state: 0/100 ring, 0/N daily, no resume, every card new', () => {
  const store = host.createClassicStore(null);
  const html = renderHome(oneProps(store));

  assert.ok(html.includes('data-testid="gamecenter-home"'));
  assert.ok(html.includes('已通关 0/100'), 'ring reads 0/100');
  assert.ok(html.includes('玩过 0/1'), 'ring counts played over the live catalog');
  const daily = host.dailyChallenge(TODAY, host.readProgress(store, TODAY), ONE);
  assert.ok(daily.entries.length > 0, 'the catalog always yields at least one daily game');
  assert.ok(
    html.includes(`今日 0/${daily.entries.length}`),
    `daily challenge is 0 of ${daily.entries.length}`,
  );
  assert.ok(html.includes('data-testid="classic-resume-empty"'), 'no resume button yet');
  assert.ok(html.includes('data-testid="classic-played-empty"'));
  assert.ok(html.includes('data-testid="classic-achievements-empty"'));
  assert.ok(html.includes('data-testid="classic-family-board"'), 'board family row exists');
  assert.ok(!html.includes('data-testid="classic-family-cards"'), 'empty families are dropped');
  assert.ok(html.includes('data-testid="classic-card-tic-tac-toe"'));
  assert.ok(html.includes('data-state="new"'), 'the only card is unplayed');
  assert.ok(!html.includes('data-state="saved"'));
  assert.ok(!html.includes('data-state="cleared"'));
  assert.ok(!html.includes('classic-visual"'), 'no visual section when there are no cards');
});

test('home with a save: saved badge, resume button, saved state on the card', () => {
  const store = host.createClassicStore(null);
  const effect = send(store, saveMessage());
  assert.equal(effect.kind, 'save');

  const html = renderHome(homeProps(store));
  assert.ok(html.includes('data-testid="classic-resume-button"'), 'continue button appears');
  assert.ok(html.includes('继续 井字棋'), 'continue names the game');
  assert.ok(html.includes('data-state="saved"'), 'card shows the saved state');
  assert.ok(html.includes('有存档'));
  assert.ok(html.includes('已通关 0/100'), 'a save alone does not clear the game');
});

test('home after a finish: 1/100, cleared badge, play row, achievement, daily done', () => {
  const store = host.createClassicStore(null);
  const effect = send(store, finishMessage());
  assert.equal(effect.kind, 'finish');
  assert.equal(effect.applied, true);

  const html = renderHome(oneProps(store));
  assert.ok(html.includes('已通关 1/100'), 'ring reads 1/100 after a win');
  assert.ok(html.includes('玩过 1/1'), 'the ring counts the played game');
  assert.ok(html.includes('今日 1/'), 'the finish counts towards today');
  assert.ok(html.includes('data-state="cleared"'), 'the card is cleared');
  assert.ok(html.includes('已通关</span>'), 'cleared badge copy');
  assert.ok(!html.includes('data-testid="classic-played-empty"'));
  assert.ok(html.includes('井字棋 · 玩过 1 次'), 'played row names the game and count');
  assert.ok(!html.includes('data-testid="classic-achievements-empty"'));
  assert.ok(html.includes('ttt-first-win'), 'achievement id is listed');
  assert.ok(!html.includes('data-testid="classic-resume-button"'), 'a finish leaves no save');
});

/* ---------------------------------------------------- 3. search / detail / player */

test('search: a query with no match shows the no-match empty state', () => {
  const store = host.createClassicStore(null);
  const html = renderHome(
    homeProps(store, { query: 'zzz', filtered: host.filterCatalog(CATALOG, 'zzz') }),
  );
  assert.ok(html.includes('data-testid="classic-grid-empty"'));
  assert.ok(html.includes('没有匹配的游戏'));
});

test('detail: 开始游戏 without a record, 继续游戏 with a save', () => {
  const store = host.createClassicStore(null);
  const empty = host.gameCardStatus(view(store).progress, GAME, null);
  const draft = renderToStaticMarkup(
    createElement(GameCenterDetail, { entry: ENTRY, status: empty, onBack: noop, onStart: noop }),
  );
  assert.ok(draft.includes('data-testid="gamecenter-detail"'));
  assert.ok(draft.includes('data-testid="classic-start"'));
  assert.ok(draft.includes('data-resume="false"'));
  assert.ok(draft.includes('开始游戏'));
  assert.ok(draft.includes('还没玩过'));

  send(store, saveMessage());
  const v = view(store);
  const saved = host.gameCardStatus(v.progress, GAME, v.saves[GAME]);
  const resumed = renderToStaticMarkup(
    createElement(GameCenterDetail, { entry: ENTRY, status: saved, onBack: noop, onStart: noop }),
  );
  assert.ok(resumed.includes('data-resume="true"'));
  assert.ok(resumed.includes('继续游戏'));
});

test('ClassicPlayer: iframe src carries the play params, sandbox and back button', () => {
  const store = host.createClassicStore(null);
  const html = renderToStaticMarkup(
    createElement(ClassicPlayer, {
      entry: ENTRY,
      resume: SAVE,
      today: TODAY,
      store,
      onExit: noop,
    }),
  );
  assert.ok(
    html.includes(
      'src="/games/classic/index.html?game=tic-tac-toe&amp;seed=42&amp;mode=vs-ai&amp;difficulty=2"',
    ),
    'iframe src is the SPA url with game/seed/mode/difficulty',
  );
  assert.ok(html.includes('sandbox="allow-scripts allow-same-origin"'));
  assert.ok(html.includes('title="井字棋 对局"'));
  assert.ok(html.includes('data-testid="classic-player-back"'));
  assert.ok(html.includes('返回游戏中心'));
  assert.ok(html.includes('data-testid="classic-player-restart"'));
  assert.ok(
    !html.includes('data-testid="classic-player-result"'),
    'no result banner before a finish',
  );
});

test('wiring: entertainment home → GameCenterPane (web), back button on the centre home', () => {
  const read = (relative) => readFileSync(path.join(repoRoot, relative), 'utf8');
  const home = read('apps/web/src/components/EntertainmentHome.tsx');
  assert.match(home, /onOpenClassic/);
  assert.match(home, /data-testid="entertainment-classic"/, 'the home has a 经典 100 entry card');
  assert.match(home, /t\('classic\.home\.title'\)/);

  const pane = read('apps/web/src/components/EntertainmentPane.tsx');
  assert.match(pane, /import \{ GameCenterPane \} from '\.\/GameCenterPane';/);
  assert.match(pane, /\| \{ name: 'classic' \};/);
  assert.match(pane, /<GameCenterPane\b/);
  assert.match(pane, /setFlow\(\{ name: 'classic' \}\)/);

  const center = read('apps/web/src/components/GameCenterPane.tsx');
  assert.match(center, /onClose\?: \(\) => void;/);
  assert.match(
    center,
    /onBack=\{onClose\}/,
    'the centre home shows a back button when onClose is given',
  );

  const centerHome = read('apps/web/src/components/GameCenterHome.tsx');
  assert.match(centerHome, /data-testid="gamecenter-back"/);

  // The centre home renders the back button only when `onBack` is passed.
  const store = host.createClassicStore(null);
  assert.ok(
    renderHome(homeProps(store, { onBack: noop })).includes('data-testid="gamecenter-back"'),
    'back button is rendered when the centre was opened from the home card',
  );
  assert.ok(
    !renderHome(homeProps(store)).includes('data-testid="gamecenter-back"'),
    'no back button when the centre is the whole tab',
  );
});
