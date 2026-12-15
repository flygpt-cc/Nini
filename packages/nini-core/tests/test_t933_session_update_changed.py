"""T933: session mutators announce only the write that actually changed the row.

Four runtime mutators (``set_session_model`` / ``rename_session`` /
``update_session`` / ``bind_session_agent``) and ``Agent._set_status`` used to
decide "did anything change?" with a **local compare** of a row read *before*
the write. Two writers that both read the same old row therefore both saw
"changed" and both published ``session.updated`` — a same-direction duplicate.

The store now answers with the ``rowcount`` of a conditional UPDATE
(``update_session -> bool changed``), exactly like ``pin_session`` already did.
``updated_at`` is excluded from the condition so writing the same status twice
is a real no-op (no row change, no event).

Each concurrency test gates ``store.update_session`` until both callers have
already read the old row — that makes the race deterministic, not lucky.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from core_helpers import event_type
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime
from nini_core.store import MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio


def _providers_home(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    (home / "providers.json").write_text(
        json.dumps(
            {
                "default": "testp/m1",
                "providers": {
                    "testp": {
                        "base_url": "http://testp.test/v1",
                        "api_key": "k",
                        "models": [{"id": "m1"}, {"id": "m2"}],
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("NINI_HOME", str(home))


async def _make_runtime(kind: str, tmp_path, monkeypatch):
    _providers_home(tmp_path, monkeypatch)
    (tmp_path / "ws").mkdir(exist_ok=True)
    if kind == "sqlite":
        runtime = SqliteRuntime(
            tmp_path / "nini.db",
            workspace=tmp_path / "ws",
            provider=EchoProvider([]),
        )
    else:
        runtime = MemoryRuntime(workspace=tmp_path / "ws", script=[])
    # Routing only needs an instance, never a network call: reuse the fake one.
    runtime._provider_factory = lambda entry, model_id: runtime.provider
    await runtime.start()
    return runtime


async def _session_updates(runtime, session_id: str) -> list:
    return [
        event
        for event in await runtime.replay(0)
        if event_type(event) == "session.updated" and (event.get("session") == session_id)
    ]


async def _gate_update_session(runtime):
    """Let both callers finish their pre-read before either write runs."""
    real = runtime.store.update_session
    arrived = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def gated(session_id: str, **fields):
        nonlocal calls
        calls += 1
        if calls == 2:
            arrived.set()
        await release.wait()
        return await real(session_id, **fields)

    runtime.store.update_session = gated
    return arrived, release


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_update_session_returns_whether_the_row_changed(kind, tmp_path):
    store = SqliteStore(tmp_path / "s.db") if kind == "sqlite" else MemoryStore()
    await store.open()
    try:
        stamp = "2026-05-01T09:00:00+00:00"
        await store.insert_session(
            {
                "id": "ses_1",
                "title": "demo",
                "cwd": "/tmp/ws",
                "model": "echo",
                "status": "idle",
                "created_at": stamp,
                "updated_at": stamp,
            }
        )
        assert await store.update_session("ses_1", title="demo") is False
        assert await store.update_session("ses_1", title="renamed") is True
        assert await store.update_session("ses_1", title="renamed") is False
        # Same status with a fresh updated_at is still a no-op: nothing stored,
        # nothing changed (the timestamp is excluded from the change test).
        assert (
            await store.update_session(
                "ses_1", status="idle", updated_at="2026-05-01T10:00:00+00:00"
            )
            is False
        )
        row = await store.get_session("ses_1")
        assert row is not None
        assert row["updated_at"] == stamp
        assert await store.update_session("ses_1", status="running") is True
        # `updated_at` alone is still applied (history ordering relies on it).
        assert await store.update_session("ses_1", updated_at="2026-05-01T11:00:00+00:00") is True
        assert (await store.get_session("ses_1"))["updated_at"] == "2026-05-01T11:00:00+00:00"
        assert await store.update_session("ses_missing", title="x") is False
    finally:
        await store.close()


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_concurrent_rename_to_same_title_emits_one_event(kind, tmp_path, monkeypatch):
    runtime = await _make_runtime(kind, tmp_path, monkeypatch)
    try:
        session = await runtime.create_session("demo")
        arrived, release = await _gate_update_session(runtime)
        first = asyncio.create_task(runtime.rename_session(session.id, "same"))
        second = asyncio.create_task(runtime.rename_session(session.id, "same"))
        await asyncio.wait_for(arrived.wait(), timeout=5.0)
        release.set()
        await asyncio.gather(first, second)
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 1, f"{len(updates)} session.updated for one rename"
    finally:
        await runtime.stop()


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_concurrent_set_model_to_same_ref_emits_one_event(kind, tmp_path, monkeypatch):
    runtime = await _make_runtime(kind, tmp_path, monkeypatch)
    try:
        session = await runtime.create_session("demo")
        arrived, release = await _gate_update_session(runtime)
        first = asyncio.create_task(runtime.set_session_model(session.id, "testp/m1"))
        second = asyncio.create_task(runtime.set_session_model(session.id, "testp/m1"))
        await asyncio.wait_for(arrived.wait(), timeout=5.0)
        release.set()
        await asyncio.gather(first, second)
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 1, f"{len(updates)} session.updated for one model switch"
    finally:
        await runtime.stop()


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_concurrent_patch_same_title_emits_one_event(kind, tmp_path, monkeypatch):
    runtime = await _make_runtime(kind, tmp_path, monkeypatch)
    try:
        session = await runtime.create_session("demo")
        arrived, release = await _gate_update_session(runtime)
        first = asyncio.create_task(runtime.update_session(session.id, title="same"))
        second = asyncio.create_task(runtime.update_session(session.id, title="same"))
        await asyncio.wait_for(arrived.wait(), timeout=5.0)
        release.set()
        await asyncio.gather(first, second)
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 1, f"{len(updates)} session.updated for one patch"
    finally:
        await runtime.stop()


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_concurrent_bind_same_agent_emits_one_event(kind, tmp_path, monkeypatch):
    runtime = await _make_runtime(kind, tmp_path, monkeypatch)
    try:
        session = await runtime.create_session("demo")
        arrived, release = await _gate_update_session(runtime)
        first = asyncio.create_task(
            runtime.bind_session_agent(session.id, "alpha", model="testp/m1")
        )
        second = asyncio.create_task(
            runtime.bind_session_agent(session.id, "alpha", model="testp/m1")
        )
        await asyncio.wait_for(arrived.wait(), timeout=5.0)
        release.set()
        await asyncio.gather(first, second)
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 1, f"{len(updates)} session.updated for one bind"
    finally:
        await runtime.stop()


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_writing_the_same_status_twice_emits_one_event(kind, tmp_path, monkeypatch):
    runtime = await _make_runtime(kind, tmp_path, monkeypatch)
    try:
        session = await runtime.create_session("demo")
        await runtime.agent._set_status(session.id, "running")
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 1
        assert updates[0].data["session"]["status"] == "running"

        # The second `running` is the duplicate T925 spotted: same row state,
        # fresh updated_at. It must not emit a second session.updated.
        await runtime.agent._set_status(session.id, "running")
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 1, f"{len(updates)} session.updated for idle->running twice"

        await runtime.agent._set_status(session.id, "idle")
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 2
        await runtime.agent._set_status(session.id, "idle")
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 2, f"{len(updates)} session.updated for running->idle twice"
    finally:
        await runtime.stop()


async def test_sequential_same_value_writes_emit_nothing_extra(tmp_path, monkeypatch):
    runtime = await _make_runtime("sqlite", tmp_path, monkeypatch)
    try:
        session = await runtime.create_session("demo")
        await runtime.set_session_model(session.id, "testp/m1")
        await runtime.set_session_model(session.id, "testp/m1")
        await runtime.bind_session_agent(session.id, "alpha", model="testp/m1")
        await runtime.bind_session_agent(session.id, "alpha", model="testp/m1")
        updates = await _session_updates(runtime, session.id)
        assert len(updates) == 2
    finally:
        await runtime.stop()
