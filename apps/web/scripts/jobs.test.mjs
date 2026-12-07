#!/usr/bin/env node
/**
 * Background shell jobs, Web layer (design §5.1), no browser.
 *
 *   node apps/web/scripts/jobs.test.mjs
 *
 * The tail `background` block already exists in `lib/transcript.ts`; this pins
 * the *client* that feeds it:
 *
 *   1. no `shell.background` capability → zero requests, `group()` sees `[]`;
 *   2. capability present → one `GET /api/shell/jobs?session=…`, deduped;
 *   3. switching conversations drops the old jobs and reads the new one;
 *   4. `turn.finished` forces exactly one extra refresh;
 *   5. non-empty jobs make `group()` emit a `background` block;
 *   6. a failed request stays silent (no throw, no toast, jobs stay empty).
 *
 * The store + reducer are compiled with the workspace `tsc` into a temp dir
 * (same approach as `midturn-delivery.test.mjs`); the fake transport records
 * every request so the assertions are about the wire, not internals.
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-jobs-web-'));
const buildDir = path.join(outDir, 'build');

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

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { group } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/transcript.js')).href
);

/* -------------------------------------------------------------------------- */
/* fakes + helpers                                                            */
/* -------------------------------------------------------------------------- */

const SESSION_A = {
  id: 'ses_a',
  title: 'A',
  cwd: '/tmp/a',
  status: 'idle',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:01.000Z',
};
const SESSION_B = {
  id: 'ses_b',
  title: 'B',
  cwd: '/tmp/b',
  status: 'idle',
  created_at: '2026-12-07T00:00:00.000Z',
  updated_at: '2026-12-07T00:00:00.000Z',
};

/** What the fake transport answers on the next `GET /api/shell/jobs`. */
let jobsReply = { status: 200, body: { items: [] } };
const requests = [];

const fakeClient = {
  transport: {
    request: async (method, pathName, body) => {
      requests.push({ method, path: pathName, body });
      if (pathName.startsWith('/api/shell/jobs')) {
        const reply = jobsReply;
        if (reply.status >= 400) {
          const error = new Error(reply.body?.message ?? 'error');
          error.status = reply.status;
          error.code = reply.body?.code;
          error.body = reply.body;
          throw error;
        }
        return reply.body;
      }
      return {};
    },
  },
};

function resetStore({ capabilities = [] } = {}) {
  requests.length = 0;
  jobsReply = { status: 200, body: { items: [] } };
  useStore.setState({
    lastSeq: 0,
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities },
    sessions: { ses_a: { ...SESSION_A }, ses_b: { ...SESSION_B } },
    sessionOrder: ['ses_a', 'ses_b'],
    activeSessionId: 'ses_a',
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    permissions: [],
    policyNotices: [],
    turnPermissionCount: {},
    turnKey: {},
    historyLoaded: {},
    history: {},
    queues: {},
    sending: {},
    busyNotice: null,
    imageNotice: null,
    fileVersion: 0,
    toasts: [],
    ptyVersion: 0,
    checkpoints: {},
    checkpointExhausted: {},
    steerMeta: {},
    steerRetracted: {},
    breakLines: {},
    evicted: {},
    turnPhase: {},
    jobs: {},
    jobsLoaded: {},
    draftRefill: null,
    transport: fakeClient,
    status: 'connected',
    visible: true,
    booted: true,
    sessionHasMore: false,
    sessionCursor: null,
    loadingMoreSessions: false,
    sessionLoadError: null,
  });
}

const jobsRequests = () => requests.filter((item) => item.path.startsWith('/api/shell/jobs'));
const wait = () => new Promise((resolve) => setTimeout(resolve, 20));

/** What `ChatView` passes to `group()` for the open session. */
function groupedJobs() {
  const state = useStore.getState();
  const jobs = state.activeSessionId ? (state.jobs[state.activeSessionId] ?? []) : [];
  return group([], { jobs }).filter((block) => block.kind === 'background');
}

test.after(() => {
  // The fake client has no socket handles; just drop the temp build.
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* tests                                                                      */
/* -------------------------------------------------------------------------- */

test('capability absent: no request, group() gets jobs: []', async () => {
  resetStore({ capabilities: ['files', 'sessions.pin'] });
  await useStore.getState().loadJobs('ses_a');
  await wait();

  assert.equal(jobsRequests().length, 0, 'without shell.background nothing is fetched');
  assert.equal(useStore.getState().jobs.ses_a, undefined);
  assert.deepEqual(groupedJobs(), [], 'no background block without a capability');
});

test('capability present: one ?session= request, deduped on repeat triggers', async () => {
  resetStore({ capabilities: ['shell.background'] });
  jobsReply = {
    status: 200,
    body: { items: [{ job_id: 'job_1', command: 'npm run dev', status: 'running' }] },
  };

  await Promise.all([
    useStore.getState().loadJobs('ses_a'),
    useStore.getState().loadJobs('ses_a'),
    useStore.getState().loadJobs('ses_a'),
  ]);
  await useStore.getState().loadJobs('ses_a');
  await wait();

  const calls = jobsRequests();
  assert.equal(calls.length, 1, 'three overlapping triggers collapse to one request');
  assert.ok(calls[0].path.includes('?session='), 'the session rides in the query string');
  assert.equal(calls[0].path, '/api/shell/jobs?session=ses_a');
  assert.equal(useStore.getState().jobs.ses_a.length, 1, 'the row is stored per session');
  assert.equal(useStore.getState().jobsLoaded.ses_a, true);
});

test('switching conversations drops the old jobs and reads the new one', async () => {
  resetStore({ capabilities: ['shell.background'] });
  useStore.setState({ historyLoaded: { ses_b: true } });
  jobsReply = {
    status: 200,
    body: { items: [{ job_id: 'job_a', command: 'sleep 99', status: 'running' }] },
  };
  await useStore.getState().loadJobs('ses_a');
  await wait();
  assert.equal(jobsRequests().length, 1);
  assert.ok(useStore.getState().jobs.ses_a, 'ses_a has jobs before the switch');

  jobsReply = {
    status: 200,
    body: { items: [{ job_id: 'job_b', command: 'pnpm build', status: 'done' }] },
  };
  await useStore.getState().selectSession('ses_b');
  await wait();

  assert.equal(useStore.getState().jobs.ses_a, undefined, "the old session's jobs are gone");
  assert.equal(useStore.getState().jobs.ses_b?.length, 1, 'the new session has its own');
  const calls = jobsRequests();
  assert.equal(calls.length, 2, 'one request for each session');
  assert.equal(calls[1].path, '/api/shell/jobs?session=ses_b');
});

test('turn.finished refreshes the open session once', async () => {
  resetStore({ capabilities: ['shell.background'] });
  await useStore.getState().loadJobs('ses_a');
  await wait();
  assert.equal(jobsRequests().length, 1, 'initial load');

  useStore.getState().handleEvent({
    v: 1,
    seq: 9,
    ts: '2026-12-07T00:00:09.000Z',
    type: 'turn.finished',
    session: 'ses_a',
    data: { reason: 'completed' },
  });
  await wait();

  assert.equal(jobsRequests().length, 2, 'a finished turn pulls the jobs once more');
  // A replayed frame (same seq) must not pull again.
  useStore.getState().handleEvent({
    v: 1,
    seq: 9,
    ts: '2026-12-07T00:00:09.000Z',
    type: 'turn.finished',
    session: 'ses_a',
    data: { reason: 'completed' },
  });
  await wait();
  assert.equal(jobsRequests().length, 2, 'a replayed turn.finished is deduped');
});

test('non-empty jobs produce a background block (job_id → id)', async () => {
  resetStore({ capabilities: ['shell.background'] });
  jobsReply = {
    status: 200,
    body: {
      items: [
        { job_id: 'job_1', command: 'npm run dev', status: 'running', exit_code: null },
        { job_id: 'job_2', command: 'sleep 99', status: 'running', exit_code: null },
        { job_id: 'job_3', command: 'false', status: 'exited', exit_code: 1 },
      ],
    },
  };
  await useStore.getState().loadJobs('ses_a');
  await wait();

  const [block] = groupedJobs();
  assert.ok(block, 'a background block exists');
  assert.equal(block.kind, 'background');
  assert.equal(block.total, 3);
  assert.equal(block.running, 2, 'only status === running counts');
  assert.equal(block.jobs[0].id, 'job_1', 'job_id is mapped onto the block input');
  assert.equal(block.jobs[2].exit_code, 1);
});

test('a failed request stays silent: no throw, no toast, jobs empty', async () => {
  resetStore({ capabilities: ['shell.background'] });
  jobsReply = { status: 500, body: { code: 'boom', message: 'backend fell over' } };
  const toastsBefore = useStore.getState().toasts.length;

  await useStore.getState().loadJobs('ses_a');
  await wait();

  assert.equal(jobsRequests().length, 1, 'the request was attempted');
  assert.equal(useStore.getState().jobs.ses_a, undefined, 'nothing is rendered on failure');
  assert.equal(useStore.getState().toasts.length, toastsBefore, 'no error toast');
  assert.deepEqual(groupedJobs(), [], 'no background block on failure');
});
