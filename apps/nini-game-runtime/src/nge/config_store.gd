class_name NgeConfigStore
extends RefCounted
## Numeric/theme config resolution (design §6.2).
##
## Priority: schema default < pack default (`config/package.json`) < remote
## (`nge.config/1`, already verified + rollout-filtered by the host) < local
## debug override. Only keys declared in the pack's `configSchema` may change;
## an out-of-range / wrong-type value is skipped with a warning, never coerced.

static func _is_number(value: Variant) -> bool:
	return typeof(value) == TYPE_INT or typeof(value) == TYPE_FLOAT

static func _is_integral(value: Variant) -> bool:
	if typeof(value) == TYPE_INT:
		return true
	if typeof(value) == TYPE_FLOAT:
		var f: float = value
		return f == floor(f)
	return false

## Empty string when valid, otherwise the reason (mirrors `configValueError`).
static func value_error(decl: Dictionary, value: Variant) -> String:
	var kind := str(decl.get("type", ""))
	match kind:
		"int":
			if not _is_integral(value):
				return "expected integer"
			var n: float = float(value)
			if decl.has("min") and n < float(decl["min"]):
				return "below min %s" % str(decl["min"])
			if decl.has("max") and n > float(decl["max"]):
				return "above max %s" % str(decl["max"])
			return ""
		"float":
			if not _is_number(value):
				return "expected finite number"
			var n: float = float(value)
			if decl.has("min") and n < float(decl["min"]):
				return "below min %s" % str(decl["min"])
			if decl.has("max") and n > float(decl["max"]):
				return "above max %s" % str(decl["max"])
			return ""
		"bool":
			return "" if typeof(value) == TYPE_BOOL else "expected boolean"
		"string":
			if typeof(value) != TYPE_STRING:
				return "expected string"
			var limit := int(decl.get("maxLength", 512))
			if str(value).length() > limit:
				return "string longer than %d" % limit
			return ""
		"enum":
			if typeof(value) != TYPE_STRING:
				return "expected string enum value"
			var allowed: Variant = decl.get("enum", [])
			if typeof(allowed) == TYPE_ARRAY and allowed.has(str(value)):
				return ""
			return "not in enum"
		_:
			return "unknown schema type"

## `nge.config/1` document gate: DSL, TTL, kill switch for this pack.
static func document_usable(doc: Variant, pack_id: String, now_ms: int) -> Dictionary:
	if typeof(doc) != TYPE_DICTIONARY:
		return {"ok": false, "reason": "config document must be an object"}
	if doc.get("dsl", null) != NgeConstants.CONFIG_DSL:
		return {"ok": false, "reason": "dsl must be %s" % NgeConstants.CONFIG_DSL}
	if doc.has("expiresAt"):
		var expires := str(doc.get("expiresAt", ""))
		var unix := Time.get_unix_time_from_datetime_string(expires) * 1000.0
		if unix > 0.0 and float(now_ms) > unix:
			return {"ok": false, "reason": "config document expired"}
	var killed: Variant = doc.get("killSwitch", null)
	if typeof(killed) == TYPE_DICTIONARY:
		var pack_ids: Variant = killed.get("packIds", [])
		if typeof(pack_ids) == TYPE_ARRAY and pack_ids.has(pack_id):
			return {"ok": false, "reason": "kill switch active for %s" % pack_id}
	return {"ok": true, "reason": ""}

## Resolve the effective config. Returns `{values, warnings, used_last_good}`.
static func resolve(
	schema: Dictionary,
	pack_defaults: Dictionary,
	remote: Dictionary,
	local: Dictionary,
	last_good: Dictionary = {}
) -> Dictionary:
	var values := {}
	var warnings: Array = []
	var used_last_good := false

	# 1. schema default < pack default
	for key in schema.keys():
		var decl: Dictionary = schema[key]
		if decl.has("default") and value_error(decl, decl["default"]).is_empty():
			values[key] = decl["default"]
		if pack_defaults.has(key):
			var pack_error := value_error(decl, pack_defaults[key])
			if pack_error.is_empty():
				values[key] = pack_defaults[key]
			else:
				warnings.append("pack default %s: %s" % [key, pack_error])

	# 2. remote (already verified) — invalid entries fall back to last-known-good.
	for key in remote.keys():
		if not schema.has(key):
			warnings.append("remote key %s is not declared in configSchema" % key)
			continue
		var decl: Dictionary = schema[key]
		var remote_error := value_error(decl, remote[key])
		if remote_error.is_empty():
			values[key] = remote[key]
		else:
			warnings.append("remote %s: %s" % [key, remote_error])
			if last_good.has(key) and value_error(decl, last_good[key]).is_empty():
				values[key] = last_good[key]
				used_last_good = true

	# 3. local debug override
	for key in local.keys():
		if not schema.has(key):
			warnings.append("local key %s is not declared in configSchema" % key)
			continue
		var decl: Dictionary = schema[key]
		var local_error := value_error(decl, local[key])
		if local_error.is_empty():
			values[key] = local[key]
		else:
			warnings.append("local %s: %s" % [key, local_error])

	return {"values": values, "warnings": warnings, "used_last_good": used_last_good}

## Read the pack's `config/package.json` (`nge.pack-config/1`).
static func read_pack_config(pack_root: String, pack_id: String, version: String) -> Dictionary:
	var doc: Variant = NgePackFs.read_json(pack_root.path_join("config/package.json"))
	if typeof(doc) != TYPE_DICTIONARY:
		return {"values": {}, "issues": ["config/package.json missing or invalid"]}
	var issues: Array = []
	if doc.get("dsl", null) != NgeConstants.PACK_CONFIG_DSL:
		issues.append("config dsl must be %s" % NgeConstants.PACK_CONFIG_DSL)
	if str(doc.get("packId", "")) != pack_id:
		issues.append("config packId must be %s" % pack_id)
	if str(doc.get("version", "")) != version:
		issues.append("config version must be %s" % version)
	var values: Variant = doc.get("values", {})
	if typeof(values) != TYPE_DICTIONARY:
		issues.append("config values must be an object")
		values = {}
	return {"values": values, "issues": issues}
