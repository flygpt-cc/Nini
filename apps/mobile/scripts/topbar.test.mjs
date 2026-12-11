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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  TOPBAR_CONTROL_SIZE,
  TOPBAR_CONTROL_MIN,
  TOPBAR_CONTROL_MAX,
  TOPBAR_MACHINE_CAP_WIDE,
  middleEllipsis,
  composeMachineChip,
  machineCharsFor,
  topBarLayout,
} = await import(pathToFileURL(path.join(outDir, 'layout', 'topbar.js')).href);

const { detailsModel, connectionLabelKey, transportLabel, shortModelLabel } = await import(
  pathToFileURL(path.join(outDir, 'layout', 'details.js')).href
);

const { setLang, t, MESSAGES } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

// ------------------------------------------------------------- top bar

test('phone (< 700) keeps one 50pt row: no transport, no server', () => {
  for (const width of [320, 375, 390, 430, 699]) {
    const layout = topBarLayout(width);
    assert.equal(layout.compact, true, `width ${width} should be compact`);
    assert.equal(layout.height, TOPBAR_COMPACT_HEIGHT);
    assert.ok(layout.height >= 48 && layout.height <= 52, 'row height must be 48–52pt');
    assert.equal(layout.showTransport, false, `transport badge must be hidden at ${width}`);
    assert.equal(layout.showServer, false, `server subtitle must be hidden at ${width}`);
    // T658: appearance left the bar entirely — theme lives in Settings.
    assert.equal(layout.showTheme, undefined, 'no appearance button on any width');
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
    // ⋯ + ⚙ stay in the row; appearance lives in Settings (T658).
    assert.equal(layout.showTheme, undefined);
  }
});

test('the model chip + ⋯ never overflow: 320 / 375 / 390 / 430 all fit', () => {
  for (const width of [320, 375, 390, 430]) {
    const layout = topBarLayout(width);
    assert.ok(layout.chipMaxWidth >= TOPBAR_CHIP_MIN, `chip floor broken at ${width}`);
    assert.ok(layout.usedWidth <= width, `row overflows at ${width}pt: used ${layout.usedWidth}pt`);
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

// --------------------------------------------------- machine chip (address book)

test('phone top bar: 中继 · <machine> at 390/430, dropped at 320 (lives in ⋯)', () => {
  // 320 has no room for a machine chip next to the model chip: hide it.
  const se = topBarLayout(320);
  assert.equal(se.showMachine, false);
  assert.equal(se.machineMaxWidth, 0);
  assert.equal(se.machineChars, 0);
  assert.ok(se.chipMaxWidth >= TOPBAR_CHIP_MIN);
  assert.ok(se.usedWidth <= 320);

  // 390 (iPhone 14/15) and 430 (Pro Max) both show a machine chip.
  const p390 = topBarLayout(390);
  assert.equal(p390.showMachine, true);
  assert.equal(p390.machineMaxWidth, 117);
  assert.equal(p390.machineChars, machineCharsFor(117));
  assert.ok(p390.usedWidth <= 390);

  const p430 = topBarLayout(430);
  assert.equal(p430.showMachine, true);
  assert.equal(p430.machineMaxWidth, 120);
  assert.ok(p430.usedWidth <= 430);
});

test('top bar machine width is pinned at every required width', () => {
  const expected = [
    [320, false, 0],
    [390, true, 117],
    [430, true, 120],
    [700, true, 200],
    [834, true, 200],
  ];
  for (const [width, show, machineWidth] of expected) {
    const layout = topBarLayout(width);
    assert.equal(layout.showMachine, show, `showMachine at ${width}`);
    assert.equal(layout.machineMaxWidth, machineWidth, `machineMaxWidth at ${width}`);
    assert.equal(layout.machineChars, show ? machineCharsFor(machineWidth) : 0);
    assert.ok(layout.usedWidth <= width, `usedWidth ${layout.usedWidth} > ${width}`);
  }
});

test('iPad top bar: machine + model protected, server truncates first, 52pt', () => {
  for (const width of [700, 834]) {
    const layout = topBarLayout(width);
    assert.equal(layout.compact, false);
    assert.equal(layout.height, TOPBAR_REGULAR_HEIGHT);
    assert.equal(layout.showMachine, true);
    assert.equal(layout.showServer, true);
    assert.equal(layout.showTheme, undefined);
    assert.ok(layout.machineMaxWidth <= TOPBAR_MACHINE_CAP_WIDE);
    assert.ok(
      layout.serverMaxWidth <= layout.machineMaxWidth,
      `server must yield first at ${width}`,
    );
    assert.ok(layout.chipMaxWidth >= TOPBAR_CHIP_MIN);
    assert.ok(layout.usedWidth <= width, `iPad row overflows at ${width}`);
  }
  // Wider window: the server subtitle grows before the machine shrinks.
  assert.ok(topBarLayout(834).serverMaxWidth >= topBarLayout(700).serverMaxWidth);
  assert.equal(topBarLayout(834).machineMaxWidth, topBarLayout(700).machineMaxWidth);
  assert.equal(topBarLayout(700).machineMaxWidth, 200);
  assert.equal(topBarLayout(700).serverMaxWidth, 159);
  assert.equal(topBarLayout(834).serverMaxWidth, 200);
});

test('the machine chip truncates in the middle, never wrapping', () => {
  // Deterministic middle ellipsis (head…tail).
  assert.equal(middleEllipsis('abcdefghijklmnopqrstuvwxyz', 10), 'abcde\u2026wxyz');
  assert.equal(middleEllipsis('Studio', 16), 'Studio');
  assert.equal(middleEllipsis('ab', 1), '\u2026');

  const long = '中继 · macdemacbook-air-5-ml3l0e';
  const shown = middleEllipsis(long, 16);
  assert.ok(shown.includes('\u2026'), 'a long machine name must be middle-ellipsized');
  assert.ok(shown.length <= 16, 'must respect the char budget');
  assert.ok(long.startsWith(shown.slice(0, shown.indexOf('\u2026'))));
  assert.ok(long.endsWith(shown.slice(shown.indexOf('\u2026') + 1)));

  // The chip keeps the `中继 · ` prefix and truncates only the machine name.
  assert.equal(composeMachineChip('Relay · ', 'MacBook Air', 16), 'Relay · MacB\u2026Air');
  assert.equal(
    composeMachineChip('\u4e2d\u7ee7 \u00b7 ', 'MacBook Air', 16),
    '\u4e2d\u7ee7 \u00b7 MacBook Air',
  );
  assert.equal(composeMachineChip('Relay · ', 'Studio', 16), 'Relay · Studio');
  assert.equal(composeMachineChip('Relay · ', 'MacBook Air', 0), '');
});

test('every top-bar text is single-line and every chip is 28–30pt', () => {
  assert.ok(TOPBAR_CONTROL_SIZE >= TOPBAR_CONTROL_MIN);
  assert.ok(TOPBAR_CONTROL_SIZE <= TOPBAR_CONTROL_MAX);

  // Static check: no `<Text` in the top bar may omit `numberOfLines={1}` —
  // this fails the build if a later edit reintroduces a wrapping label.
  const source = readFileSync(path.join(appRoot, 'src/components/ConnectionBar.tsx'), 'utf8');
  const textTags = source.match(/<Text\b[^>]*>/g) ?? [];
  // The model chip moved to the composer's context strip, so the bar itself
  // now has six text slots (status, machine, transport, server, theme, ⋯).
  assert.ok(textTags.length >= 6, `expected the top-bar text slots, found ${textTags.length}`);
  for (const tag of textTags) {
    assert.ok(tag.includes('numberOfLines={1}'), `top-bar text must be single-line: ${tag}`);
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
