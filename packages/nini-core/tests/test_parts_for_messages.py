"""Snapshot latency: parts are fetched for the page, not the whole session.

Regression suite for ``list_parts_for_messages`` and
``RuntimeBase._messages_with_parts``: a 50-message page on a session with
thousands of messages used to read every part of the session.
"""

from __future__ import annotations

import json
import random

import pytest
import pytest_asyncio
from nini_core._compat import build_message, build_part
from nini_core.memory import MemoryRuntime
from nini_core.provider.echo import EchoProvider
from nini_core.runtime import SNAPSHOT_MESSAGE_LIMIT, SqliteRuntime, _json

pytestmark = pytest.mark.asyncio

SESSION = {
    "id": "ses_1",
    "title": "perf",
    "cwd": "/tmp/ws",
    "model": "echo",
    "status": "idle",
    "created_at": "2026-12-02T00:00:00+00:00",
    "updated_at": "2026-12-02T00:00:00+00:00",
}


async def make_runtime(kind: str, tmp_path):
    """Runtime over either store; only ``store.open()`` is needed for reads."""
    if kind == "sqlite":
        rt = SqliteRuntime(
            tmp_path / "store.db",
            workspace=tmp_path,
            provider=EchoProvider(),
        )
    else:
        rt = MemoryRuntime(workspace=tmp_path)
    await rt.store.open()
    return rt


@pytest_asyncio.fixture(params=["sqlite", "memory"])
async def runtime(request, tmp_path):
    rt = await make_runtime(request.param, tmp_path)
    try:
        yield rt
    finally:
        await rt.store.close()


async def seed(store, count: int, parts_per: int = 3, *, skip_every: int = 0) -> list[str]:
    """Insert ``count`` messages; every ``skip_every``-th one has no parts.

    Parts are inserted in reverse ``idx`` order on purpose: both stores must
    hand them back ordered by ``(message_id, idx)`` regardless of insert order.
    """
    await store.insert_session(dict(SESSION))
    ids: list[str] = []
    for i in range(count):
        mid = f"msg_{i:04d}"
        ids.append(mid)
        await store.insert_message(
            {
                "id": mid,
                "session": "ses_1",
                "role": "user" if i % 2 == 0 else "assistant",
                "content": f"content {i}",
                "data": {"n": i},
                "created_at": f"2026-12-02T00:00:{i % 60:02d}+00:00",
            }
        )
        if skip_every and i % skip_every == 0:
            continue
        for j in reversed(range(parts_per)):
            await store.upsert_part(
                {
                    "id": f"{mid}_part_{j}",
                    "message_id": mid,
                    "session": "ses_1",
                    "idx": j,
                    "type": "text",
                    "text": f"{mid}-{j}",
                    "created_at": f"2026-12-02T00:00:{i % 60:02d}+00:00",
                }
            )
    return ids


async def old_messages_with_parts(store, session_id: str, limit: int):
    """The pre-fix implementation, kept as the reference output."""
    rows = await store.list_messages(session_id, limit)
    grouped: dict[str, list[dict]] = {}
    for part in await store.list_parts_for_session(session_id):
        grouped.setdefault(part["message_id"], []).append(part)
    for items in grouped.values():
        items.sort(key=lambda item: int(item.get("idx") or 0))
    return [
        build_message(
            row,
            parts=[_json(build_part(part)) for part in grouped.get(row["id"], [])],
        )
        for row in rows
    ]


def dump(obj) -> dict:
    return json.loads(json.dumps(obj.model_dump(mode="json"), sort_keys=True))


async def test_page_reads_only_the_parts_of_that_page(runtime, monkeypatch):
    await seed(runtime.store, 200)
    page = await runtime.store.list_messages("ses_1", 50)
    page_ids = [row["id"] for row in page]

    seen: dict[str, list[str]] = {}
    original = runtime.store.list_parts_for_messages

    async def spy(message_ids):
        seen["ids"] = list(message_ids)
        return await original(message_ids)

    async def session_wide(*_args, **_kwargs):
        raise AssertionError("snapshot must not list parts for the whole session")

    monkeypatch.setattr(runtime.store, "list_parts_for_messages", spy)
    monkeypatch.setattr(runtime.store, "list_parts_for_session", session_wide)

    messages = await runtime._messages_with_parts("ses_1", 50)

    assert [m.id for m in messages] == page_ids
    # 50 messages x 3 parts; the other 150 messages' parts are never queried.
    assert sum(len(m.parts) for m in messages) == 150
    assert seen["ids"] == page_ids


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
async def test_list_parts_for_messages_chunks_large_id_sets(kind, tmp_path):
    rt = await make_runtime(kind, tmp_path)
    try:
        await seed(rt.store, 1200, parts_per=2)
        ids = [f"msg_{i:04d}" for i in range(1200)]
        assert len(ids) > 900  # forces the sqlite implementation to chunk

        shuffled = list(ids)
        random.Random(7).shuffle(shuffled)
        shuffled += shuffled[:5]  # duplicate ids must not duplicate rows

        parts = await rt.store.list_parts_for_messages(shuffled)

        assert len(parts) == 1200 * 2
        expected = [(f"msg_{i:04d}", j) for i in range(1200) for j in range(2)]
        assert [(p["message_id"], p["idx"]) for p in parts] == expected
        assert [p["id"] for p in parts[:4]] == [
            "msg_0000_part_0",
            "msg_0000_part_1",
            "msg_0001_part_0",
            "msg_0001_part_1",
        ]
        assert await rt.store.list_parts_for_messages([]) == []
    finally:
        await rt.store.close()


async def test_output_is_identical_to_the_pre_fix_implementation(runtime):
    await seed(runtime.store, 200, skip_every=7)

    for limit in (37, SNAPSHOT_MESSAGE_LIMIT):
        before = await old_messages_with_parts(runtime.store, "ses_1", limit)
        after = await runtime._messages_with_parts("ses_1", limit)
        assert [dump(m) for m in after] == [dump(m) for m in before]

    # Public endpoints keep the exact same payloads (fixed rows, fixed times).
    listed = await runtime.list_messages("ses_1", 37)
    assert [dump(m) for m in listed] == [
        dump(m) for m in await old_messages_with_parts(runtime.store, "ses_1", 37)
    ]

    snapshot = await runtime.snapshot("ses_1")
    assert [dump(m) for m in snapshot["messages"]] == [
        dump(m) for m in await old_messages_with_parts(runtime.store, "ses_1", 1000)
    ]


async def test_messages_without_parts_and_out_of_order_idx(runtime):
    await seed(runtime.store, 10, parts_per=3, skip_every=3)
    messages = await runtime._messages_with_parts("ses_1", 10)
    by_id = {m.id: m for m in messages}
    assert by_id["msg_0000"].parts == []
    assert [p.id for p in by_id["msg_0001"].parts] == [
        "msg_0001_part_0",
        "msg_0001_part_1",
        "msg_0001_part_2",
    ]
    assert [p.text for p in by_id["msg_0001"].parts] == [
        "msg_0001-0",
        "msg_0001-1",
        "msg_0001-2",
    ]
