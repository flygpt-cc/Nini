#!/usr/bin/env node
/**
 * Files / terminal live on the *session*, not on the session list.
 *
 *   node apps/mobile/scripts/chat-tools.test.mjs
 *
 * Pins the split the user asked for (2026-12-03):
 *
 *   src/layout/chat-tools.ts   — no session → no tabs at all; with a session →
 *                                 exactly `文件` / `终端`, on one callback
 *   src/screens/SessionsScreen — header is `Sessions` + `+ New`; no files /
 *                                 terminal buttons or props left behind
 *   src/screens/ChatScreen     — header renders those two tabs and both call
 *                                 the same `onOpenTool(tool)`
 *   App.tsx                    — one `openTool` route for header, `/files` ·
 *                                 `/terminal`, palette and iPad rail; back goes
 *                                 to the chat that opened the tool
 *
 * Pure + static: no device, no Jest, no renderer dependency.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-chat-tools-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/layout/chat-tools.ts'),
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

const { chatToolTabs } = await import(
  pathToFileURL(path.join(outDir, 'layout', 'chat-tools.js')).href
);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/* ------------------------------------------------------------- pure model */

test('no session: the header has no file / media / terminal context', () => {
  assert.deepEqual(chatToolTabs(false), []);
});

test('with a session: 文件 + 媒体 + 终端, in that order, labelled and identified', () => {
  const tabs = chatToolTabs(true);
  assert.deepEqual(
    tabs.map((tab) => tab.tool),
    ['files', 'media', 'terminal'],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.labelKey),
    ['files.title', 'media.title', 'terminal.title'],
  );
  assert.deepEqual(
    tabs.map((tab) => tab.testID),
    ['chat-files', 'chat-media', 'chat-terminal'],
  );
  // All tabs go through the same callback shape — no per-tool prop pair.
  assert.equal(new Set(tabs.map((tab) => tab.tool)).size, 3);
  assert.ok(tabs.every((tab) => typeof tab.glyph === 'string' && tab.glyph.length > 0));
});

/* ----------------------------------------------------- session list header */

test('SessionsScreen header no longer carries files / terminal', () => {
  const screen = source('src/screens/SessionsScreen.tsx');

  for (const needle of [
    'onOpenFiles',
    'onOpenTerminal',
    'sessions-files',
    'sessions-terminal',
    "t('files.title')",
    "t('terminal.title')",
    '▤',
    '>_',
  ]) {
    assert.equal(screen.includes(needle), false, `SessionsScreen must not contain ${needle}`);
  }

  // What is left is the title + the new-session button (palette chip optional).
  assert.ok(screen.includes("t('session.title')"), 'the header still shows `Sessions`');
  assert.ok(screen.includes("t('mobile.sessions.new')"), 'the header still shows `+ New`');
});

test('the iPad sidebar drops its copy too: no session, no tools', () => {
  const sidebar = source('src/components/SessionsSidebar.tsx');

  for (const needle of [
    'sidebar-files',
    'sidebar-terminal',
    'onOpenFiles',
    'onOpenTerminal',
    "t('files.title')",
    "t('terminal.title')",
    '▤',
    '>_',
  ]) {
    assert.equal(sidebar.includes(needle), false, `SessionsSidebar must not contain ${needle}`);
  }
  // Palette stays as the keyboard / no-session escape hatch (unchanged).
  assert.ok(sidebar.includes("t('mobile.sidebar.palette')"));
});

test('the ⋯ details sheet never grows a second files / terminal entry', () => {
  const sheet = source('src/components/DetailsSheet.tsx');
  for (const needle of ["t('files.title')", "t('terminal.title')", 'onOpenFiles', 'onOpenTool']) {
    assert.equal(sheet.includes(needle), false, `DetailsSheet must not contain ${needle}`);
  }
});

/* ------------------------------------------------------------ chat header */

test('ChatScreen renders both tabs from the shared model, with one callback', () => {
  const screen = source('src/screens/ChatScreen.tsx');

  assert.ok(screen.includes('import { chatToolTabs, type ChatTool }'), 'uses the shared model');
  assert.ok(screen.includes('chatToolTabs(session !== null)'), 'tabs only when a session exists');
  assert.ok(screen.includes('testID={tab.testID}'), 'stable ids for the two buttons');
  assert.ok(
    screen.includes('onPress={() => onOpenTool?.(tab.tool)}'),
    'both buttons call the same onOpenTool(tool)',
  );
  assert.ok(screen.includes("onOpenTool?.('files')"), '/files command uses the same route');
  assert.ok(screen.includes("onOpenTool?.('terminal')"), '/terminal command uses the same route');
  assert.ok(screen.includes("onOpenTool?.(tab.tool)"), 'the media tab reuses the same callback');
  assert.equal(screen.includes('onOpenFiles'), false, 'no second files entry point');
  assert.ok(screen.includes('styles.header'), 'tabs live in the chat title header');
});

/* -------------------------------------------------------------- shell wiring */

test('App: one openTool route, returning to the chat that opened the tool', () => {
  const app = source('App.tsx');

  assert.ok(app.includes('import type { ChatTool }'), 'the shell uses the shared tool type');
  assert.ok(app.includes('const openTool = useCallback'), 'one navigation helper for both tools');
  assert.ok(app.includes("current.name === 'chat'"), 'remembers the origin chat');
  assert.ok(app.includes('backTo'), 'files / terminal carry a return target');
  assert.ok(app.includes('<FilesScreen onBack={() => setScreen(screen.backTo)} />'));
  assert.ok(app.includes('<TerminalScreen onBack={() => setScreen(screen.backTo)} />'));
  assert.ok(app.includes('<MediaScreen'), 'the media tool renders the media screen');
  assert.ok(app.includes('onOpenTool={openTool}'), 'chat header is wired to it');
  assert.ok(app.includes("openTool('files')"), 'palette / rail use it too');
  assert.ok(app.includes("openTool('terminal')"), 'palette / rail use it too');
  assert.equal(
    app.includes('onOpenFiles={() => setScreen({ name'),
    false,
    'no ad-hoc files navigation left',
  );
});
