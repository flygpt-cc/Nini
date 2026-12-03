#!/usr/bin/env node
/**
 * Desktop window-role copy/plumbing (no browser, no bundler).
 *
 *   node apps/web/scripts/mode.test.mjs
 *
 * Pins the pure part of `docs/DESKTOP-MODES.md`:
 *   1. `?mode=host|client` is accepted, the Tauri bootstrap is the fallback and
 *      an unknown value does not masquerade as a role;
 *   2. host and client windows never share a `localStorage` record (a client
 *      must not inherit the local token);
 *   3. the badge says `本机 · <project>` / `远程 · <machine>`.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const { parseWindowMode, storageKeyFor, modeBadgeLabel, projectBasename } = await import(
  pathToFileURL(path.join(libDir, 'mode.ts')).href
);

test('url ?mode wins over the bootstrap', () => {
  assert.equal(parseWindowMode('?mode=client', 'host'), 'client');
  assert.equal(parseWindowMode('?mode=host', 'client'), 'host');
});

test('bootstrap is the fallback when the URL has no mode', () => {
  assert.equal(parseWindowMode('', 'client'), 'client');
  assert.equal(parseWindowMode('?mock=1', 'host'), 'host');
  assert.equal(parseWindowMode('?lang=en', undefined), null);
});

test('unknown values are ignored instead of guessing a role', () => {
  assert.equal(parseWindowMode('?mode=remote'), null);
  assert.equal(parseWindowMode('?mode=remote', 'bogus'), null);
  assert.equal(parseWindowMode('?mode=host', undefined), 'host');
});

test('host and client records are separate storage keys', () => {
  assert.notEqual(storageKeyFor('host'), storageKeyFor('client'));
  assert.equal(storageKeyFor('host'), 'nini.web.connection');
  assert.equal(storageKeyFor('client'), 'nini.web.connection.client');
  // A browser (no mode) keeps the legacy host key.
  assert.equal(storageKeyFor(null), 'nini.web.connection');
});

test('badge labels carry the role and the target', () => {
  assert.equal(modeBadgeLabel('host', 'nini'), '本机 · nini');
  assert.equal(modeBadgeLabel('client', 'mac-mini'), '远程 · mac-mini');
  assert.equal(modeBadgeLabel('host', ''), '本机 · 本机');
  assert.equal(modeBadgeLabel('client', null), '远程 · 远程');
  assert.equal(projectBasename('/Users/example/nini'), 'nini');
  assert.equal(projectBasename('C:\\code\\nini\\'), 'nini');
});
