#!/usr/bin/env node
/**
 * T775 — Web 窄屏创作 v1：我的作品 / 新建 / 进行中 / 详情 + 交付物。
 *
 *   node apps/web/scripts/creation.test.mjs
 *
 * 这一层是**同一份产线 + 同一个作品契约**的第二个渲染端（T773 的
 * `packages/nini-creative`）。Web 不复制目录语义、不重写 prompt、不自己算守卫：
 *
 *   packages/nini-creative/src/*           契约 / prompt / 守卫 / 估算 / 目录（只读）
 *   apps/web/src/lib/creation/*.ts          传输适配（web.ts）、薄编排（load.ts、turn.ts）、
 *                                           纯投影（works.ts / usage.ts / export.ts）
 *   apps/web/src/components/Creation*       React DOM 渲染层
 *
 * 这里锁住的口径（对应任务 T775）：
 *
 *   1. 首页 / 新建 / 进行中 / 详情四屏真渲染（不是数数组长度），空态与段控计数都在；
 *   2. **一章一 turn**：prompt 恰好一个 marker；多章 prompt 在守卫处被拒，
 *      transport.prompt 一次都不会被调用；同一个 turn 只发一次；
 *   3. **取消 = abort**：`POST /api/sessions/{id}/abort` 只发一次；会话还在建时点
 *      停止 → 会话一回来就 abort，prompt 永不发出；停止文案是
 *      「已停止 · 本次已消耗 N tokens · 已生成的章节保留」，**不是**「未产生费用」；
 *   4. `?tab=creation` 深链成立；宽屏（≥901px）不渲染创作页；非首页收起外壳；
 *   5. `files.raw` 缺席 → 文件名 + 大小 + 「此服务不支持预览」，不画坏图；
 *   6. 导出 = manifest + 每个文件（内容完整、带 AI 标注、**没有金额**）；
 *   7. 390px 无横向滚动（CSS 断言在这里，真实像素由 `capture-creation.mjs` 实测）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
 * Compile the pure modules + presentational components into a temp dir and mirror
 * the repo layout. `@nini/creative` is consumed from **source** (the lockfile is
 * frozen — same convention as `@nini/sdk-ts` / `@nini/game-runtime`), so the temp
 * project carries that one path mapping and a shim completes node resolution.
 */
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-web-creation-'));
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
        '@nini/creative': ['packages/nini-creative/src/index.ts'],
      },
    },
    // Inline array literal on purpose: `scripts/workspace-paths.test.mjs`
    // follows this list to prove every compiled workspace import is mapped.
    include: [
      path.join(repoRoot, 'apps/web/src/lib/i18n.ts'),
      path.join(repoRoot, 'apps/web/src/lib/consoleLog.ts'),
      path.join(repoRoot, 'apps/web/src/lib/bottom-tabs.ts'),
      path.join(repoRoot, 'apps/web/src/lib/narrow-shell.ts'),
      path.join(repoRoot, 'apps/web/src/lib/mockMedia.ts'),
      path.join(repoRoot, 'apps/web/src/lib/media.ts'),
      path.join(repoRoot, 'apps/web/src/lib/mediaRuntime.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/shared.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/works.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/turn.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/usage.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/export.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/load.ts'),
      path.join(repoRoot, 'apps/web/src/lib/creation/web.ts'),
      path.join(repoRoot, 'apps/web/src/components/CreationMedia.tsx'),
      path.join(repoRoot, 'apps/web/src/components/CreationHome.tsx'),
      path.join(repoRoot, 'apps/web/src/components/CreationNew.tsx'),
      path.join(repoRoot, 'apps/web/src/components/CreationRun.tsx'),
      path.join(repoRoot, 'apps/web/src/components/CreationWork.tsx'),
    ],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

// Runtime dependencies for the emitted CJS: react / react-dom from the repo store;
// `@nini/creative` is a shim over the emit of the same program.
const nodeModules = path.join(outDir, 'node_modules');
mkdirSync(nodeModules, { recursive: true });
for (const name of ['react', 'react-dom', 'scheduler']) {
  symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(nodeModules, name), 'dir');
}
const creativeDir = path.join(nodeModules, '@nini/creative');
mkdirSync(creativeDir, { recursive: true });
writeFileSync(
  path.join(creativeDir, 'package.json'),
  JSON.stringify({ name: '@nini/creative', main: 'index.js' }),
);
writeFileSync(
  path.join(creativeDir, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(outDir, 'packages/nini-creative/src/index.js'))});\n`,
);

const require = createRequire(import.meta.url);
const load = (relative) => require(path.join(outDir, relative));

const creative = load('packages/nini-creative/src/index.js');
const i18n = load('apps/web/src/lib/i18n.js');
const bottom = load('apps/web/src/lib/bottom-tabs.js');
const shell = load('apps/web/src/lib/narrow-shell.js');
const mediaLib = load('apps/web/src/lib/media.js');
const works = load('apps/web/src/lib/creation/works.js');
const turnLib = load('apps/web/src/lib/creation/turn.js');
const usageLib = load('apps/web/src/lib/creation/usage.js');
const exportLib = load('apps/web/src/lib/creation/export.js');
const loadLib = load('apps/web/src/lib/creation/load.js');
const { CreationHome } = load('apps/web/src/components/CreationHome.js');
const { CreationNew } = load('apps/web/src/components/CreationNew.js');
const { CreationRun } = load('apps/web/src/components/CreationRun.js');
const { CreationWork } = load('apps/web/src/components/CreationWork.js');
const { CreationMedia } = load('apps/web/src/components/CreationMedia.js');

const { renderToStaticMarkup } = require('react-dom/server');
const { createElement } = require('react');

const { t, setLang, MESSAGES } = i18n;

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

setLang('zh');

/* --------------------------------------------------------------- fixtures */

function makeWork(units = 12) {
  return {
    title: '雨夜书店',
    form: 'novel',
    outline: ['雨夜来客', '书页上的明天'],
    chapters: Array.from({ length: units }, (_, position) => ({
      index: position + 1,
      file: `chapters/ch-${String(position + 1).padStart(2, '0')}.md`,
      status: position < 4 ? 'done' : 'planned',
    })),
  };
}

function makeMeta(slug, overrides = {}) {
  return {
    slug,
    title: '雨夜书店',
    form: 'novel',
    cover: null,
    created_at: '2026-12-12T22:00:00+08:00',
    updated_at: '2026-12-13T09:00:00+08:00',
    tokens: { input: 412_000, output: 12_400, reasoning: 0, total: 424_400 },
    chapters_done: 4,
    budget: { tokens: 400_000 },
    cancelled_at: null,
    ...overrides,
  };
}

function makeCard(slug, overrides = {}) {
  return works.parseWorkCard({
    slug,
    workText: JSON.stringify(makeWork()),
    metaText: JSON.stringify(makeMeta(slug, overrides)),
  });
}

/** A transport that records every call; `createSession` can be held open. */
function fakeTransport(options = {}) {
  const calls = { created: [], prompts: [], aborts: [], reads: [], writes: [] };
  let releaseSession = null;
  const gate = options.gateSession
    ? new Promise((resolve) => {
        releaseSession = resolve;
      })
    : null;
  const transport = {
    async createSession(input) {
      calls.created.push(input);
      if (gate) await gate;
      return { sessionId: 'ses_creation_1' };
    },
    async prompt(input) {
      calls.prompts.push(input);
    },
    async abort(input) {
      calls.aborts.push(input);
    },
    async readText(input) {
      calls.reads.push(input);
      return JSON.stringify(makeWork());
    },
    async writeText(input) {
      calls.writes.push(input);
    },
    async listDir() {
      return [];
    },
    async tokens() {
      return { input: 0, output: 0, reasoning: 0 };
    },
  };
  return { transport, calls, release: () => releaseSession?.() };
}

/* ------------------------------------------------------------ works index */

test('work.json is the truth: card projection, meta optional, bad files degrade', () => {
  const card = makeCard('w_x7k2-雨夜书店');
  assert.ok(card, 'a readable work.json must produce a card');
  assert.equal(card.title, '雨夜书店');
  assert.equal(card.form, 'novel');
  assert.equal(card.chaptersTotal, 12);
  assert.equal(card.chaptersDone, 4);
  assert.equal(card.nextChapter, 5, 'the first unfinished chapter is the next one');
  assert.equal(card.done, false);
  assert.equal(card.tokens, 424_400);
  assert.equal(card.metaError, null);

  // 半成品：work.json 坏 → 没有这张卡（不猜标题、不猜章数）。
  assert.equal(works.parseWorkCard({ slug: 'x', workText: '{not json' }), null);
  assert.equal(works.parseWorkCard({ slug: 'x', workText: '' }), null);
  assert.equal(
    works.parseWorkCard({
      slug: 'x',
      workText: JSON.stringify({ title: 'x', form: 'nope', chapters: [] }),
    }),
    null,
    'an unknown form is a broken work.json, not a card',
  );

  // meta.json 坏 → 卡片还在（work.json 是产线真相），原因如实带上。
  const brokenMeta = works.parseWorkCard({
    slug: 'w_1-ab',
    workText: JSON.stringify(makeWork(3)),
    metaText: '{not json',
  });
  assert.ok(brokenMeta);
  assert.ok(brokenMeta.metaError, 'the meta parse error is surfaced, not swallowed');
  assert.equal(brokenMeta.chaptersDone, 3, 'chapters_done falls back to the chapter list');
  assert.equal(brokenMeta.done, true);

  // 全部写完 → 「已发布」那一段。
  const finished = works.parseWorkCard({
    slug: 'w_2-ab',
    workText: JSON.stringify(makeWork(2)),
    metaText: JSON.stringify(makeMeta('w_2-ab', { chapters_done: 2 })),
  });
  assert.equal(finished.done, true);
  assert.deepEqual(works.segmentCounts([card, finished]), { all: 2, active: 1, done: 1 });
  assert.deepEqual(
    works.filterWorkCards([card, finished], 'done').map((row) => row.slug),
    ['w_2-ab'],
  );
  assert.equal(works.filterWorkCards([card, finished], 'active').length, 1);
  assert.equal(works.filterWorkCards([card, finished], 'all').length, 2);
});

/**
 * T884 — 下一章按**内容**挑，不按 `status !== 'done'` 挑。
 *
 * 与包层 T820 同一条判据（`chapterIsWritten`）：被停的章只要正文已经落盘就是写完的，
 * 哪怕 `work.json` 还写着 `failed`；照 `status` 挑会把它再写一遍 —— 用户为同一章
 * 付第二次钱。反过来，`failed` + 空文件**仍然**是下一章（内容优先不能变成永不重试）。
 */
test('next chapter is content-first: a failed chapter with text is skipped, an empty one is not', () => {
  const work = makeWork(6); // 1–4 done，5–6 planned
  const chapters = work.chapters.map((row) =>
    row.index === 5 ? { ...row, status: 'failed' } : row,
  );

  // 没有正文信息（首页只读 work.json）：按 status，和以前一致。
  assert.equal(works.nextChapterOf(chapters), 5, 'without content the status still decides');

  // 正文形态（详情页读到的那一段文字）。
  const texts = { 1: '第一章正文', 5: '# 第五章\n\n雨停了，书店的灯还亮着。' };
  assert.equal(
    works.nextChapterOf(chapters, (chapter) => texts[chapter.index] ?? null),
    6,
    'failed + 已落盘的正文 = 写完：跳过它，别让用户为同一章付第二次钱',
  );
  assert.equal(
    works.nextChapterOf(chapters, (chapter) =>
      chapter.index === 5 ? '' : (texts[chapter.index] ?? null),
    ),
    5,
    'failed + 空文件 = 没写完：仍然返回这一章',
  );

  // 目录列举形态（`files/tree` 的字节数）：只读 work.json 之外的第二次机会。
  const bytes = { 1: 2310, 2: 1980, 3: 2400, 4: 2120, 6: 0 };
  assert.equal(
    works.nextChapterOf(chapters, (chapter) =>
      chapter.index === 5 ? 640 : (bytes[chapter.index] ?? 0),
    ),
    6,
    'failed + 有字节 = 写完（一次列目录就够，不用把 30 章正文全读一遍）',
  );
  assert.equal(
    works.nextChapterOf(chapters, (chapter) => bytes[chapter.index] ?? 0),
    5,
    'failed + 0 字节 = 空文件：仍然返回这一章',
  );

  // 列举读不到（`null`）= 不知道 → 退回 status，不能把每章都算成待写。
  assert.equal(
    works.nextChapterOf(chapters, () => null),
    5,
  );
  assert.equal(
    works.nextChapterOf(
      chapters.map((row) => ({ ...row, status: 'done' })),
      () => null,
    ),
    null,
    'a finished work stays finished when the listing is unavailable',
  );
});

test('T912 — whitespace-only chapter: web byte listing and package text trim are a pinned, known difference', () => {
  // `files/tree` only gives bytes; the package judge takes text and trims it.
  // A 2-byte `\n\n` chapter therefore has two answers — pinned here so nobody
  // assumes the two ends agree. (Package-side comment: `chapterIsWritten` in
  // packages/nini-creative/src/pipeline.ts.)
  const whitespace = '\n\n';
  assert.equal(whitespace.length, 2);
  assert.equal(creative.chapterHasContent(whitespace), false, 'text path: whitespace is empty');
  assert.equal(
    creative.chapterIsWritten({ status: 'failed' }, whitespace),
    false,
    'package text path: failed + whitespace is unwritten',
  );
  assert.equal(
    creative.chapterIsWritten({ status: 'failed' }, 2),
    true,
    'web byte path: 2 bytes > 0 counts as written (the known difference)',
  );

  const chapters = [
    { index: 1, file: 'chapters/ch-01.md', status: 'failed' },
    { index: 2, file: 'chapters/ch-02.md', status: 'planned' },
  ];
  const detail = {
    chapterFiles: [
      { name: 'ch-01.md', size: 2 },
      { name: 'ch-02.md', size: 0 },
    ],
  };
  assert.equal(loadLib.chapterBytesOf(detail, chapters[0]), 2);
  assert.equal(
    works.nextChapterOf(chapters, (chapter) => loadLib.chapterBytesOf(detail, chapter)),
    2,
    'web listing path skips the whitespace-only chapter (will be re-checked/re-written by the package)',
  );
  assert.equal(
    works.nextChapterOf(chapters, (chapter) => (chapter.index === 1 ? whitespace : '')),
    1,
    'package text path picks chapter 1 to rewrite',
  );
});

test('the pre-flight estimate is a token range with no invented precision or money', () => {
  const estimate = works.estimateWork(12);
  assert.equal(estimate.calls, 13, 'one outline turn + one turn per chapter');
  assert.equal(estimate.tokensInLow, 13 * works.INPUT_TOKENS_MEDIAN);
  assert.equal(estimate.tokensInHigh, 13 * works.INPUT_TOKENS_P90);
  assert.ok(estimate.tokensInLow < estimate.tokensInHigh);
  assert.equal(works.unitsOfLength('short'), 3);
  assert.equal(works.unitsOfLength('medium'), 12);
  assert.equal(works.unitsOfLength('long'), 30);
  assert.equal(works.formatTokenCount(424_400), '424k');
  assert.equal(works.formatTokenCount(1_200_000), '1.2M');
  const markup = renderToStaticMarkup(
    createElement(CreationNew, {
      draft: { title: '雨夜书店', form: 'novel', length: 'medium', brief: '' },
      mediaReady: false,
      canStart: true,
      blockedReason: null,
      busy: false,
      error: null,
      onChange: () => {},
      onCancel: () => {},
      onStart: () => {},
    }),
  );
  assert.match(markup, /data-testid="creation-estimate"/);
  assert.match(markup, /tokens/);
  assert.doesNotMatch(markup, /[¥￥]/, 'no currency symbol anywhere');
  assert.doesNotMatch(markup, /\d+\s*元/, 'no currency amount anywhere');
});

/* ------------------------------------------------------- reading the index */

test('the index distinguishes "no works yet" from "cannot read the directory"', async () => {
  const tree = (names) => ({
    path: 'nini-works',
    children: names.map((name) => ({ name, type: 'dir', path: `nini-works/${name}` })),
  });
  const files = {
    'nini-works/w_1-ab/work.json': JSON.stringify(makeWork(3)),
    'nini-works/w_1-ab/meta.json': JSON.stringify(makeMeta('w_1-ab', { chapters_done: 1 })),
    'nini-works/w_2-cd/work.json': '{not json',
  };
  const client = (handler) => ({ transport: { request: handler } });

  const ok = await loadLib.loadWorkCards(
    client(async (method, path) => {
      if (path.startsWith('/api/files/tree')) return tree(['w_1-ab', 'w_2-cd', 'not-a-work']);
      const target = decodeURIComponent(new URL(`http://x${path}`).searchParams.get('path') ?? '');
      if (files[target] === undefined)
        throw Object.assign(new Error('文件不存在'), { status: 404 });
      return { path: target, content: files[target], hash: 'h' };
    }),
  );
  assert.equal(ok.error, null);
  assert.equal(ok.cards.length, 1, 'a directory without a readable work.json is not a work');
  assert.equal(ok.cards[0].slug, 'w_1-ab');
  assert.equal(ok.cards[0].chaptersDone, 1);

  // 第一次用这个 daemon：`nini-works/` 不存在 → 空态，不是故障。
  const missing = await loadLib.loadWorkCards(
    client(async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    }),
  );
  assert.deepEqual(missing, { cards: [], error: null });

  // 网络 / 403：必须把原因交出去，让首页说「读不到」而不是「没有作品」。
  const broken = await loadLib.loadWorkCards(
    client(async () => {
      throw new Error('relay 断开');
    }),
  );
  assert.deepEqual(broken.cards, []);
  assert.match(broken.error, /relay 断开/);
});

test('creating a work writes the three contract files, nothing else', async () => {
  const writes = [];
  const client = {
    transport: {
      async request(method, path, body) {
        if (method === 'PUT' && path === '/api/files/content') {
          writes.push({ path: body.path, content: body.content });
          return { hash: 'h' };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  };
  const created = await loadLib.createWorkOnDaemon(client, {
    workspace: '/Users/example/demo/nini-app',
    title: '雾港手记',
    form: 'storyboard',
    units: 3,
    now: () => new Date('2026-12-13T10:00:00Z'),
    slug: 'w_test-雾港手记',
  });
  assert.equal(created.slug, 'w_test-雾港手记');
  assert.equal(created.dir, '/Users/example/demo/nini-app/nini-works/w_test-雾港手记');
  assert.deepEqual(
    writes.map((row) => row.path.split('/').slice(-1)[0]),
    ['work.json', 'meta.json', 'CONTRACT.md'],
    'exactly the three contract files (work.json / meta.json / CONTRACT.md)',
  );
  for (const row of writes) {
    assert.ok(
      row.path.startsWith('nini-works/w_test-雾港手记/'),
      `outside the work dir: ${row.path}`,
    );
  }
  const work = JSON.parse(writes[0].content);
  assert.equal(work.form, 'storyboard');
  assert.equal(work.chapters.length, 3, 'one planned chapter per unit, and no more');
  assert.deepEqual(work.chapters[0], { index: 1, file: 'chapters/ch-01.md', status: 'planned' });
  const meta = JSON.parse(writes[1].content);
  assert.equal(meta.slug, 'w_test-雾港手记');
  assert.equal(meta.cover, null);
  assert.deepEqual(meta.tokens, { input: 0, output: 0, reasoning: 0, total: 0 });
  assert.match(writes[2].content, /创作契约/);
  assert.match(writes[2].content, /一个回合只写一章/);

  // slug 生成：可读、能过 assertSlug、每次不同（重试要复用同一个 slug，所以由调用方收）。
  const slug = loadLib.makeSlug('雨夜书店', () => 0.42);
  assert.match(slug, /^w_[0-9a-z]{4}-雨夜书店$/);
  assert.ok(loadLib.makeSlug('a/b\\c').indexOf('/') === -1);
});

/* ------------------------------------------------------------- one turn */

test('one chapter = one prompt, and the guard refuses a two-chapter prompt', async () => {
  const work = makeWork(12);
  const chapter = work.chapters[4];

  const text = turnLib.buildTurnPrompt(work, 'chapter', chapter);
  assert.deepEqual(creative.chapterMarkers(text), [5], 'exactly one marker, for this chapter');
  turnLib.assertSingleTurnPrompt(text, 'chapter', chapter);

  // 多章 prompt：守卫先拒，transport.prompt 一次都不会被调用。
  const multi = `${creative.chapterMarker(5)}\n${creative.chapterMarker(6)}`;
  assert.throws(
    () => turnLib.assertSingleTurnPrompt(multi, 'chapter', chapter),
    (error) => error.code === 'prompt_multi_chapter',
  );

  const fake = fakeTransport();
  const turn = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter,
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date('2026-12-13T10:00:00Z'),
  });
  const first = await turn.submit();
  assert.equal(first.ok, true);
  assert.equal(fake.calls.prompts.length, 1, 'one turn = one prompt');
  assert.equal(fake.calls.prompts[0].sessionId, 'ses_creation_1');
  assert.deepEqual(creative.chapterMarkers(fake.calls.prompts[0].text), [5]);
  assert.equal(fake.calls.created.length, 1);
  assert.equal(
    fake.calls.created[0].cwd,
    '/tmp/ws/nini-works/w_1-ab',
    'the session is bound to the work dir',
  );
  assert.equal(turn.snapshot.promptCalls, 1);
  assert.equal(turn.snapshot.phase, 'running');

  // 控制器真的在 submit 里过闸：把一段**两章**的 prompt 塞进去，一个请求都不许发。
  const leaky = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter,
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date(),
    buildPrompt: () => `${creative.chapterMarker(5)}\n${creative.chapterMarker(6)}`,
  });
  const rejected = await leaky.submit();
  assert.equal(rejected.ok, false, 'a two-chapter prompt never reaches the transport');
  assert.equal(rejected.error.code, 'prompt_multi_chapter');
  assert.equal(leaky.snapshot.phase, 'failed');
  assert.equal(fake.calls.prompts.length, 1, 'still exactly the one prompt from the good turn');
  assert.equal(fake.calls.created.length, 1, 'nothing is created for a rejected prompt');

  // 点第二下：同一个 turn 不再发 prompt。
  const second = await turn.submit();
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'prompt_already_sent');
  assert.equal(fake.calls.prompts.length, 1);

  // 大纲 turn 走另一段 prompt，并且**不许**带任何章号 marker。
  const outline = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'outline',
    workDir: '/tmp/ws/nini-works/w_1-ab',
    sessionId: 'ses_creation_1',
    now: () => new Date(),
  });
  assert.ok((await outline.submit()).ok);
  assert.deepEqual(creative.chapterMarkers(fake.calls.prompts[1].text), []);
  assert.equal(fake.calls.created.length, 1, 'an existing session is reused, not re-created');
  assert.throws(
    () => turnLib.assertSingleTurnPrompt('[[nini:chapter:1]]', 'outline', null),
    (error) => error.code === 'prompt_multi_chapter',
    'the outline turn refuses chapter markers too',
  );
});

/* -------------------------------------------------------------- cancel */

test('cancel really aborts the turn — once, and never after the prompt', async () => {
  const work = makeWork(12);
  const fake = fakeTransport();
  const turn = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter: work.chapters[4],
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date(),
  });

  await turn.submit();
  await turn.cancel();
  assert.deepEqual(fake.calls.aborts, [{ sessionId: 'ses_creation_1' }], 'abort hits the session');
  assert.equal(turn.snapshot.phase, 'stopped');
  assert.equal(turn.snapshot.stopReason, 'user');
  assert.equal(fake.calls.prompts.length, 1, 'stopping does not re-prompt');

  // 幂等：再点一次停止，不再发 abort。
  await turn.cancel();
  assert.equal(fake.calls.aborts.length, 1, 'cancel is idempotent');
  // 停止后不能借「继续」偷发第二个 prompt。
  const after = await turn.submit();
  assert.equal(after.ok, false);
  assert.equal(fake.calls.prompts.length, 1);
});

test('cancel while the session is still opening: abort on arrival, prompt never sent', async () => {
  const work = makeWork(12);
  const fake = fakeTransport({ gateSession: true });
  const turn = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter: work.chapters[4],
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date(),
  });

  const pending = turn.submit();
  await tick();
  assert.equal(fake.calls.created.length, 1, 'the session request went out');
  assert.equal(fake.calls.prompts.length, 0);

  await turn.cancel();
  assert.equal(fake.calls.aborts.length, 0, 'nothing to abort before the session exists');

  fake.release();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(fake.calls.prompts.length, 0, 'a stopped turn never sends its prompt');
  assert.deepEqual(
    fake.calls.aborts,
    [{ sessionId: 'ses_creation_1' }],
    'the session is aborted as soon as it exists',
  );
  assert.equal(turn.snapshot.phase, 'stopped');
});

/**
 * T884 — abort 的答复是诊断，不是 error。
 *
 * `aborted: false` 只说明「这一轮已经结束，没东西可停」，abort 请求失败也只是断线；
 * 两者都不该让「已停止」变成「这一章失败了」（T820 的内容优先：终态由文件决定）。
 */
test('a failed abort is a diagnostic: the turn still stops, and no error is recorded', async () => {
  const work = makeWork(3);
  const fake = fakeTransport();
  fake.transport.abort = async () => {
    throw new Error('socket closed');
  };
  const turn = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter: work.chapters[0],
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date(),
  });

  await turn.submit();
  await turn.cancel();
  assert.equal(
    turn.snapshot.phase,
    'stopped',
    'a dead connection does not leave the UI stuck in stopping',
  );
  assert.equal(turn.snapshot.error, null, 'abort failures are not chapter failures');
  assert.equal(turn.snapshot.abortReport.aborted, null);
  assert.equal(
    turn.snapshot.abortReport.error.message,
    'socket closed',
    'the reason is kept as a diagnostic',
  );
});

test('aborted: false is recorded as a diagnostic and never turns the chapter into a failure', async () => {
  const work = makeWork(3);
  const fake = fakeTransport();
  fake.transport.abort = async (input) => {
    fake.calls.aborts.push(input);
    return { aborted: false };
  };
  const turn = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter: work.chapters[0],
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date(),
  });

  await turn.submit();
  await turn.cancel();
  assert.equal(turn.snapshot.phase, 'stopped');
  assert.equal(turn.snapshot.error, null);
  assert.equal(
    turn.snapshot.abortReport.aborted,
    false,
    'too late to abort says nothing about the chapter',
  );
});

test('cancel before submit sends nothing at all', async () => {
  const work = makeWork(3);
  const fake = fakeTransport();
  const turn = turnLib.createCreationTurn({
    transport: fake.transport,
    work,
    kind: 'chapter',
    chapter: work.chapters[0],
    workDir: '/tmp/ws/nini-works/w_1-ab',
    now: () => new Date(),
  });
  await turn.cancel();
  assert.equal(turn.snapshot.phase, 'stopped');
  const result = await turn.submit();
  assert.equal(result.ok, false);
  assert.deepEqual(fake.calls, { created: [], prompts: [], aborts: [], reads: [], writes: [] });
});

/* ---------------------------------------------------------------- usage */

test('usage comes from console-log records, or it says it could not get them', () => {
  assert.equal(usageLib.sumUsage([]), null);
  assert.equal(usageLib.usageFromConsoleLog({ items: [] }), null);
  assert.equal(usageLib.usageFromConsoleLog(undefined), null);

  // 老 provider：有调用、没有 usage 上报 → 仍然是「没拿到」，不是 0。
  const silent = usageLib.sumUsage([{ usage: { input: 0, output: 0, cached: 0, reasoning: 0 } }]);
  assert.equal(silent, null);

  const usage = usageLib.sumUsage([
    { usage: { input: 30_000, output: 700, cached: 0, reasoning: 0 } },
    { usage: { input: 1_200, output: 300, cached: 0, reasoning: 40 } },
  ]);
  assert.deepEqual(usage, {
    calls: 2,
    input: 31_200,
    output: 1_000,
    reasoning: 40,
    cached: 0,
    total: 32_240,
  });

  const html = renderToStaticMarkup(
    createElement(CreationRun, {
      title: '雨夜书店',
      kind: 'chapter',
      chapter: 5,
      chaptersDone: 4,
      chaptersTotal: 12,
      phase: 'running',
      usage: null,
      spentTokens: 0,
      error: null,
      onStop: () => {},
      onNext: () => {},
      onClose: () => {},
    }),
  );
  assert.match(html, /data-testid="creation-usage-missing"/);
  assert.ok(html.includes(t('creation.usage.missing')), 'unknown usage says so');
  assert.doesNotMatch(html, /[¥￥]/);
});

/* --------------------------------------------------------------- export */

test('the export bundle is manifest + every file, with the AI label and no money', () => {
  const bundle = exportLib.buildExportBundle({
    slug: 'w_1-雨夜书店',
    title: '雨夜书店',
    form: 'novel',
    chapters: [
      { index: 2, path: 'chapters/ch-02.md', text: '第二章的正文。\n' },
      { index: 1, path: 'chapters/ch-01.md', text: '第一章的正文。\n' },
    ],
    usage: { calls: 38, input: 412_000, output: 12_400 },
    exportedAt: '2026-12-13T10:00:00.000Z',
  });

  assert.equal(bundle.files.length, 2);
  assert.deepEqual(
    bundle.files.map((file) => file.path),
    ['chapters/ch-01.md', 'chapters/ch-02.md'],
    'chapters are ordered by index, not by arrival',
  );
  const manifest = bundle.manifest;
  assert.equal(manifest.schema, 'nini.export/1');
  assert.equal(manifest.ai_generated, true, 'the AI label is hard-coded, not a setting');
  assert.equal(manifest.chapters, 2);
  assert.deepEqual(
    manifest.files.map((file) => [file.path, file.kind]),
    [
      ['manifest.json', 'manifest'],
      ['chapters/ch-01.md', 'chapter'],
      ['chapters/ch-02.md', 'chapter'],
    ],
    'the manifest lists itself and every chapter',
  );
  assert.equal(
    manifest.total_bytes,
    bundle.files[0].bytes + bundle.files[1].bytes,
    'total_bytes is real UTF-8 bytes',
  );
  assert.equal(manifest.files[0].bytes, exportLib.utf8Bytes(exportLib.manifestText(bundle)));

  // 下载计划：清单 + 每个文件，文件名带作品前缀（浏览器下载目录是平的）。
  const plan = exportLib.downloadPlan(bundle);
  assert.deepEqual(
    plan.map((file) => file.name),
    ['雨夜书店-manifest.json', '雨夜书店-ch-01.md', '雨夜书店-ch-02.md'],
  );
  const manifestAgain = JSON.parse(plan[0].text);
  assert.equal(manifestAgain.files.length, 3);
  assert.ok(
    plan[1].text.includes('第一章的正文。'),
    'the chapter download is the chapter text itself',
  );

  // 复制全文：一份可以直接贴走的 Markdown，首行就是 AI 标注。
  const full = exportLib.fullMarkdown(bundle);
  assert.match(full, /AI 辅助生成/);
  assert.ok(full.includes('第一章的正文。') && full.includes('第二章的正文。'));

  // 变现不入 v1：清单里没有价格 / 金额 / 订单字段，界面里没有货币符号。
  const serialized = JSON.stringify(manifest).toLowerCase();
  for (const banned of ['price', 'amount', 'currency', 'order', 'payment', 'pricing']) {
    assert.equal(serialized.includes(`"${banned}"`), false, `manifest must not carry ${banned}`);
  }
  assert.doesNotMatch(plan.map((file) => file.text).join('\n'), /[¥￥]/);
});

/* ------------------------------------------------- media degradation */

test('no files.raw = filename + size + 「此服务不支持预览」, never a broken image', () => {
  const capsOff = { canPreview: false, canGenerate: false };
  const plain = renderToStaticMarkup(
    createElement(CreationMedia, {
      artifact: { kind: 'image', path: 'nini-works/w_1-ab/assets/cover.png', size: 24_812 },
      caps: capsOff,
      src: null,
      hasRoute: false,
    }),
  );
  assert.match(plain, /data-testid="creation-media-fallback"/);
  assert.ok(plain.includes('cover.png'), 'the file name is still shown');
  assert.ok(plain.includes('24 KB'), 'the size is still shown');
  assert.ok(plain.includes(t('media.preview.unsupported')), 'the reason is explicit');
  assert.doesNotMatch(plain, /<img/, 'no broken <img> when the service cannot serve bytes');

  const capsOn = { canPreview: true, canGenerate: false };
  const preview = renderToStaticMarkup(
    createElement(CreationMedia, {
      artifact: { kind: 'image', path: 'nini-works/w_1-ab/assets/cover.png', size: 24_812 },
      caps: capsOn,
      src: 'https://daemon/api/files/raw?path=nini-works%2Fw_1-ab%2Fassets%2Fcover.png&token=t',
      hasRoute: true,
    }),
  );
  assert.match(preview, /data-testid="creation-media"/);
  assert.match(preview, /<img/);
  assert.match(preview, /\/api\/files\/raw\?path=/);

  // 路径不安全（穿越 / 绝对路径）→ 拼不出 URL，走降级而不是坏图。
  assert.equal(mediaLib.safeMediaPath('../etc/passwd'), null);
  assert.equal(mediaLib.safeMediaPath('/etc/passwd'), null);
  assert.equal(mediaLib.safeMediaPath('https://evil/x.png'), null);
});

/* ---------------------------------------------------------------- screens */

test('home renders the works, the segments with counts, and an empty state', () => {
  const active = makeCard('w_x7k2-雨夜书店');
  const done = works.parseWorkCard({
    slug: 'w_2-周报模板包',
    workText: JSON.stringify({ ...makeWork(3), title: '周报模板包', form: 'template-pack' }),
    metaText: JSON.stringify(makeMeta('w_2-周报模板包', { title: '周报模板包', chapters_done: 3 })),
  });

  const html = renderToStaticMarkup(
    createElement(CreationHome, {
      cards: [active, done],
      segment: 'all',
      notice: null,
      onSegment: () => {},
      onOpen: () => {},
      onContinue: () => {},
      onNew: () => {},
    }),
  );
  assert.match(html, /data-testid="creation-home"/);
  assert.match(html, /data-testid="creation-work-w_x7k2-雨夜书店"/);
  assert.match(html, /data-testid="creation-work-w_2-周报模板包"/);
  assert.match(html, /data-testid="creation-segment-active"/);
  assert.equal(
    (html.match(/class="cr-segment-count"/g) ?? []).length,
    3,
    'every segment shows a count',
  );
  assert.ok(html.includes('第 4/12 章'), 'the progress is the real chapter list');
  assert.ok(html.includes('424k'), 'the token count is the real one from meta.json');
  assert.ok(html.includes('模板包'), 'the form label is the contract form');
  assert.match(html, /data-testid="creation-new"/, 'the new-work entry is there');
  assert.doesNotMatch(html, /[¥￥]/);

  const empty = renderToStaticMarkup(
    createElement(CreationHome, {
      cards: [],
      segment: 'all',
      notice: null,
      onSegment: () => {},
      onOpen: () => {},
      onContinue: () => {},
      onNew: () => {},
    }),
  );
  assert.match(empty, /data-testid="creation-empty"/);
  assert.ok(empty.includes(t('creation.home.emptyTitle')));
  assert.ok(empty.includes('◇'));
  assert.match(empty, /data-testid="creation-new"/);

  // 「读不到作品目录」是故障，不能长得像「还没有作品」。
  const broken = renderToStaticMarkup(
    createElement(CreationHome, {
      cards: [],
      segment: 'all',
      notice: t('creation.home.readError', { reason: 'relay 断开' }),
      onSegment: () => {},
      onOpen: () => {},
      onContinue: () => {},
      onNew: () => {},
    }),
  );
  assert.match(broken, /data-testid="creation-notice"/);
  assert.ok(broken.includes('relay 断开'), 'the reason is shown, not swallowed');
  assert.ok(broken.includes('不是「没有作品」'), 'the empty state is explicitly disclaimed');
});

test('new-work lists exactly the four contract forms and says what a missing generator means', () => {
  const draft = { title: '雨夜书店', form: 'novel', length: 'medium', brief: '雨夜' };
  const html = renderToStaticMarkup(
    createElement(CreationNew, {
      draft,
      mediaReady: false,
      canStart: true,
      blockedReason: null,
      busy: false,
      error: null,
      onChange: () => {},
      onCancel: () => {},
      onStart: () => {},
    }),
  );
  for (const form of creative.WORK_FORMS) {
    assert.ok(html.includes(`data-testid="creation-form-${form}"`), `missing form ${form}`);
  }
  assert.equal(
    (html.match(/data-testid="creation-form-/g) ?? []).length,
    4,
    'no fifth form is invented',
  );
  assert.ok(
    html.includes(t('creation.new.mediaMissing')),
    'a missing generator is stated, not hidden',
  );
  assert.match(html, /data-testid="creation-length-medium"/);
  assert.match(html, /data-testid="creation-start"/);

  const blocked = renderToStaticMarkup(
    createElement(CreationNew, {
      draft,
      mediaReady: true,
      canStart: false,
      blockedReason: t('creation.new.needConnection'),
      busy: false,
      error: null,
      onChange: () => {},
      onCancel: () => {},
      onStart: () => {},
    }),
  );
  assert.match(blocked, /data-testid="creation-blocked"/);
  assert.match(blocked, /disabled=""/, 'the start button is disabled without a daemon');
  assert.ok(blocked.includes(t('creation.new.mediaReady')));
});

test('the running screen says 已停止 · N tokens · chapters kept — never 未产生费用', () => {
  const base = {
    title: '雨夜书店',
    kind: 'chapter',
    chapter: 5,
    chaptersDone: 4,
    chaptersTotal: 12,
    spentTokens: 424_400,
    error: null,
    onStop: () => {},
    onNext: () => {},
    onClose: () => {},
  };

  const running = renderToStaticMarkup(
    createElement(CreationRun, { ...base, phase: 'running', usage: null }),
  );
  assert.match(running, /data-testid="creation-run-stop"/);
  assert.match(
    running,
    /data-testid="creation-run-next"[^>]*disabled=""/,
    'no second prompt while running',
  );
  assert.ok(running.includes(t('creation.run.stateRunning')));

  const stopped = renderToStaticMarkup(
    createElement(CreationRun, {
      ...base,
      phase: 'stopped',
      usage: { calls: 38, input: 412_000, output: 12_400, reasoning: 0, cached: 0, total: 424_400 },
    }),
  );
  assert.match(stopped, /data-testid="creation-stopped"/);
  assert.ok(stopped.includes('已停止'), 'the heading stays 已停止');
  assert.ok(stopped.includes('424k'), 'the token count is the measured total');
  assert.ok(stopped.includes('已生成的章节保留'), 'finished chapters are kept');
  assert.equal(stopped.includes('未产生费用'), false, 'abort does not refund tokens');
  assert.doesNotMatch(stopped, /[¥￥]/);
  assert.match(stopped, /data-testid="creation-run-next"/);
  assert.doesNotMatch(
    stopped,
    /data-testid="creation-run-next"[^>]*disabled=""/,
    'continue is enabled when idle',
  );
});

test('the work detail has text / assets / deliver, and never a fake version tab', () => {
  const work = makeWork(2);
  const card = makeCard('w_1-ab');
  const base = {
    card,
    work,
    meta: makeMeta('w_1-ab', { chapters_done: 2 }),
    metaError: null,
    chapter: null,
    assets: [],
    caps: { canPreview: false, canGenerate: false },
    origin: null,
    usage: null,
    exportNote: null,
    exportBusy: false,
    onTab: () => {},
    onBack: () => {},
    onChapter: () => {},
    onContinue: () => {},
    onExport: () => {},
    onCopyAll: () => {},
  };

  const text = renderToStaticMarkup(createElement(CreationWork, { ...base, tab: 'text' }));
  assert.match(text, /data-testid="creation-chapter-1"/);
  assert.match(text, /data-testid="creation-chapter-2"/);
  assert.match(text, /data-testid="creation-tab-text"/);
  assert.equal(
    (text.match(/data-testid="creation-tab-/g) ?? []).length,
    3,
    'three sections, not four',
  );
  assert.equal(text.includes(t('creation.work.tab.assets')), true);
  assert.equal((text.match(/role="tab"/g) ?? []).length, 3, 'three tabs, no phantom version tab');

  const assets = renderToStaticMarkup(createElement(CreationWork, { ...base, tab: 'assets' }));
  assert.match(assets, /data-testid="creation-assets-empty"/);

  const deliver = renderToStaticMarkup(createElement(CreationWork, { ...base, tab: 'deliver' }));
  assert.match(deliver, /data-testid="creation-export"/);
  assert.match(deliver, /data-testid="creation-copy-all"/);
  assert.match(deliver, /data-testid="creation-usage-missing"/);
  assert.ok(deliver.includes(t('creation.work.aiLabel')));
  assert.doesNotMatch(deliver, /[¥￥]/);

  // 能力位缺席 + 有素材 → 降级到文件名那一条。
  const degraded = renderToStaticMarkup(
    createElement(CreationWork, {
      ...base,
      tab: 'assets',
      assets: [{ kind: 'cover', path: 'nini-works/w_1-ab/assets/cover.png', bytes: 24_812 }],
    }),
  );
  assert.match(degraded, /data-testid="creation-media-fallback"/);
  assert.ok(degraded.includes('cover.png'));
});

/* ------------------------------------------------------ deep link & chrome */

test('?tab=creation deep link works, and a wide window never renders the pane', () => {
  assert.equal(bottom.tabFromQuery('?tab=creation'), 'creation');
  assert.equal(bottom.tabFromQuery('?mock=1&tab=creation'), 'creation');
  assert.equal(bottom.tabFromQuery('?tab=nope'), 'chat');
  assert.equal(bottom.effectiveTab('creation', true), 'creation');
  for (const id of ['chat', 'entertainment', 'creation']) {
    assert.equal(bottom.effectiveTab(id, false), 'chat', 'wide windows are pinned to 对话');
  }

  const layout = read('components/AppLayout.tsx');
  assert.match(layout, /tabFromQuery\(window\.location\.search\)/, 'the tab reads the query once');
  assert.match(layout, /isNarrow && activeTab === 'creation'/, 'the pane is gated on narrow');
  assert.match(layout, /isNarrow && creationMounted &&/, 'nothing renders on a wide window');
  assert.match(
    layout,
    /<CreationPane active=\{creationActive\} onScreenChange=\{setCreationScreen\} \/>/,
  );
  assert.match(layout, /showsNarrowChrome\([\s\S]*creationScreen,/);
  assert.doesNotMatch(layout, /tab-blank/, 'the skeleton pane is gone');
  assert.equal(bottom.blankPane, undefined, 'the blank pane API is gone');
});

test('creation home is a list page; new / running / detail fold the narrow chrome', () => {
  assert.equal(shell.showsNarrowChrome('chat', 'list', 'creation'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'creation', 'home', 'home'), true);
  for (const screen of ['new', 'run', 'work']) {
    assert.equal(
      shell.showsNarrowChrome('chat', 'chat', 'creation', 'home', screen),
      false,
      `${screen} is a detail page`,
    );
  }
  // 娱乐 tab 的行为没有被这次改动挪动。
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'entertainment', 'home'), true);
  assert.equal(shell.showsNarrowChrome('chat', 'chat', 'entertainment', 'run'), false);
});

/* ------------------------------------------------------------------- CSS */

test('narrow CSS keeps the creation pane inside 390px', () => {
  const css = read('index.css');
  assert.match(css, /\.creation-host \{\n {2}display: none;\n\}/, 'no pane on a wide window');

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
  const block = blocks.find((body) => /\.cr-page\s*\{/.test(body));
  assert.ok(block, 'creation styles must live in a @media (max-width: 900px) block');
  assert.match(block, /\.cr-page\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(block, /\.cr-scroll\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(block, /\.cr-row\s*\{[^}]*min-width:\s*0/);
  assert.match(block, /\.cr-row-title\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.ok(!css.includes('@media (min-width: 901px) and'), 'no desktop override needed');
});

/* -------------------------------------------------- red lines & contract */

test('no agent code runs in the browser and no money control exists anywhere', () => {
  const files = [
    'lib/creation/shared.ts',
    'lib/creation/works.ts',
    'lib/creation/turn.ts',
    'lib/creation/usage.ts',
    'lib/creation/export.ts',
    'lib/creation/load.ts',
    'lib/creation/web.ts',
    'components/CreationPane.tsx',
    'components/CreationHome.tsx',
    'components/CreationNew.tsx',
    'components/CreationRun.tsx',
    'components/CreationWork.tsx',
    'components/CreationMedia.tsx',
  ];
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /\beval\s*\(/, `${file} must not eval agent output`);
    assert.doesNotMatch(source, /new Function\s*\(/, `${file} must not compile agent output`);
    assert.doesNotMatch(source, /dangerouslySetInnerHTML/, `${file} must not inject HTML`);
    assert.doesNotMatch(source, /[¥￥]/, `${file} must not print money`);
    assert.doesNotMatch(
      source,
      /\b(pricing|amount|checkout|orderId|order_id|payment|bounty)\b/,
      `${file} must not grow a money path`,
    );
  }
  // 作品格式只有一份：Web 不自己拼 work.json / 目录。
  const shared = read('lib/creation/shared.ts');
  assert.match(shared, /export \* from '@nini\/creative'/, 'the contract is imported, not copied');
});

test('every creation copy key is bilingual, money-free, and keeps the honest wording', () => {
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('creation.'));
  assert.ok(keys.length >= 60, `expected the T775 copy table, got ${keys.length}`);
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
    assert.doesNotMatch(entry.zh, /[¥￥]/, `${key} mentions money`);
    assert.doesNotMatch(entry.en, /[¥￥]/, `${key} mentions money`);
  }
  assert.match(MESSAGES['creation.usage.missing'].zh, /未获取到用量/);
  assert.match(MESSAGES['creation.run.stopped'].zh, /已停止/);
  assert.match(MESSAGES['creation.run.stopped'].zh, /已生成的章节保留/);
  assert.equal(MESSAGES['creation.run.stopped'].zh.includes('未产生费用'), false);
  assert.equal(
    MESSAGES['creation.new.mediaMissing'].zh.includes('不会生成'),
    true,
    'a missing generator is reported as "will not produce", not as a failure',
  );
  assert.equal(
    MESSAGES['creation.empty.title'],
    undefined,
    'the "coming soon" skeleton copy is gone',
  );
});
