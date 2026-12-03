"""Contract §25 in the daemon: `NINI_RUNTIME=adapter` end to end.

These tests spawn the real `examples/echo-agent` and drive it through the real
service surface (REST + WS + event bus), so they prove the four things the seam
promises: sessions appear, prompts stream, approvals round-trip, and a broken
adapter degrades loudly instead of silently.
"""

from __future__ import annotations

import asyncio
import json
import shlex
import sys
from pathlib import Path

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings


def _echo_command(tmp_path: Path) -> list[str]:
    pytest.importorskip("echo_agent")
    state = tmp_path / "echo-state"
    return [
        sys.executable,
        "-m",
        "echo_agent",
        "--nini-adapter",
        "--state-dir",
        str(state),
    ]


def _app(tmp_path: Path, *, command: list[str] | None = None, config: str | None = None):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    if config is not None:
        (home / "config.toml").write_text(config, encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    settings = Settings(
        home=home,
        workspace=workspace,
        watch_files=False,
        e2e="off",
    )
    return create_app(settings=settings)


def _env_command(monkeypatch: pytest.MonkeyPatch, command: list[str]) -> None:
    monkeypatch.setenv("NINI_RUNTIME", "adapter")
    monkeypatch.setenv("NINI_ADAPTER_CMD", " ".join(shlex.quote(part) for part in command))


def test_env_adapter_mode_lists_agent_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _env_command(monkeypatch, _echo_command(tmp_path))
    app = _app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
        assert info["runtime"] == "adapter"
        assert info["runtime_error"] is None
        assert info["model_source"] == "adapter"

        listing = client.get("/api/sessions").json()
        titles = {session["title"] for session in listing["items"]}
        assert titles == {"Morning notes", "Ship checklist"}
        assert all(session["status"] == "idle" for session in listing["items"])

        # pty=false means the *daemon* owns the terminal (contract §25 table).
        assert client.post("/api/pty", json={}).status_code == 200


def test_config_toml_selects_the_adapter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("echo_agent")
    monkeypatch.delenv("NINI_RUNTIME", raising=False)
    monkeypatch.delenv("NINI_ADAPTER_CMD", raising=False)
    command = _echo_command(tmp_path)
    config = '[runtime]\nkind = "adapter"\ncommand = ' + json.dumps(command) + "\n"
    app = _app(tmp_path, config=config)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert client.get("/api/info").json()["runtime"] == "adapter"
        assert len(client.get("/api/sessions").json()["items"]) == 2


def test_broken_adapter_falls_back_to_the_stub_with_a_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("NINI_RUNTIME", "adapter")
    monkeypatch.setenv("NINI_ADAPTER_CMD", "/nonexistent/nini-agent --nini-adapter")
    with caplog.at_level("ERROR", logger="nini_service.runtime"):
        app = _app(tmp_path)
    assert "adapter runtime unavailable" in caplog.text

    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
        assert info["runtime"] == "stub"
        assert "cannot start adapter" in (info["runtime_error"] or "")
        assert client.get("/api/sessions").json() == {
            "items": [],
            "pinned": [],
            "has_more": False,
            "next_before": None,
        }


def test_adapter_mode_without_a_command_says_so(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_RUNTIME", "adapter")
    monkeypatch.delenv("NINI_ADAPTER_CMD", raising=False)
    monkeypatch.delenv("NINI_ADAPTER_URL", raising=False)
    app = _app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        info = client.get("/api/info").json()
        assert info["runtime"] == "stub"
        assert "needs either `command" in (info["runtime_error"] or "")


def test_prompt_streams_and_an_approval_round_trips(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _env_command(monkeypatch, _echo_command(tmp_path))
    live = LiveServer(_app(tmp_path)).start()
    try:
        asyncio.run(_prompt_and_approve(live))
    finally:
        live.stop()


async def _prompt_and_approve(live: LiveServer) -> None:
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=15) as api:
        sessions = (await api.get("/api/sessions")).json()["items"]
        session = next(item for item in sessions if item["title"] == "Ship checklist")
        snapshot = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()
        since = int(snapshot["last_seq"])

        async with websockets.connect(f"{live.ws}/ws?since={since}&token={live.token}") as socket:
            hello = json.loads(await asyncio.wait_for(socket.recv(), 5))
            assert hello["type"] == "server.hello"

            prompt = await api.post(
                f"/api/sessions/{session['id']}/prompt", json={"text": "what do you remember?"}
            )
            assert prompt.status_code == 200
            assert prompt.json()["message_id"].startswith("msg_")

            seen: list[dict] = []
            permission: dict | None = None
            while permission is None:
                event = json.loads(await asyncio.wait_for(socket.recv(), 10))
                seen.append(event)
                if event["type"] == "permission.requested":
                    permission = event["data"]["request"]

            assert permission["tool"] == "remember"
            assert [event["type"] for event in seen].count("part.delta") > 0

            resolved = await api.post(
                f"/api/permissions/{permission['id']}",
                json={"decision": "allow", "by": "web", "scope": "once"},
            )
            assert resolved.status_code == 200
            assert resolved.json()["decision"] == "allow"

            completed: dict | None = None
            idle: dict | None = None
            while completed is None or idle is None:
                event = json.loads(await asyncio.wait_for(socket.recv(), 10))
                seen.append(event)
                if event["type"] == "message.completed":
                    completed = event
                is_idle = (
                    event["type"] == "session.updated"
                    and event["data"]["session"]["status"] == "idle"
                )
                if is_idle:
                    idle = event

        seqs = [event["seq"] for event in seen]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
        assert any(event["type"] == "tool.result" for event in seen)

        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=15) as api:
            messages = (await api.get(f"/api/sessions/{session['id']}/messages")).json()["items"]
            assert messages[0]["role"] == "user"
            assert messages[1]["parts"], "assistant history must carry parts"
            assert (await api.get(f"/api/sessions/{session['id']}")).json()["status"] == "idle"


PTY_OWNER = """
import json, sys
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    if method == "initialize":
        result = {"name": "pty-owner", "version": "1.0.0",
                  "capabilities": {"tools": True, "pty": True}}
    elif method == "sessions.list":
        result = {"items": []}
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": {"ok": True}}), flush=True)
        break
    else:
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)
"""


def test_pty_is_501_when_the_agent_owns_its_terminal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = tmp_path / "pty_owner.py"
    script.write_text(PTY_OWNER, encoding="utf-8")
    _env_command(monkeypatch, [sys.executable, str(script)])
    app = _app(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert client.get("/api/info").json()["runtime"] == "adapter"
        assert "pty" not in client.get("/api/info").json()["capabilities"]
        response = client.post("/api/pty", json={})
        assert response.status_code == 501
        assert response.json()["code"] == "pty_unsupported"
