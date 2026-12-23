#!/usr/bin/env node
/**
 * Git floating panel — source-level pins (no browser).
 *
 *   node apps/web/scripts/git-panel.test.mjs
 *
 * 用户要求（2026-12-09）：
 *
 *   * 「检测到当前目录是 git 初始化的项目根目录」才提供浮窗
 *     → `GitChip` 在 `isRoot === false` 时返回 null（不渲染 chip）；
 *   * 「代码改动列表、本地分支列表、当前分支和远程分支版本差异」
 *     → 面板按 staged/unstaged/conflict/untracked 分组，分支页带 ahead/behind
 *     与两边的提交；
 *   * 「懒加载」
 *     → 探测是一次 `/api/git/probe`；完整状态只在 `openGitPanel()` 里读，
 *     面板不装任何定时器（没有 `setInterval`）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(here, rel), 'utf8');

const chip = read('../src/components/GitChip.tsx');
const panel = read('../src/components/GitPanel.tsx');
const store = read('../src/store/useStore.ts');
const lib = read('../src/lib/gitPanel.ts');
const contextBar = read('../src/components/ContextBar.tsx');
const layout = read('../src/components/AppLayout.tsx');
const fab = read('../src/components/GitFab.tsx');

test('the chip only exists when the directory is the repository root', () => {
  assert.match(chip, /if \(!probe\?\.isRoot\) return null;/, 'no chip outside a repo root');
  assert.match(store, /\/api\/git\/probe/, 'one cheap probe decides visibility');
  assert.match(contextBar, /<GitChip \/>/, 'the chip lives in the context row');
  // 2026-12-10: the probe is *not* the chip's job any more — the chip only
  // renders; `AppLayout` owns the trigger (see `git-probe.test.mjs`).
  assert.doesNotMatch(chip, /probeGit/, 'the chip never drives the global probe');
});

test('the panel is lazy: one read on open, no timers', () => {
  assert.match(store, /openGitPanel: async \(\) => \{/);
  assert.match(store, /openGitPanel[\s\S]{0,220}await get\(\)\.refreshGit\(\)/, 'open reads once');
  assert.match(store, /\/api\/git\/status/, 'full status is a separate read');
  assert.doesNotMatch(panel, /setInterval/, 'no polling loop');
  assert.match(panel, /if \(!open\) return null;/, 'closed panel renders nothing');
  assert.match(layout, /<GitPanel \/>/, 'mounted once at the layout level');
});

test('changes are grouped and branches carry their upstream divergence', () => {
  assert.match(lib, /export function groupChanges/);
  assert.match(lib, /'staged', 'unstaged', 'conflict', 'untracked'/, 'group order is explicit');
  assert.match(panel, /GIT_GROUP_ORDER\.filter/, 'only non-empty groups render');
  assert.match(panel, /status\.aheadCommits/, 'ahead commits are shown');
  assert.match(panel, /status\.behindCommits/, 'behind commits are shown');
  assert.match(
    lib,
    /export function gitBranchLabel/,
    'the chip/header label comes from one helper',
  );
  assert.match(lib, /↑\$\{status\.ahead\}/, 'ahead is rendered as ↑n');
});

test('the desktop ball opens the same window and reads nothing itself', () => {
  // 2026-12-23: the ball also stays for a repository git cannot read as a work
  // tree (core.bare=true): it says why instead of vanishing.
  assert.match(fab, /if \(!gitProbeOpenable\(probe\)\) return null;/, 'no ball outside a repo');
  assert.match(fab, /void openGitPanel\(\)/, 'a click opens the window');
  assert.match(fab, /closeGitPanel\(\)/, 'a second click closes it');
  assert.match(fab, /movedRef\.current > DRAG_THRESHOLD/, 'dragging is not a click');
  assert.match(fab, /window\.addEventListener\('pointermove'/, 'drag tracks on window (WKWebView)');
  assert.doesNotMatch(fab, /api\/git/, 'the ball never fetches: status stays lazy');
  assert.match(layout, /<GitFab \/>/, 'mounted once with the panel');
});

test('the window drags and its header buttons still click', () => {
  assert.match(panel, /closest\('button'\)\) return;/, 'a press on × is not a drag');
  assert.match(panel, /window\.addEventListener\('pointermove'/, 'drag tracks on window');
  assert.match(panel, /const beginResize/, 'the corner resizes');
  assert.match(
    store,
    /closeGitPanel: \(\) => set\(\{ gitPanelOpen: false \}\)/,
    'close really closes',
  );
});

test('switching the conversation replaces both the ball and the window', () => {
  assert.match(store, /syncGitToSession: async \(sessionId\)/, 'one switch routine');
  assert.match(store, /gitStatus: null,\s+gitError: null/, 'the old repo rows are dropped');
  assert.match(
    store,
    /previous !== id\) void get\(\)\.syncGitToSession\(id\)/,
    'selectSession syncs',
  );
  assert.match(store, /syncGitToSession\(session\.id\)/, 'a new session syncs too');
  assert.match(
    store,
    /else set\(\{ gitPanelOpen: false, gitLoading: false \}\)/,
    'a non-repo closes the window',
  );
});

test('rows open a floating action entry, not an inline expansion', () => {
  const menu = read('../src/components/GitActionMenu.tsx');
  const diffWindow = read('../src/components/GitDiffWindow.tsx');
  assert.match(panel, /GitActionMenu/, 'rows open the floating menu');
  assert.match(panel, /setMenu\(\{/, 'clicking a row anchors a menu');
  assert.doesNotMatch(panel, /git-row-actions/, 'no inline row action buttons');
  assert.doesNotMatch(panel, /git-diff"/, 'the diff is not rendered inside the panel');
  assert.match(menu, /position: fixed|className="git-menu"/, 'the menu floats');
  assert.match(
    menu,
    /addEventListener\('pointerdown', onPointerDown, true\)/,
    'outside click closes it',
  );
  assert.match(diffWindow, /data-testid="git-diff-window"/, 'diff is its own window');
  assert.match(diffWindow, /beginDrag/, 'and can be dragged');

  // The actions themselves still exist, now as menu items.
  assert.match(panel, /git-menu-stage/, 'stage');
  assert.match(panel, /git-menu-unstage/, 'unstage');
  assert.match(panel, /git-menu-discard-confirm/, 'discard asks first');
  assert.match(panel, /git-menu-checkout/, 'branch switch');
  assert.match(panel, /gitCreateBranch|createBranch\(name\)/, 'branch create');
  assert.match(panel, /is-entering/, 'window animates open');
  assert.match(panel, /is-leaving/, 'and closed');
  assert.match(store, /\/api\/git\/diff/, 'diff endpoint');
  assert.match(store, /\/api\/git\/stage/, 'stage endpoint');
  assert.match(store, /\/api\/git\/checkout/, 'checkout endpoint');
});

test('an older daemon simply has no panel (404 is not an error)', () => {
  // 2026-12-10: a failure is **not** an answer about the directory — an old
  // daemon (404), a relay route that is not up (503/504) and a blip are all
  // "we learned nothing", so they are never cached as "no git" (`git-probe.test`)
  assert.doesNotMatch(store, /gitProbeCache\.set\(target, null\)/, 'nothing is cached on failure');
  assert.match(store, /gitProbeCache\.set\(key, probe\)/, 'only a real answer is remembered');
  assert.match(
    store,
    /gitProbe: null, gitStatus: null, gitPanelOpen: false/,
    'state resets cleanly',
  );
});

test('T1366: history tab is lazy and opens a separate commit window', () => {
  const commitWindow = read('../src/components/GitCommitWindow.tsx');
  assert.match(panel, /data-testid="git-tab-history"/, 'history is a tab of the same panel');
  assert.match(
    panel,
    /if \(!open \|\| tab !== 'history'\) return;[\s\S]{0,120}loadGitLog\(\)/,
    'history is read only while its tab is open',
  );
  assert.doesNotMatch(panel, /setInterval/, 'still no polling');
  assert.match(store, /\/api\/git\/log/, 'log endpoint');
  assert.match(store, /\/api\/git\/commit/, 'commit detail endpoint');
  assert.match(commitWindow, /data-testid="git-commit-window"/, 'commit detail window');
  assert.match(layout, /<GitCommitWindow \/>/, 'mounted once with the panel and diff window');
  assert.match(layout, /<GitDiffWindow \/>/, 'the diff window is still mounted');
});

test('worktree tab is lazy, managed worktrees can be created and removed', () => {
  assert.match(panel, /data-testid="git-tab-worktrees"/, 'worktree is the fourth tab');
  assert.match(
    panel,
    /if \(!open \|\| tab !== 'worktrees' \|\| gitWorktrees !== null\) return;[\s\S]{0,80}loadGitWorktrees\(\)/,
    'worktrees are read only while their tab is open',
  );
  assert.doesNotMatch(panel, /setInterval/, 'still no polling');
  assert.match(store, /\/api\/git\/worktrees/, 'worktree list endpoint');
  assert.match(store, /\/api\/git\/worktrees\/remove/, 'worktree remove endpoint');
  assert.match(panel, /data-testid="git-worktree-remove"/, 'each linked worktree can be removed');
  assert.match(panel, /data-testid="git-worktree-remove-confirm"/, 'a dirty one asks first');
  assert.match(store, /worktree_dirty/, 'the 409 code is what triggers the second ask');
  assert.match(panel, /data-testid="git-worktree-create"/, 'create from the panel');
  assert.match(panel, /data-testid="git-status-error"/, 'broken repo says why');
  assert.match(fab, /data-broken=/, 'the ball marks a broken repo');
  assert.match(fab, /t\('git\.fab\.title\.worktree'/, 'and a linked worktree');
});
