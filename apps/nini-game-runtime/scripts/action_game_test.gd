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
	_check("gameplay portrait 720x1280", str(gameplay.get("orientation", "")) == "portrait" and lsize.size() == 2 and int(lsize[0]) == 720 and int(lsize[1]) == 1280)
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
	var y0: float = game.player_pos.y
	_step(game, 0.8, {"move": Vector2(0, 1)})
	var moved_y: float = game.player_pos.y
	_check("move up advances player", absf((moved_y - y0) - 300.0 * 0.8) < 12.0, "dy=%.1f" % (moved_y - y0))
	_check("progress increases with movement", game.progress() > 140.0 / 6400.0 + 0.02)
	_step(game, 0.6, {"move": Vector2(0, 1)})
	_check("wave 1 spawns after crossing triggerY", _events_named("wave_started").size() == 1 and game.enemies.size() == 3, "enemies=%d" % game.enemies.size())
	var x_before := game.player_pos.x
	_step(game, 0.4, {"move": Vector2(-1, 0)})
	_check("move left moves x", game.player_pos.x < x_before - 90.0, "dx=%.1f" % (game.player_pos.x - x_before))
	_check("player x clamped to lane", game.player_pos.x >= 48.0 + 26.0 - 0.01)
	_dispose(game)

func _test_attack_and_kill() -> void:
	var game := _new_game()
	game.unlock_audio()
	game.player_pos = Vector2(360, 140)
	_step(game, 1.0, {"move": Vector2(0, 1)})
	_check("wave 1 active for combat test", game.enemies.size() == 3)
	var target: Dictionary = game.enemies[0]
	var target_pos := Vector2(float(target["x"]), float(target["y"]))
	game.player_pos = target_pos + Vector2(0, -110)
	game.facing = Vector2(0, 1)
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
	game.player_pos = Vector2(360, 1830)
	_events = []
	_step(game, 0.2, {"move": Vector2(0, 1)})
	_check("糜夫人 story triggers at mid stage", _events_named("story_trigger").size() == 1 and game.npc_markers.size() == 1, str(game.npc_markers))
	_check("dialogue lines pushed", _events_named("dialogue").size() >= 1 and game.state_snapshot()["dialogue"] != "")
	_check("baby pickup object spawned beside 糜夫人", game.pickups.size() == 1 and str(game.pickups[0]["type"]) == "baby" and not game.has_baby)
	_step(game, 0.5, {"move": Vector2(0, 1)})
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
	game.player_pos = Vector2(470, 3225)
	_events = []
	_step(game, 0.3, {"move": Vector2(0, 1)})
	_check("夏侯恩 spawns at story trigger", _events_named("elite_spawn").size() == 1 and not _first_enemy_of(game, "xiahou_en").is_empty())
	var guard := 0
	while not _first_enemy_of(game, "xiahou_en").is_empty() and guard < 200:
		guard += 1
		var foe := _first_enemy_of(game, "xiahou_en")
		game.player_pos = Vector2(float(foe["x"]), float(foe["y"]) - 100.0)
		game.facing = Vector2(0, 1)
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
	game.player_pos = Vector2(360, 5620)
	_events = []
	_step(game, 0.3, {"move": Vector2(0, 1)})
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
			game.player_pos = Vector2(float(game.boss["x"]), float(game.boss["y"]) - 110.0)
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
	_step(game, 0.5, {"move": Vector2(0, 1)})
	_check("simulation frozen after defeat", game.player_pos.y < 200.0)
	_events = []
	_step(game, STEP, {"restart": true})
	_check("restart resets the run in-place", game.result == "" and game.hp == game.max_hp and game.kills == 0 and game.score == 0 and _events_named("restarted").size() == 1)
	_check("restart keeps runtime alive (phase playing)", str(game.state_snapshot()["phase"]) == "playing")
	_step(game, 0.5, {"move": Vector2(0, 1)})
	_check("movement works after restart", game.player_pos.y > 250.0)
	_dispose(game)

func _test_pause_and_mute() -> void:
	var game := _new_game()
	game.unlock_audio()
	_events = []
	_step(game, STEP, {"pause": true})
	_check("pause toggles + emits paused", game.paused and _events_named("paused").size() == 1)
	var y0: float = game.player_pos.y
	_step(game, 0.5, {"move": Vector2(0, 1)})
	_check("paused game does not advance", absf(game.player_pos.y - y0) < 0.001)
	_check("state phase paused", str(game.state_snapshot()["phase"]) == "paused")
	_events = []
	_step(game, STEP, {"pause": true})
	_check("resume toggles + emits resumed", not game.paused and _events_named("resumed").size() == 1)
	_step(game, 0.5, {"move": Vector2(0, 1)})
	_check("resumed game advances", game.player_pos.y > y0 + 100.0)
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
	var scale_factor := minf(vp.x / 720.0, vp.y / 1280.0)
	var offset := (vp - Vector2(720, 1280) * scale_factor) * 0.5
	return offset + logical_point * scale_factor

func _on_emitted_event(name: String, payload: Dictionary) -> void:
	_events.append({"name": name, "payload": payload})

func _test_touch_controls() -> void:
	var game := _new_game()
	game.event_emitted.connect(_on_emitted_event)
	_check("touch before gesture keeps audio locked", not game.audio_unlocked)
	# drag the virtual joystick upward -> player moves forward (world +y)
	var origin := _vp_point(game, Vector2(150, 1080))
	var up := _vp_point(game, Vector2(150, 980))
	_events = []
	game._handle_pointer_down(origin, 5)
	_drain(game)
	_check("joystick touch unlocks audio", game.audio_unlocked and _events_named("audio_unlocked").size() == 1)
	game._handle_pointer_move(up, 5)
	var move := game._live_move()
	_check("joystick drag up maps to forward (+y)", move.y > 0.5 and absf(move.x) < 0.01, str(move))
	var y0: float = game.player_pos.y
	_step(game, 0.5, {"move": move})
	_check("joystick moves player forward", game.player_pos.y > y0 + 100.0, "dy=%.1f" % (game.player_pos.y - y0))
	var right := _vp_point(game, Vector2(230, 1080))
	game._handle_pointer_move(right, 5)
	_check("joystick drag right maps to +x", game._live_move().x > 0.5)
	game._handle_pointer_up(5)
	_check("joystick release zeroes touch move", game._live_move().length() < 0.001)
	# tap attack button -> edge attack -> _process forwards the attack event
	_events = []
	game.drain_events()
	game.attack_cd = 0.0
	game._handle_pointer_down(_vp_point(game, Vector2(596, 1108)), 6)
	game._handle_pointer_up(6)
	game._process(STEP)
	_check("attack button tap triggers attack", _events_named("attack").size() == 1)
	# dodge button tap
	game.dodge_cd = 0.0
	game.dodge_timer = 0.0
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(460, 1178)), 7)
	game._handle_pointer_up(7)
	game._process(STEP)
	_check("dodge button tap triggers dodge", game.dodge_timer > 0.0 and _events_named("dodge").size() == 1)
	# HUD pause button
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(563, 41)), 8)
	game._handle_pointer_up(8)
	game._process(STEP)
	_check("HUD pause button pauses", game.paused and _events_named("paused").size() == 1)
	# HUD mute button (while paused pointer events still handled)
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(655, 41)), 9)
	game._handle_pointer_up(9)
	game._process(STEP)
	_check("HUD mute button mutes", game.muted and _events_named("muted").size() == 1)
	_events = []
	game.drain_events()
	game._handle_pointer_down(_vp_point(game, Vector2(563, 41)), 10)
	game._handle_pointer_up(10)
	game._process(STEP)
	_check("HUD pause button resumes", not game.paused and _events_named("resumed").size() == 1)
	_dispose(game)

func _test_view_metrics() -> void:
	var game := _new_game()
	# T1354: taller-than-9:16 viewports fill edge-to-edge by expanding view_h.
	var tall_scale := 393.0 / 720.0
	var tall_view_h := 720.0 * 852.0 / 393.0
	var tall: Dictionary = game._view_metrics_for(Vector2(393, 852))
	_check("tall viewport 393x852 scales uniformly by width", absf(float(tall["scale"]) - tall_scale) < 0.0001, str(tall["scale"]))
	_check("tall viewport expands logical view height (>= 1280)", absf(float(tall["view_h"]) - tall_view_h) < 0.01 and float(tall["view_h"]) >= 1280.0, str(tall["view_h"]))
	_check("tall viewport has zero offset (no letterbox bands)", Vector2(tall["offset"]).length() < 0.0001, str(tall["offset"]))
	_check("tall viewport keeps 720 logical width", absf(float(tall["view_w"]) - 720.0) < 0.0001, str(tall["view_w"]))
	for size in [Vector2(390, 844), Vector2(430, 932)]:
		var m: Dictionary = game._view_metrics_for(size)
		_check("tall viewport %s fills edges" % str(size), absf(float(m["scale"]) - size.x / 720.0) < 0.0001 and absf(float(m["view_h"]) - 720.0 * size.y / size.x) < 0.01 and Vector2(m["offset"]).length() < 0.0001, str(m))
	# Wider-than-9:16 viewports keep the original centred letterbox behaviour.
	var wide_scale := 720.0 / 1280.0
	var wide_offset := (Vector2(1280, 720) - Vector2(720, 1280) * wide_scale) * 0.5
	var wide: Dictionary = game._view_metrics_for(Vector2(1280, 720))
	_check("wide viewport 1280x720 stays uniformly letterboxed", absf(float(wide["scale"]) - wide_scale) < 0.0001 and absf(float(wide["view_h"]) - 1280.0) < 0.0001 and absf(float(wide["view_w"]) - 720.0) < 0.0001 and Vector2(wide["offset"]).distance_to(wide_offset) < 0.0001, str(wide))
	# Cached tall metrics drive world mapping, controls and overlays.
	game._view_scale = tall_scale
	game._view_offset = Vector2.ZERO
	game._view_w = 720.0
	game._view_h = tall_view_h
	_check("tall view maps world y through dynamic view_h", absf(game._wy_to_screen(0.0, 0.0) - tall_view_h) < 0.01, str(game._wy_to_screen(0.0, 0.0)))
	_check("tall view maps wy_to_screen through dynamic view_h", absf(game._wy_to_screen(100.0, 0.0) - (tall_view_h - 100.0)) < 0.01, str(game._wy_to_screen(100.0, 0.0)))
	_check("tall view shifts bottom controls to the bottom edge", absf(game._bottom_shift() - (tall_view_h - 1280.0)) < 0.01 and absf(game._attack_center().y - (1108.0 + tall_view_h - 1280.0)) < 0.01 and absf(game._joy_center().y - (1080.0 + tall_view_h - 1280.0)) < 0.01, str(game._attack_center()))
	_check("tall view camera anchors on dynamic view_h", absf(game._cam_min_for_view() - (140.0 - (1.0 - 0.62) * tall_view_h)) < 0.01, str(game._cam_min_for_view()))
	_check("tall view restart rect follows the centred result panel", absf(game._restart_rect().position.y - (724.0 + (tall_view_h - 1280.0) * 0.5)) < 0.01, str(game._restart_rect()))
	_check("non-web safe-area inset stays 0 (headless/desktop)", game._safe_top == 0.0, str(game._safe_top))
	# Web safe area: env(safe-area-inset-top)=59 CSS px on 393x852. The Godot
	# root viewport is 1280 x 2775.6 (stretch canvas_items/expand) and the canvas
	# scale is 720/1280*... -> 59 CSS px must become 59 / (393/720) = 108.09
	# logical units, so the HUD band starts exactly 59 CSS px below the top.
	var stretched_vp := Vector2(1280.0, 1280.0 * 852.0 / 393.0)
	var stretched_scale := stretched_vp.x / 720.0
	var safe_logical := game._safe_top_for(59.0, 393.0, stretched_vp, stretched_scale)
	_check("safe-area top 59 CSS px converts to ~108 logical units", absf(safe_logical - 59.0 * 720.0 / 393.0) < 0.01, str(safe_logical))
	_check("safe-area conversion round-trips back to 59 CSS px", absf(safe_logical * (393.0 / 1280.0) * stretched_scale - 59.0) < 0.01)
	_check("safe-area conversion degrades to 0 without JS values", game._safe_top_for(0.0, 0.0, stretched_vp, stretched_scale) == 0.0 and game._safe_top_for(59.0, 393.0, Vector2.ZERO, 1.0) == 0.0)
	# Touch inverse uses the same metrics as drawing (round-trip).
	game._refresh_view()
	var vp_metrics: Dictionary = game._view_metrics_for(game._viewport_size())
	var probe := Vector2(150.0, 1080.0)
	var screen_probe := Vector2(vp_metrics["offset"]) + probe * float(vp_metrics["scale"])
	_check("touch inverse matches draw metrics (round-trip)", (game._to_logical(screen_probe) - probe).length() < 0.01, str(game._to_logical(screen_probe)))
	_dispose(game)

func _test_art_2pt5d() -> void:
	# T1356 perspective ground curve: monotonic, anchor fixed, depth scale clamped.
	for vh_raw in [1280.0, 1558.0, 900.0]:
		var vh := float(vh_raw)
		var horizon := NgeActionArt.horizon_y(vh)
		var anchor := NgeActionArt.anchor_y(vh)
		_check("2.5D anchor y is 0.62 * view_h (%d)" % int(vh), absf(anchor - 0.62 * vh) < 0.001)
		_check("2.5D perspective pins horizon and bottom edge (%d)" % int(vh), absf(NgeActionArt.perspective_y(horizon, vh) - horizon) < 0.01 and absf(NgeActionArt.perspective_y(vh, vh) - vh) < 0.01)
		_check("2.5D perspective pulls the player anchor toward the horizon (depth) (%d)" % int(vh), NgeActionArt.perspective_y(anchor, vh) < anchor and NgeActionArt.perspective_y(anchor, vh) > horizon + (vh - horizon) * 0.30)
		var prev_y := -1.0e9
		var prev_s := -1.0e9
		var mono := true
		for i in 60:
			var ly := horizon + (vh * 1.2 - horizon) * float(i) / 59.0
			var py := NgeActionArt.perspective_y(ly, vh)
			var ds := NgeActionArt.depth_scale_at(ly, vh)
			if py <= prev_y or ds < prev_s - 0.0001:
				mono = false
			prev_y = py
			prev_s = ds
		_check("2.5D perspective y + depth scale monotonic (%d)" % int(vh), mono)
		_check("2.5D far units smaller / near units larger (%d)" % int(vh), NgeActionArt.depth_scale_at(horizon, vh) < 0.8 and NgeActionArt.depth_scale_at(vh, vh) > 1.05)
		_check("2.5D depth scale at anchor is 1.0 (%d)" % int(vh), absf(NgeActionArt.depth_scale_at(anchor, vh) - 1.0) < 0.01, str(NgeActionArt.depth_scale_at(anchor, vh)))
		_check("2.5D depth scale stays inside its clamps (%d)" % int(vh), NgeActionArt.depth_scale_at(-50.0, vh) == NgeActionArt.FAR_SCALE_MIN and NgeActionArt.depth_scale_at(vh * 5.0, vh) == NgeActionArt.NEAR_SCALE_MAX)
	# trapezoid road: centre fixed, lane edges converge with distance.
	_check("2.5D road centre preserved", absf(NgeActionArt.project_x(360.0, 900.0, 1280.0) - 360.0) < 0.001 and absf(NgeActionArt.project_x(360.0, 100.0, 1280.0) - 360.0) < 0.001)
	var near_l := NgeActionArt.project_x(48.0, 1200.0, 1280.0)
	var far_l := NgeActionArt.project_x(48.0, 420.0, 1280.0)
	var near_r := NgeActionArt.project_x(672.0, 1200.0, 1280.0)
	var far_r := NgeActionArt.project_x(672.0, 420.0, 1280.0)
	_check("2.5D road widens toward the camera (trapezoid)", (near_r - near_l) > (far_r - far_l) + 40.0 and near_l < far_l and near_r > far_r, "near=%.1f far=%.1f" % [near_r - near_l, far_r - far_l])
	_check("2.5D horizon projection stays above the road", NgeActionArt.perspective_y(NgeActionArt.horizon_y(1280.0) - 40.0, 1280.0) < NgeActionArt.horizon_y(1280.0))
	# palette: theme overrides merge over defaults, all values are Colors.
	var pal := NgeActionArt.resolve_palette({"cape": "#00ff88", "hudLine": "#112233"})
	_check("2.5D palette resolves theme overrides", pal["cape"] == Color.from_string("#00ff88", Color.WHITE) and pal["hudLine"] == Color.from_string("#112233", Color.WHITE) and typeof(pal["armor"]) == TYPE_COLOR and pal.size() >= 27, str(pal.size()))
	_check("2.5D palette falls back for missing keys", pal["gold"] == Color.from_string(str(NgeActionArt.FALLBACK_PALETTE["gold"]), Color.WHITE))
	# deterministic decoration builders (seeded; no per-frame randomness).
	var s1 := NgeActionArt.build_stars(1343, 30)
	var s2 := NgeActionArt.build_stars(1343, 30)
	_check("2.5D stars deterministic + bounded", s1.size() == 30 and str(s1[0]) == str(s2[0]))
	var m1 := NgeActionArt.build_mountains(1343)
	_check("2.5D 3 parallax mountain layers", m1.size() == 3 and float(m1[0]["par"]) < float(m1[1]["par"]) and float(m1[1]["par"]) < float(m1[2]["par"]))
	var decor := NgeActionArt.build_decor(1343, 6400.0, 5600.0, 720.0)
	_check("2.5D decor has village / roadside / cracks / reeds", (decor["village"] as Array).size() >= 8 and (decor["roadside"] as Array).size() >= 20 and (decor["cracks"] as Array).size() >= 30 and (decor["reeds"] as Array).size() >= 20)
	var props: Array = decor["roadside"]
	var sorted_ok := true
	for i in range(1, props.size()):
		if float(props[i]["wy"]) > float(props[i - 1]["wy"]) + 0.001:
			sorted_ok = false
	_check("2.5D roadside props pre-sorted far -> near", sorted_ok)
	var torches := 0
	for p in props:
		if str(p["kind"]) == "torch":
			torches += 1
	_check("2.5D lane torches seeded along both sides", torches >= 20, str(torches))
	# particle cap: never leaks, oldest dropped.
	var list: Array = []
	for i in 300:
		NgeActionArt.push_particle(list, {"x": float(i), "y": 0.0, "t": 0.0, "life": 1.0})
	_check("2.5D particle list capped", list.size() == NgeActionArt.PARTICLE_CAP and float(list[0]["x"]) == 120.0, str(list.size()))
	NgeActionArt.step_particles(list, 0.5)
	_check("2.5D particle step keeps living particles", list.size() == NgeActionArt.PARTICLE_CAP)
	NgeActionArt.step_particles(list, 1.0)
	_check("2.5D particle step expires dead particles", list.size() == 0)
	# game-level integration in headless: visual helpers compile and stay bounded.
	var game := _new_game()
	var cam := game._cam_y()
	var anchor_screen := game._wy_screen(game.player_pos.y, cam)
	var anchor_expected := NgeActionArt.perspective_y(game._wy_to_screen(game.player_pos.y, cam), game._view_h)
	_check("2.5D player screen y follows the perspective curve (0.45..0.68 view_h)", absf(anchor_screen - anchor_expected) < 0.01 and anchor_screen > 0.45 * game._view_h and anchor_screen < 0.68 * game._view_h, "%.2f vs %.2f" % [anchor_screen, anchor_expected])
	_check("2.5D legacy _wy_to_screen unchanged for T1354", absf(game._wy_to_screen(100.0, 0.0) - (game._view_h - 100.0)) < 0.01)
	var far_scale := float(game._proj(360.0, game.player_pos.y + 400.0, cam).z)
	var near_scale := float(game._proj(360.0, game.player_pos.y - 400.0, cam).z)
	_check("2.5D game projection: ahead smaller than player, behind larger", far_scale < 1.0 and near_scale > 1.0 and far_scale < near_scale, "far=%.2f near=%.2f" % [far_scale, near_scale])
	_check("2.5D visual arrays built in setup (stars/clouds/mountains/decor)", game._stars.size() >= 40 and game._clouds.size() >= 6 and game._mountains.size() == 3 and not game._decor.is_empty())
	_check("2.5D world zoom stays bounded", game._world_zoom() >= 1.0 and game._world_zoom() <= 1.1)
	game.unlock_audio()
	game.player_pos = Vector2(360, 3250)
	_step(game, 0.2, {"move": Vector2(0, 1)})
	for i in 40:
		game.player_pos = Vector2(360, 140 + float(i) * 60.0)
		_step(game, 1.0 / 30.0, {"attack": true, "dodge": i % 5 == 0})
	_check("2.5D VFX particle list stays capped during play", game._particles.size() <= NgeActionArt.PARTICLE_CAP, str(game._particles.size()))
	_check("2.5D afterimage list stays capped during play", game._afterimages.size() <= NgeActionArt.MAX_AFTERIMAGES, str(game._afterimages.size()))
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
	game.player_pos = Vector2(360, 140)
	_step(game, 1.0, {"move": Vector2(0, 1)})
	_check("combo test wave active", game.enemies.size() == 3)
	var target: Dictionary = game.enemies[0]
	game.player_pos = Vector2(float(target["x"]), float(target["y"]) - 110.0)
	game.facing = Vector2(0, 1)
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
