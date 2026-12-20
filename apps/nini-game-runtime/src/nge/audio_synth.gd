class_name NgeAudioSynth
extends Node
## Procedural hard-techno audio engine for data-driven NGE action packs.
##
## No external audio assets are shipped: the BGM loop (hard techno, ~158 BPM by
## default) and every SFX are synthesized in GDScript into 16-bit PCM
## `AudioStreamWAV` buffers. The tempo, step patterns, note sequence and gains
## come from the pack's `gameplay.audio` JSON (and the `music` / `sfx` / `bpm`
## config keys), so a remote pack stays data-only.
##
## Web note: browsers only let an AudioContext start after a user gesture.
## `unlock()` is called by the action game on the first touch / mouse / key and
## starts playback; `muted` / `paused` / `music` / `sfx` are runtime switches.
##
## Web playback (T1344): Godot 4.8's own Web AudioWorklet mixer outputs zero
## samples on this export, so on Web the PCM is played by the browser's native
## WebAudio API through `NgeAudioWebBridge` (base64 PCM -> AudioBuffer ->
## AudioBufferSourceNode), while desktop / PICO keep the original
## `AudioStreamPlayer` path. If the WebAudio helper cannot be installed the
## synth falls back to the Godot AudioStreamPlayer path with a warning.

const SR := 44100
const SFX_NAMES := [
	"attack", "hit", "kill", "hurt", "dodge", "pickup", "baby_rescue",
	"sword_pickup", "boss_spawn", "boss_phase", "zhangfei", "victory",
	"defeat", "ui",
]
const SFX_POOL_SIZE := 8

var _cfg: Dictionary = {}
var _bpm := 158
var _root_note := 33
var _music_enabled := true
var _sfx_enabled := true
var _muted := false
var _paused := false
var _unlocked := false
var _master := 0.92
var _music_gain := 0.72
var _sfx_gain := 0.9
var _bgm_player: AudioStreamPlayer
var _sfx_players: Array = []
var _sfx_index := 0
var _bgm_stream: AudioStreamWAV = null
var _sfx_streams: Dictionary = {}
var _built := false
var _bgm_start_count := 0
var _sfx_play_count := 0
var _web_installed := false
var _web_install_tried := false
var _web_bgm_playing := false

func _ready() -> void:
	_ensure_nodes()
	set_process(false)

func _ensure_nodes() -> void:
	if _bgm_player == null:
		_bgm_player = AudioStreamPlayer.new()
		_bgm_player.name = "BgmPlayer"
		add_child(_bgm_player)
	if _sfx_players.is_empty():
		for i in SFX_POOL_SIZE:
			var player := AudioStreamPlayer.new()
			player.name = "SfxPlayer%d" % i
			add_child(player)
			_sfx_players.append(player)

# ---------------------------------------------------------------- config

static func effective_bpm(audio_cfg: Dictionary, override_bpm: int = 0) -> int:
	var raw := override_bpm
	if raw <= 0:
		raw = int(round(float(audio_cfg.get("bpm", 158))))
	return clampi(raw, 120, 200)

## Setup from pack data + resolved config. Rebuilds streams when bpm changes.
func setup(audio_cfg: Dictionary, config: Dictionary = {}) -> void:
	_ensure_nodes()
	_cfg = audio_cfg.duplicate(true)
	_master = clampf(float(_cfg.get("masterVolume", 0.92)), 0.0, 1.5)
	_music_gain = clampf(float(_cfg.get("musicVolume", 0.72)), 0.0, 1.5)
	_sfx_gain = clampf(float(_cfg.get("sfxVolume", 0.9)), 0.0, 1.5)
	_root_note = int(_cfg.get("rootNote", 33))
	_music_enabled = bool(config.get("music", true))
	_sfx_enabled = bool(config.get("sfx", true))
	var next_bpm := effective_bpm(_cfg, int(config.get("bpm", 0)))
	if next_bpm != _bpm or _bgm_stream == null or not _built:
		_bpm = next_bpm
		_build_streams()
	_refresh_playback()
	_apply_volume()

func apply_config(config: Dictionary) -> void:
	_music_enabled = bool(config.get("music", _music_enabled))
	_sfx_enabled = bool(config.get("sfx", _sfx_enabled))
	var next_bpm := effective_bpm(_cfg, int(config.get("bpm", 0)))
	if next_bpm != _bpm:
		_bpm = next_bpm
		_build_streams()
	_refresh_playback()
	_apply_volume()

func _build_streams() -> void:
	_bgm_stream = render_bgm_wav(_cfg, _bpm)
	_sfx_streams.clear()
	for name in SFX_NAMES:
		_sfx_streams[name] = render_sfx_wav(str(name), _cfg)
	_built = true
	if _bgm_player != null:
		_bgm_player.stream = _bgm_stream
	if OS.has_feature("web"):
		_web_ensure_audio()
		_web_upload_buffers()

# ---------------------------------------------------------------- web audio

func _web_audio_active() -> bool:
	return OS.has_feature("web") and _web_installed

func _web_ensure_audio() -> bool:
	if not OS.has_feature("web"):
		return false
	if _web_installed:
		return true
	if _web_install_tried:
		return false
	_web_install_tried = true
	if not NgeAudioWebBridge.install():
		push_warning("NgeAudioSynth: WebAudio helper unavailable; falling back to Godot AudioStreamPlayer")
		return false
	_web_installed = true
	return true

## Ship the synthesized PCM16 (BGM loop + 14 SFX) to the JS WebAudio helper.
func _web_upload_buffers() -> void:
	if not _web_audio_active():
		return
	if _bgm_stream != null:
		if not NgeAudioWebBridge.set_pcm("bgm", _bgm_stream.data, SR):
			push_warning("NgeAudioSynth: WebAudio BGM upload failed; falling back to Godot AudioStreamPlayer")
			_web_installed = false
			_web_bgm_playing = false
			return
	for key in _sfx_streams.keys():
		var stream: AudioStreamWAV = _sfx_streams[key]
		if stream != null:
			NgeAudioWebBridge.set_pcm(str(key), stream.data, SR)

func _web_configure() -> void:
	NgeAudioWebBridge.configure(
		_master,
		_music_gain,
		_sfx_gain,
		_muted,
		_paused,
		_music_enabled,
		_sfx_enabled,
		_unlocked,
	)

func _web_sync() -> void:
	_web_configure()
	var was_playing := _web_bgm_playing
	var playing := NgeAudioWebBridge.sync_bgm()
	if playing and not was_playing:
		_bgm_start_count += 1
	_web_bgm_playing = playing

# ---------------------------------------------------------------- playback

func unlock() -> void:
	if _unlocked:
		return
	_unlocked = true
	if OS.has_feature("web"):
		if _web_ensure_audio():
			if not NgeAudioWebBridge.ensure_running():
				push_warning("NgeAudioSynth: WebAudio AudioContext failed to start; falling back to Godot AudioStreamPlayer")
				_web_installed = false
	_resume_web_audio()
	_refresh_playback()

func _resume_web_audio() -> void:
	if not OS.has_feature("web"):
		return
	if _web_audio_active():
		# The browser WebAudio helper owns the AudioContext on Web (it is created
		# and resumed inside a real gesture); nudging Godot's own AudioContext
		# (silent on this export) would do nothing.
		return
	var js = Engine.get_singleton("JavaScriptBridge")
	if js == null:
		return
	# Fallback path only: Godot's Web audio driver resumes its AudioContext on
	# input; this is a best-effort nudge + canvas focus so keyboard input
	# reaches the game.
	js.eval(
		"(function(){try{if(typeof GodotAudio!=='undefined'&&GodotAudio.ctx&&GodotAudio.ctx.state!=='running'){GodotAudio.ctx.resume();}}catch(e){}" +
		"try{var c=document.getElementById('canvas');if(c&&c.focus){c.focus();}}catch(e){}})()"
	)

func set_muted(value: bool) -> void:
	_muted = value
	_refresh_playback()
	_apply_volume()

func is_muted() -> bool:
	return _muted

func set_paused(value: bool) -> void:
	_paused = value
	_refresh_playback()

func is_paused() -> bool:
	return _paused

func set_music_enabled(value: bool) -> void:
	_music_enabled = value
	_refresh_playback()

func set_sfx_enabled(value: bool) -> void:
	_sfx_enabled = value

func _refresh_playback() -> void:
	if _web_audio_active():
		_web_sync()
		return
	if _bgm_player == null or _bgm_stream == null:
		return
	var want := _unlocked and _music_enabled and not _muted and not _paused
	if want:
		if _bgm_player.stream != _bgm_stream:
			_bgm_player.stream = _bgm_stream
		_bgm_player.stream_paused = false
		if not _bgm_player.playing:
			_bgm_player.play()
			_bgm_start_count += 1
	else:
		if _bgm_player.playing:
			if _paused or _muted:
				_bgm_player.stream_paused = true
			else:
				_bgm_player.stop()

func _apply_volume() -> void:
	if _web_audio_active():
		_web_configure()
		return
	if _bgm_player != null:
		if _muted:
			_bgm_player.volume_db = -80.0
		else:
			_bgm_player.volume_db = linear_to_db(maxf(0.0001, _master * _music_gain))
	for player in _sfx_players:
		if _muted:
			player.volume_db = -80.0
		else:
			player.volume_db = linear_to_db(maxf(0.0001, _master * _sfx_gain))

func play_bgm() -> void:
	_refresh_playback()

func stop_bgm() -> void:
	if _web_audio_active():
		NgeAudioWebBridge.stop_bgm()
		_web_bgm_playing = false
		return
	if _bgm_player != null:
		_bgm_player.stop()

func play_sfx(name: String) -> bool:
	if not _unlocked or _muted or not _sfx_enabled:
		return false
	var key := str(_cfg.get("sfx", {}).get(name, name))
	if not _sfx_streams.has(key):
		return false
	if _web_audio_active():
		_web_configure()
		if not NgeAudioWebBridge.play_sfx(key):
			return false
		_sfx_play_count += 1
		return true
	if _sfx_players.is_empty():
		return false
	var player: AudioStreamPlayer = _sfx_players[_sfx_index % _sfx_players.size()]
	_sfx_index += 1
	player.stream = _sfx_streams[key]
	_apply_volume()
	player.play()
	_sfx_play_count += 1
	return true

func is_unlocked() -> bool:
	return _unlocked

func is_bgm_playing() -> bool:
	if _web_audio_active():
		return _web_bgm_playing
	if _bgm_player == null:
		return false
	return _bgm_player.playing and not _bgm_player.stream_paused

func current_bpm() -> int:
	return _bpm

func bgm_stream() -> AudioStreamWAV:
	return _bgm_stream

func sfx_stream(name: String) -> AudioStreamWAV:
	return _sfx_streams.get(name, null)

func stats() -> Dictionary:
	return {
		"bpm": _bpm,
		"musicEnabled": _music_enabled,
		"sfxEnabled": _sfx_enabled,
		"muted": _muted,
		"paused": _paused,
		"unlocked": _unlocked,
		"bgmPlaying": is_bgm_playing(),
		"bgmStarts": _bgm_start_count,
		"sfxPlays": _sfx_play_count,
		"sfxCount": _sfx_streams.size(),
		"bgmSamples": int(round(44100.0 * 60.0 / float(_bpm) * float(_cfg.get("beatsPerBar", 4)) * float(_cfg.get("bars", 4)))),
	}

# ---------------------------------------------------------------- mixing helpers

static func _next_noise(rng_state: int) -> int:
	return (rng_state * 1103515245 + 12345) & 0x7fffffff

static func _noise01(rng_state: int) -> float:
	return float(rng_state) / 1073741823.5 - 1.0

static func _midi_hz(note: int) -> float:
	return 440.0 * pow(2.0, float(note - 69) / 12.0)

static func _soft_clip(value: float) -> float:
	var v := value / (1.0 + absf(value))
	return v

static func _write(buf: PackedFloat32Array, idx: int, value: float) -> int:
	var n := buf.size()
	buf[idx] += value
	idx += 1
	if idx >= n:
		idx = 0
	return idx

static func _mix_kick(buf: PackedFloat32Array, start: int, accent: float, sr: int, gain: float = 0.82) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var dur := int(float(sr) * 0.36)
	var phase := 0.0
	var rng := 918273 + start
	var inv_sr := 1.0 / float(sr)
	for i in dur:
		var t := float(i) * inv_sr
		var freq := 46.0 + 138.0 * exp(-t * 34.0)
		phase += TAU * freq * inv_sr
		var body := sin(phase) * exp(-t * 8.2)
		var drive := body * 2.6
		drive = drive / (1.0 + absf(drive)) * 1.95
		var click := 0.0
		if i < 180:
			rng = _next_noise(rng)
			click = _noise01(rng) * exp(-float(i) / 55.0) * 0.6
		idx = _write(buf, idx, (drive * gain + click) * accent * 0.9)

static func _mix_hat(buf: PackedFloat32Array, start: int, sr: int, dur_s: float, decay: float, amp: float, metal_hz: float) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var dur := int(float(sr) * dur_s)
	var rng := 24681357 + start * 7
	var prev := 0.0
	var inv_sr := 1.0 / float(sr)
	for i in dur:
		var t := float(i) * inv_sr
		rng = _next_noise(rng)
		var noise := _noise01(rng)
		var hp := noise - prev
		prev = noise
		var metal := 0.65 + 0.35 * sin(TAU * metal_hz * t)
		idx = _write(buf, idx, hp * exp(-t * decay) * metal * amp)

static func _mix_clap(buf: PackedFloat32Array, start: int, sr: int, amp: float, tone_hz: float, dur_s: float) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var dur := int(float(sr) * dur_s)
	var rng := 13579246 + start * 11
	var prev := 0.0
	var inv_sr := 1.0 / float(sr)
	for i in dur:
		var t := float(i) * inv_sr
		rng = _next_noise(rng)
		var noise := _noise01(rng)
		var hp := noise - prev
		prev = noise
		var flam := 0.55 + 0.45 * absf(sin(TAU * 33.0 * t))
		var tone := sin(TAU * tone_hz * t) * 0.55
		idx = _write(buf, idx, (hp * flam * 0.62 + tone) * exp(-t * 17.0) * amp)

static func _mix_riser(buf: PackedFloat32Array, start: int, length: int, sr: int, amp: float) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var rng := 56565656 + start
	var prev := 0.0
	var inv := 1.0 / float(maxi(1, length))
	for i in length:
		var t := float(i) * inv
		rng = _next_noise(rng)
		var noise := _noise01(rng)
		var hp := noise - prev
		prev = noise
		var sweep := 0.4 + 0.6 * sin(TAU * (200.0 + 2400.0 * t) * (float(i) / float(sr)))
		idx = _write(buf, idx, hp * sweep * t * t * amp)

static func _mix_impact(buf: PackedFloat32Array, start: int, sr: int, amp: float) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var dur := int(float(sr) * 0.5)
	var phase := 0.0
	var rng := 777777 + start
	var inv_sr := 1.0 / float(sr)
	for i in dur:
		var t := float(i) * inv_sr
		var freq := 30.0 + 95.0 * exp(-t * 18.0)
		phase += TAU * freq * inv_sr
		var body := sin(phase) * exp(-t * 5.5)
		var drive := body * 3.0
		drive = drive / (1.0 + absf(drive)) * 1.8
		rng = _next_noise(rng)
		var noise := _noise01(rng) * exp(-t * 26.0) * 0.4
		idx = _write(buf, idx, (drive + noise) * amp)

static func _mix_acid_note(buf: PackedFloat32Array, start: int, freq: float, gate_samples: int, sr: int, cutoff_base: float, cutoff_env: float, resonance: float, amp: float) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var phase := 0.0
	var band := 0.0
	var low := 0.0
	var inv_sr := 1.0 / float(sr)
	var q := clampf(resonance, 0.05, 0.9)
	var fcoef := 0.0
	var base_hz := 140.0 + cutoff_base * 1700.0
	var env_hz := cutoff_env * 5200.0
	for i in gate_samples:
		var t := float(i) * inv_sr
		if i % 8 == 0:
			var cutoff := clampf(base_hz + env_hz * exp(-t * 17.0), 40.0, float(sr) * 0.22)
			fcoef = clampf(2.0 * sin(PI * cutoff * inv_sr), 0.01, 1.2)
		phase += freq * inv_sr
		if phase >= 1.0:
			phase -= floor(phase)
		var saw := 2.0 * phase - 1.0
		var square := 1.0 if phase < 0.5 else -1.0
		var x := saw * 0.78 + square * 0.32
		low += fcoef * band
		var high := x - low - q * band
		band += fcoef * high
		var env := (1.0 - exp(-t * 320.0)) * exp(-t * 7.0)
		var out := clampf(low * 1.35, -1.2, 1.2)
		out = out / (1.0 + absf(out))
		idx = _write(buf, idx, out * env * amp)

static func _mix_reese(buf: PackedFloat32Array, freq: float, detune: float, beat_samples: int, sr: int, amp: float) -> void:
	var n := buf.size()
	var inv_sr := 1.0 / float(sr)
	var p1 := 0.0
	var p2 := 0.0
	var f1 := freq * (1.0 - detune)
	var f2 := freq * (1.0 + detune)
	var low := 0.0
	for i in n:
		p1 += f1 * inv_sr
		if p1 >= 1.0:
			p1 -= floor(p1)
		p2 += f2 * inv_sr
		if p2 >= 1.0:
			p2 -= floor(p2)
		var x := (2.0 * p1 - 1.0) * 0.55 + (2.0 * p2 - 1.0) * 0.55
		low += 0.055 * (x - low)
		var since_beat := float(i % maxi(1, beat_samples)) * inv_sr
		var pump := 0.42 + 0.58 * exp(-since_beat * 5.5)
		buf[i] += low * pump * amp

static func _mix_stab(buf: PackedFloat32Array, start: int, freqs: Array, dur_s: float, sr: int, amp: float) -> void:
	var n := buf.size()
	var idx := posmod(start, n)
	var dur := int(float(sr) * dur_s)
	var inv_sr := 1.0 / float(sr)
	var phases: Array = []
	for f in freqs:
		phases.append(0.0)
	for i in dur:
		var t := float(i) * inv_sr
		var env := (1.0 - exp(-t * 420.0)) * exp(-t * 9.5)
		var total := 0.0
		for j in freqs.size():
			var p: float = float(phases[j]) + float(freqs[j]) * inv_sr
			if p >= 1.0:
				p -= floor(p)
			phases[j] = p
			var saw := 2.0 * p - 1.0
			var sq := 1.0 if p < 0.5 else -1.0
			total += saw * 0.6 + sq * 0.4
		total = total / float(maxi(1, freqs.size()))
		var drive := total * 1.6
		drive = drive / (1.0 + absf(drive)) * 1.4
		idx = _write(buf, idx, drive * env * amp)

static func _mix_tone(buf: PackedFloat32Array, start: int, dur_s: float, f0: float, f1: float, wave: String, amp: float, decay: float, drive: float, attack: float, sr: int) -> void:
	var n := buf.size()
	if n <= 0:
		return
	var idx := posmod(start, n)
	var dur := int(float(sr) * dur_s)
	var inv_sr := 1.0 / float(sr)
	var phase := 0.0
	for i in dur:
		var t := float(i) * inv_sr
		var u := float(i) / float(maxi(1, dur))
		var freq := f0 + (f1 - f0) * u
		phase += freq * inv_sr
		if phase >= 1.0:
			phase -= floor(phase)
		var s := 0.0
		match wave:
			"square":
				s = 1.0 if phase < 0.5 else -1.0
			"tri":
				s = 4.0 * absf(phase - 0.5) - 1.0
			"saw":
				s = 2.0 * phase - 1.0
			_:
				s = sin(TAU * phase)
		if drive > 0.0:
			var d := s * (1.0 + drive * 3.0)
			s = d / (1.0 + absf(d)) * 1.5
		var env := 1.0
		if attack > 0.0:
			env = minf(1.0, t / attack)
		env *= exp(-t * decay)
		idx = _write(buf, idx, s * env * amp)

static func _mix_noise_burst(buf: PackedFloat32Array, start: int, dur_s: float, amp: float, decay: float, highpass: bool, sr: int) -> void:
	var n := buf.size()
	if n <= 0:
		return
	var idx := posmod(start, n)
	var dur := int(float(sr) * dur_s)
	var inv_sr := 1.0 / float(sr)
	var rng := 31415926 + start * 3
	var prev := 0.0
	for i in dur:
		var t := float(i) * inv_sr
		rng = _next_noise(rng)
		var noise := _noise01(rng)
		var v := noise
		if highpass:
			v = noise - prev
			prev = noise
		idx = _write(buf, idx, v * exp(-t * decay) * amp)

# ---------------------------------------------------------------- BGM render

## Synthesize one seamless hard-techno loop (4 bars / 16 beats at `bpm`).
static func render_bgm_samples(cfg: Dictionary, bpm_override: int = 0) -> PackedFloat32Array:
	var bpm := float(effective_bpm(cfg, bpm_override))
	var sr := SR
	var steps_per_beat := maxi(1, int(cfg.get("stepsPerBeat", 4)))
	var beats_per_bar := maxi(1, int(cfg.get("beatsPerBar", 4)))
	var bars := maxi(1, int(cfg.get("bars", 4)))
	var total_steps := steps_per_beat * beats_per_bar * bars
	var step_samples := maxi(1, int(round(float(sr) * 60.0 / bpm / float(steps_per_beat))))
	var loop_len := step_samples * total_steps
	var buf := PackedFloat32Array()
	buf.resize(loop_len)
	buf.fill(0.0)
	var root_note := int(cfg.get("rootNote", 33))
	var beat_samples := step_samples * steps_per_beat

	# 1) distorted four-on-the-floor kick (every beat)
	var kick_steps: Array = cfg.get("kickSteps", [])
	var kick_accent: Array = cfg.get("kickAccent", [])
	if kick_steps.is_empty():
		for s in range(0, total_steps, steps_per_beat):
			kick_steps.append(s)
	for k in kick_steps.size():
		var step := int(kick_steps[k])
		var accent := 1.0
		if not kick_accent.is_empty():
			accent = float(kick_accent[k % kick_accent.size()])
		_mix_kick(buf, step * step_samples, accent, sr)

	# 2) offbeat open hat (8th offbeats)
	var open_steps: Array = cfg.get("openHatSteps", [])
	for step_v in open_steps:
		_mix_hat(buf, int(step_v) * step_samples, sr, 0.17, 21.0, 0.30, 9300.0)

	# 3) 16th closed hats with accent pattern
	var hat_pattern: Array = cfg.get("hatPattern", [])
	for step in total_steps:
		var amp := 0.42
		if not hat_pattern.is_empty():
			amp = float(hat_pattern[step % hat_pattern.size()])
		if amp <= 0.02:
			continue
		_mix_hat(buf, step * step_samples, sr, 0.045, 105.0, amp * 0.27, 11200.0)

	# 4) clap / snare on beats 2 & 4 + snare fill at the end of the loop
	var clap_steps: Array = cfg.get("clapSteps", [])
	if clap_steps.is_empty():
		for s in range(0, total_steps, steps_per_beat):
			if (s / steps_per_beat) % 2 == 1:
				clap_steps.append(s)
	for step_v in clap_steps:
		_mix_clap(buf, int(step_v) * step_samples, sr, 0.55, 185.0, 0.22)
	var fill_steps: Array = cfg.get("snareFillSteps", [])
	for step_v in fill_steps:
		_mix_clap(buf, int(step_v) * step_samples, sr, 0.42, 260.0, 0.12)

	# 5) acid bass line + Reese sub (root note, loop-periodic)
	var bass_pattern: Array = cfg.get("bassPattern", [])
	var cutoff_base := float(cfg.get("acidCutoffBase", 0.055))
	var cutoff_env := float(cfg.get("acidCutoffEnv", 0.55))
	var resonance := float(cfg.get("acidResonance", 0.32))
	var gate := int(float(step_samples) * 0.86)
	for step in total_steps:
		var semi := 0
		if not bass_pattern.is_empty():
			semi = int(bass_pattern[step % bass_pattern.size()])
		var freq := _midi_hz(root_note + semi)
		_mix_acid_note(buf, step * step_samples, freq, gate, sr, cutoff_base, cutoff_env, resonance, 0.40)
	_mix_reese(buf, _midi_hz(root_note), float(cfg.get("reeseDetune", 0.009)), beat_samples, sr, 0.30)

	# 6) dark stab / lead chords
	var stabs: Array = cfg.get("stabs", [])
	for item in stabs:
		if typeof(item) != TYPE_DICTIONARY:
			continue
		var step := int(item.get("step", 0))
		var notes: Array = item.get("notes", [0, 7])
		var freqs: Array = []
		for note_v in notes:
			freqs.append(_midi_hz(root_note + 12 + int(note_v)))
		_mix_stab(buf, step * step_samples, freqs, float(item.get("length", 0.3)), sr, 0.20)

	# 7) industrial noise riser + impact fill (last bar)
	var riser: Variant = cfg.get("riser", {})
	if typeof(riser) == TYPE_DICTIONARY:
		var start_step := int(riser.get("startStep", total_steps - 8))
		var end_step := int(riser.get("endStep", total_steps))
		var span := maxi(1, (end_step - start_step) * step_samples)
		_mix_riser(buf, start_step * step_samples, span, sr, 0.34)
		_mix_impact(buf, start_step * step_samples, sr, 0.42)

	# master: soft clip + normalize peak into 0.92 (no digital clipping)
	var peak := 0.0
	for i in loop_len:
		var v := tanh_like(buf[i])
		buf[i] = v
		peak = maxf(peak, absf(v))
	if peak > 0.92:
		var scale := 0.92 / peak
		for i in loop_len:
			buf[i] *= scale
	return buf

static func tanh_like(value: float) -> float:
	# Fast soft saturation, unity slope near zero, asymptote ~1.25.
	if value > 3.0:
		return 1.25
	if value < -3.0:
		return -1.25
	var v := value
	var v2 := v * v
	return v * (27.0 + v2) / (27.0 + 9.0 * v2)

static func samples_to_pcm16(samples: PackedFloat32Array) -> PackedByteArray:
	var out := PackedByteArray()
	out.resize(samples.size() * 2)
	for i in samples.size():
		var v := clampf(samples[i], -1.0, 1.0)
		out.encode_s16(i * 2, int(round(v * 32766.0)))
	return out

static func pcm_to_stream(pcm: PackedByteArray, loop: bool) -> AudioStreamWAV:
	var stream := AudioStreamWAV.new()
	stream.format = AudioStreamWAV.FORMAT_16_BITS
	stream.mix_rate = SR
	stream.stereo = false
	stream.data = pcm
	var frames := pcm.size() / 2
	if loop:
		stream.loop_mode = AudioStreamWAV.LOOP_FORWARD
		stream.loop_begin = 0
		stream.loop_end = frames
	else:
		stream.loop_mode = AudioStreamWAV.LOOP_DISABLED
	return stream

static func render_bgm_wav(cfg: Dictionary, bpm_override: int = 0) -> AudioStreamWAV:
	var samples := render_bgm_samples(cfg, bpm_override)
	return pcm_to_stream(samples_to_pcm16(samples), true)

# ---------------------------------------------------------------- SFX render

static func _sfx_buffer(seconds: float) -> PackedFloat32Array:
	var buf := PackedFloat32Array()
	buf.resize(int(float(SR) * seconds))
	buf.fill(0.0)
	return buf

static func render_sfx_samples(name: String, _cfg: Dictionary = {}) -> PackedFloat32Array:
	var sr := SR
	var buf: PackedFloat32Array
	match name:
		"attack":
			buf = _sfx_buffer(0.22)
			_mix_tone(buf, 0, 0.16, 720.0, 180.0, "saw", 0.55, 18.0, 1.2, 0.004, sr)
			_mix_tone(buf, 0, 0.12, 1900.0, 420.0, "square", 0.22, 26.0, 0.4, 0.002, sr)
			_mix_noise_burst(buf, 0, 0.14, 0.42, 26.0, true, sr)
		"hit":
			buf = _sfx_buffer(0.16)
			_mix_kick(buf, 0, 1.0, sr, 0.9)
			_mix_noise_burst(buf, 0, 0.08, 0.5, 60.0, false, sr)
			_mix_tone(buf, 0, 0.09, 260.0, 80.0, "square", 0.3, 34.0, 1.0, 0.001, sr)
		"kill":
			buf = _sfx_buffer(0.30)
			_mix_tone(buf, 0, 0.26, 880.0, 110.0, "saw", 0.5, 12.0, 1.4, 0.003, sr)
			_mix_kick(buf, 0, 0.9, sr, 0.7)
			_mix_noise_burst(buf, int(sr * 0.03), 0.2, 0.45, 20.0, true, sr)
		"hurt":
			buf = _sfx_buffer(0.24)
			_mix_tone(buf, 0, 0.22, 180.0, 60.0, "square", 0.6, 14.0, 1.5, 0.002, sr)
			_mix_noise_burst(buf, 0, 0.16, 0.4, 24.0, false, sr)
		"dodge":
			buf = _sfx_buffer(0.18)
			_mix_noise_burst(buf, 0, 0.16, 0.45, 12.0, true, sr)
			_mix_tone(buf, 0, 0.14, 300.0, 1400.0, "saw", 0.28, 16.0, 0.6, 0.004, sr)
		"pickup":
			buf = _sfx_buffer(0.14)
			_mix_tone(buf, 0, 0.07, 660.0, 660.0, "square", 0.4, 18.0, 0.8, 0.001, sr)
			_mix_tone(buf, int(sr * 0.06), 0.08, 990.0, 1320.0, "square", 0.4, 16.0, 0.8, 0.001, sr)
		"baby_rescue":
			buf = _sfx_buffer(0.6)
			_mix_tone(buf, 0, 0.5, 523.25, 523.25, "tri", 0.32, 5.0, 0.6, 0.004, sr)
			_mix_tone(buf, int(sr * 0.08), 0.46, 659.25, 659.25, "tri", 0.32, 5.0, 0.6, 0.004, sr)
			_mix_tone(buf, int(sr * 0.16), 0.42, 783.99, 783.99, "saw", 0.22, 5.5, 1.0, 0.004, sr)
			_mix_kick(buf, 0, 0.6, sr, 0.6)
			_mix_noise_burst(buf, int(sr * 0.18), 0.3, 0.25, 10.0, true, sr)
		"sword_pickup":
			buf = _sfx_buffer(0.55)
			_mix_tone(buf, 0, 0.5, 1568.0, 2093.0, "saw", 0.32, 6.0, 1.1, 0.002, sr)
			_mix_tone(buf, 0, 0.45, 2093.0, 3136.0, "tri", 0.22, 7.0, 0.3, 0.002, sr)
			_mix_noise_burst(buf, 0, 0.32, 0.28, 9.0, true, sr)
			_mix_kick(buf, 0, 0.55, sr, 0.7)
		"boss_spawn":
			buf = _sfx_buffer(0.9)
			_mix_impact(buf, 0, sr, 0.9)
			_mix_tone(buf, 0, 0.8, 110.0, 55.0, "saw", 0.42, 3.5, 1.6, 0.01, sr)
			_mix_noise_burst(buf, 0, 0.6, 0.32, 5.5, true, sr)
		"boss_phase":
			buf = _sfx_buffer(0.5)
			_mix_tone(buf, 0, 0.2, 440.0, 440.0, "square", 0.42, 9.0, 1.1, 0.002, sr)
			_mix_tone(buf, int(sr * 0.22), 0.26, 587.33, 587.33, "square", 0.42, 9.0, 1.1, 0.002, sr)
			_mix_kick(buf, int(sr * 0.22), 0.9, sr, 0.7)
		"zhangfei":
			buf = _sfx_buffer(0.5)
			_mix_tone(buf, 0, 0.45, 150.0, 90.0, "saw", 0.55, 5.0, 1.8, 0.01, sr)
			_mix_noise_burst(buf, 0, 0.42, 0.35, 6.0, false, sr)
			_mix_kick(buf, 0, 1.0, sr, 0.7)
		"victory":
			buf = _sfx_buffer(1.1)
			_mix_kick(buf, 0, 1.0, sr, 0.8)
			_mix_kick(buf, int(sr * 0.38), 0.9, sr, 0.7)
			_mix_kick(buf, int(sr * 0.76), 0.9, sr, 0.7)
			_mix_tone(buf, 0, 0.34, 523.25, 523.25, "saw", 0.32, 5.0, 1.0, 0.004, sr)
			_mix_tone(buf, int(sr * 0.19), 0.34, 659.25, 659.25, "saw", 0.32, 5.0, 1.0, 0.004, sr)
			_mix_tone(buf, int(sr * 0.38), 0.34, 783.99, 783.99, "saw", 0.32, 5.0, 1.0, 0.004, sr)
			_mix_tone(buf, int(sr * 0.57), 0.5, 1046.5, 1046.5, "saw", 0.34, 4.0, 1.0, 0.004, sr)
			_mix_noise_burst(buf, int(sr * 0.76), 0.32, 0.3, 7.0, true, sr)
		"defeat":
			buf = _sfx_buffer(1.0)
			_mix_impact(buf, 0, sr, 0.8)
			_mix_tone(buf, 0, 0.95, 330.0, 55.0, "saw", 0.48, 2.8, 1.5, 0.01, sr)
			_mix_noise_burst(buf, 0, 0.7, 0.3, 4.5, false, sr)
		"ui":
			buf = _sfx_buffer(0.06)
			_mix_tone(buf, 0, 0.05, 1320.0, 1320.0, "square", 0.35, 40.0, 0.5, 0.001, sr)
		_:
			buf = _sfx_buffer(0.12)
			_mix_tone(buf, 0, 0.1, 880.0, 440.0, "saw", 0.35, 24.0, 0.8, 0.002, sr)
	var peak := 0.0
	for i in buf.size():
		var v := tanh_like(buf[i] * 1.1)
		buf[i] = v
		peak = maxf(peak, absf(v))
	if peak > 0.88:
		var scale := 0.88 / peak
		for i in buf.size():
			buf[i] *= scale
	return buf

static func render_sfx_wav(name: String, cfg: Dictionary = {}) -> AudioStreamWAV:
	var samples := render_sfx_samples(name, cfg)
	return pcm_to_stream(samples_to_pcm16(samples), false)

# ---------------------------------------------------------------- analysis

## Decode a 16-bit mono PCM WAV stream into float `[-1, 1]` samples.
static func decode_pcm16(stream: AudioStreamWAV) -> PackedFloat32Array:
	var data := stream.data
	var frames := data.size() / 2
	var out := PackedFloat32Array()
	out.resize(frames)
	for i in frames:
		out[i] = float(data.decode_s16(i * 2)) / 32768.0
	return out

## Peak / RMS / clipping / loop-seam statistics for tests and the report.
static func analyze_stream(stream: AudioStreamWAV) -> Dictionary:
	var samples := decode_pcm16(stream)
	var n := samples.size()
	if n == 0:
		return {"empty": true}
	var peak := 0.0
	var sum_sq := 0.0
	var clipped := 0
	var max_adj := 0.0
	var prev := samples[0]
	for i in n:
		var v := samples[i]
		var a := absf(v)
		if a > peak:
			peak = a
		var vi := int(round(v * 32768.0))
		if vi >= 32767 or vi <= -32768:
			clipped += 1
		sum_sq += v * v
		if i > 0:
			var d := absf(v - prev)
			if d > max_adj:
				max_adj = d
		prev = v
	var rms := sqrt(sum_sq / float(n))
	var seam := absf(samples[0] - samples[n - 1])
	return {
		"empty": false,
		"frames": n,
		"durationSeconds": float(n) / float(SR),
		"peak": peak,
		"rms": rms,
		"clipped": clipped,
		"maxAdjacentDelta": max_adj,
		"loopSeamDelta": seam,
		"loopSeamRatio": seam / maxf(1e-6, max_adj),
	}
