#!/usr/bin/env node
/**
 * Message share links (T1337) — the web console's pure half + ChatView wiring.
 *
 *   node apps/web/scripts/share-link.test.mjs
 *
 * 用户需求：「支持内容分享，通过分享链接所有人可阅读」。Web 端只负责：
 *
 *   1. 请求构造 —— `POST /api/share { session_id, message_id }` 与
 *      `DELETE /api/share/{id}`（无 body），字段名与契约逐字一致；
 *   2. 响应解析 —— 200 的 `{ id, url, kind, title, expires_at }` 解析成 `ShareLink`，
 *      可选字段缺失时降级（`kind` 缺省 `message`、`title` 空串、`expiresAt` null），
 *      缺 `id` / `url` 或非 http(s) url 整条拒收（不渲染垃圾）；
 *   3. 错误文案 —— `share_not_configured`（未配置 TOS）、`share_upload_failed`、
 *      `session_not_found` / `message_not_found`、401/404/502/503 与通用 message
 *      都映射成可读中文（英文也有对应文案），不吞错；
 *   4. 接线 —— `ChatView` 走 `client.transport.request`（不直连 TOS / relay），
 *      在 copy 操作附近有 `msg-share` 按钮，成功后展示带
 *      `share-link-bar/url/copy/revoke/close` 的只读分享条，失败展示
 *      `share-link-error`，复制走 `lib/clipboard`，撤销走 DELETE。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');

const build = await compileForNode(
  [path.join(srcDir, 'lib/shareLink.ts'), path.join(srcDir, 'lib/i18n.ts')],
  'nini-web-share-link-',
);
const share = await build.load('lib/shareLink.js');
const i18n = await build.load('lib/i18n.js');
const {
  openSharePage,
  parseShareLink,
  shareCreateRequest,
  shareErrorMessage,
  shareFileRequest,
  shareRevokeRequest,
} = share;
const { setLang, t } = i18n;

test.after(() => build.cleanup());

/* ------------------------------------------------------- 1. request shape */

test('shareCreateRequest posts session_id + message_id to /api/share', () => {
  const request = shareCreateRequest('ses_abc123', 'msg_456');
  assert.deepEqual(request, {
    method: 'POST',
    path: '/api/share',
    body: { session_id: 'ses_abc123', message_id: 'msg_456' },
  });
  // The contract field names are snake_case; a camelCase slip would 422.
  assert.deepEqual(Object.keys(request.body).sort(), ['message_id', 'session_id']);
  assert.equal(typeof request.body.session_id, 'string');
  assert.equal(typeof request.body.message_id, 'string');
});

test('shareRevokeRequest deletes /api/share/{id} without a body', () => {
  const request = shareRevokeRequest('AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(request.method, 'DELETE');
  assert.equal(request.path, '/api/share/AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(request.body, undefined, 'DELETE carries no body');
  // Ids are path segments: encode them so a stray slash cannot change the route.
  assert.equal(shareRevokeRequest('a/b c').path, '/api/share/a%2Fb%20c');
});

/* --------------------------------------------------------- 2. 200 envelope */

test('parseShareLink reads the 200 envelope verbatim', () => {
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
});

test('parseShareLink degrades when optional fields are missing or blank', () => {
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
  assert.equal(padded.kind, 'message', 'blank kind falls back to message');
  assert.equal(padded.title, '分享标题');
  assert.equal(padded.expiresAt, '2027-01-01T00:00:00Z');

  // A non-string title / kind is junk, not a crash.
  const junk = parseShareLink({ id: 'x', url: 'https://nini.flygpt.cc/s/x', title: 42, kind: {} });
  assert.equal(junk.title, '');
  assert.equal(junk.kind, 'message');
});

test('parseShareLink rejects malformed payloads instead of rendering junk', () => {
  assert.equal(parseShareLink(null), null);
  assert.equal(parseShareLink(undefined), null);
  assert.equal(parseShareLink('https://nini.flygpt.cc/s/x'), null);
  assert.equal(parseShareLink([]), null);
  assert.equal(parseShareLink({}), null);
  assert.equal(parseShareLink({ id: '', url: 'https://nini.flygpt.cc/s/x' }), null);
  assert.equal(parseShareLink({ id: 'x' }), null, 'missing url');
  assert.equal(parseShareLink({ id: 'x', url: '' }), null);
  assert.equal(parseShareLink({ id: 'x', url: 'not-a-url' }), null);
  assert.equal(parseShareLink({ id: 'x', url: 'javascript:alert(1)' }), null);
});

/* -------------------------------------------------------- 3. error copy */

test('shareErrorMessage maps every daemon code to readable Chinese copy', () => {
  setLang('zh');
  assert.match(shareErrorMessage({ code: 'share_not_configured', status: 503 }), /未配置 TOS/);
  assert.match(shareErrorMessage({ code: 'share_upload_failed', status: 502 }), /TOS/);
  assert.match(shareErrorMessage({ code: 'session_not_found', status: 404 }), /会话不存在/);
  assert.match(shareErrorMessage({ code: 'message_not_found', status: 404 }), /消息不存在/);
  assert.match(shareErrorMessage({ code: 'unauthorized', status: 401 }), /登录已失效/);

  // Transports that drop `code` still leave a status to classify.
  assert.match(shareErrorMessage({ status: 503 }), /未配置 TOS/);
  assert.match(shareErrorMessage({ status: 502 }), /TOS/);
  assert.match(shareErrorMessage({ status: 401 }), /登录已失效/);
  assert.match(shareErrorMessage({ status: 404 }), /不可用|不支持/);

  // A JSON body nested on the error (relay shape) carries the same code.
  assert.match(
    shareErrorMessage({ body: { code: 'share_not_configured', message: 'not configured' } }),
    /未配置 TOS/,
  );
  // A plain error whose message embeds the code (plain-text transport body).
  assert.match(shareErrorMessage(new Error('share_upload_failed: timeout')), /TOS/);
  // Any other message is surfaced, never swallowed.
  assert.match(shareErrorMessage(new Error('socket closed')), /分享失败：socket closed/);
  assert.match(shareErrorMessage('boom'), /分享失败：boom/);
  // Nothing readable → a generic, still-visible sentence.
  assert.match(shareErrorMessage(null), /分享失败，请稍后重试/);
  assert.match(shareErrorMessage({}), /分享失败，请稍后重试/);
});

test('share labels and errors have English counterparts', () => {
  setLang('en');
  assert.equal(t('share.action'), 'Share link');
  assert.equal(t('share.copy'), 'Copy link');
  assert.equal(t('share.revoke'), 'Revoke share');
  assert.equal(t('share.copied'), 'Link copied');
  assert.equal(t('share.revoked'), 'Share revoked');
  assert.match(shareErrorMessage({ code: 'share_not_configured' }), /not configured/i);
  assert.match(shareErrorMessage({ code: 'share_upload_failed' }), /TOS/);
  assert.match(shareErrorMessage({ code: 'session_not_found' }), /conversation/i);
  assert.match(shareErrorMessage({ code: 'message_not_found' }), /message/i);
  assert.equal(shareErrorMessage({}), t('share.error.failedGeneric'));

  setLang('zh');
  assert.equal(t('share.action'), '分享链接');
  assert.equal(t('share.copy'), '复制链接');
  assert.equal(t('share.revoke'), '撤销分享');
  assert.equal(t('share.copied'), '已复制链接');
  assert.equal(t('share.revoked'), '已撤销分享');
  assert.equal(t('share.error.offline'), '还没有连上守护进程，无法分享');
  assert.match(t('share.openBlocked'), /拦截/);
});

/* -------------------------------------- 3b. opening the public page */

const PUBLIC_URL = 'https://nini.flygpt.cc/s/AbCdEfGhIjKlMnOpQrStUv';

function withWindow(stub, run) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = stub;
  try {
    return run();
  } finally {
    if (had) globalThis.window = previous;
    else delete globalThis.window;
  }
}

test('openSharePage returns false when there is no window (or no window.open)', () => {
  assert.equal(openSharePage(PUBLIC_URL), false, 'node: no window → nothing opened');
  assert.equal(
    withWindow({}, () => openSharePage(PUBLIC_URL)),
    false,
    'no window.open → false',
  );
  assert.equal(
    withWindow({ open: () => ({}) }, () => openSharePage('  ')),
    false,
    'blank url',
  );
});

test('openSharePage opens the public page in a new tab and severs the opener handle', () => {
  const calls = [];
  const opened = { opener: 'still-linked' };
  const ok = withWindow(
    {
      open: (...args) => {
        calls.push(args);
        return opened;
      },
    },
    () => openSharePage(PUBLIC_URL),
  );
  assert.equal(ok, true);
  // No `noopener` feature string: it makes window.open return null on success,
  // which would hide the "blocked" signal. The handle is nulled instead.
  assert.deepEqual(calls, [[PUBLIC_URL, '_blank']]);
  assert.equal(opened.opener, null, 'the opened page cannot reach back into the console');
});

test('openSharePage reports a blocked tab so the inline bar is the fallback', () => {
  const blocked = withWindow({ open: () => null }, () => openSharePage(PUBLIC_URL));
  assert.equal(blocked, false, 'popup blocker → window.open returns null');

  const throws = withWindow(
    {
      open: () => {
        throw new Error('popup blocked');
      },
    },
    () => openSharePage(PUBLIC_URL),
  );
  assert.equal(throws, false, 'a throwing window.open is a blocked tab, not a crash');
});

test('openSharePage hands the link to the OS browser inside the desktop webview', () => {
  const openedUrls = [];
  let windowOpenCalled = false;
  const ok = withWindow(
    {
      __TAURI__: { opener: { openUrl: (url) => (openedUrls.push(url), Promise.resolve()) } },
      open: () => {
        windowOpenCalled = true;
        return null;
      },
    },
    () => openSharePage(PUBLIC_URL),
  );
  assert.equal(ok, true);
  assert.deepEqual(openedUrls, [PUBLIC_URL], 'desktop webview has no tabs → OS browser');
  assert.equal(windowOpenCalled, false, 'window.open is never used when the opener bridge exists');
});

/* --------------------------------------------------------- 4. wiring */

const chatView = readFileSync(path.join(srcDir, 'components', 'ChatView.tsx'), 'utf8');

test('ChatView sends share create/revoke through the host transport helpers', () => {
  assert.match(chatView, /from '\.\.\/lib\/shareLink'/, 'impure wire rules stay in lib/shareLink');
  assert.match(chatView, /shareCreateRequest\(/, 'create request comes from the pure helper');
  assert.match(chatView, /shareRevokeRequest\(/, 'revoke request comes from the pure helper');
  assert.match(chatView, /parseShareLink\(/, '200 envelope goes through the parser');
  assert.match(chatView, /shareErrorMessage\(/, 'failures go through the shared copy');
  // No direct TOS / relay / fetch: the request rides `client.transport.request`.
  assert.match(chatView, /\.transport\.request<unknown>\(\s*req\.method,\s*req\.path,\s*req\.body/);
  assert.doesNotMatch(chatView, /\bfetch\(/);
  assert.doesNotMatch(chatView, /tos\.|X-Tos|s3\./i);
});

test('ChatView exposes the share entry next to copy and a compact share bar', () => {
  // Button sits in the message header beside CopyButton, carries the i18n label
  // and a stable testid; duplicate taps are disabled while a request is in flight.
  const copyIndex = chatView.indexOf('<CopyButton text={copyText} className="msg-copy" />');
  const shareIndex = chatView.indexOf('data-testid="msg-share"');
  assert.ok(copyIndex > 0, 'copy button still in the header');
  assert.ok(shareIndex > copyIndex, 'share entry is placed near the copy action');
  assert.match(chatView, /disabled=\{share\.busy !== null \|\| share\.link !== null\}/);
  assert.match(chatView, /aria-label=\{t\('share\.action'\)\}/);

  for (const testid of [
    'share-link-bar',
    'share-link-url',
    'share-link-copy',
    'share-link-revoke',
    'share-link-close',
    'share-link-error',
  ]) {
    assert.ok(
      chatView.includes(`data-testid="${testid}"`),
      `missing testid ${testid} for the share bar`,
    );
  }
  // Copy uses the clipboard ladder (secure-context writeText + execCommand fallback).
  assert.match(chatView, /from '\.\.\/lib\/clipboard'/);
  assert.match(chatView, /copyToClipboard\(link\.url\)/);
  // Revoke success clears the bar and tells the user; failures stay visible.
  assert.match(chatView, /setLink\(null\)/);
  assert.match(chatView, /t\('share\.revoked'\)/);
  assert.match(chatView, /t\('share\.copied'\)/);
  assert.match(chatView, /setError\(text\)/);
  // The bar lives outside `.msg-body` so failures never pollute the message text.
  const headerEnd = chatView.indexOf('</header>');
  const barIndex = chatView.indexOf('data-testid="share-link-bar"');
  assert.ok(barIndex > headerEnd, 'share bar renders after the message header');
  assert.ok(
    barIndex < chatView.indexOf('<div className="msg-body">'),
    'share bar renders above the message body, never inside it',
  );
});

test('ChatView shows the public page in a new tab after POST /api/share', () => {
  // The page the recipient opens IS the new tab: right after the 200 envelope
  // is stored, ChatView opens `parsed.url` through the helper (never a raw
  // window.open in the component), and says so when the tab is blocked.
  const setLinkIndex = chatView.indexOf('setLink(parsed)');
  const openIndex = chatView.indexOf('openSharePage(parsed.url)');
  assert.ok(setLinkIndex > 0, 'the link is still stored for the compact bar');
  assert.ok(openIndex > setLinkIndex, 'the tab opens from the created link');
  assert.match(chatView, /if \(!openSharePage\(parsed\.url\)\) notify\(t\('share\.openBlocked'\)/);
  assert.doesNotMatch(chatView, /window\.open\(/, 'opening stays in lib/shareLink');
});

/* ------------------------------------------------- 5. file share (T1402) */

test('shareFileRequest posts file_path to /api/share, session_id only when known', () => {
  assert.deepEqual(shareFileRequest('/Users/jerry/work/report.pdf', 'ses_abc'), {
    method: 'POST',
    path: '/api/share',
    body: { file_path: '/Users/jerry/work/report.pdf', session_id: 'ses_abc' },
  });
  // No session (a file preview opened from the file panel): path alone is enough.
  assert.deepEqual(shareFileRequest('docs/notes.md'), {
    method: 'POST',
    path: '/api/share',
    body: { file_path: 'docs/notes.md' },
  });
  // A blank/whitespace session id would be 422 from the daemon; drop it instead.
  assert.deepEqual(shareFileRequest('  a.png  ', '   ').body, { file_path: 'a.png' });
  assert.throws(
    () => shareFileRequest('   '),
    /empty file_path/,
    'blank path never reaches the daemon',
  );
});

test('file share error codes have readable Chinese and English copy', () => {
  setLang('zh');
  for (const code of ['file_not_found', 'file_not_shareable', 'share_too_large']) {
    const zh = shareErrorMessage({ code, message: '' });
    setLang('en');
    const en = shareErrorMessage({ code, message: '' });
    setLang('zh');
    assert.ok(zh && zh !== code, `${code} has zh copy`);
    assert.ok(en && en !== code && en !== zh, `${code} has en copy`);
  }
});

const fileShareButton = readFileSync(
  path.join(srcDir, 'components', 'FileShareButton.tsx'),
  'utf8',
);
const filePreviewDialog = readFileSync(
  path.join(srcDir, 'components', 'FilePreviewDialog.tsx'),
  'utf8',
);
const linkPreviewDialog = readFileSync(
  path.join(srcDir, 'components', 'LinkPreviewDialog.tsx'),
  'utf8',
);

test('FileShareButton rides transport.request through lib/shareLink (no fetch/TOS)', () => {
  assert.match(fileShareButton, /from '\.\.\/lib\/shareLink'/);
  assert.match(fileShareButton, /shareFileRequest\(path, sessionId\)/);
  assert.match(fileShareButton, /parseShareLink\(/);
  assert.match(fileShareButton, /shareErrorMessage\(/);
  assert.match(fileShareButton, /shareRevokeRequest\(/);
  assert.match(fileShareButton, /openSharePage\(/);
  assert.match(
    fileShareButton,
    /\.transport\.request<unknown>\(\s*req\.method,\s*req\.path,\s*req\.body/,
  );
  assert.doesNotMatch(fileShareButton, /\bfetch\(/);
  assert.doesNotMatch(fileShareButton, /tos\.|X-Tos|s3\./i);
  assert.doesNotMatch(fileShareButton, /window\.open\(/);
  for (const id of [
    'file-share-button',
    'file-share-bar',
    'file-share-url',
    'file-share-copy',
    'file-share-revoke',
    'file-share-close',
    'file-share-error',
  ]) {
    assert.ok(fileShareButton.includes(`data-testid="${id}"`), `testid ${id}`);
  }
  assert.match(fileShareButton, /from '\.\.\/lib\/clipboard'/);
  assert.match(fileShareButton, /copyText\(link\.url\)/);
  assert.match(fileShareButton, /setLink\(null\)/);
  assert.doesNotMatch(
    fileShareButton,
    /activeSessionId\?\.[^)]*\)\s*;\s*$/m,
    'no ad-hoc session fetch',
  );
});

test('both preview dialogs render FileShareButton with the file path', () => {
  assert.match(filePreviewDialog, /import \{ FileShareButton \} from '\.\/FileShareButton'/);
  assert.match(filePreviewDialog, /<FileShareButton path=\{path\} \/>/);
  assert.match(linkPreviewDialog, /import \{ FileShareButton \} from '\.\/FileShareButton'/);
  assert.match(linkPreviewDialog, /<FileShareButton path=\{path\} \/>/);
});
