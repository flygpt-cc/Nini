#!/usr/bin/env node
/**
 * T826 — the visitor area's two sentences, and the engine that has no reply.
 *
 *   node apps/mobile/scripts/pairing-visitor.test.mjs
 *
 * What must hold (each is a product promise, not a wording preference):
 *
 *   1. **An echo session always explains itself.** Before a message: no model
 *      will answer. After one: 「消息已送出，主机需要开启模型回复」 — so an empty
 *      transcript reads as *expected*, never as a failed send.
 *   2. **It is never rendered as an error.** The notice is chosen from a copy
 *      table, has no `error` key in it, and the screen paints it in the neutral
 *      `selected` background (`ChatScreen`, `chat-echo-notice`).
 *   3. **The empty visitor area names the host.** 「主机还没给你开会话区」 + what
 *      to ask for; the generic "no conversations yet" copy would offer a dead
 *      end to a guest who cannot create one.
 *   4. **Only echo gets the line.** A normal session must not sprout it.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(appRoot, '.tmp-pairing-visitor-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/sessions/echo-notice.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    path.join(appRoot, 'src/pairings/landing.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--target',
    'es2022',
    '--moduleResolution',
    'node10',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const echo = await import(pathToFileURL(path.join(outDir, 'sessions', 'echo-notice.js')).href);
const landing = await import(pathToFileURL(path.join(outDir, 'pairings', 'landing.js')).href);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

// --------------------------------------------------------- which line, when
test('an echo session explains itself before the first message', () => {
  assert.equal(echo.echoNoticeKey('echo', false), 'mobile.visitor.echoHint');
});

test('after a message it says exactly 「消息已送出」 + who must act', () => {
  assert.equal(echo.echoNoticeKey('echo', true), 'mobile.visitor.echoSent');
  setLang('zh');
  assert.match(t('mobile.visitor.echoSent'), /^消息已送出/);
  assert.match(t('mobile.visitor.echoSent'), /主机需要开启模型回复/);
});

test('a real engine never sprouts the line', () => {
  assert.equal(echo.echoNoticeKey('nini', false), null);
  assert.equal(echo.echoNoticeKey('nini', true), null);
  assert.equal(echo.echoNoticeKey('opencode', true), null);
  assert.equal(echo.echoNoticeKey(null, true), null);
  assert.equal(echo.echoNoticeKey(undefined, false), null);
});

test('the hint explains the engine without calling it a failure', () => {
  setLang('zh');
  const hint = t('mobile.visitor.echoHint');
  assert.match(hint, /消息会保存/);
  assert.match(hint, /不会有模型回复/);
  // No failure vocabulary: a user must not read this as "the send broke".
  for (const word of ['失败', '错误', '异常', '重试']) {
    assert.equal(hint.includes(word), false, `hint must not say ${word}`);
  }
  assert.equal(t('mobile.visitor.echoSent').includes('失败'), false);
});

test('both visitor lines exist in both languages', () => {
  for (const key of ['mobile.visitor.echoHint', 'mobile.visitor.echoSent']) {
    assert.ok(MESSAGES[key], key);
    assert.ok(MESSAGES[key].zh.trim() && MESSAGES[key].en.trim(), key);
  }
});

// ------------------------------------------------------ detecting a sent message
test('a user row counts as "sent", an assistant row does not', () => {
  assert.equal(echo.hasUserMessage([{ role: 'assistant' }]), false);
  assert.equal(echo.hasUserMessage([{ role: 'user' }]), true);
  assert.equal(echo.hasUserMessage([{ role: 'assistant' }, { role: 'user' }]), true);
  assert.equal(echo.hasUserMessage([]), false);
  assert.equal(echo.hasUserMessage(null), false);
  assert.equal(echo.hasUserMessage(undefined), false);
});

// ----------------------------------------------------------- the empty area
test('the empty visitor area tells the guest who can fix it', () => {
  setLang('zh');
  const title = t(landing.VISITOR_AREA_EMPTY.titleKey);
  const body = t(landing.VISITOR_AREA_EMPTY.bodyKey);
  assert.equal(title, '主机还没给你开会话区');
  assert.match(body, /访客区/);
  assert.match(body, /主机/);
  // A guest cannot create one, so the copy must not offer a create button.
  assert.equal(body.includes('新建'), true, 'it may mention the host creating one');
  assert.equal(/你(可以|来)新建/.test(body), false, 'never tell the guest to create it');
});

test('the empty-area copy exists in both languages', () => {
  setLang('en');
  const title = t(landing.VISITOR_AREA_EMPTY.titleKey);
  const body = t(landing.VISITOR_AREA_EMPTY.bodyKey);
  assert.ok(title.length > 0 && body.length > 0);
  assert.equal(MESSAGES[landing.VISITOR_AREA_EMPTY.titleKey].zh.length > 0, true);
  setLang('zh');
});

// ------------------------------------------------------ the screen wiring
test('the chat screen paints the notice in the neutral band, not the error one', () => {
  const source = readFileSync(path.join(appRoot, 'src/screens/ChatScreen.tsx'), 'utf8');
  assert.ok(source.includes('testID="chat-echo-notice"'));
  // The block renders `echoNoticeText` inside `echoNotice`; an `errorText`
  // style there would make "the host has no model" look like a broken app.
  const block = source.slice(source.indexOf('testID="chat-echo-notice"') - 400);
  const until = block.slice(0, block.indexOf('</View>'));
  assert.equal(until.includes('errorText'), false);
});
