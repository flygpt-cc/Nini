#!/usr/bin/env node
/**
 * A new session filed under the picked project (contract §3.1).
 *
 *   node apps/mobile/scripts/create-project.test.mjs
 *
 * The service accepts an optional `project` on `POST /api/sessions`; what must
 * hold on the phone (mirrors the web console):
 *
 *   1. a picked project + `projects.list` ⇒ body carries `project` and **no
 *      `cwd`** (the daemon fills the project root);
 *   2. nothing picked (全部项目) ⇒ the body is byte-for-byte today's request;
 *   3. no `projects.list` ⇒ `project` never reaches the wire;
 *   4. `501 projects_unsupported` ⇒ remembered, told once, retried **once**
 *      without `project`, and the next create does not even try;
 *   5. `422 cwd_outside_project` / `404 project_not_found` ⇒ readable sentence,
 *      nothing created, no retry;
 *   6. the authoritative row is inserted so it paints in the current filter
 *      (the degraded 501 fallback refreshes the scoped page instead, because
 *      that row is *not* in the picked project).
 *
 * `src/sessions/create.ts` only imports `t()` and the project helpers, so the
 * workspace `tsc` compiles it for node — same premise as `context-bar.test.mjs`.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-create-project-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/sessions/create.ts'),
    path.join(appRoot, 'src/sessions/projects.ts'),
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
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const {
  CWD_OUTSIDE_PROJECT,
  PROJECTS_UNSUPPORTED,
  createFailureMessage,
  createSessionForProject,
  createdSessionId,
  isProjectsUnsupported,
  planCreateSession,
} = await import(pathToFileURL(path.join(outDir, 'sessions', 'create.js')).href);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

/* --------------------------------------------------------------- fixtures */

const CAPS = ['projects.list', 'agents.multi'];

function session(extra = {}) {
  return {
    id: 'ses_new',
    title: 'new',
    status: 'idle',
    cwd: '/Users/me/alpha',
    project_id: 'p1',
    path: '',
    ...extra,
  };
}

function apiError(status, code, message = `${status} ${code}`) {
  return Object.assign(new Error(message), { status, code, body: { code } });
}

/**
 * A create client that answers the queued steps in order: a row object, or an
 * Error thrown for that call.
 */
function harness(steps = [], { row = session() } = {}) {
  const calls = [];
  const events = { created: [], notices: [], errors: [], remembered: 0 };
  const queue = [...steps];
  return {
    calls,
    events,
    deps: {
      capabilities: CAPS,
      selectedProjectId: 'p1',
      agent: null,
      create: async (body) => {
        calls.push({ body });
        const next = queue.length > 0 ? queue.shift() : row;
        if (next instanceof Error) throw next;
        return { ...next };
      },
      rememberUnsupported: () => {
        events.remembered += 1;
      },
      onCreated: (created, info) => events.created.push({ created, info }),
      onNotice: (message) => events.notices.push(message),
      onError: (error, message) => events.errors.push({ error, message }),
    },
  };
}

/* ------------------------------- 1. picked project ⇒ {project}, never cwd */

test('a picked project sends {project} and never cwd', async () => {
  const plan = planCreateSession({ capabilities: CAPS, selectedProjectId: 'p1', agent: null });
  assert.deepEqual(plan, { body: { project: 'p1' }, scoped: true, projectId: 'p1' });
  assert.equal(JSON.stringify(plan.body), '{"project":"p1"}');
  assert.equal('cwd' in plan.body, false);

  const h = harness();
  const outcome = await createSessionForProject(h.deps);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].body, { project: 'p1' });
  assert.equal('cwd' in h.calls[0].body, false);
  assert.deepEqual(outcome, { ok: true, id: 'ses_new', scoped: true, fellBack: false });
  assert.equal(h.events.created.length, 1);
  assert.deepEqual(h.events.created[0].info, { scoped: true, fellBack: false });
});

/* --------------------------- 2. nothing picked ⇒ byte-identical to today */

test('with no pick the body is byte-for-byte the old request', async () => {
  const empty = planCreateSession({ capabilities: CAPS, selectedProjectId: null, agent: null });
  assert.equal(JSON.stringify(empty.body), '{}');
  assert.equal(empty.scoped, false);

  // A multi-agent pick used to be the only field: `{"agent":"plan"}` stays
  // exactly that, with no `project` key appearing anywhere.
  const withAgent = planCreateSession({
    capabilities: CAPS,
    selectedProjectId: null,
    agent: 'plan',
  });
  assert.equal(JSON.stringify(withAgent.body), '{"agent":"plan"}');
  assert.deepEqual(Object.keys(withAgent.body), ['agent']);

  const h = harness();
  await createSessionForProject({ ...h.deps, selectedProjectId: null, agent: 'plan' });
  assert.deepEqual(h.calls[0].body, { agent: 'plan' });
  assert.equal(JSON.stringify(h.calls[0].body), '{"agent":"plan"}');
});

/* ------------------------------- 3. no projects.list ⇒ no project on wire */

test('without projects.list a stale pick never reaches the wire', async () => {
  const plan = planCreateSession({
    capabilities: ['sessions.model'],
    selectedProjectId: 'p1',
    agent: null,
  });
  assert.deepEqual(plan, { body: {}, scoped: false, projectId: null });
  assert.equal(JSON.stringify(plan.body), '{}');

  const h = harness();
  const outcome = await createSessionForProject({ ...h.deps, capabilities: ['sessions.model'] });
  assert.equal(h.calls.length, 1);
  assert.equal(JSON.stringify(h.calls[0].body), '{}');
  assert.equal('project' in h.calls[0].body, false);
  assert.equal(outcome.scoped, false);
  assert.equal(outcome.ok, true);
});

/* ---------------------------------- 4. 501 ⇒ remember, tell once, retry once */

test('501 retries once without project, tells the user once and is remembered', async () => {
  setLang('zh');
  const h = harness([apiError(501, PROJECTS_UNSUPPORTED), session({ project_id: null })]);
  const outcome = await createSessionForProject(h.deps);

  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[0].body, { project: 'p1' });
  assert.equal(JSON.stringify(h.calls[1].body), '{}');
  assert.equal('project' in h.calls[1].body, false);

  const notice = t('mobile.projects.create.fallback');
  assert.deepEqual(h.events.notices, [notice]);
  assert.equal(h.events.remembered, 1);
  assert.deepEqual(outcome, {
    ok: true,
    id: 'ses_new',
    scoped: false,
    fellBack: true,
    notice,
  });
  // The fallback row is handed over as *unscoped*, so the list can refresh
  // instead of pretending it belongs to the picked project.
  assert.deepEqual(h.events.created[0].info, { scoped: false, fellBack: true });

  // Remembered: the very next create does not attempt `project` at all.
  const after = harness();
  await createSessionForProject({ ...after.deps, projectsUnsupported: true });
  assert.equal(after.calls.length, 1);
  assert.equal(JSON.stringify(after.calls[0].body), '{}');
});

test('a 501 on the retry fails once and creates nothing', async () => {
  const h = harness([apiError(501, PROJECTS_UNSUPPORTED), apiError(500, 'boom', '服务出错了')]);
  const outcome = await createSessionForProject(h.deps);
  assert.equal(h.calls.length, 2);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.id, null);
  assert.equal(outcome.fellBack, true);
  assert.equal(h.events.created.length, 0);
  assert.equal(h.events.errors.at(-1).message, '服务出错了');
});

/* ------------------------- 5. 422 / 404 ⇒ readable sentence, nothing created */

test('422 and 404 are readable, create nothing and never retry', async () => {
  setLang('zh');
  const outside = harness([apiError(422, CWD_OUTSIDE_PROJECT)]);
  const outsideOutcome = await createSessionForProject(outside.deps);
  assert.equal(outside.calls.length, 1);
  assert.equal(outside.events.created.length, 0);
  assert.equal(outsideOutcome.ok, false);
  assert.equal(outsideOutcome.id, null);
  assert.equal(outsideOutcome.error, t('mobile.projects.create.outsideProject'));
  assert.equal(outside.events.errors[0].message, t('mobile.projects.create.outsideProject'));

  const gone = harness([apiError(404, 'project_not_found')]);
  const goneOutcome = await createSessionForProject(gone.deps);
  assert.equal(gone.calls.length, 1);
  assert.equal(gone.events.created.length, 0);
  assert.equal(goneOutcome.ok, false);
  assert.equal(goneOutcome.error, t('mobile.projects.create.projectGone'));
  assert.notEqual(outsideOutcome.error, goneOutcome.error);

  // Neither code may be mistaken for the 501 degradation.
  assert.equal(isProjectsUnsupported(apiError(422, CWD_OUTSIDE_PROJECT)), false);
  assert.equal(isProjectsUnsupported(apiError(404, 'project_not_found')), false);
  assert.equal(isProjectsUnsupported(apiError(501, PROJECTS_UNSUPPORTED)), true);

  // A scoped 422 without a code is still the "outside the project" refusal.
  assert.equal(
    createFailureMessage(apiError(422, ''), { scoped: true }),
    t('mobile.projects.create.outsideProject'),
  );

  setLang('en');
  assert.equal(
    createFailureMessage(apiError(422, CWD_OUTSIDE_PROJECT)),
    "The new session's directory is outside that project — nothing was created",
  );
  setLang('zh');
});

/* -------------------- 6. the new row lands in the current project's filter */

test('the created row is inserted into the scoped list, not refetched', async () => {
  let refreshCalls = 0;
  const rows = [{ id: 'ses_old', project_id: 'p1' }];
  const h = harness();
  const outcome = await createSessionForProject({
    ...h.deps,
    onCreated: (created, info) => {
      h.events.created.push({ created, info });
      // The list this test models shows exactly the picked project's rows.
      if (info.scoped) rows.push({ id: created.id, project_id: created.project_id });
      else refreshCalls += 1;
    },
  });

  // One request only: the authoritative row is enough to paint the filter.
  assert.equal(h.calls.length, 1);
  assert.equal(refreshCalls, 0);
  assert.equal(outcome.ok, true);
  assert.ok(
    rows.some((row) => row.id === outcome.id),
    'the new session is in the current project filter',
  );
  assert.equal(createdSessionId(h.events.created[0].created), 'ses_new');
});

test('the 501 fallback refreshes the scoped page instead of inserting', async () => {
  let refreshCalls = 0;
  const rows = [{ id: 'ses_old', project_id: 'p1' }];
  const h = harness([apiError(501, PROJECTS_UNSUPPORTED), session({ project_id: null })]);
  const outcome = await createSessionForProject({
    ...h.deps,
    onCreated: (created, info) => {
      if (info.scoped) rows.push({ id: created.id, project_id: created.project_id });
      else refreshCalls += 1;
    },
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.fellBack, true);
  assert.equal(refreshCalls, 1);
  assert.equal(
    rows.some((row) => row.id === outcome.id),
    false,
    'a workspace row must not be painted inside the picked project',
  );
});
