#!/usr/bin/env node
/**
 * T772 — 窄屏娱乐 v1（Web）：8 个内置包 + 对局 + 本地存档 + 真实结算。
 *
 *   node apps/web/scripts/entertainment.test.mjs
 *
 * 这一层是**同一个运行时 + 同一批包**的第二个渲染端。Web 不复制包数据，也不
 * 自己写规则：
 *
 *   packages/nini-game-runtime/src/packs/   8 个包（数据，只读）
 *   packages/nini-game-runtime/src/*        引擎（只读）
 *   apps/mobile/src/entertainment/*.ts      与手机共用的控制器 / 成本 / 存档 / 端口
 *   apps/web/src/lib/entertainment/store.ts  Web 自己的存储寻址（localStorage + 命名空间）
 *   apps/web/src/components/Entertainment*  React DOM 渲染层
 *
 * 这里锁住的口径（对应任务 T772）：
 *
 *   1. 首页 8 张卡（真实渲染，不是数数组长度）；8 个包逐个能开局、每个动作
 *      只经 `step()` 消耗一回合；
 *   2. `?tab=entertainment` 深链成立，未知值回落首段；宽屏（≥901px）不渲染
 *      娱乐页，对局页按 `showsNarrowChrome` 收起外壳；
 *   3. 成本确认是硬门：确认前 0 次请求；金额永不出现；
 *   4. 本地存档走 `nini.web.entertainment.*`，可续玩，版本/hash 不符 →
 *      「存档版本过旧」并删档，不崩；
 *   5. AI 不可用时明确标注「本地固定台词」，用量只写真实数字，否则
 *      「未获取到用量」。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const repoRoot = path.resolve(webRoot, '..', '..');
const srcDir = path.join(webRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const read = (relative) => readFileSync(path.join(srcDir, relative), 'utf8');

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;

/* --------------------------------------------------------------- compile */

/**
 * Compile the pure modules + the presentational components into a temp dir and
 * mirror the repo layout. `@nini/game-runtime` is consumed from source (the
 * lockfile is frozen — same convention as `@nini/sdk-ts`), so the temp tsconfig
 * carries the two path mappings and two tiny node shims complete resolution.
 */
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-entertainment-'));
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
      path.join(repoRoot, 'apps/web/src/lib/bottom-tabs.ts'),
      path.join(repoRoot, 'apps/web/src/lib/narrow-shell.ts'),
      path.join(repoRoot, 'apps/web/src/lib/entertainment/shared.ts'),
      path.join(repoRoot, 'apps/web/src/lib/entertainment/store.ts'),
      path.join(repoRoot, 'apps/web/src/components/EntertainmentHome.tsx'),
      path.join(repoRoot, 'apps/web/src/components/EntertainmentConfirm.tsx'),
      path.join(repoRoot, 'apps/web/src/components/EntertainmentRun.tsx'),
      path.join(repoRoot, 'apps/web/src/components/EntertainmentReplay.tsx'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/replay.ts'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/share.ts'),
      path.join(repoRoot, 'apps/mobile/src/entertainment/daily.ts'),
    ],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

// Runtime dependencies for the emitted CJS: react / react-dom come from the
// repo store; `@nini/game-runtime` is two shims over the emitted sources.
const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}
const shimRoot = path.join(nodeModules, '@nini/game-runtime');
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

const engine = load('packages/nini-game-runtime/src/index.js');
const packsModule = load('packages/nini-game-runtime/src/packs/index.js');
const i18n = load('apps/web/src/lib/i18n.js');
const bottom = load('apps/web/src/lib/bottom-tabs.js');
const shell = load('apps/web/src/lib/narrow-shell.js');
const shared = load('apps/web/src/lib/entertainment/shared.js');
const store = load('apps/web/src/lib/entertainment/store.js');
const { EntertainmentHome } = load('apps/web/src/components/EntertainmentHome.js');
const { EntertainmentConfirm } = load('apps/web/src/components/EntertainmentConfirm.js');
const { EntertainmentRun } = load('apps/web/src/components/EntertainmentRun.js');
const { EntertainmentReplay } = load('apps/web/src/components/EntertainmentReplay.js');

const { renderToStaticMarkup } = require('react-dom/server');
const { createElement } = require('react');

const PACKS = packsModule.BUILT_IN_PACKS;
const { t, setLang, MESSAGES } = i18n;

setLang('zh');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A deterministic localStorage stand-in (counts writes, keeps raw strings). */
function fakeLocalStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}

function firstAction(session) {
  const snap = session.snapshot;
  if (snap.ended || !snap.pending) return null;
  if (snap.pending.kind === 'choice') {
    const id = snap.view?.choices?.[0]?.id;
    return id ? { run: () => session.choose(id) } : null;
  }
  if (snap.pending.kind === 'text') return { run: () => session.submit('测试') };
  return null;
}

/* ---------------------------------------------------------------- 8 packs */

test('home renders all eight built-in cards (real DOM render)', () => {
  const cards = shared.packCards(PACKS);
  const html = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards,
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
    }),
  );
  assert.match(html, /data-testid="entertainment-home"/);
  const rendered = html.match(/data-testid="entertainment-card-[a-z-]+"/g) ?? [];
  assert.equal(rendered.length, 8, `expected 8 cards, got ${rendered.length}`);
  for (const pack of PACKS) {
    assert.ok(html.includes(`data-testid="entertainment-card-${pack.id}"`), `missing ${pack.id}`);
    assert.ok(html.includes(pack.title), `card copy for ${pack.id} is not the pack's title`);
  }
  // Empty history still says so, in its own sentence.
  assert.match(html, /data-testid="entertainment-played-empty"/);
});

test('a card never claims a model the pack does not need (copy ⇔ requires_model)', () => {
  // T880: same anti-drift invariant as the shared controller test, pinned here
  // because the web ships its **own** i18n copy — the two must not drift apart.
  const offlineTitles = [];
  const modelTitles = [];
  const cards = shared.packCards(PACKS);
  for (const pack of PACKS) {
    const card = shared.packCard(pack);
    assert.equal(
      card.calls > 0,
      pack.requires_model === true,
      `${pack.id}: card ${card.calls > 0 ? 'claims' : 'denies'} a model but requires_model=${String(pack.requires_model)}`,
    );
    assert.equal(card.offline, pack.requires_model === false, `${pack.id}: offline chip drift`);
    (pack.requires_model === false ? offlineTitles : modelTitles).push(pack.title);
  }
  const html = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards,
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
    }),
  );
  const noteMatch = /<p class="ent-footnote">([^<]*)<\/p>/.exec(html);
  assert.ok(noteMatch, 'offline footnote is rendered');
  const note = noteMatch[1];
  for (const title of offlineTitles) {
    assert.ok(note.includes(title), `offline footnote must name 「${title}」, got: ${note}`);
  }
  for (const title of modelTitles) {
    assert.ok(!note.includes(title), `offline footnote must not call 「${title}」 fully local`);
  }
  // T899 — 文案由数据拼出来，不是第二份手写包名：塞一个假离线包，脚注自动带上它。
  // （`offlineTitles` 来自真实 `packCards()`；这里用同一个组件 + 同一句模板验证。）
  const fakeOffline = {
    ...cards[0],
    id: 'fake-offline',
    title: '假离线包',
    offline: true,
    calls: 0,
  };
  const withFake = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards: [...cards, fakeOffline],
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
    }),
  );
  const fakeNote = /<p class="ent-footnote">([^<]*)<\/p>/.exec(withFake);
  assert.ok(fakeNote && fakeNote[1].includes('假离线包'), 'fake offline pack joins the footnote');
  // The template itself carries no hardcoded pack title (the old hand-written copy did).
  const template = MESSAGES['entertainment.home.offlineNote'];
  assert.ok(template.zh.includes('{packs}') && template.en.includes('{packs}'));
  for (const title of [...offlineTitles, ...modelTitles]) {
    assert.equal(template.zh.includes(title), false, `zh template hardcodes ${title}`);
    assert.equal(template.en.includes(title), false, `en template hardcodes ${title}`);
  }
  setLang('en');
  const enHtml = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards,
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
    }),
  );
  const enNote = /<p class="ent-footnote">([^<]*)<\/p>/.exec(enHtml);
  assert.ok(enNote, 'English footnote is rendered');
  // Pack titles are pack content (locale: zh) — the card shows the same title,
  // so the English footnote names the same offline packs by their own titles.
  for (const title of offlineTitles) {
    assert.ok(enNote[1].includes(title), `English footnote must name 「${title}」`);
  }
  for (const title of modelTitles) {
    assert.ok(!enNote[1].includes(title), `English footnote must not call 「${title}」 local`);
  }
  setLang('zh');
});

test('every pack starts and consumes its first turn through step() only', async () => {
  for (const pack of PACKS) {
    let steps = 0;
    const session = shared.createGameSession({
      pack,
      port: shared.createLocalAgentPort(),
      seed: 7,
      step: (...args) => {
        steps += 1;
        return engine.step(...args);
      },
    });
    await session.confirm();
    const action = firstAction(session);
    if (action) await action.run();
    const snap = session.snapshot;
    assert.ok(snap.started, `${pack.id} never started`);
    assert.ok((snap.view?.turn ?? 0) >= 1, `${pack.id} consumed no turn`);
    assert.equal(steps, snap.view.turn, `${pack.id}: one turn must be one step()`);
    await session.dispose();
  }
});

test('the web renderer never calls startRun/step itself', () => {
  for (const file of ['components/EntertainmentPane.tsx', 'components/EntertainmentRun.tsx']) {
    const source = read(file);
    // Neither file may pull a rule function out of the runtime: the only entry
    // point is the shared `createGameSession` controller.
    assert.doesNotMatch(
      source,
      /import\s*\{[^}]*\b(startRun|step)\b[^}]*\}\s*from '@nini\/game-runtime'/,
      `${file} imports startRun/step from the engine`,
    );
  }
  const paneSource = read('components/EntertainmentPane.tsx');
  assert.match(
    paneSource,
    /createGameSession/,
    'the pane builds runs through the shared controller',
  );
  // The packs are imported, never copied into the web bundle.
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
    });
  for (const file of walk(srcDir)) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      source,
      /id:\s*'(soup-sea-turtle|word-guess|idiom-chain|riddle-set)'/,
      `${file} looks like copied pack data`,
    );
  }
});

/* ----------------------------------------------------- deep link & chrome */

test('?tab= deep link: valid id wins, everything else falls back to 对话', () => {
  assert.equal(bottom.tabFromQuery('?tab=entertainment'), 'entertainment');
  assert.equal(bottom.tabFromQuery('?mock=1&tab=entertainment'), 'entertainment');
  assert.equal(bottom.tabFromQuery('?tab=creation'), 'creation');
  assert.equal(bottom.tabFromQuery('?tab=nope'), 'chat');
  assert.equal(bottom.tabFromQuery('?tab='), 'chat');
  assert.equal(bottom.tabFromQuery(''), 'chat');
});

test('wide windows pin to 对话; the entertainment pane is narrow-only', () => {
  for (const id of ['chat', 'entertainment', 'creation']) {
    assert.equal(bottom.effectiveTab(id, false), 'chat');
  }
  assert.equal(bottom.effectiveTab('entertainment', true), 'entertainment');
  const layout = read('components/AppLayout.tsx');
  assert.match(layout, /tabFromQuery\(window\.location\.search\)/, 'the tab reads the query once');
  assert.match(layout, /isNarrow && activeTab === 'entertainment'/, 'pane is gated on narrow');
  assert.match(layout, /<EntertainmentPane/, 'the real page is wired in');
});

test('a run is a detail page: chrome folds, and 娱乐 home keeps it', () => {
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'entertainment'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'list', 'entertainment'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'entertainment', 'home'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'entertainment', 'run'), false);
  assert.equal(shell.showsNarrowChrome(undefined, 'list', 'entertainment', 'run'), false);
  // creation and the chat stack keep their old truth table
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'creation'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'list', 'chat'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'chat'), false);
  const layout = read('components/AppLayout.tsx');
  assert.match(layout, /showsNarrowChrome\(\s*view,\s*activeScreen,\s*activeTab,/);
});

/* ------------------------------------------------------- cost & requests */

test('the confirmation sheet shows tokens, never money', () => {
  const pack = packsModule.builtInPack('soup-sea-turtle');
  const html = renderToStaticMarkup(
    createElement(EntertainmentConfirm, {
      pack,
      mode: 'local',
      onCancel: () => {},
      onStart: () => {},
    }),
  );
  assert.match(html, /data-testid="entertainment-confirm"/);
  assert.match(html, /data-testid="entertainment-start"/);
  assert.ok(html.includes(t('entertainment.cost.noPrice')), 'the no-price note is on the sheet');
  assert.ok(html.includes(t('entertainment.run.local')), 'a local run says so before starting');
  assert.doesNotMatch(html, /[¥￥]/, 'no currency symbol anywhere');
  assert.doesNotMatch(html, /\d+\s*元/, 'no currency amount anywhere');
});

test('nothing is requested before the cost sheet is confirmed', async () => {
  let requests = 0;
  const request = async () => {
    requests += 1;
    throw new Error('offline');
  };
  const pack = packsModule.builtInPack('soup-sea-turtle');
  const port = shared.createNiniAgentPort({
    request,
    prefix: 'x',
    sleep: async () => {},
    timeoutMs: 1,
  });
  const session = shared.createGameSession({ pack, port });
  assert.equal(requests, 0);
  assert.equal(session.snapshot.confirmed, false);
  await session.confirm();
  // A text turn waits for the player: confirming the sheet only projects the pack.
  assert.equal(requests, 0, 'confirm itself must not call the model');
  assert.equal(session.snapshot.confirmed, true);
  await session.submit('这是什么');
  assert.ok(requests > 0, 'the first ask is where a request happens');
  assert.equal(session.snapshot.degraded, true, 'a failed ask is reported, never smoothed over');
  await session.dispose();
});

/* ---------------------------------------------------------------- storage */

test('the web archive namespaces its keys and round-trips a real save', async () => {
  const storage = fakeLocalStorage();
  const archive = store.createWebArchive(storage);
  const pack = packsModule.builtInPack('riddle-set');
  const session = shared.createGameSession({
    pack,
    port: shared.createLocalAgentPort(),
    seed: 5,
    onSave: (save) => void archive.writeSave(save),
  });
  await session.confirm();
  const action = firstAction(session);
  if (action) await action.run();
  await tick();

  const saved = await archive.readSave(pack.id);
  assert.ok(saved, 'a consumed turn is checkpointed');
  assert.equal(saved.packId, pack.id);
  assert.ok(saved.state.startsWith('{'), 'the save stores snapshotState(), not a copied shape');
  const keys = [...storage.map.keys()];
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.ok(key.startsWith('nini.web.entertainment.'), `web key escaped its namespace: ${key}`);
  }

  const loaded = store.loadWebSave(saved, pack);
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  const resumed = shared.createGameSession({
    pack,
    port: shared.createLocalAgentPort(),
    resumeState: loaded.state,
  });
  await resumed.confirm();
  assert.equal(resumed.snapshot.view.turn, saved.state ? JSON.parse(saved.state).turn : -1);
  await resumed.dispose();
  await session.dispose();
});

test('a version bump (or a hash mismatch) says 存档版本过旧 and the save is dropped', async () => {
  const storage = fakeLocalStorage();
  const archive = store.createWebArchive(storage);
  const pack = packsModule.builtInPack('riddle-set');
  const session = shared.createGameSession({
    pack,
    port: shared.createLocalAgentPort(),
    seed: 9,
    onSave: (save) => void archive.writeSave(save),
  });
  await session.confirm();
  const action = firstAction(session);
  if (action) await action.run();
  await tick();
  const saved = await archive.readSave(pack.id);
  assert.ok(saved);

  const bumped = { ...pack, version: pack.version + 1 };
  const stale = store.loadWebSave(saved, bumped);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale-version');
  assert.match(t(stale.messageKey), /存档版本过旧/);

  const tampered = { ...saved, packHash: 'deadbeef' };
  const hashMismatch = store.loadWebSave(tampered, pack);
  assert.equal(hashMismatch.ok, false);
  assert.equal(hashMismatch.reason, 'stale-version', 'a state hash mismatch reads as an old save');

  // The pane drops the save on every failure; corrupt local data is a reason,
  // never an exception.
  await archive.clearSave(pack.id);
  assert.equal(await archive.readSave(pack.id), null);
  assert.equal(store.loadWebSave('{not json', pack).reason, 'corrupt');
  storage.setItem('nini.web.entertainment.save.1.riddle-set', 'not json');
  assert.equal(await archive.readSave(pack.id), null, 'a corrupt stored value reads as missing');
  await session.dispose();
});

/* ----------------------------------------------------------- degradation */

test('no model = the pack’s own lines, labelled, with no invented usage', async () => {
  const pack = packsModule.builtInPack('soup-sea-turtle');
  const session = shared.createGameSession({ pack, port: shared.createLocalAgentPort(), seed: 3 });
  await session.confirm();
  const action = firstAction(session);
  if (action) await action.run();
  assert.equal(session.snapshot.degraded, true);
  assert.equal(session.snapshot.calls, 0);
  assert.equal(session.snapshot.usage, null);
  assert.ok(session.snapshot.lines.length > 0, 'the pack still narrates without a model');

  const html = renderToStaticMarkup(
    createElement(EntertainmentRun, {
      pack,
      session,
      resumed: false,
      active: true,
      onExit: () => {},
    }),
  );
  assert.match(html, /data-testid="entertainment-degraded"/);
  assert.ok(html.includes(t('entertainment.run.local')), 'the local-lines label is explicit');
  assert.match(html, /data-testid="entertainment-cost-bar"/);
  assert.ok(html.includes(t('entertainment.usage.missing')), 'unknown usage says so');
  assert.doesNotMatch(html, /[¥￥]/, 'no money in the run page');
  await session.dispose();
});

test('a zero-model pack is not labelled degraded', async () => {
  const pack = packsModule.builtInPack('riddle-set');
  const session = shared.createGameSession({ pack, port: shared.createLocalAgentPort(), seed: 3 });
  await session.confirm();
  assert.equal(session.snapshot.degraded, false);
  const html = renderToStaticMarkup(
    createElement(EntertainmentRun, {
      pack,
      session,
      resumed: false,
      active: true,
      onExit: () => {},
    }),
  );
  assert.doesNotMatch(html, /data-testid="entertainment-degraded"/);
  await session.dispose();
});

/* ------------------------------------------------------------------ copy */

test('every entertainment copy key is bilingual and money-free', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('entertainment.'));
  assert.ok(keys.length >= 40, `expected the T771 copy table, got ${keys.length}`);
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
    assert.doesNotMatch(entry.zh, /[¥￥]/, `${key} mentions money`);
    assert.doesNotMatch(entry.en, /[¥￥]|\bprice\b\s*[:=]\s*\d/i, `${key} mentions money`);
  }
  // T772/T775: both 娱乐 and 创作 are real pages — no blank pane is left.
  assert.equal(bottom.blankPane, undefined);
  assert.ok(MESSAGES['creation.home.emptyTitle']?.zh?.trim(), '创作 has its own empty state copy');
});

test('narrow CSS keeps the entertainment pane inside the viewport', () => {
  const css = read('index.css');
  const blocks = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf('@media (max-width: 900px) {', from);
    if (at === -1) break;
    const open = css.indexOf('{', at);
    let depth = 0;
    let end = open;
    for (; end < css.length; end += 1) {
      if (css[end] === '{') depth += 1;
      else if (css[end] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    blocks.push(css.slice(open + 1, end));
    from = end;
  }
  const block = blocks.find((body) => /\.ent-page\s*\{/.test(body));
  assert.ok(block, 'entertainment styles must live in a @media (max-width: 900px) block');
  assert.match(block, /\.ent-page\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(block, /\.ent-scroll\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(block, /\.ent-card[^}]*overflow-wrap:\s*anywhere/);
});

/* ── T783：每日一局 / 回放 / 分享 的 Web 渲染 ─────────────────────────── */

test('T783 web home: daily game shows an unavailable reason instead of an empty button', () => {
  const html = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards: shared.packCards(PACKS),
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
      daily: {
        available: false,
        reasonKey: 'entertainment.daily.unavailable.offline',
        record: null,
      },
    }),
  );
  assert.match(html, /data-testid="entertainment-daily-unavailable"/);
  assert.ok(html.includes(t('entertainment.daily.unavailable.offline')));
  assert.doesNotMatch(html, /data-testid="entertainment-daily-generate"/);
  assert.doesNotMatch(html, /data-testid="entertainment-daily-start"/);
});

test('T783 web home: daily game shows estimate before generation and real usage after', () => {
  const before = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards: shared.packCards(PACKS),
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
      daily: {
        available: true,
        reasonKey: null,
        record: null,
        estimate: { calls: 1, tokens: 1800 },
      },
    }),
  );
  assert.match(before, /data-testid="entertainment-daily-estimate"/);
  assert.match(before, /data-testid="entertainment-daily-generate"/);
  assert.ok(before.includes('1800'));

  const pack = packsModule.builtInPack('interactive-drama');
  const after = renderToStaticMarkup(
    createElement(EntertainmentHome, {
      cards: shared.packCards(PACKS),
      resumable: null,
      played: [],
      notice: null,
      onPick: () => {},
      onResume: () => {},
      daily: {
        available: true,
        reasonKey: null,
        record: {
          format: shared.DAILY_FORMAT ?? 'nini.game.daily/1',
          date: '2026-12-18',
          seed: 1,
          source: 'builtin',
          pack,
          fallbackReason: 'invalid_pack',
          estimate: { calls: 1, promptChars: 100, inTokens: 45, outTokens: 1500, tokens: 1545 },
          calls: 1,
          usage: { input: 900, output: 300, cached: 100, reasoning: 0 },
          generatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    }),
  );
  assert.match(after, /data-testid="entertainment-daily-ready"/);
  assert.match(after, /data-testid="entertainment-daily-usage"/);
  assert.ok(after.includes(t('entertainment.daily.fallback.invalid_pack')));
  assert.ok(after.includes('900'));
  assert.match(after, /data-testid="entertainment-daily-start"/);
  assert.doesNotMatch(after, /[¥￥]/);
});

test('T783 web replay: valid chain renders the timeline, tampering says 回放已损坏', async () => {
  const pack = packsModule.builtInPack('interactive-drama');
  const session = shared.createGameSession({
    pack,
    port: shared.createLocalAgentPort(),
    seed: 7,
    now: () => 0,
  });
  await session.confirm();
  let guard = 0;
  while (!session.snapshot.ended && guard < 20) {
    const choice = session.snapshot.pending?.choices?.[0];
    assert.ok(choice);
    await session.choose(choice.id);
    guard += 1;
  }
  const entry = shared.buildReplayEntry({
    pack,
    log: session.snapshot.replay,
    labels: session.snapshot.labels,
    outcome: session.snapshot.outcome,
    calls: 0,
    usage: null,
    endedAt: '2026-12-18T00:00:00.000Z',
  });
  assert.ok(entry);
  const html = renderToStaticMarkup(
    createElement(EntertainmentReplay, { entry, onBack: () => {} }),
  );
  assert.match(html, /data-testid="entertainment-replay"/);
  assert.match(html, /data-testid="entertainment-replay-turn-1"/);
  assert.doesNotMatch(html, /entertainment-replay-corrupt/);

  const tampered = JSON.parse(JSON.stringify(entry));
  tampered.log.turns[0].narration[0] = '被篡改的叙述';
  const corrupt = renderToStaticMarkup(
    createElement(EntertainmentReplay, { entry: tampered, onBack: () => {} }),
  );
  assert.match(corrupt, /data-testid="entertainment-replay-corrupt"/);
  assert.ok(corrupt.includes(t('entertainment.replay.corrupt')));
  assert.ok(corrupt.includes('回放已损坏'));
  assert.doesNotMatch(corrupt, /data-testid="entertainment-replay-turn-1"/);
  await session.dispose();
});

test('T783 web copy: daily/replay/share keys are bilingual and money-free', () => {
  for (const key of Object.keys(MESSAGES).filter((k) => k.startsWith('entertainment.'))) {
    assert.ok(t(key), `${key} resolves`);
  }
  const source = read('components/EntertainmentReplay.tsx');
  assert.doesNotMatch(source, /[¥￥]/);
  const runSource = read('components/EntertainmentRun.tsx');
  assert.doesNotMatch(runSource, /[¥￥]/);
  assert.match(runSource, /buildShareCard/);
  assert.match(read('components/EntertainmentPane.tsx'), /ensureDailyGame/);
  assert.match(read('components/EntertainmentPane.tsx'), /ListReplays|listReplays/);
});
