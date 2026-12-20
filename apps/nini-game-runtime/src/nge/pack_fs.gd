class_name NgePackFs
extends RefCounted
## `.ngepack` directory access + integrity checks (design §6.1).
##
## Remote packs are data only: this class reads JSON/manifest files and hashes
## declared payload files. It never opens a file that is not declared in the
## manifest (undeclared files are reported as an issue) and never escapes the
## pack root (paths are validated against the same rule as the contract).

const PATH_RE := "^[A-Za-z0-9][A-Za-z0-9._/-]*$"

static func _valid_path(path: String) -> bool:
	if path.is_empty() or path.length() > 160:
		return false
	if path.begins_with("/") or path.contains("\\") or path.contains(".."):
		return false
	var re := RegEx.new()
	re.compile(PATH_RE)
	if re.search(path) == null:
		return false
	for segment in path.split("/"):
		if segment.is_empty() or segment.begins_with("."):
			return false
	return true

static func read_json(path: String) -> Variant:
	if not FileAccess.file_exists(path):
		return null
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return null
	var parsed: Variant = JSON.parse_string(file.get_as_text())
	file.close()
	return parsed

## Recursively list files under `root` as `/`-separated relative paths, sorted.
static func list_files(root: String) -> Array:
	var out: Array = []
	_walk(root, "", out)
	out.sort()
	return out

static func _walk(root: String, relative: String, out: Array) -> void:
	var dir_path := root if relative.is_empty() else root.path_join(relative)
	var dir := DirAccess.open(dir_path)
	if dir == null:
		return
	dir.list_dir_begin()
	var name := dir.get_next()
	while name != "":
		if not name.begins_with("."):
			var next_relative := name if relative.is_empty() else relative.path_join(name)
			if dir.current_is_dir():
				_walk(root, next_relative, out)
			else:
				out.append(next_relative)
		name = dir.get_next()
	dir.list_dir_end()

static func _is_integral(value: Variant) -> bool:
	if typeof(value) == TYPE_INT:
		return true
	if typeof(value) == TYPE_FLOAT:
		var f: float = value
		return f == floor(f)
	return false

## Contract-level manifest checks the runtime relies on before loading a pack.
## (Full schema validation lives in `@nini/game-contract` / the CLI; this is the
## load-time guard so a tampered or truncated manifest never reaches the loader.)
static func validate_manifest(raw: Variant) -> Dictionary:
	var issues: Array = []
	if typeof(raw) != TYPE_DICTIONARY:
		return {"ok": false, "issues": ["manifest must be an object"]}
	var manifest: Dictionary = raw
	if manifest.get("dsl", null) != NgeConstants.PACK_DSL:
		issues.append("dsl must be %s" % NgeConstants.PACK_DSL)
	var id_value := str(manifest.get("id", ""))
	var id_re := RegEx.new()
	id_re.compile("^[a-z0-9][a-z0-9._-]*$")
	if id_value.is_empty() or id_value.length() > NgeConstants.PACK_ID_MAX_LENGTH or id_re.search(id_value) == null:
		issues.append("invalid id")
	var version := str(manifest.get("version", ""))
	var ver_re := RegEx.new()
	ver_re.compile("^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?$")
	if ver_re.search(version) == null:
		issues.append("invalid version")
	if str(manifest.get("title", "")).is_empty():
		issues.append("title is required")
	if str(manifest.get("engineVersion", "")).is_empty():
		issues.append("engineVersion is required")
	var entry := str(manifest.get("entry", ""))
	if not _valid_path(entry):
		issues.append("entry must be a safe relative path")
	var files: Variant = manifest.get("files", null)
	if typeof(files) != TYPE_ARRAY or files.is_empty():
		issues.append("files must be a non-empty array")
	else:
		var entry_decl: Variant = null
		for item in files:
			if typeof(item) != TYPE_DICTIONARY:
				issues.append("files[] entries must be objects")
				continue
			var path := str(item.get("path", ""))
			if not _valid_path(path):
				issues.append("unsafe file path %s" % path)
			if path == entry:
				entry_decl = item
		if entry_decl == null:
			issues.append("entry %s is not declared in files" % entry)
		elif str(entry_decl.get("kind", "")) != "scene":
			issues.append("entry must be a scene file")
	var platforms: Variant = manifest.get("platforms", null)
	if typeof(platforms) != TYPE_DICTIONARY or platforms.is_empty():
		issues.append("platforms must declare at least one variant")
	return {"ok": issues.is_empty(), "issues": issues}

## Verify every declared file exists with the declared size + sha256, and that
## no undeclared payload file sits in the pack directory.
static func verify_files(root: String, manifest: Dictionary) -> Array:
	var issues: Array = []
	var declared := {}
	var files: Variant = manifest.get("files", [])
	if typeof(files) == TYPE_ARRAY:
		for item in files:
			if typeof(item) != TYPE_DICTIONARY:
				continue
			var path := str(item.get("path", ""))
			declared[path] = item
			var full := root.path_join(path)
			if not FileAccess.file_exists(full):
				issues.append("missing file: %s" % path)
				continue
			var size := FileAccess.open(full, FileAccess.READ).get_length()
			if size != int(item.get("size", -1)):
				issues.append("size mismatch: %s" % path)
			if FileAccess.get_sha256(full) != str(item.get("sha256", "")):
				issues.append("hash mismatch: %s" % path)
	for path in list_files(root):
		if path == "manifest.json" or path == "manifest.sig":
			continue
		if not declared.has(path):
			issues.append("undeclared file: %s" % path)
	return issues

## Entry scene for `platform`, falling back to `manifest.entry`.
static func resolve_entry(manifest: Dictionary, platform: String) -> String:
	var platforms: Variant = manifest.get("platforms", {})
	if typeof(platforms) == TYPE_DICTIONARY and platforms.has(platform):
		var variant: Variant = platforms[platform]
		if typeof(variant) == TYPE_DICTIONARY and variant.has("entry"):
			var variant_entry := str(variant["entry"])
			if _valid_path(variant_entry):
				return variant_entry
	var fallback := str(manifest.get("entry", ""))
	if _valid_path(fallback):
		return fallback
	return ""

## Platform variant quality tier (`low` / `medium` / `high`), default `low`.
static func variant_quality(manifest: Dictionary, platform: String) -> String:
	var platforms: Variant = manifest.get("platforms", {})
	if typeof(platforms) == TYPE_DICTIONARY and platforms.has(platform):
		var variant: Variant = platforms[platform]
		if typeof(variant) == TYPE_DICTIONARY:
			var quality := str(variant.get("quality", "low"))
			if ["low", "medium", "high"].has(quality):
				return quality
	return "low"

## Platform variant shadow / post-fx switches (design §4.2 defaults are off/minimal).
static func variant_shadow(manifest: Dictionary, platform: String) -> bool:
	var platforms: Variant = manifest.get("platforms", {})
	if typeof(platforms) == TYPE_DICTIONARY and platforms.has(platform):
		var variant: Variant = platforms[platform]
		if typeof(variant) == TYPE_DICTIONARY:
			return bool(variant.get("shadow", false))
	return false

static func variant_max_post_fx(manifest: Dictionary, platform: String) -> int:
	var platforms: Variant = manifest.get("platforms", {})
	if typeof(platforms) == TYPE_DICTIONARY and platforms.has(platform):
		var variant: Variant = platforms[platform]
		if typeof(variant) == TYPE_DICTIONARY:
			return int(variant.get("maxPostFx", 0))
	return 0
