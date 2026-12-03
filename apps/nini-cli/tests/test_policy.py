"""Folded §23 policy approvals across CLI / TUI (no terminal, no service)."""

from __future__ import annotations

import json
from typing import Any

from nini_cli.events import EventPrinter
from nini_cli.policy import PolicyTally, policy_text
from nini_cli.tui.models import PolicyGroup
from nini_cli.tui.render import render_policy_summary
from nini_cli.tui.store import TuiStore
from nini_cli.tui.widgets import TranscriptView
from rich.console import Console

SESSION = "ses_1"


def event(seq: int, kind: str, data: dict[str, Any], session: str = SESSION) -> dict[str, Any]:
    return {
        "v": 1,
        "seq": seq,
        "ts": f"2026-12-03T10:00:{seq:02d}.000Z",
        "type": kind,
        "session": session,
        "data": data,
    }


def user_message(seq: int, mid: str) -> dict[str, Any]:
    return event(
        seq,
        "message.created",
        {
            "message": {
                "id": mid,
                "session": SESSION,
                "role": "user",
                "created_at": "2026-12-03T10:00:00.000Z",
            }
        },
    )


def policy_event(
    seq: int, index: int, *, tool: str = "bash", scope: str = "session"
) -> dict[str, Any]:
    return event(
        seq,
        "permission.resolved",
        {
            "request_id": f"perm_{index}",
            "decision": "allow",
            "by": "policy",
            "scope": scope,
            "tool": tool,
        },
    )


# --------------------------------------------------------------------- wording


def test_policy_text_names_the_scope_tool_and_count() -> None:
    assert policy_text("bash", "session", 12) == "已按「本会话」授权自动放行 bash ×12"
    assert policy_text("bash", "turn", 3) == "已按「本回合」授权自动放行 bash ×3"
    assert policy_text("*", "turn", 2) == "已按「本轮全部」授权自动放行 全部工具 ×2"
    assert policy_text(None, "once", 1) == "已按「单次」授权自动放行 该操作 ×1"


def test_tally_counts_per_tool_and_scope() -> None:
    tally = PolicyTally()
    for _ in range(3):
        tally.add("bash", "session")
    tally.add("write", "session")
    tally.add("bash", "turn")

    assert tally.total == 5
    assert tally.groups() == [
        ("bash", "session", 3),
        ("write", "session", 1),
        ("bash", "turn", 1),
    ]


# ------------------------------------------------------------------ CLI output


def test_five_policy_events_print_one_line_at_turn_end(capsys) -> None:
    printer = EventPrinter(mode="live")
    for _index in range(5):
        printer.policy("bash", "session")
    printer.finish()

    out = capsys.readouterr().out
    lines = [line for line in out.splitlines() if line.strip()]
    assert lines == ["· 已按「本会话」授权自动放行 bash ×5"]


def test_cli_groups_two_tools_into_two_lines(capsys) -> None:
    printer = EventPrinter(mode="live")
    for _index in range(3):
        printer.policy("bash", "turn")
    printer.policy("write", "turn")
    printer.finish()

    lines = [line for line in capsys.readouterr().out.splitlines() if line.strip()]
    assert lines == [
        "· 已按「本回合」授权自动放行 bash ×3",
        "· 已按「本回合」授权自动放行 write ×1",
    ]


def test_json_mode_emits_one_structured_record_per_bucket(capsys) -> None:
    printer = EventPrinter(mode="json")
    for _index in range(4):
        printer.policy("bash", "session")
    printer.finish()

    out = capsys.readouterr().out
    records = [json.loads(line) for line in out.splitlines() if line.strip()]
    assert records == [
        {"type": "nini.policy", "data": {"tool": "bash", "scope": "session", "count": 4}}
    ]
    assert "已按" not in out, "json mode must not print human prose"


def test_non_tty_output_has_no_ansi_and_no_per_event_lines(capsys) -> None:
    printer = EventPrinter(mode="live")
    for _index in range(7):
        printer.policy("grep", "turn")
    printer.finish()

    out = capsys.readouterr().out
    assert "\x1b" not in out
    assert out.count("已按") == 1
    assert "×7" in out


# --------------------------------------------------------------------- TUI


def test_tui_store_folds_a_turn_and_resets_on_the_next_prompt() -> None:
    store = TuiStore()
    store.load_snapshot({"session": {"id": SESSION}, "messages": []}, session_id=SESSION)
    store.apply_event(user_message(1, "msg_t1"))
    for seq in range(2, 7):
        store.apply_event(policy_event(seq, seq))

    groups = store.policy_groups(SESSION, "msg_t1")
    assert len(groups) == 1
    assert groups[0].tool == "bash"
    assert groups[0].count == 5

    store.apply_event(user_message(7, "msg_t2"))
    change = store.apply_event(policy_event(8, 8, tool="write"))
    assert change.policy_changed
    assert store.policy_groups(SESSION, "msg_t1")[0].count == 5
    assert store.policy_groups(SESSION, "msg_t2")[0].count == 1


def test_tui_summary_shows_three_rows_then_folds_the_rest() -> None:
    groups = [
        PolicyGroup(tool="bash", scope="session", count=12),
        PolicyGroup(tool="write", scope="session", count=2),
        PolicyGroup(tool="edit", scope="session", count=1),
        PolicyGroup(tool="grep", scope="session", count=1),
        PolicyGroup(tool="read", scope="session", count=1),
    ]
    strips = render_policy_summary(groups, Console(width=100, force_terminal=False), 100)
    rows = ["".join(segment.text for segment in strip).rstrip() for strip in strips]
    rows = [row for row in rows if row.strip()]

    assert len(rows) == 4, rows
    assert "已按「本会话」授权自动放行 bash ×12" in rows[0]
    assert "已按「本会话」授权自动放行 write ×2" in rows[1]
    assert "已按「本会话」授权自动放行 edit ×1" in rows[2]
    assert "… +2 类工具" in rows[3]


def test_tui_policy_block_sits_after_the_assistant_reply() -> None:
    """The folded row is appended after the turn's last assistant message."""

    store = TuiStore()
    store.load_snapshot({"session": {"id": SESSION}, "messages": []}, session_id=SESSION)
    store.active_session = SESSION
    store.apply_event(user_message(1, "msg_t1"))
    store.apply_event(
        event(
            2,
            "message.created",
            {"message": {"id": "msg_a1", "session": SESSION, "role": "assistant"}},
        )
    )
    store.apply_event(
        event(
            3,
            "part.updated",
            {
                "message_id": "msg_a1",
                "part": {"id": "p1", "message_id": "msg_a1", "type": "text", "text": "done"},
            },
        )
    )
    store.apply_event(policy_event(4, 4))

    view = TranscriptView()
    view.store = store
    layout = view._layout(store.active_messages())
    assert [(kind, ident) for kind, ident, _turn in layout] == [
        ("message", "msg_t1"),
        ("message", "msg_a1"),
        ("policy", "msg_t1"),
    ], "the summary must come after the assistant reply, not mid-turn"
