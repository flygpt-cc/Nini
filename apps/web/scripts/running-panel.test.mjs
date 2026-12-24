#!/usr/bin/env node
/**
 * 「进行中的子代理 + 后台任务」收纳入口（2026-12-07 用户需求）。
 *
 *   node apps/web/scripts/running-panel.test.mjs
 *
 * 用户原话：「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动
 * 结束。子代理点开以模态框进行内容展示」
 *
 * 逻辑全部在 `src/lib/runningPanel.ts`（只依赖 i18n / sessions / parse，node 可以
 * 直接编译后 import），组件只做渲染。这里钉住 8 件事：
 *
 *   1. 计数：2 子代理 + 1 任务 → `⇉ 2` `▣ 1`；两半都为 0 时入口不渲染；
 *   2. 只数未结束：子代理 `status ∈ (running, streaming)`，任务 `status === running`；
 *   3. 打开面板：两段标题带数量（`子代理 (2)` / `后台任务 (1)`），能力位缺失的一半不读；
 *   4. 结束子代理：先弹确认，取消不发请求；确认只发一次 `POST …/abort`，行消失；
 *   5. 结束后台任务：一次 `DELETE /api/shell/jobs/{id}`，行消失；
 *   6. 控制器 2s 轮询按钮开/关不影响；T1381 起会话挂载期间一直轮询（面板关闭也
 *      刷新），切会话 / dispose 才停（假时钟断言，且旧回调不会再读）；
 *   7. 点子代理 → 拉 `snapshot?limit=50`，更早一页走 `messages?before=`；Esc 关闭；
 *   8. 空态文案是「当前没有未结束的任务」（中英各一份）。
 *
 * 「Esc 关闭 / 没有发送框」这类 JSX 接线用源码守卫断言（同 `running-motion.test`），
 * 真实渲染的截图由 `scripts/capture-running-panel.mjs` 在浏览器里担保。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/runningPanel.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-running-panel-',
);
const {
  RunningPanelController,
  RUNNING_IDLE_POLL_MS,
  RUN_GLYPH,
  abortSubagent,
  badgeSegments,
  badgeText,
  countRunning,
  emptyRunningPanelState,
  endShellJob,
  fetchRunningChildren,
  fetchRunningJobs,
  fetchTranscriptPage,
  hasRunning,
  isRunningChild,
  isRunningJob,
  runningCapsForSession,
  runningPanelCopy,
  sameRunningList,
  selectRunningChildren,
  selectRunningJobs,
} = await build.load('runningPanel.js');
const { setLang } = await build.load('i18n.js');

test.after(() => build.cleanup());

/* ------------------------------------------------------------------ fakes */

/** One `/children` row with overridable fields. */
const child = (id, status, extra = {}) => ({
  id,
  label: id,
  status,
  started_at: '2026-12-07T10:00:00.000Z',
  finished_at: null,
  tool_calls: 0,
  tokens: 0,
  ...extra,
});

/** One `/shell/jobs` row with overridable fields. */
const job = (id, status, extra = {}) => ({
  id,
  command: `cmd ${id}`,
  status,
  started_at: '2026-12-07T10:00:00.000Z',
  exit_code: null,
  ...extra,
});

/** Sources that record every call; abort/end actually mutate the fixtures. */
function fakeSources({ children = [], jobs = [] } = {}) {
  const calls = { children: 0, jobs: 0, abort: [], end: [] };
  let childRows = children;
  let jobRows = jobs;
  return {
    calls,
    sources: {
      listChildren: async () => {
        calls.children += 1;
        return childRows;
      },
      listJobs: async () => {
        calls.jobs += 1;
        return jobRows;
      },
      abortChild: async (id) => {
        calls.abort.push(id);
        childRows = childRows.filter((row) => row.id !== id);
      },
      endJob: async (id) => {
        calls.end.push(id);
        jobRows = jobRows.filter((row) => row.id !== id);
      },
    },
  };
}

/** `setInterval` double: `tick()` runs every registered callback once. */
function fakeClock() {
  let nextId = 0;
  const timers = new Map();
  return {
    timers,
    setTimer: (fn, ms) => {
      const id = `timer-${(nextId += 1)}`;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    intervals: () => [...timers.values()].map((timer) => timer.ms),
    tick() {
      for (const timer of [...timers.values()]) timer.fn();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Minimal transport that records the wire and answers canned routes. */
function recordingTransport(routes = {}) {
  const calls = [];
  return {
    calls,
    transport: {
      request: async (method, pathName, body, options) => {
        calls.push({ method, path: pathName, body, options });
        if (Object.hasOwn(routes, pathName)) return routes[pathName];
        if (pathName.startsWith('/api/sessions/') && pathName.endsWith('/children')) {
          return { items: [] };
        }
        if (pathName.startsWith('/api/shell/jobs')) return { items: [] };
        return undefined;
      },
    },
  };
}

const componentSource = await readFile(
  path.join(webDir, 'src/components/RunningTasks.tsx'),
  'utf8',
);

/* --------------------------------------------------------------- 1. counts */

test('2 running subagents + 1 running job render `⇉ 2` `▣ 1`; all zero renders nothing', async () => {
  const counts = countRunning(
    [child('a', 'running'), child('b', 'streaming')],
    [job('j1', 'running')],
  );
  assert.deepEqual(counts, { subagents: 2, jobs: 1 });
  assert.equal(hasRunning(counts), true);

  const segments = badgeSegments(counts);
  assert.deepEqual(segments, [
    { glyph: '⇉', count: 2 },
    { glyph: '▣', count: 1 },
  ]);
  assert.equal(badgeText(segments[0]), '⇉ 2');
  assert.equal(badgeText(segments[1]), '▣ 1');

  const zero = countRunning([child('done', 'done')], [job('exited', 'exited')]);
  assert.deepEqual(zero, { subagents: 0, jobs: 0 });
  assert.equal(hasRunning(zero), false, 'both halves zero + idle turn → nothing to render');
  assert.deepEqual(badgeSegments(zero), [], 'no `⇉ 0` / `▣ 0` placeholder');

  // T1382: a live main turn is itself "running" — nini and opencode alike.
  assert.equal(hasRunning(zero, true), true, 'turn running keeps the badge visible');
  assert.deepEqual(badgeSegments(zero, true), [{ glyph: RUN_GLYPH, count: 0, running: true }]);
  assert.equal(badgeText(badgeSegments(zero, true)[0]), RUN_GLYPH);
  // With counts too: the running segment comes first and the counts still show.
  assert.deepEqual(badgeSegments({ subagents: 2, jobs: 1 }, true), [
    { glyph: RUN_GLYPH, count: 0, running: true },
    { glyph: '⇉', count: 2 },
    { glyph: '▣', count: 1 },
  ]);

  // The wire paths the two halves read (capability gated by the caller).
  const transport = recordingTransport();
  await fetchRunningChildren(transport, 'ses_a');
  await fetchRunningJobs(transport, 'ses_a');
  assert.equal(transport.calls[0].path, '/api/sessions/ses_a/children');
  assert.equal(transport.calls[1].path, '/api/shell/jobs?session=ses_a');
  assert.equal(transport.calls[0].options?.cache, false, 'a live count is never a cached read');

  // The component gates the whole button on `hasRunning(counts, turnLive)`.
  assert.match(componentSource, /usePresence\(hasRunning\(counts, turnLive\)\)/);
  assert.match(componentSource, /const turnLive = turnRunning \|\| streaming \|\| activeTool;/);
  assert.match(componentSource, /data-testid="running-badge"/);
  assert.match(componentSource, /data-running=\{turnLive \? '1' : '0'\}/);
});

/* ------------------------------------------------- 2. unfinished items only */

test('only unfinished items count (completed / error / queued / exited are excluded)', () => {
  // The contract says subagents are unfinished when status ∈ (running, streaming).
  assert.equal(isRunningChild(child('a', 'running')), true);
  assert.equal(isRunningChild(child('b', 'streaming')), true);
  for (const status of ['done', 'completed', 'error', 'failed', 'queued', 'pending']) {
    assert.equal(isRunningChild(child('x', status)), false, `${status} is not running`);
  }
  // Jobs are unfinished only while literally `running`; exited/failed can re-run.
  assert.equal(isRunningJob(job('j', 'running')), true);
  for (const status of ['exited', 'failed', 'done', 'queued']) {
    assert.equal(isRunningJob(job('j', status)), false, `${status} is not running`);
  }

  const children = ['running', 'streaming', 'done', 'completed', 'error', 'queued'].map(
    (status, i) => child(`c${i}`, status),
  );
  const jobs = ['running', 'exited', 'failed', 'done'].map((status, i) => job(`j${i}`, status));
  assert.deepEqual(
    selectRunningChildren(children).map((row) => row.id),
    ['c0', 'c1'],
  );
  assert.deepEqual(
    selectRunningJobs(jobs).map((row) => row.id),
    ['j0'],
  );
  assert.deepEqual(countRunning(children, jobs), { subagents: 2, jobs: 1 });
});

/* -------------------------------------------------------- 3. panel sections */

test('opening the panel shows both sections with counts; a missing capability halves it', async () => {
  const both = fakeSources({
    children: [child('c1', 'running'), child('c2', 'running')],
    jobs: [job('j1', 'running')],
  });
  const controller = new RunningPanelController({
    sources: both.sources,
    subagents: true,
    jobs: true,
  });
  await controller.refresh();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.children.length, 2);
  assert.equal(snapshot.jobs.length, 1);

  const copy = runningPanelCopy();
  assert.equal(copy.sectionSubagents(snapshot.counts.subagents), '子代理 (2)');
  assert.equal(copy.sectionJobs(snapshot.counts.jobs), '后台任务 (1)');

  // Without `shell.background` the jobs half is never read and stays empty.
  both.calls.jobs = 0;
  const jobsOff = new RunningPanelController({
    sources: both.sources,
    subagents: true,
    jobs: false,
  });
  await jobsOff.refresh();
  assert.equal(both.calls.jobs, 0, 'jobs disabled → zero requests');
  assert.equal(jobsOff.getSnapshot().jobs.length, 0);
  assert.equal(jobsOff.getSnapshot().counts.subagents, 2);

  // The panel is rendered by the badge click, both headings come from the copy.
  assert.match(componentSource, /onClick=\{\(\) => setOpen\(true\)\}/);
  assert.match(componentSource, /\{open && \(/);
  assert.match(componentSource, /data-testid="running-section-subagents"/);
  assert.match(componentSource, /data-testid="running-section-jobs"/);
  assert.match(componentSource, /copy\.sectionSubagents\(state\.runningChildren\.length\)/);
  assert.match(componentSource, /copy\.sectionJobs\(state\.runningJobs\.length\)/);
});

/* --------------------------------------------------------- 4. abort confirm */

test('ending a subagent asks first: cancel sends nothing, confirm sends exactly one POST', async () => {
  const fake = fakeSources({
    children: [child('c1', 'running'), child('c2', 'running')],
    jobs: [],
  });
  const controller = new RunningPanelController({
    sources: fake.sources,
    subagents: true,
    jobs: true,
  });
  await controller.refresh();

  // Step 1: the confirmation opens, nothing is sent yet.
  controller.requestAbort('c1');
  assert.equal(controller.getSnapshot().pendingAbort?.id, 'c1');
  assert.deepEqual(fake.calls.abort, []);

  // Cancel: the row is untouched and no request went out.
  controller.cancelAbort();
  assert.equal(controller.getSnapshot().pendingAbort, null);
  assert.deepEqual(fake.calls.abort, []);
  assert.equal(controller.getSnapshot().children.length, 2);

  // Confirm: exactly one abort, the row disappears (optimistic + refresh).
  controller.requestAbort('c1');
  await controller.confirmAbort();
  await controller.confirmAbort(); // a double click must not send a second one
  assert.deepEqual(fake.calls.abort, ['c1']);
  assert.deepEqual(
    controller.getSnapshot().children.map((row) => row.id),
    ['c2'],
  );
  assert.equal(controller.getSnapshot().pendingAbort, null);

  // And the wire call is `POST /api/sessions/{child}/abort` with an empty body.
  const transport = recordingTransport();
  await abortSubagent(transport, 'c1');
  assert.deepEqual(transport.calls, [
    { method: 'POST', path: '/api/sessions/c1/abort', body: {}, options: undefined },
  ]);

  // The confirmation copy says what is lost, so the dialog is not a blind click.
  assert.match(runningPanelCopy().confirmBody('explore'), /explore/);
  assert.match(runningPanelCopy().confirmBody('explore'), /丢失/);
  assert.match(componentSource, /role="alertdialog"/);
  assert.match(componentSource, /data-testid="running-abort-confirm"/);
});

/* ------------------------------------------------------------ 5. end a job */

test('ending a background job is one click and exactly one DELETE', async () => {
  const fake = fakeSources({
    children: [],
    jobs: [job('j1', 'running'), job('j2', 'running')],
  });
  const controller = new RunningPanelController({
    sources: fake.sources,
    subagents: true,
    jobs: true,
  });
  await controller.refresh();
  assert.equal(controller.getSnapshot().jobs.length, 2);

  await controller.endJob('j1');
  assert.deepEqual(fake.calls.end, ['j1']);
  assert.deepEqual(
    controller.getSnapshot().jobs.map((row) => row.id),
    ['j2'],
  );
  assert.equal(controller.getSnapshot().pendingAbort, null, 'jobs never open a confirmation');

  const transport = recordingTransport();
  await endShellJob(transport, 'j1');
  assert.deepEqual(transport.calls, [
    { method: 'DELETE', path: '/api/shell/jobs/j1', body: undefined, options: undefined },
  ]);
});

/* --------------------------------------------------------------- 6. polling */

test('T1381: the controller polls every 2s while mounted; panel open/close never stops it', async () => {
  const clock = fakeClock();
  const fake = fakeSources({
    children: [child('c1', 'running')],
    jobs: [job('j1', 'running')],
  });
  const controller = new RunningPanelController({
    sources: fake.sources,
    subagents: true,
    jobs: true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  await controller.startPolling();
  assert.deepEqual(clock.intervals(), [2000], 'one 2s interval while the panel is open');
  assert.equal(fake.calls.children, 1, 'opening reads once immediately');
  assert.equal(fake.calls.jobs, 1);
  assert.equal(controller.getSnapshot().polling, true);

  clock.tick();
  await flush();
  assert.equal(fake.calls.children, 2, 'each tick refreshes both halves');
  assert.equal(fake.calls.jobs, 2);

  // Capture the tick before closing: a stale callback must not read anything.
  const stale = [...clock.timers.values()][0]?.fn;
  assert.equal(typeof stale, 'function');

  controller.stopPolling();
  assert.deepEqual(clock.intervals(), [], 'closing clears the interval');
  assert.equal(controller.getSnapshot().polling, false);
  controller.stopPolling();
  assert.equal(controller.getSnapshot().polling, false, 'stop is idempotent');

  stale();
  await flush();
  assert.equal(fake.calls.children, 2, 'a stale tick after close does nothing');
  assert.equal(fake.calls.jobs, 2);

  // `startPolling` is idempotent too: a re-render cannot stack intervals.
  await controller.startPolling();
  await controller.startPolling();
  assert.equal(clock.intervals().length, 1);
  controller.stopPolling();

  // T1381: the component owns the lifetime — it starts the poll when the
  // session mounts and stops only on dispose (session switch / unmount); the
  // panel `open` state must not gate the timer, or the floating badge freezes
  // while the panel is closed. `dispose()` is what clears it.
  assert.match(componentSource, /void ctrl\.startPolling\(\);/);
  assert.match(componentSource, /ctrl\.dispose\(\);/);
  assert.doesNotMatch(
    componentSource,
    /if \(open\) void controller\.startPolling\(\)/,
    'opening the panel must not be the thing that starts polling',
  );
  assert.doesNotMatch(
    componentSource,
    /else controller\.stopPolling\(\)/,
    'closing the panel must not stop polling',
  );

  // Dispose (unmount / session switch) stops the timer through the controller.
  const disposedClock = fakeClock();
  const disposedFake = fakeSources({ children: [child('c1', 'running')], jobs: [] });
  const disposed = new RunningPanelController({
    sources: disposedFake.sources,
    subagents: true,
    jobs: true,
    setTimer: disposedClock.setTimer,
    clearTimer: disposedClock.clearTimer,
  });
  await disposed.startPolling();
  assert.equal(disposedClock.intervals().length, 1);
  disposed.dispose();
  assert.equal(disposedClock.intervals().length, 0, 'dispose clears the mounted-session poll');
  assert.equal(disposed.getSnapshot().polling, false);
  const before = disposedFake.calls.children;
  disposedClock.tick();
  await flush();
  assert.equal(disposedFake.calls.children, before, 'a disposed controller never reads again');
});

/* ----------------------------------------------------------- 7. transcript */

test('clicking a subagent loads the read-only transcript (snapshot, then older); Esc closes', async () => {
  const transport = recordingTransport({
    '/api/sessions/c1/snapshot?limit=50': {
      session: { id: 'c1', title: 'review', cwd: '/tmp', status: 'running' },
      messages: [
        {
          id: 'm2',
          session: 'c1',
          role: 'assistant',
          created_at: '2026-12-07T10:01:00.000Z',
          parts: [
            { id: 'p2', message_id: 'm2', type: 'text', text: '正在读 import 图…' },
            {
              id: 'p3',
              message_id: 'm2',
              type: 'tool',
              tool: 'grep',
              state: { status: 'running', input: { pattern: 'createApp' } },
            },
          ],
        },
      ],
      last_seq: 9,
      has_more: true,
      oldest_seq: 5,
    },
    '/api/sessions/c1/messages?limit=50&before=5': {
      items: [
        {
          id: 'm1',
          session: 'c1',
          role: 'user',
          created_at: '2026-12-07T10:00:00.000Z',
          parts: [{ id: 'p1', message_id: 'm1', type: 'text', text: '检查依赖方向。' }],
        },
      ],
      has_more: false,
      oldest_seq: 1,
    },
  });

  const first = await fetchTranscriptPage(transport, 'c1', null);
  assert.equal(transport.calls[0].method, 'GET');
  assert.equal(transport.calls[0].path, '/api/sessions/c1/snapshot?limit=50');
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].parts.length, 2, 'parts arrive with the message');
  assert.equal(first.messages[0].parts[1].type, 'tool');
  assert.equal(first.hasMore, true);
  assert.equal(first.cursor, '5');

  const older = await fetchTranscriptPage(transport, 'c1', first.cursor);
  assert.equal(transport.calls[1].path, '/api/sessions/c1/messages?limit=50&before=5');
  assert.equal(older.messages[0].id, 'm1');
  assert.equal(older.hasMore, false);

  // Esc closes the transcript first, and the modal is read-only (no composer).
  assert.match(componentSource, /if \(event\.key !== 'Escape'\) return;/);
  assert.match(componentSource, /if \(transcript\) setTranscript\(null\);/);
  assert.match(componentSource, /data-testid="running-transcript"/);
  assert.match(componentSource, /<details key=\{part\.id\} className="running-tool">/);
  assert.doesNotMatch(componentSource, /<Composer/);
  assert.doesNotMatch(componentSource, /<textarea/);
  assert.doesNotMatch(componentSource, /sendPrompt/);
});

/* ------------------------------------- 9. per-agent gate + bottom-left pill */

test('T1376: the running entry is a bottom-left floating pill (not in the head)', () => {
  const chat = readFileSync(path.join(webDir, 'src/components/ChatView.tsx'), 'utf8');
  // The component is a direct child of `<section className="chat">`, after the
  // composer dock — never inside `.chat-head-actions`.
  const head = chat.slice(
    chat.indexOf('<div className="chat-head-actions">'),
    chat.indexOf('</header>'),
  );
  assert.doesNotMatch(head, /<RunningTasks\s*\/>/);
  assert.match(
    chat,
    /<\/ComposerDock>\s*\{?[\s\S]{0,200}<RunningTasks\s+turnRunning=\{turnRunning\}\s*\/>/,
  );

  const css = readFileSync(path.join(webDir, 'src/styles/running-tasks.css'), 'utf8');
  assert.match(css, /\.chat > \.running-badge \{[\s\S]*?position: absolute/);
  assert.match(css, /bottom: calc\(var\(--composer-dock-h, var\(--composer-h, 84px\)\) \+ 12px\)/);
});

test('T1376: capability gating uses the session agent, not only the daemon union', () => {
  const catalogue = {
    items: [
      { id: 'core', caps: { tools: true, 'sessions.subagents': true } },
      { id: 'oc', caps: { 'sessions.subagents': true, 'sessions.jobs': true } },
      { id: 'plain', caps: { 'sessions.subagents': false, 'sessions.jobs': false } },
    ],
  };
  const core = { id: 'ses_core', agent: 'core' };
  const oc = { id: 'ses_oc', agent: 'oc' };
  const plain = { id: 'ses_plain', agent: 'plain' };

  // Daemon union with no per-agent bit: core sees shell jobs, not the agent's.
  assert.deepEqual(
    runningCapsForSession(['sessions.subagents', 'shell.background'], catalogue, core),
    {
      subagents: true,
      jobs: true,
    },
  );
  assert.deepEqual(
    runningCapsForSession(
      ['sessions.subagents', 'shell.background', 'sessions.jobs'],
      catalogue,
      plain,
    ),
    { subagents: false, jobs: true },
  );

  // Only an agent that declared `sessions.jobs` gets jobs without shell.background.
  assert.deepEqual(runningCapsForSession(['sessions.subagents', 'sessions.jobs'], catalogue, oc), {
    subagents: true,
    jobs: true,
  });
  assert.deepEqual(
    runningCapsForSession(['sessions.subagents', 'sessions.jobs'], catalogue, core),
    { subagents: true, jobs: false },
  );
  // Nothing declared → both hidden (no requests, no badge).
  assert.deepEqual(runningCapsForSession([], catalogue, oc), { subagents: false, jobs: false });
  // Unknown catalogue keeps compatibility: daemon bits are enough.
  assert.deepEqual(runningCapsForSession(['sessions.jobs'], null, oc), {
    subagents: false,
    jobs: true,
  });
});

test('T1376: a jobs-less agent panel hides the jobs section', () => {
  assert.match(componentSource, /showJobs=\{sessionCaps\.jobs\}/);
  assert.match(componentSource, /\{showJobs && \(/);
  assert.match(componentSource, /runningCapsForSession\(capabilities, agents, session\)/);
});

/* ------------------------------------------------------------- 8. empty state */

test('the empty state says nothing is running (zh + en)', async () => {
  assert.equal(runningPanelCopy().empty, '当前没有未结束的任务');

  const fake = fakeSources();
  const controller = new RunningPanelController({
    sources: fake.sources,
    subagents: true,
    jobs: true,
  });
  await controller.refresh();
  const snapshot = controller.getSnapshot();
  assert.deepEqual(snapshot.counts, { subagents: 0, jobs: 0 });
  assert.equal(hasRunning(snapshot.counts), false);
  assert.deepEqual(emptyRunningPanelState().counts, { subagents: 0, jobs: 0 });

  assert.match(componentSource, /data-testid="running-empty"/);
  assert.match(componentSource, /data-testid="running-turn-active"/);
  assert.match(componentSource, /const showEmpty = !state.loading && total === 0 && !turnRunning;/);
  assert.match(componentSource, /\{showEmpty && \(/);

  try {
    setLang('en');
    assert.equal(runningPanelCopy().empty, 'Nothing is running right now');
    assert.equal(runningPanelCopy().turnRunning, 'The current turn is running');
    assert.equal(runningPanelCopy().sectionSubagents(2), 'Subagents (2)');
    assert.match(runningPanelCopy().badgeAria({ subagents: 2, jobs: 1 }), /2 subagents/);
    assert.match(runningPanelCopy().badgeAria({ subagents: 0, jobs: 0 }, true), /Turn running/);
    assert.match(
      runningPanelCopy().badgeAria({ subagents: 2, jobs: 1 }, true),
      /Turn running, 2 subagents, 1 background job/,
    );
  } finally {
    setLang('zh');
  }
  // The zh aria label names both halves so a screen reader hears the counts.
  const aria = runningPanelCopy().badgeAria({ subagents: 2, jobs: 1 });
  assert.match(aria, /2 个子代理/);
  assert.match(aria, /1 个后台任务/);
  assert.match(aria, /打开列表/);
  assert.equal(runningPanelCopy().turnRunning, '当前回合正在运行');
  assert.match(runningPanelCopy().badgeAria({ subagents: 0, jobs: 0 }, true), /回合进行中/);

  // T1382: both engines share one badge rule — no `session.agent` branch in
  // RunningTasks, and ChatView feeds the same `turnRunning` computed from
  // turnIsRunning (pending / sending / running), not the session's engine.
  const chatView = await readFile(path.join(webDir, 'src/components/ChatView.tsx'), 'utf8');
  assert.match(
    chatView,
    /const turnRunning = turnIsRunning\(\{ pendingTurn, sending, status: session\.status \}\);/,
  );
  assert.match(chatView, /<RunningTasks turnRunning=\{turnRunning\} \/>/);
  assert.doesNotMatch(componentSource, /session\.agent/);
  assert.doesNotMatch(componentSource, /agent === 'opencode'|agent === 'nini'/);
});

/* ------------------------------------- 10. idle throttle / pause / dedupe */

test('2026-12-24: idle + zero counts poll slowly; live/open keeps 2s; hidden pauses', async () => {
  const clock = fakeClock();
  const fake = fakeSources(); // zero children, zero jobs
  const emitted = [];
  const controller = new RunningPanelController({
    sources: fake.sources,
    subagents: true,
    jobs: true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onChange: (state) => emitted.push(state),
  });
  controller.subscribe((state) => emitted.push(state));

  await controller.startPolling();
  assert.deepEqual(
    clock.intervals(),
    [RUNNING_IDLE_POLL_MS],
    'idle session with nothing running uses the slow interval (15–30 s)',
  );
  assert.ok(RUNNING_IDLE_POLL_MS >= 15_000 && RUNNING_IDLE_POLL_MS <= 30_000);
  assert.equal(fake.calls.children, 1, 'first read still happens immediately');
  assert.ok(
    emitted.some((state) => state.loading === true),
    'first load shows loading once',
  );

  emitted.length = 0;
  clock.tick();
  await flush();
  assert.equal(fake.calls.children, 2, 'slow tick still refreshes once');
  assert.equal(emitted.length, 0, 'unchanged poll emits nothing (no loading:true churn)');

  // Live turn / open panel → back to the 2 s interval.
  controller.setFastPoll(true);
  assert.deepEqual(clock.intervals(), [2000], 'a live turn or open panel polls every 2 s');
  controller.setFastPoll(false);
  assert.deepEqual(clock.intervals(), [RUNNING_IDLE_POLL_MS]);

  // Hidden page pauses the timer; ticks while hidden do nothing.
  controller.setVisible(false);
  assert.deepEqual(clock.intervals(), [], 'hidden page clears the timer');
  clock.tick();
  await flush();
  assert.equal(fake.calls.children, 2, 'no refresh while the page is hidden');
  controller.setVisible(true);
  assert.deepEqual(clock.intervals(), [RUNNING_IDLE_POLL_MS], 'visible again re-arms the timer');
  controller.stopPolling();

  // Routine refresh never flips loading; manual refresh (retry / open) does.
  emitted.length = 0;
  await controller.refresh();
  assert.equal(
    emitted.some((state) => state.loading === true),
    false,
    'a routine poll keeps the previous snapshot instead of flashing loading',
  );
  await controller.refresh(true);
  assert.equal(
    emitted.some((state) => state.loading === true),
    true,
    'manual refresh may show loading',
  );
});

test('2026-12-24: a live turn / running count keeps 2s polling (T1381 behaviour preserved)', async () => {
  const clock = fakeClock();
  const fake = fakeSources({ children: [child('c1', 'running')], jobs: [] });
  const controller = new RunningPanelController({
    sources: fake.sources,
    subagents: true,
    jobs: true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await controller.startPolling();
  assert.deepEqual(clock.intervals(), [2000], 'count > 0 stays on the fast interval');
  controller.stopPolling();
});

test('2026-12-24: unchanged children/jobs keep the same array reference and emit nothing', async () => {
  let rows = [child('c1', 'running', { tokens: 1 })];
  let jobRows = [job('j1', 'exited')];
  const clock = fakeClock();
  const states = [];
  const controller = new RunningPanelController({
    subagents: true,
    jobs: true,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onChange: (state) => states.push(state),
    sources: {
      listChildren: async () => rows.map((row) => ({ ...row })),
      listJobs: async () => jobRows.map((row) => ({ ...row })),
      abortChild: async () => {},
      endJob: async () => {},
    },
  });
  assert.equal(
    sameRunningList(
      rows,
      rows.map((row) => ({ ...row })),
    ),
    true,
  );
  assert.equal(sameRunningList(rows, [child('c1', 'done', { tokens: 1 })]), false);

  await controller.refresh();
  const first = controller.getSnapshot();
  const childrenRef = first.children;
  const jobsRef = first.jobs;
  assert.equal(first.counts.subagents, 1);
  assert.equal(first.counts.jobs, 0);
  states.length = 0;

  // Same fields (fresh objects from the wire parser) → no setState, refs kept.
  await controller.refresh();
  assert.equal(controller.getSnapshot().children, childrenRef);
  assert.equal(controller.getSnapshot().jobs, jobsRef);
  assert.equal(states.length, 0, 'an unchanged poll must not trigger a re-render');

  // A real field change replaces the list and emits.
  rows = [child('c1', 'done', { tokens: 2 })];
  await controller.refresh();
  assert.notEqual(controller.getSnapshot().children, childrenRef);
  assert.equal(controller.getSnapshot().counts.subagents, 0);
  assert.ok(states.length > 0, 'a changed poll emits');
});
