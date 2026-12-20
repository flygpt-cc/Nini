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
src/nge/scene_loader.gd     nge.scene/1 JSON -> Godot nodes (primitives, lights, camera)
src/nge/behaviors.gd        Whitelisted behavior interpreter (spin/bob/orbit/pulse/...)
src/nge/config_store.gd     schema default < pack default < remote < local (+ last-good)
src/nge/save_store.gd       nge.save/1 + nge.replay/1 canonical hash chain
src/nge/perf_governor.gd    Refresh rate choice, budget verdicts, degrade ladder
src/nge/room_client.gd      nini-game-room WebSocket client (create/join/relay/reconnect)
builtin_packs/              Two signed-ready demo packs (validated by @nini/game-contract)
scripts/build-pico-apk.sh   Godot --export-release + adb install with explicit prereq checks
scripts/build-web-runtime.sh Godot Web export -> build/web (index.html/js/wasm/pck) with query/host bridge
scripts/fetch-openxr-vendors.sh  fetch pinned godot_openxr_vendors addon into addons/ (gitignored)
scripts/smoke_test.gd       Headless runtime smoke (packs/config/scene/behaviors/save/perf/bridge)
scripts/smoke-headless.mjs  Runs import + smoke_test.gd + HostBridge stdio round-trip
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
| `pack` | pack id (`com.nini.demo.blocks`, `com.nini.demo.vr-screen`) or a `res://` / directory path |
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
error states, and sends `host.stop` on close.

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
node apps/nini-game-runtime/scripts/smoke-headless.mjs
```

`smoke_test.gd` verifies both built-in packs (manifest + file sha256 + packHash,
config merge + last-known-good, scene load + budget, behavior ticks + collect,
save/replay hash chains, perf governor degrade ladder, HostBridge validation).
`smoke-headless.mjs` also runs the import and a `--bridge stdio` round-trip
(`host.hello` → `runtime.hello`, `host.ping` → `runtime.pong`, `game.state`,
`host.stop` → `game.exit` + clean exit).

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
