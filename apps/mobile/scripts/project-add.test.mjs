#!/usr/bin/env node
/**
 * 「＋ 新建项目…」 on the phone (`POST /api/workspaces`).
 *
 *   node apps/mobile/scripts/project-add.test.mjs
 *
 * What must hold (mirrors the web suite for the same feature):
 *
 *   1. the entry exists exactly when `/api/info.capabilities` carries
 *      `workspaces` — the daemon authorises registration by channel pairing, so
 *      the connection kind (direct / relay / demo) no longer gates anything, and
 *      an old daemon without the bit offers no entry at all;
 *   2. a submitted path is registered, then the project rows are re-read
 *      **before** the new project is selected (`GET /api/projects` first,
 *      `selectProject` second), and the trimmed path is what travels;
 *   3. every refusal comes back as one readable sentence and no selection is
 *      made (a 4xx with a server message, a blank path) — `local_only` is only
 *      what an **old** daemon still answers, and keeps its own line.
 *
 * `src/sessions/add-project.ts` only imports `t()`, so the workspace `tsc`
 * compiles it for node — same premise as `create-project.test.mjs`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-project-add-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(tscBin, [
  path.join(appRoot, 'src/sessions/add-project.ts'),
  path.join(appRoot, 'src/i18n.ts'),
  '--outDir',
  outDir,
  '--rootDir',
  path.join(appRoot, 'src'),
  '--module',
  'commonjs',
  '--moduleResolution',
  'node10',
  '--target',
  'es2022',
  '--strict',
  '--skipLibCheck',
  '--ignoreDeprecations',
  '6.0',
  // The app has its own tsconfig.json; TS 6 refuses to mix that with an
  // explicit file list unless the config is skipped.
  '--ignoreConfig',
]);

const {
  WORKSPACES_CAPABILITY,
  addProject,
  addProjectFailureCopy,
  canAddProject,
  hasWorkspacesCapability,
  parseRegisteredRoot,
  projectPathValue,
} = await import(pathToFileURL(path.join(outDir, 'sessions/add-project.js')).href);

const CAPS = ['files', 'pty', 'projects.list', 'workspaces'];

/* -------------------------------------------------------------------------- */
/* 1. the entry is gated by `workspaces` alone                                */
/* -------------------------------------------------------------------------- */

test('the add entry needs the workspaces bit — connection kind no longer counts', () => {
  assert.equal(WORKSPACES_CAPABILITY, 'workspaces');
  assert.equal(hasWorkspacesCapability(CAPS), true);

  // The bit is the whole gate: registration is authorised by channel pairing,
  // so a relay peer gets the same answer as the machine next to the daemon.
  assert.equal(canAddProject(CAPS), true);
  assert.equal(canAddProject.length, 1, 'no connectionMode argument left');
  // No `workspaces` bit (an older daemon): no entry on any connection.
  assert.equal(canAddProject(['projects.list']), false);
  assert.equal(canAddProject(null), false);
  assert.equal(canAddProject(undefined), false);

  // The gate must not read the connection kind any more (relay included).
  const source = readFileSync(path.join(appRoot, 'src/sessions/add-project.ts'), 'utf8');
  assert.doesNotMatch(source, /REMOTE_MODES/);
  assert.doesNotMatch(source, /connectionMode/);
  assert.doesNotMatch(source, /'relay'/);
});

/* -------------------------------------------------------------------------- */
/* 2. success: register → re-read rows → select the new project               */
/* -------------------------------------------------------------------------- */

test('a registered path refreshes the rows and selects the new project', async () => {
  const order = [];
  const registered = [];
  let selected = null;
  const outcome = await addProject(
    {
      register: async (typed) => {
        registered.push(typed);
        order.push('register');
        return {
          root: {
            id: 'prj_foo',
            path: '/Users/me/code/foo',
            name: 'foo',
            remote: null,
          },
        };
      },
      reloadProjects: async () => {
        order.push('reload');
      },
      selectProject: async (id) => {
        selected = id;
        order.push(`select:${id}`);
      },
    },
    { path: '  /Users/me/code/foo  ' },
  );

  assert.equal(outcome.ok, true);
  assert.deepEqual(registered, ['/Users/me/code/foo'], 'the trimmed path is what is posted');
  // `GET /api/projects` before the list switches scope: the sheet must show the
  // row it is about to filter by.
  assert.deepEqual(order, ['register', 'reload', 'select:prj_foo']);
  assert.equal(selected, 'prj_foo');
  assert.equal(outcome.project?.name, 'foo');
});

/* -------------------------------------------------------------------------- */
/* 3. refusals: one sentence, the form stays open, nothing selected           */
/* -------------------------------------------------------------------------- */

test('every refusal is one readable line and nothing is selected', async () => {
  const refused = (error) => async () => {
    throw error;
  };
  let selected = null;
  const deps = (error) => ({
    register: refused(error),
    reloadProjects: async () => {},
    selectProject: async (id) => {
      selected = id;
    },
  });

  const localOnly = await addProject(deps({ status: 403, code: 'local_only' }), {
    path: '/Users/me/code/foo',
  });
  assert.equal(localOnly.ok, false);
  assert.equal(localOnly.error, '远程连接不能添加项目，请在运行 daemon 的机器上操作');
  assert.equal(selected, null, 'a refusal never moves the scope');

  const missing = await addProject(
    deps({ status: 422, body: { code: 'unprocessable', message: 'path is not a directory' } }),
    { path: '/nope' },
  );
  assert.equal(missing.error, 'path is not a directory', 'the daemon’s message is shown verbatim');

  const blank = await addProject(deps(new Error('unused')), { path: '   ' });
  assert.equal(blank.error, '请输入项目目录');
  assert.equal(selected, null);

  assert.equal(addProjectFailureCopy(new Error('network down')), '添加项目失败，请稍后重试');
});

/* -------------------------------------------------------------------------- */
/* 4. the pure parsers                                                        */
/* -------------------------------------------------------------------------- */

test('parseRegisteredRoot reads the envelope and the trimmed path', () => {
  assert.deepEqual(parseRegisteredRoot({ root: { id: 'p1', path: '/w/a/', name: 'a' } }), {
    id: 'p1',
    path: '/w/a/',
    name: 'a',
  });
  // A bare row (no envelope) and no `name`: the folder name stands in.
  assert.deepEqual(parseRegisteredRoot({ id: 'p2', path: '/w/beta/' }), {
    id: 'p2',
    path: '/w/beta/',
    name: 'beta',
  });
  assert.equal(parseRegisteredRoot({ root: {} }), null);
  assert.equal(parseRegisteredRoot(null), null);
  assert.equal(projectPathValue('  /w/a  '), '/w/a');
});
