/**
 * T884 — 把 T820 的「内容优先」判据导出成函数，客户端不再各写一份。
 *
 * `chapterHasContent` 是判据本身（正文 trim 后非空）；`chapterIsWritten` 是它
 * 面向客户端的形态：正文可以给文本（详情页读到的正文），也可以给 `files/tree`
 * 的字节数（一次列目录覆盖全部章节），读不到时退回 `status`。
 *
 * 这里锁的是三件事：
 *
 *   1. 只有空白字符的正文不算写到（与产线 `settleFromContent` 同一条）；
 *   2. `failed` + 有正文 = 写完了 —— 再写一遍就是让用户为同一章付第二次钱；
 *   3. `failed` + 空文件 / 0 字节 = 没写完，**仍然**要重试（内容优先不能变成
 *      「永不重试」）。
 */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';

installWatchdog();

const outDir = buildPackage();
const creative = await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const { chapterHasContent, chapterIsWritten } = creative;

test('only non-whitespace text counts as content', () => {
  assert.equal(chapterHasContent('第五章\n\n雨停了。'), true);
  assert.equal(
    chapterHasContent('  \n\t '),
    false,
    'whitespace is an empty chapter, not a written one',
  );
  assert.equal(chapterHasContent(''), false, 'an empty file is not content');
  assert.equal(chapterHasContent(null), false, 'unreadable is not content');
  assert.equal(chapterHasContent(undefined), false, 'absent is not content');
});

test('content outranks status: failed with text is written', () => {
  assert.equal(chapterIsWritten({ status: 'failed' }, '雨停了。'), true);
  assert.equal(chapterIsWritten({ status: 'writing' }, '雨停了。'), true);
  // 字节数形态（files/tree）：有字节就是有正文。
  assert.equal(chapterIsWritten({ status: 'failed' }, 340), true);
});

test('a known empty file is not written, whatever status says', () => {
  assert.equal(chapterIsWritten({ status: 'failed' }, ''), false);
  assert.equal(chapterIsWritten({ status: 'writing' }, '  \n'), false);
  assert.equal(
    chapterIsWritten({ status: 'done' }, 0),
    false,
    'done next to a 0-byte file is retried',
  );
});

test('unknown content falls back to status, so a finished work never restarts at chapter 1', () => {
  assert.equal(chapterIsWritten({ status: 'done' }, null), true);
  assert.equal(chapterIsWritten({ status: 'done' }, undefined), true);
  assert.equal(
    chapterIsWritten({ status: 'failed' }, null),
    false,
    'unknown + failed is still retried',
  );
  assert.equal(chapterIsWritten({ status: 'planned' }, null), false);
  assert.equal(
    chapterIsWritten({ status: 'failed' }, Number.NaN),
    false,
    'a broken size is not content',
  );
});


/* ── T882 — 半截文件（缺完成标记）不是完成 ─────────────────────────────── */

test('a truncated chapter (no end marker) is partial, not complete', () => {
  const full = '# 第 1 章\n\n正文写到一半……\n\n<!-- nini:chapter:end -->\n';
  const half = '# 第 1 章\n\n正文写到一半';
  assert.equal(typeof creative.chapterContentState, 'function');
  assert.equal(
    creative.chapterContentState(full, { requireMarker: true }),
    'complete',
    'text ending in the end marker is complete',
  );
  assert.equal(
    creative.chapterContentState(half, { requireMarker: true }),
    'partial',
    'a non-empty file without the end marker is a half-written chapter',
  );
  assert.equal(creative.chapterContentState('  \n', { requireMarker: true }), 'empty');
  assert.equal(
    creative.chapterContentState(half, { requireMarker: false }),
    'complete',
    'legacy works (before the marker) stay content-only',
  );
  assert.equal(creative.CHAPTER_END_MARKER.trim().startsWith('<!--'), true);
});
