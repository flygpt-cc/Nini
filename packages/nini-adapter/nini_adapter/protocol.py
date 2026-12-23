"""JSON-RPC 2.0 framing for the Nini runtime adapter protocol (contract §25).

This module is the *only* place that knows how an adapter frame looks. Both sides
of the seam use it: an agent (through :class:`nini_adapter.server.AdapterServer`)
and the daemon (through :class:`nini_adapter.remote.RemoteRuntime`).

Frame shapes (newline-delimited JSON over stdio, or one WS text frame):

* request       ``{"jsonrpc":"2.0","id":1,"method":"sessions.list","params":{}}``
* notification  ``{"jsonrpc":"2.0","method":"event","params":{...}}``
* response      ``{"jsonrpc":"2.0","id":1,"result":{...}}``
* error         ``{"jsonrpc":"2.0","id":1,"error":{"code":-32010,"message":"..."}}``

The 9 required methods (contract §25) are declared in :data:`METHODS`; optional
extensions such as ``sessions.pin`` (§32), ``sessions.rename`` (§35) and
``sessions.model`` (§35.5) are dispatched from ``server._HANDLERS`` and gated by a
capability bit instead.
Payload objects
reuse :mod:`nini_protocol` (``Session`` / ``Message`` / ``Part``) so the adapter
can never drift from the frozen wire contract.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from typing import Any

from nini_protocol import PROTOCOL_VERSION
from nini_protocol import Message as WireMessage
from nini_protocol import Part as WirePart
from nini_protocol import Session as WireSession

JSONRPC_VERSION = "2.0"
ADAPTER_PROTOCOL = 1
"""Handshake ``params.protocol``. Bumped only for a breaking frame change."""

# --- JSON-RPC 2.0 standard codes -------------------------------------------
PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603

# --- adapter-specific codes (contract §25 "错误") ---------------------------
SESSION_NOT_FOUND = -32010
SESSION_BUSY = -32011
ADAPTER_FAILED = -32012

ERROR_NAMES: dict[int, str] = {
    PARSE_ERROR: "parse_error",
    INVALID_REQUEST: "invalid_request",
    METHOD_NOT_FOUND: "method_not_found",
    INVALID_PARAMS: "invalid_params",
    INTERNAL_ERROR: "internal_error",
    SESSION_NOT_FOUND: "session_not_found",
    SESSION_BUSY: "session_busy",
    ADAPTER_FAILED: "adapter_failed",
}
"""Stable snake_case names, used as ``error.data.code`` for hosts and logs."""

METHODS: tuple[str, ...] = (
    "sessions.list",
    "sessions.create",
    "sessions.get",
    "sessions.delete",
    "messages.list",
    "snapshot",
    "prompt",
    "abort",
    "permissions.resolve",
)
"""The 9 methods every Personal Agent adapter must implement (contract §25).

Optional extensions live only in ``server._HANDLERS`` and are advertised by a
capability bit when the matching hook is overridden — ``sessions.pin`` (§32) and
``sessions.rename`` (§35, the adapter half of ``PATCH /api/sessions/{id}``).
This tuple stays frozen at nine so a third-party adapter's conformance check
does not move with every additive method.
"""

OPTIONAL_METHODS: tuple[str, ...] = (
    "sessions.pinned",
    "sessions.pin",
    "sessions.rename",
    "sessions.model",
    "sessions.remote",
    "sessions.adopt",
    "agents.list",
    "questions.list",
    "questions.resolve",
    "console.log",
    "sessions.jobs.list",
    "sessions.jobs.cancel",
)
"""Additive extensions dispatched from ``server._HANDLERS``, never ``METHODS``.

``sessions.model`` (§35.5) is the in-conversation model switch: ``{id, model}``
→ ``{session}``, advertised by the ``sessions.model`` bit only when the adapter
overrides :meth:`~nini_adapter.server.AdapterServer.set_session_model`.

``agents.list`` (ADR-0006) is advertised by the ``agents.multi`` capability bit
only when the adapter overrides :meth:`~nini_adapter.server.AdapterServer.agents_list`.

``sessions.remote`` / ``sessions.adopt`` (the "agent history" pair) are declared
under the same-named capability bits only when the adapter overrides
:meth:`~nini_adapter.server.AdapterServer.remote_sessions` / ``adopt_session``:
an agent that keeps its own session store can be browsed and imported, one that
cannot keeps answering ``-32601`` and never advertises the bit.

``questions.list`` / ``questions.resolve`` (T1361, contract §40) are declared
under the ``questions`` capability bit only when the adapter overrides **both**
:meth:`~nini_adapter.server.AdapterServer.list_questions` and
:meth:`~nini_adapter.server.AdapterServer.resolve_question`.

``console.log`` (T1375) is the adapter half of ``GET
/api/sessions/{id}/console-log``: ``{session, limit?, before?}`` → the paged
record ``{items, has_more, next_before, source?}``. It is declared under the
``console.log`` capability bit only when the adapter overrides
:meth:`~nini_adapter.server.AdapterServer.console_log_page`, so an agent with no
model-call history keeps answering ``-32601`` and never advertises the bit.

``sessions.jobs.list`` / ``sessions.jobs.cancel`` (T1376) are the adapter half of
``GET /api/shell/jobs?session=<id>`` and ``DELETE /api/shell/jobs/{id}``:
``sessions.jobs.list {session}`` → ``{items: [...]}`` and
``sessions.jobs.cancel {id}`` → ``{ok, job_id, status}``. They are declared under
the ``sessions.jobs`` capability bit only when the adapter overrides **both**
:meth:`~nini_adapter.server.AdapterServer.list_session_jobs` and
:meth:`~nini_adapter.server.AdapterServer.cancel_session_job`, so a stock
adapter keeps answering ``-32601`` and never advertises the bit.
"""


class AdapterError(Exception):
    """An error that travels back to the host as a JSON-RPC ``error`` object.

    Subclasses fix :attr:`code`; a plain :class:`AdapterError` is
    ``adapter_failed`` (-32012).
    """

    code = ADAPTER_FAILED

    def __init__(
        self,
        message: str,
        *,
        code: int | None = None,
        data: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(message or ERROR_NAMES.get(code or self.code, "adapter_failed"))
        if code is not None:
            self.code = code
        self.data: dict[str, Any] = dict(data or {})

    @property
    def error_name(self) -> str:
        return ERROR_NAMES.get(self.code, "adapter_failed")

    def to_error(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "message": str(self),
            "data": {"code": self.error_name, **self.data},
        }


class SessionNotFound(AdapterError, LookupError):
    """``-32010``; also a ``LookupError`` so callers in this repo keep working."""

    code = SESSION_NOT_FOUND


class SessionBusy(AdapterError):
    """``-32011``: a turn is already running for this session."""

    code = SESSION_BUSY


class InvalidParams(AdapterError):
    """``-32602``: missing/ill-typed params."""

    code = INVALID_PARAMS


class MethodNotFound(AdapterError):
    """``-32601``."""

    code = METHOD_NOT_FOUND


class AdapterUnavailable(RuntimeError):
    """Host side: the adapter process/socket is gone or never started."""


# ---------------------------------------------------------------------------
# Frames
# ---------------------------------------------------------------------------


def encode(frame: Mapping[str, Any]) -> bytes:
    """One newline-terminated UTF-8 frame (stdio transport)."""
    return (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def decode(line: bytes | str) -> dict[str, Any]:
    """Parse one frame; raises :class:`AdapterError` (``parse_error``) on junk."""
    if isinstance(line, bytes):
        try:
            text = line.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AdapterError(f"frame is not UTF-8: {exc}", code=PARSE_ERROR) from None
    else:
        text = line
    text = text.strip()
    if not text:
        raise AdapterError("empty frame", code=PARSE_ERROR)
    try:
        frame = json.loads(text)
    except json.JSONDecodeError as exc:
        raise AdapterError(f"invalid JSON: {exc}", code=PARSE_ERROR) from None
    if not isinstance(frame, dict):
        raise AdapterError("frame must be a JSON object", code=INVALID_REQUEST)
    version = frame.get("jsonrpc")
    if version is not None and version != JSONRPC_VERSION:
        raise AdapterError(
            f"jsonrpc must be {JSONRPC_VERSION!r}, got {version!r}", code=INVALID_REQUEST
        )
    return frame


def is_request(frame: Mapping[str, Any]) -> bool:
    return isinstance(frame.get("method"), str) and "id" in frame


def is_notification(frame: Mapping[str, Any]) -> bool:
    return isinstance(frame.get("method"), str) and "id" not in frame


def is_response(frame: Mapping[str, Any]) -> bool:
    return "id" in frame and ("result" in frame or "error" in frame)


def request(id_: int | str, method: str, params: Mapping[str, Any] | None = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"jsonrpc": JSONRPC_VERSION, "id": id_, "method": method}
    if params is not None:
        frame["params"] = dict(params)
    return frame


def notification(method: str, params: Mapping[str, Any] | None = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"jsonrpc": JSONRPC_VERSION, "method": method}
    if params is not None:
        frame["params"] = dict(params)
    return frame


def result(id_: int | str, value: Any) -> dict[str, Any]:
    return {"jsonrpc": JSONRPC_VERSION, "id": id_, "result": value}


def error(
    id_: int | str | None, code: int, message: str, data: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    payload: dict[str, Any] = {"code": code, "message": message}
    payload["data"] = {"code": ERROR_NAMES.get(code, "error"), **dict(data or {})}
    return {"jsonrpc": JSONRPC_VERSION, "id": id_, "error": payload}


# ---------------------------------------------------------------------------
# Params helpers — one place for "missing/ill-typed -> -32602"
# ---------------------------------------------------------------------------


def params_of(frame: Mapping[str, Any]) -> dict[str, Any]:
    raw = frame.get("params")
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise InvalidParams("params must be an object")
    return dict(raw)


def require_str(params: Mapping[str, Any], key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value.strip():
        raise InvalidParams(f"{key} must be a non-empty string")
    return value


def optional_str(params: Mapping[str, Any], key: str) -> str | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise InvalidParams(f"{key} must be a string or null")
    return value


def optional_int(
    params: Mapping[str, Any], key: str, default: int | None = None, *, minimum: int = 1
) -> int | None:
    value = params.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidParams(f"{key} must be an integer")
    if value < minimum:
        raise InvalidParams(f"{key} must be >= {minimum}")
    return value


def optional_list(params: Mapping[str, Any], key: str) -> list[Any] | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, list):
        raise InvalidParams(f"{key} must be an array")
    return value


# ---------------------------------------------------------------------------
# Wire conversion (nini_protocol models <-> plain JSON objects)
# ---------------------------------------------------------------------------


def to_wire(model: Any) -> Any:
    """Pydantic model -> JSON-ready dict; anything else passes through."""
    dump = getattr(model, "model_dump", None)
    return dump(mode="json") if callable(dump) else model


def session_from_wire(raw: Any) -> WireSession:
    """Parse a ``Session`` sent by either side (tolerant of extra fields)."""
    if isinstance(raw, WireSession):
        return raw
    if not isinstance(raw, Mapping):
        raise InvalidParams("session must be an object")
    try:
        return WireSession.model_validate(dict(raw))
    except Exception as exc:  # pydantic ValidationError, but keep the frame contract
        raise InvalidParams(f"invalid session: {exc}") from None


def message_from_wire(raw: Any) -> WireMessage:
    """Parse a ``Message`` and guarantee REST-usable ``parts`` (contract v1.1 §11.1).

    The adapter may omit ``parts`` (WS-style message), but every *host read* path
    (``messages.list`` / ``snapshot``) must return parts, so a missing list is
    normalised to ``[]`` instead of ``null``.
    """
    if isinstance(raw, WireMessage):
        message = raw
    elif isinstance(raw, Mapping):
        try:
            message = WireMessage.model_validate(dict(raw))
        except Exception as exc:
            raise InvalidParams(f"invalid message: {exc}") from None
    else:
        raise InvalidParams("message must be an object")
    if message.parts is None:
        message.parts = []
    return message


def session_to_wire(session: Any) -> dict[str, Any]:
    return to_wire(session)


def message_to_wire(message: Any) -> dict[str, Any]:
    return to_wire(message_from_wire(message))


def messages_to_wire(items: Iterable[Any]) -> list[dict[str, Any]]:
    return [message_to_wire(item) for item in items]


def part_to_wire(part: Any) -> dict[str, Any]:
    if isinstance(part, Mapping):
        return dict(part)
    if isinstance(part, WirePart):
        return to_wire(part)
    raise InvalidParams("part must be an object")


__all__ = [
    "ADAPTER_FAILED",
    "ADAPTER_PROTOCOL",
    "AdapterError",
    "AdapterUnavailable",
    "ERROR_NAMES",
    "INTERNAL_ERROR",
    "INVALID_PARAMS",
    "INVALID_REQUEST",
    "JSONRPC_VERSION",
    "METHOD_NOT_FOUND",
    "METHODS",
    "MethodNotFound",
    "OPTIONAL_METHODS",
    "PARSE_ERROR",
    "PROTOCOL_VERSION",
    "SESSION_BUSY",
    "SESSION_NOT_FOUND",
    "SessionBusy",
    "SessionNotFound",
    "InvalidParams",
    "decode",
    "encode",
    "error",
    "is_notification",
    "is_request",
    "is_response",
    "message_from_wire",
    "message_to_wire",
    "messages_to_wire",
    "notification",
    "optional_int",
    "optional_list",
    "optional_str",
    "params_of",
    "part_to_wire",
    "request",
    "require_str",
    "result",
    "session_from_wire",
    "session_to_wire",
    "to_wire",
]
