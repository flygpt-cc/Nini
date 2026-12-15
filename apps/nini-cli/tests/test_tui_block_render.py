"""The unified transcript blocks as the TUI paints them (design v1.2 §3–§5).

`test_tui_blocks.py` proves the *model* matches Web on the shared fixtures; this
file proves the **rendering** honours it: a tool stretch is one `⚙ …` row, a
failed turn is one error row, a notice is a hint inside its message, and the
subagent / background tails close the transcript.

The copy is Chinese because `conftest.py` pins `NINI_LANG=zh` (CI runs `LANG=C`
otherwise). Card status words are the ASCII token names (`done`, `denied`), so
those rows read the same in both languages.
"""

from __future__ import annotations

from typing import Any

import pytest
from support import (
    SESSION,
    fake_client,
    settle,
    text_part,
    transcript_text,
    tui,
)

pytestmark = pytest.mark.asyncio


def tool(
    pid: str, mid: str, *, command: str = "pnpm test", status: str = "completed", **state: Any
):
    return {
        "id": pid,
        "message_id": mid,
        "type": "tool",
        "tool": "shell",
        "state": {"status": status, "input": {"command": command}, **state},
    }


def message(mid: str, *, role: str = "assistant", created: str, parts: list[dict], **data: Any):
    return {
        "id": mid,
        "session": "ses_1",
        "role": role,
        "created_at": created,
        "status": "completed",
        "data": {"error": None, "notice": None, **data},
        "parts": parts,
    }


def three_calls() -> list[dict[str, Any]]:
    """One tool-only turn: three calls in two messages (one of them failed)."""

    return [
        message(
            "m_user",
            role="user",
            created="2026-12-02T10:00:00Z",
            parts=[text_part("p_u", "m_user", "跑一下测试")],
        ),
        message(
            "m_t1",
            created="2026-12-02T10:00:01Z",
            parts=[tool("p_t1", "m_t1", command="pnpm test")],
        ),
        message(
            "m_t2",
            created="2026-12-02T10:00:11Z",
            parts=[
                tool("p_t2", "m_t2", command="pnpm build"),
                tool("p_t3", "m_t2", command="gh auth login", status="error"),
            ],
        ),
        message(
            "m_reply",
            created="2026-12-02T10:00:21Z",
            parts=[text_part("p_r", "m_reply", "构建失败了")],
        ),
    ]


async def test_a_tool_stretch_folds_into_one_header_row() -> None:
    """Three calls in two messages are **one** row — the whole point (§3.2)."""

    fake = fake_client(auto_reply=False, messages=three_calls())
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        text = transcript_text(app, 40)
        fold = [row for row in text.splitlines() if row.strip().startswith("▸ ⚙")]
        assert len(fold) == 1, text
        assert "3 次工具调用" in fold[0]
        assert "1 失败" in fold[0]
        # Collapsed: no card body leaked into the page.
        assert "pnpm build" not in text
        # The failure count is on the header, so folding never hides the outcome.
        assert "构建失败了" in text


async def test_expanding_the_row_shows_each_call_with_its_own_clock() -> None:
    fake = fake_client(auto_reply=False, messages=three_calls())
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        app.transcript.expand_all_runs()
        await settle(pilot, 0.1)
        text = transcript_text(app, 60)
        assert "pnpm test" in text and "pnpm build" in text
        assert "shell · done" in text
        assert "shell · failed" in text
        # §3.3: every expanded row carries the owning message's `HH:MM`.
        assert "· 10:00" in text or "· 18:00" in text


async def test_a_failed_turn_is_one_error_row() -> None:
    fake = fake_client(
        auto_reply=False,
        messages=[
            message(
                "m_user",
                role="user",
                created="2026-12-02T10:00:00Z",
                parts=[text_part("p_u", "m_user", "hi")],
            ),
            message("m_dead", created="2026-12-02T10:00:30Z", parts=[], error="http_error"),
        ],
    )
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        text = transcript_text(app, 30)
        assert "✕ 失败 · http_error" in text
        # It is a row, not an empty assistant bubble with a role header.
        assert "▏nini" not in text, text


async def test_an_empty_response_keeps_its_hint_inside_the_row() -> None:
    fake = fake_client(
        auto_reply=False,
        messages=[
            message(
                "m_user",
                role="user",
                created="2026-12-02T10:00:00Z",
                parts=[text_part("p_u", "m_user", "hi")],
            ),
            # §29.2: the service adds a `text` part carrying the notice, so the
            # row exists and the hint has somewhere to live.
            message(
                "m_empty",
                created="2026-12-02T10:00:30Z",
                parts=[text_part("p_e", "m_empty", "（本次没有返回内容）")],
                notice="empty",
            ),
        ],
    )
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        text = transcript_text(app, 30)
        assert "∅ 空响应" in text
        assert "▏nini" in text, "the notice lives inside the message block"


async def test_the_tails_close_the_transcript() -> None:
    session = {
        **SESSION,
        "subagent_summary": {
            "total": 3,
            "running": 1,
            "descendants": 3,
            "children": [
                {"id": "ses_c1", "label": "explore", "status": "running", "tool_calls": 14},
                {"id": "ses_c2", "label": "plan", "status": "done", "tool_calls": 3},
            ],
        },
    }
    fake = fake_client(
        auto_reply=False, sessions=[session], messages=three_calls(), capabilities=[]
    )
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        app.store.shell_jobs.clear()
        # One background job, as the `!cmd` path would have registered it.
        app.store.begin_shell_job("job_a", "pnpm dev", SESSION["id"])
        app.transcript.refresh_content(force=True)
        await settle(pilot, 0.1)

        blocks = [block.kind for block in app.transcript._blocks]
        assert blocks[-2:] == ["subagent", "background"], blocks
        text = transcript_text(app, 40)
        # §4 running marker: the count line now carries the marker slot (a
        # braille frame on a terminal, the static `●` on a pipe — see
        # ``tui.motion``); the kind glyph and the counts are unchanged.
        assert "⇉ 3 个子代理 · " in text and "1 运行中" in text
        assert "▣ 1 个后台任务 · " in text and "1 运行中" in text

        # Expanding the subagent tail lists the children (read-only rows).
        app.transcript.toggle_block("subagents")
        await settle(pilot, 0.1)
        expanded = transcript_text(app, 40)
        assert "explore" in expanded and "14 次工具" in expanded


async def test_a_checkpoint_inside_a_run_marks_the_folded_row() -> None:
    """§34 marker on a run member lands **once**, under the row that owns it."""

    fake = fake_client(auto_reply=False, messages=three_calls())
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        app.store.note_checkpoint("m_t2", 2)
        app.transcript.refresh_content({"m_t2"})
        await settle(pilot, 0.1)
        text = transcript_text(app, 40)
        assert text.count("↳ 已自动继续 ×2") == 1, text


async def test_an_approved_tool_is_marked_before_its_name() -> None:
    """§4: `approved` is live-only — a `✓` on the row and `· N 次批准` on the fold."""

    fake = fake_client(auto_reply=False, messages=three_calls())
    async with tui(fake) as (app, pilot):
        await settle(pilot)
        fake.push(
            fake.make(
                "permission.requested",
                {
                    "request": {
                        "id": "perm_1",
                        "session": SESSION["id"],
                        "tool": "shell",
                        "title": "run shell",
                        "payload": {"command": "pnpm test"},
                    }
                },
            )
        )
        await settle(pilot, 0.1)
        app.approve_permission("allow")
        await settle(pilot, 0.15)

        folded = transcript_text(app, 40)
        assert "1 次批准" in folded

        app.transcript.expand_all_runs()
        await settle(pilot, 0.1)
        expanded = transcript_text(app, 60)
        assert "✓ ▸ shell" in expanded
        assert "已批准" not in expanded, "the marker is a glyph, not a sentence"
