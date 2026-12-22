#!/usr/bin/env node
/**
 * A new session inherits the selected project (web/desktop, contract §3.1).
 *
 *   node apps/web/scripts/create-project.test.mjs
 *
 * `POST /api/sessions` grew an **optional** `project` field:
 *
 *   | request                    | result                                        |
 *   |----------------------------|-----------------------------------------------|
 *   | `project` only             | cwd = project root, filed under it (path="")  |
 *   | `project` + cwd in root    | cwd kept, `path` relative to the root         |
 *   | `project` + cwd outside    | 422 cwd_outside_project, nothing written      |
 *   | unknown `project`          | 404 project_not_found                         |
 *   | no `project`               | byte-for-byte today's request                 |
 *
 * This suite pins the client half:
 *
 *   1. picked project + `projects.list` ⇒ the body carries `project` and **no
 *      `cwd`** (the daemon fills the root);
 *   2. no pick ⇒ the body is byte-for-byte the pre-project one (`{title}` only);
 *   3. no `projects.list` ⇒ `project` is never sent, even with a stored pick;
 *   4. `501 projects_unsupported` ⇒ one automatic retry without `project`, the
 *      readable notice, and no `project` for the rest of the connection;
 *   5. `422 cwd_outside_project` / `404 project_not_found` ⇒ readable copy and
 *      no session in the list (nothing was created);
 *   6. after a filed create the response row is **inserted first** and the row is
 *      visible before anything else happens; the scoped first page (`?project=`)
 *      is then re-read **in the background**, silently, as a merge — a refresh
 *      that fails or answers stale never drops or reorders the inserted row.
 *      No project filter (or the 501 fallback) sends no such request.
 *
 * The store + reducer are compiled to a temp dir with the workspace `tsc` (same
 * harness as `projects.test.mjs`); `fetch`, `WebSocket` and `localStorage` are
 * fakes.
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-create-project-'));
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

// `tsc` keeps the bare workspace specifiers verbatim; point the emit at the
// compiled sources of the same program (`@nini/sdk-ts`, `@nini/client-data`).
rewriteWorkspaceSpecifiers(path.join(buildDir, 'apps'), buildDir);

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const PROJECTS = [
  { id: 'prj_nini', path: '/work/nini', name: 'nini', remote: 'origin', sessions: 2 },
  { id: 'prj_web', path: '/work/web', name: 'web', remote: null, sessions: 1 },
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

const BASE_ROWS = [
  row('ses_a', 'prj_nini', '/work/nini'),
  row('ses_b', 'prj_nini', '/work/nini/apps', { path: 'apps' }),
  row('ses_web', 'prj_web', '/work/web'),
];

const CAPS = ['files', 'pty', 'projects.list', 'projects.select'];

/** Per-test daemon behaviour. */
let capabilities = CAPS;
let createMode = 'ok';
/** How the scoped list read (`GET /api/sessions?project=`) answers. */
let listMode = 'ok'; // 'ok' | 'fail' | 'hang' | 'stale'
/** Only the read *after* a create is calibrated by `listMode`; the bootstrap
 *  read (`connect()`) must stay healthy or nothing else can run. */
let listArmed = false;
/** The visible order at the moment the list read left the client. */
let orderAtListRead = null;
/** Resolvers for a `hang` list read, so a test can end it deliberately. */
let hangResolvers = [];
/** Rows `POST /api/sessions` created during a test (newest first). */
let createdRows = [];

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

/** Every request that left the client, bodies included for POST. */
const calls = [];
/** Bodies of the `POST /api/sessions` calls, in order. */
const posts = [];

const allRows = () => [...createdRows, ...BASE_ROWS];

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const { pathname, searchParams } = parsed;
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, path: pathname, search: parsed.search, body });
  if (pathname === '/api/sessions' && method === 'POST') posts.push(body ?? {});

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
  if (pathname === '/api/sessions' && method === 'POST') {
    if (body?.project && createMode === 'unsupported') {
      return jsonResponse(
        { code: 'projects_unsupported', message: 'this runtime cannot file sessions' },
        501,
      );
    }
    if (body?.project && createMode === 'outside') {
      return jsonResponse({ code: 'cwd_outside_project', message: 'cwd outside' }, 422);
    }
    if (body?.project && createMode === 'gone') {
      return jsonResponse({ code: 'project_not_found', message: 'no project' }, 404);
    }
    const project = body?.project
      ? (PROJECTS.find((item) => item.id === body.project) ?? null)
      : null;
    const created = {
      id: `ses_new_${createdRows.length + 1}`,
      title: body?.title ?? '未命名会话',
      // A filed create answers with the project root (the request carried no
      // `cwd`); an unscoped create keeps the daemon workspace rule.
      cwd: project ? project.path : '/work/nini',
      model: null,
      status: 'idle',
      created_at: '2026-12-07T12:00:00.000Z',
      updated_at: `2026-12-07T12:00:0${createdRows.length}Z`,
      project_id: project ? project.id : 'prj_nini',
      path: '',
    };
    createdRows.unshift(created);
    return jsonResponse(created, 201);
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    const project = searchParams.get('project');
    const items = project
      ? allRows().filter((session) => session.project_id === project)
      : allRows();
    if (project && listArmed) {
      // The scoped read is the *background calibration* after a filed create:
      // remember what the user could already see when it left the client, then
      // behave per `listMode` (ok / 500 / never resolves / stale page).
      orderAtListRead = useStore.getState().sessionOrder.slice();
      if (listMode === 'fail') return jsonResponse({ code: 'boom', message: 'list down' }, 500);
      if (listMode === 'stale') {
        // A response that started before the row was written: the created row is
        // simply not in it.
        return jsonResponse({
          items: items.filter((session) => !createdRows.some((row) => row.id === session.id)),
          has_more: false,
          next_before: null,
          pinned: [],
        });
      }
      if (listMode === 'hang') {
        return new Promise((resolve) => {
          hangResolvers.push(() =>
            resolve(jsonResponse({ items, has_more: false, next_before: null, pinned: [] })),
          );
        });
      }
    }
    return jsonResponse({ items, has_more: false, next_before: null, pinned: [] });
  }
  const match = /^\/api\/sessions\/([^/]+)\/(snapshot|queue)$/.exec(pathname);
  if (match) {
    const session = allRows().find((item) => item.id === match[1]) ?? BASE_ROWS[0];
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
const { createProjectFailureCopy, createProjectValue, isProjectsUnsupported } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/projects.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function reset({ caps = CAPS, stored = {}, mode = 'ok', list = 'ok' } = {}) {
  useStore.getState().disconnect();
  for (const resume of hangResolvers) resume();
  hangResolvers = [];
  orderAtListRead = null;
  listMode = list;
  listArmed = false;
  capabilities = caps;
  createMode = mode;
  createdRows = [];
  storage.clear();
  for (const [key, value] of Object.entries(stored)) storage.set(key, value);
  calls.length = 0;
  posts.length = 0;
  FakeWebSocket.instances = [];
}

const connect = () =>
  useStore.getState().connectLive({ mode: 'direct', baseUrl: 'http://local', token: 't' });

const toastsSince = (index) =>
  useStore
    .getState()
    .toasts.slice(index)
    .map((toast) => toast.text);

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* 1. the picked project reaches the body, and `cwd` never does               */
/* -------------------------------------------------------------------------- */

test('a picked project sends `project` and no `cwd`', async () => {
  reset({ stored: { 'nini.web.project': 'prj_nini' } });
  await connect();
  await flush();
  assert.equal(useStore.getState().selectedProject, 'prj_nini');

  await useStore.getState().newSession('修一下登录');
  await flush();

  assert.equal(posts.length, 1, `one create, got ${JSON.stringify(posts)}`);
  assert.equal(posts[0].project, 'prj_nini', 'the id the switcher carries');
  assert.equal('cwd' in posts[0], false, 'the daemon fills the project root');
  assert.equal(posts[0].title, '修一下登录');

  const state = useStore.getState();
  assert.equal(state.sessions.ses_new_1.cwd, '/work/nini', 'the response row is kept');
  assert.equal(state.activeSessionId, 'ses_new_1');
});

/* -------------------------------------------------------------------------- */
/* 1b. T1362 — the UI pick (selectProject) reaches the next new session      */
/* -------------------------------------------------------------------------- */

test('selectProject() scopes the list and the next POST carries that project', async () => {
  reset();
  await connect();
  await flush();
  assert.equal(useStore.getState().selectedProject, null);

  // The new-session project dropdown calls exactly this store action.
  await useStore.getState().selectProject('prj_web');
  await flush();
  assert.equal(useStore.getState().selectedProject, 'prj_web');
  assert.equal(storage.get('nini.web.project'), 'prj_web', 'the pick is persisted');

  await useStore.getState().newSession('切项目后');
  await flush();

  assert.equal(posts.length, 1, `one create, got ${JSON.stringify(posts)}`);
  assert.equal(posts[0].project, 'prj_web', 'the newly selected project is sent');
  assert.equal('cwd' in posts[0], false, 'the daemon fills the project root');
  assert.equal(useStore.getState().sessions.ses_new_1.project_id, 'prj_web');
  assert.equal(
    calls.filter((call) => call.method === 'PATCH').length,
    0,
    'picking a project for a new session never PATCHes anything',
  );
});

/* -------------------------------------------------------------------------- */
/* 2. no pick ⇒ today's body, byte for byte                                   */
/* -------------------------------------------------------------------------- */

test('without a pick the create body is byte-for-byte the pre-project one', async () => {
  reset();
  await connect();
  await flush();
  assert.equal(useStore.getState().selectedProject, null);

  await useStore.getState().newSession('新会话');
  await flush();

  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { title: '新会话' }, 'exactly the old {title} body');
  assert.deepEqual(Object.keys(posts[0]), ['title'], 'no project / cwd / agent key');
  // An unscoped create is not a reason to re-read the list.
  assert.equal(
    calls.filter((call) => call.path === '/api/sessions' && call.method === 'GET').length,
    1,
    'only bootstrap read the list',
  );
});

/* -------------------------------------------------------------------------- */
/* 3. no capability ⇒ never send `project`, even with a stored pick           */
/* -------------------------------------------------------------------------- */

test('without projects.list a stored pick does not reach the create body', async () => {
  reset({ caps: ['files', 'pty'], stored: { 'nini.web.project': 'prj_web' } });
  await connect();
  await flush();

  await useStore.getState().newSession('无能力位');
  await flush();

  assert.equal(posts.length, 1);
  assert.equal('project' in posts[0], false, `got ${JSON.stringify(posts[0])}`);
  assert.equal(useStore.getState().sessions.ses_new_1.project_id, 'prj_nini');
});

/* -------------------------------------------------------------------------- */
/* 4. 501 projects_unsupported ⇒ remember + retry once without `project`      */
/* -------------------------------------------------------------------------- */

test('501 projects_unsupported retries without `project` and says so, this connection only', async () => {
  reset({ stored: { 'nini.web.project': 'prj_nini' }, mode: 'unsupported' });
  await connect();
  await flush();
  const toastIndex = useStore.getState().toasts.length;
  calls.length = 0;

  await useStore.getState().newSession('降级');
  await flush();

  assert.equal(posts.length, 2, 'the scoped attempt, then one retry');
  assert.equal(posts[0].project, 'prj_nini', 'first attempt carries project');
  assert.equal('project' in posts[1], false, 'the retry is the pre-project body');
  assert.deepEqual(toastsSince(toastIndex), ['该服务不支持项目归档，已按默认目录创建']);
  assert.equal(useStore.getState().sessionOrder[0], 'ses_new_1', 'the retry still created');
  assert.equal(useStore.getState().toasts.at(-1).kind, 'info');
  // The fallback is *unfiled*: no project filter, so no background calibration.
  assert.equal(
    calls.filter((call) => call.path === '/api/sessions' && call.method === 'GET').length,
    0,
    '501 fallback sends no `?project=` read',
  );

  // Remembered: the next create on this connection goes out without `project`.
  await useStore.getState().newSession('再建一个');
  await flush();
  assert.equal(posts.length, 3, 'no second 501 round-trip');
  assert.equal('project' in posts[2], false, `got ${JSON.stringify(posts[2])}`);

  // A new connection is a new service: the field comes back.
  useStore.getState().disconnect();
  calls.length = 0;
  posts.length = 0;
  createMode = 'ok';
  await connect();
  await flush();
  await useStore.getState().newSession('重连后');
  await flush();
  assert.equal(posts[0].project, 'prj_nini', 'reset per connection');
});

/* -------------------------------------------------------------------------- */
/* 5. 422 / 404 ⇒ readable copy, nothing created                              */
/* -------------------------------------------------------------------------- */

test('422 cwd_outside_project and 404 project_not_found say why and create nothing', async () => {
  for (const [mode, copy] of [
    ['outside', '新会话目录不在该项目内，未创建会话'],
    ['gone', '项目不存在或已被移除，未创建会话'],
  ]) {
    reset({ stored: { 'nini.web.project': 'prj_nini' }, mode });
    await connect();
    await flush();
    const before = useStore.getState().sessionOrder;
    const toastIndex = useStore.getState().toasts.length;
    calls.length = 0;

    await useStore.getState().newSession('失败');
    await flush();

    assert.equal(posts.length, 1, `${mode}: no retry`);
    assert.deepEqual(toastsSince(toastIndex), [copy], mode);
    assert.equal(useStore.getState().toasts.at(-1).kind, 'error');
    assert.deepEqual(useStore.getState().sessionOrder, before, `${mode}: the list is untouched`);
    assert.equal(useStore.getState().sessions.ses_new_1, undefined, `${mode}: nothing created`);
    assert.equal(
      calls.filter((call) => call.path === '/api/sessions' && call.method === 'GET').length,
      0,
      `${mode}: no list re-read either`,
    );
    // The pick survives a refusal: it is a limitation of the request, not proof
    // the project is gone.
    assert.equal(useStore.getState().selectedProject, 'prj_nini');
  }
});

/* -------------------------------------------------------------------------- */
/* 6. a filed create: insert first, calibrate in the background                */
/* -------------------------------------------------------------------------- */

test('the filed create inserts the row first, then re-reads the scope in the background', async () => {
  // Both surfaces now behave the same (phone inserts the response row, web used
  // to block on a `?project=` refresh): the row is visible before the refresh
  // even leaves the client, and an unresponsive list does not delay `newSession`.
  reset({ stored: { 'nini.web.project': 'prj_nini' }, list: 'hang' });
  await connect();
  await flush();
  assert.deepEqual(useStore.getState().sessionOrder, ['ses_a', 'ses_b']);
  calls.length = 0;
  listArmed = true;

  await useStore.getState().newSession('筛选里可见');

  // 1. Inserted first: the row (and the focus) are already there while the
  //    scoped read is still hanging.
  let state = useStore.getState();
  assert.equal(state.sessionOrder[0], 'ses_new_1', 'inserted before any refresh');
  assert.equal(state.activeSessionId, 'ses_new_1', 'the chat stays on the new session');
  assert.equal(state.sessions.ses_new_1.project_id, 'prj_nini');

  // 2. Refresh second: the POST went out first, the GET left *after* the insert —
  //    the order it saw already contains the new row.
  const postAt = calls.findIndex((call) => call.path === '/api/sessions' && call.method === 'POST');
  const getAt = calls.findIndex((call) => call.path === '/api/sessions' && call.method === 'GET');
  assert.equal(postAt, 0, `POST first, got ${JSON.stringify(calls)}`);
  assert.equal(getAt, 1, `exactly one background read, got ${JSON.stringify(calls)}`);
  assert.equal(calls[getAt].search, '?limit=30&project=prj_nini');
  assert.deepEqual(
    orderAtListRead,
    ['ses_new_1', 'ses_a', 'ses_b'],
    'refresh sees the inserted row',
  );

  // 3. The calibration lands as a merge: same order, no duplicate, still open.
  for (const resume of hangResolvers) resume();
  hangResolvers = [];
  await flush();
  state = useStore.getState();
  assert.equal(state.sessionOrder[0], 'ses_new_1');
  assert.ok(state.sessionOrder.includes('ses_new_1'), 'listed in the filter');
  assert.equal(new Set(state.sessionOrder).size, state.sessionOrder.length, 'no duplicate row');
  assert.equal(state.activeSessionId, 'ses_new_1');
});

test('a failed or stale background refresh never costs the user the inserted row', async () => {
  // (a) 500: silent — the user is looking at a working new session, a toast about
  // a list they cannot see would be noise.
  reset({ stored: { 'nini.web.project': 'prj_nini' }, list: 'fail' });
  await connect();
  await flush();
  const toastIndex = useStore.getState().toasts.length;
  listArmed = true;
  await useStore.getState().newSession('刷新失败');
  await flush();
  let state = useStore.getState();
  assert.equal(state.sessionOrder[0], 'ses_new_1', 'the inserted row survives a failed refresh');
  assert.ok(state.sessions.ses_new_1, 'the row itself is untouched');
  assert.deepEqual(toastsSince(toastIndex), [], 'a background failure is silent');

  // (b) stale page (the read started before the row was written): merge keeps the
  // local row instead of rolling the list back to the service's older answer.
  reset({ stored: { 'nini.web.project': 'prj_nini' }, list: 'stale' });
  await connect();
  await flush();
  listArmed = true;
  await useStore.getState().newSession('校准落后');
  await flush();
  state = useStore.getState();
  assert.deepEqual(state.sessionOrder, ['ses_new_1', 'ses_a', 'ses_b'], 'order not rolled back');
  assert.ok(state.sessions.ses_new_1, 'the row is not dropped by a stale page');
  assert.equal(state.sessionOrder.length, 3, 'the list was not cleared');
});

/* -------------------------------------------------------------------------- */
/* 7. the pure helpers (classification + gate)                                */
/* -------------------------------------------------------------------------- */

test('createProjectValue / isProjectsUnsupported / createProjectFailureCopy classify the wire', async () => {
  // Gate: capability, pick, and the remembered 501 all matter.
  assert.equal(createProjectValue({ capabilities: CAPS, selectedProject: 'prj_web' }), 'prj_web');
  assert.equal(createProjectValue({ capabilities: ['files'], selectedProject: 'prj_web' }), null);
  assert.equal(createProjectValue({ capabilities: CAPS, selectedProject: null }), null);
  assert.equal(createProjectValue({ capabilities: CAPS, selectedProject: '  ' }), null);
  assert.equal(
    createProjectValue({ capabilities: CAPS, selectedProject: 'prj_web', unsupported: true }),
    null,
    'the 501 is remembered',
  );

  assert.equal(isProjectsUnsupported({ code: 'projects_unsupported' }), true);
  assert.equal(isProjectsUnsupported({ status: 501, code: 'x', body: null }), true);
  assert.equal(
    isProjectsUnsupported({ status: 501, body: { code: 'projects_unsupported' } }),
    true,
  );
  assert.equal(isProjectsUnsupported({ status: 404, code: 'project_not_found' }), false);
  assert.equal(isProjectsUnsupported(new Error('network')), false);
  assert.equal(isProjectsUnsupported(null), false);

  assert.equal(
    createProjectFailureCopy({ code: 'cwd_outside_project' }),
    '新会话目录不在该项目内，未创建会话',
  );
  assert.equal(
    createProjectFailureCopy({ status: 404, body: { code: 'project_not_found' } }),
    '项目不存在或已被移除，未创建会话',
  );
  assert.equal(createProjectFailureCopy({ code: 'not_found' }), null);
  assert.equal(createProjectFailureCopy(new Error('boom')), null);
});
