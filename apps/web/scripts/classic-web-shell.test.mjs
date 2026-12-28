#!/usr/bin/env node
/**
 * C100-010 — classic web shell host logic (`src/lib/classic/host.ts`).
 *
 *   node apps/web/scripts/classic-web-shell.test.mjs
 *
 * Pins, without a browser:
 *   1. `classicBase` / `buildClassicUrl` (relative stays relative, an existing
 *      query/hash is kept), `buildLaunchMessage` (seed unsigned, resume),
 *      `buildHostCommand`;
 *   2. the store: localStorage backend when usable, memory fallback otherwise;
 *   3. `classic.hostbridge/1` trust + schema checks (origin allow-list, unknown
 *      protocol/type/fields, wrong gameId) and the host effects: save →
 *      StoragePort, finish → `commitFinish` (idempotent), exit;
 *   4. end-to-end: launch → play → finish → progress document updated once;
 *   5. projections: x/100 ring, card states (new / saved / cleared / played),
 *      resume target, today's 3-game challenge, 6 family rows, search;
 *   6. zero network: the host module has no `fetch(`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const repoRoot = path.resolve(webRoot, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* -------------------------------------------- host + classic-games (tsc project) */

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-classic-shell-'));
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
    include: [path.join(repoRoot, 'apps/web/src/lib/classic/host.ts')],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

// `tsc` keeps a bare specifier verbatim in the emit and a temp project has no
// `node_modules/@nini/*`: point the one workspace import at the emit of the
// same compilation (`packages/nini-classic-games/src/index.js`).
const hostEmit = path.join(outDir, 'apps/web/src/lib/classic/host.js');
const hostSource = readFileSync(hostEmit, 'utf8');
assert.ok(hostSource.includes('"@nini/classic-games"'), 'host emit must import the kernel package');
writeFileSync(
  hostEmit,
  // C100-011: host.ts now both imports the package's helpers and re-exports
  // them (`require` + `__exportStar(require(...))`), so replace every hit.
  hostSource.replaceAll(
    '"@nini/classic-games"',
    JSON.stringify(path.join(outDir, 'packages/nini-classic-games/src/index.js')),
  ),
);

const require = createRequire(import.meta.url);
const host = require(path.join(outDir, 'apps/web/src/lib/classic/host.js'));
const games = require(path.join(outDir, 'packages/nini-classic-games/src/index.js'));

const ORIGINS = ['https://nini.flygpt.cc'];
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
  idempotencyKey: games.finishKey({ gameId: GAME, seed: 42, moveCount: 9, outcome: 'win' }),
  finishedAt: 1700000001000,
  stats: { cleared: true, achievements: ['ttt-first-win'], dailyDate: TODAY },
};

const hello = (gameId = GAME) => ({
  protocol: games.HOSTBRIDGE_PROTOCOL,
  type: 'hello',
  gameId,
  version: 1,
});
const save = (envelope = SAVE) => ({ protocol: games.HOSTBRIDGE_PROTOCOL, type: 'save', envelope });
const finish = (result = FINISH) => ({
  protocol: games.HOSTBRIDGE_PROTOCOL,
  type: 'finish',
  result,
});
const exit = () => ({ protocol: games.HOSTBRIDGE_PROTOCOL, type: 'exit' });

/* ------------------------------------------------------------------- 1. URL */

test('classicBase + buildClassicUrl keep relative/absolute and existing query/hash', () => {
  assert.equal(host.classicBase(undefined), '/games/classic/index.html');
  assert.equal(host.classicBase('   '), '/games/classic/index.html');
  assert.equal(
    host.classicBase(' https://cdn.example/games/classic/index.html '),
    'https://cdn.example/games/classic/index.html',
  );

  const params = { gameId: GAME, seed: 7, mode: 'vs-ai', difficulty: 2 };
  assert.equal(
    host.buildClassicUrl('/games/classic/index.html', params),
    '/games/classic/index.html?game=tic-tac-toe&seed=7&mode=vs-ai&difficulty=2',
  );
  assert.equal(
    host.buildClassicUrl('http://127.0.0.1:5173/games/classic/index.html?v=2#h', params),
    'http://127.0.0.1:5173/games/classic/index.html?v=2&game=tic-tac-toe&seed=7&mode=vs-ai&difficulty=2#h',
  );
  assert.equal(
    host.buildClassicUrl('/games/classic/index.html', { ...params, seed: -1 }),
    '/games/classic/index.html?game=tic-tac-toe&seed=4294967295&mode=vs-ai&difficulty=2',
  );
});

test('buildLaunchMessage carries protocol + resume; buildHostCommand matches the SPA schema', () => {
  const params = { gameId: GAME, seed: 42, mode: 'vs-ai', difficulty: 3 };
  assert.deepEqual(host.buildLaunchMessage(params), {
    protocol: 'classic.hostbridge/1',
    type: 'launch',
    gameId: GAME,
    seed: 42,
    mode: 'vs-ai',
    difficulty: 3,
  });
  assert.equal(host.buildLaunchMessage(params).resume, undefined);

  const resumed = host.buildLaunchMessage(params, SAVE);
  assert.deepEqual(resumed.resume, SAVE);
  assert.ok(games.isHostMessage(resumed), 'launch with resume passes host-side validation');

  for (const name of games.HOST_COMMAND_NAMES) {
    const command = host.buildHostCommand(name);
    assert.deepEqual(command, { protocol: 'classic.hostbridge/1', type: 'command', command: name });
    assert.ok(games.isHostMessage(command));
  }
});

/* ----------------------------------------------------------------- 2. store */

function fakeBackend(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
    key: (index) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
}

test('createClassicStore: localStorage backend when usable, memory fallback when null', () => {
  const backend = fakeBackend();
  const store = host.createClassicStore(backend);
  store.commit('nini.classic.x', { v: 1 });
  assert.equal(backend.getItem('nini.classic.x'), '{"v":1}');
  assert.deepEqual(store.load('nini.classic.x'), { v: 1 });
  store.remove('nini.classic.x');
  assert.equal(backend.getItem('nini.classic.x'), null);

  const memory = host.createClassicStore(null);
  memory.commit('k', { ok: true });
  assert.deepEqual(memory.load('k'), { ok: true });
  assert.deepEqual(memory.keys(), ['k']);
});

/* -------------------------------------------------- 3. host event dispatch */

test('handleClassicGameMessage rejects a wrong origin / schema / gameId', () => {
  const store = host.createClassicStore(null);
  const ctx = { store, today: TODAY, gameId: GAME };

  assert.deepEqual(host.handleClassicGameMessage(hello(), 'https://evil.example', ORIGINS, ctx), {
    kind: 'rejected',
    reason: 'origin',
  });
  assert.deepEqual(host.handleClassicGameMessage(hello(), 'null', ORIGINS, ctx), {
    kind: 'rejected',
    reason: 'origin',
  });
  // wrong protocol / unknown type / malformed envelope
  assert.deepEqual(
    host.handleClassicGameMessage(
      { ...hello(), protocol: 'classic.hostbridge/2' },
      ORIGINS[0],
      ORIGINS,
      ctx,
    ),
    { kind: 'rejected', reason: 'schema' },
  );
  assert.deepEqual(
    host.handleClassicGameMessage(
      { protocol: 'classic.hostbridge/1', type: 'eval' },
      ORIGINS[0],
      ORIGINS,
      ctx,
    ),
    {
      kind: 'rejected',
      reason: 'schema',
    },
  );
  assert.deepEqual(
    host.handleClassicGameMessage(
      { ...save(), envelope: { ...SAVE, state: undefined } },
      ORIGINS[0],
      ORIGINS,
      ctx,
    ),
    {
      kind: 'rejected',
      reason: 'schema',
    },
  );
  // another game's message must not touch this game's save / progress
  assert.deepEqual(
    host.handleClassicGameMessage(save({ ...SAVE, gameId: 'gomoku' }), ORIGINS[0], ORIGINS, ctx),
    {
      kind: 'rejected',
      reason: 'game',
    },
  );
  assert.equal(store.load(games.KEYS.save('gomoku')), null);
  assert.deepEqual(
    host.handleClassicGameMessage(
      finish({ ...FINISH, gameId: 'gomoku' }),
      ORIGINS[0],
      ORIGINS,
      ctx,
    ),
    {
      kind: 'rejected',
      reason: 'game',
    },
  );
  assert.equal(store.load(games.KEYS.progress), null);
});

test('end-to-end: launch → save → finish → progress updated once (idempotent)', () => {
  const store = host.createClassicStore(null);
  const ctx = { store, today: TODAY, gameId: GAME };

  assert.deepEqual(host.handleClassicGameMessage(hello(), ORIGINS[0], ORIGINS, ctx), {
    kind: 'hello',
    gameId: GAME,
    version: 1,
  });

  const saved = host.handleClassicGameMessage(save(), ORIGINS[0], ORIGINS, ctx);
  assert.equal(saved.kind, 'save');
  assert.deepEqual(
    host.saveFor(
      store,
      games.CATALOG.find((e) => e.id === GAME),
    ),
    SAVE,
  );

  const first = host.handleClassicGameMessage(finish(), ORIGINS[0], ORIGINS, ctx);
  assert.equal(first.kind, 'finish');
  assert.equal(first.applied, true);
  assert.equal(first.progress.revision, 1);
  assert.deepEqual(first.progress.games[GAME], {
    plays: 1,
    best: 100,
    cleared: true,
    lastPlayedAt: FINISH.finishedAt,
  });
  assert.deepEqual(first.progress.achievements, ['ttt-first-win']);
  assert.deepEqual(first.progress.daily.completed, [GAME]);
  // the per-game save is spent after a finish
  assert.equal(store.load(games.KEYS.save(GAME)), null);

  const repeat = host.handleClassicGameMessage(finish(), ORIGINS[0], ORIGINS, ctx);
  assert.equal(repeat.kind, 'finish');
  assert.equal(repeat.applied, false);
  assert.deepEqual(repeat.progress, first.progress, 'a retried finish never double-counts');

  assert.deepEqual(host.handleClassicGameMessage(exit(), ORIGINS[0], ORIGINS, ctx), {
    kind: 'exit',
  });
});

/* ---------------------------------------------------------- 4. projections */

test('gameCardStatus: new < played < cleared, and a live save wins as "saved"', () => {
  const store = host.createClassicStore(null);
  const empty = host.readProgress(store, TODAY);
  assert.deepEqual(host.gameCardStatus(empty, GAME, null), {
    state: 'new',
    best: 0,
    plays: 0,
    hasSave: false,
  });

  const ctx = { store, today: TODAY, gameId: GAME };
  host.handleClassicGameMessage(save(), ORIGINS[0], ORIGINS, ctx);
  assert.equal(host.gameCardStatus(empty, GAME, SAVE).state, 'saved');

  host.handleClassicGameMessage(finish(), ORIGINS[0], ORIGINS, ctx);
  const after = host.readProgress(store, TODAY);
  assert.deepEqual(host.gameCardStatus(after, GAME, null), {
    state: 'cleared',
    best: 100,
    plays: 1,
    hasSave: false,
  });

  // played but not cleared (a draw)
  const drawn = games.applyFinish(
    empty,
    { ...FINISH, idempotencyKey: 'draw-1', outcome: { result: 'draw' }, stats: {} },
    TODAY,
  ).progress;
  assert.equal(host.gameCardStatus(drawn, GAME, null).state, 'played');
});

test('progressRing: honest N/100 with played/cleared counted over the live catalog', () => {
  const store = host.createClassicStore(null);
  const empty = host.readProgress(store, TODAY);
  assert.deepEqual(host.progressRing(empty), {
    cleared: 0,
    played: 0,
    live: games.CATALOG.length,
    total: 100,
  });

  const ctx = { store, today: TODAY, gameId: GAME };
  host.handleClassicGameMessage(finish(), ORIGINS[0], ORIGINS, ctx);
  const ring = host.progressRing(host.readProgress(store, TODAY));
  assert.equal(ring.played, 1);
  assert.equal(ring.cleared, 1);
  assert.equal(ring.total, 100);
});

test('resumeTarget picks the newest current save; a version bump drops a stale one', () => {
  const store = host.createClassicStore(null);
  assert.equal(host.resumeTarget(store), null);

  store.commit(games.KEYS.save(GAME), SAVE);
  const target = host.resumeTarget(store);
  assert.ok(target);
  assert.equal(target.entry.id, GAME);
  assert.deepEqual(target.save, SAVE);

  // a save for a version that is no longer the game's version is not resumable
  store.commit(games.KEYS.save(GAME), { ...SAVE, version: 0 });
  assert.equal(host.resumeTarget(store), null);
});

test('dailyChallenge: same date → same 3 games, completion only counts for today', () => {
  const store = host.createClassicStore(null);
  const empty = host.readProgress(store, TODAY);
  const a = host.dailyChallenge(TODAY, empty);
  const b = host.dailyChallenge(TODAY, empty);
  assert.deepEqual(
    a.entries.map((e) => e.id),
    b.entries.map((e) => e.id),
  );
  assert.equal(a.done, 0);
  assert.equal(a.entries.length, Math.min(games.DAILY_COUNT, games.CATALOG.length));

  const ctx = { store, today: TODAY, gameId: GAME };
  host.handleClassicGameMessage(finish(), ORIGINS[0], ORIGINS, ctx);
  const done = host.dailyChallenge(TODAY, host.readProgress(store, TODAY));
  assert.ok(done.completed.includes(GAME));
  // tomorrow starts empty
  const next = host.dailyChallenge('2026-12-24', host.readProgress(store, TODAY));
  assert.deepEqual(next.completed, []);
  assert.equal(next.done, 0);
});

test('familySections + filterCatalog', () => {
  const sections = host.familySections();
  assert.ok(sections.length >= 1);
  assert.equal(sections[0].family, 'board');
  assert.equal(sections[0].title, '棋类');
  assert.ok(sections[0].entries.some((e) => e.id === GAME));
  const order = sections.map((s) => s.family);
  assert.deepEqual(
    order,
    [...order].sort((x, y) => games.FAMILY_ORDER.indexOf(x) - games.FAMILY_ORDER.indexOf(y)),
  );

  assert.equal(
    host.filterCatalog(games.CATALOG, 'tac').some((e) => e.id === GAME),
    true,
  );
  assert.equal(
    host.filterCatalog(games.CATALOG, '井字棋').some((e) => e.id === GAME),
    true,
  );
  assert.equal(host.filterCatalog(games.CATALOG, 'zzz-nothing').length, 0);
  assert.equal(host.filterCatalog(games.CATALOG, '   ').length, games.CATALOG.length);
});

/* ------------------------------------------------------- 5. no network */

test('host module is offline: no fetch, no XHR, no WebSocket', () => {
  const source = readFileSync(path.join(webRoot, 'src/lib/classic/host.ts'), 'utf8');
  for (const needle of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'navigator.sendBeacon']) {
    assert.equal(source.includes(needle), false, `host.ts must not use ${needle}`);
  }
});

// keep the temp project dir shape obvious for debugging (and prove include worked)
mkdirSync(outDir, { recursive: true });
