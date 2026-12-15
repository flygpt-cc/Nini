#!/usr/bin/env node
/**
 * T840 — the single-agent daemon's directory: does the console ask, and what
 * does the new-session selector then offer?
 *
 *   node apps/web/scripts/agent-directory.test.mjs
 *
 * Why this file exists: the console used to fetch `GET /api/agents` only when
 * `/api/info.capabilities` carried `agents.multi` (or `agents.history`). The
 * daemon derives `agents.multi` from `/api/info.agents`, which **only a router**
 * produces — a single-profile daemon that proxies one adapter (even one whose
 * handshake declares `agents.multi` / answers `agents.list`) never carries the
 * bit, so the catalogue was never read and the picker kept the synthesised
 * 「Nini 主引擎」 while the external agent stayed unreachable.
 *
 * The fixture (`fixtures/agents/single-agent-directory.json`) is the same one
 * the App replays, so both ends assert the same numbers. Four hard cases:
 *
 *   a) `single_external` — one cached `/api/agents` read, both rows in the
 *      picker, a new session defaulting to the external agent;
 *   b) `builtin_only` — **zero** extra requests (3 = info + sessions + snapshot,
 *      unchanged from before T840) and the synthesised Nini row;
 *   c) directory 404 / empty — the synthesised Nini row stays usable and
 *      `POST /api/sessions` still carries no `agent` field;
 *   d) the same numbers the App asserts (see the mobile test of the same name).
 *
 * The store + its pure helpers are compiled to a temp dir with the workspace
 * `tsc` (same harness as `request-hygiene.test.mjs`); `fetch` and `WebSocket`
 * are fakes, so every request is counted.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rewriteWorkspaceSpecifiers, WORKSPACE_PATHS } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-agent-dir-'));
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

/* ------------------------------------------------------------------ fixture */

const FIXTURE = JSON.parse(
  readFileSync(path.join(repoRoot, 'fixtures/agents/single-agent-directory.json'), 'utf8'),
);
const CASES = FIXTURE.cases;

/* ------------------------------------------------------------------- fakes */

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;
  sent = [];

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  deliver(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const calls = [];
/** `scenario` is one fixture case; `agentsReply` overrides `/api/agents`. */
let scenario = CASES.builtin_only;
let agentsReply = 'fixture';
/** T1035 — optional gate so a test can hold `/api/agents` open and observe
 *  whether the first session page is issued beside it or waits behind it. */
let agentsGate = null;

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const pathname = parsed.pathname;
  const method = init?.method ?? 'GET';
  calls.push({
    path: pathname,
    search: parsed.search,
    method,
    body: init?.body ?? null,
    at: Date.now(),
  });

  if (pathname === '/api/info') return jsonResponse(scenario.info);
  if (pathname === '/api/agents' && method === 'GET') {
    if (agentsGate) await agentsGate;
    if (agentsReply === '404') {
      return jsonResponse({ code: 'agents_unsupported', message: 'no catalogue' }, 404);
    }
    if (agentsReply === 'empty') return jsonResponse({ items: [] });
    return jsonResponse(scenario.agents);
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    return jsonResponse({ items: scenario.sessions });
  }
  if (pathname === '/api/sessions' && method === 'POST') {
    const sent = JSON.parse(init?.body ?? '{}');
    return jsonResponse(
      {
        id: 'ses_new',
        title: sent.title ?? 'new',
        cwd: sent.cwd ?? null,
        status: 'idle',
        agent: sent.agent ?? null,
        engine: sent.agent ?? 'nini',
        queue_len: 0,
        created_at: '2026-12-13T00:00:09.000Z',
        updated_at: '2026-12-13T00:00:09.000Z',
      },
      201,
    );
  }
  const snapshot = /^\/api\/sessions\/([^/]+)\/snapshot$/.exec(pathname);
  if (snapshot) {
    const id = snapshot[1];
    const row = scenario.sessions.find((item) => item.id === id) ?? scenario.sessions[0];
    return jsonResponse({
      session: row,
      messages: [],
      parts: [],
      last_seq: 7,
      has_more: false,
      oldest_seq: null,
    });
  }
  if (/^\/api\/sessions\/[^/]+\/messages$/.test(pathname)) {
    return jsonResponse({ items: [], has_more: false, oldest_seq: null });
  }
  if (/^\/api\/sessions\/[^/]+\/queue$/.test(pathname)) {
    return jsonResponse({ items: [] });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

globalThis.window = {
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
};
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { engineChoices, newSessionEngine } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/engine.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function reset(next = CASES.builtin_only, reply = 'fixture') {
  useStore.getState().disconnect();
  calls.length = 0;
  FakeWebSocket.instances = [];
  scenario = next;
  agentsReply = reply;
  agentsGate = null;
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

const pathsOf = () => calls.map((call) => call.path);
const countOf = (p) => pathsOf().filter((item) => item === p).length;

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------- cases */

test('a single external agent: one cached catalogue read puts it in the picker', async () => {
  reset(CASES.single_external);
  const expected = scenario.expected;

  await connect();
  await flush();

  // a) the request that used to be skipped — exactly one, no retry storm.
  assert.equal(
    countOf('/api/agents'),
    expected.catalogue_requests,
    `expected ${expected.catalogue_requests} catalogue read(s), calls=${JSON.stringify(pathsOf())}`,
  );
  assert.equal(useStore.getState().agentsError, undefined);

  // the external row reached the store …
  const catalogue = useStore.getState().agents;
  assert.ok(catalogue, 'the catalogue landed');
  assert.deepEqual(
    catalogue.items.map((item) => item.id),
    expected.picker_rows,
    'the daemon lists built-in first, then the external agent',
  );

  // … and the new-session selector offers it.
  const rows = engineChoices(catalogue, useStore.getState().server);
  assert.deepEqual(
    rows.map((row) => row.id),
    expected.picker_rows,
    'picker rows = built-in + external',
  );
  assert.equal(
    rows[0].synthesized,
    expected.picker_first_synthesized,
    'the built-in row is the catalogue row here, not a client invention',
  );
  assert.equal(
    newSessionEngine(catalogue, useStore.getState().server, useStore.getState().agentSelection),
    expected.new_session_engine,
  );

  // The list filter stays 所有 agent: `?agent=nini` is a 404 on a single-profile
  // daemon (`unknown_agent`), and an empty sidebar is not an acceptable fix.
  assert.equal(useStore.getState().agentFilter, expected.list_filter);

  // The price of asking: one request beside info + first page + snapshot.
  assert.equal(calls.length, expected.total_requests, `calls=${JSON.stringify(pathsOf())}`);
  assert.equal(countOf('/api/info'), 1);
  assert.equal(countOf('/api/sessions'), 1);
  assert.equal(pathsOf().filter((p) => p.endsWith('/snapshot')).length, 1);
});

test('built-in only: no extra request at all, the synthesised Nini row', async () => {
  reset(CASES.builtin_only);
  const expected = scenario.expected;

  await connect();
  await flush();

  // b) the cost proof: this daemon sends nothing for a catalogue it cannot have.
  assert.equal(
    countOf('/api/agents'),
    expected.catalogue_requests,
    `built-in-only daemon must not ask, calls=${JSON.stringify(pathsOf())}`,
  );
  assert.equal(useStore.getState().agents, null, 'no catalogue was read');
  assert.equal(calls.length, expected.total_requests, `calls=${JSON.stringify(pathsOf())}`);

  // … and the selector is still one usable row.
  const rows = engineChoices(useStore.getState().agents, useStore.getState().server);
  assert.deepEqual(
    rows.map((row) => row.id),
    expected.picker_rows,
  );
  assert.equal(rows[0].synthesized, expected.picker_first_synthesized);
  assert.equal(
    newSessionEngine(null, useStore.getState().server, null),
    expected.new_session_engine,
  );
  assert.equal(useStore.getState().agentFilter, expected.list_filter);
});

for (const [label, reply] of [
  ['404', '404'],
  ['an empty list', 'empty'],
]) {
  test(`directory ${label}: the synthesised Nini row stays usable`, async () => {
    reset(CASES.single_external, reply);

    await connect();
    await flush();

    assert.equal(countOf('/api/agents'), 1, 'the client still asked (adapter daemon)');
    if (reply === '404') {
      assert.equal(useStore.getState().agents, null, 'no catalogue to render');
      assert.ok(useStore.getState().agentsError, 'a 404 is recorded, never a crash');
    } else {
      // An empty answer is a catalogue with no rows — `engineChoices`/the picker
      // must treat it exactly like `null` (one synthesised row, no error toast).
      assert.equal(useStore.getState().agents?.items.length, 0, 'no rows to render');
      assert.equal(useStore.getState().agentsError, undefined);
    }

    // c) the picker keeps exactly one row, and it is the client's own.
    const rows = engineChoices(useStore.getState().agents, useStore.getState().server);
    assert.deepEqual(
      rows.map((row) => row.id),
      ['nini'],
    );
    assert.equal(rows[0].synthesized, true);
    assert.equal(
      newSessionEngine(useStore.getState().agents, useStore.getState().server, null),
      'nini',
    );

    // … and creating a session still works: no `agent` field on the wire, i.e.
    // the pre-ADR-0006 request body the daemon has always accepted.
    await useStore.getState().newSession('no catalogue');
    await flush();
    const created = calls.find((call) => call.method === 'POST' && call.path === '/api/sessions');
    assert.ok(created, 'POST /api/sessions was sent');
    const body = JSON.parse(created.body ?? '{}');
    assert.equal('agent' in body, false, `body=${created.body}`);
    assert.equal(useStore.getState().activeSessionId, 'ses_new');
  });
}

test('the App replays the same fixture numbers (d)', () => {
  // The mobile test (`apps/mobile/scripts/agent-directory.test.mjs`) reads this
  // very file; these are the numbers it asserts, spelled out here so a fixture
  // edit that only one client follows fails in both places.
  assert.deepEqual(CASES.single_external.expected.picker_rows, ['nini', 'opencode']);
  assert.equal(CASES.single_external.expected.catalogue_requests, 1);
  assert.equal(CASES.single_external.expected.total_requests, 4);
  assert.deepEqual(CASES.builtin_only.expected.picker_rows, ['nini']);
  assert.equal(CASES.builtin_only.expected.catalogue_requests, 0);
  assert.equal(CASES.builtin_only.expected.total_requests, 3);
});

test('T1035: an adapter daemon issues /api/agents beside the first page, never before it', async () => {
  // Measurement shape: hold `/api/agents` open, start a connect, and check the
  // first `/api/sessions` is already on the wire. `bootstrap` fires `loadAgents`
  // with `void` on the single-profile adapter path (no `?agent=` depends on the
  // answer), so the +1 request overlaps the first page instead of delaying it.
  reset(CASES.single_external);
  let release;
  agentsGate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const connecting = connect();
    await flush();
    const paths = pathsOf();
    const agentsAt = paths.indexOf('/api/agents');
    const sessionsAt = paths.indexOf('/api/sessions');
    assert.ok(agentsAt >= 0, `agents request missing: ${JSON.stringify(paths)}`);
    assert.ok(
      sessionsAt >= 0,
      `first page must be issued while /api/agents is still pending: ${JSON.stringify(paths)}`,
    );
    assert.ok(agentsAt < sessionsAt, `agents is fired before the page: ${JSON.stringify(paths)}`);
    release();
    await connecting;
    await flush();
    assert.equal(countOf('/api/agents'), 1);
  } finally {
    if (release) release();
    agentsGate = null;
  }
});

test('T1036: needsAgentCatalogue is one predicate across both ends (one-end drift fails)', () => {
  // T840 owns the rule; this pins the *text* so changing only one end can no
  // longer stay green on both (the shared fixture only pins equal numbers).
  const read = (relative) => readFileSync(path.join(repoRoot, relative), 'utf8');
  const bodyOf = (source, label) => {
    const start = source.indexOf('export function needsAgentCatalogue(');
    assert.ok(start >= 0, `${label}: needsAgentCatalogue missing`);
    const open = source.indexOf('{', source.indexOf('): boolean', start));
    assert.ok(open > start, `${label}: needsAgentCatalogue body not found`);
    const end = source.indexOf('\n}', open);
    assert.ok(end > open, `${label}: needsAgentCatalogue body not closed`);
    return source
      .slice(open + 1, end)
      .replace(/\s+/g, ' ')
      .trim();
  };
  const webAgents = read('apps/web/src/lib/agents.ts');
  const mobileAgents = read('apps/mobile/src/agents/agents.ts');
  const web = bodyOf(webAgents, 'web');
  const mobile = bodyOf(mobileAgents, 'mobile');
  assert.equal(
    web,
    mobile,
    'needsAgentCatalogue diverged across ends (T1036).\n' +
      `  web   : ${web}\n` +
      `  mobile: ${mobile}\n` +
      '若本次改了判据：两端必须同步改（apps/web/src/lib/agents.ts 与 ' +
      'apps/mobile/src/agents/agents.ts），并同步 fixtures/agents/single-agent-directory.json。',
  );
  for (const source of [web, mobile]) {
    assert.match(source, /isMultiAgent\(info\.capabilities\)/);
    assert.match(source, /info\.runtime === ADAPTER_RUNTIME/);
  }
  assert.match(webAgents, /export const ADAPTER_RUNTIME = 'adapter';/);
  assert.match(mobileAgents, /export const ADAPTER_RUNTIME = 'adapter';/);
  // The intentional UI difference (Web dropdown vs App agent-chip + sheet) is
  // written down where the dropdown lives, so a future reader does not "fix" it.
  const sessionFilters = read('apps/web/src/components/SessionFilters.tsx');
  assert.match(sessionFilters, /T1036/);
  assert.match(sessionFilters, /agent-chip/);
  assert.match(sessionFilters, /ProjectFilterSheet/);
});
