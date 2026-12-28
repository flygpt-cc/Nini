#!/usr/bin/env node
/**
 * T1366 — git history (log + commit detail): pure parsing, store requests and
 * source pins (no browser).
 *
 *   node apps/web/scripts/git-history.test.mjs
 *
 * 用户需求：「git 支持查看历史log 标明时间、作者、标题、改动内容」。
 *
 * What this pins:
 *
 *   * `parseGitLog` / `parseGitCommit` are defensive: a 404 / missing fields /
 *     binary (`null`) line counts never break the panel;
 *   * `formatGitTime` renders local `YYYY-MM-DD HH:mm` and returns garbage as-is;
 *   * `loadGitLog` / `loadGitCommit` send `?session=<id>` or the new-session
 *     `?root=<path>` fallback, and read lazily (a second call is cached);
 *   * switching repository / session / branch clears `gitLog` and `gitCommit`,
 *     and an in-flight answer from the previous connection is dropped;
 *   * the history tab is lazy, the diff is not rendered inside the panel, and
 *     the commit detail lives in its own draggable window.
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
const read = (rel) => readFileSync(path.resolve(webDir, rel), 'utf8');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-githistory-'));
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

const calls = [];
let probeRoot = '/repo/a';
let probeNonRoot = false;
/** When set, `/api/git/log` waits until `gate.release()` (in-flight stale-answer test). */
let logGate = null;

const LOG_ENTRY = {
  sha: 'a'.repeat(40),
  short_sha: 'aaaaaaaa',
  author: 'Alice Zhang',
  author_email: 'alice@example.com',
  date: '2026-12-22T10:30:00+08:00',
  subject: 'third: rename and binary',
  files: [
    {
      path: 'renamed file.txt',
      status: 'renamed',
      additions: 1,
      deletions: 0,
      old_path: 'old.txt',
    },
    { path: '中文 文件.txt', status: 'added', additions: 2, deletions: 0, old_path: null },
    { path: 'data.bin', status: 'added', additions: null, deletions: null, old_path: null },
  ],
  additions: 3,
  deletions: 0,
  file_count: 3,
};

const COMMIT_DETAIL = {
  ...LOG_ENTRY,
  diff: 'diff --git a/renamed file.txt b/renamed file.txt\n+five\n',
  truncated: false,
};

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
    const queriedRoot = parsed.searchParams.get('root');
    const root = queriedRoot || probeRoot;
    return jsonResponse({
      is_git: !probeNonRoot,
      is_root: queriedRoot ? true : !probeNonRoot,
      root,
      branch: 'main',
      sha: 'aaaaaaaa',
    });
  }
  if (pathname === '/api/git/status') {
    return jsonResponse({
      is_git: true,
      is_root: true,
      root: parsed.searchParams.get('root') ?? probeRoot,
      branch: 'main',
      detached: false,
      sha: 'aaaaaaaa',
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
  if (pathname === '/api/git/log') {
    if (logGate) {
      return new Promise((resolve) => {
        logGate.release = () =>
          resolve(
            jsonResponse({
              is_git: true,
              root: parsed.searchParams.get('root') ?? probeRoot,
              branch: 'main',
              entries: [LOG_ENTRY],
            }),
          );
      });
    }
    return jsonResponse({
      is_git: true,
      root: parsed.searchParams.get('root') ?? probeRoot,
      branch: 'main',
      entries: [LOG_ENTRY],
    });
  }
  if (pathname === '/api/git/commit') {
    return jsonResponse({
      is_git: true,
      root: parsed.searchParams.get('root') ?? probeRoot,
      commit: COMMIT_DETAIL,
    });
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

const lib = await import(pathToFileURL(path.join(buildDir, 'apps/web/src/lib/gitPanel.js')).href);
const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));
const callsTo = (pathname) => calls.filter((call) => call.path === pathname);

function reset(root = '/repo/a') {
  useStore.getState().disconnect();
  calls.length = 0;
  FakeWebSocket.instances = [];
  probeRoot = root;
  probeNonRoot = false;
  logGate = null;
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
/* pure parsing                                                               */
/* -------------------------------------------------------------------------- */

test('parseGitLog reads entries, files, binary counts and tolerates garbage', () => {
  const log = lib.parseGitLog({
    is_git: true,
    root: '/repo/a',
    branch: 'main',
    entries: [
      LOG_ENTRY,
      { sha: '', subject: 'no sha is dropped' },
      {
        sha: 'b'.repeat(40),
        subject: 'minimal',
        files: [{ path: 'x.txt', status: 'modified' }, { nope: true }],
      },
      'not-an-object',
    ],
  });
  assert.equal(log.isGit, true);
  assert.equal(log.root, '/repo/a');
  assert.equal(log.branch, 'main');
  assert.equal(log.entries.length, 2, 'entries without a sha (or non-objects) are dropped');

  const [first, second] = log.entries;
  assert.equal(first.sha, 'a'.repeat(40));
  assert.equal(first.shortSha, 'aaaaaaaa');
  assert.equal(first.author, 'Alice Zhang');
  assert.equal(first.authorEmail, 'alice@example.com');
  assert.equal(first.date, '2026-12-22T10:30:00+08:00');
  assert.equal(first.subject, 'third: rename and binary');
  assert.equal(first.fileCount, 3);
  assert.equal(first.additions, 3);
  assert.equal(first.deletions, 0);
  assert.deepEqual(first.files[0], {
    path: 'renamed file.txt',
    status: 'renamed',
    additions: 1,
    deletions: 0,
    oldPath: 'old.txt',
  });
  assert.equal(first.files[2].additions, null, 'binary keeps null, not 0');
  assert.equal(first.files[2].deletions, null);

  assert.equal(second.shortSha, 'bbbbbbbb', 'short sha falls back to the first 8 chars');
  assert.equal(second.fileCount, 1, 'fileCount falls back to the parsed file list');
  assert.equal(second.author, '');
  assert.equal(second.files[0].oldPath, null);

  // Old daemon (404 body), null, empty object, or a plain string: no crash.
  for (const raw of [null, undefined, {}, 'nope', 42, { code: 'not_found' }]) {
    const empty = lib.parseGitLog(raw);
    assert.equal(empty.isGit, false);
    assert.deepEqual(empty.entries, []);
  }
  assert.equal(lib.parseGitLog([LOG_ENTRY]).entries.length, 1, 'a bare array is tolerated');
});

test('parseGitCommit reads the patch and defaults missing fields', () => {
  const detail = lib.parseGitCommit({
    is_git: true,
    root: '/repo/a',
    commit: COMMIT_DETAIL,
  });
  assert.ok(detail);
  assert.equal(detail.sha, LOG_ENTRY.sha);
  assert.equal(detail.subject, LOG_ENTRY.subject);
  assert.equal(detail.diff, COMMIT_DETAIL.diff);
  assert.equal(detail.truncated, false);
  assert.equal(detail.fileCount, 3);

  const truncated = lib.parseGitCommit({
    commit: { ...COMMIT_DETAIL, diff: '+x', truncated: true },
  });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.diff, '+x');

  const bare = lib.parseGitCommit({ commit: { sha: 'c'.repeat(40) } });
  assert.equal(bare.diff, '');
  assert.equal(bare.truncated, false);
  assert.deepEqual(bare.files, []);

  assert.equal(lib.parseGitCommit({ is_git: false, commit: null }), null);
  assert.equal(lib.parseGitCommit(null), null);
  assert.equal(lib.parseGitCommit({}), null);
});

test('formatGitTime renders local YYYY-MM-DD HH:mm and leaves garbage alone', () => {
  const iso = '2026-12-22T10:30:00+08:00';
  const shown = lib.formatGitTime(iso);
  assert.match(shown, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const date = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  assert.equal(
    shown,
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
      date.getHours(),
    )}:${pad(date.getMinutes())}`,
    'it is local time, matching Date getters',
  );
  assert.equal(lib.formatGitTime('not-a-date'), 'not-a-date');
  assert.equal(lib.formatGitTime(''), '');
});

test('commitFileBadge maps semantic statuses to one-letter badges', () => {
  const badge = (status) =>
    lib.commitFileBadge({ path: 'a', status, additions: 1, deletions: 0, oldPath: null });
  assert.equal(badge('added'), 'A');
  assert.equal(badge('deleted'), 'D');
  assert.equal(badge('renamed'), 'R');
  assert.equal(badge('modified'), 'M');
  assert.equal(badge('typechange'), 'T');
  assert.equal(badge('whatever'), 'M');
});

/* -------------------------------------------------------------------------- */
/* store: requests, laziness, stale answers                                   */
/* -------------------------------------------------------------------------- */

test('loadGitLog uses ?session=<id>&limit=30 and is cached until forced', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: 'ses_a' });
  await useStore.getState().probeGit('ses_a');
  calls.length = 0;

  await useStore.getState().loadGitLog();
  const logCalls = callsTo('/api/git/log');
  assert.equal(logCalls.length, 1, 'one read for the history tab');
  assert.equal(logCalls[0].search, '?session=ses_a&limit=30');
  assert.equal(useStore.getState().gitLog.length, 1);
  assert.equal(useStore.getState().gitLog[0].author, 'Alice Zhang');
  assert.equal(useStore.getState().gitLogLoaded, true);
  assert.equal(useStore.getState().gitLogLoading, false);

  await useStore.getState().loadGitLog();
  assert.equal(callsTo('/api/git/log').length, 1, 'a loaded list is not re-read per render');

  await useStore.getState().loadGitLog(true);
  assert.equal(callsTo('/api/git/log').length, 2, 'force re-reads (refresh button)');
});

test('loadGitLog falls back to ?root=<path> when there is no active session', async () => {
  reset('/repo/root');
  await connect(HOST_A);
  useStore.setState({ activeSessionId: undefined });
  await useStore.getState().probeGit(null, '/repo/root');
  calls.length = 0;

  await useStore.getState().loadGitLog();
  const logCalls = callsTo('/api/git/log');
  assert.equal(logCalls.length, 1);
  assert.equal(logCalls[0].search, '?root=%2Frepo%2Froot&limit=30');
  assert.equal(useStore.getState().gitLog.length, 1);
});

test('loadGitCommit sends the sha with the same target and clearGitCommit closes it', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: undefined });
  await useStore.getState().probeGit(null, '/repo/root');
  calls.length = 0;

  await useStore.getState().loadGitCommit(LOG_ENTRY.sha);
  const commitCalls = callsTo('/api/git/commit');
  assert.equal(commitCalls.length, 1);
  assert.equal(
    commitCalls[0].search,
    `?root=%2Frepo%2Froot&sha=${'a'.repeat(40)}`,
    'root fallback + sha in the query string',
  );
  const commit = useStore.getState().gitCommit;
  assert.equal(commit.sha, LOG_ENTRY.sha);
  assert.equal(commit.diff, COMMIT_DETAIL.diff);
  assert.equal(useStore.getState().gitCommitLoading, false);

  useStore.getState().clearGitCommit();
  assert.equal(useStore.getState().gitCommit, null);
  assert.equal(useStore.getState().gitCommitError, null);

  // A session target uses ?session= instead.
  useStore.setState({ activeSessionId: 'ses_a' });
  await useStore.getState().probeGit('ses_a');
  calls.length = 0;
  await useStore.getState().loadGitCommit('bbbbbbbb');
  assert.equal(callsTo('/api/git/commit')[0].search, '?session=ses_a&sha=bbbbbbbb');
});

test('switching session or repository clears gitLog and gitCommit', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: 'ses_a' });
  await useStore.getState().probeGit('ses_a');
  await useStore.getState().loadGitLog();
  await useStore.getState().loadGitCommit(LOG_ENTRY.sha);
  assert.equal(useStore.getState().gitLog.length, 1);
  assert.ok(useStore.getState().gitCommit);

  await useStore.getState().syncGitToSession('ses_b');
  assert.deepEqual(useStore.getState().gitLog, [], 'old repo history is dropped on a switch');
  assert.equal(useStore.getState().gitCommit, null, 'and the open commit detail with it');
  assert.equal(useStore.getState().gitLogLoaded, false);

  // Reload, then move to another repository: the changed root clears again.
  await useStore.getState().loadGitLog();
  await useStore.getState().loadGitCommit(LOG_ENTRY.sha);
  probeRoot = '/repo/b';
  await useStore.getState().probeGit('ses_c');
  assert.equal(useStore.getState().gitProbe?.root, '/repo/b');
  assert.deepEqual(useStore.getState().gitLog, []);
  assert.equal(useStore.getState().gitCommit, null);

  // A non-repository answer clears as well.
  probeNonRoot = true;
  useStore.setState({ gitLog: [LOG_ENTRY], gitCommit: COMMIT_DETAIL });
  await useStore.getState().probeGit('ses_d');
  assert.equal(useStore.getState().gitProbe?.isRoot, false);
  assert.deepEqual(useStore.getState().gitLog, []);
  assert.equal(useStore.getState().gitCommit, null);
});

test('a branch change from refreshGit also clears the history', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: 'ses_a' });
  await useStore.getState().probeGit('ses_a');
  await useStore.getState().loadGitLog();
  await useStore.getState().loadGitCommit(LOG_ENTRY.sha);
  assert.equal(useStore.getState().gitLog.length, 1);
  // Simulate a checkout: the status read now says another branch on the same root.
  useStore.setState({
    gitStatus: { ...useStore.getState().gitStatus, root: '/repo/a', branch: 'main' },
  });
  useStore.setState({ gitLog: [LOG_ENTRY], gitCommit: COMMIT_DETAIL });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/git/status')) {
      return jsonResponse({
        is_git: true,
        is_root: true,
        root: '/repo/a',
        branch: 'feat/other',
        detached: false,
        sha: 'aaaaaaaa',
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
    return originalFetch(url, init);
  };
  try {
    await useStore.getState().refreshGit();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(useStore.getState().gitStatus?.branch, 'feat/other');
  assert.deepEqual(useStore.getState().gitLog, []);
  assert.equal(useStore.getState().gitCommit, null);
});

test('an in-flight log from the previous connection is not written back', async () => {
  reset();
  await connect(HOST_A);
  useStore.setState({ activeSessionId: 'ses_a' });
  await useStore.getState().probeGit('ses_a');
  logGate = {};
  const pending = useStore.getState().loadGitLog();
  await flush();
  assert.equal(logGate.release instanceof Function, true, 'log request is in flight');

  // Reconnect to another host while the first log request is still in flight.
  await connect(HOST_B);
  assert.deepEqual(useStore.getState().gitLog, [], 'a new connection starts empty');

  // The old daemon answers now; the store must drop it.
  logGate.release();
  logGate = null;
  await pending;
  await flush();
  assert.deepEqual(useStore.getState().gitLog, [], 'the old daemon answer is discarded');
  assert.equal(useStore.getState().gitLogLoaded, false);
});

/* -------------------------------------------------------------------------- */
/* source pins                                                                */
/* -------------------------------------------------------------------------- */

test('the history tab is lazy and the diff lives in its own window', () => {
  const panel = read('src/components/GitPanel.tsx');
  const commitWindow = read('src/components/GitCommitWindow.tsx');
  const layout = read('src/components/AppLayout.tsx');
  const store = read('src/store/useStore.ts');
  const libSource = read('src/lib/gitPanel.ts');
  const diffWindow = read('src/components/GitDiffWindow.tsx');

  assert.match(panel, /data-testid="git-tab-history"/, 'history is the third tab');
  assert.match(panel, /tab === 'history'/, 'and switches the body to it');
  assert.match(store, /\/api\/git\/log/, 'log endpoint');
  assert.match(store, /\/api\/git\/commit/, 'commit endpoint');
  assert.match(panel, /if \(!open\) return null;/, 'closed panel renders nothing');
  assert.doesNotMatch(panel, /setInterval/, 'history does not poll');
  assert.match(
    panel,
    /if \(!open \|\| tab !== 'history'\) return;[\s\S]{0,120}loadGitLog\(\)/,
    'log is only read while the history tab is open',
  );
  assert.match(panel, /loadGitCommit\(entry\.sha\)/, 'clicking a commit opens its detail');
  assert.match(panel, /formatGitTime\(entry\.date\)/, 'time is shown');
  assert.match(panel, /entry\.author/, 'author is shown');
  assert.match(panel, /entry\.subject/, 'subject is shown');
  assert.match(panel, /entry\.fileCount/, 'changed file count is shown');
  assert.match(panel, /entry\.files\.slice/, 'changed file names are shown');
  assert.match(panel, /git-log-add/, 'additions are shown');
  assert.match(panel, /git-log-del/, 'deletions are shown');
  assert.doesNotMatch(panel, /diff-line/, 'diff lines are not rendered inside the panel');
  assert.doesNotMatch(panel, /git-diff"/, 'the diff window is not inlined');

  assert.match(commitWindow, /data-testid="git-commit-window"/, 'detail is its own window');
  assert.match(commitWindow, /data-testid="git-commit-close"/, 'can be closed');
  assert.match(commitWindow, /splitDiff/, 'T1367: uses the side-by-side splitter');
  assert.match(commitWindow, /data-layout="side-by-side"/, 'T1367: diff is rendered side-by-side');
  assert.match(commitWindow, /git-split-row/, 'T1367: stable row testid/data hooks');
  assert.match(commitWindow, /data-side=/, 'T1367: left/right cells are addressable');
  assert.match(commitWindow, /git\.commit\.old/, 'T1367: old column header is translated');
  assert.match(commitWindow, /git\.commit\.new/, 'T1367: new column header is translated');
  assert.doesNotMatch(
    commitWindow,
    /classifyDiff/,
    'T1367: unified single-column path is replaced',
  );
  assert.match(commitWindow, /diff-line/, 'reuses the diff line styling');
  assert.match(commitWindow, /beginDrag/, 'can be dragged');
  assert.match(commitWindow, /beginResize/, 'can be resized');
  assert.match(commitWindow, /commit\.diff/, 'shows the unified diff');
  assert.match(commitWindow, /commit\.files/, 'lists the changed files');
  assert.match(commitWindow, /clearGitCommit/, 'closing clears the commit');
  assert.match(layout, /<GitCommitWindow \/>/, 'mounted once at the layout level');
  assert.match(
    diffWindow,
    /data-testid="git-diff-window"/,
    'the existing diff window is untouched',
  );
  assert.match(libSource, /export function parseGitLog/, 'log parser');
  assert.match(libSource, /export function parseGitCommit/, 'commit parser');
  assert.match(libSource, /export function formatGitTime/, 'time formatter');
  assert.match(store, /gitHistoryCleared\(\)/, 'history state is cleared on target changes');
  assert.match(store, /gitTargetQuery\(get\(\)\) !== target/, 'stale answers are dropped');
});
