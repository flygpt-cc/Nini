#!/usr/bin/env node
/**
 * 「进行中」收纳入口（2026-12-07）：头部图标 + 底部面板 + 子代理只读弹窗。
 *
 *   node apps/mobile/scripts/running-panel.test.mjs
 *
 * 用户要求原话：
 *   「增加当前会话子代理 + 后台任务 进行中未结束的收纳图标，用来手动结束。
 *    子代理点开以模态框进行内容展示」
 *
 * 八条断言，与 Web 同构（规则在 `src/sessions/running.ts`，组件只画）：
 *
 *   1. 计数，以及「都为 0 不渲染」；
 *   2. 只数未结束（子代理 running/streaming，任务 running）；
 *   3. 打开面板两段标题；
 *   4. 结束子代理：取消不发请求，确认只发一次 abort；
 *   5. 结束任务：一次 DELETE；
 *   6. 面板可见时每 2 s 刷新、关闭即停；
 *   7. 点子代理开 Modal 并拉 snapshot（只读、无输入框）；
 *   8. 空态文案。
 *
 * 纯模块（`running.ts` / `child-transcript.ts`）只带 `import type` 与两个同层
 * 零依赖模块，node 的类型擦除可以直接 import。
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const {
  RUNNING_PANEL_REFRESH_MS,
  RUNNING_PILL_FADE_MS,
  abortSubagent,
  childTitle,
  countsForSummary,
  createRunningPoller,
  endJob,
  hasCapability,
  hasSessionJobsCapability,
  hasShellJobsCapability,
  hasSubagentsCapability,
  isRunningChildStatus,
  isRunningJobStatus,
  jobElapsedMs,
  jobEndPath,
  jobTitle,
  mergeSubagentSummary,
  panelData,
  runningChildren,
  runningCounts,
  runningJobs,
  sessionJobsPath,
  subagentAbortPath,
  subagentConfirmButtons,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'running.ts')).href);

const {
  CHILD_PAGE_SIZE,
  childOlderPath,
  childSnapshotPath,
  loadChildSnapshot,
  parseChildOlderPage,
  parseChildSnapshot,
} = await import(pathToFileURL(path.join(srcDir, 'sessions', 'child-transcript.ts')).href);

const { parseSubagentSummary } = await import(
  pathToFileURL(path.join(srcDir, 'sessions', 'subagents.ts')).href
);
const { jobsPath } = await import(pathToFileURL(path.join(srcDir, 'sessions', 'jobs.ts')).href);
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const PANEL = path.join(srcDir, 'components', 'RunningPanel.tsx');
const PILL = path.join(srcDir, 'components', 'RunningPill.tsx');
const MODAL = path.join(srcDir, 'components', 'SubagentModal.tsx');
const CHAT = path.join(srcDir, 'screens', 'ChatScreen.tsx');

const source = (file) => readFile(file, 'utf8');

const child = (id, status, extra = {}) => ({
  id,
  label: 'explore',
  status,
  started_at: '2026-12-07T02:00:00.000Z',
  finished_at: status === 'running' ? null : '2026-12-07T02:01:30.000Z',
  tool_calls: 3,
  tokens: 1200,
  ...extra,
});

const job = (id, status, extra = {}) => ({
  id,
  command: `sleep ${id}`,
  status,
  started_at: '2026-12-07T02:00:00.000Z',
  ...extra,
});

/** 记录请求的假 client（`NiniClient` 的 transport 切片）。 */
function fakeClient(reply = {}) {
  const calls = [];
  return {
    calls,
    transport: {
      async request(method, requestPath, body) {
        calls.push({ method, path: requestPath, body });
        return reply;
      },
    },
  };
}

/** 假时钟：手动触发到点的定时器，用来断言 2 s 轮询。 */
function fakeClock() {
  let next = 1;
  const pending = new Map();
  return {
    setTimeout(handler, ms) {
      const id = next++;
      pending.set(id, { handler, ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    pendingCount() {
      return pending.size;
    },
    fireNext() {
      const entry = pending.entries().next().value;
      assert.ok(entry, 'expected a scheduled timer');
      const [id, timer] = entry;
      pending.delete(id);
      timer.handler();
    },
  };
}

/* ----------------------------------------- 1. counts / hidden when all zero */

test('1. 计数：两段之和；都为 0 时图标不渲染', async () => {
  assert.deepEqual(runningCounts([], []), { subagents: 0, jobs: 0, total: 0 });

  const twoAndOne = runningCounts(
    [child('a', 'running'), child('b', 'done')],
    [job('j1', 'running')],
  );
  assert.deepEqual(twoAndOne, { subagents: 1, jobs: 1, total: 2 });

  // A session row with nothing running ⇒ hidden, even when a summary exists.
  const idle = countsForSummary(
    parseSubagentSummary({ total: 1, running: 0, children: [child('a', 'done')] }),
    [],
  );
  assert.equal(idle.total, 0);
  // A summary saying `running: 1` with an empty sample still counts one.
  const fromSummary = countsForSummary(parseSubagentSummary({ total: 2, running: 1 }), []);
  assert.equal(fromSummary.subagents, 1);
  // Never more subagents than `total`.
  const capped = countsForSummary(parseSubagentSummary({ total: 1, running: 5 }), []);
  assert.equal(capped.subagents, 1);
  // No summary (older service) ⇒ nothing to collect.
  assert.equal(countsForSummary(null, []).total, 0);
  // One request path, two spellings: keep them byte-identical.
  assert.equal(sessionJobsPath('a b/c'), jobsPath('a b/c'));

  const pill = await source(PILL);
  assert.match(pill, /const visible = running \|\| subagents \+ jobs > 0;/);
  assert.match(pill, /if \(!mounted\) return null;/);
  // T1382: a live main turn alone keeps the pill visible; the same rule holds
  // for every engine (no `session.agent` / engine branch in the pill).
  assert.match(pill, /running: boolean;/);
  assert.doesNotMatch(pill, /session\??\.agent\b|agent\s*===\s*['"]/);
  // 150 ms fade both ways, from the shared constant.
  assert.equal(RUNNING_PILL_FADE_MS, 150);
  assert.match(pill, /duration: RUNNING_PILL_FADE_MS/);

  // 390 pt header budget: with the pill in the row, the two tool buttons keep
  // their glyph only (the label survives as the accessibilityLabel), so the
  // status word + pill + tools never clip at the phone's narrowest width.
  const chat = await source(CHAT);
  assert.match(chat, /const compactTools = runningCounts\.total > 0;/);
  assert.match(chat, /\{compactTools \? null : \(\s*<Text style=\{styles\.toolText\}/);
  assert.match(chat, /<RunningPill[\s\S]{0,200}running=\{running\}/);
  assert.match(chat, /<RunningPill[\s\S]{0,240}subagents=\{runningCounts\.subagents\}/);
});

/* ------------------------------------------------- 2. only unfinished rows */

test('2. 只数未结束：子代理 running/streaming，任务 running', () => {
  assert.equal(isRunningChildStatus('running'), true);
  assert.equal(isRunningChildStatus('streaming'), true);
  assert.equal(isRunningChildStatus('idle'), false);
  assert.equal(isRunningChildStatus('done'), false);
  assert.equal(isRunningChildStatus('error'), false);
  assert.equal(isRunningChildStatus(undefined), false);

  assert.equal(isRunningJobStatus('running'), true);
  assert.equal(isRunningJobStatus('exited'), false);
  assert.equal(isRunningJobStatus('failed'), false);
  assert.equal(isRunningJobStatus(undefined), false);

  const children = [
    child('a', 'running'),
    child('b', 'streaming'),
    child('c', 'done'),
    child('d', 'idle'),
  ];
  const jobs = [
    job('j1', 'running'),
    job('j2', 'exited'),
    job('j3', 'running'),
    job('j4', 'failed'),
  ];
  assert.deepEqual(
    runningChildren(children).map((row) => row.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    runningJobs(jobs).map((row) => row.id),
    ['j1', 'j3'],
  );
  assert.deepEqual(runningCounts(children, jobs), { subagents: 2, jobs: 2, total: 4 });
  // `panelData` is the same filter, for the two sections.
  const data = panelData(children, jobs);
  assert.deepEqual(
    data.subagents.map((row) => row.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    data.jobs.map((row) => row.id),
    ['j1', 'j3'],
  );

  // Capability gates: absent / null ⇒ no section, no request.
  assert.equal(hasCapability(null, 'sessions.subagents'), false);
  assert.equal(hasCapability(['sessions.subagents'], 'sessions.subagents'), true);
  assert.equal(hasSubagentsCapability(['sessions.subagents']), true);
  assert.equal(hasShellJobsCapability(['shell.background']), true);
  assert.equal(hasShellJobsCapability(['prompt.steer']), false);
  assert.equal(hasSessionJobsCapability(['sessions.jobs']), true);
  assert.equal(hasSessionJobsCapability(['shell.background']), false);
});

/* ----------------------------------- 2b. T1376 bottom-left pill + agent gate */

test('2b. T1376: 浮标在左下角、输入框上方；任务能力按会话所属 agent 门控', async () => {
  const chat = await source(CHAT);
  // The pill is no longer inside `subtitleRow` in the header.
  const header = chat.slice(
    chat.indexOf('<View style={styles.subtitleRow}>'),
    chat.indexOf('testID="chat-tools"'),
  );
  assert.doesNotMatch(header, /<RunningPill/);
  // It floats inside `listWrap` with bottom = overlayBottom (above the band),
  // wrapped in a box-none view so touches outside the pill pass through.
  assert.match(chat, /<View\s+pointerEvents="box-none"\s+style=\{\[styles\.runningPillWrap, \{ bottom: overlayBottom \}\]\}/);
  assert.match(chat, /runningPillWrap:\s*\{\s*position: 'absolute',\s*left: spacing\.md/);
  assert.match(chat, /jobsSupported=\{agentSupportsJobs\}/);
  assert.match(
    chat,
    /const agentSupportsJobs =\s*hasShellJobsCapability\(capabilities\) \|\|\s*\(hasSessionJobsCapability\(capabilities\) && hasCap\(agentCaps, 'sessions\.jobs'\)\)/,
  );
  assert.match(chat, /const liveJobs = agentSupportsJobs \? counts\.jobs : 0;/);

  const panel = await source(PANEL);
  assert.match(
    panel,
    /const canJobs =\s*jobsSupported !== false &&\s*\(hasShellJobsCapability\(capabilities\) \|\| hasSessionJobsCapability\(capabilities\)\)/,
  );
  assert.match(panel, /\{canJobs \? \(/);
  assert.match(panel, /\{\(canJobs \? data\.jobs : \[\]\)\.map/);
});

/* ------------------------------------------------- 3. two section headings */

test('3. 打开面板：两段标题「子代理 (N)」「后台任务 (M)」', async () => {
  assert.equal(t('running.panel.subagents', { count: 2 }), '子代理 (2)');
  assert.equal(t('running.panel.jobs', { count: 1 }), '后台任务 (1)');
  assert.equal(t('running.panel.jobs', { count: 0 }), '后台任务 (0)');

  const panel = await source(PANEL);
  assert.match(panel, /t\('running\.panel\.subagents', \{ count: data\.subagents\.length \}\)/);
  assert.match(panel, /t\('running\.panel\.jobs', \{ count: data\.jobs\.length \}\)/);
  assert.match(panel, /testID="running-section-subagents"/);
  assert.match(panel, /testID="running-section-jobs"/);
  // Rows carry title, elapsed and the end button.
  assert.match(panel, /\{childTitle\(child\)\}/);
  assert.match(panel, /\{jobTitle\(job\)\}/);
  assert.match(panel, /t\('running\.elapsed', \{ span: formatSpan\(elapsed\) \}\)/);
  assert.match(panel, /testID={`running-end-subagent-\$\{child\.id\}`}/);
  assert.match(panel, /testID={`running-end-job-\$\{job\.id\}`}/);

  // Row titles fall back to ids.
  assert.equal(childTitle({ id: 'ses_x', label: '' }), 'ses_x');
  assert.equal(jobTitle({ id: 'job_1' }), 'job_1');
  assert.equal(jobTitle({ id: 'job_1', command: 'pnpm build' }), 'pnpm build');
  assert.equal(jobElapsedMs({ id: 'j' }, Date.now()), null);
  const started = { id: 'j', started_at: '2026-12-07T02:00:00.000Z' };
  assert.equal(jobElapsedMs(started, Date.parse('2026-12-07T02:01:05.000Z')), 65_000);
});

/* -------------------------------------- 4. abort subagent: cancel/confirm */

test('4. 结束子代理：取消不发请求，确认只发一次 POST abort', async () => {
  assert.equal(subagentAbortPath('ses_child'), '/api/sessions/ses_child/abort');
  assert.equal(subagentAbortPath('a b/c'), '/api/sessions/a%20b%2Fc/abort');

  const client = fakeClient({});
  const target = child('ses_child', 'running');
  let aborts = 0;
  const buttons = subagentConfirmButtons(
    { cancel: t('action.cancel'), ok: t('running.confirm.ok') },
    () => {
      aborts += 1;
      void abortSubagent(client, target.id);
    },
  );
  // Cancel is a plain cancel button: no handler, so pressing it cannot abort.
  assert.equal(buttons[0].style, 'cancel');
  assert.equal(buttons[0].onPress, undefined);
  assert.equal(buttons[0].text, '取消');
  assert.equal(client.calls.length, 0);
  // Confirm fires the one wired action — exactly once per press.
  buttons[1].onPress();
  await Promise.resolve();
  assert.equal(aborts, 1);
  assert.deepEqual(client.calls, [
    { method: 'POST', path: '/api/sessions/ses_child/abort', body: {} },
  ]);

  const panel = await source(PANEL);
  // The panel routes child-ending through the native confirm; job-ending does not.
  assert.match(panel, /Alert\.alert\(/);
  const alerts = panel.match(/Alert\.alert\(/g) ?? [];
  assert.equal(alerts.length, 1, '只有子代理要二次确认');
  assert.match(
    panel,
    /subagentConfirmButtons\(\s*\{ cancel: t\('action\.cancel'\), ok: t\('running\.confirm\.ok'\) \}/,
  );
});

/* -------------------------------------------- 5. end job: one DELETE only */

test('5. 结束任务：一次 DELETE /api/shell/jobs/{id}', async () => {
  assert.equal(jobEndPath('job_1'), '/api/shell/jobs/job_1');
  assert.equal(jobEndPath('a b'), '/api/shell/jobs/a%20b');

  const client = fakeClient({});
  await endJob(client, 'job_1');
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'DELETE');
  assert.equal(client.calls[0].path, '/api/shell/jobs/job_1');
  assert.equal(client.calls[0].body, undefined, 'DELETE 没有 body');

  const panel = await source(PANEL);
  // `endBackgroundJob` calls `endJob` straight away (no confirm dialog).
  const fn = panel.slice(panel.indexOf('const endBackgroundJob'), panel.indexOf('const empty ='));
  assert.match(fn, /void finish\(job\.id, \(\) => endJob\(client, job\.id\)\)/);
  assert.doesNotMatch(fn, /Alert/);
});

/* --------------------------------------- 6. 2 s refresh (panel + session) */

test('6. 面板/会话 2 s 轮询：假时钟驱动，会话轮询不受面板开关影响', async () => {
  assert.equal(RUNNING_PANEL_REFRESH_MS, 2000);

  const clock = fakeClock();
  let loads = 0;
  const poller = createRunningPoller({ load: () => (loads += 1), clock });

  poller.start();
  assert.equal(loads, 1, '打开面板立刻刷新一次');
  assert.equal(clock.pendingCount(), 1);
  // Starting twice must not stack a second loop.
  poller.start();
  assert.equal(clock.pendingCount(), 1);

  clock.fireNext();
  assert.equal(loads, 2, '2 s 到点刷新');
  assert.equal(clock.pendingCount(), 1);
  clock.fireNext();
  assert.equal(loads, 3);

  poller.stop();
  assert.equal(poller.active(), false);
  assert.equal(clock.pendingCount(), 0, '关闭要清掉悬挂的定时器');
  poller.tick();
  assert.equal(loads, 3, '关闭后不再刷新');

  // A throwing load must not kill the loop.
  const clock2 = fakeClock();
  let attempts = 0;
  const throwing = createRunningPoller({
    load: () => {
      attempts += 1;
      throw new Error('boom');
    },
    clock: clock2,
  });
  throwing.start();
  clock2.fireNext();
  assert.equal(attempts, 2, '一次失败后仍然继续轮询');
  throwing.stop();

  const panel = await source(PANEL);
  assert.match(panel, /createRunningPoller\(\{ load: \(\) => refreshRef\.current\(\) \}\)/);
  assert.match(panel, /poller\.start\(\)/);
  assert.match(panel, /return \(\) => poller\.stop\(\);/);
  assert.match(panel, /onRefreshJobs\(\)/);

  // T1381: the *session* also polls while it is open — `ChatScreen` refreshes
  // jobs (`loadJobs`) and pulls `/children` every 2 s, independent of the
  // panel's `visible` state, and stops on unmount / session switch. This is
  // what keeps the bottom-left RunningPill live for opencode (no push) and for
  // a shell job started mid-turn.
  const chat = await source(CHAT);
  assert.match(chat, /const poller = createRunningPoller\(\{/);
  assert.match(chat, /if \(canPollJobs\) void loadJobs\(sessionId\);/);
  assert.match(chat, /void fetchRunningChildren\(api, sessionId\)\.then\(/);
  assert.match(chat, /poller\.start\(\);/);
  assert.match(chat, /alive = false;\s*\n\s*poller\.stop\(\);/);
  assert.match(chat, /const canPollSubagents =\s*\n?\s*!readOnly && agentSupportsSubagents && hasSubagentsCapability\(capabilities\)/);
  assert.match(chat, /const canPollJobs = !readOnly && agentSupportsJobs;/);
  // Session switch / unmount cleanup is keyed on `sessionId` in the same effect.
  assert.match(chat, /\[api, canPollJobs, canPollSubagents, loadJobs, sessionId\]/);
  // Capability gates: zero requests when the agent/daemon bit is absent.
  assert.doesNotMatch(
    chat,
    /if \(loading && canPollSubagents\)/,
    'polling must not be tied to a loading/panel flag',
  );
});

test('6b. T1381: mergeSubagentSummary — nini push wins, opencode pulled rows fill in', () => {
  const pushed = parseSubagentSummary({
    total: 2,
    running: 1,
    descendants: 2,
    children: [child('pushed', 'running'), child('done', 'done')],
  });
  const pulled = [child('fetched', 'running'), child('other', 'done')];

  // nini: the pushed summary is authoritative, even when pulled rows differ.
  const fromPush = mergeSubagentSummary(pushed, pulled);
  assert.equal(fromPush.total, 2);
  assert.equal(fromPush.running, 1);
  assert.deepEqual(
    fromPush.children.map((row) => row.id),
    ['pushed', 'done'],
  );

  // A pushed summary with an empty sample still keeps its counts, using the
  // pulled rows as the sample.
  const emptySample = mergeSubagentSummary(parseSubagentSummary({ total: 1, running: 1 }), pulled);
  assert.equal(emptySample.total, 1);
  assert.equal(emptySample.running, 1);
  assert.deepEqual(
    emptySample.children.map((row) => row.id),
    ['fetched', 'other'],
  );

  // opencode: no pushed summary → synthesize one from `/children`.
  const fromPull = mergeSubagentSummary(null, pulled);
  assert.equal(fromPull.total, 2);
  assert.equal(fromPull.running, 1, 'running/streaming are the only live statuses');
  assert.equal(fromPull.descendants, 2);
  assert.deepEqual(
    fromPull.children.map((row) => row.id),
    ['fetched', 'other'],
  );
  // Both sides empty → nothing to render (`countsForSummary(null)` is zero).
  assert.equal(mergeSubagentSummary(null, []), null);
  assert.equal(countsForSummary(mergeSubagentSummary(null, pulled), []).subagents, 1);

  // The chat screen consumes the merged summary for the pill and passes the
  // live pulled rows to RunningPanel.
  return source(CHAT).then((chat) => {
    assert.match(chat, /mergeSubagentSummary\(subagentSummaryOf\(session\), fetchedChildren\)/);
    assert.match(chat, /countsForSummary\(liveSummary, jobs\)/);
    assert.match(chat, /liveChildren=\{fetchedChildren\}/);
  });
});

/* ------------------------- 7. subagent row opens modal + pulls the snapshot */

test('7. 点子代理行开全屏 Modal 并拉 snapshot（只读）', async () => {
  assert.equal(CHILD_PAGE_SIZE, 30);
  assert.equal(childSnapshotPath('ses_child'), '/api/sessions/ses_child/snapshot?limit=30');
  assert.equal(childSnapshotPath('a b', 5), '/api/sessions/a%20b/snapshot?limit=5');
  assert.equal(
    childOlderPath('ses_child', 42),
    '/api/sessions/ses_child/messages?limit=30&before=42',
  );

  const client = fakeClient({
    session: { id: 'ses_child' },
    last_seq: 9,
    has_more: true,
    oldest_seq: 42,
    messages: [
      { id: 'm1', role: 'user', created_at: '2026-12-07T02:00:00Z', parts: [] },
      {
        id: 'm2',
        role: 'assistant',
        created_at: '2026-12-07T02:00:01Z',
        parts: [{ id: 'p1', message_id: 'm2', type: 'tool', text: '' }],
      },
      { role: 'assistant', parts: [] }, // no id ⇒ dropped
    ],
  });
  const page = await loadChildSnapshot(client, 'ses_child');
  assert.deepEqual(client.calls, [
    { method: 'GET', path: '/api/sessions/ses_child/snapshot?limit=30', body: undefined },
  ]);
  assert.deepEqual(
    page.messages.map((message) => message.id),
    ['m1', 'm2'],
  );
  assert.equal(page.hasMore, true);
  assert.equal(page.oldestSeq, 42);
  assert.equal(page.messages[1].parts.length, 1);

  // A malformed / older payload degrades to an empty page instead of throwing.
  assert.deepEqual(parseChildSnapshot(undefined), {
    messages: [],
    hasMore: false,
    oldestSeq: null,
  });
  assert.deepEqual(parseChildOlderPage({ items: [] }), {
    messages: [],
    hasMore: false,
    oldestSeq: null,
  });
  assert.equal(parseChildOlderPage([{ id: 'm0', role: 'user', parts: [] }]).messages.length, 1);

  const panel = await source(PANEL);
  assert.match(panel, /onPress=\{\(\) => onOpenChild\(child\)\}/);

  const modal = await source(MODAL);
  assert.match(modal, /loadChildSnapshot\(client, childId\)/);
  assert.match(modal, /loadOlderChildPage\(client, childId, page\)/);
  assert.match(modal, /t\('running\.child\.older'\)/);
  assert.match(modal, /onScrollEndDrag=\{onScrollEndDrag\}/);
  // Read-only by construction: no composer, no send / stop, no text input.
  assert.doesNotMatch(modal, /TextInput/);
  assert.doesNotMatch(modal, /sendPrompt|abortSubagent|endJob|prompt\(/);
  assert.match(modal, /testID="subagent-modal-readonly"/);

  // The header picker opens the panel instead of the sheet for a child.
  const chat = await source(CHAT);
  assert.match(chat, /<RunningPill[\s\S]{0,200}onPress=\{\(\) => setRunningPanelOpen\(true\)\}/);
  assert.match(chat, /onOpenChild=\{\(child\) => \{[\s\S]{0,400}setRunningChild\(child\)/);
  // Only one native modal at a time (iOS presents from the root VC): the sheet
  // closes before the child opens, and comes back when the child closes.
  assert.match(chat, /setRunningPanelOpen\(false\);\s*\n\s*setRunningChild\(child\);/);
  assert.match(chat, /setRunningChild\(null\);\s*\n\s*setRunningPanelOpen\(true\);/);
  assert.match(chat, /<SubagentModal[\s\S]{0,200}child=\{runningChild\}/);
});

/* ------------------------------------------------------- 8. empty state copy */

test('8. 空态：当前没有未结束的任务', async () => {
  assert.equal(t('running.empty'), '当前没有未结束的任务');
  const panel = await source(PANEL);
  assert.match(panel, /testID="running-empty"/);
  assert.match(panel, /\{loaded && empty && !turnRunning \? \(/);
  // ADR-0006 + T1376: a hidden section (no subagents / no jobs) does not
  // count toward the empty state.
  assert.match(
    panel,
    /const empty =\n {4}\(canSubagents \? data\.subagents\.length === 0 : true\) &&\n {4}\(canJobs \? data\.jobs\.length === 0 : true\);/,
  );
  // T1382: only-turn-running panel explains the live turn instead of showing
  // "nothing is running" (and is not blank when both counts are zero).
  assert.match(panel, /turnRunning\?: boolean;/);
  assert.match(panel, /\{turnRunning \? \(\s*\n\s*<Text style=\{styles\.statusText\} testID="running-turn-active">/);
  assert.match(panel, /\{loaded && empty && !turnRunning \? \(/);

  try {
    setLang('en');
    assert.equal(t('running.empty'), 'Nothing is running right now');
    assert.equal(t('running.panel.subagents', { count: 3 }), 'Subagents (3)');
    assert.equal(
      t('running.pill.aria', { subagents: 2, jobs: 1 }),
      'Unfinished: 2 subagents, 1 background jobs',
    );
    assert.equal(t('running.pill.ariaTurn'), 'Turn running — open the list');
    assert.equal(
      t('running.pill.ariaRunning', { subagents: 2, jobs: 1 }),
      'Turn running, 2 subagents, 1 background jobs — open the list',
    );
    assert.equal(t('running.turn.active'), 'The current turn is running');
  } finally {
    setLang('zh');
  }
  assert.equal(t('running.panel.subagents', { count: 3 }), '子代理 (3)');
  assert.equal(t('running.pill.ariaTurn'), '回合进行中，打开列表');
  assert.equal(t('running.turn.active'), '当前回合正在运行');
});

/* ------------------------- 9. T1382: live turn alone shows the pill (both engines) */

test('9. T1382: running=true with counts=0 shows the pill; no agent/engine branch', async () => {
  const pill = await source(PILL);
  const chat = await source(CHAT);
  // Visibility condition is turn-running OR any unfinished child/job.
  assert.match(pill, /const visible = running \|\| subagents \+ jobs > 0;/);
  // Running segment: shared breathing mark, separate from the counts; no `⇉ 0`/`▣ 0`.
  assert.match(pill, /\{running \? \(\s*\n\s*<Text style=\{styles\.segment\} testID="running-pill-turn">/);
  assert.match(pill, /<RunningMark \/>/);
  assert.match(pill, /data-testid="running-pill"|testID="running-pill"/);
  assert.match(pill, /\{subagents > 0 \? \(/);
  assert.match(pill, /\{jobs > 0 \? \(/);
  // aria distinguishes turn-running from counts, independently of the engine.
  assert.match(pill, /running\s*\n\s*\?[\s\S]{0,220}t\('running\.pill\.ariaRunning'/);
  assert.match(pill, /t\('running\.pill\.ariaTurn'\)/);
  // ChatScreen feeds the single `running` boolean (turnIsRunning) to the pill,
  // and the same value to the panel — nini and opencode use the same component.
  assert.match(chat, /const running = turnIsRunning\(\{ pendingTurn, sending, status: session\?\.status \}\);/);
  assert.match(chat, /<RunningPill[\s\S]{0,120}running=\{running\}/);
  assert.match(chat, /<RunningPanel[\s\S]{0,500}turnRunning=\{running\}/);
  // No engine-specific pill/visibility branch in ChatScreen around RunningPill.
  const pillAt = chat.indexOf('<RunningPill');
  const pillBlock = chat.slice(Math.max(0, pillAt - 300), pillAt + 400);
  assert.doesNotMatch(pillBlock, /session\.agent|session\?\.agent|opencode|nini/);
});
