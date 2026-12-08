"""`POST /api/workspaces {"name"}` — the label the dialog really typed.

The new-project dialog has an optional 「名称」 field. Before this, the service
body was ``RegisterWorkspaceIn.path`` only, so a Pydantic model **silently
dropped** ``name``: the client showed the typed label, `projects.name` kept the
derived ``<basename>-<id[:8]>``, and the switcher listed something else. These
tests pin the whole chain over the real REST surface:

* the name reaches `projects.name` and comes back from `GET /api/projects` and
  `GET /api/workspaces`;
* omitting it keeps today's derived name (regression);
* re-registering the same path renames the row (same ``id``) when a name is
  sent, and **keeps the stored name** when it is not — a nameless repeat must
  never clear what the user chose;
* the validation rules: 1..64 after trimming, blank = "not provided", control
  characters refused with ``422 validation_error``.

They run on a live uvicorn over the real ``SqliteRuntime`` (a temp sqlite file),
because `GET /api/projects` reads `projects` — the in-repo stub has no table.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import httpx
from live_server import LiveServer
from nini_core.roots import project_id, project_name


async def post(live: LiveServer, body: dict[str, Any]) -> httpx.Response:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        return await api.post("/api/workspaces", json=body)


async def get(live: LiveServer, path: str) -> httpx.Response:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
        return await api.get(path)


async def project_row(live: LiveServer, path: Path) -> dict[str, Any]:
    """The `GET /api/projects` row for `path` (exactly one, or the assertion fails)."""
    rows = (await get(live, "/api/projects")).json()["items"]
    matching = [row for row in rows if row["path"] == str(path.resolve())]
    assert len(matching) == 1, f"expected one project row for {path}, got {rows}"
    return matching[0]


# -------------------------------------------------------------------- naming
def test_register_with_a_name_shows_it_in_the_project_list(
    core_live: LiveServer, tmp_path: Path
) -> None:
    async def scenario() -> None:
        root = tmp_path / "named"
        root.mkdir()

        response = await post(core_live, {"path": str(root), "name": "我的项目"})
        assert response.status_code == 200, response.text
        assert response.json()["root"]["name"] == "我的项目"
        assert response.json()["root"]["id"] == project_id(root)

        row = await project_row(core_live, root)
        assert row["name"] == "我的项目"
        assert row["id"] == project_id(root)

    asyncio.run(scenario())


def test_register_without_a_name_keeps_the_derived_default(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """Regression: the old body still produces today's ``<basename>-<id[:8]>``."""

    async def scenario() -> None:
        root = tmp_path / "unnamed"
        root.mkdir()

        response = await post(core_live, {"path": str(root)})
        assert response.status_code == 200, response.text
        assert response.json()["root"]["name"] == project_name(root)
        assert (await project_row(core_live, root))["name"] == project_name(root)

    asyncio.run(scenario())


def test_repeat_registration_with_a_new_name_renames_the_same_row(
    core_live: LiveServer, tmp_path: Path
) -> None:
    async def scenario() -> None:
        root = tmp_path / "renamed"
        root.mkdir()

        first = (await post(core_live, {"path": str(root), "name": "旧名字"})).json()["root"]
        second = (await post(core_live, {"path": str(root), "name": "新名字"})).json()["root"]

        assert second["id"] == first["id"], "a rename never forks a second project row"
        assert second["created_at"] == first["created_at"]
        assert second["name"] == "新名字"
        row = await project_row(core_live, root)
        assert (row["id"], row["name"]) == (first["id"], "新名字")

    asyncio.run(scenario())


def test_repeat_registration_without_a_name_keeps_the_chosen_one(
    core_live: LiveServer, tmp_path: Path
) -> None:
    """A nameless repeat is *not* "clear the name": the stored label survives."""

    async def scenario() -> None:
        root = tmp_path / "kept"
        root.mkdir()

        await post(core_live, {"path": str(root), "name": "保留我"})
        again = await post(core_live, {"path": str(root)})

        assert again.status_code == 200, again.text
        assert again.json()["root"]["name"] == "保留我"
        assert (await project_row(core_live, root))["name"] == "保留我"

    asyncio.run(scenario())


# ---------------------------------------------------------------- validation
def test_a_blank_name_is_treated_as_not_provided(core_live: LiveServer, tmp_path: Path) -> None:
    async def scenario() -> None:
        root = tmp_path / "blank"
        root.mkdir()

        response = await post(core_live, {"path": str(root), "name": "   "})
        assert response.status_code == 200, response.text
        assert response.json()["root"]["name"] == project_name(root)

    asyncio.run(scenario())


def test_a_name_longer_than_64_characters_is_refused(core_live: LiveServer, tmp_path: Path) -> None:
    async def scenario() -> None:
        root = tmp_path / "long"
        root.mkdir()

        response = await post(core_live, {"path": str(root), "name": "x" * 65})
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "validation_error"
        assert "name" in response.json()["message"]
        assert (await get(core_live, "/api/projects")).json()["items"] == []

        # 64 exactly is fine (the boundary is inclusive).
        ok = await post(core_live, {"path": str(root), "name": "y" * 64})
        assert ok.status_code == 200, ok.text
        assert ok.json()["root"]["name"] == "y" * 64

    asyncio.run(scenario())


def test_a_name_with_a_control_character_is_refused(core_live: LiveServer, tmp_path: Path) -> None:
    async def scenario() -> None:
        root = tmp_path / "control"
        root.mkdir()

        for bad in ("line\nbreak", "nul\x00char", "tab\tbed", "del\x7feted"):
            response = await post(core_live, {"path": str(root), "name": bad})
            assert response.status_code == 422, f"{bad!r}: {response.text}"
            assert response.json()["code"] == "validation_error"
        assert (await get(core_live, "/api/projects")).json()["items"] == []

    asyncio.run(scenario())


# ------------------------------------------------------------------- read-back
def test_the_workspace_list_carries_the_same_name(core_live: LiveServer, tmp_path: Path) -> None:
    async def scenario() -> None:
        root = tmp_path / "listed"
        root.mkdir()

        await post(core_live, {"path": str(root), "name": "列表里的名字"})
        body = (await get(core_live, "/api/workspaces")).json()
        rows = [row for row in body["roots"] if row["path"] == str(root.resolve())]
        assert [row["name"] for row in rows] == ["列表里的名字"]

    asyncio.run(scenario())
