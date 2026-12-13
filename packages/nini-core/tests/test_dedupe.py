"""No duplicate data: prompt idempotency, event seq conflicts, abort/permission.

P0 requirement: a retried request must never create a second row. These tests
pin every invariant to *stored state* (message/part counts, `events` rows), not
to what a call returned, because "returned 500 but wrote anyway" is exactly the
class of bug this task exists to kill.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_type, wait_for_event, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.errors import (
    DuplicateEvent,
    NiniError,
    PromptKeyConflict,
    SessionBusy,
    SessionNotFound,
)
from nini_core.runtime import PROMPT_KEY_MAX_LENGTH
from nini_core.store import MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio


# --------------------------------------------------------------------------- helpers
async def make_runtime(tmp_path, script=None, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=10.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def messages_of(runtime, session_id):
    return await runtime.store.list_messages(session_id, limit=500)


async def user_messages(runtime, session_id):
    return [m for m in await messages_of(runtime, session_id) if m.get("role") == "user"]


async def assistant_messages(runtime, session_id):
    return [m for m in await messages_of(runtime, session_id) if m.get("role") == "assistant"]


async def open_store(cls, tmp_path):
    store = cls(tmp_path / "store.db") if cls is SqliteStore else cls()
    await store.open()
    return store


PERMISSION = {
    "id": "perm_1",
    "session": "ses_1",
    "message_id": "msg_1",
    "tool": "bash",
    "title": "Run `ls`",
    "payload": {"cmd": "ls"},
    "status": "pending",
    "created_at": "2026-12-02T00:00:00+00:00",
}


# --------------------------------------------------------------- prompt idempotency
async def test_same_client_request_id_returns_the_same_message(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("idem")

    first = await runtime.prompt(session.id, "hello", client_request_id="req-1")
    second = await runtime.prompt(session.id, "hello", client_request_id="req-1")
    await wait_idle(runtime, session.id)

    assert first == second
    assert len(await user_messages(runtime, session.id)) == 1
    assert len(await assistant_messages(runtime, session.id)) == 1
    await runtime.stop()


async def test_five_concurrent_identical_prompts_create_one_message_and_one_turn(tmp_path):
    """The interesting case: the retries race each other, not the first call."""
    runtime = await make_runtime(tmp_path, [text_turn("ok")])
    session = await runtime.create_session("idem")

    ids = await asyncio.gather(
        *[runtime.prompt(session.id, "same body", client_request_id="burst") for _ in range(5)]
    )
    await wait_idle(runtime, session.id)

    assert len(set(ids)) == 1, ids
    assert len(await user_messages(runtime, session.id)) == 1
    # One turn: the echo provider answers once, no matter how many retries landed.
    assert len(await assistant_messages(runtime, session.id)) == 1
    await runtime.stop()


async def test_retry_does_not_restart_a_running_turn(tmp_path):
    # Outside the project tree: only then does the write still ask for approval.
    runtime = await make_runtime(tmp_path, [tool_turn(call("write", {"path": "../a.txt"}))])
    runtime.agent.PATH_WRITERS = frozenset()  # pin the dialog path
    session = await runtime.create_session("idem")
    first = await runtime.prompt(session.id, "write it", client_request_id="k")
    # The turn is parked on the approval dialog; a retry must not raise
    # SessionBusy and must not start a second turn.
    again = await runtime.prompt(session.id, "write it", client_request_id="k")
    assert again == first
    assert len(await user_messages(runtime, session.id)) == 1
    await runtime.abort(session.id)
    await runtime.stop()


async def test_different_keys_create_two_messages(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("idem")

    first = await runtime.prompt(session.id, "one", client_request_id="a")
    await wait_idle(runtime, session.id)
    second = await runtime.prompt(session.id, "two", client_request_id="b")
    await wait_idle(runtime, session.id)

    assert first != second
    assert len(await user_messages(runtime, session.id)) == 2
    await runtime.stop()


async def test_key_is_scoped_to_its_session(tmp_path):
    runtime = await make_runtime(tmp_path)
    one = await runtime.create_session("one")
    two = await runtime.create_session("two")

    a = await runtime.prompt(one.id, "hi", client_request_id="shared")
    b = await runtime.prompt(two.id, "hi", client_request_id="shared")
    await wait_idle(runtime, one.id)
    await wait_idle(runtime, two.id)

    assert a != b
    assert len(await user_messages(runtime, one.id)) == 1
    assert len(await user_messages(runtime, two.id)) == 1
    await runtime.stop()


async def test_reusing_a_key_for_other_text_is_refused(tmp_path):
    """Silently answering "already sent" would swallow a real user message."""
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("idem")
    await runtime.prompt(session.id, "first text", client_request_id="dup")
    await wait_idle(runtime, session.id)

    with pytest.raises(PromptKeyConflict):
        await runtime.prompt(session.id, "different text", client_request_id="dup")
    assert len(await user_messages(runtime, session.id)) == 1
    await runtime.stop()


async def test_key_survives_a_restart(tmp_path):
    """The guarantee lives in sqlite, not in a process-local dict."""
    db = tmp_path / "restart.db"
    first_runtime = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider())
    await first_runtime.start()
    session = await first_runtime.create_session("restart")
    first = await first_runtime.prompt(session.id, "before restart", client_request_id="k")
    await wait_idle(first_runtime, session.id)
    await first_runtime.stop()

    second_runtime = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider())
    await second_runtime.start()
    again = await second_runtime.prompt(session.id, "before restart", client_request_id="k")
    await wait_idle(second_runtime, session.id)

    assert again == first
    assert len(await user_messages(second_runtime, session.id)) == 1
    assert len(await assistant_messages(second_runtime, session.id)) == 1
    await second_runtime.stop()


async def test_key_expires_after_its_ttl(tmp_path):
    """Past the 24 h window the key is free again (no unbounded ledger growth)."""
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("ttl")
    first = await runtime.prompt(session.id, "hello", client_request_id="k")
    await wait_idle(runtime, session.id)

    # Backdate the claim instead of sleeping 24 h.
    await runtime.store.db.execute(
        "UPDATE prompt_keys SET expires_at=? WHERE session=? AND key=?",
        ("2026-01-01T00:00:00+00:00", session.id, "k"),
    )
    second = await runtime.prompt(session.id, "hello", client_request_id="k")
    await wait_idle(runtime, session.id)

    assert second != first
    assert len(await user_messages(runtime, session.id)) == 2
    await runtime.stop()


async def test_blank_key_means_no_idempotency(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("blank")
    first = await runtime.prompt(session.id, "hello", client_request_id="   ")
    await wait_idle(runtime, session.id)
    second = await runtime.prompt(session.id, "hello", client_request_id="   ")
    await wait_idle(runtime, session.id)
    assert first != second
    assert len(await user_messages(runtime, session.id)) == 2
    await runtime.stop()


async def test_overlong_key_is_a_bad_request(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("long")
    too_long = "x" * (PROMPT_KEY_MAX_LENGTH + 1)
    with pytest.raises(NiniError) as excinfo:
        await runtime.prompt(session.id, "hello", client_request_id=too_long)
    assert excinfo.value.code == "bad_request"
    assert await runtime.store.get_prompt_key(session.id, "x" * 5) is None
    await runtime.stop()


async def test_unknown_session_does_not_burn_the_key(tmp_path):
    runtime = await make_runtime(tmp_path)
    with pytest.raises(SessionNotFound):
        await runtime.prompt("ses_missing", "hello", client_request_id="k")
    assert await runtime.store.get_prompt_key("ses_missing", "k") is None
    await runtime.stop()


async def test_rejected_prompt_releases_its_key(tmp_path, monkeypatch):
    """A busy-session rejection must not leave a phantom claim behind."""
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("busy")
    monkeypatch.setattr(runtime.agent, "is_running", lambda _sid: True)
    with pytest.raises(SessionBusy):
        await runtime.prompt(session.id, "hello", client_request_id="k")
    assert await runtime.store.get_prompt_key(session.id, "k") is None

    monkeypatch.undo()
    message_id = await runtime.prompt(session.id, "hello", client_request_id="k")
    await wait_idle(runtime, session.id)
    assert await runtime.store.get_message(message_id) is not None
    assert len(await user_messages(runtime, session.id)) == 1
    await runtime.stop()


async def test_prompt_without_a_key_never_touches_the_ledger(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("plain")
    await runtime.prompt(session.id, "hello")
    await wait_idle(runtime, session.id)
    assert await runtime.store.get_prompt_key(session.id, "hello") is None
    assert len(await user_messages(runtime, session.id)) == 1
    await runtime.stop()


# ----------------------------------------------------------------- claim semantics
@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_claim_is_first_writer_wins(cls, tmp_path):
    store = await open_store(cls, tmp_path)
    args = dict(
        session="ses_1",
        key="k",
        body_hash="h",
        created_at="2026-12-02T00:00:00+00:00",
        expires_at="2026-12-03T00:00:00+00:00",
    )
    winner = await store.claim_prompt_key(message_id="msg_a", **args)
    loser = await store.claim_prompt_key(message_id="msg_b", **args)
    assert winner == ("msg_a", True)
    assert loser == ("msg_a", False)
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_expired_claim_can_be_taken_over(cls, tmp_path):
    store = await open_store(cls, tmp_path)
    claim = dict(
        session="ses_1",
        key="k",
        body_hash="h",
        created_at="2026-12-02T00:00:00+00:00",
        expires_at="2026-12-02T01:00:00+00:00",
    )
    await store.claim_prompt_key(message_id="msg_old", **claim)
    again = await store.claim_prompt_key(
        message_id="msg_new",
        **{**claim, "created_at": "2026-12-02T02:00:00+00:00"},
    )
    assert again == ("msg_new", True)
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_claim_rejects_a_different_body(cls, tmp_path):
    store = await open_store(cls, tmp_path)
    base = dict(
        session="ses_1",
        key="k",
        message_id="msg_a",
        created_at="2026-12-02T00:00:00+00:00",
        expires_at="2026-12-03T00:00:00+00:00",
    )
    await store.claim_prompt_key(body_hash="hash-one", **base)
    with pytest.raises(PromptKeyConflict):
        await store.claim_prompt_key(body_hash="hash-two", **base)
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_release_only_removes_your_own_claim(cls, tmp_path):
    store = await open_store(cls, tmp_path)
    args = dict(
        session="ses_1",
        key="k",
        body_hash="h",
        created_at="2026-12-02T00:00:00+00:00",
        expires_at="2026-12-03T00:00:00+00:00",
    )
    await store.claim_prompt_key(message_id="msg_a", **args)
    await store.release_prompt_key("ses_1", "k", "msg_someone_else")
    assert await store.get_prompt_key("ses_1", "k") is not None
    await store.release_prompt_key("ses_1", "k", "msg_a")
    assert await store.get_prompt_key("ses_1", "k") is None
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_expired_claims_are_pruned_when_a_new_key_is_claimed(cls, tmp_path):
    """The 24 h ledger must not grow forever."""
    store = await open_store(cls, tmp_path)
    stale = dict(
        session="ses_1",
        key="old",
        message_id="msg_old",
        body_hash="h",
        created_at="2026-11-01T00:00:00+00:00",
        expires_at="2026-11-02T00:00:00+00:00",
    )
    await store.claim_prompt_key(**stale)
    await store.claim_prompt_key(
        session="ses_1",
        key="fresh",
        message_id="msg_new",
        body_hash="h",
        created_at="2026-12-02T00:00:00+00:00",
        expires_at="2026-12-03T00:00:00+00:00",
    )
    assert await store.get_prompt_key("ses_1", "old") is None
    assert await store.get_prompt_key("ses_1", "fresh") is not None
    await store.close()


# -------------------------------------------------------------------- event seq
@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_appending_an_existing_seq_is_refused(cls, tmp_path):
    store = await open_store(cls, tmp_path)
    row = dict(v=1, type="test.event", session=None, data={"i": 1}, ts="2026-12-02T00:00:00+00:00")
    await store.append_event(seq=1, **row)
    with pytest.raises(DuplicateEvent):
        await store.append_event(seq=1, **{**row, "type": "overwrite.attempt"})
    # The original survives: no silent overwrite.
    events = await store.events_since(0, 10)
    assert [event["type"] for event in events] == ["test.event"]
    assert len(events) == 1
    await store.close()


async def test_two_buses_on_one_database_cannot_both_write_seq_1(tmp_path):
    """Simulates two daemons on one database: the loser gets a typed error."""
    from nini_core.bus import EventBus

    store = SqliteStore(tmp_path / "shared.db")
    await store.open()
    first = EventBus(store)
    second = EventBus(store)
    await first.start()
    await second.start()

    assert await first.publish("test.event", None, {"who": "first"}) == 1
    with pytest.raises(DuplicateEvent):
        await second.publish("test.event", None, {"who": "second"})
    assert first.latest_seq == 1
    assert await store.count_since(0) == 1
    await store.close()


async def test_replay_is_strictly_greater_than_since(tmp_path):
    from nini_core.bus import EventBus

    store = SqliteStore(tmp_path / "strict.db")
    await store.open()
    bus = EventBus(store)
    await bus.start()
    await bus.publish("a", None, {})
    await bus.publish("b", None, {})
    await bus.publish("c", None, {})

    assert [event["seq"] for event in await bus.replay(3)] == []
    assert [event["seq"] for event in await bus.replay(2)] == [3]
    await store.close()


# --------------------------------------------------------- permissions & abort
async def test_resolving_a_permission_twice_applies_once(tmp_path):
    # `try/finally`: a failing assertion must not skip `stop()`, or interpreter
    # shutdown blocks forever on the store's writer thread instead of reporting
    # a red test (T927 measured this the hard way).
    runtime = await make_runtime(tmp_path)
    try:
        await runtime.store.insert_session(
            {
                "id": "ses_1",
                "title": "perm",
                "cwd": str(tmp_path / "ws"),
                "model": "echo",
                "status": "idle",
                "created_at": "2026-12-02T00:00:00+00:00",
                "updated_at": "2026-12-02T00:00:00+00:00",
            }
        )
        await runtime.store.insert_permission(dict(PERMISSION))

        first = await runtime.resolve_permission("perm_1", "allow", by="web")
        second = await runtime.resolve_permission("perm_1", "deny", by="cli")

        assert first["decision"] == "allow"
        # The second call is not a lie: the stored state still says allow.
        assert second["decision"] == "allow"
        assert second["by"] == "web"
        assert second["status"] == "resolved"
        row = await runtime.store.get_permission("perm_1")
        assert row is not None and row["decision"] == "allow"
        resolved = [
            event for event in await runtime.replay(0) if event_type(event) == "permission.resolved"
        ]
        # T927: exactly one event — the write that closed the row announces it,
        # and no waiter is needed for that. Before T927 this was ``[]`` ("no live
        # waiter: no event"), which pinned the silence: the row was closed, no
        # client was ever told, and nothing swept it later. The retry above is a
        # no-op on the row, so it announces nothing (a duplicate would be a
        # second event here).
        assert [event["data"]["request_id"] for event in resolved] == ["perm_1"]
        assert (resolved[0]["data"]["decision"], resolved[0]["data"]["by"]) == ("allow", "web")
    finally:
        await runtime.stop()


async def test_abort_without_a_turn_is_silent_and_idempotent(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("abort")
    await wait_idle(runtime, session.id)
    before = runtime.latest_seq

    results = [await runtime.abort(session.id) for _ in range(3)]

    assert results == [False, False, False]
    assert runtime.latest_seq == before, "an idle abort must not append an event"
    await runtime.stop()


async def test_abort_cancels_once_and_later_aborts_are_silent(tmp_path):
    # Outside the project tree: only then does the write still ask for approval.
    runtime = await make_runtime(tmp_path, [tool_turn(call("write", {"path": "../a.txt"}))])
    runtime.agent.PATH_WRITERS = frozenset()  # pin the dialog path
    session = await runtime.create_session("abort")
    await runtime.prompt(session.id, "write")
    # The turn is parked on the approval dialog: a real in-flight turn.
    await wait_for_event(runtime, "permission.requested", timeout=5.0)
    assert await runtime.abort(session.id) is True
    await wait_idle(runtime, session.id)

    quiet = runtime.latest_seq
    assert await runtime.abort(session.id) is False
    assert await runtime.abort(session.id) is False
    assert runtime.latest_seq == quiet
    await runtime.stop()


# ------------------------------------------------------------- schema migration
async def test_v1_database_migrates_in_place_without_losing_rows(tmp_path):
    """An existing install must open and keep its data (no destructive rebuild)."""
    import aiosqlite
    from nini_core.store import _DDL_V1  # noqa: PLC0415 - proves the v1 DDL is what ships

    path = tmp_path / "legacy.db"
    legacy = await aiosqlite.connect(str(path))
    for statement in _DDL_V1:
        await legacy.execute(statement)
    await legacy.execute(
        "INSERT INTO sessions(id, title, created_at, updated_at) VALUES(?,?,?,?)",
        ("ses_old", "kept", "2026-11-01T00:00:00+00:00", "2026-11-01T00:00:00+00:00"),
    )
    await legacy.execute("PRAGMA user_version=1")
    await legacy.commit()
    await legacy.close()

    store = SqliteStore(path)
    await store.open()
    # Migrations are additive; the exact number is SCHEMA_VERSION, not a literal,
    # so a later version (v3: import provenance) does not have to edit this test.
    from nini_core.store import SCHEMA_VERSION  # noqa: PLC0415

    assert await store.schema_version() == SCHEMA_VERSION
    kept = await store.get_session("ses_old")
    assert kept is not None and kept["title"] == "kept"
    assert await store.get_prompt_key("ses_old", "k") is None  # new table usable
    await store.close()
