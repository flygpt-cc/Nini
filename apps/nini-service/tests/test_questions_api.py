"""HTTP surface of decision cards (contract §40): GET/POST /api/questions.

The engine half is covered in `packages/nini-core/tests/test_question.py`; these
tests pin the daemon half over real HTTP: pending listing, first-answer-wins
idempotency, the two documented error codes, capability advertisement and the
event pair on the shared bus.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx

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


async def _wait_for(condition, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await condition():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition never became true")


def _events(runtime):
    return runtime._events  # stub keeps its own replay ring


def test_info_advertises_questions(client) -> None:
    capabilities = client.get("/api/info").json()["capabilities"]
    assert "questions" in capabilities


def test_get_lists_pending_cards_oldest_first(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "cards"})).json()
            runtime = live.app.state.runtime
            first = await runtime.create_question(session["id"], QUESTIONS, tool_call_id="call_q1")
            second = await runtime.create_question(session["id"], QUESTIONS, tool_call_id="call_q2")

            listed = (await api.get("/api/questions", params={"session": session["id"]})).json()
            ids = [item["id"] for item in listed["questions"]]
            assert ids == [first.id, second.id]
            assert listed["questions"][0]["tool_call_id"] == "call_q1"
            # Only the four frozen Request keys travel (no internal status).
            assert set(listed["questions"][0]) == {
                "id",
                "session",
                "tool_call_id",
                "created_at",
                "expires_at",
                "questions",
            }

            # Another session's card is not leaked into this filter.
            other = (await api.post("/api/sessions", json={"title": "other"})).json()
            assert (await api.get("/api/questions", params={"session": other["id"]})).json() == {
                "questions": []
            }

            # Answering removes it from the pending list.
            answered = await api.post(
                f"/api/questions/{first.id}", json={"answers": [["src/a.py"]], "by": "web"}
            )
            assert answered.status_code == 200
            remaining = (await api.get("/api/questions", params={"session": session["id"]})).json()[
                "questions"
            ]
            assert [item["id"] for item in remaining] == [second.id]

    asyncio.run(scenario())


def test_first_answer_wins_and_is_echoed(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "idem"})).json()
            runtime = live.app.state.runtime
            card = await runtime.create_question(session["id"], QUESTIONS, tool_call_id="call_q1")

            first = (
                await api.post(
                    f"/api/questions/{card.id}",
                    json={"answers": [["src/a.py", "hand typed"]], "by": "web"},
                )
            ).json()
            assert first["ok"] is True
            assert first["request_id"] == card.id
            assert first["status"] == "resolved"
            assert first["answers"] == [["src/a.py", "hand typed"]]
            assert first["by"] == "web"
            assert first["tool_call_id"] == "call_q1"

            # Second submission: no rewrite, no 409, the stored answer comes back.
            second = (
                await api.post(
                    f"/api/questions/{card.id}", json={"answers": [["src/b.py"]], "by": "cli"}
                )
            ).json()
            assert second["answers"] == [["src/a.py", "hand typed"]]
            assert second["by"] == "web"

            resolved = [e for e in _events(runtime) if e["type"] == "question.resolved"]
            assert len(resolved) == 1
            assert resolved[0]["data"] == {
                "request_id": card.id,
                "answers": [["src/a.py", "hand typed"]],
                "by": "web",
                "tool_call_id": "call_q1",
                "reason": None,
            }
            requested = [e for e in _events(runtime) if e["type"] == "question.requested"]
            assert requested[-1]["data"]["request"]["tool_call_id"] == "call_q1"

    asyncio.run(scenario())


def test_unknown_id_is_404_unknown_question(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            response = await api.post(
                "/api/questions/qst_missing", json={"answers": [["a"]], "by": "cli"}
            )
            assert response.status_code == 404
            assert response.json()["code"] == "unknown_question"

    asyncio.run(scenario())


def test_bad_answers_shape_is_400_bad_answers(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "bad"})).json()
            card = await live.app.state.runtime.create_question(session["id"], QUESTIONS)
            for body in (
                {"answers": "nope", "by": "cli"},
                {"answers": ["nope"], "by": "cli"},
                {"answers": [["ok", 1]], "by": "cli"},
            ):
                response = await api.post(f"/api/questions/{card.id}", json=body)
                assert response.status_code == 400, body
                assert response.json()["code"] == "bad_answers"
            # A rejected body must not decide the card.
            pending = await live.app.state.runtime.list_questions(session["id"])
            assert [item["id"] for item in pending] == [card.id]

    asyncio.run(scenario())


def test_by_is_restricted_to_clients(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "by"})).json()
            card = await live.app.state.runtime.create_question(session["id"], QUESTIONS)
            response = await api.post(
                f"/api/questions/{card.id}", json={"answers": [["a"]], "by": "system"}
            )
            assert response.status_code == 422

    asyncio.run(scenario())


def test_capability_follows_the_runtime(client, monkeypatch) -> None:
    """A runtime without the hooks must not advertise cards (old daemon shape)."""

    runtime = client.app.state.runtime
    monkeypatch.setattr(runtime, "list_questions", None)
    monkeypatch.setattr(runtime, "resolve_question", None)
    capabilities = client.get("/api/info").json()["capabilities"]
    assert "questions" not in capabilities


def test_a_plain_key_error_from_the_store_is_500_not_404(app: Any) -> None:
    """T901: only `QuestionNotFound` means "no such card"; a storage bug is 500.

    Before the fix the route caught `(LookupError, KeyError)`, so any accidental
    `KeyError` inside the store was rewritten into `404 unknown_question` and
    disappeared from triage.
    """
    from fastapi.testclient import TestClient

    async def broken_resolve(request_id: str, answers: Any, by: str = "cli", **_: Any) -> Any:
        raise KeyError("wrong dict key inside the store")

    app.state.runtime.resolve_question = broken_resolve
    with TestClient(app, raise_server_exceptions=False) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        response = client.post(
            "/api/questions/qst_whatever", json={"answers": [["a"]], "by": "cli"}
        )
    assert response.status_code == 500, response.status_code
    # The internal error must not be rendered as the documented 404 code.
    assert "unknown_question" not in response.text
