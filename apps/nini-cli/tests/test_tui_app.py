"""Headless interaction tests for the Nini TUI (Textual ``run_test`` + pilot)."""

from __future__ import annotations

import os

import pytest
from nini_cli.i18n import t
from nini_cli.tui.widgets import (
    CommandPaletteScreen,
    FilesScreen,
    HelpScreen,
    SessionsScreen,
)
from support import (
    fake_client,
    settle,
    text_part,
    transcript_text,
    tui,
)

pytestmark = pytest.mark.asyncio


# --------------------------------------------------------------------- startup
async def test_startup_renders_three_zones() -> None:
    fake = fake_client(paired=2)
    async with tui(fake) as (app, pilot):
        status = app.status_bar.plain_text
        assert "Nini" in status
        assert "/tmp/nini-ws" in status
        assert "echo" in status
        assert "已连接" in status
        assert "seq 3" in status

        assert app.sidebar.titles == ["Today"]
        assert app.sidebar.clients_text == "⌁ 3 客户端（远程 2）"
        assert app.status_bar.region.height == 1
        assert app.sidebar.region.width >= 28

        text = transcript_text(app)
        assert "hello from before" in text
        assert "ready when you are" in text
        assert app.transcript.region.height > 10


# ------------------------------------------------------------------- prompting
async def test_enter_sends_and_streams_reply() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("h", "i")
        await pilot.press("enter")
        await settle(pilot, 0.25)

        assert fake.prompts == [("ses_1", "hi")]
        assert app.prompt.text == ""
        text = transcript_text(app, 40)
        assert "hi" in text
        assert "nini echo: hi" in text


async def test_shift_enter_inserts_newline_without_sending() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("a")
        await pilot.press("shift+enter")
        await pilot.press("b")
        await pilot.pause()
        assert app.prompt.text == "a\nb"
        assert fake.prompts == []


async def test_streaming_deltas_accumulate_incrementally() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("h", "i", "enter")
        first = fake.assistant_stream(["Hel"])
        fake.push(*first)
        await settle(pilot, 0.12)
        assert "Hel" in transcript_text(app)
        assert "Hello" not in transcript_text(app)

        fake.push(*fake.assistant_stream(["lo"])[2:])  # one more delta, same part id
        await settle(pilot, 0.12)
        assert "Hello" in transcript_text(app)


async def test_tool_card_is_collapsible_and_shows_result() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_tool", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "tool.call",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls -la"},
                },
            ),
        )
        await settle(pilot)
        # One folded `⚙ 1 次工具调用` row by default; open it to read the card.
        app.transcript.expand_all_runs()
        await pilot.pause()
        text = transcript_text(app, 40)
        assert "bash" in text
        assert "ls -la" in text
        assert "running" in text

        fake.push(
            fake.make(
                "tool.result",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "status": "completed",
                    "output": "line one\nline two\nline three\nline four",
                    "duration_ms": 12,
                },
            )
        )
        await settle(pilot)
        collapsed = transcript_text(app, 40)
        assert "done" in collapsed
        assert "12ms" in collapsed
        # Collapsed cards show three lines and a plain "+N lines" tail.
        assert "line three" in collapsed
        assert "line four" not in collapsed
        assert "+1 lines" in collapsed

        await pilot.press("ctrl+t")
        await settle(pilot, 0.08)
        expanded = transcript_text(app, 60)
        assert "line four" in expanded
        assert "ctrl+t 折叠" in expanded


# ----------------------------------------------------------------- permissions
async def test_permission_y_allows() -> None:
    fake = fake_client()
    request = {
        "id": "perm_1",
        "session": "ses_1",
        "tool": "bash",
        "title": "Run ls",
        "payload": {"command": "ls"},
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"request": request}))
        await settle(pilot)
        assert app.approval.display is True
        assert app.approval.has_focus
        assert "bash" in app.approval.plain_text

        await pilot.press("y")
        await settle(pilot)
        assert fake.resolved == [("perm_1", "allow")]
        assert app.approval.display is False
        assert app.prompt.has_focus


async def test_permission_host_only_waits_for_host_on_a_guest_connection() -> None:
    """T1110: a paired visitor sees a waiting line, never actionable y/n keys."""
    fake = fake_client()
    original_info = fake.info

    async def member_info():
        info = await original_info()
        info["actor_role"] = "member"
        return info

    fake.info = member_info  # type: ignore[method-assign]
    request = {
        "id": "perm_host",
        "session": "ses_1",
        "tool": "write",
        "title": "Write src/main.py",
        "payload": {"path": "src/main.py"},
        "created_at": "2026-12-15T10:00:00.000Z",
        "message_id": None,
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"host_only": True, "request": request}))
        await settle(pilot)
        assert app.approval.display is True
        assert app.approval.waiting_host is True
        assert t("tui.approval.hostOnly.waiting") in app.approval.plain_text
        assert t("tui.approval.hint") not in app.approval.plain_text

        await pilot.press("y")
        await settle(pilot)
        assert fake.resolved == []
        assert app.approval.display is True


async def test_permission_n_denies() -> None:
    fake = fake_client()
    request = {
        "id": "perm_2",
        "session": "ses_1",
        "tool": "edit",
        "payload": {"path": "a.py"},
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"request": request}))
        await settle(pilot)
        await pilot.press("n")
        await settle(pilot)
        assert fake.resolved == [("perm_2", "deny")]
        assert app.approval.display is False


async def test_permission_a_remembers_tool_for_the_session() -> None:
    fake = fake_client()
    first = {
        "id": "perm_3",
        "session": "ses_1",
        "tool": "bash",
        "payload": {"command": "ls"},
    }
    second = {
        "id": "perm_4",
        "session": "ses_1",
        "tool": "bash",
        "payload": {"command": "pwd"},
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"request": first}))
        await settle(pilot)
        await pilot.press("a")
        await settle(pilot)
        assert ("perm_3", "allow") in fake.resolved

        fake.push(fake.make("permission.requested", {"request": second}))
        await settle(pilot)
        assert ("perm_4", "allow") in fake.resolved
        assert app.approval.display is False


# -------------------------------------------------------------------- sessions
async def test_ctrl_n_creates_and_switches_session() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]
        assert app.store.active_session == "ses_new1"
        assert "New session" in app.sidebar.titles


async def test_ctrl_n_registers_root_and_sends_cwd(tmp_path, monkeypatch) -> None:
    """R1: `cd ~/other-repo && nini` must create the session *there*."""
    monkeypatch.setattr("nini_cli.roots.host_root", lambda: tmp_path)
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
    assert fake.registered == [str(tmp_path)]
    assert fake.created_cwds == [os.getcwd()]


async def test_new_session_surfaces_root_not_allowed() -> None:
    """A refused cwd must say "not in a registered project root", not a bare 403."""

    class _RootNotAllowed(Exception):
        code = "root_not_allowed"

    fake = fake_client()
    fake.create_error = _RootNotAllowed("403 root_not_allowed")
    async with tui(fake) as (app, pilot):
        toasts: list[str] = []
        app._toast = lambda message, **kwargs: toasts.append(message)
        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
        assert toasts and "不在已登记的项目根内" in toasts[0]
        assert app.store.active_session != "ses_new1"


async def test_slash_new_command_creates_session() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/new")
        await pilot.press("enter")
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]


async def test_sessions_command_opens_picker() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+p")
        await pilot.pause()
        from textual.widgets import Input as _Input

        app.screen.query_one("#palette-query", _Input).value = "session.list"
        await pilot.pause()
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert isinstance(app.screen, SessionsScreen)
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, SessionsScreen)


# --------------------------------------------------------------------- sidebar
async def test_ctrl_b_toggles_sidebar() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        assert app.sidebar.display is True
        await pilot.press("ctrl+b")
        await pilot.pause()
        assert app.sidebar.display is False
        await pilot.press("ctrl+b")
        await pilot.pause()
        assert app.sidebar.display is True


# --------------------------------------------------------------------- palette
async def test_command_palette_filters_and_runs() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+p")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)
        await pilot.press("m", "o")
        await pilot.pause()
        assert app.screen._shown[0].name == "model.list"
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert not isinstance(app.screen, CommandPaletteScreen)
        from nini_cli.tui.widgets import ModelsScreen

        assert isinstance(app.screen, ModelsScreen)
        await pilot.press("escape")
        await pilot.pause()


async def test_slash_opens_inline_command_completion_not_a_modal() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await pilot.pause()
        # The `/` list is docked above the prompt: no modal screen, the draft
        # is intact and the prompt keeps the keyboard.
        assert not isinstance(app.screen, CommandPaletteScreen)
        assert app.file_complete.visible
        assert app.prompt.text == "/"
        assert app.prompt.has_focus


async def test_files_command_opens_tree_and_mcp_explains_itself() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/files")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert isinstance(app.screen, FilesScreen)
        await pilot.press("escape")
        await pilot.pause()

        app.prompt.load_text("/mcp")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert "MCP 管理尚未在 TUI 内实现" in transcript_text(app)


async def test_unknown_slash_command_is_a_red_notice_and_keeps_the_draft() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/wild")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        # The error is one red line above the input; the draft survives so the
        # typo can be edited instead of retyped.
        assert app.prompt.text == "/wild"
        assert app.prompt_notice.visible
        assert "未知命令 /wild" in str(app.prompt_notice.render())


# ------------------------------------------------------------- reconnect/dedupe
async def test_disconnect_shows_reconnecting_and_replay_dedupes() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        events = fake.assistant_stream(["abc"])
        fake.push(*events)
        await settle(pilot, 0.15)
        assert "abc" in transcript_text(app)

        repeat = list(events) + [
            fake.make(
                "part.delta",
                {"message_id": "m_reply", "part_id": "p_reply", "delta": "def"},
            )
        ]
        fake.down = True
        await settle(pilot, 0.2)
        assert app.connection == "reconnecting"
        assert "重连中" in app.status_bar.plain_text

        fake.down = False
        fake.push(*repeat)
        await settle(pilot, 0.4)
        text = transcript_text(app, 50)
        assert "abcdef" in text
        assert text.count("abc") == 1
        assert app.connection == "connected"


async def test_resync_required_rebuilds_from_snapshot() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        fake.push(*fake.assistant_stream(["temporary"]))
        await settle(pilot, 0.15)
        assert "temporary" in transcript_text(app)

        fake.messages = [
            {
                "id": "m_rebuilt",
                "session": "ses_1",
                "role": "assistant",
                "created_at": "2026-12-02T10:05:00Z",
                "parts": [text_part("p_rebuilt", "m_rebuilt", "rebuilt from snapshot")],
            }
        ]
        fake.push(
            {
                "v": 1,
                "seq": fake._seq + 1,
                "ts": "2026-12-02T10:05:00.000Z",
                "type": "resync.required",
                "session": None,
                "data": {"since": 0, "latest": fake._seq + 1},
            }
        )
        await settle(pilot, 0.3)
        text = transcript_text(app)
        assert "rebuilt from snapshot" in text
        assert "temporary" not in text


async def test_duplicate_seq_frames_do_not_duplicate_text() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        events = fake.assistant_stream(["zzdup"])
        fake.push(*events)
        fake.push(*events)  # same seq: must be dropped
        await settle(pilot, 0.2)
        text = transcript_text(app)
        assert text.count("zzdup") == 1


# ------------------------------------------------------------------------ keys
async def test_question_mark_opens_help_and_escape_closes_it() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("?")
        await pilot.pause()
        assert isinstance(app.screen, HelpScreen)
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, HelpScreen)


async def test_ctrl_c_stops_running_turn() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("g", "o", "enter")
        await settle(pilot, 0.15)
        assert app.store.turn_running is True

        await pilot.press("ctrl+c")
        await settle(pilot, 0.2)
        assert fake.aborts == ["ses_1"]
        assert app.store.turn_running is False
        assert "已停止当前回合" in transcript_text(app)


async def test_ctrl_c_on_empty_prompt_exits() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+c")
        await pilot.pause()
        assert app._exiting is True


# ------------------------------------------------------------- large transcript
async def test_thousand_message_session_loads_only_its_newest_page() -> None:
    """A 1000-message session costs one page at open — not the whole archive."""

    messages = [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                text_part(f"p{index}", f"m{index}", f"message {index} " + "lorem ipsum " * 4)
            ],
        }
        for index in range(1000)
    ]
    fake = fake_client(messages=messages, last_seq=5)
    async with tui(fake) as (app, pilot):
        # No wall clock here.  The property under test is *how much* the open
        # loaded, not how loaded this box happened to be, and the two assertions
        # below are what reject a whole-archive load: inject
        # ``LOAD_EARLIER_PAGE = 10_000`` and ``snapshot_calls`` /
        # ``loaded_count`` go red on their own (T1214).  A startup *budget*
        # already lives in
        # ``test_tui_performance.test_startup_and_echo_stay_within_budget``.
        # Startup sent no snapshot; opening fetched exactly one page of 50, which
        # is the whole transcript in memory (the other 950 stay on the service).
        assert fake.snapshot_calls == [("ses_1", 50)]
        assert app.store.loaded_count("ses_1") == 50
        assert app.store.has_more_older("ses_1") is True
        # ``open_session`` pins to the bottom by calling ``go_bottom`` while the
        # cold layout is still measuring the tail; the pin lands after the
        # background measure and a screen refresh — not inside one
        # ``pilot.pause()`` (T1221: on a loaded box the viewport was still on
        # message 950 here).  Wait for the product's own settled state, then
        # assert the *viewport* (not just store order), so a broken
        # ``go_bottom`` still shows up as a missing newest message.
        await app.wait_scroll()
        assert "message 999" in transcript_text(app, 40)
        assert app.transcript.scroll_offset.y == app.transcript.max_scroll_y
        assert "message 0 " not in transcript_text(app, 40)
        # Only the viewport blocks materialise Strips; the rest are heights.
        assert app.transcript.rendered_lines < app.transcript.total_lines
        assert app.transcript.region.height < 40
