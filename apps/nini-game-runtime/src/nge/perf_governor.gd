class_name NgePerfGovernor
extends RefCounted
## Frame pacing / refresh-rate / quality degrade decisions (design §4.1–4.3).
## Pure logic: the runtime feeds it samples and applies the returned verdicts.

const LADDER := ["shadows_off", "resolution_0.85", "resolution_0.7", "particles_off", "refresh_down"]

## Pick the highest supported refresh rate that is <= `preferred`; falls back
## to the 72Hz floor when nothing is both supported and <= preferred.
static func choose_refresh_rate(supported: Array, preferred: int = 120) -> int:
	var best := 0
	for rate in NgeConstants.REFRESH_RATES:
		if supported.has(rate) and rate <= preferred and rate > best:
			best = rate
	if best > 0:
		return best
	return NgeConstants.DEFAULT_REFRESH_RATE

static func budget_for(rate: int) -> Dictionary:
	if NgeConstants.PERF_BUDGETS.has(rate):
		return NgeConstants.PERF_BUDGETS[rate]
	return NgeConstants.PERF_BUDGETS[NgeConstants.DEFAULT_REFRESH_RATE]

static func next_lower_rate(rate: int) -> int:
	var index := NgeConstants.REFRESH_RATES.find(rate)
	if index <= 0:
		return 0
	return NgeConstants.REFRESH_RATES[index - 1]

## Evaluate one perf sample against the budget for `rate`.
## sample: `{fps, frame_ms, cpu_ms, render_ms, gpu_ms, dropped_ratio}`
## Returns `{within, issues, downgrade_to}`.
static func evaluate(sample: Dictionary, rate: int) -> Dictionary:
	var budget := budget_for(rate)
	var issues: Array = []
	var frame_ms := float(sample.get("frame_ms", 0.0))
	if frame_ms > float(budget["frame_ms"]):
		issues.append("frame %.2fms > %.2fms" % [frame_ms, float(budget["frame_ms"])])
	if sample.has("cpu_ms") and float(sample["cpu_ms"]) > float(budget["cpu_ms"]):
		issues.append("cpu %.2fms > %.2fms" % [float(sample["cpu_ms"]), float(budget["cpu_ms"])])
	if sample.has("render_ms") and float(sample["render_ms"]) > float(budget["render_ms"]):
		issues.append("render %.2fms > %.2fms" % [float(sample["render_ms"]), float(budget["render_ms"])])
	if sample.has("gpu_ms") and float(sample["gpu_ms"]) > float(budget["gpu_ms"]):
		issues.append("gpu %.2fms > %.2fms" % [float(sample["gpu_ms"]), float(budget["gpu_ms"])])
	if sample.has("dropped_ratio") and float(sample["dropped_ratio"]) > float(budget["max_dropped_ratio"]):
		issues.append(
			"dropped %.3f > %.3f" % [float(sample["dropped_ratio"]), float(budget["max_dropped_ratio"])]
		)
	var within := issues.is_empty()
	var downgrade_to := 0
	if not within:
		downgrade_to = next_lower_rate(rate)
	return {"within": within, "issues": issues, "downgrade_to": downgrade_to}

## Next degrade step after `current` ("" = nothing applied yet). Empty string
## means the ladder is exhausted (stay at 72Hz, surface a heat warning).
static func next_degrade(current: String) -> String:
	if current.is_empty():
		return LADDER[0]
	var index := LADDER.find(current)
	if index < 0 or index + 1 >= LADDER.size():
		return ""
	return LADDER[index + 1]

## Apply an `evaluate()` verdict to the current quality state.
## Returns `{refresh_rate, quality, steps, heat_warning}`.
static func apply_verdict(state: Dictionary, verdict: Dictionary) -> Dictionary:
	var next := state.duplicate()
	var rate := int(next.get("refresh_rate", NgeConstants.DEFAULT_REFRESH_RATE))
	var steps: Array = next.get("steps", [])
	next["heat_warning"] = false
	if verdict.get("within", true):
		return next
	if rate > NgeConstants.DEFAULT_REFRESH_RATE and int(verdict.get("downgrade_to", 0)) > 0:
		var target := int(verdict["downgrade_to"])
		if target < rate:
			next["refresh_rate"] = target
			if not steps.has("refresh_down"):
				steps.append("refresh_down")
	else:
		# At the 72Hz floor: apply the next quality step not yet applied. Only
		# once the whole ladder is spent does another miss raise the heat warning.
		var applied := false
		for step in LADDER:
			if step == "refresh_down":
				continue
			if not steps.has(step):
				steps.append(step)
				applied = true
				break
		if not applied:
			next["heat_warning"] = true
	next["steps"] = steps
	next["quality"] = quality_from_steps(steps)
	return next

static func quality_from_steps(steps: Array) -> String:
	if steps.has("resolution_0.7") or steps.has("particles_off"):
		return "low"
	if steps.has("shadows_off") or steps.has("resolution_0.85"):
		return "medium"
	return "high"

## Static scene-budget check before a scene runs (design §4.3).
## scene: parsed `nge.scene/1` JSON document.
static func check_scene_budget(scene: Dictionary) -> Array:
	var issues: Array = []
	var entities: Variant = scene.get("entities", [])
	if typeof(entities) != TYPE_ARRAY:
		return ["scene.entities must be an array"]
	var triangles := 0
	var mesh_count := 0
	var lights := 0
	var particles := 0
	var colors := {}
	for entity in entities:
		if typeof(entity) != TYPE_DICTIONARY:
			continue
		if entity.has("mesh"):
			mesh_count += 1
			var mesh := str(entity.get("mesh", ""))
			if entity.has("triangles"):
				triangles += int(entity["triangles"])
			elif NgeConstants.PRIMITIVE_TRIANGLES.has(mesh):
				triangles += int(NgeConstants.PRIMITIVE_TRIANGLES[mesh])
		if entity.has("light"):
			lights += 1
		if entity.has("particles"):
			particles += int(entity.get("particles", 0))
		if entity.has("color"):
			colors[str(entity["color"])] = true
	var budgets: Dictionary = NgeConstants.SCENE_BUDGETS
	if triangles > int(budgets["max_triangles"]):
		issues.append("triangles %d > %d" % [triangles, int(budgets["max_triangles"])])
	if mesh_count > int(budgets["max_draw_calls"]):
		issues.append("draw calls %d > %d" % [mesh_count, int(budgets["max_draw_calls"])])
	if colors.size() > int(budgets["max_materials"]):
		issues.append("materials %d > %d" % [colors.size(), int(budgets["max_materials"])])
	if lights > int(budgets["max_lights"]):
		issues.append("lights %d > %d" % [lights, int(budgets["max_lights"])])
	if particles > int(budgets["max_particles"]):
		issues.append("particles %d > %d" % [particles, int(budgets["max_particles"])])
	if scene.has("post_fx"):
		var post_fx: Variant = scene["post_fx"]
		if typeof(post_fx) == TYPE_ARRAY and post_fx.size() > int(budgets["max_post_fx"]):
			issues.append("post-fx %d > %d" % [post_fx.size(), int(budgets["max_post_fx"])])
	return issues
