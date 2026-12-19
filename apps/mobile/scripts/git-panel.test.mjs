#!/usr/bin/env node
/**
 * Git panel on the phone — the pure half + the wiring that must not regress.
 *
 *   node apps/mobile/scripts/git-panel.test.mjs
 *
 * 用户已确认范围（T755）：只读（当前分支 / 改动分组 / 单文件 diff）+ 写操作
 * （stage / unstage / discard）。协议**对齐 web**，不自己发明：
 *
 *   GET  /api/git/probe?session=…   → `is_root` 才给入口（失败 = 没有入口，空面板不行）
 *   GET  /api/git/status?session=…
 *   GET  /api/git/diff?session=…&path=…[&staged=true][&untracked=true]
 *   POST /api/git/stage?session=…    body `{paths}`
 *   POST /api/git/unstage?session=…  body `{paths}`
 *   POST /api/git/discard?session=…  body `{paths, untracked}`
 *
 * What is pinned here:
 *
 *   1. request shapes (path + escaping + body) for all three writes;
 *   2. probe failure / non-root → no entry;
 *   3. `discard` **cannot** produce a request without the second confirmation
 *      (the module returns `null`, so a UI that forgets the dialog sends nothing);
 *   4. error code → readable copy mapping;
 *   5. diff truncation (200 KiB / 3000 lines, UTF-8 boundary safe);
 *   6. the screen really consumes these pieces (no direct endpoint literals,
 *      confirm dialog with cancel first, truncation banner present).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');

const git = await import(pathToFileURL(path.join(srcDir, 'git', 'panel.ts')).href);
const { MESSAGES, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const SESSION = 'ses_1';
const parse = (request) => new URL(`http://daemon.test${request.path}`);

/* ------------------------------------------------------------- probe / gate */

test('probe parses repo root / repository subdir / plain folder', () => {
  const root = git.parseGitProbe({
    is_git: true,
    is_root: true,
    root: '/repo',
    branch: 'main',
    sha: 'abc1234',
  });
  assert.deepEqual(root, { isGit: true, isRoot: true, root: '/repo', branch: 'main', sha: 'abc1234' });

  const sub = git.parseGitProbe({ is_git: true, is_root: false, root: '/repo' });
  assert.equal(sub.isGit, true);
  assert.equal(sub.isRoot, false);

  // A plain folder is an answer, not an error — but it has no panel.
  const plain = git.parseGitProbe({ is_git: false, is_root: false });
  assert.equal(git.gitEntryVisible(plain, true), false);
});

test('probe failure (null) and a disconnected app show NO entry at all', () => {
  assert.equal(git.gitEntryVisible(null, true), false, '404 / network / older daemon');
  assert.equal(git.gitEntryVisible(null, false), false);
  const root = git.parseGitProbe({ is_git: true, is_root: true, root: '/repo' });
  assert.equal(git.gitEntryVisible(root, false), false, 'offline: no entry before probed');
  assert.equal(git.gitEntryVisible(root, true), true);
});

/* --------------------------------------------------------------- requests */

test('probe / status requests carry the session, escaped', () => {
  const probe = git.probeRequest('ses/a b');
  assert.equal(probe.method, 'GET');
  assert.equal(parse(probe).pathname, '/api/git/probe');
  assert.equal(parse(probe).searchParams.get('session'), 'ses/a b');

  const status = git.statusRequest(SESSION);
  assert.equal(status.method, 'GET');
  assert.equal(parse(status).pathname, '/api/git/status');
  assert.equal(parse(status).searchParams.get('session'), SESSION);
});

test('diff request escapes the file path and spells staged / untracked like web', () => {
  const plain = git.diffRequest(SESSION, 'src/a b&c#d.ts');
  assert.equal(plain.method, 'GET');
  assert.equal(parse(plain).pathname, '/api/git/diff');
  assert.equal(parse(plain).searchParams.get('path'), 'src/a b&c#d.ts');
  assert.equal(parse(plain).searchParams.get('session'), SESSION);
  assert.equal(parse(plain).searchParams.has('staged'), false);
  assert.equal(parse(plain).searchParams.has('untracked'), false);

  const staged = git.diffRequest(SESSION, 'app.tsx', true, false);
  assert.equal(parse(staged).searchParams.get('staged'), 'true');

  const untracked = git.diffRequest(SESSION, 'new file.md', false, true);
  assert.equal(parse(untracked).searchParams.get('untracked'), 'true');
  assert.equal(parse(untracked).searchParams.get('path'), 'new file.md');
});

test('stage / unstage / discard bodies match web exactly', () => {
  const stage = git.writeRequest({ kind: 'stage', paths: ['a.ts', 'b c.ts'] }, SESSION);
  assert.equal(stage.method, 'POST');
  assert.equal(parse(stage).pathname, '/api/git/stage');
  assert.equal(parse(stage).searchParams.get('session'), SESSION);
  assert.deepEqual(stage.body, { paths: ['a.ts', 'b c.ts'] });

  const unstage = git.writeRequest({ kind: 'unstage', paths: ['a.ts'] }, SESSION);
  assert.equal(parse(unstage).pathname, '/api/git/unstage');
  assert.deepEqual(unstage.body, { paths: ['a.ts'] });

  const discard = git.writeRequest(
    { kind: 'discard', paths: ['a.ts'], untracked: true, confirmed: true },
    SESSION,
  );
  assert.equal(parse(discard).pathname, '/api/git/discard');
  assert.deepEqual(discard.body, { paths: ['a.ts'], untracked: true });

  // Tracked discard must still send `untracked: false` (the service defaults it,
  // but web sends the field; identical bodies keep one contract).
  const tracked = git.writeRequest({ kind: 'discard', paths: ['a.ts'], confirmed: true }, SESSION);
  assert.deepEqual(tracked.body, { paths: ['a.ts'], untracked: false });
});

test('discard without the second confirmation produces NO request', () => {
  assert.equal(git.writeRequest({ kind: 'discard', paths: ['a.ts'], untracked: false }, SESSION), null);
  assert.equal(git.writeRequest({ kind: 'discard', paths: ['a.ts'], untracked: true }, SESSION), null);
  // And an empty path list never becomes `{paths: []}`.
  assert.equal(git.writeRequest({ kind: 'stage', paths: [] }, SESSION), null);
  assert.equal(git.writeRequest({ kind: 'stage', paths: ['  '] }, SESSION), null);
});

/* ------------------------------------------------------------- error copy */

test('error codes map to one readable kind (never a raw stack)', () => {
  const kind = (error) => git.gitErrorKind(error);

  assert.equal(kind({ status: 0, code: 'network_error' }), 'offline');
  assert.equal(kind({ status: 503, code: 'rpc_offline' }), 'offline');
  assert.equal(kind({ status: 504, code: 'rpc_timeout' }), 'timeout');
  assert.equal(kind({ status: 404, code: 'not_found' }), 'unsupported');
  // An old daemon without `/api/git/*` is a 404 at the route level.
  assert.equal(kind({ status: 404, code: 'http_404', message: 'Not Found' }), 'unsupported');
  assert.equal(kind({ status: 422, code: 'not_a_repository' }), 'notRepo');
  assert.equal(kind({ status: 501, code: 'git_not_installed' }), 'noGit');
  assert.equal(kind({ status: 404, code: 'session_not_found' }), 'sessionGone');
  assert.equal(kind({ status: 422, code: 'git_failed', message: 'fatal: x' }), 'rejected');
  assert.equal(kind({ status: 500, code: 'boom' }), 'failed');
  assert.equal(kind({ status: 418, code: 'teapot' }), 'unknown');
  assert.equal(kind('not an error'), 'unknown');
});

test('every error kind has Chinese + English copy, and git stderr is carried through', () => {
  for (const kind of git.GIT_ERROR_KINDS) {
    const key = git.GIT_ERROR_KEYS[kind];
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy for ${kind} (${key})`);
    assert.ok(entry.zh && entry.en, `copy for ${kind} needs both languages`);
    assert.notEqual(t(key, { message: 'fatal: x' }), key);
  }
  // `422 git_failed` is the daemon's own stderr — the readable line must keep it.
  const rejected = git.gitErrorText({ status: 422, code: 'git_failed', message: 'fatal: dirty tree' }, t);
  assert.equal(rejected, 'fatal: dirty tree');
  // Offline text must not claim the repo is gone.
  assert.match(
    git.gitErrorText({ status: 0, code: 'network_error' }, t),
    /连接|网络|retry|连接不上/i,
  );
});

/* ---------------------------------------------------------- diff truncation */

test('a short diff is untouched and counted', () => {
  const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
  const out = git.truncateDiff(diff);
  assert.equal(out.text, diff);
  assert.equal(out.truncated, false);
  assert.equal(out.lines, 6);
});

test('a 5000-line diff is capped at 3000 lines and marked truncated', () => {
  const diff = Array.from({ length: 5000 }, (_, i) => `+line ${i}`).join('\n');
  const out = git.truncateDiff(diff);
  assert.equal(out.truncated, true);
  assert.ok(out.lines <= git.GIT_DIFF_MAX_LINES, `lines=${out.lines}`);
  assert.equal(out.text.split('\n').length, out.lines);
  assert.ok(out.text.startsWith('+line 0'));
});

test('a 300 KiB single line is byte-capped without splitting a UTF-8 codepoint', () => {
  const diff = `+${'改'.repeat(120 * 1024)}`; // 1 + 3 * 120 KiB of UTF-8
  const out = git.truncateDiff(diff);
  const bytes = Buffer.byteLength(out.text, 'utf8');
  assert.equal(out.truncated, true);
  assert.ok(bytes <= git.GIT_DIFF_MAX_BYTES, `bytes=${bytes}`);
  assert.equal(out.text.includes('\uFFFD'), false, 'must not emit a broken codepoint');
  // What survived is still a prefix of the original line.
  assert.ok(diff.startsWith(out.text));
});

/* -------------------------------------------------------------- grouping */

test('changes bucket as staged / unstaged / untracked; badges stay readable', () => {
  const changes = [
    { path: 'a', status: 'modified', staged: true, untracked: false },
    { path: 'b', status: 'modified', staged: false, untracked: false },
    { path: 'c', status: 'untracked', staged: false, untracked: true },
    { path: 'd', status: 'added', staged: true, untracked: false },
  ];
  const buckets = git.groupChanges(changes);
  assert.deepEqual(buckets.staged.map((c) => c.path), ['a', 'd']);
  assert.deepEqual(buckets.unstaged.map((c) => c.path), ['b']);
  assert.deepEqual(buckets.untracked.map((c) => c.path), ['c']);
  assert.equal(git.changeBadge(changes[0]), 'M');
  assert.equal(git.changeBadge(changes[3]), 'A');
  assert.equal(git.changeBadge(changes[2]), 'U?');
});

test('status parser is total: junk rows dropped, branch/detached kept', () => {
  const status = git.parseGitStatus({
    is_git: true,
    is_root: true,
    root: '/repo',
    branch: 'main',
    detached: false,
    sha: 'abc1234',
    changes: [
      { path: 'a.ts', status: 'modified', staged: false, untracked: false },
      { path: '', status: 'modified' }, // no path
      null,
      { path: 'b.ts', status: 'renamed', staged: true, untracked: false, rename_from: 'old.ts' },
    ],
  });
  assert.equal(status.branch, 'main');
  assert.equal(status.changes.length, 2);
  assert.equal(status.changes[1].renameFrom, 'old.ts');
});

/* ------------------------------------------------------------ screen wiring */

test('ChatScreen probes the session and renders no git entry on failure', () => {
  const screen = source('src/screens/ChatScreen.tsx');
  assert.match(screen, /probeRequest\(/, 'ChatScreen must ask /api/git/probe for this session');
  assert.match(screen, /parseGitProbe\(/, 'the probe answer must be parsed, not trusted');
  assert.match(screen, /gitEntryVisible\(/, 'the tab is gated by the probe answer');
  // The git tab is *appended under the gate*, never part of the base list.
  assert.match(
    screen,
    /gitEntryVisible\(gitProbe, ready\)[\s\S]{0,160}?GIT_TOOL_TAB/,
    'GIT_TOOL_TAB only appears behind the probe gate',
  );
  assert.equal(
    (screen.match(/GIT_TOOL_TAB/g) ?? []).length,
    2,
    'one import + one append site (no unconditional render)',
  );
  // Failure path: the catch clears the probe → the tab disappears.
  assert.match(
    screen,
    /catch[\s\S]{0,120}?setGitProbe\(null\)/,
    'a probe failure must clear the probe (no empty panel entry)',
  );
  // Only one entry point renders the panel.
  assert.match(screen, /<GitPanel[\s\S]{0,200}?sessionId=\{sessionId\}/);
});

test('GitPanel sends writes only through the gated request builder', () => {
  const panel = source('src/screens/GitPanel.tsx');
  // No endpoint literals in the component: the module owns the protocol.
  for (const literal of [
    '/api/git/probe',
    '/api/git/status',
    '/api/git/diff',
    '/api/git/stage',
    '/api/git/unstage',
    '/api/git/discard',
  ]) {
    assert.equal(panel.includes(literal), false, `GitPanel must not hard-code ${literal}`);
  }
  assert.match(panel, /writeRequest\(/);
  // The only place `confirmed: true` is passed is the confirm handler.
  const confirmed = panel.match(/confirmed:\s*true/g) ?? [];
  assert.equal(confirmed.length, 1, 'exactly one confirmed discard site');
  // `kind: 'discard'` exists only inside that confirm handler.
  assert.equal(
    (panel.match(/kind:\s*'discard'/g) ?? []).length,
    1,
    'the only discard intent is the confirmed one',
  );
  assert.match(panel, /Alert\.alert\(/);
  // Cancel button comes first and is the default focus (iOS `cancel` style).
  assert.match(
    panel,
    /Alert\.alert\([\s\S]{0,120}?\[\s*\{\s*text:\s*t\('action\.cancel'\)[\s\S]{0,80}?style:\s*'cancel'/,
    'discard dialog: cancel first with cancel style → default focus stays on cancel',
  );
  assert.match(panel, /t\('git\.discard\.confirm'/, 'the dialog spells out the loss');
  // Truncation must be visible, never a silently shortened diff.
  assert.match(panel, /truncateDiff\(/);
  assert.match(panel, /t\('git\.diff\.truncated',/);
});

test('touch targets are ≥44pt and the diff has a retry path', () => {
  const panel = source('src/screens/GitPanel.tsx');
  assert.match(panel, /GIT_TOUCH/);
  assert.match(panel, /minHeight:\s*GIT_TOUCH/, 'rows and buttons own a 44pt floor');
  // A failed read/write must offer a retry, not just an error line.
  assert.match(panel, /t\('git\.retry'\)/);
  assert.match(panel, /t\('git\.error'/, 'readable error copy with the detail');
});

/* ------------------------------------------------- one native Modal (T1334) */

test('GitPanel renders exactly ONE native Modal (menu + diff are layers inside it)', () => {
  const panel = source('src/screens/GitPanel.tsx');
  const opens = panel.match(/<Modal\b/g) ?? [];
  const closes = panel.match(/<\/Modal>/g) ?? [];
  assert.equal(opens.length, 1, `expected exactly one native Modal, found ${opens.length}`);
  assert.equal(closes.length, 1, `expected exactly one </Modal>, found ${closes.length}`);
  // iOS presents one native modal at a time: a second/third sibling Modal
  // (menu, diff) fails to present while the panel's Modal is still up.
  assert.equal(
    /visible=\{[^}]*diffTarget/.test(panel),
    false,
    'the diff must not be a second Modal keyed on diffTarget',
  );
  assert.equal(
    /visible=\{[^}]*menu\b/.test(panel),
    false,
    'the action menu must not be a second Modal keyed on menu',
  );
  // Both layers are rendered inside the single Modal element.
  const open = panel.indexOf('<Modal');
  const close = panel.indexOf('</Modal>');
  for (const marker of [
    'testID="git-menu-scrim"',
    'testID="git-menu-diff"',
    'testID="git-menu-stage"',
    'testID="git-menu-unstage"',
    'testID="git-menu-discard"',
    'testID="git-menu-cancel"',
    'testID="git-diff-close"',
    'testID="git-diff-text"',
    'testID="git-diff-truncated"',
  ]) {
    const at = panel.indexOf(marker);
    assert.ok(at > open && at < close, `${marker} must render inside the single Modal tree`);
  }
});

test('openDiff switches in the same tick — no 250 ms Modal hand-off timer', () => {
  const panel = source('src/screens/GitPanel.tsx');
  assert.equal(panel.includes('MODAL_HANDOFF_MS'), false, 'the hand-off constant must be gone');
  assert.equal(panel.includes('visibleRef'), false, 'the hand-off ref must be gone');
  assert.equal(/\bsetTimeout\b/.test(panel), false, 'no timer between menu and diff');
  assert.match(
    panel,
    /const openDiff = useCallback\(\(change: GitChange\) => \{[\s\S]{0,300}?setMenu\(null\)[\s\S]{0,200}?setDiffTarget\(change\)[\s\S]{0,40}?\}, \[\]\);/,
    'openDiff closes the menu and sets diffTarget synchronously',
  );
});

test('the single Modal owns the back-button hierarchy: diff → menu → close panel', () => {
  const panel = source('src/screens/GitPanel.tsx');
  const onRequestClose = panel.match(/<Modal\s+visible=\{visible\}[\s\S]{0,80}?onRequestClose=\{(\w+)\}/);
  assert.ok(onRequestClose, 'onRequestClose is the single modal back path');
  const handler = panel.match(
    new RegExp(`const ${onRequestClose[1]} = useCallback\\(\\(\\) => \\{([\\s\\S]*?)\\n {2}\\}, \\[`),
  );
  assert.ok(handler, 'expected the back-button handler the Modal points at');
  const body = handler[1];
  const diffAt = body.search(/if \(diffTarget\)/);
  const menuAt = body.search(/if \(menu\)/);
  const closeAt = body.search(/onClose\(\)/);
  assert.ok(
    diffAt >= 0 && menuAt > diffAt && closeAt > menuAt,
    'back closes the diff first, then the menu, then the panel',
  );
});

test('chatTools gains git only when the probe said root', () => {
  const tabs = git.chatToolsWithGit(false);
  assert.deepEqual(tabs.map((tab) => tab.tool), ['files', 'terminal']);
  const withGit = git.chatToolsWithGit(true);
  assert.deepEqual(withGit.map((tab) => tab.tool), ['files', 'terminal', 'git']);
  const tab = withGit[2];
  assert.equal(tab.labelKey, 'git.title');
  assert.equal(tab.testID, 'chat-git');
  assert.ok(tab.glyph.length > 0);
});
