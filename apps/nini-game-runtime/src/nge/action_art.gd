class_name NgeActionArt
extends RefCounted
## Procedural 2.5D bright anime cel-shaded art helpers for 长坂坡 · 单骑救主 (T1359).
##
## Nothing here touches gameplay state: every function is either a pure math
## helper (perspective ground projection, deterministic decoration builders) or
## a CanvasItem painter that the action game calls from inside `_draw()`.
## Pure helpers are covered by `scripts/action_game_test.gd` headlessly.
##
## T1359 visual direction: bright high-saturation anime / cel-shaded look —
## blue → violet → pink twilight sky with cel-shaded cumulus clouds, huge
## glowing moon, clean blue-violet mountains, vivid teal side terrain, an
## indigo-blue stone road with crisp dark outlines and cyan curb edges, red
## railing / gold post 长坂桥, sakura trees and neon lantern posts, plus rounded
## mobile-game HUD primitives (glossy bars, star badges, crisp white borders).
## Pure 2D primitives only (no textures, no shaders, no external assets).
##
## 2.5D model (no 3D renderer, no external textures):
##   * ground plane: `linear_y` (screen y under the legacy affine mapping) is
##     re-projected with a power curve so far units compress and near units
##     expand, while the player anchor (`ANCHOR_FRAC` of the view) stays fixed;
##   * depth scale: derivative of that curve, normalised to 1.0 at the anchor,
##     clamped to [FAR_SCALE_MIN, NEAR_SCALE_MAX] -> far units smaller, near
##     units larger, shadows/effects scale with it;
##   * trapezoid road: `project_x` scales world x around the lane centre by a
##     sub-linear power of the depth scale, so lane edges converge toward the
##     vanishing point at (360, horizon).

const VIEW_W := 720.0
const HORIZON_FRAC := 0.30
const ANCHOR_FRAC := 0.62
const PERSP_P := 1.32
const FAR_SCALE_MIN := 0.58
const NEAR_SCALE_MAX := 1.30
const PARTICLE_CAP := 180
const MAX_AFTERIMAGES := 10

const FALLBACK_PALETTE := {
	"skyTop": "#2B5CFF", "skyMid": "#7A57FF", "skyBottom": "#FF8FB8", "skyGlow": "#FFD18C",
	"moon": "#FFFBE0", "ember": "#FF9A3C", "ink": "#1E1B57",
	"ground": "#4748C8", "groundFar": "#7B67EA", "groundHi": "#93A6FF",
	"grass": "#17A27A", "grassFar": "#3FD0A2",
	"blood": "#FF4F6A", "armor": "#F4F8FF", "cape": "#FF2E63", "gold": "#FFD43F",
	"enemy": "#C247E6", "enemyFar": "#8A54E8", "boss": "#8F3DFF", "spear": "#DBE9FF",
	"fire": "#FFB23C", "hudBg": "#17256E", "hudBlue": "#2D55E8", "hudLine": "#FFE45C",
	"hudGlow": "#7FE9FF", "text": "#FFFFFF", "muted": "#CFDCFF",
	"hp": "#FF4D6D", "hpBg": "#3B2E86", "progress": "#5CE1FF",
	"baby": "#FFE27A", "sword": "#5CF2FF", "arrow": "#FFD84D", "shadow": "#24165E",
	"outline": "#1B1550", "cloud": "#FFFFFF", "cloudShade": "#B7A4FF", "cloudRim": "#FFD3EA",
	"petal": "#FF9EC4", "lantern": "#FFE082", "bridgeRed": "#FF3D63", "bridgeTile": "#2BD4DA",
	"water": "#3BCBFF", "star": "#FFF4B8", "mountainFar": "#8C7CFF", "mountainMid": "#6A5AE8",
	"mountainNear": "#4A3CC4",
}

# ---------------------------------------------------------------- palette

## Merge the pack's string theme over the fallback palette into Color values.
static func resolve_palette(theme: Dictionary, fallbacks: Dictionary = {}) -> Dictionary:
	var out: Dictionary = {}
	var base := FALLBACK_PALETTE if fallbacks.is_empty() else fallbacks
	for key in base.keys():
		var fb := Color.from_string(str(base[key]), Color.WHITE)
		out[key] = fb
	for key in theme.keys():
		var value: Variant = theme[key]
		if typeof(value) == TYPE_STRING and not str(value).is_empty():
			var fb2 := Color.from_string(str(base.get(key, "#ffffff")), Color.WHITE)
			out[key] = Color.from_string(str(value), fb2)
	return out

## T1359: the anime palette used by the action game (ignores the legacy dark
## midnight theme keys so the art direction is always the bright anime one).
static func anime_palette() -> Dictionary:
	return resolve_palette({}, FALLBACK_PALETTE)

static func alpha(col: Color, a: float) -> Color:
	return Color(col.r, col.g, col.b, clampf(col.a * a, 0.0, 1.0))

static func with_a(col: Color, a: float) -> Color:
	return Color(col.r, col.g, col.b, clampf(a, 0.0, 1.0))

# ---------------------------------------------------------------- perspective math

static func horizon_y(view_h: float) -> float:
	return view_h * HORIZON_FRAC

static func anchor_y(view_h: float) -> float:
	return view_h * ANCHOR_FRAC

static func _raw_slope(t: float) -> float:
	return PERSP_P * pow(maxf(t, 0.0001), PERSP_P - 1.0)

## Depth scale for a legacy screen y (`linear_y`): 1.0 exactly at the player
## anchor, smaller far away (clamped at FAR_SCALE_MIN), larger up close
## (clamped at NEAR_SCALE_MAX). Monotonically non-decreasing in `linear_y`.
static func depth_scale_at(linear_y: float, view_h: float) -> float:
	var horizon := horizon_y(view_h)
	if linear_y <= horizon:
		return FAR_SCALE_MIN
	var span := maxf(1.0, view_h - horizon)
	var t := clampf((linear_y - horizon) / span, 0.0, 2.2)
	var anchor_t := clampf((anchor_y(view_h) - horizon) / span, 0.001, 2.2)
	var raw := _raw_slope(t) / _raw_slope(anchor_t)
	return clampf(raw, FAR_SCALE_MIN, NEAR_SCALE_MAX)

## Re-project a legacy screen y through the ground-plane perspective curve.
## Anchor stays put; slope at the anchor is 1.0 (see depth_scale_at).
static func perspective_y(linear_y: float, view_h: float) -> float:
	var horizon := horizon_y(view_h)
	if linear_y <= horizon:
		return horizon - (horizon - linear_y) * 0.82
	var span := maxf(1.0, view_h - horizon)
	var t := clampf((linear_y - horizon) / span, 0.0, 2.2)
	return horizon + span * pow(t, PERSP_P)

## Trapezoid road: world x converges toward the vanishing point (360, horizon)
## as depth shrinks; centre is preserved and near rows widen slightly.
static func project_x(wx: float, linear_y: float, view_h: float) -> float:
	var s := depth_scale_at(linear_y, view_h)
	var hs := pow(s, 0.85)
	return VIEW_W * 0.5 + (wx - VIEW_W * 0.5) * hs

static func linear_y_of(wy: float, cam: float, view_h: float) -> float:
	return view_h - (wy - cam)

## Full projection (screen x, screen y, depth scale) for a world position.
static func project(wx: float, wy: float, cam: float, view_h: float) -> Vector3:
	var ly := linear_y_of(wy, cam, view_h)
	return Vector3(
		project_x(wx, ly, view_h),
		perspective_y(ly, view_h),
		depth_scale_at(ly, view_h)
	)

# ---------------------------------------------------------------- deterministic builders

static func build_stars(rng_seed: int, count: int = 54) -> Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 17
	var out: Array = []
	for i in count:
		out.append({
			"x": rng.randf_range(6.0, VIEW_W - 6.0),
			"yf": rng.randf_range(0.015, 0.27),
			"r": rng.randf_range(0.8, 2.2),
			"ph": rng.randf_range(0.0, TAU),
			"sp": rng.randf_range(0.6, 2.2),
			"big": rng.randf() < 0.16,
			"warm": rng.randf() < 0.4,
		})
	return out

static func build_clouds(rng_seed: int, count: int = 9) -> Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 53
	var out: Array = []
	for i in count:
		var w := rng.randf_range(115.0, 250.0)
		var h := rng.randf_range(34.0, 60.0)
		var puffs: Array = []
		var n := 5 + (i % 2)
		for j in n:
			var t := (float(j) + 0.5) / float(n)
			var bump := sin(t * PI)
			puffs.append({
				"dx": lerpf(-0.5, 0.5, t) * w,
				"dy": -bump * h * rng.randf_range(0.22, 0.56) + h * 0.12,
				"rx": w * rng.randf_range(0.15, 0.23),
				"ry": h * (0.42 + bump * rng.randf_range(0.5, 0.85)),
			})
		out.append({
			"x": rng.randf_range(-80.0, VIEW_W + 80.0),
			"yf": rng.randf_range(0.03, 0.245),
			"w": w,
			"h": h,
			"sp": rng.randf_range(-7.0, 11.0),
			"par": rng.randf_range(0.02, 0.07),
			"a": rng.randf_range(0.86, 1.0),
			"puffs": puffs,
			"rim": i % 3 == 0,
		})
	return out

static func build_mountains(rng_seed: int) -> Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 91
	var layers: Array = []
	for layer in 3:
		var pts := PackedVector2Array()
		var steps := 16
		var phase := rng.randf_range(0.0, TAU)
		var amp := 34.0 + float(layer) * 16.0
		var base := 0.0
		for i in range(steps + 1):
			var x := -60.0 + float(i) / float(steps) * (VIEW_W + 120.0)
			var h := sin(float(i) * (0.42 + 0.11 * float(layer)) + phase) * amp
			h += sin(float(i) * 1.37 + phase * 1.9) * amp * 0.34
			h = absf(h) * (0.72 + 0.28 * sin(float(i) * 0.23 + float(layer)))
			pts.append(Vector2(x, base - h - float(layer) * 6.0))
		layers.append({
			"pts": pts,
			"par": 0.012 + 0.014 * float(layer),
			"sway": 16.0 + 12.0 * float(layer),
			"phase": rng.randf_range(0.0, TAU),
			"lift": float(layer) * 14.0,
			"dark": 0.05 + 0.05 * float(layer),
			"a": 0.62 + 0.12 * float(layer),
		})
	return layers

static func build_splashes(rng_seed: int, lane_width: float, stage_length: float) -> Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 131
	var out: Array = []
	for i in 30:
		out.append({
			"x": rng.randf_range(20.0, lane_width - 20.0),
			"y": rng.randf_range(0.0, stage_length),
			"rx": rng.randf_range(26.0, 110.0),
			"ry": rng.randf_range(6.0, 20.0),
			"dark": rng.randf_range(0.22, 0.4),
		})
	return out

## Static scenery built once in `setup()`: village/mid silhouettes (tile 960),
## roadside props (world y), ground cracks/ruts, drifting dust, foreground reeds.
static func build_decor(rng_seed: int, stage_length: float, bridge_start: float, lane_width: float) -> Dictionary:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 211
	var village: Array = []
	var tile := 960.0
	var kinds := ["house", "house", "tower", "house", "banner", "tree", "house", "wall", "banner", "tree"]
	for i in kinds.size():
		village.append({
			"kind": kinds[i],
			"x": float(i) * (tile / float(kinds.size())) + rng.randf_range(-18.0, 18.0),
			"s": rng.randf_range(0.82, 1.18),
			"burn": rng.randf() < 0.62,
			"ph": rng.randf_range(0.0, TAU),
		})
	var village_far: Array = []
	for i in 7:
		village_far.append({
			"kind": "house" if i % 3 != 2 else "tower",
			"x": float(i) * 150.0 + rng.randf_range(-12.0, 12.0),
			"s": rng.randf_range(0.55, 0.78),
			"burn": i % 2 == 0,
			"ph": rng.randf_range(0.0, TAU),
		})
	var roadside: Array = []
	var prop_kinds := ["banner", "barricade", "tree", "torch", "banner", "barricade", "rock", "tree",
		"torch", "barricade", "banner", "rock", "tree", "barricade", "torch", "banner"]
	var wy := 120.0
	var n := 0
	while wy < stage_length - 80.0:
		if wy < bridge_start - 60.0 or wy > bridge_start + 900.0:
			var side := -1 if n % 2 == 0 else 1
			var kind := str(prop_kinds[n % prop_kinds.size()])
			var edge := 26.0 if kind != "tree" else 20.0
			roadside.append({
				"wy": wy + rng.randf_range(-24.0, 24.0),
				"side": side,
				"kind": kind,
				"edge": edge,
				"x": (edge if side < 0 else lane_width - edge) + (rng.randf_range(-6.0, 6.0) if side < 0 else rng.randf_range(-6.0, 6.0)),
				"s": rng.randf_range(0.85, 1.2),
				"ph": rng.randf_range(0.0, TAU),
				"lit": kind == "torch",
			})
		wy += 205.0
		n += 1
	# Lane-edge torches every 420 world units (both sides) so lantern light is steady.
	var torch_wy := 180.0
	while torch_wy < stage_length - 60.0:
		if torch_wy < bridge_start - 80.0 or torch_wy > bridge_start + 920.0:
			for side_i in 2:
				var sx := 30.0 if side_i == 0 else lane_width - 30.0
				roadside.append({
					"wy": torch_wy + (18.0 if side_i == 1 else 0.0),
					"side": -1 if side_i == 0 else 1,
					"kind": "torch",
					"edge": 30.0,
					"x": sx,
					"s": 1.0,
					"ph": rng.randf_range(0.0, TAU),
					"lit": true,
				})
		torch_wy += 420.0
	var cracks: Array = []
	for i in 46:
		cracks.append({
			"wy": rng.randf_range(40.0, stage_length - 160.0),
			"x": rng.randf_range(70.0, lane_width - 70.0),
			"len": rng.randf_range(36.0, 110.0),
			"bend": rng.randf_range(-26.0, 26.0),
			"w": rng.randf_range(1.2, 2.6),
			"a": rng.randf_range(0.25, 0.5),
		})
	var ruts: Array = []
	for i in 12:
		ruts.append({
			"wy": 200.0 + float(i) * 520.0 + rng.randf_range(-80.0, 80.0),
			"x": rng.randf_range(130.0, lane_width - 130.0),
			"len": rng.randf_range(160.0, 300.0),
			"bend": rng.randf_range(-18.0, 18.0),
			"a": 0.20,
		})
	var dust: Array = []
	for i in 22:
		dust.append({
			"x": rng.randf_range(-40.0, lane_width + 40.0),
			"yf": rng.randf_range(0.0, 1.0),
			"rx": rng.randf_range(50.0, 170.0),
			"ry": rng.randf_range(7.0, 18.0),
			"sp": rng.randf_range(4.0, 18.0),
			"ph": rng.randf_range(0.0, TAU),
			"a": rng.randf_range(0.05, 0.13),
		})
	var reeds: Array = []
	for i in 34:
		var side_r := -1 if i % 2 == 0 else 1
		reeds.append({
			"x": (rng.randf_range(-30.0, 150.0) if side_r < 0 else rng.randf_range(lane_width - 150.0, lane_width + 30.0)),
			"h": rng.randf_range(40.0, 110.0),
			"ph": rng.randf_range(0.0, TAU),
			"par": rng.randf_range(1.05, 1.45),
			"lean": rng.randf_range(-14.0, 14.0),
		})
	# sort roadside props far -> near (descending world y) once so overlapping
	# silhouettes composite correctly without a per-frame sort.
	roadside.sort_custom(func(a, b): return float(a["wy"]) > float(b["wy"]))
	return {
		"village": village,
		"village_far": village_far,
		"roadside": roadside,
		"cracks": cracks,
		"ruts": ruts,
		"dust": dust,
		"reeds": reeds,
		"tile": tile,
	}

# ---------------------------------------------------------------- shape primitives

static func ellipse_pts(cx: float, cy: float, rx: float, ry: float, n: int = 16, rot: float = 0.0) -> PackedVector2Array:
	var pts := PackedVector2Array()
	var cr := cos(rot)
	var sr := sin(rot)
	for i in n:
		var a := TAU * float(i) / float(n)
		var ex := cos(a) * rx
		var ey := sin(a) * ry
		pts.append(Vector2(cx + ex * cr - ey * sr, cy + ex * sr + ey * cr))
	return pts

static func ellipse(ci: CanvasItem, cx: float, cy: float, rx: float, ry: float, col: Color, n: int = 16, rot: float = 0.0) -> void:
	ci.draw_colored_polygon(ellipse_pts(cx, cy, rx, ry, n, rot), col)

static func poly(ci: CanvasItem, pts: PackedVector2Array, col: Color) -> void:
	if pts.size() >= 3:
		ci.draw_colored_polygon(pts, col)

static func closed(pts: PackedVector2Array) -> PackedVector2Array:
	var out := PackedVector2Array()
	for p in pts:
		out.append(p)
	if pts.size() > 0:
		out.append(pts[0])
	return out

static func quad(ci: CanvasItem, a: Vector2, b: Vector2, c: Vector2, d: Vector2, col: Color) -> void:
	ci.draw_colored_polygon(PackedVector2Array([a, b, c, d]), col)

static func soft_glow(ci: CanvasItem, c: Vector2, r: float, col: Color, layers: int = 4) -> void:
	for i in layers:
		var t := float(i) / float(maxi(1, layers - 1))
		var rr := r * lerpf(1.0, 0.22, t)
		ci.draw_circle(c, rr, with_a(col, col.a * lerpf(0.16, 0.5, t)))

static func chamfer_rect(r: Rect2, cut: float) -> PackedVector2Array:
	return PackedVector2Array([
		Vector2(r.position.x + cut, r.position.y),
		Vector2(r.end.x - cut, r.position.y),
		Vector2(r.end.x, r.position.y + cut),
		Vector2(r.end.x, r.end.y - cut),
		Vector2(r.end.x - cut, r.end.y),
		Vector2(r.position.x + cut, r.end.y),
		Vector2(r.position.x, r.end.y - cut),
		Vector2(r.position.x, r.position.y + cut),
	])

## Remove consecutive duplicate vertices (a capsule arc can repeat its seam
## point, which makes Godot's ear-clipping triangulation fail).
static func dedup_poly(src: PackedVector2Array) -> PackedVector2Array:
	var out := PackedVector2Array()
	for p in src:
		if out.size() == 0 or out[out.size() - 1].distance_squared_to(p) > 0.0001:
			out.append(p)
	if out.size() > 1 and out[0].distance_squared_to(out[out.size() - 1]) <= 0.0001:
		out.remove_at(out.size() - 1)
	return out

## Rounded rectangle outline points (clockwise, 4 corners).
static func rounded_rect(r: Rect2, rad: float, seg: int = 4) -> PackedVector2Array:
	var pts := PackedVector2Array()
	var rr := minf(rad, minf(r.size.x, r.size.y) * 0.5)
	var corners := [
		[Vector2(r.end.x - rr, r.position.y + rr), -PI * 0.5],
		[Vector2(r.end.x - rr, r.end.y - rr), 0.0],
		[Vector2(r.position.x + rr, r.end.y - rr), PI * 0.5],
		[Vector2(r.position.x + rr, r.position.y + rr), PI],
	]
	for c in corners:
		var cc: Vector2 = c[0]
		var a0: float = c[1]
		for i in range(seg + 1):
			var a := a0 + (PI * 0.5) * float(i) / float(seg)
			pts.append(cc + Vector2(cos(a), sin(a)) * rr)
	return dedup_poly(pts)

## Slanted / parallelogram block (anime UI ribbon shapes).
static func slanted_rect(r: Rect2, skew: float) -> PackedVector2Array:
	return PackedVector2Array([
		Vector2(r.position.x + skew, r.position.y),
		Vector2(r.end.x + skew, r.position.y),
		Vector2(r.end.x - skew, r.end.y),
		Vector2(r.position.x - skew, r.end.y),
	])

## N-point star / sparkle polygon (4 points = classic anime highlight).
static func star_pts(c: Vector2, r_out: float, r_in: float, n: int = 4, rot: float = 0.0) -> PackedVector2Array:
	var pts := PackedVector2Array()
	for i in n * 2:
		var a := rot + float(i) * PI / float(n)
		var rr := r_out if i % 2 == 0 else r_in
		pts.append(c + Vector2(cos(a), sin(a)) * rr)
	return pts

## Crisp cel-shaded shape: flat fill + optional shade / highlight patches +
## thick deep-indigo outline.
## Draw a polygon safely: self-intersecting patches (e.g. a cel shade quad
## that folds over itself) fall back to their convex hull instead of making
## Godot's triangulator error.
static func _safe_poly(ci: CanvasItem, pts: PackedVector2Array, col: Color, _tag: String = "") -> void:
	if pts.size() < 3:
		return
	var dp := dedup_poly(pts)
	if dp.size() < 3:
		return
	if Geometry2D.triangulate_polygon(dp).is_empty():
		var hull := Geometry2D.convex_hull(dp)
		if hull.size() > 2 and hull[0].distance_squared_to(hull[hull.size() - 1]) <= 0.0001:
			hull.remove_at(hull.size() - 1)
		if hull.size() >= 3 and not Geometry2D.triangulate_polygon(hull).is_empty():
			ci.draw_colored_polygon(hull, col)
		return
	ci.draw_colored_polygon(dp, col)

static func cel_shape(ci: CanvasItem, pts: PackedVector2Array, fill: Color, outline: Color, ow: float = 2.0, shade: Color = Color(0, 0, 0, 0), shade_pts: PackedVector2Array = PackedVector2Array(), hi: Color = Color(0, 0, 0, 0), hi_pts: PackedVector2Array = PackedVector2Array()) -> void:
	if pts.size() < 3:
		return
	var dp := dedup_poly(pts)
	_safe_poly(ci, dp, fill, "fill")
	if shade_pts.size() >= 3:
		_safe_poly(ci, shade_pts, shade, "shade")
	if hi_pts.size() >= 3:
		_safe_poly(ci, hi_pts, hi, "hi")
	if ow > 0.0:
		ci.draw_polyline(closed(dp), outline, ow, true)

static func stroke(ci: CanvasItem, pts: PackedVector2Array, col: Color, w: float = 2.0) -> void:
	if pts.size() >= 2:
		ci.draw_polyline(closed(pts), col, w, true)

static func stroke_rect(ci: CanvasItem, r: Rect2, col: Color, w: float = 2.0) -> void:
	ci.draw_polyline(closed(PackedVector2Array([r.position, Vector2(r.end.x, r.position.y), r.end, Vector2(r.position.x, r.end.y)])), col, w, true)

## 4-point sparkle highlight.
static func sparkle(ci: CanvasItem, c: Vector2, r: float, col: Color, rot: float = 0.0) -> void:
	if r <= 0.2:
		return
	ci.draw_colored_polygon(star_pts(c, r, r * 0.26, 4, rot), col)

## Filled rounded pill / card with dark outline + white border + top gloss.
static func draw_card(ci: CanvasItem, r: Rect2, pal: Dictionary, fill: Color, border: Color, rad: float = 10.0, alpha_mul: float = 1.0, gloss: bool = true) -> void:
	var outline: Color = pal["outline"]
	var shadow := rounded_rect(Rect2(r.position + Vector2(0.0, 4.0), r.size), rad)
	ci.draw_colored_polygon(shadow, Color(0.06, 0.05, 0.24, 0.32 * alpha_mul))
	var body := rounded_rect(r, rad)
	ci.draw_colored_polygon(body, with_a(outline, 0.92 * alpha_mul))
	var inner := rounded_rect(Rect2(r.position + Vector2(2.6, 2.6), r.size - Vector2(5.2, 5.2)), maxf(2.0, rad - 2.4))
	ci.draw_colored_polygon(inner, with_a(fill, Color(1, 1, 1, 1).a * alpha_mul if fill.a >= 0.999 else fill.a * alpha_mul))
	if gloss:
		var gl := rounded_rect(Rect2(r.position + Vector2(5.0, 3.2), Vector2(r.size.x - 10.0, r.size.y * 0.38)), maxf(2.0, rad - 4.0))
		ci.draw_colored_polygon(gl, Color(1.0, 1.0, 1.0, 0.24 * alpha_mul))
	ci.draw_polyline(closed(inner), with_a(border, 0.95 * alpha_mul), 2.0, true)

static func hash01(n: int, salt: int = 0) -> float:
	var v := (n * 374761393 + salt * 668265263) & 0x7fffffff
	v = (v ^ (v >> 13)) * 1274126177 & 0x7fffffff
	return float(v & 0xffff) / 65535.0

# ---------------------------------------------------------------- transform helpers

## Apply the logical->screen transform stored in `env` (already includes the
## world zoom / shake / view scale). `pos` is in logical canvas units.
static func base_xform(ci: CanvasItem, env: Dictionary) -> void:
	var vs: float = float(env.get("vs", 1.0))
	ci.draw_set_transform(Vector2(env.get("off", Vector2.ZERO)), 0.0, Vector2(vs, vs))

## Switch to a local actor frame: origin at `pos` (ground contact point),
## unit scale multiplied by `s` (perspective depth scale).
static func local_xform(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float) -> void:
	var vs: float = float(env.get("vs", 1.0))
	var off: Vector2 = Vector2(env.get("off", Vector2.ZERO))
	ci.draw_set_transform(off + pos * vs, 0.0, Vector2(vs * s, vs * s))

# ---------------------------------------------------------------- sky / backdrop

static func _draw_cloud(ci: CanvasItem, cld: Dictionary, cx: float, cy: float, k: float, pal: Dictionary, clock: float) -> void:
	var a := float(cld["a"])
	var puffs: Array = cld["puffs"]
	var under: Color = Color(pal["cloudShade"]).darkened(0.12)
	var body: Color = pal["cloud"]
	var shade: Color = pal["cloudShade"]
	var rim: Color = pal["cloudRim"]
	# soft outline pass
	for puff in puffs:
		var px := cx + float(puff["dx"]) * k
		var py := cy + float(puff["dy"]) * k
		ellipse(ci, px, py + 2.0 * k, (float(puff["rx"]) + 3.4) * k, (float(puff["ry"]) + 3.4) * k, with_a(under, 0.55 * a), 16)
	# white cumulus body
	for puff in puffs:
		var px2 := cx + float(puff["dx"]) * k
		var py2 := cy + float(puff["dy"]) * k
		ellipse(ci, px2, py2, float(puff["rx"]) * k, float(puff["ry"]) * k, with_a(body, a), 16)
	# cel shade along the bottom of each puff
	for puff in puffs:
		var px3 := cx + float(puff["dx"]) * k
		var py3 := cy + float(puff["dy"]) * k
		ellipse(ci, px3, py3 + float(puff["ry"]) * 0.46 * k, float(puff["rx"]) * 0.94 * k, float(puff["ry"]) * 0.46 * k, with_a(shade, 0.72 * a), 14)
	# flat warm belly + pink rim accent on near clouds
	ellipse(ci, cx, cy + float(cld["h"]) * 0.5 * k, float(cld["w"]) * 0.4 * k, float(cld["h"]) * 0.17 * k, with_a(Color("#D9C9FF"), 0.62 * a), 16)
	if bool(cld.get("rim", false)):
		ellipse(ci, cx - float(cld["w"]) * 0.18 * k, cy - float(cld["h"]) * 0.34 * k, float(cld["w"]) * 0.16 * k, float(cld["h"]) * 0.1 * k, with_a(rim, 0.85 * a), 12)
		ellipse(ci, cx + float(cld["w"]) * 0.14 * k, cy - float(cld["h"]) * 0.28 * k, float(cld["w"]) * 0.1 * k, float(cld["h"]) * 0.08 * k, with_a(Color("#FFFFFF"), 0.9 * a), 10)

static func draw_sky(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var k := vh / 1280.0
	var top: Color = pal["skyTop"]
	var mid: Color = pal["skyMid"]
	var low: Color = pal["skyBottom"]
	var glow: Color = pal["skyGlow"]
	# bright anime twilight gradient: blue -> violet -> pink -> warm peach
	var bands := 30
	var sky_h := horizon + 40.0 * k
	for i in bands:
		var t := float(i) / float(bands - 1)
		var col: Color
		if t < 0.40:
			col = top.lerp(mid, t / 0.40)
		elif t < 0.76:
			col = mid.lerp(low, (t - 0.40) / 0.36)
		else:
			col = low.lerp(glow, (t - 0.76) / 0.24)
		ci.draw_rect(Rect2(-80.0, -60.0 + float(i) * (sky_h + 60.0) / float(bands), VIEW_W + 160.0, (sky_h + 60.0) / float(bands) + 1.5), col)
	# soft diagonal light shafts from the moon (very light)
	for i in 4:
		var sx := 520.0 - float(i) * 8.0 * k
		var shaft := PackedVector2Array([
			Vector2(sx - 26.0 * k, -40.0), Vector2(sx + 26.0 * k, -40.0),
			Vector2(sx - 150.0 * k - float(i) * 55.0 * k, horizon + 30.0 * k), Vector2(sx - 240.0 * k - float(i) * 55.0 * k, horizon + 30.0 * k),
		])
		ci.draw_colored_polygon(shaft, with_a(pal["moon"], 0.035 + 0.012 * float(i)))
	# stars + sparkles (multi-layer parallax by cam + twinkle)
	var stars: Array = env.get("stars", [])
	for s_item in stars:
		var sx2 := float(s_item["x"])
		var sy := float(s_item["yf"]) * vh - cam * 0.012 * (1.0 + float(s_item["r"]) * 0.4)
		if sy < 2.0 or sy > horizon - 8.0:
			continue
		var tw := 0.42 + 0.58 * (0.5 + 0.5 * sin(clock * float(s_item["sp"]) + float(s_item["ph"])))
		var base_col: Color = pal["star"] if bool(s_item["warm"]) else Color(0.94, 0.97, 1.0)
		var r := float(s_item["r"]) * k
		ci.draw_circle(Vector2(sx2, sy), r, with_a(base_col, tw))
		if bool(s_item["big"]):
			sparkle(ci, Vector2(sx2, sy), r * 4.6, with_a(base_col, tw * 0.85), clock * 0.6 + float(s_item["ph"]))
			ci.draw_circle(Vector2(sx2, sy), r * 1.25, with_a(Color(1.0, 1.0, 1.0), tw))
	# huge glowing moon with layered halo, cel disc and sparkle
	var moon_pos := Vector2(540.0, horizon * 0.52 - cam * 0.02)
	var moon_col: Color = pal["moon"]
	ci.draw_circle(moon_pos, 170.0 * k, with_a(moon_col, 0.055))
	ci.draw_circle(moon_pos, 128.0 * k, with_a(moon_col, 0.085))
	ci.draw_circle(moon_pos, 96.0 * k, with_a(Color("#FFE9A8"), 0.16))
	ci.draw_arc(moon_pos, 74.0 * k, 0.0, TAU, 44, with_a(Color("#FFF6C8"), 0.42), 3.0 * k)
	ci.draw_circle(moon_pos, 58.0 * k, with_a(Color("#FFE38A"), 0.5))
	ci.draw_circle(moon_pos, 50.0 * k, moon_col)
	ci.draw_circle(moon_pos + Vector2(9.0, 8.0) * k, 38.0 * k, with_a(Color("#FFE7A6"), 0.75))
	ci.draw_circle(moon_pos + Vector2(-12.0, -8.0) * k, 20.0 * k, with_a(Color("#FFFFFF"), 0.9))
	ci.draw_circle(moon_pos + Vector2(15.0, -15.0) * k, 8.0 * k, with_a(Color("#FFDF96"), 0.8))
	ci.draw_circle(moon_pos + Vector2(19.0, 16.0) * k, 6.0 * k, with_a(Color("#FFDF96"), 0.7))
	sparkle(ci, moon_pos + Vector2(40.0, -44.0) * k, 22.0 * k, with_a(Color(1.0, 1.0, 1.0), 0.95), clock * 0.5)
	sparkle(ci, moon_pos + Vector2(-52.0, 26.0) * k, 12.0 * k, with_a(Color("#FFF3B0"), 0.9), -clock * 0.4)
	# flying birds (clean anime V strokes)
	for i in 5:
		var bx := fposmod(float(i) * 149.0 + clock * (14.0 + float(i) * 3.0) - cam * 0.04, VIEW_W + 120.0) - 60.0
		var by := horizon * (0.36 + 0.08 * float(i % 3)) + sin(clock * 1.6 + float(i)) * 8.0 - cam * 0.01
		var flap := sin(clock * 6.0 + float(i) * 1.3) * 5.0 * k
		var bc := Color("#262066")
		ci.draw_polyline(PackedVector2Array([
			Vector2(bx - 12.0 * k, by - 3.0 * k + flap), Vector2(bx, by), Vector2(bx + 12.0 * k, by - 3.0 * k + flap),
		]), with_a(bc, 0.78), 2.8 * k, true)
	# one paper kite drifting in the upper left
	var kx := 152.0 + sin(clock * 0.8) * 16.0 * k
	var ky := horizon * 0.36 + cos(clock * 1.1) * 10.0 * k
	var krot := sin(clock * 1.4) * 0.2
	ci.draw_polyline(PackedVector2Array([Vector2(kx, ky + 18.0 * k), Vector2(kx - 30.0 * k + sin(clock * 2.1) * 8.0, horizon * 0.86)]), with_a(Color(1.0, 0.96, 0.86), 0.5), 1.6, true)
	var kite := PackedVector2Array()
	for q in 4:
		var qa := float(q) * PI * 0.5 + PI * 0.25 + krot
		kite.append(Vector2(kx + cos(qa) * 16.0 * k, ky + sin(qa) * 22.0 * k))
	ci.draw_colored_polygon(kite, Color("#FF5E8A"))
	ci.draw_colored_polygon(PackedVector2Array([kite[0], kite[1], Vector2(kx, ky)]), Color("#FFD24D"))
	stroke(ci, kite, pal["outline"], 2.0 * k)
	ci.draw_polyline(PackedVector2Array([
		Vector2(kx, ky + 22.0 * k), Vector2(kx + 8.0 * k + sin(clock * 5.0) * 4.0, ky + 38.0 * k), Vector2(kx - 4.0 * k + sin(clock * 5.0 + 1.0) * 5.0, ky + 54.0 * k),
	]), Color("#FFD24D"), 2.6 * k, true)
	# drifting sakura petals across the sky
	for i in 20:
		var px := fposmod(hash01(i, 21) * (VIEW_W + 160.0) + clock * (16.0 + 22.0 * hash01(i, 22)) - cam * 0.12, VIEW_W + 160.0) - 80.0
		var py := fposmod(hash01(i, 23) * (horizon + 260.0) + clock * (26.0 + 30.0 * hash01(i, 24)), horizon + 260.0) - 40.0
		var rot := clock * (0.8 + hash01(i, 25)) + hash01(i, 26) * TAU
		var pr := (4.0 + 4.0 * hash01(i, 27)) * k
		var pcol: Color = pal["petal"] if i % 3 != 0 else Color("#FFE8A8")
		ellipse(ci, px, py, pr, pr * 0.55, with_a(pcol, 0.85), 8, rot)
	# drifting cel-shaded cumulus clouds (parallax)
	var clouds: Array = env.get("clouds", [])
	for cld in clouds:
		var cw := float(cld["w"]) * k
		var cx := fposmod(float(cld["x"]) + clock * float(cld["sp"]) * k - cam * float(cld["par"]), VIEW_W + 420.0) - 210.0
		var cy := float(cld["yf"]) * vh - cam * 0.02
		var _cw := cw
		_draw_cloud(ci, cld, cx, cy, k, pal, clock)
	# flat blue-violet anime mountain layers with crisp ridge highlights
	var mountains: Array = env.get("mountains", [])
	var m_cols := [pal["mountainFar"], pal["mountainMid"], pal["mountainNear"]]
	var m_hi := [Color("#DCD4FF"), Color("#C0B2FF"), Color("#9A8CFF")]
	for li in mountains.size():
		var layer: Dictionary = mountains[li]
		var pts: PackedVector2Array = layer["pts"]
		var sway := sin(cam * float(layer["par"]) + float(layer["phase"])) * float(layer["sway"])
		var lift := float(layer["lift"])
		var base_y := horizon + 14.0 - lift + sin(clock * 0.25 + float(layer["phase"])) * 2.0
		var poly_pts := PackedVector2Array()
		poly_pts.append(Vector2(-60.0, horizon + 60.0))
		for p in pts:
			poly_pts.append(Vector2(p.x + sway, base_y + p.y))
		poly_pts.append(Vector2(VIEW_W + 60.0, horizon + 60.0))
		var mc: Color = m_cols[mini(li, 2)]
		ci.draw_colored_polygon(poly_pts, mc)
		# shadow facets on the right side of ridges (flat anime shading)
		for j in range(1, pts.size() - 1, 2):
			var p0 := Vector2(pts[j].x + sway, base_y + pts[j].y)
			var p1 := Vector2(pts[j + 1].x + sway, base_y + pts[j + 1].y)
			ci.draw_colored_polygon(PackedVector2Array([
				p0, p1, p1 + Vector2(0.0, 26.0), p0 + Vector2(6.0, 20.0),
			]), with_a(mc.darkened(0.24), 0.55))
		# bright ridge line
		var ridge := PackedVector2Array()
		for p in pts:
			ridge.append(Vector2(p.x + sway, base_y + p.y))
		ci.draw_polyline(ridge, with_a(m_hi[mini(li, 2)], 0.7), 2.4, true)
		# snow caps on the far layer peaks
		if li == 0:
			for j in range(0, pts.size(), 3):
				if pts[j].y < -30.0:
					var px2 := pts[j].x + sway
					var py2 := base_y + pts[j].y
					ci.draw_colored_polygon(PackedVector2Array([
						Vector2(px2, py2), Vector2(px2 + 13.0, py2 + 22.0), Vector2(px2 + 3.0, py2 + 18.0), Vector2(px2 - 12.0, py2 + 24.0),
					]), with_a(Color("#FFFFFF"), 0.78))
	# horizon mist band (pink / cyan glow, never dark)
	for i in 4:
		var my := horizon - 8.0 + float(i) * 8.5
		ellipse(ci, 360.0 + sin(clock * 0.25 + float(i)) * 30.0, my, 390.0, 15.0, with_a(Color("#FFD9EC"), 0.13), 18)
		ellipse(ci, 360.0 - sin(clock * 0.2 + float(i)) * 24.0, my + 4.0, 300.0, 9.0, with_a(Color("#9FF0FF"), 0.10), 16)

# ---------------------------------------------------------------- mid scenery (anime burning village + banners)

static func _draw_village_item(ci: CanvasItem, item: Dictionary, base_y: float, s: float, parallax_dx: float, clock: float, pal: Dictionary, far: bool) -> void:
	var kind := str(item["kind"])
	var x := fposmod(float(item["x"]) - parallax_dx, 960.0) - 110.0
	var sc := float(item["s"]) * s
	var ph := float(item["ph"])
	var outline: Color = pal["outline"]
	var ow := (1.4 if far else 2.0) * maxf(0.6, sc)
	var wall: Color = Color("#D9CCFF") if far else Color("#FFEAC8")
	var wall_shade: Color = Color("#A494EE") if far else Color("#F0B6D2")
	var roof: Color = Color("#5B58E4") if far else Color("#3A38C2")
	var roof_hi: Color = Color("#8F8CFF") if far else Color("#6F6CFF")
	var win_col: Color = pal["lantern"]
	var win_edge: Color = Color("#FF9A3C")
	match kind:
		"house":
			var w := 92.0 * sc
			var h := 46.0 * sc
			var body := PackedVector2Array([
				Vector2(x - w * 0.5, base_y - h), Vector2(x + w * 0.5, base_y - h),
				Vector2(x + w * 0.5, base_y), Vector2(x - w * 0.5, base_y),
			])
			cel_shape(ci, body, wall, outline, ow, wall_shade, PackedVector2Array([
				Vector2(x + w * 0.12, base_y - h), Vector2(x + w * 0.5, base_y - h),
				Vector2(x + w * 0.5, base_y), Vector2(x + w * 0.2, base_y),
			]))
			# curved anime eave roof with highlight
			var roof_pts := PackedVector2Array([
				Vector2(x - w * 0.5 - 18.0 * sc, base_y - h + 2.0 * sc), Vector2(x - w * 0.36, base_y - h - 6.0 * sc),
				Vector2(x - w * 0.30, base_y - h - 28.0 * sc), Vector2(x + w * 0.30, base_y - h - 28.0 * sc),
				Vector2(x + w * 0.36, base_y - h - 6.0 * sc), Vector2(x + w * 0.5 + 18.0 * sc, base_y - h + 2.0 * sc),
				Vector2(x + w * 0.34, base_y - h + 8.0 * sc), Vector2(x - w * 0.34, base_y - h + 8.0 * sc),
			])
			cel_shape(ci, roof_pts, roof, outline, ow, roof_hi, PackedVector2Array([
				Vector2(x - w * 0.30, base_y - h - 28.0 * sc), Vector2(x + w * 0.30, base_y - h - 28.0 * sc),
				Vector2(x + w * 0.34, base_y - h - 8.0 * sc), Vector2(x - w * 0.34, base_y - h - 8.0 * sc),
			]))
			ci.draw_line(Vector2(x - w * 0.30, base_y - h - 28.0 * sc), Vector2(x + w * 0.30, base_y - h - 28.0 * sc), with_a(pal["gold"], 0.95), 2.4 * sc, true)
			# glowing windows
			var win_lit := 0.72 + 0.28 * sin(clock * 3.0 + ph)
			for wx in [-0.30, 0.10]:
				var wr := Rect2(x + w * float(wx), base_y - h * 0.74, 13.0 * sc, 16.0 * sc)
				ci.draw_circle(wr.get_center(), 20.0 * sc, with_a(win_col, 0.22 * win_lit))
				ci.draw_rect(wr, with_a(win_col, 0.96))
				ci.draw_rect(Rect2(wr.position + Vector2(2.0 * sc, 2.0 * sc), Vector2(wr.size.x * 0.42, wr.size.y * 0.5)), Color(1.0, 1.0, 1.0, 0.55))
				stroke_rect(ci, wr, win_edge, 1.8 * sc)
			if bool(item.get("burn", false)):
				_draw_flame(ci, Vector2(x + w * 0.08, base_y - h - 20.0 * sc), 32.0 * sc, clock, ph, pal["ember"], pal["fire"])
				_draw_smoke(ci, Vector2(x + w * 0.1, base_y - h - 52.0 * sc), clock, ph, sc, far)
		"tower":
			var w2 := 36.0 * sc
			var h2 := 116.0 * sc
			for tier in 3:
				var tw := w2 * (1.0 - 0.16 * float(tier))
				var ty := base_y - h2 * (0.3 + 0.3 * float(tier))
				var tbody := Rect2(x - tw * 0.5, ty - 6.0 * sc, tw, 16.0 * sc)
				ci.draw_rect(tbody, wall)
				ci.draw_rect(Rect2(tbody.position + Vector2(tw * 0.58, 0.0), Vector2(tw * 0.42, tbody.size.y)), wall_shade)
				stroke_rect(ci, tbody, outline, ow)
				ci.draw_rect(Rect2(x - tw * 0.5 - 9.0 * sc, ty - 8.0 * sc, tw + 18.0 * sc, 5.0 * sc), roof)
				stroke_rect(ci, Rect2(x - tw * 0.5 - 9.0 * sc, ty - 8.0 * sc, tw + 18.0 * sc, 5.0 * sc), outline, ow * 0.8)
				ci.draw_rect(Rect2(x - 3.5 * sc, ty + 9.0 * sc, 7.0 * sc, 8.0 * sc), with_a(win_col, 0.95))
			var spire := PackedVector2Array([
				Vector2(x - w2 * 0.38, base_y - h2 * 0.9), Vector2(x, base_y - h2 * 1.2), Vector2(x + w2 * 0.38, base_y - h2 * 0.9),
			])
			cel_shape(ci, spire, roof, outline, ow, roof_hi, PackedVector2Array([Vector2(x, base_y - h2 * 1.2), Vector2(x + w2 * 0.38, base_y - h2 * 0.9), Vector2(x, base_y - h2 * 0.95)]))
			ci.draw_circle(Vector2(x, base_y - h2 * 1.22), 4.4 * sc, pal["gold"])
			if bool(item.get("burn", false)):
				_draw_flame(ci, Vector2(x, base_y - h2 * 0.86), 20.0 * sc, clock, ph, pal["ember"], pal["fire"])
				_draw_smoke(ci, Vector2(x, base_y - h2 * 1.06), clock, ph, sc, far)
		"banner":
			var pole_h := 98.0 * sc
			ci.draw_line(Vector2(x, base_y), Vector2(x, base_y - pole_h), outline, 6.0 * sc, true)
			ci.draw_line(Vector2(x, base_y), Vector2(x, base_y - pole_h), Color("#FFE9A8"), 3.4 * sc, true)
			ci.draw_circle(Vector2(x, base_y - pole_h), 6.4 * sc, outline)
			ci.draw_circle(Vector2(x, base_y - pole_h), 4.4 * sc, pal["gold"])
			var wave := sin(clock * 2.6 + ph) * 7.0 * sc
			var flag := PackedVector2Array([
				Vector2(x, base_y - pole_h + 8.0 * sc), Vector2(x + 46.0 * sc, base_y - pole_h + 14.0 * sc + wave * 0.4),
				Vector2(x + 52.0 * sc + wave, base_y - pole_h + 42.0 * sc), Vector2(x + 2.0 * sc, base_y - pole_h + 40.0 * sc),
			])
			var fcol: Color = Color("#FF3D63") if not far else Color("#FF6A8C")
			cel_shape(ci, flag, fcol, outline, ow, fcol.darkened(0.22), PackedVector2Array([
				Vector2(x + 30.0 * sc, base_y - pole_h + 12.0 * sc), Vector2(x + 46.0 * sc, base_y - pole_h + 14.0 * sc + wave * 0.4),
				Vector2(x + 50.0 * sc + wave, base_y - pole_h + 42.0 * sc), Vector2(x + 34.0 * sc + wave, base_y - pole_h + 40.0 * sc),
			]))
			sparkle(ci, Vector2(x + 22.0 * sc + wave * 0.4, base_y - pole_h + 25.0 * sc), 9.0 * sc, with_a(Color("#FFE45C"), 0.95), 0.3)
		"tree":
			var trunk := Color("#8A4A5A")
			ci.draw_line(Vector2(x, base_y), Vector2(x - 2.0 * sc, base_y - 46.0 * sc), outline, 7.5 * sc, true)
			ci.draw_line(Vector2(x - 2.0 * sc, base_y - 34.0 * sc), Vector2(x - 24.0 * sc, base_y - 60.0 * sc), outline, 5.0 * sc, true)
			ci.draw_line(Vector2(x - 2.0 * sc, base_y - 42.0 * sc), Vector2(x + 20.0 * sc, base_y - 66.0 * sc), outline, 5.0 * sc, true)
			ci.draw_line(Vector2(x, base_y), Vector2(x - 2.0 * sc, base_y - 46.0 * sc), trunk, 4.0 * sc, true)
			var blobs := [[-2.0, -74.0, 34.0, 26.0], [-30.0, -62.0, 24.0, 19.0], [26.0, -62.0, 26.0, 20.0], [-10.0, -92.0, 28.0, 22.0], [16.0, -88.0, 24.0, 20.0]]
			for b in blobs:
				ellipse(ci, x + float(b[0]) * sc, base_y + float(b[1]) * sc, (float(b[2]) + 4.0) * sc, (float(b[3]) + 4.0) * sc, outline, 16)
			for b in blobs:
				ellipse(ci, x + float(b[0]) * sc, base_y + float(b[1]) * sc, float(b[2]) * sc, float(b[3]) * sc, Color("#FF9EC4"), 16)
			for b in blobs:
				ellipse(ci, x + (float(b[0]) + 6.0) * sc, base_y + (float(b[1]) + 8.0) * sc, float(b[2]) * 0.52 * sc, float(b[3]) * 0.34 * sc, Color("#E070B0"), 12)
			for b in blobs:
				ellipse(ci, x + (float(b[0]) - 6.0) * sc, base_y + (float(b[1]) - 7.0) * sc, float(b[2]) * 0.62 * sc, float(b[3]) * 0.5 * sc, Color("#FFD3EA"), 14)
		"wall":
			var w3 := 70.0 * sc
			var wall_r := Rect2(x - w3 * 0.5, base_y - 26.0 * sc, w3, 26.0 * sc)
			ci.draw_rect(wall_r, wall)
			ci.draw_rect(Rect2(wall_r.position + Vector2(w3 * 0.6, 0.0), Vector2(w3 * 0.4, wall_r.size.y)), wall_shade)
			stroke_rect(ci, wall_r, outline, ow)
			ci.draw_rect(Rect2(x - w3 * 0.5, base_y - 30.0 * sc, w3, 7.0 * sc), roof)
			stroke_rect(ci, Rect2(x - w3 * 0.5, base_y - 30.0 * sc, w3, 7.0 * sc), outline, ow * 0.8)
		_:
			pass

static func _draw_flame(ci: CanvasItem, c: Vector2, h: float, clock: float, ph: float, ember: Color, fire: Color) -> void:
	var flick := 0.6 + 0.4 * sin(clock * 8.5 + ph)
	var sway := sin(clock * 5.2 + ph * 1.7) * h * 0.22
	ci.draw_circle(c + Vector2(0.0, -h * 0.35), h * (0.72 + flick * 0.2), with_a(ember, 0.16))
	# outer cel flame
	var outer := PackedVector2Array([
		c + Vector2(-h * 0.42, 0.0), c + Vector2(-h * 0.50, -h * 0.42), c + Vector2(-h * 0.16 + sway * 0.4, -h * 0.78),
		c + Vector2(sway, -h * (1.12 + flick * 0.28)), c + Vector2(h * 0.20 + sway * 0.3, -h * 0.72),
		c + Vector2(h * 0.50, -h * 0.40), c + Vector2(h * 0.42, 0.0),
	])
	ci.draw_colored_polygon(outer, ember)
	ci.draw_polyline(closed(outer), Color("#D8432E"), maxf(1.2, h * 0.055), true)
	# mid yellow flame
	var mid := PackedVector2Array([
		c + Vector2(-h * 0.26, 0.0), c + Vector2(-h * 0.30, -h * 0.34), c + Vector2(-h * 0.06 + sway * 0.5, -h * 0.62),
		c + Vector2(sway * 0.9, -h * (0.84 + flick * 0.2)), c + Vector2(h * 0.14 + sway * 0.4, -h * 0.58),
		c + Vector2(h * 0.30, -h * 0.32), c + Vector2(h * 0.26, 0.0),
	])
	ci.draw_colored_polygon(mid, fire)
	ci.draw_colored_polygon(PackedVector2Array([
		c + Vector2(-h * 0.12, 0.0), c + Vector2(sway * 0.7, -h * (0.5 + flick * 0.14)), c + Vector2(h * 0.12, 0.0),
	]), Color("#FFF3B0"))
	# sparks
	for k in 3:
		var t := fposmod(clock * (1.1 + 0.3 * float(k)) + ph + float(k) * 0.37, 1.0)
		var sx := c.x + sway * t + sin(clock * 7.0 + float(k) * 2.1 + ph) * h * 0.3
		var sy := c.y - h * (0.7 + t * 1.6)
		ci.draw_circle(Vector2(sx, sy), maxf(1.0, h * 0.05 * (1.0 - t)), with_a(Color("#FFE066"), 0.85 * (1.0 - t)))

static func _draw_smoke(ci: CanvasItem, c: Vector2, clock: float, ph: float, s: float, far: bool) -> void:
	var base_a := 0.52 if not far else 0.36
	for i in 5:
		var t := fposmod(clock * 0.22 + float(i) * 0.2 + ph, 1.0)
		var p := Vector2(c.x + sin(clock * 0.7 + float(i) * 1.3 + ph) * (10.0 + t * 34.0) * s, c.y - t * 120.0 * s)
		var r := (14.0 + t * 26.0) * s
		var a := base_a * (1.0 - t * 0.7)
		ci.draw_circle(p, r + 2.4 * s, with_a(Color("#6E5CC8"), a * 0.55))
		ci.draw_circle(p, r, with_a(Color("#D8CCFF"), a))
		ci.draw_circle(p + Vector2(-r * 0.3, -r * 0.3), r * 0.5, with_a(Color("#FFFFFF"), a * 0.55))

static func draw_mid_scenery(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var k := vh / 1280.0
	var decor: Dictionary = env.get("decor", {})
	var far_list: Array = decor.get("village_far", [])
	var near_list: Array = decor.get("village", [])
	for item in far_list:
		_draw_village_item(ci, item, horizon + 26.0 * k, 0.72 * k, cam * 0.16, clock, pal, true)
	# warm firelight glow band between far village and road
	ellipse(ci, 360.0 + sin(clock * 0.3) * 40.0, horizon + 10.0 * k, 440.0, 54.0 * k, with_a(pal["ember"], 0.13), 20)
	ellipse(ci, 360.0 - sin(clock * 0.2) * 30.0, horizon + 20.0 * k, 310.0, 32.0 * k, with_a(pal["fire"], 0.12), 18)
	ci.draw_rect(Rect2(-60.0, horizon + 10.0 * k, VIEW_W + 120.0, 34.0 * k), with_a(Color("#4A40C8"), 0.42))
	ci.draw_line(Vector2(-60.0, horizon + 10.0 * k), Vector2(VIEW_W + 60.0, horizon + 10.0 * k), with_a(Color("#B9AEFF"), 0.45), 2.0)
	for item in near_list:
		_draw_village_item(ci, item, horizon + 58.0 * k, 1.0 * k, cam * 0.36, clock, pal, false)
	ci.draw_rect(Rect2(-60.0, horizon + 44.0 * k, VIEW_W + 120.0, 18.0 * k), with_a(Color("#3D36B8"), 0.55))
	# rising bright fireflies / embers over the village
	for i in 12:
		var t := fposmod(clock * (0.12 + 0.02 * float(i)) + float(i) * 0.317, 1.0)
		var ex := fposmod(float(i) * 173.0 - cam * 0.42 + sin(clock * 0.9 + float(i)) * 28.0, VIEW_W)
		var ey := horizon + 62.0 * k - t * 120.0 * k
		var ec := Color("#FFE066") if i % 2 == 0 else Color("#FF9EC4")
		ci.draw_circle(Vector2(ex, ey), 4.2 * k, with_a(ec, 0.22 * (1.0 - t)))
		ci.draw_circle(Vector2(ex, ey), 2.0 * k, with_a(ec, 0.9 * (1.0 - t)))

# ---------------------------------------------------------------- ground (perspective road + props + bridge)

static func _road_color(pal: Dictionary, t: float) -> Color:
	# t=0 far (horizon) .. 1 near (bottom)
	var far_c: Color = pal["groundFar"]
	var near_c: Color = pal["ground"]
	var c := far_c.lerp(near_c, clampf(t, 0.0, 1.0))
	c = c.lerp(pal["groundHi"], (1.0 - clampf(t, 0.0, 1.0)) * 0.16)
	return c

static func draw_ground(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var lane := float(env.get("lane", VIEW_W))
	var margin := float(env.get("margin", 48.0))
	var decor: Dictionary = env.get("decor", {})
	var outline: Color = pal["outline"]
	# side terrain: vivid emerald-teal grass bands below the horizon
	var grass_far: Color = pal["grassFar"]
	var grass_near: Color = pal["grass"]
	for i in 8:
		var t0 := float(i) / 8.0
		var t1 := float(i + 1) / 8.0
		var y0 := horizon + (vh - horizon) * t0
		var y1 := horizon + (vh - horizon) * t1
		ci.draw_rect(Rect2(-60.0, y0, VIEW_W + 120.0, y1 - y0 + 1.5), grass_far.lerp(grass_near, t0))
	# grass light stripes (clean cel bands)
	for i in 5:
		var gy := horizon + (vh - horizon) * (0.12 + 0.2 * float(i))
		ci.draw_rect(Rect2(-60.0, gy, VIEW_W + 120.0, 3.0 + float(i) * 1.2), with_a(Color("#8CF2CC"), 0.16))
	# road strips: iterate linear rows from the horizon to past the bottom edge
	var steps := 16
	var prev_ly := horizon
	for i in range(1, steps + 1):
		var t := float(i) / float(steps)
		var ly := horizon + (vh * 1.25 - horizon) * t
		var y0r := perspective_y(prev_ly, vh)
		var y1r := perspective_y(ly, vh)
		var lx0 := project_x(margin, prev_ly, vh)
		var rx0 := project_x(lane - margin, prev_ly, vh)
		var lx1 := project_x(margin, ly, vh)
		var rx1 := project_x(lane - margin, ly, vh)
		var col := _road_color(pal, (prev_ly - horizon) / maxf(1.0, vh - horizon))
		ci.draw_colored_polygon(PackedVector2Array([Vector2(lx0, y0r), Vector2(rx0, y0r), Vector2(rx1, y1r), Vector2(lx1, y1r)]), col)
		prev_ly = ly
	# geometric slab checker in world space (alternating cel tiles)
	var seam_step := 120.0
	var first_wy := floorf((cam - 200.0) / seam_step) * seam_step
	for row in 16:
		var wy_r := first_wy + float(row) * seam_step
		var ly_r := linear_y_of(wy_r, cam, vh)
		var ly_r2 := linear_y_of(wy_r + seam_step, cam, vh)
		if ly_r2 < horizon + 2.0 or ly_r > vh + 120.0:
			continue
		var la2 := maxf(ly_r2, horizon)
		var lb2 := minf(ly_r, vh + 130.0)
		if lb2 <= la2:
			continue
		var row_i := int(floorf(wy_r / seam_step))
		for col_i in 4:
			var xa := margin + (lane - margin * 2.0) * float(col_i) / 4.0
			var xb := margin + (lane - margin * 2.0) * float(col_i + 1) / 4.0
			var tone := hash01(row_i * 13 + col_i, 7)
			var tint: Color
			if tone < 0.34:
				tint = with_a(pal["groundHi"], 0.10)
			elif tone < 0.68:
				tint = with_a(Color("#2A2AA0"), 0.14)
			else:
				tint = with_a(Color("#FFB36B"), 0.07)
			ci.draw_colored_polygon(PackedVector2Array([
				Vector2(project_x(xa + 2.0, la2, vh), perspective_y(la2, vh)),
				Vector2(project_x(xb - 2.0, la2, vh), perspective_y(la2, vh)),
				Vector2(project_x(xb - 2.0, lb2, vh), perspective_y(lb2, vh)),
				Vector2(project_x(xa + 2.0, lb2, vh), perspective_y(lb2, vh)),
			]), tint)
	# road shoulder rim: dark outline + glowing cyan curb
	var left_edge := PackedVector2Array()
	var right_edge := PackedVector2Array()
	for i in range(0, 25):
		var ly2 := horizon + (vh * 1.25 - horizon) * float(i) / 24.0
		left_edge.append(Vector2(project_x(margin, ly2, vh), perspective_y(ly2, vh)))
		right_edge.append(Vector2(project_x(lane - margin, ly2, vh), perspective_y(ly2, vh)))
	for edge in [left_edge, right_edge]:
		ci.draw_polyline(edge, outline, 8.0, true)
		ci.draw_polyline(edge, with_a(pal["hudGlow"], 0.95), 4.0, true)
		ci.draw_polyline(edge, with_a(Color(1.0, 1.0, 1.0), 0.85), 1.4, true)
	# longitudinal stone seams converging to the vanishing point
	var col_fracs := [0.16, 0.33, 0.5, 0.67, 0.84]
	for frac in col_fracs:
		var wx := margin + (lane - margin * 2.0) * float(frac)
		var seam := PackedVector2Array()
		var seam_hi := PackedVector2Array()
		for i in range(0, 13):
			var ly3 := horizon + (vh * 1.25 - horizon) * float(i) / 12.0
			var p := Vector2(project_x(wx, ly3, vh), perspective_y(ly3, vh))
			seam.append(p)
			seam_hi.append(p + Vector2(1.6, 0.0))
		ci.draw_polyline(seam, with_a(outline, 0.55), 3.2, true)
		ci.draw_polyline(seam_hi, with_a(Color("#A9C8FF"), 0.5), 1.3, true)
	# transverse slab seams in world space (follow the camera)
	for i in 16:
		var wy_s := first_wy + float(i) * seam_step
		var ly_s := linear_y_of(wy_s, cam, vh)
		if ly_s < horizon + 4.0 or ly_s > vh + 120.0:
			continue
		var sy_s := perspective_y(ly_s, vh)
		var lx := project_x(margin, ly_s, vh)
		var rx := project_x(lane - margin, ly_s, vh)
		var near_t := clampf((ly_s - horizon) / maxf(1.0, vh - horizon), 0.0, 1.4)
		ci.draw_line(Vector2(lx, sy_s), Vector2(rx, sy_s), with_a(outline, 0.55 + 0.2 * near_t), 2.2 + near_t * 1.6, true)
		ci.draw_line(Vector2(lx, sy_s + 2.4), Vector2(rx, sy_s + 2.4), with_a(Color("#B6D0FF"), 0.40 + 0.2 * near_t), 1.2 + near_t * 0.5, true)
	# soft reflective glints along the lane (replaces wheel ruts)
	for rut in decor.get("ruts", []):
		var wy_ru := float(rut["wy"])
		var pts_r := PackedVector2Array()
		var ok := false
		for j in range(0, 7):
			var wy2 := wy_ru + float(j) / 6.0 * float(rut["len"])
			var ly_r2 := linear_y_of(wy2, cam, vh)
			if ly_r2 < horizon + 6.0 or ly_r2 > vh + 60.0:
				continue
			var bend := sin(float(j) * 0.9) * float(rut["bend"])
			pts_r.append(Vector2(project_x(float(rut["x"]) + bend, ly_r2, vh), perspective_y(ly_r2, vh)))
			ok = true
		if ok and pts_r.size() >= 2:
			ci.draw_polyline(pts_r, with_a(pal["hudGlow"], 0.16), 7.0, true)
			ci.draw_polyline(pts_r, with_a(Color("#FFFFFF"), 0.18), 2.0, true)
	# tile cracks drawn as crisp outline strokes
	for crack in decor.get("cracks", []):
		var wy_k := float(crack["wy"])
		var ly_k := linear_y_of(wy_k, cam, vh)
		if ly_k < horizon + 18.0 or ly_k > vh + 20.0:
			continue
		var sc_k := depth_scale_at(ly_k, vh)
		var sy_k := perspective_y(ly_k, vh)
		var sx_k := project_x(float(crack["x"]), ly_k, vh)
		var hw_k := float(crack["len"]) * 0.5 * sc_k
		ci.draw_polyline(PackedVector2Array([
			Vector2(sx_k - hw_k, sy_k + 1.5 * sc_k),
			Vector2(sx_k - hw_k * 0.3, sy_k - 2.5 * sc_k + float(crack["bend"]) * 0.2 * sc_k),
			Vector2(sx_k + hw_k * 0.25, sy_k + 1.0 * sc_k + float(crack["bend"]) * 0.25 * sc_k),
			Vector2(sx_k + hw_k, sy_k - 1.5 * sc_k),
		]), with_a(outline, float(crack["a"]) * 0.8), maxf(1.2, float(crack["w"]) * sc_k), true)
	# warm / cyan light pools on the road (deterministic, replaces ink stains)
	var splashes: Array = env.get("splashes", [])
	for si in splashes.size():
		var splash: Dictionary = splashes[si]
		var ly_p := linear_y_of(float(splash["y"]), cam, vh)
		if ly_p < horizon + 10.0 or ly_p > vh + 40.0:
			continue
		var sc_p := depth_scale_at(ly_p, vh)
		var sy_p := perspective_y(ly_p, vh)
		var sx_p := project_x(float(splash["x"]), ly_p, vh)
		var pcol: Color = pal["ember"] if si % 3 == 0 else pal["hudGlow"]
		ellipse(ci, sx_p, sy_p, float(splash["rx"]) * 0.5 * sc_p, float(splash["ry"]) * 0.5 * sc_p, with_a(pcol, float(splash["dark"]) * 0.42), 14)
	# drifting bright petal / dust motes
	var dust: Array = decor.get("dust", [])
	for d in dust:
		var dy := horizon + 30.0 + (float(d["yf"]) * 0.72) * (vh - horizon)
		var dx := fposmod(float(d["x"]) + clock * float(d["sp"]) - cam * 0.6 * (0.4 + float(d["yf"])), VIEW_W + 300.0) - 150.0
		var dk := 0.55 + 0.45 * float(d["yf"])
		ellipse(ci, dx, dy, float(d["rx"]) * dk, float(d["ry"]) * dk, with_a(Color("#FFD3EA"), float(d["a"]) * 1.5), 16)
	# roadside props (far to near: sorted by world y descending = screen depth)
	var props: Array = decor.get("roadside", [])
	for item in props:
		var ly_d := linear_y_of(float(item["wy"]), cam, vh)
		if ly_d < horizon + 16.0 or ly_d > vh + 90.0:
			continue
		_draw_roadside(ci, env, item, ly_d, clock, cam)
	# torches / lantern posts: light pools + posts on top of the props
	for item in props:
		if str(item["kind"]) != "torch":
			continue
		var ly_t := linear_y_of(float(item["wy"]), cam, vh)
		if ly_t < horizon + 20.0 or ly_t > vh + 70.0:
			continue
		_draw_torch(ci, env, item, ly_t, clock)

static func _draw_torch(ci: CanvasItem, env: Dictionary, item: Dictionary, ly: float, clock: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var sx := project_x(float(item["x"]), ly, vh)
	var sy := perspective_y(ly, vh)
	var sc := depth_scale_at(ly, vh) * float(item.get("s", 1.0))
	var ph := float(item["ph"])
	var ember: Color = pal["ember"]
	var lantern: Color = pal["lantern"]
	var outline: Color = pal["outline"]
	var flick := 0.72 + 0.28 * sin(clock * 9.0 + ph)
	# warm light pool on the road
	ellipse(ci, sx, sy, 96.0 * sc, 27.0 * sc, with_a(ember, 0.15 * flick), 18)
	ellipse(ci, sx, sy, 60.0 * sc, 17.0 * sc, with_a(ember, 0.18 * flick), 16)
	ellipse(ci, sx, sy, 30.0 * sc, 9.0 * sc, with_a(lantern, 0.26 * flick), 14)
	# gold post with thick outline
	ci.draw_line(Vector2(sx, sy), Vector2(sx, sy - 66.0 * sc), outline, 9.0 * sc, true)
	ci.draw_line(Vector2(sx, sy), Vector2(sx, sy - 66.0 * sc), Color("#FFD43F"), 5.0 * sc, true)
	ci.draw_line(Vector2(sx - 1.4 * sc, sy - 4.0 * sc), Vector2(sx - 1.4 * sc, sy - 62.0 * sc), Color("#FFF3B0"), 1.8 * sc, true)
	# arm
	ci.draw_line(Vector2(sx, sy - 62.0 * sc), Vector2(sx + 16.0 * sc, sy - 62.0 * sc), outline, 6.6 * sc, true)
	ci.draw_line(Vector2(sx, sy - 62.0 * sc), Vector2(sx + 16.0 * sc, sy - 62.0 * sc), Color("#FFD43F"), 3.2 * sc, true)
	# glowing lantern body
	var lc := Vector2(sx + 16.0 * sc, sy - 48.0 * sc)
	ci.draw_circle(lc, 40.0 * sc * (0.9 + 0.1 * flick), with_a(lantern, 0.20))
	ci.draw_circle(lc, 26.0 * sc * (0.9 + 0.1 * flick), with_a(ember, 0.32))
	ellipse(ci, lc.x, lc.y, 15.0 * sc, 19.0 * sc, outline, 14)
	ellipse(ci, lc.x, lc.y, 12.0 * sc, 16.0 * sc, Color("#FFD34D"), 14)
	ellipse(ci, lc.x, lc.y, 6.8 * sc, 10.6 * sc, Color("#FFF8D0"), 12)
	# gold caps + red tassel
	ci.draw_line(Vector2(lc.x - 9.0 * sc, lc.y - 17.0 * sc), Vector2(lc.x + 9.0 * sc, lc.y - 17.0 * sc), outline, 5.0 * sc, true)
	ci.draw_line(Vector2(lc.x - 8.0 * sc, lc.y - 17.0 * sc), Vector2(lc.x + 8.0 * sc, lc.y - 17.0 * sc), pal["gold"], 2.4 * sc, true)
	ci.draw_line(Vector2(lc.x - 9.0 * sc, lc.y + 17.0 * sc), Vector2(lc.x + 9.0 * sc, lc.y + 17.0 * sc), outline, 5.0 * sc, true)
	ci.draw_line(Vector2(lc.x - 8.0 * sc, lc.y + 17.0 * sc), Vector2(lc.x + 8.0 * sc, lc.y + 17.0 * sc), pal["gold"], 2.4 * sc, true)
	ci.draw_line(Vector2(lc.x, lc.y + 19.0 * sc), Vector2(lc.x + sin(clock * 5.0 + ph) * 4.0 * sc, lc.y + 34.0 * sc), Color("#FF3D63"), 3.2 * sc, true)
	sparkle(ci, lc + Vector2(10.0, -22.0) * sc, 8.0 * sc, with_a(Color("#FFFFFF"), 0.8), clock * 0.8 + ph)

static func _draw_roadside(ci: CanvasItem, env: Dictionary, item: Dictionary, ly: float, clock: float, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var kind := str(item["kind"])
	if kind == "torch":
		return
	var sx := project_x(float(item["x"]), ly, vh)
	var sy := perspective_y(ly, vh)
	var sc := depth_scale_at(ly, vh) * float(item.get("s", 1.0))
	var ph := float(item["ph"])
	var outline: Color = pal["outline"]
	var _cam := cam
	# crisp cel ground shadow
	ellipse(ci, sx, sy, 23.0 * sc, 7.0 * sc, with_a(Color("#1B1560"), 0.36), 14)
	match kind:
		"banner":
			var pole_h := 92.0 * sc
			ci.draw_line(Vector2(sx, sy), Vector2(sx, sy - pole_h), outline, 7.0 * sc, true)
			ci.draw_line(Vector2(sx, sy), Vector2(sx, sy - pole_h), Color("#FFE9A8"), 4.0 * sc, true)
			ci.draw_circle(Vector2(sx, sy - pole_h), 7.0 * sc, outline)
			ci.draw_circle(Vector2(sx, sy - pole_h), 5.0 * sc, pal["gold"])
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - pole_h + 10.0 * sc), Vector2(sx + 14.0 * sc, sy - pole_h + 5.0 * sc), outline, 4.4 * sc, true)
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - pole_h + 10.0 * sc), Vector2(sx + 14.0 * sc, sy - pole_h + 5.0 * sc), pal["gold"], 2.2 * sc, true)
			var wave := sin(clock * 2.8 + ph) * 8.0 * sc
			var sway := sin(clock * 1.7 + ph) * 3.0 * sc
			var dx := 14.0 * sc if float(item["side"]) > 0 else -14.0 * sc
			var flag := PackedVector2Array([
				Vector2(sx + dx * 0.2, sy - pole_h + 6.0 * sc),
				Vector2(sx + dx + 36.0 * sc, sy - pole_h + 12.0 * sc + wave * 0.4),
				Vector2(sx + dx + 32.0 * sc + sway, sy - pole_h + 60.0 * sc),
				Vector2(sx + dx * 0.2, sy - pole_h + 54.0 * sc),
			])
			var fcol: Color = Color("#3D7BFF") if float(item["side"]) > 0 else Color("#FF3D63")
			cel_shape(ci, flag, fcol, outline, 2.4 * sc, fcol.darkened(0.2), PackedVector2Array([
				Vector2(sx + dx + 16.0 * sc, sy - pole_h + 9.0 * sc), Vector2(sx + dx + 36.0 * sc, sy - pole_h + 12.0 * sc + wave * 0.4),
				Vector2(sx + dx + 32.0 * sc + sway, sy - pole_h + 60.0 * sc), Vector2(sx + dx + 14.0 * sc + sway * 0.5, sy - pole_h + 55.0 * sc),
			]))
			sparkle(ci, Vector2(sx + dx + 15.0 * sc + wave * 0.2, sy - pole_h + 31.0 * sc), 10.0 * sc, with_a(Color("#FFE45C"), 0.98), 0.3)
		"barricade":
			# anime wooden stakes (crisp outline, warm wood, bright tips)
			var wood := Color("#E08A4C")
			var wood_hi := Color("#FFC48A")
			for k in 3:
				var ox := (float(k) - 1.0) * 14.0 * sc
				ci.draw_line(Vector2(sx + ox - 16.0 * sc, sy), Vector2(sx + ox + 16.0 * sc, sy - 36.0 * sc), outline, 8.0 * sc, true)
				ci.draw_line(Vector2(sx + ox + 16.0 * sc, sy), Vector2(sx + ox - 16.0 * sc, sy - 36.0 * sc), outline, 8.0 * sc, true)
				ci.draw_line(Vector2(sx + ox - 16.0 * sc, sy), Vector2(sx + ox + 16.0 * sc, sy - 36.0 * sc), wood_hi if k % 2 == 0 else wood, 4.4 * sc, true)
				ci.draw_line(Vector2(sx + ox + 16.0 * sc, sy), Vector2(sx + ox - 16.0 * sc, sy - 36.0 * sc), wood, 4.4 * sc, true)
				ci.draw_colored_polygon(PackedVector2Array([
					Vector2(sx + ox + 16.0 * sc, sy - 36.0 * sc), Vector2(sx + ox + 24.0 * sc, sy - 44.0 * sc), Vector2(sx + ox + 13.0 * sc, sy - 42.0 * sc),
				]), Color("#FFE9C8"))
			ci.draw_line(Vector2(sx - 27.0 * sc, sy - 17.0 * sc), Vector2(sx + 27.0 * sc, sy - 19.0 * sc), outline, 7.0 * sc, true)
			ci.draw_line(Vector2(sx - 27.0 * sc, sy - 17.0 * sc), Vector2(sx + 27.0 * sc, sy - 19.0 * sc), Color("#FF3D63"), 3.6 * sc, true)
		"tree":
			var trunk := Color("#8A4A5A")
			var branch := Color("#6E3C56")
			ci.draw_line(Vector2(sx, sy), Vector2(sx - 5.0 * sc, sy - 74.0 * sc), outline, 12.0 * sc, true)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 74.0 * sc), Vector2(sx - 4.0 * sc, sy - 104.0 * sc), outline, 8.0 * sc, true)
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - 56.0 * sc), Vector2(sx - 34.0 * sc, sy - 86.0 * sc), outline, 8.0 * sc, true)
			ci.draw_line(Vector2(sx - 34.0 * sc, sy - 86.0 * sc), Vector2(sx - 52.0 * sc, sy - 104.0 * sc), outline, 5.0 * sc, true)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 66.0 * sc), Vector2(sx + 28.0 * sc, sy - 96.0 * sc), outline, 8.0 * sc, true)
			ci.draw_line(Vector2(sx + 28.0 * sc, sy - 96.0 * sc), Vector2(sx + 48.0 * sc, sy - 112.0 * sc), outline, 5.0 * sc, true)
			ci.draw_line(Vector2(sx, sy), Vector2(sx - 5.0 * sc, sy - 74.0 * sc), trunk, 7.0 * sc, true)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 74.0 * sc), Vector2(sx - 4.0 * sc, sy - 104.0 * sc), trunk, 4.4 * sc, true)
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - 56.0 * sc), Vector2(sx - 34.0 * sc, sy - 86.0 * sc), branch, 4.2 * sc, true)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 66.0 * sc), Vector2(sx + 28.0 * sc, sy - 96.0 * sc), branch, 4.2 * sc, true)
			# sakura canopy: outline pass -> pink -> shade -> highlight
			var blobs := [[-6.0, -116.0, 40.0, 30.0], [-42.0, -100.0, 28.0, 22.0], [34.0, -102.0, 30.0, 22.0], [-16.0, -140.0, 30.0, 24.0], [18.0, -136.0, 26.0, 22.0]]
			for b in blobs:
				ellipse(ci, sx + float(b[0]) * sc, sy + float(b[1]) * sc, (float(b[2]) + 4.0) * sc, (float(b[3]) + 4.0) * sc, outline, 18)
			for b in blobs:
				ellipse(ci, sx + float(b[0]) * sc, sy + float(b[1]) * sc, float(b[2]) * sc, float(b[3]) * sc, Color("#FF9EC4"), 18)
			for b in blobs:
				ellipse(ci, sx + (float(b[0]) + 7.0) * sc, sy + (float(b[1]) + 9.0) * sc, float(b[2]) * 0.55 * sc, float(b[3]) * 0.36 * sc, Color("#E070B0"), 14)
			for b in blobs:
				ellipse(ci, sx + (float(b[0]) - 7.0) * sc, sy + (float(b[1]) - 8.0) * sc, float(b[2]) * 0.62 * sc, float(b[3]) * 0.5 * sc, Color("#FFD3EA"), 16)
			sparkle(ci, Vector2(sx - 30.0 * sc, sy - 124.0 * sc), 8.0 * sc, with_a(Color("#FFFFFF"), 0.9), clock * 0.5 + ph)
			# drifting petals below the tree
			for k in 3:
				var pt := fposmod(clock * 0.25 + float(k) * 0.33 + ph, 1.0)
				ellipse(ci, sx - 18.0 * sc + sin(clock * 1.3 + float(k) * 2.0) * 22.0 * sc, sy - 86.0 * sc + pt * 80.0 * sc, 5.0 * sc, 2.8 * sc, with_a(pal["petal"], 0.85 * (1.0 - pt)), 8, pt * 5.0 + float(k))
		"rock":
			var rock := PackedVector2Array([
				Vector2(sx - 24.0 * sc, sy), Vector2(sx - 18.0 * sc, sy - 20.0 * sc),
				Vector2(sx + 2.0 * sc, sy - 30.0 * sc), Vector2(sx + 22.0 * sc, sy - 16.0 * sc), Vector2(sx + 26.0 * sc, sy),
			])
			cel_shape(ci, rock, Color("#8A94EE"), outline, 2.6 * sc, Color("#5A62D2"), PackedVector2Array([
				Vector2(sx + 2.0 * sc, sy - 30.0 * sc), Vector2(sx + 22.0 * sc, sy - 16.0 * sc), Vector2(sx + 26.0 * sc, sy), Vector2(sx + 8.0 * sc, sy),
			]), Color("#C6D0FF"), PackedVector2Array([
				Vector2(sx - 18.0 * sc, sy - 20.0 * sc), Vector2(sx + 2.0 * sc, sy - 30.0 * sc), Vector2(sx - 6.0 * sc, sy - 18.0 * sc), Vector2(sx - 20.0 * sc, sy - 12.0 * sc),
			]))
		_:
			pass

static func draw_bridge(ci: CanvasItem, env: Dictionary, cam: float, bridge_start: float, lane: float, margin: float) -> Vector2:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var top_wy := bridge_start - 100.0
	var bottom_wy := bridge_start + 900.0
	var low_ly := linear_y_of(bottom_wy, cam, vh)
	var high_ly := linear_y_of(top_wy, cam, vh)
	if high_ly < horizon + 4.0 and low_ly < horizon + 4.0:
		return Vector2(-1.0, -1.0)
	if low_ly > vh + 160.0 and high_ly > vh + 160.0:
		return Vector2(-1.0, -1.0)
	var half := (lane - margin * 2.0) * 0.5 + 14.0
	var cx := VIEW_W * 0.5
	var plank_h := 52.0
	var first_plank := floorf((cam - 40.0) / plank_h) * plank_h
	var drawn_any := false
	var outline: Color = pal["outline"]
	# deck planks (far to near): warm anime timber with highlights, nails, crisp seams
	for i in 26:
		var wy0 := first_plank + float(i) * plank_h
		var wy1 := wy0 + plank_h
		if wy1 < top_wy or wy0 > bottom_wy:
			continue
		var c0 := clampf(wy0, top_wy, bottom_wy)
		var c1 := clampf(wy1, top_wy, bottom_wy)
		var ly_a := linear_y_of(c1, cam, vh) # farther row (smaller linear y)
		var ly_b := linear_y_of(c0, cam, vh)
		if ly_b < horizon + 2.0 or ly_a > vh + 140.0:
			continue
		var la := maxf(ly_a, horizon + 1.0)
		var lb := minf(ly_b, vh + 150.0)
		if lb <= la:
			continue
		var ya := perspective_y(la, vh)
		var yb := perspective_y(lb, vh)
		var scl := depth_scale_at((la + lb) * 0.5, vh)
		var lxa := cx - half * pow(scl, 0.85)
		var rxa := cx + half * pow(scl, 0.85)
		var plank_i := int(floorf(wy0 / plank_h))
		var alt := hash01(plank_i, 3)
		var base := Color("#F8BA70").lerp(Color("#E39A50"), alt)
		ci.draw_colored_polygon(PackedVector2Array([Vector2(lxa, ya), Vector2(rxa, ya), Vector2(rxa, yb), Vector2(lxa, yb)]), base)
		# top highlight band + grain line
		ci.draw_colored_polygon(PackedVector2Array([
			Vector2(lxa + 4.0 * scl, ya + 1.2), Vector2(rxa - 4.0 * scl, ya + 1.2),
			Vector2(rxa - 8.0 * scl, ya + (yb - ya) * 0.36), Vector2(lxa + 8.0 * scl, ya + (yb - ya) * 0.36),
		]), Color("#FFDCA6", 0.72))
		ci.draw_line(Vector2(lxa + 14.0 * scl, (ya + yb) * 0.5), Vector2(rxa - 20.0 * scl, (ya + yb) * 0.5), Color("#B8693A", 0.38), 1.4 * scl, true)
		# seam: dark outline + thin bright lip
		ci.draw_line(Vector2(lxa, yb), Vector2(rxa, yb), outline, 2.4 + scl, true)
		ci.draw_line(Vector2(lxa + 2.0, yb + 1.8 + scl * 0.5), Vector2(rxa - 2.0, yb + 1.8 + scl * 0.5), Color("#FFE2B4", 0.42), 1.0, true)
		# gold end studs
		var stud_r := 3.4 * scl
		ci.draw_circle(Vector2(lxa + 14.0 * scl, (ya + yb) * 0.5), stud_r + 1.0, outline)
		ci.draw_circle(Vector2(lxa + 14.0 * scl, (ya + yb) * 0.5), stud_r, pal["gold"])
		ci.draw_circle(Vector2(rxa - 14.0 * scl, (ya + yb) * 0.5), stud_r + 1.0, outline)
		ci.draw_circle(Vector2(rxa - 14.0 * scl, (ya + yb) * 0.5), stud_r, pal["gold"])
		drawn_any = true
	# side beams + red railings + gold-capped posts + glowing lanterns
	var post_step := 118.0
	var first_post := floorf((cam - 120.0) / post_step) * post_step
	for side_i in 2:
		var side := -1.0 if side_i == 0 else 1.0
		var prev_top := Vector2.ZERO
		var have_prev := false
		for i in 18:
			var wy_p := first_post + float(i) * post_step
			if wy_p < top_wy or wy_p > bottom_wy:
				have_prev = false
				continue
			var ly_p := linear_y_of(wy_p, cam, vh)
			if ly_p < horizon + 6.0 or ly_p > vh + 130.0:
				have_prev = false
				continue
			var sy_p := perspective_y(ly_p, vh)
			var sc := depth_scale_at(ly_p, vh)
			var px := project_x(cx + side * half, ly_p, vh)
			var post_h := 62.0 * sc
			var post_w := 11.0 * sc
			ci.draw_rect(Rect2(px - post_w * 0.5 - 2.2 * sc, sy_p - post_h - 2.2 * sc, post_w + 4.4 * sc, post_h + 2.2 * sc), outline)
			ci.draw_rect(Rect2(px - post_w * 0.5, sy_p - post_h, post_w, post_h), pal["bridgeRed"])
			ci.draw_rect(Rect2(px - post_w * 0.5, sy_p - post_h, post_w * 0.36, post_h), with_a(Color("#FF9AAE"), 0.95))
			ci.draw_rect(Rect2(px + post_w * 0.14, sy_p - post_h, post_w * 0.36, post_h), with_a(Color("#C42250"), 0.72))
			var cap_r := post_w * 0.85
			var cap_c := Vector2(px, sy_p - post_h - cap_r * 0.7)
			ci.draw_circle(cap_c, cap_r + 2.2 * sc, outline)
			ci.draw_circle(cap_c, cap_r, pal["gold"])
			ci.draw_circle(cap_c + Vector2(-cap_r * 0.3, -cap_r * 0.34), cap_r * 0.34, Color("#FFF7C2"))
			var top_pt := Vector2(px, sy_p - post_h + 8.0 * sc)
			if have_prev:
				ci.draw_line(prev_top, top_pt, outline, 8.4 * sc, true)
				ci.draw_line(prev_top, top_pt, pal["bridgeRed"], 5.2 * sc, true)
				ci.draw_line(prev_top + Vector2(0.0, -1.6 * sc), top_pt + Vector2(0.0, -1.6 * sc), Color("#FF9AAE"), 1.8 * sc, true)
				ci.draw_line(prev_top + Vector2(0.0, 18.0 * sc), top_pt + Vector2(0.0, 18.0 * sc), outline, 5.0 * sc, true)
				ci.draw_line(prev_top + Vector2(0.0, 18.0 * sc), top_pt + Vector2(0.0, 18.0 * sc), pal["bridgeTile"], 2.6 * sc, true)
			prev_top = top_pt
			have_prev = true
			if i % 3 == 0:
				var lc := Vector2(px, sy_p - post_h - 24.0 * sc)
				var flick := 0.7 + 0.3 * sin(clock * 9.0 + wy_p * 0.05 + side)
				ci.draw_circle(lc, 36.0 * sc * (0.9 + 0.1 * flick), with_a(pal["ember"], 0.22))
				ci.draw_circle(lc, 21.0 * sc * (0.9 + 0.1 * flick), with_a(pal["lantern"], 0.36))
				ci.draw_circle(lc, 13.0 * sc, outline)
				ci.draw_circle(lc, 10.2 * sc, Color("#FFD84D"))
				ci.draw_circle(lc, 5.6 * sc, Color("#FFF9D6"))
				ci.draw_line(Vector2(lc.x, lc.y + 13.0 * sc), Vector2(lc.x + sin(clock * 5.0 + wy_p) * 3.0 * sc, lc.y + 28.0 * sc), Color("#FF3D63"), 3.2 * sc, true)
		# continuous side beam (outline + red + highlight)
		var beam := PackedVector2Array()
		for i in range(0, 17):
			var ly_b2 := horizon + 6.0 + (vh * 1.1 - horizon) * float(i) / 16.0
			if ly_b2 < linear_y_of(bottom_wy, cam, vh) or ly_b2 > linear_y_of(top_wy, cam, vh):
				continue
			beam.append(Vector2(project_x(cx + side * half, ly_b2, vh), perspective_y(ly_b2, vh) + 4.0))
		if beam.size() >= 2:
			ci.draw_polyline(beam, outline, 11.0, true)
			ci.draw_polyline(beam, pal["bridgeRed"], 6.6, true)
			ci.draw_polyline(beam, with_a(Color("#FFA4B6"), 0.85), 2.0, true)
	# pale peach / cyan mist ribbon above the deck
	var mid_ly := clampf((linear_y_of(top_wy + 240.0, cam, vh) + linear_y_of(top_wy + 600.0, cam, vh)) * 0.5, horizon + 10.0, vh)
	var mid_y := perspective_y(mid_ly, vh)
	for i in 4:
		var mcol: Color = Color("#FFD9EC") if i % 2 == 0 else Color("#B6F2FF")
		ellipse(ci, 360.0 + sin(clock * 0.4 + float(i) * 1.3) * 90.0, mid_y - float(i) * 10.0, 330.0 - float(i) * 30.0, 16.0, with_a(mcol, 0.11), 16)
	if not drawn_any:
		return Vector2(-1.0, -1.0)
	var lp := project(cx, top_wy + 760.0, cam, vh)
	return Vector2(lp.x, lp.y)

# ---------------------------------------------------------------- foreground + atmosphere

static func draw_foreground(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var reeds: Array = env.get("decor", {}).get("reeds", [])
	var outline: Color = pal["outline"]
	var grass_dark: Color = Color(pal["grass"]).darkened(0.30)
	var grass_hi: Color = Color(pal["grassFar"]).lightened(0.18)
	# bright swaying anime grass blades along the bottom corners
	for reed in reeds:
		var rx := fposmod(float(reed["x"]) + sin(clock * 0.8 + float(reed["ph"])) * 3.0, VIEW_W + 80.0) - 40.0
		var h := float(reed["h"]) * (vh / 1280.0) * 1.2
		var base_y := vh + 8.0
		var sway := sin(clock * 1.9 + float(reed["ph"])) * 12.0
		var lean := float(reed["lean"])
		var tip := Vector2(rx + lean + sway, base_y - h)
		var midp := Vector2(rx + (lean + sway) * 0.4, base_y - h * 0.55)
		var blade := PackedVector2Array([
			Vector2(rx - 4.0, base_y), midp + Vector2(-3.2, 0.0), tip, midp + Vector2(3.2, 0.0), Vector2(rx + 4.0, base_y),
		])
		ci.draw_colored_polygon(blade, grass_dark)
		ci.draw_polyline(closed(blade), outline, 2.0, true)
		ci.draw_line(Vector2(rx - 0.8, base_y - 6.0), Vector2(midp.x - 1.0, midp.y), grass_hi, 2.2, true)
		if int(fposmod(float(reed["ph"]) * 10.0, 3.0)) == 0:
			ci.draw_circle(tip, 6.4, outline)
			ci.draw_circle(tip, 4.4, pal["petal"])
			ci.draw_circle(tip + Vector2(-1.4, -1.4), 1.8, Color("#FFFFFF"))
	# drifting bright petals along the bottom edge
	for i in 12:
		var px := fposmod(hash01(i, 71) * (VIEW_W + 200.0) + clock * (26.0 + 20.0 * hash01(i, 72)), VIEW_W + 200.0) - 100.0
		var py := vh - 30.0 - hash01(i, 73) * 110.0 + sin(clock * 1.7 + float(i)) * 12.0
		var rot := clock * (1.2 + hash01(i, 74)) + float(i)
		var pcol: Color = pal["petal"] if i % 2 == 0 else Color("#FF6F9E")
		ellipse(ci, px, py, 9.0, 4.6, with_a(pcol, 0.85), 8, rot)
	var _cam := cam

static func draw_atmosphere(ci: CanvasItem, env: Dictionary, fx: Dictionary) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var hit := float(fx.get("hit_flash", 0.0))
	var hp_ratio := float(fx.get("hp_ratio", 1.0))
	var boss := bool(fx.get("boss_active", false))
	var phase := int(fx.get("boss_phase", 0))
	# T1359: bright look — only a very light blue-violet cinematic tint, never dark
	for i in 5:
		ci.draw_rect(Rect2(-60.0, -40.0 + float(i) * vh * 0.022, VIEW_W + 120.0, vh * 0.022 + 1.0), Color(0.10, 0.11, 0.46, 0.10 * (1.0 - float(i) / 5.0)))
		ci.draw_rect(Rect2(-60.0, vh - float(i + 1) * vh * 0.02, VIEW_W + 120.0, vh * 0.02 + 1.0), Color(0.10, 0.08, 0.38, 0.12 * (1.0 - float(i) / 5.0)))
	for i in 4:
		var a := 0.03 + 0.014 * float(i)
		ci.draw_rect(Rect2(-40.0 + float(i) * 22.0, -40.0, 22.0, vh + 80.0), Color(0.14, 0.11, 0.46, a))
		ci.draw_rect(Rect2(VIEW_W + 40.0 - float(i + 1) * 22.0, -40.0, 22.0, vh + 80.0), Color(0.14, 0.11, 0.46, a))
	# low-health pink-red edge pulse
	if hp_ratio < 0.32 and hp_ratio > 0.0:
		var pulse := 0.5 + 0.5 * sin(clock * 6.0)
		var a2 := (0.32 - hp_ratio) / 0.32 * (0.16 + 0.12 * pulse)
		ci.draw_rect(Rect2(-60.0, -40.0, VIEW_W + 120.0, 66.0), Color(1.0, 0.22, 0.36, a2))
		ci.draw_rect(Rect2(-60.0, vh - 26.0, VIEW_W + 120.0, 66.0), Color(1.0, 0.22, 0.36, a2))
		ci.draw_rect(Rect2(-60.0, -40.0, 86.0, vh + 80.0), Color(1.0, 0.22, 0.36, a2))
		ci.draw_rect(Rect2(VIEW_W - 26.0, -40.0, 86.0, vh + 80.0), Color(1.0, 0.22, 0.36, a2))
	# hit flash: bright white-pink edge burst
	if hit > 0.0:
		var ha := clampf(hit / 0.18, 0.0, 1.0) * 0.30
		ci.draw_rect(Rect2(-60.0, -40.0, VIEW_W + 120.0, 70.0), Color(1.0, 0.86, 0.92, ha))
		ci.draw_rect(Rect2(-60.0, vh - 30.0, VIEW_W + 120.0, 70.0), Color(1.0, 0.86, 0.92, ha))
		ci.draw_rect(Rect2(-60.0, -40.0, 90.0, vh + 80.0), Color(1.0, 0.86, 0.92, ha))
		ci.draw_rect(Rect2(VIEW_W - 30.0, -40.0, 90.0, vh + 80.0), Color(1.0, 0.86, 0.92, ha))
	# boss tension: vivid purple-pink energy edges pulsing with phase
	if boss:
		var bp := 0.5 + 0.5 * sin(clock * (2.4 + float(phase) * 0.9))
		var ba := 0.11 + float(phase) * 0.05 + 0.05 * bp
		var bcol: Color = pal["boss"]
		for i in 4:
			var bw := 26.0
			ci.draw_rect(Rect2(-46.0 + float(i) * bw, -40.0, bw, vh + 80.0), with_a(bcol.lightened(0.18), ba * (1.0 - float(i) * 0.2)))
			ci.draw_rect(Rect2(VIEW_W + 46.0 - float(i + 1) * bw, -40.0, bw, vh + 80.0), with_a(bcol.lightened(0.18), ba * (1.0 - float(i) * 0.2)))
		ci.draw_rect(Rect2(-60.0, -40.0, VIEW_W + 120.0, 56.0), with_a(bcol.lightened(0.2), ba * 0.8))
		ci.draw_rect(Rect2(-60.0, vh - 18.0, VIEW_W + 120.0, 56.0), with_a(bcol.lightened(0.2), ba * 0.8))

# ---------------------------------------------------------------- particles

## Spawn helper that respects PARTICLE_CAP (oldest dropped first).
static func push_particle(list: Array, p: Dictionary, cap: int = PARTICLE_CAP) -> void:
	list.append(p)
	while list.size() > cap:
		list.pop_front()

## Advance visual-only particles / afterimages. Deterministic, bounded.
static func step_particles(list: Array, delta: float, gravity: float = 240.0, drag: float = 1.2) -> void:
	var kept: Array = []
	for p in list:
		p["t"] = float(p.get("t", 0.0)) + delta
		if float(p["t"]) >= float(p.get("life", 0.6)):
			continue
		p["x"] = float(p.get("x", 0.0)) + float(p.get("vx", 0.0)) * delta
		p["y"] = float(p.get("y", 0.0)) + float(p.get("vy", 0.0)) * delta
		p["vy"] = float(p.get("vy", 0.0)) - gravity * float(p.get("grav", 1.0)) * delta
		p["vx"] = float(p.get("vx", 0.0)) * exp(-drag * delta)
		kept.append(p)
	list.clear()
	for p in kept:
		list.append(p)

static func step_afterimages(list: Array, delta: float) -> void:
	var kept: Array = []
	for item in list:
		item["t"] = float(item.get("t", 0.0)) + delta
		if float(item["t"]) < float(item.get("life", 0.26)):
			kept.append(item)
	list.clear()
	for item in kept:
		list.append(item)
	while list.size() > MAX_AFTERIMAGES:
		list.pop_front()

static func draw_particles(ci: CanvasItem, env: Dictionary, list: Array, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var outline: Color = pal["outline"]
	for p in list:
		var ly := linear_y_of(float(p["y"]), cam, vh)
		if ly < -40.0 or ly > vh + 200.0:
			continue
		var sc := depth_scale_at(clampf(ly, horizon_y(vh), vh * 1.1), vh)
		var pos := Vector2(project_x(float(p["x"]), ly, vh), perspective_y(ly, vh))
		var t := clampf(float(p["t"]) / maxf(0.01, float(p.get("life", 0.6))), 0.0, 1.0)
		var col: Color = p.get("color", Color(1, 0.8, 0.4))
		var kind := str(p.get("kind", "spark"))
		match kind:
			"spark":
				var v := Vector2(float(p.get("vx", 0.0)), -float(p.get("vy", 0.0))) * 0.035 * sc
				var p0 := pos - v
				var sz := float(p.get("size", 2.4)) * sc
				ci.draw_line(p0, pos, with_a(col, 1.0 - t), maxf(1.4, sz * 1.15 * (1.0 - t * 0.5)), true)
				ci.draw_circle(pos, sz * 0.7, with_a(outline, (1.0 - t) * 0.5))
				sparkle(ci, pos, sz * 1.9 * (1.0 - t * 0.4), with_a(Color(1.0, 0.98, 0.92), (1.0 - t) * 0.95), t * 3.0)
			"ink", "blood":
				var r := float(p.get("size", 4.0)) * sc * (0.6 + t * 0.7)
				ci.draw_circle(pos, r + 1.6 * sc, with_a(outline, (1.0 - t) * 0.45))
				ci.draw_circle(pos, r, with_a(col, (1.0 - t) * 0.92))
				ci.draw_circle(pos + Vector2(-r * 0.3, -r * 0.3), r * 0.42, with_a(Color(1.0, 1.0, 1.0), (1.0 - t) * 0.75))
			"dust":
				var r2 := float(p.get("size", 9.0)) * sc * (0.6 + t * 1.4)
				ci.draw_circle(pos, r2, with_a(Color("#FFFFFF"), (1.0 - t) * 0.42))
				ci.draw_circle(pos + Vector2(r2 * 0.5, -r2 * 0.2), r2 * 0.65, with_a(Color("#D8CCFF"), (1.0 - t) * 0.34))
			"mote":
				var r3 := float(p.get("size", 3.0)) * sc * (1.0 - t * 0.4)
				ci.draw_circle(pos, r3 * 2.6, with_a(col, (1.0 - t) * 0.22))
				sparkle(ci, pos, r3 * 3.2, with_a(col, (1.0 - t) * 0.95), t * 2.0)
			"ring":
				var rr := (float(p.get("size", 12.0)) + t * float(p.get("grow", 90.0))) * sc
				ci.draw_arc(pos, rr, 0.0, TAU, 28, with_a(outline, (1.0 - t) * 0.35), maxf(2.4, 7.0 * (1.0 - t) * sc), true)
				ci.draw_arc(pos, rr, 0.0, TAU, 28, with_a(col, (1.0 - t) * 0.9), maxf(1.6, 5.0 * (1.0 - t) * sc), true)
				ci.draw_arc(pos, rr, 0.0, TAU, 28, with_a(Color(1.0, 1.0, 1.0), (1.0 - t) * 0.55), maxf(1.0, 1.8 * (1.0 - t) * sc), true)
			"flash":
				var rr2 := float(p.get("size", 16.0)) * sc * (0.5 + t * 1.2)
				sparkle(ci, pos, rr2 * 2.2, with_a(col, (1.0 - t) * 0.6), 0.4)
				ci.draw_circle(pos, rr2 * 0.7, with_a(outline, (1.0 - t) * 0.35))
				ci.draw_circle(pos, rr2 * 0.55, with_a(Color(1.0, 1.0, 0.96), (1.0 - t) * 0.85))
				sparkle(ci, pos, rr2 * 1.7, with_a(Color(1.0, 0.98, 0.9), (1.0 - t) * 0.9), t * 2.4)
			"slash":
				var ang2 := float(p.get("rot", 0.0))
				var rr3 := float(p.get("size", 40.0)) * sc
				ci.draw_arc(pos, rr3, ang2 - 0.95, ang2 + 0.95, 16, with_a(outline, (1.0 - t) * 0.4), maxf(2.0, 10.0 * (1.0 - t) * sc), true)
				ci.draw_arc(pos, rr3, ang2 - 0.9, ang2 + 0.9, 16, with_a(col, (1.0 - t) * 0.95), maxf(1.6, 8.0 * (1.0 - t) * sc), true)
				ci.draw_arc(pos, rr3, ang2 - 0.72, ang2 + 0.72, 14, with_a(Color(1.0, 1.0, 1.0), (1.0 - t) * 0.9), maxf(1.0, 3.0 * (1.0 - t) * sc), true)
			_:
				ci.draw_circle(pos, float(p.get("size", 4.0)) * sc, with_a(col, (1.0 - t) * 0.8))

# ---------------------------------------------------------------- anime HUD / UI ornaments

## Grow a rectangle (rounded when `rad > 0`).
static func grow_round(r: Rect2, pad: float, rad: float) -> PackedVector2Array:
	return rounded_rect(Rect2(r.position - Vector2(pad, pad), r.size + Vector2(pad * 2.0, pad * 2.0)), rad)

## Anime mobile-game panel: rounded deep-blue glass card with a thick deep
## indigo outline, white/cyan border, top gloss and corner sparkles.
static func draw_lacquer_panel(ci: CanvasItem, r: Rect2, pal: Dictionary, cut: float = 12.0, alpha_mul: float = 1.0, accent: Variant = null) -> void:
	var bg: Color = pal["hudBg"]
	var outline: Color = pal["outline"]
	var border: Color = pal["hudGlow"] if accent == null else accent
	var rad := cut + 6.0
	var am := clampf(alpha_mul, 0.0, 1.0)
	# drop shadow
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(0.0, 5.0), r.size), rad), Color(0.05, 0.04, 0.22, 0.34 * am))
	# dark outline + white/colored border + glass body
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position - Vector2(3.2, 3.2), r.size + Vector2(6.4, 6.4)), rad + 3.2), with_a(outline, 0.95 * am))
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position - Vector2(1.0, 1.0), r.size + Vector2(2.0, 2.0)), rad + 1.0), with_a(Color(1.0, 1.0, 1.0), 0.92 * am))
	ci.draw_colored_polygon(rounded_rect(r, rad), with_a(bg, 0.88 * am))
	# blue gradient bands (top lighter, bottom deeper) for a glossy 2D look
	var top_c := Color("#3A63E8")
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(2.4, 2.4), Vector2(r.size.x - 4.8, r.size.y * 0.46)), maxf(2.0, rad - 2.0)), with_a(top_c, 0.42 * am))
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(5.0, 4.0), Vector2(r.size.x - 10.0, r.size.y * 0.2)), maxf(2.0, rad - 4.0)), Color(1.0, 1.0, 1.0, 0.14 * am))
	# accent border line + inner hairline
	ci.draw_polyline(closed(rounded_rect(Rect2(r.position + Vector2(4.0, 4.0), r.size - Vector2(8.0, 8.0)), maxf(2.0, rad - 4.0))), with_a(border, 0.9 * am), 2.2, true)
	# corner star accents
	sparkle(ci, Vector2(r.position.x + 16.0, r.position.y + 2.0), 8.0, with_a(pal["hudLine"], 0.95 * am), 0.2)
	sparkle(ci, Vector2(r.end.x - 14.0, r.position.y + 2.0), 6.0, with_a(border, 0.9 * am), 0.5)

static func draw_cloud_curl(ci: CanvasItem, c: Vector2, r: float, col: Color, width: float = 1.6) -> void:
	ci.draw_arc(c, r, PI * 0.15, PI * 1.55, 12, col, width, true)
	ci.draw_arc(c + Vector2(r * 0.55, -r * 0.25), r * 0.55, PI * 0.6, PI * 2.0, 10, col, width, true)

## Anime announcement ribbon: slanted bright blue→pink band with thick outline,
## white border, chevrons and sparkles (replaces the T1356 ink brush banner).
static func draw_brush_banner(ci: CanvasItem, cx: float, y: float, w: float, h: float, pal: Dictionary, open_t: float = 1.0) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var t := clampf(open_t, 0.0, 1.0)
	var hw := w * 0.5 * (0.72 + 0.28 * t)
	var a := clampf(t * 1.2, 0.0, 1.0)
	var skew := 18.0
	var top := y
	var bot := y + h
	var outer := PackedVector2Array([
		Vector2(cx - hw + skew, top), Vector2(cx + hw + skew, top),
		Vector2(cx + hw - skew, bot), Vector2(cx - hw - skew, bot),
	])
	# shadow + dark outline (grow)
	var grow := 4.0
	var shadow := PackedVector2Array([
		Vector2(cx - hw + skew + 3.0, top + 5.0), Vector2(cx + hw + skew + 3.0, top + 5.0),
		Vector2(cx + hw - skew + 3.0, bot + 5.0), Vector2(cx - hw - skew + 3.0, bot + 5.0),
	])
	ci.draw_colored_polygon(shadow, Color(0.05, 0.04, 0.22, 0.34 * a))
	var out_pts := PackedVector2Array([
		Vector2(cx - hw + skew - grow, top - grow), Vector2(cx + hw + skew + grow, top - grow),
		Vector2(cx + hw - skew + grow, bot + grow), Vector2(cx - hw - skew - grow, bot + grow),
	])
	ci.draw_colored_polygon(out_pts, with_a(outline, 0.95 * a))
	# white border
	ci.draw_colored_polygon(PackedVector2Array([
		Vector2(cx - hw + skew - 2.0, top - 2.0), Vector2(cx + hw + skew + 2.0, top - 2.0),
		Vector2(cx + hw - skew + 2.0, bot + 2.0), Vector2(cx - hw - skew - 2.0, bot + 2.0),
	]), Color(1.0, 1.0, 1.0, 0.95 * a))
	# blue body + pink right half + gloss stripe
	ci.draw_colored_polygon(outer, Color(pal["hudBlue"], 0.98 * a))
	var mid := PackedVector2Array([
		Vector2(cx + hw * 0.05 + skew, top), Vector2(cx + hw + skew, top),
		Vector2(cx + hw - skew, bot), Vector2(cx + hw * 0.05 - skew, bot),
	])
	ci.draw_colored_polygon(mid, Color("#FF4D9E", 0.85 * a))
	ci.draw_colored_polygon(PackedVector2Array([
		Vector2(cx - hw + skew + 8.0, top + 4.0), Vector2(cx + hw + skew - 10.0, top + 4.0),
		Vector2(cx + hw + skew - 22.0, top + h * 0.42), Vector2(cx - hw + skew - 4.0, top + h * 0.42),
	]), Color(1.0, 1.0, 1.0, 0.20 * a))
	ci.draw_polyline(closed(outer), with_a(pal["hudGlow"], 0.95 * a), 2.4, true)
	# gold inner trim + end chevrons + sparkles
	ci.draw_line(Vector2(cx - hw + skew + 14.0, bot - 4.0), Vector2(cx + hw - skew - 14.0, bot - 4.0), with_a(gold, 0.9 * a), 2.4, true)
	for sgn in [-1.0, 1.0]:
		var bx: float = cx + sgn * (hw - 10.0)
		ci.draw_line(Vector2(bx - sgn * 12.0, y + h * 0.5 - 9.0), Vector2(bx + sgn * 6.0, y + h * 0.5), with_a(Color(1.0, 1.0, 1.0), 0.95 * a), 3.0, true)
		ci.draw_line(Vector2(bx - sgn * 12.0, y + h * 0.5 + 9.0), Vector2(bx + sgn * 6.0, y + h * 0.5), with_a(Color(1.0, 1.0, 1.0), 0.95 * a), 3.0, true)
		sparkle(ci, Vector2(cx + sgn * (hw + 10.0), y + h * 0.5), 11.0, with_a(gold, 0.95 * a), 0.3 + 0.4 * sgn)

## Anime badge: rounded square with gradient fill, thick outline, white border.
static func draw_seal(ci: CanvasItem, r: Rect2, text_col: Color, fill: Color, pal: Dictionary) -> void:
	var outline: Color = pal["outline"]
	var rad := minf(r.size.x, r.size.y) * 0.3
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position - Vector2(2.4, 2.4), r.size + Vector2(4.8, 4.8)), rad + 2.4), outline)
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position - Vector2(1.0, 1.0), r.size + Vector2(2.0, 2.0)), rad + 1.0), Color(1.0, 1.0, 1.0))
	ci.draw_colored_polygon(rounded_rect(r, rad), fill)
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(3.0, 2.0), Vector2(r.size.x - 6.0, r.size.y * 0.36)), maxf(2.0, rad * 0.6)), Color(1.0, 1.0, 1.0, 0.28))
	ci.draw_polyline(closed(rounded_rect(Rect2(r.position + Vector2(3.0, 3.0), r.size - Vector2(6.0, 6.0)), maxf(2.0, rad * 0.7))), with_a(text_col, 0.85), 1.8, true)

## Glossy anime capsule bar (HP / progress / boss): thick outline, white border,
## pale lag bar, gradient fill, gloss highlight, front sparkle.
static func draw_gold_bar(ci: CanvasItem, r: Rect2, ratio: float, fill_a: Color, fill_b: Color, lag_ratio: float, pal: Dictionary) -> void:
	var outline: Color = pal["outline"]
	var rad := r.size.y * 0.5
	var rr := clampf(ratio, 0.0, 1.0)
	var lr := clampf(maxf(lag_ratio, rr), 0.0, 1.0)
	# outline + white frame + dark track
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position - Vector2(3.4, 3.4), r.size + Vector2(6.8, 6.8)), rad + 3.4), outline)
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position - Vector2(1.6, 1.6), r.size + Vector2(3.2, 3.2)), rad + 1.6), Color(1.0, 1.0, 1.0))
	ci.draw_colored_polygon(rounded_rect(r, rad), pal["hpBg"])
	ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(2.0, r.size.y * 0.55), Vector2(r.size.x - 4.0, r.size.y * 0.4)), maxf(1.0, rad * 0.5)), Color(0.05, 0.04, 0.25, 0.35))
	# lagging damage bar (pale cream capsule)
	if lr > rr + 0.004:
		var lw := maxf(r.size.y, r.size.x * lr)
		ci.draw_colored_polygon(rounded_rect(Rect2(r.position, Vector2(lw, r.size.y)), rad), Color("#FFE7B0"))
	# gradient fill (bands along x) + capsule clipping by polygon shape
	if rr > 0.0:
		var fw := maxf(r.size.y, r.size.x * rr)
		ci.draw_colored_polygon(_bar_fill_pts(r, fw), fill_b.darkened(0.08))
		var inner_r := Rect2(r.position + Vector2(rad * 0.4, 2.0), Vector2(fw - rad * 0.8, r.size.y - 4.0))
		var segs := 4
		for i in segs:
			var x0 := inner_r.position.x + inner_r.size.x * float(i) / float(segs)
			var x1 := inner_r.position.x + inner_r.size.x * float(i + 1) / float(segs)
			var col := fill_a.lerp(fill_b, float(i) / float(maxi(1, segs - 1)))
			ci.draw_rect(Rect2(x0, inner_r.position.y + inner_r.size.y * 0.5, x1 - x0 + 0.6, inner_r.size.y * 0.5), col)
			ci.draw_rect(Rect2(x0, inner_r.position.y, x1 - x0 + 0.6, inner_r.size.y * 0.5), col.lightened(0.16))
		# gloss top strip + diagonal shine
		ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(rad * 0.5, 2.0), Vector2(fw - rad, r.size.y * 0.34)), r.size.y * 0.17), Color(1.0, 1.0, 1.0, 0.48))
		var sh_x := r.position.x + fw * 0.55
		ci.draw_colored_polygon(PackedVector2Array([
			Vector2(sh_x, r.position.y + 2.0), Vector2(sh_x + r.size.y * 0.45, r.position.y + 2.0),
			Vector2(sh_x + r.size.y * 0.15, r.end.y - 2.0), Vector2(sh_x - r.size.y * 0.3, r.end.y - 2.0),
		]), Color(1.0, 1.0, 1.0, 0.30))
		sparkle(ci, Vector2(r.position.x + minf(fw - rad * 0.5, r.size.x - rad * 0.5), r.position.y + r.size.y * 0.5), r.size.y * 0.9, Color(1.0, 1.0, 1.0, 0.95), 0.2)
	ci.draw_polyline(closed(rounded_rect(Rect2(r.position - Vector2(1.6, 1.6), r.size + Vector2(3.2, 3.2)), rad + 1.6)), with_a(outline, 0.55), 1.2, true)

static func _bar_fill_pts(r: Rect2, fw: float) -> PackedVector2Array:
	var rad := r.size.y * 0.5
	var pts := PackedVector2Array()
	var n := 6
	var fx := clampf(fw, rad * 2.0, r.size.x)
	for i in range(n + 1):
		var a := -PI * 0.5 - PI * float(i) / float(n)
		pts.append(Vector2(r.position.x + rad + cos(a) * rad, r.position.y + rad + sin(a) * rad))
	for i in range(n + 1):
		var a2 := PI * 0.5 - PI * float(i) / float(n)
		pts.append(Vector2(r.position.x + fx - rad + cos(a2) * rad, r.position.y + rad + sin(a2) * rad))
	return pts

## Bright anime button / stat card: rounded, thick outline, white border, gloss.
static func draw_button_plate(ci: CanvasItem, r: Rect2, pal: Dictionary, active: bool = false, hot: bool = false) -> void:
	var outline: Color = pal["outline"]
	var rad := minf(r.size.y * 0.42, 18.0)
	if hot:
		draw_card(ci, r, pal, Color("#FFB13B") if not active else Color("#FFD24D"), Color(1.0, 1.0, 1.0), rad)
		ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(6.0, 3.4), Vector2(r.size.x - 12.0, r.size.y * 0.34)), maxf(2.0, rad - 4.0)), Color(1.0, 0.96, 0.8, 0.55))
		sparkle(ci, Vector2(r.position.x + 18.0, r.position.y + r.size.y * 0.5), 10.0, Color(1.0, 1.0, 1.0, 0.95), 0.2)
	else:
		var fill: Color = Color("#3D6BFF") if active else Color("#2A44C8")
		draw_card(ci, r, pal, fill, pal["hudGlow"] if active else Color(0.72, 0.86, 1.0), rad)
		if active:
			ci.draw_colored_polygon(rounded_rect(Rect2(r.position + Vector2(6.0, 3.0), Vector2(r.size.x - 12.0, r.size.y * 0.36)), maxf(2.0, rad - 4.0)), Color(1.0, 1.0, 1.0, 0.34))
		sparkle(ci, Vector2(r.position.x + 16.0, r.position.y + r.size.y * 0.5), 7.0, with_a(pal["hudLine"], 0.9), 0.2)
	ci.draw_polyline(closed(rounded_rect(Rect2(r.position - Vector2(1.0, 1.0), r.size + Vector2(2.0, 2.0)), rad + 1.0)), with_a(outline, 0.6), 1.4, true)

static func draw_cooldown_wedge(ci: CanvasItem, c: Vector2, radius: float, frac: float, col: Color) -> void:
	var f := clampf(frac, 0.0, 1.0)
	if f <= 0.01:
		return
	var pts := PackedVector2Array()
	pts.append(c)
	var steps := 20
	var start := -PI * 0.5
	for i in range(steps + 1):
		var a := start + TAU * f * float(i) / float(steps)
		pts.append(c + Vector2(cos(a), sin(a)) * radius)
	ci.draw_colored_polygon(pts, col)

## Glowing anime joystick ring: cyan halo ring, white border, rotating stars,
## direction chevrons.
static func draw_joy_ring(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, active: bool, clock: float) -> void:
	var outline: Color = pal["outline"]
	var glow: Color = pal["hudGlow"]
	var a := 1.0 if active else 0.72
	# soft glass disc
	ci.draw_circle(c, r + 3.0, with_a(outline, 0.55 * a))
	ci.draw_circle(c, r, with_a(Color("#2A3BB8"), 0.42 * a))
	ci.draw_circle(c, r * 0.86, with_a(Color("#3E62E8"), 0.30 * a))
	# white border ring + cyan glow ring + rotating dashes
	ci.draw_arc(c, r, 0.0, TAU, 48, Color(1.0, 1.0, 1.0, 0.95 * a), 4.4, true)
	ci.draw_arc(c, r - 6.0, 0.0, TAU, 48, with_a(glow, 0.85 * a), 2.6, true)
	for i in 8:
		var ang := float(i) * TAU / 8.0 + (clock * 0.5 if active else 0.0)
		var p := c + Vector2(cos(ang), sin(ang)) * (r - 15.0)
		if i % 2 == 0:
			sparkle(ci, p, 8.0, with_a(Color(1.0, 1.0, 0.86), 0.95 * a), ang)
		else:
			ci.draw_circle(p, 3.4, with_a(glow, 0.9 * a))
	# cardinal chevrons
	for i in 4:
		var ang2 := float(i) * TAU / 4.0
		var dir := Vector2(cos(ang2), sin(ang2))
		var tip := c + dir * (r + 11.0)
		var base := tip - dir * 10.0
		var perp := Vector2(-dir.y, dir.x)
		ci.draw_colored_polygon(PackedVector2Array([tip, base + perp * 6.0, base - perp * 6.0]), with_a(Color(1.0, 1.0, 1.0), 0.92 * a))

## Anime skill button: big glossy gradient disc (pink / cyan), thick white +
## deep-indigo outline, sparkles, inner star motif and press glow.
static func draw_ornate_action_ring(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, base_col: Color, ready: bool, press_glow: float, clock: float, is_dodge: bool) -> void:
	var outline: Color = pal["outline"]
	var glow := clampf(press_glow, 0.0, 1.0)
	var hi := base_col.lightened(0.38)
	var deep := base_col.darkened(0.32)
	# outer aura when ready
	if ready:
		var pulse := 0.5 + 0.5 * sin(clock * 3.4 + (1.3 if is_dodge else 0.0))
		ci.draw_circle(c, r + 18.0 + pulse * 4.0, with_a(hi, 0.16 + 0.08 * pulse))
		ci.draw_arc(c, r + 12.0 + pulse * 3.0, 0.0, TAU, 44, with_a(Color(1.0, 1.0, 1.0), 0.35 + 0.25 * pulse), 2.4, true)
	# thick outline + white ring + gradient disc
	ci.draw_circle(c, r + 5.0, outline)
	ci.draw_circle(c, r + 2.0, Color(1.0, 1.0, 1.0))
	ci.draw_circle(c, r, deep)
	ci.draw_circle(c + Vector2(0.0, -r * 0.06), r * 0.9, base_col)
	ci.draw_circle(c + Vector2(-r * 0.12, -r * 0.16), r * 0.66, hi)
	ci.draw_circle(c + Vector2(-r * 0.22, -r * 0.3), r * 0.36, Color(1.0, 1.0, 1.0, 0.42))
	# bottom shade crescent + top gloss arc
	ci.draw_arc(c, r * 0.86, PI * 0.12, PI * 0.88, 20, with_a(deep, 0.55), r * 0.16, true)
	ci.draw_arc(c, r * 0.78, -PI * 0.86, -PI * 0.22, 20, Color(1.0, 1.0, 1.0, 0.6 if ready else 0.35), r * 0.1, true)
	# inner ring + rotating star motif
	ci.draw_arc(c, r * 0.7, 0.0, TAU, 40, with_a(Color(1.0, 1.0, 1.0), 0.55), 2.0, true)
	if not ready:
		ci.draw_circle(c, r, with_a(Color("#16205C"), 0.42))
	var count := 8 if not is_dodge else 6
	for i in count:
		var ang := float(i) * TAU / float(count) + (clock * 0.6 if ready else 0.0)
		var p := c + Vector2(cos(ang), sin(ang)) * (r - 13.0)
		if i % 2 == 0:
			sparkle(ci, p, 7.0 if not is_dodge else 6.0, with_a(Color(1.0, 1.0, 0.92), 0.92 if ready else 0.4), ang)
		else:
			ci.draw_circle(p, 2.8, with_a(Color(1.0, 1.0, 1.0), 0.8 if ready else 0.35))
	# central 4-point star + rotating arc (dodge shows 2 speed arcs)
	if is_dodge:
		for k in 2:
			var a0 := clock * 4.0 + float(k) * PI
			ci.draw_arc(c, r * 0.46, a0, a0 + 1.2, 14, Color(1.0, 1.0, 1.0, 0.8 if ready else 0.35), 4.0, true)
		sparkle(ci, c, r * 0.34, Color(1.0, 1.0, 1.0, 0.34 if ready else 0.16), clock * 1.5)
	else:
		sparkle(ci, c, r * 0.46, Color(1.0, 1.0, 1.0, 0.26 if ready else 0.12), clock * 0.8)
		ci.draw_arc(c, r * 0.38, clock * 1.2, clock * 1.2 + PI * 0.75, 14, Color(1.0, 1.0, 1.0, 0.55 if ready else 0.2), 2.6, true)
		ci.draw_arc(c, r * 0.38, clock * 1.2 + PI, clock * 1.2 + PI * 1.75, 14, Color(1.0, 1.0, 1.0, 0.55 if ready else 0.2), 2.6, true)
	if glow > 0.0:
		ci.draw_arc(c, r + 1.0, 0.0, TAU, 48, Color(1.0, 1.0, 1.0, glow * 0.9), 4.0, true)

# ---------------------------------------------------------------- T1359 anime UI helpers

## Circular anime hero avatar (used in the top-left HUD card): silver high
## ponytail, big cyan eyes, gold headband, royal-blue armor collar, gold ring.
static func draw_hero_avatar(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, clock: float) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	# outer shadow + gold ring + dark outline + white ring + blue sky disc
	ci.draw_circle(c + Vector2(0.0, 3.0), r + 5.0, Color(0.05, 0.04, 0.22, 0.36))
	ci.draw_circle(c, r + 5.0, outline)
	ci.draw_circle(c, r + 3.4, gold)
	ci.draw_circle(c, r + 1.6, Color(1.0, 1.0, 1.0))
	ci.draw_circle(c, r, Color("#2F63FF"))
	ci.draw_circle(c + Vector2(0.0, r * 0.22), r * 0.9, Color("#6C8CFF"))
	ci.draw_circle(c + Vector2(-r * 0.3, -r * 0.36), r * 0.62, Color(0.62, 0.78, 1.0, 0.55))
	# ponytail behind (silver with cyan shade) sweeping to the right
	var sw := sin(clock * 3.0) * r * 0.06
	var pony := PackedVector2Array([
		c + Vector2(r * 0.34, -r * 0.62), c + Vector2(r * 0.86 + sw, -r * 0.36),
		c + Vector2(r * 0.94 + sw, r * 0.12), c + Vector2(r * 0.62 + sw * 0.6, r * 0.34),
		c + Vector2(r * 0.52, -r * 0.08), c + Vector2(r * 0.28, -r * 0.2),
	])
	cel_shape(ci, pony, Color("#E9EEFF"), outline, 2.4, Color("#9FB3F2"), PackedVector2Array([
		c + Vector2(r * 0.44, -r * 0.5), c + Vector2(r * 0.84 + sw, -r * 0.28), c + Vector2(r * 0.9 + sw, r * 0.06), c + Vector2(r * 0.56, -r * 0.06),
	]), Color("#FFFFFF"), PackedVector2Array([
		c + Vector2(r * 0.38, -r * 0.56), c + Vector2(r * 0.66 + sw * 0.5, -r * 0.44), c + Vector2(r * 0.52, -r * 0.34),
	]))
	# shoulders / royal-blue armor collar
	cel_shape(ci, PackedVector2Array([
		c + Vector2(-r * 0.86, r * 0.98), c + Vector2(-r * 0.62, r * 0.46), c + Vector2(0.0, r * 0.32),
		c + Vector2(r * 0.62, r * 0.46), c + Vector2(r * 0.86, r * 0.98),
	]), Color("#3D6BFF"), outline, 2.2, Color("#2A48C4"), PackedVector2Array([
		c + Vector2(r * 0.16, r * 0.34), c + Vector2(r * 0.62, r * 0.46), c + Vector2(r * 0.86, r * 0.98), c + Vector2(r * 0.3, r * 0.98),
	]))
	# white chest plate + gold collar ornament
	cel_shape(ci, PackedVector2Array([
		c + Vector2(-r * 0.3, r * 0.46), c + Vector2(0.0, r * 0.6), c + Vector2(r * 0.3, r * 0.46),
		c + Vector2(r * 0.2, r * 0.98), c + Vector2(-r * 0.2, r * 0.98),
	]), Color("#F2F7FF"), outline, 2.0, Color("#B9C8F2"), PackedVector2Array([
		c + Vector2(r * 0.02, r * 0.6), c + Vector2(r * 0.3, r * 0.46), c + Vector2(r * 0.2, r * 0.98), c + Vector2(r * 0.04, r * 0.98),
	]))
	ci.draw_circle(c + Vector2(0.0, r * 0.52), r * 0.12, gold)
	ci.draw_circle(c + Vector2(0.0, r * 0.52), r * 0.06, pal["sword"])
	# face (clean anime jaw) with cel shade
	var fc := c + Vector2(0.0, -r * 0.06)
	var face := PackedVector2Array([
		fc + Vector2(-r * 0.52, -r * 0.42), fc + Vector2(r * 0.52, -r * 0.42),
		fc + Vector2(r * 0.54, r * 0.04), fc + Vector2(r * 0.28, r * 0.5),
		fc + Vector2(0.0, r * 0.62), fc + Vector2(-r * 0.28, r * 0.5), fc + Vector2(-r * 0.54, r * 0.04),
	])
	cel_shape(ci, face, Color("#FFE6CC"), outline, 2.2, Color("#F5BFA0"), PackedVector2Array([
		fc + Vector2(r * 0.14, -r * 0.42), fc + Vector2(r * 0.52, -r * 0.42), fc + Vector2(r * 0.54, r * 0.04),
		fc + Vector2(r * 0.28, r * 0.5), fc + Vector2(0.0, r * 0.62), fc + Vector2(r * 0.1, r * 0.2),
	]))
	# big anime eyes: white sclera, cyan iris, dark pupil, two white highlights
	for sgn in [-1.0, 1.0]:
		var ec := fc + Vector2(sgn * r * 0.26, r * 0.02)
		ellipse(ci, ec.x, ec.y, r * 0.19, r * 0.23, outline, 16)
		ellipse(ci, ec.x + sgn * r * 0.01, ec.y + r * 0.01, r * 0.15, r * 0.19, Color("#FFFFFF"), 14)
		ellipse(ci, ec.x + sgn * r * 0.03, ec.y + r * 0.03, r * 0.115, r * 0.15, Color("#2FB6FF"), 14)
		ellipse(ci, ec.x + sgn * r * 0.03, ec.y + r * 0.05, r * 0.06, r * 0.085, Color("#14205A"), 12)
		ci.draw_circle(ec + Vector2(-r * 0.04, -r * 0.06), r * 0.055, Color("#FFFFFF"))
		ci.draw_circle(ec + Vector2(r * 0.05, r * 0.1), r * 0.028, Color(0.75, 0.95, 1.0, 0.95))
		# sharp dark brow
		ci.draw_line(fc + Vector2(sgn * r * 0.46, -r * 0.22), fc + Vector2(sgn * r * 0.1, -r * 0.3), outline, r * 0.075, true)
	# nose hint + confident smile
	ci.draw_line(fc + Vector2(r * 0.02, r * 0.24), fc + Vector2(r * 0.07, r * 0.32), Color("#D98F7A"), r * 0.05, true)
	ci.draw_polyline(PackedVector2Array([
		fc + Vector2(-r * 0.12, r * 0.42), fc + Vector2(0.0, r * 0.48), fc + Vector2(r * 0.14, r * 0.4),
	]), Color("#B04A55"), r * 0.06, true)
	# silver bangs (spiky strands + highlight) + gold headband with blue gem
	var hair := Color("#EDF2FF")
	var hair_shade := Color("#9FB3F2")
	var bangs := PackedVector2Array([
		fc + Vector2(-r * 0.62, -r * 0.28), fc + Vector2(-r * 0.56, -r * 0.72), fc + Vector2(-r * 0.2, -r * 0.9),
		fc + Vector2(r * 0.24, -r * 0.9), fc + Vector2(r * 0.6, -r * 0.7), fc + Vector2(r * 0.64, -r * 0.26),
		fc + Vector2(r * 0.4, -r * 0.46), fc + Vector2(r * 0.26, -r * 0.18), fc + Vector2(r * 0.1, -r * 0.48),
		fc + Vector2(-r * 0.08, -r * 0.14), fc + Vector2(-r * 0.24, -r * 0.5), fc + Vector2(-r * 0.42, -r * 0.2),
	])
	cel_shape(ci, bangs, hair, outline, 2.2, hair_shade, PackedVector2Array([
		fc + Vector2(r * 0.1, -r * 0.48), fc + Vector2(r * 0.26, -r * 0.18), fc + Vector2(r * 0.4, -r * 0.46),
		fc + Vector2(r * 0.6, -r * 0.7), fc + Vector2(r * 0.3, -r * 0.66),
	]), Color("#FFFFFF"), PackedVector2Array([
		fc + Vector2(-r * 0.4, -r * 0.72), fc + Vector2(-r * 0.14, -r * 0.84), fc + Vector2(-r * 0.2, -r * 0.66),
	]))
	# gold headband + gem
	ci.draw_polyline(PackedVector2Array([
		fc + Vector2(-r * 0.58, -r * 0.44), fc + Vector2(0.0, -r * 0.6), fc + Vector2(r * 0.58, -r * 0.44),
	]), outline, r * 0.16, true)
	ci.draw_polyline(PackedVector2Array([
		fc + Vector2(-r * 0.58, -r * 0.44), fc + Vector2(0.0, -r * 0.6), fc + Vector2(r * 0.58, -r * 0.44),
	]), gold, r * 0.09, true)
	ci.draw_circle(fc + Vector2(0.0, -r * 0.6), r * 0.1, outline)
	ci.draw_circle(fc + Vector2(0.0, -r * 0.6), r * 0.065, pal["sword"])
	# rim light arc + gloss + level star badge
	ci.draw_arc(c, r - 2.0, -PI * 0.86, -PI * 0.2, 16, Color(1.0, 1.0, 1.0, 0.55), 3.0, true)
	ci.draw_circle(c + Vector2(r * 0.64, r * 0.64), r * 0.3, outline)
	ci.draw_circle(c + Vector2(r * 0.64, r * 0.64), r * 0.24, gold)
	sparkle(ci, c + Vector2(r * 0.64, r * 0.64), r * 0.18, Color("#FFFFFF"), 0.2)

## 4-point star badge (result screen emblem / BOSS marker).
static func draw_star_badge(ci: CanvasItem, c: Vector2, r: float, col_a: Color, col_b: Color, pal: Dictionary, rot: float = 0.0) -> void:
	var outline: Color = pal["outline"]
	ci.draw_circle(c + Vector2(0.0, 3.0), r + 4.0, Color(0.05, 0.04, 0.22, 0.32))
	ci.draw_circle(c, r + 4.0, outline)
	ci.draw_circle(c, r + 2.0, Color(1.0, 1.0, 1.0))
	ci.draw_circle(c, r, col_b)
	ci.draw_circle(c + Vector2(-r * 0.14, -r * 0.16), r * 0.72, col_a)
	ci.draw_circle(c + Vector2(-r * 0.3, -r * 0.34), r * 0.32, Color(1.0, 1.0, 1.0, 0.45))
	ci.draw_polyline(closed(star_pts(c, r * 0.76, r * 0.32, 5, rot - PI * 0.5)), Color(1.0, 1.0, 1.0), 4.0, true)
	ci.draw_colored_polygon(star_pts(c, r * 0.72, r * 0.28, 5, rot - PI * 0.5), col_a.lightened(0.25))
	sparkle(ci, c + Vector2(r * 0.74, -r * 0.74), r * 0.34, Color(1.0, 1.0, 1.0), 0.3)

## Radial anime speed-line burst (result / intro screens).
static func draw_speed_rays(ci: CanvasItem, c: Vector2, r_in: float, r_out: float, count: int, col: Color, rot: float = 0.0) -> void:
	for i in count:
		var a := rot + float(i) * TAU / float(count)
		var w := TAU / float(count) * (0.16 + 0.18 * hash01(i, 5))
		var r0 := r_in * (0.72 + 0.5 * hash01(i, 9))
		ci.draw_colored_polygon(PackedVector2Array([
			c + Vector2(cos(a), sin(a)) * r0,
			c + Vector2(cos(a - w), sin(a - w)) * r_out,
			c + Vector2(cos(a + w), sin(a + w)) * r_out,
		]), with_a(col, 0.14 + 0.16 * hash01(i, 13)))

## Confetti ribbon / star dust particles for victory screens.
static func draw_confetti(ci: CanvasItem, c: Vector2, clock: float, radius: float, count: int, pal: Dictionary) -> void:
	var cols := [pal["hudLine"], pal["petal"], pal["hudGlow"], pal["gold"], Color("#FF6F9E"), Color("#8CF2CC")]
	for i in count:
		var ph := hash01(i, 31) * TAU
		var ang := ph + clock * (0.28 + 0.24 * hash01(i, 32))
		var rr := radius * (0.32 + 0.68 * hash01(i, 33))
		var p := c + Vector2(cos(ang) * rr, sin(ang) * rr * 0.72 + sin(clock * 1.7 + ph) * 12.0)
		if i % 4 == 0:
			sparkle(ci, p, 9.0 + 6.0 * hash01(i, 34), with_a(cols[i % cols.size()], 0.9), clock * 1.2 + ph)
		else:
			var rot := clock * (1.4 + hash01(i, 35)) + ph
			ellipse(ci, p.x, p.y, 9.0, 4.4, with_a(cols[i % cols.size()], 0.9), 8, rot)

## Character silhouette medallion for dialogue speakers (no external portraits).
static func draw_speaker_avatar(ci: CanvasItem, c: Vector2, r: float, col: Color, pal: Dictionary, clock: float) -> void:
	var outline: Color = pal["outline"]
	ci.draw_circle(c + Vector2(0.0, 2.0), r + 4.0, Color(0.05, 0.04, 0.22, 0.34))
	ci.draw_circle(c, r + 4.0, outline)
	ci.draw_circle(c, r + 2.2, Color(1.0, 1.0, 1.0))
	ci.draw_circle(c, r, col.darkened(0.35))
	ci.draw_circle(c + Vector2(-r * 0.2, -r * 0.24), r * 0.86, col)
	# head + shoulders silhouette with rim highlight
	var sil := Color(1.0, 1.0, 1.0, 0.95)
	ci.draw_circle(c + Vector2(0.0, -r * 0.2), r * 0.34, sil)
	ellipse(ci, c.x, c.y + r * 0.72, r * 0.62, r * 0.46, sil, 16)
	# hair spike accent
	ci.draw_colored_polygon(PackedVector2Array([
		c + Vector2(-r * 0.34, -r * 0.4), c + Vector2(-r * 0.14, -r * 0.78), c + Vector2(0.0, -r * 0.46),
		c + Vector2(r * 0.2, -r * 0.8), c + Vector2(r * 0.34, -r * 0.42),
	]), sil)
	ci.draw_arc(c, r - 2.0, -PI * 0.86, -PI * 0.2, 14, Color(1.0, 1.0, 1.0, 0.6), 2.6, true)
	sparkle(ci, c + Vector2(r * 0.7, -r * 0.68), r * 0.26, Color(1.0, 1.0, 1.0, 0.95), clock * 0.8)
