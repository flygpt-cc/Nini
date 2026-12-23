"""T1376 — agent-owned subagents + background jobs over the HTTP surface.

* An adapter that overrides ``list_session_jobs`` / ``cancel_session_job``
  declares ``sessions.jobs``: `/api/info` advertises it, `GET
  /api/shell/jobs?session=` returns its rows, and `DELETE
  /api/shell/jobs/{id}` reaches the real cancel hook.
* The same adapter's §33 children are bound to it after `/children`, so the
  read-only transcript (`/snapshot`) and `POST /abort` on a child resolve.
* A stock adapter keeps the historical ``404 shell_unavailable`` and omits the
  bit; a core runtime never claims `sessions.jobs`.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest
from live_server import LiveServer
from nini_core.provider.echo import EchoProvider
from nini_service.app import create_app
from nini_service.config import Settings

HANDLER = r"""
import asyncio

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session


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

JOBS_HANDLER = r"""
import asyncio

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session


class Jobs(AdapterServer):
    def __init__(self):
        super().__init__(name="opencode-like", version="1.0.0")
        self.rows = {}
        self.cancelled = []
        self.aborted = []
        self.list_calls = []

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return [row for row in self.rows.values() if not row.parent_id][:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_jobs_{len(self.rows)}", title=title or "jobs")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        if session_id == "ses_child":
            return [
                Message(
                    id="msg_child",
                    session=session_id,
                    role="assistant",
                    parts=[
                        Part(
                            id="msg_child:text:0",
                            message_id="msg_child",
                            type="text",
                            text="child work",
                        )
                    ],
                    turn="turn_1",
                )
            ]
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m_jobs"}

    async def abort(self, session_id):
        self.aborted.append(session_id)
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}

    async def subagent_summaries(self, parent_ids):
        if "ses_jobs_0" in parent_ids:
            self.rows["ses_child"] = Session(
                id="ses_child",
                title="child",
                parent_id="ses_jobs_0",
                kind="subagent",
                label="explore",
            )
            stopped = "ses_child" in self.aborted
            return {
                "ses_jobs_0": {
                    "total": 1,
                    "running": 0 if stopped else 1,
                    "descendants": 1,
                    "children": [
                        {
                            "id": "ses_child",
                            "label": "explore",
                            "status": "idle" if stopped else "running",
                            "started_at": "2026-12-23T10:00:00.000Z",
                        }
                    ],
                }
            }
        return {}

    async def list_session_jobs(self, session_id):
        self.list_calls.append(session_id)
        if "job_shell" in self.cancelled:
            return []
        return [
            {
                "job_id": "job_shell",
                "id": "job_shell",
                "session": session_id,
                "command": "pnpm test --watch",
                "status": "running",
                "started_at": "2026-12-23T10:00:00.000Z",
                "exit_code": None,
            }
        ]

    async def cancel_session_job(self, job_id):
        if job_id != "job_shell":
            raise KeyError(job_id)
        self.cancelled.append(job_id)
        return {"ok": True, "job_id": job_id, "status": "cancelled"}


asyncio.run(Jobs().run_stdio())
"""


def _adapter_fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, handler: str) -> LiveServer:
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("NINI_HOME", str(home))
    config = (
        '[runtime]\nkind = "adapter"\ncommand = '
        + json.dumps([sys.executable, "-c", handler])
        + "\n"
    )
    (home / "config.toml").write_text(config, encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )
    return LiveServer(app).start()


@pytest.fixture
def jobs_adapter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    server = _adapter_fixture(tmp_path, monkeypatch, JOBS_HANDLER)
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture
def plain_adapter(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    server = _adapter_fixture(tmp_path, monkeypatch, HANDLER)
    try:
        yield server
    finally:
        server.stop()


def test_jobs_adapter_advertises_and_lists_cancels(jobs_adapter) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=jobs_adapter.http, headers=jobs_adapter.headers, timeout=30
        ) as api:
            info = await api.get("/api/info")
            assert info.status_code == 200, info.text
            assert "sessions.jobs" in info.json()["capabilities"]

            created = await api.post("/api/sessions", json={"title": "jobs"})
            assert created.status_code == 201, created.text
            sid = created.json()["id"]

            listed = await api.get("/api/shell/jobs", params={"session": sid})
            assert listed.status_code == 200, listed.text
            items = listed.json()["items"]
            assert [row["job_id"] for row in items] == ["job_shell"]
            assert items[0]["command"] == "pnpm test --watch"
            assert items[0]["status"] == "running"

            # An unscoped list still answers the daemon's own (empty) manager.
            unscoped = await api.get("/api/shell/jobs")
            assert unscoped.status_code == 200, unscoped.text
            assert unscoped.json()["items"] == []

            cancelled = await api.delete("/api/shell/jobs/job_shell")
            assert cancelled.status_code == 200, cancelled.text
            assert cancelled.json() == {"ok": True, "job_id": "job_shell", "status": "cancelled"}
            # The cancel reached the agent's real hook: its listing is empty now.
            after = await api.get("/api/shell/jobs", params={"session": sid})
            assert after.status_code == 200, after.text
            assert after.json()["items"] == []

            missing = await api.delete("/api/shell/jobs/job_nope")
            assert missing.status_code == 404, missing.text

    asyncio.run(scenario())


def test_jobs_adapter_children_bind_for_abort_and_snapshot(jobs_adapter) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=jobs_adapter.http, headers=jobs_adapter.headers, timeout=30
        ) as api:
            sid = (await api.post("/api/sessions", json={"title": "parent"})).json()["id"]
            # The parent id is the first session created (`ses_jobs_0`).
            assert sid == "ses_jobs_0"
            children = await api.get(f"/api/sessions/{sid}/children")
            assert children.status_code == 200, children.text
            body = children.json()
            assert [child["id"] for child in body["children"]] == ["ses_child"]
            assert body["running"] == 1

            # The child was never in the root list: /children bound it, so the
            # snapshot (read-only transcript) and abort both resolve.
            snapshot = await api.get("/api/sessions/ses_child/snapshot")
            assert snapshot.status_code == 200, snapshot.text
            assert any(m["role"] == "assistant" for m in snapshot.json()["messages"])

            aborted = await api.post("/api/sessions/ses_child/abort")
            assert aborted.status_code == 200, aborted.text
            # The adapter's real `abort` hook answered true (the route would
            # report `aborted: false` if it were not called).
            assert aborted.json()["aborted"] is True

    asyncio.run(scenario())


def test_plain_adapter_keeps_shell_unavailable_and_omits_bit(plain_adapter) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=plain_adapter.http, headers=plain_adapter.headers, timeout=30
        ) as api:
            info = await api.get("/api/info")
            assert info.status_code == 200, info.text
            assert "sessions.jobs" not in info.json()["capabilities"]

            sid = (await api.post("/api/sessions", json={"title": "plain"})).json()["id"]
            listed = await api.get("/api/shell/jobs", params={"session": sid})
            assert listed.status_code == 200, listed.text
            assert listed.json()["items"] == []

            # No `sessions.jobs` hook: DELETE only reaches the daemon manager and
            # an unknown id stays the historical 404 `not_found`.
            cancelled = await api.delete("/api/shell/jobs/job_shell")
            assert cancelled.status_code == 404, cancelled.text
            assert cancelled.json()["code"] == "not_found"

    asyncio.run(scenario())


def test_core_runtime_does_not_claim_session_jobs(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        core_api = pytest.importorskip("nini_core.api")
        home = tmp_path / "home"
        home.mkdir(parents=True, exist_ok=True)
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
                info = await api.get("/api/info")
                assert info.status_code == 200, info.text
                assert "sessions.jobs" not in info.json()["capabilities"]

    asyncio.run(scenario())
