"""Opaque paging cursor for ``sessions.list`` (keyset on ``updated_at`` + id).

The list walks ``updated_at DESC, id DESC``; a cursor that only carried
``updated_at`` would skip or repeat rows written in the same millisecond, so the
resume point is the **pair**. The pair is handed out as an opaque token —
``base64url("<updated_at>|<id>")`` without padding, exactly the encoding
``GET /api/sessions`` mints — and is only meaningful to the bridge that issued it.

``before`` also accepts a bare session id (look the row up and resume after it)
and a bare ISO timestamp (legacy clients that sent the last row's ``updated_at``).
Anything else decodes to ``None`` and the caller serves the first page.
"""

from __future__ import annotations

import base64
import binascii
import re
from datetime import UTC, datetime

MAX_CURSOR_LENGTH = 512

_TIMESTAMP_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$"
)


def sort_key(updated_at: datetime, session_id: str) -> tuple[str, str]:
    """The comparison key: ``(normalized ISO timestamp, id)``."""
    if updated_at.tzinfo is None:
        updated_at = updated_at.replace(tzinfo=UTC)
    stamp = updated_at.astimezone(UTC).isoformat(timespec="milliseconds")
    return stamp, session_id


def encode_cursor(updated_at: datetime, session_id: str) -> str:
    """``(updated_at, id)`` → the opaque ``next_before`` token."""
    stamp, sid = sort_key(updated_at, session_id)
    raw = f"{stamp}|{sid}".encode()
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(token: str) -> tuple[str, str] | None:
    """``before`` → ``(timestamp, id)`` for the opaque form; ``None`` otherwise."""
    text = (token or "").strip()
    if not text or len(text) > MAX_CURSOR_LENGTH:
        return None
    try:
        padded = text + "=" * (-len(text) % 4)
        raw = base64.b64decode(padded.encode("ascii"), altchars=b"-_", validate=True)
        decoded = raw.decode("utf-8")
    except (binascii.Error, ValueError, UnicodeEncodeError, UnicodeDecodeError):
        return None
    stamp, separator, session_id = decoded.partition("|")
    if not separator or not stamp or not session_id:
        return None
    if not _TIMESTAMP_RE.match(stamp):
        return None
    try:
        parsed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    return sort_key(parsed, session_id)


def decode_timestamp(token: str) -> str | None:
    """Legacy ``before=<updated_at>`` → the normalized key timestamp."""
    text = (token or "").strip()
    if not text or len(text) > MAX_CURSOR_LENGTH or "T" not in text:
        return None
    if not _TIMESTAMP_RE.match(text):
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return sort_key(parsed, "")[0]


__all__ = ["MAX_CURSOR_LENGTH", "decode_cursor", "decode_timestamp", "encode_cursor", "sort_key"]
