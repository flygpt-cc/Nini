"""T1220 — `RuntimeBase.history_page` slices the serving window in the store.

The service's `/snapshot?limit=N` and `/messages?limit=N` now ask a runtime for
one page of the serving window instead of materializing `SNAPSHOT_LIMIT + 1`
rows and slicing in the route. These tests pin the window semantics that used
to live only in the route's `_message_window` + `_paged` (seq scale starts at 2
when the session is longer than the window, `truncated` says older rows exist
outside it, message-id cursors name the same page as their seq) on both stores.
"""

from __future__ import annotations

import pytest
import pytest_asyncio
from nini_core.memory import MemoryRuntime
from nini_core.provider.echo import EchoProvider
from nini_core.runtime import SNAPSHOT_MESSAGE_LIMIT, SqliteRuntime

pytestmark = pytest.mark.asyncio

SESSION = {
    "id": "ses_1",
    "title": "history-page",
    "cwd": "/tmp/ws",
    "model": "echo",
    "status": "idle",
    "created_at": "2026-12-02T00:00:00+00:00",
    "updated_at": "2026-12-02T00:00:00+00:00",
}


async def make_runtime(kind: str, tmp_path):
    if kind == "sqlite":
        rt = SqliteRuntime(tmp_path / "store.db", workspace=tmp_path, provider=EchoProvider())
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


async def seed(runtime, count: int) -> list[str]:
    await runtime.store.insert_session(dict(SESSION))
    ids: list[str] = []
    for index in range(count):
        message_id = f"msg_{index:04d}"
        ids.append(message_id)
        await runtime.store.insert_message(
            {
                "id": message_id,
                "session": "ses_1",
                "role": "user" if index % 2 == 0 else "assistant",
                "content": f"content {index}",
                "data": {},
                "created_at": f"2026-12-02T00:00:{index % 60:02d}+00:00",
            }
        )
        await runtime.store.upsert_part(
            {
                "id": f"prt_{index:04d}",
                "message_id": message_id,
                "session": "ses_1",
                "idx": 0,
                "type": "text",
                "text": f"m{index}",
                "created_at": "2026-12-02T00:00:00+00:00",
            }
        )
    return ids


def ids(page) -> list[str]:
    return [item.id for item in page["items"]]


async def test_empty_session_answers_an_empty_window(runtime) -> None:
    await runtime.store.insert_session(dict(SESSION))

    page = await runtime.history_page("ses_1", limit=50)

    assert page == {"items": [], "has_more": False, "oldest_seq": None, "truncated": False}


async def test_short_session_numbers_from_one(runtime) -> None:
    await seed(runtime, 40)

    last = await runtime.history_page("ses_1", limit=30)

    assert ids(last) == [f"msg_{index:04d}" for index in range(10, 40)]
    assert last["oldest_seq"] == 11
    assert last["has_more"] is True
    assert last["truncated"] is False
    # Parts still ride along with the page.
    assert last["items"][0].parts[0].text == "m10"

    older = await runtime.history_page("ses_1", limit=30, before="11")
    assert ids(older) == [f"msg_{index:04d}" for index in range(0, 10)]
    assert older["oldest_seq"] == 1
    assert older["has_more"] is False


async def test_window_edge_is_numbered_2_to_1001_and_declared_truncated(runtime) -> None:
    await seed(runtime, 1200)

    first = await runtime.history_page("ses_1", limit=50)

    assert ids(first) == [f"msg_{index:04d}" for index in range(1150, 1200)]
    assert first["oldest_seq"] == 952
    assert first["has_more"] is True
    assert first["truncated"] is True

    second = await runtime.history_page("ses_1", limit=50, before="952")
    assert ids(second) == [f"msg_{index:04d}" for index in range(1100, 1150)]
    assert second["oldest_seq"] == 902
    assert second["has_more"] is True
    assert second["truncated"] is True

    # A message-id cursor names the same page as its seq.
    by_id = await runtime.history_page("ses_1", limit=50, before=first["items"][0].id)
    assert ids(by_id) == ids(second)

    # The window head (seq 2) is reachable; its cursor hands back an empty page.
    head = await runtime.history_page("ses_1", limit=50, before="52")
    assert ids(head) == [f"msg_{index:04d}" for index in range(200, 250)]
    assert head["oldest_seq"] == 2
    assert head["has_more"] is True
    past_head = await runtime.history_page("ses_1", limit=50, before="2")
    assert past_head == {
        "items": [],
        "has_more": False,
        "oldest_seq": None,
        "truncated": True,
    }


async def test_a_cursor_older_than_the_window_answers_an_empty_page(runtime) -> None:
    await seed(runtime, 1200)

    older = await runtime.history_page("ses_1", limit=50, before="msg_0100")
    unknown = await runtime.history_page("ses_1", limit=50, before="msg_nope")

    for page in (older, unknown):
        assert ids(page) == []
        assert page["oldest_seq"] is None
        assert page["has_more"] is False
        assert page["truncated"] is True


async def test_exactly_the_window_is_not_truncated(runtime) -> None:
    await seed(runtime, SNAPSHOT_MESSAGE_LIMIT)

    page = await runtime.history_page("ses_1", limit=50)

    assert ids(page) == [f"msg_{index:04d}" for index in range(950, 1000)]
    assert page["oldest_seq"] == 951
    assert page["has_more"] is True
    assert page["truncated"] is False

    whole = await runtime.history_page("ses_1", limit=SNAPSHOT_MESSAGE_LIMIT)
    assert len(whole["items"]) == SNAPSHOT_MESSAGE_LIMIT
    assert whole["oldest_seq"] == 1
    assert whole["has_more"] is False
    assert whole["truncated"] is False
