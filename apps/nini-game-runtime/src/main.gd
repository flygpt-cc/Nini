extends Node3D
## NGE v3 Godot runtime entry (design §3.1/§3.3/§4/§6).
##
## Boot order:
##   1. parse `--pack <dir>` / `--mode play|room|spectate` / `--room <code>`
##      / `--room-url <ws>` / `--bridge stdio` / `--platform <name>` / `--xr`;
##   2. attach the HostBridge transport (stdio on desktop, postMessage on Web)
##      and announce `runtime.hello`;
##   3. open a pack (`.ngepack` directory): validate manifest, verify every file
##      hash, check scene budget, resolve config, build the data scene;
##   4. run the tick loop: whitelisted behaviors, collectibles, state/perf
##      frames, save + replay chain; room mode drives `NgeRoomClient`.
##
## Nothing in a remote pack is executed as code: scenes are JSON, behaviors come
## from `NgeConstants.BEHAVIOR_WHITELIST`, and an unknown behavior only warns.

const BUILTIN_PACKS_DIR := "res://builtin_packs"
const USER_PACKS_DIR := "user://nge/packs"
const USER_DATA_DIR := "user://nge"

var bridge: NgeBridge
var room: NgeRoomClient
var world_root: Node3D
var action_game = null

var platform := "desktop"
var pack_dir := ""
var pack_id := ""
var pack_version := ""
var pack_hash := ""
var manifest: Dictionary = {}
var scene_result: Dictionary = {}
var rules: Dictionary = {}
var config_values: Dictionary = {}

var mode := "play"
var room_code := ""
var room_url := NgeRoomClient.DEFAULT_ROOM_URL
var running := false
var elapsed := 0.0
var tick := 0
var score := 0
var seed_value := 0
var rng := RandomNumberGenerator.new()
var timers: Dictionary = {}
var input_vector := Vector2.ZERO
var replay: Dictionary = {}
var perf_state := {"refresh_rate": NgeConstants.DEFAULT_REFRESH_RATE, "steps": [], "quality": "high", "heat_warning": false}
var state_timer := 0.0
var perf_timer := 0.0
var perf_frames := 0
var perf_dropped := 0
var perf_frame_ms := 0.0
var room_timer := 0.0
var room_seq := 0

func _ready() -> void:
	platform = _detect_platform()
	world_root = Node3D.new()
	world_root.name = "NgeWorldRoot"
	add_child(world_root)
	bridge = NgeBridge.new()
	bridge.name = "NgeBridge"
	add_child(bridge)
	bridge.message_received.connect(_on_bridge_message)
	var args := _parse_args(OS.get_cmdline_user_args())
	var is_web := OS.has_feature("web")
	if is_web:
		# The Web export cannot take command-line user args; URL query params
		# (`?pack=...&mode=play&room=123456&origin=https://host`) are the
		# standalone entry and a fallback when no host launches a pack.
		var query := _read_web_query()
		for key in query.keys():
			if str(query[key]) != "" and not args.has(key):
				args[key] = query[key]
	if args.get("xr", false) or platform == "pico":
		_init_xr()
	if str(args.get("bridge", "")) == "stdio":
		bridge.attach_stdio()
	elif is_web:
		bridge.attach_web(str(args.get("origin", "")))
	var requested_mode := str(args.get("mode", "play"))
	var requested_room := str(args.get("room", ""))
	if args.has("pack"):
		bridge.send(NgeBridge.runtime_hello())
		var target := str(args["pack"])
		if _is_pack_path(target):
			_start_pack(target, requested_mode, requested_room)
		elif not _start_installed_pack(target, requested_mode, requested_room):
			_fail_pack("pack_not_found", [target])
	elif is_web or not args.has("bridge"):
		# Direct editor/desktop/Web run without args: load the first built-in
		# pack so `godot --path apps/nini-game-runtime` and a bare
		# `index.html` show something without a host. `host.launch` can switch.
		if is_web:
			bridge.send(NgeBridge.runtime_hello())
		var first := _find_builtin_pack()
		if first != "":
			_start_pack(first, "play", "")

func _exit_tree() -> void:
	if running:
		_save_progress()
	if bridge != null:
		bridge.stop()

# ---------------------------------------------------------------- boot args

static func _parse_args(raw: PackedStringArray) -> Dictionary:
	var out := {}
	var index := 0
	while index < raw.size():
		var arg := raw[index]
		if arg == "--xr":
			out["xr"] = true
		elif arg.begins_with("--"):
			var key := arg.substr(2)
			if index + 1 < raw.size() and not raw[index + 1].begins_with("--"):
				out[key] = raw[index + 1]
				index += 1
			else:
				out[key] = true
		index += 1
	return out

## A CLI `--pack` value is either a directory (`res://builtin_packs/...`, an
## absolute/temp path) or a bare pack id (`com.nini.demo.blocks`).
static func _is_pack_path(value: String) -> bool:
	return value.begins_with("res://") or value.begins_with("user://") or value.contains("/")

## Parse the JSON string produced by `_read_web_query` into the same keys
## `_parse_args` returns. Invalid/empty input yields `{}` (never crashes).
static func _parse_web_query(raw: String) -> Dictionary:
	var out := {}
	if raw.strip_edges().is_empty():
		return out
	var parsed: Variant = JSON.parse_string(raw)
	if typeof(parsed) != TYPE_DICTIONARY:
		return out
	for key in ["pack", "mode", "room", "bridge", "roomUrl", "origin"]:
		var value: Variant = parsed.get(key, "")
		if typeof(value) == TYPE_STRING and not str(value).is_empty():
			out[key] = str(value)
	return out

## Read `location.search` through JavaScriptBridge (Web build only). The JS
## closure swallows any URL API error and returns `{}`.
func _read_web_query() -> Dictionary:
	if not OS.has_feature("web"):
		return {}
	var js = Engine.get_singleton("JavaScriptBridge")
	if js == null:
		return {}
	var raw: Variant = js.eval(
		"(function () {" +
		"  try {" +
		"    var p = new URLSearchParams(window.location.search);" +
		"    return JSON.stringify({" +
		"      pack: p.get('pack') || ''," +
		"      mode: p.get('mode') || ''," +
		"      room: p.get('room') || ''," +
		"      bridge: p.get('bridge') || ''," +
		"      roomUrl: p.get('roomUrl') || ''," +
		"      origin: p.get('origin') || ''" +
		"    });" +
		"  } catch (e) { return '{}'; }" +
		"})()"
	)
	if typeof(raw) != TYPE_STRING:
		return {}
	return _parse_web_query(str(raw))

func _detect_platform() -> String:
	if OS.has_feature("pico"):
		return "pico"
	if OS.has_feature("web"):
		return "web"
	if OS.has_feature("ios"):
		return "ios"
	if OS.has_feature("android"):
		return "android"
	return "desktop"

func _find_builtin_pack() -> String:
	var dir := DirAccess.open(BUILTIN_PACKS_DIR)
	if dir == null:
		return ""
	dir.list_dir_begin()
	var name := dir.get_next()
	while name != "":
		if dir.current_is_dir() and not name.begins_with("."):
			var candidate := BUILTIN_PACKS_DIR.path_join(name)
			if FileAccess.file_exists(candidate.path_join("manifest.json")):
				return candidate
		name = dir.get_next()
	return ""

func _init_xr() -> void:
	var xr := XRServer.find_interface("OpenXR")
	if xr == null:
		push_warning("NGE: OpenXR interface unavailable on this build")
		return
	if not xr.is_initialized() and not xr.initialize():
		push_warning("NGE: OpenXR initialize() failed")
		return
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	get_viewport().use_xr = true
	var supported: Array = []
	if xr.has_method("get_available_display_refresh_rates"):
		supported = xr.get_available_display_refresh_rates()
	var rate := NgePerfGovernor.choose_refresh_rate(supported, 120) if not supported.is_empty() else 90
	perf_state["refresh_rate"] = rate
	if xr.has_method("set_display_refresh_rate"):
		xr.set_display_refresh_rate(rate)

# ---------------------------------------------------------------- host bridge

func _on_bridge_message(message: Dictionary) -> void:
	match str(message.get("t", "")):
		"host.launch":
			var requested_mode := str(message.get("mode", "play"))
			var requested_code := str(message.get("roomCode", ""))
			if not _start_installed_pack(str(message.get("packId", "")), requested_mode, requested_code):
				bridge.send(NgeBridge.game_event("error", {"reason": "pack_not_found"}))
		"host.pause":
			running = false
			if action_game != null:
				action_game.set_host_paused(true)
			bridge.send(NgeBridge.game_event("paused"))
		"host.resume":
			running = true
			if action_game != null:
				action_game.set_host_paused(false)
			bridge.send(NgeBridge.game_event("resumed"))
		"host.stop":
			_exit_game("host_stop")

func _start_installed_pack(id: String, requested_mode: String, requested_code: String) -> bool:
	var candidates: Array = []
	candidates.append(BUILTIN_PACKS_DIR.path_join(id))
	var user_dir := USER_PACKS_DIR.path_join(id)
	var dir := DirAccess.open(user_dir)
	if dir != null:
		dir.list_dir_begin()
		var version := dir.get_next()
		while version != "":
			if dir.current_is_dir() and not version.begins_with("."):
				candidates.append(user_dir.path_join(version))
			version = dir.get_next()
	for candidate in candidates:
		if FileAccess.file_exists(str(candidate).path_join("manifest.json")):
			return _start_pack(str(candidate), requested_mode, requested_code)
	return false

# ---------------------------------------------------------------- pack start

func _start_pack(dir: String, requested_mode: String, requested_code: String) -> bool:
	pack_dir = dir
	if action_game != null:
		action_game.set_process(false)
		action_game.set_process_input(false)
		action_game.set_host_paused(true)
	action_game = null
	var raw: Variant = NgePackFs.read_json(dir.path_join("manifest.json"))
	var checked := NgePackFs.validate_manifest(raw)
	if not checked["ok"]:
		_fail_pack("invalid_manifest", checked["issues"])
		return false
	manifest = raw
	var file_issues := NgePackFs.verify_files(dir, manifest)
	if not file_issues.is_empty():
		_fail_pack("integrity_failed", file_issues)
		return false
	pack_id = str(manifest.get("id", ""))
	pack_version = str(manifest.get("version", ""))
	pack_hash = NgeSaveStore.sha256_text(NgeSaveStore.canonical_json(manifest))
	mode = requested_mode
	room_code = requested_code
	var shadow := NgePackFs.variant_shadow(manifest, platform) and NgePackFs.variant_quality(manifest, platform) != "low"
	var entry := NgePackFs.resolve_entry(manifest, platform)
	var scene: Variant = NgePackFs.read_json(dir.path_join(entry))
	if typeof(scene) != TYPE_DICTIONARY:
		_fail_pack("scene_missing", ["cannot read %s" % entry])
		return false
	var loaded := NgeSceneLoader.load_scene(world_root, scene, platform, shadow, dir)
	if not loaded["ok"]:
		_fail_pack("scene_invalid", loaded["issues"])
		return false
	scene_result = loaded
	rules = loaded["rules"]
	action_game = loaded.get("gameplay", null)
	if action_game != null:
		action_game.event_emitted.connect(_on_action_event)
	var variant: Variant = manifest.get("platforms", {})
	if typeof(variant) == TYPE_DICTIONARY and variant.has(platform):
		var target := int(variant[platform].get("targetRefreshRate", perf_state["refresh_rate"]))
		if NgeConstants.REFRESH_RATES.has(target) and target <= int(perf_state["refresh_rate"]):
			perf_state["refresh_rate"] = target
	_load_config()
	if action_game != null:
		action_game.apply_config(config_values)
		var hud: Variant = NgePackFs.read_json(dir.path_join("ui/hud.json"))
		if typeof(hud) == TYPE_DICTIONARY:
			action_game.apply_hud(hud)
	_restore_save()
	seed_value = int(rules.get("seed", 0))
	rng.seed = seed_value
	replay = NgeSaveStore.create_replay({
		"pack_id": pack_id,
		"pack_version": pack_version,
		"pack_hash": pack_hash,
		"seed": seed_value,
	})
	tick = 0
	elapsed = 0.0
	state_timer = 0.0
	perf_timer = 0.0
	perf_frames = 0
	perf_dropped = 0
	perf_frame_ms = 0.0
	running = true
	bridge.send(NgeBridge.game_event("started", {"packId": pack_id, "mode": mode, "platform": platform}))
	if mode == "room":
		_start_room(room_code)
	return true

func _on_action_event(name: String, payload: Dictionary) -> void:
	bridge.send(NgeBridge.game_event(name, payload))

func _fail_pack(reason: String, issues: Array) -> void:
	bridge.send(NgeBridge.game_event("error", {"reason": reason, "issues": issues}))
	bridge.send(NgeBridge.game_exit(reason))

func _load_config() -> void:
	var schema: Variant = manifest.get("configSchema", {})
	var defaults: Dictionary = {}
	if typeof(manifest.get("configDefaults", null)) == TYPE_DICTIONARY:
		defaults = manifest["configDefaults"].duplicate()
	var pack_config := NgeConfigStore.read_pack_config(pack_dir, pack_id, pack_version)
	for key in pack_config["values"].keys():
		defaults[key] = pack_config["values"][key]
	var resolved := NgeConfigStore.resolve(schema if typeof(schema) == TYPE_DICTIONARY else {}, defaults, {}, {})
	config_values = resolved["values"]

func _restore_save() -> void:
	score = 0
	var existing: Variant = NgeSaveStore.read_save(USER_DATA_DIR, pack_id)
	if existing == null:
		return
	var valid := NgeSaveStore.validate_save(existing)
	if not valid["ok"]:
		bridge.send(NgeBridge.game_event("save_invalid", {"issues": valid["issues"]}))
		return
	var compat := NgeSaveStore.compatibility(existing, pack_id, pack_version, pack_hash)
	if not compat["compatible"]:
		bridge.send(NgeBridge.game_event("save_incompatible", {"reason": compat["reason"]}))
		return
	var snapshot: Variant = existing.get("snapshot", {})
	if typeof(snapshot) == TYPE_DICTIONARY:
		score = int(snapshot.get("score", 0))
		tick = int(existing.get("tick", 0))
		seed_value = int(existing.get("seed", seed_value))

func _save_progress() -> void:
	if pack_id.is_empty():
		return
	var visible := {}
	for id in scene_result.get("entities", {}).keys():
		var node: Node3D = scene_result["entities"][id]
		visible[str(id)] = node.visible
	var doc := NgeSaveStore.create_save({
		"pack_id": pack_id,
		"pack_version": pack_version,
		"pack_hash": pack_hash,
		"seed": seed_value,
		"tick": tick,
		"snapshot": {"score": score, "elapsed": elapsed, "visible": visible},
	})
	NgeSaveStore.write_save(USER_DATA_DIR, pack_id, doc)

# ---------------------------------------------------------------- room

func _start_room(code: String) -> void:
	if room == null:
		room = NgeRoomClient.new()
		room.name = "NgeRoomClient"
		add_child(room)
		room.connection_changed.connect(_on_room_connection)
		room.room_paused.connect(_on_room_paused)
		room.room_resumed.connect(_on_room_resumed)
		room.room_closed.connect(_on_room_closed)
		room.room_error.connect(_on_room_error)
		room.frame_received.connect(_on_room_frame)
	room.connect_to(room_url)

func _on_room_connection(connected: bool) -> void:
	if connected and room_code != "":
		room.join_room(room_code, "nge-player")

func _on_room_paused(reason: String, grace: int) -> void:
	running = false
	bridge.send(NgeBridge.game_event("room_paused", {"reason": reason, "graceSeconds": grace}))

func _on_room_resumed() -> void:
	running = true
	bridge.send(NgeBridge.game_event("room_resumed"))

func _on_room_closed(reason: String) -> void:
	bridge.send(NgeBridge.game_event("room_closed", {"reason": reason}))
	_exit_game("room_closed")

func _on_room_error(code: String) -> void:
	bridge.send(NgeBridge.game_event("room_error", {"code": code}))

func _on_room_frame(frame: Dictionary) -> void:
	if str(frame.get("t", "")) == "room.relay" and str(frame.get("kind", "")) == "snapshot":
		var payload: Variant = frame.get("payload", {})
		if typeof(payload) == TYPE_DICTIONARY and payload.has("score"):
			score = int(payload["score"])

func _sync_room(delta: float) -> void:
	if room == null or not room.is_connected_to_room():
		return
	room_timer += delta
	if room_timer < 0.05:
		return
	room_timer = 0.0
	room_seq += 1
	if room.is_host():
		room.relay("snapshot", {"score": score, "tick": tick}, room_seq)
	else:
		room.relay("input", {"x": input_vector.x, "z": input_vector.y, "tick": tick}, room_seq)

# ---------------------------------------------------------------- tick loop

func _process(delta: float) -> void:
	if not running:
		return
	elapsed += delta
	tick += 1
	_read_input()
	var ctx := {
		"player": scene_result.get("player", null),
		"input": input_vector,
		"bounds": float(rules.get("bounds", 8.0)),
		"timers": timers,
	}
	for id in scene_result.get("entities", {}).keys():
		var node: Node3D = scene_result["entities"][id]
		var events := NgeBehaviors.apply(node, delta, elapsed, ctx)
		for event in events:
			if str(event.get("type", "")) == "collect":
				score += int(rules.get("collect_score", 1))
				bridge.send(NgeBridge.game_event("collect", {"entity": str(event.get("entity", "")), "score": score}))
			elif str(event.get("type", "")) == "timer":
				bridge.send(NgeBridge.game_event("timer", {"entity": str(event.get("entity", ""))}))
	timers = ctx["timers"]
	if action_game != null:
		score = action_game.score
	_sync_room(delta)

	var win_score := int(rules.get("win_score", 0))
	if win_score > 0 and score >= win_score:
		_finish("win")
		return
	var time_limit := float(rules.get("time_limit_s", 0.0))
	if time_limit > 0.0 and elapsed >= time_limit:
		_finish("timeout")
		return

	state_timer += delta
	if state_timer >= 0.1:
		state_timer = 0.0
		bridge.send(NgeBridge.game_state(tick, _state_snapshot()))

	perf_frames += 1
	perf_frame_ms += delta * 1000.0
	if delta * 1000.0 > float(NgePerfGovernor.budget_for(int(perf_state["refresh_rate"]))["frame_ms"]):
		perf_dropped += 1
	perf_timer += delta
	if perf_timer >= 1.0:
		_emit_perf_sample()

func _read_input() -> void:
	var x := 0.0
	var y := 0.0
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT):
		x -= 1.0
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):
		x += 1.0
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP):
		y -= 1.0
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		y += 1.0
	input_vector = Vector2(x, y)
	if input_vector.length() > 1.0:
		input_vector = input_vector.normalized()

func _state_snapshot() -> Dictionary:
	var player_pos := [0.0, 0.0, 0.0]
	var player: Node3D = scene_result.get("player", null)
	if player != null:
		player_pos = [player.position.x, player.position.y, player.position.z]
	var visible := {}
	for id in scene_result.get("entities", {}).keys():
		var node: Node3D = scene_result["entities"][id]
		visible[str(id)] = node.visible
	var state := {
		"score": score,
		"elapsed": elapsed,
		"player": player_pos,
		"visible": visible,
		"config": config_values,
	}
	if action_game != null:
		var game_state: Dictionary = action_game.state_snapshot()
		for key in game_state.keys():
			state[key] = game_state[key]
		state["score"] = action_game.score
		if action_game is NgeTankGame:
			# 3D tank pack supplies its own [x, y, z] player position.
			state["player"] = game_state.get("player", [0.0, 0.0, 0.0])
		else:
			state["player"] = [action_game.player_pos.x, action_game.player_pos.y, 0.0]
	return state

func _emit_perf_sample() -> void:
	if perf_frames <= 0:
		return
	var fps := float(perf_frames) / perf_timer
	var frame_ms := perf_frame_ms / float(perf_frames)
	var dropped_ratio := float(perf_dropped) / float(perf_frames)
	var rate := int(perf_state["refresh_rate"])
	bridge.send(NgeBridge.perf_sample(fps, frame_ms, dropped_ratio, rate))
	var verdict := NgePerfGovernor.evaluate(
		{"frame_ms": frame_ms, "dropped_ratio": dropped_ratio}, rate
	)
	if not verdict["within"]:
		perf_state = NgePerfGovernor.apply_verdict(perf_state, verdict)
		_apply_perf_state()
	perf_frames = 0
	perf_dropped = 0
	perf_frame_ms = 0.0
	perf_timer = 0.0

func _apply_perf_state() -> void:
	var rate := int(perf_state["refresh_rate"])
	var xr := XRServer.find_interface("OpenXR")
	if xr != null and xr.is_initialized() and xr.has_method("set_display_refresh_rate"):
		xr.set_display_refresh_rate(rate)
	var quality := str(perf_state["quality"])
	get_viewport().scaling_3d_scale = 1.0 if quality == "high" else (0.85 if quality == "medium" else 0.7)
	var steps: Array = perf_state["steps"]
	for child in world_root.get_children():
		for sub in child.get_children():
			if sub is DirectionalLight3D:
				sub.shadow_enabled = not steps.has("shadows_off") and bool(sub.get_meta("nge_shadow_allowed", false))
	bridge.send(NgeBridge.game_event("perf_degraded", {"refreshRate": rate, "quality": quality, "steps": steps, "heatWarning": perf_state["heat_warning"]}))

func _finish(outcome: String) -> void:
	_save_progress()
	running = false
	bridge.send(NgeBridge.game_exit("complete", outcome))
	get_tree().quit()

func _exit_game(reason: String) -> void:
	if running:
		_save_progress()
	running = false
	if action_game != null:
		action_game.set_host_paused(true)
	bridge.send(NgeBridge.game_exit(reason))
	get_tree().quit()
