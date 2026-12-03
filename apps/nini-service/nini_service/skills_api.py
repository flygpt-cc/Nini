"""`GET /api/skills` — the read-only skills registry behind the TUI picker.

Two sources are scanned on every request (cheap: one ``iterdir`` per root):

* ``<NINI_HOME>/skills/<name>/SKILL.md`` — Nini's own skills;
* ``~/.config/opencode/skills/<name>/SKILL.md`` — imported from opencode
  (override with ``NINI_OPENCODE_SKILLS``; the test suite points it at a temp dir).

The response is the contract the TUI `@` panel and `/skills` consumers code
against::

    {"items": [{"name": …, "description": …, "source": "nini"|"opencode",
                "path": …, "triggers": [...]}]}

Same-name skills merge with ``.nini`` winning. A broken skill file is skipped,
never a 500: the picker degrades to fewer rows, it does not break the daemon.
"""

from __future__ import annotations

from datetime import UTC, datetime
from email.utils import format_datetime
from typing import Any

from fastapi import APIRouter, Request

router = APIRouter(prefix="/api")


def _load(request: Request, *, query: str = "") -> list[dict[str, Any]]:
    from nini_core.skills import load_skills

    settings = request.app.state.settings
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
    return {
        "items": items,
        "count": len(items),
        "generated_at": format_datetime(generated, usegmt=True),
    }


__all__ = ["router"]
