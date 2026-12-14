"""Agent mode v2: the local file keeps **UI metadata**, never the session row.

The agent is the source of truth for its own sessions (the bridge's ACP
``session/list`` / ``--session-db`` index). ``agent_sessions.json`` therefore
only keeps what an agent has no concept of:

* ``pinned_at``      — contract §32 pin;
* ``title_override`` — a user rename (§35, a string or ``null``);
* ``model``          — the last effective model (§35.5);
* ``agent``          — the id that claimed the session (routing recovery);
* ``owner_code_id``  — T845: the guest that created it (the T803 visibility
                       rule), which the agent is never told because the digest
                       is a host credential.

Every test here uses duck-typed in-process runtimes, so "the agent answered"
is an exact number, not a timing inference.
"""

from __future__ import annotations

import gc
import json
import logging
import os
import signal
import socket
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from nini_adapter import session_cache
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_adapter.session_cache import LIMIT, SessionMetaCache
from nini_protocol import Session

META_KEYS = {"id", "agent", "pinned_at", "title_override", "model", "owner_code_id"}


def _stamp(index: int) -> str:
    """A fixed, increasing ISO-8601 instant (the wire format sorts as a string)."""
    return f"2026-01-{index // 24 + 1:02d}T{index % 24:02d}:00:00.000Z"


def _row(session_id: str, *, title: str, stamp: int = 1, agent: str | None = None) -> dict:
    row = {
        "id": session_id,
        "title": title,
        "status": "idle",
        "updated_at": _stamp(stamp),
        "created_at": _stamp(stamp),
    }
    if agent is not None:
        row["agent"] = agent
    return row


class _Agent:
    """Duck-typed in-process agent; ``fail_list`` models a dead bridge."""

    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {"sessions.model": True}

    def __init__(self, agent_id: str, rows: dict[str, dict[str, Any]] | None = None) -> None:
        self.agent_id = agent_id
        self.rows: dict[str, Session] = {
            key: Session.model_validate(value) for key, value in (rows or {}).items()
        }
        self.fail_list = False
        self.starts = 0
        self.pin_calls: list[tuple[str, bool]] = []
        self.rename_calls: list[tuple[str, str]] = []
        self.model_calls: list[tuple[str, str]] = []

    async def start(self) -> None:
        self.starts += 1

    async def stop(self) -> None:
        return None

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        if self.fail_list:
            raise RuntimeError("bridge is down")
        return sorted(self.rows.values(), key=lambda row: row.updated_at, reverse=True)[:limit]

    async def create_session(
        self, *, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> Session:
        row = Session(
            id=f"ses_{self.agent_id}_{len(self.rows)}",
            title=title or f"{self.agent_id} session",
            cwd=cwd,
            model=model,
            updated_at=_stamp(len(self.rows) + 1),
        )
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id: str) -> Session:
        row = self.rows.get(session_id)
        if row is None:
            raise KeyError(session_id)
        return row

    async def delete_session(self, session_id: str) -> None:
        await self.get_session(session_id)
        self.rows.pop(session_id, None)

    async def rename_session(self, session_id: str, title: str) -> Session:
        self.rename_calls.append((session_id, title))
        row = self.rows[session_id].model_copy(update={"title": title})
        self.rows[session_id] = row
        return row

    async def set_session_model(self, session_id: str, ref: str) -> Session:
        self.model_calls.append((session_id, ref))
        row = self.rows[session_id].model_copy(update={"model": ref})
        self.rows[session_id] = row
        return row

    async def pin_session(self, session_id: str, pinned: bool = True) -> Session:
        self.pin_calls.append((session_id, pinned))
        return self.rows[session_id]


class _Harness:
    """One home on disk; each :meth:`router` call is a fresh daemon boot."""

    def __init__(self, home: Any) -> None:
        self.home = home
        self.agent_rows: dict[str, dict[str, dict[str, Any]]] = {}
        self.agents: dict[str, _Agent] = {}

    def feed(self, agent_id: str, rows: dict[str, dict[str, Any]]) -> None:
        self.agent_rows[agent_id] = rows

    def make(self, *agent_ids: str) -> tuple[AgentRouter, list[_Agent]]:
        created: list[_Agent] = []

        def factory(spec: AgentSpec) -> _Agent:
            agent = _Agent(spec.id, self.agent_rows.get(spec.id))
            self.agents[spec.id] = agent
            created.append(agent)
            return agent

        specs = [
            AgentSpec(id=agent_id, command=["true"], default=index == 0)
            for index, agent_id in enumerate(agent_ids)
        ]
        registry = AgentRegistry(specs, factory=factory)
        router = AgentRouter(registry, bindings=SessionBindings(self.home / "agents.json"))
        return router, created

    def cache_file(self) -> Any:
        return self.home / "agent_sessions.json"

    def cache(self) -> Any:
        return json.loads(self.cache_file().read_text(encoding="utf-8"))


@pytest.fixture
def harness(tmp_path: Any) -> _Harness:
    return _Harness(tmp_path)


# ---------------------------------------------------------------------------
# 1. a list writes only UI metadata, never the agent's row facts
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_list_writes_only_ui_metadata(harness: _Harness) -> None:
    router, _agents = harness.make("opencode")
    try:
        await router.start()
        session = await router.create_session(title="hello", agent="opencode")
        await router.list_sessions()
    finally:
        await router.stop()

    stored = harness.cache()["sessions"][session.id]
    assert set(stored) <= META_KEYS
    assert stored["agent"] == "opencode"
    raw = harness.cache_file().read_text(encoding="utf-8")
    for forbidden in ('"title"', '"cwd"', '"status"', '"updated_at"', '"path"', '"project_id"'):
        assert forbidden not in raw


# ---------------------------------------------------------------------------
# 2. a pin survives a daemon restart
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_pin_survives_a_new_router_on_the_same_file(harness: _Harness) -> None:
    first, _agents = harness.make("opencode")
    try:
        await first.start()
        session = await first.create_session(title="pin me", agent="opencode")
        pinned = await first.pin_session(session.id, pinned=True)
        assert pinned.pinned_at is not None
    finally:
        await first.stop()

    harness.feed("opencode", {session.id: _row(session.id, title="pin me")})
    second, _agents = harness.make("opencode")
    try:
        await second.registry.acquire("opencode")
        second.registry.release("opencode")
        block = await second.list_pinned_sessions()
        assert [row.id for row in block] == [session.id]
        assert block[0].pinned_at is not None
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 3. a user rename is persisted and overrides the agent's title
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_rename_is_persisted_and_overrides_the_agents_title(harness: _Harness) -> None:
    router, _agents = harness.make("opencode")
    try:
        await router.start()
        session = await router.create_session(title="agent title", agent="opencode")

        renamed = await router.rename_session(session.id, "my title")

        assert renamed.title == "my title"
        assert harness.cache()["sessions"][session.id]["title_override"] == "my title"
        listing = await router.list_sessions()
        assert [(row.id, row.title) for row in listing] == [(session.id, "my title")]
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# 4. a later agent title loses to the user's rename
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_later_agent_title_does_not_win_over_the_users_rename(harness: _Harness) -> None:
    router, agents = harness.make("opencode")
    try:
        await router.start()
        session = await router.create_session(title="first", agent="opencode")
        await router.rename_session(session.id, "mine")

        # The agent renames the session itself afterwards (a new turn, say).
        agents[0].rows[session.id] = (
            agents[0].rows[session.id].model_copy(update={"title": "agent rename"})
        )

        listing = await router.list_sessions()
        assert [row.title for row in listing] == ["mine"]
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# 5. an unavailable agent contributes no rows; its pin metadata stays
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_an_unavailable_agent_contributes_no_rows_and_keeps_its_pin(
    harness: _Harness,
) -> None:
    first, _agents = harness.make("opencode")
    try:
        await first.start()
        session = await first.create_session(title="was here", agent="opencode")
        await first.pin_session(session.id, pinned=True)
    finally:
        await first.stop()

    harness.feed("opencode", {session.id: _row(session.id, title="was here")})
    second, agents = harness.make("opencode")
    try:
        await second.registry.acquire("opencode")
        second.registry.release("opencode")
        agents[0].fail_list = True  # the bridge now errors on every list

        assert await second.list_sessions() == []
        assert await second.list_pinned_sessions() == []
        # The pin record is not deleted: it just cannot produce a row while the
        # agent is unavailable.
        stored = harness.cache()["sessions"][session.id]
        assert stored["pinned_at"] is not None
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 6. a pin hides while the agent does not list the session, and returns
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_pin_hides_while_unlisted_and_returns_when_listed_again(harness: _Harness) -> None:
    router, agents = harness.make("opencode")
    try:
        await router.start()
        session = await router.create_session(title="keep", agent="opencode")
        await router.pin_session(session.id, pinned=True)
        assert [row.id for row in await router.list_pinned_sessions()] == [session.id]

        # The agent forgets the session (deleted there, not through the host) and
        # announces it on the event stream.
        deleted = agents[0].rows.pop(session.id)
        router._track(
            {
                "type": "session.deleted",
                "session": session.id,
                "agent": "opencode",
                "data": {"session_id": session.id},
            }
        )
        assert await router.list_pinned_sessions() == []
        assert session.id not in {row.id for row in await router.list_sessions()}
        assert harness.cache()["sessions"][session.id]["pinned_at"] is not None

        # It comes back: the pin is still there and lifts it out of `items`.
        agents[0].rows[session.id] = deleted
        block = await router.list_pinned_sessions()
        assert [row.id for row in block] == [session.id]
        assert session.id not in {row.id for row in await router.list_sessions()}
    finally:
        await router.stop()


# ---------------------------------------------------------------------------
# 7. a session-level model is cached and wins on the list row
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_session_model_is_cached_and_used_by_the_list_row(harness: _Harness) -> None:
    router, _agents = harness.make("opencode")
    try:
        await router.start()
        session = await router.create_session(title="model", agent="opencode")
        switched = await router.set_session_model(session.id, "deepseek-mainland/deepseek-flash")
        assert switched.model == "deepseek-mainland/deepseek-flash"
        assert (
            harness.cache()["sessions"][session.id]["model"] == "deepseek-mainland/deepseek-flash"
        )
    finally:
        await router.stop()

    # A fresh daemon over the same home still shows the cached choice, even
    # before the agent re-reports it.
    harness.feed("opencode", {session.id: _row(session.id, title="model")})
    second, _agents = harness.make("opencode")
    try:
        await second.registry.acquire("opencode")
        second.registry.release("opencode")
        listing = await second.list_sessions()
        assert listing[0].model == "deepseek-mainland/deepseek-flash"
    finally:
        await second.stop()


# ---------------------------------------------------------------------------
# 8. a legacy v1 file is read and normalised on the next write
# ---------------------------------------------------------------------------
def test_a_legacy_v1_file_is_read_without_error_and_rewritten(tmp_path: Any) -> None:
    path = tmp_path / "agent_sessions.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "sessions": {
                    "ses_old": {
                        "id": "ses_old",
                        "title": "old title",
                        "status": "idle",
                        "updated_at": "2026-01-01T00:00:00.000Z",
                        "agent": "opencode",
                        "cwd": "/tmp/old",
                        "project_id": "p1",
                        "path": "src",
                        "pinned_at": "2026-01-02T00:00:00.000Z",
                    }
                },
            }
        ),
        encoding="utf-8",
    )

    cache = SessionMetaCache(path)  # must not raise

    meta = cache.get("ses_old")
    assert meta is not None
    assert meta.agent == "opencode"
    assert meta.pinned_at == "2026-01-02T00:00:00.000Z"
    assert meta.title_override is None  # the old `title` was the agent's, not a rename

    cache.set_pin("ses_old", pinned_at="2026-01-03T00:00:00.000Z")
    written = json.loads(path.read_text(encoding="utf-8"))
    assert written["version"] == 2
    assert set(written["sessions"]["ses_old"]) <= META_KEYS
    for extra in ("title", "status", "updated_at", "cwd", "project_id", "path"):
        assert extra not in written["sessions"]["ses_old"]


# ---------------------------------------------------------------------------
# 9. capacity: pins are never evicted, only old non-pinned metadata is trimmed
# ---------------------------------------------------------------------------
def test_pins_are_kept_and_only_old_unpinned_metadata_is_trimmed(tmp_path: Any) -> None:
    cache = SessionMetaCache(tmp_path / "agent_sessions.json", limit=3)
    cache.touch("ses_0", agent="a")
    cache.set_pin("ses_0", pinned_at="2026-01-01T00:00:00.000Z")
    for index in range(1, 6):
        cache.touch(f"ses_{index}", agent="a")

    # 1 pin + the 3 most recently written non-pinned rows.
    assert "ses_0" in cache
    assert len(cache) == 4
    assert "ses_1" not in cache  # oldest non-pinned
    assert "ses_5" in cache

    again = SessionMetaCache(tmp_path / "agent_sessions.json", limit=3)
    assert "ses_0" in again
    assert len(again) == 4


# ---------------------------------------------------------------------------
# 10. the cache itself never stores the agent's row facts (whitelist)
# ---------------------------------------------------------------------------
def test_the_file_is_a_metadata_whitelist(tmp_path: Any) -> None:
    cache = SessionMetaCache(tmp_path / "agent_sessions.json")
    cache.touch("ses_a", agent="opencode")
    cache.set_pin("ses_a", pinned_at="2026-01-01T00:00:00.000Z")
    cache.set_title_override("ses_a", "my name")
    cache.set_model("ses_a", "provider/model")

    stored = json.loads((tmp_path / "agent_sessions.json").read_text(encoding="utf-8"))
    assert stored["version"] == 2
    assert set(stored["sessions"]["ses_a"]) <= META_KEYS
    assert LIMIT == 500


# ---------------------------------------------------------------------------
# 11. T845: the guest that created a row is adapter-local metadata
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_guest_owner_survives_a_daemon_restart(harness: _Harness) -> None:
    """`_Agent.create_session` names only `(title, cwd, model)` — an external agent.

    The router must therefore keep the owner itself, and a **fresh router on the
    same file** (a restart) must hand it back: the agent's row never carries it,
    and nothing else on the machine remembers who asked.
    """
    first, _agents = harness.make("opencode")
    try:
        await first.start()
        session = await first.create_session(
            title="guest work", agent="opencode", owner_code_id="code-A"
        )
        assert session.owner_code_id == "code-A", "the created row answers its owner"
    finally:
        await first.stop()
    assert harness.cache()["sessions"][session.id]["owner_code_id"] == "code-A"

    # The agent restarts with the same conversation and no idea who asked. Its
    # row keeps the birth instant it answered at create time — an agent never
    # rewrites a session's `created_at` (T1040: the owner's birth stamp is
    # compared with it, so a replay has to be the same incarnation).
    harness.feed("opencode", {session.id: session.model_dump(mode="json")})
    second, _agents = harness.make("opencode")
    try:
        await second.registry.acquire("opencode")
        second.registry.release("opencode")
        fresh = await second.get_session(session.id)
        assert fresh.owner_code_id == "code-A", "the metadata file is the durable home"
    finally:
        await second.stop()


@pytest.mark.asyncio
async def test_a_host_session_keeps_no_owner(harness: _Harness) -> None:
    """Additive and optional: the pre-T845 call shape writes nothing new."""
    router, _agents = harness.make("opencode")
    try:
        await router.start()
        session = await router.create_session("host work", None, None, agent="opencode")
        assert session.owner_code_id is None
        assert "owner_code_id" not in harness.cache()["sessions"][session.id]
    finally:
        await router.stop()


def test_an_owner_row_is_never_trimmed_away(tmp_path: Any) -> None:
    """Capacity is a recent-history budget, not an access-control budget."""
    cache = SessionMetaCache(tmp_path / "agent_sessions.json", limit=2)
    cache.set_owner("ses_guest", "code-A")
    for index in range(6):
        cache.touch(f"ses_{index}", agent="a")

    assert "ses_guest" in cache, "dropping it would take the session from its guest"
    assert len(cache) == 3, "the owner row does not consume the 2-row budget either"

    again = SessionMetaCache(tmp_path / "agent_sessions.json", limit=2)
    assert again.owner_of("ses_guest") == "code-A"


def _ceiling_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [
        record
        for record in caplog.records
        if getattr(record, "event", None) == session_cache.ROW_CEILING_EVENT
    ]


def test_owner_row_growth_is_warned_once_and_never_evicted(
    tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    """T1008: owner rows are unbounded by design — growth warns, nothing is evicted.

    T845 made owner rows exempt from `LIMIT`, so the file has no hard row bound.
    Its expected ceiling is documented (`ROW_CEILING`): crossing it logs one
    WARNING per process and still keeps every owner row, because an
    access-control fact must not be a budget function (T845's starting point).
    """
    path = tmp_path / "agent_sessions.json"
    ceiling = session_cache.ROW_CEILING
    rows = {
        f"ses_{index:06d}": {
            "id": f"ses_{index:06d}",
            "agent": "opencode",
            "owner_code_id": f"code-{index}",
            "owner_since": "2026-12-14T00:00:05.000Z",
        }
        for index in range(ceiling)
    }
    path.write_text(json.dumps({"version": 2, "sessions": rows}, indent=2), encoding="utf-8")
    caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")

    at_ceiling = SessionMetaCache(path)
    assert len(at_ceiling) == ceiling
    assert _ceiling_records(caplog) == [], "the documented ceiling itself is not a warning"

    at_ceiling.set_owner("ses_over", "code-over", since="2026-12-14T00:00:09.000Z")

    assert len(at_ceiling) == ceiling + 1, "T845: no owner row is budgeted away"
    assert at_ceiling.owner_of("ses_000000") == "code-0"
    assert at_ceiling.owner_of("ses_over") == "code-over"
    warned = _ceiling_records(caplog)
    assert len(warned) == 1, "crossing the ceiling warns once, not on every write"
    assert warned[0].levelno == logging.WARNING
    assert warned[0].rows == ceiling + 1
    assert warned[0].ceiling == ceiling
    assert str(path) in warned[0].getMessage()

    at_ceiling.set_owner("ses_over_2", "code-over-2", since="2026-12-14T00:00:10.000Z")
    assert len(_ceiling_records(caplog)) == 1, "one warning per process, not per write"
    assert len(SessionMetaCache(path)) == ceiling + 2, "owner rows stay over the ceiling"


# ---------------------------------------------------------------------------
# 12. T1038: one file, two live writers — a write is a merge, never a snapshot
#
# The daemon can point two caches at `agent_sessions.json`: the router's
# `sessions_cache` (multi-adapter mode) and a bare `RemoteRuntime`'s
# `owners_path` store (single-adapter mode, T1007). Before T1038 each `flush()`
# published its own in-memory map, so the instance that wrote last erased the
# other's rows — silently, and a lost `owner_code_id` takes a guest's own
# session away with no signal.
# ---------------------------------------------------------------------------
def _on_disk(path: Any) -> dict[str, dict]:
    return json.loads(path.read_text(encoding="utf-8"))["sessions"]


def test_two_writers_over_one_file_keep_each_others_rows(tmp_path: Any) -> None:
    """The exact shape T1007 warned about in a comment, now a tested property."""
    path = tmp_path / "agent_sessions.json"
    router_cache = SessionMetaCache(path)  # multi-adapter mode
    runtime_store = SessionMetaCache(path)  # single-adapter mode, `owners_path`

    router_cache.set_pin("ses_pinned", pinned_at="2026-12-14T00:00:00.000Z")
    runtime_store.set_owner("ses_guest", "code-A", since="2026-12-14T00:00:05.000Z")

    stored = _on_disk(path)
    assert "ses_pinned" in stored, "the router's pin must survive the owner write"
    assert "ses_guest" in stored, "the guest's owner must survive the router's write"
    # T1040's birth stamp is part of the row, not collateral damage of a merge.
    assert stored["ses_guest"]["owner_since"] == "2026-12-14T00:00:05.000Z"

    # A *second* write from the first instance must also land: a "nothing new to
    # flush" check based on our own last payload would skip it (the other writer
    # changed the file underneath us).
    router_cache.set_pin("ses_pinned", pinned_at="2026-12-14T00:00:09.000Z")
    stored = _on_disk(path)
    assert stored["ses_pinned"]["pinned_at"] == "2026-12-14T00:00:09.000Z"
    assert "ses_guest" in stored, "the re-pin must not erase the guest's owner"


def test_a_stale_reader_does_not_resurrect_a_row_another_writer_deleted(tmp_path: Any) -> None:
    """Merging is only safe because a delete is journaled, not inferred.

    A naive "re-read and union" would bring back every row this instance still
    has in memory — which is the same lost-update bug with the sign flipped (a
    deleted guest record would come back).
    """
    path = tmp_path / "agent_sessions.json"
    router_cache = SessionMetaCache(path)
    runtime_store = SessionMetaCache(path)

    router_cache.set_owner("ses_gone", "code-A", since="2026-12-14T00:00:05.000Z")
    assert "ses_gone" in _on_disk(path)

    runtime_store.drop("ses_gone")  # the T1040 cleanup path: the id was recycled
    assert "ses_gone" not in _on_disk(path)

    # The router's cache still holds the row in memory; its next write must not
    # put it back on disk.
    router_cache.set_pin("ses_other", pinned_at="2026-12-14T00:00:09.000Z")
    stored = _on_disk(path)
    assert "ses_gone" not in stored, "a deleted owner row must stay deleted"
    assert "ses_other" in stored


def test_a_merge_that_would_drop_an_untouched_row_is_refused(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The comment "same file, two writers, lost updates" is now a raise.

    A whole-file write from a stale snapshot drops rows it never deleted. The
    tripwire in `_merge` makes that class of regression a `RuntimeError` instead
    of a guest quietly losing their session; here the eviction helper "loses" a
    row without reporting it, which is what such a bug looks like from inside.
    """
    from nini_adapter import session_cache

    path = tmp_path / "agent_sessions.json"
    SessionMetaCache(path).set_owner("ses_guest", "code-A", since="2026-12-14T00:00:05.000Z")
    cache = SessionMetaCache(path)

    def _losing_drop(rows: dict, limit: int) -> set[str]:
        rows.pop("ses_guest", None)  # drops an on-disk row it did not delete
        return set()

    monkeypatch.setattr(session_cache, "_drop_evictable", _losing_drop)
    with pytest.raises(RuntimeError, match="T1038"):
        cache.set_pin("ses_new", pinned_at="2026-12-14T00:00:09.000Z")


# ---------------------------------------------------------------------------
# 13. T1086: a writer in *another process* is unsupported, so it is never silent
#
# `_path_lock` is a `threading.Lock`, so the T1038 merge only holds inside one
# process. One `NINI_HOME` served by two daemons is a configuration error
# (`docs/ARCHITECTURE.md`: one workspace = one home, `nini.db` belongs to one
# service) — but a configuration error must be **findable**: the failure mode
# without a signal is a guest quietly losing their own session, and nothing in
# the log to start from. These tests use real processes, because "one process"
# is exactly what the in-memory tests cannot say anything about.
# ---------------------------------------------------------------------------
_CHILD_WRITER = """
import sys, time
from nini_adapter.session_cache import SessionMetaCache

cache = SessionMetaCache(sys.argv[1])
cache.set_pin(sys.argv[2], pinned_at="2026-12-14T00:00:00Z")
print("ready", flush=True)
time.sleep(60)
"""


def _spawn_foreign_writer(path: Any, session_id: str) -> subprocess.Popen:
    """A real second process holding a cache over *path* (it blocks until killed)."""
    child = subprocess.Popen(
        [sys.executable, "-c", _CHILD_WRITER, str(path), session_id],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert child.stdout is not None
    line = child.stdout.readline().strip()  # "ready": claimed, wrote, still alive
    assert line == "ready", f"the child never claimed the file: {line!r}"
    return child


def _stop(child: subprocess.Popen) -> None:
    if child.poll() is None:
        child.kill()
    child.wait(timeout=10)


def _foreign_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [
        record
        for record in caplog.records
        if getattr(record, "event", None) == session_cache.FOREIGN_WRITER_EVENT
    ]


def _claim_payload(path: Any) -> dict:
    return json.loads(session_cache.claim_path(path).read_text(encoding="utf-8"))


def test_a_second_live_process_is_reported_not_silent(
    tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    """The deliverable: two live writers ⇒ a WARNING that names the other one.

    The row loss itself is T1038's read→replace window, and T1086 does not pretend
    to prevent it (that would be `flock` on the write path). What it refuses is the
    *silence*: before, this exact arrangement produced zero log lines at any level.
    """
    path = tmp_path / "agent_sessions.json"
    caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")
    child = _spawn_foreign_writer(path, "ses_theirs")
    try:
        cache = SessionMetaCache(path)  # the second daemon, pointed at the same home
        cache.set_pin("ses_ours", pinned_at="2026-12-14T00:00:09Z")
    finally:
        _stop(child)

    reported = _foreign_records(caplog)
    assert reported, "a second live writer must be observable, not silent"
    assert reported[0].levelno == logging.WARNING, "log.debug on a cache would be unwritten"
    assert reported[0].pid == child.pid, "the warning must name the other process"
    assert reported[0].host == socket.gethostname()
    assert "another live process is writing" in reported[0].getMessage()

    stored = _on_disk(path)
    assert "ses_theirs" in stored, "the other process's row was on disk all along"
    assert "ses_ours" in stored


def test_a_crashed_claimants_claim_does_not_keep_the_next_writer_out(
    tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    """Stale claim: SIGKILL runs no cleanup, so the claim file outlives its pid.

    The next writer must not be refused, must not warn about a process that is
    gone, and must own the claim afterwards (proof it can always take it back).
    """
    path = tmp_path / "agent_sessions.json"
    claim = session_cache.claim_path(path)
    child = _spawn_foreign_writer(path, "ses_theirs")
    try:
        assert claim.is_file(), "a live cache must leave its claim on disk"
        os.kill(child.pid, signal.SIGKILL)  # no finally, no atexit: a real crash
    finally:
        _stop(child)

    caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")
    cache = SessionMetaCache(path)
    cache.set_pin("ses_ours", pinned_at="2026-12-14T00:00:09Z")

    assert _foreign_records(caplog) == [], "a dead pid is not a second writer"
    assert _claim_payload(path)["pid"] == os.getpid(), "the claim must be takeable again"
    stored = _on_disk(path)
    assert "ses_theirs" in stored, "the crashed writer's committed row is not collateral"
    assert "ses_ours" in stored
    # A breadcrumb for the incident log: whose rows were those?
    assert any(
        "taking over the writer claim left by pid" in record.getMessage()
        and str(child.pid) in record.getMessage()
        for record in caplog.records
    ), "the dead claimant's pid should survive in the log"


def test_two_caches_in_one_daemon_do_not_report_each_other(
    tmp_path: Any, caplog: pytest.LogCaptureFixture
) -> None:
    """The supported topology (T1038) must stay quiet — a false alarm is a bug.

    Router cache + `RemoteRuntime(owners_path=…)` store are two instances over one
    file *in one process*: they share one claim, so neither may cry "foreign".
    """
    path = tmp_path / "agent_sessions.json"
    caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")
    router_cache = SessionMetaCache(path)
    runtime_store = SessionMetaCache(path)
    router_cache.set_pin("ses_pinned", pinned_at="2026-12-14T00:00:00Z")
    runtime_store.set_owner("ses_guest", "code-A", since="2026-12-14T00:00:05Z")

    assert _foreign_records(caplog) == []
    assert _claim_payload(path)["pid"] == os.getpid()
    assert sorted(p.name for p in tmp_path.iterdir()) == [
        "agent_sessions.json",
        "agent_sessions.json.lock",
    ], "one claim file, next to the data file, and no temp file left behind"


def test_the_claim_names_the_process_and_the_host(tmp_path: Any) -> None:
    """The claim's content is what makes the warning actionable by a human."""
    path = tmp_path / "agent_sessions.json"
    SessionMetaCache(path)  # claiming at construction: the earliest stale-read window

    claim = session_cache.claim_path(path)
    payload = _claim_payload(path)
    assert payload["version"] == session_cache.CLAIM_VERSION
    assert payload["pid"] == os.getpid()
    assert payload["host"] == socket.gethostname()
    assert payload["file"] == "agent_sessions.json"
    claimed_at = datetime.fromisoformat(payload["claimed_at"])
    assert claimed_at.tzinfo is not None, "an unzoned instant is unreadable next to a pid"
    assert claim.stat().st_mode & 0o777 == 0o600


def test_the_claim_is_released_when_the_last_cache_goes_away(tmp_path: Any) -> None:
    """One claim per file *per process*, not one leaked descriptor per cache."""
    path = tmp_path / "agent_sessions.json"
    key = os.path.abspath(str(path))
    first = SessionMetaCache(path)
    second = SessionMetaCache(path)
    assert session_cache._CLAIMS[key].users == 2
    del first
    gc.collect()
    assert session_cache._CLAIMS[key].users == 1, "a collected cache must not hold the file"
    del second
    gc.collect()
    assert key not in session_cache._CLAIMS, "closing the last descriptor releases the flock"


def test_a_write_uses_its_own_temp_file(tmp_path: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    """A shared `agent_sessions.json.tmp` let one process publish another's bytes.

    Two live writers truncating one temp file is a clobber that no merge can undo:
    the publisher may `os.replace` a payload it did not write, and the other loses
    its row to an `ENOENT` that reads like a disk fault.
    """
    path = tmp_path / "agent_sessions.json"
    cache = SessionMetaCache(path)
    replaced: list[str] = []
    real_replace = os.replace

    def _record(source: Any, target: Any) -> None:
        replaced.append(Path(source).name)
        real_replace(source, target)

    monkeypatch.setattr(session_cache.os, "replace", _record)
    cache.set_pin("ses_a", pinned_at="2026-12-14T00:00:00Z")

    assert replaced == [f".agent_sessions.json.{os.getpid()}.tmp"]
    assert not (tmp_path / "agent_sessions.json.tmp").exists()


def _write_claim(path: Any, *, pid: int, age_seconds: float) -> None:
    claimed_at = datetime.now(UTC) - timedelta(seconds=age_seconds)
    session_cache.claim_path(path).write_text(
        json.dumps(
            {
                "version": session_cache.CLAIM_VERSION,
                "pid": pid,
                "host": socket.gethostname(),
                "claimed_at": claimed_at.isoformat(timespec="seconds"),
                "file": path.name,
            }
        ),
        encoding="utf-8",
    )


def test_without_flock_a_recent_claim_still_speaks(
    tmp_path: Any, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No `fcntl` (Windows): liveness is unprovable, so a recent claim is reported.

    Fail-open by design — the claim only warns, never refuses — and it still needs
    a budget, or one crash would be reported for the rest of the day.
    """
    path = tmp_path / "agent_sessions.json"
    monkeypatch.setattr(session_cache, "fcntl", None)
    _write_claim(path, pid=999_999, age_seconds=5)
    caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")

    cache = SessionMetaCache(path)  # takes the claim over — and says why it is odd
    cache.set_pin("ses_ours", pinned_at="2026-12-14T00:00:00Z")

    reported = _foreign_records(caplog)
    assert reported, "where liveness cannot be proven, a recent claim must still be seen"
    assert reported[0].pid == 999_999
    assert _claim_payload(path)["pid"] == os.getpid()
    assert "ses_ours" in _on_disk(path)


def test_without_flock_an_old_claim_is_not_reported(
    tmp_path: Any, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The budget's other side: a crash from long ago must not page anyone."""
    path = tmp_path / "agent_sessions.json"
    monkeypatch.setattr(session_cache, "fcntl", None)
    _write_claim(path, pid=999_999, age_seconds=session_cache.CLAIM_STALE_AFTER * 2)
    caplog.set_level(logging.DEBUG, logger="nini_adapter.session_cache")

    SessionMetaCache(path).set_pin("ses_ours", pinned_at="2026-12-14T00:00:00Z")

    assert _foreign_records(caplog) == []
    assert "ses_ours" in _on_disk(path)
