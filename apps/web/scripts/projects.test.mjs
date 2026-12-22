#!/usr/bin/env node
/**
 * Projects — “pick a project to scope the session list” (web/desktop).
 *
 *   node apps/web/scripts/projects.test.mjs
 *
 * The daemon side is additive and *not* assumed: `GET /api/projects` is behind
 * the `projects.list` capability bit, and `GET /api/sessions?project=<id>`
 * filters `items` + `pinned`. This suite pins the client contract:
 *
 *   1. no capability ⇒ no switcher **and** not one request carries `project`
 *      (a stored pick from an earlier session must not leak onto the wire);
 *   2. capability present ⇒ the switcher offers 全部项目 + every project by
 *      name with its session count;
 *   3. picking a project scopes the *next* page and every older page;
 *   4. switching projects clears the rows + the keyset cursor, aborts the old
 *      scope's reads and sends exactly one new list request;
 *   5. the pick survives a reload (localStorage → next connect);
 *   6. the conversation header is `项目名 · 相对路径` (project name alone when
 *      `path` is empty) and follows a PATCH acknowledgement that replaces the
 *      row (a `cwd`/`path` change re-renders immediately);
 *   7. `404 project_not_found` drops the pick, says it once and answers the
 *      same call unscoped;
 *   8. without a pick the URL is byte-for-byte the pre-project one
 *      (`/api/sessions?limit=30`, `…&before=<cursor>`), and a scoped page is
 *      indistinguishable from an SDK-parsed one.
 *
 * The store + reducer are compiled to a temp dir with the workspace `tsc`
 * (same harness as `request-hygiene.test.mjs`); `fetch`, `WebSocket` and
 * `localStorage` are fakes.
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-projects-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

// Compile the store against the workspace SDK source (Vite's alias), exactly
// like the running console — not against a stale dist build.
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

const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const PROJECTS = [
  {
    id: 'prj_nini',
    path: '/work/nini',
    name: 'nini',
    remote: 'origin',
    last_used: '2026-12-07T10:00:00.000Z',
    sessions: 2,
  },
  {
    id: 'prj_web',
    path: '/work/web',
    name: 'web',
    remote: null,
    last_used: '2026-12-06T10:00:00.000Z',
    sessions: 1,
  },
];

const row = (id, project_id, cwd, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  cwd,
  model: null,
  status: 'idle',
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:02.000Z',
  project_id,
  path: '',
  ...extra,
});

const SESSIONS = [
  row('ses_a', 'prj_nini', '/work/nini'),
  row('ses_b', 'prj_nini', '/work/nini/apps', { path: 'apps' }),
  row('ses_web', 'prj_web', '/work/web'),
];

const CAPS = ['files', 'pty', 'projects.list', 'projects.select'];

/** Mutable per-test daemon behaviour. */
let capabilities = CAPS;
let gone = new Set();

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
      capabilities,
    });
  }
  if (pathname === '/api/projects') {
    if (!capabilities.includes('projects.list')) {
      return jsonResponse({ code: 'not_found', message: 'no projects' }, 404);
    }
    return jsonResponse({ items: PROJECTS });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    const project = searchParams.get('project');
    if (searchParams.get('before')) {
      return jsonResponse({ items: [], has_more: false, next_before: null, pinned: [] });
    }
    if (project) {
      if (gone.has(project)) {
        return jsonResponse({ code: 'project_not_found', message: '项目不存在' }, 404);
      }
      const items = SESSIONS.filter((session) => session.project_id === project);
      return jsonResponse({
        items,
        has_more: true,
        next_before: project === 'prj_web' ? 'web_cur' : 'cur1',
        pinned: [],
      });
    }
    return jsonResponse({ items: SESSIONS, has_more: true, next_before: 'cur1', pinned: [] });
  }
  const patch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (patch && method === 'PATCH') {
    const id = patch[1];
    const base = SESSIONS.find((session) => session.id === id) ?? SESSIONS[0];
    // The service answers with the authoritative row: same id, new cwd/path.
    return jsonResponse({
      ...base,
      cwd: '/work/nini/packages/web',
      path: 'packages/web',
      ...(init?.body ? JSON.parse(String(init.body)) : {}),
    });
  }
  const match = /^\/api\/sessions\/([^/]+)\/(snapshot|queue)$/.exec(pathname);
  if (match) {
    const session = SESSIONS.find((item) => item.id === match[1]) ?? SESSIONS[0];
    if (match[2] === 'queue') return jsonResponse({ items: [] });
    return jsonResponse({
      session,
      messages: [],
      parts: [],
      last_seq: 7,
      has_more: false,
      oldest_seq: null,
    });
  }
  return jsonResponse({ code: 'not_found', message: pathname }, 404);
}

/** Minimal `Storage` the modules read through `globalThis.localStorage`. */
const storage = new Map();
const fakeStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => void storage.set(key, String(value)),
  removeItem: (key) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};

globalThis.localStorage = fakeStorage;
globalThis.window = { localStorage: fakeStorage };
globalThis.fetch = fakeFetch;
globalThis.WebSocket = FakeWebSocket;

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const sdk = await import(pathToFileURL(sdkOut).href);
const {
  canSelectProject,
  isProjectGone,
  parseProjects,
  parseSessionsPage,
  projectSwitcherModel,
  readSelectedProject,
  relativeSessionPath,
  sessionHeaderLocation,
  sessionLocationLine,
  sessionsListPath,
  writeSelectedProject,
} = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/projects.js')).href);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function reset({ caps = CAPS, stored = {}, goneIds = [] } = {}) {
  useStore.getState().disconnect();
  capabilities = caps;
  gone = new Set(goneIds);
  storage.clear();
  for (const [key, value] of Object.entries(stored)) storage.set(key, value);
  calls.length = 0;
  FakeWebSocket.instances = [];
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

/** List reads only (`/api/sessions`, not `/snapshot` / `/queue`). */
const listCalls = () => calls.filter((call) => call.path === '/api/sessions');

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1. capability gate                                                         */
/* -------------------------------------------------------------------------- */

test('without projects.list: no switcher and not one request carries ?project', async () => {
  // A pick saved by a newer daemon must not leak onto an older one's wire.
  reset({ caps: ['files', 'pty'], stored: { 'nini.web.project': 'prj_web' } });
  await connect();
  await flush();
  await useStore.getState().loadMoreSessions();
  await flush();

  assert.equal(calls.filter((call) => call.path === '/api/projects').length, 0, 'no /api/projects');
  const lists = listCalls();
  assert.ok(lists.length >= 2, 'first page + one older page');
  for (const call of lists) {
    assert.equal(call.search.includes('project'), false, `unscoped: ${call.search}`);
  }
  assert.equal(lists[0].search, '?limit=30');
  assert.equal(lists[1].search, '?limit=30&before=cur1');

  const state = useStore.getState();
  assert.equal(state.projects, null);
  assert.equal(state.selectedProject, 'prj_web', 'the pick is remembered…');
  assert.equal(
    projectSwitcherModel({
      capabilities: state.server?.capabilities,
      projects: state.projects,
      selected: state.selectedProject,
    }),
    null,
    '…but the switcher does not render',
  );
});

/* -------------------------------------------------------------------------- */
/* 2. switcher model                                                          */
/* -------------------------------------------------------------------------- */

test('with projects.list: 全部项目 + one entry per project (name + count)', async () => {
  reset();
  await connect();
  await flush();

  const state = useStore.getState();
  assert.deepEqual(
    state.projects.map((project) => [project.id, project.name, project.sessions]),
    [
      ['prj_nini', 'nini', 2],
      ['prj_web', 'web', 1],
    ],
  );

  const model = projectSwitcherModel({
    capabilities: state.server?.capabilities,
    projects: state.projects,
    selected: state.selectedProject,
  });
  assert.ok(model, 'the switcher renders');
  assert.equal(model.options.length, 3);
  assert.deepEqual(
    model.options.map((option) => [option.value, option.name, option.count]),
    [
      ['', '', 3],
      ['prj_nini', 'nini', 2],
      ['prj_web', 'web', 1],
    ],
  );
  assert.match(model.options[0].label, /^全部项目/);
  assert.match(model.options[1].label, /^nini.*2/);
  assert.match(model.options[2].label, /^web.*1/);
  assert.equal(model.selected, '', 'the first paint is 全部项目');
});

/* -------------------------------------------------------------------------- */
/* 2b. T1362 — the new-session project dropdown reads the same model          */
/* -------------------------------------------------------------------------- */

test('T1362: new-session project selector shares the scope model and the projects.select gate', async () => {
  reset({ stored: { 'nini.web.project': 'prj_web' } });
  await connect();
  await flush();
  const state = useStore.getState();
  assert.equal(state.selectedProject, 'prj_web');
  const model = projectSwitcherModel({
    capabilities: state.server?.capabilities,
    projects: state.projects,
    selected: state.selectedProject,
  });
  assert.equal(model.selected, 'prj_web');
  assert.equal(model.options.find((option) => option.value === model.selected)?.name, 'web');
  assert.deepEqual(
    model.options.map((option) => option.value),
    ['', 'prj_nini', 'prj_web'],
  );

  // Listing projects is not selecting one: the selector gate needs the bit
  // (or an effective snapshot that grants it).
  assert.equal(canSelectProject(['files', 'projects.list']), false);
  assert.equal(canSelectProject(['files', 'projects.list', 'projects.select']), true);
  assert.equal(
    canSelectProject(['files', 'projects.list'], {
      capabilities: ['projects.list', 'projects.select'],
      source: 'host',
    }),
    true,
    'effective grants select on a host',
  );
});

/* -------------------------------------------------------------------------- */
/* 3. the scope reaches first page and every older page                       */
/* -------------------------------------------------------------------------- */

test('picking a project scopes the next list call and the paging call', async () => {
  reset();
  await connect();
  await flush();
  calls.length = 0;

  await useStore.getState().selectProject('prj_web');
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1, `one list read, got ${JSON.stringify(lists)}`);
  assert.equal(lists[0].search, '?limit=30&project=prj_web');
  assert.deepEqual(useStore.getState().sessionOrder, ['ses_web']);

  await useStore.getState().loadMoreSessions();
  await flush();
  const paging = listCalls()[1];
  assert.ok(paging, 'an older page was requested');
  // `web_cur` is the cursor the scoped first page returned — proof the pager
  // follows the scoped page's own cursor, not a leftover from 全部项目.
  assert.equal(paging.search, '?limit=30&before=web_cur&project=prj_web');
});

/* -------------------------------------------------------------------------- */
/* 4. switching clears + resets + one request                                 */
/* -------------------------------------------------------------------------- */

test('switching projects clears the list and the cursor, then fetches once', async () => {
  reset();
  await connect();
  await flush();
  await useStore.getState().selectProject('prj_nini');
  await flush();
  assert.deepEqual(useStore.getState().sessionOrder, ['ses_a', 'ses_b']);
  assert.equal(useStore.getState().sessionCursor, 'cur1');

  calls.length = 0;
  await useStore.getState().selectProject('prj_web');
  await flush();

  const lists = listCalls();
  assert.equal(lists.length, 1, `exactly one new list read, got ${JSON.stringify(lists)}`);
  assert.equal(lists[0].search, '?limit=30&project=prj_web');

  const state = useStore.getState();
  assert.deepEqual(state.sessionOrder, ['ses_web'], 'the old rows are gone');
  assert.equal(state.sessions.ses_b, undefined, 'the previous project’s rows are dropped');
  assert.equal(state.sessionCursor, 'web_cur', 'the cursor restarted from the new page');
  assert.notEqual(state.sessionCursor, 'cur1');
  // The open conversation is dropped rather than silently replaced: switching
  // the *filter* must not switch what the user is reading (same rule as the
  // phone). It stays open only when the new scope still lists it.
  assert.equal(state.activeSessionId, undefined);

  // Switching back to 全部项目 opens the newest session again: nothing was
  // open, so the list's first row is the honest default (bootstrap rule).
  await useStore.getState().selectProject(null);
  await flush();
  assert.equal(useStore.getState().activeSessionId, 'ses_a');
  assert.equal(storage.has('nini.web.project'), false, '全部项目 clears the stored pick');
});

/* -------------------------------------------------------------------------- */
/* 5. persistence                                                             */
/* -------------------------------------------------------------------------- */

test('the pick is persisted and re-read by the next connect', async () => {
  reset();
  await connect();
  await flush();
  await useStore.getState().selectProject('prj_web');
  await flush();
  assert.equal(readSelectedProject(), 'prj_web');
  assert.equal(storage.get('nini.web.project'), 'prj_web');

  useStore.getState().disconnect();
  calls.length = 0;
  await connect();
  await flush();

  assert.equal(useStore.getState().selectedProject, 'prj_web');
  assert.equal(listCalls()[0].search, '?limit=30&project=prj_web');
});

test('clearing the pick removes the stored key (全部项目 survives a reload)', async () => {
  reset({ stored: { 'nini.web.project': 'prj_web' } });
  writeSelectedProject(null);
  assert.equal(readSelectedProject(), null);
  assert.equal(storage.has('nini.web.project'), false);
});

/* -------------------------------------------------------------------------- */
/* 6. the conversation header                                                 */
/* -------------------------------------------------------------------------- */

test('the header renders 项目名 · 相对路径, or the project name when path is empty', async () => {
  assert.equal(
    sessionLocationLine({
      path: 'packages/web/src/app.ts',
      projectName: 'nini',
      projectPath: '/work/nini',
    }),
    'nini · packages/web/src/app.ts',
  );
  assert.equal(sessionLocationLine({ path: '', projectName: 'nini' }), 'nini', 'empty path');
  assert.equal(sessionLocationLine({ path: null, projectName: 'web' }), 'web', 'null path');
  assert.equal(
    sessionLocationLine({ path: '/work/nini', projectName: 'nini', projectPath: '/work/nini' }),
    'nini',
    'a session at the project root',
  );
  assert.equal(relativeSessionPath('/work/nini/apps', '/work/nini'), 'apps');

  reset();
  await connect();
  await flush();
  const capabilitiesNow = useStore.getState().server?.capabilities;
  const projectsNow = useStore.getState().projects;
  assert.equal(
    sessionHeaderLocation({
      capabilities: capabilitiesNow,
      projects: projectsNow,
      session: { project_id: 'prj_nini', path: 'apps', cwd: '/work/nini/apps' },
    }),
    'nini · apps',
  );
  assert.equal(
    sessionHeaderLocation({
      capabilities: capabilitiesNow,
      projects: projectsNow,
      session: { project_id: 'prj_nini', path: '', cwd: '/work/nini' },
    }),
    'nini',
  );
  // Without the capability the view keeps the pre-project `· <cwd>` text.
  assert.equal(
    sessionHeaderLocation({
      capabilities: ['files'],
      projects: null,
      session: { project_id: 'prj_nini', path: 'apps', cwd: '/work/nini/apps' },
    }),
    null,
  );
});

test('a PATCH acknowledgement that moves cwd/path re-renders the header at once', async () => {
  reset();
  await connect();
  await flush();
  assert.equal(useStore.getState().sessions.ses_a.path ?? '', '');

  await useStore.getState().setSessionModel('ses_a', 'openai/gpt-x');
  await flush();

  const updated = useStore.getState().sessions.ses_a;
  // `parseSession` must keep the project fields the PATCH dump carried.
  assert.equal(updated.path, 'packages/web');
  assert.equal(updated.cwd, '/work/nini/packages/web');
  assert.equal(updated.model, 'openai/gpt-x');
  assert.equal(
    sessionHeaderLocation({
      capabilities: useStore.getState().server?.capabilities,
      projects: useStore.getState().projects,
      session: updated,
    }),
    'nini · packages/web',
  );
});

/* -------------------------------------------------------------------------- */
/* 7. 404 project_not_found                                                   */
/* -------------------------------------------------------------------------- */

test('404 project_not_found: drop the pick, say it once, answer unscoped', async () => {
  reset({ goneIds: ['prj_web'] });
  await connect();
  await flush();
  const before = useStore.getState().toasts.length;
  calls.length = 0;

  await useStore.getState().selectProject('prj_web');
  await flush();

  const state = useStore.getState();
  assert.equal(state.selectedProject, null, 'back to 全部项目');
  assert.equal(storage.has('nini.web.project'), false, 'the stored pick is cleared');

  const lists = listCalls();
  assert.equal(lists[0].search, '?limit=30&project=prj_web', 'the scoped call 404s');
  assert.equal(lists[1].search, '?limit=30', 'the same call is answered unscoped');
  assert.deepEqual(state.sessionOrder, ['ses_a', 'ses_b', 'ses_web'], 'the full list is back');

  const notices = useStore.getState().toasts.filter((toast) => /已不存在/.test(toast.text));
  assert.equal(notices.length, 1, 'one notice, not one per read');
  assert.equal(useStore.getState().toasts.length, before + 1);
  assert.equal(
    state.projects.some((project) => project.id === 'prj_web'),
    false,
    'list updated',
  );

  // Nothing is scoped again afterwards.
  calls.length = 0;
  await useStore.getState().refreshSessions({ cache: false });
  await flush();
  assert.equal(listCalls()[0].search, '?limit=30');
  assert.equal(useStore.getState().toasts.filter((toast) => /已不存在/.test(toast.text)).length, 1);
});

/* -------------------------------------------------------------------------- */
/* 8. byte-identical unscoped wire                                            */
/* -------------------------------------------------------------------------- */

test('without a pick the URL is byte-for-byte the pre-project one', async () => {
  // The exact strings the console sent before projects existed.
  assert.equal(sessionsListPath({ limit: 30 }), '/api/sessions?limit=30');
  assert.equal(
    sessionsListPath({ limit: 30, before: 'cur1' }),
    '/api/sessions?limit=30&before=cur1',
  );
  assert.equal(sessionsListPath({ limit: 30, project: null }), '/api/sessions?limit=30');
  assert.equal(sessionsListPath({ limit: 30, project: '  ' }), '/api/sessions?limit=30');
  assert.equal(
    sessionsListPath({ limit: 30, before: 'cur1', project: 'prj_web' }),
    '/api/sessions?limit=30&before=cur1&project=prj_web',
  );

  reset();
  await connect();
  await flush();
  assert.equal(listCalls()[0].search, '?limit=30');
  await useStore.getState().loadMoreSessions();
  await flush();
  assert.equal(listCalls()[1].search, '?limit=30&before=cur1');
});

test('a scoped page is indistinguishable from an SDK-parsed page', async () => {
  const body = {
    items: [{ id: 'ses_x', title: 'X' }],
    has_more: true,
    next_before: 'n1',
    pinned: [{ id: 'ses_p', title: 'P' }],
  };
  // The SDK's own fold (one fake transport that returns the same body).
  const sdkClient = sdk.NiniClient.fromTransport({
    kind: 'mock',
    request: async () => body,
  });
  const viaSdk = await sdkClient.listSessions(30, null);
  const scoped = parseSessionsPage(body);

  assert.deepEqual([...scoped], [...viaSdk], 'the item arrays agree');
  assert.deepEqual(scoped.items, viaSdk.items);
  assert.equal(scoped.hasMore, viaSdk.hasMore);
  assert.equal(scoped.nextBefore, viaSdk.nextBefore);
  assert.deepEqual(scoped.pinned, viaSdk.pinned);
  assert.deepEqual(Object.keys(scoped), Object.keys(viaSdk), 'only indices are enumerable');
  for (const key of ['items', 'hasMore', 'nextBefore', 'pinned']) {
    assert.equal(
      Object.getOwnPropertyDescriptor(scoped, key).enumerable,
      Object.getOwnPropertyDescriptor(viaSdk, key).enumerable,
      `${key} enumerability`,
    );
  }
  // A body without `pinned` must not invent one (absence = “no news”).
  const noPins = parseSessionsPage({ items: [], has_more: false });
  assert.equal('pinned' in noPins, false);
});

test('parseProjects tolerates the envelope and fills a missing name from the path', () => {
  const parsed = parseProjects({
    items: [
      { id: 'prj_1', path: '/work/api/', sessions: '7' },
      { id: '', path: '/work/nope' },
      { id: 'prj_2', path: '', name: 'named', remote: 'git@x:y' },
    ],
  });
  assert.deepEqual(
    parsed.map((project) => [project.id, project.name, project.sessions, project.remote]),
    [
      ['prj_1', 'api', 7, null],
      ['prj_2', 'named', 0, 'git@x:y'],
    ],
  );
  assert.deepEqual(parseProjects([{ id: 'prj_3', name: 'bare' }]).length, 1, 'bare arrays');
  assert.equal(isProjectGone({ code: 'project_not_found' }), true);
  assert.equal(isProjectGone({ status: 404, body: { code: 'project_not_found' } }), true);
  assert.equal(isProjectGone({ status: 404, code: 'not_found' }), false);
  assert.equal(isProjectGone(new Error('network')), false);
});
