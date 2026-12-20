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
scripts/*.test.mjs          Static project + perf budget checks (Node, no Godot required)
```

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

| Refresh | Frame | CPU | Render | GPU | Dropped |
| --- | --- | --- | --- | --- | --- |
| 120Hz | 8.33ms | 3.5ms | 2.5ms | 7.5ms | <1% |
| 90Hz | 11.11ms | 4.5ms | 3.5ms | 10ms | <2% |
| 72Hz | 13.89ms | 6ms | 4.5ms | 12ms | <3% |

`perf_governor.gd` picks the highest supported rate ≤ 120Hz, accepts the pack's
`platforms.<p>.targetRefreshRate` variant, and walks the degrade ladder
(`shadows_off → resolution_0.85 → resolution_0.7 → particles_off → refresh_down`)
when samples miss budget. Scene budget before launch: ≤ 250k triangles, ≤ 48
materials, ≤ 180 draw calls, ≤ 256 particles, ≤ 4 lights, ≤ 2 post-fx.

## PICO APK

```bash
apps/nini-game-runtime/scripts/build-pico-apk.sh [--no-install] [--serial <adb-serial>]
```

Requires Godot 4.3+ (`GODOT_BIN` or `godot`), matching Android export templates,
Android SDK/NDK + JDK in Godot editor settings, the vendored
`addons/godot_openxr_vendors` plugin, and a PICO headset for `adb install`.
The script checks each prerequisite and fails with an explicit message instead
of producing a half-built APK. Signing keystores stay on the build machine.

## Remote packs never ship code

* `pack_fs.gd` verifies the manifest, declared file sizes/sha256 and rejects
  undeclared files; the contract forbids executable/shader extensions.
* `scene_loader.gd` + `behaviors.gd` never call `load()`, `GDScript.new()` or
  `Expression.new()`; `godot-project.test.mjs` fails the build if any script under
  `src/` starts doing so.
* Saves are `nge.save/1` (packHash + packVersion + engineVersion + seed + tick +
  snapshot) with the same canonical-JSON hash as `@nini/game-contract`; replays
  are `nge.replay/1` hash chains.

## Checks

```bash
node scripts/test-all.mjs --filter apps/nini-game-runtime
```

Godot itself is **not** installed on the machine this task ran on, so these
checks are static (project/scene/script structure, contract constant parity,
built-in pack validation, perf-budget logic). Runtime execution, PICO export
and on-device 120Hz profiling remain to be run on a machine with Godot + a PICO
headset.
