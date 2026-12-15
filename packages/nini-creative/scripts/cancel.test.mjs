/**
 * T820 — 取消语义：**章节终态由内容决定，不由 abort 的布尔值决定**。
 *
 * 四个会话（都来自 T774 交付时实测到的竞态）：
 *
 *   1. 取消晚到手：pause() 到达时回合已经写完，daemon 回 `aborted: false`，
 *      旧产线仍把这一章标 `failed`；下次 start() 看到 `failed` 就重写 —— 多花一个回合（用户付钱）。
 *   2. 取消发生在写盘之后但状态落盘之前：abort 回了 `aborted:false`，目录里已有正文。
 *   3. 第一次就取消：留下一条空会话行（日志保留是设计），但不能被当成「已有进度」。
 *   4. 文件为空 + failed：**仍然**要重试（内容优先不能变成「永不重试」）。
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { FakeTransport, deferred, waitFor } from './_fake-transport.mjs';

installWatchdog();

const outDir = buildPackage();
const creative = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const NOW = new Date('2026-12-13T08:00:00.000Z');
const now = () => NOW;

const OUTLINE = ['雨夜来客', '旧书秘密'];

async function setup({ chapters = 1, transportOptions = {} } = {}) {
  const transport = new FakeTransport(transportOptions);
  await creative.createWork({
    transport,
    workspace: '/ws',
    slug: 'book',
    title: '雨夜书店',
    form: 'novel',
    outline: OUTLINE.slice(0, chapters),
    now,
  });
  const events = [];
  const make = () =>
    new creative.CreativePipeline({
      transport,
      workspace: '/ws',
      slug: 'book',
      now,
      onEvent: (event) => events.push(event),
    });
  return { transport, events, make };
}

const statuses = (transport) =>
  JSON.parse(transport.files.get('work.json')).chapters.map((chapter) => chapter.status);

const recoveredEvents = (events) =>
  events.filter((event) => event.type === 'chapter:done' && event.recovered === true);

/* ── 1. 取消晚到手：正文已经落盘 ──────────────────────────────────────────── */

test('a stop that lands after the chapter was written keeps it done and never rewrites it', async () => {
  const gate = deferred();
  const { transport, events, make } = await setup({
    transportOptions: {
      abortMode: 'late',
      hook: async ({ chapterIndex }) => {
        if (chapterIndex === 1) await gate.promise;
      },
    },
  });

  const pipeline = make();
  const running = pipeline.run();
  await waitFor(() => transport.prompts.length === 1);

  // The turn finished writing just before `pause()` arrived: the file is there,
  // the status is still `writing`, and the daemon answers `aborted: false`.
  transport.files.set('chapters/ch-01.md', '# 第 1 章\n\n正文已经写好了。\n\n<!-- nini:chapter:end -->\n');
  await pipeline.cancel();
  gate.resolve();

  const result = await running;
  assert.deepEqual(
    transport.abortReports,
    [{ aborted: false }],
    'the daemon said nothing was aborted',
  );
  assert.equal(result.stopReason, 'cancelled');
  assert.deepEqual(statuses(transport), ['done'], 'content outranks the stop');
  assert.equal(JSON.parse(transport.files.get('meta.json')).chapters_done, 1);

  const recovered = recoveredEvents(events);
  assert.equal(recovered.length, 1, 'exactly one 章节完成 event, marked recovered');
  assert.equal(recovered[0].reason, 'cancelled_turn_wrote_chapter');
  assert.equal(recovered[0].chapter, 1);

  // Resume: the written chapter must not cost a second turn (the money bug).
  const before = transport.prompts.length;
  const again = await make().run();
  assert.equal(transport.prompts.length, before, 'a landed chapter is never re-prompted');
  assert.equal(again.promptCalls, 0);
  assert.equal(again.status, 'done');
});

/* ── 2. 取消先到、写盘后到：abort 的布尔值不算数，重新读文件 ────────────── */

test('a stop that lands before the write is re-read: the file decides, not `aborted`', async () => {
  const gate = deferred();
  const { transport, events, make } = await setup({
    transportOptions: {
      abortMode: 'late',
      hook: async ({ chapterIndex }) => {
        if (chapterIndex === 1) await gate.promise;
      },
    },
  });

  const pipeline = make();
  const running = pipeline.run();
  await waitFor(() => transport.prompts.length === 1);

  // At this instant the file does not exist yet, so the stop cannot know.
  await pipeline.cancel();
  assert.deepEqual(statuses(transport), ['failed'], 'with no content, the stop is a failure');

  // …then the turn lands the chapter anyway (abort said `aborted: false`).
  transport.files.set('chapters/ch-01.md', '# 第 1 章\n\n迟到但完整的正文。\n\n<!-- nini:chapter:end -->\n');
  gate.resolve();

  const result = await running;
  assert.equal(result.stopReason, 'cancelled');
  assert.deepEqual(statuses(transport), ['done'], 'the late write is kept, not thrown away');

  const recovered = recoveredEvents(events);
  assert.equal(recovered.length, 1, 'one completion event, no duplicate');
  assert.equal(recovered[0].reason, 'cancelled_turn_wrote_chapter');

  const before = transport.prompts.length;
  const again = await make().run();
  assert.equal(transport.prompts.length, before, 'no rewrite on resume');
  assert.equal(again.status, 'done');
});

/* ── 3. 第一次就取消：空会话行不是「已有进度」 ──────────────────────────── */

test('a stop before the first prompt leaves an empty session row and zero progress', async () => {
  const gate = deferred();
  const { transport, make } = await setup({
    chapters: 2,
    transportOptions: { createGate: gate.promise },
  });

  const pipeline = make();
  const running = pipeline.run();
  // The session row exists (作品产线日志保留是设计) but no prompt has been sent.
  await waitFor(() => transport.sessions.length === 1);
  await pipeline.cancel();
  gate.resolve();
  const result = await running;

  assert.equal(transport.prompts.length, 0, 'a stopped-before-prompt run sends nothing');
  assert.equal(transport.aborts.length, 1, 'the empty session is aborted, not orphaned');
  assert.deepEqual(statuses(transport), ['planned', 'planned'], 'no chapter claims progress');
  assert.equal(JSON.parse(transport.files.get('meta.json')).chapters_done, 0);
  assert.equal(result.promptCalls, 0);
  for (const index of [1, 2]) {
    assert.equal(transport.files.has(`chapters/ch-0${index}.md`), false);
  }

  // Resuming must start at chapter 1: the empty row is not progress.
  const again = await make().run();
  assert.equal(transport.prompts.length, 2, 'both chapters are written on the next run');
  assert.match(transport.prompts[0], /\[\[nini:chapter:1\]\]/);
  assert.match(transport.prompts[1], /\[\[nini:chapter:2\]\]/);
  assert.equal(again.status, 'done');
});

test('a stale `writing` row with no file is cleaned up instead of looking like progress', async () => {
  const { transport, make } = await setup();
  const work = JSON.parse(transport.files.get('work.json'));
  work.chapters[0].status = 'writing';
  transport.files.set('work.json', JSON.stringify(work));

  const pipeline = make();
  await pipeline.cancel();
  const result = await pipeline.run();

  assert.deepEqual(statuses(transport), ['planned'], 'no turn is in flight, so nothing is 写作中');
  assert.equal(result.status, 'stopped');
});

/* ── 4. 文件为空 + failed：仍然重试（内容优先 ≠ 永不重试） ──────────────── */

test('a failed chapter with no content is still retried', async () => {
  const { transport, make } = await setup({
    transportOptions: { skipChapterFile: [1] },
  });

  await make().run();
  assert.deepEqual(statuses(transport), ['failed']);
  assert.equal(transport.files.has('chapters/ch-01.md'), false);

  transport.skipChapterFile.clear();
  const result = await make().run();
  assert.equal(transport.prompts.length, 2, 'nothing landed, so the turn is paid for again');
  assert.equal(result.status, 'done');
  assert.deepEqual(statuses(transport), ['done']);
});

test('a failed chapter whose file has content is done on resume, not rewritten', async () => {
  const { transport, events, make } = await setup();
  transport.files.set('chapters/ch-01.md', '# 第 1 章\n\n崩溃前就已经写入的正文。\n\n<!-- nini:chapter:end -->\n');
  const work = JSON.parse(transport.files.get('work.json'));
  work.chapters[0].status = 'failed';
  transport.files.set('work.json', JSON.stringify(work));

  const result = await make().run();

  assert.equal(transport.prompts.length, 0, 'a chapter with text costs no turn');
  assert.deepEqual(statuses(transport), ['done']);
  assert.equal(result.status, 'done');
  const recovered = recoveredEvents(events);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].reason, 'content_ahead_of_status');
});

test('a done chapter whose file is empty is not done: it is rewritten', async () => {
  const { transport, make } = await setup({
    transportOptions: {
      // The fake never overwrites an existing file, so the turn has to land the
      // rewrite itself — that is what the assertion below checks.
      hook: async ({ chapterIndex }) => {
        if (chapterIndex === 1) {
          transport.files.set('chapters/ch-01.md', '# 第 1 章\n\n重写后的正文。\n\n<!-- nini:chapter:end -->\n');
        }
      },
    },
  });
  const work = JSON.parse(transport.files.get('work.json'));
  work.chapters[0].status = 'done';
  transport.files.set('work.json', JSON.stringify(work));
  transport.files.set('chapters/ch-01.md', '   \n');

  const result = await make().run();

  assert.equal(transport.prompts.length, 1, 'an empty file is not a chapter');
  assert.equal(result.status, 'done');
  assert.match(transport.files.get('chapters/ch-01.md'), /第 1 章/);
});

/* ── 5. abort 说 false，但内容为空：老老实实 failed（不靠布尔值，也不否定它） ── */

test('`aborted: false` with no content is still a failure, and the reason says why', async () => {
  const gate = deferred();
  const { transport, make } = await setup({
    transportOptions: {
      abortMode: 'late',
      // The turn lands nothing: no chapter file is ever written.
      skipChapterFile: [1],
      hook: async ({ chapterIndex }) => {
        if (chapterIndex === 1) await gate.promise;
      },
    },
  });

  const pipeline = make();
  const running = pipeline.run();
  await waitFor(() => transport.prompts.length === 1);
  await pipeline.cancel();
  gate.resolve();
  const result = await running;

  assert.deepEqual(statuses(transport), ['failed']);
  const cancelled = result.errors.filter((error) => error.code === 'cancelled');
  assert.equal(cancelled.length, 1, 'one stop reason, no duplicate bookkeeping');
  assert.match(cancelled[0].message, /stopped by user/);
  assert.equal(
    cancelled[0].details?.abort?.aborted,
    false,
    'the daemon answer is recorded, not obeyed',
  );
});
