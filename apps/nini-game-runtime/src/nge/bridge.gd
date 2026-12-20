class_name NgeBridge
extends Node
## `nini.hostbridge/1` host bridge (design §3.1).
##
## Transports: stdio lines (desktop host spawns the runtime with `--bridge
## stdio`), `window.postMessage` (Web export), and a plain signal for tests or
## an in-process host. Every frame is validated against the closed message set
## before it is dispatched: unknown types, wrong direction, unknown capability
## bits and oversized frames are rejected, never ignored silently.

signal message_received(message: Dictionary)
signal protocol_error(reason: String)

const MAX_QUEUE := 256
## Only an explicit `http(s)://host[:port]` origin is accepted from the host
## query (`?origin=`); anything else falls back to `window.location.origin`.
const WEB_ORIGIN_RE := "^https?://[A-Za-z0-9.\\-]+(:[0-9]{1,5})?$"

var _stdio_enabled := false
var _web_enabled := false
var _web_parent_origin := "*"
var _running := false
var _thread: Thread = null
var _mutex := Mutex.new()
var _queue: Array = []
var _negotiated := false
var _host_kind := ""
var _host_capabilities := 0
var _last_error := ""

func _ready() -> void:
	set_process(true)

func _exit_tree() -> void:
	stop()

func stop() -> void:
	_running = false
	# The stdio reader thread is normally blocked in OS.read_string_from_stdin().
	# Waiting for it here would hang shutdown whenever the host keeps stdin open
	# (the process is exiting anyway; the OS reclaims the thread).
	_thread = null

# ---------------------------------------------------------------- transports

func attach_stdio() -> void:
	if _stdio_enabled:
		return
	_stdio_enabled = true
	_running = true
	_thread = Thread.new()
	_thread.start(_stdio_loop)

func _stdio_loop() -> void:
	while _running:
		var line := OS.read_string_from_stdin()
		if line.is_empty():
			OS.delay_msec(10)
			continue
		var stripped := line.strip_edges()
		if stripped.is_empty():
			continue
		_mutex.lock()
		if _queue.size() < MAX_QUEUE:
			_queue.append(stripped)
		_mutex.unlock()

## Valid `http(s)://host[:port]` origin (no path/query); used to accept an
## explicit `?origin=` override from the embedding host.
static func valid_origin(value: String) -> bool:
	var text := value.strip_edges()
	if text.is_empty() or text.length() > 128:
		return false
	var re := RegEx.new()
	re.compile(WEB_ORIGIN_RE)
	return re.search(text) != null

## Pick the origin whose `postMessage` frames we accept and target. Priority:
## explicit `?origin=` query (cross-origin dev hosts), then `location.origin`
## (same-origin production iframe), then `*` (file:// standalone page).
func _resolve_web_parent_origin(js: Object, override: String) -> String:
	if valid_origin(override):
		return override.strip_edges()
	var raw: Variant = js.eval(
		"(window.location && window.location.origin) ? window.location.origin : ''"
	)
	var origin := str(raw) if raw != null else ""
	if valid_origin(origin):
		return origin
	return "*"

func attach_web(origin_override: String = "") -> void:
	if _web_enabled or not OS.has_feature("web"):
		return
	_web_enabled = true
	# `JavaScriptBridge` only exists on Web builds; look it up through the
	# engine singleton table so the desktop parse never resolves the identifier.
	var js = Engine.get_singleton("JavaScriptBridge")
	if js == null:
		return
	var window = js.get_interface("window")
	if window == null:
		return
	_web_parent_origin = _resolve_web_parent_origin(js, origin_override)
	var callback = js.create_callback(_on_web_message)
	window.ngeOnHostMessage = callback
	# Only frames from our parent window and from the configured origin reach
	# the bridge. Pack JSON never becomes code, but an unrelated window must
	# still not be able to inject `host.launch` frames.
	js.eval(
		"(function () {" +
		"  var allowedOrigin = " + JSON.stringify(_web_parent_origin) + ";" +
		"  window.addEventListener('message', function (ev) {" +
		"    if (!ev || !ev.data || !ev.data.t || !window.ngeOnHostMessage) return;" +
		"    if (window.parent !== window && ev.source !== window.parent) return;" +
		"    var origin = (typeof ev.origin === 'string') ? ev.origin : '';" +
		"    if (allowedOrigin !== '*' && origin !== allowedOrigin) return;" +
		"    window.ngeOnHostMessage(JSON.stringify(ev.data));" +
		"  });" +
		"})();"
	)

func parent_origin() -> String:
	return _web_parent_origin

func _on_web_message(args: Array) -> void:
	if args.is_empty():
		return
	var raw := str(args[0])
	ingest_line(raw)

func _process(_delta: float) -> void:
	var lines: Array = []
	_mutex.lock()
	if not _queue.is_empty():
		lines = _queue.duplicate()
		_queue.clear()
	_mutex.unlock()
	for line in lines:
		ingest_line(str(line))

# ---------------------------------------------------------------- validation

static func _is_integral(value: Variant) -> bool:
	if typeof(value) == TYPE_INT:
		return true
	if typeof(value) == TYPE_FLOAT:
		var f: float = value
		return f == floor(f)
	return false

static func _valid_capabilities(value: Variant) -> bool:
	if not _is_integral(value):
		return false
	var n: int = int(value)
	return n >= 0 and (n & ~NgeConstants.BRIDGE_ALL_CAPABILITIES) == 0

static func _valid_pack_id(value: Variant) -> bool:
	if typeof(value) != TYPE_STRING:
		return false
	var text: String = value
	if text.is_empty() or text.length() > NgeConstants.PACK_ID_MAX_LENGTH:
		return false
	var first := text.substr(0, 1)
	if first < "a" or first > "z":
		if first < "0" or first > "9":
			return false
	var re := RegEx.new()
	re.compile("^[a-z0-9][a-z0-9._-]*$")
	return re.search(text) != null

## Returns `{"ok": bool, "issues": Array[String]}`.
static func validate_message(raw: Variant, direction: String = "any") -> Dictionary:
	var issues: Array = []
	if typeof(raw) != TYPE_DICTIONARY:
		return {"ok": false, "issues": ["bridge message must be an object"]}
	var msg: Dictionary = raw
	var type_value: Variant = msg.get("t", null)
	if typeof(type_value) != TYPE_STRING:
		return {"ok": false, "issues": ["t is required"]}
	var type: String = type_value
	if direction == "host-to-runtime" and not NgeConstants.HOST_TO_RUNTIME_TYPES.has(type):
		issues.append("%s is not a host->runtime message" % type)
	if direction == "runtime-to-host" and not NgeConstants.RUNTIME_TO_HOST_TYPES.has(type):
		issues.append("%s is not a runtime->host message" % type)
	match type:
		"host.hello":
			if msg.get("protocol", null) != NgeConstants.BRIDGE_PROTOCOL:
				issues.append("protocol must be %s" % NgeConstants.BRIDGE_PROTOCOL)
			if not ["web", "mobile", "desktop", "pico"].has(str(msg.get("host", ""))):
				issues.append("host must be web|mobile|desktop|pico")
			if not ["pico", "ios", "android", "web", "desktop"].has(str(msg.get("platform", ""))):
				issues.append("platform must be pico|ios|android|web|desktop")
			if not _valid_capabilities(msg.get("capabilities", null)):
				issues.append("capabilities must be a known capability bitmask")
		"runtime.hello":
			if msg.get("protocol", null) != NgeConstants.BRIDGE_PROTOCOL:
				issues.append("protocol must be %s" % NgeConstants.BRIDGE_PROTOCOL)
			if msg.get("runtime", null) != "godot":
				issues.append("runtime must be godot")
			if not _valid_capabilities(msg.get("capabilities", null)):
				issues.append("capabilities must be a known capability bitmask")
		"host.launch":
			if not _valid_pack_id(msg.get("packId", null)):
				issues.append("packId must be a valid pack id")
			if not ["play", "room", "spectate"].has(str(msg.get("mode", ""))):
				issues.append("mode must be play|room|spectate")
			if msg.has("roomCode"):
				var code := str(msg.get("roomCode"))
				if code.length() != NgeConstants.ROOM_CODE_LENGTH or not code.is_valid_int():
					issues.append("roomCode must be 6 digits")
			if str(msg.get("mode", "")) == "room" and not msg.has("roomCode"):
				issues.append("room mode needs a roomCode")
		"host.pause", "host.resume", "host.stop":
			pass
		"host.ping", "runtime.pong":
			if not _is_integral(msg.get("ts", null)):
				issues.append("ts must be a number")
		"perf.sample":
			for key in ["fps", "frameMs", "dropped", "refreshHz"]:
				if typeof(msg.get(key, null)) != TYPE_FLOAT and typeof(msg.get(key, null)) != TYPE_INT:
					issues.append("%s must be a number" % key)
		"game.state":
			if not _is_integral(msg.get("tick", null)):
				issues.append("tick must be an integer")
		"game.event":
			if typeof(msg.get("name", null)) != TYPE_STRING or str(msg.get("name", "")).is_empty():
				issues.append("name is required")
		"game.exit":
			if typeof(msg.get("reason", null)) != TYPE_STRING:
				issues.append("reason is required")
		_:
			issues.append("unknown bridge message type: %s" % type)
	return {"ok": issues.is_empty(), "issues": issues}

# ---------------------------------------------------------------- ingest/send

## Validate + dispatch one line from the host. Returns the validation result.
func ingest_line(line: String) -> Dictionary:
	if line.to_utf8_buffer().size() > NgeConstants.BRIDGE_MAX_FRAME_BYTES:
		_last_error = "frame exceeds %d bytes" % NgeConstants.BRIDGE_MAX_FRAME_BYTES
		protocol_error.emit(_last_error)
		return {"ok": false, "issues": [_last_error]}
	var parsed: Variant = JSON.parse_string(line)
	var checked := validate_message(parsed, "host-to-runtime")
	if not checked["ok"]:
		_last_error = "; ".join(checked["issues"])
		protocol_error.emit(_last_error)
		return checked
	var msg: Dictionary = parsed
	if msg["t"] == "host.hello":
		_host_kind = str(msg.get("host", ""))
		_host_capabilities = int(msg.get("capabilities", 0))
		_negotiated = true
		send(runtime_hello())
	elif msg["t"] == "host.ping":
		send(pong(int(msg.get("ts", 0))))
	message_received.emit(msg)
	return checked

## Send one runtime->host frame. Returns `true` when it was valid + written.
func send(message: Dictionary) -> bool:
	var checked := validate_message(message, "runtime-to-host")
	if not checked["ok"]:
		_last_error = "; ".join(checked["issues"])
		protocol_error.emit(_last_error)
		return false
	var serialized := JSON.stringify(message)
	if serialized.to_utf8_buffer().size() > NgeConstants.BRIDGE_MAX_FRAME_BYTES:
		_last_error = "frame exceeds %d bytes" % NgeConstants.BRIDGE_MAX_FRAME_BYTES
		protocol_error.emit(_last_error)
		return false
	if _stdio_enabled:
		print(serialized)
		return true
	if _web_enabled:
		var js = Engine.get_singleton("JavaScriptBridge")
		if js != null:
			# `JSON.stringify` turns the origin into a safe JS string literal.
			# A standalone page (`window.parent === window`) has nobody to post to.
			var target := JSON.stringify(_web_parent_origin)
			js.eval(
				"if (window.parent && window.parent !== window) {" +
				" window.parent.postMessage(" + serialized + ", " + target + ");" +
				"}"
			)
		return true
	return false

func is_negotiated() -> bool:
	return _negotiated

func host_kind() -> String:
	return _host_kind

func host_capabilities() -> int:
	return _host_capabilities

func last_error() -> String:
	return _last_error

# ---------------------------------------------------------------- builders

static func runtime_hello() -> Dictionary:
	return {
		"t": "runtime.hello",
		"protocol": NgeConstants.BRIDGE_PROTOCOL,
		"runtime": "godot",
		"engineVersion": NgeConstants.ENGINE_VERSION,
		"capabilities": NgeConstants.BRIDGE_ALL_CAPABILITIES,
	}

static func pong(ts: int) -> Dictionary:
	return {"t": "runtime.pong", "ts": ts}

static func game_state(tick: int, state: Dictionary) -> Dictionary:
	return {"t": "game.state", "tick": tick, "state": state}

static func game_event(name: String, payload: Dictionary = {}) -> Dictionary:
	var msg := {"t": "game.event", "name": name}
	if not payload.is_empty():
		msg["payload"] = payload
	return msg

static func game_exit(reason: String, outcome: Variant = null) -> Dictionary:
	return {"t": "game.exit", "reason": reason, "outcome": outcome}

static func perf_sample(fps: float, frame_ms: float, dropped: float, refresh_hz: int) -> Dictionary:
	return {
		"t": "perf.sample",
		"fps": fps,
		"frameMs": frame_ms,
		"dropped": dropped,
		"refreshHz": refresh_hz,
	}
