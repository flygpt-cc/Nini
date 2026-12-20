#!/usr/bin/env node
/**
 * Console router basename (T1345) — production mounts the console at `/console`,
 * while desktop Tauri (`index.html?mode=host`) and the local dev/E2E server stay
 * at `/`. `consoleBasename()` is the single pure decision; App.tsx wires it into
 * BrowserRouter so internal routes (`/connect`, `/settings`, `/insights`,
 * `/search`) become `/console/...` without touching the desktop entry.
 *
 *   node apps/web/scripts/console-base.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const srcDir = path.join(webDir, 'src');

const build = await compileForNode([path.join(srcDir, 'lib/consoleBase.ts')], 'nini-console-base-');
const { CONSOLE_BASE, consoleBasename } = await build.load('lib/consoleBase.js');

test.after(() => build.cleanup());

test('root paths (desktop index.html, dev server, legacy E2E) keep an empty basename', () => {
  assert.equal(CONSOLE_BASE, '/console');
  assert.equal(consoleBasename('/'), '');
  assert.equal(consoleBasename('/index.html'), '');
  assert.equal(consoleBasename('/connect'), '');
  assert.equal(consoleBasename('/settings'), '');
  assert.equal(consoleBasename('/insights'), '');
  assert.equal(consoleBasename('/search'), '');
});

test('paths outside /console (prefix lookalikes) do not select the base', () => {
  assert.equal(consoleBasename('/consolefoo'), '');
  assert.equal(consoleBasename('/console-legacy'), '');
  assert.equal(consoleBasename('/assets/index.js'), '');
  assert.equal(consoleBasename(''), '');
});

test('/console and /console/* select basename /console', () => {
  assert.equal(consoleBasename('/console'), '/console');
  assert.equal(consoleBasename('/console/'), '/console');
  assert.equal(consoleBasename('/console/connect'), '/console');
  assert.equal(consoleBasename('/console/insights'), '/console');
  assert.equal(consoleBasename('/console/settings'), '/console');
  assert.equal(consoleBasename('/console/search'), '/console');
  assert.equal(consoleBasename('/console/settings/'), '/console');
});

test('App.tsx wires consoleBasename(pathname) into BrowserRouter', () => {
  const app = readFileSync(path.join(srcDir, 'App.tsx'), 'utf8');
  assert.match(app, /import \{ consoleBasename \} from '\.\/lib\/consoleBase';/);
  assert.match(app, /<BrowserRouter basename=\{consoleBasename\(window\.location\.pathname\)\}>/);
});
