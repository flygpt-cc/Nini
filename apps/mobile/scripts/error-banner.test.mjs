#!/usr/bin/env node
/**
 * T703 — the error banner's two layers (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/error-banner.test.mjs
 *
 * Why this file exists: the phone's banner used to paint `[object Object]`
 * (the WebSocket error *event* is a plain object, and the store flattened every
 * failure with `String(error)`), and a route-not-found body from an older daemon
 * painted `NOT_FOUND /api/sessions/<id>/messages` as if it were a sentence.
 *
 * What is pinned here:
 *
 *   1. a thrown `Error` keeps its message as visible detail;
 *   2. `{code:'NOT_FOUND', path:'/api/sessions/x'}` folds to 「会话不存在」 and
 *      keeps both code and path in the expanded detail;
 *   3. a link failure (`ECONNREFUSED` / fetch reject) folds to 「连接失败」;
 *   4. **reverse case**: `{foo:1}` never renders `[object Object]` — and the old
 *      `String(error)` control (inline below) is proven to still do so;
 *   5. both languages (zh / en) for every family;
 *   6. the banner component renders the title folded and the detail expanded,
 *      and the store no longer flattens with `String(error)`.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-error-banner-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// `error-banner.ts` imports only `../i18n` (which imports nothing), so both
// compile to CJS and run in node unchanged.
execFileSync(
  tscBin,
  [
    path.join(srcDir, 'lib', 'error-banner.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    srcDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { errorBannerCopy, errorDetail, errorMessageOf, safeStringify, serviceErrorCopy } =
  await import(pathToFileURL(path.join(outDir, 'lib', 'error-banner.js')).href);
const { setLang } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/** The implementation this ticket replaces (kept inline as the red control). */
const legacyErrorMessage = (error) => (error instanceof Error ? error.message : String(error));

/* ------------------------------------------------------------- 1. plain Error */

test('a thrown Error keeps its message as the expanded detail', () => {
  setLang('zh');
  const copy = errorBannerCopy(new Error('boom'));
  assert.ok(copy.title.length > 0, 'the folded title is never empty');
  assert.ok(!copy.title.includes('[object Object]'));
  assert.match(copy.detail, /boom/);
  assert.match(copy.detail, /Error/);
  assert.equal(copy.family, 'unknown');
  setLang('en');
  assert.ok(errorBannerCopy(new Error('boom')).title.length > 0);
  setLang('zh');
});

/* ---------------------------------------------- 2. session gone (404 / code) */

test('NOT_FOUND + session path folds to 会话不存在 and keeps code + path', () => {
  setLang('zh');
  const copy = errorBannerCopy({ code: 'NOT_FOUND', path: '/api/sessions/x' });
  assert.equal(copy.title, '会话不存在');
  assert.equal(copy.family, 'sessionGone');
  assert.match(copy.detail, /NOT_FOUND/);
  assert.match(copy.detail, /\/api\/sessions\/x/);
  assert.ok(!copy.title.includes('NOT_FOUND'), 'the raw code is not the headline');

  setLang('en');
  const en = errorBannerCopy({ code: 'NOT_FOUND', path: '/api/sessions/x' });
  assert.equal(en.title, 'Session not found');
  setLang('zh');
});

test('a plain-text NOT_FOUND /api/ body also folds to the session family', () => {
  setLang('zh');
  // What an older daemon / stub answers with (see the T695 acceptance notes).
  const copy = errorBannerCopy('NOT_FOUND /api/sessions/ses_x/messages');
  assert.equal(copy.title, '会话不存在');
  assert.equal(copy.family, 'sessionGone');
  assert.match(copy.detail, /NOT_FOUND \/api\/sessions\/ses_x\/messages/);
  assert.ok(!copy.title.includes('/api/'), 'no raw path in the headline');
});

/* -------------------------------------------------------- 3. link failures */

test('a link failure folds to 连接失败, not the raw errno', () => {
  setLang('zh');
  const wrapped = errorBannerCopy({
    code: 'network_error',
    message: 'fetch failed: java.net.ConnectException ECONNREFUSED 127.0.0.1:4096',
  });
  assert.equal(wrapped.title, '连接失败');
  assert.equal(wrapped.family, 'connection');
  assert.match(wrapped.detail, /ECONNREFUSED/);

  // What the store really receives from a failed fetch, and what the banner
  // gets after `reportError('socket', event)` folds the raw event to `code`.
  const rejected = errorBannerCopy(new Error('Network request failed'));
  assert.equal(rejected.title, '连接失败');
  assert.equal(rejected.family, 'connection');

  const socketEvent = errorBannerCopy({ code: 'socket', message: '' });
  assert.equal(socketEvent.family, 'connection');
  assert.ok(!socketEvent.title.includes('[object Object]'));
  // The raw event object (a plain object, not an Error) only ever reaches the
  // detail, as its type — never the headline, never `[object Object]`.
  const rawEvent = errorBannerCopy({ type: 'error', target: 'ws' });
  assert.ok(!rawEvent.title.includes('[object Object]'));
  assert.ok(!rawEvent.detail.includes('[object Object]'));
  assert.match(rawEvent.detail, /event: error/);

  setLang('en');
  assert.equal(
    errorBannerCopy({ code: 'network_error', message: 'ECONNREFUSED 127.0.0.1:4096' }).title,
    'Connection failed',
  );
  setLang('zh');
});

test('an unknown-but-readable sentence stays the title', () => {
  setLang('zh');
  // `reportError('prompt', new Error(t('mobile.error.notConnected.prompt')))`:
  // a human sentence is more specific than the family label.
  const copy = errorBannerCopy(new Error('未连接 service，无法发送消息'));
  assert.equal(copy.title, '未连接 service，无法发送消息');
  setLang('zh');
});

/* ------------------------------------------- 4. reverse case: no [object Object] */

test('REVERSE: an arbitrary object never renders [object Object]', () => {
  setLang('zh');
  const legacy = legacyErrorMessage({ foo: 1 });
  // The red control: this is exactly what the old banner painted.
  assert.match(legacy, /\[object Object\]/, 'legacy String(error) is the bug being fixed');

  const copy = errorBannerCopy({ foo: 1 });
  assert.ok(!copy.title.includes('[object Object]'));
  assert.ok(!copy.detail.includes('[object Object]'), copy.detail);
  assert.equal(copy.title, '未知错误');
  assert.match(copy.detail, /foo/, 'the technical detail names the shape it got');

  setLang('en');
  const en = errorBannerCopy({ foo: 1 });
  assert.equal(en.title, 'Unknown error');
  assert.ok(!en.detail.includes('[object Object]'));
  setLang('zh');
});

test('helper fallbacks are readable for every non-Error shape', () => {
  setLang('zh');
  assert.equal(errorMessageOf(new Error('boom')), 'boom');
  assert.equal(errorMessageOf({ message: 'boom' }), 'boom');
  assert.equal(errorMessageOf('boom'), 'boom');
  assert.equal(errorMessageOf({ foo: 1 }), '');
  for (const value of [{ foo: 1 }, [1, 2], null, undefined, 0, false]) {
    const detail = errorDetail(value);
    assert.ok(!detail.includes('[object Object]'), `${JSON.stringify(value)} → ${detail}`);
  }
  const circular = { name: 'loop' };
  circular.self = circular;
  assert.ok(!safeStringify(circular).includes('[object Object]'));
});

/* ------------------------------------------------------ 5. both languages */

test('every family has zh and en copy', () => {
  const samples = {
    connection: new Error('Network request failed'),
    sessionGone: { code: 'not_found', path: '/api/sessions/x' },
    server: { code: 'internal', status: 500, message: 'provider exploded' },
    unknown: { foo: 1 },
  };
  setLang('zh');
  const zh = Object.fromEntries(
    Object.entries(samples).map(([key, value]) => [key, errorBannerCopy(value).title]),
  );
  setLang('en');
  const en = Object.fromEntries(
    Object.entries(samples).map(([key, value]) => [key, errorBannerCopy(value).title]),
  );
  setLang('zh');
  const expected = {
    connection: ['连接失败', 'Connection failed'],
    sessionGone: ['会话不存在', 'Session not found'],
    server: ['服务端错误', 'Service error'],
    unknown: ['未知错误', 'Unknown error'],
  };
  for (const key of Object.keys(expected)) {
    assert.equal(zh[key], expected[key][0], `zh ${key}`);
    assert.equal(en[key], expected[key][1], `en ${key}`);
  }
});

/* ------------------------------------------------- 6. the screens use it */

test('the banner renders title folded and detail expanded (source contract)', () => {
  const banner = source('src/components/ErrorBanner.tsx');
  assert.match(
    banner,
    /errorBannerCopy\(\{ message, code, detail, capability, reason, approvalId \}\)/,
  );
  assert.match(banner, /copy\.title/, 'the folded text is the family title');
  assert.match(banner, /copy\.hint/, 'T1217: the capability guidance is visible without expanding');
  assert.match(banner, /expanded \?/, 'detail is gated on the expanded state');
  assert.match(banner, /copy\.detail/, 'the expanded block prints the raw detail');
  assert.match(banner, /selectable/, 'the detail can be selected/copied');
  assert.match(banner, /copyText\(/, 'and there is an explicit copy action');
  assert.ok(!/textTransform:\s*'uppercase'/.test(banner), 'no raw ALL-CAPS code chip');
});

test('the store no longer flattens an unknown failure with String(error)', () => {
  const store = source('src/store/StoreProvider.tsx');
  assert.ok(!/return String\(error\);/.test(store), 'errorMessage must not stringify objects');
  assert.match(store, /errorMessageOf\(error\)/);
  assert.match(store, /errorDetail\(error\)/);
  assert.match(store, /code: \$\{nextCode\}/, 'the raw code is always in the detail');
  const reducer = source('src/store/reducer.ts');
  assert.match(reducer, /detail\?: string/);
});


/* ------------------------------------------------- T1226 named server codes */

test('T1226 known server codes render localized copy, never 未知错误 / 服务端错误', () => {
  setLang('zh');
  const cases = {
    store_busy: [/存储正忙/, /没有写入/],
    host_only_approval: [/只有主机能批准这个操作/, /主机专属/],
    name_taken: [/名字已被占用/, /另一个访客/],
    code_taken: [/配对码已被占用/, /另一个访客/],
    import_busy: [/导入正在进行/, /opencode 导入/],
    import_failed: [/导入失败/, /服务日志/],
    media_token_invalid: [/媒体授权已失效/, /重新授权/],
    restart_helper_failed: [/重启助手启动失败/, /手动重启/],
  };
  for (const [code, [titleRe, hintRe]] of Object.entries(cases)) {
    const service = serviceErrorCopy(code);
    assert.ok(service, code);
    assert.match(service.title, titleRe, code);
    assert.match(service.hint, hintRe, code);
    const copy = errorBannerCopy({ code });
    // host_only_approval is a permission refusal; the rest are server codes.
    assert.equal(copy.family, code === 'host_only_approval' ? 'permission' : 'server', code);
    assert.match(copy.title, titleRe, code);
    assert.match(copy.hint ?? '', hintRe, code);
    assert.doesNotMatch(`${copy.title} ${copy.hint ?? ''}`, /未知错误|服务端错误/, code);
  }
  const busy = errorBannerCopy({ message: 'the session store is busy', code: 'store_busy', status: 503 });
  assert.match(busy.title, /存储正忙/);
  assert.doesNotMatch(busy.title, /连接失败|中继/);
  setLang('zh');
});

test('T1226 copy switches to English with no Chinese left over', () => {
  setLang('en');
  for (const code of [
    'store_busy',
    'host_only_approval',
    'name_taken',
    'code_taken',
    'import_busy',
    'import_failed',
    'media_token_invalid',
    'restart_helper_failed',
  ]) {
    const copy = errorBannerCopy({ code });
    assert.doesNotMatch(`${copy.title} ${copy.hint ?? ''}`, /[\u4e00-\u9fff]/, code);
    assert.doesNotMatch(`${copy.title} ${copy.hint ?? ''}`, /Unknown error|Service error/, code);
  }
  assert.equal(errorBannerCopy({ code: 'store_busy' }).title, 'The store is busy');
  setLang('zh');
});

test('T1226 an unknown code still shows the server message verbatim (not blind)', () => {
  setLang('zh');
  assert.equal(serviceErrorCopy({ code: 'future_code', message: '服务端新提示' }), null);
  const copy = errorBannerCopy({ code: 'future_code', message: '服务端新提示' });
  assert.equal(copy.title, '服务端新提示');
  assert.equal(copy.family, 'unknown');
  assert.match(copy.detail, /future_code/);
  // Same guarantee on an English phone: the sentence is kept, not folded away.
  setLang('en');
  const en = errorBannerCopy({ code: 'future_code', message: 'server says this' });
  assert.equal(en.title, 'server says this');
  assert.equal(en.family, 'unknown');
  setLang('zh');
});

/* --------------------------------------------------------- T972 e2e copy */

test('T972: e2e_failed names the stale pairing info and the new-code way out', () => {
  setLang('zh');
  const zh = errorBannerCopy({ code: 'e2e_failed', status: 503 });
  assert.equal(zh.family, 'server');
  assert.equal(zh.title, '这台机器的配对信息已失效');
  assert.match(zh.hint ?? '', /nini pair/);
  assert.match(zh.hint ?? '', /新的配对码/);
  assert.match(zh.hint ?? '', /用新码更新/);
  assert.match(zh.detail, /e2e_failed/);
  const zhService = serviceErrorCopy({ code: 'e2e_failed' });
  assert.ok(zhService);
  assert.equal(zhService.title, '这台机器的配对信息已失效');

  setLang('en');
  const en = errorBannerCopy({ code: 'e2e_failed', status: 503 });
  assert.equal(en.title, "This machine's pairing info is no longer valid");
  assert.match(en.hint ?? '', /nini pair/);
  assert.match(en.hint ?? '', /new code/i);
  assert.doesNotMatch(`${en.title} ${en.hint ?? ''}`, /[\u4e00-\u9fff]/);
  setLang('zh');
});
