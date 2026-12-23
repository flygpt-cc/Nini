#!/usr/bin/env node
/**
 * Git probe — *who* triggers it, and *what* a failure means (store level).
 *
 *   node apps/web/scripts/git-probe.test.mjs
 *
 * 用户报告（2026-12-10）：「桌面远程视图会话页没有浮球」.
 *
 * The ball (`GitFab`) renders from `gitProbe.isRoot` alone, and `gitProbe` is
 * only ever written by `probeGit`. Three defects made that value "no git"
 * forever on a client (remote) window:
 *
 *   1. the only trigger was `GitChip`'s `useEffect`, and that chip only exists
 *      inside the composer (`ContextBar`) — a consumer-controlled producer;
 *   2. `probeGit` answered "no git" when the transport was not there yet, and
 *      never asked again;
 *   3. every failure (404 of an older daemon, `503 rpc_offline` /
 *      `504 relay_timeout` of a relay route that is not up) was cached as a
 *      permanent `null`, keyed by **session id only**, so neither a reconnect
 *      nor a machine switch could recover (and two hosts could trade answers).
 *
 * What this pins, against the compiled store (`tsc` → temp dir, fake `fetch`):
 *
 *   * a probe asked for before the connection exists is replayed once it lands;
 *   * a failed probe is not remembered as "no git" (a retry reaches the daemon);
 *   * a 404 from an old remote recovers after reconnecting to a newer one;
 *   * two hosts never share a cached probe, and coming back re-reads;
 *   * one host + one session is still exactly one request (laziness kept);
 *   * the trigger lives in `AppLayout`, not in the composer chip (source pins).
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-gitprobe-'));
const buildDir = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

// Same compile setup as `request-hygiene.test.mjs`: the workspace SDK source is
// aliased in, so the test exercises the transport the app really uses.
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
/* fakes                                                                      */
/* -------------------------------------------------------------------------- */

const SESSION = {
  id: 'ses_a',
  title: 'A',
  cwd: '/repo/a',
  status: 'idle',
  created_at: '2026-12-10T00:00:00.000Z',
  updated_at: '2026-12-10T00:00:02.000Z',
};

class FakeWebSocket {
  static instances = [];
  readyState = 0;
  closed = false;

  constructor(url) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send() {}
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every request the console sent: `{host, path, search}`. */
const calls = [];

/**
 * What the daemon answers `/api/git/probe` with. Reassigned per test:
 *   `root`     — a repository root (the ball shows)
 *   `nonroot`  — a directory inside a repo, or no repo at all
 *   `missing`  — `404 not_found`: an older daemon without `/api/git/*`
 *   `offline`  — `503 rpc_offline`: the relay route is not up yet
 */
let probePlan = { mode: 'root', root: '/repo/a' };

// One-arg on purpose: `fetch(input, init)` is the shape the code calls, but this
// stub only ever reads the URL (`globalThis.fetch = fakeFetch` ignores the rest).
async function fakeFetch(url) {
  const parsed = new URL(String(url));
  const pathname = parsed.pathname;
  calls.push({ host: parsed.host, path: pathname, search: parsed.search });

  if (pathname === '/api/info') {
    return jsonResponse({
      server_id: `srv-${parsed.host}`,
      name: 'nini-test',
      version: '0',
      protocol: 1,
      capabilities: [],
    });
  }
  if (pathname === '/api/sessions') {
    return jsonResponse({ items: [SESSION] });
  }
  if (pathname === '/api/git/probe') {
    if (probePlan.mode === 'missing') {
      return jsonResponse({ code: 'not_found', message: 'Not Found' }, 404);
    }
    if (probePlan.mode === 'offline') {
      return jsonResponse({ code: 'rpc_offline', message: 'relay 通道未就绪' }, 503);
    }
    // T1365 — a new-session probe names its directory instead of a session.
    const queriedRoot = parsed.searchParams.get('root');
    if (queriedRoot) {
      return jsonResponse({
        is_git: true,
        is_root: true,
        root: queriedRoot,
        branch: 'main',
        sha: 'abc1234',
      });
    }
    return jsonResponse({
      is_git: true,
      is_root: probePlan.mode === 'root',
      root: probePlan.root,
      branch: 'main',
      sha: 'abc1234',
    });
  }
  if (pathname === '/api/git/status') {
    return jsonResponse({
      is_git: true,
      is_root: true,
      root: parsed.searchParams.get('root') ?? probePlan.root,
      branch: 'main',
      detached: false,
      sha: 'abc1234',
      upstream: '',
      ahead: 0,
      behind: 0,
      has_remote: false,
      changes: [],
      branches: [],
      ahead_commits: [],
      behind_commits: [],
    });
  }
  if (pathname === '/api/git/diff') {
    return jsonResponse({
      path: parsed.searchParams.get('path') ?? '',
      diff: '+added',
      staged: parsed.searchParams.get('staged') === 'true',
      untracked: parsed.searchParams.get('untracked') === 'true',
    });
  }
  if (/^\/api\/git\/(stage|unstage|discard|checkout|branch|fetch)$/.test(pathname)) {
    return jsonResponse({ ok: true, output: '' });
  }
  if (/^\/api\/sessions\/[^/]+\/snapshot$/.test(pathname)) {
    return jsonResponse({
      session: SESSION,
      messages: [],
      parts: [],
      last_seq: 3,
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));
const probeCalls = () => calls.filter((call) => call.path === '/api/git/probe');

function reset(mode = 'root', root = '/repo/a') {
  useStore.getState().disconnect();
  calls.length = 0;
  FakeWebSocket.instances = [];
  probePlan = { mode, root };
}

const connect = async (baseUrl) => {
  await useStore.getState().connectLive({ mode: 'direct', baseUrl, token: 't' });
  await flush();
};

const HOST_A = 'http://host-a.test';
const HOST_B = 'http://host-b.test';

test.after(() => {
  useStore.getState().disconnect();
  rmSync(outDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* tests                                                                      */
/* -------------------------------------------------------------------------- */

test('a probe asked for before the transport exists is replayed once it lands', async () => {
  reset();
  // The cold start of a client window: the layout asks for the open
  // conversation before the connection is installed.
  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, 0, 'no transport ⇒ no request');
  assert.equal(useStore.getState().gitProbe, null, 'nothing is claimed about the directory');

  await connect(HOST_A);
  assert.equal(probeCalls().length, 1, 'the owed probe runs when the connection lands');
  assert.equal(probeCalls()[0].host, 'host-a.test');
  assert.equal(useStore.getState().gitProbe?.isRoot, true, 'the ball is fed');
});

test('a failed probe is not remembered as "no git"', async () => {
  reset('offline');
  await connect(HOST_A);
  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, 1);
  assert.equal(useStore.getState().gitProbe, null, 'a failure shows no ball');
  assert.equal(useStore.getState().gitPanelOpen, false);

  // The relay route is up now / the blip is over: the same session asks again.
  probePlan = { mode: 'root', root: '/repo/a' };
  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, 2, 'the failure was not cached as an answer');
  assert.equal(useStore.getState().gitProbe?.isRoot, true, 'and the ball comes back');
});

test('a 404 from an older remote daemon recovers after reconnecting', async () => {
  reset('missing');
  await connect(HOST_A);
  await useStore.getState().probeGit('ses_a');
  assert.equal(useStore.getState().gitProbe, null, 'no git API ⇒ no ball (correct)');
  const before = probeCalls().length;

  // Same machine, daemon upgraded, console reconnects: a new connection must
  // ask again instead of replaying the old "no git".
  probePlan = { mode: 'root', root: '/repo/a' };
  await connect(HOST_A);
  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, before + 1, 'the new connection probes again');
  assert.equal(useStore.getState().gitProbe?.isRoot, true, 'and the ball appears');
});

test('two hosts never share a cached probe', async () => {
  reset('root', '/repo/a');
  await connect(HOST_A);
  await useStore.getState().probeGit('ses_a');
  assert.equal(useStore.getState().gitProbe?.root, '/repo/a');

  // Machine switch: same conversation id would be a different subject here.
  probePlan = { mode: 'nonroot', root: '/repo/b' };
  await connect(HOST_B);
  await useStore.getState().probeGit('ses_a');
  assert.equal(
    useStore.getState().gitProbe?.isRoot,
    false,
    'host B answers for its own directory, not A’s cached "root"',
  );
  assert.equal(useStore.getState().gitProbe?.root, '/repo/b');
  assert.equal(
    probeCalls().filter((call) => call.host === 'host-b.test').length,
    1,
    'the second host is really asked',
  );

  // …and coming back re-reads A instead of serving B's answer.
  probePlan = { mode: 'root', root: '/repo/a' };
  await connect(HOST_A);
  await useStore.getState().probeGit('ses_a');
  assert.equal(useStore.getState().gitProbe?.isRoot, true);
  assert.equal(useStore.getState().gitProbe?.root, '/repo/a');
  assert.equal(probeCalls().filter((call) => call.host === 'host-a.test').length, 2);
});

test('one host + one session is still exactly one request', async () => {
  reset();
  await connect(HOST_A);
  await useStore.getState().probeGit('ses_a');
  await useStore.getState().probeGit('ses_a');
  await flush();
  assert.equal(probeCalls().length, 1, 'the probe is cached, not repeated per render');
});

test('a hidden page does not probe; the foreground picks it up', async () => {
  reset();
  await connect(HOST_A);
  useStore.getState().pauseForBackground();
  const before = probeCalls().length;

  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, before, 'a hidden page sends no request');
  assert.equal(useStore.getState().gitProbe, null);

  await useStore.getState().resumeFromForeground();
  await flush();
  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, before + 1, 'the debt is paid once it is visible again');
  assert.equal(useStore.getState().gitProbe?.isRoot, true);
});

test('a new-session probe (no session) uses ?root= and feeds the ball', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: undefined });
  await useStore.getState().probeGit(null, '/repo/a');
  assert.equal(probeCalls().length, 1, 'the directory is probed once');
  assert.equal(probeCalls()[0].search, '?root=%2Frepo%2Fa', 'no session ⇒ ?root=<path>');
  assert.equal(
    useStore.getState().gitProbe?.isRoot,
    true,
    'the ball is fed in the new-session state',
  );
  assert.equal(useStore.getState().gitProbe?.root, '/repo/a');
});

test('different roots are cached separately, and session/root never share a cache key', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: undefined });

  await useStore.getState().probeGit(null, '/repo/a');
  await useStore.getState().probeGit(null, '/repo/a');
  assert.equal(probeCalls().length, 1, 'the same root is cached, not re-asked');
  assert.equal(useStore.getState().gitProbe?.root, '/repo/a');

  await useStore.getState().probeGit(null, '/repo/b');
  assert.equal(probeCalls().length, 2, 'a different root is a different subject');
  assert.equal(probeCalls()[1].search, '?root=%2Frepo%2Fb');
  assert.equal(useStore.getState().gitProbe?.root, '/repo/b');

  await useStore.getState().probeGit(null, '/repo/a');
  assert.equal(probeCalls().length, 2, 'coming back to A serves its cached probe');
  assert.equal(useStore.getState().gitProbe?.root, '/repo/a');

  // Same string as a session id: still a distinct wire request and cache entry.
  await useStore.getState().probeGit('/repo/a');
  assert.equal(probeCalls().length, 3, 'a session id is not the root key');
  assert.equal(probeCalls()[2].search, '?session=%2Frepo%2Fa');
});

test('a new-session probe before the transport is replayed once it lands', async () => {
  reset();
  await useStore.getState().probeGit(null, '/repo/a');
  assert.equal(probeCalls().length, 0, 'no transport ⇒ no request');
  assert.equal(useStore.getState().gitProbe, null);

  await connect(HOST_A);
  assert.equal(probeCalls().length, 1, 'the owed root probe runs when the connection lands');
  assert.equal(probeCalls()[0].search, '?root=%2Frepo%2Fa');
  assert.equal(useStore.getState().gitProbe?.isRoot, true);
});

test('without a session, status / diff / writes fall back to the probed root', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: undefined });
  await useStore.getState().probeGit(null, '/repo/a');
  assert.equal(useStore.getState().gitProbe?.isRoot, true);

  await useStore.getState().refreshGit();
  const statusCall = calls.filter((call) => call.path === '/api/git/status').at(-1);
  assert.equal(statusCall?.search, '?root=%2Frepo%2Fa');
  assert.equal(useStore.getState().gitStatus?.root, '/repo/a');

  await useStore.getState().loadGitDiff('src/a.ts');
  const diffCall = calls.filter((call) => call.path === '/api/git/diff').at(-1);
  assert.equal(diffCall?.search, '?root=%2Frepo%2Fa&path=src%2Fa.ts');
  assert.equal(useStore.getState().gitDiff?.diff, '+added');

  const error = await useStore.getState().gitStage(['src/a.ts']);
  assert.equal(error, null, 'writing works without an active session');
  const stageCall = calls.filter((call) => call.path === '/api/git/stage').at(-1);
  assert.equal(stageCall?.search, '?root=%2Frepo%2Fa');
});

test('with a session the request shape stays ?session=<id>', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: 'ses_a' });
  await useStore.getState().probeGit('ses_a');
  assert.equal(probeCalls().length, 1);
  assert.equal(probeCalls()[0].search, '?session=ses_a');

  await useStore.getState().refreshGit();
  const statusCall = calls.filter((call) => call.path === '/api/git/status').at(-1);
  assert.equal(statusCall?.search, '?session=ses_a');

  const error = await useStore.getState().gitStage(['src/a.ts']);
  assert.equal(error, null);
  const stageCall = calls.filter((call) => call.path === '/api/git/stage').at(-1);
  assert.equal(stageCall?.search, '?session=ses_a');
});

test('the layout owns the trigger; the composer chip does not', () => {
  const read = (rel) => readFileSync(path.resolve(webDir, rel), 'utf8');
  const layout = read('src/components/AppLayout.tsx');
  const chip = read('src/components/GitChip.tsx');
  const fab = read('src/components/GitFab.tsx');
  const store = read('src/store/useStore.ts');

  assert.match(
    layout,
    /void probeGit\(gitSessionId, gitSessionId \? null : gitNewSessionRoot\)/,
    'the layout asks for the open session, or the new-session root when there is none',
  );
  assert.match(
    layout,
    /\[probeGit, gitSessionId, gitNewSessionRoot, transport, visible\]/,
    'and re-asks when the connection, the conversation, the new-session root or the foreground changes',
  );
  assert.match(
    layout,
    /const gitNewSessionRoot = selectedProjectPath\.trim\(\) \|\| server\?\.workspace\?\.trim\(\) \|\| null/,
    'the new-session root prefers the selected project, then the workspace',
  );
  assert.match(layout, /selectedProjectPath/, 'the selected project path feeds the fallback');
  assert.match(layout, /<GitFab \/>/, 'the ball is rendered by the same layout');
  assert.doesNotMatch(chip, /probeGit/, 'the chip is no longer the only producer');
  assert.match(
    fab,
    /if \(!gitProbeOpenable\(probe\)\) return null;/,
    'still hidden outside a repo',
  );

  assert.match(store, /gitProbeKey\(/, 'the cache key carries the connection identity');
  assert.match(store, /gitProbeCache\.clear\(\)/, 'a new connection drops the old answers');
  assert.doesNotMatch(
    store,
    /gitProbeCache\.set\(target, null\)/,
    'a failed probe is never cached as "no git"',
  );
});
