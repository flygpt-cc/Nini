class_name NgeActionArt
extends RefCounted
## Procedural 2.5D art helpers for the 长坂坡 · 单骑救主 action pack (T1356).
##
## Nothing here touches gameplay state: every function is either a pure math
## helper (perspective ground projection, deterministic decoration builders) or
## a CanvasItem painter that the action game calls from inside `_draw()`.
## Pure helpers are covered by `scripts/action_game_test.gd` headlessly.
##
## 2.5D model (no 3D renderer, no external textures):
##   * ground plane: `linear_y` (screen y under the legacy affine mapping) is
##     re-projected with a power curve so far units (small linear_y, near the
##     horizon) compress and near units (large linear_y, bottom) expand, while
##     the player anchor (`ANCHOR_FRAC` of the view) stays fixed;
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
	"skyTop": "#0a0c18", "skyBottom": "#2a1018", "moon": "#f4e7c3",
	"ember": "#ff7a2d", "ink": "#0a0b10", "ground": "#181019",
	"groundFar": "#2a1520", "blood": "#c62a2a", "armor": "#f2f4fa",
	"cape": "#d42a2a", "gold": "#f2c14e", "enemy": "#8a2b2b",
	"enemyFar": "#5d1d24", "boss": "#6b2a9e", "spear": "#c9ced9",
	"fire": "#ffb347", "hudBg": "#0b0d14", "hudLine": "#e7c58a",
	"text": "#f5f1e8", "muted": "#b9b2a4", "hp": "#e03636",
	"hpBg": "#3a1418", "progress": "#f2c14e", "baby": "#ffe9b8",
	"sword": "#7fe3ff", "arrow": "#ffd27a", "shadow": "#05060a",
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
			"yf": rng.randf_range(0.015, 0.285),
			"r": rng.randf_range(0.7, 2.0),
			"ph": rng.randf_range(0.0, TAU),
			"sp": rng.randf_range(0.6, 2.2),
			"big": rng.randf() < 0.12,
			"warm": rng.randf() < 0.35,
		})
	return out

static func build_clouds(rng_seed: int, count: int = 9) -> Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 53
	var out: Array = []
	for i in count:
		out.append({
			"x": rng.randf_range(-80.0, VIEW_W + 80.0),
			"yf": rng.randf_range(0.05, 0.29),
			"w": rng.randf_range(90.0, 230.0),
			"h": rng.randf_range(14.0, 34.0),
			"sp": rng.randf_range(-9.0, 14.0),
			"par": rng.randf_range(0.02, 0.07),
			"a": rng.randf_range(0.10, 0.24),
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
		var amp := 34.0 + float(layer) * 18.0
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
	# Lane-edge torches every 420 world units (both sides) so firelight is steady.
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

static func draw_sky(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var k := vh / 1280.0
	var top: Color = pal["skyTop"]
	var bottom: Color = pal["skyBottom"]
	var ember: Color = pal["ember"]
	var bands := 18
	var sky_h := horizon + 26.0
	for i in bands:
		var t := float(i) / float(bands - 1)
		var col := top.lerp(bottom, clampf(t / 0.72, 0.0, 1.0))
		if t > 0.62:
			var ht := (t - 0.62) / 0.38
			col = col.lerp(ember.darkened(0.45), ht * 0.35)
		ci.draw_rect(Rect2(-60.0, -60.0 + float(i) * (sky_h + 80.0) / float(bands), VIEW_W + 120.0, (sky_h + 80.0) / float(bands) + 1.0), col)
	# cold moon light wash from the upper right
	ci.draw_circle(Vector2(568.0, 150.0 * k), 260.0 * k, with_a(pal["moon"], 0.035))
	ci.draw_circle(Vector2(568.0, 150.0 * k), 170.0 * k, with_a(pal["moon"], 0.045))
	# stars (multi-layer parallax by cam + twinkle)
	var stars: Array = env.get("stars", [])
	for s_item in stars:
		var sx := float(s_item["x"])
		var sy := float(s_item["yf"]) * vh - cam * 0.012 * (1.0 + float(s_item["r"]) * 0.4)
		if sy < 2.0 or sy > horizon - 6.0:
			continue
		var tw := 0.32 + 0.5 * (0.5 + 0.5 * sin(clock * float(s_item["sp"]) + float(s_item["ph"])))
		var base_col: Color = pal["moon"] if bool(s_item["warm"]) else Color(0.82, 0.9, 1.0)
		var r := float(s_item["r"]) * k
		ci.draw_circle(Vector2(sx, sy), r, with_a(base_col, tw))
		if bool(s_item["big"]):
			ci.draw_line(Vector2(sx - r * 3.2, sy), Vector2(sx + r * 3.2, sy), with_a(base_col, tw * 0.45), 1.0)
			ci.draw_line(Vector2(sx, sy - r * 3.2), Vector2(sx, sy + r * 3.2), with_a(base_col, tw * 0.45), 1.0)
	# moon: crimson-tinged halo + layered glow + disc + craters + drifting veil
	var moon_pos := Vector2(568.0, 138.0 * k - cam * 0.02)
	var moon_col: Color = pal["moon"]
	var blood_moon := Color(0.92, 0.34, 0.24)
	ci.draw_circle(moon_pos, 132.0 * k, with_a(blood_moon, 0.045))
	ci.draw_circle(moon_pos, 104.0 * k, with_a(blood_moon, 0.07))
	ci.draw_circle(moon_pos, 82.0 * k, with_a(moon_col, 0.11))
	ci.draw_circle(moon_pos, 62.0 * k, with_a(moon_col, 0.20))
	ci.draw_circle(moon_pos, 47.0 * k, moon_col)
	ci.draw_circle(moon_pos + Vector2(-14.0, 9.0) * k, 10.0 * k, with_a(moon_col.darkened(0.3), 0.6))
	ci.draw_circle(moon_pos + Vector2(15.0, -12.0) * k, 7.0 * k, with_a(moon_col.darkened(0.3), 0.55))
	ci.draw_circle(moon_pos + Vector2(4.0, 20.0) * k, 5.0 * k, with_a(moon_col.darkened(0.3), 0.45))
	ci.draw_circle(moon_pos + Vector2(-22.0, -18.0) * k, 4.0 * k, with_a(moon_col.darkened(0.3), 0.4))
	# thin cloud ribbons crossing the moon
	var veil_y := moon_pos.y + 18.0 * k + sin(clock * 0.35) * 5.0 * k
	ellipse(ci, moon_pos.x - 24.0 * k, veil_y, 72.0 * k, 8.0 * k, Color(0.1, 0.08, 0.14, 0.45), 14, -0.08)
	ellipse(ci, moon_pos.x + 38.0 * k, veil_y - 22.0 * k, 56.0 * k, 6.0 * k, Color(0.12, 0.09, 0.15, 0.35), 14, 0.06)
	# drifting clouds (parallax)
	var clouds: Array = env.get("clouds", [])
	for cld in clouds:
		var cw := float(cld["w"]) * k
		var ch := float(cld["h"]) * k
		var cx := fposmod(float(cld["x"]) + clock * float(cld["sp"]) * k - cam * float(cld["par"]), VIEW_W + 320.0) - 160.0
		var cy := float(cld["yf"]) * vh - cam * 0.02
		var ca := float(cld["a"])
		var ccol := Color(0.16, 0.13, 0.22)
		ellipse(ci, cx, cy, cw * 0.5, ch * 0.5, with_a(ccol, ca), 14)
		ellipse(ci, cx - cw * 0.24, cy + ch * 0.22, cw * 0.32, ch * 0.42, with_a(ccol, ca * 0.9), 12)
		ellipse(ci, cx + cw * 0.22, cy + ch * 0.18, cw * 0.36, ch * 0.38, with_a(ccol, ca * 0.85), 12)
		ellipse(ci, cx + cw * 0.08, cy - ch * 0.25, cw * 0.28, ch * 0.3, with_a(ember.darkened(0.2), ca * 0.35), 12)
	# ink-wash mountain layers (3 depths, gentle sway/parallax)
	var mountains: Array = env.get("mountains", [])
	var ink: Color = pal["ink"]
	for li in mountains.size():
		var layer: Dictionary = mountains[li]
		var pts: PackedVector2Array = layer["pts"]
		var sway := sin(cam * float(layer["par"]) + float(layer["phase"])) * float(layer["sway"])
		var lift := float(layer["lift"])
		var base_y := horizon + 12.0 - lift + sin(clock * 0.25 + float(layer["phase"])) * 2.0
		var poly_pts := PackedVector2Array()
		poly_pts.append(Vector2(-40.0, horizon + 30.0))
		for p in pts:
			poly_pts.append(Vector2(p.x + sway, base_y + p.y - cam * 0.0))
		poly_pts.append(Vector2(VIEW_W + 40.0, horizon + 30.0))
		var mcol := ink.lightened(float(layer["dark"]))
		mcol = mcol.lerp(Color(0.16, 0.1, 0.16), 0.28)
		mcol.a = float(layer["a"])
		ci.draw_colored_polygon(poly_pts, mcol)
		# moon-lit ridge highlight on the far layer
		if li == 0:
			var ridge := PackedVector2Array()
			for p in pts:
				ridge.append(Vector2(p.x + sway, base_y + p.y))
			ci.draw_polyline(ridge, with_a(pal["moon"], 0.16), 1.5)
	# horizon mist band
	for i in 4:
		var my := horizon - 10.0 + float(i) * 9.0
		ellipse(ci, 360.0 + sin(clock * 0.25 + float(i)) * 30.0, my, 380.0, 16.0, with_a(Color(0.42, 0.2, 0.2), 0.05), 16)

# ---------------------------------------------------------------- mid scenery (burning village + banners)

static func _draw_village_item(ci: CanvasItem, item: Dictionary, base_y: float, s: float, parallax_dx: float, clock: float, pal: Dictionary, far: bool) -> void:
	var ink: Color = pal["ink"]
	var ember: Color = pal["ember"]
	var fire: Color = pal["fire"]
	var kind := str(item["kind"])
	var x := fposmod(float(item["x"]) - parallax_dx, float(item.get("tile", 960.0))) - 110.0
	x = fposmod(float(item["x"]) - parallax_dx, 960.0) - 110.0
	var sc := float(item["s"]) * (0.72 if far else 1.0)
	var ph := float(item["ph"])
	var wall := ink.lightened(0.11 if not far else 0.08)
	if far:
		wall = wall.lerp(Color(0.2, 0.1, 0.14), 0.35)
	var roof := ink.darkened(0.25)
	var rgb_boost := 0.0 if not far else 0.05
	match kind:
		"house":
			var w := 92.0 * sc
			var h := 44.0 * sc
			# warm lit window / ruined wall
			ci.draw_rect(Rect2(x - w * 0.5, base_y - h, w, h), wall)
			ci.draw_rect(Rect2(x - w * 0.5, base_y - h, w, h * 0.22), wall.lightened(0.08))
			# curved eave roof: outer slope + darker eave band (both convex)
			ci.draw_colored_polygon(PackedVector2Array([
				Vector2(x - w * 0.5 - 15.0 * sc, base_y - h),
				Vector2(x - w * 0.3, base_y - h - 28.0 * sc),
				Vector2(x + w * 0.3, base_y - h - 28.0 * sc),
				Vector2(x + w * 0.5 + 15.0 * sc, base_y - h),
			]), roof)
			ci.draw_colored_polygon(PackedVector2Array([
				Vector2(x - w * 0.4, base_y - h - 8.0 * sc),
				Vector2(x - w * 0.3, base_y - h - 28.0 * sc),
				Vector2(x + w * 0.3, base_y - h - 28.0 * sc),
				Vector2(x + w * 0.4, base_y - h - 8.0 * sc),
			]), roof.darkened(0.25))
			ci.draw_line(Vector2(x - w * 0.46 - 12.0 * sc, base_y - h + 1.0), Vector2(x - w * 0.3, base_y - h - 26.0 * sc), with_a(pal["moon"], 0.14), 1.2)
			# lit windows
			var win_lit := 0.55 + 0.45 * sin(clock * 3.0 + ph)
			ci.draw_rect(Rect2(x - w * 0.3, base_y - h * 0.66, 12.0 * sc, 14.0 * sc), with_a(ember, 0.25 + 0.35 * win_lit))
			ci.draw_rect(Rect2(x + w * 0.14, base_y - h * 0.62, 10.0 * sc, 13.0 * sc), with_a(fire, 0.16 + 0.25 * win_lit))
			if bool(item.get("burn", false)):
				_draw_flame(ci, Vector2(x + w * 0.12, base_y - h - 10.0 * sc), 26.0 * sc, clock, ph, ember, fire)
				_draw_smoke(ci, Vector2(x + w * 0.1, base_y - h - 44.0 * sc), clock, ph, sc, far)
		"tower":
			var w := 34.0 * sc
			var h := 112.0 * sc
			for tier in 3:
				var tw := w * (1.0 - 0.16 * float(tier))
				var ty := base_y - h * (0.3 + 0.3 * float(tier))
				ci.draw_rect(Rect2(x - tw * 0.5, ty - 4.0 * sc, tw, 12.0 * sc), wall)
				ci.draw_rect(Rect2(x - tw * 0.5 - 8.0 * sc, ty - 6.0 * sc, tw + 16.0 * sc, 4.0 * sc), roof)
				ci.draw_rect(Rect2(x - 3.0 * sc, ty + 8.0 * sc, 6.0 * sc, h * 0.2), with_a(ember, 0.4))
			var spire := PackedVector2Array([
				Vector2(x - w * 0.36, base_y - h * 0.9),
				Vector2(x, base_y - h * 1.18),
				Vector2(x + w * 0.36, base_y - h * 0.9),
			])
			ci.draw_colored_polygon(spire, roof)
			if bool(item.get("burn", false)):
				_draw_flame(ci, Vector2(x, base_y - h * 0.86), 18.0 * sc, clock, ph, ember, fire)
				_draw_smoke(ci, Vector2(x, base_y - h * 1.06), clock, ph, sc, far)
		"banner":
			var pole_h := 96.0 * sc
			var pole_x := x
			ci.draw_line(Vector2(pole_x, base_y), Vector2(pole_x, base_y - pole_h), Color(0.24, 0.17, 0.13), 3.0 * sc)
			ci.draw_circle(Vector2(pole_x, base_y - pole_h), 3.2 * sc, with_a(pal["gold"], 0.8))
			var wave := sin(clock * 2.6 + ph) * 6.0 * sc
			var flag := PackedVector2Array([
				Vector2(pole_x, base_y - pole_h + 6.0 * sc),
				Vector2(pole_x + 44.0 * sc, base_y - pole_h + 12.0 * sc + wave * 0.4),
				Vector2(pole_x + 50.0 * sc + wave, base_y - pole_h + 40.0 * sc),
				Vector2(pole_x + 2.0 * sc, base_y - pole_h + 38.0 * sc),
			])
			var fcol := Color(0.42, 0.12, 0.12) if not far else Color(0.32, 0.1, 0.12)
			ci.draw_colored_polygon(flag, fcol)
			ci.draw_line(flag[0], flag[2], with_a(pal["gold"], 0.55), 1.6 * sc)
			ci.draw_circle(Vector2(pole_x + 22.0 * sc + wave * 0.4, base_y - pole_h + 25.0 * sc), 6.5 * sc, with_a(pal["gold"], 0.7))
		"tree":
			var trunk := Color(0.09, 0.07, 0.09)
			var tx := x
			ci.draw_line(Vector2(tx, base_y), Vector2(tx - 2.0, base_y - 48.0 * sc), trunk, 5.0 * sc)
			ci.draw_line(Vector2(tx - 2.0, base_y - 34.0 * sc), Vector2(tx - 22.0 * sc, base_y - 60.0 * sc), trunk, 3.0 * sc)
			ci.draw_line(Vector2(tx - 2.0, base_y - 42.0 * sc), Vector2(tx + 18.0 * sc, base_y - 66.0 * sc), trunk, 3.0 * sc)
			ci.draw_line(Vector2(tx - 22.0 * sc, base_y - 60.0 * sc), Vector2(tx - 32.0 * sc, base_y - 76.0 * sc), trunk, 1.8 * sc)
			ci.draw_line(Vector2(tx + 18.0 * sc, base_y - 66.0 * sc), Vector2(tx + 28.0 * sc, base_y - 84.0 * sc), trunk, 1.8 * sc)
			ci.draw_line(Vector2(tx - 2.0, base_y - 48.0 * sc), Vector2(tx + 2.0, base_y - 72.0 * sc), trunk, 2.0 * sc)
		"wall":
			var w2 := 70.0 * sc
			ci.draw_rect(Rect2(x - w2 * 0.5, base_y - 26.0 * sc, w2, 26.0 * sc), wall)
			ci.draw_rect(Rect2(x - w2 * 0.5, base_y - 26.0 * sc, w2, 6.0 * sc), wall.lightened(0.1))
			ci.draw_rect(Rect2(x - w2 * 0.28, base_y - 36.0 * sc, 16.0 * sc, 12.0 * sc), wall.lightened(0.05))
			ci.draw_rect(Rect2(x + w2 * 0.12, base_y - 34.0 * sc, 14.0 * sc, 10.0 * sc), wall.lightened(0.05))
		_:
			pass
	# spare scratch variable keep: rgb_boost unused

static func _draw_flame(ci: CanvasItem, c: Vector2, h: float, clock: float, ph: float, ember: Color, fire: Color) -> void:
	var flick := 0.6 + 0.4 * sin(clock * 8.5 + ph)
	var sway := sin(clock * 5.2 + ph * 1.7) * h * 0.22
	ci.draw_circle(c + Vector2(0.0, -h * 0.2), h * (0.78 + flick * 0.22), with_a(ember, 0.18))
	# outer flame (two triangles forming a wavering tongue)
	ci.draw_colored_polygon(PackedVector2Array([
		c + Vector2(-h * 0.34, 0.0), c + Vector2(sway * 0.4, -h * (0.9 + flick * 0.35)), c + Vector2(h * 0.34, 0.0),
	]), with_a(ember, 0.72))
	ci.draw_colored_polygon(PackedVector2Array([
		c + Vector2(-h * 0.2, 0.0), c + Vector2(sway, -h * (1.05 + flick * 0.5)), c + Vector2(h * 0.22, 0.0),
	]), with_a(fire, 0.88))
	ci.draw_colored_polygon(PackedVector2Array([
		c + Vector2(-h * 0.1, 0.0), c + Vector2(sway * 0.6, -h * (0.62 + flick * 0.3)), c + Vector2(h * 0.1, 0.0),
	]), Color(1.0, 0.93, 0.66, 0.92))
	# sparks
	for k in 3:
		var t := fposmod(clock * (1.1 + 0.3 * float(k)) + ph + float(k) * 0.37, 1.0)
		var sx := c.x + sway * t + sin(clock * 7.0 + float(k) * 2.1 + ph) * h * 0.25
		var sy := c.y - h * (0.6 + t * 1.5)
		ci.draw_circle(Vector2(sx, sy), maxf(0.8, h * 0.045 * (1.0 - t)), with_a(fire, 0.75 * (1.0 - t)))

static func _draw_smoke(ci: CanvasItem, c: Vector2, clock: float, ph: float, s: float, far: bool) -> void:
	var base_a := 0.16 if not far else 0.1
	for i in 5:
		var t := fposmod(clock * 0.22 + float(i) * 0.2 + ph, 1.0)
		var p := Vector2(c.x + sin(clock * 0.7 + float(i) * 1.3 + ph) * (10.0 + t * 34.0) * s, c.y - t * 120.0 * s)
		var r := (12.0 + t * 24.0) * s
		ci.draw_circle(p, r, with_a(Color(0.13, 0.11, 0.13), base_a * (1.0 - t * 0.75)))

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
	# ground haze strip between far village and road + burning-village glow
	ellipse(ci, 360.0 + sin(clock * 0.3) * 40.0, horizon + 12.0 * k, 430.0, 52.0 * k, with_a(pal["ember"], 0.055), 20)
	ellipse(ci, 360.0 - sin(clock * 0.2) * 30.0, horizon + 20.0 * k, 300.0, 30.0 * k, with_a(pal["fire"], 0.045), 18)
	ci.draw_rect(Rect2(-60.0, horizon + 14.0 * k, VIEW_W + 120.0, 30.0 * k), with_a(Color(0.12, 0.07, 0.09), 0.5))
	for item in near_list:
		_draw_village_item(ci, item, horizon + 58.0 * k, 1.0 * k, cam * 0.36, clock, pal, false)
	# drifting ember motes over the village
	for i in 10:
		var t := fposmod(clock * (0.12 + 0.02 * float(i)) + float(i) * 0.317, 1.0)
		var ex := fposmod(float(i) * 173.0 - cam * 0.42 + sin(clock * 0.9 + float(i)) * 28.0, VIEW_W)
		var ey := horizon + 50.0 * k - t * 110.0 * k
		ci.draw_circle(Vector2(ex, ey), 1.6 * k, with_a(pal["fire"], 0.55 * (1.0 - t)))

# ---------------------------------------------------------------- ground (perspective road + props + bridge)

static func _road_color(pal: Dictionary, t: float) -> Color:
	# t=0 far (horizon) .. 1 near (bottom)
	var far_c: Color = pal["groundFar"]
	var near_c: Color = pal["ground"]
	var c := far_c.lerp(near_c, clampf(t, 0.0, 1.0))
	c = c.lerp(Color(0.3, 0.16, 0.16), (1.0 - clampf(t, 0.0, 1.0)) * 0.22)
	return c

static func draw_ground(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var lane := float(env.get("lane", VIEW_W))
	var margin := float(env.get("margin", 48.0))
	var decor: Dictionary = env.get("decor", {})
	var ink: Color = pal["ink"]
	var ember: Color = pal["ember"]
	var fire: Color = pal["fire"]
	var mint := 0.0
	# side terrain below horizon
	var side_top := _road_color(pal, 0.0).darkened(0.35)
	var side_bot := _road_color(pal, 1.0).darkened(0.45)
	for i in 6:
		var t0 := float(i) / 6.0
		var t1 := float(i + 1) / 6.0
		var y0 := horizon + (vh - horizon) * t0
		var y1 := horizon + (vh - horizon) * t1
		ci.draw_rect(Rect2(-60.0, y0, VIEW_W + 120.0, y1 - y0 + 1.0), side_top.lerp(side_bot, t0))
	# road strips: iterate linear rows from the horizon to past the bottom edge
	var steps := 14
	var prev_ly := horizon
	for i in range(1, steps + 1):
		var t := float(i) / float(steps)
		var ly := horizon + (vh * 1.25 - horizon) * t
		var y0 := perspective_y(prev_ly, vh)
		var y1 := perspective_y(ly, vh)
		var lx0 := project_x(margin, prev_ly, vh)
		var rx0 := project_x(lane - margin, prev_ly, vh)
		var lx1 := project_x(margin, ly, vh)
		var rx1 := project_x(lane - margin, ly, vh)
		var col := _road_color(pal, (prev_ly - horizon) / maxf(1.0, vh - horizon))
		ci.draw_colored_polygon(PackedVector2Array([Vector2(lx0, y0), Vector2(rx0, y0), Vector2(rx1, y1), Vector2(lx1, y1)]), col)
		prev_ly = ly
	# road shoulder rim + inner dust rim
	var left_edge := PackedVector2Array()
	var right_edge := PackedVector2Array()
	for i in range(0, 25):
		var ly2 := horizon + (vh * 1.25 - horizon) * float(i) / 24.0
		left_edge.append(Vector2(project_x(margin, ly2, vh), perspective_y(ly2, vh)))
		right_edge.append(Vector2(project_x(lane - margin, ly2, vh), perspective_y(ly2, vh)))
	ci.draw_polyline(left_edge, with_a(Color(0.62, 0.46, 0.32), 0.38), 3.0)
	ci.draw_polyline(right_edge, with_a(Color(0.62, 0.46, 0.32), 0.38), 3.0)
	# longitudinal stone seams converging to the vanishing point
	var col_fracs := [0.16, 0.33, 0.5, 0.67, 0.84]
	for frac in col_fracs:
		var wx := margin + (lane - margin * 2.0) * float(frac)
		var seam := PackedVector2Array()
		for i in range(0, 13):
			var ly3 := horizon + (vh * 1.25 - horizon) * float(i) / 12.0
			seam.append(Vector2(project_x(wx, ly3, vh), perspective_y(ly3, vh)))
		ci.draw_polyline(seam, Color(0.045, 0.028, 0.035, 0.42), 2.2)
	# transverse slab seams in world space (follow the camera)
	var seam_step := 120.0
	var first_wy := floorf((cam - 200.0) / seam_step) * seam_step
	for i in 16:
		var wy_s := first_wy + float(i) * seam_step
		var ly_s := linear_y_of(wy_s, cam, vh)
		if ly_s < horizon + 4.0 or ly_s > vh + 120.0:
			continue
		var sy := perspective_y(ly_s, vh)
		var lx := project_x(margin, ly_s, vh)
		var rx := project_x(lane - margin, ly_s, vh)
		var near_t := clampf((ly_s - horizon) / maxf(1.0, vh - horizon), 0.0, 1.4)
		ci.draw_line(Vector2(lx, sy), Vector2(rx, sy), Color(0.035, 0.022, 0.03, 0.42 + 0.16 * near_t), 1.6 + near_t * 1.4)
		if i % 2 == 0:
			ci.draw_line(Vector2(lx, sy + 2.0), Vector2(rx, sy + 2.0), with_a(pal["moon"], 0.09 + 0.06 * near_t), 1.2)
	# subtle slab highlights (deterministic checker, bounded count)
	for cell in 14:
		var wy_c := first_wy + float((cell * 5 + 2) % 16) * seam_step * 0.5 + 20.0
		var ly_c := linear_y_of(wy_c, cam, vh)
		if ly_c < horizon + 30.0 or ly_c > vh + 40.0:
			continue
		var col_i := int(fposmod(wy_c, 6400.0) / 120.0)
		var fx := hash01(col_i + cell, 7)
		if fx < 0.45:
			continue
		var wxc := margin + 40.0 + fx * (lane - margin * 2.0 - 80.0)
		var sy_c := perspective_y(ly_c, vh)
		var sc_c := depth_scale_at(ly_c, vh)
		var hw := 34.0 * sc_c
		var hh := 34.0 * sc_c * 0.36
		var cx_c := project_x(wxc, ly_c, vh)
		ci.draw_colored_polygon(PackedVector2Array([
			Vector2(cx_c - hw, sy_c - hh), Vector2(cx_c + hw, sy_c - hh),
			Vector2(cx_c + hw, sy_c + hh), Vector2(cx_c - hw, sy_c + hh),
		]), with_a(Color(0.78, 0.6, 0.52), 0.075))
	# ruts (wheel tracks along the road)
	for rut in decor.get("ruts", []):
		var wy_r := float(rut["wy"])
		var pts_r := PackedVector2Array()
		var ok := false
		for j in range(0, 7):
			var wy2 := wy_r + float(j) / 6.0 * float(rut["len"])
			var ly_r := linear_y_of(wy2, cam, vh)
			if ly_r < horizon + 6.0 or ly_r > vh + 60.0:
				continue
			var bend := sin(float(j) * 0.9) * float(rut["bend"])
			pts_r.append(Vector2(project_x(float(rut["x"]) + bend, ly_r, vh), perspective_y(ly_r, vh)))
			ok = true
		if ok and pts_r.size() >= 2:
			ci.draw_polyline(pts_r, Color(0.06, 0.035, 0.04, float(rut["a"])), 4.0)
			var pts_r2 := PackedVector2Array()
			for p in pts_r:
				pts_r2.append(p + Vector2(3.0, 2.0))
			ci.draw_polyline(pts_r2, with_a(Color(0.62, 0.48, 0.36), 0.08), 1.5)
	# cracks (world space, depth scaled)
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
		]), Color(0.03, 0.02, 0.025, float(crack["a"])), maxf(1.0, float(crack["w"]) * sc_k))
	# ink splashes (precomputed stains)
	for splash in env.get("splashes", []):
		var ly_p := linear_y_of(float(splash["y"]), cam, vh)
		if ly_p < horizon + 10.0 or ly_p > vh + 40.0:
			continue
		var sc_p := depth_scale_at(ly_p, vh)
		var sy_p := perspective_y(ly_p, vh)
		var sx_p := project_x(float(splash["x"]), ly_p, vh)
		ellipse(ci, sx_p, sy_p, float(splash["rx"]) * 0.5 * sc_p, float(splash["ry"]) * 0.5 * sc_p, Color(0.03, 0.02, 0.03, float(splash["dark"])), 14)
	# drifting ground dust / low mist
	var dust: Array = decor.get("dust", [])
	for d in dust:
		var dy := horizon + 30.0 + (float(d["yf"]) * 0.72) * (vh - horizon)
		var dx := fposmod(float(d["x"]) + clock * float(d["sp"]) - cam * 0.6 * (0.4 + float(d["yf"])), VIEW_W + 300.0) - 150.0
		var dk := 0.55 + 0.45 * float(d["yf"])
		ellipse(ci, dx, dy, float(d["rx"]) * dk, float(d["ry"]) * dk, with_a(Color(0.55, 0.36, 0.32), float(d["a"])), 16)
	# roadside props (far to near: sorted by world y descending = screen depth)
	var props: Array = decor.get("roadside", [])
	for item in props:
		var ly_d := linear_y_of(float(item["wy"]), cam, vh)
		if ly_d < horizon + 16.0 or ly_d > vh + 90.0:
			continue
		_draw_roadside(ci, env, item, ly_d, clock, cam)
	# bridge deck / railings (drawn before torches so torches stay on top)
	# (caller invokes draw_bridge after ground, see below)
	# torches: light pools are drawn here, the posts themselves too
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
	var fire: Color = pal["fire"]
	# light pool on the ground (layered soft ellipses)
	var flick := 0.72 + 0.28 * sin(clock * 9.0 + ph)
	ellipse(ci, sx, sy, 92.0 * sc, 26.0 * sc, with_a(ember, 0.085 * flick), 18)
	ellipse(ci, sx, sy, 58.0 * sc, 16.0 * sc, with_a(ember, 0.11 * flick), 16)
	ellipse(ci, sx, sy, 30.0 * sc, 8.0 * sc, with_a(fire, 0.15 * flick), 14)
	# pole + brazier
	ci.draw_line(Vector2(sx, sy), Vector2(sx, sy - 48.0 * sc), Color(0.3, 0.21, 0.15, 0.95), 5.0 * sc)
	ci.draw_line(Vector2(sx - 1.5 * sc, sy), Vector2(sx - 1.5 * sc, sy - 46.0 * sc), Color(0.58, 0.42, 0.26, 0.55), 1.4 * sc)
	ci.draw_colored_polygon(PackedVector2Array([
		Vector2(sx - 10.0 * sc, sy - 50.0 * sc), Vector2(sx + 10.0 * sc, sy - 50.0 * sc),
		Vector2(sx + 6.0 * sc, sy - 42.0 * sc), Vector2(sx - 6.0 * sc, sy - 42.0 * sc),
	]), Color(0.22, 0.16, 0.13, 0.95))
	# halo + flame
	var fc := Vector2(sx, sy - 58.0 * sc)
	ci.draw_circle(fc, 44.0 * sc * (0.9 + 0.1 * flick), with_a(ember, 0.08))
	ci.draw_circle(fc, 26.0 * sc * (0.85 + 0.15 * flick), with_a(ember, 0.14))
	_draw_flame(ci, fc + Vector2(0.0, 8.0 * sc), 20.0 * sc, clock, ph, ember, fire)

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
	var ink: Color = pal["ink"]
	var dark := Color(0.12, 0.08, 0.1)
	# ground shadow
	ellipse(ci, sx, sy, 20.0 * sc, 6.0 * sc, Color(0.02, 0.015, 0.02, 0.45), 12)
	match kind:
		"banner":
			var pole_h := 88.0 * sc
			ci.draw_line(Vector2(sx, sy), Vector2(sx, sy - pole_h), Color(0.25, 0.17, 0.12), 4.0 * sc)
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - pole_h + 8.0 * sc), Vector2(sx + 12.0 * sc, sy - pole_h + 4.0 * sc), Color(0.4, 0.28, 0.18), 3.0 * sc)
			var wave := sin(clock * 2.8 + ph) * 7.0 * sc
			var sway := sin(clock * 1.7 + ph) * 3.0 * sc
			var dx := 14.0 * sc if float(item["side"]) > 0 else -14.0 * sc
			ci.draw_colored_polygon(PackedVector2Array([
				Vector2(sx + dx * 0.2, sy - pole_h + 6.0 * sc),
				Vector2(sx + dx + 34.0 * sc, sy - pole_h + 12.0 * sc + wave * 0.4),
				Vector2(sx + dx + 30.0 * sc + sway, sy - pole_h + 58.0 * sc),
				Vector2(sx + dx * 0.2, sy - pole_h + 52.0 * sc),
			]), Color(0.46, 0.11, 0.12, 0.95))
			ci.draw_line(Vector2(sx + dx * 0.2, sy - pole_h + 52.0 * sc), Vector2(sx + dx + 30.0 * sc + sway, sy - pole_h + 58.0 * sc), with_a(pal["gold"], 0.65), 2.0 * sc)
			ci.draw_circle(Vector2(sx + dx + 15.0 * sc + wave * 0.2, sy - pole_h + 30.0 * sc), 7.0 * sc, with_a(pal["gold"], 0.78))
		"barricade":
			# 拒马: crossed timber stakes with sharpened ends
			var wood := Color(0.26, 0.17, 0.12)
			for k in 3:
				var ox := (float(k) - 1.0) * 14.0 * sc
				ci.draw_line(Vector2(sx + ox - 16.0 * sc, sy), Vector2(sx + ox + 16.0 * sc, sy - 34.0 * sc), wood, 4.0 * sc)
				ci.draw_line(Vector2(sx + ox + 16.0 * sc, sy), Vector2(sx + ox - 16.0 * sc, sy - 34.0 * sc), wood.lightened(0.12), 4.0 * sc)
				ci.draw_colored_polygon(PackedVector2Array([
					Vector2(sx + ox - 16.0 * sc, sy - 37.0 * sc), Vector2(sx + ox - 22.0 * sc, sy - 44.0 * sc), Vector2(sx + ox - 11.0 * sc, sy - 35.0 * sc),
				]), Color(0.55, 0.44, 0.3))
			ci.draw_line(Vector2(sx - 26.0 * sc, sy - 16.0 * sc), Vector2(sx + 26.0 * sc, sy - 18.0 * sc), wood.darkened(0.2), 3.0 * sc)
		"tree":
			var trunk := Color(0.08, 0.06, 0.08)
			ci.draw_line(Vector2(sx, sy), Vector2(sx - 5.0 * sc, sy - 74.0 * sc), trunk, 7.0 * sc)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 74.0 * sc), Vector2(sx - 4.0 * sc, sy - 104.0 * sc), trunk, 4.0 * sc)
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - 56.0 * sc), Vector2(sx - 34.0 * sc, sy - 86.0 * sc), trunk, 4.0 * sc)
			ci.draw_line(Vector2(sx - 34.0 * sc, sy - 86.0 * sc), Vector2(sx - 50.0 * sc, sy - 104.0 * sc), trunk, 2.5 * sc)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 66.0 * sc), Vector2(sx + 28.0 * sc, sy - 96.0 * sc), trunk, 4.0 * sc)
			ci.draw_line(Vector2(sx + 28.0 * sc, sy - 96.0 * sc), Vector2(sx + 46.0 * sc, sy - 112.0 * sc), trunk, 2.5 * sc)
			ci.draw_line(Vector2(sx - 4.0 * sc, sy - 88.0 * sc), Vector2(sx + 16.0 * sc, sy - 118.0 * sc), trunk, 2.5 * sc)
			ci.draw_line(Vector2(sx - 34.0 * sc, sy - 86.0 * sc), Vector2(sx - 38.0 * sc, sy - 106.0 * sc), trunk, 2.0 * sc)
			ci.draw_line(Vector2(sx - 5.0 * sc, sy - 104.0 * sc), Vector2(sx - 18.0 * sc, sy - 122.0 * sc), trunk, 2.0 * sc)
		"rock":
			ci.draw_colored_polygon(PackedVector2Array([
				Vector2(sx - 22.0 * sc, sy), Vector2(sx - 16.0 * sc, sy - 18.0 * sc),
				Vector2(sx + 2.0 * sc, sy - 26.0 * sc), Vector2(sx + 20.0 * sc, sy - 14.0 * sc),
				Vector2(sx + 24.0 * sc, sy),
			]), dark.lightened(0.05))
			ci.draw_line(Vector2(sx - 16.0 * sc, sy - 18.0 * sc), Vector2(sx + 2.0 * sc, sy - 26.0 * sc), with_a(pal["moon"], 0.18), 1.5 * sc)
		_:
			pass

static func draw_bridge(ci: CanvasItem, env: Dictionary, cam: float, bridge_start: float, lane: float, margin: float) -> Vector2:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var top_wy := bridge_start - 100.0
	var bottom_wy := bridge_start + 900.0
	# visible range in linear space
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
	# deck planks (far to near)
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
		var tone := 0.34 + 0.1 * hash01(plank_i, 3)
		var wood := Color(tone, tone * 0.72, tone * 0.48)
		ci.draw_colored_polygon(PackedVector2Array([Vector2(lxa, ya), Vector2(rxa, ya), Vector2(rxa, yb), Vector2(lxa, yb)]), wood)
		# plank seam + grain
		ci.draw_line(Vector2(lxa, yb), Vector2(rxa, yb), Color(0.08, 0.05, 0.03, 0.7), 1.5 + scl)
		ci.draw_line(Vector2(lxa + 14.0 * scl, (ya + yb) * 0.5), Vector2(rxa - 20.0 * scl, (ya + yb) * 0.5), Color(0.56, 0.42, 0.28, 0.16), 1.2 * scl)
		drawn_any = true
	# side beams + railings (iterate world y posts)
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
			var sy := perspective_y(ly_p, vh)
			var sc := depth_scale_at(ly_p, vh)
			var px := project_x(cx + side * half, ly_p, vh)
			var post_h := 54.0 * sc
			var post_w := 9.0 * sc
			# post
			ci.draw_rect(Rect2(px - post_w * 0.5, sy - post_h, post_w, post_h), Color(0.34, 0.22, 0.14))
			ci.draw_rect(Rect2(px - post_w * 0.5, sy - post_h, post_w * 0.42, post_h), Color(0.5, 0.34, 0.2, 0.9))
			ci.draw_rect(Rect2(px - post_w * 0.5 - 1.0 * sc, sy - post_h - 4.0 * sc, post_w + 2.0 * sc, 6.0 * sc), pal["gold"].darkened(0.25))
			var top_pt := Vector2(px, sy - post_h + 8.0 * sc)
			if have_prev:
				ci.draw_line(prev_top, top_pt, Color(0.3, 0.2, 0.13), 5.0 * sc)
				ci.draw_line(prev_top + Vector2(0.0, -2.0 * sc), top_pt + Vector2(0.0, -2.0 * sc), Color(0.58, 0.4, 0.24, 0.8), 1.6 * sc)
				ci.draw_line(prev_top + Vector2(0.0, 16.0 * sc), top_pt + Vector2(0.0, 16.0 * sc), Color(0.28, 0.19, 0.12), 2.6 * sc)
			prev_top = top_pt
			have_prev = true
			# lantern / torch on every third post
			if i % 3 == 0:
				var flick := 0.65 + 0.35 * sin(clock * 9.0 + wy_p * 0.05 + side)
				ci.draw_circle(Vector2(px, sy - post_h - 10.0 * sc), 22.0 * sc, with_a(pal["ember"], 0.12 * flick))
				ci.draw_circle(Vector2(px, sy - post_h - 10.0 * sc), 9.0 * sc, with_a(pal["fire"], 0.3 + 0.4 * flick))
				ci.draw_circle(Vector2(px, sy - post_h - 10.0 * sc), 4.0 * sc, Color(1.0, 0.92, 0.68, 0.9))
		# continuous side beam
		var beam := PackedVector2Array()
		for i in range(0, 17):
			var ly_b2 := horizon + 6.0 + (vh * 1.1 - horizon) * float(i) / 16.0
			if ly_b2 < linear_y_of(bottom_wy, cam, vh) or ly_b2 > linear_y_of(top_wy, cam, vh):
				continue
			beam.append(Vector2(project_x(cx + side * half, ly_b2, vh), perspective_y(ly_b2, vh) + 4.0))
		if beam.size() >= 2:
			ci.draw_polyline(beam, Color(0.22, 0.14, 0.09, 0.9), 7.0)
			ci.draw_polyline(beam, Color(0.44, 0.3, 0.18, 0.45), 2.0)
	# mist ribbon above the deck
	var mid_ly := clampf((linear_y_of(top_wy + 240.0, cam, vh) + linear_y_of(top_wy + 600.0, cam, vh)) * 0.5, horizon + 10.0, vh)
	var mid_y := perspective_y(mid_ly, vh)
	for i in 4:
		ellipse(ci, 360.0 + sin(clock * 0.4 + float(i) * 1.3) * 90.0, mid_y - float(i) * 10.0, 330.0 - float(i) * 30.0, 16.0, Color(0.62, 0.58, 0.66, 0.055), 16)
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
	var ink: Color = pal["ink"]
	# bottom cinematic fade + swaying reeds silhouettes (faster parallax than the road)
	for reed in reeds:
		var rx := fposmod(float(reed["x"]) - cam * 0.0 + sin(clock * 0.8 + float(reed["ph"])) * 3.0, VIEW_W + 80.0) - 40.0
		var h := float(reed["h"]) * (vh / 1280.0)
		var base_y := vh + 6.0
		var sway := sin(clock * 1.9 + float(reed["ph"])) * 10.0
		var lean := float(reed["lean"])
		var tip := Vector2(rx + lean + sway, base_y - h)
		var mid := Vector2(rx + (lean + sway) * 0.45, base_y - h * 0.55)
		ci.draw_line(Vector2(rx, base_y), mid, Color(0.025, 0.02, 0.03, 0.92), 3.0)
		ci.draw_line(mid, tip, Color(0.025, 0.02, 0.03, 0.92), 2.0)
		# reed head
		ellipse(ci, tip.x, tip.y + 2.0, 3.4, 11.0, Color(0.06, 0.045, 0.055, 0.9), 10, lerpf(-0.25, 0.25, float(reed["lean"]) / 28.0 + 0.5))
		ci.draw_line(mid, Vector2(mid.x + 12.0 + sway * 0.5, mid.y - 18.0), Color(0.03, 0.025, 0.035, 0.85), 2.0)
		var _unused := ink

static func draw_atmosphere(ci: CanvasItem, env: Dictionary, fx: Dictionary) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var hit := float(fx.get("hit_flash", 0.0))
	var hp_ratio := float(fx.get("hp_ratio", 1.0))
	var boss := bool(fx.get("boss_active", false))
	var phase := int(fx.get("boss_phase", 0))
	# cinematic top/bottom fades
	for i in 6:
		var a_top := 0.16 * (1.0 - float(i) / 6.0)
		ci.draw_rect(Rect2(-60.0, -40.0 + float(i) * vh * 0.035, VIEW_W + 120.0, vh * 0.035 + 1.0), Color(0.02, 0.015, 0.025, a_top))
		var a_bot := 0.26 * (1.0 - float(i) / 6.0)
		ci.draw_rect(Rect2(-60.0, vh - float(i + 1) * vh * 0.03, VIEW_W + 120.0, vh * 0.03 + 1.0), Color(0.02, 0.015, 0.022, a_bot))
	# side vignette
	for i in 5:
		var a := 0.05 + 0.018 * float(i)
		ci.draw_rect(Rect2(-46.0 + float(i) * 26.0, -40.0, 26.0, vh + 80.0), Color(0.015, 0.01, 0.02, a))
		ci.draw_rect(Rect2(VIEW_W + 46.0 - float(i + 1) * 26.0, -40.0, 26.0, vh + 80.0), Color(0.015, 0.01, 0.02, a))
	# low-health red pulse at the edges
	if hp_ratio < 0.32 and hp_ratio > 0.0:
		var pulse := 0.5 + 0.5 * sin(clock * 6.0)
		var a2 := (0.32 - hp_ratio) / 0.32 * (0.12 + 0.1 * pulse)
		ci.draw_rect(Rect2(-60.0, -40.0, VIEW_W + 120.0, 58.0), Color(0.75, 0.08, 0.08, a2))
		ci.draw_rect(Rect2(-60.0, vh - 18.0, VIEW_W + 120.0, 58.0), Color(0.75, 0.08, 0.08, a2))
		ci.draw_rect(Rect2(-60.0, -40.0, 78.0, vh + 80.0), Color(0.75, 0.08, 0.08, a2))
		ci.draw_rect(Rect2(VIEW_W - 18.0, -40.0, 78.0, vh + 80.0), Color(0.75, 0.08, 0.08, a2))
	# hit flash (white-warm edge burst)
	if hit > 0.0:
		var ha := clampf(hit / 0.18, 0.0, 1.0) * 0.22
		ci.draw_rect(Rect2(-60.0, -40.0, VIEW_W + 120.0, 66.0), Color(1.0, 0.6, 0.45, ha))
		ci.draw_rect(Rect2(-60.0, vh - 26.0, VIEW_W + 120.0, 66.0), Color(1.0, 0.6, 0.45, ha))
		ci.draw_rect(Rect2(-60.0, -40.0, 86.0, vh + 80.0), Color(1.0, 0.6, 0.45, ha))
		ci.draw_rect(Rect2(VIEW_W - 26.0, -40.0, 86.0, vh + 80.0), Color(1.0, 0.6, 0.45, ha))
	# boss tension: dark purple vignette pulsing with phase
	if boss:
		var bp := 0.5 + 0.5 * sin(clock * (2.4 + float(phase) * 0.9))
		var ba := 0.10 + float(phase) * 0.05 + 0.05 * bp
		var bcol: Color = pal["boss"]
		for i in 4:
			var bw := 26.0
			ci.draw_rect(Rect2(-46.0 + float(i) * bw, -40.0, bw, vh + 80.0), with_a(bcol.darkened(0.55), ba * (1.0 - float(i) * 0.2)))
			ci.draw_rect(Rect2(VIEW_W + 46.0 - float(i + 1) * bw, -40.0, bw, vh + 80.0), with_a(bcol.darkened(0.55), ba * (1.0 - float(i) * 0.2)))
		ci.draw_rect(Rect2(-60.0, -40.0, VIEW_W + 120.0, 62.0), with_a(bcol.darkened(0.5), ba))
		ci.draw_rect(Rect2(-60.0, vh - 22.0, VIEW_W + 120.0, 62.0), with_a(bcol.darkened(0.5), ba))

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
	var core: PackedVector2Array = PackedVector2Array()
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
				ci.draw_line(p0, pos, with_a(col, 1.0 - t), maxf(1.0, float(p.get("size", 2.4)) * sc * (1.0 - t * 0.5)))
				ci.draw_circle(pos, float(p.get("size", 2.4)) * sc * 0.55, Color(1.0, 0.96, 0.86, (1.0 - t) * 0.9))
			"ink", "blood":
				var r := float(p.get("size", 4.0)) * sc * (0.6 + t * 0.6)
				ci.draw_circle(pos, r, with_a(col, (1.0 - t) * 0.85))
				if kind == "blood":
					ci.draw_circle(pos + Vector2(-r * 0.3, -r * 0.2), r * 0.4, with_a(col.lightened(0.25), (1.0 - t) * 0.75))
			"dust":
				var r2 := float(p.get("size", 9.0)) * sc * (0.6 + t * 1.4)
				ci.draw_circle(pos, r2, with_a(col, (1.0 - t) * 0.32))
				ci.draw_circle(pos + Vector2(r2 * 0.5, -r2 * 0.2), r2 * 0.65, with_a(col, (1.0 - t) * 0.22))
			"mote":
				var r3 := float(p.get("size", 3.0)) * sc * (1.0 - t * 0.4)
				ci.draw_circle(pos, r3 * 2.4, with_a(col, (1.0 - t) * 0.18))
				ci.draw_circle(pos, r3, with_a(col, (1.0 - t) * 0.9))
			"ring":
				var rr := (float(p.get("size", 12.0)) + t * float(p.get("grow", 90.0))) * sc
				ci.draw_arc(pos, rr, 0.0, TAU, 28, with_a(col, (1.0 - t) * 0.75), maxf(1.5, 5.0 * (1.0 - t) * sc))
			"flash":
				var rr2 := float(p.get("size", 16.0)) * sc * (0.5 + t * 1.2)
				ci.draw_circle(pos, rr2, with_a(col, (1.0 - t) * 0.45))
				for k in 4:
					var ang := float(k) * PI * 0.5 + 0.4
					var dir := Vector2(cos(ang), sin(ang))
					ci.draw_line(pos - dir * rr2, pos + dir * rr2, with_a(Color(1, 0.97, 0.9), (1.0 - t) * 0.7), 2.0 * sc)
			"slash":
				var ang2 := float(p.get("rot", 0.0))
				var rr3 := float(p.get("size", 40.0)) * sc
				ci.draw_arc(pos, rr3, ang2 - 0.9, ang2 + 0.9, 14, with_a(col, (1.0 - t) * 0.85), maxf(1.0, 7.0 * (1.0 - t) * sc))
			_:
				ci.draw_circle(pos, float(p.get("size", 4.0)) * sc, with_a(col, (1.0 - t) * 0.8))
	var _core := core

# ---------------------------------------------------------------- HUD / UI ornaments

static func draw_lacquer_panel(ci: CanvasItem, r: Rect2, pal: Dictionary, cut: float = 12.0, alpha_mul: float = 1.0, accent: Variant = null) -> void:
	var bg: Color = pal["hudBg"]
	var line: Color = pal["hudLine"]
	var ac: Color = line if accent == null else accent
	# drop shadow
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position + Vector2(0.0, 4.0), r.size), cut), Color(0.0, 0.0, 0.0, 0.32 * alpha_mul))
	# lacquer body + top sheen + bottom shade
	ci.draw_colored_polygon(chamfer_rect(r, cut), with_a(bg, 0.94 * alpha_mul))
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position + Vector2(cut, 1.0), Vector2(r.size.x - cut * 2.0, r.size.y * 0.42)), cut * 0.6), Color(1.0, 1.0, 1.0, 0.045 * alpha_mul))
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position + Vector2(0.0, r.size.y * 0.68), Vector2(r.size.x, r.size.y * 0.32)), cut * 0.7), Color(0.0, 0.0, 0.0, 0.22 * alpha_mul))
	# gold double border
	var outer := closed(chamfer_rect(r, cut))
	ci.draw_polyline(outer, with_a(ac, 0.72 * alpha_mul), 2.0)
	var inner := closed(chamfer_rect(Rect2(r.position + Vector2(5.0, 5.0), r.size - Vector2(10.0, 10.0)), maxf(2.0, cut - 4.0)))
	ci.draw_polyline(inner, with_a(ac, 0.26 * alpha_mul), 1.0)
	# corner brackets
	var cs := 14.0
	for corner in 4:
		var cx := r.position.x + (6.0 if corner % 2 == 0 else r.size.x - 6.0)
		var cy := r.position.y + (6.0 if corner < 2 else r.size.y - 6.0)
		var sx := 1.0 if corner % 2 == 0 else -1.0
		var sy := 1.0 if corner < 2 else -1.0
		ci.draw_line(Vector2(cx, cy), Vector2(cx + sx * cs, cy), with_a(ac, 0.85 * alpha_mul), 2.0)
		ci.draw_line(Vector2(cx, cy), Vector2(cx, cy + sy * cs), with_a(ac, 0.85 * alpha_mul), 2.0)
		ci.draw_circle(Vector2(cx + sx * 3.5, cy + sy * 3.5), 2.0, with_a(ac, 0.9 * alpha_mul))

static func draw_cloud_curl(ci: CanvasItem, c: Vector2, r: float, col: Color, width: float = 1.6) -> void:
	ci.draw_arc(c, r, PI * 0.15, PI * 1.55, 12, col, width)
	ci.draw_arc(c + Vector2(r * 0.55, -r * 0.25), r * 0.55, PI * 0.6, PI * 2.0, 10, col, width)

static func draw_brush_banner(ci: CanvasItem, cx: float, y: float, w: float, h: float, pal: Dictionary, open_t: float = 1.0) -> void:
	var bg: Color = pal["hudBg"]
	var line: Color = pal["hudLine"]
	var t := clampf(open_t, 0.0, 1.0)
	var hw := w * 0.5 * (0.7 + 0.3 * t)
	var a := t
	var cy := y + h * 0.5
	# ink brush stroke: tapered ends + dry-brush flicks
	ci.draw_colored_polygon(PackedVector2Array([
		Vector2(cx - hw - 18.0, cy + 2.0), Vector2(cx - hw + 6.0, y + 2.0),
		Vector2(cx + hw - 6.0, y + 2.0), Vector2(cx + hw + 18.0, cy - 2.0),
		Vector2(cx + hw - 4.0, y + h), Vector2(cx - hw + 8.0, y + h),
	]), with_a(bg, 0.86 * a))
	ci.draw_line(Vector2(cx - hw - 8.0, y + 3.0), Vector2(cx + hw + 8.0, y + 3.0), with_a(line, 0.72 * a), 2.0)
	ci.draw_line(Vector2(cx - hw - 14.0, y + h - 2.0), Vector2(cx + hw + 14.0, y + h - 2.0), with_a(line, 0.5 * a), 1.6)
	ci.draw_line(Vector2(cx - hw - 26.0, cy + 7.0), Vector2(cx - hw + 2.0, cy + 9.0), with_a(line, 0.35 * a), 2.0)
	ci.draw_line(Vector2(cx + hw - 2.0, cy - 8.0), Vector2(cx + hw + 26.0, cy - 6.0), with_a(line, 0.35 * a), 2.0)
	ci.draw_circle(Vector2(cx - hw - 2.0, cy), 4.0, with_a(line, 0.8 * a))
	ci.draw_circle(Vector2(cx + hw + 2.0, cy), 4.0, with_a(line, 0.8 * a))

static func draw_seal(ci: CanvasItem, r: Rect2, text_col: Color, fill: Color, pal: Dictionary) -> void:
	ci.draw_colored_polygon(chamfer_rect(r, 4.0), fill)
	ci.draw_polyline(closed(chamfer_rect(Rect2(r.position + Vector2(2.5, 2.5), r.size - Vector2(5.0, 5.0)), 2.5)), with_a(text_col, 0.85), 1.6)

static func draw_gold_bar(ci: CanvasItem, r: Rect2, ratio: float, fill_a: Color, fill_b: Color, lag_ratio: float, pal: Dictionary) -> void:
	var line: Color = pal["hudLine"]
	# frame / background
	ci.draw_colored_polygon(chamfer_rect(r.grow(3.0), 4.0), with_a(pal["hudBg"].lightened(0.04), 0.94))
	ci.draw_polyline(closed(chamfer_rect(r.grow(3.0), 4.0)), with_a(line, 0.62), 1.6)
	ci.draw_rect(Rect2(r.position, r.size), Color(0.02, 0.015, 0.02, 0.85))
	var rr := clampf(ratio, 0.0, 1.0)
	var lr := clampf(maxf(lag_ratio, rr), 0.0, 1.0)
	# lagging damage bar (pale)
	if lr > rr + 0.004:
		var lw := r.size.x * lr
		ci.draw_rect(Rect2(r.position, Vector2(lw, r.size.y)), with_a(Color(1.0, 0.86, 0.72), 0.55))
	# gradient fill in 3 bands + gloss highlight
	if rr > 0.0:
		var fw := r.size.x * rr
		var thirds := 3
		for i in thirds:
			var y0 := r.position.y + r.size.y * float(i) / float(thirds)
			var hh := r.size.y / float(thirds) + 0.5
			var col := fill_a.lerp(fill_b, float(i) / float(maxi(1, thirds - 1)))
			ci.draw_rect(Rect2(r.position.x, y0, fw, hh), col)
		ci.draw_rect(Rect2(r.position.x, r.position.y + 1.0, fw, maxf(1.5, r.size.y * 0.28)), Color(1.0, 1.0, 1.0, 0.24))
		ci.draw_rect(Rect2(r.position.x + fw - 2.0, r.position.y, 2.0, r.size.y), Color(1.0, 1.0, 1.0, 0.5))
	# end caps
	ci.draw_rect(Rect2(r.position, Vector2(2.0, r.size.y)), with_a(line, 0.55))
	ci.draw_rect(Rect2(r.end.x - 2.0, r.position.y, 2.0, r.size.y), with_a(line, 0.55))

static func draw_button_plate(ci: CanvasItem, r: Rect2, pal: Dictionary, active: bool = false, hot: bool = false) -> void:
	var line: Color = pal["hudLine"]
	var bg: Color = pal["hudBg"]
	var accent: Color = pal["gold"] if not hot else pal["ember"]
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position + Vector2(0.0, 3.0), r.size), 8.0), Color(0.0, 0.0, 0.0, 0.35))
	ci.draw_colored_polygon(chamfer_rect(r, 8.0), Color(bg.lightened(0.06) if active else bg, 0.95))
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position + Vector2(8.0, 2.0), Vector2(r.size.x - 16.0, r.size.y * 0.42)), 4.0), Color(1.0, 1.0, 1.0, 0.075 if active else 0.05))
	ci.draw_polyline(closed(chamfer_rect(r, 8.0)), with_a(accent if active else line, 0.85 if active else 0.62), 2.0)
	ci.draw_polyline(closed(chamfer_rect(Rect2(r.position + Vector2(4.0, 4.0), r.size - Vector2(8.0, 8.0)), 5.0)), with_a(line, 0.22), 1.0)
	# small cloud curls at both ends
	draw_cloud_curl(ci, Vector2(r.position.x + 13.0, r.position.y + r.size.y * 0.5 + 2.0), 5.0, with_a(line, 0.5), 1.2)
	draw_cloud_curl(ci, Vector2(r.end.x - 13.0, r.position.y + r.size.y * 0.5 + 2.0), 5.0, with_a(line, 0.5), 1.2)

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

static func draw_joy_ring(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, active: bool, clock: float) -> void:
	var line: Color = pal["hudLine"]
	var bg: Color = pal["hudBg"]
	var a := 0.9 if active else 0.55
	# soft base disc
	ci.draw_circle(c, r, with_a(bg, 0.30))
	ci.draw_circle(c, r * 0.86, with_a(bg, 0.22))
	# double gold ring
	ci.draw_arc(c, r, 0.0, TAU, 48, with_a(line, a * 0.85), 3.0)
	ci.draw_arc(c, r - 7.0, 0.0, TAU, 48, with_a(line, a * 0.32), 1.4)
	# cloud-scroll motifs at 8 points
	for i in 8:
		var ang := float(i) * TAU / 8.0 + (clock * 0.25 if active else 0.0)
		var p := c + Vector2(cos(ang), sin(ang)) * (r - 15.0)
		ci.draw_arc(p, 5.0, ang - 1.2, ang + 1.6, 8, with_a(line, a * 0.55), 1.4)
	# cardinal diamonds
	for i in 4:
		var ang2 := float(i) * TAU / 4.0 + PI * 0.25
		var p2 := c + Vector2(cos(ang2), sin(ang2)) * r
		ci.draw_colored_polygon(PackedVector2Array([
			p2 + Vector2(0.0, -5.0), p2 + Vector2(5.0, 0.0), p2 + Vector2(0.0, 5.0), p2 + Vector2(-5.0, 0.0),
		]), with_a(line, a * 0.8))

static func draw_ornate_action_ring(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, base_col: Color, ready: bool, press_glow: float, clock: float, is_dodge: bool) -> void:
	var line: Color = pal["hudLine"]
	var bg: Color = pal["hudBg"]
	var glow := clampf(press_glow, 0.0, 1.0)
	# outer aura when ready
	if ready:
		var pulse := 0.5 + 0.5 * sin(clock * 3.4 + (1.3 if is_dodge else 0.0))
		ci.draw_circle(c, r + 12.0 + pulse * 3.0, with_a(base_col, 0.10 + 0.05 * pulse))
		ci.draw_circle(c, r + 4.0, with_a(base_col, 0.10))
	# lacquer disc with radial gradient (center lighter)
	ci.draw_circle(c, r, with_a(bg, 0.86))
	ci.draw_circle(c, r * 0.94, with_a(base_col.darkened(0.62), 0.92))
	ci.draw_circle(c, r * 0.82, with_a(base_col.darkened(0.42), 0.92))
	ci.draw_circle(c + Vector2(0.0, -r * 0.18), r * 0.62, with_a(base_col.darkened(0.12), 0.78 if ready else 0.34))
	ci.draw_circle(c + Vector2(-r * 0.22, -r * 0.34), r * 0.34, with_a(Color(1.0, 1.0, 1.0), 0.14 if ready else 0.05))
	# gold rings
	ci.draw_arc(c, r, 0.0, TAU, 48, with_a(line, 0.9), 4.0)
	ci.draw_arc(c, r - 8.0, 0.0, TAU, 48, with_a(line, 0.42), 1.6)
	ci.draw_arc(c, r + 5.0, 0.0, TAU, 48, with_a(line, 0.22), 1.2)
	# cloud motifs around
	var count := 8 if not is_dodge else 6
	for i in count:
		var ang := float(i) * TAU / float(count) + (clock * 0.35 if ready else 0.0)
		var p := c + Vector2(cos(ang), sin(ang)) * (r - 16.0)
		ci.draw_arc(p, 6.0 if not is_dodge else 4.6, ang - 1.2, ang + 1.6, 8, with_a(line, 0.55), 1.5)
	# inner taiji hint
	if not is_dodge:
		var taiji_r := r * 0.52
		ci.draw_arc(c, taiji_r, 0.0, TAU, 36, with_a(line, 0.22), 1.4)
		ci.draw_arc(c, taiji_r, clock * 0.6, clock * 0.6 + PI, 18, with_a(line, 0.5), 2.2)
		ci.draw_arc(c, taiji_r, clock * 0.6 + PI, clock * 0.6 + TAU, 18, with_a(line, 0.5), 2.2)
		ci.draw_circle(c + Vector2(cos(clock * 0.6 + PI * 0.5), sin(clock * 0.6 + PI * 0.5)) * taiji_r * 0.5, 2.6, with_a(line, 0.7))
		ci.draw_circle(c - Vector2(cos(clock * 0.6 + PI * 0.5), sin(clock * 0.6 + PI * 0.5)) * taiji_r * 0.5, 2.6, with_a(base_col.lightened(0.35), 0.75))
	if glow > 0.0:
		ci.draw_arc(c, r - 2.0, 0.0, TAU, 48, with_a(Color(1.0, 0.95, 0.8), glow * 0.8), 3.0)
