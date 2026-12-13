"""Phase B — "project → many sessions" over the real REST surface.

Two endpoints carry the interaction:

* ``GET /api/projects`` — every project row plus how many **root** sessions it
  holds, most recently used first, so a client can draw the project column
  before it has ever fetched a session;
* ``GET /api/sessions?project=<id | absolute path>`` — the same page/pinned
  contract as the machine-wide list, narrowed to one project (``items`` **and**
  ``pinned``, plus ``has_more``/``next_before``).

Everything here runs against the real `nini_core.SqliteRuntime` (a temp sqlite
file behind a live uvicorn server): the whole point is the SQL filter
(`WHERE project_id = ?`, `idx_sessions_project_updated`) and the app-level
conversion from an id-or-path to that id. Rows are written through the store so
timestamps are deterministic — driving real turns would test the echo, not the
filter.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_core.roots import project_row

BASE = datetime(2026, 5, 1, 12, 0, 0, tzinfo=UTC)


def stamp(seconds: float) -> str:
    """Stored-timestamp shape the core writes (microsecond ISO with `+00:00`)."""
    return (BASE + timedelta(seconds=seconds)).isoformat()


def wire(seconds: float) -> str:
    """The same instant as the REST payload renders it (millisecond `Z`)."""
    return (BASE + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%S") + ".000Z"


async def add_project(
    runtime: Any, root: Path, *, last_used: str | None, created_at: str | None = None
) -> dict[str, Any]:
    row = project_row(root, created_at=created_at or stamp(0), last_used=last_used)
    await runtime.store.upsert_project(row)
    return row


async def add_session(
    runtime: Any,
    session_id: str,
    *,
    project: dict[str, Any],
    updated: float,
    path: str = "",
    cwd: str | None = None,
    pinned: float | None = None,
    parent_id: str | None = None,
) -> None:
    await runtime.store.insert_session(
        {
            "id": session_id,
            "title": session_id,
            "cwd": cwd or str(project["path"]),
            "model": "echo",
            "status": "idle",
            "pinned_at": stamp(pinned) if pinned is not None else None,
            "created_at": stamp(updated),
            "updated_at": stamp(updated),
            "project_id": project["id"],
            "path": path,
            "parent_id": parent_id,
        }
    )


def ids_of(rows: list[dict[str, Any]]) -> list[str]:
    return [row["id"] for row in rows]


async def get(live: LiveServer, path: str) -> httpx.Response:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        return await api.get(path)


# ------------------------------------------------------------------ /api/projects
def test_projects_list_is_empty_before_anything_is_registered(core_live: LiveServer) -> None:
    """No `projects` rows → `{"items": []}`, 200, and the capability is there.

    An empty table and a table that was never created are the same answer on
    purpose: a fresh install has no projects yet, which is not an error.
    """

    async def scenario() -> None:
        response = await get(core_live, "/api/projects")
        assert response.status_code == 200, response.text
        assert response.json() == {"items": []}
        info = (await get(core_live, "/api/info")).json()
        assert "projects.list" in info["capabilities"]

    asyncio.run(scenario())


def test_projects_list_counts_root_sessions_and_sorts_by_last_used(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """Two projects, three sessions each → exact counts, `last_used DESC`.

    A subagent is part of its parent's conversation, not a second row in the
    sidebar, so `sessions` counts roots only.
    """

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(100))
        beta = await add_project(runtime, tmp_path / "beta", last_used=stamp(200))
        for index in range(3):
            await add_session(runtime, f"ses_a{index}", project=alpha, updated=index)
            await add_session(runtime, f"ses_b{index}", project=beta, updated=index)
        # A subagent under alpha's newest session: `sessions` must stay at 3.
        await add_session(runtime, "ses_a_child", project=alpha, updated=9, parent_id="ses_a2")

        body = (await get(core_live, "/api/projects")).json()
        # `beta` was used later, so it comes first; unused projects would be last.
        assert [item["path"] for item in body["items"]] == [
            str((tmp_path / "beta").resolve()),
            str((tmp_path / "alpha").resolve()),
        ]
        by_id = {item["id"]: item for item in body["items"]}
        assert by_id[alpha["id"]]["sessions"] == 3
        assert by_id[beta["id"]]["sessions"] == 3
        assert set(by_id[alpha["id"]]) == {
            "id",
            "path",
            "name",
            "remote",
            "last_used",
            "sessions",
        }
        assert by_id[alpha["id"]]["name"] == alpha["name"]
        assert by_id[alpha["id"]]["remote"] is None
        # The wire form is the contract's ms-precision `Z` instant, not the
        # stored `+00:00` microsecond string.
        assert by_id[alpha["id"]]["last_used"] == wire(100)

    asyncio.run(scenario())


def test_projects_list_puts_an_unused_project_last(core_live: LiveServer, tmp_path: Path) -> None:
    """`last_used DESC` with an empty `last_used` after every used project."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        never = await add_project(runtime, tmp_path / "never", last_used=None)
        used = await add_project(runtime, tmp_path / "used", last_used=stamp(1))
        await add_session(runtime, "ses_never", project=never, updated=5)
        body = (await get(core_live, "/api/projects")).json()
        assert [item["id"] for item in body["items"]] == [used["id"], never["id"]]
        assert body["items"][1]["last_used"] is None
        assert body["items"][1]["sessions"] == 1

    asyncio.run(scenario())


# ----------------------------------------------------------- /api/sessions?project
def test_sessions_filter_keeps_only_the_requested_project(
    core_live: LiveServer, tmp_path: Path
) -> None:
    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(0))
        beta = await add_project(runtime, tmp_path / "beta", last_used=stamp(0))
        await add_session(runtime, "ses_a1", project=alpha, updated=1)
        await add_session(runtime, "ses_a2", project=alpha, updated=2)
        await add_session(runtime, "ses_b1", project=beta, updated=3)

        body = (await get(core_live, f"/api/sessions?project={alpha['id']}")).json()
        assert ids_of(body["items"]) == ["ses_a2", "ses_a1"]  # newest first
        assert body["has_more"] is False
        assert body["next_before"] is None
        assert body["pinned"] == []

        everything = (await get(core_live, "/api/sessions")).json()
        assert ids_of(everything["items"]) == ["ses_b1", "ses_a2", "ses_a1"]

    asyncio.run(scenario())


def test_project_accepts_an_absolute_path_like_the_id(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """`?project=<path>` normalises (`realpath`) onto the same `projects.path` row."""

    root = tmp_path / "alpha"
    root.mkdir()

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, root, last_used=stamp(0))
        beta = await add_project(runtime, tmp_path / "beta", last_used=stamp(0))
        await add_session(runtime, "ses_a1", project=alpha, updated=1)
        await add_session(runtime, "ses_b1", project=beta, updated=2)

        by_id = (await get(core_live, f"/api/sessions?project={alpha['id']}")).json()
        by_path = (await get(core_live, f"/api/sessions?project={root.resolve()}")).json()
        # A path with `/.` and a trailing slash is the same project after realpath.
        messy = (await get(core_live, f"/api/sessions?project={root.resolve()}/./")).json()
        assert by_path == by_id == messy
        assert ids_of(by_path["items"]) == ["ses_a1"]
        assert by_path["items"][0]["cwd"] == str(root.resolve())

    asyncio.run(scenario())


def test_paging_inside_a_project_does_not_leak_or_repeat(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """40 sessions in alpha + 5 in beta: two pages of 25, keyset, no leakage."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(0))
        beta = await add_project(runtime, tmp_path / "beta", last_used=stamp(0))
        for index in range(40):
            await add_session(runtime, f"ses_a{index:02d}", project=alpha, updated=index)
        for index in range(5):
            await add_session(runtime, f"ses_b{index:02d}", project=beta, updated=index)

        seen: list[str] = []
        before: str | None = None
        pages = 0
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            while True:
                query = f"/api/sessions?limit=25&project={alpha['id']}"
                if before is not None:
                    query += f"&before={before}"
                page = (await api.get(query)).json()
                pages += 1
                assert page["pinned"] == []
                seen.extend(ids_of(page["items"]))
                if not page["has_more"]:
                    assert page["next_before"] is None
                    break
                before = page["next_before"]
                assert pages < 10, "paging never terminated"
        assert pages == 2
        assert len(seen) == 40
        assert len(set(seen)) == 40  # no repeats
        assert seen == [f"ses_a{index:02d}" for index in reversed(range(40))]
        assert not any(item.startswith("ses_b") for item in seen)  # no leakage

    asyncio.run(scenario())


def test_pinned_block_is_filtered_by_the_same_project(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """A's view shows A's pin only — B's pin must not ride along."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(0))
        beta = await add_project(runtime, tmp_path / "beta", last_used=stamp(0))
        await add_session(runtime, "ses_a_pin", project=alpha, updated=1, pinned=10)
        await add_session(runtime, "ses_a_plain", project=alpha, updated=2)
        await add_session(runtime, "ses_b_pin", project=beta, updated=3, pinned=20)

        a = (await get(core_live, f"/api/sessions?project={alpha['id']}")).json()
        assert ids_of(a["pinned"]) == ["ses_a_pin"]
        assert ids_of(a["items"]) == ["ses_a_plain"]  # the pin is lifted, not doubled

        b = (await get(core_live, f"/api/sessions?project={beta['id']}")).json()
        assert ids_of(b["pinned"]) == ["ses_b_pin"]
        assert b["items"] == []

        everything = (await get(core_live, "/api/sessions")).json()
        assert ids_of(everything["pinned"]) == ["ses_b_pin", "ses_a_pin"]
        assert ids_of(everything["items"]) == ["ses_a_plain"]

    asyncio.run(scenario())


def test_list_without_project_is_byte_for_byte_the_old_payload(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """No `?project=` → the exact pre-Phase-B body (asserted as a literal).

    The session payload never carried `project_id`/`path`, so filing a session
    under a project cannot change this JSON; the assertion pins the whole body
    (order, `pinned`, `queue_len`, `has_more`, `next_before`) rather than a few
    keys, which is what "unchanged" means for a client that caches it.
    """

    root = tmp_path / "alpha"
    root.mkdir()

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, root, last_used=stamp(0))
        await add_session(runtime, "ses_old", project=alpha, updated=10)
        await add_session(runtime, "ses_new", project=alpha, updated=20)
        await add_session(runtime, "ses_pin", project=alpha, updated=30, pinned=40)
        await add_session(runtime, "ses_child", project=alpha, updated=15, parent_id="ses_old")

        body = (await get(core_live, "/api/sessions")).json()

        def row(session_id: str, updated: float, pinned: float | None = None) -> dict:
            return {
                "id": session_id,
                "title": session_id,
                "cwd": str(root.resolve()),
                # T854: this fixture stores the reserved demo model, so the wire
                # masks it while `engine` stays `nini`. Everything else here is
                # the pre-Phase-B body this test pins.
                "model": None,
                "status": "idle",
                "pinned_at": wire(pinned) if pinned is not None else None,
                "engine": "nini",
                "project_id": alpha["id"],
                "path": "",
                "created_at": wire(updated),
                "updated_at": wire(updated),
                "queue_len": 0,
            }

        parent = row("ses_old", 10)
        # Contract §33 is unchanged by this feature: a parent still carries the
        # rollup of its children, so the literal has to include it.
        parent["subagent_summary"] = {
            "total": 1,
            "running": 0,
            "descendants": 1,
            "children": [
                {
                    "id": "ses_child",
                    "label": "subagent",
                    "status": "idle",
                    "started_at": wire(15),
                    "finished_at": wire(15),
                    "tool_calls": 0,
                    "tokens": 0,
                    "cost": None,
                }
            ],
        }
        assert body == {
            "items": [row("ses_new", 20), parent],
            "pinned": [row("ses_pin", 30, pinned=40)],
            "has_more": False,
            "next_before": None,
        }

    asyncio.run(scenario())


def test_unknown_project_is_404_and_never_the_full_list(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """An id/path that names no project must not answer "everything"."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(0))
        await add_session(runtime, "ses_a1", project=alpha, updated=1)

        for value in ("0" * 12, str(tmp_path / "nope")):
            response = await get(core_live, f"/api/sessions?project={value}")
            assert response.status_code == 404, response.text
            body = response.json()
            assert body["code"] == "project_not_found"
            assert "items" not in body  # never a silently unfiltered list
        # An empty `?project=` is "no filter", matching every other query param.
        unfiltered = (await get(core_live, "/api/sessions?project=")).json()
        assert ids_of(unfiltered["items"]) == ["ses_a1"]

    asyncio.run(scenario())


def test_include_all_and_parent_id_stay_inside_the_project(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """`include=all` + project: A's subagents only; `parent_id` wins and agrees."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(0))
        beta = await add_project(runtime, tmp_path / "beta", last_used=stamp(0))
        await add_session(runtime, "ses_a_root", project=alpha, updated=1)
        await add_session(runtime, "ses_a_child", project=alpha, updated=2, parent_id="ses_a_root")
        await add_session(runtime, "ses_b_root", project=beta, updated=3)
        await add_session(runtime, "ses_b_child", project=beta, updated=4, parent_id="ses_b_root")

        everything = (
            await get(core_live, f"/api/sessions?project={alpha['id']}&include=all")
        ).json()
        assert ids_of(everything["items"]) == ["ses_a_child", "ses_a_root"]

        # `parent_id` wins over `include`: the subagent list of A's parent, and the
        # project filter still holds (a child can never appear under B).
        children = (
            await get(
                core_live,
                f"/api/sessions?project={alpha['id']}&parent_id=ses_a_root&include=all",
            )
        ).json()
        assert ids_of(children["items"]) == ["ses_a_child"]

        cross = (
            await get(
                core_live,
                f"/api/sessions?project={beta['id']}&parent_id=ses_a_root",
            )
        ).json()
        assert cross["items"] == []

    asyncio.run(scenario())


def test_include_root_with_project_keeps_roots_only(core_live: LiveServer, tmp_path: Path) -> None:
    """`include=root` (the default) still folds subagents inside a project view."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        alpha = await add_project(runtime, tmp_path / "alpha", last_used=stamp(0))
        await add_session(runtime, "ses_a_root", project=alpha, updated=1)
        await add_session(runtime, "ses_a_child", project=alpha, updated=2, parent_id="ses_a_root")
        body = (await get(core_live, f"/api/sessions?project={alpha['id']}&include=root")).json()
        assert ids_of(body["items"]) == ["ses_a_root"]

    asyncio.run(scenario())


# ---------------------------------------------------------------- capability
def test_projects_list_capability_follows_the_runtime(core_live: LiveServer) -> None:
    """Real core advertises `projects.list`; a runtime without projects does not.

    `client` is the in-repo demo runtime (no `projects` table), the same shape an
    adapter proxy has: the capability is absent, ``/api/projects`` is empty, and
    `?project=` answers 501 instead of pretending it filtered.
    """

    capabilities = asyncio.run(get(core_live, "/api/info")).json()["capabilities"]
    assert "projects.list" in capabilities


def test_runtime_without_projects_degrades_honestly(client: TestClient) -> None:
    assert "projects.list" not in client.get("/api/info").json()["capabilities"]
    assert client.get("/api/projects").json() == {"items": []}
    response = client.get("/api/sessions?project=abc123def456")
    assert response.status_code == 501
    assert response.json()["code"] == "projects_unsupported"


class _ResolvingButUnfilteredRuntime:
    """`get_project` answers, but the list cannot page (a pre-keyset proxy).

    A daemon must never answer a *filtered* request with the unfiltered list, so
    this shape is `501 projects_unsupported` rather than "here is everything".
    """

    pin_session = None
    list_pinned_sessions = None
    list_projects = None

    def __init__(self, delegate: Any) -> None:
        self._delegate = delegate

    def __getattr__(self, name: str) -> Any:
        if name == "page_sessions":
            raise AttributeError(name)
        return getattr(self._delegate, name)

    async def get_project(self, identifier: str) -> dict[str, Any]:
        return {"id": "abc123def456", "path": "/tmp/x"}


def test_filtering_needs_a_runtime_that_can_filter(workspace: Path, tmp_path: Path) -> None:
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.runtime_stub import MemoryRuntime

    delegate = MemoryRuntime(workspace=workspace)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=_ResolvingButUnfilteredRuntime(delegate),
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        client.post("/api/sessions", json={"title": "x"})
        response = client.get("/api/sessions?project=abc123def456")
        assert response.status_code == 501
        assert response.json()["code"] == "projects_unsupported"
        assert "items" not in response.json()
        # Without the parameter the same runtime still serves the flat list.
        assert len(client.get("/api/sessions").json()["items"]) == 1
