"""Short-lived, path-scoped media tokens for `GET /api/files/raw` (contract §41.8).

An `<img>` / `<audio>` / `<video>` cannot send `Authorization`, so the only way
to point one at `files.raw` used to be `?token=<the daemon bearer>`. That put a
machine-wide credential into a DOM attribute, a browser cache key, a new-tab
address bar and the server's access log — one leaked URL = the whole daemon.

This module is the replacement: an opaque token that is

* **short-lived** (300 s by default) — a leaked URL stops working on its own;
* **scope-bound** — it names one canonical, root-relative path prefix and the
  root it was minted for, so it reads that file (or that directory) and nothing
  else;
* **single-purpose** — it is only accepted on `GET`/`HEAD /api/files/raw` (see
  `security.TokenAuthMiddleware`), never as an `Authorization` credential and
  never on another route;
* **never logged** — the audit ring has a field allowlist, so the token string
  cannot reach an event even if a caller tries to pass it.

Grants live in memory: a token that survives a restart is a token that outlives
the process that could reason about its scope. Losing them on restart is the
desired behaviour (the client re-mints and playback resumes at its position).
"""

from __future__ import annotations

import logging
import re
import secrets
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

#: Contract §41.8: five minutes. Long enough for a seek-heavy clip, short enough
#: that a URL copied out of the address bar is worthless by the time it is used.
MEDIA_TOKEN_TTL_DEFAULT = 300.0
#: Below a minute the client's renewal timer has no room to work; above fifteen
#: the "short-lived" promise is gone.
MEDIA_TOKEN_TTL_MIN = 30.0
MEDIA_TOKEN_TTL_MAX = 900.0
#: 32 random bytes → 43 urlsafe characters. Guessing is not a threat model.
MEDIA_TOKEN_BYTES = 32
#: Grants are cheap but not free: a long-lived tab may re-mint every few minutes.
MEDIA_TOKEN_CAPACITY = 2048
#: Denials are the interesting half of the audit; 200 mirrors the guest ring.
MEDIA_TOKEN_AUDIT_CAPACITY = 200


def clamp_ttl(ttl: float | None) -> float:
    """`None` → the documented default; junk/NaN → the default; else clamped."""
    if ttl is None:
        return MEDIA_TOKEN_TTL_DEFAULT
    try:
        value = float(ttl)
    except (TypeError, ValueError):
        return MEDIA_TOKEN_TTL_DEFAULT
    if value != value:  # NaN
        return MEDIA_TOKEN_TTL_DEFAULT
    return min(MEDIA_TOKEN_TTL_MAX, max(MEDIA_TOKEN_TTL_MIN, value))


def normalize_prefix(value: str | None) -> str:
    """The canonical root-relative scope a client asked for.

    Rejects — never silently repairs — the three shapes that would turn a scope
    into something wider than it looks: an absolute path, a control character,
    and `..`. A `.` or empty segment is dropped because it names the same entry
    (`a/./b` *is* `a/b`), which keeps a hand-written request working without
    inventing a new target.

    Raises `ValueError`; the route maps it to `400 invalid_scope`.
    """
    raw = (value or "").strip().replace("\\", "/")
    if not raw:
        raise ValueError("scope path is required")
    if raw.startswith("/"):
        raise ValueError("scope path must be relative to its root")
    if any(ord(char) < 0x20 or char == "\x7f" for char in raw):
        raise ValueError("scope path contains a control character")
    segments = [segment for segment in raw.split("/") if segment not in ("", ".")]
    if any(segment == ".." for segment in segments):
        raise ValueError("scope path may not climb out of its root")
    if not segments:
        raise ValueError("scope path must name a file or a directory")
    return "/".join(segments)


@dataclass(frozen=True)
class MediaGrant:
    """One issued media token and the exact region it may read."""

    token: str
    #: Canonical root-relative prefix (never empty; `.` is refused at issue).
    prefix: str
    #: `str(FileService.root)` at issue time — realpath-ed, so a token minted for
    #: one `?root=` cannot be replayed against another one.
    root: str
    #: Epoch seconds.
    expires_at: float
    #: `host` or `guest:<code_id>` — for the audit trail only.
    subject: str

    def covers(self, relative: str) -> bool:
        """`relative` is the prefix itself or lives below it (segment-aware)."""
        if relative == self.prefix:
            return True
        return relative.startswith(self.prefix + "/")


class MediaTokenStore:
    """In-memory grants with an injectable clock (tests drive expiry directly)."""

    def __init__(self, *, capacity: int = MEDIA_TOKEN_CAPACITY) -> None:
        self._clock: Callable[[], float] = time.time
        self._grants: dict[str, MediaGrant] = {}
        self.capacity = capacity

    def bind_clock(self, clock: Callable[[], float]) -> None:
        """Replace the time source (a test's fake clock, never per request)."""
        self._clock = clock

    def now(self) -> float:
        return self._clock()

    def issue(
        self,
        *,
        prefix: str,
        root: str,
        subject: str,
        ttl: float | None = None,
    ) -> MediaGrant:
        if not prefix or prefix == ".":
            raise ValueError("a media token needs a non-empty scope prefix")
        issued = self._clock()
        grant = MediaGrant(
            token=secrets.token_urlsafe(MEDIA_TOKEN_BYTES),
            prefix=prefix,
            root=root,
            expires_at=issued + clamp_ttl(ttl),
            subject=subject,
        )
        self._grants[grant.token] = grant
        self._prune(issued)
        return grant

    def lookup(self, token: str | None) -> MediaGrant | None:
        """The grant for `token` **regardless of expiry** (`None` = never minted)."""
        if not token:
            return None
        return self._grants.get(token)

    def resolve(self, token: str | None) -> MediaGrant | None:
        """The grant for `token` if it is still valid; expired tokens are dropped."""
        grant = self.lookup(token)
        if grant is None:
            return None
        if grant.expires_at <= self._clock():
            self._grants.pop(grant.token, None)
            return None
        return grant

    def drop(self, token: str | None) -> None:
        """Forget one grant (expired, or refused so hard the client must re-mint)."""
        if token:
            self._grants.pop(token, None)

    def _prune(self, now: float) -> None:
        if len(self._grants) <= self.capacity:
            return
        for token in [key for key, grant in self._grants.items() if grant.expires_at <= now]:
            self._grants.pop(token, None)
        overflow = len(self._grants) - self.capacity
        if overflow > 0:
            # Insertion order == issue order; the oldest grants are the closest
            # to expiry, so dropping from the front is the least surprising.
            for token in list(self._grants)[:overflow]:
                self._grants.pop(token, None)

    def __len__(self) -> int:
        return len(self._grants)


#: The **only** fields an audit entry may carry. The allowlist — not the caller —
#: is what guarantees a token string can never be recorded, even by mistake.
AUDIT_FIELDS: tuple[str, ...] = (
    "prefix",
    "root",
    "expires_at",
    "ttl",
    "subject",
    "reason",
    "method",
    "path",
    "route",
    "claimed_prefix",
)


def _utc_iso(seconds: float) -> str:
    return (
        datetime.fromtimestamp(seconds, UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


class MediaTokenAudit:
    """In-memory ring of issue/deny events; never persisted, never carries a token."""

    def __init__(self, *, capacity: int = MEDIA_TOKEN_AUDIT_CAPACITY) -> None:
        self._records: deque[dict[str, Any]] = deque(maxlen=capacity)

    def record(self, event: str, **fields: Any) -> dict[str, Any]:
        entry: dict[str, Any] = {"type": event, "at": _utc_iso(time.time())}
        for key in AUDIT_FIELDS:
            if key in fields and fields[key] is not None:
                entry[key] = fields[key]
        self._records.append(entry)
        return entry

    def record_rejection(self, reason: str, **fields: Any) -> dict[str, Any] | None:
        """Record a refusal unless this reason is already flooding the ring.

        `None` tells the caller "not recorded, do not publish it either": one
        refusal is evidence, ten thousand are an amplification.
        """
        recent = list(self._records)[-FLOOD_WINDOW:]
        if len(recent) >= FLOOD_WINDOW and all(
            entry.get("type") == "media.token.rejected" and entry.get("reason") == reason
            for entry in recent
        ):
            return None
        return self.record("media.token.rejected", reason=reason, **fields)

    def recent(self, limit: int | None = None) -> list[dict[str, Any]]:
        items = list(self._records)
        if limit is not None and limit >= 0:
            return items[-limit:] if limit else []
        return items

    def clear(self) -> None:
        self._records.clear()

    def __len__(self) -> int:
        return len(self._records)


#: Query parameter that carries the token. Defined here (not in `security`) so
#: the redaction filter below and the middleware cannot drift apart.
MEDIA_TOKEN_PARAM = "mt"

#: What a token we minted looks like (`secrets.token_urlsafe(32)`): 43 chars of
#: urlsafe base64. The middleware uses it to refuse obvious junk *before* the
#: route runs, so an unauthenticated `?mt=<garbage>` loop cannot reach the
#: audit/event path at all. A wrong-shaped value was never a token, so it is not
#: audited — otherwise the audit ring itself becomes the amplification.
MEDIA_TOKEN_SHAPE = re.compile(r"^[A-Za-z0-9_-]{43}$")

#: After this many identical rejections in a row, further ones are not recorded.
#: A valid-shaped but unknown token is still an unauthenticated caller; without
#: this, a loop turns the ring and the `/ws` log into a flood.
FLOOD_WINDOW = 20

#: `?mt=…` / `&mt=…` up to the next separator. The value can be anything
#: urlsafe-base64 produces; we never try to be clever about character classes,
#: because a missed match means a credential in a log file.
MEDIA_TOKEN_QUERY_RE = re.compile(r"([?&])" + MEDIA_TOKEN_PARAM + r"=[^&\s\"']*")

REDACTED = "<redacted>"


class RedactMediaTokens(logging.Filter):
    """Keep `?mt=…` out of the access log (contract §41.8, "never in a log").

    uvicorn logs the raw request path, query string included. A 300-second
    token in a log line is still a token: it is worth an access log line, not a
    credential. Only the *token* is rewritten — `path`, `root` and every other
    parameter stay readable, so the log keeps answering "which file".
    """

    def filter(self, record: logging.LogRecord) -> bool:  # noqa: A003 - logging API
        args = record.args
        # uvicorn's access record is `(client, method, full_path, version, status)`.
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            redacted = MEDIA_TOKEN_QUERY_RE.sub(r"\1" + MEDIA_TOKEN_PARAM + "=" + REDACTED, args[2])
            if redacted != args[2]:
                record.args = (*args[:2], redacted, *args[3:])
        return True


def install_log_redaction(logger_name: str = "uvicorn.access") -> RedactMediaTokens:
    """Attach the filter once (idempotent — `main()` may be called twice in tests)."""
    logger = logging.getLogger(logger_name)
    for existing in logger.filters:
        if isinstance(existing, RedactMediaTokens):
            return existing
    filter_ = RedactMediaTokens()
    logger.addFilter(filter_)
    return filter_
