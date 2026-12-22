"""T1361 — decision cards from a real adapter through the daemon.

A tiny stdio adapter (real ``AdapterServer`` + ``RemoteRuntime`` + ``AgentRouter``)
emits ``question.requested`` when prompted and implements the new ``questions.list`` /
``questions.resolve`` hooks. The real service is driven over HTTP:

* ``/api/info`` advertises ``questions``;
* ``GET /api/questions`` lists the adapter card (author stripped, shape unchanged);
* ``approvals.question_row`` reads the author the adapter echoed on
  ``question.requested`` through ``RemoteRuntime`` (T1124 guest gate: the asker's
  guest may answer, another guest may not, the host may);
* ``POST /api/questions/{id}`` reaches the adapter's ``resolve_question`` (by is
  forwarded) and returns the resolved row; ``question.resolved`` reaches the bus;
* an unknown id is ``404 unknown_question``;
* a card without an echoed author fails closed (host-only).
"""

from __future__ import annotations

import asyncio
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter, SessionBindings
from nini_service import approvals as approvals_mod
from nini_service.app import create_app
from nini_service.config import Settings

#: The complete adapter process: one session is enough for every assertion.
ADAPTER = r"""
import asyncio
import sys

from nini_adapter import AdapterServer
from nini_protocol import (
    QuestionOption,
    QuestionPrompt,
    QuestionRequest,
    Session,
)


class CardAdapter(AdapterServer):
    def __init__(self):
        super().__init__(name="card-adapter", version="0.1.0")
        self.sessions = {}
        self.cards = {}
        self._n = 0

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.sessions.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id="ses_card", title=title or "cards")
        self.sessions[row.id] = row
        return row

    async def get_session(self, session_id):
        if session_id not in self.sessions:
            raise self.not_found(session_id)
        return self.sessions[session_id]

    async def delete_session(self, session_id):
        self.sessions.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return {"items": [], "has_more": False, "oldest_seq": None}

    async def prompt(
        self, session_id, text, *, client_request_id=None, attachments=None, author=None
    ):
        self._n += 1
        request_id = f"qst_adapter_{self._n}"
        request = QuestionRequest(
            id=request_id,
            session=session_id,
            tool_call_id=f"call_{self._n}",
            questions=[
                QuestionPrompt(
                    question="Which file should I edit?",
                    header="file",
                    options=[
                        QuestionOption(label="src/a.py", description="the implementation"),
                        QuestionOption(label="src/b.py", description="the older copy"),
                    ],
                )
            ],
        ).model_dump(mode="json")
        if author is not None:
            request["author"] = author
        self.cards[request_id] = request
        await self.emit(
            "message.created",
            session_id,
            {"message": {"id": f"msg_{self._n}", "session": session_id, "role": "assistant"}},
        )
        await self.emit("question.requested", session_id, {"request": request})
        return f"msg_user_{self._n}"

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {}

    async def list_questions(self, session_id=None):
        return [
            dict(card)
            for card in self.cards.values()
            if session_id is None or card.get("session") == session_id
        ]

    async def resolve_question(self, request_id, answers, by="cli", *, reason=None):
        card = self.cards.pop(request_id, None)
        if card is None:
            raise KeyError(request_id)
        await self.emit(
            "question.resolved",
            card["session"],
            {
                "request_id": request_id,
                "answers": answers,
                "by": by,
                "tool_call_id": card.get("tool_call_id"),
                "reason": reason,
            },
        )
        return {
            **card,
            "status": "expired" if reason else "resolved",
            "answers": answers,
            "by": by,
            "reason": reason,
        }


asyncio.run(CardAdapter().run_stdio())
"""

GUEST = {"kind": "guest", "id": "pair-a", "label": "甲"}
HOST = {"kind": "host"}


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "nini-home"))


@asynccontextmanager
async def adapter_app(workspace: Path, home: Path) -> Any:
    spec = AgentSpec(
        id="card",
        name="Card",
        command=[sys.executable, "-c", ADAPTER],
        default=True,
        restart=False,
    )
    registry = AgentRegistry(
        [spec],
        workspace=str(workspace),
        factory=lambda item: RemoteRuntime(item, workspace=str(workspace)),
    )
    router = AgentRouter(
        registry, bindings=SessionBindings(home / "agents.json"), workspace=str(workspace)
    )
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=router)
    async with app.router.lifespan_context(app):
        headers = {"Authorization": f"Bearer {app.state.token}"}
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test", headers=headers
        ) as api:
            yield {"app": app, "router": router, "api": api}


async def wait_until(predicate: Any, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition never became true")


async def listed_cards(api: httpx.AsyncClient, session_id: str) -> list[dict[str, Any]]:
    response = await api.get("/api/questions", params={"session": session_id})
    assert response.status_code == 200, response.text
    return list(response.json()["questions"])


def test_adapter_decision_card_roundtrip_and_authorization(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with adapter_app(workspace, tmp_path / "home") as state:
            app = state["app"]
            router: AgentRouter = state["router"]
            api: httpx.AsyncClient = state["api"]

            info = (await api.get("/api/info")).json()
            assert info["runtime"] == "adapter"
            assert "questions" in info["capabilities"], info["capabilities"]

            created = await api.post("/api/sessions", json={"title": "cards"})
            assert created.status_code == 201, created.text
            session_id = created.json()["id"]

            # The guest's own turn caused the question; the adapter echoes prompt.author.
            await router.prompt(session_id, "edit a file", author=GUEST)

            async def card_visible() -> bool:
                return bool(await listed_cards(api, session_id))

            await wait_until(card_visible)
            cards = await listed_cards(api, session_id)
            card = cards[0]
            request_id = card["id"]
            assert request_id == "qst_adapter_1"
            # Client-visible shape is unchanged: `author` is never listed.
            assert set(card) == {
                "id",
                "session",
                "tool_call_id",
                "created_at",
                "expires_at",
                "questions",
            }
            assert card["session"] == session_id
            assert card["tool_call_id"] == "call_1"
            assert card["questions"][0]["header"] == "file"

            # T1124 gate reads the adapter-echoed author through RemoteRuntime.question_row.
            row = await approvals_mod.question_row(app.state, request_id)
            assert row is not None
            assert row["author"] == GUEST
            assert row["attributed"] is True
            guest_a = {"kind": "guest", "code_id": "sha-a", "channel": "ch-a"}
            guest_b = {"kind": "guest", "code_id": "sha-b", "channel": "ch-b"}
            host = {"kind": "host"}
            assert approvals_mod.may_answer_question(row, guest_a, identity="pair-a") is True
            assert approvals_mod.may_answer_question(row, guest_b, identity="pair-b") is False
            assert approvals_mod.may_answer_question(row, host, identity=None) is True

            answered = await api.post(
                f"/api/questions/{request_id}",
                json={"answers": [["src/a.py", "hand typed"]], "by": "web"},
            )
            assert answered.status_code == 200, answered.text
            body = answered.json()
            assert body["ok"] is True
            assert body["request_id"] == request_id
            assert body["status"] == "resolved"
            assert body["answers"] == [["src/a.py", "hand typed"]]
            assert body["by"] == "web"
            assert body["tool_call_id"] == "call_1"
            assert body["reason"] is None

            async def resolved_event() -> dict[str, Any] | None:
                for event in await router.replay(0):
                    if event.get("type") != "question.resolved":
                        continue
                    data = event.get("data") or {}
                    if data.get("request_id") == request_id:
                        return event
                return None

            await wait_until(lambda: _async_true(resolved_event))
            event = await resolved_event()
            assert event is not None
            assert event["data"]["answers"] == [["src/a.py", "hand typed"]]
            assert event["data"]["by"] == "web"
            assert event["data"]["tool_call_id"] == "call_1"

            # Answered cards leave the pending list; an unknown id is 404.
            assert await listed_cards(api, session_id) == []
            missing = await api.post(
                "/api/questions/qst_missing", json={"answers": [["a"]], "by": "cli"}
            )
            assert missing.status_code == 404
            assert missing.json()["code"] == "unknown_question"

            # No echoed author (a TUI / old adapter) stays host-only, fail-closed.
            await router.prompt(session_id, "another question", author=None)
            await wait_until(lambda: _async_two_cards(api, session_id))
            second = (await listed_cards(api, session_id))[0]
            anonymous = await approvals_mod.question_row(app.state, second["id"])
            assert anonymous is not None
            assert anonymous["author"] is None
            assert anonymous["attributed"] is False
            assert approvals_mod.may_answer_question(anonymous, guest_a, identity="pair-a") is False
            assert approvals_mod.may_answer_question(anonymous, host, identity=None) is True
            await api.post(f"/api/questions/{second['id']}", json={"answers": [[]], "by": "cli"})

    asyncio.run(scenario())


async def _async_true(coro_factory: Any) -> bool:
    return bool(await coro_factory())


async def _async_two_cards(api: httpx.AsyncClient, session_id: str) -> bool:
    cards = await listed_cards(api, session_id)
    return any(card["id"] == "qst_adapter_2" for card in cards)
