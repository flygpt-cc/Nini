#!/usr/bin/env node
/**
 * Background shell jobs on the phone (`GET /api/shell/jobs`) — the puller and
 * the tail `background` block it feeds (design §5.1–§5.3 / §7).
 *
 *   node apps/mobile/scripts/jobs.test.mjs
 *
 * What must hold (the six lines of the delivery note, one test each):
 *
 *   1. no `shell.background` capability ⇒ **zero** requests;
 *   2. capable ⇒ the request is `?session=<id>`, and three overlapping triggers
 *      of the same session collapse into one (in-flight dedupe);
 *   3. switching sessions clears the previous session's rows and asks for the
 *      new one separately (and a late answer for the left session is dropped);
 *   4. `turn.finished` refreshes the session on screen exactly once;
 *   5. non-empty rows ⇒ `group()` appends the `background` tail block with the
 *      right `total`/`running`, and `reverseBlocks` puts it at the inverted
 *      list's index 0 (just above the composer);
 *   6. a failed pull neither throws nor surfaces an error: the row stays empty.
 *
 * `src/sessions/jobs.ts` only has `import type`, so node's type stripping runs
 * it directly (same premise as `session-busy.test.mjs`).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const { createJobsController, hasJobsCapability, jobsPath, parseJobs } = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'jobs.ts')).href
);
const { group, reverseBlocks } = await import(
  pathToFileURL(path.join(srcDir, 'transcript', 'blocks.ts')).href
);

/** Let the controller's `void load(...)` (turn.finished) finish. */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A controller wired to a recording `fetch` that the test answers by hand:
 * `pending` keeps every promise unresolved until `reply` / `fail` is called.
 */
function harness({ capable = true, canRequest } = {}) {
  const requests = [];
  const sink = [];
  const pending = [];
  const controller = createJobsController({
    capable: () => (typeof capable === 'function' ? capable() : capable),
    canRequest,
    fetch: (url) => {
      requests.push(url);
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    onJobs: (sessionId, items) => sink.push({ kind: 'jobs', sessionId, items }),
    onClear: (sessionId) => sink.push({ kind: 'clear', sessionId }),
  });
  return {
    controller,
    requests,
    sink,
    reply(index, body) {
      pending[index].resolve(body);
    },
    fail(index, error) {
      pending[index].reject(error);
    },
  };
}

test('能力位缺失：一个请求都不发', async () => {
  assert.equal(hasJobsCapability(null), false);
  assert.equal(hasJobsCapability([]), false);
  assert.equal(hasJobsCapability(['prompt.steer']), false);
  assert.equal(hasJobsCapability(['prompt.steer', 'shell.background']), true);
  // T1376: an opencode-only daemon advertises per-agent agent jobs instead.
  assert.equal(hasJobsCapability(['sessions.jobs']), true);

  const h = harness({ capable: false });
  assert.equal(await h.controller.load('ses_a'), false);
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.sink, []);
});

test('能力位在：请求带 ?session=<id>，同会话并发触发只发一次', async () => {
  // The one wire read: one session, encoded as a query parameter.
  assert.equal(jobsPath('ses_a'), '/api/shell/jobs?session=ses_a');
  assert.equal(jobsPath('a b/c'), '/api/shell/jobs?session=a%20b%2Fc');

  const h = harness();
  // Three triggers overlap (open + turn.finished + foreground resume).
  const first = h.controller.load('ses_a');
  const second = h.controller.load('ses_a');
  const third = h.controller.load('ses_a');
  assert.deepEqual(h.requests, ['/api/shell/jobs?session=ses_a'], '同会话在飞请求必须去重');

  const row = {
    id: 'job_1',
    command: 'sleep 60',
    status: 'running',
    started_at: '2026-12-07T02:00:00.000Z',
  };
  // Extra wire fields are dropped; a row without `id` is not drawable.
  h.reply(0, {
    items: [{ ...row, exit_code: null, pid: 4242 }, { command: 'no id — dropped' }],
  });
  assert.deepEqual(await Promise.all([first, second, third]), [true, false, false]);
  assert.deepEqual(h.requests, ['/api/shell/jobs?session=ses_a'], '去重后仍然只有一次请求');
  assert.deepEqual(h.sink, [{ kind: 'jobs', sessionId: 'ses_a', items: [row] }]);
});

test('切会话：清空旧会话的行，新会话单独请求', async () => {
  const h = harness();
  const a = h.controller.load('ses_a');
  h.reply(0, { items: [{ id: 'job_a', status: 'running' }] });
  await a;
  assert.equal(h.controller.current(), 'ses_a');

  // Switch: clear what belonged to `ses_a`, then ask for `ses_b` on its own.
  const b = h.controller.load('ses_b');
  assert.deepEqual(h.sink.at(-1), { kind: 'clear', sessionId: 'ses_a' });
  assert.deepEqual(h.requests, ['/api/shell/jobs?session=ses_a', '/api/shell/jobs?session=ses_b']);
  h.reply(1, { items: [{ id: 'job_b', status: 'exited' }] });
  await b;
  assert.equal(h.controller.current(), 'ses_b');
  assert.deepEqual(
    h.sink.map((entry) => entry.kind),
    ['jobs', 'clear', 'jobs'],
  );

  // A late answer for a session the user already left must not paint: ask for
  // `ses_a`, switch to `ses_b` before the first answer lands.
  const late = h.controller.load('ses_a');
  const next = h.controller.load('ses_b');
  h.reply(2, { items: [{ id: 'job_late', status: 'running' }] });
  h.reply(3, { items: [{ id: 'job_b2', status: 'running' }] });
  assert.equal(await late, false, '离开后的答案被丢弃');
  assert.equal(await next, true);
  assert.equal(
    h.sink.some((entry) => entry.kind === 'jobs' && entry.items[0]?.id === 'job_late'),
    false,
    '旧会话的迟到答案不得写入',
  );
  assert.deepEqual(h.sink.at(-1), {
    kind: 'jobs',
    sessionId: 'ses_b',
    items: [{ id: 'job_b2', status: 'running' }],
  });
});

test('turn.finished 之后刷新一次（同一会话第二次请求）', async () => {
  const h = harness();
  const first = h.controller.load('ses_a');
  h.reply(0, { items: [{ id: 'job_1', status: 'running' }] });
  await first;
  assert.equal(h.requests.length, 1);

  h.controller.onTurnFinished('ses_a');
  assert.deepEqual(h.requests, ['/api/shell/jobs?session=ses_a', '/api/shell/jobs?session=ses_a']);
  h.reply(1, { items: [{ id: 'job_1', status: 'exited' }] });
  await flush();
  assert.deepEqual(h.sink.at(-1), {
    kind: 'jobs',
    sessionId: 'ses_a',
    items: [{ id: 'job_1', status: 'exited' }],
  });

  // No session (an event without id) must not turn into a request.
  h.controller.onTurnFinished('');
  assert.equal(h.requests.length, 2);
});

test('jobs 非空 → group() 在尾部产出 background 块（total/running 正确）', () => {
  const jobs = [
    { id: 'job_1', command: 'sleep 60', status: 'running' },
    { id: 'job_2', command: 'pnpm build', status: 'exited', exit_code: 0 },
    { id: 'job_3', command: 'tail -f dev.log', status: 'running' },
  ];
  const blocks = group([], { jobs });
  const tail = blocks.at(-1);
  assert.equal(tail.kind, 'background');
  assert.equal(tail.key, 'bgjobs');
  assert.equal(tail.role, 'system');
  assert.equal(tail.total, 3);
  assert.equal(tail.running, 2, 'running 只数 status === "running"');
  assert.deepEqual(
    tail.jobs.map((job) => job.id),
    ['job_1', 'job_2', 'job_3'],
  );

  // Empty list ⇒ no tail block at all (§5.2: capability/host with no jobs).
  assert.equal(
    group([], { jobs: [] }).some((block) => block.kind === 'background'),
    false,
  );

  // Inverted list: index 0 renders at the bottom, so the wire-order tail block
  // reversed to index 0 sits just above the composer (design §5.3).
  const newestFirst = reverseBlocks(blocks);
  assert.equal(newestFirst[0].kind, 'background');
  assert.equal(newestFirst[0].key, 'bgjobs');

  // `parseJobs` is what feeds that block from the wire shape.
  assert.deepEqual(parseJobs({ items: [{ id: 'job_9', status: 'running', extra: 1 }] }), [
    { id: 'job_9', status: 'running' },
  ]);
  // T1376: daemon rows spell it `job_id`; agent rows may carry both.
  assert.deepEqual(
    parseJobs({
      items: [
        { job_id: 'job_daemon', command: 'sleep 1', status: 'running' },
        { job_id: 'job_agent', id: 'job_agent', command: 'pnpm build', status: 'running' },
      ],
    }),
    [
      { id: 'job_daemon', command: 'sleep 1', status: 'running' },
      { id: 'job_agent', command: 'pnpm build', status: 'running' },
    ],
  );
  assert.deepEqual(parseJobs({ items: [{ job_id: '', status: 'running' }] }), []);
  assert.deepEqual(parseJobs(undefined), []);
  assert.deepEqual(parseJobs({ items: 'nope' }), []);
});

test('失败：不抛、不弹错、保持空，且下一次触发还能重试', async () => {
  const h = harness();
  // A 404 from a service that does not know the endpoint, or a dead socket.
  const failing = h.controller.load('ses_a');
  h.fail(0, Object.assign(new Error('HTTP 404'), { status: 404 }));
  assert.equal(await failing, false, '失败只返回 false，不抛出');
  assert.deepEqual(h.sink, [], '不写 state（不弹错、不留半行）');
  assert.equal(h.controller.current(), 'ses_a', '仍然是当前会话');

  // The in-flight mark must be released, or the row would never refresh again.
  const retry = h.controller.load('ses_a');
  assert.equal(h.requests.length, 2);
  h.reply(1, { items: [] });
  assert.equal(await retry, true);
  assert.deepEqual(h.sink, [{ kind: 'jobs', sessionId: 'ses_a', items: [] }]);
});
