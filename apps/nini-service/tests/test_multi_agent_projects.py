"""Phase B ("project → many sessions") behind the multi-agent router (ADR-0006).

The P0 this file pins down: the user's daemon is ``nini(core) + opencode(acp)``,
so `AgentRouter` is the runtime. The project API (`GET /api/projects`,
``GET /api/sessions?project=``, capability ``projects.list``) was implemented on
the single-core runtime only, so on that daemon the router exposed no
``list_projects`` / ``page_sessions(project_id=)`` / ``get_project`` — the bit
was absent, Web and mobile hid the switcher, and ``?project=`` answered 501.
"Project → many sessions" was effectively missing on the user's machine, the
same class of gap ``delivery`` and ``sessions.model`` had.

The decision under test: **a project belongs to the core profile.** An ACP
session belongs to no project, so a project view asks core alone; the
machine-wide list keeps its union. These run over a **real** multi-agent daemon
(real `nini_core` behind the ``nini`` profile plus one stub ACP subprocess) so
the capability probe, the SQL project filter and the router seam are all real.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings

# A plain adapter-protocol-v1 agent: it knows nothing about projects, exactly
# like an ACP bridge.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session

LABEL = sys.argv[1]


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL)
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": f"m_{LABEL}"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


def _command(label: str) -> list[str]:
    return [sys.executable, "-c", HANDLER, label]


def _config() -> str:
    """The user's real shape: built-in core (default) + one external ACP agent."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "acp"\n'
        'name = "OpenCode"\n'
        f"command = {json.dumps(_command('acp'))}\n"
    )


@pytest.fixture
def multi_agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A live daemon with `AgentRouter` as its runtime over [core, acp]."""
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_config(), encoding="utf-8")
    monkeypatch.setenv("NINI_HOME", str(home))
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


def test_info_advertises_projects_list_for_a_core_plus_acp_daemon(multi_agent) -> None:
    """The P0: the router must report its core profile's project capability."""
    with httpx.Client(base_url=multi_agent.http, headers=multi_agent.headers, timeout=30) as api:
        info = api.get("/api/info").json()
    assert info["runtime"] == "adapter"
    assert "agents.multi" in info["capabilities"]
    # This was missing because the probe saw no `list_projects` on `AgentRouter`,
    # so Web/mobile hid the switcher and `?project=` answered 501.
    assert "projects.list" in info["capabilities"]


def test_project_view_holds_core_sessions_only_and_acp_stays_openable(multi_agent) -> None:
    """`?project=` returns core's sessions; an ACP session is still openable by id."""
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            # A core session created with `cwd = workspace` is filed under the
            # workspace root (the v5 filing rule), so a project row appears.
            core = await api.post(
                "/api/sessions",
                json={"title": "core chat", "agent": "nini", "cwd": str(workspace)},
            )
            assert core.status_code == 201, core.text
            core_id = core.json()["id"]

            # The ACP agent knows nothing about projects: its session is unfiled.
            acp = await api.post("/api/sessions", json={"title": "acp chat", "agent": "acp"})
            assert acp.status_code == 201, acp.text
            acp_id = acp.json()["id"]

            projects = (await api.get("/api/projects")).json()["items"]
            project = next(item for item in projects if item["path"] == str(workspace.resolve()))
            assert project["sessions"] == 1  # only the core session is filed

            view = await api.get(f"/api/sessions?project={project['id']}")
            assert view.status_code == 200, view.text
            body = view.json()
            assert [item["id"] for item in body["items"]] == [core_id]
            assert [item["agent"] for item in body["items"]] == ["nini"]
            assert acp_id not in [item["id"] for item in body["items"]]

            # The unfiltered list is still the union: both agents' sessions.
            everything = (await api.get("/api/sessions")).json()
            assert {item["id"] for item in everything["items"]} == {core_id, acp_id}

            # The ACP session is unaffected: still openable by id, just no project.
            fetched = await api.get(f"/api/sessions/{acp_id}")
            assert fetched.status_code == 200, fetched.text
            assert fetched.json()["agent"] == "acp"

    asyncio.run(scenario())


def test_project_paging_never_returns_an_empty_page_before_the_end(multi_agent) -> None:
    """The P0 the router used to have: a short project page read as "the end".

    Core used to count `limit+1`/`has_more` over its whole project row set and
    the router then dropped imported mirrors, so a `limit=1` project page could
    come back empty while `has_more` still said `True`. Filtering in the store
    means every page is non-empty until the genuine last one.
    """
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            core_ids: list[str] = []
            for title in ("first", "second"):
                created = await api.post(
                    "/api/sessions",
                    json={"title": title, "agent": "nini", "cwd": str(workspace)},
                )
                assert created.status_code == 201, created.text
                core_ids.append(created.json()["id"])

            projects = (await api.get("/api/projects")).json()["items"]
            project = next(item for item in projects if item["path"] == str(workspace.resolve()))
            assert project["sessions"] == 2

            # Plant imported mirrors filed under the same project and *newer* than
            # the two core rows: an unfiltered page would have served these first
            # and the router would have dropped them.
            router = server.app.state.runtime
            acquired = await router._core_runtime()
            assert acquired is not None
            agent_id, core = acquired
            try:
                store = core.runtime.store
                for index in range(3):
                    mirror = f"oc_mirror_{index}"
                    await store.import_upsert(
                        source="opencode",
                        sessions=[
                            {
                                "id": mirror,
                                "source_id": f"mirror-{index}",
                                "title": mirror,
                                "cwd": str(workspace),
                                "status": "idle",
                                "created_at": f"2099-01-01T00:00:0{index}+00:00",
                                "updated_at": f"2099-01-01T00:00:0{index}+00:00",
                            }
                        ],
                    )
                    await store.update_session(mirror, project_id=project["id"])
            finally:
                router.registry.release(agent_id)

            # Walk the project one row at a time: no page is empty before the end.
            seen: list[str] = []
            cursor: str | None = None
            empty_before_end = 0
            while True:
                params: dict[str, Any] = {"project": project["id"], "limit": 1}
                if cursor is not None:
                    params["before"] = cursor
                response = await api.get("/api/sessions", params=params)
                assert response.status_code == 200, response.text
                body = response.json()
                if not body["items"] and body["has_more"]:
                    empty_before_end += 1
                seen.extend(item["id"] for item in body["items"])
                if not body["has_more"]:
                    break
                cursor = body["next_before"]
                assert cursor is not None, "has_more must come with a cursor"

            assert empty_before_end == 0
            assert len(seen) == len(set(seen)) == 2
            assert set(seen) == set(core_ids)

            # The total agrees with a single direct page of the same project.
            direct = await api.get("/api/sessions", params={"project": project["id"], "limit": 50})
            direct_body = direct.json()
            assert {item["id"] for item in direct_body["items"]} == set(core_ids)
            assert direct_body["has_more"] is False

    asyncio.run(scenario())
