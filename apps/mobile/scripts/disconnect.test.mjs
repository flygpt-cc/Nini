#!/usr/bin/env node
/**
 * Disconnect safety (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/disconnect.test.mjs
 *
 * N113: the one-tap "disconnect" in the session list's thumb zone (and the iPad
 * rail's power glyph) kept ending connections by accident. It now lives only at
 * the bottom of the `⋯` sheet, as a text action behind a native confirm.
 *
 * This test pins:
 *
 *   1. the confirm copy (title / body / cancel / destructive button);
 *   2. cancel carries no handler — it cannot call `disconnect`;
 *   3. confirm runs the callback exactly once;
 *   4. `SessionsScreen` / `SessionsSidebar` no longer reference disconnect;
 *   5. `DetailsSheet` is the only component with the action + Alert;
 *   6. the connect screen prefill + reconnect rules after a disconnect.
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
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-disconnect-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/connection/disconnect.ts'),
    path.join(appRoot, 'src/screens/connect-fields.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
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

const { disconnectAlertButtons, disconnectCopy } = await import(
  pathToFileURL(path.join(outDir, 'connection', 'disconnect.js')).href
);
const {
  canReconnectWith,
  clearNewCodeRelay,
  connectFieldsFrom,
  lastUsedRelayLabel,
  newCodeRelayPrefill,
  DEFAULT_BASE_URL,
  DEFAULT_RELAY_HOST,
  DEFAULT_RELAY_URL,
} = await import(pathToFileURL(path.join(outDir, 'screens', 'connect-fields.js')).href);
const { MESSAGES, setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/* ------------------------------------------------------------------ copy */

test('confirm copy: title, body, cancel and destructive wording', () => {
  setLang('zh');
  const copy = disconnectCopy();
  assert.equal(copy.title, '断开当前连接？');
  assert.match(copy.message, /重新输入地址或配对码/);
  assert.match(copy.message, /本地会话不会被删除/);
  assert.equal(copy.cancel, '取消');
  assert.equal(copy.confirm, '断开');
});

test('confirm copy follows the UI language', () => {
  setLang('en');
  const copy = disconnectCopy();
  assert.equal(copy.title, 'Disconnect the current connection?');
  assert.match(copy.message, /re-enter the address or pairing code/);
  assert.match(copy.message, /local sessions are not deleted/);
  assert.equal(copy.cancel, 'Cancel');
  assert.equal(copy.confirm, 'Disconnect');
  setLang(null);
});

/* --------------------------------------------------------------- buttons */

test('buttons: cancel is inert, confirm is destructive and fires once', () => {
  setLang('zh');
  let calls = 0;
  const buttons = disconnectAlertButtons(() => {
    calls += 1;
  });
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].style, 'cancel');
  assert.equal(buttons[0].text, '取消');
  assert.equal(buttons[0].onPress, undefined, 'cancel must not call disconnect');
  assert.equal(buttons[1].style, 'destructive');
  assert.equal(buttons[1].text, '断开');

  // Tapping cancel: there is no handler to run.
  buttons[0].onPress?.();
  assert.equal(calls, 0, 'cancel has no side effect');

  buttons[1].onPress();
  assert.equal(calls, 1);
  buttons[1].onPress();
  assert.equal(calls, 2, 'each confirm tap is one deliberate confirmation');
});

/* -------------------------------------------------- no thumb-zone actions */

test('session list and sidebar no longer render a disconnect action', () => {
  const screen = source('src/screens/SessionsScreen.tsx');
  const sidebar = source('src/components/SessionsSidebar.tsx');

  for (const [name, text] of [
    ['SessionsScreen', screen],
    ['SessionsSidebar', sidebar],
  ]) {
    assert.equal(/disconnect/i.test(text), false, `${name} must not reference disconnect`);
    assert.equal(text.includes('action.disconnect'), false, `${name} must not use the copy key`);
    assert.equal(text.includes('⏻'), false, `${name} must not render the power glyph`);
  }
});

test('the details sheet owns the only disconnect entry and asks first', () => {
  const sheet = source('src/components/DetailsSheet.tsx');
  assert.ok(sheet.includes('details-disconnect'), 'sheet needs the action testID');
  assert.ok(sheet.includes('Alert.alert'), 'the action must confirm natively');
  assert.ok(sheet.includes('disconnectAlertButtons'), 'the sheet must use the tested buttons');
  assert.ok(sheet.includes('onDisconnect'), 'the sheet must call the shell callback');
  assert.ok(sheet.includes('mobile.details.disconnectHint'), 'the sheet shows the dim hint');

  const app = source('App.tsx');
  assert.ok(app.includes('onDisconnect={() => void disconnect()}'), 'shell wires disconnect');
  assert.ok(app.includes('reconnectConfig={lastConfig}'), 'connect screen gets the last config');
});

/* --------------------------------------------------- prefill / reconnect */

test('connect fields: default form is direct at 127.0.0.1:4096 with the shared relay seeded', () => {
  setLang('zh');
  const fields = connectFieldsFrom(null);
  assert.deepEqual(fields, {
    mode: 'direct',
    baseUrl: DEFAULT_BASE_URL,
    token: '',
    // Not shown in direct mode, but switching to relay must not start blank.
    relayUrl: DEFAULT_RELAY_URL,
    code: '',
  });
  // A demo connection is not prefilled — the walkthrough never persists.
  assert.deepEqual(connectFieldsFrom({ mode: 'demo' }), fields);
});

test('the shared relay default is the flygpt endpoint', () => {
  assert.equal(DEFAULT_RELAY_URL, 'wss://relay.flygpt.cc');
  assert.equal(DEFAULT_RELAY_HOST, 'relay.flygpt.cc');
});

test('connect fields: the last direct connection fills URL and token', () => {
  const fields = connectFieldsFrom({
    mode: 'direct',
    baseUrl: 'http://192.168.1.10:4096',
    token: 'secret',
  });
  assert.equal(fields.mode, 'direct');
  assert.equal(fields.baseUrl, 'http://192.168.1.10:4096');
  assert.equal(fields.token, 'secret');
  // A direct history does not own the relay field: it still shows the shared
  // default if the user switches tabs.
  assert.equal(fields.relayUrl, DEFAULT_RELAY_URL);
  assert.equal(fields.code, '');
});

test('connect fields: the last relay connection fills relay URL and code', () => {
  const fields = connectFieldsFrom({
    mode: 'relay',
    relayUrl: 'wss://relay.example.com',
    code: 'ABCDE12345',
    clientToken: 'token',
  });
  assert.equal(fields.mode, 'relay');
  assert.equal(fields.relayUrl, 'wss://relay.example.com');
  assert.equal(fields.code, 'ABCDE12345');
  assert.equal(fields.baseUrl, DEFAULT_BASE_URL);
  assert.equal(fields.token, '');
});

test('connect fields: a blank relay history falls back to the default, not blank', () => {
  const fields = connectFieldsFrom({ mode: 'relay', relayUrl: '', code: 'ABCDE12345' });
  assert.equal(fields.mode, 'relay');
  assert.equal(fields.relayUrl, DEFAULT_RELAY_URL);
  assert.equal(fields.code, 'ABCDE12345');
});

test('the connect screen writes the relay field only from typing or a chosen pairing', () => {
  const screen = source('src/screens/ConnectScreen.tsx');
  assert.ok(screen.includes('placeholder={DEFAULT_RELAY_HOST}'));
  // Two deliberate writers: the input itself, and picking an address-book row
  // (which prefills that machine's relay). No effect re-seeds the default after
  // the user clears the field.
  const writers = [...screen.matchAll(/setRelayUrl\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.ok(writers.includes('value'), 'typing writes the field');
  assert.ok(writers.includes('pairing.relayUrl'), 'a paired machine fills the field');
  assert.equal(
    writers.some((writer) => writer.includes('DEFAULT_RELAY_URL')),
    false,
    'nothing re-seeds the default URL',
  );
});

test('reconnect is offered for direct/relay only', () => {
  assert.equal(canReconnectWith({ mode: 'direct', baseUrl: 'http://x', token: 't' }), true);
  assert.equal(canReconnectWith({ mode: 'relay', relayUrl: 'wss://r', code: 'C' }), true);
  assert.equal(canReconnectWith({ mode: 'demo' }), false);
  assert.equal(canReconnectWith(null), false);
  assert.equal(canReconnectWith(undefined), false);
});

/* ---------------------------------------------------- T970 ⑤: relay prefill */

test('T970: 新码表单把旧 relay 作为「上次使用的地址」标注，并允许一键清空', () => {
  // The old relay is still prefilled (typing a new code on the same relay stays
  // one tap), but it is explicitly labelled as last-used and can be cleared.
  const prefilled = newCodeRelayPrefill('  wss://old-relay.example  ');
  assert.deepEqual(prefilled, {
    relayUrl: 'wss://old-relay.example',
    lastUsedRelay: 'wss://old-relay.example',
  });
  // The label only says "last used" while the field still holds that address;
  // once the user types the replacement it is no longer a claim about the form.
  assert.equal(lastUsedRelayLabel('wss://old-relay.example', 'wss://old-relay.example'), 'wss://old-relay.example');
  assert.equal(lastUsedRelayLabel('wss://new-relay.example', 'wss://old-relay.example'), null);
  // Cleared by the one-tap clear: blank field, no phantom label.
  assert.deepEqual(clearNewCodeRelay(), { relayUrl: '', lastUsedRelay: null });
  // A row without a relay has nothing to prefill or label.
  assert.deepEqual(newCodeRelayPrefill('   '), { relayUrl: '', lastUsedRelay: null });
  assert.equal(lastUsedRelayLabel('', null), null);

  // Copy exists in both languages and the English has no CJK.
  for (const key of ['mobile.connect.lastUsedRelay', 'mobile.connect.clearRelay']) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing ${key}`);
    assert.ok(entry.zh.trim().length > 0 && entry.en.trim().length > 0, `${key} copy`);
    assert.doesNotMatch(entry.en, /[\u4e00-\u9fff]/, `${key}.en has CJK`);
  }
  setLang('zh');
  assert.match(t('mobile.connect.lastUsedRelay', { url: 'wss://old.example' }), /上次使用/);
  assert.match(t('mobile.connect.lastUsedRelay', { url: 'wss://old.example' }), /wss:\/\/old\.example/);
  setLang('en');
  assert.match(t('mobile.connect.lastUsedRelay', { url: 'wss://old.example' }), /last used/i);
  setLang(null);

  const screen = source('src/screens/ConnectScreen.tsx');
  // `beginUpdate` (the "需要新码" entry) marks the prefilled relay as last-used.
  assert.match(screen, /newCodeRelayPrefill\(pairing\.relayUrl\)/);
  assert.match(screen, /lastUsedRelayLabel\(relayUrl, lastUsedRelay\)/);
  assert.match(screen, /testID="connect-relay-last-used"/);
  assert.match(screen, /mobile\.connect\.lastUsedRelay/);
  assert.match(screen, /testID="connect-relay-clear"/);
  assert.match(screen, /mobile\.connect\.clearRelay/);
  assert.match(screen, /const cleared = clearNewCodeRelay\(\)/);
  assert.match(screen, /setRelayUrl\(cleared\.relayUrl\)/);
  assert.match(screen, /setLastUsedRelay\(cleared\.lastUsedRelay\)/);
});
