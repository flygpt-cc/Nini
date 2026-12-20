#!/usr/bin/env node
/**
 * T1338 — desktop NGE host glue contract (static checks, no Tauri build needed).
 *
 *   node apps/desktop/scripts/nge-host.test.mjs
 *
 * Pins what the desktop shell adds for NGE v3: two IPC commands registered in
 * `invoke_handler`, read-only status from the shared install state, validated
 * launch (packId/mode/roomCode, never a renderer path), and the
 * `nini.hostbridge/1` host.hello shape.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'src-tauri', 'src');
const nge = readFileSync(join(src, 'nge.rs'), 'utf8');
const main = readFileSync(join(src, 'main.rs'), 'utf8');
const nonTest = nge.split('#[cfg(test)]')[0];

// module wired + commands registered
assert.match(main, /^mod nge;$/m);
assert.match(main, /nge::nini_desktop_nge_status,/);
assert.match(main, /nge::nini_desktop_nge_launch,/);
assert.match(nge, /pub fn nini_desktop_nge_status\(\) -> Value/);
assert.match(nge, /pub fn nini_desktop_nge_launch\(/);

// launch arguments come from validated ids, never from a renderer path
const launchSignature =
  /pub fn nini_desktop_nge_launch\(([\s\S]*?)\) -> Result<Value, String>/.exec(nonTest);
assert.ok(launchSignature, 'nini_desktop_nge_launch signature not found');
assert.match(launchSignature[1], /pack_id: String/);
assert.match(launchSignature[1], /mode: Option<String>/);
assert.match(launchSignature[1], /room_code: Option<String>/);
assert.equal(
  /PathBuf|Path\b/.test(launchSignature[1]),
  false,
  'launch must not take a path argument',
);

// validation mirrors nini.hostbridge/1
assert.match(nonTest, /const PACK_ID_MAX: usize = 64;/);
assert.match(nonTest, /const MODES: \[&str; 3\] = \["play", "room", "spectate"\];/);
assert.match(nonTest, /fn valid_room_code\(code: &str\) -> bool/);
assert.match(nonTest, /"room mode needs a 6-digit roomCode"/);
assert.match(nonTest, /Component::ParentDir/, 'state payload paths must reject ..');
assert.match(nonTest, /"nini\.hostbridge\/1"/);
assert.match(nonTest, /"host": "desktop"/);
assert.match(nonTest, /"platform": "desktop"/);

// read-only: the host reads state.json and checks payload/runtime files only
assert.doesNotMatch(nonTest, /std::fs::write|fs::remove_file|fs::remove_dir/);
assert.match(nonTest, /state\.json/);
assert.match(nonTest, /nini-game-runtime/);
assert.match(nonTest, /NINI_NGE_RUNTIME/);
assert.match(nonTest, /NINI_NGE_HOME/);
assert.match(nonTest, /--pack/);
assert.match(nonTest, /--mode/);
assert.match(nonTest, /--bridge/);
// honest failure when the Godot runtime is missing
assert.match(nonTest, /NGE 运行时未安装/);

console.log(
  '[nge-host] PASS — status/launch commands registered, packId validated, no path from renderer',
);
