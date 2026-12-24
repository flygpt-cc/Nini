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


class _RacingStore:
    """Wraps a real store and inserts an assistant row while a page is read.

    The multi-statement path (count -> cursor -> slice) is raced in
    ``count_messages``: the count is returned before the new row exists and the
    row lands before the slice. The single-statement reader is raced just
    before or just after its snapshot query.
    """

    def __init__(self, inner, row: dict, *, mode: str) -> None:
        self._inner = inner
        self._row = row
        self.mode = mode
        self.inserted = False
        self.legacy_calls = 0

    def __getattr__(self, name: str):
        return getattr(self._inner, name)

    async def _race(self) -> None:
        if not self.inserted:
            await self._inner.insert_message(self._row)
            self.inserted = True

    async def count_messages(self, session_id: str) -> int:
        self.legacy_calls += 1
        count = await self._inner.count_messages(session_id)
        await self._race()
        return count

    async def messages_window_page(self, session_id: str, *, window: int, limit: int, before=None):
        if self.mode == "before":
            await self._race()
        page = await self._inner.messages_window_page(
            session_id, window=window, limit=limit, before=before
        )
        if self.mode == "after":
            await self._race()
        return page


def _assistant_row(session: str = "ses_1", message_id: str = "msg_race") -> dict:
    return {
        "id": message_id,
        "session": session,
        "role": "assistant",
        "content": "",
        "data": {},
        "created_at": "2026-12-02T00:00:59+00:00",
    }


async def _seed_user_prompt(runtime) -> None:
    await runtime.store.insert_session(dict(SESSION))
    await runtime.store.insert_message(
        {
            "id": "msg_user",
            "session": "ses_1",
            "role": "user",
            "content": "still here",
            "data": {},
            "created_at": "2026-12-02T00:00:01+00:00",
        }
    )
    await runtime.store.upsert_part(
        {
            "id": "prt_user",
            "message_id": "msg_user",
            "session": "ses_1",
            "idx": 0,
            "type": "text",
            "text": "still here",
            "created_at": "2026-12-02T00:00:01+00:00",
        }
    )


@pytest.mark.parametrize("mode", ["before", "after"])
async def test_latest_page_keeps_the_prompt_when_an_assistant_row_races_it(
    runtime, mode: str
) -> None:
    """T1396: an insert during the read never drops the user prompt (before=None)."""
    await _seed_user_prompt(runtime)
    wrapper = _RacingStore(runtime.store, _assistant_row(), mode=mode)
    runtime.store = wrapper

    page = await runtime.history_page("ses_1", limit=50)

    assert wrapper.inserted
    assert wrapper.legacy_calls == 0, "history_page counted and sliced separately"
    assert "msg_user" in ids(page), page
    assert page["items"][0].parts[0].text == "still here"
    assert page["oldest_seq"] == 1
    assert page["truncated"] is False
    assert page["has_more"] is False
    if mode == "before":
        # The row existed before the snapshot query: it rides the same page.
        assert ids(page) == ["msg_user", "msg_race"]
    else:
        # The row landed after the snapshot: a coherent older page, no ghost.
        assert ids(page) == ["msg_user"]


@pytest.mark.parametrize("cursor", ["6", "msg_0005"])
@pytest.mark.parametrize("mode", ["before", "after"])
async def test_cursor_page_is_coherent_when_an_assistant_row_races_it(
    runtime, cursor: str, mode: str
) -> None:
    """T1396: numeric and message-id cursors use the same single snapshot."""
    await seed(runtime, 10)
    wrapper = _RacingStore(runtime.store, _assistant_row(), mode=mode)
    runtime.store = wrapper

    page = await runtime.history_page("ses_1", limit=5, before=cursor)

    assert wrapper.inserted
    assert wrapper.legacy_calls == 0
    assert ids(page) == [f"msg_{index:04d}" for index in range(0, 5)]
    assert page["oldest_seq"] == 1
    assert page["has_more"] is False
    assert page["truncated"] is False


async def test_a_racing_insert_at_the_window_edge_updates_truncation_and_seq(
    runtime,
) -> None:
    """T1396: width/base/seq are recomputed from the same snapshot as the rows."""
    await seed(runtime, 10)
    wrapper = _RacingStore(runtime.store, _assistant_row(), mode="before")
    runtime.store = wrapper

    page = await runtime.history_page("ses_1", limit=3, window=10)

    assert wrapper.inserted
    assert ids(page) == ["msg_0008", "msg_0009", "msg_race"]
    assert page["oldest_seq"] == 9
    assert page["has_more"] is True
    assert page["truncated"] is True
