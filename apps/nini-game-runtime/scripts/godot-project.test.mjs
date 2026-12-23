#!/usr/bin/env node
/**
 * T1338 — static checks for the NGE v3 Godot 4 runtime project.
 *
 *   node apps/nini-game-runtime/scripts/godot-project.test.mjs
 *
 * Godot is not installed on this machine, so these checks are the honest
 * substitute for booting the project: they parse `project.godot`,
 * `export_presets.cfg`, `scenes/*.tscn` and `src/**` .gd files, pin the GDScript
 * constants against `@nini/game-contract`, and validate the built-in `.ngepack`
 * packs (manifest + file hashes + catalogue packHash).
 * They do NOT claim the runtime was executed in Godot.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadContract } from '../../../packages/nini-game-cli/src/contract.mjs';
import { constLiterals, scanGdscript, validateProject, walkFiles } from './lib/godot-project.mjs';
import { checkSceneBudget } from './lib/perf-budget.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, '..');
const repoRoot = path.resolve(runtimeRoot, '..', '..');
const contract = loadContract();

const readSrc = (relative) => readFileSync(path.join(runtimeRoot, relative), 'utf8');

function gdByClass() {
  const map = new Map();
  for (const file of walkFiles(path.join(runtimeRoot, 'src'), (full) => full.endsWith('.gd'))) {
    const text = readFileSync(file, 'utf8');
    const scan = scanGdscript(text);
    for (const name of scan.classNames) map.set(name, { file, text, scan });
  }
  return map;
}

const project = validateProject(runtimeRoot);

test('the Godot project is structurally valid (project.godot, scenes, scripts, presets, build script)', () => {
  assert.deepEqual(project.issues, [], `\n${project.issues.join('\n')}\n`);
  assert.equal(project.ok, true);
  assert.equal(project.presets.length, 3);
  assert.deepEqual(project.presets.map((preset) => preset.platform).sort(), [
    'Android',
    'Web',
    'macOS',
  ]);
  const android = project.presets.find((preset) => preset.platform === 'Android');
  assert.match(android.name, /PICO/);
  assert.equal(android.options['architectures/arm64-v8a'], 'true');
  assert.equal(android.options['xr_features/xr_mode'], '1');
  assert.equal(android.exportPath, 'build/pico/nge-pico.apk');
  assert.equal(android.options['xr_features/enable_pico_plugin'], 'true');
  const mac = project.presets.find((preset) => preset.platform === 'macOS');
  assert.equal(mac.options['binary_format/architecture'], 'universal');
  const web = project.presets.find((preset) => preset.platform === 'Web');
  assert.equal(web.options['variant/thread_support'], 'false');
  // rendering method + physics tick live in project.godot
  assert.equal(project.config.rendering['renderer/rendering_method'], 'mobile');
  assert.equal(project.config.physics['common/physics_ticks_per_second'], '60');
  assert.equal(project.config.xr['openxr/enabled'], 'true');
  assert.ok(project.scenes.some((scene) => scene.file === path.join('scenes', 'main.tscn')));
  assert.ok(
    project.gdFiles.length >= 10,
    `expected >= 10 GDScript files, saw ${project.gdFiles.length}`,
  );
});

test('every runtime module exists as a global class with the functions the host relies on', () => {
  const classes = gdByClass();
  const expected = {
    NgeBridge: ['validate_message', 'ingest_line', 'send', 'runtime_hello', 'perf_sample'],
    NgePackFs: ['validate_manifest', 'verify_files', 'resolve_entry', 'list_files'],
    NgeConfigStore: ['value_error', 'resolve', 'read_pack_config', 'document_usable'],
    NgeSaveStore: [
      'canonical_json',
      'create_save',
      'validate_save',
      'compatibility',
      'verify_replay',
      'append_replay_entry',
    ],
    NgePerfGovernor: [
      'choose_refresh_rate',
      'budget_for',
      'evaluate',
      'apply_verdict',
      'check_scene_budget',
    ],
    NgeBehaviors: ['is_allowed', 'bind', 'apply'],
    NgeSceneLoader: ['load_scene', 'mesh_for'],
    NgeActionGame: ['setup', 'step', 'state_snapshot', 'unlock_audio', 'apply_config', 'apply_hud'],
    NgeAudioSynth: ['render_bgm_wav', 'render_sfx_wav', 'analyze_stream', 'stats'],
    NgeTankGame: [
      'setup',
      'step',
      'state_snapshot',
      'unlock_audio',
      'apply_config',
      'apply_hud',
      'drain_events',
      'set_host_paused',
      'select_chassis',
      'select_gun',
      'start_match',
      'return_to_garage',
      'toggle_pause',
    ],
    NgeTankAudio: ['setup', 'apply_config', 'unlock', 'set_paused', 'play_sfx', 'stats', 'bgm_stream', 'sfx_stream', 'synth_wav', 'synth_bgm'],
    NgeTankArt: ['build_world', 'build_tank', 'equip_tank', 'make_shell_mesh', 'make_mine_marker', 'make_puff_pool'],
    NgeRoomClient: [
      'create_room',
      'join_room',
      'reconnect_room',
      'leave_room',
      'start_room',
      'relay',
      'can_send_relay',
      'ping',
    ],
  };
  for (const [className, functions] of Object.entries(expected)) {
    const entry = classes.get(className);
    assert.ok(entry, `missing class ${className}`);
    for (const name of functions) {
      assert.ok(
        entry.text.includes(`func ${name}(`) || entry.text.includes(`func ${name} (`),
        `${className}.${name} not found in ${path.relative(runtimeRoot, entry.file)}`,
      );
    }
  }
  const constantsEntry = classes.get('NgeConstants');
  assert.ok(constantsEntry, 'missing class NgeConstants');
  for (const name of ['PERF_BUDGETS', 'SCENE_BUDGETS', 'BEHAVIOR_WHITELIST', 'BRIDGE_PROTOCOL']) {
    assert.ok(
      constantsEntry.text.includes(`const ${name}`),
      `NgeConstants.${name} not found in constants.gd`,
    );
  }
  const main = readFileSync(path.join(runtimeRoot, 'src', 'main.gd'), 'utf8');
  for (const name of [
    '_ready',
    '_process',
    '_on_bridge_message',
    '_start_pack',
    '_save_progress',
    '_start_room',
  ]) {
    assert.ok(main.includes(`func ${name}(`), `main.gd missing ${name}`);
  }
});

test('GDScript constants mirror @nini/game-contract (DSLs, bridge protocol, room types, caps)', () => {
  const constantsText = readSrc('src/nge/constants.gd');
  const constants = constLiterals(constantsText);
  assert.equal(constants.PACK_DSL, contract.DSL.pack);
  assert.equal(constants.PACK_CONFIG_DSL, contract.DSL.packConfig);
  assert.equal(constants.CONFIG_DSL, contract.DSL.config);
  assert.equal(constants.SAVE_DSL, contract.DSL.save);
  assert.equal(constants.REPLAY_DSL, contract.DSL.replay);
  assert.equal(constants.ROOM_DSL, contract.DSL.room);
  assert.equal(constants.BRIDGE_PROTOCOL, contract.BRIDGE_VERSION);
  assert.equal(constants.BRIDGE_MAX_FRAME_BYTES, contract.BRIDGE_MAX_FRAME_BYTES);
  assert.equal(constants.BRIDGE_ALL_CAPABILITIES, contract.BRIDGE_ALL_CAPABILITIES);
  assert.equal(constants.INSTALL_STATE_DSL, contract.DSL.installState);
  assert.equal(constants.ENGINE_VERSION, '1.0.0');

  // capabilities: parse `"name": bit` pairs out of the BRIDGE_CAPABILITIES literal
  const capsBlock = /const BRIDGE_CAPABILITIES := \{([\s\S]*?)\n\}/.exec(constantsText);
  assert.ok(capsBlock, 'BRIDGE_CAPABILITIES literal not found');
  const caps = {};
  for (const match of capsBlock[1].matchAll(/"([A-Za-z]+)":\s*(\d+)/g))
    caps[match[1]] = Number(match[2]);
  assert.deepEqual(caps, contract.BRIDGE_CAPABILITIES);

  const parseStringArray = (name) => {
    const m = new RegExp(`const ${name} := \\[([^\\]]*)\\]`).exec(constantsText);
    assert.ok(m, `${name} literal not found`);
    return [...m[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]);
  };
  assert.deepEqual(parseStringArray('HOST_TO_RUNTIME_TYPES'), [...contract.HOST_TO_RUNTIME_TYPES]);
  assert.deepEqual(parseStringArray('RUNTIME_TO_HOST_TYPES'), [...contract.RUNTIME_TO_HOST_TYPES]);
  assert.deepEqual(parseStringArray('ROOM_CLIENT_TYPES'), [...contract.ROOM_CLIENT_TYPES]);
  assert.deepEqual(parseStringArray('ROOM_SERVER_TYPES'), [...contract.ROOM_SERVER_TYPES]);
  assert.deepEqual(parseStringArray('ROOM_RELAY_KINDS'), [...contract.RELAY_KINDS]);

  // save/replay zero hash + canonical hash helpers
  const saveText = readSrc('src/nge/save_store.gd');
  const saveConsts = constLiterals(saveText);
  assert.equal(saveConsts.ZERO_HASH, contract.ZERO_HASH);
  const saveHashFn =
    /func replay_entry_hash[\s\S]*?return sha256_text\(prev_hash \+ canonical_json\(body\)\)/.exec(
      saveText,
    );
  assert.ok(saveHashFn, 'replay_entry_hash must be sha256(prevHash + canonicalJson(body))');

  const whitelist = parseStringArray('BEHAVIOR_WHITELIST');
  assert.ok(whitelist.includes('collect') && whitelist.includes('move_on_input'));
  // the whitelist must not grow a script/code behavior by accident
  assert.equal(
    whitelist.some((item) => /script|eval|gdscript|wasm|shader/i.test(item)),
    false,
  );
});

test('bridge + room client cover every protocol message type in the contract', () => {
  const bridgeText = readSrc('src/nge/bridge.gd');
  const mainText = readSrc('src/main.gd');
  const bridgeSurface = `${bridgeText}\n${mainText}`;
  for (const type of [...contract.HOST_TO_RUNTIME_TYPES, ...contract.RUNTIME_TO_HOST_TYPES]) {
    assert.ok(bridgeSurface.includes(`"${type}"`), `bridge.gd/main.gd does not mention ${type}`);
  }
  // no dynamic code loading in any runtime script
  const constantsText = readSrc('src/nge/constants.gd');
  for (const forbidden of ['GDScript.new', 'Expression.new']) {
    assert.equal(constantsText.includes(forbidden), false);
  }
  for (const file of project.gdFiles) {
    assert.equal(file.scan.dynamicCode, false, `${file.file} uses dynamic code loading`);
    assert.equal(
      file.scan.nonLiteralLoad,
      false,
      `${file.file} uses load() with a non-literal path`,
    );
  }

  const roomText = readSrc('src/nge/room_client.gd');
  for (const type of contract.ROOM_CLIENT_TYPES) {
    assert.ok(roomText.includes(`"${type}"`), `room_client.gd does not send ${type}`);
  }
  for (const type of contract.ROOM_SERVER_TYPES) {
    assert.ok(roomText.includes(`"${type}"`), `room_client.gd does not handle ${type}`);
  }
  for (const kind of contract.RELAY_KINDS) {
    assert.ok(constantsText.includes(`"${kind}"`), `constants.gd does not know relay kind ${kind}`);
  }
  assert.equal(roomText.includes('AUTHORITATIVE_KINDS := ["state", "snapshot", "hash"]'), true);
  assert.ok(roomText.includes('DEFAULT_ROOM_URL := "ws://127.0.0.1:4098/ws"'));
});

test('built-in demo packs validate against the contract and match the catalogue cards', () => {
  const packsDir = path.join(runtimeRoot, 'builtin_packs');
  const visualTs = readFileSync(
    path.join(repoRoot, 'apps', 'mobile', 'src', 'entertainment', 'visual.ts'),
    'utf8',
  );
  const packDirs = walkFiles(packsDir, (file) => path.basename(file) === 'manifest.json').map(
    (file) => path.dirname(file),
  );
  assert.ok(packDirs.length >= 3, `expected >= 3 built-in packs, saw ${packDirs.length}`);

  for (const dir of packDirs) {
    const manifestRaw = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const packId = manifestRaw.id;
    const checked = contract.validatePack(manifestRaw);
    assert.equal(checked.ok, true, `${packId}: ${JSON.stringify(checked.issues)}`);
    const manifest = checked.value;

    const onDisk = manifest.files.map((file) => ({
      path: file.path,
      bytes: new Uint8Array(readFileSync(path.join(dir, file.path))),
    }));
    // exactly the declared files exist (plus manifest.json)
    const allFiles = walkFiles(dir, () => true).map((file) =>
      path.relative(dir, file).split(path.sep).join('/'),
    );
    const expected = new Set([...manifest.files.map((file) => file.path), 'manifest.json']);
    assert.deepEqual(
      allFiles.filter((file) => !expected.has(file)),
      [],
      `${packId}: undeclared files`,
    );
    for (const file of expected) assert.ok(allFiles.includes(file), `${packId}: missing ${file}`);

    const withHashes = contract.filesWithHashes(onDisk);
    const fileCheck = contract.validatePackFiles(manifest, withHashes);
    assert.equal(fileCheck.ok, true, `${packId}: ${JSON.stringify(fileCheck.issues)}`);

    const hash = contract.packHash(manifest);
    const cardBlock = new RegExp(
      `packId: '${packId.replaceAll('.', '\\.')}',[\\s\\S]*?packHash: '([0-9a-f]{64})'`,
    ).exec(visualTs);
    assert.ok(cardBlock, `${packId}: card not found in apps/mobile/src/entertainment/visual.ts`);
    assert.equal(cardBlock[1], hash, `${packId}: visual.ts packHash is stale`);

    assert.ok(manifest.platforms.pico, `${packId}: must ship a pico variant`);
    assert.equal(manifest.platforms.pico.files.includes(manifest.entry), true);

    const scenePath = path.join(dir, manifest.entry);
    const scene = JSON.parse(readFileSync(scenePath, 'utf8'));
    assert.equal(scene.dsl, 'nge.scene/1');
    assert.deepEqual(checkSceneBudget(scene), [], `${packId}: scene over budget`);
    // every behavior in the scene is whitelisted in constants.gd
    for (const entity of scene.entities) {
      for (const behavior of entity.behaviors ?? []) {
        assert.ok(
          [
            'spin',
            'bob',
            'orbit',
            'pulse',
            'move_on_input',
            'collect',
            'timer',
            'toggle_visible',
          ].includes(behavior.type),
          `${packId}: non-whitelisted behavior ${behavior.type}`,
        );
      }
    }

    const packConfig = JSON.parse(readFileSync(path.join(dir, 'config', 'package.json'), 'utf8'));
    assert.equal(packConfig.dsl, 'nge.pack-config/1');
    assert.equal(packConfig.packId, packId);
    assert.equal(packConfig.version, manifest.version);
    for (const [key, value] of Object.entries(packConfig.values)) {
      const decl = manifest.configSchema?.[key];
      assert.ok(decl, `${packId}: config key ${key} not declared in configSchema`);
      assert.equal(
        contract.configValueError(decl, value),
        null,
        `${packId}: bad config value for ${key}`,
      );
    }
    const hud = JSON.parse(readFileSync(path.join(dir, 'ui', 'hud.json'), 'utf8'));
    assert.equal(hud.dsl, 'nge.ui/1');
    assert.ok(Array.isArray(hud.elements) && hud.elements.length > 0);
  }
});


test('T1343/T1377 常山赵子龙·单骑救主 pack: data-only, landscape side-scroller gameplay, OFL font, hard techno audio', () => {
  const packDir = path.join(packsDirForTest(), 'com.nini.game.zhaoyun-rescue');
  const manifest = JSON.parse(readFileSync(path.join(packDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, 'com.nini.game.zhaoyun-rescue');
  assert.equal(manifest.title, '常山赵子龙·单骑救主');
  assert.equal(manifest.entry, 'scenes/main.json');
  assert.equal(manifest.version, '1.0.0');
  // data + assets only: no script/shader/wasm kinds, no forbidden extensions
  const kinds = manifest.files.map((file) => file.kind);
  assert.deepEqual([...new Set(kinds)].sort(), ['config', 'data', 'scene', 'ui']);
  for (const file of manifest.files) {
    assert.equal(/\.(gd|gdshader|glsl|shader|wasm|so|dylib|js|mjs|ts|py|sh|pck|zip)$/i.test(file.path), false, `${file.path} is executable`);
  }
  // OFL font subset: raw OTF bytes stored as a data `.bin` asset (an `.otf`
  // inside the Godot project would get a `.import` sidecar written into the
  // pack directory, which breaks pack purity / validatePackDirectory) and
  // loaded into `FontFile.data`. The bytes must be a real OpenType font (OTTO).
  const font = manifest.files.find((file) => file.path === 'fonts/NotoSansSC-Zhaoyun.bin');
  assert.ok(font, 'pack must declare the OFL font asset');
  assert.equal(font.kind, 'data', 'font bytes ship as a data asset (.bin)');
  assert.ok(font.size > 20000 && font.size < 500000, `font size ${font.size}`);
  const fontBytes = readFileSync(path.join(packDir, font.path));
  assert.equal(fontBytes.subarray(0, 4).toString('ascii'), 'OTTO', 'font asset must be an OpenType/CFF font');
  const credits = JSON.parse(readFileSync(path.join(packDir, 'data', 'credits.json'), 'utf8'));
  assert.match(credits.font.license, /Open Font License/);
  assert.match(credits.font.source, /notofonts\/noto-cjk/);
  // config schema: difficulty / music / sfx / bpm (152..162)
  for (const key of ['difficulty', 'music', 'sfx', 'bpm']) {
    assert.ok(manifest.configSchema[key], `configSchema missing ${key}`);
  }
  assert.equal(manifest.configSchema.bpm.type, 'int');
  assert.equal(manifest.configSchema.bpm.min, 152);
  assert.equal(manifest.configSchema.bpm.max, 162);
  const packConfig = JSON.parse(readFileSync(path.join(packDir, 'config', 'package.json'), 'utf8'));
  assert.equal(packConfig.values.bpm, 158);
  assert.equal(packConfig.values.difficulty, 'normal');
  // landscape side-scroller gameplay block: 1280x720 canvas, horizontal stage,
  // hard techno audio, story + waves + boss
  const scene = JSON.parse(readFileSync(path.join(packDir, 'scenes', 'main.json'), 'utf8'));
  const gameplay = scene.gameplay;
  assert.equal(gameplay.kind, 'action_zhaoyun');
  assert.equal(gameplay.orientation, 'landscape');
  assert.deepEqual(gameplay.logicalSize, [1280, 720]);
  // T1377: 长坂坡 scrolls left -> right on world x (laneHeight = 720, start on
  // the left, scrollAnchor on the left third); waves/story trigger on triggerX.
  assert.equal(gameplay.stage.laneHeight, 720);
  assert.equal(gameplay.stage.laneWidth, undefined);
  assert.ok(gameplay.stage.start[0] < 200, `start x ${gameplay.stage.start[0]}`);
  assert.ok(gameplay.stage.scrollAnchor >= 0.2 && gameplay.stage.scrollAnchor < 0.5);
  assert.ok(gameplay.waves.every((wave) => typeof wave.triggerX === 'number' && wave.triggerY === undefined));
  assert.ok(gameplay.story.every((item) => typeof item.triggerX === 'number' && item.triggerY === undefined));
  assert.ok(gameplay.waves.every((wave) => wave.spawns.every((group) => group.offsets.every((off) => off.length === 2))));
  assert.equal(gameplay.title, '常山赵子龙·单骑救主');
  assert.equal(gameplay.font, 'fonts/NotoSansSC-Zhaoyun.bin');
  assert.ok(manifest.files.some((file) => file.path === gameplay.font), 'gameplay.font must be declared in manifest');
  const audio = gameplay.audio;
  assert.equal(audio.style, 'hard-techno');
  assert.ok(audio.bpm >= 152 && audio.bpm <= 162, `bpm ${audio.bpm}`);
  assert.ok(audio.kickSteps.length >= 16, 'four-on-the-floor kick steps');
  assert.ok(audio.openHatSteps.length >= 8, 'offbeat open hats');
  assert.equal(audio.hatPattern.length, 64, '16th hat pattern over 4 bars');
  assert.equal(audio.bassPattern.length, 64, 'acid bass line over 4 bars');
  assert.ok(audio.clapSteps.length >= 8, 'clap/snare on 2 & 4');
  assert.ok(audio.stabs.length >= 8, 'dark synth stabs');
  assert.ok(audio.riser, 'industrial riser fill');
  assert.ok(gameplay.waves.length >= 6, 'waves');
  assert.ok(gameplay.story.some((item) => item.name === '糜夫人' && item.grant === 'baby'));
  assert.ok(gameplay.story.some((item) => item.enemy === 'xiahou_en'));
  assert.ok(gameplay.story.some((item) => item.boss === 'zhang_he' && item.zhangfeiAtPhase === 1));
  assert.ok(gameplay.boss.phases.length >= 3, 'boss multi-phase');
  assert.ok(gameplay.zhangfei && gameplay.zhangfei.strikeDamage > 0);
  assert.equal(gameplay.result.victory.title, '单骑救主');
  assert.equal(gameplay.result.defeat.title, '救主未成');
  // HUD declares title / hp / progress / kills / score / baby / boss / dialogue
  const hud = JSON.parse(readFileSync(path.join(packDir, 'ui', 'hud.json'), 'utf8'));
  const binds = new Set(hud.elements.map((item) => item.bind));
  for (const bind of ['title', 'hp', 'progress', 'kills', 'score', 'baby', 'boss', 'dialogue', 'pause', 'mute', 'result']) {
    assert.ok(binds.has(bind), `hud missing bind ${bind}`);
  }
});

test('T1344 NgeAudioSynth plays synthesized PCM through browser WebAudio on Web, native path intact', () => {
  const bridgeText = readSrc('src/nge/audio_web_bridge.gd');
  const synthText = readSrc('src/nge/audio_synth.gd');
  // engine-side JS helper (never pack data): WebAudio graph + gesture unlock
  for (const marker of [
    'class_name NgeAudioWebBridge',
    'AudioContext',
    'webkitAudioContext',
    'createGain',
    'createBufferSource',
    'createBuffer',
    'copyToChannel',
    'ctx.destination',
    'src.loop = true',
    'src.loop = false',
    'c.resume()',
    'pointerdown',
    'touchstart',
    'mousedown',
    'keydown',
    'capture: true',
    'passive: true',
    'atob',
    'window.__ngeAudio',
    'window.__ngeAudioPcm',
    'window.__ngeAudioEnsure',
    'Marshalls.raw_to_base64',
    'Engine.get_singleton("JavaScriptBridge")',
  ]) {
    assert.ok(bridgeText.includes(marker), `audio_web_bridge.gd missing ${marker}`);
  }
  // mute -> 0 gain, pause silences BGM, gains clamped (no clipping blow-up)
  assert.ok(bridgeText.includes('var master = s.muted ? 0 : s.master'));
  assert.ok(bridgeText.includes('(s.unlocked && s.musicEnabled && !s.paused)'));
  assert.ok(bridgeText.includes('Math.min(1.5'));
  // no dynamic code / non-literal load in the bridge file
  const bridgeScan = scanGdscript(bridgeText);
  assert.equal(bridgeScan.dynamicCode, false);
  assert.equal(bridgeScan.nonLiteralLoad, false);
  assert.equal(bridgeText.includes('load('), false);
  // every bridge entry point is guarded for Web (no-op elsewhere)
  assert.ok(bridgeText.includes('OS.has_feature("web")'));
  for (const fn of ['install', 'ensure_running', 'set_pcm', 'configure', 'sync_bgm', 'stop_bgm', 'play_sfx']) {
    assert.ok(bridgeText.includes(`static func ${fn}(`), `NgeAudioWebBridge.${fn} missing`);
  }
  // audio_synth: native AudioStreamPlayer path untouched, Web path behind the bridge
  for (const marker of [
    'AudioStreamPlayer.new()',
    '_bgm_player.play()',
    'linear_to_db(maxf(0.0001, _master * _music_gain))',
    '_bgm_player.playing and not _bgm_player.stream_paused',
    'NgeAudioWebBridge.install()',
    'NgeAudioWebBridge.ensure_running()',
    'NgeAudioWebBridge.set_pcm("bgm", _bgm_stream.data, SR)',
    'NgeAudioWebBridge.sync_bgm()',
    'NgeAudioWebBridge.play_sfx(key)',
    'NgeAudioWebBridge.stop_bgm()',
    'func _web_audio_active() -> bool:',
    'return OS.has_feature("web") and _web_installed',
  ]) {
    assert.ok(synthText.includes(marker), `audio_synth.gd missing ${marker}`);
  }
  for (const fn of [
    'setup',
    'apply_config',
    'unlock',
    'set_muted',
    'set_paused',
    'set_music_enabled',
    'set_sfx_enabled',
    'play_bgm',
    'stop_bgm',
    'play_sfx',
    'is_unlocked',
    'is_bgm_playing',
    'bgm_stream',
    'sfx_stream',
    'stats',
    'render_bgm_samples',
    'samples_to_pcm16',
    'render_sfx_samples',
  ]) {
    assert.ok(synthText.includes(`func ${fn}(`), `NgeAudioSynth.${fn} missing`);
  }
});

test('T1373 Copper Bay 5v5 tank pack: data-only, landscape gameplay, procedural 3D interpreter', () => {
  const packDir = path.join(packsDirForTest(), 'com.nini.game.copper-bay');
  const manifest = JSON.parse(readFileSync(path.join(packDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.id, 'com.nini.game.copper-bay');
  assert.equal(manifest.title, 'Copper Bay · 铜湾坦克战');
  assert.equal(manifest.entry, 'scenes/main.json');
  assert.equal(manifest.version, '1.0.0');
  // data only: no script/shader/wasm kinds, no executable extensions
  const kinds = manifest.files.map((file) => file.kind);
  assert.deepEqual([...new Set(kinds)].sort(), ['config', 'data', 'scene', 'ui']);
  for (const file of manifest.files) {
    assert.equal(
      /\.(gd|gdshader|glsl|shader|wasm|so|dylib|js|mjs|ts|py|sh|pck|zip)$/i.test(file.path),
      false,
      `${file.path} is executable`,
    );
  }
  assert.ok(manifest.platforms.pico && manifest.platforms.desktop && manifest.platforms.web);
  // config schema: difficulty / music / sfx
  for (const key of ['difficulty', 'music', 'sfx']) {
    assert.ok(manifest.configSchema[key], `configSchema missing ${key}`);
  }
  assert.deepEqual(manifest.configSchema.difficulty.enum, ['easy', 'normal', 'hard']);
  const packConfig = JSON.parse(readFileSync(path.join(packDir, 'config', 'package.json'), 'utf8'));
  assert.equal(packConfig.values.difficulty, 'normal');
  // landscape gameplay block: 1280x720 canvas, 5v5 team deathmatch numbers
  const scene = JSON.parse(readFileSync(path.join(packDir, 'scenes', 'main.json'), 'utf8'));
  const gameplay = scene.gameplay;
  assert.equal(gameplay.kind, 'action_tank');
  assert.equal(gameplay.orientation, 'landscape');
  assert.deepEqual(gameplay.logicalSize, [1280, 720]);
  assert.equal(gameplay.title, 'COPPER BAY');
  assert.match(gameplay.subtitle, /5v5/);
  assert.equal(gameplay.chassis.kestrel.maxHp, 155);
  assert.equal(gameplay.chassis.kestrel.top, 11);
  assert.equal(gameplay.chassis.bison.maxHp, 200);
  assert.equal(gameplay.chassis.bison.top, 8);
  assert.equal(gameplay.chassis.bison.widthScale, 1.15);
  assert.equal(gameplay.guns.atlas.damage, 70);
  assert.equal(gameplay.guns.atlas.cycle, 1.08);
  assert.equal(gameplay.guns.pulse.damage, 45);
  assert.equal(gameplay.guns.pulse.cycle, 0.59);
  assert.equal(gameplay.match.scoreLimit, 30);
  assert.equal(gameplay.match.timeLimit, 180);
  assert.equal(gameplay.match.ammo, 6);
  assert.equal(gameplay.match.reloadTime, 3.3);
  assert.equal(gameplay.match.shieldTime, 1.6);
  assert.equal(gameplay.match.respawnTime, 4.0);
  assert.equal(gameplay.match.mine.cooldown, 15);
  assert.equal(gameplay.match.mine.armDelay, 1.0);
  assert.equal(gameplay.match.mine.lifetime, 45);
  assert.equal(gameplay.match.mine.damage, 125);
  assert.equal(gameplay.match.mine.triggerRadius, 2.6);
  assert.equal(gameplay.units.names.length, 10);
  assert.equal(gameplay.units.teamSize, 5);
  assert.ok(gameplay.map.blocks.length >= 20, 'map layout blocks');
  assert.ok(gameplay.map.visual && gameplay.map.visual.keepPositions.length === 4, 'castle keeps');
  assert.equal(gameplay.theme.blueTrim, '#63d7ff');
  assert.equal(manifest.configDefaults.difficulty, packConfig.values.difficulty);
  assert.equal(manifest.configDefaults.music, packConfig.values.music);
  assert.equal(manifest.configDefaults.sfx, packConfig.values.sfx);
  // HUD declares garage + in-match + pause + result binds
  const hud = JSON.parse(readFileSync(path.join(packDir, 'ui', 'hud.json'), 'utf8'));
  const binds = new Set(hud.elements.map((item) => item.bind));
  for (const bind of [
    'eyebrow', 'title', 'subtitle', 'chassisLabel', 'chassisLight', 'chassisHeavy',
    'gunLabel', 'gunPower', 'gunRapid', 'hint', 'deploy', 'fire', 'mine', 'pause',
    'scoreLabel', 'paused', 'resume', 'returnGarage', 'victory', 'defeat', 'draw',
    'blue', 'red', 'playAgain',
  ]) {
    assert.ok(binds.has(bind), `hud missing bind ${bind}`);
  }
  // credits explain the Avery reference + no third-party assets
  const credits = JSON.parse(readFileSync(path.join(packDir, 'data', 'credits.json'), 'utf8'));
  assert.match(credits.reference, /Avery/);
  assert.match(credits.assets, /无第三方/);
  // interpreter exists and carries the procedural 3D/audio/HUD implementation
  const tankGame = readSrc('src/nge/tank_game.gd');
  for (const marker of [
    'class_name NgeTankGame',
    'func _view_metrics_for(',
    'func _draw_garage(',
    'func _draw_playing(',
    'func _draw_paused(',
    'func _draw_result(',
    'NgeTankArt.build_world(',
    'NgeTankArt.build_tank(',
    'Camera3D.new()',
    'DirectionalLight3D.new()',
    'WorldEnvironment.new()',
    'nge_shadow_allowed',
    'draw_set_transform(',
    'CanvasLayer.new()',
  ]) {
    assert.ok(tankGame.includes(marker), `tank_game.gd missing ${marker}`);
  }
  // scene loader recognises action_tank, main.gd dispatches by type
  const loader = readSrc('src/nge/scene_loader.gd');
  assert.ok(loader.includes('action_tank'));
  assert.ok(loader.includes('_build_tank_gameplay'));
  assert.ok(loader.includes('NgeTankGame.new()'));
  const mainGd = readSrc('src/main.gd');
  assert.ok(mainGd.includes('action_game is NgeTankGame'));
  // action_game.gd must stay free of tank special-cases
  const actionGame = readSrc('src/nge/action_game.gd');
  assert.equal(/copper|tank/i.test(actionGame), false, 'action_game.gd must not contain tank special cases');
  // audio synth stays untouched by the tank pack (14 zhaoyun SFX preserved)
  const audioSynth = readSrc('src/nge/audio_synth.gd');
  assert.equal(/tank|copper/i.test(audioSynth), false, 'audio_synth.gd must not contain tank special cases');
});

function packsDirForTest() {
  return path.join(runtimeRoot, 'builtin_packs');
}
