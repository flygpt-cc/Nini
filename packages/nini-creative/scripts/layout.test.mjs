import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { FakeTransport } from './_fake-transport.mjs';

installWatchdog();

const outDir = buildPackage();
const creative = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const NOW = new Date('2026-12-13T08:00:00.000Z');
const now = () => NOW;

test('createWork lays down work.json + meta.json + CONTRACT.md in <workspace>/nini-works/<slug>', async () => {
  const transport = new FakeTransport();
  const created = await creative.createWork({
    transport,
    workspace: '/ws',
    slug: '雨夜书店',
    title: '雨夜书店',
    form: 'novel',
    outline: ['雨夜来客', '旧书秘密', '明日之书'],
    budget: { tokens: 400000 },
    now,
  });

  assert.equal(created.dir, '/ws/nini-works/雨夜书店');
  assert.deepEqual(creative.workDirPath('/ws', '雨夜书店'), '/ws/nini-works/雨夜书店');
  assert.deepEqual([...transport.files.keys()].sort(), ['CONTRACT.md', 'meta.json', 'work.json']);

  const work = JSON.parse(transport.files.get('work.json'));
  assert.equal(work.title, '雨夜书店');
  assert.equal(work.form, 'novel');
  assert.deepEqual(work.outline, ['雨夜来客', '旧书秘密', '明日之书']);
  assert.equal(work.chapters.length, 3);
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.file),
    ['chapters/ch-01.md', 'chapters/ch-02.md', 'chapters/ch-03.md'],
  );
  assert.ok(work.chapters.every((chapter) => chapter.status === 'planned'));

  const meta = JSON.parse(transport.files.get('meta.json'));
  for (const key of [
    'slug',
    'title',
    'form',
    'cover',
    'created_at',
    'updated_at',
    'tokens',
    'chapters_done',
    'budget',
  ]) {
    assert.ok(Object.hasOwn(meta, key), `meta.json is missing ${key}`);
  }
  assert.equal(meta.slug, '雨夜书店');
  assert.equal(meta.title, '雨夜书店');
  assert.equal(meta.form, 'novel');
  assert.equal(meta.cover, null);
  assert.equal(meta.created_at, NOW.toISOString());
  assert.equal(meta.updated_at, NOW.toISOString());
  assert.deepEqual(meta.tokens, { input: 0, output: 0, reasoning: 0, total: 0 });
  assert.equal(meta.chapters_done, 0);
  assert.deepEqual(meta.budget, { tokens: 400000 });
  assert.equal(meta.cancelled_at, null);

  assert.deepEqual(created.work, work);
  assert.deepEqual(created.meta, meta);

  const contract = transport.files.get('CONTRACT.md');
  assert.match(contract, /# 创作契约/);
  assert.match(contract, /雨夜书店/);
  assert.match(contract, /产出规格/);
  assert.match(contract, /字数/);
  assert.match(contract, /验收标准/);
  assert.match(contract, /一次只写一章/);
  assert.match(contract, /work\.json/);
  assert.ok(contract.length <= 4096, 'CONTRACT.md must stay a one-pager (<= 4096 bytes)');
});

test('createWork derives one planned chapter per outline beat and honours custom chapter files', async () => {
  const transport = new FakeTransport();
  const created = await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book-2',
    title: '播客脚本',
    form: 'podcast-script',
    outline: ['开场', '嘉宾', '收尾'],
    chapters: [
      { index: 1, file: 'script/ep-01.md' },
      { index: 3, file: 'script/ep-03.md' },
      { index: 2, file: 'script/ep-02.md' },
    ],
    now,
  });

  assert.deepEqual(
    created.work.chapters.map((chapter) => [chapter.index, chapter.file, chapter.status]),
    [
      [1, 'script/ep-01.md', 'planned'],
      [2, 'script/ep-02.md', 'planned'],
      [3, 'script/ep-03.md', 'planned'],
    ],
  );
  assert.equal(created.meta.budget.tokens, creative.DEFAULT_BUDGET_TOKENS);
});

test('createWork rejects unknown forms, unsafe slugs and non-null covers', async () => {
  const transport = new FakeTransport();
  await assert.rejects(
    creative.createWork({
      transport,
      workspace: '/ws',
      slug: 'book',
      title: 't',
      form: 'video',
      now,
    }),
    (error) => error.code === 'invalid_form',
  );
  await assert.rejects(
    creative.createWork({
      transport,
      workspace: '/ws',
      slug: '../escape',
      title: 't',
      form: 'novel',
      now,
    }),
    (error) => error.code === 'invalid_slug',
  );
  await assert.rejects(
    creative.createWork({
      transport,
      workspace: '/ws',
      slug: 'book',
      title: 't',
      form: 'novel',
      cover: 'https://example.com/cover.png',
      now,
    }),
    (error) => error.code === 'invalid_cover',
  );
  assert.equal(transport.files.size, 0, 'a rejected createWork must not write anything');
});
