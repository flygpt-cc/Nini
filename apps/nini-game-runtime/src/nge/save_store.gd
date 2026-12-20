class_name NgeSaveStore
extends RefCounted
## `nge.save/1` + `nge.replay/1` (design §6.3).
##
##   save hash   = sha256(canonicalJson(save without `hash`))
##   replay hash = sha256(prevHash + canonicalJson({tick, input, stateHash}))
##
## `canonical_json()` mirrors `packages/nini-game-contract/src/canonical.ts`
## (sorted keys, no whitespace, integral numbers without `.0`) so a save
## written here verifies against the TypeScript contract byte-for-byte.

const ZERO_HASH := "0000000000000000000000000000000000000000000000000000000000000000"

static func _number_text(value: float) -> String:
	if not is_finite(value):
		return "null"
	if value == floor(value) and abs(value) < 9007199254740992.0:
		return str(int(value))
	return str(value)

static func canonical_json(value: Variant) -> String:
	match typeof(value):
		TYPE_NIL:
			return "null"
		TYPE_BOOL:
			return "true" if value else "false"
		TYPE_INT:
			return str(value)
		TYPE_FLOAT:
			return _number_text(value)
		TYPE_STRING, TYPE_STRING_NAME:
			return JSON.stringify(str(value))
		TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY:
			var parts: Array = []
			for item in value:
				parts.append(canonical_json(item))
			return "[" + ",".join(parts) + "]"
		TYPE_DICTIONARY:
			var keys: Array = []
			for key in value.keys():
				keys.append(str(key))
			keys.sort()
			var parts: Array = []
			for key in keys:
				parts.append(JSON.stringify(key) + ":" + canonical_json(value[key]))
			return "{" + ",".join(parts) + "}"
		_:
			return JSON.stringify(str(value))

static func sha256_text(text: String) -> String:
	var ctx := HashingContext.new()
	ctx.start(HashingContext.HASH_SHA256)
	ctx.update(text.to_utf8_buffer())
	return ctx.finish().hex_encode()

static func _now_iso() -> String:
	var stamp := Time.get_datetime_string_from_system(true, false)
	if not stamp.ends_with("Z"):
		stamp += "Z"
	return stamp

static func compute_save_hash(body: Dictionary) -> String:
	return sha256_text(canonical_json(body))

## input: `{engine_version, pack_id, pack_version, pack_hash, seed, tick, snapshot, created_at?, parent_hash?}`
static func create_save(input: Dictionary) -> Dictionary:
	var body := {
		"dsl": NgeConstants.SAVE_DSL,
		"engineVersion": str(input.get("engine_version", NgeConstants.ENGINE_VERSION)),
		"packId": str(input.get("pack_id", "")),
		"packVersion": str(input.get("pack_version", "")),
		"packHash": str(input.get("pack_hash", "")),
		"seed": int(input.get("seed", 0)),
		"tick": int(input.get("tick", 0)),
		"createdAt": str(input.get("created_at", _now_iso())),
		"snapshot": input.get("snapshot", {}),
	}
	if input.has("parent_hash"):
		body["parentHash"] = str(input["parent_hash"])
	var doc := body.duplicate()
	doc["hash"] = compute_save_hash(body)
	return doc

static func validate_save(doc: Variant) -> Dictionary:
	var issues: Array = []
	if typeof(doc) != TYPE_DICTIONARY:
		return {"ok": false, "issues": ["save must be an object"]}
	if doc.get("dsl", null) != NgeConstants.SAVE_DSL:
		issues.append("dsl must be %s" % NgeConstants.SAVE_DSL)
	for key in ["engineVersion", "packId", "packVersion", "packHash", "createdAt", "hash"]:
		if typeof(doc.get(key, null)) != TYPE_STRING:
			issues.append("%s must be a string" % key)
	if not doc.has("snapshot"):
		issues.append("snapshot is required")
	if not _is_integral(doc.get("seed", null)):
		issues.append("seed must be an integer")
	if not _is_integral(doc.get("tick", null)) or int(doc.get("tick", -1)) < 0:
		issues.append("tick must be a non-negative integer")
	if not issues.is_empty():
		return {"ok": false, "issues": issues}
	var body: Dictionary = doc.duplicate()
	body.erase("hash")
	var expected := compute_save_hash(body)
	if expected != str(doc.get("hash", "")):
		issues.append("save hash mismatch")
	return {"ok": issues.is_empty(), "issues": issues}

static func _is_integral(value: Variant) -> bool:
	if typeof(value) == TYPE_INT:
		return true
	if typeof(value) == TYPE_FLOAT:
		var f: float = value
		return f == floor(f)
	return false

## Compatibility of a loaded save with the pack that is about to run.
## Returns `{compatible, reason}`; an incompatible save is surfaced, never applied.
static func compatibility(
	save: Dictionary,
	pack_id: String,
	pack_version: String,
	pack_hash: String,
	engine_version: String = NgeConstants.ENGINE_VERSION
) -> Dictionary:
	if str(save.get("packId", "")) != pack_id:
		return {"compatible": false, "reason": "save belongs to pack %s" % str(save.get("packId", ""))}
	if str(save.get("packHash", "")) != pack_hash:
		return {"compatible": false, "reason": "save packHash does not match the active pack"}
	if str(save.get("packVersion", "")) != pack_version:
		return {"compatible": false, "reason": "save packVersion %s != %s" % [str(save.get("packVersion", "")), pack_version]}
	if str(save.get("engineVersion", "")).get_slice(".", 0) != engine_version.get_slice(".", 0):
		return {"compatible": false, "reason": "save engine major differs"}
	return {"compatible": true, "reason": ""}

static func save_path(base_dir: String, pack_id: String) -> String:
	return base_dir.path_join("saves").path_join("%s.save.json" % pack_id)

static func write_save(base_dir: String, pack_id: String, doc: Dictionary) -> bool:
	var path := save_path(base_dir, pack_id)
	DirAccess.make_dir_recursive_absolute(path.get_base_dir())
	var text := canonical_json(doc)
	if text.to_utf8_buffer().size() > NgeConstants.SAVE_MAX_BYTES:
		return false
	var file := FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		return false
	file.store_string(text)
	file.close()
	return true

static func read_save(base_dir: String, pack_id: String) -> Variant:
	var path := save_path(base_dir, pack_id)
	if not FileAccess.file_exists(path):
		return null
	return NgePackFs.read_json(path)

# ------------------------------------------------------------------- replay

## input: `{engine_version, pack_id, pack_version, pack_hash, seed, initial_hash?}`
static func create_replay(input: Dictionary) -> Dictionary:
	return {
		"dsl": NgeConstants.REPLAY_DSL,
		"engineVersion": str(input.get("engine_version", NgeConstants.ENGINE_VERSION)),
		"packId": str(input.get("pack_id", "")),
		"packVersion": str(input.get("pack_version", "")),
		"packHash": str(input.get("pack_hash", "")),
		"seed": int(input.get("seed", 0)),
		"initialHash": str(input.get("initial_hash", ZERO_HASH)),
		"entries": [],
	}

static func replay_tip_hash(replay: Dictionary) -> String:
	var entries: Array = replay.get("entries", [])
	if entries.is_empty():
		return str(replay.get("initialHash", ZERO_HASH))
	return str(entries[entries.size() - 1].get("hash", ZERO_HASH))

static func replay_entry_hash(prev_hash: String, tick: int, input: Variant, state_hash: String) -> String:
	var body := {"tick": tick, "input": input, "stateHash": state_hash}
	return sha256_text(prev_hash + canonical_json(body))

static func append_replay_entry(replay: Dictionary, tick: int, input: Variant, state_hash: String) -> Dictionary:
	var entries: Array = replay.get("entries", []).duplicate()
	if entries.size() >= NgeConstants.REPLAY_MAX_ENTRIES:
		return replay
	var prev_hash := replay_tip_hash(replay)
	var hash := replay_entry_hash(prev_hash, tick, input, state_hash)
	entries.append({"tick": tick, "input": input, "stateHash": state_hash, "hash": hash})
	var next := replay.duplicate()
	next["entries"] = entries
	return next

## Verify the whole chain; returns `{ok, issues, first_bad_index}`.
static func verify_replay(replay: Variant) -> Dictionary:
	if typeof(replay) != TYPE_DICTIONARY:
		return {"ok": false, "issues": ["replay must be an object"], "first_bad_index": -1}
	var issues: Array = []
	if replay.get("dsl", null) != NgeConstants.REPLAY_DSL:
		issues.append("dsl must be %s" % NgeConstants.REPLAY_DSL)
	var prev := str(replay.get("initialHash", ZERO_HASH))
	var entries: Variant = replay.get("entries", [])
	if typeof(entries) != TYPE_ARRAY:
		return {"ok": false, "issues": issues + ["entries must be an array"], "first_bad_index": -1}
	var first_bad := -1
	for index in entries.size():
		var entry: Variant = entries[index]
		if typeof(entry) != TYPE_DICTIONARY:
			first_bad = index
			issues.append("entry %d must be an object" % index)
			break
		var expected := replay_entry_hash(
			prev, int(entry.get("tick", 0)), entry.get("input", null), str(entry.get("stateHash", ""))
		)
		if expected != str(entry.get("hash", "")):
			first_bad = index
			issues.append("entry %d hash mismatch" % index)
			break
		prev = expected
	return {"ok": issues.is_empty(), "issues": issues, "first_bad_index": first_bad}
