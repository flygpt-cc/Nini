class_name NgeConstants
extends RefCounted
## Constants mirrored from `packages/nini-game-contract/src/limits.ts` and
## `bridge.ts`. `scripts/godot-project.test.mjs` reads this file and compares
## the values against the TypeScript contract, so drift is a red test.

const ENGINE_VERSION := "1.0.0"

const PACK_DSL := "nge.pack/1"
const PACK_CONFIG_DSL := "nge.pack-config/1"
const SCENE_DSL := "nge.scene/1"
const CONFIG_DSL := "nge.config/1"
const SAVE_DSL := "nge.save/1"
const REPLAY_DSL := "nge.replay/1"
const ROOM_DSL := "nge.room/1"
const BRIDGE_PROTOCOL := "nini.hostbridge/1"
const INSTALL_STATE_DSL := "nge.install-state/1"

const BRIDGE_MAX_FRAME_BYTES := 262144 # 256 KiB

const BRIDGE_CAPABILITIES := {
	"packDelivery": 1,
	"save": 2,
	"room": 4,
	"xr": 8,
	"liveConfig": 16,
	"perfHud": 32,
}
const BRIDGE_ALL_CAPABILITIES := 63

const HOST_TO_RUNTIME_TYPES := [
	"host.hello",
	"host.launch",
	"host.pause",
	"host.resume",
	"host.stop",
	"host.ping",
]
const RUNTIME_TO_HOST_TYPES := [
	"runtime.hello",
	"runtime.pong",
	"game.state",
	"game.event",
	"game.exit",
	"perf.sample",
]

const ROOM_CLIENT_TYPES := [
	"room.create",
	"room.join",
	"room.reconnect",
	"room.leave",
	"room.start",
	"room.relay",
	"room.ping",
]
const ROOM_SERVER_TYPES := [
	"room.created",
	"room.joined",
	"room.reconnected",
	"room.state",
	"room.relay",
	"room.left",
	"room.paused",
	"room.resumed",
	"room.closed",
	"room.pong",
	"room.error",
]
const ROOM_RELAY_KINDS := ["input", "snapshot", "state", "hash", "event"]

## Design §4.1 per-refresh-rate budgets (one frame, milliseconds).
const PERF_BUDGETS := {
	120: {"frame_ms": 8.33, "cpu_ms": 3.5, "render_ms": 2.5, "gpu_ms": 7.5, "max_dropped_ratio": 0.01},
	90: {"frame_ms": 11.11, "cpu_ms": 4.5, "render_ms": 3.5, "gpu_ms": 10.0, "max_dropped_ratio": 0.02},
	72: {"frame_ms": 13.89, "cpu_ms": 6.0, "render_ms": 4.5, "gpu_ms": 12.0, "max_dropped_ratio": 0.03},
}
const REFRESH_RATES := [72, 90, 120]
const DEFAULT_REFRESH_RATE := 72

## Degrade ladder when a sample misses the budget (design §4.2).
const DEGRADE_LADDER := [
	"shadows_off",
	"resolution_0.85",
	"resolution_0.7",
	"particles_off",
	"refresh_down",
]

## Static per-scene budget checked before a pack runs (design §4.3).
const SCENE_BUDGETS := {
	"max_triangles": 250000,
	"max_materials": 48,
	"max_draw_calls": 180,
	"max_particles": 256,
	"max_lights": 4,
	"max_post_fx": 2,
}

## Built-in primitive triangle counts used by the static budget check.
const PRIMITIVE_TRIANGLES := {
	"quad": 2,
	"plane": 2,
	"box": 12,
	"cube": 12,
	"sphere": 960,
	"capsule": 480,
	"cylinder": 240,
}

## Remote packs are data: only these behaviors may run, nothing else is loaded.
const BEHAVIOR_WHITELIST := [
	"spin",
	"bob",
	"orbit",
	"pulse",
	"move_on_input",
	"collect",
	"timer",
	"toggle_visible",
]

const PACK_ID_MAX_LENGTH := 64
const ROOM_CODE_LENGTH := 6
const SAVE_MAX_BYTES := 4194304 # 4 MiB
const REPLAY_MAX_ENTRIES := 100000
