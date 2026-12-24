"""`GET /api/sessions?agent=<id>` — the session list filtered by agent (ADR-0006).

The Web console's new filter row sends `?project=` **and** `?agent=` under the
search box, and its default agent is the built-in engine (`transport = "core"`,
id `nini`). That makes two things load-bearing on the daemon:

* the filter must apply to `pinned` as well as `items` (`?project=`'s rule);
* an id this daemon does not configure must be `404 unknown_agent`, never a
  silently empty list — "filter not applied" must not look like "no sessions".

These run over a **real** multi-agent daemon (`nini_core` behind the `nini`
profile plus one stub ACP subprocess), exactly like
`test_multi_agent_projects.py`, so the router seam and the real SQL store are
both exercised instead of a double.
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

# A plain adapter-protocol-v1 agent: no projects, no pins, one own row.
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
        rows = sorted(
            self.rows.values(), key=lambda row: (row.updated_at, row.id), reverse=True
        )
        return rows[:limit]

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
    """The user's real shape: built-in core (`nini`, default) + one external ACP agent."""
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


def _ids(body: dict[str, Any]) -> list[str]:
    return [item["id"] for item in body["items"]]


def _pin(api: httpx.Client | httpx.AsyncClient, session_id: str) -> None:
    response = api.post(f"/api/sessions/{session_id}/pin")
    assert response.status_code in (200, 201), response.text


async def _seed(api: httpx.AsyncClient, workspace: Path) -> tuple[str, str]:
    """One filed core session + one unfiled ACP session."""
    core = await api.post(
        "/api/sessions",
        json={"title": "core chat", "agent": "nini", "cwd": str(workspace)},
    )
    assert core.status_code == 201, core.text
    acp = await api.post("/api/sessions", json={"title": "acp chat", "agent": "acp"})
    assert acp.status_code == 201, acp.text
    return core.json()["id"], acp.json()["id"]


def test_agent_filter_keeps_only_that_agents_rows_in_items_and_pinned(multi_agent) -> None:
    """`?agent=nini` → core rows only, and the pin block is filtered too.

    The pin half is the regression this pins: an `items`-only filter would show
    another agent's pinned session above a list that excludes it.
    """
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            core_id, acp_id = await _seed(api, workspace)
            # A second core row that stays in `items`: a pinned row is lifted out
            # of the page by contract §32, so both halves need their own row.
            second = await api.post(
                "/api/sessions",
                json={"title": "core two", "agent": "nini", "cwd": str(workspace)},
            )
            assert second.status_code == 201, second.text
            second_id = second.json()["id"]
            await api.post(f"/api/sessions/{core_id}/pin")

            core_view = await api.get("/api/sessions", params={"agent": "nini"})
            assert core_view.status_code == 200, core_view.text
            body = core_view.json()
            assert _ids(body) == [second_id]
            assert [item["agent"] for item in body["items"]] == ["nini"]
            assert [item["id"] for item in body["pinned"]] == [core_id]

            acp_view = await api.get("/api/sessions", params={"agent": "acp"})
            assert acp_view.status_code == 200, acp_view.text
            acp_body = acp_view.json()
            assert _ids(acp_body) == [acp_id]
            # The core pin must not ride along in another agent's view.
            assert acp_body["pinned"] == []
            assert core_id not in {item["id"] for item in acp_body["items"]}
            assert second_id not in {item["id"] for item in acp_body["items"]}

            # The unfiltered list still holds everything (no filter, no change).
            everything = await api.get("/api/sessions")
            assert {item["id"] for item in everything.json()["items"]} == {second_id, acp_id}
            assert {item["id"] for item in everything.json()["pinned"]} == {core_id}

    asyncio.run(scenario())


def test_agent_filter_matches_project_filter_intersection(multi_agent) -> None:
    """`?project=X&agent=Y` is the intersection, never one filter winning."""
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            core_id, _acp_id = await _seed(api, workspace)
            projects = (await api.get("/api/projects")).json()["items"]
            project = next(item for item in projects if item["path"] == str(workspace.resolve()))

            both = await api.get(
                "/api/sessions", params={"project": project["id"], "agent": "nini"}
            )
            assert both.status_code == 200, both.text
            assert _ids(both.json()) == [core_id]

            # The same project with the *other* agent is empty: the ACP session
            # was never filed there, so the intersection is genuinely empty.
            other = await api.get(
                "/api/sessions", params={"project": project["id"], "agent": "acp"}
            )
            assert other.status_code == 200, other.text
            assert _ids(other.json()) == []

    asyncio.run(scenario())


def test_unknown_agent_is_a_404_and_never_an_empty_list(multi_agent) -> None:
    """An id this daemon does not configure is `404 unknown_agent`."""
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            await _seed(api, workspace)
            response = await api.get("/api/sessions", params={"agent": "does-not-exist"})
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "unknown_agent"

    asyncio.run(scenario())


def test_without_agent_the_payload_is_byte_identical_to_today(multi_agent) -> None:
    """No `agent` ⇒ the pre-feature payload, byte for byte (regression gate).

    The envelope keys and their order are pinned, the body is exactly what the
    JSON encoder produces for it (so no field was added by the filter work), the
    two requests are deterministic, and the machine-wide list still holds both
    agents' sessions.
    """
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            core_id, acp_id = await _seed(api, workspace)

            first = await api.get("/api/sessions")
            assert first.status_code == 200, first.text
            raw = first.text
            body = first.json()
            assert list(body) == ["items", "pinned", "has_more", "next_before"]
            # Exactly the encoder's own output ⇒ the payload carries nothing the
            # pre-`agent` route did not produce.
            assert raw == json.dumps(
                body, ensure_ascii=False, allow_nan=False, separators=(",", ":")
            )
            assert {item["id"] for item in body["items"]} == {core_id, acp_id}
            # Deterministic, and the explicit default page is the same bytes.
            assert (await api.get("/api/sessions")).text == raw
            assert (await api.get("/api/sessions", params={"limit": 30})).text == raw

    asyncio.run(scenario())


def test_agent_filter_keeps_a_full_page_when_the_other_agent_is_newer(multi_agent) -> None:
    """The router asks `?agent=`'s own runtime directly, so a page is not emptied.

    It used to widen the merged union and filter afterwards; the router now
    routes a single-agent read straight to that agent (limit/before forwarded),
    so another agent's newer rows can never crowd this agent out of the page.
    """
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            core_id, _acp_id = await _seed(api, workspace)
            # Three newer ACP rows: with `limit=2` a naive post-filter shows none.
            for title in ("acp newer 1", "acp newer 2", "acp newer 3"):
                created = await api.post("/api/sessions", json={"title": title, "agent": "acp"})
                assert created.status_code == 201, created.text

            page = await api.get("/api/sessions", params={"agent": "nini", "limit": 2})
            assert page.status_code == 200, page.text
            body = page.json()
            assert _ids(body) == [core_id]
            assert body["has_more"] is False  # the union has no cursor to resume

    asyncio.run(scenario())


def test_agent_filter_never_lists_the_other_agent(
    multi_agent, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`?agent=nini` asks core only: the other running agent is never listed.

    This is the performance half of the fix: before it, every `?agent=` read
    ran the full union (and the widened 200 window), so opencode's whole store
    was fetched only to be filtered out afterwards.
    """
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            core_id, _acp_id = await _seed(api, workspace)
            router = server.app.state.runtime
            acp_runtime = router.registry.runtime("acp")
            calls: list[str] = []
            original = acp_runtime.list_sessions

            async def spy(*args: Any, **kwargs: Any) -> Any:
                calls.append("list_sessions")
                return await original(*args, **kwargs)

            monkeypatch.setattr(acp_runtime, "list_sessions", spy)
            monkeypatch.setattr(
                acp_runtime,
                "page_sessions",
                lambda *a, **k: calls.append("page_sessions"),
                raising=False,
            )

            body = (await api.get("/api/sessions", params={"agent": "nini"})).json()
            assert _ids(body) == [core_id]
            assert calls == []

    asyncio.run(scenario())


def test_union_pages_with_has_more_and_a_real_cursor(multi_agent) -> None:
    """No filter: the union obeys `limit` and pages with `next_before`.

    Before the fix the union returned every live row and `has_more=False`; the
    sidebar showed the whole machine list in one response (359 rows / 413KB).
    """
    server = multi_agent
    workspace = Path(server.app.state.settings.workspace)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            await _seed(api, workspace)
            for index in range(4):
                created = await api.post(
                    "/api/sessions",
                    json={"title": f"core extra {index}", "agent": "nini", "cwd": str(workspace)},
                )
                assert created.status_code == 201, created.text
            for index in range(4):
                created = await api.post(
                    "/api/sessions", json={"title": f"acp extra {index}", "agent": "acp"}
                )
                assert created.status_code == 201, created.text

            everything = (await api.get("/api/sessions", params={"limit": 200})).json()
            expected = _ids(everything)
            assert len(expected) == 10

            seen: list[str] = []
            pages: list[int] = []
            before: str | None = None
            for _ in range(20):
                params: dict[str, Any] = {"limit": 3}
                if before is not None:
                    params["before"] = before
                response = await api.get("/api/sessions", params=params)
                assert response.status_code == 200, response.text
                body = response.json()
                assert len(body["items"]) <= 3
                pages.append(len(body["items"]))
                seen += _ids(body)
                if not body["has_more"]:
                    assert body["next_before"] is None
                    break
                assert isinstance(body["next_before"], str) and body["next_before"]
                before = body["next_before"]
            assert pages == [3, 3, 3, 1]
            assert seen == expected
            assert len(set(seen)) == len(expected)

            # `?agent=` keeps its own cursor and pages inside the filter too.
            first = (await api.get("/api/sessions", params={"agent": "nini", "limit": 3})).json()
            assert len(first["items"]) == 3 and first["has_more"] is True
            second = (
                await api.get(
                    "/api/sessions",
                    params={"agent": "nini", "limit": 3, "before": first["next_before"]},
                )
            ).json()
            assert not set(_ids(first)) & set(_ids(second))
            combined = await api.get("/api/sessions", params={"agent": "nini", "limit": 200})
            assert _ids(first) + _ids(second) == _ids(combined.json())

    asyncio.run(scenario())
