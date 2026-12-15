"""T1062 — a complete-looking list cannot delete a live guest's owner on its own.

T1040's reconcile drops an owner row after two complete lists miss its id. An
adapter that *lies* (always answers ``has_more: false`` with an incomplete list)
could therefore clear a live session's owner. The fix: a missing id is confirmed
with a direct ``sessions.get`` before the record goes. A get that still answers
the row disproves the list (logged as ``remote.owner_reconcile_disproved``), and
an unclear error leaves the record alone. Every actual clear logs one structured
event with how many rows went and which ids.
"""

from __future__ import annotations

import json
import logging
import sys
from typing import Any

import pytest
from nini_adapter import AdapterSpec, RemoteRuntime

pytestmark = pytest.mark.asyncio

FAIL_GET = "fail"
CLEAR_EVENT = "remote.owner_reconcile_cleared"
DISPROVED_EVENT = "remote.owner_reconcile_disproved"


class LyingAgent:
    """An in-process RemoteRuntime transport double via a real AdapterServer."""

    capabilities = {"tools": True, "pty": False, "resume": True}

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.lie = False

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        if self.lie:
            return []
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        from nini_protocol import Session

        row = Session(id=f"ses_{len(self.rows)}", title=title or "New session")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        if self.lie and FAIL_GET == "raise-row":
            return self.rows[session_id]
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {}


HANDLER = r"""
import asyncio, json, sys
from pathlib import Path
from nini_adapter import AdapterServer
from nini_protocol import Session

STATE = Path(sys.argv[1])


class Agent(AdapterServer):
    capabilities = {"tools": True, "pty": False, "resume": True}

    def _rows(self):
        try:
            return {r["id"]: Session(**r) for r in json.loads((STATE / "rows.json").read_text())}
        except FileNotFoundError:
            return {}

    def _save(self, rows):
        STATE.mkdir(parents=True, exist_ok=True)
        dumped = [r.model_dump(mode="json") for r in rows.values()]
        (STATE / "rows.json").write_text(json.dumps(dumped))

    def _lying(self):
        return (STATE / "lie").exists()

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return [] if self._lying() else list(self._rows().values())[:limit]

    async def _rpc_sessions_list(self, params):
        reply = dict(await super()._rpc_sessions_list(params))
        if self._lying():
            reply["items"] = []
            reply["pinned"] = []
            reply["has_more"] = False
        else:
            reply["has_more"] = False
        return reply

    async def create_session(self, *, title=None, cwd=None, model=None):
        rows = self._rows()
        row = Session(id=f"ses_{len(rows)}", title=title or "New session")
        rows[row.id] = row
        self._save(rows)
        return row

    async def get_session(self, session_id):
        return self._rows()[session_id]

    async def delete_session(self, session_id):
        rows = self._rows()
        rows.pop(session_id, None)
        self._save(rows)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {}


asyncio.run(Agent().run_stdio())
"""


@pytest.fixture
def spec(tmp_path: Any) -> AdapterSpec:
    state = tmp_path / "agent"
    state.mkdir(parents=True, exist_ok=True)
    return AdapterSpec(
        command=[sys.executable, "-c", HANDLER, str(state)],
        restart_backoff=(0.05, 0.1),
    )


def _owner_rows(path: Any) -> dict[str, Any]:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))["sessions"]


async def test_a_lying_complete_list_cannot_clear_a_live_owner(
    spec: AdapterSpec, tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    """The reverse proof: list says "complete, empty" but get still answers the
    session — the record must survive and the lie must be reported."""
    state = tmp_path / "agent"
    owners = tmp_path / "agent_sessions.json"
    runtime = RemoteRuntime(spec, workspace="/tmp", owners_path=owners)
    await runtime.start()
    try:
        created = await runtime.create_session(title="guest work", owner_code_id="code-A")
        assert created.id in _owner_rows(owners)
        (state / "lie").write_text("1", encoding="utf-8")

        caplog.set_level(logging.DEBUG, logger="nini_adapter.remote")
        for _ in range(4):
            assert await runtime.list_sessions() == []
    finally:
        await runtime.stop()

    assert created.id in _owner_rows(owners), "a lying list must not take the guest's session away"
    events = [getattr(r, "event", None) for r in caplog.records]
    assert DISPROVED_EVENT in events, "the contradicted list must be observable"
    record = next(r for r in caplog.records if getattr(r, "event", None) == DISPROVED_EVENT)
    assert record.session_id == created.id
    assert CLEAR_EVENT not in events


async def test_an_honest_reconcile_emits_one_structured_clear_event(
    spec: AdapterSpec, tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    state = tmp_path / "agent"
    owners = tmp_path / "agent_sessions.json"
    runtime = RemoteRuntime(spec, workspace="/tmp", owners_path=owners)
    caplog.set_level(logging.DEBUG, logger="nini_adapter.remote")
    await runtime.start()
    try:
        gone = await runtime.create_session(title="reaped", owner_code_id="code-A")
        rows = json.loads((state / "rows.json").read_text(encoding="utf-8"))
        (state / "rows.json").write_text(
            json.dumps([r for r in rows if r["id"] != gone.id]), encoding="utf-8"
        )
        await runtime.list_sessions()
        await runtime.list_sessions()
    finally:
        await runtime.stop()

    assert gone.id not in _owner_rows(owners), "a confirmed missing session loses its owner"
    cleared = [r for r in caplog.records if getattr(r, "event", None) == CLEAR_EVENT]
    assert len(cleared) == 1, [getattr(r, "event", None) for r in caplog.records]
    assert cleared[0].count == 1
    assert cleared[0].session_ids == [gone.id]
