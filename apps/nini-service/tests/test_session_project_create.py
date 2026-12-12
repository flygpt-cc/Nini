"""Phase C — a session created from inside a project lands in that project.

Before this, ``POST /api/sessions`` had no `project` field: the daemon filed a
new session under whatever `cwd` it got (or its own ``--workspace``), so a user
who clicked "new session" under project A found it in the workspace project and
never in the A filter. The optional `project` closes that gap:

* `project` + no `cwd` → the new session's `cwd` **is** the project root and
  core files it with `project_id = that project`, `path = ""`;
* `project` + `cwd` inside the root → the `cwd` is kept and `path` is relative;
* `project` + `cwd` outside the root → ``422 cwd_outside_project``, nothing
  written;
* an id that names no project → ``404 project_not_found`` (same as the list
  filter); a runtime without ``projects.list`` → ``501 projects_unsupported``;
* no `project` → the response is byte-for-byte what it was before.

The project cases run against the real ``nini_core.SqliteRuntime`` behind a live
uvicorn server (the filing rules live in core: `_file_under_project`); the two
"unchanged/unsupported" cases run on the in-repo stub, which is exactly the
runtime that has no projects table.
"""

from __future__ import annotations

import asyncio
import re
from pathlib import Path
from typing import Any

import httpx
import pytest
from live_server import LiveServer
from nini_core.roots import project_row

# Any `ses_…` id and any wire timestamp — the only values a create response
# cannot pin down ahead of time.
ID_RE = re.compile(r'"id":"ses_[0-9a-f]+"')
TS_RE = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z")


async def add_project(runtime: Any, root: Path) -> dict[str, Any]:
    """A project row whose root really exists (filing validates the directory)."""
    root.mkdir(parents=True, exist_ok=True)
    row = project_row(root, created_at="2026-05-01T00:00:00.000000+00:00")
    await runtime.store.upsert_project(row)
    return row


async def post(live: LiveServer, path: str, body: dict[str, Any]) -> httpx.Response:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        return await api.post(path, json=body)


async def get(live: LiveServer, path: str) -> httpx.Response:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        return await api.get(path)


async def session_ids(live: LiveServer) -> list[str]:
    body = (await get(live, "/api/sessions?limit=200")).json()
    return [item["id"] for item in body["items"]]


# ------------------------------------------------------- project-only (no cwd)
def test_project_without_cwd_files_the_session_at_the_root(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """`cwd` becomes the project root; `path` is `""`; `project_id` is right."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        project = await add_project(runtime, tmp_path / "alpha")

        response = await post(core_live, "/api/sessions", {"project": project["id"]})
        assert response.status_code == 201, response.text
        body = response.json()
        assert body["cwd"] == project["path"]

        row = await runtime.store.get_session(body["id"])
        assert row is not None
        assert row["project_id"] == project["id"]
        assert row["path"] == ""
        assert row["cwd"] == project["path"]

    asyncio.run(scenario())


# --------------------------------------------------- project + cwd inside root
def test_project_with_cwd_inside_the_root_keeps_it_and_files_relative(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """The requested `cwd` is kept; `path` is that directory relative to the root."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        root = tmp_path / "alpha"
        project = await add_project(runtime, root)
        (root / "src").mkdir(parents=True)

        response = await post(
            core_live,
            "/api/sessions",
            {"project": project["id"], "cwd": str(root / "src")},
        )
        assert response.status_code == 201, response.text
        body = response.json()
        assert body["cwd"] == str((root / "src").resolve())

        row = await runtime.store.get_session(body["id"])
        assert row is not None
        assert row["project_id"] == project["id"]
        assert row["path"] == "src"

        # A relative `cwd` is relative to the project root, like `RootSet.resolve`
        # treats one as relative to the workspace — so `"."` is the root there.
        dashed = await post(core_live, "/api/sessions", {"project": project["id"], "cwd": "src"})
        assert dashed.status_code == 201, dashed.text
        assert dashed.json()["cwd"] == str((root / "src").resolve())
        dotted = await post(core_live, "/api/sessions", {"project": project["id"], "cwd": "."})
        assert dotted.status_code == 201, dotted.text
        assert dotted.json()["cwd"] == project["path"]

    asyncio.run(scenario())


# -------------------------------------------------- project + cwd outside root
def test_project_with_cwd_outside_the_root_is_422_and_writes_nothing(
    core_live: LiveServer, workspace: Path, tmp_path: Path
) -> None:
    """A `cwd` outside the project root is `422 cwd_outside_project`, no row.

    The workspace is a valid writable root (so a plain `cwd` request would be
    accepted); what rejects it is the project containment check, and the
    rejection happens before any store write.
    """

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        project = await add_project(runtime, tmp_path / "alpha")
        before = await session_ids(core_live)

        response = await post(
            core_live,
            "/api/sessions",
            {"project": project["id"], "cwd": str(workspace)},
        )
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "cwd_outside_project"
        assert await session_ids(core_live) == before

    asyncio.run(scenario())


# -------------------------------------------------------------- unknown project
def test_unknown_project_is_404_project_not_found(core_live: LiveServer, tmp_path: Path) -> None:
    """A fake id and a directory that is not a project both answer 404."""

    async def scenario() -> None:
        before = await session_ids(core_live)
        for ident in ("000000000000", str(tmp_path / "not-a-project")):
            response = await post(core_live, "/api/sessions", {"project": ident})
            assert response.status_code == 404, (ident, response.text)
            assert response.json()["code"] == "project_not_found"
        assert await session_ids(core_live) == before

    asyncio.run(scenario())


# --------------------------------------------------------------- no `project`
def test_no_project_response_is_byte_for_byte_unchanged(client: Any, workspace: Path) -> None:
    """Without `project` the whole JSON body is exactly what it used to be.

    Only the random id and the two timestamps are scrubbed; everything else —
    key order, absent optional keys, `queue_len` — is compared as one literal so
    a stray extra field (or a `project: null`) would fail here.
    """

    response = client.post("/api/sessions", json={"title": "Plain"})
    assert response.status_code == 201, response.text
    text = TS_RE.sub("<ts>", ID_RE.sub('"id":"<id>"', response.text))
    expected = (
        '{"id":"<id>","title":"Plain","cwd":"' + str(workspace.resolve()) + '",'
        '"model":null,"status":"idle","pinned_at":null,"engine":"nini",'
        '"created_at":"<ts>","updated_at":"<ts>","queue_len":0}'
    )
    assert text == expected
    assert '"project"' not in text


# ------------------------------------------------- id and path are equivalent
def test_project_id_and_absolute_path_give_the_same_result(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """`project=<id>` and `project=<realpath>` file the same row."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        root = tmp_path / "alpha"
        project = await add_project(runtime, root)

        by_id = await post(core_live, "/api/sessions", {"project": project["id"]})
        # A trailing slash + `..` still normalises onto the same `projects.path`.
        by_path = await post(core_live, "/api/sessions", {"project": str(root) + "/../alpha/"})
        assert by_id.status_code == 201, by_id.text
        assert by_path.status_code == 201, by_path.text

        id_row = await runtime.store.get_session(by_id.json()["id"])
        path_row = await runtime.store.get_session(by_path.json()["id"])
        assert id_row is not None and path_row is not None
        assert id_row["project_id"] == path_row["project_id"] == project["id"]
        assert id_row["cwd"] == path_row["cwd"] == project["path"]
        assert id_row["path"] == path_row["path"] == ""

    asyncio.run(scenario())


# ------------------------------------------- runtime without the projects bit
def test_project_on_a_runtime_without_projects_is_501(client: Any) -> None:
    """The stub has no `projects` table → `501 projects_unsupported`, no session."""

    response = client.post("/api/sessions", json={"project": "000000000000"})
    assert response.status_code == 501, response.text
    assert response.json()["code"] == "projects_unsupported"
    assert client.get("/api/sessions").json()["items"] == []


# -------------------------------------------------- filing shows in /api/projects
def test_create_bumps_the_project_session_count(core_live: LiveServer, tmp_path: Path) -> None:
    """`GET /api/projects` counts the new session: filing (not just cwd) worked."""

    async def scenario() -> None:
        runtime = core_live.app.state.runtime
        project = await add_project(runtime, tmp_path / "alpha")

        before = (await get(core_live, "/api/projects")).json()["items"]
        assert {item["id"]: item["sessions"] for item in before}[project["id"]] == 0

        response = await post(core_live, "/api/sessions", {"project": project["id"]})
        assert response.status_code == 201, response.text

        after = (await get(core_live, "/api/projects")).json()["items"]
        assert {item["id"]: item["sessions"] for item in after}[project["id"]] == 1

        # And the project's own list filter sees it (the user-facing symptom).
        filtered = (await get(core_live, f"/api/sessions?project={project['id']}")).json()
        assert [item["id"] for item in filtered["items"]] == [response.json()["id"]]

    asyncio.run(scenario())


if __name__ == "__main__":  # pragma: no cover - manual smoke helper
    raise SystemExit(pytest.main([__file__, "-q"]))


# ------------------------------------------------- T812: guest axes
def test_guest_with_projects_select_can_file_a_session(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """Agent and project are independent: a guest granted select files normally."""

    async def scenario() -> None:
        from nini_service.rpc import handle_rpc

        runtime = core_live.app.state.runtime
        project = await add_project(runtime, tmp_path / "alpha")
        # T803: create is denied by default now; this test measures the axes,
        # so it grants create explicitly alongside the select bits.
        core_live.app.state.guest_policy.set_default(
            {"projects.select": "allow", "agents.use": "allow", "sessions.create": "allow"}
        )
        guest = {"kind": "guest", "code_id": None, "channel": "ch"}
        frame = {
            "type": "rpc",
            "id": "g1",
            "method": "POST",
            "path": "/api/sessions",
            "body": {"title": "guest project", "project": project["id"]},
        }
        created = await handle_rpc(core_live.app, frame, guest)
        assert created["status"] == 201, created
        payload = created["body"]
        assert payload["engine"] == "nini"
        assert payload["project_id"] == project["id"]
        row = await runtime.store.get_session(payload["id"])
        assert row["project_id"] == project["id"]

    asyncio.run(scenario())
