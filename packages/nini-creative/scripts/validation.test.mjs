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

const VALID_WORK = {
  title: '雨夜书店',
  form: 'novel',
  outline: ['一', '二'],
  chapters: [
    { index: 1, file: 'chapters/ch-01.md', status: 'planned' },
    { index: 2, file: 'chapters/ch-02.md', status: 'planned' },
  ],
};

const VALID_META = {
  slug: 'book',
  title: '雨夜书店',
  form: 'novel',
  cover: null,
  created_at: '2026-12-13T08:00:00.000Z',
  updated_at: '2026-12-13T08:00:00.000Z',
  tokens: { input: 0, output: 0, reasoning: 0, total: 0 },
  chapters_done: 0,
  budget: { tokens: 400000 },
  cancelled_at: null,
};

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code, error.stack);
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
    return true;
  });
}

test('work.json: malformed JSON and missing fields become structured errors', () => {
  expectCode(() => creative.parseWorkJson('{not json'), 'invalid_json');
  expectCode(() => creative.parseWorkJson('[]'), 'missing_field');

  const missingForm = { ...VALID_WORK };
  delete missingForm.form;
  expectCode(() => creative.normalizeWork(missingForm), 'missing_field');

  expectCode(() => creative.normalizeWork({ ...VALID_WORK, form: 'video' }), 'invalid_form');
  expectCode(() => creative.normalizeWork({ ...VALID_WORK, outline: 'nope' }), 'invalid_field');
  expectCode(() => creative.normalizeWork({ ...VALID_WORK, title: '' }), 'missing_field');
  expectCode(() => creative.normalizeWork({ ...VALID_WORK, chapters: 'nope' }), 'invalid_field');
});

test('work.json chapters: unsafe paths, duplicate indexes and unknown statuses are rejected', () => {
  expectCode(
    () =>
      creative.normalizeWork({
        ...VALID_WORK,
        chapters: [{ index: 1, file: '../escape.md', status: 'planned' }],
      }),
    'invalid_path',
  );
  expectCode(
    () =>
      creative.normalizeWork({
        ...VALID_WORK,
        chapters: [
          { index: 1, file: 'chapters/ch-01.md', status: 'planned' },
          { index: 1, file: 'chapters/ch-01b.md', status: 'planned' },
        ],
      }),
    'duplicate_chapter',
  );
  expectCode(
    () =>
      creative.normalizeWork({
        ...VALID_WORK,
        chapters: [{ index: 0, file: 'chapters/ch-00.md', status: 'planned' }],
      }),
    'invalid_field',
  );
  expectCode(
    () =>
      creative.normalizeWork({
        ...VALID_WORK,
        chapters: [{ index: 1, file: 'chapters/ch-01.md', status: 'invented' }],
      }),
    'invalid_chapter_status',
  );
});

test('meta.json: cover is null or a work-relative path; form must be one of the four', () => {
  const noCover = { ...VALID_META };
  delete noCover.cover;
  expectCode(() => creative.normalizeMeta(noCover), 'missing_field');
  // v1.1: the image form writes the cover artifact path here, so a relative
  // path is legal now — an escaped one, or a non-string, still is not.
  assert.equal(
    creative.normalizeMeta({ ...VALID_META, cover: 'assets/cover.png' }).cover,
    'assets/cover.png',
  );
  expectCode(
    () => creative.normalizeMeta({ ...VALID_META, cover: '../escape.png' }),
    'invalid_path',
  );
  expectCode(() => creative.normalizeMeta({ ...VALID_META, cover: 42 }), 'invalid_cover');
  expectCode(() => creative.normalizeMeta({ ...VALID_META, form: 'music' }), 'invalid_form');
  expectCode(
    () => creative.normalizeMeta({ ...VALID_META, tokens: { input: -1, output: 0, reasoning: 0 } }),
    'invalid_field',
  );
  expectCode(
    () => creative.normalizeMeta({ ...VALID_META, budget: { tokens: 0 } }),
    'invalid_field',
  );

  const meta = creative.normalizeMeta(VALID_META);
  assert.equal(meta.cover, null);
  assert.equal(meta.tokens.total, 0);
});

test('malformed work.json is recovered from chapters/ so the pipeline keeps going', async () => {
  const transport = new FakeTransport({
    files: {
      'work.json': '{ definitely not json',
      'chapters/ch-01.md': '# 第 1 章\n\n已有正文。\n\n<!-- nini:chapter:end -->\n',
      'chapters/ch-02.md': '# 第 2 章\n\n已有正文。\n\n<!-- nini:chapter:end -->\n',
    },
  });
  const pipeline = new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
  });

  const result = await pipeline.run();

  assert.equal(transport.prompts.length, 0, 'both recovered chapters already have text');
  assert.equal(result.status, 'done');
  assert.ok(result.errors.some((error) => error.code === 'invalid_json'));
  assert.ok(result.errors.some((error) => error.code === 'work_recovered'));
  const work = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    work.chapters.map((chapter) => [chapter.index, chapter.status]),
    [
      [1, 'done'],
      [2, 'done'],
    ],
  );
});

test('work.json corrupted mid-run is reported but the remaining chapters still run', async () => {
  const transport = new FakeTransport();
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: ['一', '二', '三'],
    now,
  });
  // Simulate the agent clobbering work.json at a turn boundary: the second
  // read (chapter 1 refresh) sees invalid JSON, the in-memory plan survives.
  const originalRead = transport.readText.bind(transport);
  let workReads = 0;
  transport.readText = async ({ path }) => {
    if (path === 'work.json') {
      workReads += 1;
      if (workReads === 2) return '{ broken by the agent';
    }
    return originalRead({ path });
  };

  const result = await new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
  }).run();

  assert.equal(transport.prompts.length, 3, 'chapters 1–3 still run from the in-memory plan');
  assert.equal(result.status, 'done');
  assert.ok(result.errors.some((error) => error.code === 'invalid_json'));
  const work = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.status),
    ['done', 'done', 'done'],
  );
});

test('an unusable work.json fails structurally instead of hanging the line', async () => {
  const transport = new FakeTransport({ files: { 'work.json': '{ nope' } });
  const pipeline = new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
  });

  const result = await pipeline.run();

  assert.equal(result.status, 'failed');
  assert.equal(result.stopReason, 'error');
  assert.equal(transport.prompts.length, 0);
  assert.ok(result.errors.some((error) => error.code === 'work_unavailable'));
  assert.equal(result.chapters.length, 0);
});

test('a transport that fails one prompt marks that chapter failed and moves on', async () => {
  const transport = new FakeTransport({
    failPrompt: ({ chapterIndex }) => (chapterIndex === 1 ? new Error('socket closed') : null),
  });
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: ['一', '二'],
    now,
  });

  const result = await new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
  }).run();

  assert.equal(transport.prompts.length, 2);
  assert.ok(result.errors.some((error) => error.code === 'transport_error' && error.chapter === 1));
  const work = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.status),
    ['failed', 'done'],
  );
});

test('prompt guards refuse a multi-chapter or repeated chapter instruction', () => {
  const work = creative.normalizeWork(VALID_WORK);
  const chapter = work.chapters[0];
  expectCode(
    () =>
      creative.assertSingleChapterPrompt(
        '写第 1 章 [[nini:chapter:1]] 再写第 2 章 [[nini:chapter:2]]',
        chapter,
      ),
    'prompt_multi_chapter',
  );
  expectCode(
    () => creative.assertSingleChapterPrompt('写第 2 章 [[nini:chapter:2]]', chapter),
    'prompt_multi_chapter',
  );
  assert.doesNotThrow(() =>
    creative.assertSingleChapterPrompt(creative.buildChapterPrompt(work, chapter), chapter),
  );
});
