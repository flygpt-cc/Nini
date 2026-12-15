"""T825 — user-level token quota enforcement (contract §43.9.8).

Covers the card's matrix: NULL = unlimited; reaching the limit refuses the next
prompt with 429 `quota_exceeded`; two codes of one person sum together; host is
never limited; cached/reasoning are excluded (with a real large-cached row);
a running turn is not interrupted; and the WS `prompt` frame goes through the
same judgement as REST.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path
from typing import Any

from nini_service import usage as usage_mod
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import ALLOW, CAPABILITIES
from nini_service.pairing_store import PairingStore, code_sha256
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime

CODE_A = "AAAAA-BBBBB"
CODE_B = "CCCCC-DDDDD"


def _digest(code: str) -> str:
    return code_sha256(code)


def _guest(code: str) -> dict[str, Any]:
    return {"kind": "guest", "code_id": _digest(code), "channel": "ch"}


def _frame(method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


def _app(tmp_path: Path, workspace: Path) -> Any:
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off", watch_files=False)
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def _seed_user(app: Any, *, quota_in: int | None, quota_out: int | None) -> tuple[str, Any]:
    store: PairingStore = app.state.relay.pairing
    user = store.create_user(name="甲", token_quota_in=quota_in, token_quota_out=quota_out)
    store.add_code(user.id, CODE_A)
    store.add_code(user.id, CODE_B)
    app.state.guest_policy.set_code(_digest(CODE_A), {cap: ALLOW for cap in CAPABILITIES})
    app.state.guest_policy.set_code(_digest(CODE_B), {cap: ALLOW for cap in CAPABILITIES})
    return user.id, store.user(user.id)


def _usage_db(app: Any) -> Path:
    """The stub runtime's event DB (`settings.local_db_path`)."""
    return Path(app.state.settings.local_db_path)


def _ensure_usage_tables(app: Any) -> None:
    path = _usage_db(app)
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        conn.execute(
            "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, owner_code_id TEXT)"
        )
        conn.execute("CREATE TABLE IF NOT EXISTS console_calls (session TEXT, usage_json TEXT)")
        conn.commit()
    finally:
        conn.close()


def _add_session_owner(app: Any, session_id: str, code: str) -> None:
    conn = sqlite3.connect(_usage_db(app))
    try:
        conn.execute(
            "INSERT OR REPLACE INTO sessions(id, owner_code_id) VALUES (?, ?)",
            (session_id, _digest(code)),
        )
        conn.commit()
    finally:
        conn.close()


def _add_call(app: Any, session_id: str, usage: dict[str, int]) -> None:
    conn = sqlite3.connect(_usage_db(app))
    try:
        conn.execute(
            "INSERT INTO console_calls(session, usage_json) VALUES (?, ?)",
            (session_id, json.dumps(usage)),
        )
        conn.commit()
    finally:
        conn.close()


async def _guest_session(app: Any, code: str = CODE_A) -> str:
    created = await handle_rpc(
        app, _frame("POST", "/api/sessions", {"title": "quota"}), _guest(code)
    )
    assert created["status"] == 201, created
    session_id = str(created["body"]["id"])
    _add_session_owner(app, session_id, code)
    return session_id


async def _prompt(app: Any, session_id: str, code: str = CODE_A) -> dict[str, Any]:
    return await handle_rpc(
        app,
        _frame("POST", f"/api/sessions/{session_id}/prompt", {"text": "hi"}),
        _guest(code),
    )


def test_t825_nulls_mean_unlimited(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _, user = _seed_user(app, quota_in=None, quota_out=None)
            _ensure_usage_tables(app)
            session_id = await _guest_session(app)
            _add_call(app, session_id, {"input": 10**9, "output": 10**9})
            result = await _prompt(app, session_id)
            assert result["status"] in {200, 202}, result
            assert user.token_quota_in is None

    asyncio.run(scenario())


def test_t825_reaching_the_limit_refuses_the_next_prompt_with_429(
    tmp_path: Path, workspace: Path
) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=100, quota_out=50)
            _ensure_usage_tables(app)
            session_id = await _guest_session(app)
            _add_call(app, session_id, {"input": 100, "output": 10})
            blocked = await _prompt(app, session_id)
            assert blocked["status"] == 429, blocked
            body = blocked["body"]
            assert body["code"] == "quota_exceeded", body
            assert body["dimension"] == "in", body
            assert body["limit"] == 100 and body["used"] == 100, body
            assert body["cached"] == 0 and body["reasoning"] == 0, body
            assert "not incremental cost" in body["reason"], body

    asyncio.run(scenario())


def test_t825_two_codes_of_one_user_sum_together(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=100, quota_out=100)
            _ensure_usage_tables(app)
            _add_session_owner(app, "ses_b_other_code", CODE_B)
            _add_call(app, "ses_b_other_code", {"input": 60, "output": 60})
            session_a = await _guest_session(app, CODE_A)
            _add_call(app, session_a, {"input": 50, "output": 0})
            # A alone is only 50/100, but the user's two codes sum to 110.
            blocked = await _prompt(app, session_a, CODE_A)
            assert blocked["status"] == 429, blocked
            assert blocked["body"]["used"] == 110, blocked["body"]
            # A different user (not in that row) is not affected by the sum.
            other = app.state.relay.pairing.create_user(name="乙")
            app.state.relay.pairing.add_code(other.id, "ZZZZZ-YYYYY")
            app.state.guest_policy.set_code(
                _digest("ZZZZZ-YYYYY"), {cap: ALLOW for cap in CAPABILITIES}
            )
            created = await handle_rpc(
                app, _frame("POST", "/api/sessions", {"title": "other"}), _guest("ZZZZZ-YYYYY")
            )
            assert created["status"] == 201, created
            sid = created["body"]["id"]
            _add_session_owner(app, sid, "ZZZZZ-YYYYY")
            allowed = await _prompt(app, sid, "ZZZZZ-YYYYY")
            assert allowed["status"] in {200, 202}, allowed

    asyncio.run(scenario())


def test_t825_host_is_never_limited(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=1, quota_out=1)
            _ensure_usage_tables(app)
            host_session = await app.state.runtime.create_session(title="host")
            _add_session_owner(app, host_session.id, CODE_A)
            _add_call(app, host_session.id, {"input": 9999, "output": 9999})
            result = await handle_rpc(
                app,
                _frame("POST", f"/api/sessions/{host_session.id}/prompt", {"text": "hi"}),
                None,
            )
            assert result["status"] in {200, 202}, result

    asyncio.run(scenario())


def test_t825_cached_and_reasoning_do_not_count(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=100, quota_out=100)
            _ensure_usage_tables(app)
            session_id = await _guest_session(app)
            _add_call(
                app,
                session_id,
                {"input": 10, "output": 5, "cached": 500_000, "reasoning": 200_000},
            )
            allowed = await _prompt(app, session_id)
            assert allowed["status"] in {200, 202}, allowed
            # Visibility: used only input/output; cached/reasoning are reported
            # separately with the reason.
            user = app.state.relay.pairing.user_for_code(_digest(CODE_A))
            user_row = app.state.relay.pairing.user(user)
            usage = await usage_mod.user_token_usage(
                app.state.runtime, app.state.settings, user_row
            )
            view = usage_mod.quota_view(user_row, usage)
            assert view == {"in": {"limit": 100, "used": 10}, "out": {"limit": 100, "used": 5}}
            excluded = usage_mod.quota_excluded(usage)
            assert excluded["cached"] == 500_000 and excluded["reasoning"] == 200_000

    asyncio.run(scenario())


def test_t825_get_user_exposes_quota_visibility(tmp_path: Path, workspace: Path) -> None:
    from fastapi.testclient import TestClient

    app = _app(tmp_path, workspace)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        user = client.post(
            "/api/guest/users",
            json={"name": "甲", "token_quota_in": 100, "token_quota_out": 50},
        ).json()["user"]
        added = client.post(f"/api/guest/users/{user['id']}/codes", json={"code": CODE_A})
        assert added.status_code == 200, added.text
        _ensure_usage_tables(app)
        _add_session_owner(app, "ses_1", CODE_A)
        _add_call(app, "ses_1", {"input": 7, "output": 3, "cached": 11, "reasoning": 2})
        got = client.get(f"/api/guest/users/{user['id']}")
        assert got.status_code == 200, got.text
        body = got.json()
        assert body["quota"] == {
            "in": {"limit": 100, "used": 7},
            "out": {"limit": 50, "used": 3},
        }
        assert body["quota_excluded"]["cached"] == 11
        assert body["quota_excluded"]["reasoning"] == 2


def test_t825_a_running_turn_is_not_interrupted_then_the_next_prompt_is_refused(
    tmp_path: Path, workspace: Path, monkeypatch: Any
) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=100, quota_out=100)
            _ensure_usage_tables(app)
            session_id = await _guest_session(app)
            started = asyncio.Event()
            release = asyncio.Event()
            calls: list[str] = []

            async def slow_prompt(session_id: str, text: str, attachments=None, **kwargs):
                calls.append(session_id)
                started.set()
                await release.wait()
                return "msg_slow"

            monkeypatch.setattr(app.state.runtime, "prompt", slow_prompt)
            first = asyncio.create_task(_prompt(app, session_id))
            await asyncio.wait_for(started.wait(), timeout=2.0)
            # The turn is running (quota was fine at entry). Usage now crosses the
            # limit while it runs — the running turn must finish untouched.
            _add_call(app, session_id, {"input": 500, "output": 0})
            await asyncio.sleep(0.05)
            assert not first.done(), "the running turn was aborted by quota"
            release.set()
            done = await asyncio.wait_for(first, timeout=2.0)
            assert done["status"] in {200, 202}, done
            assert calls == [session_id]
            # The NEXT prompt is refused.
            blocked = await _prompt(app, session_id)
            assert blocked["status"] == 429, blocked
            assert blocked["body"]["code"] == "quota_exceeded"

    asyncio.run(scenario())


def test_t825_ws_prompt_frame_uses_the_same_quota_judgement(
    tmp_path: Path, workspace: Path
) -> None:
    from nini_service import ws as ws_mod

    class Capture:
        def __init__(self) -> None:
            self.sent: list[dict[str, Any]] = []

        async def send(self, item: dict[str, Any]) -> None:
            self.sent.append(item)

    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=100, quota_out=100)
            _ensure_usage_tables(app)
            session_id = await _guest_session(app)
            _add_call(app, session_id, {"input": 100, "output": 0})
            capture = Capture()
            actor = _guest(CODE_A)
            await ws_mod._prompt(
                {"type": "prompt", "session": session_id, "text": "hi"},
                app,
                capture,
                actor=actor,
                scope=None,
            )
            assert capture.sent, "the socket answered nothing"
            frame = capture.sent[0]
            assert frame["type"] == "error", frame
            data = frame.get("data", frame)
            assert data["code"] == "quota_exceeded", frame
            assert data["limit"] == 100 and data["used"] == 100, frame
            # No message was written for the refused prompt.
            snapshot = await handle_rpc(
                app,
                _frame("GET", f"/api/sessions/{session_id}/messages"),
                actor,
            )
            assert snapshot["status"] == 200, snapshot
            assert snapshot["body"]["items"] == [], snapshot

    asyncio.run(scenario())


def test_t825_invalid_usage_json_reads_as_zero(tmp_path: Path, workspace: Path) -> None:
    async def scenario() -> None:
        app = _app(tmp_path, workspace)
        async with app.router.lifespan_context(app):
            _seed_user(app, quota_in=100, quota_out=100)
            _ensure_usage_tables(app)
            _add_session_owner(app, "ses_bad", CODE_A)
            conn = sqlite3.connect(_usage_db(app))
            try:
                conn.execute(
                    "INSERT INTO console_calls(session, usage_json) VALUES (?, ?)",
                    ("ses_bad", "{not json"),
                )
                conn.commit()
            finally:
                conn.close()
            user_id = app.state.relay.pairing.user_for_code(_digest(CODE_A))
            user = app.state.relay.pairing.user(user_id)
            usage = await usage_mod.user_token_usage(app.state.runtime, app.state.settings, user)
            assert usage == {"input": 0, "output": 0, "cached": 0, "reasoning": 0}

    asyncio.run(scenario())
