class_name NgeActionArt
extends RefCounted
## Procedural 2.5D 90s arcade Three-Kingdoms pixel-art helpers for 长坂坡 · 单骑救主 (T1360).
##
## Nothing here touches gameplay state: every function is either a pure math
## helper (perspective ground projection, pixel quantisation, 5x7 arcade
## bitmap font, deterministic decoration builders) or a CanvasItem painter the
## action game calls from inside `_draw()`. Pure helpers are covered by
## `scripts/action_game_test.gd` headlessly.
##
## T1360 visual direction: original 1990s arcade beat-'em-up pixel look in a
## Chinese Three-Kingdoms setting — 16-bit high-saturation palette (deep
## indigo night sky, vermilion / orange fire, gold, jade green, purple, silver),
## chunky pixel blocks (4 logical units per scene/UI pixel, 2 per actor pixel),
## stepped outlines, dithered band gradients, pixel clouds / moon / mountains,
## Chinese gate towers and wall with 曹/刘/赵 banners, perspective stone-slab
## battlefield, wooden 长坂桥 with red posts, pixel hit sparks / slash blocks,
## arcade HUD (1P portrait box, segmented HP, SCORE / KILL, boss bar) and a
## light CRT scanline overlay. Pure 2D primitives only (no textures, no
## shaders, no external assets, no copied arcade sprites / art / music / fonts).
##
## 2.5D model (unchanged from T1356):
##   * ground plane: `linear_y` (screen y under the legacy affine mapping) is
##     re-projected with a power curve so far units compress and near units
##     expand, while the player anchor (`ANCHOR_FRAC` of the view) stays fixed;
##   * depth scale: derivative of that curve, normalised to 1.0 at the anchor,
##     clamped to [FAR_SCALE_MIN, NEAR_SCALE_MAX];
##   * trapezoid road: `project_x` scales world x around the lane centre by a
##     sub-linear power of the depth scale.

const VIEW_W := 720.0
const HORIZON_FRAC := 0.30
const ANCHOR_FRAC := 0.62
const PERSP_P := 1.32
const FAR_SCALE_MIN := 0.58
const NEAR_SCALE_MAX := 1.30
const PARTICLE_CAP := 180
const MAX_AFTERIMAGES := 10
## Pixel grid used for scenery / UI (logical units per "big pixel").
const PIX := 4.0
## Pixel grid used inside actor local coordinates.
const ACTOR_PIX := 2.0
## CRT overlay: one dark scanline every CRT_SPACING logical units at CRT_ALPHA.
const CRT_SPACING := 4.0
const CRT_ALPHA := 0.10

const FALLBACK_PALETTE := {
	"skyTop": "#0A0E3A", "skyMid": "#1A2A8E", "skyBottom": "#5A2A7C", "skyGlow": "#FF7A2E",
	"moon": "#FFF0B8", "ember": "#FF8A1E", "ink": "#07061C",
	"ground": "#3A3F86", "groundFar": "#1C2060", "groundHi": "#6A74C0",
	"grass": "#1E7A44", "grassFar": "#145232",
	"blood": "#FF3B34", "armor": "#E6EEFF", "cape": "#E0203A", "gold": "#FFC81E",
	"enemy": "#5A28A0", "enemyFar": "#351A6A", "boss": "#8A2AE0", "spear": "#D6E2FF",
	"fire": "#FFC632", "hudBg": "#0C0A26", "hudBlue": "#1C38C8", "hudLine": "#FFC81E",
	"hudGlow": "#38E8F8", "text": "#FFFFFF", "muted": "#B4BEE8",
	"hp": "#4CE04C", "hpBg": "#4A1220", "progress": "#FFB01E",
	"baby": "#FFD43A", "sword": "#2EE8E0", "arrow": "#FFD02E", "shadow": "#0C0A30",
	"outline": "#0A0820", "cloud": "#3A48B0", "cloudShade": "#1C2068", "cloudRim": "#8A84E0",
	"petal": "#FF8A3C", "lantern": "#FFD24A", "bridgeRed": "#E02434", "bridgeTile": "#28B0D0",
	"water": "#2A96E0", "star": "#FFF0B0", "mountainFar": "#2A2C8C", "mountainMid": "#1E206C",
	"mountainNear": "#12143E", "wood": "#C0702C", "woodHi": "#F0A044", "woodDark": "#6A3214",
	"stone": "#5A62A8", "stoneDark": "#262A60", "tile": "#4A4E9A", "skin": "#F0C090",
	"skinShade": "#C07A50", "fireCore": "#FFF2A0", "enemyRed": "#B8202C", "purple": "#7A2ED0",
	"bloodDark": "#8A1020", "hudGold": "#FFC81E", "hudRed": "#E82030", "hudGreen": "#4CE04C",
}

const PIXEL_FONT := {
	"0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
	"1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
	"2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
	"3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
	"4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
	"5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
	"6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
	"7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
	"8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
	"9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
	"A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
	"B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
	"C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
	"D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
	"E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
	"F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
	"G": ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
	"H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
	"I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
	"J": ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
	"K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
	"L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
	"M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
	"N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
	"O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
	"P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
	"Q": ["01110", "10001", "10001", "10001", "10101", "10011", "01111"],
	"R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
	"S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
	"T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
	"U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
	"V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
	"W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
	"X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
	"Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
	"Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
	"!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
	".": ["00000", "00000", "00000", "00000", "00000", "00110", "00110"],
	":": ["00000", "00110", "00110", "00000", "00110", "00110", "00000"],
	"-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
	"+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
	"/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
	"X2": ["00000", "10101", "01110", "11111", "01110", "10101", "00000"],
	"?": ["01110", "10001", "00001", "00010", "00100", "00000", "00100"],
	" ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
}

# ---------------------------------------------------------------- palette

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

## T1360: the arcade pixel palette used by the action game (ignores the legacy
## midnight theme keys from main.json so the art direction is always the 16-bit
## arcade Three-Kingdoms one).
static func arcade_palette() -> Dictionary:
	return resolve_palette({}, FALLBACK_PALETTE)

## Backwards-compatible alias for the palette accessor name used by T1359 code.
static func anime_palette() -> Dictionary:
	return arcade_palette()

static func alpha(col: Color, a: float) -> Color:
	return Color(col.r, col.g, col.b, clampf(col.a * a, 0.0, 1.0))

static func with_a(col: Color, a: float) -> Color:
	return Color(col.r, col.g, col.b, clampf(a, 0.0, 1.0))

# ---------------------------------------------------------------- perspective math (T1356, unchanged)

static func horizon_y(view_h: float) -> float:
	return view_h * HORIZON_FRAC

static func anchor_y(view_h: float) -> float:
	return view_h * ANCHOR_FRAC

static func _raw_slope(t: float) -> float:
	return PERSP_P * pow(maxf(t, 0.0001), PERSP_P - 1.0)

static func depth_scale_at(linear_y: float, view_h: float) -> float:
	var horizon := horizon_y(view_h)
	if linear_y <= horizon:
		return FAR_SCALE_MIN
	var span := maxf(1.0, view_h - horizon)
	var t := clampf((linear_y - horizon) / span, 0.0, 2.2)
	var anchor_t := clampf((anchor_y(view_h) - horizon) / span, 0.001, 2.2)
	var raw := _raw_slope(t) / _raw_slope(anchor_t)
	return clampf(raw, FAR_SCALE_MIN, NEAR_SCALE_MAX)

static func perspective_y(linear_y: float, view_h: float) -> float:
	var horizon := horizon_y(view_h)
	if linear_y <= horizon:
		return horizon - (horizon - linear_y) * 0.82
	var span := maxf(1.0, view_h - horizon)
	var t := clampf((linear_y - horizon) / span, 0.0, 2.2)
	return horizon + span * pow(t, PERSP_P)

static func project_x(wx: float, linear_y: float, view_h: float) -> float:
	var s := depth_scale_at(linear_y, view_h)
	var hs := pow(s, 0.85)
	return VIEW_W * 0.5 + (wx - VIEW_W * 0.5) * hs

static func linear_y_of(wy: float, cam: float, view_h: float) -> float:
	return view_h - (wy - cam)

static func project(wx: float, wy: float, cam: float, view_h: float) -> Vector3:
	var ly := linear_y_of(wy, cam, view_h)
	return Vector3(
		project_x(wx, ly, view_h),
		perspective_y(ly, view_h),
		depth_scale_at(ly, view_h)
	)

# ---------------------------------------------------------------- pixel helpers (T1360)

## Snap a value down to the pixel grid.
static func pix_floor(v: float, grid: float = PIX) -> float:
	return floorf(v / grid) * grid

## Snap a value to the nearest pixel grid line.
static func pix_snap(v: float, grid: float = PIX) -> float:
	return roundf(v / grid) * grid

## Quantise a 0..100 coordinate onto a coarse integer pixel ruler (pure).
static func quantize_px(v: float, grid: float = PIX) -> int:
	return int(floorf(v / maxf(0.001, grid)))

## Draw one pixel-grid aligned rect.
static func px_rect(ci: CanvasItem, x: float, y: float, w: float, h: float, col: Color, grid: float = PIX) -> void:
	var x0 := floorf(x / grid) * grid
	var y0 := floorf(y / grid) * grid
	var x1 := ceilf((x + w) / grid) * grid
	var y1 := ceilf((y + h) / grid) * grid
	ci.draw_rect(Rect2(x0, y0, maxf(grid, x1 - x0), maxf(grid, y1 - y0)), col)

## Draw a rect centred on a pixel-grid snapped origin.
static func px_crect(ci: CanvasItem, cx: float, cy: float, w: float, h: float, col: Color, grid: float = PIX) -> void:
	px_rect(ci, cx - w * 0.5, cy - h * 0.5, w, h, col, grid)

## Stepped pixel ellipse: horizontal bars stacked on the pixel grid.
static func px_blob(ci: CanvasItem, cx: float, cy: float, rx: float, ry: float, col: Color, grid: float = PIX) -> void:
	var step := maxf(grid, ry / 4.0)
	step = ceilf(step / grid) * grid
	var rows := maxi(1, int(ceilf(ry * 2.0 / step)))
	for i in rows:
		var y := cy - ry + (float(i) + 0.5) * step
		var t := clampf((y - cy) / maxf(0.001, ry), -1.0, 1.0)
		var half := rx * sqrt(maxf(0.0, 1.0 - t * t))
		if half < grid * 0.5:
			continue
		px_rect(ci, cx - half, y - step * 0.5, half * 2.0, step, col, grid)

## Pixel outline ring: stepped octagonal shell around a disc (arcade button style).
static func px_ring(ci: CanvasItem, c: Vector2, r: float, thickness: float, col: Color, grid: float = PIX) -> void:
	var steps := 28
	var prev := Vector2.ZERO
	for i in steps + 1:
		var a := TAU * float(i) / float(steps)
		# octagonal snap: push radius toward 8 compass directions (chunky pixel ring)
		var oct := (roundf(a / (PI * 0.25)) * PI * 0.25)
		var av := lerpf(a, oct, 0.55)
		var p := c + Vector2(cos(av), sin(av)) * r
		if i > 0:
			px_line(ci, prev, p, col, maxf(1.0, thickness / grid), grid)
		prev = p

## Pixel line: stamps square blocks along the segment (staircase look, not AA).
static func px_line(ci: CanvasItem, a: Vector2, b: Vector2, col: Color, thick: float = 2.0, grid: float = PIX) -> void:
	var d := b - a
	# Stamps can be spaced up to 1.25*grid apart without gaps once the block is
	# at least 1.25*grid wide (fewer draw commands on the software renderer).
	var step := grid * (1.25 if thick >= 1.25 else 1.0)
	var n := int(maxf(1.0, ceilf(d.length() / step)))
	for i in n + 1:
		var p := a + d * (float(i) / float(n))
		px_rect(ci, p.x - thick * grid * 0.5, p.y - thick * grid * 0.5, thick * grid, thick * grid, col, grid)

## Dithered checker strip (16-bit style gradient transition).
static func dither_band(ci: CanvasItem, r: Rect2, col: Color, grid: float = PIX, phase: int = 0) -> void:
	# Sparse chunky checker (cell = 3 grid units) — a per-pixel loop would be
	# 10k+ draw commands per frame on the Web software renderer.
	var cell := maxf(grid * 3.0, 4.0)
	var cols := int(ceilf(r.size.x / cell))
	var rows := int(ceilf(r.size.y / cell))
	for j in rows:
		for i in cols:
			if ((i + j + phase) & 1) == 0:
				ci.draw_rect(Rect2(r.position.x + float(i) * cell, r.position.y + float(j) * cell, cell, cell), col)

# ---------------------------------------------------------------- 5x7 arcade bitmap font (pure)

static func pixel_glyph(ch: String) -> Array:
	var key := ch.to_upper()
	if key == "*":
		key = "X2"
	if PIXEL_FONT.has(key):
		return PIXEL_FONT[key]
	return PIXEL_FONT[" "]

## Width of an ASCII string in the 5x7 bitmap font at `scale` logical px per
## font pixel (1 font pixel gap between glyphs).
static func pixel_text_width(text: String, scale: float) -> float:
	var n := text.length()
	if n <= 0:
		return 0.0
	return float(n) * (5.0 * scale + scale) - scale

static func pixel_text_height(scale: float) -> float:
	return 7.0 * scale

static var _pix_text_cache: Dictionary = {}

static func _pix_text_entry(text: String, scale: float, col: Color, outline: Color, ow: int) -> Dictionary:
	var s := maxf(1.0, roundf(scale))
	var ow_px := int(ow) * int(s)
	var key := "%s|%.1f|%s|%s|%d" % [text, s, col.to_html(false), outline.to_html(false), ow]
	if _pix_text_cache.has(key):
		return _pix_text_cache[key]
	var w_px := int(roundf(pixel_text_width(text, s))) + ow_px * 2 + int(s)
	var h_px := int(roundf(7.0 * s)) + ow_px * 2 + int(s)
	var img := Image.create(maxi(1, w_px), maxi(1, h_px), false, Image.FORMAT_RGBA8)
	img.fill(Color(0, 0, 0, 0))
	var si := int(s)
	if outline.a > 0.01 and ow > 0:
		for d in [Vector2i(-ow_px, 0), Vector2i(ow_px, 0), Vector2i(0, -ow_px), Vector2i(0, ow_px), Vector2i(-ow_px, -ow_px), Vector2i(ow_px, -ow_px), Vector2i(-ow_px, ow_px), Vector2i(ow_px, ow_px)]:
			_raster_pixel_text(img, text, ow_px + d.x, ow_px + d.y, si, outline)
		_raster_pixel_text(img, text, ow_px + si, ow_px + si, si, Color(0.02, 0.02, 0.08, 1.0))
	_raster_pixel_text(img, text, ow_px, ow_px, si, col)
	var tex := ImageTexture.create_from_image(img)
	var entry := {"tex": tex, "w": float(w_px), "h": float(h_px), "pad": float(ow_px)}
	if _pix_text_cache.size() > 128:
		_pix_text_cache.clear()
	_pix_text_cache[key] = entry
	return entry

static func _raster_pixel_text(img: Image, text: String, x: int, y: int, s: int, col: Color) -> void:
	var cursor := x
	for i in text.length():
		var rows := pixel_glyph(text.substr(i, 1))
		for ry in 7:
			var row := str(rows[ry])
			var rx := 0
			while rx < 5:
				if row[rx] == "1":
					var run := 1
					while rx + run < 5 and row[rx + run] == "1":
						run += 1
					img.fill_rect(Rect2i(cursor + rx * s, y + ry * s, run * s, s), Color(col.r, col.g, col.b, 1.0))
					rx += run
				else:
					rx += 1
		cursor += 6 * s

## Draw an ASCII string with the 5x7 arcade bitmap font (cached nearest-filter
## texture: outline + drop shadow baked once, 1 draw call per string).
static func draw_pixel_text(ci: CanvasItem, text: String, x: float, y: float, scale: float, col: Color, outline: Color = Color(0, 0, 0, 0), outline_w: int = 1, align: int = 0) -> void:
	if text.is_empty():
		return
	if ci.texture_filter != CanvasItem.TEXTURE_FILTER_NEAREST:
		ci.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	var entry := _pix_text_entry(text, scale, col, outline, outline_w)
	var w := float(entry["w"]) - float(entry["pad"]) * 2.0
	var ox := x
	if align == 1:
		ox = x - w * 0.5
	elif align == 2:
		ox = x - w
	ci.draw_texture_rect(entry["tex"], Rect2(ox - float(entry["pad"]), y - float(entry["pad"]), float(entry["w"]), float(entry["h"])), false, Color(1.0, 1.0, 1.0, col.a))

static func _draw_pixel_glyphs(ci: CanvasItem, text: String, x: float, y: float, scale: float, col: Color) -> void:
	var cursor := x
	var advance := 6.0 * scale
	for i in text.length():
		var rows := pixel_glyph(text.substr(i, 1))
		for ry in 7:
			var row := str(rows[ry])
			for rx in 5:
				if row[rx] == "1":
					ci.draw_rect(Rect2(cursor + float(rx) * scale, y + float(ry) * scale, scale + 0.2, scale + 0.2), col)
		cursor += advance

## Draw uppercase pixel text rotated 90 degrees clockwise (arcade side labels).
static func pixel_text_profile(ci: CanvasItem, text: String, x: float, y: float, scale: float, col: Color, outline: Color = Color(0, 0, 0, 0)) -> void:
	if text.is_empty():
		return
	if outline.a > 0.01:
		_draw_pixel_glyphs_rot(ci, text, x + scale, y, scale, outline)
	_draw_pixel_glyphs_rot(ci, text, x, y, scale, col)

static func _draw_pixel_glyphs_rot(ci: CanvasItem, text: String, x: float, y: float, scale: float, col: Color) -> void:
	var cursor_y := y
	for i in text.length():
		var rows := pixel_glyph(text.substr(i, 1))
		for ry in 7:
			var row := str(rows[ry])
			for rx in 5:
				if row[rx] == "1":
					ci.draw_rect(Rect2(x + float(ry) * scale, cursor_y + float(rx) * scale, scale + 0.2, scale + 0.2), col)
		cursor_y += 6.0 * scale

# ---------------------------------------------------------------- deterministic builders (kept from T1356)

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

static func build_decor(rng_seed: int, stage_length: float, bridge_start: float, lane_width: float) -> Dictionary:
	var rng := RandomNumberGenerator.new()
	rng.seed = rng_seed + 211
	var village: Array = []
	var tile := 960.0
	var kinds := ["house", "tower_dummy", "tower", "house", "banner", "tree", "house", "wall", "banner", "tree"]
	var flags := ["曹", "刘", "赵", "曹", "刘", "赵"]
	for i in kinds.size():
		var kind := str(kinds[i])
		if kind == "tower_dummy":
			kind = "house"
		village.append({
			"kind": kind,
			"x": float(i) * (tile / float(kinds.size())) + rng.randf_range(-18.0, 18.0),
			"s": rng.randf_range(0.82, 1.18),
			"burn": rng.randf() < 0.62,
			"ph": rng.randf_range(0.0, TAU),
			"flag": str(flags[i % flags.size()]),
		})
	var village_far: Array = []
	for i in 7:
		var fkind := "house" if i % 3 != 2 else "tower"
		village_far.append({
			"kind": fkind,
			"x": float(i) * 150.0 + rng.randf_range(-12.0, 12.0),
			"s": rng.randf_range(0.55, 0.78),
			"burn": i % 2 == 0,
			"ph": rng.randf_range(0.0, TAU),
			"flag": str(flags[i % flags.size()]),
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
				"x": (edge if side < 0 else lane_width - edge) + (rng.randf_range(-6.0, 6.0)),
				"s": rng.randf_range(0.85, 1.2),
				"ph": rng.randf_range(0.0, TAU),
				"lit": kind == "torch",
				"flag": str(flags[n % flags.size()]),
			})
		wy += 205.0
		n += 1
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
					"flag": "",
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

# ---------------------------------------------------------------- shape primitives (kept for tests / helpers)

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
		px_blob(ci, c.x, c.y, rr, rr, with_a(col, col.a * lerpf(0.16, 0.5, t)))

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

static func dedup_poly(src: PackedVector2Array) -> PackedVector2Array:
	var out := PackedVector2Array()
	for p in src:
		if out.size() == 0 or out[out.size() - 1].distance_squared_to(p) > 0.0001:
			out.append(p)
	if out.size() > 1 and out[0].distance_squared_to(out[out.size() - 1]) <= 0.0001:
		out.remove_at(out.size() - 1)
	return out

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

static func slanted_rect(r: Rect2, skew: float) -> PackedVector2Array:
	return PackedVector2Array([
		Vector2(r.position.x + skew, r.position.y),
		Vector2(r.end.x + skew, r.position.y),
		Vector2(r.end.x - skew, r.end.y),
		Vector2(r.position.x - skew, r.end.y),
	])

static func star_pts(c: Vector2, r_out: float, r_in: float, n: int = 4, rot: float = 0.0) -> PackedVector2Array:
	var pts := PackedVector2Array()
	for i in n * 2:
		var a := rot + float(i) * PI / float(n)
		var rr := r_out if i % 2 == 0 else r_in
		pts.append(c + Vector2(cos(a), sin(a)) * rr)
	return pts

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

## Pixel sparkle: a chunky 5-block plus sign / diamond.
static func sparkle(ci: CanvasItem, c: Vector2, r: float, col: Color, rot: float = 0.0) -> void:
	if r <= 0.4:
		return
	var g := maxf(ACTOR_PIX, r * 0.34)
	var cx := pix_snap(c.x, g)
	var cy := pix_snap(c.y, g)
	var col2 := col
	ci.draw_rect(Rect2(cx - g * 0.5, cy - g * 1.5, g, g * 3.0), col2)
	ci.draw_rect(Rect2(cx - g * 1.5, cy - g * 0.5, g * 3.0, g), col2)
	if r > g * 1.8:
		ci.draw_rect(Rect2(cx - g * 0.5, cy - g * 2.5, g, g), with_a(col2, col2.a * 0.85))
		ci.draw_rect(Rect2(cx - g * 0.5, cy + g * 1.5, g, g), with_a(col2, col2.a * 0.85))
		ci.draw_rect(Rect2(cx - g * 2.5, cy - g * 0.5, g, g), with_a(col2, col2.a * 0.85))
		ci.draw_rect(Rect2(cx + g * 1.5, cy - g * 0.5, g, g), with_a(col2, col2.a * 0.85))
	ci.draw_rect(Rect2(cx - g * 0.5, cy - g * 0.5, g, g), Color(1.0, 1.0, 1.0, col2.a))
	var _r := rot

## Arcade plate: square-notched dark card with a gold pixel double-border.
static func draw_card(ci: CanvasItem, r: Rect2, pal: Dictionary, fill: Color, border: Color, _rad: float = 0.0, alpha_mul: float = 1.0, _gloss: bool = false) -> void:
	var outline: Color = pal["outline"]
	var am := clampf(alpha_mul, 0.0, 1.0)
	var g := 4.0
	# drop shadow block
	ci.draw_rect(Rect2(r.position.x + g, r.position.y + g, r.size.x, r.size.y), Color(0.02, 0.02, 0.08, 0.45 * am))
	# chunky dark outline + border + body
	ci.draw_rect(Rect2(r.position.x - g, r.position.y - g, r.size.x + g * 2.0, r.size.y + g * 2.0), with_a(outline, 0.96 * am))
	ci.draw_rect(Rect2(r.position.x - g * 0.5, r.position.y - g * 0.5, r.size.x + g, r.size.y + g), with_a(border, 0.96 * am))
	ci.draw_rect(r, with_a(fill, fill.a * am))
	# top-left highlight line, bottom-right shade line (bevel)
	ci.draw_rect(Rect2(r.position.x, r.position.y, r.size.x, g), Color(1.0, 1.0, 1.0, 0.16 * am))
	ci.draw_rect(Rect2(r.position.x, r.end.y - g, r.size.x, g), Color(0.0, 0.0, 0.0, 0.30 * am))
	# corner pixel studs
	for corner in [r.position, Vector2(r.end.x - g, r.position.y), Vector2(r.position.x, r.end.y - g), Vector2(r.end.x - g, r.end.y - g)]:
		ci.draw_rect(Rect2(corner.x, corner.y, g, g), with_a(border, 0.90 * am))

static func hash01(n: int, salt: int = 0) -> float:
	var v := (n * 374761393 + salt * 668265263) & 0x7fffffff
	v = (v ^ (v >> 13)) * 1274126177 & 0x7fffffff
	return float(v & 0xffff) / 65535.0

# ---------------------------------------------------------------- transform helpers

static func base_xform(ci: CanvasItem, env: Dictionary) -> void:
	var vs: float = float(env.get("vs", 1.0))
	ci.draw_set_transform(Vector2(env.get("off", Vector2.ZERO)), 0.0, Vector2(vs, vs))

static func local_xform(ci: CanvasItem, env: Dictionary, pos: Vector2, s: float) -> void:
	var vs: float = float(env.get("vs", 1.0))
	var off: Vector2 = Vector2(env.get("off", Vector2.ZERO))
	ci.draw_set_transform(off + pos * vs, 0.0, Vector2(vs * s, vs * s))

## Draw a Chinese glyph using the pack font (for banner / plaque lettering).
static func draw_glyph(ci: CanvasItem, env: Dictionary, text: String, pos: Vector2, size_px: int, col: Color, outline: Color, align: int = 1, ow: float = 3.0) -> void:
	var f: Font = env.get("font", ThemeDB.fallback_font)
	if f == null:
		f = ThemeDB.fallback_font
	var w := f.get_string_size(text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px).x
	var x := pos.x
	if align == 1:
		x -= w * 0.5
	elif align == 2:
		x -= w
	var oc := outline
	for d in [Vector2(-ow, 0), Vector2(ow, 0), Vector2(0, -ow), Vector2(0, ow), Vector2(-ow * 0.7, -ow * 0.7), Vector2(ow * 0.7, -ow * 0.7), Vector2(-ow * 0.7, ow * 0.7), Vector2(ow * 0.7, ow * 0.7)]:
		ci.draw_string(f, Vector2(x + d.x, pos.y + d.y), text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px, oc)
	ci.draw_string(f, Vector2(x + ow * 0.5, pos.y + ow * 0.8), text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px, Color(0.02, 0.02, 0.08, 0.6 * col.a))
	ci.draw_string(f, Vector2(x, pos.y), text, HORIZONTAL_ALIGNMENT_LEFT, -1, size_px, col)

# ---------------------------------------------------------------- sky / backdrop (pixel 16-bit)

static func _draw_pixel_cloud(ci: CanvasItem, cld: Dictionary, cx: float, cy: float, k: float, g: float, pal: Dictionary, clock: float) -> void:
	var a := float(cld["a"])
	var puffs: Array = cld["puffs"]
	var shade: Color = with_a(pal["cloudShade"], 0.96 * a)
	var body: Color = with_a(pal["cloud"], 0.96 * a)
	var rim: Color = with_a(pal["cloudRim"], 0.95 * a)
	var qx := pix_snap(cx, g * 2.0)
	var qy := pix_snap(cy, g * 2.0)
	for puff in puffs:
		var px := qx + pix_snap(float(puff["dx"]) * k, g)
		var py := qy + pix_snap(float(puff["dy"]) * k, g)
		var rx := maxf(g * 2.0, float(puff["rx"]) * k)
		var ry := maxf(g * 2.0, float(puff["ry"]) * k)
		px_blob(ci, px, py + g, rx, ry, shade, g)
	for puff in puffs:
		var px2 := qx + pix_snap(float(puff["dx"]) * k, g)
		var py2 := qy + pix_snap(float(puff["dy"]) * k, g)
		var rx2 := maxf(g * 2.0, float(puff["rx"]) * k)
		var ry2 := maxf(g * 2.0, float(puff["ry"]) * k)
		px_blob(ci, px2, py2, rx2, ry2 * 0.86, body, g)
	for puff in puffs:
		var px3 := qx + pix_snap(float(puff["dx"]) * k, g)
		var py3 := qy + pix_snap(float(puff["dy"]) * k, g)
		var rx3 := maxf(g * 2.0, float(puff["rx"]) * k)
		var ry3 := maxf(g * 2.0, float(puff["ry"]) * k)
		px_blob(ci, px3 - rx3 * 0.18, py3 - ry3 * 0.34, rx3 * 0.5, ry3 * 0.3, rim, g)
	if bool(cld.get("rim", false)):
		# pixel lightning-lit edge blocks
		for i in 3:
			var lx := qx + (hash01(int(cld["x"]) + i, 7) - 0.5) * float(cld["w"]) * 0.6 * k
			px_rect(ci, lx, qy - float(cld["h"]) * 0.3 * k, g * 2.0, g, with_a(pal["star"], 0.8 * a), g)
	var _clk := clock

static func draw_sky(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var k := vh / 1280.0
	var g := PIX * k
	var top: Color = pal["skyTop"]
	var mid: Color = pal["skyMid"]
	var low: Color = pal["skyBottom"]
	var glow: Color = pal["skyGlow"]
	# deep indigo -> ultramarine -> purple night with a fiery orange horizon band
	var bands := 16
	var sky_h := horizon + 44.0 * k
	var band_h := (sky_h + 60.0) / float(bands)
	for i in bands:
		var t := float(i) / float(bands - 1)
		var col: Color
		if t < 0.45:
			col = top.lerp(mid, t / 0.45)
		elif t < 0.82:
			col = mid.lerp(low, (t - 0.45) / 0.37)
		else:
			col = low.lerp(glow, (t - 0.82) / 0.18)
		var y0 := pix_floor(-60.0 + float(i) * band_h, g)
		px_rect(ci, -80.0, y0, VIEW_W + 160.0, band_h + g, col, g)
	# ordered dither strip at every band boundary (16-bit banding)
	for i in range(1, bands):
		if i % 4 != 0:
			continue
		var t2 := (float(i) - 0.5) / float(bands - 1)
		var c2: Color
		if t2 < 0.45:
			c2 = top.lerp(mid, t2 / 0.45)
		elif t2 < 0.82:
			c2 = mid.lerp(low, (t2 - 0.45) / 0.37)
		else:
			c2 = low.lerp(glow, (t2 - 0.82) / 0.18)
		var dy := pix_floor(-60.0 + float(i) * band_h - g * 2.0, g)
		dither_band(ci, Rect2(-80.0, dy, VIEW_W + 160.0, g * 4.0), with_a(c2, 0.55), g, i)
	# chunky pixel stars
	var stars: Array = env.get("stars", [])
	for s_item in stars:
		var sx := pix_floor(float(s_item["x"]), g * 2.0)
		var sy := pix_floor(float(s_item["yf"]) * vh - cam * 0.012 * (1.0 + float(s_item["r"]) * 0.4), g * 2.0)
		if sy < 2.0 or sy > horizon - 8.0 * k:
			continue
		var tw := 0.42 + 0.58 * (0.5 + 0.5 * sin(clock * float(s_item["sp"]) + float(s_item["ph"])))
		var base_col: Color = pal["star"] if bool(s_item["warm"]) else Color(0.86, 0.92, 1.0)
		var sz := g * (2.0 if float(s_item["r"]) > 1.4 else 1.0)
		ci.draw_rect(Rect2(sx, sy, sz, sz), with_a(base_col, tw))
		if bool(s_item["big"]):
			var c := Vector2(sx + sz * 0.5, sy + sz * 0.5)
			sparkle(ci, c, g * 3.0, with_a(base_col, tw * 0.9), 0.0)
	# huge pixel full moon with stepped halo, shade & craters
	var moon_c := Vector2(pix_snap(540.0, g * 2.0), pix_snap(horizon * 0.52 - cam * 0.02, g * 2.0))
	var mr := 64.0 * k
	for halo in 3:
		var hr := mr + float(halo + 1) * 14.0 * k
		px_blob(ci, moon_c.x, moon_c.y, hr, hr, with_a(pal["moon"], 0.06 + 0.03 * float(2 - halo)), g * 2.0)
	px_blob(ci, moon_c.x, moon_c.y, mr + g * 1.5, mr + g * 1.5, with_a(pal["outline"], 0.85), g)
	px_blob(ci, moon_c.x, moon_c.y, mr, mr, pal["moon"], g)
	# crescent shadow blocks (lower-right) + block craters
	px_blob(ci, moon_c.x + mr * 0.28, moon_c.y + mr * 0.30, mr * 0.82, mr * 0.82, Color("#E8C878"), g)
	px_blob(ci, moon_c.x + mr * 0.42, moon_c.y + mr * 0.44, mr * 0.66, mr * 0.66, pal["moon"], g)
	for crater in [[-0.36, -0.30, 0.15], [0.20, -0.42, 0.10], [-0.18, 0.24, 0.12], [0.44, 0.06, 0.09], [-0.52, 0.02, 0.07]]:
		var ccx := moon_c.x + float(crater[0]) * mr
		var ccy := moon_c.y + float(crater[1]) * mr
		px_blob(ci, ccx, ccy, float(crater[2]) * mr, float(crater[2]) * mr, Color("#E4C070"), g)
	sparkle(ci, moon_c + Vector2(mr * 0.7, -mr * 0.7), g * 5.0, with_a(Color(1, 1, 0.92), 0.95), 0.0)
	# tiny pixel bats crossing the moon (2-frame wing flap)
	for i in 4:
		var bx := fposmod(float(i) * 173.0 + clock * (12.0 + float(i) * 4.0) - cam * 0.04, VIEW_W + 100.0) - 50.0
		var by := horizon * (0.30 + 0.07 * float(i % 3)) + sin(clock * 2.2 + float(i)) * 6.0 * k - cam * 0.01
		var flap := g * (2.0 if sin(clock * 9.0 + float(i)) > 0.0 else 1.0)
		var bcol := Color("#0A0A2A")
		px_rect(ci, bx, by, g * 2.0, g, bcol, g)
		px_rect(ci, bx - g * 1.5, by - flap, g * 1.5, g, bcol, g)
		px_rect(ci, bx + g * 2.0, by - flap, g * 1.5, g, bcol, g)
	# drifting pixel clouds
	var clouds: Array = env.get("clouds", [])
	for cld in clouds:
		var cx := fposmod(float(cld["x"]) + clock * float(cld["sp"]) * k - cam * float(cld["par"]), VIEW_W + 420.0) - 210.0
		var cy := float(cld["yf"]) * vh - cam * 0.02
		_draw_pixel_cloud(ci, cld, cx, cy, k, g, pal, clock)
	# stepped pixel mountain ranges (3 parallax layers)
	var mountains: Array = env.get("mountains", [])
	var m_cols := [pal["mountainFar"], pal["mountainMid"], pal["mountainNear"]]
	var m_hi := [Color("#4A50B8"), Color("#3A3E9A"), Color("#2A2C78")]
	for li in mountains.size():
		var layer: Dictionary = mountains[li]
		var pts: PackedVector2Array = layer["pts"]
		var sway := sin(cam * float(layer["par"]) + float(layer["phase"])) * float(layer["sway"])
		var lift := float(layer["lift"])
		var base_y := horizon + 14.0 * k - lift + sin(clock * 0.25 + float(layer["phase"])) * 2.0
		var qpts: Array = []
		var sg := g * 2.0
		for p in pts:
			var qx := pix_floor(p.x + sway, sg)
			var qy := pix_floor(base_y + p.y, sg)
			if qpts.is_empty() or qpts[qpts.size() - 1] != Vector2(qx, qy):
				qpts.append(Vector2(qx, qy))
		# stepped silhouette polygon (horizontal run + vertical drop per segment)
		var poly_pts := PackedVector2Array()
		var bottom := pix_floor(horizon + 60.0 * k, sg)
		poly_pts.append(Vector2(-80.0, bottom))
		if qpts.size() > 0:
			poly_pts.append(Vector2(qpts[0].x, qpts[0].y))
			for j in range(1, qpts.size()):
				var a: Vector2 = qpts[j - 1]
				var b: Vector2 = qpts[j]
				poly_pts.append(Vector2(b.x, a.y))
				poly_pts.append(b)
			poly_pts.append(Vector2(qpts[qpts.size() - 1].x, bottom))
		poly_pts.append(Vector2(VIEW_W + 80.0, bottom))
		var mc: Color = m_cols[mini(li, 2)]
		_safe_poly(ci, poly_pts, mc, "mtn")
		# darker facets on alternate steps + bright stepped ridge blocks
		for j in range(1, qpts.size()):
			var a2: Vector2 = qpts[j - 1]
			var b2: Vector2 = qpts[j]
			var top_y := minf(a2.y, b2.y)
			var run := absf(b2.x - a2.x)
			if j % 2 == 0 and run > 0.0:
				px_rect(ci, minf(a2.x, b2.x), top_y, run, sg * 3.0, with_a(mc.darkened(0.25), 0.75), sg)
			if run > 0.0:
				px_rect(ci, minf(a2.x, b2.x), top_y, run, g, with_a(m_hi[mini(li, 2)], 0.85), sg)
			if li == 0 and top_y < horizon - 26.0 * k:
				px_rect(ci, minf(a2.x, b2.x) + run * 0.3, top_y, run * 0.42, g * 2.0, Color("#DCE4FF", 0.85), sg)
	# horizon fire glow bars (burning Changban)
	for i in 5:
		var gy := pix_floor(horizon - 10.0 * k + float(i) * 9.0 * k, g)
		px_rect(ci, 40.0 + sin(clock * 0.3 + float(i)) * 24.0, gy, 640.0, g * 2.0, with_a(glow, 0.07 + 0.03 * float(i)), g)
	px_rect(ci, 0.0, pix_floor(horizon - 2.0 * k, g), VIEW_W, g * 2.0, with_a(glow, 0.20), g)
	# drifting pixel embers / paper talismans (no sakura)
	for i in 18:
		var ex := fposmod(hash01(i, 21) * (VIEW_W + 160.0) + clock * (18.0 + 26.0 * hash01(i, 22)) - cam * 0.12, VIEW_W + 160.0) - 80.0
		var ey := fposmod(hash01(i, 23) * (horizon + 240.0) + clock * (30.0 + 34.0 * hash01(i, 24)), horizon + 240.0) - 40.0
		var sz2 := g * (1.0 + floorf(hash01(i, 25) * 2.0))
		if i % 5 == 0:
			# paper talisman (paper charm) block
			px_rect(ci, ex, ey, sz2 * 1.5, sz2 * 2.0, with_a(Color("#F4E4B8"), 0.85), g)
			px_rect(ci, ex + g * 0.25, ey + g * 0.25, sz2 * 0.5, sz2 * 0.5, Color("#C8202C", 0.9), g)
		else:
			var ecol: Color = Color("#FFC832") if i % 2 == 0 else Color("#FF7A1E")
			px_rect(ci, ex, ey, sz2, sz2, with_a(ecol, 0.8 + 0.2 * sin(clock * 5.0 + float(i))), g)
			if i % 4 == 0:
				px_rect(ci, ex - sz2, ey + sz2, sz2 * 3.0, sz2, with_a(ecol, 0.36), g)

# ---------------------------------------------------------------- pixel flames / smoke helpers

static func draw_pixel_fire(ci: CanvasItem, c: Vector2, h: float, clock: float, ph: float, g: float = PIX) -> void:
	var flick := 0.6 + 0.4 * sin(clock * 8.5 + ph)
	var sway := sin(clock * 5.2 + ph * 1.7) * 1.4
	var cols := ["#C8201C", "#FF6A1E", "#FFB424", "#FFF2A0"]
	var tmp := []
	tmp = [
		[-1.5, 0.0, 3.0, 0.34], [-1.0, 0.30, 2.0, 0.30], [-0.5 + sway * 0.5, 0.58, 1.0, 0.30],
		[-1.25, 0.02, 2.5, 0.20], [-0.75, 0.30, 1.5, 0.20], [-0.25 + sway, 0.58, 1.0, 0.24],
		[-0.75, 0.04, 1.5, 0.16], [-0.25 + sway * 0.6, 0.32, 1.0, 0.20],
		[-0.25, 0.08, 0.8, 0.22],
	]
	for i in tmp.size():
		var blk: Array = tmp[i]
		var bw := maxf(1.0, float(blk[2])) * g
		var bx := c.x + float(blk[0]) * h * 0.5 + pix_snap(sway * float(blk[1]) * h * 0.2, g)
		var by := c.y - float(blk[1]) * h - float(blk[3]) * h * (0.86 + 0.14 * flick)
		var bh := maxf(g, float(blk[3]) * h * (0.86 + 0.14 * flick) + g)
		px_rect(ci, bx, by, bw, bh, Color(str(cols[mini(3, int(float(i) * 4.0 / float(tmp.size())))])), g)
	# sparks rising as single blocks
	for k in 3:
		var t := fposmod(clock * (1.0 + 0.3 * float(k)) + ph + float(k) * 0.37, 1.0)
		var sx := c.x + sway * 10.0 + sin(clock * 7.0 + float(k) * 2.1 + ph) * h * 0.3
		var sy := c.y - h * (0.7 + t * 1.5)
		px_rect(ci, sx, sy, g, g, with_a(Color("#FFE066"), 0.9 * (1.0 - t)), g)

static func draw_pixel_smoke(ci: CanvasItem, c: Vector2, clock: float, ph: float, s: float, far: bool, g: float = PIX) -> void:
	var base_a := 0.50 if not far else 0.34
	for i in 4:
		var t := fposmod(clock * 0.22 + float(i) * 0.25 + ph, 1.0)
		var p := Vector2(c.x + pix_snap(sin(clock * 0.7 + float(i) * 1.3 + ph) * (10.0 + t * 34.0) * s, g), c.y - t * 120.0 * s)
		var r := (10.0 + t * 22.0) * s
		var a := base_a * (1.0 - t * 0.7)
		px_blob(ci, p.x, p.y, r + g, r + g, with_a(Color("#3A3470"), a * 0.7), g)
		px_blob(ci, p.x - r * 0.2, p.y - r * 0.2, r, r * 0.9, with_a(Color("#7A78B8"), a), g)

# ---------------------------------------------------------------- mid scenery (pixel Chinese citadel)

static func _draw_village_item(ci: CanvasItem, env: Dictionary, item: Dictionary, base_y: float, s: float, parallax_dx: float, clock: float, pal: Dictionary, far: bool) -> void:
	var kind := str(item["kind"])
	var g := (2.0 if far else 3.0) * s
	var x := pix_floor(fposmod(float(item["x"]) - parallax_dx, 960.0) - 110.0, g)
	var sc := float(item["s"]) * s
	var ph := float(item["ph"])
	var outline: Color = pal["outline"]
	var wall: Color = Color("#3A3E8E") if far else Color("#6A4A7A")
	var wall_hi: Color = Color("#5A5EC0") if far else Color("#9A6A8A")
	var wall_dark: Color = Color("#1E2268") if far else Color("#3A2454")
	var roof: Color = Color("#2A2E86") if far else Color("#3A2468")
	var roof_hi: Color = Color("#5A60C8") if far else Color("#7A4A9A")
	var roof_dark: Color = Color("#12143E") if far else Color("#1A1038")
	var win_col: Color = palette_win(pal)
	var gold: Color = pal["gold"]
	var qbase := pix_floor(base_y, g)
	var w := pix_floor(92.0 * sc, g)
	var h := pix_floor(46.0 * sc, g)
	match kind:
		"house":
			# wall body: dark outline, two-tone brick blocks
			px_rect(ci, x - w * 0.5 - g, qbase - h - g, w + g * 2.0, h + g, outline, g)
			px_rect(ci, x - w * 0.5, qbase - h, w, h, wall, g)
			px_rect(ci, x - w * 0.5, qbase - h, w * 0.55, g, wall_hi, g)
			px_rect(ci, x + w * 0.14, qbase - h, w * 0.36, h, wall_dark, g)
			# brick seams
			for r in 3:
				var by := pix_floor(qbase - h + float(r + 1) * h / 4.0, g)
				px_rect(ci, x - w * 0.5, by, w, g * 0.5, with_a(outline, 0.45), g)
			# stepped tiled roof with upturned eave tips
			var rw := w + 30.0 * sc
			px_rect(ci, x - rw * 0.5 - g, qbase - h - 6.0 * sc - g, rw + g * 2.0, g * 3.0 + g, outline, g)
			px_rect(ci, x - rw * 0.5, qbase - h - 6.0 * sc, rw, g * 3.0, roof_dark, g)
			px_rect(ci, x - rw * 0.42, qbase - h - 12.0 * sc, rw * 0.84, g * 3.0, roof, g)
			px_rect(ci, x - rw * 0.30, qbase - h - 20.0 * sc, rw * 0.60, g * 3.0, roof, g)
			px_rect(ci, x - rw * 0.18, qbase - h - 26.0 * sc, rw * 0.36, g * 2.0, roof_hi, g)
			px_rect(ci, x - rw * 0.50, qbase - h - 10.0 * sc, g * 2.0, g * 2.0, roof_hi, g)
			px_rect(ci, x + rw * 0.50 - g * 2.0, qbase - h - 10.0 * sc, g * 2.0, g * 2.0, roof_hi, g)
			px_rect(ci, x - g * 1.5, qbase - h - 30.0 * sc, g * 3.0, g * 2.0, gold, g)
			# glowing pixel windows (2x2 blocks)
			var win_lit := 0.72 + 0.28 * sin(clock * 3.0 + ph)
			for wx in [-0.32, 0.12]:
				var px0 := pix_floor(x + w * float(wx), g)
				var py0 := pix_floor(qbase - h * 0.76, g)
				px_rect(ci, px0 - g, py0 - g, g * 5.0, g * 6.0, outline, g)
				px_rect(ci, px0, py0, g * 3.0, g * 4.0, with_a(win_col, 0.95 * win_lit), g)
				px_rect(ci, px0 + g, py0 + g, g * 1.0, g * 2.0, Color("#FFF4C0"), g)
				px_rect(ci, px0 + g * 1.5, py0, g * 0.5, g * 4.0, outline, g)
			if bool(item.get("burn", false)):
				draw_pixel_fire(ci, Vector2(x + w * 0.1, qbase - h - 22.0 * sc), 30.0 * sc, clock, ph, g)
				draw_pixel_smoke(ci, Vector2(x + w * 0.1, qbase - h - 56.0 * sc), clock, ph, sc, far, g)
		"tower":
			# 箭楼 / 望楼: 3 stacked tiers with wider stepped eaves + lit slits + gold finial
			var w2 := pix_floor(34.0 * sc, g)
			var h2 := pix_floor(118.0 * sc, g)
			for tier in 3:
				var tw := pix_floor(w2 * (1.0 - 0.14 * float(tier)), g)
				var ty := pix_floor(qbase - h2 * (0.32 + 0.28 * float(tier)), g)
				px_rect(ci, x - tw * 0.5 - g, ty - g, tw + g * 2.0, g * 5.0 + g, outline, g)
				px_rect(ci, x - tw * 0.5, ty, tw, g * 5.0, wall, g)
				px_rect(ci, x - tw * 0.5, ty, tw * 0.5, g, wall_hi, g)
				px_rect(ci, x - tw * 0.5 - g * 3.0, ty - g * 3.0, tw + g * 6.0, g * 3.0, roof_dark, g)
				px_rect(ci, x - tw * 0.5 - g * 2.0, ty - g * 5.0, tw + g * 4.0, g * 2.0, roof, g)
				px_rect(ci, x - tw * 0.5 - g * 4.0, ty - g * 5.0, g * 2.0, g * 2.0, roof_hi, g)
				px_rect(ci, x + tw * 0.5 + g * 2.0, ty - g * 5.0, g * 2.0, g * 2.0, roof_hi, g)
				px_rect(ci, x - g, ty + g, g * 2.0, g * 3.0, with_a(win_col, 0.9), g)
			# spire + finial
			px_rect(ci, x - w2 * 0.36, qbase - h2 * 0.94, w2 * 0.72, g * 2.0, roof_dark, g)
			px_rect(ci, x - w2 * 0.24, qbase - h2 * 1.02, w2 * 0.48, g * 2.0, roof, g)
			px_rect(ci, x - w2 * 0.10, qbase - h2 * 1.10, w2 * 0.20, g * 2.0, roof_hi, g)
			px_rect(ci, x - g * 1.5, qbase - h2 * 1.24, g * 3.0, g * 3.0, gold, g)
			px_rect(ci, x - g * 1.5, qbase - h2 * 1.24 - g * 3.0, g * 3.0, g * 3.0, pal["cape"], g)
			if bool(item.get("burn", false)):
				draw_pixel_fire(ci, Vector2(x, qbase - h2 * 0.82), 20.0 * sc, clock, ph, g)
				draw_pixel_smoke(ci, Vector2(x, qbase - h2 * 1.06), clock, ph, sc, far, g)
		"banner":
			var pole_h := pix_floor(104.0 * sc, g)
			px_rect(ci, x - g * 1.5 - g, qbase - pole_h - g, g * 3.0 + g * 2.0, pole_h + g, outline, g)
			px_rect(ci, x - g * 1.5, qbase - pole_h, g * 3.0, pole_h, Color("#B07A2E"), g)
			px_rect(ci, x - g * 1.5, qbase - pole_h, g, pole_h, Color("#F0C060"), g)
			px_rect(ci, x - g * 3.5, qbase - pole_h - g * 3.0, g * 7.0, g * 3.0, outline, g)
			px_rect(ci, x - g * 2.5, qbase - pole_h - g * 2.0, g * 5.0, g * 2.0, gold, g)
			var wave := sin(clock * 2.6 + ph) * 2.0
			var fw := pix_floor(52.0 * sc, g)
			var fh := pix_floor(44.0 * sc, g)
			var fx0 := x + g * 2.0
			var fy0 := pix_floor(qbase - pole_h + g * 4.0, g)
			px_rect(ci, fx0 - g, fy0 - g, fw + g * 2.0, fh + g * 2.0, outline, g)
			var fcol: Color = Color("#C8202C") if not far else Color("#8A1A28")
			px_rect(ci, fx0, fy0, fw, fh, fcol, g)
			px_rect(ci, fx0, fy0, fw, g * 2.0, fcol.lightened(0.28), g)
			px_rect(ci, fx0 + g * 2.0, fy0 + g * 2.0, fw - g * 4.0, g * 2.0, gold, g)
			px_rect(ci, fx0 + fw - g * 2.0, fy0 + g * 4.0, g * 2.0, fh - g * 6.0, gold, g)
			# notched bottom edge + wave block
			px_rect(ci, fx0 + fw * 0.5 + wave * g * 0.5, fy0 + fh, fw * 0.5, g * 2.0, fcol, g)
			px_rect(ci, fx0 + fw - g * 4.0 + wave * g, fy0 + g * 4.0, g * 4.0, g * 6.0, outline, g)
			px_rect(ci, fx0 + fw - g * 3.0 + wave * g, fy0 + g * 5.0, g * 2.0, g * 4.0, fcol, g)
			var flag_ch := str(item.get("flag", ""))
			if not flag_ch.is_empty():
				draw_glyph(ci, env, flag_ch, Vector2(fx0 + fw * 0.5 + wave * g * 0.7, fy0 + fh * 0.78), int(maxf(12.0, fh * 0.68)), Color("#FFE45C"), outline, 1, maxf(1.5, g * 0.8))
		"tree":
			# pixel pine / battle-scarred tree
			var trunk := Color("#5A3A2E") if far else Color("#6A3A24")
			px_rect(ci, x - g * 3.0, qbase - g * 10.0, g * 6.0, g * 10.0, outline, g)
			px_rect(ci, x - g * 2.0, qbase - g * 9.0, g * 4.0, g * 9.0, trunk, g)
			px_rect(ci, x - g * 2.0, qbase - g * 9.0, g, g * 9.0, Color("#B07A4A"), g)
			var pine := Color("#14522E") if far else Color("#1E7A44")
			var pine_d := Color("#0C3220") if far else Color("#145232")
			var pine_h := Color("#3AC06A") if far else Color("#5AE08A")
			for tier in 4:
				var tw2 := pix_floor((58.0 - float(tier) * 12.0) * sc, g)
				var ty2 := pix_floor(qbase - g * 10.0 - float(tier) * 16.0 * sc, g)
				px_rect(ci, x - tw2 * 0.5 - g, ty2 - g * 4.0, tw2 + g * 2.0, g * 5.0, outline, g)
				px_rect(ci, x - tw2 * 0.5, ty2 - g * 3.0, tw2, g * 4.0, pine, g)
				px_rect(ci, x - tw2 * 0.5, ty2 - g * 3.0, tw2 * 0.5, g * 2.0, pine_h, g)
				px_rect(ci, x + tw2 * 0.15, ty2, tw2 * 0.35, g, pine_d, g)
			# embers glowing in the canopy
			for k in 3:
				var et := fposmod(clock * 0.5 + float(k) * 0.33 + ph, 1.0)
				px_rect(ci, x - g * 8.0 + float(k) * g * 8.0, qbase - g * 50.0 - et * g * 14.0, g, g, with_a(Color("#FFC832"), 0.9 * (1.0 - et)), g)
		"wall":
			# 城墙: crenellated rampart with brick bands
			var w3 := pix_floor(78.0 * sc, g)
			var h3 := pix_floor(30.0 * sc, g)
			px_rect(ci, x - w3 * 0.5 - g, qbase - h3 - g, w3 + g * 2.0, h3 + g, outline, g)
			px_rect(ci, x - w3 * 0.5, qbase - h3, w3, h3, wall, g)
			px_rect(ci, x + w3 * 0.1, qbase - h3, w3 * 0.4, h3, wall_dark, g)
			px_rect(ci, x - w3 * 0.5, qbase - h3 + g, w3, g, wall_hi, g)
			for c in 4:
				var mx := pix_floor(x - w3 * 0.5 + float(c) * w3 / 4.0, g)
				px_rect(ci, mx - g, qbase - h3 - g * 4.0 - g, w3 / 5.0 + g * 2.0, g * 4.0 + g, outline, g)
				px_rect(ci, mx, qbase - h3 - g * 4.0, w3 / 5.0, g * 4.0, wall, g)
				px_rect(ci, mx, qbase - h3 - g * 4.0, w3 / 5.0, g, wall_hi, g)
			for r in 2:
				px_rect(ci, x - w3 * 0.5, qbase - h3 * 0.5 + float(r) * g * 3.0, w3, g * 0.5, with_a(outline, 0.4), g)
		_:
			pass

static func palette_win(pal: Dictionary) -> Color:
	return pal.get("lantern", Color("#FFD24A"))

static func draw_mid_scenery(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var k := vh / 1280.0
	var g := PIX * k
	var decor: Dictionary = env.get("decor", {})
	var far_list: Array = decor.get("village_far", [])
	var near_list: Array = decor.get("village", [])
	for item in far_list:
		_draw_village_item(ci, env, item, horizon + 26.0 * k, 0.72 * k, cam * 0.16, clock, pal, true)
	# fire glow bands over the far village
	px_rect(ci, 40.0 + sin(clock * 0.3) * 30.0, pix_floor(horizon - 6.0 * k, g), 640.0, g * 12.0, with_a(pal["ember"], 0.10), g)
	px_rect(ci, 100.0 - sin(clock * 0.2) * 24.0, pix_floor(horizon + 2.0 * k, g), 520.0, g * 8.0, with_a(pal["fire"], 0.08), g)
	# horizon wall band (battlements silhouette)
	px_rect(ci, -60.0, pix_floor(horizon + 8.0 * k, g), VIEW_W + 120.0, g * 8.0, with_a(Color("#1A1E60"), 0.85), g)
	for i in 18:
		px_rect(ci, -40.0 + float(i) * 44.0 * k, pix_floor(horizon + 4.0 * k, g), g * 6.0, g * 4.0, with_a(Color("#1A1E60"), 0.85), g)
	for item in near_list:
		_draw_village_item(ci, env, item, horizon + 58.0 * k, 1.0 * k, cam * 0.36, clock, pal, false)
	px_rect(ci, -60.0, pix_floor(horizon + 42.0 * k, g), VIEW_W + 120.0, g * 4.0, with_a(Color("#12143E"), 0.7), g)
	# rising pixel embers over the burning citadel
	for i in 12:
		var t := fposmod(clock * (0.12 + 0.02 * float(i)) + float(i) * 0.317, 1.0)
		var ex := pix_floor(fposmod(float(i) * 173.0 - cam * 0.42 + sin(clock * 0.9 + float(i)) * 28.0, VIEW_W), g)
		var ey := pix_floor(horizon + 62.0 * k - t * 128.0 * k, g)
		var ec: Color = Color("#FFE066") if i % 2 == 0 else Color("#FF8A2E")
		px_rect(ci, ex, ey, g, g, with_a(ec, 0.95 * (1.0 - t)), g)

# ---------------------------------------------------------------- ground (perspective stone-slab road)

static func _road_color(pal: Dictionary, t: float) -> Color:
	var far_c: Color = pal["groundFar"]
	var near_c: Color = pal["ground"]
	var c := far_c.lerp(near_c, clampf(t, 0.0, 1.0))
	c = c.lerp(pal["groundHi"], (1.0 - clampf(t, 0.0, 1.0)) * 0.10)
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
	var g := PIX * (vh / 1280.0)
	# side terrain: dark jade-green army field bands with dithered steps
	var grass_far: Color = pal["grassFar"]
	var grass_near: Color = pal["grass"]
	for i in 8:
		var t0 := float(i) / 8.0
		var t1 := float(i + 1) / 8.0
		var y0 := horizon + (vh - horizon) * t0
		var y1 := horizon + (vh - horizon) * t1
		px_rect(ci, -60.0, y0, VIEW_W + 120.0, y1 - y0 + g, grass_far.lerp(grass_near, t0), g)
		if i < 7:
			# thin blended seam block (replaces a dense checker: ~700 fewer rects)
			px_rect(ci, -60.0, y1 - g, VIEW_W + 120.0, g * 2.0, with_a(grass_far.lerp(grass_near, t1), 0.5), g)
	# pixel grass tufts along the shoulders
	for i in 26:
		var tx := hash01(i, 41) * VIEW_W
		var tyy := horizon + (0.15 + 0.75 * hash01(i, 42)) * (vh - horizon)
		var tsz := g * (1.0 + floorf(hash01(i, 43) * 2.0))
		px_rect(ci, tx, tyy, tsz, g, with_a(Color("#3AA05A"), 0.7), g)
		px_rect(ci, tx + tsz, tyy - g, tsz, g, with_a(Color("#2A8050"), 0.7), g)
	# road strips (far -> near)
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
		_safe_poly(ci, PackedVector2Array([Vector2(lx0, y0r), Vector2(rx0, y0r), Vector2(rx1, y1r), Vector2(lx1, y1r)]), col, "road")
		prev_ly = ly
	# stone-slab checker in world space (hard 16-bit tiles + highlight lip)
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
			var base := _road_color(pal, (la2 - horizon) / maxf(1.0, vh - horizon))
			var tint: Color
			if tone < 0.30:
				tint = base.lerp(pal["stone"], 0.42)
			elif tone < 0.60:
				tint = base.lerp(pal["stoneDark"], 0.48)
			elif tone < 0.80:
				tint = base.lerp(pal["groundHi"], 0.26)
			else:
				tint = base.lerp(Color("#C8783A"), 0.14)
			var p00 := Vector2(project_x(xa + 3.0, la2, vh), perspective_y(la2, vh))
			var p10 := Vector2(project_x(xb - 3.0, la2, vh), perspective_y(la2, vh))
			var p11 := Vector2(project_x(xb - 3.0, lb2, vh), perspective_y(lb2, vh))
			var p01 := Vector2(project_x(xa + 3.0, lb2, vh), perspective_y(lb2, vh))
			_safe_poly(ci, PackedVector2Array([p00, p10, p11, p01]), tint, "tile")
			# top highlight lip + bottom shadow lip (pixel bevel)
			var p00i := Vector2(project_x(xa + 9.0, la2 + 8.0, vh), perspective_y(la2 + 8.0, vh))
			var p10i := Vector2(project_x(xb - 9.0, la2 + 8.0, vh), perspective_y(la2 + 8.0, vh))
			_safe_poly(ci, PackedVector2Array([p00, p10, p10i, p00i]), with_a(Color("#B8C4FF"), 0.24), "lip")
			var p_hi0 := Vector2(project_x(xa + 10.0, la2 + 60.0, vh), perspective_y(la2 + 60.0, vh))
			var p_hi1 := Vector2(project_x(xb - 10.0, la2 + 60.0, vh), perspective_y(la2 + 60.0, vh))
			if p_hi0.y < lb2:
				_safe_poly(ci, PackedVector2Array([p_hi0, p_hi1, p11, p01]), with_a(outline, 0.18), "tile_sh")
	# road shoulder: dark outline + alternating pixel kerb stones
	var left_edge := PackedVector2Array()
	var right_edge := PackedVector2Array()
	for i in range(0, 25):
		var ly2 := horizon + (vh * 1.25 - horizon) * float(i) / 24.0
		left_edge.append(Vector2(project_x(margin, ly2, vh), perspective_y(ly2, vh)))
		right_edge.append(Vector2(project_x(lane - margin, ly2, vh), perspective_y(ly2, vh)))
	for edge in [left_edge, right_edge]:
		ci.draw_polyline(edge, outline, 10.0, false)
	for i in range(0, left_edge.size() - 2, 2):
		var a: Vector2 = left_edge[i]
		var b: Vector2 = left_edge[i + 2]
		var seg_len := maxf(1.0, b.y - a.y)
		var py := (a.y + b.y) * 0.5
		var px := (a.x + b.x) * 0.5
		var k_col: Color = pal["stone"] if (i / 2) % 2 == 0 else pal["stoneDark"]
		var kw := maxf(2.0, g * 0.5)
		px_rect(ci, px - g * 1.5, py - seg_len * 0.3, g * 3.0, maxf(g, seg_len * 0.6), k_col, kw)
		px_rect(ci, px - g * 1.5, py - seg_len * 0.3, g, maxf(g, seg_len * 0.6), with_a(Color("#B8C4FF"), 0.5), kw)
		var rx := VIEW_W - px
		px_rect(ci, rx - g * 1.5, py - seg_len * 0.3, g * 3.0, maxf(g, seg_len * 0.6), k_col, kw)
	# transverse slab seams (dark groove + light lip) in world space
	for i in 16:
		var wy_s := first_wy + float(i) * seam_step
		var ly_s := linear_y_of(wy_s, cam, vh)
		if ly_s < horizon + 4.0 or ly_s > vh + 120.0:
			continue
		var sy_s := perspective_y(ly_s, vh)
		var lx := project_x(margin, ly_s, vh)
		var rx := project_x(lane - margin, ly_s, vh)
		var near_t := clampf((ly_s - horizon) / maxf(1.0, vh - horizon), 0.0, 1.4)
		ci.draw_line(Vector2(lx, sy_s), Vector2(rx, sy_s), with_a(outline, 0.62 + 0.18 * near_t), 2.6 + near_t * 1.8, false)
		ci.draw_line(Vector2(lx, sy_s + 3.2), Vector2(rx, sy_s + 3.2), with_a(Color("#A8B4F0"), 0.38 + 0.2 * near_t), 1.2 + near_t * 0.5, false)
	# longitudinal joints converging to the vanishing point
	var col_fracs := [0.16, 0.33, 0.5, 0.67, 0.84]
	for frac in col_fracs:
		var wx := margin + (lane - margin * 2.0) * float(frac)
		var seam := PackedVector2Array()
		var seam_hi := PackedVector2Array()
		for i in range(0, 13):
			var ly3 := horizon + (vh * 1.25 - horizon) * float(i) / 12.0
			var p := Vector2(project_x(wx, ly3, vh), perspective_y(ly3, vh))
			seam.append(p)
			seam_hi.append(p + Vector2(2.0, 0.0))
		ci.draw_polyline(seam, with_a(outline, 0.5), 3.2, false)
		ci.draw_polyline(seam_hi, with_a(Color("#9AA8F0"), 0.42), 1.3, false)
	# warm torch light pools / pixel glints
	for rut in decor.get("ruts", []):
		var wy_ru := float(rut["wy"])
		var pts_r := PackedVector2Array()
		for j in range(0, 7):
			var wy2 := wy_ru + float(j) / 6.0 * float(rut["len"])
			var ly_r2 := linear_y_of(wy2, cam, vh)
			if ly_r2 < horizon + 6.0 or ly_r2 > vh + 60.0:
				continue
			var bend := sin(float(j) * 0.9) * float(rut["bend"])
			pts_r.append(Vector2(project_x(float(rut["x"]) + bend, ly_r2, vh), perspective_y(ly_r2, vh)))
		if pts_r.size() >= 2:
			ci.draw_polyline(pts_r, with_a(Color("#FF8A2E"), 0.12), 8.0, false)
	# cracks as dark stepped strokes
	for crack in decor.get("cracks", []):
		var wy_k := float(crack["wy"])
		var ly_k := linear_y_of(wy_k, cam, vh)
		if ly_k < horizon + 18.0 or ly_k > vh + 20.0:
			continue
		var sc_k := depth_scale_at(ly_k, vh)
		var sy_k := perspective_y(ly_k, vh)
		var sx_k := project_x(float(crack["x"]), ly_k, vh)
		var hw_k := float(crack["len"]) * 0.5 * sc_k
		var pts_c := PackedVector2Array([
			Vector2(sx_k - hw_k, sy_k + 1.5 * sc_k),
			Vector2(sx_k - hw_k * 0.3, sy_k - 2.5 * sc_k + float(crack["bend"]) * 0.2 * sc_k),
			Vector2(sx_k + hw_k * 0.25, sy_k + 1.0 * sc_k + float(crack["bend"]) * 0.25 * sc_k),
			Vector2(sx_k + hw_k, sy_k - 1.5 * sc_k),
		])
		ci.draw_polyline(pts_c, with_a(outline, float(crack["a"]) * 0.85), maxf(2.0, float(crack["w"]) * sc_k), false)
	var _clock := clock
	# light pools under torches (stepped pixel blobs)
	var splashes: Array = env.get("splashes", [])
	for si in splashes.size():
		var splash: Dictionary = splashes[si]
		var ly_p := linear_y_of(float(splash["y"]), cam, vh)
		if ly_p < horizon + 10.0 or ly_p > vh + 40.0:
			continue
		var sc_p := depth_scale_at(ly_p, vh)
		var sy_p := perspective_y(ly_p, vh)
		var sx_p := project_x(float(splash["x"]), ly_p, vh)
		var pcol: Color = pal["ember"] if si % 3 == 0 else Color("#FFC832")
		px_blob(ci, sx_p, sy_p, float(splash["rx"]) * 0.5 * sc_p, float(splash["ry"]) * 0.5 * sc_p, with_a(pcol, float(splash["dark"]) * 0.30), maxf(2.0, g * 0.5))
	# drifting pixel dust / ember motes
	var dust: Array = decor.get("dust", [])
	for d in dust:
		var dy := horizon + 30.0 + (float(d["yf"]) * 0.72) * (vh - horizon)
		var dx := fposmod(float(d["x"]) + clock * float(d["sp"]) - cam * 0.6 * (0.4 + float(d["yf"])), VIEW_W + 300.0) - 150.0
		var dk := g * (1.0 + floorf(float(d["yf"]) * 2.0))
		px_rect(ci, dx, dy, dk, dk, with_a(Color("#FFB45A"), float(d["a"]) * 1.6), g)
	# roadside props (far -> near)
	var props: Array = decor.get("roadside", [])
	for item in props:
		var ly_d := linear_y_of(float(item["wy"]), cam, vh)
		if ly_d < horizon + 16.0 or ly_d > vh + 90.0:
			continue
		_draw_roadside(ci, env, item, ly_d, clock, cam)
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
	var sx := pix_floor(project_x(float(item["x"]), ly, vh), PIX)
	var sy := pix_floor(perspective_y(ly, vh), PIX)
	var sc := depth_scale_at(ly, vh) * float(item.get("s", 1.0))
	var ph := float(item["ph"])
	var g := maxf(2.0, PIX * sc * 0.75)
	var outline: Color = pal["outline"]
	var flick := 0.72 + 0.28 * sin(clock * 9.0 + ph)
	# stepped warm light pool
	px_blob(ci, sx, sy, 90.0 * sc, 26.0 * sc, with_a(pal["ember"], 0.14 * flick), g * 2.0)
	px_blob(ci, sx, sy, 54.0 * sc, 16.0 * sc, with_a(Color("#FFC832"), 0.20 * flick), g * 2.0)
	px_blob(ci, sx, sy, 26.0 * sc, 8.0 * sc, with_a(pal["lantern"], 0.30 * flick), g * 2.0)
	# stone/wood brazier post: dark outline + wood columns + iron bands
	var post_h := 58.0 * sc
	px_rect(ci, sx - g * 3.0, sy - post_h - g, g * 6.0, post_h + g, outline, g)
	px_rect(ci, sx - g * 2.0, sy - post_h, g * 4.0, post_h, pal["wood"], g)
	px_rect(ci, sx - g * 2.0, sy - post_h, g, post_h, pal["woodHi"], g)
	px_rect(ci, sx + g, sy - post_h, g, post_h, pal["woodDark"], g)
	px_rect(ci, sx - g * 3.0, sy - post_h * 0.62, g * 6.0, g, pal["gold"], g)
	px_rect(ci, sx - g * 2.0, sy - g * 3.0, g * 4.0, g * 3.0, outline, g)
	px_rect(ci, sx - g, sy - g * 0.5, g * 2.0, g * 1.5, pal["stone"], g)
	# iron fire bowl + pixel flame
	var bowl_y := sy - post_h - g * 3.0
	px_rect(ci, sx - g * 6.0 - g, bowl_y - g * 3.0 - g, g * 12.0 + g * 2.0, g * 5.0 + g, outline, g)
	px_rect(ci, sx - g * 6.0, bowl_y - g * 2.0, g * 12.0, g * 4.0, Color("#3A2A5A"), g)
	px_rect(ci, sx - g * 4.0, bowl_y - g * 2.0, g * 8.0, g, Color("#6A5A9A"), g)
	px_rect(ci, sx - g * 7.0, bowl_y - g * 5.0, g * 14.0, g * 2.0, outline, g)
	px_rect(ci, sx - g * 6.0, bowl_y - g * 4.0, g * 12.0, g, pal["gold"], g)
	draw_pixel_fire(ci, Vector2(sx, bowl_y - g * 1.0), 34.0 * sc, clock, ph, g)
	# glow blocks + tassel
	px_rect(ci, sx - g * 10.0, bowl_y - g * 8.0, g * 20.0, g, with_a(pal["lantern"], 0.22 * flick), g)
	px_rect(ci, sx - g * 7.0, sy - post_h - g * 1.0, g * 2.0, g * 3.0, pal["cape"], g)

static func _draw_roadside(ci: CanvasItem, env: Dictionary, item: Dictionary, ly: float, clock: float, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var kind := str(item["kind"])
	if kind == "torch":
		return
	var g := maxf(2.0, PIX * depth_scale_at(ly, vh) * float(item.get("s", 1.0)) * 0.75)
	var sx := pix_floor(project_x(float(item["x"]), ly, vh), g)
	var sy := pix_floor(perspective_y(ly, vh), g)
	var sc := depth_scale_at(ly, vh) * float(item.get("s", 1.0))
	var ph := float(item["ph"])
	var outline: Color = pal["outline"]
	var gold: Color = pal["gold"]
	# blocky ground shadow
	px_blob(ci, sx, sy, 24.0 * sc, 7.0 * sc, with_a(pal["shadow"], 0.45), g)
	match kind:
		"banner":
			var pole_h := pix_floor(96.0 * sc, g)
			px_rect(ci, sx - g * 2.5, sy - pole_h - g, g * 5.0, pole_h + g, outline, g)
			px_rect(ci, sx - g * 1.5, sy - pole_h, g * 3.0, pole_h, pal["wood"], g)
			px_rect(ci, sx - g * 1.5, sy - pole_h, g, pole_h, pal["woodHi"], g)
			px_rect(ci, sx - g * 4.0, sy - pole_h - g * 4.0, g * 8.0, g * 4.0, outline, g)
			px_rect(ci, sx - g * 3.0, sy - pole_h - g * 3.0, g * 6.0, g * 2.0, gold, g)
			# flag cloth with blocky blocks + notch, red / navy by side
			var wave := sin(clock * 2.8 + ph) * g * 0.6
			var fw := pix_floor(46.0 * sc, g)
			var fh := pix_floor(46.0 * sc, g)
			var fx0 := sx + g * 2.0
			var fy0 := pix_floor(sy - pole_h + g * 3.0, g)
			px_rect(ci, fx0 - g, fy0 - g, fw + g * 2.0, fh + g * 2.0, outline, g)
			var fcol: Color = Color("#C8202C") if float(item["side"]) > 0 else Color("#2438B0")
			px_rect(ci, fx0, fy0, fw, fh, fcol, g)
			px_rect(ci, fx0, fy0, fw, g * 2.0, fcol.lightened(0.30), g)
			px_rect(ci, fx0, fy0 + fh - g * 2.0, fw, g * 2.0, fcol.darkened(0.30), g)
			px_rect(ci, fx0, fy0, g * 2.0, fh, gold, g)
			px_rect(ci, fx0 + fw * 0.5 + wave, fy0 + fh, fw * 0.5, g * 2.0, fcol, g)
			px_rect(ci, fx0 + fw - g * 4.0 + wave * 2.0, fy0 + g * 4.0, g * 4.0, g * 6.0, outline, g)
			px_rect(ci, fx0 + fw - g * 3.0 + wave * 2.0, fy0 + g * 5.0, g * 2.0, g * 4.0, fcol, g)
			var flag_ch := str(item.get("flag", ""))
			if not flag_ch.is_empty():
				draw_glyph(ci, env, flag_ch, Vector2(fx0 + fw * 0.5 + wave, fy0 + fh * 0.80), int(maxf(14.0, fh * 0.72)), Color("#FFE45C"), outline, 1, maxf(1.5, g * 0.8))
		"barricade":
			# 拒马: crossed timber stakes with white tips + red crossbar
			for k in 3:
				var ox := (float(k) - 1.0) * 15.0 * sc
				px_line(ci, Vector2(sx + ox - 16.0 * sc, sy), Vector2(sx + ox + 16.0 * sc, sy - 36.0 * sc), outline, 4.0, g)
				px_line(ci, Vector2(sx + ox - 16.0 * sc, sy), Vector2(sx + ox + 16.0 * sc, sy - 36.0 * sc), pal["woodHi"] if k % 2 == 0 else pal["wood"], 2.0, g)
				px_line(ci, Vector2(sx + ox + 16.0 * sc, sy), Vector2(sx + ox - 16.0 * sc, sy - 36.0 * sc), outline, 4.0, g)
				px_line(ci, Vector2(sx + ox + 16.0 * sc, sy), Vector2(sx + ox - 16.0 * sc, sy - 36.0 * sc), pal["wood"], 2.0, g)
				px_rect(ci, sx + ox + 13.0 * sc, sy - 40.0 * sc, g * 2.0, g * 2.0, Color("#F4E8C8"), g)
			px_rect(ci, sx - 30.0 * sc, sy - 20.0 * sc, 60.0 * sc, g * 3.0, outline, g)
			px_rect(ci, sx - 28.0 * sc, sy - 18.0 * sc, 56.0 * sc, g, Color("#C8202C"), g)
		"tree":
			# pixel pine with ember glow
			var trunk := Color("#6A3A24")
			px_rect(ci, sx - g * 4.0, sy - g * 12.0, g * 8.0, g * 12.0, outline, g)
			px_rect(ci, sx - g * 2.5, sy - g * 11.0, g * 5.0, g * 11.0, trunk, g)
			px_rect(ci, sx - g * 2.5, sy - g * 11.0, g, g * 11.0, Color("#B07A4A"), g)
			var pine := Color("#1E7A44")
			var pine_d := Color("#124E30")
			var pine_h := Color("#4CD278")
			for tier in 4:
				var tw := pix_floor((66.0 - float(tier) * 14.0) * sc, g)
				var ty := pix_floor(sy - g * 12.0 - float(tier) * 20.0 * sc, g)
				px_rect(ci, sx - tw * 0.5 - g, ty - g * 6.0, tw + g * 2.0, g * 7.0, outline, g)
				px_rect(ci, sx - tw * 0.5, ty - g * 4.5, tw, g * 5.0, pine, g)
				px_rect(ci, sx - tw * 0.5, ty - g * 4.5, tw * 0.5, g * 2.5, pine_h, g)
				px_rect(ci, sx + tw * 0.12, ty - g * 1.0, tw * 0.38, g * 1.5, pine_d, g)
		"rock":
			px_blob(ci, sx, sy - g * 3.0, 26.0 * sc, 14.0 * sc, outline, g)
			px_blob(ci, sx, sy - g * 3.0, 22.0 * sc, 11.0 * sc, pal["stone"], g)
			px_blob(ci, sx - 6.0 * sc, sy - g * 6.0, 12.0 * sc, 5.0 * sc, Color("#8A94D8"), g)
			px_blob(ci, sx + 6.0 * sc, sy - g * 1.0, 11.0 * sc, 4.0 * sc, pal["stoneDark"], g)
		_:
			pass
	var _cam := cam

static func draw_bridge(ci: CanvasItem, env: Dictionary, cam: float, bridge_start: float, lane: float, margin: float) -> Vector2:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var horizon := horizon_y(vh)
	var g := PIX * (vh / 1280.0)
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
	var plank_h := 56.0
	var first_plank := floorf((cam - 40.0) / plank_h) * plank_h
	var drawn_any := false
	var outline: Color = pal["outline"]
	# wooden deck planks: alternating timber strips, dark seams, highlight lip, gold studs
	for i in 26:
		var wy0 := first_plank + float(i) * plank_h
		var wy1 := wy0 + plank_h
		if wy1 < top_wy or wy0 > bottom_wy:
			continue
		var c0 := clampf(wy0, top_wy, bottom_wy)
		var c1 := clampf(wy1, top_wy, bottom_wy)
		var ly_a := linear_y_of(c1, cam, vh)
		var ly_b := linear_y_of(c0, cam, vh)
		if ly_b < horizon + 2.0 or ly_a > vh + 140.0:
			continue
		var la := maxf(ly_a, horizon + 1.0)
		var lb := minf(ly_b, vh + 150.0)
		if lb <= la:
			continue
		var ya := pix_floor(perspective_y(la, vh), g)
		var yb := pix_floor(perspective_y(lb, vh), g)
		var scl := depth_scale_at((la + lb) * 0.5, vh)
		var lxa := pix_floor(cx - half * pow(scl, 0.85), g)
		var rxa := pix_floor(cx + half * pow(scl, 0.85), g)
		var plank_i := int(floorf(wy0 / plank_h))
		var alt := hash01(plank_i, 3)
		var base: Color = pal["wood"].lerp(pal["woodDark"], 0.15 + alt * 0.35)
		ci.draw_rect(Rect2(lxa, ya, rxa - lxa, maxf(g, yb - ya)), base)
		# bright top lip + dark bottom seam
		px_rect(ci, lxa, ya, rxa - lxa, g, with_a(pal["woodHi"], 0.9), g)
		var seam_h := maxf(g, (yb - ya) * 0.16)
		ci.draw_rect(Rect2(lxa, yb - seam_h, rxa - lxa, seam_h), outline)
		# grain blocks
		var grain_y := pix_floor(ya + (yb - ya) * 0.5, g)
		px_rect(ci, lxa + g * 5.0, grain_y, (rxa - lxa) * 0.24, g, with_a(pal["woodDark"], 0.55), g)
		px_rect(ci, lxa + (rxa - lxa) * 0.58, grain_y, (rxa - lxa) * 0.18, g, with_a(pal["woodDeep"], 0.55) if pal.has("woodDeep") else with_a(pal["woodDark"], 0.55), g)
		# gold studs at both ends
		var sr := maxf(g, 3.2 * scl)
		px_rect(ci, lxa + g * 2.0, grain_y - sr * 0.5, sr, sr, pal["gold"], g)
		px_rect(ci, rxa - g * 2.0 - sr, grain_y - sr * 0.5, sr, sr, pal["gold"], g)
		drawn_any = true
	# side beams + red railings + gold-capped posts + pixel lanterns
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
			var sy_p := pix_floor(perspective_y(ly_p, vh), g)
			var sc := depth_scale_at(ly_p, vh)
			var px := pix_floor(project_x(cx + side * half, ly_p, vh), g)
			var post_h := pix_floor(62.0 * sc, g)
			var post_w := maxf(g * 3.0, pix_floor(12.0 * sc, g))
			px_rect(ci, px - post_w * 0.5 - g, sy_p - post_h - g, post_w + g * 2.0, post_h + g, outline, g)
			px_rect(ci, px - post_w * 0.5, sy_p - post_h, post_w, post_h, pal["bridgeRed"], g)
			px_rect(ci, px - post_w * 0.5, sy_p - post_h, post_w * 0.34, post_h, pal["bridgeRed"].lightened(0.32), g)
			px_rect(ci, px + post_w * 0.16, sy_p - post_h, post_w * 0.3, post_h, pal["bridgeRed"].darkened(0.35), g)
			var cap := post_w * 0.9
			px_rect(ci, px - cap * 0.5 - g, sy_p - post_h - cap - g, cap + g * 2.0, cap + g, outline, g)
			px_rect(ci, px - cap * 0.5, sy_p - post_h - cap, cap, cap, pal["gold"], g)
			px_rect(ci, px - cap * 0.5, sy_p - post_h - cap, cap * 0.5, cap * 0.5, Color("#FFF4B0"), g)
			var top_pt := Vector2(px, pix_floor(sy_p - post_h + 8.0 * sc, g))
			if have_prev:
				px_line(ci, prev_top, top_pt, outline, 4.0, g)
				px_line(ci, prev_top, top_pt, pal["bridgeRed"], 2.5, g)
				px_line(ci, prev_top + Vector2(0.0, -g), top_pt + Vector2(0.0, -g), pal["bridgeRed"].lightened(0.32), 1.0, g)
				# lower rope rail (gold/rope blocks)
				px_line(ci, prev_top + Vector2(0.0, 18.0 * sc), top_pt + Vector2(0.0, 18.0 * sc), outline, 2.4, g)
				px_line(ci, prev_top + Vector2(0.0, 18.0 * sc), top_pt + Vector2(0.0, 18.0 * sc), pal["gold"].darkened(0.2), 1.2, g)
			prev_top = top_pt
			have_prev = true
			if i % 3 == 0:
				var lc := Vector2(px, pix_floor(sy_p - post_h - 26.0 * sc, g))
				var flick := 0.7 + 0.3 * sin(clock * 9.0 + wy_p * 0.05 + side)
				px_blob(ci, lc.x, lc.y, 30.0 * sc, 30.0 * sc, with_a(pal["ember"], 0.16 * flick), g * 2.0)
				px_rect(ci, lc.x - g * 5.0 - g, lc.y - g * 6.0 - g, g * 10.0 + g * 2.0, g * 12.0 + g * 2.0, outline, g)
				px_rect(ci, lc.x - g * 5.0, lc.y - g * 6.0, g * 10.0, g * 12.0, Color("#C8202C"), g)
				px_rect(ci, lc.x - g * 4.0, lc.y - g * 5.0, g * 8.0, g * 10.0, Color("#FFC832"), g)
				px_rect(ci, lc.x - g * 2.0, lc.y - g * 3.0, g * 4.0, g * 6.0, Color("#FFF8D0"), g)
				px_rect(ci, lc.x - g * 6.0, lc.y - g * 7.0, g * 12.0, g * 2.0, outline, g)
				px_rect(ci, lc.x - g * 5.0, lc.y - g * 6.5, g * 10.0, g, pal["gold"], g)
				px_rect(ci, lc.x - g, lc.y + g * 6.0, g * 2.0, g * 5.0, Color("#C8202C"), g)
		# continuous side beam (stepped red rail)
		var beam := PackedVector2Array()
		for i in range(0, 17):
			var ly_b2 := horizon + 6.0 + (vh * 1.1 - horizon) * float(i) / 16.0
			if ly_b2 < linear_y_of(bottom_wy, cam, vh) or ly_b2 > linear_y_of(top_wy, cam, vh):
				continue
			beam.append(Vector2(pix_floor(project_x(cx + side * half, ly_b2, vh), g), pix_floor(perspective_y(ly_b2, vh) + 7.0, g)))
		for i in range(1, beam.size()):
			px_line(ci, beam[i - 1], beam[i], outline, 3.6, g)
		for i in range(1, beam.size()):
			px_line(ci, beam[i - 1], beam[i], pal["bridgeRed"], 2.0, g)
	# warm lantern glow bars over the deck
	var mid_ly := clampf((linear_y_of(top_wy + 240.0, cam, vh) + linear_y_of(top_wy + 600.0, cam, vh)) * 0.5, horizon + 10.0, vh)
	var mid_y := perspective_y(mid_ly, vh)
	for i in 3:
		px_rect(ci, 180.0 + float(i) * 90.0 + sin(clock * 0.4 + float(i) * 1.3) * 60.0, pix_floor(mid_y - float(i) * 12.0, g), g * 20.0, g * 2.0, with_a(pal["ember"], 0.10), g)
	if not drawn_any:
		return Vector2(-1.0, -1.0)
	var lp := project(cx, top_wy + 760.0, cam, vh)
	return Vector2(lp.x, lp.y)

# ---------------------------------------------------------------- foreground + atmosphere + CRT

static func draw_foreground(ci: CanvasItem, env: Dictionary, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var reeds: Array = env.get("decor", {}).get("reeds", [])
	var g := PIX * (vh / 1280.0) * 1.2
	var dark: Color = Color("#0A1A2A")
	var mid: Color = Color("#12402E")
	var hi: Color = Color("#1E7A44")
	# pixel reeds / cattails along the bottom corners (block stacks, sway by 1 block)
	for reed in reeds:
		var rx := pix_floor(fposmod(float(reed["x"]) + sin(clock * 0.8 + float(reed["ph"])) * 4.0, VIEW_W + 80.0) - 40.0, g)
		var h := pix_floor(float(reed["h"]) * (vh / 1280.0) * 1.2, g)
		var base_y := vh + g * 2.0
		var sway := pix_floor(sin(clock * 1.9 + float(reed["ph"])) * 12.0, g)
		var lean := pix_floor(float(reed["lean"]), g)
		var cols := maxi(2, int(round(h / g / 5.0)))
		for c in cols:
			var t := float(c) / float(maxi(1, cols - 1))
			var bx := rx + lean * t + sway * t
			var by := base_y - h * (t + 1.0 / float(cols))
			var col: Color = dark if t < 0.4 else (mid if t < 0.75 else hi)
			var bw := g * (3.0 if t < 0.5 else 2.0)
			px_rect(ci, bx, by, bw, h / float(cols) + g, col, g)
		# cattail head block on every 3rd reed
		if int(fposmod(float(reed["ph"]) * 10.0, 3.0)) == 0:
			px_rect(ci, rx + lean + sway - g, base_y - h - g * 4.0, g * 3.0, g * 5.0, Color("#5A2A1C"), g)
			px_rect(ci, rx + lean + sway, base_y - h - g * 4.0, g, g * 5.0, Color("#8A4A2C"), g)
	# drifting pixel embers + paper talismans along the bottom strip
	for i in 12:
		var px := pix_floor(fposmod(hash01(i, 71) * (VIEW_W + 200.0) + clock * (26.0 + 20.0 * hash01(i, 72)), VIEW_W + 200.0) - 100.0, g)
		var py := pix_floor(vh - 30.0 - hash01(i, 73) * 110.0 + sin(clock * 1.7 + float(i)) * 12.0, g)
		if i % 4 == 0:
			px_rect(ci, px, py, g * 2.0, g * 3.0, with_a(Color("#F4E4B8"), 0.8), g)
			px_rect(ci, px + g * 0.5, py + g, g, g, Color("#C8202C", 0.9), g)
		else:
			var pcol: Color = Color("#FFC832") if i % 2 == 0 else Color("#FF6A1E")
			px_rect(ci, px, py, g * 2.0, g * 2.0, with_a(pcol, 0.85), g)
	var _cam := cam

static func draw_atmosphere(ci: CanvasItem, env: Dictionary, fx: Dictionary) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var clock: float = float(env["clock"])
	var hit := float(fx.get("hit_flash", 0.0))
	var hp_ratio := float(fx.get("hp_ratio", 1.0))
	var boss := bool(fx.get("boss_active", false))
	var phase := int(fx.get("boss_phase", 0))
	var g := PIX * (vh / 1280.0) * 2.0
	# stepped corner vignette (arcade cabinet bezel shadow)
	for i in 5:
		var a := 0.05 + 0.025 * float(5 - i)
		var w := g * float(i + 1)
		px_rect(ci, 0.0, 0.0, VIEW_W, w, Color(0.02, 0.02, 0.08, a), g)
		px_rect(ci, 0.0, vh - w, VIEW_W, w, Color(0.02, 0.02, 0.08, a), g)
		px_rect(ci, 0.0, 0.0, w, vh, Color(0.02, 0.02, 0.08, a), g)
		px_rect(ci, VIEW_W - w, 0.0, w, vh, Color(0.02, 0.02, 0.08, a), g)
	# low-health red pixel edge bars pulsing
	if hp_ratio < 0.32 and hp_ratio > 0.0:
		var pulse := 0.5 + 0.5 * sin(clock * 6.0)
		var a2 := (0.32 - hp_ratio) / 0.32 * (0.20 + 0.14 * pulse)
		var bw := g * 4.0
		px_rect(ci, 0.0, 0.0, VIEW_W, bw, Color(1.0, 0.16, 0.20, a2), g)
		px_rect(ci, 0.0, vh - bw, VIEW_W, bw, Color(1.0, 0.16, 0.20, a2), g)
		px_rect(ci, 0.0, 0.0, bw, vh, Color(1.0, 0.16, 0.20, a2), g)
		px_rect(ci, VIEW_W - bw, 0.0, bw, vh, Color(1.0, 0.16, 0.20, a2), g)
	# hit flash: white edge bars
	if hit > 0.0:
		var ha := clampf(hit / 0.18, 0.0, 1.0) * 0.32
		var bw2 := g * 5.0
		px_rect(ci, -60.0, -40.0, VIEW_W + 120.0, bw2, Color(1.0, 0.96, 0.86, ha), g)
		px_rect(ci, -60.0, vh - bw2 + 40.0, VIEW_W + 120.0, bw2, Color(1.0, 0.96, 0.86, ha), g)
	# boss tension: purple edge bars pulsing with phase
	if boss:
		var bp := 0.5 + 0.5 * sin(clock * (2.4 + float(phase) * 0.9))
		var ba := 0.12 + float(phase) * 0.05 + 0.05 * bp
		var bcol: Color = pal["boss"]
		var bw3 := g * 3.0
		for i in 4:
			px_rect(ci, float(i) * bw3, 0.0, bw3, vh, with_a(bcol.lightened(0.16), ba * (1.0 - float(i) * 0.2)), bw3)
			px_rect(ci, VIEW_W - float(i + 1) * bw3, 0.0, bw3, vh, with_a(bcol.lightened(0.16), ba * (1.0 - float(i) * 0.2)), bw3)
		px_rect(ci, 0.0, 0.0, VIEW_W, bw3 * 2.0, with_a(bcol.lightened(0.2), ba * 0.8), bw3)
		px_rect(ci, 0.0, vh - bw3 * 2.0, VIEW_W, bw3 * 2.0, with_a(bcol.lightened(0.2), ba * 0.8), bw3)

## Light CRT arcade screen overlay (drawn last over the whole logical canvas):
## one dark scanline every `CRT_SPACING` logical units, faint top glare and
## stepped corner darkening. Kept subtle (alpha ~ 0.10) so UI stays readable.
## Rasterised once per view size into a cached RGBA texture (single draw call
## on the Web software renderer instead of ~330 draw_rect calls per frame).
static var _crt_cache: Dictionary = {}

static func _crt_texture(vw: float, vh: float, strength: float) -> ImageTexture:
	var w := maxi(1, int(roundf(vw)))
	var h := maxi(1, int(roundf(vh)))
	var key := "%d|%d|%.2f" % [w, h, strength]
	if _crt_cache.has(key):
		return _crt_cache[key]
	var s := clampf(strength, 0.0, 2.0)
	var img := Image.create(w, h, false, Image.FORMAT_RGBA8)
	img.fill(Color(0, 0, 0, 0))
	var y := 0.0
	var alpha_line := CRT_ALPHA * s
	while y < vh:
		img.fill_rect(Rect2i(0, int(y), w, 1), Color(0.0, 0.0, 0.05, alpha_line))
		y += CRT_SPACING
	img.fill_rect(Rect2i(0, 0, w, 46), Color(1.0, 1.0, 1.0, 0.035 * s))
	img.fill_rect(Rect2i(0, 46, w, 20), Color(1.0, 1.0, 1.0, 0.018 * s))
	img.fill_rect(Rect2i(0, 0, 10, h), Color(1.0, 0.1, 0.2, 0.04 * s))
	img.fill_rect(Rect2i(w - 10, 0, 10, h), Color(0.1, 0.5, 1.0, 0.045 * s))
	for i in 4:
		var bw := 16 + i * 14
		var bh := 46 - i * 8
		var a := (0.10 - float(i) * 0.02) * s
		img.fill_rect(Rect2i(0, 0, bw, bh), Color(0.0, 0.0, 0.04, a))
		img.fill_rect(Rect2i(w - bw, h - bh, bw, bh), Color(0.0, 0.0, 0.04, a))
	var tex := ImageTexture.create_from_image(img)
	if _crt_cache.size() > 6:
		_crt_cache.clear()
	_crt_cache[key] = tex
	return tex

static func draw_crt(ci: CanvasItem, vw: float, vh: float, strength: float = 1.0) -> void:
	if ci.texture_filter != CanvasItem.TEXTURE_FILTER_NEAREST:
		ci.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	ci.draw_texture_rect(_crt_texture(vw, vh, strength), Rect2(0, 0, vw, vh), false, Color(1, 1, 1, 1))

# ---------------------------------------------------------------- particles (pixel sprites)

static func push_particle(list: Array, p: Dictionary, cap: int = PARTICLE_CAP) -> void:
	list.append(p)
	while list.size() > cap:
		list.pop_front()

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

## Pixel-stamp an arc of square blocks (replaces smooth arcs for slash VFX).
static func pixel_arc(ci: CanvasItem, c: Vector2, r: float, a0: float, a1: float, col: Color, g: float, thick: float = 2.0) -> void:
	var steps := maxi(3, int(ceilf(absf(a1 - a0) * r / g)))
	for i in steps + 1:
		var a := lerpf(a0, a1, float(i) / float(steps))
		var p := c + Vector2(cos(a), sin(a)) * r
		px_rect(ci, p.x - thick * g * 0.5, p.y - thick * g * 0.5, thick * g, thick * g, col, g)

static func draw_particles(ci: CanvasItem, env: Dictionary, list: Array, cam: float) -> void:
	var vh: float = float(env["vh"])
	var pal: Dictionary = env["pal"]
	var outline: Color = pal["outline"]
	var base_g := PIX * (vh / 1280.0)
	for p in list:
		var ly := linear_y_of(float(p["y"]), cam, vh)
		if ly < -40.0 or ly > vh + 200.0:
			continue
		var sc := depth_scale_at(clampf(ly, horizon_y(vh), vh * 1.1), vh)
		var pos := Vector2(project_x(float(p["x"]), ly, vh), perspective_y(ly, vh))
		var t := clampf(float(p["t"]) / maxf(0.01, float(p.get("life", 0.6))), 0.0, 1.0)
		var col: Color = p.get("color", Color(1, 0.8, 0.4))
		var kind := str(p.get("kind", "spark"))
		var g := maxf(2.0, base_g * sc * 0.75)
		var px := pix_floor(pos.x, g)
		var py := pix_floor(pos.y, g)
		match kind:
			"spark":
				var sz := maxf(1.0, float(p.get("size", 2.4)) * sc * 0.9)
				var fade := 1.0 - t
				var r := sz * (1.2 + 0.8 * fade) * 2.0
				# pixel trail block behind
				var v := Vector2(float(p.get("vx", 0.0)), -float(p.get("vy", 0.0))) * 0.035 * sc
				if v.length() > g:
					px_line(ci, Vector2(px, py) - v, Vector2(px, py), with_a(col, 0.8 * fade), 1.0, g)
				# chunky cross-shaped hit spark (white core + coloured arms)
				var arm := g * (1.0 + floorf(r / g))
				px_rect(ci, px - g, py - arm - g, g * 2.0, arm * 2.0 + g * 2.0, with_a(col, fade), g)
				px_rect(ci, px - arm - g, py - g, arm * 2.0 + g * 2.0, g * 2.0, with_a(col, fade), g)
				px_rect(ci, px - g, py - g, g * 2.0, g * 2.0, with_a(Color(1.0, 0.98, 0.9), fade), g)
				# diagonal mini blocks at the corners
				if fade > 0.4:
					px_rect(ci, px - arm, py - arm, g, g, with_a(col, 0.8 * fade), g)
					px_rect(ci, px + arm - g, py - arm, g, g, with_a(col, 0.8 * fade), g)
					px_rect(ci, px - arm, py + arm - g, g, g, with_a(col, 0.8 * fade), g)
					px_rect(ci, px + arm - g, py + arm - g, g, g, with_a(col, 0.8 * fade), g)
			"ink", "blood":
				var blk := maxf(1.0, float(p.get("size", 4.0)) * sc * 0.6)
				var n := 3
				var fade2 := 1.0 - t
				for by in n:
					for bx in n:
						if (bx + by) % 3 == 0:
							continue
						var off_x := (float(bx) - 1.0) * blk * g * (0.8 + t * 0.6)
						var off_y := (float(by) - 1.0) * blk * g * (0.8 + t * 0.6)
						px_rect(ci, px + off_x, py + off_y, blk * g / 2.0, blk * g / 2.0, with_a(col, fade2 * 0.95), g * 0.5)
				px_rect(ci, px - blk * g * 0.5, py - blk * g * 0.5, blk * g, blk * g, with_a(Color(1, 1, 1), fade2 * 0.75), g * 0.5)
			"dust":
				var r2 := float(p.get("size", 9.0)) * sc * (0.6 + t * 1.2)
				var fade3 := (1.0 - t) * 0.5
				px_blob(ci, px, py, r2, r2 * 0.65, with_a(Color("#8A88B8"), fade3), g)
				px_blob(ci, px + r2 * 0.4, py - r2 * 0.15, r2 * 0.6, r2 * 0.45, with_a(Color("#B8B6D8"), fade3 * 0.9), g)
			"mote":
				var r3 := float(p.get("size", 3.0)) * sc
				sparkle(ci, Vector2(px, py), r3 * 2.2, with_a(col, (1.0 - t) * 0.95), 0.0)
			"ring":
				var rr := (float(p.get("size", 12.0)) + t * float(p.get("grow", 90.0))) * sc
				var fade4 := 1.0 - t
				# blocky ring built from square stamps
				var steps := 16
				for k in steps:
					var a2 := TAU * float(k) / float(steps)
					var rp := Vector2(px + cos(a2) * rr, py + sin(a2) * rr)
					px_rect(ci, rp.x - g, rp.y - g, g * 2.0, g * 2.0, with_a(col, fade4 * 0.95), g)
				px_rect(ci, px - g, py - g, g * 2.0, g * 2.0, with_a(Color(1, 1, 1), fade4 * 0.8), g)
			"flash":
				var rr2 := float(p.get("size", 16.0)) * sc * (0.5 + t * 1.1)
				var fade5 := 1.0 - t
				var arm2 := g * (2.0 + floorf(rr2 / g))
				px_rect(ci, px - g * 2.0, py - arm2, g * 4.0, arm2 * 2.0, with_a(col, fade5 * 0.85), g)
				px_rect(ci, px - arm2, py - g * 2.0, arm2 * 2.0, g * 4.0, with_a(col, fade5 * 0.85), g)
				px_rect(ci, px - g * 2.0, py - g * 2.0, g * 4.0, g * 4.0, with_a(Color(1.0, 0.98, 0.92), fade5), g)
				for d2 in [[-1, -1], [1, -1], [-1, 1], [1, 1]]:
					px_rect(ci, px + float(d2[0]) * arm2 * 0.55 - g, py + float(d2[1]) * arm2 * 0.55 - g, g * 2.0, g * 2.0, with_a(col, fade5 * 0.7), g)
			"slash":
				var ang2 := float(p.get("rot", 0.0))
				var rr3 := float(p.get("size", 40.0)) * sc
				var fade6 := 1.0 - t
				pixel_arc(ci, Vector2(px, py), rr3 + g * 2.0, ang2 - 0.95, ang2 + 0.95, with_a(outline, fade6 * 0.6), g * 1.5)
				pixel_arc(ci, Vector2(px, py), rr3, ang2 - 0.9, ang2 + 0.9, with_a(col, fade6), g * 1.5)
				pixel_arc(ci, Vector2(px, py), rr3 - g * 2.0, ang2 - 0.7, ang2 + 0.7, with_a(Color(1.0, 1.0, 1.0), fade6 * 0.95), g)
			_:
				px_rect(ci, px, py, g * 2.0, g * 2.0, with_a(col, (1.0 - t) * 0.8), g)

# ---------------------------------------------------------------- arcade HUD / UI ornaments (pixel)

static func grow_round(r: Rect2, pad: float, rad: float) -> PackedVector2Array:
	return chamfer_rect(Rect2(r.position - Vector2(pad, pad), r.size + Vector2(pad * 2.0, pad * 2.0)), rad)

## Arcade panel: near-black plate with notched corners, thick dark outline,
## gold pixel double-border, inner bevel and corner studs.
static func draw_lacquer_panel(ci: CanvasItem, r: Rect2, pal: Dictionary, cut: float = 8.0, alpha_mul: float = 1.0, accent: Variant = null) -> void:
	var bg: Color = pal["hudBg"]
	var outline: Color = pal["outline"]
	var border: Color = pal["hudLine"] if accent == null else accent
	var am := clampf(alpha_mul, 0.0, 1.0)
	var g := 4.0
	var c := maxf(g, pix_floor(cut, g))
	# drop shadow
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position + Vector2(g * 1.5, g * 1.5), r.size), c), Color(0.02, 0.02, 0.08, 0.5 * am))
	# dark outline (2 pixels) + gold border + body
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position - Vector2(g * 2.0, g * 2.0), r.size + Vector2(g * 4.0, g * 4.0)), c + g * 2.0), with_a(outline, 0.97 * am))
	ci.draw_colored_polygon(chamfer_rect(Rect2(r.position - Vector2(g, g), r.size + Vector2(g * 2.0, g * 2.0)), c + g), with_a(border, 0.97 * am))
	ci.draw_colored_polygon(chamfer_rect(r, c), with_a(bg, 0.92 * am))
	# inner top highlight + bottom shade (bevel)
	ci.draw_rect(Rect2(r.position.x + c, r.position.y + g, r.size.x - c * 2.0, g), Color(1.0, 1.0, 1.0, 0.12 * am))
	ci.draw_rect(Rect2(r.position.x + c, r.end.y - g * 2.0, r.size.x - c * 2.0, g), Color(0.0, 0.0, 0.0, 0.34 * am))
	# inner hairline
	ci.draw_polyline(closed(chamfer_rect(Rect2(r.position + Vector2(g * 2.0, g * 2.0), r.size - Vector2(g * 4.0, g * 4.0)), maxf(0.0, c - g))), with_a(border, 0.42 * am), 2.0, false)
	# corner pixel studs
	for cp in [Vector2(r.position.x + g * 2.0, r.position.y + g * 2.0), Vector2(r.end.x - g * 4.0, r.position.y + g * 2.0), Vector2(r.position.x + g * 2.0, r.end.y - g * 4.0), Vector2(r.end.x - g * 4.0, r.end.y - g * 4.0)]:
		ci.draw_rect(Rect2(cp.x, cp.y, g * 2.0, g * 2.0), with_a(border, 0.78 * am))

static func draw_cloud_curl(ci: CanvasItem, c: Vector2, r: float, col: Color, width: float = 1.6) -> void:
	# stepped pixel "hui" cloud spiral made of square blocks
	var g := maxf(2.0, r * 0.28)
	for k in 6:
		var a := float(k) * PI * 0.42
		var rr := r * (1.0 - float(k) * 0.13)
		px_rect(ci, c.x + cos(a) * rr - g * 0.5, c.y + sin(a) * rr - g * 0.5, g, g, col, g)
	var _w := width

## Arcade announcement banner: black/red horizontal band with gold pixel
## border, notched ends and a bright accent stripe.
static func draw_brush_banner(ci: CanvasItem, cx: float, y: float, w: float, h: float, pal: Dictionary, open_t: float = 1.0) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var t := clampf(open_t, 0.0, 1.0)
	var hw := w * 0.5 * (0.72 + 0.28 * t)
	var a := clampf(t * 1.2, 0.0, 1.0)
	var g := 4.0
	var top := y
	var bot := y + h
	# dark shadow + outer black + gold pixel border
	ci.draw_rect(Rect2(cx - hw - g, top - g + g, hw * 2.0 + g * 2.0, h + g * 2.0), Color(0.02, 0.02, 0.08, 0.5 * a))
	ci.draw_rect(Rect2(cx - hw - g * 2.0, top - g * 2.0, hw * 2.0 + g * 4.0, h + g * 4.0), with_a(outline, 0.97 * a))
	ci.draw_rect(Rect2(cx - hw - g, top - g, hw * 2.0 + g * 2.0, h + g * 2.0), with_a(gold, 0.97 * a))
	# red band body + darker stripes + top highlight
	ci.draw_rect(Rect2(cx - hw, top, hw * 2.0, h), with_a(Color("#A81420"), 0.97 * a))
	ci.draw_rect(Rect2(cx - hw, top, hw * 2.0, g * 2.0), with_a(Color("#E02830"), 0.95 * a))
	ci.draw_rect(Rect2(cx - hw, top + h * 0.5 - g, hw * 2.0, g * 2.0), with_a(Color("#7A0E18"), 0.85 * a))
	ci.draw_rect(Rect2(cx - hw, bot - g * 2.0, hw * 2.0, g * 2.0), with_a(Color("#4A0810"), 0.9 * a))
	# pixel notches at both ends
	for sgn in [-1.0, 1.0]:
		var bx: float = cx + sgn * (hw + g * 2.0)
		ci.draw_rect(Rect2(bx - g * 2.0, top + g * 2.0, g * 2.0, h - g * 4.0), with_a(outline, 0.95 * a))
		ci.draw_rect(Rect2(bx - g * 3.0, top + g * 4.0, g, g * 3.0), with_a(gold, 0.95 * a))
		ci.draw_rect(Rect2(bx - g * 3.0, bot - g * 7.0, g, g * 3.0), with_a(gold, 0.95 * a))

## Arcade badge: square gold-bordered stamp.
static func draw_seal(ci: CanvasItem, r: Rect2, text_col: Color, fill: Color, pal: Dictionary) -> void:
	var outline: Color = pal["outline"]
	var g := 3.0
	ci.draw_rect(Rect2(r.position.x - g, r.position.y - g, r.size.x + g * 2.0, r.size.y + g * 2.0), outline)
	ci.draw_rect(Rect2(r.position.x - g * 0.4, r.position.y - g * 0.4, r.size.x + g * 0.8, r.size.y + g * 0.8), Color(1, 1, 1))
	ci.draw_rect(r, fill)
	ci.draw_rect(Rect2(r.position.x, r.position.y, r.size.x, g), Color(1, 1, 1, 0.25))
	ci.draw_rect(Rect2(r.position.x, r.end.y - g, r.size.x, g), Color(0, 0, 0, 0.3))
	var _tc := text_col

## Segmented arcade gauge (HP / progress / boss): black outline, gold frame,
## dark track, pale lag blocks, two-tone fill blocks, segment ticks, highlight.
static func draw_gold_bar(ci: CanvasItem, r: Rect2, ratio: float, fill_a: Color, fill_b: Color, lag_ratio: float, pal: Dictionary) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var g := maxf(2.0, r.size.y * 0.16)
	var rr := clampf(ratio, 0.0, 1.0)
	var lr := clampf(maxf(lag_ratio, rr), 0.0, 1.0)
	var inner := Rect2(r.position.x + g * 1.5, r.position.y + g * 1.5, r.size.x - g * 3.0, r.size.y - g * 3.0)
	# dark outline + gold frame + dark track
	ci.draw_rect(Rect2(r.position.x - g, r.position.y - g, r.size.x + g * 2.0, r.size.y + g * 2.0), outline)
	ci.draw_rect(Rect2(r.position.x - g * 0.4, r.position.y - g * 0.4, r.size.x + g * 0.8, r.size.y + g * 0.8), gold)
	ci.draw_rect(r, pal["hpBg"])
	ci.draw_rect(Rect2(r.position.x, r.position.y + r.size.y * 0.55, r.size.x, r.size.y * 0.45), Color(0.0, 0.0, 0.0, 0.28))
	# lagging damage blocks (pale cream)
	var lag_px := inner.size.x * lr
	if lr > rr + 0.004 and lag_px > g:
		var seg_w := g * 2.0
		var n_lag := int(lag_px / seg_w)
		for i in n_lag:
			ci.draw_rect(Rect2(inner.position.x + float(i) * seg_w, inner.position.y, seg_w, inner.size.y), Color("#FFE9A8"))
	# main fill: blocks with gap, colour blends a->b, top highlight row, bottom shade
	var fill_px := inner.size.x * rr
	if fill_px > g * 0.5:
		var seg_w2 := g * 2.0
		var n_fill := int(ceilf(fill_px / seg_w2))
		for i in n_fill:
			var x0 := inner.position.x + float(i) * seg_w2
			var w0 := minf(seg_w2, inner.position.x + fill_px - x0)
			if w0 <= 0.5:
				continue
			var tcol := fill_a.lerp(fill_b, clampf(float(i) / float(maxi(1, n_fill - 1)), 0.0, 1.0))
			ci.draw_rect(Rect2(x0, inner.position.y, w0, inner.size.y), tcol)
			ci.draw_rect(Rect2(x0, inner.position.y, w0, maxf(g, inner.size.y * 0.28)), tcol.lightened(0.35))
			ci.draw_rect(Rect2(x0, inner.end.y - maxf(g, inner.size.y * 0.25), w0, maxf(g, inner.size.y * 0.25)), tcol.darkened(0.32))
		# bright cap block at the fill edge
		var edge_x := inner.position.x + fill_px
		ci.draw_rect(Rect2(edge_x - g, inner.position.y, g, inner.size.y), Color(1, 1, 1, 0.75))
	# segment ticks every 1/8 of the inner bar
	for i in range(1, 8):
		var tx := inner.position.x + inner.size.x * float(i) / 8.0
		ci.draw_rect(Rect2(tx, inner.position.y, 1.5, inner.size.y), with_a(outline, 0.55))
	# top gloss line
	ci.draw_rect(Rect2(inner.position.x, inner.position.y, inner.size.x, 1.5), Color(1, 1, 1, 0.22))

static func _bar_fill_pts(r: Rect2, fw: float) -> PackedVector2Array:
	# kept for tests: rectangle fill polygon clipped to the bar width
	var f := clampf(fw, 0.0, r.size.x)
	return PackedVector2Array([r.position, Vector2(r.position.x + f, r.position.y), Vector2(r.position.x + f, r.end.y), Vector2(r.position.x, r.end.y)])

## Arcade square bevel button / stat card.
static func draw_button_plate(ci: CanvasItem, r: Rect2, pal: Dictionary, active: bool = false, hot: bool = false) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var g := 3.0
	var fill: Color = Color("#2436B0") if not active else Color("#3A58E8")
	var border: Color = gold
	if hot:
		fill = Color("#C8202C") if not active else Color("#E8303A")
		border = gold
	ci.draw_rect(Rect2(r.position.x - g, r.position.y - g, r.size.x + g * 2.0, r.size.y + g * 2.0), outline)
	ci.draw_rect(Rect2(r.position.x - g * 0.4, r.position.y - g * 0.4, r.size.x + g * 0.8, r.size.y + g * 0.8), border)
	ci.draw_rect(r, fill)
	# bevel: top/left highlight, bottom/right shadow
	ci.draw_rect(Rect2(r.position.x, r.position.y, r.size.x, g), fill.lightened(0.38))
	ci.draw_rect(Rect2(r.position.x, r.position.y, g, r.size.y), fill.lightened(0.38))
	ci.draw_rect(Rect2(r.position.x, r.end.y - g, r.size.x, g), fill.darkened(0.42))
	ci.draw_rect(Rect2(r.end.x - g, r.position.y, g, r.size.y), fill.darkened(0.42))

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

## Arcade joystick base: dark disc, gold octagonal pixel ring, 4 direction
## arrows made of blocks and a centre cross.
static func draw_joy_ring(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, active: bool, clock: float) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var glow: Color = pal["hudGlow"]
	var a := 1.0 if active else 0.82
	var g := 6.0
	# base shadow + stepped dark disc
	px_blob(ci, c.x, c.y + g, r + g * 1.5, r + g * 1.5, Color(0.02, 0.02, 0.08, 0.5 * a), g)
	px_blob(ci, c.x, c.y, r + g, r + g, with_a(outline, a), g)
	px_blob(ci, c.x, c.y, r, r, with_a(Color("#181A48"), 0.85 * a), g)
	px_blob(ci, c.x, c.y - g, r * 0.86, r * 0.8, with_a(Color("#242A68"), 0.55 * a), g)
	# gold octagonal pixel ring + inner cyan ring
	px_ring(ci, c, r - g * 0.5, 2.0, with_a(gold, 0.95 * a), g)
	px_ring(ci, c, r - g * 3.0, 1.0, with_a(glow if active else Color("#8A8AC8"), 0.9 * a), g)
	# cardinal arrow blocks (pixel chevrons)
	for i in 4:
		var ang := float(i) * TAU / 4.0
		var dir := Vector2(cos(ang), sin(ang))
		var perp := Vector2(-dir.y, dir.x)
		var tip := c + dir * (r - g * 1.5)
		var base := tip - dir * g * 3.0
		for k in 3:
			var w := g * (3.0 - float(k))
			var p := base + dir * float(k) * g * 1.2
			px_rect(ci, p.x - w * 0.5, p.y - w * 0.5, w, w, with_a(Color(1, 1, 1, 0.9 * a), g), g)
		# side pixels for the arrow head
		px_rect(ci, tip.x - perp.x * g - g * 0.5, tip.y - perp.y * g - g * 0.5, g, g, with_a(Color(1, 1, 1, 0.9 * a), g), g)
		px_rect(ci, tip.x + perp.x * g - g * 0.5, tip.y + perp.y * g - g * 0.5, g, g, with_a(Color(1, 1, 1, 0.9 * a), g), g)
	# centre cross stud
	var pulse := 0.5 + 0.5 * sin(clock * 4.0) if active else 0.0
	px_rect(ci, c.x - g * 1.5, c.y - g * 0.5, g * 3.0, g, with_a(gold, 0.95 * a), g)
	px_rect(ci, c.x - g * 0.5, c.y - g * 1.5, g, g * 3.0, with_a(gold, 0.95 * a), g)
	if active:
		px_ring(ci, c, r - g, 1.5, with_a(Color(1, 1, 1), 0.5 + 0.4 * pulse), g)

## Arcade A/B action button: chunky octagonal pixel disc (red 刺 / blue 闪) with
## gold rim, 3-tone block shading, top highlight and pulse ring when ready.
static func draw_ornate_action_ring(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, base_col: Color, ready: bool, press_glow: float, clock: float, is_dodge: bool) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var glow := clampf(press_glow, 0.0, 1.0)
	var g := 7.0
	var hi := base_col.lightened(0.42)
	var deep := base_col.darkened(0.42)
	var cx := pix_floor(c.x / g) * g
	var cy := pix_floor(c.y / g) * g
	# outer dark shadow + ready pulse block ring
	if ready:
		var pulse := 0.5 + 0.5 * sin(clock * 3.4 + (1.3 if is_dodge else 0.0))
		px_ring(ci, Vector2(cx, cy), r + g * 2.4 + pulse * g * 0.6, 1.5, with_a(hi, 0.30 + 0.22 * pulse), g)
	px_blob(ci, cx, cy + g, r + g * 1.6, r + g * 1.6, Color(0.02, 0.02, 0.08, 0.55), g)
	px_blob(ci, cx, cy, r + g * 1.2, r + g * 1.2, outline, g)
	px_blob(ci, cx, cy, r + g * 0.2, r + g * 0.2, gold, g)
	px_blob(ci, cx, cy, r - g * 0.6, r - g * 0.6, deep, g)
	px_blob(ci, cx, cy - g * 0.4, r - g * 1.4, r - g * 1.4, base_col, g)
	# top-left highlight blocks + bottom-right shade blocks
	px_blob(ci, cx - r * 0.18, cy - r * 0.22, r * 0.62, r * 0.56, hi, g)
	px_blob(ci, cx - r * 0.30, cy - r * 0.36, r * 0.32, r * 0.26, Color(1, 1, 1, 0.55), g)
	px_blob(ci, cx + r * 0.34, cy + r * 0.40, r * 0.52, r * 0.42, with_a(deep, 0.65), g)
	# inner ring engraving (gold blocks)
	px_ring(ci, Vector2(cx, cy), r * 0.66, 1.0, with_a(gold, 0.75 if ready else 0.4), g)
	if not ready:
		px_blob(ci, cx, cy, r - g * 1.0, r - g * 1.0, Color(0.03, 0.03, 0.12, 0.46), g)
	# corner arcade rivet blocks
	for i in 4:
		var ang := PI * 0.25 + float(i) * PI * 0.5
		px_rect(ci, cx + cos(ang) * r * 0.86 - g * 0.5, cy + sin(ang) * r * 0.86 - g * 0.5, g, g, with_a(Color(1, 1, 1, 0.65 if ready else 0.3), g), g)
	if glow > 0.0:
		px_ring(ci, Vector2(cx, cy), r + g * 1.0, 2.0, Color(1, 1, 1, glow * 0.9), g)

# ---------------------------------------------------------------- T1360 arcade UI helpers

## Square golden-framed pixel portrait of 赵云 (top-left 1P HUD): silver helmet
## with red plume, determined pixel eyes (small, not anime-big), crimson scarf,
## silver pauldrons and a blue sky-block backdrop.
static func draw_hero_avatar(ci: CanvasItem, c: Vector2, r: float, pal: Dictionary, clock: float) -> void:
	var outline: Color = pal["outline"]
	var gold: Color = pal["hudLine"]
	var g := 4.0
	var half := pix_floor(r, g)
	var box := Rect2(c.x - half, c.y - half, half * 2.0, half * 2.0)
	# outer dark + gold frame + inner dark + blue tile background
	ci.draw_rect(Rect2(box.position.x - g * 2.0, box.position.y - g * 2.0, box.size.x + g * 4.0, box.size.y + g * 4.0), outline)
	ci.draw_rect(Rect2(box.position.x - g, box.position.y - g, box.size.x + g * 2.0, box.size.y + g * 2.0), gold)
	ci.draw_rect(Rect2(box.position.x, box.position.y, box.size.x, box.size.y), outline)
	var inner := Rect2(box.position.x + g, box.position.y + g, box.size.x - g * 2.0, box.size.y - g * 2.0)
	ci.draw_rect(inner, Color("#14247A"))
	# diagonal sky blocks (ordered checker)
	for j in 4:
		for i in 4:
			if (i + j) % 2 == 0:
				ci.draw_rect(Rect2(inner.position.x + float(i) * inner.size.x / 4.0, inner.position.y + float(j) * inner.size.y / 4.0, inner.size.x / 4.0, inner.size.y / 4.0), Color("#1C34A0"))
	ci.draw_rect(Rect2(inner.position.x, inner.position.y, inner.size.x, g), Color("#2A4ACC"))
	# coordinates relative to box origin (each "pixel" = g = 4 logical units -> 14x14 grid)
	var ox := box.position.x
	var oy := box.position.y
	var u := g
	# red plume flowing right at top
	px_rect(ci, ox + u * 6.0, oy + u * 1.0 - g, u * 5.0, u * 2.0, outline, g)
	px_rect(ci, ox + u * 6.0, oy + u * 1.0, u * 4.0, u * 1.0, pal["cape"], g)
	px_rect(ci, ox + u * 10.0, oy + u * 1.0, u * 2.0, u * 2.0, pal["cape"].darkened(0.25), g)
	# silver helmet dome + brim
	px_rect(ci, ox + u * 3.0, oy + u * 2.0, u * 8.0, u * 4.0, outline, g)
	px_rect(ci, ox + u * 4.0, oy + u * 2.0, u * 6.0, u * 3.0, pal["armor"], g)
	px_rect(ci, ox + u * 4.0, oy + u * 2.0, u * 2.0, u * 1.0, Color("#FFFFFF"), g)
	px_rect(ci, ox + u * 8.0, oy + u * 2.0, u * 2.0, u * 3.0, Color("#A8B4D8"), g)
	px_rect(ci, ox + u * 3.0, oy + u * 5.0, u * 8.0, u * 1.0, gold, g)
	px_rect(ci, ox + u * 6.0, oy + u * 4.0, u * 2.0, u * 2.0, outline, g)
	px_rect(ci, ox + u * 7.0, oy + u * 4.0, u * 1.0, u * 1.0, pal["sword"], g)
	# face block (skin + shade right column)
	px_rect(ci, ox + u * 4.0, oy + u * 6.0, u * 6.0, u * 5.0, outline, g)
	px_rect(ci, ox + u * 4.0, oy + u * 6.0, u * 6.0, u * 4.0, pal["skin"], g)
	px_rect(ci, ox + u * 4.0, oy + u * 10.0, u * 5.0, u * 1.0, pal["skin"], g)
	px_rect(ci, ox + u * 8.0, oy + u * 6.0, u * 2.0, u * 4.0, pal["skinShade"], g)
	# thick slanted brows + small sharp eyes (1x2 block each, dark with tiny highlight)
	px_rect(ci, ox + u * 4.0, oy + u * 7.0 - g * 0.5, u * 2.0, u * 0.75, outline, g * 0.5)
	px_rect(ci, ox + u * 8.0, oy + u * 7.0 - g * 0.5, u * 2.0, u * 0.75, outline, g * 0.5)
	px_rect(ci, ox + u * 5.0, oy + u * 8.0, u * 1.0, u * 1.0, outline, g * 0.5)
	px_rect(ci, ox + u * 8.0, oy + u * 8.0, u * 1.0, u * 1.0, outline, g * 0.5)
	px_rect(ci, ox + u * 5.0, oy + u * 8.0, u * 0.5, u * 0.5, pal["sword"], g * 0.5)
	px_rect(ci, ox + u * 8.0, oy + u * 8.0, u * 0.5, u * 0.5, pal["sword"], g * 0.5)
	# mouth block (determined line)
	px_rect(ci, ox + u * 6.0, oy + u * 9.5, u * 2.0, u * 0.5, Color("#7A3A2A"), g * 0.5)
	# crimson scarf + silver chest armor + blue tabard
	px_rect(ci, ox + u * 3.0, oy + u * 11.0, u * 8.0, u * 3.0, outline, g)
	px_rect(ci, ox + u * 3.0, oy + u * 11.0, u * 8.0, u * 1.0, pal["cape"], g)
	px_rect(ci, ox + u * 4.0, oy + u * 12.0, u * 6.0, u * 2.0, pal["armor"], g)
	px_rect(ci, ox + u * 4.0, oy + u * 12.0, u * 2.0, u * 1.0, Color("#FFFFFF"), g)
	px_rect(ci, ox + u * 8.0, oy + u * 12.0, u * 2.0, u * 2.0, Color("#A8B4D8"), g)
	px_rect(ci, ox + u * 6.0, oy + u * 12.0, u * 2.0, u * 2.0, pal["hudBlue"], g)
	px_rect(ci, ox + u * 6.0, oy + u * 12.0, u * 1.0, u * 1.0, pal["gold"], g)
	# small sparkle on the helmet
	var tw := 0.5 + 0.5 * sin(clock * 4.0)
	px_rect(ci, ox + u * 2.0, oy + u * 2.0 + (1.0 - tw) * g, u, u, with_a(Color("#FFFFFF"), 0.9), g)

## Chunky pixel star badge (result screen emblem / BOSS marker).
static func draw_star_badge(ci: CanvasItem, c: Vector2, r: float, col_a: Color, col_b: Color, pal: Dictionary, rot: float = 0.0) -> void:
	var outline: Color = pal["outline"]
	var g := maxf(4.0, r * 0.22)
	var cx := pix_floor(c.x / g) * g
	var cy := pix_floor(c.y / g) * g
	# stepped pixel star: stacked horizontal bars forming a 5-point star silhouette
	px_blob(ci, cx, cy + g, r + g * 1.2, r + g * 1.2, outline, g)
	px_blob(ci, cx, cy, r, r, col_b, g)
	# top arm, side arms, bottom legs as blocks
	px_rect(ci, cx - g, cy - r - g * 0.4, g * 2.0, r * 1.3, col_b, g)
	px_rect(ci, cx - r * 0.95, cy - g * 0.6, r * 1.9, g * 1.6, col_b, g)
	px_rect(ci, cx - r * 0.62, cy + r * 0.2, g * 1.8, r * 0.8, col_b, g)
	px_rect(ci, cx + r * 0.34, cy + r * 0.2, g * 1.8, r * 0.8, col_b, g)
	px_blob(ci, cx - r * 0.12, cy - r * 0.12, r * 0.52, r * 0.5, col_a, g)
	px_rect(ci, cx - g, cy - r * 0.7, g, g * 3.0, Color(1, 1, 1, 0.75), g)
	px_rect(ci, cx - r * 0.5, cy - g * 0.5, g * 3.0, g, Color(1, 1, 1, 0.75), g)
	var _rot := rot

## Arcade ray burst (result / intro): chunky wide wedge rays.
static func draw_speed_rays(ci: CanvasItem, c: Vector2, r_in: float, r_out: float, count: int, col: Color, rot: float = 0.0) -> void:
	var g := 12.0
	for i in count:
		var a := rot + float(i) * TAU / float(count)
		var w := TAU / float(count) * (0.22 + 0.18 * hash01(i, 5))
		var r0 := pix_floor(r_in * (0.72 + 0.5 * hash01(i, 9)), g)
		var r1 := pix_floor(r_out, g)
		var d := Vector2(cos(a), sin(a))
		var p := Vector2(-d.y, d.x)
		ci.draw_colored_polygon(PackedVector2Array([
			c + d * r0,
			c + d * r1 + p * (r1 * w),
			c + d * r1 - p * (r1 * w),
		]), with_a(col, 0.10 + 0.14 * hash01(i, 13)))

## Pixel confetti squares (result screens) drifting around the centre.
static func draw_confetti(ci: CanvasItem, c: Vector2, clock: float, radius: float, count: int, pal: Dictionary) -> void:
	var cols := [pal["hudLine"], pal["cape"], pal["hudGlow"], pal["gold"], Color("#4CE04C"), Color("#FF7A1E")]
	var g := 8.0
	for i in count:
		var ph := hash01(i, 31) * TAU
		var ang := ph + clock * (0.28 + 0.24 * hash01(i, 32))
		var rr := radius * (0.32 + 0.68 * hash01(i, 33))
		var p := c + Vector2(cos(ang) * rr, sin(ang) * rr * 0.72 + sin(clock * 1.7 + ph) * 12.0)
		var px := pix_floor(p.x, g)
		var py := pix_floor(p.y, g)
		var w := g * (1.0 + floorf(hash01(i, 34) * 2.0))
		var h := g * (0.5 + 0.5 * absf(sin(clock * (2.0 + hash01(i, 35) * 2.0) + ph)))
		ci.draw_rect(Rect2(px, py, w, maxf(3.0, h)), with_a(cols[i % cols.size()], 0.9))

## Square pixel speaker portrait for dialogue: coloured backdrop + white pixel
## head/shoulders silhouette with the speaker's accent colour topknot.
static func draw_speaker_avatar(ci: CanvasItem, c: Vector2, r: float, col: Color, pal: Dictionary, clock: float) -> void:
	var outline: Color = pal["outline"]
	var g := 3.0
	var half := pix_floor(r, g)
	var box := Rect2(c.x - half, c.y - half, half * 2.0, half * 2.0)
	ci.draw_rect(Rect2(box.position.x - g * 2.0, box.position.y - g * 2.0, box.size.x + g * 4.0, box.size.y + g * 4.0), outline)
	ci.draw_rect(Rect2(box.position.x - g, box.position.y - g, box.size.x + g * 2.0, box.size.y + g * 2.0), pal["hudLine"])
	ci.draw_rect(box, col.darkened(0.37))
	# pixel head + shoulders silhouette (no circle / no sparkle)
	var ox := box.position.x
	var oy := box.position.y
	var u := g * 2.0
	px_rect(ci, ox + u * 4.0, oy + u * 1.0, u * 4.0, u * 1.0, col, g)
	px_rect(ci, ox + u * 3.0, oy + u * 2.0, u * 6.0, u * 4.0, Color("#F4F4FF"), g)
	px_rect(ci, ox + u * 3.0, oy + u * 2.0, u * 6.0, u * 1.0, col.lightened(0.35), g)
	px_rect(ci, ox + u * 1.0, oy + u * 6.0, u * 10.0, u * 3.0, Color("#E4E4F4"), g)
	px_rect(ci, ox + u * 1.0, oy + u * 6.0, u * 10.0, u * 1.0, Color("#FFFFFF"), g)
	px_rect(ci, ox + u * 4.0, oy + u * 3.5, u * 1.0, u * 0.75, col.darkened(0.5), g * 0.5)
	px_rect(ci, ox + u * 7.0, oy + u * 3.5, u * 1.0, u * 0.75, col.darkened(0.5), g * 0.5)
	# blinking pixel accent
	if fposmod(clock, 1.6) < 0.2:
		px_rect(ci, ox + u * 9.0, oy + u * 1.0, g, g, Color("#FFE45C"), g)
