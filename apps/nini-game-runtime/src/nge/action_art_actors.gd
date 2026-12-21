class_name NgeActionActors
extends RefCounted
## Procedural 90s arcade pixel-art character painters for 长坂坡 · 单骑救主 (T1360).
##
## Every actor is composed from chunky pixel blocks (2 logical units per actor
## pixel) in a local frame (origin = ground contact, y negative up) so the
## depth scale from NgeActionArt can be applied by `NgeActionArt.local_xform`.
## No textures, no external assets, no gameplay logic, no copied arcade sprites
## or copyrighted character designs: all heroes / soldiers / horses are
## original block constructions with 3-4 head-tall 武将 proportions, dark pixel
## outlines, limited colour steps (fill / shade / highlight) and small sharp
## eyes + thick brows (not big-eyed anime faces).

const OUTLINE := Color("#0A0820")
const SKIN := Color("#F0C090")
const SKIN_SHADE := Color("#C07A50")
const LINE := Color("#0A0820")
const STEEL_HI := Color("#F4F8FF")
const P := 2.0

# ---------------------------------------------------------------- small helpers

static func _pal(env: Dictionary) -> Dictionary:
	return env["pal"]

static func _clock(env: Dictionary) -> float:
	return float(env.get("clock", 0.0))

static func _outline(env: Dictionary) -> Color:
	return _pal(env).get("outline", OUTLINE)

static func _dark(c: Color, k: float = 0.35) -> Color:
	return c.darkened(k)

static func _light(c: Color, k: float = 0.22) -> Color:
	return c.lightened(k)

static func _p(ci: CanvasItem, x: float, y: float, w: float, h: float, col: Color, g: float = P) -> void:
	NgeActionArt.px_rect(ci, x, y, w, h, col, g)

static func _pc(ci: CanvasItem, cx: float, cy: float, w: float, h: float, col: Color, g: float = P) -> void:
	NgeActionArt.px_crect(ci, cx, cy, w, h, col, g)

## Outlined pixel block: dark outer border + fill.
static func _out(ci: CanvasItem, x: float, y: float, w: float, h: float, col: Color, g: float = P) -> void:
	_p(ci, x - g, y - g, w + g * 2.0, h + g * 2.0, OUTLINE, g)
	_p(ci, x, y, w, h, col, g)

## 3-tone bevel block: outline + fill + top highlight + right/bottom shade.
static func _bev(ci: CanvasItem, x: float, y: float, w: float, h: float, col: Color, g: float = P) -> void:
	_out(ci, x, y, w, h, col, g)
	_p(ci, x, y, w, g, col.lightened(0.30), g)
	_p(ci, x + w - g, y, g, h, col.darkened(0.30), g)
	_p(ci, x, y + h - g, w, g, col.darkened(0.22), g)

## Pixel blob (stepped ellipse) wrapper.
static func _blob(ci: CanvasItem, cx: float, cy: float, rx: float, ry: float, col: Color, g: float = P) -> void:
	NgeActionArt.px_blob(ci, cx, cy, rx, ry, col, g)

## Outlined pixel line (staircase blocks).
static func _pl(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, thick: float = 2.0, g: float = P) -> void:
	NgeActionArt.px_line(ci, a, b, col, thick, g)

static func _section(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, thick: float = 2.0, g: float = P) -> void:
	NgeActionArt.px_line(ci, a, b, OUTLINE, thick + 2.0, g)
	NgeActionArt.px_line(ci, a, b, col, thick, g)

static func _shadow(ci: CanvasItem, rx: float, ry: float, col: Color, a: float = 0.50) -> void:
	NgeActionArt.px_blob(ci, 0.0, 1.0, rx, ry, NgeActionArt.with_a(col, a), P)

static func _ring(ci: CanvasItem, c: Vector2, r: float, col: Color, thick: float = 1.5) -> void:
	NgeActionArt.px_ring(ci, c, r, thick, col, P)

## Pixel sparkle / plus-shaped glint.
static func _spark(ci: CanvasItem, c: Vector2, r: float, col: Color) -> void:
	NgeActionArt.sparkle(ci, c, r, col, 0.0)

## Chunky pixel 4-point star burst (hit flash / boss emblem).
static func _burst_star(ci: CanvasItem, c: Vector2, r: float, col: Color, rot: float = 0.0) -> void:
	var g := maxf(P, r * 0.3)
	var cx := NgeActionArt.pix_floor(c.x, g)
	var cy := NgeActionArt.pix_floor(c.y, g)
	NgeActionArt.px_rect(ci, cx - g, cy - r, g * 2.0, r * 2.0, col, g)
	NgeActionArt.px_rect(ci, cx - r, cy - g, r * 2.0, g * 2.0, col, g)
	# diagonal accent blocks
	if r > g * 2.0:
		for d in [[-1, -1], [1, -1], [-1, 1], [1, 1]]:
			NgeActionArt.px_rect(ci, cx + float(d[0]) * r * 0.55 - g * 0.5, cy + float(d[1]) * r * 0.55 - g * 0.5, g, g, col, g)
	NgeActionArt.px_rect(ci, cx - g, cy - g, g * 2.0, g * 2.0, Color(1, 1, 1, col.a), g)
	var _rot := rot

static func _rot(dir: Vector2) -> Vector2:
	if dir.length() < 0.01:
		return Vector2(0.0, -1.0)
	return dir.normalized()

## 3-tone pixel line for weapons / limbs with highlight edge.
static func _blade(ci: CanvasItem, base: Vector2, tip: Vector2, col: Color, hi: Color, thick: float = 2.0) -> void:
	_section(ci, base, tip, col, thick)
	var d := (tip - base)
	if d.length() > 0.01:
		var n := d.normalized()
		var perp := Vector2(-n.y, n.x)
		_pl(ci, base + perp * P * 0.6, tip - n * P * 2.0 + perp * P * 0.6, hi, 1.0)

## Pixel spearhead: stepped diamond blocks (outline -> blade -> ridge highlight).
static func _spearhead(ci: CanvasItem, base: Vector2, dir: Vector2, col: Color, hi: Color, scale: float = 1.0) -> void:
	var d := dir.normalized()
	var p := Vector2(-d.y, d.x)
	var g := P
	var lens := [6.0, 12.0, 18.0, 24.0, 30.0]
	for i in lens.size():
		var t: float = lens[i] * scale
		var half_w := (2.0 if i == 4 else (4.0 if i == 3 else (6.0 if i == 2 else 8.0))) * scale * g * 0.5
		var c := base + d * t
		if i == 1:
			# collar
			_p(ci, c.x - p.x * half_w - g * 2.0 - g, c.y - p.y * half_w - g * 2.0 - g, g * 4.0 + g * 4.0, g * 4.0 + g * 4.0, OUTLINE, g)
		_p(ci, c.x - p.x * (half_w + g) - g, c.y - p.y * (half_w + g) - g, g * 2.0 + g * 2.0, g * 2.0 + g * 2.0, OUTLINE, g)
		_pl(ci, c - p * (half_w + g), c + p * (half_w + g), OUTLINE, 1.0, g)
		_pl(ci, c - p * half_w, c + p * half_w, col, 1.5 if i < 3 else 1.0, g)
	_pl(ci, base + d * (4.0 * scale), base + d * (28.0 * scale), hi, 1.0, g)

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
	var sdir := Vector2(dir.x, -dir.y)
	if sdir.length() < 0.01:
		sdir = Vector2(0.0, -1.0)
	sdir = sdir.normalized()
	var perp := Vector2(-sdir.y, sdir.x)
	# colours (hit flash whitens the palette blocks)
	var steel := armor
	var steel_d := Color("#9AA6CC")
	var steel_hi := Color("#FFFFFF")
	var blue := Color("#2A48C8")
	var blue_d := Color("#182C84")
	var blue_hi := Color("#5878F0")
	var red := cape
	var red_d := cape.darkened(0.32)
	var red_hi := cape.lightened(0.30)
	if hit > 0.0:
		steel = steel.lerp(Color(1.0, 0.98, 0.92), hit * 0.8)
		steel_d = steel_d.lerp(Color(1.0, 0.94, 0.88), hit * 0.6)
		blue = blue.lerp(Color(1.0, 0.94, 0.88), hit * 0.7)
		red = red.lerp(Color(1.0, 0.88, 0.80), hit * 0.6)
	var bob := NgeActionArt.pix_floor(sin(stride * 10.0) * 2.0 * move_k + sin(t * 2.1) * 1.0, P)
	var by := bob
	# shadow + underfoot pixel aura
	_shadow(ci, 30.0, 9.0, pal["shadow"], 0.55 * a)
	if has_baby or has_sword:
		var aura_col: Color = baby_col if has_baby else sword_col
		var pulse := 0.5 + 0.5 * sin(t * 3.2)
		_ring(ci, Vector2(0.0, 1.0), 34.0 + pulse * 4.0, NgeActionArt.with_a(aura_col, 0.75 * a), 2.0)
		if has_sword:
			for k: int in 2:
				var sa := t * 1.2 + float(k) * PI
				NgeActionArt.pixel_arc(ci, Vector2(0.0, -48.0), 50.0, sa, sa + 1.1, NgeActionArt.with_a(sword_col, 0.7 * a), P, 1.5)
	# ---------- cape flowing behind (red blocks, dark inner, gold hem blocks)
	var flow := NgeActionArt.pix_floor(sin(t * 5.0) * 5.0 + sin(stride * 8.4) * 3.0 * move_k - thrust * 5.0, P)
	_out(ci, -46.0 + flow, -92.0 + by, 30.0, 26.0, red_d, P)
	_p(ci, -46.0 + flow, -92.0 + by, 26.0, 6.0, red, P)
	_out(ci, -56.0 + flow * 1.3, -66.0 + by, 28.0, 34.0, red_d, P)
	_p(ci, -56.0 + flow * 1.3, -66.0 + by, 20.0, 8.0, red, P)
	_p(ci, -56.0 + flow * 1.3, -32.0 + by, 28.0, 4.0, gold, P)
	_p(ci, -58.0 + flow * 1.5, -40.0 + by, 10.0, 8.0, red, P)
	_p(ci, -50.0 + flow * 1.2, -50.0 + by, 6.0, 10.0, red_hi, P)
	_p(ci, -52.0 + flow * 1.4, -26.0 + by, 8.0, 4.0, red_d, P)
	# ---------- 阿斗 on the back (gold swaddle bundle + pixel glow)
	if has_baby:
		var bp := Vector2(-24.0, -84.0 + by)
		var g2 := 0.5 + 0.5 * sin(t * 5.0)
		_spark(ci, bp + Vector2(-12.0, -18.0), 10.0 + g2 * 4.0, NgeActionArt.with_a(baby_col, 0.95 * a))
		_spark(ci, bp + Vector2(12.0, -22.0), 7.0, NgeActionArt.with_a(Color(1, 1, 0.9), 0.85 * a))
		_out(ci, bp.x - 12.0, bp.y - 12.0, 24.0, 26.0, baby_col, P)
		_p(ci, bp.x - 12.0, bp.y - 12.0, 24.0, 6.0, baby_col.lightened(0.35), P)
		_p(ci, bp.x - 12.0, bp.y + 8.0, 24.0, 6.0, baby_col.darkened(0.25), P)
		_p(ci, bp.x - 4.0, bp.y - 8.0, 12.0, 12.0, Color("#FFF4D8"), P)
		_p(ci, bp.x - 2.0, bp.y - 4.0, 2.0, 2.0, OUTLINE, P)
		_p(ci, bp.x + 2.0, bp.y - 4.0, 2.0, 2.0, OUTLINE, P)
		_p(ci, bp.x - 12.0, bp.y - 2.0, 24.0, 4.0, red, P)
		for k: int in 3:
			var mt := fposmod(t * 0.55 + float(k) * 0.33, 1.0)
			_p(ci, bp.x + sin(t * 2.0 + float(k) * 2.0) * 8.0, bp.y - 18.0 - mt * 26.0, P * 2.0, P * 2.0, NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.9 * a), P)
	# ---------- legs (blue thigh, silver greave, gold knee, blue boot)
	var sw := sin(stride * 10.0) * move_k
	var lift_l := maxf(0.0, cos(stride * 10.0)) * 4.0 * move_k
	var lift_r := maxf(0.0, -cos(stride * 10.0)) * 4.0 * move_k
	_draw_hero_leg(ci, -14.0, -44.0, sw * 4.0, lift_l, outline, steel, steel_d, steel_hi, blue, blue_d, blue_hi, gold, a)
	_draw_hero_leg(ci, 14.0, -44.0, -sw * 4.0, lift_r, outline, steel, steel_d, steel_hi, blue, blue_d, blue_hi, gold, a)
	# ---------- skirt / tassets: silver plates + blue tabard + gold hem
	_bev(ci, -22.0, -62.0 + by, 16.0, 24.0, steel, P)
	_p(ci, -22.0, -62.0 + by, 16.0, 4.0, steel_hi, P)
	_p(ci, -22.0, -40.0 + by, 16.0, 4.0, gold, P)
	_bev(ci, 6.0, -62.0 + by, 16.0, 24.0, steel, P)
	_p(ci, 6.0, -62.0 + by, 16.0, 4.0, steel_hi, P)
	_p(ci, 6.0, -40.0 + by, 16.0, 4.0, gold, P)
	_out(ci, -8.0, -62.0 + by, 16.0, 28.0, blue, P)
	_p(ci, -8.0, -62.0 + by, 16.0, 4.0, blue_hi, P)
	_p(ci, 4.0, -58.0 + by, 4.0, 24.0, blue_d, P)
	_p(ci, -8.0, -40.0 + by, 16.0, 4.0, gold, P)
	_p(ci, -4.0, -36.0 + by, 8.0, 4.0, blue_d, P)
	# ---------- torso: silver cuirass, blue side panels, gold collar V, cyan gem
	_bev(ci, -18.0, -90.0 + by, 36.0, 28.0, steel, P)
	_p(ci, -18.0, -90.0 + by, 6.0, 28.0, steel_hi, P)
	_p(ci, 10.0, -68.0 + by, 8.0, 6.0, steel_d, P)
	_p(ci, -18.0, -74.0 + by, 4.0, 4.0, steel_d, P)
	# blue side panels
	_out(ci, -24.0, -82.0 + by, 6.0, 18.0, blue, P)
	_out(ci, 18.0, -82.0 + by, 6.0, 18.0, blue, P)
	# collar V blocks + gem
	for i in 3:
		_p(ci, -14.0 + float(i) * 4.0, -90.0 + by + float(i) * 4.0, 4.0, 4.0, gold, P)
		_p(ci, 10.0 - float(i) * 4.0, -90.0 + by + float(i) * 4.0, 4.0, 4.0, gold, P)
	_out(ci, -4.0, -80.0 + by, 8.0, 8.0, gold, P)
	_p(ci, -2.0, -78.0 + by, 4.0, 4.0, sword_col, P)
	_p(ci, -2.0, -78.0 + by, 2.0, 2.0, Color("#FFFFFF"), P)
	# belt + gold buckle
	_p(ci, -20.0, -68.0 + by, 40.0, 8.0, OUTLINE, P)
	_p(ci, -18.0, -66.0 + by, 36.0, 4.0, Color("#1E2860"), P)
	_p(ci, -4.0, -68.0 + by, 8.0, 8.0, gold, P)
	_p(ci, -2.0, -66.0 + by, 4.0, 4.0, blue_hi, P)
	# ---------- pauldrons (silver + blue underside + gold trim)
	for sgn: float in [-1.0, 1.0]:
		var px := sgn * 26.0
		_out(ci, px - 10.0, -98.0 + by, 20.0, 16.0, steel, P)
		_p(ci, px - 10.0, -98.0 + by, 20.0, 4.0, steel_hi, P)
		_p(ci, px - 10.0, -86.0 + by, 20.0, 4.0, blue, P)
		_p(ci, px + (4.0 if sgn > 0.0 else -8.0), -94.0 + by, 4.0, 8.0, steel_d, P)
		_p(ci, px - 12.0 if sgn < 0.0 else px + 8.0, -86.0 + by, 4.0, 4.0, gold, P)
	# ---------- left arm (blue sleeve + silver gauntlet + hand)
	_pl(ci, Vector2(-28.0, -86.0 + by), Vector2(-32.0, -72.0 + by), OUTLINE, 4.0)
	_pl(ci, Vector2(-28.0, -86.0 + by), Vector2(-32.0, -72.0 + by), blue, 2.0)
	_pl(ci, Vector2(-32.0, -72.0 + by), Vector2(-26.0, -60.0 + by), OUTLINE, 4.0)
	_pl(ci, Vector2(-32.0, -72.0 + by), Vector2(-26.0, -60.0 + by), steel, 2.0)
	_pc(ci, -26.0, -58.0 + by, 8.0, 8.0, OUTLINE, P)
	_pc(ci, -26.0, -58.0 + by, 4.0, 4.0, SKIN, P)
	# 青釭剑 scabbard on the left hip
	if has_sword:
		_pl(ci, Vector2(-20.0, -64.0 + by), Vector2(-38.0, -36.0 + by), OUTLINE, 3.0)
		_pl(ci, Vector2(-20.0, -64.0 + by), Vector2(-38.0, -36.0 + by), Color("#16246A"), 1.5)
		_pl(ci, Vector2(-22.0, -60.0 + by), Vector2(-36.0, -38.0 + by), NgeActionArt.with_a(sword_col, 0.95 * a), 1.0)
		_pc(ci, -20.0, -64.0 + by, 4.0, 4.0, gold, P)
	# ---------- head (silver helmet + red plume + face with thick brows)
	var hp := Vector2(0.0, -104.0 + by)
	# neck
	_p(ci, -4.0, -96.0 + by, 8.0, 8.0, OUTLINE, P)
	_p(ci, -2.0, -96.0 + by, 4.0, 8.0, SKIN_SHADE, P)
	# red scarf + tail
	_p(ci, -14.0, -96.0 + by, 28.0, 8.0, OUTLINE, P)
	_p(ci, -12.0, -96.0 + by, 24.0, 4.0, red, P)
	_p(ci, -14.0 + NgeActionArt.pix_floor(sin(t * 5.0) * 2.0, P), -92.0 + by, 8.0, 8.0, red_d, P)
	# face: skin block with jaw + shade column
	_out(ci, -10.0, hp.y - 8.0, 20.0, 20.0, SKIN, P)
	_p(ci, 4.0, hp.y - 6.0, 4.0, 16.0, SKIN_SHADE, P)
	_p(ci, -8.0, hp.y + 10.0, 16.0, 4.0, SKIN, P)
	# thick slanted brows (dark 2-step blocks) + sharp small eyes (cyan glint)
	_p(ci, -10.0, hp.y - 4.0, 6.0, 2.0, OUTLINE, P)
	_p(ci, -6.0, hp.y - 2.0, 4.0, 2.0, OUTLINE, P)
	_p(ci, 4.0, hp.y - 4.0, 6.0, 2.0, OUTLINE, P)
	_p(ci, 2.0, hp.y - 2.0, 4.0, 2.0, OUTLINE, P)
	_p(ci, -8.0, hp.y, 4.0, 4.0, OUTLINE, P)
	_p(ci, 4.0, hp.y, 4.0, 4.0, OUTLINE, P)
	_p(ci, -8.0, hp.y, 2.0, 2.0, sword_col, P)
	_p(ci, 4.0, hp.y, 2.0, 2.0, sword_col, P)
	# nose shade + mouth line
	_p(ci, 0.0, hp.y + 4.0, 2.0, 4.0, SKIN_SHADE, P)
	_p(ci, -2.0, hp.y + 10.0, 6.0, 2.0, Color("#7A3A2A"), P)
	# silver helmet: dome + cheek guards + gold brow band + gem
	_bev(ci, -16.0, hp.y - 20.0, 32.0, 14.0, steel, P)
	_p(ci, -16.0, hp.y - 20.0, 32.0, 4.0, steel_hi, P)
	_p(ci, 10.0, hp.y - 18.0, 6.0, 12.0, steel_d, P)
	_p(ci, -20.0, hp.y - 8.0, 40.0, 6.0, OUTLINE, P)
	_p(ci, -18.0, hp.y - 8.0, 36.0, 4.0, gold, P)
	_out(ci, -18.0, hp.y - 4.0, 6.0, 14.0, steel, P)
	_out(ci, 12.0, hp.y - 4.0, 6.0, 14.0, steel, P)
	_p(ci, -4.0, hp.y - 12.0, 8.0, 6.0, gold, P)
	_p(ci, -2.0, hp.y - 10.0, 4.0, 2.0, sword_col, P)
	# red plume on the helmet (blocks + swaying tail)
	var psw := NgeActionArt.pix_floor(sin(t * 4.2) * 4.0 + sin(stride * 7.0) * 2.0 * move_k, P)
	_out(ci, -4.0, hp.y - 30.0, 8.0, 12.0, red, P)
	_p(ci, -2.0, hp.y - 30.0, 4.0, 4.0, red_hi, P)
	_p(ci, -12.0 + psw * 0.5, hp.y - 28.0, 8.0, 6.0, OUTLINE, P)
	_p(ci, -10.0 + psw * 0.5, hp.y - 28.0, 6.0, 4.0, red_d, P)
	_p(ci, -20.0 + psw, hp.y - 24.0, 10.0, 6.0, OUTLINE, P)
	_p(ci, -18.0 + psw, hp.y - 24.0, 8.0, 4.0, red, P)
	_p(ci, -26.0 + psw * 1.3, hp.y - 16.0, 8.0, 4.0, red_d, P)
	# ---------- right arm + 龙胆亮银枪
	var hand := Vector2(30.0, -70.0 + by) + sdir * (thrust * 16.0)
	_pl(ci, Vector2(26.0, -88.0 + by), Vector2(30.0, -76.0 + by), OUTLINE, 4.0)
	_pl(ci, Vector2(26.0, -88.0 + by), Vector2(30.0, -76.0 + by), blue, 2.0)
	_pl(ci, Vector2(30.0, -76.0 + by), hand, OUTLINE, 4.0)
	_pl(ci, Vector2(30.0, -76.0 + by), hand, steel, 2.0)
	_pc(ci, hand.x, hand.y, 8.0, 8.0, OUTLINE, P)
	_pc(ci, hand.x, hand.y, 4.0, 4.0, gold, P)
	var shaft_back := hand - sdir * 42.0
	var shaft_tip := hand + sdir * (64.0 + thrust * 52.0)
	_section(ci, shaft_back, shaft_tip, spear_col, 2.0)
	_pl(ci, shaft_back + perp * P - sdir * 4.0, shaft_tip - sdir * 8.0 + perp * P, Color("#FFFFFF"), 1.0)
	_pl(ci, shaft_back - perp * P * 0.5, shaft_tip - sdir * 10.0 - perp * P * 0.5, Color("#8A9AE0"), 1.0)
	# gold dragon collar + red tassel blocks
	var collar := hand + sdir * (52.0 + thrust * 44.0)
	_out(ci, collar.x - 4.0, collar.y - 4.0, 8.0, 8.0, gold, P)
	_p(ci, collar.x - 2.0, collar.y - 2.0, 4.0, 4.0, gold.darkened(0.3), P)
	for k: int in 4:
		var sway := NgeActionArt.pix_floor(sin(t * 6.0 + float(k) * 1.3) * 4.0 + (float(k) - 1.5) * 3.0, P)
		var tp := collar - sdir * (8.0 + float(k) * 5.0) + perp * sway
		_pl(ci, collar - sdir * 4.0, tp, OUTLINE, 2.0)
		_pl(ci, collar - sdir * 4.0, tp, red if k % 2 == 0 else red_hi, 1.0)
	# spearhead
	_spearhead(ci, shaft_tip - sdir * 4.0, sdir, steel_hi, Color("#FFFFFF"), 1.0)
	_p(ci, shaft_tip.x + sdir.x * 26.0 - 2.0, shaft_tip.y + sdir.y * 26.0 - 2.0, 4.0, 4.0, spear_col, P)
	# cyan 青釭剑 glint on the spear tip once held
	if has_sword:
		var sg := 0.5 + 0.5 * sin(t * 11.0)
		_spark(ci, shaft_tip + sdir * 22.0, 16.0 + sg * 5.0, NgeActionArt.with_a(sword_col, 0.95 * a))
		_pl(ci, shaft_tip - sdir * 4.0 + perp * 4.0, shaft_tip + sdir * 24.0 - perp * 4.0, NgeActionArt.with_a(sword_col, 0.95 * a), 1.0)
	# dodge: pixel speed blocks behind
	if dodge > 0.0:
		var ddir := -Vector2(st.get("dodge_dir", Vector2(0, 1)))
		ddir = Vector2(ddir.x, -ddir.y)
		if ddir.length() > 0.01:
			ddir = ddir.normalized()
			var dperp := Vector2(-ddir.y, ddir.x)
			for k: int in 4:
				var off := dperp * (float(k) - 1.5) * 8.0
				for j in 4:
					var p0 := Vector2(0.0, -60.0) + off - ddir * (30.0 + 14.0 * float(k) + 10.0 * float(j))
					_p(ci, p0.x, p0.y, 6.0, 3.0, Color(1, 1, 1, 0.65 * dodge * a), P)
	# ---------- attack: pixel spear thrust crescent (white / cyan / gold blocks)
	if thrust > 0.16:
		var ac := hand + sdir * (26.0 + thrust * 8.0)
		var base_ang := sdir.angle()
		var r1 := 52.0 + thrust * 16.0
		var ta := clampf((thrust - 0.16) / 0.5, 0.0, 1.0)
		NgeActionArt.pixel_arc(ci, ac, r1 + 8.0, base_ang - 1.05, base_ang + 1.05, NgeActionArt.with_a(sword_col, 0.45 * ta * a), P * 1.5, 1.5)
		NgeActionArt.pixel_arc(ci, ac, r1, base_ang - 0.92, base_ang + 0.92, NgeActionArt.with_a(Color("#DFF8FF"), 0.95 * ta * a), P, 2.5)
		NgeActionArt.pixel_arc(ci, ac, r1 - 4.0, base_ang - 0.70, base_ang + 0.70, Color(1.0, 1.0, 1.0, 0.98 * ta * a), P, 2.0)
		if has_sword:
			NgeActionArt.pixel_arc(ci, ac, r1 + 12.0, base_ang - 0.76, base_ang + 0.76, NgeActionArt.with_a(Color("#3CF0E0"), 0.75 * ta * a), P * 1.5, 1.5)
		for sgn: float in [-1.0, 1.0]:
			var tip_dir := Vector2(cos(base_ang + sgn * 0.9), sin(base_ang + sgn * 0.9))
			_burst_star(ci, ac + tip_dir * r1, 11.0 * ta + 4.0, NgeActionArt.with_a(Color("#FFFFFF"), 0.95 * ta * a))
		for k: int in 4:
			var side := perp * (float(k) - 1.5) * 8.0
			_pl(ci, hand + sdir * 14.0 + side, hand + sdir * (48.0 + thrust * 34.0) + side, NgeActionArt.with_a(Color("#DFFAFF"), 0.75 * ta * a), 1.0)
			_pl(ci, hand + sdir * 22.0 + side, hand + sdir * (40.0 + thrust * 24.0) + side, Color(1.0, 1.0, 1.0, 0.85 * ta * a), 1.0)
	# underfoot dust blocks while moving
	if move_k > 0.3 and dodge <= 0.0:
		var dstep := int(fposmod(stride * 10.0, 4.0))
		for k: int in 2:
			_p(ci, -10.0 + float(k) * 14.0 + float(dstep), 2.0, 6.0, 3.0, Color(0.65, 0.62, 0.75, 0.5 * a * move_k), P)

## Heroic white-armor highlight colour helper.
static func sheet_hi(c: Color) -> Color:
	return c.lightened(0.45)

static func _draw_hero_leg(ci: CanvasItem, x: float, hip_y: float, dx: float, lift: float, outline: Color, steel: Color, steel_d: Color, steel_hi: Color, blue: Color, blue_d: Color, blue_hi: Color, gold: Color, a: float) -> void:
	var side := 1.0 if x >= 0.0 else -1.0
	var lx := x + dx
	var ay := lift
	# blue thigh
	_out(ci, lx - 6.0, hip_y + ay, 12.0, 16.0, blue_d, P)
	_p(ci, lx - 6.0, hip_y + ay, 4.0, 16.0, blue, P)
	# gold knee guard
	_out(ci, lx - 8.0, hip_y + 12.0 + ay, 16.0, 6.0, gold, P)
	_p(ci, lx - 6.0, hip_y + 12.0 + ay, 6.0, 2.0, Color("#FFF4B0"), P)
	# silver greave
	_bev(ci, lx - 7.0, hip_y + 18.0 + ay, 14.0, 14.0, steel, P)
	_p(ci, lx - 7.0, hip_y + 18.0 + ay, 4.0, 14.0, steel_hi, P)
	_p(ci, lx + 3.0, hip_y + 22.0 + ay, 4.0, 10.0, steel_d, P)
	# pointed blue boot with gold toe block
	_out(ci, lx - 8.0, -10.0 + ay, 18.0, 10.0, blue, P)
	_p(ci, lx - 8.0, -10.0 + ay, 18.0, 3.0, blue_hi, P)
	_p(ci, lx + 8.0 * side + (4.0 if side > 0.0 else -4.0), -6.0 + ay, 6.0, 6.0, blue_d, P)
	_p(ci, lx - 8.0, -4.0 + ay, 18.0, 2.0, gold, P)
	var _o := outline
	var _aa := a

static func draw_afterimage(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, col: Color, a: float, dir: Vector2) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var d := Vector2(dir.x, -dir.y).normalized() if dir.length() > 0.01 else Vector2(0.0, -1.0)
	# block ghost silhouette: cape, legs, torso, head, spear, speed blocks
	_p(ci, -54.0, -86.0, 30.0, 56.0, NgeActionArt.with_a(col, a * 0.45), P)
	_p(ci, -14.0, -44.0, 12.0, 42.0, NgeActionArt.with_a(col, a * 0.6), P)
	_p(ci, 4.0, -44.0, 12.0, 42.0, NgeActionArt.with_a(col, a * 0.6), P)
	_p(ci, -20.0, -92.0, 40.0, 50.0, NgeActionArt.with_a(col, a * 0.72), P)
	_p(ci, -18.0, -90.0, 10.0, 40.0, NgeActionArt.with_a(Color("#FFFFFF"), a * 0.55), P)
	_p(ci, -16.0, -126.0, 32.0, 30.0, NgeActionArt.with_a(col, a * 0.8), P)
	_p(ci, -20.0, -118.0, 40.0, 8.0, NgeActionArt.with_a(Color("#FFFFFF"), a * 0.6), P)
	_p(ci, -26.0, -136.0, 16.0, 12.0, NgeActionArt.with_a(Color("#FFFFFF"), a * 0.5), P)
	_pl(ci, Vector2(28.0, -70.0), Vector2(28.0, -70.0) + d * 76.0, NgeActionArt.with_a(Color("#E8FCFF"), a * 0.95), 2.0)
	for k: int in 3:
		var off := Vector2(-d.y, d.x) * (float(k) - 1.0) * 10.0
		for j in 3:
			var p0 := Vector2(0.0, -64.0) + off - d * (30.0 + 16.0 * float(k) + 12.0 * float(j))
			_p(ci, p0.x, p0.y, 8.0, 4.0, NgeActionArt.with_a(Color("#9FF0FF"), a * 0.6), P)

# ---------------------------------------------------------------- 曹兵 / 曹军精锐

static func draw_enemy(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, enemy: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var etype := str(enemy.get("type", ""))
	var hit := clampf(float(enemy.get("hit_flash", 0.0)) / 0.14, 0.0, 1.0)
	var base_col: Color
	match etype:
		"cao_archer":
			base_col = Color("#7A521E")
		"cao_cavalry":
			base_col = Color("#4A2E7A")
		"xiahou_en":
			base_col = Color("#1E48B8")
		"cao_elite":
			base_col = Color("#3A1C62")
		_:
			base_col = Color("#4A1826")
	if hit > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.8)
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
	var s2 := P * (1.0 if not elite else 1.1)
	var dark := col.darkened(0.36)
	var mid := col
	var lite := col.lightened(0.30)
	var trim: Color = Color("#C8202C") if not elite else Color("#8A2AE0")
	var red := Color("#C8202C")
	var by := NgeActionArt.pix_floor(sin(anim * 8.0 + id) * 2.0 + (sin(t * 2.0 + id) * 1.0 if elite else 0.0), s2)
	var stride := anim * 9.0 + id
	var sw := sin(stride)
	_shadow(ci, 24.0 * sc, 8.0 * sc, pal["shadow"], 0.52)
	if elite:
		var pulse := 0.5 + 0.5 * sin(t * 3.0)
		_ring(ci, Vector2(0.0, 1.0), 32.0 + pulse * 4.0, NgeActionArt.with_a(lite, 0.85), 2.0)
		# red cape blocks behind
		var fl := NgeActionArt.pix_floor(sin(t * 4.0 + id) * 4.0, s2)
		_out(ci, -40.0 + fl, -54.0 + by, 20.0, 44.0, red.darkened(0.35), s2)
		_p(ci, -40.0 + fl, -54.0 + by, 16.0, 8.0, red, s2)
		_p(ci, -40.0 + fl, -14.0 + by, 20.0, 4.0, gold, s2)
	# legs: dark cloth columns + boots
	for sgn: float in [-1.0, 1.0]:
		var lx := sgn * 8.0 + sw * 4.0 * sgn
		_out(ci, lx - 5.0, -30.0 + by * 0.5, 10.0, 24.0, dark, s2)
		_p(ci, lx - 5.0, -30.0 + by * 0.5, 3.0, 24.0, mid, s2)
		_out(ci, lx - 7.0, -8.0, 16.0 * sgn if sgn > 0 else 14.0, 8.0, Color("#2A1E28"), s2)
		_p(ci, lx - 7.0 if sgn < 0.0 else lx + 7.0, -8.0, 6.0, 8.0, Color("#2A1E28"), s2)
		_p(ci, lx - 5.0, -4.0, 10.0, 2.0, gold, s2)
	# armored skirt with trim hem
	_bev(ci, -16.0, -42.0 + by, 32.0, 18.0, mid, s2)
	_p(ci, -16.0, -42.0 + by, 32.0, 4.0, lite, s2)
	_p(ci, 2.0, -38.0 + by, 14.0, 14.0, dark, s2)
	_p(ci, -16.0, -28.0 + by, 32.0, 4.0, gold, s2)
	_p(ci, -2.0, -42.0 + by, 4.0, 18.0, OUTLINE, s2)
	# torso: dark ironscale blocks + trim + gold belt
	_bev(ci, -15.0, -64.0 + by, 30.0, 24.0, mid, s2)
	_p(ci, -15.0, -64.0 + by, 30.0, 4.0, lite, s2)
	_p(ci, -15.0, -50.0 + by, 30.0, 2.0, dark, s2)
	_p(ci, 4.0, -60.0 + by, 11.0, 20.0, dark, s2)
	_p(ci, -15.0, -44.0 + by, 30.0, 6.0, OUTLINE, s2)
	_p(ci, -13.0, -43.0 + by, 26.0, 3.0, gold, s2)
	_p(ci, -3.0, -45.0 + by, 6.0, 7.0, trim, s2)
	# shoulder pads
	for sgn: float in [-1.0, 1.0]:
		_out(ci, sgn * 17.0 - 7.0, -66.0 + by, 14.0, 10.0, dark, s2)
		_p(ci, sgn * 17.0 - 7.0, -66.0 + by, 14.0, 3.0, trim, s2)
		_p(ci, sgn * 17.0 - 2.0, -60.0 + by, 4.0, 4.0, gold, s2)
	# round shield (left arm): pixel octagon gold rim + red face + gold boss
	var shc := Vector2(-20.0, -44.0 + by)
	_blob(ci, shc.x, shc.y, 14.0, 17.0, OUTLINE, s2)
	_blob(ci, shc.x, shc.y, 11.0, 14.0, gold, s2)
	_blob(ci, shc.x, shc.y, 8.0, 11.0, Color("#A81C28"), s2)
	_blob(ci, shc.x - 2.0, shc.y - 3.0, 3.0, 4.0, Color("#E84040"), s2)
	_pc(ci, shc.x, shc.y, 5.0, 5.0, gold, s2)
	_pc(ci, shc.x, shc.y, 2.0, 2.0, Color("#FFF4B0"), s2)
	# weapon arm + spear / halberd
	var hand := Vector2(20.0, -48.0 + by)
	_pl(ci, Vector2(18.0, -58.0 + by), hand, OUTLINE, 4.0, s2)
	_pl(ci, Vector2(18.0, -58.0 + by), hand, mid, 2.0, s2)
	_pc(ci, hand.x, hand.y, 6.0, 6.0, OUTLINE, s2)
	_pc(ci, hand.x, hand.y, 3.0, 3.0, SKIN, s2)
	if elite:
		# 戟: long shaft + crescent blade + gold collar
		var tip := Vector2(40.0, -104.0 + by)
		_section(ci, Vector2(12.0, -10.0 + by), tip, steel, 1.5, s2)
		_spearhead(ci, tip - Vector2(0.0, 2.0), Vector2(0.12, -1.0), steel, Color("#FFFFFF"), 1.1)
		NgeActionArt.pixel_arc(ci, tip + Vector2(8.0, 6.0), 12.0, -1.4, 1.0, OUTLINE, s2, 2.5)
		NgeActionArt.pixel_arc(ci, tip + Vector2(8.0, 6.0), 12.0, -1.4, 1.0, steel, s2, 1.5)
		_pc(ci, tip.x, tip.y + 2.0, 6.0, 6.0, OUTLINE, s2)
		_pc(ci, tip.x, tip.y + 2.0, 3.0, 3.0, gold, s2)
	else:
		var tip2 := Vector2(34.0, -94.0 + by)
		_section(ci, Vector2(10.0, -14.0 + by), tip2, steel, 1.5, s2)
		_spearhead(ci, tip2 - Vector2(0.0, 2.0), Vector2(0.2, -1.0), steel, Color("#FFFFFF"), 0.9)
	# head: blocky face + fierce brows + small eyes + dark helmet with trim
	var hp := Vector2(0.0, -74.0 + by)
	_p(ci, -3.0, -66.0 + by, 6.0, 6.0, SKIN_SHADE, s2)
	_out(ci, -9.0, hp.y - 7.0, 18.0, 18.0, SKIN, s2)
	_p(ci, 3.0, hp.y - 5.0, 5.0, 14.0, SKIN_SHADE, s2)
	_p(ci, -7.0, hp.y + 9.0, 12.0, 3.0, SKIN, s2)
	# angry brows + small eyes (yellow / red glints)
	_p(ci, -9.0, hp.y - 3.0, 6.0, 2.0, OUTLINE, s2)
	_p(ci, -5.0, hp.y - 1.0, 4.0, 2.0, OUTLINE, s2)
	_p(ci, 3.0, hp.y - 3.0, 6.0, 2.0, OUTLINE, s2)
	_p(ci, 1.0, hp.y - 1.0, 4.0, 2.0, OUTLINE, s2)
	var eye_col: Color = Color("#FFD02E") if not elite else Color("#FF3B5C")
	_p(ci, -7.0, hp.y, 4.0, 3.0, eye_col, s2)
	_p(ci, 3.0, hp.y, 4.0, 3.0, eye_col, s2)
	_p(ci, -6.0, hp.y, 2.0, 2.0, OUTLINE, s2)
	_p(ci, 4.0, hp.y, 2.0, 2.0, OUTLINE, s2)
	_p(ci, -2.0, hp.y + 7.0, 4.0, 2.0, Color("#6A2A2A"), s2)
	# helmet dome + gold band + cheek guards
	_bev(ci, -12.0, hp.y - 17.0, 24.0, 12.0, dark, s2)
	_p(ci, -12.0, hp.y - 17.0, 24.0, 3.0, lite, s2)
	_p(ci, 6.0, hp.y - 15.0, 6.0, 10.0, col.darkened(0.5), s2)
	_p(ci, -13.0, hp.y - 6.0, 26.0, 5.0, OUTLINE, s2)
	_p(ci, -12.0, hp.y - 6.0, 24.0, 3.0, gold, s2)
	_out(ci, -14.0, hp.y - 2.0, 5.0, 11.0, dark, s2)
	_out(ci, 9.0, hp.y - 2.0, 5.0, 11.0, dark, s2)
	_p(ci, -2.0, hp.y - 9.0, 4.0, 4.0, trim, s2)
	if elite:
		# gold horns + crimson plume
		_p(ci, -18.0, hp.y - 26.0, 6.0, 10.0, OUTLINE, s2)
		_p(ci, -18.0, hp.y - 26.0, 4.0, 8.0, gold, s2)
		_p(ci, 12.0, hp.y - 26.0, 6.0, 10.0, OUTLINE, s2)
		_p(ci, 12.0, hp.y - 26.0, 4.0, 8.0, gold, s2)
		_p(ci, -3.0, hp.y - 30.0, 6.0, 14.0, OUTLINE, s2)
		_p(ci, -2.0 + NgeActionArt.pix_floor(sin(t * 5.0 + id) * 3.0, s2), hp.y - 29.0, 4.0, 12.0, red, s2)
	else:
		_p(ci, -3.0, hp.y - 28.0, 6.0, 12.0, OUTLINE, s2)
		_p(ci, -2.0 + NgeActionArt.pix_floor(sin(t * 5.0 + id) * 2.0, s2), hp.y - 27.0, 4.0, 10.0, red, s2)
		_p(ci, -2.0, hp.y - 27.0, 2.0, 4.0, red.lightened(0.35), s2)
	if state == "telegraph":
		_ring(ci, Vector2(0.0, -30.0), 30.0, NgeActionArt.with_a(pal["hp"], 0.85), 2.0)

# ---------------------------------------------------------------- 曹弓兵

static func _draw_archer(ci: CanvasItem, env: Dictionary, col: Color, anim: float, shoot_timer: float, hit: float, state: String) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var by := NgeActionArt.pix_floor(sin(anim * 7.0) * 2.0, P)
	var dark := col.darkened(0.36)
	var lite := col.lightened(0.30)
	_shadow(ci, 20.0, 7.0, pal["shadow"], 0.5)
	# legs + boots
	for sgn: float in [-1.0, 1.0]:
		_out(ci, sgn * 6.0 - 5.0, -28.0 + by * 0.5, 10.0, 22.0, Color("#4A3418"), P)
		_out(ci, sgn * 6.0 - 7.0, -8.0, 14.0, 8.0, Color("#2A1E14"), P)
		_p(ci, sgn * 6.0 - 7.0, -4.0, 14.0, 2.0, pal["gold"], P)
	# robe skirt + gold hem
	_bev(ci, -13.0, -44.0 + by, 26.0, 18.0, col, P)
	_p(ci, -13.0, -30.0 + by, 26.0, 4.0, pal["gold"], P)
	_p(ci, 2.0, -44.0 + by, 10.0, 14.0, dark, P)
	# leather torso + diagonal strap + red sash
	_bev(ci, -12.0, -64.0 + by, 24.0, 22.0, col, P)
	_p(ci, -12.0, -64.0 + by, 24.0, 4.0, lite, P)
	_p(ci, 4.0, -60.0 + by, 8.0, 18.0, dark, P)
	for i in 4:
		_p(ci, -10.0 + float(i) * 5.0, -62.0 + by + float(i) * 4.0, 4.0, 4.0, pal["gold"], P)
	_p(ci, -12.0, -46.0 + by, 24.0, 4.0, Color("#C8202C"), P)
	# quiver with 3 arrow tips behind the shoulder
	_out(ci, -20.0, -66.0 + by, 8.0, 26.0, pal["wood"], P)
	for k: int in 3:
		var ax := -19.0 + float(k) * 3.0
		_p(ci, ax, -72.0 + by, 2.0, 8.0, pal["arrow"], P)
		_p(ci, ax - 1.0, -74.0 + by, 4.0, 2.0, Color("#F4F4F4"), P)
	# bow (pixel arc blocks) + drawn arrow
	var bow_c := Vector2(14.0, -46.0 + by)
	var draw_k := clampf(1.0 - shoot_timer / 0.35, 0.0, 1.0)
	NgeActionArt.pixel_arc(ci, bow_c + Vector2(-4.0, 0.0), 22.0, -1.15, 1.15, OUTLINE, P, 3.0)
	NgeActionArt.pixel_arc(ci, bow_c + Vector2(-4.0, 0.0), 22.0, -1.15, 1.15, pal["arrow"], P, 1.5)
	var top_v := bow_c + Vector2(-4.0 + cos(-1.15) * 22.0, sin(-1.15) * 22.0)
	var bot_v := bow_c + Vector2(-4.0 + cos(1.15) * 22.0, sin(1.15) * 22.0)
	var nock := Vector2(bow_c.x - 4.0 - draw_k * 10.0, bow_c.y)
	_pl(ci, top_v, nock, Color(0.96, 0.94, 0.86), 1.0, P)
	_pl(ci, bot_v, nock, Color(0.96, 0.94, 0.86), 1.0, P)
	if draw_k > 0.15:
		_pl(ci, nock, nock + Vector2(28.0, 0.0), OUTLINE, 2.0, P)
		_pl(ci, nock, nock + Vector2(26.0, 0.0), pal["arrow"], 1.0, P)
		_p(ci, nock.x + 28.0, nock.y - 3.0, 4.0, 6.0, Color("#FFFFFF"), P)
	# head + conical straw hat 斗笠 (stepped pixel cone)
	var hp := Vector2(0.0, -74.0 + by)
	_out(ci, -9.0, hp.y - 7.0, 18.0, 18.0, SKIN, P)
	_p(ci, 3.0, hp.y - 5.0, 5.0, 14.0, SKIN_SHADE, P)
	_p(ci, -8.0, hp.y - 4.0, 5.0, 2.0, OUTLINE, P)
	_p(ci, 3.0, hp.y - 4.0, 5.0, 2.0, OUTLINE, P)
	_p(ci, -7.0, hp.y - 1.0, 3.0, 3.0, Color("#1E1A10"), P)
	_p(ci, 3.0, hp.y - 1.0, 3.0, 3.0, Color("#1E1A10"), P)
	_p(ci, -2.0, hp.y + 8.0, 4.0, 2.0, Color("#6A2A2A"), P)
	# hat layers (wide brim -> narrow top) + red band + gold finial
	_bev(ci, -24.0, hp.y - 10.0, 48.0, 6.0, pal["wood"], P)
	_bev(ci, -16.0, hp.y - 14.0, 32.0, 6.0, pal["woodHi"], P)
	_bev(ci, -8.0, hp.y - 18.0, 16.0, 6.0, pal["wood"], P)
	_out(ci, -4.0, hp.y - 23.0, 8.0, 6.0, pal["woodHi"], P)
	_p(ci, -22.0, hp.y - 8.0, 44.0, 3.0, Color("#C8202C"), P)
	_p(ci, -3.0, hp.y - 25.0, 6.0, 4.0, pal["gold"], P)
	if state == "telegraph":
		_ring(ci, Vector2(0.0, -30.0), 28.0, NgeActionArt.with_a(pal["hp"], 0.85), 2.0)
	var _hit := hit

# ---------------------------------------------------------------- 曹骑兵

static func _draw_cavalry(ci: CanvasItem, env: Dictionary, col: Color, anim: float, state: String, charge_dir: Vector2, hit: float) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	var horse := Color("#2A2468")
	var horse_d := Color("#161240")
	var horse_hi := Color("#4A44A8")
	var dark := col.darkened(0.36)
	var mid := col
	var lite := col.lightened(0.30)
	_shadow(ci, 40.0, 11.0, pal["shadow"], 0.56)
	if state == "charge":
		_ring(ci, Vector2(0.0, 1.0), 44.0, NgeActionArt.with_a(pal["hp"], 0.4), 2.0)
		# charge dust blocks trailing behind + speed bars
		for k: int in 4:
			for j in 3:
				_p(ci, -52.0 - float(k) * 12.0 - float(j) * 14.0, -8.0 - float(k) * 8.0, 10.0, 6.0, Color(0.72, 0.68, 0.82, 0.5 - float(j) * 0.12), P)
		for k: int in 3:
			_p(ci, -60.0 - float(k) * 14.0, -52.0 - float(k) * 10.0, 26.0, 3.0, Color("#FFE066", 0.8 - float(k) * 0.18), P)
	elif state == "telegraph":
		_ring(ci, Vector2(0.0, -30.0), 38.0, NgeActionArt.with_a(pal["hp"], 0.9), 2.5)
		var cd := Vector2(charge_dir.x, -charge_dir.y)
		if cd.length() > 0.01:
			cd = cd.normalized()
			var pd := Vector2(-cd.y, cd.x)
			var base := Vector2(0.0, -8.0)
			_p(ci, base.x + cd.x * 44.0 - 4.0, base.y + cd.y * 44.0 - 4.0, 8.0, 8.0, Color("#FFE45C"), P)
			_pl(ci, base + cd * 26.0 + pd * 10.0, base + cd * 44.0, Color("#FFE45C"), 2.0, P)
			_pl(ci, base + cd * 26.0 - pd * 10.0, base + cd * 44.0, Color("#FFE45C"), 2.0, P)
	var by := NgeActionArt.pix_floor(sin(anim * 11.0) * 2.0, P)
	# 4 animated horse legs (block columns + gold hooves)
	for k: int in 4:
		var lx := -22.0 + float(k) * 15.0
		var sw := sin(anim * 11.0 + float(k) * 1.7) * 6.0
		var lx2 := lx + (sw if (k == 0 or k == 3) else -sw)
		_out(ci, lx - 4.0, -22.0 + by, 8.0, 22.0, horse_d, P)
		_out(ci, lx2 - 4.0, -6.0, 8.0, 10.0, horse_d, P)
		_p(ci, lx2 - 4.0, -4.0, 8.0, 4.0, gold, P)
	# tail blocks
	var tsw := NgeActionArt.pix_floor(sin(t * 6.0) * 4.0, P)
	_out(ci, -46.0 + tsw, -40.0 + by, 16.0, 22.0, Color("#1E6AB8"), P)
	_p(ci, -46.0 + tsw, -40.0 + by, 16.0, 4.0, Color("#4AA8F0"), P)
	# horse body (blocks) with highlight and shade
	_out(ci, -34.0, -46.0 + by, 64.0, 30.0, horse, P)
	_p(ci, -34.0, -46.0 + by, 64.0, 5.0, horse_hi, P)
	_p(ci, -34.0, -22.0 + by, 64.0, 6.0, horse_d, P)
	_p(ci, 2.0, -42.0 + by, 28.0, 4.0, horse_d, P)
	# saddle cloth + gold trim
	_out(ci, -16.0, -48.0 + by, 30.0, 22.0, mid, P)
	_p(ci, -16.0, -48.0 + by, 30.0, 4.0, lite, P)
	_p(ci, -16.0, -30.0 + by, 30.0, 4.0, gold, P)
	_pc(ci, -1.0, -38.0 + by, 6.0, 6.0, gold, P)
	# neck + head + ears + white blaze + eye (small, red)
	_out(ci, 22.0, -68.0 + by, 16.0, 34.0, horse, P)
	_p(ci, 22.0, -68.0 + by, 6.0, 34.0, horse_hi, P)
	_out(ci, 32.0, -74.0 + by, 24.0, 18.0, horse, P)
	_p(ci, 32.0, -74.0 + by, 24.0, 4.0, horse_hi, P)
	_p(ci, 32.0, -60.0 + by, 24.0, 4.0, horse_d, P)
	_p(ci, 46.0, -70.0 + by, 8.0, 10.0, Color("#F4F4FF"), P)
	_out(ci, 34.0, -84.0 + by, 6.0, 12.0, horse, P)
	_out(ci, 44.0, -84.0 + by, 6.0, 12.0, horse, P)
	_p(ci, 44.0, -66.0 + by, 6.0, 6.0, OUTLINE, P)
	_p(ci, 46.0, -66.0 + by, 3.0, 3.0, Color("#FF4D5C"), P)
	# blue mane blocks
	for k: int in 4:
		var mx := 24.0 + float(k) * 4.0
		_out(ci, mx, -62.0 - float(k) * 3.0 + by, 6.0, 8.0, Color("#2A78D0"), P)
		_p(ci, mx, -62.0 - float(k) * 3.0 + by, 6.0, 3.0, Color("#6AC0FF"), P)
	# rider: purple blocks armor + helmet + red plume + spear
	var rb := by
	_bev(ci, -8.0, -72.0 + rb, 20.0, 20.0, mid, P)
	_p(ci, -8.0, -72.0 + rb, 20.0, 4.0, lite, P)
	_p(ci, -8.0, -60.0 + rb, 20.0, 4.0, gold, P)
	_p(ci, 6.0, -68.0 + rb, 6.0, 16.0, dark, P)
	# spear arm
	var hand := Vector2(16.0, -62.0 + rb)
	_pl(ci, Vector2(10.0, -68.0 + rb), hand, OUTLINE, 4.0)
	_pl(ci, Vector2(10.0, -68.0 + rb), hand, mid, 2.0)
	# rider head + helmet
	var rhp := Vector2(2.0, -84.0 + rb)
	_out(ci, rhp.x - 9.0, rhp.y - 7.0, 18.0, 16.0, SKIN, P)
	_p(ci, rhp.x + 3.0, rhp.y - 5.0, 5.0, 12.0, SKIN_SHADE, P)
	_p(ci, rhp.x - 8.0, rhp.y - 4.0, 5.0, 2.0, OUTLINE, P)
	_p(ci, rhp.x + 3.0, rhp.y - 4.0, 5.0, 2.0, OUTLINE, P)
	_p(ci, rhp.x - 6.0, rhp.y - 1.0, 3.0, 3.0, Color("#FFD02E"), P)
	_p(ci, rhp.x + 4.0, rhp.y - 1.0, 3.0, 3.0, Color("#FFD02E"), P)
	_bev(ci, rhp.x - 11.0, rhp.y - 20.0, 22.0, 11.0, dark, P)
	_p(ci, rhp.x - 11.0, rhp.y - 20.0, 22.0, 3.0, lite, P)
	_p(ci, rhp.x - 12.0, rhp.y - 10.0, 24.0, 4.0, OUTLINE, P)
	_p(ci, rhp.x - 11.0, rhp.y - 10.0, 22.0, 2.0, gold, P)
	_p(ci, rhp.x - 3.0, rhp.y - 30.0, 6.0, 11.0, OUTLINE, P)
	_p(ci, rhp.x - 2.0 + NgeActionArt.pix_floor(sin(t * 6.0) * 3.0, P), rhp.y - 29.0, 4.0, 9.0, Color("#C8202C"), P)
	# rider spear
	var st_tip := Vector2(44.0, -108.0 + rb)
	_section(ci, Vector2(10.0, -42.0 + rb), st_tip, pal["spear"], 1.5)
	_spearhead(ci, st_tip - Vector2(0.0, 2.0), Vector2(0.25, -1.0), pal["spear"], Color("#FFFFFF"), 1.0)
	_pc(ci, st_tip.x, st_tip.y + 2.0, 6.0, 6.0, OUTLINE, P)
	_pc(ci, st_tip.x, st_tip.y + 2.0, 3.0, 3.0, gold, P)
	var _hit := hit

# ---------------------------------------------------------------- 夏侯恩 (carrier)

static func _draw_carrier(ci: CanvasItem, env: Dictionary, col: Color, anim: float, hit: float, state: String) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	var sword_col: Color = pal["sword"]
	var by := NgeActionArt.pix_floor(sin(anim * 7.0) * 2.0, P)
	var sw := sin(anim * 9.0) * 4.0
	var dark := col.darkened(0.38)
	var lite := col.lightened(0.32)
	var white := Color("#F0F4FF")
	var white_d := Color("#A8B4D8")
	_shadow(ci, 30.0, 9.0, pal["shadow"], 0.54)
	# white-blue cape blocks flowing behind
	var fl := NgeActionArt.pix_floor(sin(t * 4.6) * 5.0, P)
	_out(ci, -46.0 + fl, -94.0 + by, 30.0, 30.0, white_d, P)
	_p(ci, -46.0 + fl, -94.0 + by, 26.0, 6.0, white, P)
	_out(ci, -58.0 + fl * 1.3, -66.0 + by, 28.0, 44.0, white_d, P)
	_p(ci, -58.0 + fl * 1.3, -66.0 + by, 22.0, 8.0, white, P)
	_p(ci, -58.0 + fl * 1.3, -26.0 + by, 28.0, 4.0, gold, P)
	_p(ci, -50.0 + fl * 1.2, -46.0 + by, 6.0, 14.0, col, P)
	# legs (blue/white armor + blue boot)
	_draw_hero_leg(ci, -14.0, -44.0, sw, 0.0, outline, white, white_d, Color("#FFFFFF"), col, dark, lite, gold, 1.0)
	_draw_hero_leg(ci, 14.0, -44.0, -sw, 0.0, outline, white, white_d, Color("#FFFFFF"), col, dark, lite, gold, 1.0)
	# tassets + blue tabard
	_bev(ci, -22.0, -62.0 + by, 16.0, 24.0, white, P)
	_p(ci, -22.0, -40.0 + by, 16.0, 4.0, gold, P)
	_bev(ci, 6.0, -62.0 + by, 16.0, 24.0, white, P)
	_p(ci, 6.0, -40.0 + by, 16.0, 4.0, gold, P)
	_out(ci, -8.0, -62.0 + by, 16.0, 28.0, col, P)
	_p(ci, -8.0, -62.0 + by, 16.0, 4.0, lite, P)
	_p(ci, -8.0, -40.0 + by, 16.0, 4.0, gold, P)
	_p(ci, 4.0, -58.0 + by, 4.0, 20.0, dark, P)
	# torso: blue cuirass with white trim + gold collar + cyan gem
	_bev(ci, -18.0, -90.0 + by, 36.0, 28.0, col, P)
	_p(ci, -18.0, -90.0 + by, 6.0, 28.0, lite, P)
	_p(ci, 10.0, -68.0 + by, 8.0, 6.0, dark, P)
	_p(ci, -18.0, -74.0 + by, 18.0, 3.0, white, P)
	for i in 3:
		_p(ci, -14.0 + float(i) * 4.0, -90.0 + by + float(i) * 4.0, 4.0, 4.0, gold, P)
		_p(ci, 10.0 - float(i) * 4.0, -90.0 + by + float(i) * 4.0, 4.0, 4.0, gold, P)
	_out(ci, -4.0, -80.0 + by, 8.0, 8.0, gold, P)
	_p(ci, -2.0, -78.0 + by, 4.0, 4.0, sword_col, P)
	_p(ci, -18.0, -66.0 + by, 36.0, 6.0, OUTLINE, P)
	_p(ci, -16.0, -65.0 + by, 32.0, 3.0, gold, P)
	# pauldrons (white with blue trim)
	for sgn: float in [-1.0, 1.0]:
		var px := sgn * 26.0
		_out(ci, px - 10.0, -98.0 + by, 20.0, 16.0, white, P)
		_p(ci, px - 10.0, -98.0 + by, 20.0, 4.0, Color("#FFFFFF"), P)
		_p(ci, px - 10.0, -86.0 + by, 20.0, 4.0, col, P)
		_p(ci, px + (4.0 if sgn > 0.0 else -8.0), -94.0 + by, 4.0, 8.0, white_d, P)
	# left arm
	_pl(ci, Vector2(-28.0, -86.0 + by), Vector2(-32.0, -72.0 + by), OUTLINE, 4.0)
	_pl(ci, Vector2(-28.0, -86.0 + by), Vector2(-32.0, -72.0 + by), col.darkened(0.2), 2.0)
	_pl(ci, Vector2(-32.0, -72.0 + by), Vector2(-26.0, -60.0 + by), OUTLINE, 4.0)
	_pl(ci, Vector2(-32.0, -72.0 + by), Vector2(-26.0, -60.0 + by), white, 2.0)
	_pc(ci, -26.0, -58.0 + by, 6.0, 6.0, SKIN, P)
	# head: blue hair blocks + fierce brows + headband + gem (no big anime eyes)
	var hp := Vector2(0.0, -104.0 + by)
	var hsw := NgeActionArt.pix_floor(sin(t * 3.8) * 4.0, P)
	_out(ci, -30.0 + hsw, -108.0 + by, 18.0, 44.0, Color("#1A3AA0"), P)
	_p(ci, -30.0 + hsw, -108.0 + by, 6.0, 40.0, Color("#3A6AE0"), P)
	_p(ci, -30.0 + hsw, -70.0 + by, 18.0, 6.0, Color("#122A78"), P)
	_p(ci, -4.0, -96.0 + by, 8.0, 8.0, SKIN_SHADE, P)
	_out(ci, -10.0, hp.y - 8.0, 20.0, 20.0, SKIN, P)
	_p(ci, 4.0, hp.y - 6.0, 4.0, 16.0, SKIN_SHADE, P)
	_p(ci, -10.0, hp.y - 4.0, 6.0, 2.0, OUTLINE, P)
	_p(ci, -6.0, hp.y - 2.0, 4.0, 2.0, OUTLINE, P)
	_p(ci, 4.0, hp.y - 4.0, 6.0, 2.0, OUTLINE, P)
	_p(ci, 2.0, hp.y - 2.0, 4.0, 2.0, OUTLINE, P)
	_p(ci, -8.0, hp.y, 4.0, 3.0, OUTLINE, P)
	_p(ci, 4.0, hp.y, 4.0, 3.0, OUTLINE, P)
	_p(ci, -8.0, hp.y, 2.0, 2.0, sword_col, P)
	_p(ci, 4.0, hp.y, 2.0, 2.0, sword_col, P)
	_p(ci, 0.0, hp.y + 4.0, 2.0, 4.0, SKIN_SHADE, P)
	_p(ci, -2.0, hp.y + 10.0, 6.0, 2.0, Color("#7A3A2A"), P)
	# swept blue hair bangs + headband
	_bev(ci, -16.0, hp.y - 20.0, 32.0, 12.0, Color("#1A3AA0"), P)
	_p(ci, -16.0, hp.y - 20.0, 32.0, 3.0, Color("#4A7AE8"), P)
	_p(ci, -12.0, hp.y - 10.0, 6.0, 8.0, Color("#1A3AA0"), P)
	_p(ci, 6.0, hp.y - 10.0, 6.0, 8.0, Color("#1A3AA0"), P)
	_p(ci, -18.0, hp.y - 10.0, 36.0, 5.0, OUTLINE, P)
	_p(ci, -16.0, hp.y - 10.0, 32.0, 3.0, gold, P)
	_p(ci, -3.0, hp.y - 12.0, 6.0, 5.0, sword_col, P)
	# sword arm + glowing 青釭剑 (pixel block blade)
	var hand := Vector2(32.0, -64.0 + by)
	_pl(ci, Vector2(26.0, -84.0 + by), Vector2(32.0, -68.0 + by), OUTLINE, 4.0)
	_pl(ci, Vector2(26.0, -84.0 + by), Vector2(32.0, -68.0 + by), col, 2.0)
	_pc(ci, hand.x, hand.y, 8.0, 8.0, OUTLINE, P)
	_pc(ci, hand.x, hand.y, 4.0, 4.0, gold, P)
	var sw_ang := -0.95 if state != "attack" else -0.55
	var blade_dir := Vector2(cos(sw_ang), sin(sw_ang))
	var b0 := hand + blade_dir * 8.0
	var b1 := hand + blade_dir * 64.0
	var bperp := Vector2(-blade_dir.y, blade_dir.x)
	var sg := 0.5 + 0.5 * sin(t * 8.0)
	_spark(ci, b1 - blade_dir * 16.0, 18.0 + sg * 4.0, NgeActionArt.with_a(sword_col, 0.95))
	_section(ci, hand - blade_dir * 12.0, b0, Color("#18246A"), 2.0)
	_section(ci, b0, b1, Color("#E8FCFF"), 2.5)
	_pl(ci, b0 + bperp * 2.0, b1 - blade_dir * 4.0 + bperp * 2.0, sword_col, 1.5)
	_pl(ci, b0 - bperp * 6.0, b0 + bperp * 6.0, gold, 2.0)
	_pc(ci, hand.x - blade_dir.x * 14.0, hand.y - blade_dir.y * 14.0, 5.0, 5.0, gold, P)
	# cyan sword light arc blocks
	NgeActionArt.pixel_arc(ci, b1 - blade_dir * 20.0, 26.0, sw_ang - 0.95, sw_ang + 0.95, NgeActionArt.with_a(sword_col, 0.65 + 0.25 * sg), P, 2.0)
	NgeActionArt.pixel_arc(ci, b1 - blade_dir * 20.0, 26.0, sw_ang - 0.7, sw_ang + 0.7, Color(1, 1, 1, 0.75), P, 1.0)
	_spark(ci, b1, 12.0 + sg * 4.0, Color(1, 1, 1, 0.95))
	var _hit := hit

# ---------------------------------------------------------------- Boss 张郃

static func draw_boss(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, boss: Dictionary, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var base_col: Color = pal["boss"]
	var gold: Color = pal["gold"]
	var steel: Color = pal["spear"]
	var hit := clampf(float(boss.get("hit_flash", 0.0)) / 0.2, 0.0, 1.0)
	if hit > 0.0:
		base_col = base_col.lerp(Color(1, 1, 1), 0.8)
	var phase := int(st.get("phase", 0))
	var state := str(boss.get("state", "chase"))
	var anim := float(boss.get("anim", 0.0))
	var by := NgeActionArt.pix_floor(sin(anim * 5.0) * 2.0, P)
	var dark := base_col.darkened(0.45)
	var mid := base_col
	var lite := base_col.lightened(0.34)
	var gold_d := gold.darkened(0.34)
	var pale := Color("#F0D8C8")
	var hair := Color("#D8CCF4")
	var hair_d := Color("#9080D0")
	var G := P
	# shadow + pulsing purple aura ring blocks
	_shadow(ci, 54.0, 15.0, pal["shadow"], 0.58)
	var pulse := 0.5 + 0.5 * sin(t * 3.4)
	_ring(ci, Vector2(0.0, 2.0), 62.0 + pulse * 6.0, NgeActionArt.with_a(lite, 0.85), 2.5)
	for k: int in 2:
		var ang0 := t * (0.8 + 0.3 * float(k)) * (1.0 if k == 0 else -1.0)
		NgeActionArt.pixel_arc(ci, Vector2(0.0, -64.0), 80.0 + float(k) * 12.0, ang0, ang0 + 1.4, NgeActionArt.with_a(lite, 0.8), G, 2.0)
		NgeActionArt.pixel_arc(ci, Vector2(0.0, -64.0), 80.0 + float(k) * 12.0, ang0 + PI, ang0 + PI + 1.2, NgeActionArt.with_a(gold, 0.8), G, 1.5)
	# phase 2: rising red-purple pixel flame blocks
	if phase >= 2:
		for k: int in 5:
			var fx := -44.0 + float(k) * 22.0
			var fh := 40.0 + 18.0 * sin(t * 6.0 + float(k) * 1.4)
			var sway := NgeActionArt.pix_floor(sin(t * 5.0 + float(k)) * 5.0, G)
			_p(ci, fx - 8.0, -6.0 - fh * 0.4, 16.0, fh * 0.4, Color("#C0203C"), G)
			_p(ci, fx - 5.0 + sway * 0.3, -6.0 - fh * 0.75, 10.0, fh * 0.38, Color("#E82078"), G)
			_p(ci, fx - 3.0 + sway * 0.6, -6.0 - fh, 6.0, fh * 0.32, Color("#FFB0FF"), G)
			_p(ci, fx - 2.0 + sway * 0.6, -6.0 - fh * 0.7, 3.0, fh * 0.18, Color("#FFF0C0"), G)
	# long tattered cape (dark purple blocks, gold hem) behind
	var fl := NgeActionArt.pix_floor(sin(t * 3.6) * 6.0, G)
	_out(ci, -66.0 + fl, -128.0 + by, 46.0, 54.0, base_col.darkened(0.55), G)
	_p(ci, -66.0 + fl, -128.0 + by, 40.0, 8.0, mid, G)
	_out(ci, -86.0 + fl * 1.4, -82.0 + by, 40.0, 84.0, base_col.darkened(0.55), G)
	_p(ci, -86.0 + fl * 1.4, -82.0 + by, 30.0, 10.0, mid, G)
	_p(ci, -88.0 + fl * 1.6, 0.0 + by, 42.0, 6.0, gold, G)
	_p(ci, -70.0 + fl * 1.2, -50.0 + by, 10.0, 30.0, lite, G)
	# legs: dark purple greaves + gold knee blocks + heavy boots
	_draw_boss_leg(ci, -18.0, outline, dark, mid, gold, gold_d)
	_draw_boss_leg(ci, 18.0, outline, dark, mid, gold, gold_d)
	# tassets + front tabard
	_bev(ci, -38.0, -86.0 + by, 28.0, 40.0, mid, G)
	_p(ci, -38.0, -50.0 + by, 28.0, 5.0, gold, G)
	_p(ci, 2.0, -82.0 + by, 12.0, 30.0, dark, G)
	_bev(ci, 10.0, -86.0 + by, 28.0, 40.0, mid, G)
	_p(ci, 10.0, -50.0 + by, 28.0, 5.0, gold, G)
	_out(ci, -12.0, -86.0 + by, 24.0, 52.0, base_col.darkened(0.22), G)
	_p(ci, -12.0, -86.0 + by, 24.0, 5.0, lite, G)
	_p(ci, 6.0, -80.0 + by, 6.0, 40.0, dark, G)
	_p(ci, -12.0, -44.0 + by, 24.0, 5.0, gold, G)
	_p(ci, -6.0, -40.0 + by, 12.0, 6.0, dark, G)
	# torso: big purple cuirass with gold seams + chest emblem
	_bev(ci, -32.0, -124.0 + by, 64.0, 42.0, mid, G)
	_p(ci, -32.0, -124.0 + by, 8.0, 42.0, lite, G)
	_p(ci, 16.0, -110.0 + by, 16.0, 28.0, dark, G)
	for k: int in 2:
		var ly := -108.0 + float(k) * 14.0 + by
		_p(ci, -24.0, ly, 48.0, 3.0, OUTLINE, G)
		_p(ci, -24.0, ly, 48.0, 1.5, gold_d, G)
	_out(ci, -12.0, -114.0 + by, 24.0, 24.0, gold, G)
	_p(ci, -10.0, -112.0 + by, 20.0, 6.0, Color("#FFF4B0"), G)
	_p(ci, -8.0, -104.0 + by, 16.0, 10.0, base_col.darkened(0.55), G)
	_burst_star(ci, Vector2(0.0, -100.0 + by), 10.0, Color("#FF5EA8"))
	for i in 3:
		_p(ci, -20.0 + float(i) * 4.0, -124.0 + by + float(i) * 4.0, 4.0, 4.0, gold, G)
		_p(ci, 16.0 - float(i) * 4.0, -124.0 + by + float(i) * 4.0, 4.0, 4.0, gold, G)
	_p(ci, -28.0, -86.0 + by, 56.0, 10.0, OUTLINE, G)
	_p(ci, -26.0, -85.0 + by, 52.0, 7.0, Color("#221650"), G)
	_out(ci, -7.0, -89.0 + by, 14.0, 14.0, gold, G)
	_p(ci, -3.0, -85.0 + by, 6.0, 6.0, Color("#FF4D8E"), G)
	# huge spiked pauldrons
	for sgn: float in [-1.0, 1.0]:
		var px := sgn * 42.0
		_out(ci, px - 18.0, -132.0 + by, 36.0, 26.0, lite, G)
		_p(ci, px - 18.0, -132.0 + by, 36.0, 6.0, Color("#FFFFFF", 0.55), G)
		_p(ci, px - 18.0, -112.0 + by, 36.0, 6.0, gold, G)
		_p(ci, px + (10.0 if sgn > 0.0 else -14.0), -124.0 + by, 6.0, 12.0, mid, G)
		# steel spikes
		_out(ci, px + sgn * 6.0 - 4.0, -150.0 + by, 8.0, 20.0, steel, G)
		_out(ci, px + sgn * 16.0 - 4.0, -138.0 + by, 8.0, 14.0, steel, G)
	# left arm (dark gauntlet + gold fist)
	_pl(ci, Vector2(-44.0, -112.0 + by), Vector2(-52.0, -88.0 + by), OUTLINE, 6.0, G)
	_pl(ci, Vector2(-44.0, -112.0 + by), Vector2(-52.0, -88.0 + by), mid, 3.5, G)
	_pl(ci, Vector2(-52.0, -88.0 + by), Vector2(-40.0, -74.0 + by), OUTLINE, 6.0, G)
	_pl(ci, Vector2(-52.0, -88.0 + by), Vector2(-40.0, -74.0 + by), lite, 3.5, G)
	_pc(ci, -40.0, -74.0 + by, 12.0, 12.0, OUTLINE, G)
	_pc(ci, -40.0, -74.0 + by, 7.0, 7.0, gold, G)
	# ---------- head: pale villain + red eyes + long hair + gold-crowned helmet + pheasant feathers
	var hp := Vector2(0.0, -146.0 + by)
	var hsw := NgeActionArt.pix_floor(sin(t * 3.0) * 5.0, G)
	_out(ci, -40.0 + hsw, -150.0 + by, 28.0, 60.0, hair_d, G)
	_p(ci, -40.0 + hsw, -150.0 + by, 10.0, 56.0, hair, G)
	_p(ci, -40.0 + hsw, -96.0 + by, 28.0, 6.0, Color("#6A5CB8"), G)
	_p(ci, -6.0, -136.0 + by, 12.0, 10.0, SKIN_SHADE, G)
	_out(ci, -13.0, hp.y - 10.0, 26.0, 24.0, pale, G)
	_p(ci, 5.0, hp.y - 8.0, 6.0, 20.0, Color("#D8B0A8"), G)
	_p(ci, -13.0, hp.y - 6.0, 8.0, 3.0, OUTLINE, G)
	_p(ci, -8.0, hp.y - 3.0, 5.0, 3.0, OUTLINE, G)
	_p(ci, 5.0, hp.y - 6.0, 8.0, 3.0, OUTLINE, G)
	_p(ci, 3.0, hp.y - 3.0, 5.0, 3.0, OUTLINE, G)
	_p(ci, -11.0, hp.y, 6.0, 4.0, OUTLINE, G)
	_p(ci, 4.0, hp.y, 6.0, 4.0, OUTLINE, G)
	_p(ci, -10.0, hp.y, 4.0, 3.0, Color("#FF2E48"), G)
	_p(ci, 5.0, hp.y, 4.0, 3.0, Color("#FF2E48"), G)
	_p(ci, -9.0, hp.y, 1.5, 1.5, Color("#FFE066"), G)
	_p(ci, 6.0, hp.y, 1.5, 1.5, Color("#FFE066"), G)
	_p(ci, 0.0, hp.y + 5.0, 3.0, 5.0, Color("#D8B0A8"), G)
	_p(ci, -3.0, hp.y + 12.0, 8.0, 2.0, Color("#8A2440"), G)
	# silver-violet bangs
	_bev(ci, -16.0, hp.y - 22.0, 32.0, 12.0, hair, G)
	_p(ci, -16.0, hp.y - 22.0, 32.0, 3.0, Color("#FFFFFF"), G)
	_p(ci, -14.0, hp.y - 12.0, 6.0, 8.0, hair, G)
	_p(ci, 8.0, hp.y - 12.0, 6.0, 8.0, hair, G)
	# dark purple helmet crown + gold brow band + magenta gem + crown spikes
	_bev(ci, -18.0, hp.y - 34.0, 36.0, 14.0, dark, G)
	_p(ci, -18.0, hp.y - 34.0, 36.0, 4.0, lite, G)
	_p(ci, -20.0, hp.y - 22.0, 40.0, 5.0, OUTLINE, G)
	_p(ci, -18.0, hp.y - 22.0, 36.0, 3.0, gold, G)
	_out(ci, -5.0, hp.y - 25.0, 10.0, 8.0, gold, G)
	_p(ci, -2.0, hp.y - 23.0, 4.0, 4.0, Color("#FF3D8E"), G)
	for sgn: float in [-1.0, 1.0]:
		_p(ci, sgn * 10.0 - 3.0, hp.y - 42.0, 6.0, 10.0, OUTLINE, G)
		_p(ci, sgn * 10.0 - 2.0, hp.y - 42.0, 4.0, 8.0, gold, G)
	# dual long pheasant feathers (gold / purple blocks curving back)
	var fsw := NgeActionArt.pix_floor(sin(t * 3.0) * 5.0, G)
	for sgn: float in [-1.0, 1.0]:
		for seg: int in 5:
			var fx := sgn * (10.0 + float(seg) * 11.0) + fsw * 0.25 * float(seg)
			var fy := hp.y - 38.0 - float(seg) * 8.0 + float(seg) * float(seg) * 2.0
			var fcol: Color = gold if seg % 2 == 0 else Color("#C56BFF")
			_out(ci, fx - 3.0, fy - 3.0, 8.0, 8.0, fcol, G)
			_p(ci, fx - 1.0, fy - 2.0, 3.0, 2.0, Color("#FFFFFF"), G)
	# right arm + 长戟 with purple lightning blocks
	var hand := Vector2(42.0, -94.0 + by)
	_pl(ci, Vector2(46.0, -116.0 + by), Vector2(54.0, -102.0 + by), OUTLINE, 6.0, G)
	_pl(ci, Vector2(46.0, -116.0 + by), Vector2(54.0, -102.0 + by), lite, 3.5, G)
	_pl(ci, Vector2(54.0, -102.0 + by), hand, OUTLINE, 6.0, G)
	_pl(ci, Vector2(54.0, -102.0 + by), hand, mid, 3.5, G)
	_pc(ci, hand.x, hand.y, 12.0, 12.0, OUTLINE, G)
	_pc(ci, hand.x, hand.y, 7.0, 7.0, gold, G)
	var shaft_bottom := Vector2(6.0, -18.0 + by)
	var shaft_top := Vector2(74.0, -178.0 + by)
	_section(ci, shaft_bottom, shaft_top, Color("#3E2A8E"), 2.5, G)
	_pl(ci, shaft_bottom + Vector2(1.0, 0.0), shaft_top - Vector2(3.0, 4.0), gold_d, 1.0, G)
	_pc(ci, shaft_top.x, shaft_top.y, 10.0, 10.0, OUTLINE, G)
	_pc(ci, shaft_top.x, shaft_top.y, 6.0, 6.0, gold, G)
	var hdir := (shaft_top - shaft_bottom).normalized()
	var hperp := Vector2(-hdir.y, hdir.x)
	var htip := shaft_top + hdir * 38.0
	# crescent blade blocks
	_section(ci, shaft_top + hdir * 2.0, htip, Color("#F0E4FF"), 3.0, G)
	_pl(ci, shaft_top + hdir * 2.0 + hperp * 8.0, htip, Color("#FFFFFF"), 2.0, G)
	_pl(ci, shaft_top + hdir * 2.0 - hperp * 8.0, htip, Color("#B06CFF"), 2.0, G)
	NgeActionArt.pixel_arc(ci, shaft_top + hdir * 14.0 + hperp * 4.0, 24.0, hdir.angle() - 1.35, hdir.angle() + 0.45, OUTLINE, G, 3.5)
	NgeActionArt.pixel_arc(ci, shaft_top + hdir * 14.0 + hperp * 4.0, 24.0, hdir.angle() - 1.35, hdir.angle() + 0.45, Color("#B85CFF"), G, 2.0)
	# red-purple tassel blocks
	for k: int in 4:
		var tp := shaft_top - hdir * (8.0 + float(k) * 5.0) - hperp * (5.0 + sin(t * 6.0 + float(k)) * 4.0)
		_p(ci, tp.x - 3.0, tp.y - 3.0, 6.0, 6.0, OUTLINE, G)
		_p(ci, tp.x - 2.0, tp.y - 2.0, 4.0, 4.0, Color("#E8306A") if k % 2 == 0 else Color("#B85CFF"), G)
	# purple lightning blocks around the blade
	for k: int in 2:
		var la := t * 7.0 + float(k) * PI
		var lp0 := shaft_top + hdir * (10.0 + 6.0 * sin(la)) + hperp * (sin(la * 1.3) * 18.0)
		var lp1 := lp0 + hdir * 10.0 + hperp * (12.0 + 8.0 * sin(la * 1.7))
		var lp2 := lp1 + hdir * 10.0 - hperp * (16.0 + 6.0 * sin(la * 2.3))
		_pl(ci, lp0, lp1, OUTLINE, 2.5, G)
		_pl(ci, lp1, lp2, OUTLINE, 2.5, G)
		_pl(ci, lp0, lp1, Color("#E8C0FF"), 1.5, G)
		_pl(ci, lp1, lp2, Color("#E8C0FF"), 1.5, G)
	_spark(ci, htip, 18.0 + 4.0 * sin(t * 8.0), Color("#D8A0FF"))
	# phase aura arcs + charge telegraph ring
	if phase >= 1:
		for k: int in 2:
			var aa := t * (1.2 + 0.4 * float(phase)) + float(k) * PI
			NgeActionArt.pixel_arc(ci, Vector2(0.0, -72.0), 82.0 + float(phase) * 6.0, aa, aa + 0.9, NgeActionArt.with_a(gold, 0.85), G, 2.0)
			NgeActionArt.pixel_arc(ci, Vector2(0.0, -72.0), 94.0 + float(phase) * 6.0, aa + PI, aa + PI + 0.6, NgeActionArt.with_a(Color("#D85BFF"), 0.9), G, 1.5)
	if state == "charge":
		_ring(ci, Vector2(0.0, -60.0), 76.0, NgeActionArt.with_a(pal["hp"], 0.95), 3.0)
		for k: int in 4:
			var ca := t * 9.0 + float(k) * PI * 0.5
			_spark(ci, Vector2(cos(ca), sin(ca)) * 86.0 + Vector2(0.0, -60.0), 9.0, Color(1, 1, 1, 0.9))

static func _draw_boss_leg(ci: CanvasItem, x: float, outline: Color, dark: Color, mid: Color, gold: Color, gold_dark: Color) -> void:
	var G := P
	_p(ci, x - 13.0 - G, -62.0 - G, 26.0 + G * 2.0, 46.0 + G * 2.0, OUTLINE, G)
	_p(ci, x - 13.0, -62.0, 26.0, 46.0, dark, G)
	_p(ci, x - 13.0, -62.0, 6.0, 46.0, mid, G)
	_p(ci, x + 6.0, -54.0, 7.0, 38.0, dark.darkened(0.3), G)
	_p(ci, x - 15.0, -44.0, 30.0, 5.0, gold, G)
	_p(ci, x - 15.0, -39.0, 30.0, 2.0, outline, G)
	_p(ci, x - 12.0, -22.0, 24.0, 4.0, gold_dark, G)
	# heavy boot with gold toe block
	_out(ci, x - 16.0, -14.0, 26.0, 14.0, Color("#2A1A5E"), G)
	_p(ci, x - 16.0, -14.0, 26.0, 4.0, mid, G)
	_p(ci, x - 22.0, -8.0, 8.0, 8.0, Color("#2A1A5E"), G)
	_p(ci, x - 22.0, -2.0, 8.0, 3.0, gold_dark, G)
	_p(ci, x - 14.0, -11.0, 22.0, 2.0, gold_dark, G)

# ---------------------------------------------------------------- 张飞

static func draw_zhangfei(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, st: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	var steel: Color = pal["spear"]
	var sword_col: Color = pal["sword"]
	var iron := Color("#2E2448")
	var iron_hi := Color("#5A4C8A")
	var iron_d := Color("#1A142E")
	var red := Color("#C8202C")
	var red_d := Color("#7A1020")
	var red_hi := Color("#F05050")
	var by := NgeActionArt.pix_floor(sin(t * 2.4) * 2.0, P)
	var strike := clampf(float(st.get("strike", 0.0)), 0.0, 1.0)
	var G := P
	_shadow(ci, 40.0, 12.0, pal["shadow"], 0.58)
	# crimson cape blocks
	var fl := NgeActionArt.pix_floor(sin(t * 3.8) * 6.0, G)
	_out(ci, -48.0 + fl, -112.0 + by, 32.0, 40.0, red_d, G)
	_p(ci, -48.0 + fl, -112.0 + by, 26.0, 8.0, red, G)
	_out(ci, -68.0 + fl * 1.4, -76.0 + by, 30.0, 86.0, red_d, G)
	_p(ci, -68.0 + fl * 1.4, -76.0 + by, 22.0, 10.0, red, G)
	_p(ci, -70.0 + fl * 1.6, 6.0 + by, 34.0, 5.0, gold, G)
	_p(ci, -52.0 + fl * 1.2, -40.0 + by, 8.0, 26.0, red_hi, G)
	# legs: dark iron greaves + gold knees + heavy boots
	for sgn: float in [-1.0, 1.0]:
		var lx := sgn * 12.0
		_out(ci, lx - 9.0, -66.0, 18.0, 48.0, iron, G)
		_p(ci, lx - 9.0, -66.0, 5.0, 48.0, iron_hi, G)
		_p(ci, lx + 4.0, -60.0, 5.0, 40.0, iron_d, G)
		_p(ci, lx - 10.0, -44.0, 20.0, 5.0, gold, G)
		_p(ci, lx - 8.0, -68.0, 16.0, 6.0, gold, G)
		# boots
		_out(ci, lx - 11.0 + sgn * 3.0, -12.0, 24.0, 12.0, Color("#241A3E"), G)
		_p(ci, lx - 11.0 + sgn * 3.0, -12.0, 24.0, 3.0, iron_hi, G)
		_p(ci, lx - 11.0 + sgn * 3.0, -4.0, 24.0, 2.0, red, G)
	# armored skirt + red tabard
	_bev(ci, -30.0, -88.0 + by, 24.0, 34.0, iron, G)
	_p(ci, -30.0, -58.0 + by, 24.0, 5.0, gold, G)
	_bev(ci, 6.0, -88.0 + by, 24.0, 34.0, iron, G)
	_p(ci, 6.0, -58.0 + by, 24.0, 5.0, gold, G)
	_out(ci, -10.0, -88.0 + by, 20.0, 46.0, red, G)
	_p(ci, -10.0, -88.0 + by, 20.0, 5.0, red_hi, G)
	_p(ci, 4.0, -82.0 + by, 6.0, 34.0, red_d, G)
	_p(ci, -10.0, -46.0 + by, 20.0, 5.0, gold, G)
	# massive torso: black-purple iron + gold chest ring + red collar
	_bev(ci, -28.0, -126.0 + by, 56.0, 40.0, iron, G)
	_p(ci, -28.0, -126.0 + by, 7.0, 40.0, iron_hi, G)
	_p(ci, 14.0, -112.0 + by, 14.0, 26.0, iron_d, G)
	for k: int in 3:
		_p(ci, -22.0, -116.0 + by + float(k) * 9.0, 44.0, 2.0, iron_d, G)
	_out(ci, -11.0, -114.0 + by, 22.0, 22.0, gold, G)
	_p(ci, -8.0, -111.0 + by, 16.0, 5.0, Color("#FFF4B0"), G)
	_p(ci, -6.0, -104.0 + by, 12.0, 8.0, Color("#2A1A4E"), G)
	_p(ci, -3.0, -102.0 + by, 6.0, 4.0, Color("#FF3B4C"), G)
	for i in 3:
		_p(ci, -18.0 + float(i) * 4.0, -126.0 + by + float(i) * 4.0, 4.0, 4.0, gold, G)
		_p(ci, 14.0 - float(i) * 4.0, -126.0 + by + float(i) * 4.0, 4.0, 4.0, gold, G)
	_p(ci, -25.0, -91.0 + by, 50.0, 9.0, OUTLINE, G)
	_p(ci, -23.0, -90.0 + by, 46.0, 6.0, Color("#1A1430"), G)
	_out(ci, -6.0, -93.0 + by, 12.0, 12.0, gold, G)
	_p(ci, -2.0, -89.0 + by, 4.0, 4.0, red, G)
	# huge pauldrons with red spikes
	for sgn: float in [-1.0, 1.0]:
		var px := sgn * 36.0
		_out(ci, px - 15.0, -130.0 + by, 30.0, 24.0, iron, G)
		_p(ci, px - 15.0, -130.0 + by, 30.0, 6.0, iron_hi, G)
		_p(ci, px - 15.0, -111.0 + by, 30.0, 5.0, gold, G)
		_out(ci, px + sgn * 8.0 - 4.0, -146.0 + by, 8.0, 18.0, red, G)
	# left arm + gold fist
	_pl(ci, Vector2(-36.0, -116.0 + by), Vector2(-45.0, -94.0 + by), OUTLINE, 6.0, G)
	_pl(ci, Vector2(-36.0, -116.0 + by), Vector2(-45.0, -94.0 + by), iron, 3.5, G)
	_pl(ci, Vector2(-45.0, -94.0 + by), Vector2(-30.0, -80.0 + by), OUTLINE, 6.0, G)
	_pl(ci, Vector2(-45.0, -94.0 + by), Vector2(-30.0, -80.0 + by), iron_hi, 3.5, G)
	_pc(ci, -30.0, -79.0 + by, 12.0, 12.0, OUTLINE, G)
	_pc(ci, -30.0, -79.0 + by, 7.0, 7.0, gold, G)
	# right arm + 丈八蛇矛
	var hand := Vector2(52.0, -94.0 + by)
	_pl(ci, Vector2(38.0, -116.0 + by), Vector2(48.0, -102.0 + by), OUTLINE, 6.0, G)
	_pl(ci, Vector2(38.0, -116.0 + by), Vector2(48.0, -102.0 + by), iron, 3.5, G)
	_pl(ci, Vector2(48.0, -102.0 + by), hand, OUTLINE, 6.0, G)
	_pl(ci, Vector2(48.0, -102.0 + by), hand, iron_hi, 3.5, G)
	_pc(ci, hand.x, hand.y, 12.0, 12.0, OUTLINE, G)
	_pc(ci, hand.x, hand.y, 7.0, 7.0, gold, G)
	var sb := Vector2(-30.0, -24.0 + by)
	var st_tip := Vector2(60.0, -180.0 + by) + Vector2(-18.0, 22.0) * strike
	var sdir := (st_tip - sb).normalized()
	var sperp := Vector2(-sdir.y, sdir.x)
	_section(ci, sb, st_tip, Color("#3E2A8E"), 2.5, G)
	_pl(ci, sb + sperp * 1.5, st_tip - sdir * 8.0 + sperp * 1.5, steel, 1.0, G)
	# wavy serpent blade blocks
	var snake_pts: Array = [st_tip]
	for k: int in 4:
		snake_pts.append(st_tip + sdir * (12.0 + float(k) * 11.0) + sperp * (sin(float(k) * 2.4 + 0.6) * 8.0))
	for k: int in range(1, snake_pts.size()):
		_pl(ci, snake_pts[k - 1], snake_pts[k], OUTLINE, 4.0, G)
		_pl(ci, snake_pts[k - 1], snake_pts[k], Color("#D9E8FF"), 2.0, G)
		_pl(ci, snake_pts[k - 1], snake_pts[k], Color("#FFFFFF"), 1.0, G)
	_pc(ci, st_tip.x, st_tip.y, 10.0, 10.0, OUTLINE, G)
	_pc(ci, st_tip.x, st_tip.y, 6.0, 6.0, gold, G)
	_pc(ci, st_tip.x, st_tip.y, 3.0, 3.0, red, G)
	for k: int in 4:
		var tp := st_tip - sdir * (9.0 + float(k) * 5.0) - sperp * (4.0 + sin(t * 6.0 + float(k)) * 4.0)
		_p(ci, tp.x - 3.0, tp.y - 3.0, 6.0, 6.0, OUTLINE, G)
		_p(ci, tp.x - 2.0, tp.y - 2.0, 4.0, 4.0, red if k % 2 == 0 else red_hi, G)
	_spark(ci, snake_pts[snake_pts.size() - 1], 18.0 + 5.0 * sin(t * 8.0), sword_col)
	# cyan flame blocks on blade
	for k: int in 2:
		var fa := t * 6.0 + float(k) * 2.2
		var fp0 := st_tip + sdir * 8.0 + sperp * sin(fa) * 8.0
		var fp1 := st_tip + sdir * (22.0 + float(k) * 6.0) + sperp * sin(fa + 1.2) * 12.0
		_pl(ci, fp0, fp1, Color("#7FF2FF"), 2.0, G)
		_pl(ci, fp0, fp1, Color("#FFFFFF"), 1.0, G)
	# ---------- head: huge roaring beard, spiky hair, red headband, thick brows
	var hp := Vector2(0.0, -146.0 + by)
	var hair := Color("#1E1836")
	var hair_hi := Color("#4A3E7A")
	# spiky hair blocks behind
	for k: int in 6:
		var ang := -PI * 0.95 + float(k) * PI * 0.9 / 5.0
		var hx := hp.x + cos(ang) * 22.0
		var hy := hp.y - 8.0 + sin(ang) * 20.0
		_p(ci, hx - 5.0, hy - 5.0, 10.0, 10.0, OUTLINE, G)
		_p(ci, hx - 3.0, hy - 3.0, 6.0, 6.0, hair, G)
		_p(ci, hx - 2.0, hy - 3.0, 3.0, 2.0, red_hi, G)
	# face
	_out(ci, -15.0, hp.y - 12.0, 30.0, 26.0, SKIN, G)
	_p(ci, 7.0, hp.y - 10.0, 8.0, 20.0, SKIN_SHADE, G)
	_p(ci, -13.0, hp.y + 12.0, 26.0, 4.0, SKIN, G)
	# thick angled brows + wide small-block eyes (amber iris, no big anime eyes)
	_p(ci, -14.0, hp.y - 8.0, 8.0, 3.0, OUTLINE, G)
	_p(ci, -8.0, hp.y - 5.0, 5.0, 3.0, OUTLINE, G)
	_p(ci, 6.0, hp.y - 8.0, 8.0, 3.0, OUTLINE, G)
	_p(ci, 3.0, hp.y - 5.0, 5.0, 3.0, OUTLINE, G)
	_p(ci, -12.0, hp.y - 2.0, 7.0, 5.0, OUTLINE, G)
	_p(ci, 5.0, hp.y - 2.0, 7.0, 5.0, OUTLINE, G)
	_p(ci, -11.0, hp.y - 1.0, 5.0, 3.0, Color("#FFB02E"), G)
	_p(ci, 6.0, hp.y - 1.0, 5.0, 3.0, Color("#FFB02E"), G)
	_p(ci, -9.0, hp.y - 1.0, 2.0, 3.0, OUTLINE, G)
	_p(ci, 7.0, hp.y - 1.0, 2.0, 3.0, OUTLINE, G)
	# roaring mouth block with teeth
	_out(ci, -7.0, hp.y + 8.0, 14.0, 8.0, Color("#4A1020"), G)
	_p(ci, -5.0, hp.y + 8.0, 10.0, 2.0, Color("#FFFFFF"), G)
	_p(ci, -4.0, hp.y + 13.0, 8.0, 2.0, Color("#FFE4D0"), G)
	# huge black beard: fan of blocks
	for k: int in 7:
		var bx := -15.0 + float(k) * 5.0
		var blen := 16.0 + 8.0 * sin(float(k) * 0.8 + 1.0) + 3.0 * sin(t * 3.0 + float(k))
		_p(ci, bx - 3.0, hp.y + 16.0, 8.0, 6.0, OUTLINE, G)
		_p(ci, bx - 2.0 + sin(float(k) * 1.1) * 3.0, hp.y + 18.0, 6.0, blen, OUTLINE, G)
		_p(ci, bx - 1.0 + sin(float(k) * 1.1) * 3.0, hp.y + 19.0, 4.0, blen - 2.0, hair if k % 3 != 1 else Color("#8A1626"), G)
	# sideburns
	_out(ci, -20.0, hp.y + 2.0, 6.0, 16.0, hair, G)
	_out(ci, 14.0, hp.y + 2.0, 6.0, 16.0, hair, G)
	# red headband with gold knot + topknot with red plume
	_p(ci, -17.0, hp.y - 6.0, 34.0, 7.0, OUTLINE, G)
	_p(ci, -16.0, hp.y - 5.0, 32.0, 4.0, red, G)
	_p(ci, -16.0, hp.y - 5.0, 32.0, 1.5, gold, G)
	_pc(ci, 0.0, hp.y - 4.0, 8.0, 6.0, gold, G)
	_out(ci, -5.0, hp.y - 32.0, 10.0, 18.0, red, G)
	_p(ci, -3.0 + NgeActionArt.pix_floor(sin(t * 4.0) * 3.0, G), hp.y - 31.0, 6.0, 14.0, red_hi, G)
	# serpent spear strike arc blocks
	if strike > 0.05:
		var hc := hand + sdir * 28.0
		NgeActionArt.pixel_arc(ci, hc, 62.0, sdir.angle() - 0.9, sdir.angle() + 0.9, NgeActionArt.with_a(outline, 0.55 * strike), G, 3.0)
		NgeActionArt.pixel_arc(ci, hc, 62.0, sdir.angle() - 0.85, sdir.angle() + 0.85, NgeActionArt.with_a(sword_col, 0.9 * strike), G, 2.0)
		NgeActionArt.pixel_arc(ci, hc, 58.0, sdir.angle() - 0.65, sdir.angle() + 0.65, Color(1, 1, 1, 0.92 * strike), G, 1.5)
		_spark(ci, hc + sdir * 62.0, 14.0 * strike + 4.0, Color(1, 1, 1, 0.95 * strike))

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
	var G := P
	var robe := Color("#E8E4F4")
	var robe_hi := Color("#FFFFFF")
	var robe_d := Color("#A8A0C8")
	var cyan := Color("#2EB8C8")
	var cyan_d := Color("#187888")
	var sash := Color("#D8284C")
	var hair := Color("#241A48")
	var hair_hi := Color("#5A48A8")
	var by := NgeActionArt.pix_floor(sin(t * 1.8) * 2.0, G)
	_shadow(ci, 22.0, 7.0, pal["shadow"], 0.45 * a)
	if not picked:
		var pulse := 0.5 + 0.5 * sin(t * 2.8)
		_ring(ci, Vector2(0.0, 1.0), 30.0 + pulse * 4.0, NgeActionArt.with_a(baby_col, 0.9 * (1.0 - pulse * 0.3)), 2.0)
		_spark(ci, Vector2(-18.0, -78.0), 9.0 + pulse * 3.0, NgeActionArt.with_a(baby_col, 0.95))
	# long hanfu skirt blocks (white + cyan hem + gold trim)
	_out(ci, -26.0, -50.0 + by, 52.0, 52.0, robe_d, G)
	_p(ci, -18.0, -48.0 + by, 36.0, 48.0, robe, G)
	_p(ci, -18.0, -48.0 + by, 8.0, 48.0, robe_hi, G)
	_p(ci, 8.0, -44.0 + by, 10.0, 44.0, robe_d, G)
	for k: int in 3:
		_p(ci, -14.0 + float(k) * 12.0, -46.0 + by, 2.0, 44.0, NgeActionArt.with_a(robe_d, 0.85 * a), G)
	_p(ci, -28.0, -4.0, 56.0, 6.0, OUTLINE, G)
	_p(ci, -26.0, -4.0, 52.0, 3.0, cyan, G)
	_p(ci, -26.0, -7.0, 52.0, 1.5, Color("#B8F5FF"), G)
	# upper robe + crossed collar (cyan + gold line)
	_bev(ci, -16.0, -88.0 + by, 32.0, 42.0, robe, G)
	_p(ci, 6.0, -80.0 + by, 6.0, 26.0, robe_d, G)
	for i in 4:
		_p(ci, -12.0 + float(i) * 4.0, -88.0 + by + float(i) * 4.0, 4.0, 4.0, OUTLINE, G)
		_p(ci, 10.0 - float(i) * 4.0, -88.0 + by + float(i) * 4.0, 4.0, 4.0, OUTLINE, G)
	for i in 3:
		_p(ci, -11.0 + float(i) * 4.0, -87.0 + by + float(i) * 4.0, 3.0, 3.0, cyan, G)
		_p(ci, 9.0 - float(i) * 4.0, -87.0 + by + float(i) * 4.0, 3.0, 3.0, cyan, G)
	# sash + gold buckle + ribbon blocks
	_p(ci, -17.0, -62.0 + by, 34.0, 8.0, OUTLINE, G)
	_p(ci, -15.0, -61.0 + by, 30.0, 5.0, sash, G)
	_pc(ci, 0.0, -58.0 + by, 7.0, 7.0, gold, G)
	_p(ci, -4.0, -56.0 + by, 8.0, 28.0, cyan, G)
	_p(ci, -2.0 + NgeActionArt.pix_floor(sin(t * 2.4) * 2.0, G), -30.0 + by, 4.0, 26.0, cyan_d, G)
	_p(ci, -10.0 + NgeActionArt.pix_floor(sin(t * 2.1) * 3.0, G), -56.0 + by, 6.0, 24.0, sash, G)
	# wide sleeves
	_out(ci, -42.0, -82.0 + by, 20.0, 34.0, robe_d, G)
	_p(ci, -42.0, -82.0 + by, 20.0, 6.0, robe_hi, G)
	_p(ci, -42.0, -54.0 + by, 20.0, 6.0, cyan, G)
	_out(ci, 22.0, -82.0 + by, 20.0, 34.0, robe_d, G)
	_p(ci, 22.0, -82.0 + by, 20.0, 6.0, robe_hi, G)
	_p(ci, 22.0, -54.0 + by, 20.0, 6.0, cyan, G)
	# glowing 阿斗 bundle cradled in the right arm
	if not picked:
		var bc := Vector2(26.0, -52.0 + by)
		_out(ci, bc.x - 11.0, bc.y - 12.0, 22.0, 24.0, baby_col, G)
		_p(ci, bc.x - 11.0, bc.y - 12.0, 22.0, 5.0, baby_col.lightened(0.35), G)
		_p(ci, bc.x - 6.0, bc.y - 8.0, 12.0, 12.0, Color("#FFF4D8"), G)
		_p(ci, bc.x - 3.0, bc.y - 4.0, 2.0, 2.0, OUTLINE, G)
		_p(ci, bc.x + 2.0, bc.y - 4.0, 2.0, 2.0, OUTLINE, G)
		_p(ci, bc.x - 11.0, bc.y + 6.0, 22.0, 4.0, sash, G)
		_spark(ci, bc + Vector2(-12.0, -18.0), 9.0, NgeActionArt.with_a(baby_col, 0.95))
	# head: dignified hanfu lady — modest pixel eyes (thin line + tiny pupil), hair bun + gold hairpin
	var hp := Vector2(0.0, -100.0 + by)
	var hsw := NgeActionArt.pix_floor(sin(t * 2.0) * 2.0, G)
	# long back hair blocks both sides
	_out(ci, -24.0 + hsw, -108.0 + by, 10.0, 44.0, hair, G)
	_p(ci, -24.0 + hsw, -108.0 + by, 4.0, 38.0, hair_hi, G)
	_out(ci, 14.0 + hsw, -108.0 + by, 10.0, 44.0, hair, G)
	_p(ci, 14.0 + hsw, -108.0 + by, 4.0, 38.0, hair_hi, G)
	# neck + face
	_p(ci, -4.0, -94.0 + by, 8.0, 8.0, SKIN_SHADE, G)
	_out(ci, -11.0, hp.y - 8.0, 22.0, 20.0, SKIN, G)
	_p(ci, 5.0, hp.y - 6.0, 5.0, 14.0, SKIN_SHADE, G)
	_p(ci, -9.0, hp.y + 9.0, 16.0, 3.0, SKIN, G)
	# black hair bangs + side locks framing face
	_bev(ci, -13.0, hp.y - 18.0, 26.0, 12.0, hair, G)
	_p(ci, -12.0, hp.y - 18.0, 12.0, 3.0, hair_hi, G)
	_p(ci, -14.0, hp.y - 8.0, 5.0, 16.0, hair, G)
	_p(ci, 9.0, hp.y - 8.0, 5.0, 16.0, hair, G)
	# modest eyes: thin dark brow + eye line + 1 tiny pupil block
	_p(ci, -9.0, hp.y - 3.0, 6.0, 1.5, OUTLINE, G)
	_p(ci, 3.0, hp.y - 3.0, 6.0, 1.5, OUTLINE, G)
	_p(ci, -8.0, hp.y - 1.0, 4.0, 2.0, OUTLINE, G)
	_p(ci, 4.0, hp.y - 1.0, 4.0, 2.0, OUTLINE, G)
	_p(ci, -6.0, hp.y - 1.0, 1.5, 1.5, Color("#FFFFFF"), G)
	_p(ci, 5.5, hp.y - 1.0, 1.5, 1.5, Color("#FFFFFF"), G)
	_p(ci, -5.0, hp.y + 4.0, 10.0, 2.0, Color("#FFFFFF"), G)
	_p(ci, -2.0, hp.y + 8.0, 4.0, 1.5, Color("#B04A5A"), G)
	# hair bun + gold hairpin + flower ornament block
	_out(ci, -7.0, hp.y - 28.0, 14.0, 12.0, hair, G)
	_p(ci, -5.0, hp.y - 28.0, 6.0, 3.0, hair_hi, G)
	_p(ci, 6.0, hp.y - 24.0, 16.0, 3.0, OUTLINE, G)
	_p(ci, 6.0, hp.y - 24.0, 16.0, 2.0, gold, G)
	_pc(ci, 22.0, hp.y - 23.0, 5.0, 5.0, gold, G)
	_pc(ci, -10.0, hp.y - 24.0, 6.0, 6.0, sash, G)
	_pc(ci, -10.0, hp.y - 24.0, 2.0, 2.0, Color("#FFE45C"), G)
	# floating golden pixel motes
	for k: int in 3:
		var mt := fposmod(t * 0.4 + float(k) * 0.33, 1.0)
		_p(ci, sin(t * 1.6 + float(k) * 2.2) * 20.0, -74.0 - mt * 44.0, 4.0, 4.0, NgeActionArt.with_a(baby_col if not picked else Color("#C8C0E0"), (1.0 - mt) * 0.9 * a), G)

# ---------------------------------------------------------------- pickups (pixel light pillars)

static func draw_pickup(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, pickup: Dictionary) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var ptype := str(pickup.get("type", ""))
	var bob := NgeActionArt.pix_floor(sin(t * 3.6 + float(pickup.get("x", 0.0)) * 0.01) * 4.0, P)
	var G := P
	if ptype == "baby":
		var baby_col: Color = pal["baby"]
		var gold: Color = pal["gold"]
		# horizontal light bars (stacked pixel pillar) + ground ripples
		for k: int in 5:
			_p(ci, -24.0 + float(k) * 4.0, 2.0, 48.0 - float(k) * 8.0, -150.0 + float(k) * 12.0, NgeActionArt.with_a(baby_col, 0.06 + 0.03 * float(k)), G)
		_p(ci, -20.0, -120.0, 8.0, 122.0, NgeActionArt.with_a(baby_col, 0.22), G)
		_p(ci, 12.0, -120.0, 8.0, 122.0, NgeActionArt.with_a(baby_col, 0.22), G)
		_ring(ci, Vector2(0.0, 1.0), 24.0 + fposmod(t * 0.55, 1.0) * 34.0, NgeActionArt.with_a(baby_col, 0.9), 2.0)
		var c := Vector2(0.0, -40.0 + bob)
		_spark(ci, c + Vector2(-16.0, -20.0), 12.0, NgeActionArt.with_a(baby_col, 0.95))
		_out(ci, c.x - 17.0, c.y - 19.0, 34.0, 38.0, baby_col, G)
		_p(ci, c.x - 17.0, c.y - 19.0, 34.0, 7.0, baby_col.lightened(0.38), G)
		_p(ci, c.x - 17.0, c.y + 13.0, 34.0, 6.0, baby_col.darkened(0.28), G)
		_p(ci, c.x - 16.0, c.y - 2.0, 32.0, 4.0, gold, G)
		_p(ci, c.x - 9.0, c.y - 12.0, 18.0, 16.0, Color("#FFF4D8"), G)
		_p(ci, c.x - 5.0, c.y - 6.0, 3.0, 3.0, OUTLINE, G)
		_p(ci, c.x + 2.0, c.y - 6.0, 3.0, 3.0, OUTLINE, G)
		_p(ci, c.x - 2.0, c.y, 4.0, 2.0, Color("#C45A50"), G)
		_p(ci, c.x - 17.0, c.y - 12.0, 34.0, 5.0, pal["cape"], G)
		for k: int in 4:
			var mt := fposmod(t * 0.7 + float(k) * 0.25, 1.0)
			_spark(ci, Vector2(sin(t * 2.0 + float(k) * 1.9) * 24.0, -14.0 - mt * 94.0), 8.0 * (1.0 - mt * 0.4), NgeActionArt.with_a(baby_col, (1.0 - mt) * 0.95))
	else:
		var sword_col: Color = pal["sword"]
		var gold2: Color = pal["gold"]
		for k: int in 5:
			_p(ci, -24.0 + float(k) * 4.0, 2.0, 48.0 - float(k) * 8.0, -170.0 + float(k) * 12.0, NgeActionArt.with_a(sword_col, 0.06 + 0.03 * float(k)), G)
		_p(ci, -20.0, -140.0, 8.0, 142.0, NgeActionArt.with_a(sword_col, 0.20), G)
		_p(ci, 12.0, -140.0, 8.0, 142.0, NgeActionArt.with_a(sword_col, 0.20), G)
		_ring(ci, Vector2(0.0, 1.0), 26.0 + fposmod(t * 0.6, 1.0) * 36.0, NgeActionArt.with_a(sword_col, 0.9), 2.0)
		var c2 := Vector2(0.0, -48.0 + bob)
		_spark(ci, c2 + Vector2(0.0, -30.0), 14.0, NgeActionArt.with_a(sword_col, 0.95))
		var ang := sin(t * 1.6) * 0.16 - 0.30
		var d := Vector2(sin(ang), -cos(ang))
		var p := Vector2(-d.y, d.x)
		var hilt := c2 + d * 24.0
		var tip := c2 - d * 48.0
		# block sword: outline -> white blade -> cyan edge -> gold guard -> blue grip
		_section(ci, hilt, tip, Color("#FFFFFF"), 2.5, G)
		_pl(ci, hilt + d * 2.0 + p * 4.0, tip, NgeActionArt.with_a(sword_col, 0.95), 1.5, G)
		_pl(ci, hilt + d * 2.0 - p * 4.0, tip, Color("#B8FAFF"), 1.0, G)
		_pl(ci, hilt + p * 9.0 - d * 10.0, hilt - p * 9.0 - d * 10.0, OUTLINE, 3.0, G)
		_pl(ci, hilt + p * 8.0 - d * 10.0, hilt - p * 8.0 - d * 10.0, gold2, 2.0, G)
		_pl(ci, hilt - d * 10.0, hilt - d * 38.0, OUTLINE, 3.5, G)
		_pl(ci, hilt - d * 10.0, hilt - d * 38.0, Color("#2A48C8"), 2.0, G)
		_pc(ci, hilt.x - d.x * 40.0, hilt.y - d.y * 40.0, 8.0, 8.0, OUTLINE, G)
		_pc(ci, hilt.x - d.x * 40.0, hilt.y - d.y * 40.0, 4.0, 4.0, gold2, G)
		# orbiting mini pixel blades
		for k: int in 3:
			var oa := t * 1.5 + float(k) * TAU / 3.0
			var op := c2 + Vector2(cos(oa) * 32.0, sin(oa) * 16.0)
			_p(ci, op.x - 4.0, op.y - 4.0, 8.0, 8.0, OUTLINE, G)
			_p(ci, op.x - 2.0, op.y - 2.0, 4.0, 4.0, Color("#B8FAFF"), G)
		for k: int in 5:
			var mt2 := fposmod(t * 0.8 + float(k) * 0.2, 1.0)
			_spark(ci, Vector2(sin(t * 2.4 + float(k) * 1.7) * 28.0, -10.0 - mt2 * 104.0), 7.0 * (1.0 - mt2 * 0.4), NgeActionArt.with_a(sword_col, (1.0 - mt2) * 0.95))

# ---------------------------------------------------------------- projectiles

static func draw_projectile(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, proj: Dictionary) -> void:
	var pal := _pal(env)
	var t := _clock(env)
	var outline: Color = pal["outline"]
	var boss_arrow := str(proj.get("kind", "arrow")) == "boss_arrow"
	var col: Color = Color("#C060FF") if boss_arrow else pal["arrow"]
	var v := Vector2(float(proj.get("vx", 0.0)), -float(proj.get("vy", 0.0)))
	if v.length() < 0.01:
		v = Vector2(0.0, 1.0)
	v = v.normalized()
	var perp := Vector2(-v.y, v.x)
	var sc := s * (1.35 if boss_arrow else 1.0)
	var G := P
	var p := Vector2(NgeActionArt.pix_floor(pos.x / G) * G, NgeActionArt.pix_floor(pos.y / G) * G)
	# blocky trail behind
	for k: int in 4:
		var back := p - v * (18.0 + float(k) * 14.0) * sc
		_pc(ci, back.x, back.y, maxf(G, (10.0 - float(k) * 2.0) * sc), maxf(G, (6.0 - float(k) * 1.0) * sc), NgeActionArt.with_a(col, 0.55 - float(k) * 0.12), G)
	if boss_arrow:
		_burst_star(ci, p, 16.0 * sc, NgeActionArt.with_a(col, 0.5 + 0.15 * sin(t * 10.0)))
	# shaft blocks
	_pl(ci, p - v * 24.0 * sc, p + v * 6.0 * sc, OUTLINE, 3.0, G)
	_pl(ci, p - v * 24.0 * sc, p + v * 6.0 * sc, col, 1.5, G)
	# arrowhead blocks (white diamond)
	var tip := p + v * 18.0 * sc
	_pc(ci, tip.x, tip.y, 6.0 * sc, 6.0 * sc, OUTLINE, G)
	_pc(ci, tip.x, tip.y, 4.0 * sc, 4.0 * sc, Color("#FFFFFF"), G)
	var q1 := p + v * 8.0 * sc + perp * 4.0 * sc
	var q2 := p + v * 8.0 * sc - perp * 4.0 * sc
	_pc(ci, q1.x, q1.y, 5.0 * sc, 5.0 * sc, OUTLINE, G)
	_pc(ci, q2.x, q2.y, 5.0 * sc, 5.0 * sc, OUTLINE, G)
	# fletching blocks
	var f1 := p - v * 26.0 * sc + perp * 4.0 * sc
	var f2 := p - v * 26.0 * sc - perp * 4.0 * sc
	_pc(ci, f1.x, f1.y, 6.0 * sc, 6.0 * sc, col, G)
	_pc(ci, f2.x, f2.y, 6.0 * sc, 6.0 * sc, col.darkened(0.25), G)

# ---------------------------------------------------------------- bridge marker emblem

static func draw_wave_emblem(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float, text_col: Color) -> void:
	NgeActionArt.local_xform(ci, env, pos, s)
	var outline: Color = _outline(env)
	_ring(ci, Vector2.ZERO, 12.0, NgeActionArt.with_a(outline, 0.85), 2.0)
	_ring(ci, Vector2.ZERO, 10.0, text_col, 1.0)
	_pl(ci, Vector2(-7, 0), Vector2(7, 0), NgeActionArt.with_a(text_col, 0.95), 1.5)
	_pl(ci, Vector2(0, -7), Vector2(0, 7), NgeActionArt.with_a(text_col, 0.95), 1.5)
	_spark(ci, Vector2.ZERO, 6.0, NgeActionArt.with_a(Color("#FFFFFF"), 0.9))
