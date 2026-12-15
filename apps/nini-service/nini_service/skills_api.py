"""`GET /api/skills` — the read-only skills registry behind the TUI picker.

Sources, in priority order (ADR-0004, amended by T1287/T1288):

* ``project`` — ``<project root>/.nini/skills/<name>/SKILL.md``;
* ``nini`` — ``<NINI_HOME>/skills/<name>/SKILL.md``;
* ``remote`` — http(s) catalogues (configured per daemon, id = skill ``source``).

The legacy ``~/.config/opencode/skills`` directory is **not** scanned any more;
operators move skills to ``<NINI_HOME>/skills`` or the project's ``.nini/skills``.

The response keeps the original contract (``items`` / ``count`` /
``generated_at`` and each item's ``name/description/source/path/triggers/stale``)
and adds the T1288 observability fields:

* item ``permission`` — ``allow | ask | deny`` (default ``ask``);
* envelope ``stale`` / ``unavailable_sources`` — remote cache/offline state;
* envelope ``sources`` — per-source ``{source, kind, count, stale, available}``
  (local ``project``/``nini`` rows first, then every configured/seen remote);
* envelope ``index`` — the always-on skill index accounting
  ``{tokens_est, max_tokens, included, trimmed}`` (≤300 tokens by construction).

``stale`` / ``unavailable_sources`` are also exposed by ``GET /api/info.skills``
through :func:`skills_observation`. A broken skill file is skipped, never a 500:
the picker degrades to fewer rows, it does not break the daemon.
"""

from __future__ import annotations

from datetime import UTC, datetime
from email.utils import format_datetime
from typing import Any

from fastapi import APIRouter, Request
from nini_core.skills import (
    SKILL_INDEX_TOKEN_BUDGET,
    Skill,
    build_skill_index,
    load_skills,
)

router = APIRouter(prefix="/api")

LOCAL_SOURCES = ("project", "nini")


def _runtime(request: Request) -> Any | None:
    return getattr(request.app.state, "runtime", None)


def _collect(request: Request) -> tuple[list[Skill], bool, list[str], list[str]]:
    """``(skills, stale, unavailable_sources, recent)`` for this daemon."""

    settings = request.app.state.settings
    runtime = _runtime(request)
    skills: list[Skill] | None = None
    if runtime is not None:
        try:
            raw = getattr(runtime, "skills", None)
            if raw is not None:
                skills = list(raw)
        except (AttributeError, TypeError):
            skills = None
    if skills is None:
        # The in-repo stub (and any runtime without a registry) still scans the
        # daemon's own home + workspace project root.
        skills = load_skills(home=settings.home, project_root=settings.workspace)
    stale = bool(getattr(runtime, "skills_stale", False)) if runtime is not None else False
    unavailable_raw = getattr(runtime, "skills_unavailable", []) if runtime is not None else []
    unavailable = [str(item) for item in unavailable_raw or []]
    recent_raw: Any = getattr(runtime, "skills_recent", ()) if runtime is not None else ()
    if callable(recent_raw):
        recent_raw = recent_raw()
    recent = [str(item) for item in recent_raw or ()]
    return skills, stale, unavailable, recent


def _index_payload(skills: list[Skill], recent: list[str]) -> dict[str, Any]:
    index = build_skill_index(skills, recent=recent)
    return {
        "tokens_est": index.tokens_est,
        "max_tokens": SKILL_INDEX_TOKEN_BUDGET,
        "included": list(index.included),
        "trimmed": list(index.trimmed),
    }


def _sources_payload(
    request: Request, skills: list[Skill], unavailable: list[str]
) -> list[dict[str, Any]]:
    counts: dict[str, int] = {}
    stale_by: dict[str, bool] = {}
    for skill in skills:
        counts[skill.source] = counts.get(skill.source, 0) + 1
        stale_by[skill.source] = stale_by.get(skill.source, False) or bool(skill.stale)
    rows: list[dict[str, Any]] = [
        {
            "source": source,
            "kind": "local",
            "count": counts.get(source, 0),
            "stale": False,
            "available": True,
        }
        for source in LOCAL_SOURCES
    ]
    remote_ids: list[str] = []
    runtime = _runtime(request)
    for source in getattr(runtime, "skill_sources", []) or [] if runtime is not None else []:
        source_id = getattr(source, "source_id", None)
        if source_id and str(source_id) not in remote_ids:
            remote_ids.append(str(source_id))
    for source in counts:
        if source not in LOCAL_SOURCES and source not in remote_ids:
            remote_ids.append(source)
    for source in unavailable:
        if source not in LOCAL_SOURCES and source not in remote_ids:
            remote_ids.append(source)
    for source_id in remote_ids:
        rows.append(
            {
                "source": source_id,
                "kind": "remote",
                "count": counts.get(source_id, 0),
                "stale": bool(stale_by.get(source_id, False)),
                "available": source_id not in unavailable,
            }
        )
    return rows


def skills_observation(request: Request) -> dict[str, Any]:
    """The ``/api/info.skills`` observation object (metadata only, never bodies)."""

    skills, stale, unavailable, recent = _collect(request)
    return {
        "count": len(skills),
        "stale": stale,
        "unavailable_sources": unavailable,
        "sources": _sources_payload(request, skills, unavailable),
        "index": _index_payload(skills, recent),
        "recent": recent,
    }


@router.get("/skills")
async def list_skills(request: Request, q: str = "") -> dict[str, Any]:
    """The registry, newest scan. ``q`` is a case-insensitive substring filter."""

    skills, stale, unavailable, recent = _collect(request)
    needle = q.strip().lower()
    items: list[dict[str, Any]] = []
    for skill in skills:
        haystack = " ".join([skill.name, skill.description, *skill.triggers]).lower()
        if needle and needle not in haystack:
            continue
        items.append(skill.as_dict())
    generated = datetime.now(UTC)
    return {
        "items": items,
        "count": len(items),
        "generated_at": format_datetime(generated, usegmt=True),
        "stale": stale,
        "unavailable_sources": unavailable,
        "sources": _sources_payload(request, skills, unavailable),
        "index": _index_payload(skills, recent),
    }


__all__ = ["router", "skills_observation"]
