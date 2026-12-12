#!/usr/bin/env node
/**
 * Seed a booted iOS simulator with the state the 导出 UI test needs (T821).
 *
 *   node scripts/seed-export-uitest.mjs \
 *     --base-url http://127.0.0.1:4124 --token "$(cat /tmp/t821-home2/token)" \
 *     --workspace /private/tmp/t821-ws2 --slug t821-book --slug t821-fail
 *
 * XCUITest cannot type a daemon URL + token into the connect screen reliably, and
 * the creation home only lists works **this phone** opened (「最近作品」 is a local
 * shortcut list, §13.1). So the two AsyncStorage records an app would have written
 * itself — the direct connection and the recent works — are written straight into
 * the simulator's container before launch:
 *
 *   nini.connection.v1       `{ mode: 'direct', baseUrl, token }`
 *   nini.creation.recent.1   `[{ slug, workspace, title, form, units, chaptersDone, … }]`
 *
 * `uitests/NiniUITests.swift` guards its export tests on `NINI_EXPORT_UITEST=1`
 * and skips without them, so the default smoke run never depends on this seed.
 * Nothing here is a product path; it exists so the screenshots are reproducible
 * instead of hand-poked.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const BUNDLE_ID = 'cc.flygpt.nini';
const CONNECTION_KEY = 'nini.connection.v1';
const RECENT_KEY = 'nini.creation.recent.1';

function arg(name, fallback = null) {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

function args(name) {
  const out = [];
  process.argv.forEach((value, index) => {
    if (value === `--${name}` && process.argv[index + 1]) out.push(process.argv[index + 1]);
  });
  return out;
}

const baseUrl = arg('base-url');
const token = arg('token');
const workspace = arg('workspace');
const slugs = args('slug');
const udid = arg('udid') || bootedSimulator();

if (!baseUrl || !token || !workspace || slugs.length === 0) {
  console.error(
    'usage: node scripts/seed-export-uitest.mjs --base-url <url> --token <token> --workspace <abs path> --slug <slug> [--slug <slug>] [--udid <id>]',
  );
  process.exit(2);
}

function bootedSimulator() {
  const raw = execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], {
    encoding: 'utf8',
  });
  const devices = Object.values(JSON.parse(raw).devices).flat();
  const first = devices.find((device) => device.state === 'Booted');
  if (!first) {
    console.error('no booted simulator; boot one first or pass --udid');
    process.exit(2);
  }
  return first.udid;
}

function appContainer(id) {
  return execFileSync('xcrun', ['simctl', 'get_app_container', id, BUNDLE_ID, 'data'], {
    encoding: 'utf8',
  }).trim();
}

const container = appContainer(udid);
const manifestPath = path.join(
  container,
  'Library/Application Support',
  BUNDLE_ID,
  'RCTAsyncLocalStorage_V1',
  'manifest.json',
);

let manifest = {};
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
} catch {
  // A fresh install has no manifest yet: the app creates it on first write.
  manifest = {};
}

const now = new Date().toISOString();
manifest[CONNECTION_KEY] = JSON.stringify({ mode: 'direct', baseUrl, token });
manifest[RECENT_KEY] = JSON.stringify(
  slugs.map((slug) => ({
    slug,
    workspace,
    title: slug === 't821-fail' ? '断章' : '雨夜书店',
    form: 'novel',
    units: slug === 't821-fail' ? 6 : 30,
    chaptersDone: slug === 't821-fail' ? 6 : 30,
    tokens: 5400,
    updatedAt: now,
  })),
);

writeFileSync(manifestPath, JSON.stringify(manifest));
console.log(`[seed] ${udid} ← ${path.relative(container, manifestPath)}`);
console.log(`[seed] connection ${baseUrl} · recents ${slugs.join(', ')}`);
