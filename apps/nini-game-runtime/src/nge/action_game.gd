class_name NgeActionGame
extends Control
## Data-driven landscape side-scrolling action game （长坂坡 · 单骑救主）for NGE packs.
##
## Every number, wave, story beat, dialogue line, HUD label and audio pattern
## comes from the pack's `gameplay` JSON (scene) + `ui/hud.json`; this script is
## a generic interpreter of that data. It is drawn procedurally with `_draw()`
## (no external art assets) and can be driven headlessly from tests through
## `step(delta, input)` without any input device or scene tree processing.
##
## Logical canvas: `logicalSize` (1280x720 landscape). World coordinates are a
## true horizontal side-scroller: world `x` runs from left to right along the
## stage (长坂坡, 0..stage.length) and the camera follows the player on `x`;
## world `y` is the lane depth (0 = far/top of the road, laneHeight = near/bottom).
## Ultra-wide viewports (aspect wider than 16:9) expand the logical view width
## (`720 * vp.x / vp.y`) so the stage fills the whole screen edge-to-edge;
## narrower viewports (4:3, square, portrait) stay uniformly scaled and centered
## (letterboxed, never stretched).
## On Web the HUD shifts by CSS `env(safe-area-inset-top/left/right)` so notches
## / Dynamic Islands never cover HUD buttons.

signal event_emitted(name: String, payload: Dictionary)

const PAUSE_RECT := Rect2(1058, 20, 104, 42)
const MUTE_RECT := Rect2(1166, 20, 104, 42)
const RESTART_RECT := Rect2(510, 512, 260, 76)
const JOY_CENTER := Vector2(170, 540)
const JOY_RADIUS := 96.0
const ATTACK_CENTER := Vector2(1108, 540)
const ATTACK_RADIUS := 78.0
const DODGE_CENTER := Vector2(952, 632)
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
var _logical := Vector2(1280, 720)
var _view_scale := 1.0
var _view_offset := Vector2.ZERO
var _view_w := 1280.0
var _view_h := 720.0
var _safe_top_css := 0.0
var _safe_left_css := 0.0
var _safe_right_css := 0.0
var _safe_css_w := 0.0
var _safe_probe_vp := Vector2.ZERO
var _safe_top := 0.0
var _safe_left := 0.0
var _safe_right := 0.0
var _start_pos := Vector2(140, 360)
var _stage_length := 6400.0
var _lane_height := 720.0
var _margin := 48.0
var _scroll_anchor := 0.34
var _cam_min := -295.2
var _bridge_start := 5600.0
var _stage_name := "长坂坡"
var _bridge_name := "长坂桥"
var _seed := 1343
var _rng := RandomNumberGenerator.new()

# --- run state
var player_pos := Vector2(140, 360)
var facing := Vector2(1, 0)
var hp := 120
var max_hp := 120
var attack_cd := 0.0
var attack_anim := 0.0
var attack_pending := false
var attack_hit_timer := 0.0
var attack_dir := Vector2(1, 0)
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
var zhangfei_pos := Vector2(6140, 420)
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

# --- T1356 2.5D visual state (visual-only; never read by gameplay logic)
var _stars: Array = []
var _clouds: Array = []
var _mountains: Array = []
var _decor: Dictionary = {}
var _particles: Array = []
var _afterimages: Array = []
var _hero_stride := 0.0
var _hero_move_k := 0.0
var _hp_lag := 0.0
var _boss_lag := 0.0
var _zf_strike := 0.0
var _dust_timer := 0.0
# T1360 visual-only arcade combo / boss warning state (never read by gameplay)
var _combo_count := 0
var _combo_timer := 0.0
var _combo_pop := 0.0
var _boss_warn_timer := 0.0
var _boss_warn_shown := false
var _wave_banner_timer := 0.0
var _wave_banner_index := 0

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
	_logical = _vec2_from(_gameplay.get("logicalSize", [1280, 720]), Vector2(1280, 720))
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
	_lane_height = float(_stage.get("laneHeight", _logical.y))
	_margin = float(_stage.get("margin", 48.0))
	_scroll_anchor = clampf(float(_stage.get("scrollAnchor", 0.34)), 0.2, 0.9)
	var start_vec := _vec2_from(_stage.get("start", [140, 360]), Vector2(140, 360))
	_start_pos = start_vec
	_cam_min = _cam_min_for_view()
	_bridge_start = float(_stage.get("bridgeStart", _stage_length - 800.0))
	_stage_name = str(_stage.get("name", "长坂坡"))
	_bridge_name = str(_stage.get("bridgeName", "长坂桥"))
	_parse_colors()
	_stars = NgeActionArt.build_stars(_seed)
	_clouds = NgeActionArt.build_clouds(_seed)
	_mountains = NgeActionArt.build_mountains(_seed)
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
	# T1360: 90s arcade Three-Kingdoms pixel palette — the legacy midnight theme
	# keys stay in the pack data (unchanged) but the action art direction ignores
	# them (and T1359's anime palette) so the look is always the arcade one.
	_col = NgeActionArt.arcade_palette()

func _build_ambient() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = _seed
	_embers.clear()
	for i in 42:
		_embers.append({
			"x": rng.randf_range(0.0, 1400.0),
			"y": rng.randf_range(0.0, _lane_height),
			"r": rng.randf_range(1.5, 4.2),
			"speed": rng.randf_range(26.0, 80.0),
			"phase": rng.randf_range(0.0, TAU),
			"parallax": rng.randf_range(0.45, 1.0),
		})
	_splashes = NgeActionArt.build_splashes(_seed, _lane_height, _stage_length)
	_decor = NgeActionArt.build_decor(_seed, _stage_length, _bridge_start, _lane_height)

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
##   * ultra-wide viewport (aspect wider than 16:9, e.g. 21:9): scale =
##     vp.y/720, offset = (0, 0), view_w = 720 * vp.x / vp.y (> logical.x) ->
##     fills the screen edge-to-edge, the logical width grows instead of
##     letterboxing;
##   * narrower viewport (4:3 / square / portrait): uniform fit centered in the
##     viewport (letterboxed, never stretched).
func _view_metrics_for(vp: Vector2) -> Dictionary:
	if vp.x <= 0.0001 or vp.y <= 0.0001:
		return {"scale": 1.0, "offset": Vector2.ZERO, "view_w": _logical.x, "view_h": _logical.y}
	var scale_factor := minf(vp.x / _logical.x, vp.y / _logical.y)
	if scale_factor <= 0.0001:
		return {"scale": 1.0, "offset": Vector2.ZERO, "view_w": _logical.x, "view_h": _logical.y}
	var natural_w := vp.x / scale_factor
	if natural_w > _logical.x:
		return {
			"scale": scale_factor,
			"offset": Vector2.ZERO,
			"view_w": natural_w,
			"view_h": _logical.y,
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
	_safe_left = _safe_top_for(_safe_left_css, _safe_css_w, vp, _view_scale)
	_safe_right = _safe_top_for(_safe_right_css, _safe_css_w, vp, _view_scale)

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

## Safe-area insets in CSS px, read on Web through a hidden probe div
## (`padding-top/left/right: env(safe-area-inset-*)`) plus the CSS viewport
## width. Any JS failure degrades to 0; non-Web builds always return 0.
## Re-probed only when the viewport size changes (orientation/resize).
func _ensure_safe_top(vp: Vector2) -> void:
	if not OS.has_feature("web"):
		_safe_top_css = 0.0
		_safe_left_css = 0.0
		_safe_right_css = 0.0
		_safe_css_w = 0.0
		return
	if _safe_probe_vp.is_equal_approx(vp):
		return
	_safe_probe_vp = vp
	_safe_top_css = 0.0
	_safe_left_css = 0.0
	_safe_right_css = 0.0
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
		+ "d.style.cssText='position:fixed;top:0;left:0;width:0;height:0;padding-top:env(safe-area-inset-top,0px);padding-left:env(safe-area-inset-left,0px);padding-right:env(safe-area-inset-right,0px);visibility:hidden;pointer-events:none;';"
		+ "host.appendChild(d);"
		+ "}"
		+ "var cs=window.getComputedStyle(d);"
		+ "var v=parseFloat(cs.paddingTop);"
		+ "if(!isFinite(v)||v<0||v>400){v=0;}"
		+ "var l=parseFloat(cs.paddingLeft);"
		+ "if(!isFinite(l)||l<0||l>400){l=0;}"
		+ "var r=parseFloat(cs.paddingRight);"
		+ "if(!isFinite(r)||r<0||r>400){r=0;}"
		+ "var w=Number(window.innerWidth)||0;"
		+ "return JSON.stringify({top:v,left:l,right:r,w:w});"
		+ "}catch(e){return '{}';}})()"
	)
	if typeof(raw) != TYPE_STRING:
		return
	var parsed: Variant = JSON.parse_string(str(raw))
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	_safe_top_css = clampf(float(parsed.get("top", 0.0)), 0.0, 400.0)
	_safe_left_css = clampf(float(parsed.get("left", 0.0)), 0.0, 400.0)
	_safe_right_css = clampf(float(parsed.get("right", 0.0)), 0.0, 400.0)
	_safe_css_w = maxf(0.0, float(parsed.get("w", 0.0)))

func _bottom_shift() -> float:
	return 0.0

func _width_shift() -> float:
	return maxf(0.0, _view_w - _logical.x)

func _restart_rect() -> Rect2:
	return Rect2(RESTART_RECT.position + Vector2(_width_shift() * 0.5, 0.0), RESTART_RECT.size)

func _pause_rect() -> Rect2:
	return Rect2(PAUSE_RECT.position + Vector2(_width_shift() - _safe_right, _safe_top), PAUSE_RECT.size)

func _mute_rect() -> Rect2:
	return Rect2(MUTE_RECT.position + Vector2(_width_shift() - _safe_right, _safe_top), MUTE_RECT.size)

func _joy_center() -> Vector2:
	return JOY_CENTER + Vector2(_safe_left, 0.0)

func _attack_center() -> Vector2:
	return ATTACK_CENTER + Vector2(_width_shift() - _safe_right, 0.0)

func _dodge_center() -> Vector2:
	return DODGE_CENTER + Vector2(_width_shift() - _safe_right, 0.0)

func _cam_min_for_view() -> float:
	return _start_pos.x - _scroll_anchor * _view_w

func _cam_x() -> float:
	var cam_min := _cam_min_for_view()
	var max_cam := maxf(cam_min, _stage_length - _view_w)
	var desired := player_pos.x - _scroll_anchor * _view_w
	return clampf(desired, cam_min, max_cam)

func _wy_to_screen(wy: float, cam: float) -> float:
	# Horizontal side-scroller: world x maps 1:1 to the screen minus camera x.
	# (`cam` is accepted for callers/tests that pass it; `_proj` is authoritative
	# for lane-depth projection.)
	return wy - cam

func _wx_to_screen(wx: float, cam: float) -> float:
	return wx - cam

func progress() -> float:
	return clampf(player_pos.x / maxf(1.0, _stage_length), 0.0, 1.0)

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
		"orientation": str(_gameplay.get("orientation", "landscape")),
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
	var start := _vec2_from(_stage.get("start", [140, 360]), Vector2(140, 360))
	player_pos = start
	facing = Vector2(1, 0)
	max_hp = _int_of(_player_cfg.get("maxHp", 120), 120)
	hp = max_hp
	attack_cd = 0.0
	attack_anim = 0.0
	attack_pending = false
	attack_hit_timer = 0.0
	attack_dir = Vector2(1, 0)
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
	zhangfei_pos = Vector2(6140, 420)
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
	_particles.clear()
	_afterimages.clear()
	_hero_stride = 0.0
	_hero_move_k = 0.0
	_hp_lag = float(max_hp)
	_boss_lag = 0.0
	_zf_strike = 0.0
	_dust_timer = 0.0
	_combo_count = 0
	_combo_timer = 0.0
	_combo_pop = 0.0
	_boss_warn_timer = 0.0
	_boss_warn_shown = false
	_wave_banner_timer = 0.0
	_wave_banner_index = 0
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
	# T1356 visual-only timers (lagging bars, particles, afterimages)
	if float(hp) >= _hp_lag:
		_hp_lag = float(hp)
	else:
		_hp_lag = maxf(float(hp), _hp_lag - delta * float(maxi(1, max_hp)) * 0.45)
	if boss_active and not boss.is_empty():
		var bhp := float(boss.get("hp", 0.0))
		if bhp >= _boss_lag:
			_boss_lag = bhp
		else:
			_boss_lag = maxf(bhp, _boss_lag - delta * float(boss.get("maxHp", 1.0)) * 0.35)
	else:
		_boss_lag = 0.0
	if _zf_strike > 0.0:
		_zf_strike = maxf(0.0, _zf_strike - delta * 2.6)
	# T1360 pure-visual arcade combo / boss WARNING timers (no gameplay effect)
	if _combo_timer > 0.0:
		_combo_timer = maxf(0.0, _combo_timer - delta)
		if _combo_timer <= 0.0:
			_combo_count = 0
	if _combo_pop > 0.0:
		_combo_pop = maxf(0.0, _combo_pop - delta)
	if _boss_warn_timer > 0.0:
		_boss_warn_timer = maxf(0.0, _boss_warn_timer - delta)
	if boss_active and not _boss_warn_shown:
		_boss_warn_shown = true
		_boss_warn_timer = 1.7
	if not boss_active and boss.is_empty():
		_boss_warn_shown = false
	if _wave_banner_timer > 0.0:
		_wave_banner_timer = maxf(0.0, _wave_banner_timer - delta)
	if wave_index > _wave_banner_index:
		_wave_banner_index = wave_index
		_wave_banner_timer = 1.4
	NgeActionArt.step_particles(_particles, delta)
	NgeActionArt.step_afterimages(_afterimages, delta)

## T1360: bump the purely visual arcade HIT counter (1.5 s window).
func _combo_register() -> void:
	_combo_count += 1
	_combo_timer = 1.5
	_combo_pop = 0.16

func _push_particle(p: Dictionary) -> void:
	NgeActionArt.push_particle(_particles, p)

func _push_afterimage(life: float = 0.26) -> void:
	_afterimages.append({
		"x": player_pos.x, "y": player_pos.y, "t": 0.0, "life": life,
		"dx": dodge_dir.x, "dy": dodge_dir.y,
	})
	while _afterimages.size() > NgeActionArt.MAX_AFTERIMAGES:
		_afterimages.pop_front()

func _burst(pos: Vector2, kind: String, color: Color, count: int, speed: float, size: float = 3.0, life: float = 0.45, grav: float = 1.0, up_bias: float = 0.35) -> void:
	for i in count:
		var ang := TAU * float(i) / float(maxi(1, count)) + float((_enemy_seq + i * 3) % 7) * 0.41
		var sp := speed * (0.45 + 0.55 * float((i * 37 + _enemy_seq * 5) % 11) / 10.0)
		_push_particle({
			"kind": kind,
			"x": pos.x, "y": pos.y,
			"vx": cos(ang) * sp,
			"vy": sin(ang) * sp - up_bias * speed,
			"grav": grav,
			"life": life * (0.7 + 0.3 * float((i * 13) % 5) / 4.0),
			"size": size * (0.75 + 0.5 * float((i * 7) % 5) / 4.0),
			"color": color,
			"t": 0.0,
			"grow": 70.0,
		})

func _update_player(delta: float, move: Vector2, attack_pressed: bool, dodge_pressed: bool) -> void:
	var speed := float(_player_cfg.get("speed", 300.0))
	var radius := float(_player_cfg.get("radius", 26.0))
	if dodge_timer > 0.0:
		dodge_timer = maxf(0.0, dodge_timer - delta)
		player_pos += dodge_dir * float(_player_cfg.get("dodgeSpeed", 780.0)) * delta
		_push_afterimage(0.26)
		_hero_move_k = 1.0
		_hero_stride += delta * 2.0
	else:
		player_pos += move * speed * delta
		var moving_now := move.length() > 0.05
		_hero_move_k = move_toward(_hero_move_k, 1.0 if moving_now else 0.0, delta * 9.0)
		if moving_now:
			_hero_stride += delta
			_dust_timer -= delta
			if _dust_timer <= 0.0:
				_dust_timer = 0.17
				_push_particle({
					"kind": "dust",
					"x": player_pos.x + sin(clock * 13.0) * 7.0,
					"y": player_pos.y - 4.0,
					"vx": sin(clock * 7.3) * 16.0,
					"vy": -8.0,
					"grav": -0.04,
					"life": 0.5,
					"size": 8.5,
					"color": Color(0.56, 0.43, 0.36),
					"t": 0.0,
					"grow": 40.0,
				})
	player_pos.x = clampf(player_pos.x, _margin + radius, _stage_length - 60.0)
	player_pos.y = clampf(player_pos.y, _margin + radius, _lane_height - _margin - radius)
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
			dodge_dir = Vector2(1, 0)
		dodge_timer = float(_player_cfg.get("dodgeTime", 0.20))
		dodge_cd = float(_player_cfg.get("dodgeCooldown", 0.60))
		_emit("dodge", {"x": snappedf(player_pos.x, 0.01), "y": snappedf(player_pos.y, 0.01)})
		_play_sfx(_sfx_name("dodge", "dodge"))
	if attack_pressed and attack_cd <= 0.0:
		attack_cd = float(_player_cfg.get("attackCooldown", 0.30))
		attack_anim = float(_player_cfg.get("attackRecover", 0.22))
		attack_dir = move.normalized() if move.length() > 0.05 else facing
		if attack_dir.length() < 0.01:
			attack_dir = Vector2(1, 0)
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
		_burst(epos + Vector2(0, -8), "blood", _col["blood"], 5, 150.0, 3.0, 0.42, 1.2)
		_burst(epos + Vector2(0, -10), "spark", Color(1.0, 0.86, 0.5), 4, 220.0, 2.4, 0.3, 0.8)
		_emit("hit", {"target": str(enemy.get("type", "")), "damage": snappedf(damage, 0.01), "hp": snappedf(float(enemy["hp"]), 0.01)})
		if float(enemy["hp"]) <= 0.0:
			to_kill.append(enemy)
	if hit_any:
		_combo_register()
		_play_sfx(_sfx_name("hit", "hit"))
		# T1360 pixel hit spark flash + white slash blocks at the strike point
		_burst(player_pos + attack_dir * 60.0, "flash", Color(1.0, 0.95, 0.78), 1, 0.0, 18.0, 0.22, 0.0, 0.0)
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
			_burst(bpos + Vector2(0, -24), "blood", _col["blood"], 6, 180.0, 3.2, 0.45, 1.2)
			_burst(bpos + Vector2(0, -30), "spark", Color(1.0, 0.86, 0.5), 6, 260.0, 2.8, 0.32, 0.8)
			_burst(bpos + Vector2(0, -30), "flash", _col["boss"].lightened(0.4), 1, 0.0, 16.0, 0.22, 0.0, 0.0)
			_combo_register()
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
	_burst(player_pos + Vector2(0, -8), "blood", _col["blood"], 7, 180.0, 3.2, 0.45, 1.3)
	_burst(player_pos + Vector2(0, -20), "spark", Color(1.0, 0.6, 0.5), 4, 220.0, 2.4, 0.32, 0.9)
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
		var trigger_x := float(wave.get("triggerX", 0.0))
		if player_pos.x < trigger_x:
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
				var offset := _vec2_from(off, Vector2(160, 0))
				var lane_mid := _lane_height * 0.5
				_spawn_enemy(etype, Vector2(clampf(trigger_x + offset.x, _margin + 30.0, _stage_length - 20.0), clampf(lane_mid + offset.y, _margin + 30.0, _lane_height - _margin - 30.0)))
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
		var trigger_x := float(item.get("triggerX", 0.0))
		if player_pos.x < trigger_x:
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
					"x": trigger_x,
					"y": float(item.get("y", _lane_height * 0.5)),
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
						"autoAfterX": float(item.get("autoPickupAfterX", trigger_x + 60.0)),
					})
				_emit("story_trigger", {"id": sid, "type": kind, "name": marker["name"]})
				_burst(Vector2(float(marker["x"]), float(marker["y"]) - 16.0), "mote", _col["baby"], 10, 100.0, 3.0, 0.95, -0.08, 0.5)
				_burst(Vector2(float(marker["x"]), float(marker["y"]) - 6.0), "ring", _col["baby"], 1, 0.0, 16.0, 0.6, 0.0, 0.0)
				if sfx_key != "":
					_play_sfx(_sfx_name(sfx_key, "pickup"))
			"spawn":
				var spawn_arr := _vec2_from(item.get("spawn", null), Vector2(trigger_x + 120.0, float(item.get("y", _lane_height * 0.5))))
				_spawn_enemy(str(item.get("enemy", "")), spawn_arr)
				if not lines.is_empty():
					_push_dialogue(lines, "")
				_announce(str(item.get("announce", "")))
				_emit("elite_spawn", {"id": sid, "enemy": str(item.get("enemy", "")), "x": spawn_arr.x, "y": spawn_arr.y})
				_burst(spawn_arr + Vector2(0, -16), "ring", _col["hp"], 1, 0.0, 22.0, 0.5, 0.0, 0.0)
				_burst(spawn_arr + Vector2(0, -16), "ink", _col["petal"].lightened(0.2), 8, 150.0, 4.0, 0.5, 1.0, 0.4)
				if sfx_key != "":
					_play_sfx(_sfx_name(sfx_key, "boss_phase"))
			"boss":
				var boss_arr := _vec2_from(item.get("spawn", [trigger_x + 180.0, _lane_height * 0.5]), Vector2(6030.0, _lane_height * 0.5))
				_spawn_boss(boss_arr)
				if not lines.is_empty():
					_push_dialogue(lines, "")
				_announce(str(item.get("announce", "")))
				var zf_phase := _int_of(item.get("zhangfeiAtPhase", _int_of(_boss_cfg.get("zhangfeiAtPhase", 1), 1)), 1)
				boss["zhangfeiAtPhase"] = zf_phase
				_emit("boss_spawn", {"name": str(_boss_cfg.get("name", "Boss")), "hp": int(round(float(boss.get("hp", 0.0)))), "x": boss_arr.x, "y": boss_arr.y})
				_burst(boss_arr + Vector2(0, -30), "ring", _col["boss"].lightened(0.3), 1, 0.0, 30.0, 0.7, 0.0, 0.0)
				_burst(boss_arr + Vector2(0, -30), "ink", _col["boss"].lightened(0.35), 12, 190.0, 5.0, 0.6, 0.8, 0.4)
				shake = maxf(shake, 0.3)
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
	_boss_lag = hp_value

func _update_pickups(delta: float) -> void:
	for pickup in pickups:
		if bool(pickup.get("picked", false)):
			continue
		var ptype := str(pickup.get("type", ""))
		var ppos := Vector2(float(pickup.get("x", 0.0)), float(pickup.get("y", 0.0)))
		var radius := float(pickup.get("radius", 80.0))
		var near := ppos.distance_to(player_pos) <= radius + float(_player_cfg.get("radius", 26.0)) * 0.5
		var passed := ptype == "baby" and player_pos.x >= float(pickup.get("autoAfterX", 1.0e9))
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
				_burst(player_pos + Vector2(0, -18), "mote", _col["baby"], 12, 120.0, 3.2, 0.9, -0.08, 0.6)
				_burst(player_pos + Vector2(0, -6), "ring", _col["baby"], 1, 0.0, 18.0, 0.55, 0.0, 0.0)
				_burst(player_pos + Vector2(0, -18), "flash", Color(1.0, 0.95, 0.8), 1, 0.0, 22.0, 0.28, 0.0, 0.0)
				_play_sfx(_sfx_name("baby_rescue", "baby_rescue"))
			elif ptype == "qinggang_sword":
				has_sword = true
				_push_dialogue(["赵云：青釭剑在手，曹军何惧！"], "赵云")
				_announce(str(pcfg.get("text", "获得青釭剑")))
				_emit("sword_pickup", {"hasSword": true, "score": bonus, "damageScale": float(_player_cfg.get("swordDamageScale", 1.75))})
				_burst(player_pos + Vector2(0, -18), "mote", _col["sword"], 14, 130.0, 3.0, 0.85, -0.08, 0.6)
				_burst(player_pos + Vector2(0, -6), "ring", _col["sword"], 1, 0.0, 20.0, 0.55, 0.0, 0.0)
				_burst(player_pos + Vector2(0, -18), "flash", Color(0.85, 0.98, 1.0), 1, 0.0, 24.0, 0.28, 0.0, 0.0)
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
	_burst(Vector2(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)) - 10.0), "ink", _col["petal"].lightened(0.25), 9, 170.0, 4.2, 0.55, 1.2)
	_burst(Vector2(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)) - 14.0), "flash", Color(1.0, 0.96, 0.8), 1, 0.0, 15.0, 0.24, 0.0, 0.0)
	_burst(Vector2(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)) - 8.0), "ring", _col["gold"], 1, 0.0, 14.0, 0.36, 0.0, 0.0)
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
			"autoAfterX": 1.0e9,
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
		epos.x = clampf(epos.x, _margin + radius, _stage_length - 10.0)
		epos.y = clampf(epos.y, _margin + radius, _lane_height - _margin - radius)
		enemy["x"] = epos.x
		enemy["y"] = epos.y
		enemy["kb_x"] = kb.x
		enemy["kb_y"] = kb.y
		if result != "":
			break

func _fire_projectile(from: Vector2, dir: Vector2, speed: float, damage: float, radius: float, kind: String) -> void:
	var d := dir.normalized() if dir.length() > 0.001 else Vector2(1, 0)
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
		if float(proj["life"]) <= 0.0 or ppos.x < _cam_x() - 140.0 or ppos.x > _cam_x() + _view_w + 140.0 or ppos.y < -80.0 or ppos.y > _lane_height + 80.0:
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
				_spawn_enemy("cao_soldier", Vector2(clampf(bpos.x - 90.0 - float(i) * 50.0, _margin + 30.0, _stage_length - 20.0), clampf(bpos.y + side * 110.0, _margin + 30.0, _lane_height - _margin - 30.0)))
			_emit("boss_summon", {"count": summon_count})
	bpos.x = clampf(bpos.x, _margin + radius, _stage_length - 10.0)
	bpos.y = clampf(bpos.y, _margin + radius, _lane_height - _margin - radius)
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
			_zf_strike = 1.0
			_burst(Vector2(float(boss["x"]), float(boss["y"])) - Vector2(0, 24), "spark", _col["sword"], 8, 260.0, 3.0, 0.38, 0.6)
			_burst(Vector2(float(boss["x"]), float(boss["y"])) - Vector2(0, 24), "flash", _col["sword"], 1, 0.0, 24.0, 0.24, 0.0, 0.0)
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
		var bpos_fx := Vector2(float(boss.get("x", 0.0)), float(boss.get("y", 0.0)))
		_burst(bpos_fx + Vector2(0, -30), "ring", _col["boss"].lightened(0.35), 1, 0.0, 34.0, 0.7, 0.0, 0.0)
		_burst(bpos_fx + Vector2(0, -30), "ink", _col["boss"].lightened(0.4), 14, 210.0, 5.0, 0.6, 0.8, 0.5)
		_burst(bpos_fx + Vector2(0, -30), "flash", Color(0.95, 0.8, 1.0), 1, 0.0, 30.0, 0.3, 0.0, 0.0)
		shake = maxf(shake, 0.32)
		var zf_at := _int_of(boss.get("zhangfeiAtPhase", _int_of(_boss_cfg.get("zhangfeiAtPhase", 1), 1)), 1)
		var arrives := bool(phase_cfg.get("zhangfeiArrive", false)) or desired == zf_at
		if arrives and not zhangfei_active:
			zhangfei_active = true
			zhangfei_timer = float(_zhangfei_cfg.get("strikeInterval", 3.2)) * 0.5
			var lines := _array_of(_zhangfei_cfg.get("lines", []))
			_push_dialogue(lines, str(_zhangfei_cfg.get("name", "张飞")))
			_announce("%s 登场" % str(_zhangfei_cfg.get("name", "张飞")))
			_emit("zhangfei_arrive", {"name": str(_zhangfei_cfg.get("name", "张飞"))})
			_burst(zhangfei_pos + Vector2(0, -20), "ring", _col["sword"], 1, 0.0, 26.0, 0.6, 0.0, 0.0)
			_burst(zhangfei_pos + Vector2(0, -20), "spark", Color(1.0, 0.9, 0.6), 10, 200.0, 2.8, 0.5, 0.8)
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
	var bpos_dead := Vector2(float(boss.get("x", 0.0)), float(boss.get("y", 0.0)))
	_burst(bpos_dead + Vector2(0, -34), "ring", _col["gold"], 1, 0.0, 40.0, 0.8, 0.0, 0.0)
	_burst(bpos_dead + Vector2(0, -34), "ink", _col["boss"].lightened(0.35), 18, 240.0, 5.6, 0.7, 0.7, 0.5)
	_burst(bpos_dead + Vector2(0, -34), "flash", Color(1.0, 0.92, 0.72), 1, 0.0, 36.0, 0.36, 0.0, 0.0)
	_burst(bpos_dead + Vector2(0, -34), "spark", _col["gold"], 12, 320.0, 3.0, 0.5, 0.7)
	shake = maxf(shake, 0.45)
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
	# World x = forward (right), world y = lane depth (down on screen): the input
	# vector is already in world axes, including `_touch_move` (screen-space drag).
	var v := Vector2.ZERO
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT):
		v.x -= 1.0
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):
		v.x += 1.0
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP):
		v.y -= 1.0
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		v.y += 1.0
	v += _touch_move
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
	if p.x <= _logical.x * 0.36 and p.y >= _logical.y * 0.45:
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
	draw_rect(Rect2(Vector2.ZERO, vp), _col.get("skyTop", Color("#0A0E3A")))
	var cam := _cam_x()
	if shake > 0.0:
		var amp := shake * 26.0
		cam += sin(clock * 71.0) * amp
	var zoom := _world_zoom()
	var pivot := Vector2(_view_w * 0.5, _view_h * 0.56)
	var env := {
		"off": _view_offset + pivot * _view_scale * (1.0 - zoom),
		"vs": _view_scale * zoom,
		"vh": _view_h,
		"vw": _view_w,
		"pal": _col,
		"clock": clock,
		"decor": _decor,
		"stars": _stars,
		"clouds": _clouds,
		"mountains": _mountains,
		"splashes": _splashes,
		"lane": _lane_height,
		"margin": _margin,
		"bridge": _bridge_start,
		"font": _font_obj(),
	}
	_draw_background(env, cam)
	_draw_world(env, cam)
	_draw_atmosphere_overlay(env)
	draw_set_transform(_view_offset, 0.0, Vector2(_view_scale, _view_scale))
	_draw_hud()
	_draw_controls()
	_draw_overlays(env)
	# T1360: light CRT scanline / bezel overlay over the whole arcade screen
	NgeActionArt.draw_crt(self, _view_w, _view_h, 1.0)
	draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)

## 5x7 arcade bitmap text (ASCII labels: 1P / SCORE / K.O. / HIT / COMBO ...).
func _px_text(pos: Vector2, text: String, scale: float, color: Color, align: int = 0, outline_col: Variant = null, ow: int = 1) -> void:
	var oc: Color = _col["outline"] if outline_col == null else Color(outline_col)
	NgeActionArt.draw_pixel_text(self, text, pos.x, pos.y, scale, color, oc, ow, align)

func _px_width(text: String, scale: float) -> float:
	return NgeActionArt.pixel_text_width(text, scale)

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

func _draw_background(env: Dictionary, cam: float) -> void:
	NgeActionArt.base_xform(self, env)
	NgeActionArt.draw_sky(self, env, cam)
	NgeActionArt.draw_mid_scenery(self, env, cam)
	NgeActionArt.draw_ground(self, env, cam)
	var label_p := NgeActionArt.draw_bridge(self, env, cam, _bridge_start, _lane_height, _margin)
	if label_p.x >= 0.0:
		# T1360 arcade plaque on the bridge: black lacquer board, gold pixel frame,
		# red side studs, thick gold-outlined 长坂桥 lettering.
		var bw := 216.0
		var bh := 62.0
		var plaque := Rect2(NgeActionArt.pix_floor(label_p.x - bw * 0.5, 4.0), NgeActionArt.pix_floor(label_p.y - bh * 0.5, 4.0), bw, bh)
		draw_rect(Rect2(plaque.position.x - 8.0, plaque.position.y - 8.0, plaque.size.x + 16.0, plaque.size.y + 16.0), Color(0.02, 0.02, 0.08, 0.55))
		draw_rect(Rect2(plaque.position.x - 4.0, plaque.position.y - 4.0, plaque.size.x + 8.0, plaque.size.y + 8.0), _col["outline"])
		draw_rect(Rect2(plaque.position.x - 2.0, plaque.position.y - 2.0, plaque.size.x + 4.0, plaque.size.y + 4.0), _col["hudLine"])
		draw_rect(plaque, Color("#100C2C"))
		draw_rect(Rect2(plaque.position.x, plaque.position.y, plaque.size.x, 4.0), Color("#2A2460"))
		draw_rect(Rect2(plaque.position.x, plaque.end.y - 4.0, plaque.size.x, 4.0), Color("#060414"))
		for sx in [plaque.position.x + 8.0, plaque.end.x - 16.0]:
			draw_rect(Rect2(sx, plaque.position.y + 10.0, 8.0, 8.0), _col["cape"])
			draw_rect(Rect2(sx, plaque.end.y - 18.0, 8.0, 8.0), _col["cape"])
		_center_text(label_p.x + 3.0, label_p.y + 12.0, _bridge_name, 36, _col["outline"])
		_center_text(label_p.x, label_p.y + 9.0, _bridge_name, 36, _col["hudLine"])
	# drifting pixel embers + paper talismans over the whole scene (seeded list)
	for ember_p in _embers:
		var ey := fposmod(float(ember_p["y"]) - clock * float(ember_p["speed"]) * 0.6, _view_h + 220.0) - 110.0
		if ey < NgeActionArt.horizon_y(_view_h) * 0.5:
			continue
		var ex := NgeActionArt.pix_floor(fposmod(float(ember_p["x"]) - cam * float(ember_p["parallax"]) - clock * float(ember_p["speed"]), _view_w + 260.0) - 120.0 + sin(clock * 1.4 + float(ember_p["phase"])) * 26.0, 4.0)
		var ea := 0.55 + 0.35 * sin(clock * 4.0 + float(ember_p["phase"]))
		var er := 4.0 if float(ember_p["r"]) > 3.0 else 4.0
		var eyq := NgeActionArt.pix_floor(ey, 4.0)
		if int(ember_p["x"]) % 5 == 0:
			# paper talisman block
			draw_rect(Rect2(ex, eyq, er * 1.5, er * 2.0), Color(0.96, 0.9, 0.72, ea * 0.9))
			draw_rect(Rect2(ex + 1.0, eyq + 1.0, 2.0, 2.0), Color(0.8, 0.12, 0.14, ea))
		elif int(ember_p["x"]) % 3 == 0:
			NgeActionArt.sparkle(self, Vector2(ex, eyq), er * 2.4, Color(_col["hudLine"], ea * 0.9), 0.0)
		else:
			var pcol: Color = Color("#FFC832") if int(ember_p["x"]) % 2 == 0 else Color("#FF6A1E")
			draw_rect(Rect2(ex, eyq, er, er), Color(pcol, ea * 0.85))
	NgeActionArt.base_xform(self, env)

func _draw_atmosphere_overlay(env: Dictionary) -> void:
	NgeActionArt.base_xform(self, env)
	NgeActionArt.draw_atmosphere(self, env, {
		"hit_flash": hit_flash,
		"hp_ratio": float(hp) / float(maxi(1, max_hp)),
		"boss_active": boss_active,
		"boss_phase": boss_phase_index,
	})

func _wy_screen(wy: float, cam: float) -> float:
	var _c := cam
	return NgeActionArt.lane_screen_y(wy, _lane_height, _view_h)

func _proj(wx: float, wy: float, cam: float) -> Vector3:
	return NgeActionArt.project(wx, wy, cam, _view_h, _lane_height)

func _world_zoom() -> float:
	var z := 1.0 + 0.012 * (0.5 + 0.5 * sin(clock * 0.7))
	if boss_active:
		z += 0.028 + 0.008 * (0.5 + 0.5 * sin(clock * 2.3))
	if shake > 0.0:
		z += clampf(shake, 0.0, 0.5) * 0.035
	return clampf(z, 1.0, 1.1)

func _depth_sort(a: Dictionary, b: Dictionary) -> bool:
	return float(a.get("ly", 0.0)) < float(b.get("ly", 0.0))

func _draw_world(env: Dictionary, cam: float) -> void:
	# Depth-sorted actors by lane depth: far (small world y) first, near last.
	var items: Array = []
	for marker in npc_markers:
		items.append({"ly": float(marker.get("y", 0.0)), "kind": 0, "ref": marker})
	for pickup in pickups:
		items.append({"ly": float(pickup.get("y", 0.0)), "kind": 1, "ref": pickup})
	for enemy in enemies:
		items.append({"ly": float(enemy.get("y", 0.0)), "kind": 2, "ref": enemy})
	if boss_active and not boss.is_empty():
		items.append({"ly": float(boss.get("y", 0.0)), "kind": 3, "ref": boss})
	if zhangfei_active:
		items.append({"ly": zhangfei_pos.y, "kind": 4, "ref": {}})
	items.append({"ly": player_pos.y, "kind": 5, "ref": {}})
	items.sort_custom(_depth_sort)
	for item in items:
		match int(item["kind"]):
			0:
				_draw_npc(item["ref"], env, cam)
			1:
				_draw_pickup(item["ref"], env, cam)
			2:
				_draw_enemy(item["ref"], env, cam)
			3:
				_draw_boss(env, cam)
			4:
				_draw_zhangfei(env, cam)
			5:
				_draw_zhaoyun(env, cam)
	for item in items:
		if int(item["kind"]) == 2:
			_draw_enemy_hp(item["ref"], env, cam)
	for proj in projectiles:
		_draw_projectile(proj, env, cam)
	for fx in effects:
		_draw_fx_text(fx, env, cam)
	NgeActionArt.base_xform(self, env)
	NgeActionArt.draw_particles(self, env, _particles, cam)
	NgeActionArt.draw_foreground(self, env, cam)
	NgeActionArt.base_xform(self, env)

func _draw_fx_text(fx: Dictionary, env: Dictionary, cam: float) -> void:
	var p3 := _proj(float(fx.get("x", 0.0)), float(fx.get("y", 0.0)), cam)
	var t := float(fx.get("t", 0.0))
	var life := float(fx.get("life", 0.7))
	var alpha := clampf(1.0 - t / maxf(0.01, life), 0.0, 1.0)
	var col: Color = fx.get("color", _col["gold"])
	var sy := p3.y - t * 74.0 - 8.0 * sin(clampf(t / maxf(0.01, life), 0.0, 1.0) * PI)
	var pop := 1.0 + 0.28 * clampf(1.0 - t / 0.14, 0.0, 1.0)
	var text := str(fx.get("text", ""))
	if _is_arcade_digits(text):
		# T1360: damage numbers in the 5x7 arcade bitmap font, chunky & outlined
		var scale := roundf(maxf(2.0, 3.0 * pop * clampf(p3.z, 0.8, 1.25)))
		var w := _px_width(text, scale)
		_px_text(Vector2(p3.x - w * 0.5, sy - 7.0 * scale), text, scale, Color(col.r, col.g, col.b, alpha), 0, Color(_col["outline"], 0.95 * alpha), 1)
		return
	var size_px := int(round(28.0 * pop * clampf(p3.z, 0.8, 1.25)))
	_outline_text(p3.x, sy, text, size_px, Color(col.r, col.g, col.b, alpha), Color(_col["outline"], 0.95 * alpha), 2.4)

func _is_arcade_digits(text: String) -> bool:
	if text.is_empty():
		return false
	for i in text.length():
		var ch := text.substr(i, 1)
		if not ("0123456789+-".contains(ch)):
			return false
	return true

func _draw_zhaoyun(env: Dictionary, cam: float) -> void:
	var p3 := _proj(player_pos.x, player_pos.y, cam)
	var pos := Vector2(p3.x, p3.y)
	var s := float(p3.z) * 1.45
	var recover := maxf(0.01, float(_player_cfg.get("attackRecover", 0.22)))
	var thrust := 0.0
	if attack_anim > 0.0:
		thrust = sin((1.0 - clampf(attack_anim / recover, 0.0, 1.0)) * PI)
	var dir_v := attack_dir if attack_anim > 0.0 else facing
	var alpha := 1.0
	if invuln > 0.0 and dodge_timer <= 0.0:
		alpha = 0.55 + 0.45 * absf(sin(clock * 28.0))
	if dodge_timer > 0.0:
		alpha = 0.72
	for item in _afterimages:
		var gt := float(item.get("t", 0.0)) / maxf(0.01, float(item.get("life", 0.26)))
		var gp := _proj(float(item.get("x", 0.0)), float(item.get("y", 0.0)), cam)
		NgeActionActors.draw_afterimage(self, env, Vector2(gp.x, gp.y), float(gp.z), _col["sword"], (1.0 - gt) * 0.42, Vector2(float(item.get("dx", 0.0)), float(item.get("dy", 1.0))))
	NgeActionArt.base_xform(self, env)
	NgeActionActors.draw_hero(self, env, pos, s, {
		"alpha": alpha,
		"hit": clampf(hit_flash / 0.18, 0.0, 1.0),
		"stride": _hero_stride,
		"move_k": _hero_move_k,
		"thrust": thrust,
		"dir": dir_v,
		"has_baby": has_baby,
		"has_sword": has_sword,
		"dodge": clampf(dodge_timer / maxf(0.01, float(_player_cfg.get("dodgeTime", 0.20))), 0.0, 1.0),
		"dodge_dir": dodge_dir,
	})
	NgeActionArt.base_xform(self, env)

func _draw_enemy(enemy: Dictionary, env: Dictionary, cam: float) -> void:
	var p3 := _proj(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)), cam)
	NgeActionActors.draw_enemy(self, env, Vector2(p3.x, p3.y), float(p3.z) * 1.4, enemy, {})
	NgeActionArt.base_xform(self, env)

func _draw_enemy_hp(enemy: Dictionary, env: Dictionary, cam: float) -> void:
	var hp_v := float(enemy.get("hp", 0.0))
	var max_hp_v := maxf(1.0, float(enemy.get("maxHp", 1.0)))
	if hp_v >= max_hp_v:
		return
	var p3 := _proj(float(enemy.get("x", 0.0)), float(enemy.get("y", 0.0)), cam)
	var s := float(p3.z)
	var radius := float(enemy.get("radius", 26.0))
	var w := (52.0 if radius < 30.0 else 66.0) * s
	var h := 8.0 * s
	var p := Vector2(p3.x, p3.y)
	var y := p.y - (radius * 2.35 + 26.0) * s
	NgeActionArt.draw_gold_bar(self, Rect2(p.x - w * 0.5, y, w, h), hp_v / max_hp_v, _col["hp"].lightened(0.2), _col["hp"].darkened(0.2), hp_v / max_hp_v, _col)

func _draw_boss(env: Dictionary, cam: float) -> void:
	var p3 := _proj(float(boss.get("x", 0.0)), float(boss.get("y", 0.0)), cam)
	NgeActionActors.draw_boss(self, env, Vector2(p3.x, p3.y), float(p3.z) * 1.6, boss, {"phase": boss_phase_index})
	NgeActionArt.base_xform(self, env)

func _draw_zhangfei(env: Dictionary, cam: float) -> void:
	# 张飞 holds the 长坂桥 bridgehead behind the player (visual anchor only;
	# strike logic stays driven by `zhangfei_pos` / `zhangfei_timer`).
	var p3 := _proj(zhangfei_pos.x, zhangfei_pos.y, cam)
	var zf_s := float(p3.z) * 1.8
	var zf_y := clampf(p3.y, _safe_top + 280.0, _view_h - 110.0)
	NgeActionActors.draw_zhangfei(self, env, Vector2(p3.x, zf_y), zf_s, {"strike": _zf_strike})
	NgeActionArt.base_xform(self, env)
	var zf_name := str(_zhangfei_cfg.get("name", "张飞"))
	var zw := _text_width(zf_name, 20)
	_outline_text(p3.x, zf_y - 128.0 * zf_s, zf_name, 20, _col["hudLine"], _col["outline"], 2.0)
	var _zw := zw

func _draw_npc(marker: Dictionary, env: Dictionary, cam: float) -> void:
	var p3 := _proj(float(marker.get("x", 0.0)), float(marker.get("y", 0.0)), cam)
	var pos := Vector2(p3.x, p3.y)
	var s := float(p3.z) * 1.4
	NgeActionActors.draw_npc(self, env, pos, s, marker, {})
	NgeActionArt.base_xform(self, env)
	if not bool(marker.get("picked", false)):
		var nm := str(marker.get("name", ""))
		if not nm.is_empty():
			_outline_text(pos.x, pos.y - 66.0 * s, nm, 21, _col["baby"], _col["outline"], 2.0)

func _draw_pickup(pickup: Dictionary, env: Dictionary, cam: float) -> void:
	var p3 := _proj(float(pickup.get("x", 0.0)), float(pickup.get("y", 0.0)), cam)
	var pos := Vector2(p3.x, p3.y)
	var s := float(p3.z) * 1.3
	NgeActionActors.draw_pickup(self, env, pos, s, pickup)
	NgeActionArt.base_xform(self, env)
	var ptype := str(pickup.get("type", ""))
	if ptype != "baby":
		var pname := str(_dict_of(_pickups_cfg.get(ptype, {})).get("name", ""))
		if not pname.is_empty():
			_outline_text(pos.x, pos.y - 104.0 * s, pname, 21, _col["sword"], _col["outline"], 2.0)

func _draw_projectile(proj: Dictionary, env: Dictionary, cam: float) -> void:
	var p3 := _proj(float(proj.get("x", 0.0)), float(proj.get("y", 0.0)), cam)
	NgeActionActors.draw_projectile(self, env, Vector2(p3.x, p3.y), float(p3.z), proj)
	NgeActionArt.base_xform(self, env)

func _fit_size(text: String, max_size: int, min_size: int, max_width: float) -> int:
	var size_px := max_size
	while size_px > min_size and _text_width(text, size_px) > max_width:
		size_px -= 1
	return size_px

func _outline_text(center_x: float, y: float, text: String, size_px: int, color: Color, outline_col: Color, ow: float = 2.4) -> void:
	var w := _text_width(text, size_px)
	var x := center_x - w * 0.5
	var oc := Color(outline_col.r, outline_col.g, outline_col.b, outline_col.a * color.a)
	var o := maxf(ow, 2.0) * 1.35
	var diag := o * 0.75
	for d in [Vector2(-o, 0), Vector2(o, 0), Vector2(0, -o), Vector2(0, o), Vector2(-diag, -diag), Vector2(diag, -diag), Vector2(-diag, diag), Vector2(diag, diag)]:
		_ftext(Vector2(x + d.x, y + d.y), text, size_px, oc)
	# hard arcade drop shadow block (no soft blur)
	_ftext(Vector2(x + o, y + o * 1.25), text, size_px, Color(0.02, 0.02, 0.08, 0.85 * color.a))
	_ftext(Vector2(x, y), text, size_px, color)

func _outline_text_left(x: float, y: float, text: String, size_px: int, color: Color, outline_col: Color, ow: float = 2.2) -> void:
	var oc := Color(outline_col.r, outline_col.g, outline_col.b, outline_col.a * color.a)
	var o := maxf(ow, 2.0) * 1.35
	var diag := o * 0.75
	for d in [Vector2(-o, 0), Vector2(o, 0), Vector2(0, -o), Vector2(0, o), Vector2(-diag, -diag), Vector2(diag, -diag), Vector2(-diag, diag), Vector2(diag, diag)]:
		_ftext(Vector2(x + d.x, y + d.y), text, size_px, oc)
	_ftext(Vector2(x + o, y + o * 1.25), text, size_px, Color(0.02, 0.02, 0.08, 0.85 * color.a))
	_ftext(Vector2(x, y), text, size_px, color)

func _shadow_text(center_x: float, y: float, text: String, size_px: int, color: Color) -> void:
	_outline_text(center_x, y, text, size_px, color, _col["outline"], 2.6)

func _speaker_color(speaker: String) -> Color:
	if speaker.contains("赵") or speaker.contains("子龙") or speaker.contains("云"):
		return Color("#2A58E0")
	if speaker.contains("糜") or speaker.contains("夫人"):
		return Color("#C83A6A")
	if speaker.contains("张飞") or speaker.contains("翼德"):
		return Color("#C8202C")
	if speaker.contains("郃") or speaker.contains("曹") or speaker.contains("夏") or speaker.contains("侯"):
		return Color("#7A2AD0")
	if speaker.contains("阿斗") or speaker.contains("刘"):
		return Color("#D8901E")
	return Color("#1E8A9A")


func _draw_status_badge(r: Rect2, label: String, accent: Color, owned: bool, icon_kind: int) -> void:
	var outline: Color = _col["outline"]
	var g := 4.0
	var fill: Color = accent.darkened(0.25) if owned else Color("#1E2254")
	var border: Color = accent.lightened(0.25) if owned else Color("#666AB0")
	NgeActionArt.draw_button_plate(self, r, _col, false, false)
	# overwrite plate body with owned / locked pixel colours
	draw_rect(Rect2(r.position.x, r.position.y, r.size.x, r.size.y), fill)
	draw_rect(Rect2(r.position.x, r.position.y, r.size.x, g), fill.lightened(0.35))
	draw_rect(Rect2(r.position.x, r.end.y - g, r.size.x, g), fill.darkened(0.4))
	draw_rect(Rect2(r.position.x, r.position.y, g, r.size.y), fill.lightened(0.2))
	draw_rect(Rect2(r.end.x - g, r.position.y, g, r.size.y), fill.darkened(0.4))
	draw_rect(Rect2(r.position.x - g, r.position.y - g, r.size.x + g * 2.0, g), outline)
	draw_rect(Rect2(r.position.x - g, r.end.y, r.size.x + g * 2.0, g), outline)
	draw_rect(Rect2(r.position.x - g, r.position.y - g, g, r.size.y + g * 2.0), outline)
	draw_rect(Rect2(r.end.x, r.position.y - g, g, r.size.y + g * 2.0), outline)
	# pixel icon box
	var ic := Rect2(r.position.x + 8.0, r.position.y + 8.0, 30.0, 30.0)
	draw_rect(Rect2(ic.position.x - g, ic.position.y - g, ic.size.x + g * 2.0, ic.size.y + g * 2.0), outline)
	draw_rect(ic, Color("#0C0A26") if not owned else accent.darkened(0.5))
	if icon_kind == 0:
		# pixel 阿斗 swaddle blocks (gold bundle + cream face)
		var bc := ic.get_center()
		var c_ok: Color = _col["baby"] if owned else Color("#6A6A98")
		draw_rect(Rect2(bc.x - 8.0, bc.y - 10.0, 16.0, 20.0), c_ok)
		draw_rect(Rect2(bc.x - 8.0, bc.y - 10.0, 16.0, 4.0), c_ok.lightened(0.35))
		draw_rect(Rect2(bc.x - 4.0, bc.y - 6.0, 8.0, 8.0), Color("#FFF0D0") if owned else Color("#9A9AC0"))
		draw_rect(Rect2(bc.x - 2.0, bc.y - 3.0, 2.0, 2.0), outline)
		draw_rect(Rect2(bc.x + 1.0, bc.y - 3.0, 2.0, 2.0), outline)
		draw_rect(Rect2(bc.x - 8.0, bc.y + 4.0, 16.0, 3.0), _col["cape"] if owned else Color("#4A4A78"))
	else:
		# pixel 青釭剑 blocks (diagonal blade + gold guard)
		var cc := ic.get_center()
		var s_col: Color = _col["sword"] if owned else Color("#6A6A98")
		for k in 5:
			draw_rect(Rect2(cc.x - 9.0 + float(k) * 4.0, cc.y + 7.0 - float(k) * 4.0, 5.0, 5.0), outline)
			draw_rect(Rect2(cc.x - 8.0 + float(k) * 4.0, cc.y + 6.0 - float(k) * 4.0, 3.0, 3.0), s_col)
		draw_rect(Rect2(cc.x - 10.0, cc.y + 4.0, 6.0, 3.0), _col["gold"] if owned else Color("#6A6A98"))
		if owned:
			NgeActionArt.sparkle(self, Vector2(cc.x + 8.0, cc.y - 8.0), 7.0, Color(1, 1, 1, 0.95), 0.0)
	var label_col: Color = Color("#FFFFFF") if owned else Color("#B4B8E8")
	var fs := _fit_size(label, 15, 10, r.size.x - 50.0)
	_ftext(Vector2(r.position.x + 44.0, r.position.y + 28.0), label, fs, label_col)

func _draw_hud_icon(r: Rect2, kind: int) -> void:
	var icon_col := Color("#FFFFFF")
	var cx := r.position.x + 22.0
	var cy := r.position.y + r.size.y * 0.5
	if kind == 0:
		# pause bars (pixel blocks)
		draw_rect(Rect2(cx - 8.0, cy - 10.0, 6.0, 20.0), icon_col)
		draw_rect(Rect2(cx + 2.0, cy - 10.0, 6.0, 20.0), icon_col)
		draw_rect(Rect2(cx - 8.0, cy - 10.0, 6.0, 4.0), Color(0, 0, 0, 0.25))
		draw_rect(Rect2(cx + 2.0, cy - 10.0, 6.0, 4.0), Color(0, 0, 0, 0.25))
	elif kind == 2:
		# play triangle (pixel steps)
		for k in 5:
			var w := 4.0 + float(k) * 3.0
			draw_rect(Rect2(cx - 8.0, cy - 10.0 + float(k) * 4.0, w * 2.0, 4.5), icon_col)
	else:
		# pixel speaker + waves / mute slash
		draw_rect(Rect2(cx - 11.0, cy - 5.0, 6.0, 10.0), icon_col)
		draw_rect(Rect2(cx - 5.0, cy - 9.0, 5.0, 18.0), icon_col)
		draw_rect(Rect2(cx - 1.0, cy - 6.0, 4.0, 12.0), icon_col)
		if muted:
			draw_rect(Rect2(cx + 3.0, cy - 2.0, 12.0, 4.0), _col["hp"])
			draw_rect(Rect2(cx + 7.0, cy - 7.0, 4.0, 14.0), _col["hp"])
		else:
			for k in 2:
				draw_rect(Rect2(cx + 5.0 + float(k) * 4.0, cy - 6.0 - float(k) * 3.0, 3.0, 12.0 + float(k) * 6.0), icon_col)

func _draw_hud() -> void:
	var bg: Color = _col["hudBg"]
	var text_col: Color = _col["text"]
	var muted_col: Color = _col["muted"]
	var line_col: Color = _col["hudLine"]
	var gold: Color = _col["gold"]
	var outline: Color = _col["outline"]
	var hs := _width_shift()
	var hx := _safe_left
	# T1354/T1377: top HUD shifts by the Web safe-area insets so notches /
	# Dynamic Islands never cover HUD buttons; the landscape band spans the
	# full (possibly ultra-wide) logical view width.
	var top := _safe_top
	var view_w := maxf(_view_w, _logical.x)
	var pause_rect := _pause_rect()
	var mute_rect := _mute_rect()
	# ---- arcade top frame: dark navy plate, gold bottom rule, red accent lip
	draw_rect(Rect2(0, top, view_w, 164), Color(bg, 0.86))
	draw_rect(Rect2(0, top, view_w, 4), Color(0.02, 0.02, 0.08, 0.9))
	draw_rect(Rect2(0, top + 156, view_w, 8), Color(0.02, 0.02, 0.08, 0.92))
	draw_rect(Rect2(0, top + 160, view_w, 4), line_col)
	draw_rect(Rect2(0, top + 164, view_w, 4), _col["cape"])
	for i in 4:
		draw_rect(Rect2(0, top + 28.0 + float(i) * 32.0, view_w, 2.0), Color(1, 1, 1, 0.03))
	# ---- 1P + square pixel avatar + name
	_px_text(Vector2(16 + hx, top + 6), "1P", 2.0, gold, 0, outline, 1)
	NgeActionArt.draw_hero_avatar(self, Vector2(44 + hx, top + 50), 28.0, _col, clock)
	_outline_text_left(84.0 + hx, top + 50.0, "赵云", 26, text_col, outline, 2.6)
	# ---- segmented HP gauge + HP digits
	var hp_ratio := clampf(float(hp) / float(maxi(1, max_hp)), 0.0, 1.0)
	var hp_hi: Color = Color("#FFD43C") if hp_ratio > 0.5 else (Color("#FFA020") if hp_ratio > 0.25 else Color("#FF3B30"))
	var hp_lo: Color = Color("#4CE04C") if hp_ratio > 0.5 else (Color("#FF7A20") if hp_ratio > 0.25 else Color("#E02020"))
	var hp_flash := invuln > 0.0 and invuln > float(_player_cfg.get("hurtInvulnerable", 0.9)) - 0.2
	var hp_rect := Rect2(150 + hx, top + 22, 240, 20)
	NgeActionArt.draw_gold_bar(self, hp_rect, hp_ratio, hp_hi, hp_lo, _hp_lag / float(maxi(1, max_hp)), _col)
	if hp_flash:
		draw_rect(Rect2(hp_rect.position.x - 4.0, hp_rect.position.y - 4.0, hp_rect.size.x + 8.0, hp_rect.size.y + 8.0), Color(1, 1, 1, 0.22 + 0.2 * absf(sin(clock * 30.0))))
	var hp_digits := "%03d" % maxi(0, hp)
	_px_text(Vector2(404 + hx, top + 18), hp_digits, 2.0, Color("#FFFFFF"), 0, outline, 1)
	_px_text(Vector2(404 + hx, top + 40), "HP", 1.5, muted_col, 0, outline, 1)
	# ---- progress gauge (horizontal stage advance) with milestone pixel blocks
	var prog_rect := Rect2(84 + hx, top + 72, 700, 14)
	NgeActionArt.draw_gold_bar(self, prog_rect, progress(), Color("#FFD43C"), Color("#FF8A1E"), progress(), _col)
	var pct := int(floor(progress() * 100.0))
	var node_defs := [
		{"frac": 1850.0 / maxf(1.0, _stage_length), "col": _col["baby"]},
		{"frac": 3250.0 / maxf(1.0, _stage_length), "col": _col["sword"]},
		{"frac": _bridge_start / maxf(1.0, _stage_length), "col": line_col},
		{"frac": 5650.0 / maxf(1.0, _stage_length), "col": _col["boss"].lightened(0.35)},
	]
	for nd in node_defs:
		var nx := prog_rect.position.x + prog_rect.size.x * float(nd["frac"])
		var done := progress() >= float(nd["frac"]) - 0.004
		var nc: Color = nd["col"]
		var ny := prog_rect.position.y + prog_rect.size.y * 0.5
		draw_rect(Rect2(nx - 6.0, ny - 6.0, 12.0, 12.0), outline)
		draw_rect(Rect2(nx - 4.0, ny - 4.0, 8.0, 8.0), nc if done else Color("#4A4E88"))
	# stage label: pixel STAGE 1 + 长坂坡 + progress %
	_px_text(Vector2(84 + hx, top + 90), "STAGE 1", 2.0, gold, 0, outline, 1)
	_outline_text_left(190.0 + hx, top + 104.0, _stage_name, 18, text_col, outline, 2.2)
	_px_text(Vector2(1090 + hs - _safe_right, top + 90), "%d%%" % pct, 2.0, Color("#FFFFFF"), 2, outline, 1)
	# ---- KILL box + 阿斗 / 青釭剑 pixel badges + SCORE box
	var kill_box := Rect2(14 + hx, top + 112, 112, 44)
	NgeActionArt.draw_button_plate(self, kill_box, _col, false, false)
	_px_text(Vector2(kill_box.position.x + 10.0, kill_box.position.y + 7.0), "KILL", 2.0, gold, 0, outline, 1)
	_px_text(Vector2(kill_box.position.x + 10.0, kill_box.position.y + 23.0), "%02d" % kills, 2.5, Color("#FFFFFF"), 0, outline, 1)
	_draw_status_badge(Rect2(134 + hx, top + 112, 162, 44), _hud_text("babyCarried" if has_baby else "baby", "阿斗：已背负" if has_baby else "阿斗：未救"), _col["baby"], has_baby, 0)
	_draw_status_badge(Rect2(302 + hx, top + 112, 162, 44), _hud_text("swordOwned" if has_sword else "sword", "青釭剑：在手" if has_sword else "青釭剑：未得"), _col["sword"], has_sword, 1)
	var score_box := Rect2(472 + hx, top + 112, 226, 44)
	NgeActionArt.draw_button_plate(self, score_box, _col, false, false)
	_px_text(Vector2(score_box.position.x + 10.0, score_box.position.y + 6.0), "SCORE", 2.0, gold, 0, outline, 1)
	_px_text(Vector2(score_box.position.x + 10.0, score_box.position.y + 22.0), "%06d" % maxi(0, score), 2.5, Color("#FFFFFF"), 0, outline, 1)
	# ---- square arcade pause / mute buttons (keeps the hit rects)
	for pair in [[pause_rect, 0 if not paused else 2, muted], [mute_rect, 1, muted]]:
		var rct: Rect2 = pair[0]
		var knd: int = pair[1]
		NgeActionArt.draw_button_plate(self, rct, _col, knd == 2, knd == 1 and muted)
		_draw_hud_icon(rct, knd)
		var pause_text := _hud_text("resume" if paused else "pause", "继续" if paused else "暂停")
		var mute_text := _hud_text("unmute" if muted else "mute", "开音" if muted else "静音")
		_outline_text_left(rct.position.x + 42.0, rct.position.y + 28.0, pause_text if knd != 1 else mute_text, 18, text_col, outline, 2.0)
	# ---- boss gauge: black plate + gold/purple frame, segmented bar, phase ticks
	if boss_active and not boss.is_empty():
		var boss_name := str(boss.get("name", ""))
		var phase_label := _boss_phase_label(boss_phase_index)
		var boss_label := _hud_text("boss", "{bossName} · {bossPhase}")
		boss_label = boss_label.replace("{bossName}", boss_name).replace("{bossPhase}", phase_label)
		var bpanel := Rect2(48 + hx, top + 170, maxf(624.0, view_w - 96.0 - hx), 72)
		NgeActionArt.draw_lacquer_panel(self, bpanel, _col, 8.0, 1.0, _col["boss"].lightened(0.45))
		var bce := Vector2(bpanel.position.x + 36.0, top + 206.0)
		draw_rect(Rect2(bce.x - 20.0, bce.y - 22.0, 40.0, 44.0), outline)
		draw_rect(Rect2(bce.x - 16.0, bce.y - 18.0, 32.0, 36.0), _col["hudLine"])
		draw_rect(Rect2(bce.x - 12.0, bce.y - 14.0, 24.0, 28.0), _col["boss"])
		draw_rect(Rect2(bce.x - 9.0, bce.y - 10.0, 7.0, 6.0), Color("#FF2E48"))
		draw_rect(Rect2(bce.x + 2.0, bce.y - 10.0, 7.0, 6.0), Color("#FF2E48"))
		draw_rect(Rect2(bce.x - 9.0, bce.y - 10.0, 3.0, 2.0), Color("#FFF4B0"))
		draw_rect(Rect2(bce.x + 2.0, bce.y - 10.0, 3.0, 2.0), Color("#FFF4B0"))
		draw_rect(Rect2(bce.x - 6.0, bce.y + 6.0, 12.0, 3.0), outline)
		var bmax := maxf(1.0, float(boss.get("maxHp", 1.0)))
		var bratio := clampf(float(boss.get("hp", 0.0)) / bmax, 0.0, 1.0)
		var hit_b := float(boss.get("hit_flash", 0.0)) > 0.0
		var bname_col: Color = Color("#FFFFFF").lerp(Color("#FFE066"), 0.9 if hit_b else 0.0)
		_outline_text(bpanel.position.x + bpanel.size.x * 0.5, top + 194.0, boss_label, 21, bname_col, outline, 2.4)
		var bar_rect := Rect2(bpanel.position.x + 68.0, top + 204, bpanel.size.x - 136.0, 20)
		NgeActionArt.draw_gold_bar(self, bar_rect, bratio, Color("#D85BFF"), Color("#C8202C"), _boss_lag / bmax, _col)
		var phases := _array_of(_boss_cfg.get("phases", []))
		for i in range(1, phases.size()):
			var at_pct := float(_dict_of(phases[i]).get("atHpPct", 0.0))
			var tx := bar_rect.position.x + bar_rect.size.x * at_pct / 100.0
			draw_rect(Rect2(tx - 3.0, bar_rect.position.y - 6.0, 6.0, bar_rect.size.y + 12.0), outline)
			draw_rect(Rect2(tx - 2.0, bar_rect.position.y - 5.0, 4.0, bar_rect.size.y + 10.0), line_col)
		if hit_b:
			var ha := clampf(float(boss.get("hit_flash", 0.0)) / 0.2, 0.0, 1.0)
			draw_rect(Rect2(bar_rect.position.x - 4.0, bar_rect.position.y - 4.0, bar_rect.size.x + 8.0, bar_rect.size.y + 8.0), Color(1.0, 0.96, 0.86, 0.35 * ha))
	# ---- WARNING!! / WAVE banner (pure visual arcade big pixel text)
	var cx := view_w * 0.5
	if _boss_warn_timer > 0.0 and not boss.is_empty():
		var total_w := 1.7
		var t_w := total_w - _boss_warn_timer
		var blink := fposmod(t_w, 0.24) < 0.16
		var wa := clampf(_boss_warn_timer / 0.3, 0.0, 1.0) * clampf(t_w / 0.1, 0.0, 1.0)
		var wy := top + 276.0
		draw_rect(Rect2(0, wy - 8.0, view_w, 76.0), Color(0.02, 0.02, 0.08, 0.72 * wa))
		draw_rect(Rect2(0, wy - 8.0, view_w, 4.0), Color(_col["cape"], 0.9 * wa))
		draw_rect(Rect2(0, wy + 64.0, view_w, 4.0), Color(_col["cape"], 0.9 * wa))
		var wcol: Color = Color("#FFE45C") if blink else Color("#FF3B30")
		_px_text(Vector2(cx, wy), "WARNING!!", 6.0, Color(wcol, wa), 1, Color(outline, wa), 1)
	elif _wave_banner_timer > 0.0:
		var wa2 := clampf(_wave_banner_timer / 0.3, 0.0, 1.0) * clampf((1.4 - _wave_banner_timer) / 0.15, 0.0, 1.0)
		var wy2 := top + 282.0
		draw_rect(Rect2(0, wy2 - 8.0, view_w, 66.0), Color(0.02, 0.02, 0.08, 0.62 * wa2))
		draw_rect(Rect2(0, wy2 - 8.0, view_w, 4.0), Color(_col["hudLine"], 0.9 * wa2))
		draw_rect(Rect2(0, wy2 + 54.0, view_w, 4.0), Color(_col["hudLine"], 0.9 * wa2))
		_px_text(Vector2(cx, wy2), "WAVE %d" % maxi(1, wave_index), 5.0, Color("#FFE45C", wa2), 1, Color(outline, wa2), 1)
	# ---- announce banner (arcade red band with gold pixel border)
	if announce_text != "" and announce_timer > 0.0:
		var total := maxf(0.01, float(_dialogue_cfg.get("announceSeconds", 2.6)))
		var since := total - announce_timer
		var open_t := clampf(since / 0.22, 0.0, 1.0) * clampf(announce_timer / 0.28, 0.0, 1.0)
		var aw := clampf(_text_width(announce_text, 27) + 170.0, 300.0, 800.0)
		var ay := top + 330.0
		NgeActionArt.draw_brush_banner(self, cx, ay, aw, 50.0, _col, open_t)
		_outline_text(cx, ay + 35.0, announce_text, 27, Color(1, 1, 1, open_t), outline, 2.8)
	# ---- arcade combo counter
	_draw_combo(top)
	# ---- dialogue box: black lacquer plate + gold pixel frame + square avatar
	if not dialogue_queue.is_empty():
		var head: Dictionary = dialogue_queue[0]
		var dtext := str(head.get("text", ""))
		var speaker := str(head.get("speaker", ""))
		if not dtext.is_empty():
			var sep_i := dtext.find("：")
			if sep_i <= 0:
				sep_i = dtext.find(":")
			if sep_i > 0 and sep_i <= 6:
				if speaker.is_empty():
					speaker = dtext.substr(0, sep_i)
				dtext = dtext.substr(sep_i + 1)
		var total_d := maxf(0.01, float(_dialogue_cfg.get("lineSeconds", 2.4)))
		var remain := float(head.get("remaining", total_d))
		var appear := clampf((total_d - remain) / 0.16, 0.0, 1.0)
		var dlg_w := 720.0
		var dlg_x := (view_w - dlg_w) * 0.5
		var dlg_y := _view_h - 148.0 + (1.0 - appear) * 12.0
		NgeActionArt.draw_lacquer_panel(self, Rect2(dlg_x, dlg_y, dlg_w, 104), _col, 10.0, 0.5 + 0.5 * appear, _col["hudLine"])
		if not speaker.is_empty():
			var sp_col := _speaker_color(speaker)
			NgeActionArt.draw_speaker_avatar(self, Vector2(dlg_x + 46.0, dlg_y + 54.0), 28.0, sp_col, _col, clock)
			var sw := _text_width(speaker, 20) + 48.0
			var srect := Rect2(dlg_x + 88.0, dlg_y - 16.0, sw, 32.0)
			NgeActionArt.draw_button_plate(self, srect, _col, false, false)
			draw_rect(Rect2(srect.position.x, srect.position.y, srect.size.x, srect.size.y), sp_col)
			draw_rect(Rect2(srect.position.x, srect.position.y, srect.size.x, 4.0), sp_col.lightened(0.35))
			_outline_text(srect.position.x + sw * 0.5, srect.position.y + 23.0, speaker, 20, Color("#FFFFFF"), outline, 2.2)
		var size_px := _fit_size(dtext, 24, 14, 560.0)
		_outline_text_left(dlg_x + 90.0, dlg_y + 68.0, dtext, size_px, Color(text_col, appear), outline, 2.4)

## T1360: arcade HIT xN / COMBO counter + CRITICAL! flash (visual only).
func _draw_combo(top: float) -> void:
	if _combo_count < 2 or _combo_timer <= 0.0:
		return
	var pop := clampf(_combo_pop / 0.16, 0.0, 1.0)
	var cy := top + 296.0
	var rx := _view_w - 28.0 - _safe_right
	var flash := fposmod(clock, 0.16) < 0.08
	_px_text(Vector2(rx, cy), "HIT", 3.0, Color("#FFFFFF"), 2, _col["outline"], 1)
	var num_str := "x%d" % _combo_count
	var sc := 7.0 + pop * 2.0
	_px_text(Vector2(rx, cy + 26.0), num_str, sc, Color("#FFE45C") if not flash else Color("#FFFFFF"), 2, Color("#C8202C"), 1)
	_px_text(Vector2(rx, cy + 26.0 + 7.0 * sc + 6.0), "COMBO", 2.5, Color("#FF8A1E"), 2, _col["outline"], 1)
	var w := 132.0
	var ratio := clampf(_combo_timer / 1.5, 0.0, 1.0)
	draw_rect(Rect2(rx - w - 4.0, cy + 26.0 + 7.0 * sc + 32.0, w + 8.0, 12.0), _col["outline"])
	draw_rect(Rect2(rx - w, cy + 26.0 + 7.0 * sc + 36.0, w * ratio, 4.0), _col["hudLine"])
	if _combo_count >= 5:
		var cr_blink := fposmod(clock, 0.22) < 0.12
		_px_text(Vector2(rx, cy + 26.0 + 7.0 * sc + 56.0), "CRITICAL!", 3.0, Color("#FF3B30") if cr_blink else Color("#FFE45C"), 2, _col["outline"], 1)

func _draw_controls() -> void:
	var joy_center := _joy_center()
	var attack_center := _attack_center()
	var dodge_center := _dodge_center()
	var outline: Color = _col["outline"]
	var gold: Color = _col["hudLine"]
	# ---- arcade joystick (left hand, bottom-left): dark base + gold ring + red ball
	var joy_base := _joy_origin if _joy_active else joy_center
	NgeActionArt.draw_joy_ring(self, joy_base, JOY_RADIUS, _col, _joy_active, clock)
	var thumb := joy_base + _touch_move * JOY_RADIUS
	var tx := NgeActionArt.pix_floor(thumb.x, 4.0)
	var ty := NgeActionArt.pix_floor(thumb.y, 4.0)
	NgeActionArt.px_blob(self, tx, ty + 4.0, 36.0, 34.0, Color(0.02, 0.02, 0.08, 0.6), 4.0)
	NgeActionArt.px_blob(self, tx, ty, 34.0, 34.0, outline, 4.0)
	NgeActionArt.px_blob(self, tx, ty, 30.0, 30.0, Color("#C8202C"), 4.0)
	NgeActionArt.px_blob(self, tx - 8.0, ty - 9.0, 16.0, 14.0, Color("#E84040"), 4.0)
	NgeActionArt.px_blob(self, tx - 12.0, ty - 14.0, 7.0, 6.0, Color("#FFB0A0"), 4.0)
	NgeActionArt.px_blob(self, tx + 10.0, ty + 12.0, 14.0, 10.0, Color("#8A1020"), 4.0)
	draw_rect(Rect2(tx - 12.0, ty - 4.0, 24.0, 8.0), Color(1, 1, 1, 0.28))
	if not _joy_active:
		_outline_text(joy_center.x, joy_center.y + JOY_RADIUS + 26.0, "移动", 18, Color("#FFFFFF"), outline, 2.2)
	# ---- A button (刺): right hand, bottom-right
	var atk_cd_total := maxf(0.01, float(_player_cfg.get("attackCooldown", 0.30)))
	var atk_ready := attack_cd <= 0.0001
	var atk_glow := clampf(attack_anim / maxf(0.01, float(_player_cfg.get("attackRecover", 0.22))), 0.0, 1.0)
	NgeActionArt.draw_ornate_action_ring(self, attack_center, ATTACK_RADIUS, _col, _col["cape"], atk_ready, atk_glow, clock, false)
	if not atk_ready:
		NgeActionArt.draw_cooldown_wedge(self, attack_center, ATTACK_RADIUS - 4.0, clampf(attack_cd / atk_cd_total, 0.0, 1.0), Color(0.03, 0.03, 0.10, 0.68))
	var atk_text := _hud_text("attack", "刺")
	_outline_text(attack_center.x, attack_center.y + 17.0, atk_text, 48, Color("#FFFFFF") if atk_ready else Color(0.82, 0.84, 0.92, 0.85), outline, 3.8)
	_px_text(Vector2(attack_center.x - ATTACK_RADIUS + 14.0, attack_center.y - ATTACK_RADIUS + 6.0), "A", 3.0, gold, 0, outline, 1)
	if atk_glow > 0.0:
		NgeActionArt.px_ring(self, attack_center, ATTACK_RADIUS + 10.0 + atk_glow * 6.0, 2.5, Color(1.0, 0.95, 0.86, 0.7 * atk_glow), 6.0)
	# ---- B button (闪): blue arcade button + cooldown wedge
	var dodge_cd_total := maxf(0.01, float(_player_cfg.get("dodgeCooldown", 0.60)))
	var dodge_ready := dodge_cd <= 0.0001
	var dodge_glow := 1.0 if dodge_timer > 0.0 else 0.0
	NgeActionArt.draw_ornate_action_ring(self, dodge_center, DODGE_RADIUS, _col, Color("#1E58E0"), dodge_ready, dodge_glow, clock, true)
	if not dodge_ready:
		NgeActionArt.draw_cooldown_wedge(self, dodge_center, DODGE_RADIUS - 3.0, clampf(dodge_cd / dodge_cd_total, 0.0, 1.0), Color(0.03, 0.03, 0.10, 0.68))
	var dodge_text := _hud_text("dodge", "闪")
	_outline_text(dodge_center.x, dodge_center.y + 12.0, dodge_text, 33, Color("#FFFFFF") if dodge_ready else Color(0.82, 0.84, 0.92, 0.85), outline, 3.2)
	_px_text(Vector2(dodge_center.x - DODGE_RADIUS + 10.0, dodge_center.y - DODGE_RADIUS + 4.0), "B", 2.5, gold, 0, outline, 1)

func _draw_intro_card() -> void:
	# ~1.15 s arcade "STAGE 1 长坂坡 / GO!" title card (visual only).
	if elapsed < 0.0 or elapsed >= 1.15:
		return
	var appear := clampf(elapsed / 0.15, 0.0, 1.0)
	var fade := clampf((1.15 - elapsed) / 0.35, 0.0, 1.0)
	var a := minf(appear, fade)
	if a <= 0.01:
		return
	var cx := _view_w * 0.5
	var cy := _view_h * 0.42
	var view_w := maxf(_view_w, _logical.x)
	var outline: Color = _col["outline"]
	draw_rect(Rect2(0, cy - 80.0, view_w, 250.0), Color(0.02, 0.02, 0.08, 0.80 * a))
	draw_rect(Rect2(0, cy - 80.0, view_w, 6.0), Color(_col["hudLine"], 0.95 * a))
	draw_rect(Rect2(0, cy + 164.0, view_w, 6.0), Color(_col["hudLine"], 0.95 * a))
	draw_rect(Rect2(0, cy - 72.0, view_w, 2.0), Color(_col["cape"], 0.9 * a))
	draw_rect(Rect2(0, cy + 160.0, view_w, 2.0), Color(_col["cape"], 0.9 * a))
	_px_text(Vector2(cx, cy - 56.0), "STAGE 1", 6.0, Color("#FFE45C", a), 1, Color(outline, a), 1)
	_outline_text(cx, cy + 40.0, _stage_name, 50, Color(1, 1, 1, a), outline, 3.8)
	if elapsed >= 0.48:
		var go_a := clampf((elapsed - 0.48) / 0.12, 0.0, 1.0) * fade
		var blink := fposmod(elapsed, 0.24) < 0.14
		var go_col: Color = Color("#FFFFFF") if blink else Color("#FFC81E")
		_px_text(Vector2(cx, cy + 92.0), "GO!", 7.0, Color(go_col, go_a), 1, Color(outline, go_a), 1)

func _draw_overlays(env: Dictionary) -> void:
	var view_w := maxf(_view_w, _logical.x)
	var cx := view_w * 0.5
	if paused and result == "":
		draw_rect(Rect2(0, 0, view_w, _view_h), Color(0.02, 0.02, 0.08, 0.68))
		var cy := _view_h * 0.5
		NgeActionArt.draw_lacquer_panel(self, Rect2(cx - 264, cy - 112.0, 528, 224), _col, 14.0, 1.0, _col["hudLine"])
		_px_text(Vector2(cx, cy - 80.0), "PAUSE", 6.0, _col["hudLine"], 1, _col["outline"], 1)
		var ptext := _hud_text("paused", "已暂停 · 按 P 继续")
		_outline_text(cx, cy + 46.0, ptext, _fit_size(ptext, 34, 20, 440.0), Color("#FFFFFF"), _col["outline"], 3.0)
		_center_text(cx, cy + 84.0, "点击右上角「继续」回到战场", 20, _col["muted"])
		return
	if result == "":
		_draw_intro_card()
		return
	var cfg := _dict_of(_result_cfg.get(result, {}))
	var title := str(cfg.get("title", "单骑救主" if result == "victory" else "救主未成"))
	var subtitle := str(cfg.get("subtitle", ""))
	var button := str(cfg.get("button", _hud_text("restart", "再战长坂")))
	var victory := result == "victory"
	var accent: Color = _col["gold"] if victory else _col["hp"]
	var accent2: Color = Color("#FF8A1E") if victory else Color("#8A2AE0")
	var restart_rect := _restart_rect()
	var center := Vector2(cx, _view_h * 0.46)
	var outline: Color = _col["outline"]
	# dark arcade backdrop + pixel rays + pixel confetti blocks
	draw_rect(Rect2(0, 0, view_w, _view_h), Color(0.02, 0.02, 0.08, 0.80))
	NgeActionArt.draw_speed_rays(self, center, 150.0, 920.0, 40, accent.lightened(0.25), clock * 0.18)
	NgeActionArt.draw_speed_rays(self, center, 120.0, 780.0, 28, Color("#C8202C") if victory else Color("#2E8AE0"), -clock * 0.14 + 0.1)
	NgeActionArt.draw_confetti(self, center, clock, 440.0, 30, _col)
	# main plate: double gold pixel frame with notched corners (landscape 1280x720)
	var pr := Rect2(cx - 312.0, 72.0, 624, 560)
	NgeActionArt.draw_lacquer_panel(self, pr, _col, 16.0, 1.0, accent)
	var verdict := "STAGE CLEAR" if victory else "GAME OVER"
	var vcol: Color = Color("#FFE45C") if victory else Color("#FF3B30")
	_px_text(Vector2(cx, 108.0), verdict, 4.5, vcol, 1, outline, 1)
	_outline_text(cx, 206.0, title, _fit_size(title, 68, 42, 470.0), Color("#FFF4C8") if victory else Color("#FFFFFF"), outline, 4.4)
	NgeActionArt.draw_star_badge(self, Vector2(cx + 276.0, 178.0), 28.0, accent.lightened(0.32), accent2, _col, 0.0)
	for i in 8:
		draw_rect(Rect2(cx - 256.0 + float(i) * 62.0, 228.0, 40.0, 4.0), accent if i % 2 == 0 else outline)
	if not subtitle.is_empty():
		_outline_text(cx, 264.0, subtitle, _fit_size(subtitle, 24, 14, 540.0), Color("#FFFFFF"), outline, 2.6)
	# three arcade stat boxes: KILL / SCORE / STAGE
	var kills_word := _hud_text("kills", "击杀 {kills}").replace("{kills}", str(kills))
	var score_word := _hud_text("score", "分数 {score}").replace("{score}", str(score))
	var score_val := "%06d" % score
	var stats := [kills_word, score_word, "进度 %d%%" % int(floor(progress() * 100.0))]
	var labels := ["KILL", "SCORE", "STAGE"]
	var card_cols := [Color("#1E3A9A"), Color("#9A1A2A"), Color("#1A6A3A") if victory else Color("#1A6A8A")]
	for i in 3:
		var cr := Rect2(cx - 282.0 + float(i) * 192.0, 286.0, 180.0, 84.0)
		NgeActionArt.draw_button_plate(self, cr, _col, false, false)
		draw_rect(Rect2(cr.position.x, cr.position.y, cr.size.x, cr.size.y), card_cols[i])
		draw_rect(Rect2(cr.position.x, cr.position.y, cr.size.x, 4.0), card_cols[i].lightened(0.35))
		draw_rect(Rect2(cr.position.x, cr.end.y - 4.0, cr.size.x, 4.0), card_cols[i].darkened(0.42))
		_px_text(Vector2(cr.position.x + cr.size.x * 0.5, cr.position.y + 10.0), labels[i], 2.5, accent, 1, outline, 1)
		if i == 1:
			_px_text(Vector2(cr.position.x + cr.size.x * 0.5, cr.position.y + 36.0), score_val, 3.0, Color("#FFFFFF"), 1, outline, 1)
		else:
			_outline_text(cr.position.x + cr.size.x * 0.5, cr.position.y + 58.0, stats[i], _fit_size(stats[i], 24, 12, 156.0), Color("#FFFFFF"), outline, 2.2)
	var badge := "阿斗：已背负" if has_baby else "阿斗：未救"
	if has_sword:
		badge += "   ·   青釭剑：在手"
	_outline_text(cx, 404.0, badge, _fit_size(badge, 21, 14, 500.0), _col["baby"] if has_baby else _col["muted"], outline, 2.2)
	# restart button: gold/red bevel plate + pulse glow blocks + blinking PUSH START
	var pulse := 0.5 + 0.5 * sin(clock * 3.6)
	var rc := restart_rect.get_center()
	for i in 2:
		var pad := 8.0 + float(i) * 10.0 + pulse * 6.0
		draw_rect(Rect2(restart_rect.position.x - pad, restart_rect.position.y - pad, restart_rect.size.x + pad * 2.0, restart_rect.size.y + pad * 2.0), Color(accent, 0.10 + 0.08 * pulse), false)
	NgeActionArt.draw_button_plate(self, restart_rect, _col, true, true)
	_outline_text(rc.x, restart_rect.position.y + 50.0, button, 32, Color("#FFFFFF"), outline, 3.2)
	var blink_push := fposmod(clock, 0.8) < 0.55
	if blink_push:
		_px_text(Vector2(rc.x, restart_rect.position.y - 24.0), "PUSH START", 2.5, Color("#FFE45C"), 1, outline, 1)
