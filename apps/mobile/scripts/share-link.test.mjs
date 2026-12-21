#!/usr/bin/env node
/**
 * Message share links (T1337) — the mobile app's pure half + RN wiring.
 *
 *   node apps/mobile/scripts/share-link.test.mjs
 *
 * 用户需求：「支持内容分享，通过分享链接所有人可阅读」。手机端与 Web 共用同一套
 * 后端契约（`POST /api/share` / `DELETE /api/share/{id}`），纯函数放在
 * `src/share/link.ts`（不依赖 React Native，node 可直接编译运行），这里钉住：
 *
 *   1. 请求构造：`POST /api/share { session_id, message_id }` 与无 body 的 DELETE；
 *   2. 200 解析：`{ id, url, kind, title, expires_at }`，可选字段缺失降级，缺 id/url
 *      或非 http(s) url 拒收；
 *   3. 错误文案：`share_not_configured`（未配置 TOS）、`share_upload_failed`、
 *      session/message 不存在、401/404/502/503 与通用 message，中英文齐全；
 *   4. 接线：`MessageBubble` 在 copy 同区提供 `message-share-${id}` 按钮（≥44pt 触控
 *      目标、请求中禁用、不影响既有 copy / favorite），`ChatScreen` 通过
 *      `api.transport.request` 调接口，Alert 里「复制链接 / 撤销分享 / 关闭」三项可达，
 *      复制复用 clipboard helper，撤销发 DELETE 并给结果。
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-share-link-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// `share/link.ts` imports only `../i18n` (no React Native), so both compile and
// run in node exactly like `copy.test.mjs` does.
execFileSync(
  tscBin,
  [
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
    '--skipLibCheck',
  ],
  { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] },
);

const { parseShareLink, shareCreateRequest, shareErrorMessage, shareRevokeRequest } = await import(
  pathToFileURL(path.join(outDir, 'share', 'link.js')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/* ------------------------------------------------------- 1. request shape */

test('shareCreateRequest posts session_id + message_id to /api/share', () => {
  const request = shareCreateRequest('ses_abc123', 'msg_456');
  assert.deepEqual(request, {
    method: 'POST',
    path: '/api/share',
    body: { session_id: 'ses_abc123', message_id: 'msg_456' },
  });
  assert.deepEqual(Object.keys(request.body).sort(), ['message_id', 'session_id']);
});

test('shareRevokeRequest deletes /api/share/{id} without a body', () => {
  const request = shareRevokeRequest('AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(request.method, 'DELETE');
  assert.equal(request.path, '/api/share/AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(request.body, undefined, 'DELETE carries no body');
  assert.equal(shareRevokeRequest('a/b c').path, '/api/share/a%2Fb%20c');
});

/* --------------------------------------------------------- 2. 200 envelope */

test('parseShareLink reads the 200 envelope and degrades missing optionals', () => {
  const link = parseShareLink({
    id: 'AbCdEfGhIjKlMnOpQrStUv',
    url: 'https://nini.flygpt.cc/s/AbCdEfGhIjKlMnOpQrStUv',
    kind: 'message',
    title: '第一条消息',
    expires_at: null,
  });
  assert.deepEqual(link, {
    id: 'AbCdEfGhIjKlMnOpQrStUv',
    url: 'https://nini.flygpt.cc/s/AbCdEfGhIjKlMnOpQrStUv',
    kind: 'message',
    title: '第一条消息',
    expiresAt: null,
  });

  const bare = parseShareLink({ id: 'x', url: 'https://nini.flygpt.cc/s/x' });
  assert.deepEqual(bare, {
    id: 'x',
    url: 'https://nini.flygpt.cc/s/x',
    kind: 'message',
    title: '',
    expiresAt: null,
  });

  const padded = parseShareLink({
    id: ' x ',
    url: ' https://nini.flygpt.cc/s/x ',
    kind: '   ',
    title: ' 分享标题 ',
    expires_at: '2027-01-01T00:00:00Z',
  });
  assert.equal(padded.id, 'x');
  assert.equal(padded.url, 'https://nini.flygpt.cc/s/x');
  assert.equal(padded.kind, 'message');
  assert.equal(padded.title, '分享标题');
  assert.equal(padded.expiresAt, '2027-01-01T00:00:00Z');

  const junk = parseShareLink({ id: 'x', url: 'https://nini.flygpt.cc/s/x', title: 42, kind: {} });
  assert.equal(junk.title, '');
  assert.equal(junk.kind, 'message');
});

test('parseShareLink rejects malformed payloads instead of showing junk', () => {
  assert.equal(parseShareLink(null), null);
  assert.equal(parseShareLink(undefined), null);
  assert.equal(parseShareLink('https://nini.flygpt.cc/s/x'), null);
  assert.equal(parseShareLink([]), null);
  assert.equal(parseShareLink({}), null);
  assert.equal(parseShareLink({ id: '', url: 'https://nini.flygpt.cc/s/x' }), null);
  assert.equal(parseShareLink({ id: 'x' }), null);
  assert.equal(parseShareLink({ id: 'x', url: '' }), null);
  assert.equal(parseShareLink({ id: 'x', url: 'not-a-url' }), null);
  assert.equal(parseShareLink({ id: 'x', url: 'javascript:alert(1)' }), null);
});

/* --------------------------------------------------------- 3. error copy */

test('shareErrorMessage maps daemon codes to readable Chinese copy', () => {
  setLang('zh');
  assert.match(shareErrorMessage({ code: 'share_not_configured', status: 503 }), /未配置 TOS/);
  assert.match(shareErrorMessage({ code: 'share_upload_failed', status: 502 }), /TOS/);
  assert.match(shareErrorMessage({ code: 'session_not_found', status: 404 }), /会话不存在/);
  assert.match(shareErrorMessage({ code: 'message_not_found', status: 404 }), /消息不存在/);
  assert.match(shareErrorMessage({ code: 'unauthorized', status: 401 }), /登录已失效/);

  assert.match(shareErrorMessage({ status: 503 }), /未配置 TOS/);
  assert.match(shareErrorMessage({ status: 502 }), /TOS/);
  assert.match(shareErrorMessage({ status: 401 }), /登录已失效/);
  assert.match(shareErrorMessage({ status: 404 }), /不可用|不支持/);

  assert.match(
    shareErrorMessage({ body: { code: 'share_not_configured', message: 'not configured' } }),
    /未配置 TOS/,
  );
  assert.match(shareErrorMessage(new Error('share_upload_failed: timeout')), /TOS/);
  assert.match(shareErrorMessage(new Error('socket closed')), /分享失败：socket closed/);
  assert.match(shareErrorMessage('boom'), /分享失败：boom/);
  assert.match(shareErrorMessage(null), /分享失败，请稍后重试/);
  assert.match(shareErrorMessage({}), /分享失败，请稍后重试/);
});

test('share labels and errors have English counterparts', () => {
  setLang('en');
  assert.equal(t('mobile.share.action'), 'Share link');
  assert.equal(t('mobile.share.copy'), 'Copy link');
  assert.equal(t('mobile.share.revoke'), 'Revoke share');
  assert.equal(t('mobile.share.revoked'), 'Share revoked');
  assert.match(shareErrorMessage({ code: 'share_not_configured' }), /not configured/i);
  assert.match(shareErrorMessage({ code: 'share_upload_failed' }), /TOS/);
  assert.equal(shareErrorMessage({}), t('mobile.share.error.failedGeneric'));

  setLang('zh');
  assert.equal(t('mobile.share.action'), '分享链接');
  assert.equal(t('mobile.share.copy'), '复制链接');
  assert.equal(t('mobile.share.revoke'), '撤销分享');
  assert.equal(t('mobile.share.revoked'), '已撤销分享');
  assert.equal(t('mobile.share.error.offline'), '还没有连上守护进程，无法分享');
});

/* ------------------------------------------------------------ 4. wiring */

const bubble = source('src/components/MessageBubble.tsx');
const chat = source('src/screens/ChatScreen.tsx');
const pkg = JSON.parse(source('package.json'));

test('MessageBubble renders a 44pt share entry beside copy, disabled while busy', () => {
  assert.match(bubble, /onShare\?\(\): void;/);
  assert.match(bubble, /shareBusy\?: boolean;/);
  assert.match(bubble, /testID=\{`message-share-\$\{message\.id\}`\}/);
  assert.match(bubble, /accessibilityLabel=\{t\('mobile\.share\.action'\)\}/);
  // Same meta row as copy, and copy is untouched.
  assert.match(bubble, /testID=\{`message-copy-\$\{message\.id\}`\}/);
  assert.ok(
    bubble.indexOf('message-share-') > bubble.indexOf('message-copy-'),
    'share sits in the same meta row, after copy',
  );
  // ≥44pt touch target.
  assert.match(bubble, /shareButton:\s*\{[\s\S]{0,120}?minWidth:\s*44[\s\S]{0,80}?minHeight:\s*44/);
  // Duplicate taps are refused while the create request is in flight.
  assert.match(bubble, /disabled=\{shareBusy === true\}/);
  assert.match(bubble, /accessibilityState=\{\{ disabled: shareBusy === true \}\}/);
  // The star / favorite entry is unchanged.
  assert.match(bubble, /testID=\{`message-favorite-\$\{message\.id\}`\}/);
});

test('ChatScreen POSTs the share and hands the link to the preview page', () => {
  assert.match(chat, /from '\.\.\/share\/link'/);
  assert.match(chat, /shareCreateRequest\(/);
  assert.match(chat, /parseShareLink\(/);
  assert.match(chat, /shareErrorMessage\(/);
  assert.match(
    chat,
    /api\.transport\.request<unknown>\(\s*request\.method,\s*request\.path,\s*request\.body/,
  );
  assert.doesNotMatch(chat, /\bfetch\(/);

  // 200 → the 分享预览 page (the Alert only carried the bare URL). The shell
  // swaps screens; the screen itself owns copy / revoke / system share sheet.
  assert.match(chat, /onOpenShare\?\.\(link, message\.id\)/);
  assert.match(chat, /onOpenShare\?\(link: ShareLink, messageId: string\): void;/);
  assert.doesNotMatch(
    chat,
    /Alert\.alert\(\s*t\('mobile\.share\.title'\),\s*link\.url,/,
    'the share flow no longer stops at a native Alert',
  );
  // Failures still stay visible in the composer notice + alert.
  assert.match(chat, /setComposerNotice\(text\)/);
  assert.match(chat, /Alert\.alert\(t\('mobile\.share\.failedTitle'\), text\)/);

  // One in-flight guard and per-row busy flag passed down to MessageBubble.
  assert.match(chat, /shareInFlight/);
  assert.match(chat, /shareBusy=\{shareBusyId === message\.id\}/);
  assert.match(chat, /onShare=\{readOnly \? undefined : \(\) => shareMessage\(message\)\}/);
  // The existing copy toast still owns its slot.
  assert.match(chat, /testID="copy-toast"/);
});

test('SharePreviewScreen owns copy / revoke / system share via the host transport', () => {
  const preview = source('src/screens/SharePreviewScreen.tsx');
  assert.match(preview, /shareRevokeRequest\(/);
  assert.match(preview, /shareErrorMessage\(/);
  assert.match(
    preview,
    /api\.transport\.request<unknown>\(\s*request\.method,\s*request\.path,\s*request\.body/,
  );
  assert.doesNotMatch(preview, /\bfetch\(/);

  // Copy reuses the clipboard helper's toast path; revoke calls DELETE and
  // reports the outcome; the top-right button opens the system share sheet.
  assert.match(preview, /copyWithToast\(link\.url\)/);
  assert.match(preview, /t\('mobile\.share\.revoked'\)/);
  assert.match(preview, /t\('mobile\.share\.revokeFailedTitle'\)/);
  // The top-right button opens the system share sheet with the per-platform payload.
  assert.match(preview, /shareContentForPlatform\(/);
  assert.doesNotMatch(preview, /Share\.share\(sharePayload\(/);
  assert.match(preview, /testID="share-preview-send"/);
  assert.match(preview, /testID="share-preview-copy"/);
  assert.match(preview, /testID="share-preview-revoke"/);
});

test('read-only child transcripts do not get a share entry and the test is registered', () => {
  const modal = source('src/components/SubagentModal.tsx');
  assert.doesNotMatch(modal, /onShare=/);
  assert.ok(
    (pkg.scripts?.test ?? '').includes('node scripts/share-link.test.mjs'),
    'apps/mobile/package.json test script must wire the new test file',
  );
});
