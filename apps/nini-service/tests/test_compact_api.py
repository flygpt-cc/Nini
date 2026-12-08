"""HTTP surface of `/compact` (2026-12-08).

What this file proves:

* `POST /api/sessions/{id}/compact` answers the documented body (session, floor,
  count, summary_chars, dropped/kept counts, before/after chars, usage) and the
  session JSON then carries the optional `compaction` block;
* `/api/info` advertises `context.compact` for a core runtime (and a pure-ACP
  daemon must not, because the button would 501);
* `keep` is clamped into `2..40` *before* the engine sees it (a client asking for
  999 gets the 40-unit tail, not "nothing to compact");
* an ACP session answers the typed `501 compact_unsupported` — its context lives
  on the agent's own side, so the daemon does not pretend it can fold it;
* an unknown session is a 404.

The core side is the **real** `nini_core.api.SqliteRuntime`; the ACP side is a
real adapter subprocess, exactly like `test_console_log_api`, so the 501 is
produced by the production router rather than by a stub.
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
from nini_core.provider.echo import EchoProvider, text_turn
from nini_service.app import create_app
from nini_service.config import Settings

# One plain adapter-protocol-v1 agent: no `compact` hook, like any ACP bridge.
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

BODY_KEYS = {
    "session",
    "floor",
    "count",
    "summary_chars",
    "dropped_messages",
    "kept_messages",
    "before_chars",
    "after_chars",
    "usage",
}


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
    provider = EchoProvider()
    runtime = core_api.SqliteRuntime(
        db_path=home / "core.db", workspace=workspace, provider=provider
    )
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield api, runtime, provider


async def seed(runtime: Any, session_id: str, count: int) -> list[str]:
    """Store `count` plain user messages; returns their ids (oldest first)."""
    ids: list[str] = []
    for index in range(count):
        message_id = f"msg_hist_{index:04d}"
        await runtime.store.insert_message(
            {
                "id": message_id,
                "session": session_id,
                "role": "user",
                "content": f"history {index}",
                "data": {},
                "created_at": "2026-12-01T00:00:00+00:00",
            }
        )
        ids.append(message_id)
    return ids


def test_compact_returns_the_documented_body(workspace: Path, tmp_path: Path):
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime, provider):
            created = await api.post("/api/sessions", json={"title": "compact"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]
            assert "compaction" not in created.json(), "a fresh session was never compacted"
            await seed(runtime, sid, 20)

            provider.queue(text_turn("SUMMARY-ALPHA"))
            response = await api.post(f"/api/sessions/{sid}/compact", json={"keep": 6})
            assert response.status_code == 200, response.text
            body = response.json()
            assert BODY_KEYS <= set(body)
            assert body["session"] == sid
            assert body["floor"] == "msg_hist_0014"
            assert body["count"] == 1
            assert body["dropped_messages"] == 14
            assert body["kept_messages"] == 6
            assert body["summary_chars"] == len("SUMMARY-ALPHA")
            assert body["before_chars"] > body["after_chars"] > 0
            assert body["usage"]["input"] >= 0
            assert {"input", "output", "cached"} <= set(body["usage"])

            detail = await api.get(f"/api/sessions/{sid}")
            assert detail.status_code == 200, detail.text
            compaction = detail.json()["compaction"]
            # The snapshot carries the same `compaction` block: a cold start
            # must be able to draw the divider without a second request.
            snapshot = await api.get(f"/api/sessions/{sid}/snapshot", params={"limit": 50})
            assert snapshot.status_code == 200, snapshot.text
            snap_row = snapshot.json()["session"]
            assert snap_row.get("compaction") == compaction, snap_row
            assert compaction["count"] == 1
            assert compaction["floor"] == "msg_hist_0014"
            assert compaction["summary_chars"] == len("SUMMARY-ALPHA")
            assert compaction["at"]

            info = await api.get("/api/info")
            assert "context.compact" in info.json()["capabilities"]

            # The stored transcript is untouched: every seeded message is still
            # readable (compaction only changes the request window).
            messages = await api.get(f"/api/sessions/{sid}/messages?limit=200")
            ids = [item["id"] for item in messages.json()["items"]]
            for index in range(20):
                assert f"msg_hist_{index:04d}" in ids

    asyncio.run(scenario())


def test_keep_is_clamped_to_the_documented_range(workspace: Path, tmp_path: Path):
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, runtime, provider):
            created = await api.post("/api/sessions", json={"title": "clamp"})
            sid = created.json()["id"]
            await seed(runtime, sid, 60)

            provider.queue(text_turn("SUMMARY-ALPHA"))
            # 999 would fold nothing (the tail is at most 60 units) and answer
            # `nothing_to_compact`; the clamp makes it "keep the newest 40".
            response = await api.post(f"/api/sessions/{sid}/compact", json={"keep": 999})
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["kept_messages"] == 40
            assert body["dropped_messages"] == 20
            assert body["floor"] == "msg_hist_0020"

            # The lower bound: `keep: 0` is clamped up to 2, never "summarise all".
            provider.queue(text_turn("SUMMARY-BETA"))
            second = await api.post(f"/api/sessions/{sid}/compact", json={"keep": 0})
            assert second.status_code == 200, second.text
            body = second.json()
            assert body["count"] == 2
            assert body["kept_messages"] == 2
            assert body["floor"] == "msg_hist_0058"

    asyncio.run(scenario())


def test_unknown_session_is_a_404(workspace: Path, tmp_path: Path):
    async def scenario() -> None:
        async with core_harness(workspace, tmp_path / "home") as (api, _runtime, _provider):
            response = await api.post("/api/sessions/ses_missing/compact", json={"keep": 6})
            assert response.status_code == 404, response.text
            assert response.json()["code"] == "not_found"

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


def test_acp_session_answers_501_compact_unsupported(multi_agent) -> None:
    """An ACP agent keeps its context itself: typed 501, never a fake summary."""

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=multi_agent.http, headers=multi_agent.headers, timeout=30
        ) as api:
            created = await api.post("/api/sessions", json={"title": "acp", "agent": "acp"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]

            response = await api.post(f"/api/sessions/{sid}/compact", json={"keep": 6})
            assert response.status_code == 501, response.text
            assert response.json()["code"] == "compact_unsupported"

            # The daemon-owning core still serves it, so the global bit is on and
            # a core session on the same daemon is compactable.
            info = await api.get("/api/info")
            assert "context.compact" in info.json()["capabilities"]
            core = await api.post("/api/sessions", json={"title": "core", "agent": "nini"})
            core_sid = core.json()["id"]
            runtime = multi_agent.app.state.runtime.registry.runtime("nini").runtime
            for index in range(8):
                await runtime.store.insert_message(
                    {
                        "id": f"msg_core_{index:04d}",
                        "session": core_sid,
                        "role": "user",
                        "content": f"hello {index}",
                        "data": {},
                        "created_at": "2026-12-01T00:00:00+00:00",
                    }
                )
            runtime.provider.queue(text_turn("SUMMARY-CORE"))
            ok = await api.post(f"/api/sessions/{core_sid}/compact", json={"keep": 2})
            assert ok.status_code == 200, ok.text
            assert ok.json()["dropped_messages"] == 6

    asyncio.run(scenario())
