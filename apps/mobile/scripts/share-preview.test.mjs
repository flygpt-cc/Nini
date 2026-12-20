#!/usr/bin/env node
/**
 * 分享预览 — the mobile 「分享预览」 page's pure half + RN wiring.
 *
 *   node apps/mobile/scripts/share-preview.test.mjs
 *
 * 用户口径：分享链接后，手机不该只弹一个只有 URL 的 Alert，而要打开一页预览
 * —— 接收者会看到什么，右上角一个「分享」按钮调系统分享面板（微信 / 复制 /
 * AirDrop）。纯函数放在 `src/share/preview.ts`（不依赖 React Native，node 可
 * 直接编译运行），这里钉住：
 *
 *   1. 正文重建与守护进程同规则：只有 `text` 段、无分隔符拼接、按 UTF-8 字节
 *      裁到 512 KiB（与 `share_api.SHARE_MAX_TEXT_BYTES` 一致），不切半个码点，
 *      裁了要报 `truncated`；
 *   2. 标题：守护进程给的 `title` 优先，缺省回落调用方标签；角色大写；时间戳
 *      缺失不崩；
 *   3. 系统分享面板只拿裸 URL（微信按页面自己的 Open Graph 重建卡片）；
 *   4. 接线：`share` 是对话栈的详情页（`backKind('share') === 'backTo'`，无
 *      chrome），`App.tsx` 换页并把 `onOpenShare` 交给 `ChatScreen`，预览页有
 *      右上角分享 / 底部复制 / 撤销三个入口，且 ≥44pt。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-share-preview-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// `share/preview.ts` imports only types from `./link` (whose only runtime import
// is the pure `../i18n`), so both compile and run in node like share-link.test.mjs.
execFileSync(
  tscBin,
  [
    path.join(srcDir, 'share', 'preview.ts'),
    path.join(srcDir, 'share', 'link.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
  ],
  { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] },
);

const {
  SHARE_PREVIEW_MAX_BYTES,
  sharePayload,
  sharePreviewBody,
  sharePreviewRole,
  sharePreviewTitle,
  utf8Bytes,
} = await import(pathToFileURL(path.join(outDir, 'share', 'preview.js')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const app = source('App.tsx');
const screen = source('src/screens/SharePreviewScreen.tsx');
const chat = source('src/screens/ChatScreen.tsx');
const pkg = JSON.parse(source('package.json'));

const link = {
  id: 'AbCdEfGhIjKlMnOpQrStUv',
  url: 'https://nini.flygpt.cc/s/AbCdEfGhIjKlMnOpQrStUv',
  kind: 'message',
  title: '这条消息的标题',
  expiresAt: null,
};

/* ------------------------------------------------------ 1. byte budget */

test('SHARE_PREVIEW_MAX_BYTES mirrors the daemon SHARE_MAX_TEXT_BYTES (512 KiB)', () => {
  assert.equal(SHARE_PREVIEW_MAX_BYTES, 512 * 1024);
  const daemon = readFileSync(
    path.join(repoRoot, 'apps/nini-service/nini_service/share_api.py'),
    'utf8',
  );
  assert.match(daemon, /SHARE_MAX_TEXT_BYTES\s*=\s*512\s*\*\s*1024/);
});

test('utf8Bytes counts UTF-8 bytes per code point (no TextEncoder on Hermes)', () => {
  assert.equal(utf8Bytes(''), 0);
  assert.equal(utf8Bytes('abc'), 3);
  assert.equal(utf8Bytes('é'), 2);
  assert.equal(utf8Bytes('中'), 3);
  assert.equal(utf8Bytes('😀'), 4);
  assert.equal(utf8Bytes('a中😀'), 8);
});

/* --------------------------------------------------- 2. preview body */

test('sharePreviewBody joins text parts with no separator and drops other parts', () => {
  const body = sharePreviewBody({
    role: 'assistant',
    parts: [
      { type: 'reasoning', text: 'thinking…' },
      { type: 'text', text: '第一段。' },
      { type: 'tool', text: '{"cmd":"ls"}' },
      { type: 'text', text: '第二段。' },
      { type: 'file', text: 'file.txt' },
    ],
  });
  assert.deepEqual(body, { text: '第一段。第二段。', truncated: false });
});

test('sharePreviewBody tolerates missing / malformed messages', () => {
  assert.deepEqual(sharePreviewBody(null), { text: '', truncated: false });
  assert.deepEqual(sharePreviewBody(undefined), { text: '', truncated: false });
  assert.deepEqual(sharePreviewBody({}), { text: '', truncated: false });
  assert.deepEqual(sharePreviewBody({ parts: null }), { text: '', truncated: false });
  assert.deepEqual(sharePreviewBody({ parts: [{ type: 'text', text: 42 }] }), {
    text: '',
    truncated: false,
  });
  assert.deepEqual(sharePreviewBody({ parts: [null, { type: 'text', text: 'ok' }] }), {
    text: 'ok',
    truncated: false,
  });
});

test('sharePreviewBody clips at the UTF-8 budget without splitting a code point', () => {
  // '中' is 3 bytes: 2 fit in 7 bytes, the third does not.
  const clipped = sharePreviewBody({ parts: [{ type: 'text', text: '中中中' }] }, 7);
  assert.deepEqual(clipped, { text: '中中', truncated: true });

  // Exact fit is not truncation.
  assert.deepEqual(sharePreviewBody({ parts: [{ type: 'text', text: '中中' }] }, 6), {
    text: '中中',
    truncated: false,
  });

  // 4-byte emoji: 'a' (1) + '😀' (4) = 5 fits in 5; 4 clips before the emoji.
  assert.deepEqual(sharePreviewBody({ parts: [{ type: 'text', text: 'a😀b' }] }, 5), {
    text: 'a😀',
    truncated: true,
  });
  assert.deepEqual(sharePreviewBody({ parts: [{ type: 'text', text: 'a😀' }] }, 4), {
    text: 'a',
    truncated: true,
  });

  // Zero / negative budget behaves like an empty page, not an infinite loop.
  assert.deepEqual(sharePreviewBody({ parts: [{ type: 'text', text: 'x' }] }, 0), {
    text: '',
    truncated: true,
  });
  assert.deepEqual(sharePreviewBody({ parts: [{ type: 'text', text: 'x' }] }, -1), {
    text: '',
    truncated: true,
  });
});

test('sharePreviewBody matches the daemon for the full 512 KiB budget', () => {
  const big = 'a'.repeat(SHARE_PREVIEW_MAX_BYTES + 1);
  const body = sharePreviewBody({ parts: [{ type: 'text', text: big }] });
  assert.equal(body.text.length, SHARE_PREVIEW_MAX_BYTES);
  assert.equal(body.truncated, true);

  const exact = sharePreviewBody({
    parts: [{ type: 'text', text: 'a'.repeat(SHARE_PREVIEW_MAX_BYTES) }],
  });
  assert.equal(exact.text.length, SHARE_PREVIEW_MAX_BYTES);
  assert.equal(exact.truncated, false);
});

/* ------------------------------------------------ 3. role / title / payload */

test('sharePreviewRole upper-cases the role and degrades to empty', () => {
  assert.equal(sharePreviewRole({ role: 'user' }), 'USER');
  assert.equal(sharePreviewRole({ role: ' assistant ' }), 'ASSISTANT');
  assert.equal(sharePreviewRole({}), '');
  assert.equal(sharePreviewRole(null), '');
  assert.equal(sharePreviewRole({ role: 42 }), '');
});

test('sharePreviewTitle prefers the daemon title, falls back to the caller label', () => {
  assert.equal(sharePreviewTitle(link, '分享链接'), '这条消息的标题');
  assert.equal(sharePreviewTitle({ ...link, title: '  ' }, ' 分享链接 '), '分享链接');
  assert.equal(sharePreviewTitle({ ...link, title: '' }, ''), '');
  assert.equal(sharePreviewTitle(null, '兜底'), '兜底');
});

test('sharePayload hands the system share sheet the bare URL (WeChat builds the card)', () => {
  assert.deepEqual(sharePayload(link, '分享链接'), {
    title: '这条消息的标题',
    message: link.url,
  });
  assert.deepEqual(sharePayload({ ...link, title: '' }, '分享链接'), {
    title: '分享链接',
    message: link.url,
  });
});

/* --------------------------------------------------------- 4. wiring */

test('share is a detail page of the chat stack: backTo + no chrome', () => {
  const layout = source('src/layout/bottom-tabs.ts');
  assert.match(layout, /\|\s*'share'/, 'ScreenName 必须含 share');
  const detailBack = source('src/layout/detail-back.ts');
  assert.match(detailBack, /share: 'backTo'/);
  // The preview replaces the chat screen in the same stack, so the chrome is
  // hidden like files / media / terminal (checked behaviourally by nav-chrome).
  assert.match(
    app,
    /<SharePreviewScreen[\s\S]{0,200}?onBack=\{\(\) => setScreen\(screen\.backTo\)\}/,
  );
});

test('App.tsx swaps to the preview after POST /api/share and goes back to the chat', () => {
  assert.match(app, /import \{ SharePreviewScreen \} from '\.\/src\/screens\/SharePreviewScreen';/);
  assert.match(
    app,
    /share: \{ backTo: ScreenBack; link: ShareLink; messageId: string; sessionId: string \};/,
  );
  // The shell's single open handler builds the screen with its real back target.
  assert.match(app, /const openShare = useCallback\(\(link: ShareLink, messageId: string\) => \{/);
  assert.match(app, /name: 'share',\s*backTo: \{\s*name: 'chat',\s*sessionId: current\.sessionId/);
  assert.match(app, /onOpenShare=\{openShare\}/);
  // ChatScreen no longer stops at the Alert; it calls the shell's handler.
  assert.match(chat, /onOpenShare\?\(link: ShareLink, messageId: string\): void;/);
  assert.match(chat, /onOpenShare\?\.\(link, message\.id\)/);
});

test('SharePreviewScreen: top-right 分享, bottom copy / revoke, ≥44pt targets', () => {
  // Top-right system share sheet + back button + bottom actions.
  assert.match(screen, /testID="share-preview-send"/);
  assert.match(screen, /testID="share-preview-back"/);
  assert.match(screen, /testID="share-preview-copy"/);
  assert.match(screen, /testID="share-preview-revoke"/);
  assert.match(screen, /Share\.share\(sharePayload\(link, t\('mobile\.share\.title'\)\)\)/);
  // The preview reuses the daemon's rules and the message from the store.
  assert.match(screen, /sharePreviewBody\(message\)/);
  assert.match(screen, /sharePreviewTitle\(link, t\('mobile\.share\.title'\)\)/);
  assert.match(screen, /const TOUCH_TARGET = 44;/);
  // A missing row still shows the link instead of an empty page.
  assert.match(screen, /mobile\.share\.previewUnavailable/);
  assert.match(screen, /mobile\.share\.previewTruncated/);
  assert.ok(
    (pkg.scripts?.test ?? '').includes('node scripts/share-preview.test.mjs'),
    'apps/mobile/package.json test script must wire the new test file',
  );
});
