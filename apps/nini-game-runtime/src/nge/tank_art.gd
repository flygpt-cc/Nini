class_name NgeTankArt
extends RefCounted
## Procedural 3D art for the Copper Bay tank pack.
##
## Everything is built from Godot primitive meshes (`BoxMesh`, `CylinderMesh`,
## `PlaneMesh`, `QuadMesh`, `SphereMesh`, `MultiMesh`) and `StandardMaterial3D`
## coloured from the pack's `gameplay.theme` / `gameplay.map.visual` JSON — no
## textures, models, fonts or other third-party assets are shipped.

static func color_of(value: Variant, fallback_hex: String = "#ffffff") -> Color:
	if typeof(value) == TYPE_STRING and not str(value).is_empty():
		return Color.from_string(str(value), Color.from_string(fallback_hex, Color.WHITE))
	return Color.from_string(fallback_hex, Color.WHITE)

static func _theme_color(theme: Dictionary, key: String, fallback: String) -> String:
	var value: Variant = theme.get(key, fallback)
	if typeof(value) == TYPE_STRING and not str(value).is_empty():
		return str(value)
	return fallback

static func make_ctx(theme: Dictionary, allow_shadow: bool) -> Dictionary:
	return {"theme": theme, "shadow": allow_shadow, "mats": {}, "meshes": {}, "unshaded": {}}

static func material(ctx: Dictionary, hex: String, emissive: bool = false) -> StandardMaterial3D:
	var key := hex + ("|e" if emissive else "")
	var cache: Dictionary = ctx["mats"]
	if cache.has(key):
		return cache[key]
	var m := StandardMaterial3D.new()
	m.albedo_color = Color.from_string(hex, Color.WHITE)
	m.roughness = 0.78
	m.metallic = 0.12
	if emissive:
		m.emission_enabled = true
		m.emission = m.albedo_color
		m.emission_energy_multiplier = 0.85
	cache[key] = m
	return m

static func unshaded_material(ctx: Dictionary, hex: String, additive: bool = false, billboard: bool = false) -> StandardMaterial3D:
	var key := "%s|u%s%s" % [hex, "|a" if additive else "", "|b" if billboard else ""]
	var cache: Dictionary = ctx["unshaded"]
	if cache.has(key):
		return cache[key]
	var m := StandardMaterial3D.new()
	m.albedo_color = Color.from_string(hex, Color.WHITE)
	m.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	m.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	if additive:
		m.blend_mode = BaseMaterial3D.BLEND_MODE_ADD
	if billboard:
		m.billboard_mode = BaseMaterial3D.BILLBOARD_ENABLED
		m.billboard_keep_scale = true
	m.roughness = 1.0
	m.metallic = 0.0
	cache[key] = m
	return m

static func _box_mesh(ctx: Dictionary) -> BoxMesh:
	var meshes: Dictionary = ctx["meshes"]
	if not meshes.has("box"):
		var box := BoxMesh.new()
		box.size = Vector3.ONE
		meshes["box"] = box
	return meshes["box"]

static func _cyl_mesh(ctx: Dictionary, segments: int = 12) -> CylinderMesh:
	var meshes: Dictionary = ctx["meshes"]
	var key := "cyl%d" % segments
	if not meshes.has(key):
		var cyl := CylinderMesh.new()
		cyl.top_radius = 0.5
		cyl.bottom_radius = 0.5
		cyl.height = 1.0
		cyl.radial_segments = segments
		cyl.rings = 1
		meshes[key] = cyl
	return meshes[key]

static func add_box(
	ctx: Dictionary,
	parent: Node3D,
	hex: String,
	pos: Vector3,
	size: Vector3,
	rot: Vector3 = Vector3.ZERO,
	cast_shadow: bool = true,
	emissive: bool = false
) -> MeshInstance3D:
	var mi := MeshInstance3D.new()
	mi.mesh = _box_mesh(ctx)
	mi.material_override = material(ctx, hex, emissive)
	mi.position = pos
	mi.scale = size
	mi.rotation = rot
	mi.cast_shadow = (
		GeometryInstance3D.SHADOW_CASTING_SETTING_ON
		if (cast_shadow and bool(ctx["shadow"]))
		else GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	)
	parent.add_child(mi)
	return mi

## `diameter` = x/z size, `height` = y size. Rotate for barrels / wheels.
static func add_cyl(
	ctx: Dictionary,
	parent: Node3D,
	hex: String,
	pos: Vector3,
	diameter: float,
	height: float,
	rot: Vector3 = Vector3.ZERO,
	cast_shadow: bool = true,
	segments: int = 12,
	emissive: bool = false
) -> MeshInstance3D:
	var mi := MeshInstance3D.new()
	mi.mesh = _cyl_mesh(ctx, segments)
	mi.material_override = material(ctx, hex, emissive)
	mi.position = pos
	mi.scale = Vector3(diameter, height, diameter)
	mi.rotation = rot
	mi.cast_shadow = (
		GeometryInstance3D.SHADOW_CASTING_SETTING_ON
		if (cast_shadow and bool(ctx["shadow"]))
		else GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	)
	parent.add_child(mi)
	return mi

static func add_quad(ctx: Dictionary, parent: Node3D, hex: String, pos: Vector3, size: Vector2, billboard: bool = true) -> MeshInstance3D:
	var mi := MeshInstance3D.new()
	var quad := QuadMesh.new()
	quad.size = Vector2(1.0, 1.0)
	mi.mesh = quad
	mi.material_override = unshaded_material(ctx, hex, false, billboard)
	mi.position = pos
	mi.scale = Vector3(size.x, size.y, 1.0)
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	parent.add_child(mi)
	return mi

static func _house(ctx: Dictionary, parent: Node3D, x: float, z: float, w: float, d: float, h: float, theme: Dictionary, cfg: Dictionary) -> void:
	var stone := _theme_color(theme, "stone", "#877967")
	var stone_light := _theme_color(theme, "stoneLight", "#cfb995")
	var plaster := _theme_color(theme, "plaster", "#efdbaf")
	var timber := _theme_color(theme, "timber", "#513627")
	var roof := _theme_color(theme, "roof", "#ba6242")
	var roof_edge := _theme_color(theme, "roofEdge", "#593526")
	var door := _theme_color(theme, "door", "#34271f")
	var window_col := _theme_color(theme, "window", "#283335")
	var wood := _theme_color(theme, "wood", "#795136")
	var base := h * 0.52
	add_box(ctx, parent, stone, Vector3(x, base * 0.5, z), Vector3(w, base, d))
	add_box(ctx, parent, plaster, Vector3(x, (base + h) * 0.5, z), Vector3(w, h - base, d))
	add_box(ctx, parent, timber, Vector3(x, base, z), Vector3(w + 0.28, 0.24, d + 0.28))
	add_box(ctx, parent, timber, Vector3(x, h, z), Vector3(w + 0.28, 0.24, d + 0.28))
	for s: float in [-1.0, 1.0]:
		var front := z + s * d * 0.5
		# corner posts + door + shutters on both long walls
		for sign_x: float in [-1.0, 1.0]:
			add_box(ctx, parent, timber, Vector3(x + sign_x * w * 0.5, (base + h) * 0.5, front), Vector3(0.22, h - base, 0.2), Vector3.ZERO, false)
		add_box(ctx, parent, timber, Vector3(x, 1.39, front), Vector3(2.04, 2.78, 0.28), Vector3.ZERO, false)
		add_box(ctx, parent, wood, Vector3(x, 1.25, front + s * 0.06), Vector3(1.7, 2.4, 0.22), Vector3.ZERO, false)
		add_box(ctx, parent, timber, Vector3(x, 1.25, front + s * 0.1), Vector3(0.12, 2.5, 0.12), Vector3.ZERO, false)
		for bay: float in [-3.0, -1.0, 1.0, 3.0]:
			if absf(bay) == 1.0:
				continue
			var center := z + bay * d * 0.125
			var wall_x := x + s * w * 0.5
			add_box(ctx, parent, timber, Vector3(wall_x, (base + h) * 0.5, center), Vector3(0.2, 1.74, 1.34), Vector3.ZERO, false)
			add_box(ctx, parent, window_col, Vector3(wall_x + s * 0.04, (base + h) * 0.5, center), Vector3(0.23, 1.46, 1.08), Vector3.ZERO, false)
		# pitched roof (two slanted tiles) + gable
		var pitch := float(cfg.get("houseRoofPitch", 0.52))
		var roof_w := w * 0.64
		var roof_len := d + 1.0
		for side: float in [-1.0, 1.0]:
			add_box(
				ctx, parent, roof,
				Vector3(x + side * w * 0.25, h + w * 0.14, z),
				Vector3(roof_w, 0.28, roof_len),
				Vector3(0.0, 0.0, -side * pitch)
			)
		add_box(ctx, parent, roof_edge, Vector3(x, h + w * 0.29, z), Vector3(0.35, 0.36, roof_len + 0.1))
		# chimney
		var ch_h := float(cfg.get("houseChimneyHeight", 4.0))
		add_box(ctx, parent, stone_light, Vector3(x + w * 0.25, h + ch_h * 0.38, z + d * 0.25), Vector3(0.95, ch_h, 0.95))
	add_box(ctx, parent, timber, Vector3(x, h + w * 0.14, z + d * 0.5), Vector3(w * 0.9, 0.22, 0.22), Vector3.ZERO, false)

static func _keep(ctx: Dictionary, parent: Node3D, x: float, z: float, radius: float, height: float, theme: Dictionary, cfg: Dictionary) -> void:
	var keep := _theme_color(theme, "keep", "#d4be9e")
	var band := _theme_color(theme, "keepBand", "#b69c79")
	var flag := _theme_color(theme, "keepFlag", "#a43d2b")
	var timber := _theme_color(theme, "timber", "#513627")
	add_cyl(ctx, parent, keep, Vector3(x, height * 0.5, z), radius * 2.0, height, Vector3.ZERO, true, 24)
	for y: float in [height * 0.48, height - 0.7, height]:
		add_cyl(ctx, parent, band, Vector3(x, y, z), radius * 2.0 + 0.5, 0.33, Vector3.ZERO, false, 24)
	var crenels := 8
	for j in crenels:
		var a := TAU * float(j) / float(crenels)
		add_box(
			ctx, parent, keep,
			Vector3(x + radius * cos(a), height + 0.7, z + radius * sin(a)),
			Vector3(0.96, 1.4, 0.96), Vector3.ZERO, false
		)
	# doorway + flag pole
	add_box(ctx, parent, timber, Vector3(x, height - 3.1, z), Vector3(1.75, 3.3, 0.3), Vector3.ZERO, false)
	var pole := float(cfg.get("keepFlagHeight", 5.0))
	add_box(ctx, parent, timber, Vector3(x, height + 2.3, z), Vector3(0.14, pole, 0.14), Vector3.ZERO, false)
	add_box(ctx, parent, flag, Vector3(x + 1.0, height + 4.0, z), Vector3(2.0, 1.35, 0.08), Vector3.ZERO, false)

static func _tree(ctx: Dictionary, parent: Node3D, x: float, z: float, height: float, theme: Dictionary) -> void:
	var bark := _theme_color(theme, "treeBark", "#644d37")
	var leaf_a := _theme_color(theme, "treeLeafA", "#47632a")
	var leaf_b := _theme_color(theme, "treeLeafB", "#617826")
	var leaf_c := _theme_color(theme, "treeLeafC", "#799034")
	var trunk_h := height * 0.5
	add_cyl(ctx, parent, bark, Vector3(x, trunk_h * 0.5, z), height * 0.07, trunk_h, Vector3.ZERO, true, 8)
	var tints := [leaf_a, leaf_b, leaf_c]
	var layers := 3
	for layer in layers:
		var k := float(layer) / float(layers - 1)
		var r := height * lerpf(0.42, 0.2, k)
		var y := height * lerpf(0.5, 0.92, k)
		add_cyl(ctx, parent, str(tints[layer % tints.size()]), Vector3(x, y, z), r * 2.0, height * 0.32, Vector3.ZERO, true, 8)

static func _wall_block(ctx: Dictionary, parent: Node3D, x: float, z: float, w: float, d: float, h: float, theme: Dictionary) -> void:
	var stone := _theme_color(theme, "stone", "#877967")
	var cap := _theme_color(theme, "cap", "#b8a78d")
	add_box(ctx, parent, stone, Vector3(x, h * 0.5, z), Vector3(w, h, d))
	add_box(ctx, parent, cap, Vector3(x, h + 0.13, z), Vector3(w + 0.25, 0.26, d + 0.25), Vector3.ZERO, false)

## Build the whole static 3D battlefield under `parent`.
## Returns `{ctx, props: int, ground: MeshInstance3D}`.
static func build_world(parent: Node3D, map_cfg: Dictionary, theme: Dictionary, allow_shadow: bool, low_quality: bool, rng_seed: int) -> Dictionary:
	var ctx := make_ctx(theme, allow_shadow)
	var visual: Dictionary = map_cfg.get("visual", {}) if typeof(map_cfg.get("visual", {})) == TYPE_DICTIONARY else {}
	var field_size := float(map_cfg.get("fieldSize", 128.0))
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed
	var props := 0

	# ground meadow plane
	var ground := MeshInstance3D.new()
	ground.name = "Ground"
	var plane := PlaneMesh.new()
	plane.size = Vector2(field_size, field_size)
	ground.mesh = plane
	ground.material_override = material(ctx, _theme_color(theme, "grass", "#859358"))
	ground.position = Vector3(0.0, 0.0, 0.0)
	ground.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	parent.add_child(ground)
	props += 1

	# worn lanes (gravel roads) matching the meadow wheel paths
	var road_hex := _theme_color(theme, "road", "#a08a68")
	var road_w := float(visual.get("roadWidth", 5.0))
	var road_len := float(visual.get("roadLength", 120.0))
	var road_y := 0.025
	for lane in visual.get("roadLanesX", [-22, 0, 22]):
		add_box(ctx, parent, road_hex, Vector3(float(lane), road_y, 0.0), Vector3(road_w, 0.03, road_len), Vector3.ZERO, false)
		props += 1
	for lane in visual.get("roadLanesZ", [-30, 0, 30]):
		add_box(ctx, parent, road_hex, Vector3(0.0, road_y + 0.005, float(lane)), Vector3(road_len, 0.03, road_w), Vector3.ZERO, false)
		props += 1

	# blocks: houses (h > 4) and low walls / trees
	var blocks: Variant = map_cfg.get("blocks", [])
	if typeof(blocks) == TYPE_ARRAY:
		for raw in blocks:
			if typeof(raw) != TYPE_DICTIONARY:
				continue
			var b: Dictionary = raw
			var x := float(b.get("x", 0.0))
			var z := float(b.get("z", 0.0))
			var w := float(b.get("w", 1.0))
			var d := float(b.get("d", 1.0))
			var h := float(b.get("h", 1.0))
			if h > 4.0:
				_house(ctx, parent, x, z, w, d, h, theme, visual)
				props += 8
			else:
				_wall_block(ctx, parent, x, z, w, d, h, theme)
				props += 1
				if maxf(w, d) <= 9.0:
					_tree(ctx, parent, x, z, float(visual.get("treeInnerHeight", 9.0)), theme)
					props += 1

	# outer castle keeps
	var keep_positions: Variant = visual.get("keepPositions", [])
	if typeof(keep_positions) == TYPE_ARRAY:
		for raw in keep_positions:
			if typeof(raw) != TYPE_ARRAY or (raw as Array).size() < 2:
				continue
			_keep(
				ctx, parent, float(raw[0]), float(raw[1]),
				float(visual.get("keepRadius", 4.6)),
				float(visual.get("keepHeight", 15.0)),
				theme, visual
			)
			props += 4

	# outer castle walls at z = +-outerWallZ with merlons
	var wall_z := float(visual.get("outerWallZ", 51.0))
	var wall_step := float(visual.get("outerWallXStep", 4.0))
	var wall_count := int(visual.get("outerWallCount", 21))
	var wall_h := float(visual.get("outerWallHeight", 8.0))
	var wall_d := float(visual.get("outerWallDepth", 3.0))
	var stone := _theme_color(theme, "stone", "#877967")
	var cap := _theme_color(theme, "cap", "#b8a78d")
	for side: float in [-1.0, 1.0]:
		var span := wall_step * float(wall_count - 1)
		add_box(ctx, parent, stone, Vector3(0.0, wall_h * 0.5, side * wall_z), Vector3(span + 4.0, wall_h, wall_d))
		props += 1
		var merlons := int(visual.get("wallMerlons", 11))
		var start_x := -span * 0.5
		for m in merlons:
			var mx := start_x + (span * float(m) / float(maxi(1, merlons - 1)))
			add_box(ctx, parent, cap, Vector3(mx, wall_h + 0.7, side * wall_z), Vector3(2.0, 1.3, wall_d + 0.2), Vector3.ZERO, false)
			props += 1

	# trees around the castle walls
	var tree_step := int(visual.get("lowQualityTreeStep", 2)) if low_quality else 1
	var tree_count := int(visual.get("treeCount", 72))
	var tree_radius := float(visual.get("treeRadius", 44.0))
	var tree_jitter := float(visual.get("treeJitter", 7.0))
	var min_h := float(visual.get("treeMinHeight", 6.0))
	var jitter_h := float(visual.get("treeHeightJitter", 10.0))
	var spacing := float(visual.get("treeSpacing", 4.0))
	var row_spacing := float(visual.get("treeRowSpacing", 5.0))
	var row_count := int(visual.get("treeRowCount", 7))
	var row_z := float(visual.get("treeRowZ", 50.0))
	var per_side := int(round(float(maxi(1, tree_count / 4))))
	for side: float in [-1.0, 1.0]:
		for i in range(-per_side, per_side + 1):
			if tree_step > 1 and posmod(i, tree_step) != 0:
				continue
			var tx := side * (tree_radius + rng.randf() * tree_jitter)
			var tz := float(i) * spacing
			_tree(ctx, parent, tx, tz, min_h + rng.randf() * jitter_h, theme)
			props += 1
		for i in range(-row_count, row_count + 1):
			if tree_step > 1 and posmod(i, tree_step) != 0:
				continue
			_tree(ctx, parent, float(i) * row_spacing, side * row_z, min_h + rng.randf() * jitter_h, theme)
			props += 1

	# distant hills ring
	var hills := int(visual.get("hills", 26))
	if low_quality:
		hills = int(ceil(float(hills) * 0.5))
	var hill_radius := float(visual.get("hillRadius", 75.0))
	var hill_h := float(visual.get("hillHeight", 9.0))
	var hill_w := float(visual.get("hillWidth", 16.0))
	var hills_hex := _theme_color(theme, "hills", "#647861")
	for i in hills:
		var a := TAU * float(i) / float(maxi(1, hills))
		add_cyl(
			ctx, parent, hills_hex,
			Vector3(hill_radius * cos(a), -hill_h * 0.5 + rng.randf() * 2.0, hill_radius * sin(a)),
			hill_w, hill_h + rng.randf() * hill_h, Vector3.ZERO, false, 7
		)
		props += 1

	# grass tufts as one MultiMesh (skip on low quality as a perf degradation)
	var tufts := int(visual.get("grassLowTufts", 120)) if low_quality else int(visual.get("grassTufts", 420))
	if tufts > 0:
		var tuft_mesh := BoxMesh.new()
		tuft_mesh.size = Vector3(0.18, 0.5, 0.62)
		var mm := MultiMesh.new()
		mm.transform_format = MultiMesh.TRANSFORM_3D
		mm.mesh = tuft_mesh
		mm.instance_count = tufts
		var placed := 0
		var guard := 0
		while placed < tufts and guard < tufts * 6:
			guard += 1
			var gx := rng.randf() * 78.0 - 39.0
			var gz := rng.randf() * 86.0 - 43.0
			var on_road := false
			for lane in visual.get("roadLanesX", [-22, 0, 22]):
				if absf(gx - float(lane)) < 3.0:
					on_road = true
			for lane in visual.get("roadLanesZ", [-30, 0, 30]):
				if absf(gz - float(lane)) < 3.0:
					on_road = true
			if on_road:
				continue
			var h := 0.55 + rng.randf() * 0.9
			var basis := Basis(Vector3.UP, rng.randf() * TAU).scaled(Vector3(1.0, h, 1.0))
			mm.set_instance_transform(placed, Transform3D(basis, Vector3(gx, h * 0.25, gz)))
			placed += 1
		mm.instance_count = placed
		var mmi := MultiMeshInstance3D.new()
		mmi.name = "GrassTufts"
		mmi.multimesh = mm
		mmi.material_override = material(ctx, _theme_color(theme, "treeLeafC", "#799034"))
		mmi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		parent.add_child(mmi)
		props += 1

	return {"ctx": ctx, "props": props, "ground": ground}

## Procedural tank model. Front faces -Z (matching the JS rotation.y = -yaw).
## Returns `{root, body, turret, gun, tracks, tag, hp_fill, ctx}`.
static func build_tank(theme: Dictionary, red: bool, allow_shadow: bool, low_quality: bool, name: String, track_yaw: float = 0.0) -> Dictionary:
	var ctx := make_ctx(theme, allow_shadow)
	var hull := _theme_color(theme, "redHull" if red else "blueHull", "#747f59")
	var trim := _theme_color(theme, "redTrim" if red else "blueTrim", "#63d7ff")
	var steel := _theme_color(theme, "steel", "#293847")
	var rubber := _theme_color(theme, "rubber", "#182029")
	var armor := _theme_color(theme, "armor", "#a4ad7c")
	var amber := _theme_color(theme, "amber", "#ffb22e")
	var headlight := _theme_color(theme, "headlight", "#ffeeb8")
	var taillight := _theme_color(theme, "taillight", "#ff5637")
	var cupola := _theme_color(theme, "redArmorTint", "#ffc7ac") if red else _theme_color(theme, "white", "#ffffff")
	var lug := _theme_color(theme, "trackLug", "#687686")
	var wheel := _theme_color(theme, "wheel", "#88939e")

	var root := Node3D.new()
	root.name = "Tank_%s" % name
	var body := Node3D.new()
	body.name = "Body"
	root.add_child(body)
	var turret := Node3D.new()
	turret.name = "Turret"
	root.add_child(turret)
	var gun := Node3D.new()
	gun.name = "Gun"
	turret.add_child(gun)

	# hull
	add_box(ctx, body, steel, Vector3(0.0, 0.87, 0.0), Vector3(2.55, 0.92, 3.8))
	add_box(ctx, body, armor, Vector3(0.0, 1.24, 0.0), Vector3(2.9, 0.46, 3.96))
	add_box(ctx, body, hull, Vector3(0.0, 1.0, -1.9), Vector3(2.8, 0.58, 0.6), Vector3(-0.45, 0.0, 0.0))
	add_box(ctx, body, hull, Vector3(0.0, 1.0, 1.9), Vector3(2.8, 0.58, 0.6), Vector3(0.45, 0.0, 0.0))
	add_box(ctx, body, steel, Vector3(0.0, 1.49, 1.5), Vector3(1.6, 0.12, 0.7), Vector3.ZERO, false)
	var tracks: Array = []
	for side: float in [-1.0, 1.0]:
		var sx := side * 1.26
		add_box(ctx, body, rubber, Vector3(sx, 0.59, 0.0), Vector3(0.66, 1.08, 4.0))
		add_box(ctx, body, armor, Vector3(sx, 1.22, 0.0), Vector3(0.78, 0.18, 4.15))
		add_box(ctx, body, trim, Vector3(sx, 1.326, 0.0), Vector3(0.18, 0.035, 4.0), Vector3.ZERO, false)
		add_box(ctx, body, taillight, Vector3(sx, 1.1, 2.04), Vector3(0.46, 0.17, 0.08), Vector3.ZERO, false)
		add_box(ctx, body, headlight, Vector3(sx, 1.13, -2.09), Vector3(0.36, 0.2, 0.12), Vector3.ZERO, false)
		# road wheels
		var wheels := 3 if low_quality else 5
		for j in wheels:
			var wz := -1.55 + float(j) * (3.1 / float(maxi(1, wheels - 1)))
			add_cyl(ctx, body, wheel, Vector3(side * 1.68, 0.59, wz), 0.46, 0.16, Vector3(0.0, 0.0, PI * 0.5), false, 10)
		# animatable track lugs (child of root so body width scaling stays separate)
		var track := Node3D.new()
		track.name = "Track%d" % (0 if side < 0.0 else 1)
		root.add_child(track)
		for i in 4:
			var ly := 0.15 + float(i) * 0.22
			add_box(ctx, track, lug, Vector3(side * 1.26, ly, 2.05), Vector3(0.65, 0.095, 0.05), Vector3.ZERO, false)
			add_box(ctx, track, lug, Vector3(side * 1.26, ly, -2.05), Vector3(0.65, 0.095, 0.05), Vector3.ZERO, false)
		track.rotation.y = track_yaw
		tracks.append(track)

	# turret
	add_cyl(ctx, turret, steel, Vector3(0.0, 1.56, 0.0), 2.2, 0.22, Vector3.ZERO, true, 12)
	add_cyl(ctx, turret, cupola, Vector3(0.0, 1.93, 0.0), 1.17, 0.7, Vector3.ZERO, true, 12)
	add_cyl(ctx, turret, steel, Vector3(0.0, 2.32, 0.16), 0.51, 0.12, Vector3.ZERO, false, 10)
	add_box(ctx, turret, hull, Vector3(0.0, 1.95, 1.06), Vector3(0.76, 0.35, 0.32))
	add_box(ctx, turret, rubber, Vector3(0.0, 1.95, 1.24), Vector3(0.55, 0.26, 0.06), Vector3.ZERO, false)
	add_box(ctx, turret, trim, Vector3(0.0, 2.0, 1.25), Vector3(0.5, 0.05, 0.04), Vector3.ZERO, false)
	add_box(ctx, turret, steel, Vector3(-0.55, 2.32, -0.42), Vector3(0.52, 0.32, 0.36))
	add_box(ctx, turret, trim, Vector3(-0.55, 2.35, -0.61), Vector3(0.38, 0.13, 0.05), Vector3.ZERO, false)
	add_box(ctx, turret, steel, Vector3(0.68, 2.65, 0.38), Vector3(0.045, 1.15, 0.045), Vector3.ZERO, false)
	for side: float in [-1.0, 1.0]:
		add_box(ctx, turret, steel, Vector3(side * 0.66, 1.88, 0.85), Vector3(0.42, 0.45, 0.36))
		add_box(ctx, turret, trim, Vector3(side * 0.66, 1.97, 1.045), Vector3(0.29, 0.08, 0.05), Vector3.ZERO, false)
		add_cyl(ctx, turret, steel, Vector3(side * 1.05, 2.12, 0.35), 0.11, 0.48, Vector3(0.0, 0.0, -side * 0.62), false, 8)

	# main gun (barrel along -Z)
	add_cyl(ctx, gun, steel, Vector3(0.0, 1.95, -2.05), 0.34, 2.8, Vector3(PI * 0.5, 0.0, 0.0), true, 12)
	add_cyl(ctx, gun, hull, Vector3(0.0, 1.95, -1.25), 0.7, 1.0, Vector3(PI * 0.5, 0.0, 0.0), true, 12)
	add_box(ctx, gun, steel, Vector3(0.0, 1.95, -3.35), Vector3(0.55, 0.5, 0.66))
	add_box(ctx, gun, amber, Vector3(0.0, 1.95, -3.15), Vector3(0.5, 0.47, 0.09), Vector3.ZERO, false, true)
	for side: float in [-1.0, 1.0]:
		for mz in [-3.54, -3.32]:
			add_box(ctx, gun, "#121917", Vector3(side * 0.24, 1.95, mz), Vector3(0.02, 0.23, 0.1), Vector3.ZERO, false)

	# floating name tag + hp bar (billboarded, visible for bots)
	var tag_color := _theme_color(theme, "tagRed", "#ff987f") if red else _theme_color(theme, "tagBlue", "#85ebff")
	var tag := Label3D.new()
	tag.name = "Tag"
	tag.text = name
	tag.billboard = BaseMaterial3D.BILLBOARD_ENABLED
	tag.font_size = 44
	tag.pixel_size = 0.014
	tag.outline_size = 10
	tag.modulate = Color.from_string(tag_color, Color.WHITE)
	tag.outline_modulate = Color(0.02, 0.05, 0.08, 0.9)
	tag.position = Vector3(0.0, 3.95, 0.0)
	tag.no_depth_test = false
	tag.visible = false
	root.add_child(tag)
	var hp_fill := add_quad(ctx, root, tag_color, Vector3(0.0, 3.45, 0.0), Vector2(1.6, 0.16), true)
	hp_fill.name = "HpFill"
	hp_fill.visible = false

	return {
		"root": root, "body": body, "turret": turret, "gun": gun,
		"tracks": tracks, "tag": tag, "hp_fill": hp_fill, "ctx": ctx,
		"red": red
	}

## Apply the selected chassis / gun proportions to the hero tank (and reset
## the display scale used in the garage preview).
static func equip_tank(model: Dictionary, width_scale: float, barrel_width: float, barrel_length: float) -> void:
	if model.is_empty():
		return
	var body: Node3D = model.get("body", null)
	if body != null:
		body.scale = Vector3(width_scale, 1.0, 1.0)
	for track in model.get("tracks", []):
		if track is Node3D:
			(track as Node3D).scale = Vector3(width_scale, 1.0, 1.0)
	var gun: Node3D = model.get("gun", null)
	if gun != null:
		gun.scale = Vector3(barrel_width, 1.0, barrel_length)

static func build_flag(ctx: Dictionary, theme: Dictionary) -> MeshInstance3D:
	var amber := _theme_color(theme, "amber", "#ffb22e")
	var mi := MeshInstance3D.new()
	var box := BoxMesh.new()
	box.size = Vector3.ONE
	mi.mesh = box
	mi.material_override = material(ctx, amber, true)
	mi.scale = Vector3(0.26, 0.16, 1.3)
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	return mi

static func make_mine_marker(theme: Dictionary, allow_shadow: bool) -> Node3D:
	var ctx := make_ctx(theme, allow_shadow)
	var root := Node3D.new()
	root.name = "MineMarker"
	add_cyl(ctx, root, _theme_color(theme, "steel", "#293847"), Vector3(0.0, 0.15, 0.0), 0.82, 0.22, Vector3.ZERO, true, 12)
	add_cyl(ctx, root, _theme_color(theme, "amber", "#ffb22e"), Vector3(0.0, 0.28, 0.0), 0.62, 0.07, Vector3.ZERO, false, 12, true)
	root.visible = false
	return root

## Expandable smoke / burst billboard pool; each entry can fade independently.
static func make_puff_pool(parent: Node3D, theme: Dictionary, count: int) -> Array:
	var pool: Array = []
	if count <= 0:
		return pool
	var sphere := SphereMesh.new()
	sphere.radius = 0.5
	sphere.height = 1.0
	sphere.radial_segments = 8
	sphere.rings = 4
	for i in count:
		var mi := MeshInstance3D.new()
		mi.name = "Puff%d" % i
		mi.mesh = sphere
		var mat := StandardMaterial3D.new()
		mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
		mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		mat.albedo_color = Color(1, 1, 1, 0)
		mi.material_override = mat
		mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		mi.visible = false
		parent.add_child(mi)
		pool.append({"node": mi, "mat": mat})
	return pool

static func make_shell_mesh(theme: Dictionary) -> MeshInstance3D:
	var ctx := make_ctx(theme, false)
	var mi := MeshInstance3D.new()
	mi.name = "Shell"
	var box := BoxMesh.new()
	box.size = Vector3.ONE
	mi.mesh = box
	mi.material_override = material(ctx, "#ffec6a", true)
	mi.scale = Vector3(0.13, 0.13, 0.66)
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	mi.visible = false
	return mi
