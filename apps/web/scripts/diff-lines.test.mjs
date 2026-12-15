#!/usr/bin/env node
/**
 * Diff 行级分类 —— 唯一分类源 `src/lib/diffLines.ts` 的回归测试。
 *
 *   node apps/web/scripts/diff-lines.test.mjs
 *
 * 用户缺陷（2026-12-10）：「diff 要按行着色，用常规 git 对比配色」。
 * 修这个缺陷的前提是先把「一行属于哪一类」判对：
 *
 *   1. `--- a/x` / `+++ b/x` 是 file header，**不能**当成删除/新增行
 *      （旧实现 `startsWith('+')` 的全部错误就来自这里）；
 *   2. `@@ … @@` 是 hunk 头；
 *   3. `+` / `-` / ` ` 前缀分别是 add / del / context；
 *   4. `\ No newline at end of file` 是 meta；
 *   5. `diff --git` / `index` 等文件级元信息是 meta；
 *   6. CRLF 不把 `\r` 带进分类结果；
 *   7. 行尾空行不被丢掉（行数与原文对得上）；
 *   8. 空字符串不产生「一个空行」；
 *   9. 真实 diff 的逐行 kind 序列完全匹配；
 *  10. `++++ x`（正文以 `++ ` 开头的新增行）仍然是 add —— 这是 `+++ ` 判
 *      meta 这个规则唯一会误伤的边界，必须写清楚理由。
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { classifyDiff, classifyLine } = await import(
  pathToFileURL(path.join(here, '..', 'src', 'lib', 'diffLines.ts')).href
);

const kinds = (text) => classifyDiff(text).map((line) => line.kind);

/* ------------------------------------------------------------------ tests */

test('回归：--- / +++ 是 file header（meta），不是 del / add', () => {
  assert.deepEqual(kinds('--- a/x\n+++ b/x'), ['meta', 'meta']);
  // 旧实现（startsWith('+') / startsWith('-')）在这里会给出 ['del', 'add']。
  assert.equal(classifyLine('--- a/x'), 'meta');
  assert.equal(classifyLine('+++ b/x'), 'meta');
});

test('@@ hunk 头是 hunk', () => {
  assert.deepEqual(kinds('@@ -1,3 +1,4 @@'), ['hunk']);
  assert.equal(classifyLine('@@ -1 +1 @@ fn main()'), 'hunk');
});

test('+ / - / 空格 前缀分别是 add / del / context', () => {
  assert.deepEqual(kinds('+new\n-old\n context'), ['add', 'del', 'context']);
  // 首字符是第二重线索，不能被吃掉
  assert.deepEqual(
    classifyDiff('+new\n-old').map((line) => line.text),
    ['+new', '-old'],
  );
});

test('\\ No newline at end of file 是 meta', () => {
  assert.deepEqual(kinds('\\ No newline at end of file'), ['meta']);
});

test('文件级元信息都是 meta', () => {
  const meta = [
    'diff --git a/x b/x',
    'index 1111111..2222222 100644',
    'old mode 100644',
    'new mode 100755',
    'deleted file mode 100644',
    'new file mode 100644',
    'similarity index 96%',
    'rename from src/a.ts',
    'rename to src/b.ts',
    'Binary files a/x.png and b/x.png differ',
  ];
  assert.deepEqual(
    kinds(meta.join('\n')),
    meta.map(() => 'meta'),
  );
});

test('CRLF：不残留 \\r，分类与 LF 完全一致', () => {
  const lf = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.deepEqual(kinds(crlf), kinds(lf));
  for (const line of classifyDiff(crlf)) {
    assert.equal(line.text.includes('\r'), false, `残留 \\r: ${JSON.stringify(line.text)}`);
  }
  assert.equal(classifyDiff(crlf)[0].text, 'diff --git a/x b/x');
});

test('行尾空行不被丢弃：a\\n\\n 是 3 行，最后一行是空 context', () => {
  const lines = classifyDiff('a\n\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.at(-1), { kind: 'context', text: '' });
});

test('空字符串不产生空行', () => {
  assert.deepEqual(classifyDiff(''), []);
});

test('真实 diff：逐行 kind 序列完全匹配', () => {
  const diff = [
    'diff --git a/src/x.ts b/src/x.ts',
    'index 1111111..2222222 100644',
    '--- a/src/x.ts',
    '+++ b/src/x.ts',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' const d = 5;',
    '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual(kinds(diff), [
    'meta',
    'meta',
    'meta',
    'meta',
    'hunk',
    'context',
    'del',
    'add',
    'add',
    'context',
    'meta',
  ]);
});

test('边界：正文以 `++ ` 开头的新增行（渲染成 `++++ x`）仍是 add', () => {
  // unified diff 的行 = 单字符前缀 + 正文。正文是 "++ x" 时整行是 "+" + "++ x"
  // = "++++ x"，它**不**以 "+++ " 开头（第 4 个字符是 '+'，不是空格），所以
  // 不会被 file header 规则吃掉。只有 "+++ x" 这种「+ 后跟正好两个 + 再跟空格」
  // 才是 header。
  assert.equal(classifyLine('++++ x'), 'add');
  assert.equal(classifyLine('+++ x'), 'meta');
  // 对称边界：正文以 `--- y` 开头的删除行渲染成 `---- y`，仍是 del。
  assert.deepEqual(kinds('++++ x\n---- y'), ['add', 'del']);
});
