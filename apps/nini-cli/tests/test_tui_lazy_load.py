"""The lazy data-loading lifecycle: list at startup, a page per open, older on scroll.

These are the contracts behind "列表加载不等于内容加载":

* startup asks for ``info`` + ``sessions?limit=30`` and **nothing else**;
* opening a session costs exactly one ``snapshot?limit=50`` (newest page);
* reaching the top of the window asks for one ``messages?before=<oldest_seq>``;
* the reading position survives a page prepend;
* at most three transcripts stay warm (LRU) and one transcript never exceeds
  the per-session cap;
* the counts are visible (status line / top row), so the behaviour is measurable.

The app-level cases drive the real ``NiniTUIApp`` through Textual's pilot with a
protocol double that records every call; the store-level cases pin the memory
rules without a terminal; the last case goes through the real
``NiniClientAdapter`` over ``NiniClient`` with ``respx`` so the wire shape
(``?limit=`` / ``?before=``) and the request counter are checked too.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import httpx
import pytest
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.client import NiniClientAdapter
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.store import TuiStore
from nini_client import NiniClient

pytestmark = [pytest.mark.asyncio, pytest.mark.respx(assert_all_called=False)]

PAGE = 50
"""Page size the app requests for snapshots and older pages."""


def session(sid: str, *, minutes: int = 0, title: str | None = None) -> dict[str, Any]:
    return {
        "id": sid,
        "title": title or f"session {sid}",
        "status": "idle",
        "model": "echo",
        "cwd": "/tmp/nini-ws",
        "created_at": "2026-12-02T09:00:00Z",
        # Newer first in the sidebar: ``s1`` is the most recent, ``s5`` the oldest.
        "updated_at": f"2026-12-02T10:{60 - minutes:02d}:00Z",
    }


def history(sid: str, count: int) -> list[dict[str, Any]]:
    """``count`` messages with one text part each (distinct, greppable text)."""

    out = []
    for index in range(count):
        mid = f"{sid}_m{index:03d}"
        out.append(
            {
                "id": mid,
                "session": sid,
                "role": "user" if index % 2 == 0 else "assistant",
                "created_at": "2026-12-02T10:00:00Z",
                "parts": [
                    {
                        "id": f"{sid}_p{index:03d}",
                        "message_id": mid,
                        "type": "text",
                        "text": f"{sid} line {index}",
                    }
                ],
            }
        )
    return out


class PagedClient:
    """Protocol double that honours limit/before exactly like the service does."""

    def __init__(
        self,
        sessions: list[dict[str, Any]],
        messages: dict[str, list[dict[str, Any]]] | None = None,
        *,
        total: int | None = None,
        legacy_snapshot: bool = False,
    ) -> None:
        self.legacy_snapshot = legacy_snapshot
        self.sessions = [dict(item) for item in sessions]
        self.messages = messages or {}
        self.total = total
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._seq = 100
        # -- observability ---------------------------------------------------
        self.info_calls = 0
        self.list_calls: list[int] = []
        self.snapshot_calls: list[tuple[str, int]] = []
        self.legacy_snapshots: list[str] = []
        self.page_calls: list[tuple[str, int, Any]] = []
        self.prompts: list[tuple[str, str]] = []
        self.page_failures = 0
        self.page_delay = 0.0
        self.snapshot_delay = 0.0

    # -- helpers ---------------------------------------------------------
    def make(self, type_: str, data: dict[str, Any], session_id: str = "s1") -> dict[str, Any]:
        self._seq += 1
        return {
            "v": 1,
            "seq": self._seq,
            "ts": "2026-12-02T10:00:02.000Z",
            "type": type_,
            "session": session_id,
            "data": data,
        }

    def push(self, *events: dict[str, Any]) -> None:
        for event in events:
            self.queue.put_nowait(event)

    # -- protocol --------------------------------------------------------
    async def info(self) -> dict[str, Any]:
        self.info_calls += 1
        return {"workspace": "/tmp/nini-ws", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        self.list_calls.append(limit)
        return [dict(item) for item in self.sessions[:limit]]

    async def create_session(
        self, title: str | None = None, *, model: str | None = None
    ) -> dict[str, Any]:
        created = session("s_new", minutes=59, title=title or "New session")
        self.sessions.insert(0, created)
        return dict(created)

    async def delete_session(self, session_id: str) -> None:
        self.sessions = [item for item in self.sessions if item["id"] != session_id]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        """Whole-transcript call: the lazy path must never take it."""

        self.legacy_snapshots.append(session_id)
        raise AssertionError("the TUI must page, not fetch a whole transcript")

    async def snapshot_page(self, session_id: str, limit: int = PAGE) -> dict[str, Any]:
        if self.snapshot_delay:
            await asyncio.sleep(self.snapshot_delay)
        self.snapshot_calls.append((session_id, limit))
        current = next((item for item in self.sessions if item["id"] == session_id), None)
        if current is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = self.messages.get(session_id, [])
        page = messages if self.legacy_snapshot else messages[-limit:]
        start = len(messages) - len(page)
        payload: dict[str, Any] = {
            "session": dict(current),
            "messages": [dict(item) for item in page],
            "last_seq": self._seq,
        }
        if not self.legacy_snapshot:
            payload["has_more"] = start > 0
            payload["oldest_seq"] = (start + 1) if page else None
        if self.total is not None:
            payload["total"] = self.total
        return payload

    async def messages_page(
        self, session_id: str, limit: int = PAGE, before: Any = None
    ) -> dict[str, Any]:
        self.page_calls.append((session_id, limit, before))
        if self.page_delay:
            await asyncio.sleep(self.page_delay)
        if self.page_failures > 0:
            self.page_failures -= 1
            raise RuntimeError("older page failed")
        messages = self.messages.get(session_id, [])
        end = len(messages) if before is None else max(0, int(before) - 1)
        start = max(0, end - limit)
        page = messages[start:end]
        return {
            "items": [dict(item) for item in page],
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
        }

    async def prompt(self, session_id: str, text: str) -> str:
        self.prompts.append((session_id, text))
        return "m_user"

    async def abort(self, session_id: str) -> None:
        return None

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        return None

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {"children": []}

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        return []

    async def aclose(self) -> None:
        return None

    def events(self, since: int = 0, *, reconnect: bool = True) -> AsyncIterator[dict[str, Any]]:
        return self._events(since)

    async def _events(self, since: int) -> AsyncIterator[dict[str, Any]]:
        yield {
            "v": 1,
            "seq": 0,
            "ts": "2026-12-02T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/tmp/nini-ws", "protocol": 1},
        }
        while True:
            try:
                event = await asyncio.wait_for(self.queue.get(), 0.02)
            except TimeoutError:
                continue
            yield event


def five_sessions() -> list[dict[str, Any]]:
    return [session(f"s{index}", minutes=index) for index in range(1, 6)]


@asynccontextmanager
async def tui(
    client: PagedClient,
    *,
    size: tuple[int, int] = (110, 34),
    open_first: bool = False,
) -> AsyncIterator[Any]:
    app = NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=size) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        if open_first and app.store.session_order:
            await app.open_session(app.store.session_order[0])
            await pilot.pause()
        yield app, pilot


async def settle(pilot: Any, delay: float = 0.2) -> None:
    await asyncio.sleep(delay)
    await pilot.pause()


async def wait_pages(client: PagedClient, count: int, timeout: float = 15.0) -> None:
    """Wait until ``count`` older-page requests have been recorded (auto trigger)."""

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if len(client.page_calls) >= count:
            # One frame for the prepend's layout + anchor restore to land.
            await asyncio.sleep(0.05)
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"expected {count} page requests, got {client.page_calls}")


def transcript_text(app: NiniTUIApp, lines: int = 30) -> str:
    return app.transcript.visible_text(lines)


def top_text(app: NiniTUIApp, lines: int = 4) -> str:
    return app.transcript.visible_text(lines)


# --------------------------------------------------------------------- startup
async def test_startup_lists_sessions_and_fetches_no_transcript() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    async with tui(client) as (app, _pilot):
        # Exactly the startup budget: info + one list call with the small limit.
        assert client.info_calls == 1
        assert client.list_calls == [30]
        assert client.snapshot_calls == []
        assert client.page_calls == []
        assert client.legacy_snapshots == []
        # Nothing is in memory for any session, and none is active.
        assert app.store.active_session is None
        assert app.store.cached_sessions() == []
        assert [app.store.loaded_count(sid) for sid in app.store.session_order] == [0] * 5


async def test_startup_shows_the_welcome_state_instead_of_a_transcript() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    async with tui(client) as (app, _pilot):
        assert app.transcript.shows_welcome is True
        text = transcript_text(app).lower()
        assert "enter" in text
        # The sidebar still lists every session (that is all startup fetched).
        assert app.sidebar.titles == [f"session s{index}" for index in range(1, 6)]
        await app.wait_layout()
        # No "load earlier" row: there is no window yet.
        assert app.transcript.shows_earlier_row is False


async def test_enter_on_an_empty_prompt_opens_the_most_recent_session() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    async with tui(client) as (app, pilot):
        app.prompt.focus()
        await pilot.press("enter")
        await settle(pilot)
        assert app.store.active_session == "s1"
        assert client.snapshot_calls == [("s1", PAGE)]


# -------------------------------------------------------------- entering a session
async def test_opening_a_session_requests_one_page_and_lands_on_the_newest() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        # Let the "pinned to the bottom" scroll settle (poll, not a fixed sleep).
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if app.transcript.scroll_offset.y >= app.transcript.max_scroll_y:
                break
            await asyncio.sleep(0.01)
        assert client.snapshot_calls == [("s1", PAGE)]
        assert client.page_calls == []
        # Only the newest page is in memory: 250 of 300 messages stay on the wire.
        assert app.store.loaded_count("s1") == PAGE
        assert app.store.has_more_older("s1") is True
        assert "s1 line 299" in transcript_text(app)
        assert "s1 line 100" not in transcript_text(app)
        # The view starts at the newest message (pinned to the bottom).
        assert app.transcript.scroll_offset.y == app.transcript.max_scroll_y


async def test_opening_a_session_does_not_prefetch_any_other() -> None:
    client = PagedClient(
        five_sessions(), {f"s{index}": history(f"s{index}", 90) for index in range(1, 6)}
    )
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        assert [sid for sid, _limit in client.snapshot_calls] == ["s1"]
        assert app.store.has_transcript("s2") is False
        assert app.store.has_transcript("s3") is False


# ---------------------------------------------------------------- scrolling up
async def test_scrolling_to_the_top_loads_one_older_page() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    # Keep the page in flight long enough to assert the *pre-page* frame: a
    # page that lands inside the 20 ms wait has already restored the anchor.
    client.page_delay = 0.05
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        # Scrolling to the top is the trigger (no key, no explicit call).
        # Poll for the row instead of a fixed 20 ms sleep: the compositor may
        # take a few frames on a loaded CI box, and the row stays visible while
        # `has_more` is true even after the page lands.
        app.transcript.go_top()
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            text = transcript_text(app)
            if "加载更早" in text or "scroll up" in text:
                break
            await asyncio.sleep(0.01)
        else:
            pytest.fail("the load-earlier row never appeared")
        await wait_pages(client, 1)
        # One request, with the cursor the snapshot handed us (251 of 300).
        assert client.page_calls == [("s1", PAGE, 251)]
        assert app.store.loaded_count("s1") == 2 * PAGE
        app.transcript.go_top()
        await asyncio.sleep(0.05)
        # The page that just landed leads the transcript, still anchored at the
        # top the reader had scrolled to.
        assert app.transcript.scroll_offset.y <= 3
        assert "s1 line 201" in transcript_text(app, 40)


async def test_loading_earlier_keeps_the_reading_position() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        app.transcript.go_top()
        await wait_pages(client, 1)
        before = top_text(app, 3)
        assert before.strip(), "the anchor must be real text, not a blank row"
        # A second page lands; the text under the reader must not move.
        assert await app.load_earlier_now() is True
        await asyncio.sleep(0.02)
        assert len(client.page_calls) == 2
        assert top_text(app, 3) == before


async def test_a_failed_page_shows_a_retry_row_and_retry_succeeds() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)})
    client.page_failures = 1
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        # Park the view at the top without letting the scroll itself request a
        # page (the failure below is the only request this test makes).
        app.transcript._earlier_armed = False
        app.transcript.go_top()
        await asyncio.sleep(0.02)
        assert await app.load_earlier_now() is False
        assert app.transcript.earlier_state == "error"
        retry = transcript_text(app)
        assert "加载更早失败" in retry or "Could not load earlier" in retry
        assert app.store.loaded_count("s1") == PAGE

        # Retry (the same cursor the snapshot handed us) succeeds.
        assert await app.load_earlier_now() is True
        await asyncio.sleep(0.02)
        assert len(client.page_calls) == 2
        assert client.page_calls[1] == client.page_calls[0] == ("s1", PAGE, 251)
        assert app.store.loaded_count("s1") == 2 * PAGE
        assert app.transcript.earlier_state == "idle"


async def test_the_earlier_row_disappears_when_history_is_fully_loaded() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 60)})
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        assert app.transcript.shows_earlier_row is True
        app.transcript.go_top()
        await wait_pages(client, 1)
        assert app.store.loaded_count("s1") == 60
        assert app.store.has_more_older("s1") is False
        assert app.transcript.shows_earlier_row is False


# ------------------------------------------------------------------ memory bound
async def test_only_three_sessions_keep_a_transcript() -> None:
    client = PagedClient(
        five_sessions(), {f"s{index}": history(f"s{index}", 80) for index in range(1, 6)}
    )
    async with tui(client) as (app, _pilot):
        for sid in ("s1", "s2", "s3", "s4", "s5"):
            await app.open_session(sid)
        assert app.store.cached_sessions() == ["s5", "s4", "s3"]
        for sid in ("s1", "s2"):
            assert app.store.has_transcript(sid) is False
            assert app.store.loaded_count(sid) == 0
        # Sidebar rows survive eviction: the session list is not the transcript.
        assert len(app.store.sessions) == 5

        # Coming back to an evicted session re-fetches exactly one page.
        snapshots = len(client.snapshot_calls)
        await app.open_session("s1")
        assert len(client.snapshot_calls) == snapshots + 1
        assert client.snapshot_calls[-1] == ("s1", PAGE)


async def test_store_cap_releases_the_oldest_page_and_stops_paging() -> None:
    store = TuiStore(cache_size=3, message_limit=120, page_size=PAGE)
    messages = history("s1", 250)
    store.set_sessions([session("s1")])
    store.load_snapshot(
        {
            "session": session("s1"),
            "messages": messages[-PAGE:],
            "has_more": True,
            "oldest_seq": 250 - PAGE + 1,
        },
        session_id="s1",
    )
    assert store.loaded_count("s1") == PAGE

    store.prepend_page(
        {"items": messages[-2 * PAGE : -PAGE], "has_more": True, "oldest_seq": 151},
        session_id="s1",
    )
    assert store.loaded_count("s1") == 2 * PAGE

    change = store.prepend_page(
        {"items": messages[-3 * PAGE : -2 * PAGE], "has_more": True, "oldest_seq": 101},
        session_id="s1",
    )
    # 150 loaded against a 120 cap: the oldest page is released, paging stops and
    # the shrink is announced instead of silently eating the reading position.
    assert store.loaded_count("s1") == 120
    assert change.notices
    window = store.window("s1")
    assert window is not None and window.capped is True
    assert store.has_more_older("s1") is False
    # The newest messages are never the ones released.
    assert store.messages["s1"][-1] == "s1_m249"
    assert len(store.messages["s1"]) == store.message_limit


async def test_events_for_sessions_without_a_transcript_are_ignored() -> None:
    store = TuiStore()
    store.set_sessions([session("s1"), session("s2")])
    store.load_snapshot({"session": session("s1"), "messages": []}, session_id="s1")
    store.activate("s1")

    store.apply(
        [
            {
                "v": 1,
                "seq": 1,
                "type": "message.created",
                "session": "s2",
                "data": {"message": {"id": "s2_m1", "session": "s2", "role": "assistant"}},
            },
            {
                "v": 1,
                "seq": 2,
                "type": "part.delta",
                "session": "s2",
                "data": {"message_id": "s2_m1", "part_id": "s2_p1", "delta": "noise"},
            },
        ]
    )
    # Nothing accumulates for the unopened session (opening it will re-fetch).
    assert store.loaded_count("s2") == 0
    assert "s2_m1" not in store.message_by_id
    assert "s2_p1" not in store.parts

    # The open session still streams.
    store.apply(
        [
            {
                "v": 1,
                "seq": 3,
                "type": "message.created",
                "session": "s1",
                "data": {"message": {"id": "s1_m1", "session": "s1", "role": "assistant"}},
            }
        ]
    )
    assert store.loaded_count("s1") == 1


# ------------------------------------------------------------------- status line
async def test_status_line_reports_loaded_and_known_total() -> None:
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)}, total=300)
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        await asyncio.sleep(0.02)
        text = app.hint_text()
        assert "已加载 50 条 / 共 300 条" in text, text


async def test_status_line_uses_a_plus_when_the_total_is_unknown() -> None:
    # An older service ignores `limit`: the payload carries no cursor and no
    # total, so the footer cannot claim a grand total.
    client = PagedClient(five_sessions(), {"s1": history("s1", 300)}, legacy_snapshot=True)
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        await app.wait_layout()
        text = app.hint_text()
        assert "已加载 300 条 / 300+" in text, text


# --------------------------------------------------------------------- the wire
async def test_adapter_counts_requests_and_sends_limit_and_before(respx_mock: Any) -> None:
    base = "http://127.0.0.1:4096"
    info = respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(200, json={"workspace": "/w", "protocol": 1})
    )
    sessions = respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [session("s1")]})
    )
    snapshot = respx_mock.get(f"{base}/api/sessions/s1/snapshot").mock(
        return_value=httpx.Response(
            200,
            json={
                "session": session("s1"),
                "messages": history("s1", 3),
                "last_seq": 9,
                "has_more": True,
                "oldest_seq": 7,
            },
        )
    )
    page = respx_mock.get(f"{base}/api/sessions/s1/messages").mock(
        return_value=httpx.Response(
            200,
            json={"items": history("s1", 2), "has_more": False, "oldest_seq": 5},
        )
    )

    async with NiniClient(base, token="tok") as raw:
        client = NiniClientAdapter(raw)
        await client.info()
        await client.list_sessions(limit=30)
        payload = await client.snapshot_page("s1", limit=PAGE)
        await client.messages_page("s1", limit=PAGE, before=payload["oldest_seq"])

    assert info.called and sessions.called and snapshot.called and page.called
    assert snapshot.calls[0].request.url.params["limit"] == "50"
    assert page.calls[0].request.url.params["limit"] == "50"
    assert page.calls[0].request.url.params["before"] == "7"
    assert client.requests.snapshot() == {"info": 1, "messages": 1, "sessions": 1, "snapshot": 1}
    assert client.requests.total == 4


async def test_at_the_cap_the_top_row_stops_asking_for_more() -> None:
    """The cap is enforced without a request per scroll: bounded and quiet."""

    client = PagedClient(five_sessions(), {"s1": history("s1", 900)})
    async with tui(client) as (app, _pilot):
        await app.open_session("s1")
        app.store.message_limit = 120  # small cap so the test is quick
        app.store.window("s1").has_more = True
        loaded = 0
        for _ in range(6):
            if not await app.load_earlier_now():
                break
            loaded = app.store.loaded_count("s1")
        assert loaded <= 120
        assert app.store.has_more_older("s1") is False
        # The top row says why paging stopped instead of vanishing silently.
        assert app.transcript.shows_earlier_row is True
        requests_at_cap = len(client.page_calls)
        # Further scrolls at the cap do not touch the wire.
        assert await app.load_earlier_now() is False
        assert len(client.page_calls) == requests_at_cap


async def test_typing_before_opening_any_session_sends_to_the_newest() -> None:
    """`run_tui --screenshot --prompt ...` must still work with lazy startup."""

    client = PagedClient(five_sessions(), {"s1": history("s1", 120)})
    async with tui(client) as (app, pilot):
        app.submit_text("hello from a cold start")
        await settle(pilot, 0.3)
        assert app.store.active_session == "s1"
        assert client.snapshot_calls[-1] == ("s1", PAGE)
        assert ("s1", "hello from a cold start") in client.prompts
