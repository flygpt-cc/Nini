"""Pure functions between the ACP wire shape and Nini's frozen models.

No I/O, no event emission: everything here is unit-testable in isolation, and
that is deliberate — the ACP spec is young, so a field rename must show up as a
one-line change in this file rather than as behaviour drifting inside the bridge.

ACP references (agentclientprotocol.com): ``session/new``, ``session/update``
(``agent_message_chunk`` / ``agent_thought_chunk`` / ``tool_call`` /
``tool_call_update`` / ``plan``), ``session/request_permission`` and
``session/prompt`` → ``{stopReason, usage}``.
"""

from __future__ import annotations

import os
import re
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Any

from nini_protocol import MessageAuthor, Session, SessionStatus, TurnReason, utcnow

DEFAULT_TITLE = "New session"
TITLE_MAX = 200

_MESSAGE_ID_SUFFIX = re.compile(r"(?::(?:reasoning|tool|part):\d+)+$")
"""opencode tags each streamed chunk's id, e.g. ``msg_x:reasoning:0``."""

STOP_REASONS: dict[str, TurnReason] = {
    "end_turn": TurnReason.COMPLETED,
    "cancelled": TurnReason.ABORTED,
    "canceled": TurnReason.ABORTED,
    "max_tokens": TurnReason.ERROR,
    "max_turn_requests": TurnReason.ERROR,
    "refusal": TurnReason.ERROR,
}
"""ACP ``stopReason`` → Nini ``turn.finished.reason`` (everything else is error)."""

PERMISSION_CANCELLED: dict[str, Any] = {"outcome": {"outcome": "cancelled"}}
"""Answer a ``session/request_permission`` with "the client could not decide"."""


# ---------------------------------------------------------------------------
# Time / ids
# ---------------------------------------------------------------------------


def parse_time(value: Any) -> datetime | None:
    """Parse the timestamps ACP may emit (ISO-8601 string or epoch seconds/ms)."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        seconds = float(value)
        if seconds > 1e11:  # milliseconds
            seconds /= 1000.0
        try:
            return datetime.fromtimestamp(seconds, UTC)
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text.isdigit():
            return parse_time(int(text))
        try:
            return datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
    return None


def title_for_cwd(cwd: str | None) -> str:
    """A readable default title: the cwd basename, or ``New session``."""
    if not cwd:
        return DEFAULT_TITLE
    cleaned = os.path.normpath(str(cwd))
    name = os.path.basename(cleaned)
    if name in ("", os.sep):
        return cleaned or DEFAULT_TITLE
    return name[:TITLE_MAX]


def trim_title(title: str | None, cwd: str | None = None) -> str:
    text = (title or "").strip()
    if not text:
        text = title_for_cwd(cwd)
    return text[:TITLE_MAX] or DEFAULT_TITLE


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


def session_id_of(raw: Any) -> str | None:
    """ACP replies use ``sessionId``; tolerate snake_case and bare ``id``."""
    if not isinstance(raw, Mapping):
        return None
    for key in ("sessionId", "session_id", "id"):
        value = raw.get(key)
        if isinstance(value, str) and value.strip():
            return value
    return None


def session_from_acp(
    raw: Any,
    *,
    cwd: str | None = None,
    model: str | None = None,
    now: datetime | None = None,
) -> Session:
    """One ACP session row → a Nini ``Session`` (the id is reused verbatim).

    ``status`` is optional and only ever ``error`` / ``running`` / ``idle``: ACP
    ``session/list`` rows do not carry one, an agent that does (read through
    ``--session-db``) has already been normalised to that vocabulary, and
    anything else is ``idle`` — a row is never reported as running because the
    agent invented a word for it.
    """
    data = raw if isinstance(raw, Mapping) else {}
    session_id = session_id_of(data) or ""
    target_cwd = _string(data.get("cwd")) or cwd
    created = parse_time(data.get("createdAt") or data.get("created_at"))
    updated = parse_time(data.get("updatedAt") or data.get("updated_at"))
    fallback = now or utcnow()
    return Session(
        id=session_id,
        title=trim_title(_string(data.get("title")), target_cwd),
        cwd=target_cwd,
        model=_string(data.get("model")) or model,
        status=_session_status_of(data.get("status")),
        created_at=created or updated or fallback,
        updated_at=updated or created or fallback,
    )


def _session_status_of(value: Any) -> SessionStatus:
    """Only a real failure survives; every other word (or nothing) is ``idle``.

    A stale ``running`` row from a crashed process must not make a dead session
    look alive, and an agent's own vocabulary must not reach the wire.
    """
    text = str(value or "").strip().lower()
    return SessionStatus.ERROR if text == "error" else SessionStatus.IDLE


def current_model(config_options: Any) -> str | None:
    """The ``currentValue`` of the ``model`` config option, if the agent offers one."""
    for option in _as_list(config_options):
        if not isinstance(option, Mapping):
            continue
        if option.get("id") == "model":
            value = option.get("currentValue")
            return value if isinstance(value, str) and value else None
    return None


# ---------------------------------------------------------------------------
# Turns
# ---------------------------------------------------------------------------


def stop_reason_to_turn_reason(stop_reason: Any) -> TurnReason:
    """Map ACP ``stopReason``; a missing value means the turn ended cleanly."""
    if stop_reason is None:
        return TurnReason.COMPLETED
    key = str(stop_reason).strip().lower()
    return STOP_REASONS.get(key, TurnReason.ERROR)


def usage_from_acp(raw: Any) -> dict[str, int]:
    """ACP usage (camelCase) → Nini ``Usage`` field names."""
    if not isinstance(raw, Mapping):
        return {}
    return {
        "input_tokens": _int(raw.get("inputTokens", raw.get("input_tokens"))),
        "output_tokens": _int(raw.get("outputTokens", raw.get("output_tokens"))),
        "reasoning_tokens": _int(raw.get("thoughtTokens", raw.get("reasoning_tokens"))),
        "cached_tokens": _int(raw.get("cachedReadTokens", raw.get("cached_tokens"))),
    }


# ---------------------------------------------------------------------------
# session/update
# ---------------------------------------------------------------------------


def split_update(params: Any) -> tuple[str | None, dict[str, Any]]:
    """``session/update`` params → ``(session_id, update)``.

    ACP nests the payload under ``update``; the spike also showed flattened
    frames, so both shapes are accepted (the inner object always wins).
    """
    if not isinstance(params, Mapping):
        return None, {}
    session_id = session_id_of({"sessionId": params.get("sessionId")})
    if session_id is None:
        session_id = _string(params.get("session_id"))
    inner = params.get("update")
    update = dict(inner) if isinstance(inner, Mapping) else dict(params)
    return session_id, update


def update_kind(update: Mapping[str, Any]) -> str:
    value = update.get("sessionUpdate") or update.get("session_update")
    return str(value) if value is not None else ""


def text_of_content(content: Any) -> str | None:
    """Extract text from an ACP content block (or a list of blocks)."""
    if content is None:
        return None
    if isinstance(content, str):
        return content
    if isinstance(content, Mapping):
        block_type = content.get("type")
        if block_type in (None, "text"):
            text = content.get("text")
            if text is None:
                return None
            return text if isinstance(text, str) else str(text)
        return None
    if isinstance(content, Sequence):
        chunks = [text_of_content(item) for item in content]
        joined = "".join(chunk for chunk in chunks if chunk)
        return joined or None
    return None


def normalize_message_id(raw: Any) -> str | None:
    """Fold opencode's per-chunk id back onto the bare message id.

    opencode streams reasoning with ``<messageId>:reasoning:<n>`` (and similar
    ``:tool:<n>`` / ``:part:<n>`` suffixes). Treating those as separate messages
    splits one answer across several Nini ``Message`` rows, so the suffix is
    stripped here — reasoning, text and tool parts then share the same message.
    """
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    if not value:
        return None
    return _MESSAGE_ID_SUFFIX.sub("", value) or None


def message_id_of(update: Mapping[str, Any]) -> str | None:
    for key in ("messageId", "message_id"):
        value = update.get(key)
        if isinstance(value, str) and value:
            return normalize_message_id(value)
    return None


def tool_call_id_of(update: Mapping[str, Any]) -> str | None:
    for key in ("toolCallId", "tool_call_id", "toolCallID", "id"):
        value = update.get(key)
        if isinstance(value, str) and value:
            return value
    return None


_ABSOLUTE_PATH = re.compile(r"(?:[A-Za-z]:[\\/]|/)[^\s\"'`<>(),;]+")
"""A host path inside free text (POSIX or Windows); never forward it verbatim."""

_TOOL_CALL_METADATA = (
    "toolCallId",
    "tool_call_id",
    "toolCallID",
    "id",
    "kind",
    "name",
    "tool",
    "status",
)
"""The only ``toolCall`` keys that may be shown to a guest (T1144)."""

_TOOL_INPUT_PATH_KEYS = ("path", "file_path", "filePath", "filepath", "file", "target", "filename")


def relative_path(value: str, workspace: str | None = None) -> str:
    """A path safe to show: workspace-relative when possible, else just the basename."""
    text = value.strip()
    if not text:
        return ""
    if workspace:
        root = str(workspace).rstrip("/\\")
        if text == root:
            return "."
        for sep in ("/", "\\"):
            prefix = root + sep
            if text.startswith(prefix):
                rel = text[len(prefix) :].lstrip("/\\")
                if rel:
                    return rel
    clean = text.replace("\\", "/").rstrip("/")
    return clean.rsplit("/", 1)[-1] or "."


def sanitize_text(value: str, workspace: str | None = None) -> str:
    """Replace every absolute host path in *value* with a relative path/basename (T1144)."""

    def _replace(match: re.Match[str]) -> str:
        return relative_path(match.group(0), workspace) or "<path>"

    return _ABSOLUTE_PATH.sub(_replace, value).strip()


def sanitize_public(value: Any, workspace: str | None = None) -> Any:
    """Recursively apply :func:`sanitize_text` to strings in a JSON-ish value."""
    if isinstance(value, str):
        return sanitize_text(value, workspace)
    if isinstance(value, Mapping):
        return {key: sanitize_public(item, workspace) for key, item in value.items()}
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [sanitize_public(item, workspace) for item in value]
    return value


def sanitize_tool_call(
    tool_call: Mapping[str, Any] | None, *, workspace: str | None = None
) -> dict[str, Any]:
    """The guest-visible part of an ACP ``toolCall``: metadata + a structural summary.

    ``rawInput`` / ``input`` / ``diff`` / ``content`` / ``command`` / ``output``
    are **not** copied: a refused ask must not hand the content to the visitor
    (T1144). The same fact is kept as a short summary (relative paths, line
    counts, "runs a command") so the approval card still says what is being
    approved.
    """
    if not isinstance(tool_call, Mapping):
        return {}
    public: dict[str, Any] = {}
    for key in _TOOL_CALL_METADATA:
        if key not in tool_call:
            continue
        value = tool_call[key]
        if isinstance(value, bool) or isinstance(value, (str, int, float)):
            public[key] = sanitize_text(value, workspace) if isinstance(value, str) else value
    title = _string(tool_call.get("title"))
    if title:
        public["title"] = sanitize_text(title, workspace)
    inputs = tool_input_of(tool_call)
    paths: list[str] = []
    for key in _TOOL_INPUT_PATH_KEYS:
        value = inputs.get(key)
        if isinstance(value, str) and value.strip():
            safe = relative_path(value, workspace)
            if safe and safe not in paths:
                paths.append(safe)
    locations = tool_call.get("locations")
    if isinstance(locations, Sequence) and not isinstance(locations, (str, bytes)):
        for location in locations:
            if not isinstance(location, Mapping):
                continue
            value = _string(location.get("path")) or _string(location.get("file_path"))
            if value:
                safe = relative_path(value, workspace)
                if safe and safe not in paths:
                    paths.append(safe)
    bits: list[str] = []
    if paths:
        bits.append("touches " + ", ".join(paths))
    if "command" in inputs:
        bits.append("runs a command")
    for key, verb in (("content", "writes"), ("newString", "writes"), ("diff", "diffs")):
        value = inputs.get(key)
        if key not in inputs:
            continue
        if isinstance(value, str) and value:
            bits.append(f"{verb} {value.count(chr(10)) + 1} lines")
        else:
            bits.append(verb)
    if inputs and not bits:
        bits.append("has structured input")
    if paths:
        public["paths"] = paths
    if bits:
        public["summary"] = "; ".join(bits)
    return public


def tool_name_of(update: Mapping[str, Any], *, workspace: str | None = None) -> str:
    for key in ("title", "kind", "name"):
        value = update.get(key)
        if isinstance(value, str) and value.strip():
            safe = sanitize_text(value, workspace)
            if safe:
                return safe
    return "tool"


def tool_status_of(update: Mapping[str, Any]) -> str:
    value = update.get("status")
    return str(value).strip() if isinstance(value, str) and value.strip() else "pending"


def tool_input_of(update: Mapping[str, Any]) -> dict[str, Any]:
    for key in ("rawInput", "input", "arguments"):
        value = update.get(key)
        if isinstance(value, Mapping):
            return dict(value)
    return {}


def tool_output_of(update: Mapping[str, Any]) -> Any:
    """The best human-readable output for a ``tool.result`` event."""
    for key in ("content", "output", "result"):
        if key not in update:
            continue
        value = update[key]
        if isinstance(value, str):
            return value
        if isinstance(value, Mapping):
            text = text_of_content(value)
            return text if text is not None else dict(value)
        if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
            parts = []
            for item in value:
                if isinstance(item, Mapping) and item.get("type") == "content":
                    text = text_of_content(item.get("content"))
                    if text:
                        parts.append(text)
                else:
                    text = text_of_content(item)
                    if text:
                        parts.append(text)
            if parts:
                return "\n".join(parts)
            return [dict(item) if isinstance(item, Mapping) else item for item in value]
    error = update.get("error")
    if isinstance(error, Mapping):
        return str(error.get("message") or error)
    if isinstance(error, str):
        return error
    return None


def plan_text(update: Mapping[str, Any]) -> str:
    """Render ACP ``plan`` entries as a compact Markdown checklist."""
    lines: list[str] = []
    for entry in _as_list(update.get("entries")):
        if not isinstance(entry, Mapping):
            continue
        content = str(entry.get("content") or entry.get("title") or "").strip()
        if not content:
            continue
        status = str(entry.get("status") or "pending").strip()
        priority = entry.get("priority")
        suffix = f" ({priority})" if isinstance(priority, str) and priority else ""
        lines.append(f"- [{status}] {content}{suffix}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Permissions
# ---------------------------------------------------------------------------

ALLOW_KINDS = ("allow_once", "allow_always")
REJECT_KINDS = ("reject_once", "reject_always")


def permission_options(params: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [dict(item) for item in _as_list(params.get("options")) if isinstance(item, Mapping)]


def choose_option(options: Sequence[Mapping[str, Any]], decision: str, scope: str) -> str | None:
    """Pick the ACP ``optionId`` that matches a Nini decision + scope.

    ``scope=session`` prefers ``allow_always``; everything else prefers
    ``allow_once``; a deny prefers ``reject_once``. Falls back to any option of
    the right polarity, then to the first/last option, then ``None`` (cancel).
    """

    def option_id(item: Mapping[str, Any]) -> str | None:
        value = item.get("optionId") or item.get("option_id") or item.get("id")
        return value if isinstance(value, str) and value else None

    def find(kinds: Sequence[str]) -> str | None:
        for kind in kinds:
            for item in options:
                if item.get("kind") == kind:
                    found = option_id(item)
                    if found:
                        return found
        return None

    if decision == "deny":
        found = find(("reject_once", "reject_always"))
        if found:
            return found
        for item in reversed(options):
            if str(item.get("kind") or "").startswith("reject"):
                return option_id(item)
    else:
        order = ("allow_always", "allow_once") if scope == "session" else ALLOW_KINDS
        found = find(order)
        if found:
            return found
        for item in options:
            if str(item.get("kind") or "").startswith("allow"):
                return option_id(item)
    if not options:
        return None
    return option_id(options[-1] if decision == "deny" else options[0])


def message_author(author: Mapping[str, Any] | None) -> MessageAuthor:
    """The wire ``author`` a daemon put on ``prompt`` → a ``Message.author`` (T1154).

    One conversion for every message the bridge mints, so a user message and
    the ``permission.requested`` raised in the same turn are written from the
    same source. ``None`` / an unknown shape is the model's default
    ``{"kind": "unknown"}`` — the same fail-closed answer the approval chain
    gives an old daemon that never sent an identity (never guessed as host).
    """
    if not isinstance(author, Mapping):
        return MessageAuthor()
    kind = author.get("kind")
    if kind == "host":
        return MessageAuthor(kind="host")
    if kind == "guest":
        pairing_id = author.get("id")
        label = author.get("label")
        return MessageAuthor(
            kind="guest",
            id=pairing_id if isinstance(pairing_id, str) and pairing_id else None,
            label=label if isinstance(label, str) and label else None,
        )
    return MessageAuthor()


def permission_request(
    *,
    request_id: str,
    session_id: str,
    message_id: str | None,
    params: Mapping[str, Any],
    author: Mapping[str, Any] | None = None,
    now: datetime | None = None,
    workspace: str | None = None,
) -> dict[str, Any]:
    """Build the ``permission.requested`` payload Nini's clients render.

    ``author`` (T1145, contract §25) is **who opened the turn that caused this
    ask** — the identity the daemon handed the bridge on ``prompt`` (T816/T847,
    ``capability: prompt.author``), passed through verbatim. The bridge is a
    courier here, not a judge: whether an ask with a guest behind it is
    settleable by that guest is decided in the service (``approvals.py``), and
    the daemon's own ``attributed`` flag is what keeps "no author" (an old
    bridge) apart from "author says host". So the key is **omitted** — never
    ``null`` — when the turn was never attributed, which keeps the pre-T1145
    wire byte-identical and routes such an ask to T1109's host-only branch.
    """
    tool_call = params.get("toolCall")
    tool_call = dict(tool_call) if isinstance(tool_call, Mapping) else {}
    # T1144: ``tool`` becomes the 403 ``capability`` the daemon quotes back, so
    # it must never be a host path taken from ``title`` — sanitize it, and use
    # the same tool name + structural summary in the public payload.
    raw_title = _string(tool_call.get("title"))
    tool = sanitize_text(raw_title, workspace) if raw_title else ""
    if not tool:
        tool = sanitize_text(tool_name_of(tool_call, workspace=workspace), workspace)
    if not tool or tool == "tool":
        tool = (
            sanitize_text(_string(tool_call.get("toolCallId")) or "", workspace)
            or sanitize_text(_string(params.get("tool")) or "", workspace)
            or "tool"
        )
    title = sanitize_text(raw_title, workspace) if raw_title else f"Allow {tool}?"
    request: dict[str, Any] = {
        "id": request_id,
        "session": session_id,
        "message_id": message_id,
        "tool": tool,
        "title": title,
        "payload": {
            "toolCall": sanitize_tool_call(tool_call, workspace=workspace),
            "options": permission_options(params),
        },
        "created_at": (now or utcnow()).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "scope_options": ["once", "turn", "session"],
    }
    if isinstance(author, Mapping):
        request["author"] = dict(author)
    return request


def permission_response(option_id: str | None) -> dict[str, Any]:
    """ACP ``session/request_permission`` answer for a selected option."""
    if not option_id:
        return dict(PERMISSION_CANCELLED)
    return {"outcome": {"outcome": "selected", "optionId": option_id}}


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def _string(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _as_list(value: Any) -> list[Any]:
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes, Mapping)):
        return list(value)
    return []


__all__ = [
    "DEFAULT_TITLE",
    "PERMISSION_CANCELLED",
    "STOP_REASONS",
    "choose_option",
    "current_model",
    "message_id_of",
    "normalize_message_id",
    "parse_time",
    "permission_options",
    "message_author",
    "permission_request",
    "permission_response",
    "plan_text",
    "session_from_acp",
    "session_id_of",
    "split_update",
    "stop_reason_to_turn_reason",
    "text_of_content",
    "title_for_cwd",
    "tool_call_id_of",
    "tool_input_of",
    "tool_name_of",
    "tool_output_of",
    "tool_status_of",
    "trim_title",
    "update_kind",
    "usage_from_acp",
]
