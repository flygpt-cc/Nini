"""The session picker is a timeline, not "the 30 rows startup happened to fetch".

Covers the four things the flat list got wrong (user report: “会话不是时间线的
所有会话列表”):

* ordering — pinned first, then newest ``updated_at`` first (same as Web/mobile);
* day groups — 今天 / 昨天 / ``YYYY-MM-DD`` headers that a language switch re-renders;
* paging — 30 at open, ``?before=<cursor>`` per page, and a stop at the end;
* search — filter loaded rows, walk older pages on demand (bounded), and delete
  in place without resetting the cursor or the scroll position.
"""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from nini_cli import i18n
from nini_cli.i18n import t
from nini_cli.tui.client import NiniClientAdapter
from nini_cli.tui.models import SessionData
from nini_cli.tui.session_timeline import (
    PINNED_KEY,
    SessionPage,
    SessionTimeline,
    day_label,
    group_sessions,
    local_day_key,
    sort_sessions,
)
from nini_cli.tui.store import TuiStore
from nini_cli.tui.widgets import ConfirmScreen, SessionsScreen, TimelineOptionList
from nini_client import NiniClient
from support import (
    UngatedFakeClient,
    fake_client,
    settle,
    tui,
)
from textual.widgets import Input, Static

FIXED_NOW = datetime(2026, 12, 3, 12, 0, tzinfo=UTC)


# --------------------------------------------------------------------- helpers
def stamp(now: datetime, days_ago: int = 0, hour: int = 9, minute: int = 0) -> str:
    """A local-time wall clock mapped back to a UTC ISO stamp."""

    local = now.astimezone()
    target = (local - timedelta(days=days_ago)).replace(
        hour=hour, minute=minute, second=0, microsecond=0
    )
    return target.astimezone(UTC).isoformat().replace("+00:00", "Z")


def session(
    index: int,
    *,
    now: datetime = FIXED_NOW,
    minutes_ago: int | None = None,
    days_ago: int = 0,
    hour: int = 9,
    title: str | None = None,
    cwd: str | None = "/Users/me/nini",
    pinned_at: str | None = None,
    status: str = "idle",
) -> SessionData:
    if minutes_ago is not None:
        when = (now - timedelta(minutes=minutes_ago)).isoformat().replace("+00:00", "Z")
    elif days_ago:
        when = stamp(now, days_ago=days_ago, hour=hour)
    else:
        # Default: distinct, strictly newest-first timestamps (index = minutes).
        when = (now - timedelta(minutes=index)).isoformat().replace("+00:00", "Z")
    return SessionData.from_wire(
        {
            "id": f"ses_{index:03d}",
            "title": title or f"会话 {index}",
            "status": status,
            "cwd": cwd,
            "created_at": when,
            "updated_at": when,
            "pinned_at": pinned_at,
        }
    )


def option_ids(screen: SessionsScreen) -> list[str]:
    options = screen.query_one("#sessions-list", TimelineOptionList)
    return [str(option.id) for option in options.options if getattr(option, "id", None) is not None]


def option_text(screen: SessionsScreen) -> str:
    options = screen.query_one("#sessions-list", TimelineOptionList)
    return "\n".join(str(option.prompt) for option in options.options)


class PagedSessions(UngatedFakeClient):
    """The paged session-list protocol (§27), plus failure injection."""

    def __init__(
        self,
        total: int = 65,
        *,
        page_size: int = 30,
        now: datetime = FIXED_NOW,
        pinned: int = 0,
        title_overrides: dict[int, str] | None = None,
    ) -> None:
        overrides = title_overrides or {}
        self.all_rows = [
            {
                "id": f"ses_{index:03d}",
                "title": overrides.get(index, f"会话 {index} · web 队列"),
                "status": "idle",
                "model": "echo",
                "cwd": "/Users/me/nini" if index % 2 == 0 else "/Users/me/otherproj",
                "created_at": (now - timedelta(minutes=index)).isoformat().replace("+00:00", "Z"),
                "updated_at": (now - timedelta(minutes=index)).isoformat().replace("+00:00", "Z"),
                "pinned_at": (
                    (now - timedelta(minutes=index)).isoformat().replace("+00:00", "Z")
                    if index < pinned
                    else None
                ),
            }
            for index in range(total)
        ]
        # Contract §32: pinned rows are a separate block, never in the paged items.
        self.timeline_rows = [row for row in self.all_rows if not row.get("pinned_at")]
        self.page_size = page_size
        self.session_page_calls: list[str | None] = []
        self.page_failures = 0
        super().__init__(sessions=self.timeline_rows[:page_size], messages=[], last_seq=1)

    def _pinned_block(self) -> list[dict[str, Any]]:
        return [dict(row) for row in self.all_rows if row.get("pinned_at")]

    async def page_sessions(self, limit: int = 30, before: str | None = None) -> dict[str, Any]:
        self.session_page_calls.append(before)
        if self.page_failures > 0:
            self.page_failures -= 1
            raise RuntimeError("sessions page failed")
        size = min(limit, self.page_size)
        start = 0 if before is None else int(before)
        items = [dict(row) for row in self.timeline_rows[start : start + size]]
        has_more = start + size < len(self.timeline_rows)
        return {
            "items": items,
            "pinned": self._pinned_block(),
            "has_more": has_more,
            "next_before": str(start + size) if has_more else None,
        }


async def open_picker(app: Any, pilot: Any) -> SessionsScreen:
    app._open_sessions()
    await pilot.pause()
    screen = app.screen
    assert isinstance(screen, SessionsScreen)
    return screen


# -------------------------------------------------------------------- ordering
def test_pinned_sessions_sort_first_then_newest_first() -> None:
    rows = [
        session(1, minutes_ago=5),
        session(2, minutes_ago=60),
        session(3, minutes_ago=1, pinned_at="2026-12-02T09:00:00Z"),
        session(4, minutes_ago=500, pinned_at="2026-12-03T09:00:00Z"),
    ]
    ordered = [row.id for row in sort_sessions(rows)]
    # ses_004 pinned most recently, then ses_003, then the plain timeline.
    assert ordered == ["ses_004", "ses_003", "ses_001", "ses_002"]


def test_store_lifts_a_pinned_session_out_of_the_timeline() -> None:
    store = TuiStore()
    store.set_sessions(
        [
            {"id": "ses_new", "updated_at": "2026-12-03T10:00:00Z"},
            {
                "id": "ses_pin",
                "updated_at": "2026-01-01T10:00:00Z",
                "pinned_at": "2026-12-01T10:00:00Z",
            },
            {"id": "ses_mid", "updated_at": "2026-12-02T10:00:00Z"},
        ]
    )
    assert store.session_order == ["ses_pin", "ses_new", "ses_mid"]
    assert store.sessions["ses_pin"].pinned is True


# ------------------------------------------------------------------- grouping
def test_day_groups_cover_today_yesterday_and_older_days() -> None:
    rows = sort_sessions(
        [
            session(1, now=FIXED_NOW, days_ago=0, title="today"),
            session(2, now=FIXED_NOW, days_ago=1, title="yesterday"),
            session(3, now=FIXED_NOW, days_ago=4, title="older"),
            session(
                4,
                now=FIXED_NOW,
                minutes_ago=30,
                title="pinned",
                pinned_at="2026-12-03T08:00:00Z",
            ),
        ]
    )
    groups = group_sessions(rows, FIXED_NOW)
    assert [group.key for group in groups] == [
        PINNED_KEY,
        local_day_key(stamp(FIXED_NOW, days_ago=0)),
        local_day_key(stamp(FIXED_NOW, days_ago=1)),
        local_day_key(stamp(FIXED_NOW, days_ago=4)),
    ]
    assert groups[0].label == t("tui.sessions.group.pinned")
    assert groups[1].label == t("tui.sessions.group.today")
    assert groups[2].label == t("tui.sessions.group.yesterday")
    assert groups[3].label == local_day_key(stamp(FIXED_NOW, days_ago=4))
    assert [row.id for row in groups[0].items] == ["ses_004"]


def test_day_labels_follow_the_language(monkeypatch: pytest.MonkeyPatch) -> None:
    from nini_cli import i18n

    key = local_day_key(stamp(FIXED_NOW))
    assert day_label(key, FIXED_NOW) == "今天"
    i18n.set_language("en", source=i18n.SOURCE_RUNTIME)
    try:
        assert day_label(key, FIXED_NOW) == "Today"
        assert day_label(PINNED_KEY, FIXED_NOW) == "Pinned"
    finally:
        # Drop the runtime override (back to the environment): leaving `zh`
        # pinned here made `test_i18n.py` order-dependent when a partial run
        # collected this file first.
        i18n.clear_language()


# --------------------------------------------------------------------- paging
def test_timeline_appends_pages_and_stops_at_the_end() -> None:
    timeline = SessionTimeline([session(i) for i in range(3)], has_more=True, cursor="c3")
    assert timeline.loaded_count() == 3
    assert timeline.cursor == "c3"
    added = timeline.add_page(
        SessionPage(
            items=[session(i) for i in range(3, 6)],
            has_more=True,
            cursor="c6",
        )
    )
    assert added == 3
    assert timeline.loaded_count() == 6
    assert timeline.cursor == "c6"
    timeline.add_page(SessionPage(items=[session(6)], has_more=False, cursor=None))
    assert timeline.has_more is False
    assert timeline.loaded_count() == 7
    assert timeline.cursor == "c6"  # a page without a cursor does not erase it


def test_timeline_dedupes_and_keeps_pinned_rows_in_their_own_block() -> None:
    first = session(1, pinned_at="2026-12-03T08:00:00Z")
    timeline = SessionTimeline([first, session(2), session(3)])
    timeline.add_page(
        SessionPage(items=[session(2), first], has_more=False)  # replayed page
    )
    assert [row.id for row in timeline.rows] == ["ses_001", "ses_002", "ses_003"]
    assert [row.id for row in timeline.pinned_rows] == ["ses_001"]


def test_deleting_a_row_keeps_the_paging_cursor() -> None:
    timeline = SessionTimeline([session(1), session(2), session(3)], has_more=True, cursor="c3")
    assert timeline.delete("ses_002") is True
    assert timeline.cursor == "c3"
    assert timeline.has_more is True
    assert [row.id for row in timeline.rows] == ["ses_001", "ses_003"]


# --------------------------------------------------------------------- search
def test_search_filters_title_project_and_id() -> None:
    timeline = SessionTimeline(
        [
            session(1, title="Web 队列与插队", cwd="/Users/me/nini"),
            session(2, title="修 TUI", cwd="/Users/me/otherproj"),
            session(3, title="别的事", cwd="/Users/me/nini"),
        ]
    )
    timeline.query = "web"
    assert [row.id for row in timeline.matches()] == ["ses_001"]
    timeline.query = "otherproj"
    assert [row.id for row in timeline.matches()] == ["ses_002"]
    timeline.query = "ses_003"
    assert [row.id for row in timeline.matches()] == ["ses_003"]
    timeline.query = ""
    assert timeline.match_count() == 3


def test_search_only_looks_at_loaded_rows() -> None:
    timeline = SessionTimeline([session(1, title="loaded")], has_more=True, cursor="c1")
    timeline.query = "not-loaded-yet"
    assert timeline.matches() == []
    assert timeline.has_more is True  # the panel offers "search older"


# ----------------------------------------------------------------- app: panel
@pytest.mark.asyncio
async def test_picker_shows_the_startup_page_without_refetching_it() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        assert len(app.store.session_order) == 30
        screen = await open_picker(app, pilot)
        assert len(screen.timeline.rows) == 30
        assert screen.timeline.has_more is True
        # Opening the panel resumes from the startup cursor: no page-one replay.
        assert client.session_page_calls == [None]  # the bootstrap page only


@pytest.mark.asyncio
async def test_scrolling_pages_30_at_a_time_until_the_end() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        assert screen.LOAD_MORE_ID in option_ids(screen)

        await screen._load_more(for_search=False)
        await pilot.pause()
        assert len(screen.timeline.rows) == 60
        assert screen.timeline.has_more is True

        await screen._load_more(for_search=False)
        await pilot.pause()
        assert len(screen.timeline.rows) == 65
        assert screen.timeline.has_more is False
        assert client.session_page_calls == [None, "30", "60"]

        await screen._load_more(for_search=False)  # nothing left: no request
        await pilot.pause()
        assert len(screen.timeline.rows) == 65
        assert client.session_page_calls == [None, "30", "60"]


@pytest.mark.asyncio
async def test_first_frame_paints_only_the_loaded_page_not_the_archive() -> None:
    client = PagedSessions(total=700)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        options = screen.query_one("#sessions-list", TimelineOptionList)
        # 30 rows + one group header + the "load older" row.
        assert options.option_count <= 40
        # Rendering that frame must not scale with the 700-session archive.
        started = time.perf_counter()
        screen._refresh_list()
        elapsed = time.perf_counter() - started
        assert elapsed < 0.25, f"timeline frame took {elapsed * 1000:.0f}ms"


@pytest.mark.asyncio
async def test_group_headers_are_rendered_and_not_selectable() -> None:
    rows = [
        session(1, now=FIXED_NOW, days_ago=0, title="today"),
        session(2, now=FIXED_NOW, days_ago=1, title="yesterday"),
    ]
    async with tui(PagedSessions(total=0), open_first=False) as (app, pilot):
        screen = SessionsScreen(rows, None, now=lambda: FIXED_NOW)
        app.push_screen(screen)
        await pilot.pause()
        text = option_text(screen)
        assert t("tui.sessions.group.today") in text
        assert t("tui.sessions.group.yesterday") in text
        options = screen.query_one("#sessions-list", TimelineOptionList)
        headers = [
            option
            for option in options.options
            if option.id is None and t("tui.sessions.group.today") in str(option.prompt)
        ]
        assert headers and all(option.disabled for option in headers)
        # Arrow keys skip the header: the first stop is a real session.
        assert screen._highlighted_id() == "ses_001"


@pytest.mark.asyncio
async def test_search_filters_loaded_rows() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        field = screen.query_one("#sessions-query", Input)
        field.value = "otherproj"
        await pilot.pause()
        matches = screen.timeline.matches()
        assert matches and all(row.project == "otherproj" for row in matches)
        assert "ses_000" not in {row.id for row in matches}


@pytest.mark.asyncio
async def test_search_older_walks_pages_until_it_finds_a_match() -> None:
    client = PagedSessions(total=65, title_overrides={62: "只在第三页出现的 needle"})
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        screen.query_one("#sessions-query", Input).value = "needle"
        await pilot.pause()
        assert screen.timeline.match_count() == 0
        assert screen.SEARCH_MORE_ID in option_ids(screen)

        await screen._load_more(for_search=True)
        await pilot.pause()
        assert [row.id for row in screen.timeline.matches()] == ["ses_062"]
        # Page 2 and page 3 were both walked (page 2 had no match).
        assert client.session_page_calls == [None, "30", "60"]


@pytest.mark.asyncio
async def test_search_older_stops_after_the_page_cap() -> None:
    client = PagedSessions(total=700)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        screen.query_one("#sessions-query", Input).value = "definitely-not-there"
        await pilot.pause()
        await screen._load_more(for_search=True)
        await pilot.pause()
        # 10 extra pages at most, and the archive is not exhausted.
        assert len(client.session_page_calls) == 1 + SessionsScreen.MAX_SEARCH_PAGES
        assert screen.timeline.has_more is True
        assert screen.CAP_ID in option_ids(screen)


@pytest.mark.asyncio
async def test_delete_removes_the_row_in_place_and_keeps_the_cursor() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        await screen._load_more(for_search=False)
        await pilot.pause()
        options = screen.query_one("#sessions-list", TimelineOptionList)
        cursor_before = screen.timeline.cursor
        options.highlighted = 2  # a few rows down
        target_id = screen._highlighted_id()
        assert target_id and target_id != "ses_000"

        screen.action_dialog_delete()
        await pilot.pause()
        assert isinstance(app.screen, ConfirmScreen)
        await pilot.press("ctrl+p")  # move from “no” to “yes”
        await pilot.press("enter")
        await settle(pilot, 0.3)

        assert client.deleted == [target_id]
        assert target_id not in {row.id for row in screen.timeline.rows}
        assert screen.timeline.cursor == cursor_before
        assert len(screen.timeline.rows) == 59
        # The highlight stayed where the reader was, not at the top of the list.
        assert screen._highlighted_id() is not None


@pytest.mark.asyncio
async def test_pressing_down_onto_the_load_row_pages_the_next_30() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        options = screen.query_one("#sessions-list", TimelineOptionList)
        options.focus()
        # Park the highlight on the row directly above "加载更早…", then step down.
        options.highlighted = options.option_count - 2
        await pilot.press("down")
        await settle(pilot, 0.2)
        assert len(screen.timeline.rows) == 60
        assert client.session_page_calls == [None, "30"]


@pytest.mark.asyncio
async def test_reaching_the_bottom_with_the_wheel_pages_the_next_30() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        options = screen.query_one("#sessions-list", TimelineOptionList)
        # The wheel moves the offset; the widget reports it once the last row is
        # in view (a stale report, delivered after the list grew, is ignored).
        options.scroll_to(y=options.max_scroll_y, animate=False)
        await pilot.pause()
        options.post_message(TimelineOptionList.NearBottom())
        await settle(pilot, 0.2)
        assert len(screen.timeline.rows) == 60
        assert client.session_page_calls == [None, "30"]


@pytest.mark.asyncio
async def test_slash_moves_focus_into_the_search_box() -> None:
    async with tui(PagedSessions(total=65), open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        await pilot.press("slash")
        await pilot.pause()
        assert screen.query_one("#sessions-query", Input).has_focus
        await pilot.press("w", "e", "b")
        await pilot.pause()
        assert screen.timeline.query == "web"


@pytest.mark.asyncio
@pytest.mark.respx(assert_all_called=False)
async def test_adapter_pages_sessions_and_counts_one_request(respx_mock: Any) -> None:
    """The picker's cursor goes over the wire as ``?limit=30&before=<cursor>``."""

    base = "http://svc.test"
    route = respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(
            200,
            json={
                "items": [{"id": "ses_1", "updated_at": "2026-12-03T10:00:00Z"}],
                "pinned": [{"id": "ses_2", "pinned_at": "2026-12-03T09:00:00Z"}],
                "has_more": True,
                "next_before": "cursor-30",
            },
        )
    )
    async with NiniClient(base, token="tok") as raw:  # noqa: SIM117
        client = NiniClientAdapter(raw)
        page = await client.page_sessions(limit=30, before="cursor-0")
    assert page["next_before"] == "cursor-30"
    assert page["has_more"] is True
    assert page["pinned"][0]["id"] == "ses_2"  # §32 pin block is carried through
    assert client.requests.get("sessions") == 1
    params = route.calls[0].request.url.params
    assert params["limit"] == "30"
    assert params["before"] == "cursor-0"


@pytest.mark.asyncio
async def test_a_service_without_cursors_shows_no_load_older_row() -> None:
    """An older service (no `page_sessions`) still opens the panel, just unpaged."""

    async with tui(fake_client(), open_first=False) as (app, pilot):
        assert app.store.session_order == ["ses_1"]
        screen = await open_picker(app, pilot)
        assert screen.LOAD_MORE_ID not in option_ids(screen)
        assert screen.timeline.has_more is False
        assert "ses_1" in option_ids(screen)


@pytest.mark.asyncio
async def test_empty_state_says_there_are_no_sessions() -> None:
    async with tui(PagedSessions(total=0), open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        assert screen.EMPTY_ID in option_ids(screen)
        assert t("tui.emptySessions") in option_text(screen)


@pytest.mark.asyncio
async def test_a_failed_page_shows_the_reason_and_a_retry_row() -> None:
    client = PagedSessions(total=65)
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        client.page_failures = 1
        await screen._load_more(for_search=False)
        await pilot.pause()
        assert screen.timeline.error
        assert screen.RETRY_ID in option_ids(screen)
        assert "sessions page failed" in option_text(screen)

        await screen._load_more(for_search=False)  # the retry succeeds
        await pilot.pause()
        assert screen.timeline.error == ""
        assert len(screen.timeline.rows) == 60


@pytest.mark.asyncio
async def test_a_pinned_session_from_the_service_is_listed_first() -> None:
    client = PagedSessions(total=40, pinned=2)
    async with tui(client, open_first=False) as (app, pilot):
        # The service keeps pinned rows out of `items`; the bootstrap merge is
        # what puts them at the top of the sidebar and the panel.
        assert app.store.session_order[:2] == ["ses_000", "ses_001"]
        screen = await open_picker(app, pilot)
        first_group = screen.timeline.groups(FIXED_NOW)[0]
        assert first_group.key == PINNED_KEY
        assert [row.id for row in first_group.items] == ["ses_000", "ses_001"]


@pytest.mark.asyncio
async def test_run_shell_maps_root_not_allowed_to_the_hint(respx_mock) -> None:
    """R4.2: the adapter turns the 403 body into `ShellCwdRefused`, not a log line.

    `!cmd` in a session whose directory is no longer writable must reach the UI
    as an actionable exception (hint + path), otherwise the user only sees an
    empty pane and a `log.debug` line.
    """
    from nini_cli.tui.client import NiniClientAdapter, ShellCwdRefused
    from nini_client import NiniClient

    base = "http://svc.test"
    respx_mock.post(f"{base}/api/pty").mock(
        return_value=httpx.Response(
            403,
            json={
                "code": "root_not_allowed",
                "message": "/tmp/gone is not inside a registered root",
                "hint": "nini workspace add /tmp/gone",
                "path": "/tmp/gone",
            },
        )
    )
    async with NiniClient(base, token="tok") as raw:  # noqa: SIM117
        client = NiniClientAdapter(raw)
        with pytest.raises(ShellCwdRefused) as caught:
            await client.run_shell("ls", cwd="/tmp/gone")
    assert caught.value.hint == "nini workspace add /tmp/gone"
    assert caught.value.path == "/tmp/gone"


# --------------------------------------------------------------- T444: scope
def scope_text(screen: SessionsScreen) -> str:
    return str(screen.query_one("#sessions-scope", Static).render())


@pytest.mark.asyncio
async def test_scope_line_names_all_projects_and_a_project() -> None:
    """The panel's range hint is painted from its scope, in both languages."""

    rows = [session(1)]
    async with tui(PagedSessions(total=0), open_first=False) as (app, pilot):
        all_scope = SessionsScreen(rows, None, now=lambda: FIXED_NOW)
        app.push_screen(all_scope)
        await pilot.pause()
        assert scope_text(all_scope) == t("tui.sessions.scope.all")

        # A project-scoped panel names the project (the i18n key the app will
        # pass once a caller opens the picker inside one project).
        scoped = SessionsScreen(rows, None, now=lambda: FIXED_NOW, scope="nini-6a44f17c")
        app.push_screen(scoped)
        await pilot.pause()
        assert scope_text(scoped) == t("tui.sessions.scope.project", name="nini-6a44f17c")

        try:
            i18n.set_language("en", source=i18n.SOURCE_RUNTIME)
            scoped.relocalize()
            all_scope.relocalize()
            await pilot.pause()
            assert scope_text(scoped) == "Project nini-6a44f17c"
            assert scope_text(all_scope) == "All projects"
        finally:
            i18n.clear_language()


@pytest.mark.asyncio
async def test_scope_line_names_the_sidebar_filter_while_the_panel_spans_all() -> None:
    rows = [session(1)]
    async with tui(PagedSessions(total=0), open_first=False) as (app, pilot):
        screen = SessionsScreen(
            rows,
            None,
            now=lambda: FIXED_NOW,
            scope_note=t("tui.sessions.scope.sidebarNote", name="nini-6a44f17c"),
        )
        app.push_screen(screen)
        await pilot.pause()
        line = scope_text(screen)
        assert line.startswith(t("tui.sessions.scope.all"))
        assert "nini-6a44f17c" in line


@pytest.mark.asyncio
async def test_initial_fetch_loads_page_one_instead_of_showing_empty() -> None:
    """Opened outside the store's scope, the panel asks for its own page one."""

    calls: list[str | None] = []

    async def loader(before: str | None) -> SessionPage:
        calls.append(before)
        return SessionPage(items=[session(1), session(2)], has_more=False)

    async with tui(PagedSessions(total=0), open_first=False) as (app, pilot):
        screen = SessionsScreen(
            [],
            None,
            loader=loader,
            has_more=True,
            initial_fetch=True,
            now=lambda: FIXED_NOW,
        )
        app.push_screen(screen)
        await pilot.pause()
        await settle(pilot, 0.15)

        assert calls == [None]
        assert [row.id for row in screen.timeline.rows] == ["ses_001", "ses_002"]
        assert screen.EMPTY_ID not in option_ids(screen)
        assert screen.LOAD_MORE_ID not in option_ids(screen)


@pytest.mark.asyncio
async def test_opening_a_cold_session_keeps_the_pump_responsive() -> None:
    """The dialog callback is sync; the snapshot fetch runs in a worker (T444).

    Textual runs a screen's result callback *on the message pump*
    (``Screen.dismiss`` → ``ResultCallback.__call__`` → ``requester.call_next``
    → ``_flush_next_callbacks`` → ``await invoke(...)``).  If that callback
    awaited the snapshot, every key, click and repaint would stall until the
    page landed — ``docs/TUI.md`` forbids exactly that ("HTTP 在事件循环的
    worker 里 await，点击处理本身没有同步重活").

    This test used to prove it by pausing and asserting the page had *not*
    landed yet, with ``snapshot_delay = 0.6`` as the only margin (T1204).
    ``Pilot.pause`` drains the pump (``_wait_for_screen``, no upper wall-clock
    bound) and then waits one idle slice; on a loaded runner that drains in
    well over 0.6 s, the page lands, and the assertion fails on **correct**
    code.  So "not yet" is now a state this test owns: the fake client's
    ``snapshot_gate`` parks the fetch until we release it, and what we assert
    about the pump is product state — the snapshot was entered from a task that
    owns a still-running app worker, not from the pump — not how long a pause
    happened to take.

    T1215 boundary — what this case does **not** cover: if the dialog callback
    awaited a *synchronous* HTTP call (a lock / one-shot request inside
    ``_align_project_for()``) before starting the worker, the snapshot would
    still park on the worker and this assertion would stay green while the pump
    had actually been blocked by that earlier call.  Pinning that layer needs the
    gate at the transport layer; this case only proves the snapshot itself is
    worker-owned.
    """

    client = PagedSessions(total=5)
    # The latch, not a delay: the fetch cannot land before ``gate.set()``.
    client.snapshot_gate = asyncio.Event()
    async with tui(client, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        pump_task: list[asyncio.Task[Any] | None] = []
        app.call_later(lambda: pump_task.append(asyncio.current_task()))
        await pilot.pause()
        screen.select("ses_001")
        await pilot.pause()

        # The dialog is already gone and the callback only *dispatched* work:
        # the snapshot is running inside an app worker when the pump has
        # drained, and the pick has already moved the "opening" state in front
        # of the request.
        assert app.screen is not screen
        in_flight = [worker for worker in app.workers if not worker.is_finished]
        assert app.opening_session == "ses_001"
        # The fetch was entered from a task that is not the message pump — the
        # product behaviour docs/TUI.md pins, observed by task identity instead
        # of by timing: an awaited-on-the-pump callback would be the pump task.
        assert pump_task and pump_task[0] is not None
        assert client.snapshot_task is not None and client.snapshot_task is not pump_task[0]
        # T1215: tie the worker to the *snapshot task*, never to its name.  A
        # renamed worker or an extra same-named background worker cannot make
        # this case red or falsely green.
        snapshot_workers = [
            worker for worker in in_flight if getattr(worker, "_task", None) is client.snapshot_task
        ]
        assert len(snapshot_workers) == 1, [
            (worker.name, getattr(worker, "_task", None) is client.snapshot_task)
            for worker in app.workers
        ]
        in_flight = snapshot_workers
        # The page is parked on the gate → the transcript cannot be there.
        assert not app.store.has_transcript("ses_001")

        # Closing a modal hands the keyboard back (`finish` → call_after_refresh),
        # exactly like a real pick: the key is handled while the fetch is parked.
        assert app.prompt.has_focus
        await pilot.press("x")
        assert "x" in app.prompt.text
        assert not app.store.has_transcript("ses_001")

        # Release the gate and let the very worker we saw finish; no sleep, no
        # re-declared timeout — completion is the worker's own end.
        client.snapshot_gate.set()
        await in_flight[0].wait()
        await pilot.pause()
        assert app.opening_session is None
        assert app.store.active_session == "ses_001"
        assert app.store.has_transcript("ses_001")
