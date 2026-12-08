#!/usr/bin/env node
/**
 * Agent mode stage two — a history row opens the agent's session **directly**.
 *
 *   node apps/web/scripts/agent-history-open.test.mjs
 *
 * The panel used to `POST /api/agents/{id}/sessions/adopt` before opening a row.
 * After stage two the bridge lists an agent's own sessions in `GET /api/sessions`,
 * so the tap is `selectSession(id)` and nothing else. Pinned here, against the
 * real store (same harness as `session-filters.test.mjs`: `tsc` → temp dir, fake
 * `fetch` / `WebSocket` / `localStorage`):
 *
 *   1. tapping a row issues **no** `POST` at all — no `…/sessions/adopt` request;
 *   2. a row already in `state.sessions` opens straight away (`activeSessionId`),
 *      with no extra session-list read;
 *   3. a row missing from the list is looked up with one agent-scoped
 *      `GET /api/sessions?agent=…` **before** the snapshot read, and one that is
 *      still absent yields the 中英 "not in the current list" copy;
 *   4. the panel keeps its paging (cursor + 加载更多) and the sidebar keeps its
 *      search box / agent picker (regression);
 *   5. `adopting` / `adopted` / `adoptFailed` are gone from both languages.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-agent-history-open-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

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
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/agentHistory.ts'),
        // Ambient shim for the untyped `diff` package (same file the app uses).
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

// `tsc` keeps the `@nini/sdk-ts` specifier verbatim; point the emitted requires
// at the SDK source this same program compiled (Vite's alias, in node).
const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

/* ---------------------------------------------------------------- fixtures */

const AGENTS = [
  {
    id: 'nini',
    name: 'Nini',
    transport: 'core',
    default: true,
    running: true,
    capabilities: {},
    error: null,
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'stdio',
    default: false,
    running: true,
    capabilities: {},
    error: null,
  },
];

const row = (id, agent, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  cwd: '/work/nini',
  model: null,
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:02.000Z',
  agent,
  ...extra,
});

/** The built-in engine's list (what the sidebar opens with). */
const OWN_SESSIONS = [row('ses_nini_a', 'nini')];
/** Only returned when the read is scoped to that agent — the reload's target. */
const AGENT_SESSIONS = [row('ses_beta_new', 'opencode')];

const CAPS = ['files', 'pty', 'projects.list', 'agents.multi', 'agents.history'];
const AGENTS_PAYLOAD = { items: AGENTS, default: 'nini' };

const storage = new Map();
const fakeStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send() {}

  close() {
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every request that left the client, as `{method, path, search}`. */
const calls = [];

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const { pathname, searchParams } = parsed;
  const method = init?.method ?? 'GET';
  calls.push({ method, path: pathname, search: parsed.search });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      workspace: '/work/nini',
      capabilities: CAPS,
      agents: AGENTS_PAYLOAD,
    });
  }
  if (pathname === '/api/agents') return jsonResponse(AGENTS_PAYLOAD);
  if (pathname === '/api/projects') return jsonResponse({ items: [] });
  if (pathname === '/api/agents/presets') return jsonResponse({ presets: [] });
  // Stage two: the agent's own session log IS `GET /api/sessions?agent=…`.
  if (/^\/api\/agents\/[^/]+\/sessions$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, next_before: null });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    const agent = searchParams.get('agent');
    const items = agent && agent !== 'nini' ? AGENT_SESSIONS : OWN_SESSIONS;
    return jsonResponse({ items, has_more: false, next_before: null, pinned: [] });
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    const session =
      [...OWN_SESSIONS, ...AGENT_SESSIONS].find((item) => item.id === snapshot[1]) ??
      OWN_SESSIONS[0];
    return jsonResponse({
      session,
      messages: [],
      parts: [],
      last_seq: 1,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/(messages|queue)$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/(children|loop)$/.test(pathname)) {
    return jsonResponse({ items: [] });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { openAgentHistoryItem } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/agentHistory.js')).href
);
const { MESSAGES } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/i18n.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

function reset() {
  useStore.getState().disconnect();
  storage.clear();
  calls.length = 0;
  FakeWebSocket.instances = [];
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

/**
 * The exact plan `AgentHistoryDialog#openItem` builds — the panel's deps, with
 * the real store, so this test cannot drift from the shipped component.
 */
const tap = (id, agentId) =>
  openAgentHistoryItem(id, {
    agentId,
    isKnown: (sessionId) => Boolean(useStore.getState().sessions[sessionId]),
    reload: (agent) => useStore.getState().reloadSessions({ agent }),
    open: (sessionId) => useStore.getState().selectSession(sessionId),
  });

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------- tests */

test('tapping a history row never sends an adopt request', async () => {
  reset();
  await connect();
  await flush();
  const before = calls.length;

  const outcome = await tap('ses_nini_a', 'nini');
  await flush();

  const delta = calls.slice(before);
  assert.deepEqual(outcome, { kind: 'opened', reloaded: false });
  assert.equal(delta.filter((call) => call.method === 'POST').length, 0, 'no POST at all');
  assert.equal(
    delta.filter((call) => /\/sessions\/(adopt|import)$/.test(call.path)).length,
    0,
    'no …/sessions/adopt request',
  );
});

test('a row already in state.sessions opens directly (no reload, no adopt)', async () => {
  reset();
  await connect();
  await flush();
  assert.ok(useStore.getState().sessions.ses_nini_a, 'the row is in the list');
  const before = calls.length;

  const outcome = await tap('ses_nini_a', 'nini');
  await flush();

  assert.deepEqual(outcome, { kind: 'opened', reloaded: false });
  assert.equal(useStore.getState().activeSessionId, 'ses_nini_a', 'selectSession(id) ran');
  const delta = calls.slice(before);
  assert.equal(
    delta.filter((call) => call.path === '/api/sessions' && call.search.includes('agent=opencode'))
      .length,
    0,
    'no agent-scoped reload',
  );
  assert.equal(delta.filter((call) => call.method === 'POST').length, 0, 'still no POST');
});

test('a missing row is reloaded for that agent first, then opened', async () => {
  reset();
  await connect();
  await flush();
  assert.equal(useStore.getState().sessions.ses_beta_new, undefined, 'not loaded yet');
  const before = calls.length;

  const outcome = await tap('ses_beta_new', 'opencode');
  await flush();

  assert.deepEqual(outcome, { kind: 'opened', reloaded: true });
  const delta = calls.slice(before);
  const reloadAt = delta.findIndex(
    (call) => call.path === '/api/sessions' && call.search.includes('agent=opencode'),
  );
  const snapshotAt = delta.findIndex((call) => call.path === '/api/sessions/ses_beta_new/snapshot');
  assert.ok(reloadAt >= 0, 'reloadSessions({agent}) hit the wire');
  assert.ok(snapshotAt >= 0, 'the row was opened (snapshot hydrated)');
  assert.ok(reloadAt < snapshotAt, 'reload happens first');
  assert.equal(useStore.getState().activeSessionId, 'ses_beta_new');
  assert.equal(delta.filter((call) => call.method === 'POST').length, 0, 'no adopt, ever');
});

test('a session the agent deleted reports the "not in the current list" copy', async () => {
  reset();
  await connect();
  await flush();

  const outcome = await tap('ses_deleted_by_agent', 'opencode');
  await flush();

  assert.deepEqual(outcome, { kind: 'missing' });
  assert.equal(useStore.getState().activeSessionId, 'ses_nini_a', 'nothing was opened');
  assert.match(MESSAGES['agentHistory.missing'].zh, /会话不在当前列表里/);
  assert.match(MESSAGES['agentHistory.missing'].zh, /可能已被 agent 删除/);
  assert.match(MESSAGES['agentHistory.missing'].en, /not in the current list/i);
  assert.match(MESSAGES['agentHistory.missing'].en, /deleted/i);
});

test('the panel keeps paging and the sidebar keeps its search / agent picker', () => {
  const panel = readFileSync(path.join(webDir, 'src/components/AgentHistory.tsx'), 'utf8');
  const sidebar = readFileSync(path.join(webDir, 'src/components/SessionList.tsx'), 'utf8');

  // Paging: append-only merge + the cursor forwarded as `before`.
  assert.match(panel, /mergeAgentHistory\(/);
  assert.match(panel, /before: nextBefore/);
  assert.match(panel, /data-testid="agent-history-load-more"/);
  assert.match(panel, /data-testid="agent-history-agent"/, 'the agent picker stays');

  // The panel no longer owns an adopt path (the dead store action is gone too).
  assert.doesNotMatch(panel, /adoptAgentHistory|sessions\/adopt|agentHistory\.adopt/);
  const store = readFileSync(path.join(webDir, 'src/store/useStore.ts'), 'utf8');
  assert.doesNotMatch(store, /adoptAgentHistory|adoptAgentHistorySession/);

  // Sidebar regression: search box + filter row untouched.
  assert.match(sidebar, /className="session-search"/);
  assert.match(sidebar, /<SessionFilters \/>/);
});

test('the three adopt copy groups are gone from both languages', () => {
  for (const key of ['agentHistory.adopting', 'agentHistory.adopted', 'agentHistory.adoptFailed']) {
    assert.equal(MESSAGES[key], undefined, `${key} is a dead key`);
  }
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agentHistory.'));
  assert.equal(
    keys.filter((key) => /adopt/i.test(key)).length,
    0,
    'no agentHistory.* key still mentions adopt',
  );
  // The replacement copy exists in both languages.
  assert.equal(MESSAGES['agentHistory.open'].zh, '打开');
  assert.equal(MESSAGES['agentHistory.open'].en, 'Open');
});
