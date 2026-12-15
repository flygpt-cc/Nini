#!/usr/bin/env node
/**
 * T771 — 娱乐 v1: 8 built-in packs, the run session, the local archive.
 *
 *   node apps/mobile/scripts/entertainment.test.mjs
 *
 * Nothing here needs a device, a daemon or a model. The three layers under test
 * are plain TypeScript:
 *
 *   packages/nini-game-runtime/src/packs/   the 8 packs (data only)
 *   apps/mobile/src/entertainment/*.ts      catalogue / cost / save / port / session
 *
 * The contract this file pins down:
 *
 *   1. eight packs, all valid against `validate.ts`, only the 15 atoms and 11
 *      predicates, unique ids, 3 B / 3 D / 2 E, and each one actually playable
 *      to an outcome through `startRun` + `step`;
 *   2. the home catalogue shows all eight with class / one-liner / call count;
 *   3. cost confirmation is a hard gate: **zero** port calls and zero requests
 *      before it, and no fabricated money anywhere (the daemon has no prices);
 *   4. one user action consumes turns through `step()` only — the UI never
 *      re-implements a rule;
 *   5. the archive stores `state` + pack id + version, resumes, and says
 *      「存档版本过旧」 instead of crashing on a version bump;
 *   6. a dead model / old daemon / demo transport degrade to the pack's own
 *      fixed lines, and usage is only ever the real numbers (else "未获取到用量").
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-entertainment-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/**
 * Compile the pure modules + the two workspace sources they import.
 *
 * `@nini/game-runtime` is consumed from source (the lockfile is frozen, same as
 * `@nini/sdk-ts`), so the temp tsconfig carries the two path mappings from
 * `apps/mobile/tsconfig.json` and mirrors the repo layout under `outDir`. The
 * emitted JS keeps the bare specifiers, so two tiny shims below complete the
 * resolution for node.
 */
const entries = [
  'apps/mobile/src/i18n.ts',
  'apps/mobile/src/entertainment/catalog.ts',
  'apps/mobile/src/entertainment/cost.ts',
  'apps/mobile/src/entertainment/save.ts',
  'apps/mobile/src/entertainment/agent.ts',
  'apps/mobile/src/entertainment/session.ts',
  'apps/mobile/src/entertainment/archive.ts',
  'apps/mobile/src/entertainment/replay.ts',
  'apps/mobile/src/entertainment/share.ts',
  'apps/mobile/src/entertainment/daily.ts',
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
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], {
  stdio: 'inherit',
});

// node resolution shims for the two source-mapped specifiers.
const shimRoot = path.join(outDir, 'node_modules/@nini/game-runtime');
execFileSync('mkdir', ['-p', path.join(shimRoot, 'packs')]);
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

const engine = await importOut('packages/nini-game-runtime/src/index.js');
const packsModule = await importOut('packages/nini-game-runtime/src/packs/index.js');
const catalog = await importOut('apps/mobile/src/entertainment/catalog.js');
const cost = await importOut('apps/mobile/src/entertainment/cost.js');
const saveModule = await importOut('apps/mobile/src/entertainment/save.js');
const agent = await importOut('apps/mobile/src/entertainment/agent.js');
const sessionModule = await importOut('apps/mobile/src/entertainment/session.js');
const archiveModule = await importOut('apps/mobile/src/entertainment/archive.js');
const replayModule = await importOut('apps/mobile/src/entertainment/replay.js');
const shareModule = await importOut('apps/mobile/src/entertainment/share.js');
const dailyModule = await importOut('apps/mobile/src/entertainment/daily.js');
const i18n = await importOut('apps/mobile/src/i18n.js');

const { validatePack, startRun, step, snapshotState, restoreState } = engine;
const PACKS = packsModule.BUILT_IN_PACKS;

const OP_NAMES = new Set([
  'set',
  'add',
  'sub',
  'toggle',
  'push',
  'pop',
  'tally',
  'roll',
  'goto',
  'narrate',
  'reveal',
  'offer',
  'end',
  'kill',
  'branch',
]);
const PREDICATE_OPS = new Set([
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'in',
  'contains',
  'empty',
  'starts_with',
  'ends_with',
]);

/* ------------------------------------------------------------------ packs */

test('eight built-in packs, all valid, unique, 3 B / 3 D / 2 E', () => {
  assert.equal(PACKS.length, 8);
  const ids = PACKS.map((pack) => pack.id);
  assert.equal(new Set(ids).size, 8, 'pack ids must be unique');
  assert.deepEqual(
    [...ids].sort(),
    [
      'escape-room',
      'idiom-chain',
      'interactive-drama',
      'lie-detector',
      'riddle-set',
      'soup-sea-turtle',
      'twenty-questions',
      'word-guess',
    ],
    'the design-named games are all here',
  );
  const classes = PACKS.reduce((acc, pack) => {
    acc[pack.class] = (acc[pack.class] ?? 0) + 1;
    return acc;
  }, {});
  assert.deepEqual(classes, { B: 3, D: 3, E: 2 });

  for (const pack of PACKS) {
    const result = validatePack(pack);
    assert.equal(
      result.ok,
      true,
      `${pack.id} failed validation: ${(result.issues ?? []).map((i) => `${i.path}: ${i.message}`).join(' | ')}`,
    );
    assert.ok(pack.title && pack.tagline && pack.objective, `${pack.id} needs card copy`);
    assert.ok(pack.estimate?.turns >= 1, `${pack.id} needs a call estimate`);
    assert.ok(pack.outcomes && Object.keys(pack.outcomes).length > 0, `${pack.id} needs outcomes`);
    assert.ok(pack.replay?.mode === 'recorded', `${pack.id} must be replayable`);
  }
  // Every pack is looked up by id from one place (the web client does the same).
  for (const pack of PACKS) assert.equal(packsModule.builtInPack(pack.id)?.title, pack.title);
  assert.equal(packsModule.builtInPack('nope'), undefined);
});

test('pack data uses only the 15 atoms and the 11 predicates', () => {
  const seenOps = new Set();
  const seenPredicates = new Set();

  const walkPredicate = (predicate) => {
    if (!predicate || typeof predicate !== 'object') return;
    seenPredicates.add(predicate.op);
    assert.ok(PREDICATE_OPS.has(predicate.op), `unknown predicate ${predicate.op}`);
  };
  const walkOps = (ops) => {
    if (!ops) return;
    for (const op of ops) {
      assert.ok(OP_NAMES.has(op.op), `unknown op ${op.op}`);
      seenOps.add(op.op);
      if (op.op === 'branch') {
        walkPredicate(op.if);
        walkOps(op.then);
        walkOps(op.else);
      }
    }
  };

  for (const pack of PACKS) {
    for (const scene of Object.values(pack.scenes)) {
      walkOps(scene.on_enter);
      walkOps(scene.timeout?.ops);
      if (scene.turn) {
        walkOps(scene.turn.then);
        for (const choice of [...(scene.choices ?? []), ...(scene.turn.choices ?? [])]) {
          walkPredicate(choice.when);
          walkOps(choice.ops);
        }
        const handler = scene.turn.handler;
        if (handler?.kind === 'ask') {
          walkOps(handler.ask.then);
          walkOps(handler.ask.on_error);
        }
        for (const phase of scene.turn.phases ?? []) {
          walkOps(phase.after);
          walkOps(phase.ask.then);
        }
      }
    }
    for (const ending of pack.endings ?? []) walkPredicate(ending.when);
  }

  // No pack smuggles in `ask` inside ops, no I/O op, and the data never hides
  // an unknown primitive. A small non-empty set is also evidence that the
  // coverage table (§4.1) is real rather than aspirational.
  assert.ok(seenOps.size >= 8, `packs use at least 8 distinct ops, got ${[...seenOps].join(',')}`);
  const text = JSON.stringify(PACKS);
  for (const banned of ['http://', 'https://', '<script', '__proto__', 'eval(']) {
    assert.ok(!text.includes(banned), `pack data must not contain ${banned}`);
  }
});

test('every pack starts and takes one step through the engine', () => {
  for (const pack of PACKS) {
    const start = startRun(pack, { seed: 7 });
    assert.equal(start.pending !== null || start.finished, true, `${pack.id} has no first turn`);
    const input = inputFor(start.pending);
    const result = step(pack, start.state, input);
    assert.equal(result.ok, true, `${pack.id} rejected its first step: ${result.error?.message}`);
    assert.equal(result.state.turn, 1, `${pack.id} did not consume a turn`);
    assert.ok(result.view.packId === pack.id);
  }
});

test('every pack plays to an outcome (scripted, no model)', () => {
  const scripts = {
    'soup-sea-turtle': () => ({
      kind: 'text',
      text: '他是吃了同伴的肉吗？',
      answer: { ok: true, data: { verdict: 'solved', reply: '是。' } },
    }),
    'twenty-questions': (_pending, sceneId) =>
      sceneId === 'guess'
        ? {
            kind: 'text',
            text: '一把旧伞',
            answer: { ok: true, data: { correct: true, reply: '就是它。' } },
          }
        : null,
    'word-guess': (pending) =>
      pending.kind === 'text' ? { kind: 'text', text: '月亮', answer: { ok: false } } : null,
    'lie-detector': (pending) =>
      pending.kind === 'auto'
        ? { kind: 'auto', answer: { ok: true, data: { s1: '甲', s2: '乙', s3: '丙', liar: 2 } } }
        : null,
  };
  const preferChoice = {
    'twenty-questions': ['guess'],
    'escape-room': ['rug', 'door', 'seven', 'descend'],
    'idiom-chain': ['right'],
    'lie-detector': ['b'],
    'riddle-set': ['water', 'bottom', 'right'],
  };

  for (const pack of PACKS) {
    let result = startRun(pack, { seed: 11 });
    let steps = 0;
    while (!result.finished && steps < 40) {
      const pending = result.pending;
      assert.ok(pending, `${pack.id} stalled without a pending turn at step ${steps}`);
      let input = scripts[pack.id]?.(pending, result.view.scene) ?? null;
      if (!input) {
        const wanted = preferChoice[pack.id] ?? [];
        // A text turn can still offer scene choices (hint / give up), so the
        // option list always comes from the projected view.
        const choices = Array.isArray(result.view.choices) ? result.view.choices : [];
        const id = wanted.find((candidate) => choices.some((choice) => choice.id === candidate));
        if (pending.kind === 'choice' && choices.length > 0) {
          input = { kind: 'choice', id: id ?? choices[0].id };
        } else if (id) {
          input = { kind: 'choice', id };
        }
      }
      if (!input) input = inputFor(pending);
      const next = step(pack, result.state, input);
      assert.equal(next.ok, true, `${pack.id} rejected a step: ${next.error?.message}`);
      result = next;
      steps += 1;
    }
    assert.equal(result.finished, true, `${pack.id} never reached an outcome in 40 steps`);
    assert.ok(result.outcome, `${pack.id} finished without an outcome`);
    assert.ok(pack.outcomes[result.outcome], `${pack.id} outcome "${result.outcome}" is undeclared`);
    if (pack.id === 'escape-room') {
      assert.ok(['escape', 'fall'].includes(result.outcome), 'the stairway decides by dice');
    }
  }
});

/* -------------------------------------------------------------- catalogue */

test('the home catalogue carries all eight cards with class, one-liner and calls', () => {
  const cards = catalog.packCards();
  assert.equal(cards.length, 8);
  for (const card of cards) {
    assert.ok(card.id && card.title, 'every card needs an id and a title');
    assert.ok(['B', 'D', 'E'].includes(card.klass));
    assert.ok(card.oneLiner.length > 0, `${card.id} needs a one-liner`);
    assert.ok(Number.isInteger(card.calls) && card.calls >= 0, `${card.id} needs a call count`);
    assert.ok(Number.isInteger(card.minutes) && card.minutes > 0);
    assert.equal(typeof card.offline, 'boolean');
  }
  const riddle = cards.find((card) => card.id === 'riddle-set');
  const soup = cards.find((card) => card.id === 'soup-sea-turtle');
  assert.equal(riddle.calls, 0, 'a pack that needs no model estimates 0 calls');
  assert.equal(riddle.offline, true);
  assert.ok(soup.calls > 0);
  // The class label is chrome (bilingual), the pack copy is content (locale: zh).
  for (const klass of ['B', 'D', 'E']) {
    assert.ok(catalog.classLabelKey(klass).startsWith('entertainment.class.'));
  }
});

test('a card never claims a model the pack does not need (copy ⇔ requires_model)', () => {
  // T880: the anti-drift test. `requires_model` is the one flag the runtime and
  // the cost model trust, so a card’s call count and the home footnote must
  // agree with it **in both directions**. A pack that says it needs no model
  // must estimate zero calls; one that needs a model must estimate > 0 — and
  // the footnote that lists "fully local" packs must name exactly the offline
  // ones. T810 made idiom-chain offline; this test would have caught the
  // footnote that still said only 谜题集 / 雨夜列车 were fully local.
  const offlineTitles = [];
  const modelTitles = [];
  for (const pack of PACKS) {
    const card = catalog.packCard(pack);
    const claimsModel = card.calls > 0;
    assert.equal(
      claimsModel,
      pack.requires_model === true,
      `${pack.id}: card ${claimsModel ? 'claims' : 'denies'} a model but requires_model=${String(pack.requires_model)}`,
    );
    assert.equal(
      card.offline,
      pack.requires_model === false,
      `${pack.id}: the offline chip must track requires_model === false`,
    );
    (pack.requires_model === false ? offlineTitles : modelTitles).push(pack.title);
  }
  // Both directions of the footnote: every offline pack is named, no model pack is.
  // T899: the footnote is built from the cards' `offline` flag, not from a
  // second hand-written list of pack titles in the copy.
  const cards = catalog.packCards();
  const note = i18n.t('entertainment.home.offlineNote', {
    packs: catalog.offlinePackList(cards, 'zh'),
  });
  for (const title of offlineTitles) {
    assert.ok(note.includes(title), `offline footnote must name 「${title}」, got: ${note}`);
  }
  for (const title of modelTitles) {
    assert.ok(!note.includes(title), `offline footnote must not call 「${title}」 fully local`);
  }
  // A fake offline pack joins the footnote; a model pack never does.
  const fakeOffline = { ...cards[0], id: 'fake-offline', title: '假离线包', offline: true, calls: 0 };
  const withFake = i18n.t('entertainment.home.offlineNote', {
    packs: catalog.offlinePackList([...cards, fakeOffline], 'zh'),
  });
  assert.ok(withFake.includes('假离线包'), 'a fake offline pack joins the footnote');
  const fakeModel = { ...cards[0], id: 'fake-model', title: '假模型包', offline: false, calls: 1 };
  const withModel = i18n.t('entertainment.home.offlineNote', {
    packs: catalog.offlinePackList([...cards, fakeModel], 'zh'),
  });
  assert.ok(!withModel.includes('假模型包'), 'a model pack is never called fully local');

  // The template carries `{packs}` and no hardcoded pack title in either language.
  const template = i18n.MESSAGES['entertainment.home.offlineNote'];
  assert.ok(template.zh.includes('{packs}') && template.en.includes('{packs}'));
  for (const title of [...offlineTitles, ...modelTitles]) {
    assert.equal(template.zh.includes(title), false, `zh template hardcodes ${title}`);
    assert.equal(template.en.includes(title), false, `en template hardcodes ${title}`);
  }

  i18n.setLang('en');
  const enNote = i18n.t('entertainment.home.offlineNote', {
    packs: catalog.offlinePackList(cards, 'en'),
  });
  for (const title of offlineTitles) {
    assert.ok(enNote.includes(title), `English footnote must name 「${title}」, got: ${enNote}`);
  }
  for (const title of modelTitles) {
    assert.ok(!enNote.includes(title), `English footnote must not call 「${title}」 fully local`);
  }
  i18n.setLang('zh');
});

/* ------------------------------------------------------------------- cost */

test('cost estimate is calls × chars, and no money is invented', () => {
  const soup = packsModule.builtInPack('soup-sea-turtle');
  const plan = cost.planCost(soup);
  assert.equal(plan.calls, soup.estimate.turns);
  assert.equal(plan.charsPerCall, soup.estimate.chars_per_call);
  assert.equal(plan.inTokens, Math.round((plan.calls * plan.charsPerCall) / 2.2));
  assert.equal(plan.outTokens, plan.calls * 120);
  assert.equal(plan.needsModel, true);
  assert.equal(plan.callsCap, soup.model_policy.calls_cap);

  const riddle = cost.planCost(packsModule.builtInPack('riddle-set'));
  assert.equal(riddle.calls, 0);
  assert.equal(riddle.inTokens, 0);
  assert.equal(riddle.needsModel, false);

  // The daemon exposes no prices (§7.1), so the copy never claims one.
  const source = read('src/entertainment/cost.ts');
  assert.ok(!source.includes('¥'), 'no currency symbol may appear in the cost model');
  assert.ok(!/price\s*[:=]\s*\d/.test(source), 'no hard-coded unit price');
  assert.ok(cost.PRICE_NOTE_KEY.startsWith('entertainment.cost.'));
  assert.match(i18n.t(cost.PRICE_NOTE_KEY), /未配置单价/);
  assert.ok(cost.formatTokens(9500).includes('9.5'));
});

test('usage is only ever the real numbers, otherwise a missing label', () => {
  const real = { input: 1200, output: 80, cached: 600, reasoning: 0 };
  assert.deepEqual(cost.sumUsage([real]), real);
  assert.equal(cost.sumUsage([]), null);
  assert.equal(cost.usageTextKey(null), 'entertainment.usage.missing');
  assert.match(i18n.t('entertainment.usage.missing'), /未获取到用量/);
  assert.match(i18n.t('entertainment.usage.real', { input: 1200, output: 80 }), /1200/);
  // Zero is a real measurement, not "missing".
  assert.equal(cost.usageTextKey({ input: 0, output: 0, cached: 0, reasoning: 0 }), 'entertainment.usage.real');
});

/* ------------------------------------------------------------------- save */

test('the archive stores state + pack id + version, and resumes mid-run', () => {
  const pack = packsModule.builtInPack('idiom-chain');
  let result = startRun(pack, { seed: 3 });
  result = step(pack, result.state, { kind: 'choice', id: 'right' });
  result = step(pack, result.state, { kind: 'choice', id: 'right' });

  const saved = saveModule.buildSave(pack, result.state, {
    narration: ['接上了。', '接上了。'],
    calls: 2,
    usage: { input: 900, output: 60, cached: 300, reasoning: 0 },
    now: '2026-12-13T10:00:00.000Z',
  });
  assert.equal(saved.packId, pack.id);
  assert.equal(saved.packVersion, pack.version);
  assert.equal(saved.format, saveModule.SAVE_FORMAT);
  assert.equal(saved.state, snapshotState(result.state), 'the state is stored as the engine wrote it');

  const loaded = saveModule.loadSave(JSON.parse(JSON.stringify(saved)), pack);
  assert.equal(loaded.ok, true, loaded.reason);
  assert.equal(loaded.state.scene, result.state.scene);
  assert.equal(loaded.state.turn, 2);
  assert.deepEqual(loaded.save.usage, saved.usage);

  // Resuming continues from the same turn, through the engine.
  const resumed = step(pack, loaded.state, { kind: 'choice', id: 'right' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state.turn, 3);
});

test('a version bump says 「存档版本过旧」 instead of crashing', () => {
  const pack = packsModule.builtInPack('interactive-drama');
  const start = startRun(pack, { seed: 1 });
  const saved = saveModule.buildSave(pack, start.state, { narration: [], calls: 0, usage: null });
  const newer = { ...pack, version: pack.version + 1 };

  const stale = saveModule.loadSave(saved, newer);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale-version');
  assert.equal(stale.messageKey, 'entertainment.save.stale');
  assert.match(i18n.t(stale.messageKey), /存档版本过旧/);

  const foreign = saveModule.loadSave({ ...saved, packId: 'other-pack' }, pack);
  assert.equal(foreign.reason, 'different-pack');

  const corrupt = saveModule.loadSave('{not json', pack);
  assert.equal(corrupt.reason, 'corrupt');
  assert.equal(saveModule.loadSave(null, pack).reason, 'missing');
});

test('the archive keeps a small play history for「我玩过的」', () => {
  const memory = memoryStorage();
  const archive = archiveModule.createGameArchive(memory);
  return (async () => {
    await archive.writeSave({ packId: 'idiom-chain', title: '成语接龙', savedAt: 'x' });
    assert.deepEqual(await archive.readSave('idiom-chain'), {
      packId: 'idiom-chain',
      title: '成语接龙',
      savedAt: 'x',
    });
    await archive.recordPlay({ packId: 'idiom-chain', title: '成语接龙', outcome: 'clear' });
    await archive.recordPlay({ packId: 'riddle-set', title: '谜题集', outcome: 'perfect' });
    const index = await archive.readIndex();
    assert.equal(index.length, 2);
    assert.equal(index[0].packId, 'riddle-set', 'newest first');
    assert.equal(index[1].plays, 1);
    await archive.clearSave('idiom-chain');
    assert.equal(await archive.readSave('idiom-chain'), null);
  })();
});

/* ---------------------------------------------------------------- session */

function fakePort(handler) {
  const state = { asks: 0, usage: null, kind: 'test' };
  return {
    kind: 'nini',
    get asks() {
      return state.asks;
    },
    get calls() {
      return state.asks;
    },
    async ask(request) {
      state.asks += 1;
      return handler(request, state);
    },
    usage() {
      return state.usage;
    },
    async dispose() {},
    __state: state,
  };
}

test('nothing is asked and nothing is requested before the confirmation', async () => {
  const pack = packsModule.builtInPack('soup-sea-turtle');
  const port = fakePort(() => ({ ok: true, data: { verdict: 'no', reply: '不是。' } }));
  let requests = 0;
  const session = sessionModule.createGameSession({
    pack,
    port: {
      ...port,
      async ask(request) {
        requests += 1;
        return port.ask(request);
      },
    },
    now: () => 0,
  });

  assert.equal(session.snapshot.confirmed, false);
  assert.equal(session.snapshot.pending, null, 'the engine has not even started');
  assert.equal(port.asks, 0);
  assert.equal(requests, 0);

  // Submitting before confirming is a no-op, not a silent request.
  await session.submit('他认识汤里的人吗？');
  await session.choose('hint');
  assert.equal(port.asks, 0, 'unconfirmed input must not reach the port');

  await session.confirm();
  assert.equal(session.snapshot.confirmed, true);
  assert.equal(port.asks, 0, 'starting a run sends no prompt by itself');
  assert.equal(session.snapshot.pending.kind, 'text');

  await session.submit('他认识汤里的人吗？');
  assert.equal(port.asks, 1, 'exactly one ask per submission');
});

test('one action consumes turns through step() only', async () => {
  const pack = packsModule.builtInPack('idiom-chain');
  let steps = 0;
  const port = fakePort(() => ({ ok: false }));
  const session = sessionModule.createGameSession({
    pack,
    port,
    now: () => 0,
    step: (...args) => {
      steps += 1;
      return step(...args);
    },
  });
  await session.confirm();
  assert.equal(session.snapshot.pending.kind, 'text');
  await session.choose('right');
  assert.equal(steps, 1, 'a choice is one step');
  assert.equal(session.snapshot.view.turn, 1);
  await session.choose('right');
  assert.equal(steps, 2, 'a second choice is a second step');
  assert.equal(session.snapshot.view.turn, 2);
  // The controller never re-implements a rule: the only step() call site is its
  // own `apply`, and the session has no `if (pack.id === …)` branching.
  const source = read('src/entertainment/session.ts');
  assert.equal(
    (source.match(/stepFn\(pack, state, input\)/g) ?? []).length,
    1,
    'exactly one step() call site',
  );
  assert.doesNotMatch(source, /pack\.id\s*===/);
});

test('an auto turn is driven by the host, not by a fake click', async () => {
  const pack = packsModule.builtInPack('word-guess');
  const port = fakePort(() => ({ ok: true, data: { reply: '有点接近。' } }));
  const session = sessionModule.createGameSession({ pack, port, now: () => 0 });
  await session.confirm();
  assert.equal(session.snapshot.pending.kind, 'text');

  // Take the hint: a choice turn, then the auto turn resolves on its own.
  await session.choose('hint');
  assert.equal(port.asks, 0, 'the hint is pack data, no model call');
  assert.equal(session.snapshot.pending.kind, 'text', 'the auto turn drained itself');
  assert.ok(
    session.snapshot.lines.some((line) => line.text.includes('月')),
    'the fixed hint text reached the transcript',
  );
});

test('the end of a run writes the real usage it actually observed', async () => {
  const pack = packsModule.builtInPack('word-guess');
  const port = fakePort(() => ({ ok: true, data: { reply: '冷。' } }));
  port.__state.usage = { input: 1200, output: 90, cached: 600, reasoning: 0 };
  const session = sessionModule.createGameSession({ pack, port, now: () => 0 });
  await session.confirm();
  await session.submit('星星');

  const snapshot = session.snapshot;
  assert.equal(snapshot.calls, 1);
  assert.deepEqual(snapshot.usage, { input: 1200, output: 90, cached: 600, reasoning: 0 });

  port.__state.usage = null;
  const blind = sessionModule.createGameSession({ pack, port, now: () => 0 });
  await blind.confirm();
  await blind.submit('星星');
  assert.equal(blind.snapshot.usage, null, 'no observed usage is not zero usage');
  assert.match(i18n.t(cost.usageTextKey(blind.snapshot.usage)), /未获取到用量/);
});

test('the call cap stops asking and keeps the game playable on fixed lines', async () => {
  const pack = packsModule.builtInPack('word-guess');
  // word-guess' own policy allows 20 calls; this run forces a 1-call ceiling.
  const port = fakePort(() => ({ ok: true, data: { reply: '冷。' } }));
  const capped = sessionModule.createGameSession({ pack, port, now: () => 0, callsCap: 1 });
  await capped.confirm();
  await capped.submit('星星');
  await capped.submit('太阳');
  await capped.submit('太阳');
  assert.equal(port.asks, 1, 'the capped session made exactly one call');
  assert.equal(capped.snapshot.capReached, true);
  assert.equal(capped.snapshot.error, null, 'a cap is not an error state');
  assert.ok(capped.snapshot.lines.some((line) => line.text.includes('没有回应')), 'fixed line shown');
});

test('a finish is saved, and the save resumes where the run stopped', async () => {
  const pack = packsModule.builtInPack('riddle-set');
  const saved = [];
  const session = sessionModule.createGameSession({
    pack,
    port: fakePort(() => ({ ok: false })),
    now: () => 7,
    onSave: (record) => saved.push(record),
  });
  await session.confirm();
  await session.choose('water');
  await session.choose('bottom');
  assert.equal(saved.length >= 2, true, 'every consumed turn is checkpointed');
  const latest = saved[saved.length - 1];
  assert.equal(latest.packId, pack.id);
  assert.equal(latest.packVersion, pack.version);

  // Resume from that snapshot: same scene, same turn, next choice still legal.
  const resumed = sessionModule.createGameSession({
    pack,
    port: fakePort(() => ({ ok: false })),
    now: () => 8,
    resumeState: restoreState(pack, latest.state),
  });
  await resumed.confirm();
  assert.equal(resumed.snapshot.view.turn, 2);
  await resumed.choose('right');
  assert.equal(resumed.snapshot.view.turn, 3);
});

/* ------------------------------------------------------------------ agent */

test('the local port never touches the network and fails over to fixed lines', async () => {
  const port = agent.createLocalAgentPort();
  assert.equal(port.kind, 'local');
  const outcome = await port.ask({ prompt: 'x', schema: { type: 'object' } });
  assert.equal(outcome.ok, false);
  assert.equal(port.calls, 0);
  assert.equal(port.usage(), null);
});

test('the nini port reads JSON out of a chatty reply and survives an old daemon', async () => {
  assert.deepEqual(agent.extractJson('```json\n{"verdict":"yes"}\n```'), { verdict: 'yes' });
  assert.deepEqual(agent.extractJson('好的：{"a":1} 完毕'), { a: 1 });
  assert.equal(agent.extractJson('不是 JSON'), null);

  const seen = [];
  const request = async (method, pathname) => {
    seen.push(`${method} ${pathname}`);
    if (method === 'POST' && pathname === '/api/sessions') return { session: { id: 'ses_game' } };
    if (method === 'POST' && pathname.endsWith('/prompt')) return { message_id: 'msg_1' };
    if (method === 'GET' && pathname.includes('/snapshot')) {
      return {
        session: { id: 'ses_game', status: 'idle' },
        messages: [
          {
            id: 'msg_1',
            role: 'assistant',
            parts: [{ id: 'p1', type: 'text', text: '{"reply":"有点热"}' }],
          },
        ],
      };
    }
    if (method === 'GET' && pathname.includes('/console-log')) {
      const error = new Error('console_log_unsupported');
      error.status = 501;
      throw error;
    }
    throw new Error(`unexpected ${method} ${pathname}`);
  };

  const port = agent.createNiniAgentPort({ request, timeoutMs: 50, pollMs: 1 });
  const outcome = await port.ask({ prompt: '冷还是热', schema: { type: 'object' } });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.data, { reply: '有点热' });
  assert.equal(port.calls, 1);
  assert.equal(port.usage(), null, 'a 501 console-log is "unknown", never a made-up number');
  assert.ok(!seen.some((line) => line.includes('/api/agents')), 'the pack path never asks for /api/agents');
  await port.dispose();
});

test('a dead daemon turns every ask into a fixed line, not an exception', async () => {
  const request = async () => {
    throw new Error('offline');
  };
  const port = agent.createNiniAgentPort({ request, timeoutMs: 20, pollMs: 1 });
  const outcome = await port.ask({ prompt: 'x', schema: { type: 'object' } });
  assert.equal(outcome.ok, false);
  assert.equal(port.calls, 0, 'a failed call is not counted as a call');

  const pack = packsModule.builtInPack('soup-sea-turtle');
  const session = sessionModule.createGameSession({ pack, port, now: () => 0 });
  await session.confirm();
  await session.submit('他认识汤里的人吗？');
  assert.equal(session.snapshot.ended, false, 'a dead model never ends the run');
  assert.ok(session.snapshot.lines.some((line) => line.text.includes('主持人没有回答')));
  assert.equal(session.snapshot.degraded, true, 'the run says the AI is not there');
});


/* ═══════════════════════════════════════════════════════════════════════════
 * T783 — 每日一局（agent 现造）+ 回放 hash 链 + 分享 + 成本/降级
 * ═══════════════════════════════════════════════════════════════════════════ */

const DAILY_OK = {
  dsl: 'nini.game/1',
  id: 'daily-2026-12-18',
  version: 1,
  class: 'E',
  title: '每日一局测试',
  tagline: '三条线索，两条结局。',
  objective: '走到结局之一。',
  mood: '雨夜。',
  tags: ['每日一局'],
  minutes: 5,
  difficulty: 'easy',
  locale: 'zh',
  requires_model: false,
  estimate: { turns: 3, chars_per_call: 200 },
  model_policy: { calls_cap: 1, timeout_s: 30, max_retries: 0, concurrency: 1, on_error: 'fallback' },
  players: { min: 1, max: 1, seats: [] },
  vars: {},
  start: 's1',
  scenes: {
    s1: {
      narration: '第一步。',
      turn: { kind: 'choice', label: '选' },
      choices: [
        { id: 'a', label: '左边', ops: [{ op: 'goto', scene: 's2' }] },
        { id: 'b', label: '右边', ops: [{ op: 'goto', scene: 's2' }] },
      ],
    },
    s2: {
      narration: '第二步。',
      turn: { kind: 'choice', label: '选' },
      choices: [{ id: 'a', label: '往前', ops: [{ op: 'goto', scene: 's3' }] }],
    },
    s3: {
      narration: '第三步。',
      turn: { kind: 'choice', label: '选' },
      choices: [
        { id: 'win', label: '推开窗', ops: [{ op: 'goto', scene: 'end_win' }] },
        { id: 'lose', label: '关上门', ops: [{ op: 'goto', scene: 'end_lose' }] },
      ],
    },
    end_win: { narration: '天亮了。', on_enter: [{ op: 'end', outcome: 'win' }] },
    end_lose: { narration: '天没亮。', on_enter: [{ op: 'end', outcome: 'lose' }] },
  },
  endings: [],
  outcomes: {
    win: { title: '赢了', text: '你赢了。', tone: 'win' },
    lose: { title: '输了', text: '你输了。', tone: 'lose' },
  },
  save: { auto_every_turns: 1, max_points: 10 },
  replay: { mode: 'recorded' },
};

test('T783 daily: same day two requests return the same game and cache it', async () => {
  const storage = memoryStorage();
  const port = fakePort(() => ({ ok: true, data: DAILY_OK }));
  port.__state.usage = { input: 800, output: 300, cached: 100, reasoning: 0 };
  const date = '2026-12-18';
  const first = await dailyModule.ensureDailyGame({ date, now: () => 1, storage, port });
  assert.equal(first.available, true);
  assert.equal(first.cached, false);
  assert.equal(first.record.source, 'agent');
  assert.equal(first.record.pack.id, DAILY_OK.id);
  assert.equal(first.record.seed, dailyModule.dailySeed(date));
  assert.deepEqual(first.record.usage, { input: 800, output: 300, cached: 100, reasoning: 0 });
  assert.ok(first.record.estimate.tokens > 0, 'pre-generation estimate is visible');
  assert.ok(first.record.calls >= 1);

  const asksBefore = port.asks;
  const second = await dailyModule.ensureDailyGame({ date, now: () => 2, storage, port });
  assert.equal(second.cached, true, 'second call same day is the cached game');
  assert.equal(second.record.pack.id, first.record.pack.id);
  assert.deepEqual(second.record.pack, first.record.pack);
  assert.equal(port.asks, asksBefore, 'no second generation call on the same day');

  const otherDay = await dailyModule.ensureDailyGame({
    date: '2026-12-19',
    now: () => 3,
    storage,
    port,
  });
  assert.equal(otherDay.cached, false, 'a new day generates/asks again');
  assert.ok(port.asks > asksBefore);
});

test('T783 daily: generation failure falls back to a built-in pack with a reason', async () => {
  const storage = memoryStorage();
  const date = '2026-12-18';
  // Invalid pack on both attempts.
  const port = fakePort(() => ({ ok: true, data: { dsl: 'nini.game/1', id: 'x' } }));
  const result = await dailyModule.ensureDailyGame({ date, now: () => 1, storage, port });
  assert.equal(result.available, true);
  assert.equal(result.record.source, 'builtin');
  assert.equal(result.record.fallbackReason, 'invalid_pack');
  assert.equal(result.record.pack.id, dailyModule.fallbackPackFor(date).id);
  assert.equal(result.record.pack.id, dailyModule.fallbackPackFor(date).id);
  assert.ok(
    i18n.t(dailyModule.fallbackReasonKey(result.record.fallbackReason)),
    'fallback reason has copy',
  );
  assert.match(i18n.t(dailyModule.fallbackReasonKey(result.record.fallbackReason)), /校验|回落|内置/);

  // Dead agent: same honest fallback, never an exception.
  const dead = await dailyModule.ensureDailyGame({
    date: '2026-12-20',
    now: () => 1,
    storage: memoryStorage(),
    port: fakePort(() => ({ ok: false, error: 'request-failed' })),
  });
  assert.equal(dead.record.source, 'builtin');
  assert.equal(dead.record.fallbackReason, 'agent_failed');
});

test('T783 daily: quality gate requires ≥3 turns, win+lose outcomes and no loop', () => {
  const good = dailyModule.checkPackQuality(DAILY_OK);
  assert.equal(good.ok, true, JSON.stringify(good));

  const shallow = {
    ...DAILY_OK,
    id: 'daily-shallow',
    start: 's3',
    scenes: {
      s3: DAILY_OK.scenes.s3,
      end_win: DAILY_OK.scenes.end_win,
      end_lose: DAILY_OK.scenes.end_lose,
    },
  };
  assert.equal(dailyModule.checkPackQuality(shallow).reason, 'quality_turns');

  const noLose = {
    ...DAILY_OK,
    id: 'daily-no-lose',
    scenes: {
      ...DAILY_OK.scenes,
      s3: {
        narration: '第三步。',
        turn: { kind: 'choice', label: '选' },
        choices: [{ id: 'win', label: '推开窗', ops: [{ op: 'goto', scene: 'end_win' }] }],
      },
    },
  };
  assert.equal(dailyModule.checkPackQuality(noLose).reason, 'quality_outcome');

  const loop = {
    ...DAILY_OK,
    id: 'daily-loop',
    scenes: {
      s1: {
        narration: '原地。',
        turn: { kind: 'choice', label: '选' },
        choices: [{ id: 'a', label: '再来', ops: [{ op: 'goto', scene: 's1' }] }],
      },
    },
  };
  assert.equal(dailyModule.checkPackQuality(loop).reason, 'quality_loop');
});

test('T783 daily: offline / old daemon is an unavailable reason, not an empty button', async () => {
  const local = dailyModule.dailyAvailability('local');
  assert.equal(local.available, false);
  assert.match(local.reasonKey, /^entertainment\.daily\.unavailable\./);
  assert.match(i18n.t(local.reasonKey), /离线|不可用/);
  const old = dailyModule.dailyAvailability('nini', { oldDaemon: true });
  assert.equal(old.available, false);
  assert.match(i18n.t(old.reasonKey), /旧|老|daemon/i);

  const result = await dailyModule.ensureDailyGame({
    date: '2026-12-18',
    now: () => 1,
    available: false,
    unavailableReasonKey: local.reasonKey,
    storage: memoryStorage(),
    port: fakePort(() => ({ ok: true, data: DAILY_OK })),
  });
  assert.equal(result.available, false);
  assert.equal(result.record, null);
});

test('T783 replay: a finished run records a verifiable hash chain and tampering is caught', async () => {
  const pack = packsModule.builtInPack('interactive-drama');
  const session = sessionModule.createGameSession({
    pack,
    port: fakePort(() => ({ ok: false })),
    seed: 42,
    now: () => 1000,
  });
  await session.confirm();
  let guard = 0;
  while (!session.snapshot.ended && guard < 20) {
    guard += 1;
    const choice = session.snapshot.pending?.kind === 'choice' ? session.snapshot.pending.choices[0] : null;
    assert.ok(choice, 'interactive-drama always offers choices');
    await session.choose(choice.id);
  }
  assert.equal(session.snapshot.ended, true);
  const log = session.snapshot.replay;
  assert.ok(log && log.turns.length >= 1);
  assert.equal(log.turns.length, session.snapshot.view.turn);

  const entry = replayModule.buildReplayEntry({
    pack,
    log,
    labels: session.snapshot.labels,
    outcome: session.snapshot.outcome,
    calls: session.snapshot.calls,
    usage: session.snapshot.usage,
    endedAt: '2026-12-18T10:00:00.000Z',
  });
  assert.ok(entry);
  assert.equal(entry.turns, log.turns.length);
  assert.equal(entry.outcomeTitle, pack.outcomes[session.snapshot.outcome].title);

  const checked = replayModule.verifyReplayEntry(entry);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  assert.equal(checked.timeline.length, log.turns.length);
  assert.ok(checked.timeline[0].narration.length > 0, 'narration is replayed per turn');

  // Tamper one narration byte → chain/hash check fails with 「回放已损坏」.
  const tampered = JSON.parse(JSON.stringify(entry));
  tampered.log.turns[0].narration[0] = '被改过的叙述';
  const bad = replayModule.verifyReplayEntry(tampered);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'tampered');
  assert.match(i18n.t(bad.messageKey), /回放已损坏/);
  await session.dispose();
});

test('T783 replay: archive persists finished replays and survives a round-trip', async () => {
  const storage = memoryStorage();
  const archive = archiveModule.createGameArchive(storage);
  const pack = packsModule.builtInPack('riddle-set');
  const session = sessionModule.createGameSession({
    pack,
    port: fakePort(() => ({ ok: false })),
    seed: 9,
  });
  await session.confirm();
  const first = session.snapshot.pending?.choices?.[0];
  if (first) await session.choose(first.id);
  while (!session.snapshot.ended) {
    const choice = session.snapshot.pending?.choices?.[0];
    if (!choice) break;
    await session.choose(choice.id);
  }
  const entry = replayModule.buildReplayEntry({
    pack,
    log: session.snapshot.replay,
    labels: session.snapshot.labels,
    outcome: session.snapshot.outcome,
    calls: session.snapshot.calls,
    usage: session.snapshot.usage,
    endedAt: '2026-12-18T11:00:00.000Z',
  });
  assert.ok(entry);
  await archive.writeReplay(entry);
  const loaded = await archive.readReplay(entry.id);
  assert.ok(loaded);
  assert.equal(loaded.id, entry.id);
  assert.equal(loaded.turns, entry.turns);
  assert.equal(replayModule.verifyReplayEntry(loaded).ok, true);
  const list = await archive.listReplays();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, entry.id);
  await session.dispose();
});

test('T783 share: text carries name, turns, result and real tokens — never money or rank', () => {
  const card = shareModule.buildShareCard({
    title: '雨夜列车',
    turns: 4,
    outcomeTitle: '天快亮了',
    calls: 3,
    usage: { input: 1200, output: 80, cached: 600, reasoning: 0 },
  });
  assert.match(card.text, /雨夜列车/);
  assert.match(card.text, /回合数：4/);
  assert.match(card.text, /结果：天快亮了/);
  assert.match(card.text, /1200/);
  assert.match(card.text, /80/);
  assert.match(card.text, /调用 3 次/);
  assert.doesNotMatch(card.text, /[¥￥$]|\bprice\b|排名|rank|榜首|第\s*1\s*名/i);
  assert.match(card.fileName, /\.md$/);

  const missing = shareModule.buildShareText({
    title: '雨夜列车',
    turns: 2,
    outcomeTitle: null,
    calls: 0,
    usage: null,
  });
  assert.match(missing, /未获取到用量/);
  assert.match(missing, /未结束/);
  assert.doesNotMatch(missing, /[¥￥$]/);
});


test('T783 mobile screens wire daily, replay and system share', () => {
  const home = read('src/screens/EntertainmentScreen.tsx');
  const run = read('src/screens/EntertainmentRunScreen.tsx');
  const replay = read('src/screens/EntertainmentReplayScreen.tsx');
  assert.match(home, /ensureDailyGame/);
  assert.match(home, /entertainment-daily-unavailable/);
  assert.match(home, /entertainment-daily-estimate/);
  assert.match(home, /listReplays/);
  assert.match(home, /EntertainmentReplayScreen/);
  assert.match(run, /Share\.share/);
  assert.match(run, /buildShareCard/);
  assert.match(run, /entertainment-replay-open/);
  assert.match(replay, /verifyReplayEntry/);
  assert.match(replay, /entertainment-replay-corrupt/);
  for (const source of [home, run, replay]) {
    assert.doesNotMatch(source, /[¥￥]/);
  }
});

/* ------------------------------------------------------------------- copy */

test('every entertainment copy key is bilingual and money-free', () => {
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
  const keys = Object.keys(i18n.MESSAGES).filter((key) => key.startsWith('entertainment.'));
  assert.ok(keys.length >= 25, `expected the full entertainment copy set, got ${keys.length}`);
  for (const key of keys) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
    assert.ok(!entry.zh.includes('¥') && !entry.en.includes('¥'), `${key} must not show money`);
  }
  // The old empty-state copy is gone with the empty state.
  assert.equal(i18n.MESSAGES['entertainment.empty.title'], undefined);
});

test('the screens are wired to the session, not to the engine', () => {
  const home = read('src/screens/EntertainmentScreen.tsx');
  const run = read('src/screens/EntertainmentRunScreen.tsx');

  // Home: 8 cards + continue + played, and the cost sheet is the only gate.
  assert.match(home, /packCards\(/);
  assert.match(home, /offlinePackList\(cards, lang\)/);
  assert.match(home, /useLang\(\)/);
  assert.match(home, /entertainment\.home\.offlineNote', \{ packs:/);
  assert.match(home, /testID="entertainment-home"/);
  assert.match(home, /testID="entertainment-continue"/);
  assert.match(home, /testID="entertainment-played"/);
  assert.match(home, /entertainment-card-\$\{card\.id\}/, 'one tappable card per pack');
  assert.match(home, /createGameSession|sessionModule/);
  assert.match(home, /confirm/, 'the confirm sheet exists');

  // Run: renders the engine's output, calls only session methods.
  assert.match(run, /testID="entertainment-run"/);
  assert.match(run, /testID="entertainment-transcript"/);
  assert.match(run, /testID="entertainment-options"/);
  assert.match(run, /testID="entertainment-input"/);
  assert.match(run, /testID="entertainment-state"/);
  assert.match(run, /testID="entertainment-timer"/);
  assert.match(run, /testID="entertainment-cost-bar"/);
  assert.match(run, /testID="entertainment-outcome"/);
  // The view may import *types* from the runtime, never the engine functions:
  // rules live in the session, the view only renders what it is handed.
  assert.doesNotMatch(
    run,
    /^import \{[^}]*\b(startRun|step|restoreState)\b[^}]*\} from '@nini\/game-runtime';/m,
    'the run screen must not import the engine',
  );
  assert.doesNotMatch(run, /startRun\(/, 'rules live in the session, not the view');
  assert.doesNotMatch(run, /fetch\(|'\/api|"\/api/, 'no ad-hoc HTTP from the run screen');
  assert.match(run, /entertainment\.run\.local/, 'a fixed-line run must say so');
});

function inputFor(pending) {
  if (!pending) return { kind: 'auto' };
  if (pending.kind === 'choice') return { kind: 'choice', id: pending.choices[0].id };
  if (pending.kind === 'text') return { kind: 'text', text: '我不知道', answer: { ok: false } };
  if (pending.kind === 'round') return { kind: 'round', answers: {} };
  return { kind: 'auto', answer: { ok: false } };
}

function memoryStorage() {
  const map = new Map();
  return {
    async getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}
