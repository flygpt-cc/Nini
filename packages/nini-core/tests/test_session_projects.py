"""Phase B storage/engine half: a session is *filed* under its project.

The service tests (`apps/nini-service/tests/test_projects_api.py`) cover the two
endpoints; this file pins the layer underneath, where the rules actually live:

* a session the daemon **creates** gets `project_id`/`path` from the root that
  holds its cwd (before this, only `PATCH {"cwd"}` and the v5 migration ever set
  them, so every live session was invisible to a project filter);
* `projects` gets a row for that root (idempotent by `path`, `last_used`
  refreshed) — without it the id in `sessions.project_id` names nothing;
* the store filters (`list_sessions_page` / `list_pinned_sessions` /
  `count_root_sessions`) never leak another project's rows and keep the §32/§33
  rules intact.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime
from nini_core.roots import project_id, project_row

BASE = datetime(2026, 5, 1, 9, 0, 0, tzinfo=UTC)


def stamp(seconds: float) -> str:
    return (BASE + timedelta(seconds=seconds)).isoformat()


async def make_runtime(kind: str, tmp_path: Path) -> Any:
    (tmp_path / "ws").mkdir(exist_ok=True)
    if kind == "sqlite":
        runtime: Any = SqliteRuntime(
            tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
        )
    else:
        runtime = MemoryRuntime(workspace=tmp_path / "ws", script=[])
    await runtime.start()
    return runtime


async def seed(
    runtime: Any,
    project: str | None,
    session_id: str,
    *,
    updated: float,
    pinned: float | None = None,
    parent_id: str | None = None,
) -> None:
    await runtime.store.insert_session(
        {
            "id": session_id,
            "title": session_id,
            "cwd": "/tmp/ws",
            "model": "m",
            "status": "idle",
            "pinned_at": stamp(pinned) if pinned is not None else None,
            "created_at": stamp(updated),
            "updated_at": stamp(updated),
            "project_id": project,
            "parent_id": parent_id,
        }
    )


async def seed_mirror(
    runtime: Any,
    project: str | None,
    session_id: str,
    *,
    updated: float,
    pinned: float | None = None,
) -> None:
    """An imported mirror (`source='opencode'`) that a project view must hide.

    Production mirrors come from :meth:`import_upsert`, which stamps ``source``
    but no ``project_id``; a mirror can still end up filed under a project (a
    ``PATCH {"cwd"}`` re-files any row). That is precisely the row that used to
    make a project page short: core returned it, the router then dropped it, and
    `has_more` had already been computed on the un-dropped set.
    """
    await runtime.store.import_upsert(
        source="opencode",
        sessions=[
            {
                "id": session_id,
                "source_id": session_id.removeprefix("oc_"),
                "title": session_id,
                "cwd": "/tmp/ws",
                "status": "idle",
                "created_at": stamp(updated),
                "updated_at": stamp(updated),
            }
        ],
    )
    await runtime.store.update_session(
        session_id,
        project_id=project,
        pinned_at=stamp(pinned) if pinned is not None else None,
    )


# ------------------------------------------------------------------- filing
@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_create_session_files_it_under_its_root(kind: str, tmp_path: Path) -> None:
    """A created session carries `project_id`/`path` and its root has a row."""

    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        project = tmp_path / "other-repo"
        (project / "src").mkdir(parents=True)
        try:
            # The workspace is a root from the start, so it is a project too.
            root_session = await runtime.create_session("at ws")
            stored = await runtime.store.get_session(root_session.id)
            assert stored is not None
            expected_root = project_id(tmp_path / "ws")
            assert stored["project_id"] == expected_root
            assert stored["path"] == ""
            assert (await runtime.store.get_project(expected_root)) is not None

            # A registered subdirectory files under that root, with a relative path.
            await runtime.register_workspace(project)
            nested = await runtime.create_session("in src", cwd=str(project / "src"))
            stored = await runtime.store.get_session(nested.id)
            assert stored is not None
            assert stored["project_id"] == project_id(project)
            assert stored["path"] == "src"

            # A subagent is filed the same way; the count below still ignores it.
            # (`_spawn_child` passes the parent's cwd explicitly, so a real child
            # always lands in the parent's project.)
            child = await runtime.create_session(
                "child", cwd=str(project / "src"), parent_id=nested.id
            )
            stored = await runtime.store.get_session(child.id)
            assert stored is not None
            assert stored["project_id"] == project_id(project)
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_create_session_refreshes_last_used_without_forking_the_row(tmp_path: Path) -> None:
    """Filing is idempotent by `path`: one row, newest `last_used`, old `created_at`."""

    async def scenario() -> None:
        runtime = await make_runtime("sqlite", tmp_path)
        project = tmp_path / "other-repo"
        project.mkdir()
        try:
            await runtime.register_workspace(project)
            first_row = await runtime.store.get_project(project_id(project))
            assert first_row is not None
            await runtime.create_session("one", cwd=str(project))
            await runtime.create_session("two", cwd=str(project))
            again = await runtime.store.get_project(project_id(project))
            assert again is not None
            assert str(again["id"]) == str(first_row["id"])
            assert again["created_at"] == first_row["created_at"]
            assert str(again["last_used"]) >= str(first_row["last_used"])
            assert len(await runtime.store.list_projects()) == 1
        finally:
            await runtime.stop()

    asyncio.run(scenario())


# --------------------------------------------------------------- store filters
@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_paging_filters_by_project_and_keeps_the_pin_split(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            for index in range(5):
                await seed(runtime, "pa", f"ses_a{index}", updated=index)
                await seed(runtime, "pb", f"ses_b{index}", updated=index)
            await seed(runtime, "pa", "ses_a_pin", updated=9, pinned=10)
            await seed(runtime, "pb", "ses_b_pin", updated=9, pinned=10)
            # A subagent is a root session's child, not a sidebar row.
            await seed(runtime, "pa", "ses_a_child", updated=8, parent_id="ses_a0")

            rows, has_more = await runtime.store.list_sessions_page(2, project_id="pa")
            assert [row["id"] for row in rows] == ["ses_a4", "ses_a3"]
            assert has_more is True
            # Resume from the runtime's own cursor: the same keyset the service
            # hands the client as `next_before`.
            page, has_more, cursor = await runtime.page_sessions(2, project_id="pa")
            assert [item.id for item in page] == ["ses_a4", "ses_a3"]
            assert cursor is not None
            more, has_more, _ = await runtime.page_sessions(10, cursor, project_id="pa")
            assert [item.id for item in more] == ["ses_a2", "ses_a1", "ses_a0"]
            assert has_more is False

            pinned = await runtime.store.list_pinned_sessions(project_id="pa")
            assert [row["id"] for row in pinned] == ["ses_a_pin"]
            everything = await runtime.store.list_pinned_sessions()
            assert [row["id"] for row in everything] == ["ses_b_pin", "ses_a_pin"]  # tie → id

            counts = await runtime.store.count_root_sessions(["pa", "pb", "missing"])
            assert counts == {"pa": 6, "pb": 6}  # 5 plain + 1 pin; the child is skipped
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_runtime_page_sessions_passes_the_project_filter(kind: str, tmp_path: Path) -> None:
    """The runtime API (what the service calls) narrows page, pins and cursor."""

    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            await seed(runtime, "pa", "ses_a1", updated=1)
            await seed(runtime, "pa", "ses_a2", updated=2)
            await seed(runtime, "pb", "ses_b1", updated=3)
            await seed(runtime, "pa", "ses_a_pin", updated=4, pinned=5)

            page, has_more, cursor = await runtime.page_sessions(10, project_id="pa")
            assert [item.id for item in page] == ["ses_a2", "ses_a1"]
            # A cursor exists (it is the last row's keyset); `has_more` is what
            # the service uses to decide whether to publish it.
            assert has_more is False
            assert cursor == (stamp(1), "ses_a1")
            pins = await runtime.list_pinned_sessions(project_id="pa")
            assert [item.id for item in pins] == ["ses_a_pin"]
            everything, _, _ = await runtime.page_sessions(10)
            assert [item.id for item in everything] == ["ses_b1", "ses_a2", "ses_a1"]
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_get_project_resolves_id_and_realpath(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        project = tmp_path / "other-repo"
        project.mkdir()
        try:
            await runtime.register_workspace(project)
            ident = project_id(project)
            assert (await runtime.get_project(ident))["path"] == str(project.resolve())
            # A path (with a redundant `..`) normalises onto the same row.
            messy = str(tmp_path / "elsewhere" / ".." / "other-repo")
            assert (await runtime.get_project(messy))["id"] == ident
            assert await runtime.get_project("0123456789ab") is None
            assert await runtime.get_project("") is None
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_list_projects_counts_roots_and_sorts_unused_last(tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime("sqlite", tmp_path)
        try:
            used = tmp_path / "used"
            unused = tmp_path / "unused"
            used.mkdir()
            unused.mkdir()
            await runtime.register_workspace(used)
            # A project that exists but was never used has no `last_used` at all.
            await runtime.store.upsert_project(
                project_row(unused, created_at=stamp(0), last_used=None)
            )
            await runtime.create_session("one", cwd=str(used))
            await runtime.create_session("two", cwd=str(used))
            parent = await runtime.create_session("parent", cwd=str(used))
            await runtime.create_session("child", cwd=str(used), parent_id=parent.id)

            items = await runtime.list_projects()
            by_path = {item["path"]: item for item in items}
            assert by_path[str(used.resolve())]["sessions"] == 3
            assert by_path[str(unused.resolve())]["sessions"] == 0
            assert items[0]["path"] == str(used.resolve())
            assert items[-1]["path"] == str(unused.resolve())
            assert items[-1]["last_used"] is None
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_project_page_is_never_short_from_imported_mirrors(kind: str, tmp_path: Path) -> None:
    """A project page counts only core-owned rows, so `limit+1`/`has_more` agree.

    The defect: core returned imported mirrors filed under the project, the
    router dropped them afterwards, and a `limit=1` page went short (even empty)
    while ``has_more`` still said ``True`` — a client reading "empty page = end"
    stopped early. The filter now lives in the store, so the page length and
    ``has_more`` are computed on the same set the client receives.
    """

    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            # Two core rows and three mirrors, all filed under "pa". The mirrors
            # are the *newest*, so an unfiltered page would serve them first and
            # leave the core rows for later pages.
            await seed(runtime, "pa", "ses_core1", updated=5)
            await seed(runtime, "pa", "ses_core2", updated=4)
            await seed_mirror(runtime, "pa", "oc_m1", updated=13)
            await seed_mirror(runtime, "pa", "oc_m2", updated=12)
            await seed_mirror(runtime, "pa", "oc_m3", updated=11)

            # limit=1: walk the whole project. Every page is non-empty until the
            # last one, and the two core rows come out exactly once.
            page, has_more, cursor = await runtime.page_sessions(1, project_id="pa")
            assert [item.id for item in page] == ["ses_core1"]
            assert has_more is True
            assert cursor is not None
            seen = [item.id for item in page]
            while has_more:
                page, has_more, cursor = await runtime.page_sessions(1, cursor, project_id="pa")
                assert page, "a project page before the end must never be empty"
                seen.extend(item.id for item in page)
            assert seen == ["ses_core1", "ses_core2"]
            assert has_more is False

            # limit=3 (> the real rows): the two core rows and a clean end.
            page, has_more = await runtime.store.list_sessions_page(3, project_id="pa")
            assert [row["id"] for row in page] == ["ses_core1", "ses_core2"]
            assert has_more is False

            # Regression: without `project_id` the machine-wide list is unchanged
            # — imported mirrors are still there, newest first.
            everything, _ = await runtime.store.list_sessions_page(10)
            everything_ids = [row["id"] for row in everything]
            assert everything_ids[:3] == ["oc_m1", "oc_m2", "oc_m3"]
            assert {"ses_core1", "ses_core2"} <= set(everything_ids)

            # Counting matches the page: mirrors are not project rows.
            counts = await runtime.store.count_root_sessions(["pa"])
            assert counts == {"pa": 2}
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_project_pins_exclude_imported_mirrors(kind: str, tmp_path: Path) -> None:
    """`list_pinned_sessions(project_id=…)` returns core-held pins only."""

    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            await seed(runtime, "pa", "ses_core_pin", updated=2, pinned=5)
            await seed_mirror(runtime, "pa", "oc_mirror_pin", updated=3, pinned=9)

            pinned = await runtime.store.list_pinned_sessions(project_id="pa")
            assert [row["id"] for row in pinned] == ["ses_core_pin"]
            # Machine-wide pins still show the mirror (unchanged behaviour).
            everything = await runtime.store.list_pinned_sessions()
            assert [row["id"] for row in everything] == ["oc_mirror_pin", "ses_core_pin"]
        finally:
            await runtime.stop()

    asyncio.run(scenario())
