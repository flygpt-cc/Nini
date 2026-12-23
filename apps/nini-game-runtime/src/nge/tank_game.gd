class_name NgeTankGame
extends Node3D
## Data-driven 3D tank 5v5 team deathmatch (Copper Bay) for NGE packs.
##
## Every number, map block, unit stat, AI tuning, HUD label, colour and audio
## synthesis parameter comes from the pack's `gameplay` JSON (scene) +
## `ui/hud.json`; this script is a generic interpreter of that data. The 3D
## scene (castle, houses, walls, trees, grassland, sky, sun + shadows, ten
## tanks, shells, mines, puffs) is generated procedurally from Godot primitive
## meshes (`NgeTankArt`) and the audio is synthesized (`NgeTankAudio`) — no
## external models / textures / fonts / audio assets are shipped with the pack.
##
## Logical HUD canvas: `logicalSize` (1280x720 landscape). Wider viewports
## (e.g. 19.5:9 phones) expand the logical view width edge-to-edge; narrower
## ones stay uniformly scaled and centred.
##
## Can be driven headlessly from tests through `step(delta, input)` without a
## window, mouse or keyboard (`{steer, gas, fire, mine, pause, deploy, ...}`).

signal event_emitted(name: String, payload: Dictionary)

const STICK_MARGIN_X := 120.0
const STICK_MARGIN_Y := 140.0
const STICK_RADIUS := 110.0
const STICK_TOUCH_RADIUS := 150.0
const KNOB_RADIUS := 46.0
const FIRE_MARGIN_X := 150.0
const FIRE_MARGIN_Y := 140.0
const FIRE_RADIUS := 90.0
const MINE_OFFSET_X := 230.0
const MINE_OFFSET_Y := 40.0
const MINE_RADIUS := 52.0
const PAUSE_SIZE := 56.0
const PAUSE_MARGIN := 16.0
const PAUSE_TOP := 16.0
const PANEL_WIDTH := 420.0
const MAX_FX_ENTRIES := 64

## Inner canvas: forwards `_draw()` to the owning game (HUD is drawn in the
## logical 1280x720 coordinate system with a shared draw_set_transform).
class HudCanvas extends Control:
	var game = null

	func _draw() -> void:
		if game != null:
			game._draw_hud(self)

# ---------------------------------------------------------------- data

var _configured := false
var _gameplay: Dictionary = {}
var _theme: Dictionary = {}
var _match_cfg: Dictionary = {}
var _move_cfg: Dictionary = {}
var _spawn_cfg: Dictionary = {}
var _mine_cfg: Dictionary = {}
var _camera_cfg: Dictionary = {}
var _units_cfg: Dictionary = {}
var _bot_cfg: Dictionary = {}
var _chassis: Dictionary = {}
var _guns: Dictionary = {}
var _difficulty_table: Dictionary = {}
var _difficulty_key := "normal"
var _difficulty: Dictionary = {}
var _map: Dictionary = {}
var _audio_cfg: Dictionary = {}
var _ui_cfg: Dictionary = {}
var _hud_texts: Dictionary = {}
var _logical := Vector2(1280.0, 720.0)
var _seed := 1373
var _rng := RandomNumberGenerator.new()
var _platform := "desktop"
var _allow_shadow := false
var _low_quality := false
var _build_visuals := true
var _blocks: Array = []
var _team_size := 5
var _audio: NgeTankAudio = null

# ---------------------------------------------------------------- view

var _view_scale := 1.0
var _view_offset := Vector2.ZERO
var _view_w := 1280.0
var _view_h := 720.0

# ---------------------------------------------------------------- run state

var phase := "garage" # garage | playing | paused | result
var result := ""
var paused := false
var over := false
var selected_chassis := "kestrel"
var selected_gun := "atlas"
var time := 180.0
var score := 0 # player team (blue) score, read by main.gd
var score_team: Array = [0, 0]
var units: Array = []
var shells: Array = []
var mines: Array = []
var mine_cooldown := 0.0
var feed: Array = []
var message := ""
var message_until := 0.0
var elapsed := 0.0
var clock := 0.0
var aim_angle := 0.0
var shake := 0.0
var audio_unlocked := false
var music_enabled := true
var sfx_enabled := true
var player_pos := Vector2.ZERO # (x, z); main.gd reads the snapshot's `player`
var pending_events: Array = []
var _host_paused := false

# ---------------------------------------------------------------- live input

var _touch_drive := Vector2.ZERO
var _drive_active := false
var _drive_index := -99
var _pointer_fire := false
var _fire_index := -99
var _aim_active := false
var _aim_index := -99
var _last_aim_x := 0.0
var _edge_mine := false
var _edge_pause := false
var _edge_restart := false
var _edge_deploy := false
var _edge_resume := false
var _edge_garage := false

# ---------------------------------------------------------------- visuals

var _world: Node3D = null
var _camera: Camera3D = null
var _sun: DirectionalLight3D = null
var _hud_layer: CanvasLayer = null
var _hud_canvas: HudCanvas = null
var _models: Array = []
var _shell_nodes: Array = []
var _mine_nodes: Array = []
var _puffs: Array = []
var _next_puff := 0
var _fx: Array = []

func _ready() -> void:
	if not _configured:
		return
	set_process(true)
	set_process_input(true)

# ---------------------------------------------------------------- helpers

static func _dict_of(value: Variant) -> Dictionary:
	return value if typeof(value) == TYPE_DICTIONARY else {}

static func _array_of(value: Variant) -> Array:
	return value if typeof(value) == TYPE_ARRAY else []

func _vec2_from(value: Variant, fallback: Vector2) -> Vector2:
	if typeof(value) == TYPE_ARRAY and (value as Array).size() >= 2:
		return Vector2(float(value[0]), float(value[1]))
	return fallback

func _vec3_from(value: Variant, fallback: Vector3) -> Vector3:
	if typeof(value) == TYPE_ARRAY and (value as Array).size() >= 3:
		return Vector3(float(value[0]), float(value[1]), float(value[2]))
	return fallback

func _theme_color(key: String, fallback: String) -> Color:
	return NgeTankArt.color_of(_theme.get(key, fallback), fallback)

func _hud_text(bind: String, fallback: String) -> String:
	var value: Variant = _hud_texts.get(bind, "")
	if typeof(value) == TYPE_STRING and not str(value).is_empty():
		return str(value)
	var ui_value: Variant = _ui_cfg.get(bind, "")
	if typeof(ui_value) == TYPE_STRING and not str(ui_value).is_empty():
		return str(ui_value)
	return fallback

static func _wrap_angle(v: float) -> float:
	return atan2(sin(v), cos(v))

# ---------------------------------------------------------------- setup

func setup(gameplay: Dictionary, seed_value: int = 1373, platform: String = "desktop", allow_shadow: bool = false, build_visuals: bool = true) -> void:
	_gameplay = gameplay.duplicate(true)
	_seed = seed_value
	_rng.seed = seed_value
	_platform = platform
	_allow_shadow = allow_shadow
	_low_quality = platform == "pico"
	_build_visuals = build_visuals
	_theme = _dict_of(_gameplay.get("theme", {}))
	_match_cfg = _dict_of(_gameplay.get("match", {}))
	_move_cfg = _dict_of(_match_cfg.get("move", {}))
	_spawn_cfg = _dict_of(_match_cfg.get("spawn", {}))
	_mine_cfg = _dict_of(_match_cfg.get("mine", {}))
	_camera_cfg = _dict_of(_gameplay.get("camera", {}))
	_units_cfg = _dict_of(_gameplay.get("units", {}))
	_bot_cfg = _dict_of(_units_cfg.get("bot", {}))
	_chassis = _dict_of(_gameplay.get("chassis", {}))
	_guns = _dict_of(_gameplay.get("guns", {}))
	_difficulty_table = _dict_of(_gameplay.get("difficulty", {}))
	_map = _dict_of(_gameplay.get("map", {}))
	_audio_cfg = _dict_of(_gameplay.get("audio", {}))
	_ui_cfg = _dict_of(_gameplay.get("uiBinds", {}))
	_logical = _vec2_from(_gameplay.get("logicalSize", [1280, 720]), Vector2(1280.0, 720.0))
	_team_size = int(_units_cfg.get("teamSize", 5))
	_blocks = []
	for raw in _array_of(_map.get("blocks", [])):
		if typeof(raw) == TYPE_DICTIONARY:
			var b: Dictionary = raw
			_blocks.append({
				"x": float(b.get("x", 0.0)), "z": float(b.get("z", 0.0)),
				"w": float(b.get("w", 1.0)), "d": float(b.get("d", 1.0)),
				"h": float(b.get("h", 1.0))
			})
	var defaults := _dict_of(_gameplay.get("defaults", {}))
	selected_chassis = _normalize_chassis(str(defaults.get("chassis", "kestrel")))
	selected_gun = _normalize_gun(str(defaults.get("gun", "atlas")))
	_parse_difficulty("normal")
	time = float(_match_cfg.get("timeLimit", 180.0))
	if _audio == null:
		_audio = NgeTankAudio.new()
		_audio.name = "TankAudio"
		add_child(_audio)
	_audio.setup(_audio_cfg, {"music": music_enabled, "sfx": sfx_enabled})
	_configured = true
	return_to_garage(false)
	if _build_visuals:
		_build_visuals_scene()
	set_process(true)
	set_process_input(true)

func _normalize_chassis(raw: String) -> String:
	var key := raw
	if key == "light" or key == "swift":
		key = "kestrel"
	elif key == "heavy" or key == "bison":
		key = "bison"
	if _chassis.has(key):
		return key
	if _chassis.has("kestrel"):
		return "kestrel"
	for k in _chassis.keys():
		return str(k)
	return key

func _normalize_gun(raw: String) -> String:
	var key := raw
	if key == "power" or key == "impact" or key == "atlas":
		key = "atlas"
	elif key == "rapid" or key == "pulse":
		key = "pulse"
	if _guns.has(key):
		return key
	if _guns.has("atlas"):
		return "atlas"
	for k in _guns.keys():
		return str(k)
	return key

func _parse_difficulty(key: String) -> void:
	_difficulty_key = key
	var table := _dict_of(_difficulty_table.get(key, {}))
	if table.is_empty():
		table = {"botDamageScale": 1.0, "botCycleScale": 1.0, "botSpeedScale": 1.0, "botSpreadScale": 1.0}
	_difficulty = table

func apply_config(config: Dictionary) -> void:
	if not _configured:
		return
	_parse_difficulty(str(config.get("difficulty", _difficulty_key)))
	music_enabled = bool(config.get("music", music_enabled))
	sfx_enabled = bool(config.get("sfx", sfx_enabled))
	if _audio != null:
		_audio.apply_config({"music": music_enabled, "sfx": sfx_enabled, "difficulty": _difficulty_key})

func apply_hud(hud: Variant) -> void:
	if typeof(hud) != TYPE_DICTIONARY:
		return
	for item in _array_of((hud as Dictionary).get("elements", [])):
		if typeof(item) != TYPE_DICTIONARY:
			continue
		var bind := str((item as Dictionary).get("bind", ""))
		if bind.is_empty():
			continue
		_hud_texts[bind] = str((item as Dictionary).get("text", ""))

func set_host_paused(value: bool) -> void:
	_host_paused = value
	if _audio != null:
		_audio.set_paused(value or phase == "paused")

func unlock_audio() -> void:
	if _audio == null or audio_unlocked:
		return
	audio_unlocked = true
	_audio.unlock()
	_emit("audio_unlocked", {"bgmPlaying": _audio.is_bgm_playing()})

func _play_sfx(name: String) -> void:
	if _audio != null:
		_audio.play_sfx(name)

func current_chassis() -> Dictionary:
	return _dict_of(_chassis.get(selected_chassis, {}))

func current_gun() -> Dictionary:
	return _dict_of(_guns.get(selected_gun, {}))

# ---------------------------------------------------------------- view metrics

func _view_metrics_for(vp: Vector2) -> Dictionary:
	if vp.x <= 0.0001 or vp.y <= 0.0001:
		return {"scale": 1.0, "offset": Vector2.ZERO, "view_w": _logical.x, "view_h": _logical.y}
	var scale_factor := minf(vp.x / _logical.x, vp.y / _logical.y)
	if scale_factor <= 0.0001:
		return {"scale": 1.0, "offset": Vector2.ZERO, "view_w": _logical.x, "view_h": _logical.y}
	var natural_w := vp.x / scale_factor
	if natural_w > _logical.x:
		return {"scale": scale_factor, "offset": Vector2.ZERO, "view_w": natural_w, "view_h": _logical.y}
	return {
		"scale": scale_factor,
		"offset": (vp - _logical * scale_factor) * 0.5,
		"view_w": _logical.x,
		"view_h": _logical.y,
	}

func _viewport_size() -> Vector2:
	var vp := Vector2.ZERO
	if is_inside_tree():
		var v := get_viewport()
		if v != null:
			vp = v.get_visible_rect().size
	if vp.x <= 1.0 or vp.y <= 1.0:
		vp = _logical
	return vp

func _refresh_view(vp: Vector2 = Vector2.ZERO) -> void:
	if vp.x <= 1.0 or vp.y <= 1.0:
		vp = _viewport_size()
	var metrics := _view_metrics_for(vp)
	_view_scale = float(metrics["scale"])
	_view_offset = Vector2(metrics["offset"])
	_view_w = float(metrics["view_w"])
	_view_h = float(metrics["view_h"])

func _to_logical(pos: Vector2) -> Vector2:
	_refresh_view()
	if _view_scale <= 0.0001:
		return pos
	return (pos - _view_offset) / _view_scale

# ---------------------------------------------------------------- layouts

func _stick_center() -> Vector2:
	return Vector2(STICK_MARGIN_X, _view_h - STICK_MARGIN_Y)

func _fire_center() -> Vector2:
	return Vector2(_view_w - FIRE_MARGIN_X, _view_h - FIRE_MARGIN_Y)

func _mine_center() -> Vector2:
	return Vector2(_view_w - FIRE_MARGIN_X - MINE_OFFSET_X, _view_h - FIRE_MARGIN_Y + MINE_OFFSET_Y)

func _pause_button_rect() -> Rect2:
	return Rect2(_view_w - PAUSE_MARGIN - PAUSE_SIZE, PAUSE_TOP, PAUSE_SIZE, PAUSE_SIZE)

func _garage_layout() -> Dictionary:
	var panel_x := _view_w - PANEL_WIDTH
	var pad := 32.0
	var bx := panel_x + pad
	var inner_w := PANEL_WIDTH - pad * 2.0
	var half := (inner_w - 10.0) * 0.5
	var chassis_btns_y := 186.0
	var gun_label_y := 276.0
	var gun_btns_y := 292.0
	var hint_y := 374.0
	var deploy_y := 408.0
	return {
		"panel": Rect2(panel_x, 0.0, PANEL_WIDTH, _view_h),
		"pad_x": bx,
		"inner_w": inner_w,
		"eyebrow_y": 102.0,
		"title_y": 206.0,
		"subtitle_y": 252.0,
		"chassis_label_y": 166.0,
		"light": Rect2(bx, chassis_btns_y, half, 54.0),
		"heavy": Rect2(bx + half + 10.0, chassis_btns_y, half, 54.0),
		"gun_label_y": gun_label_y,
		"power": Rect2(bx, gun_btns_y, half, 54.0),
		"rapid": Rect2(bx + half + 10.0, gun_btns_y, half, 54.0),
		"hint_y": hint_y,
		"deploy": Rect2(bx, deploy_y, inner_w, 62.0),
	}

func _pause_layout() -> Dictionary:
	var cx := _view_w * 0.5
	return {
		"resume": Rect2(cx - 170.0, 336.0, 340.0, 62.0),
		"garage": Rect2(cx - 170.0, 416.0, 340.0, 54.0),
	}

func _result_layout() -> Dictionary:
	var cx := _view_w * 0.5
	return {
		"cx": cx,
		"board": Rect2(cx - 390.0, 236.0, 780.0, 278.0),
		"again": Rect2(cx - 360.0, 552.0, 340.0, 62.0),
		"garage": Rect2(cx + 20.0, 552.0, 340.0, 62.0),
	}

func _resume_rect() -> Rect2:
	return _pause_layout()["resume"]

func _again_rect() -> Rect2:
	return _result_layout()["again"]

func _garage_rect() -> Rect2:
	if phase == "paused":
		return _pause_layout()["garage"]
	return _result_layout()["garage"]

# ---------------------------------------------------------------- events

func drain_events() -> Array:
	var out := pending_events.duplicate()
	pending_events.clear()
	return out

func _emit(name: String, payload: Dictionary = {}) -> void:
	pending_events.append({"name": name, "payload": payload})

# ---------------------------------------------------------------- selection / flow

func select_chassis(raw: String) -> void:
	var key := _normalize_chassis(raw)
	if not _chassis.has(key):
		return
	var changed := key != selected_chassis
	selected_chassis = key
	_apply_equip_visual()
	if changed:
		_emit("equip", {"chassis": selected_chassis, "gun": selected_gun})
		_play_sfx("ui")

func select_gun(raw: String) -> void:
	var key := _normalize_gun(raw)
	if not _guns.has(key):
		return
	var changed := key != selected_gun
	selected_gun = key
	_apply_equip_visual()
	if changed:
		_emit("equip", {"chassis": selected_chassis, "gun": selected_gun})
		_play_sfx("ui")

func _clear_input_state() -> void:
	_touch_drive = Vector2.ZERO
	_drive_active = false
	_drive_index = -99
	_pointer_fire = false
	_fire_index = -99
	_aim_active = false
	_aim_index = -99
	_last_aim_x = 0.0
	_edge_mine = false
	_edge_pause = false
	_edge_restart = false
	_edge_deploy = false
	_edge_resume = false
	_edge_garage = false

func _clear_edges() -> void:
	_edge_mine = false
	_edge_pause = false
	_edge_restart = false
	_edge_deploy = false
	_edge_resume = false
	_edge_garage = false

func return_to_garage(emit_event: bool = true) -> void:
	units.clear()
	shells.clear()
	mines.clear()
	mine_cooldown = 0.0
	feed.clear()
	message = ""
	message_until = 0.0
	time = float(_match_cfg.get("timeLimit", 180.0))
	score_team = [0, 0]
	score = 0
	result = ""
	over = false
	paused = false
	phase = "garage"
	aim_angle = 0.0
	shake = 0.0
	player_pos = Vector2.ZERO
	_fx.clear()
	_hide_fx()
	_clear_input_state()
	if _audio != null:
		_audio.set_paused(false)
	_apply_equip_visual()
	if emit_event:
		_emit("garage", {})

func start_match(is_restart: bool = false) -> void:
	var chassis := current_chassis()
	var gun := current_gun()
	_parse_difficulty(_difficulty_key)
	over = false
	phase = "playing"
	result = ""
	paused = false
	time = float(_match_cfg.get("timeLimit", 180.0))
	score_team = [0, 0]
	score = 0
	shells.clear()
	mines.clear()
	mine_cooldown = 0.0
	feed.clear()
	message = ""
	message_until = 0.0
	elapsed = 0.0
	aim_angle = 0.0
	shake = 0.0
	_fx.clear()
	_hide_fx()
	_clear_input_state()
	units.clear()
	var names := _array_of(_units_cfg.get("names", ["You", "Echo", "Finch", "Jet", "Vega", "Ash", "Rook", "Drift", "Sable", "Hex"]))
	var ammo_max := int(_match_cfg.get("ammo", 6))
	for i in names.size():
		var team := 1 if i >= _team_size else 0
		var is_hero := i == 0
		var unit := {
			"name": str(names[i]),
			"i": i,
			"team": team,
			"kills": 0, "deaths": 0, "shots": 0,
			"maxHp": float(chassis.get("maxHp", 155.0)) if is_hero else float(_bot_cfg.get("maxHp", 120.0)),
			"damage": float(gun.get("damage", 70.0)) if is_hero else float(_bot_cfg.get("damage", 42.0)) * float(_difficulty.get("botDamageScale", 1.0)),
			"cycle": float(gun.get("cycle", 1.08)) if is_hero else float(_bot_cfg.get("cycle", 2.1)) * float(_difficulty.get("botCycleScale", 1.0)),
			"top": float(chassis.get("top", 11.0)) if is_hero else float(_bot_cfg.get("top", 7.0)) * float(_difficulty.get("botSpeedScale", 1.0)),
			"x": 0.0, "z": 0.0, "yaw": 0.0, "aim": 0.0, "hp": 0.0, "speed": 0.0, "travel": 0.0,
			"ammo": ammo_max, "cool": 0.0, "shield": 0.0,
			"think": 0.0, "target": -1, "way": null, "flash": 0.0, "wait": 0.0
		}
		units.append(unit)
	for u in units:
		_spawn_unit(u)
	if _audio != null:
		_audio.set_paused(_host_paused)
	_apply_equip_visual()
	if is_restart:
		_emit("restarted", {"chassis": selected_chassis, "gun": selected_gun, "score": 0})
	else:
		_emit("match_started", {"chassis": selected_chassis, "gun": selected_gun})
	_play_sfx("ui")

func toggle_pause() -> void:
	if phase == "playing":
		phase = "paused"
		paused = true
		if _audio != null:
			_audio.set_paused(true)
		_clear_input_state()
		_emit("paused", {"paused": true})
		_play_sfx("ui")
	elif phase == "paused":
		resume_match()

func resume_match() -> void:
	if phase != "paused":
		return
	phase = "playing"
	paused = false
	if _audio != null:
		_audio.set_paused(_host_paused)
	_emit("resumed", {"paused": false})
	_play_sfx("ui")

# ---------------------------------------------------------------- geometry helpers

func _solid(x: float, z: float, radius: float = 0.0) -> bool:
	for b in _blocks:
		if absf(x - float(b["x"])) < float(b["w"]) * 0.5 + radius and absf(z - float(b["z"])) < float(b["d"]) * 0.5 + radius:
			return true
	return false

func _dist(a: Dictionary, b: Dictionary) -> float:
	var dx := float(a["x"]) - float(b["x"])
	var dz := float(a["z"]) - float(b["z"])
	return sqrt(dx * dx + dz * dz)

func _dist_point(u: Dictionary, x: float, z: float) -> float:
	var dx := float(u["x"]) - x
	var dz := float(u["z"]) - z
	return sqrt(dx * dx + dz * dz)

func _point_dist_unit(x: float, z: float, v: Dictionary) -> float:
	var dx := x - float(v["x"])
	var dz := z - float(v["z"])
	return sqrt(dx * dx + dz * dz)

func _clear_to_point(u: Dictionary, tx: float, tz: float, radius: float = 0.0) -> bool:
	var ax := float(u["x"])
	var az := float(u["z"])
	var dx := tx - ax
	var dz := tz - az
	var d := sqrt(dx * dx + dz * dz)
	var n := d / float(_bot_cfg.get("clearStep", 1.3))
	var i := 1.0
	while i < n:
		var f := i / n
		if _solid(ax + dx * f, az + dz * f, radius):
			return false
		i += 1.0
	return true

func _clear_to_unit(u: Dictionary, v: Dictionary, radius: float = 0.0) -> bool:
	return _clear_to_point(u, float(v["x"]), float(v["z"]), radius)

# ---------------------------------------------------------------- match simulation

func _spawn_free(x: float, z: float) -> bool:
	if _solid(x, z, float(_spawn_cfg.get("freeRadius", 1.9))):
		return false
	for v in units:
		if float(v["hp"]) > 0.0 and _point_dist_unit(x, z, v) < float(_spawn_cfg.get("unitFreeRadius", 3.8)):
			return false
	return true

func _spawn_unit(u: Dictionary) -> void:
	var team := int(u["team"])
	var s := -1.0 if team == 1 else 1.0
	var lanes := _array_of(_spawn_cfg.get("lanesX", [0, -23, 23, -5, 5]))
	var x := float(lanes[int(u["i"]) % lanes.size()])
	var z := s * (float(_spawn_cfg.get("zFar", 31.0)) if absf(x) > float(_spawn_cfg.get("laneFarX", 10.0)) else float(_spawn_cfg.get("zNear", 35.0)))
	if not _spawn_free(x, z):
		var done := false
		for row in _array_of(_spawn_cfg.get("fallbackRows", [41, 31, 26])):
			for lane in _array_of(_spawn_cfg.get("fallbackLanes", [0, -5, 5, -12, 12, -22, 22, -30, 30])):
				x = float(lane)
				z = float(row) * s
				if _spawn_free(x, z):
					done = true
					break
			if done:
				break
	var yaw := PI if team == 1 else 0.0
	u["x"] = x
	u["z"] = z
	u["yaw"] = yaw
	u["aim"] = yaw
	u["hp"] = float(u["maxHp"])
	u["speed"] = 0.0
	u["travel"] = 0.0
	u["ammo"] = int(_match_cfg.get("ammo", 6))
	u["cool"] = 0.0
	u["shield"] = float(_match_cfg.get("shieldTime", 1.6))
	u["think"] = 0.0
	u["target"] = -1
	u["way"] = null
	u["flash"] = 0.0
	u["wait"] = 0.0

func _unit_free(u: Dictionary, x: float, z: float) -> bool:
	if _solid(x, z, float(_move_cfg.get("solidRadius", 1.62))):
		return false
	for v in units:
		if v != u and float(v["hp"]) > 0.0 and _point_dist_unit(x, z, v) < float(_move_cfg.get("unitRadius", 3.2)):
			return false
	return true

func move_unit(u: Dictionary, steer: float, gas: float, dt: float) -> void:
	u["yaw"] = _wrap_angle(float(u["yaw"]) + steer * float(_move_cfg.get("turnRate", 2.0)) * dt)
	u["speed"] = float(u["speed"]) + (gas * float(u["top"]) - float(u["speed"])) * minf(1.0, dt * float(_move_cfg.get("accel", 6.0)))
	var step := float(u["speed"]) * dt
	var ox := float(u["x"])
	var oz := float(u["z"])
	var nx := ox + sin(float(u["yaw"])) * step
	var nz := oz - cos(float(u["yaw"])) * step
	if _unit_free(u, nx, oz):
		u["x"] = nx
	if _unit_free(u, float(u["x"]), nz):
		u["z"] = nz
	var moved := sqrt(pow(float(u["x"]) - ox, 2.0) + pow(float(u["z"]) - oz, 2.0))
	u["travel"] = float(u["travel"]) + moved * signf(step)
	if moved < absf(step) * float(_move_cfg.get("blockedStopRatio", 0.15)):
		u["speed"] = 0.0

func _player_muzzle() -> float:
	var gun := current_gun()
	if gun.has("muzzle"):
		return float(gun["muzzle"])
	return 3.71

func fire_unit(u: Dictionary, angle: float) -> void:
	if float(u["cool"]) > 0.0:
		return
	u["shots"] = int(u["shots"]) + 1
	u["ammo"] = int(u["ammo"]) - 1
	u["cool"] = float(u["cycle"]) if int(u["ammo"]) > 0 else float(_match_cfg.get("reloadTime", 3.3))
	shells.append({"owner": int(u["i"]), "x": float(u["x"]), "z": float(u["z"]), "angle": angle})
	var idx := int(u["i"])
	_emit("fire", {
		"unit": idx, "name": str(u["name"]), "team": int(u["team"]),
		"x": snappedf(float(u["x"]), 0.01), "z": snappedf(float(u["z"]), 0.01),
		"angle": snappedf(angle, 0.001), "ammo": int(u["ammo"])
	})
	var muzzle := _player_muzzle() if idx == 0 else 3.71
	_burst_fx(float(u["x"]) + sin(angle) * muzzle, float(u["z"]) - cos(angle) * muzzle, false)
	if idx == 0 or (not units.is_empty() and _dist(u, units[0]) < float(_bot_cfg.get("sfxHearRange", 26.0))):
		_play_sfx("fire")
	if idx == 0:
		shake = maxf(shake, float(_camera_cfg.get("shakeAmp", 0.22)))

func damage_unit(v: Dictionary, a: Dictionary, amount: float) -> void:
	v["hp"] = maxf(0.0, float(v["hp"]) - amount)
	v["flash"] = float(_match_cfg.get("flashTime", 0.26))
	_emit("hit", {
		"victim": int(v["i"]), "victimName": str(v["name"]),
		"attacker": int(a["i"]), "attackerName": str(a["name"]),
		"amount": snappedf(amount, 0.01), "hp": snappedf(float(v["hp"]), 0.01)
	})
	if int(a["i"]) == 0:
		message = "%s -%d" % [_hud_text("hit", "HIT"), int(round(amount))]
		message_until = time - float(_match_cfg.get("hitNoticeTime", 0.45))
	if int(v["i"]) == 0 or int(a["i"]) == 0:
		_play_sfx("hit")
	if float(v["hp"]) <= 0.0:
		v["wait"] = float(_match_cfg.get("respawnTime", 4.0))
		v["deaths"] = int(v["deaths"]) + 1
		a["kills"] = int(a["kills"]) + 1
		var t := int(a["team"])
		score_team[t] = int(score_team[t]) + 1
		score = int(score_team[0])
		feed.insert(0, "%s  >  %s" % [str(a["name"]), str(v["name"])])
		while feed.size() > 3:
			feed.pop_back()
		_emit("kill", {
			"victim": int(v["i"]), "victimName": str(v["name"]),
			"attacker": int(a["i"]), "attackerName": str(a["name"]),
			"team": t, "score": int(score_team[t]),
			"scoreByTeam": [int(score_team[0]), int(score_team[1])],
			"kills": int(a["kills"])
		})
		_burst_fx(float(v["x"]), float(v["z"]), true)
		if int(v["i"]) == 0 or int(a["i"]) == 0:
			_play_sfx("kill")
			shake = maxf(shake, float(_camera_cfg.get("shakeAmp", 0.22)) * 1.4)
		if int(a["i"]) == 0:
			message = "%s  ·  %s" % [_hud_text("destroyed", "DESTROYED"), str(v["name"])]
			message_until = time - float(_match_cfg.get("killNoticeTime", 2.0))

func lay_mine() -> void:
	if over or phase != "playing" or units.is_empty():
		return
	var player: Dictionary = units[0]
	if float(player["hp"]) <= 0.0 or mine_cooldown > 0.0:
		return
	mines.append({"x": float(player["x"]), "z": float(player["z"]), "age": 0.0})
	mine_cooldown = float(_mine_cfg.get("cooldown", 15.0))
	player["shots"] = int(player["shots"]) + 1
	_emit("mine", {"x": snappedf(float(player["x"]), 0.01), "z": snappedf(float(player["z"]), 0.01), "cooldown": mine_cooldown})
	_play_sfx("ui")

func _bot_step(u: Dictionary, dt: float) -> void:
	u["think"] = float(u["think"]) - dt
	if float(u["think"]) <= 0.0:
		u["think"] = float(_bot_cfg.get("thinkInterval", 0.24))
		var enemies: Array = []
		for v in units:
			if int(v["team"]) != int(u["team"]) and float(v["hp"]) > 0.0:
				enemies.append(v)
		var sorted_enemies: Array = []
		while not enemies.is_empty():
			var best_idx := 0
			for j in range(1, enemies.size()):
				if _dist(u, enemies[j]) < _dist(u, enemies[best_idx]):
					best_idx = j
			sorted_enemies.append(enemies[best_idx])
			enemies.remove_at(best_idx)
		enemies = sorted_enemies
		var found := -1
		for v in enemies:
			if _dist(u, v) < float(_bot_cfg.get("detectRange", 48.0)) and _clear_to_unit(u, v, 0.0):
				found = int(v["i"])
				break
		u["target"] = found
		if found < 0:
			var goal_x := 0.0
			var goal_z := 0.0
			if not enemies.is_empty():
				goal_x = float(enemies[0]["x"])
				goal_z = float(enemies[0]["z"])
			var goal_r := float(_bot_cfg.get("goalRadius", 1.7))
			if _clear_to_point(u, goal_x, goal_z, goal_r):
				u["way"] = {"x": goal_x, "z": goal_z}
			else:
				var way: Variant = u["way"]
				var need := way == null
				if not need and typeof(way) == TYPE_DICTIONARY:
					var w: Dictionary = way
					need = (
						_dist_point(u, float(w["x"]), float(w["z"])) < float(_bot_cfg.get("waypointMargin", 3.0))
						or absf(float(u["speed"])) < float(_bot_cfg.get("blockedSpeed", 0.2))
						or not _clear_to_point(u, float(w["x"]), float(w["z"]), float(_bot_cfg.get("clearRadius", 1.6)))
					)
				elif not need:
					need = true
				if need:
					var best: Variant = null
					var best_cost := 1.0e12
					for wx in _array_of(_bot_cfg.get("waypointsX", [-23, 0, 23])):
						for wz in _array_of(_bot_cfg.get("waypointsZ", [-31, -6, 6, 31])):
							var px := float(wx)
							var pz := float(wz)
							if _dist_point(u, px, pz) <= float(_bot_cfg.get("waypointMinDistance", 4.0)):
								continue
							if not _clear_to_point(u, px, pz, goal_r):
								continue
							var cost := sqrt(pow(px - goal_x, 2.0) + pow(pz - goal_z, 2.0)) + _rng.randf() * float(_bot_cfg.get("waypointCostJitter", 14.0))
							if cost < best_cost:
								best_cost = cost
								best = {"x": px, "z": pz}
					if best == null:
						best = {"x": goal_x, "z": goal_z}
					u["way"] = best
	var target_i := int(u["target"])
	var v: Dictionary = {}
	if target_i >= 0 and target_i < units.size():
		v = units[target_i]
	elif typeof(u["way"]) == TYPE_DICTIONARY:
		v = u["way"]
	if v.is_empty():
		return
	var a := atan2(float(v["x"]) - float(u["x"]), float(u["z"]) - float(v["z"]))
	var turn := _wrap_angle(a - float(u["yaw"]))
	var err := _wrap_angle(a - float(u["aim"]))
	var rate := float(_bot_cfg.get("aimRate", 2.6)) * dt
	u["aim"] = _wrap_angle(float(u["aim"]) + clampf(err, -rate, rate))
	var dist_v := _dist_point(u, float(v["x"]), float(v["z"]))
	var gas := 0.0
	if absf(turn) < 1.0 and (target_i < 0 or dist_v > float(_bot_cfg.get("keepDistance", 13.0))):
		gas = 1.0
	move_unit(u, clampf(turn * float(_bot_cfg.get("steerGain", 2.0)), -1.0, 1.0), gas, dt)
	if target_i >= 0 and float(v.get("hp", 0.0)) > 0.0 and absf(err) < float(_bot_cfg.get("fireArc", 0.055)):
		var spread := float(_bot_cfg.get("fireSpread", 0.11)) * float(_difficulty.get("botSpreadScale", 1.0))
		fire_unit(u, a + (_rng.randf() - 0.5) * spread)

func _sim_step(dt: float, steer: float, gas: float, fire: bool) -> void:
	if over:
		return
	time = maxf(0.0, time - dt)
	for idx in units.size():
		var u: Dictionary = units[idx]
		if float(u["hp"]) <= 0.0:
			u["wait"] = float(u["wait"]) - dt
			if float(u["wait"]) <= 0.0:
				_spawn_unit(u)
				_emit("respawn", {"unit": int(u["i"]), "name": str(u["name"])})
			continue
		u["cool"] = maxf(0.0, float(u["cool"]) - dt)
		if float(u["cool"]) <= 0.0 and int(u["ammo"]) <= 0:
			u["ammo"] = int(_match_cfg.get("ammo", 6))
		u["shield"] = float(u["shield"]) - dt
		u["flash"] = float(u["flash"]) - dt
		if int(u["i"]) != 0:
			_bot_step(u, dt)
		else:
			u["aim"] = aim_angle
			move_unit(u, steer, gas, dt)
			if fire:
				fire_unit(u, aim_angle)
	# shells
	var shell_speed := float(_match_cfg.get("shellSpeed", 62.0))
	var shell_radius := float(_match_cfg.get("shellRadius", 1.65))
	var bounds_x := float(_match_cfg.get("shellBoundsX", 45.0))
	var bounds_z := float(_match_cfg.get("shellBoundsZ", 48.0))
	var score_limit := int(_match_cfg.get("scoreLimit", 30))
	var j := shells.size() - 1
	while j >= 0:
		var b: Dictionary = shells[j]
		var owner_i := int(b["owner"])
		var a: Dictionary = units[owner_i]
		b["x"] = float(b["x"]) + sin(float(b["angle"])) * dt * shell_speed
		b["z"] = float(b["z"]) - cos(float(b["angle"])) * dt * shell_speed
		var victim: Dictionary = {}
		for u in units:
			if int(u["team"]) != int(a["team"]) and float(u["hp"]) > 0.0 and _point_dist_unit(float(b["x"]), float(b["z"]), u) < shell_radius:
				victim = u
				break
		if victim.is_empty() and not _solid(float(b["x"]), float(b["z"]), 0.0) and absf(float(b["x"])) < bounds_x and absf(float(b["z"])) < bounds_z:
			j -= 1
			continue
		shells.remove_at(j)
		_emit("impact", {"owner": owner_i, "x": snappedf(float(b["x"]), 0.01), "z": snappedf(float(b["z"]), 0.01)})
		_burst_fx(float(b["x"]), float(b["z"]), false)
		if not victim.is_empty() and float(victim["shield"]) <= 0.0:
			damage_unit(victim, a, float(a["damage"]))
			if int(score_team[int(a["team"])]) >= score_limit:
				break
		j -= 1
	# mines
	mine_cooldown = maxf(0.0, mine_cooldown - dt)
	var mine_i := mines.size() - 1
	while mine_i >= 0 and maxi(int(score_team[0]), int(score_team[1])) < score_limit:
		var mine: Dictionary = mines[mine_i]
		mine["age"] = float(mine["age"]) + dt
		if float(mine["age"]) < float(_mine_cfg.get("armDelay", 1.0)):
			mine_i -= 1
			continue
		var target: Dictionary = {}
		for u in units:
			if int(u["team"]) == 1 and float(u["hp"]) > 0.0 and float(u["shield"]) <= 0.0 and _point_dist_unit(float(mine["x"]), float(mine["z"]), u) < float(_mine_cfg.get("triggerRadius", 2.6)):
				target = u
				break
		if target.is_empty() and float(mine["age"]) < float(_mine_cfg.get("lifetime", 45.0)):
			mine_i -= 1
			continue
		mines.remove_at(mine_i)
		if not target.is_empty():
			_emit("detonate", {"x": snappedf(float(mine["x"]), 0.01), "z": snappedf(float(mine["z"]), 0.01), "target": int(target["i"])})
			_burst_fx(float(mine["x"]), float(mine["z"]), true)
			_play_sfx("detonate")
			shake = maxf(shake, float(_camera_cfg.get("shakeAmp", 0.22)) * 1.6)
			damage_unit(target, units[0], float(_mine_cfg.get("damage", 125.0)))
		mine_i -= 1
	if time <= 0.0 or maxi(int(score_team[0]), int(score_team[1])) >= score_limit:
		_finish_match()

func _finish_match() -> void:
	if phase == "result":
		return
	over = true
	phase = "result"
	if int(score_team[0]) > int(score_team[1]):
		result = "victory"
	elif int(score_team[0]) < int(score_team[1]):
		result = "defeat"
	else:
		result = "draw"
	var player: Dictionary = units[0] if not units.is_empty() else {}
	var score_limit := int(_match_cfg.get("scoreLimit", 30))
	var reason := "score" if maxi(int(score_team[0]), int(score_team[1])) >= score_limit else "timeout"
	_emit("end", {
		"result": result,
		"score": [int(score_team[0]), int(score_team[1])],
		"kills": int(player.get("kills", 0)),
		"shots": int(player.get("shots", 0)),
		"elapsed": snappedf(elapsed, 0.01),
		"reason": reason
	})
	_play_sfx("victory" if result == "victory" else ("defeat" if result == "defeat" else "ui"))
	_clear_input_state()

func _simulate(delta: float, steer: float, gas: float, fire: bool) -> void:
	var rate := float(_match_cfg.get("substepsPerSecond", 90.0))
	var steps := maxi(1, int(ceil(delta * rate)))
	var dt := delta / float(steps)
	for s in steps:
		_sim_step(dt, steer, gas, fire)
		if phase != "playing":
			break

# ---------------------------------------------------------------- effects

func _burst_fx(world_x: float, world_z: float, big: bool) -> void:
	var y := 1.85
	if big:
		_spawn_fx(world_x, y, world_z, "#ffca68", 7.0, 0.34, true, Vector3(0.0, 0.45, 0.0))
		_spawn_fx(world_x, y, world_z, "#392f2a", 4.0, 1.6, false, Vector3(0.0, 1.1, 0.0))
		for i in 3:
			var a := TAU * float(i) / 3.0
			_spawn_fx(world_x + 1.25 * cos(a), 1.0, world_z + 1.25 * sin(a), "#ff6719", 3.8, 0.45, true, Vector3(0.0, 0.5, 0.0))
			_spawn_fx(world_x + 1.25 * cos(a), 1.5, world_z + 1.25 * sin(a), "#554c43", 2.8, 1.2, false, Vector3(0.0, 1.1, 0.0))
	else:
		_spawn_fx(world_x, y, world_z, "#ffca68", 2.1, 0.14, true, Vector3(0.0, 0.45, 0.0))
		_spawn_fx(world_x, y, world_z, "#d8d0bd", 1.65, 0.55, false, Vector3(0.0, 1.1, 0.0))

func _spawn_fx(x: float, y: float, z: float, hex_color: String, size: float, life: float, hot: bool, vel: Vector3) -> void:
	var entry := {
		"pos": Vector3(x, y, z), "vel": vel, "size": size, "life": life, "t": 0.0,
		"color": hex_color, "hot": hot, "node": null, "mat": null
	}
	if not _puffs.is_empty():
		var cap := mini(_puffs.size(), MAX_FX_ENTRIES)
		while _fx.size() >= cap:
			var old: Dictionary = _fx.pop_front()
			if old["node"] != null:
				(old["node"] as MeshInstance3D).visible = false
		var pool_entry: Dictionary = _puffs[_next_puff % _puffs.size()]
		_next_puff += 1
		entry["node"] = pool_entry["node"]
		entry["mat"] = pool_entry["mat"]
		_apply_fx_visual(entry)
	else:
		while _fx.size() >= MAX_FX_ENTRIES:
			_fx.pop_front()
	_fx.append(entry)

func _apply_fx_visual(entry: Dictionary) -> void:
	var node: MeshInstance3D = entry["node"]
	if node == null:
		return
	node.visible = true
	node.position = entry["pos"]
	var k := clampf(float(entry["t"]) / maxf(0.01, float(entry["life"])), 0.0, 1.0)
	var s := float(entry["size"]) * (1.0 + k * 0.85)
	node.scale = Vector3(s, s, s)
	var mat: StandardMaterial3D = entry["mat"]
	if mat != null:
		var col := Color.from_string(str(entry["color"]), Color.WHITE)
		var alpha := (1.0 - k) * (1.0 if bool(entry["hot"]) else 0.56)
		mat.albedo_color = Color(col.r, col.g, col.b, clampf(alpha, 0.0, 1.0))
		mat.blend_mode = BaseMaterial3D.BLEND_MODE_ADD if bool(entry["hot"]) else BaseMaterial3D.BLEND_MODE_MIX

func _update_fx(delta: float) -> void:
	var kept: Array = []
	for entry in _fx:
		entry["t"] = float(entry["t"]) + delta
		if float(entry["t"]) >= float(entry["life"]):
			if entry["node"] != null:
				(entry["node"] as MeshInstance3D).visible = false
			continue
		entry["pos"] = Vector3(entry["pos"]) + Vector3(entry["vel"]) * delta
		_apply_fx_visual(entry)
		kept.append(entry)
	_fx = kept

func _hide_fx() -> void:
	for entry in _fx:
		if entry["node"] != null:
			(entry["node"] as MeshInstance3D).visible = false
	_fx.clear()
	for p in _puffs:
		if p["node"] != null:
			(p["node"] as MeshInstance3D).visible = false

# ---------------------------------------------------------------- state snapshot

func phase_name() -> String:
	return phase

func _locked_target() -> Variant:
	if phase != "playing" or units.is_empty():
		return null
	var p: Dictionary = units[0]
	if float(p["hp"]) <= 0.0:
		return null
	var shell_radius := float(_match_cfg.get("shellRadius", 1.65))
	for v in units:
		if int(v["team"]) == 0 or float(v["hp"]) <= 0.0:
			continue
		var d := _dist(p, v)
		if d < 0.01:
			continue
		var a := atan2(float(v["x"]) - float(p["x"]), float(v["z"]) - float(p["z"]))
		if absf(_wrap_angle(a - aim_angle)) < atan2(shell_radius, d) and _clear_to_unit(p, v, 0.0):
			return v
	return null

func _notice_text() -> String:
	if units.is_empty():
		return ""
	var p: Dictionary = units[0]
	if float(p["hp"]) <= 0.0:
		return "%s %d" % [_hud_text("respawn", "RESPAWN"), int(ceil(float(p["wait"])))]
	if time > message_until and not message.is_empty():
		return message
	return ""

func state_snapshot() -> Dictionary:
	var unit_list: Array = []
	for u in units:
		unit_list.append({
			"i": int(u["i"]), "name": str(u["name"]), "team": int(u["team"]),
			"hp": int(round(float(u["hp"]))), "maxHp": int(round(float(u["maxHp"]))),
			"kills": int(u["kills"]), "deaths": int(u["deaths"]),
			"x": snappedf(float(u["x"]), 0.01), "z": snappedf(float(u["z"]), 0.01),
			"alive": float(u["hp"]) > 0.0
		})
	var p: Dictionary = units[0] if not units.is_empty() else {}
	var px := float(p.get("x", 0.0))
	var pz := float(p.get("z", 0.0))
	var ph := float(p.get("hp", 0.0))
	var p_max := float(p.get("maxHp", 0.0))
	var audio_stats: Dictionary = _audio.stats() if _audio != null else {}
	var chassis := current_chassis()
	var gun := current_gun()
	return {
		"game": "copper-bay",
		"phase": phase,
		"title": str(_gameplay.get("title", "COPPER BAY")),
		"orientation": str(_gameplay.get("orientation", "landscape")),
		"logicalWidth": int(_logical.x),
		"logicalHeight": int(_logical.y),
		"result": result,
		"paused": paused,
		"over": over,
		"score": int(score_team[0]),
		"scoreByTeam": [int(score_team[0]), int(score_team[1])],
		"time": snappedf(time, 0.01),
		"timeLimit": float(_match_cfg.get("timeLimit", 180.0)),
		"scoreLimit": int(_match_cfg.get("scoreLimit", 30)),
		"elapsed": snappedf(elapsed, 0.01),
		"units": unit_list,
		"unitCount": units.size(),
		"blueAlive": _team_alive(0),
		"redAlive": _team_alive(1),
		"shells": shells.size(),
		"mines": mines.size(),
		"mineCooldown": snappedf(mine_cooldown, 0.01),
		"feed": feed.duplicate(),
		"notice": _notice_text(),
		"player": [snappedf(px, 0.01), 0.0, snappedf(pz, 0.01)],
		"playerX": snappedf(px, 0.01),
		"playerZ": snappedf(pz, 0.01),
		"playerYaw": snappedf(float(p.get("yaw", 0.0)), 0.001),
		"playerAim": snappedf(float(p.get("aim", 0.0)), 0.001),
		"aimAngle": snappedf(aim_angle, 0.001),
		"playerSpeed": snappedf(float(p.get("speed", 0.0)), 0.01),
		"hp": int(round(ph)),
		"maxHp": int(round(p_max)),
		"ammo": int(p.get("ammo", 0)),
		"ammoMax": int(_match_cfg.get("ammo", 6)),
		"reload": snappedf(float(p.get("cool", 0.0)), 0.01),
		"shield": snappedf(maxf(0.0, float(p.get("shield", 0.0))), 0.01),
		"kills": int(p.get("kills", 0)),
		"deaths": int(p.get("deaths", 0)),
		"shots": int(p.get("shots", 0)),
		"chassis": selected_chassis,
		"gun": selected_gun,
		"chassisName": str(chassis.get("name", "")),
		"gunName": str(gun.get("name", "")),
		"difficulty": _difficulty_key,
		"music": music_enabled,
		"sfx": sfx_enabled,
		"config": {"difficulty": _difficulty_key, "music": music_enabled, "sfx": sfx_enabled},
		"audioUnlocked": audio_unlocked,
		"bgmPlaying": bool(audio_stats.get("bgmPlaying", false)),
		"sfxPlays": int(audio_stats.get("sfxPlays", 0)),
		"sfxCount": int(audio_stats.get("sfxCount", 0)),
		"fontLoaded": true,
		"locked": _locked_target() != null
	}

func _team_alive(team: int) -> int:
	var count := 0
	for u in units:
		if int(u["team"]) == team and float(u["hp"]) > 0.0:
			count += 1
	return count

# ---------------------------------------------------------------- input handling

func _live_input() -> Dictionary:
	var steer := 0.0
	var gas := 0.0
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT):
		steer -= 1.0
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):
		steer += 1.0
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP):
		gas += 1.0
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		gas -= 1.0
	steer += _touch_drive.x
	gas += _touch_drive.y
	var fire := _pointer_fire or Input.is_key_pressed(KEY_SPACE)
	return {
		"steer": clampf(steer, -1.0, 1.0),
		"gas": clampf(gas, -1.0, 1.0),
		"fire": fire,
		"mine": _edge_mine,
		"pause": _edge_pause,
		"restart": _edge_restart,
		"deploy": _edge_deploy,
		"resume": _edge_resume,
		"garage": _edge_garage
	}

func _process(delta: float) -> void:
	if not _configured or _host_paused:
		return
	var dt := minf(0.25, delta)
	var vp := _viewport_size()
	_refresh_view(vp)
	var input := _live_input()
	step(dt, input)
	_clear_edges()
	for event in drain_events():
		event_emitted.emit(str(event.get("name", "")), event.get("payload", {}))
	_apply_visuals(dt)
	if _hud_canvas != null:
		_hud_canvas.position = Vector2.ZERO
		_hud_canvas.size = vp
		_hud_canvas.queue_redraw()

func _input(event: InputEvent) -> void:
	if not _configured:
		return
	var key_event := event as InputEventKey
	if key_event != null:
		if key_event.pressed and not key_event.echo:
			unlock_audio()
			_handle_key(key_event.keycode)
		return
	var touch_event := event as InputEventScreenTouch
	if touch_event != null:
		if touch_event.pressed:
			_handle_pointer_down(touch_event.position, touch_event.index)
		else:
			_handle_pointer_up(touch_event.index)
		return
	var drag_event := event as InputEventScreenDrag
	if drag_event != null:
		_handle_pointer_move(drag_event.position, drag_event.index)
		return
	var mouse_event := event as InputEventMouseButton
	if mouse_event != null and mouse_event.button_index == MOUSE_BUTTON_LEFT:
		if mouse_event.pressed:
			_handle_pointer_down(mouse_event.position, -1)
		else:
			_handle_pointer_up(-1)
		return
	var motion_event := event as InputEventMouseMotion
	if motion_event != null:
		_handle_pointer_move(motion_event.position, -1)

func _handle_key(keycode: int) -> void:
	if phase == "garage":
		if keycode == KEY_LEFT or keycode == KEY_A:
			select_chassis("kestrel")
		elif keycode == KEY_RIGHT or keycode == KEY_D:
			select_chassis("bison")
		elif keycode == KEY_UP or keycode == KEY_W:
			select_gun("atlas")
		elif keycode == KEY_DOWN or keycode == KEY_S:
			select_gun("pulse")
		elif keycode == KEY_ENTER or keycode == KEY_KP_ENTER or keycode == KEY_SPACE:
			_edge_deploy = true
		return
	if phase == "result":
		if keycode == KEY_R or keycode == KEY_ENTER or keycode == KEY_KP_ENTER or keycode == KEY_SPACE:
			_edge_restart = true
		elif keycode == KEY_ESCAPE or keycode == KEY_G:
			_edge_garage = true
		return
	if phase == "paused":
		if keycode == KEY_P or keycode == KEY_ESCAPE or keycode == KEY_ENTER:
			_edge_pause = true
		elif keycode == KEY_G:
			_edge_garage = true
		return
	# playing
	if keycode == KEY_P or keycode == KEY_ESCAPE:
		_edge_pause = true
	elif keycode == KEY_Q or keycode == KEY_M:
		_edge_mine = true

func _handle_pointer_down(viewport_pos: Vector2, index: int) -> void:
	if not _configured:
		return
	unlock_audio()
	var p := _to_logical(viewport_pos)
	if phase == "garage":
		var layout := _garage_layout()
		if (layout["light"] as Rect2).has_point(p):
			select_chassis("kestrel")
		elif (layout["heavy"] as Rect2).has_point(p):
			select_chassis("bison")
		elif (layout["power"] as Rect2).has_point(p):
			select_gun("atlas")
		elif (layout["rapid"] as Rect2).has_point(p):
			select_gun("pulse")
		elif (layout["deploy"] as Rect2).has_point(p):
			_edge_deploy = true
		return
	if phase == "paused":
		if _resume_rect().has_point(p):
			_edge_resume = true
		elif _garage_rect().has_point(p):
			_edge_garage = true
		return
	if phase == "result":
		if _again_rect().has_point(p):
			_edge_restart = true
		elif _garage_rect().has_point(p):
			_edge_garage = true
		return
	# playing
	if _pause_button_rect().has_point(p):
		_edge_pause = true
		return
	if _fire_center().distance_to(p) <= FIRE_RADIUS:
		_pointer_fire = true
		_fire_index = index
		return
	if _mine_center().distance_to(p) <= MINE_RADIUS:
		_edge_mine = true
		return
	if _stick_center().distance_to(p) <= STICK_TOUCH_RADIUS:
		_drive_active = true
		_drive_index = index
		_update_drive(p)
		return
	_aim_active = true
	_aim_index = index
	_last_aim_x = p.x

func _handle_pointer_move(viewport_pos: Vector2, index: int) -> void:
	if not _configured:
		return
	var p := _to_logical(viewport_pos)
	if _drive_active and _drive_index == index:
		_update_drive(p)
		return
	if _aim_active and _aim_index == index:
		var sens := float(_match_cfg.get("aimSensitivity", 0.008))
		aim_angle = _wrap_angle(aim_angle + (p.x - _last_aim_x) * sens)
		_last_aim_x = p.x

func _handle_pointer_up(index: int) -> void:
	if _drive_active and _drive_index == index:
		_drive_active = false
		_drive_index = -99
		_touch_drive = Vector2.ZERO
	if _pointer_fire and _fire_index == index:
		_pointer_fire = false
		_fire_index = -99
	if _aim_active and _aim_index == index:
		_aim_active = false
		_aim_index = -99

func _update_drive(p: Vector2) -> void:
	var delta := p - _stick_center()
	if delta.length() > STICK_RADIUS:
		delta = delta.normalized() * STICK_RADIUS
	_touch_drive = Vector2(delta.x / STICK_RADIUS, -delta.y / STICK_RADIUS)
	if _touch_drive.length() > 1.0:
		_touch_drive = _touch_drive.normalized()

# ---------------------------------------------------------------- simulation step (headless testable)

## Advance by `delta` seconds from an explicit input map:
## `{steer, gas, fire, mine, pause, resume, restart, deploy, garage, chassis, gun, aim, aim_delta}`.
func step(delta: float, input: Dictionary = {}) -> void:
	if not _configured:
		return
	clock += delta
	if input.has("chassis"):
		select_chassis(str(input["chassis"]))
	if input.has("gun"):
		select_gun(str(input["gun"]))
	# match flow transitions do not tick the simulation on the same frame
	if bool(input.get("deploy", false)) and phase == "garage":
		start_match(false)
		return
	if (bool(input.get("restart", false)) or bool(input.get("again", false))) and phase == "result":
		start_match(true)
		return
	if bool(input.get("garage", false)) and phase != "garage":
		return_to_garage(true)
		return
	if bool(input.get("pause", false)):
		toggle_pause()
	if bool(input.get("resume", false)):
		resume_match()
	if phase != "playing":
		_update_fx(delta)
		shake = maxf(0.0, shake - delta * float(_camera_cfg.get("shakeDecay", 1.0)))
		return
	elapsed += delta
	_update_fx(delta)
	shake = maxf(0.0, shake - delta * float(_camera_cfg.get("shakeDecay", 1.0)))
	if input.has("aim") and (typeof(input["aim"]) == TYPE_FLOAT or typeof(input["aim"]) == TYPE_INT):
		aim_angle = _wrap_angle(float(input["aim"]))
	if input.has("aim_delta"):
		aim_angle = _wrap_angle(aim_angle + float(input["aim_delta"]))
	if bool(input.get("mine", false)):
		lay_mine()
	var steer := clampf(float(input.get("steer", 0.0)), -1.0, 1.0)
	var gas := clampf(float(input.get("gas", 0.0)), -1.0, 1.0)
	var fire := bool(input.get("fire", false))
	if steer != 0.0 or gas != 0.0 or fire:
		unlock_audio()
	_simulate(delta, steer, gas, fire)
	if not units.is_empty():
		player_pos = Vector2(float(units[0]["x"]), float(units[0]["z"]))

# ---------------------------------------------------------------- visuals build

func _build_visuals_scene() -> void:
	_world = Node3D.new()
	_world.name = "TankWorld"
	add_child(_world)
	# sky / ambient / fog
	var env := Environment.new()
	env.background_mode = Environment.BG_COLOR
	env.background_color = _theme_color("skyTop", "#6598cb")
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_color = _theme_color("ambientSky", "#e1efff")
	env.ambient_light_energy = float(_dict_of(_map.get("visual", {})).get("ambientEnergy", 1.15))
	env.fog_enabled = true
	env.fog_light_color = _theme_color("fog", "#d3dce2")
	env.fog_density = float(_dict_of(_map.get("visual", {})).get("fogDensity", 0.008))
	env.fog_sky_affect = 0.0
	var world_env := WorldEnvironment.new()
	world_env.name = "TankEnvironment"
	world_env.environment = env
	_world.add_child(world_env)
	# sun (direct child so main.gd's perf governor can toggle its shadows)
	_sun = DirectionalLight3D.new()
	_sun.name = "TankSun"
	_sun.rotation_degrees = _vec3_from(_dict_of(_map.get("visual", {})).get("sunRotationDeg", [-42.0, -35.0, 0.0]), Vector3(-42.0, -35.0, 0.0))
	_sun.light_energy = float(_dict_of(_map.get("visual", {})).get("sunEnergy", 2.4))
	_sun.light_color = _theme_color("sun", "#ffe6ba")
	_sun.shadow_enabled = _allow_shadow
	_sun.set_meta("nge_shadow_allowed", _allow_shadow)
	add_child(_sun)
	# chase camera
	_camera = Camera3D.new()
	_camera.name = "TankCamera"
	_camera.fov = float(_camera_cfg.get("fov", 57.0))
	_camera.near = float(_camera_cfg.get("near", 0.08))
	_camera.far = float(_camera_cfg.get("far", 200.0))
	_camera.current = true
	_world.add_child(_camera)
	# static battlefield
	NgeTankArt.build_world(_world, _map, _theme, _allow_shadow, _low_quality, int(_map.get("seed", 5381)))
	# tanks (10: blue team 0-4, red team 5-9)
	var names := _array_of(_units_cfg.get("names", ["You", "Echo", "Finch", "Jet", "Vega", "Ash", "Rook", "Drift", "Sable", "Hex"]))
	_models = []
	for i in names.size():
		var model := NgeTankArt.build_tank(_theme, i >= _team_size, _allow_shadow, _low_quality, str(names[i]))
		_world.add_child(model["root"])
		_models.append(model)
	_shell_nodes = []
	for i in int(_match_cfg.get("shellPool", 32)):
		var shell := NgeTankArt.make_shell_mesh(_theme)
		_world.add_child(shell)
		_shell_nodes.append(shell)
	_mine_nodes = []
	for i in int(_mine_cfg.get("maxVisible", 3)):
		var marker := NgeTankArt.make_mine_marker(_theme, _allow_shadow)
		_world.add_child(marker)
		_mine_nodes.append(marker)
	_puffs = NgeTankArt.make_puff_pool(_world, _theme, int(_dict_of(_map.get("visual", {})).get("puffPool", 48)))
	# HUD canvas layer
	_hud_layer = CanvasLayer.new()
	_hud_layer.name = "TankHudLayer"
	_hud_layer.layer = 10
	add_child(_hud_layer)
	_hud_canvas = HudCanvas.new()
	_hud_canvas.name = "TankHud"
	_hud_canvas.game = self
	_hud_canvas.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_hud_layer.add_child(_hud_canvas)
	var vp := get_viewport().get_visible_rect().size if is_inside_tree() else _logical
	if vp.x <= 1.0 or vp.y <= 1.0:
		vp = _logical
	_hud_canvas.position = Vector2.ZERO
	_hud_canvas.size = vp
	_apply_equip_visual()

func _apply_equip_visual() -> void:
	if _models.is_empty():
		return
	var chassis := current_chassis()
	var gun := current_gun()
	NgeTankArt.equip_tank(
		_models[0],
		float(chassis.get("widthScale", 1.0)),
		float(gun.get("barrelWidth", 1.0)),
		float(gun.get("barrelLength", 1.0))
	)

func _apply_visuals(delta: float) -> void:
	if not _build_visuals or _models.is_empty() or _camera == null:
		return
	if phase == "garage":
		for i in _models.size():
			(_models[i]["root"] as Node3D).visible = i == 0
		var hero: Dictionary = _models[0]
		var hero_pos := _vec3_from(_camera_cfg.get("garageHeroPos", [0.2, 0.0, 29.0]), Vector3(0.2, 0.0, 29.0))
		(hero["root"] as Node3D).position = hero_pos
		var sway := sin(clock * float(_camera_cfg.get("garageSwaySpeed", 0.65)))
		var body_yaw := float(_camera_cfg.get("garageBodyYaw", 0.84)) + float(_camera_cfg.get("garageSway", 0.24)) * sway
		(hero["body"] as Node3D).rotation.y = body_yaw
		(hero["turret"] as Node3D).rotation.y = float(_camera_cfg.get("garageTurretYaw", 0.61)) + float(_camera_cfg.get("garageTurretSway", 0.18)) * sway
		for tr in hero["tracks"]:
			(tr as Node3D).rotation.y = body_yaw
		(hero["gun"] as Node3D).position.z = 0.0
		(hero["tag"] as Label3D).visible = false
		(hero["hp_fill"] as MeshInstance3D).visible = false
		for s in _shell_nodes:
			(s as MeshInstance3D).visible = false
		for m in _mine_nodes:
			(m as Node3D).visible = false
		var aspect := 1.0
		if _view_h > 0.001:
			aspect = _view_w / _view_h
		var wide := aspect > float(_camera_cfg.get("garageAspectThreshold", 1.0))
		var cam_pos := _vec3_from(_camera_cfg.get("garageWidePos" if wide else "garageNarrowPos", [0.0, 3.9, 21.35]), Vector3(0.0, 3.9, 21.35))
		var cam_look := _vec3_from(_camera_cfg.get("garageWideLook" if wide else "garageNarrowLook", [-3.4, 1.8, 29.0]), Vector3(-3.4, 1.8, 29.0))
		_camera.position = cam_pos
		_camera.look_at(cam_look, Vector3.UP)
		return
	if units.is_empty():
		return
	var player: Dictionary = units[0]
	var lug_wrap := float(_move_cfg.get("travelLugWrap", 0.22))
	var reload_time := float(_match_cfg.get("reloadTime", 3.3))
	var recoil := float(_camera_cfg.get("gunRecoil", 0.25))
	var tag_max := float(_camera_cfg.get("tagMaxDistance", 60.0))
	var player_alive := float(player["hp"]) > 0.0
	for i in units.size():
		if i >= _models.size():
			break
		var u: Dictionary = units[i]
		var model: Dictionary = _models[i]
		var alive := float(u["hp"]) > 0.0
		(model["root"] as Node3D).visible = alive
		if not alive:
			(model["tag"] as Label3D).visible = false
			(model["hp_fill"] as MeshInstance3D).visible = false
			continue
		(model["root"] as Node3D).position = Vector3(float(u["x"]), 0.0, float(u["z"]))
		(model["body"] as Node3D).rotation.y = -float(u["yaw"])
		(model["turret"] as Node3D).rotation.y = -float(u["aim"])
		var tracks: Array = model["tracks"]
		for k in tracks.size():
			var tr: Node3D = tracks[k]
			tr.rotation.y = -float(u["yaw"])
			var side_sign := 1.0 if k > 0 else -1.0
			var phase_y := fposmod(float(u["travel"]) + float(u["yaw"]) * side_sign, lug_wrap)
			tr.position.y = phase_y - lug_wrap * 0.5
		var max_cool := float(u["cycle"]) if int(u["ammo"]) > 0 else reload_time
		(model["gun"] as Node3D).position.z = maxf(0.0, float(u["cool"]) - max_cool + recoil)
		var show_tag := (
			i > 0 and phase == "playing" and player_alive
			and _clear_to_unit(player, u, 0.0)
			and _dist(player, u) < tag_max
		)
		(model["tag"] as Label3D).visible = show_tag
		(model["hp_fill"] as MeshInstance3D).visible = show_tag
		if show_tag:
			var ratio := clampf(float(u["hp"]) / maxf(1.0, float(u["maxHp"])), 0.02, 1.0)
			(model["hp_fill"] as MeshInstance3D).scale = Vector3(1.6 * ratio, 0.16, 1.0)
	# shells
	var shell_height := float(_match_cfg.get("shellHeight", 1.85))
	for idx in _shell_nodes.size():
		var shell: MeshInstance3D = _shell_nodes[idx]
		if idx < shells.size():
			var b: Dictionary = shells[idx]
			shell.visible = true
			shell.position = Vector3(float(b["x"]), shell_height, float(b["z"]))
			shell.rotation.y = -float(b["angle"])
		else:
			shell.visible = false
	# mines
	for idx in _mine_nodes.size():
		var marker: Node3D = _mine_nodes[idx]
		if idx < mines.size():
			var mine: Dictionary = mines[idx]
			marker.visible = true
			marker.position = Vector3(float(mine["x"]), 0.0, float(mine["z"]))
		else:
			marker.visible = false
	# chase camera (collision-aware distance, FOV ~57 from data)
	var a := aim_angle
	var h := sin(a)
	var k := cos(a)
	var dist := float(_camera_cfg.get("distance", 11.6))
	var wall_step := float(_camera_cfg.get("wallStep", 0.25))
	var clear_r := float(_camera_cfg.get("wallClearRadius", 0.35))
	var d := 1.0
	while d < dist:
		if _solid(float(player["x"]) - d * h, float(player["z"]) + d * k, clear_r):
			dist = d - wall_step
			break
		d += wall_step
	var jitter := sin(clock * 83.0) * shake * float(_camera_cfg.get("shakeAmp", 0.22))
	_camera.position = Vector3(float(player["x"]) - h * dist, float(_camera_cfg.get("height", 5.2)) + jitter, float(player["z"]) + k * dist)
	var forward := minf(float(_camera_cfg.get("forwardMax", 7.0)), dist * float(_camera_cfg.get("forwardRatio", 0.42)))
	_camera.look_at(Vector3(float(player["x"]) + h * forward, float(_camera_cfg.get("lookHeight", 1.35)), float(player["z"]) - k * forward), Vector3.UP)

# ---------------------------------------------------------------- HUD drawing

func _draw_text(canvas: Control, x: float, y: float, text: String, size: int, color: Color, align: int = 0, width: float = -1.0) -> void:
	if text.is_empty():
		return
	var font := ThemeDB.fallback_font
	var alignment := HORIZONTAL_ALIGNMENT_LEFT
	if align == 1:
		alignment = HORIZONTAL_ALIGNMENT_CENTER
	elif align == 2:
		alignment = HORIZONTAL_ALIGNMENT_RIGHT
	canvas.draw_string(font, Vector2(x, y), text, alignment, width, size, color)

func _draw_button(canvas: Control, rect: Rect2, label: String, active: bool, disabled: bool = false, primary: bool = false) -> void:
	var fill := _theme_color("primary", "#ffb53f") if primary else (_theme_color("buttonActive", "#164660") if active else _theme_color("button", "#213746"))
	if disabled:
		fill = fill.darkened(0.35)
	fill.a = 0.94
	canvas.draw_rect(rect, fill)
	var edge := _theme_color("blueTrim", "#63d7ff") if active and not primary else _theme_color("panelEdge", "#587181")
	if disabled:
		edge = edge.darkened(0.3)
	canvas.draw_rect(rect, Color(edge.r, edge.g, edge.b, 0.95), false, 2.0)
	var text_col := _theme_color("primaryText", "#151f28") if primary else (_theme_color("buttonActiveText", "#89eaff") if active else _theme_color("buttonText", "#ffffff"))
	if disabled:
		text_col = _theme_color("hudMuted", "#bcd0dd")
	var font_size := int(clampf(rect.size.y * 0.42, 12.0, 26.0))
	_draw_text(canvas, rect.position.x, rect.position.y + rect.size.y * 0.62, label, font_size, text_col, 1, rect.size.x)

func _draw_hud(canvas: Control) -> void:
	if not _configured:
		return
	var vp := _viewport_size()
	if vp.x <= 1.0 or vp.y <= 1.0:
		return
	_refresh_view(vp)
	canvas.draw_set_transform(_view_offset, 0.0, Vector2(_view_scale, _view_scale))
	if phase == "garage":
		_draw_garage(canvas)
	elif phase == "paused":
		_draw_paused(canvas)
	elif phase == "result":
		_draw_result(canvas)
	else:
		_draw_playing(canvas)
	canvas.draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)

func _draw_garage(canvas: Control) -> void:
	var vw := _view_w
	var vh := _view_h
	var overlay := _theme_color("menuOverlay", "#071828")
	canvas.draw_rect(Rect2(0.0, 0.0, vw, vh), Color(overlay.r, overlay.g, overlay.b, 0.18))
	var layout := _garage_layout()
	var panel: Rect2 = layout["panel"]
	canvas.draw_rect(panel, Color(_theme_color("menuBg", "#04111c"), 0.82))
	canvas.draw_rect(Rect2(panel.position.x, 0.0, 2.0, vh), Color(_theme_color("panelEdge", "#587181"), 0.5))
	var pad_x := float(layout["pad_x"])
	_draw_text(canvas, 48.0, float(layout["eyebrow_y"]), _hud_text("eyebrow", str(_gameplay.get("eyebrow", "COPPER BAY / ARMORED DIVISION"))), 18, _theme_color("blueTrim", "#63d7ff"))
	_draw_text(canvas, 44.0, float(layout["title_y"]), _hud_text("title", str(_gameplay.get("title", "COPPER BAY"))), 96, _theme_color("hudText", "#ffffff"))
	_draw_text(canvas, 48.0, float(layout["subtitle_y"]), _hud_text("subtitle", str(_gameplay.get("subtitle", "5v5 · Team Deathmatch"))), 30, _theme_color("hudMuted", "#bcd0dd"))
	# aside: 01 chassis
	_draw_text(canvas, pad_x, float(layout["chassis_label_y"]), _hud_text("chassisLabel", "01 CHASSIS"), 15, _theme_color("blueTrim", "#63d7ff"))
	var kestrel_name := str(_dict_of(_chassis.get("kestrel", {})).get("name", "Kestrel · Swift"))
	var bison_name := str(_dict_of(_chassis.get("bison", {})).get("name", "Bison · Heavy"))
	_draw_button(canvas, layout["light"], _hud_text("chassisLight", kestrel_name), selected_chassis == "kestrel")
	_draw_button(canvas, layout["heavy"], _hud_text("chassisHeavy", bison_name), selected_chassis == "bison")
	# 02 main gun
	_draw_text(canvas, pad_x, float(layout["gun_label_y"]), _hud_text("gunLabel", "02 MAIN GUN"), 15, _theme_color("blueTrim", "#63d7ff"))
	var atlas_name := str(_dict_of(_guns.get("atlas", {})).get("name", "Atlas · Impact"))
	var pulse_name := str(_dict_of(_guns.get("pulse", {})).get("name", "Pulse · Rapid"))
	_draw_button(canvas, layout["power"], _hud_text("gunPower", atlas_name), selected_gun == "atlas")
	_draw_button(canvas, layout["rapid"], _hud_text("gunRapid", pulse_name), selected_gun == "pulse")
	_draw_text(canvas, pad_x, float(layout["hint_y"]), _hud_text("hint", "Left stick to drive · Swipe to aim · Hold to fire"), 15, _theme_color("hudMuted", "#bcd0dd"))
	_draw_button(canvas, layout["deploy"], _hud_text("deploy", "DEPLOY >"), false, false, true)
	# selected loadout stats (extra feedback for the garage)
	var chassis := current_chassis()
	var gun := current_gun()
	var stats_line := "HP %d   SPD %d   DMG %d   CYCLE %.2fs" % [
		int(chassis.get("maxHp", 0)), int(chassis.get("top", 0)), int(gun.get("damage", 0)), float(gun.get("cycle", 0.0))
	]
	_draw_text(canvas, 48.0, float(layout["subtitle_y"]) + 48.0, stats_line, 20, _theme_color("primary", "#ffb53f"))

func _draw_playing(canvas: Control) -> void:
	var vw := _view_w
	var vh := _view_h
	var cx := vw * 0.5
	var hud_bg := _theme_color("hudBg", "#10191e")
	canvas.draw_rect(Rect2(0.0, 0.0, vw, 96.0), Color(hud_bg.r, hud_bg.g, hud_bg.b, 0.22))
	canvas.draw_rect(Rect2(0.0, vh - 110.0, vw, 110.0), Color(hud_bg.r, hud_bg.g, hud_bg.b, 0.26))
	# top score bar
	var bar_w := 380.0
	var bar_h := 58.0
	var bx := cx - bar_w * 0.5
	var by := 14.0
	canvas.draw_rect(Rect2(bx, by, bar_w, bar_h), Color(hud_bg.r, hud_bg.g, hud_bg.b, 0.72))
	var blue_col := _theme_color("hudBlue", "#81daff")
	var red_col := _theme_color("hudRed", "#ff9168")
	var text_col := _theme_color("hudText", "#ffffff")
	canvas.draw_rect(Rect2(bx, by, 98.0, bar_h), Color(0.08, 0.14, 0.17, 0.7))
	canvas.draw_rect(Rect2(bx, by + bar_h - 3.0, 98.0, 3.0), blue_col)
	canvas.draw_rect(Rect2(bx + bar_w - 98.0, by, 98.0, bar_h), Color(0.08, 0.14, 0.17, 0.7))
	canvas.draw_rect(Rect2(bx + bar_w - 98.0, by + bar_h - 3.0, 98.0, 3.0), red_col)
	_draw_text(canvas, bx, by + 42.0, str(int(score_team[0])), 34, blue_col, 1, 98.0)
	_draw_text(canvas, bx + bar_w - 98.0, by + 42.0, str(int(score_team[1])), 34, red_col, 1, 98.0)
	var total := int(ceil(time))
	var clock_text := "%d:%02d" % [total / 60, total % 60]
	_draw_text(canvas, bx + 98.0, by + 36.0, clock_text, 24, text_col, 1, bar_w - 196.0)
	_draw_text(canvas, bx + 98.0, by + 51.0, _hud_text("scoreLabel", "FIRST TO 30"), 10, _theme_color("blueTrim", "#63d7ff"), 1, bar_w - 196.0)
	# pause button
	_draw_button(canvas, _pause_button_rect(), _hud_text("pause", "II"), false)
	# kill feed
	for i in feed.size():
		_draw_text(canvas, vw - 24.0, 102.0 + float(i) * 22.0, str(feed[i]), 14, _theme_color("feed", "#ffffff"), 2)
	# crosshair (red when a red unit is locked)
	var p: Dictionary = units[0] if not units.is_empty() else {}
	var locked: bool = _locked_target() != null
	var cross_col := _theme_color("crossLock", "#ff6640") if locked else _theme_color("cross", "#ffffff")
	var center := Vector2(cx, vh * 0.5)
	canvas.draw_arc(center, 17.0, 0.0, TAU, 28, cross_col, 2.5, true)
	canvas.draw_line(center - Vector2(11.0, 0.0), center + Vector2(11.0, 0.0), cross_col, 2.5, true)
	canvas.draw_line(center - Vector2(0.0, 11.0), center + Vector2(0.0, 11.0), cross_col, 2.5, true)
	# notice (HIT / DESTROYED / RESPAWN)
	var notice := _notice_text()
	if not notice.is_empty():
		_draw_text(canvas, cx - 320.0, vh * 0.33, notice, 32, text_col, 1, 640.0)
	# hurt flash
	var flash := float(p.get("flash", 0.0))
	if flash > 0.0:
		var hurt := _theme_color("hurt", "#ff0000")
		canvas.draw_rect(Rect2(0.0, 0.0, vw, vh), Color(hurt.r, hurt.g, hurt.b, clampf(flash * 3.0, 0.0, 1.0) * 0.35))
	# virtual stick
	var sc := _stick_center()
	canvas.draw_circle(sc, STICK_RADIUS, Color(0.06, 0.14, 0.22, 0.45))
	canvas.draw_arc(sc, STICK_RADIUS, 0.0, TAU, 40, Color(1.0, 1.0, 1.0, 0.5), 3.0, true)
	var knob := sc + Vector2(_touch_drive.x, -_touch_drive.y) * 50.0
	canvas.draw_circle(knob, KNOB_RADIUS, Color(1.0, 1.0, 1.0, 0.75))
	# FIRE button
	var fc := _fire_center()
	var cool := float(p.get("cool", 0.0))
	var fire_bg := Color(1.0, 0.72, 0.22, 0.9) if _pointer_fire else Color(0.95, 0.93, 0.88, 0.76)
	canvas.draw_circle(fc, FIRE_RADIUS, fire_bg)
	canvas.draw_arc(fc, FIRE_RADIUS, 0.0, TAU, 40, Color(1.0, 1.0, 1.0, 0.75), 3.0, true)
	var fire_label := _hud_text("fire", "FIRE")
	if cool > 0.0:
		fire_label = "%.1f" % cool
	_draw_text(canvas, fc.x - 90.0, fc.y + 11.0, fire_label, 28, Color(0.14, 0.15, 0.12), 1, 180.0)
	# MINE button
	var mc := _mine_center()
	var mine_off := mine_cooldown > 0.0 or float(p.get("hp", 0.0)) <= 0.0
	canvas.draw_circle(mc, MINE_RADIUS, Color(0.06, 0.14, 0.22, 0.7))
	canvas.draw_arc(mc, MINE_RADIUS, 0.0, TAU, 32, Color(1.0, 1.0, 1.0, 0.55), 2.5, true)
	var mine_label := _hud_text("mine", "MINE")
	if mine_cooldown > 0.0:
		mine_label = "%ds" % int(ceil(mine_cooldown))
	var mine_col := _theme_color("hudMuted", "#bcd0dd") if mine_off else text_col
	_draw_text(canvas, mc.x - 60.0, mc.y + 7.0, mine_label, 20, mine_col, 1, 120.0)
	# speed + vitals
	var speed_kmh := int(round(absf(float(p.get("speed", 0.0))) * 3.6))
	_draw_text(canvas, sc.x, sc.y - STICK_RADIUS - 16.0, "%d km/h" % speed_kmh, 16, text_col, 1, 160.0)
	var hp := int(round(float(p.get("hp", 0.0))))
	var max_hp := int(round(float(p.get("maxHp", 0.0))))
	var ammo := int(p.get("ammo", 0))
	var ammo_max := int(_match_cfg.get("ammo", 6))
	var hp_text := "HP %d / %d" % [hp, max_hp]
	var kd_text := "K %d   D %d" % [int(p.get("kills", 0)), int(p.get("deaths", 0))]
	var ammo_text := "AMMO %d / %d" % [ammo, ammo_max]
	var vitals_y := vh - 20.0
	_draw_text(canvas, cx - 260.0, vitals_y, hp_text, 20, _theme_color("hp", "#89ffcb"), 0, 220.0)
	_draw_text(canvas, cx - 100.0, vitals_y, kd_text, 20, text_col, 1, 200.0)
	_draw_text(canvas, cx + 100.0, vitals_y, ammo_text, 20, text_col, 2, 200.0)

func _draw_paused(canvas: Control) -> void:
	var vw := _view_w
	var vh := _view_h
	var cx := vw * 0.5
	var bg := _theme_color("menuBg", "#04111c")
	canvas.draw_rect(Rect2(0.0, 0.0, vw, vh), Color(bg.r, bg.g, bg.b, 0.78))
	_draw_text(canvas, cx - 300.0, 240.0, _hud_text("paused", "PAUSED"), 80, _theme_color("hudText", "#ffffff"), 1, 600.0)
	_draw_text(canvas, cx - 300.0, 292.0, _hud_text("scoreLabel", "FIRST TO 30"), 14, _theme_color("blueTrim", "#63d7ff"), 1, 600.0)
	var layout := _pause_layout()
	_draw_button(canvas, layout["resume"], _hud_text("resume", "RESUME"), false, false, true)
	_draw_button(canvas, layout["garage"], _hud_text("returnGarage", "Return to Garage"), false)

func _draw_result(canvas: Control) -> void:
	var vw := _view_w
	var vh := _view_h
	var bg := _theme_color("menuBg", "#04111c")
	canvas.draw_rect(Rect2(0.0, 0.0, vw, vh), Color(bg.r, bg.g, bg.b, 0.86))
	var layout := _result_layout()
	var cx := float(layout["cx"])
	_draw_text(canvas, cx - 320.0, 112.0, "COPPER BAY  /  TEAM DEATHMATCH", 16, _theme_color("blueTrim", "#63d7ff"), 1, 640.0)
	var title_bind := "victory" if result == "victory" else ("defeat" if result == "defeat" else "draw")
	var title_fallback := "VICTORY" if result == "victory" else ("DEFEAT" if result == "defeat" else "DRAW")
	var title_col := _theme_color("hudBlue", "#81daff") if result == "victory" else (_theme_color("hudRed", "#ff9168") if result == "defeat" else _theme_color("hudText", "#ffffff"))
	_draw_text(canvas, cx - 400.0, 214.0, _hud_text(title_bind, title_fallback), 86, title_col, 1, 800.0)
	var board: Rect2 = layout["board"]
	canvas.draw_rect(board, Color(_theme_color("panel", "#142838"), 0.86))
	var blue_col := _theme_color("hudBlue", "#81daff")
	var red_col := _theme_color("hudRed", "#ff9168")
	var text_col := _theme_color("hudText", "#ffffff")
	var col_w := board.size.x * 0.5 - 36.0
	var header_y := board.position.y + 40.0
	_draw_text(canvas, board.position.x + 20.0, header_y, "%s   %d      %s" % [_hud_text("blue", "BLUE"), int(score_team[0]), _hud_text("kd", "K / D")], 22, blue_col, 0, col_w)
	_draw_text(canvas, board.position.x + board.size.x - 20.0, header_y, "%s   %d      %s" % [_hud_text("red", "RED"), int(score_team[1]), _hud_text("kd", "K / D")], 22, red_col, 2, col_w)
	for team in [0, 1]:
		var members: Array = []
		for u in units:
			if int(u["team"]) == team:
				members.append(u)
		var sorted_members: Array = []
		while not members.is_empty():
			var best_idx := 0
			for j in range(1, members.size()):
				if int(members[j]["kills"]) > int(members[best_idx]["kills"]):
					best_idx = j
			sorted_members.append(members[best_idx])
			members.remove_at(best_idx)
		for row in sorted_members.size():
			var u: Dictionary = sorted_members[row]
			var row_y := header_y + 38.0 + float(row) * 40.0
			var cell_x := board.position.x + 24.0 if team == 0 else board.position.x + board.size.x * 0.5 + 24.0
			var name_col := text_col if int(u["i"]) != 0 else _theme_color("yellow", "#ffd167")
			_draw_text(canvas, cell_x, row_y, str(u["name"]), 22, name_col, 0)
			_draw_text(canvas, cell_x + col_w - 40.0, row_y, "%d / %d" % [int(u["kills"]), int(u["deaths"])], 22, name_col, 2, 140.0)
	_draw_button(canvas, layout["again"], _hud_text("playAgain", "PLAY AGAIN"), false, false, true)
	_draw_button(canvas, layout["garage"], _hud_text("returnGarage", "Return to Garage"), false)
