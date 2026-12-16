"""T1326 — decision cards over the multi-agent router (contract §40).

The App's `question` tool rendered as a plain tool card because the local daemon
runs ``[runtime] kind = "adapter"`` with two profiles (``nini`` core + an ACP
agent), so the service binds an `AgentRouter` — which had no question methods.
As a result `/api/info` omitted the `questions` bit and clients fell back to the
§40.9 old-daemon path.

This file drives the real service over an `AgentRouter` (core profile + one
external adapter profile that has no cards):

* `/api/info` advertises `questions` (callable router hooks);
* `GET/POST /api/questions` work end to end: pending list shape, first answer
  wins, response keys, `question.requested` / `question.resolved` events carry
  session + agent, `reason="no_channel"` lands `expired`;
* an unknown id is `404 unknown_question` (adapter KeyError sentinel — T901's
  500-for-storage-KeyError stays intact);
* the guest answer gate reads the card's `author` through `router.question_row`
  (T1124), and still fails closed when nobody can be named.
"""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_core import EchoProvider
from nini_core.api import SqliteRuntime
from nini_service import approvals as approvals_mod
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.core_agent import CoreAgentRuntime

QUESTIONS = [
    {
        "question": "Which file should I edit?",
        "header": "file",
        "options": [
            {"label": "src/a.py", "description": "the implementation"},
            {"label": "src/b.py", "description": "the older copy"},
        ],
        "multiple": False,
    }
]


@pytest.fixture(autouse=True)
def offline_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Never let the core profile fall through to the developer's real provider."""
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))


@asynccontextmanager
async def router_app(workspace: Path, home: Path) -> Any:
    """A real `AgentRouter` over core + one external profile, served by FastAPI."""
    core = SqliteRuntime(
        db_path=home.parent / "router-questions.db",
        workspace=workspace,
        provider=EchoProvider([]),
    )
    core_spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    ext_spec = AgentSpec(id="ext", name="Ext", command=["true"], restart=False)
    wrapper = CoreAgentRuntime(core, core_spec)

    def factory(spec: AgentSpec) -> Any:
        if spec.id == "nini":
            return wrapper
        from nini_adapter.remote import RemoteRuntime

        return RemoteRuntime(spec, workspace=str(workspace))

    registry = AgentRegistry([core_spec, ext_spec], workspace=str(workspace), factory=factory)
    router = AgentRouter(
        registry, bindings=SessionBindings(home / "agents.json"), workspace=str(workspace)
    )
    router.core_runtime = core  # type: ignore[attr-defined]
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=router)
    async with app.router.lifespan_context(app):
        headers = {"Authorization": f"Bearer {app.state.token}"}
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers
        ) as api:
            yield {"app": app, "router": router, "core": core, "api": api}


async def wait_until(predicate: Any, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition never became true")


async def open_card(
    state: dict[str, Any],
    session_id: str,
    *,
    author: dict[str, Any] | None = None,
    tool_call_id: str = "call_q1",
) -> tuple[str, asyncio.Task[Any]]:
    core: Any = state["core"]
    task = asyncio.create_task(
        core.questions.request(
            session=session_id,
            questions=QUESTIONS,
            tool_call_id=tool_call_id,
            author=author,
        )
    )
    request_id = ""

    async def persisted() -> bool:
        nonlocal request_id
        for row in await core.list_questions(session_id):
            if row.get("tool_call_id") == tool_call_id:
                request_id = str(row["id"])
                return True
        return False

    await wait_until(persisted)
    return request_id, task


async def event_of(state: dict[str, Any], type_: str, request_id: str) -> dict[str, Any]:
    router: Any = state["router"]
    found: dict[str, Any] = {}

    async def arrived() -> bool:
        for event in await router.replay(0):
            if event.get("type") != type_:
                continue
            data = event.get("data") or {}
            if data.get("request_id") == request_id or (
                isinstance(data.get("request"), dict) and data["request"].get("id") == request_id
            ):
                found.update(event)
                return True
        return False

    await wait_until(arrived)
    return found


async def new_session(state: dict[str, Any]) -> str:
    response = await state["api"].post("/api/sessions", json={"title": "cards"})
    assert response.status_code == 201, response.text
    return str(response.json()["id"])


def test_info_advertises_questions_and_the_card_roundtrip_works(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with router_app(workspace, tmp_path / "home") as state:
            api: httpx.AsyncClient = state["api"]
            info = (await api.get("/api/info")).json()
            assert info["runtime"] == "adapter"
            assert "questions" in info["capabilities"], info["capabilities"]

            session_id = await new_session(state)
            request_id, task = await open_card(state, session_id)

            # `question.requested` survives the router with session + agent.
            requested = await event_of(state, "question.requested", request_id)
            assert requested["session"] == session_id
            assert requested["agent"] == "nini"
            assert requested["data"]["request"]["id"] == request_id
            assert requested["data"]["request"]["tool_call_id"] == "call_q1"

            listed = (await api.get("/api/questions", params={"session": session_id})).json()
            rows = listed["questions"]
            assert [row["id"] for row in rows] == [request_id]
            assert set(rows[0]) == {
                "id",
                "session",
                "tool_call_id",
                "created_at",
                "expires_at",
                "questions",
            }
            assert rows[0]["session"] == session_id
            assert rows[0]["tool_call_id"] == "call_q1"
            assert rows[0]["questions"][0]["header"] == "file"

            first = await api.post(
                f"/api/questions/{request_id}",
                json={"answers": [["src/a.py"]], "by": "web"},
            )
            assert first.status_code == 200, first.text
            body = first.json()
            assert body["ok"] is True
            assert body["request_id"] == request_id
            assert body["status"] == "resolved"
            assert body["answers"] == [["src/a.py"]]
            assert body["by"] == "web"
            assert body["tool_call_id"] == "call_q1"
            assert body["reason"] is None

            # First answer wins: a second submission reads the stored answer.
            second = await api.post(
                f"/api/questions/{request_id}",
                json={"answers": [["src/b.py"]], "by": "cli"},
            )
            assert second.status_code == 200, second.text
            assert second.json()["answers"] == [["src/a.py"]]
            assert second.json()["by"] == "web"

            outcome = await asyncio.wait_for(task, 5)
            assert outcome.answers == [["src/a.py"]]
            assert outcome.reason is None

            resolved = await event_of(state, "question.resolved", request_id)
            assert resolved["session"] == session_id
            assert resolved["agent"] == "nini"
            assert resolved["data"] == {
                "request_id": request_id,
                "answers": [["src/a.py"]],
                "by": "web",
                "tool_call_id": "call_q1",
                "reason": None,
            }
            remaining = (await api.get("/api/questions", params={"session": session_id})).json()
            assert remaining == {"questions": []}

    asyncio.run(scenario())


def test_no_channel_reason_lands_expired_through_the_router(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with router_app(workspace, tmp_path / "home") as state:
            api: httpx.AsyncClient = state["api"]
            session_id = await new_session(state)
            request_id, task = await open_card(state, session_id)

            response = await api.post(
                f"/api/questions/{request_id}",
                json={"answers": [[], []], "by": "cli", "reason": "no_channel"},
            )
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["status"] == "expired"
            assert body["reason"] == "no_channel"
            assert body["answers"] == [[]]

            outcome = await asyncio.wait_for(task, 5)
            assert outcome.reason == "no_channel"
            resolved = await event_of(state, "question.resolved", request_id)
            assert resolved["session"] == session_id
            assert resolved["agent"] == "nini"
            assert resolved["data"]["reason"] == "no_channel"
            listed = (await api.get("/api/questions", params={"session": session_id})).json()
            assert listed == {"questions": []}

    asyncio.run(scenario())


def test_unknown_question_id_is_404_through_the_adapter_router(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with router_app(workspace, tmp_path / "home") as state:
            response = await state["api"].post(
                "/api/questions/qst_missing", json={"answers": [["a"]], "by": "cli"}
            )
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "unknown_question"

    asyncio.run(scenario())


def test_question_row_through_router_feeds_the_guest_answer_gate(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with router_app(workspace, tmp_path / "home") as state:
            app: Any = state["app"]
            router: Any = state["router"]
            session = await router.create_session(title="guest cards")

            guest_author = {"kind": "guest", "id": "pair-a", "label": "访客 A"}
            own_id, own_task = await open_card(
                state, session.id, author=guest_author, tool_call_id="call_own"
            )
            row = await approvals_mod.question_row(app.state, own_id)
            assert row is not None
            assert row["id"] == own_id
            assert row["author"] == guest_author

            guest_a = {"kind": "guest", "code_id": "sha-a", "channel": "ch-a"}
            guest_b = {"kind": "guest", "code_id": "sha-b", "channel": "ch-b"}
            host = {"kind": "host"}
            assert approvals_mod.may_answer_question(row, guest_a, identity="pair-a") is True
            assert approvals_mod.may_answer_question(row, guest_b, identity="pair-b") is False
            assert approvals_mod.may_answer_question(row, host, identity=None) is True

            # A card with no attributable author fails closed for every guest.
            unknown_id, unknown_task = await open_card(
                state, session.id, author=None, tool_call_id="call_unknown"
            )
            unknown_row = await approvals_mod.question_row(app.state, unknown_id)
            assert unknown_row is not None
            assert unknown_row["author"]["kind"] == "unknown"
            assert (
                approvals_mod.may_answer_question(unknown_row, guest_a, identity="pair-a") is False
            )
            assert approvals_mod.may_answer_question(unknown_row, host, identity=None) is True

            # Unknown card id: the router fails closed (None), not a crash.
            assert await approvals_mod.question_row(app.state, "qst_missing") is None

            for card_id in (own_id, unknown_id):
                await state["api"].post(
                    f"/api/questions/{card_id}", json={"answers": [[]], "by": "cli"}
                )
            await asyncio.wait_for(asyncio.gather(own_task, unknown_task), 5)

    asyncio.run(scenario())


def test_config_built_multi_agent_router_advertises_and_serves_questions(
    workspace: Path, tmp_path: Path
) -> None:
    """The reported topology verbatim: `[runtime] kind="adapter"`, core + ACP."""

    async def scenario() -> None:
        home = tmp_path / "config-home"
        home.mkdir(parents=True, exist_ok=True)
        config = (
            '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
            "[[runtime.agents]]\n"
            'id = "nini"\n'
            'name = "Nini"\n'
            'transport = "core"\n\n'
            "[[runtime.agents]]\n"
            'id = "ext"\n'
            'name = "Ext"\n'
            f"command = {json.dumps(['true'])}\n"
        )
        (home / "config.toml").write_text(config, encoding="utf-8")
        settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
        app = create_app(settings=settings)
        async with app.router.lifespan_context(app):
            router = app.state.runtime
            assert isinstance(router, AgentRouter)
            core = router.core_runtime
            state = {"core": core, "router": router}
            headers = {"Authorization": f"Bearer {app.state.token}"}
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers
            ) as api:
                info = (await api.get("/api/info")).json()
                assert info["runtime"] == "adapter"
                assert "questions" in info["capabilities"], info["capabilities"]
                session_id = str(
                    (await api.post("/api/sessions", json={"title": "cards"})).json()["id"]
                )
                request_id, task = await open_card(state, session_id)
                listed = (await api.get("/api/questions", params={"session": session_id})).json()
                assert [row["id"] for row in listed["questions"]] == [request_id]
                response = await api.post(
                    f"/api/questions/{request_id}",
                    json={"answers": [["src/a.py"]], "by": "mobile"},
                )
                assert response.status_code == 200, response.text
                assert response.json()["by"] == "mobile"
                outcome = await asyncio.wait_for(task, 5)
                assert outcome.answers == [["src/a.py"]]

    asyncio.run(scenario())
