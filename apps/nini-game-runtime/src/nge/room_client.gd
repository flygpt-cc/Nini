class_name NgeRoomClient
extends Node
## Client for `nini-game-room` (`apps/nini-game-room`, `nge.room/1`).
##
## Frames are the same JSON the TypeScript/Python sides use:
##   room.create     {name, maxPlayers, mode?}
##   room.join       {code, name}
##   room.reconnect  {code, seatToken}
##   room.leave      {}
##   room.start      {}
##   room.relay      {kind, payload, seq}
##   room.ping       {ts}
## Only the host may send authoritative relay kinds (`state`, `snapshot`,
## `hash`); a guest's `input`/`event` goes host-ward through the gateway.
##
## Reconnect: when the socket drops with a seat token in hand, the client
## retries `room.reconnect` for `graceSeconds` (10 s by default, matching the
## server grace). If the server announces `room.paused` the game is paused
## locally until `room.resumed` (host came back) or `room.closed`.

signal frame_received(frame: Dictionary)
signal room_joined(room: Dictionary, seat: int, token: String)
signal room_paused(reason: String, grace_seconds: int)
signal room_resumed()
signal room_closed(reason: String)
signal room_error(code: String)
signal connection_changed(connected: bool)

const DEFAULT_ROOM_URL := "ws://127.0.0.1:4098/ws"
const AUTHORITATIVE_KINDS := ["state", "snapshot", "hash"]

var url := DEFAULT_ROOM_URL
var grace_seconds := 10.0

var _ws := WebSocketPeer.new()
var _connected := false
var _connecting := false
var _is_host := false
var _room_code := ""
var _seat := -1
var _seat_token := ""
var _last_seq := 0
var _paused := false
var _reconnect_left := 0.0
var _has_session := false

func _ready() -> void:
	set_process(true)

func connect_to(room_url: String = DEFAULT_ROOM_URL) -> int:
	url = room_url
	var err := _ws.connect_to_url(url)
	if err != OK:
		room_error.emit("connect_failed")
		return err
	_connecting = true
	return OK

func is_connected_to_room() -> bool:
	return _connected

func is_host() -> bool:
	return _is_host

func is_paused() -> bool:
	return _paused

func room_code() -> String:
	return _room_code

func seat() -> int:
	return _seat

func _process(delta: float) -> void:
	_ws.poll()
	var state := _ws.get_ready_state()
	if state == WebSocketPeer.STATE_OPEN:
		if not _connected:
			_connected = true
			_connecting = false
			connection_changed.emit(true)
			if _has_session and _seat_token != "":
				reconnect_room(_room_code, _seat_token)
		while _ws.get_available_packet_count() > 0:
			var text := _ws.get_packet().get_string_from_utf8()
			_handle_text(text)
	elif state == WebSocketPeer.STATE_CLOSED:
		if _connected or _connecting:
			_connected = false
			_connecting = false
			connection_changed.emit(false)
			if _has_session and _seat_token != "":
				_reconnect_left = grace_seconds
				_paused = true
				room_paused.emit("connection_lost", int(grace_seconds))
		if _has_session and _seat_token != "" and _reconnect_left > 0.0:
			_reconnect_left -= delta
			if _reconnect_left <= 0.0:
				room_closed.emit("reconnect_timeout")
				_reset_session()
			elif _ws.get_ready_state() == WebSocketPeer.STATE_CLOSED:
				# one attempt per second
				if fmod(grace_seconds - _reconnect_left, 1.0) < delta:
					connect_to(url)

func _reset_session() -> void:
	_has_session = false
	_is_host = false
	_room_code = ""
	_seat = -1
	_seat_token = ""
	_last_seq = 0
	_paused = false
	_reconnect_left = 0.0

# ---------------------------------------------------------------- outbound

func send_frame(frame: Dictionary) -> bool:
	if not _connected or _ws.get_ready_state() != WebSocketPeer.STATE_OPEN:
		return false
	return _ws.send_text(JSON.stringify(frame)) == OK

func create_room(room_name: String, max_players: int = 2, mode: String = "turn") -> bool:
	return send_frame({
		"t": "room.create",
		"name": room_name,
		"maxPlayers": max_players,
		"mode": mode,
	})

func join_room(code: String, player_name: String) -> bool:
	return send_frame({"t": "room.join", "code": code, "name": player_name})

func reconnect_room(code: String, token: String) -> bool:
	return send_frame({"t": "room.reconnect", "code": code, "seatToken": token})

func leave_room() -> bool:
	return send_frame({"t": "room.leave"})

func start_room() -> bool:
	return send_frame({"t": "room.start"})

func ping(ts: int) -> bool:
	return send_frame({"t": "room.ping", "ts": ts})

## Validate + send a relay frame; `seq` must be strictly increasing.
func relay(kind: String, payload: Variant, seq: int, target_seat: int = -1) -> bool:
	if not can_send_relay(kind, seq):
		return false
	var frame := {"t": "room.relay", "kind": kind, "payload": payload, "seq": seq}
	if target_seat >= 0:
		frame["to"] = target_seat
	_last_seq = seq
	return send_frame(frame)

func can_send_relay(kind: String, seq: int) -> bool:
	if not NgeConstants.ROOM_RELAY_KINDS.has(kind):
		room_error.emit("bad_relay_kind")
		return false
	if seq <= _last_seq:
		room_error.emit("bad_seq")
		return false
	if AUTHORITATIVE_KINDS.has(kind) and not _is_host:
		room_error.emit("not_host")
		return false
	return true

# ---------------------------------------------------------------- inbound

func _handle_text(text: String) -> void:
	var parsed: Variant = JSON.parse_string(text)
	if typeof(parsed) != TYPE_DICTIONARY:
		room_error.emit("bad_json")
		return
	var frame: Dictionary = parsed
	var type := str(frame.get("t", ""))
	if not NgeConstants.ROOM_SERVER_TYPES.has(type):
		room_error.emit("unknown_frame")
		return
	match type:
		"room.created", "room.joined", "room.reconnected":
			room_joined.emit(
				frame.get("room", {}),
				int(frame.get("seat", 0)),
				str(frame.get("token", ""))
			)
			var room_info: Variant = frame.get("room", {})
			if typeof(room_info) == TYPE_DICTIONARY:
				_room_code = str(room_info.get("code", _room_code))
				var host_seat := int(room_info.get("hostSeat", 0))
				_seat = int(frame.get("seat", _seat))
				_is_host = _seat == host_seat or type == "room.created"
			_seat_token = str(frame.get("token", _seat_token))
			_has_session = true
			_paused = false
			_reconnect_left = 0.0
			_last_seq = 0
		"room.paused":
			_paused = true
			room_paused.emit(str(frame.get("reason", "")), int(frame.get("graceSeconds", 0)))
		"room.resumed":
			_paused = false
			_reconnect_left = 0.0
			room_resumed.emit()
		"room.closed":
			var reason := str(frame.get("reason", "closed"))
			_reset_session()
			room_closed.emit(reason)
		"room.left":
			_reset_session()
			frame_received.emit(frame)
		"room.error":
			room_error.emit(str(frame.get("code", "error")))
		"room.state", "room.relay", "room.pong":
			frame_received.emit(frame)
		_:
			frame_received.emit(frame)
