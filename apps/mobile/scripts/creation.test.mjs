#!/usr/bin/env node
/**
 * T774 — 创作 v1：模板 / 估算 / 作品目录 / 一章一回合 / 取消 / 用量 / 导出。
 *
 *   node apps/mobile/scripts/creation.test.mjs
 *
 * Nothing here needs a device, a daemon or a model. Everything under test is
 * plain TypeScript compiled with the workspace `tsc`, exactly like the
 * entertainment suite:
 *
 *   packages/nini-creative/src/*       the runtime (imported, never edited)
 *   apps/mobile/src/creation/*.ts      templates / estimate / works / recent /
 *                                      transport / runner / export
 *
 * The contract this file pins down:
 *
 *   1. five forms on the picker, but only the three text forms are creatable —
 *      music / image say 「本机未配置…生成器」 instead of faking a run;
 *   2. the pre-flight estimate is calls × chars and a token range — never money
 *      (the daemon has no price field, so any ¥ would be invented);
 *   3. the runner sends **nothing** before `confirm()`; that gate is the only
 *      way into the pipeline;
 *   4. one chapter per turn: every prompt carries exactly one chapter marker,
 *      and a two-marker prompt is refused by `assertSingleChapterPrompt`;
 *   5. cancel keeps the chapters already on disk and the next run starts at the
 *      first chapter that has no content;
 *   6. usage is the real console-log/`tokens()` numbers, else 「未获取到用量」;
 *   7. a missing capability bit degrades (no request, no fake) instead of
 *      pretending the daemon can preview bytes or generate media;
 *   8. export degrades to 「复制全文 + 逐个文件路径」 (no `expo-sharing`
 *      dependency may appear) and never claims 「已发布 / 已上架」.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-creation-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const entries = [
  'apps/mobile/src/i18n.ts',
  'apps/mobile/src/creation/templates.ts',
  'apps/mobile/src/creation/estimate.ts',
  'apps/mobile/src/creation/works.ts',
  'apps/mobile/src/creation/recent.ts',
  'apps/mobile/src/creation/transport.ts',
  'apps/mobile/src/creation/runner.ts',
  'apps/mobile/src/creation/export.ts',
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
      paths: { '@nini/creative': ['packages/nini-creative/src/index.ts'] },
    },
    files: [
      ...entries.map((entry) => path.join(repoRoot, entry)),
      path.join(repoRoot, 'packages/nini-creative/src/index.ts'),
    ],
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

// One resolution shim: `@nini/creative` is consumed from source (the lockfile
// is frozen, same as `@nini/game-runtime`).
const shimRoot = path.join(outDir, 'node_modules/@nini/creative');
execFileSync('mkdir', ['-p', shimRoot]);
writeFileSync(
  path.join(shimRoot, 'package.json'),
  JSON.stringify({ name: '@nini/creative', main: 'index.js' }),
);
writeFileSync(
  path.join(shimRoot, 'index.js'),
  `module.exports = require(${JSON.stringify(path.join(outDir, 'packages/nini-creative/src/index.js'))});\n`,
);

const importOut = (relative) => import(pathToFileURL(path.join(outDir, relative)).href);

const creative = await importOut('packages/nini-creative/src/index.js');
const templates = await importOut('apps/mobile/src/creation/templates.js');
const estimate = await importOut('apps/mobile/src/creation/estimate.js');
const works = await importOut('apps/mobile/src/creation/works.js');
const recent = await importOut('apps/mobile/src/creation/recent.js');
const transportModule = await importOut('apps/mobile/src/creation/transport.js');
const runnerModule = await importOut('apps/mobile/src/creation/runner.js');
const exportModule = await importOut('apps/mobile/src/creation/export.js');
const i18n = await importOut('apps/mobile/src/i18n.js');

const NOW = new Date('2026-12-13T08:00:00.000Z');
const now = () => NOW;

/* --------------------------------------------------------------- templates */

test('five forms: three text forms to create, two media forms that need a generator', () => {
  assert.equal(templates.TEMPLATES.length, 5);
  assert.deepEqual(
    templates.TEMPLATES.map((template) => template.form),
    ['novel', 'podcast-script', 'storyboard', 'image', 'music'],
  );

  const none = [];
  const novel = templates.templateOf('novel');
  assert.equal(templates.formAvailability(novel, none).creatable, true);
  assert.equal(templates.formAvailability(novel, none).reasonKey, null);

  // Music has no generator on this machine: the picker says so and offers no
  // run — a made-up audio file would be a lie, not a degradation.
  const music = templates.formAvailability(templates.templateOf('music'), none);
  assert.equal(music.creatable, false);
  assert.equal(music.available, false);
  assert.match(i18n.t(music.reasonKey), /未配置音乐生成器/);

  const image = templates.formAvailability(templates.templateOf('image'), none);
  assert.equal(image.creatable, false);
  assert.match(i18n.t(image.reasonKey), /未配置图片生成器/);

  // A configured generator flips the availability, but the form stays a media
  // form: v1 does not create media works from the phone (§3.6 L1 is daemon-side).
  const withMusic = templates.formAvailability(templates.templateOf('music'), [
    {
      id: 'music-user-01',
      kind: 'music',
      label: 'music',
      available: true,
      reason: null,
      output_ext: '.wav',
    },
  ]);
  assert.equal(withMusic.available, true);
  assert.equal(withMusic.creatable, false);

  for (const template of templates.TEMPLATES) {
    assert.ok(template.labelKey.startsWith('creation.form.'));
    assert.ok(i18n.t(template.labelKey).length > 0);
    assert.ok(template.lengths.length >= 2, `${template.form} needs length options`);
  }
  // Only the three text forms map onto a `@nini/creative` work form.
  assert.deepEqual(
    templates.TEMPLATES.filter((template) => template.workForm !== null).map((t) => t.workForm),
    ['novel', 'podcast-script', 'storyboard'],
  );
});

/* ---------------------------------------------------------------- estimate */

test('the estimate is calls × chars and a ±40% token range — never money', () => {
  const plan = estimate.planCreation({ form: 'novel', lengthId: 'medium' });
  const template = templates.templateOf('novel');
  const medium = template.lengths.find((length) => length.id === 'medium');

  assert.equal(plan.units, medium.units);
  assert.equal(plan.calls, plan.units, 'one chapter = one turn = one call');
  assert.equal(plan.chars, plan.units * plan.charsPerUnit);
  assert.equal(
    plan.tokensIn,
    plan.units * estimate.DEFAULT_STEPS_PER_UNIT * estimate.IN_TOKENS_PER_STEP,
  );
  assert.equal(plan.tokensOut, Math.round(plan.chars / 4));
  assert.ok(plan.lowIn < plan.tokensIn && plan.tokensIn < plan.highIn);
  assert.ok(plan.lowOut < plan.tokensOut && plan.tokensOut < plan.highOut);
  assert.equal(plan.budgetTokens, plan.highIn + plan.highOut, 'the gate is the estimated ceiling');

  // Same shape for the other two forms, and no currency anywhere.
  for (const form of ['podcast-script', 'storyboard']) {
    const other = estimate.planCreation({ form, lengthId: 'short' });
    assert.ok(other.calls >= 1);
    assert.ok(other.chars > 0);
    assert.ok(other.tokensIn > 0 && other.tokensOut > 0);
  }
  const source = read('src/creation/estimate.ts');
  assert.ok(!source.includes('¥'), 'no currency symbol may appear in the cost model');
  assert.ok(!/price\s*[:=]\s*\d/.test(source));
  assert.match(estimate.formatTokens(1_500_000), /1\.5M/);
});

/* ------------------------------------------------------------------- works */

test('a slug is one safe path segment, and never collides on the clock', () => {
  const slug = works.slugFor('雨夜书店/上', NOW);
  assert.match(slug, /^[^/\\]+$/);
  assert.ok(!slug.includes('..'));
  assert.equal(slug.trim(), slug);
  assert.ok(slug.length <= 96);
  assert.doesNotThrow(() => creative.assertSlug(slug));
  assert.notEqual(
    works.slugFor('雨夜书店', NOW),
    works.slugFor('雨夜书店', new Date(NOW.getTime() + 1)),
  );
  assert.equal(works.slugFor('   ', NOW).length > 0, true, 'an empty title still gets a slug');
  assert.equal(
    works.relativeWorkPath('book', 'chapters/ch-01.md'),
    `nini-works/book/chapters/ch-01.md`,
  );
});

test('a work record comes back from work.json + meta.json, else null', async () => {
  const memory = memoryTransport();
  const created = await creative.createWork({
    transport: memory,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: ['雨夜来客'],
    chapters: [{ index: 1 }, { index: 2 }],
    budget: { tokens: 200_000 },
    now,
  });

  const record = works.parseWorkRecord({
    slug: 'book',
    workspace: '/ws',
    workText: memory.files.get('work.json'),
    metaText: memory.files.get('meta.json'),
  });
  assert.equal(record.title, '雨夜书店');
  assert.equal(record.form, 'novel');
  assert.equal(record.units, 2);
  assert.equal(record.chaptersDone, 0);
  assert.equal(record.tokens, 0);
  assert.equal(record.dir, created.dir);
  assert.equal(record.budgetTokens, 200_000);

  assert.equal(
    works.parseWorkRecord({ slug: 'book', workspace: '/ws', workText: '{oops', metaText: '{}' }),
    null,
    'unreadable files are null, never a half record',
  );
});

test('the chapter tree lists only chapter files, in order', () => {
  const rows = works.chapterRows([
    { name: 'work.json', path: 'nini-works/book/work.json', type: 'file', size: 10 },
    { name: 'chapters', path: 'nini-works/book/chapters', type: 'dir' },
    { name: 'ch-02.md', path: 'nini-works/book/chapters/ch-02.md', type: 'file', size: 20 },
    { name: 'ch-01.md', path: 'nini-works/book/chapters/ch-01.md', type: 'file', size: 30 },
    { name: 'notes.txt', path: 'nini-works/book/chapters/notes.txt', type: 'file', size: 5 },
  ]);
  assert.deepEqual(
    rows.map((row) => row.name),
    ['ch-01.md', 'ch-02.md'],
  );
  assert.equal(works.previewText('  # 第 1 章\n\n正文  ', 100), '# 第 1 章\n\n正文');
  assert.equal(works.previewText('x'.repeat(50), 10).length, 10);
});

/* ------------------------------------------------------------------ recent */

test('recent works live on the device, newest first, capped', async () => {
  const storage = memoryStorage();
  const store = recent.createRecentStore(storage, () => '2026-12-13T08:00:00.000Z');
  const base = {
    workspace: '/ws',
    form: 'novel',
    units: 3,
    chaptersDone: 0,
    tokens: 0,
  };
  await store.remember({ ...base, slug: 'a', title: 'A', updatedAt: '2026-12-13T07:00:00.000Z' });
  await store.remember({ ...base, slug: 'b', title: 'B', updatedAt: '2026-12-13T07:30:00.000Z' });
  await store.remember({ ...base, slug: 'a', title: 'A', updatedAt: '2026-12-13T07:45:00.000Z' });

  const rows = await store.read();
  assert.deepEqual(
    rows.map((row) => row.slug),
    ['a', 'b'],
    'same slug is replaced, not duplicated',
  );
  assert.equal(rows[0].updatedAt, '2026-12-13T07:45:00.000Z');

  await store.forget('a');
  assert.deepEqual(
    (await store.read()).map((row) => row.slug),
    ['b'],
  );

  // Junk in storage is not a crash: it degrades to "no recents".
  const broken = recent.createRecentStore({
    async getItem() {
      return '{not json';
    },
    async setItem() {},
    async removeItem() {},
  });
  assert.deepEqual(await broken.read(), []);
});

/* ------------------------------------------------------------------ runner */

function fakeTransport(options = {}) {
  const state = {
    files: new Map(Object.entries(options.files ?? {})),
    prompts: [],
    aborts: [],
    sessions: [],
    writePaths: [],
    tokens: { input: 0, output: 0, reasoning: 0 },
    perPrompt: options.perPrompt ?? { input: 300, output: 600, reasoning: 40 },
    failOnce: new Set(options.failOnce ?? []),
    onPrompt: options.onPrompt ?? null,
    written: [],
  };
  return {
    __state: state,
    get files() {
      return state.files;
    },
    get prompts() {
      return state.prompts;
    },
    get aborts() {
      return state.aborts;
    },
    get sessions() {
      return state.sessions;
    },
    async createSession({ cwd, title }) {
      const sessionId = `ses_${state.sessions.length + 1}`;
      state.sessions.push({ sessionId, cwd, title });
      return { sessionId };
    },
    async prompt({ sessionId, text }) {
      state.prompts.push(text);
      const index = chapterIndex(text);
      if (state.onPrompt) await state.onPrompt({ index, text, sessionId });
      if (state.failOnce.has(index)) {
        state.failOnce.delete(index);
        throw new Error(`chapter ${index} failed`);
      }
      state.tokens.input += state.perPrompt.input;
      state.tokens.output += state.perPrompt.output;
      state.tokens.reasoning += state.perPrompt.reasoning;
      if (index !== null) {
        const file = chapterPath(index);
        if (!state.files.has(file)) {
          state.files.set(
            file,
            `# 第 ${index} 章\n\n第 ${index} 章的正文。\n\n<!-- nini:chapter:end -->\n`,
          );
          state.written.push(file);
        }
      }
    },
    async abort({ sessionId }) {
      state.aborts.push(sessionId);
    },
    async readText({ path }) {
      if (!state.files.has(path)) {
        const error = new Error(`ENOENT ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      return state.files.get(path);
    },
    async writeText({ path, text }) {
      state.files.set(path, text);
      state.writePaths.push(path);
    },
    async listDir({ path: dir }) {
      const prefix = dir ? `${dir.replace(/\/+$/, '')}/` : '';
      const names = new Set();
      for (const key of state.files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf('/');
        names.add(slash === -1 ? rest : rest.slice(0, slash));
      }
      if (names.size === 0 && prefix !== '') throw new Error(`ENOENT ${dir}`);
      return [...names].map((name) => ({
        name,
        kind: state.files.has(`${prefix}${name}`) ? 'file' : 'dir',
      }));
    },
    async tokens() {
      return { ...state.tokens };
    },
  };
}

function chapterIndex(text) {
  const matches = [...text.matchAll(/\[\[nini:chapter:(\d+)\]\]/g)];
  return matches.length === 1 ? Number(matches[0][1]) : null;
}

function chapterPath(index) {
  return `chapters/ch-${String(index).padStart(2, '0')}.md`;
}

async function makeWork({ chapters = 3, transport = fakeTransport() } = {}) {
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: ['雨夜来客'],
    chapters: Array.from({ length: chapters }, (_, i) => ({ index: i + 1 })),
    budget: { tokens: 2_000_000 },
    now,
  });
  return transport;
}

function buildRunner(transport, overrides = {}) {
  return runnerModule.createCreationRunner({
    work: {
      workspace: '/ws',
      slug: 'book',
      title: '雨夜书店',
      form: 'novel',
      budgetTokens: 2_000_000,
      chapters: Array.from({ length: overrides.chapters ?? 3 }, (_, i) => ({
        index: i + 1,
        status: 'planned',
      })),
    },
    transport,
    now,
    readUsage: overrides.readUsage ?? (async () => null),
  });
}

test('the runner sends nothing before the confirmation', async () => {
  const transport = await makeWork();
  const runner = buildRunner(transport);

  // `useSyncExternalStore` compares with Object.is: the getter must hand back
  // the same object until something changes.
  assert.equal(runner.snapshot, runner.snapshot, 'the snapshot object is cached');
  const beforeConfirm = runner.snapshot;

  const early = await runner.start();
  assert.equal(early.ok, false);
  assert.equal(early.error, 'not_confirmed');
  assert.equal(transport.prompts.length, 0);
  assert.equal(transport.sessions.length, 0, 'not even a session');
  assert.equal(runner.snapshot.phase, 'idle');

  await runner.confirm();
  assert.notEqual(runner.snapshot, beforeConfirm, 'confirm() publishes a new object');
  const done = await runner.start();
  assert.equal(done.ok, true);
  assert.equal(transport.prompts.length, 3);
  assert.equal(runner.snapshot.phase, 'done');
  assert.equal(runner.snapshot.done, 3);
});

test('one chapter per turn: every prompt carries exactly one chapter marker', async () => {
  const transport = await makeWork({ chapters: 3 });
  const runner = buildRunner(transport);
  await runner.confirm();
  await runner.start();

  const markerSets = transport.prompts.map((prompt) =>
    [...prompt.matchAll(/\[\[nini:chapter:(\d+)\]\]/g)].map((match) => Number(match[1])),
  );
  assert.deepEqual(markerSets, [[1], [2], [3]], 'one prompt per chapter, in order');
  for (const prompt of transport.prompts) {
    assert.equal((prompt.match(/\[\[nini:chapter:/g) ?? []).length, 1);
    assert.equal((prompt.match(/只写第 \d+ 章/g) ?? []).length, 1);
  }

  // The runtime's guard is the reason this is checkable, not hopeful: a prompt
  // that names two chapters never reaches a transport.
  const work = creative.normalizeWork({
    title: '雨夜书店',
    form: 'novel',
    outline: [],
    chapters: [
      { index: 1, file: 'chapters/ch-01.md', status: 'planned' },
      { index: 2, file: 'chapters/ch-02.md', status: 'planned' },
    ],
  });
  const twoChapterPrompt = `${creative.buildChapterPrompt(work, work.chapters[0])}\n${creative.chapterMarker(2)}`;
  assert.throws(
    () => creative.assertSingleChapterPrompt(twoChapterPrompt, work.chapters[0]),
    (error) => error.code === 'prompt_multi_chapter',
  );

  // The UI layer owns exactly one pipeline call site and never prompts itself.
  const source = read('src/creation/runner.ts');
  assert.doesNotMatch(source, /transport\.prompt\(/);
  assert.match(source, /new CreativePipeline\(/);
});

test('cancel keeps the chapters already on disk and resumes at the next one', async () => {
  let release = null;
  const transport = await makeWork({
    chapters: 3,
    transport: fakeTransport({ onPrompt: null }),
  });
  transport.__state.onPrompt = async ({ index }) => {
    if (index === 2) {
      await new Promise((resolve) => {
        release = resolve;
      });
    }
  };
  const runner = buildRunner(transport);
  await runner.confirm();
  const running = runner.start();

  await until(() => transport.prompts.length === 2);
  await runner.pause();
  release?.();
  const outcome = await running;

  assert.equal(outcome.ok, true);
  assert.equal(runner.snapshot.phase, 'paused');
  assert.equal(transport.aborts.length, 1, 'abort reached the daemon session');

  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.ok(meta.cancelled_at, 'the stop is stamped, not hidden');
  assert.equal(transport.files.get('chapters/ch-01.md').includes('第 1 章'), true);
  const chapterOne = transport.files.get('chapters/ch-01.md');
  const workAfterCancel = JSON.parse(transport.files.get('work.json'));
  assert.equal(workAfterCancel.chapters[0].status, 'done');
  // T820: this fake lets the in-flight turn finish after `abort` (取消晚到手). The
  // chapter therefore lands, and the content — not `abort()`'s boolean — decides
  // that it is `done`. Marking it `failed` is what made the next run rewrite it.
  assert.equal(workAfterCancel.chapters[1].status, 'done');
  assert.equal(runner.snapshot.chapters[1].status, 'done');

  // Resuming starts at chapter 3 and never rewrites chapter 2.
  transport.__state.onPrompt = null;
  const resumed = await runner.start();
  assert.equal(resumed.ok, true);
  assert.equal(transport.prompts.length, 3, 'only chapter 3 is prompted again');
  assert.equal(chapterIndex(transport.prompts[2]), 3);
  assert.equal(transport.files.get('chapters/ch-01.md'), chapterOne, 'chapter 1 untouched');
  assert.equal(runner.snapshot.phase, 'done');
});

test('retry re-prompts only the chapter that failed', async () => {
  const transport = await makeWork({ chapters: 3, transport: fakeTransport() });
  transport.__state.failOnce.add(2);
  const runner = buildRunner(transport);
  await runner.confirm();
  await runner.start();

  assert.deepEqual(
    transport.prompts.map(chapterIndex),
    [1, 2, 3],
    'a failed chapter does not stop the rest of the book',
  );
  assert.equal(runner.snapshot.phase, 'failed');
  const failed = runner.snapshot.chapters.find((chapter) => chapter.index === 2);
  assert.equal(failed.status, 'failed');
  assert.equal(runner.snapshot.chapter, 2, 'the retry target is the failed chapter');

  await runner.start();
  assert.deepEqual(
    transport.prompts.slice(3).map(chapterIndex),
    [2],
    'retry touches chapter 2 only — 1 and 3 are already on disk',
  );
  assert.equal(runner.snapshot.phase, 'done');
});

test('usage is the real numbers, otherwise 「未获取到用量」', async () => {
  const transport = await makeWork({ chapters: 1, transport: fakeTransport() });
  const blind = buildRunner(transport, { chapters: 1 });
  await blind.confirm();
  await blind.start();
  assert.equal(blind.snapshot.usage, null, 'no console-log = unknown, never zero');
  assert.match(i18n.t(runnerModule.usageTextKey(blind.snapshot.usage)), /未获取到用量/);

  const seen = { input: 1200, output: 340, cached: 600, reasoning: 0 };
  // A fresh work: the chapter has to actually run for a `chapter:done` to pull
  // usage (a resume never re-prompts a chapter that is already on disk).
  const usageTransport = await makeWork({ chapters: 1, transport: fakeTransport() });
  let reads = 0;
  const withUsage = buildRunner(usageTransport, {
    chapters: 1,
    readUsage: async () => {
      reads += 1;
      return seen;
    },
  });
  await withUsage.confirm();
  await withUsage.start();
  assert.deepEqual(withUsage.snapshot.usage, seen);
  assert.ok(reads >= 2, 'usage is pulled after each chapter and once at the end');
  assert.match(
    i18n.t(runnerModule.usageTextKey(withUsage.snapshot.usage), { input: 1200, output: 340 }),
    /1200/,
  );
});

/* --------------------------------------------------------------- transport */

test('the daemon transport maps the work directory, waits for the turn and reads usage', async () => {
  const calls = [];
  let snapshotReads = 0;
  const request = async (method, pathname, body) => {
    calls.push({ method, pathname, body });
    if (method === 'GET' && pathname.startsWith('/api/files/content')) {
      return { content: '{"ok":true}', hash: 'h', size: 11 };
    }
    if (method === 'PUT' && pathname.startsWith('/api/files/content')) {
      return { hash: 'h', size: 1, created: true };
    }
    if (method === 'GET' && pathname.startsWith('/api/files/tree')) {
      return {
        path: 'nini-works/book',
        children: [
          { name: 'chapters', path: 'nini-works/book/chapters', type: 'dir' },
          { name: 'work.json', path: 'nini-works/book/work.json', type: 'file', size: 11 },
        ],
      };
    }
    if (method === 'POST' && pathname === '/api/sessions') return { session: { id: 'ses_book' } };
    if (method === 'POST' && pathname.endsWith('/prompt')) return { message_id: 'msg_1' };
    if (method === 'GET' && pathname.includes('/snapshot')) {
      snapshotReads += 1;
      // Read 1 is the assistant baseline `prompt` takes before sending; reads 2
      // and 3 are the two polls below (running → idle).
      const running = snapshotReads <= 2;
      return {
        session: { id: 'ses_book', status: running ? 'running' : 'idle' },
        messages: [
          { id: 'msg_1', role: 'user', parts: [] },
          ...(running
            ? []
            : [
                {
                  id: 'msg_2',
                  role: 'assistant',
                  parts: [{ id: 'p1', type: 'text', text: '写好了。' }],
                },
              ]),
        ],
      };
    }
    if (method === 'GET' && pathname.includes('/console-log')) {
      return {
        items: [
          { id: 'c1', usage: { input: 1000, output: 200, cached: 400, reasoning: 0 } },
          { id: 'c2', usage: { input: 500, output: 100, cached: 0, reasoning: 30 } },
        ],
      };
    }
    if (method === 'POST' && pathname.endsWith('/abort'))
      return { ok: true, aborted: true, cleared: [] };
    throw new Error(`unexpected ${method} ${pathname}`);
  };

  const transport = transportModule.createDaemonTransport({
    request,
    workspace: '/ws',
    slug: 'book',
    title: '创作 · 雨夜书店',
    now: () => 0,
    sleep: async () => {},
  });

  assert.equal(await transport.readText({ path: 'work.json' }), '{"ok":true}');
  const readCall = calls.find((call) => call.method === 'GET');
  assert.match(readCall.pathname, /path=nini-works%2Fbook%2Fwork\.json/);
  assert.match(readCall.pathname, /root=%2Fws/);

  await transport.writeText({ path: 'meta.json', text: '{}' });
  const writeCall = calls.find((call) => call.method === 'PUT');
  assert.equal(writeCall.body.path, 'nini-works/book/meta.json');
  assert.equal(writeCall.body.content, '{}');

  const entries = await transport.listDir({ path: 'chapters' });
  assert.deepEqual(entries, [
    { name: 'chapters', kind: 'dir' },
    { name: 'work.json', kind: 'file' },
  ]);

  // `prompt` must not resolve before the turn is over, or the pipeline would
  // read a chapter file that has not been written yet.
  const session = await transport.createSession({ cwd: '/ws/nini-works/book', title: 'x' });
  assert.equal(session.sessionId, 'ses_book');
  const sessionCall = calls.find(
    (call) => call.method === 'POST' && call.pathname === '/api/sessions',
  );
  assert.equal(sessionCall.body.cwd, '/ws/nini-works/book');

  snapshotReads = 0;
  await transport.prompt({ sessionId: 'ses_book', text: '[[nini:chapter:1]]' });
  assert.equal(
    snapshotReads,
    3,
    'one baseline read before sending, one poll while running, one that sees it idle',
  );

  const tokens = await transport.tokens({ sessionId: 'ses_book' });
  assert.deepEqual(tokens, { input: 1500, output: 300, reasoning: 30 });
});

/* ── T820: an old daemon without `message_id` ─────────────────────────────── */

function oldDaemonRequest(state) {
  return async (method, pathname) => {
    if (method === 'GET' && pathname.includes('/snapshot')) {
      state.reads += 1;
      // The assistant count is only read once (the baseline); after the prompt
      // the very next poll already carries the reply — a fast turn.
      const replied = state.replies && state.reads > 1;
      return {
        session: { id: 'ses_old', status: 'idle' },
        messages: replied
          ? [{ id: 'm2', role: 'assistant', parts: [{ id: 'p1', type: 'text', text: '写好了。' }] }]
          : [],
      };
    }
    if (method === 'POST' && pathname.endsWith('/prompt')) return state.promptAnswer; // no message_id
    if (method === 'POST' && pathname.endsWith('/abort')) {
      state.aborts += 1;
      return { ok: true, aborted: false };
    }
    throw new Error(`unexpected ${method} ${pathname}`);
  };
}

test('a fast turn on a daemon that sends no message_id completes without waiting', async () => {
  const state = { reads: 0, aborts: 0, replies: true, promptAnswer: {} };
  let t = 0;
  const transport = transportModule.createDaemonTransport({
    request: oldDaemonRequest(state),
    workspace: '/ws',
    slug: 'book',
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });

  await transport.prompt({ sessionId: 'ses_old', text: '[[nini:chapter:1]]' });

  assert.equal(t, 0, 'a finished turn costs no polling interval');
  assert.equal(state.reads, 2, 'one baseline read before sending + one poll that sees the reply');
  assert.equal(state.aborts, 0, 'a finished turn is never aborted');
});

test('a daemon that sends no message_id and never runs the turn fails inside 120 s', async () => {
  const state = { reads: 0, aborts: 0, replies: false, promptAnswer: {} };
  let t = 0;
  const transport = transportModule.createDaemonTransport({
    request: oldDaemonRequest(state),
    workspace: '/ws',
    slug: 'book',
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });

  await assert.rejects(
    transport.prompt({ sessionId: 'ses_old', text: '[[nini:chapter:1]]' }),
    (error) => {
      assert.match(error.message, /no_message_id/);
      assert.match(error.message, /120000 ms/);
      return true;
    },
  );
  assert.equal(state.aborts, 1, 'the stuck turn is aborted');
  assert.ok(t <= 120_500, `gave up at ${t} ms, not at the 15 minute ceiling`);
});

test('a dirty baseline snapshot cannot make an old daemon turn look finished', async () => {
  // T883: before the prompt the snapshot misses one assistant message (`old1`),
  // so the count baseline is one too low. The post-prompt snapshot still has no
  // assistant after the new user message (`u1`) until the second poll.
  const state = { reads: 0, aborts: 0 };
  let t = 0;
  const request = async (method, pathname) => {
    if (method === 'GET' && pathname.includes('/snapshot')) {
      state.reads += 1;
      if (state.reads === 1) {
        return {
          session: { id: 'ses_dirty', status: 'idle' },
          messages: [{ id: 'u0', role: 'user', parts: [] }, {
            id: 'old2',
            role: 'assistant',
            parts: [{ id: 'p2', type: 'text', text: '上一轮。' }],
          }],
        };
      }
      const messages = [
        { id: 'u0', role: 'user', parts: [] },
        { id: 'old1', role: 'assistant', parts: [{ id: 'p1', type: 'text', text: '漏掉的旧回复。' }] },
        { id: 'old2', role: 'assistant', parts: [{ id: 'p2', type: 'text', text: '上一轮。' }] },
        { id: 'u1', role: 'user', parts: [] },
      ];
      if (state.reads >= 3) {
        messages.push({
          id: 'a_new',
          role: 'assistant',
          parts: [{ id: 'p3', type: 'text', text: '写好了。' }],
        });
      }
      return { session: { id: 'ses_dirty', status: 'idle' }, messages };
    }
    if (method === 'POST' && pathname.endsWith('/prompt')) return {};
    if (method === 'POST' && pathname.endsWith('/abort')) {
      state.aborts += 1;
      return { ok: true, aborted: false };
    }
    throw new Error(`unexpected ${method} ${pathname}`);
  };
  const transport = transportModule.createDaemonTransport({
    request,
    workspace: '/ws',
    slug: 'book',
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
  await transport.prompt({ sessionId: 'ses_dirty', text: '[[nini:chapter:1]]' });
  assert.equal(state.reads, 3, 'baseline + one non-finishing poll + one that sees the reply');
  assert.equal(t, 500, 'the dirty snapshot did not end the turn on the first poll');
  assert.equal(state.aborts, 0);
});

test('missing capability bits degrade instead of pretending', async () => {
  // No `media.jobs`: the generator list is [] without a single request.
  let requested = 0;
  const generators = await transportModule.readGenerators({
    request: async () => {
      requested += 1;
      throw new Error('should not be called');
    },
    capabilities: null,
  });
  assert.deepEqual(generators, []);
  assert.equal(requested, 0);

  const caps = transportModule.creationCaps(['files.raw']);
  assert.deepEqual(caps, { canPreview: true, canGenerate: false });
  assert.deepEqual(transportModule.creationCaps(null), { canPreview: false, canGenerate: false });

  // No `files.raw`: an asset is a path + size, never a thumb that cannot paint.
  const line = transportModule.assetLine({
    path: 'assets/cover.png',
    size: 2048,
    canPreview: false,
  });
  assert.match(line, /assets\/cover\.png/);
  assert.match(line, /2\.0 KB/);
  assert.ok(!line.includes('http'));

  // A dead route is also "no generators", not a thrown screen.
  const broken = await transportModule.readGenerators({
    request: async () => {
      throw new Error('404');
    },
    capabilities: ['media.jobs'],
  });
  assert.deepEqual(broken, []);
});

/* ------------------------------------------------------------------ export */

test('export degrades to copy + paths, and never claims it was published', async () => {
  // T821 added the zip path (see `export.test.mjs`); this test keeps pinning the
  // degradation copy that an old binary / old daemon still shows.
  assert.equal(
    exportModule.SHARING_AVAILABLE,
    undefined,
    'the constant is gone — the gate decides',
  );
  assert.equal(exportModule.exportAction({ sharing: false }).mode, 'copy');
  assert.equal(exportModule.exportAction({ sharing: true }).mode, 'share');

  const bundle = exportModule.buildExportBundle({
    title: '雨夜书店',
    form: 'novel',
    slug: 'book',
    updatedAt: '2026-12-13T08:00:00.000Z',
    chapters: [
      { index: 1, file: 'chapters/ch-01.md', text: '# 第 1 章\n\n雨声。' },
      { index: 2, file: 'chapters/ch-02.md', text: '# 第 2 章\n\n旧书。' },
    ],
    extraFiles: ['work.json', 'meta.json', 'CONTRACT.md'],
  });

  assert.match(bundle.markdown, /ai_generated: true/);
  assert.match(bundle.markdown, /本作品由 AI 辅助生成/);
  assert.match(bundle.markdown, /## 第 1 章/);
  assert.match(bundle.markdown, /## 第 2 章/);
  assert.equal(bundle.files.length, 5, 'chapters + the directory files');
  assert.ok(bundle.files.includes('nini-works/book/chapters/ch-01.md'));
  assert.ok(bundle.files.includes('nini-works/book/work.json'));
  assert.equal(bundle.chars, bundle.markdown.length);

  for (const banned of ['已发布', '已上架', 'published', '上架']) {
    assert.ok(!bundle.markdown.includes(banned), `export copy must not say ${banned}`);
    assert.ok(
      !i18n.t('creation.export.copyNote').includes(banned),
      `the copy note must not say ${banned}`,
    );
  }
  // T821: `expo-sharing` ships, but only `seal-native.ts` may import it — the
  // screen and the pure modules stay free of the native SDK.
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.dependencies['expo-sharing'], /^~58\./);
  assert.doesNotMatch(read('src/screens/CreationWorkScreen.tsx'), /from 'expo-/);
  assert.doesNotMatch(read('src/creation/export.ts'), /from 'expo-/);
  assert.match(read('src/creation/seal-native.ts'), /from 'expo-sharing'/);
});

/* -------------------------------------------------------------------- copy */

test('creation copy is bilingual and free of money and distribution claims', () => {
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
  const keys = Object.keys(i18n.MESSAGES).filter((key) => key.startsWith('creation.'));
  assert.ok(keys.length >= 35, `expected the full creation copy set, got ${keys.length}`);
  for (const key of keys) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
    for (const banned of ['¥', '已发布', '已上架', '定价', '订单', '打赏', 'published']) {
      assert.ok(!entry.zh.includes(banned), `${key} (zh) must not contain ${banned}`);
      assert.ok(!entry.en.includes(banned), `${key} (en) must not contain ${banned}`);
    }
  }
  assert.equal(i18n.MESSAGES['creation.empty.title'], undefined, 'the empty state is gone');
  assert.match(i18n.t('creation.home.title'), /创作/);
  i18n.setLang('en');
  assert.match(i18n.t('creation.home.title'), /Creation/);
  i18n.setLang('zh');
});

/* ----------------------------------------------------------------- screens */

test('the screens are wired to the runner, not to a second pipeline', () => {
  const home = read('src/screens/CreationScreen.tsx');
  const create = read('src/screens/CreationNewScreen.tsx');
  const work = read('src/screens/CreationWorkScreen.tsx');
  const run = read('src/screens/CreationRunScreen.tsx');

  // Home: templates + recents + new, and **no daemon call** on the first frame.
  assert.match(home, /testID="creation-home"/);
  assert.match(home, /creation-template-\$\{template\.form\}/);
  assert.match(home, /testID="creation-recent"/);
  assert.match(home, /testID="creation-recent-empty"/);
  assert.match(home, /TEMPLATES\.map|templates\.TEMPLATES|templatesModule/);
  assert.doesNotMatch(home, /fetch\(|'\/api|"\/api|useStore\(|transport\.request/);
  assert.doesNotMatch(home, /creation\.empty/);

  // New: pick → brief → estimate → confirm; the plan is shown before any write.
  assert.match(create, /testID="creation-new"/);
  assert.match(create, /testID="creation-brief"/);
  assert.match(create, /testID="creation-estimate"/);
  assert.match(create, /testID="creation-confirm"/);
  assert.match(create, /planCreation\(/);
  assert.match(
    create,
    /CONTRACT\.md/,
    'the first chapter turn tells the agent to read the contract',
  );
  assert.match(create, /createWork\(/);
  assert.ok(
    create.indexOf('planCreation(') < create.indexOf('createWork('),
    'the estimate is computed before anything is written',
  );

  // Work: tree + preview + versions/time, and the export entry.
  assert.match(work, /testID="creation-work"/);
  assert.match(work, /testID="creation-tree"/);
  assert.match(work, /testID="creation-preview"/);
  assert.match(work, /testID="creation-versions"/);
  assert.match(work, /buildExportBundle\(/);
  assert.match(work, /copyText\(/);
  assert.doesNotMatch(work, /\/api\/files\/raw/, 'chapter text goes through files/content');

  // Run: progress + real usage + pause/retry.
  assert.match(run, /testID="creation-run"/);
  assert.match(run, /testID="creation-run-progress"/);
  assert.match(run, /testID="creation-run-usage"/);
  assert.match(run, /testID="creation-run-pause"/);
  assert.match(run, /testID="creation-run-retry"/);
  assert.match(run, /usageTextKey/);
  assert.match(run, /useSyncExternalStore/, 'the run screen subscribes to the cached snapshot');
  assert.doesNotMatch(run, /fetch\(/);
});

/* ------------------------------------------------------------------ helpers */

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

function memoryTransport() {
  const files = new Map();
  return {
    files,
    async createSession() {
      return { sessionId: 'ses_1' };
    },
    async prompt() {},
    async abort() {},
    async readText({ path: file }) {
      if (!files.has(file)) throw new Error(`ENOENT ${file}`);
      return files.get(file);
    },
    async writeText({ path: file, text }) {
      files.set(file, text);
    },
    async listDir() {
      return [];
    },
    async tokens() {
      return { input: 0, output: 0, reasoning: 0 };
    },
  };
}

async function until(predicate, { timeout = 2000, interval = 2 } = {}) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('until timed out');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
