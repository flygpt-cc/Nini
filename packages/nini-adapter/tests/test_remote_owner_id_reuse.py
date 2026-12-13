"""T1040 — an owner fact must never travel with a *recycled* session id.

T1007 made the single-adapter topology persist who created a session
(``$NINI_HOME/agent_sessions.json``) and re-stamp it on every read. It rested on
one premise it never verified: **the agent does not reuse session ids**. The
failure direction is fail-open — an id the agent recycled onto a *new* session
would carry the previous guest's digest, and that guest would see (and prompt
into) a session that is not theirs.

What this file pins:

1. the premise, as far as the host can own it — ``opencode`` mints ids from a
   timestamp + per-ms counter + 14 crypto-random characters (T1040 evidence), so
   it does not recycle them; a generic ACP agent's ids are the agent's own and
   nothing in the protocol forbids a counter. The *shape* under test is the
   counter: an agent that deletes its own session (never through the host's
   ``delete_session``) and hands the same id out again;
2. **the recycle is caught at the create path** (the id comes back from
   ``sessions.create``) → the stale record is dropped, the new row is not
   stamped, one warning says why;
3. **a live row that predates the record is never stamped** (the birth stamp
   mismatch) → fail closed + warning + the record is dropped;
4. **the normal case still stamps** — including a ``created_at`` that moved
   *forward* (the shipped ACP path derives it from ``updatedAt``, so it advances
   on every turn): the guard must not become "take everyone's session away";
5. **owner rows for ids the agent no longer lists are reconciled away** — but
   only against a list that is known complete.
"""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from nini_adapter import AdapterSpec, RemoteRuntime

pytestmark = pytest.mark.asyncio

#: A counter-id ACP agent. Its own store is ``rows.json`` and it **reloads it on
#: every RPC**, which is how the tests play "the agent deleted the session itself
#: and never told the host": edit the file, then ask the agent to create again.
#: Ids are derived from the number of live rows, so a delete frees the id — the
#: recycling allocator a stamp alone cannot distinguish from a fresh id.
HANDLER = r"""
import asyncio, json, sys
from pathlib import Path

from nini_adapter import AdapterServer
from nini_protocol import Session


COMPLETE = sys.argv[2] if len(sys.argv) > 2 else "yes"


class Counter(AdapterServer):
    def __init__(self, state):
        super().__init__(name="counter", version="1.0.0")
        self._path = Path(state) / "rows.json"

    def _rows(self):
        try:
            return {row["id"]: Session(**row) for row in json.loads(self._path.read_text())}
        except FileNotFoundError:
            return {}

    def _save(self, rows):
        self._path.write_text(json.dumps([row.model_dump(mode="json") for row in rows.values()]))

    async def _rpc_sessions_create(self, params):
        if "owner_code_id" in params:
            raise RuntimeError("owner_code_id reached the agent")
        return await super()._rpc_sessions_create(params)

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self._rows().values())[:limit]

    async def _rpc_sessions_list(self, params):
        reply = dict(await super()._rpc_sessions_list(params))
        if COMPLETE == "yes":
            # §27: the adapter says whether this page is the whole list. Without
            # that word the host never reconciles (see `_page_complete`).
            reply["has_more"] = False
        return reply

    async def create_session(self, *, title=None, cwd=None, model=None):
        rows = self._rows()
        # The recycling allocator: the first free counter slot wins.
        n = 0
        while f"ses_{n}" in rows:
            n += 1
        row = Session(id=f"ses_{n}", title=title or "New session", cwd=cwd, model=model)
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
        return {"request_id": request_id, "decision": decision}


asyncio.run(Counter(sys.argv[1]).run_stdio())
"""


def _spec(state: Path, *, complete: bool = True) -> AdapterSpec:
    return AdapterSpec(
        command=[sys.executable, "-c", HANDLER, str(state), "yes" if complete else "no"],
        restart_backoff=(0.05, 0.1),
    )


class _Boot:
    """A runtime plus its state dir, so a test can play the agent's side."""

    def __init__(self, root: Path, *, complete: bool = True) -> None:
        self.state = root / "agent"
        self.state.mkdir(parents=True, exist_ok=True)
        self.owners = root / "agent_sessions.json"
        self.complete = complete
        self.runtime: RemoteRuntime | None = None

    async def __aenter__(self) -> RemoteRuntime:
        self.runtime = RemoteRuntime(
            _spec(self.state, complete=self.complete), workspace="/tmp", owners_path=self.owners
        )
        await self.runtime.start()
        return self.runtime

    async def __aexit__(self, *exc: Any) -> None:
        assert self.runtime is not None
        await self.runtime.stop()

    # ------------------------------------------------- agent-side manipulation
    def rows(self) -> list[dict[str, Any]]:
        try:
            return json.loads((self.state / "rows.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            return []

    def agent_deletes(self, session_id: str) -> None:
        """The **agent's own** cleanup: the host's ``delete_session`` never runs."""
        rows = [row for row in self.rows() if row["id"] != session_id]
        (self.state / "rows.json").write_text(json.dumps(rows), encoding="utf-8")

    def owner_rows(self) -> dict[str, Any]:
        if not self.owners.exists():
            return {}
        return json.loads(self.owners.read_text(encoding="utf-8"))["sessions"]


@pytest_asyncio.fixture
async def boot(tmp_path: Path) -> AsyncIterator[_Boot]:
    instance = _Boot(tmp_path)
    yield instance


async def _create(runtime: RemoteRuntime, owner: str | None = None, title: str = "work") -> Any:
    return await runtime.create_session(title=title, owner_code_id=owner)


# --------------------------------------------------------------- the repro
async def test_a_recycled_id_does_not_inherit_the_previous_owner(
    boot: _Boot, caplog: pytest.LogCaptureFixture
) -> None:
    """The card's failure: agent deletes its own session, a new one reuses the id.

    Before T1040 the new (host-made) session was stamped with the old guest's
    digest — that guest saw it in ``sessions.list`` and could prompt into it.
    """
    async with boot as runtime:
        first = await _create(runtime, "code-A", title="guest work")
        assert first.id == "ses_0"
        assert first.owner_code_id == "code-A"

        # The agent reaps its own session: no `sessions.delete` reaches the host,
        # so `_owners` still holds `ses_0 → code-A`.
        boot.agent_deletes("ses_0")

        caplog.set_level(logging.WARNING, logger="nini_adapter.remote")
        recycled = await runtime.create_session("host work")  # the host makes one
        assert recycled.id == "ses_0", "the recycling allocator handed the id back"
        assert recycled.owner_code_id is None, "a new session must not inherit an owner"
        assert "ses_0" not in boot.owner_rows(), "the stale record must be gone from disk"

        listed = {row.id: row for row in await runtime.list_sessions()}
        assert listed["ses_0"].owner_code_id is None
        assert (await runtime.get_session("ses_0")).owner_code_id is None

    reasons = [
        record.getMessage()
        for record in caplog.records
        if record.levelno >= logging.WARNING and "not stamping owner" in record.getMessage()
    ]
    assert reasons, "the guard must say why the owner was not applied"
    assert "recycled" in reasons[0]


# ------------------------------------------------------- the false-positive wall
async def test_a_normal_owner_is_still_stamped(boot: _Boot) -> None:
    """Assertion 2: an id that really belongs to the owner keeps its owner."""
    async with boot as runtime:
        created = await _create(runtime, "code-A")
        assert created.owner_code_id == "code-A"
        assert (await runtime.get_session(created.id)).owner_code_id == "code-A"
        listed = {row.id: row for row in await runtime.list_sessions()}
        assert listed[created.id].owner_code_id == "code-A"
        assert boot.owner_rows()[created.id]["owner_code_id"] == "code-A"


async def test_a_created_at_that_moves_forward_keeps_the_owner(boot: _Boot) -> None:
    """The shipped ACP path reports only ``updatedAt``; ``created_at`` advances.

    Re-deriving ``created_at`` from ``updatedAt`` must **not** be read as "a
    different session": the guard only refuses a live row that *predates* the
    record, so a legitimate used session keeps its owner.
    """
    async with boot as runtime:
        created = await _create(runtime, "code-A")
        rows = boot.rows()
        for row in rows:
            if row["id"] == created.id:
                row["created_at"] = datetime.now(UTC).isoformat()  # a later turn
                row["updated_at"] = row["created_at"]
        (boot.state / "rows.json").write_text(json.dumps(rows), encoding="utf-8")

        assert (await runtime.get_session(created.id)).owner_code_id == "code-A"


async def test_a_live_row_that_predates_the_record_is_not_stamped(
    boot: _Boot, caplog: pytest.LogCaptureFixture
) -> None:
    """Assertion 1: when the fingerprints do not line up, the owner is refused."""
    async with boot as runtime:
        created = await _create(runtime, "code-A")
        # The id now answers a session that existed *before* the owner record was
        # written — impossible for the session the fact was recorded for.
        rows = boot.rows()
        for row in rows:
            if row["id"] == created.id:
                row["created_at"] = "2001-01-01T00:00:00Z"
        (boot.state / "rows.json").write_text(json.dumps(rows), encoding="utf-8")

        caplog.set_level(logging.WARNING, logger="nini_adapter.remote")
        fetched = await runtime.get_session(created.id)
        assert fetched.owner_code_id is None, "fail closed: no owner on a mismatched row"
        assert "predates" in " ".join(
            record.getMessage() for record in caplog.records if record.levelno >= logging.WARNING
        )
        # The stale record is dropped, so the next read cannot resurrect it.
        assert created.id not in boot.owner_rows()
        assert created.id not in runtime._owners  # noqa: SLF001 - the in-memory view


# ------------------------------------------------------------- the reconcile
async def test_owner_rows_for_ids_the_agent_no_longer_lists_are_dropped(
    boot: _Boot, caplog: pytest.LogCaptureFixture
) -> None:
    """A guest's session deleted on the agent's side stops being owned.

    The window this closes is the one before a recycled id appears again: a
    **complete** list is proof the id is gone, so its access-control fact goes
    with it (instead of waiting for a collision to prove it). Two complete lists
    are required, because one empty/short read (a bridge that swallowed an agent
    error) must not take a live guest's session away.
    """
    async with boot as runtime:
        keep = await _create(runtime, "code-A", title="kept")
        gone = await _create(runtime, "code-B", title="reaped")
        assert {keep.id, gone.id} <= set(boot.owner_rows())

        boot.agent_deletes(gone.id)

        caplog.set_level(logging.WARNING, logger="nini_adapter.remote")
        await runtime.list_sessions()
        assert gone.id in boot.owner_rows(), "one list is not enough evidence"
        await runtime.list_sessions()

    assert gone.id not in boot.owner_rows(), "the reaped id's record is gone"
    assert keep.id in boot.owner_rows(), "a listed session keeps its owner"
    assert any(
        record.levelno >= logging.WARNING and "no longer lists" in record.getMessage()
        for record in caplog.records
    )


async def test_a_list_that_does_not_say_complete_never_drops_an_owner(
    tmp_path: Path,
) -> None:
    """An adapter that does not answer §27 `has_more` is never reconciled."""
    boot = _Boot(tmp_path, complete=False)
    async with boot as runtime:
        gone = await _create(runtime, "code-B", title="reaped")
        boot.agent_deletes(gone.id)
        for _ in range(3):
            await runtime.list_sessions()
    assert gone.id in boot.owner_rows(), "silence about completeness is not completeness"


async def test_a_partial_page_never_drops_an_owner(boot: _Boot, monkeypatch: Any) -> None:
    """A page that is not known complete is not evidence of a deletion."""
    async with boot as runtime:
        created = await _create(runtime, "code-A")
        original = runtime._rpc  # noqa: SLF001 - the seam under test

        async def paged(method: str, params: Any = None) -> Any:
            reply = await original(method, params)
            if method == "sessions.list":
                # An adapter that pages: the first page says "there is more".
                return {**reply, "items": [], "has_more": True, "next_before": None}
            return reply

        monkeypatch.setattr(runtime, "_rpc", paged)
        assert await runtime.list_sessions() == []
        assert created.id in boot.owner_rows(), "an incomplete page must not reconcile"
