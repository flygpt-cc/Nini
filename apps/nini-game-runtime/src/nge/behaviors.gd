class_name NgeBehaviors
extends RefCounted
## Whitelisted, data-only behavior interpreter (design §3.3 / §6.1).
##
## A remote pack may only describe behaviors from `NgeConstants.BEHAVIOR_WHITELIST`;
## runtime packs never contribute executable code, and this interpreter never
## instantiates scripts or expressions from pack data. Unknown behavior types
## are logged and ignored — the pack keeps running, the behavior does not.

static func is_allowed(kind: String) -> bool:
	return NgeConstants.BEHAVIOR_WHITELIST.has(kind)

static func _vec(value: Variant, fallback: Vector3 = Vector3.ZERO) -> Vector3:
	if typeof(value) != TYPE_ARRAY or value.size() != 3:
		return fallback
	return Vector3(float(value[0]), float(value[1]), float(value[2]))

## Remember the rest pose once so bob/pulse/orbit can be applied relative to it.
static func bind(entity: Node3D, behaviors: Array) -> void:
	entity.set_meta("nge_base_position", entity.position)
	entity.set_meta("nge_base_scale", entity.scale)
	var normalized: Array = []
	for item in behaviors:
		if typeof(item) != TYPE_DICTIONARY:
			continue
		var kind := str(item.get("type", ""))
		if not is_allowed(kind):
			push_warning("NGE: ignoring non-whitelisted behavior '%s'" % kind)
			continue
		normalized.append(item)
	entity.set_meta("nge_behaviors", normalized)

## Apply one frame of every behavior. Returns events (`{type, entity, ...}`) the
## runtime forwards on the bridge (`collect`, `timer`).
static func apply(entity: Node3D, delta: float, elapsed: float, ctx: Dictionary) -> Array:
	var events: Array = []
	if not entity.has_meta("nge_behaviors"):
		return events
	var behaviors: Array = entity.get_meta("nge_behaviors")
	var base_pos: Vector3 = entity.get_meta("nge_base_position")
	var base_scale: Vector3 = entity.get_meta("nge_base_scale")
	var entity_id := str(entity.name)
	for item in behaviors:
		var behavior: Dictionary = item
		match str(behavior.get("type", "")):
			"spin":
				var speed := deg_to_rad(float(behavior.get("speed_deg", 90.0)))
				entity.rotate_y(speed * delta)
			"bob":
				var amplitude := float(behavior.get("amplitude", 0.25))
				var frequency := float(behavior.get("frequency", 1.0))
				var phase := float(behavior.get("phase", 0.0))
				entity.position = Vector3(
					base_pos.x,
					base_pos.y + amplitude * sin(elapsed * frequency * TAU + phase),
					base_pos.z
				)
			"orbit":
				var center := _vec(behavior.get("center", [0.0, 0.0, 0.0]))
				var radius := float(behavior.get("radius", 2.0))
				var speed := float(behavior.get("speed_rad", 1.0))
				var angle := elapsed * speed + float(behavior.get("phase", 0.0))
				entity.position = Vector3(
					center.x + cos(angle) * radius,
					base_pos.y,
					center.z + sin(angle) * radius
				)
			"pulse":
				var amplitude := float(behavior.get("amplitude", 0.1))
				var frequency := float(behavior.get("frequency", 2.0))
				var factor := 1.0 + amplitude * sin(elapsed * frequency * TAU)
				entity.scale = base_scale * factor
			"move_on_input":
				var input: Vector2 = ctx.get("input", Vector2.ZERO)
				var speed := float(behavior.get("speed", 3.0))
				var moved := entity.position + Vector3(input.x, 0.0, input.y) * speed * delta
				var bounds := float(ctx.get("bounds", 8.0))
				moved.x = clamp(moved.x, -bounds, bounds)
				moved.z = clamp(moved.z, -bounds, bounds)
				entity.position = moved
			"collect":
				var player: Node3D = ctx.get("player", null)
				if player != null and entity.visible:
					var radius := float(behavior.get("radius", 0.8))
					if entity.position.distance_to(player.position) <= radius:
						entity.visible = false
						events.append({"type": "collect", "entity": entity_id})
			"timer":
				var durations: Dictionary = ctx.get("timers", {})
				if not durations.has(entity_id):
					durations[entity_id] = float(behavior.get("seconds", 30.0))
				durations[entity_id] = float(durations[entity_id]) - delta
				ctx["timers"] = durations
				if float(durations[entity_id]) <= 0.0:
					durations[entity_id] = float(behavior.get("seconds", 30.0))
					events.append({"type": "timer", "entity": entity_id})
			"toggle_visible":
				var period := maxf(0.05, float(behavior.get("period", 1.0)))
				entity.visible = fmod(elapsed, period * 2.0) < period
	return events
