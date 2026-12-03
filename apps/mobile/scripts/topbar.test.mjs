#!/usr/bin/env node
/**
 * Top bar + `⋯` details sheet (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/topbar.test.mjs
 *
 * Pins the two modules that replaced the crowded header:
 *
 *   src/layout/topbar.ts   — one row on every width; phone hides transport /
 *                            server / theme, iPad shows transport + server;
 *                            the chip clamp keeps the row from overflowing at
 *                            320 / 375 / 390 / 430pt
 *   src/layout/details.ts  — the sheet's content: three appearance options
 *                            with the right one selected, the real transport /
 *                            server / address / status, the workspace path
 *
 * Both are compiled with the workspace `tsc` together with `i18n.ts`, so this
 * test exercises the same copy (`t()`) the sheet renders.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-topbar-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/layout/topbar.ts'),
    path.join(appRoot, 'src/layout/details.ts'),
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

const {
  TOPBAR_COMPACT_HEIGHT,
  TOPBAR_REGULAR_HEIGHT,
  TOPBAR_CHIP_MIN,
  TOPBAR_MENU_SIZE,
  topBarLayout,
} = await import(pathToFileURL(path.join(outDir, 'layout', 'topbar.js')).href);

const { detailsModel, connectionLabelKey, transportLabel, shortModelLabel } = await import(
  pathToFileURL(path.join(outDir, 'layout', 'details.js')).href
);

const { setLang, t, MESSAGES } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

// ------------------------------------------------------------- top bar

test('phone (< 700) keeps one 50pt row: no transport, no server, no theme button', () => {
  for (const width of [320, 375, 390, 430, 699]) {
    const layout = topBarLayout(width);
    assert.equal(layout.compact, true, `width ${width} should be compact`);
    assert.equal(layout.height, TOPBAR_COMPACT_HEIGHT);
    assert.ok(layout.height >= 48 && layout.height <= 52, 'row height must be 48–52pt');
    assert.equal(layout.showTransport, false, `transport badge must be hidden at ${width}`);
    assert.equal(layout.showServer, false, `server subtitle must be hidden at ${width}`);
    assert.equal(layout.showTheme, false, 'the appearance button lives in the sheet on phones');
  }
});

test('iPad (>= 700) shows transport + server on the same single row, 52pt', () => {
  for (const width of [700, 744, 834, 1024, 1366]) {
    const layout = topBarLayout(width);
    assert.equal(layout.compact, false, `width ${width} should be regular`);
    assert.equal(layout.height, TOPBAR_REGULAR_HEIGHT);
    assert.ok(layout.height >= 48 && layout.height <= 52);
    assert.equal(layout.showTransport, true);
    assert.equal(layout.showServer, true);
    // chip + appearance + ⋯ all stay in the row, none of them wraps.
    assert.equal(layout.showTheme, true);
  }
});

test('the model chip + ⋯ never overflow: 320 / 375 / 390 / 430 all fit', () => {
  for (const width of [320, 375, 390, 430]) {
    const layout = topBarLayout(width);
    assert.ok(layout.chipMaxWidth >= TOPBAR_CHIP_MIN, `chip floor broken at ${width}`);
    assert.ok(
      layout.usedWidth <= width,
      `row overflows at ${width}pt: used ${layout.usedWidth}pt`,
    );
    assert.ok(layout.chipMaxWidth <= 180, 'the chip stays a chip, not a banner');
  }
  assert.equal(TOPBAR_MENU_SIZE, 44, '⋯ must be a 44pt touch target');
});

test('wider screens give the chip more room; garbage widths degrade to the phone row', () => {
  assert.ok(topBarLayout(430).chipMaxWidth >= topBarLayout(390).chipMaxWidth);
  for (const width of [0, -100, Number.NaN, Infinity]) {
    const layout = topBarLayout(width);
    assert.equal(layout.compact, true);
    assert.ok(Number.isFinite(layout.chipMaxWidth));
    assert.equal(layout.chipMaxWidth, TOPBAR_CHIP_MIN);
  }
});

// --------------------------------------------------------- details sheet

const base = {
  pref: 'system',
  resolved: 'dark',
  phase: 'online',
  transport: 'direct',
  serverName: 'nini-service',
  address: 'http://127.0.0.1:4096',
  workspace: '/Users/example/nini',
};

test('appearance: exactly three options, follow-system first, current one ticked', () => {
  const model = detailsModel(base);
  assert.deepEqual(
    model.appearance.map((option) => option.pref),
    ['system', 'light', 'dark'],
  );
  assert.deepEqual(
    model.appearance.map((option) => option.selected),
    [true, false, false],
  );
  // The system row names what it resolves to right now.
  assert.match(model.appearance[0].label, /系统/);
  assert.match(model.appearance[0].label, /深色/);
});

test('appearance: switching the preference moves the tick and repaints', () => {
  const light = detailsModel({ ...base, pref: 'light', resolved: 'light' });
  assert.deepEqual(
    light.appearance.map((option) => option.selected),
    [false, true, false],
  );
  const dark = detailsModel({ ...base, pref: 'dark', resolved: 'dark' });
  assert.deepEqual(
    dark.appearance.map((option) => option.selected),
    [false, false, true],
  );
  // System still reports the OS scheme it is following.
  assert.match(detailsModel({ ...base, resolved: 'light' }).appearance[0].label, /浅色/);
});

test('connection: transport, server, address and status are the live values', () => {
  const rows = detailsModel(base).connection;
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  assert.equal(byKey.transport, '直连 · HTTP');
  assert.equal(byKey.server, 'nini-service');
  assert.equal(byKey.address, 'http://127.0.0.1:4096');
  assert.equal(byKey.status, '在线');

  const relay = detailsModel({
    ...base,
    transport: 'relay',
    address: 'wss://relay.example · 配对码 ABCDE-12345',
    detail: '30s 无响应',
  });
  const relayRows = Object.fromEntries(relay.connection.map((row) => [row.key, row]));
  assert.equal(relayRows.transport.value, '中继 · WS RPC');
  assert.equal(relayRows.status.label, '中继状态');
  assert.equal(relayRows.status.value, '在线 · 30s 无响应');

  const demo = detailsModel({ ...base, transport: 'mock', serverName: null, address: '' });
  const demoRows = Object.fromEntries(demo.connection.map((row) => [row.key, row.value]));
  assert.equal(demoRows.transport, 'demo · no service');
  assert.equal(demoRows.server, '—');
  assert.equal(demoRows.address, '—');
});

test('workspace: the project path is shown and selectable (copyable)', () => {
  const model = detailsModel(base);
  assert.equal(model.workspace.value, '/Users/example/nini');
  assert.equal(model.workspace.selectable, true);
  assert.equal(detailsModel({ ...base, workspace: '  ' }).workspace.value, '—');
});

test('model names: the provider prefix is dropped for the chip and the subtitle', () => {
  assert.equal(shortModelLabel('deepseek-mainland/deepseek-flash'), 'deepseek-flash');
  assert.equal(shortModelLabel('glm-4.6'), 'glm-4.6');
  assert.equal(shortModelLabel('  '), '');
  assert.equal(shortModelLabel(null), '');
});

test('status words follow the phase, in both languages', () => {
  assert.equal(t(connectionLabelKey('reconnecting')), '重连中');
  setLang('en');
  assert.equal(t(connectionLabelKey('reconnecting')), 'Reconnecting');
  assert.equal(t(connectionLabelKey('online')), 'Online');
  assert.equal(transportLabel('relay'), 'Relay · WS RPC');
  setLang('zh');
  assert.equal(transportLabel('direct'), '直连 · HTTP');
  setLang(null);
});

test('every new copy key exists in Chinese and English', () => {
  const keys = Object.keys(MESSAGES).filter(
    (key) => key.startsWith('mobile.details.') || key === 'mobile.topbar.menuAria',
  );
  assert.ok(keys.length >= 12, `expected the details copy, found ${keys.length} keys`);
  for (const key of keys) {
    const entry = MESSAGES[key];
    assert.ok(entry.zh.trim().length > 0, `${key} missing zh`);
    assert.ok(entry.en.trim().length > 0, `${key} missing en`);
  }
});
