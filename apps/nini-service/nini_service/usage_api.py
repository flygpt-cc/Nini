"""T823 — `GET /api/usage/stats` (contract §55).

Token usage aggregated over `console_calls.usage_json` (the same source and
four counters as T825's quota gate), grouped by one or two dimensions from
`project | agent | code | user`. Only token counts are returned — never an
amount, currency, price or estimate field.

The response shape is frozen in contract §55:

    {
      "generated_at": "…Z",
      "group_by": ["project"],
      "tz": "Asia/Shanghai",
      "rows": [
        {"project": "…", "input": 0, "output": 0, "cached": 0,
         "reasoning": 0, "total": 0, "calls": 0, "sessions": 0}
      ],
      "totals": {…same counters…},
      "coverage": {
        "from": "…", "to": "…",
        "window_from": "…"|null, "window_to": "…"|null,
        "instrumented_from": "…"|null,
        "unattributed_calls": 0, "unattributed_tokens": 0
      }
    }
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Query, Request
from nini_core.usage_stats import DIMENSIONS, aggregate_usage_stats

from nini_service.errors import ApiError, unprocessable
from nini_service.insights_api import _reader, local_runtime
from nini_service.models import iso, now

router = APIRouter(prefix="/api")

#: `/api/info.capabilities` bit: a client renders the usage dashboard only when
#: the daemon actually owns the local call log (same rule as `insights.*`).
USAGE_STATS = "usage.stats"

_DATE_ONLY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def usage_stats_available(runtime: object) -> bool:
    """Whether this runtime keeps the `console_calls` table on this machine.

    Same rule as `insights.*`: an adapter router with a local `core_runtime`
    still owns the table; a pure external adapter does not.
    """
    return local_runtime(runtime) is not None


def _parse_dimensions(raw: str | None) -> list[str]:
    allowed = ", ".join(DIMENSIONS)
    if raw is None or not raw.strip():
        raise ApiError(
            400,
            "invalid_group_by",
            f"group_by is required; allowed: {allowed}",
            extra={"allowed": list(DIMENSIONS)},
        )
    parts = [part.strip() for part in raw.split(",")]
    if (
        len(parts) > 2
        or any(part not in DIMENSIONS for part in parts)
        or len(set(parts)) != len(parts)
    ):
        raise ApiError(
            400,
            "invalid_group_by",
            f"unknown group_by {raw!r}; allowed: {allowed} (1 or 2 distinct dimensions)",
            extra={"allowed": list(DIMENSIONS)},
        )
    return parts


def _zone(raw: str | None) -> tuple[str, ZoneInfo]:
    name = (raw or "UTC").strip() or "UTC"
    try:
        return name, ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ApiError(
            400,
            "invalid_tz",
            f"unknown tz {name!r}; pass an IANA name such as UTC or Asia/Shanghai",
        ) from None


def _parse_bound(raw: str | None, zone: ZoneInfo, *, end: bool) -> datetime | None:
    if raw is None or not raw.strip():
        return None
    text = raw.strip()
    try:
        if _DATE_ONLY.fullmatch(text):
            day = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=zone)
            value = day + timedelta(days=1) - timedelta(microseconds=1) if end else day
        else:
            value = datetime.fromisoformat(text.replace("Z", "+00:00"))
            if value.tzinfo is None:
                value = value.replace(tzinfo=zone)
    except ValueError:
        raise ApiError(
            400,
            "invalid_time",
            f"invalid time {text!r}; pass an ISO date (YYYY-MM-DD) or an ISO timestamp",
        ) from None
    return value.astimezone(UTC)


@router.get("/usage/stats")
async def usage_stats(
    request: Request,
    group_by: str | None = None,
    from_: str | None = Query(None, alias="from"),
    to: str | None = None,
    tz: str = "UTC",
    include_subagents: bool = True,
) -> dict[str, object]:
    """Token usage grouped by `group_by` (1–2 of project/agent/code/user)."""
    dimensions = _parse_dimensions(group_by)
    tz_name, zone = _zone(tz)
    start = _parse_bound(from_, zone, end=False)
    end = _parse_bound(to, zone, end=True)
    if start is not None and end is not None and start > end:
        raise ApiError(400, "invalid_range", "'from' must not be later than 'to'")
    runtime = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise unprocessable("no runtime is attached to this daemon")
    async with _reader(runtime, request.app.state.settings) as connection:
        result = await aggregate_usage_stats(
            connection,
            dimensions=dimensions,
            start=start,
            end=end,
            include_subagents=include_subagents,
        )
    coverage = dict(result["coverage"])
    coverage["window_from"] = start.isoformat() if start is not None else None
    coverage["window_to"] = end.isoformat() if end is not None else None
    return {
        "generated_at": iso(now()),
        "group_by": list(dimensions),
        "tz": tz_name,
        "rows": result["rows"],
        "totals": result["totals"],
        "coverage": coverage,
    }


__all__ = ["USAGE_STATS", "router", "usage_stats", "usage_stats_available"]
