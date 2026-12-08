#!/usr/bin/env node
/**
 * 「＋ 新建项目…」 — registering a writable root from the project switcher.
 *
 *   node apps/web/scripts/project-add.test.mjs
 *
 * The daemon half already exists (`POST /api/workspaces`, capability
 * `workspaces`, loopback only, idempotent). This suite pins the client half:
 *
 *   1. **no `workspaces` bit** ⇒ the entry is not rendered (and the request
 *      helper refuses to build one), even though `projects.list` is present —
 *      the two capability bits are independent;
 *   2. submitting `{path}` sends exactly `POST /api/workspaces` with the typed
 *      path (trimmed) and nothing else that would confuse the daemon;
 *   3. success re-reads `GET /api/projects` **and** selects the new project:
 *      the switcher highlights it and the next list read carries `?project=`;
 *   4. `403 local_only` ⇒ the "remote connection" sentence, the dialog stays
 *      open, and the pick is untouched;
 *   5. a 4xx that carries a server message (path does not exist / `/` too
 *      broad) shows that message verbatim;
 *   6. the path is trimmed before it travels, and a blank path sends **no**
 *      request at all while keeping the dialog open with the required line.
 *
 * The store is compiled to a temp dir with the workspace `tsc` (same harness as
 * `create-project.test.mjs`); `fetch`, `WebSocket` and `localStorage` are fakes.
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-project-add-'));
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
// at the SDK source this same program compiled (Vite's alias behaviour).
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

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CAPS = ['files', 'pty', 'projects.list', 'workspaces'];

/** Server-side state: the project table the two routes share. */
let projectRows = [];
const seedProjects = () => [
  { id: 'prj_nini', path: '/work/nini', name: 'nini', remote: 'origin', sessions: 2 },
  { id: 'prj_web', path: '/work/web', name: 'web', remote: null, sessions: 0 },
];

/** Per-test daemon behaviour for `POST /api/workspaces`. */
let registerMode = 'ok'; // 'ok' | 'local_only' | 'missing' | 'too_broad'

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

async function fakeFetch(url, init) {
  const parsed = new URL(String(url), 'http://local');
  const { pathname } = parsed;
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, path: pathname, search: parsed.search, body });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: 'srv',
      name: 'nini-test',
      version: '0',
      protocol: 1,
      workspace: '/work/nini',
      capabilities: CAPS,
    });
  }
  if (pathname === '/api/projects' && method === 'GET') {
    return jsonResponse({ items: projectRows });
  }
  if (pathname === '/api/workspaces' && method === 'POST') {
    if (registerMode === 'local_only') {
      return jsonResponse(
        { code: 'local_only', message: 'registering a workspace writes to this machine' },
        403,
      );
    }
    if (registerMode === 'missing') {
      return jsonResponse(
        { code: 'unprocessable', message: "path '/work/nope' is not an existing directory" },
        422,
      );
    }
    if (registerMode === 'too_broad') {
      return jsonResponse(
        { code: 'path_too_broad', message: '/ is a filesystem root; register a concrete project' },
        422,
      );
    }
    const typed = String(body?.path ?? '');
    const rootPath = typed.replace(/\/+$/, '');
    // The daemon honours the optional `name`: the row it writes carries the
    // typed label, and the default (`<basename>-<id[:8]>` in production)
    // stands in when none was sent.
    const typedName = String(body?.name ?? '').trim();
    const existing = projectRows.find((row) => row.path === rootPath);
    if (existing) {
      if (typedName) existing.name = typedName;
      return jsonResponse({ root: existing });
    }
    const row = {
      id: `prj_${rootPath.slice(rootPath.lastIndexOf('/') + 1)}`,
      path: rootPath,
      name: typedName || rootPath.slice(rootPath.lastIndexOf('/') + 1),
      remote: null,
      sessions: 0,
      last_used: '2026-12-08T00:00:00.000Z',
    };
    projectRows = [row, ...projectRows];
    return jsonResponse({ root: row });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    // The demo has no sessions: the scoped first page only needs to exist, the
    // test asserts the URL above it.
    return jsonResponse({ items: [], has_more: false, next_before: null, pinned: [] });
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
const { canAddProject, hasWorkspacesCapability, addProjectFailure, workspaceRequestBody } =
  await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/projectAdd.js')).href);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

function reset({ mode = 'ok', stored = {} } = {}) {
  useStore.getState().disconnect();
  registerMode = mode;
  projectRows = seedProjects();
  storage.clear();
  for (const [key, value] of Object.entries(stored)) storage.set(key, value);
  calls.length = 0;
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
/* 1. the entry is gated by `workspaces`, not by `projects.list`              */
/* -------------------------------------------------------------------------- */

test('without the workspaces bit the switcher offers no add entry', () => {
  assert.equal(canAddProject(CAPS), true);
  // `projects.list` alone is the pre-R1 daemon: a picker, no add.
  assert.equal(canAddProject(['files', 'pty', 'projects.list']), false);
  assert.equal(canAddProject(['files', 'pty']), false);
  assert.equal(canAddProject(null), false);
  assert.equal(canAddProject(undefined), false);
  // `workspaces` is the only bit that matters for the entry itself.
  assert.equal(hasWorkspacesCapability(['workspaces']), true);
  assert.equal(hasWorkspacesCapability(['projects.list']), false);
});

/* -------------------------------------------------------------------------- */
/* 2. submitting {path} posts to /api/workspaces                              */
/* -------------------------------------------------------------------------- */

test('submitting the path posts exactly the typed directory to /api/workspaces', async () => {
  reset();
  await connect();
  await flush();
  calls.length = 0;

  const outcome = await useStore.getState().addProject({ path: '/work/foo' });
  await flush();

  const post = calls.find((call) => call.path === '/api/workspaces');
  assert.ok(post, `no POST /api/workspaces, got ${JSON.stringify(calls)}`);
  assert.equal(post.method, 'POST');
  assert.deepEqual(post.body, { path: '/work/foo' }, 'the body is the path and nothing else');
  assert.equal(outcome.ok, true);
  assert.equal(outcome.project?.path, '/work/foo');
});

/* -------------------------------------------------------------------------- */
/* 3. success re-reads the list and selects the new project                   */
/* -------------------------------------------------------------------------- */

test('success re-reads /api/projects, selects the new project and toasts once', async () => {
  reset({ stored: { 'nini.web.project': 'prj_nini' } });
  await connect();
  await flush();
  assert.equal(useStore.getState().selectedProject, 'prj_nini');
  calls.length = 0;
  const toastIndex = useStore.getState().toasts.length;

  const outcome = await useStore.getState().addProject({ path: '/work/foo' });
  await flush();

  assert.equal(outcome.ok, true);
  const postAt = calls.findIndex((call) => call.path === '/api/workspaces');
  const listAt = calls.findIndex((call) => call.path === '/api/projects');
  assert.ok(postAt >= 0, 'the registration went out');
  assert.ok(listAt > postAt, 'the list is re-read *after* the registration');
  assert.ok(
    calls.some(
      (call) => call.path === '/api/sessions' && call.search === '?limit=30&project=prj_foo',
    ),
    `the new scope's first page, got ${JSON.stringify(calls)}`,
  );

  const state = useStore.getState();
  assert.equal(state.selectedProject, 'prj_foo', 'the new project is selected');
  assert.ok(
    state.projects?.some((project) => project.id === 'prj_foo'),
    'the switcher can see the new row',
  );
  assert.deepEqual(toastsSince(toastIndex), ['已添加项目 foo']);
  assert.equal(storage.get('nini.web.project'), 'prj_foo', 'the pick is persisted');
});

/* -------------------------------------------------------------------------- */
/* 4. 403 local_only keeps the dialog open with its own sentence             */
/* -------------------------------------------------------------------------- */

test('403 local_only says why, keeps the dialog open and leaves the pick alone', async () => {
  reset({ mode: 'local_only', stored: { 'nini.web.project': 'prj_nini' } });
  await connect();
  await flush();
  const toastIndex = useStore.getState().toasts.length;

  const outcome = await useStore.getState().addProject({ path: '/work/foo' });
  await flush();

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error, '远程连接不能添加项目，请在运行 daemon 的机器上操作');
  // "Keeps the dialog open" is the absence of any other side effect: the pick,
  // the list and the toast log are exactly what they were.
  assert.equal(outcome.field, null, 'nothing in the form is marked');
  assert.equal(useStore.getState().selectedProject, 'prj_nini');
  assert.deepEqual(toastsSince(toastIndex), [], 'a refusal is not a toast');
  assert.deepEqual(
    projectRows.map((row) => row.id),
    ['prj_nini', 'prj_web'],
  );
});

test('a 4xx with a server message shows that message verbatim', async () => {
  for (const [mode, copy] of [
    ['missing', "path '/work/nope' is not an existing directory"],
    ['too_broad', '/ is a filesystem root; register a concrete project'],
  ]) {
    reset({ mode });
    await connect();
    await flush();

    const outcome = await useStore.getState().addProject({ path: '/work/nope' });
    await flush();

    assert.equal(outcome.ok, false, mode);
    assert.equal(outcome.error, copy, mode);
    assert.equal(outcome.field, 'path', `${mode}: the input carries the blame`);
    assert.equal(useStore.getState().selectedProject, null, `${mode}: nothing selected`);
  }
});

/* -------------------------------------------------------------------------- */
/* 6. trimming + the empty path never leaves the client                       */
/* -------------------------------------------------------------------------- */

test('the path is trimmed, and a blank path sends no request', async () => {
  reset();
  await connect();
  await flush();
  calls.length = 0;

  const blank = await useStore.getState().addProject({ path: '   ' });
  await flush();
  assert.equal(blank.ok, false);
  assert.equal(blank.error, '请输入项目目录');
  assert.equal(blank.field, 'path');
  assert.equal(
    calls.filter((call) => call.path === '/api/workspaces').length,
    0,
    'a blank path is never a request',
  );

  const spaced = await useStore.getState().addProject({ path: '  /work/foo  ' });
  await flush();
  const post = calls.find((call) => call.path === '/api/workspaces');
  assert.equal(post?.body.path, '/work/foo', 'surrounding whitespace is gone');
  assert.equal(spaced.ok, true);
});

/* -------------------------------------------------------------------------- */
/* 7. the optional name rides along — or is omitted entirely                  */
/* -------------------------------------------------------------------------- */

test('a typed name is sent, a blank one is not even a key', async () => {
  reset();
  await connect();
  await flush();
  calls.length = 0;

  const named = await useStore.getState().addProject({
    path: '  /work/branded  ',
    name: '  我的项目  ',
  });
  await flush();
  const post = calls.find((call) => call.path === '/api/workspaces');
  assert.deepEqual(
    post?.body,
    { path: '/work/branded', name: '我的项目' },
    'the trimmed label travels with the path',
  );
  assert.equal(named.ok, true);
  assert.equal(named.project?.name, '我的项目', 'the list answers with the typed name');

  reset();
  await connect();
  await flush();
  calls.length = 0;

  const plain = await useStore.getState().addProject({ path: '/work/plain', name: '   ' });
  await flush();
  const without = calls.find((call) => call.path === '/api/workspaces');
  assert.deepEqual(without?.body, { path: '/work/plain' }, 'a blank name is dropped');
  assert.equal(
    Object.hasOwn(without?.body ?? {}, 'name'),
    false,
    'not `name: ""` — the daemon must keep/derive its default',
  );
  assert.equal(plain.ok, true);
});

/* -------------------------------------------------------------------------- */
/* 8. the pure helpers                                                       */
/* -------------------------------------------------------------------------- */

test('workspaceRequestBody / addProjectFailure classify the wire', () => {
  assert.deepEqual(workspaceRequestBody({ path: ' /w/a ' }), { path: '/w/a' });
  assert.deepEqual(workspaceRequestBody({ path: ' /w/a ', name: ' 前端 ' }), {
    path: '/w/a',
    name: '前端',
  });
  assert.equal(workspaceRequestBody({ path: '' }), null);
  assert.equal(workspaceRequestBody({ path: '  ' }), null);

  assert.deepEqual(addProjectFailure({ status: 403, code: 'local_only' }), {
    message: '远程连接不能添加项目，请在运行 daemon 的机器上操作',
    field: null,
    keepOpen: true,
  });
  assert.deepEqual(
    addProjectFailure({ status: 422, body: { code: 'unprocessable', message: 'no such dir' } }),
    { message: 'no such dir', field: 'path', keepOpen: true },
  );
  assert.deepEqual(addProjectFailure(new Error('network down')), {
    message: '添加项目失败，请稍后重试',
    field: null,
    keepOpen: true,
  });
});
