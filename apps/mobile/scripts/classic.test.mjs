#!/usr/bin/env node
/**
 * C100-011 — 经典 100 mobile 壳的纯逻辑（`apps/mobile/src/entertainment/classic.ts`）。
 *
 *   node apps/mobile/scripts/classic.test.mjs
 *
 * Nothing here needs a device, a WebView or AsyncStorage: `classic.ts` is pure
 * TypeScript compiled with the workspace `tsc` (same recipe as the creation
 * suite) and the AsyncStorage backend is a fake in-memory one. The contract:
 *
 *   1. `classicGameUrl` points at the SAME deployed SPA the web shell embeds,
 *      with `?game=&seed=&mode=&difficulty=` and the seed as an unsigned int;
 *   2. `originOfUrl` / `classicAllowedOrigins` derive the one origin the
 *      classic WebView may talk from;
 *   3. `hydrateClassicStore` hydrates the `nini.classic.*` namespace from
 *      AsyncStorage into a synchronous `StoragePort`, and every write is pushed
 *      back to AsyncStorage (`flush()` drains);
 *   4. `handleClassicNativeMessage` parses the JSON string fail-closed, checks
 *      the page origin + schema + gameId through the shared
 *      `handleClassicGameMessage`, and commit a save / idempotent finish;
 *   5. the read models (`progressRing` / `gameCardStatus` / `resumeTarget` /
 *      `dailyChallenge` / `familySections` / `filterCatalog`) are the web
 *      shell's — same catalog, same numbers.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-classic-'));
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
      // The kernel package imports its own files as `./x.ts`; rewrite at emit.
      rewriteRelativeImportExtensions: true,
      outDir,
      rootDir: repoRoot,
      baseUrl: repoRoot,
      paths: { '@nini/classic-games': ['packages/nini-classic-games/src/index.ts'] },
    },
    files: [
      path.join(repoRoot, 'packages/nini-classic-games/src/index.ts'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/classic.ts'),
    ],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

// One resolution shim: `@nini/classic-games` is consumed from source (the
// lockfile is frozen, same as `@nini/game-runtime` / `@nini/creative`).
const shimRoot = path.join(outDir, 'node_modules/@nini/classic-games');
execFileSync('mkdir', ['-p', shimRoot]);
writeFileSync(
  path.join(shimRoot, 'package.json'),
  JSON.stringify({ name: '@nini/classic-games', main: 'index.js' }),
);
writeFileSync(
  path.join(shimRoot, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(outDir, 'packages/nini-classic-games/src/index.js'))});\n`,
);

const classic = await import(
  pathToFileURL(path.join(outDir, 'apps/mobile/src/entertainment/classic.js')).href
);
const games = await import(
  pathToFileURL(path.join(outDir, 'packages/nini-classic-games/src/index.js')).href
);
const cjsGames = (await import('node:module')).createRequire(import.meta.url)(
  path.join(outDir, 'packages/nini-classic-games/src/index.js'),
);

const BASE = classic.CLASSIC_WEB_BASE;
const ORIGINS = classic.classicAllowedOrigins();
const TODAY = '2026-12-23';
const GAME = 'tic-tac-toe';

const SAVE = {
  gameId: GAME,
  version: 1,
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
  idempotencyKey: cjsGames.finishKey({ gameId: GAME, seed: 42, moveCount: 9, outcome: 'win' }),
  finishedAt: 1700000001000,
  stats: { cleared: true, achievements: ['ttt-first-win'], dailyDate: TODAY },
};

const hello = (gameId = GAME) => ({ protocol: games.HOSTBRIDGE_PROTOCOL, type: 'hello', gameId, version: 1 });
const save = (envelope = SAVE) => ({ protocol: games.HOSTBRIDGE_PROTOCOL, type: 'save', envelope });
const finish = (result = FINISH) => ({ protocol: games.HOSTBRIDGE_PROTOCOL, type: 'finish', result });
const exit = () => ({ protocol: games.HOSTBRIDGE_PROTOCOL, type: 'exit' });

/** In-memory AsyncStorage double: string values under string keys. */
function fakeAsyncStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: async (key) => (data.has(key) ? data.get(key) : null),
    setItem: async (key, value) => {
      data.set(key, value);
    },
    removeItem: async (key) => {
      data.delete(key);
    },
    getAllKeys: async () => [...data.keys()],
  };
}

const CTX = (store) => ({ store, today: TODAY, gameId: GAME });

/* ------------------------------------------------------------------ 1. URL */

test('classicGameUrl builds the deployed SPA URL with game/seed/mode/difficulty', () => {
  assert.equal(BASE, 'https://nini.flygpt.cc/games/classic/index.html');
  const url = classic.classicGameUrl({ gameId: GAME, seed: 42, mode: 'vs-ai', difficulty: 2 });
  assert.equal(url, `${BASE}?game=${GAME}&seed=42&mode=vs-ai&difficulty=2`);
  // The seed is normalised to an unsigned 32-bit int (Date.now() >>> 0 in the screen).
  const big = classic.classicGameUrl({ gameId: GAME, seed: -1, mode: 'solo', difficulty: 1 });
  assert.ok(big.includes('seed=4294967295'), 'negative seed becomes uint32');
  // An override base keeps an existing query and hash; a relative base stays relative.
  assert.equal(
    classic.classicGameUrl({ gameId: GAME, seed: 1, mode: 'solo', difficulty: 1 }, '/games/classic/index.html?x=1#h'),
    '/games/classic/index.html?x=1&game=tic-tac-toe&seed=1&mode=solo&difficulty=1#h',
  );
});

test('originOfUrl + classicAllowedOrigins: one https origin, no port tricks', () => {
  assert.equal(classic.originOfUrl(BASE), 'https://nini.flygpt.cc');
  assert.equal(classic.originOfUrl('HTTPS://Nini.FlyGPT.cc:8443/x?y#z'), 'https://nini.flygpt.cc:8443');
  assert.equal(classic.originOfUrl('not a url'), '');
  assert.deepEqual(ORIGINS, ['https://nini.flygpt.cc']);
  assert.deepEqual(classic.classicAllowedOrigins('/games/classic/index.html'), []);
});

/* ------------------------------------------------------ 2. AsyncStorage store */

test('hydrateClassicStore hydrates nini.classic.* from AsyncStorage and writes through', async () => {
  const backend = fakeAsyncStorage({
    'nini.classic.progress': JSON.stringify({
      revision: 3,
      games: { [GAME]: { plays: 2, best: 80, cleared: false, lastPlayedAt: 1 } },
      achievements: [],
      daily: { date: TODAY, completed: [] },
      finishedKeys: [],
    }),
    'some.other.key': 'not classic',
  });
  const store = await classic.hydrateClassicStore(backend);
  // Reads are synchronous right after hydration.
  const progress = classic.readProgress(store, TODAY);
  assert.equal(progress.revision, 3);
  assert.equal(progress.games[GAME].plays, 2);

  // Writes land in the sync port immediately and in AsyncStorage after flush().
  store.commit('nini.classic.save.tic-tac-toe', SAVE);
  assert.equal(store.pending(), 1);
  await store.flush();
  assert.equal(store.pending(), 0);
  assert.deepEqual(JSON.parse(backend.data.get('nini.classic.save.tic-tac-toe')), SAVE);
  // Only the classic namespace is read; unrelated keys are untouched.
  assert.ok(backend.data.has('some.other.key'));
  assert.equal(backend.data.has('nini.classic.progress'), true);
});

test('a fresh install hydrates empty progress and never throws on a corrupt entry', async () => {
  const empty = await classic.hydrateClassicStore(fakeAsyncStorage());
  const ring = classic.progressRing(classic.readProgress(empty, TODAY), classic.CATALOG);
  assert.deepEqual(ring, { cleared: 0, played: 0, live: classic.CATALOG.length, total: 100 });

  const corrupt = await classic.hydrateClassicStore(
    fakeAsyncStorage({ 'nini.classic.progress': '{not json' }),
  );
  assert.equal(classic.readProgress(corrupt, TODAY).revision, 0);
});

/* -------------------------------------------------------- 3. hostbridge */

test('handleClassicNativeMessage: hello / save / finish / exit, validated and applied', async () => {
  const backend = fakeAsyncStorage();
  const store = await classic.hydrateClassicStore(backend);
  const ctx = CTX(store);

  const helloEvent = classic.handleClassicNativeMessage(JSON.stringify(hello()), BASE, ORIGINS, ctx);
  assert.deepEqual(helloEvent, { kind: 'hello', gameId: GAME, version: 1 });

  const saveEvent = classic.handleClassicNativeMessage(JSON.stringify(save()), BASE, ORIGINS, ctx);
  assert.equal(saveEvent.kind, 'save');
  assert.equal(classic.saveFor(store, classic.CATALOG.find((e) => e.id === GAME)).seed, 42);
  assert.equal(classic.gameCardStatus(classic.readProgress(store, TODAY), GAME, SAVE).state, 'saved');

  const first = classic.handleClassicNativeMessage(JSON.stringify(finish()), BASE, ORIGINS, ctx);
  assert.equal(first.kind, 'finish');
  assert.equal(first.applied, true);
  assert.equal(first.progress.games[GAME].plays, 1);
  assert.equal(first.progress.games[GAME].cleared, true);
  assert.equal(first.progress.games[GAME].best, 100);
  assert.ok(first.progress.achievements.includes('ttt-first-win'));

  // Same idempotencyKey twice → counted once.
  const again = classic.handleClassicNativeMessage(JSON.stringify(finish()), BASE, ORIGINS, ctx);
  assert.equal(again.kind, 'finish');
  assert.equal(again.applied, false);
  assert.equal(again.progress.games[GAME].plays, 1);

  assert.deepEqual(
    classic.handleClassicNativeMessage(JSON.stringify(exit()), BASE, ORIGINS, ctx),
    { kind: 'exit' },
  );
  await store.flush();
  const ring = classic.progressRing(classic.readProgress(store, TODAY), classic.CATALOG);
  assert.equal(ring.cleared, 1);
  assert.equal(ring.played, 1);
});

test('handleClassicNativeMessage rejects a wrong page origin / bad JSON / wrong gameId', async () => {
  const store = await classic.hydrateClassicStore(fakeAsyncStorage());
  const ctx = CTX(store);

  assert.deepEqual(
    classic.handleClassicNativeMessage(JSON.stringify(save()), 'https://evil.example/x', ORIGINS, ctx),
    { kind: 'rejected', reason: 'origin' },
  );
  assert.deepEqual(
    classic.handleClassicNativeMessage('not json', BASE, ORIGINS, ctx),
    { kind: 'rejected', reason: 'schema' },
  );
  assert.deepEqual(
    classic.handleClassicNativeMessage(JSON.stringify({ protocol: 'x', type: 'save' }), BASE, ORIGINS, ctx),
    { kind: 'rejected', reason: 'schema' },
  );
  assert.deepEqual(
    classic.handleClassicNativeMessage(
      JSON.stringify({ ...save(), envelope: { ...SAVE, gameId: 'gomoku' } }),
      BASE,
      ORIGINS,
      ctx,
    ),
    { kind: 'rejected', reason: 'game' },
  );
  assert.deepEqual(
    classic.handleClassicNativeMessage(JSON.stringify(hello('gomoku')), BASE, ORIGINS, ctx),
    { kind: 'rejected', reason: 'game' },
  );
  // `hello` with the '' origin the RN WebView uses on the reverse channel is
  // only trusted through the page URL check above — an empty URL is refused.
  assert.deepEqual(
    classic.handleClassicNativeMessage(JSON.stringify(hello()), '', ORIGINS, ctx),
    { kind: 'rejected', reason: 'origin' },
  );
  // Nothing above wrote anything.
  assert.equal(classic.readProgress(store, TODAY).revision, 0);
  assert.equal(classic.saveFor(store, classic.CATALOG.find((e) => e.id === GAME)), null);
});

/* ------------------------------------------------------- 4. shared read models */

test('read models come from the shared package: ring, resume, daily, families, search', async () => {
  const store = await classic.hydrateClassicStore(fakeAsyncStorage());
  const ctx = CTX(store);
  classic.handleClassicNativeMessage(JSON.stringify(save()), BASE, ORIGINS, ctx);

  const progress = classic.readProgress(store, TODAY);
  const resume = classic.resumeTarget(store, classic.CATALOG);
  assert.ok(resume, 'a stored save is resumable');
  assert.equal(resume.entry.id, GAME);
  assert.equal(resume.save.seed, 42);

  const daily = classic.dailyChallenge(TODAY, progress, classic.CATALOG);
  assert.ok(daily.entries.length > 0);
  assert.equal(daily.done, 0);

  const sections = classic.familySections(classic.CATALOG);
  const board = sections.find((section) => section.family === 'board');
  assert.ok(board, 'the board family has live games');
  assert.ok(board.entries.some((entry) => entry.id === GAME), 'board holds tic-tac-toe');
  assert.equal(sections.length, new Set(classic.CATALOG.map((entry) => entry.family)).size);

  assert.equal(classic.filterCatalog(classic.CATALOG, 'zzz').length, 0);
  assert.equal(classic.filterCatalog(classic.CATALOG, '井字').length, 1);

  // Same catalog object the web shell renders.
  assert.equal(classic.CATALOG, games.CATALOG);
  assert.equal(classic.CATALOG.length, 23, 'M1 (15) + M2 (6 board + 2 arcade) = 23 live games');
});

test('buildLaunchMessage carries the resume envelope; localDateKey formats YYYY-MM-DD', () => {
  const launch = classic.buildLaunchMessage(
    { gameId: GAME, seed: 42, mode: 'vs-ai', difficulty: 2 },
    SAVE,
  );
  assert.equal(launch.protocol, games.HOSTBRIDGE_PROTOCOL);
  assert.equal(launch.type, 'launch');
  assert.deepEqual(launch.resume, SAVE);
  assert.equal(classic.buildLaunchMessage({ gameId: GAME, seed: 7, mode: 'solo', difficulty: 1 }).resume, undefined);
  assert.equal(classic.localDateKey(new Date(2026, 11, 3)), '2026-12-03');
  const command = classic.buildHostCommand('restart');
  assert.deepEqual(command, { protocol: games.HOSTBRIDGE_PROTOCOL, type: 'command', command: 'restart' });
});

/* ---------------------------------------------------------- 5. screen wiring */

test('ClassicGameScreen / GameCenterScreen exist and use the WebView + classic glue', () => {
  const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
  const game = read('src/screens/ClassicGameScreen.tsx');
  assert.match(game, /import \{ WebView \} from 'react-native-webview';/);
  assert.match(game, /from '\.\.\/entertainment\/classic'/);
  assert.match(game, /classicGameUrl\(/);
  assert.match(game, /handleClassicNativeMessage\(/);
  assert.match(game, /hydrateClassicStore\(/);
  assert.match(game, /<WebView/);
  assert.match(game, /onMessage=/);
  assert.match(game, /source=\{\{ uri:/);
  assert.match(game, /testID="classic-game-webview"/);

  const center = read('src/screens/GameCenterScreen.tsx');
  assert.match(center, /from '\.\.\/entertainment\/classic'/);
  assert.match(center, /CATALOG/);
  assert.match(center, /progressRing\(/);
  assert.match(center, /dailyChallenge\(/);
  assert.match(center, /familySections\(/);
  assert.match(center, /resumeTarget\(/);
  assert.match(center, /gameCardStatus\(/);
  assert.match(center, /ClassicGameScreen/);
  assert.match(center, /testID="gamecenter-screen"/);
});

test('EntertainmentScreen wires the 经典 100 entry → GameCenterScreen (no DetailBack)', () => {
  const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
  const home = read('src/screens/EntertainmentScreen.tsx');
  assert.match(home, /import \{ GameCenterScreen \} from '\.\/GameCenterScreen';/);
  assert.match(home, /testID="entertainment-classic"/, 'the home has a 经典 100 entry card');
  assert.match(home, /setFlow\(\{ name: 'classic' \}\)/);
  assert.match(home, /const leaveClassic = useCallback\(\(\) => setFlow\(\{ name: 'home' \}\), \[\]\);/);

  const start = home.indexOf("if (flow.name === 'classic')");
  assert.ok(start >= 0, 'must have a classic branch');
  const branch = home.slice(start, home.indexOf("if (flow.name === ", start + 10) > 0
    ? home.indexOf("if (flow.name === ", start + 10)
    : undefined);
  assert.match(branch, /return <GameCenterScreen onClose=\{leaveClassic\} \/>;/);
  assert.doesNotMatch(branch, /<DetailBack|<SwipeBack/, 'classic branch must not wrap DetailBack');

  // The game centre owns its back button (top of the header), and the game
  // screen swallows Android back while a game is running.
  const center = read('src/screens/GameCenterScreen.tsx');
  assert.match(center, /testID="gamecenter-close"/);
  assert.match(read('src/screens/ClassicGameScreen.tsx'), /testID="classic-game-screen"/);
});
