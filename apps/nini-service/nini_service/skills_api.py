"""`GET /api/skills` — the read-only skills registry behind the TUI picker.

Two sources are scanned on every request (cheap: one ``iterdir`` per root):

* ``<NINI_HOME>/skills/<name>/SKILL.md`` — Nini's own skills;
* ``~/.config/opencode/skills/<name>/SKILL.md`` — imported from opencode
  (override with ``NINI_OPENCODE_SKILLS``; the test suite points it at a temp dir).

The response is the contract the TUI `@` panel and `/skills` consumers code
against::

    {"items": [{"name": …, "description": …, "source": "nini"|"opencode"|<remote>,
                "path": …, "triggers": [...], "stale": false}]}

Same-name skills merge with ``.nini`` > remote > opencode. A broken skill file is
skipped, never a 500: the picker degrades to fewer rows, it does not break the
daemon.

``stale`` is per item (ADR-0004 §4.4): a remote catalogue served from cache
because its origin was unreachable keeps its rows but flags them, so a client can
render "离线缓存" instead of presenting a frozen list as live. ``sources`` in the
envelope reports which remotes answered, which were stale, and which failed
outright — an operator needs to see a remote that has *never* worked, and that
distinction is invisible in the item list alone.
"""

from __future__ import annotations

from datetime import UTC, datetime
from email.utils import format_datetime
from typing import Any

from fastapi import APIRouter, Request

router = APIRouter(prefix="/api")


def _runtime(request: Request) -> Any | None:
    return getattr(request.app.state, "runtime", None)


def _load(request: Request, *, query: str = "") -> list[dict[str, Any]]:
    from nini_core.skills import load_skills

    settings = request.app.state.settings
    runtime = _runtime(request)
    # The real runtime owns the registry (local + remote, already merged). The
    # in-repo stub has no skills concept at all, so it falls back to a plain
    # local scan — same rows as before, just without remote sources.
    skills = getattr(runtime, "skills", None) if runtime is not None else None
    if skills is None:
        skills = load_skills(home=settings.home)
    needle = query.strip().lower()
    items: list[dict[str, Any]] = []
    for skill in skills:
        haystack = " ".join([skill.name, skill.description, *skill.triggers]).lower()
        if needle and needle not in haystack:
            continue
        items.append(skill.as_dict())
    return items


@router.get("/skills")
async def list_skills(request: Request, q: str = "") -> dict[str, Any]:
    """The registry, newest scan. ``q`` is a case-insensitive substring filter."""

    items = _load(request, query=q)
    generated = datetime.now(UTC)
    runtime = _runtime(request)
    payload: dict[str, Any] = {
        "items": items,
        "count": len(items),
        "generated_at": format_datetime(generated, usegmt=True),
    }
    if runtime is not None:
        payload["stale"] = bool(getattr(runtime, "skills_stale", False))
        unavailable = getattr(runtime, "skills_unavailable", [])
        if unavailable:
            payload["unavailable_sources"] = unavailable
    return payload


__all__ = ["router"]
