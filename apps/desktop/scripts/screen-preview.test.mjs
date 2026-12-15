#!/usr/bin/env node
/**
 * T365 — desktop screen preview window contract (static + copy checks).
 *
 *   node apps/desktop/scripts/screen-preview.test.mjs
 *
 * No Tauri build or screen access: this pins the parts a regression would
 * silently break — the window reads only last.png through the two IPC
 * commands, the page has a pause control that stops polling, and the tray /
 * copy entries exist in both languages.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'src-tauri', 'src');
const html = readFileSync(join(src, 'screen_ui.html'), 'utf8');
const rust = readFileSync(join(src, 'screen.rs'), 'utf8');
const windows = readFileSync(join(src, 'windows.rs'), 'utf8');
const tray = readFileSync(join(src, 'tray.rs'), 'utf8');
const copy = readFileSync(join(src, 'copy.rs'), 'utf8');

assert.match(rust, /computer-use/);
assert.match(rust, /last\.png/);
assert.match(rust, /pub fn nini_desktop_screen_state/);
assert.match(rust, /pub fn nini_desktop_screen_image/);
assert.match(rust, /SCREEN_IMAGE_CAP/);
assert.match(rust, /not a PNG/);
assert.doesNotMatch(rust.split('#[cfg(test)]')[0], /std::fs::write|std::fs::remove_file/);

assert.match(windows, /SCREEN_LABEL/);
assert.match(windows, /screen_ui\.html/);
assert.match(windows, /open_screen_window/);
assert.match(windows, /"\/screen\.html"/);
assert.match(tray, /"screen-preview"/);
assert.match(tray, /open_screen_window\(app\)/);

for (const key of ['tray.screen', 'title.screen', 'error.openScreen']) {
  const row = copy.split('\n').find((line) => line.includes(`key: "${key}"`));
  assert.ok(row, `copy missing ${key}`);
  assert.match(row, /zh: "[^"]+"/, `${key} zh`);
  assert.match(row, /en: "[^"]+"/, `${key} en`);
  const en = row.match(/en: "([^"]+)"/)[1];
  assert.ok(!/[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff]/.test(en), `${key} EN has CJK`);
}

assert.match(html, /id="shot"/);
assert.match(html, /id="pause-btn"/);
assert.match(html, /id="refresh-btn"/);
assert.match(html, /nini_desktop_screen_state/);
assert.match(html, /nini_desktop_screen_image/);
assert.match(html, /last\.png/);
assert.match(html, /let paused = false/);
assert.match(html, /paused = !paused/);
assert.match(html, /clearInterval\(timer\)/);
assert.match(html, /setInterval\(poll, 1000\)/);
assert.match(html, /data:' \+ payload\.mime \+ ';base64,'/);
// The page never receives a path argument and never uploads the image.
assert.doesNotMatch(html, /invoke\('nini_desktop_screen_(state|image)',\s*\{/);
assert.doesNotMatch(html, /fetch\(|XMLHttpRequest/);
assert.match(html, /never uploads anything/);

console.log('[screen-preview] PASS — last.png-only IPC, pause stops polling, tray+copy wired');
