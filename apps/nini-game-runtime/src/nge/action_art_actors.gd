class_name NgeActionActors
extends RefCounted
## Procedural bright anime cel-shaded character painters for the 长坂坡 · 单骑救主
## action pack (T1359).
##
## Every actor is composed from layered 2D polygons / lines / arcs in a local
## frame (origin = ground contact, y negative up) so the depth scale from
## NgeActionArt can be applied by `NgeActionArt.local_xform`. No textures, no
## external assets, no gameplay logic, no copyrighted character designs: all
## faces / hair / armor are original geometric anime constructions with big
## eyes, hair strands, two-tone cel shading and a thick deep-indigo outline.

const OUTLINE := Color("#1B1550")
const SKIN := Color("#FFE9D2")
const SKIN_SHADE := Color("#F7C0A4")
const LINE := Color("#14205A")
const STEEL_HI := Color("#F6FAFF")

# ---------------------------------------------------------------- small helpers

static func _pal(env: Dictionary) -> Dictionary:
	return env["pal"]

static func _clock(env: Dictionary) -> float:
	return float(env.get("clock", 0.0))

static func _outline(env: Dictionary) -> Color:
	return _pal(env).get("outline", OUTLINE)

static func _shadow(ci: CanvasItem, rx: float, ry: float, col: Color, a: float = 0.36) -> void:
	NgeActionArt.ellipse(ci, 0.0, 1.0, rx, ry, NgeActionArt.with_a(col, a), 18)

static func _dark(c: Color, k: float = 0.35) -> Color:
	return c.darkened(k)

static func _light(c: Color, k: float = 0.22) -> Color:
	return c.lightened(k)

static func _poly(ci: CanvasItem, pts: Array, col: Color) -> void:
	ci.draw_colored_polygon(PackedVector2Array(pts), col)

static func _line(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, w: float = 3.0, antialiased: bool = true) -> void:
	ci.draw_line(a, b, col, w, antialiased)

static func _limb(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, w: float, outline: Color = OUTLINE) -> void:
	ci.draw_line(a, b, outline, w + 3.6, true)
	ci.draw_line(a, b, col, w, true)

## Cel-shaded polygon with outline (see NgeActionArt.cel_shape).
static func _cel(ci: CanvasItem, pts: Array, fill: Color, outline: Color, ow: float = 2.2, shade: Color = Color(0, 0, 0, 0), shade_pts: Array = [], hi: Color = Color(0, 0, 0, 0), hi_pts: Array = []) -> void:
	var sp := PackedVector2Array()
	for p in shade_pts:
		sp.append(p)
	var hp := PackedVector2Array()
	for p in hi_pts:
		hp.append(p)
	NgeActionArt.cel_shape(ci, PackedVector2Array(pts), fill, outline, ow, shade, sp, hi, hp)

static func _glow(ci: CanvasItem, c: Vector2, r: float, col: Color) -> void:
	ci.draw_circle(c, r, NgeActionArt.with_a(col, 0.12))
	ci.draw_circle(c, r * 0.68, NgeActionArt.with_a(col, 0.20))
	ci.draw_circle(c, r * 0.4, NgeActionArt.with_a(col, 0.42))
	NgeActionArt.sparkle(ci, c, r * 1.1, NgeActionArt.with_a(Color(1.0, 1.0, 1.0), 0.85), 0.3)

static func _rot(dir: Vector2) -> Vector2:
	if dir.length() < 0.01:
		return Vector2(0.0, -1.0)
	return dir.normalized()

## Large expressive anime eye: white sclera, iris with gradient + pupil,
## two white highlights and a thick upper lash.
static func _eye(ci: CanvasItem, c: Vector2, rx: float, ry: float, iris: Color, outline: Color, look: float = 0.0, angry: float = 0.0) -> void:
	NgeActionArt.ellipse(ci, c.x, c.y, rx + 1.2, ry + 1.2, outline, 16)
	NgeActionArt.ellipse(ci, c.x, c.y, rx, ry, Color("#FFFFFF"), 14)
	var ic := Vector2(c.x + look, c.y + ry * 0.08)
	NgeActionArt.ellipse(ci, ic.x, ic.y, rx * 0.78, ry * 0.9, outline, 14)
	NgeActionArt.ellipse(ci, ic.x, ic.y, rx * 0.66, ry * 0.78, iris, 14)
	NgeActionArt.ellipse(ci, ic.x, ic.y + ry * 0.3, rx * 0.48, ry * 0.32, iris.lightened(0.4), 12)
	NgeActionArt.ellipse(ci, ic.x, ic.y - ry * 0.02, rx * 0.3, ry * 0.42, LINE, 12)
	ci.draw_circle(ic + Vector2(-rx * 0.28, -ry * 0.3), rx * 0.36, Color("#FFFFFF"))
	ci.draw_circle(ic + Vector2(rx * 0.32, ry * 0.34), rx * 0.18, Color(1.0, 1.0, 1.0, 0.88))
	# thick upper lash line (tilted by angry)
	ci.draw_line(Vector2(c.x - rx * 1.14, c.y - ry * (0.55 + 0.4 * angry)), Vector2(c.x + rx * 1.14, c.y - ry * (0.55 + 0.2 * angry)), outline, maxf(1.6, ry * 0.36), true)
	# lower lash hint
	ci.draw_line(Vector2(c.x - rx * 0.7, c.y + ry * 0.92), Vector2(c.x + rx * 0.7, c.y + ry * 0.92), outline, maxf(1.0, ry * 0.16), true)

## Clean anime face (pointed chin, cel shade on the right side).
static func _face(ci: CanvasItem, hp: Vector2, rw: float, rh: float, skin: Color, shade: Color, outline: Color) -> void:
	var pts := [
		hp + Vector2(-rw, -rh * 0.72), hp + Vector2(-rw * 0.96, 0.0), hp + Vector2(-rw * 0.6, rh * 0.72),
		hp + Vector2(0.0, rh), hp + Vector2(rw * 0.6, rh * 0.72), hp + Vector2(rw * 0.96, 0.0), hp + Vector2(rw, -rh * 0.72),
	]
	var sh := [
		hp + Vector2(rw * 0.22, -rh * 0.72), hp + Vector2(rw, -rh * 0.72), hp + Vector2(rw * 0.96, 0.0),
		hp + Vector2(rw * 0.6, rh * 0.72), hp + Vector2(0.0, rh), hp + Vector2(rw * 0.24, rh * 0.2),
	]
	_cel(ci, pts, skin, outline, maxf(1.8, rw * 0.17), shade, sh)

# ---------------------------------------------------------------- 赵云 (hero)

static func draw_hero(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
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
	var steel_shade: Color = Color("#B3C6F4")
	var blue: Color = Color("#2F5BFF")
	var blue_shade: Color = Color("#2140B8")
	var blue_hi: Color = Color("#7F9CFF")
	var cape_shade: Color = cape.darkened(0.28)
	var cape_hi: Color = cape.lightened(0.34)
	var gold_shade: Color = gold.darkened(0.3)
	var hair: Color = Color("#EEF3FF")
	var hair_shade: Color = Color("#A6B8F2")
	if hit > 0.0:
		steel = steel.lerp(Color(1.0, 0.96, 0.9), hit * 0.7)
		steel_shade = steel_shade.lerp(Color(1.0, 0.9, 0.82), hit * 0.5)
		blue = blue.lerp(Color(1.0, 0.9, 0.86), hit * 0.55)
		cape = cape.lerp(Color(1.0, 0.82, 0.72), hit * 0.5)
	var bob := sin(stride * 10.0) * 1.8 * move_k + sin(t * 2.1) * 0.8
	var by := bob
	# ground shadow + underfoot aura
	_shadow(ci, 31.0, 9.5, pal["shadow"], 0.40 * a)
	if has_baby or has_sword:
		var aura_col: Color = baby_col if has_baby else sword_col
		var pulse := 0.5 + 0.5 * sin(t * 3.2)
		NgeActionArt.ellipse(ci, 0.0, 1.0, 38.0 + pulse * 5.0, 12.0 + pulse * 2.0, NgeActionArt.with_a(aura_col, 0.22 * a), 22)
		ci.draw_arc(Vector2(0.0, 1.0), 36.0 + pulse * 4.0, 0.0, TAU, 30, NgeActionArt.with_a(aura_col, 0.75 * a), 2.6, true)
		if has_sword:
			var ang := t * 1.2
			ci.draw_arc(Vector2(0.0, -44.0), 52.0, ang, ang + 1.1, 14, NgeActionArt.with_a(sword_col, 0.55 * a), 3.0, true)
			ci.draw_arc(Vector2(0.0, -44.0), 52.0, ang + PI, ang + PI + 1.1, 14, NgeActionArt.with_a(sword_col, 0.55 * a), 3.0, true)
	# flowing vivid red-pink cape (multi-segment, cel shaded, behind the body)
	var flow := sin(t * 5.0) * 6.0 + sin(stride * 8.4) * 4.0 * move_k - thrust * 5.0
	var cf1 := flow * 0.5
	var cf2 := flow
	var cf3 := flow * 1.5
	var cape_main := [
		Vector2(-8, -92 + by), Vector2(-36 + cf1, -80 + by), Vector2(-60 + cf2, -36 + by),
		Vector2(-52 + cf3, 8), Vector2(-22, 4), Vector2(-14, -42 + by),
	]
	_cel(ci, cape_main, cape, outline, 2.6, cape_shade, [
		Vector2(-14, -42 + by), Vector2(-52 + cf3, 8), Vector2(-22, 4), Vector2(-26, -40 + by),
	], cape_hi, [
		Vector2(-10, -90 + by), Vector2(-36 + cf1, -78 + by), Vector2(-50 + cf2, -38 + by), Vector2(-36, -46 + by),
	])
	# trailing inner cape flap toward the front side
	_cel(ci, [Vector2(4, -90 + by), Vector2(26, -82 + by), Vector2(30 + cf1, -40 + by), Vector2(8, -44 + by)], cape_shade, outline, 2.2, cape, [
		Vector2(14, -86 + by), Vector2(26, -82 + by), Vector2(30 + cf1, -40 + by), Vector2(18, -42 + by),
	], cape_hi, [Vector2(6, -88 + by), Vector2(18, -84 + by), Vector2(16, -62 + by)])
	# cape gold hem accents
	ci.draw_line(Vector2(-60 + cf2, -36 + by), Vector2(-52 + cf3, 8), NgeActionArt.with_a(gold, 0.95 * a), 3.0, true)
	ci.draw_line(Vector2(-52 + cf3, 8), Vector2(-22, 4), NgeActionArt.with_a(gold, 0.95 * a), 3.0, true)
	# 阿斗 bundle on the back (warm golden glowing swaddle + tiny cute face)
	if has_baby:
		var bp := Vector2(-22, -72 + by)
		var g := 0.5 + 0.5 * sin(t * 5.0)
		_glow(ci, bp, 26.0 + g * 5.0, baby_col)
		NgeActionArt.ellipse(ci, bp.x, bp.y, 13.5, 15.5, outline, 18)
		NgeActionArt.ellipse(ci, bp.x, bp.y, 11.5, 13.5, baby_col, 16)
		NgeActionArt.ellipse(ci, bp.x - 1.8, bp.y - 2.0, 7.4, 8.6, Color("#FFF4D8"), 14)
		ci.draw_arc(bp, 13.0, PI * 0.25, PI * 1.1, 12, NgeActionArt.with_a(cape, 0.98), 3.2, true)
		ci.draw_circle(bp + Vector2(-3.2, -2.6), 1.5, outline)
		ci.draw_circle(bp + Vector2(2.4, -2.6), 1.5, outline)
		ci.draw_circle(bp + Vector2(-3.6, -3.1), 0.6, Color("#FFFFFF"))
		ci.draw_circle(bp + Vector2(2.0, -3.1), 0.6, Color("#FFFFFF"))
		ci.draw_arc(bp + Vector2(-0.6, 0.4), 2.0, 0.25, PI - 0.25, 6, Color("#C45A50"), 1.2, true)
		for k in 3:
			var mt := fposmod(t * 0.55 + float(k) * 0.33, 1.0)
			ci.draw_circle(bp + Vector2(sin(t * 2.0 + float(k) * 2.0) * 10.0, -16.0 - mt * 28.0), 2.0 * (1.0 - mt * 0.5), NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.85 * a))
	# legs with stride (royal-blue hose + silver greaves + gold knees + pointed boots)
	var sw := sin(stride * 10.0) * move_k
	var lift_l := maxf(0.0, cos(stride * 10.0)) * 5.0 * move_k
	var lift_r := maxf(0.0, -cos(stride * 10.0)) * 5.0 * move_k
	_draw_hero_leg(ci, Vector2(-9.0 + sw * 5.0, -46.0), -15.0 - lift_l, -1.0, outline, steel, steel_shade, blue, blue_shade, gold, a)
	_draw_hero_leg(ci, Vector2(9.0 - sw * 5.0, -46.0), -15.0 - lift_r, 1.0, outline, steel, steel_shade, blue, blue_shade, gold, a)
	# armored tasset skirt (silver side plates + royal-blue front banner with gold hem)
	_cel(ci, [Vector2(-21, -64 + by), Vector2(-5, -62 + by), Vector2(-4, -34 + by), Vector2(-25, -31 + by)], steel, outline, 2.2, steel_shade, [
		Vector2(-14, -63 + by), Vector2(-5, -62 + by), Vector2(-4, -34 + by), Vector2(-16, -32 + by),
	], sheet_hi(steel), [Vector2(-19, -62 + by), Vector2(-11, -61 + by), Vector2(-10, -40 + by), Vector2(-20, -38 + by)])
	_cel(ci, [Vector2(21, -64 + by), Vector2(5, -62 + by), Vector2(4, -34 + by), Vector2(25, -31 + by)], steel, outline, 2.2, steel_shade, [
		Vector2(14, -63 + by), Vector2(5, -62 + by), Vector2(4, -34 + by), Vector2(16, -32 + by),
	])
	ci.draw_line(Vector2(-25, -31 + by), Vector2(-4, -34 + by), NgeActionArt.with_a(gold, 0.98 * a), 2.6, true)
	ci.draw_line(Vector2(25, -31 + by), Vector2(4, -34 + by), NgeActionArt.with_a(gold, 0.98 * a), 2.6, true)
	_cel(ci, [Vector2(-7, -62 + by), Vector2(7, -62 + by), Vector2(9, -25 + by), Vector2(0, -18 + by), Vector2(-9, -25 + by)], blue, outline, 2.2, blue_shade, [
		Vector2(3, -62 + by), Vector2(7, -62 + by), Vector2(9, -25 + by), Vector2(0, -18 + by), Vector2(2, -38 + by),
	], blue_hi, [Vector2(-5, -60 + by), Vector2(-1, -60 + by), Vector2(-1, -30 + by), Vector2(-6, -26 + by)])
	ci.draw_line(Vector2(0, -58 + by), Vector2(0.5, -22 + by), NgeActionArt.with_a(gold, 0.85 * a), 2.0, true)
	ci.draw_circle(Vector2(0.0, -40 + by), 3.4, outline)
	ci.draw_circle(Vector2(0.0, -40 + by), 2.2, gold)
	# belt with gold buckle + blue gem
	ci.draw_rect(Rect2(-18.0, -66.0 + by, 36.0, 8.0), outline)
	ci.draw_rect(Rect2(-16.6, -64.8 + by, 33.2, 5.6), Color("#2B3A8E"))
	ci.draw_circle(Vector2(0.0, -62.0 + by), 5.6, outline)
	ci.draw_circle(Vector2(0.0, -62.0 + by), 4.2, gold)
	NgeActionArt.sparkle(ci, Vector2(-1.2, -63.4 + by), 2.6, Color("#FFF7C2"), 0.3)
	# torso: glossy anime chest plate (white silver, royal-blue side + gold collar V + cyan gem)
	var torso := [
		Vector2(-17, -90 + by), Vector2(17, -90 + by), Vector2(21, -74 + by),
		Vector2(15, -60 + by), Vector2(-15, -60 + by), Vector2(-21, -74 + by),
	]
	_cel(ci, torso, steel, outline, 2.4, steel_shade, [
		Vector2(8, -90 + by), Vector2(17, -90 + by), Vector2(21, -74 + by), Vector2(15, -60 + by), Vector2(6, -60 + by),
	], sheet_hi(steel), [
		Vector2(-15, -88 + by), Vector2(-2, -88 + by), Vector2(-4, -64 + by), Vector2(-14, -64 + by), Vector2(-19, -74 + by),
	])
	# blue side panel under the arm
	_cel(ci, [Vector2(-20, -74 + by), Vector2(-12, -70 + by), Vector2(-12, -60 + by), Vector2(-17, -60 + by)], blue, outline, 2.0, blue_shade, [])
	_cel(ci, [Vector2(20, -74 + by), Vector2(12, -70 + by), Vector2(12, -60 + by), Vector2(17, -60 + by)], blue, outline, 2.0, blue_shade, [])
	# chest seam lines
	ci.draw_line(Vector2(-14, -82 + by), Vector2(14, -82 + by), NgeActionArt.with_a(steel_shade, 0.85 * a), 1.6, true)
	ci.draw_line(Vector2(-12, -68 + by), Vector2(12, -68 + by), NgeActionArt.with_a(steel_shade, 0.85 * a), 1.6, true)
	# gold collar V + cyan heart gem in gold socket
	ci.draw_polyline(PackedVector2Array([Vector2(-12, -90 + by), Vector2(0, -78 + by), Vector2(12, -90 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-12, -90 + by), Vector2(0, -78 + by), Vector2(12, -90 + by)]), gold, 3.2, true)
	ci.draw_circle(Vector2(0.0, -74 + by), 7.6, outline)
	ci.draw_circle(Vector2(0.0, -74 + by), 6.0, gold)
	ci.draw_colored_polygon(PackedVector2Array([
		Vector2(0.0, -79.6 + by), Vector2(4.2, -74.0 + by), Vector2(0.0, -68.4 + by), Vector2(-4.2, -74.0 + by),
	]), sword_col)
	NgeActionArt.sparkle(ci, Vector2(-1.4, -76.4 + by), 2.4, Color("#FFFFFF"), 0.3)
	# layered pauldrons (white + blue underside + gold edge)
	_cel(ci, [Vector2(-17, -92 + by), Vector2(-32, -88 + by), Vector2(-37, -74 + by), Vector2(-23, -67 + by), Vector2(-13, -79 + by)], steel, outline, 2.4, steel_shade, [
		Vector2(-24, -68 + by), Vector2(-37, -74 + by), Vector2(-32, -88 + by), Vector2(-25, -82 + by),
	], sheet_hi(steel), [Vector2(-18, -90 + by), Vector2(-29, -86 + by), Vector2(-31, -78 + by), Vector2(-21, -76 + by)])
	_cel(ci, [Vector2(-20, -76 + by), Vector2(-34, -74 + by), Vector2(-33, -66 + by), Vector2(-22, -64 + by)], blue, outline, 2.0, blue_shade, [])
	ci.draw_polyline(PackedVector2Array([Vector2(-35, -75 + by), Vector2(-23, -67 + by)]), outline, 5.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-35, -75 + by), Vector2(-23, -67 + by)]), gold, 2.8, true)
	_cel(ci, [Vector2(17, -92 + by), Vector2(32, -88 + by), Vector2(37, -74 + by), Vector2(23, -67 + by), Vector2(13, -79 + by)], steel, outline, 2.4, steel_shade, [
		Vector2(24, -68 + by), Vector2(37, -74 + by), Vector2(32, -88 + by), Vector2(25, -82 + by),
	], sheet_hi(steel), [Vector2(18, -90 + by), Vector2(29, -86 + by), Vector2(31, -78 + by), Vector2(21, -76 + by)])
	_cel(ci, [Vector2(20, -76 + by), Vector2(34, -74 + by), Vector2(33, -66 + by), Vector2(22, -64 + by)], blue, outline, 2.0, blue_shade, [])
	ci.draw_polyline(PackedVector2Array([Vector2(35, -75 + by), Vector2(23, -67 + by)]), outline, 5.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(35, -75 + by), Vector2(23, -67 + by)]), gold, 2.8, true)
	# left (rear) arm with white gauntlet
	_limb(ci, Vector2(-23, -82 + by), Vector2(-29, -66 + by), blue, 8.0, outline)
	_limb(ci, Vector2(-29, -66 + by), Vector2(-18, -56 + by), steel, 8.0, outline)
	ci.draw_circle(Vector2(-18, -55 + by), 4.8, outline)
	ci.draw_circle(Vector2(-18, -55 + by), 3.6, SKIN)
	ci.draw_arc(Vector2(-18, -55 + by), 4.0, PI * 0.9, PI * 1.9, 8, gold, 2.0, true)
	# 青釭剑 scabbard at the left hip (glowing cyan edge)
	if has_sword:
		ci.draw_line(Vector2(-16, -56 + by), Vector2(-36, -26 + by), outline, 7.4, true)
		ci.draw_line(Vector2(-16, -56 + by), Vector2(-36, -26 + by), Color("#1B2A70"), 4.4, true)
		ci.draw_line(Vector2(-19, -53 + by), Vector2(-35, -28 + by), NgeActionArt.with_a(sword_col, 0.95 * a), 2.4, true)
		ci.draw_circle(Vector2(-16, -56 + by), 3.8, outline)
		ci.draw_circle(Vector2(-16, -56 + by), 2.6, gold)
	# red scarf knot at the neck
	NgeActionArt.ellipse(ci, 0.0, -90.0 + by, 10.0, 5.0, outline, 14)
	NgeActionArt.ellipse(ci, 0.0, -90.0 + by, 8.4, 3.8, cape, 12)
	_cel(ci, [Vector2(-4, -89 + by), Vector2(-16 + sin(t * 5.0) * 2.0, -80 + by), Vector2(-6, -82 + by)], cape, outline, 1.8, cape_shade, [])
	# neck
	ci.draw_rect(Rect2(-4.4, -95.0 + by, 8.8, 9.0), outline)
	ci.draw_rect(Rect2(-3.2, -95.0 + by, 6.4, 8.0), SKIN_SHADE)
	# ---------- anime head: silver high ponytail + bangs + big cyan eyes ----------
	var hp := Vector2(0.0, -107.0 + by)
	var psw := sin(t * 4.2) * 5.0 + sin(stride * 7.0) * 3.0 * move_k
	# ponytail (flows back-left with bounce)
	var pony := [
		hp + Vector2(-4, -13), hp + Vector2(-22 + psw * 0.3, -28), hp + Vector2(-44 + psw, -22 + psw * 0.25),
		hp + Vector2(-56 + psw * 1.3, 2 + psw * 0.4), hp + Vector2(-42 + psw, -6), hp + Vector2(-25 + psw * 0.5, -16),
		hp + Vector2(-10, -6),
	]
	_cel(ci, pony, hair, outline, 2.4, hair_shade, [
		hp + Vector2(-28, -18), hp + Vector2(-44 + psw, -22), hp + Vector2(-56 + psw * 1.3, 2 + psw * 0.4), hp + Vector2(-42 + psw, -6),
	], Color("#FFFFFF"), [
		hp + Vector2(-12, -18), hp + Vector2(-28 + psw * 0.3, -26), hp + Vector2(-42 + psw, -20), hp + Vector2(-30 + psw * 0.4, -16),
	])
	# face
	_face(ci, hp, 14.5, 16.0, SKIN, SKIN_SHADE, outline)
	# big sharp anime eyes (cyan iris) + brows + small determined mouth
	_eye(ci, hp + Vector2(-6.4, 1.6), 4.4, 5.2, Color("#2FB6FF"), outline, 0.4, 0.5)
	_eye(ci, hp + Vector2(6.4, 1.6), 4.4, 5.2, Color("#2FB6FF"), outline, 0.4, 0.5)
	ci.draw_line(hp + Vector2(-11.0, -6.4), hp + Vector2(-2.4, -8.6), outline, 2.4, true)
	ci.draw_line(hp + Vector2(11.0, -6.4), hp + Vector2(2.4, -8.6), outline, 2.4, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-2.6, 9.4), hp + Vector2(0.8, 10.2), hp + Vector2(3.2, 9.0)]), Color("#B04A55"), 1.6, true)
	# silver bangs with spiky strands + white highlight
	var bangs := [
		hp + Vector2(-15.6, -4), hp + Vector2(-14.6, -14), hp + Vector2(-8.0, -21.4), hp + Vector2(2.0, -23.0),
		hp + Vector2(11.0, -20.2), hp + Vector2(15.4, -12.0), hp + Vector2(15.8, -3.0),
		hp + Vector2(10.6, -8.6), hp + Vector2(7.0, -0.8), hp + Vector2(2.6, -8.0), hp + Vector2(-1.6, 0.4),
		hp + Vector2(-6.6, -8.4), hp + Vector2(-10.8, -1.4),
	]
	_cel(ci, bangs, hair, outline, 2.2, hair_shade, [
		hp + Vector2(2.6, -8.0), hp + Vector2(7.0, -0.8), hp + Vector2(10.6, -8.6), hp + Vector2(15.8, -3.0),
		hp + Vector2(15.4, -12.0), hp + Vector2(8.0, -14.0),
	], Color("#FFFFFF"), [
		hp + Vector2(-10.0, -16.0), hp + Vector2(-4.0, -21.0), hp + Vector2(2.0, -22.4), hp + Vector2(-2.0, -16.0),
	])
	# side locks framing the face
	_cel(ci, [hp + Vector2(-16.0, -5), hp + Vector2(-11.6, -6), hp + Vector2(-12.4, 8.0), hp + Vector2(-15.4, 2.0)], hair, outline, 1.8, hair_shade, [])
	_cel(ci, [hp + Vector2(16.0, -5), hp + Vector2(11.6, -6), hp + Vector2(12.4, 8.0), hp + Vector2(15.4, 2.0)], hair, outline, 1.8, hair_shade, [])
	# gold tiara / headband with cyan gem
	var band_pts := PackedVector2Array([hp + Vector2(-14.6, -10.4), hp + Vector2(0.0, -15.0), hp + Vector2(14.6, -10.4)])
	ci.draw_polyline(band_pts, outline, 6.2, true)
	ci.draw_polyline(band_pts, gold, 3.2, true)
	ci.draw_circle(hp + Vector2(0.0, -13.2), 4.4, outline)
	ci.draw_circle(hp + Vector2(0.0, -13.2), 3.2, gold)
	ci.draw_colored_polygon(PackedVector2Array([
		hp + Vector2(0.0, -16.0), hp + Vector2(2.4, -13.2), hp + Vector2(0.0, -10.4), hp + Vector2(-2.4, -13.2),
	]), sword_col)
	# hair-tie at the ponytail root
	ci.draw_circle(hp + Vector2(-10, -14), 4.4, outline)
	ci.draw_circle(hp + Vector2(-10, -14), 3.0, cape)
	# ---------- spear arm + 龙胆亮银枪 ----------
	var hand := Vector2(17.0, -68.0 + by) + sdir * (thrust * 18.0)
	_limb(ci, Vector2(20, -82 + by), Vector2(28, -69 + by), blue, 8.4, outline)
	_limb(ci, Vector2(28, -69 + by), hand, steel, 8.0, outline)
	ci.draw_circle(hand, 5.4, outline)
	ci.draw_circle(hand, 4.0, gold)
	ci.draw_circle(hand, 2.8, SKIN)
	var shaft_back := hand - sdir * 40.0
	var shaft_tip := hand + sdir * (64.0 + thrust * 54.0)
	ci.draw_line(shaft_back, shaft_tip, outline, 9.0, true)
	ci.draw_line(shaft_back, shaft_tip, spear_col, 5.0, true)
	ci.draw_line(shaft_back + perp * 1.6, shaft_tip - sdir * 10.0 + perp * 1.6, Color("#FFFFFF"), 1.8, true)
	ci.draw_line(shaft_back - perp * 1.6, shaft_tip - sdir * 10.0 - perp * 1.6, NgeActionArt.with_a(Color("#7F9CFF"), 0.9), 1.4, true)
	# gold dragon collar + red tassel
	var collar := shaft_tip - sdir * 16.0
	ci.draw_circle(collar, 7.0, outline)
	ci.draw_circle(collar, 5.4, gold)
	ci.draw_circle(collar, 2.8, gold_shade)
	for k in 4:
		var sway := sin(t * 6.0 + float(k) * 1.3) * 5.0 + (float(k) - 1.5) * 3.4
		var tp := collar - sdir * (9.0 + float(k) * 5.0) + perp * sway
		ci.draw_line(collar, tp, outline, 4.6, true)
		ci.draw_line(collar, tp, cape if k % 2 == 0 else cape_hi, 2.6, true)
	# spearhead (leaf blade, cyan-white with white edge glow)
	var blade := PackedVector2Array([
		shaft_tip + sdir * 20.0, shaft_tip + sdir * 6.0 + perp * 7.0,
		shaft_tip - sdir * 6.0, shaft_tip + sdir * 6.0 - perp * 7.0,
	])
	ci.draw_colored_polygon(blade, Color("#FFFFFF"))
	ci.draw_colored_polygon(PackedVector2Array([
		shaft_tip + sdir * 20.0, shaft_tip + sdir * 6.0 + perp * 7.0, shaft_tip - sdir * 6.0,
	]), Color("#BFE8FF"))
	ci.draw_polyline(NgeActionArt.closed(blade), outline, 2.4, true)
	ci.draw_line(shaft_tip - sdir * 4.0, shaft_tip + sdir * 17.0, outline, 1.8, true)
	# cyan 青釭剑 glint at the speartip once held
	if has_sword:
		var sg := 0.5 + 0.5 * sin(t * 11.0)
		_glow(ci, shaft_tip + sdir * 8.0, 20.0 + sg * 5.0, sword_col)
		ci.draw_line(shaft_tip - sdir * 8.0 + perp * 3.6, shaft_tip + sdir * 20.0 - perp * 3.6, NgeActionArt.with_a(sword_col, 0.95 * a), 3.0, true)
	# dodge speed streaks behind
	if dodge > 0.0:
		var ddir := -Vector2(st.get("dodge_dir", Vector2(0, 1)))
		ddir = Vector2(ddir.x, -ddir.y)
		if ddir.length() > 0.01:
			ddir = ddir.normalized()
			for k in 4:
				var off := Vector2(-ddir.y, ddir.x) * (float(k) - 1.5) * 9.0
				ci.draw_line(Vector2(0, -62) + off, Vector2(0, -62) + off - ddir * (48.0 + 20.0 * float(k)), NgeActionArt.with_a(Color(0.72, 0.96, 1.0), 0.55 * dodge * a), 3.0, true)
				ci.draw_line(Vector2(0, -62) + off, Vector2(0, -62) + off - ddir * (30.0 + 14.0 * float(k)), Color(1.0, 1.0, 1.0, 0.6 * dodge * a), 1.4, true)
	# ---------- attack crescent: bright cyan-white anime slash + speed lines ----------
	if thrust > 0.16:
		var ac := hand + sdir * (32.0 + thrust * 8.0)
		var base_ang := sdir.angle()
		var r1 := 56.0 + thrust * 18.0
		var ta := clampf((thrust - 0.16) / 0.5, 0.0, 1.0)
		# outer glow arc + cyan body + white core
		ci.draw_arc(ac, r1 + 8.0, base_ang - 1.05, base_ang + 1.05, 24, NgeActionArt.with_a(sword_col, 0.24 * ta * a), 18.0, true)
		ci.draw_arc(ac, r1, base_ang - 0.95, base_ang + 0.95, 24, NgeActionArt.with_a(Color("#6FE8FF"), 0.62 * ta * a), 13.0, true)
		ci.draw_arc(ac, r1 - 2.0, base_ang - 0.82, base_ang + 0.82, 22, NgeActionArt.with_a(Color("#E8FCFF"), 0.88 * ta * a), 7.0, true)
		ci.draw_arc(ac, r1 - 4.0, base_ang - 0.64, base_ang + 0.64, 18, NgeActionArt.with_a(Color("#FFFFFF"), 0.98 * ta * a), 3.0, true)
		if has_sword:
			ci.draw_arc(ac, r1 + 12.0, base_ang - 0.76, base_ang + 0.76, 20, NgeActionArt.with_a(Color("#FF6FB5"), 0.65 * ta * a), 6.0, true)
		# anime slash sparkle at the arc tip
		for sgn in [-1.0, 1.0]:
			var tip_dir := Vector2(cos(base_ang + sgn * 0.9), sin(base_ang + sgn * 0.9))
			NgeActionArt.sparkle(ci, ac + tip_dir * r1, 13.0 * ta + 4.0, NgeActionArt.with_a(Color("#FFFFFF"), 0.95 * ta * a), base_ang + sgn)
			ci.draw_line(ac + tip_dir * r1, ac + tip_dir * (r1 + 20.0) + Vector2(0.0, -6.0), NgeActionArt.with_a(Color("#B8F2FF"), 0.8 * ta * a), 3.6, true)
		# motion streaks along the thrust
		for k in 4:
			var side := perp * (float(k) - 1.5) * 8.0
			ci.draw_line(hand + sdir * 18.0 + side, hand + sdir * (52.0 + thrust * 34.0) + side, NgeActionArt.with_a(Color("#DFFAFF"), 0.65 * ta * a), 2.4, true)
			ci.draw_line(hand + sdir * 24.0 + side, hand + sdir * (44.0 + thrust * 26.0) + side, Color(1.0, 1.0, 1.0, 0.8 * ta * a), 1.2, true)

## Heroic white-armor highlight colour helper.
static func sheet_hi(c: Color) -> Color:
	return c.lightened(0.45)

static func _draw_hero_leg(ci: CanvasItem, hip: Vector2, ankle_y: float, side: float, outline: Color, steel: Color, steel_shade: Color, blue: Color, blue_shade: Color, gold: Color, a: float) -> void:
	var x := hip.x
	var y0 := hip.y
	# royal-blue thigh
	_cel(ci, [Vector2(x - 7.4, y0), Vector2(x + 7.4, y0), Vector2(x + 8.4 + side * 1.6, -29.0), Vector2(x - 5.6 + side * 1.6, -29.0)], blue, outline, 2.2, blue_shade, [
		Vector2(x + 2.0, y0), Vector2(x + 7.4, y0), Vector2(x + 8.4 + side * 1.6, -29.0), Vector2(x + 3.0 + side * 1.6, -29.0),
	])
	# silver greave with shade + white highlight
	_cel(ci, [Vector2(x - 6.4 + side * 1.6, -31.0), Vector2(x + 8.4 + side * 1.6, -31.0), Vector2(x + 9.2 + side * 1.5, ankle_y), Vector2(x - 7.0 + side * 1.5, ankle_y)], steel, outline, 2.2, steel_shade, [
		Vector2(x + 2.6 + side * 1.5, -31.0), Vector2(x + 8.4 + side * 1.6, -31.0), Vector2(x + 9.2 + side * 1.5, ankle_y), Vector2(x + 3.6 + side * 1.5, ankle_y),
	], Color("#FFFFFF"), [
		Vector2(x - 5.0 + side * 1.6, -29.0), Vector2(x - 1.4 + side * 1.6, -29.0), Vector2(x - 0.8 + side * 1.5, ankle_y + 2.0), Vector2(x - 5.4 + side * 1.5, ankle_y + 2.0),
	])
	# gold knee guard
	NgeActionArt.ellipse(ci, x + 1.0 + side * 1.6, -29.0, 8.6, 6.2, outline, 14)
	NgeActionArt.ellipse(ci, x + 1.0 + side * 1.6, -29.0, 6.8, 4.6, gold, 12)
	NgeActionArt.ellipse(ci, x - 0.2 + side * 1.6, -30.2, 3.6, 2.0, Color("#FFF7C2"), 10)
	# blue armored boot with pointed anime toe + white cuff
	var bx := x + side * 1.5
	_cel(ci, [
		Vector2(bx - 6.6, ankle_y), Vector2(bx + 9.0, ankle_y), Vector2(bx + 11.2, ankle_y + 8.6),
		Vector2(bx - 9.4, ankle_y + 10.4), Vector2(bx - 17.4 + side * 3.0, ankle_y + 5.6),
	], Color("#2F5BFF"), outline, 2.2, Color("#2140B8"), [
		Vector2(bx + 2.0, ankle_y + 3.0), Vector2(bx + 9.0, ankle_y), Vector2(bx + 11.2, ankle_y + 8.6), Vector2(bx - 9.4, ankle_y + 10.4), Vector2(bx + 1.0, ankle_y + 8.0),
	], Color("#8FA8FF"), [
		Vector2(bx - 15.0 + side * 2.0, ankle_y + 4.4), Vector2(bx - 6.0, ankle_y + 2.0), Vector2(bx - 4.0, ankle_y + 6.4), Vector2(bx - 12.0 + side * 2.0, ankle_y + 7.6),
	])
	ci.draw_line(Vector2(bx - 7.0, ankle_y + 1.6), Vector2(bx + 8.6, ankle_y + 1.6), Color("#FFE45C"), 2.2, true)
	ci.draw_line(Vector2(bx - 8.0 + side * 3.0, ankle_y + 8.0), Vector2(bx + 10.0, ankle_y + 7.2), Color("#FFE45C"), 1.8, true)
	var _unused := a

static func draw_afterimage(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, col: Color, a: float, dir: Vector2) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var d := Vector2(dir.x, -dir.y).normalized() if dir.length() > 0.01 else Vector2(0.0, -1.0)
	var c := NgeActionArt.with_a(col, a)
	# ghost cape + ponytail + body + head in glowing cyan/white
	ci.draw_colored_polygon(PackedVector2Array([Vector2(-8, -92), Vector2(-50, -50), Vector2(-46, 6), Vector2(-14, 2), Vector2(-4, -44)]), NgeActionArt.with_a(col, a * 0.55))
	ci.draw_colored_polygon(PackedVector2Array([Vector2(-8, -120), Vector2(-44, -124), Vector2(-58, -102), Vector2(-34, -104), Vector2(-14, -108)]), NgeActionArt.with_a(Color("#FFFFFF"), a * 0.6))
	NgeActionArt.ellipse(ci, 0.0, -70.0, 16.0, 22.0, c, 16)
	NgeActionArt.ellipse(ci, 0.0, -106.0, 13.0, 14.0, c, 14)
	ci.draw_line(Vector2(17, -68), Vector2(17, -68) + d * 78.0, NgeActionArt.with_a(Color("#E8FCFF"), a * 0.95), 4.6, true)
	ci.draw_line(Vector2(17, -68), Vector2(17, -68) + d * 56.0, Color(1.0, 1.0, 1.0, a * 0.9), 2.0, true)
	for k in 3:
		var off := Vector2(-d.y, d.x) * (float(k) - 1.0) * 10.0
		ci.draw_line(Vector2(0, -62) + off, Vector2(0, -62) + off - d * (44.0 + 16.0 * float(k)), NgeActionArt.with_a(Color("#9FF0FF"), a * 0.7), 2.6, true)

# ---------------------------------------------------------------- 曹兵 / 曹军精锐

static func draw_enemy(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, enemy: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var etype := str(enemy.get("type", ""))
	var hit := clampf(float(enemy.get("hit_flash", 0.0)) / 0.14, 0.0, 1.0)
	var base_col: Color
	match etype:
		"cao_archer":
			base_col = Color("#FF8A3D")
		"cao_cavalry":
			base_col = Color("#C23A6E")
		"xiahou_en":
			base_col = Color("#2F7BFF")
		"cao_elite":
			base_col = Color("#7A2BE8")
		_:
			base_col = Color("#A64BE8")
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
	var outline: Color = pal["outline"]
	var steel: Color = pal["spear"]
	var gold: Color = pal["gold"]
	var sc := 1.22 if elite else 1.0
	var by := sin(anim * 8.0 + id) * 2.0
	if elite:
		by += sin(t * 2.0 + id) * 0.8
	var stride := anim * 9.0 + id
	var sw := sin(stride)
	var dark := col.darkened(0.32)
	var lite := col.lightened(0.28)
	var cloth := Color("#E0375E")
	var cloth_shade := Color("#A82048")
	_shadow(ci, (27.0 if elite else 22.0), (8.4 if elite else 7.0), pal["shadow"], 0.38)
	if elite:
		var pulse := 0.5 + 0.5 * sin(t * 3.0)
		NgeActionArt.ellipse(ci, 0.0, 1.0, 32.0 + pulse * 4.0, 11.0, NgeActionArt.with_a(col, 0.32), 18)
		ci.draw_arc(Vector2(0.0, 1.0), 31.0 + pulse * 4.0, 0.0, TAU, 26, NgeActionArt.with_a(lite, 0.85), 3.0, true)
	# cape (elite only): vivid crimson with outline
	if elite:
		var fl := sin(t * 4.0 + id) * 5.0
		_cel(ci, [Vector2(-10, -64 + by), Vector2(-38 + fl, -50 + by), Vector2(-48 + fl * 1.3, -4), Vector2(-18, -18 + by)], cloth, outline, 2.4, cloth_shade, [
			Vector2(-18, -18 + by), Vector2(-48 + fl * 1.3, -4), Vector2(-36 + fl * 1.1, -8), Vector2(-18, -34 + by),
		], Color("#FF9AB0"), [Vector2(-10, -62 + by), Vector2(-34 + fl, -48 + by), Vector2(-40 + fl, -30 + by), Vector2(-18, -42 + by)])
		ci.draw_line(Vector2(-47 + fl * 1.3, -5), Vector2(-18, -18 + by), NgeActionArt.with_a(gold, 0.95), 2.6, true)
	# legs (dark crimson hose + cartoon boots with outline)
	_limb(ci, Vector2(-7.0 + sw * 4.0, -30.0), Vector2(-8.0 + sw * 5.0, -6.0), cloth_shade, 7.0, outline)
	_limb(ci, Vector2(7.0 - sw * 4.0, -30.0), Vector2(8.0 - sw * 5.0, -6.0), cloth_shade, 7.0, outline)
	_draw_boot(ci, Vector2(-8.0 + sw * 5.0, -6.0), -1.0, outline)
	_draw_boot(ci, Vector2(8.0 - sw * 5.0, -6.0), 1.0, outline)
	# armored skirt with gold hem
	_cel(ci, [Vector2(-15, -42 + by), Vector2(15, -42 + by), Vector2(19, -22 + by), Vector2(-19, -22 + by)], dark, outline, 2.2, col.darkened(0.45), [
		Vector2(3, -42 + by), Vector2(15, -42 + by), Vector2(19, -22 + by), Vector2(5, -22 + by),
	])
	ci.draw_line(Vector2(-18, -23 + by), Vector2(18, -23 + by), gold, 2.6, true)
	ci.draw_line(Vector2(-18, -25.4 + by), Vector2(18, -25.4 + by), outline, 1.4, true)
	# torso armor: vivid purple with bright highlight + gold belt + emblem
	var torso := [
		Vector2(-14, -62 + by), Vector2(14, -62 + by), Vector2(18, -50 + by),
		Vector2(12, -38 + by), Vector2(-12, -38 + by), Vector2(-18, -50 + by),
	]
	_cel(ci, torso, col, outline, 2.2, dark, [
		Vector2(4, -62 + by), Vector2(14, -62 + by), Vector2(18, -50 + by), Vector2(12, -38 + by), Vector2(4, -38 + by),
	], lite, [
		Vector2(-12, -60 + by), Vector2(-2, -60 + by), Vector2(-3, -44 + by), Vector2(-12, -44 + by),
	])
	ci.draw_line(Vector2(-12, -54.0 + by), Vector2(12, -54.0 + by), NgeActionArt.with_a(dark, 0.9), 1.8, true)
	ci.draw_rect(Rect2(-15.0, -43.6 + by, 30.0, 6.4), outline)
	ci.draw_rect(Rect2(-13.8, -42.4 + by, 27.6, 4.0), gold)
	ci.draw_circle(Vector2(0.0, -40.6 + by), 3.6, outline)
	ci.draw_circle(Vector2(0.0, -40.6 + by), 2.6, Color("#FF5E8A"))
	# shoulder pads (cel ellipse with outline + highlight)
	for sgn in [-1.0, 1.0]:
		NgeActionArt.ellipse(ci, sgn * 16.0, -59.0 + by, 10.0, 8.2, outline, 14)
		NgeActionArt.ellipse(ci, sgn * 16.0, -59.0 + by, 8.0, 6.2, col if sgn > 0.0 else lite, 12)
		NgeActionArt.ellipse(ci, sgn * 16.0 - 2.4, -61.0 + by, 4.0, 2.4, Color("#FFFFFF", 0.55), 10)
	# round shield (left arm): gold rim + vivid face + star boss
	var sh_center := Vector2(-18.0, -42.0 + by)
	NgeActionArt.ellipse(ci, sh_center.x, sh_center.y, 15.6, 19.0, outline, 20)
	NgeActionArt.ellipse(ci, sh_center.x, sh_center.y, 13.2, 16.6, gold, 20)
	NgeActionArt.ellipse(ci, sh_center.x, sh_center.y, 10.4, 13.4, Color("#C8325C"), 18)
	NgeActionArt.ellipse(ci, sh_center.x - 2.4, sh_center.y - 3.4, 5.6, 7.0, Color("#FF7A9C"), 14)
	NgeActionArt.sparkle(ci, sh_center, 5.4, Color("#FFE45C"), 0.2)
	ci.draw_circle(sh_center, 2.6, outline)
	ci.draw_circle(sh_center, 1.8, Color("#FFF7C2"))
	# spear arm (right) + spear
	var hand := Vector2(20.0, -47.0 + by)
	_limb(ci, Vector2(18, -56 + by), hand, col, 6.4, outline)
	ci.draw_circle(hand, 4.2, outline)
	ci.draw_circle(hand, 3.0, SKIN)
	if elite:
		# halberd (戟): long shaft, crescent blade, gold collar
		var tip := Vector2(38.0, -98.0 + by)
		ci.draw_line(Vector2(13.0, -13.0 + by), tip, outline, 6.4, true)
		ci.draw_line(Vector2(13.0, -13.0 + by), tip, steel, 3.2, true)
		ci.draw_line(Vector2(13.0, -13.0 + by), tip, Color("#FFFFFF"), 1.2, true)
		ci.draw_colored_polygon(PackedVector2Array([tip + Vector2(2, 12), tip + Vector2(0, -12), tip + Vector2(-5, 0)]), Color("#FFFFFF"))
		ci.draw_polyline(PackedVector2Array([tip + Vector2(2, 12), tip + Vector2(0, -12), tip + Vector2(-5, 0)]), outline, 2.0, true)
		ci.draw_arc(tip + Vector2(7, 4), 11.0, -1.1, 1.4, 12, outline, 5.6, true)
		ci.draw_arc(tip + Vector2(7, 4), 11.0, -1.1, 1.4, 12, steel, 3.0, true)
		ci.draw_circle(tip + Vector2(0, 2), 4.6, outline)
		ci.draw_circle(tip + Vector2(0, 2), 3.0, gold)
	else:
		var tip2 := Vector2(34.0, -88.0 + by)
		ci.draw_line(Vector2(11.0, -15.0 + by), tip2, outline, 5.8, true)
		ci.draw_line(Vector2(11.0, -15.0 + by), tip2, steel, 2.8, true)
		ci.draw_line(Vector2(11.0, -15.0 + by), tip2, Color("#FFFFFF"), 1.0, true)
		ci.draw_colored_polygon(PackedVector2Array([tip2 + Vector2(2, 11), tip2 + Vector2(4, -4), tip2 + Vector2(-4, 0)]), Color("#FFFFFF"))
		ci.draw_polyline(PackedVector2Array([tip2 + Vector2(2, 11), tip2 + Vector2(4, -4), tip2 + Vector2(-4, 0)]), outline, 1.8, true)
	# head: anime face + big eyes + helmet with gold band + crest
	var hp := Vector2(0.0, -72.0 + by)
	_face(ci, hp, 10.6, 11.6, SKIN, SKIN_SHADE, outline)
	_eye(ci, hp + Vector2(-4.4, 1.4), 3.2, 3.8, Color("#FFD24D") if not elite else Color("#FF4D7A"), outline, 0.2, 0.7)
	_eye(ci, hp + Vector2(4.4, 1.4), 3.2, 3.8, Color("#FFD24D") if not elite else Color("#FF4D7A"), outline, 0.2, 0.7)
	ci.draw_line(hp + Vector2(-8.0, -4.4), hp + Vector2(-1.8, -6.2), outline, 2.0, true)
	ci.draw_line(hp + Vector2(8.0, -4.4), hp + Vector2(1.8, -6.2), outline, 2.0, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-2.2, 7.0), hp + Vector2(0.0, 6.2), hp + Vector2(2.2, 7.0)]), Color("#8A3A50"), 1.4, true)
	# helmet dome + gold brow band + cheek guards + crest
	_cel(ci, [
		hp + Vector2(-13.0, -1.6), hp + Vector2(-11.6, -8.2), hp + Vector2(0.0, -13.0),
		hp + Vector2(11.6, -8.2), hp + Vector2(13.0, -1.6),
	], dark, outline, 2.2, col.darkened(0.5), [hp + Vector2(3.0, -12.0), hp + Vector2(11.6, -8.2), hp + Vector2(13.0, -1.6), hp + Vector2(4.0, -2.0)], lite, [
		hp + Vector2(-9.0, -6.0), hp + Vector2(-3.0, -10.8), hp + Vector2(-2.0, -7.0),
	])
	ci.draw_rect(Rect2(-12.6, hp.y - 3.6, 25.2, 5.0), outline)
	ci.draw_rect(Rect2(-11.4, hp.y - 2.8, 22.8, 3.0), gold)
	ci.draw_circle(Vector2(0.0, hp.y - 1.4), 3.4, outline)
	ci.draw_circle(Vector2(0.0, hp.y - 1.4), 2.2, cloth)
	_cel(ci, [hp + Vector2(-12.6, -1.0), hp + Vector2(-9.0, 8.4), hp + Vector2(-4.0, 6.6), hp + Vector2(-7.4, -1.2)], col.darkened(0.2), outline, 1.8)
	_cel(ci, [hp + Vector2(12.6, -1.0), hp + Vector2(9.0, 8.4), hp + Vector2(4.0, 6.6), hp + Vector2(7.4, -1.2)], col.darkened(0.2), outline, 1.8)
	if elite:
		# big gold horns + crimson plume
		_cel(ci, [hp + Vector2(-11.0, -8.0), hp + Vector2(-24.0, -25.0), hp + Vector2(-15.0, -22.0), hp + Vector2(-6.0, -11.4)], gold, outline, 2.0, gold.darkened(0.3), [], Color("#FFF7C2"), [hp + Vector2(-13.0, -12.0), hp + Vector2(-21.0, -22.0), hp + Vector2(-16.0, -19.0)])
		_cel(ci, [hp + Vector2(11.0, -8.0), hp + Vector2(24.0, -25.0), hp + Vector2(15.0, -22.0), hp + Vector2(6.0, -11.4)], gold, outline, 2.0, gold.darkened(0.3), [], Color("#FFF7C2"), [hp + Vector2(13.0, -12.0), hp + Vector2(21.0, -22.0), hp + Vector2(16.0, -19.0)])
		_cel(ci, [hp + Vector2(-4.0, -12.0), hp + Vector2(-2.0 + sin(t * 5.0 + id) * 3.0, -30.0), hp + Vector2(4.0, -12.4)], cloth, outline, 2.0, cloth_shade, [], Color("#FFB0C0"), [hp + Vector2(-1.0, -14.0), hp + Vector2(0.0, -25.0), hp + Vector2(2.0, -14.0)])
	else:
		var plume_sway := sin(t * 5.0 + id) * 3.0
		_cel(ci, [hp + Vector2(-3.4, -12.0), hp + Vector2(-1.0 + plume_sway, -26.0), hp + Vector2(3.6, -12.4)], cloth, outline, 2.0, cloth_shade, [], Color("#FFB0C0"), [hp + Vector2(-1.6, -13.0), hp + Vector2(-0.6 + plume_sway * 0.6, -23.0), hp + Vector2(1.4, -13.0)])
	if state == "telegraph":
		ci.draw_arc(Vector2(0.0, -30.0), 32.0, 0.0, TAU, 26, NgeActionArt.with_a(pal["hp"], 0.85), 3.4, true)
		ci.draw_arc(Vector2(0.0, -30.0), 38.0 + sin(t * 12.0) * 2.0, 0.0, TAU, 26, NgeActionArt.with_a(pal["hp"], 0.4), 2.0, true)
	var _sc := sc

static func _draw_boot(ci: CanvasItem, p: Vector2, side: float, outline: Color) -> void:
	var pts := PackedVector2Array([
		p + Vector2(-7.0 * side, -2.0), p + Vector2(7.0, -2.0),
		p + Vector2(8.4, 6.4), p + Vector2(-10.0 * side, 7.4), p + Vector2(-14.0 * side, 3.6),
	])
	ci.draw_colored_polygon(pts, Color("#3A2A6E"))
	ci.draw_polyline(NgeActionArt.closed(pts), outline, 2.2, true)
	ci.draw_line(p + Vector2(-6.0, 1.0), p + Vector2(7.4, 1.0), Color("#FFD24D"), 2.0, true)

static func _draw_archer(ci: CanvasItem, env: Dictionary, col: Color, anim: float, shoot_timer: float, hit: float, state: String) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var by := sin(anim * 7.0) * 1.8
	var dark := col.darkened(0.34)
	var lite := col.lightened(0.3)
	var cloak := Color("#23B8A6")
	var cloak_shade := Color("#16877E")
	_shadow(ci, 21.0, 6.6, pal["shadow"], 0.36)
	# teal cloak flowing behind
	var fl := sin(t * 4.4) * 4.0
	_cel(ci, [Vector2(-10, -64 + by), Vector2(-32 + fl, -52 + by), Vector2(-42 + fl * 1.2, -8), Vector2(-16, -20 + by)], cloak, outline, 2.4, cloak_shade, [
		Vector2(-16, -20 + by), Vector2(-42 + fl * 1.2, -8), Vector2(-30 + fl, -12), Vector2(-14, -34 + by),
	], Color("#7FF5E4"), [Vector2(-10, -62 + by), Vector2(-28 + fl, -50 + by), Vector2(-32 + fl, -34 + by), Vector2(-16, -46 + by)])
	# legs
	_limb(ci, Vector2(-6, -28 + by), Vector2(-7, -5), Color("#5A3A8E"), 6.4, outline)
	_limb(ci, Vector2(6, -28 + by), Vector2(7, -5), Color("#5A3A8E"), 6.4, outline)
	_draw_boot(ci, Vector2(-7, -5), -1.0, outline)
	_draw_boot(ci, Vector2(7, -5), 1.0, outline)
	# robe skirt + gold hem
	_cel(ci, [Vector2(-13, -42 + by), Vector2(13, -42 + by), Vector2(17, -20 + by), Vector2(-17, -20 + by)], dark, outline, 2.2, col.darkened(0.45), [
		Vector2(3, -42 + by), Vector2(13, -42 + by), Vector2(17, -20 + by), Vector2(5, -20 + by),
	])
	ci.draw_line(Vector2(-16, -22 + by), Vector2(16, -22 + by), pal["gold"], 2.4, true)
	# leather torso + diagonal strap + high-light
	var torso := [Vector2(-12, -62 + by), Vector2(12, -62 + by), Vector2(15, -48 + by), Vector2(10, -38 + by), Vector2(-10, -38 + by), Vector2(-15, -48 + by)]
	_cel(ci, torso, col, outline, 2.2, dark, [Vector2(4, -62 + by), Vector2(12, -62 + by), Vector2(15, -48 + by), Vector2(10, -38 + by), Vector2(4, -38 + by)], lite, [
		Vector2(-10, -60 + by), Vector2(-2, -60 + by), Vector2(-3, -44 + by), Vector2(-10, -44 + by),
	])
	ci.draw_line(Vector2(-11, -60 + by), Vector2(11, -42 + by), outline, 5.4, true)
	ci.draw_line(Vector2(-11, -60 + by), Vector2(11, -42 + by), Color("#FFE45C"), 2.6, true)
	ci.draw_rect(Rect2(-13.0, -43.0 + by, 26.0, 5.6), outline)
	ci.draw_rect(Rect2(-12.0, -42.0 + by, 24.0, 3.4), Color("#E0375E"))
	# quiver + arrows behind the shoulder
	ci.draw_line(Vector2(-14, -46 + by), Vector2(-21, -70 + by), outline, 10.0, true)
	ci.draw_line(Vector2(-14, -46 + by), Vector2(-21, -70 + by), Color("#B86A3A"), 6.4, true)
	for k in 3:
		var ax := -23.0 + float(k) * 3.4
		ci.draw_line(Vector2(ax, -68 + by), Vector2(ax - 2.0, -82 + by), outline, 3.4, true)
		ci.draw_line(Vector2(ax, -68 + by), Vector2(ax - 2.0, -82 + by), pal["arrow"], 1.8, true)
		ci.draw_colored_polygon(PackedVector2Array([Vector2(ax - 2.0, -81 + by), Vector2(ax - 5.4, -86 + by), Vector2(ax - 0.4, -84 + by)]), Color("#FFFFFF"))
	# bow arm + big anime bow
	var draw_k := clampf(1.0 - shoot_timer / 0.35, 0.0, 1.0)
	var bow_c := Vector2(15.0, -46.0 + by)
	_limb(ci, Vector2(11, -56 + by), bow_c + Vector2(2, -2), lite, 5.6, outline)
	ci.draw_arc(bow_c + Vector2(-4.0, 0.0), 23.0, -1.15, 1.15, 16, outline, 6.6, true)
	ci.draw_arc(bow_c + Vector2(-4.0, 0.0), 23.0, -1.15, 1.15, 16, Color("#FFD24D"), 3.4, true)
	ci.draw_arc(bow_c + Vector2(-4.0, 0.0), 23.0, -1.15, 1.15, 16, Color("#FFF7C2"), 1.2, true)
	var top_v := bow_c + Vector2(-4.0 + cos(-1.15) * 23.0, sin(-1.15) * 23.0)
	var bot_v := bow_c + Vector2(-4.0 + cos(1.15) * 23.0, sin(1.15) * 23.0)
	var nock := Vector2(bow_c.x - 4.0 - draw_k * 11.0, bow_c.y)
	ci.draw_line(top_v, nock, Color(1.0, 0.98, 0.9, 0.95), 1.6, true)
	ci.draw_line(bot_v, nock, Color(1.0, 0.98, 0.9, 0.95), 1.6, true)
	if draw_k > 0.15:
		ci.draw_line(nock, nock + Vector2(28.0, 0.0), outline, 4.2, true)
		ci.draw_line(nock, nock + Vector2(28.0, 0.0), pal["arrow"], 2.2, true)
		ci.draw_colored_polygon(PackedVector2Array([nock + Vector2(30, 0), nock + Vector2(22, -4.2), nock + Vector2(22, 4.2)]), Color("#FFFFFF"))
	# head: big eyes under a conical straw hat (斗笠) with red band
	var hp := Vector2(0.0, -72.0 + by)
	_face(ci, hp, 10.2, 11.0, SKIN, SKIN_SHADE, outline)
	_eye(ci, hp + Vector2(-4.2, 1.6), 3.1, 3.7, Color("#23B8A6"), outline, 0.2, 0.4)
	_eye(ci, hp + Vector2(4.2, 1.6), 3.1, 3.7, Color("#23B8A6"), outline, 0.2, 0.4)
	ci.draw_line(hp + Vector2(-7.6, -4.0), hp + Vector2(-1.6, -5.6), outline, 1.8, true)
	ci.draw_line(hp + Vector2(7.6, -4.0), hp + Vector2(1.6, -5.6), outline, 1.8, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-2.0, 7.0), hp + Vector2(0.0, 7.8), hp + Vector2(2.0, 7.0)]), Color("#8A3A50"), 1.4, true)
	# hat (cream cone, outline, red band, highlight)
	_cel(ci, [hp + Vector2(-24, -7.4), hp + Vector2(-11, -14), hp + Vector2(0, -27), hp + Vector2(11, -14), hp + Vector2(24, -7.4)], Color("#FFE9B8"), outline, 2.4, Color("#E9B872"), [
		hp + Vector2(2, -27), hp + Vector2(11, -14), hp + Vector2(24, -7.4), hp + Vector2(6, -7.4),
	], Color("#FFFBE8"), [hp + Vector2(-6, -16), hp + Vector2(0, -25), hp + Vector2(2, -15)])
	ci.draw_line(hp + Vector2(-20, -8.6), hp + Vector2(20, -8.6), Color("#E0375E"), 4.0, true)
	ci.draw_circle(hp + Vector2(0, -27), 3.6, outline)
	ci.draw_circle(hp + Vector2(0, -27), 2.4, pal["gold"])
	if state == "telegraph":
		ci.draw_arc(Vector2(0.0, -30.0), 30.0, 0.0, TAU, 24, NgeActionArt.with_a(pal["hp"], 0.8), 3.0, true)

static func _draw_cavalry(ci: CanvasItem, env: Dictionary, col: Color, anim: float, state: String, charge_dir: Vector2, hit: float) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	# black-blue anime steed with white blaze + blue mane
	var horse := Color("#3B2F86")
	var horse_dark := Color("#261C62")
	var horse_hi := Color("#6A5BD6")
	var dark := col.darkened(0.34)
	var lite := col.lightened(0.3)
	_shadow(ci, 40.0, 11.5, pal["shadow"], 0.40)
	if state == "charge":
		NgeActionArt.ellipse(ci, 0.0, 1.0, 48.0, 14.0, NgeActionArt.with_a(pal["hp"], 0.30), 20)
		for k in 4:
			ci.draw_line(Vector2(-50.0 - float(k) * 10.0, -20.0 - float(k) * 12.0), Vector2(-84.0 - float(k) * 16.0, -20.0 - float(k) * 12.0), NgeActionArt.with_a(Color("#FFF3B0"), 0.75 - float(k) * 0.12), 3.6, true)
			ci.draw_line(Vector2(-30.0 - float(k) * 6.0, -44.0 - float(k) * 9.0), Vector2(-62.0 - float(k) * 12.0, -44.0 - float(k) * 9.0), NgeActionArt.with_a(Color("#9FF0FF"), 0.6 - float(k) * 0.1), 2.6, true)
	elif state == "telegraph":
		ci.draw_arc(Vector2(0.0, -30.0), 40.0, 0.0, TAU, 28, NgeActionArt.with_a(pal["hp"], 0.88), 3.6, true)
		ci.draw_arc(Vector2(0.0, -30.0), 46.0 + sin(t * 13.0) * 3.0, 0.0, TAU, 28, NgeActionArt.with_a(pal["hp"], 0.4), 2.2, true)
		var cd := Vector2(charge_dir.x, -charge_dir.y)
		if cd.length() > 0.01:
			cd = cd.normalized()
			var pd := Vector2(-cd.y, cd.x)
			_cel(ci, [Vector2(0, -8) + cd * 50.0, Vector2(0, -8) + cd * 26.0 + pd * 11.0, Vector2(0, -8) + cd * 26.0 - pd * 11.0], Color("#FFE45C"), outline, 2.0, Color(0, 0, 0, 0), [], Color("#FFFFFF"), [Vector2(0, -8) + cd * 46.0, Vector2(0, -8) + cd * 30.0 + pd * 5.0, Vector2(0, -8) + cd * 30.0 - pd * 5.0])
	var by := sin(anim * 11.0) * 2.0
	var gal := sin(anim * 11.0) * 0.5
	# horse legs (4, animated gallop) with thick outline
	for k in 4:
		var lx := -22.0 + float(k) * 15.0
		var sw := sin(anim * 11.0 + float(k) * 1.7) * 5.0
		if k == 0 or k == 3:
			lx += sw
		else:
			lx -= sw
		var knee := Vector2(lx + sw * 0.4, -16.0 + by * 0.4)
		_limb(ci, Vector2(-22.0 + float(k) * 15.0, -22.0 + by), knee, horse_dark, 6.0, outline)
		_limb(ci, knee, Vector2(lx * 1.08, 0.0), horse_dark, 5.2, outline)
		ci.draw_circle(Vector2(lx * 1.08, 0.0), 4.2, outline)
		ci.draw_circle(Vector2(lx * 1.08, 0.0), 2.6, Color("#FFE45C"))
	# tail (blue plume)
	_cel(ci, [Vector2(-30.0, -38.0 + by), Vector2(-48.0 + sin(t * 6.0) * 4.0, -40.0), Vector2(-58.0 + sin(t * 6.0) * 5.0, -14.0), Vector2(-40.0, -22.0)], Color("#2FA8FF"), outline, 2.2, Color("#1E6FD0"), [], Color("#9FF0FF"), [Vector2(-34.0, -36.0 + by), Vector2(-46.0, -38.0), Vector2(-50.0, -22.0)])
	# horse body
	NgeActionArt.ellipse(ci, -2.0, -32.0 + by, 31.0, 16.0, outline, 22)
	NgeActionArt.ellipse(ci, -2.0, -32.0 + by, 29.0, 14.0, horse, 20)
	NgeActionArt.ellipse(ci, -7.0, -37.0 + by, 17.0, 6.6, horse_hi, 16)
	NgeActionArt.ellipse(ci, 2.0, -24.0 + by, 20.0, 6.0, horse_dark, 14)
	# saddle cloth (vivid cloth + gold trim + star)
	_cel(ci, [Vector2(-16, -45 + by), Vector2(12, -45 + by), Vector2(15, -22 + by), Vector2(-14, -22 + by)], col, outline, 2.2, dark, [Vector2(4, -45 + by), Vector2(12, -45 + by), Vector2(15, -22 + by), Vector2(6, -22 + by)], lite, [Vector2(-13, -43 + by), Vector2(-2, -43 + by), Vector2(-2, -32 + by), Vector2(-12, -32 + by)])
	ci.draw_line(Vector2(-14, -23 + by), Vector2(14, -23 + by), gold, 2.6, true)
	NgeActionArt.sparkle(ci, Vector2(0, -33 + by), 5.0, Color("#FFE45C"), 0.2)
	# neck + head
	_cel(ci, [Vector2(16, -39 + by), Vector2(34, -66 + by), Vector2(44, -61 + by), Vector2(27, -28 + by)], horse, outline, 2.2, horse_dark, [Vector2(27, -30 + by), Vector2(44, -61 + by), Vector2(37, -52 + by), Vector2(26, -40 + by)], horse_hi, [Vector2(22, -42 + by), Vector2(34, -62 + by), Vector2(37, -56 + by), Vector2(27, -40 + by)])
	_cel(ci, [Vector2(36, -70 + by), Vector2(56, -59 + by + gal), Vector2(52, -48 + by + gal), Vector2(36, -55 + by)], horse, outline, 2.2, horse_dark, [Vector2(40, -53 + by), Vector2(52, -48 + by + gal), Vector2(56, -59 + by + gal), Vector2(46, -56 + by)], horse_hi, [Vector2(42, -66 + by), Vector2(50, -62 + by), Vector2(48, -56 + by), Vector2(41, -58 + by)])
	# white blaze on the nose + ears + big anime eye
	_cel(ci, [Vector2(46, -66 + by), Vector2(54, -60 + by + gal), Vector2(50, -50 + by + gal), Vector2(45, -53 + by)], Color("#FFFFFF"), outline, 1.6)
	_cel(ci, [Vector2(36, -70 + by), Vector2(33, -82 + by), Vector2(41, -72 + by)], horse, outline, 2.0, Color(0, 0, 0, 0), [], horse_hi, [Vector2(36, -72 + by), Vector2(34.6, -79 + by), Vector2(38, -73 + by)])
	_cel(ci, [Vector2(42, -71 + by), Vector2(43, -82 + by), Vector2(48, -70 + by)], horse, outline, 2.0, Color(0, 0, 0, 0), [], horse_hi, [Vector2(43, -72 + by), Vector2(43.4, -79 + by), Vector2(45.4, -72 + by)])
	_eye(ci, Vector2(45.0, -60.0 + by + gal), 3.4, 4.0, Color("#FF4D7A"), outline, 0.4, 0.6)
	# blue mane strands
	for k in 4:
		_cel(ci, [Vector2(27.0 + float(k) * 4.0, -58.0 - float(k) * 4.0 + by), Vector2(18.0 + float(k) * 4.0 + sin(t * 7.0 + float(k)) * 2.0, -50.0 - float(k) * 4.0 + by), Vector2(25.0 + float(k) * 4.0, -52.0 - float(k) * 4.0 + by)], Color("#2FA8FF"), outline, 1.8, Color("#1E6FD0"), [])
	# rider: purple anime armor + big eyes + helmet with crimson plume + spear
	var rb := by * 1.2
	_cel(ci, [Vector2(-9, -68 + rb), Vector2(11, -68 + rb), Vector2(13, -50 + rb), Vector2(-7, -46 + rb)], col, outline, 2.2, dark, [Vector2(3, -68 + rb), Vector2(11, -68 + rb), Vector2(13, -50 + rb), Vector2(3, -47 + rb)], lite, [Vector2(-7, -66 + rb), Vector2(-1, -66 + rb), Vector2(-1, -50 + rb), Vector2(-6, -49 + rb)])
	ci.draw_line(Vector2(-7, -57 + rb), Vector2(11, -57 + rb), outline, 1.8, true)
	ci.draw_line(Vector2(-6, -55.6 + rb), Vector2(11, -55.6 + rb), gold, 2.2, true)
	var rhp := Vector2(1.0, -79.0 + rb)
	_face(ci, rhp, 9.6, 10.4, SKIN, SKIN_SHADE, outline)
	_eye(ci, rhp + Vector2(-4.0, 1.4), 3.0, 3.5, Color("#FFD24D"), outline, 0.2, 0.6)
	_eye(ci, rhp + Vector2(4.0, 1.4), 3.0, 3.5, Color("#FFD24D"), outline, 0.2, 0.6)
	_cel(ci, [rhp + Vector2(-11.6, 0.0), rhp + Vector2(-10.4, -7.6), rhp + Vector2(0.0, -12.4), rhp + Vector2(10.4, -7.6), rhp + Vector2(11.6, 0.0)], dark, outline, 2.0, col.darkened(0.5), [], lite, [rhp + Vector2(-8.0, -6.0), rhp + Vector2(-2.0, -10.4), rhp + Vector2(-1.0, -7.0)])
	ci.draw_rect(Rect2(rhp.x - 11.4, rhp.y - 2.8, 22.8, 4.6), outline)
	ci.draw_rect(Rect2(rhp.x - 10.2, rhp.y - 2.0, 20.4, 2.8), gold)
	_cel(ci, [rhp + Vector2(-3.6, -11.4), rhp + Vector2(-1.0 + sin(t * 6.0) * 3.0, -26.0), rhp + Vector2(3.8, -11.4)], Color("#FF3D63"), outline, 2.0, Color("#C42250"), [])
	_limb(ci, Vector2(8, -64 + rb), Vector2(19, -59 + rb), lite, 5.8, outline)
	var st_tip := Vector2(44.0, -102.0 + rb)
	ci.draw_line(Vector2(9.0, -40.0 + rb), st_tip, outline, 6.6, true)
	ci.draw_line(Vector2(9.0, -40.0 + rb), st_tip, pal["spear"], 3.2, true)
	ci.draw_line(Vector2(9.0, -40.0 + rb), st_tip, Color("#FFFFFF"), 1.2, true)
	ci.draw_colored_polygon(PackedVector2Array([st_tip + Vector2(2, 12), st_tip + Vector2(4, -4), st_tip + Vector2(-4, 1)]), Color("#FFFFFF"))
	ci.draw_polyline(PackedVector2Array([st_tip + Vector2(2, 12), st_tip + Vector2(4, -4), st_tip + Vector2(-4, 1)]), outline, 2.0, true)
	ci.draw_circle(st_tip + Vector2(1, 2), 4.4, outline)
	ci.draw_circle(st_tip + Vector2(1, 2), 3.0, gold)
	var _hit := hit

static func _draw_carrier(ci: CanvasItem, env: Dictionary, col: Color, anim: float, hit: float, state: String) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var steel: Color = pal["spear"]
	var gold: Color = pal["gold"]
	var sword_col: Color = pal["sword"]
	var by := sin(anim * 7.0) * 2.0
	var stride := anim * 9.0
	var sw := sin(stride)
	var dark := col.darkened(0.36)
	var lite := col.lightened(0.32)
	var white := Color("#F2F7FF")
	var white_shade := Color("#B3C6F4")
	_shadow(ci, 31.0, 9.4, pal["shadow"], 0.40)
	# long flowing white-blue cape (cel shaded, gold hem)
	var fl := sin(t * 4.6) * 5.0
	var cape_pts := [Vector2(-10, -88 + by), Vector2(-40 + fl, -74 + by), Vector2(-58 + fl * 1.3, -24 + by), Vector2(-50 + fl * 1.6, 12), Vector2(-18, 4), Vector2(-20, -40 + by)]
	_cel(ci, cape_pts, white, outline, 2.6, white_shade, [Vector2(-20, -40 + by), Vector2(-50 + fl * 1.6, 12), Vector2(-18, 4), Vector2(-24, -40 + by)], Color("#FFFFFF"), [Vector2(-12, -86 + by), Vector2(-38 + fl, -72 + by), Vector2(-52 + fl * 1.2, -30 + by), Vector2(-36, -40 + by)])
	ci.draw_polyline(PackedVector2Array([Vector2(-58 + fl * 1.3, -24 + by), Vector2(-50 + fl * 1.6, 12), Vector2(-18, 4)]), NgeActionArt.with_a(gold, 0.96), 2.8, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-44 + fl * 1.1, -56 + by), Vector2(-52 + fl * 1.4, -14 + by)]), NgeActionArt.with_a(col, 0.85), 3.0, true)
	# legs (blue-white armor + pointed boots)
	_draw_hero_leg(ci, Vector2(-9 + sw * 5.0, -46.0), -15.0, -1.0, outline, white, white_shade, dark, col.darkened(0.5), gold, 1.0)
	_draw_hero_leg(ci, Vector2(9 - sw * 5.0, -46.0), -15.0, 1.0, outline, white, white_shade, dark, col.darkened(0.5), gold, 1.0)
	# tasset skirt + blue front tabard
	_cel(ci, [Vector2(-21, -64 + by), Vector2(-5, -62 + by), Vector2(-4, -34 + by), Vector2(-25, -32 + by)], white, outline, 2.2, white_shade, [Vector2(-14, -63 + by), Vector2(-5, -62 + by), Vector2(-4, -34 + by), Vector2(-16, -33 + by)])
	_cel(ci, [Vector2(21, -64 + by), Vector2(5, -62 + by), Vector2(4, -34 + by), Vector2(25, -32 + by)], white, outline, 2.2, white_shade, [Vector2(14, -63 + by), Vector2(5, -62 + by), Vector2(4, -34 + by), Vector2(16, -33 + by)])
	ci.draw_line(Vector2(-24, -32 + by), Vector2(-4, -34 + by), gold, 2.6, true)
	ci.draw_line(Vector2(24, -32 + by), Vector2(4, -34 + by), gold, 2.6, true)
	_cel(ci, [Vector2(-8, -63 + by), Vector2(8, -63 + by), Vector2(10, -24 + by), Vector2(0, -17 + by), Vector2(-10, -24 + by)], col, outline, 2.2, dark, [Vector2(3, -63 + by), Vector2(8, -63 + by), Vector2(10, -24 + by), Vector2(0, -17 + by), Vector2(2, -38 + by)], lite, [Vector2(-6, -60 + by), Vector2(-1, -60 + by), Vector2(-1, -30 + by), Vector2(-7, -26 + by)])
	# torso: blue-white armor with silver highlights + gold trim + glowing emblem
	var torso := [Vector2(-18, -90 + by), Vector2(18, -90 + by), Vector2(22, -74 + by), Vector2(16, -60 + by), Vector2(-16, -60 + by), Vector2(-22, -74 + by)]
	_cel(ci, torso, col, outline, 2.4, dark, [Vector2(8, -90 + by), Vector2(18, -90 + by), Vector2(22, -74 + by), Vector2(16, -60 + by), Vector2(7, -60 + by)], lite, [Vector2(-16, -88 + by), Vector2(-3, -88 + by), Vector2(-5, -64 + by), Vector2(-15, -64 + by), Vector2(-20, -74 + by)])
	ci.draw_line(Vector2(-13, -82 + by), Vector2(13, -82 + by), NgeActionArt.with_a(white, 0.9), 1.8, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-12, -90 + by), Vector2(0, -78 + by), Vector2(12, -90 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-12, -90 + by), Vector2(0, -78 + by), Vector2(12, -90 + by)]), gold, 3.2, true)
	ci.draw_circle(Vector2(0.0, -73 + by), 8.0, outline)
	ci.draw_circle(Vector2(0.0, -73 + by), 6.4, gold)
	ci.draw_circle(Vector2(0.0, -73 + by), 4.4, sword_col)
	NgeActionArt.sparkle(ci, Vector2(-1.4, -74.6 + by), 2.6, Color("#FFFFFF"), 0.3)
	# pauldrons
	_cel(ci, [Vector2(-18, -92 + by), Vector2(-35, -87 + by), Vector2(-40, -72 + by), Vector2(-24, -65 + by), Vector2(-14, -78 + by)], white, outline, 2.4, white_shade, [Vector2(-25, -67 + by), Vector2(-40, -72 + by), Vector2(-35, -87 + by), Vector2(-26, -80 + by)], Color("#FFFFFF"), [Vector2(-19, -90 + by), Vector2(-31, -85 + by), Vector2(-34, -77 + by), Vector2(-22, -75 + by)])
	_cel(ci, [Vector2(18, -92 + by), Vector2(35, -87 + by), Vector2(40, -72 + by), Vector2(24, -65 + by), Vector2(14, -78 + by)], white, outline, 2.4, white_shade, [Vector2(25, -67 + by), Vector2(40, -72 + by), Vector2(35, -87 + by), Vector2(26, -80 + by)], Color("#FFFFFF"), [Vector2(19, -90 + by), Vector2(31, -85 + by), Vector2(34, -77 + by), Vector2(22, -75 + by)])
	ci.draw_polyline(PackedVector2Array([Vector2(-38, -73 + by), Vector2(-24, -65 + by)]), outline, 5.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-38, -73 + by), Vector2(-24, -65 + by)]), gold, 2.8, true)
	ci.draw_polyline(PackedVector2Array([Vector2(38, -73 + by), Vector2(24, -65 + by)]), outline, 5.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(38, -73 + by), Vector2(24, -65 + by)]), gold, 2.8, true)
	# left arm
	_limb(ci, Vector2(-24, -82 + by), Vector2(-30, -66 + by), col.darkened(0.2), 8.4, outline)
	_limb(ci, Vector2(-30, -66 + by), Vector2(-19, -56 + by), white, 8.0, outline)
	ci.draw_circle(Vector2(-19, -55 + by), 4.6, outline)
	ci.draw_circle(Vector2(-19, -55 + by), 3.4, SKIN)
	# head: anime male swordsman — long blue hair, sharp eyes, confident smirk
	var hp := Vector2(0.0, -109.0 + by)
	var hsl := sin(t * 3.8) * 4.0
	# long hair behind (dark royal blue with cyan highlight)
	_cel(ci, [hp + Vector2(-13, -12), hp + Vector2(-26 + hsl * 0.3, -8), hp + Vector2(-36 + hsl, 22), hp + Vector2(-26 + hsl * 1.2, 44), hp + Vector2(-16 + hsl * 0.6, 26), hp + Vector2(-12, 4)], Color("#2558D8"), outline, 2.4, Color("#183A9E"), [hp + Vector2(-20, 4), hp + Vector2(-30 + hsl, 24), hp + Vector2(-26 + hsl * 1.2, 44), hp + Vector2(-18 + hsl * 0.6, 26)], Color("#7FA8FF"), [hp + Vector2(-14, -8), hp + Vector2(-24 + hsl * 0.3, 0), hp + Vector2(-30 + hsl * 0.8, 20), hp + Vector2(-20, 10)])
	_face(ci, hp, 13.8, 15.2, SKIN, SKIN_SHADE, outline)
	_eye(ci, hp + Vector2(-6.0, 1.4), 4.2, 4.9, Color("#36B8FF"), outline, 0.4, 0.4)
	_eye(ci, hp + Vector2(6.0, 1.4), 4.2, 4.9, Color("#36B8FF"), outline, 0.4, 0.4)
	ci.draw_line(hp + Vector2(-10.6, -6.0), hp + Vector2(-2.2, -8.2), outline, 2.2, true)
	ci.draw_line(hp + Vector2(10.6, -6.0), hp + Vector2(2.2, -8.2), outline, 2.2, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-3.0, 9.2), hp + Vector2(0.6, 10.4), hp + Vector2(3.6, 8.6)]), Color("#A8445A"), 1.8, true)
	# blue bangs (swept) + side locks
	_cel(ci, [hp + Vector2(-15.0, -4), hp + Vector2(-14.0, -13), hp + Vector2(-6.0, -20.6), hp + Vector2(4.0, -21.6), hp + Vector2(13.0, -18.6), hp + Vector2(15.4, -10.0), hp + Vector2(15.6, -2.0), hp + Vector2(10.0, -8.0), hp + Vector2(6.4, -0.4), hp + Vector2(1.6, -8.4), hp + Vector2(-2.4, 0.6), hp + Vector2(-7.4, -8.0), hp + Vector2(-11.0, -1.0)], Color("#2558D8"), outline, 2.2, Color("#183A9E"), [hp + Vector2(1.6, -8.4), hp + Vector2(6.4, -0.4), hp + Vector2(10.0, -8.0), hp + Vector2(15.6, -2.0), hp + Vector2(15.4, -10.0), hp + Vector2(8.0, -13.0)], Color("#8FB8FF"), [hp + Vector2(-10.0, -15.0), hp + Vector2(-4.0, -19.6), hp + Vector2(3.0, -20.6), hp + Vector2(-1.0, -15.0)])
	_cel(ci, [hp + Vector2(-15.8, -5), hp + Vector2(-11.4, -6), hp + Vector2(-12.4, 8.0), hp + Vector2(-15.6, 2.0)], Color("#2558D8"), outline, 1.8, Color("#183A9E"), [])
	_cel(ci, [hp + Vector2(15.8, -5), hp + Vector2(11.4, -6), hp + Vector2(12.4, 8.0), hp + Vector2(15.6, 2.0)], Color("#2558D8"), outline, 1.8, Color("#183A9E"), [])
	# gold headband + blue gem (he is a swordsman, no helmet)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-14.6, -10.0), hp + Vector2(0.0, -14.4), hp + Vector2(14.6, -10.0)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-14.6, -10.0), hp + Vector2(0.0, -14.4), hp + Vector2(14.6, -10.0)]), gold, 3.2, true)
	ci.draw_circle(hp + Vector2(0.0, -12.6), 4.2, outline)
	ci.draw_circle(hp + Vector2(0.0, -12.6), 3.0, sword_col)
	NgeActionArt.sparkle(ci, hp + Vector2(-1.4, -13.8), 2.2, Color("#FFFFFF"), 0.3)
	# sword arm + glowing 青釭剑
	_limb(ci, Vector2(22, -82 + by), Vector2(31, -68 + by), col, 8.4, outline)
	var hand := Vector2(33.0, -64.0 + by)
	_limb(ci, Vector2(31, -68 + by), hand, white, 8.0, outline)
	ci.draw_circle(hand, 5.4, outline)
	ci.draw_circle(hand, 4.0, gold)
	var sw_ang := -0.95 if state != "attack" else -0.55
	var blade_dir := Vector2(cos(sw_ang), sin(sw_ang))
	var b0 := hand + blade_dir * 8.0
	var b1 := hand + blade_dir * 64.0
	var bperp := Vector2(-blade_dir.y, blade_dir.x)
	_glow(ci, b1 - blade_dir * 16.0, 26.0, sword_col)
	ci.draw_line(hand - blade_dir * 12.0, b0, outline, 7.0, true)
	ci.draw_line(hand - blade_dir * 12.0, b0, Color("#1B2A70"), 4.0, true)
	var blade := PackedVector2Array([b0 + bperp * 5.2, b1, b0 - bperp * 5.2, b0 - blade_dir * 4.0])
	ci.draw_colored_polygon(blade, Color("#FFFFFF"))
	ci.draw_colored_polygon(PackedVector2Array([b0 + bperp * 5.2, b1, b0, b0 - blade_dir * 4.0]), Color("#9FF2FF"))
	ci.draw_polyline(NgeActionArt.closed(blade), outline, 2.2, true)
	ci.draw_line(b0, b1, Color(1.0, 1.0, 1.0, 0.95), 2.6, true)
	# gold sword guard + pommel
	ci.draw_line(b0 - bperp * 9.0, b0 + bperp * 9.0, outline, 7.0, true)
	ci.draw_line(b0 - bperp * 8.0, b0 + bperp * 8.0, gold, 4.0, true)
	ci.draw_circle(hand - blade_dir * 13.0, 4.8, outline)
	ci.draw_circle(hand - blade_dir * 13.0, 3.4, gold)
	var sg := 0.5 + 0.5 * sin(t * 8.0)
	ci.draw_arc(b1 - blade_dir * 20.0, 28.0, sw_ang - 0.95, sw_ang + 0.95, 16, NgeActionArt.with_a(sword_col, 0.65 + 0.25 * sg), 5.0, true)
	ci.draw_arc(b1 - blade_dir * 20.0, 28.0, sw_ang - 0.7, sw_ang + 0.7, 14, Color(1.0, 1.0, 1.0, 0.7), 2.0, true)
	NgeActionArt.sparkle(ci, b1, 12.0 + sg * 4.0, Color(1.0, 1.0, 1.0, 0.95), t * 1.2)
	var _steel := steel

# ---------------------------------------------------------------- Boss 张郃

static func draw_boss(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, boss: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var base_col: Color = pal["boss"]
	var gold: Color = pal["gold"]
	var steel: Color = pal["spear"]
	var sword_col: Color = pal["sword"]
	var hit := clampf(float(boss.get("hit_flash", 0.0)) / 0.2, 0.0, 1.0)
	if hit > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.6)
	var phase := int(st.get("phase", 0))
	var state := str(boss.get("state", "chase"))
	var anim := float(boss.get("anim", 0.0))
	var by := sin(anim * 5.0) * 2.6
	var dark := base_col.darkened(0.42)
	var mid := base_col.darkened(0.16)
	var lite := base_col.lightened(0.30)
	var gold_shade := gold.darkened(0.32)
	var pale := Color("#FFE8E2")
	var hair_col := Color("#E6DCFF")
	var hair_shade := Color("#A795F0")
	# ground shadow + pulsing purple aura rings
	_shadow(ci, 56.0, 15.5, pal["shadow"], 0.42)
	var pulse := 0.5 + 0.5 * sin(t * 3.4)
	NgeActionArt.ellipse(ci, 0.0, 2.0, 68.0 + pulse * 8.0, 21.0 + pulse * 3.0, NgeActionArt.with_a(base_col, 0.30), 24)
	ci.draw_arc(Vector2(0.0, 2.0), 64.0 + pulse * 6.0, 0.0, TAU, 36, NgeActionArt.with_a(lite, 0.85), 3.4, true)
	for k in 2:
		var ang0 := t * (0.8 + 0.3 * float(k)) * (1.0 if k == 0 else -1.0)
		ci.draw_arc(Vector2(0.0, -58.0), 82.0 + float(k) * 12.0, ang0, ang0 + 1.5, 18, NgeActionArt.with_a(lite, 0.75), 4.0, true)
		ci.draw_arc(Vector2(0.0, -58.0), 82.0 + float(k) * 12.0, ang0 + PI, ang0 + PI + 1.5, 18, NgeActionArt.with_a(gold, 0.75), 3.4, true)
	# phase 2 rising vivid purple-pink flames
	if phase >= 2:
		for k in 5:
			var fx := -46.0 + float(k) * 23.0
			var fh := 46.0 + 16.0 * sin(t * 6.0 + float(k) * 1.4)
			var sway := sin(t * 5.0 + float(k)) * 7.0
			_cel(ci, [Vector2(fx - 10.0, -4.0), Vector2(fx - 4.0 + sway * 0.4, -4.0 - fh * 0.6), Vector2(fx + sway, -4.0 - fh), Vector2(fx + 5.0 + sway * 0.4, -4.0 - fh * 0.55), Vector2(fx + 10.0, -4.0)], Color("#D85BFF"), outline, 2.0, Color("#9A2BE8"), [Vector2(fx, -4.0), Vector2(fx + sway, -4.0 - fh), Vector2(fx + 5.0 + sway * 0.4, -4.0 - fh * 0.55), Vector2(fx + 4.0, -4.0)], Color("#FFD0FF"), [Vector2(fx - 3.0, -6.0), Vector2(fx + sway * 0.6, -4.0 - fh * 0.5), Vector2(fx + 2.0, -6.0)])
	# long tattered purple-gold cape flowing behind
	var fl := sin(t * 3.6) * 7.0
	_cel(ci, [Vector2(-26, -128 + by), Vector2(-70 + fl, -102 + by), Vector2(-94 + fl * 1.4, -34 + by), Vector2(-80 + fl * 1.6, 24), Vector2(-52, 4), Vector2(-44, -52 + by)], dark, outline, 3.0, base_col.darkened(0.55), [
		Vector2(-44, -52 + by), Vector2(-80 + fl * 1.6, 24), Vector2(-52, 4), Vector2(-52, -40 + by),
	], mid.lightened(0.2), [Vector2(-30, -126 + by), Vector2(-66 + fl, -100 + by), Vector2(-86 + fl * 1.2, -44 + by), Vector2(-66, -58 + by)])
	ci.draw_polyline(PackedVector2Array([Vector2(-94 + fl * 1.4, -34 + by), Vector2(-80 + fl * 1.6, 24), Vector2(-52, 4)]), outline, 5.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-94 + fl * 1.4, -34 + by), Vector2(-80 + fl * 1.6, 24), Vector2(-52, 4)]), gold, 2.8, true)
	# front inner cape panel
	_cel(ci, [Vector2(-14, -126 + by), Vector2(32, -114 + by), Vector2(44 + fl * 0.6, -40 + by), Vector2(10, -52 + by)], base_col.darkened(0.3), outline, 2.6, dark, [Vector2(12, -52 + by), Vector2(44 + fl * 0.6, -40 + by), Vector2(32, -80 + by), Vector2(10, -86 + by)], mid, [Vector2(-10, -122 + by), Vector2(22, -112 + by), Vector2(30, -86 + by), Vector2(-4, -84 + by)])
	# legs: dark purple greaves + gold knees + pointed boots
	_draw_boss_leg(ci, Vector2(-17.0, -64.0), outline, dark, mid, gold, gold_shade)
	_draw_boss_leg(ci, Vector2(17.0, -64.0), outline, dark, mid, gold, gold_shade)
	# tasset skirt armor with gold trims
	_cel(ci, [Vector2(-37, -86 + by), Vector2(-10, -84 + by), Vector2(-8, -46 + by), Vector2(-42, -42 + by)], mid, outline, 2.8, dark, [Vector2(-20, -85 + by), Vector2(-10, -84 + by), Vector2(-8, -46 + by), Vector2(-24, -44 + by)], lite, [Vector2(-34, -84 + by), Vector2(-18, -83 + by), Vector2(-18, -52 + by), Vector2(-36, -50 + by)])
	_cel(ci, [Vector2(37, -86 + by), Vector2(10, -84 + by), Vector2(8, -46 + by), Vector2(42, -42 + by)], mid, outline, 2.8, dark, [Vector2(20, -85 + by), Vector2(10, -84 + by), Vector2(8, -46 + by), Vector2(24, -44 + by)], lite, [Vector2(34, -84 + by), Vector2(18, -83 + by), Vector2(18, -52 + by), Vector2(36, -50 + by)])
	_cel(ci, [Vector2(-11, -84 + by), Vector2(11, -84 + by), Vector2(12, -38 + by), Vector2(0, -28 + by), Vector2(-12, -38 + by)], base_col.darkened(0.2), outline, 2.6, dark, [Vector2(3, -84 + by), Vector2(11, -84 + by), Vector2(12, -38 + by), Vector2(0, -28 + by), Vector2(2, -50 + by)], mid, [Vector2(-8, -82 + by), Vector2(-2, -82 + by), Vector2(-2, -40 + by), Vector2(-9, -42 + by)])
	ci.draw_line(Vector2(-42, -42 + by), Vector2(-8, -46 + by), gold, 3.0, true)
	ci.draw_line(Vector2(42, -42 + by), Vector2(8, -46 + by), gold, 3.0, true)
	ci.draw_line(Vector2(-12, -38 + by), Vector2(0, -28 + by), gold, 2.6, true)
	ci.draw_line(Vector2(12, -38 + by), Vector2(0, -28 + by), gold, 2.6, true)
	# massive torso (purple armor, bright highlight, gold seams)
	var torso := [Vector2(-33, -124 + by), Vector2(33, -124 + by), Vector2(39, -98 + by), Vector2(26, -72 + by), Vector2(-26, -72 + by), Vector2(-39, -98 + by)]
	_cel(ci, torso, mid, outline, 3.0, dark, [Vector2(12, -124 + by), Vector2(33, -124 + by), Vector2(39, -98 + by), Vector2(26, -72 + by), Vector2(12, -72 + by)], lite, [Vector2(-30, -122 + by), Vector2(-6, -122 + by), Vector2(-8, -76 + by), Vector2(-24, -76 + by), Vector2(-36, -98 + by)])
	for k in 2:
		var ly := -110.0 + float(k) * 16.0 + by
		ci.draw_line(Vector2(-28, ly), Vector2(28, ly), NgeActionArt.with_a(dark, 0.9), 2.2, true)
		ci.draw_line(Vector2(-28, ly - 2.0), Vector2(28, ly - 2.0), NgeActionArt.with_a(lite, 0.55), 1.4, true)
	# gold chest emblem (lotus / star) with magenta core
	ci.draw_circle(Vector2(0.0, -102 + by), 15.0, outline)
	ci.draw_circle(Vector2(0.0, -102 + by), 12.6, gold)
	ci.draw_circle(Vector2(0.0, -102 + by), 9.4, base_col.darkened(0.55))
	NgeActionArt.sparkle(ci, Vector2(0.0, -102 + by), 9.0, Color("#FF5EA8"), t * 0.6)
	ci.draw_circle(Vector2(0.0, -102 + by), 3.4, Color("#FFE4FF"))
	# gold collar V + belt
	ci.draw_polyline(PackedVector2Array([Vector2(-21, -124 + by), Vector2(0, -108 + by), Vector2(21, -124 + by)]), outline, 7.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-21, -124 + by), Vector2(0, -108 + by), Vector2(21, -124 + by)]), gold, 4.0, true)
	ci.draw_rect(Rect2(-28.0, -84.0 + by, 56.0, 10.0), outline)
	ci.draw_rect(Rect2(-26.4, -82.6 + by, 52.8, 7.0), Color("#2A1A5E"))
	ci.draw_circle(Vector2(0.0, -79.0 + by), 7.4, outline)
	ci.draw_circle(Vector2(0.0, -79.0 + by), 5.8, gold)
	ci.draw_circle(Vector2(0.0, -79.0 + by), 3.0, Color("#FF4D8E"))
	# huge spiked pauldrons (purple + gold border + steel spikes)
	_cel(ci, [Vector2(-30, -128 + by), Vector2(-58, -120 + by), Vector2(-66, -96 + by), Vector2(-40, -86 + by), Vector2(-24, -108 + by)], lite, outline, 3.0, mid, [Vector2(-42, -88 + by), Vector2(-66, -96 + by), Vector2(-58, -120 + by), Vector2(-48, -108 + by)], Color("#FFFFFF", 0.35), [Vector2(-32, -126 + by), Vector2(-52, -118 + by), Vector2(-56, -104 + by), Vector2(-36, -104 + by)])
	_cel(ci, [Vector2(-44, -124 + by), Vector2(-62, -146 + by), Vector2(-50, -118 + by)], steel, outline, 2.4, steel.darkened(0.3), [])
	_cel(ci, [Vector2(-58, -112 + by), Vector2(-80, -120 + by), Vector2(-60, -100 + by)], steel, outline, 2.4, steel.darkened(0.3), [])
	ci.draw_polyline(PackedVector2Array([Vector2(-65, -97 + by), Vector2(-40, -86 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-65, -97 + by), Vector2(-40, -86 + by)]), gold, 3.4, true)
	_cel(ci, [Vector2(30, -128 + by), Vector2(58, -120 + by), Vector2(66, -96 + by), Vector2(40, -86 + by), Vector2(24, -108 + by)], lite, outline, 3.0, mid, [Vector2(42, -88 + by), Vector2(66, -96 + by), Vector2(58, -120 + by), Vector2(48, -108 + by)], Color("#FFFFFF", 0.35), [Vector2(32, -126 + by), Vector2(52, -118 + by), Vector2(56, -104 + by), Vector2(36, -104 + by)])
	_cel(ci, [Vector2(44, -124 + by), Vector2(62, -146 + by), Vector2(50, -118 + by)], steel, outline, 2.4, steel.darkened(0.3), [])
	_cel(ci, [Vector2(58, -112 + by), Vector2(80, -120 + by), Vector2(60, -100 + by)], steel, outline, 2.4, steel.darkened(0.3), [])
	ci.draw_polyline(PackedVector2Array([Vector2(65, -97 + by), Vector2(40, -86 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(65, -97 + by), Vector2(40, -86 + by)]), gold, 3.4, true)
	# left arm (dark purple gauntlet + gold fist guard)
	_limb(ci, Vector2(-42, -112 + by), Vector2(-52, -88 + by), mid, 12.0, outline)
	_limb(ci, Vector2(-52, -88 + by), Vector2(-39, -73 + by), lite, 11.0, outline)
	ci.draw_circle(Vector2(-39, -73 + by), 6.8, outline)
	ci.draw_circle(Vector2(-39, -73 + by), 5.2, gold)
	# ---------- head: pale handsome villain, red eyes, long silver-violet hair, gold-crowned helmet + pheasant feathers ----------
	var hp := Vector2(0.0, -142.0 + by)
	# long hair flowing behind (silver-lavender with violet shade)
	var hsw := sin(t * 3.0) * 6.0
	_cel(ci, [hp + Vector2(-15, -10), hp + Vector2(-34 + hsw * 0.3, -2), hp + Vector2(-48 + hsw, 34), hp + Vector2(-42 + hsw * 1.2, 62), hp + Vector2(-28 + hsw * 0.8, 40), hp + Vector2(-18, 10)], hair_col, outline, 2.6, hair_shade, [hp + Vector2(-26, 12), hp + Vector2(-40 + hsw, 36), hp + Vector2(-42 + hsw * 1.2, 62), hp + Vector2(-30 + hsw * 0.8, 40)], Color("#FFFFFF"), [hp + Vector2(-16, -6), hp + Vector2(-32 + hsw * 0.3, 4), hp + Vector2(-40 + hsw * 0.8, 30), hp + Vector2(-24, 16)])
	# neck + jaw
	ci.draw_rect(Rect2(-6.6, -131.0 + by, 13.2, 10.0), outline)
	ci.draw_rect(Rect2(-5.0, -131.0 + by, 10.0, 9.0), SKIN_SHADE)
	_face(ci, hp, 14.6, 16.4, pale, Color("#E8B8C8"), outline)
	# red glowing anime eyes (sharp villain) + swooping brows + smirk
	_eye(ci, hp + Vector2(-6.4, 1.6), 4.8, 5.4, Color("#FF3B5C"), outline, 0.5, 0.9)
	_eye(ci, hp + Vector2(6.4, 1.6), 4.8, 5.4, Color("#FF3B5C"), outline, 0.5, 0.9)
	ci.draw_circle(hp + Vector2(-6.6, 1.2), 1.4, Color("#FFE066"))
	ci.draw_circle(hp + Vector2(6.2, 1.2), 1.4, Color("#FFE066"))
	ci.draw_line(hp + Vector2(-11.6, -6.0), hp + Vector2(-1.6, -9.6), outline, 2.6, true)
	ci.draw_line(hp + Vector2(11.6, -6.0), hp + Vector2(1.6, -9.6), outline, 2.6, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-3.4, 9.6), hp + Vector2(1.0, 10.6), hp + Vector2(4.6, 8.4)]), Color("#A8324E"), 1.8, true)
	# long swept bangs (silver-violet)
	_cel(ci, [hp + Vector2(-15.4, -4), hp + Vector2(-14.6, -13), hp + Vector2(-6.0, -21.4), hp + Vector2(4.0, -23.0), hp + Vector2(13.6, -19.6), hp + Vector2(16.0, -10.0), hp + Vector2(15.6, -2.0), hp + Vector2(11.0, -9.4), hp + Vector2(8.2, -0.6), hp + Vector2(3.4, -8.6), hp + Vector2(-1.0, 1.4), hp + Vector2(-6.4, -8.2), hp + Vector2(-11.4, -1.0)], hair_col, outline, 2.4, hair_shade, [hp + Vector2(3.4, -8.6), hp + Vector2(8.2, -0.6), hp + Vector2(11.0, -9.4), hp + Vector2(15.6, -2.0), hp + Vector2(16.0, -10.0), hp + Vector2(8.0, -14.0)], Color("#FFFFFF"), [hp + Vector2(-10.0, -15.0), hp + Vector2(-4.0, -20.6), hp + Vector2(3.0, -22.0), hp + Vector2(-1.0, -15.0)])
	_cel(ci, [hp + Vector2(-16.2, -5), hp + Vector2(-11.8, -6), hp + Vector2(-13.0, 9.0), hp + Vector2(-16.0, 2.0)], hair_col, outline, 2.0, hair_shade, [])
	_cel(ci, [hp + Vector2(16.2, -5), hp + Vector2(11.8, -6), hp + Vector2(13.0, 9.0), hp + Vector2(16.0, 2.0)], hair_col, outline, 2.0, hair_shade, [])
	# dark purple helmet crown + gold brow band + magenta gem
	_cel(ci, [hp + Vector2(-16.0, -2.0), hp + Vector2(-15.0, -12.0), hp + Vector2(-8.0, -22.0), hp + Vector2(0.0, -25.0), hp + Vector2(8.0, -22.0), hp + Vector2(15.0, -12.0), hp + Vector2(16.0, -2.0), hp + Vector2(11.0, -9.0), hp + Vector2(0.0, -12.0), hp + Vector2(-11.0, -9.0)], dark, outline, 2.6, base_col.darkened(0.55), [hp + Vector2(4.0, -24.0), hp + Vector2(8.0, -22.0), hp + Vector2(15.0, -12.0), hp + Vector2(16.0, -2.0), hp + Vector2(8.0, -9.0)], lite, [hp + Vector2(-12.0, -10.0), hp + Vector2(-6.0, -20.0), hp + Vector2(-2.0, -20.0), hp + Vector2(-8.0, -11.0)])
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-15.0, -8.0), hp + Vector2(0.0, -12.0), hp + Vector2(15.0, -8.0)]), outline, 6.6, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-15.0, -8.0), hp + Vector2(0.0, -12.0), hp + Vector2(15.0, -8.0)]), gold, 3.6, true)
	ci.draw_circle(hp + Vector2(0.0, -9.4), 5.4, outline)
	ci.draw_circle(hp + Vector2(0.0, -9.4), 4.2, gold)
	ci.draw_colored_polygon(PackedVector2Array([hp + Vector2(0.0, -13.0), hp + Vector2(3.0, -9.4), hp + Vector2(0.0, -5.8), hp + Vector2(-3.0, -9.4)]), Color("#FF3D8E"))
	# gold crown spikes
	for sgn in [-1.0, 1.0]:
		_cel(ci, [hp + Vector2(sgn * 6.0, -22.0), hp + Vector2(sgn * 10.0, -34.0), hp + Vector2(sgn * 13.0, -21.0)], gold, outline, 2.0, gold_shade, [])
	# dual long pheasant feathers (雉翎): gold/purple segmented plumes
	var fsw := sin(t * 3.0) * 6.0
	for sgn in [-1.0, 1.0]:
		var prev := Vector2(sgn * 7.0, hp.y - 22.0)
		var fpts: Array = [prev]
		for seg in 4:
			var nxt := prev + Vector2(sgn * (12.0 + float(seg) * 2.5), -14.0 - float(seg) * 2.0) + Vector2(fsw * 0.2 * float(seg + 1), 0.0)
			if seg >= 2:
				nxt.y += 7.0 * float(seg - 1)
			fpts.append(nxt)
			prev = nxt
		for sidx in range(1, fpts.size()):
			var cseg: Color = gold if sidx % 2 == 1 else Color("#C56BFF")
			ci.draw_line(fpts[sidx - 1], fpts[sidx], outline, 8.6, true)
			ci.draw_line(fpts[sidx - 1], fpts[sidx], cseg, 5.0, true)
			ci.draw_line(fpts[sidx - 1] + Vector2(0.0, -1.2), fpts[sidx] + Vector2(0.0, -1.2), Color("#FFFFFF", 0.65), 1.4, true)
		ci.draw_circle(fpts[fpts.size() - 1], 6.4, outline)
		ci.draw_circle(fpts[fpts.size() - 1], 4.6, gold)
	# right arm + 长戟 with purple lightning
	var hand := Vector2(40.0, -94.0 + by)
	_limb(ci, Vector2(44, -114 + by), Vector2(52, -100 + by), lite, 12.0, outline)
	_limb(ci, Vector2(52, -100 + by), hand, mid, 11.0, outline)
	ci.draw_circle(hand, 7.0, outline)
	ci.draw_circle(hand, 5.4, gold)
	var shaft_bottom := Vector2(6.0, -18.0 + by)
	var shaft_top := Vector2(74.0, -178.0 + by)
	ci.draw_line(shaft_bottom, shaft_top, outline, 9.6, true)
	ci.draw_line(shaft_bottom, shaft_top, Color("#3B2A8E"), 5.4, true)
	ci.draw_line(shaft_bottom, shaft_top, gold, 2.4, true)
	ci.draw_line(shaft_bottom + Vector2(1.6, 0.0), shaft_top - Vector2(3.0, 6.0), Color("#FFF3C2", 0.8), 1.4, true)
	ci.draw_circle(shaft_top, 8.6, outline)
	ci.draw_circle(shaft_top, 6.6, gold)
	ci.draw_circle(shaft_top, 3.4, gold_shade)
	var hdir := (shaft_top - shaft_bottom).normalized()
	var hperp := Vector2(-hdir.y, hdir.x)
	var htip := shaft_top + hdir * 36.0
	# crescent blade (big, purple-white, glow)
	var hblade := PackedVector2Array([shaft_top + hdir * 4.0 + hperp * 7.0, htip, shaft_top + hdir * 4.0 - hperp * 7.0])
	ci.draw_colored_polygon(hblade, Color("#FFFFFF"))
	ci.draw_colored_polygon(PackedVector2Array([shaft_top + hdir * 4.0 + hperp * 7.0, htip, shaft_top + hdir * 4.0]), Color("#D8B4FF"))
	ci.draw_polyline(NgeActionArt.closed(hblade), outline, 2.6, true)
	ci.draw_arc(shaft_top + hdir * 14.0 + hperp * 3.0, 26.0, hdir.angle() - 1.35, hdir.angle() + 0.5, 14, outline, 8.0, true)
	ci.draw_arc(shaft_top + hdir * 14.0 + hperp * 3.0, 26.0, hdir.angle() - 1.35, hdir.angle() + 0.5, 14, Color("#C56BFF"), 5.0, true)
	ci.draw_arc(shaft_top + hdir * 14.0 + hperp * 3.0, 26.0, hdir.angle() - 1.2, hdir.angle() + 0.35, 14, Color("#FFFFFF", 0.9), 2.0, true)
	# red-purple tassel
	for k in 4:
		var tp := shaft_top - hdir * (8.0 + float(k) * 5.4) - hperp * (5.0 + sin(t * 6.0 + float(k)) * 4.4)
		ci.draw_line(shaft_top - hdir * 5.0, tp, outline, 5.0, true)
		ci.draw_line(shaft_top - hdir * 5.0, tp, Color("#FF4D8E") if k % 2 == 0 else Color("#C56BFF"), 3.0, true)
	# purple lightning arcs crackling around the blade
	for k in 2:
		var la := t * 7.0 + float(k) * PI
		var lp0 := shaft_top + hdir * (10.0 + 6.0 * sin(la)) + hperp * (sin(la * 1.3) * 20.0)
		var lp1 := lp0 + hdir * 10.0 + hperp * (12.0 + 8.0 * sin(la * 1.7))
		var lp2 := lp1 + hdir * 10.0 - hperp * (16.0 + 6.0 * sin(la * 2.3))
		ci.draw_polyline(PackedVector2Array([lp0, lp1, lp2]), outline, 5.0, true)
		ci.draw_polyline(PackedVector2Array([lp0, lp1, lp2]), Color("#E4B8FF"), 2.6, true)
		ci.draw_polyline(PackedVector2Array([lp0, lp1, lp2]), Color("#FFFFFF", 0.9), 1.0, true)
	_glow(ci, htip, 22.0 + 5.0 * sin(t * 8.0), Color("#C56BFF"))
	# phase aura arcs + charge telegraph
	if phase >= 1:
		for k in 2:
			var aa := t * (1.2 + 0.4 * float(phase)) + float(k) * PI
			ci.draw_arc(Vector2(0.0, -70.0), 82.0 + float(phase) * 6.0, aa, aa + 0.9, 16, NgeActionArt.with_a(gold, 0.8), 4.6, true)
			ci.draw_arc(Vector2(0.0, -70.0), 92.0 + float(phase) * 6.0, aa + PI, aa + PI + 0.6, 14, NgeActionArt.with_a(Color("#D85BFF"), 0.85), 3.6, true)
	if state == "charge":
		ci.draw_arc(Vector2(0.0, -60.0), 76.0, 0.0, TAU, 32, NgeActionArt.with_a(pal["hp"], 0.95), 5.0, true)
		ci.draw_arc(Vector2(0.0, -60.0), 90.0 + sin(t * 14.0) * 4.0, 0.0, TAU, 32, NgeActionArt.with_a(pal["hp"], 0.5), 3.0, true)
		for sgn in [-1.0, 1.0]:
			for k in 3:
				var ca: float = t * 9.0 + float(k) * 2.1 + sgn
				var cp: Vector2 = Vector2(cos(ca), sin(ca)) * (70.0 + float(k) * 14.0 + sgn * 8.0) + Vector2(0.0, -60.0)
				NgeActionArt.sparkle(ci, cp, 9.0, NgeActionArt.with_a(Color("#FFFFFF"), 0.9), ca)
	var _sword := sword_col

static func _draw_boss_leg(ci: CanvasItem, knee: Vector2, outline: Color, dark: Color, mid: Color, gold: Color, gold_dark: Color) -> void:
	var x := knee.x
	_cel(ci, [Vector2(x - 13.0, knee.y), Vector2(x + 13.0, knee.y), Vector2(x + 15.0, -12.0), Vector2(x - 12.0, -12.0)], dark, outline, 2.8, dark.darkened(0.3), [
		Vector2(x + 2.0, knee.y), Vector2(x + 13.0, knee.y), Vector2(x + 15.0, -12.0), Vector2(x + 4.0, -12.0),
	], mid, [Vector2(x - 10.0, knee.y + 4.0), Vector2(x - 4.0, knee.y + 4.0), Vector2(x - 2.0, -16.0), Vector2(x - 9.0, -16.0)])
	ci.draw_line(Vector2(x - 11.5, knee.y + 16.0), Vector2(x + 13.5, knee.y + 16.0), gold, 2.8, true)
	ci.draw_line(Vector2(x - 12.0, knee.y + 19.0), Vector2(x + 14.0, knee.y + 19.0), outline, 1.6, true)
	NgeActionArt.ellipse(ci, x, knee.y + 1.0, 14.6, 9.0, outline, 14)
	NgeActionArt.ellipse(ci, x, knee.y + 1.0, 12.6, 7.2, gold, 12)
	NgeActionArt.ellipse(ci, x - 2.4, knee.y - 0.6, 6.0, 3.0, Color("#FFF7C2"), 10)
	# pointed anime boot with gold toe cap
	_cel(ci, [Vector2(x - 13.0, -11.0), Vector2(x + 16.0, -11.0), Vector2(x + 20.0, 3.0), Vector2(x - 16.0, 4.0), Vector2(x - 25.0, -2.0)], Color("#2A1A5E"), outline, 2.6, dark.darkened(0.4), [
		Vector2(x + 4.0, -8.0), Vector2(x + 16.0, -11.0), Vector2(x + 20.0, 3.0), Vector2(x - 16.0, 4.0), Vector2(x + 6.0, 1.0),
	], mid, [Vector2(x - 22.0, -2.6), Vector2(x - 12.0, -8.0), Vector2(x - 8.0, -2.0), Vector2(x - 16.0, 1.0)])
	ci.draw_line(Vector2(x - 11.0, -9.0), Vector2(x + 15.0, -9.0), gold_dark, 2.6, true)

# ---------------------------------------------------------------- 张飞

static func draw_zhangfei(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	var steel: Color = pal["spear"]
	var sword_col: Color = pal["sword"]
	var iron := Color("#3A2A66")
	var iron_hi := Color("#6A58C8")
	var iron_dark := Color("#251A4A")
	var cape := Color("#FF3D63")
	var cape_shade := Color("#C42250")
	var by := sin(t * 2.4) * 1.8
	var strike := clampf(float(st.get("strike", 0.0)), 0.0, 1.0)
	_shadow(ci, 40.0, 12.5, pal["shadow"], 0.42)
	# vivid crimson cape
	var fl := sin(t * 3.8) * 6.0
	_cel(ci, [Vector2(-18, -108 + by), Vector2(-50 + fl, -90 + by), Vector2(-70 + fl * 1.3, -30 + by), Vector2(-60 + fl * 1.7, 20), Vector2(-22, 6), Vector2(-26, -46 + by)], cape, outline, 2.8, cape_shade, [
		Vector2(-26, -46 + by), Vector2(-60 + fl * 1.7, 20), Vector2(-22, 6), Vector2(-30, -44 + by),
	], Color("#FF9AB0"), [Vector2(-20, -106 + by), Vector2(-46 + fl, -88 + by), Vector2(-62 + fl * 1.2, -34 + by), Vector2(-44, -48 + by)])
	ci.draw_polyline(PackedVector2Array([Vector2(-70 + fl * 1.3, -30 + by), Vector2(-60 + fl * 1.7, 20), Vector2(-22, 6)]), outline, 5.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-70 + fl * 1.3, -30 + by), Vector2(-60 + fl * 1.7, 20), Vector2(-22, 6)]), gold, 2.8, true)
	# legs: dark iron greaves + gold knees + heavy boots
	_cel(ci, [Vector2(-19, -68), Vector2(-4, -68), Vector2(-5, -10), Vector2(-21, -10)], iron, outline, 2.8, iron_dark, [Vector2(-11, -68), Vector2(-4, -68), Vector2(-5, -10), Vector2(-13, -10)], iron_hi, [Vector2(-17, -66), Vector2(-13, -66), Vector2(-14, -16), Vector2(-19, -16)])
	_cel(ci, [Vector2(19, -68), Vector2(4, -68), Vector2(5, -10), Vector2(21, -10)], iron, outline, 2.8, iron_dark, [Vector2(11, -68), Vector2(4, -68), Vector2(5, -10), Vector2(13, -10)], iron_hi, [Vector2(17, -66), Vector2(13, -66), Vector2(14, -16), Vector2(19, -16)])
	ci.draw_line(Vector2(-21, -42), Vector2(-4, -42), gold, 2.6, true)
	ci.draw_line(Vector2(21, -42), Vector2(4, -42), gold, 2.6, true)
	NgeActionArt.ellipse(ci, -13.0, -67.0, 10.4, 7.0, outline, 14)
	NgeActionArt.ellipse(ci, -13.0, -67.0, 8.6, 5.4, gold, 12)
	NgeActionArt.ellipse(ci, 13.0, -67.0, 10.4, 7.0, outline, 14)
	NgeActionArt.ellipse(ci, 13.0, -67.0, 8.6, 5.4, gold, 12)
	# boots with red toe caps
	_cel(ci, [Vector2(-23, -11), Vector2(-4, -11), Vector2(-3, 1), Vector2(-27, 3), Vector2(-34, -2)], Color("#2A1A4E"), outline, 2.6, iron_dark, [Vector2(-14, -9), Vector2(-4, -11), Vector2(-3, 1), Vector2(-27, 3), Vector2(-12, 2)], Color("#FF5E8A"), [Vector2(-30, -1), Vector2(-24, -5), Vector2(-22, 0)])
	_cel(ci, [Vector2(4, -11), Vector2(23, -11), Vector2(27, 1), Vector2(3, 3), Vector2(0, -3)], Color("#2A1A4E"), outline, 2.6, iron_dark, [Vector2(14, -9), Vector2(23, -11), Vector2(27, 1), Vector2(3, 3), Vector2(12, 2)], Color("#FF5E8A"), [Vector2(2, -1), Vector2(9, -5), Vector2(11, 0)])
	# armored skirt (iron plates + red tabard + gold hem)
	_cel(ci, [Vector2(-29, -88 + by), Vector2(-8, -86 + by), Vector2(-8, -52 + by), Vector2(-33, -48 + by)], iron, outline, 2.8, iron_dark, [Vector2(-18, -87 + by), Vector2(-8, -86 + by), Vector2(-8, -52 + by), Vector2(-22, -50 + by)], iron_hi, [Vector2(-26, -86 + by), Vector2(-14, -85 + by), Vector2(-14, -58 + by), Vector2(-28, -56 + by)])
	_cel(ci, [Vector2(29, -88 + by), Vector2(8, -86 + by), Vector2(8, -52 + by), Vector2(33, -48 + by)], iron, outline, 2.8, iron_dark, [Vector2(18, -87 + by), Vector2(8, -86 + by), Vector2(8, -52 + by), Vector2(22, -50 + by)], iron_hi, [Vector2(26, -86 + by), Vector2(14, -85 + by), Vector2(14, -58 + by), Vector2(28, -56 + by)])
	_cel(ci, [Vector2(-9, -86 + by), Vector2(9, -86 + by), Vector2(10, -46 + by), Vector2(0, -38 + by), Vector2(-10, -46 + by)], cape, outline, 2.6, cape_shade, [Vector2(3, -86 + by), Vector2(9, -86 + by), Vector2(10, -46 + by), Vector2(0, -38 + by), Vector2(2, -56 + by)], Color("#FF9AB0"), [Vector2(-7, -84 + by), Vector2(-1, -84 + by), Vector2(-1, -48 + by), Vector2(-8, -52 + by)])
	ci.draw_line(Vector2(-33, -48 + by), Vector2(-8, -52 + by), gold, 3.0, true)
	ci.draw_line(Vector2(33, -48 + by), Vector2(8, -52 + by), gold, 3.0, true)
	# massive torso (black-purple iron + crimson trim + gold chest ring)
	var torso := [Vector2(-29, -126 + by), Vector2(29, -126 + by), Vector2(34, -104 + by), Vector2(25, -80 + by), Vector2(-25, -80 + by), Vector2(-34, -104 + by)]
	_cel(ci, torso, iron, outline, 3.0, iron_dark, [Vector2(10, -126 + by), Vector2(29, -126 + by), Vector2(34, -104 + by), Vector2(25, -80 + by), Vector2(10, -80 + by)], iron_hi, [Vector2(-26, -124 + by), Vector2(-5, -124 + by), Vector2(-7, -84 + by), Vector2(-22, -84 + by), Vector2(-31, -104 + by)])
	for k in 3:
		var ly := -116.0 + float(k) * 10.0 + by
		ci.draw_line(Vector2(-23, ly), Vector2(23, ly), NgeActionArt.with_a(iron_dark, 0.95), 2.4, true)
		ci.draw_line(Vector2(-23, ly - 2.0), Vector2(23, ly - 2.0), NgeActionArt.with_a(iron_hi, 0.65), 1.6, true)
	# gold chest ring with red gem + red collar V
	ci.draw_circle(Vector2(0.0, -103 + by), 13.0, outline)
	ci.draw_circle(Vector2(0.0, -103 + by), 11.0, gold)
	ci.draw_circle(Vector2(0.0, -103 + by), 7.6, Color("#3A1E5E"))
	ci.draw_circle(Vector2(0.0, -103 + by), 4.6, Color("#FF4D6D"))
	NgeActionArt.sparkle(ci, Vector2(-1.6, -104.6 + by), 3.4, Color("#FFFFFF"), 0.3)
	ci.draw_polyline(PackedVector2Array([Vector2(-17, -126 + by), Vector2(0, -112 + by), Vector2(17, -126 + by)]), outline, 7.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-17, -126 + by), Vector2(0, -112 + by), Vector2(17, -126 + by)]), gold, 3.8, true)
	ci.draw_rect(Rect2(-25.0, -91.0 + by, 50.0, 9.0), outline)
	ci.draw_rect(Rect2(-23.6, -89.8 + by, 47.2, 6.2), Color("#2A1A4E"))
	ci.draw_circle(Vector2(0.0, -86 + by), 6.4, outline)
	ci.draw_circle(Vector2(0.0, -86 + by), 4.8, gold)
	ci.draw_circle(Vector2(0.0, -86 + by), 2.4, Color("#FF3D63"))
	# huge pauldrons with spikes
	_cel(ci, [Vector2(-27, -128 + by), Vector2(-53, -120 + by), Vector2(-60, -98 + by), Vector2(-36, -88 + by), Vector2(-20, -108 + by)], iron, outline, 3.0, iron_dark, [Vector2(-38, -90 + by), Vector2(-60, -98 + by), Vector2(-53, -120 + by), Vector2(-42, -110 + by)], iron_hi, [Vector2(-28, -126 + by), Vector2(-48, -118 + by), Vector2(-52, -104 + by), Vector2(-32, -104 + by)])
	_cel(ci, [Vector2(-40, -124 + by), Vector2(-54, -144 + by), Vector2(-46, -118 + by)], cape, outline, 2.4, cape_shade, [])
	_cel(ci, [Vector2(27, -128 + by), Vector2(53, -120 + by), Vector2(60, -98 + by), Vector2(36, -88 + by), Vector2(20, -108 + by)], iron, outline, 3.0, iron_dark, [Vector2(38, -90 + by), Vector2(60, -98 + by), Vector2(53, -120 + by), Vector2(42, -110 + by)], iron_hi, [Vector2(28, -126 + by), Vector2(48, -118 + by), Vector2(52, -104 + by), Vector2(32, -104 + by)])
	_cel(ci, [Vector2(40, -124 + by), Vector2(54, -144 + by), Vector2(46, -118 + by)], cape, outline, 2.4, cape_shade, [])
	ci.draw_polyline(PackedVector2Array([Vector2(-59, -99 + by), Vector2(-36, -88 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-59, -99 + by), Vector2(-36, -88 + by)]), gold, 3.4, true)
	ci.draw_polyline(PackedVector2Array([Vector2(59, -99 + by), Vector2(36, -88 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(59, -99 + by), Vector2(36, -88 + by)]), gold, 3.4, true)
	# arms
	_limb(ci, Vector2(-35, -114 + by), Vector2(-44, -93 + by), iron, 11.4, outline)
	_limb(ci, Vector2(-44, -93 + by), Vector2(-29, -78 + by), iron_hi, 10.6, outline)
	ci.draw_circle(Vector2(-29, -77 + by), 6.0, outline)
	ci.draw_circle(Vector2(-29, -77 + by), 4.4, gold)
	_limb(ci, Vector2(35, -114 + by), Vector2(48, -99 + by), iron, 11.4, outline)
	var hand := Vector2(50.0, -95.0 + by) + Vector2(-6.0, -8.0) * strike
	_limb(ci, Vector2(48, -99 + by), hand, iron_hi, 10.6, outline)
	ci.draw_circle(hand, 6.4, outline)
	ci.draw_circle(hand, 4.8, gold)
	# 丈八蛇矛 (serpent spear): long shaft + wavy blade + cyan flame glow
	var sb := Vector2(-30.0, -24.0 + by)
	var st_tip := Vector2(60.0, -180.0 + by) + Vector2(-18.0, 22.0) * strike
	var sdir := (st_tip - sb).normalized()
	var sperp := Vector2(-sdir.y, sdir.x)
	ci.draw_line(sb, st_tip, outline, 9.6, true)
	ci.draw_line(sb, st_tip, Color("#3B2A8E"), 5.4, true)
	ci.draw_line(sb, st_tip, steel, 2.6, true)
	ci.draw_line(sb + sperp * 1.8, st_tip - sdir * 8.0 + sperp * 1.8, Color("#FFFFFF", 0.8), 1.4, true)
	var snake := PackedVector2Array([st_tip])
	for k in 4:
		snake.append(st_tip + sdir * (11.0 + float(k) * 11.0) + sperp * (sin(float(k) * 2.4 + 0.6) * 8.0))
	ci.draw_polyline(snake, outline, 11.0, true)
	ci.draw_polyline(snake, Color("#D9E8FF"), 6.4, true)
	ci.draw_polyline(snake, Color("#FFFFFF"), 2.4, true)
	ci.draw_circle(st_tip, 8.4, outline)
	ci.draw_circle(st_tip, 6.4, gold)
	ci.draw_circle(st_tip, 3.2, cape)
	for k in 4:
		var tp := st_tip - sdir * (9.0 + float(k) * 4.8) - sperp * (4.0 + sin(t * 6.0 + float(k)) * 4.4)
		ci.draw_line(st_tip - sdir * 4.0, tp, outline, 5.0, true)
		ci.draw_line(st_tip - sdir * 4.0, tp, cape if k % 2 == 0 else Color("#FF9AB0"), 3.0, true)
	var tip_glow := 0.5 + 0.5 * sin(t * 8.0)
	_glow(ci, snake[snake.size() - 1], 18.0 + tip_glow * 5.0, sword_col)
	# cyan snaking flame on the blade
	for k in 2:
		var fa := t * 6.0 + float(k) * 2.2
		var fp0 := st_tip + sdir * 8.0 + sperp * sin(fa) * 8.0
		var fp1 := st_tip + sdir * (22.0 + float(k) * 6.0) + sperp * sin(fa + 1.2) * 12.0
		ci.draw_polyline(PackedVector2Array([fp0, fp1]), outline, 5.0, true)
		ci.draw_polyline(PackedVector2Array([fp0, fp1]), Color("#7FF2FF"), 2.8, true)
		ci.draw_polyline(PackedVector2Array([fp0, fp1]), Color("#FFFFFF"), 1.0, true)
	# ---------- head: wild spiky black-red hair, thick brows, wide eyes, huge roaring beard ----------
	var hp := Vector2(0.0, -142.0 + by)
	# wild spiky hair behind
	var hair := Color("#2A1F4E")
	var hair_hi := Color("#5A4AB8")
	for k in 7:
		var ang := -PI * 0.94 + float(k) * PI * 0.92 / 6.0
		var hlen := 26.0 + 10.0 * sin(float(k) * 1.3 + 1.0)
		var tipv := hp + Vector2(cos(ang) * hlen, -14.0 + sin(ang) * hlen * 0.9)
		_cel(ci, [hp + Vector2(cos(ang - 0.42) * 13.0, -8.0 + sin(ang - 0.42) * 10.0), tipv, hp + Vector2(cos(ang + 0.42) * 13.0, -8.0 + sin(ang + 0.42) * 10.0)], hair, outline, 2.4, hair_hi, [], Color("#FF5E7E"), [hp + Vector2(cos(ang) * 12.0, -12.0 + sin(ang) * 9.0), hp + Vector2(cos(ang) * (hlen - 6.0), -14.0 + sin(ang) * (hlen - 6.0) * 0.9), hp + Vector2(cos(ang + 0.2) * 12.0, -12.0 + sin(ang + 0.2) * 9.0)])
	# face
	_face(ci, hp, 16.0, 17.0, SKIN, SKIN_SHADE, outline)
	# thick angled brows + wide round anime eyes (dark iris, white highlights)
	ci.draw_line(hp + Vector2(-13.0, -7.0), hp + Vector2(-2.0, -11.6), outline, 4.6, true)
	ci.draw_line(hp + Vector2(13.0, -7.0), hp + Vector2(2.0, -11.6), outline, 4.6, true)
	_eye(ci, hp + Vector2(-6.6, 0.6), 4.6, 5.4, Color("#FFB13B"), outline, 0.3, 0.9)
	_eye(ci, hp + Vector2(6.6, 0.6), 4.6, 5.4, Color("#FFB13B"), outline, 0.3, 0.9)
	# roaring mouth with teeth
	NgeActionArt.ellipse(ci, hp.x, hp.y + 9.6, 7.4, 5.4, outline, 16)
	NgeActionArt.ellipse(ci, hp.x, hp.y + 9.6, 5.8, 4.0, Color("#5A1B3A"), 14)
	ci.draw_line(hp + Vector2(-4.6, 7.4), hp + Vector2(4.6, 7.4), Color("#FFFFFF"), 2.4, true)
	ci.draw_line(hp + Vector2(-3.4, 12.2), hp + Vector2(3.4, 12.2), Color("#FFE4D0"), 1.8, true)
	# wild black beard (fan of spiky tufts, red-black tips) + sideburns
	for k in 9:
		var bx := -15.0 + float(k) * 3.75
		var blen := 16.0 + 9.0 * sin(float(k) * 0.7 + 1.0) + 3.0 * sin(t * 3.0 + float(k))
		var bux := bx + sin(float(k) * 1.1) * 4.6
		var bcol: Color = hair if k % 3 != 1 else Color("#C42250")
		_cel(ci, [Vector2(bx - 4.0, hp.y + 5.4), Vector2(bx + 4.0, hp.y + 5.4), Vector2(bux, hp.y + 12.0 + blen)], bcol, outline, 1.8, hair_hi, [])
	_cel(ci, [hp + Vector2(-14, 1.0), hp + Vector2(-22, 8.0), hp + Vector2(-18, 16.0), hp + Vector2(-12, 6.0)], hair, outline, 2.0, hair_hi, [])
	_cel(ci, [hp + Vector2(14, 1.0), hp + Vector2(22, 8.0), hp + Vector2(18, 16.0), hp + Vector2(12, 6.0)], hair, outline, 2.0, hair_hi, [])
	# red headband with gold knot + topknot with red plume
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-15.6, -9.4), hp + Vector2(0.0, -12.4), hp + Vector2(15.6, -9.4)]), outline, 8.4, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-15.6, -9.4), hp + Vector2(0.0, -12.4), hp + Vector2(15.6, -9.4)]), cape, 5.0, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-15.6, -10.6), hp + Vector2(0.0, -13.6), hp + Vector2(15.6, -10.6)]), gold, 1.8, true)
	ci.draw_circle(hp + Vector2(0.0, -12.6), 5.2, outline)
	ci.draw_circle(hp + Vector2(0.0, -12.6), 3.8, gold)
	_cel(ci, [hp + Vector2(-5.0, -17.0), hp + Vector2(sin(t * 4.0) * 5.0, -40.0), hp + Vector2(5.0, -17.0)], cape, outline, 2.4, cape_shade, [], Color("#FF9AB0"), [hp + Vector2(-2.0, -19.0), hp + Vector2(sin(t * 4.0) * 3.0, -34.0), hp + Vector2(2.0, -19.0)])
	# serpent spear strike arc
	if strike > 0.05:
		var hc := hand + sdir * 28.0
		ci.draw_arc(hc, 64.0, sdir.angle() - 0.9, sdir.angle() + 0.9, 20, NgeActionArt.with_a(outline, 0.55 * strike), 12.0, true)
		ci.draw_arc(hc, 64.0, sdir.angle() - 0.85, sdir.angle() + 0.85, 20, NgeActionArt.with_a(sword_col, 0.85 * strike), 7.0, true)
		ci.draw_arc(hc, 62.0, sdir.angle() - 0.65, sdir.angle() + 0.65, 18, Color(1.0, 1.0, 1.0, 0.9 * strike), 2.6, true)
		NgeActionArt.sparkle(ci, hc + sdir * 64.0, 12.0 * strike + 4.0, Color(1.0, 1.0, 1.0, 0.95 * strike), sdir.angle())

# ---------------------------------------------------------------- 糜夫人 NPC

static func draw_npc(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, marker: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var picked := bool(marker.get("picked", false))
	var a := 0.42 if picked else 1.0
	var baby_col: Color = pal["baby"]
	var gold: Color = pal["gold"]
	var robe := Color("#FFEAF2")
	var robe_dark := Color("#FFB7D5")
	var robe_shade := Color("#E98AB8")
	var cyan := Color("#38D6E8")
	var cyan_shade := Color("#1F9EC0")
	var sash := Color("#FF6F9E")
	var skin := Color("#FFE8D2")
	var skin_shade := Color("#F2B8A0")
	var hair := Color("#3A2A6E")
	var hair_hi := Color("#7A5BD0")
	var by := sin(t * 1.8) * 1.2
	_shadow(ci, 23.0, 6.8, pal["shadow"], 0.30 * a)
	if not picked:
		var pulse := 0.5 + 0.5 * sin(t * 2.8)
		_glow(ci, Vector2(0.0, -58.0), 44.0 + pulse * 6.0, baby_col)
		ci.draw_arc(Vector2(0.0, 1.0), 32.0 + pulse * 4.0, 0.0, TAU, 26, NgeActionArt.with_a(baby_col, 0.9 * (1.0 - pulse * 0.3)), 2.8, true)
	# long flowing hanfu skirt (pink-white, cyan hem, gold trim, folds)
	_cel(ci, [Vector2(-18, -52 + by), Vector2(18, -52 + by), Vector2(34, 2), Vector2(-34, 2)], robe_dark, outline, 2.4, robe_shade, [Vector2(6, -52 + by), Vector2(18, -52 + by), Vector2(34, 2), Vector2(10, 2)], Color("#FFFFFF"), [Vector2(-10, -48 + by), Vector2(-5, -48 + by), Vector2(-8, 0.0), Vector2(-14, 0.0)])
	_cel(ci, [Vector2(-14, -50 + by), Vector2(14, -50 + by), Vector2(25, 2), Vector2(-21, 2)], robe, outline, 2.2, robe_dark, [Vector2(5, -50 + by), Vector2(14, -50 + by), Vector2(25, 2), Vector2(8, 2)], Color("#FFFFFF"), [Vector2(-10, -48 + by), Vector2(-4, -48 + by), Vector2(-6, 0.0), Vector2(-15, 0.0)])
	for k in 4:
		var fx := -22.0 + float(k) * 14.0
		ci.draw_line(Vector2(fx * 0.6, -46 + by), Vector2(fx, 1.0), NgeActionArt.with_a(robe_shade, 0.85 * a), 2.0, true)
	ci.draw_line(Vector2(-33, 1.0), Vector2(33, 1.0), outline, 5.6, true)
	ci.draw_line(Vector2(-32, 0.0), Vector2(32, 0.0), cyan, 3.2, true)
	ci.draw_line(Vector2(-31, -2.0), Vector2(31, -2.0), Color("#B8F5FF"), 1.2, true)
	# upper robe + wide sleeves (cyan inner + pink outer)
	_cel(ci, [Vector2(-15, -88 + by), Vector2(15, -88 + by), Vector2(19, -64 + by), Vector2(14, -46 + by), Vector2(-14, -46 + by), Vector2(-19, -64 + by)], robe, outline, 2.2, robe_dark, [Vector2(6, -88 + by), Vector2(15, -88 + by), Vector2(19, -64 + by), Vector2(14, -46 + by), Vector2(6, -46 + by)], robe_shade, [Vector2(-13, -86 + by), Vector2(-3, -86 + by), Vector2(-4, -50 + by), Vector2(-13, -50 + by)])
	# crossed collar (交领) with cyan + gold line
	ci.draw_polyline(PackedVector2Array([Vector2(-10, -88 + by), Vector2(2, -68 + by), Vector2(10, -88 + by)]), outline, 6.0, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-10, -88 + by), Vector2(2, -68 + by), Vector2(10, -88 + by)]), cyan, 3.4, true)
	ci.draw_polyline(PackedVector2Array([Vector2(-10, -88 + by), Vector2(2, -68 + by), Vector2(10, -88 + by)]), Color("#FFF7C2"), 1.2, true)
	# sash + flowing ribbons
	ci.draw_rect(Rect2(-16.0, -63.0 + by, 32.0, 8.0), outline)
	ci.draw_rect(Rect2(-14.8, -61.8 + by, 29.6, 5.4), sash)
	ci.draw_rect(Rect2(-13.0, -60.6 + by, 12.0, 2.0), Color("#FFB0C8"))
	ci.draw_circle(Vector2(0.0, -59.2 + by), 4.4, outline)
	ci.draw_circle(Vector2(0.0, -59.2 + by), 3.0, gold)
	_cel(ci, [Vector2(-4, -56 + by), Vector2(4, -56 + by), Vector2(7 + sin(t * 2.4) * 3.0, -20), Vector2(0, -24)], cyan, outline, 2.0, cyan_shade, [Vector2(1, -56 + by), Vector2(4, -56 + by), Vector2(7 + sin(t * 2.4) * 3.0, -20), Vector2(2, -22)], Color("#B8F5FF"), [Vector2(-2, -54 + by), Vector2(0, -54 + by), Vector2(2, -24), Vector2(-1, -24)])
	_cel(ci, [Vector2(-6, -56 + by), Vector2(-1, -55 + by), Vector2(-4 + sin(t * 2.1) * 4.0, -26), Vector2(-10, -28)], sash, outline, 2.0, sash.darkened(0.25), [], Color("#FFB0C8"), [Vector2(-5, -54 + by), Vector2(-3, -54 + by), Vector2(-5, -30), Vector2(-8, -31)])
	# sleeves
	_cel(ci, [Vector2(-16, -86 + by), Vector2(-36, -74 + by), Vector2(-42, -44 + by), Vector2(-28, -34 + by), Vector2(-14, -56 + by)], robe_dark, outline, 2.2, robe_shade, [Vector2(-26, -36 + by), Vector2(-42, -44 + by), Vector2(-36, -74 + by), Vector2(-26, -62 + by)], robe, [Vector2(-18, -84 + by), Vector2(-32, -72 + by), Vector2(-35, -50 + by), Vector2(-23, -56 + by)])
	ci.draw_polyline(PackedVector2Array([Vector2(-42, -44 + by), Vector2(-28, -34 + by)]), cyan, 3.4, true)
	_cel(ci, [Vector2(16, -86 + by), Vector2(36, -74 + by), Vector2(42, -46 + by), Vector2(28, -36 + by), Vector2(14, -58 + by)], robe_dark, outline, 2.2, robe_shade, [Vector2(26, -38 + by), Vector2(42, -46 + by), Vector2(36, -74 + by), Vector2(26, -64 + by)], robe, [Vector2(18, -84 + by), Vector2(32, -72 + by), Vector2(35, -52 + by), Vector2(23, -58 + by)])
	ci.draw_polyline(PackedVector2Array([Vector2(42, -46 + by), Vector2(28, -36 + by)]), cyan, 3.4, true)
	# glowing 阿斗 bundle cradled in the right arm (cute anime baby face)
	if not picked:
		var bc := Vector2(27.0, -52.0 + by)
		_glow(ci, bc, 22.0, baby_col)
		NgeActionArt.ellipse(ci, bc.x, bc.y, 12.6, 13.6, outline, 16)
		NgeActionArt.ellipse(ci, bc.x, bc.y, 10.6, 11.6, baby_col, 16)
		NgeActionArt.ellipse(ci, bc.x, bc.y - 1.0, 7.4, 8.4, Color("#FFF6DE"), 14)
		ci.draw_arc(bc, 11.6, PI * 0.25, PI * 1.15, 12, sash, 2.6, true)
		ci.draw_circle(bc + Vector2(-2.8, -2.2), 1.7, outline)
		ci.draw_circle(bc + Vector2(2.8, -2.2), 1.7, outline)
		ci.draw_circle(bc + Vector2(-3.2, -2.8), 0.7, Color("#FFFFFF"))
		ci.draw_circle(bc + Vector2(2.4, -2.8), 0.7, Color("#FFFFFF"))
		ci.draw_arc(bc + Vector2(0.0, 1.4), 2.2, 0.2, PI - 0.2, 6, Color("#C45A50"), 1.2, true)
	# head: anime girl — big violet-pink eyes, long dark-violet hair, gold hairpin + sakura flower
	var hp := Vector2(0.0, -99.0 + by)
	# long back hair flowing to both sides
	_cel(ci, [hp + Vector2(-11, -8), hp + Vector2(-22, -4), hp + Vector2(-26 + sin(t * 2.0) * 2.0, 34), hp + Vector2(-18, 50), hp + Vector2(-11, 26), hp + Vector2(-10, 4)], hair, outline, 2.4, Color("#251A5E"), [hp + Vector2(-18, 10), hp + Vector2(-22, 34), hp + Vector2(-18, 50), hp + Vector2(-12, 26)], hair_hi, [hp + Vector2(-12, -4), hp + Vector2(-19, 2), hp + Vector2(-20, 22), hp + Vector2(-13, 12)])
	_cel(ci, [hp + Vector2(11, -8), hp + Vector2(22, -4), hp + Vector2(26 + sin(t * 2.0 + 1.0) * 2.0, 34), hp + Vector2(18, 50), hp + Vector2(11, 26), hp + Vector2(10, 4)], hair, outline, 2.4, Color("#251A5E"), [hp + Vector2(18, 10), hp + Vector2(22, 34), hp + Vector2(18, 50), hp + Vector2(12, 26)], hair_hi, [])
	_face(ci, hp, 12.4, 13.4, skin, skin_shade, outline)
	# bangs first (lifted above the eyes), then the big eyes on top so the face reads clearly
	_cel(ci, [hp + Vector2(-13.4, -5.6), hp + Vector2(-12.8, -11), hp + Vector2(-5.0, -18.6), hp + Vector2(4.0, -19.4), hp + Vector2(12.0, -16.2), hp + Vector2(13.8, -8.0), hp + Vector2(13.6, -5.4), hp + Vector2(9.4, -9.6), hp + Vector2(6.2, -5.8), hp + Vector2(1.4, -10.4), hp + Vector2(-3.0, -6.0), hp + Vector2(-7.6, -9.8), hp + Vector2(-10.6, -5.8)], hair, outline, 2.2, Color("#251A5E"), [hp + Vector2(1.4, -10.4), hp + Vector2(6.2, -5.8), hp + Vector2(9.4, -9.6), hp + Vector2(13.6, -5.4), hp + Vector2(13.8, -8.0), hp + Vector2(7.0, -12.0)], hair_hi, [hp + Vector2(-9.0, -13.0), hp + Vector2(-3.0, -17.6), hp + Vector2(3.0, -18.4), hp + Vector2(-1.0, -13.0)])
	_eye(ci, hp + Vector2(-5.4, 2.2), 4.4, 5.2, Color("#FF6FB5"), outline, 0.3, 0.05)
	_eye(ci, hp + Vector2(5.4, 2.2), 4.4, 5.2, Color("#FF6FB5"), outline, 0.3, 0.05)
	# brows sit over the bangs, tiny smile + blush
	ci.draw_line(hp + Vector2(-9.0, -3.6), hp + Vector2(-2.4, -4.8), outline, 1.8, true)
	ci.draw_line(hp + Vector2(9.0, -3.6), hp + Vector2(2.4, -4.8), outline, 1.8, true)
	ci.draw_polyline(PackedVector2Array([hp + Vector2(-2.4, 8.6), hp + Vector2(0.0, 9.6), hp + Vector2(2.6, 8.4)]), Color("#C45A70"), 1.6, true)
	ci.draw_circle(hp + Vector2(-8.6, 6.8), 2.4, Color(1.0, 0.55, 0.66, 0.42))
	ci.draw_circle(hp + Vector2(8.6, 6.8), 2.4, Color(1.0, 0.55, 0.66, 0.42))
	# long side locks framing the cheeks
	_cel(ci, [hp + Vector2(-15.4, -4), hp + Vector2(-12.6, -5), hp + Vector2(-13.0, 12.0), hp + Vector2(-15.8, 5.0)], hair, outline, 1.8, Color("#251A5E"), [], hair_hi, [hp + Vector2(-14.8, -3), hp + Vector2(-13.6, -3), hp + Vector2(-14.0, 8.0), hp + Vector2(-15.2, 6.0)])
	_cel(ci, [hp + Vector2(15.4, -4), hp + Vector2(12.6, -5), hp + Vector2(13.0, 12.0), hp + Vector2(15.8, 5.0)], hair, outline, 1.8, Color("#251A5E"), [], hair_hi, [hp + Vector2(14.8, -3), hp + Vector2(13.6, -3), hp + Vector2(14.0, 8.0), hp + Vector2(15.2, 6.0)])
	# hair bun + gold hairpin + pink sakura ornament + cyan ribbon
	ci.draw_circle(hp + Vector2(0.0, -18.0), 8.6, outline)
	ci.draw_circle(hp + Vector2(0.0, -18.0), 6.8, hair)
	ci.draw_circle(hp + Vector2(-2.0, -19.6), 3.0, hair_hi)
	ci.draw_line(Vector2(hp.x + 6.0, hp.y - 20.0), Vector2(hp.x + 20.0, hp.y - 26.0), outline, 5.4, true)
	ci.draw_line(Vector2(hp.x + 6.0, hp.y - 20.0), Vector2(hp.x + 20.0, hp.y - 26.0), gold, 3.2, true)
	ci.draw_circle(Vector2(hp.x + 20.0, hp.y - 26.0), 4.2, outline)
	ci.draw_circle(Vector2(hp.x + 20.0, hp.y - 26.0), 3.0, gold)
	# sakura flower (5 petals) at the left side of the bun
	for k in 5:
		var fa := float(k) * TAU / 5.0 + 0.3
		var fc := hp + Vector2(-12.0, -20.0) + Vector2(cos(fa), sin(fa)) * 5.0
		NgeActionArt.ellipse(ci, fc.x, fc.y, 3.8, 2.8, outline, 10, fa)
		NgeActionArt.ellipse(ci, fc.x, fc.y, 2.8, 1.9, Color("#FF9EC4"), 10, fa)
	ci.draw_circle(hp + Vector2(-12.0, -20.0), 2.4, Color("#FFE45C"))
	# flowing hair / ribbon accents + sparkles
	for k in 3:
		var mt := fposmod(t * 0.4 + float(k) * 0.33, 1.0)
		ci.draw_circle(Vector2(sin(t * 1.6 + float(k) * 2.2) * 24.0, -72.0 - mt * 52.0), 2.2 * (1.0 - mt * 0.5), NgeActionArt.with_a(baby_col if not picked else Color("#FFD3EA"), (1.0 - mt) * 0.9 * a))
	if picked:
		for k in 2:
			var mt2 := fposmod(t * 0.3 + float(k) * 0.5, 1.0)
			ci.draw_circle(Vector2(sin(t * 1.2 + float(k)) * 10.0, -44.0 - mt2 * 50.0), 1.6, NgeActionArt.with_a(Color("#FFE4A0"), (1.0 - mt2) * 0.6 * a))

# ---------------------------------------------------------------- pickups

static func draw_pickup(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, pickup: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var ptype := str(pickup.get("type", ""))
	var bob := sin(t * 3.6 + float(pickup.get("x", 0.0)) * 0.01) * 4.0
	if ptype == "baby":
		var baby_col: Color = pal["baby"]
		var gold: Color = pal["gold"]
		# bright golden light pillar + expanding ground ripples
		_poly(ci, [Vector2(-24, 2), Vector2(24, 2), Vector2(13, -156), Vector2(-13, -156)], NgeActionArt.with_a(baby_col, 0.12))
		_poly(ci, [Vector2(-14, 2), Vector2(14, 2), Vector2(7, -136), Vector2(-7, -136)], NgeActionArt.with_a(baby_col, 0.22))
		_poly(ci, [Vector2(-6, 2), Vector2(6, 2), Vector2(3, -116), Vector2(-3, -116)], NgeActionArt.with_a(Color(1, 0.99, 0.9), 0.36))
		for k in 2:
			var rt := fposmod(t * 0.55 + float(k) * 0.5, 1.0)
			ci.draw_arc(Vector2(0.0, 0.0), 18.0 + rt * 44.0, 0.0, TAU, 26, NgeActionArt.with_a(outline, (1.0 - rt) * 0.3), 4.4, true)
			ci.draw_arc(Vector2(0.0, 0.0), 18.0 + rt * 44.0, 0.0, TAU, 26, NgeActionArt.with_a(baby_col, (1.0 - rt) * 0.95), 2.6, true)
		var c := Vector2(0.0, -36.0 + bob)
		_glow(ci, c, 38.0, baby_col)
		# swaddle bundle with crisp outline + cute anime baby face + red ribbon + gold trim
		NgeActionArt.ellipse(ci, c.x, c.y, 19.0, 21.0, outline, 20)
		NgeActionArt.ellipse(ci, c.x, c.y, 16.0, 18.0, baby_col, 18)
		NgeActionArt.ellipse(ci, c.x - 3.4, c.y - 3.0, 10.6, 13.0, Color("#FFF7E0"), 16)
		ci.draw_arc(c, 17.0, PI * 0.15, PI * 1.2, 14, outline, 5.6, true)
		ci.draw_arc(c, 17.0, PI * 0.15, PI * 1.2, 14, pal["cape"], 3.2, true)
		ci.draw_line(c + Vector2(-16.0, 2.0), c + Vector2(16.0, 2.0), outline, 4.6, true)
		ci.draw_line(c + Vector2(-15.0, 1.6), c + Vector2(15.0, 1.6), gold, 2.6, true)
		var fc2 := c + Vector2(0.0, -8.0)
		NgeActionArt.ellipse(ci, fc2.x, fc2.y, 9.6, 9.8, outline, 18)
		NgeActionArt.ellipse(ci, fc2.x, fc2.y, 8.2, 8.4, Color("#FFE8D2"), 16)
		_eye(ci, fc2 + Vector2(-3.4, 0.0), 2.4, 2.8, Color("#36B8FF"), outline, 0.0, 0.0)
		_eye(ci, fc2 + Vector2(3.4, 0.0), 2.4, 2.8, Color("#36B8FF"), outline, 0.0, 0.0)
		ci.draw_arc(fc2 + Vector2(0.0, 2.6), 2.4, 0.25, PI - 0.25, 6, Color("#C45A50"), 1.4, true)
		ci.draw_circle(fc2 + Vector2(-6.0, 3.0), 1.8, Color(1.0, 0.6, 0.7, 0.4))
		ci.draw_circle(fc2 + Vector2(6.0, 3.0), 1.8, Color(1.0, 0.6, 0.7, 0.4))
		for k in 4:
			var mt := fposmod(t * 0.7 + float(k) * 0.25, 1.0)
			NgeActionArt.sparkle(ci, Vector2(sin(t * 2.0 + float(k) * 1.9) * 26.0, -14.0 - mt * 96.0), 8.0 * (1.0 - mt * 0.4), NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.95), t + float(k))
	else:
		var sword_col: Color = pal["sword"]
		var gold2: Color = pal["gold"]
		# cyan sword light pillar + ripples
		_poly(ci, [Vector2(-24, 2), Vector2(24, 2), Vector2(13, -176), Vector2(-13, -176)], NgeActionArt.with_a(sword_col, 0.11))
		_poly(ci, [Vector2(-14, 2), Vector2(14, 2), Vector2(7, -156), Vector2(-7, -156)], NgeActionArt.with_a(sword_col, 0.21))
		_poly(ci, [Vector2(-6, 2), Vector2(6, 2), Vector2(3, -136), Vector2(-3, -136)], NgeActionArt.with_a(Color(0.9, 0.99, 1.0), 0.36))
		for k in 2:
			var rt2 := fposmod(t * 0.6 + float(k) * 0.5, 1.0)
			ci.draw_arc(Vector2(0.0, 0.0), 20.0 + rt2 * 48.0, 0.0, TAU, 26, NgeActionArt.with_a(outline, (1.0 - rt2) * 0.3), 4.4, true)
			ci.draw_arc(Vector2(0.0, 0.0), 20.0 + rt2 * 48.0, 0.0, TAU, 26, NgeActionArt.with_a(sword_col, (1.0 - rt2) * 0.95), 2.6, true)
		var c2 := Vector2(0.0, -46.0 + bob)
		_glow(ci, c2, 44.0, sword_col)
		var ang := sin(t * 1.6) * 0.18 - 0.32
		var d := Vector2(sin(ang), -cos(ang))
		var p := Vector2(-d.y, d.x)
		# floating greatsword (tip up): white blade, cyan edge, gold guard, blue grip, gem
		var hilt := c2 + d * 24.0
		var tip := c2 - d * 48.0
		var blade_pts := PackedVector2Array([hilt + p * 6.4, hilt + d * 2.0 + p * 8.6, tip, hilt + d * 2.0 - p * 8.6, hilt - p * 6.4])
		ci.draw_colored_polygon(blade_pts, Color("#FFFFFF"))
		ci.draw_colored_polygon(PackedVector2Array([hilt + d * 2.0 + p * 8.6, tip, hilt + d * 2.0]), Color("#8FF2FF"))
		ci.draw_polyline(NgeActionArt.closed(blade_pts), outline, 2.8, true)
		ci.draw_line(hilt, tip, Color(1.0, 1.0, 1.0, 0.98), 2.6, true)
		ci.draw_line(hilt + p * 2.0, tip + p * 2.0, Color("#B8FAFF"), 1.2, true)
		# gold guard + grip + pommel gem
		ci.draw_line(hilt + p * 9.0 - d * 12.0, hilt - p * 9.0 - d * 12.0, outline, 8.0, true)
		ci.draw_line(hilt + p * 8.0 - d * 12.0, hilt - p * 8.0 - d * 12.0, gold2, 4.8, true)
		ci.draw_line(hilt + p * 8.0 - d * 12.8, hilt - p * 8.0 - d * 12.8, Color("#FFF7C2"), 1.6, true)
		ci.draw_line(hilt - d * 12.0, hilt - d * 40.0, outline, 9.0, true)
		ci.draw_line(hilt - d * 12.0, hilt - d * 40.0, Color("#2F5BFF"), 5.0, true)
		ci.draw_circle(hilt - d * 42.0, 6.6, outline)
		ci.draw_circle(hilt - d * 42.0, 4.8, gold2)
		ci.draw_circle(hilt - d * 42.0, 2.6, sword_col)
		# orbiting mini sword-light blades
		for k in 3:
			var oa := t * 1.5 + float(k) * TAU / 3.0
			var op := c2 + Vector2(cos(oa) * 32.0, sin(oa) * 16.0)
			var od := Vector2(cos(oa + 1.2), sin(oa + 1.2) * 0.6)
			ci.draw_line(op - od * 14.0, op + od * 14.0, outline, 5.0, true)
			ci.draw_line(op - od * 13.0, op + od * 13.0, Color("#B8FAFF"), 2.8, true)
			NgeActionArt.sparkle(ci, op + od * 14.0, 7.0, Color(0.95, 1.0, 1.0, 0.95), oa)
		for k in 5:
			var mt2 := fposmod(t * 0.8 + float(k) * 0.2, 1.0)
			NgeActionArt.sparkle(ci, Vector2(sin(t * 2.4 + float(k) * 1.7) * 28.0, -10.0 - mt2 * 104.0), 7.0 * (1.0 - mt2 * 0.4), NgeActionArt.with_a(sword_col, (1.0 - mt2) * 0.95), t * 1.3 + float(k))

# ---------------------------------------------------------------- projectiles

static func draw_projectile(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, proj: Dictionary) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var boss_arrow := str(proj.get("kind", "arrow")) == "boss_arrow"
	var col: Color = Color("#D16BFF") if boss_arrow else pal["arrow"]
	var v := Vector2(float(proj.get("vx", 0.0)), -float(proj.get("vy", 0.0)))
	if v.length() < 0.01:
		v = Vector2(0.0, 1.0)
	v = v.normalized()
	var perp := Vector2(-v.y, v.x)
	var sc := s * (1.28 if boss_arrow else 1.0)
	var p := pos
	# energy trail (3 tapering bright lines behind + white core)
	for k in 4:
		var back := p - v * (20.0 + float(k) * 15.0) * sc
		ci.draw_line(back, p - v * 8.0 * sc, NgeActionArt.with_a(col, 0.62 - float(k) * 0.13), (4.6 - float(k) * 0.9) * sc, true)
		ci.draw_line(back, p - v * 10.0 * sc, NgeActionArt.with_a(Color("#FFFFFF"), 0.45 - float(k) * 0.1), (1.6 - float(k) * 0.3) * sc, true)
	if boss_arrow:
		ci.draw_circle(p, 20.0 * sc, NgeActionArt.with_a(col, 0.32 + 0.10 * sin(t * 10.0)))
		ci.draw_circle(p, 11.0 * sc, NgeActionArt.with_a(col.lightened(0.35), 0.55))
		ci.draw_arc(p, 16.0 * sc, t * 6.0, t * 6.0 + 2.0, 10, NgeActionArt.with_a(Color("#FFFFFF"), 0.85), 2.6 * sc, true)
	# shaft (thick outline + bright body + white highlight)
	ci.draw_line(p - v * 24.0 * sc, p + v * 6.0 * sc, outline, 6.4 * sc, true)
	ci.draw_line(p - v * 24.0 * sc, p + v * 6.0 * sc, col, 3.4 * sc, true)
	ci.draw_line(p - v * 22.0 * sc, p + v * 4.0 * sc, Color("#FFFFFF"), 1.4 * sc, true)
	# arrowhead (white anime blade)
	var tip := p + v * 16.0 * sc
	var head := PackedVector2Array([tip, p + v * 3.0 * sc + perp * 6.6 * sc, p + v * 7.0 * sc, p + v * 3.0 * sc - perp * 6.6 * sc])
	ci.draw_colored_polygon(head, Color("#FFFFFF"))
	ci.draw_polyline(NgeActionArt.closed(head), outline, 2.2 * sc, true)
	ci.draw_line(tip, p + v * 4.0 * sc, NgeActionArt.with_a(col, 0.95), 1.6 * sc, true)
	# fletching
	_poly(ci, [p - v * 21.0 * sc, p - v * 30.0 * sc + perp * 6.0 * sc, p - v * 14.0 * sc + perp * 2.4 * sc], col)
	_poly(ci, [p - v * 21.0 * sc, p - v * 30.0 * sc - perp * 6.0 * sc, p - v * 14.0 * sc - perp * 2.4 * sc], col.darkened(0.2))
	ci.draw_polyline(NgeActionArt.closed(PackedVector2Array([p - v * 21.0 * sc, p - v * 30.0 * sc + perp * 6.0 * sc, p - v * 14.0 * sc + perp * 2.4 * sc])), outline, 1.6 * sc, true)
	ci.draw_polyline(NgeActionArt.closed(PackedVector2Array([p - v * 21.0 * sc, p - v * 30.0 * sc - perp * 6.0 * sc, p - v * 14.0 * sc - perp * 2.4 * sc])), outline, 1.6 * sc, true)
	NgeActionArt.sparkle(ci, p + v * 6.0 * sc, 7.0 * sc, NgeActionArt.with_a(Color("#FFFFFF"), 0.9), t * 3.0)

# ---------------------------------------------------------------- bridge marker emblem

static func draw_wave_emblem(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, text_col: Color) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var outline: Color = _outline(env)
	ci.draw_arc(Vector2.ZERO, 12.0, 0.0, TAU, 18, NgeActionArt.with_a(outline, 0.85), 4.0, true)
	ci.draw_arc(Vector2.ZERO, 12.0, 0.0, TAU, 18, text_col, 2.0, true)
	ci.draw_line(Vector2(-7, 0), Vector2(7, 0), NgeActionArt.with_a(text_col, 0.95), 2.4, true)
	ci.draw_line(Vector2(0, -7), Vector2(0, 7), NgeActionArt.with_a(text_col, 0.95), 2.4, true)
	NgeActionArt.sparkle(ci, Vector2.ZERO, 6.0, NgeActionArt.with_a(Color("#FFFFFF"), 0.9), 0.3)
