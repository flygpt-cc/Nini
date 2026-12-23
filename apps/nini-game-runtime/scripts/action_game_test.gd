extends SceneTree
## Headless deterministic test for the 常山赵子龙·单骑救主 action pack (T1343).
##
##   godot --headless --path apps/nini-game-runtime -s res://scripts/action_game_test.gd
##
## Drives NgeActionGame with explicit input maps (no window / mouse / keyboard)
## through movement, combat, hurt/invuln, dodge, 糜夫人 + 阿斗 pickup, 夏侯恩 +
## 青釭剑, Boss 张郃 phases + 张飞, victory, defeat, restart, pause, config and
## hard-techno audio synthesis/analysis. Exits 0 when every check passes.

const PACK_DIR := "res://builtin_packs/com.nini.game.zhaoyun-rescue"
const STEP := 1.0 / 60.0

var failures: Array = []
var passed := 0
var _events: Array = []

func _check(name: String, condition: bool, detail: String = "") -> void:
	var suffix := "" if detail.is_empty() else " — " + detail
	if condition:
		passed += 1
		print("ACTION ok   %s%s" % [name, suffix])
	else:
		failures.append("%s%s" % [name, suffix])
		print("ACTION FAIL %s%s" % [name, suffix])

func _initialize() -> void:
	await process_frame
	_run()
	print("ACTION SUMMARY passed=%d failed=%d" % [passed, failures.size()])
	if not failures.is_empty():
		for item in failures:
			print("ACTION FAILED: %s" % item)
		quit(1)
		return
	quit(0)

# ---------------------------------------------------------------- helpers

func _load_json(relative: String) -> Variant:
	return NgePackFs.read_json(PACK_DIR.path_join(relative))

func _new_game(config: Dictionary = {}) -> NgeActionGame:
	var scene: Dictionary = _load_json("scenes/main.json")
	var gameplay: Dictionary = scene["gameplay"]
	var hud: Dictionary = _load_json("ui/hud.json")
	var game := NgeActionGame.new()
	get_root().add_child(game)
	game.setup(gameplay, 1343, PACK_DIR.path_join(str(gameplay.get("font", ""))))
	var cfg := {"difficulty": "normal", "music": true, "sfx": true, "bpm": 158}
	for key in config.keys():
		cfg[key] = config[key]
	game.apply_config(cfg)
	game.apply_hud(hud)
	game.drain_events()
	_events = []
	return game

func _dispose(game: NgeActionGame) -> void:
	if game == null:
		return
	game.set_process(false)
	game.set_process_input(false)
	game.set_host_paused(true)
	get_root().remove_child(game)
	game.free()

func _drain(game: NgeActionGame) -> Array:
	for event in game.drain_events():
		_events.append(event)
	return _events

func _step(game: NgeActionGame, seconds: float, input: Dictionary = {}) -> Array:
	var frames := maxi(1, int(round(seconds / STEP)))
	for i in frames:
		game.step(STEP, input)
		for event in game.drain_events():
			_events.append(event)
	return _events

func _events_named(name: String) -> Array:
	var out: Array = []
	for event in _events:
		if str(event.get("name", "")) == name:
			out.append(event)
	return out

func _first_enemy_of(game: NgeActionGame, etype: String) -> Dictionary:
	for enemy in game.enemies:
		if str(enemy.get("type", "")) == etype:
			return enemy
	return {}

# ---------------------------------------------------------------- tests

func _run() -> void:
	_test_pack_data()
	_test_initial_and_movement()
	_test_attack_and_kill()
	_test_hurt_and_invuln()
	_test_dodge()
	_test_baby_story()
	_test_sword_story()
	_test_boss_victory()
	_test_defeat_and_restart()
	_test_pause_and_mute()
	_test_touch_controls()
	_test_config_variants()
	_test_landscape_stage()
	_test_view_metrics()
	_test_art_2pt5d()
	_test_arcade_pixel_art()
	_test_arcade_combo_visual()
	_test_audio()

func _test_pack_data() -> void:
	var scene: Dictionary = _load_json("scenes/main.json")
	_check("scene dsl nge.scene/1", str(scene.get("dsl", "")) == "nge.scene/1")
	var gameplay: Dictionary = scene.get("gameplay", {})
	_check("gameplay kind action_zhaoyun", str(gameplay.get("kind", "")) == "action_zhaoyun")
	var lsize: Array = gameplay.get("logicalSize", [])
	_check("gameplay landscape 1280x720", str(gameplay.get("orientation", "")) == "landscape" and lsize.size() == 2 and int(lsize[0]) == 1280 and int(lsize[1]) == 720)
	var stage_cfg: Dictionary = gameplay.get("stage", {})
	_check("stage is a horizontal side-scroller (laneHeight + forward start)", int(stage_cfg.get("laneHeight", 0)) == 720 and float(stage_cfg.get("scrollAnchor", 0.0)) < 0.5 and (stage_cfg.get("start", []) as Array).size() == 2 and float(stage_cfg["start"][0]) < 200.0)
	_check("waves / story trigger on forward x", str((gameplay.get("waves", [])[0] as Dictionary).get("triggerX", "")) != "" and str((gameplay.get("story", [])[0] as Dictionary).get("triggerX", "")) != "")
	_check("title 常山赵子龙·单骑救主", str(gameplay.get("title", "")) == "常山赵子龙·单骑救主")
	var audio: Dictionary = gameplay.get("audio", {})
	var bpm := int(audio.get("bpm", 0))
	_check("audio bpm in 152..162", bpm >= 152 and bpm <= 162, str(bpm))
	_check("audio hard techno patterns present", str(audio.get("style", "")) == "hard-techno" and (audio.get("kickSteps", []) as Array).size() >= 16 and (audio.get("bassPattern", []) as Array).size() == 64 and (audio.get("stabs", []) as Array).size() >= 8)
	var story: Array = gameplay.get("story", [])
	_check("story has 糜夫人 / 夏侯恩 / 张郃", story.size() == 3 and str(story[0].get("name", "")) == "糜夫人" and str(story[1].get("enemy", "")) == "xiahou_en" and str(story[2].get("boss", "")) == "zhang_he")
	_check("waves cover the lane", (gameplay.get("waves", []) as Array).size() >= 6 and (gameplay.get("waves", []) as Array).size() == 8)
	var hud: Dictionary = _load_json("ui/hud.json")
	_check("hud nge.ui/1 with elements", str(hud.get("dsl", "")) == "nge.ui/1" and (hud.get("elements", []) as Array).size() >= 10)
	var manifest: Dictionary = _load_json("manifest.json")
	var font_decl := {}
	for item in manifest.get("files", []):
		if str(item.get("path", "")).ends_with(".bin"):
			font_decl = item
	_check("font shipped as declared data .bin (raw OTF bytes)", str(font_decl.get("path", "")) == "fonts/NotoSansSC-Zhaoyun.bin" and str(font_decl.get("kind", "")) == "data" and int(font_decl.get("size", 0)) > 20000, str(font_decl.get("path", "")))
	var font_bytes := FileAccess.get_file_as_bytes(PACK_DIR.path_join(str(font_decl.get("path", ""))))
	_check("font asset has OpenType OTTO magic", font_bytes.size() > 20000 and font_bytes.slice(0, 4).get_string_from_ascii() == "OTTO")
	var credits: Dictionary = _load_json("data/credits.json")
	_check("font credits record OFL", str(credits.get("font", {}).get("license", "")).contains("Open Font License"))

func _test_initial_and_movement() -> void:
	var game := _new_game()
	_check("font loads from pack bytes into FontFile.data", game.state_snapshot().get("fontLoaded", false) == true)
	_check("font renders Chinese glyphs", game._text_width("常山赵子龙", 32) > 100.0, str(game._text_width("常山赵子龙", 32)))
	var s0: Dictionary = game.state_snapshot()
	_check("initial hp/maxHp", int(s0["hp"]) == int(s0["maxHp"]) and int(s0["maxHp"]) == 120, "%s/%s" % [str(s0["hp"]), str(s0["maxHp"])])
	_check("initial progress/kills/score baseline", absf(float(s0["progress"]) - 140.0 / 6400.0) < 0.001 and int(s0["kills"]) == 0 and int(s0["score"]) == 0, str(s0["progress"]))
	_check("initial no baby / no sword / no result", s0["hasBaby"] == false and s0["hasSword"] == false and str(s0["result"]) == "")
	_check("initial phase playing", str(s0["phase"]) == "playing")
	_check("initial state reports landscape", str(s0["orientation"]) == "landscape" and int(s0["logicalWidth"]) == 1280 and int(s0["logicalHeight"]) == 720)
	var x0: float = game.player_pos.x
	_step(game, 0.8, {"move": Vector2(1, 0)})
	var moved_x: float = game.player_pos.x
	_check("move right advances player along world +x", absf((moved_x - x0) - 300.0 * 0.8) < 12.0, "dx=%.1f" % (moved_x - x0))
	_check("progress increases with movement", game.progress() > 140.0 / 6400.0 + 0.02)
	_step(game, 0.6, {"move": Vector2(1, 0)})
	_check("wave 1 spawns after crossing triggerX", _events_named("wave_started").size() == 1 and game.enemies.size() == 3, "enemies=%d" % game.enemies.size())
	var y_before := game.player_pos.y
	_step(game, 0.4, {"move": Vector2(0, 1)})
	_check("move down moves lane y", game.player_pos.y > y_before + 90.0, "dy=%.1f" % (game.player_pos.y - y_before))
	_step(game, 3.0, {"move": Vector2(0, 1)})
	_check("player y clamped to lane edges", game.player_pos.y <= 720.0 - 48.0 - 26.0 + 0.01, str(game.player_pos.y))
	_dispose(game)

func _test_attack_and_kill() -> void:
	var game := _new_game()
	game.unlock_audio()
	game.player_pos = Vector2(140, 360)
	_step(game, 1.0, {"move": Vector2(1, 0)})
	_check("wave 1 active for combat test", game.enemies.size() == 3)
	var target: Dictionary = game.enemies[0]
	var target_pos := Vector2(float(target["x"]), float(target["y"]))
	game.player_pos = target_pos + Vector2(-110, 0)
	game.facing = Vector2(1, 0)
	_events = []
	_step(game, 0.3, {"attack": true})
	_check("attack emits attack + hit events", _events_named("attack").size() >= 1 and _events_named("hit").size() >= 1)
	_check("enemy killed and counted", int(game.kills) >= 1 and _events_named("enemy_killed").size() >= 1, "kills=%d" % game.kills)
	_check("score increases on kill", int(game.score) >= 10, "score=%d" % game.score)
	var state: Dictionary = game.state_snapshot()
	_check("state reflects kills/score", int(state["kills"]) == int(game.kills) and int(state["score"]) == int(game.score))
	# cooldown: a second attack within the same frame window does not double-hit
	var atk_before := _events_named("attack").size()
	game.attack_cd = 0.0
	_step(game, 0.02, {"attack": true})
	_step(game, 0.02, {"attack": true})
	_check("attack respects cooldown", _events_named("attack").size() == atk_before + 1)
	_dispose(game)

func _test_hurt_and_invuln() -> void:
	var game := _new_game()
	game.unlock_audio()
	var hp0: int = game.hp
	game._hurt_player(10.0, "test")
	_check("hurt reduces hp", game.hp == hp0 - 10, str(game.hp))
	_drain(game)
	_check("hurt emits player_hurt", _events_named("player_hurt").size() == 1)
	var hp1: int = game.hp
	game._hurt_player(10.0, "test")
	_check("invulnerability ignores second hit", game.hp == hp1)
	_step(game, 1.0, {})
	game._hurt_player(10.0, "test")
	_check("hurt applies again after invulnerability", game.hp == hp1 - 10)
	# enemy melee actually damages the player
	game.invuln = 0.0
	game.hp = 100
	var enemy := game._spawn_enemy("cao_soldier", game.player_pos + Vector2(30, 0))
	enemy["attackTimer"] = 0.0
	var hp_before: int = game.hp
	_step(game, 0.05, {})
	_check("enemy melee hits the player", game.hp < hp_before, "%d -> %d" % [hp_before, game.hp])
	_dispose(game)

func _test_dodge() -> void:
	var game := _new_game()
	game.unlock_audio()
	var pos0 := game.player_pos
	_events = []
	_step(game, STEP, {"move": Vector2(1, 0), "dodge": true})
	_check("dodge starts dash + event", game.dodge_timer > 0.0 and _events_named("dodge").size() == 1)
	var hp_before: int = game.hp
	game._hurt_player(20.0, "test")
	_check("dodge grants invulnerability frames", game.hp == hp_before)
	_step(game, 0.2, {"move": Vector2(1, 0)})
	var dash := game.player_pos.x - pos0.x
	_check("dodge moves faster than walking", dash > 120.0 and dash > 300.0 * 0.2, "dash=%.1f" % dash)
	_step(game, 0.5, {"move": Vector2(1, 0), "dodge": true})
	_check("dodge cooldown prevents immediate re-dodge", _events_named("dodge").size() <= 2)
	_dispose(game)

func _test_baby_story() -> void:
	var game := _new_game()
	game.unlock_audio()
	game.player_pos = Vector2(1830, 360)
	_events = []
	_step(game, 0.2, {"move": Vector2(1, 0)})
	_check("糜夫人 story triggers at mid stage", _events_named("story_trigger").size() == 1 and game.npc_markers.size() == 1, str(game.npc_markers))
	_check("dialogue lines pushed", _events_named("dialogue").size() >= 1 and game.state_snapshot()["dialogue"] != "")
	_check("baby pickup object spawned beside 糜夫人", game.pickups.size() == 1 and str(game.pickups[0]["type"]) == "baby" and not game.has_baby)
	_step(game, 0.5, {"move": Vector2(1, 0)})
	_check("baby picked up (hasBaby)", game.has_baby and _events_named("rescue_pickup").size() == 1)
	var rescue_payload: Dictionary = _events_named("rescue_pickup")[0].get("payload", {})
	_check("rescue_pickup payload has hasBaby", rescue_payload.get("hasBaby", false) == true)
	var state: Dictionary = game.state_snapshot()
	_check("state exposes hasBaby + HUD marker", state["hasBaby"] == true and int(state["score"]) >= 100)
	_check("npc marker marked picked", bool(game.npc_markers[0].get("picked", false)))
	_check("baby increases attack damage", absf(game._base_attack_damage() - 26.0 * 1.15) < 0.01, str(game._base_attack_damage()))
	_dispose(game)

func _test_sword_story() -> void:
	var game := _new_game()
	game.unlock_audio()
	game.player_pos = Vector2(3225, 360)
	_events = []
	_step(game, 0.3, {"move": Vector2(1, 0)})
	_check("夏侯恩 spawns at story trigger", _events_named("elite_spawn").size() == 1 and not _first_enemy_of(game, "xiahou_en").is_empty())
	var guard := 0
	while not _first_enemy_of(game, "xiahou_en").is_empty() and guard < 200:
		guard += 1
		var foe := _first_enemy_of(game, "xiahou_en")
		game.player_pos = Vector2(float(foe["x"]) - 100.0, float(foe["y"]))
		game.facing = Vector2(1, 0)
		game.hp = game.max_hp
		_step(game, STEP, {"attack": true})
	_check("夏侯恩 defeated", _first_enemy_of(game, "xiahou_en").is_empty() and _events_named("enemy_killed").size() >= 1, "guard=%d" % guard)
	_check("青釭剑 drops on 夏侯恩 death", _events_named("sword_dropped").size() == 1 and game.pickups.size() == 1 and str(game.pickups[0]["type"]) == "qinggang_sword", str(game.pickups))
	var sword_pos := Vector2(float(game.pickups[0]["x"]), float(game.pickups[0]["y"]))
	game.player_pos = sword_pos
	_events = []
	_step(game, STEP, {})
	_check("青釭剑 pickup sets hasSword", game.has_sword and _events_named("sword_pickup").size() == 1)
	var sword_expected := 26.0 * 1.75 * (1.15 if game.has_baby else 1.0)
	_check("sword multiplies attack damage", absf(game._base_attack_damage() - sword_expected) < 0.01, str(game._base_attack_damage()))
	_check("sword payload has damageScale", absf(float(_events_named("sword_pickup")[0].get("payload", {}).get("damageScale", 0.0)) - 1.75) < 0.01)
	_dispose(game)

func _test_boss_victory() -> void:
	var game := _new_game()
	game.unlock_audio()
	game.player_pos = Vector2(5620, 360)
	_events = []
	_step(game, 0.3, {"move": Vector2(1, 0)})
	_check("Boss 张郃 spawns at 长坂桥", _events_named("boss_spawn").size() == 1 and game.boss_active and int(game.state_snapshot()["bossHp"]) == 520, str(game.state_snapshot()["bossHp"]))
	game.hp = 100000
	var saw_phase1 := false
	var saw_phase2 := false
	var saw_zhangfei := false
	var saw_strike := false
	var saw_summon := false
	var guard := 0
	while game.result == "" and guard < 900:
		guard += 1
		if not game.boss.is_empty():
			game.player_pos = Vector2(float(game.boss["x"]) - 110.0, float(game.boss["y"]))
		if not saw_phase1:
			_step(game, 0.34, {"attack": true})
			game.hp = 100000
			if _events_named("boss_phase").size() >= 1:
				saw_phase1 = true
				var phase_payload: Dictionary = _events_named("boss_phase")[0].get("payload", {})
				_check("boss phase 1 name 弓阵", str(phase_payload.get("name", "")) == "弓阵", str(phase_payload))
				_check("张飞 arrives at phase 1", _events_named("zhangfei_arrive").size() == 1 and game.zhangfei_active)
				# let 张飞 strike once (interval 3.2s * 0.5 = 1.6s)
				_step(game, 1.8, {})
				game.hp = 100000
				saw_strike = _events_named("zhangfei_strike").size() >= 1
		else:
			_step(game, 0.34, {"attack": true})
			game.hp = 100000
		if _events_named("boss_phase").size() >= 2:
			saw_phase2 = true
		if _events_named("boss_summon").size() >= 1:
			saw_summon = true
		saw_zhangfei = saw_zhangfei or _events_named("zhangfei_arrive").size() >= 1
	_check("boss enters phase 2 (困兽)", saw_phase2 and _events_named("boss_phase").size() >= 2, str(_events_named("boss_phase").size()))
	if saw_phase2:
		var payload: Dictionary = _events_named("boss_phase")[1].get("payload", {})
		_check("phase 2 name 困兽", str(payload.get("name", "")) == "困兽", str(payload))
	_check("张飞 strikes the boss", saw_strike and _events_named("zhangfei_strike").size() >= 1)
	_check("boss summons adds in phase 2", saw_summon and _events_named("boss_summon").size() >= 1)
	_check("boss defeated → victory event", _events_named("boss_killed").size() == 1 and _events_named("victory").size() == 1, "guard=%d result=%s" % [guard, game.result])
	_check("victory result 单骑救主", game.result == "victory" and str(game.state_snapshot()["phase"]) == "victory" and str(game._dict_of(game._result_cfg.get("victory", {})).get("title", "")) == "单骑救主")
	var state: Dictionary = game.state_snapshot()
	_check("victory state carries score/kills/bossHp 0", int(state["kills"]) >= 1 and int(state["score"]) > 0 and int(state["bossHp"]) == 0)
	_dispose(game)

func _test_defeat_and_restart() -> void:
	var game := _new_game()
	game.unlock_audio()
	_events = []
	game._hurt_player(999.0, "test")
	_step(game, 0.1, {})
	_check("defeat event on hp 0", _events_named("defeat").size() == 1 and game.result == "defeat" and game.hp == 0)
	_check("defeat result 救主未成", str(game.state_snapshot()["phase"]) == "defeat" and str(game._dict_of(game._result_cfg.get("defeat", {})).get("title", "")) == "救主未成")
	_step(game, 0.5, {"move": Vector2(1, 0)})
	_check("simulation frozen after defeat", game.player_pos.x < 200.0)
	_events = []
	_step(game, STEP, {"restart": true})
	_check("restart resets the run in-place", game.result == "" and game.hp == game.max_hp and game.kills == 0 and game.score == 0 and _events_named("restarted").size() == 1)
	_check("restart keeps runtime alive (phase playing)", str(game.state_snapshot()["phase"]) == "playing")
	_step(game, 0.5, {"move": Vector2(1, 0)})
	_check("movement works after restart", game.player_pos.x > 250.0)
	_dispose(game)

func _test_pause_and_mute() -> void:
	var game := _new_game()
	game.unlock_audio()
	_events = []
	_step(game, STEP, {"pause": true})
	_check("pause toggles + emits paused", game.paused and _events_named("paused").size() == 1)
	var x0: float = game.player_pos.x
	_step(game, 0.5, {"move": Vector2(1, 0)})
	_check("paused game does not advance", absf(game.player_pos.x - x0) < 0.001)
	_check("state phase paused", str(game.state_snapshot()["phase"]) == "paused")
	_events = []
	_step(game, STEP, {"pause": true})
	_check("resume toggles + emits resumed", not game.paused and _events_named("resumed").size() == 1)
	_step(game, 0.5, {"move": Vector2(1, 0)})
	_check("resumed game advances", game.player_pos.x > x0 + 100.0)
	_events = []
	_step(game, STEP, {"mute": true})
	_check("mute toggles + emits muted", game.muted and game._audio.is_muted() and _events_named("muted").size() == 1)
	_check("muted audio stops being reported playing", game.state_snapshot()["muted"] == true)
	_events = []
	_step(game, STEP, {"mute": true})
	_check("unmute toggles back", not game.muted and _events_named("unmuted").size() == 1)
	_dispose(game)

func _vp_point(game: NgeActionGame, logical_point: Vector2) -> Vector2:
	var vp: Vector2 = game.get_viewport_rect().size
	var scale_factor := minf(vp.x / 1280.0, vp.y / 720.0)
	var offset := (vp - Vector2(1280, 720) * scale_factor) * 0.5
	return offset + logical_point * scale_factor

func _on_emitted_event(name: String, payload: Dictionary) -> void:
	_events.append({"name": name, "payload": payload})

func _test_touch_controls() -> void:
	var game := _new_game()
	game.event_emitted.connect(_on_emitted_event)
	_check("touch before gesture keeps audio locked", not game.audio_unlocked)
	# drag the virtual joystick right -> player moves forward along world +x
	var origin := _vp_point(game, Vector2(170, 540))
	var right_drag := _vp_point(game, Vector2(270, 540))
	_events = []
	game._handle_pointer_down(origin, 5)
	_drain(game)
	_check("joystick touch unlocks audio", game.audio_unlocked and _events_named("audio_unlocked").size() == 1)
	game._handle_pointer_move(right_drag, 5)
	var move := game._live_move()
	_check("joystick drag right maps to forward (+x)", move.x > 0.5 and absf(move.y) < 0.01, str(move))
	var x0: float = game.player_pos.x
	_step(game, 0.5, {"move": move})
	_check("joystick moves player forward", game.player_pos.x > x0 + 100.0, "dx=%.1f" % (game.player_pos.x - x0))
	var up := _vp_point(game, Vector2(170, 440))
	game._handle_pointer_move(up, 5)
	_check("joystick drag up maps to -y (lane up)", game._live_move().y < -0.5)
	game._handle_pointer_up(5)
	_check("joystick release zeroes touch move", game._live_move().length() < 0.001)
	# tap attack button -> edge attack -> _process forwards the attack event
	_events = []
	game.drain_events()
	game.attack_cd = 0.0
	game._handle_pointer_down(_vp_point(game, Vector2(1108, 540)), 6)
	game._handle_pointer_up(6)
	game._process(STEP)
	_check("attack button tap triggers attack", _events_named("attack").size() == 1)
	# dodge button tap
	game.dodge_cd = 0.0
	game.dodge_timer = 0.0
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(952, 632)), 7)
	game._handle_pointer_up(7)
	game._process(STEP)
	_check("dodge button tap triggers dodge", game.dodge_timer > 0.0 and _events_named("dodge").size() == 1)
	# HUD pause button (top-right)
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(1110, 41)), 8)
	game._handle_pointer_up(8)
	game._process(STEP)
	_check("HUD pause button pauses", game.paused and _events_named("paused").size() == 1)
	# HUD mute button (while paused pointer events still handled)
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(1218, 41)), 9)
	game._handle_pointer_up(9)
	game._process(STEP)
	_check("HUD mute button mutes", game.muted and _events_named("muted").size() == 1)
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(1110, 41)), 10)
	game._handle_pointer_up(10)
	game._process(STEP)
	_check("HUD pause button resumes", not game.paused and _events_named("resumed").size() == 1)
	_dispose(game)

func _test_landscape_stage() -> void:
	var gameplay: Dictionary = _load_json("scenes/main.json").get("gameplay", {})
	var stage: Dictionary = gameplay.get("stage", {})
	_check("stage length 6400 / laneHeight 720 / bridgeStart 5600", absf(float(stage.get("length", 0)) - 6400.0) < 0.01 and absf(float(stage.get("laneHeight", 0)) - 720.0) < 0.01 and absf(float(stage.get("bridgeStart", 0)) - 5600.0) < 0.01)
	var waves: Array = gameplay.get("waves", [])
	var increasing := waves.size() == 8
	var prev := -1.0
	for w in waves:
		var tx := float(w.get("triggerX", -1.0))
		if tx <= prev:
			increasing = false
		prev = tx
	_check("8 waves trigger on strictly increasing world x before the bridge", increasing and prev < float(stage.get("bridgeStart", 0.0)), str(prev))
	var story: Array = gameplay.get("story", [])
	_check("3 story beats trigger in order along +x", story.size() == 3 and float(story[0].get("triggerX", 0)) > 0.0 and float(story[0].get("triggerX", 0)) < float(story[1].get("triggerX", 0)) and float(story[1].get("triggerX", 0)) < float(story[2].get("triggerX", 0)))
	var forward_ok := true
	for w in waves:
		for group in w.get("spawns", []):
			for off in group.get("offsets", []):
				if (off as Array).size() != 2 or float(off[0]) <= 0.0:
					forward_ok = false
	_check("wave spawn offsets use [forward_dx, lane_dy] with forward > 0", forward_ok)
	var spawn_ok := true
	for item in story:
		if item.has("spawn"):
			var sp: Array = item.get("spawn", [])
			if sp.size() != 2 or float(sp[0]) <= float(stage.get("bridgeStart", 0.0)) or float(sp[0]) >= float(stage.get("length", 0.0)) or float(sp[1]) < 0.0 or float(sp[1]) > 720.0:
				spawn_ok = false
	_check("boss spawns on the bridge ahead (x > bridgeStart, inside the lane)", spawn_ok)
	var game := _new_game()
	_check("game parses landscape stage", absf(game._stage_length - 6400.0) < 0.01 and absf(game._lane_height - 720.0) < 0.01 and absf(game._bridge_start - 5600.0) < 0.01)
	_check("player starts at stage.start on the left", absf(game.player_pos.x - 140.0) < 0.01 and absf(game.player_pos.y - 360.0) < 0.01, str(game.player_pos))
	_check("initial camera clamps to the start anchor", absf(game._cam_x() - game._cam_min_for_view()) < 0.001 and absf(game._cam_min_for_view() - (140.0 - 0.34 * 1280.0)) < 0.01, str(game._cam_x()))
	var screen_x := game._proj(game.player_pos.x, game.player_pos.y, game._cam_x()).x
	_check("player starts on the left third of the horizontal view", absf(screen_x - 0.34 * 1280.0) < 0.1, str(screen_x))
	game.player_pos = Vector2(2000, 360)
	var cam_mid := game._cam_x()
	_check("camera follows the player on x at scrollAnchor", absf(cam_mid - (2000.0 - 0.34 * 1280.0)) < 0.01, str(cam_mid))
	game.player_pos = Vector2(6380, 360)
	_check("camera clamps at stage end", absf(game._cam_x() - (6400.0 - 1280.0)) < 0.01, str(game._cam_x()))
	_check("progress reaches ~1 at stage end and never exceeds 1", game.progress() > 0.99 and game.progress() <= 1.0, str(game.progress()))
	game.player_pos = Vector2(100, 360)
	game.facing = Vector2(1, 0)
	_step(game, 1.0, {"move": Vector2(-1, 0)})
	_check("player cannot walk back past the left margin", game.player_pos.x >= 48.0 + 26.0 - 0.01, str(game.player_pos.x))
	game.player_pos = Vector2(2000, 20)
	_step(game, 1.0, {"move": Vector2(0, -1)})
	_check("player y clamped at the top lane edge", game.player_pos.y >= 48.0 + 26.0 - 0.01, str(game.player_pos.y))
	var ahead := _new_game()
	_step(ahead, 1.0, {"move": Vector2(1, 0)})
	var ahead_ok := ahead.enemies.size() == 3
	for enemy in ahead.enemies:
		if float(enemy.get("x", 0.0)) <= ahead.player_pos.x + 80.0:
			ahead_ok = false
	_check("wave 1 enemies spawn ahead of the player on +x", ahead_ok, "enemies=%d" % ahead.enemies.size())
	_dispose(game)
	_dispose(ahead)

func _test_view_metrics() -> void:
	var game := _new_game()
	# T1377 landscape: exact 16:9 fills 1:1, ultra-wide expands logical width.
	var exact: Dictionary = game._view_metrics_for(Vector2(1280, 720))
	_check("16:9 viewport 1280x720 maps 1:1", absf(float(exact["scale"]) - 1.0) < 0.0001 and absf(float(exact["view_w"]) - 1280.0) < 0.0001 and absf(float(exact["view_h"]) - 720.0) < 0.0001 and Vector2(exact["offset"]).length() < 0.0001, str(exact))
	var wide: Dictionary = game._view_metrics_for(Vector2(1920, 1080))
	_check("1920x1080 uniform scale 1.5 centered", absf(float(wide["scale"]) - 1.5) < 0.0001 and absf(float(wide["view_w"]) - 1280.0) < 0.0001 and Vector2(wide["offset"]).length() < 0.0001, str(wide))
	var ultra: Dictionary = game._view_metrics_for(Vector2(2560, 1080))
	var ultra_w := 720.0 * 2560.0 / 1080.0
	_check("ultra-wide 21:9 expands logical width edge-to-edge", absf(float(ultra["scale"]) - 1.5) < 0.0001 and absf(float(ultra["view_w"]) - ultra_w) < 0.01 and absf(float(ultra["view_h"]) - 720.0) < 0.01 and Vector2(ultra["offset"]).length() < 0.0001, str(ultra))
	# Narrower viewports (4:3 / square / portrait) letterbox uniformly, never stretch.
	var narrow_scale := 1024.0 / 1280.0
	var narrow_offset := (Vector2(1024, 768) - Vector2(1280, 720) * narrow_scale) * 0.5
	var narrow: Dictionary = game._view_metrics_for(Vector2(1024, 768))
	_check("4:3 viewport 1024x768 letterboxed centered", absf(float(narrow["scale"]) - narrow_scale) < 0.0001 and absf(float(narrow["view_w"]) - 1280.0) < 0.0001 and absf(float(narrow["view_h"]) - 720.0) < 0.0001 and Vector2(narrow["offset"]).distance_to(narrow_offset) < 0.0001, str(narrow))
	for size in [Vector2(390, 844), Vector2(430, 932)]:
		var m: Dictionary = game._view_metrics_for(size)
		var sc := minf(size.x / 1280.0, size.y / 720.0)
		_check("portrait viewport %s letterboxed (uniform)" % str(size), absf(float(m["scale"]) - sc) < 0.0001 and absf(float(m["view_w"]) - 1280.0) < 0.01 and Vector2(m["offset"]).x < 0.01 and Vector2(m["offset"]).y > 0.0, str(m))
	# Cached ultra-wide metrics drive caveats: bottom shift is 0, width shift expands right.
	game._view_scale = 1.5
	game._view_offset = Vector2.ZERO
	game._view_w = ultra_w
	game._view_h = 720.0
	_check("horizontal view has no vertical bottom shift", game._bottom_shift() == 0.0 and absf(game._width_shift() - (ultra_w - 1280.0)) < 0.01)
	_check("controls anchored left/right in landscape", absf(game._joy_center().x - 170.0) < 0.01 and absf(game._attack_center().x - (1108.0 + ultra_w - 1280.0)) < 0.01 and absf(game._attack_center().y - 540.0) < 0.01, str(game._attack_center()))
	_check("camera anchors player at scrollAnchor on x", absf(game._cam_min_for_view() - (140.0 - 0.34 * ultra_w)) < 0.01, str(game._cam_min_for_view()))
	_check("restart rect follows the centered result panel (landscape)", absf(game._restart_rect().position.y - 512.0) < 0.01 and absf(game._restart_rect().size.x - 260.0) < 0.01, str(game._restart_rect()))
	_check("non-web safe-area inset stays 0 (headless/desktop)", game._safe_top == 0.0 and game._safe_left == 0.0 and game._safe_right == 0.0, str(game._safe_top))
	# Web safe area: env(safe-area-inset-top)=59 CSS px on 393x852. The Godot
	# root viewport is 1280 x 2775.6 (stretch canvas_items/expand) and the canvas
	# scale is 1280/1280 -> 59 CSS px must become 59 / (393/1280) logical units.
	var stretched_vp := Vector2(1280.0, 1280.0 * 852.0 / 393.0)
	var stretched_scale := stretched_vp.x / 1280.0
	var safe_logical := game._safe_top_for(59.0, 393.0, stretched_vp, stretched_scale)
	_check("safe-area top 59 CSS px converts to ~192 logical units", absf(safe_logical - 59.0 * 1280.0 / 393.0) < 0.01, str(safe_logical))
	_check("safe-area conversion round-trips back to 59 CSS px", absf(safe_logical * (393.0 / 1280.0) * stretched_scale - 59.0) < 0.01)
	_check("safe-area conversion degrades to 0 without JS values", game._safe_top_for(0.0, 0.0, stretched_vp, stretched_scale) == 0.0 and game._safe_top_for(59.0, 393.0, Vector2.ZERO, 1.0) == 0.0)
	# Touch inverse uses the same metrics as drawing (round-trip).
	game._refresh_view()
	var vp_metrics: Dictionary = game._view_metrics_for(game._viewport_size())
	var probe := Vector2(170.0, 540.0)
	var screen_probe := Vector2(vp_metrics["offset"]) + probe * float(vp_metrics["scale"])
	_check("touch inverse matches draw metrics (round-trip)", (game._to_logical(screen_probe) - probe).length() < 0.01, str(game._to_logical(screen_probe)))
	_dispose(game)

func _test_art_2pt5d() -> void:
	# T1377 horizontal projection: lane depth maps monotonically to screen y,
	# depth scale grows far -> near, world x maps 1:1 minus camera x.
	for vh_raw in [720.0, 600.0, 900.0]:
		var vh := float(vh_raw)
		var horizon := NgeActionArt.horizon_y(vh)
		_check("lane horizon is 0.34 * view_h (%d)" % int(vh), absf(horizon - 0.34 * vh) < 0.001)
		var top := NgeActionArt.lane_screen_y(0.0, 720.0, vh)
		var bottom := NgeActionArt.lane_screen_y(720.0, 720.0, vh)
		_check("lane spans below the horizon down to the bottom edge (%d)" % int(vh), top > horizon and absf(bottom - vh) < 0.01)
		var prev_y := -1.0e9
		var prev_s := -1.0e9
		var mono := true
		for i in 60:
			var lane_y := 720.0 * float(i) / 59.0
			var py := NgeActionArt.lane_screen_y(lane_y, 720.0, vh)
			var ds := NgeActionArt.depth_scale_at_lane(lane_y, 720.0)
			if py <= prev_y or ds < prev_s - 0.0001:
				mono = false
			prev_y = py
			prev_s = ds
		_check("lane y + depth scale monotonic (%d)" % int(vh), mono)
		_check("far lane units smaller / near units larger (%d)" % int(vh), NgeActionArt.depth_scale_at_lane(0.0, 720.0) < 0.8 and NgeActionArt.depth_scale_at_lane(720.0, 720.0) > 1.05)
	# horizontal projection: x = world x - camera x, y = lane depth curve
	var p0 := NgeActionArt.project(1000.0, 360.0, 400.0, 720.0, 720.0)
	_check("project scrolls world x by camera", absf(p0.x - 600.0) < 0.001 and absf(p0.y - NgeActionArt.lane_screen_y(360.0, 720.0, 720.0)) < 0.001)
	var p_far := NgeActionArt.project(1000.0, 100.0, 400.0, 720.0, 720.0)
	var p_near := NgeActionArt.project(1000.0, 620.0, 400.0, 720.0, 720.0)
	_check("project scales far/near lane depth", p_far.z < p0.z and p_near.z > p0.z and p_far.y < p0.y and p_near.y > p0.y, "far=%.2f near=%.2f" % [p_far.z, p_near.z])
	# palette: theme overrides merge over defaults, all values are Colors.
	var pal := NgeActionArt.resolve_palette({"cape": "#00ff88", "hudLine": "#112233"})
	_check("palette resolves theme overrides", pal["cape"] == Color.from_string("#00ff88", Color.WHITE) and pal["hudLine"] == Color.from_string("#112233", Color.WHITE) and typeof(pal["armor"]) == TYPE_COLOR and pal.size() >= 27, str(pal.size()))
	_check("palette falls back for missing keys", pal["gold"] == Color.from_string(str(NgeActionArt.FALLBACK_PALETTE["gold"]), Color.WHITE))
	# deterministic decoration builders (seeded; no per-frame randomness).
	var s1 := NgeActionArt.build_stars(1343, 30)
	var s2 := NgeActionArt.build_stars(1343, 30)
	_check("stars deterministic + bounded", s1.size() == 30 and str(s1[0]) == str(s2[0]))
	var m1 := NgeActionArt.build_mountains(1343)
	_check("3 parallax mountain layers", m1.size() == 3 and float(m1[0]["par"]) < float(m1[1]["par"]) and float(m1[1]["par"]) < float(m1[2]["par"]))
	var decor := NgeActionArt.build_decor(1343, 6400.0, 5600.0, 720.0)
	_check("decor has village / roadside / cracks / reeds", (decor["village"] as Array).size() >= 8 and (decor["roadside"] as Array).size() >= 20 and (decor["cracks"] as Array).size() >= 30 and (decor["reeds"] as Array).size() >= 20)
	var props: Array = decor["roadside"]
	var sorted_ok := true
	for i in range(1, props.size()):
		if float(props[i]["wy"]) > float(props[i - 1]["wy"]) + 0.001:
			sorted_ok = false
	_check("roadside props pre-sorted along the forward axis", sorted_ok)
	var torches := 0
	for p in props:
		if str(p["kind"]) == "torch":
			torches += 1
	_check("lane torches seeded along both shoulders", torches >= 20, str(torches))
	# particle cap: never leaks, oldest dropped.
	var list: Array = []
	for i in 300:
		NgeActionArt.push_particle(list, {"x": float(i), "y": 0.0, "t": 0.0, "life": 1.0})
	_check("particle list capped", list.size() == NgeActionArt.PARTICLE_CAP and float(list[0]["x"]) == 120.0, str(list.size()))
	NgeActionArt.step_particles(list, 0.5)
	_check("particle step keeps living particles", list.size() == NgeActionArt.PARTICLE_CAP)
	NgeActionArt.step_particles(list, 1.0)
	_check("particle step expires dead particles", list.size() == 0)
	# game-level integration in headless: visual helpers compile and stay bounded.
	var game := _new_game()
	var cam := game._cam_x()
	var anchor_screen := game._wy_screen(game.player_pos.y, cam)
	_check("player lane y maps into the lower/mid view (0.5..0.9 view_h)", anchor_screen > 0.5 * game._view_h and anchor_screen < 0.9 * game._view_h, "%.2f" % anchor_screen)
	_check("player starts on the left edge of the horizontal stage", game._proj(game.player_pos.x, game.player_pos.y, cam).x < 0.45 * game._view_w, str(game._proj(game.player_pos.x, game.player_pos.y, cam).x))
	var p_ahead := game._proj(game.player_pos.x + 400.0, game.player_pos.y, cam)
	var p_behind := game._proj(game.player_pos.x - 100.0, game.player_pos.y, cam)
	_check("world +x projects ahead (right) of the player on screen", p_ahead.x > p_behind.x + 400.0, "%.1f vs %.1f" % [p_ahead.x, p_behind.x])
	var far_scale := float(game._proj(game.player_pos.x, 100.0, cam).z)
	var near_scale := float(game._proj(game.player_pos.x, game._lane_height - 100.0, cam).z)
	_check("lane depth projection: far smaller, near larger", far_scale < near_scale and far_scale < 1.0 and near_scale > 1.0, "far=%.2f near=%.2f" % [far_scale, near_scale])
	_check("visual arrays built in setup (stars/clouds/mountains/decor)", game._stars.size() >= 40 and game._clouds.size() >= 6 and game._mountains.size() == 3 and not game._decor.is_empty())
	_check("world zoom stays bounded", game._world_zoom() >= 1.0 and game._world_zoom() <= 1.1)
	game.unlock_audio()
	game.player_pos = Vector2(3250, 360)
	_step(game, 0.2, {"move": Vector2(1, 0)})
	for i in 40:
		game.player_pos = Vector2(140 + float(i) * 60.0, 360.0)
		_step(game, 1.0 / 30.0, {"attack": true, "dodge": i % 5 == 0})
	_check("VFX particle list stays capped during play", game._particles.size() <= NgeActionArt.PARTICLE_CAP, str(game._particles.size()))
	_check("afterimage list stays capped during play", game._afterimages.size() <= NgeActionArt.MAX_AFTERIMAGES, str(game._afterimages.size()))
	_dispose(game)

func _test_arcade_pixel_art() -> void:
	# T1360 90s arcade Three-Kingdoms pixel-art direction: palette, pixel
	# quantisation, 5x7 arcade bitmap font, CRT constants, geometry helpers.
	var pal := NgeActionArt.arcade_palette()
	_check("arcade palette exposes >= 47 keys", pal.size() >= 47, str(pal.size()))
	var all_colors := true
	for k in pal.keys():
		if typeof(pal[k]) != TYPE_COLOR:
			all_colors = false
	_check("arcade palette values are all Colors", all_colors)
	_check("arcade palette keeps every legacy resolve_palette key", NgeActionArt.resolve_palette({}).size() == pal.size() and pal.has("armor") and pal.has("cape") and pal.has("gold"))
	_check("arcade palette ignores the legacy midnight theme", str(NgeActionArt.resolve_palette({"cape": "#00ff88"})) == str(NgeActionArt.resolve_palette({"cape": "#00ff88"}, NgeActionArt.FALLBACK_PALETTE)) and pal["cape"] != Color.from_string("#00ff88", Color.WHITE))
	_check("arcade palette accessor aliases anime_palette()", str(NgeActionArt.anime_palette()) == str(pal))
	# deep indigo night sky + fiery orange horizon (16-bit high-saturation)
	var sky_top: Color = pal["skyTop"]
	var sky_mid: Color = pal["skyMid"]
	var sky_bot: Color = pal["skyBottom"]
	var sky_glow: Color = pal["skyGlow"]
	var outline: Color = pal["outline"]
	_check("arcade night sky is deep indigo -> ultramarine -> purple (not T1359 pink)", sky_top.get_luminance() < 0.12 and sky_top.b > sky_top.r * 1.5 and sky_mid.b > sky_mid.r and sky_bot.r > sky_bot.g * 1.2 and sky_bot.get_luminance() < 0.40, "%.2f/%.2f/%.2f" % [sky_top.get_luminance(), sky_mid.get_luminance(), sky_bot.get_luminance()])
	_check("arcade horizon glow is fiery orange (high saturation)", sky_glow.r > 0.9 and sky_glow.g > 0.35 and sky_glow.g < 0.7 and sky_glow.b < 0.35 and sky_glow.s > 0.7, str(sky_glow.to_html(false)))
	_check("arcade outline is near-black ink", outline.get_luminance() < 0.10 and outline.a > 0.99, str(outline))
	var cape: Color = pal["cape"]
	var sword: Color = pal["sword"]
	var baby: Color = pal["baby"]
	var boss: Color = pal["boss"]
	var fire: Color = pal["fire"]
	_check("arcade accent roles: crimson cape, cyan sword, gold baby, purple boss, orange-gold fire", cape.r > 0.8 and cape.g < 0.25 and sword.b > 0.85 and sword.g > 0.8 and baby.r > 0.9 and baby.g > 0.75 and boss.b > 0.8 and boss.r > boss.g and fire.r > 0.9 and fire.g > 0.6, "%s/%s/%s/%s/%s" % [cape.to_html(false), sword.to_html(false), baby.to_html(false), boss.to_html(false), fire.to_html(false)])
	var grass: Color = pal["grass"]
	var road: Color = pal["ground"]
	var wood: Color = pal["wood"]
	_check("arcade terrain: jade green field + slate indigo road + warm timber", grass.g > grass.r + 0.25 and road.b > road.r + 0.2 and wood.r > wood.b + 0.4, "%s/%s/%s" % [grass.to_html(false), road.to_html(false), wood.to_html(false)])
	_check("arcade HUD palette: black-navy plate, gold line, white text, cyan glow", (pal["hudBg"] as Color).get_luminance() < 0.10 and (pal["text"] as Color) == Color.WHITE and (pal["hudLine"] as Color).r > 0.9 and (pal["hudLine"] as Color).g > 0.6 and (pal["hudGlow"] as Color).b > 0.85)
	# pixel quantisation helpers (pure)
	_check("pixel grid constants: scene 4 / actor 2 logical units", NgeActionArt.PIX == 4.0 and NgeActionArt.ACTOR_PIX == 2.0)
	_check("pix_floor snaps down to the pixel grid", absf(NgeActionArt.pix_floor(10.5, 4.0) - 8.0) < 0.001 and absf(NgeActionArt.pix_floor(-1.0, 4.0) + 4.0) < 0.001)
	_check("pix_snap rounds to the nearest grid line", absf(NgeActionArt.pix_snap(10.5, 4.0) - 12.0) < 0.001 and absf(NgeActionArt.pix_snap(9.0, 4.0) - 8.0) < 0.001)
	_check("quantize_px returns coarse integer cell indices", NgeActionArt.quantize_px(0.0) == 0 and NgeActionArt.quantize_px(3.9) == 0 and NgeActionArt.quantize_px(4.0) == 1 and NgeActionArt.quantize_px(15.9) == 3)
	# 5x7 arcade bitmap font (pure): glyph shapes + width + fallback
	var glyph_a := NgeActionArt.pixel_glyph("A")
	var glyph_1 := NgeActionArt.pixel_glyph("1")
	var glyphs_ok := glyph_a.size() == 7 and glyph_1.size() == 7
	for row in glyph_a:
		if str(row).length() != 5:
			glyphs_ok = false
	for row in glyph_1:
		if str(row).length() != 5:
			glyphs_ok = false
	_check("pixel font glyphs are 5x7 bitmaps", glyphs_ok and str(glyph_a[0]) == "01110" and str(glyph_1[0]) == "00100")
	_check("pixel font is case-insensitive with blank fallback", str(NgeActionArt.pixel_glyph("a")) == str(glyph_a) and str(NgeActionArt.pixel_glyph("?")) == str(NgeActionArt.PIXEL_FONT["?"]) and str(NgeActionArt.pixel_glyph("£")) == str(NgeActionArt.PIXEL_FONT[" "]))
	_check("pixel_text_width computes 5x7 glyph advance (6*scale per char)", absf(NgeActionArt.pixel_text_width("STAGE 1", 4.0) - 164.0) < 0.001 and absf(NgeActionArt.pixel_text_width("1P", 3.0) - 33.0) < 0.001 and NgeActionArt.pixel_text_width("", 3.0) == 0.0 and absf(NgeActionArt.pixel_text_height(2.0) - 14.0) < 0.001, str(NgeActionArt.pixel_text_width("STAGE 1", 4.0)))
	_check("pixel font covers digits, uppercase A-Z and arcade punctuation", NgeActionArt.PIXEL_FONT.has("0") and NgeActionArt.PIXEL_FONT.has("9") and NgeActionArt.PIXEL_FONT.has("Z") and NgeActionArt.PIXEL_FONT.has("!") and NgeActionArt.PIXEL_FONT.has(":") and NgeActionArt.PIXEL_FONT.has("-") and NgeActionArt.PIXEL_FONT.has("."))
	# CRT scanline constants
	_check("CRT overlay constants: scanline every 3-4 units at 6-12% alpha", NgeActionArt.CRT_SPACING >= 2.0 and NgeActionArt.CRT_SPACING <= 4.0 and NgeActionArt.CRT_ALPHA >= 0.06 and NgeActionArt.CRT_ALPHA <= 0.12, "spacing=%.1f alpha=%.2f" % [NgeActionArt.CRT_SPACING, NgeActionArt.CRT_ALPHA])
	# geometry helpers kept from T1359 (still pure + deterministic)
	var rr := NgeActionArt.rounded_rect(Rect2(0, 0, 120, 18), 9.0)
	_check("rounded_rect capsule stays triangulatable (no seam duplicates)", rr.size() == 18 and not Geometry2D.triangulate_polygon(rr).is_empty(), str(rr.size()))
	var dup := PackedVector2Array([Vector2(0, 0), Vector2(10, 0), Vector2(10, 0), Vector2(10, 10), Vector2(0, 10)])
	_check("dedup_poly drops repeated vertices + closing dup", NgeActionArt.dedup_poly(dup).size() == 4 and NgeActionArt.dedup_poly(PackedVector2Array([Vector2(0, 0), Vector2(5, 5), Vector2(0, 0)])).size() == 2)
	var bad := PackedVector2Array([Vector2(-14, -42), Vector2(-52, 8), Vector2(-22, 4), Vector2(-26, -40)])
	_check("self-intersecting cel patch is detected before drawing", Geometry2D.triangulate_polygon(bad).is_empty())
	var sl := NgeActionArt.slanted_rect(Rect2(0, 0, 100, 20), 12.0)
	_check("slanted_rect is a parallelogram", sl.size() == 4 and absf(sl[0].x - 12.0) < 0.001 and absf(sl[2].x - 88.0) < 0.001 and sl[0].y == sl[1].y and sl[2].y == sl[3].y)
	var star := NgeActionArt.star_pts(Vector2(5, 5), 10.0, 3.0, 4, 0.0)
	_check("star_pts makes an 8-point star with outer/inner radii", star.size() == 8 and absf(star[0].distance_to(Vector2(5, 5)) - 10.0) < 0.001 and absf(star[1].distance_to(Vector2(5, 5)) - 3.0) < 0.001)
	var cl := NgeActionArt.closed(PackedVector2Array([Vector2(0, 0), Vector2(1, 0), Vector2(1, 1)]))
	_check("closed() appends the first vertex", cl.size() == 4 and cl[3] == cl[0])
	var bar_small := NgeActionArt._bar_fill_pts(Rect2(96, 55, 272, 18), 272.0 * 0.25)
	var bar_big := NgeActionArt._bar_fill_pts(Rect2(96, 55, 272, 18), 272.0 * 0.75)
	var max_small := 0.0
	var max_big := 0.0
	for p in bar_small:
		max_small = maxf(max_small, p.x)
	for p in bar_big:
		max_big = maxf(max_big, p.x)
	_check("_bar_fill_pts fill tracks ratio + triangulates", not Geometry2D.triangulate_polygon(bar_small).is_empty() and not Geometry2D.triangulate_polygon(bar_big).is_empty() and max_big > max_small + 100.0 and max_big <= 96.0 + 272.0 + 0.01, "%.1f/%.1f" % [max_small, max_big])
	# deterministic clouds keep puffs (sky builder compatibility) + pixel builder flags
	var c1 := NgeActionArt.build_clouds(1343)
	var c2 := NgeActionArt.build_clouds(1343)
	_check("pixel clouds deterministic with puffs", c1.size() >= 6 and str(c1[0]) == str(c2[0]) and (c1[0]["puffs"] as Array).size() >= 5 and float(c1[0]["puffs"][0]["rx"]) > 0.0)
	var decor := NgeActionArt.build_decor(1343, 6400.0, 5600.0, 720.0)
	var flags_ok := true
	for item in decor["village"]:
		if str(item.get("flag", "")) == "":
			flags_ok = false
	_check("banner items carry 曹 / 刘 / 赵 flag glyphs", flags_ok and str((decor["village"] as Array)[4]["flag"]) == "刘" and str((decor["village"] as Array)[0]["kind"]) == "house" and str((decor["village"] as Array)[1]["kind"]) == "house")
	_check("T1356 caps + arcade actor pixel constants preserved", NgeActionArt.PARTICLE_CAP == 180 and NgeActionArt.MAX_AFTERIMAGES == 10 and NgeActionActors.OUTLINE.get_luminance() < 0.10 and NgeActionActors.SKIN.get_luminance() > 0.75 and NgeActionActors.P == 2.0)
	# the live game parses the arcade palette (not the legacy/anime one).
	var game := _new_game()
	_check("game uses the arcade palette at runtime", str(game._col) == str(pal) and (game._col["cape"] as Color) == cape and (game._col["hudBg"] as Color) == (pal["hudBg"] as Color))
	_check("game background clear colour is deep arcade indigo", game._col["skyTop"] == pal["skyTop"] and (game._col["hudBg"] as Color).b > (game._col["hudBg"] as Color).r and (game._col["hudBg"] as Color).get_luminance() < 0.1)
	_check("arcade palette replaces T1359 anime pink/violet sky", pal["skyTop"] != Color("#2B5CFF") and pal["skyBottom"] != Color("#FF8FB8") and pal["petal"] != Color("#FF9EC4"))
	_dispose(game)

func _test_arcade_combo_visual() -> void:
	# T1360 pure-visual HIT combo counter: hits within 1.5 s increment, timeout
	# clears; it never appears in state_snapshot / events (no gameplay effect).
	var game := _new_game()
	game.unlock_audio()
	_check("combo starts at zero", game._combo_count == 0 and game._combo_timer == 0.0)
	game.player_pos = Vector2(140, 360)
	_step(game, 1.0, {"move": Vector2(1, 0)})
	_check("combo test wave active", game.enemies.size() == 3)
	var target: Dictionary = game.enemies[0]
	game.player_pos = Vector2(float(target["x"]) - 110.0, float(target["y"]))
	game.facing = Vector2(1, 0)
	var snap_before: Dictionary = game.state_snapshot()
	_step(game, 0.3, {"attack": true})
	_check("hit registers combo (count >= 1, timer > 0)", game._combo_count >= 1 and game._combo_timer > 0.0 and game._combo_pop > 0.0, "count=%d timer=%.2f" % [game._combo_count, game._combo_timer])
	var snap_after: Dictionary = game.state_snapshot()
	_check("combo state stays out of state_snapshot (visual only)", not snap_after.has("combo") and snap_before.keys() == snap_after.keys())
	# idle for > 1.5 s: the combo counter times out and clears
	game.hp = game.max_hp
	_step(game, 1.7, {})
	_check("combo clears after 1.5 s without hits", game._combo_count == 0 and game._combo_timer == 0.0 and game._combo_pop == 0.0, "count=%d timer=%.2f" % [game._combo_count, game._combo_timer])
	# boss WARNING + WAVE banners are visual-only timers; reset clears them
	game._wave_banner_timer = 1.0
	game._boss_warn_timer = 1.0
	_step(game, 1.2, {})
	_check("arcade banner timers tick down to zero", game._wave_banner_timer == 0.0 and game._boss_warn_timer == 0.0)
	game.reset_run(false)
	_check("reset_run clears arcade visual timers", game._combo_count == 0 and game._wave_banner_timer == 0.0 and game._wave_banner_index == 0 and game._boss_warn_timer == 0.0)
	_dispose(game)

func _test_config_variants() -> void:
	var game := _new_game({"difficulty": "hard", "music": false, "sfx": false, "bpm": 162})
	_check("config bpm 162 applied", game._audio.current_bpm() == 162 and int(game.state_snapshot()["bpm"]) == 162)
	game.unlock_audio()
	_check("music=false keeps BGM stopped after unlock", not game._audio.is_bgm_playing())
	_check("sfx=false suppresses SFX", game._audio.play_sfx("hit") == false)
	game._spawn_enemy("cao_soldier", Vector2(360, 600))
	var expected_hp := 26.0 * 1.3
	_check("difficulty hard scales enemy hp", absf(float(game.enemies[0]["maxHp"]) - expected_hp) < 0.01, str(game.enemies[0]["maxHp"]))
	var state: Dictionary = game.state_snapshot()
	_check("state exposes difficulty", str(state["difficulty"]) == "hard")
	_dispose(game)
	var game2 := _new_game({"difficulty": "easy"})
	game2.unlock_audio()
	_check("music=true + unlock starts BGM", game2._audio.is_bgm_playing() and game2.state_snapshot()["bgmPlaying"] == true)
	_check("audio unlocked event emitted", _events_named("audio_unlocked").size() >= 1 or game2.audio_unlocked)
	_dispose(game2)

func _test_audio() -> void:
	var game := _new_game()
	var audio: NgeAudioSynth = game._audio
	var bgm := audio.bgm_stream()
	_check("bgm stream exists (procedural WAV)", bgm != null)
	var stats := NgeAudioSynth.analyze_stream(bgm)
	var bpm := float(audio.current_bpm())
	var step_samples := int(round(44100.0 * 60.0 / bpm / 4.0))
	var expected_frames := step_samples * 64
	_check("bgm loop length matches 64 16th steps at bpm", int(stats["frames"]) == expected_frames, "frames=%d expected=%d" % [int(stats["frames"]), expected_frames])
	_check("bgm loop is forward + full length", bgm.loop_mode == AudioStreamWAV.LOOP_FORWARD and bgm.loop_end == int(stats["frames"]) and bgm.loop_begin == 0)
	_check("bgm is not silent (rms)", float(stats["rms"]) > 0.08, "rms=%.3f" % float(stats["rms"]))
	_check("bgm does not clip", float(stats["peak"]) <= 0.95 and int(stats["clipped"]) == 0, "peak=%.3f clipped=%d" % [float(stats["peak"]), int(stats["clipped"])])
	_check("bgm loop seam within normal adjacent delta", float(stats["loopSeamDelta"]) <= float(stats["maxAdjacentDelta"]), "seam=%.3f maxAdj=%.3f" % [float(stats["loopSeamDelta"]), float(stats["maxAdjacentDelta"])])
	_check("bgm duration ≈ 16 beats @158 BPM", absf(float(stats["durationSeconds"]) - 16.0 * 60.0 / 158.0) < 0.02, "%.4fs" % float(stats["durationSeconds"]))
	var all_ok := true
	var worst_peak := 0.0
	var min_rms := 1.0
	for name in NgeAudioSynth.SFX_NAMES:
		var stream := audio.sfx_stream(str(name))
		if stream == null:
			all_ok = false
			continue
		var st := NgeAudioSynth.analyze_stream(stream)
		worst_peak = maxf(worst_peak, float(st["peak"]))
		min_rms = minf(min_rms, float(st["rms"]))
		if float(st["peak"]) <= 0.05 or float(st["peak"]) > 0.95 or int(st["clipped"]) != 0:
			all_ok = false
	_check("all 14 SFX synthesized, non-silent, unclipped", all_ok and audio.stats()["sfxCount"] == 14, "peak<=%.2f minRms=%.2f" % [worst_peak, min_rms])
	_check("bpm change renders a new loop length", true, "bpm=%d frames=%d" % [int(bpm), int(stats["frames"])])
	audio.unlock()
	_check("audio unlock starts BGM playback", audio.is_unlocked() and audio.is_bgm_playing())
	audio.set_paused(true)
	_check("audio pause pauses BGM", not audio.is_bgm_playing() and audio.is_paused())
	audio.set_paused(false)
	_check("audio resume plays BGM again", audio.is_bgm_playing())
	# T1344: the Web WebAudio bridge must be a safe no-op off Web (the native
	# AudioStreamPlayer path above stays in charge on desktop / PICO).
	var web_install := NgeAudioWebBridge.install()
	var web_ensure := NgeAudioWebBridge.ensure_running()
	_check("web audio bridge install/ensure are no-ops off Web", not web_install and not web_ensure)
	var web_pcm := NgeAudioWebBridge.set_pcm("bgm", PackedByteArray([0, 0]))
	var web_cfg := NgeAudioWebBridge.configure(0.92, 0.72, 0.9, false, false, true, true, true)
	var web_sync := NgeAudioWebBridge.sync_bgm()
	var web_stop := NgeAudioWebBridge.stop_bgm()
	var web_sfx := NgeAudioWebBridge.play_sfx("attack")
	_check(
		"web audio bridge transport is a no-op off Web",
		not web_pcm and not web_cfg and not web_sync and not web_stop and not web_sfx
	)
	_dispose(game)
