"""Relay control frames and payload encoding.

The relay understands two things only: *control* frames (this module) and the
opaque `payload` blob it forwards. It never inspects payload content, never
tries to parse Nini events and never persists anything.

Frame shapes (contract v1 §6, plus additive fields marked `+`)::

    relay -> agent     {"t":"ready","machine":"<id>","v":1}        (+)
    relay -> agent     {"t":"open","ch":"<ch>"}                    (no client address)
    relay -> agent     {"t":"close","ch":"<ch>","reason":"..."}    (reason is +)
    agent -> relay     {"t":"frame","ch":"<ch>","payload":"<b64>"}
    relay -> client    {"t":"route","machine":"<id>","ch":"<ch>"}  (ch is +)
    relay <-> both     {"t":"frame","ch":"<ch>","payload":"<b64>"}
    relay -> both      {"t":"error","code":"<code>","message":"..."}
    relay -> both      {"t":"ping"} / peer answers {"t":"pong"}
"""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any

# --- limits -----------------------------------------------------------------

# Contract §15 lets a WS RPC carry a `body` of up to 8 MiB, so one bridged
# payload must fit that (plus its JSON envelope). T1003: the binary preview
# route (`files.raw`, contract §41) caps a file at 10 MiB and rides an RPC as
# one base64-in-JSON `rpc.result` (~13.98 MiB), so the default is 16 MiB —
# enough for that result while the 8 MiB RPC body still fits with room to spare.
# Override with `NINI_RELAY_MAX_PAYLOAD`.
MAX_PAYLOAD_BYTES = 16 * 1024 * 1024


def message_guard(payload_bytes: int) -> int:
    """Raw JSON text cap for a given payload cap.

    base64 inflates by 4/3 and the envelope (`{"t","ch","payload":""}`) adds a
    few dozen bytes, so the text frame allow ~4/3 of the payload plus 4 KiB.
    """
    return (payload_bytes * 4) // 3 + 4096


MAX_MESSAGE_BYTES = message_guard(MAX_PAYLOAD_BYTES)

# --- frame types ------------------------------------------------------------

T_FRAME = "frame"
T_OPEN = "open"
T_CLOSE = "close"
T_ROUTE = "route"
T_ERROR = "error"
T_READY = "ready"
T_PING = "ping"
T_PONG = "pong"

# --- error codes (also used as WS close reasons) ----------------------------

E_BAD_REQUEST = "bad_request"
E_INVALID_KEY = "invalid_key"
E_MACHINE_NOT_REGISTERED = "machine_not_registered"
E_INVALID_CODE = "invalid_code"
E_INVALID_TOKEN = "invalid_token"
E_MACHINE_OFFLINE = "machine_offline"
E_MACHINE_REPLACED = "machine_replaced"
E_RATE_LIMITED = "rate_limited"
E_CODE_TAKEN = "code_taken"
E_BAD_FRAME = "bad_frame"
E_BAD_PAYLOAD = "bad_payload"
E_BAD_CHANNEL = "bad_channel"
E_UNKNOWN_TYPE = "unknown_type"
E_UNSUPPORTED_BINARY = "unsupported_binary"
E_FRAME_TOO_BIG = "frame_too_big"
E_HEARTBEAT_TIMEOUT = "heartbeat_timeout"
E_WECHAT_ERROR = "wechat_error"  # HTTP only: WeChat refused the token / ticket

# --- websocket close codes --------------------------------------------------

CLOSE_NORMAL = 1000
CLOSE_PROTOCOL = 1002
CLOSE_UNSUPPORTED = 1003
CLOSE_TOO_BIG = 1009
CLOSE_INTERNAL = 1011

CLOSE_BAD_REQUEST = 4400
CLOSE_UNAUTHORIZED = 4401
CLOSE_MACHINE_OFFLINE = 4403
CLOSE_INVALID_CODE = 4404
CLOSE_INVALID_TOKEN = 4405  # reconnect token expired / revoked (contract gap, see README)
CLOSE_HEARTBEAT_TIMEOUT = 4408
CLOSE_REPLACED = 4409  # agent kicked by a newer connection for the same machine
CLOSE_MACHINE_GONE = 4411  # client's machine went away / was replaced
CLOSE_RATE_LIMITED = 4429


class PayloadError(ValueError):
    """Raised when a `payload` field is not valid base64."""


def dumps(obj: dict[str, Any]) -> str:
    """Serialize a control frame. Compact separators keep frames small."""
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def frame(ch: str, payload: bytes) -> dict[str, Any]:
    return {"t": T_FRAME, "ch": ch, "payload": encode_payload(payload)}


def error(code: str, message: str | None = None, **extra: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"t": T_ERROR, "code": code}
    if message:
        out["message"] = message
    out.update(extra)
    return out


def encode_payload(payload: bytes) -> str:
    return base64.b64encode(payload).decode("ascii")


def decode_payload(text: Any) -> bytes:
    if not isinstance(text, str):
        raise PayloadError("payload must be a base64 string")
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:  # pragma: no cover - message text varies
        raise PayloadError(str(exc)) from exc


def is_pairing_code(value: str) -> bool:
    """Strictly six ASCII digits: `str.isdigit()` would also accept Unicode digits."""
    return len(value) == 6 and all("0" <= char <= "9" for char in value)
