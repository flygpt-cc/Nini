"""The sidebar's three blocks: 当前项目 / 置顶 / 时间线.

The sidebar used to be a flat two-line list of ``session_order``. It now
renders the same service data Web and mobile show, split into

* **当前项目** — sessions whose ``cwd`` is the project root (or below it),
  newest first, folded to three rows with ``＋ 还有 N 个``;
* **置顶** — ``pinned_at DESC``, hidden entirely when empty;
* **时间线** — everything else, 今天 / 昨天 / 本周 / 更早.

Mutual exclusion is the rule that keeps the ledger readable: a session appears
in **one** block only, priority ``当前项目 > 置顶 > 时间线``. Rendering owns the
split; ``store.session_order`` keeps contract §32's order untouched.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from nini_cli.i18n import t
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.models import SessionData
from nini_cli.tui.session_timeline import (
    SIDEBAR_CURRENT,
    SIDEBAR_EARLIER,
    SIDEBAR_PINNED,
    SIDEBAR_TIMELINE,
    SIDEBAR_TODAY,
    SIDEBAR_YESTERDAY,
    build_sidebar_sections,
    is_within,
    sidebar_day_bucket,
)
from nini_cli.tui.widgets import SessionList
from test_tui_app import FakeClient, settle
from textual.widgets import Input

ROOT = "/Users/me/nini"
OTHER = "/Users/me/otherproj"


# --------------------------------------------------------------------- helpers
def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def wire(
    session_id: str,
    *,
    title: str = "",
    cwd: str = ROOT,
    minutes_ago: int = 0,
    days_ago: int = 0,
    pinned_at: str | None = None,
) -> dict[str, Any]:
    now = datetime.now(UTC)
    when = now - timedelta(minutes=minutes_ago, days=days_ago)
    return {
        "id": session_id,
        "title": title or session_id,
        "status": "idle",
        "model": "echo",
        "cwd": cwd,
        "created_at": iso(when),
        "updated_at": iso(when),
        "pinned_at": pinned_at,
    }


def row_ids(widget: SessionList, section: str | None = None) -> list[str]:
    return [
        row.id
        for row in widget._rows
        if row.kind == "session" and (section is None or row.section == section)
    ]


def row_titles(widget: SessionList) -> list[str]:
    return [row.title for row in widget._rows if row.kind == "session"]


def action_rows(widget: SessionList) -> list[Any]:
    return [row for row in widget._rows if row.kind == "action"]


def line_of(widget: SessionList, **predicate: Any) -> int:
    """First line of the single row matching every predicate (tests only)."""

    index = next(
        i
        for i, row in enumerate(widget._rows)
        if all(getattr(row, key) == value for key, value in predicate.items())
    )
    return widget.line_offset(index)


class PinnableFake(FakeClient):
    """Advertises contract §32 pin and records (optionally failing) calls."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.pinned: list[tuple[str, bool]] = []
        self.pin_fails = False

    async def info(self) -> dict[str, Any]:
        return {
            "workspace": "/tmp/nini-ws",
            "protocol": 1,
            "version": "test",
            "capabilities": ["sessions", "sessions.pin"],
        }

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> dict[str, Any]:
        self.pinned.append((session_id, pinned))
        if self.pin_fails:
            raise RuntimeError("pin rejected")
        row = next(item for item in self.sessions if item["id"] == session_id)
        row["pinned_at"] = "2026-12-04T10:00:00Z" if pinned else None
        return dict(row)


class RenamingFake(FakeClient):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.renamed: list[tuple[str, str]] = []
        self.rename_fails = False

    async def update_session(self, session_id: str, *, title: str | None = None) -> dict[str, Any]:
        self.renamed.append((session_id, title or ""))
        if self.rename_fails:
            raise RuntimeError("rename rejected")
        row = next(item for item in self.sessions if item["id"] == session_id)
        row["title"] = title or row["title"]
        return dict(row)


class PagedFake(FakeClient):
    """Reports ``has_more`` so the search hint row has something to say."""

    async def page_sessions(self, limit: int = 30, before: str | None = None) -> dict[str, Any]:
        return {"pinned": [], "items": [dict(item) for item in self.sessions], "has_more": True}


class SidebarApp:
    """Run the real app at 120×40 with an explicit project root."""

    def __init__(self, client: FakeClient, *, root: str = ROOT, open_first: bool = True) -> None:
        self.app = NiniTUIApp(
            client=client,
            keymap=Keymap.default(),
            workspace_root=root,
            reconnect_initial=0.05,
            flush_interval=0.02,
        )
        self.open_first = open_first

    async def __aenter__(self) -> tuple[NiniTUIApp, Any]:
        self._ctx = self.app.run_test(size=(120, 40))
        pilot = await self._ctx.__aenter__()
        await self.app.wait_bootstrap()
        await pilot.pause()
        if self.open_first and self.app.store.session_order:
            await self.app.open_session(self.app.store.session_order[0])
            await pilot.pause()
        return self.app, pilot

    async def __aexit__(self, *exc: Any) -> None:
        await self._ctx.__aexit__(*exc)


# ------------------------------------------------------------------ pure rules
def test_is_within_matches_the_root_and_its_children_only() -> None:
    assert is_within(ROOT, ROOT)
    assert is_within(ROOT + "/sub", ROOT)
    assert is_within(ROOT + "/", ROOT)
    assert not is_within("/Users/me/nini2", ROOT)  # prefix, not a child
    assert not is_within("", ROOT)
    assert not is_within(ROOT, "")


def test_day_bucket_reuses_the_local_calendar() -> None:
    now = datetime.now(UTC)
    # "Yesterday" is a *local calendar* day, so derive it from `now`'s local date
    # instead of subtracting a fixed offset: `now - 1d 2h` lands two days back
    # whenever the wall clock is before 02:00 and would read as 本周, not 昨天.
    yesterday = (now.astimezone() - timedelta(days=1)).replace(
        hour=12, minute=0, second=0, microsecond=0
    )
    assert sidebar_day_bucket(iso(now), now) == SIDEBAR_TODAY
    assert sidebar_day_bucket(iso(yesterday.astimezone(UTC)), now) == SIDEBAR_YESTERDAY
    assert sidebar_day_bucket(iso(now - timedelta(days=40)), now) == SIDEBAR_EARLIER
    assert sidebar_day_bucket("not a timestamp", now) == SIDEBAR_EARLIER


def test_sections_are_current_then_pinned_then_timeline() -> None:
    now = datetime.now(UTC)
    rows = [
        SessionData.from_wire(wire("root_a", cwd=ROOT, minutes_ago=1)),
        SessionData.from_wire(wire("root_b", cwd=ROOT + "/docs", minutes_ago=3)),
        SessionData.from_wire(
            wire("pinned", cwd=OTHER, minutes_ago=9, pinned_at=iso(now - timedelta(minutes=2)))
        ),
        SessionData.from_wire(wire("today", cwd=OTHER, minutes_ago=4)),
        SessionData.from_wire(wire("yesterday", cwd=OTHER, days_ago=1)),
    ]
    groups = build_sidebar_sections(rows, ROOT, now=now)
    assert [group.section for group in groups] == [
        SIDEBAR_CURRENT,
        SIDEBAR_PINNED,
        SIDEBAR_TIMELINE,
        SIDEBAR_TIMELINE,
    ]
    assert [group.key for group in groups] == [
        SIDEBAR_CURRENT,
        SIDEBAR_PINNED,
        SIDEBAR_TODAY,
        SIDEBAR_YESTERDAY,
    ]
    assert [row.id for row in groups[0].items] == ["root_a", "root_b"]
    assert groups[0].detail == ROOT
    assert [row.id for row in groups[2].items] == ["today"]


def test_a_session_appears_in_exactly_one_section() -> None:
    now = datetime.now(UTC)
    both = SessionData.from_wire(
        wire("both", cwd=ROOT, minutes_ago=1, pinned_at=iso(now - timedelta(minutes=1)))
    )
    groups = build_sidebar_sections([both], ROOT, now=now)
    flat = [row.id for group in groups for row in group.items]
    assert flat == ["both"]
    assert groups[0].section == SIDEBAR_CURRENT


def test_no_root_means_no_current_project_block() -> None:
    rows = [SessionData.from_wire(wire("root_a", cwd=ROOT, minutes_ago=1))]
    groups = build_sidebar_sections(rows, "", now=datetime.now(UTC))
    assert [group.section for group in groups] == [SIDEBAR_TIMELINE]


# --------------------------------------------------------------- rendering
@pytest.mark.asyncio
async def test_sidebar_renders_the_three_blocks_in_order() -> None:
    pinned_at = iso(datetime.now(UTC) - timedelta(minutes=2))
    fake = FakeClient(
        sessions=[
            wire("root_a", title="修 sidebar 三段式", cwd=ROOT, minutes_ago=1),
            wire("root_b", title="上下文预算修复", cwd=ROOT + "/docs", minutes_ago=3),
            wire("pinned", title="relay 断线排查", cwd=OTHER, minutes_ago=9, pinned_at=pinned_at),
            wire("today", title="远程控制三端架构", cwd=OTHER, minutes_ago=4),
            wire("yesterday", title="Fav-boundary-1.3 克隆", cwd=OTHER, days_ago=1),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        headers = [row.title for row in widget._rows if row.kind == "header"]
        assert headers[0] == t("tui.sidebar.current")
        assert t("tui.sidebar.pinned") in headers
        assert t("tui.sidebar.timeline") in headers
        assert headers.index(t("tui.sidebar.current")) < headers.index(t("tui.sidebar.pinned"))
        assert headers.index(t("tui.sidebar.pinned")) < headers.index(t("tui.sidebar.timeline"))

        assert row_ids(widget, SIDEBAR_CURRENT) == ["root_a", "root_b"]
        assert row_ids(widget, SIDEBAR_PINNED) == ["pinned"]
        assert row_ids(widget, SIDEBAR_TIMELINE) == ["today", "yesterday"]
        assert row_titles(widget) == [
            "修 sidebar 三段式",
            "上下文预算修复",
            "relay 断线排查",
            "远程控制三端架构",
            "Fav-boundary-1.3 克隆",
        ]
        # The current-project header carries the root on its second line.
        first = widget.render_line(0).text
        assert t("tui.sidebar.current") in first
        assert ROOT in widget.render_line(1).text


@pytest.mark.asyncio
async def test_current_project_and_pinned_session_is_rendered_once() -> None:
    pinned_at = iso(datetime.now(UTC))
    fake = FakeClient(
        sessions=[
            wire("both", title="既是当前项目又置顶", cwd=ROOT, minutes_ago=1, pinned_at=pinned_at),
            wire("plain", title="普通", cwd=OTHER, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        assert [row.id for row in widget._rows if row.kind == "session"].count("both") == 1
        assert row_ids(widget, SIDEBAR_CURRENT) == ["both"]
        assert row_ids(widget, SIDEBAR_PINNED) == []


@pytest.mark.asyncio
async def test_current_project_folds_to_three_and_expands_on_click() -> None:
    fake = FakeClient(
        sessions=[
            wire(f"root_{index}", title=f"会话 {index}", cwd=ROOT, minutes_ago=index)
            for index in range(5)
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        assert len(row_ids(widget, SIDEBAR_CURRENT)) == 3
        more = next(row for row in action_rows(widget) if row.action == "expand:current")
        assert more.title == t("tui.sidebar.more", n=2)

        await pilot.click(widget, offset=(4, line_of(widget, action="expand:current")))
        await settle(pilot, 0.05)
        assert len(row_ids(widget, SIDEBAR_CURRENT)) == 5
        collapse = next(row for row in action_rows(widget) if row.action == "collapse:current")
        assert collapse.title == t("tui.sidebar.less")

        await pilot.click(widget, offset=(4, line_of(widget, action="collapse:current")))
        await settle(pilot, 0.05)
        assert len(row_ids(widget, SIDEBAR_CURRENT)) == 3

        # The "new session here" row is always the last row of the block.
        assert any(row.action == "new-here" for row in action_rows(widget))


@pytest.mark.asyncio
async def test_new_session_here_creates_a_session() -> None:
    fake = FakeClient(sessions=[wire("a", title="A", cwd=ROOT, minutes_ago=1)])
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        assert any(row.action == "new-here" for row in action_rows(widget))
        await pilot.click(widget, offset=(4, line_of(widget, action="new-here")))
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]


@pytest.mark.asyncio
async def test_keyboard_cursor_row_has_a_visible_highlight() -> None:
    fake = FakeClient(
        sessions=[
            wire("a", title="A", cwd=ROOT, minutes_ago=1),
            wire("b", title="B", cwd=ROOT, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        widget.focus()
        await pilot.press("down")
        await pilot.pause()
        strip = widget.render_line(widget.line_offset(widget.cursor))
        assert strip.text.startswith("▏")
        from nini_cli.tui import palette as pal
        from rich.color import Color

        backgrounds = {
            segment.style.bgcolor
            for segment in strip
            if segment.style is not None and segment.style.bgcolor is not None
        }
        assert Color.parse(pal.HOVER) in backgrounds


@pytest.mark.asyncio
async def test_clicking_a_section_header_does_nothing() -> None:
    fake = FakeClient(
        sessions=[
            wire("a", title="A", cwd=ROOT, minutes_ago=1),
            wire("b", title="B", cwd=ROOT, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        assert app.store.active_session == "a"
        await pilot.click(widget, offset=(4, 0))  # the 当前项目 header
        await settle(pilot, 0.1)
        assert app.store.active_session == "a"


# ---------------------------------------------------------------- keyboard
@pytest.mark.asyncio
async def test_keyboard_moves_between_sessions_and_skips_headers() -> None:
    fake = FakeClient(
        sessions=[
            wire("a", title="A", cwd=ROOT, minutes_ago=1),
            wire("b", title="B", cwd=ROOT, minutes_ago=2),
            wire("c", title="C", cwd=OTHER, minutes_ago=3),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        widget.focus()
        await pilot.pause()
        assert widget._rows[widget.cursor].id == "a"
        assert widget._rows[widget.cursor].kind == "session"

        await pilot.press("down")
        await pilot.pause()
        assert widget._rows[widget.cursor].id == "b"
        assert widget._rows[widget.cursor].kind == "session"

        await pilot.press("down")
        await pilot.pause()
        # C is below the 置顶-less 时间线 header: the cursor skipped it.
        assert widget._rows[widget.cursor].id == "c"

        await pilot.press("home")
        await pilot.pause()
        assert widget._rows[widget.cursor].id == "a"

        await pilot.press("end")
        await pilot.pause()
        assert widget._rows[widget.cursor].id == "c"

        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.store.active_session == "c"


@pytest.mark.asyncio
async def test_clicking_a_session_row_switches_session() -> None:
    fake = FakeClient(
        sessions=[
            wire("a", title="A", cwd=ROOT, minutes_ago=1),
            wire("b", title="B", cwd=ROOT, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        await pilot.click(widget, offset=(4, widget.line_offset(widget.row_index("b"))))
        await settle(pilot, 0.25)
        assert app.store.active_session == "b"


# --------------------------------------------------------------------- pin
@pytest.mark.asyncio
async def test_pin_entry_is_hidden_without_the_capability_bit() -> None:
    fake = FakeClient(sessions=[wire("a", title="A", cwd=ROOT, minutes_ago=1)])
    async with SidebarApp(fake) as (app, pilot):
        assert app.pin_capable() is False
        widget = app.query_one(SessionList)
        assert not [row for row in action_rows(widget) if row.action == "pin:toggle"]


@pytest.mark.asyncio
async def test_pin_entry_calls_set_pin_and_updates_the_blocks() -> None:
    fake = PinnableFake(sessions=[wire("a", title="A", cwd=OTHER, minutes_ago=1)])
    async with SidebarApp(fake, root="") as (app, pilot):
        widget = app.query_one(SessionList)
        assert app.pin_capable() is True
        entry = next(row for row in action_rows(widget) if row.action == "pin:toggle")
        assert entry.title == t("tui.sidebar.pin")

        await pilot.click(widget, offset=(4, line_of(widget, action="pin:toggle")))
        await settle(pilot, 0.2)
        assert fake.pinned == [("a", True)]
        assert app.store.sessions["a"].pinned is True
        assert row_ids(widget, SIDEBAR_PINNED) == ["a"]
        assert next(row.title for row in action_rows(widget) if row.action == "pin:toggle") == t(
            "tui.sidebar.unpin"
        )


@pytest.mark.asyncio
async def test_a_failed_pin_rolls_the_row_back() -> None:
    fake = PinnableFake(sessions=[wire("a", title="A", cwd=OTHER, minutes_ago=1)])
    fake.pin_fails = True
    async with SidebarApp(fake, root="") as (app, pilot):
        before = len(app._notifications)
        widget = app.query_one(SessionList)
        await pilot.click(widget, offset=(4, line_of(widget, action="pin:toggle")))
        await settle(pilot, 0.2)
        assert app.store.sessions["a"].pinned is False
        assert len(app._notifications) == before + 1
        assert row_ids(widget, SIDEBAR_PINNED) == []


@pytest.mark.asyncio
async def test_leader_s_toggles_the_pin_from_the_keyboard() -> None:
    fake = PinnableFake(sessions=[wire("a", title="A", cwd=OTHER, minutes_ago=1)])
    async with SidebarApp(fake, root="") as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("s")
        await settle(pilot, 0.2)
        assert fake.pinned == [("a", True)]
        await pilot.press("ctrl+x")
        await pilot.press("s")
        await settle(pilot, 0.2)
        assert fake.pinned == [("a", True), ("a", False)]


# ------------------------------------------------------------------ search
@pytest.mark.asyncio
async def test_search_filters_loaded_rows_and_esc_clears() -> None:
    fake = FakeClient(
        sessions=[
            wire("alpha", title="alpha 会话", cwd=ROOT, minutes_ago=1),
            wire("beta", title="beta 会话", cwd=ROOT, minutes_ago=2),
            wire("gamma", title="gamma 会话", cwd=OTHER, minutes_ago=3),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        await pilot.press("ctrl+f")
        await pilot.pause()
        field = app.sidebar.query_one("#session-search", Input)
        assert field.display is True
        assert app.focused is field

        await pilot.press("b", "e", "t")
        await settle(pilot, 0.05)
        assert row_titles(app.query_one(SessionList)) == ["beta 会话"]
        assert t("tui.sidebar.searchStatus", query="bet", count=1) == app.sidebar.footer_text

        await pilot.press("escape")
        await settle(pilot, 0.05)
        assert len(row_titles(app.query_one(SessionList))) == 3
        assert field.display is False
        assert app.sidebar.search_text == ""


@pytest.mark.asyncio
async def test_search_says_older_sessions_are_not_loaded() -> None:
    fake = PagedFake(
        sessions=[
            wire("alpha", title="alpha 会话", cwd=OTHER, minutes_ago=1),
            wire("beta", title="beta 会话", cwd=OTHER, minutes_ago=2),
        ]
    )
    async with SidebarApp(fake) as (app, pilot):
        await pilot.press("ctrl+f")
        await pilot.press("a", "l")
        await settle(pilot, 0.05)
        widget = app.query_one(SessionList)
        older = [row for row in action_rows(widget) if row.action == "search:older"]
        assert older and older[0].title == t("tui.sidebar.searchOlder")


@pytest.mark.asyncio
async def test_search_with_no_match_says_so() -> None:
    fake = FakeClient(sessions=[wire("alpha", title="alpha 会话", cwd=OTHER, minutes_ago=1)])
    async with SidebarApp(fake) as (app, pilot):
        await pilot.press("ctrl+f")
        await pilot.press("z", "z", "z")
        await settle(pilot, 0.05)
        widget = app.query_one(SessionList)
        assert row_titles(widget) == []
        assert any(row.section == "empty" for row in widget._rows)
        assert t("tui.sessions.noMatch") in [row.title for row in widget._rows]


@pytest.mark.asyncio
@pytest.mark.respx(assert_all_called=False)
async def test_adapter_set_pin_uses_the_contract_route(respx_mock: Any) -> None:
    """Pin/unpin go over the documented §32 route; the SDK has no typed method yet."""

    import httpx
    from nini_cli.tui.client import NiniClientAdapter
    from nini_client import NiniClient

    base = "http://svc.test"
    pin = respx_mock.post(f"{base}/api/sessions/ses_1/pin").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "session": {"id": "ses_1", "pinned_at": "2026-12-04T10:00:00Z"}}
        )
    )
    unpin = respx_mock.delete(f"{base}/api/sessions/ses_1/pin").mock(
        return_value=httpx.Response(200, json={"ok": True, "session": {"id": "ses_1"}})
    )
    async with NiniClient(base, token="tok") as raw:  # noqa: SIM117
        client = NiniClientAdapter(raw)
        pinned = await client.set_pin("ses_1", pinned=True)
        unpinned = await client.set_pin("ses_1", pinned=False)
    assert pinned["pinned_at"] == "2026-12-04T10:00:00Z"
    assert unpinned["id"] == "ses_1"
    assert pin.called and unpin.called


# ------------------------------------------------------------------ rename
@pytest.mark.asyncio
async def test_rename_goes_through_update_session() -> None:
    fake = RenamingFake(sessions=[wire("a", title="旧标题", cwd=ROOT, minutes_ago=1)])
    async with SidebarApp(fake) as (app, pilot):
        await pilot.press("ctrl+r")
        await pilot.pause()
        field = app.screen.query_one("#rename-input", Input)
        field.value = "新标题"
        await pilot.press("enter")
        await settle(pilot, 0.25)
        assert fake.renamed == [("a", "新标题")]
        assert app.store.sessions["a"].title == "新标题"
        assert "新标题" in app.sidebar.titles


@pytest.mark.asyncio
async def test_rename_without_a_client_method_only_toasts() -> None:
    fake = FakeClient(sessions=[wire("a", title="旧标题", cwd=ROOT, minutes_ago=1)])
    async with SidebarApp(fake) as (app, pilot):
        before = len(app._notifications)
        await pilot.press("ctrl+r")
        await pilot.pause()
        field = app.screen.query_one("#rename-input", Input)
        field.value = "假成功"
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert app.store.sessions["a"].title == "旧标题"
        assert app.sidebar.titles == ["旧标题"]
        assert len(app._notifications) == before + 1
