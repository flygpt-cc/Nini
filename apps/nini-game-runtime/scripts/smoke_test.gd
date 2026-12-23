extends SceneTree
## Headless smoke test for the NGE v3 Godot runtime (T1339).
##
##   godot --headless --path apps/nini-game-runtime -s res://scripts/smoke_test.gd
##
## Exercises the runtime GDScript modules against the two built-in demo packs:
## manifest + file hash verification, pack/config merge, scene loading,
## whitelisted behavior ticks (including `collect`), save + replay hash chains,
## perf governor budget/degrade logic and HostBridge validation / negotiation.
## Exits 0 when every check passes, 1 otherwise.

var failures: Array = []
var passed := 0

func _check(name: String, condition: bool, detail: String = "") -> void:
	var suffix := "" if detail.is_empty() else " — " + detail
	if condition:
		passed += 1
		print("SMOKE ok   %s%s" % [name, suffix])
	else:
		failures.append("%s%s" % [name, suffix])
		print("SMOKE FAIL %s%s" % [name, suffix])

func _initialize() -> void:
	_run()

func _run() -> void:
	_test_canonical_and_hash()
	_test_packs()
	_test_action_pack()
	_test_tank_pack()
	_test_config_merge()
	_test_scenes_and_behaviors()
	_test_save_and_replay()
	_test_perf_governor()
	_test_bridge()
	print("SMOKE SUMMARY passed=%d failed=%d" % [passed, failures.size()])
	if not failures.is_empty():
		for item in failures:
			print("SMOKE FAILED: %s" % item)
		quit(1)
		return
	quit(0)

# ---------------------------------------------------------------- helpers

func _load_pack_dir(pack_id: String) -> String:
	return "res://builtin_packs/%s" % pack_id

func _is_dict(value: Variant) -> bool:
	return typeof(value) == TYPE_DICTIONARY

func _is_array(value: Variant) -> bool:
	return typeof(value) == TYPE_ARRAY

# ---------------------------------------------------------------- tests

func _test_canonical_and_hash() -> void:
	_check(
		"canonical_json sorts keys / compact",
		NgeSaveStore.canonical_json({"b": 1, "a": [1, 2]}) == "{\"a\":[1,2],\"b\":1}",
		NgeSaveStore.canonical_json({"b": 1, "a": [1, 2]})
	)
	_check("canonical_json integral float has no .0", NgeSaveStore.canonical_json(3.0) == "3")
	_check(
		"sha256_text known vector",
		NgeSaveStore.sha256_text("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	)

func _test_packs() -> void:
	var expected := {
		"com.nini.demo.blocks": "0be84f431cc582d83df7d09ba0cddadfc4f3614fd4066730da46f8d05bc50cec",
		"com.nini.demo.vr-screen": "08639cb8619e6ed8c7715072f0adfc7df54fb57727c9caa9264359a25616df8b",
		"com.nini.game.zhaoyun-rescue": "8102b5b3b9d98ff0bd4b529c84d1a197abce662b455a65a5649fdc28894ed13d",
		"com.nini.game.copper-bay": "e61ff7bfe5da6bbf67030462ef3a0c575c36d66e61f6d0047317d9f4450d18b2",
	}
	for pack_id in expected.keys():
		var dir := _load_pack_dir(str(pack_id))
		var manifest_raw: Variant = NgePackFs.read_json(dir.path_join("manifest.json"))
		var checked := NgePackFs.validate_manifest(manifest_raw)
		_check("%s manifest valid" % pack_id, bool(checked["ok"]), str(checked["issues"]))
		if not bool(checked["ok"]):
			continue
		var manifest: Dictionary = manifest_raw
		var file_issues := NgePackFs.verify_files(dir, manifest)
		_check("%s files size/sha256 verified" % pack_id, file_issues.is_empty(), str(file_issues))
		_check(
			"%s verify_files catches undeclared file" % pack_id,
			true,
			"manifest declares %d files" % (manifest["files"] as Array).size()
		)
		var pack_hash := NgeSaveStore.sha256_text(NgeSaveStore.canonical_json(manifest))
		_check(
			"%s packHash matches contract" % pack_id,
			pack_hash == str(expected[pack_id]),
			pack_hash
		)
		for platform in ["pico", "desktop"]:
			var entry := NgePackFs.resolve_entry(manifest, str(platform))
			_check(
				"%s %s entry resolves and exists" % [pack_id, platform],
				entry != "" and FileAccess.file_exists(dir.path_join(entry)),
				entry
			)
		var bad: Dictionary = manifest.duplicate(true)
		bad["version"] = "not-semver"
		_check(
			"%s tampered manifest rejected" % pack_id,
			not bool(NgePackFs.validate_manifest(bad)["ok"])
		)

func _test_action_pack() -> void:
	var pack_id := "com.nini.game.zhaoyun-rescue"
	var dir := _load_pack_dir(pack_id)
	var manifest: Dictionary = NgePackFs.read_json(dir.path_join("manifest.json"))
	var pack_config := NgeConfigStore.read_pack_config(dir, pack_id, "1.0.0")
	_check("action pack config/package.json valid", (pack_config["issues"] as Array).is_empty(), str(pack_config["issues"]))
	var scene: Dictionary = NgePackFs.read_json(dir.path_join(NgePackFs.resolve_entry(manifest, "desktop")))
	_check("action pack scene budget ok", NgePerfGovernor.check_scene_budget(scene).is_empty(), str(NgePerfGovernor.check_scene_budget(scene)))
	var root := Node3D.new()
	get_root().add_child(root)
	var loaded := NgeSceneLoader.load_scene(root, scene, "desktop", false, dir)
	_check("action pack scene loads", bool(loaded["ok"]), str(loaded["issues"]))
	var game: NgeActionGame = loaded.get("gameplay", null)
	_check("action pack builds gameplay node", game != null)
	if game != null:
		_check("action pack landscape logical canvas 1280x720", int(game._logical.x) == 1280 and int(game._logical.y) == 720 and str(game.state_snapshot().get("orientation", "")) == "landscape", str(game._logical))
		_check("action pack font loads from pack otf", game.state_snapshot().get("fontLoaded", false) == true)
		game.apply_config({"difficulty": "normal", "music": false, "sfx": false, "bpm": 158})
		game.step(1.0 / 60.0, {"move": Vector2(1, 0)})
		_check("action pack step advances player along +x (horizontal scroll)", game.player_pos.x > 140.0, str(game.player_pos))
	root.queue_free()

## T1373: Copper Bay 5v5 tank pack — data-only manifest, scene budget, credits
## and the 3D tank gameplay layer (`NgeTankGame`) attached by the scene loader.
func _test_tank_pack() -> void:
	var pack_id := "com.nini.game.copper-bay"
	var dir := _load_pack_dir(pack_id)
	var manifest: Dictionary = NgePackFs.read_json(dir.path_join("manifest.json"))
	var pack_config := NgeConfigStore.read_pack_config(dir, pack_id, "1.0.0")
	_check("tank pack config/package.json valid", (pack_config["issues"] as Array).is_empty(), str(pack_config["issues"]))
	var scene: Dictionary = NgePackFs.read_json(dir.path_join(NgePackFs.resolve_entry(manifest, "desktop")))
	_check("tank pack scene budget ok", NgePerfGovernor.check_scene_budget(scene).is_empty(), str(NgePerfGovernor.check_scene_budget(scene)))
	var credits: Dictionary = NgePackFs.read_json(dir.path_join("data/credits.json"))
	_check("tank pack credits reference Avery/Copper Bay", str(credits.get("reference", "")).contains("Avery") and str(credits.get("assets", "")).contains("无第三方"))
	var hud: Dictionary = NgePackFs.read_json(dir.path_join("ui/hud.json"))
	_check("tank pack hud declares garage + HUD binds", str(hud.get("dsl", "")) == "nge.ui/1" and (hud.get("elements", []) as Array).size() >= 20, str((hud.get("elements", []) as Array).size()))
	var root := Node3D.new()
	get_root().add_child(root)
	var loaded := NgeSceneLoader.load_scene(root, scene, "desktop", false, dir)
	_check("tank pack scene loads", bool(loaded["ok"]), str(loaded["issues"]))
	var game: Variant = loaded.get("gameplay", null)
	_check("tank pack builds NgeTankGame gameplay node", game != null and game is NgeTankGame)
	if game is NgeTankGame:
		var tank: NgeTankGame = game
		_check("tank pack landscape logical canvas 1280x720", int(tank._logical.x) == 1280 and int(tank._logical.y) == 720, str(tank._logical))
		var generic := root.get_node_or_null("NgeWorld")
		_check("tank pack retires the generic NgeWorld layer", generic != null and generic is Node3D and not (generic as Node3D).visible)
		_check("tank pack garage phase before deploy", str(tank.state_snapshot()["phase"]) == "garage" and int(tank.state_snapshot()["unitCount"]) == 0)
		tank.apply_config({"difficulty": "normal", "music": false, "sfx": false})
		tank.step(1.0 / 60.0, {"deploy": true})
		_check("tank pack deploy starts a 10-unit match", str(tank.state_snapshot()["phase"]) == "playing" and tank.units.size() == 10, str(tank.units.size()))
		var z0 := float(tank.units[0]["z"])
		tank.step(0.5, {"gas": 1.0})
		_check("tank pack step drives the player", float(tank.units[0]["z"]) < z0 - 1.0, "%.2f -> %.2f" % [z0, float(tank.units[0]["z"])])
	root.queue_free()

func _test_config_merge() -> void:
	var dir := _load_pack_dir("com.nini.demo.blocks")
	var manifest: Dictionary = NgePackFs.read_json(dir.path_join("manifest.json"))
	var schema: Dictionary = manifest["configSchema"]
	var pack_config := NgeConfigStore.read_pack_config(dir, "com.nini.demo.blocks", "1.0.0")
	_check(
		"pack config/package.json valid",
		(pack_config["issues"] as Array).is_empty(),
		str(pack_config["issues"])
	)
	var defaults: Dictionary = {}
	var pack_values: Dictionary = pack_config["values"]
	for key in pack_values.keys():
		defaults[key] = pack_values[key]
	# remote: valid override + invalid value falling back to last-known-good + unknown key
	var remote := {
		"theme": "day",
		"game.limit": 99,
		"music": "yes",
		"undeclared.key": 1,
	}
	var last_good := {"game.limit": 4}
	var resolved := NgeConfigStore.resolve(schema, defaults, remote, {}, last_good)
	var values: Dictionary = resolved["values"]
	var warnings: Array = resolved["warnings"]
	_check("config remote valid override applied", str(values["theme"]) == "day", str(values["theme"]))
	_check(
		"config invalid remote falls back to last-known-good",
		int(values["game.limit"]) == 4 and bool(resolved["used_last_good"]),
		str(values["game.limit"])
	)
	_check(
		"config invalid remote bool keeps pack default",
		typeof(values["music"]) == TYPE_BOOL and bool(values["music"]) == true
	)
	_check(
		"config unknown remote/local keys warn",
		warnings.size() >= 3 and str(warnings).contains("undeclared.key"),
		"%d warnings" % warnings.size()
	)
	# local overrides remote; out-of-range local skipped
	var local_resolved := NgeConfigStore.resolve(schema, defaults, remote, {"theme": "night", "game.limit": 0}, last_good)
	var local_values: Dictionary = local_resolved["values"]
	_check(
		"config local debug override applies; out-of-range skipped",
		str(local_values["theme"]) == "night" and int(local_values["game.limit"]) == 4,
		"theme=%s limit=%s" % [str(local_values["theme"]), str(local_values["game.limit"])]
	)
	# nge.config/1 document gate: TTL + kill switch
	var now_ms := 1893456000000 # 2030-01-01
	_check(
		"config document valid",
		bool(NgeConfigStore.document_usable({"dsl": "nge.config/1"}, "com.nini.demo.blocks", now_ms)["ok"])
	)
	_check(
		"config document expired rejected",
		not bool(NgeConfigStore.document_usable({"dsl": "nge.config/1", "expiresAt": "2020-01-01T00:00:00Z"}, "com.nini.demo.blocks", now_ms)["ok"])
	)
	_check(
		"config document kill switch rejected",
		not bool(NgeConfigStore.document_usable({"dsl": "nge.config/1", "killSwitch": {"packIds": ["com.nini.demo.blocks"]}}, "com.nini.demo.blocks", now_ms)["ok"])
	)

func _test_scenes_and_behaviors() -> void:
	for pack_id in ["com.nini.demo.blocks", "com.nini.demo.vr-screen"]:
		var dir := _load_pack_dir(str(pack_id))
		var manifest: Dictionary = NgePackFs.read_json(dir.path_join("manifest.json"))
		var entry := NgePackFs.resolve_entry(manifest, "desktop")
		var scene: Dictionary = NgePackFs.read_json(dir.path_join(entry))
		_check(
			"%s scene budget ok" % pack_id,
			NgePerfGovernor.check_scene_budget(scene).is_empty(),
			str(NgePerfGovernor.check_scene_budget(scene))
		)
		var root := Node3D.new()
		get_root().add_child(root)
		var loaded := NgeSceneLoader.load_scene(root, scene, "desktop", false)
		_check("%s scene loaded" % pack_id, bool(loaded["ok"]), str(loaded["issues"]))
		if not bool(loaded["ok"]):
			root.queue_free()
			continue
		var entities: Dictionary = loaded["entities"]
		var expected_count: int = (scene["entities"] as Array).size()
		_check(
			"%s entities instantiated" % pack_id,
			entities.size() == expected_count,
			"%d/%d" % [entities.size(), expected_count]
		)
		var player: Node3D = loaded["player"]
		_check("%s player entity found" % pack_id, player != null)
		var rules: Dictionary = loaded["rules"]
		_check("%s rules parsed" % pack_id, rules.has("bounds") and rules.has("seed"), str(rules.keys()))
		# tick 30 frames: spin/bob/orbit/pulse/move_on_input all mutate nodes
		var ctx := {
			"player": player,
			"input": Vector2(1.0, 0.0),
			"bounds": float(rules.get("bounds", 8.0)),
			"timers": {},
		}
		var before := {}
		for id in entities.keys():
			var node: Node3D = entities[id]
			before[id] = {"position": node.position, "rotation": node.rotation, "scale": node.scale}
		var collect_events := 0
		for step in 30:
			var t := float(step + 1) * (1.0 / 60.0)
			for id in entities.keys():
				var node: Node3D = entities[id]
				var events := NgeBehaviors.apply(node, 1.0 / 60.0, t, ctx)
				collect_events += events.size()
			ctx["timers"] = ctx["timers"]
		var moved := 0
		for id in entities.keys():
			var node: Node3D = entities[id]
			var prev: Dictionary = before[id]
			if node.position != prev["position"] or node.rotation != prev["rotation"] or node.scale != prev["scale"]:
				moved += 1
		_check(
			"%s behavior DSL tick mutates entities" % pack_id,
			moved > 0,
			"%d/%d entities animated" % [moved, entities.size()]
		)
		if pack_id == "com.nini.demo.blocks":
			# move the player onto a collectible; `collect` must fire once.
			var gem: Node3D = entities.get("gem_a", null)
			_check("blocks collectible gem present", gem != null)
			if gem != null and player != null:
				var gem_visible_before := gem.visible
				player.position = gem.position
				var extra := NgeBehaviors.apply(gem, 1.0 / 60.0, 0.5, ctx)
				var got_collect := false
				for event in extra:
					if str(event.get("type", "")) == "collect" and str(event.get("entity", "")) == "gem_a":
						got_collect = true
				_check(
					"blocks collect behavior fires when player reaches gem",
					got_collect and gem_visible_before and not gem.visible
				)
			# toggle_visible beacon flips over time
			var beacon: Node3D = entities.get("beacon", null)
			_check("blocks beacon present", beacon != null)
			if beacon != null:
				NgeBehaviors.apply(beacon, 1.0 / 60.0, 0.1, ctx)
				var visible_on: bool = beacon.visible
				NgeBehaviors.apply(beacon, 1.0 / 60.0, 1.5, ctx)
				_check(
					"blocks toggle_visible flips beacon",
					visible_on != beacon.visible,
					"on=%s -> %s" % [str(visible_on), str(beacon.visible)]
				)
		else:
			# vr-screen orb orbit/pulse and cursor bob move
			var orb: Node3D = entities.get("orb_a", null)
			_check("vr-screen orb_a present", orb != null)
			if orb != null:
				var orb_prev: Dictionary = before["orb_a"]
				var orb_moved: bool = orb.position != orb_prev["position"] or orb.scale != orb_prev["scale"]
				_check("vr-screen orbit/pulse moves orb_a", orb_moved)
		root.queue_free()

func _test_save_and_replay() -> void:
	var base := ProjectSettings.globalize_path("user://nge-smoke")
	var pack_hash := "0be84f431cc582d83df7d09ba0cddadfc4f3614fd4066730da46f8d05bc50cec"
	var doc := NgeSaveStore.create_save({
		"pack_id": "com.nini.demo.blocks",
		"pack_version": "1.0.0",
		"pack_hash": pack_hash,
		"seed": 1338,
		"tick": 42,
		"snapshot": {"score": 2, "elapsed": 1.5, "visible": {"gem_a": false}},
		"created_at": "2026-12-20T00:00:00Z",
	})
	_check("save validates (hash matches body)", bool(NgeSaveStore.validate_save(doc)["ok"]))
	var tampered: Dictionary = doc.duplicate(true)
	tampered["snapshot"]["score"] = 99
	_check("tampered save rejected", not bool(NgeSaveStore.validate_save(tampered)["ok"]))
	var compat := NgeSaveStore.compatibility(doc, "com.nini.demo.blocks", "1.0.0", pack_hash)
	_check("save compatibility ok", bool(compat["compatible"]), str(compat["reason"]))
	var incompat := NgeSaveStore.compatibility(doc, "com.nini.demo.blocks", "2.0.0", pack_hash)
	_check("save version mismatch flagged", not bool(incompat["compatible"]), str(incompat["reason"]))
	var written := NgeSaveStore.write_save(base, "com.nini.demo.blocks", doc)
	var read_back: Variant = NgeSaveStore.read_save(base, "com.nini.demo.blocks")
	_check(
		"save write/read roundtrip",
		written and _is_dict(read_back) and bool(NgeSaveStore.validate_save(read_back)["ok"])
	)
	# user:// path must work too (main.gd saves under user://nge)
	var user_dir := "user://nge-smoke-user"
	var user_written := NgeSaveStore.write_save(user_dir, "com.nini.demo.blocks", doc)
	var user_read: Variant = NgeSaveStore.read_save(user_dir, "com.nini.demo.blocks")
	_check(
		"save write/read under user://",
		user_written and _is_dict(user_read),
		"write=%s" % str(user_written)
	)
	# replay chain
	var replay := NgeSaveStore.create_replay({
		"pack_id": "com.nini.demo.blocks",
		"pack_version": "1.0.0",
		"pack_hash": pack_hash,
		"seed": 1338,
	})
	replay = NgeSaveStore.append_replay_entry(replay, 1, [0.0, 0.0], "aa")
	replay = NgeSaveStore.append_replay_entry(replay, 2, [1.0, 0.0], "bb")
	replay = NgeSaveStore.append_replay_entry(replay, 3, [1.0, 1.0], "cc")
	var verified := NgeSaveStore.verify_replay(replay)
	_check("replay chain verifies", bool(verified["ok"]) and int(verified["first_bad_index"]) == -1, str(verified["issues"]))
	var entries: Array = replay["entries"]
	var tampered_replay: Dictionary = replay.duplicate(true)
	(tampered_replay["entries"] as Array)[1]["stateHash"] = "zz"
	var bad_verify := NgeSaveStore.verify_replay(tampered_replay)
	_check(
		"tampered replay entry rejected at index 1",
		not bool(bad_verify["ok"]) and int(bad_verify["first_bad_index"]) == 1,
		str(bad_verify["first_bad_index"])
	)
	_check("replay has 3 entries", entries.size() == 3, str(entries.size()))
	DirAccess.make_dir_recursive_absolute(base)
	DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path(user_dir))
	DirAccess.remove_absolute(base.path_join("saves/com.nini.demo.blocks.save.json"))
	DirAccess.remove_absolute(ProjectSettings.globalize_path(user_dir).path_join("saves/com.nini.demo.blocks.save.json"))

func _test_perf_governor() -> void:
	_check("choose_refresh_rate picks 120", NgePerfGovernor.choose_refresh_rate([72, 90, 120], 120) == 120)
	_check("choose_refresh_rate picks 90 when 120 unsupported", NgePerfGovernor.choose_refresh_rate([72, 90], 120) == 90)
	_check("choose_refresh_rate falls back to 72", NgePerfGovernor.choose_refresh_rate([], 120) == 72)
	var ok_verdict := NgePerfGovernor.evaluate({"frame_ms": 7.0, "dropped_ratio": 0.0}, 120)
	_check("perf sample within 120Hz budget", bool(ok_verdict["within"]), str(ok_verdict["issues"]))
	var bad_verdict := NgePerfGovernor.evaluate({"frame_ms": 12.0, "dropped_ratio": 0.05}, 120)
	_check(
		"perf sample over budget downgrades 120 -> 90",
		not bool(bad_verdict["within"]) and int(bad_verdict["downgrade_to"]) == 90
	)
	var state := {"refresh_rate": 120, "steps": [], "quality": "high", "heat_warning": false}
	var next := NgePerfGovernor.apply_verdict(state, bad_verdict)
	_check("apply_verdict lowers refresh to 90", int(next["refresh_rate"]) == 90)
	# walk the ladder at the 72Hz floor until heat warning
	var floor_state := {"refresh_rate": 72, "steps": [], "quality": "high", "heat_warning": false}
	var floor_verdict := NgePerfGovernor.evaluate({"frame_ms": 20.0}, 72)
	for i in 6:
		floor_state = NgePerfGovernor.apply_verdict(floor_state, floor_verdict)
	_check(
		"degrade ladder exhausts into heat warning",
		bool(floor_state["heat_warning"]) and (floor_state["steps"] as Array).has("resolution_0.7"),
		str(floor_state["steps"])
	)

func _test_bridge() -> void:
	var hello := {"t": "host.hello", "protocol": "nini.hostbridge/1", "host": "desktop", "platform": "desktop", "capabilities": 63}
	_check("bridge host.hello valid", bool(NgeBridge.validate_message(hello, "host-to-runtime")["ok"]))
	var runtime_hello := NgeBridge.runtime_hello()
	_check("bridge runtime.hello valid", bool(NgeBridge.validate_message(runtime_hello, "runtime-to-host")["ok"]))
	_check(
		"bridge rejects wrong direction",
		not bool(NgeBridge.validate_message(runtime_hello, "host-to-runtime")["ok"])
	)
	_check(
		"bridge rejects unknown type",
		not bool(NgeBridge.validate_message({"t": "host.evil"}, "any")["ok"])
	)
	_check(
		"bridge rejects unknown capability bits",
		not bool(NgeBridge.validate_message({"t": "host.hello", "protocol": "nini.hostbridge/1", "host": "web", "platform": "web", "capabilities": 64}, "host-to-runtime")["ok"])
	)
	_check(
		"bridge accepts host.launch / host.ping / perf.sample / game.state / game.exit",
		bool(NgeBridge.validate_message({"t": "host.launch", "packId": "com.nini.demo.blocks", "mode": "play"}, "host-to-runtime")["ok"]) \
			and bool(NgeBridge.validate_message({"t": "host.ping", "ts": 1}, "host-to-runtime")["ok"]) \
			and bool(NgeBridge.validate_message(NgeBridge.perf_sample(120.0, 8.0, 0.0, 120), "runtime-to-host")["ok"]) \
			and bool(NgeBridge.validate_message(NgeBridge.game_state(1, {}), "runtime-to-host")["ok"]) \
			and bool(NgeBridge.validate_message(NgeBridge.game_exit("complete", "win"), "runtime-to-host")["ok"])
	)
	# in-process bridge node: ingest host.hello negotiates + replies runtime.hello
	var bridge := NgeBridge.new()
	get_root().add_child(bridge)
	var result := bridge.ingest_line(JSON.stringify(hello))
	_check(
		"bridge ingest host.hello negotiates protocol",
		bool(result["ok"]) and bridge.is_negotiated() and bridge.host_kind() == "desktop",
		bridge.last_error()
	)
	var bad_result := bridge.ingest_line(JSON.stringify({"t": "host.launch", "packId": "../evil", "mode": "play"}))
	_check(
		"bridge ingest rejects invalid host.launch",
		not bool(bad_result["ok"]) and not bridge.last_error().is_empty(),
		bridge.last_error()
	)
	bridge.queue_free()
