class_name NgeSceneLoader
extends RefCounted
## Builds a Godot node tree from a pack scene JSON (`nge.scene/1`).
##
## Everything is data: positions, scales, colors, primitive meshes, lights and
## whitelisted behaviors. Remote packs never ship GDScript/C#/WASM/shaders, so
## there is nothing here that instantiates a script from pack content.

static func _color(value: Variant, fallback: Color) -> Color:
	if typeof(value) != TYPE_STRING:
		return fallback
	var text := str(value)
	if text.is_empty():
		return fallback
	return Color.from_string(text, fallback)

static func _vec3(value: Variant, fallback: Vector3 = Vector3.ZERO) -> Vector3:
	if typeof(value) != TYPE_ARRAY or value.size() != 3:
		return fallback
	return Vector3(float(value[0]), float(value[1]), float(value[2]))

static func _sanitize_name(raw: String) -> String:
	var out := ""
	for index in raw.length():
		var ch := raw.substr(index, 1)
		if ch.is_valid_identifier() or ch == "_" or (ch >= "0" and ch <= "9"):
			out += ch
		else:
			out += "_"
	if out.is_empty() or (out >= "0" and out <= "9"):
		out = "e_" + out
	return out

static func mesh_for(name: String) -> Mesh:
	match name:
		"quad":
			return QuadMesh.new()
		"plane":
			var plane := PlaneMesh.new()
			plane.size = Vector2(1.0, 1.0)
			return plane
		"sphere":
			var sphere := SphereMesh.new()
			sphere.radius = 0.5
			sphere.height = 1.0
			sphere.radial_segments = 16
			sphere.rings = 8
			return sphere
		"capsule":
			var capsule := CapsuleMesh.new()
			capsule.radius = 0.4
			capsule.height = 1.0
			capsule.radial_segments = 16
			capsule.rings = 6
			return capsule
		"cylinder":
			var cylinder := CylinderMesh.new()
			cylinder.top_radius = 0.5
			cylinder.bottom_radius = 0.5
			cylinder.height = 1.0
			cylinder.radial_segments = 16
			return cylinder
		_:
			var box := BoxMesh.new()
			box.size = Vector3.ONE
			return box

static func _make_material(color: Color, emissive: bool, transparency: float) -> StandardMaterial3D:
	var material := StandardMaterial3D.new()
	material.albedo_color = color
	material.roughness = 0.8
	if emissive:
		material.emission_enabled = true
		material.emission = color
		material.emission_energy_multiplier = 0.6
	if transparency > 0.0:
		material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		material.albedo_color.a = clampf(1.0 - transparency, 0.0, 1.0)
	return material

static func _build_environment(scene: Dictionary) -> Environment:
	var env := Environment.new()
	env.background_mode = Environment.BG_COLOR
	env.background_color = _color(scene.get("background", null), Color(0.05, 0.06, 0.09))
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	var ambient: Variant = scene.get("ambient", {})
	if typeof(ambient) == TYPE_DICTIONARY:
		env.ambient_light_color = _color(ambient.get("color", null), Color.WHITE)
		env.ambient_light_energy = float(ambient.get("energy", 0.6))
	else:
		env.ambient_light_color = Color.WHITE
		env.ambient_light_energy = 0.6
	# Mobile renderer: heavy post-processing stays off on PICO (design §4.2).
	env.ssao_enabled = false
	env.ssr_enabled = false
	env.glow_enabled = false
	env.fog_enabled = false
	return env

static func _build_camera(root: Node3D, scene: Dictionary) -> Camera3D:
	var camera := Camera3D.new()
	camera.name = "NgeCamera"
	var config: Variant = scene.get("camera", {})
	if typeof(config) == TYPE_DICTIONARY:
		camera.position = _vec3(config.get("position", null), Vector3(0.0, 1.5, 6.0))
		var target := _vec3(config.get("target", null), Vector3.ZERO)
		if camera.position.distance_to(target) > 0.001:
			camera.look_at_from_position(camera.position, target, Vector3.UP)
		var dimension := str(scene.get("dimension", "3d"))
		if dimension == "2d":
			camera.projection = Camera3D.PROJECTION_ORTHOGONAL
			camera.size = float(config.get("size", 8.0))
		else:
			camera.fov = float(config.get("fov", 60.0))
	else:
		camera.position = Vector3(0.0, 1.5, 6.0)
		camera.look_at(Vector3.ZERO, Vector3.UP)
	camera.current = true
	root.add_child(camera)
	return camera

static func _build_light(root: Node3D, scene: Dictionary, allow_shadow: bool) -> void:
	var config: Variant = scene.get("light", {})
	if typeof(config) != TYPE_DICTIONARY:
		return
	var light := DirectionalLight3D.new()
	light.name = "NgeSun"
	light.rotation_degrees = _vec3(config.get("rotation_deg", null), Vector3(-50.0, 30.0, 0.0))
	light.light_energy = float(config.get("energy", 1.0))
	light.light_color = _color(config.get("color", null), Color.WHITE)
	light.shadow_enabled = allow_shadow and bool(config.get("shadow", false))
	light.set_meta("nge_shadow_allowed", light.shadow_enabled)
	root.add_child(light)

static func _build_entity(entity: Dictionary, allow_shadow: bool) -> Node3D:
	var id := _sanitize_name(str(entity.get("id", "entity")))
	var node := Node3D.new()
	node.name = id
	node.position = _vec3(entity.get("position", null), Vector3.ZERO)
	node.rotation_degrees = _vec3(entity.get("rotation_deg", null), Vector3.ZERO)
	node.scale = _vec3(entity.get("scale", null), Vector3.ONE)
	if entity.has("visible"):
		node.visible = bool(entity["visible"])
	var tags: Variant = entity.get("tags", [])
	if typeof(tags) == TYPE_ARRAY:
		node.set_meta("nge_tags", tags)
	if entity.has("mesh"):
		var mesh_instance := MeshInstance3D.new()
		mesh_instance.name = "Mesh"
		mesh_instance.mesh = mesh_for(str(entity.get("mesh", "box")))
		mesh_instance.material_override = _make_material(
			_color(entity.get("color", null), Color(0.31, 0.76, 0.97)),
			bool(entity.get("emissive", false)),
			float(entity.get("transparency", 0.0))
		)
		mesh_instance.cast_shadow = (
			GeometryInstance3D.SHADOW_CASTING_SETTING_ON
			if allow_shadow and bool(entity.get("cast_shadow", false))
			else GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		)
		node.add_child(mesh_instance)
	var behaviors: Variant = entity.get("behaviors", [])
	if typeof(behaviors) == TYPE_ARRAY and not behaviors.is_empty():
		NgeBehaviors.bind(node, behaviors)
	return node

## Build `scene` under `root`. Returns:
## `{ok, issues, entities: {id: Node3D}, player: Node3D|null, rules: Dictionary, gameplay: NgeActionGame|null}`
##
## A scene may carry a `gameplay` block (`{"kind": "action_zhaoyun", ...}`). It is
## still data only: `NgeActionGame` interprets the JSON numbers, waves, story
## beats and audio patterns — no pack code is loaded. Old scenes without the
## block are built exactly as before (`gameplay` is null).
static func load_scene(root: Node3D, scene: Dictionary, platform: String, allow_shadow: bool, pack_dir: String = "") -> Dictionary:
	var issues: Array = []
	if scene.get("dsl", NgeConstants.SCENE_DSL) != NgeConstants.SCENE_DSL:
		issues.append("scene dsl must be %s" % NgeConstants.SCENE_DSL)
	issues.append_array(NgePerfGovernor.check_scene_budget(scene))
	var entities_raw: Variant = scene.get("entities", [])
	if typeof(entities_raw) != TYPE_ARRAY or entities_raw.is_empty():
		issues.append("scene.entities must be a non-empty array")
	if not issues.is_empty():
		return {"ok": false, "issues": issues, "entities": {}, "player": null, "rules": {}, "gameplay": null}

	for child in root.get_children():
		if child.name != "NgeBridge":
			child.set_process(false)
			child.set_process_input(false)
			child.queue_free()

	var world := Node3D.new()
	world.name = "NgeWorld"
	root.add_child(world)

	var world_env := WorldEnvironment.new()
	world_env.name = "NgeEnvironment"
	world_env.environment = _build_environment(scene)
	world.add_child(world_env)

	_build_camera(world, scene)
	_build_light(world, scene, allow_shadow)

	var entities := {}
	var player: Node3D = null
	for raw in entities_raw:
		if typeof(raw) != TYPE_DICTIONARY:
			continue
		var node := _build_entity(raw, allow_shadow)
		world.add_child(node)
		var id := str(raw.get("id", node.name))
		entities[id] = node
		var tags: Variant = raw.get("tags", [])
		var is_player := id == "player"
		if typeof(tags) == TYPE_ARRAY and tags.has("player"):
			is_player = true
		if is_player and player == null:
			player = node
	var rules_variant: Variant = scene.get("rules", {})
	var rules: Dictionary = rules_variant if typeof(rules_variant) == TYPE_DICTIONARY else {}
	var gameplay: Variant = null
	var gameplay_raw: Variant = scene.get("gameplay", null)
	if typeof(gameplay_raw) == TYPE_DICTIONARY:
		var kind := str((gameplay_raw as Dictionary).get("kind", ""))
		if kind == "action_zhaoyun":
			gameplay = _build_gameplay(root, gameplay_raw, rules, pack_dir)
		elif kind == "action_tank":
			gameplay = _build_tank_gameplay(root, gameplay_raw, rules, platform, allow_shadow)
	return {
		"ok": true,
		"issues": [],
		"entities": entities,
		"player": player,
		"rules": rules,
		"platform": platform,
		"gameplay": gameplay,
	}

## Add the landscape side-scroller action-game layer (`NgeActionGame` Control on a CanvasLayer)
## for a scene that declares a `gameplay` block. Later `host.launch` reloads
## free this layer together with the previous world.
static func _build_gameplay(root: Node3D, gameplay: Dictionary, rules: Dictionary, pack_dir: String) -> NgeActionGame:
	var layer := CanvasLayer.new()
	layer.name = "ActionLayer"
	layer.layer = 10
	root.add_child(layer)
	var game := NgeActionGame.new()
	game.name = "NgeActionGame"
	layer.add_child(game)
	game.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	game.mouse_filter = Control.MOUSE_FILTER_IGNORE
	var seed_value := int(rules.get("seed", 1343))
	var font_rel := str(gameplay.get("font", ""))
	var font_path := ""
	if not font_rel.is_empty() and not pack_dir.is_empty():
		font_path = pack_dir.path_join(font_rel)
	game.setup(gameplay, seed_value, font_path)
	return game

## Add the 3D tank layer (`NgeTankGame` Node3D) for a scene that declares
## `gameplay.kind == "action_tank"`. The tank pack builds its own 3D world
## (environment, sun, chase camera, procedural castle/houses/tanks) plus a HUD
## CanvasLayer; the generic `NgeWorld` layer built from `entities` is retired
## (hidden, its environment detached, its camera off) so two cameras and two
## environments never compete for the viewport. Still data only: every number
## lives in the pack's `gameplay` JSON.
static func _build_tank_gameplay(root: Node3D, gameplay: Dictionary, rules: Dictionary, platform: String, allow_shadow: bool) -> NgeTankGame:
	var generic := root.get_node_or_null("NgeWorld")
	if generic != null and generic is Node3D:
		(generic as Node3D).visible = false
		for child in generic.get_children():
			if child is WorldEnvironment:
				(child as WorldEnvironment).environment = null
			elif child is Camera3D:
				(child as Camera3D).current = false
			elif child is DirectionalLight3D:
				(child as DirectionalLight3D).visible = false
			elif child is CanvasLayer:
				child.visible = false
	var game := NgeTankGame.new()
	game.name = "NgeTankGame"
	root.add_child(game)
	var seed_value := int(rules.get("seed", 1373))
	game.setup(gameplay, seed_value, platform, allow_shadow, true)
	return game
