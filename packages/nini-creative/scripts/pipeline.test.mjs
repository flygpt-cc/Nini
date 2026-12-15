import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { DEFAULT_TOKENS_PER_PROMPT, FakeTransport, deferred, waitFor } from './_fake-transport.mjs';

installWatchdog();

const outDir = buildPackage();
const creative = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const NOW = new Date('2026-12-13T08:00:00.000Z');
const now = () => NOW;

const OUTLINE = ['雨夜来客', '旧书秘密', '明日之书'];

function planWork({ chapters = 3, outline = OUTLINE } = {}) {
  return creative.normalizeWork({
    title: '雨夜书店',
    form: 'novel',
    outline,
    chapters: Array.from({ length: chapters }, (_, i) => ({
      index: i + 1,
      file: `chapters/ch-${String(i + 1).padStart(2, '0')}.md`,
      status: 'planned',
    })),
  });
}

function estimateChapters(work, options = { outputTokensPerCall: 800 }) {
  return work.chapters.map((chapter) =>
    creative.estimatePromptTokens(creative.buildChapterPrompt(work, chapter), options),
  );
}

async function setup({
  outline = OUTLINE,
  budget = { tokens: 400000 },
  transportOptions = {},
  estimation,
} = {}) {
  const transport = new FakeTransport(transportOptions);
  const created = await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline,
    budget,
    now,
  });
  const pipeline = new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
    ...(estimation ? { estimation } : {}),
  });
  return { transport, created, pipeline };
}

test('three chapters = exactly three prompts, one chapter instruction each', async () => {
  const { transport, pipeline } = await setup();
  const result = await pipeline.run();

  assert.equal(transport.prompts.length, 3);
  assert.equal(result.promptCalls, 3);
  assert.equal(result.status, 'done');
  assert.equal(result.stopReason, null);
  assert.equal(result.stage, 'done');

  const markerSets = transport.prompts.map((prompt) =>
    [...prompt.matchAll(/\[\[nini:chapter:(\d+)\]\]/g)].map((match) => Number(match[1])),
  );
  assert.deepEqual(markerSets, [[1], [2], [3]]);
  for (const [position, prompt] of transport.prompts.entries()) {
    assert.equal((prompt.match(/只写第 \d+ 章/g) ?? []).length, 1, prompt);
    assert.ok(!prompt.includes('写两章'), 'prompt must never ask for two chapters');
    assert.ok(
      !/\n\s*## 第 [1-9]\d* 章/.test(prompt),
      `chapter prompt ${position + 1} must not contain chapter sections`,
    );
  }

  const work = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.status),
    ['done', 'done', 'done'],
  );
  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.chapters_done, 3);
  assert.equal(meta.cancelled_at, null);
  assert.deepEqual(result.errors, []);
});

test('meta.tokens mirrors the transport-reported usage per channel, never an estimate', async () => {
  const { transport, pipeline } = await setup();
  await pipeline.run();

  const perPrompt = DEFAULT_TOKENS_PER_PROMPT;
  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.tokens.input, perPrompt.input * 3);
  assert.equal(meta.tokens.output, perPrompt.output * 3);
  assert.equal(meta.tokens.reasoning, perPrompt.reasoning * 3);
  assert.equal(meta.tokens.total, meta.tokens.input + meta.tokens.output + meta.tokens.reasoning);
  assert.deepEqual(meta.tokens, {
    input: transport.tokenTotals.input,
    output: transport.tokenTotals.output,
    reasoning: transport.tokenTotals.reasoning,
    total:
      transport.tokenTotals.input + transport.tokenTotals.output + transport.tokenTotals.reasoning,
  });
  assert.equal(transport.tokenReads, 3, 'one real usage read per prompt');
});

test('budget stops before the chapter that does not fit and marks it failed', async () => {
  const work = planWork();
  const estimates = estimateChapters(work);
  const budget = { tokens: estimates[0].tokens + estimates[1].tokens };
  // Actual usage stays below the estimate so the budget gate is exercised by
  // the pre-flight estimate, not by the post-chapter actual check.
  const { transport, pipeline } = await setup({
    budget,
    transportOptions: { tokensPerPrompt: { input: 10, output: 10, reasoning: 0 } },
  });

  const result = await pipeline.run();

  assert.equal(transport.prompts.length, 2);
  assert.equal(result.promptCalls, 2);
  assert.equal(result.stopReason, 'budget');
  assert.equal(result.status, 'stopped');

  const savedWork = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    savedWork.chapters.map((chapter) => chapter.status),
    ['done', 'done', 'failed'],
  );
  assert.ok(
    result.errors.some((error) => error.code === 'budget_exhausted'),
    JSON.stringify(result.errors),
  );
  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.budget.tokens, budget.tokens);
  assert.equal(meta.chapters_done, 2);
});

test('abort keeps landed chapters, marks the in-flight chapter failed and records cancelled_at', async () => {
  const gate = deferred();
  const { transport, pipeline } = await setup({
    transportOptions: {
      hook: async ({ chapterIndex }) => {
        if (chapterIndex === 2) await gate.promise;
      },
    },
  });

  const running = pipeline.run();
  await waitFor(() => transport.prompts.length === 2);

  await Promise.all([pipeline.cancel(), pipeline.cancel()]);
  const result = await running;
  gate.resolve();

  assert.equal(transport.prompts.length, 2, 'chapter 3 must never be prompted after abort');
  assert.equal(transport.aborts.length, 1, 'abort must be idempotent');
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(result.status, 'stopped');

  const work = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.status),
    ['done', 'failed', 'planned'],
  );
  assert.match(transport.files.get('chapters/ch-01.md'), /第 1 章/);
  assert.equal(transport.files.has('chapters/ch-02.md'), false);

  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.cancelled_at, NOW.toISOString());
  assert.equal(meta.chapters_done, 1);
  assert.equal(
    meta.tokens.total,
    transport.tokenTotals.input + transport.tokenTotals.output + transport.tokenTotals.reasoning,
    'the aborted turn still reports its real usage',
  );
});

test('cancel before run touches nothing and still records cancelled_at', async () => {
  const { transport, pipeline } = await setup();
  await pipeline.cancel();
  const result = await pipeline.run();

  assert.equal(transport.prompts.length, 0);
  assert.equal(transport.aborts.length, 0);
  assert.equal(result.stopReason, 'cancelled');
  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.cancelled_at, NOW.toISOString());
});

test('cancel after completion is a no-op', async () => {
  const { transport, pipeline } = await setup();
  await pipeline.run();
  await pipeline.cancel();

  assert.equal(transport.aborts.length, 0);
  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.cancelled_at, null);
});

test('draft → outline → chapter(i) → done: an empty plan gets one outline turn first', async () => {
  const transport = new FakeTransport();
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: [],
    now,
  });
  transport.hook = async ({ chapterIndex }) => {
    if (chapterIndex !== null) return;
    const work = {
      title: '雨夜书店',
      form: 'novel',
      outline: OUTLINE,
      chapters: Array.from({ length: 3 }, (_, i) => ({
        index: i + 1,
        file: `chapters/ch-${String(i + 1).padStart(2, '0')}.md`,
        status: 'planned',
      })),
    };
    transport.files.set('work.json', JSON.stringify(work));
  };

  const events = [];
  const pipeline = new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
    onEvent: (event) => events.push(event.type),
  });
  const result = await pipeline.run();

  assert.equal(result.status, 'done');
  assert.equal(transport.prompts.length, 4, 'one outline turn + three chapter turns');
  assert.equal(
    transport.prompts[0].match(/\[\[nini:chapter:/g),
    null,
    'the outline turn must not carry a chapter marker',
  );
  assert.ok(events.includes('stage:outline'));
  assert.ok(events.includes('stage:chapter'));
  assert.equal(result.stage, 'done');
});

test('resume skips chapters that are done with a non-empty file', async () => {
  const { transport, pipeline } = await setup();
  transport.files.set('chapters/ch-01.md', '# 第 1 章\n\n已经写好的正文。\n\n<!-- nini:chapter:end -->\n');
  const work = JSON.parse(transport.files.get('work.json'));
  work.chapters[0].status = 'done';
  transport.files.set('work.json', JSON.stringify(work));

  const result = await pipeline.run();

  assert.equal(transport.prompts.length, 2);
  assert.equal(result.status, 'done');
  const saved = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    saved.chapters.map((chapter) => chapter.status),
    ['done', 'done', 'done'],
  );
});

test('a bad chapter does not destroy the book: missing output is failed, next chapter continues', async () => {
  const { transport, pipeline } = await setup({
    transportOptions: { skipChapterFile: [2] },
  });

  const result = await pipeline.run();

  assert.equal(transport.prompts.length, 3, 'chapter 3 is still attempted');
  const work = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    work.chapters.map((chapter) => chapter.status),
    ['done', 'failed', 'done'],
  );
  assert.ok(
    result.errors.some((error) => error.code === 'chapter_file_missing' && error.chapter === 2),
    JSON.stringify(result.errors),
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.stopReason, null);
  const meta = JSON.parse(transport.files.get('meta.json'));
  assert.equal(meta.chapters_done, 2);
});

test('re-running after a failed chapter retries only the failed one', async () => {
  const transport = new FakeTransport({ skipChapterFile: [2] });
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: OUTLINE,
    now,
  });
  await new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
  }).run();
  assert.equal(transport.prompts.length, 3);

  transport.skipChapterFile.clear();
  const result = await new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
  }).run();

  assert.equal(transport.prompts.length, 4, 'only chapter 2 is retried');
  assert.equal(result.status, 'done');
  assert.equal(JSON.parse(transport.files.get('meta.json')).chapters_done, 3);
});


/* ── T882 — 半截章节不会被判 done，下一轮会重写 ────────────────────────── */

test('a half-written chapter file is retried, not silently kept as done', async () => {
  const { transport } = await setup({
    transportOptions: {
      hook: async ({ chapterIndex }) => {
        if (chapterIndex === 1) {
          transport.files.set(
            'chapters/ch-01.md',
            '# 第 1 章\n\n重写完成的正文。\n\n<!-- nini:chapter:end -->\n',
          );
        }
      },
    },
  });
  const work = JSON.parse(transport.files.get('work.json'));
  work.chapters[0].status = 'failed';
  transport.files.set('work.json', JSON.stringify(work));
  // A turn killed mid-write: non-empty bytes, no end marker.
  transport.files.set('chapters/ch-01.md', '# 第 1 章\n\n写到一半就被打断了');

  const events = [];
  const retry = new creative.CreativePipeline({
    transport,
    workspace: '/ws',
    slug: 'book',
    now,
    onEvent: (event) => events.push(event),
  });
  const result = await retry.run();

  assert.equal(transport.prompts.length, 3, 'the partial chapter is rewritten (3 prompts total)');
  const saved = JSON.parse(transport.files.get('work.json'));
  assert.deepEqual(
    saved.chapters.map((chapter) => chapter.status),
    ['done', 'done', 'done'],
  );
  assert.equal(result.status, 'done');
  assert.match(transport.files.get('chapters/ch-01.md'), /chapter:end/);
  const partialFailure = result.errors.find((error) => error.code === 'chapter_partial');
  assert.ok(partialFailure, JSON.stringify(result.errors));
  assert.equal(partialFailure.chapter, 1);
  assert.ok(
    events.some((event) => event.type === 'chapter:partial' && event.chapter === 1),
    'the partial chapter is visible as an event, not silent',
  );
});
