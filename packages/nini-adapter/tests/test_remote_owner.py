"""T845 — `RemoteRuntime` remembers the guest that asked, and never tells the agent.

The seam the bug lived in: `nini_service.routes.create_session_on` forwards an
optional keyword **only to a runtime that declares it**, and this runtime named
only `(title, cwd, model)`. `owner_code_id` therefore died one hop before the
adapter, so a guest's session on an external agent was owned by nobody and
`SessionScope` (project "echo" or my own row) answered 404 to the guest that had
just created it.

What this file pins:

1. `create_session(owner_code_id=…)` is **accepted, optional and additive** — the
   pre-T845 three-argument call still works and changes nothing;
2. the digest is stamped on the reply *host-side*, exactly like `session.agent`,
   and every later `get_session` / `list_sessions` through this runtime answers
   it again;
3. it is **never put on the wire**: the stub agent's RPC handler refuses the key
   outright (a pairing digest is a credential — `pairing_store.code_sha256`),
   so a leak fails loudly instead of being ignored by a whitelist;
4. a deleted session forgets it (no id is recycled with a stale owner);
5. T1007: when the daemon wires `owners_path` (the single-adapter topology, which
   has no router to persist the fact), the digest is written to the same
   ``agent_sessions.json`` the router uses and read back on the next runtime —
   the difference between "the guest still owns their session after a restart"
   and "the row they just made answers 404".
"""

from __future__ import annotations

import json
import sys
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
import pytest_asyncio
from nini_adapter import AdapterSpec, RemoteRuntime

pytestmark = pytest.mark.asyncio

HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session


class Strict(AdapterServer):
    def __init__(self):
        super().__init__(name="strict", version="1.0.0")
        self.rows = {}

    async def _rpc_sessions_create(self, params):
        # The one assertion this agent makes: no host-only fact crosses the wire.
        if "owner_code_id" in params:
            raise RuntimeError("owner_code_id reached the agent")
        return await super()._rpc_sessions_create(params)

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{len(self.rows)}", title=title or "New session")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Strict().run_stdio())
"""


@pytest_asyncio.fixture
async def runtime() -> AsyncIterator[RemoteRuntime]:
    spec = AdapterSpec(command=[sys.executable, "-c", HANDLER], restart_backoff=(0.05, 0.1))
    proxy = RemoteRuntime(spec, workspace="/tmp")
    await proxy.start()
    try:
        yield proxy
    finally:
        await proxy.stop()


async def test_the_owner_is_stamped_and_never_sent(runtime: RemoteRuntime) -> None:
    created = await runtime.create_session(title="guest work", owner_code_id="code-A")
    assert created.owner_code_id == "code-A", "a reply from the agent cannot carry it"

    # Every later read re-stamps it from the runtime's own view: the agent may
    # answer from disk, a restart, another client — the owner stays host-side.
    fetched = await runtime.get_session(created.id)
    assert fetched.owner_code_id == "code-A"
    listed = await runtime.list_sessions()
    assert [row.owner_code_id for row in listed if row.id == created.id] == ["code-A"]


async def test_a_host_session_has_no_owner(runtime: RemoteRuntime) -> None:
    """The pre-T845 call shape: three arguments, nothing new on the wire or row."""
    created = await runtime.create_session("host work", None, None)
    assert created.owner_code_id is None
    assert (await runtime.get_session(created.id)).owner_code_id is None


async def test_deleting_a_session_forgets_its_owner(runtime: RemoteRuntime) -> None:
    created = await runtime.create_session(title="gone", owner_code_id="code-A")
    await runtime.delete_session(created.id)
    # The agent may reuse the id; a stale owner must not follow it.
    again = await runtime.create_session(title="new", owner_code_id=None)
    assert again.owner_code_id is None
    assert created.id not in runtime._owners  # noqa: SLF001 - the fact itself


# ---------------------------------------------------------------------------
# T1007 — the fact outlives the process that learned it
# ---------------------------------------------------------------------------


def _spec() -> AdapterSpec:
    return AdapterSpec(command=[sys.executable, "-c", HANDLER], restart_backoff=(0.05, 0.1))


async def test_the_wired_owner_file_is_written_with_the_same_schema(tmp_path: Path) -> None:
    """``owners_path`` → the router's ``agent_sessions.json``, no new format."""
    path = tmp_path / "agent_sessions.json"
    runtime = RemoteRuntime(_spec(), workspace="/tmp", owners_path=path)
    await runtime.start()
    try:
        created = await runtime.create_session(title="guest work", owner_code_id="code-A")
    finally:
        await runtime.stop()

    stored = json.loads(path.read_text(encoding="utf-8"))
    assert stored["version"] == 2, "the same format the router reads and writes"
    assert stored["sessions"][created.id]["owner_code_id"] == "code-A"
    assert "title" not in stored["sessions"][created.id], "the whitelist holds"


async def test_a_new_runtime_seeds_the_owner_from_disk(tmp_path: Path) -> None:
    """A restart is a new object: the read path must answer from the file."""
    path = tmp_path / "agent_sessions.json"
    first = RemoteRuntime(_spec(), workspace="/tmp", owners_path=path)
    await first.start()
    try:
        created = await first.create_session(title="guest work", owner_code_id="code-A")
    finally:
        await first.stop()

    # Nothing carried over in memory — this is what the daemon's next boot sees.
    second = RemoteRuntime(_spec(), workspace="/tmp", owners_path=path)
    # T1040: the record is (code, birth instant), not a bare digest.
    assert {sid: owner.code for sid, owner in second._owners.items()} == {  # noqa: SLF001
        created.id: "code-A"
    }

    # The seeded map is what `_adopt` stamps onto every row it reads back, so a
    # live agent that still has the session answers the owner (the stub agent's
    # rows are in-process, so the wire is faked here — nothing crosses it).
    adopted = second._adopt(  # noqa: SLF001 - the read path itself
        {"id": created.id, "title": "guest work", "cwd": None, "model": None}
    )
    assert adopted.owner_code_id == "code-A"


async def test_deleting_a_session_drops_its_row_from_the_owner_file(tmp_path: Path) -> None:
    path = tmp_path / "agent_sessions.json"
    runtime = RemoteRuntime(_spec(), workspace="/tmp", owners_path=path)
    await runtime.start()
    try:
        created = await runtime.create_session(title="gone", owner_code_id="code-A")
        await runtime.delete_session(created.id)
    finally:
        await runtime.stop()

    stored = json.loads(path.read_text(encoding="utf-8"))
    assert created.id not in stored["sessions"], "no recycled id carries a stale owner"


async def test_no_owners_path_keeps_the_process_lifetime_behaviour(tmp_path: Path) -> None:
    """The default stays additive: a runtime without a path writes no file."""
    runtime = RemoteRuntime(_spec(), workspace="/tmp")
    await runtime.start()
    try:
        created = await runtime.create_session(title="guest work", owner_code_id="code-A")
        assert {sid: owner.code for sid, owner in runtime._owners.items()} == {  # noqa: SLF001
            created.id: "code-A"
        }
        assert runtime._owner_store is None  # noqa: SLF001 - no disk home was given
    finally:
        await runtime.stop()
    assert not (tmp_path / "agent_sessions.json").exists()


# ---------------------------------------------------------------------------
# T1038 — one file, two topologies: the write is a merge, so neither row dies
# ---------------------------------------------------------------------------
async def test_a_router_cache_and_an_owner_store_over_one_file_keep_both_rows(
    tmp_path: Path,
) -> None:
    """The arrangement T1007 only forbade in a comment, now exercised directly.

    ``SessionMetaCache`` is the router's ``sessions_cache``; the runtime's
    ``owners_path`` store is the second writer over the same path. Both were
    loaded from the same (empty) file, so this is the stale-snapshot case: before
    T1038 whichever flushed last erased the other's rows.
    """
    from nini_adapter.session_cache import SessionMetaCache

    path = tmp_path / "agent_sessions.json"
    router_cache = SessionMetaCache(path)  # the router's cache, loaded first
    runtime = RemoteRuntime(_spec(), workspace="/tmp", owners_path=path)

    await runtime.start()
    try:
        created = await runtime.create_session(title="guest work", owner_code_id="code-A")
    finally:
        await runtime.stop()

    # The router writes afterwards (a pin, its normal write path).
    router_cache.set_pin("ses_host", pinned_at="2026-12-14T00:00:00.000Z")

    stored = json.loads(path.read_text(encoding="utf-8"))["sessions"]
    assert stored[created.id]["owner_code_id"] == "code-A", "the guest's owner survived"
    # T1040's birth stamp travels with the row; a merge must not drop it.
    assert stored[created.id]["owner_since"], "the birth stamp is part of the owner row"
    assert "ses_host" in stored, "the runtime's earlier write did not eat the pin"
