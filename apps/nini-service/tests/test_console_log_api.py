"""HTTP surface of `/consolelog` (2026-12-08).

What this file proves, in order:

* `GET /api/sessions/{id}/console-log` returns the engine's per-call records
  (newest first) and honours `?limit=` (the newest page, not the oldest);
* a runtime with no such hook — an ACP agent behind the multi-agent router —
  answers the typed ``501 console_log_unsupported`` instead of an
  ``AttributeError`` 500, while a core session on the same daemon still answers;
* `/api/info` advertises ``console.log`` only when a connected agent keeps the
  ring (the daemon-owning core does), so a client never renders a window that
  501s on open.

The engine is the **real** `nini_core.api.SqliteRuntime` on a temporary
workspace; the ACP side is a real adapter subprocess, exactly like
`test_multi_agent_steer`, so the 501 is produced by the production router.
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from live_server import LiveServer
from nini_core.provider.echo import EchoProvider
from nini_service.app import create_app
from nini_service.config import Settings

# One plain adapter-protocol-v1 agent: no `console_log` hook, like any ACP bridge.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name="acp", version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_acp_{len(self.rows)}", title=title or "acp")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m_acp"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


CONSOLE_HANDLER = r"""
import asyncio

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session, utcnow


def _record(call_id, turn, text_chars):
    stamp = "2026-12-08T10:00:00.000Z"
    return {
        "id": call_id,
        "at": stamp,
        "started_at": stamp,
        "finished_at": "2026-12-08T10:00:00.100Z",
        "turn": turn,
        "model": "deepseek-mainland/deepseek-flash",
        "status": "done",
        "source": "db",
        "request": {"messages": 0, "chars": 0, "tools": 0, "roles": {}},
        "prefix": {
            "system_hash": "",
            "tools_hash": "",
            "message_ids": [],
            "message_hashes": [],
            "common_prefix": None,
            "diverged_at": None,
            "reason": "none",
        },
        "response": {"text_chars": text_chars, "tool_calls": 1},
        "usage": {"input": 10, "output": 2, "cached": 4, "reasoning": 0},
        "cache_hit_rate": 0.4,
        "duration_ms": 100,
    }


RECORDS = [
    _record("call_3", "turn_2", 5),
    _record("call_2", "turn_2", 3),
    _record("call_1", "turn_1", 0),
]


class Logged(AdapterServer):
    def __init__(self):
        super().__init__(name="opencode-like", version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_log_{len(self.rows)}", title=title or "logged")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        message = Message(
            id="msg_a",
            session=session_id,
            role="assistant",
            parts=[Part(id="msg_a:text:0", message_id="msg_a", type="text", text="hello")],
            turn="turn_2",
        )
        return [message]

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m_log"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}

    async def console_log_page(self, session_id, *, limit=50, before=None):
        items = list(RECORDS)
        if before:
            index = next((i for i, row in enumerate(items) if row["id"] == before), len(items))
            items = items[index + 1 :]
        size = max(1, min(int(limit or 50), 200))
        page = items[:size]
        more = len(items) > size
        return {
            "items": page,
            "has_more": more,
            "next_before": page[-1]["id"] if more and page else None,
            "source": "db",
        }


asyncio.run(Logged().run_stdio())
"""


def _single_adapter_config(handler: str) -> str:
    command = [sys.executable, "-c", handler]
    return '[runtime]\nkind = "adapter"\ncommand = ' + json.dumps(command) + "\n"


def _single_adapter_fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, handler: str):
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_single_adapter_config(handler), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    return LiveServer(app).start()


@pytest.fixture
def console_adapter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    server = _single_adapter_fixture(tmp_path, monkeypatch, CONSOLE_HANDLER)
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture
def plain_adapter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    server = _single_adapter_fixture(tmp_path, monkeypatch, HANDLER)
    try:
        yield server
    finally:
        server.stop()


async def _wait_idle(runtime: Any, session_id: str, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not runtime.agent.is_running(session_id):
            return
        await asyncio.sleep(0.02)
    raise AssertionError("turn never finished")


@asynccontextmanager
async def core_harness(workspace: Path, home: Path):
    core_api = pytest.importorskip("nini_core.api")
    runtime = core_api.SqliteRuntime(
        db_path=home / "core.db", workspace=workspace, provider=EchoProvider()
    )
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield api, runtime


def test_console_log_returns_items_and_limit_keeps_the_newest(workspace: Path, tmp_path: Path):
    """Three model calls → three items; `?limit=2` returns calls 3 and 2."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime):
            created = await api.post("/api/sessions", json={"title": "log"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]
            for text in ("one", "two", "three"):
                sent = await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})
                assert sent.status_code == 200, sent.text
                await _wait_idle(runtime, sid)

            full = await api.get(f"/api/sessions/{sid}/console-log")
            assert full.status_code == 200, full.text
            items = full.json()["items"]
            assert len(items) == 3
            assert len({item["id"] for item in items}) == 3
            for item in items:
                assert item["usage"]["input"] > 0
                assert item["cache_hit_rate"] == item["usage"]["cached"] / item["usage"]["input"]

            limited = await api.get(f"/api/sessions/{sid}/console-log?limit=2")
            assert limited.status_code == 200, limited.text
            page = limited.json()
            assert [item["id"] for item in page["items"]] == [item["id"] for item in items[:2]]
            assert page["has_more"] is True
            assert page["next_before"] == items[1]["id"]
            older = await api.get(
                f"/api/sessions/{sid}/console-log?limit=2&before={page['next_before']}"
            )
            assert older.status_code == 200, older.text
            tail = older.json()
            assert [item["id"] for item in tail["items"]] == [items[2]["id"]]
            assert tail["has_more"] is False
            assert tail["next_before"] is None

            empty = await api.post("/api/sessions", json={"title": "never called"})
            never = await api.get(f"/api/sessions/{empty.json()['id']}/console-log")
            assert never.status_code == 200
            assert never.json()["items"] == []
            assert never.json()["has_more"] is False
            assert never.json()["next_before"] is None

    asyncio.run(scenario())


def test_info_advertises_console_log_for_the_core_runtime(workspace: Path, tmp_path: Path):
    """The capability bit follows the live hook, not the route existing."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, _runtime):
            info = await api.get("/api/info")
            assert info.status_code == 200, info.text
            assert "console.log" in info.json()["capabilities"]

    asyncio.run(scenario())


def _multi_agent_config() -> str:
    return (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "acp"\n'
        'name = "ACP"\n'
        f"command = {json.dumps([sys.executable, '-c', HANDLER])}\n"
    )


@pytest.fixture
def multi_agent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_multi_agent_config(), encoding="utf-8")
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


def test_acp_session_answers_501_console_log_unsupported(multi_agent) -> None:
    """A session on an ACP agent has no ring: typed 501, never a 500."""

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=multi_agent.http, headers=multi_agent.headers, timeout=30
        ) as api:
            created = await api.post("/api/sessions", json={"title": "acp", "agent": "acp"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]

            response = await api.get(f"/api/sessions/{sid}/console-log")
            assert response.status_code == 501, response.text
            assert response.json()["code"] == "console_log_unsupported"

            # The daemon-owning core still serves the ring, so the global bit
            # is on and a core session's read answers 200 (never 501).
            info = await api.get("/api/info")
            assert "console.log" in info.json()["capabilities"]
            core = await api.post("/api/sessions", json={"title": "core", "agent": "nini"})
            core_sid = core.json()["id"]
            sent = await api.post(f"/api/sessions/{core_sid}/prompt", json={"text": "hi"})
            assert sent.status_code == 200, sent.text
            runtime = multi_agent.app.state.runtime.registry.runtime("nini").runtime
            await _wait_idle(runtime, core_sid)
            log = await api.get(f"/api/sessions/{core_sid}/console-log")
            assert log.status_code == 200, log.text
            assert len(log.json()["items"]) == 1

    asyncio.run(scenario())


def test_unknown_session_is_404_not_501(workspace: Path, tmp_path: Path):
    """The session check comes first: a missing id is a 404 on every runtime."""

    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, _runtime):
            response = await api.get("/api/sessions/ses_does_not_exist/console-log")
            assert response.status_code == 404

    asyncio.run(scenario())


def test_console_log_adapter_serves_pages_and_advertises_the_capability(console_adapter) -> None:
    """T1375: an adapter with `console_log_page` (opencode) now serves `/consolelog`."""

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=console_adapter.http, headers=console_adapter.headers, timeout=30
        ) as api:
            info = await api.get("/api/info")
            assert info.status_code == 200, info.text
            assert "console.log" in info.json()["capabilities"]

            created = await api.post("/api/sessions", json={"title": "logged"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]

            page = await api.get(f"/api/sessions/{sid}/console-log?limit=2")
            assert page.status_code == 200, page.text
            body = page.json()
            assert [item["id"] for item in body["items"]] == ["call_3", "call_2"]
            assert body["has_more"] is True
            assert body["next_before"] == "call_2"
            assert body["source"] == "db"
            for item in body["items"]:
                assert item["cache_hit_rate"] == item["usage"]["cached"] / item["usage"]["input"]

            older = await api.get(
                f"/api/sessions/{sid}/console-log?limit=2&before={body['next_before']}"
            )
            assert older.status_code == 200, older.text
            tail = older.json()
            assert [item["id"] for item in tail["items"]] == ["call_1"]
            assert tail["has_more"] is False and tail["next_before"] is None

            snapshot = await api.get(f"/api/sessions/{sid}/snapshot")
            assert snapshot.status_code == 200, snapshot.text
            assistant = [m for m in snapshot.json()["messages"] if m["role"] == "assistant"]
            assert assistant and assistant[0].get("turn") == "turn_2"

    asyncio.run(scenario())


def test_adapter_without_console_hook_keeps_501_and_omits_the_bit(plain_adapter) -> None:
    """T1375: an old/stock adapter keeps the typed 501 and must not advertise the bit."""

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=plain_adapter.http, headers=plain_adapter.headers, timeout=30
        ) as api:
            info = await api.get("/api/info")
            assert info.status_code == 200, info.text
            assert "console.log" not in info.json()["capabilities"]

            created = await api.post("/api/sessions", json={"title": "plain"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]

            response = await api.get(f"/api/sessions/{sid}/console-log")
            assert response.status_code == 501, response.text
            assert response.json()["code"] == "console_log_unsupported"

    asyncio.run(scenario())
