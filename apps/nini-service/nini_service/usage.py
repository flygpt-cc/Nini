"""T825 — token usage aggregation and user quota enforcement (contract §43.9.8).

One implementation, one data source: `console_calls.usage_json` folded across the
sessions a user's pairing codes own (`sessions.owner_code_id` → the
`guest_users.codes[].code_id` set of that user). `messages.data.usage` is **not**
read here — two sources would drift, and a later `/api/usage/stats` (T823) is
expected to reuse `console_usage_for_codes()` below rather than write a second
aggregation.

Quota rules (frozen by the T825 card):

* user-level: a person's quota follows the `guest_users` row, not one code, so
  two codes of the same person sum together;
* `NULL` = unlimited (not 0 = unlimited);
* only real persisted numbers, no estimates;
* `input` / `output` count against the quota; `cached` and `reasoning` are
  reported separately and **do not** count (they are not incremental cost — the
  stored `input` already contains the cache hit and `output` already contains
  reasoning, see `insights_api` model board notes);
* over-limit refuses **new** prompts (HTTP 429 `quota_exceeded`), never aborts a
  turn already running; host actors are never limited.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from typing import Any

from nini_core.usage_stats import USAGE_KEYS

from nini_service.errors import ApiError
from nini_service.guest_policy import is_guest, is_host_access

log = logging.getLogger("nini_service.usage")

#: `usage_json` keys that count against the quota. `cached` / `reasoning` are
#: reported but excluded — see module docstring.
QUOTA_KEYS = ("input", "output")
REPORTED_KEYS = ("cached", "reasoning")
# The four token counters have one definition (core `usage_stats.USAGE_KEYS`):
# `input`/`output`/`cached`/`reasoning` — the same keys the aggregate reads.
_USAGE_COLUMNS = USAGE_KEYS


def _empty() -> dict[str, int]:
    return {key: 0 for key in _USAGE_COLUMNS}


def _loads(raw: Any) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _as_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return max(value, 0)
    if isinstance(value, float):
        return max(int(value), 0)
    if isinstance(value, str):
        try:
            return max(int(float(value)), 0)
        except ValueError:
            return 0
    return 0


def fold_usage_rows(rows: list[Any]) -> dict[str, int]:
    """Fold `console_calls.usage_json` values into the four counters."""
    totals = _empty()
    for row in rows:
        raw = row[0] if isinstance(row, (tuple, list)) else row
        usage = _loads(raw)
        for key in _USAGE_COLUMNS:
            totals[key] += _as_int(usage.get(key))
    return totals


async def console_usage_for_codes(
    runtime: Any, settings: Any, code_ids: list[str]
) -> dict[str, int]:
    """Sum `console_calls.usage_json` for sessions owned by `code_ids`.

    The single aggregation implementation for the quota gate; T823's
    `/api/usage/stats` should reuse it instead of reading `messages.data.usage`.
    A missing table/DB (fresh install, stub runtime) reads as all zeros.
    """
    if not code_ids:
        return _empty()
    from nini_service.insights_api import _fetch, _reader

    placeholders = ",".join("?" for _ in code_ids)
    sql = (
        "SELECT usage_json FROM console_calls "
        f"WHERE session IN (SELECT id FROM sessions WHERE owner_code_id IN ({placeholders}))"
    )
    try:
        async with _reader(runtime, settings) as connection:
            rows = await _fetch(connection, sql, tuple(code_ids))
    except (sqlite3.Error, OSError) as exc:
        log.warning("quota: cannot read console_calls (%s); treating usage as zero", exc)
        return _empty()
    return fold_usage_rows(rows)


async def user_token_usage(runtime: Any, settings: Any, user: Any) -> dict[str, int]:
    """All four counters for one `guest_users` row (all its codes)."""
    codes = [entry.code_sha256 for entry in getattr(user, "codes", []) if entry.code_sha256]
    return await console_usage_for_codes(runtime, settings, codes)


def quota_view(user: Any, usage: dict[str, int]) -> dict[str, Any]:
    """`GET /api/guest/users/{id}` projection: `{in:{limit,used}, out:{limit,used}}`."""
    return {
        "in": {"limit": user.token_quota_in, "used": int(usage.get("input", 0))},
        "out": {"limit": user.token_quota_out, "used": int(usage.get("output", 0))},
    }


def quota_excluded(usage: dict[str, int]) -> dict[str, Any]:
    """Explicit account of what does not count, and why."""
    return {
        "cached": int(usage.get("cached", 0)),
        "reasoning": int(usage.get("reasoning", 0)),
        "reason": "not incremental cost: input includes the cache hit, output includes reasoning",
    }


def quota_refusal(user: Any, usage: dict[str, int]) -> ApiError | None:
    """Return the 429 to raise when a new prompt exceeds this user's quota."""
    if user is None:
        return None
    checks = (
        ("in", user.token_quota_in, int(usage.get("input", 0))),
        ("out", user.token_quota_out, int(usage.get("output", 0))),
    )
    for dimension, limit, used in checks:
        if limit is None:
            continue
        if used >= int(limit):
            return ApiError(
                429,
                "quota_exceeded",
                (
                    f"guest token quota exceeded ({dimension}: {used}/{limit}); "
                    "a new prompt is refused, the running turn is not interrupted"
                ),
                extra={
                    "dimension": dimension,
                    "limit": int(limit),
                    "used": used,
                    **quota_excluded(usage),
                },
            )
    return None


async def prompt_quota_refusal(state: Any, actor: dict[str, Any] | None) -> ApiError | None:
    """The one quota judgement shared by REST and WS prompt entry points.

    Host actors and guests whose code is not attached to any user row are not
    limited; `NULL` quota is unlimited.
    """
    if not is_guest(actor) or is_host_access(actor):
        return None
    code_id = (actor or {}).get("code_id")
    pairing = getattr(getattr(state, "relay", None), "pairing", None)
    if not code_id or pairing is None:
        return None
    user_id = pairing.user_for_code(code_id)
    if not user_id:
        return None
    user = pairing.user(user_id)
    if user is None:
        return None
    if user.token_quota_in is None and user.token_quota_out is None:
        return None
    settings = getattr(state, "settings", None)
    runtime = getattr(state, "runtime", None)
    usage = await user_token_usage(runtime, settings, user)
    return quota_refusal(user, usage)


__all__ = [
    "console_usage_for_codes",
    "fold_usage_rows",
    "prompt_quota_refusal",
    "quota_excluded",
    "quota_refusal",
    "quota_view",
    "user_token_usage",
]
