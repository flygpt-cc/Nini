"""`/compact` in the TUI — one request, one line, no screen (2026-12-08).

Pinned here:

* `/compact` and `/compact 12` parse to `keep` 6 / 12, an illegal argument sends
  **nothing** and prints the usage line;
* the successful call is `client.compact(...)` — never `client.prompt(...)`;
* the transcript gets one line with the numbers (`折叠 N 条，摘要 M 字`);
* 409 / 400 / 501 each map to their own sentence;
* a running turn and a daemon without `context.compact` never reach the wire;
* the in-flight feedback is one line above the prompt, not a new screen;
* `/compact` is in the palette and the `/` completion list.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from nini_cli import compact_ui
from nini_cli.tui.widgets import COMMANDS
from nini_client import NiniHTTPError
from support import (
    UngatedFakeClient,
    settle,
    transcript_text,
    tui,
)

pytestmark = pytest.mark.asyncio

REPLY: dict[str, Any] = {
    "session": {"id": "ses_1"},
    "floor": 14,
    "count": 1,
    "summary_chars": 340,
    "dropped_messages": 12,
    "kept_messages": 6,
    "before_chars": 9000,
    "after_chars": 900,
}


class CompactFake(UngatedFakeClient):
    """FakeClient + the `compact` seam method and its recorder."""

    def __init__(
        self,
        capabilities: list[str] | None = None,
        *,
        reply: dict[str, Any] | None = None,
        error: Exception | None = None,
        with_method: bool = True,
    ) -> None:
        super().__init__(capabilities=capabilities or ["context.compact"])
        self.compact_calls: list[tuple[str, int]] = []
        self.compact_reply = dict(REPLY if reply is None else reply)
        self.compact_error = error
        self.gate: asyncio.Event | None = None
        if not with_method:
            # A protocol double that advertises the bit but has no seam: the
            # app must refuse locally instead of an AttributeError mid-turn.
            self.compact = None  # type: ignore[assignment]

    async def compact(self, session_id: str, keep: int = 6) -> dict[str, Any]:
        self.compact_calls.append((session_id, keep))
        if self.gate is not None:
            await self.gate.wait()
        if self.compact_error is not None:
            raise self.compact_error
        return dict(self.compact_reply)


# ------------------------------------------------------------------- parsing
async def test_parse_keep_defaults_clamps_and_rejects() -> None:
    assert compact_ui.parse_keep("") == 6
    assert compact_ui.parse_keep("  ") == 6
    assert compact_ui.parse_keep("12") == 12
    assert compact_ui.parse_keep("999") == 40
    assert compact_ui.parse_keep("0") == 2
    assert compact_ui.parse_keep("x") is None
    assert compact_ui.parse_keep("6.5") is None
    assert compact_ui.parse_keep("6 7") is None


async def test_summary_counts_read_the_service_body() -> None:
    assert compact_ui.summary_counts(REPLY) == (12, 340)
    assert compact_ui.summary_counts({}) == (0, 0)
    assert compact_ui.summary_counts(None) == (0, 0)


# ------------------------------------------------------------------- request
async def test_compact_sends_one_request_without_prompting() -> None:
    fake = CompactFake()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/compact")
        await pilot.press("enter")
        await settle(pilot, 0.25)

        assert fake.compact_calls == [("ses_1", 6)]
        assert fake.prompts == [], "/compact 不是 prompt"
        assert "已压缩：折叠 12 条，摘要 340 字" in transcript_text(app)


async def test_compact_argument_parses_and_invalid_sends_nothing() -> None:
    fake = CompactFake()
    async with tui(fake) as (app, pilot):
        await app.run_command("compact", "12")
        await settle(pilot, 0.2)
        assert fake.compact_calls == [("ses_1", 12)]

        fake.compact_calls.clear()
        await app.run_command("compact", "x")
        await settle(pilot, 0.2)
        assert fake.compact_calls == [], "非法参数不发请求"
        assert fake.prompts == []
        assert "用法：/compact" in transcript_text(app)


# ------------------------------------------------------------------ feedback
async def test_compact_shows_one_in_flight_line_and_no_screen() -> None:
    fake = CompactFake()
    fake.gate = asyncio.Event()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/compact 8")
        await pilot.press("enter")
        await settle(pilot, 0.15)

        assert fake.compact_calls == [("ses_1", 8)]
        assert app.prompt_notice.visible, "调用中有一行提示"
        assert "压缩中" in str(app.prompt_notice.render())
        # No new modal/screen was pushed for a local command.
        assert not app._modal_open()

        fake.gate.set()
        await settle(pilot, 0.25)
        assert not app.prompt_notice.visible, "结果出来后那行就收掉"
        assert "折叠 12 条" in transcript_text(app)


# ------------------------------------------------------------------ refusals
async def test_compact_refusals_map_to_typed_copy() -> None:
    cases = (
        (
            NiniHTTPError(409, '{"code":"turn_running","message":"a turn is still running"}'),
            "压缩未进行",
        ),
        (
            NiniHTTPError(409, '{"code":"compact_running","message":"compaction holds it"}'),
            "压缩未进行",
        ),
        (
            NiniHTTPError(400, '{"code":"nothing_to_compact","message":"too few"}'),
            "没有可压缩的内容",
        ),
        (
            NiniHTTPError(501, '{"code":"compact_unsupported","message":"acp"}'),
            "该会话的 agent 不支持上下文压缩",
        ),
    )
    for error, expected in cases:
        fake = CompactFake(error=error)
        async with tui(fake) as (app, pilot):
            await app.run_command("compact")
            await settle(pilot, 0.2)
            assert fake.prompts == []
            text = transcript_text(app)
            assert expected in text, (error.status_code, text)


async def test_compact_refuses_while_a_turn_runs() -> None:
    fake = CompactFake()
    async with tui(fake) as (app, pilot):
        app.store.turn_started = True
        await app.run_command("compact")
        await settle(pilot, 0.2)

        assert fake.compact_calls == [], "回合进行中不上线路"
        assert "/stop" in transcript_text(app)


async def test_compact_needs_the_capability_and_the_seam() -> None:
    bare = CompactFake(capabilities=["prompt.steer"])
    async with tui(bare) as (app, pilot):
        await app.run_command("compact")
        await settle(pilot, 0.2)
        assert bare.compact_calls == []
        assert "这个 daemon 不支持上下文压缩" in transcript_text(app)

    # Advertised bit but no client method: still no request, still the copy.
    no_seam = CompactFake(with_method=False)
    async with tui(no_seam) as (app, pilot):
        await app.run_command("compact")
        await settle(pilot, 0.2)
        assert no_seam.compact_calls == []
        assert "这个 daemon 不支持上下文压缩" in transcript_text(app)


# -------------------------------------------------------------------- palette
async def test_compact_is_in_the_palette_and_the_slash_list() -> None:
    names = [command.name for command in COMMANDS]
    assert names.index("compact") == names.index("stop") + 1
    assert {command.name: command.description for command in COMMANDS}["compact"] == (
        "压缩上下文（折叠较早的消息）"
    )

    fake = CompactFake()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/", "c", "o", "m", "p")
        await settle(pilot, 0.2)
        assert app.file_complete.visible
        labels = [
            str(option.prompt.plain)
            for option in app.file_complete.query_one("#file-complete-list").options
        ]
        assert any(label.startswith("/compact") for label in labels), labels
