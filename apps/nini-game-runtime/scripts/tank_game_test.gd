extends SceneTree
## Headless deterministic test for the Copper Bay 5v5 tank pack (T1373).
##
##   godot --headless --path apps/nini-game-runtime -s res://scripts/tank_game_test.gd
##
## Drives NgeTankGame with explicit input maps (no window / mouse / keyboard)
## through garage loadout selection, movement + wall/tank collision, firing /
## reload, hit / shield / kill / score, death + respawn, mine cooldown + arm +
## detonation + expiry, AI bots, pause/resume, victory/defeat/draw/timeout,
## restart + return to garage, config (difficulty/music/sfx), audio synthesis,
## touch + keyboard controls, view metrics, 3D visuals / camera and state/event
## output. Exits 0 when every check passes.

const PACK_DIR := "res://builtin_packs/com.nini.game.copper-bay"
const STEP := 1.0 / 60.0

var failures: Array = []
var passed := 0
var _events: Array = []

func _check(name: String, condition: bool, detail: String = "") -> void:
	var suffix := "" if detail.is_empty() else " — " + detail
	if condition:
		passed += 1
		print("TANK ok   %s%s" % [name, suffix])
	else:
		failures.append("%s%s" % [name, suffix])
		print("TANK FAIL %s%s" % [name, suffix])

func _initialize() -> void:
	await process_frame
	_run()
	print("TANK SUMMARY passed=%d failed=%d" % [passed, failures.size()])
	if not failures.is_empty():
		for item in failures:
			print("TANK FAILED: %s" % item)
		quit(1)
		return
	quit(0)

# ---------------------------------------------------------------- helpers

func _load_json(relative: String) -> Variant:
	return NgePackFs.read_json(PACK_DIR.path_join(relative))

func _new_game(config: Dictionary = {}, visuals: bool = false, allow_shadow: bool = false, platform: String = "desktop") -> NgeTankGame:
	var scene: Dictionary = _load_json("scenes/main.json")
	var gameplay: Dictionary = scene["gameplay"]
	var hud: Dictionary = _load_json("ui/hud.json")
	var game := NgeTankGame.new()
	get_root().add_child(game)
	game.setup(gameplay, 1373, platform, allow_shadow, visuals)
	var cfg := {"difficulty": "normal", "music": true, "sfx": true}
	for key in config.keys():
		cfg[key] = config[key]
	game.apply_config(cfg)
	game.apply_hud(hud)
	game.set_process(false)
	game.set_process_input(false)
	game.drain_events()
	_events = []
	return game

func _dispose(game: NgeTankGame) -> void:
	if game == null:
		return
	game.set_process(false)
	game.set_process_input(false)
	game.set_host_paused(true)
	get_root().remove_child(game)
	game.free()

func _drain(game: NgeTankGame) -> Array:
	for event in game.drain_events():
		_events.append(event)
	return _events

func _step(game: NgeTankGame, seconds: float, input: Dictionary = {}) -> Array:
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

func _deploy(game: NgeTankGame, input: Dictionary = {}) -> void:
	var data := {"deploy": true}
	for key in input.keys():
		data[key] = input[key]
	_step(game, STEP, data)

func _freeze_bots(game: NgeTankGame) -> void:
	for i in range(1, game.units.size()):
		game.units[i]["hp"] = 0.0
		game.units[i]["wait"] = 1.0e9

func _freeze_unit(u: Dictionary) -> void:
	u["think"] = 1.0e9
	u["target"] = -1
	u["way"] = null
	u["speed"] = 0.0

func _place(u: Dictionary, x: float, z: float, yaw: float = 0.0, aim: float = 0.0) -> void:
	u["x"] = x
	u["z"] = z
	u["yaw"] = yaw
	u["aim"] = aim
	u["speed"] = 0.0

func _revive_red(game: NgeTankGame, index: int, x: float, z: float, hp: float = 120.0) -> Dictionary:
	var u: Dictionary = game.units[index]
	u["hp"] = hp
	u["shield"] = 0.0
	u["wait"] = 0.0
	u["deaths"] = 0
	u["maxHp"] = maxf(float(u["maxHp"]), hp)
	_place(u, x, z, 0.0, 0.0)
	_freeze_unit(u)
	return u

func _vp_point(game: NgeTankGame, logical_point: Vector2) -> Vector2:
	var vp: Vector2 = game._viewport_size()
	var metrics: Dictionary = game._view_metrics_for(vp)
	return Vector2(metrics["offset"]) + logical_point * float(metrics["scale"])

func _on_emitted_event(name: String, payload: Dictionary) -> void:
	_events.append({"name": name, "payload": payload})

func _count_meshes(node: Node) -> int:
	var count := 0
	for child in node.get_children():
		if child is MeshInstance3D or child is MultiMeshInstance3D:
			count += 1
		count += _count_meshes(child)
	return count

# ---------------------------------------------------------------- tests

func _run() -> void:
	_test_pack_data()
	_test_garage_and_equip()
	_test_movement_and_collision()
	_test_fire_and_reload()
	_test_hit_shield_and_kill()
	_test_death_and_respawn()
	_test_mines()
	_test_ai_bots()
	_test_pause_and_resume()
	_test_result_variants_and_restart()
	_test_return_to_garage()
	_test_config_variants()
	_test_audio()
	_test_touch_and_keyboard()
	_test_view_metrics()
	_test_state_and_events()
	_test_visuals()

func _test_pack_data() -> void:
	var scene: Dictionary = _load_json("scenes/main.json")
	_check("scene dsl nge.scene/1", str(scene.get("dsl", "")) == "nge.scene/1")
	var gameplay: Dictionary = scene.get("gameplay", {})
	_check("gameplay kind action_tank", str(gameplay.get("kind", "")) == "action_tank")
	var lsize: Array = gameplay.get("logicalSize", [])
	_check("gameplay landscape 1280x720", str(gameplay.get("orientation", "")) == "landscape" and lsize.size() == 2 and int(lsize[0]) == 1280 and int(lsize[1]) == 720)
	_check("title COPPER BAY + subtitle", str(gameplay.get("title", "")) == "COPPER BAY" and str(gameplay.get("subtitle", "")).contains("5v5"))
	var chassis: Dictionary = gameplay.get("chassis", {})
	var guns: Dictionary = gameplay.get("guns", {})
	_check("two chassis: Kestrel Swift (155hp/11) + Bison Heavy (200hp/8)",
		chassis.has("kestrel") and chassis.has("bison")
		and float(chassis["kestrel"]["maxHp"]) == 155.0 and float(chassis["kestrel"]["top"]) == 11.0
		and float(chassis["bison"]["maxHp"]) == 200.0 and float(chassis["bison"]["top"]) == 8.0
		and float(chassis["bison"]["widthScale"]) == 1.15)
	_check("two guns: Atlas Impact (70/1.08) + Pulse Rapid (45/0.59)",
		guns.has("atlas") and guns.has("pulse")
		and float(guns["atlas"]["damage"]) == 70.0 and float(guns["atlas"]["cycle"]) == 1.08
		and float(guns["pulse"]["damage"]) == 45.0 and float(guns["pulse"]["cycle"]) == 0.59)
	var match_cfg: Dictionary = gameplay.get("match", {})
	_check("match rules: first to 30 / 180s / 6 ammo / 3.3s reload / 1.6s shield / 4s respawn",
		int(match_cfg.get("scoreLimit", 0)) == 30 and float(match_cfg.get("timeLimit", 0.0)) == 180.0
		and int(match_cfg.get("ammo", 0)) == 6 and float(match_cfg.get("reloadTime", 0.0)) == 3.3
		and float(match_cfg.get("shieldTime", 0.0)) == 1.6 and float(match_cfg.get("respawnTime", 0.0)) == 4.0)
	var mine_cfg: Dictionary = match_cfg.get("mine", {})
	_check("mine rules: 15s CD, 1s arm, 45s life, 125 dmg, 2.6 radius",
		float(mine_cfg.get("cooldown", 0.0)) == 15.0 and float(mine_cfg.get("armDelay", 0.0)) == 1.0
		and float(mine_cfg.get("lifetime", 0.0)) == 45.0 and float(mine_cfg.get("damage", 0.0)) == 125.0
		and float(mine_cfg.get("triggerRadius", 0.0)) == 2.6)
	var units_cfg: Dictionary = gameplay.get("units", {})
	_check("10 units: 5 blue + 5 red", (units_cfg.get("names", []) as Array).size() == 10 and int(units_cfg.get("teamSize", 0)) == 5 and str((units_cfg.get("names", []) as Array)[0]) == "You")
	var map_cfg: Dictionary = gameplay.get("map", {})
	var blocks: Array = map_cfg.get("blocks", [])
	_check("map has 22 layout blocks (6 houses + 16 walls)", blocks.size() == 22, str(blocks.size()))
	var houses := 0
	for b in blocks:
		if float(b.get("h", 0.0)) > 4.0:
			houses += 1
	_check("6 house blocks + 4 castle keeps", houses == 6 and (map_cfg.get("visual", {}).get("keepPositions", []) as Array).size() == 4)
	_check("theme palette + audio params in data", str(gameplay.get("theme", {}).get("blueTrim", "")) == "#63d7ff" and (gameplay.get("audio", {}).get("sounds", {}) as Dictionary).has("fire") and (gameplay.get("audio", {}).get("sounds", {}) as Dictionary).has("kill"))
	var hud: Dictionary = _load_json("ui/hud.json")
	var binds := {}
	for item in hud.get("elements", []):
		binds[str(item.get("bind", ""))] = true
	_check("hud nge.ui/1 with garage + HUD binds", str(hud.get("dsl", "")) == "nge.ui/1" and binds.has("title") and binds.has("deploy") and binds.has("fire") and binds.has("mine") and binds.has("resume") and binds.has("playAgain") and binds.has("returnGarage") and binds.has("victory") and binds.has("defeat") and binds.has("scoreLabel"))
	var manifest: Dictionary = _load_json("manifest.json")
	_check("manifest id/title/version + 3 platforms", str(manifest.get("id", "")) == "com.nini.game.copper-bay" and str(manifest.get("version", "")) == "1.0.0" and manifest.get("platforms", {}).has("pico") and manifest.get("platforms", {}).has("desktop") and manifest.get("platforms", {}).has("web"))
	var types := {}
	for file in manifest.get("files", []):
		types[str(file.get("kind", ""))] = true
	_check("pack is data only (scene/config/ui/data, no code kinds)", types.keys().size() == 4 and types.has("scene") and types.has("config") and types.has("ui") and types.has("data"))
	var credits: Dictionary = _load_json("data/credits.json")
	_check("credits record Avery/Copper Bay reference + no third-party assets", str(credits.get("reference", "")).contains("Avery") and str(credits.get("assets", "")).contains("无第三方"), str(credits.get("reference", "")))

func _test_garage_and_equip() -> void:
	var game := _new_game()
	var s0: Dictionary = game.state_snapshot()
	_check("starts in garage with default loadout", str(s0["phase"]) == "garage" and str(s0["chassis"]) == "kestrel" and str(s0["gun"]) == "atlas" and int(s0["unitCount"]) == 0)
	_check("garage state exposes chassis/gun names + limit", str(s0["chassisName"]) == "Kestrel · Swift" and str(s0["gunName"]) == "Atlas · Impact" and int(s0["scoreLimit"]) == 30)
	_step(game, STEP, {"chassis": "bison"})
	_check("select chassis bison updates state + equip event", str(game.selected_chassis) == "bison" and _events_named("equip").size() == 1)
	_step(game, STEP, {"chassis": "light"})
	_check("chassis alias 'light' maps to kestrel", str(game.selected_chassis) == "kestrel")
	_step(game, STEP, {"chassis": "heavy", "gun": "rapid"})
	_check("aliases heavy/rapid map to bison/pulse", str(game.selected_chassis) == "bison" and str(game.selected_gun) == "pulse")
	_step(game, STEP, {"gun": "power"})
	_check("gun alias power maps to atlas", str(game.selected_gun) == "atlas")
	# heavy chassis + atlas gun
	_step(game, STEP, {"gun": "atlas"})
	_deploy(game)
	var s1: Dictionary = game.state_snapshot()
	_check("deploy enters playing with 10 units (5 blue / 5 red)", str(s1["phase"]) == "playing" and int(s1["unitCount"]) == 10 and int(s1["blueAlive"]) == 5 and int(s1["redAlive"]) == 5)
	_check("heavy chassis gives 200 hp + top 8", int(s1["maxHp"]) == 200 and absf(float(game.units[0]["top"]) - 8.0) < 0.001)
	_check("atlas gun gives 70 dmg + 1.08 cycle", absf(float(game.units[0]["damage"]) - 70.0) < 0.001 and absf(float(game.units[0]["cycle"]) - 1.08) < 0.001)
	_check("spawn ammo 6 + shield 1.6 + full hp", int(s1["ammo"]) == 6 and absf(float(game.units[0]["shield"]) - 1.6) < 0.001 and int(s1["hp"]) == 200)
	_check("deploy emits match_started", _events_named("match_started").size() == 1)
	_dispose(game)
	# swift + pulse
	var game2 := _new_game()
	_step(game2, STEP, {"chassis": "kestrel", "gun": "pulse"})
	_deploy(game2)
	var s2: Dictionary = game2.state_snapshot()
	_check("swift chassis gives 155 hp + top 11", int(s2["maxHp"]) == 155 and absf(float(game2.units[0]["top"]) - 11.0) < 0.001)
	_check("pulse gun gives 45 dmg + 0.59 cycle", absf(float(game2.units[0]["damage"]) - 45.0) < 0.001 and absf(float(game2.units[0]["cycle"]) - 0.59) < 0.001)
	_check("bot baseline stats 120 hp / 42 dmg / 2.1 cycle / top 7", absf(float(game2.units[1]["maxHp"]) - 120.0) < 0.001 and absf(float(game2.units[1]["damage"]) - 42.0) < 0.001 and absf(float(game2.units[1]["cycle"]) - 2.1) < 0.001 and absf(float(game2.units[1]["top"]) - 7.0) < 0.001)
	_dispose(game2)

func _test_movement_and_collision() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	var p: Dictionary = game.units[0]
	_check("blue spawn at x=0 z=35 facing -z", absf(float(p["x"])) < 0.001 and absf(float(p["z"]) - 35.0) < 0.001 and absf(float(p["yaw"])) < 0.001)
	var z0 := float(p["z"])
	_step(game, 1.0, {"gas": 1.0})
	var moved := z0 - float(p["z"])
	_check("gas forward drives toward -z at ~top speed", moved > 7.0 and moved <= 11.0 + 0.2, "dz=%.2f speed=%.2f" % [moved, float(p["speed"])])
	_check("speed approaches top (11)", float(p["speed"]) > 9.0 and float(p["speed"]) <= 11.0 + 0.001, str(p["speed"]))
	var yaw0 := float(p["yaw"])
	_step(game, 0.5, {"steer": 1.0, "gas": 0.0})
	_check("steer turns yaw at 2 rad/s", absf((float(p["yaw"]) - yaw0) - 1.0) < 0.05, "dyaw=%.3f" % (float(p["yaw"]) - yaw0))
	_step(game, 0.5, {"gas": -1.0})
	_check("reverse drives backward", float(p["speed"]) < -1.0, str(p["speed"]))
	# wall collision: house block at (12, 16) is 11 wide x 14 deep -> left face at x=6.5
	_place(p, 2.0, 16.0, PI * 0.5, PI * 0.5)
	p["speed"] = 0.0
	_step(game, 2.0, {"gas": 1.0})
	_check("wall stops the tank (cannot enter solid block)", float(p["x"]) < 6.5 - 1.62 + 0.05 and not game._solid(float(p["x"]), float(p["z"]), 1.6), "x=%.2f" % float(p["x"]))
	_check("blocked tank loses speed", absf(float(p["speed"])) < 1.0, str(p["speed"]))
	# tank-tank collision: put a red tank directly ahead
	var red: Dictionary = _revive_red(game, 5, 2.0, 12.0)
	red["hp"] = 120.0
	_place(p, 2.0, 16.0, 0.0, 0.0)
	p["speed"] = 0.0
	_step(game, 2.0, {"gas": 1.0})
	var d := game._dist(p, red)
	_check("tank-tank collision keeps units apart", d >= 3.2 - 0.05 and d <= 4.5, "dist=%.2f" % d)
	_check("player_pos mirrors unit position", absf(game.player_pos.x - float(p["x"])) < 0.01 and absf(game.player_pos.y - float(p["z"])) < 0.01)
	_dispose(game)

func _test_fire_and_reload() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	_place(game.units[0], 0.0, 10.0, 0.0, 0.0)
	var p: Dictionary = game.units[0]
	_events = []
	_step(game, STEP, {"fire": true})
	_check("fire spawns shell + emits fire", game.shells.size() == 1 and _events_named("fire").size() == 1)
	_check("fire consumes 1 ammo and starts cycle cooldown", int(p["ammo"]) == 5 and absf(float(p["cool"]) - 1.08) < STEP + 0.001, str(p["cool"]))
	_step(game, STEP, {"fire": true})
	_check("cooldown blocks a second shot in the same cycle", _events_named("fire").size() == 1 and int(p["ammo"]) == 5)
	_step(game, 1.1, {"fire": true})
	_check("holding fire fires again after cycle", _events_named("fire").size() == 2 and int(p["ammo"]) == 4)
	_events = []
	# empty the magazine: 4 more shots
	for shot in 4:
		_step(game, 1.15, {"fire": true})
	_check("6 shots empty the magazine", int(p["ammo"]) == 0 and _events_named("fire").size() >= 4, "ammo=%d fires=%d" % [int(p["ammo"]), _events_named("fire").size()])
	_check("empty magazine starts 3.3s reload", float(p["cool"]) > 1.5 and int(p["ammo"]) == 0, str(p["cool"]))
	var fire_before := _events_named("fire").size()
	_step(game, 1.0, {"fire": true})
	_check("cannot fire while reloading", int(p["ammo"]) == 0 and _events_named("fire").size() == fire_before)
	_check("ammo still empty mid-reload", int(p["ammo"]) == 0)
	_step(game, 2.5, {})
	_check("reload refills to 6 after 3.3s", int(p["ammo"]) == 6 and float(p["cool"]) <= 0.001, "ammo=%d cool=%.2f" % [int(p["ammo"]), float(p["cool"])])
	_events = []
	_step(game, STEP, {"fire": true})
	_check("can fire again after reload", _events_named("fire").size() == 1 and int(p["ammo"]) == 5)
	_dispose(game)
	# pulse rapid fires faster
	var game2 := _new_game()
	_step(game2, STEP, {"gun": "pulse"})
	_deploy(game2)
	_freeze_bots(game2)
	_place(game2.units[0], 0.0, 10.0, 0.0, 0.0)
	_events = []
	_step(game2, 1.3, {"fire": true})
	_check("pulse rapid fires ~3 shots in 1.3s (0.59s cycle)", _events_named("fire").size() >= 2 and _events_named("fire").size() <= 3, str(_events_named("fire").size()))
	_dispose(game2)

func _test_hit_shield_and_kill() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	var p: Dictionary = game.units[0]
	_place(p, 0.0, 10.0, 0.0, 0.0)
	var target: Dictionary = _revive_red(game, 5, 0.0, 0.0, 120.0)
	target["shield"] = 1.5
	_events = []
	_step(game, STEP, {"fire": true})
	_step(game, 0.3, {})
	_check("shell impacts shielded target", _events_named("impact").size() >= 1 and game.shells.is_empty())
	_check("shield blocks damage", float(target["hp"]) == 120.0 and _events_named("hit").size() == 0, str(target["hp"]))
	_step(game, 1.4, {})
	_check("shield expires after ~1.6s", float(target["shield"]) <= 0.0, str(target["shield"]))
	# fire a second shell now that the shield is gone
	_events = []
	_step(game, 1.0, {})
	_step(game, STEP, {"fire": true})
	_step(game, 0.3, {})
	_check("unshielded hit removes damage (70 atlas)", float(target["hp"]) == 50.0 and _events_named("hit").size() == 1, str(target["hp"]))
	_check("hit sets flash for the hurt overlay", float(target["flash"]) > 0.0)
	var hit_payload: Dictionary = _events_named("hit")[0].get("payload", {})
	_check("hit event carries attacker/victim/amount", int(hit_payload.get("attacker", -1)) == 0 and int(hit_payload.get("victim", -1)) == 5 and absf(float(hit_payload.get("amount", 0.0)) - 70.0) < 0.01, str(hit_payload))
	_check("player HIT notice shown", str(game.state_snapshot()["notice"]).contains("HIT"))
	# finish the target
	_events = []
	_step(game, 1.0, {})
	_step(game, STEP, {"fire": true})
	_step(game, 0.3, {})
	_check("kill: target hp 0 + deaths 1 + respawn timer started", float(target["hp"]) == 0.0 and int(target["deaths"]) == 1 and float(target["wait"]) > 3.5 and float(target["wait"]) <= 4.0, str(target["wait"]))
	_check("kill credits attacker kills + blue team score", int(p["kills"]) == 1 and int(game.score_team[0]) == 1 and int(game.score) == 1)
	_check("kill event + feed entry + DESTROYED notice", _events_named("kill").size() == 1 and game.feed.size() == 1 and str(game.feed[0]).contains("You") and str(game.feed[0]).contains("Ash") and str(game.state_snapshot()["notice"]).contains("DESTROYED"), str(game.feed))
	_check("state reflects scoreByTeam + kills", int(game.state_snapshot()["scoreByTeam"][0]) == 1 and int(game.state_snapshot()["kills"]) == 1)
	_dispose(game)

func _test_death_and_respawn() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	var p: Dictionary = game.units[0]
	var red: Dictionary = _revive_red(game, 5, 0.0, 0.0, 120.0)
	p["shield"] = 0.0
	_events = []
	game.damage_unit(p, red, 999.0)
	_drain(game)
	_check("player death: hp 0, wait 4, deaths 1", float(p["hp"]) == 0.0 and float(p["wait"]) == 4.0 and int(p["deaths"]) == 1)
	_check("red kill credits red score + feed", int(game.score_team[1]) == 1 and int(red["kills"]) == 1 and _events_named("kill").size() == 1)
	_check("respawn notice counts down", str(game.state_snapshot()["notice"]).contains("RESPAWN 4"), str(game.state_snapshot()["notice"]))
	_step(game, 3.8, {})
	_check("still dead before 4s respawn", float(p["hp"]) == 0.0 and str(game.state_snapshot()["notice"]).contains("RESPAWN"))
	_events = []
	_step(game, 0.25, {})
	_check("respawns after 4s with full hp + fresh shield", float(p["hp"]) == 155.0 and float(p["shield"]) > 1.5 and _events_named("respawn").size() == 1, "hp=%s shield=%s" % [str(p["hp"]), str(p["shield"])])
	_check("respawn returns to the blue spawn lane", absf(float(p["x"])) < 0.001 and absf(float(p["z"]) - 35.0) < 0.001, "%.1f,%.1f" % [float(p["x"]), float(p["z"])])
	_dispose(game)

func _test_mines() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	var p: Dictionary = game.units[0]
	_place(p, 0.0, 10.0, 0.0, 0.0)
	_events = []
	_step(game, STEP, {"mine": true})
	_check("lay mine adds a mine + emits mine event", game.mines.size() == 1 and _events_named("mine").size() == 1)
	_check("mine cooldown 15s + counts as a shot", absf(float(game.state_snapshot()["mineCooldown"]) - 15.0) < 0.05 and int(p["shots"]) == 1)
	_step(game, 1.0, {"mine": true})
	_check("mine cooldown blocks a second mine", game.mines.size() == 1)
	# blue unit on the mine must not trigger it
	var blue: Dictionary = game.units[1]
	blue["hp"] = 120.0
	blue["wait"] = 0.0
	blue["shield"] = 0.0
	_place(blue, 0.0, 10.5, 0.0, 0.0)
	_freeze_unit(blue)
	_step(game, 1.0, {})
	_check("mine ignores blue units", game.mines.size() == 1 and _events_named("detonate").size() == 0)
	# red unit on the mine after the 1s arming delay triggers it
	var red: Dictionary = _revive_red(game, 5, 0.6, 10.4, 200.0)
	red["shield"] = 0.0
	_events = []
	_step(game, 0.4, {})
	var exploded := false
	for ev in _events_named("detonate"):
		exploded = true
	_check("mine detonates on red unit after arming", exploded and game.mines.is_empty())
	_check("mine deals 125 damage and credits the player", absf(float(red["hp"]) - 75.0) < 0.01 and int(p["kills"]) == 0, str(red["hp"]))
	# lethal mine kill: 125 >= remaining hp
	_step(game, 15.5, {})
	_check("mine cooldown clears after 15s", float(game.state_snapshot()["mineCooldown"]) <= 0.001)
	_place(p, 20.0, 10.0, 0.0, 0.0)
	_deploy_mine_at(game, 20.0, 10.0)
	var red2: Dictionary = _revive_red(game, 6, 20.0, 10.0, 120.0)
	red2["shield"] = 0.0
	_events = []
	_step(game, 1.1, {})
	_check("lethal mine kill scores for blue", float(red2["hp"]) == 0.0 and int(red2["deaths"]) == 1 and int(game.score_team[0]) == 1 and _events_named("kill").size() >= 1, "hp=%.1f score=%d" % [float(red2["hp"]), int(game.score_team[0])])
	# lifetime expiry without a target
	var game2 := _new_game()
	_deploy(game2)
	_freeze_bots(game2)
	_place(game2.units[0], 0.0, 10.0, 0.0, 0.0)
	_events = []
	_step(game2, STEP, {"mine": true})
	_check("second game lays mine", game2.mines.size() == 1)
	_step(game2, 44.5, {})
	_check("mine stays until 45s lifetime", game2.mines.size() == 1)
	_step(game2, 0.8, {})
	_check("mine expires at 45s without detonating", game2.mines.is_empty() and _events_named("detonate").size() == 0)
	_dispose(game2)
	# mine cannot be laid while dead
	game.damage_unit(p, red, 999.0)
	_drain(game)
	_step(game, 16.0, {})
	# (player respawned during the 16s wait, so lay after killing again)
	p["hp"] = 0.0
	p["wait"] = 4.0
	game.mine_cooldown = 0.0
	var mines_before := game.mines.size()
	_step(game, STEP, {"mine": true})
	_check("dead player cannot lay a mine", game.mines.size() == mines_before)
	_dispose(game)

func _deploy_mine_at(game: NgeTankGame, x: float, z: float) -> void:
	game.units[0]["x"] = x
	game.units[0]["z"] = z
	_step(game, STEP, {"mine": true})

func _test_ai_bots() -> void:
	var game := _new_game()
	_deploy(game)
	var starts := {}
	for u in game.units:
		starts[int(u["i"])] = Vector2(float(u["x"]), float(u["z"]))
	_events = []
	_step(game, 2.0, {})
	var moved := 0
	for i in range(1, game.units.size()):
		var u: Dictionary = game.units[i]
		if float(u["hp"]) > 0.0 and Vector2(float(u["x"]), float(u["z"])).distance_to(starts[i]) > 0.4:
			moved += 1
	_check("bots drive away from spawn", moved >= 4, "%d/9 bots moved" % moved)
	var solid_ok := true
	for i in range(1, game.units.size()):
		var u: Dictionary = game.units[i]
		if float(u["hp"]) > 0.0 and game._solid(float(u["x"]), float(u["z"]), 1.0):
			solid_ok = false
	_check("bots never end up inside a solid block", solid_ok)
	# bot detection + firing: put a red bot facing the player with a clear line
	var game2 := _new_game()
	_deploy(game2)
	_freeze_bots(game2)
	var p: Dictionary = game2.units[0]
	_place(p, 0.0, 0.0, 0.0, 0.0)
	var red: Dictionary = _revive_red(game2, 7, 0.0, -10.0, 120.0)
	red["think"] = 0.0
	red["yaw"] = PI
	red["aim"] = PI
	red["top"] = 0.0
	_events = []
	_step(game2, 0.6, {})
	_check("bot acquires the player as target", int(red["target"]) == 0 and absf(NgeTankGame._wrap_angle(float(red["aim"]) - PI)) < 0.2, "target=%d aim=%.2f" % [int(red["target"]), float(red["aim"])])
	_check("bot fires when aimed within fireArc", _events_named("fire").size() >= 1 and int(red["shots"]) >= 1, "fires=%d" % _events_named("fire").size())
	# a bot with a wall between it and the player does not lock on
	var game3 := _new_game()
	_deploy(game3)
	_freeze_bots(game3)
	_place(game3.units[0], 12.0, 4.0, 0.0, 0.0)
	var red3: Dictionary = _revive_red(game3, 7, 12.0, 30.0, 120.0)
	red3["think"] = 0.0
	red3["top"] = 0.0
	_events = []
	_step(game3, 0.4, {})
	_check("bot behind a house does not lock on through walls", int(red3["target"]) == -1, str(red3["target"]))
	_dispose(game3)
	# long deterministic skirmish: bots fight each other and the score moves
	var game4 := _new_game()
	_deploy(game4)
	_events = []
	_step(game4, 30.0, {})
	var bot_wars := int(game4.score_team[0]) + int(game4.score_team[1])
	var bot_fires := 0
	var player_fires := 0
	for ev in _events_named("fire"):
		var payload: Dictionary = ev.get("payload", {})
		if int(payload.get("unit", -1)) == 0:
			player_fires += 1
		else:
			bot_fires += 1
	_check("30s skirmish: bots fire and trade kills", bot_fires >= 5 and bot_wars >= 1, "botFires=%d score=%s" % [bot_fires, str(game4.score_team)])
	_check("skirmish reduces match clock by 30s", absf(float(game4.time) - 150.0) < 0.05, str(game4.time))
	_check("skirmish stays inside the map bounds", game4.units[0]["x"] > -46.0 and game4.units[0]["x"] < 46.0 and game4.units[0]["z"] > -49.0 and game4.units[0]["z"] < 49.0)
	_dispose(game4)
	_dispose(game2)
	_dispose(game)

func _test_pause_and_resume() -> void:
	var game := _new_game()
	_deploy(game)
	var p: Dictionary = game.units[0]
	var z0 := float(p["z"])
	_events = []
	_step(game, STEP, {"pause": true})
	_check("pause enters paused phase + emits paused", str(game.phase) == "paused" and game.paused and _events_named("paused").size() == 1)
	_check("state phase paused", str(game.state_snapshot()["phase"]) == "paused" and game.state_snapshot()["paused"] == true)
	var t0 := game.time
	_step(game, 0.5, {"gas": 1.0, "fire": true})
	_check("paused match does not advance time or move", absf(game.time - t0) < 0.001 and absf(float(p["z"]) - z0) < 0.001 and game.shells.is_empty())
	_events = []
	_step(game, STEP, {"pause": true})
	_check("pause again resumes + emits resumed", str(game.phase) == "playing" and not game.paused and _events_named("resumed").size() == 1)
	_step(game, 0.3, {"gas": 1.0})
	_check("resumed match advances again", float(p["z"]) < z0 - 0.5, "dz=%.2f" % (float(p["z"]) - z0))
	_events = []
	_step(game, STEP, {"pause": true})
	_check("explicit resume input resumes", str(game.phase) == "paused")
	_events = []
	_step(game, STEP, {"resume": true})
	_check("resume input returns to playing", str(game.phase) == "playing" and _events_named("resumed").size() == 1)
	# host pause freezes _process + audio
	game.set_host_paused(true)
	_check("host.pause pauses audio", game._audio.is_paused())
	var hp_state := game.state_snapshot()
	game.set_host_paused(false)
	_check("host.resume unpauses audio", not game._audio.is_paused() and str(hp_state["phase"]) == "playing")
	_dispose(game)

func _test_result_variants_and_restart() -> void:
	# victory by reaching 30
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	_place(game.units[0], 0.0, 10.0, 0.0, 0.0)
	game.score_team = [29, 4]
	game.score = 29
	var dummy: Dictionary = _revive_red(game, 5, 1.0, 1.0, 1.0)
	game.damage_unit(dummy, game.units[0], 50.0)
	_drain(game)
	_check("30th blue point bumps score to 30", int(game.score_team[0]) == 30)
	_events = []
	_step(game, STEP, {})
	_check("score limit ends the match: phase result + victory", str(game.phase) == "result" and str(game.result) == "victory" and game.over)
	_check("end event carries result/score/reason=score", _events_named("end").size() == 1 and str(_events_named("end")[0].get("payload", {}).get("result", "")) == "victory" and str(_events_named("end")[0].get("payload", {}).get("reason", "")) == "score")
	_check("result state exposes victory + scoreByTeam", str(game.state_snapshot()["phase"]) == "result" and str(game.state_snapshot()["result"]) == "victory" and int(game.state_snapshot()["scoreByTeam"][0]) == 30)
	# simulation frozen on result
	var t_frozen := game.time
	_step(game, 0.5, {"gas": 1.0})
	_check("result freezes the simulation", absf(game.time - t_frozen) < 0.001)
	# restart clears shells/mines/feed/input and resets scores
	_events = []
	_step(game, STEP, {"restart": true})
	var s: Dictionary = game.state_snapshot()
	_check("R/restart restarts in place with restarted event", str(s["phase"]) == "playing" and str(s["result"]) == "" and _events_named("restarted").size() == 1)
	_check("restart resets score/time/units/feed/shells/mines", int(s["score"]) == 0 and int(s["scoreByTeam"][1]) == 0 and absf(float(s["time"]) - 180.0) < 0.01 and int(s["unitCount"]) == 10 and int(s["shells"]) == 0 and int(s["mines"]) == 0 and (s["feed"] as Array).is_empty() and int(s["kills"]) == 0)
	_check("restart resets ammo + shield + loadout", int(s["ammo"]) == 6 and float(game.units[0]["shield"]) > 1.5)
	# defeat
	var game2 := _new_game()
	_deploy(game2)
	_freeze_bots(game2)
	game2.score_team = [5, 29]
	game2.score = 5
	var red: Dictionary = _revive_red(game2, 5, 0.0, 0.0, 120.0)
	game2.damage_unit(game2.units[0], red, 999.0)
	_drain(game2)
	_events = []
	_step(game2, STEP, {})
	_check("red reaching 30 ends in defeat", str(game2.phase) == "result" and str(game2.result) == "defeat" and int(game2.score_team[1]) == 30)
	_events = []
	_step(game2, STEP, {"again": true})
	_check("PLAY AGAIN (again input) restarts the match", str(game2.phase) == "playing" and _events_named("restarted").size() == 1 and int(game2.score_team[1]) == 0)
	_dispose(game2)
	# draw by timeout
	var game3 := _new_game()
	_deploy(game3)
	_freeze_bots(game3)
	game3.score_team = [7, 7]
	game3.score = 7
	game3.time = 0.01
	_events = []
	_step(game3, 0.05, {})
	_check("timeout with equal score ends in draw", str(game3.phase) == "result" and str(game3.result) == "draw" and absf(float(game3.time)) < 0.001)
	_check("timeout end event reason=timeout", _events_named("end").size() == 1 and str(_events_named("end")[0].get("payload", {}).get("reason", "")) == "timeout")
	_check("draw title bound from hud data", str(game3._hud_text("draw", "")) == "DRAW")
	_dispose(game3)
	# timeout with blue ahead -> victory
	var game4 := _new_game()
	_deploy(game4)
	_freeze_bots(game4)
	game4.score_team = [9, 3]
	game4.score = 9
	game4.time = 0.01
	_events = []
	_step(game4, 0.05, {})
	_check("timeout with blue ahead ends in victory", str(game4.phase) == "result" and str(game4.result) == "victory")
	_dispose(game4)
	_dispose(game)

func _test_return_to_garage() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	_events = []
	_step(game, STEP, {"garage": true})
	var s: Dictionary = game.state_snapshot()
	_check("return to garage resets phase/units + emits garage", str(s["phase"]) == "garage" and int(s["unitCount"]) == 0 and _events_named("garage").size() == 1)
	_check("garage keeps selected loadout", str(s["chassis"]) == "kestrel" and str(s["gun"]) == "atlas")
	_events = []
	_step(game, STEP, {"deploy": true})
	_check("can deploy again from garage", str(game.phase) == "playing" and game.units.size() == 10 and _events_named("match_started").size() == 1)
	# returning from paused + result
	_step(game, STEP, {"pause": true})
	_step(game, STEP, {"garage": true})
	_check("return to garage also works from pause", str(game.phase) == "garage")
	_deploy(game)
	_freeze_bots(game)
	game.score_team = [30, 0]
	game.time = 0.01
	_step(game, 0.05, {})
	_check("reached result before garage", str(game.phase) == "result")
	_step(game, STEP, {"garage": true})
	_check("return to garage from result works", str(game.phase) == "garage" and game.units.is_empty())
	_dispose(game)

func _test_config_variants() -> void:
	var hard := _new_game({"difficulty": "hard", "music": false, "sfx": false})
	var s: Dictionary = hard.state_snapshot()
	_check("config exposed in state (difficulty/music/sfx)", str(s["difficulty"]) == "hard" and s["music"] == false and s["sfx"] == false and (s["config"] as Dictionary).get("difficulty", "") == "hard")
	_deploy(hard)
	_check("hard difficulty scales bot damage/cycle/speed", absf(float(hard.units[1]["damage"]) - 42.0 * 1.25) < 0.01 and absf(float(hard.units[1]["cycle"]) - 2.1 * 0.85) < 0.01 and absf(float(hard.units[1]["top"]) - 7.0 * 1.1) < 0.01, "dmg=%.2f cycle=%.3f top=%.2f" % [float(hard.units[1]["damage"]), float(hard.units[1]["cycle"]), float(hard.units[1]["top"])])
	hard.unlock_audio()
	_check("music=false keeps BGM stopped after unlock", not hard._audio.is_bgm_playing() and hard.state_snapshot()["bgmPlaying"] == false)
	_check("sfx=false suppresses SFX", hard._audio.play_sfx("hit") == false)
	_dispose(hard)
	var easy := _new_game({"difficulty": "easy"})
	_deploy(easy)
	_check("easy difficulty scales bot damage down", absf(float(easy.units[1]["damage"]) - 42.0 * 0.75) < 0.01, str(easy.units[1]["damage"]))
	_dispose(easy)
	var normal := _new_game()
	normal.unlock_audio()
	_drain(normal)
	_check("normal config + unlock starts the BGM loop", normal._audio.is_bgm_playing() and normal.state_snapshot()["bgmPlaying"] == true and normal.state_snapshot()["audioUnlocked"] == true)
	_check("audio_unlocked event emitted", _events_named("audio_unlocked").size() >= 1)
	_dispose(normal)

func _test_audio() -> void:
	var game := _new_game()
	var audio: NgeTankAudio = game._audio
	var names := ["fire", "impact", "hit", "kill", "detonate", "ui", "victory", "defeat"]
	var all_ok := true
	var worst_peak := 0.0
	var min_rms := 1.0
	for name in names:
		var stream: AudioStreamWAV = audio.sfx_stream(name)
		if stream == null:
			all_ok = false
			continue
		var st := NgeAudioSynth.analyze_stream(stream)
		worst_peak = maxf(worst_peak, float(st["peak"]))
		min_rms = minf(min_rms, float(st["rms"]))
		if float(st["peak"]) <= 0.05 or float(st["peak"]) > 0.95 or int(st["clipped"]) != 0:
			all_ok = false
	_check("all 8 SFX synthesized, non-silent, unclipped", all_ok and int(audio.stats()["sfxCount"]) == 8, "peak<=%.2f minRms=%.2f" % [worst_peak, min_rms])
	var bgm := audio.bgm_stream()
	_check("ambient BGM loop exists", bgm != null)
	if bgm != null:
		var bgm_stats := NgeAudioSynth.analyze_stream(bgm)
		_check("BGM loop is forward + full length + non-silent", bgm.loop_mode == AudioStreamWAV.LOOP_FORWARD and bgm.loop_end == int(bgm_stats["frames"]) and float(bgm_stats["rms"]) > 0.02 and float(bgm_stats["peak"]) <= 0.95 and int(bgm_stats["clipped"]) == 0, "rms=%.3f peak=%.3f" % [float(bgm_stats["rms"]), float(bgm_stats["peak"])])
	audio.unlock()
	_check("unlock starts BGM playback", audio.is_unlocked() and audio.is_bgm_playing())
	audio.set_paused(true)
	_check("pause pauses BGM", not audio.is_bgm_playing() and audio.is_paused())
	audio.set_paused(false)
	_check("resume plays BGM again", audio.is_bgm_playing())
	_check("play_sfx increments counter", audio.play_sfx("fire") and int(audio.stats()["sfxPlays"]) == 1)
	# Web audio bridge stays a no-op off Web
	var web_install := NgeAudioWebBridge.install()
	var web_pcm := NgeAudioWebBridge.set_pcm("tank_fire", PackedByteArray([0, 0]))
	var web_sfx := NgeAudioWebBridge.play_sfx("tank_fire")
	var web_cfg := NgeAudioWebBridge.configure(0.85, 0.32, 0.9, false, false, true, true, true)
	_check("web audio bridge no-ops off Web", not web_install and not web_pcm and not web_sfx and not web_cfg)
	_dispose(game)

func _test_touch_and_keyboard() -> void:
	var game := _new_game()
	game.event_emitted.connect(_on_emitted_event)
	_events = []
	game.drain_events()
	# garage taps
	var layout: Dictionary = game._garage_layout()
	var heavy_rect: Rect2 = layout["heavy"]
	game._handle_pointer_down(_vp_point(game, heavy_rect.position + heavy_rect.size * 0.5), 1)
	game._handle_pointer_up(1)
	_check("garage tap selects Bison heavy", str(game.selected_chassis) == "bison")
	var rapid_rect: Rect2 = layout["rapid"]
	game._handle_pointer_down(_vp_point(game, rapid_rect.position + rapid_rect.size * 0.5), 2)
	game._handle_pointer_up(2)
	_check("garage tap selects Pulse rapid", str(game.selected_gun) == "pulse")
	var light_rect: Rect2 = layout["light"]
	game._handle_pointer_down(_vp_point(game, light_rect.position + light_rect.size * 0.5), 3)
	game._handle_pointer_up(3)
	_check("garage tap selects Kestrel swift", str(game.selected_chassis) == "kestrel")
	var deploy_rect: Rect2 = layout["deploy"]
	game._handle_pointer_down(_vp_point(game, deploy_rect.position + deploy_rect.size * 0.5), 4)
	game._handle_pointer_up(4)
	game._process(STEP)
	for ev in game.drain_events():
		_events.append(ev)
	_check("garage DEPLOY tap starts the match", str(game.phase) == "playing" and _events_named("match_started").size() == 1)
	# drive joystick (drag up -> forward)
	var stick := game._stick_center()
	var p: Dictionary = game.units[0]
	var z0 := float(p["z"])
	game._handle_pointer_down(_vp_point(game, stick), 5)
	game._handle_pointer_move(_vp_point(game, stick + Vector2(0.0, -80.0)), 5)
	_check("stick drag up maps to forward gas", game._touch_drive.y > 0.5 and absf(game._touch_drive.x) < 0.01, str(game._touch_drive))
	game._process(0.25)
	game._process(0.25)
	_check("stick moves the player forward", float(p["z"]) < z0 - 1.0, "dz=%.2f" % (float(p["z"]) - z0))
	game._handle_pointer_move(_vp_point(game, stick + Vector2(80.0, 0.0)), 5)
	_check("stick drag right maps to steer", game._touch_drive.x > 0.5)
	game._handle_pointer_up(5)
	_check("stick release zeroes touch drive", game._touch_drive.length() < 0.001)
	# aim drag (screen centre, not on a button)
	var aim0 := game.aim_angle
	game._handle_pointer_down(_vp_point(game, Vector2(640.0, 300.0)), 6)
	game._handle_pointer_move(_vp_point(game, Vector2(690.0, 300.0)), 6)
	game._handle_pointer_up(6)
	_check("aim drag rotates the turret (+0.4 rad for 50 logical px)", absf(NgeTankGame._wrap_angle(game.aim_angle - aim0) - 0.4) < 0.02, "%.3f" % NgeTankGame._wrap_angle(game.aim_angle - aim0))
	# FIRE button hold
	var fire_before := _events_named("fire").size()
	game._handle_pointer_down(_vp_point(game, game._fire_center()), 7)
	_check("FIRE press sets pointer fire", game._pointer_fire)
	game._process(STEP)
	_check("FIRE press fires immediately", _events_named("fire").size() == fire_before + 1 and int(p["ammo"]) == 5, "ammo=%d" % int(p["ammo"]))
	game._handle_pointer_up(7)
	_check("FIRE release stops pointer fire", not game._pointer_fire)
	# MINE button
	game._handle_pointer_down(_vp_point(game, game._mine_center()), 8)
	game._handle_pointer_up(8)
	game._process(STEP)
	_check("MINE tap lays a mine", game.mines.size() == 1)
	for ev in game.drain_events():
		_events.append(ev)
	# pause button + resume button
	game._handle_pointer_down(_vp_point(game, game._pause_button_rect().position + game._pause_button_rect().size * 0.5), 9)
	game._handle_pointer_up(9)
	game._process(STEP)
	_check("pause button pauses", str(game.phase) == "paused")
	var resume_r: Rect2 = game._resume_rect()
	game._handle_pointer_down(_vp_point(game, resume_r.position + resume_r.size * 0.5), 10)
	game._handle_pointer_up(10)
	game._process(STEP)
	_check("RESUME button resumes", str(game.phase) == "playing")
	# keyboard garage + play + result
	var game2 := _new_game()
	game2.event_emitted.connect(_on_emitted_event)
	_events = []
	game2.drain_events()
	game2._handle_key(KEY_RIGHT)
	_check("keyboard RIGHT switches to Bison", str(game2.selected_chassis) == "bison")
	game2._handle_key(KEY_LEFT)
	_check("keyboard LEFT switches back to Kestrel", str(game2.selected_chassis) == "kestrel")
	game2._handle_key(KEY_DOWN)
	_check("keyboard DOWN switches to Pulse", str(game2.selected_gun) == "pulse")
	game2._handle_key(KEY_UP)
	_check("keyboard UP switches to Atlas", str(game2.selected_gun) == "atlas")
	game2._handle_key(KEY_ENTER)
	game2._process(STEP)
	_check("keyboard ENTER deploys from garage", str(game2.phase) == "playing")
	game2._handle_key(KEY_P)
	game2._process(STEP)
	_check("keyboard P pauses", str(game2.phase) == "paused")
	game2._handle_key(KEY_P)
	game2._process(STEP)
	_check("keyboard P resumes", str(game2.phase) == "playing")
	game2._handle_key(KEY_Q)
	game2._process(STEP)
	_check("keyboard Q lays a mine", game2.mines.size() == 1)
	game2.score_team = [30, 0]
	game2.time = 0.01
	game2._process(STEP)
	_check("keyboard test reaches result", str(game2.phase) == "result")
	game2._handle_key(KEY_R)
	game2._process(STEP)
	_check("keyboard R restarts on the result page", str(game2.phase) == "playing")
	game2.score_team = [0, 30]
	game2.time = 0.01
	game2._process(STEP)
	_check("keyboard test reaches second result", str(game2.phase) == "result")
	var again_r: Rect2 = game2._again_rect()
	game2._handle_pointer_down(_vp_point(game2, again_r.position + again_r.size * 0.5), 11)
	game2._handle_pointer_up(11)
	game2._process(STEP)
	_check("PLAY AGAIN button restarts", str(game2.phase) == "playing")
	game2.score_team = [30, 0]
	game2.time = 0.01
	game2._process(STEP)
	var back_r: Rect2 = game2._garage_rect()
	game2._handle_pointer_down(_vp_point(game2, back_r.position + back_r.size * 0.5), 12)
	game2._handle_pointer_up(12)
	game2._process(STEP)
	_check("Return to Garage button returns to garage", str(game2.phase) == "garage")
	_dispose(game2)
	_dispose(game)

func _test_view_metrics() -> void:
	var game := _new_game()
	var exact: Dictionary = game._view_metrics_for(Vector2(1280.0, 720.0))
	_check("1280x720 maps 1:1 with zero offset", absf(float(exact["scale"]) - 1.0) < 0.0001 and Vector2(exact["offset"]).length() < 0.0001 and absf(float(exact["view_w"]) - 1280.0) < 0.0001)
	var wide: Dictionary = game._view_metrics_for(Vector2(1920.0, 720.0))
	_check("1920x720 wide phone expands view_w edge-to-edge", absf(float(wide["scale"]) - 1.0) < 0.0001 and absf(float(wide["view_w"]) - 1920.0) < 0.0001 and Vector2(wide["offset"]).length() < 0.0001)
	var narrow: Dictionary = game._view_metrics_for(Vector2(800.0, 600.0))
	_check("800x600 narrow viewport letterboxes (scale 0.625, offset y 75)", absf(float(narrow["scale"]) - 0.625) < 0.0001 and absf(float(narrow["view_w"]) - 1280.0) < 0.0001 and Vector2(narrow["offset"]).distance_to(Vector2(0.0, 75.0)) < 0.01, str(narrow))
	game._refresh_view(Vector2(1920.0, 720.0))
	_check("wide view pushes controls to the right edge", absf(game._fire_center().x - (1920.0 - 150.0)) < 0.01 and absf(game._pause_button_rect().position.x - (1920.0 - 16.0 - 56.0)) < 0.01)
	game._refresh_view(Vector2(1280.0, 720.0))
	var probe := Vector2(400.0, 300.0)
	var live_metrics: Dictionary = game._view_metrics_for(game._viewport_size())
	var screen_probe := Vector2(live_metrics["offset"]) + probe * float(live_metrics["scale"])
	_check("touch inverse matches draw metrics (round-trip)", (game._to_logical(screen_probe) - probe).length() < 0.01, str(game._to_logical(screen_probe)))
	_dispose(game)

func _test_state_and_events() -> void:
	var game := _new_game()
	_deploy(game)
	_freeze_bots(game)
	var p: Dictionary = game.units[0]
	_place(p, 0.0, 10.0, 0.0, 0.0)
	var target: Dictionary = _revive_red(game, 5, 0.0, 5.0, 70.0)
	target["shield"] = 0.0
	_events = []
	# fire -> impact / hit -> kill (70 dmg kills a 70 hp target)
	_step(game, STEP, {"fire": true})
	_step(game, 0.25, {})
	_step(game, 1.0, {})
	_step(game, STEP, {"fire": true})
	_step(game, 0.3, {})
	_step(game, STEP, {"pause": true})
	_step(game, STEP, {"pause": true})
	_step(game, STEP, {"mine": true})
	# finish the match
	game.score_team = [29, 0]
	game.score = 29
	var t2: Dictionary = _revive_red(game, 6, 0.0, 0.0, 1.0)
	t2["shield"] = 0.0
	game.damage_unit(t2, p, 10.0)
	_drain(game)
	_step(game, STEP, {})
	for name in ["fire", "impact", "hit", "kill", "end", "paused", "resumed"]:
		_check("event emitted: %s" % name, _events_named(name).size() >= 1, str(_events_named(name).size()))
	_step(game, STEP, {"restart": true})
	_check("event emitted: restarted", _events_named("restarted").size() == 1)
	var s: Dictionary = game.state_snapshot()
	var required := ["phase", "result", "score", "scoreByTeam", "time", "units", "player", "hp", "maxHp", "ammo", "chassis", "gun", "difficulty", "config", "mineCooldown", "feed"]
	var missing: Array = []
	for key in required:
		if not s.has(key):
			missing.append(key)
	_check("state carries phase/result/score/time/units/player/ammo/config", missing.is_empty(), str(missing))
	var unit_list: Array = s["units"]
	var unit_keys_ok := unit_list.size() == 10
	for u in unit_list:
		for key in ["i", "name", "team", "hp", "maxHp", "kills", "deaths", "x", "z", "alive"]:
			if not (u as Dictionary).has(key):
				unit_keys_ok = false
	_check("units summary has 10 entries with i/name/team/hp/kills/deaths/x/z/alive", unit_keys_ok)
	_check("player position is a 3-element [x, y, z] array", (s["player"] as Array).size() == 3 and absf(float(s["player"][2]) - float(game.units[0]["z"])) < 0.05)
	_check("state config mirrors difficulty/music/sfx", (s["config"] as Dictionary).get("difficulty", "") == "normal" and (s["config"] as Dictionary).get("music", false) == true and (s["config"] as Dictionary).get("sfx", false) == true)
	_dispose(game)

func _test_visuals() -> void:
	var game := _new_game({}, true, true, "desktop")
	_check("visual build: 3D world + camera + sun exist", game._world != null and game._camera != null and game._sun != null)
	_check("camera FOV 57 from data", absf(game._camera.fov - 57.0) < 0.01, str(game._camera.fov))
	_check("desktop shadow enabled when allowed", game._sun.shadow_enabled and bool(game._sun.get_meta("nge_shadow_allowed", false)))
	_check("10 procedural tank models built", game._models.size() == 10)
	var model0: Dictionary = game._models[0]
	var model_parts_ok := model0.has("root") and model0.has("body") and model0.has("turret") and model0.has("gun") and (model0["tracks"] as Array).size() == 2 and model0["tag"] is Label3D and model0["hp_fill"] is MeshInstance3D
	_check("tank model has body/turret/gun/tracks/tag/hp bar", model_parts_ok)
	var mesh_count := _count_meshes(game._world)
	_check("procedural world is rich (>= 120 mesh parts)", mesh_count >= 120, str(mesh_count))
	_check("shell + mine + puff pools built", game._shell_nodes.size() == 32 and game._mine_nodes.size() == 3 and game._puffs.size() == 48)
	# garage preview
	game._refresh_view(Vector2(1280.0, 720.0))
	game._apply_visuals(STEP)
	var hero_visible := (model0["root"] as Node3D).visible
	var others_hidden := true
	for i in range(1, game._models.size()):
		if (game._models[i]["root"] as Node3D).visible:
			others_hidden = false
	_check("garage shows only the hero tank", hero_visible and others_hidden)
	_check("garage hero on display at (0.2, 0, 29)", (model0["root"] as Node3D).position.distance_to(Vector3(0.2, 0.0, 29.0)) < 0.01, str((model0["root"] as Node3D).position))
	_check("garage camera uses the configured wide shot", game._camera.position.distance_to(Vector3(0.0, 3.9, 21.35)) < 0.01, str(game._camera.position))
	game.select_chassis("bison")
	_check("bison widens the hero hull (scale.x 1.15)", absf((model0["body"] as Node3D).scale.x - 1.15) < 0.001 and absf((model0["tracks"][0] as Node3D).scale.x - 1.15) < 0.001)
	game.select_gun("pulse")
	_check("pulse shortens/thins the barrel (0.65 x 0.8)", absf((model0["gun"] as Node3D).scale.x - 0.65) < 0.001 and absf((model0["gun"] as Node3D).scale.z - 0.8) < 0.001)
	game.select_chassis("kestrel")
	game.select_gun("atlas")
	_check("kestrel/atlas restores hero proportions", absf((model0["body"] as Node3D).scale.x - 1.0) < 0.001 and absf((model0["gun"] as Node3D).scale.z - 1.0) < 0.001)
	# deploy: tanks placed + tags + shells + mines + camera chase
	_deploy(game)
	_freeze_bots(game)
	var p: Dictionary = game.units[0]
	var red: Dictionary = _revive_red(game, 5, 0.0, 30.0, 120.0)
	_place(p, 0.0, 35.0, 0.0, 0.0)
	game._apply_visuals(STEP)
	_check("deploy places the hero tank model at the unit position", (model0["root"] as Node3D).position.distance_to(Vector3(0.0, 0.0, 35.0)) < 0.01, str((model0["root"] as Node3D).position))
	var red_model: Dictionary = game._models[5]
	_check("visible enemy shows name tag + hp bar", (red_model["tag"] as Label3D).visible and (red_model["hp_fill"] as MeshInstance3D).visible)
	red["hp"] = 60.0
	game._apply_visuals(STEP)
	_check("hp bar scales with hp ratio (50%)", absf((red_model["hp_fill"] as MeshInstance3D).scale.x - 0.8) < 0.05, str((red_model["hp_fill"] as MeshInstance3D).scale.x))
	_events = []
	_step(game, STEP, {"fire": true})
	game._apply_visuals(STEP)
	_check("fired shell is shown in the 3D pool", (game._shell_nodes[0] as MeshInstance3D).visible and absf((game._shell_nodes[0] as MeshInstance3D).position.y - 1.85) < 0.01)
	_check("muzzle/fire effects spawned", game._fx.size() >= 1, str(game._fx.size()))
	_step(game, STEP, {"mine": true})
	game._apply_visuals(STEP)
	_check("laid mine marker is shown", (game._mine_nodes[0] as Node3D).visible and (game._mine_nodes[0] as Node3D).position.distance_to(Vector3(0.0, 0.0, 35.0)) < 0.05)
	# chase camera behind the aim (z + 11.6 when no wall), with wall collision clamp
	_place(game.units[0], 0.0, 0.0, 0.0, 0.0)
	game.shake = 0.0
	game._apply_visuals(STEP)
	_check("chase camera sits behind the aim at distance 11.6 / height 5.2", absf(game._camera.position.x) < 0.01 and absf(game._camera.position.z - 11.6) < 0.01 and absf(game._camera.position.y - 5.2) < 0.01, str(game._camera.position))
	_place(game.units[0], 0.0, 35.0, 0.0, 0.0)
	game._apply_visuals(STEP)
	_check("wall clamps the chase camera closer", game._camera.position.z < 35.0 + 11.6 - 0.5, str(game._camera.position))
	# restart clears shells / mines / effects and hides pool nodes
	game.score_team = [30, 0]
	game.time = 0.01
	_step(game, STEP, {})
	_step(game, STEP, {"restart": true})
	game._apply_visuals(STEP)
	var all_hidden := true
	for s in game._shell_nodes:
		if (s as MeshInstance3D).visible:
			all_hidden = false
	for m in game._mine_nodes:
		if (m as Node3D).visible:
			all_hidden = false
	_check("restart clears shells, mines and effects", game._fx.is_empty() and game.shells.is_empty() and game.mines.is_empty() and all_hidden)
	_dispose(game)
	# pico low quality + no shadow + fewer props
	var pico := _new_game({}, true, false, "pico")
	_check("pico build: shadows off + meta false", not pico._sun.shadow_enabled and not bool(pico._sun.get_meta("nge_shadow_allowed", true)))
	_check("pico build still builds 10 tanks + camera", pico._models.size() == 10 and pico._camera != null and pico._camera.fov == 57.0)
	var pico_meshes := _count_meshes(pico._world)
	_check("pico low quality uses fewer mesh parts", pico_meshes < mesh_count and pico_meshes > 80, "pico=%d desktop=%d" % [pico_meshes, mesh_count])
	_dispose(pico)
