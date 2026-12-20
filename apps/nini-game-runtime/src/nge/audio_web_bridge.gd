class_name NgeAudioWebBridge
extends RefCounted
## Browser WebAudio playback bridge for NgeAudioSynth (T1344).
##
## Godot 4.8's own Web audio mixer (the `godot-processor` AudioWorklet) emits
## all-zero chunks on this export (`variant/thread_support=false`): the game
## state is unlocked and playing while the browser hears nothing. So on Web the
## PCM synthesized in GDScript is played by the browser's native WebAudio API
## instead of AudioStreamPlayer:
##   * `install()` registers a self-contained JS helper (`window.__ngeAudio`)
##     plus passive capture DOM gesture listeners (pointerdown / touchstart /
##     mousedown / keydown) that create + resume the AudioContext inside a real
##     user gesture (the reliable path for Chrome / iOS Safari);
##   * `set_pcm()` ships each PCM16 buffer as base64 (`Marshalls.raw_to_base64`,
##     decoded with `atob` into an `AudioBuffer` at 44.1 kHz mono);
##   * `configure()` mirrors master/music/sfx gains + muted/paused/music/sfx/
##     unlocked flags; `sync_bgm()` starts/stops the looping
##     `AudioBufferSourceNode`; `play_sfx()` fires one-shot sources that can
##     overlap (a new node per call).
## Every function is a safe no-op returning false / 0 off Web (desktop / PICO),
## so the native AudioStreamPlayer path in NgeAudioSynth is untouched there.
## The JS helper is engine code: a remote pack still only supplies numbers.

const SAMPLE_RATE := 44100

## JS helper source. Kept free of double quotes, backslashes and `//` comments
## (it is assembled from single-quoted GDScript string literals on purpose:
## the static project scanner parses GDScript strings and must stay balanced).
const INSTALL_JS := (
	"(function () {"
	+ "var A = window.__ngeAudio;"
	+ "if (!A) { A = window.__ngeAudio = {}; }"
	+ "window.__ngeAudioPcm = function (key, b64, rate) {"
	+ "  try { return window.__ngeAudio ? window.__ngeAudio.setPcm(key, b64, rate) : 0; } catch (e) { return 0; }"
	+ "};"
	+ "window.__ngeAudioEnsure = function () {"
	+ "  try { return window.__ngeAudio ? window.__ngeAudio.ensure() : 0; } catch (e) { return 0; }"
	+ "};"
	+ "if (A.installed) { return 1; }"
	+ "var Ctor = window.AudioContext || window.webkitAudioContext || null;"
	+ "if (!Ctor) { return 0; }"
	+ "A.installed = true;"
	+ "A.ctx = null;"
	+ "A.masterGain = null;"
	+ "A.bgmGain = null;"
	+ "A.sfxGain = null;"
	+ "A.bgmBuffer = null;"
	+ "A.sfxBuffers = {};"
	+ "A.pcm = {};"
	+ "A.bgmSource = null;"
	+ "A.sampleRate = 44100;"
	+ "A.bgmPlaying = false;"
	+ "A.bgmStarts = 0;"
	+ "A.sfxPlays = 0;"
	+ "A.state = { master: 0.92, music: 0.72, sfx: 0.9, muted: false, paused: false, musicEnabled: true, sfxEnabled: true, unlocked: false };"
	+ "A.ensure = function () {"
	+ "  try {"
	+ "    if (!A.ctx) {"
	+ "      var ctx = new Ctor();"
	+ "      A.ctx = ctx;"
	+ "      A.masterGain = ctx.createGain();"
	+ "      A.bgmGain = ctx.createGain();"
	+ "      A.sfxGain = ctx.createGain();"
	+ "      A.bgmGain.connect(A.masterGain);"
	+ "      A.sfxGain.connect(A.masterGain);"
	+ "      A.masterGain.connect(ctx.destination);"
	+ "      A.rebuildBuffers();"
	+ "    }"
	+ "    var c = A.ctx;"
	+ "    if (c.state !== 'running' && c.resume) {"
	+ "      try {"
	+ "        var pending = c.resume();"
	+ "        if (pending && pending.catch) { pending.catch(function () {}); }"
	+ "      } catch (e2) {}"
	+ "    }"
	+ "    A.applyGains();"
	+ "    return 1;"
	+ "  } catch (e) {"
	+ "    return 0;"
	+ "  }"
	+ "};"
	+ "A.decodePcm = function (b64) {"
	+ "  var bin = atob(b64);"
	+ "  var len = bin.length;"
	+ "  var bytes = new Uint8Array(len);"
	+ "  for (var i = 0; i < len; i++) { bytes[i] = bin.charCodeAt(i); }"
	+ "  var frames = len >> 1;"
	+ "  var i16 = new Int16Array(bytes.buffer, 0, frames);"
	+ "  var f32 = new Float32Array(frames);"
	+ "  for (var j = 0; j < frames; j++) { f32[j] = i16[j] / 32768.0; }"
	+ "  return f32;"
	+ "};"
	+ "A.toAudioBuffer = function (f32) {"
	+ "  var buf = A.ctx.createBuffer(1, f32.length, A.sampleRate);"
	+ "  if (buf.copyToChannel) { buf.copyToChannel(f32, 0); } else { buf.getChannelData(0).set(f32); }"
	+ "  return buf;"
	+ "};"
	+ "A.rebuildBuffers = function () {"
	+ "  if (!A.ctx) { return; }"
	+ "  try {"
	+ "    if (A.pcm.bgm) { A.bgmBuffer = A.toAudioBuffer(A.pcm.bgm); }"
	+ "    A.sfxBuffers = {};"
	+ "    for (var key in A.pcm) {"
	+ "      if (key !== 'bgm' && Object.prototype.hasOwnProperty.call(A.pcm, key)) {"
	+ "        A.sfxBuffers[key] = A.toAudioBuffer(A.pcm[key]);"
	+ "      }"
	+ "    }"
	+ "  } catch (e) {}"
	+ "};"
	+ "A.setPcm = function (key, b64, rate) {"
	+ "  try {"
	+ "    var sr = Number(rate);"
	+ "    if (sr >= 8000 && sr <= 192000) { A.sampleRate = sr; }"
	+ "    var f32 = A.decodePcm(b64);"
	+ "    if (!f32.length) { return 0; }"
	+ "    A.pcm[key] = f32;"
	+ "    if (key === 'bgm' && A.bgmSource) { A.stopBgm(); }"
	+ "    if (A.ctx) { A.rebuildBuffers(); }"
	+ "    return 1;"
	+ "  } catch (e) {"
	+ "    return 0;"
	+ "  }"
	+ "};"
	+ "A.configure = function (master, music, sfx, muted, paused, musicEnabled, sfxEnabled, unlocked) {"
	+ "  var s = A.state;"
	+ "  s.master = Math.max(0, Math.min(1.5, Number(master) || 0));"
	+ "  s.music = Math.max(0, Math.min(1.5, Number(music) || 0));"
	+ "  s.sfx = Math.max(0, Math.min(1.5, Number(sfx) || 0));"
	+ "  s.muted = !!muted;"
	+ "  s.paused = !!paused;"
	+ "  s.musicEnabled = !!musicEnabled;"
	+ "  s.sfxEnabled = !!sfxEnabled;"
	+ "  s.unlocked = !!unlocked;"
	+ "  A.applyGains();"
	+ "  return 1;"
	+ "};"
	+ "A.applyGains = function () {"
	+ "  if (!A.ctx) { return; }"
	+ "  var s = A.state;"
	+ "  var master = s.muted ? 0 : s.master;"
	+ "  var bgmLevel = (s.unlocked && s.musicEnabled && !s.paused) ? master * s.music : 0;"
	+ "  var sfxLevel = (s.unlocked && s.sfxEnabled) ? master * s.sfx : 0;"
	+ "  try {"
	+ "    A.masterGain.gain.value = 1;"
	+ "    A.bgmGain.gain.value = Math.max(0, Math.min(1.5, bgmLevel));"
	+ "    A.sfxGain.gain.value = Math.max(0, Math.min(1.5, sfxLevel));"
	+ "  } catch (e) {}"
	+ "};"
	+ "A.stopBgm = function () {"
	+ "  if (A.bgmSource) {"
	+ "    try { A.bgmSource.stop(); } catch (e) {}"
	+ "    try { A.bgmSource.disconnect(); } catch (e2) {}"
	+ "    A.bgmSource = null;"
	+ "  }"
	+ "  A.bgmPlaying = false;"
	+ "  return 1;"
	+ "};"
	+ "A.syncBgm = function () {"
	+ "  var s = A.state;"
	+ "  var want = !!(s.unlocked && s.musicEnabled && !s.muted && !s.paused);"
	+ "  if (!want) {"
	+ "    if (!s.unlocked || !s.musicEnabled) { A.stopBgm(); }"
	+ "    A.bgmPlaying = false;"
	+ "    A.applyGains();"
	+ "    return 0;"
	+ "  }"
	+ "  if (!A.ensure() || !A.bgmBuffer) {"
	+ "    A.bgmPlaying = false;"
	+ "    return 0;"
	+ "  }"
	+ "  if (!A.bgmSource) {"
	+ "    try {"
	+ "      var src = A.ctx.createBufferSource();"
	+ "      src.buffer = A.bgmBuffer;"
	+ "      src.loop = true;"
	+ "      src.connect(A.bgmGain);"
	+ "      src.start(0);"
	+ "      A.bgmSource = src;"
	+ "      A.bgmStarts += 1;"
	+ "    } catch (e) {"
	+ "      A.bgmSource = null;"
	+ "    }"
	+ "  }"
	+ "  A.bgmPlaying = !!A.bgmSource;"
	+ "  A.applyGains();"
	+ "  return A.bgmPlaying ? 1 : 0;"
	+ "};"
	+ "A.playSfx = function (name) {"
	+ "  var s = A.state;"
	+ "  if (!s.unlocked || s.muted || !s.sfxEnabled) { return 0; }"
	+ "  if (!A.ensure()) { return 0; }"
	+ "  var buf = A.sfxBuffers[name];"
	+ "  if (!buf) { return 0; }"
	+ "  try {"
	+ "    var src = A.ctx.createBufferSource();"
	+ "    src.buffer = buf;"
	+ "    src.loop = false;"
	+ "    src.connect(A.sfxGain);"
	+ "    src.start(0);"
	+ "    A.sfxPlays += 1;"
	+ "    A.applyGains();"
	+ "    return 1;"
	+ "  } catch (e) {"
	+ "    return 0;"
	+ "  }"
	+ "};"
	+ "A.onGesture = function () {"
	+ "  try {"
	+ "    if (!A.ctx || A.ctx.state !== 'running') { A.ensure(); }"
	+ "    if (A.state.unlocked && !A.bgmSource) { A.syncBgm(); }"
	+ "  } catch (e) {}"
	+ "};"
	+ "A.bindGestures = function () {"
	+ "  if (A.gesturesBound) { return; }"
	+ "  A.gesturesBound = true;"
	+ "  var types = ['pointerdown', 'touchstart', 'mousedown', 'keydown'];"
	+ "  for (var i = 0; i < types.length; i++) {"
	+ "    try {"
	+ "      window.addEventListener(types[i], A.onGesture, { capture: true, passive: true });"
	+ "    } catch (e) {"
	+ "      try { window.addEventListener(types[i], A.onGesture, true); } catch (e2) {}"
	+ "    }"
	+ "  }"
	+ "};"
	+ "A.bindGestures();"
	+ "return 1;"
	+ "})()"
)

# ---------------------------------------------------------------- JS plumbing

static func _js() -> Object:
	# `JavaScriptBridge` only exists on Web builds; look it up through the
	# engine singleton table so the desktop parse never resolves the identifier.
	return Engine.get_singleton("JavaScriptBridge")

static func _to_int(value: Variant, fallback: int = 0) -> int:
	if value == null:
		return fallback
	var kind := typeof(value)
	if kind == TYPE_BOOL:
		return 1 if bool(value) else 0
	if kind == TYPE_INT or kind == TYPE_FLOAT:
		return int(value)
	if kind == TYPE_STRING:
		var text := str(value)
		if text == "true":
			return 1
		if text == "false" or text.is_empty():
			return 0
		if text.is_valid_int():
			return text.to_int()
		return fallback
	return fallback

static func _eval(code: String) -> int:
	if not OS.has_feature("web"):
		return 0
	var js = _js()
	if js == null:
		return 0
	return _to_int(js.eval(code), 0)

# ---------------------------------------------------------------- public API

## Install `window.__ngeAudio` + the gesture listeners. Returns true on Web when
## the helper exists and the browser has an AudioContext constructor.
static func install() -> bool:
	if not OS.has_feature("web"):
		return false
	var js = _js()
	if js == null:
		return false
	return _to_int(js.eval(INSTALL_JS), 0) == 1

## Create (if needed) + resume the AudioContext. Called from GDScript `unlock()`
## as a fallback to the DOM gesture listeners.
static func ensure_running() -> bool:
	return _eval("window.__ngeAudioEnsure ? window.__ngeAudioEnsure() : 0") == 1

## Ship one PCM16 mono buffer (`"bgm"` or a SFX name) as base64.
static func set_pcm(key: String, pcm: PackedByteArray, sample_rate: int = SAMPLE_RATE) -> bool:
	if not OS.has_feature("web") or pcm.is_empty():
		return false
	var b64 := Marshalls.raw_to_base64(pcm)
	var code := "window.__ngeAudioPcm ? window.__ngeAudioPcm(%s, %s, %d) : 0" % [
		JSON.stringify(key), JSON.stringify(b64), sample_rate,
	]
	return _eval(code) == 1

## Mirror gains + muted/paused/music/sfx/unlocked flags into the JS helper.
static func configure(
	master: float,
	music: float,
	sfx: float,
	muted: bool,
	paused: bool,
	music_enabled: bool,
	sfx_enabled: bool,
	unlocked: bool,
) -> bool:
	var code := (
		"(function () { var A = window.__ngeAudio; if (!A) { return 0; } "
		+ "return A.configure(%s, %s, %s, %s, %s, %s, %s, %s); })()"
	) % [
		"%.5f" % master,
		"%.5f" % music,
		"%.5f" % sfx,
		"true" if muted else "false",
		"true" if paused else "false",
		"true" if music_enabled else "false",
		"true" if sfx_enabled else "false",
		"true" if unlocked else "false",
	]
	return _eval(code) == 1

## Reconcile the looping BGM source with the configured flags. Returns true
## when the BGM source is running (audible).
static func sync_bgm() -> bool:
	return _eval("(function () { var A = window.__ngeAudio; if (!A) { return 0; } return A.syncBgm(); })()") == 1

static func stop_bgm() -> bool:
	return _eval("(function () { var A = window.__ngeAudio; if (!A) { return 0; } return A.stopBgm(); })()") == 1

## Fire one one-shot SFX source. Returns true when a source was started.
static func play_sfx(key: String) -> bool:
	var code := "(function () { var A = window.__ngeAudio; if (!A) { return 0; } return A.playSfx(%s); })()" % JSON.stringify(key)
	return _eval(code) == 1
