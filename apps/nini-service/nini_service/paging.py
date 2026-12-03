"""Paging boundaries for the session list (`GET /api/sessions?before=`).

`GET /api/sessions` walks the list `updated_at DESC, id DESC`. The precise
resume point is the *pair* `(updated_at, id)` of the last row a page returned,
because `updated_at` alone is not unique — two sessions written in the same
millisecond would either be skipped or repeated when the page boundary lands
between them.

The pair is serialised as `base64url("<updated_at>|<id>")` and handed to the
client as `next_before`. Clients must treat it as opaque: its content is a
storage detail (the raw column value, with full microsecond precision) and is
not the same string as the millisecond-truncated `updated_at` in the item
payload.

Two ways in, one way out:

* `decode_before` accepts that opaque cursor **and** the legacy
  `?before=<updated_at>` timestamp that shipped Web/Mobile builds send (they
  used the last listed session's `updated_at`, which the old service ignored);
* every response still answers with a `next_before` cursor, so a legacy client
  can walk page by page and then continues on the exact cursor form.
"""

from __future__ import annotations

import base64
import binascii
import re
from datetime import UTC, datetime

#: The decoded cursor: raw stored `updated_at` and the session id.
SessionCursor = tuple[str, str]

#: A `next_before` value is at most a timestamp + a session id; anything longer
#: is junk (and would be a cheap way to make the server allocate big strings).
MAX_CURSOR_LENGTH = 512

#: Stored timestamps are ISO-8601 (`2026-12-03T04:46:14.732233+00:00`). The
#: shape check keeps arbitrary bytes out of the SQL comparison without having to
#: be lenient about formats the store never writes.
_TIMESTAMP_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$"
)
_SESSION_ID_RE = re.compile(r"^[^\s|]{1,200}$")


class InvalidCursor(ValueError):
    """`before` is not a cursor this server produced (→ `400 invalid_cursor`)."""


def encode_session_cursor(updated_at: str, session_id: str) -> str:
    """`(updated_at, id)` → the opaque `next_before` token."""
    raw = f"{updated_at}|{session_id}".encode()
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_before(token: str) -> SessionCursor | datetime:
    """`before` → a keyset cursor, or a legacy instant (pre-cursor clients).

    Two accepted forms, tried in order:

    1. the opaque cursor this server mints (`base64url("<updated_at>|<id>")`);
    2. a bare ISO-8601 timestamp — what shipped Web/Mobile builds send, because
       they used the last listed session's `updated_at` as the cursor (the
       service ignored it, so those clients silently could not page at all).

    Form 2 is lossy by construction (the wire timestamp is truncated to
    milliseconds and carries no id), so it is mapped to an exclusive instant:
    rows written in that same millisecond are skipped rather than repeated.
    Clients that want exact paging must use `next_before`.

    Anything else raises :class:`InvalidCursor` (`400 invalid_cursor`).
    """
    cursor = _decode_opaque_cursor(token)
    if cursor is not None:
        return cursor
    legacy = _decode_legacy_timestamp(token)
    if legacy is not None:
        return legacy
    raise InvalidCursor("before is neither a cursor nor an ISO-8601 timestamp")


def _decode_opaque_cursor(token: str) -> SessionCursor | None:
    """The cursor form; `None` when the token simply is not one."""
    text = token.strip()
    if not text or len(text) > MAX_CURSOR_LENGTH:
        return None
    try:
        padded = text + "=" * (-len(text) % 4)
        # `validate=True` matters: the lenient decoder silently drops characters
        # outside the alphabet, which would turn mangled tokens into a payload.
        raw = base64.b64decode(padded.encode("ascii"), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError, UnicodeEncodeError):
        return None
    try:
        decoded = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    updated_at, separator, session_id = decoded.partition("|")
    if not separator or not updated_at or not session_id:
        return None
    if not _TIMESTAMP_RE.match(updated_at) or not _SESSION_ID_RE.match(session_id):
        return None
    try:
        datetime.fromisoformat(updated_at.replace("Z", "+00:00"))
    except ValueError:
        return None
    return updated_at, session_id


def _decode_legacy_timestamp(token: str) -> datetime | None:
    """`before=<updated_at>` from a pre-cursor client; `None` when it is not one."""
    text = token.strip()
    if not text or len(text) > MAX_CURSOR_LENGTH or "T" not in text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def decode_session_cursor(token: str) -> SessionCursor:
    """Strict cursor-only decode (raises :class:`InvalidCursor` otherwise).

    Kept for callers that only ever hand out cursors (e.g. tests, tooling);
    the HTTP surface uses :func:`decode_before`, which also accepts the legacy
    timestamp form.
    """
    cursor = _decode_opaque_cursor(token)
    if cursor is None:
        raise InvalidCursor("not a cursor issued by this server")
    return cursor
