"""T1061 — a birth stamp only judges a row whose ``created_at`` is a birth time.

``created_at`` semantics are per-agent: a real ``createdAt`` is a birth instant;
an ACP live row that only reports ``updatedAt`` has a *derived* ``created_at``
that moves on every turn / every source. The 60s tolerance is right for a true
birth time, but for a derived one a cross-machine clock skew > 60s would take a
visitor's own session away (fail-closed, still a functional regression).

The fix is provenance, not a wider tolerance: an adapter declares
``capabilities["sessions.birth_time"] = false`` when its ``created_at`` is
derived; the host then disables only the birth-stamp comparison for that agent
and keeps the create-path recycle detection and reconcile (T1040).
"""

from __future__ import annotations

import json
import logging
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from nini_adapter import AdapterSpec, RemoteRuntime
from nini_adapter.session_cache import birth_stamp_allows

pytestmark = pytest.mark.asyncio

HANDLER = r"""
import asyncio, json, sys
from pathlib import Path
from nini_adapter import AdapterServer
from nini_protocol import Session

STATE = Path(sys.argv[1])
BIRTH = sys.argv[2] == "true"


class Agent(AdapterServer):
    capabilities = {"tools": True, "pty": False, "resume": True, "sessions.birth_time": BIRTH}

    def _rows(self):
        try:
            raw = json.loads((STATE / "rows.json").read_text())
            return {row["id"]: Session(**row) for row in raw}
        except FileNotFoundError:
            return {}

    def _save(self, rows):
        STATE.mkdir(parents=True, exist_ok=True)
        dumped = [r.model_dump(mode="json") for r in rows.values()]
        (STATE / "rows.json").write_text(json.dumps(dumped))

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self._rows().values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        rows = self._rows()
        row = Session(id=f"ses_{len(rows)}", title=title or "New session", created_at=_now())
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
        return {"decision": decision}


def _now():
    from datetime import UTC, datetime
    return datetime.now(UTC)


asyncio.run(Agent().run_stdio())
"""


def _spec(state: Path, *, birth_time: bool) -> AdapterSpec:
    return AdapterSpec(
        command=[sys.executable, "-c", HANDLER, str(state), "true" if birth_time else "false"],
        restart_backoff=(0.05, 0.1),
    )


class _Boot:
    def __init__(self, root: Path, *, birth_time: bool) -> None:
        self.state = root / "agent"
        self.state.mkdir(parents=True, exist_ok=True)
        self.owners = root / "agent_sessions.json"
        self.birth_time = birth_time
        self.runtime: RemoteRuntime | None = None

    async def __aenter__(self) -> RemoteRuntime:
        self.runtime = RemoteRuntime(
            _spec(self.state, birth_time=self.birth_time), workspace="/tmp", owners_path=self.owners
        )
        await self.runtime.start()
        return self.runtime

    async def __aexit__(self, *exc: Any) -> None:
        assert self.runtime is not None
        await self.runtime.stop()

    def rows(self) -> list[dict[str, Any]]:
        return json.loads((self.state / "rows.json").read_text(encoding="utf-8"))

    def set_created(self, session_id: str, created_at: str) -> None:
        rows = self.rows()
        for row in rows:
            if row["id"] == session_id:
                row["created_at"] = created_at
        (self.state / "rows.json").write_text(json.dumps(rows), encoding="utf-8")

    def owner_rows(self) -> dict[str, Any]:
        if not self.owners.exists():
            return {}
        return json.loads(self.owners.read_text(encoding="utf-8"))["sessions"]


async def test_derived_created_at_does_not_lose_the_guest_on_a_clock_skew(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """The failure this closes: a derived ``created_at`` moved 120s earlier by a
    clock difference must not be read as a recycled id."""
    boot = _Boot(tmp_path, birth_time=False)
    async with boot as runtime:
        created = await runtime.create_session(title="guest work", owner_code_id="code-A")
        assert created.owner_code_id == "code-A"
        assert runtime.capabilities.get("sessions.birth_time") is False

        # The agent's clock is 120s behind: the live row now "predates" the stamp.
        moved = (datetime.now(UTC) - timedelta(seconds=120)).isoformat()
        boot.set_created(created.id, moved)

        caplog.set_level(logging.WARNING, logger="nini_adapter.remote")
        fetched = await runtime.get_session(created.id)
        assert fetched.owner_code_id == "code-A", "a derived birth time must not take the session"
        assert created.id in boot.owner_rows(), "the owner record is kept"
        assert "predates" not in caplog.text


async def test_a_true_birth_time_still_refuses_a_predating_row(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """The T1040 guard is unchanged for an adapter that reports a true birth time."""
    boot = _Boot(tmp_path, birth_time=True)
    async with boot as runtime:
        created = await runtime.create_session(title="guest work", owner_code_id="code-A")
        boot.set_created(created.id, "2001-01-01T00:00:00.000Z")
        caplog.set_level(logging.WARNING, logger="nini_adapter.remote")
        fetched = await runtime.get_session(created.id)
        assert fetched.owner_code_id is None, "fail closed on a proven different incarnation"
        assert created.id not in boot.owner_rows()
        assert "predates" in caplog.text


async def test_birth_stamp_allows_can_be_disabled_for_derived_instants() -> None:
    old = "2026-12-14T00:00:00.000Z"
    earlier = "2026-12-13T23:58:00.000Z"  # 120s earlier
    assert birth_stamp_allows(old, earlier, verifiable=True) is False
    assert birth_stamp_allows(old, earlier, verifiable=False) is True


async def test_default_capability_keeps_the_strict_guard() -> None:
    """An adapter that never declared the bit keeps the T1040 rule (back-compat)."""
    from nini_adapter.remote import RemoteRuntime

    assert (
        "sessions.birth_time"
        not in RemoteRuntime(_spec(Path("/tmp"), birth_time=True), workspace="/tmp").capabilities
    )
