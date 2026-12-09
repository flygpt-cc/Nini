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

test('the chip only exists when the directory is the repository root', () => {
  assert.match(chip, /if \(!probe\?\.isRoot\) return null;/, 'no chip outside a repo root');
  assert.match(chip, /\/api\/git\/probe/, 'one cheap probe decides visibility');
  assert.match(contextBar, /<GitChip \/>/, 'the chip lives in the context row');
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
  assert.match(lib, /export function gitBranchLabel/, 'the chip/header label comes from one helper');
  assert.match(lib, /↑\$\{status\.ahead\}/, 'ahead is rendered as ↑n');
});

test('an older daemon simply has no panel (404 is not an error)', () => {
  assert.match(store, /gitProbeCache\.set\(target, null\)/, 'a failed probe is remembered as "none"');
  assert.match(store, /gitProbe: null, gitStatus: null, gitPanelOpen: false/, 'state resets cleanly');
});
