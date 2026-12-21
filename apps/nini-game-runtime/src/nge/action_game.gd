class_name NgeActionGame
extends Control
## Data-driven portrait action game （长坂坡 · 单骑救主）for NGE packs.
##
## Every number, wave, story beat, dialogue line, HUD label and audio pattern
## comes from the pack's `gameplay` JSON (scene) + `ui/hud.json`; this script is
## a generic interpreter of that data. It is drawn procedurally with `_draw()`
## (no external art assets) and can be driven headlessly from tests through
## `step(delta, input)` without any input device or scene tree processing.
##
## Logical canvas: `logicalSize` (720x1280 portrait). Tall portrait viewports
## (phones/tablets taller than 9:16, e.g. 393x852 / 390x844) keep the 720
## logical width and expand the logical view height (`720 * vp.y / vp.x`) so the
## stage fills the whole screen edge-to-edge; wider viewports (landscape /
## desktop) stay uniformly scaled and centered (letterboxed, never stretched).
## On Web the top HUD shifts down by CSS `env(safe-area-inset-top)` so the notch
## / Dynamic Island never covers HUD buttons.

signal event_emitted(name: String, payload: Dictionary)

const PAUSE_RECT := Rect2(520, 20, 86, 42)
const MUTE_RECT := Rect2(612, 20, 86, 42)
const RESTART_RECT := Rect2(230, 724, 260, 76)
const JOY_CENTER := Vector2(150, 1080)
const JOY_RADIUS := 96.0
const ATTACK_CENTER := Vector2(596, 1108)
const ATTACK_RADIUS := 78.0
const DODGE_CENTER := Vector2(460, 1178)
const DODGE_RADIUS := 54.0

var _configured := false
var _gameplay: Dictionary = {}
var _theme: Dictionary = {}
var _col: Dictionary = {}
var _stage: Dictionary = {}
var _player_cfg: Dictionary = {}
var _difficulty_cfg: Dictionary = {}
var _enemy_cfgs: Dictionary = {}
var _boss_cfg: Dictionary = {}
var _zhangfei_cfg: Dictionary = {}
var _pickups_cfg: Dictionary = {}
var _story_items: Array = []
var _waves: Array = []
var _result_cfg: Dictionary = {}
var _dialogue_cfg: Dictionary = {}
var _audio_cfg: Dictionary = {}
var _hud_texts: Dictionary = {}
var _difficulty_key := "normal"
var _difficulty: Dictionary = {}
var _audio: NgeAudioSynth = null
var _font: FontFile = null
var _font_path := ""
var _font_loaded := false
var _font_checked := false
var _logical := Vector2(720, 1280)
var _view_scale := 1.0
var _view_offset := Vector2.ZERO
var _view_w := 720.0
var _view_h := 1280.0
var _safe_top_css := 0.0
var _safe_css_w := 0.0
var _safe_probe_vp := Vector2.ZERO
var _safe_top := 0.0
var _start_pos := Vector2(360, 140)
var _stage_length := 6400.0
var _lane_width := 720.0
var _margin := 48.0
var _scroll_anchor := 0.62
var _cam_min := -346.0
var _bridge_start := 5600.0
var _stage_name := "长坂坡"
var _bridge_name := "长坂桥"
var _seed := 1343
var _rng := RandomNumberGenerator.new()

# --- run state
var player_pos := Vector2(360, 140)
var facing := Vector2(0, 1)
var hp := 120
var max_hp := 120
var attack_cd := 0.0
var attack_anim := 0.0
var attack_pending := false
var attack_hit_timer := 0.0
var attack_dir := Vector2(0, 1)
var dodge_timer := 0.0
var dodge_cd := 0.0
var dodge_dir := Vector2.ZERO
var invuln := 0.0
var has_baby := false
var has_sword := false
var paused := false
var result := ""
var muted := false
var audio_unlocked := false
var elapsed := 0.0
var clock := 0.0
var score := 0
var kills := 0
var wave_index := 0
var story_done: Dictionary = {}
var wave_done: Dictionary = {}
var enemies: Array = []
var projectiles: Array = []
var pickups: Array = []
var npc_markers: Array = []
var effects: Array = []
var boss: Dictionary = {}
var boss_phase_index := 0
var boss_active := false
var zhangfei_active := false
var zhangfei_timer := 0.0
var zhangfei_pos := Vector2(360, 6120)
var dialogue_queue: Array = []
var _last_dialogue_text := ""
var announce_text := ""
var announce_timer := 0.0
var shake := 0.0
var hit_flash := 0.0
var _enemy_seq := 0
var pending_events: Array = []
var _host_paused := false

# --- live input state
var _touch_move := Vector2.ZERO
var _joy_active := false
var _joy_origin := Vector2.ZERO
var _joy_index := -1
var _edge_attack := false
var _edge_dodge := false
var _edge_pause := false
var _edge_mute := false
var _edge_restart := false
var _btn_restart := false

# --- deterministic ambient particles (drawn, seeded)
var _embers: Array = []
var _splashes: Array = []

func _ready() -> void:
	if not _configured:
		return
	set_process(true)
	set_process_input(true)
	queue_redraw()

# ---------------------------------------------------------------- setup

static func _color(value: Variant, fallback: Color) -> Color:
	if typeof(value) == TYPE_STRING and not str(value).is_empty():
		return Color.from_string(str(value), fallback)
	return fallback

func setup(gameplay: Dictionary, seed_value: int = 1343, font_path: String = "") -> void:
	_gameplay = gameplay.duplicate(true)
	_seed = seed_value
	_rng.seed = seed_value
	_font_path = font_path
	_logical = _vec2_from(_gameplay.get("logicalSize", [720, 1280]), Vector2(720, 1280))
	_theme = _dict_of(_gameplay.get("theme", {}))
	_stage = _dict_of(_gameplay.get("stage", {}))
	_player_cfg = _dict_of(_gameplay.get("player", {}))
	_enemy_cfgs = _dict_of(_gameplay.get("enemies", {}))
	_boss_cfg = _dict_of(_gameplay.get("boss", {}))
	_zhangfei_cfg = _dict_of(_gameplay.get("zhangfei", {}))
	_pickups_cfg = _dict_of(_gameplay.get("pickups", {}))
	_story_items = _array_of(_gameplay.get("story", []))
	_waves = _array_of(_gameplay.get("waves", []))
	_result_cfg = _dict_of(_gameplay.get("result", {}))
	_dialogue_cfg = _dict_of(_gameplay.get("dialogue", {}))
	_audio_cfg = _dict_of(_gameplay.get("audio", {}))
	_stage_length = float(_stage.get("length", 6400.0))
	_lane_width = float(_stage.get("laneWidth", _logical.x))
	_margin = float(_stage.get("margin", 48.0))
	_scroll_anchor = clampf(float(_stage.get("scrollAnchor", 0.62)), 0.2, 0.9)
	var start_vec := _vec2_from(_stage.get("start", [360, 140]), Vector2(360, 140))
	_start_pos = start_vec
	_cam_min = _cam_min_for_view()
	_bridge_start = float(_stage.get("bridgeStart", _stage_length - 800.0))
	_stage_name = str(_stage.get("name", "长坂坡"))
	_bridge_name = str(_stage.get("bridgeName", "长坂桥"))
	_parse_colors()
	_build_ambient()
	_parse_difficulty("normal")
	if _audio == null:
		_audio = NgeAudioSynth.new()
		_audio.name = "NgeAudioSynth"
		add_child(_audio)
	_audio.setup(_audio_cfg, {})
	_configured = true
	_ensure_font()
	reset_run(false)
	set_process(true)
	set_process_input(true)

func apply_config(config: Dictionary) -> void:
	if not _configured:
		return
	_difficulty_key = str(config.get("difficulty", _difficulty_key))
	_parse_difficulty(_difficulty_key)
	if _audio != null:
		_audio.apply_config(config)

func apply_hud(hud: Variant) -> void:
	if typeof(hud) != TYPE_DICTIONARY:
		return
	var elements: Variant = hud.get("elements", [])
	if typeof(elements) != TYPE_ARRAY:
		return
	for item in elements:
		if typeof(item) != TYPE_DICTIONARY:
			continue
		var bind := str(item.get("bind", ""))
		if bind.is_empty():
			continue
		_hud_texts[bind] = str(item.get("text", ""))

func _hud_text(bind: String, fallback: String) -> String:
	var text := str(_hud_texts.get(bind, fallback))
	if text.is_empty():
		return fallback
	return text

func _parse_difficulty(key: String) -> void:
	var table := _dict_of(_gameplay.get("difficulty", {}))
	_difficulty = _dict_of(table.get(key, {}))
	if _difficulty.is_empty():
		_difficulty = {"enemyHp": 1.0, "enemyDamage": 1.0, "scoreScale": 1.0}

func _parse_colors() -> void:
	var fallbacks := {
		"skyTop": "#0a0c18", "skyBottom": "#2a1018", "moon": "#f4e7c3",
		"ember": "#ff7a2d", "ink": "#0a0b10", "ground": "#181019",
		"groundFar": "#2a1520", "blood": "#c62a2a", "armor": "#f2f4fa",
		"cape": "#d42a2a", "gold": "#f2c14e", "enemy": "#8a2b2b",
		"enemyFar": "#5d1d24", "boss": "#6b2a9e", "spear": "#c9ced9",
		"fire": "#ffb347", "hudBg": "#0b0d14", "hudLine": "#e7c58a",
		"text": "#f5f1e8", "muted": "#b9b2a4", "hp": "#e03636",
		"hpBg": "#3a1418", "progress": "#f2c14e", "baby": "#ffe9b8",
		"sword": "#7fe3ff", "arrow": "#ffd27a", "shadow": "#05060a"
	}
	for key in fallbacks.keys():
		_col[key] = _color(_theme.get(key, null), Color.from_string(str(fallbacks[key]), Color.WHITE))

func _build_ambient() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = _seed
	_embers.clear()
	for i in 42:
		_embers.append({
			"x": rng.randf_range(0.0, _lane_width),
			"y": rng.randf_range(0.0, 1800.0),
			"r": rng.randf_range(1.5, 4.2),
			"speed": rng.randf_range(26.0, 80.0),
			"phase": rng.randf_range(0.0, TAU),
			"parallax": rng.randf_range(0.45, 1.0),
		})
	_splashes.clear()
	for i in 26:
		_splashes.append({
			"x": rng.randf_range(20.0, _lane_width - 20.0),
			"y": rng.randf_range(0.0, _stage_length),
			"rx": rng.randf_range(26.0, 110.0),
			"ry": rng.randf_range(6.0, 20.0),
		})

func _dict_of(value: Variant) -> Dictionary:
	return value if typeof(value) == TYPE_DICTIONARY else {}

func _array_of(value: Variant) -> Array:
	return value if typeof(value) == TYPE_ARRAY else []

func _vec2_from(value: Variant, fallback: Vector2) -> Vector2:
	if typeof(value) == TYPE_ARRAY and value.size() >= 2:
		return Vector2(float(value[0]), float(value[1]))
	return fallback

func _int_of(value: Variant, fallback: int) -> int:
	if typeof(value) == TYPE_INT or typeof(value) == TYPE_FLOAT:
		return int(round(float(value)))
	return fallback

# ---------------------------------------------------------------- state helpers

func _base_attack_damage() -> float:
	var dmg := float(_player_cfg.get("attackDamage", 26.0))
	if has_sword:
		dmg *= float(_player_cfg.get("swordDamageScale", 1.75))
	if has_baby:
		dmg *= float(_player_cfg.get("babyDamageScale", 1.15))
	return dmg

func _score_scale() -> float:
	return float(_difficulty.get("scoreScale", 1.0))

func _enemy_hp_scale() -> float:
	return float(_difficulty.get("enemyHp", 1.0))

func _enemy_dmg_scale() -> float:
	return float(_difficulty.get("enemyDamage", 1.0))

# ---------------------------------------------------------------- viewport

## View metrics for a viewport size: uniform scale + logical view box.
##   * tall viewport (aspect narrower than 9:16, e.g. 393x852): scale = vp.x/720,
##     offset = (0, 0), view_h = 720 * vp.y / vp.x (>= logical.y) -> fills the
##     screen edge-to-edge, the logical height grows instead of letterboxing;
##   * wide viewport (landscape / desktop): the original uniform fit centered
##     in the viewport (letterboxed, never stretched).
func _view_metrics_for(vp: Vector2) -> Dictionary:
	if vp.x <= 0.0001 or vp.y <= 0.0001:
		return {"scale": 1.0, "offset": Vector2.ZERO, "view_w": _logical.x, "view_h": _logical.y}
	var scale_factor := minf(vp.x / _logical.x, vp.y / _logical.y)
	if scale_factor <= 0.0001:
		return {"scale": 1.0, "offset": Vector2.ZERO, "view_w": _logical.x, "view_h": _logical.y}
	var natural_h := vp.y / scale_factor
	if natural_h > _logical.y:
		return {
			"scale": scale_factor,
			"offset": Vector2.ZERO,
			"view_w": _logical.x,
			"view_h": natural_h,
		}
	return {
		"scale": scale_factor,
		"offset": (vp - _logical * scale_factor) * 0.5,
		"view_w": _logical.x,
		"view_h": _logical.y,
	}

func _viewport_size() -> Vector2:
	var vp := get_viewport_rect().size
	if vp.x <= 1.0 or vp.y <= 1.0:
		vp = size
	return vp

func _refresh_view(vp: Vector2 = Vector2.ZERO) -> void:
	if vp.x <= 1.0 or vp.y <= 1.0:
		vp = _viewport_size()
	if vp.x <= 1.0 or vp.y <= 1.0:
		return
	var metrics := _view_metrics_for(vp)
	_view_scale = float(metrics["scale"])
	_view_offset = Vector2(metrics["offset"])
	_view_w = float(metrics["view_w"])
	_view_h = float(metrics["view_h"])
	_cam_min = _cam_min_for_view()
	_ensure_safe_top(vp)
	_safe_top = _safe_top_for(_safe_top_css, _safe_css_w, vp, _view_scale)

## Convert a CSS-px safe-area inset into canvas logical units. The Godot root
## viewport uses stretch `canvas_items` / `aspect=expand`, so `vp` is NOT in CSS
## px: CSS px per canvas unit = (css width / vp width) * _view_scale.
static func _safe_top_for(safe_css: float, css_w: float, vp: Vector2, scale_factor: float) -> float:
	if safe_css <= 0.0 or css_w <= 0.0 or vp.x <= 0.0001 or scale_factor <= 0.0001:
		return 0.0
	var css_per_unit := (css_w / vp.x) * scale_factor
	if css_per_unit <= 0.0001:
		return 0.0
	return safe_css / css_per_unit

## Top safe-area inset in CSS px, read on Web through a hidden probe div
## (`padding-top: env(safe-area-inset-top)`) plus the CSS viewport width. Any JS
## failure degrades to 0; non-Web builds (desktop / PICO / headless tests) always
## return 0. Re-probed only when the viewport size changes (orientation/resize).
func _ensure_safe_top(vp: Vector2) -> void:
	if not OS.has_feature("web"):
		_safe_top_css = 0.0
		_safe_css_w = 0.0
		return
	if _safe_probe_vp.is_equal_approx(vp):
		return
	_safe_probe_vp = vp
	_safe_top_css = 0.0
	_safe_css_w = 0.0
	var js = Engine.get_singleton("JavaScriptBridge")
	if js == null:
		return
	var raw: Variant = js.eval(
		"(function(){try{"
		+ "var d=document.getElementById('nini-safe-top-probe');"
		+ "if(!d){"
		+ "var host=document.body||document.documentElement;"
		+ "if(!host){return '{}';}"
		+ "d=document.createElement('div');"
		+ "d.id='nini-safe-top-probe';"
		+ "d.style.cssText='position:fixed;top:0;left:0;width:0;height:0;padding-top:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none;';"
		+ "host.appendChild(d);"
		+ "}"
		+ "var v=parseFloat(window.getComputedStyle(d).paddingTop);"
		+ "if(!isFinite(v)||v<0||v>400){v=0;}"
		+ "var w=Number(window.innerWidth)||0;"
		+ "return JSON.stringify({top:v,w:w});"
		+ "}catch(e){return '{}';}})()"
	)
	if typeof(raw) != TYPE_STRING:
		return
	var parsed: Variant = JSON.parse_string(str(raw))
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	_safe_top_css = clampf(float(parsed.get("top", 0.0)), 0.0, 400.0)
	_safe_css_w = maxf(0.0, float(parsed.get("w", 0.0)))

func _bottom_shift() -> float:
	return _view_h - _logical.y

func _restart_rect() -> Rect2:
	var shift := (_view_h - _logical.y) * 0.5
	return Rect2(RESTART_RECT.position + Vector2(0.0, shift), RESTART_RECT.size)

func _pause_rect() -> Rect2:
	return Rect2(PAUSE_RECT.position + Vector2(0.0, _safe_top), PAUSE_RECT.size)

func _mute_rect() -> Rect2:
	return Rect2(MUTE_RECT.position + Vector2(0.0, _safe_top), MUTE_RECT.size)

func _joy_center() -> Vector2:
	return JOY_CENTER + Vector2(0.0, _bottom_shift())

func _attack_center() -> Vector2:
	return ATTACK_CENTER + Vector2(0.0, _bottom_shift())

func _dodge_center() -> Vector2:
	return DODGE_CENTER + Vector2(0.0, _bottom_shift())

func _cam_min_for_view() -> float:
	return _start_pos.y - (1.0 - _scroll_anchor) * _view_h

func _cam_y() -> float:
	var cam_min := _cam_min_for_view()
	var anchor_offset := (1.0 - _scroll_anchor) * _view_h
	var top_cam := maxf(cam_min, _stage_length - _view_h)
	return clampf(player_pos.y - anchor_offset, cam_min, top_cam)

func _wy_to_screen(wy: float, cam: float) -> float:
	return _view_h - (wy - cam)

func progress() -> float:
	return clampf(player_pos.y / maxf(1.0, _stage_length), 0.0, 1.0)

func phase_name() -> String:
	if result != "":
		return result
	if paused:
		return "paused"
	return "playing"

func state_snapshot() -> Dictionary:
	var boss_hp := 0
	var boss_max := 0
	var boss_phase := 0
	var boss_name := ""
	if boss_active and not boss.is_empty():
		boss_hp = maxi(0, int(round(float(boss.get("hp", 0.0)))))
		boss_max = int(round(float(boss.get("maxHp", 0.0))))
		boss_phase = boss_phase_index
		boss_name = str(boss.get("name", ""))
	var dialogue := ""
	if not dialogue_queue.is_empty():
		dialogue = str(dialogue_queue[0].get("text", ""))
	var audio_stats := _audio.stats() if _audio != null else {}
	return {
		"game": "zhaoyun-rescue",
		"phase": phase_name(),
		"title": str(_gameplay.get("title", "")),
		"orientation": str(_gameplay.get("orientation", "portrait")),
		"logicalWidth": int(_logical.x),
		"logicalHeight": int(_logical.y),
		"result": result,
		"hp": hp,
		"maxHp": max_hp,
		"progress": snappedf(progress(), 0.0001),
		"progressPct": int(floor(progress() * 100.0)),
		"kills": kills,
		"score": score,
		"hasBaby": has_baby,
		"hasSword": has_sword,
		"bossHp": boss_hp,
		"bossMaxHp": boss_max,
		"bossPhase": boss_phase,
		"bossPhaseName": _boss_phase_label(boss_phase),
		"bossName": boss_name,
		"bossActive": boss_active,
		"zhangfeiActive": zhangfei_active,
		"player": [snappedf(player_pos.x, 0.01), snappedf(player_pos.y, 0.01), 0.0],
		"playerX": snappedf(player_pos.x, 0.01),
		"playerY": snappedf(player_pos.y, 0.01),
		"enemies": enemies.size(),
		"projectiles": projectiles.size(),
		"pickups": pickups.size(),
		"waveIndex": wave_index,
		"dialogue": dialogue,
		"announce": announce_text,
		"paused": paused,
		"muted": muted,
		"audioUnlocked": audio_unlocked,
		"bgmPlaying": bool(audio_stats.get("bgmPlaying", false)),
		"sfxPlays": int(audio_stats.get("sfxPlays", 0)),
		"bpm": int(audio_stats.get("bpm", 0)),
		"difficulty": _difficulty_key,
		"fontLoaded": _font_loaded,
		"elapsed": snappedf(elapsed, 0.01),
	}

func _boss_phase_label(index: int) -> String:
	var phases := _array_of(_boss_cfg.get("phases", []))
	if index >= 0 and index < phases.size() and typeof(phases[index]) == TYPE_DICTIONARY:
		return str(phases[index].get("name", ""))
	return ""

func drain_events() -> Array:
	var out := pending_events.duplicate()
	pending_events.clear()
	return out

func _emit(name: String, payload: Dictionary = {}) -> void:
	pending_events.append({"name": name, "payload": payload})

# ---------------------------------------------------------------- reset / restart

func reset_run(emit_restart: bool = true) -> void:
	var start := _vec2_from(_stage.get("start", [360, 140]), Vector2(360, 140))
	player_pos = start
	facing = Vector2(0, 1)
	max_hp = _int_of(_player_cfg.get("maxHp", 120), 120)
	hp = max_hp
	attack_cd = 0.0
	attack_anim = 0.0
	attack_pending = false
	attack_hit_timer = 0.0
	attack_dir = Vector2(0, 1)
	dodge_timer = 0.0
	dodge_cd = 0.0
	dodge_dir = Vector2.ZERO
	invuln = 0.0
	has_baby = false
	has_sword = false
	paused = false
	result = ""
	elapsed = 0.0
	score = 0
	kills = 0
	wave_index = 0
	story_done.clear()
	wave_done.clear()
	enemies.clear()
	projectiles.clear()
	pickups.clear()
	npc_markers.clear()
	effects.clear()
	boss = {}
	boss_phase_index = 0
	boss_active = false
	zhangfei_active = false
	zhangfei_timer = 0.0
	dialogue_queue.clear()
	_last_dialogue_text = ""
	announce_text = ""
	announce_timer = 0.0
	shake = 0.0
	hit_flash = 0.0
	_enemy_seq = 0
	_touch_move = Vector2.ZERO
	_joy_active = false
	_joy_index = -1
	if _audio != null:
		_audio.set_paused(false)
		_audio.set_muted(muted)
	if emit_restart:
		_emit("restarted", {"score": 0})

# ---------------------------------------------------------------- audio

func unlock_audio() -> void:
	if _audio == null:
		return
	if audio_unlocked:
		return
	audio_unlocked = true
	_audio.unlock()
	_emit("audio_unlocked", {"bpm": _audio.current_bpm(), "bgmPlaying": _audio.is_bgm_playing()})

func _toggle_mute() -> void:
	muted = not muted
	if _audio != null:
		_audio.set_muted(muted)
	_emit("muted" if muted else "unmuted", {"muted": muted})

func _toggle_pause() -> void:
	if result != "":
		return
	paused = not paused
	if _audio != null:
		_audio.set_paused(paused)
	_emit("paused" if paused else "resumed", {"paused": paused})
	if _audio != null:
		_audio.play_sfx("ui")

func _play_sfx(name: String) -> void:
	if _audio != null:
		_audio.play_sfx(name)

func set_host_paused(value: bool) -> void:
	_host_paused = value
	if _audio != null:
		_audio.set_paused(value or paused)

func _sfx_name(key: String, fallback: String) -> String:
	var table := _dict_of(_audio_cfg.get("sfx", {}))
	return str(table.get(key, fallback))

# ---------------------------------------------------------------- simulation step

## Advance the simulation by `delta` seconds from an explicit input map:
## `{move: Vector2, attack: bool, dodge: bool, pause: bool, mute: bool, restart: bool}`.
func step(delta: float, input: Dictionary = {}) -> void:
	if not _configured:
		return
	clock += delta
	var any_input := false
	if input.has("mute") and bool(input["mute"]):
		any_input = true
		unlock_audio()
		_toggle_mute()
	if input.has("pause") and bool(input["pause"]):
		any_input = true
		unlock_audio()
		_toggle_pause()
	if input.has("restart") and bool(input["restart"]):
		any_input = true
		unlock_audio()
		if result != "":
			reset_run(true)
			_play_sfx("ui")
			return
	if result != "":
		_update_visual_timers(delta)
		return
	if paused:
		_update_visual_timers(delta)
		return
	elapsed += delta
	var move: Vector2 = Vector2.ZERO
	if input.has("move") and typeof(input["move"]) == TYPE_VECTOR2:
		move = input["move"]
	if move.length() > 1.0:
		move = move.normalized()
	if move.length() > 0.05:
		any_input = true
		facing = move.normalized()
	if input.has("attack") and bool(input["attack"]):
		any_input = true
	if input.has("dodge") and bool(input["dodge"]):
		any_input = true
	if any_input:
		unlock_audio()

	_update_visual_timers(delta)
	_update_player(delta, move, bool(input.get("attack", false)), bool(input.get("dodge", false)))
	_trigger_waves()
	_trigger_story()
	_update_pickups(delta)
	_update_enemies(delta)
	_update_boss(delta)
	_update_projectiles(delta)
	_check_victory()

func _update_visual_timers(delta: float) -> void:
	if invuln > 0.0:
		invuln = maxf(0.0, invuln - delta)
	if shake > 0.0:
		shake = maxf(0.0, shake - delta)
	if hit_flash > 0.0:
		hit_flash = maxf(0.0, hit_flash - delta)
	if announce_timer > 0.0:
		announce_timer = maxf(0.0, announce_timer - delta)
	if announce_timer <= 0.0:
		announce_text = ""
	if not dialogue_queue.is_empty():
		var head: Dictionary = dialogue_queue[0]
		head["remaining"] = float(head.get("remaining", 2.4)) - delta
		if float(head["remaining"]) <= 0.0:
			dialogue_queue.pop_front()
	var current_text := ""
	if not dialogue_queue.is_empty():
		current_text = str(dialogue_queue[0].get("text", ""))
	if current_text != _last_dialogue_text:
		_last_dialogue_text = current_text
		if not current_text.is_empty():
			_emit("dialogue", {"text": current_text})
	# floating effects
	var kept: Array = []
	for fx in effects:
		fx["t"] = float(fx.get("t", 0.0)) + delta
		if float(fx["t"]) < float(fx.get("life", 0.7)):
			kept.append(fx)
	effects = kept

func _update_player(delta: float, move: Vector2, attack_pressed: bool, dodge_pressed: bool) -> void:
	var speed := float(_player_cfg.get("speed", 300.0))
	var radius := float(_player_cfg.get("radius", 26.0))
	if dodge_timer > 0.0:
		dodge_timer = maxf(0.0, dodge_timer - delta)
		player_pos += dodge_dir * float(_player_cfg.get("dodgeSpeed", 780.0)) * delta
	else:
		player_pos += move * speed * delta
	player_pos.x = clampf(player_pos.x, _margin + radius, _lane_width - _margin - radius)
	player_pos.y = clampf(player_pos.y, 0.0, _stage_length - 60.0)
	if dodge_cd > 0.0:
		dodge_cd = maxf(0.0, dodge_cd - delta)
	if attack_cd > 0.0:
		attack_cd = maxf(0.0, attack_cd - delta)
	if attack_anim > 0.0:
		attack_anim = maxf(0.0, attack_anim - delta)
	if attack_pending:
		attack_hit_timer -= delta
		if attack_hit_timer <= 0.0:
			attack_pending = false
			_resolve_attack()
	if dodge_pressed and dodge_cd <= 0.0 and dodge_timer <= 0.0:
		dodge_dir = move.normalized() if move.length() > 0.05 else facing
		if dodge_dir.length() < 0.01:
			dodge_dir = Vector2(0, 1)
		dodge_timer = float(_player_cfg.get("dodgeTime", 0.20))
		dodge_cd = float(_player_cfg.get("dodgeCooldown", 0.60))
		_emit("dodge", {"x": snappedf(player_pos.x, 0.01), "y": snappedf(player_pos.y, 0.01)})
		_play_sfx(_sfx_name("dodge", "dodge"))
	if attack_pressed and attack_cd <= 0.0:
		attack_cd = float(_player_cfg.get("attackCooldown", 0.30))
		attack_anim = float(_player_cfg.get("attackRecover", 0.22))
		attack_dir = move.normalized() if move.length() > 0.05 else facing
		if attack_dir.length() < 0.01:
			attack_dir = Vector2(0, 1)
		facing = attack_dir
		attack_pending = true
		attack_hit_timer = float(_player_cfg.get("attackWindup", 0.05)) + float(_player_cfg.get("attackHitTime", 0.08))
		_emit("attack", {"dir": [snappedf(attack_dir.x, 0.001), snappedf(attack_dir.y, 0.001)]})
		_play_sfx(_sfx_name("attack", "attack"))

func _resolve_attack() -> void:
	var reach := float(_player_cfg.get("attackRange", 175.0))
	var arc_cos := cos(deg_to_rad(float(_player_cfg.get("attackArcDeg", 115.0)) * 0.5))
	var damage := _base_attack_damage()
	var knockback := float(_player_cfg.get("knockback", 90.0))
	var hit_any := false
	var to_kill: Array = []
	for enemy in enemies:
		var epos := Vector2(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)))
		var offset := epos - player_pos
		var dist := offset.length()
		var er := float(enemy.get("radius", 26.0))
		if dist > reach + er:
			continue
		if dist > 46.0 and offset.normalized().dot(attack_dir) < arc_cos:
			continue
		hit_any = true
		enemy["hp"] = float(enemy.get("hp", 0.0)) - damage
		enemy["hit_flash"] = 0.14
		var new_kb := Vector2(float(enemy.get("kb_x", 0.0)), float(enemy.get("kb_y", 0.0))) + attack_dir * knockback
		enemy["kb_x"] = new_kb.x
		enemy["kb_y"] = new_kb.y
		_push_effect(str(int(round(damage))), epos + Vector2(0, -34), _col["gold"])
		_emit("hit", {"target": str(enemy.get("type", "")), "damage": snappedf(damage, 0.01), "hp": snappedf(float(enemy["hp"]), 0.01)})
		if float(enemy["hp"]) <= 0.0:
			to_kill.append(enemy)
	if hit_any:
		_play_sfx(_sfx_name("hit", "hit"))
	for enemy in to_kill:
		_kill_enemy(enemy)
	if boss_active and not boss.is_empty():
		var bpos := Vector2(float(boss.get("x", 0.0)), float(boss.get("y", 0.0)))
		var boffset := bpos - player_pos
		var bdist := boffset.length()
		var br := float(boss.get("radius", 46.0))
		if bdist <= reach + br and (bdist <= 60.0 or boffset.normalized().dot(attack_dir) >= arc_cos):
			boss["hp"] = maxf(0.0, float(boss.get("hp", 0.0)) - damage)
			boss["hit_flash"] = 0.14
			var new_bkb := Vector2(float(boss.get("kb_x", 0.0)), float(boss.get("kb_y", 0.0))) + attack_dir * knockback * 0.35
			boss["kb_x"] = new_bkb.x
			boss["kb_y"] = new_bkb.y
			_push_effect(str(int(round(damage))), bpos + Vector2(0, -52), _col["gold"])
			_emit("hit", {"target": str(boss.get("type", "boss")), "damage": snappedf(damage, 0.01), "hp": snappedf(float(boss["hp"]), 0.01)})
			_play_sfx(_sfx_name("hit", "hit"))
			_update_boss_phase()

func _push_effect(text: String, world_pos: Vector2, color: Color) -> void:
	effects.append({"text": text, "x": world_pos.x, "y": world_pos.y, "t": 0.0, "life": 0.7, "color": color})

func _push_dialogue(lines: Array, speaker: String = "") -> void:
	var line_seconds := float(_dialogue_cfg.get("lineSeconds", 2.4))
	for line in lines:
		dialogue_queue.append({"text": str(line), "speaker": speaker, "remaining": line_seconds})

func _announce(text: String) -> void:
	announce_text = text
	announce_timer = float(_dialogue_cfg.get("announceSeconds", 2.6))

func _hurt_player(amount: float, source: String) -> void:
	if result != "":
		return
	if invuln > 0.0 or dodge_timer > 0.0:
		return
	var dmg := maxi(1, int(round(amount * _enemy_dmg_scale())))
	hp -= dmg
	invuln = float(_player_cfg.get("hurtInvulnerable", 0.9))
	shake = float(_player_cfg.get("hitShake", 0.22))
	hit_flash = 0.18
	_push_effect("-%d" % dmg, player_pos + Vector2(0, -40), _col["hp"])
	_emit("player_hurt", {"hp": maxi(0, hp), "maxHp": max_hp, "damage": dmg, "source": source})
	_play_sfx(_sfx_name("hurt", "hurt"))
	if hp <= 0:
		hp = 0
		_finish("defeat")

func _finish(kind: String) -> void:
	if result != "":
		return
	result = kind
	attack_pending = false
	projectiles.clear()
	_emit("victory" if kind == "victory" else "defeat", {
		"score": score,
		"kills": kills,
		"hasBaby": has_baby,
		"hasSword": has_sword,
		"progress": snappedf(progress(), 0.0001),
		"hp": hp,
	})
	_play_sfx(_sfx_name("victory" if kind == "victory" else "defeat", "victory" if kind == "victory" else "defeat"))

# ---------------------------------------------------------------- waves / story

func _trigger_waves() -> void:
	while wave_index < _waves.size():
		var wave: Variant = _waves[wave_index]
		if typeof(wave) != TYPE_DICTIONARY:
			wave_index += 1
			continue
		if player_pos.y < float(wave.get("triggerY", 0.0)):
			break
		var wave_id := str(wave.get("id", "wave_%d" % wave_index))
		var spawns := _array_of(wave.get("spawns", []))
		var spawned := 0
		for group in spawns:
			if typeof(group) != TYPE_DICTIONARY:
				continue
			var etype := str(group.get("type", ""))
			var offsets := _array_of(group.get("offsets", []))
			for off in offsets:
				var offset := _vec2_from(off, Vector2(0, 160))
				_spawn_enemy(etype, Vector2(clampf(_lane_width * 0.5 + offset.x, _margin + 30.0, _lane_width - _margin - 30.0), clampf(float(wave.get("triggerY", 0.0)) + offset.y, 10.0, _stage_length - 20.0)))
				spawned += 1
		wave_done[wave_id] = true
		wave_index += 1
		_emit("wave_started", {"id": wave_id, "index": wave_index - 1, "spawned": spawned})

func _spawn_enemy(etype: String, at: Vector2) -> Dictionary:
	var cfg := _dict_of(_enemy_cfgs.get(etype, {}))
	var hp_value := float(cfg.get("hp", 24.0)) * _enemy_hp_scale()
	var max_hp_value := maxf(1.0, hp_value)
	_enemy_seq += 1
	var enemy := {
		"id": _enemy_seq,
		"type": etype,
		"name": str(cfg.get("name", etype)),
		"kind": str(cfg.get("kind", "melee")),
		"x": at.x,
		"y": at.y,
		"hp": max_hp_value,
		"maxHp": max_hp_value,
		"radius": float(cfg.get("radius", 26.0)),
		"speed": float(cfg.get("speed", 120.0)),
		"damage": float(cfg.get("damage", 10.0)),
		"attackRange": float(cfg.get("attackRange", float(cfg.get("radius", 26.0)) + 36.0)),
		"attackCooldown": float(cfg.get("attackCooldown", 1.1)),
		"attackTimer": 0.5,
		"shootTimer": float(cfg.get("shootCooldown", 1.9)) * 0.6,
		"chargeTimer": 1.2,
		"state": "chase",
		"stateTimer": 0.0,
		"chargeDir": Vector2.ZERO,
		"chargeHit": false,
		"score": int(cfg.get("score", 10)),
		"color": str(cfg.get("color", "#8a2b2b")),
		"drop": str(cfg.get("drop", "")),
		"hit_flash": 0.0,
		"kb_x": 0.0,
		"kb_y": 0.0,
		"anim": 0.0,
	}
	enemies.append(enemy)
	return enemy

func _trigger_story() -> void:
	for item in _story_items:
		if typeof(item) != TYPE_DICTIONARY:
			continue
		var sid := str(item.get("id", ""))
		if sid.is_empty() or story_done.has(sid):
			continue
		if player_pos.y < float(item.get("triggerY", 0.0)):
			continue
		story_done[sid] = true
		var kind := str(item.get("type", "npc"))
		var lines := _array_of(item.get("dialog", []))
		var sfx_key := str(item.get("sfx", ""))
		match kind:
			"npc":
				var marker := {
					"id": sid,
					"name": str(item.get("name", "")),
					"x": float(item.get("x", _lane_width * 0.5)),
					"y": float(item.get("triggerY", 0.0)),
					"picked": false,
				}
				npc_markers.append(marker)
				if not lines.is_empty():
					_push_dialogue(lines, marker["name"])
				_announce(str(item.get("announce", marker["name"])))
				var grant := str(item.get("grant", "baby"))
				if grant != "" and _pickups_cfg.has(grant):
					var pcfg := _dict_of(_pickups_cfg[grant])
					pickups.append({
						"type": grant,
						"x": marker["x"],
						"y": marker["y"],
						"radius": float(pcfg.get("radius", 80.0)),
						"picked": false,
						"storyId": sid,
						"autoAfterY": float(item.get("autoPickupAfterY", marker["y"] + 60.0)),
					})
				_emit("story_trigger", {"id": sid, "type": kind, "name": marker["name"]})
				if sfx_key != "":
					_play_sfx(_sfx_name(sfx_key, "pickup"))
			"spawn":
				var spawn_x := float(item.get("x", _lane_width * 0.5))
				var spawn_y := float(item.get("triggerY", 0.0))
				var spawn_arr := _vec2_from(item.get("spawn", null), Vector2(spawn_x, spawn_y + 190.0))
				_spawn_enemy(str(item.get("enemy", "")), spawn_arr)
				if not lines.is_empty():
					_push_dialogue(lines, "")
				_announce(str(item.get("announce", "")))
				_emit("elite_spawn", {"id": sid, "enemy": str(item.get("enemy", "")), "x": spawn_arr.x, "y": spawn_arr.y})
				if sfx_key != "":
					_play_sfx(_sfx_name(sfx_key, "boss_phase"))
			"boss":
				var boss_arr := _vec2_from(item.get("spawn", [_lane_width * 0.5, float(item.get("triggerY", 0.0)) + 200.0]), Vector2(_lane_width * 0.5, 6000.0))
				_spawn_boss(boss_arr)
				if not lines.is_empty():
					_push_dialogue(lines, "")
				_announce(str(item.get("announce", "")))
				var zf_phase := _int_of(item.get("zhangfeiAtPhase", _int_of(_boss_cfg.get("zhangfeiAtPhase", 1), 1)), 1)
				boss["zhangfeiAtPhase"] = zf_phase
				_emit("boss_spawn", {"name": str(_boss_cfg.get("name", "Boss")), "hp": int(round(float(boss.get("hp", 0.0)))), "x": boss_arr.x, "y": boss_arr.y})
				if sfx_key != "":
					_play_sfx(_sfx_name(sfx_key, "boss_spawn"))

func _spawn_boss(at: Vector2) -> void:
	var hp_value := float(_boss_cfg.get("hp", 500.0)) * _enemy_hp_scale()
	boss = {
		"id": _enemy_seq + 1000,
		"type": "boss",
		"name": str(_boss_cfg.get("name", "Boss")),
		"x": at.x,
		"y": at.y,
		"hp": hp_value,
		"maxHp": maxf(1.0, hp_value),
		"radius": float(_boss_cfg.get("radius", 46.0)),
		"speed": float(_boss_cfg.get("speed", 150.0)),
		"meleeRange": float(_boss_cfg.get("meleeRange", 132.0)),
		"meleeCooldown": float(_boss_cfg.get("meleeCooldown", 1.15)),
		"meleeTimer": 0.9,
		"chargeCooldown": float(_boss_cfg.get("chargeCooldown", 3.2)),
		"chargeSpeed": float(_boss_cfg.get("chargeSpeed", 640.0)),
		"chargeDuration": float(_boss_cfg.get("chargeDuration", 0.5)),
		"chargeMinDistance": float(_boss_cfg.get("chargeMinDistance", 190.0)),
		"chargeTimer": 1.8,
		"volleyTimer": 0.8,
		"summonTimer": 1.5,
		"contactDamage": float(_boss_cfg.get("contactDamage", 18.0)),
		"phase": 0,
		"state": "chase",
		"stateTimer": 0.0,
		"chargeDir": Vector2.ZERO,
		"chargeHit": false,
		"score": int(_boss_cfg.get("score", 300)),
		"hit_flash": 0.0,
		"kb_x": 0.0,
		"kb_y": 0.0,
	}
	boss_phase_index = 0
	boss_active = true

func _update_pickups(delta: float) -> void:
	for pickup in pickups:
		if bool(pickup.get("picked", false)):
			continue
		var ptype := str(pickup.get("type", ""))
		var ppos := Vector2(float(pickup.get("x", 0.0)), float(pickup.get("y", 0.0)))
		var radius := float(pickup.get("radius", 80.0))
		var near := ppos.distance_to(player_pos) <= radius + float(_player_cfg.get("radius", 26.0)) * 0.5
		var passed := ptype == "baby" and player_pos.y >= float(pickup.get("autoAfterY", 1.0e9))
		if near or passed:
			pickup["picked"] = true
			var pcfg := _dict_of(_pickups_cfg.get(ptype))
			var bonus := int(round(float(pcfg.get("score", 0)) * _score_scale()))
			score += bonus
			if ptype == "baby":
				has_baby = true
				for marker in npc_markers:
					if str(marker.get("id", "")) == str(pickup.get("storyId", "")):
						marker["picked"] = true
				_push_dialogue(["赵云：阿斗在此，少主勿惊！"], "赵云")
				_announce(str(pcfg.get("text", "抱起阿斗")))
				_emit("rescue_pickup", {"hasBaby": true, "score": bonus, "x": snappedf(player_pos.x, 0.01), "y": snappedf(player_pos.y, 0.01)})
				_play_sfx(_sfx_name("baby_rescue", "baby_rescue"))
			elif ptype == "qinggang_sword":
				has_sword = true
				_push_dialogue(["赵云：青釭剑在手，曹军何惧！"], "赵云")
				_announce(str(pcfg.get("text", "获得青釭剑")))
				_emit("sword_pickup", {"hasSword": true, "score": bonus, "damageScale": float(_player_cfg.get("swordDamageScale", 1.75))})
				_play_sfx(_sfx_name("sword_pickup", "sword_pickup"))
			else:
				_emit("pickup", {"type": ptype, "score": bonus})
				_play_sfx(_sfx_name("pickup", "pickup"))
	var kept: Array = []
	for pickup in pickups:
		if not bool(pickup.get("picked", false)):
			kept.append(pickup)
	pickups = kept

# ---------------------------------------------------------------- enemies

func _kill_enemy(enemy: Dictionary) -> void:
	if bool(enemy.get("dead", false)):
		return
	enemy["dead"] = true
	var etype := str(enemy.get("type", ""))
	var gained := int(round(float(enemy.get("score", 0)) * _score_scale()))
	kills += 1
	score += gained
	_push_effect("+%d" % gained, Vector2(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0))) + Vector2(0, -46), _col["gold"])
	_emit("enemy_killed", {"type": etype, "name": str(enemy.get("name", etype)), "score": gained, "kills": kills})
	_play_sfx(_sfx_name("kill", "kill"))
	var drop := str(enemy.get("drop", ""))
	if drop != "" and _pickups_cfg.has(drop):
		var pcfg := _dict_of(_pickups_cfg[drop])
		pickups.append({
			"type": drop,
			"x": float(enemy.get("x", 0.0)),
			"y": float(enemy.get("y", 0.0)),
			"radius": float(pcfg.get("radius", 80.0)),
			"picked": false,
			"storyId": "",
			"autoAfterY": 1.0e9,
		})
		_emit("sword_dropped", {"type": drop, "x": snappedf(float(enemy.get("x", 0.0)), 0.01), "y": snappedf(float(enemy.get("y", 0.0)), 0.01)})
	var kept: Array = []
	for item in enemies:
		if not bool(item.get("dead", false)):
			kept.append(item)
	enemies = kept

func _update_enemies(delta: float) -> void:
	var player_radius := float(_player_cfg.get("radius", 26.0))
	for enemy in enemies:
		if bool(enemy.get("dead", false)):
			continue
		enemy["anim"] = float(enemy.get("anim", 0.0)) + delta
		if float(enemy.get("hit_flash", 0.0)) > 0.0:
			enemy["hit_flash"] = maxf(0.0, float(enemy["hit_flash"]) - delta)
		var epos := Vector2(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)))
		var kb := Vector2(float(enemy.get("kb_x", 0.0)), float(enemy.get("kb_y", 0.0)))
		epos += kb * delta
		kb *= exp(-9.0 * delta)
		var to_player := player_pos - epos
		var dist := maxf(0.001, to_player.length())
		var dir := to_player / dist
		var speed := float(enemy.get("speed", 120.0))
		var kind := str(enemy.get("kind", "melee"))
		var radius := float(enemy.get("radius", 26.0))
		var damage := float(enemy.get("damage", 10.0))
		match kind:
			"archer":
				var keep_min := float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("keepMin", 250.0))
				var keep_max := float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("keepMax", 430.0))
				if dist < keep_min:
					epos -= dir * speed * delta
				elif dist > keep_max:
					epos += dir * speed * delta
				enemy["shootTimer"] = float(enemy.get("shootTimer", 1.0)) - delta
				if float(enemy["shootTimer"]) <= 0.0 and dist <= keep_max * 1.4:
					enemy["shootTimer"] = float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("shootCooldown", 1.9))
					_fire_projectile(epos + dir * (radius + 8.0), dir, float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("projectileSpeed", 420.0)), float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("projectileDamage", 9.0)), 8.0, "arrow")
			"cavalry":
				var state := str(enemy.get("state", "chase"))
				if state == "charge":
					var cdir: Vector2 = enemy.get("chargeDir", Vector2.ZERO)
					epos += cdir * float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("chargeSpeed", 540.0)) * delta
					if not bool(enemy.get("chargeHit", false)) and epos.distance_to(player_pos) <= radius + player_radius + 10.0:
						enemy["chargeHit"] = true
						_hurt_player(damage, str(enemy.get("type", "cavalry")))
					enemy["stateTimer"] = float(enemy.get("stateTimer", 0.0)) - delta
					if float(enemy["stateTimer"]) <= 0.0:
						enemy["state"] = "chase"
				elif state == "telegraph":
					enemy["stateTimer"] = float(enemy.get("stateTimer", 0.0)) - delta
					if float(enemy["stateTimer"]) <= 0.0:
						enemy["state"] = "charge"
						enemy["stateTimer"] = float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("chargeDuration", 0.45))
						enemy["chargeDir"] = dir
						enemy["chargeHit"] = false
				else:
					epos += dir * speed * delta
					enemy["chargeTimer"] = float(enemy.get("chargeTimer", 0.0)) - delta
					if dist <= float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("chargeRange", 320.0)) and float(enemy["chargeTimer"]) <= 0.0 and dist > radius + 50.0:
						enemy["state"] = "telegraph"
						enemy["stateTimer"] = 0.26
						enemy["chargeTimer"] = float(_enemy_cfgs.get(str(enemy.get("type", "")), {}).get("chargeCooldown", 2.2)) + 0.26
					elif dist <= radius + 44.0:
						enemy["attackTimer"] = float(enemy.get("attackTimer", 0.5)) - delta
						if float(enemy["attackTimer"]) <= 0.0:
							enemy["attackTimer"] = float(enemy.get("attackCooldown", 1.1))
							_hurt_player(damage, str(enemy.get("type", "cavalry")))
			_:
				var attack_range := float(enemy.get("attackRange", radius + 36.0))
				if dist > attack_range * 0.78:
					epos += dir * speed * delta
				enemy["attackTimer"] = float(enemy.get("attackTimer", 0.5)) - delta
				if dist <= attack_range + player_radius * 0.6 and float(enemy["attackTimer"]) <= 0.0:
					enemy["attackTimer"] = float(enemy.get("attackCooldown", 1.1))
					_hurt_player(damage, str(enemy.get("type", "enemy")))
		epos.x = clampf(epos.x, _margin + radius, _lane_width - _margin - radius)
		epos.y = clampf(epos.y, 0.0, _stage_length - 10.0)
		enemy["x"] = epos.x
		enemy["y"] = epos.y
		enemy["kb_x"] = kb.x
		enemy["kb_y"] = kb.y
		if result != "":
			break

func _fire_projectile(from: Vector2, dir: Vector2, speed: float, damage: float, radius: float, kind: String) -> void:
	var d := dir.normalized() if dir.length() > 0.001 else Vector2(0, -1)
	projectiles.append({
		"x": from.x,
		"y": from.y,
		"vx": d.x * speed,
		"vy": d.y * speed,
		"damage": damage,
		"radius": radius,
		"life": 3.2,
		"kind": kind,
	})

func _update_projectiles(delta: float) -> void:
	var player_radius := float(_player_cfg.get("radius", 26.0))
	var kept: Array = []
	for proj in projectiles:
		proj["x"] = float(proj.get("x", 0.0)) + float(proj.get("vx", 0.0)) * delta
		proj["y"] = float(proj.get("y", 0.0)) + float(proj.get("vy", 0.0)) * delta
		proj["life"] = float(proj.get("life", 0.0)) - delta
		var ppos := Vector2(float(proj["x"]), float(proj["y"]))
		if ppos.distance_to(player_pos) <= float(proj.get("radius", 8.0)) + player_radius:
			_hurt_player(float(proj.get("damage", 8.0)), str(proj.get("kind", "arrow")))
			continue
		if float(proj["life"]) <= 0.0 or ppos.x < -40.0 or ppos.x > _lane_width + 40.0 or ppos.y < -80.0 or ppos.y > _stage_length + 80.0:
			continue
		kept.append(proj)
	projectiles = kept

# ---------------------------------------------------------------- boss

func _update_boss(delta: float) -> void:
	if not boss_active or boss.is_empty():
		return
	boss["anim"] = float(boss.get("anim", 0.0)) + delta
	if float(boss.get("hit_flash", 0.0)) > 0.0:
		boss["hit_flash"] = maxf(0.0, float(boss["hit_flash"]) - delta)
	var bpos := Vector2(float(boss.get("x", 0.0)), float(boss.get("y", 0.0)))
	var kb := Vector2(float(boss.get("kb_x", 0.0)), float(boss.get("kb_y", 0.0)))
	bpos += kb * delta
	kb *= exp(-8.0 * delta)
	var to_player := player_pos - bpos
	var dist := maxf(0.001, to_player.length())
	var dir := to_player / dist
	var phases := _array_of(_boss_cfg.get("phases", []))
	var phase_cfg := _dict_of(phases[boss_phase_index]) if boss_phase_index < phases.size() else {}
	var speed_scale := float(phase_cfg.get("speedScale", 1.0))
	var speed := float(boss.get("speed", 150.0)) * speed_scale
	var radius := float(boss.get("radius", 46.0))
	var melee_range := float(boss.get("meleeRange", 132.0))
	var state := str(boss.get("state", "chase"))
	if state == "charge":
		var cdir: Vector2 = boss.get("chargeDir", Vector2.ZERO)
		bpos += cdir * float(boss.get("chargeSpeed", 640.0)) * delta
		if not bool(boss.get("chargeHit", false)) and bpos.distance_to(player_pos) <= radius + float(_player_cfg.get("radius", 26.0)) + 16.0:
			boss["chargeHit"] = true
			_hurt_player(float(boss.get("contactDamage", 18.0)), "boss_charge")
		boss["stateTimer"] = float(boss.get("stateTimer", 0.0)) - delta
		if float(boss["stateTimer"]) <= 0.0:
			boss["state"] = "chase"
	else:
		if dist > melee_range * 0.72:
			bpos += dir * speed * delta
		boss["meleeTimer"] = float(boss.get("meleeTimer", 0.9)) - delta
		if dist <= melee_range + float(_player_cfg.get("radius", 26.0)) * 0.5 and float(boss["meleeTimer"]) <= 0.0:
			boss["meleeTimer"] = float(boss.get("meleeCooldown", 1.15))
			_hurt_player(float(boss.get("contactDamage", 18.0)), "boss_melee")
		boss["chargeTimer"] = float(boss.get("chargeTimer", 1.8)) - delta
		if float(boss["chargeTimer"]) <= 0.0 and dist >= float(boss.get("chargeMinDistance", 190.0)):
			boss["state"] = "charge"
			boss["stateTimer"] = float(boss.get("chargeDuration", 0.5))
			boss["chargeDir"] = dir
			boss["chargeHit"] = false
			boss["chargeTimer"] = float(boss.get("chargeCooldown", 3.2)) + float(boss.get("chargeDuration", 0.5))
			_emit("boss_charge", {"dir": [snappedf(dir.x, 0.001), snappedf(dir.y, 0.001)]})
	var volley_count := _int_of(phase_cfg.get("volleyCount", 0), 0)
	if volley_count > 0:
		boss["volleyTimer"] = float(boss.get("volleyTimer", 0.8)) - delta
		if float(boss["volleyTimer"]) <= 0.0:
			boss["volleyTimer"] = float(phase_cfg.get("volleyCooldown", 2.4))
			_boss_volley(bpos, dir, volley_count)
	var summon_count := _int_of(phase_cfg.get("summon", 0), 0)
	if summon_count > 0:
		boss["summonTimer"] = float(boss.get("summonTimer", 1.5)) - delta
		if float(boss["summonTimer"]) <= 0.0:
			boss["summonTimer"] = float(phase_cfg.get("summonCooldown", 5.0))
			for i in summon_count:
				var side := -1.0 if i % 2 == 0 else 1.0
				_spawn_enemy("cao_soldier", Vector2(clampf(bpos.x + side * 120.0, _margin + 30.0, _lane_width - _margin - 30.0), clampf(bpos.y - 90.0 - float(i) * 40.0, 10.0, _stage_length - 20.0)))
			_emit("boss_summon", {"count": summon_count})
	bpos.x = clampf(bpos.x, _margin + radius, _lane_width - _margin - radius)
	bpos.y = clampf(bpos.y, 0.0, _stage_length - 10.0)
	boss["x"] = bpos.x
	boss["y"] = bpos.y
	boss["kb_x"] = kb.x
	boss["kb_y"] = kb.y
	if zhangfei_active:
		zhangfei_timer -= delta
		if zhangfei_timer <= 0.0:
			zhangfei_timer = float(_zhangfei_cfg.get("strikeInterval", 3.2))
			var zf_damage := float(_zhangfei_cfg.get("strikeDamage", 26.0))
			boss["hp"] = maxf(0.0, float(boss.get("hp", 0.0)) - zf_damage)
			boss["hit_flash"] = 0.2
			_push_effect("张飞 %d" % int(round(zf_damage)), Vector2(float(boss["x"]), float(boss["y"])) + Vector2(0, -60), _col["sword"])
			_emit("zhangfei_strike", {"damage": snappedf(zf_damage, 0.01), "bossHp": snappedf(float(boss["hp"]), 0.01)})
			_play_sfx(_sfx_name("hit", "hit"))
			_update_boss_phase()
	_update_boss_phase()
	if result != "":
		return

func _boss_volley(from: Vector2, dir: Vector2, count: int) -> void:
	var base := atan2(dir.y, dir.x)
	var spread := deg_to_rad(100.0)
	for k in count:
		var angle := base
		if count > 1:
			angle = base - spread * 0.5 + spread * (float(k) / float(count - 1))
		var vdir := Vector2(cos(angle), sin(angle))
		_fire_projectile(from + vdir * 30.0, vdir, float(_boss_cfg.get("projectileSpeed", 380.0)), float(_boss_cfg.get("projectileDamage", 12.0)), 12.0, "boss_arrow")
	_emit("boss_volley", {"count": count})
	_play_sfx(_sfx_name("attack", "attack"))

func _update_boss_phase() -> void:
	if not boss_active or boss.is_empty():
		return
	var phases := _array_of(_boss_cfg.get("phases", []))
	if phases.is_empty():
		return
	var max_hp_value := maxf(1.0, float(boss.get("maxHp", 1.0)))
	var pct := float(boss.get("hp", 0.0)) / max_hp_value * 100.0
	var desired := 0
	for i in range(1, phases.size()):
		var item := _dict_of(phases[i])
		if pct <= float(item.get("atHpPct", 0.0)):
			desired = i
	if desired > boss_phase_index:
		boss_phase_index = desired
		boss["phase"] = desired
		var phase_cfg := _dict_of(phases[desired])
		_emit("boss_phase", {"phase": desired, "name": str(phase_cfg.get("name", "")), "hp": snappedf(float(boss.get("hp", 0.0)), 0.01)})
		_play_sfx(_sfx_name("boss_phase", "boss_phase"))
		var zf_at := _int_of(boss.get("zhangfeiAtPhase", _int_of(_boss_cfg.get("zhangfeiAtPhase", 1), 1)), 1)
		var arrives := bool(phase_cfg.get("zhangfeiArrive", false)) or desired == zf_at
		if arrives and not zhangfei_active:
			zhangfei_active = true
			zhangfei_timer = float(_zhangfei_cfg.get("strikeInterval", 3.2)) * 0.5
			var lines := _array_of(_zhangfei_cfg.get("lines", []))
			_push_dialogue(lines, str(_zhangfei_cfg.get("name", "张飞")))
			_announce("%s 登场" % str(_zhangfei_cfg.get("name", "张飞")))
			_emit("zhangfei_arrive", {"name": str(_zhangfei_cfg.get("name", "张飞"))})
			_play_sfx(_sfx_name("zhangfei", "zhangfei"))
	if float(boss.get("hp", 0.0)) <= 0.0:
		_boss_dead()

func _boss_dead() -> void:
	if not boss_active:
		return
	boss_active = false
	var gained := int(round(float(boss.get("score", 300)) * _score_scale()))
	kills += 1
	score += gained
	_push_effect("+%d" % gained, Vector2(float(boss.get("x", 0.0)), float(boss.get("y", 0.0))) + Vector2(0, -60), _col["gold"])
	_emit("boss_killed", {"name": str(boss.get("name", "Boss")), "score": gained, "kills": kills})
	_play_sfx(_sfx_name("kill", "kill"))
	_finish("victory")

func _check_victory() -> void:
	if result != "":
		return
	if boss_active and not boss.is_empty() and float(boss.get("hp", 0.0)) <= 0.0:
		_boss_dead()

# ---------------------------------------------------------------- live input

func _live_move() -> Vector2:
	var v := Vector2.ZERO
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT):
		v.x -= 1.0
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):
		v.x += 1.0
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP):
		v.y += 1.0
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		v.y -= 1.0
	# `_touch_move` is screen-space (drag up -> y < 0); the world y axis grows
	# toward the top of the screen (W / Up = forward), so flip the vertical sign.
	v += Vector2(_touch_move.x, -_touch_move.y)
	if v.length() > 1.0:
		v = v.normalized()
	return v

func _to_logical(pos: Vector2) -> Vector2:
	_refresh_view()
	if _view_scale <= 0.0001:
		return pos
	# Tall viewports have offset (0, 0) (pos / scale); wide viewports keep the
	# original offset + scale inverse transform. Same metrics as `_draw()`.
	return (pos - _view_offset) / _view_scale

func _process(delta: float) -> void:
	if not _configured or _host_paused:
		return
	_refresh_view()
	var input := {
		"move": _live_move(),
		"attack": _edge_attack,
		"dodge": _edge_dodge,
		"pause": _edge_pause,
		"mute": _edge_mute,
		"restart": _edge_restart or _btn_restart,
	}
	_edge_attack = false
	_edge_dodge = false
	_edge_pause = false
	_edge_mute = false
	_edge_restart = false
	_btn_restart = false
	step(delta, input)
	for event in drain_events():
		event_emitted.emit(str(event.get("name", "")), event.get("payload", {}))
	queue_redraw()

func _input(event: InputEvent) -> void:
	if not _configured:
		return
	# Any trusted user gesture unlocks Web audio.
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
		if _joy_active and _joy_index == -1:
			_handle_pointer_move(motion_event.position, -1)

func _handle_key(keycode: int) -> void:
	if keycode == KEY_SPACE or keycode == KEY_J:
		_edge_attack = true
	elif keycode == KEY_SHIFT or keycode == KEY_K:
		_edge_dodge = true
	elif keycode == KEY_P:
		_edge_pause = true
	elif keycode == KEY_M:
		_edge_mute = true
	elif keycode == KEY_R:
		_edge_restart = true

func _handle_pointer_down(viewport_pos: Vector2, index: int) -> void:
	unlock_audio()
	var p := _to_logical(viewport_pos)
	if result != "":
		if _restart_rect().has_point(p):
			_btn_restart = true
		return
	if _pause_rect().has_point(p):
		_edge_pause = true
		return
	if _mute_rect().has_point(p):
		_edge_mute = true
		return
	if p.distance_to(_attack_center()) <= ATTACK_RADIUS:
		_edge_attack = true
		return
	if p.distance_to(_dodge_center()) <= DODGE_RADIUS:
		_edge_dodge = true
		return
	if p.x <= 360.0 and p.y >= 880.0 + _bottom_shift():
		_joy_active = true
		_joy_origin = p
		_joy_index = index
		_update_joy(p)

func _handle_pointer_move(viewport_pos: Vector2, index: int) -> void:
	if not _joy_active:
		return
	if _joy_index != index and not (_joy_index == -1 and index == -1):
		return
	_update_joy(_to_logical(viewport_pos))

func _handle_pointer_up(index: int) -> void:
	if _joy_active and (_joy_index == index or (_joy_index == -1 and index == -1)):
		_joy_active = false
		_joy_index = -1
		_touch_move = Vector2.ZERO

func _update_joy(p: Vector2) -> void:
	var delta_vec := p - _joy_origin
	if delta_vec.length() > JOY_RADIUS:
		delta_vec = delta_vec.normalized() * JOY_RADIUS
	_touch_move = delta_vec / JOY_RADIUS

# ---------------------------------------------------------------- drawing

func _ensure_font() -> void:
	if _font_checked:
		return
	_font_checked = true
	_font_loaded = false
	if _font_path.is_empty():
		return
	if not FileAccess.file_exists(_font_path):
		return
	# The pack ships the raw OTF bytes as `kind: data` `.bin` (Godot would
	# import an `.otf` in the project tree and write a `.import` sidecar into
	# the pack directory; the bytes still parse as a dynamic font).
	var bytes := FileAccess.get_file_as_bytes(_font_path)
	if bytes.is_empty():
		return
	var candidate := FontFile.new()
	candidate.data = bytes
	_font = candidate
	_font_loaded = true

func _font_obj() -> Font:
	_ensure_font()
	if _font_loaded and _font != null:
		return _font
	return ThemeDB.fallback_font

func _draw() -> void:
	if not _configured:
		return
	_ensure_font()
	var vp := _viewport_size()
	if vp.x <= 1.0 or vp.y <= 1.0:
		return
	_refresh_view(vp)
	draw_rect(Rect2(Vector2.ZERO, vp), Color(0.015, 0.016, 0.022))
	draw_set_transform(_view_offset, 0.0, Vector2(_view_scale, _view_scale))
	var cam := _cam_y()
	if shake > 0.0:
		var amp := shake * 26.0
		cam += sin(clock * 71.0) * amp
	_draw_background(cam)
	_draw_world(cam)
	_draw_hud()
	_draw_controls()
	_draw_overlays()
	draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)

func _ftext(pos: Vector2, text: String, size_px: int, color: Color, align: int = 0, width: float = -1.0) -> void:
	var f := _font_obj()
	if align == 1:
		draw_string(f, pos, text, HORIZONTAL_ALIGNMENT_CENTER, width, size_px, color)
	elif align == 2:
		draw_string(f, pos, text, HORIZONTAL_ALIGNMENT_RIGHT, width, size_px, color)
	else:
		draw_string(f, pos, text, HORIZONTAL_ALIGNMENT_LEFT, width, size_px, color)

func _text_width(text: String, size_px: int) -> float:
	var f := _font_obj()
	return f.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px).x

func _center_text(center_x: float, y: float, text: String, size_px: int, color: Color) -> void:
	var w := _text_width(text, size_px)
	_ftext(Vector2(center_x - w * 0.5, y), text, size_px, color)

func _draw_background(cam: float) -> void:
	# sky wash
	var top: Color = _col["skyTop"]
	var bottom: Color = _col["skyBottom"]
	var bands := 12
	for i in bands:
		var t := float(i) / float(bands - 1)
		var col := top.lerp(bottom, t)
		draw_rect(Rect2(0.0, float(i) * _view_h / float(bands), _logical.x, _view_h / float(bands) + 1.0), col)
	# moon + halo
	var moon_pos := Vector2(568.0, 138.0 - cam * 0.04)
	draw_circle(moon_pos, 96.0, Color(_col["moon"], 0.07))
	draw_circle(moon_pos, 68.0, Color(_col["moon"], 0.12))
	draw_circle(moon_pos, 50.0, _col["moon"])
	draw_circle(moon_pos + Vector2(-16, 10), 10.0, Color(_col["moon"], 0.75).darkened(0.25))
	draw_circle(moon_pos + Vector2(18, -12), 7.0, Color(_col["moon"], 0.75).darkened(0.25))
	# far ink-wash mountains (parallax)
	var mountain_col: Color = _col["ink"].lightened(0.06)
	mountain_col.a = 0.85
	var pts := PackedVector2Array()
	pts.append(Vector2(0, 430))
	var steps := 14
	for i in range(steps + 1):
		var x := float(i) / float(steps) * _logical.x
		var base := 392.0
		var h := sin(float(i) * 0.85 + 0.4) * 26.0 + sin(float(i) * 0.31 + 1.7) * 18.0
		pts.append(Vector2(x, base - absf(h) - cam * 0.08))
	pts.append(Vector2(_logical.x, 430))
	draw_colored_polygon(pts, mountain_col)
	# burning village silhouettes (mid parallax)
	var house_col: Color = _col["ink"].lightened(0.11)
	house_col.a = 0.95
	var ember: Color = _col["ember"]
	var fire: Color = _col["fire"]
	for i in 7:
		var wx := float(i) * 560.0 + 80.0
		var sx := fposmod(wx - cam * 0.42, 900.0) - 140.0
		var by := 470.0 + float(i % 3) * 8.0
		draw_rect(Rect2(sx, by - 54.0, 96.0, 54.0), house_col)
		var roof := PackedVector2Array([
			Vector2(sx - 14.0, by - 54.0), Vector2(sx + 48.0, by - 92.0),
			Vector2(sx + 110.0, by - 54.0),
		])
		draw_colored_polygon(roof, house_col)
		var flicker := 0.55 + 0.45 * sin(clock * 9.0 + float(i) * 1.7)
		var flame := Vector2(sx + 48.0 + sin(clock * 5.0 + float(i)) * 10.0, by - 18.0)
		draw_circle(flame, 26.0 + flicker * 16.0, Color(ember, 0.16 + flicker * 0.12))
		draw_circle(flame, 12.0 + flicker * 8.0, Color(fire, 0.55 + flicker * 0.3))
		draw_circle(flame + Vector2(sin(clock * 11.0 + float(i)) * 6.0, -14.0 - flicker * 8.0), 5.0, Color(1.0, 0.92, 0.62, 0.85))
		# smoke
		draw_circle(Vector2(sx + 46.0 + sin(clock * 1.3 + float(i)) * 18.0, by - 110.0 - fposmod(clock * 16.0 + float(i) * 20.0, 120.0)), 22.0, Color(0.12, 0.1, 0.12, 0.16))
	# battlefield ground (ink-wash)
	var ground_top := 400.0
	var ground: Color = _col["ground"]
	var ground_far: Color = _col["groundFar"]
	draw_rect(Rect2(0.0, ground_top, _logical.x, _view_h - ground_top), ground)
	draw_rect(Rect2(0.0, ground_top, _logical.x, 60.0), ground_far)
	# lane edges
	draw_rect(Rect2(0.0, ground_top, _margin * 0.72, _view_h - ground_top), _col["ink"].lightened(0.03))
	draw_rect(Rect2(_logical.x - _margin * 0.72, ground_top, _margin * 0.72, _view_h - ground_top), _col["ink"].lightened(0.03))
	# ink splashes scrolling with the camera
	for splash in _splashes:
		var sy := _wy_to_screen(float(splash["y"]), cam)
		if sy < ground_top - 20.0 or sy > _view_h + 30.0:
			continue
		draw_circle(Vector2(float(splash["x"]), sy), float(splash["rx"]) * 0.5, Color(0.04, 0.03, 0.05, 0.32))
	# depth lines on the lane
	var line_step := 220.0
	var first_line := floorf((cam - 100.0) / line_step) * line_step
	for i in 10:
		var wy := first_line + float(i) * line_step
		var sy := _wy_to_screen(wy, cam)
		if sy < ground_top or sy > _view_h:
			continue
		draw_line(Vector2(_margin, sy), Vector2(_lane_width - _margin, sy), Color(0.52, 0.36, 0.3, 0.08), 2.0)
	# torches along the lane edges
	var torch_step := 420.0
	var first_torch := floorf((cam - 200.0) / torch_step) * torch_step
	for i in 8:
		var wy := first_torch + float(i) * torch_step
		var sy := _wy_to_screen(wy, cam)
		if sy < ground_top + 20.0 or sy > _view_h - 40.0:
			continue
		for side in 2:
			var tx := _margin * 0.36 if side == 0 else _logical.x - _margin * 0.36
			draw_line(Vector2(tx, sy), Vector2(tx, sy - 46.0), Color(0.28, 0.2, 0.16, 0.9), 5.0)
			var fl := 0.6 + 0.4 * sin(clock * 10.0 + wy * 0.01 + float(side))
			draw_circle(Vector2(tx, sy - 54.0), 16.0 + fl * 8.0, Color(ember, 0.18))
			draw_circle(Vector2(tx, sy - 54.0), 7.0 + fl * 3.0, Color(fire, 0.85))
	# 长坂桥 (wooden bridge at the end of the stage)
	var bridge_top_wy := _bridge_start
	if cam + _view_h >= bridge_top_wy - 200.0:
		var top_sy := clampf(_wy_to_screen(bridge_top_wy + 900.0, cam), ground_top, _view_h)
		var bottom_sy := clampf(_wy_to_screen(bridge_top_wy - 100.0, cam), ground_top, _view_h)
		if bottom_sy > top_sy + 4.0:
			draw_rect(Rect2(_margin - 18.0, top_sy, _lane_width - _margin * 2.0 + 36.0, bottom_sy - top_sy), Color(0.3, 0.2, 0.14, 0.92))
			var planks := 24
			for i in planks:
				var py := top_sy + (bottom_sy - top_sy) * float(i) / float(planks)
				if fmod(float(i), 2.0) < 0.5:
					continue
				draw_rect(Rect2(_margin - 14.0, py, _lane_width - _margin * 2.0 + 28.0, maxf(2.0, (bottom_sy - top_sy) / float(planks) * 0.5)), Color(0.2, 0.13, 0.09, 0.85))
			for side in 2:
				var rx := _margin - 18.0 if side == 0 else _lane_width - _margin + 18.0
				draw_rect(Rect2(rx - 8.0, top_sy, 16.0, bottom_sy - top_sy), Color(0.42, 0.28, 0.18, 0.95))
				var post_step := 120.0
				var post_wy := floorf(bridge_top_wy / post_step) * post_step
				for i in 14:
					var psy := _wy_to_screen(post_wy + float(i) * post_step, cam)
					if psy < top_sy or psy > bottom_sy:
						continue
					draw_rect(Rect2(rx - 14.0, psy - 10.0, 28.0, 34.0), Color(0.48, 0.32, 0.2, 1.0))
					draw_rect(Rect2(rx - 14.0, psy - 10.0, 28.0, 8.0), Color(0.62, 0.42, 0.26, 1.0))
			var label_y := top_sy + 40.0
			_center_text(_logical.x * 0.5, label_y, _bridge_name, 34, Color(_col["hudLine"], 0.9))
	# embers floating over the whole scene
	for ember_p in _embers:
		var ey := fposmod(float(ember_p["y"]) - cam * float(ember_p["parallax"]) * 0.6 + clock * float(ember_p["speed"]), _view_h + 220.0) - 110.0
		var ex := float(ember_p["x"]) + sin(clock * 1.4 + float(ember_p["phase"])) * 26.0
		if ey < ground_top:
			continue
		var a := 0.35 + 0.35 * sin(clock * 4.0 + float(ember_p["phase"]))
		draw_circle(Vector2(ex, ey), float(ember_p["r"]), Color(ember, a * 0.8))

func _draw_world(cam: float) -> void:
	# pause / result keep the frozen frame visible below the overlay
	for marker in npc_markers:
		_draw_npc(marker, cam)
	for pickup in pickups:
		_draw_pickup(pickup, cam)
	for enemy in enemies:
		_draw_enemy(enemy, cam)
	if boss_active and not boss.is_empty():
		_draw_boss(cam)
	if zhangfei_active:
		_draw_zhangfei(cam)
	for enemy in enemies:
		_draw_enemy_hp(enemy, cam)
	for proj in projectiles:
		_draw_projectile(proj, cam)
	_draw_zhaoyun(cam)
	for fx in effects:
		var sy := _wy_to_screen(float(fx.get("y", 0.0)), cam) - float(fx.get("t", 0.0)) * 70.0
		var life := float(fx.get("life", 0.7))
		var alpha := clampf(1.0 - float(fx.get("t", 0.0)) / maxf(0.01, life), 0.0, 1.0)
		var col: Color = fx.get("color", _col["gold"])
		col.a = alpha
		_center_text(float(fx.get("x", 0.0)), sy, str(fx.get("text", "")), 24, col)

func _wy_screen(wy: float, cam: float) -> float:
	return _view_h - (wy - cam)

func _draw_zhaoyun(cam: float) -> void:
	var sy := _wy_screen(player_pos.y, cam)
	var p := Vector2(player_pos.x, sy)
	var visible_alpha := 1.0
	if invuln > 0.0 and dodge_timer <= 0.0:
		visible_alpha = 0.55 + 0.45 * absf(sin(clock * 28.0))
	if dodge_timer > 0.0:
		visible_alpha = 0.72
	# shadow
	draw_circle(p + Vector2(0, 34), 28.0, Color(_col["shadow"], 0.55))
	var armor: Color = _col["armor"]
	var cape: Color = _col["cape"]
	var gold: Color = _col["gold"]
	var spear_col: Color = _col["spear"]
	if hit_flash > 0.0:
		armor = armor.lerp(_col["hp"], 0.6)
	armor.a = visible_alpha
	cape.a = visible_alpha
	# red cape flowing behind (left side)
	var flow := sin(clock * 6.0) * 8.0
	var cape_pts := PackedVector2Array([
		p + Vector2(-10, -18), p + Vector2(-34 - flow * 0.4, 6), p + Vector2(-30 + flow, 30),
		p + Vector2(-6, 26), p + Vector2(6, -14),
	])
	draw_colored_polygon(cape_pts, cape)
	# legs
	draw_line(p + Vector2(-8, 18), p + Vector2(-11, 36), Color(0.16, 0.17, 0.22, visible_alpha), 8.0)
	draw_line(p + Vector2(8, 18), p + Vector2(11, 36), Color(0.16, 0.17, 0.22, visible_alpha), 8.0)
	# body armor
	draw_rect(Rect2(p.x - 16, p.y - 24, 32, 44), armor)
	draw_rect(Rect2(p.x - 16, p.y - 24, 32, 10), armor.darkened(0.18))
	draw_rect(Rect2(p.x - 4, p.y - 24, 8, 44), gold if has_baby else armor.darkened(0.08))
	# shoulders
	draw_circle(p + Vector2(-19, -16), 9.0, armor)
	draw_circle(p + Vector2(19, -16), 9.0, armor)
	# head / helmet
	draw_circle(p + Vector2(0, -34), 12.0, Color(0.95, 0.86, 0.74, visible_alpha))
	draw_rect(Rect2(p.x - 13, p.y - 47, 26, 12), armor)
	draw_line(p + Vector2(0, -47), p + Vector2(sin(clock * 5.0) * 6.0, -62), cape, 4.0)
	# baby bundle on the back (阿斗) with glow
	if has_baby:
		var baby_col: Color = _col["baby"]
		draw_circle(p + Vector2(-14, 4), 13.0 + sin(clock * 5.0) * 1.5, Color(baby_col, 0.22))
		draw_circle(p + Vector2(-14, 4), 9.0, baby_col)
		draw_line(p + Vector2(-20, 0), p + Vector2(-8, 8), cape, 3.0)
	# spear: idle held diagonally, thrust along facing on attack
	var thrust := 0.0
	if attack_anim > 0.0:
		thrust = sin((1.0 - clampf(attack_anim / maxf(0.01, float(_player_cfg.get("attackRecover", 0.22))), 0.0, 1.0)) * PI) * 78.0
	var sdir := attack_dir if attack_anim > 0.0 else facing
	if sdir.length() < 0.01:
		sdir = Vector2(0, 1)
	sdir = sdir.normalized()
	var screen_dir := Vector2(sdir.x, -sdir.y)
	var hand := p + Vector2(14, -6)
	var tip := hand + screen_dir * (78.0 + thrust)
	var butt := hand - screen_dir * 26.0
	draw_line(butt, tip, spear_col, 5.0)
	draw_line(tip - screen_dir * 20.0, tip, Color(0.96, 0.97, 1.0, visible_alpha), 8.0)
	draw_circle(tip, 4.0, gold)
	if has_sword:
		var sword_col: Color = _col["sword"]
		draw_circle(tip, 14.0 + sin(clock * 12.0) * 2.0, Color(sword_col, 0.25))
		draw_line(tip - screen_dir * 8.0, tip + screen_dir * 12.0, sword_col, 4.0)
	# attack arc flash
	if attack_anim > 0.0 and thrust > 20.0:
		var arc_center := p + screen_dir * 40.0
		draw_arc(arc_center, 52.0, screen_dir.angle() - 0.9, screen_dir.angle() + 0.9, 16, Color(1, 0.96, 0.8, 0.5), 5.0)

func _draw_enemy(enemy: Dictionary, cam: float) -> void:
	var sy := _wy_screen(float(enemy.get("y", 0.0)), cam)
	var p := Vector2(float(enemy.get("x", 0.0)), sy)
	var radius := float(enemy.get("radius", 26.0))
	var kind := str(enemy.get("kind", "melee"))
	var etype := str(enemy.get("type", ""))
	var base_col := Color.from_string(str(enemy.get("color", "#8a2b2b")), _col["enemy"])
	if float(enemy.get("hit_flash", 0.0)) > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.65)
	draw_circle(p + Vector2(0, radius * 1.05), radius * 0.95, Color(_col["shadow"], 0.5))
	var bob := sin(float(enemy.get("anim", 0.0)) * 7.0) * 2.0
	match kind:
		"archer":
			# archer: brown robe + bow
			draw_rect(Rect2(p.x - 11, p.y - 22 + bob, 22, 34), base_col)
			draw_circle(p + Vector2(0, -28 + bob), 9.0, Color(0.9, 0.8, 0.66))
			draw_rect(Rect2(p.x - 12, p.y - 36 + bob, 24, 8), base_col.darkened(0.25))
			draw_arc(p + Vector2(14, -8 + bob), 20.0, -1.2, 1.2, 10, Color(0.85, 0.7, 0.42), 3.0)
			draw_line(p + Vector2(20, -25 + bob), p + Vector2(20, 9 + bob), Color(0.9, 0.85, 0.7, 0.8), 1.5)
		"cavalry":
			# cavalry: horse silhouette + rider
			var state := str(enemy.get("state", "chase"))
			var charge_glow := 0.45 if state == "charge" else (0.25 if state == "telegraph" else 0.0)
			if charge_glow > 0.0:
				draw_circle(p, radius * 1.5, Color(_col["hp"], charge_glow * 0.45))
			draw_rect(Rect2(p.x - 24, p.y - 2 + bob, 48, 20), Color(0.2, 0.13, 0.12))
			draw_colored_polygon(PackedVector2Array([
				p + Vector2(20, -2 + bob), p + Vector2(36, -14 + bob), p + Vector2(30, 4 + bob),
			]), Color(0.2, 0.13, 0.12))
			draw_line(p + Vector2(-16, 18 + bob), p + Vector2(-18, 32), Color(0.13, 0.09, 0.08), 5.0)
			draw_line(p + Vector2(16, 18 + bob), p + Vector2(18, 32), Color(0.13, 0.09, 0.08), 5.0)
			draw_rect(Rect2(p.x - 10, p.y - 34 + bob, 20, 30), base_col)
			draw_circle(p + Vector2(0, -40 + bob), 9.0, Color(0.9, 0.8, 0.66))
			draw_line(p + Vector2(14, -18 + bob), p + Vector2(34, -46 + bob), _col["spear"], 4.0)
		"carrier":
			# 夏侯恩: blue armor, sword
			draw_rect(Rect2(p.x - 18, p.y - 28 + bob, 36, 44), base_col)
			draw_rect(Rect2(p.x - 18, p.y - 28 + bob, 36, 9), _col["gold"].darkened(0.2))
			draw_circle(p + Vector2(0, -38 + bob), 11.0, Color(0.92, 0.83, 0.7))
			draw_rect(Rect2(p.x - 12, p.y - 50 + bob, 24, 10), base_col.darkened(0.25))
			draw_line(p + Vector2(16, -8 + bob), p + Vector2(40, -42 + bob), _col["sword"], 5.0)
			draw_circle(p + Vector2(42, -44 + bob), 10.0, Color(_col["sword"], 0.3))
		"boss":
			pass
		_:
			# melee soldier / elite
			var big := radius > 30.0
			var w := 30.0 if big else 24.0
			var h := 42.0 if big else 36.0
			draw_rect(Rect2(p.x - w * 0.5, p.y - h * 0.62 + bob, w, h), base_col)
			draw_rect(Rect2(p.x - w * 0.5, p.y - h * 0.62 + bob, w, 9.0), base_col.darkened(0.22))
			draw_circle(p + Vector2(0, -h * 0.62 - 10 + bob), 10.0 if big else 9.0, Color(0.9, 0.8, 0.66))
			draw_arc(p + Vector2(0, -h * 0.62 - 10 + bob), 12.0 if big else 10.0, PI, TAU, 10, base_col.darkened(0.35), 4.0)
			draw_line(p + Vector2(w * 0.5, -6 + bob), p + Vector2(w * 0.5 + 26, -34 + bob), _col["spear"], 4.0)
			if big:
				draw_rect(Rect2(p.x - w * 0.5 - 8, p.y - 16 + bob, 8, 28), _col["gold"].darkened(0.25))
			if etype == "cao_elite":
				draw_circle(p + Vector2(0, -2 + bob), 20.0, Color(base_col, 0.25))

func _draw_enemy_hp(enemy: Dictionary, cam: float) -> void:
	var hp_v := float(enemy.get("hp", 0.0))
	var max_hp_v := maxf(1.0, float(enemy.get("maxHp", 1.0)))
	if hp_v >= max_hp_v:
		return
	var sy := _wy_screen(float(enemy.get("y", 0.0)), cam)
	var p := Vector2(float(enemy.get("x", 0.0)), sy)
	var w := 44.0 if float(enemy.get("radius", 26.0)) < 30.0 else 54.0
	var y := p.y - float(enemy.get("radius", 26.0)) - 26.0
	draw_rect(Rect2(p.x - w * 0.5, y, w, 6.0), Color(0.1, 0.06, 0.07, 0.85))
	draw_rect(Rect2(p.x - w * 0.5, y, w * clampf(hp_v / max_hp_v, 0.0, 1.0), 6.0), _col["hp"])

func _draw_boss(cam: float) -> void:
	var sy := _wy_screen(float(boss.get("y", 0.0)), cam)
	var p := Vector2(float(boss.get("x", 0.0)), sy)
	var base_col: Color = _col["boss"]
	if float(boss.get("hit_flash", 0.0)) > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.65)
	var pulse := 0.5 + 0.5 * sin(clock * 4.0)
	draw_circle(p + Vector2(0, 48), 52.0, Color(_col["shadow"], 0.55))
	draw_circle(p, 72.0 + pulse * 8.0, Color(base_col, 0.16))
	# cape / armor
	draw_colored_polygon(PackedVector2Array([
		p + Vector2(-30, -30), p + Vector2(-56, 30), p + Vector2(-20, 42), p + Vector2(0, -20),
	]), Color(0.16, 0.08, 0.24))
	draw_rect(Rect2(p.x - 28, p.y - 34, 56, 66), base_col)
	draw_rect(Rect2(p.x - 28, p.y - 34, 56, 14), _col["gold"].darkened(0.15))
	draw_circle(p + Vector2(0, -50), 16.0, Color(0.92, 0.82, 0.68))
	draw_rect(Rect2(p.x - 20, p.y - 68, 40, 16), base_col.darkened(0.3))
	draw_line(p + Vector2(-8, -68), p + Vector2(-26, -92), _col["gold"], 5.0)
	draw_line(p + Vector2(8, -68), p + Vector2(26, -92), _col["gold"], 5.0)
	# halberd
	var hand := p + Vector2(26, -10)
	var tip := p + Vector2(66, -66)
	draw_line(p + Vector2(10, 30), tip, _col["spear"], 6.0)
	draw_line(tip, tip + Vector2(-12, -22), _col["spear"], 4.0)
	draw_line(tip, tip + Vector2(18, 10), _col["spear"], 4.0)
	draw_circle(tip, 6.0, _col["gold"])
	# charge telegraph
	if str(boss.get("state", "chase")) == "charge":
		draw_arc(p, 62.0, 0.0, TAU, 24, Color(_col["hp"], 0.6), 4.0)
	# phase aura ornaments
	var phases_list := _array_of(_boss_cfg.get("phases", []))
	var phase_cfg: Dictionary = {}
	if boss_phase_index >= 0 and boss_phase_index < phases_list.size():
		phase_cfg = _dict_of(phases_list[boss_phase_index])
	if _int_of(phase_cfg.get("volleyCount", 0), 0) > 0:
		draw_arc(p, 84.0, -0.9, 0.9, 12, Color(_col["arrow"], 0.55), 4.0)
		draw_arc(p, 96.0, PI - 0.9, PI + 0.9, 12, Color(_col["arrow"], 0.55), 4.0)

func _draw_zhangfei(cam: float) -> void:
	var sy := _wy_screen(zhangfei_pos.y, cam)
	var p := Vector2(zhangfei_pos.x, sy)
	draw_circle(p + Vector2(0, 42), 40.0, Color(_col["shadow"], 0.55))
	draw_rect(Rect2(p.x - 24, p.y - 30, 48, 58), Color(0.12, 0.12, 0.16))
	draw_rect(Rect2(p.x - 24, p.y - 30, 48, 12), _col["gold"].darkened(0.3))
	draw_circle(p + Vector2(0, -44), 15.0, Color(0.86, 0.72, 0.58))
	draw_colored_polygon(PackedVector2Array([
		p + Vector2(-10, -36), p + Vector2(10, -36), p + Vector2(6, -10), p + Vector2(-6, -10),
	]), Color(0.1, 0.09, 0.1))
	draw_line(p + Vector2(-26, 24), p + Vector2(-34, -74), _col["spear"], 6.0)
	draw_colored_polygon(PackedVector2Array([
		p + Vector2(-42, -74), p + Vector2(-34, -104), p + Vector2(-26, -74), p + Vector2(-34, -64),
	]), _col["spear"])
	draw_circle(p + Vector2(-34, -92), 6.0, Color(_col["sword"], 0.6))

func _draw_npc(marker: Dictionary, cam: float) -> void:
	var sy := _wy_screen(float(marker.get("y", 0.0)), cam)
	var p := Vector2(float(marker.get("x", 0.0)), sy)
	draw_circle(p + Vector2(0, 30), 22.0, Color(_col["shadow"], 0.5))
	var robe := Color(0.78, 0.82, 0.9, 0.95 if not bool(marker.get("picked", false)) else 0.5)
	draw_colored_polygon(PackedVector2Array([
		p + Vector2(-18, 28), p + Vector2(-10, -8), p + Vector2(0, -18),
		p + Vector2(10, -8), p + Vector2(18, 28),
	]), robe)
	draw_circle(p + Vector2(0, -24), 10.0, Color(0.94, 0.84, 0.72))
	draw_circle(p + Vector2(0, -32), 6.0, Color(0.1, 0.09, 0.1))
	if not bool(marker.get("picked", false)):
		_center_text(p.x, p.y - 48.0, str(marker.get("name", "")), 20, _col["baby"])
		draw_circle(p + Vector2(14, 8), 8.0 + sin(clock * 5.0) * 1.5, Color(_col["baby"], 0.8))

func _draw_pickup(pickup: Dictionary, cam: float) -> void:
	var sy := _wy_screen(float(pickup.get("y", 0.0)), cam)
	var bob := sin(clock * 4.0 + float(pickup.get("x", 0.0))) * 5.0
	var p := Vector2(float(pickup.get("x", 0.0)), sy - 10.0 + bob)
	var ptype := str(pickup.get("type", ""))
	if ptype == "baby":
		draw_circle(p, 24.0 + sin(clock * 5.0) * 2.0, Color(_col["baby"], 0.22))
		draw_colored_polygon(PackedVector2Array([
			p + Vector2(-14, -8), p + Vector2(14, -8), p + Vector2(16, 12), p + Vector2(-16, 12),
		]), _col["baby"])
		draw_line(p + Vector2(-12, 0), p + Vector2(12, 0), _col["cape"], 3.0)
		draw_circle(p + Vector2(0, -10), 7.0, Color(0.94, 0.84, 0.72))
	else:
		draw_circle(p, 22.0, Color(_col["sword"], 0.25 + 0.15 * sin(clock * 8.0)))
		draw_line(p + Vector2(-18, 14), p + Vector2(18, -14), _col["sword"], 5.0)
		draw_line(p + Vector2(-20, 4), p + Vector2(-10, 18), _col["gold"], 4.0)
		_center_text(p.x, p.y - 30.0, str(_dict_of(_pickups_cfg.get(ptype, {})).get("name", "")), 18, _col["sword"])

func _draw_projectile(proj: Dictionary, cam: float) -> void:
	var sy := _wy_screen(float(proj.get("y", 0.0)), cam)
	var p := Vector2(float(proj.get("x", 0.0)), sy)
	var v := Vector2(float(proj.get("vx", 0.0)), -float(proj.get("vy", 0.0)))
	if v.length() < 0.01:
		v = Vector2(0, 1)
	v = v.normalized()
	var boss_arrow := str(proj.get("kind", "arrow")) == "boss_arrow"
	var col: Color = _col["boss"].lightened(0.25) if boss_arrow else _col["arrow"]
	draw_line(p - v * 22.0, p, col, 4.0 if boss_arrow else 3.0)
	draw_colored_polygon(PackedVector2Array([
		p + v * 10.0, p - v * 6.0 + Vector2(-v.y, v.x) * 5.0, p - v * 6.0 - Vector2(-v.y, v.x) * 5.0,
	]), col)

func _draw_hud() -> void:
	var bg: Color = _col["hudBg"]
	var text_col: Color = _col["text"]
	var muted_col: Color = _col["muted"]
	var line_col: Color = _col["hudLine"]
	# T1354: top HUD is shifted down by the Web safe-area inset so the Dynamic
	# Island / notch never covers the buttons; the sky/background stays visible
	# above it (never a solid black block).
	var top := _safe_top
	var pause_rect := _pause_rect()
	var mute_rect := _mute_rect()
	# top band
	draw_rect(Rect2(0, top, _logical.x, 164), Color(bg, 0.78))
	draw_line(Vector2(0, top + 164), Vector2(_logical.x, top + 164), Color(line_col, 0.35), 2.0)
	# title
	_ftext(Vector2(24, top + 44), _hud_text("title", str(_gameplay.get("title", ""))), 30, text_col)
	# hp bar
	var hp_ratio := clampf(float(hp) / float(maxi(1, max_hp)), 0.0, 1.0)
	draw_rect(Rect2(24, top + 58, 250, 16), _col["hpBg"])
	draw_rect(Rect2(24, top + 58, 250.0 * hp_ratio, 16), _col["hp"])
	draw_rect(Rect2(24, top + 58, 250, 16), Color(line_col, 0.35), false, 1.5)
	var hp_label := _hud_text("hp", "气血 {hp}/{maxHp}")
	hp_label = hp_label.replace("{hp}", str(maxi(0, hp))).replace("{maxHp}", str(max_hp))
	_ftext(Vector2(284, top + 72), hp_label, 18, text_col)
	# progress bar
	var pct := int(floor(progress() * 100.0))
	draw_rect(Rect2(24, top + 86, 420, 10), Color(_col["groundFar"], 0.9))
	draw_rect(Rect2(24, top + 86, 420.0 * progress(), 10), _col["progress"])
	draw_rect(Rect2(24, top + 86, 420, 10), Color(line_col, 0.3), false, 1.0)
	var prog_label := _hud_text("progress", "长坂坡进度 {progressPct}%")
	prog_label = prog_label.replace("{progressPct}", str(pct))
	_ftext(Vector2(456, top + 97), prog_label, 16, text_col)
	# kills / score
	var kills_label := _hud_text("kills", "击杀 {kills}").replace("{kills}", str(kills))
	var score_label := _hud_text("score", "分数 {score}").replace("{score}", str(score))
	_ftext(Vector2(24, top + 128), kills_label, 22, text_col)
	_ftext(Vector2(148, top + 128), score_label, 22, _col["gold"])
	# baby / sword status
	var baby_label := _hud_text("babyCarried" if has_baby else "baby", "阿斗：已背负" if has_baby else "阿斗：未救")
	_ftext(Vector2(24, top + 154), baby_label, 18, _col["baby"] if has_baby else muted_col)
	var sword_label := _hud_text("swordOwned" if has_sword else "sword", "青釭剑：在手" if has_sword else "青釭剑：未得")
	_ftext(Vector2(200, top + 154), sword_label, 18, _col["sword"] if has_sword else muted_col)
	# pause / mute buttons
	var pause_text := _hud_text("resume" if paused else "pause", "继续" if paused else "暂停")
	draw_rect(pause_rect, Color(_col["groundFar"], 0.92))
	draw_rect(pause_rect, Color(line_col, 0.55), false, 1.5)
	_center_text(pause_rect.position.x + pause_rect.size.x * 0.5, pause_rect.position.y + 29.0, pause_text, 20, text_col)
	var mute_text := _hud_text("unmute" if muted else "mute", "开音" if muted else "静音")
	draw_rect(mute_rect, Color(_col["groundFar"], 0.92))
	draw_rect(mute_rect, Color(line_col, 0.55), false, 1.5)
	_center_text(mute_rect.position.x + mute_rect.size.x * 0.5, mute_rect.position.y + 29.0, mute_text, 20, text_col)
	# boss bar
	if boss_active and not boss.is_empty():
		var boss_name := str(boss.get("name", ""))
		var phase_label := _boss_phase_label(boss_phase_index)
		var boss_label := _hud_text("boss", "{bossName} · {bossPhase}")
		boss_label = boss_label.replace("{bossName}", boss_name).replace("{bossPhase}", phase_label)
		_center_text(_logical.x * 0.5, top + 190.0, boss_label, 22, _col["text"])
		var bmax := maxf(1.0, float(boss.get("maxHp", 1.0)))
		var bratio := clampf(float(boss.get("hp", 0.0)) / bmax, 0.0, 1.0)
		draw_rect(Rect2(110, top + 200, 500, 16), Color(0.1, 0.05, 0.12, 0.92))
		draw_rect(Rect2(110, top + 200, 500.0 * bratio, 16), _col["boss"].lightened(0.25))
		draw_rect(Rect2(110, top + 200, 500, 16), Color(line_col, 0.5), false, 1.5)
		# phase tick marks
		var phases := _array_of(_boss_cfg.get("phases", []))
		for i in range(1, phases.size()):
			var at_pct := float(_dict_of(phases[i]).get("atHpPct", 0.0))
			var tx := 110.0 + 500.0 * at_pct / 100.0
			draw_line(Vector2(tx, top + 198), Vector2(tx, top + 218), Color(line_col, 0.7), 2.0)
	# announce banner
	if announce_text != "":
		_center_text(_logical.x * 0.5, top + 250.0, announce_text, 30, _col["hudLine"])
	# dialogue banner (anchored above the bottom controls on tall viewports)
	if not dialogue_queue.is_empty():
		var dtext := str(dialogue_queue[0].get("text", ""))
		var dlg_y := 862.0 + _bottom_shift()
		draw_rect(Rect2(30, dlg_y, 660, 76), Color(bg, 0.88))
		draw_rect(Rect2(30, dlg_y, 660, 76), Color(line_col, 0.5), false, 2.0)
		var size_px := 22
		while size_px > 14 and _text_width(dtext, size_px) > 620.0:
			size_px -= 1
		_center_text(_logical.x * 0.5, dlg_y + 48.0, dtext, size_px, text_col)

func _draw_controls() -> void:
	# T1354: controls are anchored to the bottom edge of the (dynamic) view.
	var joy_center := _joy_center()
	var attack_center := _attack_center()
	var dodge_center := _dodge_center()
	# virtual joystick (left bottom)
	var joy_base := _joy_origin if _joy_active else joy_center
	var active_col := Color(_col["hudLine"], 0.55) if _joy_active else Color(_col["muted"], 0.3)
	draw_circle(joy_base, JOY_RADIUS, Color(_col["hudBg"], 0.35))
	draw_arc(joy_base, JOY_RADIUS, 0.0, TAU, 32, active_col, 3.0)
	draw_circle(joy_base + _touch_move * JOY_RADIUS, 34.0, Color(_col["hudLine"], 0.45 if _joy_active else 0.2))
	# attack button
	var atk_col: Color = _col["cape"] if attack_cd <= 0.0 else Color(0.35, 0.2, 0.2)
	draw_circle(attack_center, ATTACK_RADIUS, Color(atk_col, 0.45))
	draw_arc(attack_center, ATTACK_RADIUS, 0.0, TAU, 32, Color(_col["hudLine"], 0.75), 4.0)
	_center_text(attack_center.x, attack_center.y + 14.0, _hud_text("attack", "刺"), 44, _col["text"])
	# dodge button
	var dodge_col: Color = _col["sword"] if dodge_cd <= 0.0 else Color(0.3, 0.35, 0.4)
	draw_circle(dodge_center, DODGE_RADIUS, Color(dodge_col, 0.4))
	draw_arc(dodge_center, DODGE_RADIUS, 0.0, TAU, 28, Color(_col["hudLine"], 0.65), 3.0)
	_center_text(dodge_center.x, dodge_center.y + 10.0, _hud_text("dodge", "闪"), 30, _col["text"])

func _draw_overlays() -> void:
	if paused and result == "":
		draw_rect(Rect2(0, 0, _logical.x, _view_h), Color(0.02, 0.02, 0.03, 0.62))
		_center_text(_logical.x * 0.5, _view_h * 0.5, _hud_text("paused", "已暂停 · 按 P 继续"), 40, _col["text"])
		return
	if result == "":
		return
	var cfg := _dict_of(_result_cfg.get(result, {}))
	var title := str(cfg.get("title", "单骑救主" if result == "victory" else "救主未成"))
	var subtitle := str(cfg.get("subtitle", ""))
	var button := str(cfg.get("button", _hud_text("restart", "再战长坂")))
	var accent: Color = _col["gold"] if result == "victory" else _col["hp"]
	# T1354: the result panel keeps its 1280-height-relative layout, shifted by
	# half of the extra tall-view height so it stays vertically centered.
	var shift := (_view_h - _logical.y) * 0.5
	var restart_rect := _restart_rect()
	draw_rect(Rect2(0, 0, _logical.x, _view_h), Color(0.02, 0.02, 0.03, 0.72))
	draw_rect(Rect2(80, 360 + shift, 560, 486), Color(_col["hudBg"], 0.96))
	draw_rect(Rect2(80, 360 + shift, 560, 486), Color(accent, 0.8), false, 3.0)
	_center_text(_logical.x * 0.5, 470.0 + shift, title, 72, accent)
	# subtitle wrap by width
	var size_px := 24
	while size_px > 15 and _text_width(subtitle, size_px) > 500.0:
		size_px -= 1
	_center_text(_logical.x * 0.5, 536.0 + shift, subtitle, size_px, _col["text"])
	var kills_word := _hud_text("kills", "击杀 {kills}").replace("{kills}", str(kills))
	var score_word := _hud_text("score", "分数 {score}").replace("{score}", str(score))
	var summary := "%s   ·   %s   ·   进度 %d%%" % [kills_word, score_word, int(floor(progress() * 100.0))]
	_center_text(_logical.x * 0.5, 600.0 + shift, summary, 22, _col["muted"])
	var badge := "阿斗：已背负" if has_baby else "阿斗：未救"
	if has_sword:
		badge += "   ·   青釭剑：在手"
	_center_text(_logical.x * 0.5, 644.0 + shift, badge, 20, _col["baby"] if has_baby else _col["muted"])
	# restart button
	draw_rect(restart_rect, Color(accent, 0.28))
	draw_rect(restart_rect, Color(accent, 0.9), false, 3.0)
	_center_text(restart_rect.position.x + restart_rect.size.x * 0.5, restart_rect.position.y + 50.0, button, 32, _col["text"])
