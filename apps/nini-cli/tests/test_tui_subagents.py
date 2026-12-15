"""Subagent folding in the session picker (N140).

The TUI never becomes a control surface for subagents: it folds a parent's
children under it, opens a child **read-only**, and leaves starting/stopping to
the agent itself.  These tests cover the pure model (badge / timeline filter /
meta) and the real screen driven through Textual's pilot:

* parent badge ``↳ N`` (``↳ N · k▸`` while running, nothing for 0 / no summary);
* expand / collapse with ``tab``/``→``/``←`` and the child rows it paints;
* ``enter`` on a child opens a read-only transcript with a breadcrumb, and
  ``esc`` returns to the parent;
* a pinned child stays in the pin block with a ``↳`` mark; children never join
  the timeline groups;
* lazy ``/children`` behind more than five rows (and a retry row on failure).
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from nini_cli.tui.models import SessionData, SubagentChild, SubagentSummary
from nini_cli.tui.session_timeline import (
    INLINE_CHILD_LIMIT,
    SessionTimeline,
    child_meta,
    format_span,
)
from nini_cli.tui.store import TuiStore
from nini_cli.tui.widgets import ConfirmScreen, SessionsScreen, TimelineOptionList
from support import (
    UngatedFakeClient,
    settle,
    tui,
)

FIXED_NOW = datetime(2026, 12, 3, 12, 0, tzinfo=UTC)


# --------------------------------------------------------------------- helpers
def iso(minutes_ago: int = 0) -> str:
    moment = FIXED_NOW - timedelta(minutes=minutes_ago)
    return moment.isoformat().replace("+00:00", "Z")


def summary(
    total: int,
    *,
    running: int = 0,
    children: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "total": total,
        "running": running,
        "descendants": total,
        "children": children or [],
    }


def child(
    cid: str,
    label: str = "explore",
    *,
    status: str = "done",
    tool_calls: int = 0,
    started_minutes_ago: int = 10,
    finished_minutes_ago: int | None = 9,
) -> dict[str, Any]:
    return {
        "id": cid,
        "label": label,
        "status": status,
        "tool_calls": tool_calls,
        "started_at": iso(started_minutes_ago),
        "finished_at": iso(finished_minutes_ago) if finished_minutes_ago is not None else None,
    }


def root_row(
    rid: str = "ses_root",
    *,
    title: str = "父会话",
    pin: str | None = None,
    sub: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": rid,
        "title": title,
        "status": "idle",
        "cwd": "/Users/me/nini",
        "updated_at": iso(0),
        "pinned_at": pin,
        "subagent_summary": sub,
    }


def child_row(
    cid: str,
    parent: str = "ses_root",
    *,
    label: str = "explore",
    pin: str | None = None,
) -> dict[str, Any]:
    return {
        "id": cid,
        "title": f"{label} · 子会话",
        "status": "idle",
        "cwd": "/Users/me/nini",
        "updated_at": iso(5),
        "pinned_at": pin,
        "parent_id": parent,
        "kind": "subagent",
        "label": label,
    }


class SubagentFake(UngatedFakeClient):
    """FakeClient + ``GET /api/sessions/{id}/children`` and failure injection."""

    def __init__(
        self,
        sessions: list[dict[str, Any]],
        children_map: dict[str, list[dict[str, Any]]] | None = None,
    ) -> None:
        super().__init__(sessions=sessions, messages=[], last_seq=1)
        self.children_map = children_map or {}
        self.child_calls: list[str] = []
        self.children_fail = False

    async def session_children(self, session_id: str) -> list[dict[str, Any]]:
        self.child_calls.append(session_id)
        if self.children_fail:
            raise RuntimeError("children failed")
        return [dict(item) for item in self.children_map.get(session_id, [])]


def option_ids(screen: SessionsScreen) -> list[str]:
    options = screen.query_one("#sessions-list", TimelineOptionList)
    return [str(option.id) for option in options.options if getattr(option, "id", None) is not None]


def option_text(screen: SessionsScreen) -> str:
    options = screen.query_one("#sessions-list", TimelineOptionList)
    return "\n".join(str(option.prompt) for option in options.options)


async def open_picker(app: Any, pilot: Any) -> SessionsScreen:
    app._open_sessions()
    await pilot.pause()
    screen = app.screen
    assert isinstance(screen, SessionsScreen)
    return screen


def highlight(screen: SessionsScreen, option_id: str) -> None:
    options = screen.query_one("#sessions-list", TimelineOptionList)
    for position in range(options.option_count):
        if str(getattr(options.get_option_at_index(position), "id", "") or "") == option_id:
            options.highlighted = position
            return
    raise AssertionError(f"{option_id} not in {option_ids(screen)}")


# --------------------------------------------------------------- badge (model)
def test_badge_counts_and_running_marker() -> None:
    assert SubagentSummary.from_wire({"total": 0}) is None  # 0 → no fold at all
    assert SubagentSummary(total=0).badge == ""
    assert SubagentSummary(total=1).badge == "↳ 1"
    assert SubagentSummary(total=3).badge == "↳ 3"
    assert SubagentSummary(total=3, running=1).badge == "↳ 3 · 1▸"
    assert SubagentSummary(total=7, running=0).badge == "↳ 7"


def test_session_without_summary_has_no_badge_and_is_not_a_parent() -> None:
    plain = SessionData.from_wire({"id": "ses_plain"})
    assert plain.subagent_summary is None
    assert plain.child_badge == ""
    assert plain.is_subagent is False
    parent = SessionData.from_wire(
        {"id": "p", "subagent_summary": summary(2, children=[child("c1")])}
    )
    assert parent.child_badge == "↳ 2"
    assert parent.is_subagent is False


def test_child_meta_joins_label_status_duration_and_tools() -> None:
    item = SubagentChild.from_wire(child("c1", "explore", status="done", tool_calls=14))
    assert item is not None
    meta = child_meta(item, FIXED_NOW)
    assert meta.startswith("explore · ")
    assert "14 次工具" in meta
    assert "1m 00s" in meta  # 10m ago → 9m ago
    assert format_span(3000) == "3s"
    assert format_span(95000) == "1m 35s"


def test_store_keeps_the_subagent_fields() -> None:
    store = TuiStore()
    store.set_sessions(
        [
            root_row(sub=summary(2, running=1, children=[child("c1", status="running")])),
            child_row("c1"),
        ]
    )
    parent = store.sessions["ses_root"]
    assert parent.parent_id is None
    assert parent.subagent_summary is not None
    assert parent.subagent_summary.total == 2
    assert parent.subagent_summary.running == 1
    folded = store.sessions["c1"]
    assert folded.parent_id == "ses_root"
    assert folded.kind == "subagent"
    assert folded.label == "explore"
    assert folded.is_subagent is True


def test_kind_alone_marks_a_row_as_a_subagent() -> None:
    row = SessionData.from_wire({"id": "c", "kind": "subagent", "label": "plan"})
    assert row.parent_id is None
    assert row.is_subagent is True
    assert SessionTimeline([row]).loaded_count() == 0


# ------------------------------------------------------------------- timeline
def test_non_pinned_child_never_joins_the_timeline() -> None:
    root = SessionData.from_wire(root_row())
    folded = SessionData.from_wire(child_row("ses_child"))
    timeline = SessionTimeline([root, folded])
    assert [row.id for row in timeline.items] == ["ses_root"]
    assert timeline.loaded_count() == 1
    assert [row.id for group in timeline.groups(FIXED_NOW) for row in group.items] == ["ses_root"]


def test_pinned_child_stays_in_the_pin_block() -> None:
    root = SessionData.from_wire(root_row())
    pinned_child = SessionData.from_wire(child_row("ses_child", pin=iso(1)))
    timeline = SessionTimeline([root, pinned_child])
    pinned = timeline.pinned_rows
    assert [row.id for row in pinned] == ["ses_child"]
    assert pinned[0].is_subagent is True
    assert [row.id for row in timeline.items] == ["ses_root"]


# ------------------------------------------------------------- parent-row text
@pytest.mark.asyncio
async def test_parent_row_shows_badge_and_child_marker_in_pin_block() -> None:
    root = SessionData.from_wire(
        root_row(sub=summary(3, running=1, children=[child("c1", status="running")]))
    )
    pinned_child = SessionData.from_wire(child_row("ses_child", pin=iso(1)))
    plain = SessionData.from_wire(
        {"id": "ses_plain", "title": "无子代理", "updated_at": iso(2), "cwd": "/tmp/x"}
    )
    async with tui(SubagentFake([root_row()]), open_first=False) as (app, pilot):
        screen = SessionsScreen([root, pinned_child, plain], None, now=lambda: FIXED_NOW)
        app.push_screen(screen)
        await pilot.pause()
        text = option_text(screen)
        assert "↳ 3 · 1▸" in text  # badge on the parent
        assert "↳" in text  # the pinned child's own marker
        assert "ses_child" in option_ids(screen)  # pinned child stays visible


@pytest.mark.asyncio
async def test_a_parent_without_summary_does_not_expand() -> None:
    plain = SessionData.from_wire({"id": "ses_plain", "title": "普通会话", "updated_at": iso(0)})
    async with tui(SubagentFake([{"id": "ses_1"}]), open_first=False) as (app, pilot):
        screen = SessionsScreen([plain], None, now=lambda: FIXED_NOW)
        app.push_screen(screen)
        await pilot.pause()
        assert screen._parent_of("ses_plain") is None
        screen.action_expand()
        await pilot.pause()
        assert "↳" not in option_text(screen)
        assert option_ids(screen) == ["ses_plain"]


# --------------------------------------------------------- expand / collapse
@pytest.mark.asyncio
async def test_tab_expands_children_and_tab_collapses_them() -> None:
    root = SessionData.from_wire(
        root_row(
            sub=summary(
                2,
                children=[
                    child(
                        "c1",
                        "explore",
                        status="running",
                        tool_calls=2,
                        finished_minutes_ago=None,
                    ),
                    child("c2", "plan"),
                ],
            )
        )
    )
    async with tui(SubagentFake([root_row()]), open_first=False) as (app, pilot):
        screen = SessionsScreen([root], None, now=lambda: FIXED_NOW)
        app.push_screen(screen)
        await pilot.pause()
        assert "c1" not in option_ids(screen)

        highlight(screen, "ses_root")
        await pilot.press("tab")
        await pilot.pause()
        ids = option_ids(screen)
        assert "c1" in ids and "c2" in ids
        text = option_text(screen)
        assert "explore" in text and "运行中" in text and "2 次工具" in text

        # Highlight a child, then tab collapses the whole block.
        highlight(screen, "c1")
        await pilot.press("tab")
        await pilot.pause()
        assert "c1" not in option_ids(screen)
        assert screen._highlighted_id() == "ses_root"


@pytest.mark.asyncio
async def test_right_expands_and_left_collapses() -> None:
    root = SessionData.from_wire(root_row(sub=summary(1, children=[child("c1", "explore")])))
    async with tui(SubagentFake([root_row()]), open_first=False) as (app, pilot):
        screen = SessionsScreen([root], None, now=lambda: FIXED_NOW)
        app.push_screen(screen)
        await pilot.pause()
        highlight(screen, "ses_root")
        await pilot.press("right")
        await pilot.pause()
        assert "c1" in option_ids(screen)
        await pilot.press("left")
        await pilot.pause()
        assert "c1" not in option_ids(screen)


@pytest.mark.asyncio
async def test_up_and_down_move_between_children() -> None:
    root = SessionData.from_wire(
        root_row(
            sub=summary(
                3,
                children=[child("c1", "explore"), child("c2", "plan"), child("c3", "review")],
            )
        )
    )
    async with tui(SubagentFake([root_row()]), open_first=False) as (app, pilot):
        screen = SessionsScreen([root], None, now=lambda: FIXED_NOW)
        app.push_screen(screen)
        await pilot.pause()
        highlight(screen, "ses_root")
        await pilot.press("tab")
        await pilot.pause()
        assert screen._highlighted_id() == "ses_root"
        await pilot.press("down")
        await pilot.pause()
        assert screen._highlighted_id() == "c1"
        await pilot.press("down")
        await pilot.pause()
        assert screen._highlighted_id() == "c2"


# ------------------------------------------------------- read-only child view
@pytest.mark.asyncio
async def test_enter_on_a_child_opens_it_read_only_and_esc_returns_to_parent() -> None:
    sessions = [
        root_row(sub=summary(2, children=[child("ses_c1", "explore"), child("ses_c2", "plan")])),
        child_row("ses_c1", label="explore"),
        child_row("ses_c2", label="plan"),
    ]
    async with tui(SubagentFake(sessions), open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        highlight(screen, "ses_root")
        await pilot.press("tab")
        await pilot.pause()

        highlight(screen, "ses_c1")
        await pilot.press("enter")
        await settle(pilot, 0.3)

        assert app.readonly is True
        assert app.store.active_session == "ses_c1"
        assert app.prompt.read_only is True
        assert app.readonly_crumb == "父会话 › explore"
        banner = app.query_one("#readonly-banner")
        assert banner.display is True
        assert "只读（子代理）" in str(banner.content)

        # Typing / sending is refused instead of reaching the service.
        app.action_submit()
        await pilot.pause()
        assert client_prompts(app) == []

        await pilot.press("escape")
        await settle(pilot, 0.3)
        assert app.readonly is False
        assert app.store.active_session == "ses_root"
        assert app.prompt.read_only is False


def client_prompts(app: Any) -> list[tuple[str, str]]:
    client = getattr(app, "_client", None)
    return list(getattr(client, "prompts", []) or [])


@pytest.mark.asyncio
async def test_clicking_a_child_row_also_opens_read_only() -> None:
    sessions = [
        root_row(sub=summary(1, children=[child("ses_c1", "explore")])),
        child_row("ses_c1", label="explore"),
    ]
    async with tui(SubagentFake(sessions), open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        highlight(screen, "ses_root")
        screen.action_expand()
        await pilot.pause()
        screen.select("ses_c1")
        await settle(pilot, 0.3)
        assert app.readonly is True
        assert app.store.active_session == "ses_c1"


@pytest.mark.asyncio
async def test_selecting_a_pinned_child_opens_read_only() -> None:
    sessions = [root_row(), child_row("ses_child", label="explore", pin=iso(1))]
    async with tui(SubagentFake(sessions), open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        assert "ses_child" in option_ids(screen)
        screen.select("ses_child")
        await settle(pilot, 0.3)
        assert app.readonly is True
        assert app.store.active_session == "ses_child"
        assert app.readonly_crumb == "父会话 › explore"


# ------------------------------------------------------------ lazy /children
@pytest.mark.asyncio
async def test_expanding_more_than_five_fetches_children_and_caps_inline_rows() -> None:
    full = [child(f"c{i}", f"agent{i}", tool_calls=i) for i in range(8)]
    sessions = [root_row(sub=summary(8, children=[child("c0", "agent0"), child("c1", "agent1")]))]
    fake = SubagentFake(sessions, children_map={"ses_root": full})
    async with tui(fake, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        highlight(screen, "ses_root")
        await pilot.press("tab")
        await settle(pilot, 0.3)
        assert fake.child_calls == ["ses_root"]
        assert len(screen._children["ses_root"]) == 8
        # First five inline, then a "view all" row.
        shown = [cid for cid in option_ids(screen) if cid.startswith("c")]
        assert shown == [f"c{i}" for i in range(INLINE_CHILD_LIMIT)]
        assert f"{SessionsScreen.CHILD_MORE_PREFIX}ses_root" in option_ids(screen)


@pytest.mark.asyncio
async def test_small_summary_sample_expands_without_a_request() -> None:
    sessions = [
        root_row(
            sub=summary(
                2,
                children=[child("ses_c1", "explore"), child("ses_c2", "plan")],
            )
        )
    ]
    fake = SubagentFake(sessions)
    async with tui(fake, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        highlight(screen, "ses_root")
        await pilot.press("tab")
        await pilot.pause()
        assert fake.child_calls == []
        assert "ses_c1" in option_ids(screen) and "ses_c2" in option_ids(screen)


@pytest.mark.asyncio
async def test_a_failed_children_request_shows_one_retry_row() -> None:
    sessions = [root_row(sub=summary(8, children=[child("c0", "agent0")]))]
    full = [child(f"c{i}", f"agent{i}") for i in range(8)]
    fake = SubagentFake(sessions, children_map={"ses_root": full})
    fake.children_fail = True
    async with tui(fake, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        highlight(screen, "ses_root")
        await pilot.press("tab")
        await settle(pilot, 0.3)
        assert screen._child_error["ses_root"] == "children failed"
        assert f"{SessionsScreen.CHILD_RETRY_PREFIX}ses_root" in option_ids(screen)
        assert "children failed" in option_text(screen)

        # Retry succeeds and replaces the error row with the loaded children.
        fake.children_fail = False
        screen.select(f"{SessionsScreen.CHILD_RETRY_PREFIX}ses_root")
        await settle(pilot, 0.3)
        assert "ses_root" not in screen._child_error
        assert len(screen._children["ses_root"]) == 8


# -------------------------------------------------------------------- no keys
@pytest.mark.asyncio
async def test_delete_is_not_offered_on_a_child_or_a_pinned_child() -> None:
    sessions = [
        root_row(sub=summary(1, children=[child("ses_c1", "explore")])),
        child_row("ses_c1", label="explore"),
        child_row("ses_pin", label="plan", pin=iso(1)),
    ]
    fake = SubagentFake(sessions)
    async with tui(fake, open_first=False) as (app, pilot):
        screen = await open_picker(app, pilot)
        highlight(screen, "ses_root")
        screen.action_expand()
        await pilot.pause()
        for target in ("ses_c1", "ses_pin"):
            highlight(screen, target)
            screen.action_dialog_delete()
            await pilot.pause()
            assert not isinstance(app.screen, ConfirmScreen)
        assert fake.deleted == []


def test_the_picker_never_offers_start_or_stop_of_a_subagent() -> None:
    ids = {binding.key for binding in SessionsScreen.BINDINGS}
    assert "tab" in ids and "right" in ids and "left" in ids
    # No start/stop/new binding is added by the fold.
    assert not any("stop" in key or "start" in key for key in ids)
