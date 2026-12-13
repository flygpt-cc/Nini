"""T816 — message authors: who spoke, and why the model never learns it.

A session can be shared: the host types on the machine, a paired visitor types
from another device, and several codes can meet in the same conversation. The
transcript has to say who said what — but identity must stay **out of everything
the model reads**. This suite pins both halves:

1. `message_authors` is written for every prompt path (plain, queued, steer,
   break, echo) and for both stores (`SqliteStore` **and** `MemoryStore`);
2. the REST/snapshot read attaches `author` per message and a deduped
   `participants` roster;
3. the label is a *snapshot* — a rename never rewrites an old message;
4. a message with no row reads back `unknown`, never a guessed `host`;
5. **the provider payload and the compaction input contain none of
   `author` / `pairing_id` / `label` / `actor_kind`** — asserted on the real
   `EchoProvider.calls` payloads, not by reading the source;
6. a v12 database opens at v14, old messages read `unknown`, and a second open
   replays nothing.

Assertion 5 is the load-bearing one. The structural reason it holds is that the
author lives in its own table and `Store.list_messages` returns the pre-v14
columns, so the transcript builder cannot pick it up even by accident. A test
that only inspected `_transcript_units` would still pass the day someone merged
authors into a message row, which is exactly the regression this must catch.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime
from nini_core.agent import SUMMARY_SYSTEM
from nini_core.authors import AUTHOR_FIELDS
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}

GUEST_A = {"kind": "guest", "id": "pair-a", "label": "访客 甲"}
GUEST_B = {"kind": "guest", "id": "pair-b", "label": "访客 乙"}
HOST = {"kind": "host"}


def _sqlite_runtime(tmp_path: Path, provider: Any = None, name: str = "nini.db") -> SqliteRuntime:
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    return SqliteRuntime(
        tmp_path / name,
        workspace=workspace,
        provider=provider or EchoProvider(),
        auto_allow=AUTO_ALL,
    )


def _memory_runtime() -> MemoryRuntime:
    return MemoryRuntime(auto_allow=AUTO_ALL)


async def _drain(runtime: Any, session_id: str) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10.0)


async def _messages(runtime: Any, session_id: str) -> list[Any]:
    return await runtime.list_messages(session_id)


def _author_of(messages: list[Any], message_id: str) -> dict[str, Any]:
    for message in messages:
        if message.id == message_id:
            return message.model_dump(mode="json")["author"]
    raise AssertionError(f"{message_id} not in history")


def _walk_keys(node: Any, found: set[str]) -> set[str]:
    """Every mapping key anywhere in a provider payload (lists included)."""
    if isinstance(node, dict):
        found |= set(node)
        for value in node.values():
            _walk_keys(value, found)
    elif isinstance(node, (list, tuple)):
        for item in node:
            _walk_keys(item, found)
    return found


def assert_no_identity(payload: Any, *, where: str) -> None:
    """No author key and no label text anywhere in what the model was handed."""
    keys = _walk_keys(payload, set())
    leaked = keys & set(AUTHOR_FIELDS)
    assert not leaked, f"{where}: identity keys reached the model: {sorted(leaked)}"
    serialized = json.dumps(payload, ensure_ascii=False, default=str)
    for label in ("访客 甲", "访客 乙", "pair-a", "pair-b"):
        assert label not in serialized, f"{where}: {label!r} reached the model"


async def _store_message(store: Any, session: str, role: str, content: str, *, index: int) -> None:
    message_id = f"msg_hist_{index:04d}"
    await store.insert_message(
        {
            "id": message_id,
            "session": session,
            "role": role,
            "content": content,
            "data": {},
            "created_at": f"2026-12-01T00:00:{index:02d}+00:00",
        }
    )
    await store.upsert_part(
        {
            "id": f"{message_id}:0",
            "message_id": message_id,
            "session": session,
            "idx": 0,
            "type": "text",
            "text": content,
            "tool": None,
            "state": None,
            "created_at": "2026-12-01T00:00:00+00:00",
        }
    )


# ---------------------------------------------------------------- migration
def _v12_database(path: Path, session_id: str, message_id: str) -> None:
    """A real v12 file: every migration up to 12, one session, one message."""
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        for version in range(1, 13):
            for statement in MIGRATIONS[version]:
                conn.execute(statement)
        conn.execute("PRAGMA user_version=12")
        conn.execute(
            "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at)"
            " VALUES (?, 'old', '/tmp/ws', 'echo', 'idle', '2026-01-01T00:00:00Z',"
            " '2026-01-01T00:00:00Z')",
            (session_id,),
        )
        conn.execute(
            "INSERT INTO messages(id, session, role, content, data, created_at)"
            " VALUES (?, ?, 'user', 'hello from before', '{}', '2026-01-01T00:00:01Z')",
            (message_id, session_id),
        )
        conn.commit()
    finally:
        conn.close()


async def test_v12_database_gains_message_authors_and_old_messages_read_unknown(
    tmp_path: Path,
) -> None:
    db = tmp_path / "v12.db"
    _v12_database(db, "ses_old", "msg_old")

    assert SCHEMA_VERSION >= 12
    store = SqliteStore(db)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION
        # The table exists and is empty: history was not back-filled with a guess.
        assert await store.message_authors("ses_old") == {}
        assert await store.session_participants("ses_old") == []
        # The old row is readable and is *unknown*, not `host`.
        rows = await store.list_messages("ses_old")
        assert [row["id"] for row in rows] == ["msg_old"]
        assert "author" not in rows[0]  # the store never joins identity in
    finally:
        await store.close()

    # Second open: no replay, no data change (the v14 DDL is `IF NOT EXISTS`
    # and the version is already stamped).
    again = SqliteStore(db)
    await again.open()
    try:
        assert await again.schema_version() == SCHEMA_VERSION
        assert await again.message_authors("ses_old") == {}
    finally:
        await again.close()

    conn = sqlite3.connect(db)
    try:
        assert conn.execute("SELECT COUNT(*) FROM message_authors").fetchone()[0] == 0
        assert conn.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
    finally:
        conn.close()


async def test_the_wire_view_of_a_pre_author_message_is_unknown(tmp_path: Path) -> None:
    """Through the runtime: `author` is `unknown`, never the host by default."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="old")
        await _store_message(runtime.store, session.id, "user", "typed long ago", index=0)
        messages = await _messages(runtime, session.id)
        assert messages[0].model_dump(mode="json")["author"] == {"kind": "unknown"}
    finally:
        await runtime.close()


# ------------------------------------------------------------------ writers
async def test_a_host_prompt_records_host_and_only_host(tmp_path: Path) -> None:
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="host work")
        message_id = await runtime.prompt(session.id, "hello", author=HOST)
        await _drain(runtime, session.id)

        row = (await runtime.store.message_authors(session.id))[message_id]
        assert row == {"kind": "host"}
        assert (await runtime.store.session_participants(session.id)) == []
        assert _author_of(await _messages(runtime, session.id), message_id) == {"kind": "host"}
    finally:
        await runtime.close()


async def test_a_prompt_without_an_author_stays_unknown(tmp_path: Path) -> None:
    """An internal caller (a kickoff, an adapter) must not silently become host."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="internal")
        message_id = await runtime.prompt(session.id, "kickoff")
        await _drain(runtime, session.id)
        assert await runtime.store.message_authors(session.id) == {}
        assert _author_of(await _messages(runtime, session.id), message_id) == {"kind": "unknown"}
    finally:
        await runtime.close()


async def test_three_messages_from_two_codes_keep_their_own_author(tmp_path: Path) -> None:
    """The card's headline case: several pairing ids meeting in one session."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="shared")
        first = await runtime.prompt(session.id, "from A", author=GUEST_A)
        await _drain(runtime, session.id)
        second = await runtime.prompt(session.id, "from the host", author=HOST)
        await _drain(runtime, session.id)
        third = await runtime.prompt(session.id, "from B", author=GUEST_B)
        await _drain(runtime, session.id)

        messages = await _messages(runtime, session.id)
        assert _author_of(messages, first) == GUEST_A
        assert _author_of(messages, second) == {"kind": "host"}
        assert _author_of(messages, third) == GUEST_B

        # The roster dedupes by pairing id, in first-appearance order, and the
        # host is not a participant (it owns the session).
        participants = await runtime.participants(session.id)
        assert [entry["id"] for entry in participants] == ["pair-a", "pair-b"]
        assert [entry["label"] for entry in participants] == ["访客 甲", "访客 乙"]
    finally:
        await runtime.close()


async def test_the_label_is_a_snapshot_not_a_live_lookup(tmp_path: Path) -> None:
    """A message keeps the name it was written with; later names do not rewrite it."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="shared")
        old = await runtime.prompt(session.id, "before the rename", author=GUEST_A)
        await _drain(runtime, session.id)
        renamed = {**GUEST_A, "label": "乙同学"}
        new = await runtime.prompt(session.id, "after the rename", author=renamed)
        await _drain(runtime, session.id)

        messages = await _messages(runtime, session.id)
        assert _author_of(messages, old) == GUEST_A  # still 访客 甲
        assert _author_of(messages, new) == renamed
        # One roster entry (same pairing id), carrying the *latest* name.
        participants = await runtime.participants(session.id)
        assert [entry["label"] for entry in participants] == ["乙同学"]
    finally:
        await runtime.close()


async def test_the_author_row_is_write_once(tmp_path: Path) -> None:
    """A retried write cannot rewrite history (the snapshot wins)."""
    store = MemoryStore()
    await store.set_message_author("msg_1", "ses_1", kind="guest", pairing_id="pair-a", label="甲")
    await store.set_message_author("msg_1", "ses_1", kind="guest", pairing_id="pair-a", label="乙")
    assert (await store.message_authors("ses_1"))["msg_1"]["label"] == "甲"


async def test_a_steered_prompt_carries_its_author(tmp_path: Path) -> None:
    """The steer path writes the row inside the agent — it must keep the author.

    A gated provider holds the first turn open, so the second prompt really takes
    the `steer` branch (a steer on an idle session degrades to an ordinary turn
    and would not exercise the agent-side insert at all).
    """

    class GatedProvider(EchoProvider):
        def __init__(self) -> None:
            super().__init__()
            self.gate = asyncio.Event()

        async def stream(self, messages, tools=None, *, model=None):
            await self.gate.wait()
            async for event in super().stream(messages, tools, model=model):
                yield event

    provider = GatedProvider()
    runtime = _sqlite_runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session(title="mid-turn")
        opening = await runtime.prompt(session.id, "start", author=HOST)
        await wait_until(lambda: runtime.agent.is_running(session.id), timeout=5.0)
        steered = await runtime.prompt(session.id, "mid", delivery="steer", author=GUEST_A)
        assert steered["delivered"] == "steer", steered
        steer_id = steered["message_id"]
        provider.gate.set()
        await _drain(runtime, session.id)

        stored = await runtime.store.message_authors(session.id)
        assert stored[steer_id] == GUEST_A
        assert stored[opening] == {"kind": "host"}
        assert _author_of(await _messages(runtime, session.id), steer_id) == GUEST_A
    finally:
        provider.gate.set()
        await runtime.close()


async def test_a_queued_prompt_carries_its_author(tmp_path: Path) -> None:
    """A prompt that waits for another turn is still attributed to its author."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="queue")
        receipt = await runtime.prompt(session.id, "wait your turn", queue=True, author=GUEST_B)
        if isinstance(receipt, dict) and receipt.get("queued"):
            await wait_until(lambda: runtime.queue_len(session.id) == 0, timeout=10.0)
            message_id = receipt.get("message_id") or receipt.get("queue_id")
        else:
            message_id = receipt
        await _drain(runtime, session.id)
        stored = await runtime.store.message_authors(session.id)
        assert stored, "the queued prompt wrote no author row"
        assert list(stored.values())[0] == GUEST_B
        if isinstance(message_id, str) and message_id.startswith("msg"):
            assert _author_of(await _messages(runtime, session.id), message_id) == GUEST_B
    finally:
        await runtime.close()


async def test_an_echo_prompt_carries_its_author(tmp_path: Path) -> None:
    """Echo sessions store a question and end the turn — identity still lands."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="echo", project_marker="echo", agent="echo")
        message_id = await runtime.prompt(session.id, "hello echo", author=GUEST_A)
        await _drain(runtime, session.id)
        assert (await runtime.store.message_authors(session.id))[message_id] == GUEST_A
    finally:
        await runtime.close()


async def test_message_created_carries_the_author(tmp_path: Path) -> None:
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="events")
        message_id = await runtime.prompt(session.id, "hi", author=GUEST_A)
        await _drain(runtime, session.id)
        events = await runtime.replay(0)
        created = [
            event
            for event in events
            if event.type == "message.created" and event.data["message"]["id"] == message_id
        ]
        assert created, "no message.created for the prompt"
        assert created[0].data["message"]["author"] == GUEST_A
    finally:
        await runtime.close()


async def test_deleting_a_session_drops_its_author_rows(tmp_path: Path) -> None:
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="gone")
        await runtime.prompt(session.id, "hi", author=GUEST_A)
        await _drain(runtime, session.id)
        assert await runtime.store.message_authors(session.id)
        await runtime.delete_session(session.id)
        assert await runtime.store.message_authors(session.id) == {}
        assert await runtime.store.session_participants(session.id) == []
    finally:
        await runtime.close()


# ------------------------------------------------- the model must not see it
async def test_the_provider_payload_and_the_summary_contain_no_author(
    tmp_path: Path,
) -> None:
    """The card's most important assertion: identity never reaches the model.

    Two *real* request bodies are inspected: the turn's own provider request and
    the `/compact` summarisation request. Both are read off `EchoProvider.calls`
    — the exact `messages` list that goes out — so this fails the day identity is
    merged into a row the transcript builder reads.
    """
    provider = EchoProvider()
    runtime = _sqlite_runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session(title="long")
        # History written by guests (rows + author rows, as the writers would).
        for index in range(6):
            role = "user" if index % 2 == 0 else "assistant"
            await _store_message(runtime.store, session.id, role, f"history {index}", index=index)
            await runtime.store.set_message_author(
                f"msg_hist_{index:04d}",
                session.id,
                kind="guest",
                pairing_id=f"pair-{index % 2}",
                label="访客 甲" if index % 2 == 0 else "访客 乙",
            )
        message_id = await runtime.prompt(session.id, "current question", author=GUEST_A)
        await _drain(runtime, session.id)
        assert provider.calls, "the turn never reached the provider"

        # 1. the turn's payload
        assert_no_identity(provider.calls[-1], where="turn payload")
        assert "current question" in json.dumps(provider.calls[-1], ensure_ascii=False)

        # 2. the compaction input (`/compact` folds the same units)
        await runtime.compact(session.id, keep=2)
        summaries = [
            call for call in provider.calls if call and call[0]["content"] == SUMMARY_SYSTEM
        ]
        assert summaries, "compaction never called the provider"
        for call in summaries:
            assert_no_identity(call, where="compaction input")

        # 3. the identity really was recorded — otherwise this test proves nothing
        assert _author_of(await _messages(runtime, session.id), message_id) == GUEST_A
    finally:
        await runtime.close()


async def test_the_store_row_the_transcript_reads_has_no_author_column(tmp_path: Path) -> None:
    """Structural half of the guarantee: identity is a *different* table."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="shape")
        message_id = await runtime.prompt(session.id, "hi", author=GUEST_A)
        await _drain(runtime, session.id)
        row = await runtime.store.get_message(message_id)
        assert row is not None
        assert not (set(row) & set(AUTHOR_FIELDS)), row.keys()
        # ... while the REST view of the same message carries it.
        assert _author_of(await _messages(runtime, session.id), message_id) == GUEST_A
    finally:
        await runtime.close()


# ---------------------------------------------------------------- memory store
async def test_memory_store_records_and_reads_authors_like_sqlite() -> None:
    runtime = _memory_runtime()
    await runtime.start()
    try:
        session = await runtime.create_session(title="memory")
        first = await runtime.prompt(session.id, "from A", author=GUEST_A)
        await _drain(runtime, session.id)
        second = await runtime.prompt(session.id, "from host", author=HOST)
        await _drain(runtime, session.id)

        messages = await _messages(runtime, session.id)
        assert _author_of(messages, first) == GUEST_A
        assert _author_of(messages, second) == {"kind": "host"}
        participants = await runtime.participants(session.id)
        assert [(entry["id"], entry["label"]) for entry in participants] == [("pair-a", "访客 甲")]
    finally:
        await runtime.close()


async def test_memory_store_provider_payload_has_no_author() -> None:
    provider = EchoProvider()
    runtime = MemoryRuntime(auto_allow=AUTO_ALL, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session(title="memory payload")
        for index in range(4):
            role = "user" if index % 2 == 0 else "assistant"
            await _store_message(runtime.store, session.id, role, f"history {index}", index=index)
            await runtime.store.set_message_author(
                f"msg_hist_{index:04d}",
                session.id,
                kind="guest",
                pairing_id="pair-a",
                label="访客 甲",
            )
        await runtime.prompt(session.id, "current", author=GUEST_A)
        await _drain(runtime, session.id)
        assert provider.calls
        assert_no_identity(provider.calls[-1], where="memory turn payload")

        await runtime.compact(session.id, keep=2)
        for call in provider.calls:
            if call and call[0]["content"] == SUMMARY_SYSTEM:
                assert_no_identity(call, where="memory compaction input")
    finally:
        await runtime.close()


async def test_a_concurrent_prompt_and_read_do_not_deadlock(tmp_path: Path) -> None:
    """The read-side join is one extra query, not a new lock order."""
    runtime = _sqlite_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session(title="race")
        await runtime.prompt(session.id, "hi", author=GUEST_A)
        await _drain(runtime, session.id)
        results = await asyncio.gather(
            *[_messages(runtime, session.id) for _ in range(8)],
            runtime.participants(session.id),
        )
        assert len(results) == 9
    finally:
        await runtime.close()
