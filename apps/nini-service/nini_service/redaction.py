"""T1144 — one service-side redaction boundary for guest-visible events.

The adapter/bridge already strip raw tool input and host paths from the asks
they announce (``nini_acp_bridge.mapping`` / ``opencode_http``), but the service
is the last common gate every runtime's events pass through: a third-party
adapter, the in-memory stub, or a core ask can still carry an absolute host path
or a tool's content. This module is the single place that turns an approval
event into the copy a paired visitor may see.

The host's durable event is **not** modified — :func:`ws._forward` shapes a copy
per connection, so the owner keeps the full original while a guest receives:

* host absolute paths replaced by a workspace-relative path or a basename;
* free-form tool input / content / diff / command removed (the approval card
  keeps metadata, e.g. ``path``, ``toolCallId``, ``kind``, ``title``).

The same ``sanitize_text`` also cleans the ``capability`` quoted back in a 403
body, so a refused ask cannot leak a host path through the error code path.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from typing import Any

_ABSOLUTE_PATH = re.compile(r"(?:[A-Za-z]:[\\/]|/)[^\s\"'`<>(),;]+")

#: Structured tool-input keys that must never reach a visitor (T1144). Kept
#: alongside the adapter's own list: this is the service boundary, not a copy of
#: one adapter's vocabulary.
_PRIVATE_KEYS: frozenset[str] = frozenset(
    {
        "rawInput",
        "raw_input",
        "input",
        "arguments",
        "diff",
        "content",
        "newString",
        "oldString",
        "new_string",
        "old_string",
        "command",
        "output",
        "metadata",
    }
)


def relative_path(value: str, workspace: str | None = None) -> str:
    """A path safe to show: workspace-relative when possible, else the basename."""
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
    """Replace every absolute host path in *value* with a relative path/basename."""

    def _replace(match: re.Match[str]) -> str:
        return relative_path(match.group(0), workspace) or "<path>"

    return _ABSOLUTE_PATH.sub(_replace, value).strip()


def sanitize_public(value: Any, workspace: str | None = None) -> Any:
    """Recursively sanitize strings in a JSON-ish value."""
    if isinstance(value, str):
        return sanitize_text(value, workspace)
    if isinstance(value, Mapping):
        return {
            key: sanitize_public(item, workspace)
            for key, item in value.items()
            if key not in _PRIVATE_KEYS
        }
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [sanitize_public(item, workspace) for item in value]
    return value


def sanitize_permission_event(
    data: Mapping[str, Any], workspace: str | None = None
) -> dict[str, Any]:
    """The guest-visible copy of one approval event's ``data`` (T1144)."""
    return sanitize_public(dict(data), workspace)


__all__ = [
    "relative_path",
    "sanitize_permission_event",
    "sanitize_public",
    "sanitize_text",
]
