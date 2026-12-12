#!/usr/bin/env node
/**
 * T727 — **why** a scope round trip did not complete, and the proof that the
 * boolean and the reason are the same decision.
 *
 *   node apps/web/scripts/scope-roundtrip-reason.test.mjs
 *
 * `scopeRoundTripComplete` used to collapse four conditions into `false`; a
 * failed pin lookup and a sleeping agent therefore looked identical, and
 * 「仅本地副本」 stopped appearing with nothing to explain it. Pinned here:
 *
 *   1. each of the four conditions names its own reason, in the check order;
 *   2. `pinned` present + everything else satisfied ⇒ `complete`;
 *   3. `pinned` absent ⇒ `pinned_missing` (the silent case), and the row is
 *      **not** demoted (`scopeRoundTripComplete` stays `false`);
 *   4. the boolean is exactly `reason === 'complete'` for the same input, twice
 *      (no second copy of the conditions to drift from).
 *
 * The store action itself is covered by `scope-reconcile.test.mjs`; this file
 * pins the decision function only, so a red here points at the reason logic.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

/* ============================================================ build: store */

const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-scope-reason-'));
const buildDir = path.join(outDir, 'build');
const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        jsx: 'react-jsx',
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: WORKSPACE_PATHS,
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/steer.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

const { explainScopeRoundTrip, scopeRoundTripComplete, useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ---------------------------------------------------------------- fixtures */

const NOW = '2026-12-12T00:00:00.000Z';
const AGENT = 'opencode';
const SESSION_PAGE = 30;

const catalogue = (items) => ({ items, default: items[0]?.id ?? '' });
const agentInfo = (id, overrides = {}) => ({
  id,
  name: id,
  transport: 'stdio',
  default: false,
  running: true,
  capabilities: [],
  caps: {},
  error: null,
  auth: null,
  ...overrides,
});

const STOCK = catalogue([agentInfo(AGENT)]);
const AGENT_ROW = STOCK.items[0];
const MULTI = ['agents.multi'];

const wireRow = (id) => ({
  id,
  title: `会话 ${id}`,
  cwd: null,
  model: null,
  status: 'idle',
  created_at: NOW,
  updated_at: NOW,
  pinned_at: null,
  agent: AGENT,
});

/** `pinned` omitted (not `[]`) is the "pin lookup did not answer" shape. */
const OMIT = Symbol('omit');

/** A `SessionsPage` is an array with the pager fields hung off it. */
function page({ items = [], hasMore = false, pinned = OMIT } = {}) {
  const rows = [...items];
  rows.items = items;
  rows.hasMore = hasMore;
  rows.nextBefore = null;
  if (pinned !== OMIT) rows.pinned = pinned;
  return rows;
}

const fullPage = Array.from({ length: SESSION_PAGE }, (_, index) => wireRow(`ses_${index}`));

const args = (overrides = {}) => ({
  agent: AGENT_ROW,
  page: page({ items: [wireRow('ses_seen')], pinned: [] }),
  capabilities: MULTI,
  catalogue: STOCK,
  scopeAgent: AGENT,
  ...overrides,
});

/* ------------------------------------------- 1. one reason per condition */

test('原因 ①：agent 非 running → agent_not_running（即使还有更早页 / pinned 缺失）', () => {
  const input = args({
    agent: agentInfo(AGENT, { running: false }),
    page: page({ items: fullPage, hasMore: true }),
  });
  assert.equal(explainScopeRoundTrip(input), 'agent_not_running');
});

test('原因 ②：wire has_more === true → has_more（即使 pinned 缺失）', () => {
  const input = args({ page: page({ items: [wireRow('ses_seen')], hasMore: true }) });
  assert.equal(explainScopeRoundTrip(input), 'has_more');
});

test('原因 ③：无可信 pager 且恰好满一页 → page_short（先于 pinned 检查）', () => {
  const input = args({
    capabilities: [], // no `agents.multi` ⇒ `has_more` untrusted
    page: page({ items: fullPage, hasMore: false }), // pinned omitted on purpose
  });
  assert.equal(explainScopeRoundTrip(input), 'page_short');
});

test('原因 ④：pinned 缺失（pin 查询失败）→ pinned_missing', () => {
  const input = args({ page: page({ items: [wireRow('ses_seen')], hasMore: false }) });
  assert.equal(explainScopeRoundTrip(input), 'pinned_missing');
});

test('原因 ⑤：pinned 存在且其余条件满足 → complete', () => {
  const input = args({ page: page({ items: [wireRow('ses_seen')], hasMore: false, pinned: [] }) });
  assert.equal(explainScopeRoundTrip(input), 'complete');
});

test('对照：无可信 pager 但不满一页 + pinned 存在 → complete', () => {
  const input = args({
    capabilities: [],
    page: page({ items: [wireRow('ses_seen')], hasMore: false, pinned: [] }),
  });
  assert.equal(explainScopeRoundTrip(input), 'complete');
});

/* ---------------------------- 2. boolean is exactly `reason === complete` */

test('一致：scopeRoundTripComplete === (explainScopeRoundTrip === complete)，同输入两次相同', () => {
  const cases = {
    agent_not_running: args({ agent: agentInfo(AGENT, { running: false }) }),
    has_more: args({ page: page({ items: [wireRow('ses_seen')], hasMore: true }) }),
    page_short: args({ capabilities: [], page: page({ items: fullPage }) }),
    pinned_missing: args({ page: page({ items: [wireRow('ses_seen')] }) }),
    complete: args({ page: page({ items: [wireRow('ses_seen')], pinned: [] }) }),
  };
  assert.deepEqual(Object.keys(cases).sort(), [
    'agent_not_running',
    'complete',
    'has_more',
    'page_short',
    'pinned_missing',
  ]);
  for (const [expected, input] of Object.entries(cases)) {
    const first = explainScopeRoundTrip(input);
    const second = explainScopeRoundTrip(input);
    assert.equal(first, expected, `reason for ${expected}`);
    assert.equal(second, first, `explain twice must agree (${expected})`);
    const complete = scopeRoundTripComplete(input);
    assert.equal(
      complete,
      first === 'complete',
      `boolean must equal reason === 'complete' (${expected})`,
    );
    assert.equal(scopeRoundTripComplete(input), complete, `boolean twice must agree (${expected})`);
  }
  // The silent case keeps today's conservative behaviour: no demotion.
  assert.equal(scopeRoundTripComplete(cases.pinned_missing), false, 'pinned_missing 不降级');
  assert.equal(scopeRoundTripComplete(cases.complete), true, 'complete 才降级');
});

/* -------------------------- 3. the diagnostic is wired and does not spam */

/** Just enough store state for `refreshSessions` to land one scoped page. */
function resetStore({ transport, capabilities = MULTI, agentFilter = AGENT }) {
  useStore.setState({
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities },
    status: 'connected',
    booted: true,
    visible: true,
    transport,
    sessions: {},
    sessionOrder: [],
    pinnedIds: [],
    activeSessionId: undefined,
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    historyLoaded: {},
    history: {},
    sessionsHydrated: false,
    sessionHasMore: false,
    sessionCursor: null,
    toasts: [],
    jobs: {},
    jobsLoaded: {},
    queues: {},
    agents: STOCK,
    agentFilter,
    selectedProject: null,
    gitProbe: null,
    gitStatus: null,
    switchTarget: null,
  });
}

/** A scoped page with **no** `pinned` key — the silent failure shape. */
function fakeTransport(body) {
  return {
    transport: { request: async () => body },
    listSessions: async () => body,
  };
}

test('诊断：pinned_missing 打一条 warn，同一 agent 再次刷新不再打', async () => {
  const net = fakeTransport({ items: [wireRow('ses_seen')], has_more: false, next_before: null });
  resetStore({ transport: net });

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...parts) => warnings.push(parts.join(' '));
  try {
    await useStore.getState().refreshSessions({ cache: false });
    await useStore.getState().refreshSessions({ cache: false });
  } finally {
    console.warn = originalWarn;
  }
  const ours = warnings.filter((line) => line.includes('[nini-scope]'));
  assert.equal(ours.length, 1, '两次刷新同一 agent 只应告警一次（不按页刷屏）');
  assert.match(ours[0], /pinned/, '告警必须点名 pinned 缺失');
  assert.match(ours[0], new RegExp(AGENT), '告警必须带上是哪个 agent');
});
