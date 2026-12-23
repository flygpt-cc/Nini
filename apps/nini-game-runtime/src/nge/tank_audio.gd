class_name NgeTankAudio
extends Node
## Procedural audio for the Copper Bay tank pack (data-driven, no audio assets).
##
## Every sound is synthesized from a spec in the pack's `gameplay.audio.sounds`
## JSON (`f0`, `f1`, `duration`, `decay`, `gain`, `noise`, `wave`) into a 16-bit
## mono `AudioStreamWAV`; the ambient engine hum (`audio.bgm`) is a looped low
## drone. Parameters come from data only — this script never reads a file.
##
## Desktop / PICO play through `AudioStreamPlayer`; Web reuses the existing
## `NgeAudioWebBridge` (window.__ngeAudio) so the browser WebAudio path and its
## no-op fallback off Web stay identical to the zhaoyun pack (T1344).

const SR := 44100
const SFX_POOL_SIZE := 8

var _cfg: Dictionary = {}
var _sounds: Dictionary = {}
var _sfx_map: Dictionary = {}
var _streams: Dictionary = {}
var _bgm_stream: AudioStreamWAV = null
var _bgm_player: AudioStreamPlayer = null
var _sfx_players: Array = []
var _sfx_index := 0
var _master := 0.85
var _sfx_gain := 0.9
var _music_gain := 0.32
var _music_enabled := true
var _sfx_enabled := true
var _muted := false
var _paused := false
var _unlocked := false
var _built := false
var _web_installed := false
var _web_tried := false
var _web_bgm_playing := false
var _sfx_play_count := 0
var _bgm_start_count := 0

func _ready() -> void:
	_ensure_nodes()
	set_process(false)

func _ensure_nodes() -> void:
	if _bgm_player == null:
		_bgm_player = AudioStreamPlayer.new()
		_bgm_player.name = "TankBgmPlayer"
		add_child(_bgm_player)
	if _sfx_players.is_empty():
		for i in SFX_POOL_SIZE:
			var player := AudioStreamPlayer.new()
			player.name = "TankSfxPlayer%d" % i
			add_child(player)
			_sfx_players.append(player)

# ---------------------------------------------------------------- setup

func setup(audio_cfg: Dictionary, config: Dictionary = {}) -> void:
	_ensure_nodes()
	_cfg = audio_cfg.duplicate(true)
	_master = clampf(float(_cfg.get("masterVolume", 0.85)), 0.0, 1.5)
	_sfx_gain = clampf(float(_cfg.get("sfxVolume", 0.9)), 0.0, 1.5)
	_music_gain = clampf(float(_cfg.get("musicVolume", 0.32)), 0.0, 1.5)
	_music_enabled = bool(config.get("music", true))
	_sfx_enabled = bool(config.get("sfx", true))
	var sounds_variant: Variant = _cfg.get("sounds", {})
	if typeof(sounds_variant) == TYPE_DICTIONARY:
		_sounds = sounds_variant
	var map_variant: Variant = _cfg.get("sfxMap", {})
	if typeof(map_variant) == TYPE_DICTIONARY:
		_sfx_map = map_variant
	_build_streams()
	_refresh_playback()
	_apply_volume()

func apply_config(config: Dictionary) -> void:
	_music_enabled = bool(config.get("music", _music_enabled))
	_sfx_enabled = bool(config.get("sfx", _sfx_enabled))
	_refresh_playback()
	_apply_volume()

func _build_streams() -> void:
	_streams.clear()
	for key in _sounds.keys():
		var spec_variant: Variant = _sounds[key]
		if typeof(spec_variant) != TYPE_DICTIONARY:
			continue
		_streams[str(key)] = synth_wav(str(key), spec_variant)
	var bgm_variant: Variant = _cfg.get("bgm", {})
	if typeof(bgm_variant) == TYPE_DICTIONARY and not (bgm_variant as Dictionary).is_empty():
		_bgm_stream = synth_bgm(bgm_variant)
	_built = true
	if _bgm_player != null:
		_bgm_player.stream = _bgm_stream
	if OS.has_feature("web"):
		_web_ensure_audio()
		_web_upload_buffers()

# ---------------------------------------------------------------- synthesis

static func _chars_to_seed(text: String) -> int:
	var value := 2166136261
	for index in text.length():
		value = ((value ^ text.unicode_at(index)) * 16777619) & 0x7fffffff
	return value

## Synthesize one SFX spec (`f0`, `f1`, `duration`, `decay`, `gain`, `noise`,
## `wave`) into an `AudioStreamWAV` (16-bit mono PCM at 44.1 kHz).
static func synth_wav(name: String, spec: Dictionary) -> AudioStreamWAV:
	var f0 := float(spec.get("f0", 440.0))
	var f1 := float(spec.get("f1", 220.0))
	var duration := clampf(float(spec.get("duration", 0.2)), 0.02, 2.0)
	var decay := maxf(0.5, float(spec.get("decay", 10.0)))
	var gain := clampf(float(spec.get("gain", 0.8)), 0.0, 1.5)
	var noise_mix := clampf(float(spec.get("noise", 0.0)), 0.0, 1.0)
	var wave := str(spec.get("wave", "sine"))
	var frames := int(round(SR * duration))
	var data := PackedByteArray()
	data.resize(frames * 2)
	var phase := 0.0
	var rng := _chars_to_seed(name) | 1
	var peak := 0.0
	var samples := PackedFloat32Array()
	samples.resize(frames)
	for i in frames:
		var t := float(i) / float(SR)
		var k := float(i) / float(maxi(1, frames))
		var freq := f0 * pow(maxf(0.01, f1 / maxf(0.01, f0)), k)
		phase += TAU * freq / float(SR)
		var tone := 0.0
		match wave:
			"saw":
				var p := fmod(phase, TAU) / TAU
				tone = 2.0 * p - 1.0
			"square":
				tone = 1.0 if fmod(phase, TAU) < PI else -1.0
			"triangle":
				var p2 := fmod(phase, TAU) / TAU
				tone = 4.0 * absf(p2 - 0.5) - 1.0
			_:
				tone = sin(phase)
		rng = (rng * 1103515245 + 12345) & 0x7fffffff
		var noise := float(rng) / 1073741823.5 - 1.0
		var attack := 1.0 - exp(-t * 420.0)
		var env := attack * exp(-t * decay)
		var value := (tone * (1.0 - noise_mix) + noise * noise_mix) * env * gain
		# soft clip keeps every SFX unclipped (peak stays below 0.95)
		value = value / (1.0 + absf(value))
		samples[i] = value
		peak = maxf(peak, absf(value))
	var scale := 1.0
	if peak > 0.9:
		scale = 0.9 / peak
	for i in frames:
		var v := int(round(clampf(samples[i] * scale, -1.0, 1.0) * 32767.0))
		data.encode_s16(i * 2, v)
	var stream := AudioStreamWAV.new()
	stream.format = AudioStreamWAV.FORMAT_16_BITS
	stream.mix_rate = SR
	stream.stereo = false
	stream.data = data
	return stream

## Looped ambient engine hum (`f0`, `f1`, `duration`, `gain`, `wobble`).
static func synth_bgm(spec: Dictionary) -> AudioStreamWAV:
	var f0 := float(spec.get("f0", 52.0))
	var f1 := float(spec.get("f1", 78.0))
	var duration := clampf(float(spec.get("duration", 1.5)), 0.5, 4.0)
	var gain := clampf(float(spec.get("gain", 0.22)), 0.0, 1.0)
	var wobble := clampf(float(spec.get("wobble", 0.35)), 0.0, 1.0)
	# Snap frequencies to whole cycles over the loop so the seam is continuous.
	var frames := int(round(SR * duration))
	var cycles0 := maxf(1.0, round(f0 * duration))
	var cycles1 := maxf(1.0, round(f1 * duration))
	var data := PackedByteArray()
	data.resize(frames * 2)
	for i in frames:
		var t := float(i) / float(SR)
		var k := float(i) / float(frames)
		var a := sin(TAU * cycles0 * k)
		var b := sin(TAU * cycles1 * k + 0.8)
		var lfo := 1.0 - wobble * 0.5 + wobble * 0.5 * sin(TAU * k)
		var value := (a * 0.6 + b * 0.4) * lfo * gain
		value = value / (1.0 + absf(value))
		data.encode_s16(i * 2, int(round(clampf(value, -1.0, 1.0) * 32767.0)))
	var stream := AudioStreamWAV.new()
	stream.format = AudioStreamWAV.FORMAT_16_BITS
	stream.mix_rate = SR
	stream.stereo = false
	stream.data = data
	stream.loop_mode = AudioStreamWAV.LOOP_FORWARD
	stream.loop_begin = 0
	stream.loop_end = frames
	return stream

# ---------------------------------------------------------------- web bridge

func _web_audio_active() -> bool:
	return OS.has_feature("web") and _web_installed

func _web_ensure_audio() -> bool:
	if not OS.has_feature("web"):
		return false
	if _web_installed:
		return true
	if _web_tried:
		return false
	_web_tried = true
	if not NgeAudioWebBridge.install():
		push_warning("NgeTankAudio: WebAudio helper unavailable; falling back to AudioStreamPlayer")
		return false
	_web_installed = true
	return true

func _web_upload_buffers() -> void:
	if not _web_audio_active():
		return
	if _bgm_stream != null:
		if not NgeAudioWebBridge.set_pcm("bgm", _bgm_stream.data, SR):
			push_warning("NgeTankAudio: WebAudio BGM upload failed; falling back to AudioStreamPlayer")
			_web_installed = false
			_web_bgm_playing = false
			return
	for key in _streams.keys():
		var stream: AudioStreamWAV = _streams[key]
		if stream != null:
			NgeAudioWebBridge.set_pcm("tank_" + str(key), stream.data, SR)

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
				push_warning("NgeTankAudio: WebAudio AudioContext failed to start; falling back to AudioStreamPlayer")
				_web_installed = false
	_refresh_playback()

func set_paused(value: bool) -> void:
	_paused = value
	_refresh_playback()

func set_muted(value: bool) -> void:
	_muted = value
	_refresh_playback()
	_apply_volume()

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
		_bgm_player.volume_db = -80.0 if _muted else linear_to_db(maxf(0.0001, _master * _music_gain))
	for player in _sfx_players:
		player.volume_db = -80.0 if _muted else linear_to_db(maxf(0.0001, _master * _sfx_gain))

func play_sfx(name: String) -> bool:
	if not _unlocked or _muted or not _sfx_enabled:
		return false
	var key := str(_sfx_map.get(name, name))
	if not _streams.has(key):
		return false
	if _web_audio_active():
		_web_configure()
		if not NgeAudioWebBridge.play_sfx("tank_" + key):
			return false
		_sfx_play_count += 1
		return true
	if _sfx_players.is_empty():
		return false
	var player: AudioStreamPlayer = _sfx_players[_sfx_index % _sfx_players.size()]
	_sfx_index += 1
	player.stream = _streams[key]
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

func is_paused() -> bool:
	return _paused

func is_muted() -> bool:
	return _muted

func bgm_stream() -> AudioStreamWAV:
	return _bgm_stream

func sfx_stream(name: String) -> AudioStreamWAV:
	return _streams.get(name, null)

func stats() -> Dictionary:
	return {
		"unlocked": _unlocked,
		"muted": _muted,
		"paused": _paused,
		"musicEnabled": _music_enabled,
		"sfxEnabled": _sfx_enabled,
		"bgmPlaying": is_bgm_playing(),
		"bgmStarts": _bgm_start_count,
		"sfxPlays": _sfx_play_count,
		"sfxCount": _streams.size(),
		"built": _built,
	}
