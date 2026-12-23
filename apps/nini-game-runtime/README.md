# `apps/nini-game-runtime` — NGE v3 Godot 4 runtime

Godot 4 project for NGE v3 (`nge.pack/1` data packs, 2D/3D/VR scenes, HostBridge,
room client, perf governor). It runs the **same `.ngepack`** on PICO (Android +
OpenXR), macOS/Linux/Windows desktop and Web.

Remote packs are **data only**: JSON scenes/config/UI plus GLB/tex/audio. No
GDScript, C#, WASM, shader or native code from a pack is ever loaded — the
scene loader builds nodes from JSON and the behavior interpreter only accepts
`BEHAVIOR_WHITELIST` entries in `src/nge/constants.gd`.

## Layout

```
project.godot               Godot 4.3+ project (Mobile renderer, 60Hz physics, OpenXR)
export_presets.cfg          PICO Android (arm64, PICO OpenXR plugin) / macOS / Web
scenes/main.tscn            Main scene (root = src/main.gd)
src/main.gd                 Entry: args, pack load, tick loop, save/replay, room
src/nge/constants.gd        DSL strings + limits mirrored from @nini/game-contract
src/nge/bridge.gd           HostBridge nini.hostbridge/1 (stdio / Web postMessage)
src/nge/pack_fs.gd          .ngepack manifest + file hash verification, entry selection
src/nge/scene_loader.gd     nge.scene/1 JSON -> Godot nodes (primitives, lights, camera; `gameplay` -> action layer)
src/nge/behaviors.gd        Whitelisted behavior interpreter (spin/bob/orbit/pulse/...)
src/nge/action_game.gd      Data-driven portrait action game (长坂坡·单骑救主): story/waves/boss/HUD/procedural art
src/nge/tank_game.gd        Data-driven landscape 3D tank 5v5 game (Copper Bay): match/AI/HUD draw/input/3D sync
src/nge/tank_art.gd         Procedural 3D battlefield + tank models + shell/mine/explosion pools (no assets)
src/nge/tank_audio.gd       Tank pack procedural SFX/BGM synthesizer (Web via NgeAudioWebBridge, `tank_*`)
src/nge/audio_synth.gd      Procedural hard-techno BGM + SFX synthesizer (AudioStreamWAV, no audio assets)
src/nge/audio_web_bridge.gd Web-only browser WebAudio playback of that PCM (window.__ngeAudio; native path untouched)
src/nge/config_store.gd     schema default < pack default < remote < local (+ last-good)
src/nge/save_store.gd       nge.save/1 + nge.replay/1 canonical hash chain
src/nge/perf_governor.gd    Refresh rate choice, budget verdicts, degrade ladder
src/nge/room_client.gd      nini-game-room WebSocket client (create/join/relay/reconnect)
builtin_packs/              Four built-in packs: com.nini.demo.blocks / com.nini.demo.vr-screen /
                            com.nini.game.zhaoyun-rescue (portrait action + OFL Noto Sans SC subset) /
                            com.nini.game.copper-bay (landscape 3D 5v5 tank)
scripts/build-pico-apk.sh   Godot --export-release + adb install with explicit prereq checks
scripts/build-web-runtime.sh Godot Web export -> build/web (index.html/js/wasm/pck) with query/host bridge
scripts/fetch-openxr-vendors.sh  fetch pinned godot_openxr_vendors addon into addons/ (gitignored)
scripts/smoke_test.gd       Headless runtime smoke (packs/config/scene/behaviors/save/perf/bridge)
scripts/action_game_test.gd Headless deterministic gameplay test for zhaoyun-rescue (94 checks)
scripts/tank_game_test.gd   Headless deterministic gameplay/visual test for copper-bay (201 checks)
scripts/render_audio.gd     Render BGM + SFX WAVs into build/audio/ for analysis
scripts/audio-analysis.mjs  Measures peak/RMS/clipping/BPM≈158/loop seam/SFX (no deps)
scripts/render-audio-headless.mjs  Godot render + audio analysis in one command
scripts/smoke-headless.mjs  Runs import + smoke_test.gd + action_game_test.gd + tank_game_test.gd + HostBridge stdio round-trips
scripts/*.test.mjs          Static project + perf budget checks (Node, no Godot required)
```

`addons/` (OpenXR Vendors binaries, ~49 MB), `android/` (Godot's generated
Gradle build template) and `.godot/` are gitignored local build inputs.

## Run

```bash
# Desktop editor/run (loads the first built-in pack on boot)
godot --path apps/nini-game-runtime

# Spawned by a host over stdio HostBridge (desktop Tauri does this):
godot --path apps/nini-game-runtime -- --pack <pack-dir> --mode play --bridge stdio

# Room mode (nini-game-room gateway on 127.0.0.1:4098 by default):
godot --path apps/nini-game-runtime -- --pack <pack-dir> --mode room --room 123456
```

User args after `--`: `--pack <dir>`, `--mode play|room|spectate`, `--room <6 digits>`,
`--room-url <ws>`, `--bridge stdio`, `--xr` (force OpenXR init).

### Web export (T1342)

The Web build runs the same runtime with GL Compatibility and
`thread_support=false` (no COOP/COEP headers required), and talks to its host
through `window.postMessage` (`nini.hostbridge/1`).

```bash
# build -> apps/nini-game-runtime/build/web (gitignored; --out <dir> overrides)
apps/nini-game-runtime/scripts/build-web-runtime.sh [--out <dir>]

# standalone check (own page; Godot canvas + built-in demo pack)
python3 -m http.server 8080 --directory apps/nini-game-runtime/build/web
#   http://127.0.0.1:8080/index.html?pack=com.nini.demo.blocks&mode=play
```

On Web the CLI `--pack` is replaced by URL query parameters (read through
`URLSearchParams`; a bare `index.html` falls back to the first built-in pack):

| query | meaning |
| ----- | ------- |
| `pack` | pack id (`com.nini.demo.blocks`, `com.nini.demo.vr-screen`, `com.nini.game.zhaoyun-rescue`, `com.nini.game.copper-bay`) or a `res://` / directory path |
| `mode` | `play` (default), `room`, `spectate` |
| `room` | 6-digit room code for room mode |
| `bridge` | `web` (informational; Web always attaches the postMessage bridge) |
| `origin` | optional parent origin override for cross-origin dev hosts (defaults to `location.origin`; `*` only on `file://`) |

Host bridge security: the runtime only accepts `message` events whose
`ev.source === window.parent` (when embedded) and whose origin equals the
configured parent origin; it posts with `targetOrigin` = that origin (never a
hard-coded `*` while embedded). Standalone pages (`window.parent === window`)
do not post to themselves. `host.launch` still takes priority and can switch
packs after boot; the runtime announces `runtime.hello` once the bridge is
attached.

The web console embeds the export at `/games/nge/web/index.html` (override with
`VITE_NGE_WEB_BASE` at build time) in its `VisualGamePlayer` iframe: it sends
`host.hello` → `host.launch { packId, mode: 'play' }`, shows loading/running/
error states, and sends `host.stop` on close. Cards with `orientation: 'portrait'`
fill the whole player viewport edge-to-edge (T1354: the iframe is 100% of the
body and the action game expands its logical view height); the two demo cards
stay landscape.

`scripts/build-web-runtime.sh` post-processes the exported `index.html` (T1354):
the viewport meta gets `viewport-fit=cover` (+ `maximum-scale=1.0`) and a
`<style id="nini-fullscreen">` block makes `html, body, #canvas` fill the
viewport with no scroll / overscroll / touch panning. On Web the action game
reads CSS `env(safe-area-inset-top)` through `JavaScriptBridge` and shifts the
top HUD below the notch / Dynamic Island (background still starts at y=0).

```bash
# portrait action game (standalone page; 390x844 phone frame recommended)
http://127.0.0.1:8080/index.html?pack=com.nini.game.zhaoyun-rescue&mode=play
```

### 常山赵子龙·单骑救主 (portrait action pack, T1343)

`com.nini.game.zhaoyun-rescue` is a data-only pack (`nge.pack/1`): its scene
JSON carries a `gameplay` block (`kind: "action_zhaoyun"`, `orientation:
"portrait"`, `logicalSize: [720, 1280]`) that `NgeActionGame` interprets — the
pack ships **no code**. It adds: the OFL Noto Sans SC subset
`fonts/NotoSansSC-Zhaoyun.bin` — the raw OTF bytes declared `kind: data` (an
`.otf` inside the Godot project would be imported and get a `.import` sidecar
written into the pack directory, which `validatePackDirectory` rejects); the
file is included in the pck via `include_filter="builtin_packs/**/*.bin"` and
loaded by assigning the bytes to `FontFile.data` — HUD (`ui/hud.json`), config
(`difficulty` / `music` / `sfx` / `bpm` 152–162, default 158) and credits
(`data/credits.json`).

* **Layout**: 720x1280 logical canvas (T1354): tall portrait viewports (taller
  than 9:16, e.g. 393x852 / 390x844) keep the 720 logical width and expand the
  logical view height (`720 * vp.y / vp.x`) so the stage fills the screen
  edge-to-edge (no letterbox bands; controls anchor to the bottom, overlays
  and result panel stay centered, HUD moves below `env(safe-area-inset-top)` on
  Web); wider viewports stay uniformly scaled and centered (letterboxed, never
  stretched) — `project.godot` uses stretch `canvas_items` with
  `aspect="expand"` so old 3D/2D packs are untouched. The vertical 长坂坡
  lane scrolls 6400 px: 8 waves, 糜夫人托付阿斗 (mid stage), 夏侯恩 drops
  青釭剑, boss 张郃 with 3 phases + 张飞 arriving at phase 2 on 长坂桥.
* **Controls**: WASD/方向键 move; Space/J attack (spear thrust, cooldown);
  Shift/K dodge (dash with i-frames + cooldown); P pause; M mute; R restart on
  the result layer. Touch: left-bottom virtual joystick, bottom-right 刺 (attack)
  and 闪 (dodge) buttons; HUD 暂停/静音 buttons; the result layer restarts in
  place (the runtime keeps running — only `host.stop` quits).
* **Art**: 100% procedural `_draw()` — ink-wash battlefield, burning village
  silhouettes, moon/embers, white-armoured red-caped 赵云 with spear, 襁褓阿斗,
  enemy soldiers/archers/cavalry/elite, 夏侯恩, boss 张郃, 张飞, 长坂桥, HUD and
  dialogue banners rendered with the pack's Chinese font.
* **Hard techno audio** (user requirement): `NgeAudioSynth` synthesizes a
  seamless 4-bar loop at 158 BPM (distorted four-on-the-floor kick, offbeat open
  hats, 16th hats, clap/snare + fill, acid + Reese bass, dark stabs, industrial
  riser) and 14 hard-techno SFX (attack/hit/kill/hurt/dodge/pickup/baby_rescue/
  sword_pickup/boss_spawn/boss_phase/zhangfei/victory/defeat/ui) into
  `AudioStreamWAV` buffers from the pack's `audio` JSON. Desktop / PICO play
  them through `AudioStreamPlayer`. On Web, Godot 4.8's own AudioWorklet mixer
  outputs all-zero chunks (T1344), so `NgeAudioWebBridge` ships the same PCM16
  (base64) to `window.__ngeAudio`: an `AudioContext` created/resumed inside the
  first touch/mouse/key gesture, an `AudioBuffer` per buffer (44.1 kHz mono), a
  looping `AudioBufferSourceNode` for the BGM and one-shot sources for SFX; the
  `muted`/`paused`/`music`/`sfx`/gain switches act on it live.
* **HostBridge**: `game.event started` → periodic `game.state` (adds `phase`,
  `result`, `hp/maxHp`, `progress`, `kills`, `score`, `hasBaby`, `hasSword`,
  `bossHp/bossMaxHp/bossPhase`, `player [x,y,0]`, `audioUnlocked`, `bgmPlaying`,
  `fontLoaded` …) → custom events `attack`, `dodge`, `hit`, `enemy_killed`,
  `wave_started`, `story_trigger`, `dialogue`, `rescue_pickup`, `elite_spawn`,
  `sword_dropped`, `sword_pickup`, `boss_spawn`, `boss_phase`, `zhangfei_arrive`,
  `zhangfei_strike`, `boss_summon`, `boss_killed`, `victory`, `defeat`,
  `restarted`, `paused`, `resumed`, `muted`, `unmuted`, `audio_unlocked`.
  `host.pause/resume/stop` pause the simulation+audio / resume / exit cleanly.

### Copper Bay · 铜湾坦克战 (landscape 3D tank pack, T1373)

`com.nini.game.copper-bay` is a data-only pack (`nge.pack/1`): its scene JSON
carries a `gameplay` block (`kind: "action_tank"`, `orientation: "landscape"`,
`logicalSize: [1280, 720]`) that `NgeTankGame` (`src/nge/tank_game.gd`)
interprets. The scene loader (`scene_loader.gd`) recognises `action_tank`, hides
and detaches the generic `NgeWorld` layer (environment/camera/sun) and mounts
`NgeTankGame` (`Node3D`) instead; `action_game.gd` stays untouched for
zhaoyun. The pack ships **no code** and no third-party assets: every number,
map block, colour, HUD label (`ui/hud.json`), AI tuning and audio synthesis
parameter lives in the pack JSON, the 3D scene is built from Godot primitive
meshes (`NgeTankArt`: castle keeps, houses, walls, trees, grass, hills, sky,
sun + shadows) and the audio is synthesized (`NgeTankAudio`, 8 SFX + ambient
BGM; on Web the same PCM goes through `NgeAudioWebBridge` as `tank_*`).

* **Garage**: COPPER BAY / 5v5 · Team Deathmatch; chassis Kestrel·Swift
  (155 hp, top 11) vs Bison·Heavy (200 hp, top 8, 1.15x hull) and main gun
  Atlas·Impact (70 dmg, 1.08 s cycle) vs Pulse·Rapid (45 dmg, 0.59 s cycle,
  0.65x barrel width / 0.8x length); DEPLOY starts the match. Switching
  re-equips the hero tank model (proportions from `chassis`/`guns`).
* **Match**: 10 units (blue 0–4 `You/Echo/Finch/Jet/Vega`, red 5–9
  `Ash/Rook/Drift/Sable/Hex`), first to 30 kills or 180 s, 6-round magazine
  with a 3.3 s reload, 1.6 s spawn shield, 4 s respawn, mines (15 s cooldown,
  1 s arming, 2.6 m red-team trigger, 125 dmg, 45 s lifetime), bots think every
  0.24 s and scale with `difficulty` (`easy/normal/hard`: damage/cycle/speed/
  spread).
* **Controls**: WASD/方向键 drive and steer; mouse/touch drag aims (turret
  follows `aim`); Space / click / holding FIRE fires; Q lays a mine; P pauses;
  R restarts on the result page. Touch: left stick, FIRE and MINE buttons,
  pause button, drag-to-aim; 1280x720 logical canvas — wider viewports expand
  the view width edge-to-edge, narrower ones letterbox uniformly.
* **3D**: chase camera behind the aim (FOV 57, distance 11.6, height 5.2,
  wall-clamped), with recoil, track scroll, name tags + hp bars for visible
  red tanks within 60 m, shell/mine/explosion pools. PICO (`platform=pico`)
  builds the low-quality model (no shadows, fewer props/tufts); desktop
  enables the sun shadow when the host allows it (`nge_shadow_allowed`).
* **HostBridge**: `game.event started` → periodic `game.state` (`phase`
  `garage|playing|paused|result`, `result` `victory|defeat|draw`,
  `score/scoreByTeam`, `time/timeLimit/scoreLimit`, `units[10]`,
  `blueAlive/redAlive`, `player [x,y,z]`, `hp/maxHp`, `ammo/ammoMax/reload`,
  `shield`, `kills/deaths/shots`, `mineCooldown`, `feed/notice`,
  `chassis/gun`, `config {difficulty,music,sfx}`, `audioUnlocked/bgmPlaying`…)
  → events `equip`, `match_started`, `fire`, `impact`, `hit`, `kill`,
  `detonate`, `mine`, `respawn`, `end`, `paused`, `resumed`, `restarted`,
  `garage`, `audio_unlocked`. `host.pause/resume/stop` pause the simulation
  + audio / resume / exit cleanly.

### Deploy the Web runtime

```bash
# from the repo root; defaults: root@120.27.195.16 -> /opt/nini/web/games/nge/web
apps/nini-game-runtime/scripts/build-web-runtime.sh
scripts/deploy-nge-web.sh [--src <dir>] [--dry-run]
scripts/deploy-nge-web.sh --rollback
```

`NINI_DEPLOY_HOST`, `NINI_DEPLOY_ROOT`, `NINI_DEPLOY_PORT` (optional),
`NINI_DEPLOY_SSH_OPTS` (optional) override the target. The upload stages the
new tree, verifies `index.html/js/wasm/pck`, snapshots the live tree to
`<root>.bak-<ts>` (keeps 5) before swapping, and leaves the live tree untouched
on failure. The web console build/serve side lives in `apps/web/README.md`
(`VITE_NGE_WEB_BASE`, local dev steps).

### Headless smoke (Godot 4 required)

```bash
godot --headless --path apps/nini-game-runtime --import
godot --headless --path apps/nini-game-runtime -s res://scripts/smoke_test.gd
godot --headless --path apps/nini-game-runtime -s res://scripts/action_game_test.gd
godot --headless --path apps/nini-game-runtime -s res://scripts/tank_game_test.gd
node apps/nini-game-runtime/scripts/smoke-headless.mjs
node apps/nini-game-runtime/scripts/render-audio-headless.mjs   # -> build/audio/*.wav + analysis
```

`smoke_test.gd` verifies all four built-in packs (manifest + file sha256 +
packHash, config merge + last-known-good, scene load + budget, behavior ticks +
collect, save/replay hash chains, perf governor degrade ladder, HostBridge
validation) and the action/tank gameplay layers.
`action_game_test.gd` drives `NgeActionGame` deterministically (movement,
attack/kill, hurt/invuln, dodge i-frames, 糜夫人/阿斗, 夏侯恩/青釭剑, boss phases +
张飞, victory/defeat, in-place restart, pause/mute, config variants, audio stats).
`tank_game_test.gd` drives `NgeTankGame` deterministically (garage loadout +
aliases, movement, wall/tank collision, fire/reload, shield/hit/kill, death +
respawn, mines, bots, pause/resume, victory/defeat/draw/timeout, restart,
return to garage, config, audio synthesis, touch/keyboard, view metrics, state
events and the procedural 3D scene/camera/tags/pools).
`smoke-headless.mjs` runs import, all three GDScripts and `--bridge stdio`
round-trips for `com.nini.demo.blocks`, `com.nini.game.zhaoyun-rescue` and
`com.nini.game.copper-bay` (`host.hello` → `runtime.hello`, `host.ping` →
`runtime.pong`, `game.state`, `host.pause`/`host.resume`, `host.stop` →
`game.exit` + clean exit).
`render-audio-headless.mjs` renders the BGM + SFX WAVs into `build/audio/` and
runs `audio-analysis.mjs` (peak ≤ 0.95 / unclipped / RMS / BPM ≈ 158 / loop seam
/ 14 SFX).

### Toolchain pins (verified 2026-12-20)

| Component        | Version / path                                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Godot            | 4.8.stable (`/Applications/Godot.app/Contents/MacOS/Godot`, `godot` symlink)                                                                                                                                              |
| Export templates | `~/Library/Application Support/Godot/export_templates/4.8.stable/` — `android_debug.apk`, `android_release.apk`, `android_source.zip`, `macos.zip`, `web_nothreads_debug.zip`, `web_nothreads_release.zip`, `version.txt` |
| OpenXR Vendors   | `5.2.1-stable` → `addons/godotopenxrvendors` via `scripts/fetch-openxr-vendors.sh`                                                                                                                                        |
| JDK              | OpenJDK 17.0.2 (`~/Library/Java/JavaVirtualMachines/jdk-17.0.2.jdk/Contents/Home`)                                                                                                                                        |
| Android SDK      | `/Users/jerry/Library/Android/sdk` (`ANDROID_HOME`) — build-tools 36.1.0, platforms 34–37.0, NDK 27.1/28.2                                                                                                                |
| Gradle           | 8.14.5 (wrapper, cached under `~/.gradle/wrapper/dists/gradle-8.14.5-bin/`)                                                                                                                                               |

## Scene JSON (`nge.scene/1`)

```json
{
  "dsl": "nge.scene/1",
  "dimension": "2d | 2.5d | 3d",
  "background": "#101820",
  "camera": { "position": [0, 0, 10], "target": [0, 0, 0], "size": 8, "fov": 60 },
  "ambient": { "color": "#ffffff", "energy": 0.7 },
  "light": { "rotation_deg": [-35, 25, 0], "energy": 1.0, "shadow": true },
  "entities": [
    {
      "id": "gem_a",
      "mesh": "box | quad | plane | sphere | capsule | cylinder",
      "position": [-2.2, 1.4, 0],
      "rotation_deg": [0, 0, 45],
      "scale": [0.5, 0.5, 0.25],
      "color": "#ffb74d",
      "emissive": true,
      "tags": ["collectible"],
      "behaviors": [
        { "type": "spin", "speed_deg": 120 },
        { "type": "bob", "amplitude": 0.2, "frequency": 0.5 },
        { "type": "collect", "radius": 0.9 }
      ]
    }
  ],
  "rules": { "win_score": 3, "collect_score": 1, "bounds": 3.8, "time_limit_s": 120 }
}
```

Whitelisted behaviors: `spin`, `bob`, `orbit`, `pulse`, `move_on_input`,
`collect`, `timer`, `toggle_visible`. Anything else only warns.

## HostBridge (`nini.hostbridge/1`)

`host.hello` / `runtime.hello` negotiate protocol + capability bits; then
`host.launch` (`packId`, `mode`, optional `roomCode`), `host.pause|resume|stop`,
`host.ping` ↔ `runtime.pong`, and runtime→host `game.state`, `game.event`,
`game.exit`, `perf.sample`. Frame limit 256 KiB; unknown types / wrong
direction / bad capability bits are rejected, never silently accepted.

## Perf (design §4)

| Refresh | Frame   | CPU   | Render | GPU   | Dropped |
| ------- | ------- | ----- | ------ | ----- | ------- |
| 120Hz   | 8.33ms  | 3.5ms | 2.5ms  | 7.5ms | <1%     |
| 90Hz    | 11.11ms | 4.5ms | 3.5ms  | 10ms  | <2%     |
| 72Hz    | 13.89ms | 6ms   | 4.5ms  | 12ms  | <3%     |

`perf_governor.gd` picks the highest supported rate ≤ 120Hz, accepts the pack's
`platforms.<p>.targetRefreshRate` variant, and walks the degrade ladder
(`shadows_off → resolution_0.85 → resolution_0.7 → particles_off → refresh_down`)
when samples miss budget. Scene budget before launch: ≤ 250k triangles, ≤ 48
materials, ≤ 180 draw calls, ≤ 256 particles, ≤ 4 lights, ≤ 2 post-fx.

## PICO APK

```bash
apps/nini-game-runtime/scripts/fetch-openxr-vendors.sh      # once: addons/godotopenxrvendors
NGE_ANDROID_KEYSTORE=/path/to/release.keystore \
NGE_ANDROID_KEY_ALIAS=nge \
NGE_ANDROID_KEYSTORE_PASSWORD=... \
  apps/nini-game-runtime/scripts/build-pico-apk.sh [--no-install] [--serial <adb-serial>]
```

Requires Godot 4 (`GODOT_BIN` or `godot`), matching Android export templates
(release APK **and** `android_source.zip` for the Gradle build), Android
SDK/NDK + JDK in Godot editor settings, the `addons/godotopenxrvendors` OpenXR
Vendors addon, and a PICO headset for `adb install`. The script checks each
prerequisite and fails with an explicit message instead of producing a
half-built APK.

Signing keystores never live in git: either configure `keystore/release` in a
local (uncommitted) `export_presets.cfg`, or pass `NGE_ANDROID_KEYSTORE`,
`NGE_ANDROID_KEY_ALIAS` and `NGE_ANDROID_KEYSTORE_PASSWORD`; the script injects
them into the preset only for the duration of the export and restores the file
afterwards (also on failure). Godot extracts `android/` (the Gradle build
template) on the first Gradle export; its wrapper downloads Gradle 8.14.5.

## Remote packs never ship code

- `pack_fs.gd` verifies the manifest, declared file sizes/sha256 and rejects
  undeclared files; the contract forbids executable/shader extensions.
- `scene_loader.gd` + `behaviors.gd` never call `load()`, `GDScript.new()` or
  `Expression.new()`; `godot-project.test.mjs` fails the build if any script under
  `src/` starts doing so.
- Saves are `nge.save/1` (packHash + packVersion + engineVersion + seed + tick +
  snapshot) with the same canonical-JSON hash as `@nini/game-contract`; replays
  are `nge.replay/1` hash chains.

## Checks

```bash
node scripts/test-all.mjs --filter apps/nini-game-runtime   # Node-only, CI/gate
node apps/nini-game-runtime/scripts/smoke-headless.mjs      # needs Godot 4 on PATH
```

The Node checks are static (project/scene/script structure, contract constant
parity, built-in pack validation, perf-budget logic). The headless smoke script
is the Godot-side verification (import, runtime modules, HostBridge stdio).
Exports validated with Godot 4.8.stable: macOS Desktop, Web, PICO Android
(`build-pico-apk.sh --no-install`). On-device OpenXR / 120Hz profiling still
requires a PICO headset with `adb` connected.
