#!/usr/bin/env node
/**
 * C100-009 — classic-100 SPA build artifacts (`apps/web/public/games/classic/`).
 *
 *   node apps/web/scripts/classic-games-build.test.mjs
 *   pnpm -C apps/web run build:classic   # regenerate the artifacts first
 *
 * Pins:
 *   1. index.html, app.js, app.css, manifest.json exist; the html loads the
 *      local app.js/app.css as a module and nothing remote;
 *   2. the manifest matches the files on disk (raw + gzip bytes);
 *   3. per-game chunk < 8KB gzip (the game's own spec only — shared code lives
 *      in app.js), and the whole artifact < 500KB gzip;
 *   4. single writer: no bundle mentions `localStorage` / `nini.classic.`;
 *   5. zero network: no `fetch(`, `XMLHttpRequest`, `eval(`, no remote import;
 *   6. every registered game in `GAMES` has an on-demand chunk (the loader map
 *      and the catalog cannot drift apart).
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../public/games/classic');
const OUT = 'apps/web/public/games/classic';
const GAME_GZIP_MAX = 8 * 1024;
const TOTAL_GZIP_MAX = 500 * 1024;

// Same level as the build script (level 9), so the bytes are comparable.
const gz = (buf) => gzipSync(buf, { level: 9 }).length;
// gzip bytes depend on the zlib build behind `node:zlib`: CI's Node 24 gives
// 9659 for app.js where the local toolchain (manifest.json was generated there)
// gives 9728. So the manifest's gzip figure is only comparable within a small
// slack. The raw byte count is exact (the check above) and still catches content
// drift; this keeps the gzip check meaningful without pinning a zlib version.
const gzipSlack = (expected) => Math.max(64, Math.round(expected * 0.03));
const assertGzipMatches = (label, expected, buf) => {
  const actual = gz(buf);
  const slack = gzipSlack(expected);
  assert.ok(
    Math.abs(actual - expected) <= slack,
    `${label}: manifest gzip ${expected} vs ${actual} recomputed on this node (slack ±${slack})`,
  );
};
const read = (rel) => readFileSync(path.join(root, rel));
const manifest = () => JSON.parse(read('manifest.json').toString('utf8'));

const jsFiles = () => {
  const out = ['app.js'];
  const chunks = path.join(root, 'chunks');
  if (existsSync(chunks)) {
    for (const name of readdirSync(chunks))
      if (name.endsWith('.js')) out.push(path.join('chunks', name));
  }
  return out;
};

test('the SPA artifact exists and the html loads the local module + stylesheet', () => {
  for (const rel of ['index.html', 'app.js', 'app.css', 'manifest.json']) {
    assert.ok(
      existsSync(path.join(root, rel)),
      `${OUT}/${rel} must exist — run: pnpm -C apps/web run build:classic`,
    );
  }
  const html = read('index.html').toString('utf8');
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\.\/app\.css" \/>/);
  assert.match(html, /<canvas id="board"/);
  assert.match(html, /name="viewport"/);
  // No remote script/style/font: the SPA is offline-first.
  assert.equal(
    /<(script|link|img|iframe)[^>]+(src|href)="(https?:)?\/\//i.test(html),
    false,
    'no remote subresource',
  );
  assert.equal(
    /@import\s+url|url\(\s*['"]?https?:/i.test(read('app.css').toString('utf8')),
    false,
    'no remote css import',
  );
});

test('manifest.json reports the files that are actually on disk (raw and gzip bytes)', () => {
  const m = manifest();
  assert.equal(m.entry, 'app.js');
  assert.equal(m.html, 'index.html');
  assert.equal(m.css, 'app.css');
  assert.ok(Array.isArray(m.files) && m.files.length >= 4);
  // The report does not list itself: its own byte count would be self-referential.
  assert.equal(
    m.files.some((f) => f.file === 'manifest.json'),
    false,
    'manifest.json must not list itself',
  );
  const onDisk = new Set([
    'app.js',
    'app.css',
    'index.html',
    ...jsFiles().filter((f) => f !== 'app.js'),
  ]);
  for (const entry of m.files) {
    const file = path.join(root, entry.file);
    assert.ok(existsSync(file), `manifest lists ${entry.file} which is missing`);
    const buf = readFileSync(file);
    assert.equal(entry.bytes, statSync(file).size, `${entry.file} raw bytes`);
    assertGzipMatches(`${entry.file} gzip bytes`, entry.gzip, buf);
    onDisk.delete(entry.file);
  }
  assert.deepEqual([...onDisk], [], 'every built js/css/html file is listed in the manifest');
});

test('size budget: each game chunk is < 8KB gzip and the whole artifact is < 500KB gzip', () => {
  const m = manifest();
  const ids = Object.keys(m.games);
  assert.ok(ids.length >= 1, 'at least one game is built');
  for (const id of ids) {
    const g = m.games[id];
    assert.ok(
      g.file.startsWith('chunks/'),
      `${id}: the game is its own on-demand chunk (${g.file})`,
    );
    const buf = read(g.file);
    assertGzipMatches(`${id}: manifest gzip matches the file`, g.gzip, buf);
    assert.ok(
      g.gzip < GAME_GZIP_MAX,
      `${id}: ${g.gzip} bytes gzip >= ${GAME_GZIP_MAX} (the GameSpec module budget)`,
    );
  }
  const total = m.files.reduce((n, f) => n + f.gzip, 0);
  assert.ok(total < TOTAL_GZIP_MAX, `whole artifact ${total} bytes gzip >= ${TOTAL_GZIP_MAX}`);
});

test('single writer: no bundle writes storage (no localStorage, no nini.classic.)', () => {
  for (const rel of jsFiles()) {
    const text = read(rel).toString('utf8');
    for (const token of ['localStorage', 'sessionStorage', 'indexedDB', 'nini.classic.']) {
      assert.equal(
        text.includes(token),
        false,
        `${rel} must not mention ${token} — the host is the single writer`,
      );
    }
  }
});

test('zero network: no fetch / XMLHttpRequest / eval / remote import in any bundle', () => {
  for (const rel of jsFiles()) {
    const text = read(rel).toString('utf8');
    for (const token of [
      'fetch(',
      'XMLHttpRequest',
      'WebSocket(',
      'eval(',
      'new Function(',
      'document.cookie',
    ]) {
      assert.equal(text.includes(token), false, `${rel} must not contain ${token}`);
    }
    // Every module specifier is relative and local.
    const specs = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.match(spec, /^(\.\/|\.\.\/)/, `${rel}: external import ${spec}`);
    }
  }
});

test('every registered game has an on-demand chunk (catalog and loader map agree)', async () => {
  const { GAMES } = await import('../../../packages/nini-classic-games/src/games/index.ts');
  const m = manifest();
  for (const spec of GAMES) {
    const id = spec.meta.id;
    assert.ok(
      m.games[id],
      `no built chunk for registered game ${id} — run: pnpm -C apps/web run build:classic`,
    );
    assert.match(
      m.games[id].file,
      new RegExp(`^chunks/${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[A-Za-z0-9_-]+\\.js$`),
    );
  }
  assert.deepEqual(
    Object.keys(m.games).sort(),
    GAMES.map((g) => g.meta.id).sort(),
    'no chunk for an unregistered game',
  );
  // The entry actually asks for those chunks lazily (a dynamic import, not a static one).
  const entry = read('app.js').toString('utf8');
  for (const id of Object.keys(m.games)) {
    assert.ok(entry.includes(`./chunks/${id}-`), `app.js must load the ${id} chunk on demand`);
  }
});
