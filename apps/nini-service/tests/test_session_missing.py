"""The ``session_missing`` seam: bridge → adapter → HTTP.

The ACP bridge raises ``SessionMissing`` (``-32012`` + ``data.code ==
"session_missing"``) when the agent process no longer holds a session id — after
a restart, or because the user deleted the conversation on the agent side. The
Nini row still exists, so this is **not** ``404 not_found`` and it is not an
engine fault either: it is a ``409 session_missing`` the client can act on
("start a new session") instead of a generic 500 / 502 it can only retry.
"""

from __future__ import annotations

import pytest


def test_translate_keeps_session_missing() -> None:
    from nini_adapter.errors import AdapterFailed, AdapterSessionMissing
    from nini_adapter.remote import RemoteRuntime, _RemoteError

    translated = RemoteRuntime._translate(
        _RemoteError(
            -32012,
            "这条会话在 Fake ACP 里已不存在（可能已在 agent 侧被删除）",
            {
                "code": "session_missing",
                "acp_code": -32602,
                "acp_message": "Invalid params: session not found: ses_x",
            },
        )
    )
    assert isinstance(translated, AdapterSessionMissing)
    assert translated.code == "session_missing"
    assert translated.http_status == 409
    assert translated.data["acp_message"] == "Invalid params: session not found: ses_x"

    # Every other adapter error keeps the pre-existing translation.
    plain = RemoteRuntime._translate(_RemoteError(-32012, "boom", {"code": "adapter_failed"}))
    assert isinstance(plain, AdapterFailed) and not isinstance(plain, AdapterSessionMissing)


def test_prompt_on_a_session_the_agent_dropped_is_409_session_missing(client) -> None:
    from nini_adapter.errors import AdapterSessionMissing

    session = client.post("/api/sessions", json={"title": "gone"}).json()
    runtime = client.app.state.runtime

    async def _dropped(*args, **kwargs):
        raise AdapterSessionMissing("这条会话在 Fake ACP 里已不存在（可能已在 agent 侧被删除）")

    runtime.prompt = _dropped  # type: ignore[method-assign]

    response = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hi"})
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "session_missing"
    # The readable sentence travels; the client never has to parse ACP's -32602.
    assert "已不存在" in body["message"]
    # The refusal never started a turn: the session is idle, not stuck running.
    assert client.get(f"/api/sessions/{session['id']}").json()["status"] == "idle"


@pytest.mark.parametrize("code", ["session_missing"])
def test_session_missing_is_not_a_500(code: str) -> None:
    from nini_adapter.errors import AdapterSessionMissing
    from nini_core.errors import NiniError

    error = AdapterSessionMissing("gone")
    assert isinstance(error, NiniError)
    assert error.code == code
    assert error.http_status < 500
