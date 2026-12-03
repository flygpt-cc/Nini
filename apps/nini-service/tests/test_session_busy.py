"""``409 session_busy`` semantics and the ``force-idle`` recovery route.

The desktop client used to show ``发送失败：oc_ses_…（HTTP 409）``: the engine's
message was the session id and the body had no way to tell "really running" from
"status row nobody reset". These tests pin the new contract:

* a busy prompt answers ``409 {code:"session_busy", message, running_ms}``;
* ``POST /api/sessions/{id}/force-idle`` resets a stale row (200) but answers
  the same 409 when a turn is genuinely live (it must never kill real work).
"""

from __future__ import annotations

import asyncio

import httpx
import pytest


def _tiny_pause() -> None:
    """Let the turn start and burn a few ms so `running_ms` is non-trivial."""
    import time

    time.sleep(0.06)


def test_prompt_conflict_carries_running_ms_and_a_readable_message(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "busy"})).json()
            # Slow the echo stream down so the first turn is still live.
            server.app.state.runtime.provider.delay = 0.05
            first = await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "a"})
            assert first.status_code == 200, first.text
            _tiny_pause()

            second = await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "b"})
            assert second.status_code == 409, second.text
            body = second.json()
            assert body["code"] == "session_busy"
            # The message is a sentence, never the raw session id.
            assert session["id"] not in body["message"]
            assert "running" in body["message"]
            assert isinstance(body["running_ms"], int)
            assert body["running_ms"] >= 0

            # force-idle must refuse while the turn is live.
            forced = await api.post(f"/api/sessions/{session['id']}/force-idle")
            assert forced.status_code == 409, forced.text
            assert forced.json()["code"] == "session_busy"

            aborted = await api.post(f"/api/sessions/{session['id']}/abort")
            assert aborted.status_code == 200

            # After the turn is gone the same call resets nothing but succeeds.
            after = await api.post(f"/api/sessions/{session['id']}/force-idle")
            assert after.status_code == 200, after.text
            assert after.json()["status"] == "idle"

            # And a new prompt goes through immediately (no residue).
            again = await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "c"})
            assert again.status_code == 200, again.text

    asyncio.run(scenario())


def test_force_idle_resets_a_stuck_status_row(client) -> None:
    session = client.post("/api/sessions", json={"title": "stuck"}).json()
    runtime = client.app.state.runtime
    # Simulate a daemon that died mid-turn: the row says running, nothing runs.
    runtime._sessions[session["id"]].status = "running"
    assert client.get(f"/api/sessions/{session['id']}").json()["status"] == "running"

    response = client.post(f"/api/sessions/{session['id']}/force-idle")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["reset"] is True
    assert body["previous_status"] == "running"
    assert body["status"] == "idle"
    assert client.get(f"/api/sessions/{session['id']}").json()["status"] == "idle"

    # Idempotent: a second call succeeds and reports "nothing to reset".
    second = client.post(f"/api/sessions/{session['id']}/force-idle")
    assert second.status_code == 200
    assert second.json()["reset"] is False


def test_force_idle_unknown_session_is_404(client) -> None:
    response = client.post("/api/sessions/ses_missing/force-idle")
    assert response.status_code == 404


def test_force_idle_requires_a_token(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, timeout=10) as api:
            session = (await api.post("/api/sessions", json={}, headers=live.headers)).json()
            response = await api.post(f"/api/sessions/{session['id']}/force-idle")
            assert response.status_code == 401, response.text

    asyncio.run(scenario())


@pytest.mark.parametrize("status", ["error", "running"])
def test_force_idle_resets_every_non_idle_status(client, status) -> None:
    session = client.post("/api/sessions", json={"title": f"was-{status}"}).json()
    client.app.state.runtime._sessions[session["id"]].status = status
    response = client.post(f"/api/sessions/{session['id']}/force-idle")
    assert response.status_code == 200, response.text
    assert response.json()["previous_status"] == status
    assert client.get(f"/api/sessions/{session['id']}").json()["status"] == "idle"
