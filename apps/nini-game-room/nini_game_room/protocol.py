"""``nge.room/1`` wire protocol validation (mirrors ``packages/nini-game-contract/src/room.ts``)."""

from __future__ import annotations

import json
import re
from typing import Any

ROOM_DSL = "nge.room/1"

MIN_PLAYERS = 2
MAX_PLAYERS = 8
ROOM_CODE_LENGTH = 6
NAME_MAX_LENGTH = 24

ROOM_CODE_RE = re.compile(r"^\d{6}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*$")
VERSION_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$")

RELAY_KINDS = ("input", "snapshot", "state", "hash", "event")
ROOM_MODES = ("turn", "realtime")
ROOM_STATUSES = ("lobby", "active", "paused")

ERROR_CODES = (
    "bad_message",
    "bad_protocol",
    "invalid_room",
    "room_full",
    "not_found",
    "not_host",
    "not_started",
    "not_seated",
    "rate_limited",
    "too_big",
    "closed",
    "seat_gone",
    "bad_token",
    "internal",
)

MAX_SEQ = 2**31 - 1
MAX_TICK = 2**31 - 1


class ProtocolError(Exception):
    """A validation failure that maps directly to a ``room.error`` frame."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def error_frame(code: str, message: str) -> dict[str, Any]:
    return {"t": "room.error", "code": code, "message": message}


def is_valid_room_code(code: Any) -> bool:
    return isinstance(code, str) and bool(ROOM_CODE_RE.match(code))


def normalize_room_code(value: str) -> str | None:
    digits = re.sub(r"[\s-]", "", value)
    return digits if is_valid_room_code(digits) else None


def is_valid_token(token: Any) -> bool:
    return isinstance(token, str) and bool(TOKEN_RE.match(token))


def relay_payload_bytes(payload: Any) -> int | None:
    try:
        return len(dumps(payload).encode("utf-8"))
    except (TypeError, ValueError):
        return None


def _require_protocol(raw: dict[str, Any], required: bool) -> None:
    protocol = raw.get("protocol")
    if protocol is None:
        if required:
            raise ProtocolError("bad_protocol", "protocol is required")
        return
    if protocol != ROOM_DSL:
        raise ProtocolError("bad_protocol", f"expected {ROOM_DSL}")


def _validate_name(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw.strip():
        raise ProtocolError("bad_message", "name must be a non-empty string")
    name = raw.strip()
    if len(name) > NAME_MAX_LENGTH:
        raise ProtocolError("bad_message", f"name must be <= {NAME_MAX_LENGTH} chars")
    return name


def validate_client_message(
    raw: Any,
    *,
    max_relay_payload_bytes: int = 16 * 1024,
) -> dict[str, Any]:
    """Validate one client→server frame; returns a normalised copy or raises ProtocolError."""
    if not isinstance(raw, dict):
        raise ProtocolError("bad_message", "message must be an object")
    msg_type = raw.get("t")
    if not isinstance(msg_type, str):
        raise ProtocolError("bad_message", "message type is required")

    if msg_type == "room.create":
        _require_protocol(raw, required=True)
        pack_id = raw.get("packId")
        if not isinstance(pack_id, str) or len(pack_id) > 64 or not ID_RE.match(pack_id):
            raise ProtocolError("bad_message", "packId must be a valid pack id")
        pack_version = raw.get("packVersion")
        if not isinstance(pack_version, str) or not VERSION_RE.match(pack_version):
            raise ProtocolError("bad_message", "packVersion must be semver x.y.z")
        mode = raw.get("mode")
        if mode not in ROOM_MODES:
            raise ProtocolError("bad_message", "mode must be turn|realtime")
        max_players = raw.get("maxPlayers")
        if (
            not isinstance(max_players, int)
            or isinstance(max_players, bool)
            or max_players < MIN_PLAYERS
            or max_players > MAX_PLAYERS
        ):
            raise ProtocolError("bad_message", f"maxPlayers must be {MIN_PLAYERS}-{MAX_PLAYERS}")
        name = _validate_name(raw.get("name"))
        message: dict[str, Any] = {
            "t": "room.create",
            "protocol": ROOM_DSL,
            "packId": pack_id,
            "packVersion": pack_version,
            "mode": mode,
            "maxPlayers": max_players,
        }
        if name is not None:
            message["name"] = name
        return message

    if msg_type == "room.join":
        _require_protocol(raw, required=True)
        code = raw.get("code")
        if not is_valid_room_code(code):
            raise ProtocolError("invalid_room", "code must be 6 digits")
        name = _validate_name(raw.get("name"))
        message = {"t": "room.join", "protocol": ROOM_DSL, "code": code}
        if name is not None:
            message["name"] = name
        return message

    if msg_type == "room.reconnect":
        _require_protocol(raw, required=True)
        code = raw.get("code")
        if not is_valid_room_code(code):
            raise ProtocolError("invalid_room", "code must be 6 digits")
        token = raw.get("seatToken")
        if not is_valid_token(token):
            raise ProtocolError("bad_token", "seatToken has invalid format")
        return {
            "t": "room.reconnect",
            "protocol": ROOM_DSL,
            "code": code,
            "seatToken": token,
        }

    if msg_type == "room.leave":
        _require_protocol(raw, required=False)
        return {"t": "room.leave"}

    if msg_type == "room.start":
        _require_protocol(raw, required=False)
        return {"t": "room.start"}

    if msg_type == "room.relay":
        _require_protocol(raw, required=False)
        kind = raw.get("kind")
        if kind not in RELAY_KINDS:
            raise ProtocolError("bad_message", f"kind must be one of {'|'.join(RELAY_KINDS)}")
        seq = raw.get("seq")
        if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0 or seq > MAX_SEQ:
            raise ProtocolError("bad_message", "seq must be a non-negative 31-bit integer")
        tick = raw.get("tick")
        if not isinstance(tick, int) or isinstance(tick, bool) or tick < 0 or tick > MAX_TICK:
            raise ProtocolError("bad_message", "tick must be a non-negative 31-bit integer")
        if "payload" not in raw:
            raise ProtocolError("bad_message", "payload is required")
        size = relay_payload_bytes(raw["payload"])
        if size is None:
            raise ProtocolError("bad_message", "payload must be JSON-serialisable")
        if size > max_relay_payload_bytes:
            raise ProtocolError(
                "too_big",
                f"relay payload {size} bytes exceeds {max_relay_payload_bytes}",
            )
        return {
            "t": "room.relay",
            "kind": kind,
            "seq": seq,
            "tick": tick,
            "payload": raw["payload"],
        }

    if msg_type == "room.ping":
        ts = raw.get("ts")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool):
            raise ProtocolError("bad_message", "ts must be a finite number")
        return {"t": "room.ping", "ts": ts}

    raise ProtocolError("bad_message", f"unknown client message type: {msg_type}")


def relay_target(kind: str, sender_is_host: bool) -> str:
    """Where a relay frame goes: ``host`` | ``clients`` | ``rejected``."""
    if kind == "input":
        return "clients" if sender_is_host else "host"
    return "clients" if sender_is_host else "rejected"
