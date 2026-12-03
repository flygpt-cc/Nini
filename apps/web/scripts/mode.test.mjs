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
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const { parseWindowMode, storageKeyFor, modeBadgeLabel, projectBasename } = await import(
  pathToFileURL(path.join(libDir, 'mode.ts')).href
);

const { DEFAULT_RELAY_HOST, DEFAULT_RELAY_URL, initialRelayUrl } = await import(
  pathToFileURL(path.join(libDir, 'relayDefaults.ts')).href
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
  assert.equal(modeBadgeLabel('host', ''), '本机');
  assert.equal(modeBadgeLabel('client', null), '远程');
  assert.equal(projectBasename('/Users/example/nini'), 'nini');
  assert.equal(projectBasename('C:\\code\\nini\\'), 'nini');
});

/* ------------------------------------------------------- relay defaults */

test('relay default is the shared flygpt endpoint', () => {
  assert.equal(DEFAULT_RELAY_URL, 'wss://relay.flygpt.cc');
  assert.equal(DEFAULT_RELAY_HOST, 'relay.flygpt.cc');
});

test('the relay field starts from history, else the shared default', () => {
  assert.equal(initialRelayUrl(null), DEFAULT_RELAY_URL);
  assert.equal(initialRelayUrl(undefined), DEFAULT_RELAY_URL);
  assert.equal(initialRelayUrl('   '), DEFAULT_RELAY_URL);
  assert.equal(initialRelayUrl('wss://relay.example.com'), 'wss://relay.example.com');
  // A stored self-hosted URL is kept verbatim (trimmed), never replaced.
  assert.equal(initialRelayUrl(' wss://my.relay.ts.net '), 'wss://my.relay.ts.net');
});

test('the connect page seeds the default once and never refills a cleared field', () => {
  const page = readFileSync(
    path.resolve(here, '..', 'src', 'components', 'ConnectPage.tsx'),
    'utf8',
  );
  assert.ok(page.includes('initialRelayUrl('), 'initial value comes from the tested helper');
  assert.ok(page.includes('placeholder={DEFAULT_RELAY_HOST}'));
  // The only writes after mount are the user's typing and picking a remembered
  // pairing; no effect re-applies the default, so clearing the field stays
  // cleared until submit validates it.
  const writers = [...page.matchAll(/setRelayUrl\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.ok(writers.includes('event.target.value'), 'typing still updates the field');
  for (const writer of writers) {
    assert.ok(
      ['event.target.value', 'entry.relayUrl'].includes(writer),
      `unexpected setRelayUrl argument: ${writer}`,
    );
  }
  assert.equal(
    writers.some((writer) => writer.includes('initialRelayUrl') || writer.includes('DEFAULT')),
    false,
    'nothing re-seeds the field after mount',
  );
});

test('the connection module re-exports the shared default instead of a blank', () => {
  const source = readFileSync(path.join(libDir, 'connection.ts'), 'utf8');
  assert.ok(
    source.includes("export { DEFAULT_RELAY_HOST, DEFAULT_RELAY_URL } from './relayDefaults'"),
  );
  assert.equal(/DEFAULT_RELAY_URL\s*=\s*''/.test(source), false);
});
