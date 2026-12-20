extends SceneTree
## Render the pack's procedural hard-techno BGM + SFX to WAV files for analysis.
##
##   godot --headless --path apps/nini-game-runtime -s res://scripts/render_audio.gd
##
## Writes `build/audio/bgm-hardtechno-<bpm>.wav` and `build/audio/sfx-<name>.wav`
## (16-bit mono 44.1 kHz) next to `.wav` decoded through the same
## `NgeAudioSynth` helpers the runtime uses. `scripts/audio-analysis.mjs` then
## measures peak / RMS / clipping / BPM / loop seam. Exits 0 when rendered.

const PACK_DIR := "res://builtin_packs/com.nini.game.zhaoyun-rescue"

var failures: Array = []
var passed := 0

func _check(name: String, condition: bool, detail: String = "") -> void:
	if condition:
		passed += 1
		print("RENDER ok   %s%s" % [name, "" if detail.is_empty() else " — " + detail])
	else:
		failures.append(name)
		print("RENDER FAIL %s%s" % [name, "" if detail.is_empty() else " — " + detail])

func _initialize() -> void:
	var scene: Variant = NgePackFs.read_json(PACK_DIR.path_join("scenes/main.json"))
	if typeof(scene) != TYPE_DICTIONARY:
		print("RENDER FAIL cannot read scene")
		quit(1)
		return
	var gameplay: Dictionary = scene["gameplay"]
	var audio_cfg: Dictionary = gameplay["audio"]
	var pack_cfg: Dictionary = NgePackFs.read_json(PACK_DIR.path_join("config/package.json"))
	var config_values: Dictionary = pack_cfg.get("values", {})
	var bpm := NgeAudioSynth.effective_bpm(audio_cfg, int(config_values.get("bpm", 0)))
	var out_dir := ProjectSettings.globalize_path("res://build/audio")
	DirAccess.make_dir_recursive_absolute(out_dir)
	# build/ holds exported output + rendered WAVs; keep Godot from importing them
	# into the project (otherwise these WAVs would be packed into index.pck).
	var ignore_file := FileAccess.open(ProjectSettings.globalize_path("res://build/.gdignore"), FileAccess.WRITE)
	if ignore_file != null:
		ignore_file.close()
	var bgm := NgeAudioSynth.render_bgm_wav(audio_cfg, bpm)
	var bgm_path := out_dir.path_join("bgm-hardtechno-%d.wav" % bpm)
	_check("write bgm wav", _write_wav(bgm_path, bgm), bgm_path)
	var bgm_stats := NgeAudioSynth.analyze_stream(bgm)
	print("AUDIO bgm bpm=%d frames=%d duration=%.4f peak=%.4f rms=%.4f clipped=%d seam=%.4f maxAdjacent=%.4f loop_mode=%d" % [
		bpm, int(bgm_stats["frames"]), float(bgm_stats["durationSeconds"]), float(bgm_stats["peak"]),
		float(bgm_stats["rms"]), int(bgm_stats["clipped"]), float(bgm_stats["loopSeamDelta"]),
		float(bgm_stats["maxAdjacentDelta"]), bgm.loop_mode,
	])
	for name in NgeAudioSynth.SFX_NAMES:
		var sfx := NgeAudioSynth.render_sfx_wav(str(name), audio_cfg)
		var sfx_path := out_dir.path_join("sfx-%s.wav" % str(name))
		_write_wav(sfx_path, sfx)
		var st := NgeAudioSynth.analyze_stream(sfx)
		print("AUDIO sfx %s frames=%d duration=%.4f peak=%.4f rms=%.4f clipped=%d" % [
			str(name), int(st["frames"]), float(st["durationSeconds"]), float(st["peak"]),
			float(st["rms"]), int(st["clipped"]),
		])
		_check("sfx %s loud + unclipped" % str(name), float(st["peak"]) > 0.05 and float(st["peak"]) <= 0.95 and float(st["rms"]) > 0.03 and int(st["clipped"]) == 0)
	_check("bgm loud + unclipped", float(bgm_stats["peak"]) <= 0.95 and float(bgm_stats["rms"]) > 0.08 and int(bgm_stats["clipped"]) == 0)
	print("RENDER SUMMARY passed=%d failed=%d" % [passed, failures.size()])
	if failures.is_empty():
		quit(0)
	else:
		quit(1)

func _write_wav(path: String, stream: AudioStreamWAV) -> bool:
	var pcm := stream.data
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		return false
	var header := PackedByteArray()
	header.resize(44)
	header.encode_u32(0, 0x46464952) # "RIFF"
	header.encode_u32(4, 36 + pcm.size())
	header.encode_u32(8, 0x45564157) # "WAVE"
	header.encode_u32(12, 0x20746d66) # "fmt "
	header.encode_u32(16, 16)
	header.encode_u16(20, 1) # PCM
	header.encode_u16(22, 1) # mono
	header.encode_u32(24, stream.mix_rate)
	header.encode_u32(28, stream.mix_rate * 2)
	header.encode_u16(32, 2)
	header.encode_u16(34, 16)
	header.encode_u32(36, 0x61746164) # "data"
	header.encode_u32(40, pcm.size())
	file.store_buffer(header)
	file.store_buffer(pcm)
	file.close()
	return true
