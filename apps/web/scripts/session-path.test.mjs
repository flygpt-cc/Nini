#!/usr/bin/env node
/**
 * 文件面板 / 终端 的路径 = 当前会话 `cwd`（项目路径），不是 daemon workspace。
 *
 *   node apps/web/scripts/session-path.test.mjs
 *
 * 用户要求（原话）：「文件和终端的路径应该和项目路径保持一致」。
 *
 * 真实调用链（读代码确认，不是猜的）：
 *
 *   FilePanel → `fetchFileTree/fetchFileContent/fetchFileDiff/writeFileContent`
 *     → `GET|PUT /api/files/*?root=<会话 cwd>`（服务端 `?root=` 校验 RootSet）
 *   TerminalPanel → `transport.openPty({ cwd })` → `POST /api/pty {"cwd": …}`
 *
 * 这里钉住的七件事：
 *
 *   1. 打开面板 → 请求的 `root` = 会话 cwd（不是 workspace 的 `.`）；
 *   2. 切换会话 → 根跟着换（导航位置被重置到新会话的 cwd）；
 *   3. `PATCH cwd`（移动到别的项目）后 → 根更新；
 *   4. 面包屑到项目根时「上一级」禁用，且不允许越出项目根；
 *   5. 新建终端 → `POST /api/pty` 的 `cwd` = 会话 cwd；
 *   6. 已在跑的终端不受会话切换影响（会话 cwd 走 ref，不进 effect 依赖）；
 *   7. 空态（无会话）→ 用 workspace，请求与改动前逐字节一致。
 *
 * 另加两条边界：老 daemon（没有 `files.roots` 能力位）不发 `root`；写文件时
 * `root` 走 query、正文走 body（与 `NiniClient.writeFile` 同形）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');

const build = await compileForNode([path.join(SRC, 'lib', 'sessionPath.ts')], 'nini-session-path-');
const sessionPath = await build.load('sessionPath.js');

test.after(() => build.cleanup());

const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

/** A client whose transport records every request and answers a canned body. */
function recordingClient(reply) {
  const calls = [];
  return {
    calls,
    transport: {
      request(method, url, body) {
        calls.push({ method, url, body });
        return Promise.resolve(reply);
      },
    },
  };
}

const CAPS = ['files', 'files.roots', 'pty'];
const WORKSPACE = '/Users/jerry/.nini';
const PROJECT = '/Users/jerry/work/shop';

/* ---------------------------------------------------------------- fixture */

const fullContext = (overrides = {}) => ({
  workspace: WORKSPACE,
  projects: [{ id: 'prj_shop', path: PROJECT }],
  capabilities: CAPS,
  ...overrides,
});

/* 1. 打开文件面板 → 请求/树根 = 会话 cwd（不是 workspace） ------------------ */

test('1. opening the file panel roots the tree at the session cwd, not the workspace', async () => {
  const cwd = `${PROJECT}/src/web`;
  const location = sessionPath.fileRootFor({ cwd }, fullContext());

  assert.equal(location.root, cwd, 'root is the session cwd, verbatim');
  assert.equal(location.cwd, cwd);
  assert.notEqual(location.root, WORKSPACE);

  const client = recordingClient({
    path: '.',
    children: [{ name: 'main.ts', path: 'main.ts', type: 'file' }],
  });
  const nodes = await sessionPath.fetchFileTree(client, {
    root: location.root,
    path: '.',
    depth: 1,
  });

  assert.deepEqual(
    nodes.map((node) => node.path),
    ['main.ts'],
  );
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].method, 'GET');
  assert.equal(
    client.calls[0].url,
    `/api/files/tree?path=.&depth=1&root=${encodeURIComponent(cwd)}`,
    'the wire request carries the session cwd as root',
  );
  assert.ok(!client.calls[0].url.includes('root=%2FUsers%2Fjerry%2F.nini'));
});

/* 1b. cwd 在工作区/项目之外 → 回退 workspace，不发非法 root ------------------ */

test('1b. a session cwd outside every root falls back to the daemon workspace', () => {
  // An ACP agent (opencode) can start in `$HOME`; the daemon workspace is the
  // repo. Sending `?root=/Users/jerry` answers 403 root_not_allowed, so the
  // panel must drop the root and show the workspace, with an explanation.
  const location = sessionPath.fileRootFor({ cwd: '/Users/jerry' }, fullContext());
  assert.equal(location.root, null, 'no invalid ?root= on the wire');
  assert.equal(location.ceiling, null);
  assert.equal(location.outside, true);
  assert.equal(location.cwd, '/Users/jerry');
  // Inside a root (the project or the workspace) nothing falls back.
  assert.equal(sessionPath.fileRootFor({ cwd: PROJECT }, fullContext()).outside, false);
  assert.equal(sessionPath.fileRootFor({ cwd: WORKSPACE }, fullContext()).outside, false);
});

/* 2. 切换会话 → 根跟着换 ---------------------------------------------------- */

test('2. switching sessions moves the root to the new session cwd (and resets navigation)', () => {
  const a = sessionPath.fileRootFor({ cwd: `${PROJECT}/src` }, fullContext());
  const b = sessionPath.fileRootFor(
    { cwd: '/Users/jerry/work/other' },
    {
      workspace: WORKSPACE,
      projects: [{ id: 'prj_other', path: '/Users/jerry/work/other' }],
      capabilities: CAPS,
    },
  );
  assert.equal(a.root, `${PROJECT}/src`);
  assert.equal(b.root, '/Users/jerry/work/other');
  assert.notEqual(a.root, b.root);
  // The user had navigated up to the project root on session A: the switch must
  // not keep that directory, it re-opens at the new session's cwd.
  assert.equal(sessionPath.reconcileDirectory(PROJECT, a.root, b.root), '/Users/jerry/work/other');
  // A watcher refresh (same root) keeps the user where they are.
  assert.equal(sessionPath.reconcileDirectory(PROJECT, a.root, a.root), PROJECT);
});

/* 3. PATCH cwd（移动到别的项目）后 → 根更新 --------------------------------- */

test('3. a PATCH cwd (move to another project) updates the panel root', async () => {
  // The store replaces the session row with the PATCH acknowledgement, so the
  // panel recomputes from the *new* row: project_id / path / cwd from the daemon.
  const before = sessionPath.fileRootFor({ cwd: `${PROJECT}/src` }, fullContext());
  const after = sessionPath.fileRootFor(
    { cwd: '/Users/jerry/work/archive' },
    {
      workspace: WORKSPACE,
      projects: [
        { id: 'prj_shop', path: PROJECT },
        { id: 'prj_arch', path: '/Users/jerry/work/archive' },
      ],
      capabilities: CAPS,
    },
  );
  assert.equal(before.root, `${PROJECT}/src`);
  assert.equal(after.root, '/Users/jerry/work/archive');
  assert.equal(after.ceiling, '/Users/jerry/work/archive', 'a project-root session cannot go up');
  assert.equal(
    sessionPath.reconcileDirectory(`${PROJECT}/src`, before.root, after.root),
    after.root,
  );

  const client = recordingClient({ path: '.', children: [] });
  await sessionPath.fetchFileTree(client, { root: after.root, path: '.', depth: 1 });
  assert.equal(
    client.calls[0].url,
    `/api/files/tree?path=.&depth=1&root=${encodeURIComponent(after.root)}`,
  );
});

/* 4. 面包屑到项目根时「上一级」禁用，且不越出项目根 ------------------------- */

test('4. "up" is disabled at the project root and never climbs past it', () => {
  const cwd = `${PROJECT}/src/web`;
  const { ceiling } = sessionPath.fileRootFor({ cwd }, fullContext());
  assert.equal(ceiling, PROJECT, 'the ceiling is the project root, not the workspace or /');

  assert.equal(sessionPath.parentDir(cwd, ceiling), `${PROJECT}/src`);
  assert.equal(sessionPath.parentDir(`${PROJECT}/src`, ceiling), PROJECT);
  assert.equal(sessionPath.parentDir(PROJECT, ceiling), null, 'at the project root, up is off');
  assert.equal(sessionPath.canGoUp(PROJECT, ceiling), false);
  // Anything outside the ceiling is refused by the same rule (the service would
  // answer 403 root_not_allowed — we never offer the request in the first place).
  assert.equal(sessionPath.parentDir(WORKSPACE, ceiling), null);

  assert.deepEqual(sessionPath.breadcrumb(cwd, ceiling), [
    { name: 'shop', path: PROJECT },
    { name: 'src', path: `${PROJECT}/src` },
    { name: 'web', path: `${PROJECT}/src/web` },
  ]);
  assert.deepEqual(
    sessionPath.breadcrumb(PROJECT, ceiling).map((crumb) => crumb.name),
    ['shop'],
    'a project-root session shows one (current) crumb',
  );
});

/* 5. 新建终端 → POST /api/pty 的 cwd = 会话 cwd ------------------------------ */

test('5. a new terminal starts in the session cwd', () => {
  const cwd = `${PROJECT}/src/web`;
  const cwdFromSession = sessionPath.ptyCwdOf({ cwd });
  assert.equal(cwdFromSession, cwd);

  assert.deepEqual(sessionPath.ptyOptions(cwdFromSession, 80, 24), {
    cols: 80,
    rows: 24,
    cwd,
  });

  // TerminalPanel builds the POST body through that helper (the SDK forwards
  // `cwd` verbatim to `POST /api/pty`; relay mode sends it on `pty.open`).
  const panel = read('components/TerminalPanel.tsx');
  assert.match(
    panel,
    /const handle = await transport\.openPty\(ptyOptions\(startAt, cols, rows\)\)/,
  );
  assert.match(panel, /const startAt = cwdRef\.current;/);
  assert.match(panel, /cwdRef\.current = sessionCwd;/);
});

/* 6. 已在跑的终端不受会话切换影响 ------------------------------------------- */

test('6. a running terminal keeps its own directory across a session switch', () => {
  const panel = read('components/TerminalPanel.tsx');
  // The PTY effect depends only on the transport and the reconnect epoch: the
  // session (and therefore its cwd) is NOT a dependency, so switching sessions
  // never tears the shell down or re-runs `start()`.
  assert.match(panel, /\}, \[transport, epoch\]\);/);
  assert.doesNotMatch(
    panel,
    /\}, \[transport, epoch,[^\]]*(session|cwd)/i,
    'the session/cwd must not join the PTY effect dependencies',
  );
  // ⟳ (epoch bump) and a remount are the only new-PTY paths, and they read the
  // latest cwd through the ref.
  assert.match(panel, /setEpoch\(\(value\) => value \+ 1\)/);
  assert.match(panel, /cwdRef\.current = sessionCwd;/);
});

/* 7. 空态（无会话）→ 用 workspace，与改动前一致 ----------------------------- */

test('7. no session falls back to the daemon workspace, byte-identical to before', async () => {
  const location = sessionPath.fileRootFor(undefined, fullContext());
  assert.deepEqual(location, { root: null, ceiling: null, cwd: null, outside: false });

  // `root: null` → the query is exactly what `NiniClient.fileTree` sent before.
  assert.equal(
    sessionPath.fileTreeUrl({ root: location.root, path: '.', depth: 1 }),
    '/api/files/tree?path=.&depth=1',
  );
  assert.equal(sessionPath.fileTreeUrl({ path: '.', depth: 2 }), '/api/files/tree?path=.&depth=2');

  const client = recordingClient({ path: '.', children: [] });
  await sessionPath.fetchFileTree(client, { root: location.root, path: '.', depth: 1 });
  assert.equal(client.calls[0].url, '/api/files/tree?path=.&depth=1', 'no root= on the wire');

  // A PTY without a session keeps the daemon default cwd (no `cwd` key at all).
  assert.equal(sessionPath.ptyCwdOf(undefined), null);
  assert.deepEqual(sessionPath.ptyOptions(null, 80, 24), { cols: 80, rows: 24 });
});

/* 8. 老 daemon（没有 files.roots）→ 不发 root，与改动前一致 ------------------ */

test('8. a daemon without `files.roots` keeps the legacy (no root) request', () => {
  const legacy = sessionPath.fileRootFor(
    { cwd: `${PROJECT}/src` },
    {
      workspace: WORKSPACE,
      projects: [{ id: 'prj_shop', path: PROJECT }],
      capabilities: ['files', 'pty'],
    },
  );
  assert.deepEqual(legacy, { root: null, ceiling: null, cwd: `${PROJECT}/src`, outside: false });
  assert.equal(
    sessionPath.fileTreeUrl({ root: legacy.root, path: '.', depth: 1 }),
    '/api/files/tree?path=.&depth=1',
  );
});

/* 9. 写入：root 走 query、正文走 body（与 SDK 同形） ------------------------ */

test('9. writes keep the body shape and only add `?root=`', async () => {
  const client = recordingClient({ hash: 'abc123' });
  const result = await sessionPath.writeFileContent(client, {
    root: `${PROJECT}/src`,
    path: 'main.ts',
    content: 'export {};\n',
    expected_hash: 'old',
  });
  assert.deepEqual(result, { hash: 'abc123' });
  assert.equal(client.calls[0].method, 'PUT');
  assert.equal(
    client.calls[0].url,
    `/api/files/content?root=${encodeURIComponent(`${PROJECT}/src`)}`,
  );
  assert.deepEqual(client.calls[0].body, {
    path: 'main.ts',
    content: 'export {};\n',
    expected_hash: 'old',
  });

  // No root → exactly the pre-R2.1 write path.
  const legacy = recordingClient({ hash: 'x' });
  await sessionPath.writeFileContent(legacy, { root: null, path: 'a.txt', content: 'x' });
  assert.equal(legacy.calls[0].url, '/api/files/content');
  assert.deepEqual(legacy.calls[0].body, { path: 'a.txt', content: 'x' });
});
