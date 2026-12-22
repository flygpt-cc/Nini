#!/usr/bin/env node
/**
 * T1367 — committed diff side-by-side rows: `src/lib/diffSplit.ts` regression.
 *
 *   node apps/web/scripts/diff-split.test.mjs
 *
 * 用户要求：「提交详情采用左右两两对比」。后端仍返回 unified diff，前端用
 * `splitDiff` 拆成左右两列。这个测试钉住：
 *
 *   1. 空输入返回空数组（且不产生空行）；
 *   2. 文件元信息与 hunk 头是整行跨两列（不带左右单元格）；
 *   3. hunk 头解析并推进旧/新行号，上下文左右同内容、各带对应行号；
 *   4. 等量删除 + 新增按索引左右配对；不等量时多出的一侧是 empty 占位；
 *   5. 连续变更块顺序正确（context / hunk / meta 会截断块）；
 *   6. 多 hunk、多文件时行号按 hunk 头重置；
 *   7. CRLF / 单独 CR 归一化；`\ No newline` 安全处理；
 *   8. 畸形 hunk 头 / 畸形行不抛异常；
 *   9. 真实 diff 样例的完整行模型。
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { splitDiff } = await import(
  pathToFileURL(path.join(here, '..', 'src', 'lib', 'diffSplit.ts')).href
);

const sides = (row) => ({
  left: { kind: row.left.kind, line: row.left.line, text: row.left.text },
  right: { kind: row.right.kind, line: row.right.line, text: row.right.text },
});

/* ------------------------------------------------------------------ tests */

test('空输入返回空数组', () => {
  assert.deepEqual(splitDiff(''), []);
});

test('文件元信息与 hunk 头整行跨两列', () => {
  const rows = splitDiff(
    [
      'diff --git a/src/x.ts b/src/x.ts',
      'index 1111111..2222222 100644',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      '@@ -1,1 +1,1 @@',
    ].join('\n'),
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['meta', 'meta', 'meta', 'meta', 'hunk'],
  );
  for (const row of rows) {
    assert.equal('left' in row, false, 'meta/hunk rows have no per-side cells');
    assert.equal('right' in row, false);
  }
  assert.equal(rows[0].text, 'diff --git a/src/x.ts b/src/x.ts');
  assert.equal(rows[4].text, '@@ -1,1 +1,1 @@');
});

test('上下文行左右同一内容，行号按 hunk 起点推进', () => {
  const rows = splitDiff(
    ['@@ -10,3 +10,4 @@', ' const a = 1;', ' const b = 2;'].join('\n'),
  );
  assert.equal(rows.length, 3);
  assert.equal(rows[0].kind, 'hunk');
  assert.deepEqual(sides(rows[1]), {
    left: { kind: 'context', line: 10, text: 'const a = 1;' },
    right: { kind: 'context', line: 10, text: 'const a = 1;' },
  });
  assert.deepEqual(sides(rows[2]), {
    left: { kind: 'context', line: 11, text: 'const b = 2;' },
    right: { kind: 'context', line: 11, text: 'const b = 2;' },
  });
});

test('等量删除 + 新增按索引左右配对', () => {
  const rows = splitDiff(
    ['@@ -5,3 +5,3 @@', ' keep', '-old one', '-old two', '+new one', '+new two', ' tail'].join(
      '\n',
    ),
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['hunk', 'change', 'change', 'change', 'change'],
  );
  assert.deepEqual(sides(rows[1]), {
    left: { kind: 'context', line: 5, text: 'keep' },
    right: { kind: 'context', line: 5, text: 'keep' },
  });
  assert.deepEqual(sides(rows[2]), {
    left: { kind: 'del', line: 6, text: 'old one' },
    right: { kind: 'add', line: 6, text: 'new one' },
  });
  assert.deepEqual(sides(rows[3]), {
    left: { kind: 'del', line: 7, text: 'old two' },
    right: { kind: 'add', line: 7, text: 'new two' },
  });
  // tail context after 2 old + 2 new lines: old 5+3=8, new 5+3=8
  assert.deepEqual(sides(rows[4]), {
    left: { kind: 'context', line: 8, text: 'tail' },
    right: { kind: 'context', line: 8, text: 'tail' },
  });
});

test('不等量：多出的删除行右侧留空，多出的新增行左侧留空', () => {
  const delRows = splitDiff(
    ['@@ -1,2 +1,1 @@', '-a', '-b', '+A'].join('\n'),
  );
  assert.equal(delRows.length, 3);
  assert.deepEqual(sides(delRows[1]), {
    left: { kind: 'del', line: 1, text: 'a' },
    right: { kind: 'add', line: 1, text: 'A' },
  });
  assert.deepEqual(sides(delRows[2]), {
    left: { kind: 'del', line: 2, text: 'b' },
    right: { kind: 'empty', line: null, text: '' },
  });

  const addRows = splitDiff(
    ['@@ -1,1 +1,3 @@', '-a', '+A', '+B', '+C'].join('\n'),
  );
  assert.equal(addRows.length, 4);
  assert.deepEqual(sides(addRows[1]), {
    left: { kind: 'del', line: 1, text: 'a' },
    right: { kind: 'add', line: 1, text: 'A' },
  });
  assert.deepEqual(sides(addRows[2]), {
    left: { kind: 'empty', line: null, text: '' },
    right: { kind: 'add', line: 2, text: 'B' },
  });
  assert.deepEqual(sides(addRows[3]), {
    left: { kind: 'empty', line: null, text: '' },
    right: { kind: 'add', line: 3, text: 'C' },
  });
});

test('连续变更块顺序正确：context 截断前一个块，新块重新配对', () => {
  const rows = splitDiff(
    [
      '@@ -1,5 +1,5 @@',
      '-a1',
      '-a2',
      '+A1',
      ' ctx',
      '-b1',
      '+B1',
      '+B2',
      ' end',
    ].join('\n'),
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['hunk', 'change', 'change', 'change', 'change', 'change', 'change'],
  );
  const pairs = rows.slice(1).map((row) => [row.left.kind, row.left.text, row.right.kind, row.right.text]);
  assert.deepEqual(pairs, [
    ['del', 'a1', 'add', 'A1'],
    ['del', 'a2', 'empty', ''],
    ['context', 'ctx', 'context', 'ctx'],
    ['del', 'b1', 'add', 'B1'],
    ['empty', '', 'add', 'B2'],
    ['context', 'end', 'context', 'end'],
  ]);
  // line numbers: old 1,2 consumed by a1,a2; ctx old 3 / new 2 (A1 = new 1)
  assert.equal(rows[3].left.line, 3);
  assert.equal(rows[3].right.line, 2);
  assert.equal(rows[4].left.line, 4);
  assert.equal(rows[4].right.line, 3);
  assert.equal(rows[6].left.line, 5);
  assert.equal(rows[6].right.line, 5);
});

test('多 hunk 与多文件：行号按新的 hunk 头重置', () => {
  const rows = splitDiff(
    [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,1 +1,2 @@',
      ' one',
      '+two',
      '@@ -10,2 +11,2 @@',
      '-ten',
      '+TEN',
      ' eleven',
      'diff --git a/b.txt b/b.txt',
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -20,1 +20,1 @@',
      '-old',
      '+new',
    ].join('\n'),
  );

  const hunkIndexes = rows
    .map((row, index) => (row.kind === 'hunk' ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(hunkIndexes.length, 3);

  // second hunk: -10 +11 → del old 10, add new 11, context 11/12
  const second = rows[hunkIndexes[1] + 1];
  assert.deepEqual(sides(second), {
    left: { kind: 'del', line: 10, text: 'ten' },
    right: { kind: 'add', line: 11, text: 'TEN' },
  });
  const secondCtx = rows[hunkIndexes[1] + 2];
  assert.deepEqual(sides(secondCtx), {
    left: { kind: 'context', line: 11, text: 'eleven' },
    right: { kind: 'context', line: 12, text: 'eleven' },
  });

  // third hunk (new file): reset to 20/20 instead of continuing
  const third = rows[hunkIndexes[2] + 1];
  assert.deepEqual(sides(third), {
    left: { kind: 'del', line: 20, text: 'old' },
    right: { kind: 'add', line: 20, text: 'new' },
  });
});

test('CRLF 与单独 CR 归一化，不残留 \\r', () => {
  const lf = ['@@ -1,2 +1,2 @@', ' keep', '-a', '+b'].join('\n');
  for (const variant of [lf.replace(/\n/g, '\r\n'), lf.replace(/\n/g, '\r')]) {
    const rows = splitDiff(variant);
    const plain = splitDiff(lf);
    assert.deepEqual(rows, plain);
    for (const row of rows) {
      const text = row.kind === 'change' ? `${row.left.text}${row.right.text}` : row.text;
      assert.equal(text.includes('\r'), false, `残留 \\r: ${JSON.stringify(text)}`);
    }
  }
});

test('\\ No newline at end of file 安全处理（meta 行，不参与配对、不推进行号）', () => {
  const rows = splitDiff(
    [
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '\\ No newline at end of file',
    ].join('\n'),
  );
  assert.equal(rows.length, 6);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['hunk', 'change', 'change', 'meta', 'change', 'meta'],
  );
  assert.equal(rows[3].text, '\\ No newline at end of file');
  assert.equal(rows[5].text, '\\ No newline at end of file');
  // `-old` and `+new` are separated by a meta row → flushed as separate blocks
  // (each pairs with an empty side, not with each other).
  assert.deepEqual(sides(rows[1]), {
    left: { kind: 'context', line: 1, text: 'keep' },
    right: { kind: 'context', line: 1, text: 'keep' },
  });
  assert.deepEqual(sides(rows[2]), {
    left: { kind: 'del', line: 2, text: 'old' },
    right: { kind: 'empty', line: null, text: '' },
  });
  assert.deepEqual(sides(rows[4]), {
    left: { kind: 'empty', line: null, text: '' },
    right: { kind: 'add', line: 2, text: 'new' },
  });
});

test('畸形 hunk 头与畸形行不抛异常', () => {
  for (const bad of [
    '@@',
    '@@ garbage @@',
    '@@ -x +y @@',
    '@@ -1 +1',
    '',
    '\n',
    'not a diff at all\nrandom + line\n-stuff',
  ]) {
    assert.doesNotThrow(() => splitDiff(bad));
  }
  const rows = splitDiff(['@@ garbage @@', '+still added'].join('\n'));
  assert.equal(rows[0].kind, 'hunk');
  assert.equal(rows[1].kind, 'change');
  assert.equal(rows[1].right.kind, 'add');
  assert.equal(rows[1].right.text, 'still added');
});

test('真实 diff 样例的完整行模型', () => {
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
  ].join('\n');
  const rows = splitDiff(diff);
  assert.equal(rows.length, 9);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ['meta', 'meta', 'meta', 'meta', 'hunk', 'change', 'change', 'change', 'change'],
  );
  assert.deepEqual(sides(rows[5]), {
    left: { kind: 'context', line: 1, text: 'const a = 1;' },
    right: { kind: 'context', line: 1, text: 'const a = 1;' },
  });
  assert.deepEqual(sides(rows[6]), {
    left: { kind: 'del', line: 2, text: 'const b = 2;' },
    right: { kind: 'add', line: 2, text: 'const b = 3;' },
  });
  assert.deepEqual(sides(rows[7]), {
    left: { kind: 'empty', line: null, text: '' },
    right: { kind: 'add', line: 3, text: 'const c = 4;' },
  });
  assert.deepEqual(sides(rows[8]), {
    left: { kind: 'context', line: 3, text: 'const d = 5;' },
    right: { kind: 'context', line: 4, text: 'const d = 5;' },
  });
});
