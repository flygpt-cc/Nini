"""``reason`` on ``POST /api/questions/{id}`` (T806, contract §40.4).

A client that has **no channel** to the user (non-tty ``nini run``, ``--yes``,
CI) can only submit ``{"answers": [[]]}`` — and an empty answer is not the same
statement as "the user picked nothing, deliberately". Without ``reason`` the row
lands ``status=resolved, reason=null`` and every other client renders 「已在其它
设备回答（CLI）」, which is false: nobody was asked.

So the body takes an optional, whitelisted ``reason="no_channel"``:

* with it → the row is ``expired`` / ``no_channel`` and ``question.resolved``
  carries the reason (the other clients render 「已过期 · 无人可答」);
* without it → **byte-identical** to the pre-T806 behaviour (old clients);
* any other reason is refused: ``timeout`` / ``aborted`` / ``restart`` / ``loop``
  are produced by the engine, never by a caller.
"""

from __future__ import annotations

import asyncio
import time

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


def _resolved_events(runtime) -> list[dict]:
    return [event for event in runtime._events if event["type"] == "question.resolved"]


def test_no_reason_is_unchanged(live) -> None:
    """The old client body (`answers` + `by` only) keeps the old semantics."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "legacy"})).json()
            runtime = live.app.state.runtime
            card = await runtime.create_question(session["id"], QUESTIONS, tool_call_id="call_q1")

            answered = (
                await api.post(f"/api/questions/{card.id}", json={"answers": [[]], "by": "cli"})
            ).json()
            assert answered["status"] == "resolved"
            assert answered["answers"] == [[]]
            assert answered["by"] == "cli"

            events = _resolved_events(runtime)
            assert len(events) == 1
            assert events[0]["data"]["reason"] is None

    asyncio.run(scenario())


def test_no_channel_expires_the_card(live) -> None:
    """`reason="no_channel"` stores an expired row and announces the reason."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "headless"})).json()
            runtime = live.app.state.runtime
            card = await runtime.create_question(session["id"], QUESTIONS, tool_call_id="call_q1")

            answered = (
                await api.post(
                    f"/api/questions/{card.id}",
                    json={"answers": [[]], "by": "cli", "reason": "no_channel"},
                )
            ).json()
            assert answered["ok"] is True
            assert answered["status"] == "expired"
            assert answered["answers"] == [[]]
            assert answered["tool_call_id"] == "call_q1"
            # T892: the response echoes what the row actually stored, so a
            # client can verify the reason landed without a second GET.
            assert answered["reason"] == "no_channel"

            events = _resolved_events(runtime)
            assert len(events) == 1
            assert events[0]["data"] == {
                "request_id": card.id,
                "answers": [[]],
                "by": answered["by"],
                "tool_call_id": "call_q1",
                "reason": "no_channel",
            }
            # The card is closed: it no longer shows up as something to answer.
            assert await runtime.list_questions(session["id"]) == []

            # `no_channel` is a complete statement: no answer can ride along.
            smuggled = await runtime.create_question(session["id"], QUESTIONS)
            carried = (
                await api.post(
                    f"/api/questions/{smuggled.id}",
                    json={"answers": [["src/a.py"]], "by": "cli", "reason": "no_channel"},
                )
            ).json()
            assert carried["status"] == "expired"
            assert carried["answers"] == [[]]

    asyncio.run(scenario())


def test_engine_reasons_are_refused(live) -> None:
    """`timeout` / `aborted` / `restart` / `loop` belong to the engine, not a caller."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "forged"})).json()
            runtime = live.app.state.runtime
            card = await runtime.create_question(session["id"], QUESTIONS)

            for reason in ("timeout", "aborted", "restart", "loop", "no_channel_ish", ""):
                response = await api.post(
                    f"/api/questions/{card.id}",
                    json={"answers": [[]], "by": "cli", "reason": reason},
                )
                assert response.status_code == 400, reason
                assert response.json()["code"] == "bad_reason", reason

            # A refused body must not decide the card and must not announce it.
            assert [item["id"] for item in await runtime.list_questions(session["id"])] == [card.id]
            assert _resolved_events(runtime) == []

    asyncio.run(scenario())


def test_first_answer_wins_across_reasons(live) -> None:
    """Idempotency is unchanged: a second submission never rewrites the first."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "idem"})).json()
            runtime = live.app.state.runtime

            # answered for real, then a late "no channel" from another client
            answered = await runtime.create_question(session["id"], QUESTIONS)
            await api.post(
                f"/api/questions/{answered.id}", json={"answers": [["src/a.py"]], "by": "web"}
            )
            late = (
                await api.post(
                    f"/api/questions/{answered.id}",
                    json={"answers": [[]], "by": "cli", "reason": "no_channel"},
                )
            ).json()
            assert late["status"] == "resolved"
            assert late["answers"] == [["src/a.py"]]
            assert late["by"] == "web"

            # closed as no_channel, then a plain retry from an old client
            closed = await runtime.create_question(session["id"], QUESTIONS)
            await api.post(
                f"/api/questions/{closed.id}",
                json={"answers": [[]], "by": "cli", "reason": "no_channel"},
            )
            retry = (
                await api.post(
                    f"/api/questions/{closed.id}", json={"answers": [["src/b.py"]], "by": "web"}
                )
            ).json()
            assert retry["status"] == "expired"
            assert retry["answers"] == [[]]

            assert len(_resolved_events(runtime)) == 2

    asyncio.run(scenario())


def test_core_runtime_records_no_channel(core_live) -> None:
    """The store-backed engine records the same row and event (real `nini_core`)."""

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=10
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "core"})).json()
            runtime = core_live.app.state.runtime
            # A card opened by the question tool: a live waiter is on the future.
            waiter = asyncio.create_task(
                runtime.questions.request(session=session["id"], questions=QUESTIONS)
            )
            try:
                await _wait_for(lambda: _pending(runtime))
                pending = runtime.questions.list_pending(session["id"])
                assert len(pending) == 1
                request_id = pending[0]["id"]

                answered = (
                    await api.post(
                        f"/api/questions/{request_id}",
                        json={"answers": [[]], "by": "cli", "reason": "no_channel"},
                    )
                ).json()
                assert answered["status"] == "expired"
                assert answered["answers"] == [[]]

                row = await runtime.store.get_question(request_id)
                assert row is not None
                assert (row["status"], row["reason"]) == ("expired", "no_channel")

                applied = [
                    event
                    for event in await runtime.bus.replay(0)
                    if event["type"] == "question.resolved"
                    and event["data"].get("request_id") == request_id
                ]
                assert len(applied) == 1
                assert applied[0]["data"]["reason"] == "no_channel"

                # The tool call is released instead of waiting out the 30 min timer.
                outcome = await asyncio.wait_for(waiter, timeout=5)
                assert outcome.answers == [[]]
            finally:
                waiter.cancel()

    async def _pending(runtime) -> bool:
        return runtime.questions.pending_count == 1

    asyncio.run(scenario())
