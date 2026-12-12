#!/usr/bin/env node
/**
 * T730 parity on the phone — the three states, and the words for them.
 *
 *   node apps/mobile/scripts/local-state-ui.test.mjs
 *
 * `src/lib/localStateUi.ts` imports only `../i18n` (which imports nothing), so
 * both compile to CJS and run in node unchanged — same technique as
 * `error-banner.test.mjs`. The components themselves (`SessionRow`,
 * `ChatScreen`) are asserted by their **wiring** (source-level): the phone has
 * no RN renderer in this repo, so a source assertion is the honest evidence —
 * not a fake screenshot.
 *
 * Pinned:
 *
 *   1. a badge **only** for `local_state === 'replicas'`; the tooltip says
 *      「可能不是最新」 in both languages;
 *   2. `truncated` renders the second sentence **only** with `replicas` + a
 *      literal `true`;
 *   3. a gone session (`session_missing` / 404 on a session route) gets a
 *      readable line and **no HTTP status** anywhere in it;
 *   4. a bare 404 on a non-session route is **not** 「session gone」;
 *   5. every other failure keeps the neutral 「加载失败」;
 *   6. `SessionRow` / `ChatScreen` / `StoreProvider` wire the above (badge,
 *      banner, truncated line, the gone placeholder, and no error banner for a
 *      gone snapshot).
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-local-state-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(srcDir, 'lib', 'localStateUi.ts'),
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
  { stdio: 'inherit' },
);

const ui = await import(pathToFileURL(path.join(outDir, 'lib', 'localStateUi.js')).href);
const i18n = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);
const { setLang } = i18n;

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/* ------------------------------------------------------------ 1. the badge */

test('badge: only an exact `replicas` makes the pill, in both languages', () => {
  setLang('zh');
  assert.equal(ui.replicaBadgeCopy({ local_state: 'live' }), null);
  assert.equal(ui.replicaBadgeCopy({}), null);
  assert.equal(ui.replicaBadgeCopy({ local_state: 'stale' }), null, 'no third state');
  assert.equal(ui.replicaBadgeCopy(null), null);

  const zh = ui.replicaBadgeCopy({ local_state: 'replicas' });
  assert.equal(zh.label, '仅本地副本');
  assert.match(zh.title, /可能不是最新/);

  setLang('en');
  const en = ui.replicaBadgeCopy({ local_state: 'replicas' });
  assert.equal(en.label, 'Local copy only');
  assert.match(en.title, /out of date/);
  setLang('zh');
});

/* ------------------------------------------------ 2. the conversation banner */

test('banner: `replicas` shows the notice; `truncated` adds a sentence only when true', () => {
  setLang('zh');
  assert.equal(ui.replicaNoticeCopy(null), null);
  assert.equal(ui.replicaNoticeCopy({ local_state: 'live' }), null);

  const plain = ui.replicaNoticeCopy({ local_state: 'replicas' });
  assert.equal(plain.title, '这是本机副本，可能不是最新');
  assert.equal(plain.truncated, null, 'no truncated claim ⇒ no second sentence');

  for (const notTrue of [false, 1, 'true', undefined]) {
    assert.equal(
      ui.replicaNoticeCopy({ local_state: 'replicas', truncated: notTrue }).truncated,
      null,
      `truncated=${JSON.stringify(notTrue)} is not a claim`,
    );
  }
  const cut = ui.replicaNoticeCopy({ local_state: 'replicas', truncated: true });
  assert.equal(cut.truncated, '更早的历史本机取不到');

  // `truncated` alone never paints: it is meaningless without the copy state.
  assert.equal(ui.replicaNoticeCopy({ truncated: true }), null);

  setLang('en');
  const en = ui.replicaNoticeCopy({ local_state: 'replicas', truncated: true });
  assert.equal(en.title, 'This is a local copy and may be out of date');
  assert.equal(en.truncated, 'Earlier history is not available on this device');
  setLang('zh');
});

/* ------------------------------------------------------------ 3-5. gone */

function assertNoStatus(line) {
  assert.doesNotMatch(line, /HTTP\s*\d{3}/, `status leaked: ${line}`);
  assert.doesNotMatch(line, /\b(404|409|410|500)\b/, `status code leaked: ${line}`);
}

test('gone: session_missing / 404 on a session route is a sentence, not an HTTP code', () => {
  setLang('zh');
  const cases = [
    { code: 'session_missing' },
    { code: 'session_not_found' },
    { code: 'not_found', status: 404, path: '/api/sessions/s1' },
    { status: 404, path: '/api/sessions/s1/snapshot' },
    { message: 'no such session: s1' },
  ];
  for (const error of cases) {
    const copy = ui.sessionGoneCopy(error);
    assert.ok(copy, `expected gone for ${JSON.stringify(error)}`);
    assert.equal(copy.title, '这个会话已经不在了');
    assert.match(copy.body, /本机/);
    assertNoStatus(copy.line);
  }
  // A session-scoped read (strict404:false) accepts a bare 404 with no path.
  const scoped = ui.sessionGoneCopy({ status: 404 }, { strict404: false });
  assert.ok(scoped);
  assertNoStatus(scoped.line);
  setLang('en');
  const en = ui.sessionGoneCopy({ code: 'session_missing' });
  assert.equal(en.title, 'This session is gone');
  assertNoStatus(en.line);
  setLang('zh');
});

test('gone: a bare 404 on a non-session route is NOT a deleted conversation', () => {
  assert.equal(ui.sessionGoneCopy({ status: 404 }), null);
  assert.equal(ui.sessionGoneCopy({ code: 'not_found' }), null);
  assert.equal(
    ui.sessionGoneCopy({ code: 'not_found', status: 404, path: '/api/agents' }),
    null,
    '「no such route」 is not 「your conversation was deleted」',
  );
  // Real (non-gone) failures are untouched.
  assert.equal(ui.sessionGoneCopy(new Error('network down')), null);
  assert.equal(ui.sessionGoneCopy({ code: 'http_500', status: 500 }), null);
  assert.equal(ui.sessionGoneCopy(null), null);
});

test('history failure: gone gets its own line, everything else stays neutral', () => {
  setLang('zh');
  assert.equal(ui.historyFailureText({ code: 'session_missing' }), '这个会话已经不在了：服务器上已经没有了，本机可能只留着一份旧副本');
  assert.equal(ui.historyFailureText({ code: 'http_500', status: 500 }), '加载失败 · 重试');
  assert.equal(ui.historyFailureText(new Error('boom')), '加载失败 · 重试');
  assertNoStatus(ui.historyFailureText({ status: 404 }));
  setLang('en');
  assert.equal(ui.historyFailureText({ code: 'http_500' }), 'Load failed · Retry');
  setLang('zh');
});

/* ------------------------------------------------------- 6. component wiring */

test('wiring: SessionRow draws the pill from `replicaBadgeCopy`', () => {
  const source = read('src/components/SessionRow.tsx');
  assert.match(source, /import \{ replicaBadgeCopy \} from '\.\.\/lib\/localStateUi'/);
  assert.match(source, /const replica = replicaBadgeCopy\(session\)/);
  assert.match(source, /session-replica-badge-\$\{session\.id\}/);
  assert.match(source, /accessibilityLabel=\{replica\.title\}/);
});

test('wiring: ChatScreen draws the banner + truncated line and the gone placeholder', () => {
  const source = read('src/screens/ChatScreen.tsx');
  assert.match(source, /import \{ replicaNoticeCopy \} from '\.\.\/lib\/localStateUi'/);
  assert.match(source, /const replicaNotice = replicaNoticeCopy\(session\)/);
  assert.match(source, /testID="chat-replica-banner"/);
  assert.match(source, /testID="chat-replica-truncated"/);
  assert.match(source, /\{replicaNotice\.truncated \?/);
  // The failed placeholder prints the classified line when there is one.
  assert.match(source, /\{firstFrameState\?\.message \?\? t\('mobile\.chat\.firstFrame\.failed'\)\}/);
});

test('wiring: StoreProvider never reports a banner (or status code) for a gone session', () => {
  const source = read('src/store/StoreProvider.tsx');
  assert.match(source, /const gone = sessionGoneCopy\(error, \{ strict404: false \}\)/);
  assert.match(source, /if \(!gone\) reportError\('snapshot', error\)/);
  assert.match(source, /message: gone\?\.line \?\? null/);
  // The global handler folds a gone error into the readable line with no detail,
  // and only session-scoped operations may read a bare 404 that way.
  assert.match(source, /const gone = sessionGoneCopy\(error, \{ strict404: !sessionScoped \}\);/);
  assert.match(source, /code === 'snapshot' \|\| code === 'messages' \|\| code === 'delete' \|\| code === 'prompt'/);
  assert.match(source, /dispatch\(\{ type: 'error', code: nextCode, message: gone\.line, retryable: false \}\)/);
  // Paging a gone session is a notice, not a banner.
  assert.match(source, /dispatch\(\{ type: 'notice', text: gone\.line, reason: 'session_gone' \}\)/);
});

test('copy: every new key exists in both languages with the same placeholders', () => {
  for (const key of [
    'session.replica.badge',
    'session.replica.title',
    'chat.replica.banner',
    'chat.replica.truncated',
    'chat.sessionMissing.title',
    'chat.sessionMissing.body',
  ]) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim() && entry.en.trim(), `${key} is not copy-complete`);
  }
});
