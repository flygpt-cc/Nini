#!/usr/bin/env node
/**
 * 编辑页的「未保存改动」diff —— 本地算，不发请求。
 *
 *   node apps/web/scripts/unsaved-diff.test.mjs
 *
 * 用户要求：「编辑页支持 hash 校验保存与未提交 diff」。hash 校验保存原本就有；
 * 缺的是**编辑器里还没保存的改动**的 diff —— 原来的 `diff` 标签调
 * `GET /api/files/diff`，那是文件 vs git HEAD 的工作区 diff，不是草稿。
 *
 * 这里钉住七件事：
 *
 *   1. `draft === content` 时入口不渲染（纯函数返回 `null`，按钮由它派生）；
 *   2. 改动后入口出现，徽标行数正确（`+3 −1`），中英文案分开；
 *   3. 生成的 patch 是 unified diff（`---` / `+++` / `@@` / 变更行），且能被
 *      `<DiffView>` 用的同一个 `parsePatch` 解析 —— 不新写渲染器；
 *   4. 保存成功后 `content` 跟上草稿、`hash` 更新、未保存入口归零；
 *   5. 409 冲突：草稿 / 已保存内容 / hash 全部原样保留（不让服务端内容盖掉草稿）；
 *   6. 「工作区 diff」仍走服务端（唯一的 `fetchFileDiff` 调用点），
 *      「未保存改动」的模块里没有 transport / fetch / await；
 *   7. 大文件（> `MAX_FILE_BYTES`）仍然在渲染前被 413 拒绝（回归）；
 *   8. 草稿几乎整篇被替换时，逐行 diff 会超时放弃（返回 timedOut）而不是卡死页面。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parsePatch } from 'diff';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const {
  applySaveOutcome,
  createUnsavedPatch,
  diffBadge,
  diffStat,
  fileTooLarge,
  hasUnsavedChanges,
  unsavedDiffEntry,
} = await import(pathToFileURL(path.join(SRC, 'lib', 'editorDiff.ts')).href);
const { MESSAGES } = await import(pathToFileURL(path.join(SRC, 'lib', 'i18n.ts')).href);

/* ---------------------------------------------------------------- fixtures */

const CONTENT = 'one\ntwo\nthree\nfour\n';
/** Replaces `two` with three lines ⇒ `+3 −1`. */
const DRAFT = 'one\nTWO-A\nTWO-B\nTWO-C\nthree\nfour\n';
const MAX_FILE_BYTES = 2 * 1024 * 1024;

const editor = () => read('components/FilePanel.tsx');
const state = () => ({ content: CONTENT, draft: DRAFT, hash: 'hash-v1', notice: null });

/* ------------------------------------------------------------------ tests */

test('draft === content → 未保存改动入口不渲染', () => {
  assert.equal(hasUnsavedChanges(CONTENT, CONTENT), false);
  assert.equal(unsavedDiffEntry('src/app.ts', CONTENT, CONTENT), null);
  assert.equal(hasUnsavedChanges(null, DRAFT), false, '还没加载完不算 dirty');

  // 按钮完全由这个返回值派生（`unsaved === null` ⇒ 不进 JSX 分支）。
  assert.match(editor(), /\{mode === 'edit' && unsaved && \(/);
});

test('改动后入口出现，徽标是 +3 −1', () => {
  const entry = unsavedDiffEntry('src/app.ts', CONTENT, DRAFT);
  assert.ok(entry, '有改动就必须有入口');
  assert.deepEqual(entry.stat, { added: 3, removed: 1 });
  assert.equal(entry.badge, '+3 −1');
  assert.equal(entry.timedOut, false);
  assert.equal(diffBadge({ added: 0, removed: 4 }), '−4', '纯删除不写 +0');
  assert.equal(diffBadge({ added: 2, removed: 0 }), '+2', '纯新增不写 −0');

  // 文案：工作区 diff 与未保存改动必须能区分，中英都有。
  assert.equal(MESSAGES['file.unsaved'].zh, '未保存改动');
  assert.equal(MESSAGES['file.unsaved'].en, 'Unsaved changes');
  assert.equal(MESSAGES['file.tabs.diff'].zh, '工作区 diff');
  assert.equal(MESSAGES['file.tabs.diff'].en, 'Workspace diff');

  const source = editor();
  assert.match(source, /<span className="diff-badge">\{unsaved\.badge\}<\/span>/);
  assert.match(source, /\{t\(unsaved\.labelKey\)\}/);
});

test('生成的 patch 是 unified diff，并交给现有 DiffView', () => {
  const patch = createUnsavedPatch('src/app.ts', CONTENT, DRAFT);
  assert.match(patch, /^--- a\/src\/app\.ts\t/m);
  assert.match(patch, /^\+\+\+ b\/src\/app\.ts\t/m);
  assert.match(patch, /^@@ /m);
  assert.match(patch, /^-two$/m);
  assert.match(patch, /^\+TWO-A$/m);
  assert.equal(patch.split('\n').filter((line) => line.startsWith('+TWO-')).length, 3);

  // 面板渲染器就是用 parsePatch 解析这个 patch，不另写一套。
  const files = parsePatch(patch);
  assert.equal(files.length, 1);
  assert.equal(files[0].hunks.length, 1);
  assert.equal(diffStat(patch).added, 3);

  const source = editor();
  assert.match(source, /<DiffView patch=\{unsaved\.patch\} \/>/);
  assert.match(source, /files = parsePatch\(patch\)/);
});

test('保存成功后 hash 更新、未保存入口归零', () => {
  const before = state();
  assert.ok(unsavedDiffEntry('src/app.ts', before.content, before.draft), '保存前是脏的');

  const after = applySaveOutcome(before, { ok: true, hash: 'hash-v2' });
  assert.equal(after.content, DRAFT, 'content 跟上草稿');
  assert.equal(after.draft, DRAFT);
  assert.equal(after.hash, 'hash-v2', 'hash 换成服务端返回的');
  assert.equal(after.notice, 'saved');
  assert.equal(unsavedDiffEntry('src/app.ts', after.content, after.draft), null, '入口消失');
  assert.equal(hasUnsavedChanges(after.content, after.draft), false);

  // 组件把整个状态转移交给同一个 reducer。
  const source = editor();
  assert.match(source, /settle\(\{ ok: true, hash: result\.hash \}\)/);
  assert.match(source, /setHash\(next\.hash\)/);
});

test('409 冲突时草稿保持不变', () => {
  const before = state();
  const after = applySaveOutcome(before, { ok: false, conflict: true });

  assert.equal(after.draft, DRAFT, '草稿必须原样保留');
  assert.equal(after.content, CONTENT, '不把服务端内容灌回 content');
  assert.equal(after.hash, 'hash-v1', '保留旧 hash，下一次保存还能带上 expected_hash');
  assert.equal(after.notice, 'conflict');
  assert.ok(unsavedDiffEntry('src/app.ts', after.content, after.draft), '冲突后仍是未保存改动');

  // 409 分支只走 conflict outcome，不写 setContent/setDraft。
  const source = editor();
  const start = source.indexOf('error.status === 409');
  const end = source.indexOf('} else {', start);
  assert.ok(start > 0 && end > start, '409 分支还在');
  const branch = source.slice(start, end);
  assert.match(branch, /settle\(\{ ok: false, conflict: true \}\)/);
  assert.doesNotMatch(branch, /setContent|setDraft/);
  assert.match(branch, /t\('files\.saveConflict'\)/);
});

test('工作区 diff 走服务端；未保存改动不发任何请求', () => {
  const source = editor();

  // 工作区 diff：唯一的 fetchFileDiff 调用点在 openDiff 里。
  assert.equal((source.match(/fetchFileDiff\(/g) ?? []).length, 1, '只允许 openDiff 一个调用点');
  assert.match(
    source,
    /const openDiff = async \(\) => \{[\s\S]*?await fetchFileDiff\(transport, \{ root, session, path \}\)/,
  );
  assert.match(source, /void openDiff\(\)/);

  // 未保存改动：纯模块，没有 transport / fetch / await，也不碰 sessionPath。
  const lib = read('lib/editorDiff.ts');
  assert.doesNotMatch(lib, /transport|fetchFileDiff|sessionPath|request\(|await |fetch\(/);
  assert.match(
    source,
    /const unsaved = useMemo\(\s*\(\) => unsavedDiffEntry\(path, content, draft\)/,
  );
  assert.match(source, /onClick=\{\(\) => setShowUnsaved\(\(open\) => !open\)\}/);
});

test('改动过大时放弃逐行 diff，而不是卡死页面', () => {
  const line = (i) => `const value_${i} = compute(alpha, beta);`;
  const big = Array.from({ length: 40_000 }, (_, i) => line(i)).join('\n');
  const rewritten = Array.from(
    { length: 40_000 },
    (_, i) => `const other_${i} = compute(gamma, delta);`,
  ).join('\n');

  const started = Date.now();
  const entry = unsavedDiffEntry('src/huge.ts', big, rewritten);
  const elapsed = Date.now() - started;

  assert.ok(entry, '改了 4 万行仍然是「未保存改动」');
  assert.equal(entry.timedOut, true, '超时就明确标记，不假装算完');
  assert.equal(entry.badge, '', '算不出行数就不写徽标');
  assert.equal(entry.patch, '');
  assert.equal(entry.stat, null);
  assert.ok(elapsed < 3000, `放弃必须快（实际 ${elapsed}ms）`);

  // 文案 + 渲染分支：告知用户改用「工作区 diff」，而不是显示「没有改动」。
  assert.match(MESSAGES['file.unsavedTooLarge'].zh, /改动太大/);
  assert.match(MESSAGES['file.unsavedTooLarge'].en, /too large/i);
  assert.match(editor(), /unsaved\?\.timedOut/);
  assert.match(editor(), /\{unsaved\.badge && <span className="diff-badge">/);
});

test('超过 MAX_FILE_BYTES 的文件仍被拒绝加载（回归）', () => {
  // 常量在 connection.ts；它依赖 `@nini/sdk-ts` 的路径别名，node 里不能直接
  // import，所以从源码取这条边界，再用它跑一遍判断。
  const connection = read('lib/connection.ts');
  assert.match(connection, /export const MAX_FILE_BYTES = 2 \* 1024 \* 1024;/);

  assert.equal(fileTooLarge(MAX_FILE_BYTES, MAX_FILE_BYTES), false, '恰好等于上限仍可加载');
  assert.equal(fileTooLarge(MAX_FILE_BYTES + 1, MAX_FILE_BYTES), true);
  assert.equal(fileTooLarge(0, MAX_FILE_BYTES), false);

  // 组件在 setContent 之前就抛 413，不会渲染半个文件。
  const source = editor();
  assert.match(source, /if \(fileTooLarge\(bytes, MAX_FILE_BYTES\)\) \{/);
  assert.match(source, /new NiniApiError\(\s*413,\s*'file_too_large'/);
});
