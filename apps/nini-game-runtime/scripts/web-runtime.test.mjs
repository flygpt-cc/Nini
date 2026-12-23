#!/usr/bin/env node
/**
 * T1342 — static checks for the NGE Web runtime wiring (no browser, no Godot).
 *
 *   node apps/nini-game-runtime/scripts/web-runtime.test.mjs
 *
 * Pins what the Web export depends on so a refactor cannot silently drop it:
 *   1. bridge.gd `attach_web()` filters parent frames by `ev.source` + origin
 *      (`?origin=` override, else `location.origin`, else `*`) and targets that
 *      origin instead of a hard-coded `'*'`;
 *   2. main.gd reads `?pack=&mode=&room=&origin=` via URLSearchParams on Web
 *      and starts either a pack id (installed/builtin) or a pack directory;
 *   3. scripts/build-web-runtime.sh is executable, syntax-valid, checks
 *      godot/template/project and runs `--export-release "Web"`;
 *   4. `build/` is gitignored and the Web preset ships builtin_packs;
 *   5. scripts/deploy-nge-web.sh is executable, syntax-valid and has the
 *      documented defaults (host / root override via env, backup + rollback);
 *   6. README documents query params, `VITE_NGE_WEB_BASE` and deployment.
 *
 * It does NOT claim the project was exported or ran in a browser — that is
 * `scripts/build-web-runtime.sh` + the browser capture in the T1342 report.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadContract } from '../../../packages/nini-game-cli/src/contract.mjs';
import { constLiterals, parseGodotConfig, presetList } from './lib/godot-project.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');
const repoRoot = path.resolve(runtimeRoot, '..', '..');
const contract = loadContract();

const read = (relative) => readFileSync(path.join(runtimeRoot, relative), 'utf8');
const exists = (file) => {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
};

test('bridge.gd attach_web validates parent source + origin and targets that origin', () => {
  const bridge = read('src/nge/bridge.gd');
  for (const marker of [
    'func attach_web(origin_override: String = "")',
    'func valid_origin(',
    'func _resolve_web_parent_origin(',
    'func parent_origin(',
    'window.location.origin',
    "window.addEventListener('message'",
    'ev.source !== window.parent',
    "allowedOrigin !== '*'",
    'origin !== allowedOrigin',
    'window.parent !== window',
    'JSON.stringify(_web_parent_origin)',
    'create_callback(_on_web_message)',
  ]) {
    assert.ok(bridge.includes(marker), `bridge.gd missing ${marker}`);
  }
  // no leftover hard-coded '*' target in the postMessage call
  assert.equal(
    /window\.parent\.postMessage\([^;]*'\*'/.test(bridge),
    false,
    'send() must not post with a hard-coded wildcard target origin',
  );
  // every host/runtime type is still covered (existing test asserts this too)
  for (const type of [...contract.HOST_TO_RUNTIME_TYPES, ...contract.RUNTIME_TO_HOST_TYPES]) {
    assert.ok(bridge.includes(`"${type}"`), `bridge.gd does not mention ${type}`);
  }
  const constants = constLiterals(read('src/nge/constants.gd'));
  assert.equal(constants.BRIDGE_PROTOCOL, contract.BRIDGE_VERSION);
  assert.equal(constants.BRIDGE_PROTOCOL, 'nini.hostbridge/1');
  assert.equal(constants.BRIDGE_ALL_CAPABILITIES, contract.BRIDGE_ALL_CAPABILITIES);
});

test('main.gd reads Web URL query params and starts pack id or pack directory', () => {
  const main = read('src/main.gd');
  for (const marker of [
    'func _parse_web_query(',
    'func _read_web_query(',
    'func _is_pack_path(',
    'new URLSearchParams(window.location.search)',
    "p.get('pack')",
    "p.get('mode')",
    "p.get('room')",
    "p.get('origin')",
    "p.get('bridge')",
    'bridge.attach_web(str(args.get("origin", "")))',
    '_start_installed_pack(target, requested_mode, requested_room)',
    'OS.has_feature("web")',
  ]) {
    assert.ok(main.includes(marker), `main.gd missing ${marker}`);
  }
  // both entry kinds still supported: `?pack=com.nini.demo.blocks` and
  // `?pack=res://builtin_packs/com.nini.demo.blocks` (`--pack <dir>` unchanged)
  assert.match(main, /static func _is_pack_path\(value: String\) -> bool:/);
  assert.ok(main.includes('res://'));
  assert.ok(main.includes('JSON.parse_string(raw)'));
  // `_parse_args` stays intact for stdin/stdio hosts
  assert.ok(main.includes('static func _parse_args(raw: PackedStringArray) -> Dictionary:'));
});

test('build-web-runtime.sh is executable, syntax-valid and exports the Web preset', () => {
  const script = path.join(runtimeRoot, 'scripts', 'build-web-runtime.sh');
  assert.ok(exists(script), 'scripts/build-web-runtime.sh is missing');
  assert.notEqual(statSync(script).mode & 0o111, 0, 'build-web-runtime.sh must be executable');
  const text = readFileSync(script, 'utf8');
  for (const marker of [
    'set -euo pipefail',
    'GODOT_BIN',
    '--export-release',
    'PRESET_NAME="Web"',
    'web_nothreads_release.zip',
    'build/web',
    '--out',
    'index.wasm',
    'index.pck',
    'builtin_packs',
    'com.nini.game.zhaoyun-rescue',
    'com.nini.game.copper-bay',
    'fonts/NotoSansSC-Zhaoyun.bin',
    // T1354: post-process the exported index.html for edge-to-edge fullscreen.
    'viewport-fit=cover',
    'maximum-scale=1.0',
    'id="nini-fullscreen"',
    'html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; overscroll-behavior: none; }',
    '#canvas { width: 100%; height: 100%; display: block; touch-action: none; }',
    'Post-processing ${INDEX_HTML}',
  ]) {
    assert.ok(text.includes(marker), `build-web-runtime.sh missing ${marker}`);
  }
  // syntax check (the same `bash -n` the push gate runs)
  execFileSync('bash', ['-n', script], { stdio: 'inherit' });

  const presets = presetList(parseGodotConfig(read('export_presets.cfg')));
  const web = presets.find((preset) => preset.platform === 'Web');
  assert.ok(web, 'export_presets.cfg has no Web preset');
  assert.equal(web.exportPath, 'build/web/index.html');
  assert.equal(web.options['variant/thread_support'], 'false');
  // Cloudflare Web Analytics: the exported page under nini.flygpt.cc/games/nge/web/
  // reports to the same site counter as the rest of nini.flygpt.cc. Godot
  // injects html/head_include verbatim into <head> of the exported index.html.
  const headInclude = web.options['html/head_include'] ?? '';
  assert.ok(
    headInclude.includes('https://static.cloudflareinsights.com/beacon.min.js'),
    'Web preset must load the Cloudflare beacon',
  );
  assert.ok(headInclude.includes('defer'), 'beacon must be deferred');
  assert.ok(
    headInclude.includes('data-cf-beacon') &&
      headInclude.includes('a90a214e0bc64ffe84a59f7c7497dccf'),
    'beacon must carry the nini.flygpt.cc site token',
  );
  const presetBlock = /\[preset\.\d+\]\s*\nname="Web"[\s\S]*?\[preset\.\d+\.options\]/.exec(
    read('export_presets.cfg'),
  );
  assert.ok(presetBlock, 'Web preset block not found');
  assert.ok(presetBlock[0].includes('export_filter="all_resources"'));
  // exclude_filter must never drop builtin_packs (except the md docs);
  // T1343 adds the raw OFL font subset through include_filter instead.
  const excludeMatch = /^exclude_filter="([^"]*)"/m.exec(presetBlock[0]);
  assert.ok(excludeMatch, 'Web preset exclude_filter not found');
  for (const pattern of excludeMatch[1].split(',')) {
    if (pattern.startsWith('builtin_packs/')) {
      assert.equal(pattern, 'builtin_packs/**/*.md', `Web preset must not exclude ${pattern}`);
    }
  }
  const includeMatch = /^include_filter="([^"]*)"/m.exec(presetBlock[0]);
  assert.equal(
    includeMatch?.[1],
    'builtin_packs/**/*.bin',
    'Web preset must include the raw OFL font bytes for FileAccess -> FontFile.data',
  );
  // T1342: OpenXR Vendors has no web.wasm32 library; shipping it in the pck
  // made Godot log "No GDExtension library found ... (web.wasm32)" on boot.
  assert.ok(
    presetBlock[0].includes('exclude_filter="builtin_packs/**/*.md,addons/**"'),
    'Web preset must exclude addons/** (OpenXR Vendors) from the pck',
  );
});

test('T1377 action game is landscape 1280x720 true side-scroller (metrics + safe-area + shared transform)', () => {
  const game = read('src/nge/action_game.gd');
  for (const marker of [
    'func _view_metrics_for(vp: Vector2) -> Dictionary:',
    'func _refresh_view(vp: Vector2 = Vector2.ZERO) -> void:',
    'func _ensure_safe_top(vp: Vector2) -> void:',
    'static func _safe_top_for(safe_css: float, css_w: float, vp: Vector2, scale_factor: float) -> float:',
    'func _width_shift() -> float:',
    'func _restart_rect() -> Rect2:',
    'func _cam_min_for_view() -> float:',
    'func _cam_x() -> float:',
    'var natural_w := vp.x / scale_factor',
    'if natural_w > _logical.x:',
    '"view_w": natural_w',
    '"offset": Vector2.ZERO',
    '_view_w = float(metrics["view_w"])',
    'draw_set_transform(_view_offset, 0.0, Vector2(_view_scale, _view_scale))',
    'return (pos - _view_offset) / _view_scale',
    'return wy - cam',
    'env(safe-area-inset-top,0px)',
    'env(safe-area-inset-left,0px)',
    'env(safe-area-inset-right,0px)',
    '_safe_top = _safe_top_for(_safe_top_css, _safe_css_w, vp, _view_scale)',
    '_safe_left = _safe_top_for(_safe_left_css, _safe_css_w, vp, _view_scale)',
    '_safe_right = _safe_top_for(_safe_right_css, _safe_css_w, vp, _view_scale)',
    'JSON.stringify({top:v,left:l,right:r,w:w})',
    'var desired := player_pos.x - _scroll_anchor * _view_w',
    'return clampf(player_pos.x / maxf(1.0, _stage_length), 0.0, 1.0)',
    'p.x <= _logical.x * 0.36 and p.y >= _logical.y * 0.45',
  ]) {
    assert.ok(game.includes(marker), `action_game.gd missing T1377 marker ${marker}`);
  }
  // The viewport-fill metrics must not use the old fixed portrait letterbox scale
  assert.equal(
    /scale_factor := minf\(vp\.x \/ _logical\.x, vp\.y \/ _logical\.y\)\n\tvar offset := \(vp - _logical \* scale_factor\) \* 0\.5\n\tdraw_set_transform/.test(
      game,
    ),
    false,
    '_draw() must use _view_metrics_for(), not the fixed letterbox transform',
  );
  // World model: horizontal x scroll (no vertical forward-scroll trigger).
  assert.ok(!game.includes('triggerY'), 'old vertical triggerY must be gone from action_game.gd');
  assert.ok(!game.includes('_cam_y()'), 'old vertical camera must be gone from action_game.gd');
  assert.ok(
    game.includes('draw_rect(Rect2(0, top, view_w, 164)'),
    'HUD band starts at _safe_top and spans the logical view width',
  );
  assert.ok(
    game.includes('Rect2(0, 0, view_w, _view_h)'),
    'overlays cover the full logical view',
  );
});

test('T1373 tank game is landscape 1280x720, procedural 3D + HUD in one shared transform', () => {
  const game = read('src/nge/tank_game.gd');
  for (const marker of [
    'class_name NgeTankGame',
    'func _view_metrics_for(vp: Vector2) -> Dictionary:',
    'var natural_w := vp.x / scale_factor',
    'if natural_w > _logical.x:',
    '"view_w": natural_w',
    'draw_set_transform(_view_offset, 0.0, Vector2(_view_scale, _view_scale))',
    'return (pos - _view_offset) / _view_scale',
    'NgeTankArt.build_world(',
    'NgeTankArt.build_tank(',
    'Camera3D.new()',
    'DirectionalLight3D.new()',
    'WorldEnvironment.new()',
    'nge_shadow_allowed',
    'CanvasLayer.new()',
    'func _draw_garage(canvas: Control) -> void:',
    'func _draw_playing(canvas: Control) -> void:',
    'func _draw_paused(canvas: Control) -> void:',
    'func _draw_result(canvas: Control) -> void:',
    'func _handle_pointer_down(viewport_pos: Vector2, index: int) -> void:',
    'func _handle_pointer_move(viewport_pos: Vector2, index: int) -> void:',
    'func _handle_pointer_up(index: int) -> void:',
    'func _handle_key(keycode: int) -> void:',
  ]) {
    assert.ok(game.includes(marker), `tank_game.gd missing T1373 marker ${marker}`);
  }
  // scene loader mounts the tank interpreter for action_tank only
  const loader = read('src/nge/scene_loader.gd');
  assert.ok(loader.includes('kind == "action_tank"'));
  assert.ok(loader.includes('_build_tank_gameplay'));
  assert.ok(loader.includes('NgeTankGame.new()'));
  // README documents the pack + query param
  const readme = read('README.md');
  for (const marker of ['com.nini.game.copper-bay', 'NgeTankGame', 'action_tank']) {
    assert.ok(readme.includes(marker), `README.md missing ${marker}`);
  }
});

test('build output is gitignored and README documents Web build / embed / deploy', () => {
  const gitignore = read('.gitignore');
  assert.match(gitignore, /^build\/$/m, '.gitignore must ignore build/');
  const readme = read('README.md');
  for (const marker of [
    'scripts/build-web-runtime.sh',
    '?pack=com.nini.demo.blocks',
    'VITE_NGE_WEB_BASE',
    'scripts/deploy-nge-web.sh',
    '/games/nge/web/',
    'nini.hostbridge/1',
  ]) {
    assert.ok(readme.includes(marker), `README.md missing ${marker}`);
  }
});

test('deploy-nge-web.sh uploads with backup/rollback and env-overridable target', () => {
  const script = path.join(repoRoot, 'scripts', 'deploy-nge-web.sh');
  assert.ok(exists(script), 'scripts/deploy-nge-web.sh is missing');
  assert.notEqual(statSync(script).mode & 0o111, 0, 'deploy-nge-web.sh must be executable');
  const text = readFileSync(script, 'utf8');
  for (const marker of [
    'NINI_DEPLOY_HOST',
    'root@120.27.195.16',
    'NINI_DEPLOY_ROOT',
    '/opt/nini/web/games/nge/web',
    'build/web',
    '--rollback',
    '--dry-run',
    '.bak-',
    'index.wasm',
    'index.pck',
    'set -euo pipefail',
  ]) {
    assert.ok(text.includes(marker), `deploy-nge-web.sh missing ${marker}`);
  }
  assert.equal(/\.ssh\/|PRIVATE KEY|password=/i.test(text), false, 'no embedded secrets/keys');
  execFileSync('bash', ['-n', script], { stdio: 'inherit' });
});
