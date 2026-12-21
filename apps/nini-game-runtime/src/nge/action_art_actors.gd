class_name NgeActionActors
extends RefCounted
## Procedural character painters for the 长坂坡 · 单骑救主 action pack (T1356).
## Every actor is composed from layered 2D polygons / lines / arcs in a local
## frame (origin = ground contact, y negative up) so the depth scale from
## NgeActionArt can be applied by `NgeActionArt.local_xform`. No textures, no
## external assets, no gameplay logic.

const SKIN := Color("#f0c9a2")
const SKIN_SHADE := Color("#c99a74")
const INK_DARK := Color("#15161d")
const STEEL_DARK := Color("#2b3348")
const STEEL_MID := Color("#8d9cb8")
const STEEL_HI := Color("#eef3ff")

# ---------------------------------------------------------------- small helpers

static func _pal(env: Dictionary) -> Dictionary:
	return env["pal"]

static func _clock(env: Dictionary) -> float:
	return float(env.get("clock", 0.0))

static func _shadow(ci: CanvasItem, rx: float, ry: float, col: Color, a: float = 0.55) -> void:
	NgeActionArt.ellipse(ci, 0.0, 1.0, rx, ry, NgeActionArt.with_a(col, a), 18)

static func _dark(c: Color, k: float = 0.35) -> Color:
	return c.darkened(k)

static func _light(c: Color, k: float = 0.22) -> Color:
	return c.lightened(k)

static func _quad(ci: CanvasItem, a: Vector2, b: Vector2, c: Vector2, d: Vector2, col: Color) -> void:
	ci.draw_colored_polygon(PackedVector2Array([a, b, c, d]), col)

static func _poly(ci: CanvasItem, pts: Array, col: Color) -> void:
	ci.draw_colored_polygon(PackedVector2Array(pts), col)

static func _line(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, w: float = 3.0) -> void:
	ci.draw_line(a, b, col, w)

static func _limb(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, w: float, outline: Color = INK_DARK) -> void:
	ci.draw_line(a, b, outline, w + 2.4)
	ci.draw_line(a, b, col, w)

static func _glow(ci: CanvasItem, c: Vector2, r: float, col: Color) -> void:
	ci.draw_circle(c, r, NgeActionArt.with_a(col, 0.10))
	ci.draw_circle(c, r * 0.68, NgeActionArt.with_a(col, 0.16))
	ci.draw_circle(c, r * 0.4, NgeActionArt.with_a(col, 0.32))

static func _rot(dir: Vector2) -> Vector2:
	if dir.length() < 0.01:
		return Vector2(0.0, -1.0)
	return dir.normalized()

# ---------------------------------------------------------------- 赵云 (hero)

static func draw_hero(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var shadow_col: Color = pal["shadow"]
	var armor: Color = pal["armor"]
	var cape: Color = pal["cape"]
	var gold: Color = pal["gold"]
	var spear_col: Color = pal["spear"]
	var sword_col: Color = pal["sword"]
	var baby_col: Color = pal["baby"]
	var a := clampf(float(st.get("alpha", 1.0)), 0.0, 1.0)
	var hit := clampf(float(st.get("hit", 0.0)), 0.0, 1.0)
	var stride := float(st.get("stride", 0.0))
	var move_k := clampf(float(st.get("move_k", 0.0)), 0.0, 1.0)
	var thrust := clampf(float(st.get("thrust", 0.0)), 0.0, 1.0)
	var has_baby := bool(st.get("has_baby", false))
	var has_sword := bool(st.get("has_sword", false))
	var dodge := clampf(float(st.get("dodge", 0.0)), 0.0, 1.0)
	var dir := _rot(Vector2(st.get("dir", Vector2(0, 1))))
	# world facing -> screen direction (world +y is up the screen)
	var sdir := Vector2(dir.x, -dir.y)
	if sdir.length() < 0.01:
		sdir = Vector2(0.0, -1.0)
	sdir = sdir.normalized()
	var perp := Vector2(-sdir.y, sdir.x)
	var steel := armor
	var steel_dark := armor.darkened(0.34).lerp(Color("#2b3348"), 0.55)
	var steel_mid := armor.darkened(0.14).lerp(Color("#93a6c8"), 0.42)
	var steel_hi := armor.lightened(0.25)
	var cape_dark := cape.darkened(0.42)
	var cape_mid := cape.darkened(0.12)
	var cape_hi := cape.lightened(0.22)
	var gold_dark := gold.darkened(0.32)
	if hit > 0.0:
		steel = steel.lerp(Color(1.0, 0.9, 0.82), hit * 0.7)
		steel_mid = steel_mid.lerp(Color(1.0, 0.9, 0.82), hit * 0.7)
		steel_dark = steel_dark.lerp(Color(0.85, 0.6, 0.55), hit * 0.5)
		cape = cape.lerp(Color(1.0, 0.78, 0.7), hit * 0.5)
		cape_mid = cape_mid.lerp(Color(1.0, 0.78, 0.7), hit * 0.5)
	var alpha_mul := a
	var bob := sin(stride * 10.0) * 1.6 * move_k + sin(t * 2.1) * 0.7
	var by := bob
	# ground shadow (perspective-scaled)
	_shadow(ci, 30.0, 9.5, shadow_col, 0.55 * alpha_mul)
	# aura underfoot
	if has_baby or has_sword:
		var aura_col := baby_col if has_baby else sword_col
		var pulse := 0.5 + 0.5 * sin(t * 3.2)
		NgeActionArt.ellipse(ci, 0.0, 1.0, 34.0 + pulse * 5.0, 11.0 + pulse * 2.0, NgeActionArt.with_a(aura_col, 0.12 * alpha_mul), 20)
		if has_sword:
			var ang := t * 1.2
			ci.draw_arc(Vector2(0.0, -38.0), 50.0, ang, ang + 1.1, 14, NgeActionArt.with_a(sword_col, 0.32 * alpha_mul), 2.2)
			ci.draw_arc(Vector2(0.0, -38.0), 50.0, ang + PI, ang + PI + 1.1, 14, NgeActionArt.with_a(sword_col, 0.32 * alpha_mul), 2.2)
	# flowing red cape (multi-segment, behind the body)
	var flow := sin(t * 5.0) * 5.0 + sin(stride * 8.4) * 3.5 * move_k - thrust * 4.0
	var f1 := flow * 0.4
	var f2 := flow
	var f3 := flow * 1.45
	_poly(ci, [Vector2(-8, -86 + by), Vector2(-34 + f1, -72 + by), Vector2(-50 + f2, -30 + by), Vector2(-18, -44 + by)], NgeActionArt.with_a(cape_dark, alpha_mul))
	_poly(ci, [Vector2(-50 + f2, -30 + by), Vector2(-44 + f3, 8 + by * 0.3), Vector2(-15, 1), Vector2(-18, -44 + by)], NgeActionArt.with_a(cape_mid, alpha_mul))
	_poly(ci, [Vector2(-13, -80 + by), Vector2(-30 + f1 * 0.7, -66 + by), Vector2(-41 + f2 * 0.7, -34 + by), Vector2(-26, -42 + by)], NgeActionArt.with_a(cape_hi, alpha_mul * 0.85))
	_poly(ci, [Vector2(-4, -84 + by), Vector2(20, -76 + by), Vector2(25 + f1, -38 + by), Vector2(6, -40 + by)], NgeActionArt.with_a(cape_dark, alpha_mul))
	_poly(ci, [Vector2(6, -40 + by), Vector2(22 + f1, -4), Vector2(4, 6), Vector2(-5, -28 + by)], NgeActionArt.with_a(cape, alpha_mul * 0.95))
	ci.draw_polyline(PackedVector2Array([Vector2(-50 + f2, -30 + by), Vector2(-44 + f3, 8 + by * 0.3), Vector2(-15, 1)]), NgeActionArt.with_a(gold, 0.55 * alpha_mul), 1.8)
	ci.draw_polyline(PackedVector2Array([Vector2(6, -40 + by), Vector2(22 + f1, -4), Vector2(4, 6)]), NgeActionArt.with_a(gold, 0.45 * alpha_mul), 1.6)
	# 阿斗 bundle on the back (warm pulsing glow + tiny face)
	if has_baby:
		var bp := Vector2(-19, -66 + by)
		var g := 0.5 + 0.5 * sin(t * 5.0)
		_glow(ci, bp, 22.0 + g * 4.0, baby_col)
		NgeActionArt.ellipse(ci, bp.x, bp.y, 11.5, 13.0, NgeActionArt.with_a(baby_col, alpha_mul), 16)
		NgeActionArt.ellipse(ci, bp.x - 2.0, bp.y - 2.0, 5.0, 5.5, NgeActionArt.with_a(Color(0.96, 0.86, 0.74), alpha_mul), 12)
		ci.draw_arc(bp, 11.5, PI * 0.3, PI * 1.1, 10, NgeActionArt.with_a(cape, alpha_mul * 0.95), 2.6)
		ci.draw_circle(bp + Vector2(-3.0, -3.0), 1.0, NgeActionArt.with_a(INK_DARK, alpha_mul * 0.8))
		ci.draw_circle(bp + Vector2(1.5, -3.0), 1.0, NgeActionArt.with_a(INK_DARK, alpha_mul * 0.8))
		for k in 3:
			var mt := fposmod(t * 0.55 + float(k) * 0.33, 1.0)
			ci.draw_circle(bp + Vector2(sin(t * 2.0 + float(k) * 2.0) * 9.0, -14.0 - mt * 26.0), 1.7 * (1.0 - mt * 0.5), NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.75 * alpha_mul))
	# legs / greaves with stride
	var sw := sin(stride * 10.0) * move_k
	var lift_l := maxf(0.0, cos(stride * 10.0)) * 4.5 * move_k
	var lift_r := maxf(0.0, -cos(stride * 10.0)) * 4.5 * move_k
	_draw_hero_leg(ci, Vector2(-8.5 + sw * 5.0, -42.0), -14.0 - lift_l, steel_dark, steel_mid, gold_dark, alpha_mul, -1.0)
	_draw_hero_leg(ci, Vector2(8.5 - sw * 5.0, -42.0), -14.0 - lift_r, steel_dark, steel_mid, gold_dark, alpha_mul, 1.0)
	# armored skirt / tassets + red battle robe
	_poly(ci, [Vector2(-20, -62 + by), Vector2(-5, -60 + by), Vector2(-4, -34 + by), Vector2(-23, -32 + by)], NgeActionArt.with_a(steel_dark, alpha_mul))
	_poly(ci, [Vector2(20, -62 + by), Vector2(5, -60 + by), Vector2(4, -34 + by), Vector2(23, -32 + by)], NgeActionArt.with_a(steel_mid, alpha_mul))
	ci.draw_line(Vector2(-23, -32 + by), Vector2(-4, -34 + by), NgeActionArt.with_a(gold, 0.7 * alpha_mul), 2.0)
	ci.draw_line(Vector2(23, -32 + by), Vector2(4, -34 + by), NgeActionArt.with_a(gold, 0.7 * alpha_mul), 2.0)
	_poly(ci, [Vector2(-6, -60 + by), Vector2(6, -60 + by), Vector2(8, -25 + by), Vector2(0, -19 + by), Vector2(-8, -25 + by)], NgeActionArt.with_a(cape_mid, alpha_mul))
	ci.draw_line(Vector2(0, -58 + by), Vector2(0.5, -22 + by), NgeActionArt.with_a(cape_dark, 0.7 * alpha_mul), 1.6)
	# belt
	ci.draw_rect(Rect2(-17.0, -65.0 + by, 34.0, 7.0), NgeActionArt.with_a(Color(0.13, 0.1, 0.1), alpha_mul))
	ci.draw_circle(Vector2(0.0, -61.5 + by), 4.6, NgeActionArt.with_a(gold, alpha_mul))
	ci.draw_circle(Vector2(0.0, -61.5 + by), 2.2, NgeActionArt.with_a(gold_dark, alpha_mul))
	# torso: layered chest plate
	var torso_base := PackedVector2Array([
		Vector2(-17, -86 + by), Vector2(17, -86 + by), Vector2(20, -72 + by),
		Vector2(14, -58 + by), Vector2(-14, -58 + by), Vector2(-20, -72 + by),
	])
	_poly(ci, [torso_base[0], torso_base[1], torso_base[2], torso_base[3], torso_base[4], torso_base[5]], NgeActionArt.with_a(steel_mid, alpha_mul))
	_poly(ci, [Vector2(-17, -86 + by), Vector2(-3, -86 + by), Vector2(-5, -58 + by), Vector2(-14, -58 + by), Vector2(-20, -72 + by)], NgeActionArt.with_a(steel_hi, alpha_mul * 0.65))
	_poly(ci, [Vector2(17, -86 + by), Vector2(4, -86 + by), Vector2(5, -58 + by), Vector2(14, -58 + by), Vector2(20, -72 + by)], NgeActionArt.with_a(steel_dark, alpha_mul * 0.85))
	ci.draw_polyline(PackedVector2Array(torso_base), NgeActionArt.with_a(INK_DARK, 0.75 * alpha_mul), 2.0)
	for k in 3:
		var ly := -80.0 + float(k) * 6.0 + by
		ci.draw_line(Vector2(-15, ly), Vector2(15, ly), NgeActionArt.with_a(steel_dark, 0.55 * alpha_mul), 1.4)
	# mirror plate (护心镜) + collar
	ci.draw_circle(Vector2(0.0, -73 + by), 7.6, NgeActionArt.with_a(gold, alpha_mul))
	ci.draw_circle(Vector2(0.0, -73 + by), 5.0, NgeActionArt.with_a(gold_dark, alpha_mul))
	ci.draw_circle(Vector2(-1.2, -74.6 + by), 2.2, NgeActionArt.with_a(Color(1, 0.96, 0.82), 0.85 * alpha_mul))
	ci.draw_polyline(PackedVector2Array([Vector2(-10, -86 + by), Vector2(0, -76 + by), Vector2(10, -86 + by)]), NgeActionArt.with_a(gold, 0.9 * alpha_mul), 2.6)
	# pauldrons (layered shoulder plates)
	_poly(ci, [Vector2(-17, -88 + by), Vector2(-31, -84 + by), Vector2(-35, -71 + by), Vector2(-22, -66 + by), Vector2(-14, -77 + by)], NgeActionArt.with_a(steel, alpha_mul))
	_poly(ci, [Vector2(-17, -88 + by), Vector2(-27, -85 + by), Vector2(-30, -76 + by), Vector2(-21, -73 + by)], NgeActionArt.with_a(steel_hi, alpha_mul * 0.7))
	ci.draw_polyline(PackedVector2Array([Vector2(-33, -72 + by), Vector2(-22, -66 + by)]), NgeActionArt.with_a(gold, alpha_mul), 2.4)
	_poly(ci, [Vector2(17, -88 + by), Vector2(31, -84 + by), Vector2(35, -71 + by), Vector2(22, -66 + by), Vector2(14, -77 + by)], NgeActionArt.with_a(steel_mid, alpha_mul))
	ci.draw_polyline(PackedVector2Array([Vector2(33, -72 + by), Vector2(22, -66 + by)]), NgeActionArt.with_a(gold, alpha_mul), 2.4)
	# left (rear) arm
	_limb(ci, Vector2(-22, -80 + by), Vector2(-28, -64 + by), NgeActionArt.with_a(steel_dark, alpha_mul), 7.5)
	_limb(ci, Vector2(-28, -64 + by), Vector2(-17, -55 + by), NgeActionArt.with_a(steel_mid, alpha_mul), 7.0)
	ci.draw_circle(Vector2(-17, -55 + by), 3.6, NgeActionArt.with_a(SKIN, alpha_mul))
	# 青釭剑 scabbard at the left hip
	if has_sword:
		ci.draw_line(Vector2(-16, -54 + by), Vector2(-33, -28 + by), NgeActionArt.with_a(INK_DARK, alpha_mul), 5.0)
		ci.draw_line(Vector2(-16, -54 + by), Vector2(-33, -28 + by), NgeActionArt.with_a(sword_col, 0.75 * alpha_mul), 2.0)
		ci.draw_line(Vector2(-20, -58 + by), Vector2(-13, -51 + by), NgeActionArt.with_a(gold, alpha_mul), 3.2)
	# blood-red scarf knot at the neck
	NgeActionArt.ellipse(ci, 0.0, -87.0 + by, 8.5, 4.2, NgeActionArt.with_a(cape, alpha_mul), 12)
	# head + helmet
	var hp := Vector2(0.0, -97.0 + by)
	ci.draw_rect(Rect2(-4.0, -90.0 + by, 8.0, 8.0), NgeActionArt.with_a(SKIN_SHADE, alpha_mul))
	NgeActionArt.ellipse(ci, hp.x, hp.y, 9.6, 10.8, NgeActionArt.with_a(SKIN, alpha_mul), 16)
	NgeActionArt.ellipse(ci, hp.x + 2.0, hp.y + 3.0, 6.0, 7.0, NgeActionArt.with_a(SKIN_SHADE, 0.45 * alpha_mul), 12)
	ci.draw_circle(hp + Vector2(-3.6, -0.6), 1.4, NgeActionArt.with_a(INK_DARK, alpha_mul))
	ci.draw_circle(hp + Vector2(3.6, -0.6), 1.4, NgeActionArt.with_a(INK_DARK, alpha_mul))
	ci.draw_line(hp + Vector2(-6.0, -3.4), hp + Vector2(-1.6, -4.6), NgeActionArt.with_a(INK_DARK, 0.85 * alpha_mul), 1.6)
	ci.draw_line(hp + Vector2(6.0, -3.4), hp + Vector2(1.6, -4.6), NgeActionArt.with_a(INK_DARK, 0.85 * alpha_mul), 1.6)
	ci.draw_line(hp + Vector2(-2.2, 5.4), hp + Vector2(2.2, 5.4), NgeActionArt.with_a(Color(0.45, 0.22, 0.2), alpha_mul * 0.8), 1.4)
	# helmet dome + brow band + cheek guards + crest
	NgeActionArt.ellipse(ci, hp.x, hp.y - 6.0, 12.0, 8.6, NgeActionArt.with_a(steel, alpha_mul), 16)
	NgeActionArt.ellipse(ci, hp.x - 2.0, hp.y - 8.0, 6.4, 4.0, NgeActionArt.with_a(steel_hi, 0.75 * alpha_mul), 12)
	ci.draw_rect(Rect2(-12.0, hp.y - 4.6, 24.0, 4.6), NgeActionArt.with_a(gold, alpha_mul))
	ci.draw_circle(Vector2(0.0, hp.y - 2.4), 2.6, NgeActionArt.with_a(cape, alpha_mul))
	ci.draw_circle(Vector2(0.0, hp.y - 2.4), 1.1, NgeActionArt.with_a(gold, alpha_mul))
	_poly(ci, [Vector2(-12, hp.y - 1), Vector2(-9, hp.y + 8), Vector2(-4, hp.y + 7), Vector2(-7, hp.y - 1)], NgeActionArt.with_a(steel_dark, alpha_mul))
	_poly(ci, [Vector2(12, hp.y - 1), Vector2(9, hp.y + 8), Vector2(4, hp.y + 7), Vector2(7, hp.y - 1)], NgeActionArt.with_a(steel_dark, alpha_mul))
	ci.draw_line(Vector2(0.0, hp.y - 12), Vector2(0.0, hp.y - 1), NgeActionArt.with_a(steel_hi, alpha_mul), 2.0)
	# pheasant plume feathers (翎羽)
	var pl := sin(t * 4.2) * 4.0 + sin(stride * 7.0) * 2.0 * move_k
	ci.draw_line(Vector2(0.0, hp.y - 13), Vector2(-10.0, hp.y - 24 + pl * 0.4), NgeActionArt.with_a(cape_dark, alpha_mul), 5.0)
	ci.draw_line(Vector2(-10.0, hp.y - 24 + pl * 0.4), Vector2(-27.0, hp.y - 18 + pl), NgeActionArt.with_a(cape, alpha_mul), 4.0)
	ci.draw_line(Vector2(-27.0, hp.y - 18 + pl), Vector2(-43.0, hp.y - 1 + pl * 1.4), NgeActionArt.with_a(cape_hi, alpha_mul), 2.8)
	ci.draw_line(Vector2(1.0, hp.y - 13), Vector2(-3.0, hp.y - 27 + pl * 0.3), NgeActionArt.with_a(cape_dark, alpha_mul), 4.0)
	ci.draw_line(Vector2(-3.0, hp.y - 27 + pl * 0.3), Vector2(-19.0, hp.y - 26 + pl * 0.8), NgeActionArt.with_a(cape, alpha_mul), 3.2)
	# spear arm + hand (world/screen direction)
	var hand := Vector2(17.0, -67.0 + by) + sdir * (thrust * 18.0)
	_limb(ci, Vector2(20, -80 + by), Vector2(27, -68 + by), NgeActionArt.with_a(steel_mid, alpha_mul), 8.0)
	_limb(ci, Vector2(27, -68 + by), hand, NgeActionArt.with_a(steel, alpha_mul), 7.5)
	ci.draw_circle(hand, 4.6, NgeActionArt.with_a(gold_dark, alpha_mul))
	ci.draw_circle(hand, 3.2, NgeActionArt.with_a(SKIN, alpha_mul))
	# spear shaft + tassel + head
	var shaft_back := hand - sdir * 38.0
	var shaft_tip := hand + sdir * (62.0 + thrust * 54.0)
	ci.draw_line(shaft_back, shaft_tip, NgeActionArt.with_a(INK_DARK, alpha_mul), 7.0)
	ci.draw_line(shaft_back, shaft_tip, NgeActionArt.with_a(spear_col, alpha_mul), 3.4)
	ci.draw_line(shaft_back + perp * 1.2, shaft_tip - sdir * 10.0 + perp * 1.2, NgeActionArt.with_a(Color(1, 1, 1), 0.55 * alpha_mul), 1.2)
	# gold dragon collar + red tassel
	var collar := shaft_tip - sdir * 15.0
	ci.draw_circle(collar, 4.6, NgeActionArt.with_a(gold, alpha_mul))
	ci.draw_circle(collar, 2.6, NgeActionArt.with_a(gold_dark, alpha_mul))
	for k in 4:
		var sway := sin(t * 6.0 + float(k) * 1.3) * 4.0 + float(k - 1) * 2.5 * 0.0
		var tp := collar - sdir * (8.0 + float(k) * 4.5) + perp * (sway + (float(k) - 1.5) * 3.0)
		ci.draw_line(collar, tp, NgeActionArt.with_a(cape if k % 2 == 0 else cape_hi, alpha_mul * 0.95), 3.2 - float(k) * 0.4)
	# spearhead (leaf blade with ridge highlight)
	var blade := PackedVector2Array([
		shaft_tip + sdir * 16.0 + perp * 1.5,
		shaft_tip + sdir * 5.0 + perp * 5.4,
		shaft_tip - sdir * 5.0,
		shaft_tip + sdir * 5.0 - perp * 5.4,
	])
	ci.draw_colored_polygon(blade, NgeActionArt.with_a(STEEL_HI, alpha_mul))
	ci.draw_polyline(NgeActionArt.closed(blade), NgeActionArt.with_a(INK_DARK, 0.8 * alpha_mul), 1.6)
	ci.draw_line(shaft_tip - sdir * 3.0, shaft_tip + sdir * 14.0, NgeActionArt.with_a(steel_dark, 0.7 * alpha_mul), 1.2)
	# cyan sword glint at the spearhead once 青釭剑 is held
	if has_sword:
		var sg := 0.5 + 0.5 * sin(t * 11.0)
		_glow(ci, shaft_tip + sdir * 6.0, 16.0 + sg * 4.0, sword_col)
		ci.draw_line(shaft_tip - sdir * 6.0 + perp * 3.0, shaft_tip + sdir * 16.0 - perp * 3.0, NgeActionArt.with_a(sword_col, 0.85 * alpha_mul), 2.4)
	# dodge speed streaks behind
	if dodge > 0.0:
		var ddir := -Vector2(st.get("dodge_dir", Vector2(0, 1)))
		ddir = Vector2(ddir.x, -ddir.y).normalized()
		for k in 3:
			var off := Vector2(-ddir.y, ddir.x) * (float(k) - 1.0) * 10.0
			ci.draw_line(Vector2(0, -60) + off, Vector2(0, -60) + off - ddir * (46.0 + 18.0 * float(k)), NgeActionArt.with_a(Color(0.9, 0.96, 1.0), 0.28 * dodge * alpha_mul), 2.4)
	# attack crescent spear-light (枪出如龙)
	if thrust > 0.16:
		var ac := hand + sdir * (32.0 + thrust * 8.0)
		var base_ang := sdir.angle()
		var r1 := 54.0 + thrust * 18.0
		var ta := clampf((thrust - 0.16) / 0.5, 0.0, 1.0)
		ci.draw_arc(ac, r1 + 6.0, base_ang - 1.0, base_ang + 1.0, 22, NgeActionArt.with_a(gold, 0.18 * ta * alpha_mul), 16.0)
		ci.draw_arc(ac, r1, base_ang - 0.92, base_ang + 0.92, 22, NgeActionArt.with_a(Color(1.0, 0.86, 0.5), 0.42 * ta * alpha_mul), 11.0)
		ci.draw_arc(ac, r1 - 2.0, base_ang - 0.78, base_ang + 0.78, 20, NgeActionArt.with_a(Color(1.0, 0.94, 0.76), 0.72 * ta * alpha_mul), 5.0)
		ci.draw_arc(ac, r1 - 4.0, base_ang - 0.6, base_ang + 0.6, 18, NgeActionArt.with_a(Color(1.0, 0.99, 0.94), 0.95 * ta * alpha_mul), 2.2)
		if has_sword:
			ci.draw_arc(ac, r1 + 10.0, base_ang - 0.72, base_ang + 0.72, 20, NgeActionArt.with_a(sword_col, 0.55 * ta * alpha_mul), 5.0)
		# motion streaks along the thrust
		for k in 3:
			var side := perp * (float(k) - 1.0) * 9.0
			ci.draw_line(hand + sdir * 20.0 + side, hand + sdir * (48.0 + thrust * 30.0) + side, NgeActionArt.with_a(Color(1.0, 0.9, 0.65), 0.32 * ta * alpha_mul), 1.8)
		# dragon-crest flicks at both arc tips
		for sgn in [-1.0, 1.0]:
			var tip_dir := Vector2(cos(base_ang + sgn * 0.95), sin(base_ang + sgn * 0.95))
			ci.draw_line(ac + tip_dir * r1, ac + tip_dir * (r1 + 16.0) + Vector2(0.0, -6.0), NgeActionArt.with_a(Color(1.0, 0.9, 0.6), 0.55 * ta * alpha_mul), 3.0)

static func _draw_hero_leg(ci: CanvasItem, knee: Vector2, ankle_y: float, steel_dark: Color, steel_mid: Color, gold_dark: Color, a: float, side: float) -> void:
	var x := knee.x
	var y0 := knee.y
	_quad(ci, Vector2(x - 7.0, y0), Vector2(x + 7.0, y0), Vector2(x + 8.5 + side * 1.5, ankle_y), Vector2(x - 6.0 + side * 1.5, ankle_y), NgeActionArt.with_a(steel_dark, a))
	_quad(ci, Vector2(x - 5.0, y0 + 3.0), Vector2(x - 1.0, y0 + 3.0), Vector2(x - 0.5 + side, ankle_y - 3.0), Vector2(x - 4.0 + side, ankle_y - 3.0), NgeActionArt.with_a(steel_mid, 0.75 * a))
	ci.draw_line(Vector2(x - 5.0, y0 + 10.0), Vector2(x + 6.0, y0 + 10.0), NgeActionArt.with_a(gold_dark, 0.8 * a), 1.8)
	ci.draw_line(Vector2(x - 5.5, y0 + 20.0), Vector2(x + 6.5, y0 + 20.0), NgeActionArt.with_a(gold_dark, 0.55 * a), 1.4)
	NgeActionArt.ellipse(ci, x, y0 + 1.0, 8.2, 5.6, NgeActionArt.with_a(gold_dark, a), 12)
	NgeActionArt.ellipse(ci, x - 0.5, y0, 5.4, 3.4, NgeActionArt.with_a(gold_dark.lightened(0.28), 0.8 * a), 10)
	# armored boot with upturned toe
	_poly(ci, [
		Vector2(x - 6.0 + side * 1.5, ankle_y), Vector2(x + 8.5 + side * 1.5, ankle_y),
		Vector2(x + 10.5 + side * 1.5, ankle_y + 9.0), Vector2(x - 9.0 + side * 3.0, ankle_y + 10.0),
		Vector2(x - 16.0 + side * 3.0, ankle_y + 6.0),
	], NgeActionArt.with_a(Color(0.09, 0.1, 0.14), a))
	ci.draw_line(Vector2(x - 8.0 + side * 3.0, ankle_y + 7.5), Vector2(x + 9.5 + side * 1.5, ankle_y + 7.5), NgeActionArt.with_a(gold_dark, 0.7 * a), 1.6)

static func draw_afterimage(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, col: Color, a: float, dir: Vector2) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var d := Vector2(dir.x, -dir.y).normalized() if dir.length() > 0.01 else Vector2(0.0, -1.0)
	var c := NgeActionArt.with_a(col, a)
	_poly(ci, [Vector2(-8, -84), Vector2(-46, -34), Vector2(-14, 2), Vector2(-4, -44)], NgeActionArt.with_a(col, a * 0.5))
	NgeActionArt.ellipse(ci, 0.0, -70.0, 19.0, 24.0, c, 14)
	NgeActionArt.ellipse(ci, 0.0, -97.0, 10.0, 12.0, c, 12)
	ci.draw_line(Vector2(17, -67), Vector2(17, -67) + d * 72.0, NgeActionArt.with_a(col, a * 0.85), 4.0)

# ---------------------------------------------------------------- 曹兵 / 曹军精锐

static func draw_enemy(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, enemy: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var etype := str(enemy.get("type", ""))
	var base_col := Color.from_string(str(enemy.get("color", "#8a2b2b")), env["pal"]["enemy"])
	var hit := clampf(float(enemy.get("hit_flash", 0.0)) / 0.14, 0.0, 1.0)
	if hit > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.65)
	var anim := float(enemy.get("anim", 0.0))
	var state := str(enemy.get("state", "chase"))
	match etype:
		"cao_archer":
			_draw_archer(ci, env, base_col, anim, float(enemy.get("shootTimer", 9.0)), hit, state)
		"cao_cavalry":
			_draw_cavalry(ci, env, base_col, anim, state, Vector2(enemy.get("chargeDir", Vector2(0, 1))), hit)
		"xiahou_en":
			_draw_carrier(ci, env, base_col, anim, hit, state)
		"cao_elite":
			_draw_soldier(ci, env, base_col, anim, true, hit, state, float(enemy.get("id", 0)))
		_:
			_draw_soldier(ci, env, base_col, anim, false, hit, state, float(enemy.get("id", 0)))

static func _draw_soldier(ci: CanvasItem, env: Dictionary, col: Color, anim: float, elite: bool, hit: float, state: String, id: float) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var steel: Color = pal["spear"]
	var gold: Color = pal["gold"]
	var sc := 1.22 if elite else 1.0
	var by := sin(anim * 8.0 + id) * 2.0
	if elite:
		by += sin(t * 2.0 + id) * 0.8
	var stride := anim * 9.0 + id
	var sw := sin(stride)
	var dark := _dark(col, 0.32)
	var lite := _light(col, 0.18)
	_shadow(ci, (26.0 if elite else 21.0), (8.0 if elite else 6.5), pal["shadow"], 0.52)
	if elite:
		var pulse := 0.5 + 0.5 * sin(t * 3.0)
		NgeActionArt.ellipse(ci, 0.0, 1.0, 30.0 + pulse * 4.0, 10.0, NgeActionArt.with_a(col, 0.22), 18)
		ci.draw_arc(Vector2(0.0, -34.0), 38.0, t * 1.4, t * 1.4 + 1.4, 14, NgeActionArt.with_a(col.lightened(0.35), 0.5), 2.4)
	# legs
	_limb(ci, Vector2(-7.0 + sw * 4.0, -30.0), Vector2(-8.0 + sw * 5.0, -6.0), NgeActionArt.with_a(dark, 1.0), 7.0)
	_limb(ci, Vector2(7.0 - sw * 4.0, -30.0), Vector2(8.0 - sw * 5.0, -6.0), NgeActionArt.with_a(dark, 1.0), 7.0)
	_draw_boot(ci, Vector2(-8.0 + sw * 5.0, -6.0), -1.0, INK_DARK)
	_draw_boot(ci, Vector2(8.0 - sw * 5.0, -6.0), 1.0, INK_DARK)
	# skirt / tassets
	_poly(ci, [Vector2(-14, -40 + by), Vector2(14, -40 + by), Vector2(18, -22 + by), Vector2(-18, -22 + by)], dark)
	ci.draw_line(Vector2(-17, -23 + by), Vector2(17, -23 + by), NgeActionArt.with_a(gold, 0.5), 1.6)
	# cape (elite only)
	if elite:
		var fl := sin(t * 4.0 + id) * 4.0
		_poly(ci, [Vector2(-10, -62 + by), Vector2(-36 + fl, -48 + by), Vector2(-42 + fl * 1.3, -6), Vector2(-16, -18 + by)], _dark(col, 0.5))
		ci.draw_line(Vector2(-42 + fl * 1.3, -6), Vector2(-16, -18 + by), NgeActionArt.with_a(gold, 0.55), 1.8)
	# torso armor
	var torso := PackedVector2Array([
		Vector2(-14, -62 + by), Vector2(14, -62 + by), Vector2(17, -50 + by),
		Vector2(12, -38 + by), Vector2(-12, -38 + by), Vector2(-17, -50 + by),
	])
	_poly(ci, [torso[0], torso[1], torso[2], torso[3], torso[4], torso[5]], col)
	_poly(ci, [Vector2(-14, -62 + by), Vector2(-3, -62 + by), Vector2(-4, -38 + by), Vector2(-12, -38 + by), Vector2(-17, -50 + by)], lite)
	_poly(ci, [Vector2(14, -62 + by), Vector2(4, -62 + by), Vector2(5, -38 + by), Vector2(12, -38 + by), Vector2(17, -50 + by)], NgeActionArt.with_a(dark, 0.8))
	ci.draw_polyline(NgeActionArt.closed(torso), NgeActionArt.with_a(INK_DARK, 0.7), 1.8)
	for k in 2:
		ci.draw_line(Vector2(-12, -54.0 + float(k) * 7.0 + by), Vector2(12, -54.0 + float(k) * 7.0 + by), NgeActionArt.with_a(dark, 0.65), 1.4)
	ci.draw_rect(Rect2(-14.0, -42.0 + by, 28.0, 5.0), NgeActionArt.with_a(Color(0.12, 0.09, 0.09), 0.9))
	ci.draw_circle(Vector2(0.0, -39.5 + by), 3.2, NgeActionArt.with_a(gold, 0.9))
	# shoulder pads
	NgeActionArt.ellipse(ci, -16.0, -59.0 + by, 8.0, 6.6, NgeActionArt.with_a(dark, 1.0), 12)
	NgeActionArt.ellipse(ci, 16.0, -59.0 + by, 8.0, 6.6, NgeActionArt.with_a(col, 1.0), 12)
	# round shield (front-left arm)
	var sh_center := Vector2(-17.0, -43.0 + by)
	NgeActionArt.ellipse(ci, sh_center.x, sh_center.y, 13.0, 17.0, NgeActionArt.with_a(dark.lightened(0.05), 1.0), 18)
	ci.draw_arc(sh_center, 14.0, 0.0, TAU, 22, NgeActionArt.with_a(gold, 0.7), 2.2)
	ci.draw_arc(sh_center, 8.0, 0.0, TAU, 18, NgeActionArt.with_a(dark, 0.8), 1.6)
	ci.draw_circle(sh_center, 4.4, NgeActionArt.with_a(gold, 0.9))
	ci.draw_circle(sh_center + Vector2(-1.0, -1.5), 1.6, NgeActionArt.with_a(Color(1, 0.96, 0.82), 0.8))
	# spear arm (right)
	var hand := Vector2(20.0, -47.0 + by)
	_limb(ci, Vector2(18, -56 + by), hand, NgeActionArt.with_a(col, 1.0), 6.0)
	ci.draw_circle(hand, 3.0, SKIN)
	if elite:
		# halberd (戟) with crescent blade
		var tip := Vector2(38.0, -96.0 + by)
		ci.draw_line(Vector2(14.0, -14.0 + by), tip, INK_DARK, 5.0)
		ci.draw_line(Vector2(14.0, -14.0 + by), tip, steel, 2.4)
		_poly(ci, [tip + Vector2(2, 8), tip + Vector2(0, -10), tip + Vector2(-4, 0)], STEEL_HI)
		ci.draw_arc(tip + Vector2(6, 4), 10.0, -1.1, 1.4, 10, steel, 3.0)
		ci.draw_circle(tip + Vector2(0, 2), 3.0, NgeActionArt.with_a(gold, 0.9))
	else:
		var tip2 := Vector2(34.0, -86.0 + by)
		ci.draw_line(Vector2(12.0, -16.0 + by), tip2, INK_DARK, 4.4)
		ci.draw_line(Vector2(12.0, -16.0 + by), tip2, steel, 2.0)
		_poly(ci, [tip2 + Vector2(2, 9), tip2 + Vector2(4, -3), tip2 + Vector2(-3, 0)], STEEL_HI)
	# head + helmet
	var hp := Vector2(0.0, -71.0 + by)
	NgeActionArt.ellipse(ci, hp.x, hp.y, 8.6, 9.4, SKIN, 14)
	NgeActionArt.ellipse(ci, hp.x + 1.5, hp.y + 2.5, 5.4, 6.0, NgeActionArt.with_a(SKIN_SHADE, 0.5), 10)
	ci.draw_circle(hp + Vector2(-3.0, 0.0), 1.3, INK_DARK)
	ci.draw_circle(hp + Vector2(3.0, 0.0), 1.3, INK_DARK)
	ci.draw_line(hp + Vector2(-5.4, -2.6), hp + Vector2(-1.4, -3.6), INK_DARK, 1.5)
	ci.draw_line(hp + Vector2(5.4, -2.6), hp + Vector2(1.4, -3.6), INK_DARK, 1.5)
	ci.draw_line(hp + Vector2(-2.0, 4.6), hp + Vector2(2.0, 4.6), NgeActionArt.with_a(Color(0.4, 0.18, 0.16), 0.85), 1.3)
	NgeActionArt.ellipse(ci, hp.x, hp.y - 5.4, 10.8, 7.6, dark, 14)
	NgeActionArt.ellipse(ci, hp.x - 2.0, hp.y - 7.0, 5.5, 3.2, NgeActionArt.with_a(lite, 0.6), 10)
	ci.draw_rect(Rect2(-10.6, hp.y - 3.6, 21.2, 4.0), NgeActionArt.with_a(gold, 0.75))
	if elite:
		# horns
		_poly(ci, [Vector2(-10, hp.y - 6), Vector2(-20, hp.y - 20), Vector2(-13, hp.y - 19), Vector2(-6, hp.y - 10)], steel.darkened(0.25))
		_poly(ci, [Vector2(10, hp.y - 6), Vector2(20, hp.y - 20), Vector2(13, hp.y - 19), Vector2(6, hp.y - 10)], steel.darkened(0.25))
		ci.draw_line(Vector2(0, hp.y - 12), Vector2(0, hp.y - 24), NgeActionArt.with_a(pal["cape"], 0.9), 3.4)
	else:
		ci.draw_line(Vector2(0, hp.y - 12), Vector2(sin(t * 5.0 + id) * 3.0, hp.y - 22), NgeActionArt.with_a(pal["cape"], 0.9), 3.0)
	ci.draw_polyline(PackedVector2Array([Vector2(-10.5, hp.y - 1.0), Vector2(-8.0, hp.y + 6.0), Vector2(-4.5, hp.y + 5.0)]), NgeActionArt.with_a(dark, 0.95), 2.6)
	ci.draw_polyline(PackedVector2Array([Vector2(10.5, hp.y - 1.0), Vector2(8.0, hp.y + 6.0), Vector2(4.5, hp.y + 5.0)]), NgeActionArt.with_a(dark, 0.95), 2.6)
	if state == "telegraph":
		ci.draw_arc(Vector2(0.0, -30.0), 30.0, 0.0, TAU, 24, NgeActionArt.with_a(pal["hp"], 0.65), 2.6)

static func _draw_boot(ci: CanvasItem, p: Vector2, side: float, col: Color) -> void:
	_poly(ci, [
		p + Vector2(-6.0 * side, -1.0), p + Vector2(6.0, -1.0),
		p + Vector2(7.0, 6.0), p + Vector2(-9.0 * side, 6.5), p + Vector2(-12.0 * side, 3.5),
	], col)

static func _draw_archer(ci: CanvasItem, env: Dictionary, col: Color, anim: float, shoot_timer: float, hit: float, state: String) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var by := sin(anim * 7.0) * 1.8
	var dark := _dark(col, 0.36)
	var lite := _light(col, 0.16)
	var cloth := Color(0.3, 0.24, 0.2)
	_shadow(ci, 20.0, 6.0, pal["shadow"], 0.5)
	# legs
	_limb(ci, Vector2(-6, -28 + by), Vector2(-7, -5), dark, 6.0)
	_limb(ci, Vector2(6, -28 + by), Vector2(7, -5), dark, 6.0)
	_draw_boot(ci, Vector2(-7, -5), -1.0, INK_DARK)
	_draw_boot(ci, Vector2(7, -5), 1.0, INK_DARK)
	# robe skirt
	_poly(ci, [Vector2(-12, -42 + by), Vector2(12, -42 + by), Vector2(16, -20 + by), Vector2(-16, -20 + by)], dark)
	ci.draw_line(Vector2(-15, -22 + by), Vector2(15, -22 + by), NgeActionArt.with_a(pal["gold"], 0.45), 1.6)
	# leather torso + strap
	_poly(ci, [Vector2(-12, -62 + by), Vector2(12, -62 + by), Vector2(14, -48 + by), Vector2(10, -38 + by), Vector2(-10, -38 + by), Vector2(-14, -48 + by)], col)
	_poly(ci, [Vector2(-12, -62 + by), Vector2(-3, -62 + by), Vector2(-4, -38 + by), Vector2(-10, -38 + by)], lite)
	ci.draw_line(Vector2(-11, -60 + by), Vector2(11, -42 + by), NgeActionArt.with_a(Color(0.12, 0.09, 0.08), 0.8), 3.0)
	ci.draw_rect(Rect2(-12.0, -43.0 + by, 24.0, 4.5), NgeActionArt.with_a(Color(0.12, 0.09, 0.08), 0.9))
	# quiver + arrows over the back shoulder
	ci.draw_line(Vector2(-14, -46 + by), Vector2(-20, -68 + by), Color(0.25, 0.16, 0.1), 8.0)
	for k in 3:
		var ax := -22.0 + float(k) * 3.0
		ci.draw_line(Vector2(ax, -66 + by), Vector2(ax - 2.0, -78 + by), NgeActionArt.with_a(pal["arrow"], 0.9), 2.0)
		ci.draw_line(Vector2(ax - 1.0, -77 + by), Vector2(ax - 4.0, -81 + by), NgeActionArt.with_a(Color(0.95, 0.93, 0.88), 0.9), 1.6)
	# bow arm + bow
	var draw_k := clampf(1.0 - shoot_timer / 0.35, 0.0, 1.0)
	var bow_c := Vector2(15.0, -46.0 + by)
	_limb(ci, Vector2(11, -56 + by), bow_c + Vector2(2, -2), lite, 5.4)
	ci.draw_arc(bow_c + Vector2(-4.0, 0.0), 21.0, -1.15, 1.15, 14, NgeActionArt.with_a(Color(0.5, 0.34, 0.18), 1.0), 4.0)
	ci.draw_arc(bow_c + Vector2(-4.0, 0.0), 21.0, -1.15, 1.15, 14, NgeActionArt.with_a(Color(0.86, 0.7, 0.42), 0.85), 1.6)
	var top_v := bow_c + Vector2(-4.0 + cos(-1.15) * 21.0, sin(-1.15) * 21.0)
	var bot_v := bow_c + Vector2(-4.0 + cos(1.15) * 21.0, sin(1.15) * 21.0)
	var nock := Vector2(bow_c.x - 4.0 - draw_k * 9.0, bow_c.y)
	ci.draw_line(top_v, nock, NgeActionArt.with_a(Color(0.9, 0.86, 0.74), 0.8), 1.2)
	ci.draw_line(bot_v, nock, NgeActionArt.with_a(Color(0.9, 0.86, 0.74), 0.8), 1.2)
	if draw_k > 0.2:
		ci.draw_line(nock, nock + Vector2(26.0, 0.0), NgeActionArt.with_a(pal["arrow"], 0.95), 2.0)
		_poly(ci, [nock + Vector2(26, 0), nock + Vector2(20, -3), nock + Vector2(20, 3)], STEEL_HI)
	# conical straw hat + face
	var hp := Vector2(0.0, -70.0 + by)
	NgeActionArt.ellipse(ci, hp.x, hp.y, 8.2, 9.0, SKIN, 14)
	ci.draw_circle(hp + Vector2(-3.0, 0.0), 1.3, INK_DARK)
	ci.draw_circle(hp + Vector2(3.0, 0.0), 1.3, INK_DARK)
	ci.draw_line(hp + Vector2(-2.0, 4.4), hp + Vector2(2.0, 4.4), NgeActionArt.with_a(Color(0.4, 0.2, 0.16), 0.8), 1.3)
	_poly(ci, [Vector2(-21, hp.y - 5), Vector2(0, hp.y - 22), Vector2(21, hp.y - 5)], Color(0.36, 0.27, 0.18))
	_poly(ci, [Vector2(-15, hp.y - 6.5), Vector2(0, hp.y - 19), Vector2(15, hp.y - 6.5)], Color(0.48, 0.36, 0.22))
	ci.draw_line(Vector2(-21, hp.y - 5), Vector2(21, hp.y - 5), NgeActionArt.with_a(pal["gold"], 0.55), 1.8)
	ci.draw_line(Vector2(0, hp.y - 21), Vector2(0, hp.y - 8), NgeActionArt.with_a(Color(0.25, 0.18, 0.12), 0.8), 1.6)

static func _draw_cavalry(ci: CanvasItem, env: Dictionary, col: Color, anim: float, state: String, charge_dir: Vector2, hit: float) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var horse := Color(0.25, 0.15, 0.12)
	var horse_dark := Color(0.16, 0.09, 0.08)
	var horse_hi := Color(0.4, 0.26, 0.2)
	var dark := _dark(col, 0.32)
	_shadow(ci, 38.0, 11.0, pal["shadow"], 0.55)
	if state == "charge":
		NgeActionArt.ellipse(ci, 0.0, 1.0, 46.0, 14.0, NgeActionArt.with_a(pal["hp"], 0.22), 20)
		for k in 3:
			ci.draw_line(Vector2(-46.0 - float(k) * 10.0, -18.0 - float(k) * 12.0), Vector2(-74.0 - float(k) * 14.0, -18.0 - float(k) * 12.0), NgeActionArt.with_a(Color(1.0, 0.66, 0.5), 0.55 - float(k) * 0.12), 3.0)
	elif state == "telegraph":
		ci.draw_arc(Vector2(0.0, -30.0), 38.0, 0.0, TAU, 26, NgeActionArt.with_a(pal["hp"], 0.7), 3.0)
		var cd := Vector2(charge_dir.x, -charge_dir.y)
		if cd.length() > 0.01:
			cd = cd.normalized()
			var perp := Vector2(-cd.y, cd.x)
			_poly(ci, [Vector2(0, -8) + cd * 46.0, Vector2(0, -8) + cd * 26.0 + perp * 9.0, Vector2(0, -8) + cd * 26.0 - perp * 9.0], NgeActionArt.with_a(pal["hp"], 0.5))
	var by := sin(anim * 11.0) * 2.0
	var gal := sin(anim * 11.0) * 0.5
	# horse legs (4, animated gallop)
	for k in 4:
		var lx := -22.0 + float(k) * 15.0
		var sw := sin(anim * 11.0 + float(k) * 1.7) * 5.0
		if k == 0 or k == 3:
			lx += sw
		else:
			lx -= sw
		var knee := Vector2(lx + sw * 0.4, -16.0 + by * 0.4)
		_limb(ci, Vector2(-22.0 + float(k) * 15.0, -22.0 + by), knee, horse_dark, 5.4)
		_limb(ci, knee, Vector2(lx * 1.08, 0.0), horse_dark, 4.6)
	# tail
	ci.draw_line(Vector2(-30.0, -36.0 + by), Vector2(-46.0 + sin(t * 6.0) * 3.0, -26.0), horse_dark, 4.0)
	ci.draw_line(Vector2(-46.0, -26.0), Vector2(-52.0 + sin(t * 6.0) * 4.0, -10.0), horse_dark, 3.0)
	# horse body
	NgeActionArt.ellipse(ci, -2.0, -32.0 + by, 30.0, 15.0, horse, 20)
	NgeActionArt.ellipse(ci, -6.0, -36.0 + by, 18.0, 7.0, horse_hi, 16)
	# saddle cloth
	_poly(ci, [Vector2(-16, -44 + by), Vector2(12, -44 + by), Vector2(14, -22 + by), Vector2(-14, -22 + by)], col)
	ci.draw_line(Vector2(-14, -23 + by), Vector2(14, -23 + by), NgeActionArt.with_a(pal["gold"], 0.7), 2.0)
	# neck + head
	ci.draw_colored_polygon(PackedVector2Array([Vector2(16, -38 + by), Vector2(34, -64 + by), Vector2(43, -60 + by), Vector2(26, -28 + by)]), horse)
	_poly(ci, [Vector2(36, -68 + by), Vector2(54, -58 + by + gal), Vector2(50, -48 + by + gal), Vector2(36, -54 + by)], horse)
	_poly(ci, [Vector2(40, -66 + by), Vector2(48, -64 + by), Vector2(46, -56 + by), Vector2(40, -58 + by)], horse_hi)
	# ears + eye
	_poly(ci, [Vector2(36, -68 + by), Vector2(34, -78 + by), Vector2(40, -70 + by)], horse_dark)
	_poly(ci, [Vector2(41, -69 + by), Vector2(42, -78 + by), Vector2(46, -68 + by)], horse_dark)
	ci.draw_circle(Vector2(44.0, -62.0 + by + gal), 1.5, INK_DARK)
	# mane
	for k in 4:
		ci.draw_line(Vector2(27.0 + float(k) * 4.0, -56.0 - float(k) * 4.0 + by), Vector2(20.0 + float(k) * 4.0, -48.0 - float(k) * 4.0 + by), horse_dark, 3.0)
	# rider
	var rb := by * 1.2
	_poly(ci, [Vector2(-8, -66 + rb), Vector2(10, -66 + rb), Vector2(12, -50 + rb), Vector2(-6, -46 + rb)], col)
	_poly(ci, [Vector2(-8, -66 + rb), Vector2(-1, -66 + rb), Vector2(-1, -47 + rb), Vector2(-6, -47 + rb)], _light(col, 0.18))
	ci.draw_line(Vector2(-6, -56 + rb), Vector2(10, -56 + rb), NgeActionArt.with_a(dark, 0.8), 1.6)
	NgeActionArt.ellipse(ci, 1.0, -76.0 + rb, 8.0, 8.6, SKIN, 14)
	ci.draw_circle(Vector2(-1.6, -76.0 + rb), 1.2, INK_DARK)
	ci.draw_circle(Vector2(3.6, -76.0 + rb), 1.2, INK_DARK)
	NgeActionArt.ellipse(ci, 1.0, -81.0 + rb, 9.6, 6.6, dark, 14)
	ci.draw_rect(Rect2(-8.4, -79.6 + rb, 18.8, 3.4), NgeActionArt.with_a(pal["gold"], 0.7))
	ci.draw_line(Vector2(1.0, -87 + rb), Vector2(-2.0, -97 + rb), NgeActionArt.with_a(pal["cape"], 0.9), 3.0)
	# rider spear
	_limb(ci, Vector2(8, -62 + rb), Vector2(18, -58 + rb), _light(col, 0.1), 5.4)
	var st_tip := Vector2(42.0, -98.0 + rb)
	ci.draw_line(Vector2(10.0, -40.0 + rb), st_tip, INK_DARK, 4.6)
	ci.draw_line(Vector2(10.0, -40.0 + rb), st_tip, pal["spear"], 2.2)
	_poly(ci, [st_tip + Vector2(2, 10), st_tip + Vector2(4, -3), st_tip + Vector2(-3, 1)], STEEL_HI)
	ci.draw_circle(st_tip + Vector2(1, 2), 2.8, NgeActionArt.with_a(pal["gold"], 0.95))

static func _draw_carrier(ci: CanvasItem, env: Dictionary, col: Color, anim: float, hit: float, state: String) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var steel: Color = pal["spear"]
	var gold: Color = pal["gold"]
	var sword_col: Color = pal["sword"]
	var by := sin(anim * 7.0) * 2.0
	var stride := anim * 9.0
	var sw := sin(stride)
	var dark := _dark(col, 0.36)
	var lite := _light(col, 0.22)
	_shadow(ci, 30.0, 9.0, pal["shadow"], 0.55)
	# royal blue cape
	var fl := sin(t * 4.6) * 5.0
	_poly(ci, [Vector2(-10, -86 + by), Vector2(-38 + fl, -72 + by), Vector2(-52 + fl * 1.3, -24 + by), Vector2(-20, -38 + by)], dark)
	_poly(ci, [Vector2(-52 + fl * 1.3, -24 + by), Vector2(-44 + fl * 1.7, 12), Vector2(-16, 2), Vector2(-20, -38 + by)], col.darkened(0.2))
	ci.draw_polyline(PackedVector2Array([Vector2(-52 + fl * 1.3, -24 + by), Vector2(-44 + fl * 1.7, 12), Vector2(-16, 2)]), NgeActionArt.with_a(gold, 0.65), 2.2)
	# legs
	_draw_hero_leg(ci, Vector2(-9 + sw * 5.0, -44.0), -14.0, dark, lite, gold.darkened(0.3), 1.0, -1.0)
	_draw_hero_leg(ci, Vector2(9 - sw * 5.0, -44.0), -14.0, dark, lite, gold.darkened(0.3), 1.0, 1.0)
	# skirt armor
	_poly(ci, [Vector2(-21, -64 + by), Vector2(-5, -62 + by), Vector2(-4, -34 + by), Vector2(-24, -32 + by)], dark)
	_poly(ci, [Vector2(21, -64 + by), Vector2(5, -62 + by), Vector2(4, -34 + by), Vector2(24, -32 + by)], col)
	ci.draw_line(Vector2(-24, -32 + by), Vector2(-4, -34 + by), NgeActionArt.with_a(gold, 0.8), 2.2)
	ci.draw_line(Vector2(24, -32 + by), Vector2(4, -34 + by), NgeActionArt.with_a(gold, 0.8), 2.2)
	# torso
	_poly(ci, [Vector2(-18, -88 + by), Vector2(18, -88 + by), Vector2(21, -72 + by), Vector2(15, -58 + by), Vector2(-15, -58 + by), Vector2(-21, -72 + by)], col)
	_poly(ci, [Vector2(-18, -88 + by), Vector2(-3, -88 + by), Vector2(-5, -58 + by), Vector2(-15, -58 + by), Vector2(-21, -72 + by)], lite)
	_poly(ci, [Vector2(18, -88 + by), Vector2(4, -88 + by), Vector2(5, -58 + by), Vector2(15, -58 + by), Vector2(21, -72 + by)], NgeActionArt.with_a(dark, 0.85))
	ci.draw_polyline(PackedVector2Array([Vector2(-18, -88 + by), Vector2(18, -88 + by), Vector2(21, -72 + by), Vector2(15, -58 + by), Vector2(-15, -58 + by), Vector2(-21, -72 + by)]), NgeActionArt.with_a(INK_DARK, 0.75), 2.0)
	ci.draw_polyline(PackedVector2Array([Vector2(-11, -88 + by), Vector2(0, -77 + by), Vector2(11, -88 + by)]), NgeActionArt.with_a(gold, 0.95), 2.8)
	ci.draw_circle(Vector2(0.0, -73 + by), 6.4, NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(Vector2(0.0, -73 + by), 3.8, NgeActionArt.with_a(gold.darkened(0.35), 1.0))
	# pauldrons
	_poly(ci, [Vector2(-18, -90 + by), Vector2(-34, -85 + by), Vector2(-37, -71 + by), Vector2(-23, -66 + by), Vector2(-15, -78 + by)], col.lightened(0.12))
	_poly(ci, [Vector2(18, -90 + by), Vector2(34, -85 + by), Vector2(37, -71 + by), Vector2(23, -66 + by), Vector2(15, -78 + by)], col)
	ci.draw_polyline(PackedVector2Array([Vector2(-35, -72 + by), Vector2(-23, -66 + by)]), NgeActionArt.with_a(gold, 0.95), 2.6)
	ci.draw_polyline(PackedVector2Array([Vector2(35, -72 + by), Vector2(23, -66 + by)]), NgeActionArt.with_a(gold, 0.95), 2.6)
	# left arm
	_limb(ci, Vector2(-23, -82 + by), Vector2(-29, -66 + by), dark, 8.0)
	_limb(ci, Vector2(-29, -66 + by), Vector2(-19, -56 + by), lite, 7.4)
	# head + blue helmet with silver crest
	var hp := Vector2(0.0, -100.0 + by)
	ci.draw_rect(Rect2(-4.0, -93.0 + by, 8.0, 8.0), SKIN_SHADE)
	NgeActionArt.ellipse(ci, hp.x, hp.y, 10.0, 11.0, SKIN, 16)
	ci.draw_circle(hp + Vector2(-3.6, -0.4), 1.5, INK_DARK)
	ci.draw_circle(hp + Vector2(3.6, -0.4), 1.5, INK_DARK)
	ci.draw_line(hp + Vector2(-6, -3.2), hp + Vector2(-1.6, -4.4), INK_DARK, 1.8)
	ci.draw_line(hp + Vector2(6, -3.2), hp + Vector2(1.6, -4.4), INK_DARK, 1.8)
	ci.draw_line(hp + Vector2(-2.4, 5.6), hp + Vector2(2.4, 5.6), NgeActionArt.with_a(Color(0.42, 0.2, 0.18), 0.9), 1.5)
	# moustache
	ci.draw_line(hp + Vector2(-4, 3.4), hp + Vector2(-7, 5.0), INK_DARK, 1.3)
	ci.draw_line(hp + Vector2(4, 3.4), hp + Vector2(7, 5.0), INK_DARK, 1.3)
	NgeActionArt.ellipse(ci, hp.x, hp.y - 6.4, 12.6, 9.0, col.darkened(0.16), 16)
	NgeActionArt.ellipse(ci, hp.x - 2.0, hp.y - 8.4, 6.4, 4.2, lite, 12)
	ci.draw_rect(Rect2(-12.2, hp.y - 4.6, 24.4, 4.8), NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(Vector2(0.0, hp.y - 2.2), 2.8, NgeActionArt.with_a(pal["cape"], 1.0))
	ci.draw_line(Vector2(0.0, hp.y - 14), Vector2(-6.0, hp.y - 27 + sin(t * 4.0) * 3.0), NgeActionArt.with_a(steel, 1.0), 4.0)
	ci.draw_line(Vector2(0.0, hp.y - 14), Vector2(-18.0, hp.y - 22 + sin(t * 4.0 + 0.5) * 4.0), NgeActionArt.with_a(pal["cape"], 0.95), 3.2)
	# gold-gripped arm + 青釭剑 with blade glow
	_limb(ci, Vector2(22, -82 + by), Vector2(30, -68 + by), lite, 8.0)
	var hand := Vector2(32.0, -64.0 + by)
	_limb(ci, Vector2(30, -68 + by), hand, col.lightened(0.1), 7.4)
	ci.draw_circle(hand, 4.4, NgeActionArt.with_a(gold, 1.0))
	var sw_ang := -0.95 if state != "attack" else -0.55
	var blade_dir := Vector2(cos(sw_ang), sin(sw_ang))
	var blade_len := 58.0
	var b0 := hand + blade_dir * 8.0
	var b1 := hand + blade_dir * blade_len
	var bperp := Vector2(-blade_dir.y, blade_dir.x)
	_glow(ci, b1 - blade_dir * 14.0, 22.0, sword_col)
	ci.draw_line(hand - blade_dir * 10.0, b0, NgeActionArt.with_a(Color(0.12, 0.1, 0.08), 1.0), 4.6)
	_poly(ci, [b0 + bperp * 3.6, b1, b0 - bperp * 3.6, b0 - blade_dir * 4.0], NgeActionArt.with_a(sword_col.lightened(0.25), 1.0))
	ci.draw_line(b0, b1, NgeActionArt.with_a(Color(1.0, 1.0, 1.0), 0.9), 1.8)
	ci.draw_line(b0 - bperp * 7.0, b0 + bperp * 7.0, NgeActionArt.with_a(gold, 1.0), 3.2)
	ci.draw_arc(b1 - blade_dir * 18.0, 26.0, sw_ang - 0.9, sw_ang + 0.9, 14, NgeActionArt.with_a(sword_col, 0.45 + 0.25 * sin(t * 8.0)), 4.0)

# ---------------------------------------------------------------- Boss 张郃

static func draw_boss(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, boss: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var base_col: Color = pal["boss"]
	var gold: Color = pal["gold"]
	var steel: Color = pal["spear"]
	var hit := clampf(float(boss.get("hit_flash", 0.0)) / 0.2, 0.0, 1.0)
	if hit > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.6)
	var phase := int(st.get("phase", 0))
	var state := str(boss.get("state", "chase"))
	var anim := float(boss.get("anim", 0.0))
	var by := sin(anim * 5.0) * 2.6
	var dark := base_col.darkened(0.48)
	var mid := base_col.darkened(0.18)
	var lite := base_col.lightened(0.24)
	var gold_dark := gold.darkened(0.35)
	# ground shadow + aura
	_shadow(ci, 54.0, 15.0, pal["shadow"], 0.6)
	var pulse := 0.5 + 0.5 * sin(t * 3.4)
	NgeActionArt.ellipse(ci, 0.0, 2.0, 66.0 + pulse * 8.0, 20.0 + pulse * 3.0, NgeActionArt.with_a(base_col, 0.16), 22)
	NgeActionArt.ellipse(ci, 0.0, 2.0, 46.0, 13.0, NgeActionArt.with_a(base_col.lightened(0.25), 0.14), 20)
	for k in 2:
		var ang0 := t * (0.8 + 0.3 * float(k)) * (1.0 if k == 0 else -1.0)
		ci.draw_arc(Vector2(0.0, -4.0), 62.0 + float(k) * 10.0, ang0, ang0 + 1.5, 18, NgeActionArt.with_a(mid.lightened(0.35), 0.55), 3.0)
		ci.draw_arc(Vector2(0.0, -4.0), 62.0 + float(k) * 10.0, ang0 + PI, ang0 + PI + 1.5, 18, NgeActionArt.with_a(mid.lightened(0.35), 0.55), 3.0)
	# phase 2 rising dark flames around the armor
	if phase >= 2:
		for k in 5:
			var fx := -46.0 + float(k) * 23.0
			var fh := 40.0 + 14.0 * sin(t * 6.0 + float(k) * 1.4)
			_poly(ci, [Vector2(fx - 9.0, -6.0), Vector2(fx + sin(t * 5.0 + float(k)) * 6.0, -6.0 - fh), Vector2(fx + 9.0, -6.0)], NgeActionArt.with_a(pal["hp"].lerp(base_col, 0.5), 0.32))
			_poly(ci, [Vector2(fx - 4.0, -6.0), Vector2(fx + sin(t * 5.0 + float(k) + 0.6) * 4.0, -6.0 - fh * 0.62), Vector2(fx + 4.0, -6.0)], NgeActionArt.with_a(Color(0.85, 0.5, 0.95), 0.38))
	# tattered cape
	var fl := sin(t * 3.6) * 6.0
	_poly(ci, [Vector2(-26, -126 + by), Vector2(-68 + fl, -100 + by), Vector2(-88 + fl * 1.4, -32 + by), Vector2(-44, -52 + by)], dark)
	_poly(ci, [Vector2(-88 + fl * 1.4, -32 + by), Vector2(-82 + fl * 1.8, 22), Vector2(-56, 2), Vector2(-44, -52 + by)], mid.darkened(0.3))
	_poly(ci, [Vector2(-80 + fl * 1.5, -14), Vector2(-66 + fl * 1.7, 16), Vector2(-54, -10), Vector2(-60, -40 + by)], mid.darkened(0.14))
	ci.draw_polyline(PackedVector2Array([Vector2(-88 + fl * 1.4, -32 + by), Vector2(-82 + fl * 1.8, 22), Vector2(-56, 2)]), NgeActionArt.with_a(gold, 0.7), 2.6)
	_poly(ci, [Vector2(-14, -124 + by), Vector2(30, -112 + by), Vector2(40 + fl * 0.6, -40 + by), Vector2(10, -52 + by)], dark)
	# legs (armored greaves)
	_draw_boss_leg(ci, Vector2(-16.0, -62.0), dark, mid, gold_dark)
	_draw_boss_leg(ci, Vector2(16.0, -62.0), dark, mid, gold_dark)
	# skirt armor plates
	_poly(ci, [Vector2(-36, -84 + by), Vector2(-10, -82 + by), Vector2(-8, -46 + by), Vector2(-40, -42 + by)], mid)
	_poly(ci, [Vector2(36, -84 + by), Vector2(10, -82 + by), Vector2(8, -46 + by), Vector2(40, -42 + by)], dark)
	_poly(ci, [Vector2(-10, -82 + by), Vector2(10, -82 + by), Vector2(11, -40 + by), Vector2(0, -32 + by), Vector2(-11, -40 + by)], dark.lightened(0.08))
	ci.draw_line(Vector2(-40, -42 + by), Vector2(-8, -46 + by), NgeActionArt.with_a(gold, 0.8), 2.6)
	ci.draw_line(Vector2(40, -42 + by), Vector2(8, -46 + by), NgeActionArt.with_a(gold, 0.8), 2.6)
	ci.draw_line(Vector2(-11, -40 + by), Vector2(0, -32 + by), NgeActionArt.with_a(gold, 0.75), 2.4)
	ci.draw_line(Vector2(11, -40 + by), Vector2(0, -32 + by), NgeActionArt.with_a(gold, 0.75), 2.4)
	# torso
	var torso := PackedVector2Array([
		Vector2(-32, -122 + by), Vector2(32, -122 + by), Vector2(37, -96 + by),
		Vector2(25, -72 + by), Vector2(-25, -72 + by), Vector2(-37, -96 + by),
	])
	_poly(ci, [torso[0], torso[1], torso[2], torso[3], torso[4], torso[5]], mid)
	_poly(ci, [Vector2(-32, -122 + by), Vector2(-4, -122 + by), Vector2(-6, -72 + by), Vector2(-25, -72 + by), Vector2(-37, -96 + by)], lite)
	_poly(ci, [Vector2(32, -122 + by), Vector2(6, -122 + by), Vector2(7, -72 + by), Vector2(25, -72 + by), Vector2(37, -96 + by)], NgeActionArt.with_a(dark, 0.9))
	ci.draw_polyline(NgeActionArt.closed(torso), NgeActionArt.with_a(INK_DARK, 0.8), 2.6)
	for k in 4:
		var ly := -114.0 + float(k) * 9.0 + by
		ci.draw_line(Vector2(-26, ly), Vector2(26, ly), NgeActionArt.with_a(dark, 0.6), 1.8)
	# chest emblem + collar + belt
	ci.draw_circle(Vector2(0.0, -100 + by), 13.0, NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(Vector2(0.0, -100 + by), 9.0, NgeActionArt.with_a(base_col.darkened(0.6), 1.0))
	ci.draw_arc(Vector2(0.0, -100 + by), 9.0, 0.0, TAU, 18, NgeActionArt.with_a(gold, 0.85), 2.0)
	ci.draw_circle(Vector2(0.0, -100 + by), 3.6, NgeActionArt.with_a(pal["hp"].lightened(0.2), 0.95))
	ci.draw_polyline(PackedVector2Array([Vector2(-20, -122 + by), Vector2(0, -108 + by), Vector2(20, -122 + by)]), NgeActionArt.with_a(gold, 0.95), 3.4)
	ci.draw_rect(Rect2(-26.0, -82.0 + by, 52.0, 9.0), NgeActionArt.with_a(Color(0.1, 0.07, 0.11), 0.95))
	ci.draw_circle(Vector2(0.0, -77.5 + by), 6.0, NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(Vector2(0.0, -77.5 + by), 3.0, NgeActionArt.with_a(gold_dark, 1.0))
	# pauldrons with spikes
	_poly(ci, [Vector2(-30, -126 + by), Vector2(-56, -118 + by), Vector2(-63, -96 + by), Vector2(-40, -86 + by), Vector2(-24, -106 + by)], lite)
	_poly(ci, [Vector2(-44, -122 + by), Vector2(-58, -140 + by), Vector2(-50, -116 + by)], steel.darkened(0.3))
	_poly(ci, [Vector2(-56, -110 + by), Vector2(-74, -118 + by), Vector2(-58, -100 + by)], steel.darkened(0.25))
	ci.draw_polyline(PackedVector2Array([Vector2(-62, -97 + by), Vector2(-40, -86 + by)]), NgeActionArt.with_a(gold, 0.95), 3.0)
	_poly(ci, [Vector2(30, -126 + by), Vector2(56, -118 + by), Vector2(63, -96 + by), Vector2(40, -86 + by), Vector2(24, -106 + by)], mid)
	_poly(ci, [Vector2(44, -122 + by), Vector2(58, -140 + by), Vector2(50, -116 + by)], steel.darkened(0.3))
	_poly(ci, [Vector2(56, -110 + by), Vector2(74, -118 + by), Vector2(58, -100 + by)], steel.darkened(0.25))
	ci.draw_polyline(PackedVector2Array([Vector2(62, -97 + by), Vector2(40, -86 + by)]), NgeActionArt.with_a(gold, 0.95), 3.0)
	# left arm
	_limb(ci, Vector2(-40, -112 + by), Vector2(-50, -88 + by), mid, 11.0)
	_limb(ci, Vector2(-50, -88 + by), Vector2(-38, -74 + by), lite, 10.0)
	ci.draw_circle(Vector2(-38, -74 + by), 5.0, NgeActionArt.with_a(gold_dark, 1.0))
	# head + fierce face + horned helmet + pheasant feathers
	var hp := Vector2(0.0, -138.0 + by)
	ci.draw_rect(Rect2(-6.0, -128.0 + by, 12.0, 10.0), SKIN_SHADE)
	NgeActionArt.ellipse(ci, hp.x, hp.y, 13.0, 14.0, SKIN, 18)
	NgeActionArt.ellipse(ci, hp.x + 2.4, hp.y + 4.0, 8.0, 8.6, NgeActionArt.with_a(SKIN_SHADE, 0.5), 14)
	ci.draw_circle(hp + Vector2(-4.8, -0.4), 2.0, INK_DARK)
	ci.draw_circle(hp + Vector2(4.8, -0.4), 2.0, INK_DARK)
	ci.draw_circle(hp + Vector2(-5.4, -1.0), 0.7, Color(1, 1, 1, 0.9))
	ci.draw_circle(hp + Vector2(4.2, -1.0), 0.7, Color(1, 1, 1, 0.9))
	ci.draw_line(hp + Vector2(-8.4, -4.6), hp + Vector2(-2.0, -6.4), INK_DARK, 2.4)
	ci.draw_line(hp + Vector2(8.4, -4.6), hp + Vector2(2.0, -6.4), INK_DARK, 2.4)
	ci.draw_line(hp + Vector2(-3.0, 7.4), hp + Vector2(3.0, 7.4), NgeActionArt.with_a(Color(0.4, 0.15, 0.16), 0.95), 1.8)
	_poly(ci, [Vector2(-8, 6.4), Vector2(0, 13), Vector2(8, 6.4), Vector2(0, 8.4)], Color(0.1, 0.07, 0.09))
	# helmet
	NgeActionArt.ellipse(ci, hp.x, hp.y - 8.6, 16.0, 11.0, mid.darkened(0.2), 16)
	NgeActionArt.ellipse(ci, hp.x - 3.0, hp.y - 11.0, 8.0, 5.0, NgeActionArt.with_a(lite, 0.6), 12)
	ci.draw_rect(Rect2(-15.6, hp.y - 6.0, 31.2, 6.0), NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(Vector2(0.0, hp.y - 3.0), 3.6, NgeActionArt.with_a(pal["hp"].lightened(0.12), 1.0))
	ci.draw_circle(Vector2(0.0, hp.y - 3.0), 1.6, NgeActionArt.with_a(gold, 1.0))
	# horns
	_poly(ci, [Vector2(-14, hp.y - 8), Vector2(-28, hp.y - 28), Vector2(-18, hp.y - 26), Vector2(-8, hp.y - 13)], steel.darkened(0.2))
	_poly(ci, [Vector2(14, hp.y - 8), Vector2(28, hp.y - 28), Vector2(18, hp.y - 26), Vector2(8, hp.y - 13)], steel.darkened(0.2))
	ci.draw_line(Vector2(-22, hp.y - 22), Vector2(-20, hp.y - 16), NgeActionArt.with_a(gold, 0.85), 2.0)
	ci.draw_line(Vector2(22, hp.y - 22), Vector2(20, hp.y - 16), NgeActionArt.with_a(gold, 0.85), 2.0)
	# pheasant feathers (雉翎) — long sweeping plumes
	var fsw := sin(t * 3.0) * 6.0
	for sgn in [-1.0, 1.0]:
		var prev := Vector2(sgn * 6.0, hp.y - 16.0)
		var fpts: Array = [prev]
		for seg in 4:
			var nxt := prev + Vector2(sgn * (11.0 + float(seg) * 2.5), -13.0 - float(seg) * 2.0) + Vector2(fsw * 0.18 * float(seg + 1), 0.0)
			if seg >= 2:
				nxt.y += 6.0 * float(seg - 1)
			fpts.append(nxt)
			prev = nxt
		for si in range(1, fpts.size()):
			var cseg: Color = gold if si % 2 == 1 else pal["cape"]
			ci.draw_line(fpts[si - 1], fpts[si], NgeActionArt.with_a(cseg, 0.92), 4.2 - float(si) * 0.4)
		ci.draw_circle(fpts[fpts.size() - 1], 4.0, NgeActionArt.with_a(gold, 0.9))
	# right arm + halberd (长戟)
	var hand := Vector2(38.0, -92.0 + by)
	_limb(ci, Vector2(42, -112 + by), Vector2(50, -98 + by), lite, 11.0)
	_limb(ci, Vector2(50, -98 + by), hand, mid, 10.0)
	ci.draw_circle(hand, 5.4, NgeActionArt.with_a(gold_dark, 1.0))
	var shaft_bottom := Vector2(6.0, -20.0 + by)
	var shaft_top := Vector2(72.0, -172.0 + by)
	var hb := NgeActionArt.with_a(INK_DARK, 1.0)
	ci.draw_line(shaft_bottom, shaft_top, hb, 7.4)
	ci.draw_line(shaft_bottom, shaft_top, steel, 3.6)
	ci.draw_line(shaft_bottom + Vector2(1.2, 0.0), shaft_top - Vector2(2.0, 5.0), Color(1, 1, 1, 0.5), 1.2)
	ci.draw_circle(shaft_top, 6.0, NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(shaft_top, 3.2, NgeActionArt.with_a(gold_dark, 1.0))
	# crescent halberd blade + spear tip
	var hdir := (shaft_top - shaft_bottom).normalized()
	var hperp := Vector2(-hdir.y, hdir.x)
	var tip := shaft_top + hdir * 30.0
	_poly(ci, [shaft_top + hdir * 4.0 + hperp * 4.0, tip, shaft_top + hdir * 4.0 - hperp * 4.0], STEEL_HI)
	ci.draw_arc(shaft_top + hdir * 12.0 + hperp * 2.0, 22.0, hdir.angle() - 1.3, hdir.angle() + 0.5, 12, steel, 5.0)
	ci.draw_arc(shaft_top + hdir * 12.0 + hperp * 2.0, 22.0, hdir.angle() - 1.3, hdir.angle() + 0.5, 12, NgeActionArt.with_a(Color(1, 1, 1), 0.5), 1.6)
	# red tassel
	for k in 4:
		var tp := shaft_top - hdir * (6.0 + float(k) * 5.0) - hperp * (4.0 + sin(t * 6.0 + float(k)) * 4.0)
		ci.draw_line(shaft_top - hdir * 4.0, tp, NgeActionArt.with_a(pal["cape"], 0.85), 3.0)
	# phase aura arcs + charge telegraph
	if phase >= 1:
		for k in 2:
			var aa := t * (1.2 + 0.4 * float(phase)) + float(k) * PI
			ci.draw_arc(Vector2(0.0, -70.0), 78.0 + float(phase) * 6.0, aa, aa + 0.9, 14, NgeActionArt.with_a(gold, 0.55), 4.0)
			ci.draw_arc(Vector2(0.0, -70.0), 86.0 + float(phase) * 6.0, aa + PI, aa + PI + 0.6, 12, NgeActionArt.with_a(pal["arrow"], 0.55), 3.0)
	if state == "charge":
		ci.draw_arc(Vector2(0.0, -60.0), 72.0, 0.0, TAU, 30, NgeActionArt.with_a(pal["hp"], 0.7), 4.0)
		ci.draw_arc(Vector2(0.0, -60.0), 84.0 + sin(t * 14.0) * 3.0, 0.0, TAU, 30, NgeActionArt.with_a(pal["hp"], 0.32), 2.4)

static func _draw_boss_leg(ci: CanvasItem, knee: Vector2, dark: Color, mid: Color, gold_dark: Color) -> void:
	var x := knee.x
	_quad(ci, Vector2(x - 12.0, knee.y), Vector2(x + 12.0, knee.y), Vector2(x + 14.0, -10.0), Vector2(x - 11.0, -10.0), dark)
	_quad(ci, Vector2(x - 9.0, knee.y + 4.0), Vector2(x - 2.0, knee.y + 4.0), Vector2(x - 1.0, -14.0), Vector2(x - 8.0, -14.0), mid)
	ci.draw_line(Vector2(x - 10.0, knee.y + 16.0), Vector2(x + 12.0, knee.y + 16.0), NgeActionArt.with_a(gold_dark, 0.85), 2.2)
	ci.draw_line(Vector2(x - 11.0, knee.y + 30.0), Vector2(x + 13.0, knee.y + 30.0), NgeActionArt.with_a(gold_dark, 0.65), 1.8)
	NgeActionArt.ellipse(ci, x, knee.y + 1.0, 13.0, 8.0, gold_dark, 12)
	_poly(ci, [Vector2(x - 12.0, -10.0), Vector2(x + 15.0, -10.0), Vector2(x + 18.0, 2.0), Vector2(x - 15.0, 3.0), Vector2(x - 22.0, -2.0)], Color(0.08, 0.07, 0.1))

# ---------------------------------------------------------------- 张飞

static func draw_zhangfei(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var gold: Color = pal["gold"]
	var steel: Color = pal["spear"]
	var iron := Color(0.13, 0.14, 0.19)
	var iron_hi := Color(0.32, 0.34, 0.42)
	var cape := Color(0.36, 0.1, 0.12)
	var by := sin(t * 2.4) * 1.8
	var strike := clampf(float(st.get("strike", 0.0)), 0.0, 1.0)
	var shadow_col: Color = pal["shadow"]
	_shadow(ci, 38.0, 12.0, shadow_col, 0.55)
	# red cape
	var fl := sin(t * 3.8) * 5.0
	_poly(ci, [Vector2(-18, -106 + by), Vector2(-48 + fl, -88 + by), Vector2(-66 + fl * 1.3, -28 + by), Vector2(-26, -44 + by)], cape.darkened(0.35))
	_poly(ci, [Vector2(-66 + fl * 1.3, -28 + by), Vector2(-58 + fl * 1.7, 18), Vector2(-22, 6), Vector2(-26, -44 + by)], cape)
	ci.draw_polyline(PackedVector2Array([Vector2(-66 + fl * 1.3, -28 + by), Vector2(-58 + fl * 1.7, 18), Vector2(-22, 6)]), NgeActionArt.with_a(gold, 0.55), 2.4)
	# legs
	_quad(ci, Vector2(-18, -66), Vector2(-4, -66), Vector2(-5, -10), Vector2(-20, -10), iron)
	_quad(ci, Vector2(18, -66), Vector2(4, -66), Vector2(5, -10), Vector2(20, -10), iron.darkened(0.15))
	_quad(ci, Vector2(-19, -62), Vector2(-14, -62), Vector2(-15, -14), Vector2(-21, -14), iron_hi)
	ci.draw_line(Vector2(-20, -40), Vector2(-4, -40), NgeActionArt.with_a(gold, 0.65), 2.2)
	ci.draw_line(Vector2(20, -40), Vector2(4, -40), NgeActionArt.with_a(gold, 0.65), 2.2)
	NgeActionArt.ellipse(ci, -13.0, -64.0, 9.0, 6.0, gold.darkened(0.3), 12)
	NgeActionArt.ellipse(ci, 13.0, -64.0, 9.0, 6.0, gold.darkened(0.3), 12)
	# boots
	_poly(ci, [Vector2(-22, -10), Vector2(-4, -10), Vector2(-3, 0), Vector2(-26, 2), Vector2(-32, -2)], Color(0.06, 0.06, 0.08))
	_poly(ci, [Vector2(4, -10), Vector2(22, -10), Vector2(26, 2), Vector2(3, 0), Vector2(0, -4)], Color(0.06, 0.06, 0.08))
	# armor skirt
	_poly(ci, [Vector2(-28, -86 + by), Vector2(-8, -84 + by), Vector2(-8, -52 + by), Vector2(-32, -48 + by)], iron.lightened(0.06))
	_poly(ci, [Vector2(28, -86 + by), Vector2(8, -84 + by), Vector2(8, -52 + by), Vector2(32, -48 + by)], iron)
	_poly(ci, [Vector2(-8, -84 + by), Vector2(8, -84 + by), Vector2(9, -46 + by), Vector2(0, -38 + by), Vector2(-9, -46 + by)], cape.darkened(0.15))
	ci.draw_line(Vector2(-32, -48 + by), Vector2(-8, -52 + by), NgeActionArt.with_a(gold, 0.75), 2.6)
	ci.draw_line(Vector2(32, -48 + by), Vector2(8, -52 + by), NgeActionArt.with_a(gold, 0.75), 2.6)
	# massive torso
	var torso := PackedVector2Array([
		Vector2(-28, -124 + by), Vector2(28, -124 + by), Vector2(32, -104 + by),
		Vector2(24, -80 + by), Vector2(-24, -80 + by), Vector2(-32, -104 + by),
	])
	_poly(ci, [torso[0], torso[1], torso[2], torso[3], torso[4], torso[5]], iron.lightened(0.05))
	_poly(ci, [Vector2(-28, -124 + by), Vector2(-4, -124 + by), Vector2(-6, -80 + by), Vector2(-24, -80 + by), Vector2(-32, -104 + by)], iron_hi)
	_poly(ci, [Vector2(28, -124 + by), Vector2(6, -124 + by), Vector2(7, -80 + by), Vector2(24, -80 + by), Vector2(32, -104 + by)], iron.darkened(0.2))
	ci.draw_polyline(NgeActionArt.closed(torso), NgeActionArt.with_a(INK_DARK, 0.85), 2.6)
	for k in 3:
		ci.draw_line(Vector2(-22, -116.0 + float(k) * 10.0 + by), Vector2(22, -116.0 + float(k) * 10.0 + by), NgeActionArt.with_a(iron.darkened(0.4), 0.7), 2.0)
	ci.draw_circle(Vector2(0.0, -102 + by), 11.0, NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(Vector2(0.0, -102 + by), 7.0, NgeActionArt.with_a(gold.darkened(0.45), 1.0))
	ci.draw_polyline(PackedVector2Array([Vector2(-16, -124 + by), Vector2(0, -112 + by), Vector2(16, -124 + by)]), NgeActionArt.with_a(gold, 0.9), 3.0)
	ci.draw_rect(Rect2(-24.0, -90.0 + by, 48.0, 8.0), Color(0.07, 0.06, 0.08))
	ci.draw_circle(Vector2(0.0, -86 + by), 5.0, NgeActionArt.with_a(gold, 1.0))
	# huge pauldrons
	_poly(ci, [Vector2(-26, -126 + by), Vector2(-50, -118 + by), Vector2(-56, -98 + by), Vector2(-36, -88 + by), Vector2(-20, -106 + by)], iron_hi.darkened(0.1))
	_poly(ci, [Vector2(26, -126 + by), Vector2(50, -118 + by), Vector2(56, -98 + by), Vector2(36, -88 + by), Vector2(20, -106 + by)], iron.lightened(0.04))
	ci.draw_polyline(PackedVector2Array([Vector2(-55, -99 + by), Vector2(-36, -88 + by)]), NgeActionArt.with_a(gold, 0.85), 2.8)
	ci.draw_polyline(PackedVector2Array([Vector2(55, -99 + by), Vector2(36, -88 + by)]), NgeActionArt.with_a(gold, 0.85), 2.8)
	# arms
	_limb(ci, Vector2(-34, -112 + by), Vector2(-42, -92 + by), iron.lightened(0.08), 10.0)
	_limb(ci, Vector2(-42, -92 + by), Vector2(-28, -78 + by), iron_hi, 9.0)
	_limb(ci, Vector2(34, -112 + by), Vector2(46, -98 + by), iron.lightened(0.08), 10.0)
	var hand := Vector2(48.0, -94.0 + by) + Vector2(-6.0, -8.0) * strike
	_limb(ci, Vector2(46, -98 + by), hand, iron_hi, 9.0)
	# 丈八蛇矛 (serpent spear): wavy blade on a long shaft
	var sb := Vector2(-30.0, -26.0 + by)
	var st_tip := Vector2(58.0, -176.0 + by) + Vector2(-18.0, 22.0) * strike
	var sdir := (st_tip - sb).normalized()
	var sperp := Vector2(-sdir.y, sdir.x)
	ci.draw_line(sb, st_tip, INK_DARK, 7.0)
	ci.draw_line(sb, st_tip, steel.darkened(0.15), 3.4)
	ci.draw_line(sb + sperp * 1.2, st_tip - sdir * 8.0 + sperp * 1.2, Color(1, 1, 1, 0.5), 1.2)
	# serpentine blade (3 bends)
	var snake := PackedVector2Array([st_tip])
	for k in 4:
		var p: Vector2 = st_tip + sdir * (10.0 + float(k) * 10.0) + sperp * (sin(float(k) * 2.4 + 0.6) * 7.0)
		snake.append(p)
	ci.draw_polyline(snake, NgeActionArt.with_a(INK_DARK, 0.9), 8.0)
	ci.draw_polyline(snake, NgeActionArt.with_a(STEEL_HI, 1.0), 4.4)
	ci.draw_polyline(snake, Color(1, 1, 1, 0.8), 1.6)
	ci.draw_circle(st_tip, 6.0, NgeActionArt.with_a(gold, 1.0))
	ci.draw_circle(st_tip, 3.0, NgeActionArt.with_a(gold.darkened(0.4), 1.0))
	for k in 4:
		var tp: Vector2 = st_tip - sdir * (8.0 + float(k) * 4.5) - sperp * (4.0 + sin(t * 6.0 + float(k)) * 4.0)
		ci.draw_line(st_tip - sdir * 4.0, tp, NgeActionArt.with_a(cape.lightened(0.15), 0.9), 3.0)
	var tip_glow := 0.5 + 0.5 * sin(t * 8.0)
	_glow(ci, snake[snake.size() - 1], 14.0 + tip_glow * 4.0, pal["sword"])
	# head: 燕颔虎须 + fierce face + headband
	var hp := Vector2(0.0, -140.0 + by)
	ci.draw_rect(Rect2(-7.0, -131.0 + by, 14.0, 9.0), SKIN_SHADE)
	NgeActionArt.ellipse(ci, hp.x, hp.y, 15.0, 16.0, SKIN, 18)
	NgeActionArt.ellipse(ci, hp.x + 2.0, hp.y + 4.0, 9.0, 9.0, NgeActionArt.with_a(SKIN_SHADE, 0.5), 14)
	# bushy brows + wide eyes
	ci.draw_line(hp + Vector2(-10, -5), hp + Vector2(-2.5, -8.4), INK_DARK, 3.6)
	ci.draw_line(hp + Vector2(10, -5), hp + Vector2(2.5, -8.4), INK_DARK, 3.6)
	ci.draw_circle(hp + Vector2(-5.6, -1.4), 2.8, Color(0.97, 0.95, 0.9))
	ci.draw_circle(hp + Vector2(5.6, -1.4), 2.8, Color(0.97, 0.95, 0.9))
	ci.draw_circle(hp + Vector2(-5.2, -1.2), 1.5, INK_DARK)
	ci.draw_circle(hp + Vector2(5.2, -1.2), 1.5, INK_DARK)
	# roaring mouth
	NgeActionArt.ellipse(ci, hp.x, hp.y + 8.4, 5.4, 3.8, Color(0.2, 0.06, 0.07), 12)
	ci.draw_line(hp + Vector2(-4.4, 7.2), hp + Vector2(4.4, 7.2), Color(0.95, 0.92, 0.85, 0.9), 1.6)
	# wild black beard (fan of spikes) + sideburns
	for k in 9:
		var bx := -15.0 + float(k) * 3.75
		var blen := 14.0 + 8.0 * sin(float(k) * 0.7 + 1.0) + 3.0 * sin(t * 3.0 + float(k))
		_poly(ci, [Vector2(bx - 3.6, hp.y + 4.5), Vector2(bx + 3.6, hp.y + 4.5), Vector2(bx + sin(float(k) * 1.1) * 4.0, hp.y + 10.0 + blen)], Color(0.05, 0.045, 0.055))
	ci.draw_line(hp + Vector2(-13, 2), hp + Vector2(-20, 12), Color(0.05, 0.045, 0.055), 4.0)
	ci.draw_line(hp + Vector2(13, 2), hp + Vector2(20, 12), Color(0.05, 0.045, 0.055), 4.0)
	# headband + topknot + iron brow
	NgeActionArt.ellipse(ci, hp.x, hp.y - 10.5, 15.5, 8.0, Color(0.07, 0.07, 0.09), 16)
	ci.draw_rect(Rect2(-15.0, hp.y - 8.0, 30.0, 5.6), NgeActionArt.with_a(cape.lightened(0.1), 1.0))
	ci.draw_rect(Rect2(-15.0, hp.y - 8.0, 30.0, 1.6), NgeActionArt.with_a(gold, 0.85))
	ci.draw_circle(Vector2(0.0, hp.y - 9.0), 4.4, NgeActionArt.with_a(gold, 1.0))
	_poly(ci, [Vector2(-5, hp.y - 16), Vector2(0, hp.y - 28), Vector2(5, hp.y - 16)], Color(0.07, 0.07, 0.09))
	ci.draw_line(Vector2(0, hp.y - 26), Vector2(sin(t * 4.0) * 5.0, hp.y - 40), NgeActionArt.with_a(cape, 0.95), 4.0)
	if strike > 0.05:
		ci.draw_arc(hand + sdir * 26.0, 60.0, sdir.angle() - 0.8, sdir.angle() + 0.8, 18, NgeActionArt.with_a(pal["sword"], 0.45 * strike), 7.0)

# ---------------------------------------------------------------- 糜夫人 NPC

static func draw_npc(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, marker: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var picked := bool(marker.get("picked", false))
	var a := 0.42 if picked else 1.0
	var baby_col: Color = pal["baby"]
	var robe := Color(0.78, 0.84, 0.94)
	var robe_dark := Color(0.46, 0.54, 0.74)
	var robe_hi := Color(0.94, 0.96, 1.0)
	var sash := Color(0.72, 0.26, 0.3)
	var skin := Color(0.97, 0.86, 0.78)
	var hair := Color(0.08, 0.07, 0.1)
	var by := sin(t * 1.8) * 1.2
	_shadow(ci, 22.0, 6.5, pal["shadow"], 0.45 * a)
	if not picked:
		var pulse := 0.5 + 0.5 * sin(t * 2.8)
		_glow(ci, Vector2(0.0, -56.0), 40.0 + pulse * 6.0, baby_col)
		ci.draw_arc(Vector2(0.0, 0.0), 30.0 + pulse * 4.0, 0.0, TAU, 24, NgeActionArt.with_a(baby_col, 0.35 * (1.0 - pulse * 0.4)), 1.8)
	# long hanfu skirt with layered folds
	_poly(ci, [Vector2(-17, -50 + by), Vector2(17, -50 + by), Vector2(32, 2), Vector2(-32, 2)], NgeActionArt.with_a(robe_dark, a))
	_poly(ci, [Vector2(-13, -50 + by), Vector2(13, -50 + by), Vector2(24, 2), Vector2(-20, 2)], NgeActionArt.with_a(robe, a))
	_poly(ci, [Vector2(-8, -50 + by), Vector2(4, -50 + by), Vector2(8, 2), Vector2(-6, 2)], NgeActionArt.with_a(robe_hi, 0.75 * a))
	for k in 4:
		var fx := -20.0 + float(k) * 13.0
		ci.draw_line(Vector2(fx * 0.6, -46 + by), Vector2(fx, 1.0), NgeActionArt.with_a(robe_dark, 0.55 * a), 1.6)
	ci.draw_line(Vector2(-31, 1.0), Vector2(31, 1.0), NgeActionArt.with_a(pal["gold"], 0.6 * a), 2.0)
	# upper robe + wide sleeves
	_poly(ci, [Vector2(-15, -86 + by), Vector2(15, -86 + by), Vector2(18, -64 + by), Vector2(14, -46 + by), Vector2(-14, -46 + by), Vector2(-18, -64 + by)], NgeActionArt.with_a(robe, a))
	_poly(ci, [Vector2(-15, -86 + by), Vector2(-2, -86 + by), Vector2(-4, -46 + by), Vector2(-14, -46 + by)], NgeActionArt.with_a(robe_hi, 0.8 * a))
	# crossed collar (交领)
	ci.draw_polyline(PackedVector2Array([Vector2(-9, -86 + by), Vector2(2, -68 + by), Vector2(9, -86 + by)]), NgeActionArt.with_a(robe_dark, 0.95 * a), 3.0)
	ci.draw_polyline(PackedVector2Array([Vector2(-9, -86 + by), Vector2(2, -68 + by), Vector2(9, -86 + by)]), NgeActionArt.with_a(pal["gold"], 0.6 * a), 1.2)
	# sash + hanging ribbon
	ci.draw_rect(Rect2(-15.0, -62.0 + by, 30.0, 7.0), NgeActionArt.with_a(sash, a))
	ci.draw_circle(Vector2(0.0, -58.5 + by), 3.2, NgeActionArt.with_a(pal["gold"], a))
	_poly(ci, [Vector2(-3, -56 + by), Vector2(3, -56 + by), Vector2(5 + sin(t * 2.4) * 2.0, -22), Vector2(-1, -24)], NgeActionArt.with_a(sash.lightened(0.1), 0.9 * a))
	# sleeves
	_poly(ci, [Vector2(-16, -84 + by), Vector2(-34, -72 + by), Vector2(-38, -42 + by), Vector2(-26, -34 + by), Vector2(-14, -54 + by)], NgeActionArt.with_a(robe_dark, 0.95 * a))
	_poly(ci, [Vector2(-17, -82 + by), Vector2(-30, -72 + by), Vector2(-32, -48 + by), Vector2(-22, -54 + by)], NgeActionArt.with_a(robe_hi, 0.6 * a))
	_poly(ci, [Vector2(16, -84 + by), Vector2(34, -72 + by), Vector2(38, -44 + by), Vector2(26, -36 + by), Vector2(14, -56 + by)], NgeActionArt.with_a(robe, 0.95 * a))
	# hands tucked in sleeves + baby bundle hint (when not picked)
	if not picked:
		NgeActionArt.ellipse(ci, 25.0, -48.0 + by, 10.0, 10.0, NgeActionArt.with_a(baby_col, 0.95), 14)
		ci.draw_arc(Vector2(25.0, -48.0 + by), 10.0, PI * 0.2, PI * 1.2, 10, NgeActionArt.with_a(sash, 0.9), 2.4)
		ci.draw_circle(Vector2(24.0, -50.0 + by), 4.4, NgeActionArt.with_a(Color(0.96, 0.86, 0.74), 0.95))
	# head + hair bun + hairpin + veil
	var hp := Vector2(0.0, -96.0 + by)
	NgeActionArt.ellipse(ci, hp.x, hp.y, 9.6, 10.8, NgeActionArt.with_a(skin, a), 16)
	NgeActionArt.ellipse(ci, hp.x, hp.y - 3.0, 11.0, 9.0, NgeActionArt.with_a(hair, a), 16)
	ci.draw_line(hp + Vector2(-4.0, -0.2), hp + Vector2(-2.4, -1.2), NgeActionArt.with_a(INK_DARK, a), 1.4)
	ci.draw_line(hp + Vector2(4.0, -0.2), hp + Vector2(2.4, -1.2), NgeActionArt.with_a(INK_DARK, a), 1.4)
	ci.draw_line(hp + Vector2(-2.0, 5.2), hp + Vector2(2.0, 5.2), NgeActionArt.with_a(Color(0.72, 0.3, 0.32), 0.9 * a), 1.5)
	ci.draw_circle(hp + Vector2(0.0, -9.0), 5.6, NgeActionArt.with_a(hair, a))
	ci.draw_line(Vector2(-1.0, hp.y - 12), Vector2(-9.0, hp.y - 19), NgeActionArt.with_a(pal["gold"], 0.95 * a), 2.2)
	ci.draw_circle(Vector2(-9.0, hp.y - 19), 2.2, NgeActionArt.with_a(pal["gold"], 0.95 * a))
	ci.draw_line(Vector2(-11, hp.y - 5), Vector2(-16, hp.y + 10), NgeActionArt.with_a(hair, 0.9 * a), 4.0)
	ci.draw_line(Vector2(11, hp.y - 5), Vector2(16, hp.y + 10), NgeActionArt.with_a(hair, 0.9 * a), 4.0)
	if not picked:
		for k in 3:
			var mt := fposmod(t * 0.4 + float(k) * 0.33, 1.0)
			ci.draw_circle(Vector2(sin(t * 1.6 + float(k) * 2.2) * 22.0, -70.0 - mt * 48.0), 1.8 * (1.0 - mt * 0.5), NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.8))
	else:
		for k in 2:
			var mt2 := fposmod(t * 0.3 + float(k) * 0.5, 1.0)
			ci.draw_circle(Vector2(sin(t * 1.2 + float(k)) * 10.0, -40.0 - mt2 * 46.0), 1.4, NgeActionArt.with_a(baby_col, (1.0 - mt2) * 0.45))

# ---------------------------------------------------------------- pickups

static func draw_pickup(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, pickup: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var ptype := str(pickup.get("type", ""))
	var bob := sin(t * 3.6 + float(pickup.get("x", 0.0)) * 0.01) * 4.0
	if ptype == "baby":
		var baby_col: Color = pal["baby"]
		var gold: Color = pal["gold"]
		# light pillar (stacked translucent quads) + ground ripples
		_poly(ci, [Vector2(-22, 2), Vector2(22, 2), Vector2(12, -150), Vector2(-12, -150)], NgeActionArt.with_a(baby_col, 0.065))
		_poly(ci, [Vector2(-13, 2), Vector2(13, 2), Vector2(7, -130), Vector2(-7, -130)], NgeActionArt.with_a(baby_col, 0.10))
		_poly(ci, [Vector2(-6, 2), Vector2(6, 2), Vector2(3, -110), Vector2(-3, -110)], NgeActionArt.with_a(Color(1, 0.98, 0.88), 0.16))
		for k in 2:
			var rt := fposmod(t * 0.55 + float(k) * 0.5, 1.0)
			ci.draw_arc(Vector2(0.0, 0.0), 18.0 + rt * 40.0, 0.0, TAU, 24, NgeActionArt.with_a(baby_col, (1.0 - rt) * 0.6), 2.4)
		var c := Vector2(0.0, -34.0 + bob)
		_glow(ci, c, 32.0, baby_col)
		NgeActionArt.ellipse(ci, c.x, c.y, 16.0, 18.0, baby_col, 18)
		NgeActionArt.ellipse(ci, c.x - 3.0, c.y - 2.0, 10.0, 12.5, Color(1.0, 0.97, 0.9, 0.9), 16)
		ci.draw_line(c + Vector2(-15, -2), c + Vector2(15, -2), NgeActionArt.with_a(pal["cape"], 0.95), 3.6)
		ci.draw_line(c + Vector2(-13, 4), c + Vector2(13, 4), NgeActionArt.with_a(gold, 0.8), 2.0)
		NgeActionArt.ellipse(ci, c.x, c.y - 10.0, 7.6, 7.8, Color(0.96, 0.86, 0.74), 14)
		ci.draw_circle(c + Vector2(-2.6, -10.0), 1.1, INK_DARK)
		ci.draw_circle(c + Vector2(2.6, -10.0), 1.1, INK_DARK)
		ci.draw_arc(c + Vector2(0, -8.4), 2.2, 0.2, PI - 0.2, 6, Color(0.5, 0.25, 0.22, 0.9), 1.0)
		for k in 4:
			var mt := fposmod(t * 0.7 + float(k) * 0.25, 1.0)
			ci.draw_circle(Vector2(sin(t * 2.0 + float(k) * 1.9) * 24.0, -10.0 - mt * 90.0), 1.8 * (1.0 - mt * 0.4), NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.85))
	else:
		var sword_col: Color = pal["sword"]
		var gold2: Color = pal["gold"]
		_poly(ci, [Vector2(-22, 2), Vector2(22, 2), Vector2(12, -170), Vector2(-12, -170)], NgeActionArt.with_a(sword_col, 0.06))
		_poly(ci, [Vector2(-13, 2), Vector2(13, 2), Vector2(7, -150), Vector2(-7, -150)], NgeActionArt.with_a(sword_col, 0.11))
		_poly(ci, [Vector2(-6, 2), Vector2(6, 2), Vector2(3, -130), Vector2(-3, -130)], NgeActionArt.with_a(Color(0.86, 0.98, 1.0), 0.18))
		for k in 2:
			var rt2 := fposmod(t * 0.6 + float(k) * 0.5, 1.0)
			ci.draw_arc(Vector2(0.0, 0.0), 20.0 + rt2 * 44.0, 0.0, TAU, 24, NgeActionArt.with_a(sword_col, (1.0 - rt2) * 0.65), 2.4)
		var c2 := Vector2(0.0, -44.0 + bob)
		_glow(ci, c2, 38.0, sword_col)
		var ang := sin(t * 1.6) * 0.18 - 0.32
		var d := Vector2(sin(ang), -cos(ang))
		var p := Vector2(-d.y, d.x)
		# floating blade (tip up)
		var hilt := c2 + d * 22.0
		var tip := c2 - d * 44.0
		ci.draw_line(hilt - d * 22.0, hilt, NgeActionArt.with_a(INK_DARK, 0.9), 5.0)
		_poly(ci, [hilt + p * 5.0, hilt + d * 2.0 + p * 6.6, tip, hilt + d * 2.0 - p * 6.6, hilt - p * 5.0], NgeActionArt.with_a(sword_col.lightened(0.4), 1.0))
		ci.draw_line(hilt, tip, Color(1, 1, 1, 0.9), 1.8)
		ci.draw_line(hilt + p * 4.0 - d * 12.0, hilt - p * 4.0 - d * 12.0, NgeActionArt.with_a(gold2, 1.0), 4.0)
		ci.draw_line(hilt, hilt - d * 22.0, NgeActionArt.with_a(gold2.darkened(0.2), 1.0), 4.0)
		ci.draw_circle(hilt - d * 24.0, 3.6, NgeActionArt.with_a(gold2, 1.0))
		# orbiting sword-light blades
		for k in 3:
			var oa := t * 1.5 + float(k) * TAU / 3.0
			var op := c2 + Vector2(cos(oa) * 30.0, sin(oa) * 15.0)
			var od := Vector2(cos(oa + 1.2), sin(oa + 1.2) * 0.6)
			ci.draw_line(op - od * 12.0, op + od * 12.0, NgeActionArt.with_a(sword_col, 0.7), 2.4)
			ci.draw_circle(op + od * 12.0, 2.0, Color(0.95, 1.0, 1.0, 0.9))
		for k in 5:
			var mt2 := fposmod(t * 0.8 + float(k) * 0.2, 1.0)
			ci.draw_circle(Vector2(sin(t * 2.4 + float(k) * 1.7) * 26.0, -8.0 - mt2 * 100.0), 1.8 * (1.0 - mt2 * 0.4), NgeActionArt.with_a(sword_col, (1.0 - mt2) * 0.85))

# ---------------------------------------------------------------- projectiles

static func draw_projectile(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, proj: Dictionary) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var boss_arrow := str(proj.get("kind", "arrow")) == "boss_arrow"
	var col: Color = pal["boss"].lightened(0.3) if boss_arrow else pal["arrow"]
	var v := Vector2(float(proj.get("vx", 0.0)), -float(proj.get("vy", 0.0)))
	if v.length() < 0.01:
		v = Vector2(0.0, 1.0)
	v = v.normalized()
	var perp := Vector2(-v.y, v.x)
	var sc := s * (1.25 if boss_arrow else 1.0)
	var p := pos
	# motion trail (3 tapering lines behind)
	for k in 3:
		var back := p - v * (18.0 + float(k) * 14.0) * sc
		ci.draw_line(back, p - v * 8.0 * sc, NgeActionArt.with_a(col, 0.45 - float(k) * 0.13), (3.6 - float(k) * 0.9) * sc)
	if boss_arrow:
		ci.draw_circle(p, 16.0 * sc, NgeActionArt.with_a(col, 0.22 + 0.08 * sin(t * 10.0)))
		ci.draw_circle(p, 8.0 * sc, NgeActionArt.with_a(col.lightened(0.3), 0.38))
	# shaft
	ci.draw_line(p - v * 22.0 * sc, p + v * 6.0 * sc, NgeActionArt.with_a(INK_DARK, 0.9), 4.2 * sc)
	ci.draw_line(p - v * 22.0 * sc, p + v * 6.0 * sc, NgeActionArt.with_a(col.lightened(0.15), 0.95), 2.2 * sc)
	# arrowhead
	var tip := p + v * 14.0 * sc
	_poly(ci, [tip, p + v * 2.0 * sc + perp * 5.4 * sc, p + v * 6.0 * sc, p + v * 2.0 * sc - perp * 5.4 * sc], Color(1.0, 0.97, 0.9, 0.98))
	ci.draw_line(tip, p + v * 4.0 * sc, NgeActionArt.with_a(col, 0.9), 1.4 * sc)
	# fletching
	_poly(ci, [p - v * 20.0 * sc, p - v * 28.0 * sc + perp * 5.0 * sc, p - v * 13.0 * sc + perp * 2.0 * sc], NgeActionArt.with_a(col, 0.9))
	_poly(ci, [p - v * 20.0 * sc, p - v * 28.0 * sc - perp * 5.0 * sc, p - v * 13.0 * sc - perp * 2.0 * sc], NgeActionArt.with_a(col.darkened(0.15), 0.9))

# ---------------------------------------------------------------- 赤月 / 曹军战旗 marker for bridge

static func draw_wave_emblem(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, text_col: Color) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	ci.draw_arc(Vector2.ZERO, 12.0, 0.0, TAU, 18, NgeActionArt.with_a(text_col, 0.5), 2.0)
	ci.draw_line(Vector2(-7, 0), Vector2(7, 0), NgeActionArt.with_a(text_col, 0.7), 2.0)
	ci.draw_line(Vector2(0, -7), Vector2(0, 7), NgeActionArt.with_a(text_col, 0.7), 2.0)
